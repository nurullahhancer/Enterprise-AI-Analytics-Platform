import React from 'react';
import type { InsuranceSpecializedAnalysis } from '../server/intelligence/types';

export function InsuranceAnalysis({ analysis }: { analysis: InsuranceSpecializedAnalysis }) {
  const money = (value: number) => `${value.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${analysis.reportingCurrency ? ` ${analysis.reportingCurrency}` : ''}`;
  const shown = new Set(['POLICY_COUNT', 'CLAIM_COUNT', 'WRITTEN_PREMIUM', 'EARNED_PREMIUM', 'PAID_CLAIMS', 'OUTSTANDING_RESERVE', 'INCURRED_CLAIMS', 'LOSS_RATIO', 'CLAIM_FREQUENCY']);
  const primary = analysis.kpis.filter(kpi => shown.has(kpi.id));
  const denominatorLabels = { earned_premium: 'Kaynak dosyadaki kazanılmış prim', earned_premium_derived: 'Poliçe tarihlerinden hesaplanan kazanılmış prim', written_premium: 'Yazılan prim' };
  return <section className="space-y-5 rounded-2xl border border-sky-200 p-5 dark:border-sky-900">
    <div><h3 className="text-lg font-bold">Sigorta Poliçe ve Hasar Analizi</h3><p className="mt-1 text-sm text-slate-500">{analysis.rowsAnalyzed} kaynak satırı · {analysis.reportingCurrency || 'Para birimi belirtilmedi'}</p></div>
    {analysis.warnings.map(warning => <p key={warning} className="text-sm text-amber-700 dark:text-amber-300">{warning}</p>)}
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
      {primary.map(kpi => <article key={kpi.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
        <h4 className="text-sm font-medium">{kpi.label}</h4>
        <p className="mt-2 text-2xl font-bold">{kpi.value === null ? '—' : kpi.unit === 'ratio' ? `%${(kpi.value * 100).toLocaleString('tr-TR', { maximumFractionDigits: 2 })}` : kpi.unit === 'currency' ? money(kpi.value) : kpi.value.toLocaleString('tr-TR')}</p>
        <p className="mt-2 text-xs text-slate-500">{kpi.formula}</p>
        {kpi.unavailableReason && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{kpi.unavailableReason}</p>}
        {kpi.id === 'LOSS_RATIO' && kpi.value !== null && <div className="mt-2 space-y-1 text-xs">
          <p>Pay: {kpi.numerator === 'paid_claims' ? 'Yalnız ödenen hasar (muallak hariç)' : 'Ödenen hasar + muallak'} · {money(kpi.numeratorValue!)}</p>
          <p>Payda: {denominatorLabels[kpi.denominator!]} · {money(kpi.denominatorValue!)}</p>
        </div>}
        {kpi.basis === 'derived_pro_rata' && <p className="mt-2 text-xs">Gün esasıyla hesaplandı · Kesim: {kpi.measurementDate?.slice(0, 10)}</p>}
      </article>)}
    </div>
    {analysis.claimlessPolicies !== null && <p className="text-sm">{analysis.claimlessPolicies} poliçede hasar kaydı yok. Bu poliçelerde boş hasar alanları beklenen durumdur.</p>}
    {analysis.policyClaimLinks.length > 0 && <details className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
      <summary className="cursor-pointer font-medium">Poliçe–hasar ilişkileri ({analysis.policyClaimLinks.length} poliçe)</summary>
      <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">Poliçe No</th><th className="p-2">Hasar No</th></tr></thead><tbody>{analysis.policyClaimLinks.slice(0, 100).map(link => <tr key={link.policyNumber}><td className="p-2">{link.policyNumber}</td><td className="p-2">{link.claimNumbers.join(', ') || 'Hasar kaydı yok'}</td></tr>)}</tbody></table></div>
      {analysis.policyClaimLinks.length > 100 && <p className="text-xs">İlk 100 poliçe gösteriliyor.</p>}
    </details>}
  </section>;
}
