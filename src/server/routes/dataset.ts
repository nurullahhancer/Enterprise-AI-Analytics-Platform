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
  setDatasetRowExclusions,
  getUserDatasetRaw,
  getUserActiveDataset,
  setActiveDataset,
  StorageQuotaError
} from '../../lib/db';
import { consumeUsage, PlanQuotaError, recordAiProviderUsage, refundUsage } from '../../lib/saasDb';
import { recordAiMetrics, recordOperation, recordSemanticCorrection, recordSemanticLlmFallback } from '../../lib/metrics';
import { consumeAiRateLimit } from '../ai/quota';
import { AiProviderError, getAiConfiguration } from '../ai/provider';
import { suggestDatasetType, TypeSuggestionError } from '../intelligence/aiClassifier';
import { resolveSemanticMappingWithAi, SemanticResolutionError } from '../intelligence/aiSemanticResolver';
import { analysisScopeError, getAnalysisScopeState, getCombinedUserDataset, minimumSchemaOverlap } from '../datasets/combined';
import { buildDatasetSummary, buildMlForecast } from '../ml/pipeline';
import logger from '../../lib/logger';
import { refreshDatasetIntelligence } from '../intelligence/persist';
import { invalidateOrganizationCaches } from '../cache/analysisCache';
import { applyRowExclusions, buildExclusion, findPeriodRows, parseStoredExclusions, type RowExclusion } from '../datasets/rowExclusions';
import { auditDataset } from '../datasets/dataAudit';
import {
  getDatasetIntelligence,
  updateDatasetSemanticMapping,
  updateDatasetIntelligenceOverride
} from '../../lib/datasetIntelligenceDb';
import { confirmSemanticMapping, listSemanticMappingFeedback } from '../../lib/semanticMappingFeedbackDb';
import { unlink } from 'node:fs/promises';
import { maxUploadBytes, parseUploadedFile, uploadMiddleware } from '../datasets/uploadParser';
import { recordTenantCost } from '../../lib/tenantCostDb';

const router = Router();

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
    const uploadStarted = performance.now();

    try {
      const parsedFile = await parseUploadedFile(req.file, typeof req.body?.invoiceDirection === 'string' ? req.body.invoiceDirection : undefined);
      const parsedAt = performance.now();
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
      const persistedAt = performance.now();

      await refreshDatasetIntelligence(organizationId, id, safeFilename, content);
      const intelligenceAt = performance.now();
      await recordTenantCost(organizationId, { type: 'processing', quantity: rowCount, unit: 'rows',
        durationMs: intelligenceAt - uploadStarted, traceId: String(res.locals.requestId),
        metadata: { operation: 'upload_ingestion', rowCount, columnCount, sourceType } });
      recordOperation('ingestion', intelligenceAt - uploadStarted, true);

      logger.info('Dataset yüklendi.', {
        id,
        rowCount,
        columnCount,
        timingsMs: {
          parse: Math.round((parsedAt - uploadStarted) * 100) / 100,
          persist: Math.round((persistedAt - parsedAt) * 100) / 100,
          intelligence: Math.round((intelligenceAt - persistedAt) * 100) / 100,
          total: Math.round((intelligenceAt - uploadStarted) * 100) / 100
        }
      });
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
      recordOperation('ingestion', performance.now() - uploadStarted, false);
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
      sourceColumnCount: dataset.source_column_count,
      scopeReason: 'READY',
      /*
       * DISARIDA KALAN DOSYANIN SEBEBI SOYLENIR.
       *
       * `excluded_filenames` zaten hesaplaniyordu ama mesaj her zaman null'di.
       * Olculdu (2026-09-02, gercek iki dosyayla): kullanici iki dosyayi da
       * "analize dahil" isaretledigi halde ekranda "Birlikte Incelenen 1 /
       * 2 secili dosya icinden" yaziyor, 18 satirlik dosya toplamlara
       * girmiyor ve NEDEN oldugu hicbir yerde yazmiyordu.
       *
       * Urunun iddiasi "hesaplayamadigi her metrigi nedeniyle birlikte soyler"
       * oldugu icin bu bosluk dogrudan o iddiaya dokunuyordu.
       */
      scopeMessage: dataset.excluded_filenames.length > 0
        ? `${dataset.excluded_filenames.join(', ')} ayrı inceleniyor: başlıkları ana dosyayla `
          + `yeterince eşleşmiyor (birlikte incelemek için en az %${Math.round(minimumSchemaOverlap() * 100)} ortak başlık gerekiyor). `
          + `Bu dosyayı esas almak isterseniz kartındaki "Ana Dosya Yap" düğmesini kullanın.`
        : null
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

/**
 * Uc noktalar hem `/:id` ile hem de KIMLIKSIZ calisir.
 *
 * Analiz ekrani (`/api/ml/analyze`) aktif veri seti uzerinden calisiyor ve
 * ekranda bir veri seti kimligi tutmuyor. Haric tutma akisi ayni ekrandan
 * kullanilacagi icin ayni sozlesmeyi izler: kimlik verilmezse aktif veri seti.
 */
async function resolveDatasetId(req: AuthenticatedRequest): Promise<number | null> {
  if (req.params.id !== undefined) {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  }
  const active = await getUserActiveDataset(req.organization!.organization_id);
  return active ? active.id : null;
}

/**
 * VERI DENETIMI — dosyadaki somut, dogrulanabilir sorunlari listeler.
 *
 * HAM icerik uzerinde calisir (`getUserDatasetRaw`), cunku dondurulen satir
 * siralari haric tutma akisinin kullandigi siralarla AYNI olmali. Zaten haric
 * tutulmus satirlar `excluded` isaretiyle donuyor; kullanici neyi ele aldigini
 * gorur, ayni bulgu ikinci kez onune cikmaz.
 */
async function auditHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = await resolveDatasetId(req);
    if (id === null) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Veri seti kimligi gecersiz.' } });
    }
    const dataset = await getUserDatasetRaw(req.organization!.organization_id, id);
    if (!dataset) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadi.' } });

    // Kolon secimleri urunun kendi kararidir; denetci onlari tekrar tahmin etmez.
    let dateColumn: string | null = null;
    let targetColumn: string | null = null;
    try {
      const forecast = buildMlForecast(dataset.file_content, dataset.filename);
      dateColumn = forecast.readiness.dateColumn;
      targetColumn = forecast.targetColumn;
    } catch {
      // Tahmin kurulamasa da kolon bagimsiz kontroller kosmali.
    }

    const audit = auditDataset(dataset.file_content, dataset.filename, { dateColumn, targetColumn });
    const haricSiralar = new Set(parseStoredExclusions(dataset.excluded_rows_json).map((x) => x.index));
    res.json({
      id,
      ...audit,
      date_column: dateColumn,
      target_column: targetColumn,
      findings: audit.findings.map((finding) => ({
        ...finding,
        affectedRows: finding.affectedRowIndexes.map((index) => ({ index, excluded: haricSiralar.has(index) }))
      }))
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Bir gunu OLUSTURAN satirlari dondurur — anomali kartindan haric tutmaya kopru.
 *
 * Anomali tespiti gun duzeyinde calisir; haric tutma satir duzeyinde. Kullanici
 * "bu gun sira disi" uyarisini gorup "hangi kayit?" diye sorabilmeli. Satir
 * siralari ORIJINAL dosyaya gore verilir, cunku haric tutma onu kullanir.
 */
async function periodRowsHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = await resolveDatasetId(req);
    const period = typeof req.query.date === 'string' ? req.query.date : '';
    if (id === null || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(period)) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Veri seti veya tarih gecersiz.' } });
    }
    const dataset = await getUserDatasetRaw(req.organization!.organization_id, id);
    if (!dataset) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadi.' } });

    // Kolon secimleri urunun kendi kararidir; burada tekrar tahmin edilmez.
    const forecast = buildMlForecast(dataset.file_content, dataset.filename);
    const dateColumn = forecast.readiness.dateColumn;
    const targetColumn = forecast.targetColumn;
    if (!dateColumn || !targetColumn) {
      return res.status(422).json({
        error: { code: 'NO_TIME_AXIS', message: 'Bu veri setinde tarih veya hedef kolon belirlenemedi.' }
      });
    }
    const breakdown = findPeriodRows(dataset.file_content, dateColumn, targetColumn, period, 10);
    if (!breakdown) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Bu tarihte kayit bulunamadi.' } });

    const haricSiralar = new Set(parseStoredExclusions(dataset.excluded_rows_json).map((x) => x.index));
    res.json({
      id,
      date_column: dateColumn,
      target_column: targetColumn,
      ...breakdown,
      rows: breakdown.rows.map((row) => ({ ...row, excluded: haricSiralar.has(row.index) }))
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Kullanicinin haric tuttugu satirlari okur/gunceller.
 *
 * Satir sirasi HER ZAMAN orijinal dosyaya gore verilir; bu yuzden burada
 * `getUserDatasetRaw` kullanilir. Analiz yollari filtreli surumu okur.
 *
 * Yanit, haric tutmanin toplamlari NE KADAR degistirdigini de doner. Kullanici
 * bir kaydi cikardiginda cironun neden degistigini gormeli; sayinin sessizce
 * kaymasi, cikarmanin kendisinden daha kotudur.
 */
async function excludedRowsHandler(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const id = await resolveDatasetId(req);
    if (id === null) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Veri seti kimligi gecersiz.' } });
    }
    const dataset = await getUserDatasetRaw(req.organization!.organization_id, id);
    if (!dataset) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadi.' } });

    if (req.method === 'GET') {
      const mevcut = parseStoredExclusions(dataset.excluded_rows_json);
      const uygulanan = applyRowExclusions(dataset.file_content, mevcut);
      return res.json({
        id,
        excluded: mevcut,
        applied_count: uygulanan.removedCount,
        stale: uygulanan.staleExclusions
      });
    }

    const istenen = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!istenen) {
      return res.status(400).json({ error: { code: 'BAD_REQUEST', message: '`rows` bir dizi olmalidir.' } });
    }
    const yeni: RowExclusion[] = [];
    const bulunamayan: number[] = [];
    for (const item of istenen) {
      const index = Number(item?.index);
      if (!Number.isInteger(index) || index < 0) {
        return res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Satir sirasi gecersiz.' } });
      }
      const reason = typeof item?.reason === 'string' ? item.reason.slice(0, 200) : undefined;
      const kayit = buildExclusion(dataset.file_content, index, reason);
      if (!kayit) { bulunamayan.push(index); continue; }
      if (!yeni.some((x) => x.index === kayit.index)) yeni.push(kayit);
    }
    if (bulunamayan.length > 0) {
      return res.status(400).json({
        error: { code: 'ROW_NOT_FOUND', message: `Dosyada bulunmayan satir sirasi: ${bulunamayan.join(', ')}` }
      });
    }

    const oncekiOzet = buildDatasetSummary(applyRowExclusions(dataset.file_content, parseStoredExclusions(dataset.excluded_rows_json)).content, dataset.filename);
    const sonrakiIcerik = applyRowExclusions(dataset.file_content, yeni);
    const sonrakiOzet = buildDatasetSummary(sonrakiIcerik.content, dataset.filename);

    const kaydedildi = await setDatasetRowExclusions(req.organization!.organization_id, id, yeni);
    if (!kaydedildi) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Dataset bulunamadi.' } });
    invalidateOrganizationCaches(req.organization!.organization_id);

    res.json({
      id,
      excluded: yeni,
      applied_count: sonrakiIcerik.removedCount,
      stale: sonrakiIcerik.staleExclusions,
      // Kullaniciya "ne degisti" acikca donuyor.
      totals_before: { rowCount: oncekiOzet.rowCount, totalRevenue: oncekiOzet.totalRevenue },
      totals_after: { rowCount: sonrakiOzet.rowCount, totalRevenue: sonrakiOzet.totalRevenue }
    });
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

router.get('/dataset/audit', auditHandler);
router.get('/datasets/audit', auditHandler);
router.get('/dataset/:id/audit', auditHandler);
router.get('/datasets/:id/audit', auditHandler);
router.get('/dataset/period-rows', periodRowsHandler);
router.get('/dataset/excluded-rows', excludedRowsHandler);
router.put('/dataset/excluded-rows', requireRoles('admin', 'analyst'), excludedRowsHandler);
router.get('/dataset/:id/period-rows', periodRowsHandler);
router.get('/datasets/:id/period-rows', periodRowsHandler);
router.get('/dataset/:id/excluded-rows', excludedRowsHandler);
router.get('/datasets/:id/excluded-rows', excludedRowsHandler);
router.put('/dataset/:id/excluded-rows', requireRoles('admin', 'analyst'), excludedRowsHandler);
router.put('/datasets/:id/excluded-rows', requireRoles('admin', 'analyst'), excludedRowsHandler);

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
