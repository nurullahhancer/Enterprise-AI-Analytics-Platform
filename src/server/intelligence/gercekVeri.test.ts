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
