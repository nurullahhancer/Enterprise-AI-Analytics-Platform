import type { DatasetCapability, DynamicResultWidget, DynamicResultsConfig, SemanticColumnMapping } from './types';
import { detectDatasetSubtype, verifiedSemanticTypes } from './capabilityEngine';
import { resolveCanonicalMetrics } from './semanticMetrics';

interface WidgetRule extends Omit<DynamicResultWidget, 'section'> {
  datasetTypes: SemanticColumnMapping['datasetType'][];
  requiredFields?: string[];
  section?: DynamicResultWidget['section'];
}

export const VISUALIZATION_RULES: readonly WidgetRule[] = Object.freeze([
  { id: 'net_revenue_kpi', datasetTypes: ['sales'], type: 'metric', metric: 'NET_REVENUE', title: 'Net Satış', capabilityId: 'SALES_ANALYSIS' },
  { id: 'sales_trend', datasetTypes: ['sales'], type: 'time_series', dimension: 'ORDER_DATE', metric: 'NET_REVENUE', title: 'Satış Trendi', capabilityId: 'SALES_TREND' },
  { id: 'top_products', datasetTypes: ['sales'], type: 'horizontal_ranking', dimension: 'PRODUCT_NAME', metric: 'NET_REVENUE', limit: 10, title: 'En Çok Satış Yapan Ürünler', capabilityId: 'PRODUCT_RANKING' },
  { id: 'sales_forecast', datasetTypes: ['sales'], type: 'forecast', dimension: 'ORDER_DATE', metric: 'NET_REVENUE', title: 'Satış Tahmini', capabilityId: 'REVENUE_FORECAST', section: 'detail' },
  { id: 'profitability_notice', datasetTypes: ['sales', 'financial'], type: 'capability_notice', title: 'Kârlılık Kapsamı', capabilityId: 'TRUE_PROFITABILITY', section: 'executive' },

  { id: 'invoice_total_kpi', datasetTypes: ['financial'], type: 'metric', metric: 'INVOICE_TOTAL', title: 'Fatura Toplamı', requiredFields: ['INVOICE_TOTAL'] },
  { id: 'outstanding_kpi', datasetTypes: ['financial'], type: 'metric', metric: 'OUTSTANDING_AMOUNT', title: 'Toplam Alacak', capabilityId: 'RECEIVABLE_ANALYSIS' },
  { id: 'receivable_aging', datasetTypes: ['financial'], type: 'aging', dimension: 'DUE_DATE', metric: 'OUTSTANDING_AMOUNT', title: 'Alacak Yaşlandırma', capabilityId: 'RECEIVABLE_AGING' },
  { id: 'customer_receivables', datasetTypes: ['financial'], type: 'ranking_table', dimension: 'CUSTOMER_NAME', metric: 'OUTSTANDING_AMOUNT', limit: 20, title: 'Müşteri Alacakları', capabilityId: 'RECEIVABLE_ANALYSIS', section: 'detail' },
  { id: 'cash_flow', datasetTypes: ['financial'], type: 'time_series', dimension: 'TRANSACTION_DATE', metric: 'PAYMENT_AMOUNT', title: 'Nakit Akışı', capabilityId: 'CASH_FLOW', section: 'detail' },
  { id: 'bank_activity', datasetTypes: ['financial'], type: 'time_series', dimension: 'TRANSACTION_DATE', metric: 'TRANSACTION_AMOUNT', title: 'Banka Hareket Hacmi', capabilityId: 'BANK_ACTIVITY', section: 'detail' },

  { id: 'stock_quantity_kpi', datasetTypes: ['inventory'], type: 'metric', metric: 'STOCK_QUANTITY', title: 'Toplam Stok', capabilityId: 'STOCK_LEVEL_ANALYSIS' },
  { id: 'low_stock', datasetTypes: ['inventory'], type: 'horizontal_ranking', dimension: 'SKU', metric: 'STOCK_QUANTITY', limit: 15, title: 'Kritik Stoklar', capabilityId: 'LOW_STOCK_RANKING' },
  { id: 'stock_value', datasetTypes: ['inventory'], type: 'metric', metric: 'STOCK_VALUE', title: 'Tahmini Stok Değeri', capabilityId: 'STOCK_VALUE' },
  { id: 'lot_traceability', datasetTypes: ['inventory'], type: 'data_table', title: 'Parti/Lot İzlenebilirliği', capabilityId: 'LOT_TRACEABILITY', section: 'detail' },
  { id: 'logistics_unit_traceability', datasetTypes: ['inventory'], type: 'data_table', title: 'Lojistik Birim İzlenebilirliği', capabilityId: 'LOGISTICS_UNIT_TRACEABILITY', section: 'detail' },

  { id: 'review_count', datasetTypes: ['customer_feedback'], type: 'metric', metric: 'REVIEW_TEXT', title: 'Yorum Sayısı', capabilityId: 'SENTIMENT_ANALYSIS' },
  { id: 'sentiment_distribution', datasetTypes: ['customer_feedback'], type: 'distribution', dimension: 'SENTIMENT_CLASS', title: 'Duygu Dağılımı', capabilityId: 'SENTIMENT_ANALYSIS' },
  { id: 'rating_distribution', datasetTypes: ['customer_feedback'], type: 'bar', dimension: 'RATING', title: 'Puan Dağılımı', capabilityId: 'RATING_ANALYSIS' },
  { id: 'complaint_topics', datasetTypes: ['customer_feedback'], type: 'horizontal_ranking', dimension: 'COMPLAINT_TOPIC', title: 'Şikâyet Konuları', capabilityId: 'COMPLAINT_TOPICS', section: 'detail' },
  { id: 'ticket_status', datasetTypes: ['customer_feedback'], type: 'distribution', dimension: 'TICKET_STATUS', title: 'Destek Talebi Durumları', capabilityId: 'SUPPORT_TICKET_ANALYSIS' },
  { id: 'ticket_priority', datasetTypes: ['customer_feedback'], type: 'bar', dimension: 'TICKET_PRIORITY', title: 'Destek Talebi Öncelikleri', capabilityId: 'SUPPORT_TICKET_ANALYSIS', requiredFields: ['TICKET_PRIORITY'], section: 'detail' },

  { id: 'employee_count', datasetTypes: ['hr'], type: 'metric', metric: 'EMPLOYEE_ID', title: 'Çalışan Sayısı', capabilityId: 'HR_OVERVIEW' },
  { id: 'department_distribution', datasetTypes: ['hr'], type: 'bar', dimension: 'DEPARTMENT', metric: 'EMPLOYEE_ID', title: 'Departman Dağılımı', capabilityId: 'HR_OVERVIEW' },
  { id: 'attrition', datasetTypes: ['hr'], type: 'distribution', dimension: 'ATTRITION_FLAG', title: 'Çalışan Kaybı', capabilityId: 'ATTRITION_ANALYSIS' },
  { id: 'salary_distribution', datasetTypes: ['hr'], type: 'distribution', metric: 'SALARY_AMOUNT', title: 'Ücret Dağılımı', capabilityId: 'PAYROLL_ANALYSIS', section: 'detail' },
  { id: 'employment_status', datasetTypes: ['hr'], type: 'distribution', dimension: 'EMPLOYMENT_STATUS', title: 'Çalışan Durumları', capabilityId: 'EMPLOYEE_LIFECYCLE' },

  { id: 'customer_count', datasetTypes: ['churn'], type: 'metric', metric: 'CUSTOMER_ID', title: 'Müşteri Sayısı', capabilityId: 'CHURN_OVERVIEW' },
  { id: 'churn_distribution', datasetTypes: ['churn'], type: 'distribution', dimension: 'CHURN_FLAG', title: 'Müşteri Kaybı Dağılımı', capabilityId: 'CHURN_RATE_ANALYSIS' },
  { id: 'churn_by_contract', datasetTypes: ['churn'], type: 'bar', dimension: 'CONTRACT_TYPE', title: 'Kontrat Türüne Göre Churn', capabilityId: 'CHURN_RISK_SEGMENTATION', requiredFields: ['CONTRACT_TYPE'] },
  { id: 'tenure_distribution', datasetTypes: ['churn'], type: 'distribution', metric: 'TENURE', title: 'Abonelik Süresi Dağılımı', capabilityId: 'CHURN_RISK_SEGMENTATION', requiredFields: ['TENURE'], section: 'detail' },
  { id: 'churn_revenue_impact', datasetTypes: ['churn'], type: 'metric', metric: 'MONTHLY_CHARGE', title: 'Riskteki Aylık Gelir', capabilityId: 'CHURN_REVENUE_IMPACT', section: 'detail' },

  { id: 'operations_output', datasetTypes: ['operations'], type: 'metric', metric: 'OUTPUT_QUANTITY', title: 'Operasyon Hacmi', capabilityId: 'OPERATIONS_OVERVIEW' },
  { id: 'output_trend', datasetTypes: ['operations'], type: 'time_series', dimension: 'OPERATION_DATE', metric: 'OUTPUT_QUANTITY', title: 'Operasyon Trendi', capabilityId: 'OPERATIONS_OVERVIEW' },
  { id: 'downtime_ranking', datasetTypes: ['operations'], type: 'horizontal_ranking', dimension: 'MACHINE', metric: 'DOWNTIME', title: 'Makine Duruşları', capabilityId: 'DOWNTIME_ANALYSIS', requiredFields: ['MACHINE'] },
  { id: 'quality_distribution', datasetTypes: ['operations'], type: 'bar', dimension: 'MACHINE', metric: 'DEFECT_QUANTITY', title: 'Kalite ve Hata Dağılımı', capabilityId: 'QUALITY_ANALYSIS', section: 'detail' },
  { id: 'shipment_status', datasetTypes: ['operations'], type: 'distribution', dimension: 'OPERATION_STATUS', title: 'Sevkiyat Durumları', capabilityId: 'SHIPMENT_TRACKING', requiredFields: ['OPERATION_STATUS'] },
  { id: 'delivery_delay_by_carrier', datasetTypes: ['operations'], type: 'horizontal_ranking', dimension: 'CARRIER', metric: 'DOWNTIME', title: 'Taşıyıcı Bazında Teslimat Gecikmesi', capabilityId: 'DELIVERY_SLA', requiredFields: ['CARRIER', 'DOWNTIME'], section: 'detail' },
  { id: 'epcis_business_steps', datasetTypes: ['operations'], type: 'distribution', dimension: 'BUSINESS_STEP', title: 'İzlenebilirlik İş Adımları', capabilityId: 'EPCIS_TRACEABILITY', section: 'detail' },

  { id: 'generic_profile', datasetTypes: ['generic_tabular'], type: 'data_table', title: 'Tanımlayıcı İstatistikler', capabilityId: 'DESCRIPTIVE_STATISTICS' },
  { id: 'generic_quality', datasetTypes: ['generic_tabular'], type: 'data_quality', title: 'Eksik Değer ve Veri Kalitesi', capabilityId: 'DATA_QUALITY' },
  { id: 'generic_distribution', datasetTypes: ['generic_tabular'], type: 'distribution', metric: 'GENERIC_NUMBER', title: 'Sayısal Dağılımlar', requiredFields: ['GENERIC_NUMBER'], section: 'detail' }
]);

export function buildDynamicResultsConfig(mapping: SemanticColumnMapping, capabilities: DatasetCapability[]): DynamicResultsConfig {
  const fields = verifiedSemanticTypes(mapping);
  const capabilityById = new Map(capabilities.map((item) => [item.id, item]));
  const widgets = VISUALIZATION_RULES
    .filter((rule) => rule.datasetTypes.includes(mapping.datasetType))
    .filter((rule) => (rule.requiredFields ?? []).every((id) => fields.has(id)))
    .filter((rule) => !rule.capabilityId || capabilityById.get(rule.capabilityId)?.status !== 'UNAVAILABLE')
    .map(({ datasetTypes: _datasetTypes, requiredFields: _requiredFields, section = 'executive', ...widget }) => {
      const capability = widget.capabilityId ? capabilityById.get(widget.capabilityId) : undefined;
      return {
        ...widget,
        section,
        decisionLink: ['SALES_TREND', 'RECEIVABLE_AGING', 'STOCKOUT_RISK', 'ATTRITION_ANALYSIS', 'DOWNTIME_ANALYSIS'].includes(widget.capabilityId ?? ''),
        notice: capability?.status === 'PARTIAL' ? capability.reason : undefined
      };
    });
  const executive = widgets.filter((item) => item.section === 'executive').slice(0, 8);
  const detail = widgets.filter((item) => item.section === 'detail');
  return {
    version: 1,
    datasetType: mapping.datasetType,
    datasetSubtype: mapping.datasetSubtype ?? detectDatasetSubtype(mapping),
    summary: {
      available: capabilities.filter((item) => item.status === 'AVAILABLE').length,
      partial: capabilities.filter((item) => item.status === 'PARTIAL').length,
      unavailable: capabilities.filter((item) => item.status === 'UNAVAILABLE').length
    },
    semanticMetrics: resolveCanonicalMetrics(mapping),
    widgets: [...executive, ...detail]
  };
}
