import { describe, it, expect } from 'vitest';
import { analyzeFinancialDataset } from './financial';

/**
 * Maliyet kolonunun VAR olması, maliyetin BİLİNDİĞİ anlamına gelmez.
 *
 * KOBİ dosyalarında maliyet kolonu tipik olarak kısmen doludur: ürünlü
 * satırlarda alış fiyatı girilmiş, hizmet satırlarında boş bırakılmıştır.
 * Boş hücreyi 0 sayan bir toplam, maliyeti olduğundan düşük gösterir ve
 * brüt marjı yukarı şişirir — üstelik hiçbir uyarı vermeden. Marj, fiyat
 * ve iskonto kararlarının dayanağı olduğu için bu, sessiz ve pahalı bir
 * hatadır.
 *
 * Kural: marj yalnızca maliyet TAM olduğunda hesaplanır. Kısmi kapsamda
 * "hesaplayamıyorum" demek, güvenle yanlış bir sayı vermekten iyidir.
 */
const header = 'belge_turu,belge_no,belge_tarihi,cari_hesap,matrah,maliyet';

describe('Maliyet kapsamı (cost_data_status)', () => {
  it('maliyet tam olduğunda marjı hesaplar ve durumu "complete" bildirir', () => {
    const csv = [
      header,
      'satis_faturasi,F-1,2026-01-05,ABC,1000,600',
      'satis_faturasi,F-2,2026-01-06,DEF,1000,400'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('complete');
    expect(result.costCoveragePct).toBe(100);
    expect(result.totalCost).toBe(1000);
    expect(result.grossProfit).toBe(1000);
    expect(result.grossMarginPct).toBe(50);
  });

  it('maliyet kısmen boşken marjı hesaplamaz, kapsamı bildirir', () => {
    // 2000 ciro; yalnızca birinci satırın maliyeti (600) biliniyor.
    // Boş hücre 0 sayılsaydı marj %70 çıkardı — gerçekte bilinmiyor.
    const csv = [
      header,
      'satis_faturasi,F-1,2026-01-05,ABC,1000,600',
      'satis_faturasi,F-2,2026-01-06,DEF,1000,'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('partial');
    expect(result.costCoveragePct).toBe(50);
    expect(result.grossProfit).toBeNull();
    expect(result.grossMarginPct).toBeNull();
    expect(result.totalCost).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_KISMI'))).toBe(true);
    // Uyarı kaç satırın eksik olduğunu söylemeli ki kullanıcı düzeltebilsin.
    expect(result.warnings.find((warning) => warning.startsWith('MALIYET_KISMI'))).toContain('1');
  });

  it('maliyet kolonu hiç yoksa durum "missing" olur', () => {
    const csv = [
      'belge_turu,belge_no,belge_tarihi,cari_hesap,matrah',
      'satis_faturasi,F-1,2026-01-05,ABC,1000'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('missing');
    expect(result.costCoveragePct).toBe(0);
    expect(result.totalCost).toBeNull();
    expect(result.grossMarginPct).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_VERISI_YOK'))).toBe(true);
  });

  it('maliyet kolonu var ama tüm hücreleri boşsa durum "missing" olur', () => {
    const csv = [
      header,
      'satis_faturasi,F-1,2026-01-05,ABC,1000,',
      'satis_faturasi,F-2,2026-01-06,DEF,1000,'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('missing');
    expect(result.costCoveragePct).toBe(0);
    expect(result.grossMarginPct).toBeNull();
  });

  it('kısmi maliyette başabaş noktası da hesaplanmaz', () => {
    const csv = [
      'belge_turu,belge_no,belge_tarihi,cari_hesap,matrah,maliyet,gider_turu',
      'satis_faturasi,F-1,2026-01-05,ABC,1000,600,sabit',
      'satis_faturasi,F-2,2026-01-06,DEF,1000,,degisken'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('partial');
    expect(result.breakEvenPoint).toBeNull();
  });

  it('defter şeklinde satış satırının boş maliyeti eksiklik sayılmaz', () => {
    // Kanonik muhasebe verisi: satış belgesi ciroyu, alış belgesi maliyeti
    // doldurur; ikisi AYRI satırlardadır. Satış satırının maliyetinin boş
    // olması tasarım gereğidir — "eksik veri" diye marjı gizlemek, doğru
    // çalışan muhasebe aktarımlarını bozardı.
    const csv = [
      header,
      'satis_faturasi,F-1,2026-01-05,ABC,1000,',
      'satis_faturasi,F-2,2026-01-06,DEF,1000,',
      'alis_faturasi,A-1,2026-01-07,Tedarik,0,600',
      'gider,G-1,2026-01-08,Kira,0,200'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('complete');
    expect(result.totalRevenue).toBe(2000);
    expect(result.totalCost).toBe(800);
    expect(result.grossProfit).toBe(1200);
    expect(result.grossMarginPct).toBe(60);
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_KISMI'))).toBe(false);
  });

  it('karma dosyada ciro satırlarının maliyet kapsamı ölçülür', () => {
    // Bazı satırlar hem ciro hem maliyet taşıyor (kalem şekli) — bu dosyada
    // ciro taşıyıp maliyeti boş kalan satır gerçekten eksiktir.
    const csv = [
      header,
      'satis_faturasi,F-1,2026-01-05,ABC,1000,600',
      'satis_faturasi,F-2,2026-01-06,DEF,1000,',
      'gider,G-1,2026-01-08,Kira,0,200'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    expect(result.costDataStatus).toBe('partial');
    expect(result.costCoveragePct).toBe(50);
    expect(result.grossMarginPct).toBeNull();
  });

  it('aylık akışta maliyeti bilinmeyen ay için gider sıfır gibi gösterilmez', () => {
    const csv = [
      header,
      'satis_faturasi,F-1,2026-01-05,ABC,1000,600',
      'satis_faturasi,F-2,2026-02-06,DEF,1000,'
    ].join('\n');

    const result = analyzeFinancialDataset(csv);
    // Kısmi kapsamda toplanmış gider gösterilmez; aylık akışın "outflow"
    // alanı da bir ölçüm değil, eksik veriden türemiş bir sayı olurdu.
    expect(result.costDataStatus).toBe('partial');
    const subat = result.monthlyCashFlow.find((month) => month.month === '2026-02');
    expect(subat?.outflow).toBeNull();
  });
});
