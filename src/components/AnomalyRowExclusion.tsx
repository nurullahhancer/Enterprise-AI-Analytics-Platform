import { useCallback, useEffect, useState } from 'react';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';

/**
 * Sira disi bir GUNUN icindeki satirlari gosterir ve kullanicinin hatali bir
 * kaydi HARIC TUTMASINI saglar.
 *
 * Neden gerekli: anomali tespiti gun duzeyinde ("2011-12-09 sira disi"), ama
 * duzeltme satir duzeyinde. Kullanici hangi kaydin gunu goturdugunu goremezse
 * elinde yalnizca bir uyari kalir, yapabilecegi bir sey kalmaz.
 *
 * Iki dururluk kurali:
 *  - Cikarma isleminden SONRA toplamin ne kadar degistigi ACIKCA gosterilir.
 *    Sayinin sessizce kaymasi, cikarmanin kendisinden kotudur.
 *  - Veri silinmez; karar geri alinabilir ("Geri al").
 */
interface PeriodRow {
  index: number;
  value: number;
  sharePct: number;
  label: Record<string, string>;
  excluded?: boolean;
}

interface PeriodResponse {
  period: string;
  total: number;
  rowCount: number;
  rows: PeriodRow[];
  target_column: string;
}

interface Totals { rowCount: number; totalRevenue: number }

const sayi = (value: number): string =>
  new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 2 }).format(value);

export default function AnomalyRowExclusion({ date, onChanged }: { date: string; onChanged?: () => void }) {
  const [acik, setAcik] = useState(false);
  const [yukleniyor, setYukleniyor] = useState(false);
  const [hata, setHata] = useState('');
  const [veri, setVeri] = useState<PeriodResponse | null>(null);
  const [haricSiralar, setHaricSiralar] = useState<number[]>([]);
  const [degisim, setDegisim] = useState<{ once: Totals; sonra: Totals } | null>(null);

  const yukle = useCallback(async () => {
    setYukleniyor(true);
    setHata('');
    try {
      const [donem, haric] = await Promise.all([
        apiFetch(getApiUrl(`/api/dataset/period-rows?date=${encodeURIComponent(date)}`), { headers: authHeaders() }),
        apiFetch(getApiUrl('/api/dataset/excluded-rows'), { headers: authHeaders() })
      ]);
      const donemPayload = await donem.json().catch(() => null);
      if (!donem.ok) throw new Error(donemPayload?.error?.message || 'Gün kayıtları alınamadı.');
      const haricPayload = await haric.json().catch(() => null);
      setVeri(donemPayload as PeriodResponse);
      setHaricSiralar(haric.ok && Array.isArray(haricPayload?.excluded)
        ? haricPayload.excluded.map((item: { index: number }) => item.index)
        : []);
    } catch (err) {
      setHata((err as Error).message);
    } finally {
      setYukleniyor(false);
    }
  }, [date]);

  useEffect(() => { if (acik && !veri) void yukle(); }, [acik, veri, yukle]);

  const kaydet = async (siralar: number[]) => {
    setYukleniyor(true);
    setHata('');
    try {
      const response = await apiFetch(getApiUrl('/api/dataset/excluded-rows'), {
        method: 'PUT',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ rows: siralar.map((index) => ({ index, reason: 'kullanici: hatali/tek seferlik kayit' })) })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.error?.message || 'Kayıt hariç tutulamadı.');
      setHaricSiralar(siralar);
      if (payload?.totals_before && payload?.totals_after) {
        setDegisim({ once: payload.totals_before as Totals, sonra: payload.totals_after as Totals });
      }
      onChanged?.();
    } catch (err) {
      setHata((err as Error).message);
    } finally {
      setYukleniyor(false);
    }
  };

  if (!acik) {
    return (
      <button
        type="button"
        onClick={() => setAcik(true)}
        className="mt-2 rounded-lg border border-slate-200 px-2 py-1 text-[10px] font-medium text-slate-600 hover:bg-slate-100 dark:border-white/10 dark:text-white/60 dark:hover:bg-white/5"
      >
        Bu günün kayıtlarını gör
      </button>
    );
  }

  return (
    <div className="mt-2 rounded-lg border border-slate-200 bg-white p-2 dark:border-white/10 dark:bg-black/30">
      {yukleniyor && <p className="text-[10px] text-slate-400 dark:text-white/40">Yükleniyor…</p>}
      {hata && <p className="text-[10px] text-rose-600 dark:text-rose-400">{hata}</p>}

      {veri && (
        <>
          <p className="text-[10px] text-slate-500 dark:text-white/45">
            {veri.period} — {veri.rowCount} kayıt, net toplam {sayi(veri.total)}. Pay, günün toplam büyüklüğüne göredir.
          </p>
          <ul className="mt-1 space-y-1">
            {veri.rows.map((row) => {
              const haric = haricSiralar.includes(row.index);
              return (
                <li key={row.index} className="flex items-center justify-between gap-2 rounded border border-slate-100 px-2 py-1 dark:border-white/5">
                  <span className={`min-w-0 flex-1 truncate text-[10px] ${haric ? 'text-slate-400 line-through dark:text-white/30' : 'text-slate-700 dark:text-white/70'}`}>
                    {Object.values(row.label).filter(Boolean).join(' · ') || `Satır ${row.index + 1}`}
                  </span>
                  <span className="shrink-0 text-[10px] font-semibold text-slate-600 dark:text-white/60">
                    {sayi(row.value)} <span className="text-slate-400 dark:text-white/35">(%{row.sharePct})</span>
                  </span>
                  <button
                    type="button"
                    disabled={yukleniyor}
                    onClick={() => kaydet(haric
                      ? haricSiralar.filter((index) => index !== row.index)
                      : [...haricSiralar, row.index])}
                    className="shrink-0 rounded border border-slate-200 px-2 py-0.5 text-[10px] text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-white/10 dark:text-white/60 dark:hover:bg-white/5"
                  >
                    {haric ? 'Geri al' : 'Hariç tut'}
                  </button>
                </li>
              );
            })}
          </ul>

          {degisim && (
            <p className="mt-2 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
              Toplamlar güncellendi: {sayi(degisim.once.totalRevenue)} → <strong>{sayi(degisim.sonra.totalRevenue)}</strong>{' '}
              ({degisim.once.rowCount} → {degisim.sonra.rowCount} satır). Özet, tahmin ve raporlar aynı kayıt kümesinden yeniden hesaplandı.
            </p>
          )}

          <p className="mt-2 text-[10px] text-slate-400 dark:text-white/35">
            Hariç tutulan kayıt silinmez; dosyanız olduğu gibi durur ve karar geri alınabilir.
          </p>
        </>
      )}
    </div>
  );
}
