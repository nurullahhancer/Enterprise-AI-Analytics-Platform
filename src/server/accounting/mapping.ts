/**
 * Eşleme motoru: herhangi bir muhasebe programının export'unu kanonik belge
 * modeline çevirir.
 *
 * Tasarım kararı: program başına istemci yazmak yerine **alan eşlemesi** veri
 * olarak tutulur. Bir müşteri Mikro, diğeri Paraşüt kullanıyorsa fark kodda
 * değil, seçtikleri şablondadır. Şablon tutmayan bir export'ta kullanıcı
 * eşlemeyi elle düzeltir ve o eşleme saklanabilir.
 *
 * Motor sessizce tahmin etmez: çevrilemeyen her hücre, eksik her zorunlu alan
 * ve tutarsız her KDV satırı `MappingIssue` olarak raporlanır. Kullanıcı içe
 * aktarmadan önce ne kaybettiğini görür.
 */

import { parseCsv, normalizeLabel, toNumber, toNumberWithSeparator, inferDecimalSeparator, DecimalSeparator, inferDateOrder, DateOrder, parseDateWithOrder } from '../ml/parser';
import {
  CanonicalDocument,
  CanonicalField,
  CANONICAL_FIELDS,
  DocumentType,
  DOCUMENT_TYPES
} from './canonical';

export type FieldTransform = 'text' | 'number' | 'date' | 'percent' | 'documentType' | 'costType';

export interface FieldRule {
  /** Kaynak dosyadaki kolon başlığı (normalize edilerek eşleştirilir). */
  column?: string;
  /** Kolon yoksa kullanılacak sabit değer (ör. tüm dosya satış faturasıysa). */
  constant?: string;
  transform?: FieldTransform;
  /** Değeri işaret olarak ters çevir (bazı programlar alışları negatif yazar). */
  negate?: boolean;
}

export type FieldMap = Partial<Record<CanonicalField, FieldRule>>;

export interface MappingProfile {
  key: string;
  label: string;
  /** Hangi programın export'u için hazırlandığı — arayüzde gösterilir. */
  vendor: string;
  description: string;
  fields: FieldMap;
}

export type IssueSeverity = 'error' | 'warning';

export interface MappingIssue {
  row: number | null;
  field: CanonicalField | null;
  code: string;
  message: string;
  severity: IssueSeverity;
}

/**
 * Belge türünün nereden geldiği.
 *
 * `profile_default` en riskli durumdur: veri türü söylemiyor, şablonun
 * varsayılanı söylüyor. Aynı başlıklara sahip bir **alış** listesi satış
 * şablonuna uyduğunda tutar sessizce ciroya yazılabilir; bu yüzden kaynak
 * ayrıca raporlanır ve çağıranlar buna göre davranır.
 */
export type DocumentTypeSource = 'column' | 'explicit' | 'profile_default' | 'none';

export interface MappingResult {
  documents: CanonicalDocument[];
  issues: MappingIssue[];
  documentTypeSource: DocumentTypeSource;
  /** Eşlenen kanonik alan -> kaynak kolon (ham başlık). */
  resolvedColumns: Partial<Record<CanonicalField, string>>;
  unmappedColumns: string[];
  rowsRead: number;
  rowsImported: number;
  rowsRejected: number;
}

const MAX_ISSUES = 200;

function canonicalHeader(raw: string): string {
  return normalizeLabel(raw).replace(/\s+/g, '_');
}

const DOCUMENT_TYPE_PATTERNS: Array<{ type: DocumentType; pattern: RegExp }> = [
  { type: 'sales_invoice', pattern: /satis|satış|sales|giden_fatura|cikis|çıkış|out(going)?_invoice|gelir/i },
  { type: 'purchase_invoice', pattern: /alis|alış|purchase|gelen_fatura|giris|giriş|in(coming)?_invoice|tedarik/i },
  { type: 'expense', pattern: /gider|masraf|expense|harcama/i },
  { type: 'payment_in', pattern: /tahsilat|collection|payment_in|gelen_odeme|gelen_ödeme/i },
  { type: 'payment_out', pattern: /odeme|ödeme|payment_out|giden_odeme|giden_ödeme/i }
];

function parseDocumentType(raw: string | undefined): DocumentType | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  if ((DOCUMENT_TYPES as readonly string[]).includes(value)) return value as DocumentType;
  for (const { type, pattern } of DOCUMENT_TYPE_PATTERNS) {
    if (pattern.test(value)) return type;
  }
  return null;
}

function parseCostType(raw: string | undefined): 'sabit' | 'degisken' | null {
  if (!raw) return null;
  const value = normalizeLabel(raw);
  if (/sabit|fixed/.test(value)) return 'sabit';
  if (/degisken|variable/.test(value)) return 'degisken';
  return null;
}

function isoDate(raw: string | undefined, order: DateOrder = 'unknown'): string | null {
  const date = parseDateWithOrder(raw, order);
  if (!date) return null;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Kanonik alan -> beklenen dönüşüm. Şablon belirtmezse bu kullanılır. */
const DEFAULT_TRANSFORM: Record<CanonicalField, FieldTransform> = {
  documentType: 'documentType',
  documentNo: 'text',
  documentDate: 'date',
  dueDate: 'date',
  paymentDate: 'date',
  counterparty: 'text',
  taxNumber: 'text',
  description: 'text',
  accountCode: 'text',
  category: 'text',
  costType: 'costType',
  currency: 'text',
  exchangeRate: 'number',
  netAmount: 'number',
  taxRate: 'percent',
  taxAmount: 'number',
  grossAmount: 'number'
};

/**
 * Başlıklardan otomatik eşleme önerir. Şablon tutmayan bir dosyada bile
 * çoğu alan kendiliğinden bulunur; kullanıcı yalnızca kalanı düzeltir.
 */
const AUTO_PATTERNS: Array<{ field: CanonicalField; patterns: RegExp[] }> = [
  { field: 'paymentDate', patterns: [/^tahsilat_?tarihi?$/, /^odeme_?tarihi?$/, /^payment_?date$/, /^paid_?at$/] },
  { field: 'dueDate', patterns: [/^vade_?tarihi?$/, /^vade$/, /^due_?date$/] },
  // Belge tarihi en sona genel bir kalıpla düşer: vade ve tahsilat tarihleri
  // yukarıda zaten sahiplenildiği için "tarih" içeren kalan kolon belge
  // tarihidir. Programlar bunu "Düzenleme/Tanzim/Kayıt Tarihi" gibi çok farklı
  // adlarla yazıyor; tek tek saymak yerine kalanı almak daha dayanıklı.
  {
    field: 'documentDate',
    patterns: [
      /^belge_?tarihi?$/, /^fatura_?tarihi?$/, /^duzenleme_?tarihi?$/, /^tanzim_?tarihi?$/,
      /^kayit_?tarihi?$/, /^islem_?tarihi?$/, /^evrak_?tarihi?$/, /^fis_?tarihi?$/,
      /^tarih$/, /^date$/, /^issue_?date$/, /tarih/, /date/
    ]
  },
  { field: 'documentNo', patterns: [/^belge_?no(su)?$/, /^fatura_?no(su)?$/, /^evrak_?no(su)?$/, /^invoice_?(no|number)$/, /^document_?no$/] },
  { field: 'documentType', patterns: [/^belge_?turu$/, /^fatura_?turu$/, /^islem_?turu$/, /^tur$/, /^type$/, /^document_?type$/] },
  { field: 'counterparty', patterns: [/^cari_?(hesap|unvan|adi|ad)$/, /^musteri(_adi)?$/, /^tedarikci(_adi)?$/, /^unvan$/, /^contact(_name)?$/, /^customer(_name)?$/, /^supplier(_name)?$/] },
  { field: 'taxNumber', patterns: [/^vergi_?(no|numarasi|kimlik_?no)$/, /^vkn$/, /^tckn$/, /^tax_?(no|number|id)$/] },
  { field: 'taxRate', patterns: [/^kdv_?orani?$/, /^vergi_?orani?$/, /^tax_?rate$/, /^kdv_?yuzde$/] },
  { field: 'taxAmount', patterns: [/^kdv_?tutari?$/, /^vergi_?tutari?$/, /^tax_?amount$/, /^kdv$/, /^vat$/] },
  { field: 'netAmount', patterns: [/^matrah$/, /^kdv_?haric_?(tutar|toplam)$/, /^net_?matrah$/, /^ara_?toplam$/, /^subtotal$/, /^net_?amount$/] },
  { field: 'grossAmount', patterns: [/^genel_?toplam$/, /^net_?tutar$/, /^toplam_?tutar$/, /^kdv_?dahil_?(tutar|toplam)$/, /^total(_amount)?$/, /^gross_?amount$/, /^tutar$/] },
  { field: 'accountCode', patterns: [/^hesap_?(kodu|no)$/, /^muhasebe_?kodu$/, /^account_?code$/] },
  { field: 'category', patterns: [/^kategori$/, /^gider_?kategorisi$/, /^category$/, /^grup$/] },
  { field: 'costType', patterns: [/^gider_?turu$/, /^maliyet_?turu$/, /^cost_?type$/] },
  { field: 'currency', patterns: [/^para_?birimi$/, /^doviz(_cinsi)?$/, /^currency$/] },
  { field: 'exchangeRate', patterns: [/^kur$/, /^doviz_?kuru$/, /^exchange_?rate$/] },
  { field: 'description', patterns: [/^aciklama$/, /^izahat$/, /^description$/, /^note(s)?$/] }
];

export function autoDetectMapping(headers: string[]): FieldMap {
  const normalized = headers.map(canonicalHeader);
  const taken = new Set<number>();
  const fields: FieldMap = {};

  for (const { field, patterns } of AUTO_PATTERNS) {
    for (const pattern of patterns) {
      const index = normalized.findIndex((header, position) => !taken.has(position) && pattern.test(header));
      if (index !== -1) {
        fields[field] = { column: headers[index], transform: DEFAULT_TRANSFORM[field] };
        taken.add(index);
        break;
      }
    }
  }
  return fields;
}

function resolveColumnIndex(headers: string[], column: string): number {
  const target = canonicalHeader(column);
  return headers.findIndex((header) => canonicalHeader(header) === target);
}

interface RowContext {
  issues: MappingIssue[];
  rowNumber: number;
  /**
   * Kaynak kolon başına ondalık ayraç kararı.
   *
   * Tek bir değere bakarak "1234.567" çözülemez: 1.234.567 (Türkçe binlik) de
   * 1234,567 (İngilizce ondalık) da olabilir. Karar kolonun tamamına bakılarak
   * bir kez verilir ve bütün satırlara aynı şekilde uygulanır. Kabul testiyle
   * ölçüldü: karar verilmeden üç ondalıklı bir tutar kolonu toplamı 6.376,66
   * yerine 4.378.159,50 çıkıyordu.
   */
  separators: Map<number, DecimalSeparator>;
  /**
   * Tarih kolonlarında gün mü ay mı önce yazılıyor — kolon bütünüyle bir kez
   * belirlenir. Muhasebe çıktısı kanonik CSV olarak **kaydedildiği** için
   * buradaki bir yanlış okuma kalıcıdır; aa/gg/yyyy biçimli bir dosyada
   * faturaların bir kısmı yanlış aya yazılırdı.
   */
  dateOrders: Map<number, DateOrder>;
}

function pushIssue(context: RowContext, issue: Omit<MappingIssue, 'row'>): void {
  if (context.issues.length >= MAX_ISSUES) return;
  context.issues.push({ ...issue, row: context.rowNumber });
}

function applyRule(
  field: CanonicalField,
  rule: FieldRule,
  cells: string[],
  columnIndex: number | undefined,
  context: RowContext
): string | number | null {
  const separator = columnIndex === undefined ? 'unknown' : context.separators.get(columnIndex) ?? 'unknown';
  const dateOrder = columnIndex === undefined ? 'unknown' : context.dateOrders.get(columnIndex) ?? 'unknown';
  const raw = rule.constant !== undefined
    ? rule.constant
    : columnIndex !== undefined && columnIndex >= 0
      ? cells[columnIndex]
      : undefined;

  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const value = String(raw).trim();
  const transform = rule.transform ?? DEFAULT_TRANSFORM[field];

  switch (transform) {
    case 'number':
    case 'percent': {
      const parsed = rule.constant !== undefined ? toNumber(value) : toNumberWithSeparator(value, separator);
      if (parsed === null) {
        pushIssue(context, {
          field,
          code: 'SAYIYA_CEVRILEMEDI',
          message: `"${value}" değeri sayıya çevrilemedi.`,
          severity: 'warning'
        });
        return null;
      }
      return rule.negate ? -parsed : parsed;
    }
    case 'date': {
      const parsed = isoDate(value, rule.constant !== undefined ? 'unknown' : dateOrder);
      if (!parsed) {
        pushIssue(context, {
          field,
          code: 'TARIH_COZUMLENEMEDI',
          message: `"${value}" bir tarihe çevrilemedi.`,
          severity: 'warning'
        });
        return null;
      }
      return parsed;
    }
    case 'documentType': {
      const parsed = parseDocumentType(value);
      if (!parsed) {
        pushIssue(context, {
          field,
          code: 'BELGE_TURU_TANINMADI',
          message: `"${value}" bilinen bir belge türüne karşılık gelmiyor.`,
          severity: 'error'
        });
        return null;
      }
      return parsed;
    }
    case 'costType':
      return parseCostType(value);
    case 'text':
    default:
      return value.slice(0, 300);
  }
}

export interface ApplyMappingOptions {
  /** Belge türü kolonu yoksa tüm dosyanın türü (ör. "satış faturaları" export'u). */
  defaultDocumentType?: DocumentType;
  /** Varsayılan türü kullanıcı mı seçti yoksa şablondan mı geldi. */
  defaultDocumentTypeSource?: 'explicit' | 'profile_default';
  maxRows?: number;
}

/**
 * Ham CSV içeriğini kanonik belgelere çevirir.
 *
 * Zorunlu alan kuralı: bir belge en az bir tarih ve bir tutar taşımalıdır;
 * ikisinden biri yoksa satır reddedilir. Sessizce sıfır yazmak, analiz
 * katmanına var olmayan bir gerçeği aktarmak olurdu.
 */
export function applyMapping(
  fileContent: string,
  fields: FieldMap,
  options: ApplyMappingOptions = {}
): MappingResult {
  const rows = parseCsv(fileContent);
  const issues: MappingIssue[] = [];

  if (rows.length < 2) {
    return {
      documents: [],
      issues: [{ row: null, field: null, code: 'VERI_YOK', message: 'Dosyada başlık dışında satır bulunamadı.', severity: 'error' }],
      documentTypeSource: 'none',
      resolvedColumns: {},
      unmappedColumns: [],
      rowsRead: 0,
      rowsImported: 0,
      rowsRejected: 0
    };
  }

  const headers = rows[0];
  const body = rows.slice(1);
  const maxRows = options.maxRows ?? 100_000;

  const columnIndexes: Partial<Record<CanonicalField, number>> = {};
  const resolvedColumns: Partial<Record<CanonicalField, string>> = {};
  const usedIndexes = new Set<number>();

  const knownFields = new Set<string>(CANONICAL_FIELDS);
  for (const [field, rule] of Object.entries(fields) as Array<[CanonicalField, FieldRule]>) {
    if (!rule?.column) continue;
    // Tanınmayan bir alan adı sessizce kabul edilirse önizleme kendisiyle
    // çelişir: "netAmount → Tutar" gibi görünen bir satır listelenir ama
    // hiçbir okuyucu o alanı aramadığı için bütün satırlar "tutar okunamadı"
    // diye reddedilir. Ölçüldü; hatanın nedeni ekranda hiçbir yerde yazmıyordu.
    if (!knownFields.has(field)) {
      issues.push({
        row: null,
        field: null,
        code: 'TANINMAYAN_ALAN',
        message: `Eşlemedeki "${field}" alanı tanınmıyor; bu satır yok sayıldı. Geçerli alan adları: ${CANONICAL_FIELDS.join(', ')}.`,
        severity: 'error'
      });
      continue;
    }
    const index = resolveColumnIndex(headers, rule.column);
    if (index === -1) {
      issues.push({
        row: null,
        field,
        code: 'KOLON_BULUNAMADI',
        message: `Eşlemede belirtilen "${rule.column}" kolonu dosyada yok.`,
        severity: 'warning'
      });
      continue;
    }
    columnIndexes[field] = index;
    resolvedColumns[field] = headers[index];
    usedIndexes.add(index);
  }

  const unmappedColumns = headers.filter((_, index) => !usedIndexes.has(index));

  // Sayısal alanların kaynak kolonları için ondalık ayracı bir kez, kolonun
  // tamamına bakılarak belirlenir. Satır satır karar vermek "1234.567" gibi
  // değerlerde bin kat sapmaya yol açıyordu.
  const separators = new Map<number, DecimalSeparator>();
  const dateOrders = new Map<number, DateOrder>();
  for (const [field, index] of Object.entries(columnIndexes) as Array<[CanonicalField, number]>) {
    const transform = fields[field]?.transform ?? DEFAULT_TRANSFORM[field];
    if (transform !== 'number' && transform !== 'percent') continue;
    if (separators.has(index)) continue;
    const columnCells = body.map((cells) => cells[index] ?? '');
    separators.set(index, inferDecimalSeparator(columnCells));
    dateOrders.set(index, inferDateOrder(columnCells));
  }

  const documents: CanonicalDocument[] = [];
  let typeFromColumnCount = 0;
  let rowsRead = 0;
  let rowsRejected = 0;
  const seenDocumentNumbers = new Map<string, number>();

  for (const [position, cells] of body.entries()) {
    if (rowsRead >= maxRows) {
      issues.push({
        row: null, field: null, code: 'SATIR_SINIRI',
        message: `Dosya ${maxRows} satır sınırını aştı; fazlası içe aktarılmadı.`, severity: 'warning'
      });
      break;
    }
    if (cells.every((cell) => !cell || !cell.trim())) continue;
    rowsRead += 1;

    const context: RowContext = { issues, rowNumber: position + 2, separators, dateOrders };
    const read = (field: CanonicalField) => {
      const rule = fields[field];
      if (!rule) return null;
      return applyRule(field, rule, cells, columnIndexes[field], context);
    };

    const typeFromColumn = read('documentType') as DocumentType | null;
    if (typeFromColumn) typeFromColumnCount += 1;
    const documentType = typeFromColumn ?? options.defaultDocumentType ?? null;
    if (!documentType) {
      pushIssue(context, {
        field: 'documentType',
        code: 'BELGE_TURU_YOK',
        message: 'Belge türü ne kolondan okunabildi ne de varsayılan olarak verildi.',
        severity: 'error'
      });
      rowsRejected += 1;
      continue;
    }

    let netAmount = read('netAmount') as number | null;
    let taxAmount = read('taxAmount') as number | null;
    let grossAmount = read('grossAmount') as number | null;
    const taxRate = read('taxRate') as number | null;

    // Üç tutardan ikisi biliniyorsa üçüncüsü türetilir. Bu bir tahmin değil,
    // matrah + KDV = genel toplam kimliğidir.
    if (netAmount !== null && taxAmount === null && grossAmount !== null) taxAmount = grossAmount - netAmount;
    if (netAmount === null && taxAmount !== null && grossAmount !== null) netAmount = grossAmount - taxAmount;
    if (netAmount !== null && taxAmount !== null && grossAmount === null) grossAmount = netAmount + taxAmount;
    if (netAmount !== null && taxAmount === null && grossAmount === null && taxRate !== null) {
      taxAmount = (netAmount * taxRate) / 100;
      grossAmount = netAmount + taxAmount;
    }
    if (netAmount === null && grossAmount !== null && taxRate !== null && taxAmount === null) {
      netAmount = grossAmount / (1 + taxRate / 100);
      taxAmount = grossAmount - netAmount;
    }

    if (netAmount !== null && taxAmount !== null && grossAmount !== null) {
      const tolerance = Math.max(0.02, Math.abs(grossAmount) * 0.01);
      if (Math.abs(netAmount + taxAmount - grossAmount) > tolerance) {
        pushIssue(context, {
          field: 'grossAmount',
          code: 'TUTAR_TUTARSIZ',
          message: `Matrah (${netAmount}) + KDV (${taxAmount}) genel toplama (${grossAmount}) eşit değil.`,
          severity: 'warning'
        });
      }
    }

    const documentDate = read('documentDate') as string | null;
    const paymentDate = read('paymentDate') as string | null;
    const hasAmount = netAmount !== null || grossAmount !== null;
    const hasDate = Boolean(documentDate || paymentDate);

    if (!hasAmount || !hasDate) {
      pushIssue(context, {
        field: null,
        code: 'ZORUNLU_ALAN_EKSIK',
        message: `Satır içe aktarılmadı: ${!hasAmount ? 'tutar' : 'tarih'} bilgisi okunamadı.`,
        severity: 'error'
      });
      rowsRejected += 1;
      continue;
    }

    const documentNo = read('documentNo') as string | null;
    if (documentNo) {
      const key = `${documentType}:${documentNo.toLocaleLowerCase('tr-TR')}`;
      const firstSeen = seenDocumentNumbers.get(key);
      if (firstSeen) {
        pushIssue(context, {
          field: 'documentNo',
          code: 'MUKERRER_BELGE_NO',
          message: `"${documentNo}" belge numarası ${firstSeen}. satırda da var; mükerrer kayıt olabilir.`,
          severity: 'warning'
        });
      } else {
        seenDocumentNumbers.set(key, context.rowNumber);
      }
    }

    const round2 = (value: number | null) => (value === null ? null : Math.round(value * 100) / 100);

    documents.push({
      documentType,
      documentNo,
      documentDate,
      dueDate: read('dueDate') as string | null,
      paymentDate,
      counterparty: read('counterparty') as string | null,
      taxNumber: read('taxNumber') as string | null,
      description: read('description') as string | null,
      accountCode: read('accountCode') as string | null,
      category: read('category') as string | null,
      costType: read('costType') as 'sabit' | 'degisken' | null,
      currency: (read('currency') as string | null) ?? null,
      exchangeRate: round2(read('exchangeRate') as number | null),
      netAmount: round2(netAmount),
      taxRate,
      taxAmount: round2(taxAmount),
      grossAmount: round2(grossAmount),
      sourceRow: context.rowNumber
    });
  }

  if (issues.length >= MAX_ISSUES) {
    issues.push({
      row: null, field: null, code: 'UYARI_SINIRI',
      message: `Sorun listesi ${MAX_ISSUES} kayıtla sınırlandı; daha fazlası olabilir.`, severity: 'warning'
    });
  }

  const documentTypeSource: DocumentTypeSource = typeFromColumnCount > 0
    ? 'column'
    : options.defaultDocumentType
      ? (options.defaultDocumentTypeSource ?? 'explicit')
      : 'none';

  return {
    documents,
    issues,
    documentTypeSource,
    resolvedColumns,
    unmappedColumns,
    rowsRead,
    rowsImported: documents.length,
    rowsRejected
  };
}
