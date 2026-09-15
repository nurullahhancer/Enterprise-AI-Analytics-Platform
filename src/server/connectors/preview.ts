import { parseCsvShared } from '../ml/parser';
import { buildDatasetProfile } from '../intelligence/profiler';
import { classifyDataset } from '../intelligence/classifier';
import { buildSemanticColumnMapping } from '../intelligence/semanticMapper';
import { queryMsSqlAsCsv } from './mssql';
import { queryMySqlAsCsv } from './mysql';
import { queryPostgresAsCsv } from './postgres';
import type { ConfidenceBand, DatasetType } from '../intelligence/types';
import type { CanonicalField } from '../accounting/canonical';
import { autoDetectMapping } from '../accounting/mapping';
import {
  AccountingBindingError,
  parseAccountingBinding,
  transformSyncedContentToCanonical
} from '../accounting/connectorBinding';

/**
 * BAGLANTI ONIZLEMESI — kaydetmeden once "ne okuyorum, ne anliyorum".
 *
 * NEDEN GEREKLI: Bu urun musteri ERP'sinden veriyi KENDISI cekmeyi vaat
 * ediyor. Ama bugune kadar bir Logo/Netsis/Mikro veritabanina baglanan
 * yonetici, yapilandirmayi KAYDETMEDEN once dogru olup olmadigini
 * ogrenemiyordu: konnektor kaydediliyor, sonra ya elle `ingest` tetikleniyor
 * ya da zamanlanmis esitleme calisana kadar bekleniyor. Yanlis sunucu adi,
 * yanlis firma numarasi ya da bos donen bir sorgu ancak o noktada goruluyordu.
 *
 * Onizleme HICBIR SEY KAYDETMEZ: ne konnektor, ne veri seti, ne zamanlama.
 * Yalnizca okur ve ne anladigini soyler.
 *
 * URUNUN FARKI TAM BURADA GORUNUR. Musteriye "baglanti basarili" demek bir
 * sey ifade etmez; asil soru sistemin o kolonlari ANLAYIP anlamadigidir. Logo
 * tablosundaki `NETTOTAL` kolonunun "Brut/Genel Toplam" oldugunu kurulum
 * aninda gostermek, urunun semantik katmanini vaat degil KANIT haline
 * getirir. Anlasilamayan kolonlar da ayni durustlukle listelenir; sessizce
 * atlanmaz.
 */

/** Onizlemede kullaniciya gosterilen en fazla satir. */
const PREVIEW_ROWS = 20;

export type PreviewableSqlType = 'postgresql' | 'mysql' | 'mssql';

export interface PreviewUnderstoodColumn {
  column: string;
  field: string;
  label: string;
  confidence: ConfidenceBand;
}

export interface PreviewReviewField {
  field: string;
  label: string;
  candidates: string[];
}

export interface ConnectorAccountingPreview {
  status: 'ready' | 'needs_mapping';
  documentCount: number;
  rejectedCount: number;
  profileKey: string | null;
  warnings: string[];
  message: string | null;
}

export interface ConnectorPreview {
  /** Kaynaktan okunan toplam satir (onizlemede gosterilenden fazla olabilir). */
  rowCount: number;
  columnCount: number;
  columns: string[];
  /** En fazla PREVIEW_ROWS satir; kaynak daha fazlaysa `sampleTruncated` true. */
  sampleRows: string[][];
  sampleTruncated: boolean;
  datasetType: DatasetType;
  /** Guvenle eslenen benzersiz kaynak kolonu sayisi. */
  understoodColumnCount: number;
  /** understoodColumnCount / tum kaynak kolonlari; veri dogrulugunu OLÇMEZ. */
  understoodColumnPercentage: number;
  understood: PreviewUnderstoodColumn[];
  needsReview: PreviewReviewField[];
  unrecognizedColumns: string[];
  warnings: string[];
  /** Başlıklardan bulunan, kullanıcı tarafından doğrulanması gereken ilk eşleme. */
  accountingSuggestion: Partial<Record<CanonicalField, string>>;
  /** Muhasebe bağlaması gönderildiyse gerçek satırlarla yapılan doğrulama. */
  accountingValidation: ConnectorAccountingPreview | null;
}

async function fetchSqlCsv(type: PreviewableSqlType, config: unknown, signal?: AbortSignal) {
  if (type === 'mssql') return queryMsSqlAsCsv(config, signal);
  if (type === 'postgresql') return queryPostgresAsCsv(config, signal);
  return queryMySqlAsCsv(config, signal);
}

/**
 * Onizlemeyi uretir.
 *
 * Yapilandirma dogrulamasi, host izin listesi, SSRF kontrolu ve salt-okunur
 * sorgu denetimi konnektorun KENDI `query*AsCsv` fonksiyonunda yapilir; burada
 * ayri bir yol acilmaz. Onizlemenin esitlemeden tek farki, sonucu hicbir yere
 * yazmamasidir.
 */
export async function previewSqlConnector(
  type: PreviewableSqlType,
  config: unknown,
  signal?: AbortSignal
): Promise<ConnectorPreview> {
  const normalized = await fetchSqlCsv(type, config, signal);
  const preview = describeTabularPreview(normalized.csv, normalized.rowCount, normalized.warnings);
  const rawAccounting = config && typeof config === 'object' && !Array.isArray(config)
    ? (config as Record<string, unknown>).accounting
    : undefined;
  return {
    ...preview,
    accountingValidation: assessConnectorAccounting(normalized.csv, rawAccounting)
  };
}

/**
 * Bağlantının muhasebe eşlemesini aynı veriyle, hiçbir şey kaydetmeden sınar.
 * İlk denemede eksik eşleme normal bir kurulum durumudur; kaynak bağlantı
 * hatası gibi 502'ye çevrilmez, kullanıcıya hangi adımın eksik olduğu döner.
 */
export function assessConnectorAccounting(csv: string, rawBinding: unknown): ConnectorAccountingPreview | null {
  if (rawBinding === undefined || rawBinding === null) return null;
  try {
    const binding = parseAccountingBinding(rawBinding);
    if (!binding) return null;
    const headers = parseCsvShared(csv)[0] ?? [];
    const result = transformSyncedContentToCanonical(csv, binding, headers);
    return {
      status: 'ready',
      documentCount: result.documentCount,
      rejectedCount: result.rejectedCount,
      profileKey: result.profileKey,
      warnings: result.warnings,
      message: null
    };
  } catch (error) {
    return {
      status: 'needs_mapping',
      documentCount: 0,
      rejectedCount: 0,
      profileKey: null,
      warnings: [],
      message: error instanceof AccountingBindingError
        ? error.message
        : 'Muhasebe eşlemesi doğrulanamadı; kolon seçimlerini kontrol edin.'
    };
  }
}

/**
 * CSV metnini onizlemeye cevirir. Getirme katmanindan ayri tutuldu: boylece
 * ne anlatildigi, canli bir veritabani olmadan da sinanabilir.
 */
export function describeTabularPreview(
  csv: string,
  rowCount: number,
  sourceWarnings: string[] = []
): ConnectorPreview {
  const rows = parseCsvShared(csv);
  const header = rows[0] ?? [];
  const body = rows.slice(1);

  const profile = buildDatasetProfile(csv, 'onizleme.csv');
  const classification = classifyDataset(profile);
  const mapping = buildSemanticColumnMapping(profile, classification.primaryType);

  const understood: PreviewUnderstoodColumn[] = [];
  const needsReview: PreviewReviewField[] = [];
  for (const field of mapping.fields) {
    if (field.status === 'mapped' && field.column) {
      understood.push({
        column: field.column,
        field: field.field,
        label: field.label,
        confidence: field.confidenceBand
      });
    } else if (field.status === 'ambiguous' && field.decisionStatus === 'CONFLICT'
      && field.autoAcceptThreshold !== undefined && field.score >= field.autoAcceptThreshold) {
      // Belirsiz alanlari gizlemek, urunun tam olarak duzeltmeye calistigi
      // sessiz basarisizliktir: kullanici kolonun anlasildigini saniyor.
      //
      // Ama HER belirsizligi gostermek de ayni olcude kotudur. Olculdu: temiz
      // 5 kolonluk bir fatura ihracatinda ham `ambiguous` sayisi 9 cikiyor ve
      // bunlarin cogu (`value_date`, `bank_account`, `payment_date`) dosyada
      // HIC BULUNMAYAN alanlarin `belge_tarihi` ile zayif eslesmesinden
      // ibaret. Kurulum ekraninda 9 uyari gostermek, urunun veri denetcisinde
      // acikca yasakladigi seydir: "bir denetcinin en onemli ozelligi bulmak
      // degil, yok yere otmemektir."
      //
      // `CONFLICT` ile `REVIEW_REQUIRED` ayrimi tam bu isi yapar ve modelde
      // zaten birinci sinif: `CONFLICT` iki kolonun GERCEKTEN yaristigi
      // (marj < 0.12) durumdur; `REVIEW_REQUIRED` ise kanitin zayif oldugu,
      // yani alanin muhtemelen dosyada olmadigi durumdur. Kullanicinin karar
      // verebilecegi tek sey birincisidir.
      //
      // `CONFLICT` tek basina da yetmiyor: iki tarih kolonu (`belge_tarihi`,
      // `fatura_tarihi`) tasiyan bir dosyada, o dosyada HIC BULUNMAYAN valor /
      // odeme / vade tarihi alanlari da ikisine esit zayiflikta eslesip
      // cakisma uretiyor — olculdu, 5 satir. Tepe adayin kabul barajini
      // GECMESI de arandiginda geriye yalnizca gercek karar kaliyor: kanit
      // eslemeye yetiyor ve tek engel beraberlik. Baraj asilmiyorsa alan
      // zaten dosyada yok demektir.
      needsReview.push({
        field: field.field,
        label: field.label,
        candidates: field.candidates.slice(0, 3).map((candidate) => candidate.column)
      });
    }
  }

  const claimed = new Set(understood.map((item) => item.column));
  const unrecognizedColumns = header.filter((name) => !claimed.has(name));
  // Bu oran yalnizca kurulumdaki kolon kapsamasini olcer: kac baslik semantik
  // bir alana guvenle eslendi. Degerlerin dogru oldugunu, belgenin eksiksiz
  // oldugunu veya ERP sablonunun dogrulandigini iddia etmez.
  const understoodColumnCount = claimed.size;
  const understoodColumnPercentage = header.length > 0
    ? Math.round((understoodColumnCount / header.length) * 100)
    : 0;
  const accountingSuggestion = Object.fromEntries(
    Object.entries(autoDetectMapping(header))
      .filter((entry): entry is [CanonicalField, { column: string }] => typeof entry[1]?.column === 'string')
      .map(([field, rule]) => [field, rule.column])
  ) as Partial<Record<CanonicalField, string>>;

  const warnings = [...sourceWarnings];
  if (rowCount === 0) {
    warnings.push('Sorgu calisti ancak hicbir satir donmedi. Firma/donem numarasi ya da tarih filtresi beklediginizden dar olabilir.');
  }
  if (understood.length === 0 && rowCount > 0) {
    warnings.push('Kolonlarin hicbiri taninan bir alana eslesmedi. Sorgunuz beklenen kolonlari donduruyor mu kontrol edin.');
  }

  return {
    rowCount,
    columnCount: header.length,
    columns: header,
    sampleRows: body.slice(0, PREVIEW_ROWS),
    sampleTruncated: body.length > PREVIEW_ROWS,
    datasetType: classification.primaryType,
    understoodColumnCount,
    understoodColumnPercentage,
    understood,
    needsReview,
    unrecognizedColumns,
    warnings,
    accountingSuggestion,
    accountingValidation: null
  };
}
