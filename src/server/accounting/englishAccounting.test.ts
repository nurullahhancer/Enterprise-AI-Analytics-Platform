import { describe, expect, it } from 'vitest';
import { buildDatasetProfile } from '../intelligence/profiler';
import { classifyDataset } from '../intelligence/classifier';
import { analyzeFinancialDataset } from '../intelligence/engines/financial';
import { applyMapping, autoDetectMapping } from './mapping';

function classificationOf(csv: string) {
  return classifyDataset(buildDatasetProfile(csv, 'english-accounting.csv'));
}

describe('English accounting vocabulary — classification', () => {
  const cases: Array<{ name: string; csv: string }> = [
    {
      name: 'QuickBooks customer invoices',
      csv: [
        'Invoice Number,Invoice Date,Customer Name,Subtotal,Sales Tax Amount,Invoice Total,Balance Due,Currency Code',
        'INV-1001,2026-01-05,Acme Ltd,1000,200,1200,1200,USD',
        'INV-1002,2026-01-08,Northwind Ltd,500,100,600,0,USD',
        'INV-1003,2026-01-12,Globex Ltd,750,150,900,300,USD'
      ].join('\n')
    },
    {
      name: 'Xero accounts payable bills',
      csv: [
        'Bill Number,Bill Date,Supplier Name,Due Date,Net Amount,VAT Amount,Gross Amount,Payment Status',
        'BILL-1,2026-02-01,Paper Supply Ltd,2026-03-01,400,80,480,Awaiting Payment',
        'BILL-2,2026-02-03,Cloud Host Inc,2026-03-03,250,50,300,Paid',
        'BILL-3,2026-02-07,City Logistics,2026-03-07,600,120,720,Part Paid'
      ].join('\n')
    },
    {
      name: 'general ledger journal entries',
      csv: [
        'Posting Date,Journal Entry,GL Account,Account Name,Debit Amount,Credit Amount,Running Balance,Currency Code',
        '2026-01-01,JE-1001,1000,Cash,1200,0,1200,USD',
        '2026-01-01,JE-1001,4000,Sales Revenue,0,1000,1000,USD',
        '2026-01-01,JE-1001,2100,Sales Tax Payable,0,200,200,USD'
      ].join('\n')
    },
    {
      name: 'trial balance',
      csv: [
        'Account Number,Account Name,Opening Balance,Debit,Credit,Closing Balance,Fiscal Period',
        '1000,Cash,5000,2000,1000,6000,2026-01',
        '1200,Accounts Receivable,3000,1500,800,3700,2026-01',
        '2000,Accounts Payable,-2500,600,1200,-3100,2026-01'
      ].join('\n')
    },
    {
      name: 'bank statement',
      csv: [
        'Transaction Date,Bank Account,Reference,Description,Debit,Credit,Running Balance',
        '2026-03-01,Main USD,TRX-1,Customer receipt,0,2500,12500',
        '2026-03-02,Main USD,TRX-2,Vendor payment,800,0,11700',
        '2026-03-03,Main USD,TRX-3,Bank fee,20,0,11680'
      ].join('\n')
    },
    {
      name: 'profit and loss statement',
      csv: [
        'Accounting Date,Sales Revenue,Cost of Goods Sold,Operating Expenses,Tax Expense,Net Income',
        '2026-01-31,12000,7000,2000,500,2500',
        '2026-02-28,15000,8500,2500,700,3300',
        '2026-03-31,11000,6200,1900,400,2500'
      ].join('\n')
    },
    {
      name: 'accounts receivable aging',
      csv: [
        'Customer Name,Invoice Number,Invoice Date,Due Date,Current,1-30 Days,31-60 Days,61-90 Days,Outstanding Balance',
        'Acme Ltd,INV-1,2026-02-01,2026-03-01,1000,0,0,0,1000',
        'Globex Ltd,INV-2,2026-01-15,2026-02-15,0,800,0,0,800',
        'Northwind Ltd,INV-3,2025-12-01,2026-01-01,0,0,500,0,500'
      ].join('\n')
    },
    {
      name: 'GST sales invoices',
      csv: [
        'Document Type,Invoice ID,Issue Date,Client Name,Taxable Value,GST Rate,GST Amount,Amount Including Tax',
        'Sales Invoice,SI-1,2026-04-01,Client A,1000,18,180,1180',
        'Sales Invoice,SI-2,2026-04-02,Client B,500,18,90,590',
        'Credit Note,CN-1,2026-04-03,Client C,-200,18,-36,-236'
      ].join('\n')
    }
  ];

  for (const scenario of cases) {
    it(`${scenario.name} is recognized as financial`, () => {
      const result = classificationOf(scenario.csv);
      expect(result.primaryType).toBe('financial');
      expect(result.scores.financial).toBeGreaterThanOrEqual(0.45);
    });
  }
});

describe('English accounting vocabulary — automatic canonical mapping', () => {
  it('maps a QuickBooks-style customer invoice without Turkish headers', () => {
    const csv = [
      'Transaction Type,Invoice Number,Invoice Date,Due Date,Customer Name,Tax ID,Subtotal,Sales Tax Amount,Invoice Total,Currency Code,Memo',
      'Customer Invoice,INV-1001,2026-01-05,2026-02-05,Acme Ltd,GB123456789,1000,200,1200,USD,Consulting'
    ].join('\n');
    const mapping = autoDetectMapping(csv.split('\n')[0].split(','));
    const result = applyMapping(csv, mapping);

    expect(result.rowsImported).toBe(1);
    expect(result.documents[0]).toMatchObject({
      documentType: 'sales_invoice',
      documentNo: 'INV-1001',
      documentDate: '2026-01-05',
      dueDate: '2026-02-05',
      counterparty: 'Acme Ltd',
      taxNumber: 'GB123456789',
      netAmount: 1000,
      taxAmount: 200,
      grossAmount: 1200,
      currency: 'USD',
      description: 'Consulting'
    });
  });

  it('maps an English vendor bill as a purchase invoice', () => {
    const csv = [
      'Document Type,Bill Number,Bill Date,Payment Due Date,Vendor Name,VAT Registration Number,Net Amount,VAT Amount,Bill Total,Transaction Currency,Reference',
      'Vendor Bill,BILL-42,2026-02-01,2026-03-01,Supply Co,GB987654321,400,80,480,GBP,Office supplies'
    ].join('\n');
    const mapping = autoDetectMapping(csv.split('\n')[0].split(','));
    const result = applyMapping(csv, mapping);

    expect(result.rowsImported).toBe(1);
    expect(result.documents[0]).toMatchObject({
      documentType: 'purchase_invoice',
      documentNo: 'BILL-42',
      counterparty: 'Supply Co',
      netAmount: 400,
      taxAmount: 80,
      grossAmount: 480,
      currency: 'GBP'
    });
  });
});

describe('English accounting vocabulary — exact financial metrics', () => {
  it('uses Subtotal as net revenue and Sales Tax Amount as tax', () => {
    const csv = [
      'Invoice Date,Invoice Number,Customer Name,Subtotal,Sales Tax Amount,Invoice Total,Currency Code',
      '2026-01-05,INV-1,Acme Ltd,1000,200,1200,USD',
      '2026-01-08,INV-2,Globex Ltd,500,100,600,USD'
    ].join('\n');
    const result = analyzeFinancialDataset(csv);

    expect(result.totalRevenue).toBe(1500);
    expect(result.totalTaxKdv).toBe(300);
    expect(result.revenueBasis).toBe('net_of_tax');
    expect(result.sourceColumns).toMatchObject({
      revenue: 'Subtotal',
      tax: 'Sales Tax Amount',
      date: 'Invoice Date'
    });
  });

  it('calculates English P&L revenue, COGS and gross profit', () => {
    const csv = [
      'Accounting Date,Net Sales,Cost of Goods Sold,Currency Code',
      '2026-01-31,12000,7000,USD',
      '2026-02-28,15000,8500,USD'
    ].join('\n');
    const result = analyzeFinancialDataset(csv);

    expect(result.totalRevenue).toBe(27000);
    expect(result.totalCost).toBe(15500);
    expect(result.grossProfit).toBe(11500);
    expect(result.grossMarginPct).toBe(42.6);
    expect(result.sourceColumns).toMatchObject({
      revenue: 'Net Sales',
      cost: 'Cost of Goods Sold',
      date: 'Accounting Date'
    });
  });

  it('summarizes an English bank transaction export without calling all movement revenue', () => {
    const csv = [
      'Transaction Date,Entry Amount,Flow Direction,Memo',
      '2026-03-01,2500,Received,Customer receipt',
      '2026-03-02,800,Sent,Vendor payment',
      '2026-03-03,200,Transfer,Internal transfer'
    ].join('\n');
    const result = analyzeFinancialDataset(csv);

    expect(result.totalRevenue).toBe(0);
    expect(result.transactionSummary).toMatchObject({
      transactionCount: 3,
      totalProcessedAmount: 3500,
      inflowAmount: 2500,
      outflowAmount: 800,
      netFlow: null,
      directionCoveragePct: 66.7
    });
  });
});

describe('English accounting vocabulary — class boundaries', () => {
  it('does not steal an Amazon order report just because it has sales tax', () => {
    const csv = [
      'amazon-order-id,purchase-date,order-status,sku,item-name,quantity-purchased,item-price,item-tax,shipping-price,sales-tax',
      'A-1,2026-01-01,Shipped,SKU-1,Notebook,2,25,5,3,5',
      'A-2,2026-01-02,Shipped,SKU-2,Pen,5,10,2,3,2',
      'A-3,2026-01-03,Pending,SKU-3,Eraser,3,5,1,3,1'
    ].join('\n');
    expect(classificationOf(csv).primaryType).toBe('sales');
  });

  it('does not classify an English payroll tax export as general accounting', () => {
    const csv = [
      'Employee ID,Employee Name,Department,Gross Salary,Income Tax Withholding,Net Salary,Pay Date',
      'E-1,Alice,Sales,5000,1000,4000,2026-01-31',
      'E-2,Bob,Finance,6000,1200,4800,2026-01-31',
      'E-3,Carol,IT,7000,1400,5600,2026-01-31'
    ].join('\n');
    expect(classificationOf(csv).primaryType).toBe('hr');
  });
});
