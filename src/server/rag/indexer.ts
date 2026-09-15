import { database } from '../../lib/database';
import { resolveOrganizationScope } from '../../lib/db';
import { embeddingModelIdentity, isEmbeddingEnabled } from '../../lib/embeddingConfig';
import { replaceDocumentChunks, StoredChunkInput } from '../../lib/documentChunksDb';
import logger from '../../lib/logger';
import { recordAiProviderUsage } from '../../lib/saasDb';
import { embedTexts } from '../ai/embeddings';
import { chunkDocument, DEFAULT_CHUNK_OPTIONS } from './chunker';

/**
 * Doküman indeksleme.
 *
 * Akış: parçala → (gömme açıksa) toplu vektörle → `document_chunks`'a yaz →
 * `user_documents` durum alanlarını güncelle.
 *
 * İki tasarım kararı önemlidir:
 *
 * 1. **Gömme başarısız olsa bile parçalar yazılır.** Parçalar aramanın
 *    temelidir; vektör yalnızca sıralamayı iyileştirir. Sağlayıcı ulaşılamaz
 *    olduğunda sistem kelime aramasıyla çalışmaya devam eder (fail-open).
 *    Bu bir güvenlik sınırı değil, kalite katmanıdır.
 *
 * 2. **Model kimliği her parçaya yazılır.** Model veya boyut değişirse eski
 *    vektörler karşılaştırılabilir olmaktan çıkar; aramaya girmemeleri
 *    sessizce yanlış sonuç üretmelerinden iyidir.
 */

export type IndexStatus = 'indexed' | 'partial' | 'failed';

export interface IndexResult {
  documentId: number;
  status: IndexStatus;
  chunkCount: number;
  embeddedCount: number;
  embeddingModel: string;
  error?: string;
}

function chunkOptionsFromEnv() {
  const bounded = (value: string | undefined, fallback: number, min: number, max: number) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed)) return fallback;
    return Math.max(min, Math.min(parsed, max));
  };
  const maxChars = bounded(process.env.RAG_CHUNK_CHARS, DEFAULT_CHUNK_OPTIONS.maxChars, 200, 4_000);
  const overlapChars = bounded(process.env.RAG_CHUNK_OVERLAP_CHARS, DEFAULT_CHUNK_OPTIONS.overlapChars, 0, maxChars - 1);
  return { maxChars, overlapChars };
}

async function updateDocumentIndexState(
  organizationId: string,
  documentId: number,
  fields: { status: string; chunksCount: number; embeddingModel: string | null; error: string | null }
): Promise<void> {
  await database.tenantTransaction(organizationId, (transaction) => transaction.run(
    `UPDATE user_documents
     SET status = ?, chunks_count = ?, embedding_model = ?, index_error = ?, indexed_at = CURRENT_TIMESTAMP
     WHERE organization_id = ? AND id = ?`,
    [fields.status, fields.chunksCount, fields.embeddingModel, fields.error, organizationId, documentId]
  ));
}

/**
 * Bir dokümanı parçalayıp indeksler. Mevcut parçalar tamamen değiştirilir.
 * Çağıran tarafın beklememesi gerekiyorsa `indexDocumentInBackground` kullanın.
 */
export async function indexDocument(
  scope: string,
  documentId: number,
  content: string,
  actorEmail: string
): Promise<IndexResult> {
  const organizationId = await resolveOrganizationScope(scope);
  const identity = embeddingModelIdentity();
  const chunks = chunkDocument(content, chunkOptionsFromEnv());

  if (chunks.length === 0) {
    await replaceDocumentChunks(organizationId, documentId, [], 'none', 0);
    await updateDocumentIndexState(organizationId, documentId, {
      status: 'failed', chunksCount: 0, embeddingModel: null, error: 'Dokümanda indekslenebilir metin bulunamadı.'
    });
    return { documentId, status: 'failed', chunkCount: 0, embeddedCount: 0, embeddingModel: 'none', error: 'EMPTY_DOCUMENT' };
  }

  let vectors: Array<number[] | null> = chunks.map(() => null);
  let embeddingModel = 'none';
  let embeddingDim = 0;
  let embeddingError: string | null = null;

  if (isEmbeddingEnabled()) {
    try {
      const result = await embedTexts(chunks.map((chunk) => chunk.content), 'passage');
      vectors = result.vectors;
      embeddingModel = identity.model;
      embeddingDim = result.dimensions;
      // Kullanım kaydı bilgi amaçlıdır; yazılamaması indekslemeyi durdurmaz.
      await recordAiProviderUsage({
        organizationId,
        email: actorEmail,
        requestKind: 'embedding',
        provider: result.provider,
        model: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: 0,
        costMicroUsd: result.usage.costMicroUsd,
        estimated: result.usage.estimated
      }).catch((error) => logger.warn('Gömme kullanım kaydı yazılamadı.', { error }));
    } catch (error) {
      embeddingError = error instanceof Error ? error.message : 'Gömme üretilemedi.';
      logger.warn('Doküman gömmesi üretilemedi; kelime aramasıyla devam ediliyor.', {
        documentId, organizationId, error
      });
    }
  }

  const stored: StoredChunkInput[] = chunks.map((chunk, index) => ({
    chunkIndex: chunk.index,
    content: chunk.content,
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
    tokenEstimate: chunk.tokenEstimate,
    embedding: vectors[index] ?? null
  }));

  await replaceDocumentChunks(organizationId, documentId, stored, embeddingModel, embeddingDim);

  const embeddedCount = stored.filter((chunk) => chunk.embedding).length;
  const status: IndexStatus = embeddedCount === stored.length && embeddedCount > 0 ? 'indexed' : 'partial';

  await updateDocumentIndexState(organizationId, documentId, {
    status,
    chunksCount: stored.length,
    embeddingModel: embeddedCount > 0 ? embeddingModel : null,
    error: embeddingError
  });

  return {
    documentId,
    status,
    chunkCount: stored.length,
    embeddedCount,
    embeddingModel,
    error: embeddingError || undefined
  };
}

/**
 * İndekslemeyi istek yanıtını bloke etmeden çalıştırır.
 * Hatalar yutulmaz; `user_documents.index_error` alanına yazılır ve loglanır.
 */
export function indexDocumentInBackground(
  scope: string,
  documentId: number,
  content: string,
  actorEmail: string
): void {
  void indexDocument(scope, documentId, content, actorEmail).catch(async (error) => {
    logger.error('Doküman indeksleme başarısız.', { documentId, error });
    try {
      const organizationId = await resolveOrganizationScope(scope);
      await updateDocumentIndexState(organizationId, documentId, {
        status: 'failed',
        chunksCount: 0,
        embeddingModel: null,
        error: error instanceof Error ? error.message.slice(0, 500) : 'Bilinmeyen indeksleme hatası.'
      });
    } catch (updateError) {
      logger.error('İndeksleme hata durumu yazılamadı.', { documentId, error: updateError });
    }
  });
}
