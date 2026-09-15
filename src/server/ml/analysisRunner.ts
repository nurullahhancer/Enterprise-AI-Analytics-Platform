/**
 * ML ANALIZININ ISTEKTEN BAGIMSIZ CEKIRDEGI.
 *
 * NEDEN AYRI MODUL: bu iki fonksiyon (`runMlAnalysis` ve `persistMlAnalysis`)
 * onceden `src/server/routes/ml.ts` icinde, `/analyze` rotasinin GOVDESINDE
 * tanimliydi ve `req` nesnesini kapaniyla (closure) yakaliyordu:
 *
 *     enqueueJob(jobOwner, dataset.file_content, {
 *       run: async (progress) => { ... persistAnalysisResult({ req, ... }) ... }
 *     })
 *
 * Bir fonksiyon kapanisi SURECLER ARASINDA tasinamaz. Bu yuzden kuyruk kalici
 * hale getirilse bile (ADR-015) is yine ayni Express surecine bagli kalirdi;
 * "ML isleri API surecinden ayrilmis worker tarafindan tuketilir" (YAPILACAK
 * P2) sarti saglanamazdi.
 *
 * Burada her sey DUZ VERI alir: organizasyon kimligi, e-posta, hedef kolon,
 * ufuk. `req` yok. Boylece ayni kod hem HTTP isteginden hem de ayri bir
 * worker surecinden cagrilabilir.
 */

import { CombinedDataset } from '../datasets/combined';
import { buildFullValidatedAnalysis } from './pipeline';
import { analyzeWithFastApi, MlServiceError } from './serviceClient';
import { explainTimeSeriesAnomalies } from './anomalyExplanation';
import logger from '../../lib/logger';
import { createAnalysisRun } from '../../lib/analysisDb';
import { addAuditLog } from '../../lib/db';
import { recordFeatureUsage, recordObservation } from '../../lib/metrics';
import { recordAnalysisTrace } from '../../lib/analysisTraceDb';
import { recordTenantCost } from '../../lib/tenantCostDb';
import { buildDataDriftProfile, evaluateAndStoreDrift } from '../intelligence/drift';

/**
 * Analizi calistirir; ML servisi erisilemezse yerlesik motora duser.
 *
 * YEDEGE DUSME POLITIKASI (rotadan aynen tasindi, davranis degismedi):
 * Her hatada yedege dusmek yanlistir. ML servisi "bu veri analiz edilemez"
 * dediginde (4xx) yerlesik motorla devam etmek, gercek bir veri sorununu
 * gizleyip kullaniciya zayif bir sonucu sorunsuzmus gibi sunar. Yalnizca
 * ALTYAPI hatalari (ulasilamama, zaman asimi, 5xx, yapilandirilmamis servis)
 * yedegi tetikler; veri hatalari yuzeye cikar.
 *
 * 404 bilerek "veri problemi" sayilmaz: bu HICBIR ZAMAN belirli bir veri seti
 * hakkinda mesru bir yanit olamaz (o, 422 ile ifade edilir) — daima bir
 * dagitim/surum uyusmazligidir.
 */
export async function runMlAnalysis(
  organizationId: string,
  dataset: CombinedDataset,
  targetColumn: string | null,
  periods: number
): Promise<Record<string, unknown>> {
  const analysisBody = { target_column: targetColumn, periods };
  try {
    const serviceResult = await analyzeWithFastApi(organizationId, dataset, analysisBody);
    const service = serviceResult as Record<string, any>;
    const anomalyExplanations = explainTimeSeriesAnomalies(
      dataset.file_content,
      String(service.target_column ?? targetColumn ?? '') || null
    );
    return {
      ...service,
      anomalies: {
        ...(service.anomalies || {}),
        time_series_explanations: anomalyExplanations
      },
      engine: 'ml_service' as const
    };
  } catch (fastApiErr) {
    const status = fastApiErr instanceof MlServiceError ? fastApiErr.serviceStatus : 0;
    const isDataProblem = status >= 400 && status < 500 && status !== 404;
    if (isDataProblem) {
      logger.warn('ML servisi veriyi reddetti; yedek motora düşülmedi.', { status });
      throw fastApiErr;
    }

    logger.info('ML servisine ulaşılamadı, yerleşik yedek motor devreye alındı.', {
      status,
      error: (fastApiErr as Error).message
    });
    const fallback = buildFullValidatedAnalysis(dataset.file_content, dataset.filename, targetColumn, periods);
    if (!fallback.forecast) {
      // Yedek motor da sonuc uretemediyse basarisizligi gizlemeyiz.
      throw new MlServiceError(503, 'ML servisi yanıt vermedi ve yerleşik motor bu veriden doğrulanabilir bir tahmin üretemedi.');
    }
    return {
      ...fallback,
      anomalies: {
        ...fallback.anomalies,
        time_series_explanations: explainTimeSeriesAnomalies(dataset.file_content, fallback.target_column)
      },
      warnings: [
        'YEDEK_MOTOR: ML servisine ulaşılamadığı için analiz yerleşik yedek motorla üretildi; sonuçlar servis modelleri kadar ayrıntılı değildir.',
        ...(Array.isArray(fallback.warnings) ? fallback.warnings : [])
      ]
    };
  }
}

export interface PersistAnalysisInput {
  organizationId: string;
  /** Analizi isteyen kullanicinin e-postasi (`req.user.email` karsiligi). */
  createdBy: string;
  /** Denetim kaydi icin istemci IP'si; worker yolunda bilinmeyebilir. */
  requestIp?: string;
  /** Uctan uca izleme kimligi (`x-request-id` karsiligi). */
  traceId?: string;
  dataset: CombinedDataset;
  targetColumn: string | null;
  periods: number;
  result: Record<string, unknown>;
  computeDurationMs: number;
}

/**
 * Analiz sonucunu kalici hale getirir: drift, analiz kaydi, iz, maliyet ve
 * denetim kaydi.
 *
 * `req` yerine duz alanlar alir; davranis rotadaki halinden degismedi.
 */
export async function persistMlAnalysis(input: PersistAnalysisInput): Promise<Record<string, unknown>> {
  const { organizationId } = input;
  const forecast = input.result.forecast as Record<string, any> | null | undefined;
  if (typeof forecast?.confidence === 'number') recordObservation('forecast_confidence', forecast.confidence);
  if (typeof forecast?.metrics?.smape === 'number') recordObservation('forecast_smape', forecast.metrics.smape);
  if (typeof forecast?.metrics?.mae === 'number') recordObservation('forecast_mae', forecast.metrics.mae);
  recordFeatureUsage(
    `ml_engine_${String(input.result.engine ?? 'validated_ml_pipeline').toLowerCase().replace(/[^a-z0-9_]+/g, '_')}`
  );

  const drift = await evaluateAndStoreDrift(
    organizationId,
    `forecast:${input.dataset.datasetIds.join(',')}:${input.targetColumn ?? 'auto'}`,
    'forecast',
    buildDataDriftProfile(input.dataset.file_content, {
      forecastConfidence: typeof forecast?.confidence === 'number' ? forecast.confidence : null,
      forecastSmape: typeof forecast?.metrics?.smape === 'number' ? forecast.metrics.smape : null,
      forecastMae: typeof forecast?.metrics?.mae === 'number' ? forecast.metrics.mae : null,
      predictionMean:
        Array.isArray(forecast?.data) && forecast.data.length > 0
          ? forecast.data.reduce(
              (sum: number, point: Record<string, unknown>) => sum + Number(point.predicted ?? point.value ?? 0),
              0
            ) / forecast.data.length
          : null
    })
  );
  const enrichedResult: Record<string, unknown> = { ...input.result, drift };

  const run = await createAnalysisRun({
    organizationId,
    createdBy: input.createdBy,
    datasetIds: input.dataset.datasetIds,
    datasetFilename: input.dataset.filename,
    targetColumn: input.targetColumn,
    periods: input.periods,
    result: enrichedResult
  });

  await recordAnalysisTrace(organizationId, {
    traceId: String(input.traceId),
    eventType: 'ml.analysis',
    datasetIds: input.dataset.datasetIds,
    model: { engine: enrichedResult.engine ?? 'validated_ml_pipeline', analysisRunId: run.id },
    calculation: { targetColumn: input.targetColumn, periods: input.periods },
    sources: input.dataset.filenames,
    status: 'success'
  });

  await recordTenantCost(organizationId, {
    type: 'ml_compute',
    quantity: 1,
    unit: 'run',
    durationMs: input.computeDurationMs,
    traceId: String(input.traceId),
    metadata: { analysisRunId: run.id, engine: enrichedResult.engine ?? 'validated_ml_pipeline' }
  });

  void addAuditLog(
    organizationId,
    'ML Analysis Completed',
    `Doğrulamalı analiz tamamlandı: ${input.dataset.filename}; hedef=${input.targetColumn || 'otomatik'}; ufuk=${input.periods}; run=${run.id}`,
    input.requestIp,
    input.createdBy
  ).catch((error) => logger.warn('Analiz audit kaydı yazılamadı.', { error }));

  return { ...enrichedResult, analysisRunId: run.id, traceId: input.traceId };
}
