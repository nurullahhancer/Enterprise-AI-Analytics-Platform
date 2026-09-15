import type {
  DatasetCapability,
  DatasetProfile,
  DatasetSubtype,
  DatasetType,
  QualityResult,
  SemanticColumnMapping
} from './types';
import { SEMANTIC_REGISTRY } from './semanticRegistry';

/**
 * `missingRequiredFields`/`optionalMissingFields` ham iç kodlar taşır
 * (`MIN_OBSERVATIONS_30`, `ORDER_DATE` gibi) — bunlar `semanticPlatform.test.ts`
 * tarafından doğrudan denetlendiği için bu diziler DEĞİŞTİRİLMEDİ. Ölçüldü:
 * bu ham kodlar Dashboard'un "Analiz Kapsamı" panelinde kullanıcıya
 * OLDUĞU GİBİ gösteriliyordu ("Eksik zorunlu alanlar: MIN_OBSERVATIONS_30,
 * MIN_CUSTOMERS_5, MIN_TIME_POINTS_12, MIN_HISTORY_180_DAYS") — bir iş
 * kullanıcısı için tamamen anlamsız teknik jargon. Bu yardımcı yalnız
 * kullanıcıya gösterilen `reason`/`limitations` METİNLERİNİ insancıllaştırır.
 */
const SPECIAL_CAPABILITY_CODE_LABELS: Record<string, string> = {
  ELIGIBILITY_PROFILE: 'veri profili çıkarılamadı',
  MIN_OBSERVATIONS_30: 'en az 30 satır veri',
  MIN_TIME_POINTS_12: 'en az 12 farklı tarih/zaman noktası',
  MIN_CUSTOMERS_5: 'en az 5 farklı müşteri',
  REPEAT_CUSTOMER_HISTORY: 'tekrar eden müşteri kayıtları (aynı müşterinin birden fazla siparişi)'
};

function fieldLabel(id: string): string {
  return SEMANTIC_REGISTRY.find((entry) => entry.id === id)?.label ?? id;
}

function humanizeCapabilityCode(code: string): string {
  const historyMatch = code.match(/^MIN_HISTORY_(\d+)_DAYS$/);
  if (historyMatch) return `en az ${historyMatch[1]} günlük geçmiş veri`;
  if (SPECIAL_CAPABILITY_CODE_LABELS[code]) return SPECIAL_CAPABILITY_CODE_LABELS[code];
  // `requiredAny` alternatifleri "ORDER_ID + CUSTOMER_ID veya SKU + QUANTITY"
  // biçiminde tek bir dize olarak eklenir; iç kodları da insancıllaştır.
  if (code.includes(' veya ') || code.includes(' + ')) {
    return code
      .split(' veya ')
      .map((alternative) => alternative.split(' + ').map((id) => fieldLabel(id.trim())).join(' + '))
      .join(' veya ');
  }
  return fieldLabel(code);
}

function humanizeCapabilityCodes(codes: string[]): string {
  return codes.map(humanizeCapabilityCode).join(', ');
}

interface CapabilityDefinition {
  id: string;
  label: string;
  datasetTypes: DatasetType[];
  required: string[];
  /** At least one complete alternative must be present. */
  requiredAny?: string[][];
  optional?: string[];
  partialWhenOptionalMissing?: boolean;
}

export const CAPABILITY_REGISTRY: readonly CapabilityDefinition[] = Object.freeze([
  { id: 'SALES_ANALYSIS', label: 'Satış analizi', datasetTypes: ['sales'], required: ['NET_REVENUE'] },
  { id: 'SALES_TREND', label: 'Satış trendi', datasetTypes: ['sales'], required: ['ORDER_DATE', 'NET_REVENUE'] },
  { id: 'REVENUE_FORECAST', label: 'Satış tahmini', datasetTypes: ['sales'], required: ['ORDER_DATE', 'NET_REVENUE'] },
  { id: 'PRODUCT_RANKING', label: 'Ürün sıralaması', datasetTypes: ['sales'], required: ['PRODUCT_NAME', 'NET_REVENUE'], optional: ['SKU', 'QUANTITY'] },
  { id: 'RFM', label: 'RFM müşteri analizi', datasetTypes: ['sales'], required: ['CUSTOMER_ID', 'ORDER_DATE', 'NET_REVENUE'] },
  { id: 'CUSTOMER_COHORT', label: 'Müşteri kohort analizi', datasetTypes: ['sales'], required: ['CUSTOMER_ID', 'ORDER_DATE'] },
  { id: 'CHURN_ANALYSIS', label: 'Müşteri kayıp riski analizi', datasetTypes: ['sales'], required: ['CUSTOMER_ID', 'ORDER_DATE'] },
  { id: 'TRUE_PROFITABILITY', label: 'Gerçek kârlılık', datasetTypes: ['sales', 'financial'], required: ['NET_REVENUE', 'PRODUCT_COST'], optional: ['SHIPPING_COST', 'MARKETPLACE_COMMISSION', 'PAYMENT_FEE', 'AD_SPEND', 'REFUND_AMOUNT'], partialWhenOptionalMissing: true },
  /**
   * MIZAN TARIH TASIMAZ -- tanim motorun GERCEK kosuluyla hizali.
   *
   * Onceki tanim `TRANSACTION_DATE` sart kosuyor, borc/alacagi yalnizca
   * "istege bagli" sayiyordu. Oysa mizan bir ANLIK GORUNTUDUR: satir bazli
   * tarihi yoktur ve olmasi da gerekmez. Ozeti uretebilmek icin gereken sey
   * HESAP KODUDUR -- Tekduzen Hesap Plani mevzuatla sabit oldugu icin `100`
   * kasa, `120` alici, `600` yurtici satistir; anlam koddan gelir.
   *
   * OLCULEN CELISKI (2026-09-12, calisan uygulamada goruldu): gercek bir Logo
   * mizani icin `MuhasebeAnalizi` paneli ozetin TAMAMINI uretiyordu (nakit
   * 3.800, mizan 18.200/18.200, denk), ama bir sekme ondeki "Analiz Kapsami"
   * ayni dosya icin "Muhasebe ozeti kullanilamiyor. Eksik zorunlu alanlar:
   * Islem/Muhasebe Tarihi" diyordu. Motor `financial.ts` icinde 2026-09-05'te
   * duzeltilmis, yetenek kaydi guncellenmemisti; urun kendi kendisiyle celisip
   * kullaniciya calisan bir ozeti "yok" diye bildiriyordu.
   *
   * Kosul `financial.ts` icindeki `hesapKoduIndex >= 0 && (borcIndex >= 0 ||
   * alacakIndex >= 0)` ifadesinin BIREBIR karsiligidir; ikisi birlikte
   * degismelidir.
   */
  { id: 'ACCOUNTING_SUMMARY', label: 'Muhasebe özeti', datasetTypes: ['financial'], required: ['ACCOUNT_CODE'], requiredAny: [['DEBIT_AMOUNT'], ['CREDIT_AMOUNT']], optional: ['TRANSACTION_DATE', 'INVOICE_TOTAL', 'EXPENSE_AMOUNT'] },
  { id: 'RECEIVABLE_ANALYSIS', label: 'Alacak analizi', datasetTypes: ['financial'], required: ['OUTSTANDING_AMOUNT'], optional: ['CUSTOMER_NAME', 'COUNTERPARTY_NAME', 'DUE_DATE'] },
  { id: 'OVERDUE_RECEIVABLES', label: 'Vadesi geçmiş alacaklar', datasetTypes: ['financial'], required: ['DUE_DATE', 'OUTSTANDING_AMOUNT'] },
  { id: 'RECEIVABLE_AGING', label: 'Alacak yaşlandırma', datasetTypes: ['financial'], required: ['DUE_DATE', 'OUTSTANDING_AMOUNT'], optional: ['CUSTOMER_NAME', 'COUNTERPARTY_NAME'] },
  { id: 'PAYABLE_ANALYSIS', label: 'Borç analizi', datasetTypes: ['financial'], required: ['PAYABLE_AMOUNT'], optional: ['DUE_DATE', 'SUPPLIER_ACCOUNT'] },
  { id: 'CASH_FLOW', label: 'Nakit akışı', datasetTypes: ['financial'], required: ['TRANSACTION_DATE'], requiredAny: [['PAYMENT_AMOUNT'], ['TRANSACTION_AMOUNT']], optional: ['TRANSACTION_DIRECTION'], partialWhenOptionalMissing: true },
  { id: 'BANK_ACTIVITY', label: 'Banka hareket analizi', datasetTypes: ['financial'], required: ['TRANSACTION_DATE', 'TRANSACTION_AMOUNT'], optional: ['TRANSACTION_DIRECTION', 'VALUE_DATE', 'BANK_ACCOUNT', 'PAYMENT_REFERENCE', 'REMITTANCE_INFORMATION', 'CURRENCY'] },
  { id: 'STOCK_LEVEL_ANALYSIS', label: 'Stok seviyesi', datasetTypes: ['inventory'], required: ['SKU', 'STOCK_QUANTITY'] },
  { id: 'LOW_STOCK_RANKING', label: 'Kritik stok sıralaması', datasetTypes: ['inventory'], required: ['SKU', 'STOCK_QUANTITY'], optional: ['REORDER_POINT', 'SAFETY_STOCK'] },
  { id: 'STOCKOUT_RISK', label: 'Stok tükenme riski', datasetTypes: ['inventory'], required: ['SKU', 'STOCK_QUANTITY'], optional: ['STOCK_OUTFLOW', 'ORDER_DATE'] },
  { id: 'STOCK_VALUE', label: 'Stok değeri', datasetTypes: ['inventory'], required: ['STOCK_VALUE'], optional: ['SKU', 'WAREHOUSE'] },
  { id: 'LOT_TRACEABILITY', label: 'Parti/lot izlenebilirliği', datasetTypes: ['inventory'], required: ['GTIN', 'LOT_NUMBER'], optional: ['EXPIRATION_DATE', 'WAREHOUSE', 'SSCC'] },
  { id: 'LOGISTICS_UNIT_TRACEABILITY', label: 'Lojistik birim izlenebilirliği', datasetTypes: ['inventory'], required: ['SSCC'], optional: ['GTIN', 'LOT_NUMBER', 'EXPIRATION_DATE', 'WAREHOUSE'] },
  { id: 'SENTIMENT_ANALYSIS', label: 'Duygu analizi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT'], optional: ['RATING'] },
  { id: 'RATING_ANALYSIS', label: 'Puan analizi', datasetTypes: ['customer_feedback'], required: ['RATING'] },
  { id: 'COMPLAINT_TOPICS', label: 'Şikâyet konu analizi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT'], optional: ['PRODUCT_REFERENCE'] },
  { id: 'SENTIMENT_TREND', label: 'Duygu trendi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT', 'REVIEW_DATE'] },
  { id: 'SUPPORT_TICKET_ANALYSIS', label: 'Destek talebi analizi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT', 'TICKET_STATUS'], optional: ['TICKET_SUBJECT', 'TICKET_PRIORITY', 'TICKET_TYPE', 'ASSIGNEE_ID', 'FEEDBACK_CHANNEL'] },
  { id: 'REVIEW_TRUST_SIGNALS', label: 'Yorum güven sinyalleri', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT'], optional: ['VERIFIED_PURCHASE', 'COLLECTION_METHOD', 'PRODUCT_GTIN', 'PRODUCT_SKU', 'BRAND', 'REVIEW_LANGUAGE', 'REVIEW_COUNTRY'], partialWhenOptionalMissing: true },
  { id: 'HR_OVERVIEW', label: 'İK özeti', datasetTypes: ['hr'], required: ['EMPLOYEE_ID'], optional: ['DEPARTMENT', 'JOB_ROLE'] },
  { id: 'ATTRITION_ANALYSIS', label: 'Çalışan kaybı analizi', datasetTypes: ['hr'], required: ['ATTRITION_FLAG'], optional: ['DEPARTMENT', 'TENURE'] },
  { id: 'PAYROLL_ANALYSIS', label: 'Ücret analizi', datasetTypes: ['hr'], required: ['SALARY_AMOUNT'], optional: ['DEPARTMENT', 'JOB_ROLE'] },
  { id: 'EMPLOYEE_LIFECYCLE', label: 'Çalışan yaşam döngüsü', datasetTypes: ['hr'], required: ['EMPLOYEE_ID', 'EMPLOYMENT_STATUS'], optional: ['HIRE_DATE', 'EMPLOYMENT_END_DATE', 'MANAGER_ID', 'FTE'] },
  { id: 'WORKFORCE_STRUCTURE', label: 'Organizasyon yapısı', datasetTypes: ['hr'], required: ['EMPLOYEE_ID'], optional: ['COMPANY', 'BUSINESS_UNIT', 'DEPARTMENT', 'DIVISION', 'WORK_LOCATION', 'MANAGER_ID'], partialWhenOptionalMissing: true },
  { id: 'ATTENDANCE_ANALYSIS', label: 'Devam ve mesai analizi', datasetTypes: ['hr'], required: ['EMPLOYEE_ID'], optional: ['OVERTIME_HOURS', 'ABSENCE_DAYS', 'LEAVE_BALANCE'], partialWhenOptionalMissing: true },
  { id: 'CHURN_OVERVIEW', label: 'Müşteri kaybı özeti', datasetTypes: ['churn'], required: ['CUSTOMER_ID'], optional: ['CONTRACT_TYPE', 'TENURE'] },
  { id: 'CHURN_RATE_ANALYSIS', label: 'Churn oranı analizi', datasetTypes: ['churn'], required: ['CHURN_FLAG'] },
  { id: 'CHURN_RISK_SEGMENTATION', label: 'Churn risk segmentasyonu', datasetTypes: ['churn'], required: ['CHURN_FLAG'], optional: ['TENURE', 'CONTRACT_TYPE', 'MONTHLY_CHARGE'], partialWhenOptionalMissing: true },
  { id: 'CHURN_REVENUE_IMPACT', label: 'Churn gelir etkisi', datasetTypes: ['churn'], required: ['CHURN_FLAG', 'MONTHLY_CHARGE'] },
  { id: 'OPERATIONS_OVERVIEW', label: 'Operasyon özeti', datasetTypes: ['operations'], required: ['OUTPUT_QUANTITY'], optional: ['OPERATION_DATE', 'MACHINE'] },
  { id: 'DOWNTIME_ANALYSIS', label: 'Duruş analizi', datasetTypes: ['operations'], required: ['DOWNTIME'], optional: ['MACHINE', 'SHIFT'] },
  { id: 'QUALITY_ANALYSIS', label: 'Kalite analizi', datasetTypes: ['operations'], required: ['DEFECT_QUANTITY'], optional: ['OUTPUT_QUANTITY', 'MACHINE'] },
  { id: 'SHIPMENT_TRACKING', label: 'Sevkiyat ve teslimat takibi', datasetTypes: ['operations'], required: ['TRACKING_NUMBER'], optional: ['CARRIER', 'DISPATCH_DATE', 'PROMISED_DELIVERY_DATE', 'DELIVERY_DATE', 'OPERATION_STATUS'] },
  { id: 'DELIVERY_SLA', label: 'Teslimat SLA analizi', datasetTypes: ['operations'], required: ['PROMISED_DELIVERY_DATE', 'DELIVERY_DATE'], optional: ['TRACKING_NUMBER', 'CARRIER', 'DOWNTIME'] },
  { id: 'EPCIS_TRACEABILITY', label: 'EPCIS olay izlenebilirliği', datasetTypes: ['operations'], required: ['EVENT_TYPE', 'BUSINESS_STEP', 'TRACEABLE_OBJECT'], optional: ['DISPOSITION', 'READ_POINT', 'BUSINESS_LOCATION', 'OPERATION_DATE'] },
  /**
   * SIGORTA (YAPILACAK P3).
   *
   * `required` alanlari BILEREK dar: her yetenek yalnizca hesabi icin
   * matematiksel olarak ZORUNLU alanlari ister; eksik olan opsiyoneller
   * sonucu daraltir ama yetenegi kapatmaz.
   *
   * `OUTSTANDING_RESERVE` (muallak) gerceklesmis hasar hesabinda zorunludur:
   * yalnizca odenen tazminata bakmak, henuz odenmemis yukumlulugu yok sayar ve
   * hasar yukunu SISTEMATIK olarak dusuk gosterir.
   */
  { id: 'INSURANCE_PORTFOLIO_OVERVIEW', label: 'Portföy özeti (prim üretimi)', datasetTypes: ['insurance'], required: ['GROSS_PREMIUM'], optional: ['LINE_OF_BUSINESS', 'POLICY_START_DATE', 'AGENCY_CODE', 'DISTRIBUTION_CHANNEL'], partialWhenOptionalMissing: true },
  { id: 'INSURANCE_LOSS_RATIO', label: 'Hasar/prim oranı', datasetTypes: ['insurance'], required: ['GROSS_PREMIUM', 'CLAIM_PAID'], optional: ['OUTSTANDING_RESERVE', 'EARNED_PREMIUM', 'LINE_OF_BUSINESS'], partialWhenOptionalMissing: true },
  { id: 'INSURANCE_CLAIM_FREQUENCY', label: 'Hasar frekansı ve şiddeti', datasetTypes: ['insurance'], required: ['POLICY_NUMBER', 'CLAIM_NUMBER'], optional: ['CLAIM_PAID', 'OUTSTANDING_RESERVE', 'LINE_OF_BUSINESS'], partialWhenOptionalMissing: true },
  { id: 'INSURANCE_RESERVE_DEVELOPMENT', label: 'Muallak ve gerçekleşmiş hasar', datasetTypes: ['insurance'], required: ['OUTSTANDING_RESERVE'], optional: ['CLAIM_PAID', 'LINE_OF_BUSINESS', 'CLAIM_STATUS'], partialWhenOptionalMissing: true },
  { id: 'INSURANCE_CLAIM_DURATION', label: 'Hasar kapanış süresi', datasetTypes: ['insurance'], required: ['CLAIM_NOTIFICATION_DATE', 'CLAIM_CLOSE_DATE'], optional: ['CLAIM_STATUS', 'LINE_OF_BUSINESS'] },
  { id: 'INSURANCE_AGENCY_PERFORMANCE', label: 'Acente/kanal performansı', datasetTypes: ['insurance'], required: ['GROSS_PREMIUM', 'AGENCY_CODE'], optional: ['COMMISSION_AMOUNT', 'CLAIM_PAID', 'REGION', 'DISTRIBUTION_CHANNEL'], partialWhenOptionalMissing: true },

  { id: 'DESCRIPTIVE_STATISTICS', label: 'Tanımlayıcı istatistikler', datasetTypes: ['generic_tabular', 'insurance'], required: [] },
  { id: 'DATA_QUALITY', label: 'Veri kalitesi', datasetTypes: ['generic_tabular', 'sales', 'financial', 'inventory', 'customer_feedback', 'hr', 'operations', 'churn', 'insurance'], required: [] }
]);

export function verifiedSemanticTypes(mapping: SemanticColumnMapping): Set<string> {
  const fields = new Set(mapping.fields
    .filter((item) => item.status === 'mapped' && item.column && item.decisionStatus !== 'CONFLICT')
    .map((item) => item.semanticType ?? item.field));

  // engines/sales.ts (hasDerivedLineRevenue) ciroyu UNIT_PRICE × QUANTITY'den
  // zaten doğru hesaplayıp gösteriyor; net gelir kolonu olmayan ama birim
  // fiyat + adet taşıyan dosyalarda (ör. Online Retail) eligibility bu
  // türetilmiş geliri görmezden gelip satış analizi/tahmin gibi her
  // NET_REVENUE gerektiren yeteneği motorun ürettiği doğru sayıya rağmen
  // kapalı gösteriyordu.
  if (mapping.datasetType === 'sales' && !fields.has('NET_REVENUE') && fields.has('UNIT_PRICE') && fields.has('QUANTITY')) {
    fields.add('NET_REVENUE');
  }
  return fields;
}

export function detectDatasetSubtype(mapping: SemanticColumnMapping): DatasetSubtype {
  const fields = verifiedSemanticTypes(mapping);
  const has = (...ids: string[]) => ids.every((id) => fields.has(id));
  switch (mapping.datasetType) {
    case 'financial':
      if (has('DUE_DATE', 'OUTSTANDING_AMOUNT')) return 'ACCOUNTS_RECEIVABLE';
      if (has('DEBIT_AMOUNT', 'CREDIT_AMOUNT')) return 'GENERAL_LEDGER';
      if (fields.has('PAYMENT_AMOUNT')) return 'CASH_TRANSACTIONS';
      return 'INVOICES';
    case 'sales':
      if (has('ORDER_ID', 'ORDER_DATE')) return 'ORDERS';
      if (has('SKU', 'QUANTITY')) return 'ORDER_LINES';
      if (fields.has('CUSTOMER_ID')) return 'CUSTOMER_SALES';
      return 'PRODUCT_SALES';
    case 'inventory':
      if (fields.has('STOCK_OUTFLOW')) return 'STOCK_MOVEMENTS';
      if (fields.has('WAREHOUSE')) return 'WAREHOUSE_INVENTORY';
      return 'STOCK_LEVELS';
    case 'customer_feedback': return fields.has('PRODUCT_REFERENCE') ? 'PRODUCT_REVIEWS' : 'SUPPORT_FEEDBACK';
    case 'hr': return fields.has('ATTRITION_FLAG') ? 'ATTRITION' : fields.has('SALARY_AMOUNT') ? 'PAYROLL' : 'EMPLOYEE_MASTER';
    case 'churn': return fields.has('CHURN_FLAG') ? 'CHURN_LABELED' : 'CUSTOMER_ACCOUNT';
    case 'operations':
      if (fields.has('TRACKING_NUMBER') || fields.has('CARRIER') || fields.has('DELIVERY_DATE')) return 'SHIPMENTS';
      if (fields.has('EVENT_TYPE') || fields.has('BUSINESS_STEP') || fields.has('TRACEABLE_OBJECT')) return 'TRACEABILITY';
      return fields.has('DOWNTIME') ? 'DOWNTIME' : fields.has('DEFECT_QUANTITY') ? 'QUALITY' : 'PRODUCTION';
    default: return 'GENERAL_TABLE';
  }
}

function mappedField(mapping: SemanticColumnMapping, semanticType: string) {
  return mapping.fields.find((item) =>
    (item.semanticType ?? item.field) === semanticType
    && item.status === 'mapped'
    && item.column
    && item.decisionStatus !== 'CONFLICT'
  );
}

function profileColumn(profile: DatasetProfile | undefined, mapping: SemanticColumnMapping, semanticType: string) {
  const columnName = mappedField(mapping, semanticType)?.column;
  return columnName ? profile?.columns.find((column) => column.name === columnName) : undefined;
}

function mappedDateSpanDays(profile: DatasetProfile | undefined, mapping: SemanticColumnMapping, semanticType: string): number | null {
  const columnName = mappedField(mapping, semanticType)?.column;
  const dateInfo = columnName ? profile?.dateColumns.find((column) => column.name === columnName) : undefined;
  if (!dateInfo?.minDate || !dateInfo.maxDate) return null;
  const start = Date.parse(`${dateInfo.minDate}T00:00:00Z`);
  const end = Date.parse(`${dateInfo.maxDate}T00:00:00Z`);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.round((end - start) / 86_400_000) : null;
}

function confidenceGrade(value: number, status: DatasetCapability['status']): DatasetCapability['confidenceGrade'] {
  if (status === 'UNAVAILABLE') return 'INSUFFICIENT';
  if (value >= 0.9) return 'HIGH';
  if (value >= 0.7) return 'MEDIUM';
  return 'LOW';
}

export function detectCapabilities(
  mapping: SemanticColumnMapping,
  profile?: DatasetProfile,
  quality?: QualityResult
): DatasetCapability[] {
  const availableFields = verifiedSemanticTypes(mapping);
  return CAPABILITY_REGISTRY
    .filter((definition) => definition.datasetTypes.includes(mapping.datasetType))
    .map((definition) => {
      const missingRequiredFields = definition.required.filter((id) => !availableFields.has(id));
      if (definition.requiredAny && !definition.requiredAny.some((alternative) => alternative.every((id) => availableFields.has(id)))) {
        missingRequiredFields.push(definition.requiredAny.map((alternative) => alternative.join(' + ')).join(' veya '));
      }
      const optionalMissingFields = (definition.optional ?? []).filter((id) => !availableFields.has(id));
      const evidence: string[] = [];
      const limitations: string[] = [];

      for (const semanticType of [...definition.required, ...(definition.optional ?? [])]) {
        const field = mappedField(mapping, semanticType);
        if (field?.column) evidence.push(`${semanticType} -> ${field.column} (mapping=${field.score.toFixed(2)})`);
      }
      if (profile) evidence.push(`sample_size=${profile.rowCount}`);
      if (quality) evidence.push(`data_quality=${quality.score}/100`);

      if (missingRequiredFields.length === 0 && definition.id === 'REVENUE_FORECAST') {
        if (!profile) {
          missingRequiredFields.push('ELIGIBILITY_PROFILE');
        } else {
          const dateColumn = profileColumn(profile, mapping, 'ORDER_DATE');
          const spanDays = mappedDateSpanDays(profile, mapping, 'ORDER_DATE');
          if (profile.rowCount < 30) missingRequiredFields.push('MIN_OBSERVATIONS_30');
          if (!dateColumn || dateColumn.uniqueCount < 12) missingRequiredFields.push('MIN_TIME_POINTS_12');
          if (spanDays === null || spanDays < 60) missingRequiredFields.push('MIN_HISTORY_60_DAYS');
          if (spanDays !== null) evidence.push(`history_days=${spanDays}`);
          if (dateColumn) evidence.push(`distinct_time_points=${dateColumn.uniqueCount}`);
        }
      }

      if (missingRequiredFields.length === 0 && ['RFM', 'CUSTOMER_COHORT', 'CHURN_ANALYSIS'].includes(definition.id)) {
        if (!profile) {
          missingRequiredFields.push('ELIGIBILITY_PROFILE');
        } else {
          const customerColumn = profileColumn(profile, mapping, 'CUSTOMER_ID');
          const dateColumn = profileColumn(profile, mapping, 'ORDER_DATE');
          const spanDays = mappedDateSpanDays(profile, mapping, 'ORDER_DATE');
          const minimumSpan = definition.id === 'CHURN_ANALYSIS' ? 180 : definition.id === 'CUSTOMER_COHORT' ? 90 : 30;
          if (profile.rowCount < 30) missingRequiredFields.push('MIN_OBSERVATIONS_30');
          if (!customerColumn || customerColumn.uniqueCount < 5) missingRequiredFields.push('MIN_CUSTOMERS_5');
          if (!dateColumn || dateColumn.uniqueCount < 12) missingRequiredFields.push('MIN_TIME_POINTS_12');
          if (spanDays === null || spanDays < minimumSpan) missingRequiredFields.push(`MIN_HISTORY_${minimumSpan}_DAYS`);
          if (definition.id === 'CHURN_ANALYSIS' && customerColumn && !customerColumn.topValues.some((item) => item.count > 1)) {
            missingRequiredFields.push('REPEAT_CUSTOMER_HISTORY');
          }
          if (customerColumn) evidence.push(`distinct_customers=${customerColumn.uniqueCount}`);
          if (spanDays !== null) evidence.push(`history_days=${spanDays}`);
        }
      }

      if (definition.id === 'CASH_FLOW') {
        if (!availableFields.has('TRANSACTION_DIRECTION')) {
          limitations.push('Nakit giriş/çıkış yönü doğrulanamadığı için net nakit akışı hesaplanamaz.');
        }
        evidence.push('invoice date alone is never accepted as cash movement evidence');
      }

      let status = missingRequiredFields.length > 0
        ? 'UNAVAILABLE' as const
        : definition.partialWhenOptionalMissing && optionalMissingFields.length > 0
          ? 'PARTIAL' as const
          : 'AVAILABLE' as const;
      if (status === 'PARTIAL') limitations.push(`Eksik isteğe bağlı alanlar: ${humanizeCapabilityCodes(optionalMissingFields)}`);
      if (status === 'UNAVAILABLE') limitations.push(`Eksik veya yetersiz girdiler: ${humanizeCapabilityCodes(missingRequiredFields)}`);

      const requiredMatches = definition.required
        .map((id) => mappedField(mapping, id)?.score)
        .filter((score): score is number => score !== undefined);
      const mappingConfidence = requiredMatches.length > 0 ? Math.min(...requiredMatches) : 1;
      // DİKKAT: `quality` verilmediğinde çarpan 1 olur — yani kalite skoru 100
      // olsaydı ne çıkacaksa o. "Bilinmiyor", "kusursuz" ile aynı muamele
      // görür. Üretim yollarının hepsi (`engine.ts`, `datasetIntelligenceDb.ts`)
      // kaliteyi hesaplayıp geçtiği için bu dal şu an yalnız testlerde
      // çalışıyor; ölçülmüş bir zarar olmadığı için davranış değiştirilmedi.
      // Yeni bir çağıran eklenirse kaliteyi geçmesi gerekir.
      const qualityFactor = quality ? 0.5 + quality.score / 200 : 1;
      const statusFactor = status === 'AVAILABLE' ? 1 : status === 'PARTIAL' ? 0.8 : 0;
      const confidence = Math.round(Math.max(0, Math.min(1, mappingConfidence * qualityFactor * statusFactor)) * 100) / 100;

      return {
        id: definition.id,
        label: definition.label,
        status,
        missingRequiredFields,
        optionalMissingFields,
        reason: status === 'UNAVAILABLE'
          ? `Eksik zorunlu alanlar: ${humanizeCapabilityCodes(missingRequiredFields)}`
          : status === 'PARTIAL'
            ? `Kısmi sonuç; eksik alanlar: ${humanizeCapabilityCodes(optionalMissingFields)}`
            : optionalMissingFields.length > 0
              ? `Analiz yapılabilir; isteğe bağlı alanlar eksik: ${humanizeCapabilityCodes(optionalMissingFields)}`
              : 'Gerekli doğrulanmış alanlar ve uygunluk koşulları mevcut.',
        confidence,
        confidenceGrade: confidenceGrade(confidence, status),
        evidence,
        limitations,
        sampleSize: profile?.rowCount ?? null
      };
    });
}
