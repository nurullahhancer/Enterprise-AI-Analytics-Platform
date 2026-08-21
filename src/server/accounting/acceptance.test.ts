/**
 * KABUL TESTİ — satılabilirlik eşiği.
 *
 * Bu dosya diğer testlerden farklı bir işi yapar: birim davranış değil, **bir
 * müşterinin muhasebecisinin göreceği rakamı** doğrular. Her senaryo gerçek bir
 * muhasebe programının dışa aktarım biçiminde yazılmıştır ve beklenen toplamlar
 * **elle hesaplanıp buraya sabit olarak yazılmıştır**.
 *
 * Beklenen değerlerin elle yazılması kasıtlıdır. Beklentiyi test edilen kodla
 * hesaplarsak test, kodun kendisiyle kendini doğrular ve hiçbir şey kanıtlamaz.
 * Aşağıdaki her sayı bir insanın kâğıt üzerinde bulacağı sayıdır.
 *
 * Kural: bu dosyadaki bir test kırmızıysa sürüm yayınlanmaz.
 */

import { describe, expect, it } from 'vitest';
import { applyMapping } from './mapping';
import { toCanonicalCsv } from './canonical';
import { getProfile, suggestProfiles } from './profiles';
import { analyzeFinancialDataset } from '../intelligence/engines/financial';

function pipeline(csv: string, profileKey: string) {
  const profile = getProfile(profileKey);
  if (!profile) throw new Error(`şablon yok: ${profileKey}`);
  const mapped = applyMapping(csv, profile.fields, {
    defaultDocumentType: profile.defaultDocumentType,
    defaultDocumentTypeSource: 'profile_default'
  });
  const canonical = toCanonicalCsv(mapped.documents);
  return { mapped, canonical, analysis: analyzeFinancialDataset(canonical) };
}

const headersOf = (csv: string) => csv.split('\n')[0].split(',');

// ───────────────────────────────────────────────────────────────────────────
// 1. Paraşüt — satış faturaları (Türkçe sayı biçimi, KDV %20)
// ───────────────────────────────────────────────────────────────────────────
const PARASUT_SATIS = [
  'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
  'FTR-2026-001,05.01.2026,05.02.2026,ABC Teknoloji A.Ş.,Danışmanlık,"12.500,00","2.500,00","15.000,00",TRY',
  'FTR-2026-002,14.01.2026,14.02.2026,XYZ Lojistik Ltd.,Nakliye hizmeti,"7.850,50","1.570,10","9.420,60",TRY',
  'FTR-2026-003,28.02.2026,28.03.2026,Mega Gıda,Ürün satışı,"33.000,00","6.600,00","39.600,00",TRY',
  'FTR-2026-004,11.03.2026,11.04.2026,Delta İnşaat,Proje bedeli,"46.750,25","9.350,05","56.100,30",TRY'
].join('\n');

// Elle hesap:
//   matrah  = 12.500,00 + 7.850,50 + 33.000,00 + 46.750,25 = 100.100,75
//   KDV     =  2.500,00 + 1.570,10 +  6.600,00 +  9.350,05 =  20.020,15
//   toplam  = 15.000,00 + 9.420,60 + 39.600,00 + 56.100,30 = 120.120,90
const PARASUT_BEKLENEN = { matrah: 100_100.75, kdv: 20_020.15, toplam: 120_120.90 };

describe('KABUL — Paraşüt satış faturaları', () => {
  const { mapped, analysis } = pipeline(PARASUT_SATIS, 'parasut_satis_faturalari');

  it('dört faturanın tamamı okunur, hiçbiri sessizce düşmez', () => {
    expect(mapped.documents).toHaveLength(4);
    expect(mapped.rowsRejected).toBe(0);
  });

  it('ciro matrah (KDV hariç) üzerinden hesaplanır', () => {
    expect(analysis.totalRevenue).toBeCloseTo(PARASUT_BEKLENEN.matrah, 2);
    expect(analysis.revenueBasis).toBe('net_of_tax');
  });

  it('KDV ciroya karıştırılmaz, ayrı raporlanır', () => {
    expect(analysis.totalTaxKdv).toBeCloseTo(PARASUT_BEKLENEN.kdv, 2);
  });

  it('matrah + KDV = genel toplam kimliği bozulmaz', () => {
    expect((analysis.totalRevenue ?? 0) + (analysis.totalTaxKdv ?? 0)).toBeCloseTo(PARASUT_BEKLENEN.toplam, 2);
  });

  it('maliyet kolonu olmadığı için kâr uydurulmaz', () => {
    expect(analysis.totalCost).toBeNull();
    expect(analysis.grossProfit).toBeNull();
    expect(analysis.grossMarginPct).toBeNull();
  });

  it('dosya şablonu kendiliğinden tanınır', () => {
    const suggestion = suggestProfiles(headersOf(PARASUT_SATIS))[0];
    expect(suggestion.key).toBe('parasut_satis_faturalari');
    expect(suggestion.score).toBeGreaterThanOrEqual(0.6);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 2. Paraşüt — giderler (alış tarafı; maliyete yazılmalı, ciroya değil)
// ───────────────────────────────────────────────────────────────────────────
const PARASUT_GIDER = [
  'Belge No,Tarih,Tedarikçi,Kategori,Açıklama,Ara Toplam,KDV,Genel Toplam',
  'GDR-001,03.01.2026,Ofis Market,Kırtasiye,Sarf malzeme,"1.200,00","240,00","1.440,00"',
  'GDR-002,19.01.2026,Enerji A.Ş.,Elektrik,Ocak faturası,"4.300,50","860,10","5.160,60"',
  'GDR-003,07.02.2026,Kargo Express,Lojistik,Sevkiyat,"2.750,00","550,00","3.300,00"'
].join('\n');

// Elle hesap: maliyet = 1.200,00 + 4.300,50 + 2.750,00 = 8.250,50
//             indirilecek KDV = 240,00 + 860,10 + 550,00 = 1.650,10
const GIDER_BEKLENEN = { maliyet: 8_250.50, indirilecekKdv: 1_650.10 };

describe('KABUL — Paraşüt giderler', () => {
  const { analysis } = pipeline(PARASUT_GIDER, 'parasut_giderler');

  it('gider tutarları maliyete yazılır, ciroya değil', () => {
    expect(analysis.totalCost).toBeCloseTo(GIDER_BEKLENEN.maliyet, 2);
    expect(analysis.totalRevenue).toBe(0);
  });

  it('indirilecek KDV maliyete dahil edilmez', () => {
    // KDV indirilebilir olduğu için işletmenin gideri değildir; maliyete
    // eklenirse kâr olduğundan düşük görünür.
    expect(analysis.totalCost).not.toBeCloseTo(GIDER_BEKLENEN.maliyet + GIDER_BEKLENEN.indirilecekKdv, 2);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 3. Mikro — tek dosyada hem satış hem alış (belge türü kolonu var)
// ───────────────────────────────────────────────────────────────────────────
const MIKRO = [
  'Evrak Türü,Evrak No,Evrak Tarihi,Cari İsim,Vergi No,KDV Matrahı,KDV Tutarı,Genel Toplam',
  'Satış,EVR-001,15/01/2026,Mega Gıda,1234567806,"25.000,00","5.000,00","30.000,00"',
  'Satış,EVR-002,22/01/2026,Beta Market,4567891233,"18.400,00","3.680,00","22.080,00"',
  'Alış,EVR-003,05/02/2026,Tedarik AŞ,7418529637,"9.750,00","1.950,00","11.700,00"',
  'Alış,EVR-004,17/02/2026,Hammadde Ltd,8529637414,"6.300,00","1.260,00","7.560,00"'
].join('\n');

// Elle hesap: ciro  = 25.000,00 + 18.400,00 = 43.400,00
//             maliyet = 9.750,00 + 6.300,00 = 16.050,00
//             brüt kâr = 43.400,00 - 16.050,00 = 27.350,00
//             marj = 27.350 / 43.400 = %63,0 (bir ondalık)
const MIKRO_BEKLENEN = { ciro: 43_400, maliyet: 16_050, kar: 27_350, marjPct: 63.0 };

describe('KABUL — Mikro karma evrak dosyası', () => {
  const { mapped, analysis } = pipeline(MIKRO, 'mikro_fatura');

  it('belge türü kolondan okunur, varsayılana düşülmez', () => {
    expect(mapped.documentTypeSource).toBe('column');
    expect(mapped.documents.filter((d) => d.documentType === 'sales_invoice')).toHaveLength(2);
    expect(mapped.documents.filter((d) => d.documentType === 'purchase_invoice')).toHaveLength(2);
  });

  it('satış ve alış doğru tarafa yazılır', () => {
    expect(analysis.totalRevenue).toBeCloseTo(MIKRO_BEKLENEN.ciro, 2);
    expect(analysis.totalCost).toBeCloseTo(MIKRO_BEKLENEN.maliyet, 2);
  });

  it('brüt kâr ve marj elle hesapla birebir tutar', () => {
    expect(analysis.grossProfit).toBeCloseTo(MIKRO_BEKLENEN.kar, 2);
    expect(analysis.grossMarginPct).toBeCloseTo(MIKRO_BEKLENEN.marjPct, 1);
  });

  it('gg/aa/yyyy tarihleri doğru okunur', () => {
    // "15/01/2026" 15 Ocak'tır; 1 Mart değil.
    expect(analysis.monthlyCashFlow.map((flow) => flow.month)).toEqual(['2026-01', '2026-02']);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 4. Logo — matrah/KDV/net tutar, fiş türü kolonu
// ───────────────────────────────────────────────────────────────────────────
const LOGO = [
  'Fiş Türü,Fiş No,Tarih,Cari Unvan,Vergi No,Matrah,KDV,Net Tutar,Muhasebe Kodu',
  'Satış Faturası,FIS-100,2026-01-10,Alfa Ticaret,1112223334,"55.000,00","11.000,00","66.000,00",600.01',
  'Satış Faturası,FIS-101,2026-01-25,Beta Sanayi,5556667778,"21.500,00","4.300,00","25.800,00",600.01'
].join('\n');

// Elle hesap: ciro = 55.000,00 + 21.500,00 = 76.500,00 ; KDV = 15.300,00
const LOGO_BEKLENEN = { ciro: 76_500, kdv: 15_300 };

describe('KABUL — Logo fişleri', () => {
  const { analysis } = pipeline(LOGO, 'logo_fatura');

  it('matrah üzerinden ciro hesaplanır', () => {
    expect(analysis.totalRevenue).toBeCloseTo(LOGO_BEKLENEN.ciro, 2);
    expect(analysis.totalTaxKdv).toBeCloseTo(LOGO_BEKLENEN.kdv, 2);
  });

  it('ISO tarihler de doğru okunur', () => {
    expect(analysis.monthlyCashFlow[0].month).toBe('2026-01');
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 5. Bizim Hesap — sade biçim, İngilizce ondalık ayracı
// ───────────────────────────────────────────────────────────────────────────
const BIZIM_HESAP = [
  'Fatura No,Tarih,Cari,Tutar,KDV,Toplam',
  'BH-1,2026-01-05,Cafe Nova,1500.00,300.00,1800.00',
  'BH-2,2026-01-19,Restoran Vira,2340.75,468.15,2808.90',
  'BH-3,2026-02-02,Pastane Gül,980.25,196.05,1176.30'
].join('\n');

// Elle hesap: matrah = 1.500,00 + 2.340,75 + 980,25 = 4.821,00
//             KDV    =   300,00 +   468,15 + 196,05 =   964,20
const BIZIM_BEKLENEN = { matrah: 4_821.00, kdv: 964.20 };

/**
 * Üç ondalıklı tutarlar, iki ayrac biçimi arasındaki tek gerçekten belirsiz
 * durumdur: "1234.567" hem 1.234.567 (Türkçe binlik) hem 1234,567 (İngilizce
 * ondalık) okunabilir. Karar kolonun tamamına bakılarak verilir — aynı
 * kolondaki iki ondalıklı değerler noktanın ondalık olduğunu kanıtlar.
 * Gerçek veride ölçüldü: bu karar verilmeden 1.000 satırlık bir dosyanın
 * cirosu 322.966,75 yerine 187.716.499,64 çıkıyordu.
 */
const UC_ONDALIK = [
  'Fatura No,Tarih,Cari,Tutar,KDV,Toplam',
  'UO-1,2026-01-05,Cari A,1234.567,246.913,1481.48',
  'UO-2,2026-01-06,Cari B,2000.50,400.10,2400.60',
  'UO-3,2026-01-07,Cari C,3141.592,628.318,3769.91'
].join('\n');

// Elle hesap: 1.234,567 + 2.000,50 + 3.141,592 = 6.376,659
const UC_ONDALIK_BEKLENEN = 6_376.659;

describe('KABUL — Bizim Hesap (İngilizce ondalık)', () => {
  const { analysis } = pipeline(BIZIM_HESAP, 'bizim_hesap_fatura');

  it('iki ondalıklı nokta biçimi doğru okunur', () => {
    expect(analysis.totalRevenue).toBeCloseTo(BIZIM_BEKLENEN.matrah, 2);
    expect(analysis.totalTaxKdv).toBeCloseTo(BIZIM_BEKLENEN.kdv, 2);
  });

  it('üç ondalıklı tutarlar binlik ayracı sanılmaz', () => {
    const { analysis: ucOndalik } = pipeline(UC_ONDALIK, 'bizim_hesap_fatura');
    expect(ucOndalik.totalRevenue).toBeCloseTo(UC_ONDALIK_BEKLENEN, 2);
    // Kolon kararı olmasa "1234.567" 1.234.567 okunur ve toplam bin katına çıkardı.
    expect(ucOndalik.totalRevenue).toBeLessThan(10_000);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 6. Bozuk satırlar — sessizce yutulmamalı
// ───────────────────────────────────────────────────────────────────────────
const BOZUK = [
  'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
  'FTR-1,05.01.2026,05.02.2026,ABC,Hizmet,"10.000,00","2.000,00","12.000,00",TRY',
  'FTR-2,,,,,,,,',
  'FTR-3,bilinmeyen tarih,,DEF,Hizmet,"5.000,00","1.000,00","6.000,00",TRY',
  'FTR-4,20.01.2026,20.02.2026,GHI,Hizmet,"3.000,00","600,00","3.600,00",TRY'
].join('\n');

describe('KABUL — bozuk satırlar', () => {
  const { mapped, analysis } = pipeline(BOZUK, 'parasut_satis_faturalari');

  it('okunamayan satırlar reddedilir ve sayılır', () => {
    // Yalnızca tarihi ve tutarı okunabilen satırlar belge olur.
    expect(mapped.documents.length).toBe(2);
    expect(mapped.rowsRejected).toBeGreaterThan(0);
  });

  it('geçerli satırların toplamı doğru kalır', () => {
    // 10.000,00 + 3.000,00 = 13.000,00
    expect(analysis.totalRevenue).toBeCloseTo(13_000, 2);
  });

  it('reddedilen satırlar için gerekçe üretilir', () => {
    expect(mapped.issues.length).toBeGreaterThan(0);
    expect(mapped.issues.every((issue) => typeof issue.message === 'string' && issue.message.length > 0)).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// 7. Ölçek — büyük dosyada toplam kayması olmamalı
// ───────────────────────────────────────────────────────────────────────────
describe('KABUL — 5.000 satırlık dosyada kuruş kayması olmaz', () => {
  it('toplam, satır toplamlarının tam karşılığıdır', () => {
    const satirlar = ['Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi'];
    let beklenenMatrah = 0;
    let beklenenKdv = 0;
    for (let index = 1; index <= 5_000; index += 1) {
      // Kuruşlu, tekrar etmeyen tutarlar: yuvarlama hatası birikirse görünür.
      const matrahKurus = 10_000 + index * 37; // kuruş cinsinden
      const kdvKurus = Math.round(matrahKurus * 0.2);
      beklenenMatrah += matrahKurus;
      beklenenKdv += kdvKurus;
      const tr = (kurus: number) =>
        `"${Math.floor(kurus / 100).toLocaleString('tr-TR')},${String(kurus % 100).padStart(2, '0')}"`;
      satirlar.push(
        `F-${index},15.01.2026,15.02.2026,Cari ${index},Hizmet,${tr(matrahKurus)},${tr(kdvKurus)},${tr(matrahKurus + kdvKurus)},TRY`
      );
    }
    const { mapped, analysis } = pipeline(satirlar.join('\n'), 'parasut_satis_faturalari');
    expect(mapped.documents).toHaveLength(5_000);
    expect(analysis.totalRevenue).toBeCloseTo(beklenenMatrah / 100, 2);
    expect(analysis.totalTaxKdv).toBeCloseTo(beklenenKdv / 100, 2);
  });
});

/**
 * P0: varsayılan belge türü, kaydedilen veride **varsayım** olarak işaretlenir.
 *
 * Ölçüldü: belge türü kolonu olmayan bir dosya şablonun varsayılanıyla
 * (ör. "satış faturası") aktarıldığında kanonik CSV bunu kesin bilgi gibi
 * yazıyordu. Uyarı yalnızca önizleme yanıtında kalıyor, kayıt sırasında
 * kayboluyordu. Dosya aslında bir alış/gider listesiyse ciro sessizce şişer
 * ve hiçbir aşamada bunu fark edecek bir işaret kalmaz.
 */
describe('Belge türü kaynağının kalıcılığı', () => {
  const TURSUZ = [
    'Fatura No,Düzenleme Tarihi,Müşteri,Ara Toplam,KDV,Genel Toplam',
    'F-1,05.01.2026,ABC,"10.000,00","2.000,00","12.000,00"',
    'F-2,09.01.2026,XYZ,"5.000,00","1.000,00","6.000,00"'
  ].join('\n');

  const TURLU = [
    'Belge Türü,Fatura No,Düzenleme Tarihi,Müşteri,Ara Toplam,KDV,Genel Toplam',
    'Satış,F-1,05.01.2026,ABC,"10.000,00","2.000,00","12.000,00"',
    'Alış,F-2,09.01.2026,XYZ,"5.000,00","1.000,00","6.000,00"'
  ].join('\n');

  const parasut = getProfile('parasut_satis_faturalari')!;

  it('şablon varsayımını belgeye yazar', () => {
    const sonuc = applyMapping(TURSUZ, parasut.fields, {
      defaultDocumentType: 'sales_invoice',
      defaultDocumentTypeSource: 'profile_default'
    });
    expect(sonuc.documentTypeSource).toBe('profile_default');
    expect(sonuc.documents.every((belge) => belge.documentTypeSource === 'profile_default')).toBe(true);
  });

  it('kanonik CSV varsayımı görünür kılar', () => {
    const sonuc = applyMapping(TURSUZ, parasut.fields, {
      defaultDocumentType: 'sales_invoice',
      defaultDocumentTypeSource: 'profile_default'
    });
    const csv = toCanonicalCsv(sonuc.documents);
    const basliklar = csv.split('\n')[0].split(',');
    expect(basliklar).toContain('belge_turu_kaynagi');
    const kaynakIndex = basliklar.indexOf('belge_turu_kaynagi');
    const satirlar = csv.split('\n').slice(1).filter((satir) => satir.trim().length > 0);
    expect(satirlar).toHaveLength(2);
    expect(satirlar.every((satir) => satir.split(',')[kaynakIndex] === 'varsayim')).toBe(true);
  });

  it('kullanıcı türü açıkça seçtiyse varsayım demez', () => {
    const sonuc = applyMapping(TURSUZ, parasut.fields, {
      defaultDocumentType: 'purchase_invoice',
      defaultDocumentTypeSource: 'explicit'
    });
    expect(sonuc.documents.every((belge) => belge.documentTypeSource === 'explicit')).toBe(true);
    expect(toCanonicalCsv(sonuc.documents)).toContain('secim');
  });

  it('tür kolondan okunduysa kesin bilgidir', () => {
    const alanlar = { ...parasut.fields, documentType: { column: 'Belge Türü' } };
    const sonuc = applyMapping(TURLU, alanlar, {
      defaultDocumentType: 'sales_invoice',
      defaultDocumentTypeSource: 'profile_default'
    });
    expect(sonuc.documentTypeSource).toBe('column');
    expect(sonuc.documents.map((belge) => belge.documentType)).toEqual(['sales_invoice', 'purchase_invoice']);
    expect(sonuc.documents.every((belge) => belge.documentTypeSource === 'column')).toBe(true);
    expect(toCanonicalCsv(sonuc.documents)).toContain('kolon');
  });

  it('tür kolonu kısmen doluysa satır bazında ayrım yapar', () => {
    // Bazı satırda tür var, bazısında yok: dolu olanlar kesin, boş olanlar
    // varsayım. Tek bir dosya etiketi bu ayrımı kaybettirirdi.
    const karisik = [
      'Belge Türü,Fatura No,Düzenleme Tarihi,Müşteri,Ara Toplam,KDV,Genel Toplam',
      'Satış,F-1,05.01.2026,ABC,"10.000,00","2.000,00","12.000,00"',
      ',F-2,09.01.2026,XYZ,"5.000,00","1.000,00","6.000,00"'
    ].join('\n');
    const alanlar = { ...parasut.fields, documentType: { column: 'Belge Türü' } };
    const sonuc = applyMapping(karisik, alanlar, {
      defaultDocumentType: 'sales_invoice',
      defaultDocumentTypeSource: 'profile_default'
    });
    expect(sonuc.documents.map((belge) => belge.documentTypeSource)).toEqual(['column', 'profile_default']);
  });
});
