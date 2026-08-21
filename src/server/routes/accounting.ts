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
import { AuthenticatedRequest, requireRoles } from '../index';
import logger from '../../lib/logger';
import { addAuditLog, getUserDataset, saveUserDataset, StorageQuotaError } from '../../lib/db';
import { summarizeDocuments, toCanonicalCsv, CANONICAL_CSV_HEADERS, DOCUMENT_TYPES, DocumentType } from '../accounting/canonical';
import { applyMapping, autoDetectMapping, FieldMap } from '../accounting/mapping';
import { getProfile, listProfiles, suggestProfiles } from '../accounting/profiles';
import { directionWarnings } from '../accounting/connectorBinding';
import { parseCsv } from '../ml/parser';
import { refreshDatasetIntelligence } from '../intelligence/persist';

const router = Router();

const MAX_INLINE_CONTENT_CHARS = 900_000;
/** Bu uyum oranının üstünde bir şablon, kullanıcı seçmese de uygulanır. */
const AUTO_PROFILE_MIN_SCORE = 0.6;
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

async function resolveInput(req: AuthenticatedRequest): Promise<ResolvedInput | { error: { status: number; code: string; message: string } }> {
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

function resolveMapping(body: Record<string, unknown>, headers: string[]): {
  fields: FieldMap;
  defaultDocumentType?: DocumentType;
  profileKey: string | null;
  mappingSource: 'profile' | 'custom' | 'auto' | 'auto_profile';
} {
  // Öncelik: kullanıcının elle düzelttiği eşleme > seçtiği şablon > otomatik
  // tanıma. Kullanıcı kararı her zaman tahmini ezer.
  const custom = body.mapping;
  if (custom && typeof custom === 'object' && !Array.isArray(custom) && Object.keys(custom).length > 0) {
    return {
      fields: custom as FieldMap,
      defaultDocumentType: parseDocumentType(body.defaultDocumentType),
      profileKey: typeof body.profileKey === 'string' ? body.profileKey : null,
      mappingSource: 'custom'
    };
  }

  if (typeof body.profileKey === 'string' && body.profileKey) {
    const profile = getProfile(body.profileKey);
    if (profile) {
      return {
        fields: profile.fields,
        defaultDocumentType: parseDocumentType(body.defaultDocumentType) ?? profile.defaultDocumentType,
        profileKey: profile.key,
        mappingSource: 'profile'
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
    if (profile) {
      return {
        fields: profile.fields,
        defaultDocumentType: parseDocumentType(body.defaultDocumentType) ?? profile.defaultDocumentType,
        profileKey: profile.key,
        mappingSource: 'auto_profile'
      };
    }
  }

  return {
    fields: autoDetectMapping(headers),
    defaultDocumentType: parseDocumentType(body.defaultDocumentType),
    profileKey: null,
    mappingSource: 'auto'
  };
}

function parseDocumentType(value: unknown): DocumentType | undefined {
  return typeof value === 'string' && (DOCUMENT_TYPES as readonly string[]).includes(value)
    ? value as DocumentType
    : undefined;
}

/** Kullanılabilir şablonlar — arayüz açılışında listelenir. */
router.get('/profiles', (_req: AuthenticatedRequest, res: Response) => {
  res.json({ profiles: listProfiles(), documentTypes: DOCUMENT_TYPES, canonicalHeaders: CANONICAL_CSV_HEADERS });
});

/**
 * Önizleme: hiçbir şey kaydetmez. Eşlemeyi, ilk satırları, sorunları ve özeti
 * döndürür ki kullanıcı aktarmadan önce doğrulasın.
 */
router.post('/preview', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const input = await resolveInput(req);
    if ('error' in input) {
      return res.status(input.error.status).json({ error: { code: input.error.code, message: input.error.message } });
    }

    const rows = parseCsv(input.content);
    if (rows.length === 0) {
      return res.status(422).json({ error: { code: 'EMPTY_FILE', message: 'Dosya okunamadı veya boş.' } });
    }
    const headers = rows[0];
    const { fields, defaultDocumentType, profileKey, mappingSource } = resolveMapping(req.body || {}, headers);
    const explicitType = typeof (req.body || {}).defaultDocumentType === 'string' && (req.body || {}).defaultDocumentType;
    const result = applyMapping(input.content, fields, {
      defaultDocumentType,
      defaultDocumentTypeSource: explicitType ? 'explicit' : 'profile_default'
    });

    res.json({
      source: { name: input.sourceName, headers, rowCount: Math.max(rows.length - 1, 0) },
      suggestedProfiles: suggestProfiles(headers).slice(0, 3),
      mapping: { source: mappingSource, profileKey, fields, defaultDocumentType: defaultDocumentType ?? null },
      resolvedColumns: result.resolvedColumns,
      unmappedColumns: result.unmappedColumns,
      preview: result.documents.slice(0, PREVIEW_ROW_LIMIT),
      summary: summarizeDocuments(result.documents),
      counts: { read: result.rowsRead, imported: result.rowsImported, rejected: result.rowsRejected },
      documentTypeSource: result.documentTypeSource,
      // Kullanıcı, tutarların ciroya mı maliyete mi yazılacağını belirleyen
      // kararın nereden geldiğini görmeli: veriden mi, kendi seçiminden mi,
      // yoksa şablonun varsayımından mı.
      documentTypeWarning: result.documentTypeSource === 'profile_default'
        ? `Dosyada belge türü kolonu yok; "${DOCUMENT_TYPE_LABEL_TR[defaultDocumentType ?? 'sales_invoice']}" şablon varsayılanı kullanıldı. Bu dosya alış/gider listesiyse yukarıdan türü değiştirin.`
        : null,
      directionWarnings: directionWarnings(result.resolvedColumns.counterparty, result.documents[0]?.documentType),
      issues: result.issues.slice(0, PREVIEW_ISSUE_LIMIT),
      issueCount: result.issues.length
    });
  } catch (err) {
    next(err);
  }
});

/**
 * İçe aktarma: eşlemeyi uygular, kanonik CSV'yi veri seti olarak kaydeder.
 * Hiçbir belge aktarılamadıysa veri seti oluşturulmaz — boş bir veri setinin
 * analiz ekranlarında görünmesi, entegrasyonun çalıştığı izlenimi verirdi.
 */
router.post('/import', requireRoles('admin', 'analyst'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;

    const input = await resolveInput(req);
    if ('error' in input) {
      return res.status(input.error.status).json({ error: { code: input.error.code, message: input.error.message } });
    }

    const rows = parseCsv(input.content);
    if (rows.length === 0) {
      return res.status(422).json({ error: { code: 'EMPTY_FILE', message: 'Dosya okunamadı veya boş.' } });
    }
    const headers = rows[0];
    const { fields, defaultDocumentType, profileKey, mappingSource } = resolveMapping(req.body || {}, headers);
    const explicitType = typeof (req.body || {}).defaultDocumentType === 'string' && (req.body || {}).defaultDocumentType;
    const result = applyMapping(input.content, fields, {
      defaultDocumentType,
      defaultDocumentTypeSource: explicitType ? 'explicit' : 'profile_default'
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
    const summary = summarizeDocuments(result.documents);
    const baseName = (input.sourceName || 'muhasebe').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60);
    const filename = `${baseName || 'muhasebe'}_kanonik.csv`;

    let datasetId: number;
    try {
      datasetId = await saveUserDataset(
        organizationId,
        filename,
        csv,
        '',
        result.documents.length,
        CANONICAL_CSV_HEADERS.length,
        email,
        // Aynı kaynağın tekrar aktarımı yeni bir veri seti yığmak yerine
        // öncekini tazeler; muhasebe verisi düzenli olarak yeniden çekilir.
        { sourceType: 'file', sourceRef: `accounting:${profileKey ?? 'auto'}:${baseName}`, replaceExistingSource: true }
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
      dataset: { id: datasetId, filename, rowCount: result.documents.length, columnCount: CANONICAL_CSV_HEADERS.length },
      mapping: { source: mappingSource, profileKey },
      counts: { read: result.rowsRead, imported: result.rowsImported, rejected: result.rowsRejected },
      documentTypeSource: result.documentTypeSource,
      directionWarnings: directionWarnings(result.resolvedColumns.counterparty, result.documents[0]?.documentType),
      summary,
      issues: result.issues.slice(0, PREVIEW_ISSUE_LIMIT),
      issueCount: result.issues.length
    });
  } catch (err) {
    next(err);
  }
});

export default router;
