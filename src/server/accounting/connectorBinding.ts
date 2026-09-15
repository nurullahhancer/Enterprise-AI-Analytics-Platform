/**
 * Konnektör → muhasebe eşlemesi bağlama.
 *
 * Amaç kullanıcı tarafında tek bir kurulum: bağlantı bir kez "bu bir muhasebe
 * kaynağıdır, şu şablonla eşle" diye işaretlenir; sonraki her senkron ham veri
 * yerine doğrudan kanonik muhasebe veri setini üretir. Kullanıcının her
 * senkrondan sonra "Muhasebe Aktar" ekranına gidip eşlemeyi elle tetiklemesi
 * gerekmez.
 *
 * Kritik davranış: eşleme başarısız olursa **sessizce boş veri yazılmaz**.
 * Kaynak API alan adlarını değiştirdiğinde bağlantı "çalışıyor" görünürken
 * veri setinin sessizce boşalması, fark edilmesi en zor arıza olurdu.
 */

import { CANONICAL_FIELDS, CanonicalField, DocumentType, DOCUMENT_TYPES, toCanonicalCsv } from './canonical';
import { applyMapping, FieldMap, FieldRule, FieldTransform } from './mapping';
import { getProfile, suggestProfiles } from './profiles';

export interface AccountingBinding {
  /** Hazır şablon anahtarı; boşsa başlıklardan otomatik eşleme denenir. */
  profileKey?: string;
  /** Kaynakta belge türü kolonu yoksa tüm kayıtların türü. */
  defaultDocumentType?: DocumentType;
  /** Kullanıcının elle düzelttiği eşleme; şablonu ezer. */
  mapping?: FieldMap;
}

export class AccountingBindingError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'AccountingBindingError';
  }
}

const FIELD_TRANSFORMS: readonly FieldTransform[] = ['text', 'number', 'date', 'percent', 'documentType', 'costType'];

function parseAccountingFieldMap(value: Record<string, unknown>): FieldMap {
  const knownFields = new Set<string>(CANONICAL_FIELDS);
  const parsed: FieldMap = {};
  for (const [field, rawRule] of Object.entries(value)) {
    if (!knownFields.has(field) || !rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', `Muhasebe eşlemesindeki "${field}" alanı geçersiz.`);
    }
    const input = rawRule as Record<string, unknown>;
    const rule: FieldRule = {};
    if (input.column !== undefined) {
      const column = typeof input.column === 'string' ? input.column.trim() : '';
      if (!column || column.length > 256 || /[\r\n\0]/.test(column)) {
        throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', `"${field}" için seçilen kolon geçersiz.`);
      }
      rule.column = column;
    }
    if (input.constant !== undefined) {
      const constant = typeof input.constant === 'string' ? input.constant.trim() : '';
      if (!constant || constant.length > 512 || /[\r\n\0]/.test(constant)) {
        throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', `"${field}" için sabit değer geçersiz.`);
      }
      rule.constant = constant;
    }
    if (!rule.column && !rule.constant) {
      throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', `"${field}" eşlemesinde kolon veya sabit değer bulunmalıdır.`);
    }
    if (input.transform !== undefined) {
      const transform = String(input.transform) as FieldTransform;
      if (!(FIELD_TRANSFORMS as readonly string[]).includes(transform)) {
        throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', `"${field}" dönüşümü geçersiz.`);
      }
      rule.transform = transform;
    }
    if (input.negate !== undefined) {
      if (typeof input.negate !== 'boolean') {
        throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', `"${field}" işaret ayarı geçersiz.`);
      }
      rule.negate = input.negate;
    }
    parsed[field as CanonicalField] = rule;
  }
  return parsed;
}

/** Konnektör yapılandırmasındaki muhasebe bloğunu doğrular. */
export function parseAccountingBinding(value: unknown): AccountingBinding | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new AccountingBindingError('INVALID_ACCOUNTING_BINDING', 'Muhasebe eşleme yapılandırması geçersiz.');
  }
  const input = value as Record<string, unknown>;
  const binding: AccountingBinding = {};

  if (input.profileKey !== undefined && input.profileKey !== null && input.profileKey !== '') {
    const key = String(input.profileKey);
    if (!getProfile(key)) {
      throw new AccountingBindingError('UNKNOWN_ACCOUNTING_PROFILE', `Bilinmeyen muhasebe şablonu: "${key}".`);
    }
    binding.profileKey = key;
  }

  if (input.defaultDocumentType !== undefined && input.defaultDocumentType !== null && input.defaultDocumentType !== '') {
    const type = String(input.defaultDocumentType);
    if (!(DOCUMENT_TYPES as readonly string[]).includes(type)) {
      throw new AccountingBindingError('UNKNOWN_DOCUMENT_TYPE', `Bilinmeyen belge türü: "${type}".`);
    }
    binding.defaultDocumentType = type as DocumentType;
  }

  if (input.mapping !== undefined && input.mapping !== null) {
    if (typeof input.mapping !== 'object' || Array.isArray(input.mapping)) {
      throw new AccountingBindingError('INVALID_ACCOUNTING_MAPPING', 'Muhasebe kolon eşlemesi geçersiz.');
    }
    binding.mapping = parseAccountingFieldMap(input.mapping as Record<string, unknown>);
  }

  return binding;
}

/**
 * Ucuz bir tutarlılık kontrolü: cari kolonu "tedarikçi" diyorsa belgeler
 * büyük olasılıkla alış tarafındadır. Engellemez, uyarır — çünkü bazı
 * işletmeler aynı kolonu her iki taraf için kullanır.
 */
export function directionWarnings(counterpartyColumn: string | undefined, documentType: string | undefined): string[] {
  if (!counterpartyColumn || !documentType) return [];
  const column = counterpartyColumn.toLocaleLowerCase('tr-TR');
  const supplierLike = /tedarik|satıcı|satici|supplier|vendor/.test(column);
  const customerLike = /müşteri|musteri|customer|client|alıcı|alici/.test(column);

  if (supplierLike && documentType === 'sales_invoice') {
    return [`Dikkat: cari kolonu "${counterpartyColumn}" tedarikçi gibi görünüyor ama belgeler satış faturası olarak işaretlendi; yön ters olabilir.`];
  }
  if (customerLike && (documentType === 'purchase_invoice' || documentType === 'expense')) {
    return [`Dikkat: cari kolonu "${counterpartyColumn}" müşteri gibi görünüyor ama belgeler alış/gider olarak işaretlendi; yön ters olabilir.`];
  }
  return [];
}

export interface AccountingTransformResult {
  csv: string;
  rowCount: number;
  columnCount: number;
  documentCount: number;
  rejectedCount: number;
  profileKey: string | null;
  warnings: string[];
}

/**
 * Senkrondan gelen ham CSV'yi kanonik muhasebe CSV'sine çevirir.
 *
 * Eşleme kaynağı sırası: kullanıcının elle eşlemesi > seçtiği şablon >
 * başlıklara en çok uyan şablon. Hiçbir belge üretilemezse hata fırlatılır ki
 * çağıran senkronu başarısız işaretlesin ve önceki veri seti korunsun.
 */
export function transformSyncedContentToCanonical(
  rawCsv: string,
  binding: AccountingBinding,
  headers: string[]
): AccountingTransformResult {
  let fields: FieldMap | null = binding.mapping && Object.keys(binding.mapping).length > 0 ? binding.mapping : null;
  let profileKey: string | null = binding.profileKey ?? null;
  let defaultDocumentType = binding.defaultDocumentType;

  if (!fields && profileKey) {
    const profile = getProfile(profileKey);
    if (!profile) {
      throw new AccountingBindingError('UNKNOWN_ACCOUNTING_PROFILE', `Bilinmeyen muhasebe şablonu: "${profileKey}".`);
    }
    fields = profile.fields;
    defaultDocumentType = defaultDocumentType ?? profile.defaultDocumentType;
  }

  if (!fields) {
    const suggestion = suggestProfiles(headers)[0];
    const profile = suggestion && suggestion.score >= 0.6 ? getProfile(suggestion.key) : null;
    if (!profile) {
      throw new AccountingBindingError(
        'ACCOUNTING_MAPPING_UNRESOLVED',
        'Kaynak verisi bilinen bir muhasebe şablonuna uymuyor; bağlantıda şablon veya kolon eşlemesi tanımlayın.'
      );
    }
    fields = profile.fields;
    profileKey = profile.key;
    defaultDocumentType = defaultDocumentType ?? profile.defaultDocumentType;
  }

  const result = applyMapping(rawCsv, fields, {
    defaultDocumentType,
    defaultDocumentTypeSource: binding.defaultDocumentType ? 'explicit' : 'profile_default'
  });

  if (result.documents.length === 0) {
    const reasons = result.issues.slice(0, 3).map((issue) => issue.message).join(' ');
    throw new AccountingBindingError(
      'ACCOUNTING_MAPPING_EMPTY',
      `Muhasebe eşlemesi hiçbir belge üretmedi; önceki veri seti korundu. ${reasons}`.trim()
    );
  }

  // ── Sessiz yön hatasına karşı koruma ────────────────────────────────────
  // Aynı başlıklara sahip bir **alış** faturası listesi, satış şablonuna
  // birebir uyar; başlıklardan ayırt etmek imkânsızdır. İnsan gözü olmayan
  // otomatik akışta şablonun varsayılanına güvenip tutarı ciroya yazmak,
  // gelir tablosunu sessizce ters çevirebilir. Bu yüzden burada tahmin
  // edilmez: kullanıcıdan bağlantı ayarında türü seçmesi istenir.
  if (result.documents.some((document) => document.documentTypeSource === 'profile_default')) {
    throw new AccountingBindingError(
      'ACCOUNTING_DOCUMENT_TYPE_REQUIRED',
      'Kaynak veride belge türü kolonu yok. Otomatik akışta tür tahmin edilmez; bağlantı ayarlarından belge türünü (satış/alış/gider/tahsilat) seçin.'
    );
  }

  const csv = toCanonicalCsv(result.documents);
  const headerLine = csv.split('\n')[0] ?? '';

  const warnings: string[] = [];
  if (result.rowsRejected > 0) {
    warnings.push(`${result.rowsRejected} satır zorunlu alan eksikliği nedeniyle aktarılmadı.`);
  }
  warnings.push(...directionWarnings(result.resolvedColumns.counterparty, result.documents[0]?.documentType));

  return {
    csv,
    rowCount: result.documents.length,
    columnCount: headerLine ? headerLine.split(',').length : 0,
    documentCount: result.documents.length,
    rejectedCount: result.rowsRejected,
    profileKey,
    warnings
  };
}
