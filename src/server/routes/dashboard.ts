import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../index';
import { getCombinedUserDataset } from '../datasets/combined';
import { getDashboardPreference, saveDashboardPreference } from '../../lib/dashboardPreferencesDb';
import { getDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { runSpecializedAnalysis } from '../intelligence/specialized';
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
      return res.json({
        emptyState: 'Veri arttıkça burada içgörüler görünecek. Başlamak için CSV dosyası yükleyin.',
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

    const cacheKey = analysisCacheKey(organizationId, dataset.file_content, dataset.filename, primaryType);
    let computed = dashboardCache.get(cacheKey);

    if (!computed) {
      const profile = buildDataProfile(dataset.file_content);
      const ml = buildMlInsights(dataset.file_content, dataset.filename);
      const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
      const nlp = extractNlpComplaints(dataset.file_content);

      computed = {
        profile,
        template: detectDashboardTemplate(profile),
        ml,
        widgets: recommendWidgets(profile, ml, summary),
        nlp,
        biResult: BIEngine.evaluate({
          returnRatePct: summary.returnRate !== null ? summary.returnRate / 100 : undefined,
          churnRatePct: summary.churnRate !== null ? summary.churnRate / 100 : undefined,
          profitMarginPct: summary.grossMargin ? summary.grossMargin / 100 : undefined,
          nlpTopComplaint: nlp.topComplaint ? {
            topic: nlp.topComplaint.topic,
            count: nlp.topComplaint.count,
            percentage: nlp.topComplaint.percentage
          } : undefined
        }),
        specializedAnalysis: runSpecializedAnalysis(dataset.file_content, primaryType),
        forecastTargets: listForecastTargets(dataset.file_content, dataset.filename)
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
      specializedAnalysis: computed.specializedAnalysis,
      forecastTargets: computed.forecastTargets,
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
