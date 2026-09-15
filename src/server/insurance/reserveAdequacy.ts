/**
 * MUALLAK YETERLILIGI — ilk karsilik nihai odemeyi tutturdu mu?
 *
 * ── AKTUERIN KLASIK KONTROLU ────────────────────────────────────────────────
 *
 * Bir dosya acildiginda konan ilk karsilik bir TAHMINDIR. Eksper raporu
 * gelene kadar gercek tutar bilinmez. Sorulmasi gereken soru sudur:
 *
 *   "Gecen yil actigimiz dosyalarda ilk koydugumuz karsilik, sonunda
 *    odedigimiz tutari tutturuyor muydu?"
 *
 * Sistematik olarak DUSUK karsilik (under-reserving) bilancoyu oldugundan iyi
 * gosterir ve yil sonunda ani bir zarar olarak patlar. Sistematik olarak
 * YUKSEK karsilik ise sermayeyi gereksiz baglar ve karliligi gizler.
 *
 * ── YALNIZCA KAPANMIS DOSYALAR OLCULUR ──────────────────────────────────────
 *
 * Acik dosyanin "nihai" tutari HENUZ YOKTUR; onu olcume katmak, tahmini
 * tahminle karsilastirmak olurdu. Acik dosyalar ayrica SAYILIR ki kullanici
 * olcumun ne kadarlik bir kismi kapsadigini gorsun.
 *
 * ── RUCU/SOVTAJ DUSULMUS TUTAR KULLANILIR ───────────────────────────────────
 *
 * Nihai maliyet, geri kazanimlar dusuldukten SONRAKI tutardir. Brut odemeyle
 * karsilastirmak, rucu tahsil eden dosyalari "fazla rezerv" gibi gosterirdi.
 */

import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';

export interface ReserveAdequacyResult {
  /** Olcume giren KAPANMIS dosya sayisi. */
  closedClaimCount: number;
  /** Nihai tutari henuz belli olmayan acik dosya sayisi. */
  openClaimCount: number;
  /** Kurus. Ilk karsiliklarin toplami. */
  initialReserveMinor: number;
  /** Kurus. Nihai odemelerin toplami (rucu/sovtaj dusulmus). */
  ultimatePaidMinor: number;
  /**
   * Ilk karsilik ÷ nihai odeme.
   *
   * `< 1` eksik rezerv (karsilik yetersizdi), `> 1` fazla rezerv.
   * Nihai odeme sifirsa `null`.
   */
  adequacyRatio: number | null;
  /** Eksik rezervli dosya sayisi (ilk karsilik nihai odemenin altinda). */
  underReservedCount: number;
  overReservedCount: number;
  /** Kaza yili bazinda kirilim; egilim tek yila bakarak anlasilmaz. */
  byAccidentYear: {
    year: number;
    closedClaimCount: number;
    initialReserveMinor: number;
    ultimatePaidMinor: number;
    adequacyRatio: number | null;
  }[];
}

interface DosyaSatiri {
  claim_id: string;
  event_date: string | null;
  notification_date: string | null;
  close_date: string | null;
  status: string | null;
}

/**
 * Muallak yeterliligini olcer.
 *
 * `knowledgeDate` cift zamanli suzgectir: gecmis bir tarihte yapilan olcum
 * yeniden uretilebilir.
 */
export async function reserveAdequacy(
  organizationId: string,
  options: { knowledgeDate?: string } = {}
): Promise<ReserveAdequacyResult> {
  await databaseReady;
  const bilgi = options.knowledgeDate ?? new Date().toISOString();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const dosyalar = await transaction.all<DosyaSatiri>(
      `SELECT id AS claim_id, event_date, notification_date, close_date, status
         FROM insurance_claim
        WHERE organization_id = ? AND ingested_at <= ?`,
      [organizationId, bilgi]
    );
    if (dosyalar.length === 0) {
      return {
        closedClaimCount: 0,
        openClaimCount: 0,
        initialReserveMinor: 0,
        ultimatePaidMinor: 0,
        adequacyRatio: null,
        underReservedCount: 0,
        overReservedCount: 0,
        byAccidentYear: []
      };
    }

    /**
     * ILK karsilik: her dosyanin EN ERKEN kaydedilen karsiligi.
     *
     * `superseded_at` suzgeci YOK — ilk karsilik tanimi geregi sonradan
     * kapatilmistir; onu dislamak olcumu imkansiz kilardi.
     */
    const ilkKarsiliklar = await transaction.all<{ claim_id: string; reserve_minor: string | number }>(
      `SELECT r.claim_id, r.reserve_minor
         FROM insurance_claim_reserve r
         JOIN (
           SELECT claim_id, MIN(recorded_at) AS ilk
             FROM insurance_claim_reserve
            WHERE organization_id = ? AND recorded_at <= ?
            GROUP BY claim_id
         ) e ON e.claim_id = r.claim_id AND e.ilk = r.recorded_at
        WHERE r.organization_id = ? AND r.recorded_at <= ?`,
      [organizationId, bilgi, organizationId, bilgi]
    );

    // Nihai odeme: rucu/sovtaj NEGATIF yazildigi icin toplam zaten net.
    const odemeler = await transaction.all<{ claim_id: string; toplam: string | number }>(
      `SELECT claim_id, COALESCE(SUM(amount_minor), 0) AS toplam
         FROM insurance_claim_payment
        WHERE organization_id = ? AND recorded_at <= ?
        GROUP BY claim_id`,
      [organizationId, bilgi]
    );

    const ilkHaritasi = new Map(
      ilkKarsiliklar.map((satir) => [satir.claim_id, Number(satir.reserve_minor ?? 0)])
    );
    const odemeHaritasi = new Map(
      odemeler.map((satir) => [satir.claim_id, Number(satir.toplam ?? 0)])
    );

    let closedClaimCount = 0;
    let openClaimCount = 0;
    let initialReserveMinor = 0;
    let ultimatePaidMinor = 0;
    let underReservedCount = 0;
    let overReservedCount = 0;
    const yilHaritasi = new Map<number, { adet: number; ilk: number; nihai: number }>();

    for (const dosya of dosyalar) {
      // Kapanmamis dosyanin NIHAI tutari yoktur; olcume giremez.
      if (!dosya.close_date) {
        openClaimCount += 1;
        continue;
      }
      const ilk = ilkHaritasi.get(dosya.claim_id);
      const nihai = odemeHaritasi.get(dosya.claim_id) ?? 0;
      // Ilk karsilik kaydi olmayan dosya olculemez.
      if (ilk === undefined) {
        openClaimCount += 1;
        continue;
      }
      // Reddedilen dosyada nihai odeme sifirdir; oran tanimsiz olur.
      if (nihai <= 0) {
        openClaimCount += 1;
        continue;
      }

      closedClaimCount += 1;
      initialReserveMinor += ilk;
      ultimatePaidMinor += nihai;
      if (ilk < nihai) underReservedCount += 1;
      else overReservedCount += 1;

      const tarih = dosya.event_date ?? dosya.notification_date;
      const yil = tarih ? new Date(Date.parse(tarih)).getUTCFullYear() : NaN;
      if (Number.isFinite(yil)) {
        const kayit = yilHaritasi.get(yil) ?? { adet: 0, ilk: 0, nihai: 0 };
        kayit.adet += 1;
        kayit.ilk += ilk;
        kayit.nihai += nihai;
        yilHaritasi.set(yil, kayit);
      }
    }

    return {
      closedClaimCount,
      openClaimCount,
      initialReserveMinor,
      ultimatePaidMinor,
      // Sifira bolme sessizce Infinity uretmez.
      adequacyRatio: ultimatePaidMinor > 0 ? initialReserveMinor / ultimatePaidMinor : null,
      underReservedCount,
      overReservedCount,
      byAccidentYear: [...yilHaritasi.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([year, kayit]) => ({
          year,
          closedClaimCount: kayit.adet,
          initialReserveMinor: kayit.ilk,
          ultimatePaidMinor: kayit.nihai,
          adequacyRatio: kayit.nihai > 0 ? kayit.ilk / kayit.nihai : null
        }))
    };
  });
}
