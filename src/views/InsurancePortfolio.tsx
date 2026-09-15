/**
 * SIGORTA PORTFOY EKRANI.
 *
 * Bu ekran TEK BIR DOSYAYI degil, kanonik tablolardaki PORTFOYUN TAMAMINI
 * gosterir. Aktuerin sordugu sorular tek dosyaya sigmaz:
 *
 *   - 2025 yil sonu oranimiz neydi, Ocak'ta raporladigimizla ayni mi?
 *   - Hangi kaza yili kotu gelisiyor?
 *   - Net oranimiz brutten ne kadar farkli?
 *
 * ── GOSTERIM KURALI: HESAPLANAMAYAN SAYI SIFIR DEGILDIR ─────────────────────
 *
 * `null` gelen her deger "—" olarak gosterilir ve mumkunse NEDENI yazilir.
 * Sifir gostermek "oran sifir" demektir; oysa dogru cevap "hesaplanamadi"dir
 * ve ikisi bambaska kararlara yol acar.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Grid3x3, Loader2, RefreshCw, Shield, TrendingUp } from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';

interface TechnicalRatios {
  measurementDate: string;
  knowledgeDate: string;
  writtenPremiumMinor: number;
  earnedPremiumMinor: number;
  unearnedPremiumReserveMinor: number;
  incurredClaimsMinor: number;
  lossRatioOnEarned: number | null;
  lossRatioOnWritten: number | null;
  understatementOnWritten: number | null;
  excludedPolicies: number;
  cededPremiumMinor: number;
  cededClaimMinor: number;
  netLossRatio: number | null;
  netUnavailableReason?: string;
}

interface TriangleRow {
  cohort: number;
  cumulative: (number | null)[];
  claimCount: number;
}

interface Triangle {
  basis: 'accident_year' | 'reporting_year';
  measure: 'paid' | 'incurred';
  rows: TriangleRow[];
  valuationYear: number;
  rawLinkRatios: (number | null)[];
  excludedClaims: number;
  basisReason: string;
}

/** Kurusu okunur paraya cevirir. */
function para(kurus: number | null | undefined): string {
  if (kurus === null || kurus === undefined) return '—';
  return new Intl.NumberFormat('tr-TR', {
    style: 'currency',
    currency: 'TRY',
    maximumFractionDigits: 0
  }).format(kurus / 100);
}

/** Orani yuzde olarak yazar. `null` ise "—" — ASLA %0 degil. */
function yuzde(oran: number | null | undefined, basamak = 2): string {
  if (oran === null || oran === undefined) return '—';
  return `%${(oran * 100).toFixed(basamak)}`;
}

function bugun(): string {
  return new Date().toISOString().slice(0, 10);
}

const InsurancePortfolio: React.FC = () => {
  const [olcumTarihi, setOlcumTarihi] = useState(bugun());
  const [bilgiTarihi, setBilgiTarihi] = useState(bugun());
  const [olcu, setOlcu] = useState<'paid' | 'incurred'>('paid');

  const [oranlar, setOranlar] = useState<TechnicalRatios | null>(null);
  const [ucgen, setUcgen] = useState<Triangle | null>(null);
  const [yukleniyor, setYukleniyor] = useState(false);
  const [hata, setHata] = useState<string | null>(null);

  const yukle = useCallback(async () => {
    setYukleniyor(true);
    setHata(null);
    try {
      const sorgu = new URLSearchParams({
        measurementDate: olcumTarihi,
        knowledgeDate: bilgiTarihi
      });
      const [oranYanit, ucgenYanit] = await Promise.all([
        apiFetch(getApiUrl(`/api/insurance/portfolio/ratios?${sorgu}`), { headers: authHeaders() }),
        apiFetch(
          getApiUrl(
            `/api/insurance/portfolio/triangle?measure=${olcu}&knowledgeDate=${encodeURIComponent(bilgiTarihi)}`
          ),
          { headers: authHeaders() }
        )
      ]);

      if (!oranYanit.ok || !ucgenYanit.ok) {
        throw new Error('Portföy verisi alınamadı.');
      }
      const oranVeri = await oranYanit.json();
      setOranlar(oranVeri.ratios as TechnicalRatios);
      setUcgen((await ucgenYanit.json()) as Triangle);
    } catch (error) {
      setHata(error instanceof Error ? error.message : 'Portföy verisi alınamadı.');
    } finally {
      setYukleniyor(false);
    }
  }, [olcumTarihi, bilgiTarihi, olcu]);

  useEffect(() => {
    void yukle();
  }, [yukle]);

  const portfoyBos = oranlar !== null && oranlar.writtenPremiumMinor === 0;
  const gelisimSayisi = ucgen?.rows.reduce((enFazla, satir) => Math.max(enFazla, satir.cumulative.length), 0) ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <Shield className="w-5 h-5 text-indigo-400" /> Sigorta Portföyü
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Tüm yüklemelerin birikmiş hâli. Tek bir dosyanın analizi için “Analizler” ekranını kullanın.
          </p>
        </div>
        <button
          onClick={() => void yukle()}
          disabled={yukleniyor}
          className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-sm font-semibold"
        >
          {yukleniyor ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          Yenile
        </button>
      </div>

      {/* Iki tarih AYRI parametredir; birlestirmek cift zamanli modelin
          anlamini yok eder. Kullaniciya da ayri aciklanir. */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-900/60 border border-slate-800 rounded-xl p-4">
        <label className="text-sm">
          <span className="block text-slate-300 font-semibold mb-1">Ölçüm tarihi</span>
          <input
            type="date"
            value={olcumTarihi}
            onChange={(event) => setOlcumTarihi(event.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
          />
          <span className="block text-xs text-slate-500 mt-1">Bu tarihe kadar ne kadar kazanıldı</span>
        </label>
        <label className="text-sm">
          <span className="block text-slate-300 font-semibold mb-1">Bilgi tarihi</span>
          <input
            type="date"
            value={bilgiTarihi}
            onChange={(event) => setBilgiTarihi(event.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
          />
          <span className="block text-xs text-slate-500 mt-1">Hangi tarihteki bilgiyle bakıyoruz</span>
        </label>
        <label className="text-sm">
          <span className="block text-slate-300 font-semibold mb-1">Üçgen ölçüsü</span>
          <select
            value={olcu}
            onChange={(event) => setOlcu(event.target.value as 'paid' | 'incurred')}
            className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
          >
            <option value="paid">Ödenen</option>
            <option value="incurred">Gerçekleşmiş (muallak dâhil)</option>
          </select>
        </label>
      </div>

      {hata && (
        <div className="flex items-start gap-2 bg-red-950/50 border border-red-900 rounded-xl p-4 text-sm text-red-300">
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
          <span>{hata}</span>
        </div>
      )}

      {portfoyBos && !hata && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-6 text-sm text-slate-400">
          <p className="text-slate-300 font-semibold mb-1">Portföyde henüz veri yok.</p>
          <p>
            Poliçe ve hasar bilgisi içeren bir dosya yüklediğinizde kanonik modele otomatik olarak
            işlenir ve bu ekran dolar. Yalnızca sigorta olarak sınıflanan dosyalar işlenir.
          </p>
        </div>
      )}

      {oranlar && !portfoyBos && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/*
              Iki oran YAN YANA gosterilir. Kullanici cogu zaman yazilan prim
              paydali sayiyi baska bir raporda gormustur; farkin nereden
              geldigini gormesi gerekir.
            */}
            <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-4">
              <div className="text-xs text-slate-400 font-semibold uppercase tracking-wide">
                Hasar/Prim — kazanılmış paydalı
              </div>
              <div className="text-3xl font-bold text-white mt-1">{yuzde(oranlar.lossRatioOnEarned)}</div>
              <div className="text-xs text-slate-500 mt-2">Aktüeryal tanım. Doğru payda budur.</div>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-4">
              <div className="text-xs text-slate-400 font-semibold uppercase tracking-wide">
                Hasar/Prim — yazılan paydalı
              </div>
              <div className="text-3xl font-bold text-slate-400 mt-1">{yuzde(oranlar.lossRatioOnWritten)}</div>
              <div className="text-xs text-slate-500 mt-2">
                {oranlar.understatementOnWritten !== null && oranlar.understatementOnWritten > 0
                  ? `Bu payda oranı ${(oranlar.understatementOnWritten * 100).toFixed(2)} puan DÜŞÜK gösteriyor.`
                  : 'Karşılaştırma için.'}
              </div>
            </div>

            <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-4">
              <div className="text-xs text-slate-400 font-semibold uppercase tracking-wide">
                Net Hasar/Prim
              </div>
              <div className="text-3xl font-bold text-white mt-1">{yuzde(oranlar.netLossRatio)}</div>
              <div className="text-xs text-slate-500 mt-2">
                {oranlar.netUnavailableReason ?? 'Reasürans devri düşülmüş.'}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              ['Yazılan prim', para(oranlar.writtenPremiumMinor)],
              ['Kazanılmış prim', para(oranlar.earnedPremiumMinor)],
              ['Kazanılmamış prim karşılığı', para(oranlar.unearnedPremiumReserveMinor)],
              ['Gerçekleşmiş hasar', para(oranlar.incurredClaimsMinor)]
            ].map(([etiket, deger]) => (
              <div key={etiket} className="bg-slate-900/60 border border-slate-800 rounded-xl p-4">
                <div className="text-xs text-slate-400 font-semibold">{etiket}</div>
                <div className="text-lg font-bold text-white mt-1">{deger}</div>
              </div>
            ))}
          </div>

          {oranlar.excludedPolicies > 0 && (
            <div className="flex items-start gap-2 bg-amber-950/40 border border-amber-900/60 rounded-xl p-3 text-xs text-amber-300">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>
                {oranlar.excludedPolicies} poliçe dönem tarihi eksik olduğu için kazanılmış prim
                hesabına <strong>girmedi</strong>. Süre varsayılmadı.
              </span>
            </div>
          )}
        </>
      )}

      {ucgen && ucgen.rows.length > 0 && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2">
            <Grid3x3 className="w-4 h-4 text-indigo-400" />
            <h3 className="font-bold text-white">
              Hasar Gelişim Üçgeni — {ucgen.measure === 'paid' ? 'ödenen' : 'gerçekleşmiş'}
            </h3>
          </div>
          <p className="text-xs text-slate-400">{ucgen.basisReason}</p>

          {/* Genis tablo KENDI icinde kayar; sayfa yatay kaymaz. */}
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-slate-400 border-b border-slate-800">
                  <th className="text-left py-2 pr-4 font-semibold">
                    {ucgen.basis === 'accident_year' ? 'Kaza yılı' : 'İhbar yılı'}
                  </th>
                  {Array.from({ length: gelisimSayisi }, (_, index) => (
                    <th key={index} className="text-right py-2 px-3 font-semibold whitespace-nowrap">
                      Gel. {index}
                    </th>
                  ))}
                  <th className="text-right py-2 pl-3 font-semibold">Dosya</th>
                </tr>
              </thead>
              <tbody>
                {ucgen.rows.map((satir) => (
                  <tr key={satir.cohort} className="border-b border-slate-800/60">
                    <td className="py-2 pr-4 font-semibold text-white">{satir.cohort}</td>
                    {Array.from({ length: gelisimSayisi }, (_, index) => {
                      const deger = satir.cumulative[index];
                      return (
                        <td
                          key={index}
                          className={`text-right py-2 px-3 whitespace-nowrap ${
                            deger === null || deger === undefined ? 'text-slate-700' : 'text-slate-200'
                          }`}
                        >
                          {/* Yasanmamis donem "—" kalir; sifir GOSTERILMEZ. */}
                          {deger === null || deger === undefined ? '—' : para(deger)}
                        </td>
                      );
                    })}
                    <td className="text-right py-2 pl-3 text-slate-400">{satir.claimCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="pt-2 border-t border-slate-800">
            <div className="flex items-center gap-2 text-xs text-slate-400 font-semibold mb-2">
              <TrendingUp className="w-3.5 h-3.5" /> Ham gelişim faktörleri
            </div>
            <div className="flex flex-wrap gap-2">
              {ucgen.rawLinkRatios.map((faktor, index) => (
                <span
                  key={index}
                  className="px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300"
                >
                  {index}→{index + 1}: <strong>{faktor === null ? '—' : faktor.toFixed(4)}</strong>
                </span>
              ))}
            </div>
            {/*
              Bu sinir bilincli olarak EKRANDA yazilidir: kullanici burada bir
              IBNR rakami aramamalidir.
            */}
            <p className="text-xs text-slate-500 mt-3 leading-relaxed">
              Bu faktörler <strong>seçilmemiş</strong> ham değerlerdir. Nihai IBNR, faktör seçimi
              gerektirir (hangi yıllar ortalamaya girer, aykırı yıl dışlanır mı, kuyruk faktörü ne
              olur) ve bu aktüeryal bir yargıdır. Sistem otomatik IBNR üretmez.
            </p>
            {ucgen.excludedClaims > 0 && (
              <p className="text-xs text-amber-400 mt-2">
                {ucgen.excludedClaims} dosya tarih bilgisi okunamadığı için üçgene girmedi.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default InsurancePortfolio;
