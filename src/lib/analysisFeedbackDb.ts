import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';

export const ANALYSIS_FEEDBACK_SCHEMA_VERSION = 1;
export const FEEDBACK_TYPES = ['wrong_column_mapping', 'insight_usefulness', 'wrong_interpretation', 'wrong_topic', 'segment_name_accuracy', 'analysis_quality'] as const;
export const FEEDBACK_VERDICTS = ['useful', 'not_useful', 'correct', 'incorrect', 'needs_review'] as const;
export type AnalysisFeedbackType = typeof FEEDBACK_TYPES[number];
export type AnalysisFeedbackVerdict = typeof FEEDBACK_VERDICTS[number];

export interface ValidatedAnalysisFeedback {
  feedbackType: AnalysisFeedbackType;
  verdict: AnalysisFeedbackVerdict;
  datasetIds: number[];
  analysisRunId: string | null;
  targetType: string;
  targetId: string | null;
  correction: Record<string, unknown> | null;
  comment: string | null;
  traceId: string;
  context: Record<string, unknown>;
}

const bounded = (value: unknown, max: number): string | null => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

export function validateAnalysisFeedback(input: unknown): ValidatedAnalysisFeedback {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Feedback gövdesi geçersiz.');
  const value = input as Record<string, unknown>;
  const feedbackType = String(value.feedbackType ?? '') as AnalysisFeedbackType;
  const verdict = String(value.verdict ?? '') as AnalysisFeedbackVerdict;
  if (!FEEDBACK_TYPES.includes(feedbackType)) throw new Error('Feedback türü geçersiz.');
  if (!FEEDBACK_VERDICTS.includes(verdict)) throw new Error('Feedback kararı geçersiz.');
  const datasetIds = Array.isArray(value.datasetIds)
    ? [...new Set(value.datasetIds.map(Number).filter((item) => Number.isInteger(item) && item > 0))].slice(0, 100)
    : [];
  const targetType = bounded(value.targetType, 60);
  if (!targetType || !/^[a-z0-9_.-]+$/i.test(targetType)) throw new Error('Feedback hedef türü geçersiz.');
  const traceId = bounded(value.traceId, 100);
  if (!traceId || !/^[A-Za-z0-9._:-]{8,100}$/.test(traceId)) throw new Error('Feedback trace kimliği geçersiz.');
  const correction = value.correction && typeof value.correction === 'object' && !Array.isArray(value.correction)
    ? value.correction as Record<string, unknown>
    : null;
  const context = value.context && typeof value.context === 'object' && !Array.isArray(value.context)
    ? value.context as Record<string, unknown>
    : {};
  const correctionJson = JSON.stringify(correction);
  const contextJson = JSON.stringify(context);
  if (correctionJson.length > 20_000 || contextJson.length > 40_000) throw new Error('Feedback bağlamı izin verilen boyutu aşıyor.');
  return {
    feedbackType,
    verdict,
    datasetIds,
    analysisRunId: bounded(value.analysisRunId, 120),
    targetType,
    targetId: bounded(value.targetId, 160),
    correction,
    comment: bounded(value.comment, 2_000),
    traceId,
    context
  };
}

export async function saveAnalysisFeedback(scope: string, email: string, input: unknown): Promise<{ id: string; schemaVersion: number }> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const value = validateAnalysisFeedback(input);
  const id = `feedback_${crypto.randomUUID()}`;
  await database.tenantTransaction(organizationId, (transaction) => transaction.run(
    `INSERT INTO analysis_feedback
     (id, organization_id, email, schema_version, feedback_type, verdict, dataset_ids_json, analysis_run_id,
      target_type, target_id, correction_json, comment, trace_id, context_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, organizationId, email, ANALYSIS_FEEDBACK_SCHEMA_VERSION, value.feedbackType, value.verdict,
      JSON.stringify(value.datasetIds), value.analysisRunId, value.targetType, value.targetId,
      value.correction ? JSON.stringify(value.correction) : null, value.comment, value.traceId, JSON.stringify(value.context)]
  ));
  return { id, schemaVersion: ANALYSIS_FEEDBACK_SCHEMA_VERSION };
}

interface FeedbackAggregateRow { feedback_type: string; verdict: string; total: number }

export async function evaluateAnalysisFeedback(scope: string): Promise<Record<string, unknown>> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const rows = await database.tenantTransaction(organizationId, (transaction) => transaction.all<FeedbackAggregateRow>(
    `SELECT feedback_type, verdict, COUNT(*) AS total FROM analysis_feedback
     WHERE organization_id = ? AND schema_version = ? GROUP BY feedback_type, verdict`,
    [organizationId, ANALYSIS_FEEDBACK_SCHEMA_VERSION]
  ));
  const byType = Object.fromEntries(FEEDBACK_TYPES.map((type) => [type, { total: 0, positive: 0, negative: 0, needsReview: 0 }]));
  for (const row of rows) {
    const bucket = byType[row.feedback_type];
    if (!bucket) continue;
    const total = Number(row.total);
    bucket.total += total;
    if (row.verdict === 'useful' || row.verdict === 'correct') bucket.positive += total;
    else if (row.verdict === 'needs_review') bucket.needsReview += total;
    else bucket.negative += total;
  }
  return {
    datasetVersion: ANALYSIS_FEEDBACK_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    total: Object.values(byType).reduce((sum, item) => sum + item.total, 0),
    byType,
    policy: 'human_review_before_training'
  };
}
