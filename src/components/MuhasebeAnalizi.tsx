import React from 'react';
import { moneyIn } from '../lib/money';
import type { FinancialSpecializedAnalysis } from '../server/intelligence/types';

const DASH = '—';

/**
 * MUHASEBE ANALIZI PANELI.
 *
 * Mali ozet, muhasebe metrikleri, boyut kirilimi ve dagitim denetimi
 * hesaplaniyordu ama HICBIRI ekranda gorunmuyordu.
 *
 * GOSTERIM KURALI: hesaplanamayan deger `—` olarak gosterilir ve NEDENI
 * yazilir; sifir gosterilmez. Sifir "olculdu ve sifir cikti" demektir, oysa
 * kastedilen "olculemedi"dir -- bu ayrim muhasebede karar degistirir.
 */

const OLCU_ETIKETI: Record<string, string> = {
  net_hareket: 'Borç − Alacak (net hareket)',
  matrah: 'KDV hariç tutar (matrah)',
  brut: 'Brüt/genel toplam',
  sayisal: 'Sayısal tutar kolonu',
  yok: 'Tutar kolonu yok'
};

function Kart({ etiket, deger, ipucu, ton }: { etiket: string; deger: string; ipucu?: string; ton?: 'uyari' | 'iyi' }) {
  const cerceve =
    ton === 'uyari'
      ? 'border-amber-300 dark:border-amber-700'
      : ton === 'iyi'
        ? 'border-emerald-300 dark:border-emerald-700'
        : 'border-slate-200 dark:border-slate-700';
  return (
    <article className={`rounded-xl border p-4 ${cerceve}`}>
      <h4 className="text-sm font-medium text-slate-600 dark:text-slate-300">{etiket}</h4>
      <p className="mt-2 text-xl font-bold">{deger}</p>
      {ipucu && <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{ipucu}</p>}
    </article>
  );
}

export function MuhasebeAnalizi({ analysis }: { analysis: FinancialSpecializedAnalysis }) {
  const { maliOzet, muhasebeKpis, boyutKirilimi, dagitimDenetimi } = analysis;
  const pb = analysis.reportingCurrency;
  const para = (deger: number | null | undefined) => moneyIn(deger, pb, DASH);

  const olculebilenKpi = muhasebeKpis.filter((k) => k.value !== null);
  const olculemeyenKpi = muhasebeKpis.filter((k) => k.value === null);
  const ihlaller = dagitimDenetimi?.ihlaller ?? [];

  const gosterilecekVar =
    maliOzet !== null || olculebilenKpi.length > 0 || boyutKirilimi.length > 0 || (dagitimDenetimi?.uygulanabilir ?? false);
  if (!gosterilecekVar) return null;

  return (
    <section className="space-y-6 rounded-2xl border border-emerald-200 p-5 dark:border-emerald-900">
      <div>
        <h3 className="text-lg font-bold">Muhasebe Analizi</h3>
        <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          Tekdüzen hesap planı, dönem metrikleri ve boyut kırılımı
        </p>
      </div>

      {/*
        DAGITIM DENETIMI EN USTTE: Logo %100 etmeyen aktarimi REDDEDER.
        Kullanicinin bunu yuklemeden once gormesi gerekir; asagida kalirsa
        hatayi Logo'nun hata ekraninda kesfeder.
      */}
      {dagitimDenetimi?.uygulanabilir && (
        <div
          className={`rounded-xl border p-4 text-sm ${
            ihlaller.length === 0
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-200'
              : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200'
          }`}
        >
          <p className="font-bold">
            {ihlaller.length === 0
              ? `Dağıtım oranları tutarlı — ${dagitimDenetimi.grupSayisi} satırın tamamı %100`
              : `${ihlaller.length} satırın dağıtım oranı %100 etmiyor`}
          </p>
          <p className="mt-1 text-xs">
            {dagitimDenetimi.grupSayisi} dağıtım grubu denetlendi ·{' '}
            {dagitimDenetimi.gruplama === 'fis_ve_satir' ? 'Fiş ve satır numarasına göre' : 'Yalnız fiş numarasına göre'}{' '}
            gruplandı.
            {ihlaller.length > 0 && ' Logo bu aktarımı reddeder; yüklemeden önce düzeltilmelidir.'}
          </p>
          {ihlaller.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-current/20">
                    <th className="p-2">Fiş</th>
                    <th className="p-2">Satır</th>
                    <th className="p-2">Toplam Oran</th>
                    <th className="p-2">Parça</th>
                  </tr>
                </thead>
                <tbody>
                  {ihlaller.slice(0, 20).map((i) => (
                    <tr key={`${i.fis}-${i.satir}`}>
                      <td className="p-2 font-medium">{i.fis || DASH}</td>
                      <td className="p-2">{i.satir || DASH}</td>
                      <td className="p-2 font-bold">
                        %{i.toplamOran.toLocaleString('tr-TR', { maximumFractionDigits: 2 })}
                      </td>
                      <td className="p-2">{i.parcaSayisi}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {ihlaller.length > 20 && <p className="mt-2 text-xs">İlk 20 satır gösteriliyor.</p>}
            </div>
          )}
        </div>
      )}

      {maliOzet && (
        <div className="space-y-3">
          <h4 className="text-base font-semibold">Mali Özet</h4>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {maliOzet.taninanSatir.toLocaleString('tr-TR')} satırın hesap kodu tanındı
            {maliOzet.taninmayanSatir > 0 && ` · ${maliOzet.taninmayanSatir.toLocaleString('tr-TR')} satır tanınmadı ve toplamlara girmedi`}.
            {/*
              ARA TOPLAM SATIRLARI SESSIZCE ATILMAZ. Kullanici dosyasinda 424
              satir gorup panelde 272 gorunce nedenini bilmelidir; aksi halde
              "satirlarim kayboldu" diye dusunur.
            */}
            {/*
              TASLAK BELGE MUHASEBE KAYDI DEGILDIR ama kullanici dosyasinda
              onu goruyor; neden toplanmadigini SOYLEMEK gerekir. Logo'nun
              kendi mizani da taslak fisleri tasimaz.
            */}
            {maliOzet.taslakSatir > 0 && (
              <>
                {' '}
                <strong>{maliOzet.taslakSatir.toLocaleString('tr-TR')}</strong> satır taslak
                durumda olduğu için toplanmadı; taslak belge henüz kesinleşmiş bir muhasebe
                kaydı değildir.
              </>
            )}
            {maliOzet.araToplamSatir > 0 && (
              <>
                {' '}
                <strong>{maliOzet.araToplamSatir.toLocaleString('tr-TR')}</strong> satır alt kırılımı
                bulunan ara toplam olduğu için toplanmadı; aynı tutar iki kez sayılmasın diye yalnızca
                en alt kırılım kullanıldı.
              </>
            )}
          </p>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Kart etiket="Nakit" deger={para(maliOzet.nakit)} />
            <Kart etiket="Ticari Alacak" deger={para(maliOzet.ticariAlacak)} />
            <Kart etiket="Ticari Borç" deger={para(maliOzet.ticariBorc)} />
            <Kart etiket="Stok" deger={para(maliOzet.stok)} />
            <Kart etiket="Net Satış" deger={para(maliOzet.netSatis)} ipucu={`Brüt ${para(maliOzet.brutSatis)} − iade/indirim ${para(maliOzet.satisIndirimi)}`} />
            <Kart etiket="Satılan Malın Maliyeti" deger={para(maliOzet.satilanMalMaliyeti)} />
            <Kart etiket="Brüt Kâr" deger={para(maliOzet.brutKar)} ipucu="Net satış − SMM" />
            <Kart etiket="Faaliyet Gideri" deger={para(maliOzet.faaliyetGideri)} />
            <Kart
              etiket={maliOzet.kdvPozisyonu >= 0 ? 'Ödenecek KDV' : 'Devreden KDV'}
              deger={para(Math.abs(maliOzet.kdvPozisyonu))}
              ipucu={`Hesaplanan ${para(maliOzet.hesaplananKdv)} − indirilecek ${para(maliOzet.indirilecekKdv)}`}
            />
            <Kart
              etiket="Mizan Denkliği"
              deger={maliOzet.denk ? 'Denk' : 'Denk değil'}
              ton={maliOzet.denk ? 'iyi' : 'uyari'}
              ipucu={`Borç ${para(maliOzet.toplamBorc)} · Alacak ${para(maliOzet.toplamAlacak)}`}
            />
          </div>
        </div>
      )}

      {olculebilenKpi.length > 0 && (
        <div className="space-y-3">
          <h4 className="text-base font-semibold">Dönem Metrikleri</h4>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {olculebilenKpi.map((k) => (
              <article key={k.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
                <h5 className="text-sm font-medium text-slate-600 dark:text-slate-300">{k.label}</h5>
                <p className="mt-2 text-xl font-bold">
                  {k.unit === 'currency' ? para(k.value) : k.value!.toLocaleString('tr-TR')}
                </p>
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{k.formula}</p>
                <p className="mt-1 text-xs text-slate-400 dark:text-slate-500">
                  {k.sampleSize.toLocaleString('tr-TR')} satır · {k.caveat}
                </p>
                {/*
                  TEVKIFAT KOLONU YOKSA sonuc eksik olabilir ve kullanici bunu
                  BILMELIDIR. Sessizce "toplam KDV = odenecek KDV" demek yanlis
                  guven verir.
                */}
                {k.basis === 'tevkifat_kolonu_yok' && (
                  <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                    Tevkifat kolonu bulunamadı; tevkifatlı belge varsa bu tutar olduğundan yüksektir.
                  </p>
                )}
              </article>
            ))}
          </div>
        </div>
      )}

      {/*
        HESAPLANAMAYAN METRIK GIZLENMEZ. Kullanici hangi kolonu eklerse hangi
        metrigin gelecegini gormelidir; gizlenirse eksik dosya sessizce eksik
        rapor uretir.
      */}
      {olculemeyenKpi.length > 0 && (
        <details className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
          <summary className="cursor-pointer text-sm font-medium">
            Hesaplanamayan {olculemeyenKpi.length} metrik — eksik kolonlar
          </summary>
          <ul className="mt-3 space-y-2 text-xs text-slate-600 dark:text-slate-300">
            {olculemeyenKpi.map((k) => (
              <li key={k.id}>
                <strong>{k.label}:</strong> {k.unavailableReason ?? 'Gerekli alanlar eşlenmedi.'}
              </li>
            ))}
          </ul>
        </details>
      )}

      {boyutKirilimi.length > 0 && (
        <div className="space-y-4">
          <h4 className="text-base font-semibold">Boyut Kırılımı</h4>
          {boyutKirilimi.map((k) => (
            <div key={k.boyut} className="rounded-xl border border-slate-200 p-4 dark:border-slate-700">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h5 className="font-semibold">
                  {k.label} <span className="text-xs font-normal text-slate-500">· kolon: {k.kolon}</span>
                </h5>
                <span className="text-sm font-bold">{k.toplam === null ? DASH : para(k.toplam)}</span>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Ölçü: {OLCU_ETIKETI[k.olcu] ?? k.olcu}
                {k.tutarKaynagi && ` (${k.tutarKaynagi})`}
                {k.oranUygulandi && ' · Dağıtım oranı uygulandı'}
                {' · '}
                {k.satirSayisi.toLocaleString('tr-TR')} satır
              </p>
              {/*
                TUTAR KOLONU YOKSA SIFIR UYDURULMAZ. Logo'nun analiz
                sablonlarinda tutar ana fis dosyasindadir; burada yalnizca
                satir sayilari anlamlidir.
              */}
              {k.olcu === 'yok' && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                  Bu dosyada tutar kolonu yok; yalnızca satır sayıları gösteriliyor. Tutarlar ana fiş dosyasındadır.
                </p>
              )}
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs text-slate-500 dark:border-slate-700">
                      <th className="p-2">Değer</th>
                      <th className="p-2">Tutar</th>
                      <th className="p-2">Pay</th>
                      <th className="p-2">Satır</th>
                    </tr>
                  </thead>
                  <tbody>
                    {k.dilimler.slice(0, 15).map((d) => (
                      <tr key={d.key || '(atanmamis)'} className="border-b border-slate-100 dark:border-slate-800">
                        <td className="p-2">
                          {d.atanmamis ? (
                            <span className="italic text-amber-700 dark:text-amber-300">Atanmamış</span>
                          ) : (
                            d.key
                          )}
                        </td>
                        <td className="p-2">{d.tutar === null ? DASH : para(d.tutar)}</td>
                        <td className="p-2">
                          {d.pay === null ? DASH : `%${(d.pay * 100).toLocaleString('tr-TR', { maximumFractionDigits: 1 })}`}
                        </td>
                        <td className="p-2">{d.satirSayisi.toLocaleString('tr-TR')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {k.dilimler.length > 15 && (
                <p className="mt-2 text-xs text-slate-500">
                  {k.dilimler.length} dilimden ilk 15'i gösteriliyor.
                </p>
              )}
              {k.dilimler.some((d) => d.atanmamis) && (
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                  “Atanmamış” satırlar bu boyuta bağlanmamıştır; başka bir dilime dağıtılmadan ayrı gösterilir.
                </p>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
