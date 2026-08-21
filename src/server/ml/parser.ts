/**
 * CSV parsing and data-type utilities.
 * Extracted from server.ts for modularity.
 */

/**
 * Desteklenen alan ayıraçları. Sıra önemlidir: eşit puanda önce gelen kazanır,
 * yani belirsizlikte tarihsel davranış (virgül) korunur.
 */
export const CSV_DELIMITERS = [',', ';', '\t', '|'] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];

/** Çıkarım için okunacak en fazla karakter — büyük dosyada tüm metni taramayalım. */
const DELIMITER_SAMPLE_CHARS = 64_000;
/** Çıkarım için değerlendirilecek en fazla satır. */
const DELIMITER_SAMPLE_ROWS = 20;
/** Bir adayın kabul edilmesi için satırların bu oranı aynı kolon sayısını vermeli. */
const DELIMITER_MIN_CONSISTENCY = 0.8;

/**
 * Alan ayıracını dosya başına BİR kez belirler.
 *
 * Neden çıkarım gerekiyor: Windows'un Türkçe bölge ayarında liste ayıracı
 * ";" olduğundan Excel'in "CSV" çıktısı ve Paraşüt/Logo/Mikro dışa
 * aktarımları noktalı virgülle ayrılır. Ayıraç virgül varsayıldığında bu
 * dosyalar tek kolon olarak okunuyor, tüm satırlar reddediliyordu.
 *
 * Karar, ondalık ayıracı ve tarih sırası kararlarıyla aynı disiplini izler:
 * kanıt tek bir hücrede değil kolon/dosya düzeyinde olduğu için karar da o
 * düzeyde verilir. Hiçbir aday tutarlı bir çok-kolonlu tablo üretemiyorsa
 * virgüle geri dönülür; yani mevcut virgüllü dosyaların davranışı değişmez.
 */
export function inferDelimiter(text: string): CsvDelimiter {
  const sample = text.length > DELIMITER_SAMPLE_CHARS ? text.slice(0, DELIMITER_SAMPLE_CHARS) : text;
  if (sample.trim().length === 0) return ',';

  // Örnek kırpıldıysa son satır yarım kalmış olabilir; onu puanlamaya katmayız.
  const truncated = sample.length < text.length;
  let best: CsvDelimiter = ',';
  let bestScore = 0;

  for (const candidate of CSV_DELIMITERS) {
    let rows: string[][];
    try {
      rows = parseCsvWithDelimiter(sample, candidate, DELIMITER_SAMPLE_ROWS);
    } catch {
      // Kırpılmış örnekte kapanmamış tırnak: bu aday puanlanamaz.
      continue;
    }
    if (rows.length === 0) continue;
    const fieldCount = rows[0].length;
    // Tek kolon, "bu ayıraç dosyada yok" demektir.
    if (fieldCount < 2) continue;
    const dropLast = (truncated || rows.length >= DELIMITER_SAMPLE_ROWS) && rows.length > 1;
    const judged = dropLast ? rows.slice(0, -1) : rows;
    const matching = judged.filter((row) => row.length === fieldCount).length;
    const consistency = matching / judged.length;
    if (consistency < DELIMITER_MIN_CONSISTENCY) continue;
    // Tutarlılık eşit olduğunda daha çok kolon üreten aday gerçek ayıraçtır.
    const score = consistency * fieldCount;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
}

function parseCsvWithDelimiter(text: string, delimiter: CsvDelimiter, maxRows?: number): string[][] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  const finishRow = () => {
    row.push(cell.trim());
    if (row.some((value) => value.length > 0)) rows.push(row);
    row = [];
    cell = '';
  };

  for (let index = 0; index < normalized.length; index += 1) {
    if (maxRows !== undefined && rows.length >= maxRows) break;
    const character = normalized[index];
    if (character === '"') {
      if (quoted && normalized[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === delimiter && !quoted) {
      row.push(cell.trim());
      cell = '';
    } else if (character === '\n' && !quoted) {
      finishRow();
    } else {
      cell += character;
    }
  }

  if (quoted) throw new Error('CSV dosyasında kapanmamış bir tırnak işareti var.');
  if (maxRows !== undefined && rows.length >= maxRows) return rows;
  if (cell.length > 0 || row.length > 0) finishRow();
  return rows;
}

/**
 * CSV metnini tabloya çevirir. `delimiter` verilmezse ayıraç dosyadan
 * çıkarılır (bkz. `inferDelimiter`); kanonik CSV gibi ayıracı kesin bilinen
 * yerlerde açıkça geçirilmelidir.
 */
export function parseCsv(text: string, delimiter?: CsvDelimiter): string[][] {
  return parseCsvWithDelimiter(text, delimiter ?? inferDelimiter(text));
}

/**
 * Aynı CSV içeriğini tekrar tekrar ayrıştırmayı önleyen küçük LRU önbellek.
 *
 * Neden gerekli: tek bir "/api/dashboard/dynamic" isteği veri profilini, ML
 * içgörülerini, veri seti özetini, NLP kümelerini ve alan analizini üretirken
 * **aynı** dosyayı altı-yedi kez ayrıştırıyordu. 20.000 satırlık bir dosyada
 * ayrıştırmanın tek seferi ~260 ms; toplamı saniyelerce CPU demek. Node tek
 * iş parçacığında çalıştığı için bu süre boyunca sunucu başka isteğe de yanıt
 * veremiyordu.
 *
 * SÖZLEŞME: dönen tablo **paylaşılır**. Çağıran taraf diziyi veya satırları
 * değiştirmemelidir; değiştirecekse `parseCsv` kullanmalıdır.
 */
const PARSE_CACHE_MAX_ENTRIES = 3;
const PARSE_CACHE_MAX_CHARS = 6_000_000;

const parseCache = new Map<string, string[][]>();
let parseCacheChars = 0;

export function parseCsvShared(text: string): string[][] {
  const cached = parseCache.get(text);
  if (cached) {
    // LRU: en son kullanılanı sona taşı.
    parseCache.delete(text);
    parseCache.set(text, cached);
    return cached;
  }

  const rows = parseCsv(text);

  // Çok büyük içerikleri önbelleğe almıyoruz: bellek tavanını tek dosya
  // yiyip başka hiçbir şeye yer bırakmasın.
  if (text.length > PARSE_CACHE_MAX_CHARS) return rows;

  parseCache.set(text, rows);
  parseCacheChars += text.length;

  while (parseCache.size > PARSE_CACHE_MAX_ENTRIES || parseCacheChars > PARSE_CACHE_MAX_CHARS) {
    const oldest = parseCache.keys().next();
    if (oldest.done) break;
    parseCache.delete(oldest.value);
    parseCacheChars -= oldest.value.length;
  }

  return rows;
}

/** Testler ve bellek baskısı için önbelleği boşaltır. */
export function clearParseCache(): void {
  parseCache.clear();
  parseCacheChars = 0;
}

/**
 * Ayraç belirsizliği olmayan sayılar için hızlı yol.
 *
 * "1.234" gibi bir değer Türkçe/İngilizce ayrım belirsizliği taşır (bin ayracı
 * mı, ondalık mı) ve aşağıdaki yavaş yolda çözülmelidir. Ama "1234", "-12",
 * "1234.56" ve "1234.56789" tek anlamlıdır. Veri kümelerinin ezici çoğunluğu bu
 * biçimde geldiği için dört regex + string kopyalamayı atlamak, 20.000 satırlık
 * bir dosyada yüz binlerce çağrıda ölçülebilir zaman kazandırır.
 *
 * DİKKAT: Bu desen bilerek dar tutulmuştur; yavaş yolun sonucuyla birebir aynı
 * sayıyı üretmeyen hiçbir girdi buraya eklenmemelidir (bkz. parser.test.ts).
 */
const UNAMBIGUOUS_NUMBER = /^-?\d+(?:\.(?:\d{1,2}|\d{4,}))?$/;

/** Para birimi simgeleri: değerin herhangi bir yerinde görünebilir. */
const CURRENCY_SYMBOLS = /[₺$€£¥]/g;
/**
 * Harfli para birimi kodları yalnızca **başta veya sonda** temizlenir
 * ("1.234,56 TL", "TRY 500"). Ortada geçen harfler koddur, para birimi değil,
 * ve aşağıdaki harf kontrolüne takılmalıdır.
 */
const CURRENCY_CODE_AFFIX = /^(?:try|tl|usd|eur|gbp|jpy)\.?|(?:try|tl|usd|eur|gbp|jpy)\.?$/gi;
const WHITESPACE_AND_PERCENT = /[%\s\u00A0']/g;
const CONTAINS_LETTER = /\p{L}/u;

export function toNumber(value: string | number | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (!value) return null;

  if (UNAMBIGUOUS_NUMBER.test(value)) {
    const fast = Number(value);
    return Number.isFinite(fast) ? fast : null;
  }

  const withoutCurrency = value
    .trim()
    .replace(CURRENCY_SYMBOLS, "")
    .replace(CURRENCY_CODE_AFFIX, "")
    .replace(WHITESPACE_AND_PERCENT, "");

  // Para birimi isaretleri cikarildiktan sonra hala harf varsa bu bir sayi
  // degil, bir koddur. Eskiden harfler sessizce siliniyordu: "Temsilci-17"
  // -17'ye, "URN-100" -100'e donusuyordu. Bu kolonlar "sayisal olcut" sanilip
  // panolarda toplaniyor, hatta tahmin hedefi olarak sunuluyordu.
  if (CONTAINS_LETTER.test(withoutCurrency)) return null;

  let normalized = withoutCurrency.replace(/[^0-9,.\-]/g, "");

  if (!normalized || normalized === "-" || normalized === "," || normalized === ".") return null;

  const commaIndex = normalized.lastIndexOf(",");
  const dotIndex = normalized.lastIndexOf(".");
  if (commaIndex >= 0 && dotIndex >= 0) {
    const decimalSeparator = commaIndex > dotIndex ? "," : ".";
    const thousandsSeparator = decimalSeparator === "," ? "." : ",";
    normalized = normalized
      .replace(new RegExp(`\\${thousandsSeparator}`, "g"), "")
      .replace(decimalSeparator, ".");
  } else if (commaIndex >= 0) {
    const parts = normalized.split(",");
    normalized =
      parts.length > 2 || parts.at(-1)?.length === 3
        ? parts.join("")
        : normalized.replace(",", ".");
  } else if (dotIndex >= 0) {
    const parts = normalized.split(".");
    normalized =
      parts.length > 2 || parts.at(-1)?.length === 3 ? parts.join("") : normalized;
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Bir kolonun ondalik ayracini **kolonun tamamina** bakarak belirler.
 *
 * Tek bir degere bakarak "548.972" cozulemez: 548972 (Turkce binlik) de
 * 548,972 (Ingilizce ondalik) de olabilir. Kolonun tamamina bakinca cozulur.
 *
 * Gercek veriyle olculdu: 1.000 satirlik bir perakende dosyasinda "Total"
 * kolonunun 604 degeri uc ondalikliydi. Deger bazinda "binlik ayraci" varsayimi
 * bunlari 1000 kat sisirdi ve 322.966,75 olmasi gereken ciro 187.716.499,64
 * gorundu. Ayni kolondaki 234 deger dort ondalikliydi — yani kanit kolonun
 * icindeydi, sadece bakilmiyordu.
 */
export type DecimalSeparator = 'dot' | 'comma' | 'unknown';

// Nokta ondalik KANITI: binlik grubu daima tam 3 hanedir, bu yuzden 1-2 veya
// 4+ haneli bir kesir noktadan sonra geliyorsa nokta ondalik ayracidir.
const DOT_DECIMAL_EVIDENCE = /^[^,]*\.(\d{1,2}|\d{4,})$/;
const COMMA_DECIMAL_EVIDENCE = /^[^.]*,(\d{1,2}|\d{4,})$/;
const TWO_OR_MORE_DOTS = /\..*\./;
const TWO_OR_MORE_COMMAS = /,.*,/;

export function inferDecimalSeparator(values: Iterable<string>): DecimalSeparator {
  let dotDecimal = 0;
  let commaDecimal = 0;
  for (const raw of values) {
    if (!raw) continue;
    const value = raw.trim();
    if (!value || !/\d/.test(value)) continue;

    // Hem nokta hem virgul varsa sonda gelen ondaliktir; bu zaten tek anlamli.
    const lastDot = value.lastIndexOf('.');
    const lastComma = value.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      if (lastComma > lastDot) commaDecimal += 1;
      else dotDecimal += 1;
      continue;
    }

    if (TWO_OR_MORE_DOTS.test(value)) commaDecimal += 1;      // nokta binlik ise ondalik virguldur
    else if (TWO_OR_MORE_COMMAS.test(value)) dotDecimal += 1;
    else if (DOT_DECIMAL_EVIDENCE.test(value)) dotDecimal += 1;
    else if (COMMA_DECIMAL_EVIDENCE.test(value)) commaDecimal += 1;
  }

  if (dotDecimal === 0 && commaDecimal === 0) return 'unknown';
  if (dotDecimal > 0 && commaDecimal === 0) return 'dot';
  if (commaDecimal > 0 && dotDecimal === 0) return 'comma';
  // Karisik kolon: cogunluga uyuyoruz ama esitlikte karar vermiyoruz.
  if (dotDecimal > commaDecimal * 2) return 'dot';
  if (commaDecimal > dotDecimal * 2) return 'comma';
  return 'unknown';
}

/** Ayraci bilinen bir kolondaki tek degeri cozer. */
export function toNumberWithSeparator(
  value: string | number | undefined,
  separator: DecimalSeparator
): number | null {
  if (separator === 'unknown') return toNumber(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value) return null;

  const cleaned = String(value)
    .trim()
    .replace(CURRENCY_SYMBOLS, '')
    .replace(CURRENCY_CODE_AFFIX, '')
    .replace(WHITESPACE_AND_PERCENT, '');
  if (CONTAINS_LETTER.test(cleaned)) return null;

  const thousands = separator === 'dot' ? ',' : '.';
  const normalized = cleaned
    .split(thousands).join('')
    .replace(separator === 'dot' ? '.' : ',', '.');
  if (!normalized || normalized === '-' || normalized === '.') return null;

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Bir kolonun tum degerlerini tek bir ayrac karariyla sayiya cevirir. */
export function columnToNumbers(values: string[]): Array<number | null> {
  const separator = inferDecimalSeparator(values);
  return values.map((value) => toNumberWithSeparator(value, separator));
}

export function normalizeLabel(value: string): string {
  return value
    // ERP/API exports frequently use camelCase/PascalCase instead of visible
    // separators: InvoiceNumber, TotalTax, GLAccount, VATAmount. Split both
    // ordinary word boundaries and acronym-to-word boundaries before lower
    // casing so the same vocabulary covers CSV labels and JSON-derived keys.
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function findColumn(headers: string[], candidates: string[]): number {
  const normalizedHeaders = headers.map(normalizeLabel);
  return normalizedHeaders.findIndex((header) =>
    candidates.some((candidate) => header.includes(normalizeLabel(candidate)))
  );
}

/**
 * Ay adlari (TR + EN). Anahtarlar `normalizeLabel` ciktisiyla ayni bicimde
 * tutulur; boylece "Agustos", "AGUSTOS" ve "ağustos" ayni anahtara duser.
 */
const MONTH_NAMES: Record<string, number> = {
  ocak: 1, subat: 2, mart: 3, nisan: 4, mayis: 5, haziran: 6,
  temmuz: 7, agustos: 8, eylul: 9, ekim: 10, kasim: 11, aralik: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12
};

const ISO_DATE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const LOCAL_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/;
const DAY_MONTH_YEAR_TEXT = /^(\d{1,2})\s+([\p{L}]+)\s+(\d{4})$/u;
const MONTH_DAY_YEAR_TEXT = /^([\p{L}]+)\s+(\d{1,2}),?\s+(\d{4})$/u;

const buildDate = (year: number, month: number, day: number): Date | null => {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return null;
  // 31 Subat gibi tasan tarihleri reddet: Date bunlari sessizce kaydirir.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
};

/**
 * Tarih cozumleyici. **Bilerek katidir.**
 *
 * Onceki surum, taninmayan her degeri JavaScript'in `Date.parse`'ina
 * birakiyordu. V8'in bu esnek ayristiricisi ise urun ve musteri kodlarini
 * tarih sanir: `Date.parse("URN-100")` yil -100'u, `Date.parse("Musteri-5")`
 * Mayis 2001'i dondurur. Sonucta SKU kolonlari "tarih kolonu" olarak
 * siniflaniyor, tahmin motoruna zaman ekseni diye veriliyordu. Ayni ayristirici
 * gercek Turkce tarihleri de kaciriyordu: `Date.parse("14.02.2026")` NaN'dir,
 * cunku 14 ay yoktur — deger gg.aa.yyyy degil aa.gg.yyyy okunur.
 *
 * Artik yalnizca acikca taninan bicimler kabul edilir. Taninmayan bir bicimle
 * karsilasilirsa dogru davranis, o degeri tarih saymamaktir.
 */
export function parseFlexibleDate(value: string | undefined): Date | null {
  if (!value) return null;
  const raw = value.trim();
  if (!raw) return null;

  // Sadece rakamdan olusan kisa degerler tarih degil olcuttur (adet, tutar...).
  if (!Number.isNaN(Number(raw)) && raw.length < 10) return null;

  const iso = raw.match(ISO_DATE);
  if (iso) return buildDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  if (ISO_DATETIME.test(raw)) {
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : new Date(parsed);
  }

  const local = raw.match(LOCAL_DATE);
  if (local) {
    const first = Number(local[1]);
    const second = Number(local[2]);
    const year = Number(local[3].length === 2 ? `20${local[3]}` : local[3]);
    // Iki alan da 12'den kucukse Turkce bicim varsayilir: gun once gelir.
    const day = first > 12 ? first : second > 12 ? second : first;
    const month = first > 12 ? second : second > 12 ? first : second;
    return buildDate(year, month, day);
  }

  const dayFirst = raw.match(DAY_MONTH_YEAR_TEXT);
  if (dayFirst) {
    const month = MONTH_NAMES[normalizeLabel(dayFirst[2])];
    if (month) return buildDate(Number(dayFirst[3]), month, Number(dayFirst[1]));
    return null;
  }

  const monthFirst = raw.match(MONTH_DAY_YEAR_TEXT);
  if (monthFirst) {
    const month = MONTH_NAMES[normalizeLabel(monthFirst[1])];
    if (month) return buildDate(Number(monthFirst[3]), month, Number(monthFirst[2]));
    return null;
  }

  return null;
}

/**
 * Bir tarih kolonunda gun mu once yaziliyor, ay mi.
 *
 * `unknown` "karar verilemedi" demektir; cagiran taraf urun varsayilanina
 * (Turkce icin gun-onde) doner.
 */
export type DateOrder = 'dayfirst' | 'monthfirst' | 'unknown';

/**
 * Tarih siralamasini **kolonun tamamina** bakarak belirler.
 *
 * Tek bir "05.01.2026" degeri cozulemez: 5 Ocak da 1 Mayis da olabilir. Ama
 * kolonun tamamina bakinca cozulur — bir satirda ilk bilesen 12'yi asiyorsa o
 * bilesen gundur.
 *
 * Bu, gercek veriyle olculmus bir gerekliliktir. 1000 satirlik gercek bir
 * perakende dosyasi (aa/gg/yyyy) satir satir cozuldugunde 373 tarih yanlis
 * okunuyordu: Ocak-Mart arasi uc aylik veri, on iki aya yayilmis gorunuyor,
 * gosterge panelindeki tarih araligi, aylik egilim grafigi ve tahmin serisi
 * bu uydurma aylara gore kuruluyordu. Ayni duzeltme Python tarafinda
 * (`infer_dayfirst`) zaten yapilmisti; TypeScript tarafi geride kalmisti.
 */
export function inferDateOrder(values: Iterable<string>): DateOrder {
  let firstExceeds = false;
  let secondExceeds = false;
  for (const value of values) {
    const match = String(value ?? '').trim().match(LOCAL_DATE);
    if (!match) continue;
    if (Number(match[1]) > 12) firstExceeds = true;
    if (Number(match[2]) > 12) secondExceeds = true;
    if (firstExceeds && secondExceeds) break;
  }
  // Iki bilesen de 12'yi asiyorsa kolon tutarsizdir; tek bir yorum butun
  // satirlari dogru cozemez. Karar verilemedi deyip kaybi gorunur birakiyoruz.
  if (firstExceeds && secondExceeds) return 'unknown';
  if (firstExceeds) return 'dayfirst';
  if (secondExceeds) return 'monthfirst';
  return 'unknown';
}

/** Kolon karari verilmis bir tarihi cozer. */
export function parseDateWithOrder(value: string | undefined, order: DateOrder): Date | null {
  if (order === 'unknown') return parseFlexibleDate(value);
  const raw = (value ?? '').trim();
  const local = raw.match(LOCAL_DATE);
  if (!local) return parseFlexibleDate(value);
  const first = Number(local[1]);
  const second = Number(local[2]);
  const year = Number(local[3].length === 2 ? `20${local[3]}` : local[3]);
  // Kolon karari, tek tek degerlerin gorunusunu ezer: "3/12/2019" ay-onde bir
  // kolonda 12 Mart'tir, 3 Aralik degil.
  const day = order === 'dayfirst' ? first : second;
  const month = order === 'dayfirst' ? second : first;
  return buildDate(year, month, day);
}

/** Bir tarih kolonunu tek bir karara gore cozer. */
export function columnToDates(values: string[]): Array<Date | null> {
  const order = inferDateOrder(values);
  return values.map((value) => parseDateWithOrder(value, order));
}

export function formatDateOnly(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export type ColumnKind = "numeric" | "categorical" | "datetime" | "currency" | "text" | "id";

export function isIdentifierHeader(header: string): boolean {
  const name = normalizeLabel(header);
  if (!name) return false;
  return (
    /(^| )(id|uuid|guid|key|sku|ean|iban)( |$)/.test(name) ||
    /^(user|item|order|orderdetail|address|customer|product|stock|transaction|record|employee|personnel)(id|code|key|no|number)$/.test(name) ||
    /^(username|login|kullanici adi)$/.test(name) ||
    /(^| )(kod|kodu|code|ref|referans|barkod|barcode|email|mail|telefon|phone|gsm|zip)( |$)/.test(name) ||
    /(posta kodu|postal code|tc kimlik|vergi no|vergi numarasi|tax no|tax number)/.test(name) ||
    /(siparis|order|fatura|invoice|musteri|customer|urun|product|stok|stock|islem|transaction|kayit|record|personel|employee|calisan) (no|numara|numarasi|number)$/.test(name)
  );
}

const BOOLEAN_TOKENS = new Set(['0', '1', 'true', 'false', 'yes', 'no', 'evet', 'hayir']);
const CONTAINS_DIGIT = /\d/;

export function inferColumnKind(
  header: string,
  values: string[],
  numericValues: number[]
): ColumnKind {
  // Business identifiers remain identifiers even when they repeat (for example,
  // one order ID appearing on multiple line items). They are never measures.
  // Bu kontrol başlığa bakar; değerleri hiç taramaya gerek yok.
  if (isIdentifierHeader(header)) return "id";

  const normalizedHeader = normalizeLabel(header);
  const nonEmptyValues = values.filter((v) => v.trim().length > 0);
  const distinctValues = new Set(nonEmptyValues);
  const uniqueCount = distinctValues.size;

  // Tarih tespiti icin kati cozumleyici kullanilir. Daha once burada dogrudan
  // `Date.parse` cagriliyordu; V8 "URN-100" ve "Musteri-5" gibi kodlari tarih
  // sandigi icin urun/musteri kolonlari "datetime" olarak siniflaniyordu.
  // Rakam icermeyen hicbir deger tarih olamaz; o degerleri hic cozumlemiyoruz.
  let dateCount = 0;
  for (const value of nonEmptyValues) {
    const trimmed = value.trim();
    if (!CONTAINS_DIGIT.test(trimmed)) continue;
    if (parseFlexibleDate(trimmed) !== null) dateCount += 1;
  }

  const numericRatio =
    nonEmptyValues.length === 0 ? 0 : numericValues.length / nonEmptyValues.length;
  const dateRatio = nonEmptyValues.length === 0 ? 0 : dateCount / nonEmptyValues.length;
  const currencyHint =
    /ciro|gelir|revenue|sales|amount|tutar|cost|maliyet|price|fiyat|₺|\$|eur|usd/.test(
      normalizedHeader
    );

  // Tekil değerler üzerinde ve ilk uyumsuzlukta durarak ilerliyoruz: 20.000
  // satırlık bir müşteri kolonunda tek bir normalizeLabel çağrısı yetiyor.
  let booleanValues = uniqueCount > 0;
  if (booleanValues) {
    for (const value of distinctValues) {
      if (!BOOLEAN_TOKENS.has(normalizeLabel(value))) {
        booleanValues = false;
        break;
      }
    }
  }

  if (dateRatio >= 0.65) return "datetime";
  if (booleanValues) return "categorical";
  if (currencyHint && numericRatio >= 0.6) return "currency";
  if (numericRatio >= 0.7) return "numeric";
  if (uniqueCount <= Math.max(20, nonEmptyValues.length * 0.35)) return "categorical";
  return "text";
}
