import { Router, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { AuthenticatedRequest } from '../index';
import { getAnalysisScopeState, getCombinedUserDataset } from '../datasets/combined';
import { getDashboardPreference, saveDashboardPreference } from '../../lib/dashboardPreferencesDb';
import { getDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { runSpecializedAnalysis } from '../intelligence/specialized';
import { listManualCostsForDatasets } from '../../lib/manualCostDb';
import { manualCostFingerprint, mergeManualCostRules } from '../intelligence/costGaps';
import {
  buildAutomaticInsights,
  buildDataProfile,
  buildDatasetSummary,
  buildMlInsights,
  detectDashboardTemplate,
  extractNlpComplaints,
  listForecastTargets,
  recommendWidgets
} from '../ml/pipeline';
import { BIEngine } from '../bi/engine';
import { AnalysisCache, analysisCacheKey } from '../cache/analysisCache';
import { acquireSharedCsv, parseCsvShared, releaseSharedCsv } from '../ml/parser';
import { discoverFeedbackTopics } from '../intelligence/feedbackTopicDiscovery';
import { getFeedbackTaxonomy, saveFeedbackTaxonomy } from '../../lib/feedbackTaxonomyDb';
import { embeddingModelIdentity } from '../../lib/embeddingConfig';
import { recordAnalysisTrace } from '../../lib/analysisTraceDb';
import { buildDataDriftProfile, DriftResult, evaluateAndStoreDrift } from '../intelligence/drift';
import { buildActionRecommendations, ActionRecommendation } from '../intelligence/actionEngine';

const router = Router();

/**
 * Ağır hesabın sonucu burada tutulur. Anahtar, sonucu belirleyen her şeyi
 * içerir: organizasyon + birleşik içeriğin özeti + veri seti türü. Bunlardan
 * biri değişirse anahtar da değişir, yani bayat sonuç dönmesi mümkün değildir.
 *
 * Önbelleğe **alınmayanlar**: kullanıcıya özel pano tercihi ve veri seti
 * zekâsı kaydı. İkisi de ucuz DB okuması ve kullanıcı bunları değiştirdiğinde
 * anında görmeli.
 */
interface ComputedDashboard {
  profile: ReturnType<typeof buildDataProfile>;
  template: ReturnType<typeof detectDashboardTemplate>;
  ml: ReturnType<typeof buildMlInsights>;
  widgets: ReturnType<typeof recommendWidgets>;
  nlp: ReturnType<typeof extractNlpComplaints>;
  biResult: ReturnType<typeof BIEngine.evaluate>;
  specializedAnalysis: ReturnType<typeof runSpecializedAnalysis>;
  /** "Gelecek Tahmini" ekranının hedef listesi; sunucu ve ekran aynı kaynağı kullanır. */
  forecastTargets: ReturnType<typeof listForecastTargets>;
  /**
   * Para birimi durumu. Veri türü ne olursa olsun gösterilir: finansal
   * uzman analiz bölümü açılmasa bile kullanıcı, panodaki toplamın neden
   * boş olduğunu görmelidir.
   */
  currency: { currencies: string[]; reportingCurrency: string | null };
  drift: DriftResult;
  actions: ActionRecommendation[];
}

// Anahtar içeriğin özetinden türediği için ayrıca "geçersiz kıl" adımı yoktur:
// veri değiştiği anda anahtar da değişir, eski kayıt kendiliğinden erişilemez
// hâle gelir ve TTL/LRU ile düşer. Bayat veri gösterme yolu bulunmuyor.
const dashboardCache = new AnalysisCache<ComputedDashboard>();
const insightsCache = new AnalysisCache<ReturnType<typeof buildAutomaticInsights>>();

async function dynamicHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const startedAt = performance.now();
  try {
    const dataset = await getCombinedUserDataset(req.organization!.organization_id);
    if (!dataset) {
      const state = await getAnalysisScopeState(req.organization!.organization_id);
      return res.json({
        emptyState: state.message,
        scopeReason: state.reason,
        profile: null,
        widgets: [],
        nlp: { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null },
        datasetFilenames: [],
        excludedDatasetFilenames: [],
        selectedDatasetCount: 0,
        biResult: BIEngine.evaluate({})
      });
    }

    const organizationId = req.organization!.organization_id;

    // Veri seti türü, analiz grubunu çapalayan dosyadan okunur. Önceden
    // `datasetIds[0]` kullanılıyordu; o dizi yükleme tarihine göre sıralı
    // olduğu için birden fazla dosya seçiliyken en ESKİ dosyanın türü
    // alınıyor, muhasebe/satış verisi "generic_tabular" sanılıp Derin Alan
    // Analitiği sekmesi boş kalıyordu.
    const intelligence = await getDatasetIntelligence(organizationId, String(dataset.anchorDatasetId));
    const primaryType = intelligence?.classification.primaryType || 'generic_tabular';
    const feedbackTaxonomy = primaryType === 'customer_feedback'
      ? await getFeedbackTaxonomy(organizationId)
      : { topics: [], revision: 0, updatedBy: null, updatedAt: null };

    // Elle girilen maliyetler sonucun bir girdisidir: önbellek anahtarına
    // katılmazsa kullanıcı maliyeti kaydettikten sonra ekran eski, "marj
    // hesaplanamadı" sonucunu göstermeye devam eder.
    const manualCostEntries = await listManualCostsForDatasets(organizationId, dataset.datasetIds);
    const { rules: manualCosts, conflicts: manualCostConflicts } = mergeManualCostRules(manualCostEntries.values());

    const cacheKey = analysisCacheKey(
      organizationId,
      dataset.file_content,
      dataset.filename,
      `${primaryType}|${JSON.stringify(intelligence?.semanticMapping.assignments ?? {})}|${manualCostFingerprint(manualCosts)}|taxonomy:${feedbackTaxonomy.revision}|embedding:${embeddingModelIdentity().model}`
    );
    let computed = dashboardCache.get(cacheKey);

    if (!computed) {
      acquireSharedCsv(dataset.file_content);
      try {
      const profile = buildDataProfile(dataset.file_content);
      // Drift yalnız AYNI mantıksal veri setinin sürümleri arasında anlamlıdır.
      // Konu anahtarına şema imzası eklenir: tamamen farklı yeni dosya aynı
      // tür anahtarına düşüp "kritik drift" alarmı üretmez, kendi baseline'ını
      // kurar. Alan (domain) bilgisi de karşılaştırılabilirlik korumasına geçer.
      const driftProfile = buildDataDriftProfile(dataset.file_content, {
        domain: primaryType,
        primaryType,
        classificationConfidence: intelligence?.classification.scores?.[primaryType] ?? null,
        dataQualityScore: intelligence?.quality.score ?? null
      });
      const schemaSignature = crypto
        .createHash('sha1')
        .update(Object.keys(driftProfile.features).sort().join('|'))
        .digest('hex')
        .slice(0, 12);
      const drift = await evaluateAndStoreDrift(
        organizationId,
        `dashboard:${primaryType}:${schemaSignature}`,
        'data',
        driftProfile
      );
      const ml = buildMlInsights(dataset.file_content, dataset.filename);
      const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
      // "aciklama" muhasebe kanoniğinde fatura açıklamasıdır; bunu
      // müşteri yorumu saymak hem pano hem Karar Merkezi'nde sahte bir
      // feedback kartı üretiyordu. NLP yalnız sınıflandırılmış geri
      // bildirim veri setlerinde çalışır.
      const nlp: ReturnType<typeof extractNlpComplaints> = primaryType === 'customer_feedback'
        ? extractNlpComplaints(dataset.file_content, intelligence?.semanticMapping)
        : { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
      const specializedAnalysis = runSpecializedAnalysis(
        dataset.file_content,
        primaryType,
        undefined,
        { manualCosts, asOfDate: new Date().toISOString().slice(0, 10) },
        intelligence?.semanticMapping,
        feedbackTaxonomy.topics.length > 0 ? { taxonomy: feedbackTaxonomy.topics } : undefined
      );
      const actions = buildActionRecommendations(specializedAnalysis, drift);
      if (specializedAnalysis.feedback) {
        specializedAnalysis.feedback.embeddingTopicDiscovery = await discoverFeedbackTopics({
          organizationId,
          datasetId: String(dataset.anchorDatasetId),
          actorEmail: req.user!.email,
          fileContent: dataset.file_content,
          semanticMapping: intelligence?.semanticMapping
        });
      }
      const statementSummary = specializedAnalysis.financial?.statementSummary;
      // Doğrulanmış veri türü şablon ve kart seçimine geçirilir; başlık
      // regex'i tek başına stok dosyasına "satış değeri" kartı basabiliyordu.
      let widgets = recommendWidgets(profile, ml, summary, primaryType);

      // Generic tabloda "Toplam Değer/Ciro" gibi iş anlamı uydurulmaz. İş
      // widget'larının gerçek sözleşmesi intelligence.resultsConfig'tir;
      // eski pano listesinde generic veri için yalnız profil bırakılır.
      if (primaryType === 'generic_tabular') {
        widgets = widgets.filter((widget) => widget.type === 'profile');
      }

      // Mizan/bilanço gibi bir tabloyu genel sayısal özet, ilk bulduğu
      // kolondan "Toplam Finansal Hacim" diye sunuyordu. Alan motoru tabloyu
      // tanıdıysa genel kartları onun kanıtlanmış metrikleriyle değiştiririz.
      if (statementSummary && !['invoice_or_revenue', 'generic_financial'].includes(statementSummary.kind)) {
        widgets = statementSummary.metrics
          .filter((metric) => metric.value !== null)
          .slice(0, 8)
          .map((metric, index) => ({
            id: `financial-statement-${metric.key}`,
            type: 'kpi' as const,
            title: metric.label,
            score: Math.max(0.99 - index * 0.02, 0.8),
            data: {
              value: metric.value,
              helper: metric.sourceColumn
                ? `${statementSummary.label} · ${metric.sourceColumn}`
                : statementSummary.label,
              format: metric.format
            }
          }));
      }

      computed = {
        profile,
        template: detectDashboardTemplate(profile, primaryType),
        ml,
        widgets,
        nlp,
        biResult: BIEngine.evaluate({
          returnRatePct: summary.returnRate !== null ? summary.returnRate / 100 : undefined,
          churnRatePct: summary.churnRate !== null ? summary.churnRate / 100 : undefined,
          // `grossMargin ? ...` yazılamaz: JavaScript'te 0 falsy olduğu için
          // gerçek bir %0 marj kurala hiç girmiyordu — en kritik durumda
          // hiçbir uyarı çıkmıyordu.
          profitMarginPct: summary.grossMargin !== null ? summary.grossMargin / 100 : undefined,
          nlpTopComplaint: nlp.topComplaint ? {
            topic: nlp.topComplaint.topic,
            count: nlp.topComplaint.count,
            percentage: nlp.topComplaint.percentage
          } : undefined
        }),
        specializedAnalysis,
        forecastTargets: listForecastTargets(dataset.file_content, dataset.filename),
        currency: { currencies: summary.currencies, reportingCurrency: summary.reportingCurrency },
        drift,
        actions
      };
      dashboardCache.set(cacheKey, computed);
      } finally {
        releaseSharedCsv(dataset.file_content);
      }
    }

    await recordAnalysisTrace(organizationId, {
      traceId: String(res.locals.requestId), eventType: 'dashboard.analysis', datasetIds: dataset.datasetIds,
      model: { engine: 'deterministic-domain-analytics', datasetType: primaryType },
      calculation: { semanticMapping: intelligence?.semanticMapping.assignments ?? {}, taxonomyRevision: feedbackTaxonomy.revision },
      sources: dataset.filenames, durationMs: performance.now() - startedAt, status: 'success'
    });
    res.json({
      traceId: res.locals.requestId,
      datasetIds: dataset.datasetIds,
      anchorDatasetId: dataset.anchorDatasetId,
      datasetCount: dataset.dataset_count,
      datasetFilename: dataset.filename,
      datasetFilenames: dataset.filenames,
      excludedDatasetFilenames: dataset.excluded_filenames,
      selectedDatasetCount: dataset.selected_dataset_count,
      emptyState: computed.widgets.length === 0 ? 'Veri arttıkça burada içgörüler görünecek.' : null,
      profile: computed.profile,
      template: computed.template,
      ml: computed.ml,
      widgets: computed.widgets,
      nlp: computed.nlp,
      biResult: computed.biResult,
      intelligence,
      capabilities: intelligence?.capabilities ?? [],
      resultsConfig: intelligence?.resultsConfig ?? null,
      specializedAnalysis: computed.specializedAnalysis,
      forecastTargets: computed.forecastTargets,
      // Aynı ürün için farklı dosyalarda farklı maliyet girilmişse hangisinin
      // geçerli olduğu bilinemez; o kayıtlar uygulanmadı ve bu söylenmeli.
      manualCostConflicts,
      manualCostCount: manualCosts.length,
      currency: computed.currency,
      drift: computed.drift,
      actions: computed.actions,
      preference: await getDashboardPreference(organizationId, req.user!.email),
      feedbackTaxonomy
    });
  } catch (err) {
    next(err);
  }
}

async function autoInsightsHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const dataset = await getCombinedUserDataset(req.organization!.organization_id);
    if (!dataset) {
      return res.json({
        generatedAt: new Date().toISOString(),
        datasetType: null,
        rowCount: 0,
        summary: 'Otomatik içgörü üretmek için veri yükleyin.',
        items: []
      });
    }

    const organizationId = req.organization!.organization_id;
    const cacheKey = analysisCacheKey(organizationId, dataset.file_content, dataset.filename);
    const cached = insightsCache.get(cacheKey);
    if (cached) return res.json(cached);

    const profile = buildDataProfile(dataset.file_content);
    const ml = buildMlInsights(dataset.file_content, dataset.filename);
    const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
    const insights = buildAutomaticInsights(profile, ml, summary);
    insightsCache.set(cacheKey, insights);
    res.json(insights);
  } catch (err) {
    next(err);
  }
}

function boundedQueryInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.max(minimum, Math.min(parsed, maximum)) : fallback;
}

/**
 * Sonuç ekranındaki gerçek veri tablosu. Tüm dosyayı JSON olarak göndermek
 * yerine yalnız istenen sayfa döner; arama ise analiz kapsamındaki bütün
 * satırlarda sunucu tarafında yapılır.
 */
async function tableHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const dataset = await getCombinedUserDataset(req.organization!.organization_id);
    if (!dataset) {
      const state = await getAnalysisScopeState(req.organization!.organization_id);
      return res.status(404).json({ error: { code: 'NO_DATASET', message: state.message, reason: state.reason } });
    }

    const parsed = parseCsvShared(dataset.file_content);
    const headers = parsed[0] ?? [];
    const sourceRows = parsed.slice(1);
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 120) : '';
    const normalizedSearch = search.toLocaleLowerCase('tr-TR');

    // Kullanıcı istediği sayıda kolon seçip aramayı yalnız o kolonlara
    // daraltabilir (ör. "müşteri" ve "ürün" kolonlarında ara). Kolon adı
    // tanınmıyorsa yoksayılır; hiç geçerli kolon kalmazsa arama eskisi gibi
    // tüm satırda yapılır.
    const requestedColumns = (Array.isArray(req.query.columns)
      ? req.query.columns
      : typeof req.query.columns === 'string' && req.query.columns
        ? [req.query.columns]
        : []
    ).filter((value): value is string => typeof value === 'string');
    const searchColumns = requestedColumns.filter((name) => headers.includes(name));
    const columnIndexes = searchColumns.map((name) => headers.indexOf(name));

    const filtered = normalizedSearch
      ? sourceRows.filter((row) => {
          const cells = columnIndexes.length > 0 ? columnIndexes.map((index) => row[index]) : row;
          return cells.some((cell) => (cell ?? '').toLocaleLowerCase('tr-TR').includes(normalizedSearch));
        })
      : sourceRows;
    const pageSize = boundedQueryInteger(req.query.pageSize, 25, 10, 100);
    const requestedPage = boundedQueryInteger(req.query.page, 1, 1, Number.MAX_SAFE_INTEGER);
    const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.min(requestedPage, pageCount);
    const start = (page - 1) * pageSize;

    res.json({
      datasetFilename: dataset.filename,
      sourceFiles: dataset.filenames,
      headers,
      rows: filtered.slice(start, start + pageSize),
      totalRows: sourceRows.length,
      filteredRows: filtered.length,
      page,
      pageSize,
      pageCount,
      search,
      searchColumns
    });
  } catch (error) {
    next(error);
  }
}

router.get('/dynamic', dynamicHandler);
router.get('/table', tableHandler);
router.get('/auto', autoInsightsHandler);
router.get('/preference', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await getDashboardPreference(req.organization!.organization_id, req.user!.email)); } catch (error) { next(error); }
});
router.put('/preference', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await saveDashboardPreference(req.organization!.organization_id, req.user!.email, req.body)); }
  catch (error) {
    if (error instanceof Error && /Dashboard/.test(error.message)) return res.status(400).json({ error: { code: 'INVALID_DASHBOARD_PREFERENCE', message: error.message } });
    next(error);
  }
});
router.get('/feedback-taxonomy', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await getFeedbackTaxonomy(req.organization!.organization_id)); } catch (error) { next(error); }
});
router.put('/feedback-taxonomy', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await saveFeedbackTaxonomy(req.organization!.organization_id, req.user!.email, req.body)); }
  catch (error) {
    if (error instanceof Error && /Taksonomi|konu|Konu|anahtar/.test(error.message)) {
      return res.status(400).json({ error: { code: 'INVALID_FEEDBACK_TAXONOMY', message: error.message } });
    }
    next(error);
  }
});

export default router;
