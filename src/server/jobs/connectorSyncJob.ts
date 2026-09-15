/**
 * KONNEKTOR ESITLEMESI — dayanikli kuyruga tasinmis hali (ADR-015, P2).
 *
 * ONCEKI HAL: `src/server/connectors/scheduler.ts` isleri KENDI SURECINDE
 * calistiriyordu:
 *
 *     const due = await claimDueConnections(10);
 *     for (const connection of due) {
 *       await synchronizeConnector({ ... });   // API surecinde, seri
 *     }
 *
 * Uc sonucu vardi:
 *   1. Yavas bir kaynak (zaman asimina giden bir REST ucu) sirasindaki butun
 *      diger baglantilari bekletiyordu — dongu seri.
 *   2. Uygulama yeniden baslatildiginda yarim kalan esitleme iz birakmadan
 *      kayboluyordu; yalnizca `next_sync_at` ileri alinmis oluyordu.
 *   3. Esitleme API surecinin CPU ve bellegini kullaniyordu.
 *
 * SIMDI: zamanlayici yalnizca KUYRUGA ALIR (`connector.sync`); isi worker
 * tuketir. `synchronizeConnector` zaten duz veri aliyordu, bu yuzden ML
 * analizinde gereken agir refactor burada gerekmedi.
 *
 * NEDEN AYRI BIR KILITLEME EKLENMEDI: `synchronizeConnector` kendi kiralamasini
 * aliyor (`acquireConnectorSyncLease`) ve baska bir esitleme surerken
 * `CONNECTOR_SYNC_IN_PROGRESS` firlatiyor. Kuyruk katmani buna ikinci bir kilit
 * eklemez; yalnizca hatayi dogru siniflandirir (asagi bkz.).
 */

import { ConnectorSynchronizationError, synchronizeConnector } from '../connectors/sync';
import { JobHandler, TransientJobError, registerJobHandler } from './worker';

export const CONNECTOR_SYNC_JOB_TYPE = 'connector.sync';

export interface ConnectorSyncPayload {
  connectionId: number;
  /** Baglantinin sahibi; denetim kaydinda ve kota sayaclarinda kullanilir. */
  actorEmail: string;
}

export function encodeConnectorSyncPayload(payload: ConnectorSyncPayload): string {
  return JSON.stringify(payload);
}

export function decodeConnectorSyncPayload(raw: string): ConnectorSyncPayload {
  const parsed = JSON.parse(raw) as Partial<ConnectorSyncPayload>;
  if (!parsed || typeof parsed !== 'object') throw new Error('İş referansı çözümlenemedi.');
  const connectionId = Number(parsed.connectionId);
  if (!Number.isInteger(connectionId) || connectionId <= 0) {
    throw new Error('İş referansındaki bağlantı kimliği geçersiz.');
  }
  if (typeof parsed.actorEmail !== 'string' || !parsed.actorEmail) {
    throw new Error('İş referansında bağlantı sahibi yok.');
  }
  return { connectionId, actorEmail: parsed.actorEmail };
}

/**
 * Hatanin yeniden denenip denenmeyecegi.
 *
 *   5xx / ag hatasi        -> GECICI. Kaynak sistem gecici olarak duser; ustel
 *                             bekleme ile tekrar denemek dogru davranistir.
 *   CONNECTOR_SYNC_IN_PROGRESS -> KALICI. Baska bir esitleme kilidi tutuyor.
 *                             Tekrar denemek ayni kilide carpar ve deneme hakki
 *                             harcar; zamanlayici zaten bir sonraki periyotta
 *                             yeniden kuyruga alacak.
 *   Diger 4xx              -> KALICI. Yanlis kimlik bilgisi, kaldirilmis
 *                             baglanti, desteklenmeyen tur. Uc kez denemek ayni
 *                             reddi uc kez alir ve gercek sorunu DLQ
 *                             gurultusunun altinda gizler.
 */
/**
 * YAPILANDIRMA HATALARI — 5xx ile sarilmis olsalar bile KALICIDIR.
 *
 * OLCULDU (gercek konteyner kosumu): izin listesinde olmayan bir REST hostuna
 * kurulmus bir baglanti, `synchronizationError` tarafindan genel
 * `REST_INGEST_FAILED` / 502 olarak sarilıyor. Yalnizca `status >= 500`
 * kuralina bakildiginda bu GECICI sayildi ve is uc kez denenip DLQ'ya dustu:
 *
 *     connector.sync | dead_letter | attempts=3 | transient
 *     "Bu REST hostu sunucu izin listesinde değil."
 *
 * Oysa izin listesi reddi hicbir denemede degismez. Uc deneme yalnizca gecikme
 * ve DLQ gurultusu uretti; gercek sorun (yanlis yapilandirilmis host) uc kat
 * gurultunun altinda kaldi.
 *
 * Bu kaliplar bu DEPODA YAZILMIS mesajlardir (`src/lib/safeFetch.ts` ve
 * konnektorler); disaridan gelen hicbir metne bakilmaz. Ayni liste
 * `publicSourceMessage` icinde de kullanicidan gizlenmemeleri icin sayilidir.
 */
const KALICI_YAPILANDIRMA_KALIBI =
  /izin listesinde değil|Özel ağ|Geçerli bir REST|geçersiz bir URL|desteklenmiyor/i;

export function connectorErrorIsTransient(error: unknown): boolean {
  if (error instanceof ConnectorSynchronizationError) {
    // Baska bir esitleme kilidi tutuyor: tekrar denemek ayni kilide carpar ve
    // deneme hakki harcar. Zamanlayici bir sonraki periyotta yeniden alir.
    if (error.code === 'CONNECTOR_SYNC_IN_PROGRESS') return false;
    if (KALICI_YAPILANDIRMA_KALIBI.test(error.message)) return false;
    return error.status >= 500 || error.status === 0;
  }
  // Siniflandirilamayan hata KALICI sayilir; bkz. `worker.ts` icindeki gerekce.
  return false;
}

export const connectorSyncHandler: JobHandler = async (job, progress) => {
  const payload = decodeConnectorSyncPayload(job.payloadRef);

  /**
   * Sahiplik kaybedilirse esitlemeyi DURDUR.
   *
   * `progress` false donerse is iptal edilmis veya kiralama dusmustur. O
   * noktada devam etmek, isin baska bir worker'a gecmis olabilecegi anlamina
   * gelir; iki worker ayni kaynaktan es zamanli cekerdi. `synchronizeConnector`
   * zaten `AbortSignal` destekliyor.
   */
  const controller = new AbortController();
  const sahiplikVar = await progress(15, 'connecting');
  if (!sahiplikVar) controller.abort();

  try {
    const result = await synchronizeConnector({
      organizationId: job.organizationId,
      connectionId: payload.connectionId,
      actorEmail: payload.actorEmail,
      trigger: 'scheduled',
      ipAddress: 'scheduler',
      signal: controller.signal
    });
    await progress(90, 'persisting');
    return result;
  } catch (error) {
    if (connectorErrorIsTransient(error)) {
      throw new TransientJobError(error instanceof Error ? error.message : 'Konnektör eşitlemesi başarısız.');
    }
    throw error;
  }
};

let kayitliMi = false;

/** Uygulama/worker acilisinda bir kez cagrilir. Tekrar cagrilmasi zararsizdir. */
export function registerConnectorSyncJob(): void {
  if (kayitliMi) return;
  registerJobHandler(CONNECTOR_SYNC_JOB_TYPE, connectorSyncHandler);
  kayitliMi = true;
}

/** Testler icin kayit bayragini sifirlar. */
export function __resetConnectorSyncJobRegistration(): void {
  kayitliMi = false;
}
