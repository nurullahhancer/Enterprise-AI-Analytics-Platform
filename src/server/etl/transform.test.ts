/**
 * ETL dönüşümünün sözleşmesi.
 *
 * Bu adımın çıktısı **kaydedilir**: yeni bir veri seti olarak yazılır ve analiz
 * kapsamına alınır, kaynak dosyalar kapsam dışına çıkarılır. Bu yüzden burada
 * yapılan bir sayı hatası kalıcıdır — ayrıştırıcı sonradan düzeltilse bile
 * kullanıcının "temizlenmiş" dosyasında yanlış sayılar durur.
 */

import { describe, expect, it } from 'vitest';
import { transformCsv } from './transform';

const INGILIZCE_ONDALIK = [
  'urun,ciro',
  'A,12.50',
  'B,8.75',
  'C,1.234',
  'D,3.400',
  'E,22.05'
].join('\n');

describe('ETL dönüşümü', () => {
  it('tip düzeltme adımı sayıları şişirmeden yeniden yazar', () => {
    // Ölçüldü: eski sürüm "1.234" değerini 1234, "3.400" değerini 3400 diye
    // kaydediyordu. Kolonda "12.50" ve "8.75" birlikte noktanın ondalık
    // olduğunu kanıtlıyor.
    const sonuc = transformCsv(INGILIZCE_ONDALIK, ['type_sync']);
    const ciroSutunu = sonuc.csv.split('\n').slice(1).map((satir) => satir.split(',')[1]);
    expect(ciroSutunu).toEqual(['12.5', '8.75', '1.234', '3.4', '22.05']);
  });

  it('Türkçe ondalık biçimini nokta ondalığa çevirirken değeri korur', () => {
    const csv = ['urun,ciro', 'A,"1.250,50"', 'B,"2.400,25"', 'C,"3.100,00"'].join('\n');
    const sonuc = transformCsv(csv, ['type_sync']);
    const ciroSutunu = sonuc.csv.split('\n').slice(1).map((satir) => satir.split(',')[1]);
    expect(ciroSutunu).toEqual(['1250.5', '2400.25', '3100']);
  });

  it('aykırı değer temizliği doğru ölçekteki sayılara göre karar verir', () => {
    // 1.234 gerçekte 1,234; 1234 sanılırsa tek başına aykırı değer olur ve
    // kullanıcının satırı sessizce silinirdi.
    const sonuc = transformCsv(INGILIZCE_ONDALIK, ['anomaly_clean']);
    expect(sonuc.removedRows).toBe(0);
    expect(sonuc.rowCount).toBe(5);
  });

  it('eksik hücreyi kolonun gerçek medyanıyla doldurur', () => {
    const csv = ['urun,ciro', 'A,12.50', 'B,8.75', 'C,', 'D,3.400', 'E,22.05'].join('\n');
    const sonuc = transformCsv(csv, ['imputation']);
    // Dolu değerler: 12,5 · 8,75 · 3,4 · 22,05 → sıralı 3,4 · 8,75 · 12,5 · 22,05
    // medyan = (8,75 + 12,5) / 2 = 10,625
    const doldurulan = sonuc.csv.split('\n')[3].split(',')[1];
    expect(Number(doldurulan)).toBeCloseTo(10.625, 3);
    expect(sonuc.filledCells).toBe(1);
  });

  it('tekrar eden gerçek işlem satırlarını kendiliğinden silmez', () => {
    const csv = ['fatura,urun,adet', '1001,A,2', '1001,A,2', '1002,B,1'].join('\n');
    const sonuc = transformCsv(csv, ['imputation', 'type_sync', 'dataset_merge']);
    expect(sonuc.rowCount).toBe(3);
    expect(sonuc.removedRows).toBe(0);
    expect(sonuc.csv.match(/1001,A,2/g)).toHaveLength(2);
  });

  it('geçersiz adım listesini reddeder', () => {
    expect(() => transformCsv(INGILIZCE_ONDALIK, [])).toThrow();
    expect(() => transformCsv(INGILIZCE_ONDALIK, ['olmayan_adim'])).toThrow();
  });

  it('aynı isimde iki kolonu reddeder', () => {
    expect(() => transformCsv('a,a\n1,2', ['type_sync'])).toThrow(/Aynı isimde/);
  });
});
