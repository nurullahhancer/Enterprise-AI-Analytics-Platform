import { describe, expect, it } from 'vitest';
import { buildDatasetProfile } from './profiler';
import { classifyDataset } from './classifier';
import {
  detectColumnSignatures,
  detectDatasetSignatures,
  isValidEan13,
  isValidIban,
  isValidTckn,
  isValidVkn
} from './valueSignatures';

describe('kimlik ve numara saglamalari', () => {
  it('gecerli VKN yi kabul, bozulmus kontrol hanesini reddeder', () => {
    // Kontrol hanesi algoritmayla uretilmis ornekler.
    expect(isValidVkn('1234567806')).toBe(true);
    expect(isValidVkn('4567891233')).toBe(true);
    expect(isValidVkn('1234567807')).toBe(false);
    expect(isValidVkn('123456780')).toBe(false);
    expect(isValidVkn('abcdefghij')).toBe(false);
  });

  it('gecerli TCKN yi kabul eder', () => {
    expect(isValidTckn('10000000146')).toBe(true);
    expect(isValidTckn('10000000147')).toBe(false);
    // Sifirla baslayan TCKN olamaz.
    expect(isValidTckn('01000000146')).toBe(false);
  });

  it('IBAN mod-97 dogrulamasi yapar', () => {
    expect(isValidIban('TR33 0006 1005 1978 6457 8413 26')).toBe(true);
    expect(isValidIban('TR330006100519786457841327')).toBe(false);
    expect(isValidIban('sadece metin')).toBe(false);
  });

  it('EAN-13 kontrol hanesini dogrular', () => {
    expect(isValidEan13('4006381333931')).toBe(true);
    expect(isValidEan13('4006381333932')).toBe(false);
  });
});

describe('detectColumnSignatures — yanlis pozitif kontrolu', () => {
  it('siparis numarasi gibi 10 haneli sayilari vergi numarasi saymaz', () => {
    // Sagla­madan gecmeyen 10 haneli sayilar.
    const signatures = detectColumnSignatures({
      name: 'kolon_1',
      sampleValues: ['1000000001', '1000000002', '1000000003', '1000000004']
    }).map((match) => match.signature);

    expect(signatures).not.toContain('tax_number_vkn');
  });

  it('duz sayilari para birimi saymaz', () => {
    const signatures = detectColumnSignatures({
      name: 'kolon_2',
      sampleValues: ['10', '20', '30', '40']
    }).map((match) => match.signature);

    expect(signatures).not.toContain('currency_amount');
  });

  it('para birimi isaretli veya binlik ayracli tutarlari tanir', () => {
    const signatures = detectColumnSignatures({
      name: 'kolon_3',
      sampleValues: ['1.234,56 ₺', '2.500,00 ₺', '890,00 TL', '12.000,00 ₺']
    }).map((match) => match.signature);

    expect(signatures).toContain('currency_amount');
  });

  it('uc ornekten az degerde imza uretmez', () => {
    expect(detectColumnSignatures({ name: 'k', sampleValues: ['TR330006100519786457841326', 'TR330006100519786457841326'] })).toEqual([]);
  });

  it('serbest metin ve puan olceklerini ayirt eder', () => {
    const text = detectColumnSignatures({
      name: 'k',
      avgTextLength: 60,
      uniqueCount: 4,
      sampleValues: [
        'Kargo cok gec geldi ama urun kaliteli ve fiyati gayet uygundu',
        'Urun kalitesi beklentimin cok altinda kaldi ne yazik ki iade ettim',
        'Hizli teslimat icin tesekkurler yine alisveris yapmayi dusunuyorum',
        'Musteri hizmetleri ilgisizdi ama urunun kendisi gayet iyiydi'
      ]
    }).map((match) => match.signature);
    expect(text).toContain('free_text');

    const rating = detectColumnSignatures({ name: 'k', sampleValues: ['5', '4', '3', '1', '2'] })
      .map((match) => match.signature);
    expect(rating).toContain('rating_scale');
  });

  it('veri seti duzeyinde gerekce metni uretir', () => {
    const result = detectDatasetSignatures([
      { name: 'k1', sampleValues: ['TR330006100519786457841326', 'TR580006400001234567890123', 'TR890010000000000012345678'] }
    ]);
    expect(result.all.has('iban')).toBe(true);
    expect(result.descriptions[0]).toContain('k1');
    expect(result.descriptionBySignature.iban).toBeTruthy();
  });
});

describe('baslıksız dosyalarda tur tanima', () => {
  it('anlamsiz kolon adlari olsa da fatura verisini finans olarak taniyabilir', () => {
    // Basliklar hicbir sey soylemiyor; karar tamamen hucre degerlerinden.
    const csv = [
      'kolon_1,kolon_2,kolon_3,kolon_4,kolon_5',
      '2026-01-05,1234567806,Satış,"1.234,56 ₺",f47ac10b-58cc-4372-a567-0e02b2c3d479',
      '2026-01-06,4567891233,Alış,"2.500,00 ₺",f47ac10b-58cc-4372-a567-0e02b2c3d480',
      '2026-01-07,1111111115,Satış,"12.000,00 ₺",f47ac10b-58cc-4372-a567-0e02b2c3d481',
      '2026-01-08,9876543218,Gider,"890,00 TL",f47ac10b-58cc-4372-a567-0e02b2c3d482'
    ].join('\n');

    const result = classifyDataset(buildDatasetProfile(csv));
    expect(result.primaryType).toBe('financial');
    expect(result.matchedSignals.some((signal) => signal.startsWith('İçerik kanıtı'))).toBe(true);
  });

  it('anlamsiz kolon adlariyla musteri yorumunu taniyabilir', () => {
    const csv = [
      'a,b,c',
      '2026-01-01,Kargo cok gec geldi ama urun kaliteli ve fiyati gayet uygundu,3',
      '2026-01-02,Urun kalitesi beklentimin cok altinda kaldi ne yazik ki iade ettim,1',
      '2026-01-03,Hizli teslimat icin tesekkurler yine alisveris yapmayi dusunuyorum,5',
      '2026-01-04,Musteri hizmetleri ilgisizdi ama urunun kendisi gayet iyiydi diyebilirim,4'
    ].join('\n');

    const result = classifyDataset(buildDatasetProfile(csv));
    expect(result.primaryType).toBe('customer_feedback');
  });

  it('icerik kaniti bulunmayan dosyada eski davranisi bozmaz', () => {
    const csv = 'a,b,c\n1,2,3\n4,5,6\n7,8,9\n10,11,12\n';
    const result = classifyDataset(buildDatasetProfile(csv));
    expect(result.primaryType).toBe('generic_tabular');
  });

  it('icerik kaniti baslik kanitini bastirmaz', () => {
    // Basliklar acikca satis; iceriginde barkod ve tutar var. Yine satis kalmali.
    const csv = [
      'tarih,urun,barkod,adet,ciro',
      '2026-01-01,Kalem,4006381333931,10,50',
      '2026-01-02,Defter,4006381333931,4,100',
      '2026-01-03,Silgi,4006381333931,20,40'
    ].join('\n');

    const result = classifyDataset(buildDatasetProfile(csv));
    expect(result.primaryType).toBe('sales');
  });
});
