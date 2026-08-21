import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import { AuthenticatedRequest, requireRoles } from '../index';
import {
  addAuditLog,
  deleteActiveDataset,
  deleteDataset,
  listUserDatasets,
  saveUserDataset,
  setDatasetAnalysisScope,
  setActiveDataset,
  StorageQuotaError
} from '../../lib/db';
import { consumeUsage, PlanQuotaError, recordAiProviderUsage, refundUsage } from '../../lib/saasDb';
import { recordAiMetrics, recordSemanticCorrection, recordSemanticLlmFallback } from '../../lib/metrics';
import { consumeAiRateLimit } from '../ai/quota';
import { AiProviderError, getAiConfiguration } from '../ai/provider';
import { suggestDatasetType, TypeSuggestionError } from '../intelligence/aiClassifier';
import { resolveSemanticMappingWithAi, SemanticResolutionError } from '../intelligence/aiSemanticResolver';
import { analysisScopeError, getAnalysisScopeState, getCombinedUserDataset } from '../datasets/combined';
import { parseCsv } from '../ml/parser';
import { buildDatasetSummary } from '../ml/pipeline';
import logger from '../../lib/logger';
import { csvCell, excelBufferToCsv, jsonToCsv, legacyExcelBufferToCsv } from '../datasets/normalize';
import { ublXmlToCanonicalCsv } from '../accounting/ubl';
import { refreshDatasetIntelligence } from '../intelligence/persist';
import { invalidateOrganizationCaches } from '../cache/analysisCache';
import {
  getDatasetIntelligence,
  updateDatasetSemanticMapping,
  updateDatasetIntelligenceOverride
} from '../../lib/datasetIntelligenceDb';
import { confirmSemanticMapping, listSemanticMappingFeedback } from '../../lib/semanticMappingFeedbackDb';
import { readFile, unlink } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const router = Router();
const uploadDirectory = process.env.DATASET_UPLOAD_TMP_DIR || path.resolve(process.cwd(), 'data', 'dataset-uploads');
mkdirSync(uploadDirectory, { recursive: true, mode: 0o750 });

function boundedInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(process.env[name] || fallback);
  return Number.isInteger(parsed) ? Math.max(minimum, Math.min(parsed, maximum)) : fallback;
}

const maxUploadBytes = boundedInteger('MAX_UPLOAD_BYTES', 25 * 1024 * 1024, 1024, 100 * 1024 * 1024);
const maxDatasetRows = boundedInteger('MAX_DATASET_ROWS', 250_000, 1, 250_000);
const maxDatasetColumns = boundedInteger('MAX_DATASET_COLUMNS', 500, 1, 500);
const allowedMimeTypes = new Set([
  'text/csv', 'text/plain', 'application/csv', 'text/tab-separated-values',
  'application/json', 'text/json',
  'application/xml', 'text/xml',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream'
]);

const upload = multer({
  dest: uploadDirectory,
  limits: { files: 1, fileSize: maxUploadBytes, fields: 10, parts: 12 },
  fileFilter: (_req, file, cb) => {
    const lowerName = file.originalname.toLowerCase();
    const allowedExtension = ['.csv', '.tsv', '.txt', '.json', '.xlsx', '.xls', '.xml'].some((extension) => lowerName.endsWith(extension));
    allowedExtension && allowedMimeTypes.has(file.mimetype.toLowerCase())
      ? cb(null, true)
      : cb(new Error('Güvenli aktarım için geçerli MIME türüne sahip CSV, TSV, TXT, JSON, XLS, XLSX veya UBL XML dosyası yükleyin.'));
  }
});

const uploadMiddleware = upload.single('file');

async function parseUploadedFile(file: Express.Multer.File, invoiceDirection?: string): Promise<{
  content: string;
  rowCount: number;
  columnCount: number;
  sourceType: 'file' | 'json';
  warning: string;
}> {
  const lowerName = file.originalname.toLowerCase();
  if (lowerName.endsWith('.json')) {
    const rawContent = (await readFile(file.path, 'utf-8')).replace(/^\uFEFF/, '');
    if (rawContent.includes('\0') || rawContent.includes('\uFFFD') || !/^[\s]*[\[{]/.test(rawContent)) {
      throw new Error('Dosya uzantısı JSON olsa da içerik geçerli metin JSON biçiminde değil.');
    }
    const normalized = jsonToCsv(rawContent);
    return { content: normalized.csv, rowCount: normalized.rowCount, columnCount: normalized.columnCount, sourceType: 'json', warning: normalized.warnings.join(' ') };
  }
  if (lowerName.endsWith('.xlsx')) {
    const buffer = await readFile(file.path);
    const normalized = await excelBufferToCsv(buffer, { maxRows: maxDatasetRows, maxColumns: maxDatasetColumns });
    return { content: normalized.csv, rowCount: normalized.rowCount, columnCount: normalized.columnCount, sourceType: 'file', warning: normalized.warnings.join(' ') };
  }
  if (lowerName.endsWith('.xls')) {
    const buffer = await readFile(file.path);
    const normalized = legacyExcelBufferToCsv(buffer, { maxRows: maxDatasetRows, maxColumns: maxDatasetColumns });
    return { content: normalized.csv, rowCount: normalized.rowCount, columnCount: normalized.columnCount, sourceType: 'file', warning: normalized.warnings.join(' ') };
  }
  if (lowerName.endsWith('.xml')) {
    const rawContent = (await readFile(file.path, 'utf-8')).replace(/^\uFEFF/, '');
    const normalized = ublXmlToCanonicalCsv(rawContent, invoiceDirection as 'sales_invoice' | 'purchase_invoice');
    return { content: normalized.csv, rowCount: normalized.rowCount, columnCount: normalized.columnCount, sourceType: 'file', warning: normalized.warnings.join(' ') };
  }
  const rawContent = (await readFile(file.path, 'utf-8')).replace(/^\uFEFF/, '');
  if (rawContent.includes('\0') || rawContent.includes('\uFFFD')) throw new Error('CSV dosyası geçerli UTF-8 metin içermiyor.');
  const metadata = metadataFromContent(rawContent);
  return { ...metadata, sourceType: 'file', warning: '' };
}

function metadataFromContent(content: string) {
  const rows = parseCsv(content);
  if (rows.length - 1 > maxDatasetRows) {
    throw new Error(
      `Dosya en fazla ${maxDatasetRows.toLocaleString('tr-TR')} veri satırı içerebilir; hiçbir satır içe aktarılmadı. ` +
      'Daha büyük veriyi parçalar hâlinde yükleyin veya Veritabanı/REST bağlantısını kullanın.'
    );
  }
  const columnCount = rows[0]?.length ?? 0;
  if (columnCount > maxDatasetColumns || rows.some((row) => row.length > maxDatasetColumns)) {
    throw new Error(`CSV dosyası en fazla ${maxDatasetColumns} kolon içerebilir.`);
  }
  return {
    content: rows.map((row) => row.map((value) => csvCell(value)).join(',')).join('\n'),
    rowCount: Math.max(0, rows.length - 1),
    columnCount
  };
}

function uploadHandler(req: AuthenticatedRequest, res: Response, _next: NextFunction) {
  uploadMiddleware(req, res, async (err) => {
    if (err) {
      const tooLarge = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        error: {
          code: tooLarge ? 'UPLOAD_TOO_LARGE' : 'BAD_REQUEST',
          message: tooLarge ? `Dosya en fazla ${Math.floor(maxUploadBytes / 1024 / 1024)} MiB olabilir.` : err.message
        }
      });
    }
    if (!req.file) return res.status(400).json({ error: { code: 'MISSING_FILE', message: 'Lütfen bir dosya seçin.' } });

    const email = req.user!.email;
    const organizationId = req.organization!.organization_id;

    try {
      const parsedFile = await parseUploadedFile(req.file, typeof req.body?.invoiceDirection === 'string' ? req.body.invoiceDirection : undefined);
      const { content, rowCount, columnCount, sourceType, warning } = parsedFile;
      if (rowCount < 1 || columnCount < 1) {
        return res.status(400).json({ error: { code: 'EMPTY_DATASET', message: 'Veri seti başlık ve en az bir veri satırı içermelidir.' } });
      }
      const safeFilename = req.file.originalname.replace(/[\r\n\0]/g, '').slice(0, 200);
      const id = await saveUserDataset(
        organizationId,
        safeFilename,
        content,
        warning,
        rowCount,
        columnCount,
        email,
        { sourceType }
      );

      await refreshDatasetIntelligence(organizationId, id, safeFilename, content);

      logger.info('Dataset yüklendi.', { id, rowCount, columnCount });
      res.json({
        id,
        filename: safeFilename,
        rowCount,
        columnCount,
        sourceType,
        warning,
        is_active: 1
      });
    } catch (e: any) {
      if (e instanceof StorageQuotaError) {
        return res.status(413).json({ error: { code: e.code, message: e.message } });
      }
      logger.error(`Dosya işleme hatası: ${e.message}`);
      res.status(400).json({ error: { code: 'PARSE_ERROR', message: e.message || 'Dosya okunamadı.' } });
    } finally {
      await unlink(req.file.path).catch((cleanupError) => logger.warn('Geçici veri dosyası silinemedi.', { cleanupError }));
    }
  });
}

async function listHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    res.json(await listUserDatasets(req.organization!.organization_id));
  } catch (err) {
    next(err);
  }
}

async function summaryHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const dataset = await getCombinedUserDataset(req.organization!.organization_id);
    if (!dataset) {
      return res.status(404).json({ error: await analysisScopeError(req.organization!.organization_id) });
    }

    res.json({
      datasetIds: dataset.datasetIds,
      datasetCount: dataset.dataset_count,
      selectedDatasetCount: dataset.selected_dataset_count,
      excludedFilenames: dataset.excluded_filenames,
      datasetFilename: dataset.filename,
      summary: buildDatasetSummary(dataset.file_content, dataset.filename)
    });
  } catch (err) {
    next(err);
  }
}

async function analysisGroupHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const organizationId = req.organization!.organization_id;
    const dataset = await getCombinedUserDataset(organizationId);
    if (!dataset) {
      const state = await getAnalysisScopeState(organizationId);
      return res.json({
        datasetIds: [],
        anchorDatasetId: null,
        datasetCount: 0,
        selectedDatasetCount: 0,
        excludedFilenames: [],
        filename: null,
        rowCount: 0,
        columnCount: 0,
        scopeReason: state.reason,
        scopeMessage: state.message
      });
    }
    res.json({
      datasetIds: dataset.datasetIds,
      // Ekrandaki "Ana dosya" rozeti bu kimliğe bakmalı. `is_active` bayrağı
      // tek başına yeterli değil: analiz grubunun çapası, kapsam dışı bırakılan
      // dosyalar yüzünden başka bir dosya olabilir.
      anchorDatasetId: dataset.anchorDatasetId,
      datasetCount: dataset.dataset_count,
      selectedDatasetCount: dataset.selected_dataset_count,
      excludedFilenames: dataset.excluded_filenames,
      filename: dataset.filename,
      rowCount: dataset.row_count,
      columnCount: dataset.column_count,
      scopeReason: 'READY',
      scopeMessage: null
    });
  } catch (err) {
    next(err);
  }
}

async function activateHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Geçersiz dataset id.' } });
    }

    const changed = await setActiveDataset(req.organization!.organization_id, id);
    if (!changed) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadı.' } });

    res.json({ id, is_active: 1, message: 'Aktif dataset güncellendi.' });
  } catch (err) {
    next(err);
  }
}

async function deleteByIdHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Geçersiz dataset id.' } });
    }

    const deleted = await deleteDataset(req.organization!.organization_id, id);
    if (!deleted) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadı.' } });

    // Silinen dosyadan üretilmiş hesaplar bellekte kalmasın. Anahtar içerik
    // özetinden türediği için yanlış sonuç riski yoktu; ama "sildim" diyen
    // kullanıcının verisinin süreç belleğinde yarım saat daha durması doğru
    // değil.
    invalidateOrganizationCaches(req.organization!.organization_id);
    logger.info('Dataset silindi.', { id });
    res.json({ message: 'Dataset silindi.' });
  } catch (err) {
    next(err);
  }
}

async function deleteActiveHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const deleted = await deleteActiveDataset(req.organization!.organization_id);
    if (!deleted) return res.status(404).json({ error: { code: 'NO_DATASET', message: 'Silinecek aktif dataset yok.' } });
    invalidateOrganizationCaches(req.organization!.organization_id);
    res.json({ message: 'Aktif dataset silindi.' });
  } catch (err) {
    next(err);
  }
}

async function analysisScopeHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0 || typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Veri seti ve kapsam seçimi geçersiz.' } });
    }
    const changed = await setDatasetAnalysisScope(req.organization!.organization_id, id, req.body.enabled);
    if (!changed) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadı.' } });
    res.json({ id, include_in_analysis: req.body.enabled ? 1 : 0 });
  } catch (err) {
    next(err);
  }
}

async function getIntelligenceHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    const intelligence = await getDatasetIntelligence(req.organization!.organization_id, id);
    if (!intelligence) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Veri seti zekâ kaydı bulunamadı.' } });
    }
    res.json(intelligence);
  } catch (err) {
    next(err);
  }
}

/**
 * Yapay zekâ ile tür önerisi.
 *
 * Yalnızca kural motoru bir tür bulamadığında (generic_tabular) ve kullanıcı
 * açıkça istediğinde çalışır. Öneriyi **kaydetmez**: kullanıcı beğenirse
 * mevcut "türü değiştir" akışıyla uygular. Böylece olasılıksal bir tahmin,
 * deterministik sınıflandırmanın yerine sessizce geçmez.
 */
async function suggestIntelligenceTypeHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const id = String(req.params.id);

    const intelligence = await getDatasetIntelligence(organizationId, id);
    if (!intelligence) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Veri seti zekâ kaydı bulunamadı.' } });
    }
    if (intelligence.classification.primaryType !== 'generic_tabular') {
      return res.status(409).json({
        error: {
          code: 'ALREADY_CLASSIFIED',
          message: 'Bu veri seti kural motoru tarafından zaten tanındı; yapay zekâ önerisine gerek yok.'
        }
      });
    }

    const aiConfig = getAiConfiguration();
    if (!aiConfig.configured) {
      return res.status(503).json({ error: { code: 'AI_NOT_CONFIGURED', message: 'AI özelliği için servis anahtarı yapılandırılmadı.' } });
    }
    if (process.env.ALLOW_EXTERNAL_AI_DATA !== 'true') {
      return res.status(403).json({ error: { code: 'AI_DATA_SHARING_DISABLED', message: 'Harici AI servisine veri gönderimi yönetici tarafından kapalıdır.' } });
    }

    const rate = consumeAiRateLimit(`${organizationId}:${email}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'AI_RATE_LIMITED', message: 'Saatlik AI kullanım kotanıza ulaştınız.' } });
    }
    await consumeUsage(organizationId, 'ai_requests', 1, email);

    let suggestion;
    try {
      suggestion = await suggestDatasetType(intelligence.profile);
    } catch (error) {
      await refundUsage(organizationId, 'ai_requests', 1, email)
        .catch((refundError) => logger.warn('Başarısız tür önerisi kotası iade edilemedi.', { error: refundError }));
      if (error instanceof TypeSuggestionError) {
        return res.status(502).json({ error: { code: error.code, message: error.message } });
      }
      throw error;
    }

    recordAiMetrics(suggestion.provider, suggestion.usage);
    await recordAiProviderUsage({
      organizationId,
      email,
      requestKind: 'analysis_interpretation',
      provider: suggestion.provider,
      model: suggestion.model,
      ...suggestion.usage,
      requestId: String(req.headers['x-request-id'] || '') || undefined
    }).catch((error) => logger.error('Tür önerisi kullanım kaydı yazılamadı.', { error }));

    await addAuditLog(
      organizationId,
      'Dataset Type Suggested',
      `Yapay zekâ tür önerisi: ${id} -> ${suggestion.type} (${suggestion.confidence})`,
      req.ip,
      email
    ).catch((error) => logger.warn('Tür önerisi denetim kaydı yazılamadı.', { error }));

    res.json({
      datasetId: id,
      suggestion: {
        type: suggestion.type,
        reason: suggestion.reason,
        confidence: suggestion.confidence,
        source: 'ai_suggested'
      },
      applied: false,
      applyWith: `PATCH /api/dataset/${id}/intelligence`
    });
  } catch (err) {
    if (err instanceof PlanQuotaError) {
      return res.status(429).json({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof AiProviderError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    next(err);
  }
}

/**
 * Deterministik kolon eşleştiricinin çözemediği dar çatışmaları LLM'e sorar.
 * Model yalnızca sunulan adaylardan seçebilir; sonuç sunucuda tekrar doğrulanır
 * ve yüksek güvenli deterministik eşleşmeler hiçbir zaman değiştirilemez.
 */
async function resolveSemanticMappingHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const id = String(req.params.id);
    const intelligence = await getDatasetIntelligence(organizationId, id);
    if (!intelligence) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Veri seti zekâ kaydı bulunamadı.' } });
    }
    if (!intelligence.semanticMapping.requiresExpertReview) {
      return res.status(409).json({
        error: { code: 'SEMANTICS_ALREADY_RESOLVED', message: 'Kolon anlamlarında ikinci uzman gerektiren bir belirsizlik yok.' }
      });
    }
    if (intelligence.semanticMapping.resolvedAt) {
      return res.status(409).json({
        error: { code: 'SEMANTIC_EXPERT_ALREADY_CONSULTED', message: 'İkinci uzman bu eşlemeyi daha önce inceledi; çözülemeyen alanlar güvenli biçimde boş bırakıldı.' }
      });
    }

    const aiConfig = getAiConfiguration();
    if (!aiConfig.configured) {
      return res.status(503).json({ error: { code: 'AI_NOT_CONFIGURED', message: 'AI özelliği için servis anahtarı yapılandırılmadı.' } });
    }
    if (process.env.ALLOW_EXTERNAL_AI_DATA !== 'true') {
      return res.status(403).json({ error: { code: 'AI_DATA_SHARING_DISABLED', message: 'Harici AI servisine maskelenmiş veri gönderimi yönetici tarafından kapalıdır.' } });
    }

    const rate = consumeAiRateLimit(`${organizationId}:${email}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'AI_RATE_LIMITED', message: 'Saatlik AI kullanım kotanıza ulaştınız.' } });
    }
    await consumeUsage(organizationId, 'ai_requests', 1, email);

    let resolved;
    const semanticLlmStarted = performance.now();
    try {
      resolved = await resolveSemanticMappingWithAi(intelligence.profile, intelligence.semanticMapping);
    } catch (error) {
      await refundUsage(organizationId, 'ai_requests', 1, email)
        .catch((refundError) => logger.warn('Başarısız semantik çözüm kotası iade edilemedi.', { error: refundError }));
      if (error instanceof SemanticResolutionError) {
        return res.status(502).json({ error: { code: error.code, message: error.message } });
      }
      throw error;
    }

    await updateDatasetSemanticMapping(organizationId, id, resolved.mapping);
    recordSemanticLlmFallback(performance.now() - semanticLlmStarted);
    recordAiMetrics(resolved.provider, resolved.usage);
    await recordAiProviderUsage({
      organizationId,
      email,
      requestKind: 'analysis_interpretation',
      provider: resolved.provider,
      model: resolved.model,
      ...resolved.usage,
      requestId: String(req.headers['x-request-id'] || '') || undefined
    }).catch((error) => logger.error('Semantik çözüm kullanım kaydı yazılamadı.', { error }));
    await addAuditLog(
      organizationId,
      'Dataset Semantics Resolved',
      `İkinci uzman ${resolved.decisions.filter((decision) => decision.column).length} kolon belirsizliğini çözdü: ${id}`,
      req.ip,
      email
    ).catch((error) => logger.warn('Semantik çözüm denetim kaydı yazılamadı.', { error }));

    res.json({
      datasetId: id,
      mapping: resolved.mapping,
      decisions: resolved.decisions,
      expert: { provider: resolved.provider, model: resolved.model },
      applied: true
    });
  } catch (err) {
    if (err instanceof PlanQuotaError) {
      return res.status(429).json({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof AiProviderError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    next(err);
  }
}

async function updateIntelligenceOverrideHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    const { datasetType } = req.body || {};
    if (!datasetType || typeof datasetType !== 'string') {
      return res.status(400).json({ error: { code: 'INVALID_TYPE', message: 'Geçerli bir datasetType seçilmelidir.' } });
    }
    const updated = await updateDatasetIntelligenceOverride(
      req.organization!.organization_id,
      id,
      datasetType as any,
      req.user!.email
    );
    if (!updated) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset intelligence kaydı bulunamadı.' } });
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
}

async function confirmSemanticMappingHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = String(req.params.id);
    const sourceColumn = typeof req.body?.sourceColumn === 'string' ? req.body.sourceColumn.trim() : '';
    const semanticType = req.body?.semanticType === null
      ? null
      : typeof req.body?.semanticType === 'string' ? req.body.semanticType.trim().toUpperCase() : undefined;
    if (!sourceColumn || semanticType === undefined) {
      return res.status(400).json({ error: { code: 'INVALID_MAPPING_CONFIRMATION', message: 'sourceColumn ve semanticType (veya null) gereklidir.' } });
    }
    const organizationId = req.organization!.organization_id;
    const mapping = await confirmSemanticMapping(organizationId, id, req.user!.email, {
      sourceColumn,
      semanticType,
      reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      globalTrainingConsent: req.body?.globalTrainingConsent === true
    });
    if (!mapping) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Veri seti zekâ kaydı bulunamadı.' } });
    await addAuditLog(
      organizationId,
      'SEMANTIC_MAPPING_OVERRIDDEN',
      `${id}:${sourceColumn} -> ${semanticType ?? 'UNKNOWN'}`,
      req.ip,
      req.user!.email
    );
    recordSemanticCorrection();
    invalidateOrganizationCaches(organizationId);
    const intelligence = await getDatasetIntelligence(organizationId, id);
    res.json({ datasetId: id, mapping: intelligence?.semanticMapping ?? mapping, capabilities: intelligence?.capabilities ?? [], resultsConfig: intelligence?.resultsConfig ?? null });
  } catch (error) {
    if (error instanceof Error && error.message === 'SOURCE_COLUMN_NOT_FOUND') {
      return res.status(400).json({ error: { code: error.message, message: 'Kaynak kolon veri setinde bulunamadı.' } });
    }
    if (error instanceof Error && error.message === 'SEMANTIC_TYPE_NOT_ALLOWED') {
      return res.status(400).json({ error: { code: error.message, message: 'Seçilen semantik alan bu veri seti türünde kullanılamaz.' } });
    }
    next(error);
  }
}

async function listSemanticFeedbackHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    res.json(await listSemanticMappingFeedback(req.organization!.organization_id, String(req.params.id)));
  } catch (error) {
    next(error);
  }
}

router.post('/upload', requireRoles('admin', 'analyst'), uploadHandler);
router.post('/dataset/upload', requireRoles('admin', 'analyst'), uploadHandler);
router.post('/datasets/upload', requireRoles('admin', 'analyst'), uploadHandler);

router.get('/dataset/list', listHandler);
router.get('/datasets', listHandler);

router.get('/dataset/summary', summaryHandler);
router.get('/dataset/analysis-group', analysisGroupHandler);
router.get('/datasets/analysis-group', analysisGroupHandler);

router.get('/dataset/:id/intelligence', getIntelligenceHandler);
router.get('/datasets/:id/intelligence', getIntelligenceHandler);
router.post('/dataset/:id/intelligence/suggest-type', requireRoles('admin', 'analyst'), suggestIntelligenceTypeHandler);
router.post('/datasets/:id/intelligence/suggest-type', requireRoles('admin', 'analyst'), suggestIntelligenceTypeHandler);
router.post('/dataset/:id/intelligence/resolve-semantics', requireRoles('admin', 'analyst'), resolveSemanticMappingHandler);
router.post('/datasets/:id/intelligence/resolve-semantics', requireRoles('admin', 'analyst'), resolveSemanticMappingHandler);
router.post('/dataset/:id/intelligence/confirm-mapping', requireRoles('admin', 'analyst'), confirmSemanticMappingHandler);
router.post('/datasets/:id/intelligence/confirm-mapping', requireRoles('admin', 'analyst'), confirmSemanticMappingHandler);
router.get('/dataset/:id/intelligence/mapping-feedback', listSemanticFeedbackHandler);
router.get('/datasets/:id/intelligence/mapping-feedback', listSemanticFeedbackHandler);
router.patch('/dataset/:id/intelligence', requireRoles('admin', 'analyst'), updateIntelligenceOverrideHandler);
router.patch('/datasets/:id/intelligence', requireRoles('admin', 'analyst'), updateIntelligenceOverrideHandler);

router.patch('/dataset/:id/analysis-scope', requireRoles('admin', 'analyst'), analysisScopeHandler);
router.patch('/datasets/:id/analysis-scope', requireRoles('admin', 'analyst'), analysisScopeHandler);

router.delete('/dataset', requireRoles('admin', 'analyst'), deleteActiveHandler);

router.post('/dataset/:id/active', requireRoles('admin', 'analyst'), activateHandler);
router.put('/dataset/:id/active', requireRoles('admin', 'analyst'), activateHandler);
router.post('/datasets/:id/active', requireRoles('admin', 'analyst'), activateHandler);
router.put('/datasets/:id/active', requireRoles('admin', 'analyst'), activateHandler);

router.delete('/dataset/:id', requireRoles('admin', 'analyst'), deleteByIdHandler);
router.delete('/datasets/:id', requireRoles('admin', 'analyst'), deleteByIdHandler);

export { router as datasetRouter };
