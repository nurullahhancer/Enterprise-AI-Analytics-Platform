/**
 * Ortak para birimi / kur sözleşmesi.
 *
 * Bu modül projedeki TEK para birimi kararıdır; satış, finans, genel özet
 * (dashboard pipeline) ve tahmin bağlamı aynı sonucu almak zorundadır.
 * Daha önce genel özet kendi basit kuralını ("tüm kur değerleri sayı ise
 * çevrilebilir") kullanıyor, raporlama para birimini kuru 1 olan ilk satırdan
 * ya da alfabetik ilk koddan tahmin ediyordu. Finans motoru ise baz para
 * birimini kanıtlayamadığında toplamı kapatıyordu — iki katman aynı dosya
 * için farklı sonuçlar üretiyordu.
 *
 * Kurallar:
 * - Raporlama para birimi ancak kanıtla belirlenir: TRY varsa TRY; yoksa
 *   kuru tam olarak 1 olan tek bir kod. İlk satır ASLA baz sanılmaz.
 * - Baz para biriminde boş/eksik kur "1" kısaltmasıdır; yabancı parada kur
 *   zorunludur.
 * - Birden fazla para birimi ve kanıtlanamayan baz → birleşik toplam kapalı
 *   olur ve makinece okunabilir bir `blockReason` döner.
 */

export type CurrencyBlockReason =
  | 'MISSING_CURRENCY'
  | 'MISSING_RATE'
  | 'INVALID_RATE'
  | 'BASE_CURRENCY_UNKNOWN';

export interface CurrencyContract {
  currencies: string[];
  /** Yalnızca summable && conversionApplied durumunda dolu değildir; tek para biriminde de doğal kodunu taşır. */
  reportingCurrency: string | null;
  summable: boolean;
  conversionApplied: boolean;
  effectiveRates: Array<number | null>;
  rateColumnPresent: boolean;
  missingCurrencyRows: number[];
  missingRateRows: number[];
  invalidRateRows: number[];
  baseCurrencyAmbiguous: boolean;
  /** Toplam kapatıldıysa makinece okunabilir neden; açıkken null. */
  blockReason: CurrencyBlockReason | null;
}

/**
 * PARA BIRIMI KODUNUN SEKLI -- projedeki TEK tanim.
 *
 * NEDEN VAR: para birimi UC ayri yerde turetiliyordu (bu dosya,
 * `buildFinancialStatement`, `openItemAging`) ve UCU DE kolondaki degerin
 * para birimi olup olmadigini hic sorgulamiyordu. Kolonda tek bir deger
 * varsa o deger "raporlama para birimi" sayilip her tutarin yanina
 * basiliyordu.
 *
 * URUNDE OLCULEN SONUC (2026-09-12): gercek bir Logo "Ayrintili Fis
 * Listesi" ciktisinda fis ust bilgisi satiri `Para Birimi` kolonuna ":"
 * yaziyordu; mali ozetin HER rakami ekrana "3.800 :", "18.200 :" diye
 * basildi. Satirin kendisi `normalize.ts` icinde elendi, ama tek bir cop
 * deger yine ayni sonucu uretebilirdi -- bu, ikinci katman.
 *
 * BU BIR BEYAZ LISTE DEGILDIR ve oyle olmasi da amaclanmadi. ISO 4217
 * listesine kilitlemek Turkiye'de yaygin olan "TL"yi ve kurum ici kodlari
 * reddederdi. Amac, para birimi OLMASI IMKANSIZ degerleri (":", "04", "-",
 * "Fis No") elemek: harf disi karakter tasiyan hicbir sey kod olamaz.
 */
const PARA_BIRIMI_HARFLERI = /^[A-ZÇĞİÖŞÜ]{2,4}$/;
const PARA_BIRIMI_SEMBOLLERI = new Set(['₺', '$', '€', '£', '¥', '₽', '₹']);

/** Ham hucreyi normalize edilmis koda cevirir; kod degilse bos string doner. */
export function paraBirimiKodu(ham: unknown): string {
  const deger = String(ham ?? '').trim();
  if (!deger) return '';
  if (PARA_BIRIMI_SEMBOLLERI.has(deger)) return deger;
  const buyuk = deger.toLocaleUpperCase('tr-TR');
  return PARA_BIRIMI_HARFLERI.test(buyuk) ? buyuk : '';
}

/** Ham hucre dizisinden benzersiz, sirali ve DOGRULANMIS kod listesi. */
export function paraBirimiKodlari(hamDegerler: Iterable<unknown>): string[] {
  const kodlar = new Set<string>();
  for (const ham of hamDegerler) {
    const kod = paraBirimiKodu(ham);
    if (kod) kodlar.add(kod);
  }
  return [...kodlar].sort();
}

export function resolveCurrencyContract(
  body: string[][],
  currencyIndex: number,
  rateValues: Array<number | null> | null,
  rateIndex: number
): CurrencyContract {
  const activeRows = body.map((row, index) => ({ row, index }))
    .filter(({ row }) => row.some((cell) => Boolean(cell?.trim())));
  const rateColumnPresent = rateValues !== null;

  const blockReasonOf = (contract: Omit<CurrencyContract, 'blockReason'>): CurrencyBlockReason | null => {
    if (contract.summable) return null;
    if (contract.missingCurrencyRows.length > 0) return 'MISSING_CURRENCY';
    if (contract.missingRateRows.length > 0) return 'MISSING_RATE';
    if (contract.invalidRateRows.length > 0) return 'INVALID_RATE';
    return 'BASE_CURRENCY_UNKNOWN';
  };

  /**
   * BILGI TASIMAYAN KOLON, OLMAYAN KOLONLA AYNI SEYDIR.
   *
   * Olculdu (2026-09-12): `Para Birimi` kolonu VAR ama tum satirlarda bos
   * oldugunda sozlesme "her satirda para birimi eksik" deyip
   * `summable:false / MISSING_CURRENCY` donuyordu; ayni dosyada kolon HIC
   * olmasa `summable:true` donuyordu. Bos bir kolon eksik bilgi degil,
   * SIFIR bilgidir -- iki durum ayni davranmali. Ayni sey kolonun tamamen
   * para-birimi-olmayan degerlerle dolu oldugu durum icin de gecerli:
   * o zaman kolon esleşmesi yanlistir, iceriginden kur sonucu cikarilamaz.
   */
  const kolonBilgiTasimiyor = (): CurrencyContract => ({
    currencies: [], reportingCurrency: null, summable: true, conversionApplied: false,
    effectiveRates: body.map(() => 1), rateColumnPresent,
    missingCurrencyRows: [], missingRateRows: [], invalidRateRows: [], baseCurrencyAmbiguous: false,
    blockReason: null
  });

  if (currencyIndex < 0) return kolonBilgiTasimiyor();

  const codes = body.map((row) => paraBirimiKodu(row[currencyIndex]));
  const currencies = [...new Set(codes.filter(Boolean))].sort();
  if (currencies.length === 0) return kolonBilgiTasimiyor();
  const missingCurrencyRows = activeRows.filter(({ index }) => !codes[index]).map(({ index }) => index);

  if (currencies.length <= 1 && missingCurrencyRows.length === 0) {
    const singleCurrencyInvalidRates = rateIndex < 0 ? [] : activeRows
      .filter(({ index }) => {
        const rawRate = (body[index]?.[rateIndex] ?? '').trim();
        if (!rawRate) return false;
        const rate = rateValues?.[index] ?? null;
        return rate === null || !Number.isFinite(rate) || rate <= 0
          || (codes[index] === 'TRY' && Math.abs(rate - 1) > 1e-9);
      })
      .map(({ index }) => index);
    const contract: Omit<CurrencyContract, 'blockReason'> = {
      currencies,
      reportingCurrency: currencies[0] ?? null,
      summable: true,
      conversionApplied: false,
      effectiveRates: body.map(() => 1),
      rateColumnPresent,
      missingCurrencyRows,
      missingRateRows: [],
      invalidRateRows: singleCurrencyInvalidRates,
      baseCurrencyAmbiguous: false
    };
    return { ...contract, blockReason: blockReasonOf(contract) };
  }

  const unitRateCurrencies = [...new Set(activeRows
    .filter(({ index }) => rateValues?.[index] === 1 && codes[index])
    .map(({ index }) => codes[index]))];
  const baseCurrency = currencies.includes('TRY')
    ? 'TRY'
    : unitRateCurrencies.length === 1 ? unitRateCurrencies[0] : null;
  const baseCurrencyAmbiguous = currencies.length > 1 && baseCurrency === null;
  const missingRateRows: number[] = [];
  const invalidRateRows: number[] = [];
  const effectiveRates = body.map((_, index) => {
    const code = codes[index];
    if (!code || !baseCurrency) return null;
    const rate = rateValues?.[index] ?? null;
    const rawRate = rateIndex < 0 ? '' : (body[index]?.[rateIndex] ?? '').trim();
    if (code === baseCurrency) {
      if (rate === null && !rawRate) return 1;
      if (rate === null || !Number.isFinite(rate) || rate <= 0 || Math.abs(rate - 1) > 1e-9) {
        invalidRateRows.push(index);
        return null;
      }
      return 1;
    }
    if (!rateColumnPresent || (rate === null && !rawRate)) {
      missingRateRows.push(index);
      return null;
    }
    if (rate === null || !Number.isFinite(rate) || rate <= 0) {
      invalidRateRows.push(index);
      return null;
    }
    return rate;
  });
  const canConvert = currencies.length > 1
    && missingCurrencyRows.length === 0
    && !baseCurrencyAmbiguous
    && missingRateRows.length === 0
    && invalidRateRows.length === 0;

  const contract: Omit<CurrencyContract, 'blockReason'> = {
    currencies,
    reportingCurrency: canConvert ? baseCurrency : null,
    summable: currencies.length <= 1
      ? missingCurrencyRows.length === 0
      : canConvert,
    conversionApplied: canConvert,
    effectiveRates,
    rateColumnPresent,
    missingCurrencyRows,
    missingRateRows: [...new Set(missingRateRows)],
    invalidRateRows: [...new Set(invalidRateRows)],
    baseCurrencyAmbiguous
  };
  return { ...contract, blockReason: blockReasonOf(contract) };
}
