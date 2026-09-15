import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';

/**
 * P2.1 kalan riski: feedback'in offline eğitim verisine dönüşmesi ayrı bir
 * MLOps iş akışı değildi; evaluation özeti sürecin güvenli girişiydi.
 *
 * Bu modül insan onaylı hattı tamamlar:
 *   1. Admin, tekil feedback kaydını kabul/red eder (review).
 *   2. Export talebi, o an KABUL EDİLMİŞ feedback'in donmuş anlık görüntüsü
 *      alınarak oluşturulur (pending). Bekleyen/red edilen kayıtlar asla
 *      snapshot'a girmez — sessizce "tamamı" da dışa aktarılmaz.
 *   3. İkinci bir admin onayı olmadan içerik indirilemez (download fail-closed).
 *   4. Revoke edilmiş export kapanır; veri tekrar indirilemez.
 */

export interface FeedbackTrainingExportSummary {
  id: string;
  status: 'pending' | 'approved' | 'revoked';
  requestedBy: string;
  approvedBy: string | null;
  rowCount: number;
  createdAt: string | null;
  updatedAt: string | null;
}

interface ExportRow {
  id: string;
  organization_id: string;
  requested_by: string;
  approved_by: string | null;
  status: string;
  row_count: number;
  snapshot_json: string;
  policy_json: string;
  created_at: string;
  updated_at: string;
}

const MAX_EXPORT_ROWS = 10_000;

function toSummary(row: ExportRow): FeedbackTrainingExportSummary {
  return {
    id: row.id,
    status: row.status as FeedbackTrainingExportSummary['status'],
    requestedBy: row.requested_by,
    approvedBy: row.approved_by,
    rowCount: Number(row.row_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function getExportRow(organizationId: string, id: string): Promise<ExportRow | null> {
  if (!/^feedback_export_[0-9a-f-]{36}$/.test(id)) throw new Error('Export kimliği geçersiz.');
  return database.tenantTransaction(organizationId, (transaction) => transaction.get<ExportRow>(
    'SELECT * FROM feedback_training_exports WHERE id = ? AND organization_id = ?',
    [id, organizationId]
  ));
}

/** Admin, tekil bir feedback kaydını kabul veya red eder. */
export async function reviewAnalysisFeedback(scope: string, reviewerEmail: string, feedbackId: string, decision: 'accepted' | 'rejected'): Promise<boolean> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  if (!/^(accepted|rejected)$/.test(decision)) throw new Error('Review kararı geçersiz.');
  return database.tenantTransaction(organizationId, async (transaction) => {
    const row = await transaction.get<{ id: string }>(
      'SELECT id FROM analysis_feedback WHERE id = ? AND organization_id = ?',
      [feedbackId, organizationId]
    );
    if (!row) return false;
    await transaction.run(
      'UPDATE analysis_feedback SET evaluation_status = ? WHERE id = ? AND organization_id = ?',
      [decision, feedbackId, organizationId]
    );
    return true;
  });
}

/** Kabul edilmiş feedback'lerin donmuş anlık görüntüsünü içeren export talebi oluşturur. */
export async function createFeedbackTrainingExport(scope: string, requesterEmail: string): Promise<FeedbackTrainingExportSummary> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const id = `feedback_export_${crypto.randomUUID()}`;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const rows = await transaction.all<Record<string, unknown>>(
      `SELECT id, schema_version, feedback_type, verdict, dataset_ids_json, analysis_run_id,
              target_type, target_id, correction_json, comment, trace_id, created_at
       FROM analysis_feedback
       WHERE organization_id = ? AND evaluation_status IN ('accepted','resolved')
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      [organizationId, MAX_EXPORT_ROWS]
    );
    const snapshot = rows.map((row) => ({
      id: row.id,
      schemaVersion: Number(row.schema_version),
      feedbackType: row.feedback_type,
      verdict: row.verdict,
      datasetIds: JSON.parse(String(row.dataset_ids_json || '[]')) as number[],
      analysisRunId: row.analysis_run_id,
      targetType: row.target_type,
      targetId: row.target_id,
      correction: row.correction_json ? JSON.parse(String(row.correction_json)) : null,
      comment: row.comment,
      traceId: row.trace_id,
      reviewedAt: row.created_at
    }));
    const policy = {
      eligibility: 'evaluation_status IN (accepted, resolved)',
      humanApprovalRequiredForDownload: true,
      exportedAt: new Date().toISOString()
    };
    await transaction.run(
      `INSERT INTO feedback_training_exports
       (id, organization_id, requested_by, status, row_count, snapshot_json, policy_json)
       VALUES (?, ?, ?, 'pending', ?, ?, ?)`,
      [id, organizationId, requesterEmail, snapshot.length, JSON.stringify(snapshot), JSON.stringify(policy)]
    );
    const created = await transaction.get<ExportRow>('SELECT * FROM feedback_training_exports WHERE id = ?', [id]);
    return toSummary(created!);
  });
}

export async function listFeedbackTrainingExports(scope: string): Promise<FeedbackTrainingExportSummary[]> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const rows = await database.tenantTransaction(organizationId, (transaction) => transaction.all<ExportRow>(
    'SELECT * FROM feedback_training_exports WHERE organization_id = ? ORDER BY created_at DESC, id DESC LIMIT 100',
    [organizationId]
  ));
  return rows.map(toSummary);
}

/** İnsan onayı: yalnız bekleyen export onaylanabilir; onaylayan kaydedilir. */
export async function approveFeedbackTrainingExport(scope: string, approverEmail: string, id: string): Promise<FeedbackTrainingExportSummary | null> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => {
    const row = await transaction.get<{ status: string }>(
      'SELECT status FROM feedback_training_exports WHERE id = ? AND organization_id = ?',
      [id, organizationId]
    );
    if (!row || row.status !== 'pending') return null;
    await transaction.run(
      `UPDATE feedback_training_exports SET status = 'approved', approved_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND organization_id = ?`,
      [approverEmail, id, organizationId]
    );
    const updated = await transaction.get<ExportRow>('SELECT * FROM feedback_training_exports WHERE id = ?', [id]);
    return toSummary(updated!);
  });
}

/** Onaylı export'u kapatır; kapanan export tekrar açılmaz, yeni snapshot alınır. */
export async function revokeFeedbackTrainingExport(scope: string, id: string): Promise<boolean> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => {
    const row = await transaction.get<{ status: string }>(
      'SELECT status FROM feedback_training_exports WHERE id = ? AND organization_id = ?',
      [id, organizationId]
    );
    if (!row || row.status === 'revoked') return false;
    await transaction.run(
      `UPDATE feedback_training_exports SET status = 'revoked', updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND organization_id = ?`,
      [id, organizationId]
    );
    return true;
  });
}

export interface FeedbackTrainingExportData {
  exportId: string;
  rowCount: number;
  approvedBy: string;
  policy: Record<string, unknown>;
  jsonl: string;
}

/** Fail-closed indirme: yalnız status='approved' export içerik döndürür. */
export async function downloadFeedbackTrainingExport(scope: string, id: string): Promise<FeedbackTrainingExportData | null> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const row = await getExportRow(organizationId, id);
  if (!row || row.status !== 'approved' || !row.approved_by) return null;
  let records: unknown[] = [];
  try { records = JSON.parse(row.snapshot_json); } catch { records = []; }
  return {
    exportId: row.id,
    rowCount: Number(row.row_count),
    approvedBy: row.approved_by,
    policy: (() => { try { return JSON.parse(row.policy_json); } catch { return {}; } })(),
    jsonl: records.map((record) => JSON.stringify(record)).join('\n')
  };
}
