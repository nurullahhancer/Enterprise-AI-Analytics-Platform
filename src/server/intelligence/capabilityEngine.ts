import type {
  DatasetCapability,
  DatasetSubtype,
  DatasetType,
  SemanticColumnMapping
} from './types';

interface CapabilityDefinition {
  id: string;
  label: string;
  datasetTypes: DatasetType[];
  required: string[];
  optional?: string[];
  partialWhenOptionalMissing?: boolean;
}

export const CAPABILITY_REGISTRY: readonly CapabilityDefinition[] = Object.freeze([
  { id: 'SALES_ANALYSIS', label: 'Satış analizi', datasetTypes: ['sales'], required: ['NET_REVENUE'] },
  { id: 'SALES_TREND', label: 'Satış trendi', datasetTypes: ['sales'], required: ['ORDER_DATE', 'NET_REVENUE'] },
  { id: 'REVENUE_FORECAST', label: 'Satış tahmini', datasetTypes: ['sales'], required: ['ORDER_DATE', 'NET_REVENUE'] },
  { id: 'PRODUCT_RANKING', label: 'Ürün sıralaması', datasetTypes: ['sales'], required: ['PRODUCT_NAME', 'NET_REVENUE'], optional: ['SKU', 'QUANTITY'] },
  { id: 'RFM', label: 'RFM müşteri analizi', datasetTypes: ['sales'], required: ['CUSTOMER_ID', 'ORDER_DATE', 'NET_REVENUE'] },
  { id: 'TRUE_PROFITABILITY', label: 'Gerçek kârlılık', datasetTypes: ['sales', 'financial'], required: ['NET_REVENUE', 'PRODUCT_COST'], optional: ['SHIPPING_COST', 'MARKETPLACE_COMMISSION', 'PAYMENT_FEE', 'AD_SPEND', 'REFUND_AMOUNT'], partialWhenOptionalMissing: true },
  { id: 'ACCOUNTING_SUMMARY', label: 'Muhasebe özeti', datasetTypes: ['financial'], required: ['TRANSACTION_DATE'], optional: ['DEBIT_AMOUNT', 'CREDIT_AMOUNT', 'INVOICE_TOTAL', 'EXPENSE_AMOUNT'] },
  { id: 'RECEIVABLE_ANALYSIS', label: 'Alacak analizi', datasetTypes: ['financial'], required: ['OUTSTANDING_AMOUNT'], optional: ['CUSTOMER_NAME', 'COUNTERPARTY_NAME', 'DUE_DATE'] },
  { id: 'OVERDUE_RECEIVABLES', label: 'Vadesi geçmiş alacaklar', datasetTypes: ['financial'], required: ['DUE_DATE', 'OUTSTANDING_AMOUNT'] },
  { id: 'RECEIVABLE_AGING', label: 'Alacak yaşlandırma', datasetTypes: ['financial'], required: ['DUE_DATE', 'OUTSTANDING_AMOUNT'], optional: ['CUSTOMER_NAME', 'COUNTERPARTY_NAME'] },
  { id: 'PAYABLE_ANALYSIS', label: 'Borç analizi', datasetTypes: ['financial'], required: ['PAYABLE_AMOUNT'], optional: ['DUE_DATE', 'SUPPLIER_ACCOUNT'] },
  { id: 'CASH_FLOW', label: 'Nakit akışı', datasetTypes: ['financial'], required: ['TRANSACTION_DATE'], optional: ['DEBIT_AMOUNT', 'CREDIT_AMOUNT', 'PAYMENT_AMOUNT'] },
  { id: 'STOCK_LEVEL_ANALYSIS', label: 'Stok seviyesi', datasetTypes: ['inventory'], required: ['SKU', 'STOCK_QUANTITY'] },
  { id: 'LOW_STOCK_RANKING', label: 'Kritik stok sıralaması', datasetTypes: ['inventory'], required: ['SKU', 'STOCK_QUANTITY'], optional: ['REORDER_POINT', 'SAFETY_STOCK'] },
  { id: 'STOCKOUT_RISK', label: 'Stok tükenme riski', datasetTypes: ['inventory'], required: ['SKU', 'STOCK_QUANTITY'], optional: ['STOCK_OUTFLOW', 'ORDER_DATE'] },
  { id: 'STOCK_VALUE', label: 'Stok değeri', datasetTypes: ['inventory'], required: ['STOCK_VALUE'], optional: ['SKU', 'WAREHOUSE'] },
  { id: 'SENTIMENT_ANALYSIS', label: 'Duygu analizi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT'], optional: ['RATING'] },
  { id: 'RATING_ANALYSIS', label: 'Puan analizi', datasetTypes: ['customer_feedback'], required: ['RATING'] },
  { id: 'COMPLAINT_TOPICS', label: 'Şikâyet konu analizi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT'], optional: ['PRODUCT_REFERENCE'] },
  { id: 'SENTIMENT_TREND', label: 'Duygu trendi', datasetTypes: ['customer_feedback'], required: ['REVIEW_TEXT', 'REVIEW_DATE'] },
  { id: 'HR_OVERVIEW', label: 'İK özeti', datasetTypes: ['hr'], required: ['EMPLOYEE_ID'], optional: ['DEPARTMENT', 'JOB_ROLE'] },
  { id: 'ATTRITION_ANALYSIS', label: 'Çalışan kaybı analizi', datasetTypes: ['hr'], required: ['ATTRITION_FLAG'], optional: ['DEPARTMENT', 'TENURE'] },
  { id: 'PAYROLL_ANALYSIS', label: 'Ücret analizi', datasetTypes: ['hr'], required: ['SALARY_AMOUNT'], optional: ['DEPARTMENT', 'JOB_ROLE'] },
  { id: 'OPERATIONS_OVERVIEW', label: 'Operasyon özeti', datasetTypes: ['operations'], required: ['OUTPUT_QUANTITY'], optional: ['OPERATION_DATE', 'MACHINE'] },
  { id: 'DOWNTIME_ANALYSIS', label: 'Duruş analizi', datasetTypes: ['operations'], required: ['DOWNTIME'], optional: ['MACHINE', 'SHIFT'] },
  { id: 'QUALITY_ANALYSIS', label: 'Kalite analizi', datasetTypes: ['operations'], required: ['DEFECT_QUANTITY'], optional: ['OUTPUT_QUANTITY', 'MACHINE'] },
  { id: 'DESCRIPTIVE_STATISTICS', label: 'Tanımlayıcı istatistikler', datasetTypes: ['generic_tabular'], required: [] },
  { id: 'DATA_QUALITY', label: 'Veri kalitesi', datasetTypes: ['generic_tabular', 'sales', 'financial', 'inventory', 'customer_feedback', 'hr', 'operations'], required: [] }
]);

export function verifiedSemanticTypes(mapping: SemanticColumnMapping): Set<string> {
  return new Set(mapping.fields
    .filter((item) => item.status === 'mapped' && item.column && item.decisionStatus !== 'CONFLICT')
    .map((item) => item.semanticType ?? item.field));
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
    case 'operations': return fields.has('DOWNTIME') ? 'DOWNTIME' : fields.has('DEFECT_QUANTITY') ? 'QUALITY' : 'PRODUCTION';
    default: return 'GENERAL_TABLE';
  }
}

export function detectCapabilities(mapping: SemanticColumnMapping): DatasetCapability[] {
  const availableFields = verifiedSemanticTypes(mapping);
  return CAPABILITY_REGISTRY
    .filter((definition) => definition.datasetTypes.includes(mapping.datasetType))
    .map((definition) => {
      const missingRequiredFields = definition.required.filter((id) => !availableFields.has(id));
      const optionalMissingFields = (definition.optional ?? []).filter((id) => !availableFields.has(id));
      const status = missingRequiredFields.length > 0
        ? 'UNAVAILABLE' as const
        : definition.partialWhenOptionalMissing && optionalMissingFields.length > 0
          ? 'PARTIAL' as const
          : 'AVAILABLE' as const;
      return {
        id: definition.id,
        label: definition.label,
        status,
        missingRequiredFields,
        optionalMissingFields,
        reason: status === 'UNAVAILABLE'
          ? `Eksik zorunlu alanlar: ${missingRequiredFields.join(', ')}`
          : status === 'PARTIAL'
            ? `Kısmi sonuç; eksik maliyetler: ${optionalMissingFields.join(', ')}`
            : optionalMissingFields.length > 0
              ? `Analiz yapılabilir; isteğe bağlı alanlar eksik: ${optionalMissingFields.join(', ')}`
              : 'Gerekli doğrulanmış alanlar mevcut.'
      };
    });
}
