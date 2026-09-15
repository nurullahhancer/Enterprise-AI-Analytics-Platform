import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../index';
import { getCombinedUserDataset } from '../datasets/combined';
import { buildContextBlock, retrieveRelevantChunks, toSourceReferences } from '../rag/retriever';
import { buildRagPrompt } from '../rag/prompt';
import { cleanAssistantAnswer, SYSTEM_PROMPT, sanitizeQuery } from '../../lib/prompts';
import logger from '../../lib/logger';
import { AiProviderError, generateAiResponse, generateAiResponseStream } from '../ai/provider';
import {
  EXTERNAL_LLM_BLOCKED_MESSAGE,
  classifyColumnsForEgress,
  isExternalLlmAllowed
} from '../ai/dataEgressPolicy';
import { aiUnavailableResponse, checkAiAvailability } from '../ai/availability';
import { consumeUsage, PlanQuotaError, recordAiProviderUsage, refundUsage } from '../../lib/saasDb';
import { recordAiMetrics } from '../../lib/metrics';
import { consumeAiRateLimit } from '../ai/quota';
import { buildDataProfile, buildDatasetSummary } from '../ml/pipeline';
import { getLatestAnalysisRun } from '../../lib/analysisDb';
import { getDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { runSpecializedAnalysis } from '../intelligence/specialized';
import type { SpecializedAnalysisResult } from '../intelligence/types';
import { AnalysisCache, analysisCacheKey } from '../cache/analysisCache';
import { executeDataQuery } from '../ai/dataTools';
import { redactColumnTopValues } from '../ai/piiRedaction';
import { checkUnexpectedScript, enforceCurrencyDisplay, stripLeakedRagMarker } from '../ai/outputValidation';
import {
  createChatSession,
  deleteChatSession,
  getChatSession,
  getRecentMessages,
  listChatSessions,
  saveChatMessage
} from '../../lib/chatDb';

const router = Router();

/** Bkz. `specializedDomainAnalysis` içindeki not — sohbet başına değil, veri seti başına bir kez hesaplanır. */
const specializedAnalysisCache = new AnalysisCache<SpecializedAnalysisResult>(24);

async function recordProviderUsage(req: AuthenticatedRequest, response: Awaited<ReturnType<typeof generateAiResponse>>): Promise<void> {
  recordAiMetrics(response.provider, response.usage);
  await recordAiProviderUsage({
    organizationId: req.organization!.organization_id,
    email: req.user!.email,
    requestKind: 'chat',
    provider: response.provider,
    model: response.model,
    ...response.usage,
    requestId: String(req.headers['x-request-id'] || '') || undefined
  }).catch((error) => logger.error('AI sağlayıcı kullanım kaydı yazılamadı.', { error }));
}

const FALLBACK_TURKISH_ANSWER = 'Bu soruya şu anda güvenilir bir Türkçe yanıt üretemedim. Lütfen soruyu farklı bir biçimde tekrar sorun.';

/**
 * Sağlayıcının yanıtını yayınlamadan önceki son savunma hattı.
 *
 * Ölçüldü: canlı bir müşteri testinde Türkçe bir yanıtta beklenmeyen Çince
 * karakterler (`忠诚度`) çıktı; ayrıca kaynakta para birimi bilinmediği hâlde
 * yanıt ₺ kullanabiliyordu. `SYSTEM_PROMPT`'a talimat eklemek yeterli
 * DEĞİLDİR — model talimatı görmezden gelebilir; bu yüzden iki kural burada
 * MEKANİK olarak zorlanır:
 * 1. Beklenmeyen script (CJK/Kiril) tespit edilirse tek seferlik bir repair
 *    denemesi yapılır; o da başarısız olursa deterministik Türkçe bir yedek
 *    yanıt kullanılır (karakterler körlemesine SİLİNMEZ — anlam bozulmaz).
 * 2. Kaynakta bilinmeyen/uyuşmayan bir para birimi sembolü varsa mekanik
 *    olarak kaldırılır; sayının kendisi dokunulmadan kalır.
 */
async function finalizeAssistantAnswer(
  rawAnswer: string,
  allowDialogueFormat: boolean,
  reportingCurrency: string | null,
  originalPrompt: string,
  regenerate: (prompt: string) => Promise<Awaited<ReturnType<typeof generateAiResponse>>>
): Promise<{
  answer: string;
  repairUsage: Awaited<ReturnType<typeof generateAiResponse>>['usage'] | null;
  scriptRepaired: boolean;
  currencyViolationFixed: boolean;
  ragMarkerLeaked: boolean;
}> {
  let answer = cleanAssistantAnswer(rawAnswer, allowDialogueFormat);
  let repairUsage: Awaited<ReturnType<typeof generateAiResponse>>['usage'] | null = null;
  let scriptRepaired = false;

  const scriptCheck = checkUnexpectedScript(answer);
  if (scriptCheck.hasUnexpectedScript) {
    logger.warn('Asistan yanıtında beklenmeyen script tespit edildi (CJK/Kiril); tek seferlik repair deneniyor.', {
      cjkCount: scriptCheck.cjkCount,
      cyrillicCount: scriptCheck.cyrillicCount
    });
    try {
      const repairPrompt = `${originalPrompt}\n\n[SİSTEM UYARISI — ÖNCEKİ YANITINDA HATA VAR]\nÖnceki yanıtın Türkçe olmayan/beklenmeyen alfabe karakterleri (ör. Çince, Japonca, Kiril) içeriyordu. Aynı içeriği YALNIZCA Türkçe ve Latin alfabesiyle, hiçbir yabancı alfabe karakteri kullanmadan yeniden yaz.`;
      const repaired = await regenerate(repairPrompt);
      repairUsage = repaired.usage;
      const repairedAnswer = cleanAssistantAnswer(repaired.text, allowDialogueFormat);
      if (repairedAnswer && !checkUnexpectedScript(repairedAnswer).hasUnexpectedScript) {
        answer = repairedAnswer;
        scriptRepaired = true;
      } else {
        answer = FALLBACK_TURKISH_ANSWER;
      }
    } catch (error) {
      logger.warn('Script repair denemesi başarısız oldu; deterministik yedek yanıt kullanıldı.', { error });
      answer = FALLBACK_TURKISH_ANSWER;
    }
  }

  const currencyGuard = enforceCurrencyDisplay(answer, reportingCurrency);
  if (currencyGuard.violated) {
    logger.warn('Asistan yanıtında izin verilmeyen para birimi sembolü tespit edilip kaldırıldı.', {
      removedMarkers: currencyGuard.removedMarkers,
      reportingCurrency
    });
  }

  const ragMarkerGuard = stripLeakedRagMarker(currencyGuard.text);
  if (ragMarkerGuard.violated) {
    logger.warn('Asistan yanıtında dahili RAG işareti (SORUYLA_ESLESEN_KAYNAK_YOK) sızmış, kaldırıldı.');
  }

  return {
    answer: ragMarkerGuard.text,
    repairUsage,
    scriptRepaired,
    currencyViolationFixed: currencyGuard.violated,
    ragMarkerLeaked: ragMarkerGuard.violated
  };
}

/**
 * Eski kelime sayımı tabanlı bağlam seçicinin yerini `server/rag/retriever`
 * aldı: parçalar artık kalıcı olarak saklanıyor, gömme vektörleriyle anlamsal
 * olarak aranıyor ve kelime skoruyla birleştiriliyor.
 *
 * Gömme yapılandırılmamışsa retriever kendiliğinden kelime moduna düşer, yani
 * bu yol AI anahtarı olmadan da çalışmaya devam eder.
 */
async function documentContextFor(organizationId: string, question: string) {
  const retrieval = await retrieveRelevantChunks(organizationId, question);
  return {
    block: buildContextBlock(retrieval.chunks),
    sources: toSourceReferences(retrieval.chunks),
    mode: retrieval.mode,
    candidateCount: retrieval.candidateCount,
    degradedReason: retrieval.degradedReason
  };
}

function conversationContext(history: unknown): string {
  if (!Array.isArray(history)) return '';
  return history.slice(-10).map((item) => {
    if (!item || typeof item !== 'object') return '';
    const role = (item as any).role === 'assistant' ? 'assistant' : 'user';
    const content = sanitizeQuery(String((item as any).content || '')).slice(0, role === 'assistant' ? 1000 : 1000);
    return content ? { role, content } : null;
  }).filter(Boolean).map((item) => JSON.stringify(item)).join('\n');
}

// --- Chat Session Endpoints ---
/**
 * Asistanın çalışıp çalışmadığı. Ekran açılışta bunu sorar ve durumu **yazmadan
 * önce** gösterir; kullanıcı boş bir kutuya soru yazıp hata almasın diye.
 */
router.get('/availability', (_req: AuthenticatedRequest, res: Response) => {
  const availability = checkAiAvailability();
  res.json({
    available: availability.available,
    reason: availability.reason,
    message: availability.message
  });
});

router.get('/sessions', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const sessions = await listChatSessions(organizationId, email);
    res.json({ sessions });
  } catch (err) {
    next(err);
  }
});

router.post('/sessions', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const { title, mode } = req.body || {};
    const session = await createChatSession(organizationId, email, title, mode);
    res.status(201).json({ session });
  } catch (err) {
    next(err);
  }
});

router.get('/sessions/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const result = await getChatSession(organizationId, email, req.params.id);
    if (!result) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Sohbet oturumu bulunamadı.' } });
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.delete('/sessions/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const deleted = await deleteChatSession(organizationId, email, req.params.id);
    if (!deleted) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Silinecek sohbet oturumu bulunamadı.' } });
    }
    res.json({ message: 'Sohbet oturumu silindi.' });
  } catch (err) {
    next(err);
  }
});

// --- Main Chat Generation Endpoint ---
router.post('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const t0 = Date.now();
  /**
   * Ölçüldü (canlı bir testte): istemci "Durdur"a bastığında veya sekmeyi
   * kapattığında sunucu bunu hiç fark etmiyordu — ücretli AI sağlayıcı
   * çağrısı sonuna kadar (22+ saniye) çalışmaya devam ediyordu. İlk denemede
   * `req.on('close', ...)` kullanılmıştı ama bu YANLIŞ nesneydi: bu route'a
   * gelene kadar istek GÖVDESİ (`express.json()`) zaten tamamen okunmuş
   * olduğu için `req`in kendi akışı da tamamlanmış sayılır — istemci yanıtı
   * okumayı BIRAKTIĞINDA (fetch abort dahil) asıl kapanan şey `res`tir.
   * `res.on('close', ...)` istemci bağlantıyı kestiğinde güvenilir biçimde
   * tetiklenir; bunu devam eden sağlayıcı çağrısına yansıtırız.
   */
  const requestAbort = new AbortController();
  res.on('close', () => requestAbort.abort());
  let reservedUsage: { organizationId: string; email: string } | null = null;
  const refundReservedUsage = async () => {
    if (!reservedUsage) return;
    const reserved = reservedUsage;
    reservedUsage = null;
    await refundUsage(reserved.organizationId, 'ai_requests', 1, reserved.email).catch((error) => logger.warn('Başarısız AI isteği kullanım hakkı iade edilemedi.', { error }));
  };
  try {
    const { message, mode, stream, sessionId } = req.body;
    if (typeof message !== 'string' || !message.trim() || message.length > 4_000)
      return res.status(400).json({ error: { code: 'INVALID_MESSAGE', message: 'Mesaj 1-4000 karakter arasında olmalıdır.' } });

    const availability = checkAiAvailability();
    if (!availability.available) {
      const { status, body } = aiUnavailableResponse(availability);
      return res.status(status).json(body);
    }

    const email = req.user!.email;
    const organizationId = req.organization!.organization_id;
    /**
     * KURUMSAL PROFILDE HARICI AI VARSAYILAN KAPALI.
     *
     * Saglayicilarin hepsi haricidir (NVIDIA/Gemini); yerel bir secenek yok.
     * Dolayisiyla her AI cagrisi bir VERI AKTARIMIDIR. Kurumsal kurulumda bu
     * bilincli bir karar olmadan yapilmaz. Kontrol saglayici cagrisindan ONCE
     * durur: kota tuketip sonra reddetmek kullaniciya bedel yazardi.
     */
    if (!isExternalLlmAllowed()) {
      return res.status(403).json({
        error: { code: 'EXTERNAL_LLM_DISABLED', message: EXTERNAL_LLM_BLOCKED_MESSAGE }
      });
    }

    const rate = consumeAiRateLimit(`${organizationId}:${email}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({ error: { code: 'AI_RATE_LIMITED', message: 'Saatlik AI kullanım kotanıza ulaştınız.' } });
    }
    await consumeUsage(organizationId, 'ai_requests', 1, email);
    reservedUsage = { organizationId, email };

    // Handle DB Session
    let activeSessionId = sessionId;
    if (!activeSessionId || typeof activeSessionId !== 'string') {
      const newSession = await createChatSession(organizationId, email, message.slice(0, 40), mode === 'rag' ? 'rag' : 'dataset');
      activeSessionId = newSession.id;
    }

    // Retrieve previous conversation history from DB before saving current message
    const previousMessages = await getRecentMessages(organizationId, email, activeSessionId, 10);
    const recentConversation = conversationContext(previousMessages);

    // Save current user message to database
    await saveChatMessage(organizationId, email, activeSessionId, 'user', message.trim());

    const isRag = mode === 'rag';
    const currentQuestion = sanitizeQuery(message);
    const allowDialogueFormat = /soru\s*[-–/]?\s*cevap|sss|faq|diyalog|röportaj/i.test(currentQuestion);
    
    let prompt = '';
    let sources: ReturnType<typeof toSourceReferences> = [];
    // Yanıt üretildikten sonra para birimi zorlaması için: RAG modunda
    // (belge tabanlı) ölçülebilir bir para birimi sinyali yoktur, bu yüzden
    // yalnız veri seti modunda doldurulur.
    let reportingCurrencyForGuard: string | null = null;

    if (isRag) {
      const context = await documentContextFor(organizationId, message);
      const docContext = context.block;
      sources = context.sources;
      logger.info('RAG bağlamı hazırlandı.', {
        mode: context.mode,
        selected: sources.length,
        candidates: context.candidateCount,
        degraded: context.degradedReason ? true : undefined
      });

      prompt = buildRagPrompt(currentQuestion, docContext, recentConversation);
    } else {
      const dataset = await getCombinedUserDataset(organizationId);
      let context = 'Henuz veri seti yuklenmedi.';
      if (dataset) {
        const profile = buildDataProfile(dataset.file_content);
        const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
        reportingCurrencyForGuard = summary.reportingCurrency;
        const latestRun = await getLatestAnalysisRun(organizationId);
        const latestResult = latestRun?.result as Record<string, any> | undefined;
        const peakRow = (() => {
          const derivedMatch = summary.valueColumn?.includes('×') ?? false;
          if (derivedMatch) {
            const rows = dataset.file_content.split('\n');
            const headers = rows[0]?.split(',').map((header) => header.trim()) ?? [];
            const qtyIdx = headers.findIndex((header) => /adet|quantity|qty|miktar/i.test(header));
            const priceIdx = headers.findIndex((header) => /birim_fiyat|unit.?price|fiyat/i.test(header) && !/toplam|total/i.test(header));
            if (qtyIdx === -1 || priceIdx === -1) return null;
            let best: { row: Record<string, string>; value: number } | null = null;
            for (let i = 1; i < rows.length; i += 1) {
              const cells = rows[i].split(',');
              if (cells.length < headers.length) continue;
              const qty = Number(cells[qtyIdx]);
              const price = Number(cells[priceIdx]);
              if (!Number.isFinite(qty) || !Number.isFinite(price)) continue;
              const value = qty * price;
              if (!best || value > best.value) {
                const record: Record<string, string> = {};
                headers.forEach((header, index) => { record[header] = cells[index]; });
                best = { row: record, value };
              }
            }
            return best ? { columns: ['tarih', 'urun', 'sehir'].filter((key) => key in best!.row), peak: best.row } : null;
          }
          const valueColumnIndex = summary.valueColumn
            ? profile.columns.findIndex((column) => column.name === summary.valueColumn)
            : -1;
          if (valueColumnIndex === -1) return null;
          const rows = dataset.file_content.split('\n');
          const headers = rows[0]?.split(',').map((header) => header.trim()) ?? [];
          const valueIdx = headers.indexOf(summary.valueColumn!);
          const dateIdx = headers.indexOf('tarih') !== -1 ? headers.indexOf('tarih') : 0;
          let best: { row: Record<string, string>; value: number } | null = null;
          for (let i = 1; i < rows.length; i += 1) {
            const cells = rows[i].split(',');
            if (cells.length < headers.length) continue;
            const parsedValue = Number(cells[valueIdx]);
            if (!Number.isFinite(parsedValue)) continue;
            if (!best || parsedValue > best.value) {
              const record: Record<string, string> = {};
              headers.forEach((header, index) => { record[header] = cells[index]; });
              best = { row: record, value: parsedValue };
            }
          }
          return best ? { columns: ['tarih', 'urun', 'sehir'].filter((key) => key in best!.row), peak: best.row } : null;
        })();
        const forecastPoints = Array.isArray(latestResult?.forecast?.data) ? latestResult.forecast.data.slice(0, 12) : [];
        const forecastValues = forecastPoints
          .map((point: Record<string, any>) => Number(point?.predicted ?? point?.value ?? point?.yhat))
          .filter((value: number) => Number.isFinite(value));
        const firstForecast = forecastValues[0];
        const lastForecast = forecastValues[forecastValues.length - 1];
        const forecastSummary = latestRun && forecastValues.length > 0 ? {
          target: latestRun.targetColumn,
          periodCount: forecastValues.length,
          expectedTotal: forecastValues.reduce((sum: number, value: number) => sum + value, 0),
          expectedPeriodAverage: forecastValues.reduce((sum: number, value: number) => sum + value, 0) / forecastValues.length,
          firstPeriod: firstForecast,
          lastPeriod: lastForecast,
          firstToLastChangePercent: firstForecast !== 0
            ? ((lastForecast - firstForecast) / Math.abs(firstForecast)) * 100
            : null,
          points: forecastPoints.map((point: Record<string, any>, index: number) => ({
            period: point?.date ?? point?.row ?? point?.period ?? `Dönem ${index + 1}`,
            expected: Number(point?.predicted ?? point?.value ?? point?.yhat)
          }))
        } : null;
        /**
         * Semantik esleme, kolon redaksiyonundan ONCE cekilir.
         *
         * Onceki hal: redaksiyon yalnizca baslik deseni/deger imzasina
         * bakiyordu ve semantik kayit defterinin `pii`/`sensitive` olarak
         * isaretledigi alanlari (plaka, sasi, saglik bilgisi, lehtar)
         * KACIRIYORDU. Esleme burada bir kez cekilir; asagidaki
         * `specializedDomainAnalysis` de ayni degeri kullanir, ikinci bir
         * veritabani cagrisi yapilmaz.
         */
        let intel: Awaited<ReturnType<typeof getDatasetIntelligence>> = null;
        if (dataset.datasetIds && dataset.datasetIds.length > 0) {
          intel = await getDatasetIntelligence(organizationId, String(dataset.datasetIds[0]));
        }
        const cikisKurallari = new Map(
          classifyColumnsForEgress(
            profile.columns.slice(0, 100).map((column) => ({
              name: column.name,
              topValues: column.topValues
            })),
            intel?.semanticMapping
          ).map((kural) => [kural.column, kural.decision])
        );

        const evidence = {
          scope: { datasetCount: dataset.dataset_count, rowCount: dataset.row_count, columnCount: dataset.column_count },
          profile: {
            datasetType: profile.datasetType,
            // `mostCommonValues` PII barındırabilecek kolonlarda (e-posta,
            // telefon, TCKN/VKN, IBAN, ad-soyad — başlıktan veya değer
            // biçiminden tespit edilir) BOŞALTILIR; kolonun var olması ve
            // istatistikleri (tip/null oranı/benzersiz sayısı) PII değildir,
            // yalnız örnek DEĞERLER dış sağlayıcıya gönderilmez.
            columns: profile.columns
              .slice(0, 100)
              // Ozel nitelikli kolon TAMAMEN elenir: "bedeni_hasar_aciklamasi"
              // adli bir kolonun VARLIGI bile saglik verisi isler.
              .filter((column) => cikisKurallari.get(column.name) !== 'block_column')
              .map((column) => ({
                name: column.name,
                type: column.type,
                nullRate: column.nullRate,
                uniqueCount: column.uniqueCount,
                minimum: column.min,
                maximum: column.max,
                average: column.mean,
                // Semantik sinif `pii` ise ornek degerler kosulsuz duser;
                // degilse eski desen/imza redaksiyonu calisir.
                //
                // ALAN ADLARI `redactColumnTopValues` ile AYNI olmak zorunda:
                // istem sozlesmesi `mostCommonValues` / `mostCommonValuesRedacted`
                // bekliyor. Farkli ad kullanmak, redakte edilmis kolonu modele
                // "alan hic yok" gibi gosterirdi.
                ...(cikisKurallari.get(column.name) === 'redact_values'
                  ? { mostCommonValues: [], mostCommonValuesRedacted: true }
                  : redactColumnTopValues(column))
              }))
          },
          /**
           * Para birimi durumu açıkça belirtilir: model, kaynakta olmayan
           * bir para birimi sembolü/kodu UYDURAMAZ. `reportingCurrency` null
           * ise SYSTEM_PROMPT modelin sembolsüz sayı yazmasını zorunlu kılar.
           */
          currencyStatus: {
            currencies: summary.currencies,
            reportingCurrency: summary.reportingCurrency,
            note: summary.reportingCurrency
              ? `Tutarlar ${summary.reportingCurrency} para biriminde.`
              : summary.currencies.length > 1
                ? 'Karışık para birimi kur bilgisi olmadan birleştirilemedi; toplamlar bilerek boş.'
                : 'Kaynakta para birimi kolonu yok; hiçbir para sembolü veya kodu varsayılmamalı.'
          },
          verifiedMetrics: {
            measuredValue: summary.valueColumn,
            groupedBy: summary.regionColumn,
            totalValue: summary.totalRevenue,
            totalCost: summary.totalCost,
            grossMarginPercent: summary.grossMargin,
            riskLossPercent: summary.churnRate,
            churnRatePercent: summary.churnRate,
            returnRatePercent: summary.returnRate,
            groupBreakdown: [...summary.chartData].sort((left, right) => right.ciro - left.ciro).slice(0, 50),
            peakRecord: peakRow ? {
              note: 'Verideki en yüksek ölçü değerine sahip satırın gerçek alanları — tahmin değil, birebir veriden okundu.',
              ...peakRow.peak
            } : null
          },
          latestValidatedAnalysis: latestRun ? {
            id: latestRun.id,
            forecastSummary,
            unusualRecords: latestResult?.anomalies ? {
              count: Array.isArray(latestResult.anomalies.data) ? latestResult.anomalies.data.length : 0,
              records: Array.isArray(latestResult.anomalies.data) ? latestResult.anomalies.data.slice(0, 10) : []
            } : null,
            similarGroups: latestResult?.segments ? {
              count: Array.isArray(latestResult.segments.data) ? latestResult.segments.data.length : 0,
              groups: Array.isArray(latestResult.segments.data) ? latestResult.segments.data.slice(0, 10) : []
            } : null,
            warnings: latestResult?.warnings || []
          } : null,
          specializedDomainAnalysis: await (async () => {
            // `intel` yukarida bir kez cekildi; burada tekrar cekilmez.
            const primaryType = intel?.classification.primaryType || 'generic_tabular';
            // Ölçüldü: bu (kök neden + finans/satış/İK/stok/operasyon/geri
            // bildirim motorları) her sohbet mesajında SIFIRDAN yeniden
            // hesaplanıyordu — veri seti değişmediği sürece sonuç birebir
            // aynı. Görev tanımının kendisinde belirtilen ~29,7 saniyelik
            // yanıt sürelerine muhtemel bir katkı. Aynı süreç-içi önbellek
            // (`ml.ts`'in `/analyze` ucunda zaten kullanılan) burada da
            // kullanılır; veri seti yüklendiğinde/silindiğinde zaten
            // `invalidateOrganizationCaches` ile temizlenir.
            const cacheKey = analysisCacheKey(
              organizationId,
              dataset.file_content,
              'chat-specialized',
              primaryType,
              JSON.stringify(intel?.semanticMapping ?? null)
            );
            const cached = specializedAnalysisCache.get(cacheKey);
            if (cached) return cached;
            const computed = runSpecializedAnalysis(dataset.file_content, primaryType, undefined, undefined, intel?.semanticMapping);
            specializedAnalysisCache.set(cacheKey, computed);
            return computed;
          })()
        };
        context = JSON.stringify(evidence);
      }
        
      prompt = `${SYSTEM_PROMPT}

[BİRİNCİL ÖNCELİK: KULLANICININ YAZDIĞI MESAJ VE SORU]
Aşağıda kullanıcının yazdığı güncel mesaj/soru bulunmaktadır. Yanıtında BİRİNCİL ÖNCELİK kullanıcının yazdıklarını ve sorduklarını doğrudan yanıtlamaktır. Sunucuda hesaplanmış veri ve ML analizleri, kullanıcının sorusunu desteklemek ve yanıtlamak için referans verisidir. Kullanıcının sorusunu göz ardı edip sadece ML analizlerini dökme.

<guncel_soru (BİRİNCİL ÖNCELİK)>
${currentQuestion}
</guncel_soru>

${recentConversation ? `<konusma_baglami kullanım="yalnızca referans; cevapta tekrarlama">\n${recentConversation}\n</konusma_baglami>\n\n` : ''}<sunucuda_hesaplanmis_kanit (DESTEKLEYİCİ BAĞLAM VERİSİ)>
${context}
</sunucuda_hesaplanmis_kanit>`;
    }

    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(': connected\n\n');
      res.write(`data: ${JSON.stringify({ sessionId: activeSessionId })}\n\n`);

      try {
        let bufferedAnswer = '';
        const response = await generateAiResponseStream(prompt, (chunkText) => {
          bufferedAnswer += chunkText;
          res.write(`data: ${JSON.stringify({ token: chunkText, sessionId: activeSessionId })}\n\n`);
        }, { signal: requestAbort.signal });
        if (!cleanAssistantAnswer(bufferedAnswer, allowDialogueFormat)) {
          throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
        }
        await recordProviderUsage(req, response);

        /**
         * Akışta gönderilen ham token'lar geri çekilemez — kullanıcı canlı
         * yayın sırasında beklenmeyen bir script veya yasak para birimi
         * sembolü görmüş olabilir. Ancak KALICI KAYIT (veritabanı ve bu
         * yanıttan sonraki her okuma) hiçbir zaman bozuk metni göstermemeli.
         * Bir düzeltme gerekirse istemciye ayrı bir `correction` olayıyla da
         * bildirilir ki açık sekme de düzeltilmiş metne geçebilsin.
         */
        const finalized = await finalizeAssistantAnswer(
          bufferedAnswer,
          allowDialogueFormat,
          reportingCurrencyForGuard,
          prompt,
          (repairPrompt) => generateAiResponse(repairPrompt, { signal: requestAbort.signal })
        );
        if (finalized.repairUsage) {
          await recordProviderUsage(req, { ...response, usage: finalized.repairUsage });
        }
        if (finalized.scriptRepaired || finalized.currencyViolationFixed || finalized.ragMarkerLeaked) {
          res.write(`data: ${JSON.stringify({ correction: finalized.answer, sessionId: activeSessionId })}\n\n`);
        }
        const answer = finalized.answer;

        // Save assistant message to DB — düzeltilmiş metin ve (varsa) RAG
        // alıntı kaynakları kalıcı olarak kaydedilir; aksi hâlde geçmiş bir
        // sohbet yeniden açıldığında kaynak rozetleri sessizce kaybolurdu.
        await saveChatMessage(organizationId, email, activeSessionId, 'assistant', answer, sources).catch((err) =>
          logger.error('Sohbet mesajı veri tabanına kaydedilemedi.', { error: err })
        );

        logger.info('AI akışı tamamlandı.', {
          mode: isRag ? 'rag' : 'dataset',
          provider: response.provider,
          model: response.model,
          sessionId: activeSessionId,
          scriptRepaired: finalized.scriptRepaired,
          currencyViolationFixed: finalized.currencyViolationFixed,
          ragMarkerLeaked: finalized.ragMarkerLeaked,
          durationMs: Date.now() - t0
        });

        // Alıntı listesi cevaptan sonra ayrı bir olay olarak gönderilir;
        // istemci bunu tıklanabilir kaynak rozetlerine çevirir.
        if (isRag) res.write(`data: ${JSON.stringify({ sources, sessionId: activeSessionId })}\n\n`);
        res.write('data: [DONE]\n\n');
        reservedUsage = null;
        res.end();
      } catch (err) {
        await refundReservedUsage();
        const errObj = err instanceof AiProviderError ? { code: err.code, message: err.message } : { code: 'AI_PROVIDER_UNAVAILABLE', message: 'AI sağlayıcıya ulaşılamadı.' };
        logger.warn('AI akışı başarısız.', {
          mode: isRag ? 'rag' : 'dataset',
          code: errObj.code,
          durationMs: Date.now() - t0
        });
        res.write(`data: ${JSON.stringify({ error: errObj.message })}\n\n`);
        res.end();
      }
    } else {
      const response = await generateAiResponse(prompt, { signal: requestAbort.signal });
      if (!cleanAssistantAnswer(response.text, allowDialogueFormat)) {
        throw new AiProviderError(502, 'AI_EMPTY_RESPONSE', 'AI servisinden boş yanıt alındı.');
      }
      await recordProviderUsage(req, response);

      const finalized = await finalizeAssistantAnswer(
        response.text,
        allowDialogueFormat,
        reportingCurrencyForGuard,
        prompt,
        (repairPrompt) => generateAiResponse(repairPrompt, { signal: requestAbort.signal })
      );
      if (finalized.repairUsage) {
        await recordProviderUsage(req, { ...response, usage: finalized.repairUsage });
      }
      const answer = finalized.answer;

      // Save assistant message to DB — (varsa) RAG alıntı kaynakları da kalıcı olur.
      await saveChatMessage(organizationId, email, activeSessionId, 'assistant', answer, sources).catch((err) =>
        logger.error('Sohbet mesajı veri tabanına kaydedilemedi.', { error: err })
      );

      logger.info('AI yanıtı tamamlandı.', {
        mode: isRag ? 'rag' : 'dataset',
        provider: response.provider,
        model: response.model,
        sessionId: activeSessionId,
        scriptRepaired: finalized.scriptRepaired,
        currencyViolationFixed: finalized.currencyViolationFixed,
        ragMarkerLeaked: finalized.ragMarkerLeaked,
        durationMs: Date.now() - t0
      });
      res.json({ response: answer, warning: null, sessionId: activeSessionId, sources });
      reservedUsage = null;
    }
  } catch (err) {
    await refundReservedUsage();
    if (err instanceof PlanQuotaError) {
      return res.status(429).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof AiProviderError) {
      if (err.retryAfter) res.setHeader('Retry-After', err.retryAfter);
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    next(err);
  }
});

export default router;
