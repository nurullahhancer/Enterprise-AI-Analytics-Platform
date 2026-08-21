import { describe, it, expect } from 'vitest';
import { runSpecializedAnalysis } from './specialized';

/**
 * KOBİ'lerin elindeki en yaygın dosya bir SATIŞ listesidir ve çoğu zaman
 * maliyet kolonu da taşır. Sınıflandırıcı bu dosyaya "sales" dediği için
 * finansal motor hiç çalışmıyordu: kâr, marj ve KDV hesapları — yani
 * kullanıcının en çok merak ettiği sayılar — ekrana hiç gelmiyordu.
 *
 * Satış verisi finansal veri olmaktan çıkmaz. Ciro kolonu varsa finansal
 * analiz de üretilir; motor hesaplayamadığını zaten `null` döndürüp
 * nedenini yazıyor, dolayısıyla uydurma bir sayı riski yok.
 */
describe('satış verisinde finansal analiz', () => {
  const csv = [
    'Tarih,Urun,Miktar,Matrah,Maliyet',
    '05/01/2026,Kalem,10,1000,600',
    '06/01/2026,Defter,5,1000,400'
  ].join('\n');

  it('satış veri setinde de kâr ve marj hesaplanır', () => {
    const result = runSpecializedAnalysis(csv, 'sales');
    expect(result.sales).toBeTruthy();
    expect(result.financial).toBeTruthy();
    expect(result.financial?.totalRevenue).toBe(2000);
    expect(result.financial?.totalCost).toBe(1000);
    expect(result.financial?.grossMarginPct).toBe(50);
  });

  it('satış veri setinde elle girilen maliyet de uygulanır', () => {
    const eksik = [
      'Tarih,Urun,Miktar,Matrah,Maliyet',
      '05/01/2026,Kalem,10,1000,600',
      '06/01/2026,Defter,5,1000,'
    ].join('\n');

    const before = runSpecializedAnalysis(eksik, 'sales');
    expect(before.financial?.grossMarginPct).toBeNull();

    const after = runSpecializedAnalysis(eksik, 'sales', undefined, {
      manualCosts: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: 80, basis: 'unit' }]
    });
    expect(after.financial?.costDataStatus).toBe('complete');
    expect(after.financial?.grossMarginPct).toBe(50);
    expect(after.financial?.manualCostRows).toBe(1);
  });

  it('ciro kolonu olmayan satış dosyasına boş bir finansal blok iliştirmez', () => {
    // Boş bir "Finansal Analiz" bölümü göstermek, kullanıcıya hesaplanacak
    // bir şey varmış izlenimi verir; yokken hiç göstermemek doğrusudur.
    const kolonsuz = ['Tarih,Urun,Adet', '05/01/2026,Kalem,10'].join('\n');
    const result = runSpecializedAnalysis(kolonsuz, 'sales');
    expect(result.financial).toBeUndefined();
  });

  it('finansal veri setinde davranış değişmez', () => {
    const result = runSpecializedAnalysis(csv, 'financial');
    expect(result.financial?.totalRevenue).toBe(2000);
    expect(result.sales).toBeUndefined();
  });
});
