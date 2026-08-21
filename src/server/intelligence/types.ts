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

export type SemanticMappingSource = 'deterministic' | 'ai_resolved' | 'user_override';
export type SemanticMappingStatus = 'mapped' | 'ambiguous' | 'unmapped';
export type SemanticDecisionStatus = 'ACCEPTED' | 'REVIEW_REQUIRED' | 'CONFLICT' | 'UNKNOWN';
export type SemanticCriticality = 'LOW' | 'MEDIUM' | 'HIGH';

export type DatasetSubtype =
  | 'ACCOUNTS_RECEIVABLE' | 'ACCOUNTS_PAYABLE' | 'GENERAL_LEDGER' | 'INVOICES' | 'CASH_TRANSACTIONS'
  | 'ORDERS' | 'ORDER_LINES' | 'PRODUCT_SALES' | 'CUSTOMER_SALES'
  | 'STOCK_LEVELS' | 'STOCK_MOVEMENTS' | 'WAREHOUSE_INVENTORY'
  | 'EMPLOYEE_MASTER' | 'ATTRITION' | 'PAYROLL'
  | 'PRODUCTION' | 'DOWNTIME' | 'QUALITY'
  | 'PRODUCT_REVIEWS' | 'SUPPORT_FEEDBACK'
  | 'GENERAL_TABLE';

export interface SemanticColumnCandidate {
  column: string;
  semanticType?: string;
  score: number;
  confidenceBand: ConfidenceBand;
  evidence: string[];
}

/**
 * Bir fiziksel CSV kolonunun iş sözlüğündeki kanonik karşılığı.
 *
 * `score`, doğruluk olasılığı değil kanıt kapsama puanıdır. Düşük güvenli veya
 * çakışmalı eşleşmeler hesaplama motorlarına kesin kolon gibi verilmez.
 */
export interface SemanticColumnMatch {
  field: string;
  /** Uppercase business concept from the canonical registry. */
  semanticType?: string;
  label: string;
  criticality?: SemanticCriticality;
  autoAcceptThreshold?: number;
  decisionStatus?: SemanticDecisionStatus;
  required: boolean;
  column: string | null;
  score: number;
  confidenceBand: ConfidenceBand;
  status: SemanticMappingStatus;
  source: SemanticMappingSource;
  candidates: SemanticColumnCandidate[];
  conflictReason: string | null;
  explanation: string;
}

/** Column-first view used by review UI and audit APIs. */
export interface SemanticSourceColumnMapping {
  sourceColumn: string;
  semanticType: string | null;
  confidence: number;
  status: SemanticDecisionStatus;
  evidence: string[];
  alternatives: Array<{ semanticType: string; confidence: number }>;
}

export interface SemanticMappingConflict {
  field: string;
  competingField?: string;
  columns: string[];
  reason: string;
}

export interface SemanticColumnMapping {
  version: number;
  datasetType: DatasetType;
  datasetSubtype?: DatasetSubtype;
  fields: SemanticColumnMatch[];
  columnMappings?: SemanticSourceColumnMapping[];
  assignments: Record<string, string | null>;
  conflicts: SemanticMappingConflict[];
  coveragePct: number;
  requiredCoveragePct: number;
  confidenceBand: ConfidenceBand;
  requiresExpertReview: boolean;
  expertEligibleFields: string[];
  resolvedAt: string | null;
}

export type CapabilityStatus = 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE';

export interface DatasetCapability {
  id: string;
  label: string;
  status: CapabilityStatus;
  missingRequiredFields: string[];
  optionalMissingFields: string[];
  reason: string;
}

export type ResultWidgetType =
  | 'metric' | 'time_series' | 'bar' | 'horizontal_ranking' | 'distribution'
  | 'forecast' | 'aging' | 'ranking_table' | 'data_table' | 'insight'
  | 'capability_notice' | 'data_quality';

export interface DynamicResultWidget {
  id: string;
  type: ResultWidgetType;
  title: string;
  capabilityId?: string;
  metric?: string;
  dimension?: string;
  limit?: number;
  section: 'executive' | 'detail';
  decisionLink?: boolean;
  notice?: string;
}

export interface DynamicResultsConfig {
  version: number;
  datasetType: DatasetType;
  datasetSubtype: DatasetSubtype;
  summary: { available: number; partial: number; unavailable: number };
  widgets: DynamicResultWidget[];
}

export interface DatasetIntelligence {
  datasetId: string;
  profileVersion: number;
  profile: DatasetProfile;
  classification: SemanticClassification;
  semanticMapping: SemanticColumnMapping;
  datasetSubtype?: DatasetSubtype;
  capabilities?: DatasetCapability[];
  resultsConfig?: DynamicResultsConfig;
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

export type FinancialStatementKind =
  | 'invoice_or_revenue'
  | 'income_statement'
  | 'balance_sheet'
  | 'trial_balance'
  | 'general_ledger'
  | 'account_statement'
  | 'fixed_assets'
  | 'cash_flow_statement'
  | 'tax_report'
  | 'bank_transactions'
  | 'generic_financial';

export interface FinancialStatementSummary {
  kind: FinancialStatementKind;
  label: string;
  metrics: Array<{
    key: string;
    label: string;
    value: number | null;
    sourceColumn: string | null;
    aggregation: 'sum' | 'latest' | 'difference' | 'count';
    format: 'currency' | 'number' | 'percent';
  }>;
  period: string | null;
  balanceCheck: {
    leftLabel: string;
    rightLabel: string;
    difference: number;
    balanced: boolean;
  } | null;
  rowsAnalyzed: number;
  warnings: string[];
}

export interface FinancialSpecializedAnalysis {
  /** Satış faturası dışındaki finansal tablolar için, tablo türüne özel özet. */
  statementSummary: FinancialStatementSummary | null;
  /** Açık müşteri/tedarikçi belgeleri için vade ve mutabakat özeti. */
  openItemAging: {
    direction: 'receivable' | 'payable' | 'mixed' | 'unknown';
    asOfDate: string;
    asOfSource: 'file' | 'latest_available_date';
    totalOpen: number | null;
    overdueOpen: number | null;
    notDueOpen: number | null;
    dueDateCoveragePct: number;
    buckets: Array<{ key: 'not_due' | '1_30' | '31_60' | '61_90' | '90_plus' | 'unknown'; label: string; amount: number; documentCount: number }>;
    topCounterparties: Array<{ counterparty: string; openAmount: number; overdueAmount: number; documentCount: number; oldestOverdueDays: number | null }>;
    reconciliation: {
      documentTotal: number | null;
      settledTotal: number | null;
      openTotal: number | null;
      difference: number | null;
      balanced: boolean | null;
    };
    currencies: string[];
    reportingCurrency: string | null;
    sourceColumns: {
      counterparty: string | null;
      document: string | null;
      documentDate: string | null;
      dueDate: string | null;
      asOfDate: string | null;
      originalAmount: string | null;
      settledAmount: string | null;
      openAmount: string | null;
      currency: string | null;
    };
    rowsAnalyzed: number;
    rowsSkipped: number;
    warnings: string[];
  } | null;
  /**
   * Farklı para birimleri karışıksa ve kur bilgisi yoksa `null` — toplanmış
   * bir sayı gösterilemez, çünkü 1000 TL ile 1000 USD'nin toplamı diye bir
   * büyüklük yoktur.
   */
  totalRevenue: number | null;
  /** Maliyet tam bilinmiyorsa null — 0 değil. Bkz. `costDataStatus`. */
  totalCost: number | null;
  grossProfit: number | null;
  grossMarginPct: number | null;
  /**
   * Maliyet verisinin ne kadarının BİLİNDİĞİ. Kolonun var olması maliyetin
   * bilindiği anlamına gelmez: KOBİ dosyalarında maliyet kolonu çoğu zaman
   * kısmen doludur. Boş hücreyi 0 saymak maliyeti düşük, marjı yüksek
   * gösterir — üstelik sessizce.
   *
   * `complete` — ciro üreten her satırın maliyeti okunabildi; marj hesaplanır
   * `partial`  — bir kısmı okunabildi; marj, brüt kâr ve başabaş HESAPLANMAZ
   * `missing`  — maliyet kolonu yok ya da hiçbir satırda değer yok
   */
  costDataStatus: 'complete' | 'partial' | 'missing';
  /** Ciro üreten satırların yüzde kaçında maliyet okunabildi (0–100). */
  costCoveragePct: number;
  /**
   * Maliyetin NEREDEN geldiği. Kullanıcı, kendi girdiği bir sayıyı dosyadan
   * ölçülmüş bir maliyet sanmamalı.
   * `none` — hiç maliyet yok
   * `file` — tamamı veri setinden okundu
   * `manual` — tamamı kullanıcının elle girişinden geldi
   * `file_and_manual` — bir kısmı dosyadan, bir kısmı elle
   */
  costSource: 'none' | 'file' | 'manual' | 'file_and_manual';
  /** Maliyeti elle girilen satır sayısı. */
  manualCostRows: number;
  totalTaxKdv: number | null;
  cashRunwayMonths: number | null;
  /**
   * `accrual`: tutarlar belge/fatura tarihine göre dizilmiştir (tahakkuk).
   * `cash`: veri setinde tahsilat/ödeme tarihi kolonu bulundu, gerçek nakit bazı.
   */
  flowBasis: 'accrual' | 'cash';
  /**
   * `outflow` ve `net`, maliyet tam bilinmiyorsa null olur: eksik maliyetten
   * türetilmiş bir "net akış" ölçüm değil, yanıltıcı bir tahmindir.
   */
  monthlyCashFlow: Array<{
    month: string;
    inflow: number;
    outflow: number | null;
    tax: number;
    net: number | null;
  }>;
  breakEvenPoint: number | null;
  /** Ciro hangi kolondan okundu: KDV hariç matrah mı, KDV dahil net tutar mı. */
  revenueBasis: 'net_of_tax' | 'gross_of_tax' | 'unknown';
  /**
   * Ciro/gider ayrımının ne kadar sağlam bilgiye dayandığı.
   * `known`   — belge türü veriden okundu ya da kullanıcı açıkça seçti
   * `assumed` — tümü şablon varsayımı; dosya alış listesiyse ciro yanlıştır
   * `partial` — bir kısmı kesin, bir kısmı varsayım
   * `unknown` — kaynak kolonu yok (bu alan eklenmeden önceki veri setleri)
   */
  documentTypeCertainty: 'known' | 'assumed' | 'partial' | 'unknown';
  /** Veride görülen para birimleri (alfabetik). Kolon yoksa boş dizi. */
  currencies: string[];
  /**
   * Tutarların hangi para biriminde raporlandığı. Kur ile çevrildiyse hedef
   * birim; tek para birimi varsa o; karışık ve çevrilemiyorsa `null`.
   */
  reportingCurrency: string | null;
  /** Genel banka/ödeme hareketleri için ayrı özet; `amount` ciro sayılmaz. */
  transactionSummary: {
    transactionCount: number;
    totalProcessedAmount: number;
    inflowAmount: number | null;
    outflowAmount: number | null;
    /** İşlem yönü bütün tutarlı satırlarda biliniyorsa hesaplanır. */
    netFlow: number | null;
    directionCoveragePct: number;
    byType: Array<{ transactionType: string; count: number; amount: number }>;
  } | null;
  /** Kullanılan kolonlar — sonucun neye dayandığı denetlenebilsin diye. */
  sourceColumns: {
    revenue: string | null;
    cost: string | null;
    tax: string | null;
    date: string | null;
    dateKind: 'document' | 'payment' | null;
    transactionAmount: string | null;
    transactionType: string | null;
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
  /** E-ticaret sipariş ekonomisi; satır sayısı ile sipariş sayısını ayırır. */
  commerceSummary: {
    salesBasis: 'net_sales' | 'gross_sales' | 'order_total' | 'line_total' | 'unknown';
    orderCount: number;
    lineItemCount: number;
    unitsSold: number | null;
    grossSales: number | null;
    discounts: number | null;
    returns: number | null;
    netSales: number | null;
    tax: number | null;
    shipping: number | null;
    orderTotal: number | null;
    costOfGoodsSold: number | null;
    grossProfit: number | null;
    grossMarginPct: number | null;
    costCoveragePct: number;
    cancelledOrderCount: number | null;
    refundedOrderCount: number | null;
    returnOrderRatePct: number | null;
    currencies: string[];
    reportingCurrency: string | null;
    statusBreakdown: Array<{ status: string; orderCount: number }>;
    sourceColumns: {
      orderId: string | null;
      status: string | null;
      grossSales: string | null;
      discount: string | null;
      returnAmount: string | null;
      tax: string | null;
      shipping: string | null;
      cost: string | null;
      currency: string | null;
    };
  };
  marketplaceSettlement: {
    commission: number | null;
    paymentFee: number | null;
    shippingCost: number | null;
    advertisingCost: number | null;
    serviceFee: number | null;
    otherDeductions: number | null;
    totalVariableCosts: number | null;
    expectedSettlement: number | null;
    actualSettlement: number | null;
    settlementDifference: number | null;
    contributionProfit: number | null;
    contributionMarginPct: number | null;
    sourceColumns: Record<string, string | null>;
  } | null;
  paymentReconciliation: {
    expectedOrderTotal: number | null;
    capturedPayments: number | null;
    declaredReturns: number | null;
    successfulRefunds: number | null;
    orderPaymentDifference: number | null;
    returnRefundDifference: number | null;
    matched: boolean | null;
    sourceColumns: Record<string, string | null>;
    warnings: string[];
  } | null;
  profitability: {
    byProduct: Array<{ product: string; units: number | null; netSales: number; returns: number; cogs: number; variableCosts: number; contributionProfit: number; contributionMarginPct: number | null }>;
    byChannel: Array<{ channel: string; units: number | null; netSales: number; returns: number; cogs: number; variableCosts: number; contributionProfit: number; contributionMarginPct: number | null }>;
    byReturnReason: Array<{ reason: string; returnAmount: number | null; returnedUnits: number | null; lineCount: number }>;
    allocationCoveragePct: number;
    warnings: string[];
  } | null;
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
  /** Açık arıza bayrağı veya arıza türü kolonları yoksa null. */
  failureCount: number | null;
  failureRatePct: number | null;
  /** Dosyadaki gerçek arıza türü bayraklarının dağılımı; tahmin içermez. */
  failureBreakdown: Array<{ failureType: string; count: number; ratePct: number }>;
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
