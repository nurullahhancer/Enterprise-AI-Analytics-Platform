/**
 * SENTETIK SIGORTA PORTFOYU URETECI.
 *
 * ── BU VERI GERCEK DEGILDIR ─────────────────────────────────────────────────
 *
 * Uretilen her satir SENTETIKTIR. Hicbir gercek kisi, arac ya da dosya
 * temsil etmez; kimlik numaralari algoritmik olarak gecerli fakat rastgeledir.
 *
 * Amac, sistemin UCTAN UCA calistigini gorunur kilmaktir: gercek musteri
 * verisi gelmeden once boru hattinin (besleme → Gold → kural motoru → karar →
 * kuyruk) gercek sayilarla calistigi gosterilebilmelidir.
 *
 * ── DAGILIMLAR NEREDEN GELIYOR ──────────────────────────────────────────────
 *
 * Brans karmasi, prim araliklari, hasar frekanslari ve hasar/prim oranlari
 * Turkiye piyasasinin BILINEN buyuklukleridir; bir sirketin gercek rakamlari
 * DEGILDIR. Amaclari gercegi taklit etmek degil, motorun anlamli girdilerle
 * calistigini gostermektir.
 *
 * Somut: trafik bransinda hasar/prim orani kaskodan yuksek kurulur, cunku
 * piyasada oyledir ve kirilim ekraninin bunu gostermesi beklenir. Rakamin
 * kendisi bir iddia degildir.
 *
 * ── FRAUD KALIPLARI BILEREK EKILIR ──────────────────────────────────────────
 *
 * Dosyalarin kucuk bir kismina kural motorunun yakalamasi GEREKEN kaliplar
 * yerlestirilir (erken hasar, tahsil edilmemis prim, zeyilden hemen sonra
 * hasar...). Boylece motorun calistigi gosterilebilir.
 *
 * DIKKAT: bu, motorun gercek fraud'u yakaladigini KANITLAMAZ. Yalnizca
 * aradigi kalibi arayabildigini gosterir. Gercek isabet, ancak sirketin
 * kendi etiketli gecmis dosyalariyla olculur.
 *
 * ── DETERMINISTIK ───────────────────────────────────────────────────────────
 *
 * Ureteci ayni tohumla iki kez calistirmak AYNI portfoyu verir. Bir demoyu
 * iki kez gosterip farkli sayilar cikmasi guveni yok eder.
 */

/** Deterministik sayi ureteci (mulberry32). */
function tohumlaUretec(tohum: number): () => number {
  let durum = tohum >>> 0;
  return () => {
    durum = (durum + 0x6d2b79f5) >>> 0;
    let t = Math.imul(durum ^ (durum >>> 15), 1 | durum);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SyntheticBranch {
  code: string;
  label: string;
  /** Portfoydeki pay. */
  share: number;
  /** Yillik prim araligi (TL). */
  premiumRange: [number, number];
  /** Yillik hasar frekansi (police basina beklenen dosya). */
  claimFrequency: number;
  /** Beklenen hasar/prim orani. */
  targetLossRatio: number;
}

/**
 * Brans profilleri.
 *
 * Trafik: yuksek frekans, yuksek oran, dusuk prim (zorunlu ve tarifeli).
 * Kasko : orta frekans, orta oran, yuksek prim.
 * Saglik: cok yuksek frekans, orta oran.
 * Yangin/DASK: cok dusuk frekans, dusuk prim.
 */
export const SYNTHETIC_BRANCHES: readonly SyntheticBranch[] = Object.freeze([
  {
    code: 'MOTOR_TPL',
    label: 'Trafik',
    share: 0.3,
    premiumRange: [4_000, 14_000],
    claimFrequency: 0.11,
    targetLossRatio: 0.95
  },
  {
    code: 'MOTOR_OWN_DAMAGE',
    label: 'Kasko',
    share: 0.22,
    premiumRange: [14_000, 45_000],
    claimFrequency: 0.17,
    targetLossRatio: 0.65
  },
  {
    code: 'HEALTH_PRIVATE',
    label: 'Tamamlayıcı Sağlık',
    share: 0.18,
    premiumRange: [6_000, 22_000],
    claimFrequency: 0.55,
    targetLossRatio: 0.78
  },
  {
    code: 'PROPERTY_FIRE',
    label: 'Yangın',
    share: 0.12,
    premiumRange: [2_500, 30_000],
    claimFrequency: 0.04,
    targetLossRatio: 0.45
  },
  {
    code: 'PROPERTY_EARTHQUAKE_DASK',
    label: 'DASK',
    share: 0.1,
    premiumRange: [900, 3_500],
    claimFrequency: 0.01,
    targetLossRatio: 0.3
  },
  {
    code: 'PERSONAL_ACCIDENT',
    label: 'Ferdi Kaza',
    share: 0.08,
    premiumRange: [700, 4_500],
    claimFrequency: 0.03,
    targetLossRatio: 0.35
  }
]);

/**
 * REASURANS TRETELERI — brans bazinda saklama payi.
 *
 * Sektor pratigi: motor bransinda saklama yuksektir (hasarlar kucuk ve
 * ongorulebilir), yangin/deprem gibi katastrofik branslarda dusuktur (tek bir
 * olay sirketi batirabilir). DASK'ta risk zaten havuza devredilir.
 *
 * Bu oranlar ILLUSTRATIFTIR; bir sirketin gercek treteleri degildir.
 */
export const RETENTION_BY_BRANCH: Readonly<Record<string, number>> = Object.freeze({
  MOTOR_TPL: 0.85,
  MOTOR_OWN_DAMAGE: 0.8,
  HEALTH_PRIVATE: 0.75,
  PROPERTY_FIRE: 0.4,
  PROPERTY_EARTHQUAKE_DASK: 0.15,
  PERSONAL_ACCIDENT: 0.6
});

/** Yerlestirilecek fraud kaliplari; kural kimlikleriyle eslesir. */
export type PlantedPattern =
  | 'early_claim'
  | 'unpaid_premium'
  | 'endorsement_then_claim'
  | 'late_notification'
  | 'near_limit'
  | 'high_frequency';

export interface SyntheticPolicy {
  policyNumber: string;
  branchCode: string;
  branchLabel: string;
  channel: string;
  city: string;
  /** TL. */
  grossPremium: number;
  collectedPremium: number;
  sumInsured: number;
  deductible: number;
  startDate: string;
  endDate: string;
  endorsementDate: string | null;
  insuredIdentity: string;
  plate: string | null;
}

/** Muallak karsiliginin bir andaki degeri. */
export interface ReserveSnapshot {
  /** Karsiligin konuldugu/revize edildigi tarih. */
  date: string;
  /** TL. */
  amount: number;
}

/** Hasar odemesi (rucu/sovtaj NEGATIF). */
export interface ClaimPaymentRecord {
  date: string;
  /** TL. Rucu/sovtaj negatif. */
  amount: number;
  type: 'indemnity' | 'subrogation' | 'salvage';
}

export interface SyntheticClaim {
  claimNumber: string;
  policyNumber: string;
  branchCode: string;
  eventDate: string;
  notificationDate: string;
  closeDate: string | null;
  status: string;
  /** TL. Toplam odenen (rucu/sovtaj DUSULMUS). */
  paidAmount: number;
  /** TL. Son muallak degeri. */
  outstandingReserve: number;
  /**
   * MUALLAK GELISIMI — ilk karsilik ve sonraki revizyonlar.
   *
   * Gercek dosyalarda karsilik dosya kapanana kadar birkac kez revize edilir.
   * Bu gelisim olmadan hasar gelisim ucgeni tek kolonda kalir ve aktueryal
   * degeri olmaz.
   */
  reserveHistory: ReserveSnapshot[];
  /** Odeme hareketleri; rucu/sovtaj dahil. */
  payments: ClaimPaymentRecord[];
  /** Bu dosyaya BILEREK yerlestirilen kalip; yoksa `null`. */
  plantedPattern: PlantedPattern | null;
}

/** Police bazinda reasurans devri. */
export interface SyntheticCession {
  policyNumber: string;
  branchCode: string;
  treatyCode: string;
  /** TL. */
  cededPremium: number;
  cededClaim: number;
  retentionRatio: number;
}

export interface SyntheticPortfolio {
  policies: SyntheticPolicy[];
  claims: SyntheticClaim[];
  cessions: SyntheticCession[];
  /** Uretim parametreleri; raporda gosterilir. */
  meta: {
    seed: number;
    policyCount: number;
    claimCount: number;
    plantedCount: number;
    /** Uretilen ilk yil. */
    year: number;
    /** Kac yillik portfoy uretildi. */
    years: number;
    cessionCount: number;
  };
}

const KANALLAR = ['Acente', 'Banka', 'Broker', 'Direkt', 'Dijital'];
const SEHIRLER = [
  'İstanbul', 'Ankara', 'İzmir', 'Bursa', 'Antalya',
  'Adana', 'Konya', 'Gaziantep', 'Kayseri', 'Samsun'
];
const PLAKA_KODU = ['34', '06', '35', '16', '07', '01', '42', '27', '38', '55'];
const HARFLER = 'ABCDEFGHJKLMNPRSTUVYZ';

/** Algoritmik olarak GECERLI ama tamamen rastgele TCKN. */
function sentetikTckn(rastgele: () => number): string {
  const ilkDokuz: number[] = [Math.floor(rastgele() * 9) + 1];
  for (let i = 1; i < 9; i += 1) ilkDokuz.push(Math.floor(rastgele() * 10));
  const tek = ilkDokuz[0] + ilkDokuz[2] + ilkDokuz[4] + ilkDokuz[6] + ilkDokuz[8];
  const cift = ilkDokuz[1] + ilkDokuz[3] + ilkDokuz[5] + ilkDokuz[7];
  const onuncu = (tek * 7 - cift) % 10;
  const toplam = ilkDokuz.reduce((a, b) => a + b, 0) + onuncu;
  return [...ilkDokuz, onuncu, toplam % 10].join('');
}

function gunEkle(tarih: string, gun: number): string {
  const zaman = Date.parse(tarih) + gun * 86_400_000;
  return new Date(zaman).toISOString().slice(0, 10);
}

function araliktaTamsayi(rastgele: () => number, min: number, max: number): number {
  return Math.floor(min + rastgele() * (max - min));
}

function secim<T>(rastgele: () => number, liste: readonly T[]): T {
  return liste[Math.floor(rastgele() * liste.length)];
}

/** Metinden rastgele karakter; `secim` dizi bekler, string kabul etmez. */
function harf(rastgele: () => number, metin: string): string {
  return metin[Math.floor(rastgele() * metin.length)];
}

/**
 * Sentetik portfoy uretir.
 *
 * `plantedRate` fraud kalibi yerlestirilecek dosya orani. Gercek fraud orani
 * piyasada %1-2 mertebesindedir; varsayilan bilerek biraz yuksek tutuldu ki
 * demo'da kuyrukta gorulecek kadar dosya olsun. Bu, gercek oran IDDIASI
 * DEGILDIR.
 */
/**
 * Sentetik portfoy uretir — COK YILLI.
 *
 * `years` birden buyukse ardisik yillar uretilir. Bu, gelisim ucgeninin
 * ANLAMLI olmasi icin sarttir: tek yillik portfoyde ucgen tek satir olur ve
 * gelisim faktoru hesaplanamaz.
 *
 * Eski kaza yillari DAHA GELISMIS olur: odemelerin cogu yapilmis, muallak
 * erimistir. Yeni yillar ise buyuk olcude muallakta durur. Gercek bir
 * portfoyun ucgeni boyle gorunur.
 */
export function generateSyntheticPortfolio(options: {
  seed?: number;
  policyCount?: number;
  /** Ilk (en eski) kaza yili. */
  year?: number;
  /** Kac yil uretilecek. */
  years?: number;
  plantedRate?: number;
} = {}): SyntheticPortfolio {
  const seed = options.seed ?? 20260904;
  const policyCount = options.policyCount ?? 400;
  const ilkYil = options.year ?? 2023;
  const yilSayisi = Math.max(1, options.years ?? 3);
  /**
   * Ekilen kalip orani — GERCEKCI tutulur.
   *
   * Onceki surumde %25'ti ve portfoyu BOZUYORDU: `near_limit` kalibi hasari
   * teminat bedelinin %95-99'una cekiyor, mulk bransinda bedel milyonlarca TL
   * oldugu icin bu dosyalar tum portfoyu domine ediyor ve hasar/prim orani
   * %200'un uzerine cikiyordu.
   *
   * Piyasada suphelenilen dosya orani %1-2 mertebesindedir. %3 secildi:
   * gercege yakin, ama demoda motorun calistigini gosterecek kadar dosya
   * uretir.
   */
  const plantedRate = options.plantedRate ?? 0.03;
  const rastgele = tohumlaUretec(seed);

  /** Degerleme ani: son yilin sonu. Gelisim buna gore kesilir. */
  const degerlemeYili = ilkYil + yilSayisi - 1;
  const degerlemeAni = Date.parse(`${degerlemeYili}-12-31`);

  const policies: SyntheticPolicy[] = [];
  const claims: SyntheticClaim[] = [];
  const cessions: SyntheticCession[] = [];
  let plantedCount = 0;

  const kumulatif: { branch: SyntheticBranch; ceil: number }[] = [];
  let toplamPay = 0;
  for (const brans of SYNTHETIC_BRANCHES) {
    toplamPay += brans.share;
    kumulatif.push({ branch: brans, ceil: toplamPay });
  }

  let policeSayaci = 0;
  let hasarSayaci = 0;
  const yilBasinaPolice = Math.max(1, Math.floor(policyCount / yilSayisi));

  for (let yilIndeks = 0; yilIndeks < yilSayisi; yilIndeks += 1) {
    const year = ilkYil + yilIndeks;

    for (let i = 0; i < yilBasinaPolice; i += 1) {
      const secilen = rastgele() * toplamPay;
      const brans = (kumulatif.find((k) => secilen <= k.ceil) ?? kumulatif[kumulatif.length - 1]).branch;

      const baslangicGunu = araliktaTamsayi(rastgele, 0, 364);
      const startDate = gunEkle(`${year}-01-01`, baslangicGunu);
      const endDate = gunEkle(startDate, 364);

      const grossPremium = araliktaTamsayi(rastgele, brans.premiumRange[0], brans.premiumRange[1]);
      const motorMu = brans.code.startsWith('MOTOR');
      const sumInsured = motorMu
        ? araliktaTamsayi(rastgele, 400_000, 2_500_000)
        : araliktaTamsayi(rastgele, 200_000, 8_000_000);

      const tahsilatSansi = rastgele();
      const collectedPremium =
        tahsilatSansi < 0.85 ? grossPremium : tahsilatSansi < 0.97 ? Math.floor(grossPremium * 0.5) : 0;

      const yilSonuGunu = Math.max(
        0,
        Math.min(364, Math.round((Date.parse(`${year}-12-31`) - Date.parse(startDate)) / 86_400_000))
      );
      const zeyilVar = rastgele() < 0.18 && yilSonuGunu > 40;
      const endorsementDate = zeyilVar
        ? gunEkle(startDate, araliktaTamsayi(rastgele, 20, Math.max(25, yilSonuGunu - 15)))
        : null;

      policeSayaci += 1;
      const policyNumber = `POL-${year}-${String(policeSayaci).padStart(5, '0')}`;
      const police: SyntheticPolicy = {
        policyNumber,
        branchCode: brans.code,
        branchLabel: brans.label,
        channel: secim(rastgele, KANALLAR),
        city: secim(rastgele, SEHIRLER),
        grossPremium,
        collectedPremium,
        sumInsured,
        deductible: motorMu ? araliktaTamsayi(rastgele, 2_000, 12_000) : 0,
        startDate,
        endDate,
        endorsementDate,
        insuredIdentity: sentetikTckn(rastgele),
        plate: motorMu
          ? `${secim(rastgele, PLAKA_KODU)} ${harf(rastgele, HARFLER)}${harf(rastgele, HARFLER)} ${araliktaTamsayi(rastgele, 100, 999)}`
          : null
      };
      policies.push(police);

      // ── Hasar dosyalari ─────────────────────────────────────────────────
      if (yilSonuGunu <= 0) continue;
      const maruziyet = yilSonuGunu / 365;

      let dosyaSayisi = 0;
      let kalanFrekans = brans.claimFrequency * maruziyet;
      while (kalanFrekans > 0) {
        if (rastgele() < Math.min(kalanFrekans, 1)) dosyaSayisi += 1;
        kalanFrekans -= 1;
      }

      for (let d = 0; d < dosyaSayisi; d += 1) {
        hasarSayaci += 1;
        const claimNumber = `HAS-${year}-${String(hasarSayaci).padStart(6, '0')}`;

        const kalipVar = rastgele() < plantedRate;
        let plantedPattern: PlantedPattern | null = null;

        let rizikoGunu = araliktaTamsayi(rastgele, 1, Math.max(2, yilSonuGunu));
        let ihbarGecikmesi = araliktaTamsayi(rastgele, 0, 7);

        const ortalamaSiddet = (grossPremium * brans.targetLossRatio) / brans.claimFrequency;
        const carpan = Math.exp((rastgele() - 0.5) * 1.6) / 1.09;
        /** NIHAI hasar tutari; gelisim bu degere dogru yakinsar. */
        let nihaiTutar = Math.max(500, Math.floor(ortalamaSiddet * carpan));

        if (kalipVar) {
          plantedCount += 1;
          const kaliplar: PlantedPattern[] = [
            'early_claim',
            'unpaid_premium',
            'late_notification',
            'near_limit'
          ];
          if (endorsementDate) kaliplar.push('endorsement_then_claim');
          plantedPattern = secim(rastgele, kaliplar);

          if (plantedPattern === 'early_claim') {
            rizikoGunu = araliktaTamsayi(rastgele, 1, Math.min(14, Math.max(2, yilSonuGunu)));
          } else if (plantedPattern === 'late_notification') {
            ihbarGecikmesi = araliktaTamsayi(rastgele, 35, 120);
          } else if (plantedPattern === 'near_limit') {
            nihaiTutar = Math.floor(sumInsured * (0.95 + rastgele() * 0.04));
          } else if (plantedPattern === 'endorsement_then_claim' && endorsementDate) {
            const zeyilGunu = Math.round(
              (Date.parse(endorsementDate) - Date.parse(startDate)) / 86_400_000
            );
            rizikoGunu = zeyilGunu + araliktaTamsayi(rastgele, 1, 9);
          } else if (plantedPattern === 'unpaid_premium') {
            police.collectedPremium = 0;
          }
        }

        const eventDate = gunEkle(startDate, Math.min(rizikoGunu, yilSonuGunu));
        const notificationDate = gunEkle(eventDate, ihbarGecikmesi);
        const ihbarAni = Date.parse(notificationDate);

        /**
         * MUALLAK GELISIMI.
         *
         * Ilk karsilik nihai tutari TAM BILMEZ; eksper raporu gelene kadar
         * tahmindir. Gercek dosyalarda bu tahmin genellikle YETERSIZDIR
         * (eksik rezerv) ve zamanla yukari revize edilir.
         *
         * `ilkYeterlilik < 1` → eksik rezerv, `> 1` → fazla rezerv.
         * Muallak yeterliligi KPI'i tam bu farki olcer.
         */
        const ilkYeterlilik = 0.55 + rastgele() * 0.7;
        const reserveHistory: ReserveSnapshot[] = [
          { date: notificationDate, amount: Math.max(0, Math.floor(nihaiTutar * ilkYeterlilik)) }
        ];
        const payments: ClaimPaymentRecord[] = [];

        // Dosyanin kapanmasi ne kadar surer (gun).
        const kapanmaSuresi = araliktaTamsayi(rastgele, 30, 900);
        const kapanmaAni = ihbarAni + kapanmaSuresi * 86_400_000;
        const kapandiMi = kapanmaAni <= degerlemeAni;

        // Ara revizyon: dosya uzunsa karsilik yeniden degerlenir.
        const revizyonSayisi = Math.min(3, Math.floor(kapanmaSuresi / 180));
        for (let r = 1; r <= revizyonSayisi; r += 1) {
          const revizyonAni = ihbarAni + Math.floor((kapanmaSuresi * r) / (revizyonSayisi + 1)) * 86_400_000;
          if (revizyonAni > degerlemeAni) break;
          // Tahmin nihai degere yakinsar.
          const yakinsama = r / (revizyonSayisi + 1);
          const tahmin = nihaiTutar * (ilkYeterlilik + (1 - ilkYeterlilik) * yakinsama);
          reserveHistory.push({
            date: new Date(revizyonAni).toISOString().slice(0, 10),
            amount: Math.max(0, Math.floor(tahmin))
          });
        }

        const durumSansi = rastgele();
        let status: string;
        let closeDate: string | null = null;
        let outstandingReserve: number;
        let paidAmount = 0;

        if (!kapandiMi) {
          // Henuz acik: kismi odeme olabilir, kalan muallakta.
          status = 'İncelemede';
          const kismiOran = rastgele() * 0.4;
          const kismi = Math.floor(nihaiTutar * kismiOran);
          if (kismi > 0) {
            payments.push({
              date: new Date(Math.min(ihbarAni + 60 * 86_400_000, degerlemeAni)).toISOString().slice(0, 10),
              amount: kismi,
              type: 'indemnity'
            });
            paidAmount += kismi;
          }
          outstandingReserve = reserveHistory[reserveHistory.length - 1].amount - kismi;
          if (outstandingReserve < 0) outstandingReserve = 0;
        } else if (durumSansi < 0.1) {
          // Reddedildi: odeme yok, karsilik sifirlanir.
          status = 'Reddedildi';
          closeDate = new Date(kapanmaAni).toISOString().slice(0, 10);
          outstandingReserve = 0;
          reserveHistory.push({ date: closeDate, amount: 0 });
        } else {
          status = durumSansi < 0.17 ? 'Yeniden Açıldı' : 'Ödendi';
          closeDate = new Date(kapanmaAni).toISOString().slice(0, 10);
          payments.push({ date: closeDate, amount: nihaiTutar, type: 'indemnity' });
          paidAmount += nihaiTutar;

          /**
           * RUCU / SOVTAJ — GIREN paradir ve NEGATIF yazilir.
           *
           * Motor bransinda kusurlu tarafa rucu ve hurda satisi (sovtaj)
           * gerceklesmis hasari ONEMLI olcude dusurur. Dusmezseniz hasar/prim
           * orani oldugundan yuksek gorunur.
           */
          if (motorMu && rastgele() < 0.22) {
            const geriKazanim = Math.floor(nihaiTutar * (0.1 + rastgele() * 0.35));
            const geriKazanimAni = kapanmaAni + araliktaTamsayi(rastgele, 30, 200) * 86_400_000;
            if (geriKazanimAni <= degerlemeAni && geriKazanim > 0) {
              payments.push({
                date: new Date(geriKazanimAni).toISOString().slice(0, 10),
                amount: -geriKazanim,
                type: rastgele() < 0.5 ? 'subrogation' : 'salvage'
              });
              paidAmount -= geriKazanim;
            }
          }

          if (status === 'Yeniden Açıldı') {
            // Yeniden acilan dosyada karsilik TEKRAR konur.
            outstandingReserve = Math.floor(nihaiTutar * (0.2 + rastgele() * 0.4));
            reserveHistory.push({
              date: gunEkle(closeDate, araliktaTamsayi(rastgele, 10, 90)),
              amount: outstandingReserve
            });
          } else {
            outstandingReserve = 0;
            reserveHistory.push({ date: closeDate, amount: 0 });
          }
        }

        claims.push({
          claimNumber,
          policyNumber,
          branchCode: brans.code,
          eventDate,
          notificationDate,
          closeDate,
          status,
          paidAmount,
          outstandingReserve,
          reserveHistory,
          payments,
          plantedPattern
        });
      }

      // ── Reasurans devri ───────────────────────────────────────────────────
      //
      // Kota pay (quota share): primin ve hasarin sabit bir orani devredilir.
      const saklamaPayi = RETENTION_BY_BRANCH[brans.code] ?? 0.8;
      const devirOrani = 1 - saklamaPayi;
      if (devirOrani > 0) {
        const policeHasarlari = claims.filter((h) => h.policyNumber === policyNumber);
        const brutHasar = policeHasarlari.reduce(
          (t, h) => t + h.paidAmount + h.outstandingReserve,
          0
        );
        cessions.push({
          policyNumber,
          branchCode: brans.code,
          treatyCode: `QS-${brans.code}-${year}`,
          cededPremium: Math.floor(grossPremium * devirOrani),
          cededClaim: Math.floor(brutHasar * devirOrani),
          retentionRatio: saklamaPayi
        });
      }
    }
  }

  return {
    policies,
    claims,
    cessions,
    meta: {
      seed,
      policyCount: policies.length,
      claimCount: claims.length,
      plantedCount,
      year: ilkYil,
      years: yilSayisi,
      cessionCount: cessions.length
    }
  };
}

/**
 * Portfoyu, urunun BESLEME yolunun anladigi CSV'ye cevirir.
 *
 * Bilerek gercek bir sirket ciktisi gibi kurulur: Turkce basliklar, TR sayi
 * bicimi yok (ondalik kullanilmiyor), bos hucreler var. Besleme katmani bunu
 * semantik esleme ile cozmek zorundadir — yani demo, esleme motorunu da sinar.
 */
export function portfolioToCsv(portfolio: SyntheticPortfolio): string {
  const basliklar = [
    'police_no', 'brans', 'kanal', 'sehir', 'baslangic_tarihi', 'bitis_tarihi',
    'brut_prim', 'tahsil_edilen_prim', 'sigorta_bedeli', 'muafiyet',
    'sigortali_tckn', 'plaka', 'zeyil_tarihi', 'zeyil_no',
    'hasar_no', 'riziko_tarihi', 'ihbar_tarihi', 'kapanis_tarihi', 'hasar_durumu',
    'odenen_tazminat', 'muallak_tutar'
  ];

  const policeHaritasi = new Map(portfolio.policies.map((p) => [p.policyNumber, p]));
  const satirlar: string[] = [basliklar.join(',')];

  // Hasari olan policeler hasar satiriyla, olmayanlar bos hasar alanlariyla.
  const hasarliPoliceler = new Set(portfolio.claims.map((h) => h.policyNumber));

  for (const hasar of portfolio.claims) {
    const police = policeHaritasi.get(hasar.policyNumber)!;
    satirlar.push(
      [
        police.policyNumber, police.branchLabel, police.channel, police.city,
        police.startDate, police.endDate,
        police.grossPremium, police.collectedPremium, police.sumInsured, police.deductible,
        police.insuredIdentity, police.plate ?? '', police.endorsementDate ?? '',
        police.endorsementDate ? '1' : '',
        hasar.claimNumber, hasar.eventDate, hasar.notificationDate,
        hasar.closeDate ?? '', hasar.status,
        /**
         * ODEME CSV'DE SIFIR YAZILIR.
         *
         * Odemeler ayri hareket akisindan gelir. Nihai tutari hem burada hem
         * hareket akisinda yazmak, gerceklesmis hasari IKI KEZ sayardi —
         * olculdu: hasar/prim orani %162'ye ciktu.
         *
         * Muallak da ILK karsiliktir; revizyonlar hareket akisindan gelir.
         */
        0, hasar.reserveHistory[0]?.amount ?? hasar.outstandingReserve
      ].join(',')
    );
  }

  for (const police of portfolio.policies) {
    if (hasarliPoliceler.has(police.policyNumber)) continue;
    satirlar.push(
      [
        police.policyNumber, police.branchLabel, police.channel, police.city,
        police.startDate, police.endDate,
        police.grossPremium, police.collectedPremium, police.sumInsured, police.deductible,
        police.insuredIdentity, police.plate ?? '', police.endorsementDate ?? '',
        police.endorsementDate ? '1' : '',
        '', '', '', '', '', '', ''
      ].join(',')
    );
  }

  return satirlar.join('\n');
}
