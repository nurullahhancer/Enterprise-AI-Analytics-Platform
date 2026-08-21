import { beforeAll, describe, expect, it } from 'vitest';
import { databaseReady } from './db';
import { database } from './database';
import { analyzeDatasetIntelligence } from '../server/intelligence/engine';
import { saveDatasetIntelligence, getDatasetIntelligence } from './datasetIntelligenceDb';
import { confirmSemanticMapping, listSemanticMappingFeedback } from './semanticMappingFeedbackDb';

describe('tenant-aware semantic mapping feedback', () => {
  const orgA = 'org_semantic_feedback_a';
  const orgB = 'org_semantic_feedback_b';
  const datasetId = 'feedback-dataset-1';

  beforeAll(async () => {
    await databaseReady;
    for (const [id, slug] of [[orgA, 'semantic-feedback-a'], [orgB, 'semantic-feedback-b']]) {
      await database.run(
        `INSERT INTO saas_organizations (id, name, slug, owner_email, plan_key)
         VALUES (?, ?, ?, ?, 'starter') ON CONFLICT DO NOTHING`,
        [id, slug, slug, `${slug}@example.com`]
      );
    }
    const intelligence = analyzeDatasetIntelligence(
      'kod,isim,tutar,tarih,durum\n1,A,100,2026-01-01,Aktif\n2,B,200,2026-01-02,Kapali',
      datasetId,
      'belirsiz.csv',
      'financial'
    );
    await saveDatasetIntelligence(orgA, intelligence);
  });

  it('persists an authoritative correction without opting tenant data into global training', async () => {
    const mapping = await confirmSemanticMapping(orgA, datasetId, 'analyst@example.com', {
      sourceColumn: 'tutar',
      semanticType: 'INVOICE_TOTAL',
      reason: 'Bu kolon fatura genel toplamıdır.'
    });
    expect(mapping?.fields.find((field) => field.semanticType === 'INVOICE_TOTAL')).toMatchObject({
      column: 'tutar', status: 'mapped', source: 'user_override', score: 1
    });

    const persisted = await getDatasetIntelligence(orgA, datasetId);
    expect(persisted?.semanticMapping.fields.find((field) => field.semanticType === 'INVOICE_TOTAL')?.column).toBe('tutar');
    expect(persisted?.capabilities).toBeDefined();

    const feedback = await listSemanticMappingFeedback(orgA, datasetId) as Array<Record<string, unknown>>;
    expect(feedback).toHaveLength(1);
    expect(feedback[0]).toMatchObject({
      source_column: 'tutar', user_selection: 'INVOICE_TOTAL', global_training_consent: 0,
      created_by: 'analyst@example.com'
    });
    expect(await listSemanticMappingFeedback(orgB, datasetId)).toHaveLength(0);
  });

  it('rejects a semantic type outside the classified dataset domain', async () => {
    await expect(confirmSemanticMapping(orgA, datasetId, 'analyst@example.com', {
      sourceColumn: 'tutar', semanticType: 'STOCK_QUANTITY'
    })).rejects.toThrow('SEMANTIC_TYPE_NOT_ALLOWED');
  });
});
