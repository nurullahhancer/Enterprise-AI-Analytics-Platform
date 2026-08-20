/**
 * "Veriye Sor" (NLQ) uç noktaları.
 *
 * Akış: soru → LLM planı (planner) → şema doğrulaması (planSchema) →
 * deterministik yürütme (executor) → Türkçe açıklama (explain).
 *
 * ADR-007 güvencesi: bu yolda hiçbir noktada model üretimi bir SQL dizesine
 * dönüşmez. Yürütme yalnızca kiracının kendi birleşik veri setinin bellek içi
 * kopyası üzerinde çalışır; veri tabanına hiç sorgu gitmez.
 */

import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../index';
import logger from '../../lib/logger';
import { addAuditLog } from '../../lib/db';
import { consumeUsage, PlanQuotaError, recordAiProviderUsage, refundUsage } from '../../lib/saasDb';
import { recordAiMetrics } from '../../lib/metrics';
import { consumeAiRateLimit } from '../ai/quota';
import { AiProviderError, getAiConfiguration } from '../ai/provider';
import { aiUnavailableResponse, checkAiAvailability } from '../ai/availability';
import { analysisScopeError, getCombinedUserDataset } from '../datasets/combined';
import { parseCsv } from '../ml/parser';
import { buildDatasetCatalog } from '../nlq/catalog';
import { executeQueryPlan, NlqExecutionError } from '../nlq/executor';
import { explainQueryPlan } from '../nlq/explain';
import { generateQueryPlan, NlqPlannerError } from '../nlq/planner';
import { resolvePlanLimits } from '../nlq/planSchema';

const router = Router();

const MAX_QUESTION_CHARS = 500;

/** Planlayıcı hata kodlarının HTTP karşılıkları. */
const PLANNER_STATUS: Record<string, number> = {
  EMPTY_QUESTION: 400,
  EMPTY_CATALOG: 409,
  PLAN_NOT_JSON: 502,
  QUESTION_NOT_ANSWERABLE: 422,
  PLAN_VALIDATION_FAILED: 422
};

/**
 * Veri setinin sorgulanabilir kolonları. Arayüz bunu "hangi soruları
 * sorabilirim" ipucu olarak gösterir; AI anahtarı gerektirmez.
 */
router.get('/columns', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) {
      return res.status(404).json({ error: await analysisScopeError(organizationId) });
    }

    const catalog = buildDatasetCatalog(dataset.file_content);
    res.json({
      dataset: { filename: dataset.filename, rowCount: dataset.row_count, datasetCount: dataset.dataset_count },
      columns: catalog.columns,
      sampleValues: catalog.sampleValues,
      limits: resolvePlanLimits()
    });
  } catch (err) {
    next(err);
  }
});

router.post('/query', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const t0 = Date.now();
  let reserved: { organizationId: string; email: string } | null = null;
  const refundReserved = async () => {
    if (!reserved) return;
    const held = reserved;
    reserved = null;
    await refundUsage(held.organizationId, 'ai_requests', 1, held.email)
      .catch((error) => logger.warn('Başarısız NLQ isteğinin kullanım hakkı iade edilemedi.', { error }));
  };

  try {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question || question.length > MAX_QUESTION_CHARS) {
      return res.status(400).json({
        error: { code: 'INVALID_QUESTION', message: `Soru 1-${MAX_QUESTION_CHARS} karakter arasında olmalıdır.` }
      });
    }

    const aiConfig = getAiConfiguration();
    if (!aiConfig.configured) {
      const { status, body } = aiUnavailableResponse(checkAiAvailability());
      return res.status(status).json(body);
    }
    // Soru metni ve kolon adları harici sağlayıcıya gider; satır verisi gitmez.
    // Yine de aynı yönetici anahtarına tabidir.
    if (process.env.ALLOW_EXTERNAL_AI_DATA !== 'true') {
      const { status, body } = aiUnavailableResponse(checkAiAvailability());
      return res.status(status).json(body);
    }

    const email = req.user!.email;
    const organizationId = req.organization!.organization_id;

    const rate = consumeAiRateLimit(`${organizationId}:${email}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'AI_RATE_LIMITED', message: 'Saatlik AI kullanım kotanıza ulaştınız.' } });
    }

    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) {
      return res.status(404).json({ error: await analysisScopeError(organizationId) });
    }
    const catalog = buildDatasetCatalog(dataset.file_content);
    if (catalog.columns.length === 0) {
      return res.status(409).json({ error: { code: 'EMPTY_CATALOG', message: 'Veri setinde sorgulanabilir kolon bulunamadı.' } });
    }

    await consumeUsage(organizationId, 'ai_requests', 1, email);
    reserved = { organizationId, email };

    const planned = await generateQueryPlan(question, catalog.columns, {
      sampleValues: catalog.sampleValues,
      datasetName: dataset.filename
    });

    recordAiMetrics(planned.provider, planned.usage);
    await recordAiProviderUsage({
      organizationId,
      email,
      requestKind: 'nlq',
      provider: planned.provider,
      model: planned.model,
      ...planned.usage,
      requestId: String(req.headers['x-request-id'] || '') || undefined
    }).catch((error) => logger.error('NLQ sağlayıcı kullanım kaydı yazılamadı.', { error }));

    const execution = executeQueryPlan(dataset.file_content, planned.plan, parseCsv, catalog.columns);
    const explanation = explainQueryPlan(planned.plan);

    // Denetim kaydı: soru ve üretilen plan saklanır, satır verisi saklanmaz.
    await addAuditLog(
      organizationId,
      'NLQ Query',
      `Soru: ${question.slice(0, 200)} | Plan: ${JSON.stringify(planned.plan).slice(0, 800)}`,
      req.ip,
      email
    ).catch((error) => logger.warn('NLQ denetim kaydı yazılamadı.', { error }));

    logger.info('NLQ sorgusu tamamlandı.', {
      provider: planned.provider,
      model: planned.model,
      repaired: planned.repaired,
      rowCount: execution.rowCount,
      scannedRows: execution.scannedRows,
      durationMs: Date.now() - t0
    });

    reserved = null;
    res.json({
      question,
      plan: planned.plan,
      explanation,
      notes: planned.notes,
      repaired: planned.repaired,
      columns: execution.columns,
      rows: execution.rows,
      rowCount: execution.rowCount,
      scannedRows: execution.scannedRows,
      truncated: execution.truncated,
      executionMs: execution.executionMs,
      dataset: { filename: dataset.filename, rowCount: dataset.row_count, datasetCount: dataset.dataset_count }
    });
  } catch (err) {
    await refundReserved();

    if (err instanceof PlanQuotaError) {
      return res.status(429).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof NlqPlannerError) {
      logger.warn('NLQ planı üretilemedi.', { code: err.code, durationMs: Date.now() - t0 });
      return res.status(PLANNER_STATUS[err.code] ?? 422).json({
        error: { code: err.code, message: err.message, details: err.details }
      });
    }
    if (err instanceof NlqExecutionError) {
      logger.warn('NLQ planı yürütülemedi.', { code: err.code, durationMs: Date.now() - t0 });
      return res.status(err.code === 'EXECUTION_TIMEOUT' ? 504 : 422).json({
        error: { code: err.code, message: err.message }
      });
    }
    if (err instanceof AiProviderError) {
      if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    next(err);
  }
});

export default router;
