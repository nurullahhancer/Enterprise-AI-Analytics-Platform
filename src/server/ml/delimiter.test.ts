import { describe, it, expect } from 'vitest';
import { parseCsv, inferDelimiter } from './parser';

/**
 * Türk KOBİ'lerinin elindeki dosyaların çoğu noktalı virgülle ayrılmıştır:
 * Windows'un Türkçe bölge ayarında liste ayıracı ";" olduğu için Excel'in
 * "CSV" çıktısı da noktalı virgül üretir; Paraşüt, Logo ve Mikro dışa
 * aktarımları da öyle. Ayıraç virgül varsayıldığında bu dosyaların tamamı
 * TEK kolon olarak okunuyor ve içe aktarma "0 belge" ile bitiyordu.
 *
 * Ayıraç kararı, ondalık ayıracı ve tarih sırası kararlarıyla aynı kuralı
 * izler: dosya başına BİR kez verilir, satır satır tahmin edilmez.
 */
describe('CSV ayıracı çıkarımı', () => {
  it('noktalı virgülle ayrılmış Türkçe dosyayı kolonlarına ayırır', () => {
    const csv = [
      'Düzenleme Tarihi;Fatura No;Müşteri;Ara Toplam;KDV;Genel Toplam',
      '05/01/2026;F-1;ABC Ltd;10.000,00;2.000,00;12.000,00',
      '12/02/2026;F-2;DEF A.Ş.;5.000,50;1.000,10;6.000,60'
    ].join('\n');

    expect(inferDelimiter(csv)).toBe(';');
    const rows = parseCsv(csv);
    expect(rows[0]).toStrictEqual(['Düzenleme Tarihi', 'Fatura No', 'Müşteri', 'Ara Toplam', 'KDV', 'Genel Toplam']);
    expect(rows[1]).toStrictEqual(['05/01/2026', 'F-1', 'ABC Ltd', '10.000,00', '2.000,00', '12.000,00']);
  });

  it('virgülle ayrılmış dosyanın davranışını değiştirmez', () => {
    const csv = 'ad,tutar\nAli,100\nVeli,200';
    expect(inferDelimiter(csv)).toBe(',');
    expect(parseCsv(csv)).toStrictEqual([
      ['ad', 'tutar'],
      ['Ali', '100'],
      ['Veli', '200']
    ]);
  });

  it('sekmeyle ayrılmış dışa aktarımı tanır', () => {
    const csv = 'ad\ttutar\tsehir\nAli\t100\tAnkara\nVeli\t200\tİzmir';
    expect(inferDelimiter(csv)).toBe('\t');
    expect(parseCsv(csv)[2]).toStrictEqual(['Veli', '200', 'İzmir']);
  });

  it('boru işaretiyle ayrılmış dışa aktarımı tanır', () => {
    const csv = 'ad|tutar|sehir\nAli|100|Ankara\nVeli|200|İzmir';
    expect(inferDelimiter(csv)).toBe('|');
    expect(parseCsv(csv)[2]).toStrictEqual(['Veli', '200', 'İzmir']);
  });

  it('noktalı virgül ayıraçlı dosyada tırnak içindeki noktalı virgülü bölmez', () => {
    const csv = 'ad;aciklama;tutar\nAli;"kalem; defter";100\nVeli;"silgi";200';
    expect(inferDelimiter(csv)).toBe(';');
    expect(parseCsv(csv)[1]).toStrictEqual(['Ali', 'kalem; defter', '100']);
  });

  it('virgül ayıraçlı dosyada metin içindeki noktalı virgüller ayıracı kaydırmaz', () => {
    // Serbest metin alanı noktalı virgül içeriyor ama başlık satırı içermiyor:
    // noktalı virgül tutarlı bir kolon sayısı üretemez, virgül üretir.
    const csv = 'ad,not\nAli,"a; b; c"\nVeli,"d; e"';
    expect(inferDelimiter(csv)).toBe(',');
    expect(parseCsv(csv)[1]).toStrictEqual(['Ali', 'a; b; c']);
  });

  it('tek kolonlu dosyada virgüle geri döner', () => {
    const csv = 'tutar\n100\n200';
    expect(inferDelimiter(csv)).toBe(',');
    expect(parseCsv(csv)).toStrictEqual([['tutar'], ['100'], ['200']]);
  });

  it('boş içerikte virgüle geri döner', () => {
    expect(inferDelimiter('')).toBe(',');
    expect(inferDelimiter('   \n  ')).toBe(',');
  });

  it('ayıraç açıkça verildiğinde çıkarım yapmaz', () => {
    const csv = 'a;b\n1;2';
    expect(parseCsv(csv, ',')).toStrictEqual([['a;b'], ['1;2']]);
  });
});
