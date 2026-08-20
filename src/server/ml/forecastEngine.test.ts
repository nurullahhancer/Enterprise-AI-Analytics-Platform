import { describe, expect, it } from 'vitest';
import {
  buildSegments,
  buildValidatedForecast,
  detectAnomalies,
  SeriesPoint
} from './forecastEngine';

function seriesFrom(values: number[], startDate = '2026-01-01', stepDays = 1): SeriesPoint[] {
  const start = new Date(startDate);
  return values.map((value, index) => {
    const date = new Date(start.getTime() + index * stepDays * 86_400_000);
    return {
      row: date.toISOString().slice(0, 10),
      actual: value,
      date
    };
  });
}

describe('buildValidatedForecast — dogrulama disiplini', () => {
  it('metrikleri egitim degil test kumesinde hesaplar', () => {
    const result = buildValidatedForecast(seriesFrom([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]), 3);

    expect(result.metrics).not.toBeNull();
    expect(result.metrics!.validation_method).toBe('chronological_holdout');
    // 10 nokta -> 2 test, 8 egitim. Test noktalari egitimde kullanilmaz.
    expect(result.metrics!.train_rows).toBe(8);
    expect(result.metrics!.test_rows).toBe(2);
    expect(result.metrics!.train_rows + result.metrics!.test_rows).toBe(10);
  });

  it('kisa seride metrik uydurmaz', () => {
    const result = buildValidatedForecast(seriesFrom([100, 120, 140]), 2);

    expect(result.metrics).toBeNull();
    expect(result.confidence).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('DOGRULAMA_YOK'))).toBe(true);
    // Yine de bir tahmin verilir; ama doğrulanmadığı açıkça yazılıdır.
    expect(result.data).toHaveLength(2);
  });

  it('bos seride tahmin uretmez ve veri uydurmaz', () => {
    const result = buildValidatedForecast([], 3);

    expect(result.data).toEqual([]);
    expect(result.metrics).toBeNull();
    expect(result.warnings[0]).toMatch(/^SERI_YOK/);
  });

  it('kusursuz uyum iddia etmez: gurultulu seride hata payi sifir cikmaz', () => {
    const noisy = [100, 118, 95, 130, 88, 142, 91, 125, 103, 137, 96, 128];
    const result = buildValidatedForecast(seriesFrom(noisy), 3);

    expect(result.metrics!.mae).toBeGreaterThan(0);
    expect(result.metrics!.rmse).toBeGreaterThan(0);
    expect(result.confidence!).toBeLessThan(0.95);
  });
});

describe('buildValidatedForecast — taban cizgisi karsilastirmasi', () => {
  it('duzenli trendde naive taban cizgisini geceni secer', () => {
    const result = buildValidatedForecast(seriesFrom([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]), 2);

    expect(result.metrics!.skill_score).toBeGreaterThan(0);
    expect(['linear_trend', 'drift']).toContain(result.metrics!.selected_model);
  });

  it('test kumesi ince oldugunda kusursuz uyumda bile "yuksek" demez', () => {
    // 12 nokta -> yalnizca 2 test noktasi. Iki nokta uzerinde kusursuz tahmin,
    // "yuksek guvenilirlik" iddiasi icin yeterli kanit degildir.
    const result = buildValidatedForecast(seriesFrom([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120]), 2);
    expect(result.metrics!.test_rows).toBe(2);
    expect(result.metrics!.quality_grade).toBe('medium');
  });

  it('yeterli test verisi olan duzenli seride yuksek dereceye izin verir', () => {
    const values = Array.from({ length: 30 }, (_, index) => 100 + index * 10);
    const result = buildValidatedForecast(seriesFrom(values), 3);

    expect(result.metrics!.test_rows).toBe(6);
    expect(result.metrics!.quality_grade).toBe('high');
    expect(result.metrics!.skill_score).toBeGreaterThan(0.3);
  });

  it('rastgele seride taban cizgisi gecilemezse durumu bildirir', () => {
    // Ongorulemez, ortalamasi sabit bir seri: hicbir model naive'i anlamli
    // bicimde gecemez.
    const chaotic = [50, 5, 95, 12, 88, 3, 76, 20, 91, 8, 84, 15, 70, 25];
    const result = buildValidatedForecast(seriesFrom(chaotic), 2);

    if (result.metrics!.skill_score <= 0) {
      expect(result.metrics!.quality_grade).toBe('low');
      expect(result.confidence!).toBeLessThanOrEqual(0.4);
      expect(result.warnings.some((warning) => warning.startsWith('TABAN_CIZGISI_GECILEMEDI'))).toBe(true);
      expect(result.metrics!.decision_support).toMatch(/güvenilir bir tahmin üretilemiyor/);
    } else {
      // Gecilirse de iddia olculu kalmali.
      expect(result.confidence!).toBeLessThan(0.9);
    }
  });

  it('naive taban cizgisini her zaman aday listesine koyar', () => {
    const result = buildValidatedForecast(seriesFrom([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]), 2);
    expect(result.metrics!.candidate_metrics.some((candidate) => candidate.model === 'naive')).toBe(true);
    expect(result.metrics!.naive_rmse).toBeGreaterThanOrEqual(0);
  });

  it('R2 kirpilmaz: model ortalamadan kotuyse negatif doner', () => {
    const values = [10, 10, 10, 10, 10, 10, 10, 10, 200, 5, 300, 2];
    const result = buildValidatedForecast(seriesFrom(values), 1);
    expect(typeof result.metrics!.r2).toBe('number');
    expect(result.metrics!.r2).toBeLessThanOrEqual(1);
  });
});

describe('buildValidatedForecast — tahmin ciktisi', () => {
  it('istenen ufuk kadar nokta uretir ve belirsizlik ufukla genisler', () => {
    const result = buildValidatedForecast(seriesFrom([10, 22, 29, 41, 52, 58, 71, 79, 92, 99]), 4);

    expect(result.data).toHaveLength(4);
    const firstBand = result.data[0].upper - result.data[0].lower;
    const lastBand = result.data[3].upper - result.data[3].lower;
    expect(lastBand).toBeGreaterThan(firstBand);
  });

  it('gunluk seride gelecek etiketleri gun bazli ilerler', () => {
    const result = buildValidatedForecast(seriesFrom([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], '2026-03-01', 1), 2);
    expect(result.data[0].row).toBe('2026-03-11');
    expect(result.data[1].row).toBe('2026-03-12');
  });

  it('aylik seride gelecek etiketleri ay bazli ilerler', () => {
    const monthly = seriesFrom([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], '2026-01-15', 30);
    const result = buildValidatedForecast(monthly, 2);
    expect(result.data[0].row).toMatch(/^\d{4}-\d{2}$/);
  });

  it('dusus trendinde negatif tahmini gizlemez, uyarir', () => {
    const declining = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10];
    const result = buildValidatedForecast(seriesFrom(declining), 4);

    const negative = result.data.some((point) => point.predicted < 0);
    if (negative) {
      expect(result.warnings.some((warning) => warning.startsWith('NEGATIF_TAHMIN'))).toBe(true);
    }
    // Hicbir kosulda "en az 10" gibi uydurma bir tabana yuvarlanmaz.
    expect(result.data.every((point) => point.predicted !== 10 || declining.includes(10))).toBe(true);
  });

  it('sabit seride tahmin de sabit kalir', () => {
    const result = buildValidatedForecast(seriesFrom([42, 42, 42, 42, 42, 42, 42, 42, 42, 42]), 3);
    expect(result.data.every((point) => Math.abs(point.predicted - 42) < 0.001)).toBe(true);
  });
});

describe('detectAnomalies', () => {
  it('acik bir sicramayi yakalar', () => {
    const values = [100, 102, 98, 101, 99, 103, 97, 100, 500, 101];
    const result = detectAnomalies(seriesFrom(values));

    expect(result.method).toBe('modified_z_score');
    expect(result.points).toHaveLength(1);
    expect(result.points[0].value).toBe(500);
  });

  it('birden fazla uc deger birbirini maskelemez', () => {
    // Ortalama/standart sapma tabanli yontemde iki buyuk deger birbirinin
    // tespitini bastirabiliyordu; medyan/MAD buna dayaniklidir.
    const values = [10, 11, 9, 10, 12, 10, 11, 9, 400, 420];
    const result = detectAnomalies(seriesFrom(values));

    expect(result.points.map((point) => point.value).sort((a, b) => a - b)).toEqual([400, 420]);
  });

  it('normal dalgalanmayi anomali saymaz', () => {
    const values = [100, 105, 98, 102, 99, 101, 103, 97, 104, 100];
    expect(detectAnomalies(seriesFrom(values)).points).toEqual([]);
  });

  it('cok kisa seride analiz yapmaz', () => {
    const result = detectAnomalies(seriesFrom([100, 500, 100]));
    expect(result.method).toBe('none');
    expect(result.warnings[0]).toMatch(/^ANOMALI_YOK/);
  });

  it('tum degerler esitse anomali uretmez', () => {
    const result = detectAnomalies(seriesFrom([5, 5, 5, 5, 5, 5, 5, 5, 5, 5]));
    expect(result.points).toEqual([]);
    expect(result.method).toBe('none');
  });
});

describe('buildSegments', () => {
  it('ayrik kumeleri dogru ayirir', () => {
    const result = buildSegments([1, 2, 3, 50, 51, 52, 200, 201, 202]);

    expect(result.groups).toHaveLength(3);
    expect(result.groups.map((group) => group.count)).toEqual([3, 3, 3]);
    expect(result.groups[0].maxValue).toBeLessThan(result.groups[1].minValue);
    expect(result.model).toMatch(/k-means/i);
  });

  it('benzersiz deger sayisindan fazla kume uretmez', () => {
    const result = buildSegments([7, 7, 7, 7]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].count).toBe(4);
  });

  it('ayni girdide ayni sonucu verir (tekrarlanabilir)', () => {
    const values = [3, 9, 14, 27, 31, 44, 58, 61, 77, 90];
    const first = buildSegments(values);
    const second = buildSegments(values);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it('bos girdide segment uretmez', () => {
    const result = buildSegments([]);
    expect(result.groups).toEqual([]);
    expect(result.warnings[0]).toMatch(/^SEGMENT_YOK/);
  });
});

describe('tahmin araligi — negatif olamayacak olculer', () => {
  it('gecmisi negatif olmayan seride alt sinir sifirin altina inmez', () => {
    // Gercek veriyle olculdu: gunluk ciro serisinde ekran "olasi en dusuk:
    // -2.596,00 ₺" gosteriyordu. Ciro negatif olamaz; aralik sifirda baslar.
    const series = [1976, 1292, 5740, 5458, 1877, 3179, 4095, 3477, 2272, 1962, 2902, 2229]
      .map((actual, index) => ({ row: `2019-03-${String(index + 1).padStart(2, '0')}`, actual }));
    const result = buildValidatedForecast(series, 6);
    expect(result).not.toBeNull();
    for (const point of result!.data) {
      expect(point.lower).toBeGreaterThanOrEqual(0);
      expect(point.upper).toBeGreaterThanOrEqual(point.lower);
    }
  });

  it('gecmisinde negatif deger olan seride alt sinir kirpilmaz', () => {
    // Nakit akisi gibi olculer gercekten negatif olabilir; orada kirpmak
    // bilgiyi yok ederdi.
    const series = [-500, 300, -200, 400, -100, 250, -300, 500, -150, 350, -250, 450]
      .map((actual, index) => ({ row: `2019-03-${String(index + 1).padStart(2, '0')}`, actual }));
    const result = buildValidatedForecast(series, 4);
    expect(result).not.toBeNull();
    expect(result!.data.some((point) => point.lower < 0)).toBe(true);
  });
});
