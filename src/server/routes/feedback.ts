import { Router, Response, NextFunction } from 'express';
import { evaluateAnalysisFeedback, saveAnalysisFeedback } from '../../lib/analysisFeedbackDb';
import { AuthenticatedRequest, requireRoles } from '../index';
import { getAnalysisTrace } from '../../lib/analysisTraceDb';
import { getTenantCostSummary } from '../../lib/tenantCostDb';
import {
  approveFeedbackTrainingExport,
  createFeedbackTrainingExport,
  downloadFeedbackTrainingExport,
  listFeedbackTrainingExports,
  reviewAnalysisFeedback,
  revokeFeedbackTrainingExport
} from '../../lib/feedbackExportDb';
import { addAuditLog } from '../../lib/db';

const router = Router();

router.post('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.status(201).json(await saveAnalysisFeedback(req.organization!.organization_id, req.user!.email, req.body));
  } catch (error) {
    if (error instanceof Error && /Feedback/.test(error.message)) return res.status(400).json({ error: { code: 'INVALID_ANALYSIS_FEEDBACK', message: error.message } });
    next(error);
  }
});

router.get('/evaluation', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await evaluateAnalysisFeedback(req.organization!.organization_id)); } catch (error) { next(error); }
});
router.get('/traces/:traceId', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const events = await getAnalysisTrace(req.organization!.organization_id, req.params.traceId);
    if (events.length === 0) return res.status(404).json({ error: { code: 'TRACE_NOT_FOUND', message: 'Analiz izi bulunamadı.' } });
    res.json({ traceId: req.params.traceId, events });
  } catch (error) { next(error); }
});
router.get('/costs/summary', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json(await getTenantCostSummary(req.organization!.organization_id, typeof req.query.from === 'string' ? req.query.from : undefined)); }
  catch (error) { next(error); }
});

// ── İnsan onaylı eğitim verisi (MLOps) iş akışı ─────────────────────────────

router.post('/training-exports', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.status(201).json(await createFeedbackTrainingExport(req.organization!.organization_id, req.user!.email)); }
  catch (error) { next(error); }
});

router.get('/training-exports', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try { res.json({ exports: await listFeedbackTrainingExports(req.organization!.organization_id) }); }
  catch (error) { next(error); }
});

router.post('/training-exports/:id/approve', requireRoles('admin'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const summary = await approveFeedbackTrainingExport(req.organization!.organization_id, req.user!.email, String(req.params.id));
    if (!summary) return res.status(409).json({ error: { code: 'EXPORT_NOT_PENDING', message: 'Export onaylanabilir durumda değil.' } });
    await addAuditLog(req.organization!.organization_id, 'Feedback Training Export Approved', String(summary.id), req.ip || '127.0.0.1', req.user!.email);
    res.json(summary);
  } catch (error) {
    if (error instanceof Error && /kimliği/.test(error.message)) return res.status(400).json({ error: { code: 'INVALID_EXPORT_ID', message: error.message } });
    next(error);
  }
});

router.post('/training-exports/:id/revoke', requireRoles('admin'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const revoked = await revokeFeedbackTrainingExport(req.organization!.organization_id, String(req.params.id));
    if (!revoked) return res.status(409).json({ error: { code: 'EXPORT_NOT_REVOKABLE', message: 'Export kapatılabilir durumda değil.' } });
    await addAuditLog(req.organization!.organization_id, 'Feedback Training Export Revoked', String(req.params.id), req.ip || '127.0.0.1', req.user!.email);
    res.json({ id: req.params.id, status: 'revoked' });
  } catch (error) {
    if (error instanceof Error && /kimliği/.test(error.message)) return res.status(400).json({ error: { code: 'INVALID_EXPORT_ID', message: error.message } });
    next(error);
  }
});

router.get('/training-exports/:id/download', requireRoles('admin'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await downloadFeedbackTrainingExport(req.organization!.organization_id, String(req.params.id));
    if (!data) return res.status(403).json({ error: { code: 'EXPORT_NOT_APPROVED', message: 'İndirme için önce insan onayı gereklidir.' } });
    await addAuditLog(req.organization!.organization_id, 'Feedback Training Export Downloaded', `${data.exportId} rows=${data.rowCount}`, req.ip || '127.0.0.1', req.user!.email);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${data.exportId}.jsonl"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(data.jsonl ? `${data.jsonl}\n` : '');
  } catch (error) {
    if (error instanceof Error && /kimliği/.test(error.message)) return res.status(400).json({ error: { code: 'INVALID_EXPORT_ID', message: error.message } });
    next(error);
  }
});

router.post('/:feedbackId/review', requireRoles('admin'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const decision = req.body?.decision === 'accepted' || req.body?.decision === 'rejected' ? req.body.decision : null;
    if (!decision) return res.status(400).json({ error: { code: 'INVALID_REVIEW_DECISION', message: 'Karar accepted veya rejected olmalıdır.' } });
    const reviewed = await reviewAnalysisFeedback(req.organization!.organization_id, req.user!.email, String(req.params.feedbackId), decision);
    if (!reviewed) return res.status(404).json({ error: { code: 'FEEDBACK_NOT_FOUND', message: 'Feedback kaydı bulunamadı.' } });
    await addAuditLog(req.organization!.organization_id, 'Analysis Feedback Reviewed', `${String(req.params.feedbackId)}=${decision}`, req.ip || '127.0.0.1', req.user!.email);
    res.json({ id: req.params.feedbackId, evaluationStatus: decision });
  } catch (error) { next(error); }
});

export default router;
