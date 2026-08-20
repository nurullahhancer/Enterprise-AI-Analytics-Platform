import type { ColumnKind } from '../ml/parser';
import type { DatasetType, QualityIssue, QualityResult, RiskSeverity, SignalCategory } from '../../types';

export type ColumnRole = 'identifier' | 'metric' | 'dimension' | 'datetime' | 'text' | 'unknown';

export type DateFrequency = 'daily' | 'weekly' | 'monthly' | 'irregular' | null;

export interface DetailedColumnProfile {
  name: string;
  type: ColumnKind;
  nullRate: number; // 0 to 100
  uniqueCount: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  median: number | null;
  p25: number | null;
  p75: number | null;
  stdDev: number | null;
  outlierCount: number;
  outlierRate: number; // 0 to 100 (IQR method)
  cardinalityRatio: number; // uniqueCount / rowCount (0 to 1)
  isConstant: boolean;
  sampleValues: string[]; // first 5 non-empty values deterministically
  avgTextLength: number;
  role: ColumnRole;
  topValues: Array<{ value: string; count: number }>;
}

export interface DateColumnInfo {
  name: string;
  frequency: DateFrequency;
  minDate: string | null;
  maxDate: string | null;
}

export interface TargetCandidate {
  name: string;
  variance: number;
  mean: number;
}

export interface DatasetProfile {
  rowCount: number;
  columnCount: number;
  columns: DetailedColumnProfile[];
  duplicateRowCount: number;
  duplicateRowRate: number; // 0 to 100
  dateColumns: DateColumnInfo[];
  timeSpanDays: number | null;
  hasTextData: boolean;
  targetCandidates: TargetCandidate[];
}

export type ConfidenceBand = 'high' | 'medium' | 'low';

export interface SemanticClassification {
  primaryType: DatasetType;
  secondaryTypes: DatasetType[];
  scores: Record<DatasetType, number>;
  confidenceBand: ConfidenceBand;
  matchedSignals: string[];
  source: 'auto' | 'user_override';
}

export interface DatasetIntelligence {
  datasetId: string;
  profileVersion: number;
  profile: DatasetProfile;
  classification: SemanticClassification;
  quality: QualityResult;
  recommendedAnalyses: string[];
  computedAt: string;
}

/**
 * Finansal analiz sonucu.
 *
 * Hesaplanamayan her metrik `null` döner ve nedeni `warnings` içinde yazılıdır.
 * Bu bilinçli bir tercihtir: sonuç doğrudan LLM'e "sunucuda hesaplanmış kanıt"
 * olarak veriliyor, dolayısıyla maliyet verisi yokken 0 maliyet varsayıp %100
 * brüt marj üretmek modele yanlış bir gerçeği doğruymuş gibi sunmak olurdu.
 */
/**
 * Her alan motorunun uymak zorunda olduğu denetlenebilirlik sözleşmesi.
 *
 * Kural: **eksik girdi uydurulmaz.** Bir kolon yoksa ondan türeyen metrik
 * `null` döner; makul görünen bir varsayılan üretmek, kullanıcının fark
 * edemeyeceği bir yanlışlık yaratır ve bir analiz ürününde yapılabilecek en
 * pahalı hatadır.
 *
 * Gerçek veriyle ölçülen örnekler: operasyon motoru duruş süresi kolonu yokken
 * her satıra 15 dakika, üretim kolonu yokken 100 adet yazıyordu ve OEE'yi bu
 * uydurma sayılardan hesaplayıp yüzde olarak gösteriyordu. Stok motoru kritik
 * eşiği "mevcut stoğun %25'i" diye uyduruyor, devir hızını ise veriyle hiç
 * ilgisi olmayan 4,2 sabitinden türetiyordu.
 */
export interface EngineAudit {
  /** Sonucun hangi kolonlara dayandığı; kolon bulunamadıysa null. */
  sourceColumns: Record<string, string | null>;
  rowsAnalyzed: number;
  rowsSkipped: number;
  /** Neyin hesaplanamadığı ve nedeni — kullanıcıya gösterilmek üzere. */
  warnings: string[];
}

export interface FinancialSpecializedAnalysis {
  totalRevenue: number;
  /** Maliyet kolonu yoksa null — 0 değil. */
  totalCost: number | null;
  grossProfit: number | null;
  grossMarginPct: number | null;
  totalTaxKdv: number | null;
  cashRunwayMonths: number | null;
  /**
   * `accrual`: tutarlar belge/fatura tarihine göre dizilmiştir (tahakkuk).
   * `cash`: veri setinde tahsilat/ödeme tarihi kolonu bulundu, gerçek nakit bazı.
   */
  flowBasis: 'accrual' | 'cash';
  monthlyCashFlow: Array<{ month: string; inflow: number; outflow: number; tax: number; net: number }>;
  breakEvenPoint: number | null;
  /** Ciro hangi kolondan okundu: KDV hariç matrah mı, KDV dahil net tutar mı. */
  revenueBasis: 'net_of_tax' | 'gross_of_tax' | 'unknown';
  /** Kullanılan kolonlar — sonucun neye dayandığı denetlenebilsin diye. */
  sourceColumns: {
    revenue: string | null;
    cost: string | null;
    tax: string | null;
    date: string | null;
    dateKind: 'document' | 'payment' | null;
  };
  rowsAnalyzed: number;
  rowsSkipped: number;
  warnings: string[];
}

export interface SalesSpecializedAnalysis {
  /** Ciro kolonu yoksa null — 0 değil ve asla uydurulmaz. */
  totalSales: number | null;
  totalOrders: number;
  averageOrderValue: number | null;
  topProductsPareto: Array<{ product: string; revenue: number; sharePct: number; cumulativeSharePct: number; abcClass: 'A' | 'B' | 'C' }>;
  rfmSegments: Array<{ segment: 'Champions' | 'Loyal' | 'Potential' | 'At-Risk' | 'Hibernating' | 'Lost'; count: number; percentage: number; totalRevenue: number }>;
  /** Gerçek veriden hesaplanır; müşteri kimliği veya tarih yoksa boş kalır. */
  cohorts: Array<{ cohortPeriod: string; initialCustomers: number; retentionByPeriod: number[] }>;
  /** Sonucun hangi kolonlara dayandığı — denetlenebilirlik için. */
  sourceColumns: {
    revenue: string | null;
    quantity: string | null;
    product: string | null;
    customer: string | null;
    date: string | null;
  };
  rowsAnalyzed: number;
  rowsSkipped: number;
  warnings: string[];
}

export interface HrSpecializedAnalysis extends EngineAudit {
  totalHeadcount: number;
  departmentBreakdown: Array<{ department: string; count: number; avgSalary: number | null; minSalary: number | null; maxSalary: number | null }>;
  /** Maaş kolonu yoksa null — eşitsizlik ölçülemez. */
  salaryDisparityGini: number | null;
  /** Kıdem kolonu yoksa null; eskiden 2,5 yıl uyduruluyordu. */
  avgTenureYears: number | null;
  /** Risk sinyali üretecek veri yoksa boş kalır. */
  attritionRiskGroups: Array<{ riskLevel: 'low' | 'medium' | 'high'; count: number; departments: string[] }>;
}

export interface InventorySpecializedAnalysis extends EngineAudit {
  totalSkus: number;
  totalStockQty: number | null;
  /** Kritik eşik kolonu yoksa null: eşiksiz "kritik stok" tanımlanamaz. */
  criticalStockCount: number | null;
  criticalItems: Array<{ sku: string; currentStock: number; safetyStock: number | null; reorderPoint: number | null; status: 'critical' | 'warning' | 'normal' | 'unknown' }>;
  /** Satış/çıkış verisi olmadan devir hızı hesaplanamaz; eskiden 4,2 sabitinden türetiliyordu. */
  turnoverVelocityRate: number | null;
  estimatedDaysOfInventory: number | null;
}

export interface OperationsSpecializedAnalysis extends EngineAudit {
  totalOperations: number;
  /** Duruş kolonu yoksa null; eskiden her satıra 15 dakika yazılıyordu. */
  averageDowntimeMinutes: number | null;
  /** OEE üç bileşen ister (kullanılabilirlik, performans, kalite); eksikse null. */
  oeeEstimatedPct: number | null;
  shiftPerformance: Array<{ shift: string; output: number | null; downtime: number | null; efficiencyPct: number | null }>;
}

export interface FeedbackSpecializedAnalysis extends EngineAudit {
  /** Puan kolonundan gelir; yoksa null. Metinden puan uydurulmaz. */
  averageSentimentScore: number | null;
  /** Puanın hangi ölçekte olduğu (ör. 5 veya 10); ölçek bilinmeden sayı yorumlanamaz. */
  sentimentScoreScale: number | null;
  sentimentDistribution: { positive: number; neutral: number; negative: number };
  topComplaintThemes: Array<{ theme: string; frequency: number; severity: 'low' | 'medium' | 'high'; sentimentImpact: number }>;
}

export interface RootCauseDriver {
  dimension: string;
  value: string;
  impactScore: number; // contribution %
  direction: 'negative' | 'positive';
  baselineAverage: number;
  currentValue: number;
  narrative: string;
}

export interface RootCauseAnalysisResult {
  targetMetric: string;
  overallChangePct: number;
  primaryDrivers: RootCauseDriver[];
  summaryNarrative: string;
}

export interface SpecializedAnalysisResult {
  type: DatasetType;
  financial?: FinancialSpecializedAnalysis;
  sales?: SalesSpecializedAnalysis;
  hr?: HrSpecializedAnalysis;
  inventory?: InventorySpecializedAnalysis;
  operations?: OperationsSpecializedAnalysis;
  feedback?: FeedbackSpecializedAnalysis;
  rootCause?: RootCauseAnalysisResult | null;
}

export { DatasetType, QualityIssue, QualityResult };
