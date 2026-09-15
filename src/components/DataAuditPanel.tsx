import { useCallback, useEffect, useState } from 'react';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';

/**
 * VERI DENETIMI PANELI.
 *
 * Urunun ilk temas noktasi olarak tasarlandi: bir tahmin "bekleyip gorulur",
 * ama bir veri bulgusu BUGUN dogrulanabilir. Kullanici dosyasini acip bakar,
 * dogru cikar, urune guvenir.
 *
 * Uc tasarim karari:
 *  - BOS DURUM OLUMLUDUR. "Bulgu yok" degil, "N kontrol kosuldu, sorun cikmadi".
 *    Kullanici hicbir sey gormediginde sistemin calisip calismadigini bilmeli.
 *  - HER BULGU "NE DEMEK DEGIL"INI TASIR. Sira disi bir kayit hata kaniti
 *    degildir; bunu yazmayan bir denetci kullaniciyi yanlis suclamaya iter.
 *  - BULGUDAN AKSIYONA TEK ADIM. Satir gosterilen bulgularda dogrudan
 *    "Haric tut" var; kullanici ayri bir ekran aramaz.
 */
interface AffectedRow { index: number; excluded: boolean }

interface Finding {
  code: string;
  title: string;
  detail: string;
  limitation: string;
  /** Bulgunun doğru cevabı satırı hariç tutmak mı? Değilse eylem sunulmaz. */
  actionable: boolean;
  magnitude: number;
  affectedRows: AffectedRow[];
}

interface AuditResponse {
  rowCount: number;
  checksRun: number;
  findings: Finding[];
}

const tr = (value: number): string => new Intl.NumberFormat('tr-TR').format(value);

export default function DataAuditPanel({ onChanged }: { onChanged?: () => void }) {
  const [durum, setDurum] = useState<'bekliyor' | 'yukleniyor' | 'hazir' | 'hata'>('bekliyor');
  const [hata, setHata] = useState('');
  const [veri, setVeri] = useState<AuditResponse | null>(null);
  const [islemde, setIslemde] = useState(false);

  const yukle = useCallback(async () => {
    setDurum('yukleniyor');
    setHata('');
    try {
      const response = await apiFetch(getApiUrl('/api/dataset/audit'), { headers: authHeaders() });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.error?.message || 'Veri denetimi yapılamadı.');
      setVeri(payload as AuditResponse);
      setDurum('hazir');
    } catch (err) {
      setHata((err as Error).message);
      setDurum('hata');
    }
  }, []);

  useEffect(() => { void yukle(); }, [yukle]);

  const haricTut = async (index: number) => {
    setIslemde(true);
    try {
      const mevcut = await apiFetch(getApiUrl('/api/dataset/excluded-rows'), { headers: authHeaders() });
      const mevcutPayload = await mevcut.json().catch(() => null);
      const siralar: number[] = mevcut.ok && Array.isArray(mevcutPayload?.excluded)
        ? mevcutPayload.excluded.map((item: { index: number }) => item.index)
        : [];
      const yeni = siralar.includes(index) ? siralar.filter((x) => x !== index) : [...siralar, index];
      const response = await apiFetch(getApiUrl('/api/dataset/excluded-rows'), {
        method: 'PUT',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ rows: yeni.map((x) => ({ index: x, reason: 'veri denetimi bulgusu' })) })
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error?.message || 'Kayıt hariç tutulamadı.');
      }
      await yukle();
      onChanged?.();
    } catch (err) {
      setHata((err as Error).message);
    } finally {
      setIslemde(false);
    }
  };

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-white/10 dark:bg-white/5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-slate-800 dark:text-white/85">Veri denetimi</h3>
        <button
          type="button"
          onClick={() => void yukle()}
          disabled={durum === 'yukleniyor'}
          className="rounded-lg border border-slate-200 px-2 py-1 text-[10px] text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-white/10 dark:text-white/60 dark:hover:bg-white/5"
        >
          Yeniden tara
        </button>
      </div>

      {durum === 'yukleniyor' && <p className="mt-2 text-xs text-slate-400 dark:text-white/40">Dosya taranıyor…</p>}
      {durum === 'hata' && <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">{hata}</p>}

      {durum === 'hazir' && veri && veri.findings.length === 0 && (
        <p className="mt-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-3 text-xs text-emerald-800 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-200">
          {tr(veri.checksRun)} kontrol çalıştı, {tr(veri.rowCount)} kayıt tarandı — dikkat gerektiren bir durum bulunmadı.
        </p>
      )}

      {durum === 'hazir' && veri && veri.findings.length > 0 && (
        <>
          <p className="mt-2 text-[11px] text-slate-500 dark:text-white/45">
            {tr(veri.rowCount)} kayıtta {tr(veri.checksRun)} kontrol çalıştı; {veri.findings.length} durum incelemenizi bekliyor.
          </p>
          <ul className="mt-2 space-y-2">
            {veri.findings.map((finding) => {
              // Eyleme donusen bir bulgunun TUM satirlari haric tutulduysa
              // kullanici onu ele almistir. Bulgu ekranda ayni sekilde durursa
              // "hala sorun var" izlenimi verir; ele alindigini gostermek
              // kullanicinin ne yaptigini gormesini saglar.
              const eleAlindi = finding.actionable
                && finding.affectedRows.length > 0
                && finding.affectedRows.every((row) => row.excluded);
              return (
              <li
                key={finding.code}
                className={eleAlindi
                  ? 'rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-3 dark:border-emerald-500/20 dark:bg-emerald-500/10'
                  : 'rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 dark:border-amber-500/20 dark:bg-amber-500/10'}
              >
                <p className={eleAlindi
                  ? 'text-xs font-semibold text-emerald-900 dark:text-emerald-200'
                  : 'text-xs font-semibold text-amber-900 dark:text-amber-200'}>
                  {eleAlindi ? '✓ ' : ''}{finding.title}
                  {eleAlindi && <span className="ml-1 font-normal opacity-70">— ele alındı</span>}
                </p>
                <p className="mt-1 text-[11px] text-amber-900/90 dark:text-amber-100/80">{finding.detail}</p>
                <p className="mt-1 text-[10px] italic text-amber-800/70 dark:text-amber-200/50">
                  Bu ne demek değil: {finding.limitation}
                </p>

                {/*
                  Sunulan eylem, bulgunun SOYLEDIGI seyle celisemez.
                  `KACIS_KARAKTERLI_SAYI` gibi bulgular kendi metninde "bu bir
                  hesaplama hatasi degildir" diyor; yanlarina "haric tut"
                  koymak kullaniciyi saglam kayitlari silmeye iterdi. O yuzden
                  eylem yalnizca `actionable` bulgularda cikar; digerlerinde
                  satirlar sadece GORULUR.
                */}
                {finding.affectedRows.length > 0 && finding.actionable && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <span className="text-[10px] text-amber-800/70 dark:text-amber-200/50">İlgili kayıtlar:</span>
                    {finding.affectedRows.map((row) => (
                      <button
                        key={row.index}
                        type="button"
                        disabled={islemde}
                        onClick={() => void haricTut(row.index)}
                        className={`rounded border px-2 py-0.5 text-[10px] disabled:opacity-40 ${
                          row.excluded
                            ? 'border-slate-300 text-slate-500 line-through dark:border-white/15 dark:text-white/35'
                            : 'border-amber-300 text-amber-900 hover:bg-amber-100 dark:border-amber-400/30 dark:text-amber-100 dark:hover:bg-amber-500/20'
                        }`}
                      >
                        satır {tr(row.index + 1)} {row.excluded ? '· geri al' : '· hariç tut'}
                      </button>
                    ))}
                  </div>
                )}

                {finding.affectedRows.length > 0 && !finding.actionable && (
                  <p className="mt-2 text-[10px] text-amber-800/70 dark:text-amber-200/50">
                    İlgili satırlar: {finding.affectedRows.slice(0, 8).map((row) => tr(row.index + 1)).join(', ')}
                    {finding.affectedRows.length > 8 ? ' …' : ''} — bu kayıtlarda çıkarılacak bir şey yok, yalnızca bilginiz için.
                  </p>
                )}
              </li>
              );
            })}
          </ul>
          <p className="mt-2 text-[10px] text-slate-400 dark:text-white/35">
            Hariç tutulan kayıt silinmez; dosyanız olduğu gibi durur ve karar geri alınabilir. Özet, tahmin ve raporlar aynı kayıt kümesinden yeniden hesaplanır.
          </p>
        </>
      )}
    </section>
  );
}
