import { useState } from 'react';
import { AlertTriangle, ArrowLeftRight, FileText, Loader2, Upload } from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';
import { cn } from '../lib/utils';

interface MutabakatFark {
  anahtar: string;
  kova: string;
  olasiSebep: string | null;
  aciklama: string;
  sahip: string;
  eylem: string;
  beklenenKapanma: string | null;
  solBelgeNo: string | null;
  sagBelgeNo: string | null;
  cari: string | null;
  solTarih: string | null;
  sagTarih: string | null;
  solBrut: number | null;
  sagBrut: number | null;
  brutFark: number | null;
}

interface MutabakatYanit {
  taraflar: Array<{ ad: string; belge: number; satir: number; profil: string | null }>;
  ozet: {
    eslesen: number; farkli: number; eslesmeOrani: number;
    kovaSayilari: Record<string, number>;
    sebepSayilari: Record<string, number>;
    eylemSayilari: Record<string, number>;
    sahipSayilari: Record<string, number>;
    toplamMutlakFark: number;
    tekTarafliTutar: number;
    mukerrerTutar: number;
    toplamBelirsizlik: number;
  };
  uyarilar: string[];
  farklar: MutabakatFark[];
}

/** Kullaniciya gosterilecek adlar; kod ici anahtarlar teknik kalir. */
const KOVA_ADI: Record<string, string> = {
  tutar_farki: 'Tutar farkı',
  kdv_farki: 'KDV farkı',
  tarih_farki: 'Tarih farkı',
  sadece_sol: 'Yalnızca 1. dosyada',
  sadece_sag: 'Yalnızca 2. dosyada',
  mukerrer: 'Mükerrer kayıt'
};

const KOVA_RENGI: Record<string, string> = {
  tutar_farki: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/25 dark:bg-rose-500/10 dark:text-rose-300',
  kdv_farki: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/25 dark:bg-rose-500/10 dark:text-rose-300',
  mukerrer: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300',
  tarih_farki: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300',
  sadece_sol: 'border-slate-300 bg-slate-50 text-slate-700 dark:border-white/15 dark:bg-white/5 dark:text-white/70',
  sadece_sag: 'border-slate-300 bg-slate-50 text-slate-700 dark:border-white/15 dark:bg-white/5 dark:text-white/70'
};

/** Is kuyrugu etiketleri: kullanici "ne yapmaliyim" sorusunu buradan cevaplar. */
const EYLEM = {
  duzelt: { ad: 'Düzeltilmeli', sinif: 'border-rose-300 bg-rose-100 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300' },
  sor: { ad: 'Karşı tarafa sor', sinif: 'border-amber-300 bg-amber-100 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300' },
  incele: { ad: 'İncele', sinif: 'border-indigo-300 bg-indigo-100 text-indigo-800 dark:border-indigo-400/30 dark:bg-indigo-400/15 dark:text-indigo-300' },
  izle: { ad: 'İzle', sinif: 'border-slate-300 bg-slate-100 text-slate-700 dark:border-white/15 dark:bg-white/10 dark:text-white/60' }
} as const;

const SAHIP_ADI: Record<string, string> = {
  muhasebe: 'muhasebe', cari: 'karşı taraf', sistem: 'veri/sistem', belirsiz: 'belirsiz'
};

function para(deger: number | null): string {
  if (deger === null) return '—';
  return deger.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function DosyaKutusu({ etiket, aciklama, dosya, onSec }: {
  etiket: string; aciklama: string; dosya: File | null; onSec: (f: File | null) => void;
}) {
  return (
    <label className={cn(
      'flex cursor-pointer flex-col gap-2 rounded-xl border-2 border-dashed p-5 transition-colors',
      dosya
        ? 'border-indigo-300 bg-indigo-50/50 dark:border-indigo-400/30 dark:bg-indigo-400/5'
        : 'border-slate-300 hover:border-slate-400 dark:border-white/15 dark:hover:border-white/25'
    )}>
      <span className="flex items-center gap-2 text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-white/50">
        {dosya ? <FileText className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
        {etiket}
      </span>
      <span className="text-sm font-semibold text-slate-900 dark:text-white">
        {dosya ? dosya.name : 'Dosya seçin'}
      </span>
      <span className="text-xs text-slate-500 dark:text-white/45">{aciklama}</span>
      <input
        type="file"
        accept=".csv,.txt,.xlsx,.xls"
        className="sr-only"
        onChange={(event) => onSec(event.target.files?.[0] ?? null)}
      />
    </label>
  );
}

/**
 * IKI KAYIT KUMESINI KARSILASTIRIR.
 *
 * Tipik kullanim: kendi fatura dokumunu muhasebecinin defter cikstisiyla
 * karsilastirmak. Iki dosya farkli programlardan gelebilir; her biri kendi
 * satici profiliyle taninir.
 *
 * Ekran bilerek FARKLARI gosterir, eslesenleri degil: kullanicinin bakmasi
 * gereken sey farktir. Her farkin yaninda OLASI SEBEP yazar ve bunun bir
 * hipotez oldugu acikca soylenir — sistem hukum vermez, kayit da atmaz.
 */
export default function Mutabakat() {
  const [sol, setSol] = useState<File | null>(null);
  const [sag, setSag] = useState<File | null>(null);
  const [bizimTaraf, setBizimTaraf] = useState<'sol' | 'sag'>('sol');
  const [calisiyor, setCalisiyor] = useState(false);
  const [hata, setHata] = useState<string | null>(null);
  const [sonuc, setSonuc] = useState<MutabakatYanit | null>(null);

  const karsilastir = async () => {
    if (!sol || !sag) return;
    setCalisiyor(true);
    setHata(null);
    setSonuc(null);
    try {
      const [solIcerik, sagIcerik] = await Promise.all([sol.text(), sag.text()]);
      const yanit = await apiFetch(getApiUrl('/api/accounting/mutabakat'), {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ solAd: sol.name, sagAd: sag.name, solContent: solIcerik, sagContent: sagIcerik, bizimTaraf })
      });
      const veri = await yanit.json().catch(() => ({}));
      if (!yanit.ok) throw new Error(veri?.error?.message || 'Karşılaştırma yapılamadı.');
      setSonuc(veri as MutabakatYanit);
    } catch (error) {
      setHata(error instanceof Error ? error.message : 'Karşılaştırma yapılamadı.');
    } finally {
      setCalisiyor(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid gap-4 md:grid-cols-2">
        <DosyaKutusu
          etiket="1. dosya"
          aciklama="Örneğin kendi fatura dökümünüz"
          dosya={sol}
          onSec={(f) => { setSol(f); setSonuc(null); }}
        />
        <DosyaKutusu
          etiket="2. dosya"
          aciklama="Örneğin muhasebecinizin defter çıktısı"
          dosya={sag}
          onSec={(f) => { setSag(f); setSonuc(null); }}
        />
      </div>

      <fieldset className="rounded-xl border border-slate-200 p-4 dark:border-white/10">
        <legend className="px-2 text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-white/50">
          Hangisi sizin kaydınız?
        </legend>
        <p className="mb-2 text-xs text-slate-500 dark:text-white/45">
          Yalnızca bir tarafta bulunan belgede sorumlunun kim olduğu buna bağlı. Seçmezseniz “belirsiz” denir, tahmin edilmez.
        </p>
        <div className="flex flex-wrap gap-2">
          {([['sol', sol?.name || '1. dosya'], ['sag', sag?.name || '2. dosya']] as const).map(([deger, etiket]) => (
            <label key={deger} className={cn(
              'flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold transition-colors',
              bizimTaraf === deger
                ? 'border-indigo-400 bg-indigo-50 text-indigo-700 dark:border-indigo-400/40 dark:bg-indigo-400/10 dark:text-indigo-300'
                : 'border-slate-300 text-slate-600 dark:border-white/15 dark:text-white/60'
            )}>
              <input type="radio" name="bizim-taraf" className="sr-only" checked={bizimTaraf === deger}
                onChange={() => { setBizimTaraf(deger); setSonuc(null); }} />
              <span className="truncate max-w-[220px]">{etiket}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void karsilastir()}
          disabled={!sol || !sag || calisiyor}
          className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-indigo-600 px-5 text-sm font-semibold text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {calisiyor ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowLeftRight className="h-4 w-4" />}
          {calisiyor ? 'Karşılaştırılıyor…' : 'Karşılaştır'}
        </button>
        <span className="text-xs text-slate-500 dark:text-white/45">
          Dosyalarınız sunucuda saklanmaz; karşılaştırma yapılıp sonuç döndürülür.
        </span>
      </div>

      {hata && (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-700 dark:border-rose-500/25 dark:bg-rose-500/10 dark:text-rose-300">
          {hata}
        </div>
      )}

      {sonuc && (
        <div className="space-y-5">
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              { etiket: 'Eşleşme', deger: `%${sonuc.ozet.eslesmeOrani}`, alt: `${sonuc.ozet.eslesen} belge tuttu` },
              { etiket: 'Farklı', deger: String(sonuc.ozet.farkli), alt: 'incelenmesi gereken kayıt' },
              /*
               * MANSET ARTIK `toplamBelirsizlik`.
               *
               * Eskiden yalnizca `toplamMutlakFark` gosteriliyordu; o rakam
               * SADECE iki tarafta da bulunan belgelerdeki sapmayi olcer.
               * Yalnizca bir tarafta duran fatura ile fazladan yazilmis kopya
               * hic sayilmiyordu — yani en pahali iki bulgu mansete girmiyordu.
               */
              {
                etiket: 'Toplam belirsizlik',
                deger: para(sonuc.ozet.toplamBelirsizlik),
                alt: [
                  `${para(sonuc.ozet.toplamMutlakFark)} tutar sapması`,
                  sonuc.ozet.tekTarafliTutar > 0 ? `${para(sonuc.ozet.tekTarafliTutar)} tek tarafta` : null,
                  sonuc.ozet.mukerrerTutar > 0 ? `${para(sonuc.ozet.mukerrerTutar)} fazladan kopya` : null
                ].filter(Boolean).join(' · ')
              }
            ].map((kart) => (
              <div key={kart.etiket} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-white/10 dark:bg-white/[0.03]">
                <p className="text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-white/45">{kart.etiket}</p>
                <p className="mt-1 text-2xl font-bold tabular-figures text-slate-900 dark:text-white">{kart.deger}</p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-white/45">{kart.alt}</p>
              </div>
            ))}
          </div>

          {sonuc.ozet.farkli > 0 && (
            <div className="flex flex-wrap gap-2">
              {(['duzelt', 'sor', 'incele', 'izle'] as const).map((eylem) => {
                const adet = sonuc.ozet.eylemSayilari?.[eylem] ?? 0;
                if (adet === 0) return null;
                return (
                  <span key={eylem} className={cn('rounded-lg border px-3 py-1.5 text-xs font-bold', EYLEM[eylem].sinif)}>
                    {adet} {EYLEM[eylem].ad}
                  </span>
                );
              })}
            </div>
          )}

          {sonuc.uyarilar.map((uyari) => (
            <div key={uyari} className="flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{uyari}</span>
            </div>
          ))}

          {sonuc.farklar.length === 0 ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-5 text-sm text-emerald-800 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-300">
              İki dosya arasında fark bulunamadı.
            </div>
          ) : (
            <div className="overflow-hidden rounded-xl border border-slate-200 dark:border-white/10">
              <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-white/10 dark:bg-white/[0.03]">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  Farklar <span className="font-normal text-slate-500 dark:text-white/45">— büyükten küçüğe</span>
                </h3>
              </div>
              <ul className="divide-y divide-slate-100 dark:divide-white/10">
                {sonuc.farklar.map((fark) => (
                  <li key={fark.anahtar + fark.kova} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-bold text-slate-900 dark:text-white">
                          {fark.solBelgeNo || fark.sagBelgeNo || fark.anahtar}
                        </span>
                        <span className={cn('rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide', KOVA_RENGI[fark.kova] || KOVA_RENGI.sadece_sol)}>
                          {KOVA_ADI[fark.kova] || fark.kova}
                        </span>
                        {fark.cari && <span className="truncate text-xs text-slate-500 dark:text-white/45">{fark.cari}</span>}
                      </div>
                      <p className="mt-1.5 text-xs leading-5 text-slate-600 dark:text-white/60">{fark.aciklama}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className={cn('rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide',
                          EYLEM[fark.eylem as keyof typeof EYLEM]?.sinif ?? EYLEM.izle.sinif)}>
                          {EYLEM[fark.eylem as keyof typeof EYLEM]?.ad ?? fark.eylem}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-white/45">
                          sorumlu: {SAHIP_ADI[fark.sahip] ?? fark.sahip}
                        </span>
                        {fark.beklenenKapanma && (
                          <span className="text-[11px] text-slate-500 dark:text-white/45">
                            · {fark.beklenenKapanma} tarihinde kapanması beklenir
                          </span>
                        )}
                      </div>
                    </div>
                    {fark.brutFark !== null && fark.brutFark !== 0 && (
                      <span className={cn(
                        'shrink-0 tabular-figures text-sm font-bold',
                        fark.brutFark > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-indigo-600 dark:text-indigo-400'
                      )}>
                        {fark.brutFark > 0 ? '+' : ''}{para(fark.brutFark)}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="text-xs leading-5 text-slate-500 dark:text-white/45">
            “Olası sebep” bir <strong>hipotezdir</strong>, hüküm değildir — kararı siz verirsiniz.
            Bu ekran hiçbir kaydı değiştirmez, yalnızca farkı ve muhtemel nedenini gösterir.
          </p>
        </div>
      )}
    </div>
  );
}
