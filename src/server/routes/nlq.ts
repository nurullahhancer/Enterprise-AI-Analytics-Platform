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
import {
  EXTERNAL_LLM_BLOCKED_MESSAGE,
  applyCatalogEgressPolicy,
  isExternalLlmAllowed
} from '../ai/dataEgressPolicy';
import { matchDeterministicTemplate } from '../nlq/deterministicTemplates';
import { executeQueryPlan, NlqExecutionError } from '../nlq/executor';
import { explainQueryPlan } from '../nlq/explain';
import { generateQueryPlan, NlqPlannerError } from '../nlq/planner';
import { resolvePlanLimits } from '../nlq/planSchema';
import { getDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { resolveCanonicalMetrics } from '../intelligence/semanticMetrics';
import { isWhyAnalysisQuestion, performRevenueWhyAnalysis, WhyAnalysisError } from '../nlq/why';
import { recordAnalysisTrace } from '../../lib/analysisTraceDb';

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
    const intelligence = await getDatasetIntelligence(organizationId, String(dataset.anchorDatasetId));
    const semanticMetrics = intelligence
      ? resolveCanonicalMetrics(intelligence.semanticMapping).filter((metric) => metric.status === 'AVAILABLE')
      : [];
    /**
     * Katalog UCTA DA suzulur. Yalnizca LLM cagrisini suzmek yeterli degildir:
     * bu uc ornek degerleri istemciye doner ve oradan kopyalanip baska bir
     * yere gidebilir. Politika tek noktada, veri kiracıdan CIKARKEN uygulanir.
     */
    const suzulmus = applyCatalogEgressPolicy(
      catalog.columns,
      catalog.sampleValues,
      intelligence?.semanticMapping
    );
    res.json({
      dataset: { filename: dataset.filename, rowCount: dataset.row_count, datasetCount: dataset.dataset_count },
      columns: suzulmus.columns,
      sampleValues: suzulmus.sampleValues,
      redactedColumns: suzulmus.redactedColumns,
      blockedColumns: suzulmus.blockedColumns,
      semanticMetrics,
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

    const email = req.user!.email;
    const organizationId = req.organization!.organization_id;

    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) {
      return res.status(404).json({ error: await analysisScopeError(organizationId) });
    }
    const catalog = buildDatasetCatalog(dataset.file_content);
    if (catalog.columns.length === 0) {
      return res.status(409).json({ error: { code: 'EMPTY_CATALOG', message: 'Veri setinde sorgulanabilir kolon bulunamadı.' } });
    }

    const intelligence = await getDatasetIntelligence(organizationId, String(dataset.anchorDatasetId));
    const semanticMetrics = intelligence
      ? resolveCanonicalMetrics(intelligence.semanticMapping).filter((metric) => metric.status === 'AVAILABLE')
      : [];

    // "Neden düştü?" tek bir aggregate planı değildir. Kabul edilmiş
    // semantic layer üzerinden deterministik dönem/kırılım ayrıştırması yapılır;
    // bu yol LLM anahtarı, token veya dış veri paylaşımı gerektirmez.
    if (isWhyAnalysisQuestion(question)) {
      if (!intelligence) throw new WhyAnalysisError('WHY_ANALYSIS_INELIGIBLE', 'Veri setinin semantik eşlemeleri henüz hazır değil.');
      const why = performRevenueWhyAnalysis(dataset.file_content, intelligence.semanticMapping);
      await addAuditLog(
        organizationId,
        'NLQ Why Analysis',
        `Soru: ${question.slice(0, 200)} | Dönemler: ${why.previousPeriod} -> ${why.currentPeriod}`,
        req.ip,
        email
      ).catch((error) => logger.warn('NLQ neden analizi denetim kaydı yazılamadı.', { error }));
      await recordAnalysisTrace(organizationId, {
        traceId: String(res.locals.requestId), eventType: 'nlq.why', datasetIds: dataset.datasetIds,
        model: { engine: 'deterministic_revenue_why_v1' }, query: { intent: 'why', question },
        calculation: { periods: [why.previousPeriod, why.currentPeriod], method: 'associational_two_period_decomposition' }, sources: dataset.filenames,
        durationMs: Date.now() - t0
      });
      return res.json({
        traceId: res.locals.requestId,
        question,
        mode: 'deterministic_why_analysis',
        explanation: why.summary,
        analysis: why,
        semanticMetrics,
        dataset: { filename: dataset.filename, rowCount: dataset.row_count, datasetCount: dataset.dataset_count },
        executionMs: Date.now() - t0
      });
    }

    /**
     * "En çok satan ilk N X göster" kalıbı bir LLM'e hiç gitmez.
     *
     * Ölçüldü: arayüzün kendi önerdiği bu hazır soru, sağlayıcı yapılandırılmamışsa
     * (aşağıdaki AI kullanılabilirlik kapısında) reddediliyor, yapılandırılmışsa
     * bile modelin iki denemede geçerli bir plan üretmesi garanti değildi ve canlı
     * bir testte `PLAN_VALIDATION_FAILED` (422) ile başarısız oldu. Ürünün kendi
     * önerdiği bir soru sağlayıcının o anki davranışına bağımlı olmamalı.
     */
    const deterministicTemplate = matchDeterministicTemplate(question, catalog.columns);
    if (deterministicTemplate) {
      const templateExecution = executeQueryPlan(dataset.file_content, deterministicTemplate.plan, parseCsv, catalog.columns);
      const templateExplanation = explainQueryPlan(deterministicTemplate.plan);
      await addAuditLog(
        organizationId,
        'NLQ Deterministic Template',
        `Soru: ${question.slice(0, 200)} | Şablon: ${deterministicTemplate.templateId} | Kolon: ${deterministicTemplate.dimensionColumn}/${deterministicTemplate.measureColumn}`,
        req.ip,
        email
      ).catch((error) => logger.warn('NLQ şablon denetim kaydı yazılamadı.', { error }));
      await recordAnalysisTrace(organizationId, {
        traceId: String(res.locals.requestId), eventType: 'nlq.query', datasetIds: dataset.datasetIds,
        model: { engine: `deterministic_template:${deterministicTemplate.templateId}` },
        query: { question, plan: deterministicTemplate.plan },
        calculation: { executor: 'deterministic_in_memory_v1', scannedRows: templateExecution.scannedRows }, sources: dataset.filenames,
        durationMs: Date.now() - t0
      });
      return res.json({
        traceId: res.locals.requestId,
        question,
        mode: 'deterministic_template',
        plan: deterministicTemplate.plan,
        explanation: templateExplanation,
        notes: `Bu soru sabit bir kalıpla (grupla → topla → sırala) LLM'e gitmeden yanıtlandı; kullanılan ölçü: ${deterministicTemplate.measureColumn}.`,
        repaired: false,
        columns: templateExecution.columns,
        rows: templateExecution.rows,
        rowCount: templateExecution.rowCount,
        scannedRows: templateExecution.scannedRows,
        truncated: templateExecution.truncated,
        executionMs: templateExecution.executionMs,
        semanticMetrics,
        dataset: { filename: dataset.filename, rowCount: dataset.row_count, datasetCount: dataset.dataset_count }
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

    /**
     * KURUMSAL PROFILDE HARICI AI VARSAYILAN KAPALI.
     *
     * Saglayicilarin hepsi haricidir (NVIDIA/Gemini); yerel bir secenek yok.
     * Dolayisiyla her AI cagrisi bir VERI AKTARIMIDIR. Kurumsal kurulumda bu
     * bilincli bir karar olmadan yapilmaz. Kontrol saglayici cagrisindan ONCE
     * durur: kota tuketip sonra reddetmek kullaniciya bedel yazardi.
     */
    if (!isExternalLlmAllowed()) {
      return res.status(403).json({
        error: { code: 'EXTERNAL_LLM_DISABLED', message: EXTERNAL_LLM_BLOCKED_MESSAGE }
      });
    }

    const rate = consumeAiRateLimit(`${organizationId}:${email}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'AI_RATE_LIMITED', message: 'Saatlik AI kullanım kotanıza ulaştınız.' } });
    }

    await consumeUsage(organizationId, 'ai_requests', 1, email);
    reserved = { organizationId, email };

    /**
     * ORNEK DEGERLER SAGLAYICIYA HAM GITMEZ.
     *
     * Olculdu: bu cagri `catalog.sampleValues`i FILTRESIZ gonderiyordu.
     * Sohbet yolu redaksiyon uyguluyordu ama bu yol uygulamiyordu; plaka,
     * sasi, saglik bilgisi gibi alanlar harici saglayiciya cikiyordu.
     */
    const suzulmusPlan = applyCatalogEgressPolicy(
      catalog.columns,
      catalog.sampleValues,
      intelligence?.semanticMapping
    );
    const planned = await generateQueryPlan(question, suzulmusPlan.columns, {
      sampleValues: suzulmusPlan.sampleValues,
      datasetName: dataset.filename,
      semanticMetrics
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
    await recordAnalysisTrace(organizationId, {
      traceId: String(res.locals.requestId), eventType: 'nlq.query', datasetIds: dataset.datasetIds,
      model: { provider: planned.provider, model: planned.model },
      prompt: { template: 'bounded_nlq_planner', version: 1 }, query: { question, plan: planned.plan },
      calculation: { executor: 'deterministic_in_memory_v1', scannedRows: execution.scannedRows }, sources: dataset.filenames,
      durationMs: Date.now() - t0
    });

    reserved = null;
    res.json({
      traceId: res.locals.requestId,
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
      semanticMetrics,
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
    if (err instanceof WhyAnalysisError) {
      return res.status(422).json({ error: { code: err.code, message: err.message } });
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
