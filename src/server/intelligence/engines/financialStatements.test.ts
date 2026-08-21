import { describe, expect, it } from 'vitest';
import { analyzeFinancialDataset } from './financial';

const csv = (...rows: string[]) => rows.join('\n');

describe('finansal tablo türüne özel analiz', () => {
  it('Türkçe mizanı satış verisi yapmadan özetler ve denkliği ölçer', () => {
    const result = analyzeFinancialDataset(csv(
      'Hesap Kodu,Hesap Adı,Açılış Borç,Açılış Alacak,Dönem Borç,Dönem Alacak,Kapanış Bakiye',
      '100,Kasa,10000,0,5000,2000,13000',
      '120,Alıcılar,8000,0,6000,1000,13000',
      '320,Satıcılar,0,6000,0,6000,-12000'
    ));

    expect(result.statementSummary).toMatchObject({ kind: 'trial_balance', label: 'Mizan Özeti', rowsAnalyzed: 3 });
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      accountCount: 3,
      openingDebit: 18000,
      openingCredit: 6000,
      periodDebit: 11000,
      periodCredit: 9000,
      closingBalance: 14000
    });
    expect(result.statementSummary!.balanceCheck).toEqual({
      leftLabel: 'Dönem Borç', rightLabel: 'Dönem Alacak', difference: 2000, balanced: false
    });
    expect(result.warnings.join(' ')).toContain('FINANSAL_TABLO_TANINDI');
    expect(result.warnings.join(' ')).not.toContain('CIRO_KOLONU_YOK');
  });

  it('İngilizce bilançoda son dönemi ve bilanço denkliğini kullanır', () => {
    const result = analyzeFinancialDataset(csv(
      'Reporting Period,Current Assets,Non Current Assets,Current Liabilities,Non Current Liabilities,Equity,Currency Code',
      '2025,40000,60000,25000,35000,40000,USD',
      '2026,50000,70000,30000,40000,50000,USD'
    ));

    expect(result.statementSummary).toMatchObject({ kind: 'balance_sheet', period: '2026' });
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      totalAssets: 120000,
      totalLiabilities: 70000,
      equity: 50000
    });
    expect(result.statementSummary!.balanceCheck?.balanced).toBe(true);
    expect(result.reportingCurrency).toBe('USD');
  });

  it('gelir tablosunda faaliyet giderini yok saymaz', () => {
    const result = analyzeFinancialDataset(csv(
      'Dönem,Net Satışlar,Satışların Maliyeti,Faaliyet Giderleri,Para Birimi',
      '2026-01,100000,60000,15000,TRY',
      '2026-02,120000,70000,20000,TRY'
    ));

    expect(result.statementSummary?.kind).toBe('income_statement');
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      netSales: 220000,
      costOfSales: 130000,
      operatingExpenses: 35000,
      netProfit: 55000
    });
  });

  it('genel defterde borç/alacağı nakit yönü saymadan denkliği bulur', () => {
    const result = analyzeFinancialDataset(csv(
      'PostingDate,GLAccount,EntryAmount,DebitCredit',
      '2026-01-05,1000,1200,Debit',
      '2026-01-05,4000,1200,Credit',
      '2026-01-06,7700,500,Debit'
    ));

    expect(result.statementSummary?.kind).toBe('general_ledger');
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      entryCount: 3,
      accountCount: 3,
      totalDebit: 1700,
      totalCredit: 1200,
      difference: 500
    });
    expect(result.statementSummary!.balanceCheck?.balanced).toBe(false);
    expect(result.transactionSummary?.directionCoveragePct).toBe(0);
  });

  it('cari hesap ekstresinde toplam borç, alacak ve son bakiyeyi verir', () => {
    const result = analyzeFinancialDataset(csv(
      'Account Code,Customer Name,Debit,Credit,Closing Balance,Currency',
      'C-1,Acme,5000,1000,4000,EUR',
      'C-2,Globex,2000,2500,-500,EUR'
    ));

    expect(result.statementSummary?.kind).toBe('account_statement');
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      totalDebit: 7000,
      totalCredit: 3500,
      closingBalance: -500
    });
  });

  it('sabit kıymet listesinden net defter değerini üretir', () => {
    const result = analyzeFinancialDataset(csv(
      'Asset ID,Asset Name,Acquisition Cost,Accumulated Depreciation,Currency',
      'A-1,Machine,100000,30000,TRY',
      'A-2,Vehicle,50000,20000,TRY'
    ));

    expect(result.statementSummary?.kind).toBe('fixed_assets');
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      assetCount: 2,
      acquisitionCost: 150000,
      accumulatedDepreciation: 50000,
      netBookValue: 100000
    });
  });

  it('nakit akış tablosunu gelir tablosuyla karıştırmaz', () => {
    const result = analyzeFinancialDataset(csv(
      'Period,Operating Cash Flow,Investing Cash Flow,Financing Cash Flow,Ending Cash,Currency',
      '2026-Q1,50000,-20000,10000,40000,USD',
      '2026-Q2,60000,-30000,-5000,65000,USD'
    ));

    expect(result.statementSummary?.kind).toBe('cash_flow_statement');
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      operatingCashFlow: 110000,
      investingCashFlow: -50000,
      financingCashFlow: 5000,
      endingCash: 65000
    });
  });

  it('KDV raporunda ödenecek/devreden farkı hesaplar', () => {
    const result = analyzeFinancialDataset(csv(
      'Dönem,Vergi Matrahı,Hesaplanan KDV,İndirilecek KDV,Para Birimi',
      '2026-01,100000,20000,12000,TRY',
      '2026-02,150000,30000,18000,TRY'
    ));

    expect(result.statementSummary?.kind).toBe('tax_report');
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      taxableBase: 250000,
      outputTax: 50000,
      inputTax: 30000,
      taxPayable: 20000
    });
  });

  it('farklı para birimlerini finansal tabloda sessizce toplamaz', () => {
    const result = analyzeFinancialDataset(csv(
      'Asset ID,Acquisition Cost,Accumulated Depreciation,Currency',
      'A-1,1000,100,TRY',
      'A-2,1000,100,USD'
    ));

    expect(result.statementSummary?.kind).toBe('fixed_assets');
    expect(result.statementSummary!.metrics.find((item) => item.key === 'acquisitionCost')?.value).toBeNull();
    expect(result.reportingCurrency).toBeNull();
    expect(result.warnings.join(' ')).toContain('KARISIK_PARA_BIRIMI');
  });

  it('dikey Kalem/Tutar bilançosunu tek tutar kolonu nedeniyle ciro saymaz', () => {
    const result = analyzeFinancialDataset(csv(
      'Kalem,Tutar,Para Birimi',
      'Dönen Varlıklar,50000,TRY',
      'Duran Varlıklar,70000,TRY',
      'Toplam Varlıklar,120000,TRY',
      'Toplam Yükümlülükler,70000,TRY',
      'Özkaynaklar,50000,TRY',
      'Pasif Toplamı,120000,TRY'
    ));

    expect(result.statementSummary?.kind).toBe('balance_sheet');
    expect(result.statementSummary?.balanceCheck?.balanced).toBe(true);
    expect(Object.fromEntries(result.statementSummary!.metrics.map((item) => [item.key, item.value]))).toMatchObject({
      totalAssets: 120000,
      totalLiabilities: 70000,
      equity: 50000,
      liabilitiesAndEquity: 120000
    });
  });
});
