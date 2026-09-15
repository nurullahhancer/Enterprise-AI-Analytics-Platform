/**
 * KONNEKTOR ZAMANLAYICISI — artik bir ORKESTRATOR, calistirici degil.
 *
 * Onceden bu dosya vadesi gelen baglantilari bulup esitlemeyi KENDI SURECINDE,
 * SIRAYLA calistiriyordu:
 *
 *     for (const connection of due) await synchronizeConnector({ ... });
 *
 * Uc sonucu vardi: yavas bir kaynak sirasindaki butun diger baglantilari
 * bekletiyordu; uygulama yeniden baslatildiginda yarim kalan esitleme iz
 * birakmadan kayboluyordu (yalnizca `next_sync_at` ileri alinmis oluyordu); ve
 * esitleme API surecinin CPU/bellegini kullaniyordu.
 *
 * Simdi yalnizca `connector.sync` isini KUYRUGA ALIR (ADR-015); isi worker
 * tuketir. Orkestrator hafiftir, API surecinde kalmasi sorun degildir — asil
 * yuk worker tarafina gecmistir.
 */

import { claimDueConnections } from '../../lib/connectorSyncDb';
import logger from '../../lib/logger';
import { JobQuotaError, enqueueJob } from '../../lib/jobStore';
import { CONNECTOR_SYNC_JOB_TYPE, encodeConnectorSyncPayload } from '../jobs/connectorSyncJob';

let timer: NodeJS.Timeout | null = null;
let initialTimer: NodeJS.Timeout | null = null;
let activePoll: Promise<void> | null = null;
let activeController: AbortController | null = null;

function boundedPollMs(): number {
  const parsed = Number(process.env.CONNECTOR_SCHEDULER_POLL_MS);
  return Number.isFinite(parsed) && Number.isInteger(parsed)
    ? Math.max(15_000, Math.min(parsed, 15 * 60_000))
    : 60_000;
}

async function pollDueConnections(signal: AbortSignal): Promise<void> {
  try {
    const due = await claimDueConnections(10);
    let kuyruklanan = 0;
    for (const connection of due) {
      if (signal.aborted) break;
      try {
        await enqueueJob({
          organizationId: connection.organization_id,
          jobType: CONNECTOR_SYNC_JOB_TYPE,
          requestedBy: connection.email,
          /**
           * IDEMPOTENCY ANAHTARI neden zaman damgasi iceriyor:
           *
           * Yalnizca `connectionId` kullanilsaydi, ilk is tamamlandiktan sonra
           * SONRAKI her zamanlanmis kosum ayni anahtari gorup eski TAMAMLANMIS
           * isi geri dondururdu — baglanti bir daha hic esitlenmezdi (is TTL
           * ile silinene kadar, varsayilan 7 gun). Anahtar bu yuzden bu
           * SAHIPLENMEYE ozgudur.
           *
           * Cift kuyruklamaya karsi asil koruma zaten iki katmanlidir:
           * `claimDueConnections` `next_sync_at`'i atomik olarak ileri alir ve
           * `synchronizeConnector` kendi kiralamasini tutar.
           */
          idempotencyKey: `${connection.id}:${Date.now()}`,
          payloadRef: encodeConnectorSyncPayload({
            connectionId: connection.id,
            actorEmail: connection.email
          })
        });
        kuyruklanan += 1;
      } catch (error) {
        if (signal.aborted) break;
        // Kota dolmasi bir HATA degil, geri basinctir: kuruluşun aktif is
        // tavani dolmus demektir. Bir sonraki periyotta yeniden denenir.
        const kotaDoldu = error instanceof JobQuotaError;
        logger[kotaDoldu ? 'info' : 'warn']('Konnektör eşitlemesi kuyruğa alınamadı.', {
          connectionId: connection.id,
          organizationId: connection.organization_id,
          code: kotaDoldu ? 'JOB_QUOTA_EXCEEDED' : 'CONNECTOR_ENQUEUE_FAILED'
        });
      }
    }
    if (kuyruklanan > 0) {
      logger.info('Zamanlanmış konnektör eşitlemeleri kuyruğa alındı.', { count: kuyruklanan });
    }
  } catch (error) {
    if (!signal.aborted) logger.error('Konnektör zamanlayıcısı çalıştırılamadı.', { error });
  }
}

function triggerPoll(): Promise<void> {
  if (activePoll) return activePoll;
  activeController = new AbortController();
  const controller = activeController;
  activePoll = pollDueConnections(controller.signal).finally(() => {
    if (activeController === controller) activeController = null;
    activePoll = null;
  });
  return activePoll;
}

export function startConnectorScheduler(): void {
  if (timer || initialTimer || process.env.CONNECTOR_SCHEDULER_ENABLED === 'false') return;
  const pollMs = boundedPollMs();
  timer = setInterval(() => void triggerPoll(), pollMs);
  timer.unref();
  initialTimer = setTimeout(() => {
    initialTimer = null;
    void triggerPoll();
  }, Math.min(10_000, pollMs));
  initialTimer.unref();
  logger.info('Veri konnektörü orkestratörü etkin.', { pollMs, mode: 'enqueue-only' });
}

export async function stopConnectorScheduler(): Promise<void> {
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  timer = null;
  initialTimer = null;
  activeController?.abort();
  if (activePoll) await activePoll;
}

export const runConnectorSchedulerNow = triggerPoll;
