import { describe, expect, it } from 'vitest';
import { listForecastTargets } from './pipeline';

/**
 * Canli veride olculdu: "Gelecek Tahmini" ekrani hedef listesini istemcide
 * `type === 'numeric' || 'currency'` diye kuruyordu. Bu filtre tarih ve isim
 * kolonlarini da geciriyordu; kullaniciya "temsilci" ve "Düzenleme Tarihi"
 * tahmin hedefi olarak sunuluyor, varsayilan olarak da kolon sirasindaki ilk
 * sayisal kolon ("adet") seciliyordu. Tarih kolonu secilirse sunucu 400
 * donuyordu — yani arayuz, sunucunun kabul etmedigi bir secenegi sunuyordu.
 */
const SATIS_CSV = [
  'tarih,musteri,urun,adet,birim_fiyat,tutar,kdv,genel_toplam,temsilci',
  '2026-01-01,Musteri-1,URN-1,3,100,300,60,360,Temsilci-1',
  '2026-01-02,Musteri-2,URN-2,5,200,1000,200,1200,Temsilci-2',
  '2026-01-03,Musteri-3,URN-3,2,150,300,60,360,Temsilci-3',
  '2026-01-04,Musteri-4,URN-4,7,120,840,168,1008,Temsilci-4',
  '2026-01-05,Musteri-5,URN-5,1,900,900,180,1080,Temsilci-5'
].join('\n');

describe('listForecastTargets', () => {
  const targets = listForecastTargets(SATIS_CSV, 'satis.csv');
  const names = targets.map((target) => target.column);

  it('tarih kolonunu hedef olarak sunmaz', () => {
    expect(names).not.toContain('tarih');
  });

  it('isim/kod kolonlarini hedef olarak sunmaz', () => {
    expect(names).not.toContain('temsilci');
    expect(names).not.toContain('musteri');
    expect(names).not.toContain('urun');
  });

  it('gercek olcutleri sunar', () => {
    expect(names).toEqual(expect.arrayContaining(['tutar', 'adet', 'birim_fiyat']));
  });

  it('tam olarak bir tane onerilen hedef vardir ve listenin ilkidir', () => {
    const recommended = targets.filter((target) => target.recommended);
    expect(recommended).toHaveLength(1);
    expect(targets[0].recommended).toBe(true);
  });

  it('onerilen hedef adet degil tutardir', () => {
    // Eskiden kolon sirasindaki ilk sayisal kolon ("adet") varsayilan geliyordu.
    expect(targets[0].column).toBe('tutar');
  });

  it('KDV kolonu onerilmez ve uyarisi vardir', () => {
    const kdv = targets.find((target) => target.column === 'kdv');
    expect(kdv?.recommended).toBe(false);
    expect(kdv?.note).toMatch(/vergi/i);
  });

  it('adet kolonu icin hacim uyarisi verir', () => {
    expect(targets.find((target) => target.column === 'adet')?.note).toMatch(/adet|miktar/i);
  });

  it('puana gore azalan siralidir', () => {
    const scores = targets.map((target) => target.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('kapsama orani bildirir', () => {
    for (const target of targets) {
      expect(target.coverage).toBeGreaterThan(0);
      expect(target.coverage).toBeLessThanOrEqual(1);
    }
  });

  it('sayisal olcut yoksa bos liste doner', () => {
    const csv = 'ad,sehir\nAli,Ankara\nAyse,Izmir\n';
    expect(listForecastTargets(csv, 'kisiler.csv')).toEqual([]);
  });

  it('eksik degerli kolon icin dusuk kapsama uyarisi verir', () => {
    const csv = [
      'tarih,tutar,bonus',
      '2026-01-01,100,',
      '2026-01-02,200,',
      '2026-01-03,300,',
      '2026-01-04,400,50',
      '2026-01-05,500,'
    ].join('\n');
    const bonus = listForecastTargets(csv, 'x.csv').find((target) => target.column === 'bonus');
    expect(bonus?.note).toMatch(/%\d+/);
  });
});
