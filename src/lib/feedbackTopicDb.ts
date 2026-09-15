import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';

export async function getFeedbackTopicDiscovery<T>(
  scope: string,
  datasetId: string,
  contentHash: string,
  embeddingModel: string
): Promise<T | null> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => {
    const row = await transaction.get<{ payload: string }>(
      `SELECT payload FROM feedback_topic_discoveries
       WHERE organization_id = ? AND dataset_id = ? AND content_hash = ? AND embedding_model = ?`,
      [organizationId, datasetId, contentHash, embeddingModel]
    );
    if (!row) return null;
    try { return JSON.parse(row.payload) as T; } catch { return null; }
  });
}

export async function saveFeedbackTopicDiscovery<T>(
  scope: string,
  datasetId: string,
  contentHash: string,
  embeddingModel: string,
  payload: T
): Promise<void> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  await database.tenantTransaction(organizationId, (transaction) => transaction.run(
    `INSERT INTO feedback_topic_discoveries
     (id, organization_id, dataset_id, content_hash, embedding_model, payload)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (organization_id, dataset_id, content_hash, embedding_model)
     DO UPDATE SET payload = excluded.payload, updated_at = CURRENT_TIMESTAMP`,
    [crypto.randomUUID(), organizationId, datasetId, contentHash, embeddingModel, JSON.stringify(payload)]
  ));
}
