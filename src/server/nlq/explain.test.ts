import { describe, expect, it } from 'vitest';
import { explainQueryPlan } from './explain';
import { ColumnCatalogEntry, QueryPlan, validateQueryPlan } from './planSchema';

const CATALOG: ColumnCatalogEntry[] = [
  { name: 'bolge', type: 'categorical' },
  { name: 'urun', type: 'categorical' },
  { name: 'ciro', type: 'currency' },
  { name: 'adet', type: 'numeric' },
  { name: 'tarih', type: 'datetime' }
];

function plan(input: Record<string, unknown>): QueryPlan {
  const result = validateQueryPlan(input, CATALOG);
  if (!result.ok || !result.plan) throw new Error(`Plan gecersiz: ${result.errors.join('; ')}`);
  return result.plan;
}

describe('explainQueryPlan', () => {
  it('duz secimi kolon listesi olarak anlatir', () => {
    const text = explainQueryPlan(plan({ select: [{ column: 'bolge' }, { column: 'ciro' }] }));
    expect(text).toContain('"bolge"');
    expect(text).toContain('"ciro"');
    expect(text).toContain('listeledim');
  });

  it('gruplama ve toplamayi anlatir', () => {
    const text = explainQueryPlan(plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam_ciro' }]
    }));
    expect(text).toContain('grupladım');
    expect(text).toContain('toplamını');
    expect(text).toContain('toplam_ciro');
  });

  it('count(*) icin kayit sayisi ifadesi kullanir', () => {
    const text = explainQueryPlan(plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'count', as: 'kayit' }]
    }));
    expect(text).toContain('kayıt sayısını');
    expect(text).not.toContain('"*"');
  });

  it('filtreleri anlasilir bicimde ozetler', () => {
    const text = explainQueryPlan(plan({
      select: [{ column: 'urun' }],
      filters: [
        { column: 'bolge', op: 'eq', value: 'Ege' },
        { column: 'ciro', op: 'gt', value: 500 }
      ]
    }));
    expect(text).toContain('eşittir Ege');
    expect(text).toContain('büyüktür 500');
  });

  it('between araligini iki uc deger ile anlatir', () => {
    const text = explainQueryPlan(plan({
      select: [{ column: 'urun' }],
      filters: [{ column: 'ciro', op: 'between', value: [100, 900] }]
    }));
    expect(text).toContain('100 ile 900 arasındadır');
  });

  it('uzun in listesini kisaltir', () => {
    const text = explainQueryPlan(plan({
      select: [{ column: 'urun' }],
      filters: [{ column: 'bolge', op: 'in', value: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }]
    }));
    expect(text).toContain('değer daha');
  });

  it('zaman dilimini gruplama ifadesine yansitir', () => {
    const text = explainQueryPlan(plan({
      groupBy: ['tarih'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }],
      timeGrain: 'month',
      timeColumn: 'tarih'
    }));
    expect(text).toContain('aya göre');
  });

  it('having ve siralamayi anlatir', () => {
    const text = explainQueryPlan(plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }],
      having: [{ column: 'toplam', op: 'gt', value: 1000 }],
      orderBy: [{ column: 'toplam', direction: 'desc' }]
    }));
    expect(text).toContain('Gruplardan yalnızca');
    expect(text).toContain('azalan');
  });

  it('limit bilgisini her zaman ekler', () => {
    const text = explainQueryPlan(plan({ select: [{ column: 'bolge' }], limit: 25 }));
    expect(text).toContain('En fazla 25 satır');
  });

  it('isNull operatorunu degersiz anlatir', () => {
    const text = explainQueryPlan(plan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'ciro', op: 'isNull' }]
    }));
    expect(text).toContain('"ciro" boştur');
  });
});
