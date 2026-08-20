import { describe, expect, it } from 'vitest';
import { columnToNumbers, inferDecimalSeparator, toNumber, toNumberWithSeparator } from './parser';

/**
 * Gercek veriyle olculdu: 1.000 satirlik bir perakende dosyasinda "Total"
 * kolonunun 604 degeri uc ondalikliydi ("548.972" gibi). Deger bazinda bakinca
 * bu bir binlik ayraci da olabilir; sistem oyle varsaydi ve 322.966,75 olmasi
 * gereken ciroyu 187.716.499,64 gosterdi. Ayni kolonda dort ondalikli 234 deger
 * vardi — kanit kolonun icindeydi.
 */
describe('inferDecimalSeparator', () => {
  it('dort ondalikli deger noktayi ondalik yapar', () => {
    expect(inferDecimalSeparator(['548.9715', '80.22', '340.5255'])).toBe('dot');
  });

  it('iki ondalikli deger de noktayi ondalik yapar (binlik grubu 3 hanedir)', () => {
    expect(inferDecimalSeparator(['80.22', '15.28'])).toBe('dot');
  });

  it('turkce binlik + virgul ondalik dogru taninir', () => {
    expect(inferDecimalSeparator(['1.234,56', '2.000,00', '75,00'])).toBe('comma');
  });

  it('coklu nokta binlik demektir', () => {
    expect(inferDecimalSeparator(['1.000.000', '2.500.000'])).toBe('comma');
  });

  it('kanit yoksa karar verilmez', () => {
    expect(inferDecimalSeparator(['1000', '2000', '3000'])).toBe('unknown');
    expect(inferDecimalSeparator(['1.234', '2.500'])).toBe('unknown');
    expect(inferDecimalSeparator([])).toBe('unknown');
  });

  it('metin ve bos degerler karari bozmaz', () => {
    expect(inferDecimalSeparator(['', 'abc', '548.9715', null as unknown as string])).toBe('dot');
  });
});

describe('columnToNumbers', () => {
  it('uc ondalikli ingilizce kolonu sismeden cozer', () => {
    // Tek basina "548.972" belirsizdir; ayni kolondaki "80.22" karari verir.
    expect(columnToNumbers(['548.972', '80.22'])).toEqual([548.972, 80.22]);
    // Deger bazinda eski davranis 3 ondaligi binlik sayardi:
    expect(toNumber('548.972')).toBe(548972);
  });

  it('turkce kolonu bozmaz', () => {
    expect(columnToNumbers(['1.234,56', '2.000,00', '75,00'])).toEqual([1234.56, 2000, 75]);
  });

  it('karar verilemeyen kolonda deger bazinda davranisa doner', () => {
    expect(columnToNumbers(['1.234', '2.500'])).toEqual([1234, 2500]);
  });

  it('cozulemeyen degeri null birakir, sifir uydurmaz', () => {
    expect(columnToNumbers(['80.22', 'Temsilci-3', ''])).toEqual([80.22, null, null]);
  });

  it('para birimi ve yuzde isaretlerini korur', () => {
    expect(columnToNumbers(['₺80.22', '15.28 TL'])).toEqual([80.22, 15.28]);
  });
});

describe('toNumberWithSeparator', () => {
  it('ayrac bilindiginde tek anlamli cozer', () => {
    expect(toNumberWithSeparator('1.234', 'dot')).toBe(1.234);
    expect(toNumberWithSeparator('1.234', 'comma')).toBe(1234);
    expect(toNumberWithSeparator('1.234,56', 'comma')).toBe(1234.56);
    expect(toNumberWithSeparator('1,234.56', 'dot')).toBe(1234.56);
  });

  it('bilinmeyen ayracta toNumber ile ayni davranir', () => {
    expect(toNumberWithSeparator('1.234', 'unknown')).toBe(toNumber('1.234'));
  });

  it('harf iceren degeri reddeder', () => {
    expect(toNumberWithSeparator('URN-100', 'dot')).toBeNull();
  });
});
