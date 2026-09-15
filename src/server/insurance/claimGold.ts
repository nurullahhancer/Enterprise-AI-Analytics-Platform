/**
 * HASAR GOLD VERI URUNU — kanonik tablolardan `ClaimFacts` (YAPILACAK P6).
 *
 * ── BU KATMAN OLMADAN KURAL MOTORU OLU ──────────────────────────────────────
 *
 * `fraudRules.ts` ve `decisionEngine.ts` saf hesaptir; veriyi kendileri
 * bulmazlar. Bu modul olmadan motor yalnizca ELLE beslenen veriyle calisir —
 * yani P4'te duzeltilen "olu katman" hatasinin tekrari olurdu.
 *
 * ── NEDEN "GOLD" ────────────────────────────────────────────────────────────
 *
 * Kanonik tablolar HAM gercekleri tutar: police surumleri, karsilik zaman
 * serisi, odeme defteri. Kural motorunun ihtiyaci olan sey ham veri degil,
 * dosya basina TEK SATIR halinde toplanmis, karara hazir gerceklerdir:
 * "bu dosyanin primi tahsil edildi mi", "bu sigortalinin son 12 ayda kac
 * hasari var".
 *
 * O toplama isi burada yapilir ve tek yerde yapilir; her kural kendi
 * sorgusunu yazsaydi ayni sayi farkli kurallarda farkli cikardi.
 *
 * ── POINT-IN-TIME ───────────────────────────────────────────────────────────
 *
 * `knowledgeDate` cift zamanli suzgectir: "bu tarihte bildiklerimizle bu dosya
 * neye benziyordu". Gecmis bir karari yeniden uretmek icin ZORUNLUDUR —
 * bugunku veriyle degerlendirip "o gun de boyle karar vermistik" demek
 * yanlis olurdu.
 *
 * ── N+1 SORGU YOK ───────────────────────────────────────────────────────────
 *
 * Dosya basina sorgu atmak yerine kiracının tum kayitlari BIR KEZ okunur ve
 * toplama bellekte yapilir. Onbinlerce dosyada dosya basina 6 sorgu,
 * calistirilamaz bir maliyet olurdu.
 */

import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';
import { CLOSED_CLAIM_STATUSES, normalizeClaimStatus } from './codeLists';
import type { ClaimFacts } from './fraudRules';

const GUN_MS = 86_400_000;

interface HasarSatiri {
  id: string;
  claim_number: string;
  policy_id: string | null;
  branch_code: string | null;
  event_date: string | null;
  notification_date: string | null;
  close_date: string | null;
  status: string | null;
}

interface PoliceSurumSatiri {
  policy_id: string;
  gross_premium_minor: string | number;
  valid_from: string | null;
  valid_to: string | null;
  endorsement_no: string | null;
}

interface TutarSatiri {
  anahtar: string;
  toplam: string | number;
}

function yil(tarih: string | null): number | null {
  if (!tarih) return null;
  const zaman = Date.parse(tarih);
  return Number.isFinite(zaman) ? zaman : null;
}

/**
 * Kiracının tum hasar dosyalarini karara hazir `ClaimFacts` olarak uretir.
 *
 * `knowledgeDate` verilmezse BUGUNKU bilgi kullanilir.
 */
export async function buildClaimFacts(
  organizationId: string,
  options: { knowledgeDate?: string } = {}
): Promise<ClaimFacts[]> {
  await databaseReady;
  const bilgiTarihi = options.knowledgeDate ?? new Date().toISOString();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const hasarlar = await transaction.all<HasarSatiri>(
      `SELECT id, claim_number, policy_id, branch_code, event_date, notification_date, close_date, status
         FROM insurance_claim
        WHERE organization_id = ? AND ingested_at <= ?
        ORDER BY id`,
      [organizationId, bilgiTarihi]
    );
    if (hasarlar.length === 0) return [];

    // Police surumleri: o bilgi tarihinde GECERLI olanlar.
    const surumler = await transaction.all<PoliceSurumSatiri>(
      `SELECT policy_id, gross_premium_minor, valid_from, valid_to, endorsement_no
         FROM insurance_policy_version
        WHERE organization_id = ?
          AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, bilgiTarihi, bilgiTarihi]
    );

    // Teminat bedeli: police surumu uzerinden, en yuksek bedel alinir.
    const bedeller = await transaction.all<TutarSatiri>(
      `SELECT pv.policy_id AS anahtar, COALESCE(MAX(c.sum_insured_minor), 0) AS toplam
         FROM insurance_coverage c
         JOIN insurance_policy_version pv ON pv.id = c.policy_version_id
        WHERE c.organization_id = ?
          AND c.recorded_at <= ?
          AND (c.superseded_at IS NULL OR c.superseded_at > ?)
        GROUP BY pv.policy_id`,
      [organizationId, bilgiTarihi, bilgiTarihi]
    );

    const tahsilatlar = await transaction.all<TutarSatiri>(
      `SELECT pv.policy_id AS anahtar, COALESCE(SUM(pt.amount_minor), 0) AS toplam
         FROM insurance_premium_transaction pt
         JOIN insurance_policy_version pv ON pv.id = pt.policy_version_id
        WHERE pt.organization_id = ? AND pt.transaction_type = 'collection' AND pt.recorded_at <= ?
        GROUP BY pv.policy_id`,
      [organizationId, bilgiTarihi]
    );

    const odemeler = await transaction.all<TutarSatiri>(
      `SELECT claim_id AS anahtar, COALESCE(SUM(amount_minor), 0) AS toplam
         FROM insurance_claim_payment
        WHERE organization_id = ? AND recorded_at <= ?
        GROUP BY claim_id`,
      [organizationId, bilgiTarihi]
    );

    const karsiliklar = await transaction.all<TutarSatiri>(
      `SELECT claim_id AS anahtar, COALESCE(SUM(reserve_minor), 0) AS toplam
         FROM insurance_claim_reserve
        WHERE organization_id = ?
          AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)
        GROUP BY claim_id`,
      [organizationId, bilgiTarihi, bilgiTarihi]
    );

    // Policenin sigortalisi: ayni kisinin farkli policelerdeki hasarlarini
    // birlestirmek icin. Taraf yoksa police kimligine duşulur.
    const policeler = await transaction.all<{ id: string; insured_party_id: string | null }>(
      'SELECT id, insured_party_id FROM insurance_policy WHERE organization_id = ?',
      [organizationId]
    );

    const sayisal = (satirlar: TutarSatiri[]): Map<string, number> =>
      new Map(satirlar.map((satir) => [satir.anahtar, Number(satir.toplam ?? 0)]));

    const bedelHaritasi = sayisal(bedeller);
    const tahsilatHaritasi = sayisal(tahsilatlar);
    const odemeHaritasi = sayisal(odemeler);
    const karsilikHaritasi = sayisal(karsiliklar);
    const tarafHaritasi = new Map(policeler.map((p) => [p.id, p.insured_party_id]));

    /**
     * Police basina: yazilan prim toplami, ilk baslangic ve SON ZEYIL tarihi.
     *
     * Son zeyil, ilk surumden FARKLI bir `valid_from` tasiyan en son surumdur;
     * ilk surumu "zeyil" saymak R05'i her policede tetiklerdi.
     */
    const policeOzeti = new Map<
      string,
      { prim: number; baslangic: string | null; bitis: string | null; sonZeyil: string | null }
    >();
    for (const surum of surumler) {
      const mevcut = policeOzeti.get(surum.policy_id) ?? {
        prim: 0,
        baslangic: null,
        bitis: null,
        sonZeyil: null
      };
      mevcut.prim += Number(surum.gross_premium_minor ?? 0);

      const bas = yil(surum.valid_from);
      if (bas !== null && (mevcut.baslangic === null || bas < yil(mevcut.baslangic)!)) {
        mevcut.baslangic = surum.valid_from;
      }
      const bit = yil(surum.valid_to);
      if (bit !== null && (mevcut.bitis === null || bit > yil(mevcut.bitis)!)) {
        mevcut.bitis = surum.valid_to;
      }
      // Zeyil numarasi olan surumlerin en gec baslangici.
      if (surum.endorsement_no && bas !== null) {
        if (mevcut.sonZeyil === null || bas > yil(mevcut.sonZeyil)!) mevcut.sonZeyil = surum.valid_from;
      }
      policeOzeti.set(surum.policy_id, mevcut);
    }

    /** Sigortali bazinda hasar tarihleri; frekans buradan hesaplanir. */
    const tarafHasarlari = new Map<string, number[]>();
    for (const hasar of hasarlar) {
      const taraf = (hasar.policy_id && tarafHaritasi.get(hasar.policy_id)) || hasar.policy_id;
      if (!taraf) continue;
      const zaman = yil(hasar.event_date ?? hasar.notification_date);
      if (zaman === null) continue;
      const liste = tarafHasarlari.get(taraf) ?? [];
      liste.push(zaman);
      tarafHasarlari.set(taraf, liste);
    }

    return hasarlar.map((hasar) => {
      const ozet = hasar.policy_id ? policeOzeti.get(hasar.policy_id) : undefined;
      const odenen = odemeHaritasi.get(hasar.id) ?? 0;
      const karsilik = karsilikHaritasi.get(hasar.id) ?? 0;
      const gerceklesmis = odenen + karsilik;

      const durum = hasar.status ? normalizeClaimStatus(hasar.status).status : 'unknown';
      /**
       * "Yeniden acildi" durumu kapanis tarihinden BAGIMSIZ okunur: kapanis
       * tarihi dolu kalmis olabilir ve yalnizca tarihe bakmak yanlis sonuc
       * verirdi (ayni ayrim `insuranceBreakdown` icinde de yapiliyor).
       */
      const yenidenAcildi =
        durum === 'reopened' ? true : hasar.close_date ? CLOSED_CLAIM_STATUSES.has(durum) === false : false;

      // Son 12 ay: bu dosyanin riziko tarihinden GERIYE dogru.
      const referans = yil(hasar.event_date ?? hasar.notification_date);
      const taraf = (hasar.policy_id && tarafHaritasi.get(hasar.policy_id)) || hasar.policy_id;
      let frekans: number | null = null;
      if (referans !== null && taraf) {
        const tarihler = tarafHasarlari.get(taraf) ?? [];
        frekans = tarihler.filter(
          (zaman) => zaman <= referans && referans - zaman <= 365 * GUN_MS
        ).length;
      }

      const bedel = hasar.policy_id ? bedelHaritasi.get(hasar.policy_id) : undefined;
      const tahsilat = hasar.policy_id ? tahsilatHaritasi.get(hasar.policy_id) : undefined;

      return {
        // Hasar NUMARASI degil kimligi kullanilir: karar zarfi disariya
        // cikabilir ve numara is bilgisidir.
        claimKey: hasar.id,
        branchCode: hasar.branch_code,
        policyStartDate: ozet?.baslangic ?? null,
        policyEndDate: ozet?.bitis ?? null,
        eventDate: hasar.event_date,
        notificationDate: hasar.notification_date,
        claimAmountMinor: gerceklesmis > 0 ? gerceklesmis : null,
        sumInsuredMinor: bedel && bedel > 0 ? bedel : null,
        grossPremiumMinor: ozet && ozet.prim > 0 ? ozet.prim : null,
        // Tahsilat kaydi HIC yoksa `null` (bilinmiyor); kaydi olup sifirsa 0.
        collectedPremiumMinor: tahsilat === undefined ? null : tahsilat,
        claimCountLast12Months: frekans,
        lastEndorsementDate: ozet?.sonZeyil ?? null,
        reopened: yenidenAcildi,
        claimStatus: durum
      } satisfies ClaimFacts;
    });
  });
}
