import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cosineSimilarity,
  embedText,
  embedTexts,
  EmbeddingError,
  embeddingModelIdentity,
  getEmbeddingConfiguration,
  isEmbeddingEnabled,
  normalizeVector
} from './embeddings';

const ENV_KEYS = [
  'EMBEDDING_PROVIDER', 'EMBEDDING_MODEL', 'EMBEDDING_DIM', 'EMBEDDING_BATCH_SIZE',
  'GEMINI_API_KEY', 'NVIDIA_API_KEY', 'EMBEDDING_MAX_RETRIES'
] as const;

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

describe('normalizeVector', () => {
  it('birim uzunluga getirir', () => {
    const normalized = normalizeVector([3, 4]);
    expect(normalized[0]).toBeCloseTo(0.6, 10);
    expect(normalized[1]).toBeCloseTo(0.8, 10);
  });

  it('sifir vektoru bozmadan doner', () => {
    expect(normalizeVector([0, 0, 0])).toEqual([0, 0, 0]);
  });
});

describe('cosineSimilarity', () => {
  it('ayni vektor icin 1 doner', () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 10);
  });

  it('dik vektorler icin 0 doner', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
  });

  it('zit vektorler icin -1 doner', () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 10);
  });

  it('farkli boyutlarda 0 doner', () => {
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
  });

  it('bos vektorde 0 doner', () => {
    expect(cosineSimilarity([], [])).toBe(0);
  });
});

describe('getEmbeddingConfiguration', () => {
  it('test ortaminda varsayilan olarak deterministik saglayiciyi secer', () => {
    const config = getEmbeddingConfiguration();
    expect(config.provider).toBe('deterministic');
    expect(config.configured).toBe(true);
  });

  it('none secildiginde kapali doner', () => {
    process.env.EMBEDDING_PROVIDER = 'none';
    const config = getEmbeddingConfiguration();
    expect(config.configured).toBe(false);
    expect(config.issue).toBe('disabled');
    expect(isEmbeddingEnabled()).toBe(false);
  });

  it('taninmayan saglayiciyi reddeder', () => {
    process.env.EMBEDDING_PROVIDER = 'openai';
    const config = getEmbeddingConfiguration();
    expect(config.configured).toBe(false);
    expect(config.issue).toBe('invalid-provider');
  });

  it('anahtarsiz gemini icin missing-key bildirir', () => {
    process.env.EMBEDDING_PROVIDER = 'gemini';
    const config = getEmbeddingConfiguration();
    expect(config.provider).toBe('gemini');
    expect(config.configured).toBe(false);
    expect(config.issue).toBe('missing-key');
  });

  it('gecersiz model adini reddeder', () => {
    process.env.EMBEDDING_PROVIDER = 'gemini';
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.EMBEDDING_MODEL = 'model adi bosluklu!';
    expect(getEmbeddingConfiguration().issue).toBe('invalid-model');
  });

  it('nvidia boyutu sabit 1024 tutar', () => {
    process.env.EMBEDDING_PROVIDER = 'nvidia';
    process.env.NVIDIA_API_KEY = 'test-key';
    process.env.EMBEDDING_DIM = '256';
    expect(getEmbeddingConfiguration().dimensions).toBe(1_024);
  });

  it('gemini boyutunu izin verilen araliga sikistirir', () => {
    process.env.EMBEDDING_PROVIDER = 'gemini';
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.EMBEDDING_DIM = '99999';
    expect(getEmbeddingConfiguration().dimensions).toBe(3_072);
  });

  it('model kimligi saglayici ve modeli birlikte tasir', () => {
    const identity = embeddingModelIdentity();
    expect(identity.model).toMatch(/^deterministic:/);
    expect(identity.dimensions).toBeGreaterThan(0);
  });
});

describe('embedTexts (deterministik saglayici)', () => {
  it('girdi sirasini korur ve dogru boyutta vektor uretir', async () => {
    const result = await embedTexts(['odeme kosullari', 'teslimat suresi', 'garanti kapsami'], 'passage');
    expect(result.vectors).toHaveLength(3);
    expect(result.provider).toBe('deterministic');
    for (const vector of result.vectors) {
      expect(vector).toHaveLength(result.dimensions);
    }
  });

  it('ayni metin icin ayni vektoru uretir', async () => {
    const first = await embedText('sozlesme feshi kosullari', 'passage');
    const second = await embedText('sozlesme feshi kosullari', 'passage');
    expect(cosineSimilarity(first, second)).toBeCloseTo(1, 10);
  });

  it('vektorler birim uzunluktadir', async () => {
    const vector = await embedText('kurumsal veri yonetimi', 'passage');
    const magnitude = Math.sqrt(vector.reduce((total, value) => total + value * value, 0));
    expect(magnitude).toBeCloseTo(1, 6);
  });

  it('ortak kelimeleri olan metinler alakasiz metinlerden daha benzerdir', async () => {
    const query = await embedText('odeme kosullari ve vade farki', 'query');
    const related = await embedText('odeme kosullari faturada belirtilen vade farki ile uygulanir', 'passage');
    const unrelated = await embedText('kargo tasima sigortasi hasar bildirimi formu', 'passage');
    expect(cosineSimilarity(query, related)).toBeGreaterThan(cosineSimilarity(query, unrelated));
  });

  it('bos girdi listesinde bos sonuc doner', async () => {
    const result = await embedTexts([], 'passage');
    expect(result.vectors).toEqual([]);
    expect(result.usage.inputTokens).toBe(0);
  });

  it('bos metni reddeder', async () => {
    await expect(embedTexts(['gecerli metin', '   '], 'passage')).rejects.toBeInstanceOf(EmbeddingError);
  });

  it('toplu sinirdan buyuk listeyi gruplara bolerek isler', async () => {
    process.env.EMBEDDING_PROVIDER = 'deterministic';
    process.env.EMBEDDING_BATCH_SIZE = '2';
    const texts = Array.from({ length: 7 }, (_, index) => `madde ${index} icerigi`);
    const result = await embedTexts(texts, 'passage');
    expect(result.vectors).toHaveLength(7);
  });

  it('kullanim muhasebesi token sayisi uretir', async () => {
    const result = await embedTexts(['uzunca bir dokuman parcasi metni'], 'passage');
    expect(result.usage.inputTokens).toBeGreaterThan(0);
    expect(result.usage.estimated).toBe(true);
  });
});

describe('embedTexts (yapilandirilmamis)', () => {
  it('kapali saglayicida acik hata verir', async () => {
    process.env.EMBEDDING_PROVIDER = 'none';
    await expect(embedTexts(['metin'], 'passage')).rejects.toMatchObject({ code: 'EMBEDDING_NOT_CONFIGURED' });
  });
});

describe('embedTexts (nvidia)', () => {
  it('input_type ve model alanlarini gonderir ve sirayi index alanina gore duzeltir', async () => {
    process.env.EMBEDDING_PROVIDER = 'nvidia';
    process.env.NVIDIA_API_KEY = 'test-key';

    const dimensions = 1_024;
    const first = Array.from({ length: dimensions }, (_, index) => (index === 0 ? 1 : 0));
    const second = Array.from({ length: dimensions }, (_, index) => (index === 1 ? 1 : 0));

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: [{ index: 1, embedding: second }, { index: 0, embedding: first }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ));

    const result = await embedTexts(['ilk metin', 'ikinci metin'], 'query');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body.input_type).toBe('query');
    expect(body.model).toBe('nvidia/nv-embedqa-e5-v5');
    expect(body.input).toEqual(['ilk metin', 'ikinci metin']);
    expect(result.vectors[0][0]).toBeCloseTo(1, 6);
    expect(result.vectors[1][1]).toBeCloseTo(1, 6);
  });

  it('boyut uyusmazliginda hata verir', async () => {
    process.env.EMBEDDING_PROVIDER = 'nvidia';
    process.env.NVIDIA_API_KEY = 'test-key';
    process.env.EMBEDDING_MAX_RETRIES = '0';

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3] }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ));

    await expect(embedTexts(['metin'], 'passage')).rejects.toMatchObject({ code: 'EMBEDDING_DIMENSION_MISMATCH' });
  });

  it('hiz siniri yanitini ayri kodla bildirir', async () => {
    process.env.EMBEDDING_PROVIDER = 'nvidia';
    process.env.NVIDIA_API_KEY = 'test-key';
    process.env.EMBEDDING_MAX_RETRIES = '0';

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 429 }));

    await expect(embedTexts(['metin'], 'passage')).rejects.toMatchObject({ code: 'EMBEDDING_RATE_LIMITED' });
  });
});
