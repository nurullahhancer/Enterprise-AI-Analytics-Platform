import { Router, Response, NextFunction } from 'express';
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
}

// Anahtar içeriğin özetinden türediği için ayrıca "geçersiz kıl" adımı yoktur:
// veri değiştiği anda anahtar da değişir, eski kayıt kendiliğinden erişilemez
// hâle gelir ve TTL/LRU ile düşer. Bayat veri gösterme yolu bulunmuyor.
const dashboardCache = new AnalysisCache<ComputedDashboard>();
const insightsCache = new AnalysisCache<ReturnType<typeof buildAutomaticInsights>>();

async function dynamicHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const dataset = await getCombinedUserDataset(req.organization!.organization_id);
    if (!dataset) {
      const state = await getAnalysisScopeState(req.organization!.organization_id);
      return res.json({
        emptyState: state.message,
        scopeReason: state.reason,
        profile: null,
        widgets: [],
        nlp: { hasComments: false, totalComments: 0, topComplaint: null, clusters: [] },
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

    // Elle girilen maliyetler sonucun bir girdisidir: önbellek anahtarına
    // katılmazsa kullanıcı maliyeti kaydettikten sonra ekran eski, "marj
    // hesaplanamadı" sonucunu göstermeye devam eder.
    const manualCostEntries = await listManualCostsForDatasets(organizationId, dataset.datasetIds);
    const { rules: manualCosts, conflicts: manualCostConflicts } = mergeManualCostRules(manualCostEntries.values());

    const cacheKey = analysisCacheKey(
      organizationId,
      dataset.file_content,
      dataset.filename,
      `${primaryType}|${JSON.stringify(intelligence?.semanticMapping.assignments ?? {})}|${manualCostFingerprint(manualCosts)}`
    );
    let computed = dashboardCache.get(cacheKey);

    if (!computed) {
      const profile = buildDataProfile(dataset.file_content);
      const ml = buildMlInsights(dataset.file_content, dataset.filename);
      const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
      const nlp = extractNlpComplaints(dataset.file_content);
      const specializedAnalysis = runSpecializedAnalysis(dataset.file_content, primaryType, undefined, { manualCosts }, intelligence?.semanticMapping);
      const statementSummary = specializedAnalysis.financial?.statementSummary;
      let widgets = recommendWidgets(profile, ml, summary);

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
        template: detectDashboardTemplate(profile),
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
        currency: { currencies: summary.currencies, reportingCurrency: summary.reportingCurrency }
      };
      dashboardCache.set(cacheKey, computed);
    }

    res.json({
      datasetIds: dataset.datasetIds,
      anchorDatasetId: dataset.anchorDatasetId,
      datasetCount: dataset.dataset_count,
      datasetFilename: dataset.filename,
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
      preference: await getDashboardPreference(organizationId, req.user!.email)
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

router.get('/dynamic', dynamicHandler);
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

export default router;
