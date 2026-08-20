import { describe, it, expect } from 'vitest';
import { EComAccountingConnectorManager } from './ecom_connectors';

describe('EComAccountingConnectorManager', () => {
  it('does not fabricate cost price when cost is missing', () => {
    const rawOrders = [
      { orderId: '1', unitPrice: 100, quantity: 2, totalAmount: 200 },
      { orderId: '2', unitPrice: 50, quantity: 1, totalAmount: 50, costPrice: 30, city: 'Ankara' }
    ];

    const result = EComAccountingConnectorManager.normalizeEComOrders('TRENDYOL', rawOrders);
    
    expect(result.records).toHaveLength(2);
    expect(result.records[0].costPrice).toBeNull();
    expect(result.records[0].profitMargin).toBeNull();
    expect(result.records[0].customerCity).toBeNull();

    expect(result.records[1].costPrice).toBe(30);
    expect(result.records[1].profitMargin).toBeCloseTo((50 - 30) / 50);
    expect(result.records[1].customerCity).toBe('Ankara');

    expect(result.dataQuality.recordsWithMissingCost).toBe(1);
    expect(result.dataQuality.totalRecords).toBe(2);
    expect(result.dataQuality.missingFields).toContain('costPrice');
    expect(result.dataQuality.missingFields).toContain('customerCity');
  });
});
