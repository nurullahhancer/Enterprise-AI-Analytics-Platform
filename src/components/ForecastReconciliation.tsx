import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';
import { cn } from '../lib/utils';

/**
 * Gerçekleşen–tahmin mutabakatı.
 *
 * Bu ekranın işi, tahminin tuttuğunu göstermek değil; TUTUP TUTMADIĞINI
 * göstermek. Ürünün diğer ekranlarından farkı da bu: burada iyi görünmek diye
 * bir hedef yok. Eksik dönemler gizlenmez, uydurulmaz ve "henüz gelmedi" olarak
 * açıkça yazılır — çünkü bir mutabakat tablosunun tek değeri, kötü haberi de
 * taşımasıdır.
 *
 * Backend zaten hiçbir şeyi uydurmuyor (`forecastReconciliation.ts`): yalnız
 * gerçekten gelmiş dönemler eşleştiriliyor. Ekran o disiplini bozmamalı.
 */

interface ReconciliationRow {
  periodIndex: number;
  predicted: number;
  actual: number;
  /** gerçekleşen − tahmin. Pozitif = model DÜŞÜK tahmin etmiş. */
  error: number;
  percentError: number | null;
}

interface Reconciliation {
  subjectKey: string;
  analysisRunId: string | null;
  targetColumn: string;
  matchedPeriods: number[];
  missingActualPeriods: number[];
  rows: ReconciliationRow[];
  mae: number | null;
  smapePct: number | null;
  bias: number | null;
  drift: { status?: string } | null;
  limitations: string[];
}

const numberFormat = new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 2 });

const formatSigned = (value: number): string =>
  `${value > 0 ? '+' : value < 0 ? '−' : ''}${numberFormat.format(Math.abs(value))}`;

/**
 * Yanlılığın anlamlı sayılması için eşik: ortalama işaretli hata, ortalama
 * MUTLAK hatanın dörtte birini aşmalı.
 *
 * Oransal bir eşik gerekiyor çünkü mutlak bir sayı serinin birimine bağlı
 * olurdu. Rastgele dağılmış hatalarda işaretli ortalama sıfıra yakın kalır;
 * belirgin şekilde uzaklaşması, sapmaların aynı yöne toplandığını gösterir.
 */
const BIAS_SIGNIFICANCE_RATIO = 0.25;

const biasVerdict = (bias: number | null, mae: number | null): string | null => {
  if (bias === null || mae === null || mae <= 0) return null;
  if (Math.abs(bias) < mae * BIAS_SIGNIFICANCE_RATIO) {
    return 'Sapmalar iki yöne dağılmış; sistematik bir yanlılık görünmüyor.';
  }
  return bias > 0
    ? 'Model bu dönemlerde sistematik olarak DÜŞÜK tahmin etti; gerçekleşen sürekli tahminin üstünde kaldı.'
    : 'Model bu dönemlerde sistematik olarak YÜKSEK tahmin etti; gerçekleşen sürekli tahminin altında kaldı.';
};

interface Props {
  /** Analiz tamamlandığında değişir; mutabakat yeniden çekilir. */
  refreshToken?: string | number;
  className?: string;
}

export default function ForecastReconciliation({ refreshToken, className }: Props): React.ReactElement | null {
  const [data, setData] = useState<Reconciliation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<number, string>>({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch(getApiUrl('/api/ml/forecast-reconciliation'), { headers: authHeaders() });
      if (!response.ok) throw new Error(`Mutabakat okunamadı (${response.status}).`);
      setData((await response.json()) as Reconciliation);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Mutabakat okunamadı.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load, refreshToken]);

  const pendingPeriods = data?.missingActualPeriods ?? [];

  const submit = async () => {
    if (!data) return;
    const actuals = Object.entries(draft)
      .filter(([, raw]) => isFilled(raw))
      // Türkçe klavyede ondalık ayracı virgüldür; kullanıcıdan nokta beklemek
      // yerine burada çeviriyoruz.
      .map(([periodIndex, raw]) => ({ periodIndex: Number(periodIndex), value: Number(raw.replace(',', '.')) }))
      .filter((entry) => Number.isFinite(entry.value));
    if (actuals.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const response = await apiFetch(getApiUrl('/api/ml/forecast-actuals'), {
        method: 'POST',
        headers: { ...authHeaders(), ...jsonHeaders() },
        body: JSON.stringify({ targetColumn: data.targetColumn, actuals })
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error?.message ?? `Kaydedilemedi (${response.status}).`);
      }
      setDraft({});
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Kaydedilemedi.');
    } finally {
      setSaving(false);
    }
  };

  const verdict = useMemo(() => biasVerdict(data?.bias ?? null, data?.mae ?? null), [data?.bias, data?.mae]);

  if (loading && !data) {
    return <p className="text-sm text-slate-500 dark:text-slate-400">Mutabakat yükleniyor…</p>;
  }
  if (!data) {
    return error ? <p className="text-sm text-rose-600 dark:text-rose-400">{error}</p> : null;
  }

  const hasRows = data.rows.length > 0;

  return (
    <section className={cn('rounded-2xl border border-slate-200/70 bg-white p-5 dark:border-white/10 dark:bg-white/5', className)}>
      <header className="mb-4">
        <h3 className="text-base font-bold text-slate-900 dark:text-white">Gerçekleşen–tahmin mutabakatı</h3>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          Geçmişte verilen tahminlerin tutup tutmadığı. Yalnız gerçekleşen değeri girilmiş dönemler
          karşılaştırılır; eksik dönemler tahmin edilmez.
        </p>
      </header>

      {hasRows ? (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-3">
            <Metric label="Ortalama mutlak hata" value={numberFormat.format(data.mae ?? 0)} />
            <Metric label="Ortalama yüzde hata" value={data.smapePct === null ? '—' : `%${numberFormat.format(data.smapePct)}`} />
            <Metric
              label="Yanlılık (işaretli)"
              value={data.bias === null ? '—' : formatSigned(data.bias)}
              tone={data.bias !== null && data.mae !== null && Math.abs(data.bias) >= data.mae * BIAS_SIGNIFICANCE_RATIO
                ? 'text-amber-600 dark:text-amber-400'
                : undefined}
            />
          </div>

          {verdict ? (
            <p className="mb-4 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-700 dark:bg-white/5 dark:text-slate-300">
              {verdict}
            </p>
          ) : null}

          <div className="overflow-x-auto">
            <table className="w-full min-w-[32rem] text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-400 dark:border-white/10">
                  <th className="py-2 pr-4 font-semibold">Dönem</th>
                  <th className="py-2 pr-4 text-right font-semibold">Tahmin</th>
                  <th className="py-2 pr-4 text-right font-semibold">Gerçekleşen</th>
                  <th className="py-2 pr-4 text-right font-semibold">Fark</th>
                  <th className="py-2 text-right font-semibold">Fark %</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr key={row.periodIndex} className="border-b border-slate-100 last:border-0 dark:border-white/5">
                    <td className="py-2 pr-4 font-medium text-slate-700 dark:text-slate-200">T+{row.periodIndex}</td>
                    <td className="py-2 pr-4 text-right tabular-nums text-slate-600 dark:text-slate-300">{numberFormat.format(row.predicted)}</td>
                    <td className="py-2 pr-4 text-right tabular-nums text-slate-900 dark:text-white">{numberFormat.format(row.actual)}</td>
                    <td className={cn(
                      'py-2 pr-4 text-right tabular-nums font-medium',
                      row.error > 0 ? 'text-emerald-600 dark:text-emerald-400' : row.error < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500'
                    )}>{formatSigned(row.error)}</td>
                    <td className="py-2 text-right tabular-nums text-slate-500 dark:text-slate-400">
                      {row.percentError === null ? '—' : `${formatSigned(row.percentError)}%`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="text-sm text-slate-500 dark:text-slate-400">
          Henüz karşılaştırılabilecek bir dönem yok. Aşağıya gerçekleşen değerleri girdikçe tablo dolar.
        </p>
      )}

      {pendingPeriods.length > 0 ? (
        <div className="mt-5 border-t border-slate-200/70 pt-4 dark:border-white/10">
          <p className="mb-3 text-sm font-semibold text-slate-700 dark:text-slate-200">
            Gerçekleşen değer bekleyen dönemler
          </p>
          <div className="flex flex-wrap gap-3">
            {pendingPeriods.map((periodIndex) => (
              <label key={periodIndex} className="flex items-center gap-2 text-sm">
                <span className="text-slate-500 dark:text-slate-400">T+{periodIndex}</span>
                <input
                  inputMode="decimal"
                  value={draft[periodIndex] ?? ''}
                  onChange={(event) => setDraft((previous) => ({ ...previous, [periodIndex]: event.target.value }))}
                  placeholder="gerçekleşen"
                  className="w-32 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-slate-900 outline-none focus:border-indigo-400 dark:border-white/10 dark:bg-white/5 dark:text-white"
                />
              </label>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={saving || !Object.values(draft).some(isFilled)}
            className="mt-3 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saving ? 'Kaydediliyor…' : 'Gerçekleşenleri kaydet'}
          </button>
        </div>
      ) : null}

      {data.limitations.length > 0 ? (
        <ul className="mt-4 space-y-1.5 border-t border-slate-200/70 pt-4 text-sm text-slate-500 dark:border-white/10 dark:text-slate-400">
          {data.limitations.map((line) => (
            <li key={line} className="flex gap-2"><span aria-hidden>•</span><span>{line}</span></li>
          ))}
        </ul>
      ) : null}

      {error ? <p className="mt-3 text-sm text-rose-600 dark:text-rose-400">{error}</p> : null}
    </section>
  );
}

/** Yalnızca boşluktan ibaret bir girdi doldurulmuş sayılmaz. */
function isFilled(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: string }): React.ReactElement {
  return (
    <div className="rounded-xl border border-slate-200/70 bg-white px-4 py-3 dark:border-white/10 dark:bg-white/5">
      <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">{label}</p>
      <p className={cn('mt-1 text-lg font-bold tabular-nums text-slate-900 dark:text-white', tone)}>{value}</p>
    </div>
  );
}
