/**
 * KAZANILMIS PRIM ve KAZANILMAMIS PRIM KARSILIGI — gun esasi.
 *
 * ── NEDEN BU MODUL VAR: YANLIS PAYDA ────────────────────────────────────────
 *
 * Sistem bugune kadar hasar/prim oranini `earned_premium` kolonu YOKSA
 * **yazilan prim** uzerinden hesapliyordu. Bu, BUYUYEN bir portfoyde orani
 * SISTEMATIK OLARAK DUSUK gosterir:
 *
 *   Yazilan prim yil boyunca tahsil edilir ama ancak gun gectikce kazanilir.
 *   Portfoy buyuyorsa yil sonunda yazilan >> kazanilmis olur. Paydayi buyuk
 *   almak orani kucultur.
 *
 * Somut: 1 Temmuz'da yazilan bir yillik police, 31 Aralik'ta priminin ancak
 * YARISINI kazanmistir. Ama o policeden dogan hasar tamamen bu yila duser.
 * Yazilan prim paydasiyla bakan bir yonetici kotu bir yili iyi gorur.
 *
 * Bu, aktuerin ilk kontrol ettigi seydir ve bir demo'da yakalanmasi
 * utandiricidir.
 *
 * ── NEDEN TAHMIN DEGIL, HESAP ───────────────────────────────────────────────
 *
 * Kazanilmis prim TAHMIN EDILMEZ; police baslangic/bitis tarihinden GUN ESASINA
 * gore hesaplanir. Turkiye'de Teknik Karsiliklar Yonetmeligi de kazanilmamis
 * prim karsiligini gun esasina gore ister. Formul:
 *
 *   toplam gun   = bitis - baslangic
 *   gecen gun    = clamp(asOf - baslangic, 0, toplam gun)
 *   kazanilmis   = yazilan × gecen gun / toplam gun
 *   KPK (UPR)    = yazilan - kazanilmis
 *
 * ── DONEM TARIHI OLMAYAN POLICE TAHMIN EDILMEZ ──────────────────────────────
 *
 * Baslangic veya bitis tarihi yoksa police hesaba KATILMAZ ve `excludedPolicies`
 * icinde SAYILIR. "Muhtemelen bir yilliktir" varsayimi, yanlis bir sayiyi dogru
 * gibi sunmak olurdu. Kullanici kac policenin disarida kaldigini gorur.
 */

import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';
import { cededTotalsAsOf, type IsoTimestamp } from './canonicalStore';
import { kazanilmisKisim as kazanilmisKisimHam } from './proRata';

export interface EarnedPremiumResult {
  /** Kazanmanin OLCULDUGU tarih: "bu tarihe kadar ne kadar kazanildi". */
  measurementDate: IsoTimestamp;
  /** BILGI tarihi: "bunu hangi tarihteki bilgiyle soyluyoruz". */
  knowledgeDate: IsoTimestamp;
  /** Portfoydeki toplam yazilan prim (kurus). */
  writtenPremiumMinor: number;
  /** Gun esasina gore kazanilmis kisim (kurus). */
  earnedPremiumMinor: number;
  /**
   * Kazanilmamis Prim Karsiligi (kurus).
   *
   * `writtenPremiumMinor - earnedPremiumMinor` olarak TURETILIR, ayrica
   * yuvarlanmaz. Boylece kazanilmis + KPK = yazilan esitligi KURUSU KURUSUNA
   * korunur; muhasebe bu esitligi kontrol eder.
   */
  unearnedPremiumReserveMinor: number;
  /** Hesaba giren police surumu sayisi. */
  policyCount: number;
  /** Donem tarihi eksik/gecersiz oldugu icin hesaba GIRMEYEN surum sayisi. */
  excludedPolicies: number;
  /** Disarida kalan surumlerin primi; gizlenmez. */
  excludedPremiumMinor: number;
  method: 'pro_rata_daily';
}

interface SurumSatiri {
  gross_premium_minor: string | number;
  valid_from: string | null;
  valid_to: string | null;
}

/**
 * Tek bir police surumunun kazanilmis kismini KURUS olarak hesaplar.
 *
 * Formul `proRata.ts` icindedir ve senkron analiz yoluyla PAYLASILIR; burada
 * yalnizca kurusa yuvarlanir. Yuvarlama en son adimda yapilir, aksi halde
 * her policede kurus kaybi birikir.
 */
export function kazanilmisKisim(
  grossPremiumMinor: number,
  validFrom: string | null,
  validTo: string | null,
  measurementDate: IsoTimestamp
): number | null {
  const ham = kazanilmisKisimHam(grossPremiumMinor, validFrom, validTo, measurementDate);
  return ham === null ? null : Math.round(ham);
}

/**
 * Portfoyun kazanilmis primini ve kazanilmamis prim karsiligini uretir.
 *
 * ── IKI TARIH NEDEN AYRI ────────────────────────────────────────────────────
 *
 * `measurementDate` : "31.12.2025'e kadar ne kadar kazanildi?"  (GECERLILIK)
 * `knowledgeDate`   : "bunu hangi tarihteki bilgiyle soyluyoruz?" (KAYIT)
 *
 * Bunlar AYRI sorulardir ve karistirilmalari cift zamanli modelin tum anlamini
 * yok eder. Tipik kullanim: gecmis bir donemin kazanilmis primini BUGUNKU
 * bilgiyle olcmek — yani `measurementDate` gecmiste, `knowledgeDate` bugun.
 *
 * Ikisini tek parametreye baglamak, bugun yuklenen bir 2025 dosyasi icin
 * "2025'te bunu bilmiyorduk" deyip SIFIR dondururdu. Dogru ama sorulan soru bu
 * degildir.
 *
 * `knowledgeDate` verilmezse BUGUN kullanilir: "elimizdeki en guncel bilgiyle".
 */
export async function earnedPremiumAsOf(
  organizationId: string,
  measurementDate: IsoTimestamp,
  knowledgeDate: IsoTimestamp = new Date().toISOString()
): Promise<EarnedPremiumResult> {
  await databaseReady;

  return database.tenantTransaction(organizationId, async (transaction) => {
    const surumler = await transaction.all<SurumSatiri>(
      `SELECT gross_premium_minor, valid_from, valid_to
         FROM insurance_policy_version
        WHERE organization_id = ?
          AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, knowledgeDate, knowledgeDate]
    );

    let writtenPremiumMinor = 0;
    let earnedPremiumMinor = 0;
    let policyCount = 0;
    let excludedPolicies = 0;
    let excludedPremiumMinor = 0;

    for (const satir of surumler) {
      const prim = Number(satir.gross_premium_minor ?? 0);
      const kazanilmis = kazanilmisKisim(prim, satir.valid_from, satir.valid_to, measurementDate);
      if (kazanilmis === null) {
        excludedPolicies += 1;
        excludedPremiumMinor += prim;
        continue;
      }
      writtenPremiumMinor += prim;
      earnedPremiumMinor += kazanilmis;
      policyCount += 1;
    }

    return {
      measurementDate,
      knowledgeDate,
      writtenPremiumMinor,
      earnedPremiumMinor,
      // Ayrica yuvarlanmaz: esitlik kurusu kurusuna korunur.
      unearnedPremiumReserveMinor: writtenPremiumMinor - earnedPremiumMinor,
      policyCount,
      excludedPolicies,
      excludedPremiumMinor,
      method: 'pro_rata_daily'
    };
  });
}

export interface TechnicalRatios {
  measurementDate: IsoTimestamp;
  knowledgeDate: IsoTimestamp;
  writtenPremiumMinor: number;
  earnedPremiumMinor: number;
  unearnedPremiumReserveMinor: number;
  incurredClaimsMinor: number;
  /**
   * DOGRU oran: gerceklesmis hasar ÷ KAZANILMIS prim.
   * Kazanilmis prim hesaplanamadiysa `null`.
   */
  lossRatioOnEarned: number | null;
  /**
   * Yazilan prim paydali oran. YANILTICIDIR ve yalnizca karsilastirma icin
   * doner; buyuyen portfoyde orani dusuk gosterir.
   */
  lossRatioOnWritten: number | null;
  /**
   * Iki oran arasindaki fark (kazanilmis - yazilan). Pozitifse yazilan prim
   * paydasi gercegi GIZLIYOR demektir.
   */
  understatementOnWritten: number | null;
  excludedPolicies: number;
  /** Reasurore devredilen prim (kurus). */
  cededPremiumMinor: number;
  /** Reasurorun ustlendigi hasar (kurus). */
  cededClaimMinor: number;
  /**
   * NET hasar/prim orani: (gerceklesmis hasar - devredilen hasar) ÷
   * (kazanilmis prim - devredilen prim).
   *
   * Devir kaydi YOKSA `null` doner — brut oranı net gibi sunmak, saklama payi
   * yuksek bir portfoyde gercegi TERS gosterebilir.
   */
  netLossRatio: number | null;
  /** Devir kaydi bulunamadiysa nedeni. */
  netUnavailableReason?: string;
}

/**
 * Iki oranı YAN YANA uretir.
 *
 * Tek bir "dogru" sayi dondurup digerini gizlemek yerine ikisi de raporlanir:
 * kullanici cogu zaman yazilan prim paydali sayiyi baska bir raporda gormustur
 * ve aradaki farkin NEREDEN geldigini gormesi gerekir.
 */
export async function technicalRatiosAsOf(
  organizationId: string,
  measurementDate: IsoTimestamp,
  incurredClaimsMinor: number,
  knowledgeDate: IsoTimestamp = new Date().toISOString()
): Promise<TechnicalRatios> {
  const prim = await earnedPremiumAsOf(organizationId, measurementDate, knowledgeDate);
  const devir = await cededTotalsAsOf(organizationId, knowledgeDate);

  /**
   * Net oran YALNIZCA gercek devir kaydi varsa hesaplanir. Devir yokken
   * "net = brut" demek, saklama payi bilinmiyorken bir varsayim uretmektir.
   */
  const netPrim = prim.earnedPremiumMinor - devir.cededPremiumMinor;
  const netHasar = incurredClaimsMinor - devir.cededClaimMinor;
  const netLossRatio =
    devir.cessionCount > 0 && netPrim > 0 ? netHasar / netPrim : null;

  const lossRatioOnEarned =
    prim.earnedPremiumMinor > 0 ? incurredClaimsMinor / prim.earnedPremiumMinor : null;
  const lossRatioOnWritten =
    prim.writtenPremiumMinor > 0 ? incurredClaimsMinor / prim.writtenPremiumMinor : null;

  return {
    measurementDate,
    knowledgeDate,
    writtenPremiumMinor: prim.writtenPremiumMinor,
    earnedPremiumMinor: prim.earnedPremiumMinor,
    unearnedPremiumReserveMinor: prim.unearnedPremiumReserveMinor,
    incurredClaimsMinor,
    lossRatioOnEarned,
    lossRatioOnWritten,
    understatementOnWritten:
      lossRatioOnEarned !== null && lossRatioOnWritten !== null
        ? lossRatioOnEarned - lossRatioOnWritten
        : null,
    excludedPolicies: prim.excludedPolicies,
    cededPremiumMinor: devir.cededPremiumMinor,
    cededClaimMinor: devir.cededClaimMinor,
    netLossRatio,
    netUnavailableReason:
      devir.cessionCount === 0
        ? 'Reasürans devri kaydı yok; net oran hesaplanamaz (brüt oran net gibi sunulmaz).'
        : netPrim <= 0
          ? 'Devredilen prim kazanılmış primi aşıyor; net payda sıfır veya negatif.'
          : undefined
  };
}
