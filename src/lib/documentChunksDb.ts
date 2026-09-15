import { database, QueryExecutor } from './database';
import { decryptDatasetContent, encryptDatasetContent } from './datasetEncryption';
import { resolveOrganizationScope } from './db';
import { decodeVector, encodeVector } from './embeddingConfig';
import { getEmbeddingStorageMode } from './schema';

/**
 * `document_chunks` tablosunun veri erişim katmanı.
 *
 * İki saklama biçimini de destekler:
 * - `vector`  → PostgreSQL + pgvector. Benzerlik araması `<=>` operatörüyle
 *               veri tabanında yapılır, HNSW indeksi kullanılır.
 * - `binary`  → SQLite (BLOB) veya pgvector'sız PostgreSQL (BYTEA). Vektörler
 *               ham olarak okunur, benzerlik uygulama tarafında hesaplanır.
 *
 * Her sorgu `tenantTransaction` içinde çalışır; PostgreSQL tarafında forced RLS
 * bu bağlamı zorunlu kılar, uygulama tarafındaki `organization_id` filtresi ise
 * SQLite için aynı sınırı sağlar.
 */

export interface StoredChunkInput {
  chunkIndex: number;
  content: string;
  charStart: number;
  charEnd: number;
  tokenEstimate: number;
  embedding: number[] | null;
}

export interface StoredChunk {
  id: number;
  documentId: number;
  chunkIndex: number;
  content: string;
  charStart: number;
  charEnd: number;
  tokenEstimate: number;
  embeddingModel: string;
  embeddingDim: number;
}

export interface ScoredChunk extends StoredChunk {
  filename: string;
  similarity: number;
}

interface ChunkRow {
  id: string | number;
  document_id: string | number;
  chunk_index: string | number;
  content: string;
  char_start: string | number;
  char_end: string | number;
  token_estimate: string | number;
  embedding_model: string;
  embedding_dim: string | number;
  filename?: string;
  embedding?: unknown;
  distance?: string | number;
}

function toStoredChunk(row: ChunkRow): StoredChunk {
  return {
    id: Number(row.id),
    documentId: Number(row.document_id),
    chunkIndex: Number(row.chunk_index),
    // TEK COZME NOKTASI: butun parca okumalari bu esleyiciden gecer.
    content: decryptDatasetContent(String(row.content)),
    charStart: Number(row.char_start),
    charEnd: Number(row.char_end),
    tokenEstimate: Number(row.token_estimate),
    embeddingModel: String(row.embedding_model),
    embeddingDim: Number(row.embedding_dim)
  };
}

/** pgvector metin gösterimi: `[0.1,0.2,...]`. */
function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(',')}]`;
}

function parseVectorLiteral(value: unknown): number[] {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value !== 'string' || value.length < 2) return [];
  const inner = value.slice(1, -1);
  if (!inner) return [];
  return inner.split(',').map(Number);
}

function encodeEmbedding(vector: number[] | null): unknown {
  if (!vector || vector.length === 0) return null;
  return getEmbeddingStorageMode() === 'vector' ? toVectorLiteral(vector) : encodeVector(vector);
}

export function decodeEmbedding(value: unknown): number[] {
  if (value === null || value === undefined) return [];
  return getEmbeddingStorageMode() === 'vector' ? parseVectorLiteral(value) : decodeVector(value);
}

async function replaceChunksInTransaction(
  transaction: QueryExecutor,
  organizationId: string,
  documentId: number,
  chunks: StoredChunkInput[],
  embeddingModel: string,
  embeddingDim: number
): Promise<number> {
  await transaction.run(
    'DELETE FROM document_chunks WHERE organization_id = ? AND document_id = ?',
    [organizationId, documentId]
  );
  for (const chunk of chunks) {
    await transaction.run(
      `INSERT INTO document_chunks
         (organization_id, document_id, chunk_index, content, char_start, char_end,
          token_estimate, embedding_model, embedding_dim, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        organizationId, documentId, chunk.chunkIndex, encryptDatasetContent(chunk.content),
        chunk.charStart, chunk.charEnd, chunk.tokenEstimate,
        embeddingModel, chunk.embedding ? embeddingDim : 0,
        encodeEmbedding(chunk.embedding)
      ]
    );
  }
  return chunks.length;
}

/**
 * Bir dokümanın parçalarını bütünüyle değiştirir.
 * Yeniden indeksleme her zaman "sil ve yaz" biçiminde olur; böylece yarım
 * kalmış eski parçalar aramaya karışmaz.
 */
export async function replaceDocumentChunks(
  scope: string,
  documentId: number,
  chunks: StoredChunkInput[],
  embeddingModel: string,
  embeddingDim: number
): Promise<number> {
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, (transaction) => replaceChunksInTransaction(
    transaction, organizationId, documentId, chunks, embeddingModel, embeddingDim
  ));
}

export async function deleteDocumentChunks(scope: string, documentId: number): Promise<number> {
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => (
    await transaction.run(
      'DELETE FROM document_chunks WHERE organization_id = ? AND document_id = ?',
      [organizationId, documentId]
    )
  ).changes);
}

export async function countDocumentChunks(scope: string, embeddingModel?: string): Promise<number> {
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => {
    const row = embeddingModel
      ? await transaction.get<{ total: string | number }>(
        'SELECT COUNT(*) AS total FROM document_chunks WHERE organization_id = ? AND embedding_model = ?',
        [organizationId, embeddingModel]
      )
      : await transaction.get<{ total: string | number }>(
        'SELECT COUNT(*) AS total FROM document_chunks WHERE organization_id = ?',
        [organizationId]
      );
    return Number(row?.total || 0);
  });
}

/** Parçaları olan doküman kimlikleri; backfill script'i bunlarla ilerler. */
export async function listIndexedDocumentIds(scope: string, embeddingModel: string): Promise<number[]> {
  const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => {
    const rows = await transaction.all<{ document_id: string | number }>(
      `SELECT DISTINCT document_id FROM document_chunks
       WHERE organization_id = ? AND embedding_model = ? AND embedding_dim > 0`,
      [organizationId, embeddingModel]
    );
    return rows.map((row) => Number(row.document_id));
  });
}

/**
 * Vektör benzerliğine göre en yakın parçaları getirir.
 *
 * `embeddingModel` filtresi kritiktir: model veya boyut değiştiğinde eski
 * vektörler artık karşılaştırılabilir değildir ve sessizce yanlış sonuç
 * üretmek yerine aramaya hiç girmezler.
 */
export async function searchChunksByVector(
  scope: string,
  queryVector: number[],
  embeddingModel: string,
  limit: number
): Promise<ScoredChunk[]> {
  if (queryVector.length === 0 || limit <= 0) return [];
  const organizationId = await resolveOrganizationScope(scope);
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 200));

  return database.tenantTransaction(organizationId, async (transaction) => {
    if (getEmbeddingStorageMode() === 'vector' && transaction.dialect === 'postgres') {
      const rows = await transaction.all<ChunkRow>(
        `SELECT c.id, c.document_id, c.chunk_index, c.content, c.char_start, c.char_end,
                c.token_estimate, c.embedding_model, c.embedding_dim, d.filename,
                (c.embedding <=> ?::vector) AS distance
         FROM document_chunks c
         JOIN user_documents d ON d.id = c.document_id
         WHERE c.organization_id = ? AND c.embedding_model = ? AND c.embedding IS NOT NULL
         ORDER BY c.embedding <=> ?::vector
         LIMIT ?`,
        [toVectorLiteral(queryVector), organizationId, embeddingModel, toVectorLiteral(queryVector), boundedLimit]
      );
      return rows.map((row) => ({
        ...toStoredChunk(row),
        filename: String(row.filename || 'belge'),
        // Birim vektörlerde kosinüs mesafesi = 1 - benzerlik.
        similarity: 1 - Number(row.distance ?? 1)
      }));
    }

    // İkili saklama: organizasyon kapsamındaki vektörler okunur ve benzerlik
    // uygulama tarafında hesaplanır.
    const rows = await transaction.all<ChunkRow>(
      `SELECT c.id, c.document_id, c.chunk_index, c.content, c.char_start, c.char_end,
              c.token_estimate, c.embedding_model, c.embedding_dim, c.embedding, d.filename
       FROM document_chunks c
       JOIN user_documents d ON d.id = c.document_id
       WHERE c.organization_id = ? AND c.embedding_model = ? AND c.embedding IS NOT NULL`,
      [organizationId, embeddingModel]
    );
    return rows.map((row) => ({
      row,
      vector: decodeEmbedding(row.embedding)
    })).filter((item) => item.vector.length === queryVector.length)
      .map((item) => ({
        ...toStoredChunk(item.row),
        filename: String(item.row.filename || 'belge'),
        similarity: dotProduct(item.vector, queryVector)
      }))
      .sort((left, right) => right.similarity - left.similarity)
      .slice(0, boundedLimit);
  });
}

/**
 * Kelime tabanlı arama için organizasyonun tüm parçalarını getirir.
 * Gömme kapalıyken tek geri getirme yolu budur; açıkken hibrit skorun kelime
 * ayağını besler.
 */
export async function listChunksForKeywordSearch(scope: string, limit: number): Promise<Array<StoredChunk & { filename: string }>> {
  const organizationId = await resolveOrganizationScope(scope);
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 20_000));
  return database.tenantTransaction(organizationId, async (transaction) => {
    const rows = await transaction.all<ChunkRow>(
      `SELECT c.id, c.document_id, c.chunk_index, c.content, c.char_start, c.char_end,
              c.token_estimate, c.embedding_model, c.embedding_dim, d.filename
       FROM document_chunks c
       JOIN user_documents d ON d.id = c.document_id
       WHERE c.organization_id = ?
       ORDER BY c.document_id DESC, c.chunk_index ASC
       LIMIT ?`,
      [organizationId, boundedLimit]
    );
    return rows.map((row) => ({ ...toStoredChunk(row), filename: String(row.filename || 'belge') }));
  });
}

/** Birim vektörlerde kosinüs benzerliği iç çarpıma eşittir. */
function dotProduct(left: number[], right: number[]): number {
  let total = 0;
  for (let index = 0; index < left.length; index += 1) total += left[index] * right[index];
  return total;
}
