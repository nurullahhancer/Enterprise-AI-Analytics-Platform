import 'dotenv/config';
import crypto from 'node:crypto';
import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import logger from './src/lib/logger';
import { healthVerdict } from './src/lib/healthStatus';
import { authenticateJWT } from './src/server/index';
import { checkDatabase, closeDatabase, databaseReady } from './src/lib/db';
import { isAuthConfigured } from './src/lib/auth';
import { getAiConfiguration } from './src/server/ai/provider';
import { getIyzicoBillingConfiguration } from './src/lib/billing';
import { isEmailConfigured } from './src/lib/email';
import { startConnectorScheduler, stopConnectorScheduler } from './src/server/connectors/scheduler';
import { startRetentionScheduler, stopRetentionScheduler } from './src/server/governance/scheduler';
import { startTraceRetentionScheduler, stopTraceRetentionScheduler } from './src/server/observability/traceScheduler';
import { startJobWorker, type WorkerHandle } from './src/server/jobs/worker';
import { registerMlAnalysisJob } from './src/server/jobs/mlAnalysisJob';
import { registerConnectorSyncJob } from './src/server/jobs/connectorSyncJob';
import { metricsMiddleware, renderMetrics } from './src/lib/metrics';
import { validateProductionConfiguration } from './src/lib/runtimeConfig';

// Route modules
import authRouter, { registrationEnabled } from './src/server/routes/auth';
import { deploymentProfile, profileFeatures } from './src/lib/deploymentProfile';
import { datasetRouter } from './src/server/routes/dataset';
import dashboardRouter from './src/server/routes/dashboard';
import mlRouter from './src/server/routes/ml';
import reportsRouter from './src/server/routes/reports';
import chatRouter from './src/server/routes/chat';
import enterpriseRouter from './src/server/routes/enterprise';
import saasRouter from './src/server/routes/saas';
import kpiRouter from './src/server/routes/kpis';
import insuranceRouter from './src/server/routes/insurance';
import nlqRouter from './src/server/routes/nlq';
import accountingRouter from './src/server/routes/accounting';
import accountingProvidersRouter, { accountingProviderCallbackRouter } from './src/server/routes/accountingProviders';
import costsRouter from './src/server/routes/costs';
import feedbackRouter from './src/server/routes/feedback';

async function startServer() {
  validateProductionConfiguration();
  await databaseReady;
  const app = express();
  const PORT = Number(process.env.PORT || 3010);
  const production = process.env.NODE_ENV === 'production';
  const allowedOrigins = new Set(
    [
      process.env.APP_URL,
      ...(process.env.ALLOWED_ORIGINS || '').split(','),
      // Mobil uygulamanin origin'i; uretimde de gerekli.
      'capacitor://localhost',
      // Yerel gelistirme adresleri URETIMDE LISTEYE ALINMAZ. Onceki halde
      // kosulsuz ekleniyorlardi: canli sunucu, kullanicinin makinesinde
      // localhost:3000 uzerinde calisan herhangi bir sayfadan kimlik bilgisi
      // tasiyan istek kabul ederdi. Gelistirmede gerekli, uretimde gereksiz
      // bir genisleme.
      ...(production
        ? []
        : [
            `http://localhost:${PORT}`,
            `http://127.0.0.1:${PORT}`,
            'http://localhost:3000',
            'http://127.0.0.1:3000',
            'http://localhost:3010',
            'http://127.0.0.1:3010',
            'http://localhost:5173',
            'http://127.0.0.1:5173'
          ])
    ]
      .map((value) => value?.trim().replace(/\/+$/, ''))
      .filter((value): value is string => Boolean(value))
  );

  app.disable('x-powered-by');
  const trustProxy = Number(process.env.TRUST_PROXY_HOPS || 0);
  if (Number.isInteger(trustProxy) && trustProxy > 0) app.set('trust proxy', trustProxy);

  // ── Middleware ─────────────────────────────────────────────────────────────
  app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const cspScriptSrc = production ? "script-src 'self'" : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";
    const cspConnectSrc = production ? "connect-src 'self'" : "connect-src 'self' ws: wss: http: https: data: blob:";
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; ${cspScriptSrc}; ${cspConnectSrc}`
    );
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

    const origin = req.headers.origin?.replace(/\/+$/, '');
    if (origin) {
      if (!allowedOrigins.has(origin)) {
        return res.status(403).json({ error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Bu origin için erişim izni yok.' } });
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, X-Bootstrap-Token, X-Organization-Id, X-Client-Type, X-IYZ-SIGNATURE-V3, X-Request-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/reports')) {
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('Pragma', 'no-cache');
    }
    next();
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const supplied = String(req.headers['x-request-id'] || '').trim();
    const requestId = /^[A-Za-z0-9._:-]{8,100}$/.test(supplied) ? supplied : crypto.randomUUID();
    const started = process.hrtime.bigint();
    req.headers['x-request-id'] = requestId;
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.once('finish', () => {
      const authenticated = req as import('./src/server/index').AuthenticatedRequest;
      logger.info('HTTP request completed', {
        requestId,
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs: Number(process.hrtime.bigint() - started) / 1_000_000,
        organizationId: authenticated.organization?.organization_id,
        userId: authenticated.user?.email
      });
    });
    next();
  });
  app.use(metricsMiddleware);
  app.get('/internal/metrics', renderMetrics);

  // ── Public routes ──────────────────────────────────────────────────────────
  app.get('/api/health', async (_req, res) => {
    const [database, mlService] = await Promise.all([
      checkDatabase(),
      process.env.NODE_ENV === 'test' ? Promise.resolve(true) : (async () => {
        try {
          const baseUrl = (process.env.ML_SERVICE_URL || 'http://ml-service:8000').replace(/\/+$/, '');
          const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
          return response.ok;
        } catch {
          return false;
        }
      })()
    ]);
    const auth = isAuthConfigured();
    const ai = getAiConfiguration();
    // 503 yalniz ZORUNLU bagimliliklar icin; gerekce `lib/healthStatus.ts`.
    const verdict = healthVerdict({ database, authentication: auth, mlService });
    res.status(verdict.statusCode).json({
      status: verdict.status,
      checks: {
        database: database ? 'ok' : 'error',
        mlService: mlService ? 'ok' : 'error',
        authentication: auth ? 'ok' : 'configuration-required',
        ai: ai.configured ? `configured:${ai.provider}` : `optional-${ai.issue || 'not-configured'}`
      }
    });
  });
  /**
   * Istemcinin oturum acmadan once ogrenmesi gereken yapilandirma.
   *
   * `registrationEnabled` ONCEDEN burada yeniden hesaplaniyordu
   * (`NODE_ENV === 'test' || ALLOW_PUBLIC_REGISTRATION === 'true'`) ve ayni
   * karar `src/server/routes/auth.ts` icinde bir kez daha veriliyordu. Iki
   * kopya birbirinden sapabilir: giris ekrani "kayit acik" deyip formu
   * gosterirken sunucu 403 dondurur. Tek kaynaga baglandi.
   *
   * `profile`/`features`: kurumsal kurulumda arayuzun odeme ve paket
   * ekranlarini hic cizmemesi icin gerekli. Sunucu tarafinda ayrica kapali
   * (bkz. `src/server/routes/saas.ts`); buradaki bilgi yalnizca arayuzun
   * bos ekran gostermesini onler, guvenlik kapisi DEGILDIR.
   */
  app.get('/api/config', (_req, res) => {
    const features = profileFeatures();
    return res.json({
      registrationEnabled: registrationEnabled(),
      aiEnabled: getAiConfiguration().configured && process.env.ALLOW_EXTERNAL_AI_DATA === 'true',
      emailVerificationRequired: process.env.REQUIRE_EMAIL_VERIFICATION === 'true',
      emailDeliveryConfigured: isEmailConfigured(),
      profile: deploymentProfile(),
      features,
      billing: features.billing
        ? getIyzicoBillingConfiguration()
        : { configured: false, configuredPlans: [], webhookVerificationConfigured: false }
    });
  });
  app.use('/api', authRouter);                          // /api/register, /api/login
  app.use('/api/saas', saasRouter);                    // organizations, members, usage and billing
  app.use('/api/accounting/oauth', accountingProviderCallbackRouter); // provider OAuth callbacks

  // ── Protected routes ───────────────────────────────────────────────────────
  app.use('/api',           authenticateJWT, datasetRouter);   // /api/upload, /api/dataset/*
  app.use('/api/dashboard', authenticateJWT, dashboardRouter); // /api/dashboard/dynamic
  app.use('/api/insights',  authenticateJWT, dashboardRouter); // /api/insights/auto
  app.use('/api/ml',        authenticateJWT, mlRouter);        // /api/ml/forecast, /api/ml/insights, /api/ml/analyze
  app.use('/reports',       authenticateJWT, reportsRouter);   // /reports/export, /reports/download
  app.use('/api/chat',      authenticateJWT, chatRouter);
  app.use('/api/enterprise', authenticateJWT, enterpriseRouter);
  app.use('/api/kpis',      authenticateJWT, kpiRouter);
  app.use('/api/insurance', authenticateJWT, insuranceRouter);
  app.use('/api/nlq',       authenticateJWT, nlqRouter);       // /api/nlq/columns, /api/nlq/query
  app.use(
    '/api/accounting',
    authenticateJWT,
    accountingProvidersRouter,
    accountingRouter
  ); // automatic providers + /profiles, /preview, /import
  app.use('/api',           authenticateJWT, costsRouter);      // /api/costs/gaps, /api/costs/manual
  app.use('/api/feedback',  authenticateJWT, feedbackRouter);   // structured, versioned analysis feedback

  app.use(['/api', '/reports'], (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Endpoint bulunamadı.' } });
  });

  // ── Frontend ───────────────────────────────────────────────────────────────
  if (!production && process.env.SERVE_DIST !== 'true') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }

  // ── Error handler ──────────────────────────────────────────────────────────
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    logger.error('Sunucu hatası.', { error: err, path: req.path, code: err.code, requestId: res.locals.requestId });
    let status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    let message = 'Sunucu tarafında beklenmeyen bir hata oluştu.';
    let code = err.code || 'INTERNAL_SERVER_ERROR';
    if (err.type === 'entity.too.large' || err.status === 413) {
      status = 413;
      code = 'REQUEST_TOO_LARGE';
      message = 'İstek içeriği çok büyük. Dosyayı güvenli dosya yükleme alanından yükleyin; en fazla 25 MiB desteklenir.';
    } else if (err.status === 429 || err.message?.includes('Quota exceeded') || err.message?.includes('429'))
      message = 'AI servis kotası doldu. Lütfen kısa süre sonra tekrar deneyin.';
    else if (err.message?.includes('API key not valid'))
      message = 'Geçersiz AI servis anahtarı.';
    else if (err.code === 'BILLING_NOT_CONFIGURED') {
      status = 503;
      message = 'Ödeme sağlayıcısı henüz yapılandırılmadı.';
    } else if (typeof err.message === 'string' && err.code && String(err.code).startsWith('BILLING_')) {
      message = err.message;
    }
    res.status(status).json({ error: { code, message, requestId: res.locals.requestId } });
  });

  if (process.env.NODE_ENV !== 'test') {
    let jobWorker: WorkerHandle | undefined;
    const httpServer = app.listen(PORT, '0.0.0.0', () => {
      logger.info('HTTP sunucusu hazır.', { port: PORT, environment: process.env.NODE_ENV || 'development' });
      startConnectorScheduler();
      startRetentionScheduler();
      startTraceRetentionScheduler();
      /**
       * IS CALISTIRICI (ADR-015).
       *
       * Bugun API ile AYNI surecte calisiyor; davranis eskisiyle ayni kalsin
       * diye. Ancak is artik bir fonksiyon kapanisi degil, `platform_jobs`
       * tablosundaki bir REFERANS oldugu icin bu satiri ayri bir sureçe/
       * konteynere tasimak yalnizca dagitim isidir — kod degisikligi degil.
       * `JOB_WORKER_ENABLED=false` ile API surecinde kapatilabilir (worker'i
       * ayri calistiran kurulumlar icin).
       */
      registerMlAnalysisJob();
      registerConnectorSyncJob();
      if (process.env.JOB_WORKER_ENABLED !== 'false') {
        jobWorker = startJobWorker();
        logger.info('İş çalıştırıcı başlatıldı.', { workerId: jobWorker.workerId });
      }
    });
    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info('Sunucu kontrollü olarak kapatılıyor.', { signal });
      const schedulerStopped = stopConnectorScheduler().catch((error) => {
        logger.error('Konnektör zamanlayıcısı durdurulurken hata oluştu.', { error });
      });
      const retentionStopped = stopRetentionScheduler().catch((error) => {
        logger.error('Veri saklama zamanlayıcısı durdurulurken hata oluştu.', { error });
      });
      const traceRetentionStopped = stopTraceRetentionScheduler().catch((error) => {
        logger.error('Analiz iz saklama zamanlayıcısı durdurulurken hata oluştu.', { error });
      });
      // Calisan is ORTADA KESILMEZ: `stop()` bitmesini bekler. Yarim kesmek,
      // isin kiralama suresi dolana kadar asili kalmasi demektir.
      const workerStopped = (jobWorker?.stop() ?? Promise.resolve()).catch((error) => {
        logger.error('İş çalıştırıcı durdurulurken hata oluştu.', { error });
      });
      const forcedExit = setTimeout(() => process.exit(1), 15_000);
      forcedExit.unref();
      httpServer.close(async () => {
        await Promise.allSettled([schedulerStopped, retentionStopped, traceRetentionStopped, workerStopped]);
        closeDatabase()
          .then(() => process.exit(0))
          .catch((error) => {
            logger.error('Veritabanı kapatılırken hata oluştu.', { error });
            process.exit(1);
          });
      });
    };
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
  }

  return app;
}

export const serverAppPromise = startServer();
