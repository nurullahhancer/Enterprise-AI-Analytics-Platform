import { applyTraceRetentionToAllOrganizations } from '../../lib/traceRetentionDb';
import logger from '../../lib/logger';

let timer: NodeJS.Timeout | null = null;
let active: Promise<unknown> | null = null;

async function run(): Promise<void> {
  if (active) return active as Promise<void>;
  active = (async () => {
    const results = await applyTraceRetentionToAllOrganizations();
    const deleted = results.reduce((sum, item) => sum + item.deleted, 0);
    if (deleted > 0) logger.info('Analiz iz saklama politikası uygulandı.', { organizations: results.length, deleted });
  })()
    .catch((error) => {
      logger.error('Analiz iz saklama politikası uygulanamadı.', { error });
    })
    .finally(() => { active = null; });
  return active as Promise<void>;
}

export function startTraceRetentionScheduler(): void {
  if (timer || process.env.TRACE_RETENTION_SCHEDULER_ENABLED === 'false') return;
  timer = setInterval(() => void run(), 24 * 60 * 60_000);
  timer.unref();
  const initial = setTimeout(() => void run(), 30_000);
  initial.unref();
  logger.info('Analiz iz saklama zamanlayıcısı etkin.', { intervalHours: 24 });
}

export async function stopTraceRetentionScheduler(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  if (active) await active;
}

export const runTraceRetentionSchedulerNow = run;
