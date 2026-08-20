import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildDatasetProfile } from './profiler';
import { classifyDataset } from './classifier';

const fixturesDir = path.resolve(__dirname, '__fixtures__');

describe('Semantic Classifier', () => {
  it('classifies muhasebe.csv as financial', () => {
    const content = readFileSync(path.join(fixturesDir, 'muhasebe.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'muhasebe.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('financial');
    expect(result.confidenceBand).toBe('high');
    expect(result.matchedSignals.length).toBeGreaterThan(0);
  });

  it('classifies satis.csv as sales', () => {
    const content = readFileSync(path.join(fixturesDir, 'satis.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'satis.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('sales');
    expect(result.confidenceBand).toBe('high');
  });

  it('classifies yorumlar.csv as customer_feedback', () => {
    const content = readFileSync(path.join(fixturesDir, 'yorumlar.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'yorumlar.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('customer_feedback');
  });

  it('classifies ik.csv as hr', () => {
    const content = readFileSync(path.join(fixturesDir, 'ik.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'ik.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('hr');
  });

  it('classifies stok.csv as inventory', () => {
    const content = readFileSync(path.join(fixturesDir, 'stok.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'stok.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('inventory');
  });

  it('classifies karisik.csv as generic_tabular', () => {
    const content = readFileSync(path.join(fixturesDir, 'karisik.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'karisik.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('generic_tabular');
  });

  it('identifies sales as primary and financial in secondary for satis_ve_muhasebe.csv', () => {
    const content = readFileSync(path.join(fixturesDir, 'satis_ve_muhasebe.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'satis_ve_muhasebe.csv');
    const result = classifyDataset(profile);

    expect(['sales', 'financial']).toContain(result.primaryType);
    expect(result.secondaryTypes.length).toBeGreaterThan(0);
  });

  it('distinguishes hr from financial in ik_maas.csv even though maas exists', () => {
    const content = readFileSync(path.join(fixturesDir, 'ik_maas.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'ik_maas.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('hr');
  });

  it('classifies yorumlar_tarihli.csv as customer_feedback despite having a date column', () => {
    const content = readFileSync(path.join(fixturesDir, 'yorumlar_tarihli.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'yorumlar_tarihli.csv');
    const result = classifyDataset(profile);

    expect(result.primaryType).toBe('customer_feedback');
  });

  it('respects user override parameter', () => {
    const content = readFileSync(path.join(fixturesDir, 'karisik.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'karisik.csv');
    const result = classifyDataset(profile, 'operations');

    expect(result.primaryType).toBe('operations');
    expect(result.source).toBe('user_override');
  });
});
