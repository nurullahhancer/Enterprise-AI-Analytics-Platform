import type { CanonicalDocument } from './canonical';

/**
 * IKI KAYIT KUMESINI KARSILASTIRIR VE FARKLARI SEBEBIYLE BIRLIKTE SOYLER.
 *
 * KULLANIM: kendi fatura dokumunu muhasebecinin defter cikstisiyla, ya da
 * Parasut'teki kaydi Logo'daki kayitla karsilastirmak. Iki taraf FARKLI
 * programlardan gelebilir; ortak alanlara indirme isini semantik katman
 * (`mapping.ts` + `profiles.ts`) zaten yapiyor, bu modul onun ciktisini alir.
 *
 * TASARIM KAYNAGI: Anthropic'in acik `financial-services` deposundaki
 * `gl-recon` ve `break-trace` adimlari. Oradaki akis su: ortak anahtara
 * normallestir → tam dis birlestirme ile kovala → olasi sebebi ETIKETLE →
 * rapor + ozet uret. Ayni iskelet burada Turk muhasebesine gore kuruldu:
 * kovalar ve sebepler cevrilmedi, yeniden secildi (KDV farki, mukerrer fatura,
 * kur farki, belge no bicimi).
 *
 * IKI KURAL O DEPODAN AYNEN ALINDI, cunku bu urunun durustluk iddiasiyla
 * birebir ortusuyorlar:
 *
 *   1. Sebep bir HIPOTEZDIR, hukum degildir. `olasiSebep` alani "muhtemelen
 *      sudur" der; kullanici dogrulamadan islem yapilmaz.
 *   2. Bu modul TESHIS koyar, KAYIT ATMAZ. Hicbir yere yazmaz, hicbir tutari
 *      duzeltmez; yalnizca farki ve nedenini raporlar.
 */

export type MutabakatKovasi =
  | 'eslesti'
  | 'tutar_farki'
  | 'kdv_farki'
  | 'tarih_farki'
  | 'sadece_sol'
  | 'sadece_sag'
  | 'mukerrer';

export type OlasiSebep =
  | 'zamanlama'
  | 'kur'
  | 'kdv_orani'
  | 'mukerrer_kayit'
  | 'eksik_kayit'
  | 'yuvarlama'
  | 'belge_no_bicimi'
  | 'veri_kalitesi'
  | null;

/** Farki kimin cozmesi gerekiyor. */
export type Sahip = 'muhasebe' | 'cari' | 'sistem' | 'belirsiz';

/** Ne yapilmali. Sira onemlidir: `duzelt` en acil, `izle` en sakin. */
export type Eylem = 'duzelt' | 'sor' | 'incele' | 'izle';

export interface MutabakatSatiri {
  anahtar: string;
  kova: MutabakatKovasi;
  olasiSebep: OlasiSebep;
  /** Tek cumlelik aciklama: NE farkli, NEDEN farkli olabilir. */
  aciklama: string;
  /**
   * KIM cozmeli ve NE yapmali.
   *
   * `break-trace` becerisindeki `owner` + `action` alanlarinin karsiligi. Fark
   * listesini bir IS KUYRUGUNA cevirir: kullanici "neyi once ele alayim"
   * sorusunu listeye bakarak cevaplayabilir.
   *
   * Sebep gibi bunlar da HIPOTEZDIR. Sistem hicbir kaydi degistirmez.
   */
  sahip: Sahip;
  eylem: Eylem;
  /** Zamanlama farkinin kendiliginden kapanmasi beklenen tarih (varsa). */
  beklenenKapanma: string | null;
  solBelgeNo: string | null;
  sagBelgeNo: string | null;
  cari: string | null;
  solTarih: string | null;
  sagTarih: string | null;
  solBrut: number | null;
  sagBrut: number | null;
  solKdv: number | null;
  sagKdv: number | null;
  /** sag - sol. Isaret yonu onemlidir: pozitif ise sag taraf fazla yazmis. */
  brutFark: number | null;
  /** Bu anahtarda her tarafta kac belge var. Mukerrerde 1'den buyuk olur. */
  solAdet: number;
  sagAdet: number;
}

export interface MutabakatOzeti {
  solKayit: number;
  sagKayit: number;
  eslesen: number;
  farkli: number;
  eslesmeOrani: number;
  kovaSayilari: Record<MutabakatKovasi, number>;
  sebepSayilari: Record<string, number>;
  /** "Kac tanesi duzeltilmeli, kac tanesi sadece izlenecek." */
  eylemSayilari: Record<Eylem, number>;
  sahipSayilari: Record<Sahip, number>;
  /**
   * ESLESEN CIFTLER arasindaki tutar farklarinin mutlak toplami.
   *
   * DIKKAT: bu rakam tek basina "ne kadarlik belirsizlik var" sorusunu
   * CEVAPLAMAZ; yalnizca iki tarafta da bulunan belgelerdeki sapmayi olcer.
   * Bu isim altinda manset yapmak riski oldugundan kucuk gosterir.
   */
  toplamMutlakFark: number;
  /**
   * Yalnizca bir tarafta bulunan belgelerin brut toplami.
   *
   * Olculdu (2026-09-03): 11 belgelik bir testte iki tarafli sapma 2.060,06 TL
   * iken yalnizca bir tarafta duran iki fatura 27.720,00 TL tutuyordu. Manset
   * yalnizca 2.060,06 gosterdigi icin gercek belirsizligin %7'si okunuyordu.
   */
  tekTarafliTutar: number;
  /** Mukerrer kayitlarda FAZLADAN yazilmis kopyalarin brut toplami. */
  mukerrerTutar: number;
  /**
   * "Ne kadarlik bir belirsizlik var" sorusunun asil cevabi:
   * tutar sapmalari + tek tarafli belgeler + fazladan kopyalar.
   */
  toplamBelirsizlik: number;
}

export interface MutabakatSonucu {
  satirlar: MutabakatSatiri[];
  ozet: MutabakatOzeti;
  uyarilar: string[];
}

export interface MutabakatSecenekleri {
  /** Tutar karsilastirmasinda kabul edilen sapma. Varsayilan 1 kurus. */
  tolerans?: number;
  /** Belge no yoksa cari + tarih + tutar ile eslesmeye izin ver. */
  belgeNoYoksaCariIleEsle?: boolean;
  solEtiket?: string;
  sagEtiket?: string;
  /**
   * Hangi dosya BIZIM kaydimiz.
   *
   * "Yalnizca bir tarafta var" farkinda sorumlunun kim oldugu buna baglidir:
   * bizde olup karsida yoksa KARSI TARAFA sorulur; karsida olup bizde yoksa
   * KENDI muhasebemiz kaydetmemistir. Bilinmiyorsa sahip `belirsiz` kalir —
   * tahmin edilmez.
   */
  bizimTaraf?: 'sol' | 'sag';
}

const VARSAYILAN_TOLERANS = 0.01;

/** "F-9001", "f 9001" ve "F9001" pratikte ayni faturadir. */
function gevsekAnahtar(deger: string): string {
  return deger.replace(/[^0-9A-Za-zÇĞİÖŞÜçğıöşü]/g, '').toLocaleUpperCase('tr-TR');
}

function siki(deger: string | null | undefined): string {
  return (deger ?? '').trim().replace(/\s+/g, ' ').toLocaleUpperCase('tr-TR');
}

function sayi(deger: number | null | undefined): number | null {
  return typeof deger === 'number' && Number.isFinite(deger) ? deger : null;
}

function yakin(a: number | null, b: number | null, tolerans: number): boolean {
  if (a === null || b === null) return a === b;
  return Math.abs(a - b) <= tolerans;
}

function anahtarUret(belge: CanonicalDocument, secenekler: MutabakatSecenekleri): string | null {
  const no = siki(belge.documentNo);
  if (no) return no;
  if (!secenekler.belgeNoYoksaCariIleEsle) return null;
  // Belge no yoksa son care: cari + tarih + brut tutar. Zayif bir anahtardir,
  // bu yuzden yalnizca acikca istendiginde kullanilir.
  const cari = siki(belge.counterparty);
  const tarih = belge.documentDate ?? '';
  const brut = sayi(belge.grossAmount);
  if (!cari || !tarih || brut === null) return null;
  return `${cari}|${tarih}|${brut.toFixed(2)}`;
}

function grupla(
  belgeler: CanonicalDocument[],
  secenekler: MutabakatSecenekleri
): { haritaSiki: Map<string, CanonicalDocument[]>; anahtarsiz: number } {
  const haritaSiki = new Map<string, CanonicalDocument[]>();
  let anahtarsiz = 0;
  for (const belge of belgeler) {
    const anahtar = anahtarUret(belge, secenekler);
    if (!anahtar) { anahtarsiz += 1; continue; }
    const mevcut = haritaSiki.get(anahtar);
    if (mevcut) mevcut.push(belge); else haritaSiki.set(anahtar, [belge]);
  }
  return { haritaSiki, anahtarsiz };
}

/**
 * Kovayi ve olasi sebebi belirler.
 *
 * SIRA ONEMLIDIR: once tutarlarin esit olup olmadigina, sonra KDV'ye, en son
 * tarihe bakilir. Cunku tutar tutuyorsa ama tarih farkliysa bu bir ZAMANLAMA
 * farkidir ve kendiliginden kapanir; tutar tutmuyorsa tarihin ayni olmasi
 * kimseyi rahatlatmaz.
 */
function karsilastir(
  sol: CanonicalDocument,
  sag: CanonicalDocument,
  tolerans: number
): { kova: MutabakatKovasi; sebep: OlasiSebep; aciklama: string } {
  const solBrut = sayi(sol.grossAmount);
  const sagBrut = sayi(sag.grossAmount);
  const solNet = sayi(sol.netAmount);
  const sagNet = sayi(sag.netAmount);
  const solKdv = sayi(sol.taxAmount);
  const sagKdv = sayi(sag.taxAmount);
  const tarihAyni = (sol.documentDate ?? null) === (sag.documentDate ?? null);
  const paraAyni = siki(sol.currency) === siki(sag.currency);

  const brutTutuyor = yakin(solBrut, sagBrut, tolerans);

  if (!brutTutuyor) {
    const fark = solBrut !== null && sagBrut !== null ? sagBrut - solBrut : null;

    // Matrah ayni ama KDV farkli -> oran hatasi. Turk muhasebesinde en sik
    // gorulen ve en pahaliya patlayan fark budur.
    if (yakin(solNet, sagNet, tolerans) && !yakin(solKdv, sagKdv, tolerans)) {
      return {
        kova: 'kdv_farki',
        sebep: 'kdv_orani',
        aciklama: `Matrah iki tarafta ayni ama KDV farkli (${solKdv} / ${sagKdv}) — muhtemelen farkli KDV orani uygulanmis.`
      };
    }

    // Yerel tutar ayni, brut farkli ve para birimleri ayni degilse: kur.
    if (!paraAyni || (sol.exchangeRate ?? null) !== (sag.exchangeRate ?? null)) {
      return {
        kova: 'tutar_farki',
        sebep: 'kur',
        aciklama: `Tutarlar farkli (${fark !== null ? fark.toFixed(2) : '?'}) ve para birimi/kur iki tarafta ayni degil — muhtemelen kur farki.`
      };
    }

    if (fark !== null && Math.abs(fark) <= tolerans * 10) {
      return {
        kova: 'tutar_farki',
        sebep: 'yuvarlama',
        aciklama: `Tutar farki cok kucuk (${fark.toFixed(2)}) — muhtemelen yuvarlama.`
      };
    }

    return {
      kova: 'tutar_farki',
      sebep: 'veri_kalitesi',
      aciklama: `Brut tutarlar tutmuyor: ${solBrut} / ${sagBrut}${fark !== null ? ` (fark ${fark.toFixed(2)})` : ''}.`
    };
  }

  if (!yakin(solKdv, sagKdv, tolerans)) {
    return {
      kova: 'kdv_farki',
      sebep: 'kdv_orani',
      aciklama: `Brut toplam tutuyor ama KDV dagilimi farkli (${solKdv} / ${sagKdv}) — matrah/KDV ayrimi farkli yapilmis.`
    };
  }

  if (!tarihAyni) {
    return {
      kova: 'tarih_farki',
      sebep: 'zamanlama',
      aciklama: `Tutarlar ayni, tarihler farkli (${sol.documentDate} / ${sag.documentDate}) — zamanlama farki, donem kapanisinda kapanir.`
    };
  }

  return { kova: 'eslesti', sebep: null, aciklama: 'Tutar, KDV ve tarih uyusuyor.' };
}

function bosKovaSayaci(): Record<MutabakatKovasi, number> {
  return {
    eslesti: 0, tutar_farki: 0, kdv_farki: 0, tarih_farki: 0,
    sadece_sol: 0, sadece_sag: 0, mukerrer: 0
  };
}

/**
 * Sebebi SORUMLULUGA cevirir: kim, ne yapmali, ne zaman kapanir.
 *
 * `break-trace` becerisindeki `owner` / `action` / `expected_clear_date`
 * alanlarinin karsiligi. Amaci fark listesini bir IS KUYRUGUNA cevirmek:
 * "sekiz fark var" bilgisi tek basina eyleme donusmez, "uc tanesi duzeltilmeli,
 * dordu kendiliginden kapanacak, biri karsi tarafa sorulmali" donusur.
 *
 * SAHIP TAHMIN EDILMEZ. "Yalnizca bir tarafta var" farkinda sorumlunun kim
 * oldugu, hangi dosyanin BIZIM oldugunu bilmeye baglidir. Bilinmiyorsa
 * `belirsiz` kalir ve eylem "incele" olur — uydurmak, kullaniciyi yanlis
 * kapiya gondermekten daha kotudur.
 */
export function sorumluluk(
  kova: MutabakatKovasi,
  sebep: OlasiSebep,
  bizimTaraf?: 'sol' | 'sag'
): { sahip: Sahip; eylem: Eylem } {
  switch (sebep) {
    // Kendiliginden kapanir; yapilacak tek sey takip etmek.
    case 'zamanlama':
      return { sahip: 'muhasebe', eylem: 'izle' };

    // KDV orani bir VERGI hatasidir; beyana girmeden duzeltilmelidir.
    case 'kdv_orani':
      return { sahip: 'muhasebe', eylem: 'duzelt' };

    // Ayni belge iki kez: kayit temizligi, kendi tarafimizda.
    case 'mukerrer_kayit':
      return { sahip: 'muhasebe', eylem: 'duzelt' };

    case 'eksik_kayit': {
      if (!bizimTaraf) return { sahip: 'belirsiz', eylem: 'incele' };
      const bizdeVar = (kova === 'sadece_sol' && bizimTaraf === 'sol')
        || (kova === 'sadece_sag' && bizimTaraf === 'sag');
      // Bizde var karsida yok -> karsi tarafa sorulur.
      // Karsida var bizde yok -> kendi muhasebemiz kaydetmemis.
      return bizdeVar ? { sahip: 'cari', eylem: 'sor' } : { sahip: 'muhasebe', eylem: 'duzelt' };
    }

    // Hangi kur kaynaginin dogru oldugu veriden anlasilmaz; bakilmasi gerekir.
    case 'kur':
      return { sahip: 'muhasebe', eylem: 'incele' };

    // Onemsiz buyuklukte; kovalamaya degmez.
    case 'yuvarlama':
      return { sahip: 'sistem', eylem: 'izle' };

    // Finansal etkisi yok, yalnizca yazim farki.
    case 'belge_no_bicimi':
      return { sahip: 'sistem', eylem: 'izle' };

    case 'veri_kalitesi':
      return { sahip: 'belirsiz', eylem: 'incele' };

    default:
      return { sahip: 'belirsiz', eylem: 'izle' };
  }
}

/**
 * Zamanlama farkinin kapanmasi beklenen tarih: iki tarihin GEC olani.
 * O gun geldiginde iki taraf da ayni donemi gormus olur.
 */
function beklenenKapanmaTarihi(
  sebep: OlasiSebep,
  solTarih: string | null,
  sagTarih: string | null
): string | null {
  if (sebep !== 'zamanlama') return null;
  const tarihler = [solTarih, sagTarih].filter((t): t is string => Boolean(t));
  return tarihler.length === 2 ? tarihler.sort()[1] : null;
}

function satirYap(
  anahtar: string,
  sol: CanonicalDocument | null,
  sag: CanonicalDocument | null,
  kova: MutabakatKovasi,
  sebep: OlasiSebep,
  aciklama: string,
  bizimTaraf?: 'sol' | 'sag',
  solAdet?: number,
  sagAdet?: number
): MutabakatSatiri {
  const solBrut = sol ? sayi(sol.grossAmount) : null;
  const sagBrut = sag ? sayi(sag.grossAmount) : null;
  const { sahip, eylem } = sorumluluk(kova, sebep, bizimTaraf);
  return {
    anahtar,
    kova,
    olasiSebep: sebep,
    aciklama,
    sahip,
    eylem,
    beklenenKapanma: beklenenKapanmaTarihi(sebep, sol?.documentDate ?? null, sag?.documentDate ?? null),
    solBelgeNo: sol?.documentNo ?? null,
    sagBelgeNo: sag?.documentNo ?? null,
    cari: sol?.counterparty ?? sag?.counterparty ?? null,
    solTarih: sol?.documentDate ?? null,
    sagTarih: sag?.documentDate ?? null,
    solBrut,
    sagBrut,
    solKdv: sol ? sayi(sol.taxAmount) : null,
    sagKdv: sag ? sayi(sag.taxAmount) : null,
    brutFark: solBrut !== null && sagBrut !== null ? sagBrut - solBrut : null,
    solAdet: solAdet ?? (sol ? 1 : 0),
    sagAdet: sagAdet ?? (sag ? 1 : 0)
  };
}

export function mutabakatYap(
  solBelgeler: CanonicalDocument[],
  sagBelgeler: CanonicalDocument[],
  secenekler: MutabakatSecenekleri = {}
): MutabakatSonucu {
  const tolerans = secenekler.tolerans ?? VARSAYILAN_TOLERANS;
  const solEtiket = secenekler.solEtiket ?? 'sol';
  const sagEtiket = secenekler.sagEtiket ?? 'sag';
  const uyarilar: string[] = [];

  const sol = grupla(solBelgeler, secenekler);
  const sag = grupla(sagBelgeler, secenekler);
  if (sol.anahtarsiz > 0) {
    uyarilar.push(`${solEtiket}: ${sol.anahtarsiz} kayit belge numarasi tasimadigi icin eslestirmeye alinamadi.`);
  }
  if (sag.anahtarsiz > 0) {
    uyarilar.push(`${sagEtiket}: ${sag.anahtarsiz} kayit belge numarasi tasimadigi icin eslestirmeye alinamadi.`);
  }

  const satirlar: MutabakatSatiri[] = [];
  const islenenSag = new Set<string>();

  // 1. GECIS: siki anahtarla tam eslesme
  for (const [anahtar, solGrup] of sol.haritaSiki) {
    const sagGrup = sag.haritaSiki.get(anahtar);
    if (!sagGrup) continue;
    islenenSag.add(anahtar);

    if (solGrup.length > 1 || sagGrup.length > 1) {
      satirlar.push(satirYap(
        anahtar, solGrup[0], sagGrup[0], 'mukerrer', 'mukerrer_kayit',
        `Ayni belge numarasi ${solEtiket} tarafinda ${solGrup.length}, ${sagEtiket} tarafinda ${sagGrup.length} kez geciyor — mukerrer kayit olabilir.`,
        secenekler.bizimTaraf,
        solGrup.length,
        sagGrup.length
      ));
      continue;
    }
    const { kova, sebep, aciklama } = karsilastir(solGrup[0], sagGrup[0], tolerans);
    satirlar.push(satirYap(anahtar, solGrup[0], sagGrup[0], kova, sebep, aciklama, secenekler.bizimTaraf));
  }

  // 2. GECIS: kalanlari GEVSEK anahtarla dene ("F-9001" vs "F9001")
  const kalanSol = [...sol.haritaSiki.entries()].filter(([k]) => !sag.haritaSiki.has(k));
  const kalanSag = [...sag.haritaSiki.entries()].filter(([k]) => !islenenSag.has(k) && !sol.haritaSiki.has(k));
  const gevsekSag = new Map<string, [string, CanonicalDocument[]]>();
  for (const girdi of kalanSag) gevsekSag.set(gevsekAnahtar(girdi[0]), girdi);

  const gevsekEslesenSag = new Set<string>();
  for (const [anahtar, solGrup] of kalanSol) {
    const bulunan = gevsekSag.get(gevsekAnahtar(anahtar));
    if (!bulunan) {
      satirlar.push(satirYap(
        anahtar, solGrup[0], null, 'sadece_sol', 'eksik_kayit',
        `Bu belge yalnizca ${solEtiket} tarafinda var; ${sagEtiket} tarafinda karsiligi bulunamadi.`,
        secenekler.bizimTaraf
      ));
      continue;
    }
    gevsekEslesenSag.add(bulunan[0]);
    const { kova, sebep, aciklama } = karsilastir(solGrup[0], bulunan[1][0], tolerans);
    satirlar.push(satirYap(
      anahtar, solGrup[0], bulunan[1][0],
      kova === 'eslesti' ? 'eslesti' : kova,
      kova === 'eslesti' ? 'belge_no_bicimi' : sebep,
      kova === 'eslesti'
        ? `Belge numaralari farkli yazilmis ("${solGrup[0].documentNo}" / "${bulunan[1][0].documentNo}") ama icerik ayni — bicim farki.`
        : aciklama,
      secenekler.bizimTaraf
    ));
  }

  for (const [anahtar, sagGrup] of kalanSag) {
    if (gevsekEslesenSag.has(anahtar)) continue;
    satirlar.push(satirYap(
      anahtar, null, sagGrup[0], 'sadece_sag', 'eksik_kayit',
      `Bu belge yalnizca ${sagEtiket} tarafinda var; ${solEtiket} tarafinda karsiligi bulunamadi.`,
      secenekler.bizimTaraf
    ));
  }

  /*
   * SIRALAMA: once ACILIYET, sonra buyukluk.
   *
   * Yalniz tutara gore siralamak, kendiliginden kapanacak buyuk bir zamanlama
   * farkini duzeltilmesi gereken kucuk bir KDV hatasinin ustune koyar. Kullanici
   * listeye "once neyi ele alayim" diye bakar; sira o soruyu cevaplamali.
   */
  const eylemOnceligi: Record<Eylem, number> = { duzelt: 0, sor: 1, incele: 2, izle: 3 };
  satirlar.sort((a, b) => {
    const fark = eylemOnceligi[a.eylem] - eylemOnceligi[b.eylem];
    if (fark !== 0) return fark;
    return Math.abs(b.brutFark ?? 0) - Math.abs(a.brutFark ?? 0);
  });

  const kovaSayilari = bosKovaSayaci();
  const sebepSayilari: Record<string, number> = {};
  const eylemSayilari: Record<Eylem, number> = { duzelt: 0, sor: 0, incele: 0, izle: 0 };
  const sahipSayilari: Record<Sahip, number> = { muhasebe: 0, cari: 0, sistem: 0, belirsiz: 0 };
  let toplamMutlakFark = 0;
  let tekTarafliTutar = 0;
  let mukerrerTutar = 0;
  for (const satir of satirlar) {
    kovaSayilari[satir.kova] += 1;
    if (satir.olasiSebep) sebepSayilari[satir.olasiSebep] = (sebepSayilari[satir.olasiSebep] ?? 0) + 1;
    // Eslesen satirlar is kuyruguna girmez; yalnizca farklar sayilir.
    if (satir.kova !== 'eslesti') {
      eylemSayilari[satir.eylem] += 1;
      sahipSayilari[satir.sahip] += 1;
    }
    toplamMutlakFark += Math.abs(satir.brutFark ?? 0);

    /*
     * TEK TARAFLI VE MUKERRER BELGELER DE BELIRSIZLIKTIR.
     *
     * `brutFark` iki tarafta da belge varsa hesaplanir; yalnizca bir tarafta
     * duran belgede null kalir ve mutlak toplama 0 katar. Mukerrerde de iki
     * kopya esit oldugu icin fark 0 cikar. Yani en pahali iki bulgu tipi
     * mansete hic yansimiyordu.
     */
    if (satir.kova === 'sadece_sol') {
      tekTarafliTutar += Math.abs(satir.solBrut ?? 0);
    } else if (satir.kova === 'sadece_sag') {
      tekTarafliTutar += Math.abs(satir.sagBrut ?? 0);
    } else if (satir.kova === 'mukerrer') {
      // Yalnizca FAZLADAN yazilan kopyalar riskdir; ilk kayit mesru.
      mukerrerTutar += Math.max(satir.solAdet - 1, 0) * Math.abs(satir.solBrut ?? 0)
        + Math.max(satir.sagAdet - 1, 0) * Math.abs(satir.sagBrut ?? 0);
    }
  }
  const yuvarla = (deger: number) => Math.round(deger * 100) / 100;
  const eslesen = kovaSayilari.eslesti;
  const farkli = satirlar.length - eslesen;

  return {
    satirlar,
    ozet: {
      solKayit: solBelgeler.length,
      sagKayit: sagBelgeler.length,
      eslesen,
      farkli,
      eslesmeOrani: satirlar.length > 0 ? Math.round((eslesen / satirlar.length) * 1000) / 10 : 0,
      kovaSayilari,
      sebepSayilari,
      eylemSayilari,
      sahipSayilari,
      toplamMutlakFark: yuvarla(toplamMutlakFark),
      tekTarafliTutar: yuvarla(tekTarafliTutar),
      mukerrerTutar: yuvarla(mukerrerTutar),
      toplamBelirsizlik: yuvarla(toplamMutlakFark + tekTarafliTutar + mukerrerTutar)
    },
    uyarilar
  };
}
