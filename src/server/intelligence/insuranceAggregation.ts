import { columnToNumbers } from '../ml/parser';
import { semanticColumnIndex } from './semanticMapper';
import type { SemanticColumnMapping } from './types';

const POLICY_AMOUNTS = new Set(['gross_premium', 'net_premium', 'earned_premium', 'commission_amount', 'ceded_premium', 'premium_collected', 'unearned_premium_reserve']);
const CLAIM_AMOUNTS = new Set(['claim_paid', 'outstanding_reserve', 'ceded_claim', 'ibnr_reserve', 'salvage_amount', 'subrogation_amount']);

/** Policy attributes repeat in a policy/claim join; claim snapshots can repeat too.
 * Conflicting values require a transaction/endorsement key, not a guessed sum. */
export function insuranceAggregation(headers: string[], rows: string[][], mapping: SemanticColumnMapping) {
  const idx = (field: string) => semanticColumnIndex(mapping, field, headers);
  const policy = idx('policy_number'), claim = idx('claim_number');
  const context = ['policy_start_date', 'policy_end_date', 'endorsement_number', 'endorsement_no'].map(idx).filter(index => index >= 0);
  const policyKey = (row: string[], i: number) => policy < 0 ? `row:${i}` : JSON.stringify([row[policy]?.trim(), ...context.map(index => row[index]?.trim() ?? '')]);
  const policyRows = [...new Map(rows.map((row, i) => [policyKey(row, i), row])).values()];
  const problems = new Map<string, string>();
  const sum = (field: string): { total: number; count: number } | null => {
    const index = idx(field);
    if (index < 0) return null;
    const values = columnToNumbers(rows.map(row => row[index] ?? ''));
    const seen = new Map<string, number>();
    const owners = new Map<string, string>();
    let structuralZeros = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], value = values[i];
      const policyAmount = POLICY_AMOUNTS.has(field), claimAmount = CLAIM_AMOUNTS.has(field);
      if (claimAmount && claim >= 0 && !row[claim]?.trim()) {
        if (!row[index]?.trim() || value === 0) { structuralZeros++; continue; }
        problems.set(field, `${headers[index]}: hasar numarası olmayan satırda tutar var (satır ${i + 2}).`);
        return null;
      }
      if (value === null || value === undefined) {
        problems.set(field, `${headers[index]}: tutar eksik veya okunamadı (satır ${i + 2}).`);
        return null;
      }
      if (policyAmount && policy >= 0 && !row[policy]?.trim()) {
        problems.set(field, `${headers[index]}: poliçe numarası eksik (satır ${i + 2}).`);
        return null;
      }
      const key = policyAmount ? policyKey(row, i) : claimAmount && claim >= 0 ? row[claim].trim() : `row:${i}`;
      const owner = policy >= 0 ? row[policy]?.trim() ?? '' : '';
      if (claimAmount && seen.has(key) && owners.get(key) !== owner) {
        problems.set(field, `${key}: aynı hasar birden fazla poliçeye bağlı.`);
        return null;
      }
      if (seen.has(key) && Math.abs(seen.get(key)! - value) > 0.005) {
        problems.set(field, `${key}: tekrarlanan ${headers[index]} değerleri farklı. Zeyil/ödeme kimliği veya tekil dosya toplamı gerekli.`);
        return null;
      }
      seen.set(key, value);
      owners.set(key, owner);
    }
    if (seen.size === 0 && structuralZeros === 0) return null;
    return { total: Math.round([...seen.values()].reduce((a, b) => a + b, 0) * 100) / 100, count: seen.size };
  };
  return { sum, problems, policyRows };
}
