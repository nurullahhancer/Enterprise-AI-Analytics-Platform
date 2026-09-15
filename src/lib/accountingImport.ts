/**
 * Muhasebe içe aktarma ekranının saf mantığı.
 *
 * Arayüz bileşeni yalnızca çizim yapsın diye istek gövdesi kurma, eşleme
 * durumunu yönetme ve doğrulama raporunu özetleme işleri buraya alınmıştır.
 * Projede DOM testi altyapısı yok; mantığı bileşenden ayırmak bu kısmın
 * gerçekten test edilebilmesini sağlar.
 */

export type CanonicalField =
  | 'documentType' | 'documentSubtype' | 'documentNo' | 'documentDate' | 'dueDate' | 'paymentDate'
  | 'counterparty' | 'taxNumber' | 'description' | 'accountCode' | 'category'
  | 'costType' | 'currency' | 'exchangeRate' | 'netAmount' | 'taxRate'
  | 'taxAmount' | 'grossAmount' | 'paymentStatus' | 'paidAmount' | 'openAmount' | 'openItemType'
  | 'openCurrency' | 'debitBaseAmount' | 'creditBaseAmount' | 'baseCurrency'
  | 'quantity' | 'unitPrice' | 'discountRate' | 'discountAmount';

export type DocumentType = 'sales_invoice' | 'purchase_invoice' | 'expense' | 'payment_in' | 'payment_out';

export interface FieldRule {
  column?: string;
  constant?: string;
  negate?: boolean;
}

export type FieldMap = Partial<Record<CanonicalField, FieldRule>>;

export interface MappingIssue {
  row: number | null;
  field: CanonicalField | null;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

export interface AccountingFieldCandidate {
  column: string;
  score: number;
  evidence: string[];
}

export interface AccountingFieldMatch {
  field: CanonicalField;
  column: string | null;
  score: number;
  status: 'mapped' | 'unmapped';
  candidates: AccountingFieldCandidate[];
  sampleValues: string[];
}

export interface PreviewResponse {
  source: { name: string; headers: string[]; rowCount: number };
  suggestedProfiles: Array<{ key: string; label: string; vendor: string; score: number }>;
  mapping: { source: 'profile' | 'custom' | 'auto' | 'auto_profile'; profileKey: string | null; fields: FieldMap; defaultDocumentType: DocumentType | null };
  /** Her kanonik alan için güven skoru + alternatif kolon adayları. */
  fieldMatches?: AccountingFieldMatch[];
  resolvedColumns: Partial<Record<CanonicalField, string>>;
  unmappedColumns: string[];
  preview: Array<Record<string, unknown>>;
  summary: {
    documentCount: number;
    byType: Record<DocumentType, number>;
    bySubtype?: Record<string, number>;
    byCurrency?: Record<string, {
      documentCount: number; salesNet: number; salesGross: number; purchaseNet: number; purchaseGross: number;
      outputTax: number; inputTax: number; netTax: number;
      salesReturnCount: number; salesReturnGross: number; purchaseReturnCount: number; purchaseReturnGross: number;
    }>;
    taxSummary?: { output: number | null; input: number | null; net: number | null };
    totalNet: number | null;
    totalTax: number | null;
    totalGross: number | null;
    dateRange: { from: string | null; to: string | null };
    counterpartyCount: number;
    currencies?: string[];
    reportingCurrency?: string | null;
    conversionApplied?: boolean;
    currencyWarning?: string | null;
  };
  counts: { read: number; imported: number; rejected: number; duplicatesRejected?: number };
  /** Belge türü veriden mi, kullanıcıdan mı, yoksa şablon varsayımından mı geldi. */
  documentTypeSource?: 'column' | 'explicit' | 'profile_default' | 'mixed' | 'none';
  documentTypeWarning?: string | null;
  directionWarnings?: string[];
  issues: MappingIssue[];
  issueCount: number;
  issueSummary?: IssueSummary['byCode'];
  issuesTruncated?: boolean;
}

/** Kanonik alanların Türkçe etiketleri ve zorunluluk durumu. */
export const CANONICAL_FIELD_LABELS: Array<{ field: CanonicalField; label: string; required?: boolean; hint?: string }> = [
  { field: 'documentDate', label: 'Belge tarihi', required: true, hint: 'Fatura/fiş tarihi' },
  { field: 'documentNo', label: 'Belge no' },
  { field: 'documentType', label: 'Belge türü', hint: 'Kolon yoksa aşağıdan varsayılan seçin' },
  { field: 'documentSubtype', label: 'Belge alt türü', hint: 'Satış/alış iade bilgisi' },
  { field: 'counterparty', label: 'Cari hesap', hint: 'Müşteri veya tedarikçi' },
  { field: 'taxNumber', label: 'Vergi no' },
  { field: 'netAmount', label: 'Matrah (KDV hariç)', required: true, hint: 'Genel toplam da yeterlidir' },
  { field: 'taxRate', label: 'KDV oranı (%)' },
  { field: 'taxAmount', label: 'KDV tutarı' },
  { field: 'grossAmount', label: 'Genel toplam (KDV dahil)' },
  { field: 'dueDate', label: 'Vade tarihi' },
  { field: 'paymentDate', label: 'Tahsilat/ödeme tarihi', hint: 'Varsa nakit akışı gerçek bazda hesaplanır' },
  { field: 'accountCode', label: 'Hesap kodu' },
  { field: 'category', label: 'Kategori' },
  { field: 'costType', label: 'Gider türü', hint: 'Sabit/değişken — başabaş noktası için' },
  { field: 'currency', label: 'Para birimi' },
  { field: 'exchangeRate', label: 'Kur' },
  { field: 'paymentStatus', label: 'Ödeme durumu' },
  { field: 'paidAmount', label: 'Ödenen/kapanan tutar' },
  { field: 'openAmount', label: 'Açık tutar' },
  { field: 'openItemType', label: 'Açık kalem türü' },
  { field: 'openCurrency', label: 'Açık para birimi' },
  { field: 'debitBaseAmount', label: 'Baz borç' },
  { field: 'creditBaseAmount', label: 'Baz alacak' },
  { field: 'baseCurrency', label: 'Baz para birimi' },
  { field: 'quantity', label: 'Miktar' },
  { field: 'unitPrice', label: 'Birim fiyat' },
  { field: 'discountRate', label: 'İskonto oranı (%)' },
  { field: 'discountAmount', label: 'İskonto tutarı' },
  { field: 'description', label: 'Açıklama' }
];

export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  sales_invoice: 'Satış faturası',
  purchase_invoice: 'Alış faturası',
  expense: 'Gider',
  payment_in: 'Tahsilat',
  payment_out: 'Ödeme'
};

export interface ImportSelection {
  /** Dosya içeriği (CSV metni) veya daha önce yüklenmiş veri seti kimliği. */
  content?: string;
  filename?: string;
  datasetId?: number | null;
  profileKey?: string | null;
  defaultDocumentType?: DocumentType | null;
  /** Kullanıcının elle düzelttiği eşleme; boşsa şablon/otomatik tanıma kullanılır. */
  mapping?: Record<string, string>;
}

/**
 * İstek gövdesini kurar. Boş alanlar gönderilmez: sunucu tarafında öncelik
 * sırası "elle eşleme > şablon > otomatik" olduğu için boş bir `mapping`
 * nesnesi göndermek, kullanıcı hiçbir şey seçmediği hâlde otomatik tanımayı
 * devre dışı bırakırdı.
 */
export function buildImportRequest(selection: ImportSelection): Record<string, unknown> {
  const body: Record<string, unknown> = {};

  if (typeof selection.datasetId === 'number' && Number.isInteger(selection.datasetId) && selection.datasetId > 0) {
    body.datasetId = selection.datasetId;
  } else if (selection.content && selection.content.trim()) {
    body.content = selection.content;
    if (selection.filename) body.filename = selection.filename;
  }

  if (selection.profileKey) body.profileKey = selection.profileKey;
  if (selection.defaultDocumentType) body.defaultDocumentType = selection.defaultDocumentType;

  const fields = toFieldMap(selection.mapping || {});
  if (Object.keys(fields).length > 0) body.mapping = fields;

  return body;
}

/** Ekrandaki "alan -> kolon" seçimlerini sunucunun beklediği eşleme yapısına çevirir. */
export function toFieldMap(selections: Record<string, string>): FieldMap {
  const fields: FieldMap = {};
  for (const [field, column] of Object.entries(selections)) {
    if (!column || !column.trim()) continue;
    fields[field as CanonicalField] = { column };
  }
  return fields;
}

/** Sunucudan gelen eşlemeyi ekranda düzenlenebilir hâle getirir. */
export function toSelections(fields: FieldMap | undefined): Record<string, string> {
  const selections: Record<string, string> = {};
  for (const [field, rule] of Object.entries(fields || {})) {
    if (rule?.column) selections[field] = rule.column;
  }
  return selections;
}

export interface IssueSummary {
  errorCount: number;
  warningCount: number;
  byCode: Array<{ code: string; count: number; severity: 'error' | 'warning'; sample: string }>;
}

/**
 * Sorunları koda göre gruplar: 400 satırlık bir dosyada aynı hatanın 200 kez
 * listelenmesi kullanıcıya bilgi değil gürültü verir.
 */
export function summarizeIssues(issues: MappingIssue[]): IssueSummary {
  const grouped = new Map<string, { code: string; count: number; severity: 'error' | 'warning'; sample: string }>();
  let errorCount = 0;
  let warningCount = 0;

  for (const issue of issues) {
    if (issue.severity === 'error') errorCount += 1;
    else warningCount += 1;

    const existing = grouped.get(issue.code);
    if (existing) existing.count += 1;
    else grouped.set(issue.code, { code: issue.code, count: 1, severity: issue.severity, sample: issue.message });
  }

  return {
    errorCount,
    warningCount,
    byCode: [...grouped.values()].sort((left, right) => right.count - left.count)
  };
}

export const ISSUE_CODE_LABELS: Record<string, string> = {
  KOLON_BULUNAMADI: 'Eşlemedeki kolon dosyada yok',
  ZORUNLU_ALAN_EKSIK: 'Tutar veya tarih okunamadığı için satır alınmadı',
  BELGE_TURU_YOK: 'Belge türü belirlenemedi',
  BELGE_TURU_TANINMADI: 'Belge türü değeri tanınmadı',
  TARIH_COZUMLENEMEDI: 'Tarih çözümlenemedi',
  SAYIYA_CEVRILEMEDI: 'Sayısal değer okunamadı',
  TUTAR_TUTARSIZ: 'Matrah + KDV genel toplama eşit değil',
  MUKERRER_BELGE_NO: 'Aynı belge numarası birden fazla satırda',
  MUKERRER_SATIR: 'Birebir aynı satır içe aktarılmadı',
  PARA_BIRIMI_EKSIK: 'Para birimi satırda eksik',
  PARA_BIRIMI_GECERSIZ: 'Para birimi kodu geçersiz',
  KUR_EKSIK: 'Yabancı para satırında kur eksik',
  KUR_GECERSIZ: 'Kur pozitif olmalı',
  BAZ_PARA_KURU_TUTARSIZ: 'TRY satırında kur 1 olmalı',
  MIKTAR_GECERSIZ: 'Miktar sıfırdan büyük olmalı',
  BIRIM_FIYAT_GECERSIZ: 'Birim fiyat sıfırdan büyük olmalı',
  ISKONTO_ORANI_GECERSIZ: 'İskonto oranı geçersiz',
  ISKONTO_TUTARI_GECERSIZ: 'İskonto tutarı geçersiz',
  SATIR_TOPLAMI_TUTARSIZ: 'Satır toplamı miktar/fiyat/iskonto ile uyuşmuyor',
  SATIR_SINIRI: 'Satır sınırı aşıldı',
  UYARI_SINIRI: 'Uyarı listesi kısaltıldı',
  VERI_YOK: 'Dosyada veri yok'
};

export function describeIssueCode(code: string): string {
  return ISSUE_CODE_LABELS[code] || code;
}

export interface ReadinessState {
  canImport: boolean;
  reason: string | null;
}

/**
 * İçe aktarma düğmesinin durumu. Hiç belge oluşmadıysa aktarım engellenir;
 * reddedilen satır varsa engellenmez ama kullanıcı sayıyı görür — kısmi
 * aktarım meşru bir tercihtir, sessiz olmaması gerekir.
 */
export function evaluateReadiness(preview: PreviewResponse | null): ReadinessState {
  if (!preview) return { canImport: false, reason: 'Önce dosyayı önizleyin.' };
  if (preview.counts.imported === 0) {
    // En sık karşılaşılan durum: dosya tek tür belge içeriyor (ör. yalnızca
    // satış faturaları) ve belge türü kolonu yok. Genel bir "eşlemeyi
    // düzeltin" mesajı burada yardımcı olmuyor; hangi alanın eksik olduğunu
    // doğrudan söylemek gerekiyor.
    if (preview.issues.some((issue) => issue.code === 'BELGE_TURU_YOK')) {
      return {
        canImport: false,
        reason: 'Dosyada belge türü kolonu yok. Üstteki "Belge türü" listesinden dosyanın tamamı için bir tür seçin (ör. "Tümü: Satış faturası") veya uyan bir şablon seçin.'
      };
    }
    return { canImport: false, reason: 'Hiçbir satır belgeye dönüşmedi; kolon eşlemesini düzeltin.' };
  }
  return { canImport: true, reason: null };
}

/** Tutarları Türkçe para biçiminde gösterir. */
export function formatCurrency(value: number | null | undefined, currency = 'TRY'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const safeCurrency = /^[A-Z]{3}$/.test(currency.toLocaleUpperCase('tr-TR'))
    ? currency.toLocaleUpperCase('tr-TR')
    : 'TRY';
  return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: safeCurrency, maximumFractionDigits: 2 }).format(value);
}

export function formatDateRange(range: { from: string | null; to: string | null } | undefined): string {
  if (!range || (!range.from && !range.to)) return '—';
  if (range.from === range.to) return range.from || '—';
  return `${range.from || '?'} — ${range.to || '?'}`;
}

const TEXT_EXTENSIONS = ['.csv', '.txt', '.tsv'];
const ACCOUNTING_FILE_EXTENSIONS = [...TEXT_EXTENSIONS, '.json', '.xls', '.xlsx', '.xml'];
/** JSON gövdesinin 1 MiB sınırına güvenli pay bırakır; daha büyük dosya
 * mevcut multipart dataset yükleme yolundan geçirilir. */
export const DIRECT_ACCOUNTING_TEXT_MAX_BYTES = 256 * 1024;

/**
 * Dosyanın tarayıcıda metin olarak okunup okunamayacağını söyler. Excel
 * dosyaları burada çözülmez; kullanıcı onları normal yükleme ekranından
 * yükleyip veri seti olarak seçer (orada zaten tabloya çevriliyor).
 */
export function isTextImportable(filename: string): boolean {
  const lower = filename.toLocaleLowerCase('tr-TR');
  return TEXT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export function isAccountingFileSupported(filename: string): boolean {
  const lower = filename.toLocaleLowerCase('tr-TR');
  return ACCOUNTING_FILE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

export function shouldStageAccountingFile(filename: string, size: number): boolean {
  return !isTextImportable(filename) || size > DIRECT_ACCOUNTING_TEXT_MAX_BYTES;
}

export function accountingSourceFingerprint(input: {
  content: string;
  filename: string;
  datasetId: number | null;
  pendingFile?: { name: string; size: number; lastModified: number } | null;
  profileKey: string;
  defaultDocumentType: DocumentType | '';
  selections: Record<string, string>;
}): string {
  const orderedSelections = Object.entries(input.selections)
    .filter(([, value]) => Boolean(value?.trim()))
    .sort(([left], [right]) => left.localeCompare(right));
  const source = input.datasetId
    ? `dataset:${input.datasetId}`
    : input.pendingFile
      ? `file:${input.pendingFile.name}:${input.pendingFile.size}:${input.pendingFile.lastModified}`
      : `content:${input.filename}:${input.content.length}:${input.content.slice(0, 64)}:${input.content.slice(-64)}`;
  return JSON.stringify({ source, profileKey: input.profileKey, defaultDocumentType: input.defaultDocumentType, selections: orderedSelections });
}
