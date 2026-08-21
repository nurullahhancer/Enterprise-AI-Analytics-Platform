import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady } from './db';
import { getDatasetIntelligence } from './datasetIntelligenceDb';
import { semanticFieldById } from '../server/intelligence/semanticRegistry';
import type { SemanticColumnMapping } from '../server/intelligence/types';

export interface MappingConfirmationInput {
  sourceColumn: string;
  semanticType: string | null;
  reason?: string;
  globalTrainingConsent?: boolean;
}

function refreshMapping(mapping: SemanticColumnMapping): SemanticColumnMapping {
  const required = mapping.fields.filter((item) => item.required);
  const mapped = mapping.fields.filter((item) => item.status === 'mapped');
  const requiredMapped = required.filter((item) => item.status === 'mapped');
  const ambiguous = mapping.fields.filter((item) => item.status === 'ambiguous');
  mapping.assignments = Object.fromEntries(mapping.fields.map((item) => [item.field, item.column]));
  mapping.coveragePct = mapping.fields.length ? Math.round(mapped.length / mapping.fields.length * 10_000) / 100 : 0;
  mapping.requiredCoveragePct = required.length ? Math.round(requiredMapped.length / required.length * 10_000) / 100 : 100;
  mapping.expertEligibleFields = ambiguous.map((item) => item.field);
  mapping.requiresExpertReview = ambiguous.length > 0;
  mapping.conflicts = mapping.conflicts.filter((item) => ambiguous.some((field) => field.field === item.field));
  mapping.confidenceBand = mapping.requiredCoveragePct === 100 && !mapping.requiresExpertReview ? 'high' : mapped.length ? 'medium' : 'low';
  return mapping;
}

export async function confirmSemanticMapping(
  organizationId: string,
  datasetId: string,
  actor: string,
  input: MappingConfirmationInput
): Promise<SemanticColumnMapping | null> {
  await databaseReady;
  const intelligence = await getDatasetIntelligence(organizationId, datasetId);
  if (!intelligence) return null;
  const sourceColumn = input.sourceColumn.trim();
  if (!sourceColumn || !intelligence.profile.columns.some((column) => column.name === sourceColumn)) {
    throw new Error('SOURCE_COLUMN_NOT_FOUND');
  }
  const definition = input.semanticType ? semanticFieldById(intelligence.classification.primaryType, input.semanticType) : undefined;
  if (input.semanticType && !definition) throw new Error('SEMANTIC_TYPE_NOT_ALLOWED');

  const mapping: SemanticColumnMapping = JSON.parse(JSON.stringify(intelligence.semanticMapping));
  const previous = mapping.fields.find((item) => item.column === sourceColumn);
  const priorColumnPrediction = mapping.columnMappings?.find((item) => item.sourceColumn === sourceColumn);

  // Explicit user choice is authoritative. The same physical column is first
  // released from every automatic/LLM claim, then assigned once.
  for (const item of mapping.fields.filter((field) => field.column === sourceColumn)) {
    item.column = null;
    item.status = 'unmapped';
    item.decisionStatus = 'UNKNOWN';
    item.source = 'user_override';
    item.explanation = 'Kullanıcı bu kolon için önceki eşlemeyi kaldırdı.';
  }
  if (definition) {
    const target = mapping.fields.find((item) => item.field === definition.key)!;
    target.column = sourceColumn;
    target.status = 'mapped';
    target.decisionStatus = 'ACCEPTED';
    target.source = 'user_override';
    target.score = 1;
    target.confidenceBand = 'high';
    target.conflictReason = null;
    target.explanation = `Kullanıcı tarafından ${input.semanticType} olarak doğrulandı.`;
  }
  if (mapping.columnMappings) {
    const columnMapping = mapping.columnMappings.find((item) => item.sourceColumn === sourceColumn);
    if (columnMapping) {
      columnMapping.semanticType = input.semanticType;
      columnMapping.confidence = input.semanticType ? 1 : 0;
      columnMapping.status = input.semanticType ? 'ACCEPTED' : 'UNKNOWN';
      columnMapping.evidence = ['Kullanıcı tarafından açıkça doğrulandı.'];
    }
  }
  refreshMapping(mapping);

  await database.tenantTransaction(organizationId, async (tx) => {
    await tx.run(
      `INSERT INTO semantic_mapping_feedback (
        id, organization_id, dataset_id, source_column, system_prediction, system_confidence,
        user_selection, dataset_type, mapper_version, global_training_consent, reason, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        `smf_${crypto.randomUUID()}`, organizationId, datasetId, sourceColumn,
        previous?.semanticType ?? priorColumnPrediction?.semanticType ?? null,
        previous?.score ?? priorColumnPrediction?.confidence ?? 0,
        input.semanticType, intelligence.classification.primaryType, mapping.version,
        input.globalTrainingConsent ? 1 : 0, input.reason?.trim().slice(0, 500) || null,
        actor, new Date().toISOString()
      ]
    );
    const updated = await tx.run(
      `UPDATE dataset_intelligence SET semantic_mapping = ?, updated_at = ?
       WHERE organization_id = ? AND dataset_id = ?`,
      [JSON.stringify(mapping), new Date().toISOString(), organizationId, datasetId]
    );
    if (updated.changes === 0) throw new Error('DATASET_INTELLIGENCE_NOT_FOUND');
  });
  return mapping;
}

export async function listSemanticMappingFeedback(organizationId: string, datasetId: string) {
  await databaseReady;
  return database.tenantTransaction(organizationId, (tx) => tx.all(
    `SELECT id, dataset_id, source_column, system_prediction, system_confidence,
            user_selection, dataset_type, mapper_version, global_training_consent,
            reason, created_by, created_at
     FROM semantic_mapping_feedback
     WHERE organization_id = ? AND dataset_id = ?
     ORDER BY created_at DESC`,
    [organizationId, datasetId]
  ));
}
