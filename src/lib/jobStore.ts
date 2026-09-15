/**
 * DAYANIKLI IS KUYRUGU — kalici depo (ADR-015).
 *
 * Bu modul yalnizca is DURUMUNU yonetir; isin kendisini calistirmaz.
 * Calistirma `src/server/jobs/worker.ts` icindedir. Ayrimin sebebi: durum
 * gecisleri (sahiplenme, retry, DLQ) tek basina test edilebilir olmalidir;
 * gercek ML isi calistirmadan.
 *
 * Onceki hal ve neden degisti: bkz. `docs/ADR-015-durable-job-queue.md`.
 */

import crypto from 'node:crypto';
import { database, QueryExecutor } from './database';
import { addAuditLog, databaseReady } from './db';
import logger from './logger';
import { recordObservation, setOperationalGauge } from './metrics';

export type JobStatus =
  | 'queued'
  | 'running'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'dead_letter';

/** Terminal durumlar: bir daha sahiplenilmez. */
const TERMINAL: ReadonlySet<JobStatus> = new Set(['completed', 'failed', 'cancelled', 'dead_letter']);

/** Sahiplenilebilir durumlar. `retrying`, `available_at` gelince sahiplenilir. */
const CLAIMABLE: readonly JobStatus[] = ['queued', 'retrying'];

export interface JobRecord {
  id: string;
  organizationId: string;
  jobType: string;
  status: JobStatus;
  requestedBy: string;
  idempotencyKey: string | null;
  payloadRef: string;
  correlationId: string | null;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  progress: number;
  stage: string;
  result: unknown;
  errorMessage: string | null;
  errorKind: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export class JobQuotaError extends Error {
  readonly code = 'JOB_QUOTA_EXCEEDED';
  constructor(message: string) {
    super(message);
    this.name = 'JobQuotaError';
  }
}

/**
 * Yeniden denenebilir mi?
 *
 * NEDEN AYRIM: gecici bir ag hatasi ile "bu CSV bozuk" hatasi ayni degildir.
 * Ikincisini uc kez denemek ayni sonucu uc kez uretir; yalnizca gecikme ve
 * kaynak harcar. Dogrulama hatalari DOGRUDAN `failed` olur, retry edilmez.
 */
export type JobErrorKind = 'transient' | 'permanent';

function boundedEnvInt(name: string, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(Math.floor(parsed), maximum));
}

export function jobLeaseMs(): number {
  return boundedEnvInt('JOB_LEASE_MS', 120_000, 10_000, 30 * 60_000);
}

export function jobMaxAttempts(): number {
  return boundedEnvInt('JOB_MAX_ATTEMPTS', 3, 1, 10);
}

/**
 * Ustel bekleme. 1. hata -> ~2sn, 2. -> ~4sn, 3. -> ~8sn (tavan uygulanir).
 *
 * NEDEN JITTER YOK: bu kuyruk yoklama (polling) tabanlidir ve worker sayisi
 * tek haneli. Es zamanli gurleme (thundering herd) riski yok; jitter eklemek
 * testleri belirsizlestirmekten baska bir sey yapmazdi.
 */
export function retryDelayMs(attempts: number): number {
  const base = boundedEnvInt('JOB_RETRY_BASE_MS', 2_000, 100, 60_000);
  const cap = boundedEnvInt('JOB_RETRY_MAX_MS', 5 * 60_000, 1_000, 60 * 60_000);
  return Math.min(cap, base * 2 ** Math.max(0, attempts - 1));
}

/**
 * SQLite ile PostgreSQL zaman bicimleri farklidir; ISO metnini dogrudan
 * karsilastirmak SQLite'ta satirlari SESSIZCE disarida birakir. Ayni hata daha
 * once `traceRetentionDb` ve `tenantCostDb` icinde yasandi.
 */
function timeLiteral(executor: QueryExecutor, when: Date): string {
  const iso = when.toISOString();
  return executor.dialect === 'sqlite' ? iso.replace('T', ' ').replace('Z', '') : iso;
}

function nowLiteral(executor: QueryExecutor): string {
  return timeLiteral(executor, new Date());
}

interface JobRow {
  id: string;
  organization_id: string;
  job_type: string;
  status: string;
  requested_by: string;
  idempotency_key: string | null;
  payload_ref: string;
  correlation_id: string | null;
  attempts: number;
  max_attempts: number;
  available_at: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  progress: number;
  stage: string;
  result_json: string | null;
  error_message: string | null;
  error_kind: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function toIso(value: string | null): string | null {
  if (!value) return null;
  const text = String(value);
  // SQLite "YYYY-MM-DD HH:MM:SS" dondurur; Date bunu yerel saat sanabilir.
  const normalized = /^\d{4}-\d{2}-\d{2} /.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : text;
}

function mapRow(row: JobRow): JobRecord {
  let result: unknown = undefined;
  if (row.result_json) {
    try {
      result = JSON.parse(row.result_json);
    } catch {
      // Bozuk JSON sessizce yutulmaz: sonucu olmayan ama tamamlanmis bir is,
      // cagirana `undefined` doner ve log kaydi birakir.
      logger.warn('İş sonucu JSON olarak çözülemedi.', { jobId: row.id });
    }
  }
  return {
    id: row.id,
    organizationId: row.organization_id,
    jobType: row.job_type,
    status: row.status as JobStatus,
    requestedBy: row.requested_by,
    idempotencyKey: row.idempotency_key,
    payloadRef: row.payload_ref,
    correlationId: row.correlation_id,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 0,
    availableAt: toIso(row.available_at)!,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: toIso(row.lease_expires_at),
    progress: Number(row.progress) || 0,
    stage: row.stage,
    result,
    errorMessage: row.error_message,
    errorKind: row.error_kind,
    createdAt: toIso(row.created_at)!,
    updatedAt: toIso(row.updated_at)!,
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at)
  };
}

const COLUMNS = `id, organization_id, job_type, status, requested_by, idempotency_key, payload_ref,
  correlation_id, attempts, max_attempts, available_at, lease_owner, lease_expires_at, progress,
  stage, result_json, error_message, error_kind, created_at, updated_at, started_at, finished_at`;

/**
 * KIRACI DOLASMA — RLS ile calismanin TEK yolu.
 *
 * `platform_jobs` forced RLS kapsamindadir. Kiraci baglami olmayan bir sorgu
 * PostgreSQL'de HICBIR satir gormez; hata da vermez, sessizce bos doner. Bu,
 * bu modulun ilk halinde gercek bir kusurdu: worker kuyrugu bos saniyor,
 * hicbir is islenmiyordu ve SQLite testleri (RLS'siz) bunu yakalamiyordu.
 *
 * Cozum, deponun baska yerinde zaten kullanilan desendir (bkz.
 * `src/lib/connectorSyncDb.ts` icindeki zamanlayici): kuruluslari listele,
 * her biri icin `tenantTransaction` ac.
 *
 * ADALET SINIRI: kuruluslar kimlik sirasina gore dolasilir, yani ilk kuruluşun
 * isleri once alinir. Bu, kuruluş basina aktif is tavani (`JOB_MAX_ACTIVE_PER_ORG`)
 * sayesinde sinirlidir: tek bir kiraci kuyrugu suresiz dolduramaz. Kiraci
 * sayisi buyudugunde adil siralama ayri bir istir ve olculmeden yapilmamalidir.
 */
async function tenantIds(): Promise<string[]> {
  const rows = await database.all<{ id: string }>('SELECT id FROM saas_organizations ORDER BY id');
  return rows.map((row) => row.id);
}

export interface EnqueueInput {
  organizationId: string;
  jobType: string;
  requestedBy: string;
  /** Veriye ULASILACAK referans. Ham veri buraya KONMAZ (ADR-015). */
  payloadRef: string;
  idempotencyKey?: string | null;
  correlationId?: string | null;
  maxAttempts?: number;
  /** Kuruluş başına aynı anda kaç iş açık olabilir. Aşılırsa JobQuotaError. */
  maxActivePerOrganization?: number;
}

/**
 * Isi kuyruga alir.
 *
 * IDEMPOTENCY: ayni (organizasyon, tur, anahtar) ucluyle ikinci cagri YENI is
 * ACMAZ; mevcut isi doner. Bu, kullanicinin iki kez tiklamasi veya bir
 * yeniden denemenin cift is uretmesini engeller.
 */
export async function enqueueJob(input: EnqueueInput): Promise<JobRecord> {
  await databaseReady;
  const maxAttempts = Math.max(1, Math.min(input.maxAttempts ?? jobMaxAttempts(), 10));
  const activeCap = input.maxActivePerOrganization ?? boundedEnvInt('JOB_MAX_ACTIVE_PER_ORG', 20, 1, 500);

  return database.tenantTransaction(input.organizationId, async (transaction) => {
    if (input.idempotencyKey) {
      const existing = await transaction.get<JobRow>(
        `SELECT ${COLUMNS} FROM platform_jobs
         WHERE organization_id = ? AND job_type = ? AND idempotency_key = ?`,
        [input.organizationId, input.jobType, input.idempotencyKey]
      );
      if (existing) return mapRow(existing);
    }

    const active = await transaction.get<{ total: number | string }>(
      `SELECT COUNT(*) AS total FROM platform_jobs
       WHERE organization_id = ? AND status IN ('queued','running','retrying')`,
      [input.organizationId]
    );
    if (Number(active?.total || 0) >= activeCap) {
      throw new JobQuotaError('Aynı anda çalışabilecek iş sayısı sınırına ulaşıldı.');
    }

    const id = `job_${crypto.randomBytes(16).toString('hex')}`;
    const now = nowLiteral(transaction);
    await transaction.run(
      `INSERT INTO platform_jobs
         (id, organization_id, job_type, status, requested_by, idempotency_key, payload_ref,
          correlation_id, attempts, max_attempts, available_at, progress, stage, created_at, updated_at)
       VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, 0, ?, ?, 0, 'queued', ?, ?)`,
      [
        id,
        input.organizationId,
        input.jobType,
        input.requestedBy,
        input.idempotencyKey ?? null,
        input.payloadRef,
        input.correlationId ?? null,
        maxAttempts,
        now,
        now,
        now
      ]
    );
    const created = await transaction.get<JobRow>(
      `SELECT ${COLUMNS} FROM platform_jobs WHERE id = ?`,
      [id]
    );
    return mapRow(created!);
  });
}

/**
 * Siradaki isi ATOMIK olarak sahiplenir.
 *
 * PostgreSQL: `FOR UPDATE SKIP LOCKED`. Iki worker ayni satiri sahiplenemez;
 * bekleyen worker kilitli satiri atlar, siradakine gecer.
 *
 * SQLite: surucu yazmalari zaten serilestiriyor (bkz. `database.ts` icindeki
 * `serialized`). Ayni garanti farkli yoldan saglanir; `SKIP LOCKED` sozdizimi
 * SQLite'ta yoktur.
 *
 * HER IKI DIALECT'te de guncelleme `status IN ('queued','retrying')` kosuluyla
 * yapilir ve `changes === 0` ise baska bir worker kapmis demektir; o durumda
 * sahiplenme basarisiz sayilir. Bu, SKIP LOCKED'in olmadigi durumda da
 * cift-sahiplenmeyi imkansiz kilar.
 */
export async function claimNextJob(jobTypes: readonly string[], workerId: string): Promise<JobRecord | null> {
  await databaseReady;
  if (jobTypes.length === 0) return null;
  const leaseMs = jobLeaseMs();

  for (const organizationId of await tenantIds()) {
    const claimed = await database.tenantTransaction(organizationId, async (transaction) => {
      const now = nowLiteral(transaction);
      const typePlaceholders = jobTypes.map(() => '?').join(', ');
      const statusPlaceholders = CLAIMABLE.map(() => '?').join(', ');
      const skipLocked = transaction.dialect === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';

      const candidate = await transaction.get<{ id: string }>(
        `SELECT id FROM platform_jobs
         WHERE organization_id = ?
           AND job_type IN (${typePlaceholders})
           AND status IN (${statusPlaceholders})
           AND available_at <= ?
         ORDER BY available_at ASC, created_at ASC
         LIMIT 1${skipLocked}`,
        [organizationId, ...jobTypes, ...CLAIMABLE, now]
      );
      if (!candidate) return null;

      const leaseUntil = timeLiteral(transaction, new Date(Date.now() + leaseMs));
      const updated = await transaction.run(
        `UPDATE platform_jobs
         SET status = 'running',
             attempts = attempts + 1,
             lease_owner = ?,
             lease_expires_at = ?,
             stage = 'starting',
             started_at = COALESCE(started_at, ?),
             updated_at = ?
         WHERE id = ? AND status IN (${statusPlaceholders})`,
        [workerId, leaseUntil, now, now, candidate.id, ...CLAIMABLE]
      );
      // Yaris kaybedildi: baska bir worker ayni satiri kapmis.
      if (updated.changes === 0) return null;

      const row = await transaction.get<JobRow>(`SELECT ${COLUMNS} FROM platform_jobs WHERE id = ?`, [candidate.id]);
      return row ? mapRow(row) : null;
    });
    if (claimed) return claimed;
  }
  return null;
}

/**
 * Kiralamayi uzatir ve ilerleme bildirir.
 *
 * Sahiplik kontrolu sarttir: `lease_owner = ?`. Kiralamasi dusmus, isi baska
 * worker'a gecmis bir surec ilerleme yazmaya devam ederse iki worker ayni isin
 * durumunu ezerdi. Sahibi olmayan calp atisi `false` doner ve worker isi
 * birakmalidir.
 */
export async function heartbeatJob(
  organizationId: string,
  jobId: string,
  workerId: string,
  progress?: { value: number; stage: string }
): Promise<boolean> {
  await databaseReady;
  const leaseMs = jobLeaseMs();
  return database.tenantTransaction(organizationId, async (transaction) => {
    /**
     * NEDEN ILERLEME SQL'DE HESAPLANMIYOR:
     *
     * Ilk yazimda `MAX(progress, ?)` kullanildi. SQLite'ta `MAX` iki argumanli
     * SKALER bir fonksiyondur; PostgreSQL'de `MAX` bir TOPLAMA fonksiyonudur ve
     * iki argumanli hali YOKTUR (karsiligi `GREATEST`). PostgreSQL sonucu:
     * `function max(integer, unknown) does not exist`. Ayrica `? IS NULL` gibi
     * tipsiz parametreler PostgreSQL'de tip cikarimini bozuyordu.
     *
     * Dialect'e gore SQL dallandirmak yerine hesap JS'e alindi: tek kod yolu,
     * tip cikarimi sorunu yok. Islem (transaction) icinde okundugu icin
     * atomiklik korunur.
     */
    const current = await transaction.get<{ progress: number; stage: string }>(
      `SELECT progress, stage FROM platform_jobs
       WHERE id = ? AND lease_owner = ? AND status = 'running'`,
      [jobId, workerId]
    );
    if (!current) return false;

    const now = nowLiteral(transaction);
    const leaseUntil = timeLiteral(transaction, new Date(Date.now() + leaseMs));
    const nextProgress = progress
      ? Math.max(Number(current.progress) || 0, Math.max(0, Math.min(95, Math.round(progress.value))))
      : Number(current.progress) || 0;
    const nextStage = progress ? String(progress.stage || 'running').slice(0, 60) : current.stage;

    const result = await transaction.run(
      `UPDATE platform_jobs
       SET lease_expires_at = ?, progress = ?, stage = ?, updated_at = ?
       WHERE id = ? AND lease_owner = ? AND status = 'running'`,
      [leaseUntil, nextProgress, nextStage, now, jobId, workerId]
    );
    return result.changes > 0;
  });
}

export async function completeJob(
  organizationId: string,
  jobId: string,
  workerId: string,
  result: unknown
): Promise<boolean> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const now = nowLiteral(transaction);
    let serialized: string | null = null;
    try {
      serialized = result === undefined ? null : JSON.stringify(result);
    } catch {
      // Dairesel referans gibi bir durumda is BASARISIZ sayilmaz — hesap
      // yapilmistir — ama sonuc kaydedilemedigi acikca yazilir.
      logger.warn('İş sonucu JSON olarak yazılamadı.', { jobId });
    }
    const updateResult = await transaction.run(
      `UPDATE platform_jobs
       SET status = 'completed', progress = 100, stage = 'completed',
           result_json = ?, error_message = NULL, error_kind = NULL,
           lease_owner = NULL, lease_expires_at = NULL,
           finished_at = ?, updated_at = ?
       WHERE id = ? AND lease_owner = ? AND status = 'running'`,
      [serialized, now, now, jobId, workerId]
    );
    if (updateResult.changes > 0) recordObservation('job_completed', 1);
    return updateResult.changes > 0;
  });
}

/**
 * Isi basarisiz isaretler.
 *
 * KARAR AGACI:
 *   permanent            -> `failed` (retry YOK)
 *   transient, deneme var -> `retrying`, `available_at = now + backoff`
 *   transient, deneme bitti -> `dead_letter`
 *
 * NEDEN `dead_letter` ayri bir durum: "uc kez denendi ve olmadi" ile "girdi
 * zaten gecersizdi" operasyonel olarak farkli seylerdir. Ilki incelenip
 * yeniden oynatilabilir; ikincisi veri duzeltmesi ister.
 */
export async function failJob(
  organizationId: string,
  jobId: string,
  workerId: string,
  error: { message: string; kind: JobErrorKind }
): Promise<JobStatus | null> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const now = nowLiteral(transaction);
    const row = await transaction.get<JobRow>(
      `SELECT ${COLUMNS} FROM platform_jobs WHERE id = ? AND lease_owner = ? AND status = 'running'`,
      [jobId, workerId]
    );
    if (!row) return null;

    const attempts = Number(row.attempts) || 0;
    const maxAttempts = Number(row.max_attempts) || 1;
    const message = String(error.message || 'İş başarısız oldu.').slice(0, 500);

    let nextStatus: JobStatus;
    if (error.kind === 'permanent') nextStatus = 'failed';
    else if (attempts >= maxAttempts) nextStatus = 'dead_letter';
    else nextStatus = 'retrying';

    const availableAt =
      nextStatus === 'retrying'
        ? timeLiteral(transaction, new Date(Date.now() + retryDelayMs(attempts)))
        : row.available_at;
    const finishedAt = nextStatus === 'retrying' ? null : now;

    await transaction.run(
      `UPDATE platform_jobs
       SET status = ?, stage = ?, error_message = ?, error_kind = ?,
           available_at = ?, lease_owner = NULL, lease_expires_at = NULL,
           finished_at = ?, updated_at = ?
       WHERE id = ?`,
      [nextStatus, nextStatus, message, error.kind, availableAt, finishedAt, now, jobId]
    );
    recordObservation(nextStatus === 'dead_letter' ? 'job_dead_letter' : 'job_failed', 1);
    if (nextStatus === 'dead_letter') {
      denetimKaydiYaz(
        organizationId,
        'Job Dead Letter',
        `İş ${attempts} denemeden sonra ölü mektup kuyruğuna alındı: tür=${row.job_type}; id=${jobId}; hata=${message}`,
        row.requested_by
      );
    }
    return nextStatus;
  });
}

/**
 * Suresi dolmus kiralamalari geri alir.
 *
 * Worker OOM ile olur veya konteyner yeniden baslarsa isi kimse serbest
 * birakmaz; `running` durumunda sonsuza kadar asili kalir. Bu fonksiyon
 * kiralamasi gecmis isleri tekrar sahiplenilebilir yapar.
 *
 * Deneme hakki BITMISSE dogrudan `dead_letter`'a gider — aksi halde surekli
 * cakilan bir is sonsuz donguye girer.
 */
export async function reclaimExpiredLeases(): Promise<number> {
  await databaseReady;
  let reclaimed = 0;
  for (const organizationId of await tenantIds()) {
    reclaimed += await database.tenantTransaction(organizationId, async (transaction) => {
      const now = nowLiteral(transaction);
      const expired = await transaction.all<JobRow>(
        `SELECT ${COLUMNS} FROM platform_jobs
         WHERE organization_id = ? AND status = 'running'
           AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
        [organizationId, now]
      );
      let sayac = 0;
      for (const row of expired) {
        const attempts = Number(row.attempts) || 0;
        const maxAttempts = Number(row.max_attempts) || 1;
        const exhausted = attempts >= maxAttempts;
        const result = await transaction.run(
          `UPDATE platform_jobs
           SET status = ?, stage = ?, lease_owner = NULL, lease_expires_at = NULL,
               error_message = COALESCE(error_message, ?), error_kind = COALESCE(error_kind, 'transient'),
               available_at = ?, finished_at = ?, updated_at = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?`,
          [
            exhausted ? 'dead_letter' : 'retrying',
            exhausted ? 'dead_letter' : 'retrying',
            'Worker kiralaması süresi doldu; iş sahipsiz kaldı.',
            now,
            exhausted ? now : null,
            now,
            row.id,
            row.lease_owner
          ]
        );
        if (result.changes > 0) {
          sayac += 1;
          if (exhausted) {
            denetimKaydiYaz(
              organizationId,
              'Job Dead Letter',
              `Sahipsiz kalan iş deneme hakkı bittiği için ölü mektup kuyruğuna alındı: tür=${row.job_type}; id=${row.id}; worker=${row.lease_owner}`,
              row.requested_by
            );
          }
        }
      }
      return sayac;
    });
  }
  if (reclaimed > 0) {
    logger.warn('Süresi dolmuş iş kiralamaları geri alındı.', { reclaimed });
    recordObservation('job_lease_reclaimed', reclaimed);
  }
  return reclaimed;
}

/**
 * Isi iptal eder. Calisan is de iptal edilebilir; worker bir sonraki kalp
 * atisinda sahipligini kaybettigini gorur ve birakir.
 */
export async function cancelJob(organizationId: string, jobId: string): Promise<boolean> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const now = nowLiteral(transaction);
    const result = await transaction.run(
      `UPDATE platform_jobs
       SET status = 'cancelled', stage = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
           finished_at = ?, updated_at = ?
       WHERE id = ? AND organization_id = ?
         AND status IN ('queued','running','retrying')`,
      [now, now, jobId, organizationId]
    );
    return result.changes > 0;
  });
}

/**
 * DLQ'daki bir isi yeniden oynatir.
 *
 * Deneme sayaci SIFIRLANIR; aksi halde is hemen tekrar DLQ'ya duserdi.
 * Cagiran taraf yetki kontrolunu ve denetim kaydini yapmakla yukumludur —
 * bu modul veri katmanidir, politika katmani degil.
 */
export async function replayDeadLetterJob(
  organizationId: string,
  jobId: string,
  /** Yeniden oynatmayi ISTEYEN kisi. Denetim kaydinda bu gorunur. */
  actorEmail = 'system@local'
): Promise<boolean> {
  await databaseReady;
  const oynatildi = await database.tenantTransaction(organizationId, async (transaction) => {
    const now = nowLiteral(transaction);
    const result = await transaction.run(
      `UPDATE platform_jobs
       SET status = 'queued', stage = 'queued', attempts = 0,
           error_message = NULL, error_kind = NULL,
           available_at = ?, finished_at = NULL, updated_at = ?
       WHERE id = ? AND organization_id = ? AND status = 'dead_letter'`,
      [now, now, jobId, organizationId]
    );
    return result.changes > 0;
  });
  if (oynatildi) {
    denetimKaydiYaz(
      organizationId,
      'Job Replayed',
      `Ölü mektup kuyruğundaki iş yeniden oynatıldı; deneme sayacı sıfırlandı: id=${jobId}`,
      actorEmail
    );
  }
  return oynatildi;
}

export async function getJob(organizationId: string, jobId: string): Promise<JobRecord | null> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const row = await transaction.get<JobRow>(
      `SELECT ${COLUMNS} FROM platform_jobs WHERE id = ? AND organization_id = ?`,
      [jobId, organizationId]
    );
    return row ? mapRow(row) : null;
  });
}

export async function listJobs(
  organizationId: string,
  options: { status?: JobStatus; jobType?: string; limit?: number } = {}
): Promise<JobRecord[]> {
  await databaseReady;
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  return database.tenantTransaction(organizationId, async (transaction) => {
    const filters: string[] = ['organization_id = ?'];
    const parameters: unknown[] = [organizationId];
    if (options.status) {
      filters.push('status = ?');
      parameters.push(options.status);
    }
    if (options.jobType) {
      filters.push('job_type = ?');
      parameters.push(options.jobType);
    }
    const rows = await transaction.all<JobRow>(
      `SELECT ${COLUMNS} FROM platform_jobs
       WHERE ${filters.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ${limit}`,
      parameters
    );
    return rows.map(mapRow);
  });
}

/** Kuyruk derinligi metrigi. Tum kiracilari kapsar; operasyon gorunumudur. */
export async function publishQueueDepth(): Promise<number> {
  await databaseReady;
  let depth = 0;
  for (const organizationId of await tenantIds()) {
    depth += await database.tenantTransaction(organizationId, async (transaction) => {
      const row = await transaction.get<{ total: number | string }>(
        `SELECT COUNT(*) AS total FROM platform_jobs
         WHERE organization_id = ? AND status IN ('queued','retrying')`,
        [organizationId]
      );
      return Number(row?.total || 0);
    });
  }
  setOperationalGauge('job_queue_depth', depth);
  return depth;
}

/**
 * Tamamlanmis isleri TTL'e gore siler.
 *
 * NEDEN yalnizca terminal durumlar: calisan veya bekleyen bir isi silmek
 * kullanicinin sonucunu sessizce yok etmek olurdu.
 */
export async function purgeTerminalJobs(olderThanMs = boundedEnvInt('JOB_TTL_MS', 7 * 86_400_000, 60_000, 90 * 86_400_000)): Promise<number> {
  await databaseReady;
  const statuses = [...TERMINAL];
  let silinen = 0;
  for (const organizationId of await tenantIds()) {
    silinen += await database.tenantTransaction(organizationId, async (transaction) => {
      const cutoff = timeLiteral(transaction, new Date(Date.now() - olderThanMs));
      // `<=`, `<` degil: `olderThanMs = 0` "terminal olan her sey" demektir.
      // Kati `<` ile, ayni milisaniyede tamamlanip temizlenen bir is disarida
      // kalir ve fonksiyon sessizce 0 doner.
      const result = await transaction.run(
        `DELETE FROM platform_jobs
         WHERE organization_id = ?
           AND status IN (${statuses.map(() => '?').join(', ')})
           AND updated_at <= ?`,
        [organizationId, ...statuses, cutoff]
      );
      return result.changes;
    });
  }
  return silinen;
}

/**
 * DLQ ve replay DENETIM KAYDI (YAPILACAK P2 cikis kriteri).
 *
 * NEDEN AYRI FONKSIYON VE NEDEN `void`: denetim kaydi, isin kendi durum
 * gecisiyle AYNI transaction'da yazilmaz. Sebep: audit yazimi basarisiz
 * olursa isin DLQ'ya dusmesi geri alinmamalidir — is durumu operasyonel
 * gercektir, kayit onun golgesidir. Hata yutulmaz, loglanir.
 *
 * NEDEN OPERASYON KAYDI GEREKLI: "uc kez denendi ve olmadi" ile "biri bu isi
 * elle yeniden oynatti" ikisi de sonradan hesabi sorulacak olaylardir. Kuyruk
 * tablosu temizlendiginde (TTL) bu iz audit_logs icinde kalir.
 */
function denetimKaydiYaz(
  organizationId: string,
  action: string,
  details: string,
  actorEmail: string
): void {
  void addAuditLog(organizationId, action, details.slice(0, 500), undefined, actorEmail).catch((error) =>
    logger.warn('İş kuyruğu denetim kaydı yazılamadı.', {
      action,
      message: error instanceof Error ? error.message : String(error)
    })
  );
}

export const __testing = { TERMINAL, CLAIMABLE };
