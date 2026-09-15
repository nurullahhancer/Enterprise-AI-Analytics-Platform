/**
 * Gömme (embedding) yapılandırması ve vektör yardımcıları.
 *
 * Bu modül bilerek bağımlılıksızdır: yalnızca ortam değişkenlerini okur ve saf
 * matematik içerir. Hem şema katmanı (vektör kolonunun boyutunu bilmek için)
 * hem de sağlayıcı katmanı (asıl çağrıyı yapmak için) buradan beslenir;
 * böylece boyut tanımı tek yerde kalır.
 */

export type EmbeddingProviderName = 'gemini' | 'nvidia' | 'deterministic' | 'none';

/**
 * Gömme yönü. Asimetrik arama modelleri (NVIDIA nv-embedqa, Gemini retrieval
 * görev tipleri) belge ve soru için farklı temsiller üretir; bu ayrım
 * yapılmazsa geri getirme kalitesi belirgin biçimde düşer.
 */
export type EmbeddingInputType = 'passage' | 'query';

export interface EmbeddingConfiguration {
  provider: EmbeddingProviderName;
  configured: boolean;
  model: string;
  dimensions: number;
  batchSize: number;
  /** Sağlayıcının girdi sınırına göre güvenli karakter üst sınırı. */
  maxInputChars: number;
  issue?: 'missing-key' | 'invalid-provider' | 'invalid-model' | 'invalid-dimensions' | 'disabled';
}

export class EmbeddingError extends Error {
  status: number;
  code: string;
  retryAfter?: string;

  constructor(status: number, code: string, message: string, retryAfter?: string) {
    super(message);
    this.name = 'EmbeddingError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export const DEFAULT_GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001';
export const DEFAULT_NVIDIA_EMBEDDING_MODEL = 'nvidia/nv-embedqa-e5-v5';
export const DETERMINISTIC_EMBEDDING_MODEL = 'deterministic-hash-v1';

/** nv-embedqa-e5-v5 sabit 1024 boyut üretir; kısaltma desteklemez. */
export const NVIDIA_EMBEDDING_DIMENSIONS = 1_024;
/** gemini-embedding-001 varsayılanı; MRL ile 128-3072 arasına kısaltılabilir. */
export const GEMINI_DEFAULT_EMBEDDING_DIMENSIONS = 768;

const MODEL_NAME_RE = /^[a-z0-9][a-z0-9._/-]{1,120}$/i;

/** Sağlayıcı bağlam sınırları (token). Karakter tahmini için 3.5 kat kullanılır. */
const PROVIDER_INPUT_TOKENS: Record<EmbeddingProviderName, number> = {
  gemini: 2_048,
  nvidia: 512,
  deterministic: 8_192,
  none: 0
};

export function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function selectedProvider(): EmbeddingProviderName | 'invalid' {
  const configured = (process.env.EMBEDDING_PROVIDER || 'auto').trim().toLowerCase();
  if (configured === 'none') return 'none';
  if (configured === 'nvidia') return 'nvidia';
  if (configured === 'gemini') return 'gemini';
  if (configured === 'deterministic') {
    // Testlerde ağ çağrısı yapmadan uçtan uca akış doğrulanabilsin diye vardır.
    // Üretimde sessizce sahte vektör üretmesini engellemek için kapalıdır.
    return process.env.NODE_ENV === 'test' ? 'deterministic' : 'invalid';
  }
  if (configured === 'auto' || configured === '') {
    if (process.env.NODE_ENV === 'test') return 'deterministic';
    if (process.env.NVIDIA_API_KEY) return 'nvidia';
    if (process.env.GEMINI_API_KEY) return 'gemini';
    return 'none';
  }
  return 'invalid';
}

function modelFor(provider: EmbeddingProviderName): string {
  const override = (process.env.EMBEDDING_MODEL || '').trim();
  if (override) return override;
  if (provider === 'nvidia') return DEFAULT_NVIDIA_EMBEDDING_MODEL;
  if (provider === 'gemini') return DEFAULT_GEMINI_EMBEDDING_MODEL;
  if (provider === 'deterministic') return DETERMINISTIC_EMBEDDING_MODEL;
  return '';
}

function dimensionsFor(provider: EmbeddingProviderName): number {
  if (provider === 'nvidia') return NVIDIA_EMBEDDING_DIMENSIONS;
  if (provider === 'deterministic') return boundedInteger(process.env.EMBEDDING_DIM, 64, 8, 3_072);
  return boundedInteger(process.env.EMBEDDING_DIM, GEMINI_DEFAULT_EMBEDDING_DIMENSIONS, 128, 3_072);
}

export function getEmbeddingConfiguration(): EmbeddingConfiguration {
  const provider = selectedProvider();
  if (provider === 'invalid') {
    return { provider: 'none', configured: false, model: '', dimensions: 0, batchSize: 1, maxInputChars: 0, issue: 'invalid-provider' };
  }
  if (provider === 'none') {
    return { provider: 'none', configured: false, model: '', dimensions: 0, batchSize: 1, maxInputChars: 0, issue: 'disabled' };
  }

  const model = modelFor(provider);
  const dimensions = dimensionsFor(provider);
  const batchSize = boundedInteger(process.env.EMBEDDING_BATCH_SIZE, 32, 1, 96);
  const maxInputChars = Math.floor(PROVIDER_INPUT_TOKENS[provider] * 3.5);

  if (!MODEL_NAME_RE.test(model)) {
    return { provider, configured: false, model, dimensions, batchSize, maxInputChars, issue: 'invalid-model' };
  }
  if (!Number.isInteger(dimensions) || dimensions < 8) {
    return { provider, configured: false, model, dimensions, batchSize, maxInputChars, issue: 'invalid-dimensions' };
  }

  const hasKey = provider === 'deterministic'
    || (provider === 'nvidia' ? Boolean(process.env.NVIDIA_API_KEY) : Boolean(process.env.GEMINI_API_KEY));

  return { provider, model, dimensions, batchSize, maxInputChars, configured: hasKey, issue: hasKey ? undefined : 'missing-key' };
}

/**
 * Yapılandırılmış modelin kimliği. Kayıtlı parçaların tazeliği buna göre
 * belirlenir: kimlik değişirse mevcut vektörler bayat sayılır.
 */
export function embeddingModelIdentity(): { model: string; dimensions: number } {
  const config = getEmbeddingConfiguration();
  return { model: `${config.provider}:${config.model}`, dimensions: config.dimensions };
}

export function isEmbeddingEnabled(): boolean {
  return getEmbeddingConfiguration().configured;
}

/**
 * Şema oluşturulurken kullanılacak vektör boyutu.
 * Gömme kapalıyken bile tablo tutarlı bir boyutla oluşturulabilsin diye
 * yapılandırılmamış durumda varsayılan Gemini boyutuna düşer.
 */
export function schemaVectorDimensions(): number {
  const config = getEmbeddingConfiguration();
  if (config.dimensions >= 8) return config.dimensions;
  return boundedInteger(process.env.EMBEDDING_DIM, GEMINI_DEFAULT_EMBEDDING_DIMENSIONS, 128, 3_072);
}

// ── Vektör yardımcıları ────────────────────────────────────────────────────

/**
 * L2 normalizasyonu. Tüm vektörler birim uzunlukta saklanır; böylece kosinüs
 * benzerliği iç çarpıma indirgenir ve pgvector `<=>` operatörüyle tutarlı
 * sonuç verir.
 */
export function normalizeVector(vector: number[]): number[] {
  let sumOfSquares = 0;
  for (const value of vector) sumOfSquares += value * value;
  if (sumOfSquares === 0) return vector.slice();
  const magnitude = Math.sqrt(sumOfSquares);
  return vector.map((value) => value / magnitude);
}

/** Kosinüs benzerliği. Farklı boyuttaki veya boş vektörler için 0 döner. */
export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftMagnitude += left[index] * left[index];
    rightMagnitude += right[index] * right[index];
  }
  if (leftMagnitude === 0 || rightMagnitude === 0) return 0;
  return dot / (Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude));
}

/** Vektörü ikili gösterime çevirir (Float32, little-endian). */
export function encodeVector(vector: number[]): Buffer {
  const buffer = Buffer.allocUnsafe(vector.length * 4);
  for (let index = 0; index < vector.length; index += 1) {
    buffer.writeFloatLE(vector[index], index * 4);
  }
  return buffer;
}

/** İkili gösterimden vektöre döner. Bozuk uzunlukta boş dizi verir. */
export function decodeVector(value: unknown): number[] {
  if (!value) return [];
  const buffer = Buffer.isBuffer(value)
    ? value
    : (value instanceof Uint8Array ? Buffer.from(value) : null);
  if (!buffer || buffer.length === 0 || buffer.length % 4 !== 0) return [];
  const vector = new Array<number>(buffer.length / 4);
  for (let index = 0; index < vector.length; index += 1) {
    vector[index] = buffer.readFloatLE(index * 4);
  }
  return vector;
}
