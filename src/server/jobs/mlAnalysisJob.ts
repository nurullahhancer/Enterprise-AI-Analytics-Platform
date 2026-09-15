/**
 * ML ANALIZI — dayanikli kuyruga tasinmis hali (ADR-015, YAPILACAK P2).
 *
 * ONCEKI HAL: `routes/ml.ts` isi bir fonksiyon KAPANISI olarak veriyordu ve o
 * kapanis istek baglamini (`req`, `dataset`, kota rezervasyonu, onbellek)
 * yakaliyordu. Kapanis serilestirilemez; bu yuzden is, kuyruk kalici olsa bile
 * ayni Express surecine bagli kalirdi.
 *
 * SIMDI: is yalnizca REFERANS tasir (asagidaki `MlAnalysisPayload`). Worker
 * veri setini kendisi tazeler ve analizi `analysisRunner` uzerinden calistirir.
 * Ayni kod ayri bir konteynerde calisabilir.
 *
 * PAYLOAD'DA HAM VERI YOKTUR. `platform_jobs.payload_ref` yalnizca kimlikler
 * ve parametreler tutar; CSV icerigi tabloya YAZILMAZ (ADR-015).
 */

import { getCombinedUserDataset } from '../datasets/combined';
import { persistMlAnalysis, runMlAnalysis } from '../ml/analysisRunner';
import { MlServiceError } from '../ml/serviceClient';
import { refundUsage } from '../../lib/saasDb';
import logger from '../../lib/logger';
import { JobHandler, TransientJobError, registerJobHandler } from './worker';

export const ML_ANALYSIS_JOB_TYPE = 'ml.analysis';

export interface MlAnalysisPayload {
  /** Analizi isteyen kullanicinin e-postasi. */
  requestedBy: string;
  targetColumn: string | null;
  periods: number;
  /**
   * Kuyruga alindigi andaki kapsam.
   *
   * NEDEN SAKLANIYOR: worker veri setini calisma aninda TAZELER. Kullanici bu
   * arada dosya yukler veya "inceleme disi birak" derse kapsam degisir ve
   * worker BASKA bir veriyi analiz eder. Kullanici ekranda gordugu veri icin
   * sonuc bekliyordu; sessizce farkli bir veriyi analiz etmek, yanlis sayiyi
   * dogruymus gibi sunmaktir. Kapsam degistiyse is KALICI olarak basarisiz
   * olur ve kullanici yeniden calistirir.
   */
  datasetIds: number[];
  traceId?: string;
  requestIp?: string;
}

export function encodeMlAnalysisPayload(payload: MlAnalysisPayload): string {
  return JSON.stringify(payload);
}

export function decodeMlAnalysisPayload(raw: string): MlAnalysisPayload {
  const parsed = JSON.parse(raw) as Partial<MlAnalysisPayload>;
  if (!parsed || typeof parsed !== 'object') throw new Error('İş referansı çözümlenemedi.');
  if (typeof parsed.requestedBy !== 'string' || !parsed.requestedBy) {
    throw new Error('İş referansında istek sahibi yok.');
  }
  if (!Number.isInteger(parsed.periods) || (parsed.periods as number) < 1 || (parsed.periods as number) > 12) {
    throw new Error('İş referansındaki tahmin ufku geçersiz.');
  }
  if (!Array.isArray(parsed.datasetIds)) {
    throw new Error('İş referansında veri seti kapsamı yok.');
  }
  return {
    requestedBy: parsed.requestedBy,
    targetColumn: typeof parsed.targetColumn === 'string' ? parsed.targetColumn : null,
    periods: parsed.periods as number,
    datasetIds: parsed.datasetIds.map((id) => Number(id)).filter((id) => Number.isFinite(id)),
    traceId: typeof parsed.traceId === 'string' ? parsed.traceId : undefined,
    requestIp: typeof parsed.requestIp === 'string' ? parsed.requestIp : undefined
  };
}

function ayniKapsam(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const sirali = (liste: readonly number[]) => [...liste].sort((x, y) => x - y);
  const [birinci, ikinci] = [sirali(a), sirali(b)];
  return birinci.every((deger, index) => deger === ikinci[index]);
}

/**
 * Kota iadesi.
 *
 * Kota is KUYRUGA ALINIRKEN tuketilir (kullanici hemen 202 alir). Is kalici
 * olarak basarisiz olursa iade edilir. GECICI hatada iade EDILMEZ: is yeniden
 * denenecektir ve her denemede iade etmek kotayi anlamsizlastirirdi.
 */
async function kotaIadeEt(organizationId: string): Promise<void> {
  try {
    await refundUsage(organizationId, 'ml_runs');
  } catch (error) {
    logger.error('Başarısız ML işi için kota rezervasyonu iade edilemedi.', { error });
  }
}

export const mlAnalysisHandler: JobHandler = async (job, progress) => {
  const payload = decodeMlAnalysisPayload(job.payloadRef);

  try {
    await progress(10, 'preparing_data');

    const dataset = await getCombinedUserDataset(job.organizationId);
    if (!dataset) {
      throw new Error('Analiz kapsamında veri seti bulunamadı; dosyalar silinmiş olabilir.');
    }
    if (!ayniKapsam(dataset.datasetIds, payload.datasetIds)) {
      throw new Error(
        'Analiz kapsamı iş kuyruğa alındıktan sonra değişti (dosya eklendi, silindi veya kapsam dışına alındı). ' +
          'Sonuç, istediğiniz veriye ait olmayacağı için üretilmedi; analizi yeniden başlatın.'
      );
    }

    await progress(25, 'analyzing');
    const computeStarted = performance.now();
    const result = await runMlAnalysis(job.organizationId, dataset, payload.targetColumn, payload.periods);

    await progress(85, 'persisting_result');
    const persisted = await persistMlAnalysis({
      organizationId: job.organizationId,
      createdBy: payload.requestedBy,
      requestIp: payload.requestIp,
      traceId: payload.traceId ?? job.correlationId ?? undefined,
      dataset,
      targetColumn: payload.targetColumn,
      periods: payload.periods,
      result,
      computeDurationMs: performance.now() - computeStarted
    });

    await progress(98, 'finalizing');
    return persisted;
  } catch (error) {
    /**
     * ML servisinin ULASILAMAMASI gecici bir altyapi hatasidir; yeniden
     * denenmelidir. Servisin veriyi REDDETMESI (4xx) kalicidir: ayni veriyi
     * uc kez gondermek ayni reddi uc kez alir.
     *
     * `runMlAnalysis` zaten altyapi hatalarinda yerlesik motora duser; buraya
     * `MlServiceError` ulastiysa ya veri reddedilmistir ya da yedek motor da
     * uretemedigi icin 503 firlatilmistir. Ikincisi geciciddir.
     */
    const gecici = error instanceof MlServiceError && error.serviceStatus >= 500;
    if (!gecici) await kotaIadeEt(job.organizationId);
    if (gecici) {
      throw new TransientJobError(error instanceof Error ? error.message : 'ML servisi yanıt vermedi.');
    }
    throw error;
  }
};

let kayitliMi = false;

/** Uygulama acilisinda bir kez cagrilir. Tekrar cagrilmasi zararsizdir. */
export function registerMlAnalysisJob(): void {
  if (kayitliMi) return;
  registerJobHandler(ML_ANALYSIS_JOB_TYPE, mlAnalysisHandler);
  kayitliMi = true;
}

/** Testler icin kayit bayragini sifirlar. */
export function __resetMlAnalysisJobRegistration(): void {
  kayitliMi = false;
}
