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

  it('Türk market exportunda AMOUNT adedini TOTALPRICE cirosuyla karıştırmaz', () => {
    const csv = [
      'ID,ORDERID,DATE_,USERNAME_,ITEMID,ITEMCODE,ITEMNAME,AMOUNT,UNITPRICE,PRICE,TOTALPRICE,CATEGORY1',
      '1,10,2026-01-01,a@example.com,100,K-1,Kahve,2,75,60,120,Gıda',
      '2,11,2026-01-02,b@example.com,101,C-1,Çay,3,40,32,96,Gıda'
    ].join('\n');

    const result = analyzeSalesDataset(csv);
    expect(result.totalSales).toBe(216);
    expect(result.sourceColumns).toMatchObject({ revenue: 'TOTALPRICE', quantity: 'AMOUNT', product: 'ITEMNAME' });
    expect(result.topProductsPareto.map((item) => item.product)).toEqual(['Kahve', 'Çay']);
  });

  it('çok ürünlü Shopify siparişinde satırları silmeden siparişi bir kez sayar', () => {
    const csv = [
      'Order ID,Created at,Customer Email,Lineitem name,Lineitem quantity,Lineitem price,Total,Discount Amount,Refund Amount,Shipping,Taxes,Financial Status,Currency,Cost per item',
      'O-1,2026-01-01,a@example.com,Tişört,2,50,210,0,0,10,0,Paid,TRY,30',
      'O-1,2026-01-01,a@example.com,Çanta,1,100,,,,,,Paid,TRY,60',
      'O-2,2026-01-02,b@example.com,Ayakkabı,1,80,65,20,20,5,0,Refunded,TRY,40'
    ].join('\n');

    const result = analyzeSalesDataset(csv);
    expect(result.totalOrders).toBe(2);
    expect(result.averageOrderValue).toBe(120);
    expect(result.totalSales).toBe(240);
    expect(result.commerceSummary).toMatchObject({
      salesBasis: 'order_total',
      orderCount: 2,
      lineItemCount: 3,
      unitsSold: 4,
      grossSales: 280,
      discounts: 20,
      returns: 20,
      netSales: 240,
      shipping: 15,
      orderTotal: 275,
      costOfGoodsSold: 160,
      grossProfit: 80,
      grossMarginPct: 33.3,
      costCoveragePct: 100,
      refundedOrderCount: 1,
      returnOrderRatePct: 50,
      reportingCurrency: 'TRY'
    });
    expect(result.topProductsPareto.map((item) => item.revenue)).toEqual([100, 100, 80]);
  });

  it('kısmi ürün maliyetinden kâr uydurmaz', () => {
    const csv = [
      'Order ID,Product,Quantity,Unit Price,Net Sales,Cost per item,Currency',
      'O-1,Kalem,2,50,100,30,TRY',
      'O-2,Defter,1,100,100,,TRY'
    ].join('\n');
    const result = analyzeSalesDataset(csv);

    expect(result.commerceSummary.costCoveragePct).toBe(50);
    expect(result.commerceSummary.costOfGoodsSold).toBeNull();
    expect(result.commerceSummary.grossProfit).toBeNull();
    expect(result.commerceSummary.grossMarginPct).toBeNull();
    expect(result.warnings.join(' ')).toContain('MALIYET_KISMI');
  });

  it('kur yokken TRY ve USD siparişlerini tek para gibi toplamaz', () => {
    const csv = [
      'Order ID,Product,Quantity,Unit Price,Net Sales,Currency',
      'O-1,Kalem,2,50,100,TRY',
      'O-2,Defter,1,100,100,USD'
    ].join('\n');
    const result = analyzeSalesDataset(csv);

    expect(result.totalSales).toBeNull();
    expect(result.averageOrderValue).toBeNull();
    expect(result.commerceSummary.netSales).toBeNull();
    expect(result.commerceSummary.reportingCurrency).toBeNull();
    expect(result.warnings.join(' ')).toContain('KARISIK_PARA_BIRIMI');
  });

  it('RFM risk etiketlerini gerçek son alışveriş tarihinden üretir', () => {
    const rows = [
      'Order ID,Order Date,Customer,Product,Revenue',
      'A1,2026-04-01,A,Ürün,400', 'A2,2026-04-10,A,Ürün,400', 'A3,2026-04-20,A,Ürün,400', 'A4,2026-04-30,A,Ürün,400',
      'B1,2026-03-01,B,Ürün,200', 'B2,2026-04-01,B,Ürün,200', 'B3,2026-04-20,B,Ürün,200',
      'C1,2026-04-29,C,Ürün,100',
      'D1,2026-01-01,D,Ürün,200', 'D2,2026-01-05,D,Ürün,200', 'D3,2026-01-10,D,Ürün,200',
      'E1,2026-01-01,E,Ürün,50',
      'F1,2026-02-01,F,Ürün,80', 'F2,2026-03-01,F,Ürün,80',
      'G1,2026-02-15,G,Ürün,70',
      'H1,2026-03-20,H,Ürün,90'
    ];
    const result = analyzeSalesDataset(rows.join('\n'));
    const bySegment = Object.fromEntries(result.rfmSegments.map((item) => [item.segment, item.count]));

    expect(result.rfmSegments.reduce((sum, item) => sum + item.count, 0)).toBe(8);
    expect(bySegment.Champions).toBeGreaterThanOrEqual(1);
    expect(bySegment['At-Risk']).toBeGreaterThanOrEqual(1);
    expect(bySegment.Lost).toBeGreaterThanOrEqual(1);
  });
});
