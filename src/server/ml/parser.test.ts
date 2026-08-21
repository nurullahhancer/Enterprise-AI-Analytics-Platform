import { describe, expect, it, beforeEach } from 'vitest';
import {
  ColumnKind,
  clearParseCache,
  inferColumnKind,
  isIdentifierHeader,
  normalizeLabel,
  parseCsv,
  parseCsvShared,
  parseFlexibleDate,
  toNumber
} from './parser';

/**
 * toNumber hızlı yolu, yavaş yolla **birebir aynı** sonucu vermek zorundadır.
 * Aşağıdaki test yavaş yolu bağımsız olarak yeniden üretir ve iki yolun geniş
 * bir girdi kümesinde ayrışmadığını kanıtlar. Hızlı yolun deseni genişletilirse
 * bu test, sessiz bir sayı bozulmasını yakalayacaktır.
 */
function slowPathToNumber(value: string): number | null {
  const withoutCurrency = value
    .trim()
    .replace(/[₺$€£¥]/g, '')
    .replace(/^(?:try|tl|usd|eur|gbp|jpy)\.?|(?:try|tl|usd|eur|gbp|jpy)\.?$/gi, '')
    .replace(/[%\s\u00A0']/g, '');

  if (/\p{L}/u.test(withoutCurrency)) return null;

  let normalized = withoutCurrency.replace(/[^0-9,.\-]/g, '');
  if (!normalized || normalized === '-' || normalized === ',' || normalized === '.') return null;

  const commaIndex = normalized.lastIndexOf(',');
  const dotIndex = normalized.lastIndexOf('.');
  if (commaIndex >= 0 && dotIndex >= 0) {
    const decimalSeparator = commaIndex > dotIndex ? ',' : '.';
    const thousandsSeparator = decimalSeparator === ',' ? '.' : ',';
    normalized = normalized
      .replace(new RegExp(`\\${thousandsSeparator}`, 'g'), '')
      .replace(decimalSeparator, '.');
  } else if (commaIndex >= 0) {
    const parts = normalized.split(',');
    normalized = parts.length > 2 || parts.at(-1)?.length === 3 ? parts.join('') : normalized.replace(',', '.');
  } else if (dotIndex >= 0) {
    const parts = normalized.split('.');
    normalized = parts.length > 2 || parts.at(-1)?.length === 3 ? parts.join('') : normalized;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

const SAMPLES = [
  '0', '1', '-1', '12', '007', '1234', '-1234', '99999999',
  '1.5', '1.50', '-1.5', '1234.56', '1234.5', '-1234.56',
  '1.234', '1.2345', '1.23456', '12.345', '-1.234',
  '1,5', '1,50', '1,234', '1,2345', '1.234,56', '1,234.56',
  '10.5', '105', '0.5', '.5', '5.', '-0.25',
  '1.000.000', '1,000,000', '1.000.000,25', '1,000,000.25',
  '₺1.234,56', '$1,234.56', '%12,5', ' 42 ', '42 ',
  'abc', '', '-', ',', '.', 'İstanbul', 'A,B', 'a.b.c', '12abc', 'TRY 500'
];

describe('toNumber — hizli yol yavas yolla ayni sonucu verir', () => {
  it.each(SAMPLES)('“%s”', (sample) => {
    expect(toNumber(sample)).toStrictEqual(slowPathToNumber(sample));
  });

  it('rastgele uretilmis sayilarda da ayrismaz', () => {
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let i = 0; i < 3000; i += 1) {
      const whole = Math.floor(rand() * 1_000_000);
      const decimals = Math.floor(rand() * 7);
      const sign = rand() < 0.2 ? '-' : '';
      const fraction = decimals === 0 ? '' : `.${String(Math.floor(rand() * 10 ** decimals)).padStart(decimals, '0')}`;
      const sample = `${sign}${whole}${fraction}`;
      expect(toNumber(sample)).toStrictEqual(slowPathToNumber(sample));
    }
  });

  it('bilinen is degerlerini dogru cevirir', () => {
    expect(toNumber('10.5')).toBe(10.5);
    expect(toNumber('1.234')).toBe(1234);
    expect(toNumber('1.234,56')).toBe(1234.56);
    expect(toNumber('-42')).toBe(-42);
    expect(toNumber('abc')).toBeNull();
  });
});

describe('normalizeLabel — ERP/API header forms', () => {
  it.each([
    ['InvoiceNumber', 'invoice number'],
    ['TotalTax', 'total tax'],
    ['GLAccount', 'gl account'],
    ['VATAmount', 'vat amount'],
    ['AmountInTransactionCurrency', 'amount in transaction currency'],
    ['Fatura_No', 'fatura no']
  ])('%s başlığını %s biçimine getirir', (raw, expected) => {
    expect(normalizeLabel(raw)).toBe(expected);
  });
});

describe('parseCsvShared', () => {
  beforeEach(() => clearParseCache());

  const csv = 'ad,tutar\nAli,"1.234,56"\nAyşe,"2.000,00"\n';

  it('parseCsv ile ayni sonucu uretir', () => {
    expect(parseCsvShared(csv)).toStrictEqual(parseCsv(csv));
  });

  it('ayni icerikte ayni nesneyi dondurur (tekrar ayristirmaz)', () => {
    const first = parseCsvShared(csv);
    const second = parseCsvShared(csv);
    expect(second).toBe(first);
  });

  it('farkli icerikte farkli sonuc dondurur', () => {
    const other = 'ad,tutar\nVeli,"9,99"\n';
    expect(parseCsvShared(other)).not.toBe(parseCsvShared(csv));
    expect(parseCsvShared(other)[1][0]).toBe('Veli');
  });

  it('onbellek temizlendikten sonra yeniden ayristirir ama ayni veriyi verir', () => {
    const first = parseCsvShared(csv);
    clearParseCache();
    const second = parseCsvShared(csv);
    expect(second).not.toBe(first);
    expect(second).toStrictEqual(first);
  });

  it('onbellek tavanini asan icerigi saklamaz ama dogru ayristirir', () => {
    // Tavan 6.000.000 karakter. Az satır + uzun hücre kullanıyoruz ki test
    // milyonlarca satır dizisi ayırmak zorunda kalmasın.
    const wide = 'x'.repeat(3_000);
    const huge = `a,b\n${`${wide},${wide}\n`.repeat(1_100)}`;
    expect(huge.length).toBeGreaterThan(6_000_000);
    const parsed = parseCsvShared(huge);
    expect(parsed[0]).toStrictEqual(['a', 'b']);
    expect(parseCsvShared(huge)).not.toBe(parsed);
  }, 30_000);
});

/**
 * inferColumnKind hem hizlandirildi hem de tarih tespiti degistirildi.
 *
 * Asagidaki referans, **kurallarin bugunku hali** ama optimize edilmemis
 * (erken cikissiz, tum degerleri tarayan) bicimde yeniden yazilmistir. Amac
 * hizlandirmanin siniflandirmayi degistirmedigini kanitlamak. Kural
 * degisikliginin kendisi ayri bir describe blogunda acikca test edilir.
 */
function referenceInferColumnKind(header: string, values: string[], numericValues: number[]): ColumnKind {
  const normalizedHeader = normalizeLabel(header);
  const nonEmptyValues = values.filter((v) => v.trim().length > 0);
  const uniqueCount = new Set(nonEmptyValues).size;
  const dateCount = nonEmptyValues.filter((v) => parseFlexibleDate(v.trim()) !== null).length;
  const numericRatio = nonEmptyValues.length === 0 ? 0 : numericValues.length / nonEmptyValues.length;
  const dateRatio = nonEmptyValues.length === 0 ? 0 : dateCount / nonEmptyValues.length;
  const currencyHint = /ciro|gelir|revenue|sales|amount|tutar|cost|maliyet|price|fiyat|₺|\$|eur|usd/.test(normalizedHeader);
  const idHint = isIdentifierHeader(header);
  const normalizedValues = new Set(nonEmptyValues.map(normalizeLabel));
  const booleanValues = normalizedValues.size > 0 && [...normalizedValues].every((value) =>
    ['0', '1', 'true', 'false', 'yes', 'no', 'evet', 'hayir'].includes(value)
  );

  if (idHint) return 'id';
  if (dateRatio >= 0.65) return 'datetime';
  if (booleanValues) return 'categorical';
  if (currencyHint && numericRatio >= 0.6) return 'currency';
  if (numericRatio >= 0.7) return 'numeric';
  if (uniqueCount <= Math.max(20, nonEmptyValues.length * 0.35)) return 'categorical';
  return 'text';
}

const COLUMN_CASES: Array<{ header: string; values: string[] }> = [
  { header: 'tutar', values: ['1.234,56', '2.000,00', '75,00', '', '9.999,99'] },
  { header: 'tarih', values: ['2026-01-05', '2026-02-11', '05.03.2026', '2026-04-01'] },
  { header: 'sehir', values: ['İstanbul', 'Ankara', 'İzmir', 'İstanbul', 'Bursa'] },
  { header: 'aktif', values: ['Evet', 'Hayır', 'evet', 'HAYIR', 'Evet'] },
  { header: 'aktif_bayrak', values: ['1', '0', '1', '1', '0'] },
  { header: 'siparis_no', values: ['SIP-1', 'SIP-2', 'SIP-3'] },
  { header: 'musteri_id', values: ['a', 'b', 'c'] },
  { header: 'aciklama', values: ['Kargo çok geç geldi', 'Ürün hasarlıydı', 'Teşekkürler', 'Fiyat yüksek'] },
  { header: 'adet', values: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] },
  { header: 'bos', values: ['', '', ''] },
  { header: 'karisik', values: ['12', 'abc', '2026-01-01', '', '-'] },
  { header: 'ciro', values: ['10.5', '105', '1.000', '2,50'] },
  { header: 'uzun_sayi', values: ['1234567890', '9876543210', '1111111111'] },
  { header: 'not', values: ['ocak', 'şubat', 'mart', 'nisan', 'mayıs', 'haziran', 'temmuz'] },
  { header: 'oran', values: ['0.12', '0.45', '0.99', '0.01'] }
];

describe('inferColumnKind — hizlandirma siniflandirmayi degistirmiyor', () => {
  it.each(COLUMN_CASES)('“$header”', ({ header, values }) => {
    const nums = values.map((v) => toNumber(v)).filter((v): v is number => v !== null);
    expect(inferColumnKind(header, values, nums)).toBe(referenceInferColumnKind(header, values, nums));
  });

  it('buyuk ve karisik kolonlarda da ayrismaz', () => {
    let seed = 99;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const pools = [
      ['Evet', 'Hayır'],
      ['İstanbul', 'Ankara', 'İzmir', 'Bursa', 'Antalya'],
      ['2026-01-05', '11.02.2026', '2026/03/09'],
      ['1.234,56', '99', '0', '-12,5'],
      ['', ' ', 'abc', '-', 'X-99']
    ];
    for (let c = 0; c < 60; c += 1) {
      const pool = pools[Math.floor(rand() * pools.length)];
      const extra = rand() < 0.3 ? pools[Math.floor(rand() * pools.length)] : [];
      const all = [...pool, ...extra];
      const values = Array.from({ length: 120 }, () => all[Math.floor(rand() * all.length)]);
      const header = ['tutar', 'tarih', 'sehir', 'durum', 'fatura no', 'aciklama'][Math.floor(rand() * 6)];
      const nums = values.map((v) => toNumber(v)).filter((v): v is number => v !== null);
      expect(inferColumnKind(header, values, nums)).toBe(referenceInferColumnKind(header, values, nums));
    }
  });
});

/**
 * Asagidakiler canli veride olculmus gercek hatalardir. Her biri once
 * kanitlanmis, sonra duzeltilmistir; testler geri gelmesini engeller.
 */
describe('tip tanima — canli veride olculmus hatalar', () => {
  const columnOf = (header: string, values: string[]) => {
    const nums = values.map((v) => toNumber(v)).filter((v): v is number => v !== null);
    return inferColumnKind(header, values, nums);
  };

  it('urun kodlari tarih sanilmaz (Date.parse("URN-100") yil -100 dondururdu)', () => {
    const values = Array.from({ length: 300 }, (_, i) => `URN-${i}`);
    expect(columnOf('urun', values)).not.toBe('datetime');
  });

  it('musteri kodlari tarih sanilmaz (Date.parse("Musteri-5") Mayis 2001 dondururdu)', () => {
    const values = Array.from({ length: 200 }, (_, i) => `Musteri-${i}`);
    expect(columnOf('musteri', values)).not.toBe('datetime');
  });

  it('temsilci adlari sayi sanilmaz (toNumber("Temsilci-17") -17 dondururdu)', () => {
    const values = Array.from({ length: 25 }, (_, i) => `Temsilci-${i}`);
    expect(toNumber('Temsilci-17')).toBeNull();
    expect(columnOf('temsilci', values)).not.toBe('numeric');
    expect(columnOf('temsilci', values)).not.toBe('currency');
  });

  it('gun 12den buyuk olan Turkce tarihler tarih sayilir', () => {
    // Date.parse("14.02.2026") NaN doner: gg.aa.yyyy, aa.gg.yyyy okunur ve
    // 14. ay yoktur. Bu yuzden gercek tarih kolonlari "numeric" olabiliyordu.
    expect(parseFlexibleDate('14.02.2026')?.getDate()).toBe(14);
    expect(parseFlexibleDate('14.02.2026')?.getMonth()).toBe(1);
    const values = ['05.01.2026', '09.01.2026', '14.02.2026', '03.03.2026', '19.03.2026'];
    expect(columnOf('Düzenleme Tarihi', values)).toBe('datetime');
  });

  it('gg.aa.yyyy Amerikan bicimi gibi okunmaz', () => {
    const date = parseFlexibleDate('05.01.2026');
    expect(date?.getDate()).toBe(5);
    expect(date?.getMonth()).toBe(0); // Ocak — Mayis degil
  });

  it('10 haneli sayilar tarih sayilmaz', () => {
    const values = ['1234567890', '9876543210', '1111111111'];
    expect(columnOf('uzun_sayi', values)).toBe('numeric');
  });

  it('para birimi etiketleri hala okunur', () => {
    expect(toNumber('₺1.234,56')).toBe(1234.56);
    expect(toNumber('1.234,56 TL')).toBe(1234.56);
    expect(toNumber('TRY 500')).toBe(500);
    expect(toNumber('$1,234.56')).toBe(1234.56);
    expect(toNumber('%12,5')).toBe(12.5);
  });

  it('takvim disi tarihleri reddeder', () => {
    expect(parseFlexibleDate('31.02.2026')).toBeNull();
    expect(parseFlexibleDate('45.13.2026')).toBeNull();
  });

  it('desteklenen diger bicimleri cozer', () => {
    expect(parseFlexibleDate('2026-01-05')?.getDate()).toBe(5);
    expect(parseFlexibleDate('2026-01-05T10:30:00Z')).toBeInstanceOf(Date);
    expect(parseFlexibleDate('15/01/2026')?.getMonth()).toBe(0);
    expect(parseFlexibleDate('5 Ocak 2026')?.getMonth()).toBe(0);
    expect(parseFlexibleDate('5 Ağustos 2026')?.getMonth()).toBe(7);
    expect(parseFlexibleDate('January 5, 2026')?.getDate()).toBe(5);
  });

  it('tarih olmayan metni tarih uretmez', () => {
    for (const junk of ['URN-100', 'Musteri-5', 'SIP-3', 'A-1', 'Bursa', 'Temsilci-17', '']) {
      expect(parseFlexibleDate(junk)).toBeNull();
    }
  });
});
