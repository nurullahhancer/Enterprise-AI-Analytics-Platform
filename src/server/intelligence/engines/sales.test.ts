import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeSalesDataset } from './sales';

const fixturesDir = path.resolve(__dirname, '../__fixtures__');

describe('Sales Specialized Engine', () => {
  it('correctly calculates total sales, orders, AOV, Pareto ABC, RFM and cohorts on satis.csv', () => {
    const content = readFileSync(path.join(fixturesDir, 'satis.csv'), 'utf-8');
    const result = analyzeSalesDataset(content);

    expect(result.totalSales).toBeGreaterThan(0);
    expect(result.totalOrders).toBe(35);
    expect(result.averageOrderValue).toBeGreaterThan(0);
    expect(result.topProductsPareto.length).toBeGreaterThan(0);
    expect(result.topProductsPareto[0].abcClass).toBe('A');
    expect(result.rfmSegments.length).toBeGreaterThan(0);
    expect(result.cohorts.length).toBeGreaterThan(0);
  });
});
