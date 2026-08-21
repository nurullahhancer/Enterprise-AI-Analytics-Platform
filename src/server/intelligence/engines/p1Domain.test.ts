import { describe, expect, it } from 'vitest';
import { analyzeFinancialDataset } from './financial';
import { analyzeSalesDataset } from './sales';

describe('P1 işletme para kararları', () => {
  it('müşteri açık kalemlerini kesim tarihine göre yaşlandırır ve mutabakatı doğrular', () => {
    const csv = [
      'Müşteri Adı,Fatura No,Fatura Tarihi,Vade Tarihi,Rapor Tarihi,Fatura Tutarı,Tahsil Edilen,Açık Tutar,Para Birimi',
      'Atlas AŞ,F-1,2026-03-01,2026-04-15,2026-04-30,1000,200,800,TRY',
      'Atlas AŞ,F-2,2026-04-01,2026-05-15,2026-04-30,500,0,500,TRY',
      'Bora Ltd,F-3,2026-01-01,2026-01-15,2026-04-30,900,600,300,TRY'
    ].join('\n');

    const aging = analyzeFinancialDataset(csv).openItemAging;
    expect(aging).not.toBeNull();
    expect(aging).toMatchObject({
      direction: 'receivable', asOfDate: '2026-04-30', asOfSource: 'file',
      totalOpen: 1600, overdueOpen: 1100, notDueOpen: 500, dueDateCoveragePct: 100
    });
    expect(aging?.buckets).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'not_due', amount: 500, documentCount: 1 }),
      expect.objectContaining({ key: '1_30', amount: 800, documentCount: 1 }),
      expect.objectContaining({ key: '90_plus', amount: 300, documentCount: 1 })
    ]));
    expect(aging?.reconciliation).toEqual({ documentTotal: 2400, settledTotal: 800, openTotal: 1600, difference: 0, balanced: true });
    expect(aging?.topCounterparties[0]).toMatchObject({ counterparty: 'Atlas AŞ', openAmount: 1300, overdueAmount: 800, documentCount: 2 });
  });

  it('İngilizce tedarikçi alanlarında açık tutarı fatura eksi ödenen olarak türetir', () => {
    const csv = [
      'Vendor Name,Bill No,Bill Date,Due Date,Original Amount,Paid Amount,Currency',
      'North Supply,B-1,2026-05-01,2026-05-15,1200,200,USD',
      'East Supply,B-2,2026-05-10,2026-06-01,800,300,USD'
    ].join('\n');

    const aging = analyzeFinancialDataset(csv).openItemAging;
    expect(aging).toMatchObject({
      direction: 'payable', asOfDate: '2026-06-01', asOfSource: 'latest_available_date',
      totalOpen: 1500, overdueOpen: 1000, notDueOpen: 500
    });
    expect(aging?.warnings.join(' ')).toContain('YASLANDIRMA_KESIM_TARIHI_YOK');
  });

  it('karışık para birimlerini yaşlandırma toplamında birleştirmez', () => {
    const csv = [
      'Customer,Invoice No,Due Date,As Of Date,Outstanding Amount,Currency',
      'A,I-1,2026-01-01,2026-02-01,1000,TRY',
      'B,I-2,2026-01-01,2026-02-01,1000,USD'
    ].join('\n');

    const aging = analyzeFinancialDataset(csv).openItemAging;
    expect(aging?.totalOpen).toBeNull();
    expect(aging?.buckets).toEqual([]);
    expect(aging?.warnings.join(' ')).toContain('YASLANDIRMA_KARISIK_PARA_BIRIMI');
  });

  it('pazaryeri kesintilerini sipariş satırlarında çift saymadan hakediş ve katkı kârını hesaplar', () => {
    const csv = [
      'Order ID,Product,Quantity,Net Item Sales,Line Cost,Tax,Shipping,Commission Amount,Payment Fee,Shipping Cost,Advertising Cost,Service Fee,Other Deductions,Settlement Amount,Currency',
      'O-1,Kalem,1,100,60,20,15,10,5,7,3,2,1,247,TRY',
      'O-1,Defter,1,140,100,20,15,10,5,7,3,2,1,247,TRY'
    ].join('\n');

    const result = analyzeSalesDataset(csv);
    expect(result.sourceColumns.revenue).toBe('Net Item Sales');
    expect(result.marketplaceSettlement).toMatchObject({
      commission: 10, paymentFee: 5, shippingCost: 7, advertisingCost: 3,
      serviceFee: 2, otherDeductions: 1, totalVariableCosts: 28,
      expectedSettlement: 247, actualSettlement: 247, settlementDifference: 0,
      contributionProfit: 52, contributionMarginPct: 21.7
    });
  });

  it('sipariş ödemesi ve başarılı refund arasındaki farkı ayrı ayrı bulur', () => {
    const csv = [
      'Order ID,Order Total,Payment ID,Payment Amount,Payment Transaction Status,Return Amount,Refund ID,Refund Payment Amount,Refund Status,Currency',
      'O-2,275,P-1,275,Captured,40,R-1,30,Successful,TRY',
      'O-2,275,P-1,275,Captured,40,R-1,30,Successful,TRY'
    ].join('\n');

    const reconciliation = analyzeSalesDataset(csv).paymentReconciliation;
    expect(reconciliation).toMatchObject({
      expectedOrderTotal: 275, capturedPayments: 275, declaredReturns: 40,
      successfulRefunds: 30, orderPaymentDifference: 0, returnRefundDifference: -10,
      matched: false
    });
  });

  it('ürün/varyant ve kanal katkı kârını yalnızca satır seviyesinde izlenebilir maliyetlerle üretir', () => {
    const csv = [
      'Order ID,Product,Variant,Channel,Quantity,Net Item Sales,Line Cost,Line Item Commission,Line Item Shipping Cost,Return Amount,Return Reason,Return Quantity,Currency',
      'O-1,Tişört,M,Web,1,100,60,10,5,10,Beden uymadı,1,TRY',
      'O-2,Tişört,L,Marketplace,2,200,100,20,10,,,,TRY'
    ].join('\n');

    const profitability = analyzeSalesDataset(csv).profitability;
    expect(profitability?.allocationCoveragePct).toBe(100);
    expect(profitability?.byProduct).toEqual(expect.arrayContaining([
      expect.objectContaining({ product: 'Tişört · M', netSales: 100, cogs: 60, variableCosts: 15, contributionProfit: 25 }),
      expect.objectContaining({ product: 'Tişört · L', units: 2, netSales: 200, cogs: 100, variableCosts: 30, contributionProfit: 70 })
    ]));
    expect(profitability?.byChannel).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: 'Web', contributionProfit: 25 }),
      expect.objectContaining({ channel: 'Marketplace', contributionProfit: 70 })
    ]));
    expect(profitability?.byReturnReason).toEqual([
      { reason: 'Beden uymadı', returnAmount: 10, returnedUnits: 1, lineCount: 1 }
    ]);
  });

  it('sipariş düzeyi pazaryeri kesintisini ürünlere keyfî dağıtmaz, kanala bir kez yazar', () => {
    const csv = [
      'Order ID,Product,Channel,Quantity,Net Item Sales,Line Cost,Commission Amount,Currency',
      'O-9,A,Pazaryeri,1,100,50,12,TRY',
      'O-9,B,Pazaryeri,1,80,40,12,TRY'
    ].join('\n');

    const profitability = analyzeSalesDataset(csv).profitability;
    expect(profitability?.byProduct).toEqual([]);
    expect(profitability?.byChannel[0]).toMatchObject({ channel: 'Pazaryeri', netSales: 180, cogs: 90, variableCosts: 12, contributionProfit: 78 });
    expect(profitability?.warnings.join(' ')).toContain('SIPARIS_MALIYETI_URUNE_DAGITILMADI');
  });
});
