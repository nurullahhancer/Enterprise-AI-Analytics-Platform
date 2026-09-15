import { GoogleGenAI } from '@google/genai';
import {
  boundedInteger,
  EmbeddingConfiguration,
  EmbeddingError,
  EmbeddingInputType,
  EmbeddingProviderName,
  getEmbeddingConfiguration,
  normalizeVector
} from '../../lib/embeddingConfig';

/**
 * Metin gömme (embedding) sağlayıcı katmanı.
 *
 * provider.ts ile aynı ilkeleri izler: sağlayıcı seçimi ortam değişkeninden
 * gelir, çağrılar zaman aşımlı ve sınırlı sayıda yeniden denenir, token ve
 * maliyet muhasebesi tutulur.
 *
 * Yapılandırma ve vektör matematiği `lib/embeddingConfig` içinde durur; şema
 * katmanı da aynı kaynaktan beslendiği için vektör boyutu tek yerde tanımlıdır.
 */

export {
  cosineSimilarity,
  decodeVector,
  encodeVector,
  EmbeddingError,
  embeddingModelIdentity,
  getEmbeddingConfiguration,
  isEmbeddingEnabled,
  normalizeVector
} from '../../lib/embeddingConfig';
export type {
  EmbeddingConfiguration,
  EmbeddingInputType,
  EmbeddingProviderName
} from '../../lib/embeddingConfig';

export interface EmbeddingUsage {
  inputTokens: number;
  costMicroUsd: number;
  estimated: boolean;
}

export interface EmbeddingResult {
  vectors: number[][];
  provider: EmbeddingProviderName;
  model: string;
  dimensions: number;
  usage: EmbeddingUsage;
}

const NVIDIA_EMBEDDINGS_URL = 'https://integrate.api.nvidia.com/v1/embeddings';

function pricePerMillion(name: string): number {
  const parsed = Number(process.env[name] || 0);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1_000 ? parsed : 0;
}

function normalizeEmbeddingError(error: unknown): EmbeddingError {
  if (error instanceof EmbeddingError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new EmbeddingError(504, 'EMBEDDING_TIMEOUT', 'Gömme servisi zaman aşımına uğradı.');
  }
  return new EmbeddingError(502, 'EMBEDDING_PROVIDER_UNAVAILABLE', 'Gömme servisine ulaşılamadı.');
}

function retryable(error: EmbeddingError): boolean {
  return error.status === 429 || error.status === 502 || error.status === 504;
}

async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  const retries = boundedInteger(process.env.EMBEDDING_MAX_RETRIES, 2, 0, 3);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (rawError) {
      const error = normalizeEmbeddingError(rawError);
      if (attempt >= retries || !retryable(error)) throw error;
      const providerDelay = Number(error.retryAfter);
      const delayMs = Number.isFinite(providerDelay)
        ? Math.min(Math.max(providerDelay * 1_000, 250), 5_000)
        : Math.min(250 * (2 ** attempt), 2_000);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Deterministik sözde vektör. Yalnızca test ortamında kullanılır.
 * Aynı metin her zaman aynı vektörü, ortak kelime taşıyan metinler birbirine
 * yakın vektörler üretir; böylece geri getirme mantığı ağ çağrısı olmadan
 * anlamlı biçimde doğrulanabilir.
 */
function deterministicVector(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const tokens = text.toLocaleLowerCase('tr-TR').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const token of tokens) {
    let hash = 2_166_136_261;
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index);
      hash = Math.imul(hash, 16_777_619);
    }
    const bucket = Math.abs(hash) % dimensions;
    vector[bucket] += (hash & 1) === 0 ? 1 : -1;
  }
  if (tokens.length === 0) vector[0] = 1;
  return normalizeVector(vector);
}

function geminiTaskType(inputType: EmbeddingInputType): string {
  return inputType === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT';
}

async function embedWithGemini(
  texts: string[],
  inputType: EmbeddingInputType,
  config: EmbeddingConfiguration
): Promise<number[][]> {
  const client = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY!,
    httpOptions: { timeout: boundedInteger(process.env.EMBEDDING_REQUEST_TIMEOUT_MS, 30_000, 5_000, 300_000) }
  });

  const response = await client.models.embedContent({
    model: config.model,
    contents: texts.map((text) => ({ role: 'user', parts: [{ text }] })),
    config: { taskType: geminiTaskType(inputType), outputDimensionality: config.dimensions }
  });

  const embeddings = response.embeddings || [];
  if (embeddings.length !== texts.length) {
    throw new EmbeddingError(502, 'EMBEDDING_COUNT_MISMATCH', 'Gömme servisi beklenen sayıda vektör döndürmedi.');
  }
  return embeddings.map((embedding) => {
    const values = embedding.values || [];
    if (values.length !== config.dimensions) {
      throw new EmbeddingError(502, 'EMBEDDING_DIMENSION_MISMATCH', 'Gömme servisi beklenen boyutta vektör döndürmedi.');
    }
    return normalizeVector(values);
  });
}

async function embedWithNvidia(
  texts: string[],
  inputType: EmbeddingInputType,
  config: EmbeddingConfiguration
): Promise<number[][]> {
  const timeoutMs = boundedInteger(process.env.EMBEDDING_REQUEST_TIMEOUT_MS, 30_000, 5_000, 300_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(NVIDIA_EMBEDDINGS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.NVIDIA_API_KEY!}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        model: config.model,
        input: texts,
        input_type: inputType === 'query' ? 'query' : 'passage',
        truncate: 'END',
        encoding_format: 'float'
      }),
      signal: controller.signal
    });

    const retryAfter = response.headers.get('retry-after') || undefined;
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) {
        throw new EmbeddingError(429, 'EMBEDDING_RATE_LIMITED', 'Gömme servisi hız sınırına ulaşıldı.', retryAfter);
      }
      if (response.status === 401 || response.status === 403) {
        throw new EmbeddingError(502, 'EMBEDDING_AUTH_FAILED', 'Gömme servisi kimlik doğrulaması reddetti.');
      }
      throw new EmbeddingError(502, 'EMBEDDING_PROVIDER_UNAVAILABLE', 'Gömme servisi hata döndürdü.');
    }

    const payload = await response.json() as { data?: Array<{ embedding?: number[]; index?: number }> };
    const rows = payload.data || [];
    if (rows.length !== texts.length) {
      throw new EmbeddingError(502, 'EMBEDDING_COUNT_MISMATCH', 'Gömme servisi beklenen sayıda vektör döndürmedi.');
    }
    // Sıra garantisi için index alanına göre yerleştir.
    const ordered = new Array<number[]>(texts.length);
    rows.forEach((row, position) => {
      const target = Number.isInteger(row.index) ? row.index! : position;
      const values = row.embedding || [];
      if (values.length !== config.dimensions) {
        throw new EmbeddingError(502, 'EMBEDDING_DIMENSION_MISMATCH', 'Gömme servisi beklenen boyutta vektör döndürmedi.');
      }
      ordered[target] = normalizeVector(values);
    });
    if (ordered.some((vector) => !vector)) {
      throw new EmbeddingError(502, 'EMBEDDING_COUNT_MISMATCH', 'Gömme servisi eksik vektör döndürdü.');
    }
    return ordered;
  } finally {
    clearTimeout(timer);
  }
}

function usageFor(texts: string[]): EmbeddingUsage {
  const inputTokens = texts.reduce((total, text) => total + Math.max(1, Math.ceil(text.length / 4)), 0);
  return {
    inputTokens,
    costMicroUsd: Math.round(inputTokens * pricePerMillion('EMBEDDING_INPUT_COST_PER_MILLION_USD')),
    estimated: true
  };
}

/**
 * Verilen metinleri gömer. Girdi sırası korunur.
 * Toplu çağrı sağlayıcı sınırına göre bölünür; kısmi başarı yoktur, herhangi
 * bir grup başarısız olursa çağrı bir bütün olarak hata verir.
 */
export async function embedTexts(texts: string[], inputType: EmbeddingInputType): Promise<EmbeddingResult> {
  const config = getEmbeddingConfiguration();
  if (!config.configured) {
    throw new EmbeddingError(503, 'EMBEDDING_NOT_CONFIGURED', 'Gömme servisi yapılandırılmadı.');
  }
  if (texts.length === 0) {
    return { vectors: [], provider: config.provider, model: config.model, dimensions: config.dimensions, usage: usageFor([]) };
  }

  const prepared = texts.map((text) => {
    const trimmed = String(text ?? '').replace(/\0/g, '').trim();
    return trimmed.length > config.maxInputChars ? trimmed.slice(0, config.maxInputChars) : trimmed;
  });
  if (prepared.some((text) => text.length === 0)) {
    throw new EmbeddingError(400, 'EMBEDDING_EMPTY_INPUT', 'Boş metin gömülemez.');
  }

  const vectors: number[][] = [];
  for (let offset = 0; offset < prepared.length; offset += config.batchSize) {
    const batch = prepared.slice(offset, offset + config.batchSize);
    if (config.provider === 'deterministic') {
      // Simetrik tutulur: aynı metnin soru ve belge gömmesi aynıdır, böylece
      // testlerde benzerlik eşikleri gerçekçi biçimde doğrulanabilir.
      vectors.push(...batch.map((text) => deterministicVector(text, config.dimensions)));
      continue;
    }
    const batchVectors = await withRetry(() => (config.provider === 'nvidia'
      ? embedWithNvidia(batch, inputType, config)
      : embedWithGemini(batch, inputType, config)));
    vectors.push(...batchVectors);
  }

  return {
    vectors,
    provider: config.provider,
    model: config.model,
    dimensions: config.dimensions,
    usage: usageFor(prepared)
  };
}

/** Tek metin için kısayol. */
export async function embedText(text: string, inputType: EmbeddingInputType): Promise<number[]> {
  const result = await embedTexts([text], inputType);
  return result.vectors[0];
}
