/**
 * IS CALISTIRICI SURECI — API'den AYRI calisan worker giris noktasi.
 *
 * NEDEN AYRI GIRIS NOKTASI: `server.ts` HTTP dinler, rotalari kurar ve
 * yaninda bir worker baslatir. Tek konteynerli kurulumda bu yeterlidir, ancak
 * `YAPILACAK.txt` P2 "ML isleri Express API surecinden AYRILMIS worker
 * tarafindan tuketilir" ve "en az iki worker guvenli bicimde paralel calisiyor"
 * sartlarini koyar. Bu dosya, HTTP rotalari hic kurulmadan yalnizca kuyrugu
 * tuketen bir surec saglar.
 *
 * ONERILEN URETIM TOPOLOJISI:
 *
 *   app     JOB_WORKER_ENABLED=false   (yalnizca kuyruga alir)
 *   worker  N kopya                    (yalnizca tuketir)
 *
 * Bu ayrim mumkun oldu cunku is artik bir fonksiyon KAPANISI degil,
 * `platform_jobs` tablosundaki serilestirilebilir bir REFERANS (ADR-015).
 *
 * SAGLIK UCU: worker HTTP servis etmez, ama konteyner orkestrasyonu bir
 * liveness sinyali bekler. Bu yuzden yalnizca `/health` donduren, ic aga bagli
 * kucuk bir dinleyici acilir. Disariya YAYINLANMAZ.
 */

import 'dotenv/config';
import http from 'node:http';
import logger from './src/lib/logger';
import { closeDatabase, checkDatabase, databaseReady } from './src/lib/db';
import { validateProductionConfiguration } from './src/lib/runtimeConfig';
import { startJobWorker, registeredJobTypes, type WorkerHandle } from './src/server/jobs/worker';
import { registerMlAnalysisJob } from './src/server/jobs/mlAnalysisJob';
import { registerConnectorSyncJob } from './src/server/jobs/connectorSyncJob';

const HEALTH_PORT = Number(process.env.WORKER_HEALTH_PORT || 3020);

async function main(): Promise<void> {
  validateProductionConfiguration();
  await databaseReady;

  // Isleyiciler BURADA kaydedilir. Worker, isi kimin kuyruga aldigini bilmez;
  // yalnizca turunu ve referansini bilir.
  registerMlAnalysisJob();
  registerConnectorSyncJob();

  const worker: WorkerHandle = startJobWorker();
  logger.info('Worker süreci başlatıldı.', {
    workerId: worker.workerId,
    jobTypes: registeredJobTypes(),
    concurrency: process.env.JOB_WORKER_CONCURRENCY || '1'
  });

  const healthServer = http.createServer((req, res) => {
    if (req.url !== '/health') {
      res.writeHead(404).end();
      return;
    }
    void checkDatabase()
      .then((ok) => {
        res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'ok' : 'error', workerId: worker.workerId }));
      })
      .catch(() => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error' }));
      });
  });
  healthServer.listen(HEALTH_PORT, '0.0.0.0', () => {
    logger.info('Worker sağlık ucu hazır.', { port: HEALTH_PORT });
  });

  let kapaniyor = false;
  const shutdown = (signal: string) => {
    if (kapaniyor) return;
    kapaniyor = true;
    logger.info('Worker kontrollü olarak kapatılıyor.', { signal, workerId: worker.workerId });

    // Zorlayici cikis: kapanis takilirsa konteyner sonsuza kadar beklemesin.
    // Suresi `stop_grace_period`'dan KISA tutulmalidir; aksi halde orkestrator
    // SIGKILL gonderir ve calisan is kiralamasi dolana kadar asili kalir.
    const forcedExit = setTimeout(() => {
      logger.error('Worker kapanışı zaman aşımına uğradı; süreç zorla sonlandırılıyor.');
      process.exit(1);
    }, Number(process.env.WORKER_SHUTDOWN_TIMEOUT_MS || 25_000));
    forcedExit.unref();

    healthServer.close();
    // `stop()` calisan isin BITMESINI bekler; yarim kesmek gereksiz bir retry
    // gecikmesi yaratirdi.
    worker
      .stop()
      .catch((error) => logger.error('Worker durdurulurken hata oluştu.', { error }))
      .then(() => closeDatabase())
      .then(() => process.exit(0))
      .catch((error) => {
        logger.error('Worker kapanışında veritabanı hatası.', { error });
        process.exit(1);
      });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  logger.error('Worker süreci başlatılamadı.', {
    message: error instanceof Error ? error.message : String(error)
  });
  process.exit(1);
});
