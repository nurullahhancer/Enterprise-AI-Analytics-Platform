import { parseCsvShared, normalizeLabel, columnToNumbers } from '../ml/parser';
import { canonicalHeader, matchFinancialColumns, type ManualCostRule } from './engines/financial';
import type { ManualCostEntry } from '../../lib/manualCostDb';

/**
 * "Maliyeti eksik olan ne?" sorusunu yanıtlar.
 *
 * Motor, maliyeti eksik satırlar yüzünden marjı hesaplamayı reddediyor. Bu
 * doğru ama tek başına işe yaramaz: kullanıcıya NEYİN eksik olduğunu ve
 * hangisinin önemli olduğunu söylemeden "veriniz eksik" demek, onu 5.000
 * satırlık bir dosyanın karşısında yalnız bırakır.
 *
 * Bu modül eksikleri, kullanıcının doldurabileceği en küçük listeye indirger:
 * maliyeti olmayan satırların ayrık ürün/hizmet değerleri, cirodan aldıkları
 * paya göre sıralı. Böylece en çok fark yaratan birkaç girişle marj
 * hesaplanabilir hâle gelir.
 *
 * Hiçbir maliyet TAHMİN EDİLMEZ; bu modül yalnızca ölçer ve sorar.
 */

/** Ürün/hizmet anlamına gelme ihtimali yüksek kolon adları, güçlüden zayıfa. */
const KEY_COLUMN_PATTERNS: RegExp[] = [
  /^urun(_?adi)?$/, /^mal(_?adi)?$/, /^hizmet(_?adi)?$/, /^stok(_?adi|_?kodu)?$/,
  /^product(_?name)?$/, /^item(_?name)?$/, /^sku$/,
  /^kalem$/, /^kategori$/, /^grup$/, /^category$/,
  /urun/, /stok/, /product/, /item/, /kategori/, /category/
];

/**
 * Kimlik/belge numarası çağrıştıran kolonlar anahtar olamaz: her satırda
 * farklı bir değer taşırlar, yani kullanıcının satır sayısı kadar maliyet
 * girmesi gerekirdi. Bunu yalnızca "her satır farklı" kuralıyla ayıklamak
 * küçük dosyalarda yanılır (üç satırlık bir dosyada ürün adları da farklıdır);
 * bu yüzden ad da bakılır.
 */
const IDENTIFIER_COLUMN_PATTERNS: RegExp[] = [
  /^no$/, /_no$/, /^numara/, /numarasi$/, /^id$/, /_id$/, /^kod$/, /_kodu?$/,
  /^referans/, /^ref$/, /^belge/, /^fatura/, /^evrak/, /^siparis/, /^makbuz/,
  /invoice/, /^order(_?no)?$/, /^document/, /^seri/, /^sira/
];

/** Anahtar olamayacak roller: tutar, tarih, miktar, kur, para birimi. */
const EXCLUDED_ROLES = [
  'revenueNet', 'revenueGross', 'cost', 'taxRate', 'taxAmount',
  'documentDate', 'paymentDate', 'currency', 'exchangeRate', 'quantity'
] as const;

/**
 * Bir anahtar kolonu adayı: kullanıcının maliyet gireceği liste ne kadar
 * kısaysa o kadar iyidir, ama kolon gerçekten ayırt edici olmalıdır.
 */
export interface CostKeyColumnCandidate {
  column: string;
  /** Maliyeti eksik satırlarda kaç ayrık değer var — girilecek satır sayısı. */
  distinctMissingValues: number;
  /** Adın ürün/hizmet çağrıştırıp çağrıştırmadığı. */
  namedLikeProduct: boolean;
  /**
   * Ad eşleşmesinin gücü: 0 en güçlü ("urun"), büyüdükçe zayıflar,
   * hiç eşleşmiyorsa `Number.MAX_SAFE_INTEGER`. Sıralamada önce bu bakılır:
   * "Kategori" de bir ürün kolonu gibi görünür ama "Ürün" daha kesindir ve
   * kategori başına tek maliyet girmek ürün başına girmekten daha kabadır.
   */
  nameRank: number;
}

export interface CostGapItem {
  keyValue: string;
  rowCount: number;
  /** Bu değere ait, maliyeti eksik satırların ciro toplamı. */
  revenue: number;
  /** Miktar kolonu varsa toplam miktar; yoksa null (birim maliyet uygulanamaz). */
  quantity: number | null;
  /** Varsa kullanıcının daha önce girdiği kayıt. */
  existing: ManualCostEntry | null;
}

export interface CostGapReport {
  /** Ciro kolonu bulunamadıysa analiz yapılamaz. */
  analyzable: boolean;
  reason: string | null;
  keyColumn: string | null;
  candidates: CostKeyColumnCandidate[];
  /** Miktar kolonu var mı — birim maliyet girişinin mümkün olup olmadığını belirler. */
  quantityColumn: string | null;
  /** Desteklenen giriş tabanı: miktar yoksa yalnızca satır bazlı giriş anlamlıdır. */
  supportedBasis: Array<'unit' | 'row'>;
  /** Maliyeti eksik satır sayısı ve bunların ciro toplamı. */
  missingRows: number;
  missingRevenue: number;
  totalRevenueRows: number;
  /** Doldurulacak liste, cirodan aldığı paya göre azalan sırada. */
  items: CostGapItem[];
}

const EMPTY_REPORT: CostGapReport = {
  analyzable: false,
  reason: null,
  keyColumn: null,
  candidates: [],
  quantityColumn: null,
  supportedBasis: [],
  missingRows: 0,
  missingRevenue: 0,
  totalRevenueRows: 0,
  items: []
};

function normalizedKey(value: string): string {
  return String(value ?? '').trim().toLocaleLowerCase('tr-TR');
}

/**
 * @param preferredKeyColumn Kullanıcı bir kolon seçtiyse o kullanılır; aksi
 *   hâlde en iyi aday otomatik seçilir. Otomatik seçim bir tahmin değil, bir
 *   başlangıç önerisidir ve arayüzde değiştirilebilir.
 */
export function analyzeCostGaps(
  fileContent: string,
  existingEntries: ManualCostEntry[] = [],
  preferredKeyColumn?: string | null
): CostGapReport {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return { ...EMPTY_REPORT, reason: 'VERI_YOK: Veri setinde başlık dışında satır bulunamadı.' };
  }

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(canonicalHeader);
  const body = rows.slice(1);
  const columns = matchFinancialColumns(headers);

  const revenueColumn = columns.revenueNet ?? columns.revenueGross;
  if (!revenueColumn) {
    return { ...EMPTY_REPORT, reason: 'CIRO_KOLONU_YOK: Ciro/matrah/tutar anlamına gelen bir kolon bulunamadı.' };
  }

  const columnNumbers = (index: number) => columnToNumbers(body.map((row) => row[index] ?? ''));
  const revenueValues = columnNumbers(revenueColumn.index);
  const costValues = columns.cost ? columnNumbers(columns.cost.index) : null;
  const quantityValues = columns.quantity ? columnNumbers(columns.quantity.index) : null;

  // Maliyeti eksik olan satırlar: ciro taşıyor ama maliyet hücresi boş.
  const missingRowIndexes: number[] = [];
  let missingRevenue = 0;
  let totalRevenueRows = 0;
  for (let index = 0; index < body.length; index += 1) {
    const revenue = revenueValues[index];
    if (revenue === null || revenue === 0) continue;
    totalRevenueRows += 1;
    if (costValues && costValues[index] !== null) continue;
    missingRowIndexes.push(index);
    missingRevenue += revenue;
  }

  if (missingRowIndexes.length === 0) {
    return {
      ...EMPTY_REPORT,
      analyzable: true,
      quantityColumn: columns.quantity ? rawHeaders[columns.quantity.index] ?? null : null,
      supportedBasis: columns.quantity ? ['unit', 'row'] : ['row'],
      totalRevenueRows
    };
  }

  // Aday anahtar kolonları: tutar/tarih/miktar rolü almamış, eksik satırlarda
  // birden fazla ama satır sayısından az ayrık değer üreten kolonlar. Her satırda
  // farklı bir değer taşıyan kolon (fatura no gibi) anahtar olarak işe yaramaz:
  // kullanıcının satır sayısı kadar giriş yapması gerekirdi.
  const excludedIndexes = new Set<number>();
  for (const role of EXCLUDED_ROLES) {
    const match = columns[role];
    if (match) excludedIndexes.add(match.index);
  }

  const candidates: CostKeyColumnCandidate[] = [];
  for (let index = 0; index < headers.length; index += 1) {
    if (excludedIndexes.has(index)) continue;
    const distinct = new Set<string>();
    let nonEmpty = 0;
    for (const rowIndex of missingRowIndexes) {
      const value = normalizedKey(body[rowIndex]?.[index] ?? '');
      if (!value) continue;
      nonEmpty += 1;
      distinct.add(value);
    }
    if (nonEmpty === 0 || distinct.size === 0) continue;
    if (IDENTIFIER_COLUMN_PATTERNS.some((pattern) => pattern.test(headers[index]))) continue;
    // Yeterince büyük bir örnekte her satır kendi başına bir değerse kolon
    // anahtar değildir. Küçük örneklerde bu kural yanıltıcı olduğu için
    // uygulanmaz — üç satırlık bir dosyada ürün adları da doğal olarak farklıdır.
    if (distinct.size === missingRowIndexes.length && missingRowIndexes.length >= 5) continue;
    const matchedAt = KEY_COLUMN_PATTERNS.findIndex((pattern) => pattern.test(headers[index]));
    const nameRank = matchedAt < 0 ? Number.MAX_SAFE_INTEGER : matchedAt;
    candidates.push({
      column: rawHeaders[index] ?? headers[index],
      distinctMissingValues: distinct.size,
      namedLikeProduct: nameRank < Number.MAX_SAFE_INTEGER,
      nameRank
    });
  }

  // Sıralama: ad eşleşmesi en güçlü olan önce ("Ürün" > "Kategori"), eşitlikte
  // en az giriş gerektiren. Kullanıcı arayüzden başka bir kolon seçebilir.
  candidates.sort((left, right) => {
    if (left.nameRank !== right.nameRank) return left.nameRank - right.nameRank;
    return left.distinctMissingValues - right.distinctMissingValues;
  });

  const preferredNormalized = preferredKeyColumn ? canonicalHeader(preferredKeyColumn) : null;
  const chosen = preferredNormalized
    ? candidates.find((candidate) => canonicalHeader(candidate.column) === preferredNormalized) ?? null
    : candidates[0] ?? null;

  if (!chosen) {
    return {
      ...EMPTY_REPORT,
      analyzable: true,
      reason: 'ANAHTAR_KOLON_YOK: Maliyetin bağlanabileceği bir ürün/kategori kolonu bulunamadı; ' +
        'maliyeti satır bazında girmek için dosyaya bir ürün ya da kategori kolonu ekleyin.',
      quantityColumn: columns.quantity ? rawHeaders[columns.quantity.index] ?? null : null,
      supportedBasis: columns.quantity ? ['unit', 'row'] : ['row'],
      missingRows: missingRowIndexes.length,
      missingRevenue: Math.round(missingRevenue * 100) / 100,
      totalRevenueRows,
      candidates
    };
  }

  const chosenIndex = headers.findIndex((header) => header === canonicalHeader(chosen.column));
  const existingByKey = new Map(
    existingEntries
      .filter((entry) => canonicalHeader(entry.keyColumn) === canonicalHeader(chosen.column))
      .map((entry) => [normalizedKey(entry.keyValue), entry])
  );

  const buckets = new Map<string, CostGapItem>();
  for (const rowIndex of missingRowIndexes) {
    const raw = String(body[rowIndex]?.[chosenIndex] ?? '').trim();
    const key = normalizedKey(raw);
    if (!key) continue;
    const bucket = buckets.get(key) ?? {
      keyValue: raw,
      rowCount: 0,
      revenue: 0,
      quantity: quantityValues ? 0 : null,
      existing: existingByKey.get(key) ?? null
    };
    bucket.rowCount += 1;
    bucket.revenue += revenueValues[rowIndex] ?? 0;
    if (bucket.quantity !== null && quantityValues) {
      const quantity = quantityValues[rowIndex];
      // Tek bir satırın miktarı okunamıyorsa toplam miktar bir ölçüm olmaktan
      // çıkar; eksik değeri 0 saymak yerine toplam bilinmiyor işaretlenir.
      bucket.quantity = quantity === null ? null : bucket.quantity + quantity;
    }
    buckets.set(key, bucket);
  }

  const items = [...buckets.values()]
    .map((item) => ({ ...item, revenue: Math.round(item.revenue * 100) / 100 }))
    .sort((left, right) => right.revenue - left.revenue);

  return {
    analyzable: true,
    reason: null,
    keyColumn: chosen.column,
    candidates,
    quantityColumn: columns.quantity ? rawHeaders[columns.quantity.index] ?? null : null,
    supportedBasis: columns.quantity ? ['unit', 'row'] : ['row'],
    missingRows: missingRowIndexes.length,
    missingRevenue: Math.round(missingRevenue * 100) / 100,
    totalRevenueRows,
    items
  };
}

/** Sadece başlıkları normalize etmek için dışa açılır (rota doğrulaması kullanır). */
export function normalizeHeaderName(value: string): string {
  return normalizeLabel(value).replace(/\s+/g, '_');
}

/**
 * Birden çok veri setinin kayıtlarını motora verilecek tek kural listesine
 * indirger.
 *
 * Pano birden fazla dosyayı birlikte analiz edebiliyor. Aynı ürün için iki
 * dosyada FARKLI maliyet girilmişse hangisinin geçerli olduğu bilinemez;
 * sonuncuyu almak sessizce yanlış bir marj üretirdi. Böyle kayıtlar dışarıda
 * bırakılır ve çakışma çağırana bildirilir.
 */
export function mergeManualCostRules(
  entriesByDataset: Iterable<ManualCostEntry[]>
): { rules: ManualCostRule[]; conflicts: string[] } {
  const chosen = new Map<string, ManualCostRule>();
  const conflicting = new Set<string>();

  for (const entries of entriesByDataset) {
    for (const entry of entries) {
      const key = `${canonicalHeader(entry.keyColumn)} ${normalizedKey(entry.keyValue)}`;
      const rule: ManualCostRule = {
        keyColumn: entry.keyColumn,
        keyValue: entry.keyValue,
        amount: entry.amount,
        basis: entry.basis
      };
      const existing = chosen.get(key);
      if (!existing) {
        chosen.set(key, rule);
        continue;
      }
      if (existing.basis !== rule.basis || Math.abs(existing.amount - rule.amount) > 0.005) {
        conflicting.add(key);
      }
    }
  }

  const conflicts: string[] = [];
  for (const key of conflicting) {
    const rule = chosen.get(key);
    if (rule) conflicts.push(`${rule.keyColumn}: ${rule.keyValue}`);
    chosen.delete(key);
  }

  return { rules: [...chosen.values()], conflicts: conflicts.sort() };
}

/**
 * Motora verilen kural listesinin özeti. Pano önbelleğinin anahtarına girer:
 * kullanıcı bir maliyet girdiğinde anahtar değişmezse ekran eski, maliyetsiz
 * sonucu göstermeye devam ederdi.
 */
export function manualCostFingerprint(rules: ManualCostRule[]): string {
  if (rules.length === 0) return 'mc0';
  return rules
    .map((rule) => `${canonicalHeader(rule.keyColumn)}:${normalizedKey(rule.keyValue)}:${rule.basis}:${rule.amount}`)
    .sort()
    .join('|');
}
