export type ViewState =
  | 'dashboard'
  | 'decisions'
  | 'chat'
  | 'sources'
  | 'quality'
  | 'documents'
  | 'team'
  | 'notifications'
  | 'governance'
  | 'insurance'
  | 'claim-review'
  | 'billing'
  | 'settings'
  // ESKI ADLAR: 'import', 'accounting' ve 'enterprise' artik kenar cubugunda
  // gorunmuyor ama kod icinde hala yonlendirme hedefi olarak kullaniliyorlar
  // (ornegin DecisionCenter'in onNavigate cagrilari ve oturum acilis mantigi).
  // Silmek yerine korunup 'sources' ekraninin dogru sekmesine eslendiler;
  // boylece eski her yonlendirme calismaya devam eder.
  | 'import'
  | 'accounting'
  | 'enterprise';

export interface OrganizationMembership {
  organization_id: string;
  organization_name: string;
  organization_slug: string;
  plan_key: 'starter' | 'professional' | 'enterprise';
  email: string;
  role: 'admin' | 'analyst' | 'viewer';
  status: 'active' | 'suspended';
}

export interface User {
  id: string;
  name: string;
  email: string;
  tenantId?: string;
  role: 'admin' | 'analyst' | 'viewer';
}

/** RAG yanıtlarında cevabın dayandığı doküman parçası. */
export interface ChatSource {
  tag: string;
  documentId: number;
  filename: string;
  chunkIndex: number;
  charStart: number;
  charEnd: number;
  similarity: number;
  keywordScore: number;
  preview: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  sources?: ChatSource[];
}

export interface Dataset {
  id: string;
  name: string;
  rows: number;
  uploadedAt: Date;
}

// ─── BI Engine & Intelligence Types ──────────────────────────────────────────

export type RiskSeverity = 'CRITICAL' | 'WARNING' | 'INFO';

export type SignalCategory = 
  | 'INVENTORY'
  | 'PROFITABILITY'
  | 'MARKETING_ROAS'
  | 'RETURNS_QUALITY'
  | 'CASH_FLOW'
  | 'CUSTOMER_CHURN'
  | 'CUSTOMER_FEEDBACK';

export interface BusinessRiskSignal {
  id: string;
  category: SignalCategory;
  severity: RiskSeverity;
  title: string;
  conditionTriggered: string;
  currentValue: number;
  thresholdValue: number;
  unit: string;
  affectedItem?: string;
  evidence: string;
  actionRequired: string;
}

export interface BusinessOpportunitySignal {
  id: string;
  category: SignalCategory;
  title: string;
  evidence: string;
  estimatedImpact: string;
  suggestedAction: string;
}

export interface BIEngineEvaluationResult {
  riskSignals: BusinessRiskSignal[];
  opportunitySignals: BusinessOpportunitySignal[];
  /** 'UNKNOWN': değerlendirilebilen kural yok; sağlık iddiası yapılamaz. */
  overallHealthStatus: 'EXCELLENT' | 'STABLE' | 'AT_RISK' | 'CRITICAL' | 'UNKNOWN';
  evaluatedRules: number;
  missingInputs: string[];
  summaryCounts: {
    criticalCount: number;
    warningCount: number;
    opportunityCount: number;
  };
}

export type DatasetType =
  | 'financial'
  | 'sales'
  | 'hr'
  | 'inventory'
  | 'operations'
  | 'customer_feedback'
  | 'churn'
  /**
   * Sigortacilik: police, teklif, zeyil, teminat, hasar, muallak, odeme,
   * acente ve reasurans verisi (YAPILACAK P3).
   *
   * NEDEN AYRI TUR: police/hasar verisi `financial` gibi GORUNUR (tutar, tarih,
   * taraf) ama anlami farklidir. "Prim" bir ciro DEGILDIR; "muallak" odenmemis
   * bir borc degil, henuz kesinlesmemis bir yukumluluk TAHMINIDIR;
   * "hasar/prim orani" bir kar marji degildir. Genel finans motoruna
   * baglandiginda bu alanlar sessizce YANLIS KPI uretir.
   *
   * Olculdu (2026-09-03): 21 kolonluk gercek bir police+hasar dosyasi
   * `generic_tabular` olarak siniflandiriliyor, 21 kolonun HICBIRI semantik
   * alana eslenmiyor, yalnizca "tanimlayici istatistik" ve "veri kalitesi"
   * aciliyordu.
   */
  | 'insurance'
  | 'generic_tabular';

export interface QualityIssue {
  column?: string;
  message: string;
  severity: 'high' | 'medium' | 'low';
  recommendation: string;
}

export interface QualityResult {
  score: number;
  dimensions: {
    completeness: number;
    validity: number;
    consistency: number;
    uniqueness: number;
    timeliness: number;
    statisticalReliability: number;
  };
  issues: QualityIssue[];
  blocksAnalysis: boolean;
}

export interface DatasetIntelligenceSummary {
  datasetId: string;
  profileVersion: number;
  classification: {
    primaryType: DatasetType;
    secondaryTypes: DatasetType[];
    scores: Record<string, number>;
    confidenceBand: 'high' | 'medium' | 'low';
    matchedSignals: string[];
    source: 'auto' | 'user_override';
  };
  semanticMapping: import('./server/intelligence/types').SemanticColumnMapping;
  /** Kolon eşleme tablosunda örnek değer göstermek için; sunucu bunu zaten hesaplayıp gönderiyordu, yalnızca istemci tipi eksikti. */
  profile?: import('./server/intelligence/types').DatasetProfile;
  datasetSubtype?: import('./server/intelligence/types').DatasetSubtype;
  capabilities?: import('./server/intelligence/types').DatasetCapability[];
  resultsConfig?: import('./server/intelligence/types').DynamicResultsConfig;
  quality: QualityResult;
  recommendedAnalyses: string[];
  computedAt: string;
}

/**
 * Alan analizi tipleri **sunucudaki tanımdan** yeniden dışa aktarılır.
 *
 * Neden: bu dosyada elle kopyalanmış bir sürüm vardı ve sunucu tarafı
 * "hesaplanamayan metrik null döner" sözleşmesine geçtiğinde güncellenmedi.
 * Tip `totalCost: number` dediği için derleyici `financial.totalCost
 * .toLocaleString()` çağrısını sorunsuz kabul etti; çalışma anında ise maliyet
 * kolonu olmayan her dosyada "Derin Alan Analitiği" sekmesi çöktü.
 *
 * `import type` derlemede tamamen silinir; istemci paketine sunucu kodu girmez.
 */
export type { ForecastTarget } from './server/ml/pipeline';

export type {
  FinancialSpecializedAnalysis,
  SalesSpecializedAnalysis,
  HrSpecializedAnalysis,
  InventorySpecializedAnalysis,
  OperationsSpecializedAnalysis,
  FeedbackSpecializedAnalysis,
  RootCauseDriver,
  RootCauseAnalysisResult,
  SpecializedAnalysisResult,
  SemanticColumnMapping
} from './server/intelligence/types';
