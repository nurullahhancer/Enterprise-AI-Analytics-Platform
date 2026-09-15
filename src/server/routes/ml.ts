import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest, requireRoles } from '../index';
import { analysisScopeError, CombinedDataset, getCombinedUserDataset } from '../datasets/combined';
import {
  buildFullValidatedAnalysis,
  buildMlForecast,
  buildMlInsights,
  forecastCurrencyContext,
  isMonetaryForecastTarget,
  listForecastTargets
} from '../ml/pipeline';
import { parseCsv } from '../ml/parser';
import { MlServiceError } from '../ml/serviceClient';
import { persistMlAnalysis, runMlAnalysis } from '../ml/analysisRunner';
import { JobQuotaError, enqueueJob as enqueuePlatformJob, getJob as getPlatformJob } from '../../lib/jobStore';
import { ML_ANALYSIS_JOB_TYPE, encodeMlAnalysisPayload } from '../jobs/mlAnalysisJob';
import { AnalysisCache, analysisCacheKey } from '../cache/analysisCache';
import logger from '../../lib/logger';
import { consumeUsage, PlanQuotaError, recordAiProviderUsage, refundUsage } from '../../lib/saasDb';
import {
  createAnalysisRun,
  deleteAnalysisRun,
  getAnalysisRun,
  listAnalysisRuns,
  saveAnalysisInterpretation
} from '../../lib/analysisDb';
import { addAuditLog } from '../../lib/db';
import { AiProviderError, generateAiResponse, getAiConfiguration } from '../ai/provider';
import { consumeAiRateLimit } from '../ai/quota';
import { recordAiMetrics, recordFeatureUsage, recordObservation } from '../../lib/metrics';
import { explainTimeSeriesAnomalies } from '../ml/anomalyExplanation';
import { recordAnalysisTrace } from '../../lib/analysisTraceDb';
import { recordTenantCost } from '../../lib/tenantCostDb';
import { buildDataDriftProfile, evaluateAndStoreDrift } from '../intelligence/drift';
import { recordForecastActuals } from '../../lib/forecastActualsDb';
import { reconcileForecastWithArrivedActuals } from '../intelligence/forecastReconciliation';

const router = Router();

/**
 * ml-service/app/main.py içindeki MAX_ANALYZE_ROWS / MAX_ANALYZE_CELLS ile
 * aynı tutulmalıdır. Burada tekrarlanmasının nedeni: sınır aşıldığında
 * isteği hiç ML servisine göndermeden, hangi dosyaların birleştiği ve gerçek
 * satır sayısının ne olduğu bilgisiyle erken ve anlaşılır bir hata dönmek.
 * Öncesinde bu kontrol yoktu; kullanıcı 15-20 saniye bekledikten sonra
 * "veri boyutu sınırları aşıyor" gibi belirsiz bir 502 alıyor, hangi
 * dosyaların (birden fazla dosya sessizce birleştirilebildiği için) veya
 * hangi eşiğin sorumlu olduğunu göremiyordu.
 */
function boundedEnvInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(minimum, Math.min(parsed, maximum));
}

// Python tarafıyla AYNI değişken adlarını okur; tek bir deployment ayarı iki
// motoru birden ayarlasın diye. Üst sınırlar, yanlışlıkla girilmiş bir değerin
// süreci düşürmesini engelleyen emniyet payıdır — varsayılan değil.
const ML_SERVICE_MAX_ANALYZE_ROWS = boundedEnvInteger('ML_MAX_ANALYZE_ROWS', 50_000, 10, 2_000_000);
const ML_SERVICE_MAX_ANALYZE_CELLS = boundedEnvInteger('ML_MAX_ANALYZE_CELLS', 500_000, 100, 20_000_000);

/**
 * Kapsam reddi kararı, isteğin geri kalanından ayrı tutulur ki veritabanı
 * kurmadan sabitlenebilsin. Hangi sınırın aşıldığını döndürür: satır sınırı
 * ile hücre sınırı farklı çözümler gerektirir (dosyayı kısaltmak vs kolon
 * azaltmak), bu yüzden kullanıcıya "biri veya diğeri" demek yetmez.
 */
export function analysisScopeExcess(
  rowCount: number,
  columnCount: number
): { exceededLimit: 'rows' | 'cells'; cellCount: number } | null {
  const cellCount = rowCount * columnCount;
  if (rowCount > ML_SERVICE_MAX_ANALYZE_ROWS) return { exceededLimit: 'rows', cellCount };
  if (cellCount > ML_SERVICE_MAX_ANALYZE_CELLS) return { exceededLimit: 'cells', cellCount };
  return null;
}

export const analysisScopeLimits = {
  maxRows: ML_SERVICE_MAX_ANALYZE_ROWS,
  maxCells: ML_SERVICE_MAX_ANALYZE_CELLS
};


function analysisParameters(body: Record<string, unknown> | undefined): { targetColumn: string | null; periods: number } {
  const rawTarget = body?.target_column ?? body?.targetColumn ?? null;
  const targetColumn = rawTarget === null || rawTarget === undefined || rawTarget === '' ? null : String(rawTarget).trim();
  const periods = Number(body?.periods ?? 3);
  if (targetColumn && (targetColumn.length > 128 || /[\r\n\0]/.test(targetColumn))) {
    throw Object.assign(new Error('Hedef kolon adı geçersiz.'), { status: 400, code: 'INVALID_TARGET_COLUMN' });
  }
  if (!Number.isInteger(periods) || periods < 1 || periods > 12) {
    throw Object.assign(new Error('Tahmin ufku 1 ile 12 arasında tam sayı olmalıdır.'), { status: 400, code: 'INVALID_FORECAST_HORIZON' });
  }
  return { targetColumn, periods };
}

/**
 * Ayni veri + ayni hedef + ayni ufuk icin uretilmis analiz sonucu.
 *
 * "Gelecek Tahmini" ekrani artik acilir acilmaz tahmini kendiliginden
 * calistiriyor. Onbellek olmasaydi her sekme ziyareti bir ML kotasi ve bir
 * analiz kaydi tuketirdi. Anahtar icerigin ozetinden turedigi icin veri
 * degistiginde otomatik olarak gecersizlesir; bayat tahmin donemez.
 */
const analyzeCache = new AnalysisCache<Record<string, unknown>>(24);


async function refundMlReservation(organizationId: string): Promise<void> {
  try {
    await refundUsage(organizationId, 'ml_runs');
  } catch (error) {
    logger.error('Başarısız ML işi için kota rezervasyonu iade edilemedi.', { error });
  }
}

router.get('/forecast', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) return res.status(404).json({ error: await analysisScopeError(organizationId) });
    await consumeUsage(organizationId, 'ml_runs', 1, req.user!.email);
    res.json(buildMlForecast(dataset.file_content, dataset.filename));
  } catch (err) {
    if (err instanceof PlanQuotaError) return res.status(429).json({ error: { code: err.code, message: err.message } });
    next(err);
  }
});

router.get('/insights', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) return res.status(404).json({ error: await analysisScopeError(organizationId) });
    await consumeUsage(organizationId, 'ml_runs', 1, req.user!.email);
    res.json(buildMlInsights(dataset.file_content, dataset.filename));
  } catch (err) {
    if (err instanceof PlanQuotaError) return res.status(429).json({ error: { code: err.code, message: err.message } });
    next(err);
  }
});

router.post('/analyze', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const jobOwner = `${organizationId}:${req.user!.email}`;
    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) return res.status(404).json({ error: await analysisScopeError(organizationId) });
    const { targetColumn, periods } = analysisParameters(req.body);

    const currencyContext = forecastCurrencyContext(dataset.file_content);
    if (currencyContext.unresolvedMixedCurrency && (!targetColumn || isMonetaryForecastTarget(targetColumn))) {
      const currencyProblems: string[] = [];
      if (currencyContext.currencies.length > 1) {
        currencyProblems.push(`Veride ${currencyContext.currencies.join(', ')} para birimleri birlikte bulunuyor.`);
      }
      if (currencyContext.missingCurrencyRows > 0) {
        currencyProblems.push(`Parasal ${currencyContext.missingCurrencyRows.toLocaleString('tr-TR')} satırda para birimi boş.`);
      }
      if (currencyContext.exchangeRateFailureRows > 0) {
        currencyProblems.push(`${currencyContext.exchangeRateFailureRows.toLocaleString('tr-TR')} yabancı para satırında pozitif kur eksik veya geçersiz.`);
      }
      if (currencyContext.reasons.includes('BASE_CURRENCY_UNKNOWN')) {
        currencyProblems.push('Kuru 1 olan baz para birimi belirlenemedi.');
      }
      return res.status(422).json({
        error: {
          code: currencyContext.currencies.length > 1
            ? 'MIXED_CURRENCY_FORECAST_UNRESOLVED'
            : 'FORECAST_CURRENCY_MISSING',
          message:
            `${currencyProblems.join(' ')} ` +
            'Parasal bir tahmin üretmek bu tutarları doğrudan toplar ve yanlış sonuç verir. Kur kolonunu tamamlayın veya adet/miktar gibi parasal olmayan bir hedef seçin.',
          details: {
            currencies: currencyContext.currencies,
            baseCurrency: currencyContext.baseCurrency,
            missingCurrencyRows: currencyContext.missingCurrencyRows,
            exchangeRateFailureRows: currencyContext.exchangeRateFailureRows,
            reasons: currencyContext.reasons,
            requestedTarget: targetColumn,
            allowedTargetKind: 'non_monetary'
          }
        }
      });
    }

    /**
     * Ölçüt olmayan bir kolon için tahmin üretilmez.
     *
     * Ölçüldü: "temsilci" (Temsilci-1..25 gibi isimler) hedef verildiğinde
     * sistem sessizce bir tahmin döndürüyordu — çünkü metin, sayıya
     * zorlanabiliyordu. Sayı gibi görünen bir çıktı, dayanağı olmadığı hâlde
     * karar verilebilirmiş izlenimi yarattığı için sessiz kalmak en kötü
     * seçenek. Arayüz artık böyle bir kolon sunmuyor; bu kontrol API'yi
     * doğrudan çağıran istemciler için ikinci savunma hattıdır.
     *
     * Tek bir doğrulama listesi kullanılır: `listForecastTargets`. Eskiden
     * ayrıca ham `headers.includes(targetColumn)` kontrolü vardı; bu, gerçek
     * bir ciro/toplam kolonu olmayan bir satış dosyasında türetilen "Adet ×
     * Birim Fiyat" gibi hesaplanmış (fiziksel karşılığı olmayan) bir hedefi
     * "veride bulunamadı" diye reddediyordu — kullanıcı arayüzde önerilen
     * hedefi seçtiğinde 400 hatası alıyordu.
     */
    const allowedTargets = listForecastTargets(dataset.file_content, dataset.filename);
    if (targetColumn && !allowedTargets.some((target) => target.column === targetColumn)) {
      return res.status(400).json({
        error: {
          code: 'TARGET_COLUMN_NOT_MEASURABLE',
          message: `"${targetColumn}" sayısal bir iş ölçütü değil (tarih, kimlik veya metin kolonu olabilir) ya da veride yok; bu kolon için tahmin üretilemez.`,
          details: { forecastableColumns: allowedTargets.map((target) => target.column) }
        }
      });
    }
    const scopeExcess = analysisScopeExcess(dataset.row_count, dataset.column_count);
    const cellCount = scopeExcess?.cellCount ?? dataset.row_count * dataset.column_count;
    if (scopeExcess) {
      const { exceededLimit } = scopeExcess;
      return res.status(422).json({
        error: {
          code: 'ANALYSIS_SCOPE_TOO_LARGE',
          message:
            `Analiz kapsamındaki ${dataset.dataset_count} dosya (${dataset.filenames.join(', ')}) birlikte ` +
            `${dataset.row_count.toLocaleString('tr-TR')} satır x ${dataset.column_count.toLocaleString('tr-TR')} kolon ` +
            `= ${cellCount.toLocaleString('tr-TR')} hücre içeriyor; ` +
            (exceededLimit === 'rows'
              ? `satır sınırı ${ML_SERVICE_MAX_ANALYZE_ROWS.toLocaleString('tr-TR')} aşıldı.`
              : `hücre sınırı ${ML_SERVICE_MAX_ANALYZE_CELLS.toLocaleString('tr-TR')} aşıldı (satır sayısı sınır içinde; kolon sayısı çarpanı büyütüyor).`) +
            ' Bu sınırlar ML_MAX_ANALYZE_ROWS / ML_MAX_ANALYZE_CELLS ile yükseltilebilir;' +
            ' ya da Verilerim ekranından bazı dosyaları "İnceleme Dışı Bırak" ile kapsam dışına alın.',
          details: {
            rowCount: dataset.row_count,
            columnCount: dataset.column_count,
            cellCount,
            maxRows: ML_SERVICE_MAX_ANALYZE_ROWS,
            maxCells: ML_SERVICE_MAX_ANALYZE_CELLS,
            exceededLimit,
            filenames: dataset.filenames
          }
        }
      });
    }
    const analysisBody = { target_column: targetColumn, periods };

    // Onbellek isabetinde hicbir ML isi yapilmaz; bu yuzden kota da tuketilmez.
    const analyzeKey = analysisCacheKey(
      organizationId,
      dataset.file_content,
      'analyze',
      targetColumn ?? '',
      periods
    );
    const cachedAnalysis = analyzeCache.get(analyzeKey);
    if (cachedAnalysis) return res.json({ ...cachedAnalysis, cached: true });

    await consumeUsage(organizationId, 'ml_runs', 1, req.user!.email);

    /**
     * Yedeğe düşme politikası.
     *
     * Her hatada yedeğe düşmek yanlıştı: ML servisi "bu veri analiz edilemez"
     * dediğinde (4xx) yerleşik motorla devam etmek, gerçek bir veri sorununu
     * gizleyip kullanıcıya zayıf bir sonucu sorunsuzmuş gibi sunar. Bu yüzden
     * yalnızca **altyapı** hataları (ulaşılamama, zaman aşımı, 5xx,
     * yapılandırılmamış servis) yedeği tetikler; veri hataları yüzeye çıkar.
     *
     * Yedek devreye girdiğinde sonuç sessizce dönmez: hangi motorun ürettiği
     * `engine` alanında ve uyarı olarak kayda geçer.
     */

    const threshold = Number(process.env.ML_ANALYZE_ASYNC_THRESHOLD_CHARS || 0);
    const requestedAsync = req.body?.async === true || req.query.async === '1';
    const exceedsThreshold = threshold > 0 && dataset.file_content.length > threshold;

    if (requestedAsync || exceedsThreshold) {
      /**
       * DAYANIKLI KUYRUK (ADR-015).
       *
       * Onceden burada is bir fonksiyon KAPANISI olarak veriliyordu; kapanis
       * istek baglamini yakaladigi icin ayri bir worker SURECINE tasinamazdi.
       * Artik yalnizca REFERANS kuyruga yaziliyor (kimlikler + parametreler);
       * isi calistiran taraf veri setini kendisi tazeliyor.
       *
       * ONBELLEK NOTU: sonuc onbellegi (`analyzeCache`) surece ozeldir ve
       * artik worker tarafinda doldurulmaz. Bu bilincli bir taviz: onbellek
       * bir hizlandirmadir, dogruluk sarti degil. Kullanici sonucu is durum
       * ucundan alir; ayrica `analysis_runs` tablosunda kalicidir.
       */
      let jobId: string;
      try {
        const job = await enqueuePlatformJob({
          organizationId,
          jobType: ML_ANALYSIS_JOB_TYPE,
          requestedBy: req.user!.email,
          correlationId: String(req.headers['x-request-id'] ?? '') || null,
          payloadRef: encodeMlAnalysisPayload({
            requestedBy: req.user!.email,
            targetColumn,
            periods,
            datasetIds: dataset.datasetIds,
            traceId: String(req.headers['x-request-id'] ?? '') || undefined,
            requestIp: req.ip
          })
        });
        jobId = job.id;
      } catch (error) {
        await refundMlReservation(organizationId);
        throw error;
      }

      return res.status(202).json({
        jobId,
        status: 'queued',
        statusUrl: `/api/ml/job/${jobId}`,
        datasetIds: dataset.datasetIds,
        datasetCount: dataset.dataset_count,
        datasetFilename: dataset.filename
      });
    }

    try {
      const computeStarted = performance.now();
      const result = await runMlAnalysis(organizationId, dataset, targetColumn, periods);
      const persisted = await persistMlAnalysis({
                organizationId,
                createdBy: req.user!.email,
                requestIp: req.ip,
                traceId: String(req.headers['x-request-id']),
                dataset,
                targetColumn,
                periods,
                result,
                computeDurationMs: performance.now() - computeStarted
              });
      analyzeCache.set(analyzeKey, persisted);
      res.json(persisted);
    } catch (error) {
      await refundMlReservation(organizationId);
      throw error;
    }
  } catch (err: any) {
    if (err instanceof PlanQuotaError) {
      return res.status(429).json({ error: { code: err.code, message: err.message } });
    }
    // Kuyruk doluluk hatasi artik dayanikli kuyruktan gelir (ADR-015); durum
    // kodu ve hata kodu eski bellek ici kuyrukla AYNI tutuldu, istemci degismedi.
    if (err instanceof JobQuotaError) {
      return res.status(429).json({ error: { code: 'ML_QUEUE_FULL', message: err.message } });
    }
    if (err instanceof MlServiceError) {
      return res.status(502).json({ error: { code: 'ML_SERVICE_ERROR', message: err.message } });
    }
    next(err);
  }
});

router.get('/analyses', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const items = await listAnalysisRuns(req.organization!.organization_id, Number(req.query.limit || 20));
    res.json({
      items: items.map((run) => {
        const forecast = run.result.forecast as Record<string, any> | null | undefined;
        return {
          id: run.id,
          datasetIds: run.datasetIds,
          datasetFilename: run.datasetFilename,
          targetColumn: run.targetColumn,
          periods: run.periods,
          // null güven "doğrulanmadı" demektir; 0'a çevirmek bunu "sıfır
          // güvenilir" gibi gösterirdi.
          confidence: forecast?.confidence === null || forecast?.confidence === undefined
            ? null
            : Number(forecast.confidence),
          engine: (run.result as Record<string, unknown>)?.engine ?? null,
          metrics: forecast?.metrics || {},
          hasInterpretation: Boolean(run.interpretation),
          createdBy: run.createdBy,
          createdAt: run.createdAt
        };
      })
    });
  } catch (err) {
    next(err);
  }
});

router.get('/analyses/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const run = await getAnalysisRun(req.organization!.organization_id, req.params.id);
    if (!run) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Analiz kaydı bulunamadı.' } });
    res.json({ ...run.result, analysisRunId: run.id, interpretation: run.interpretation, createdAt: run.createdAt });
  } catch (err) {
    next(err);
  }
});

router.delete('/analyses/:id', requireRoles('admin', 'analyst'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const deleted = await deleteAnalysisRun(req.organization!.organization_id, req.params.id);
    if (!deleted) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Analiz kaydı bulunamadı.' } });
    res.json({ message: 'Analiz kaydı silindi.' });
  } catch (err) {
    next(err);
  }
});

router.post('/analyses/:id/interpret', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  let aiUsageReserved = false;
  try {
    const organizationId = req.organization!.organization_id;
    const run = await getAnalysisRun(organizationId, req.params.id);
    if (!run) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Yorumlanacak analiz kaydı bulunamadı.' } });
    if (run.interpretation && req.body?.refresh !== true) {
      return res.json({
        analysisRunId: run.id,
        interpretation: run.interpretation,
        provider: run.aiProvider,
        model: run.aiModel,
        cached: true
      });
    }
    const ai = getAiConfiguration();
    if (!ai.configured) {
      return res.status(503).json({ error: { code: 'AI_NOT_CONFIGURED', message: 'AI yorumlama servisi henüz yapılandırılmadı.' } });
    }
    if (process.env.ALLOW_EXTERNAL_AI_DATA !== 'true') {
      return res.status(403).json({ error: { code: 'AI_DATA_SHARING_DISABLED', message: 'Analiz özetinin harici AI servisine gönderimi yönetici tarafından kapalıdır.' } });
    }
    const rate = consumeAiRateLimit(`${organizationId}:${req.user!.email}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'AI_RATE_LIMITED', message: 'Saatlik AI kullanım kotanıza ulaştınız.' } });
    }
    await consumeUsage(organizationId, 'ai_requests', 1, req.user!.email);
    aiUsageReserved = true;

    const result = run.result as Record<string, any>;
    const forecastPoints = Array.isArray(result.forecast?.data) ? result.forecast.data.slice(0, 12) : [];
    const forecastValues = forecastPoints
      .map((point: Record<string, any>) => Number(point?.predicted ?? point?.value ?? point?.yhat))
      .filter((value: number) => Number.isFinite(value));
    const lowerValues = forecastPoints
      .map((point: Record<string, any>) => Number(point?.lower ?? point?.lowerBound ?? point?.lower_bound))
      .filter((value: number) => Number.isFinite(value));
    const upperValues = forecastPoints
      .map((point: Record<string, any>) => Number(point?.upper ?? point?.upperBound ?? point?.upper_bound))
      .filter((value: number) => Number.isFinite(value));
    const targetKey = (run.targetColumn ?? '')
      .toLocaleLowerCase('tr-TR')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/ı/g, 'i');
    const additiveTarget = /satis|sales|siparis|order|talep|demand|adet|quantity|qty|miktar|count|tutar|amount|ciro|revenue|gelir|income|kazanc|kar|profit|maliyet|cost/.test(targetKey);
    const firstForecast = forecastValues[0];
    const lastForecast = forecastValues[forecastValues.length - 1];
    const trendPercent = Number.isFinite(firstForecast) && firstForecast !== 0 && Number.isFinite(lastForecast)
      ? ((lastForecast - firstForecast) / Math.abs(firstForecast)) * 100
      : null;
    const businessSummary = forecastValues.length > 0 ? {
      target: run.targetColumn,
      periodCount: forecastValues.length,
      useTotal: additiveTarget,
      expectedTotal: forecastValues.reduce((sum: number, value: number) => sum + value, 0),
      expectedPeriodAverage: forecastValues.reduce((sum: number, value: number) => sum + value, 0) / forecastValues.length,
      firstPeriod: firstForecast,
      lastPeriod: lastForecast,
      firstToLastChangePercent: trendPercent,
      possibleTotalLower: lowerValues.length === forecastValues.length ? lowerValues.reduce((sum: number, value: number) => sum + value, 0) : null,
      possibleTotalUpper: upperValues.length === forecastValues.length ? upperValues.reduce((sum: number, value: number) => sum + value, 0) : null,
      possibleAverageLower: lowerValues.length === forecastValues.length ? lowerValues.reduce((sum: number, value: number) => sum + value, 0) / lowerValues.length : null,
      possibleAverageUpper: upperValues.length === forecastValues.length ? upperValues.reduce((sum: number, value: number) => sum + value, 0) / upperValues.length : null
    } : null;
    const evidence = {
      businessSummary,
      dataset: { target: run.targetColumn, periods: run.periods },
      datasetType: result.dataset_type,
      availableColumns: Array.isArray(result.feature_columns) ? result.feature_columns.slice(0, 100) : [],
      forecastQuality: result.forecast?.metrics?.quality_grade ?? null,
      forecastDecisionSupport: result.forecast?.metrics?.decision_support ?? null,
      warnings: Array.isArray(result.warnings) ? result.warnings.slice(0, 20) : [],
      forecast: result.forecast ? {
        confidence: result.forecast.confidence,
        metrics: result.forecast.metrics,
        points: forecastPoints
      } : null,
      anomalies: result.anomalies ? {
        metrics: result.anomalies.metrics,
        points: Array.isArray(result.anomalies.data) ? result.anomalies.data.slice(0, 12) : []
      } : null,
      segments: result.segments ? {
        metrics: result.segments.metrics,
        groups: Array.isArray(result.segments.data) ? result.segments.data.slice(0, 8) : []
      } : null,
      classifications: Array.isArray(result.classifications)
        ? result.classifications.slice(0, 3).map((item: Record<string, any>) => ({
          confidence: item.confidence,
          metrics: item.metrics,
          highestRiskRows: Array.isArray(item.data) ? item.data.slice(0, 5) : []
        }))
        : []
    };
    const prompt = `Sen, veri ve işletme yönetimi konusunda uzman kıdemli bir iş danışmanısın. Aşağıdaki kanıt doğrulanmış analiz sonuçlarını içerir. Türkçe, doğal, profesyonel, zengin ve uygulanabilir bir dille yaz.\n\nYanıt biçimi şöyle olsun:\n## 📊 Genel Değerlendirme ve Beklenen Sonuçlar\nÖnümüzdeki dönemde ne kadarlık bir hacim/ciro beklendiğini ve verinin genel gidişatını net sayılarla özetle. businessSummary.useTotal true ise expectedTotal değerini, false ise expectedPeriodAverage değerini vurgula.\n\n## 📈 Trend ve Değişim Analizi\nİlk dönem ile son dönem arasındaki artış/düşüş görünümünü sayıyla açıkla. Varsa olası alt ve üst aralığı belirt.\n\n## 💡 Stratejik Aksiyon Önerileri\nİşletmenin hemen uygulayabileceği somut ve veriye dayalı stratejik öneriler yaz. Veri kalitesi skoru düşükse (very_low veya low) operasyonel kararlardan önce veri toplama ve izlemeyi öner.\n\n## ⚠️ Riskler ve Tahmin Notu\nTahminin geçmiş verilere dayandığını, dış etkenleri ve dikkat edilmesi gereken noktaları özetle.\n\nKurallar:\n- Verideki metrikleri ve sayıları doğru temel al; işletme için değer katacak zengin iş yorumları yap.\n- Ham teknik terimler (MAE, RMSE, R², ROC-AUC, holdout) veya kod/JSON isimleri yerine anlaşılır iş dili kullan.\n- Kalite puanını doğru çıkma olasılığı olarak sunma.\n\n<dogrulanmis_analiz>\n${JSON.stringify(evidence)}\n</dogrulanmis_analiz>`;
    const response = await generateAiResponse(prompt);
    recordAiMetrics(response.provider, response.usage);
    await recordAiProviderUsage({
      organizationId,
      email: req.user!.email,
      requestKind: 'analysis_interpretation',
      provider: response.provider,
      model: response.model,
      ...response.usage,
      requestId: String(req.headers['x-request-id'] || '') || undefined
    }).catch((error) => logger.error('AI analiz kullanım kaydı yazılamadı.', { error }));
    await saveAnalysisInterpretation(organizationId, run.id, response.text, response.provider, response.model);
    aiUsageReserved = false;
    void addAuditLog(
      organizationId,
      'AI Analysis Interpreted',
      `Kalıcı analiz AI ile yorumlandı: ${run.id}`,
      req.ip,
      req.user!.email
    ).catch((error) => logger.warn('AI yorum audit kaydı yazılamadı.', { error }));
    res.json({
      analysisRunId: run.id,
      interpretation: response.text,
      provider: response.provider,
      model: response.model,
      cached: false
    });
  } catch (err) {
    if (aiUsageReserved) await refundUsage(req.organization!.organization_id, 'ai_requests', 1, req.user!.email).catch(() => undefined);
    if (err instanceof PlanQuotaError) return res.status(429).json({ error: { code: err.code, message: err.message, details: err.details } });
    if (err instanceof AiProviderError) {
      if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    next(err);
  }
});

/**
 * Dayanikli kuyrugun yedi durumunu, istemcinin anladigi DORT duruma esler.
 *
 * NEDEN GEREKLI: `src/views/AnalysisStudio.tsx` yalnizca
 * `queued|running|completed|failed` kabul eder ve baska bir deger gorurse
 * "ML isi bilinmeyen bir durumda dondu" diye hata firlatir. Dayanikli kuyruk
 * ise `retrying`, `cancelled` ve `dead_letter` durumlarini da uretir. Esleme
 * yapilmasaydi, ilk gecici hatada (`retrying`) kullanicinin ekrani kirilirdi.
 *
 *   retrying    -> running   Kullanici acisindan is hala surmektedir.
 *   dead_letter -> failed    Deneme hakki bitti; kullanici icin basarisizdir.
 *   cancelled   -> failed    Sonuc yok; istemci bunu hata olarak gosterir.
 */
function publicJobStatus(status: string): 'queued' | 'running' | 'completed' | 'failed' {
  if (status === 'completed') return 'completed';
  if (status === 'queued') return 'queued';
  if (status === 'running' || status === 'retrying') return 'running';
  return 'failed';
}

/**
 * Is durumu.
 *
 * Kayit artik surec bellegi degil, `platform_jobs` tablosudur; uygulama
 * yeniden baslasa bile durum ve sonuc KAYBOLMAZ (ADR-015).
 *
 * Kiraci kapsami `getJob` icinde `tenantTransaction` ile uygulanir; ustune
 * `requestedBy` kontrolu, bir kullanicinin ayni kurulustaki BASKA bir
 * kullanicinin isini gormesini engeller.
 */
router.get('/job/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const job = await getPlatformJob(organizationId, req.params.id);
    if (!job || job.jobType !== ML_ANALYSIS_JOB_TYPE || job.requestedBy !== req.user!.email) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'ML işi bulunamadı.' } });
    }

    res.json({
      id: job.id,
      status: publicJobStatus(job.status),
      progress: job.progress,
      stage: job.stage,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      result: job.result,
      error: job.errorMessage ?? undefined,
      attempts: job.attempts,
      maxAttempts: job.maxAttempts
    });
  } catch (error) {
    next(error);
  }
});

// ── Gerçekleşen dönem (ground truth arrival) mutabakatı ────────────────────

router.post('/forecast-actuals', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const result = await recordForecastActuals(req.organization!.organization_id, req.body);
    await recordAnalysisTrace(req.organization!.organization_id, {
      traceId: `actuals-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      eventType: 'forecast_actual_arrival',
      datasetIds: result.datasetId > 0 ? [result.datasetId] : [],
      calculation: { targetColumn: result.targetColumn, stored: result.stored },
      status: 'success'
    });
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof Error && /gereklidir|geçersiz|gönderilebilir|arasında/.test(error.message)) {
      return res.status(400).json({ error: { code: 'INVALID_FORECAST_ACTUALS', message: error.message } });
    }
    next(error);
  }
});

router.get('/forecast-reconciliation', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await reconcileForecastWithArrivedActuals(req.organization!.organization_id)); }
  catch (error) { next(error); }
});

export default router;
