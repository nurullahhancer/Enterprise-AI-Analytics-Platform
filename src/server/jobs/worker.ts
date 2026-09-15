/**
 * IS CALISTIRICI (WORKER) — dayanikli kuyrugun tuketici tarafi (ADR-015).
 *
 * `src/lib/jobStore.ts` yalnizca DURUM yonetir; bu modul isleri CALISTIRIR.
 * Ayrim bilincli: durum gecisleri (sahiplenme, retry, DLQ) gercek bir ML isi
 * calistirmadan test edilebilmelidir.
 *
 * NEDEN KAPANIS (closure) DEGIL, KAYITLI ISLEYICI (handler registry):
 *
 * Bugunku `src/server/ml/jobQueue.ts` ise bir fonksiyon KAPANISI olarak alir:
 *
 *     enqueueJob(email, fileContent, { run: async (progress) => { ... } })
 *
 * Bu, ayri bir worker SURECINE tasinamaz — fonksiyon serilestirile­mez. Bu
 * yuzden kuyruk kalici hale getirilse bile is yine ayni surece bagli kalirdi.
 *
 * Burada is, `job_type` ile KAYITLI bir isleyiciye ve `payload_ref` ile bir
 * veri referansina baglanir. Worker isi kimin kuyruga aldigini bilmez; yalnizca
 * turu ve referansi bilir. Boylece ayni kod ayri bir konteynerde calisabilir.
 */

import crypto from 'node:crypto';
import logger from '../../lib/logger';
import { recordOperation } from '../../lib/metrics';
import {
  JobRecord,
  claimNextJob,
  completeJob,
  failJob,
  heartbeatJob,
  publishQueueDepth,
  reclaimExpiredLeases
} from '../../lib/jobStore';

/**
 * Isleyici, isin gercek isini yapar.
 *
 * `progress` cagrisi kalp atisidir: hem ilerlemeyi yazar hem kiralamayi uzatir.
 * `false` donerse worker isin sahipligini KAYBETMISTIR (iptal edildi veya
 * kiralama dustu) ve isleyici mumkun oldugunca erken durmalidir.
 */
export type JobHandler = (
  job: JobRecord,
  progress: (value: number, stage: string) => Promise<boolean>
) => Promise<unknown>;

/**
 * Isleyicinin firlattigi hata yeniden denenebilir mi?
 *
 * Varsayilan `transient` DEGIL, `permanent`'tir. Sebep: bilinmeyen bir hatayi
 * uc kez tekrarlamak, ayni hatayi uc kez uretmekten baska bir sey yapmaz ve
 * gercek sorunu DLQ gurultusu altinda gizler. Yeniden denenmesi gereken
 * hatalar ACIKCA isaretlenir.
 */
export class TransientJobError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'TransientJobError';
  }
}

const handlers = new Map<string, JobHandler>();

export function registerJobHandler(jobType: string, handler: JobHandler): void {
  if (handlers.has(jobType)) {
    throw new Error(`Bu iş türü için zaten bir işleyici kayıtlı: ${jobType}`);
  }
  handlers.set(jobType, handler);
}

export function registeredJobTypes(): string[] {
  return [...handlers.keys()];
}

/** Testler arasinda kayit defterini temizler. Uretim yolunda kullanilmaz. */
export function clearJobHandlers(): void {
  handlers.clear();
}

function boundedEnvInt(name: string, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(Math.floor(parsed), maximum));
}

export interface WorkerOptions {
  /** Kuyruk bosken iki yoklama arasindaki bekleme. */
  pollIntervalMs?: number;
  /** Bu worker'in ayni anda calistiracagi is sayisi. */
  concurrency?: number;
  /** Suresi dolmus kiralamalarin taranma araligi. */
  reclaimIntervalMs?: number;
  /** Tanimlanirsa yalnizca bu turler tuketilir; yoksa kayitli tum turler. */
  jobTypes?: readonly string[];
  workerId?: string;
  /**
   * Arka plan yoklama dongusu hemen baslasin mi? Varsayilan `true`.
   *
   * `false` yalnizca TESTLERDE anlamlidir: `runOnce()` ile deterministik tek
   * adim calistirmak icin. Donguyle birlikte kullanildiginda `runOnce()`
   * arka plandaki dongunun isi kapmasi yuzunden `false` donebilir.
   */
  autoStart?: boolean;
}

export interface WorkerHandle {
  readonly workerId: string;
  /** Kontrollu kapanis: calisan isin BITMESINI bekler. */
  stop(): Promise<void>;
  /** Test icin: tek bir tur calistirir, is bulunduysa true doner. */
  runOnce(): Promise<boolean>;
}

/**
 * Tek bir isi bastan sona yurutur.
 *
 * Hata yolunda `failJob` cagrilir; oradaki karar agaci retry/DLQ ayrimini
 * yapar (bkz. `jobStore.failJob`).
 */
async function executeJob(job: JobRecord, workerId: string): Promise<void> {
  const handler = handlers.get(job.jobType);
  if (!handler) {
    // Isleyicisi olmayan is SONSUZA KADAR yeniden denenmemeli: bu bir dagitim
    // hatasidir (worker eski surum), veri hatasi degil. Kalici olarak
    // basarisiz isaretlenir ve operasyon gorur.
    await failJob(job.organizationId, job.id, workerId, {
      message: `Bu iş türü için kayıtlı işleyici yok: ${job.jobType}`,
      kind: 'permanent'
    });
    logger.error('Kayıtlı işleyicisi olmayan iş alındı.', { jobId: job.id, jobType: job.jobType });
    return;
  }

  const started = performance.now();
  const progress = async (value: number, stage: string): Promise<boolean> =>
    heartbeatJob(job.organizationId, job.id, workerId, { value, stage });

  /**
   * BASARI DA LOGLANIR.
   *
   * Once yalnizca hata yolunda log vardi. Ayri worker konteynerleriyle
   * calisirken bu, "isi hangi worker aldi, ne kadar surdu" sorusunu cevapsiz
   * birakiyordu; operasyonun elinde yalnizca veritabani satiri kaliyordu.
   * Kuyruk derinligi artarken hangi worker'in tikandigini gormek icin gerekli.
   */
  logger.info('İş alındı.', { jobId: job.id, jobType: job.jobType, workerId, attempt: job.attempts });

  try {
    const result = await handler(job, progress);
    const yazildi = await completeJob(job.organizationId, job.id, workerId, result);
    if (!yazildi) {
      // Is bu sirada iptal edilmis veya kiralama dusmus olabilir. Sonuc
      // kaybolur ama bu SESSIZ gecmez.
      logger.warn('İş tamamlandı fakat sahiplik kaybedilmişti; sonuç yazılmadı.', {
        jobId: job.id,
        workerId
      });
    }
    const gecenMs = performance.now() - started;
    recordOperation('job_execution', gecenMs, true);
    logger.info('İş tamamlandı.', {
      jobId: job.id,
      jobType: job.jobType,
      workerId,
      durationMs: Math.round(gecenMs),
      persisted: yazildi
    });
  } catch (error) {
    const transient = error instanceof TransientJobError;
    const message = error instanceof Error ? error.message : 'İş başarısız oldu.';
    const durum = await failJob(job.organizationId, job.id, workerId, {
      message,
      kind: transient ? 'transient' : 'permanent'
    });
    recordOperation('job_execution', performance.now() - started, false);
    logger.warn('İş başarısız oldu.', {
      jobId: job.id,
      jobType: job.jobType,
      kind: transient ? 'transient' : 'permanent',
      nextStatus: durum
    });
  }
}

/**
 * Worker'i baslatir.
 *
 * KONTROLLU KAPANIS: `stop()` once yeni is ALMAYI durdurur, sonra calisan
 * islerin bitmesini bekler. Isi ortasinda kesmek, kiralamanin dolmasini
 * beklemek demektir; bu da gereksiz bir retry gecikmesi yaratir.
 */
export function startJobWorker(options: WorkerOptions = {}): WorkerHandle {
  const workerId = options.workerId ?? `worker_${crypto.randomBytes(6).toString('hex')}`;
  const pollIntervalMs = options.pollIntervalMs ?? boundedEnvInt('JOB_POLL_INTERVAL_MS', 1_000, 50, 60_000);
  const concurrency = options.concurrency ?? boundedEnvInt('JOB_WORKER_CONCURRENCY', 1, 1, 16);
  const reclaimIntervalMs = options.reclaimIntervalMs ?? boundedEnvInt('JOB_RECLAIM_INTERVAL_MS', 30_000, 1_000, 10 * 60_000);

  let durduruluyor = false;
  const calisanlar = new Set<Promise<void>>();
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let reclaimTimer: ReturnType<typeof setInterval> | undefined;

  const hedefTurler = (): string[] => [...(options.jobTypes ?? registeredJobTypes())];

  async function turCalistir(): Promise<boolean> {
    if (durduruluyor) return false;
    const turler = hedefTurler();
    if (turler.length === 0) return false;
    if (calisanlar.size >= concurrency) return false;

    const job = await claimNextJob(turler, workerId);
    if (!job) return false;

    /**
     * KAPANIS YARISINI KAPAT.
     *
     * Olculdu: `stop()` cagrildiginda UCUSTA olan bir `claimNextJob` geri
     * dondugunde is yine de calistiriliyordu — yani "kapandiktan sonra yeni is
     * alinmaz" sozu tutulmuyordu. Ustteki `durduruluyor` kontrolu yetmez,
     * cunku bayrak `await` sirasinda degisebilir.
     *
     * Sahiplenilen isi oylece birakmak da yanlis olurdu: is kiralama suresi
     * dolana kadar `running` durumunda asili kalirdi. Gecici hata olarak geri
     * verilir; boylece baska bir worker onu hemen devralabilir.
     */
    if (durduruluyor) {
      await failJob(job.organizationId, job.id, workerId, {
        message: 'Worker kapanıyor; iş kuyruğa iade edildi.',
        kind: 'transient'
      });
      return false;
    }

    const gorev = executeJob(job, workerId).finally(() => {
      calisanlar.delete(gorev);
    });
    calisanlar.add(gorev);
    return true;
  }

  async function dongu(): Promise<void> {
    if (durduruluyor) return;
    try {
      // Kuyrukta is oldugu surece beklemeden devam et; bosaldiginda yoklama
      // araligi kadar bekle.
      let alindi = true;
      while (alindi && !durduruluyor) {
        alindi = await turCalistir();
      }
    } catch (error) {
      logger.error('Worker döngüsünde hata.', {
        workerId,
        message: error instanceof Error ? error.message : String(error)
      });
    } finally {
      if (!durduruluyor) pollTimer = setTimeout(() => void dongu(), pollIntervalMs);
    }
  }

  reclaimTimer = setInterval(() => {
    void reclaimExpiredLeases().catch((error) => {
      logger.error('Kiralama geri alma başarısız.', {
        message: error instanceof Error ? error.message : String(error)
      });
    });
    void publishQueueDepth().catch(() => undefined);
  }, reclaimIntervalMs);
  // Zamanlayici surecin kapanmasini engellemesin.
  reclaimTimer.unref?.();

  if (options.autoStart !== false) void dongu();

  return {
    workerId,
    async stop() {
      durduruluyor = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (reclaimTimer) clearInterval(reclaimTimer);
      // Calisan isler BITENE kadar bekle: yarim kesmek gereksiz retry uretir.
      await Promise.allSettled([...calisanlar]);
    },
    async runOnce() {
      const alindi = await turCalistir();
      await Promise.allSettled([...calisanlar]);
      return alindi;
    }
  };
}
