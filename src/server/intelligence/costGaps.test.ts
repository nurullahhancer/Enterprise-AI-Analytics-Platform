import { describe, it, expect } from 'vitest';
import { analyzeCostGaps } from './costGaps';

/**
 * Eksik maliyet analizinin işi ölçmek ve sormaktır — tahmin etmek değil.
 * Testler iki tarafı da korur: doğru satırları eksik sayması ve kullanıcıya
 * doldurulabilir, önceliklendirilmiş bir liste vermesi.
 */
const header = 'Tarih,Urun,Miktar,Matrah,Maliyet';

describe('eksik maliyet analizi', () => {
  it('maliyeti eksik satırları ürün bazında toplar ve ciroya göre sıralar', () => {
    const csv = [
      header,
      '05/01/2026,Kalem,10,1000,600',
      '06/01/2026,Defter,5,3000,',
      '07/01/2026,Defter,5,2000,',
      '08/01/2026,Silgi,20,500,'
    ].join('\n');

    const report = analyzeCostGaps(csv);
    expect(report.analyzable).toBe(true);
    expect(report.keyColumn).toBe('Urun');
    expect(report.missingRows).toBe(3);
    expect(report.missingRevenue).toBe(5500);
    expect(report.totalRevenueRows).toBe(4);
    // En çok ciroyu tutan önce gelmeli: kullanıcı önce onu doldurunca en çok
    // fark yaratan girişi yapmış olur.
    expect(report.items.map((item) => item.keyValue)).toEqual(['Defter', 'Silgi']);
    expect(report.items[0]).toMatchObject({ keyValue: 'Defter', rowCount: 2, revenue: 5000, quantity: 10 });
    expect(report.items[1]).toMatchObject({ keyValue: 'Silgi', rowCount: 1, revenue: 500, quantity: 20 });
  });

  it('miktar kolonu varsa birim maliyet girişi desteklenir', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,'].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.quantityColumn).toBe('Miktar');
    expect(report.supportedBasis).toEqual(['unit', 'row']);
  });

  it('miktar kolonu yoksa yalnızca satır bazlı giriş sunulur', () => {
    const csv = ['Tarih,Urun,Matrah,Maliyet', '05/01/2026,Kalem,1000,'].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.quantityColumn).toBeNull();
    expect(report.supportedBasis).toEqual(['row']);
  });

  it('bir satırın miktarı okunamıyorsa toplam miktarı bilinmiyor sayar', () => {
    // Eksik miktarı 0 saymak, birim maliyetten yanlış bir toplam üretirdi.
    const csv = [
      header,
      '05/01/2026,Kalem,10,1000,',
      '06/01/2026,Kalem,,1000,'
    ].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.items[0].rowCount).toBe(2);
    expect(report.items[0].quantity).toBeNull();
  });

  it('her satırda farklı değer taşıyan kolonu anahtar saymaz', () => {
    // Fatura no her satırda farklı: anahtar yapılsaydı kullanıcının satır
    // sayısı kadar giriş yapması gerekirdi.
    const csv = [
      'Fatura No,Urun,Matrah,Maliyet',
      'F-1,Kalem,1000,',
      'F-2,Kalem,1000,',
      'F-3,Defter,1000,'
    ].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.keyColumn).toBe('Urun');
    expect(report.candidates.map((candidate) => candidate.column)).not.toContain('Fatura No');
  });

  it('kullanıcının seçtiği kolon otomatik seçimi ezer', () => {
    const csv = [
      'Tarih,Urun,Kategori,Matrah,Maliyet',
      '05/01/2026,Kalem,Kirtasiye,1000,',
      '06/01/2026,Defter,Kirtasiye,1000,'
    ].join('\n');
    expect(analyzeCostGaps(csv).keyColumn).toBe('Urun');
    const byCategory = analyzeCostGaps(csv, [], 'Kategori');
    expect(byCategory.keyColumn).toBe('Kategori');
    expect(byCategory.items).toHaveLength(1);
    expect(byCategory.items[0]).toMatchObject({ keyValue: 'Kirtasiye', rowCount: 2, revenue: 2000 });
  });

  it('daha önce girilmiş kaydı listeye iliştirir', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,'].join('\n');
    const report = analyzeCostGaps(csv, [{
      keyColumn: 'Urun', keyValue: 'kalem', amount: 40, basis: 'unit',
      currency: null, note: null, createdBy: 'a@b.c', updatedAt: null
    }]);
    expect(report.items[0].existing?.amount).toBe(40);
  });

  it('eksik yoksa boş liste ve analiz edilebilir durum döner', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,600'].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.analyzable).toBe(true);
    expect(report.missingRows).toBe(0);
    expect(report.items).toEqual([]);
  });

  it('ciro kolonu yoksa analiz yapılamaz ve nedeni söylenir', () => {
    const csv = ['Tarih,Urun', '05/01/2026,Kalem'].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.analyzable).toBe(false);
    expect(report.reason).toContain('CIRO_KOLONU_YOK');
  });

  it('bağlanacak bir kolon yoksa uydurmaz, nedenini söyler', () => {
    const csv = ['Tarih,Matrah,Maliyet', '05/01/2026,1000,'].join('\n');
    const report = analyzeCostGaps(csv);
    expect(report.keyColumn).toBeNull();
    expect(report.reason).toContain('ANAHTAR_KOLON_YOK');
    expect(report.missingRows).toBe(1);
  });
});
