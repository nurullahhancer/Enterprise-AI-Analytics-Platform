import {
  listChunksForKeywordSearch,
  ScoredChunk,
  searchChunksByVector,
  StoredChunk
} from '../../lib/documentChunksDb';
import { embeddingModelIdentity, isEmbeddingEnabled } from '../../lib/embeddingConfig';
import logger from '../../lib/logger';
import { embedText } from '../ai/embeddings';

/**
 * Hibrit geri getirme (retrieval).
 *
 * Salt vektör araması özel isimlerde, madde numaralarında ve kod
 * referanslarında zayıf kalır; salt kelime araması ise eş anlamlıyı kaçırır.
 * Bu yüzden iki sıralama Reciprocal Rank Fusion ile birleştirilir.
 *
 * Gömme kapalı veya başarısız olduğunda sistem tamamen kelime ayağıyla
 * çalışmaya devam eder — RAG hiçbir koşulda tümden devre dışı kalmaz.
 */

export interface RetrievedChunk {
  /** Prompt içinde kullanılacak kısa alıntı etiketi: K1, K2, ... */
  tag: string;
  chunkId: number;
  documentId: number;
  filename: string;
  chunkIndex: number;
  charStart: number;
  charEnd: number;
  content: string;
  similarity: number;
  keywordScore: number;
  score: number;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  mode: 'hybrid' | 'keyword';
  /** Aday havuzunun büyüklüğü; eşik altında eleme olup olmadığını anlatır. */
  candidateCount: number;
  /** Gömme denendi ama başarısız olduysa doldurulur. */
  degradedReason?: string;
}

export interface RetrievalOptions {
  topK?: number;
  minSimilarity?: number;
  maxPerDocument?: number;
  keywordScanLimit?: number;
  maxContextChars?: number;
}

const RRF_CONSTANT = 60;

function boundedNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

export function resolveRetrievalOptions(options: RetrievalOptions = {}): Required<RetrievalOptions> {
  return {
    topK: options.topK ?? boundedInteger(process.env.RAG_TOP_K, 8, 1, 40),
    minSimilarity: options.minSimilarity ?? boundedNumber(process.env.RAG_MIN_SIMILARITY, 0.35, -1, 1),
    maxPerDocument: options.maxPerDocument ?? boundedInteger(process.env.RAG_MAX_CHUNKS_PER_DOCUMENT, 3, 1, 40),
    keywordScanLimit: options.keywordScanLimit ?? boundedInteger(process.env.RAG_KEYWORD_SCAN_LIMIT, 5_000, 100, 20_000),
    maxContextChars: options.maxContextChars ?? boundedInteger(process.env.MAX_RAG_CONTEXT_CHARS, 40_000, 1_000, 100_000)
  };
}

/** Türkçe duyarlı sözcük ayrıştırma. */
export function tokenize(text: string): string[] {
  return text
    .toLocaleLowerCase('tr-TR')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length >= 3);
}

/**
 * Çekim ekleri yüzünden birebir eşleşmeyen sözcükleri yakalar:
 * "sözleşmede" ile "sözleşme" eşleşir, "kargo" ile "karga" eşleşmez.
 */
function tokensMatch(queryToken: string, documentToken: string): boolean {
  if (queryToken === documentToken) return true;
  const shorter = queryToken.length <= documentToken.length ? queryToken : documentToken;
  const longer = shorter === queryToken ? documentToken : queryToken;
  if (shorter.length < 4) return false;
  if (!longer.startsWith(shorter)) return false;
  // Ek uzunluğu makul olmalı; "kar" ile "karşılaştırma" eşleşmesin.
  return longer.length - shorter.length <= 4;
}

interface KeywordScored {
  chunk: StoredChunk & { filename: string };
  score: number;
}

/**
 * IDF ağırlıklı kelime skoru.
 * Nadir sözcükler (ör. bir madde numarası) sık sözcüklerden ağır basar; eski
 * uygulamadaki "kaç terim geçiyor" sayımının ana zaafı buydu.
 */
export function scoreByKeywords(
  chunks: Array<StoredChunk & { filename: string }>,
  question: string
): KeywordScored[] {
  const queryTokens = Array.from(new Set(tokenize(question)));
  if (queryTokens.length === 0 || chunks.length === 0) return [];

  const chunkTokens = chunks.map((chunk) => new Set(tokenize(chunk.content)));
  const documentFrequency = new Map<string, number>();
  for (const token of queryTokens) {
    let frequency = 0;
    for (const tokens of chunkTokens) {
      for (const candidate of tokens) {
        if (tokensMatch(token, candidate)) { frequency += 1; break; }
      }
    }
    documentFrequency.set(token, frequency);
  }

  const total = chunks.length;
  const maximumScore = queryTokens.reduce(
    (sum, token) => sum + Math.log(1 + total / Math.max(1, documentFrequency.get(token) || 0)),
    0
  );

  return chunks.map((chunk, index) => {
    let score = 0;
    for (const token of queryTokens) {
      const frequency = documentFrequency.get(token) || 0;
      if (frequency === 0) continue;
      for (const candidate of chunkTokens[index]) {
        if (tokensMatch(token, candidate)) {
          score += Math.log(1 + total / frequency);
          break;
        }
      }
    }
    return { chunk, score: maximumScore > 0 ? score / maximumScore : 0 };
  }).filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score);
}

/** Reciprocal Rank Fusion: sıra tabanlıdır, skor ölçekleri farklı olsa da çalışır. */
function reciprocalRank(rank: number): number {
  return 1 / (RRF_CONSTANT + rank + 1);
}

export async function retrieveRelevantChunks(
  scope: string,
  question: string,
  options: RetrievalOptions = {}
): Promise<RetrievalResult> {
  const settings = resolveRetrievalOptions(options);
  const identity = embeddingModelIdentity();

  const keywordCandidates = await listChunksForKeywordSearch(scope, settings.keywordScanLimit);
  const keywordRanked = scoreByKeywords(keywordCandidates, question);

  let vectorRanked: ScoredChunk[] = [];
  let degradedReason: string | undefined;

  if (isEmbeddingEnabled()) {
    try {
      const queryVector = await embedText(question, 'query');
      vectorRanked = await searchChunksByVector(scope, queryVector, identity.model, settings.topK * 4);
      vectorRanked = vectorRanked.filter((chunk) => chunk.similarity >= settings.minSimilarity);
    } catch (error) {
      degradedReason = error instanceof Error ? error.message : 'Gömme araması yapılamadı.';
      logger.warn('Vektör araması başarısız; kelime aramasına düşüldü.', { error });
    }
  }

  const merged = new Map<number, RetrievedChunk>();

  vectorRanked.forEach((chunk, rank) => {
    merged.set(chunk.id, {
      tag: '',
      chunkId: chunk.id,
      documentId: chunk.documentId,
      filename: chunk.filename,
      chunkIndex: chunk.chunkIndex,
      charStart: chunk.charStart,
      charEnd: chunk.charEnd,
      content: chunk.content,
      similarity: chunk.similarity,
      keywordScore: 0,
      score: reciprocalRank(rank)
    });
  });

  keywordRanked.forEach((item, rank) => {
    const existing = merged.get(item.chunk.id);
    if (existing) {
      existing.keywordScore = item.score;
      existing.score += reciprocalRank(rank);
      return;
    }
    merged.set(item.chunk.id, {
      tag: '',
      chunkId: item.chunk.id,
      documentId: item.chunk.documentId,
      filename: item.chunk.filename,
      chunkIndex: item.chunk.chunkIndex,
      charStart: item.chunk.charStart,
      charEnd: item.chunk.charEnd,
      content: item.chunk.content,
      similarity: 0,
      keywordScore: item.score,
      score: reciprocalRank(rank)
    });
  });

  const candidates = [...merged.values()].sort((left, right) => (
    right.score - left.score
    || right.similarity - left.similarity
    || left.documentId - right.documentId
    || left.chunkIndex - right.chunkIndex
  ));

  // Tek bir dokümanın bağlamı ele geçirmesini engelle.
  const perDocument = new Map<number, number>();
  const selected: RetrievedChunk[] = [];
  let usedChars = 0;
  for (const candidate of candidates) {
    if (selected.length >= settings.topK) break;
    const used = perDocument.get(candidate.documentId) || 0;
    if (used >= settings.maxPerDocument) continue;
    if (usedChars + candidate.content.length > settings.maxContextChars) continue;
    perDocument.set(candidate.documentId, used + 1);
    usedChars += candidate.content.length;
    selected.push(candidate);
  }

  selected.forEach((chunk, index) => { chunk.tag = `K${index + 1}`; });

  return {
    chunks: selected,
    mode: vectorRanked.length > 0 ? 'hybrid' : 'keyword',
    candidateCount: candidates.length,
    degradedReason
  };
}

/** Prompt'a gömülecek kaynak bloğu. Etiketler kısa tutulur (token tasarrufu). */
export const NO_MATCHING_SOURCE = 'SORUYLA_ESLESEN_KAYNAK_YOK';

export function buildContextBlock(chunks: RetrievedChunk[]): string {
  if (chunks.length === 0) return NO_MATCHING_SOURCE;
  return chunks
    .map((chunk) => `[${chunk.tag}] ${chunk.filename} — parça ${chunk.chunkIndex + 1}\n${chunk.content}`)
    .join('\n\n');
}

/** İstemciye gönderilecek, prompt'tan bağımsız alıntı listesi. */
export function toSourceReferences(chunks: RetrievedChunk[]) {
  return chunks.map((chunk) => ({
    tag: chunk.tag,
    documentId: chunk.documentId,
    filename: chunk.filename,
    chunkIndex: chunk.chunkIndex,
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
    similarity: Number(chunk.similarity.toFixed(4)),
    keywordScore: Number(chunk.keywordScore.toFixed(4)),
    preview: chunk.content.length > 320 ? `${chunk.content.slice(0, 320)}…` : chunk.content
  }));
}
