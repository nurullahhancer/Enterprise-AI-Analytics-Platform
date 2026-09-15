import { parseCsvShared } from '../../ml/parser';
import { computeInsuranceKpis } from '../insuranceKpi';
import { buildDatasetProfile } from '../profiler';
import { buildSemanticColumnMapping, semanticColumnIndex } from '../semanticMapper';
import type { InsuranceSpecializedAnalysis, SemanticColumnMapping } from '../types';

export function analyzeInsuranceDataset(content: string, mapping?: SemanticColumnMapping, asOfDate?: string): InsuranceSpecializedAnalysis {
  const [headers = [], ...rows] = parseCsvShared(content);
  const resolved = mapping ?? buildSemanticColumnMapping(buildDatasetProfile(content), 'insurance');
  const idx = (field: string) => semanticColumnIndex(resolved, field, headers);
  const policyIndex = idx('policy_number'), claimIndex = idx('claim_number'), currencyIndex = idx('currency');
  const currencies = currencyIndex < 0 ? [] : [...new Set(rows.map(row => row[currencyIndex]?.trim().toUpperCase() ?? '').filter(Boolean))];
  const links = new Map<string, Set<string>>();
  for (const row of rows) {
    const policy = policyIndex < 0 ? '' : row[policyIndex]?.trim();
    if (!policy) continue;
    const claims = links.get(policy) ?? new Set<string>();
    const claim = claimIndex < 0 ? '' : row[claimIndex]?.trim();
    if (claim) claims.add(claim);
    links.set(policy, claims);
  }
  const expectedEmptyColumns = ['claim_number', 'claim_paid', 'outstanding_reserve', 'claim_status', 'claim_close_date', 'claim_notification_date', 'claim_event_date']
    .map(idx).filter(index => index >= 0 && claimIndex >= 0 && policyIndex >= 0
      && rows.every(row => row[index]?.trim() || (row[policyIndex]?.trim() && !row[claimIndex]?.trim())))
    .map(index => headers[index]);
  const kpis = computeInsuranceKpis(headers, rows, resolved, asOfDate);
  return {
    kpis, currencies, reportingCurrency: currencies.length === 1 ? currencies[0] : null,
    policyClaimLinks: [...links].map(([policyNumber, claims]) => ({ policyNumber, claimNumbers: [...claims] })),
    claimlessPolicies: claimIndex < 0 || policyIndex < 0 ? null : [...links.values()].filter(claims => claims.size === 0).length,
    expectedEmptyColumns,
    sourceColumns: Object.fromEntries(resolved.fields.filter(field => field.status === 'mapped').map(field => [field.field, field.column])),
    rowsAnalyzed: rows.length, rowsSkipped: 0,
    warnings: currencies.length === 0 ? ['Para birimi belirtilmedi; tutarlara TRY veya başka bir para birimi varsayılmadı.'] : []
  };
}
