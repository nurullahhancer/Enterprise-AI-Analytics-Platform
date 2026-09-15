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

import { parseCsv, normalizeLabel, toNumberWithSeparator, inferDecimalSeparator, DecimalSeparator, inferDateOrder, DateOrder, dateOrderEvidence, parseDateWithOrder } from '../ml/parser';
import {
  CanonicalDocument,
  CanonicalField,
  CANONICAL_FIELDS,
  DocumentType,
  DocumentSubtype,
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
  /** Profilin dayandığı sözleşme; "export" olmayan biçimler açıkça ayrılır. */
  contractKind?: 'export' | 'import_template' | 'api_response' | 'platform';
  /** Kullanıcının kolon sözleşmesini doğrulayabileceği birincil kaynak. */
  sourceUrl?: string;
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
export type DocumentTypeSource = 'column' | 'explicit' | 'profile_default' | 'mixed' | 'none';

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
  duplicatesRejected: number;
}

const MAX_ISSUES = 200;

function canonicalHeader(raw: string): string {
  return normalizeLabel(raw).replace(/\s+/g, '_');
}

const DOCUMENT_TYPE_PATTERNS: Array<{ type: DocumentType; pattern: RegExp }> = [
  { type: 'sales_invoice', pattern: /satis|satış|sales|sales invoice|customer invoice|accounts receivable|a[\s_-]*r invoice|accrec|giden_fatura|cikis|çıkış|out(going)?_invoice|gelir/i },
  { type: 'purchase_invoice', pattern: /alis|alış|purchase|purchase invoice|supplier invoice|vendor invoice|vendor bill|accounts payable|a[\s_-]*p invoice|accpay|gelen_fatura|giris|giriş|in(coming)?_invoice|tedarik/i },
  { type: 'expense', pattern: /gider|masraf|expense|expense claim|expense voucher|gider pusulasi|gider pusulası|harcama/i },
  { type: 'payment_in', pattern: /tahsilat|tahsil fisi|tahsil fişi|collection|payment_in|customer payment|cash receipt|receipt|gelen_odeme|gelen_ödeme/i },
  { type: 'payment_out', pattern: /tediye|tediye fisi|tediye fişi|odeme|ödeme|payment_out|supplier payment|vendor payment|cash payment|cash disbursement|giden_odeme|giden_ödeme/i }
];

function parseDocumentType(raw: string | undefined): DocumentType | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  if (/satis_?iade|satış_?iade|sales_?return|credit_?note/i.test(value)) return 'sales_invoice';
  if (/alis_?iade|alış_?iade|purchase_?return|debit_?note/i.test(value)) return 'purchase_invoice';
  if ((DOCUMENT_TYPES as readonly string[]).includes(value)) return value as DocumentType;
  for (const { type, pattern } of DOCUMENT_TYPE_PATTERNS) {
    if (pattern.test(value)) return type;
  }
  return null;
}

function parseDocumentSubtype(raw: string | undefined): DocumentSubtype | null {
  if (!raw) return null;
  const value = normalizeLabel(raw);
  if (/satis iade|sales return|credit note/.test(value)) return 'sales_return';
  if (/alis iade|purchase return|debit note/.test(value)) return 'purchase_return';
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
  documentSubtype: 'text',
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
  grossAmount: 'number',
  paymentStatus: 'text', paidAmount: 'number', openAmount: 'number', openItemType: 'text', openCurrency: 'text',
  debitBaseAmount: 'number', creditBaseAmount: 'number', baseCurrency: 'text',
  quantity: 'number', unitPrice: 'number', discountRate: 'percent', discountAmount: 'number'
};

/**
 * Başlıklardan otomatik eşleme önerir. Şablon tutmayan bir dosyada bile
 * çoğu alan kendiliğinden bulunur; kullanıcı yalnızca kalanı düzeltir.
 */
const AUTO_PATTERNS: Array<{ field: CanonicalField; patterns: RegExp[] }> = [
  { field: 'documentSubtype', patterns: [/^belge_?alt_?turu$/, /^alt_?tur$/, /^sub_?type$/, /^document_?subtype$/, /^iade_?turu$/] },
  { field: 'paymentDate', patterns: [/^tahsilat_?tarihi?$/, /^odeme_?tarihi?$/, /^tediye_?tarihi?$/, /^kapama_?tarihi?$/, /^payment_?date$/, /^settlement_?date$/, /^clearing_?date$/, /^cleared_?date$/, /^receipt_?date$/, /^paid_?date$/, /^paid_?at$/] },
  { field: 'dueDate', patterns: [/^vade_?tarihi?$/, /^vade$/, /^son_?odeme_?tarihi?$/, /^due_?date$/, /^payment_?due_?date$/, /^maturity_?date$/] },
  // Belge tarihi en sona genel bir kalıpla düşer: vade ve tahsilat tarihleri
  // yukarıda zaten sahiplenildiği için "tarih" içeren kalan kolon belge
  // tarihidir. Programlar bunu "Düzenleme/Tanzim/Kayıt Tarihi" gibi çok farklı
  // adlarla yazıyor; tek tek saymak yerine kalanı almak daha dayanıklı.
  {
    field: 'documentDate',
    patterns: [
      /^belge_?tarihi?$/, /^fatura_?tarihi?$/, /^duzenleme_?tarihi?$/, /^tanzim_?tarihi?$/,
      /^kayit_?tarihi?$/, /^muhasebe_?tarihi?$/, /^yevmiye_?tarihi?$/, /^deftere_?nakil_?tarihi?$/,
      /^islem_?tarihi?$/, /^hareket_?tarihi?$/, /^evrak_?tarihi?$/, /^fis_?tarihi?$/,
      /^tarih$/, /^date$/, /^issue_?date$/, /^invoice_?date$/, /^bill_?date$/, /^posting_?date$/,
      /^transaction_?date$/, /^entry_?date$/, /^accounting_?date$/, /tarih/, /date/
    ]
  },
  { field: 'documentNo', patterns: [/^belge_?(id|no|numarasi|number)$/, /^fatura_?(id|no|numarasi|number)$/, /^evrak_?(id|no|numarasi|number)$/, /^fis_?(id|no|numarasi|number)$/, /^yevmiye_?(madde_?)?(id|no|numarasi|number)$/, /^hareket_?(id|no|numarasi|number)$/, /^invoice_?(id|no|number)$/, /^bill_?(id|no|number)$/, /^voucher_?(id|no|number)$/, /^external_?document_?(id|no|number)$/, /^accounting_?document(_?number)?$/, /^document_?(id|no|number)$/] },
  { field: 'documentType', patterns: [/^belge_?turu$/, /^fatura_?turu$/, /^fis_?turu$/, /^hareket_?turu$/, /^kayit_?turu$/, /^islem_?turu$/, /^tur$/, /^type$/, /^document_?type$/, /^transaction_?type$/, /^entry_?type$/, /^voucher_?type$/, /^source_?type$/] },
  // Ad/unvan kolonlarını kodlardan önce dene. Aynı dosyada Cari_Kodu ve
  // Cari_Adi birlikteyse karşı tarafın okunabilir adı kanonik kayda taşınır.
  { field: 'counterparty', patterns: [/^cari_?(unvan|adi|ad)$/, /^firma_?(adi|unvani)$/, /^musteri(_adi|_unvani)?$/, /^tedarikci(_adi|_unvani)?$/, /^satici(_adi|_unvani)?$/, /^unvan$/, /^cari_?(hesap|kodu|kod)$/, /^firma_?(kodu|kod)$/, /^musteri(_kodu|_kod)?$/, /^tedarikci(_kodu|_kod)?$/, /^satici(_kodu|_kod)?$/, /^contact(_name|_number)?$/, /^customer(_name|_number|_account)?$/, /^client(_name|_number)?$/, /^supplier(_name|_number|_account)?$/, /^vendor(_name|_number|_account)?$/, /^counterparty(_name|_number)?$/, /^payee$/, /^payer$/] },
  { field: 'taxNumber', patterns: [/^vergi_?(no|numarasi|kimlik_?no)$/, /^vkn$/, /^tckn$/, /^tax_?(no|number|id|identifier)$/, /^vat_?(no|number|id|registration_?number)$/, /^gst_?(no|number|id)$/] },
  { field: 'taxRate', patterns: [/^kdv_?orani?$/, /^vergi_?orani?$/, /^tevkifat_?orani?$/, /^stopaj_?orani?$/, /^otv_?orani?$/, /^tax_?rate$/, /^vat_?rate$/, /^sales_?tax_?rate$/, /^gst_?rate$/, /^withholding_?tax_?rate$/, /^tax_?(percent|percentage)$/, /^kdv_?yuzde$/] },
  { field: 'taxAmount', patterns: [/^kdv_?tutari?$/, /^hesaplanan_?kdv$/, /^indirilecek_?kdv$/, /^vergi_?tutari?$/, /^tevkifat_?tutari?$/, /^stopaj_?tutari?$/, /^tax_?amount$/, /^tax_?total$/, /^total_?tax$/, /^vat$/, /^vat_?amount$/, /^sales_?tax(_?amount)?$/, /^gst(_?amount)?$/, /^withholding_?tax_?amount$/, /^input_?tax$/, /^output_?tax$/, /^kdv$/, /* BASLIKTA ORAN TASIYAN VERGI KOLONU: 'KDV %20', 'Tax 5%', 'VAT 20%'. Bunlar normallestirmeden sonra kdv_20 / tax_5 / vat_20 olur ve hicbir desene uymuyordu; olculdu (2026-09-02) gercek bir perakende dosyasinda 'Tax 5%' kolonu hic eslenmedi. Basligin ORANI soylemesi, kolonun o orandaki TUTARI tasidigi anlamina gelir. Oran kolonlariyla cakisma yok: onlar kdv_orani / tax_rate olarak normallesir, sonlari sayi degildir. */ /^(kdv|vergi|tax|vat|gst)_[0-9]+(_[0-9]+)?$/] },
  { field: 'netAmount', patterns: [/^matrah$/, /^kdv_?matrahi?$/, /^vergi_?matrahi?$/, /^kdv_?haric_?(tutar|toplam)$/, /^vergiler_?haric_?toplam$/, /^mal_?hizmet_?toplam_?tutari?$/, /^net_?matrah$/, /^ara_?toplam$/, /^sub_?total$/, /^net_?amount$/, /^tax_?base$/, /^taxable_?(amount|value)$/, /^line_?extension_?amount$/, /^amount_?(excluding|before)_?tax$/] },
  { field: 'grossAmount', patterns: [/^genel_?toplam$/, /^belge_?toplami?$/, /^fatura_?toplami?$/, /^odenecek_?tutar$/, /^brut_?tutar$/, /^net_?tutar$/, /^toplam_?tutar$/, /^kdv_?dahil_?(tutar|toplam)$/, /^vergiler_?dahil_?toplam$/, /^total(_amount)?$/, /^gross_?amount$/, /^invoice_?total$/, /^bill_?total$/, /^payable_?amount$/, /^tax_?inclusive_?amount$/, /^amount_?including_?tax$/, /^tutar$/] },
  { field: 'accountCode', patterns: [/^hesap_?(kodu|no|numarasi)$/, /^ana_?hesap(_?kodu|_?no|_?numarasi)?$/, /^alt_?hesap(_?kodu|_?no|_?numarasi)?$/, /^yardimci_?hesap(_?kodu|_?no|_?numarasi)?$/, /^muhasebe_?(hesap_?)?kodu$/, /^defteri_?kebir_?hesabi$/, /^account_?(code|no|number)$/, /^main_?account(_?code|_?number)?$/, /^ledger_?account(_?code|_?number)?$/, /^gl_?account(_?code|_?no|_?number)?$/, /^nominal_?code$/] },
  { field: 'category', patterns: [/^kategori$/, /^urun_?hizmet$/, /^urun_?ve_?hizmet$/, /^gider_?kategorisi$/, /^masraf_?merkezi$/, /^kar_?merkezi$/, /^mali_?boyut$/, /^category$/, /^expense_?category$/, /^account_?category$/, /^cost_?center$/, /^profit_?center$/, /^financial_?dimension$/, /^department_?dimension$/, /^grup$/] },
  { field: 'costType', patterns: [/^gider_?turu$/, /^maliyet_?turu$/, /^cost_?type$/, /^expense_?type$/, /^cost_?classification$/] },
  { field: 'currency', patterns: [/^para_?birimi$/, /^doviz(_cinsi|_kodu|_turu)?$/, /^hareket_?para_?birimi$/, /^belge_?para_?birimi$/, /^currency$/, /^currency_?code$/, /^transaction_?currency(_?code)?$/, /^document_?currency(_?code)?$/, /^invoice_?currency$/] },
  { field: 'exchangeRate', patterns: [/^kur$/, /^kur_?try$/, /^try_?kuru$/, /^kur_?degeri$/, /^doviz_?kuru$/, /^exchange_?rate$/, /^fx_?rate$/, /^conversion_?rate$/, /^currency_?rate$/] },
  { field: 'paymentStatus', patterns: [/^odeme_?durumu$/, /^tahsilat_?durumu$/, /^durum$/, /^payment_?status$/, /^paid_?status$/, /^settlement_?status$/] },
  { field: 'paidAmount', patterns: [/^odenen_?tutar$/, /^tahsil_?edilen_?tutar$/, /^kapanan_?tutar$/, /^paid_?amount$/, /^settled_?amount$/] },
  { field: 'openAmount', patterns: [/^acik_?tutar$/, /^kalan_?tutar$/, /^bakiye$/, /^open_?amount$/, /^outstanding_?amount$/, /^remaining_?amount$/] },
  { field: 'openItemType', patterns: [/^acik_?kalem_?turu$/, /^open_?item_?type$/, /^balance_?type$/] },
  { field: 'openCurrency', patterns: [/^acik_?para_?birimi$/, /^open_?currency$/, /^outstanding_?currency$/] },
  { field: 'debitBaseAmount', patterns: [/^borc_?(try|tl|base)?$/, /^baz_?borc$/, /^debit_?(base_?)?amount$/] },
  { field: 'creditBaseAmount', patterns: [/^alacak_?(try|tl|base)?$/, /^baz_?alacak$/, /^credit_?(base_?)?amount$/] },
  { field: 'baseCurrency', patterns: [/^baz_?para_?birimi$/, /^base_?currency$/, /^reporting_?currency$/] },
  { field: 'quantity', patterns: [/^miktar$/, /^adet$/, /^quantity$/, /^qty$/, /^quantity_?purchased$/] },
  { field: 'unitPrice', patterns: [/^birim_?(fiyat|tutar)$/, /^unit_?price$/, /^item_?price$/, /^price$/] },
  { field: 'discountRate', patterns: [/^iskonto_?orani?$/, /^indirim_?orani?$/, /^discount_?(rate|percent|percentage)$/] },
  { field: 'discountAmount', patterns: [/^iskonto_?tutari?$/, /^indirim_?tutari?$/, /^discount_?amount$/] },
  { field: 'description', patterns: [/^aciklama$/, /^islem_?aciklamasi$/, /^hareket_?aciklamasi$/, /^satir_?aciklamasi$/, /^izahat$/, /^description$/, /^transaction_?description$/, /^line_?description$/, /^journal_?line_?description$/, /^account_?entry_?text$/, /^memo$/, /^narrative$/, /^reference$/, /^note(s)?$/] }
];

export function autoDetectMapping(headers: string[]): FieldMap {
  const normalized = headers.map(canonicalHeader);
  const taken = new Set<number>();
  const fields: FieldMap = {};

  // "Net Tutar" tek başına birçok programda ödenecek/genel toplam demektir.
  // Ancak bazı dışa aktarımlar Net_Tutar + Brut_Tutar çiftini sırasıyla KDV
  // hariç ve KDV dahil tutar olarak kullanır. Çift birlikteyse bağlam açıktır;
  // eski tek-kolon davranışını bozmadan ikisini doğru rollere sabitle.
  const netAmountIndex = normalized.findIndex((header) => /^net_?tutar$/.test(header));
  const grossAmountIndex = normalized.findIndex((header) => /^brut_?tutar$/.test(header));
  if (netAmountIndex !== -1 && grossAmountIndex !== -1) {
    fields.netAmount = { column: headers[netAmountIndex], transform: DEFAULT_TRANSFORM.netAmount };
    fields.grossAmount = { column: headers[grossAmountIndex], transform: DEFAULT_TRANSFORM.grossAmount };
    taken.add(netAmountIndex);
    taken.add(grossAmountIndex);
  }

  for (const { field, patterns } of AUTO_PATTERNS) {
    if (fields[field]) continue;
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
  /** Yüzde kolonunun 0,20 mi yoksa 20 mi kullandığına dair kolon kararı. */
  percentScales: Map<number, number>;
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
      // Şablon sabiti kolon verisi değildir; belirsizlik yoktur, bu yüzden
      // ayraç kararı "unknown" ile geçilir. Kolon değerleri ise kolonun
      // kendi kararıyla çözülür.
      const parsed = rule.constant !== undefined
        ? toNumberWithSeparator(value, 'unknown')
        : toNumberWithSeparator(value, separator);
      if (parsed === null) {
        pushIssue(context, {
          field,
          code: 'SAYIYA_CEVRILEMEDI',
          message: `"${value}" değeri sayıya çevrilemedi.`,
          severity: 'warning'
        });
        return null;
      }
      const signed = rule.negate ? -parsed : parsed;
      const percentScale = rule.constant !== undefined
        ? (!value.includes('%') && Math.abs(signed) > 0 && Math.abs(signed) < 1 ? 100 : 1)
        : columnIndex === undefined ? 1 : context.percentScales.get(columnIndex) ?? 1;
      return transform === 'percent' ? signed * percentScale : signed;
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
  /** Satır kalemli dışa aktarımlarda aynı belge numarasını tek belge yapar. */
  aggregateByDocumentNo?: boolean;
  /**
   * Birebir aynı ham satırları ATMA, olduğu gibi bırak.
   *
   * NEDEN: içe aktarımda yinelenen ham satır bir veri hatasıdır ve atılması
   * doğrudur. Ama MUTABAKATTA aynı satır BULGUNUN KENDİSİDİR — "bu fatura
   * iki kez kaydedilmiş" en sık görülen mükerrer senaryosu ve tam olarak
   * kullanıcının öğrenmek istediği şey. Ölçüldü (2026-09-03): tıpatıp aynı
   * iki fatura satırı burada elendiği için `mutabakatYap` onları tek belge
   * olarak görüyor ve `mukerrer` kovası hiç çalışmıyordu; ekranda "eşleşti"
   * yazıyordu. Yalnızca satır bir alanda bile farklıysa mükerrer bulunabiliyordu
   * — yani özellik en gerekli olduğu durumda sessizce kapalıydı.
   */
  keepDuplicateRows?: boolean;
  /** Sağlayıcıya özgü, finansal sonuca alınabilecek belge durumları. */
  allowedPaymentStatuses?: string[];
  maxRows?: number;
}

function aggregateDocumentsByNumber(
  source: CanonicalDocument[],
  issues: MappingIssue[]
): { documents: CanonicalDocument[]; rejectedRows: number } {
  const groups = new Map<string, CanonicalDocument[]>();
  const withoutNumber: CanonicalDocument[] = [];
  for (const document of source) {
    if (!document.documentNo) {
      withoutNumber.push(document);
      continue;
    }
    const key = document.documentNo.toLocaleLowerCase('tr-TR');
    const group = groups.get(key) ?? [];
    group.push(document);
    groups.set(key, group);
  }

  const output: CanonicalDocument[] = [...withoutNumber];
  let rejectedRows = 0;
  const round2 = (value: number) => Math.round(value * 100) / 100;
  const sumNullable = (values: Array<number | null>): number | null => {
    const present = values.filter((value): value is number => value !== null);
    return present.length === 0 ? null : round2(present.reduce((sum, value) => sum + value, 0));
  };
  const distinct = <T>(values: Array<T | null>): T[] => [...new Set(values.filter((value): value is T => value !== null))];
  const oneOrNull = <T>(values: Array<T | null>): T | null => {
    const valuesPresent = distinct(values);
    return valuesPresent.length === 1 ? valuesPresent[0] : null;
  };

  for (const group of groups.values()) {
    const first = group[0];
    const critical: Array<[string, Array<string | number | null>]> = [
      ['belge türü', group.map((item) => item.documentType)],
      ['belge alt türü', group.map((item) => item.documentSubtype)],
      ['belge tarihi', group.map((item) => item.documentDate)],
      ['vade tarihi', group.map((item) => item.dueDate)],
      ['cari hesap', group.map((item) => item.counterparty)],
      ['para birimi', group.map((item) => item.currency)],
      ['kur', group.map((item) => item.exchangeRate)],
      ['ödeme durumu', group.map((item) => item.paymentStatus)],
      ['ödenen tutar', group.map((item) => item.paidAmount)],
      ['açık tutar', group.map((item) => item.openAmount)]
    ];
    const conflicts = critical
      .filter(([, values]) => distinct(values).length > 1)
      .map(([label]) => label);
    if (conflicts.length > 0) {
      if (issues.length < MAX_ISSUES) {
        issues.push({
          row: first.sourceRow,
          field: 'documentNo',
          code: 'BELGE_BIRLESTIRME_TUTARSIZ',
          message: `"${first.documentNo}" satırlarında ${conflicts.join(', ')} uyuşmuyor; belge güvenli biçimde birleştirilemedi.`,
          severity: 'error'
        });
      }
      rejectedRows += group.length;
      continue;
    }

    const descriptions = distinct(group.map((item) => item.description));
    const openAmount = oneOrNull(group.map((item) => item.openAmount));
    const isOpen = openAmount !== null && Math.abs(openAmount) > 0.001;
    output.push({
      ...first,
      documentSubtype: oneOrNull(group.map((item) => item.documentSubtype)),
      documentDate: oneOrNull(group.map((item) => item.documentDate)),
      dueDate: oneOrNull(group.map((item) => item.dueDate)),
      paymentDate: oneOrNull(group.map((item) => item.paymentDate)),
      counterparty: oneOrNull(group.map((item) => item.counterparty)),
      taxNumber: oneOrNull(group.map((item) => item.taxNumber)),
      description: descriptions.length === 0 ? null : descriptions.join(' · ').slice(0, 300),
      accountCode: oneOrNull(group.map((item) => item.accountCode)),
      category: oneOrNull(group.map((item) => item.category)),
      costType: oneOrNull(group.map((item) => item.costType)),
      currency: oneOrNull(group.map((item) => item.currency)),
      exchangeRate: oneOrNull(group.map((item) => item.exchangeRate)),
      netAmount: sumNullable(group.map((item) => item.netAmount)),
      taxRate: oneOrNull(group.map((item) => item.taxRate)),
      taxAmount: sumNullable(group.map((item) => item.taxAmount)),
      grossAmount: sumNullable(group.map((item) => item.grossAmount)),
      paymentStatus: oneOrNull(group.map((item) => item.paymentStatus)),
      paidAmount: oneOrNull(group.map((item) => item.paidAmount)),
      openAmount,
      openItemType: isOpen
        ? (first.documentType === 'sales_invoice' ? 'receivable' : first.documentType === 'purchase_invoice' || first.documentType === 'expense' ? 'payable' : 'open')
        : null,
      openCurrency: isOpen ? oneOrNull(group.map((item) => item.currency)) : null,
      debitBaseAmount: oneOrNull(group.map((item) => item.debitBaseAmount)),
      creditBaseAmount: oneOrNull(group.map((item) => item.creditBaseAmount)),
      baseCurrency: oneOrNull(group.map((item) => item.baseCurrency)),
      quantity: sumNullable(group.map((item) => item.quantity)),
      unitPrice: group.length === 1 ? first.unitPrice : null,
      discountRate: oneOrNull(group.map((item) => item.discountRate)),
      discountAmount: sumNullable(group.map((item) => item.discountAmount)),
      sourceRow: Math.min(...group.map((item) => item.sourceRow))
    });
  }

  return {
    documents: output.sort((left, right) => left.sourceRow - right.sourceRow),
    rejectedRows
  };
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
      rowsRejected: 0,
      duplicatesRejected: 0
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
  const mappedCurrencyIndex = columnIndexes.currency;
  const mappedCurrencies = mappedCurrencyIndex === undefined ? [] : body
    .map((cells) => (cells[mappedCurrencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR'));
  const distinctMappedCurrencies = new Set(mappedCurrencies.filter(Boolean));
  const currencyResolutionNeeded = distinctMappedCurrencies.size > 1
    || (distinctMappedCurrencies.size > 0 && mappedCurrencies.some((currency) => !currency));
  const baseCurrencyFromHeaders = [fields.debitBaseAmount?.column, fields.creditBaseAmount?.column]
    .map((column) => canonicalHeader(column ?? ''))
    .some((header) => /_(try|tl)$/.test(header)) ? 'TRY' : null;

  // Sayısal alanların kaynak kolonları için ondalık ayracı bir kez, kolonun
  // tamamına bakılarak belirlenir. Satır satır karar vermek "1234.567" gibi
  // değerlerde bin kat sapmaya yol açıyordu.
  const separators = new Map<number, DecimalSeparator>();
  const dateOrders = new Map<number, DateOrder>();
  const percentScales = new Map<number, number>();
  for (const [field, index] of Object.entries(columnIndexes) as Array<[CanonicalField, number]>) {
    const transform = fields[field]?.transform ?? DEFAULT_TRANSFORM[field];
    const columnCells = body.map((cells) => cells[index] ?? '');
    if (transform === 'date') {
      if (!dateOrders.has(index)) {
        dateOrders.set(index, inferDateOrder(columnCells));
        /**
         * GUN/AY SIRASI VERIDEN COZULEMEDIYSE SESSIZ KALINMAZ.
         *
         * `dateOrderEvidence` bu ayrimi zaten yapiyordu ve genel veri denetcisi
         * (`datasets/dataAudit.ts`) kullaniciyi uyariyordu; muhasebe ice
         * aktarimi ayni sinyali hic kullanmiyordu. Butun degerleri 12'nin
         * altinda olan bir kolon sessizce gun-once okunuyordu.
         *
         * Etkisi finansaldir: ay/gun bicimli bir dosyada `09/01` "1 Eylul"
         * yerine "9 Ocak" olmali. Sessiz varsayim islemleri YANLIS AYA yazar
         * ve bu veriden anlasilamaz — aylik ciro, KDV donemi ve nakit akisi
         * raporlarinin tamami etkilenir.
         *
         * Uyari belge uretimini DURDURMAZ: varsayim cogu zaman dogrudur,
         * yanlis oldugunda ise kullanicinin bunu bilmesi gerekir.
         */
        const kanit = dateOrderEvidence(columnCells);
        const sourceColumn = headers[index] ?? '';
        if (kanit === 'inconsistent') {
          issues.push({
            row: null,
            field,
            code: 'TARIH_DUZENI_TUTARSIZ',
            message: `"${sourceColumn}" kolonunda bazı satırlarda ilk bileşen, bazılarında ikinci bileşen 12'yi aşıyor; tek bir okuma bütün satırları doğru çözemez.`,
            severity: 'warning'
          });
        } else if (kanit === 'ambiguous') {
          issues.push({
            row: null,
            field,
            code: 'TARIH_DUZENI_VARSAYILDI',
            message: `"${sourceColumn}" kolonunda hiçbir satırda ilk iki bileşen 12'yi aşmıyor; gün/ay sırası veriden belirlenemedi ve gün önde okundu. Dosya ay/gün biçimindeyse tarihler yanlış aylara düşer.`,
            severity: 'warning'
          });
        }
      }
      continue;
    }
    if (transform !== 'number' && transform !== 'percent') continue;
    if (!separators.has(index)) separators.set(index, inferDecimalSeparator(columnCells));
    if (transform !== 'percent' || percentScales.has(index)) continue;

    const separator = separators.get(index) ?? 'unknown';
    const parsed = columnCells
      .filter((value) => value.trim() && !value.includes('%'))
      .map((value) => toNumberWithSeparator(value, separator))
      .filter((value): value is number => value !== null && value !== 0);
    const hasExplicitPercent = columnCells.some((value) => value.includes('%'));
    const hasImplicitPercent = columnCells.some((value) => value.trim() && !value.includes('%'));
    const hasFraction = parsed.some((value) => Math.abs(value) < 1);
    const hasWhole = parsed.some((value) => Math.abs(value) >= 1);
    const mixedUnits = (hasExplicitPercent && hasImplicitPercent) || (hasFraction && hasWhole);
    if (mixedUnits) {
      issues.push({
        row: null,
        field,
        code: 'KDV_ORAN_BIRIMI_KARISIK',
        message: `"${headers[index]}" kolonunda 0,20 ve 20/%20 gibi farklı yüzde birimleri birlikte kullanılıyor; değerler sessizce ölçeklenmedi.`,
        severity: 'warning'
      });
    }
    percentScales.set(index, !mixedUnits && !hasExplicitPercent && hasFraction ? 100 : 1);
  }

  const documents: CanonicalDocument[] = [];
  let rowsRead = 0;
  let rowsRejected = 0;
  let duplicatesRejected = 0;
  const seenDocumentNumbers = new Map<string, number>();
  const seenRawRows = new Map<string, number>();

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

    const context: RowContext = { issues, rowNumber: position + 2, separators, dateOrders, percentScales };
    const rowFingerprint = JSON.stringify(cells);
    const duplicateRow = seenRawRows.get(rowFingerprint);
    if (duplicateRow && !options.keepDuplicateRows) {
      pushIssue(context, {
        field: null,
        code: 'MUKERRER_SATIR',
        message: `Bu satır ${duplicateRow}. satırla birebir aynı; yinelenen ham satır içe aktarılmadı.`,
        severity: 'error'
      });
      rowsRejected += 1;
      duplicatesRejected += 1;
      continue;
    }
    if (!duplicateRow) seenRawRows.set(rowFingerprint, context.rowNumber);
    const read = (field: CanonicalField) => {
      const rule = fields[field];
      if (!rule) return null;
      return applyRule(field, rule, cells, columnIndexes[field], context);
    };

    const documentTypeRule = fields.documentType;
    const rawDocumentType = documentTypeRule?.constant !== undefined
      ? documentTypeRule.constant
      : columnIndexes.documentType !== undefined
        ? cells[columnIndexes.documentType]
        : undefined;
    const sourceDocumentTypeWasProvided = String(rawDocumentType ?? '').trim().length > 0;
    const typeFromColumn = read('documentType') as DocumentType | null;
    // Dolu bir tür hücresinin tanınmaması, "tür bilgisi yok" ile aynı şey
    // değildir. Şablon varsayılanına düşmek bu satırı örneğin bilinmeyen bir
    // evraktan satış faturasına çevirip ciroyu sessizce bozardı. Yalnızca
    // gerçekten boş tür hücreleri açıkça seçilmiş/şablon varsayılanını
    // kullanabilir; geçersiz dolu değerler düzeltilmek üzere reddedilir.
    if (sourceDocumentTypeWasProvided && !typeFromColumn) {
      rowsRejected += 1;
      continue;
    }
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

    const paymentStatus = read('paymentStatus') as string | null;
    if (options.allowedPaymentStatuses) {
      const allowed = new Set(options.allowedPaymentStatuses.map((status) => normalizeLabel(status)));
      if (!paymentStatus || !allowed.has(normalizeLabel(paymentStatus))) {
        pushIssue(context, {
          field: 'paymentStatus',
          code: 'DURUM_HARIC_TUTULDU',
          message: `"${paymentStatus || 'boş'}" durumundaki belge finansal sonuca alınmadı.`,
          severity: 'warning'
        });
        rowsRejected += 1;
        continue;
      }
    }

    let netAmount = read('netAmount') as number | null;
    let taxAmount = read('taxAmount') as number | null;
    let grossAmount = read('grossAmount') as number | null;
    const taxRate = read('taxRate') as number | null;
    const documentSubtype = parseDocumentSubtype((read('documentSubtype') as string | null) ?? undefined)
      ?? parseDocumentSubtype(fields.documentType ? String(cells[columnIndexes.documentType ?? -1] ?? '') : '');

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

    const currency = (read('currency') as string | null)?.trim().toLocaleUpperCase('tr-TR') ?? null;
    const exchangeRate = read('exchangeRate') as number | null;
    const hasCurrencyColumn = Boolean(fields.currency);
    if (hasCurrencyColumn && !currency) {
      pushIssue(context, { field: 'currency', code: 'PARA_BIRIMI_EKSIK', message: 'Para birimi kolonu eşlenmiş ancak satırda para birimi boş.', severity: 'warning' });
    } else if (currency && !/^[A-Z]{3}$/.test(currency)) {
      pushIssue(context, { field: 'currency', code: 'PARA_BIRIMI_GECERSIZ', message: `"${currency}" üç harfli geçerli bir para birimi kodu değil.`, severity: 'warning' });
    }
    if (currencyResolutionNeeded && currency && currency !== 'TRY' && (exchangeRate === null || exchangeRate <= 0)) {
      pushIssue(context, { field: 'exchangeRate', code: exchangeRate === null ? 'KUR_EKSIK' : 'KUR_GECERSIZ', message: `${currency} satırında pozitif kur gerekli.`, severity: 'warning' });
    }
    if (currency === 'TRY' && exchangeRate !== null && exchangeRate > 0 && Math.abs(exchangeRate - 1) > 0.000001) {
      pushIssue(context, { field: 'exchangeRate', code: 'BAZ_PARA_KURU_TUTARSIZ', message: 'TRY satırında kur 1 olmalıdır; boş kur kabul edilir.', severity: 'warning' });
    }

    const quantity = read('quantity') as number | null;
    const unitPrice = read('unitPrice') as number | null;
    const discountRate = read('discountRate') as number | null;
    const discountAmount = read('discountAmount') as number | null;
    if (quantity !== null && quantity <= 0) pushIssue(context, { field: 'quantity', code: 'MIKTAR_GECERSIZ', message: 'Miktar sıfırdan büyük olmalıdır.', severity: 'warning' });
    if (unitPrice !== null && unitPrice <= 0) pushIssue(context, { field: 'unitPrice', code: 'BIRIM_FIYAT_GECERSIZ', message: 'Birim fiyat sıfırdan büyük olmalıdır.', severity: 'warning' });
    if (discountRate !== null && (discountRate < 0 || discountRate > 100)) pushIssue(context, { field: 'discountRate', code: 'ISKONTO_ORANI_GECERSIZ', message: 'İskonto oranı %0 ile %100 arasında olmalıdır.', severity: 'warning' });
    if (discountAmount !== null && discountAmount < 0) pushIssue(context, { field: 'discountAmount', code: 'ISKONTO_TUTARI_GECERSIZ', message: 'İskonto tutarı negatif olamaz.', severity: 'warning' });
    if (quantity !== null && unitPrice !== null && netAmount !== null && quantity > 0 && unitPrice > 0) {
      const calculatedDiscount = discountAmount ?? (discountRate === null ? 0 : (quantity * unitPrice * discountRate) / 100);
      if (Math.abs((quantity * unitPrice) - calculatedDiscount - netAmount) > 0.02) {
        pushIssue(context, { field: 'netAmount', code: 'SATIR_TOPLAMI_TUTARSIZ', message: 'Miktar × birim fiyat − iskonto, matrah ile uyuşmuyor.', severity: 'warning' });
      }
    }

    const monetaryTolerance = 0.02;
    if (netAmount !== null && taxAmount !== null && grossAmount !== null) {
      if (Math.abs(netAmount + taxAmount - grossAmount) > monetaryTolerance) {
        pushIssue(context, {
          field: 'grossAmount',
          code: 'TUTAR_TUTARSIZ',
          message: `Matrah (${netAmount}) + KDV (${taxAmount}) genel toplama (${grossAmount}) eşit değil.`,
          severity: 'warning'
        });
      }
    }
    if (netAmount !== null && taxAmount !== null && taxRate !== null) {
      const expectedTax = (netAmount * taxRate) / 100;
      if (Math.abs(expectedTax - taxAmount) > monetaryTolerance) {
        pushIssue(context, {
          field: 'taxRate',
          code: 'KDV_ORANI_TUTARSIZ',
          message: `Matrah (${netAmount}) × KDV oranı (%${taxRate}) ile KDV tutarı (${taxAmount}) uyuşmuyor.`,
          severity: 'warning'
        });
      }
    }

    const documentDate = read('documentDate') as string | null;
    const paymentDate = read('paymentDate') as string | null;
    const hasAmount = netAmount !== null || grossAmount !== null;
    const isPayment = documentType === 'payment_in' || documentType === 'payment_out';
    // Fatura/giderin kendi belge tarihi zorunludur; sonradan yapılan ödeme
    // tarihi geçersiz bir fatura tarihini maskeleyemez. Nakit hareketlerinde
    // ise ödeme/tahsilat tarihi doğal birincil tarihtir.
    const hasDate = isPayment ? Boolean(paymentDate || documentDate) : Boolean(documentDate);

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
    if (documentNo && !options.aggregateByDocumentNo) {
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

    const roundTo = (value: number | null, digits: number) => value === null
      ? null
      : Math.round(value * (10 ** digits)) / (10 ** digits);
    const round2 = (value: number | null) => roundTo(value, 2);

    documents.push({
      documentType,
      documentSubtype,
      // Provenance satır bazında saklanır: tür kolonu kısmen doluysa aynı
      // dosyada hem kesin hem varsayım satır bulunabilir.
      documentTypeSource: typeFromColumn ? 'column' : (options.defaultDocumentTypeSource ?? 'profile_default'),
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
      currency,
      // Döviz kurları para tutarı değildir; dört-altı ondalık hassasiyeti
      // iki haneye yuvarlamak büyük dosyalarda ölçülebilir TL sapması üretir.
      exchangeRate: roundTo(exchangeRate, 6),
      netAmount: round2(netAmount),
      taxRate,
      taxAmount: round2(taxAmount),
      grossAmount: round2(grossAmount),
      paymentStatus,
      paidAmount: round2((read('paidAmount') as number | null) ?? (normalizeLabel(String(paymentStatus ?? '')) === 'odenmedi' ? 0 : null)),
      openAmount: round2((read('openAmount') as number | null) ?? (() => {
        if (normalizeLabel(String(paymentStatus ?? '')) !== 'odenmedi') return null;
        const debit = read('debitBaseAmount') as number | null;
        const credit = read('creditBaseAmount') as number | null;
        if (documentType === 'sales_invoice') return debit === null && credit === null ? grossAmount : (debit ?? 0) - (credit ?? 0);
        if (documentType === 'purchase_invoice' || documentType === 'expense') return debit === null && credit === null ? grossAmount : (credit ?? 0) - (debit ?? 0);
        return grossAmount;
      })()),
      openItemType: (read('openItemType') as string | null) ?? (normalizeLabel(String(paymentStatus ?? '')) === 'odenmedi'
        ? (documentType === 'sales_invoice' ? 'receivable' : documentType === 'purchase_invoice' || documentType === 'expense' ? 'payable' : 'open') : null),
      openCurrency: (read('openCurrency') as string | null) ?? (normalizeLabel(String(paymentStatus ?? '')) === 'odenmedi' ? baseCurrencyFromHeaders ?? currency : null),
      debitBaseAmount: round2(read('debitBaseAmount') as number | null),
      creditBaseAmount: round2(read('creditBaseAmount') as number | null),
      baseCurrency: (read('baseCurrency') as string | null) ?? baseCurrencyFromHeaders,
      quantity: round2(quantity),
      unitPrice: round2(unitPrice),
      discountRate,
      discountAmount: round2(discountAmount),
      sourceRow: context.rowNumber
    });
  }

  let outputDocuments = documents;
  if (options.aggregateByDocumentNo) {
    const aggregated = aggregateDocumentsByNumber(documents, issues);
    outputDocuments = aggregated.documents;
    rowsRejected += aggregated.rejectedRows;
  }

  if (issues.length >= MAX_ISSUES) {
    issues.push({
      row: null, field: null, code: 'UYARI_SINIRI',
      message: `Sorun listesi ${MAX_ISSUES} kayıtla sınırlandı; daha fazlası olabilir.`, severity: 'warning'
    });
  }

  const importedTypeSources = new Set(outputDocuments.map((document) => document.documentTypeSource));
  const documentTypeSource: DocumentTypeSource = importedTypeSources.size > 1
    ? 'mixed'
    : importedTypeSources.size === 1
      ? [...importedTypeSources][0]
      : options.defaultDocumentType
        ? (options.defaultDocumentTypeSource ?? 'explicit')
        : 'none';

  return {
    documents: outputDocuments,
    issues,
    documentTypeSource,
    resolvedColumns,
    unmappedColumns,
    rowsRead,
    rowsImported: outputDocuments.length,
    rowsRejected,
    duplicatesRejected
  };
}
