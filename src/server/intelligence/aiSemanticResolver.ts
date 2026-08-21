/**
 * LLM tabanlı semantik kolon çözümleyici.
 *
 * Model ana eşleştirici değildir. Yalnızca deterministik motorun `ambiguous`
 * olarak işaretlediği alanları ve o motorun ürettiği adayları görür. Yeni alan
 * veya kolon uyduramaz, yüksek güvenli eşleşmeleri değiştiremez ve düşük
 * güven beyan ettiğinde çekimser kalır.
 */
import type { AiResponse } from '../ai/provider';
import { generateAiResponse } from '../ai/provider';
import { maskSample } from './aiClassifier';
import { detectColumnSignatures } from './valueSignatures';
import type { DatasetProfile, SemanticColumnMapping } from './types';

export class SemanticResolutionError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'SemanticResolutionError';
  }
}

export interface SemanticExpertDecision {
  field: string;
  column: string | null;
  reason: string;
  confidence: 'medium' | 'low';
}

export interface SemanticExpertResult {
  mapping: SemanticColumnMapping;
  decisions: SemanticExpertDecision[];
  provider: AiResponse['provider'];
  model: string;
  usage: AiResponse['usage'];
  promptSummary: string;
}

function extractJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const tryParse = (value: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(candidate);
  if (direct) return direct;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = tryParse(candidate.slice(start, end + 1));
    if (sliced) return sliced;
  }
  throw new SemanticResolutionError('RESOLUTION_NOT_JSON', 'İkinci uzman geçerli JSON üretmedi.');
}

export function buildSemanticResolutionPrompt(profile: DatasetProfile, mapping: SemanticColumnMapping): string {
  const ambiguous = mapping.fields.filter((field) => field.status === 'ambiguous');
  if (ambiguous.length === 0) {
    throw new SemanticResolutionError('NOT_AMBIGUOUS', 'Çözümlenecek belirsiz semantik alan yok.');
  }

  const profileByName = new Map(profile.columns.map((column) => [column.name, column]));
  const fields = ambiguous.map((field) => ({
    field: field.field,
    label: field.label,
    conflict: field.conflictReason,
    candidates: field.candidates.map((candidate) => {
      const column = profileByName.get(candidate.column);
      const signatures = column ? detectColumnSignatures({
        name: column.name,
        sampleValues: column.sampleValues,
        topValues: column.topValues,
        avgTextLength: column.avgTextLength,
        uniqueCount: column.uniqueCount
      }).map((item) => item.signature) : [];
      const identityLike = /customer|musteri|counterparty|employee|personel|email|phone|telefon|name|isim|ad soyad/i.test(`${field.field} ${candidate.column}`);
      return {
        column: candidate.column,
        deterministicScore: candidate.score,
        role: column?.role,
        type: column?.type,
        samples: (column?.sampleValues ?? []).slice(0, 3).map((sample) => identityLike ? 'MASKED_IDENTITY' : maskSample(sample, signatures)),
        evidence: candidate.evidence
      };
    })
  }));

  return [
    'Sen semantik kolon eşleştirmesinde ikinci uzmansın; ana sınıflandırıcı değilsin.',
    'Yalnızca aşağıdaki belirsiz alanları çöz. Deterministik ve yüksek güvenli eşleşmeleri değiştirme.',
    'Her field için SADECE verilen candidate kolonlardan birini seç veya emin değilsen column:null döndür.',
    'Aynı kolonu iki farklı field için seçme. Yeni kolon veya field adı uydurma.',
    'Yalnızca JSON döndür: {"resolutions":[{"field":"...","column":"...|null","reason":"...","confidence":"high|medium|low"}]}',
    'Modelin high beyanı sistem tarafından en fazla medium kabul edilecektir.',
    '',
    `DATASET TYPE: ${mapping.datasetType}`,
    `ROW COUNT: ${profile.rowCount}`,
    'AMBIGUOUS FIELDS:',
    JSON.stringify(fields, null, 2),
    '',
    'JSON:'
  ].join('\n');
}

function recalculate(mapping: SemanticColumnMapping): SemanticColumnMapping {
  const mapped = mapping.fields.filter((field) => field.status === 'mapped').length;
  const required = mapping.fields.filter((field) => field.required);
  const requiredMapped = required.filter((field) => field.status === 'mapped').length;
  const coveragePct = mapping.fields.length ? Math.round(mapped / mapping.fields.length * 10_000) / 100 : 0;
  const requiredCoveragePct = required.length ? Math.round(requiredMapped / required.length * 10_000) / 100 : 100;
  const expertEligibleFields = mapping.fields.filter((field) => field.status === 'ambiguous').map((field) => field.field);
  return {
    ...mapping,
    assignments: Object.fromEntries(mapping.fields.map((field) => [field.field, field.column])),
    conflicts: mapping.conflicts.filter((conflict) => expertEligibleFields.includes(conflict.field)),
    coveragePct,
    requiredCoveragePct,
    confidenceBand: requiredCoveragePct === 100 && expertEligibleFields.length === 0
      ? 'high'
      : requiredCoveragePct >= 50 || mapped > 0 ? 'medium' : 'low',
    requiresExpertReview: expertEligibleFields.length > 0,
    expertEligibleFields,
    resolvedAt: new Date().toISOString()
  };
}

export function applySemanticExpertDecisions(
  mapping: SemanticColumnMapping,
  rawDecisions: unknown
): { mapping: SemanticColumnMapping; decisions: SemanticExpertDecision[] } {
  if (!Array.isArray(rawDecisions)) {
    throw new SemanticResolutionError('INVALID_RESOLUTIONS', 'İkinci uzman karar listesi döndürmedi.');
  }

  const result: SemanticColumnMapping = JSON.parse(JSON.stringify(mapping));
  const eligible = new Set(result.expertEligibleFields);
  const usedColumns = new Set(result.fields.filter((field) => field.status === 'mapped' && field.column).map((field) => field.column!));
  const decisions: SemanticExpertDecision[] = [];

  for (const raw of rawDecisions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const value = raw as Record<string, unknown>;
    const fieldName = String(value.field ?? '').trim();
    if (!eligible.has(fieldName) || decisions.some((item) => item.field === fieldName)) continue;
    const field = result.fields.find((item) => item.field === fieldName)!;
    const rawColumn = value.column === null ? null : String(value.column ?? '').trim() || null;
    const candidateNames = new Set(field.candidates.map((candidate) => candidate.column));
    const requestedConfidence = String(value.confidence ?? '').toLowerCase();
    const confidence: SemanticExpertDecision['confidence'] = requestedConfidence === 'high' || requestedConfidence === 'medium'
      ? 'medium'
      : 'low';
    const reason = typeof value.reason === 'string' && value.reason.trim()
      ? value.reason.trim().slice(0, 300)
      : 'İkinci uzman gerekçe belirtmedi.';

    // Model yalnızca deterministik adaylardan seçebilir. Uydurulan veya başka
    // alana atanmış kolon, çekimser karar gibi ele alınır.
    const column = rawColumn && candidateNames.has(rawColumn) && !usedColumns.has(rawColumn) ? rawColumn : null;
    const chosenCandidate = column ? field.candidates.find((candidate) => candidate.column === column) : undefined;
    const passesLocalValidation = Boolean(chosenCandidate)
      && !chosenCandidate!.evidence.some((item) => item.startsWith('VETO:'))
      && chosenCandidate!.score >= (field.autoAcceptThreshold ?? 0.85);
    const accepted = column !== null && confidence === 'medium' && passesLocalValidation;
    if (accepted) {
      field.column = column;
      field.status = 'mapped';
      field.source = 'ai_resolved';
      field.confidenceBand = 'medium';
      field.score = Math.max(0.55, field.candidates.find((candidate) => candidate.column === column)?.score ?? 0.55);
      field.conflictReason = null;
      field.explanation = `İkinci uzman: ${reason}`;
      usedColumns.add(column);
    }
    decisions.push({ field: fieldName, column: accepted ? column : null, reason, confidence });
  }

  return { mapping: recalculate(result), decisions };
}

export async function resolveSemanticMappingWithAi(
  profile: DatasetProfile,
  mapping: SemanticColumnMapping,
  options: { generate?: (prompt: string) => Promise<AiResponse> } = {}
): Promise<SemanticExpertResult> {
  if (!mapping.requiresExpertReview || mapping.expertEligibleFields.length === 0) {
    throw new SemanticResolutionError('NOT_AMBIGUOUS', 'Çözümlenecek belirsiz semantik alan yok.');
  }
  const prompt = buildSemanticResolutionPrompt(profile, mapping);
  const response = await (options.generate ?? generateAiResponse)(prompt);
  const parsed = extractJson(response.text);
  const applied = applySemanticExpertDecisions(mapping, parsed.resolutions);
  return {
    ...applied,
    provider: response.provider,
    model: response.model,
    usage: response.usage,
    promptSummary: prompt.slice(0, 3_000)
  };
}
