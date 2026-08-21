import { describe, it, expect } from 'vitest';
import { analyzeFinancialDataset, type ManualCostRule } from './financial';

/**
 * Elle girilen maliyet, motorun ürettiği bir tahmin değil kullanıcının beyan
 * ettiği bir olgudur. Bu testler iki şeyi birden korur:
 *  - girilen değer gerçekten hesaba katılıyor (özelliğin işe yaraması),
 *  - girildiği sonuçta görünür kalıyor (kullanıcının kendi tahminini
 *    dosyadan ölçülmüş bir maliyet sanmaması).
 */
const header = 'Tarih,Urun,Miktar,Matrah,Maliyet';

const withCost = (rules: ManualCostRule[]) => ({ manualCosts: rules });

describe('elle girilen maliyet', () => {
  it('eksik maliyeti tamamlar ve marj hesaplanır hâle gelir', () => {
    const csv = [
      header,
      '05/01/2026,Kalem,10,1000,600',
      '06/01/2026,Defter,5,1000,'
    ].join('\n');

    // Önce: kapsam eksik, marj yok.
    const before = analyzeFinancialDataset(csv);
    expect(before.costDataStatus).toBe('partial');
    expect(before.grossMarginPct).toBeNull();

    // Kullanıcı "Defter"in birim maliyetini 80 olarak giriyor: 5 × 80 = 400.
    const after = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Defter', amount: 80, basis: 'unit' }
    ]));
    expect(after.costDataStatus).toBe('complete');
    expect(after.totalCost).toBe(1000);
    expect(after.grossProfit).toBe(1000);
    expect(after.grossMarginPct).toBe(50);
  });

  it('elle girildiğini sonuçta bildirir', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,', '06/01/2026,Defter,5,1000,'].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Kalem', amount: 40, basis: 'unit' },
      { keyColumn: 'Urun', keyValue: 'Defter', amount: 80, basis: 'unit' }
    ]));

    expect(result.costSource).toBe('manual');
    expect(result.manualCostRows).toBe(2);
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_MANUEL'))).toBe(true);
    expect(result.warnings.find((warning) => warning.startsWith('MALIYET_MANUEL'))).toContain('2');
  });

  it('dosyadan okunan maliyet elle girilen değeri ezer', () => {
    // Kullanıcı bir kez maliyet girdikten sonra gerçek muhasebe verisi
    // geldiğinde, eski giriş yeni veriyi sessizce ezmemeli.
    const csv = [header, '05/01/2026,Kalem,10,1000,600'].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Kalem', amount: 999, basis: 'row' }
    ]));

    expect(result.totalCost).toBe(600);
    expect(result.manualCostRows).toBe(0);
    expect(result.costSource).toBe('file');
  });

  it('satır bazlı giriş miktara bakmaz', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,'].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Kalem', amount: 250, basis: 'row' }
    ]));

    expect(result.totalCost).toBe(250);
    expect(result.grossMarginPct).toBe(75);
  });

  it('birim maliyet girilmiş ama miktar okunamıyorsa miktarı 1 varsaymaz', () => {
    const csv = [
      'Tarih,Urun,Matrah,Maliyet',
      '05/01/2026,Kalem,1000,'
    ].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Kalem', amount: 80, basis: 'unit' }
    ]));

    // Miktar kolonu yok: 80 × 1 = 80 diye uydurulmaz, satır maliyetsiz kalır.
    expect(result.manualCostRows).toBe(0);
    expect(result.costDataStatus).toBe('missing');
    expect(result.grossMarginPct).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_MIKTAR_YOK'))).toBe(true);
  });

  it('anahtar kolonu veri setinde yoksa uyarır ve hiçbir şey uydurmaz', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,'].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Kategori', keyValue: 'Kirtasiye', amount: 80, basis: 'unit' }
    ]));

    expect(result.manualCostRows).toBe(0);
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_ANAHTAR_KOLON_YOK'))).toBe(true);
  });

  it('büyük/küçük harf ve baştaki boşluk farkı eşleşmeyi bozmaz', () => {
    const csv = [header, '05/01/2026,  KALEM ,10,1000,'].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'urun', keyValue: 'kalem', amount: 30, basis: 'unit' }
    ]));

    expect(result.manualCostRows).toBe(1);
    expect(result.totalCost).toBe(300);
  });

  it('çelişkili iki kayıtla eşleşen satırı maliyetsiz sayar', () => {
    const csv = [
      'Tarih,Urun,Kategori,Miktar,Matrah,Maliyet',
      '05/01/2026,Kalem,Kirtasiye,10,1000,'
    ].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Kalem', amount: 30, basis: 'unit' },
      { keyColumn: 'Kategori', keyValue: 'Kirtasiye', amount: 50, basis: 'unit' }
    ]));

    expect(result.manualCostRows).toBe(0);
    expect(result.grossMarginPct).toBeNull();
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_CELISKILI'))).toBe(true);
  });

  it('kısmen elle girildiğinde kaynak "file_and_manual" olur', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,600', '06/01/2026,Defter,5,1000,'].join('\n');
    const result = analyzeFinancialDataset(csv, withCost([
      { keyColumn: 'Urun', keyValue: 'Defter', amount: 80, basis: 'unit' }
    ]));

    expect(result.costSource).toBe('file_and_manual');
    expect(result.manualCostRows).toBe(1);
  });

  it('elle giriş verilmediğinde davranış değişmez', () => {
    const csv = [header, '05/01/2026,Kalem,10,1000,600', '06/01/2026,Defter,5,1000,400'].join('\n');
    const result = analyzeFinancialDataset(csv);

    expect(result.costSource).toBe('file');
    expect(result.manualCostRows).toBe(0);
    expect(result.totalCost).toBe(1000);
    expect(result.warnings.some((warning) => warning.startsWith('MALIYET_'))).toBe(false);
  });
});
