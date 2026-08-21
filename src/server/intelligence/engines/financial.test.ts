import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeFinancialDataset } from './financial';

const fixturesDir = path.resolve(__dirname, '../__fixtures__');
const fixture = (name: string) => readFileSync(path.join(fixturesDir, name), 'utf-8');

describe('Financial Specialized Engine — temel hesaplar', () => {
  it('genel finans hareketindeki amount kolonunu ciro saymadan ozetler', () => {
    const csv = [
      'timestamp,amount,transaction_type',
      '2026-01-01,1000,sale',
      '2026-01-02,400,purchase',
      '2026-01-03,250,transfer'
    ].join('\n');
    const result = analyzeFinancialDataset(csv);

    expect(result.totalRevenue).toBe(0);
    expect(result.transactionSummary).toMatchObject({
      transactionCount: 3,
      totalProcessedAmount: 1650,
      inflowAmount: 1000,
      outflowAmount: 400,
      netFlow: null,
      directionCoveragePct: 66.7
    });
    expect(result.sourceColumns.transactionAmount).toBe('amount');
    expect(result.sourceColumns.transactionType).toBe('transaction_type');
    expect(result.warnings.some((warning) => warning.startsWith('ISLEM_YONU_KISMI'))).toBe(true);
  });

  it('muhasebe.csv icin ciroyu matrahtan, KDV yi orandan hesaplar', () => {
    const result = analyzeFinancialDataset(fixture('muhasebe.csv'));

    expect(result.totalRevenue).toBe(577000);
    expect(result.totalTaxKdv).toBe(108620);
    expect(result.revenueBasis).toBe('net_of_tax');
    expect(result.sourceColumns.revenue).toBe('matrah');
    expect(result.sourceColumns.tax).toBe('kdv_orani');
    expect(result.rowsAnalyzed).toBe(35);
    expect(result.rowsSkipped).toBe(0);
    expect(result.monthlyCashFlow.map((month) => month.month)).toEqual(['2026-01', '2026-02']);
  });

  it('turkce sayi ve tarih bicimlerini dogru okur', () => {
    const result = analyzeFinancialDataset(fixture('muhasebe_tr_format.csv'));

    // "10.000,00" gibi degerler binlik/ondalik ayraci dogru cozulerek toplanir.
    expect(result.totalRevenue).toBe(42851.9);
    expect(result.totalCost).toBe(21051.65);
    expect(result.totalTaxKdv).toBe(8570.38);
    // 05.01.2026 gibi gun.ay.yil tarihleri gercek aya duser.
    expect(result.monthlyCashFlow.map((month) => month.month)).toEqual(['2026-01', '2026-02', '2026-03']);
  });

  it('ondalik ayraci binlik ayraci sanmaz', () => {
    // Eski surum "10.5" degerini 105'e cevirip ciroyu on kat sisiriyordu.
    const result = analyzeFinancialDataset('tarih,ciro,maliyet\n2026-01-05,10.5,4.25\n2026-01-06,20.75,8.5\n');

    expect(result.totalRevenue).toBe(31.25);
    expect(result.totalCost).toBe(12.75);
    expect(result.grossProfit).toBe(18.5);
  });

  it('iade satirlarini negatif olarak toplar', () => {
    const result = analyzeFinancialDataset('tarih,ciro,maliyet\n2026-01-05,1000,600\n2026-01-06,-200,-120\n');

    expect(result.totalRevenue).toBe(800);
    expect(result.totalCost).toBe(480);
    expect(result.grossMarginPct).toBe(40);
  });
});

describe('Financial Specialized Engine — eksik veriyi uydurmaz', () => {
  it('maliyet kolonu yoksa kar ve marj null doner', () => {
    const result = analyzeFinancialDataset(fixture('muhasebe.csv'));

    // Kritik davranis: maliyet bilinmiyorken 0 varsayip %100 marj uretmek,
    // LLM'e yanlis bir gercegi kanit diye vermek olurdu.
    expect(result.totalCost).toBeNull();
    expect(result.grossProfit).toBeNull();
    expect(result.grossMarginPct).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_VERISI_YOK'))).toBe(true);
  });

  it('sabit/degisken ayrimi yoksa basabas noktasi hesaplanmaz', () => {
    const result = analyzeFinancialDataset('tarih,ciro,maliyet\n2026-01-05,1000,600\n');

    expect(result.breakEvenPoint).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('BASABAS_HESAPLANAMADI'))).toBe(true);
  });

  it('nakit mevcudu bilinmeden runway uretmez', () => {
    const result = analyzeFinancialDataset('tarih,ciro,maliyet\n2026-01-05,1000,600\n');

    expect(result.cashRunwayMonths).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('RUNWAY_HESAPLANAMADI'))).toBe(true);
  });

  it('ciro kolonu bulunamazsa bos sonuc ve gerekce doner', () => {
    const result = analyzeFinancialDataset('ad,soyad\nAli,Yilmaz\n');

    expect(result.totalRevenue).toBe(0);
    expect(result.warnings[0]).toMatch(/^CIRO_KOLONU_YOK/);
  });

  it('bos veri setinde hata firlatmaz', () => {
    const result = analyzeFinancialDataset('tarih,ciro\n');

    expect(result.totalRevenue).toBe(0);
    expect(result.monthlyCashFlow).toEqual([]);
    expect(result.warnings[0]).toMatch(/^VERI_YOK/);
  });

  it('cozumlenemeyen tarihleri aya yazmaz ve bildirir', () => {
    const result = analyzeFinancialDataset('tarih,ciro\ngecersiz-tarih,1000\n2026-01-05,500\n');

    expect(result.totalRevenue).toBe(1500);
    expect(result.monthlyCashFlow).toHaveLength(1);
    expect(result.warnings.some((warning) => warning.startsWith('TARIH_COZUMLENEMEDI'))).toBe(true);
  });

  it('sayiya cevrilemeyen ciro satirlarini atlar ve sayar', () => {
    const result = analyzeFinancialDataset('tarih,ciro\n2026-01-05,1000\n2026-01-06,bilinmiyor\n');

    expect(result.totalRevenue).toBe(1000);
    expect(result.rowsAnalyzed).toBe(1);
    expect(result.rowsSkipped).toBe(1);
    expect(result.warnings.some((warning) => warning.startsWith('SAYISAL_OLMAYAN_SATIR'))).toBe(true);
  });
});

describe('Financial Specialized Engine — KDV orani ve tutari ayrimi', () => {
  it('kdv_orani kolonunu oran olarak uygular', () => {
    const result = analyzeFinancialDataset('tarih,matrah,kdv_orani\n2026-01-05,1000,20\n');
    expect(result.totalTaxKdv).toBe(200);
  });

  it('kdv_tutari kolonunu tutar olarak alir (buyukluge bakmadan)', () => {
    // 90 TL matrah uzerindeki 18 TL KDV, buyukluk bakimindan bir oranla
    // karistirilabilir; ayrim kolon adindan yapilir.
    const result = analyzeFinancialDataset('tarih,matrah,kdv_tutari\n2026-01-05,90,18\n');
    expect(result.totalTaxKdv).toBe(18);
  });

  it('matrah + KDV net tutari vermiyorsa uyarir', () => {
    const result = analyzeFinancialDataset('tarih,matrah,kdv_tutari,net_tutar\n2026-01-05,1000,200,1500\n');
    expect(result.warnings.some((warning) => warning.startsWith('KDV_TUTARSIZ'))).toBe(true);
  });

  it('tutarli faturada uyari uretmez', () => {
    const result = analyzeFinancialDataset('tarih,matrah,kdv_tutari,net_tutar\n2026-01-05,1000,200,1200\n');
    expect(result.warnings.some((warning) => warning.startsWith('KDV_TUTARSIZ'))).toBe(false);
  });

  it('KDV kolonu yoksa vergi toplamini null birakir', () => {
    const result = analyzeFinancialDataset('tarih,ciro\n2026-01-05,1000\n');
    expect(result.totalTaxKdv).toBeNull();
  });
});

describe('Financial Specialized Engine — tahakkuk ve nakit bazi', () => {
  it('yalnizca fatura tarihi varsa tahakkuk bazi bildirir', () => {
    const result = analyzeFinancialDataset('fatura_tarihi,ciro\n2026-01-05,1000\n');

    expect(result.flowBasis).toBe('accrual');
    expect(result.sourceColumns.dateKind).toBe('document');
    expect(result.warnings.some((warning) => warning.startsWith('TAHAKKUK_BAZI'))).toBe(true);
  });

  it('tahsilat tarihi varsa nakit bazina gecer', () => {
    const result = analyzeFinancialDataset(
      'fatura_tarihi,tahsilat_tarihi,ciro\n2026-01-05,2026-03-10,1000\n'
    );

    expect(result.flowBasis).toBe('cash');
    expect(result.sourceColumns.dateKind).toBe('payment');
    // Tutar tahsil edildigi aya yazilir, kesildigi aya degil.
    expect(result.monthlyCashFlow[0].month).toBe('2026-03');
    expect(result.warnings.some((warning) => warning.startsWith('TAHAKKUK_BAZI'))).toBe(false);
  });

  it('KDV yi maliyetle toplamaz, ayri kalemde tutar', () => {
    const result = analyzeFinancialDataset('tarih,matrah,kdv_tutari,maliyet\n2026-01-05,1000,200,400\n');

    const [month] = result.monthlyCashFlow;
    expect(month.inflow).toBe(1000);
    expect(month.outflow).toBe(400);
    expect(month.tax).toBe(200);
    expect(month.net).toBe(400);
  });
});

describe('Financial Specialized Engine — basabas noktasi', () => {
  it('sabit/degisken ayrimi varsa katki payindan hesaplar', () => {
    const result = analyzeFinancialDataset(
      'tarih,ciro,maliyet,gider_turu\n2026-01-01,1000,300,Sabit\n2026-01-02,1000,400,Değişken\n'
    );

    // Katki payi orani = (2000 - 400) / 2000 = 0.8 -> 300 / 0.8 = 375
    expect(result.breakEvenPoint).toBe(375);
  });

  it('siniflanmamis maliyet varsa kismi hesap oldugunu bildirir', () => {
    const result = analyzeFinancialDataset(
      'tarih,ciro,maliyet,gider_turu\n2026-01-01,1000,300,Sabit\n2026-01-02,1000,400,Diger\n'
    );

    expect(result.breakEvenPoint).not.toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('BASABAS_KISMI'))).toBe(true);
  });
});

describe('Finansal motor: ondalık ayracı kolon bütünüyle çözülür', () => {
  // Kolon bütünü noktanın ondalık olduğunu kanıtlıyor ("12.50", "8.75").
  // Elle hesap: ciro 12,50 + 8,75 + 1,234 + 3,400 + 22,05 = 47,934
  //             maliyet 6,25 + 4,10 + 0,600 + 1,700 + 11,02 = 23,670
  const CSV = [
    'tarih,urun,ciro,maliyet',
    '2026-01-01,A,12.50,6.25',
    '2026-01-02,B,8.75,4.10',
    '2026-01-03,C,1.234,0.600',
    '2026-01-04,D,3.400,1.700',
    '2026-01-05,E,22.05,11.02'
  ].join('\n');

  it('ciro ve maliyeti şişirmeden toplar', () => {
    // Ölçüldü: satır satır okuyan sürüm ciroyu 4.677,30, maliyeti 2.321,37
    // buluyordu — 97 kat. Bu, muhasebe verisinin gösterildiği ekran.
    const sonuc = analyzeFinancialDataset(CSV);
    expect(sonuc.totalRevenue).toBeCloseTo(47.93, 2);
    expect(sonuc.totalCost).toBeCloseTo(23.67, 2);
  });

  it('kâr marjını doğru ölçekte hesaplar', () => {
    const sonuc = analyzeFinancialDataset(CSV);
    // (47,934 - 23,670) / 47,934 = %50,6
    expect(sonuc.grossMarginPct).not.toBeNull();
    expect(sonuc.grossMarginPct!).toBeCloseTo(50.6, 0);
  });

  it('Türkçe ondalık biçimini bozmaz', () => {
    const csv = [
      'tarih,ciro,maliyet',
      '2026-01-01,"1.250,50","600,25"',
      '2026-01-02,"2.400,25","1.200,00"'
    ].join('\n');
    const sonuc = analyzeFinancialDataset(csv);
    expect(sonuc.totalRevenue).toBeCloseTo(3650.75, 2);
    expect(sonuc.totalCost).toBeCloseTo(1800.25, 2);
  });
});

describe('Finansal motor: para birimi karışımı', () => {
  // Etsy/Amazon'da satan bir işletme: hem TL hem döviz satışı.
  // 1000 TRY + 1000 USD + 2000 TRY toplamı **anlamlı bir sayı değildir**.
  const KARISIK = [
    'belge_tarihi,cari_hesap,matrah,para_birimi',
    '2026-01-05,Yurtici Musteri,1000,TRY',
    '2026-01-06,Yurtdisi Musteri,1000,USD',
    '2026-01-07,Yurtici Musteri,2000,TRY'
  ].join('\n');

  it('karışık para birimini fark eder ve toplamı uydurmaz', () => {
    // Ölçüldü: eski sürüm hiçbir uyarı vermeden "4000" diyordu. Kanonik
    // biçimde `para_birimi` kolonu **vardı** ama motor ona hiç bakmıyordu.
    const sonuc = analyzeFinancialDataset(KARISIK);
    expect(sonuc.totalRevenue).toBeNull();
    expect(sonuc.warnings.some((uyari) => uyari.startsWith('KARISIK_PARA_BIRIMI'))).toBe(true);
    expect(sonuc.currencies).toEqual(['TRY', 'USD']);
  });

  it('kur kolonu varsa tek para birimine çevirip toplar', () => {
    // Kanonik biçimde `kur` alanı var; varsa dönüşüm tahmin değil, veridir.
    const csv = [
      'belge_tarihi,matrah,para_birimi,kur',
      '2026-01-05,1000,TRY,1',
      '2026-01-06,100,USD,40',
      '2026-01-07,2000,TRY,1'
    ].join('\n');
    const sonuc = analyzeFinancialDataset(csv);
    // 1000 + (100 x 40) + 2000 = 7000
    expect(sonuc.totalRevenue).toBeCloseTo(7000, 2);
    expect(sonuc.warnings.some((uyari) => uyari.startsWith('KUR_ILE_CEVRILDI'))).toBe(true);
  });

  it('tek para birimi varsa hiçbir şey değişmez', () => {
    const csv = [
      'belge_tarihi,matrah,para_birimi',
      '2026-01-05,1000,TRY',
      '2026-01-06,2000,TRY'
    ].join('\n');
    const sonuc = analyzeFinancialDataset(csv);
    expect(sonuc.totalRevenue).toBeCloseTo(3000, 2);
    expect(sonuc.currencies).toEqual(['TRY']);
    expect(sonuc.warnings.some((uyari) => uyari.startsWith('KARISIK_PARA_BIRIMI'))).toBe(false);
  });

  it('para birimi kolonu yoksa davranış değişmez', () => {
    const csv = ['tarih,ciro', '2026-01-05,1000', '2026-01-06,2000'].join('\n');
    const sonuc = analyzeFinancialDataset(csv);
    expect(sonuc.totalRevenue).toBeCloseTo(3000, 2);
    expect(sonuc.currencies).toEqual([]);
  });
});

describe('Finansal motor: varsayılmış belge türü', () => {
  // Kanonik CSV artık türün nereden geldiğini taşıyor. Ciro varsayıma
  // dayanıyorsa motor bunu söylemeli: dosya aslında bir alış listesiyse
  // rapor edilen ciro tamamen yanlıştır ve kullanıcı bunu bilmelidir.
  const VARSAYIM = [
    'belge_turu,belge_turu_kaynagi,belge_tarihi,cari_hesap,matrah',
    'satis_faturasi,varsayim,2026-01-05,ABC,10000',
    'satis_faturasi,varsayim,2026-01-09,XYZ,5000'
  ].join('\n');

  const KESIN = [
    'belge_turu,belge_turu_kaynagi,belge_tarihi,cari_hesap,matrah',
    'satis_faturasi,kolon,2026-01-05,ABC,10000',
    'satis_faturasi,kolon,2026-01-09,XYZ,5000'
  ].join('\n');

  it('varsayıma dayanan ciroyu uyarıyla bildirir', () => {
    const sonuc = analyzeFinancialDataset(VARSAYIM);
    expect(sonuc.totalRevenue).toBeCloseTo(15000, 2);
    expect(sonuc.documentTypeCertainty).toBe('assumed');
    expect(sonuc.warnings.some((u) => u.startsWith('BELGE_TURU_VARSAYIM'))).toBe(true);
  });

  it('tür veriden okunduysa uyarı üretmez', () => {
    const sonuc = analyzeFinancialDataset(KESIN);
    expect(sonuc.documentTypeCertainty).toBe('known');
    expect(sonuc.warnings.some((u) => u.startsWith('BELGE_TURU_VARSAYIM'))).toBe(false);
  });

  it('kısmen varsayım olan dosyayı kısmi olarak işaretler', () => {
    const karisik = [
      'belge_turu,belge_turu_kaynagi,belge_tarihi,cari_hesap,matrah',
      'satis_faturasi,kolon,2026-01-05,ABC,10000',
      'satis_faturasi,varsayim,2026-01-09,XYZ,5000'
    ].join('\n');
    const sonuc = analyzeFinancialDataset(karisik);
    expect(sonuc.documentTypeCertainty).toBe('partial');
    expect(sonuc.warnings.some((u) => u.startsWith('BELGE_TURU_VARSAYIM'))).toBe(true);
  });

  it('kaynak kolonu olmayan eski dosyalarda davranış değişmez', () => {
    // Geriye dönük uyum: bu kolon eklenmeden önce kaydedilmiş veri setleri.
    const eski = ['tarih,ciro', '2026-01-05,10000', '2026-01-09,5000'].join('\n');
    const sonuc = analyzeFinancialDataset(eski);
    expect(sonuc.totalRevenue).toBeCloseTo(15000, 2);
    expect(sonuc.documentTypeCertainty).toBe('unknown');
    expect(sonuc.warnings.some((u) => u.startsWith('BELGE_TURU_VARSAYIM'))).toBe(false);
  });
});
