/**
 * Muhasebe içe aktarma ekranının saf mantığı.
 *
 * Arayüz bileşeni yalnızca çizim yapsın diye istek gövdesi kurma, eşleme
 * durumunu yönetme ve doğrulama raporunu özetleme işleri buraya alınmıştır.
 * Projede DOM testi altyapısı yok; mantığı bileşenden ayırmak bu kısmın
 * gerçekten test edilebilmesini sağlar.
 */

export type CanonicalField =
  | 'documentType' | 'documentNo' | 'documentDate' | 'dueDate' | 'paymentDate'
  | 'counterparty' | 'taxNumber' | 'description' | 'accountCode' | 'category'
  | 'costType' | 'currency' | 'exchangeRate' | 'netAmount' | 'taxRate'
  | 'taxAmount' | 'grossAmount';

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

export interface PreviewResponse {
  source: { name: string; headers: string[]; rowCount: number };
  suggestedProfiles: Array<{ key: string; label: string; vendor: string; score: number }>;
  mapping: { source: 'profile' | 'custom' | 'auto'; profileKey: string | null; fields: FieldMap; defaultDocumentType: DocumentType | null };
  resolvedColumns: Partial<Record<CanonicalField, string>>;
  unmappedColumns: string[];
  preview: Array<Record<string, unknown>>;
  summary: {
    documentCount: number;
    byType: Record<DocumentType, number>;
    totalNet: number;
    totalTax: number;
    totalGross: number;
    dateRange: { from: string | null; to: string | null };
    counterpartyCount: number;
  };
  counts: { read: number; imported: number; rejected: number };
  /** Belge türü veriden mi, kullanıcıdan mı, yoksa şablon varsayımından mı geldi. */
  documentTypeSource?: 'column' | 'explicit' | 'profile_default' | 'none';
  documentTypeWarning?: string | null;
  directionWarnings?: string[];
  issues: MappingIssue[];
  issueCount: number;
}

/** Kanonik alanların Türkçe etiketleri ve zorunluluk durumu. */
export const CANONICAL_FIELD_LABELS: Array<{ field: CanonicalField; label: string; required?: boolean; hint?: string }> = [
  { field: 'documentDate', label: 'Belge tarihi', required: true, hint: 'Fatura/fiş tarihi' },
  { field: 'documentNo', label: 'Belge no' },
  { field: 'documentType', label: 'Belge türü', hint: 'Kolon yoksa aşağıdan varsayılan seçin' },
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
export function formatCurrency(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY', maximumFractionDigits: 2 }).format(value);
}

export function formatDateRange(range: { from: string | null; to: string | null } | undefined): string {
  if (!range || (!range.from && !range.to)) return '—';
  if (range.from === range.to) return range.from || '—';
  return `${range.from || '?'} — ${range.to || '?'}`;
}

const TEXT_EXTENSIONS = ['.csv', '.txt', '.tsv'];

/**
 * Dosyanın tarayıcıda metin olarak okunup okunamayacağını söyler. Excel
 * dosyaları burada çözülmez; kullanıcı onları normal yükleme ekranından
 * yükleyip veri seti olarak seçer (orada zaten tabloya çevriliyor).
 */
export function isTextImportable(filename: string): boolean {
  const lower = filename.toLocaleLowerCase('tr-TR');
  return TEXT_EXTENSIONS.some((extension) => lower.endsWith(extension));
}
