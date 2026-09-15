import crypto from 'node:crypto';
import { embeddingModelIdentity, getEmbeddingConfiguration, isEmbeddingEnabled } from '../../lib/embeddingConfig';
import { getFeedbackTopicDiscovery, saveFeedbackTopicDiscovery } from '../../lib/feedbackTopicDb';
import logger from '../../lib/logger';
import { recordAiProviderUsage } from '../../lib/saasDb';
import { cosineSimilarity, embedTexts, normalizeVector } from '../ai/embeddings';
import { columnToDates, normalizeLabel, parseCsvShared } from '../ml/parser';
import { semanticColumnIndexOrFallback } from './semanticMapper';
import { normalizeTurkishReview } from './turkishSentiment';
import type { SemanticColumnMapping } from './types';

export interface EmbeddingTopicCluster {
  id: string;
  label: string;
  keywords: string[];
  mentions: number;
  sharePct: number;
  cohesion: number;
  previousPeriod?: string;
  currentPeriod?: string;
  rateChangePctPoints?: number;
}

export interface EmbeddingTopicDiscovery {
  status: 'ready' | 'unavailable' | 'failed' | 'insufficient_data';
  method: 'embedding_online_centroid_clustering';
  embeddingModel: string | null;
  sampleSize: number;
  clusters: EmbeddingTopicCluster[];
  persisted: boolean;
  reason?: string;
  limitations: string[];
}

interface EmbeddedDocument { text: string; vector: number[]; period: string | null }

const STOPWORDS = new Set([
  'icin', 'ama', 'fakat', 'ancak', 'cok', 'bir', 'bu', 've', 'ile', 'gibi', 'daha', 'degil', 'olan', 'olarak',
  'urun', 'siparis', 'the', 'and', 'for', 'that', 'this', 'was', 'were', 'have', 'has', 'very'
]);

function topicTerms(texts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const text of texts) {
    const terms = new Set(normalizeTurkishReview(text).match(/[a-z0-9]{4,}/g) ?? []);
    for (const term of terms) if (!STOPWORDS.has(term)) counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 4)
    .map(([term]) => term);
}

export function clusterEmbeddedFeedback(documents: EmbeddedDocument[], threshold = 0.58): EmbeddingTopicCluster[] {
  const ordered = [...documents].sort((left, right) => crypto.createHash('sha256').update(left.text).digest('hex')
    .localeCompare(crypto.createHash('sha256').update(right.text).digest('hex')));
  const clusters: Array<{ centroid: number[]; documents: EmbeddedDocument[] }> = [];
  for (const document of ordered) {
    let bestIndex = -1;
    let bestSimilarity = -1;
    clusters.forEach((cluster, index) => {
      const similarity = cosineSimilarity(document.vector, cluster.centroid);
      if (similarity > bestSimilarity) { bestIndex = index; bestSimilarity = similarity; }
    });
    if (bestIndex < 0 || bestSimilarity < threshold) {
      if (clusters.length < 30) clusters.push({ centroid: document.vector, documents: [document] });
      else clusters[clusters.length - 1].documents.push(document);
      continue;
    }
    const cluster = clusters[bestIndex];
    cluster.documents.push(document);
    cluster.centroid = normalizeVector(cluster.centroid.map((value, index) =>
      (value * (cluster.documents.length - 1) + document.vector[index]) / cluster.documents.length));
  }

  const periods = [...new Set(documents.map((item) => item.period).filter((item): item is string => Boolean(item)))].sort();
  const [previousPeriod, currentPeriod] = periods.length >= 2 ? periods.slice(-2) : [undefined, undefined];
  const periodTotals = new Map<string, number>();
  for (const item of documents) if (item.period) periodTotals.set(item.period, (periodTotals.get(item.period) ?? 0) + 1);

  return clusters
    .filter((cluster) => cluster.documents.length >= 2)
    .map((cluster, index) => {
      const keywords = topicTerms(cluster.documents.map((item) => item.text));
      const cohesion = cluster.documents.reduce((sum, item) => sum + cosineSimilarity(item.vector, cluster.centroid), 0) / cluster.documents.length;
      let rateChangePctPoints: number | undefined;
      if (previousPeriod && currentPeriod) {
        const previousCount = cluster.documents.filter((item) => item.period === previousPeriod).length;
        const currentCount = cluster.documents.filter((item) => item.period === currentPeriod).length;
        const previousRate = previousCount / Math.max(1, periodTotals.get(previousPeriod) ?? 0) * 100;
        const currentRate = currentCount / Math.max(1, periodTotals.get(currentPeriod) ?? 0) * 100;
        rateChangePctPoints = Math.round((currentRate - previousRate) * 10) / 10;
      }
      return {
        id: `embedding-topic-${index + 1}`,
        label: keywords.length > 0 ? keywords.join(' · ') : `Anlamsal konu ${index + 1}`,
        keywords,
        mentions: cluster.documents.length,
        sharePct: Math.round(cluster.documents.length / documents.length * 1_000) / 10,
        cohesion: Math.round(cohesion * 1_000) / 1_000,
        ...(previousPeriod && currentPeriod ? { previousPeriod, currentPeriod, rateChangePctPoints } : {})
      };
    })
    .sort((left, right) => right.mentions - left.mentions || right.cohesion - left.cohesion)
    .slice(0, 12);
}

export async function discoverFeedbackTopics(options: {
  organizationId: string;
  datasetId: string;
  actorEmail: string;
  fileContent: string;
  semanticMapping?: SemanticColumnMapping;
}): Promise<EmbeddingTopicDiscovery> {
  const identity = embeddingModelIdentity();
  const base = {
    method: 'embedding_online_centroid_clustering' as const,
    embeddingModel: isEmbeddingEnabled() ? identity.model : null,
    sampleSize: 0,
    clusters: [],
    persisted: false,
    limitations: ['Kümeler anlamsal benzerlik adaylarıdır; doğrulanmış müşteri niyeti veya nedensel açıklama değildir.']
  };
  if (!isEmbeddingEnabled()) return { ...base, status: 'unavailable', reason: 'EMBEDDING_NOT_CONFIGURED' };
  const embeddingConfig = getEmbeddingConfiguration();
  if (embeddingConfig.provider !== 'deterministic' && process.env.ALLOW_EXTERNAL_AI_DATA !== 'true') {
    return { ...base, status: 'unavailable', reason: 'AI_DATA_SHARING_DISABLED' };
  }

  const contentHash = crypto.createHash('sha256').update(options.fileContent).digest('hex');
  const cached = await getFeedbackTopicDiscovery<EmbeddingTopicDiscovery>(
    options.organizationId, options.datasetId, contentHash, identity.model
  );
  if (cached) return { ...cached, persisted: true };

  const rows = parseCsvShared(options.fileContent);
  const rawHeaders = rows[0] ?? [];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);
  const textIndex = semanticColumnIndexOrFallback(options.semanticMapping, 'feedback_text', rawHeaders, headers.findIndex((header) =>
    /yorum|feedback|comment|review|sikayet|mesaj|aciklama|text/.test(header)));
  const dateIndex = semanticColumnIndexOrFallback(options.semanticMapping, 'feedback_date', rawHeaders, headers.findIndex((header) =>
    /tarih|date|created|timestamp/.test(header)));
  if (textIndex < 0) return { ...base, status: 'insufficient_data', reason: 'FEEDBACK_TEXT_MISSING' };

  const dates = dateIndex < 0 ? body.map(() => null) : columnToDates(body.map((row) => row[dateIndex] ?? ''));
  const candidates = body.map((row, index) => ({
    text: String(row[textIndex] ?? '').trim().slice(0, 2_000),
    period: dates[index] ? `${dates[index]!.getFullYear()}-${String(dates[index]!.getMonth() + 1).padStart(2, '0')}` : null
  })).filter((item) => item.text.length >= 8)
    .sort((left, right) => crypto.createHash('sha256').update(left.text).digest('hex').localeCompare(crypto.createHash('sha256').update(right.text).digest('hex')))
    .slice(0, 500);
  if (candidates.length < 6) return { ...base, status: 'insufficient_data', sampleSize: candidates.length, reason: 'MINIMUM_SIX_TEXTS_REQUIRED' };

  try {
    const embedded = await embedTexts(candidates.map((item) => item.text), 'passage');
    await recordAiProviderUsage({
      organizationId: options.organizationId,
      email: options.actorEmail,
      requestKind: 'embedding',
      provider: embedded.provider,
      model: embedded.model,
      inputTokens: embedded.usage.inputTokens,
      outputTokens: 0,
      costMicroUsd: embedded.usage.costMicroUsd,
      estimated: embedded.usage.estimated
    }).catch((error) => logger.warn('Feedback topic embedding kullanım kaydı yazılamadı.', { error }));
    const clusters = clusterEmbeddedFeedback(candidates.map((item, index) => ({ ...item, vector: embedded.vectors[index] })));
    const result: EmbeddingTopicDiscovery = {
      ...base,
      status: 'ready',
      embeddingModel: `${embedded.provider}:${embedded.model}`,
      sampleSize: candidates.length,
      clusters
    };
    await saveFeedbackTopicDiscovery(options.organizationId, options.datasetId, contentHash, identity.model, result);
    return { ...result, persisted: true };
  } catch (error) {
    logger.warn('Embedding tabanlı feedback topic discovery tamamlanamadı.', { error, organizationId: options.organizationId });
    return { ...base, status: 'failed', sampleSize: candidates.length, reason: error instanceof Error ? error.message.slice(0, 200) : 'EMBEDDING_TOPIC_FAILED' };
  }
}
