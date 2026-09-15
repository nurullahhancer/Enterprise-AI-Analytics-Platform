import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady } from './db';
import type { DatasetIntelligence, DatasetProfile, SemanticClassification, SemanticColumnMapping, QualityResult, DatasetType } from '../server/intelligence/types';
import { analyzeDatasetIntelligence, CURRENT_PROFILE_VERSION } from '../server/intelligence/engine';
import { buildSemanticColumnMapping } from '../server/intelligence/semanticMapper';
import { detectCapabilities, detectDatasetSubtype } from '../server/intelligence/capabilityEngine';
import { buildDynamicResultsConfig } from '../server/intelligence/resultsEngine';
import { SEMANTIC_REGISTRY_VERSION } from '../server/intelligence/semanticRegistry';
import { evaluateDataQuality } from '../server/intelligence/quality';
import logger from './logger';

async function ready(): Promise<void> {
  await databaseReady;
}

interface DatasetIntelligenceRow {
  id: string;
  organization_id: string;
  dataset_id: string;
  profile_version: number;
  profile: string;
  classification: string;
  semantic_mapping: string | null;
  quality: string;
  user_override_type: string | null;
  user_override_by: string | null;
  user_override_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function saveDatasetIntelligence(
  organizationId: string,
  intelligence: DatasetIntelligence,
  overrideInfo?: { type?: DatasetType | null; by?: string; at?: string }
): Promise<void> {
  await ready();
  const id = `di_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  await database.tenantTransaction(organizationId, async (tx) => {
    // Check if an intelligence record already exists (to preserve overrides if not provided)
    const existing = await tx.get<DatasetIntelligenceRow>(
      `SELECT user_override_type, user_override_by, user_override_at 
       FROM dataset_intelligence 
       WHERE organization_id = ? AND dataset_id = ?`,
      [organizationId, intelligence.datasetId]
    );

    const userOverrideType = overrideInfo?.type !== undefined ? overrideInfo.type : (existing?.user_override_type ?? null);
    const userOverrideBy = overrideInfo?.by !== undefined ? overrideInfo.by : (existing?.user_override_by ?? null);
    const userOverrideAt = overrideInfo?.at !== undefined ? overrideInfo.at : (existing?.user_override_at ?? null);

    // If there's an active override, make sure the classification in intelligence respects it
    if (userOverrideType) {
      intelligence.classification.primaryType = userOverrideType as DatasetType;
      intelligence.classification.source = 'user_override';
      if (intelligence.semanticMapping.datasetType !== userOverrideType) {
        intelligence.semanticMapping = buildSemanticColumnMapping(intelligence.profile, userOverrideType as DatasetType);
      }
      intelligence.quality = evaluateDataQuality(intelligence.profile, userOverrideType as DatasetType, intelligence.semanticMapping);
    }

    const profileJson = JSON.stringify(intelligence.profile);
    const classificationJson = JSON.stringify(intelligence.classification);
    const semanticMappingJson = JSON.stringify(intelligence.semanticMapping);
    const qualityJson = JSON.stringify(intelligence.quality);

    if (existing) {
      await tx.run(
        `UPDATE dataset_intelligence 
         SET profile_version = ?, profile = ?, classification = ?, semantic_mapping = ?, quality = ?,
             user_override_type = ?, user_override_by = ?, user_override_at = ?, updated_at = ?
         WHERE organization_id = ? AND dataset_id = ?`,
        [
          intelligence.profileVersion,
          profileJson,
          classificationJson,
          semanticMappingJson,
          qualityJson,
          userOverrideType,
          userOverrideBy,
          userOverrideAt,
          now,
          organizationId,
          intelligence.datasetId
        ]
      );
    } else {
      await tx.run(
        `INSERT INTO dataset_intelligence (
          id, organization_id, dataset_id, profile_version, profile, classification, semantic_mapping, quality,
          user_override_type, user_override_by, user_override_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          organizationId,
          intelligence.datasetId,
          intelligence.profileVersion,
          profileJson,
          classificationJson,
          semanticMappingJson,
          qualityJson,
          userOverrideType,
          userOverrideBy,
          userOverrideAt,
          now,
          now
        ]
      );
    }
  });
}

export async function getDatasetIntelligence(
  organizationId: string,
  datasetId: string
): Promise<DatasetIntelligence | null> {
  await ready();
  return database.tenantTransaction(organizationId, async (tx) => {
    const row = await tx.get<DatasetIntelligenceRow>(
      `SELECT * FROM dataset_intelligence 
       WHERE organization_id = ? AND dataset_id = ?`,
      [organizationId, datasetId]
    );

    if (!row) return null;

    try {
      const profile = JSON.parse(row.profile) as DatasetProfile;
      const classification = JSON.parse(row.classification) as SemanticClassification;
      let quality = JSON.parse(row.quality) as QualityResult;

      // Ensure user override is applied if present
      if (row.user_override_type) {
        classification.primaryType = row.user_override_type as DatasetType;
        classification.source = 'user_override';
      }
      const storedMapping = row.semantic_mapping
        ? JSON.parse(row.semantic_mapping) as SemanticColumnMapping
        : null;
      const semanticMapping = storedMapping?.datasetType === classification.primaryType && storedMapping.version === SEMANTIC_REGISTRY_VERSION
        ? storedMapping
        : buildSemanticColumnMapping(profile, classification.primaryType);
      if (!quality.dimensions) quality = evaluateDataQuality(profile, classification.primaryType, semanticMapping);
      const datasetSubtype = detectDatasetSubtype(semanticMapping);
      semanticMapping.datasetSubtype = datasetSubtype;
      const capabilities = detectCapabilities(semanticMapping, profile, quality);

      return {
        datasetId: row.dataset_id,
        profileVersion: row.profile_version,
        profile,
        classification,
        semanticMapping,
        datasetSubtype,
        capabilities,
        resultsConfig: buildDynamicResultsConfig(semanticMapping, capabilities),
        quality,
        recommendedAnalyses: [],
        computedAt: row.updated_at || row.created_at
      };
    } catch (err) {
      logger.error('Failed to parse dataset intelligence JSON', { error: err, datasetId });
      return null;
    }
  });
}

export async function updateDatasetIntelligenceOverride(
  organizationId: string,
  datasetId: string,
  overrideType: DatasetType,
  overrideBy: string
): Promise<DatasetIntelligence | null> {
  await ready();
  const now = new Date().toISOString();

  return database.tenantTransaction(organizationId, async (tx) => {
    const row = await tx.get<DatasetIntelligenceRow>(
      `SELECT * FROM dataset_intelligence 
       WHERE organization_id = ? AND dataset_id = ?`,
      [organizationId, datasetId]
    );

    if (!row) return null;

    const classification = JSON.parse(row.classification) as SemanticClassification;
    classification.primaryType = overrideType;
    classification.source = 'user_override';
    classification.matchedSignals = [
      `Kullanıcı (${overrideBy}) tarafından manuel olarak '${overrideType}' seçildi.`,
      ...classification.matchedSignals
    ];

    const classificationJson = JSON.stringify(classification);

    await tx.run(
      `UPDATE dataset_intelligence 
       SET classification = ?, user_override_type = ?, user_override_by = ?, user_override_at = ?, updated_at = ?
       WHERE organization_id = ? AND dataset_id = ?`,
      [classificationJson, overrideType, overrideBy, now, now, organizationId, datasetId]
    );

    const profile = JSON.parse(row.profile) as DatasetProfile;
    let quality = JSON.parse(row.quality) as QualityResult;
    const semanticMapping = buildSemanticColumnMapping(profile, overrideType);
    quality = evaluateDataQuality(profile, overrideType, semanticMapping);
    const datasetSubtype = detectDatasetSubtype(semanticMapping);
    semanticMapping.datasetSubtype = datasetSubtype;
    const capabilities = detectCapabilities(semanticMapping, profile, quality);
    await tx.run(
      `UPDATE dataset_intelligence SET semantic_mapping = ? WHERE organization_id = ? AND dataset_id = ?`,
      [JSON.stringify(semanticMapping), organizationId, datasetId]
    );

    return {
      datasetId,
      profileVersion: row.profile_version,
      profile,
      classification,
      semanticMapping,
      datasetSubtype,
      capabilities,
      resultsConfig: buildDynamicResultsConfig(semanticMapping, capabilities),
      quality,
      recommendedAnalyses: [],
      computedAt: now
    };
  });
}

export async function updateDatasetSemanticMapping(
  organizationId: string,
  datasetId: string,
  semanticMapping: SemanticColumnMapping
): Promise<boolean> {
  await ready();
  const now = new Date().toISOString();
  return database.tenantTransaction(organizationId, async (tx) => {
    const result = await tx.run(
      `UPDATE dataset_intelligence SET semantic_mapping = ?, updated_at = ?
       WHERE organization_id = ? AND dataset_id = ?`,
      [JSON.stringify(semanticMapping), now, organizationId, datasetId]
    );
    return result.changes > 0;
  });
}
