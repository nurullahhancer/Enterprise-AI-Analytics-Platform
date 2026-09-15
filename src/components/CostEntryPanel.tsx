import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';

/**
 * Eksik maliyetleri tamamlama paneli.
 *
 * Motor, maliyeti eksik satırlar yüzünden marjı hesaplamıyor. Bu doğru ama
 * kullanıcıyı çıkmazda bırakır: KOBİ maliyetini bilir, dosyasında yazmıyordur.
 * Bu panel eksikleri doldurulabilir bir listeye indirger — ciroya göre sıralı,
 * en çok fark yaratan giriş en üstte.
 *
 * Panel hiçbir maliyet ÖNERMEZ. Boş bırakılan alan boş kalır; sistem "şu kadar
 * olabilir" diye bir sayı yazmaz, çünkü kullanıcı o sayıyı kendi verisi sanır.
 */

interface CostGapItem {
  keyValue: string;
  rowCount: number;
  revenue: number;
  quantity: number | null;
  existing: { amount: number; basis: 'unit' | 'row' } | null;
}

interface CostGapResponse {
  datasetId: number;
  datasetFilename: string;
  analyzable: boolean;
  reason: string | null;
  keyColumn: string | null;
  candidates: Array<{ column: string; distinctMissingValues: number }>;
  quantityColumn: string | null;
  supportedBasis: Array<'unit' | 'row'>;
  missingRows: number;
  missingRevenue: number;
  totalRevenueRows: number;
  items: CostGapItem[];
}

interface Props {
  /** Kaydetme başarılı olduğunda panoyu tazelemek için. */
  onSaved: () => void;
  onClose: () => void;
  /** Tutarların gösterileceği para birimi; bilinmiyorsa sembol yazılmaz. */
  currency: string | null;
}

const formatAmount = (value: number, currency: string | null): string => {
  if (!currency) return value.toLocaleString('tr-TR');
  try {
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${value.toLocaleString('tr-TR')} ${currency}`;
  }
};

/** Kullanıcının yazdığı Türkçe biçimli sayıyı çözer ("1.234,56" → 1234.56). */
function parseAmountInput(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  // Hem "1.234,56" hem "1234.56" kabul edilir: son ayıraç ondalık sayılır.
  const lastComma = text.lastIndexOf(',');
  const lastDot = text.lastIndexOf('.');
  let normalized = text;
  if (lastComma >= 0 && lastComma > lastDot) {
    normalized = text.replace(/\./g, '').replace(',', '.');
  } else if (lastDot >= 0 && lastComma >= 0) {
    normalized = text.replace(/,/g, '');
  } else if (lastComma >= 0) {
    normalized = text.replace(',', '.');
  }
  const value = Number(normalized.replace(/\s/g, ''));
  return Number.isFinite(value) ? value : null;
}

export default function CostEntryPanel({ onSaved, onClose, currency }: Props) {
  const [report, setReport] = useState<CostGapResponse | null>(null);
  const [keyColumn, setKeyColumn] = useState<string | null>(null);
  const [basis, setBasis] = useState<'unit' | 'row'>('row');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  const load = useCallback(async (column: string | null) => {
    setIsLoading(true);
    setError('');
    try {
      const query = column ? `?keyColumn=${encodeURIComponent(column)}` : '';
      const res = await apiFetch(getApiUrl(`/api/costs/gaps${query}`), { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Eksik maliyetler okunamadı.');
      setReport(data);
      setKeyColumn(data.keyColumn);
      // Miktar kolonu varsa birim maliyet daha doğal: KOBİ alış fiyatını bilir.
      setBasis(data.supportedBasis.includes('unit') ? 'unit' : 'row');
      const existing: Record<string, string> = {};
      for (const item of data.items as CostGapItem[]) {
        if (item.existing) existing[item.keyValue] = String(item.existing.amount).replace('.', ',');
      }
      setDrafts(existing);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Eksik maliyetler okunamadı.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { load(null); }, [load]);

  const filled = useMemo(
    () => Object.entries(drafts).filter(([, value]) => value.trim().length > 0),
    [drafts]
  );

  /** Bu girişlerle kapatılacak ciro payı — kullanıcı ilerlemesini görsün. */
  const coveredRevenue = useMemo(() => {
    if (!report) return 0;
    const filledKeys = new Set(filled.map(([key]) => key));
    return report.items
      .filter((item) => filledKeys.has(item.keyValue))
      .reduce((total, item) => total + item.revenue, 0);
  }, [report, filled]);

  const save = async () => {
    if (!report || !keyColumn || filled.length === 0) return;
    setIsSaving(true);
    setError('');
    setStatus('');
    try {
      const entries: Array<{ keyColumn: string; keyValue: string; amount: number; basis: 'unit' | 'row' }> = [];
      for (const [key, raw] of filled) {
        const amount = parseAmountInput(raw);
        if (amount === null) {
          throw new Error(`"${key}" için girilen değer sayı değil.`);
        }
        if (amount < 0) {
          throw new Error(`"${key}" için maliyet negatif olamaz.`);
        }
        entries.push({ keyColumn, keyValue: key, amount, basis });
      }

      const res = await apiFetch(getApiUrl('/api/costs/manual'), {
        method: 'PUT',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ datasetId: report.datasetId, entries })
      });
      const data = await res.json();
      if (!res.ok) {
        const label = data.error?.keyValue ? ` ("${data.error.keyValue}")` : '';
        throw new Error(`${data.error?.message || 'Maliyetler kaydedilemedi.'}${label}`);
      }
      setStatus(`${data.saved} maliyet kaydedildi. Marj yeniden hesaplanıyor.`);
      onSaved();
      await load(keyColumn);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Maliyetler kaydedilemedi.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-bold text-slate-900 dark:text-white">Eksik maliyetleri tamamla</h4>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Maliyeti bilinmeyen satırlar marjın hesaplanmasını engelliyor. Aşağıdaki değerleri
            doldurdukça marj hesaplanabilir hâle gelir. Sistem sizin adınıza maliyet tahmin etmez.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
        >
          Kapat
        </button>
      </div>

      {isLoading && <p className="mt-4 text-xs text-slate-500 dark:text-slate-400">Eksikler taranıyor…</p>}

      {!isLoading && report && !report.analyzable && (
        <p className="mt-4 rounded-lg bg-slate-50 p-3 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
          {report.reason || 'Bu veri setinde maliyet analizi yapılamıyor.'}
        </p>
      )}

      {!isLoading && report?.analyzable && report.missingRows === 0 && (
        <p className="mt-4 rounded-lg bg-emerald-50 p-3 text-xs text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
          Bu veri setinde maliyeti eksik satır yok.
        </p>
      )}

      {!isLoading && report?.analyzable && report.missingRows > 0 && !report.keyColumn && (
        <p className="mt-4 rounded-lg bg-amber-50 p-3 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          {report.reason}
        </p>
      )}

      {!isLoading && report?.keyColumn && report.items.length > 0 && (
        <>
          <div className="mt-4 flex flex-wrap items-center gap-3 text-xs">
            <span className="text-slate-600 dark:text-slate-300">
              <strong>{report.missingRows}</strong> satırın maliyeti eksik
              {' · '}
              toplam <strong>{formatAmount(report.missingRevenue, currency)}</strong> ciro
            </span>

            {report.candidates.length > 1 && (
              <label className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                Şuna göre gir:
                <select
                  value={keyColumn ?? ''}
                  onChange={(event) => { setKeyColumn(event.target.value); load(event.target.value); }}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  {report.candidates.map((candidate) => (
                    <option key={candidate.column} value={candidate.column}>
                      {candidate.column} ({candidate.distinctMissingValues} kalem)
                    </option>
                  ))}
                </select>
              </label>
            )}

            {report.supportedBasis.includes('unit') && (
              <label className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
                Girilen tutar:
                <select
                  value={basis}
                  onChange={(event) => setBasis(event.target.value as 'unit' | 'row')}
                  className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                >
                  <option value="unit">Birim maliyet (× {report.quantityColumn})</option>
                  <option value="row">Satır maliyeti</option>
                </select>
              </label>
            )}
          </div>

          {basis === 'unit' && report.items.some((item) => item.quantity === null) && (
            <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              Bazı kalemlerin miktarı okunamadı. Birim maliyet girerseniz o satırlar maliyetsiz
              kalır — miktar 1 varsayılmaz. O kalemler için satır maliyeti girin.
            </p>
          )}

          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <th className="pb-2 font-semibold">{report.keyColumn}</th>
                  <th className="pb-2 font-semibold">Satır</th>
                  <th className="pb-2 font-semibold">Miktar</th>
                  <th className="pb-2 font-semibold">Ciro</th>
                  <th className="pb-2 font-semibold">
                    {basis === 'unit' ? 'Birim maliyet' : 'Satır maliyeti'}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {report.items.map((item) => (
                  <tr key={item.keyValue}>
                    <td className="py-2 font-medium text-slate-800 dark:text-slate-200">{item.keyValue}</td>
                    <td className="py-2 text-slate-500 dark:text-slate-400">{item.rowCount}</td>
                    <td className="py-2 text-slate-500 dark:text-slate-400">
                      {item.quantity === null ? '—' : item.quantity.toLocaleString('tr-TR')}
                    </td>
                    <td className="py-2 text-slate-600 dark:text-slate-300">{formatAmount(item.revenue, currency)}</td>
                    <td className="py-2">
                      <input
                        type="text"
                        inputMode="decimal"
                        value={drafts[item.keyValue] ?? ''}
                        onChange={(event) => setDrafts((previous) => ({ ...previous, [item.keyValue]: event.target.value }))}
                        placeholder="—"
                        aria-label={`${item.keyValue} için maliyet`}
                        className="w-28 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      />
                      {item.existing && (
                        <span className="ml-2 text-[10px] text-slate-400">daha önce girildi</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {filled.length === 0
                ? 'Marjın hesaplanması için eksik satırların tamamının maliyeti gerekir.'
                : `${filled.length} kalem dolduruldu · ${formatAmount(coveredRevenue, currency)} ciro karşılanıyor`}
            </p>
            <button
              type="button"
              onClick={save}
              disabled={isSaving || filled.length === 0}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
            >
              {isSaving ? 'Kaydediliyor…' : 'Kaydet ve yeniden hesapla'}
            </button>
          </div>
        </>
      )}

      {status && <p className="mt-3 text-xs text-emerald-600 dark:text-emerald-400">{status}</p>}
      {error && <p className="mt-3 text-xs text-rose-600 dark:text-rose-400">{error}</p>}
    </div>
  );
}
