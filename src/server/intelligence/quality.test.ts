import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildDatasetProfile } from './profiler';
import { evaluateDataQuality } from './quality';

const fixturesDir = path.resolve(__dirname, '__fixtures__');

describe('Data Quality Engine', () => {
  it('gives high score (>85) to clean fixtures like muhasebe.csv', () => {
    const content = readFileSync(path.join(fixturesDir, 'muhasebe.csv'), 'utf-8');
    const profile = buildDatasetProfile(content, 'muhasebe.csv');
    const quality = evaluateDataQuality(profile, 'financial');

    expect(quality.score).toBeGreaterThanOrEqual(85);
    expect(quality.blocksAnalysis).toBe(false);
  });

  it('sets blocksAnalysis=true when rowCount < 30', () => {
    const smallCsv = `id,tutar\n1,100\n2,200\n3,300\n4,400\n5,500`;
    const profile = buildDatasetProfile(smallCsv, 'small.csv');
    const quality = evaluateDataQuality(profile, 'sales');

    expect(quality.blocksAnalysis).toBe(true);
    expect(quality.issues.some((i) => i.message.includes('en az 30 satır'))).toBe(true);
  });

  it('detects high null rate in columns and creates quality issues', () => {
    const rows = ['id,fiyat,adet'];
    for (let i = 1; i <= 35; i++) {
      rows.push(`${i},${i > 10 ? '' : i * 100},${i * 2}`);
    }
    const profile = buildDatasetProfile(rows.join('\n'), 'nulls.csv');
    const quality = evaluateDataQuality(profile, 'sales');

    expect(quality.issues.some((i) => i.column === 'fiyat')).toBe(true);
  });

  it('detects duplicate row penalty', () => {
    const rows = ['id,tutar'];
    for (let i = 1; i <= 20; i++) {
      rows.push(`1,100`);
    }
    for (let i = 1; i <= 20; i++) {
      rows.push(`${i + 1},${i * 10}`);
    }
    const profile = buildDatasetProfile(rows.join('\n'), 'duplicates.csv');
    const quality = evaluateDataQuality(profile, 'sales');

    expect(quality.issues.some((i) => i.message.includes('mükerrer'))).toBe(true);
  });

  it('doğum ve işlem tarihlerinin doğal düzensizliğini kalite hatası saymaz', () => {
    const rows = ['id,islem_tarihi,dogum_tarihi,tutar'];
    for (let i = 1; i <= 35; i++) {
      rows.push(`${i},2026-${String(i % 5 + 1).padStart(2, '0')}-${String(i % 27 + 1).padStart(2, '0')},19${70 + i % 25}-01-${String(i % 27 + 1).padStart(2, '0')},${i * 10}`);
    }
    const quality = evaluateDataQuality(buildDatasetProfile(rows.join('\n')), 'sales');

    expect(quality.issues.some((issue) => issue.message.includes('tarih kolonundaki kayıt aralıkları düzensiz'))).toBe(false);
  });
});
