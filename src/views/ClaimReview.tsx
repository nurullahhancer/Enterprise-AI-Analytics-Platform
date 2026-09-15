/**
 * HASAR İNCELEME EKRANI (YAPILACAK P6).
 *
 * Uzmanin ilk ihtiyaci skor DEGIL, gerekce ve zaman cizgisidir. Bu yuzden
 * ekran skoru one cikarmaz: her satirda NEDEN KODLARI, dosya acilinca da
 * OLAY KRONOLOJISI gosterilir.
 *
 * ── EKRANDA ACIKCA YAZAN SINIRLAR ───────────────────────────────────────────
 *
 * 1. Kurallar TASLAK durumdadir ve varsayilan calistirmada devreye girmez.
 * 2. Karar bir ONERIDIR; otomatik aksiyon YOKTUR.
 * 3. `INSUFFICIENT_DATA` bir "temiz" sonucu DEGILDIR.
 *
 * Bu uc cumle koda gomulu kalirsa kimse okumaz; kullanicinin gordugu yerde
 * durmalidir.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ClipboardList, Loader2, Play, RefreshCw, ShieldAlert } from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';

interface QueueItem {
  decisionId: string;
  claimKey: string;
  score: number | null;
  band: string;
  reasonCodes: string[];
  ruleSetVersion: string;
  recommendedAction: string;
  evaluatedCount: number;
  notEvaluatedCount: number;
  createdAt: string;
}

interface ChronologyEvent {
  type: string;
  businessDate: string | null;
  recordedAt: string | null;
  label: string;
  amountMinor?: number | null;
  previousAmountMinor?: number | null;
  deltaMinor?: number | null;
  detail?: string | null;
}

interface ClaimDetail {
  chronology: {
    claimKey: string;
    claimNumber: string | null;
    events: ChronologyEvent[];
    notificationDelayDays: number | null;
  };
  decisions: QueueItem[];
}

interface FraudRuleInfo {
  id: string;
  label: string;
  status: string;
  owner: string;
  rationale: string;
  falsePositiveNote: string;
}

function para(kurus: number | null | undefined): string {
  if (kurus === null || kurus === undefined) return '—';
  return new Intl.NumberFormat('tr-TR', {
    style: 'currency',
    currency: 'TRY',
    maximumFractionDigits: 0
  }).format(kurus / 100);
}

/** `null` skor "—" gosterilir; ASLA %0 degil. */
function yuzde(oran: number | null): string {
  if (oran === null || oran === undefined) return '—';
  return `%${(oran * 100).toFixed(0)}`;
}

function bandRozeti(band: string): string {
  if (band === 'HIGH') return 'bg-red-950/70 text-red-300 border-red-800/60';
  if (band === 'MEDIUM') return 'bg-amber-950/70 text-amber-300 border-amber-800/60';
  if (band === 'INSUFFICIENT_DATA') return 'bg-slate-800 text-slate-300 border-slate-700';
  return 'bg-emerald-950/70 text-emerald-300 border-emerald-800/60';
}

const BAND_ETIKET: Record<string, string> = {
  HIGH: 'Yüksek',
  MEDIUM: 'Orta',
  LOW: 'Düşük',
  INSUFFICIENT_DATA: 'Veri yetersiz'
};

const ClaimReview: React.FC = () => {
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [rules, setRules] = useState<FraudRuleInfo[]>([]);
  const [secili, setSecili] = useState<ClaimDetail | null>(null);
  const [yukleniyor, setYukleniyor] = useState(false);
  const [calisiyor, setCalisiyor] = useState(false);
  const [hata, setHata] = useState<string | null>(null);
  const [sonKosum, setSonKosum] = useState<string | null>(null);

  const kuyrukYukle = useCallback(async () => {
    setYukleniyor(true);
    setHata(null);
    try {
      const [kuyrukYanit, kuralYanit] = await Promise.all([
        apiFetch(getApiUrl('/api/insurance/claims/review-queue?limit=50'), {
          headers: authHeaders()
        }),
        apiFetch(getApiUrl('/api/insurance/fraud-rules'), { headers: authHeaders() })
      ]);
      if (!kuyrukYanit.ok) throw new Error('İnceleme kuyruğu alınamadı.');
      setQueue((await kuyrukYanit.json()).queue as QueueItem[]);
      if (kuralYanit.ok) setRules((await kuralYanit.json()).rules as FraudRuleInfo[]);
    } catch (error) {
      setHata(error instanceof Error ? error.message : 'İnceleme kuyruğu alınamadı.');
    } finally {
      setYukleniyor(false);
    }
  }, []);

  useEffect(() => {
    void kuyrukYukle();
  }, [kuyrukYukle]);

  const dosyaAc = useCallback(async (claimKey: string) => {
    setHata(null);
    try {
      const yanit = await apiFetch(
        getApiUrl(`/api/insurance/claims/${encodeURIComponent(claimKey)}`),
        { headers: authHeaders() }
      );
      if (!yanit.ok) throw new Error('Dosya açılamadı.');
      setSecili((await yanit.json()) as ClaimDetail);
    } catch (error) {
      setHata(error instanceof Error ? error.message : 'Dosya açılamadı.');
    }
  }, []);

  /** Taslak kurallari calistirmak ACIK ISTEKTIR; kullanici ne yaptigini bilir. */
  const kararUret = useCallback(
    async (taslakDahil: boolean) => {
      setCalisiyor(true);
      setHata(null);
      try {
        const yanit = await apiFetch(getApiUrl('/api/insurance/decisions/run'), {
          method: 'POST',
          headers: { ...authHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ includeDraftRules: taslakDahil })
        });
        if (!yanit.ok) throw new Error('Kararlar üretilemedi.');
        const sonuc = await yanit.json();
        setSonKosum(
          `${sonuc.claimsEvaluated} dosya değerlendirildi, ${sonuc.decisionsWritten} yeni karar, ` +
            `${sonuc.signalsWritten} sinyal.` +
            (sonuc.includedDraftRules ? ' (taslak kurallar dâhil)' : ' (yalnızca onaylı kurallar)')
        );
        await kuyrukYukle();
      } catch (error) {
        setHata(error instanceof Error ? error.message : 'Kararlar üretilemedi.');
      } finally {
        setCalisiyor(false);
      }
    },
    [kuyrukYukle]
  );

  const kuralHaritasi = new Map(rules.map((kural) => [kural.id, kural]));

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 text-amber-400" /> Hasar İnceleme Kuyruğu
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Kural motoru bir <strong>öneri</strong> üretir; otomatik aksiyon yoktur. Her dosya insan
            incelemesi gerektirir.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={() => void kararUret(false)}
            disabled={calisiyor}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-white text-sm font-semibold"
          >
            {calisiyor ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            Onaylı kurallarla çalıştır
          </button>
          <button
            onClick={() => void kararUret(true)}
            disabled={calisiyor}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white text-sm font-semibold"
            title="Taslak kurallar henüz iş sahibi tarafından onaylanmadı"
          >
            <Play className="w-4 h-4" /> Taslak kurallar dâhil
          </button>
          <button
            onClick={() => void kuyrukYukle()}
            disabled={yukleniyor}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-sm font-semibold"
          >
            <RefreshCw className="w-4 h-4" /> Yenile
          </button>
        </div>
      </div>

      {/*
        Bu uyari EKRANDA durur: kurallar henuz alan uzmani tarafindan
        onaylanmadi ve bu, sonuclari yorumlarken bilinmesi gereken en onemli
        seydir.
      */}
      <div className="flex items-start gap-2 bg-amber-950/40 border border-amber-900/60 rounded-xl p-3 text-xs text-amber-300">
        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
        <span>
          Kural seti <strong>taslak</strong> durumdadır: sektör pratiğinden türetilmiştir, şirketin
          kendi senaryolarıyla henüz doğrulanmamıştır. “Onaylı kurallarla çalıştır” bu yüzden boş
          kuyruk üretir — bu bir hata değil, güvenli varsayılandır.
        </span>
      </div>

      {sonKosum && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-3 text-sm text-slate-300">
          {sonKosum}
        </div>
      )}

      {hata && (
        <div className="flex items-start gap-2 bg-red-950/50 border border-red-900 rounded-xl p-4 text-sm text-red-300">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{hata}</span>
        </div>
      )}

      {queue.length === 0 && !yukleniyor && !hata && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-6 text-sm text-slate-400">
          <p className="text-slate-300 font-semibold mb-1">Kuyrukta dosya yok.</p>
          <p>
            Poliçe ve hasar verisi yükledikten sonra “Taslak kurallar dâhil” ile çalıştırın.
          </p>
        </div>
      )}

      {queue.length > 0 && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-slate-400 border-b border-slate-800 bg-slate-950/40">
                  <th className="text-left py-2 px-3 font-semibold">Bant</th>
                  <th className="text-right py-2 px-3 font-semibold">Skor</th>
                  <th className="text-left py-2 px-3 font-semibold">Gerekçe</th>
                  <th className="text-right py-2 px-3 font-semibold">Değerlendirilen</th>
                  <th className="text-left py-2 px-3 font-semibold">Kural sürümü</th>
                </tr>
              </thead>
              <tbody>
                {queue.map((satir) => (
                  <tr
                    key={satir.decisionId}
                    onClick={() => void dosyaAc(satir.claimKey)}
                    className="border-b border-slate-800/60 hover:bg-slate-800/40 cursor-pointer"
                  >
                    <td className="py-2 px-3">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-full text-xs font-bold border ${bandRozeti(satir.band)}`}
                      >
                        {BAND_ETIKET[satir.band] ?? satir.band}
                      </span>
                    </td>
                    <td className="text-right py-2 px-3 text-white font-semibold">
                      {yuzde(satir.score)}
                    </td>
                    <td className="py-2 px-3">
                      <div className="flex flex-wrap gap-1">
                        {satir.reasonCodes.length === 0 ? (
                          <span className="text-slate-500">—</span>
                        ) : (
                          satir.reasonCodes.map((kod) => (
                            <span
                              key={kod}
                              title={kuralHaritasi.get(kod)?.rationale ?? kod}
                              className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-xs text-slate-300"
                            >
                              {kuralHaritasi.get(kod)?.label ?? kod}
                            </span>
                          ))
                        )}
                      </div>
                    </td>
                    <td className="text-right py-2 px-3 text-slate-400">
                      {satir.evaluatedCount}/{satir.evaluatedCount + satir.notEvaluatedCount}
                    </td>
                    <td className="py-2 px-3 text-slate-500 text-xs">{satir.ruleSetVersion}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {secili && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-4 space-y-4">
          <div className="flex items-center gap-2">
            <ClipboardList className="w-4 h-4 text-indigo-400" />
            <h3 className="font-bold text-white">
              Dosya {secili.chronology.claimNumber ?? secili.chronology.claimKey}
            </h3>
            {secili.chronology.notificationDelayDays !== null && (
              <span className="text-xs text-slate-400">
                İhbar gecikmesi: {secili.chronology.notificationDelayDays} gün
              </span>
            )}
          </div>

          {/*
            Zaman cizgisi skordan ONCE gelir: fraud kaliplari tek tek olaylarda
            degil, olaylarin SIRASINDA gorunur.
          */}
          <ol className="space-y-2">
            {secili.chronology.events.map((olay, index) => (
              <li
                key={`${olay.type}-${index}`}
                className="flex items-start gap-3 text-sm border-l-2 border-slate-700 pl-3"
              >
                <span className="text-slate-500 w-24 shrink-0 tabular-nums">
                  {olay.businessDate ?? '—'}
                </span>
                <span className="text-slate-200 flex-1">
                  {olay.label}
                  {olay.detail && <span className="text-slate-500"> · {olay.detail}</span>}
                  {olay.deltaMinor !== null && olay.deltaMinor !== undefined && (
                    <span className={olay.deltaMinor > 0 ? 'text-amber-400' : 'text-emerald-400'}>
                      {' '}
                      ({para(olay.previousAmountMinor)} → {para(olay.amountMinor)})
                    </span>
                  )}
                </span>
                {olay.amountMinor !== null && olay.amountMinor !== undefined && olay.deltaMinor == null && (
                  <span className="text-slate-300 tabular-nums">{para(olay.amountMinor)}</span>
                )}
              </li>
            ))}
          </ol>

          <div className="pt-3 border-t border-slate-800">
            <div className="text-xs text-slate-400 font-semibold mb-2">Karar geçmişi</div>
            {secili.decisions.length === 0 ? (
              <p className="text-sm text-slate-500">Bu dosya için henüz karar üretilmedi.</p>
            ) : (
              <div className="space-y-2">
                {secili.decisions.map((karar) => (
                  <div key={karar.decisionId} className="text-sm text-slate-300">
                    <span
                      className={`inline-flex px-2 py-0.5 rounded-full text-xs font-bold border mr-2 ${bandRozeti(karar.band)}`}
                    >
                      {BAND_ETIKET[karar.band] ?? karar.band}
                    </span>
                    {yuzde(karar.score)} · {karar.reasonCodes.join(', ') || 'gerekçe yok'} ·{' '}
                    <span className="text-slate-500">{karar.ruleSetVersion}</span>
                  </div>
                ))}
              </div>
            )}
            {/*
              `INSUFFICIENT_DATA` bir "temiz" sonucu DEGILDIR; kullanicinin bunu
              gormesi gerekir.
            */}
            {secili.decisions.some((k) => k.band === 'INSUFFICIENT_DATA') && (
              <p className="text-xs text-amber-400 mt-2">
                Bu dosyada kuralların çoğu veri eksikliğinden değerlendirilemedi. Bu, dosyanın temiz
                olduğu anlamına <strong>gelmez</strong>.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ClaimReview;
