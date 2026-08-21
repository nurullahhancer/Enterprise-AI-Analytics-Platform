/**
 * Gerçek veriyle kabul testi.
 *
 * `market_ay_once.csv`, halka açık 1000 satırlık bir market satış dosyasıdır
 * (plotly/datasets → supermarket_Sales.csv). İki özelliği bu projede kritik:
 *
 *  1. Tutarlar İngilizce ondalık biçiminde ("548.9715").
 *  2. Tarihler **ay/gün/yıl** biçiminde ("1/27/2019") ve veri yalnızca
 *     Ocak–Mart 2019'u kapsıyor.
 *
 * Aşağıdaki beklenen değerler bu dosyadan bağımsız olarak (Python `csv`
 * modülüyle) hesaplandı; motorun kendi çıktısından türetilmedi:
 *
 *   Total toplamı            = 322.966,75
 *   Cost of goods sold       = 307.587,38
 *   Quantity toplamı         = 5.510
 *   Ay dağılımı              = Ocak 352, Şubat 303, Mart 345
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildDatasetProfile } from './profiler';
import { analyzeFinancialDataset } from './engines/financial';
import { evaluateKpiDefinition, prepareKpiDataset } from '../kpis/engine';
import { columnToDates } from '../ml/parser';

const csv = readFileSync(path.resolve(__dirname, '__fixtures__/market_ay_once.csv'), 'utf-8');

const DOGRU = {
  toplam: 322966.75,
  maliyet: 307587.38,
  adet: 5510,
  satir: 1000,
  aylar: { '2019-01': 352, '2019-02': 303, '2019-03': 345 }
};

describe('Gerçek market verisi (1000 satır, aa/gg/yyyy)', () => {
  it('tarih kolonunu Ocak–Mart aralığında okur, on iki aya yaymaz', () => {
    const satirlar = csv.trim().split('\n').slice(1);
    const tarihler = satirlar.map((satir) => satir.split(',')[10]);
    const aylar = new Map<string, number>();
    for (const tarih of columnToDates(tarihler)) {
      expect(tarih).not.toBeNull();
      const anahtar = `${tarih!.getFullYear()}-${String(tarih!.getMonth() + 1).padStart(2, '0')}`;
      aylar.set(anahtar, (aylar.get(anahtar) ?? 0) + 1);
    }
    expect(Object.fromEntries([...aylar.entries()].sort())).toEqual(DOGRU.aylar);
  });

  it('veri profili tarih aralığını doğru raporlar', () => {
    const profile = buildDatasetProfile(csv);
    const tarih = profile.dateColumns.find((column) => column.name === 'Date');
    expect(tarih).toBeDefined();
    expect(tarih!.minDate).toBe('2019-01-01');
    expect(tarih!.maxDate).toBe('2019-03-30');
    // "Time" kolonu (16:18 gibi) tarih kolonu değildir.
    expect(profile.dateColumns.map((column) => column.name)).toEqual(['Date']);
  });

  it('veri profili tutar istatistiklerini şişirmez', () => {
    const profile = buildDatasetProfile(csv);
    const total = profile.columns.find((column) => column.name === 'Total')!;
    expect(total.mean).toBeCloseTo(DOGRU.toplam / DOGRU.satir, 1);
    expect(total.max).toBeCloseTo(1042.65, 2);
  });

  it('finansal motor ciro ve maliyeti doğru toplar', () => {
    const sonuc = analyzeFinancialDataset(csv);
    expect(sonuc.totalRevenue).toBeCloseTo(DOGRU.toplam, 1);
    expect(sonuc.totalCost).toBeCloseTo(DOGRU.maliyet, 1);
  });

  it('KPI motoru toplam ciroyu ve adedi doğru hesaplar', () => {
    const dataset = prepareKpiDataset(csv);
    const ciro = evaluateKpiDefinition(
      { name: 'Ciro', columnName: 'Total', aggregation: 'sum', thresholdType: 'minimum', thresholdValue: 300_000 },
      dataset
    );
    expect(ciro.value).toBeCloseTo(DOGRU.toplam, 1);
    expect(ciro.status).toBe('healthy');
    expect(ciro.rowCount).toBe(DOGRU.satir);

    const adet = evaluateKpiDefinition(
      { name: 'Adet', columnName: 'Quantity', aggregation: 'sum', thresholdType: 'none', thresholdValue: null },
      dataset
    );
    expect(adet.value).toBe(DOGRU.adet);
  });
});

/**
 * Aynı gerçek dosyanın boru hattının **diğer uçlarında** da doğru okunması.
 *
 * Bir düzeltmenin bir motorda tutup diğerinde tutmaması bu projede defalarca
 * yaşandı: satış motoru düzeltildi, özet fonksiyonunda hata kaldı; o düzeltildi,
 * KPI'da kaldı. Bu yüzden doğruluk tek bir yerde değil, kullanıcının sayı
 * gördüğü her uçta ölçülür.
 *
 * Beklenen değerler Python `csv` modülüyle ayrıca hesaplandı.
 */
describe('Gerçek market verisi: boru hattının diğer uçları', () => {
  const SUBE = { A: 106200.3705, B: 106197.672, C: 110568.7065 };
  const AYLIK = { '2019-01': 116291.87, '2019-02': 97219.37, '2019-03': 109455.51 };

  it('"Veriye Sor" şubeye göre ciroyu doğru toplar', async () => {
    const { executeQueryPlan } = await import('../nlq/executor');
    const { validateQueryPlan } = await import('../nlq/planSchema');
    const { parseCsv } = await import('../ml/parser');

    const katalog = [
      { name: 'Branch', type: 'categorical' },
      { name: 'Total', type: 'numeric' }
    ] as Parameters<typeof validateQueryPlan>[1];

    const dogrulama = validateQueryPlan({
      groupBy: ['Branch'],
      aggregate: [{ fn: 'sum', column: 'Total', as: 'ciro' }]
    }, katalog);
    expect(dogrulama.ok).toBe(true);

    const sonuc = executeQueryPlan(csv, dogrulama.plan!, parseCsv, katalog);
    for (const satir of sonuc.rows) {
      const sube = String(satir.Branch) as keyof typeof SUBE;
      // Motor toplamları iki ondalığa yuvarlar.
      expect(satir.ciro).toBeCloseTo(SUBE[sube], 1);
    }
    expect(sonuc.rows).toHaveLength(3);
  });

  it('"Veriye Sor" aya göre gruplarken üç ay üretir, on iki değil', async () => {
    const { executeQueryPlan } = await import('../nlq/executor');
    const { validateQueryPlan } = await import('../nlq/planSchema');
    const { parseCsv } = await import('../ml/parser');

    const katalog = [
      { name: 'Date', type: 'datetime' },
      { name: 'Total', type: 'numeric' }
    ] as Parameters<typeof validateQueryPlan>[1];

    const dogrulama = validateQueryPlan({
      groupBy: ['Date'],
      timeColumn: 'Date',
      timeGrain: 'month',
      aggregate: [{ fn: 'sum', column: 'Total', as: 'ciro' }]
    }, katalog);
    expect(dogrulama.ok).toBe(true);

    const sonuc = executeQueryPlan(csv, dogrulama.plan!, parseCsv, katalog);
    const bulunan = Object.fromEntries(sonuc.rows.map((satir) => [String(satir.Date), satir.ciro as number]));

    // Ölçüldü: tarih sırası satır satır çözülürken bu sorgu on iki ay
    // döndürüyor, Nisan–Aralık aylarında olmayan ciro gösteriyordu.
    expect(Object.keys(bulunan).sort()).toEqual(['2019-01', '2019-02', '2019-03']);
    for (const [ay, dogruDeger] of Object.entries(AYLIK)) {
      expect(bulunan[ay]).toBeCloseTo(dogruDeger, 1);
    }
  });

  it('ETL tip düzeltmesi tutarları ve tarihleri bozmadan yazar', async () => {
    const { transformCsv } = await import('../etl/transform');
    const sonuc = transformCsv(csv, ['type_sync']);
    const satirlar = sonuc.csv.trim().split('\n');
    const basliklar = satirlar[0].split(',');
    const totalIdx = basliklar.indexOf('Total');
    const dateIdx = basliklar.indexOf('Date');

    const toplam = satirlar.slice(1)
      .map((satir) => Number(satir.split(',')[totalIdx]))
      .reduce((t, v) => t + v, 0);
    expect(toplam).toBeCloseTo(DOGRU.toplam, 1);

    // Tarihler ISO'ya çevrilir ve Ocak–Mart aralığında kalır.
    const tarihler = satirlar.slice(1).map((satir) => satir.split(',')[dateIdx]);
    const aylar = new Set(tarihler.map((t) => t.slice(0, 7)));
    expect([...aylar].sort()).toEqual(['2019-01', '2019-02', '2019-03']);
  });

  it('gösterge paneli özeti ve rapor aynı sayıyı verir', async () => {
    const { buildDatasetSummary } = await import('../ml/pipeline');
    const ozet = buildDatasetSummary(csv, 'market.csv');
    // Kullanıcının ekranda gördüğü ile indirdiği raporun aynı olması gerekir;
    // ölçüldü: bir dönem rapor 187.716.499,64 yazarken gerçek 322.966,75'ti.
    expect(ozet.totalRevenue).toBeCloseTo(DOGRU.toplam, 1);
    expect(ozet.rowCount).toBe(DOGRU.satir);
  });
});
