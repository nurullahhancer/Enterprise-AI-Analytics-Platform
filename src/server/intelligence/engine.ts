import { buildDatasetProfile } from './profiler';
import { classifyDataset } from './classifier';
import { evaluateDataQuality } from './quality';
import { buildSemanticColumnMapping } from './semanticMapper';
import { detectCapabilities, detectDatasetSubtype } from './capabilityEngine';
import { buildDynamicResultsConfig } from './resultsEngine';
import { recordFeatureUsage, recordObservation, recordSemanticAnalysis } from '../../lib/metrics';
import { computeInsuranceInsights } from './insuranceInsights';
import { parseCsv } from '../ml/parser';
import type { DatasetIntelligence, DatasetType } from './types';

export const CURRENT_PROFILE_VERSION = 4;

export function analyzeDatasetIntelligence(
  fileContent: string,
  datasetId: string,
  filename = 'dataset.csv',
  userOverride?: DatasetType | null
): DatasetIntelligence {
  const mappingStarted = performance.now();
  const profile = buildDatasetProfile(fileContent, filename);
  const classification = classifyDataset(profile, userOverride);
  const semanticMapping = buildSemanticColumnMapping(profile, classification.primaryType);
  const datasetSubtype = detectDatasetSubtype(semanticMapping);
  semanticMapping.datasetSubtype = datasetSubtype;
  const quality = evaluateDataQuality(profile, classification.primaryType, semanticMapping);
  const capabilities = detectCapabilities(semanticMapping, profile, quality);
  const mappingDurationMs = performance.now() - mappingStarted;
  const resultsStarted = performance.now();
  const resultsConfig = buildDynamicResultsConfig(semanticMapping, capabilities);
  recordSemanticAnalysis({
    accepted: semanticMapping.fields.filter((field) => field.status === 'mapped').length,
    reviews: semanticMapping.fields.filter((field) => field.status === 'ambiguous').length,
    conflicts: semanticMapping.conflicts.length,
    unsupportedCapabilities: capabilities.filter((capability) => capability.status === 'UNAVAILABLE').length,
    mappingDurationMs,
    resultsDurationMs: performance.now() - resultsStarted
  });
  recordObservation('data_quality_score', quality.score);
  recordObservation('classification_confidence', classification.scores[classification.primaryType] ?? 0);
  for (const capability of capabilities) if (capability.status !== 'UNAVAILABLE') recordFeatureUsage(`capability_${capability.id.toLowerCase()}`);
  for (const widget of resultsConfig.widgets) recordFeatureUsage(`widget_${widget.type}`);
  const capabilityRecommendations = capabilities
    .filter((capability) => capability.status !== 'UNAVAILABLE')
    .map((capability) => capability.label);
  const recommendedAnalyses = Array.from(new Set(capabilityRecommendations));

  // Sigorta ciktilari YALNIZCA sigorta veri setlerinde uretilir. Her veri seti
  // icin hesaplamak, prim/hasar alani olmayan dosyalarda bastan basa `null`
  // KPI listesi uretir ve gurultuden baska bir sey vermez.
  let insurance: DatasetIntelligence['insurance'];
  if (classification.primaryType === 'insurance') {
    const satirlar = parseCsv(fileContent);
    if (satirlar.length > 1) {
      insurance = computeInsuranceInsights(satirlar[0], satirlar.slice(1), semanticMapping);
    }
  }

  return {
    datasetId,
    profileVersion: CURRENT_PROFILE_VERSION,
    profile,
    classification,
    semanticMapping,
    datasetSubtype,
    capabilities,
    resultsConfig,
    quality,
    recommendedAnalyses,
    insurance,
    computedAt: new Date().toISOString()
  };
}
