/**
 * Muhasebe içe aktarma uçları.
 *
 * Akış bilinçli olarak iki adımdır: **önizle** ve **aktar**. Kullanıcı, verisi
 * platforma girmeden önce hangi kolonun neye eşlendiğini, kaç satırın
 * reddedildiğini ve hangi tutarların tutmadığını görür. Muhasebe verisinde
 * sessiz bir eşleme hatası, sonraki bütün analizleri sessizce yanlış yapar.
 *
 * İçe aktarma sonucu kanonik CSV'dir ve normal bir veri seti olarak saklanır;
 * böylece finansal motor, KPI'lar, panolar ve "Veriye Sor" hiçbir değişiklik
 * olmadan bu veriyi kullanır.
 */

import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import { unlink } from 'node:fs/promises';
import { AuthenticatedRequest, requireRoles } from '../index';
import logger from '../../lib/logger';
import { addAuditLog, getUserDataset, saveUserDataset, StorageQuotaError } from '../../lib/db';
import { summarizeDocuments, toCanonicalCsv, CANONICAL_CSV_HEADERS, DOCUMENT_TYPES, DocumentType } from '../accounting/canonical';
import { applyMapping, autoDetectMapping, FieldMap, MappingIssue, MappingResult } from '../accounting/mapping';
import { getProfile, listProfiles, suggestProfiles } from '../accounting/profiles';
import { scoreAccountingFieldCandidates } from '../accounting/fieldConfidence';
import { directionWarnings } from '../accounting/connectorBinding';
import { mutabakatYap } from '../accounting/mutabakat';
import { normalizeLabel, parseCsv } from '../ml/parser';
import { refreshDatasetIntelligence } from '../intelligence/persist';
import { invalidateOrganizationCaches } from '../cache/analysisCache';
import { maxUploadBytes, parseUploadedFile, uploadMiddleware } from '../datasets/uploadParser';

const router = Router();

const MAX_INLINE_CONTENT_CHARS = 900_000;
/** Bu uyum oranının üstünde bir şablon, kullanıcı seçmese de uygulanır. */
const AUTO_PROFILE_MIN_SCORE = 0.8;
const DOCUMENT_TYPE_LABEL_TR: Record<string, string> = {
  sales_invoice: 'Satış faturası',
  purchase_invoice: 'Alış faturası',
  expense: 'Gider',
  payment_in: 'Tahsilat',
  payment_out: 'Ödeme'
};
const PREVIEW_ROW_LIMIT = 20;
const PREVIEW_ISSUE_LIMIT = 50;

interface ResolvedInput {
  content: string;
  sourceName: string;
}

interface AccountingUploadRequest extends AuthenticatedRequest {
  accountingUploadInput?: ResolvedInput;
}

function profileCanAutoApply(fields: FieldMap, headers: string[]): boolean {
  const normalizedHeaders = new Set(headers.map((header) => normalizeLabel(header)));
  const exists = (field: keyof FieldMap): boolean => {
    const column = fields[field]?.column;
    return Boolean(column && normalizedHeaders.has(normalizeLabel(column)));
  };
  // Otomatik şablon yalnız gerçekten kullanabileceği tarih ve tutar
  // kolonları dosyada varsa uygulanır. Benzer birkaç genel başlık (Fatura No,
  // KDV, Toplam) vendor şablonunu seçtirmeye yetmez.
  return (exists('documentDate') || exists('paymentDate'))
    && (exists('netAmount') || exists('grossAmount'));
}

function profileFieldsPresentInFile(fields: FieldMap, headers: string[]): FieldMap {
  const normalizedHeaders = new Set(headers.map((header) => normalizeLabel(header)));
  return Object.fromEntries(Object.entries(fields).filter(([, rule]) => {
    if (!rule?.column) return true;
    return normalizedHeaders.has(normalizeLabel(rule.column));
  })) as FieldMap;
}

function summarizeMappingIssues(issues: MappingIssue[]) {
  const grouped = new Map<string, { code: string; count: number; severity: MappingIssue['severity']; sample: string }>();
  for (const issue of issues) {
    const current = grouped.get(issue.code);
    if (current) current.count += 1;
    else grouped.set(issue.code, { code: issue.code, count: 1, severity: issue.severity, sample: issue.message });
  }
  return [...grouped.values()].sort((left, right) => right.count - left.count);
}

function datasetWarning(issues: MappingIssue[]): string {
  const samples = issues.slice(0, 12).map((issue) => `${issue.code}${issue.row === null ? '' : ` (satır ${issue.row})`}`);
  if (samples.length === 0) return '';
  const errors = issues.filter((issue) => issue.severity === 'error').length;
  return `${issues.length} doğrulama kaydı (${errors} hata): ${samples.join(', ')}${issues.length > samples.length ? '…' : ''}`;
}

function describeDocumentTypeFallback(result: MappingResult, defaultDocumentType?: DocumentType): string | null {
  const profileDefaultCount = result.documents.filter((document) => document.documentTypeSource === 'profile_default').length;
  const explicitCount = result.documents.filter((document) => document.documentTypeSource === 'explicit').length;
  const label = DOCUMENT_TYPE_LABEL_TR[defaultDocumentType ?? 'sales_invoice'];

  if (profileDefaultCount === result.documents.length && profileDefaultCount > 0) {
    return `Dosyada belge türü kolonu yok; "${label}" şablon varsayılanı kullanıldı. Bu dosya alış/gider listesiyse yukarıdan türü değiştirin.`;
  }
  if (profileDefaultCount > 0) {
    return `Belge türü kolonu ${profileDefaultCount} satırda boş; bu satırlarda "${label}" şablon varsayılanı kullanıldı. Aktarmadan önce bu satırların yönünü doğrulayın.`;
  }
  if (explicitCount > 0 && result.documents.some((document) => document.documentTypeSource === 'column')) {
    return `Belge türü kolonu ${explicitCount} satırda boş; bu satırlarda seçilen "${label}" belge türü kullanıldı. Aktarmadan önce bu satırların yönünü doğrulayın.`;
  }
  return null;
}

async function resolveInput(req: AuthenticatedRequest): Promise<ResolvedInput | { error: { status: number; code: string; message: string } }> {
  const uploadedInput = (req as AccountingUploadRequest).accountingUploadInput;
  if (uploadedInput) return uploadedInput;

  const body = req.body || {};
  const organizationId = req.organization!.organization_id;

  if (typeof body.content === 'string' && body.content.trim()) {
    if (body.content.length > MAX_INLINE_CONTENT_CHARS) {
      return { error: { status: 413, code: 'CONTENT_TOO_LARGE', message: 'Dosya çok büyük; önce normal yükleme ekranından yükleyip datasetId ile aktarın.' } };
    }
    return { content: body.content, sourceName: typeof body.filename === 'string' ? body.filename.slice(0, 120) : 'muhasebe.csv' };
  }

  const datasetId = Number(body.datasetId);
  if (Number.isInteger(datasetId) && datasetId > 0) {
    const dataset = await getUserDataset(organizationId, datasetId);
    if (!dataset) {
      return { error: { status: 404, code: 'DATASET_NOT_FOUND', message: 'Belirtilen veri seti bulunamadı.' } };
    }
    return { content: dataset.file_content, sourceName: dataset.filename };
  }

  return { error: { status: 400, code: 'INPUT_REQUIRED', message: 'İçe aktarılacak dosya içeriği (content) veya datasetId gerekli.' } };
}

/**
 * Reddedilme kodlarinin insan diline karsiligi.
 *
 * Kullanici "neden girmedi" sorusunun cevabini bilmeden dosyayi duzeltemez;
 * tek bir "okunamadi" kelimesi hepsini ayni gosterip yanlis yere baktiriyordu.
 */
const RED_SEBEP_METINLERI: Record<string, string> = {
  ZORUNLU_ALAN_EKSIK: 'tutar veya tarih okunamadı',
  BELGE_TURU_YOK: 'belge türü ne kolondan okunabildi ne varsayılan verildi',
  MUKERRER_SATIR: 'önceki bir satırla birebir aynı',
  BELGE_BIRLESTIRME_TUTARSIZ: 'aynı belge numaralı satırlar çelişkili, güvenle birleştirilemedi',
  DURUM_HARIC_TUTULDU: 'ödeme durumu nedeniyle finansal sonuca alınmadı',
  VERI_YOK: 'dosyada başlık dışında satır yok'
};

function resolveMapping(body: Record<string, unknown>, headers: string[]): {
  fields: FieldMap;
  defaultDocumentType?: DocumentType;
  profileKey: string | null;
  mappingSource: 'profile' | 'custom' | 'auto' | 'auto_profile';
  aggregateByDocumentNo: boolean;
  allowedPaymentStatuses?: string[];
} {
  // Öncelik: kullanıcının elle düzelttiği eşleme > seçtiği şablon > otomatik
  // tanıma. Kullanıcı kararı her zaman tahmini ezer.
  const custom = body.mapping;
  if (custom && typeof custom === 'object' && !Array.isArray(custom) && Object.keys(custom).length > 0) {
    const profileKey = typeof body.profileKey === 'string' ? body.profileKey : null;
    const selectedProfile = profileKey ? getProfile(profileKey) : null;
    return {
      fields: custom as FieldMap,
      // Önizlemenin çözdüğü kolon eşlemesi UI'da düzenlenip geri geldiğinde
      // `mapping` artık custom olur. Kullanıcı türü ayrıca seçmediyse, seçili
      // profil varsayımını kaybetmemeliyiz; aksi hâlde önizlemede oluşan
      // belgeler aktarımda birdenbire "belge türü yok" diye reddedilir.
      defaultDocumentType: parseDocumentType(body.defaultDocumentType) ?? selectedProfile?.defaultDocumentType,
      profileKey,
      mappingSource: 'custom',
      aggregateByDocumentNo: selectedProfile?.aggregateByDocumentNo ?? false,
      allowedPaymentStatuses: selectedProfile?.allowedPaymentStatuses
    };
  }

  if (typeof body.profileKey === 'string' && body.profileKey) {
    const profile = getProfile(body.profileKey);
    if (profile) {
      return {
        fields: profileFieldsPresentInFile(profile.fields, headers),
        defaultDocumentType: parseDocumentType(body.defaultDocumentType) ?? profile.defaultDocumentType,
        profileKey: profile.key,
        mappingSource: 'profile',
        aggregateByDocumentNo: profile.aggregateByDocumentNo ?? false,
        allowedPaymentStatuses: profile.allowedPaymentStatuses
      };
    }
  }

  // Kullanıcı şablon seçmediyse, dosya bir şablona yeterince uyuyorsa o şablon
  // kendiliğinden uygulanır. Aksi hâlde ilk önizleme çoğu dosyada "0 belge"
  // ile açılıyor ve kullanıcının bunu düzeltmek için önce öneriyi fark edip
  // tıklaması gerekiyordu — gereksiz bir engel.
  const suggestion = suggestProfiles(headers)[0];
  if (suggestion && suggestion.score >= AUTO_PROFILE_MIN_SCORE) {
    const profile = getProfile(suggestion.key);
    if (profile && profileCanAutoApply(profile.fields, headers)) {
      return {
        fields: profileFieldsPresentInFile(profile.fields, headers),
        defaultDocumentType: parseDocumentType(body.defaultDocumentType) ?? profile.defaultDocumentType,
        profileKey: profile.key,
        mappingSource: 'auto_profile',
        aggregateByDocumentNo: profile.aggregateByDocumentNo ?? false,
        allowedPaymentStatuses: profile.allowedPaymentStatuses
      };
    }
  }

  return {
    fields: autoDetectMapping(headers),
    defaultDocumentType: parseDocumentType(body.defaultDocumentType),
    profileKey: null,
    mappingSource: 'auto',
    aggregateByDocumentNo: false
  };
}

function parseDocumentType(value: unknown): DocumentType | undefined {
  return typeof value === 'string' && (DOCUMENT_TYPES as readonly string[]).includes(value)
    ? value as DocumentType
    : undefined;
}

/**
 * BOZUK CSV, SUNUCU HATASI DEGIL KULLANICI HATASIDIR.
 *
 * `parseCsv` kapanmamis tirnak gordugunde firlatir ve mesaji bu depoda
 * yazilmistir ("CSV dosyasinda kapanmamis bir tirnak isareti var."). Rota bu
 * istisnayi `next(err)` ile genel isleyiciye birakinca kullanici 500 "sunucu
 * hatasi" goruyordu: hem sorun sunucunun kusuru gibi gorunuyor hem de neyi
 * duzeltecegi soylenmiyordu. Excel disa aktarimlarinda kapanmamis tirnak cok
 * yaygindir ve kullanicinin duzeltebilecegi bir seydir.
 *
 * Yalniz `parseCsv`in KENDI mesaji gecirilir; baska bir istisna turu yine
 * yukari firlatilir, cunku surucu/kutuphane mesajlari ic ayrinti sizdirabilir.
 */
function guvenliParseCsv(content: string): { rows: string[][] } | { error: { status: number; code: string; message: string } } {
  try {
    return { rows: parseCsv(content) };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (/^CSV dosyas/.test(message)) {
      return { error: { status: 422, code: 'CSV_PARSE_FAILED', message } };
    }
    throw error;
  }
}

/**
 * BELGE TURU KAYNAGI HIC YOK MU?
 *
 * Kanonik model FATURA/ODEME sekillidir; her belgenin bir turu olmak
 * zorundadir (`sales_invoice`, `purchase_invoice`, `expense`, `payment_in`,
 * `payment_out`). Bir YEVMIYE/MUAVIN dokumu ise belge degil KAYIT SATIRI
 * tasir ve icinde tur bilgisi bulunmaz.
 *
 * OLCULDU (2026-09-05): `luca_yevmiye` sablonu dengeli bir yevmiyede 9
 * satirin 9'unu `BELGE_TURU_YOK` ile reddediyor ve istek `NO_DOCUMENTS_MAPPED`
 * ile 422 donuyordu. Mesaj "kolon eslemesini gozden gecirin" diyor, yani
 * kullaniciya DOSYASI BOZUKMUS gibi geliyordu — oysa sorun dosyada degil,
 * o sablonun belge turu uretememesindeydi. Daha kotusu: `preview-file` ayni
 * sablonu 0.80 guvenle ONERIYORDU. Oneri ile ice aktarma birbiriyle celisiyordu.
 *
 * Bu kontrol STATIK bir ozelliktir: satirlar denenmeden once bilinir.
 */
function belgeTuruKaynagiYok(
  fields: FieldMap,
  defaultDocumentType: DocumentType | null | undefined,
  mappingSource: 'profile' | 'custom' | 'auto' | 'auto_profile'
): boolean {
  /**
   * YALNIZCA BIR SABLON SOZ KONUSUYSA.
   *
   * Otomatik eslemede belge turunun bulunamamasi baska bir seydir: dosya
   * muhasebe dosyasi bile olmayabilir (`ad,soyad` gibi). Orada "bu bir yevmiye
   * dokumu" demek YANLIS YONLENDIRME olurdu; genel `NO_DOCUMENTS_MAPPED`
   * mesaji dogru olandir. Ozel mesaj yalnizca SECILMIS bir sablonun yapisal
   * olarak belge turu uretememesi durumuna aittir.
   */
  if (mappingSource !== 'profile' && mappingSource !== 'auto_profile') return false;
  return !fields.documentType?.column && !defaultDocumentType;
}

/** Kullaniciya ne yapacagini soyleyen tek mesaj; iki uc noktada da ayni. */
const BELGE_TURU_KAYNAGI_YOK_MESAJI =
  'Bu şablon belge türü taşımıyor: yevmiye/muavin dökümleri belge değil kayıt satırı içerir. '
  + 'Muhasebe içe aktarma fatura ve ödeme belgelerini hedefler. Yevmiye dosyasını genel veri yükleme ile analiz edin '
  + '(borç/alacak toplamları ve hesap kırılımları orada çıkar), ya da tüm satırlar aynı türdeyse belge türünü elle seçin.';

function hasInvalidDefaultDocumentType(body: Record<string, unknown>): boolean {
  const raw = body.defaultDocumentType;
  return raw !== undefined && raw !== null && raw !== '' && parseDocumentType(raw) === undefined;
}

/** Kullanılabilir şablonlar — arayüz açılışında listelenir. */
router.get('/profiles', (_req: AuthenticatedRequest, res: Response) => {
  res.json({ profiles: listProfiles(), documentTypes: DOCUMENT_TYPES, canonicalHeaders: CANONICAL_CSV_HEADERS });
});

/**
 * Önizleme: hiçbir şey kaydetmez. Eşlemeyi, ilk satırları, sorunları ve özeti
 * döndürür ki kullanıcı aktarmadan önce doğrulasın.
 */
async function previewHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (hasInvalidDefaultDocumentType(req.body || {})) {
      return res.status(400).json({
        error: { code: 'INVALID_DOCUMENT_TYPE', message: 'Varsayılan belge türü geçersiz.' }
      });
    }
    const input = await resolveInput(req);
    if ('error' in input) {
      return res.status(input.error.status).json({ error: { code: input.error.code, message: input.error.message } });
    }

    const parsed = guvenliParseCsv(input.content);
    if ('error' in parsed) {
      return res.status(parsed.error.status).json({ error: { code: parsed.error.code, message: parsed.error.message } });
    }
    const rows = parsed.rows;
    if (rows.length === 0) {
      return res.status(422).json({ error: { code: 'EMPTY_FILE', message: 'Dosya okunamadı veya boş.' } });
    }
    const headers = rows[0];
    const { fields, defaultDocumentType, profileKey, mappingSource, aggregateByDocumentNo, allowedPaymentStatuses } = resolveMapping(req.body || {}, headers);
    const explicitType = parseDocumentType((req.body || {}).defaultDocumentType);
    const result = applyMapping(input.content, fields, {
      defaultDocumentType,
      defaultDocumentTypeSource: explicitType ? 'explicit' : 'profile_default',
      aggregateByDocumentNo,
      allowedPaymentStatuses
    });

    res.json({
      source: { name: input.sourceName, headers, rowCount: Math.max(rows.length - 1, 0) },
      /**
       * ONIZLEME ENGELLENMEZ, UYARILIR.
       *
       * Belge turu kaynagi yoksa ice aktarma calismaz; ama onizlemeyi hata ile
       * kesmek kullanicinin kolon eslesmelerini gormesini ve turu ELLE
       * secmesini de engellerdi. Onizleme doner, engel isaretlenir.
       */
      blocked: belgeTuruKaynagiYok(fields, defaultDocumentType, mappingSource)
        ? { code: 'BELGE_TURU_KAYNAGI_YOK', message: BELGE_TURU_KAYNAGI_YOK_MESAJI }
        : null,
      suggestedProfiles: suggestProfiles(headers).slice(0, 3),
      mapping: { source: mappingSource, profileKey, fields, defaultDocumentType: defaultDocumentType ?? null },
      // Her kanonik alan için güven skoru + alternatif adaylar: genel veri seti
      // eşleme ekranıyla aynı puanlama motorunu kullanır (bkz. fieldConfidence.ts).
      fieldMatches: scoreAccountingFieldCandidates(headers, rows.slice(1, 50), fields),
      resolvedColumns: result.resolvedColumns,
      unmappedColumns: result.unmappedColumns,
      preview: result.documents.slice(0, PREVIEW_ROW_LIMIT),
      summary: summarizeDocuments(result.documents),
      counts: {
        read: result.rowsRead,
        imported: result.rowsImported,
        rejected: result.rowsRejected,
        duplicatesRejected: result.duplicatesRejected
      },
      documentTypeSource: result.documentTypeSource,
      // Kullanıcı, tutarların ciroya mı maliyete mi yazılacağını belirleyen
      // kararın nereden geldiğini görmeli: veriden mi, kendi seçiminden mi,
      // yoksa şablonun varsayımından mı.
      documentTypeWarning: describeDocumentTypeFallback(result, defaultDocumentType),
      directionWarnings: directionWarnings(result.resolvedColumns.counterparty, result.documents[0]?.documentType),
      issues: result.issues.slice(0, PREVIEW_ISSUE_LIMIT),
      issueCount: result.issues.length,
      issueSummary: summarizeMappingIssues(result.issues),
      issuesTruncated: result.issues.length > PREVIEW_ISSUE_LIMIT
    });
  } catch (err) {
    next(err);
  }
}

/**
 * İçe aktarma: eşlemeyi uygular, kanonik CSV'yi veri seti olarak kaydeder.
 * Hiçbir belge aktarılamadıysa veri seti oluşturulmaz — boş bir veri setinin
 * analiz ekranlarında görünmesi, entegrasyonun çalıştığı izlenimi verirdi.
 */
async function importHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    if (hasInvalidDefaultDocumentType(req.body || {})) {
      return res.status(400).json({
        error: { code: 'INVALID_DOCUMENT_TYPE', message: 'Varsayılan belge türü geçersiz.' }
      });
    }
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;

    const input = await resolveInput(req);
    if ('error' in input) {
      return res.status(input.error.status).json({ error: { code: input.error.code, message: input.error.message } });
    }

    const parsed = guvenliParseCsv(input.content);
    if ('error' in parsed) {
      return res.status(parsed.error.status).json({ error: { code: parsed.error.code, message: parsed.error.message } });
    }
    const rows = parsed.rows;
    if (rows.length === 0) {
      return res.status(422).json({ error: { code: 'EMPTY_FILE', message: 'Dosya okunamadı veya boş.' } });
    }
    const headers = rows[0];
    const { fields, defaultDocumentType, profileKey, mappingSource, aggregateByDocumentNo, allowedPaymentStatuses } = resolveMapping(req.body || {}, headers);
    const explicitType = parseDocumentType((req.body || {}).defaultDocumentType);
    if (belgeTuruKaynagiYok(fields, defaultDocumentType, mappingSource)) {
      return res.status(422).json({
        error: { code: 'BELGE_TURU_KAYNAGI_YOK', message: BELGE_TURU_KAYNAGI_YOK_MESAJI }
      });
    }
    const result = applyMapping(input.content, fields, {
      defaultDocumentType,
      defaultDocumentTypeSource: explicitType ? 'explicit' : 'profile_default',
      aggregateByDocumentNo,
      allowedPaymentStatuses
    });

    if (result.documents.length === 0) {
      return res.status(422).json({
        error: {
          code: 'NO_DOCUMENTS_MAPPED',
          message: 'Eşleme sonucunda hiçbir belge oluşmadı; kolon eşlemesini gözden geçirin.',
          details: result.issues.slice(0, PREVIEW_ISSUE_LIMIT)
        }
      });
    }

    const csv = toCanonicalCsv(result.documents);
    const actualColumnCount = csv.trimEnd().split('\n')[0].split(',').length;
    const summary = summarizeDocuments(result.documents);
    const baseName = (input.sourceName || 'muhasebe').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60);
    const filename = `${baseName || 'muhasebe'}_kanonik.csv`;

    let datasetId: number;
    try {
      datasetId = await saveUserDataset(
        organizationId,
        filename,
        csv,
        datasetWarning(result.issues),
        result.documents.length,
        actualColumnCount,
        email,
        // Aynı kaynağın tekrar aktarımı yeni bir veri seti yığmak yerine
        // öncekini tazeler; muhasebe verisi düzenli olarak yeniden çekilir.
        {
          sourceType: 'file', sourceRef: `accounting:${profileKey ?? 'auto'}:${baseName}`,
          replaceExistingSource: true, restoreAnalysisScopeOnReplace: true
        }
      );
    } catch (error) {
      if (error instanceof StorageQuotaError) {
        return res.status(413).json({ error: { code: error.code, message: error.message } });
      }
      throw error;
    }

    // Kanonik muhasebe CSV'si de bir veri setidir; türü tanınmazsa "Derin Alan
    // Analitiği" bu veriyi genel tablo sanıp özel analizleri atlıyordu.
    await refreshDatasetIntelligence(organizationId, datasetId, filename, csv);
    invalidateOrganizationCaches(organizationId);

    await addAuditLog(
      organizationId,
      'Accounting Import',
      `Muhasebe verisi aktarıldı: ${input.sourceName} → ${filename} (${result.rowsImported} belge, ${result.rowsRejected} red, şablon: ${profileKey ?? mappingSource}, belge türü kaynağı: ${result.documentTypeSource})`,
      req.ip,
      email
    ).catch((error) => logger.warn('Muhasebe içe aktarma denetim kaydı yazılamadı.', { error }));

    logger.info('Muhasebe verisi içe aktarıldı.', {
      organizationId,
      datasetId,
      imported: result.rowsImported,
      rejected: result.rowsRejected,
      profile: profileKey ?? mappingSource
    });

    res.status(201).json({
      dataset: { id: datasetId, filename, rowCount: result.documents.length, columnCount: actualColumnCount, warning: datasetWarning(result.issues) || null },
      mapping: { source: mappingSource, profileKey },
      counts: { read: result.rowsRead, imported: result.rowsImported, rejected: result.rowsRejected, duplicatesRejected: result.duplicatesRejected },
      documentTypeSource: result.documentTypeSource,
      directionWarnings: directionWarnings(result.resolvedColumns.counterparty, result.documents[0]?.documentType),
      summary,
      issues: result.issues.slice(0, PREVIEW_ISSUE_LIMIT),
      issueCount: result.issues.length,
      issueSummary: summarizeMappingIssues(result.issues),
      issuesTruncated: result.issues.length > PREVIEW_ISSUE_LIMIT
    });
  } catch (err) {
    next(err);
  }
}

type AccountingRouteHandler = (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<unknown>;

/**
 * Büyük metinler ile Excel/JSON/UBL dosyalarını yalnız istek süresince diskte
 * tutar. Önizleme, kullanıcının veri setleri listesine gizli bir kopya eklemez;
 * geçici dosya hem başarılı hem hatalı akışta silinir.
 */
function multipartAccountingHandler(handler: AccountingRouteHandler) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    uploadMiddleware(req, res, async (uploadError) => {
      if (uploadError) {
        const tooLarge = uploadError instanceof multer.MulterError && uploadError.code === 'LIMIT_FILE_SIZE';
        return res.status(tooLarge ? 413 : 400).json({
          error: {
            code: tooLarge ? 'UPLOAD_TOO_LARGE' : 'BAD_REQUEST',
            message: tooLarge
              ? `Dosya en fazla ${Math.floor(maxUploadBytes / 1024 / 1024)} MiB olabilir.`
              : uploadError.message
          }
        });
      }
      if (!req.file) {
        return res.status(400).json({ error: { code: 'MISSING_FILE', message: 'Lütfen bir dosya seçin.' } });
      }

      try {
        const body = req.body || {};
        if (hasInvalidDefaultDocumentType(body)) {
          return res.status(400).json({
            error: { code: 'INVALID_DOCUMENT_TYPE', message: 'Varsayılan belge türü geçersiz.' }
          });
        }
        const documentType = typeof body.defaultDocumentType === 'string' ? body.defaultDocumentType : undefined;
        const parsedFile = await parseUploadedFile(req.file, documentType);
        if (parsedFile.rowCount < 1 || parsedFile.columnCount < 1) {
          return res.status(400).json({
            error: { code: 'EMPTY_DATASET', message: 'Dosya başlık ve en az bir veri satırı içermelidir.' }
          });
        }

        let mapping: unknown = body.mapping;
        if (typeof mapping === 'string' && mapping.trim()) {
          try {
            mapping = JSON.parse(mapping);
          } catch {
            return res.status(400).json({ error: { code: 'INVALID_MAPPING', message: 'Kolon eşlemesi geçerli JSON değil.' } });
          }
        }
        req.body = { ...body, mapping };
        (req as AccountingUploadRequest).accountingUploadInput = {
          content: parsedFile.content,
          sourceName: req.file.originalname.replace(/[\r\n\0]/g, '').slice(0, 120) || 'muhasebe.csv'
        };
        await handler(req, res, next);
      } catch (error: any) {
        if (res.headersSent) return next(error);
        logger.warn('Muhasebe dosyası ayrıştırılamadı.', { error });
        return res.status(400).json({
          error: { code: 'PARSE_ERROR', message: error?.message || 'Dosya okunamadı.' }
        });
      } finally {
        await unlink(req.file.path).catch((cleanupError) => logger.warn('Geçici muhasebe dosyası silinemedi.', { cleanupError }));
      }
    });
  };
}

/**
 * IKI DOSYAYI KARSILASTIRIR VE FARKLARI SEBEBIYLE BIRLIKTE DONDURUR.
 *
 * Her dosya KENDI satici profiliyle bagimsiz taninir; biri Parasut cikstisi,
 * digeri Logo dokumu olabilir. Ortak alanlara indirme isini semantik katman
 * yapar, karsilastirmayi `mutabakat.ts` yapar.
 *
 * Bu uc hicbir sey KAYDETMEZ: yuklenen icerik bellekte islenir, sonuc donulur
 * ve atilir. Teshis koyar, kayit atmaz.
 */
async function mutabakatHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const govde = (req.body || {}) as Record<string, unknown>;
    const taraflar: Array<{ etiketAlan: string; icerikAlan: string }> = [
      { etiketAlan: 'solAd', icerikAlan: 'solContent' },
      { etiketAlan: 'sagAd', icerikAlan: 'sagContent' }
    ];

    const hazir: Array<{ ad: string; belgeler: MappingResult['documents']; profil: string | null; satir: number; reddedilen: number; reddSebepleri: Record<string, number>; turVarsayildi: boolean }> = [];
    for (const taraf of taraflar) {
      const icerik = govde[taraf.icerikAlan];
      if (typeof icerik !== 'string' || !icerik.trim()) {
        return res.status(400).json({
          error: { code: 'MISSING_CONTENT', message: 'Karşılaştırma için iki dosyanın içeriği de gereklidir.' }
        });
      }
      const parsed = guvenliParseCsv(icerik);
      if ('error' in parsed) {
        return res.status(parsed.error.status).json({ error: { code: parsed.error.code, message: parsed.error.message } });
      }
      if (parsed.rows.length === 0) {
        return res.status(422).json({ error: { code: 'EMPTY_FILE', message: 'Dosyalardan biri boş.' } });
      }
      const headers = parsed.rows[0];
      const cozum = resolveMapping({}, headers);
      const sonuc = applyMapping(icerik, cozum.fields, {
        /*
         * BELGE TURU BELIRLENEMEZSE HER SATIR REDDEDILIR (`BELGE_TURU_YOK`) ve
         * mutabakat sessizce "0 belge / 0 fark" doner — yani iki dosya kusursuz
         * uyusuyormus gibi gorunur. Olculdu (2026-09-02): kanonik basliklara
         * sahip iki gecerli dosya bu yuzden bos sonuc uretti.
         *
         * Mutabakat girdisi fatura kayitlaridir; tur okunamadiginda satis
         * faturasi varsayilir. Varsayim gizlenmez: asagida reddedilen satir
         * sayisi ve varsayimin kullanilip kullanilmadigi yanitta doner.
         */
        defaultDocumentType: cozum.defaultDocumentType ?? 'sales_invoice',
        aggregateByDocumentNo: cozum.aggregateByDocumentNo,
        allowedPaymentStatuses: cozum.allowedPaymentStatuses,
        /*
         * Mutabakatta birebir ayni satir ATILMAZ; cunku o satir bulgunun ta
         * kendisidir. Ice aktarimda ayni satir bir veri hatasi olabilir ama
         * burada "ayni fatura iki kez kaydedilmis" sorusu soruluyor.
         */
        keepDuplicateRows: true
      });
      hazir.push({
        ad: typeof govde[taraf.etiketAlan] === 'string' ? String(govde[taraf.etiketAlan]) : taraf.etiketAlan,
        belgeler: sonuc.documents,
        profil: cozum.profileKey,
        satir: Math.max(parsed.rows.length - 1, 0),
        reddedilen: sonuc.rowsRejected,
        // Sebepleri de tasi: "okunamadi" demek her red icin dogru degil.
        reddSebepleri: sonuc.issues.reduce<Record<string, number>>((sayac, sorun) => {
          if (sorun.severity === 'error') sayac[sorun.code] = (sayac[sorun.code] ?? 0) + 1;
          return sayac;
        }, {}),
        turVarsayildi: !cozum.defaultDocumentType
      });
    }

    const [sol, sag] = hazir;
    // Hangi dosyanin BIZIM oldugu, "yalniz bir tarafta var" farkinda sorumlunun
    // kim oldugunu belirler. Verilmezse sahip `belirsiz` kalir; uydurulmaz.
    const bizimTaraf = govde.bizimTaraf === 'sol' || govde.bizimTaraf === 'sag' ? govde.bizimTaraf : undefined;
    const sonuc = mutabakatYap(sol.belgeler, sag.belgeler, { solEtiket: sol.ad, sagEtiket: sag.ad, bizimTaraf });

    // Bir taraftan hic belge cikmadiysa "fark yok" demek YANILTICIDIR.
    for (const taraf of hazir) {
      if (taraf.belgeler.length === 0) {
        sonuc.uyarilar.unshift(
          `${taraf.ad}: hiçbir kayıt okunamadı (${taraf.satir} satırın ${taraf.reddedilen} tanesi reddedildi). `
          + 'Karşılaştırma bu dosya için anlamlı değil; kolon başlıklarını kontrol edin.'
        );
      } else if (taraf.reddedilen > 0) {
        /*
         * "Okunamadi" demek YANLIS BILGIDIR. Reddedilen satirlarin cogu gayet
         * okunabiliyor; kural geregi disarida birakiliyor. Olculdu (2026-09-03):
         * yinelenen bir satir "okunamadi" diye raporlaninca kullanici dosyada
         * bozuk satir aramaya cikiyor, oyle bir satir yok. Sebep yazilir.
         */
        const sebepMetni = Object.entries(taraf.reddSebepleri)
          .sort((a, b) => b[1] - a[1])
          .map(([kod, adet]) => `${adet} satır: ${RED_SEBEP_METINLERI[kod] ?? kod}`)
          .join(' · ');
        sonuc.uyarilar.push(
          `${taraf.ad}: ${taraf.reddedilen} satır karşılaştırmaya girmedi`
          + (sebepMetni ? ` — ${sebepMetni}.` : '.')
        );
      }
      if (taraf.turVarsayildi && taraf.belgeler.length > 0) {
        sonuc.uyarilar.push(`${taraf.ad}: belge türü dosyadan okunamadı, satış faturası varsayıldı.`);
      }
    }

    await addAuditLog(
      req.organization!.organization_id,
      'Mutabakat',
      `${sol.ad} (${sol.belgeler.length}) ↔ ${sag.ad} (${sag.belgeler.length}) | eşleşme %${sonuc.ozet.eslesmeOrani}`,
      req.ip,
      req.user!.email
    ).catch((error) => logger.warn('Mutabakat denetim kaydı yazılamadı.', { error }));

    res.json({
      taraflar: hazir.map((t) => ({ ad: t.ad, belge: t.belgeler.length, satir: t.satir, profil: t.profil, reddedilen: t.reddedilen })),
      ozet: sonuc.ozet,
      uyarilar: sonuc.uyarilar,
      // Ekranda once farklar gosterilir; eslesenler sayidan ibarettir.
      farklar: sonuc.satirlar.filter((satir) => satir.kova !== 'eslesti').slice(0, 200)
    });
  } catch (err) {
    next(err);
  }
}

router.post('/preview', previewHandler);
router.post('/mutabakat', requireRoles('admin', 'analyst'), mutabakatHandler);
router.post('/preview-file', multipartAccountingHandler(previewHandler));
router.post('/import', requireRoles('admin', 'analyst'), importHandler);
router.post('/import-file', requireRoles('admin', 'analyst'), multipartAccountingHandler(importHandler));

export default router;
