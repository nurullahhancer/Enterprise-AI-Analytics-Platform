/**
 * İçerik tabanlı kolon imzaları.
 *
 * Sınıflandırıcı bugüne kadar yalnızca **kolon adlarına** bakıyordu. Adı
 * anlamlı olan dosyalarda bu yeterli; ama `kolon_1, kolon_2` gibi başlıksız
 * veya kısaltmalı dışa aktarımlarda hiçbir sinyal eşleşmiyor ve dosya "genel
 * tablo" olarak kalıyordu. Bu modül aynı soruyu **hücre değerlerinden** sorar:
 * bir kolondaki değerler IBAN mı, vergi kimlik numarası mı, EAN-13 barkod mu,
 * serbest yorum metni mi?
 *
 * Tasarım kuralları:
 * - **Deterministik ve açıklanabilir**: her imza bir kalıp veya doğrulama
 *   algoritmasıdır; olasılıksal bir model değildir, aynı veride aynı sonucu
 *   verir ve kullanıcıya gerekçe olarak gösterilebilir.
 * - **Veri dışarı çıkmaz**: tüm kontroller süreç içinde yapılır.
 * - **Yanlış pozitiften kaçınma**: 10 haneli her sayı vergi numarası değildir;
 *   VKN ve TCKN resmî sağlama (checksum) algoritmalarıyla doğrulanır. Zayıf
 *   kanıtla tür iddia etmek, hiç iddia etmemekten kötüdür.
 */

export type ValueSignature =
  | 'tax_number_vkn'
  | 'identity_number_tckn'
  | 'iban'
  | 'invoice_uuid'
  | 'currency_amount'
  | 'percentage'
  | 'barcode_ean13'
  | 'sku_code'
  | 'email'
  | 'phone_tr'
  | 'free_text'
  | 'logistics_status'
  | 'document_type_label'
  | 'rating_scale';

export interface SignatureMatch {
  signature: ValueSignature;
  /** Örneklerin kaçının kalıba uyduğu (0-1). */
  ratio: number;
  description: string;
}

/** Bir imzanın kabul edilmesi için örneklerin en az bu oranı uymalıdır. */
const MIN_RATIO = 0.7;
const MIN_SAMPLES = 3;

/**
 * Türkiye Vergi Kimlik Numarası (VKN) sağlaması.
 *
 * Resmî algoritma: ilk 9 hane üzerinden hesaplanan kontrol hanesi 10. haneye
 * eşit olmalıdır. Sağlama olmadan "10 haneli sayı" demek, sipariş numaralarını
 * da vergi numarası sayardı.
 */
export function isValidVkn(value: string): boolean {
  const digits = value.trim();
  if (!/^\d{10}$/.test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < 9; index += 1) {
    const digit = Number(digits[index]);
    const temp = (digit + (9 - index)) % 10;
    if (temp === 0) {
      sum += 9;
      continue;
    }
    sum += (temp * 2 ** (9 - index)) % 9 || 9;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(digits[9]);
}

/** Türkiye Cumhuriyeti Kimlik Numarası (TCKN) sağlaması. */
export function isValidTckn(value: string): boolean {
  const digits = value.trim();
  if (!/^[1-9]\d{10}$/.test(digits)) return false;
  const numbers = digits.split('').map(Number);
  const oddSum = numbers[0] + numbers[2] + numbers[4] + numbers[6] + numbers[8];
  const evenSum = numbers[1] + numbers[3] + numbers[5] + numbers[7];
  const tenth = (oddSum * 7 - evenSum) % 10;
  if (tenth !== numbers[9]) return false;
  const eleventh = numbers.slice(0, 10).reduce((sum, digit) => sum + digit, 0) % 10;
  return eleventh === numbers[10];
}

/** IBAN mod-97 doğrulaması (Türkiye biçimi TR + 24 hane). */
export function isValidIban(value: string): boolean {
  const compact = value.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  // 97 moduna parça parça bakılır: sayı JavaScript tam sayı sınırını aşabilir.
  let remainder = 0;
  for (const character of numeric) {
    remainder = (remainder * 10 + Number(character)) % 97;
  }
  return remainder === 1;
}

/** EAN-13 barkod kontrol hanesi. */
export function isValidEan13(value: string): boolean {
  const digits = value.trim();
  if (!/^\d{13}$/.test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < 12; index += 1) {
    sum += Number(digits[index]) * (index % 2 === 0 ? 1 : 3);
  }
  return (10 - (sum % 10)) % 10 === Number(digits[12]);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const WEB_URL_PATTERN = /^https?:\/\/\S+$/i;
const PHONE_TR_PATTERN = /^(\+?90[\s-]?)?0?5\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}$/;
const CURRENCY_PATTERN = /^[-(]?\s*(₺|tl|try|\$|usd|€|eur)?\s*\d{1,3}([.\s]\d{3})*(,\d{1,2})?\s*(₺|tl|try|\$|usd|€|eur)?\s*\)?$/i;
const CURRENCY_SYMBOL = /[₺$€]|(^|\s)(tl|try|usd|eur)(\s|$)/i;
const PERCENT_PATTERN = /^-?\d{1,3}([.,]\d+)?\s*%$|^%\s*-?\d{1,3}([.,]\d+)?$/;
const SKU_PATTERN = /^[A-Z0-9]{2,}[-_/][A-Z0-9-_/]{1,}$/i;
/** Tarih benzeri değerler SKU sayılmamalı: "2026-01-05" da bu kalıba uyuyordu. */
const DATE_LIKE_PATTERN = /^\d{2,4}[-./]\d{1,2}[-./]\d{1,4}$/;

const LOGISTICS_STATUS = new Set([
  'teslim', 'teslim edildi', 'teslimat tamamlandi', 'kargoda', 'yolda', 'dagitimda',
  'hazirlaniyor', 'iptal', 'iade', 'gecikti', 'beklemede', 'sevk edildi',
  'delivered', 'shipped', 'in transit', 'pending', 'cancelled', 'returned', 'delayed'
]);

const DOCUMENT_TYPE_LABELS = new Set([
  'satis', 'alis', 'satis faturasi', 'alis faturasi', 'gider', 'gider pusulasi',
  'tahsilat', 'tahsil fisi', 'tediye', 'tediye fisi', 'odeme', 'mahsup fisi',
  'iade faturasi', 'sales invoice', 'customer invoice', 'outgoing invoice',
  'purchase invoice', 'supplier invoice', 'vendor invoice', 'vendor bill', 'incoming invoice',
  'credit note', 'debit note', 'expense', 'expense claim', 'payment', 'collection',
  'expense voucher', 'customer payment', 'supplier payment', 'cash receipt',
  'cash payment', 'cash disbursement', 'journal entry', 'general journal',
  'accrec', 'accpay'
]);

function normalize(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface SignatureRule {
  signature: ValueSignature;
  description: string;
  test: (value: string) => boolean;
  /** Bu imza için gereken en az uyum oranı (varsayılan MIN_RATIO). */
  minRatio?: number;
}

const RULES: SignatureRule[] = [
  { signature: 'identity_number_tckn', description: 'Değerler geçerli T.C. kimlik numarası sağlamasından geçiyor', test: isValidTckn, minRatio: 0.8 },
  { signature: 'tax_number_vkn', description: 'Değerler geçerli vergi kimlik numarası (VKN) sağlamasından geçiyor', test: isValidVkn, minRatio: 0.8 },
  { signature: 'iban', description: 'Değerler IBAN biçiminde ve mod-97 doğrulamasını geçiyor', test: isValidIban, minRatio: 0.8 },
  { signature: 'invoice_uuid', description: 'Değerler e-Fatura ETTN biçiminde (UUID)', test: (value) => UUID_PATTERN.test(value.trim()) },
  { signature: 'barcode_ean13', description: 'Değerler EAN-13 barkod kontrol hanesini sağlıyor', test: isValidEan13, minRatio: 0.8 },
  { signature: 'email', description: 'Değerler e-posta adresi biçiminde', test: (value) => EMAIL_PATTERN.test(value.trim()) },
  { signature: 'phone_tr', description: 'Değerler Türkiye cep telefonu biçiminde', test: (value) => PHONE_TR_PATTERN.test(value.trim()) },
  {
    signature: 'currency_amount',
    description: 'Değerler para birimi işaretli tutar biçiminde',
    // Yalnızca sayı olması yetmez; para birimi işareti veya binlik/ondalık
    // biçimi aranır ki her sayısal kolon "parasal" sayılmasın.
    test: (value) => {
      const trimmed = value.trim();
      if (!CURRENCY_PATTERN.test(trimmed)) return false;
      if (CURRENCY_SYMBOL.test(value)) return true;
      // `0.102` gibi oranlar tek bir nokta ve üç ondalık basamak taşır;
      // bunu "102 kuruş" ya da binlik ayırıcılı para saymak yanlıştı.
      // Sembolsüz tutar imzası ancak açık bir sent kısmı veya birden
      // fazla binlik grubu varsa yeterince ayırt edicidir.
      return /\d{1,3}(?:[.\s]\d{3})+,\d{1,2}$/.test(trimmed)
        || /\d{1,3}(?:[.\s]\d{3}){2,}$/.test(trimmed);
    }
  },
  { signature: 'percentage', description: 'Değerler yüzde biçiminde', test: (value) => PERCENT_PATTERN.test(value.trim()) },
  { signature: 'logistics_status', description: 'Değerler sevkiyat/teslimat durum etiketleri', test: (value) => LOGISTICS_STATUS.has(normalize(value)) },
  { signature: 'document_type_label', description: 'Değerler muhasebe belge türü etiketleri (satış/alış/gider/tahsilat)', test: (value) => DOCUMENT_TYPE_LABELS.has(normalize(value)) },
  {
    signature: 'sku_code',
    description: 'Değerler stok kodu (SKU) biçiminde',
    // Hem rakam hem harf içermeli ve tarih olmamalı; aksi hâlde "2026-01-05"
    // gibi tarihler stok kodu sayılıyordu.
    test: (value) => {
      const trimmed = value.trim();
      return SKU_PATTERN.test(trimmed) && /\d/.test(trimmed) && /[A-Za-z]/.test(trimmed) && !DATE_LIKE_PATTERN.test(trimmed);
    }
  }
];

export interface ColumnSampleInput {
  name: string;
  sampleValues: string[];
  topValues?: Array<{ value: string; count: number }>;
  avgTextLength?: number;
  uniqueCount?: number;
}

/**
 * Bir kolonun değerlerinden imzaları çıkarır.
 *
 * Örnek sayısı azsa (3'ten az) imza üretilmez: iki değere bakıp tür iddia
 * etmek gürültüdür.
 */
export function detectColumnSignatures(column: ColumnSampleInput): SignatureMatch[] {
  const samples = [
    ...column.sampleValues,
    ...(column.topValues ?? []).map((item) => item.value)
  ]
    .map((value) => (value ?? '').trim())
    .filter((value) => value.length > 0);

  const unique = [...new Set(samples)];
  if (unique.length < MIN_SAMPLES) return [];

  const matches: SignatureMatch[] = [];
  for (const rule of RULES) {
    const hits = unique.filter((value) => rule.test(value)).length;
    const ratio = hits / unique.length;
    if (ratio >= (rule.minRatio ?? MIN_RATIO)) {
      matches.push({ signature: rule.signature, ratio: Math.round(ratio * 100) / 100, description: rule.description });
    }
  }

  // Serbest metin ayrı ele alınır: kalıpla değil uzunluk ve çeşitlilikle
  // tanınır (yorum, şikâyet, açıklama kolonları).
  const averageLength = column.avgTextLength ?? (unique.reduce((sum, value) => sum + value.length, 0) / unique.length);
  const distinctRatio = column.uniqueCount ? column.uniqueCount / Math.max(column.uniqueCount, samples.length) : 1;
  const normalizedName = normalize(column.name);
  const structuredBusinessText = /(^| )(item name|itemname|product name|productname|urun adi|urunadi|mal adi|maladi|name surname|namesurname|ad soyad|adsoyad|username|user name|category|kategori|brand|marka|address|adres|location name|lokasyon adi|region|bolge|city|sehir|town|ilce|district|mahalle|airport|airline|division|team|organization|organisation|url|uri|link|website|title|baslik)( |$)/.test(normalizedName);
  const urlRatio = unique.filter((value) => WEB_URL_PATTERN.test(value)).length / unique.length;
  if (averageLength >= 40 && distinctRatio > 0.5 && !structuredBusinessText && urlRatio < 0.7 && !matches.some((match) => match.signature === 'email')) {
    matches.push({ signature: 'free_text', ratio: 1, description: 'Değerler uzun serbest metin (yorum/açıklama) biçiminde' });
  }

  // 1-5 veya 1-10 aralığında, az sayıda farklı tam sayı: puanlama ölçeği.
  const numeric = unique.map((value) => Number(value.replace(',', '.'))).filter((value) => Number.isFinite(value));
  if (numeric.length === unique.length && numeric.length >= MIN_SAMPLES) {
    const min = numeric.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY);
    const max = numeric.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY);
    const allIntegers = numeric.every((value) => Number.isInteger(value));
    const distinct = new Set(numeric).size;
    if (allIntegers && min >= 1 && max <= 10 && distinct <= 10 && max > min) {
      matches.push({ signature: 'rating_scale', ratio: 1, description: 'Değerler 1-10 arası puanlama ölçeği' });
    }
  }

  return matches;
}

export interface DatasetSignatures {
  byColumn: Record<string, ValueSignature[]>;
  all: Set<ValueSignature>;
  descriptions: string[];
  /** İmza -> kullanıcıya gösterilecek gerekçe (hangi kolonda bulunduğu dahil). */
  descriptionBySignature: Partial<Record<ValueSignature, string>>;
}

/** Veri setindeki tüm kolonların imzalarını toplar. */
export function detectDatasetSignatures(columns: ColumnSampleInput[]): DatasetSignatures {
  const byColumn: Record<string, ValueSignature[]> = {};
  const all = new Set<ValueSignature>();
  const descriptions: string[] = [];
  const descriptionBySignature: Partial<Record<ValueSignature, string>> = {};

  for (const column of columns) {
    const matches = detectColumnSignatures(column);
    if (matches.length === 0) continue;
    byColumn[column.name] = matches.map((match) => match.signature);
    for (const match of matches) {
      all.add(match.signature);
      const line = `"${column.name}": ${match.description}`;
      if (!descriptions.includes(line)) descriptions.push(line);
      if (!descriptionBySignature[match.signature]) descriptionBySignature[match.signature] = line;
    }
  }

  return { byColumn, all, descriptions, descriptionBySignature };
}
