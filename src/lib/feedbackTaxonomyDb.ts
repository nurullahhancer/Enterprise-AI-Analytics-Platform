import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';
import { normalizeTurkishReview } from '../server/intelligence/turkishSentiment';

export interface FeedbackTaxonomyTopic { key: string; keywords: string[] }
export interface StoredFeedbackTaxonomy {
  topics: FeedbackTaxonomyTopic[];
  revision: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export function validateFeedbackTaxonomy(input: unknown): FeedbackTaxonomyTopic[] {
  const value = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as { topics?: unknown }).topics
    : undefined;
  if (!Array.isArray(value)) throw new Error('Taksonomi topics listesi içermelidir.');
  if (value.length > 50) throw new Error('Taksonomi en fazla 50 konu içerebilir.');
  const keys = new Set<string>();
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${index + 1}. konu geçersiz.`);
    const topic = raw as { key?: unknown; keywords?: unknown };
    const key = typeof topic.key === 'string' ? topic.key.trim().slice(0, 80) : '';
    if (!key) throw new Error(`${index + 1}. konu adı boş olamaz.`);
    const normalizedKey = key.toLocaleLowerCase('tr-TR');
    if (keys.has(normalizedKey)) throw new Error(`Konu adı tekrarlanıyor: ${key}`);
    keys.add(normalizedKey);
    if (!Array.isArray(topic.keywords)) throw new Error(`${key} için anahtar kelime listesi gereklidir.`);
    const keywords = [...new Set(topic.keywords.flatMap((item) => {
      if (typeof item !== 'string') return [];
      const normalized = normalizeTurkishReview(item).slice(0, 60);
      return normalized ? [normalized] : [];
    }))].slice(0, 30);
    if (keywords.length === 0) throw new Error(`${key} için en az bir anahtar kelime gereklidir.`);
    return { key, keywords };
  });
}

export async function getFeedbackTaxonomy(scope: string): Promise<StoredFeedbackTaxonomy> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const row = await database.tenantTransaction(organizationId, (transaction) => transaction.get<{
    taxonomy_json: string; revision: number; updated_by: string; updated_at: string;
  }>('SELECT taxonomy_json, revision, updated_by, updated_at FROM organization_feedback_taxonomies WHERE organization_id = ?', [organizationId]));
  if (!row) return { topics: [], revision: 0, updatedBy: null, updatedAt: null };
  try {
    return { topics: validateFeedbackTaxonomy({ topics: JSON.parse(row.taxonomy_json) }), revision: Number(row.revision), updatedBy: row.updated_by, updatedAt: row.updated_at };
  } catch {
    return { topics: [], revision: Number(row.revision), updatedBy: row.updated_by, updatedAt: row.updated_at };
  }
}

export async function saveFeedbackTaxonomy(scope: string, actorEmail: string, input: unknown): Promise<StoredFeedbackTaxonomy> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const topics = validateFeedbackTaxonomy(input);
  await database.tenantTransaction(organizationId, (transaction) => transaction.run(
    `INSERT INTO organization_feedback_taxonomies
       (organization_id, taxonomy_json, revision, updated_by)
     VALUES (?, ?, 1, ?)
     ON CONFLICT (organization_id) DO UPDATE SET
       taxonomy_json = excluded.taxonomy_json,
       revision = organization_feedback_taxonomies.revision + 1,
       updated_by = excluded.updated_by,
       updated_at = CURRENT_TIMESTAMP`,
    [organizationId, JSON.stringify(topics), actorEmail]
  ));
  return getFeedbackTaxonomy(organizationId);
}
