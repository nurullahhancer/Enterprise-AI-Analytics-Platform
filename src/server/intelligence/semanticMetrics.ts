import type { DatasetType } from '../../types';
import type { SemanticColumnMapping } from './types';

export type CanonicalMetricAggregation = 'sum' | 'count_distinct' | 'ratio' | 'derived';

export interface CanonicalMetricDefinition {
  id: string;
  label: string;
  description: string;
  datasetTypes: DatasetType[];
  aggregation: CanonicalMetricAggregation;
  formula: string;
  requiredAll?: string[];
  requiredAny?: string[][];
}

export interface ResolvedCanonicalMetric {
  id: string;
  label: string;
  description: string;
  aggregation: CanonicalMetricAggregation;
  formula: string;
  status: 'AVAILABLE' | 'UNAVAILABLE';
  physicalColumns: Record<string, string>;
  missingSemanticTypes: string[];
  confidence: number;
  evidence: string[];
  limitations: string[];
}

export const CANONICAL_METRIC_REGISTRY: readonly CanonicalMetricDefinition[] = Object.freeze([
  { id: 'REVENUE', label: 'Revenue', description: 'Net satış/gelir toplamı.', datasetTypes: ['sales'], aggregation: 'sum', formula: 'SUM(NET_REVENUE)', requiredAll: ['NET_REVENUE'] },
  { id: 'ORDERS', label: 'Orders', description: 'Benzersiz sipariş sayısı.', datasetTypes: ['sales'], aggregation: 'count_distinct', formula: 'COUNT_DISTINCT(ORDER_ID)', requiredAll: ['ORDER_ID'] },
  { id: 'CUSTOMERS', label: 'Customers', description: 'Benzersiz müşteri sayısı.', datasetTypes: ['sales'], aggregation: 'count_distinct', formula: 'COUNT_DISTINCT(CUSTOMER_ID)', requiredAll: ['CUSTOMER_ID'] },
  { id: 'UNITS_SOLD', label: 'Units Sold', description: 'Satılan toplam birim.', datasetTypes: ['sales'], aggregation: 'sum', formula: 'SUM(QUANTITY)', requiredAll: ['QUANTITY'] },
  { id: 'AOV', label: 'Average Order Value', description: 'Sipariş başına ortalama gelir.', datasetTypes: ['sales'], aggregation: 'ratio', formula: 'SUM(NET_REVENUE) / COUNT_DISTINCT(ORDER_ID)', requiredAll: ['NET_REVENUE', 'ORDER_ID'] },
  { id: 'GROSS_PROFIT', label: 'Gross Profit', description: 'Net gelir eksi doğrudan ürün maliyeti.', datasetTypes: ['sales'], aggregation: 'derived', formula: 'SUM(NET_REVENUE) - SUM(PRODUCT_COST)', requiredAll: ['NET_REVENUE', 'PRODUCT_COST'] },
  { id: 'GROSS_MARGIN', label: 'Gross Margin', description: 'Brüt kârın net gelire oranı.', datasetTypes: ['sales'], aggregation: 'ratio', formula: '(SUM(NET_REVENUE) - SUM(PRODUCT_COST)) / SUM(NET_REVENUE)', requiredAll: ['NET_REVENUE', 'PRODUCT_COST'] },
  { id: 'REFUND_RATE', label: 'Refund Rate', description: 'İade tutarının net gelire oranı.', datasetTypes: ['sales'], aggregation: 'ratio', formula: 'SUM(REFUND_AMOUNT) / SUM(NET_REVENUE)', requiredAll: ['REFUND_AMOUNT', 'NET_REVENUE'] },
  { id: 'RETURN_RATE', label: 'Return Rate', description: 'İade miktarının satılan miktara oranı.', datasetTypes: ['sales'], aggregation: 'ratio', formula: 'SUM(RETURN_QUANTITY) / SUM(QUANTITY)', requiredAll: ['RETURN_QUANTITY', 'QUANTITY'] },
  { id: 'CONVERSION_RATE', label: 'Conversion Rate', description: 'Siparişe dönüşen ziyaret/oturum oranı.', datasetTypes: ['sales'], aggregation: 'ratio', formula: 'COUNT_DISTINCT(ORDER_ID) / COUNT_DISTINCT(SESSION_ID)', requiredAll: ['ORDER_ID', 'SESSION_ID'] },
  { id: 'INVENTORY_TURNOVER', label: 'Inventory Turnover', description: 'Satılan mal maliyetinin ortalama stok değerine oranı.', datasetTypes: ['inventory', 'sales'], aggregation: 'ratio', formula: 'COGS / AVG_INVENTORY_VALUE', requiredAny: [['PRODUCT_COST', 'STOCK_VALUE']] }
]);

function acceptedColumns(mapping: SemanticColumnMapping): Map<string, { column: string; score: number }> {
  const result = new Map<string, { column: string; score: number }>();
  for (const field of mapping.fields) {
    const semanticType = field.semanticType ?? field.field;
    if (field.column && field.status === 'mapped' && (field.decisionStatus === undefined || field.decisionStatus === 'ACCEPTED')) {
      const existing = result.get(semanticType);
      if (!existing || field.score > existing.score) result.set(semanticType, { column: field.column, score: field.score });
    }
  }
  return result;
}

export function resolveCanonicalMetrics(mapping: SemanticColumnMapping): ResolvedCanonicalMetric[] {
  const columns = acceptedColumns(mapping);
  return CANONICAL_METRIC_REGISTRY
    .filter((definition) => definition.datasetTypes.includes(mapping.datasetType))
    .map((definition) => {
      const alternatives = definition.requiredAny ?? [definition.requiredAll ?? []];
      const selected = alternatives.find((group) => group.every((semanticType) => columns.has(semanticType)));
      const bestAlternative = selected ?? [...alternatives].sort((left, right) => {
        const leftFound = left.filter((item) => columns.has(item)).length;
        const rightFound = right.filter((item) => columns.has(item)).length;
        return rightFound - leftFound;
      })[0] ?? [];
      const missingSemanticTypes = bestAlternative.filter((semanticType) => !columns.has(semanticType));
      const physicalColumns = Object.fromEntries(
        bestAlternative.flatMap((semanticType) => {
          const match = columns.get(semanticType);
          return match ? [[semanticType, match.column]] : [];
        })
      );
      const available = Boolean(selected);
      const scores = bestAlternative.flatMap((semanticType) => {
        const match = columns.get(semanticType);
        return match ? [match.score] : [];
      });
      const confidence = available && scores.length > 0
        ? Math.round(Math.min(...scores) * 100) / 100
        : 0;
      return {
        id: definition.id,
        label: definition.label,
        description: definition.description,
        aggregation: definition.aggregation,
        formula: definition.formula,
        status: available ? 'AVAILABLE' as const : 'UNAVAILABLE' as const,
        physicalColumns,
        missingSemanticTypes,
        confidence,
        evidence: available
          ? Object.entries(physicalColumns).map(([semanticType, column]) => `${semanticType} -> ${column}`)
          : [],
        limitations: available
          ? ['Kanonik metrik yalnız kabul edilmiş semantik eşleşmelerden hesaplanmalıdır.']
          : [`Eksik semantik bileşenler: ${missingSemanticTypes.join(', ') || 'uygun alternatif grup yok'}.`]
      };
    });
}

export const CANONICAL_METRIC_REGISTRY_VERSION = 1;
