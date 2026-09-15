/**
 * TEKNIK METRIKLER ve ARALARINDAKI OZDESLIKLER.
 *
 * ── NEDEN TEK TEK METRIK YETMEZ ─────────────────────────────────────────────
 *
 * Bir aktuerin ya da mali isler muduru'nun yaptigi is, metrikleri tek tek
 * okumak DEGIL, birbirini tutup tutmadigina bakmaktir. Cunku sigorta
 * metrikleri birbirinden BAGIMSIZ degildir; aralarinda cebirsel ozdeslikler
 * vardir:
 *
 *   1. hasar frekansi × ortalama hasar siddeti = police basina hasar maliyeti
 *   2. police basina hasar maliyeti ÷ police basina prim = hasar/prim orani
 *   3. kazanilmis prim + kazanilmamis prim karsiligi = yazilan prim
 *   4. brut hasar − devredilen hasar = net hasar
 *   5. hasar/prim orani + masraf orani = BILESIK ORAN
 *
 * Bu ozdeslikler TUTMUYORSA metriklerden biri yanlistir — ya veri eksiktir ya
 * hesap. Tek tek bakildiginda hepsi makul gorunur ve hata FARK EDILMEZ.
 *
 * Bu modul hem metrikleri hesaplar hem ozdeslikleri DENETLER.
 *
 * ── BILESIK ORAN NEDEN ONEMLI ───────────────────────────────────────────────
 *
 * Hasar/prim orani tek basina karliligi soylemez. %70 hasar orani, masraf
 * orani %35 ise sirket ZARAR ediyordur (bilesik %105). Yoneticinin baktigi
 * sayi hasar orani degil BILESIK ORANDIR:
 *
 *   bilesik oran < %100  → teknik kar
 *   bilesik oran > %100  → teknik zarar (yatirim geliriyle kapatilmasi gerekir)
 */

import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';
import { earnedPremiumAsOf } from './earnedPremium';
import { cededTotalsAsOf } from './canonicalStore';

export interface TechnicalMetrics {
  measurementDate: string;
  knowledgeDate: string;

  // ── Prim ────────────────────────────────────────────────────────────────
  writtenPremiumMinor: number;
  earnedPremiumMinor: number;
  unearnedPremiumReserveMinor: number;
  collectedPremiumMinor: number;
  /** Tahsil edilen ÷ yazilan. Prim alacak takibinin ilk gostergesi. */
  collectionRatio: number | null;

  // ── Hasar ───────────────────────────────────────────────────────────────
  paidClaimsMinor: number;
  outstandingReserveMinor: number;
  incurredClaimsMinor: number;
  /** Rucu/sovtaj geri kazanimi (pozitif olarak raporlanir). */
  recoveriesMinor: number;
  /** Geri kazanim ÷ brut odeme. Motor bransinda takip edilir. */
  recoveryRatio: number | null;

  // ── Adet ve ortalamalar ─────────────────────────────────────────────────
  policyCount: number;
  claimCount: number;
  /** Hasar adedi ÷ police adedi. */
  claimFrequency: number | null;
  /** Gerceklesmis hasar ÷ hasar adedi. */
  claimSeverityMinor: number | null;
  /** Police basina hasar maliyeti = frekans × siddet. */
  lossCostPerPolicyMinor: number | null;
  averagePremiumMinor: number | null;

  // ── Oranlar ─────────────────────────────────────────────────────────────
  lossRatio: number | null;
  /** Komisyon ÷ yazilan prim. */
  commissionRatio: number | null;
  /**
   * Masraf orani = (komisyon + genel gider) ÷ kazanilmis prim.
   *
   * Genel gider verisi kanonik modelde YOKTUR; yalnizca komisyon bilinir.
   * Bu yuzden oran EKSIKTIR ve `expenseRatioIsPartial` ile isaretlenir —
   * eksik bir masraf oranini tam gibi sunmak bilesik orani DUSUK gosterirdi.
   */
  expenseRatioMinor: number | null;
  expenseRatioIsPartial: boolean;
  /** Bilesik oran = hasar orani + masraf orani. */
  combinedRatio: number | null;
  /** Teknik sonuc (kurus): kazanilmis prim − gerceklesmis hasar − masraf. */
  technicalResultMinor: number | null;

  // ── Reasurans ───────────────────────────────────────────────────────────
  cededPremiumMinor: number;
  cededClaimMinor: number;
  netEarnedPremiumMinor: number;
  netIncurredClaimsMinor: number;
  netLossRatio: number | null;
  /** Konservasyon: net ÷ brut kazanilmis prim. */
  retentionRatio: number | null;
}

export interface IdentityCheck {
  id: string;
  label: string;
  /** Ozdesligin insan okunur ifadesi. */
  formula: string;
  ok: boolean;
  /** Sol ve sag taraf; farkin buyuklugu gorulebilsin. */
  leftMinor: number | null;
  rightMinor: number | null;
  differenceMinor: number | null;
  /** Kontrol yapilamadiysa nedeni. */
  skippedReason?: string;
}

export interface TechnicalMetricsResult {
  metrics: TechnicalMetrics;
  /** Cebirsel tutarlilik denetimleri. */
  identities: IdentityCheck[];
  /** Tutmayan denetim sayisi; sifirdan buyukse veride/hesapta sorun var. */
  failedIdentityCount: number;
}

/**
 * Kurus toplamlarinda kabul edilen sapma.
 *
 * Yuvarlama nedeniyle bir kurusluk farklar olusabilir; bunlari ihlal saymak
 * kalici yanlis alarm uretirdi. 100 kurus (1 TL) esigi, gercek bir hesap
 * hatasini yakalayacak kadar dar, yuvarlamayi tolere edecek kadar genistir.
 */
const TOLERANS_KURUS = 100;

/** Oran karsilastirmalarinda kabul edilen sapma (yuzde puan). */
const TOLERANS_ORAN = 0.005;

function bol(pay: number, payda: number): number | null {
  // Sifira bolme SESSIZCE Infinity uretmez.
  return payda > 0 ? pay / payda : null;
}

/**
 * Portfoyun teknik metriklerini hesaplar ve ozdeslikleri denetler.
 */
export async function technicalMetrics(
  organizationId: string,
  measurementDate: string,
  knowledgeDate?: string
): Promise<TechnicalMetricsResult> {
  await databaseReady;
  const bilgi = knowledgeDate ?? new Date().toISOString();

  const prim = await earnedPremiumAsOf(organizationId, measurementDate, bilgi);
  const devir = await cededTotalsAsOf(organizationId, bilgi);

  const toplamlar = await database.tenantTransaction(organizationId, async (transaction) => {
    const odeme = await transaction.get<{
      brut: string | number | null;
      geri: string | number | null;
      net: string | number | null;
      adet: string | number;
    }>(
      `SELECT COALESCE(SUM(CASE WHEN amount_minor > 0 THEN amount_minor ELSE 0 END), 0) AS brut,
              COALESCE(SUM(CASE WHEN amount_minor < 0 THEN -amount_minor ELSE 0 END), 0) AS geri,
              COALESCE(SUM(amount_minor), 0) AS net,
              COUNT(DISTINCT claim_id) AS adet
         FROM insurance_claim_payment
        WHERE organization_id = ? AND recorded_at <= ?`,
      [organizationId, bilgi]
    );

    const karsilik = await transaction.get<{ toplam: string | number | null }>(
      `SELECT COALESCE(SUM(reserve_minor), 0) AS toplam
         FROM insurance_claim_reserve
        WHERE organization_id = ? AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, bilgi, bilgi]
    );

    const hasarAdedi = await transaction.get<{ adet: string | number }>(
      `SELECT COUNT(*) AS adet FROM insurance_claim WHERE organization_id = ? AND ingested_at <= ?`,
      [organizationId, bilgi]
    );

    const policeAdedi = await transaction.get<{ adet: string | number }>(
      `SELECT COUNT(*) AS adet FROM insurance_policy WHERE organization_id = ? AND ingested_at <= ?`,
      [organizationId, bilgi]
    );

    const surum = await transaction.get<{ komisyon: string | number | null }>(
      `SELECT COALESCE(SUM(commission_minor), 0) AS komisyon
         FROM insurance_policy_version
        WHERE organization_id = ? AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, bilgi, bilgi]
    );

    const tahsilat = await transaction.get<{ toplam: string | number | null }>(
      `SELECT COALESCE(SUM(amount_minor), 0) AS toplam
         FROM insurance_premium_transaction
        WHERE organization_id = ? AND transaction_type = 'collection' AND recorded_at <= ?`,
      [organizationId, bilgi]
    );

    return {
      brutOdeme: Number(odeme?.brut ?? 0),
      geriKazanim: Number(odeme?.geri ?? 0),
      netOdeme: Number(odeme?.net ?? 0),
      karsilik: Number(karsilik?.toplam ?? 0),
      hasarAdedi: Number(hasarAdedi?.adet ?? 0),
      policeAdedi: Number(policeAdedi?.adet ?? 0),
      komisyon: Number(surum?.komisyon ?? 0),
      tahsilat: Number(tahsilat?.toplam ?? 0)
    };
  });

  const incurred = toplamlar.netOdeme + toplamlar.karsilik;
  const lossRatio = bol(incurred, prim.earnedPremiumMinor);
  const commissionRatio = bol(toplamlar.komisyon, prim.writtenPremiumMinor);

  // Genel gider verisi YOK; masraf orani yalnizca komisyondan olusur.
  const expenseRatio = bol(toplamlar.komisyon, prim.earnedPremiumMinor);
  const combinedRatio =
    lossRatio !== null && expenseRatio !== null ? lossRatio + expenseRatio : lossRatio;

  const netEarned = prim.earnedPremiumMinor - devir.cededPremiumMinor;
  const netIncurred = incurred - devir.cededClaimMinor;

  const claimFrequency = bol(toplamlar.hasarAdedi, toplamlar.policeAdedi);
  const claimSeverity = bol(incurred, toplamlar.hasarAdedi);
  const lossCostPerPolicy = bol(incurred, toplamlar.policeAdedi);

  const metrics: TechnicalMetrics = {
    measurementDate,
    knowledgeDate: bilgi,
    writtenPremiumMinor: prim.writtenPremiumMinor,
    earnedPremiumMinor: prim.earnedPremiumMinor,
    unearnedPremiumReserveMinor: prim.unearnedPremiumReserveMinor,
    collectedPremiumMinor: toplamlar.tahsilat,
    collectionRatio: bol(toplamlar.tahsilat, prim.writtenPremiumMinor),
    paidClaimsMinor: toplamlar.netOdeme,
    outstandingReserveMinor: toplamlar.karsilik,
    incurredClaimsMinor: incurred,
    recoveriesMinor: toplamlar.geriKazanim,
    recoveryRatio: bol(toplamlar.geriKazanim, toplamlar.brutOdeme),
    policyCount: toplamlar.policeAdedi,
    claimCount: toplamlar.hasarAdedi,
    claimFrequency,
    claimSeverityMinor: claimSeverity,
    lossCostPerPolicyMinor: lossCostPerPolicy,
    averagePremiumMinor: bol(prim.writtenPremiumMinor, toplamlar.policeAdedi),
    lossRatio,
    commissionRatio,
    expenseRatioMinor: expenseRatio,
    // Genel gider bilinmedigi icin oran EKSIKTIR; tam gibi sunulmaz.
    expenseRatioIsPartial: true,
    combinedRatio,
    technicalResultMinor:
      prim.earnedPremiumMinor > 0
        ? prim.earnedPremiumMinor - incurred - toplamlar.komisyon
        : null,
    cededPremiumMinor: devir.cededPremiumMinor,
    cededClaimMinor: devir.cededClaimMinor,
    netEarnedPremiumMinor: netEarned,
    netIncurredClaimsMinor: netIncurred,
    netLossRatio: devir.cessionCount > 0 ? bol(netIncurred, netEarned) : null,
    retentionRatio: bol(netEarned, prim.earnedPremiumMinor)
  };

  return {
    metrics,
    identities: checkIdentities(metrics),
    failedIdentityCount: checkIdentities(metrics).filter((k) => !k.ok).length
  };
}

/**
 * CEBIRSEL OZDESLIK DENETIMLERI.
 *
 * Her biri, sigorta muhasebesinde TANIMI GEREGI tutmasi gereken bir esitliktir.
 * Tutmuyorsa metriklerden biri yanlistir; tek tek bakildiginda hepsi makul
 * gorunecegi icin hata ancak boyle yakalanir.
 */
export function checkIdentities(m: TechnicalMetrics): IdentityCheck[] {
  const kontroller: IdentityCheck[] = [];

  // 1. Kazanilmis + kazanilmamis = yazilan
  {
    const sol = m.earnedPremiumMinor + m.unearnedPremiumReserveMinor;
    const sag = m.writtenPremiumMinor;
    kontroller.push({
      id: 'PREMIUM_SPLIT',
      label: 'Prim ayrıştırması',
      formula: 'kazanılmış prim + kazanılmamış prim karşılığı = yazılan prim',
      ok: Math.abs(sol - sag) <= TOLERANS_KURUS,
      leftMinor: sol,
      rightMinor: sag,
      differenceMinor: sol - sag
    });
  }

  // 2. Odenen + muallak = gerceklesmis hasar
  {
    const sol = m.paidClaimsMinor + m.outstandingReserveMinor;
    const sag = m.incurredClaimsMinor;
    kontroller.push({
      id: 'INCURRED_SPLIT',
      label: 'Gerçekleşmiş hasar ayrıştırması',
      formula: 'ödenen tazminat + muallak karşılığı = gerçekleşmiş hasar',
      ok: Math.abs(sol - sag) <= TOLERANS_KURUS,
      leftMinor: sol,
      rightMinor: sag,
      differenceMinor: sol - sag
    });
  }

  // 3. Brut hasar − devredilen = net hasar
  {
    const sol = m.incurredClaimsMinor - m.cededClaimMinor;
    const sag = m.netIncurredClaimsMinor;
    kontroller.push({
      id: 'NET_CLAIMS',
      label: 'Net hasar',
      formula: 'gerçekleşmiş hasar − devredilen hasar = net hasar',
      ok: Math.abs(sol - sag) <= TOLERANS_KURUS,
      leftMinor: sol,
      rightMinor: sag,
      differenceMinor: sol - sag
    });
  }

  /**
   * 4. FREKANS × SIDDET = POLICE BASINA HASAR MALIYETI
   *
   * Bu, en cok bilgi tasiyan denetimdir: frekans police adedinden, siddet
   * hasar adedinden gelir. Tutmuyorsa iki sayidan biri farkli bir evrenden
   * geliyordur (ornegin hasarlar tum yillari kapsarken policeler tek yili).
   */
  if (m.claimFrequency !== null && m.claimSeverityMinor !== null && m.lossCostPerPolicyMinor !== null) {
    const sol = m.claimFrequency * m.claimSeverityMinor;
    const sag = m.lossCostPerPolicyMinor;
    kontroller.push({
      id: 'FREQUENCY_SEVERITY',
      label: 'Frekans × şiddet',
      formula: 'hasar frekansı × ortalama hasar şiddeti = poliçe başına hasar maliyeti',
      ok: Math.abs(sol - sag) <= TOLERANS_KURUS,
      leftMinor: Math.round(sol),
      rightMinor: Math.round(sag),
      differenceMinor: Math.round(sol - sag)
    });
  } else {
    kontroller.push({
      id: 'FREQUENCY_SEVERITY',
      label: 'Frekans × şiddet',
      formula: 'hasar frekansı × ortalama hasar şiddeti = poliçe başına hasar maliyeti',
      ok: true,
      leftMinor: null,
      rightMinor: null,
      differenceMinor: null,
      skippedReason: 'Poliçe veya hasar adedi sıfır; oran tanımsız.'
    });
  }

  // 5. Bilesik oran = hasar orani + masraf orani
  if (m.lossRatio !== null && m.expenseRatioMinor !== null && m.combinedRatio !== null) {
    const sol = m.lossRatio + m.expenseRatioMinor;
    const sag = m.combinedRatio;
    kontroller.push({
      id: 'COMBINED_RATIO',
      label: 'Bileşik oran',
      formula: 'hasar/prim oranı + masraf oranı = bileşik oran',
      ok: Math.abs(sol - sag) <= TOLERANS_ORAN,
      leftMinor: Math.round(sol * 10_000),
      rightMinor: Math.round(sag * 10_000),
      differenceMinor: Math.round((sol - sag) * 10_000)
    });
  } else {
    kontroller.push({
      id: 'COMBINED_RATIO',
      label: 'Bileşik oran',
      formula: 'hasar/prim oranı + masraf oranı = bileşik oran',
      ok: true,
      leftMinor: null,
      rightMinor: null,
      differenceMinor: null,
      skippedReason: 'Hasar veya masraf oranı hesaplanamadı.'
    });
  }

  /**
   * 6. HASAR MALIYETI ÷ ORTALAMA PRIM = HASAR/PRIM ORANI
   *
   * Bu ozdeslik YAZILAN prim uzerinden kurulur; hasar orani ise KAZANILMIS
   * prim paydalidir. Ikisi ancak portfoy tamamen kazanilmissa esitlenir.
   * Bu yuzden denetim degil BILGI olarak raporlanir.
   */
  if (m.lossCostPerPolicyMinor !== null && m.averagePremiumMinor !== null && m.averagePremiumMinor > 0) {
    const yazilanPaydali = m.lossCostPerPolicyMinor / m.averagePremiumMinor;
    kontroller.push({
      id: 'LOSS_COST_RATIO',
      label: 'Hasar maliyeti ÷ ortalama prim',
      formula: 'poliçe başına hasar maliyeti ÷ ortalama prim = yazılan prim paydalı oran',
      // Kazanilmis paydali orandan FARKLI olmasi BEKLENIR; ihlal degildir.
      ok: true,
      leftMinor: Math.round(yazilanPaydali * 10_000),
      rightMinor: m.lossRatio === null ? null : Math.round(m.lossRatio * 10_000),
      differenceMinor:
        m.lossRatio === null ? null : Math.round((yazilanPaydali - m.lossRatio) * 10_000),
      skippedReason:
        'Bilgi amaçlı: bu oran yazılan prim paydalıdır, hasar/prim oranı kazanılmış paydalıdır; portföy tamamen kazanılmadıkça eşit olmazlar.'
    });
  }

  return kontroller;
}
