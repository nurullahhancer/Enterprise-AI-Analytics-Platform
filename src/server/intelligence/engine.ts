import { buildDatasetProfile } from './profiler';
import { classifyDataset } from './classifier';
import { evaluateDataQuality } from './quality';
import { buildSemanticColumnMapping } from './semanticMapper';
import { detectCapabilities, detectDatasetSubtype } from './capabilityEngine';
import { buildDynamicResultsConfig } from './resultsEngine';
import { recordSemanticAnalysis } from '../../lib/metrics';
import type { DatasetIntelligence, DatasetType } from './types';

const RECOMMENDED_ANALYSES_MAP: Record<DatasetType, string[]> = {
  financial: ['Gelir & Gider Analizi', 'Brüt & Net Kârlılık', 'Nakit Akışı Projeksiyonu', 'Vergi & KDV Dağılımı'],
  sales: ['Ciro & Satış Trendi', 'Kanal & Ürün Dağılımı', 'Sipariş Hacmi Tahmini', 'En Çok Satanlar (Top-N)'],
  hr: ['Departman Maaş Dağılımı', 'Personel Devir / Kayıp Analizi', 'Kıdem & Ücret Korelasyonu'],
  inventory: ['Stok Devir Hızı', 'Kritik Seviye & Tedarik Uyarısı', 'Depo Bazlı Doluluk'],
  operations: ['Duruş Süresi & Arıza Analizi', 'Makine OEE & Verimlilik', 'Vardiya Performansı'],
  customer_feedback: ['Müşteri Memnuniyet (CSAT/NPS) Skoru', 'NLP Şikayet Kümeleri & Duygu Analizi', 'Kanal Bazlı Geri Bildirimler'],
  generic_tabular: ['Genel KPI & İstatistiksel Özet', 'Kolon Korelasyonları', 'Aykırı Değer Tespiti']
};

export const CURRENT_PROFILE_VERSION = 3;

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
  const capabilities = detectCapabilities(semanticMapping);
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
  const quality = evaluateDataQuality(profile, classification.primaryType);

  const baseRecommendations = RECOMMENDED_ANALYSES_MAP[classification.primaryType] || RECOMMENDED_ANALYSES_MAP.generic_tabular;
  const secondaryRecommendations = classification.secondaryTypes.flatMap(
    (secType) => RECOMMENDED_ANALYSES_MAP[secType]?.slice(0, 2) || []
  );

  const capabilityRecommendations = capabilities
    .filter((capability) => capability.status !== 'UNAVAILABLE')
    .map((capability) => capability.label);
  const recommendedAnalyses = Array.from(new Set([...capabilityRecommendations, ...baseRecommendations, ...secondaryRecommendations]));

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
    computedAt: new Date().toISOString()
  };
}
