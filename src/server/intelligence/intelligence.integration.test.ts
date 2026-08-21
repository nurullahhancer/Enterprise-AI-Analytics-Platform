import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeDatasetIntelligence } from './engine';
import {
  saveDatasetIntelligence,
  getDatasetIntelligence,
  updateDatasetIntelligenceOverride
} from '../../lib/datasetIntelligenceDb';
import { databaseReady } from '../../lib/db';
import { database } from '../../lib/database';

const fixturesDir = path.resolve(__dirname, '__fixtures__');

describe('Dataset Intelligence Integration', () => {
  const orgId = 'org_test_intel_123';

  beforeAll(async () => {
    await databaseReady;
    await database.run(
      `INSERT INTO saas_organizations (id, name, slug, owner_email, plan_key)
       VALUES (?, ?, ?, ?, 'starter') ON CONFLICT DO NOTHING`,
      [orgId, 'Test Intel Org', 'test-intel-org', 'tester@example.com']
    );
  });

  it('runs complete intelligence pipeline on muhasebe.csv', () => {
    const content = readFileSync(path.join(fixturesDir, 'muhasebe.csv'), 'utf-8');
    const result = analyzeDatasetIntelligence(content, 'ds_1', 'muhasebe.csv');

    expect(result.datasetId).toBe('ds_1');
    expect(result.classification.primaryType).toBe('financial');
    expect(result.semanticMapping.datasetType).toBe('financial');
    expect(result.semanticMapping.fields.length).toBeGreaterThan(0);
    expect(result.recommendedAnalyses.length).toBeGreaterThan(0);
    expect(result.quality.score).toBeGreaterThan(0);
  });

  it('saves, retrieves, and updates user override in DB correctly', async () => {
    const content = readFileSync(path.join(fixturesDir, 'satis.csv'), 'utf-8');
    const result = analyzeDatasetIntelligence(content, 'ds_satis_99', 'satis.csv');

    // 1. Save
    await saveDatasetIntelligence(orgId, result);

    // 2. Get
    const fetched = await getDatasetIntelligence(orgId, 'ds_satis_99');
    expect(fetched).not.toBeNull();
    expect(fetched?.classification.primaryType).toBe('sales');
    expect(fetched?.semanticMapping.datasetType).toBe('sales');

    // 3. Update Override
    const updated = await updateDatasetIntelligenceOverride(orgId, 'ds_satis_99', 'financial', 'tester@example.com');
    expect(updated).not.toBeNull();
    expect(updated?.classification.primaryType).toBe('financial');
    expect(updated?.classification.source).toBe('user_override');
    expect(updated?.semanticMapping.datasetType).toBe('financial');

    // 4. Verify persist
    const refetched = await getDatasetIntelligence(orgId, 'ds_satis_99');
    expect(refetched?.classification.primaryType).toBe('financial');
    expect(refetched?.classification.source).toBe('user_override');
    expect(refetched?.semanticMapping.datasetType).toBe('financial');
  });
});
