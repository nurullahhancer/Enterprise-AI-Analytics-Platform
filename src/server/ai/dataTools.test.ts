import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { executeDataQuery } from './dataTools';

const fixturesDir = path.resolve(__dirname, '../intelligence/__fixtures__');

describe('Agentic Data Tools', () => {
  const satisCsv = readFileSync(path.join(fixturesDir, 'satis.csv'), 'utf-8');

  it('filters data by numeric conditions', () => {
    const result = executeDataQuery(satisCsv, {
      filter: {
        column: 'ciro',
        operator: 'greater_than',
        value: '1000'
      }
    });

    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.totalCount).toBeLessThan(35);
  });

  it('aggregates data by groupBy with sum and sorts results', () => {
    const result = executeDataQuery(satisCsv, {
      groupBy: 'urun_kodu',
      aggregateColumn: 'ciro',
      aggregation: 'sum',
      sortDirection: 'desc',
      limit: 5
    });

    expect(result.isAggregated).toBe(true);
    expect(result.rows.length).toBeLessThanOrEqual(5);
  });
});
