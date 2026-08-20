/**
 * Doğal dil sorusunu doğrulanmış bir `QueryPlan`'a çeviren planlayıcı.
 *
 * ADR-007 gereği LLM hiçbir zaman SQL üretmez; yalnızca planSchema.ts'te
 * tanımlı JSON şeklini üretir ve o JSON `validateQueryPlan` kapısından
 * geçmeden yürütme motoruna ulaşmaz. Model geçersiz bir plan üretirse
 * doğrulayıcının hata listesi modele geri verilerek **tek** düzeltme şansı
 * tanınır; ikinci başarısızlıkta istek reddedilir (sonsuz düzeltme döngüsü
 * hem kota hem gecikme açısından kabul edilemez).
 */

import { AiResponse, generateAiResponse } from '../ai/provider';
import {
  ColumnCatalogEntry,
  PlanLimits,
  QueryPlan,
  resolvePlanLimits,
  validateQueryPlan
} from './planSchema';

export class NlqPlannerError extends Error {
  code: string;
  details: string[];

  constructor(code: string, message: string, details: string[] = []) {
    super(message);
    this.name = 'NlqPlannerError';
    this.code = code;
    this.details = details;
  }
}

export interface PlannerResult {
  plan: QueryPlan;
  /** Modelin plana eklediği kısa gerekçe (varsa); açıklama metni ayrıca explain.ts'ten üretilir. */
  notes?: string;
  attempts: number;
  repaired: boolean;
  provider: AiResponse['provider'];
  model: string;
  usage: AiResponse['usage'];
  rawResponses: string[];
}

export interface PlannerOptions {
  limits?: PlanLimits;
  /** Kategorik kolonlar için örnek değerler; modelin filtre değerlerini uydurmasını azaltır. */
  sampleValues?: Record<string, string[]>;
  datasetName?: string;
  /** Test edilebilirlik için enjekte edilir; üretimde provider.ts'in gerçek çağrısıdır. */
  generate?: (prompt: string) => Promise<AiResponse>;
}

const MAX_QUESTION_CHARS = 1_000;
const MAX_SAMPLE_VALUES = 8;
const MAX_SAMPLE_VALUE_CHARS = 40;

const TYPE_HINT: Record<string, string> = {
  numeric: 'sayısal',
  currency: 'parasal (sayısal)',
  datetime: 'tarih/saat',
  categorical: 'kategorik metin',
  id: 'kimlik (gruplama/sayma dışında kullanma)',
  text: 'serbest metin'
};

function describeCatalog(catalog: ColumnCatalogEntry[], sampleValues?: Record<string, string[]>): string {
  return catalog
    .map((entry) => {
      const hint = TYPE_HINT[entry.type] ?? entry.type;
      const samples = sampleValues?.[entry.name]
        ?.slice(0, MAX_SAMPLE_VALUES)
        .map((value) => value.slice(0, MAX_SAMPLE_VALUE_CHARS))
        .filter(Boolean);
      const suffix = samples && samples.length > 0 ? ` — örnek değerler: ${samples.join(', ')}` : '';
      return `- ${entry.name} (${hint})${suffix}`;
    })
    .join('\n');
}

function planContract(limits: PlanLimits): string {
  return [
    '{',
    '  "select":    [{ "column": "<kolon>", "as": "<opsiyonel takma ad>" }],',
    '  "filters":   [{ "column": "<kolon>", "op": "<operatör>", "value": <değer> }],',
    '  "groupBy":   ["<kolon>"],',
    '  "aggregate": [{ "fn": "<fonksiyon>", "column": "<kolon>", "as": "<takma ad>" }],',
    '  "having":    [{ "column": "<toplama takma adı veya groupBy kolonu>", "op": "<operatör>", "value": <değer> }],',
    '  "orderBy":   [{ "column": "<kolon veya takma ad>", "direction": "asc" | "desc" }],',
    `  "limit":     <1-${limits.maxRows} arası tam sayı>,`,
    '  "timeGrain": "day" | "week" | "month" | "quarter" | "year",',
    '  "timeColumn": "<tarih/saat tipinde kolon>",',
    '  "notes": "<tek cümlelik kısa gerekçe, opsiyonel>"',
    '}'
  ].join('\n');
}

function buildPlannerPrompt(
  question: string,
  catalog: ColumnCatalogEntry[],
  limits: PlanLimits,
  options: PlannerOptions
): string {
  return [
    'Sen bir veri analizi planlayıcısısın. Kullanıcının Türkçe sorusunu, aşağıdaki',
    'JSON şemasına birebir uyan bir sorgu planına çevir.',
    '',
    'KURALLAR:',
    '1. YALNIZCA JSON döndür. Açıklama, markdown kod bloğu, ön/arka metin yazma.',
    '2. Yalnızca aşağıdaki kolon listesinde birebir geçen kolon adlarını kullan. Kolon adı uydurma.',
    '3. SQL, kod, tablo adı veya ifade yazma; şemada olmayan hiçbir alan ekleme.',
    `4. Operatörler: eq, neq, gt, gte, lt, lte, contains, notContains, in, notIn, between, isNull, isNotNull.`,
    '   gt/gte/lt/lte/between yalnızca sayısal veya parasal kolonlarda kullanılabilir.',
    '5. Toplama fonksiyonları: sum, avg, min, max, count, countDistinct, median.',
    '   sum/avg/median yalnızca sayısal veya parasal kolonlarda kullanılabilir.',
    '   count için "column" verilmeyebilir (satır sayar). Her toplamaya anlamlı bir "as" takma adı ver.',
    '6. "having" yalnızca bir toplama takma adına veya groupBy kolonuna referans verebilir.',
    '7. Zaman bazlı gruplama istenirse hem "timeGrain" hem "timeColumn" ver; timeColumn tarih/saat tipinde olmalı.',
    `8. Sınırlar: en fazla ${limits.maxGroupBy} groupBy, ${limits.maxAggregate} toplama, ${limits.maxFilters} filtre, ${limits.maxRows} satır.`,
    '9. Soru veriyle ilgili değilse veya kolonlarla cevaplanamıyorsa {"error": "kısa gerekçe"} döndür.',
    '',
    'ŞEMA:',
    planContract(limits),
    '',
    options.datasetName ? `VERİ SETİ: ${options.datasetName}` : '',
    'KOLONLAR:',
    describeCatalog(catalog, options.sampleValues),
    '',
    'SORU:',
    question.slice(0, MAX_QUESTION_CHARS),
    '',
    'JSON:'
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function buildRepairPrompt(previousJson: string, errors: string[], limits: PlanLimits, catalog: ColumnCatalogEntry[]): string {
  return [
    'Ürettiğin sorgu planı doğrulamadan geçmedi. Hataları düzelt ve YALNIZCA',
    'düzeltilmiş JSON planı döndür (açıklama veya markdown yok).',
    '',
    'ÖNCEKİ PLAN:',
    previousJson.slice(0, 4_000),
    '',
    'DOĞRULAMA HATALARI:',
    errors.map((error) => `- ${error}`).join('\n'),
    '',
    'KULLANILABİLİR KOLONLAR (yalnızca bunlar geçerlidir):',
    catalog.map((entry) => `- ${entry.name} (${TYPE_HINT[entry.type] ?? entry.type})`).join('\n'),
    '',
    'ŞEMA:',
    planContract(limits),
    '',
    'DÜZELTİLMİŞ JSON:'
  ].join('\n');
}

/**
 * Model çıktısından JSON gövdesini çıkarır. Modeller talimata rağmen sık sık
 * ```json ... ``` bloğu veya kısa bir giriş cümlesi ekler; bunları toleransla
 * temizleriz — ama ayrıştırma başarısız olursa uydurmayız, hata veririz.
 */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const direct = tryParse(candidate);
  if (direct !== undefined) return direct;

  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = tryParse(candidate.slice(start, end + 1));
    if (sliced !== undefined) return sliced;
  }

  throw new NlqPlannerError('PLAN_NOT_JSON', 'Model geçerli bir JSON planı üretmedi.', [text.slice(0, 500)]);
}

function tryParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function refusalMessage(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const error = (parsed as Record<string, unknown>).error;
  return typeof error === 'string' && error.trim() ? error.trim().slice(0, 300) : undefined;
}

function notesOf(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== 'object') return undefined;
  const notes = (parsed as Record<string, unknown>).notes;
  return typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 300) : undefined;
}

function sumUsage(a: AiResponse['usage'], b: AiResponse['usage']): AiResponse['usage'] {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costMicroUsd: a.costMicroUsd + b.costMicroUsd,
    estimated: a.estimated || b.estimated
  };
}

/**
 * Soruyu plana çevirir. Başarısızlıkta `NlqPlannerError` fırlatır:
 * - EMPTY_QUESTION / EMPTY_CATALOG: girdi hatası (400)
 * - PLAN_NOT_JSON: model JSON üretemedi (502)
 * - QUESTION_NOT_ANSWERABLE: model soruyu veriyle cevaplanamaz buldu (422)
 * - PLAN_VALIDATION_FAILED: düzeltme denemesinden sonra da geçersiz (422)
 */
export async function generateQueryPlan(
  question: string,
  catalog: ColumnCatalogEntry[],
  options: PlannerOptions = {}
): Promise<PlannerResult> {
  const trimmedQuestion = question.trim();
  if (!trimmedQuestion) {
    throw new NlqPlannerError('EMPTY_QUESTION', 'Soru boş olamaz.');
  }
  if (catalog.length === 0) {
    throw new NlqPlannerError('EMPTY_CATALOG', 'Veri setinde sorgulanabilir kolon bulunamadı.');
  }

  const limits = options.limits ?? resolvePlanLimits();
  const generate = options.generate ?? generateAiResponse;
  const rawResponses: string[] = [];

  const first = await generate(buildPlannerPrompt(trimmedQuestion, catalog, limits, options));
  rawResponses.push(first.text);
  let usage = first.usage;

  const firstParsed = extractJsonObject(first.text);
  const refusal = refusalMessage(firstParsed);
  if (refusal) {
    throw new NlqPlannerError('QUESTION_NOT_ANSWERABLE', refusal);
  }

  const firstValidation = validateQueryPlan(firstParsed, catalog, limits);
  if (firstValidation.ok && firstValidation.plan) {
    return {
      plan: firstValidation.plan,
      notes: notesOf(firstParsed),
      attempts: 1,
      repaired: false,
      provider: first.provider,
      model: first.model,
      usage,
      rawResponses
    };
  }

  // Tek düzeltme denemesi: doğrulayıcının spesifik hata listesi modele geri verilir.
  const second = await generate(buildRepairPrompt(first.text, firstValidation.errors, limits, catalog));
  rawResponses.push(second.text);
  usage = sumUsage(usage, second.usage);

  const secondParsed = extractJsonObject(second.text);
  const secondRefusal = refusalMessage(secondParsed);
  if (secondRefusal) {
    throw new NlqPlannerError('QUESTION_NOT_ANSWERABLE', secondRefusal);
  }

  const secondValidation = validateQueryPlan(secondParsed, catalog, limits);
  if (!secondValidation.ok || !secondValidation.plan) {
    throw new NlqPlannerError(
      'PLAN_VALIDATION_FAILED',
      'Soru geçerli bir sorgu planına çevrilemedi.',
      secondValidation.errors.length > 0 ? secondValidation.errors : firstValidation.errors
    );
  }

  return {
    plan: secondValidation.plan,
    notes: notesOf(secondParsed),
    attempts: 2,
    repaired: true,
    provider: second.provider,
    model: second.model,
    usage,
    rawResponses
  };
}
