import { describe, expect, it } from 'vitest';
import { buildDatasetProfile } from '../intelligence/profiler';
import { classifyDataset } from '../intelligence/classifier';
import { analyzeFinancialDataset } from '../intelligence/engines/financial';
import { applyMapping, autoDetectMapping } from './mapping';

function classify(csv: string) {
  return classifyDataset(buildDatasetProfile(csv, 'accounting-coverage.csv'));
}

const rows = (header: string, ...data: string[]) => [header, ...data].join('\n');

describe('Geniş Türkçe muhasebe kapsamı', () => {
  const cases = [
    ['yevmiye defteri', rows(
      'Fiş No,Fiş Tarihi,Yevmiye Madde No,Ana Hesap,Hesap Adı,Borç,Alacak,Açıklama',
      'MHS-1,01.01.2026,YEV-1,100.01,Kasa,12000,0,Açılış kaydı',
      'MHS-1,01.01.2026,YEV-1,500.01,Sermaye,0,12000,Açılış kaydı',
      'MHS-2,02.01.2026,YEV-2,770.01,Genel Yönetim,500,0,Kira gideri'
    )],
    ['ayrıntılı mizan', rows(
      'Hesap Kodu,Hesap Adı,Açılış Borç,Açılış Alacak,Dönem Borç,Dönem Alacak,Birikmiş Bakiye',
      '100,Kasa,10000,0,5000,3000,12000',
      '120,Alıcılar,8000,0,4000,2500,9500',
      '320,Satıcılar,0,6000,2000,3500,-7500'
    )],
    ['cari hesap ekstresi', rows(
      'Cari Kodu,Cari Ünvan,Belge No,İşlem Tarihi,Vade Tarihi,Borç,Alacak,Bakiye',
      'CR-1,ABC Ltd,FTR-1,05.01.2026,05.02.2026,1200,0,1200',
      'CR-1,ABC Ltd,TAH-1,20.01.2026,20.01.2026,0,700,500',
      'CR-2,XYZ AŞ,FTR-2,07.01.2026,07.02.2026,2400,0,2400'
    )],
    ['banka hesap hareketleri', rows(
      'Banka Hesabı,İşlem Tarihi,Dekont No,İşlem Açıklaması,İşlem Tutarı,İşlem Tipi',
      'TR01,2026-01-05,DK-1,Müşteri tahsilatı,2500,Gelen Havale',
      'TR01,2026-01-06,DK-2,Tedarikçi ödemesi,800,Giden EFT',
      'TR01,2026-01-07,DK-3,Hesaplar arası,200,Transfer'
    )],
    ['KDV beyannamesi özeti', rows(
      'Beyanname Dönemi,Vergi Matrahı,Hesaplanan KDV,İndirilecek KDV,Devreden KDV',
      '2026-01,100000,20000,12000,0',
      '2026-02,90000,18000,14000,0',
      '2026-03,70000,14000,16000,2000'
    )],
    ['gelir tablosu', rows(
      'Dönem,Net Satışlar,Satışların Maliyeti,Faaliyet Giderleri,Dönem Net Karı',
      '2026-01,100000,60000,15000,25000',
      '2026-02,120000,70000,18000,32000',
      '2026-03,90000,52000,14000,24000'
    )],
    ['bilanço', rows(
      'Dönem,Dönen Varlıklar,Duran Varlıklar,Kısa Vadeli Yabancı Kaynaklar,Uzun Vadeli Yabancı Kaynaklar,Özkaynaklar',
      '2025-12,200000,300000,120000,80000,300000',
      '2026-01,220000,295000,125000,75000,315000',
      '2026-02,235000,290000,130000,70000,325000'
    )],
    ['gider fişleri', rows(
      'Fiş Türü,Fiş Numarası,Fiş Tarihi,Cari Hesap,Masraf Merkezi,Gider Kategorisi,KDV Matrahı,KDV Tutarı,Ödenecek Tutar',
      'Gider,GF-1,2026-01-05,Ofis AŞ,GENEL,Kira,10000,2000,12000',
      'Gider,GF-2,2026-01-06,Net Ltd,BT,Yazılım,5000,1000,6000',
      'Gider,GF-3,2026-01-07,Lojistik AŞ,SATIS,Nakliye,2500,500,3000'
    )],
    ['sabit kıymet ve amortisman', rows(
      'Sabit Kıymet Kodu,Sabit Kıymet Adı,Aktife Giriş Tarihi,Maliyet Bedeli,Faydalı Ömür,Amortisman Oranı,Birikmiş Amortisman,Net Defter Değeri',
      'SK-1,Bilgisayar,2024-01-01,50000,5,20,20000,30000',
      'SK-2,Araç,2023-06-01,800000,5,20,320000,480000',
      'SK-3,Makine,2022-01-01,1200000,10,10,480000,720000'
    )],
    ['stopaj ve tevkifat raporu', rows(
      'Belge No,Belge Tarihi,Vergi Matrahı,Stopaj Oranı,Stopaj Tutarı,Tevkifat Oranı,Tevkifat Tutarı',
      'SM-1,2026-01-05,10000,20,2000,0,0',
      'SM-2,2026-01-06,15000,20,3000,0,0',
      'TF-1,2026-01-07,20000,0,0,50,2000'
    )],
    ['masraf merkezi dağılımı', rows(
      'Muhasebe Tarihi,Ana Hesap,Masraf Merkezi,Kar Merkezi,Mali Boyut,Gider Tutarı,Para Birimi',
      '2026-01-31,770.01,BT,MERKEZ,Proje-A,15000,TRY',
      '2026-01-31,760.01,SATIS,MERKEZ,Proje-B,22000,TRY',
      '2026-01-31,730.01,URETIM,FABRIKA,Hat-1,35000,TRY'
    )],
    ['e-Defter satırları', rows(
      'Yevmiye Madde Numarası,Deftere Nakil Tarihi,Ana Hesap,Alt Hesap,Borç/Alacak,Fiş Tutarı,Açıklama',
      'YEV-1,2026-01-01,100,100.01,Borç,12000,Açılış',
      'YEV-1,2026-01-01,500,500.01,Alacak,12000,Açılış',
      'YEV-2,2026-01-02,770,770.01,Borç,500,Kira'
    )]
  ] as const;

  it.each(cases)('%s finansal veri olarak tanınır', (_name, csv) => {
    const result = classify(csv);
    expect(result.primaryType).toBe('financial');
    expect(result.scores.financial).toBeGreaterThanOrEqual(0.45);
  });
});

describe('Broad English accounting and ERP coverage', () => {
  const cases = [
    ['SAP journal line items', rows(
      'CompanyCode,FiscalYear,AccountingDocument,PostingDate,GLAccount,CostCenter,AmountInTransactionCurrency,TransactionCurrency,DebitCreditCode',
      '1000,2026,19000001,2026-01-05,100000,ADMIN,12000,EUR,S',
      '1000,2026,19000001,2026-01-05,400000,SALES,12000,EUR,H',
      '1000,2026,19000002,2026-01-06,770000,ADMIN,500,EUR,S'
    )],
    ['Business Central G/L entries', rows(
      'Entry No.,G/L Account No.,G/L Account Name,Posting Date,Document Type,Document No.,Debit Amount,Credit Amount,Source Currency Code,VAT Amount',
      '1,1000,Cash,2026-01-05,Invoice,INV-1,1200,0,USD,0',
      '2,4000,Sales,2026-01-05,Invoice,INV-1,0,1000,USD,0',
      '3,2100,Sales Tax Payable,2026-01-05,Invoice,INV-1,0,200,USD,200'
    )],
    ['Dynamics 365 general journal', rows(
      'Journal Batch Number,Voucher Number,Accounting Date,Main Account,Offset Account,Financial Dimension,Debit Amount,Credit Amount,Currency Code,Description',
      'GEN-1,VCH-1,2026-01-05,1000,4000,DEPT-SALES,1200,0,USD,Customer invoice',
      'GEN-1,VCH-1,2026-01-05,4000,1000,DEPT-SALES,0,1200,USD,Revenue posting',
      'GEN-1,VCH-2,2026-01-06,7700,1000,DEPT-ADMIN,500,0,USD,Rent'
    )],
    ['Oracle GL journals', rows(
      'Ledger Name,Journal Batch,Journal Name,Journal Line,Effective Date,Period Name,Account Code,Entered Debit,Entered Credit,Accounted Debit,Accounted Credit,Currency Code',
      'Primary Ledger,JAN-26,Sales Journal,1,2026-01-05,JAN-26,1000,1200,0,1200,0,USD',
      'Primary Ledger,JAN-26,Sales Journal,2,2026-01-05,JAN-26,4000,0,1200,0,1200,USD',
      'Primary Ledger,JAN-26,Expense Journal,1,2026-01-06,JAN-26,7700,500,0,500,0,USD'
    )],
    ['Xero API invoices', rows(
      'Type,InvoiceNumber,Date,DueDate,ContactName,SubTotal,TotalTax,Total,AmountDue,AmountPaid,CurrencyCode',
      'ACCREC,INV-1,2026-01-05,2026-02-05,Acme Ltd,1000,200,1200,1200,0,USD',
      'ACCREC,INV-2,2026-01-06,2026-02-06,Globex Ltd,500,100,600,0,600,USD',
      'ACCPAY,BILL-1,2026-01-07,2026-02-07,Supply Co,400,80,480,480,0,USD'
    )],
    ['QuickBooks transaction report', rows(
      'TxnDate,TxnType,Num,Name,Account,Split,Memo,Debit,Credit,Balance',
      '2026-01-05,Invoice,INV-1,Acme Ltd,Accounts Receivable,Sales,Consulting,1200,0,1200',
      '2026-01-06,Bill,BILL-1,Supply Co,Accounts Payable,Office Expense,Supplies,0,480,720',
      '2026-01-07,Payment,PAY-1,Acme Ltd,Bank,Accounts Receivable,Receipt,0,1200,-480'
    )],
    ['accounts payable aging', rows(
      'Vendor Account,Supplier Name,Invoice Number,Invoice Date,Due Date,Current Amount,Past Due Amount,Open Amount,Currency Code',
      'V-1,Supply Co,B-1,2026-01-01,2026-02-01,500,0,500,USD',
      'V-2,Cloud Inc,B-2,2025-12-01,2026-01-01,0,800,800,USD',
      'V-3,Logistics Co,B-3,2025-11-01,2025-12-01,0,300,300,USD'
    )],
    ['fixed asset register', rows(
      'Fixed Asset Number,Fixed Asset Name,Acquisition Date,Acquisition Cost,Useful Life,Depreciation Rate,Accumulated Depreciation,Net Book Value',
      'FA-1,Laptop,2024-01-01,5000,5,20,2000,3000',
      'FA-2,Vehicle,2023-06-01,80000,5,20,32000,48000',
      'FA-3,Machine,2022-01-01,120000,10,10,48000,72000'
    )],
    ['cash flow statement', rows(
      'Fiscal Period,Cash Flow Category,Operating Cash Flow,Investing Cash Flow,Financing Cash Flow,Closing Cash Balance',
      '2026-01,Monthly,25000,-10000,5000,120000',
      '2026-02,Monthly,30000,-5000,-10000,135000',
      '2026-03,Monthly,22000,-8000,0,149000'
    )],
    ['balance sheet', rows(
      'Fiscal Period,Current Assets,Noncurrent Assets,Current Liabilities,Noncurrent Liabilities,Shareholders Equity,Retained Earnings',
      '2025-12,200000,300000,120000,80000,300000,50000',
      '2026-01,220000,295000,125000,75000,315000,65000',
      '2026-02,235000,290000,130000,70000,325000,75000'
    )],
    ['withholding and indirect tax', rows(
      'AccountingDocument,PostingDate,VendorName,TaxBase,WithholdingTaxRate,WithholdingTaxAmount,InputTax,OutputTax,TaxCode',
      'DOC-1,2026-01-05,Advisor Ltd,10000,20,2000,0,0,W20',
      'DOC-2,2026-01-06,Supply Ltd,15000,10,1500,3000,0,W10',
      'DOC-3,2026-01-07,Client Ltd,20000,0,0,0,4000,V20'
    )],
    ['cost and profit centers', rows(
      'PostingDate,CompanyCode,MainAccount,CostCenter,ProfitCenter,FinancialDimension,ExpenseAmount,DocumentCurrency',
      '2026-01-31,1000,7700,IT,HQ,Project-A,15000,EUR',
      '2026-01-31,1000,7600,SALES,HQ,Project-B,22000,EUR',
      '2026-01-31,1000,7300,FACTORY,PLANT,Line-1,35000,EUR'
    )]
  ] as const;

  it.each(cases)('%s is recognized as financial', (_name, csv) => {
    const result = classify(csv);
    expect(result.primaryType).toBe('financial');
    expect(result.scores.financial).toBeGreaterThanOrEqual(0.45);
  });
});

describe('İki dilli otomatik muhasebe eşleme', () => {
  it('geniş Türkçe fatura başlıklarını kanonik belgeye çevirir', () => {
    const csv = rows(
      'Fiş Türü,Fiş Numarası,Düzenleme Tarihi,Son Ödeme Tarihi,Cari Ünvan,Vergi Kimlik No,Mal Hizmet Toplam Tutarı,Hesaplanan KDV,Ödenecek Tutar,Döviz Kodu,İşlem Açıklaması',
      'Satış Faturası,SF-1,2026-01-05,2026-02-05,ABC Ltd,1234567890,1000,200,1200,TRY,Danışmanlık'
    );
    const mapping = autoDetectMapping(csv.split('\n')[0].split(','));
    const result = applyMapping(csv, mapping);
    expect(result.rowsImported).toBe(1);
    expect(result.documents[0]).toMatchObject({
      documentType: 'sales_invoice', documentNo: 'SF-1', documentDate: '2026-01-05',
      dueDate: '2026-02-05', counterparty: 'ABC Ltd', taxNumber: '1234567890',
      netAmount: 1000, taxAmount: 200, grossAmount: 1200, currency: 'TRY',
      description: 'Danışmanlık'
    });
  });

  it('Xero CamelCase başlıklarını ve ACCREC/ACCPAY türlerini eşler', () => {
    const csv = rows(
      'Type,InvoiceNumber,Date,DueDate,ContactName,TaxNumber,SubTotal,TotalTax,Total,CurrencyCode,Reference',
      'ACCREC,INV-1,2026-01-05,2026-02-05,Acme Ltd,GB123,1000,200,1200,GBP,Consulting',
      'ACCPAY,BILL-1,2026-01-06,2026-02-06,Supply Co,GB456,400,80,480,GBP,Supplies'
    );
    const mapping = autoDetectMapping(csv.split('\n')[0].split(','));
    const result = applyMapping(csv, mapping);
    expect(result.rowsImported).toBe(2);
    expect(result.documents.map((document) => document.documentType)).toEqual(['sales_invoice', 'purchase_invoice']);
    expect(result.documents[0]).toMatchObject({ netAmount: 1000, taxAmount: 200, grossAmount: 1200 });
    expect(result.documents[1]).toMatchObject({ netAmount: 400, taxAmount: 80, grossAmount: 480 });
  });

  it('SAP/Dynamics teknik başlıklarından tarih, belge, hesap ve boyut önerir', () => {
    const headers = ['AccountingDocument', 'PostingDate', 'MainAccount', 'CostCenter', 'TransactionCurrency', 'AccountEntryText'];
    const mapping = autoDetectMapping(headers);
    expect(mapping).toMatchObject({
      documentNo: { column: 'AccountingDocument' },
      documentDate: { column: 'PostingDate' },
      accountCode: { column: 'MainAccount' },
      category: { column: 'CostCenter' },
      currency: { column: 'TransactionCurrency' },
      description: { column: 'AccountEntryText' }
    });
  });
});

describe('İki dilli finansal metrikler', () => {
  it('Türkçe gelir tablosunda net satış ve satışların maliyetini doğru toplar', () => {
    const csv = rows(
      'Muhasebe Tarihi,Net Satışlar,Satışların Maliyeti,Para Birimi',
      '2026-01-31,100000,60000,TRY',
      '2026-02-28,120000,70000,TRY'
    );
    const result = analyzeFinancialDataset(csv);
    expect(result.totalRevenue).toBe(220000);
    expect(result.totalCost).toBe(130000);
    expect(result.grossProfit).toBe(90000);
    expect(result.grossMarginPct).toBe(40.9);
  });

  it('Xero CamelCase SubTotal ve TotalTax alanlarını doğru okur', () => {
    const csv = rows(
      'InvoiceDate,InvoiceNumber,SubTotal,TotalTax,InvoiceTotal,CurrencyCode',
      '2026-01-05,INV-1,1000,200,1200,USD',
      '2026-01-06,INV-2,500,100,600,USD'
    );
    const result = analyzeFinancialDataset(csv);
    expect(result.totalRevenue).toBe(1500);
    expect(result.totalTaxKdv).toBe(300);
    expect(result.sourceColumns).toMatchObject({ revenue: 'SubTotal', tax: 'TotalTax', date: 'InvoiceDate' });
  });

  it('Türkçe banka hareket yönlerini kanıt kadar hesaplar', () => {
    const csv = rows(
      'Banka Hesabı,İşlem Tarihi,İşlem Tutarı,İşlem Tipi',
      'TR01,2026-01-05,2500,Gelen Havale',
      'TR01,2026-01-06,800,Giden EFT',
      'TR01,2026-01-07,200,Transfer'
    );
    const result = analyzeFinancialDataset(csv);
    expect(result.totalRevenue).toBe(0);
    expect(result.transactionSummary).toMatchObject({
      transactionCount: 3, totalProcessedAmount: 3500, inflowAmount: 2500,
      outflowAmount: 800, netFlow: null, directionCoveragePct: 66.7
    });
  });

  it('genel defterde debit/credit değerlerini nakit girişi/çıkışı diye yorumlamaz', () => {
    const csv = rows(
      'PostingDate,GLAccount,EntryAmount,DebitCredit',
      '2026-01-05,1000,1200,Debit',
      '2026-01-05,4000,1200,Credit',
      '2026-01-06,7700,500,Debit'
    );
    const result = analyzeFinancialDataset(csv);
    expect(result.totalRevenue).toBe(0);
    expect(result.transactionSummary).toMatchObject({
      transactionCount: 3, totalProcessedAmount: 2900,
      inflowAmount: null, outflowAmount: null, netFlow: null, directionCoveragePct: 0
    });
  });
});

describe('Geniş sözlük komşu veri sınıflarını çalmaz', () => {
  const cases = [
    ['Amazon satış ve vergi raporu', 'sales', rows(
      'Order ID,Order Date,Product Name,SKU,Quantity,Unit Price,Sales Tax,Shipping Amount,Customer Name',
      'O-1,2026-01-01,Notebook,SKU-1,2,25,5,3,Alice',
      'O-2,2026-01-02,Pen,SKU-2,5,10,2,3,Bob',
      'O-3,2026-01-03,Eraser,SKU-3,3,5,1,3,Carol'
    )],
    ['İngilizce bordro ve vergi', 'hr', rows(
      'Employee ID,Employee Name,Department,Gross Salary,Income Tax Withholding,Net Salary,Pay Date',
      'E-1,Alice,Sales,5000,1000,4000,2026-01-31',
      'E-2,Bob,Finance,6000,1200,4800,2026-01-31',
      'E-3,Carol,IT,7000,1400,5600,2026-01-31'
    )],
    ['depo varlık etiketli stok', 'inventory', rows(
      'Asset ID,Product Name,Warehouse,Stock On Hand,Reorder Level,Unit Cost',
      'A-1,Laptop,Central,25,10,500',
      'A-2,Monitor,Central,8,12,200',
      'A-3,Keyboard,Branch,40,15,30'
    )],
    ['CRM fırsat raporu', 'sales', rows(
      'Account Name,Opportunity,Expected Revenue,Sales Stage,Close Date,Owner',
      'Acme,Renewal,10000,Proposal,2026-03-01,Alice',
      'Globex,New sale,15000,Negotiation,2026-03-15,Bob',
      'Northwind,Expansion,8000,Qualified,2026-04-01,Carol'
    )],
    ['web analitik hesabı', 'generic_tabular', rows(
      'Account,Page,Sessions,Bounce Rate,Average Duration',
      'Main,/home,1000,45,120',
      'Main,/pricing,500,35,180',
      'Main,/contact,200,25,240'
    )]
  ] as const;

  it.each(cases)('%s beklenen sınıfta kalır', (_name, expected, csv) => {
    expect(classify(csv).primaryType).toBe(expected);
  });
});
