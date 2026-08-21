import { describe, expect, it } from 'vitest';
import { buildDataProfile, buildDatasetSummary } from './pipeline';

/**
 * Bu ozet, kullanicinin **indirdigi rapora** giren rakamdir; panodaki bir
 * grafikten cok daha ciddi bir sorumluluk tasir.
 *
 * Olculdu: gercek bir perakende dosyasinda deger bazinda sayi okuma yuzunden
 * "Toplam Deger" 322.966,75 yerine 187.716.499,64 yaziyordu. Ayni dosyada uc
 * ondalikli tutarlar binlik ayraci sanilip 1000 kat sisiyordu; kanit ayni
 * kolondaki iki ondalikli komsu degerlerdeydi.
 */
const UC_ONDALIK = [
  'tarih,sube,tutar,maliyet',
  '2026-01-01,A,548.972,500.00',
  '2026-01-02,B,80.22,70.50',
  '2026-01-03,A,340.526,300.25',
  '2026-01-04,B,1234.567,1000.00'
].join('\n');

// Elle hesap: 548,972 + 80,22 + 340,526 + 1.234,567 = 2.204,285
//             maliyet: 500,00 + 70,50 + 300,25 + 1.000,00 = 1.870,75
const BEKLENEN = { ciro: 2_204.285, maliyet: 1_870.75 };

describe('buildDatasetSummary — rapora giren rakamlar', () => {
  const ozet = buildDatasetSummary(UC_ONDALIK, 'satis.csv');

  it('uc ondalikli tutarlari binlik sanmaz', () => {
    // Motor toplami iki ondaliga yuvarlar: 2.204,285 -> 2.204,29
    expect(ozet.totalRevenue).toBeCloseTo(BEKLENEN.ciro, 1);
    // Binlik sanilsaydi toplam yuz binlere cikardi.
    expect(ozet.totalRevenue).toBeLessThan(10_000);
  });

  it('maliyeti de ayni kararla okur', () => {
    expect(ozet.totalCost).toBeCloseTo(BEKLENEN.maliyet, 2);
  });

  it('brut marj iki tutarla tutarlidir', () => {
    const beklenenMarj = ((BEKLENEN.ciro - BEKLENEN.maliyet) / BEKLENEN.ciro) * 100;
    expect(ozet.grossMargin).toBeCloseTo(Math.round(beklenenMarj * 10) / 10, 1);
  });

  it('grafik toplami genel toplamla ayni cikar', () => {
    // Grafik satirlari farkli bir ayrac karari kullansaydi ikisi tutmazdi.
    const grafikToplami = ozet.chartData.reduce((toplam, satir) => toplam + satir.ciro, 0);
    expect(grafikToplami).toBeCloseTo(ozet.totalRevenue!, 2);
  });
});

describe('buildDataProfile — kolon ozeti', () => {
  it('ortalama ve maksimum sismez', () => {
    const profil = buildDataProfile(UC_ONDALIK);
    const tutar = profil.columns.find((kolon) => kolon.name === 'tutar');
    expect(tutar).toBeDefined();
    expect(tutar!.max).toBeCloseTo(1234.567, 2);
    expect(tutar!.mean).toBeCloseTo(551.07, 1);
  });

  it('turkce binlik bicimini de dogru okur', () => {
    const turkce = 'tarih,tutar\n2026-01-01,"1.234,56"\n2026-01-02,"2.000,00"';
    const profil = buildDataProfile(turkce);
    const tutar = profil.columns.find((kolon) => kolon.name === 'tutar');
    expect(tutar!.max).toBeCloseTo(2000, 2);
  });
});

describe('Özet: karışık para birimi', () => {
  // Aynı sınıf, farklı modül. Finansal motor karışık para birimini fark edip
  // toplam üretmiyordu ama pano başlığını besleyen bu özet fonksiyonu
  // 1000 TRY + 1000 USD + 2000 TRY'yi "₺4.000" diye gösteriyordu.
  const KARISIK = [
    'belge_tarihi,cari_hesap,matrah,para_birimi',
    '2026-01-05,Yurtici,1000,TRY',
    '2026-01-06,Etsy,1000,USD',
    '2026-01-07,Yurtici,2000,TRY'
  ].join('\n');

  it('kur yoksa toplam üretmez', () => {
    const ozet = buildDatasetSummary(KARISIK, 'karisik.csv');
    expect(ozet.totalRevenue).toBeNull();
    expect(ozet.currencies).toEqual(['TRY', 'USD']);
  });

  it('kur varsa çevirip toplar', () => {
    const csv = [
      'belge_tarihi,matrah,para_birimi,kur',
      '2026-01-05,1000,TRY,1',
      '2026-01-06,100,USD,40',
      '2026-01-07,2000,TRY,1'
    ].join('\n');
    const ozet = buildDatasetSummary(csv, 'kurlu.csv');
    expect(ozet.totalRevenue).toBeCloseTo(7000, 2);
    expect(ozet.reportingCurrency).toBe('TRY');
  });

  it('tek para birimi varsa davranış değişmez', () => {
    const csv = ['tarih,ciro,para_birimi', '2026-01-05,1000,TRY', '2026-01-06,2000,TRY'].join('\n');
    const ozet = buildDatasetSummary(csv, 'tek.csv');
    expect(ozet.totalRevenue).toBeCloseTo(3000, 2);
    expect(ozet.currencies).toEqual(['TRY']);
  });

  it('para birimi kolonu yoksa davranış değişmez', () => {
    const csv = ['tarih,ciro', '2026-01-05,1000', '2026-01-06,2000'].join('\n');
    const ozet = buildDatasetSummary(csv, 'yok.csv');
    expect(ozet.totalRevenue).toBeCloseTo(3000, 2);
    expect(ozet.currencies).toEqual([]);
  });
});

describe('Özet: karışık para biriminde grafik verisi', () => {
  it('gruplanmış tutarları da üretmez', () => {
    // "En Yüksek Değerler" listesi 1000 USD'yi ₺1.000 diye gösteriyordu;
    // aynı çubukta TL ve USD toplanamaz.
    const csv = [
      'belge_tarihi,cari_hesap,matrah,para_birimi',
      '2026-01-05,Yurtici,1000,TRY',
      '2026-01-06,Etsy,1000,USD',
      '2026-01-07,Yurtici,2000,TRY'
    ].join('\n');
    expect(buildDatasetSummary(csv, 'karisik.csv').chartData).toEqual([]);
  });

  it('kur varsa grafik verisi çevrilmiş tutarlarla üretilir', () => {
    const csv = [
      'belge_tarihi,cari_hesap,matrah,para_birimi,kur',
      '2026-01-05,Yurtici,1000,TRY,1',
      '2026-01-06,Etsy,100,USD,40',
      '2026-01-07,Yurtici,2000,TRY,1'
    ].join('\n');
    const ozet = buildDatasetSummary(csv, 'kurlu.csv');
    expect(ozet.chartData.length).toBeGreaterThan(0);
    const toplam = ozet.chartData.reduce((t, satir) => t + satir.ciro, 0);
    expect(toplam).toBeCloseTo(7000, 1);
  });
});
