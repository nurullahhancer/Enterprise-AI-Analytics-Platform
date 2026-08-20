import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { performRootCauseAnalysis } from './rootCause';

const fixturesDir = path.resolve(__dirname, '../__fixtures__');

describe('Root Cause Analysis Engine', () => {
  it('identifies primary drivers and narratives on satis.csv', () => {
    const content = readFileSync(path.join(fixturesDir, 'satis.csv'), 'utf-8');
    const result = performRootCauseAnalysis(content);

    expect(result).not.toBeNull();
    expect(result?.targetMetric).toBeDefined();
    expect(result?.summaryNarrative.length).toBeGreaterThan(0);
  });
});

describe('Kok neden — istatistiksel dogruluk', () => {
  /**
   * Olculdu: eski surum boyut ICI pay hesaplayip "toplam varyansin %50'si"
   * diye sunuyordu. Iki gruplu bir boyutta her grup otomatik ~%50 aliyordu.
   * Ayrica eta kare grup sayisiyla sisiyordu: gercek perakende verisinde saat
   * kolonu (~500 tekil deger, grup basina 2 kayit) en aciklayici boyut
   * seciliyordu. Simdi olcu omega karedir; yanliligi serbestlik derecesiyle
   * duzeltir ve gercek etki yoksa negatife duser.
   */
  const build = (rows: Array<[string, string, number]>) =>
    ['bolge,tur,ciro', ...rows.map(([b, t, c]) => `${b},${t},${c}`)].join('\n');

  const seedli = (seed: number) => {
    let state = seed;
    return () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
  };

  it('gercekten aciklayici olan boyutu secer', () => {
    // "bolge" ciroyu belirliyor (100 vs 500); "tur" hicbir sey soylemiyor.
    const rand = seedli(11);
    const rows: Array<[string, string, number]> = [];
    for (let i = 0; i < 60; i += 1) {
      const kuzey = i % 2 === 0;
      rows.push([kuzey ? 'Kuzey' : 'Guney', i % 3 === 0 ? 'A' : 'B', (kuzey ? 100 : 500) + Math.round(rand() * 10)]);
    }
    const result = performRootCauseAnalysis(build(rows));
    expect(result).not.toBeNull();
    expect(result!.primaryDrivers[0].dimension).toBe('bolge');
    expect(result!.overallChangePct).toBeGreaterThan(90);
  });

  it('aciklayici gucu olmayan boyutta iddia uretmez', () => {
    // Ciro gruplardan bagimsiz: hicbir boyut aciklamiyor.
    const rand = seedli(29);
    const rows: Array<[string, string, number]> = [];
    for (let i = 0; i < 60; i += 1) {
      rows.push([i % 2 === 0 ? 'Kuzey' : 'Guney', i % 3 === 0 ? 'A' : 'B', 100 + Math.round(rand() * 400)]);
    }
    const result = performRootCauseAnalysis(build(rows));
    expect(result).not.toBeNull();
    expect(result!.primaryDrivers).toEqual([]);
    expect(result!.summaryNarrative).toMatch(/anlamlı ölçüde açıklanamadı/);
  });

  it('cok gruplu gurultu kolonunu aciklayici saymaz', () => {
    // Her grupta 2-3 kayit olan bir kolon, eta kare ile yuksek puan alirdi.
    const rand = seedli(7);
    const satirlar = ['saat,bolge,ciro'];
    for (let i = 0; i < 90; i += 1) {
      satirlar.push(`${String(9 + (i % 30)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')},${i % 2 ? 'Kuzey' : 'Guney'},${100 + Math.round(rand() * 400)}`);
    }
    const result = performRootCauseAnalysis(satirlar.join('\n'));
    if (result && result.primaryDrivers.length > 0) {
      expect(result.primaryDrivers[0].dimension).not.toBe('saat');
    }
  });

  it('satir basina tekil kimlik kolonunu boyut saymaz', () => {
    const rows = Array.from({ length: 30 }, (_, i) => `KIMLIK-${i},A,${100 + i * 10}`);
    const result = performRootCauseAnalysis(['kimlik,tur,ciro', ...rows].join('\n'));
    if (result && result.primaryDrivers.length > 0) {
      expect(result.primaryDrivers[0].dimension).not.toBe('kimlik');
    }
  });

  it('ingilizce ondalik bicimli ciroyu sismeden okur', () => {
    const rows: Array<[string, string, number]> = [];
    for (let i = 0; i < 40; i += 1) {
      const kuzey = i % 2 === 0;
      rows.push([kuzey ? 'Kuzey' : 'Guney', 'A', Number(((kuzey ? 100 : 500) + i * 0.125).toFixed(3))]);
    }
    const result = performRootCauseAnalysis(build(rows));
    expect(result).not.toBeNull();
    // Genel ortalama ~300; binlik sanilsaydi yuz binlere cikardi.
    expect(result!.primaryDrivers[0].baselineAverage).toBeLessThan(1000);
  });
});
