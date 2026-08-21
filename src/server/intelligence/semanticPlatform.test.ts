import { describe, expect, it } from 'vitest';
import { buildDatasetProfile } from './profiler';
import { buildSemanticColumnMapping, semanticColumn } from './semanticMapper';
import { CAPABILITY_REGISTRY, detectCapabilities, detectDatasetSubtype } from './capabilityEngine';
import { buildDynamicResultsConfig } from './resultsEngine';
import { SEMANTIC_REGISTRY } from './semanticRegistry';

const map = (csv: string, type: Parameters<typeof buildSemanticColumnMapping>[1]) =>
  buildSemanticColumnMapping(buildDatasetProfile(csv), type);

describe('production semantic understanding platform', () => {
  it('uses a central bilingual extensible registry', () => {
    expect(SEMANTIC_REGISTRY.length).toBeGreaterThanOrEqual(65);
    expect(CAPABILITY_REGISTRY.length).toBeGreaterThanOrEqual(25);
    expect(SEMANTIC_REGISTRY.find((field) => field.id === 'NET_REVENUE')?.aliases).toContain('net revenue');
    expect(SEMANTIC_REGISTRY.find((field) => field.id === 'NET_REVENUE')?.aliases).toContain('ciro');
  });

  it('maps amount by accounting invoice context', () => {
    const mapping = map([
      'invoice_no,customer,due_date,amount,remaining',
      'F-1,Acme,2026-09-01,1000,400',
      'F-2,Beta,2026-09-15,750,0',
      'F-3,Gama,2026-10-01,900,900'
    ].join('\n'), 'financial');
    expect(mapping.fields.find((field) => field.semanticType === 'INVOICE_TOTAL')).toMatchObject({ column: 'amount', status: 'mapped', decisionStatus: 'ACCEPTED' });
    expect(mapping.fields.find((field) => field.semanticType === 'OUTSTANDING_AMOUNT')).toMatchObject({ column: 'remaining', status: 'mapped' });
    expect(detectDatasetSubtype(mapping)).toBe('ACCOUNTS_RECEIVABLE');
  });

  it('maps the same amount header to revenue in order context', () => {
    const mapping = map([
      'order_id,product,quantity,amount,order_date',
      'S-1,Kalem,2,100,2026-01-01',
      'S-2,Defter,1,80,2026-01-02',
      'S-3,Silgi,4,120,2026-01-03'
    ].join('\n'), 'sales');
    expect(mapping.fields.find((field) => field.semanticType === 'NET_REVENUE' && field.column === 'amount')).toMatchObject({ status: 'mapped', decisionStatus: 'ACCEPTED' });
  });

  it('lets datatype/profile veto a financial synonym', () => {
    const mapping = map('cost,order_id\nIstanbul,A-1\nAnkara,A-2\nIzmir,A-3', 'sales');
    const cost = mapping.fields.find((field) => field.semanticType === 'PRODUCT_COST');
    expect(cost?.status).not.toBe('mapped');
    expect(cost?.candidates[0]?.evidence.join(' ')).toContain('VETO:');
  });

  it('does not force an ambiguous generic amount into a financial metric', () => {
    const mapping = map('kod,isim,tutar,tarih,durum\n1,A,100,2026-01-01,Aktif\n2,B,200,2026-01-02,Kapali', 'financial');
    const highRiskAccepted = mapping.fields.filter((field) => field.criticality === 'HIGH' && field.status === 'mapped');
    expect(highRiskAccepted).toHaveLength(0);
  });

  it('distinguishes receivable from ledger credit using context', () => {
    const receivable = map('musteri,vade,alacak,kalan\nA,2026-09-01,1000,500\nB,2026-10-01,750,0', 'financial');
    expect(receivable.fields.find((field) => field.semanticType === 'RECEIVABLE_AMOUNT')).toMatchObject({ column: 'alacak', status: 'mapped' });
    expect(receivable.fields.find((field) => field.semanticType === 'CREDIT_AMOUNT')?.status).not.toBe('mapped');

    const ledger = map('tarih,hesap_kodu,borc,alacak\n2026-01-01,100,100,0\n2026-01-02,120,0,100', 'financial');
    expect(ledger.fields.find((field) => field.semanticType === 'CREDIT_AMOUNT')).toMatchObject({ column: 'alacak', status: 'mapped' });
  });

  it('detects capabilities and prevents unsupported profitability', () => {
    const mapping = map([
      'Sipariş No,Ürün Kodu,Ürün,Adet,Satış Tutarı,Sipariş Tarihi,Müşteri',
      'S-1,SKU-1,Kalem,2,100,2026-01-01,C-1',
      'S-2,SKU-2,Defter,1,80,2026-01-02,C-2'
    ].join('\n'), 'sales');
    const capabilities = detectCapabilities(mapping);
    expect(capabilities.find((item) => item.id === 'SALES_TREND')?.status).toBe('AVAILABLE');
    expect(capabilities.find((item) => item.id === 'PRODUCT_RANKING')?.status).toBe('AVAILABLE');
    expect(capabilities.find((item) => item.id === 'TRUE_PROFITABILITY')).toMatchObject({ status: 'UNAVAILABLE', missingRequiredFields: ['PRODUCT_COST'] });
  });

  it('marks profitability partial when indirect costs are missing', () => {
    const mapping = map('order_id,order_date,net_sales,total_cost\nA,2026-01-01,100,60\nB,2026-01-02,200,120', 'sales');
    const capability = detectCapabilities(mapping).find((item) => item.id === 'TRUE_PROFITABILITY');
    expect(capability?.status).toBe('PARTIAL');
    expect(capability?.optionalMissingFields).toContain('SHIPPING_COST');
    expect(capability?.reason).not.toContain('net kâr');
  });

  it('builds domain-specific deterministic result configs', () => {
    const sales = map('order_id,order_date,product,net_sales\nA,2026-01-01,Kalem,100\nB,2026-01-02,Defter,80', 'sales');
    const salesConfig = buildDynamicResultsConfig(sales, detectCapabilities(sales));
    expect(salesConfig.widgets.map((widget) => widget.id)).toEqual(expect.arrayContaining(['net_revenue_kpi', 'sales_trend', 'top_products']));
    expect(salesConfig.widgets.map((widget) => widget.id)).not.toContain('receivable_aging');

    const accounting = map('invoice_no,customer,due_date,amount,remaining\nF1,A,2026-09-01,100,20\nF2,B,2026-10-01,200,0', 'financial');
    const accountingConfig = buildDynamicResultsConfig(accounting, detectCapabilities(accounting));
    expect(accountingConfig.widgets.map((widget) => widget.id)).toContain('receivable_aging');
    expect(accountingConfig.widgets.map((widget) => widget.id)).not.toContain('top_products');
  });

  it('keeps generic tables exploratory without business KPIs', () => {
    const mapping = map('x,y,z\n1,2,3\n2,4,8\n3,6,12', 'generic_tabular');
    const config = buildDynamicResultsConfig(mapping, detectCapabilities(mapping));
    expect(config.widgets.map((widget) => widget.id)).toEqual(expect.arrayContaining(['generic_profile', 'generic_quality']));
    expect(config.widgets.some((widget) => /revenue|profit|receivable/i.test(`${widget.id} ${widget.metric ?? ''}`))).toBe(false);
  });

  it('exposes the established compatibility key to legacy engines', () => {
    const mapping = map('siparis_no,tarih,ciro\nA,2026-01-01,100\nB,2026-01-02,200', 'sales');
    expect(semanticColumn(mapping, 'line_total')).toBe('ciro');
  });
});
