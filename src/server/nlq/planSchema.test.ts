import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColumnCatalogEntry, resolvePlanLimits, validateQueryPlan } from './planSchema';

afterEach(() => vi.unstubAllEnvs());

const CATALOG: ColumnCatalogEntry[] = [
  { name: 'bolge', type: 'categorical' },
  { name: 'urun', type: 'categorical' },
  { name: 'ciro', type: 'currency' },
  { name: 'adet', type: 'numeric' },
  { name: 'tarih', type: 'datetime' },
  { name: 'musteri_id', type: 'id' }
];

describe('validateQueryPlan — temel kabuller', () => {
  it('gecerli basit bir plani kabul eder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam_ciro' }],
      orderBy: [{ column: 'toplam_ciro', direction: 'desc' }],
      limit: 10
    }, CATALOG);

    expect(result.ok).toBe(true);
    expect(result.plan?.aggregate[0]).toEqual({ fn: 'sum', column: 'ciro', as: 'toplam_ciro' });
  });

  it('nesne olmayan girdiyi reddeder', () => {
    expect(validateQueryPlan(null, CATALOG).ok).toBe(false);
    expect(validateQueryPlan('sozluk degil', CATALOG).ok).toBe(false);
    expect(validateQueryPlan(42, CATALOG).ok).toBe(false);
  });

  it('tamamen bos plani reddeder', () => {
    const result = validateQueryPlan({ select: [], groupBy: [], aggregate: [] }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.startsWith('EMPTY_PLAN'))).toBe(true);
  });
});

describe('validateQueryPlan — kolon guvenligi', () => {
  it('bilinmeyen kolonu UNKNOWN_COLUMN ile reddeder', () => {
    const result = validateQueryPlan({ select: [{ column: 'sirket_gizli_alani' }] }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^UNKNOWN_COLUMN/);
  });

  it('SQL benzeri bir sirin select icine kacamaz', () => {
    const result = validateQueryPlan({
      select: [{ column: "bolge; DROP TABLE users; --" }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^UNKNOWN_COLUMN/);
  });

  it('filtrede bilinmeyen kolonu reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'baska_tablo.gizli', op: 'eq', value: 1 }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^UNKNOWN_COLUMN/);
  });
});

describe('validateQueryPlan — tip uyumu', () => {
  it('sayisal olmayan kolonda gt operatorunu reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'gt', value: 5 }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^TYPE_MISMATCH/);
  });

  it('sayisal olmayan kolonda sum uygulanmasini reddeder', () => {
    const result = validateQueryPlan({
      aggregate: [{ fn: 'sum', column: 'urun', as: 'x' }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^TYPE_MISMATCH/);
  });

  it('count icin kolon zorunlu degildir', () => {
    const result = validateQueryPlan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'count', as: 'kayit_sayisi' }]
    }, CATALOG);
    expect(result.ok).toBe(true);
    expect(result.plan?.aggregate[0].column).toBe('*');
  });

  it('timeGrain icin datetime olmayan kolonu reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      timeGrain: 'month',
      timeColumn: 'bolge'
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.startsWith('TYPE_MISMATCH'))).toBe(true);
  });

  it('timeGrain timeColumn olmadan verilirse reddeder', () => {
    const result = validateQueryPlan({ select: [{ column: 'bolge' }], timeGrain: 'month' }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.startsWith('MISSING_TIME_COLUMN'))).toBe(true);
  });

  it('gecerli timeGrain ve timeColumn cifti kabul edilir', () => {
    const result = validateQueryPlan({
      select: [{ column: 'ciro' }], timeGrain: 'month', timeColumn: 'tarih'
    }, CATALOG);
    expect(result.ok).toBe(true);
    expect(result.plan?.timeGrain).toBe('month');
  });
});

describe('validateQueryPlan — boyut sinirlari', () => {
  it('groupBy sinirini asari reddeder', () => {
    const result = validateQueryPlan({
      groupBy: ['bolge', 'urun', 'tarih', 'musteri_id'],
      aggregate: [{ fn: 'count', as: 'n' }]
    }, CATALOG, { ...resolvePlanLimits(), maxGroupBy: 3 });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^TOO_MANY_GROUP_BY/);
  });

  it('limit ust siniri asarsa kirpar ve hata bildirir', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }], limit: 999_999
    }, CATALOG, { ...resolvePlanLimits(), maxRows: 500 });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^LIMIT_TOO_HIGH/);
  });

  it('limit belirtilmezse guvenli varsayilan kullanir', () => {
    const result = validateQueryPlan({ select: [{ column: 'bolge' }] }, CATALOG);
    expect(result.ok).toBe(true);
    expect(result.plan?.limit).toBe(100);
  });

  it('filtre sayisi sinirini asari reddeder', () => {
    const filters = Array.from({ length: 25 }, (_, i) => ({ column: 'ciro', op: 'gt', value: i }));
    const result = validateQueryPlan({ select: [{ column: 'bolge' }], filters }, CATALOG, { ...resolvePlanLimits(), maxFilters: 20 });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^TOO_MANY_FILTERS/);
  });

  it('in listesi cok buyukse reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'in', value: Array.from({ length: 200 }, (_, i) => `b${i}`) }]
    }, CATALOG, { ...resolvePlanLimits(), maxInValues: 100 });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^TOO_MANY_VALUES/);
  });
});

describe('validateQueryPlan — having', () => {
  it('aggregate takma adina referans veren having kabul edilir', () => {
    const result = validateQueryPlan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }],
      having: [{ column: 'toplam', op: 'gt', value: 1000 }]
    }, CATALOG);
    expect(result.ok).toBe(true);
  });

  it('tanimsiz bir takma ada referans veren having reddedilir', () => {
    const result = validateQueryPlan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }],
      having: [{ column: 'olmayan_takma_ad', op: 'gt', value: 1000 }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^INVALID_HAVING_REFERENCE/);
  });
});

describe('validateQueryPlan — operatorler', () => {
  it('between icin tam olarak iki sayisal deger ister', () => {
    const ok = validateQueryPlan({
      select: [{ column: 'ciro' }],
      filters: [{ column: 'ciro', op: 'between', value: [100, 500] }]
    }, CATALOG);
    expect(ok.ok).toBe(true);

    const bad = validateQueryPlan({
      select: [{ column: 'ciro' }],
      filters: [{ column: 'ciro', op: 'between', value: [100] }]
    }, CATALOG);
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toMatch(/^INVALID_RANGE/);
  });

  it('isNull deger gerektirmez', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'isNull' }]
    }, CATALOG);
    expect(result.ok).toBe(true);
  });

  it('taninmayan operatoru reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'DROP', value: 1 }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^INVALID_OPERATOR/);
  });

  it('bos in listesini reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'in', value: [] }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^EMPTY_VALUE_LIST/);
  });
});

describe('validateQueryPlan — orderBy', () => {
  it('secili olmayan bir kolona gore siralamayi reddeder', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      orderBy: [{ column: 'olmayan_kolon', direction: 'asc' }]
    }, CATALOG);
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/^INVALID_ORDER_BY_COLUMN/);
  });

  it('herhangi bir katalog kolonuna gore siralamaya izin verir', () => {
    const result = validateQueryPlan({
      select: [{ column: 'bolge' }],
      orderBy: [{ column: 'ciro', direction: 'desc' }]
    }, CATALOG);
    expect(result.ok).toBe(true);
  });
});

describe('resolvePlanLimits', () => {
  it('ortam degiskeni yoksa guvenli varsayilanlar doner', () => {
    const limits = resolvePlanLimits();
    expect(limits.maxRows).toBe(1_000);
    expect(limits.maxGroupBy).toBe(3);
  });

  it('ortam degiskenini sinirlar icinde uygular', () => {
    vi.stubEnv('MAX_NLQ_ROWS', '50');
    expect(resolvePlanLimits().maxRows).toBe(50);
  });

  it('gecersiz ortam degiskenini yok sayar', () => {
    vi.stubEnv('MAX_NLQ_ROWS', 'not-a-number');
    expect(resolvePlanLimits().maxRows).toBe(1_000);
  });
});
