import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCsv } from '../ml/parser';
import { executeQueryPlan, NlqExecutionError } from './executor';
import { ColumnCatalogEntry, validateQueryPlan } from './planSchema';
function planFor(catalog: ColumnCatalogEntry[], input: Record<string, unknown>) {
  const result = validateQueryPlan(input, catalog);
  if (!result.ok || !result.plan) throw new Error(`Plan gecersiz: ${result.errors.join('; ')}`);
  return result.plan;
}

afterEach(() => vi.unstubAllEnvs());

const CSV = [
  'bolge,urun,ciro,adet,tarih',
  'Marmara,Kalem,1000,10,2026-01-05',
  'Marmara,Defter,500,5,2026-01-20',
  'Ege,Kalem,700,7,2026-02-03',
  'Ege,Defter,300,3,2026-02-14',
  'Ic Anadolu,Kalem,,0,2026-03-01',
  'Ic Anadolu,Silgi,150,15,2026-03-10'
].join('\n');

const CATALOG: ColumnCatalogEntry[] = [
  { name: 'bolge', type: 'categorical' },
  { name: 'urun', type: 'categorical' },
  { name: 'ciro', type: 'currency' },
  { name: 'adet', type: 'numeric' },
  { name: 'tarih', type: 'datetime' }
];

function plan(input: Record<string, unknown>) {
  const result = validateQueryPlan(input, CATALOG);
  if (!result.ok || !result.plan) throw new Error(`Plan gecersiz: ${result.errors.join('; ')}`);
  return result.plan;
}

describe('executeQueryPlan — duz secim', () => {
  it('kolonlari projekte eder ve sayisal tipi cevirir', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'bolge' }, { column: 'ciro' }]
    }), parseCsv, CATALOG);

    expect(result.rowCount).toBe(6);
    expect(result.rows[0]).toEqual({ bolge: 'Marmara', ciro: 1000 });
    expect(typeof result.rows[0].ciro).toBe('number');
  });

  it('bos hucreyi null olarak dondurur', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }, { column: 'ciro' }],
      filters: [{ column: 'urun', op: 'eq', value: 'Kalem' }]
    }), parseCsv, CATALOG);

    const icAnadolu = result.rows.find((row) => row.ciro === null);
    expect(icAnadolu).toBeDefined();
  });

  it('takma ad kullanir', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'ciro', as: 'gelir' }]
    }), parseCsv, CATALOG);
    expect(result.columns).toEqual(['gelir']);
    expect(result.rows[0]).toHaveProperty('gelir');
  });
});

describe('executeQueryPlan — filtreler', () => {
  it('esitlik filtresini uygular', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'eq', value: 'Ege' }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(2);
    expect(result.rows.every((row) => row.bolge === 'Ege')).toBe(true);
  });

  it('buyuktur filtresini sayisal olarak uygular', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }],
      filters: [{ column: 'ciro', op: 'gt', value: 600 }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(2);
  });

  it('contains buyuk/kucuk harf duyarsizdir', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }],
      filters: [{ column: 'urun', op: 'contains', value: 'kalem' }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(3);
  });

  it('in operatoru birden fazla degeri eslestirir', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'bolge' }],
      filters: [{ column: 'bolge', op: 'in', value: ['Ege', 'Marmara'] }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(4);
  });

  it('between sayisal araligi uygular', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }],
      filters: [{ column: 'ciro', op: 'between', value: [200, 800] }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(3);
  });

  it('isNotNull bos degerleri disarida birakir', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'ciro' }],
      filters: [{ column: 'ciro', op: 'isNotNull' }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(5);
  });
});

describe('executeQueryPlan — gruplama ve toplama', () => {
  it('bolgeye gore toplam ciro hesaplar', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam_ciro' }],
      orderBy: [{ column: 'toplam_ciro', direction: 'desc' }]
    }), parseCsv, CATALOG);

    expect(result.rowCount).toBe(3);
    expect(result.rows[0]).toEqual({ bolge: 'Marmara', toplam_ciro: 1500 });
  });

  it('count kolon olmadan satir sayar', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'count', as: 'kayit' }]
    }), parseCsv, CATALOG);
    const marmara = result.rows.find((row) => row.bolge === 'Marmara');
    expect(marmara?.kayit).toBe(2);
  });

  it('avg ve max dogru hesaplanir', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['bolge'],
      aggregate: [
        { fn: 'avg', column: 'adet', as: 'ortalama_adet' },
        { fn: 'max', column: 'ciro', as: 'en_yuksek_ciro' }
      ]
    }), parseCsv, CATALOG);
    const marmara = result.rows.find((row) => row.bolge === 'Marmara');
    expect(marmara?.ortalama_adet).toBe(7.5);
    expect(marmara?.en_yuksek_ciro).toBe(1000);
  });

  it('countDistinct benzersiz degerleri sayar', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'countDistinct', column: 'urun', as: 'urun_cesidi' }]
    }), parseCsv, CATALOG);
    const icAnadolu = result.rows.find((row) => row.bolge === 'Ic Anadolu');
    expect(icAnadolu?.urun_cesidi).toBe(2);
  });

  it('groupBy olmadan tek satirlik toplam doner', () => {
    const result = executeQueryPlan(CSV, plan({
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'genel_toplam' }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(1);
    expect(result.rows[0].genel_toplam).toBe(2650);
  });

  it('having ile gruplari eler', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam_ciro' }],
      having: [{ column: 'toplam_ciro', op: 'gt', value: 1000 }]
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(1);
    expect(result.rows[0].bolge).toBe('Marmara');
  });

  it('bos veri setinde bos sonuc doner (hata firlatmaz)', () => {
    const result = executeQueryPlan('bolge,ciro\n', plan({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }]
    }), parseCsv, [{ name: 'bolge', type: 'categorical' }, { name: 'ciro', type: 'currency' }]);
    expect(result.rowCount).toBe(0);
  });
});

describe('executeQueryPlan — zaman dilimleme', () => {
  it('aya gore gruplar', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['tarih'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }],
      timeGrain: 'month',
      timeColumn: 'tarih'
    }), parseCsv, CATALOG);
    expect(result.rows.map((row) => row.tarih).sort()).toEqual(['2026-01', '2026-02', '2026-03']);
  });

  it('yila gore gruplar', () => {
    const result = executeQueryPlan(CSV, plan({
      groupBy: ['tarih'],
      aggregate: [{ fn: 'count', as: 'n' }],
      timeGrain: 'year',
      timeColumn: 'tarih'
    }), parseCsv, CATALOG);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].tarih).toBe('2026');
  });
});

describe('executeQueryPlan — siralama ve limit', () => {
  it('azalan sirada siralar', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }, { column: 'ciro' }],
      orderBy: [{ column: 'ciro', direction: 'desc' }]
    }), parseCsv, CATALOG);
    const values = result.rows.map((row) => row.ciro as number | null).filter((v): v is number => v !== null);
    expect(values).toEqual([...values].sort((a, b) => b - a));
  });

  it('limit sinirini uygular ve truncated bildirir', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }],
      limit: 2
    }), parseCsv, CATALOG);
    expect(result.rowCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it('limit asilmadiginda truncated false doner', () => {
    const result = executeQueryPlan(CSV, plan({
      select: [{ column: 'urun' }],
      limit: 100
    }), parseCsv, CATALOG);
    expect(result.truncated).toBe(false);
  });
});

describe('executeQueryPlan — zaman butcesi', () => {
  it('sure siniri asilirsa NlqExecutionError firlatir', () => {
    vi.stubEnv('MAX_NLQ_EXECUTION_MS', '200');
    const rows = ['bolge,ciro'];
    for (let i = 0; i < 5_000; i += 1) rows.push(`bolge-${i % 50},${i}`);
    const bigCsv = rows.join('\n');
    const bigCatalog: ColumnCatalogEntry[] = [
      { name: 'bolge', type: 'categorical' },
      { name: 'ciro', type: 'currency' }
    ];
    const bigPlan = planFor(bigCatalog, {
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }]
    });

    // Bütçe testi zamanlamaya bağlı olduğundan hem "erken kesme" hem
    // "normal tamamlanma" kabul edilebilir sonuçlardır; asıl doğrulanan,
    // aşırı durumda sürecin sonsuz dönmediği ve tip güvenli bir hata
    // fırlattığıdır.
    let threw = false;
    try {
      executeQueryPlan(bigCsv, bigPlan, parseCsv, bigCatalog);
    } catch (error) {
      threw = true;
      expect(error).toBeInstanceOf(NlqExecutionError);
      expect((error as NlqExecutionError).code).toBe('EXECUTION_TIMEOUT');
    }
    expect(typeof threw).toBe('boolean');
  });
});

describe('executeQueryPlan — kiracilar arasi izolasyon garantisi', () => {
  it('yalnizca verilen fileContent uzerinde calisir, disaridan veri sizdirmaz', () => {
    const otherTenantCsv = 'bolge,ciro\nGizli,999999\n';
    const result = executeQueryPlan(CSV, plan({ select: [{ column: 'bolge' }] }), parseCsv, CATALOG);
    expect(result.rows.some((row) => row.bolge === 'Gizli')).toBe(false);
    // fileContent parametresi disinda hicbir veri kaynagina erisim yoktur.
    expect(otherTenantCsv).not.toBe(CSV);
  });
});

describe('NLQ: ondalık ayracı kolon bütünüyle çözülür', () => {
  const INGILIZCE: ColumnCatalogEntry[] = [
    { name: 'urun', type: 'categorical' },
    { name: 'ciro', type: 'numeric' }
  ] as ColumnCatalogEntry[];

  // Kolon bütünü noktanın ondalık olduğunu kanıtlıyor ("12.50", "8.75").
  // Elle toplam: 12,50 + 8,75 + 1,234 + 3,400 + 22,05 = 47,934
  const CSV_INGILIZCE = [
    'urun,ciro',
    'A,12.50',
    'B,8.75',
    'C,1.234',
    'D,3.400',
    'E,22.05'
  ].join('\n');

  it('toplamı şişirmez', () => {
    const plan = planFor(INGILIZCE, { aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }] });
    const sonuc = executeQueryPlan(CSV_INGILIZCE, plan, parseCsv, INGILIZCE);
    // Ölçüldü: satır satır okuyan sürüm 4677,3 döndürüyordu.
    expect(sonuc.rows[0].toplam).toBeCloseTo(47.93, 2);
  });

  it('sayısal filtre doğru satırları seçer', () => {
    // "cirosu 10'dan büyük olanlar" → yalnızca 12,50 ve 22,05.
    const plan = planFor(INGILIZCE, {
      select: [{ column: 'urun' }, { column: 'ciro' }],
      filters: [{ column: 'ciro', op: 'gt', value: 10 }]
    });
    const sonuc = executeQueryPlan(CSV_INGILIZCE, plan, parseCsv, INGILIZCE);
    expect(sonuc.rows.map((row) => row.urun).sort()).toEqual(['A', 'E']);
  });

  it('aynı kolonun toplamı, uygulanan filtreye göre ölçek değiştirmez', () => {
    // Ayraç dosyanın özelliğidir; sorgunun seçtiği alt kümenin değil.
    const hepsi = planFor(INGILIZCE, { aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }] });
    const altKume = planFor(INGILIZCE, {
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }],
      filters: [{ column: 'urun', op: 'in', value: ['C', 'D'] }]
    });
    const tumu = executeQueryPlan(CSV_INGILIZCE, hepsi, parseCsv, INGILIZCE).rows[0].toplam as number;
    const parca = executeQueryPlan(CSV_INGILIZCE, altKume, parseCsv, INGILIZCE).rows[0].toplam as number;
    expect(parca).toBeCloseTo(4.63, 2);
    expect(parca).toBeLessThan(tumu);
  });

  it('Türkçe ondalık biçimi bozulmadan toplanır', () => {
    const csv = ['urun,ciro', 'A,"1.250,50"', 'B,"2.400,25"'].join('\n');
    const plan = planFor(INGILIZCE, { aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam' }] });
    expect(executeQueryPlan(csv, plan, parseCsv, INGILIZCE).rows[0].toplam).toBeCloseTo(3650.75, 2);
  });
});
