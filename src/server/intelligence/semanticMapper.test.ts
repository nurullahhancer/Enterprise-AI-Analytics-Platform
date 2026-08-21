import { describe, expect, it, vi } from 'vitest';
import type { AiResponse } from '../ai/provider';
import { buildDatasetProfile } from './profiler';
import { buildSemanticColumnMapping, semanticColumn } from './semanticMapper';
import { applySemanticExpertDecisions, resolveSemanticMappingWithAi } from './aiSemanticResolver';
import { analyzeSalesDataset } from './engines/sales';

const response = (text: string): AiResponse => ({
  text,
  provider: 'gemini',
  model: 'test-model',
  usage: { inputTokens: 10, outputTokens: 5, costMicroUsd: 1, estimated: true }
});

describe('semantic column mapping', () => {
  it('Turkce ve Ingilizce satis kolonlarini kanonik alanlara esler', () => {
    const csv = [
      'Sipariş No,Order Date,Ürün Adı,Adet,Net Sales,Currency',
      'A-1,2026-01-01,Kalem,2,100,TRY',
      'A-2,2026-01-02,Defter,1,80,TRY',
      'A-3,2026-01-03,Kalem,3,150,TRY'
    ].join('\n');
    const mapping = buildSemanticColumnMapping(buildDatasetProfile(csv), 'sales');

    expect(semanticColumn(mapping, 'order_id')).toBe('Sipariş No');
    expect(semanticColumn(mapping, 'order_date')).toBe('Order Date');
    expect(semanticColumn(mapping, 'quantity')).toBe('Adet');
    expect(semanticColumn(mapping, 'net_sales')).toBe('Net Sales');
    expect(mapping.assignments.product).toBe('Ürün Adı');
  });

  it('birbirine yakin iki adayi belirsiz birakir', () => {
    const csv = [
      'order_id,date,line_total,total_amount',
      'A-1,2026-01-01,100,90',
      'A-2,2026-01-02,120,110',
      'A-3,2026-01-03,80,75'
    ].join('\n');
    const mapping = buildSemanticColumnMapping(buildDatasetProfile(csv), 'sales');
    const lineTotal = mapping.fields.find((field) => field.field === 'line_total');

    expect(lineTotal?.status).toBe('ambiguous');
    expect(lineTotal?.column).toBeNull();
    expect(mapping.requiresExpertReview).toBe(true);
  });

  it('LLM yalnizca belirsiz alan ve izinli aday icinde karar verebilir', async () => {
    const csv = [
      'order_id,date,line_total,total_amount',
      'A-1,2026-01-01,100,90',
      'A-2,2026-01-02,120,110',
      'A-3,2026-01-03,80,75'
    ].join('\n');
    const profile = buildDatasetProfile(csv);
    const mapping = buildSemanticColumnMapping(profile, 'sales');
    const generate = vi.fn(async () => response(JSON.stringify({
      resolutions: [
        { field: 'line_total', column: 'total_amount', reason: 'Satır toplamını açıkça belirtiyor.', confidence: 'high' },
        { field: 'order_id', column: 'line_total', reason: 'Ana kararı değiştirme girişimi.', confidence: 'high' },
        { field: 'line_total', column: 'invented', reason: 'Uydurma kolon.', confidence: 'high' }
      ]
    })));

    const resolved = await resolveSemanticMappingWithAi(profile, mapping, { generate });
    const lineTotal = resolved.mapping.fields.find((field) => field.field === 'line_total');
    expect(lineTotal).toMatchObject({ column: 'total_amount', status: 'mapped', source: 'ai_resolved', confidenceBand: 'medium' });
    expect(resolved.mapping.assignments.order_id).toBe('order_id');
    expect(resolved.decisions).toHaveLength(1);
    expect(analyzeSalesDataset(csv, resolved.mapping).sourceColumns.revenue).toBe('total_amount');
  });

  it('belirsiz finansal kolon eski motor sezgisiyle sessizce kullanilmaz', () => {
    const csv = [
      'order_id,date,line_total,total_amount',
      'A-1,2026-01-01,100,90',
      'A-2,2026-01-02,120,110',
      'A-3,2026-01-03,80,75'
    ].join('\n');
    const mapping = buildSemanticColumnMapping(buildDatasetProfile(csv), 'sales');
    const result = analyzeSalesDataset(csv, mapping);
    expect(mapping.fields.find((field) => field.field === 'line_total')?.status).toBe('ambiguous');
    expect(result.totalSales).toBeNull();
    expect(result.sourceColumns.revenue).toBeNull();
  });

  it('belirsizlik yoksa LLM cagrilmaz', async () => {
    const profile = buildDatasetProfile('review_text,rating\nHarika,5\nKotu,1\nNormal,3');
    const mapping = buildSemanticColumnMapping(profile, 'customer_feedback');
    const generate = vi.fn(async () => response('{}'));
    await expect(resolveSemanticMappingWithAi(profile, { ...mapping, requiresExpertReview: false, expertEligibleFields: [] }, { generate }))
      .rejects.toMatchObject({ code: 'NOT_AMBIGUOUS' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('birden fazla belirsiz alani tek batch LLM isteginde gonderir', async () => {
    const profile = buildDatasetProfile('order_id,order_date,total_amount,line_total\nA,2026-01-01,100,90\nB,2026-01-02,120,110');
    const mapping = buildSemanticColumnMapping(profile, 'sales');
    expect(mapping.expertEligibleFields.length).toBeGreaterThan(1);
    const generate = vi.fn(async (prompt: string) => {
      expect(prompt).toContain('AMBIGUOUS FIELDS');
      expect(prompt).not.toContain('A,2026-01-01,100,90');
      return response('{"resolutions":[]}');
    });
    await resolveSemanticMappingWithAi(profile, mapping, { generate });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('gecersiz LLM JSON cevabini reddeder', async () => {
    const profile = buildDatasetProfile('order_id,date,line_total,total_amount\nA,2026-01-01,100,90\nB,2026-01-02,120,110');
    const mapping = buildSemanticColumnMapping(profile, 'sales');
    await expect(resolveSemanticMappingWithAi(profile, mapping, { generate: async () => response('not-json') }))
      .rejects.toMatchObject({ code: 'RESOLUTION_NOT_JSON' });
  });

  it('uydurulan semantic type ve profil vetosu mappinge uygulanmaz', () => {
    const profile = buildDatasetProfile('cost,order_id\nIstanbul,A-1\nAnkara,A-2\nIzmir,A-3');
    const mapping = buildSemanticColumnMapping(profile, 'sales');
    const cost = mapping.fields.find((field) => field.semanticType === 'PRODUCT_COST')!;
    cost.status = 'ambiguous';
    cost.decisionStatus = 'REVIEW_REQUIRED';
    mapping.requiresExpertReview = true;
    mapping.expertEligibleFields = [cost.field];
    const result = applySemanticExpertDecisions(mapping, [
      { field: 'INVENTED_FIELD', column: 'cost', confidence: 'high' },
      { field: cost.field, column: 'cost', confidence: 'high' }
    ]);
    expect(result.mapping.fields.find((field) => field.field === cost.field)).toMatchObject({ column: null, status: 'ambiguous' });
  });
});
