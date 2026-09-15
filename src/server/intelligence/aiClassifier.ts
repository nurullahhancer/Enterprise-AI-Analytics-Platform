/**
 * Yapay zekâ destekli veri türü **önerisi**.
 *
 * Kural motoru (kolon adları + içerik imzaları) bir tür bulamadığında devreye
 * girer. Tasarımın üç sınırı bilinçlidir:
 *
 * 1. **Yalnızca kural motoru bilemezse çağrılır.** Deterministik kanıt varken
 *    olasılıksal bir tahmine geçmek, açıklanabilirliği bedavaya kaybetmek olur.
 * 2. **Öneri, karar değildir.** Sonuç `ai_suggested` olarak işaretlenir ve
 *    kaydedilmiş sınıflandırmayı sessizce değiştirmez; kullanıcı uygulamadıkça
 *    hiçbir şey değişmez.
 * 3. **Ham veri gönderilmez.** Modele kolon adları, tipler ve **maskelenmiş**
 *    birkaç örnek gider; kimlik/IBAN/e-posta gibi değerler maskelenir, uzun
 *    metinler kırpılır. Yol ayrıca `ALLOW_EXTERNAL_AI_DATA` anahtarına tabidir.
 */

import type { AiResponse } from '../ai/provider';
import { generateAiResponse } from '../ai/provider';
import type { DatasetProfile, DatasetType } from './types';
import { detectColumnSignatures, isValidIban, isValidTckn, isValidVkn } from './valueSignatures';

export const SUGGESTABLE_TYPES: DatasetType[] = [
  'financial', 'sales', 'hr', 'inventory', 'operations', 'customer_feedback', 'churn', 'generic_tabular'
];

export class TypeSuggestionError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'TypeSuggestionError';
  }
}

export interface TypeSuggestion {
  type: DatasetType;
  reason: string;
  confidence: 'high' | 'medium' | 'low';
  provider: AiResponse['provider'];
  model: string;
  usage: AiResponse['usage'];
  /** Modele gönderilen maskelenmiş özet — denetim için saklanabilir. */
  promptSummary: string;
}

const MAX_COLUMNS = 40;
const MAX_SAMPLES_PER_COLUMN = 3;
const MAX_SAMPLE_CHARS = 60;

/**
 * Örnek değeri modele göstermeden önce maskeler.
 *
 * Kimlik, IBAN, e-posta ve telefon gibi değerlerin tam hâli hiçbir zaman dışarı
 * çıkmaz; modelin türü anlaması için biçim yeterlidir, içerik değil.
 */
const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHONE_LIKE = /^(\+?90[\s-]?)?0?5\d{2}[\s-]?\d{3}[\s-]?\d{2}[\s-]?\d{2}$/;

/**
 * Değerin kendisi hassas mı?
 *
 * Kolon düzeyindeki imza tespiti en az üç **farklı** örnek ister; aynı kimlik
 * numarasının üç kez tekrarlandığı bir kolonda imza oluşmuyor ve maskeleme
 * atlanıyordu. Bu yüzden her örnek ayrıca tek tek doğrulanır — maskeleme
 * imzaya değil, değerin kendisine bakar.
 */
function isSensitiveValue(value: string): boolean {
  return isValidTckn(value) || isValidVkn(value) || isValidIban(value)
    || EMAIL_LIKE.test(value) || UUID_LIKE.test(value) || PHONE_LIKE.test(value);
}

export function maskSample(value: string, signatures: string[]): string {
  const trimmed = value.trim();
  if (!trimmed) return '';

  const sensitive = ['identity_number_tckn', 'tax_number_vkn', 'iban', 'email', 'phone_tr', 'invoice_uuid'];
  if (signatures.some((signature) => sensitive.includes(signature)) || isSensitiveValue(trimmed)) {
    if (signatures.includes('email') || EMAIL_LIKE.test(trimmed)) {
      const [, domain = ''] = trimmed.split('@');
      return `***@${domain}`;
    }
    const visible = trimmed.slice(0, 2);
    const tail = trimmed.slice(-2);
    return `${visible}${'*'.repeat(Math.max(3, Math.min(8, trimmed.length - 4)))}${tail}`;
  }

  return trimmed.length > MAX_SAMPLE_CHARS ? `${trimmed.slice(0, MAX_SAMPLE_CHARS)}…` : trimmed;
}

export function buildTypeSuggestionPrompt(profile: DatasetProfile): string {
  const lines = profile.columns.slice(0, MAX_COLUMNS).map((column) => {
    const signatures = detectColumnSignatures({
      name: column.name,
      sampleValues: column.sampleValues ?? [],
      topValues: column.topValues,
      avgTextLength: column.avgTextLength,
      uniqueCount: column.uniqueCount
    }).map((match) => match.signature);

    const samples = (column.sampleValues ?? [])
      .slice(0, MAX_SAMPLES_PER_COLUMN)
      .map((value) => maskSample(value, signatures))
      .filter(Boolean);

    const signatureNote = signatures.length > 0 ? ` [imza: ${signatures.join(', ')}]` : '';
    return `- ${column.name} (tip: ${column.type}, rol: ${column.role}, benzersiz: ${column.uniqueCount})${signatureNote}` +
      (samples.length > 0 ? ` örnek: ${samples.join(' | ')}` : '');
  });

  return [
    'Bir veri setinin hangi iş alanına ait olduğunu belirle.',
    '',
    'KURALLAR:',
    '1. Yalnızca JSON döndür: {"type": "...", "reason": "...", "confidence": "high|medium|low"}',
    `2. "type" şunlardan biri olmalıdır: ${SUGGESTABLE_TYPES.join(', ')}`,
    '3. Emin değilsen "generic_tabular" de ve nedenini yaz. Zorlama bir tahmin yapma.',
    '4. "reason" tek cümlelik Türkçe gerekçe olsun ve hangi kolonlara dayandığını söylesin.',
    '',
    'TÜR AÇIKLAMALARI:',
    '- financial: muhasebe, fatura, tahsilat, banka, vergi verisi',
    '- sales: satış, sipariş, e-ticaret, ciro verisi',
    '- hr: personel, bordro, izin, işe alım verisi',
    '- inventory: stok, depo, malzeme hareketi verisi',
    '- operations: üretim, bakım, teslimat, lojistik, SLA verisi',
    '- customer_feedback: müşteri yorumu, şikâyet, memnuniyet verisi',
    '- churn: abonelik/kontrat süresi, aylık ücret ve müşteri kaybı (churn) etiketi taşıyan veri',
    '- generic_tabular: yukarıdakilerden hiçbiri',
    '',
    `SATIR SAYISI: ${profile.rowCount}`,
    'KOLONLAR (örnek değerler gizlilik için maskelenmiştir):',
    ...lines,
    '',
    'JSON:'
  ].join('\n');
}

function extractJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const attempt = (value: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };

  const direct = attempt(candidate);
  if (direct) return direct;

  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = attempt(candidate.slice(start, end + 1));
    if (sliced) return sliced;
  }

  throw new TypeSuggestionError('SUGGESTION_NOT_JSON', 'Model geçerli bir JSON önerisi üretmedi.');
}

export interface SuggestOptions {
  generate?: (prompt: string) => Promise<AiResponse>;
}

/**
 * Modelden tür önerisi ister ve **doğrular**: dönen tür bilinen listede
 * değilse öneri reddedilir. Serbest metin bir tür adı olarak kabul edilseydi,
 * arayüzde tanımlı olmayan bir kategori belirebilirdi.
 */
export async function suggestDatasetType(
  profile: DatasetProfile,
  options: SuggestOptions = {}
): Promise<TypeSuggestion> {
  if (profile.columns.length === 0) {
    throw new TypeSuggestionError('EMPTY_PROFILE', 'Veri setinde kolon bulunamadı.');
  }

  const generate = options.generate ?? generateAiResponse;
  const prompt = buildTypeSuggestionPrompt(profile);
  const response = await generate(prompt);
  const parsed = extractJson(response.text);

  const type = String(parsed.type ?? '').trim() as DatasetType;
  if (!SUGGESTABLE_TYPES.includes(type)) {
    throw new TypeSuggestionError('UNKNOWN_TYPE', `Model bilinmeyen bir tür önerdi: "${String(parsed.type)}".`);
  }

  const rawConfidence = String(parsed.confidence ?? '').trim().toLowerCase();
  const confidence = rawConfidence === 'high' || rawConfidence === 'medium' || rawConfidence === 'low'
    ? rawConfidence
    : 'low';

  const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
    ? parsed.reason.trim().slice(0, 300)
    : 'Model gerekçe belirtmedi.';

  return {
    type,
    reason,
    // Öneri hiçbir zaman kural motorunun "yüksek güven"i kadar ağır basmaz:
    // modelin kendi beyanı en fazla "orta" olarak raporlanır.
    confidence: confidence === 'high' ? 'medium' : confidence,
    provider: response.provider,
    model: response.model,
    usage: response.usage,
    promptSummary: prompt.slice(0, 2_000)
  };
}
