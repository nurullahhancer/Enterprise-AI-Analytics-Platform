/**
 * HASAR OLAY KRONOLOJISI — point-in-time (YAPILACAK P6).
 *
 * ── INCELEME UZMANI NE GORUR ────────────────────────────────────────────────
 *
 * Bir dosya inceleme kuyruguna dustugunde uzmanin ilk ihtiyaci skor degil,
 * ZAMAN CIZGISIDIR: police ne zaman basladi, zeyil ne zaman yapildi, riziko ne
 * zaman oldu, muallak ne zaman kac katina cikti, odeme ne zaman yapildi.
 *
 * Fraud kaliplari tek tek olaylarda degil, olaylarin SIRASINDA gorunur:
 * "teminat artirildi, dokuz gun sonra riziko, iki hafta sonra limitin %98'i
 * talep edildi" cumlesi bir skordan cok daha ikna edicidir.
 *
 * ── IKI TARIH AYRI GOSTERILIR ───────────────────────────────────────────────
 *
 * Her olay hem `businessDate` (olayin GERCEKLESTIGI an) hem `recordedAt`
 * (bizim OGRENDIGIMIZ an) tasir. Ikisi arasindaki fark tek basina bir
 * sinyaldir: rizikodan 40 gun sonra sisteme giren bir kayit, gec ihbari
 * gosterir.
 *
 * ── KARSILIK DEGISIMI TUTAR DEGIL FARK OLARAK OKUNUR ────────────────────────
 *
 * Muallak zaman serisinde "60.000" tek basina bir sey soylemez; "20.000'den
 * 60.000'e cikti" soyler. Bu yuzden karsilik olaylari ONCEKI degeri ve FARKI
 * da tasir.
 */

import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';

export type ChronologyEventType =
  | 'policy_version'
  | 'coverage'
  | 'premium_transaction'
  | 'claim_opened'
  | 'reserve_change'
  | 'payment'
  | 'claim_closed';

export interface ChronologyEvent {
  type: ChronologyEventType;
  /** Olayin GERCEKLESTIGI tarih. */
  businessDate: string | null;
  /** Olayi OGRENDIGIMIZ an. */
  recordedAt: string | null;
  label: string;
  /** Kurus. Tutarsiz olaylarda `null`. */
  amountMinor?: number | null;
  /** Yalnizca karsilik degisimlerinde. */
  previousAmountMinor?: number | null;
  deltaMinor?: number | null;
  detail?: string | null;
}

export interface ClaimChronology {
  claimKey: string;
  claimNumber: string | null;
  knowledgeDate: string;
  events: ChronologyEvent[];
  /**
   * Riziko ile ihbar arasindaki gun; gec ihbar en sik bakilan olcudur ve
   * kronolojinin basinda gorunmesi gerekir.
   */
  notificationDelayDays: number | null;
}

const GUN_MS = 86_400_000;

function isoyaCevir(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  return String(value);
}

function sirala(a: ChronologyEvent, b: ChronologyEvent): number {
  const ilk = a.businessDate ? Date.parse(a.businessDate) : Number.POSITIVE_INFINITY;
  const ikinci = b.businessDate ? Date.parse(b.businessDate) : Number.POSITIVE_INFINITY;
  if (ilk !== ikinci) return ilk - ikinci;
  // Ayni gunku olaylar: once police, sonra hasar olaylari.
  const oncelik: Record<ChronologyEventType, number> = {
    policy_version: 0,
    coverage: 1,
    premium_transaction: 2,
    claim_opened: 3,
    reserve_change: 4,
    payment: 5,
    claim_closed: 6
  };
  return oncelik[a.type] - oncelik[b.type];
}

/**
 * Tek bir hasar dosyasinin olay kronolojisini uretir.
 *
 * `knowledgeDate` cift zamanli suzgectir: gecmis bir tarihle cagrildiginda
 * kronoloji O GUN bilinen olaylardan olusur. Bir karari savunurken "o gun
 * elimizde bunlar vardi" demenin tek yolu budur.
 */
export async function buildClaimChronology(
  organizationId: string,
  claimKey: string,
  options: { knowledgeDate?: string } = {}
): Promise<ClaimChronology | null> {
  await databaseReady;
  const bilgi = options.knowledgeDate ?? new Date().toISOString();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const hasar = await transaction.get<{
      id: string;
      claim_number: string;
      policy_id: string | null;
      event_date: string | null;
      notification_date: string | null;
      close_date: string | null;
      status: string | null;
      ingested_at: string | Date;
    }>(
      `SELECT id, claim_number, policy_id, event_date, notification_date, close_date, status, ingested_at
         FROM insurance_claim
        WHERE organization_id = ? AND id = ? AND ingested_at <= ?`,
      [organizationId, claimKey, bilgi]
    );
    if (!hasar) return null;

    const events: ChronologyEvent[] = [];

    // ── Police tarafi ─────────────────────────────────────────────────────
    if (hasar.policy_id) {
      const surumler = await transaction.all<{
        endorsement_no: string | null;
        endorsement_type: string | null;
        gross_premium_minor: string | number;
        valid_from: string | null;
        recorded_at: string | Date;
      }>(
        `SELECT endorsement_no, endorsement_type, gross_premium_minor, valid_from, recorded_at
           FROM insurance_policy_version
          WHERE organization_id = ? AND policy_id = ? AND recorded_at <= ?
          ORDER BY valid_from ASC`,
        [organizationId, hasar.policy_id, bilgi]
      );
      for (const surum of surumler) {
        const zeyilMi = Boolean(surum.endorsement_no);
        events.push({
          type: 'policy_version',
          businessDate: surum.valid_from,
          recordedAt: isoyaCevir(surum.recorded_at),
          label: zeyilMi ? `Zeyil (${surum.endorsement_no})` : 'Poliçe düzenlendi',
          amountMinor: Number(surum.gross_premium_minor ?? 0),
          detail: surum.endorsement_type ?? null
        });
      }

      const teminatlar = await transaction.all<{
        coverage_code: string;
        sum_insured_minor: string | number | null;
        deductible_minor: string | number | null;
        valid_from: string | null;
        recorded_at: string | Date;
      }>(
        `SELECT c.coverage_code, c.sum_insured_minor, c.deductible_minor, c.valid_from, c.recorded_at
           FROM insurance_coverage c
           JOIN insurance_policy_version pv ON pv.id = c.policy_version_id
          WHERE c.organization_id = ? AND pv.policy_id = ? AND c.recorded_at <= ?
          ORDER BY c.valid_from ASC`,
        [organizationId, hasar.policy_id, bilgi]
      );
      for (const teminat of teminatlar) {
        events.push({
          type: 'coverage',
          businessDate: teminat.valid_from,
          recordedAt: isoyaCevir(teminat.recorded_at),
          label: `Teminat: ${teminat.coverage_code}`,
          amountMinor: teminat.sum_insured_minor === null ? null : Number(teminat.sum_insured_minor),
          detail:
            teminat.deductible_minor === null
              ? null
              : `Muafiyet: ${Number(teminat.deductible_minor) / 100}`
        });
      }

      const hareketler = await transaction.all<{
        transaction_type: string;
        amount_minor: string | number;
        transaction_date: string;
        recorded_at: string | Date;
      }>(
        `SELECT pt.transaction_type, pt.amount_minor, pt.transaction_date, pt.recorded_at
           FROM insurance_premium_transaction pt
           JOIN insurance_policy_version pv ON pv.id = pt.policy_version_id
          WHERE pt.organization_id = ? AND pv.policy_id = ? AND pt.recorded_at <= ?
          ORDER BY pt.transaction_date ASC`,
        [organizationId, hasar.policy_id, bilgi]
      );
      for (const hareket of hareketler) {
        events.push({
          type: 'premium_transaction',
          businessDate: hareket.transaction_date,
          recordedAt: isoyaCevir(hareket.recorded_at),
          label: hareket.transaction_type === 'collection' ? 'Prim tahsilatı' : 'Prim hareketi',
          amountMinor: Number(hareket.amount_minor ?? 0),
          detail: hareket.transaction_type
        });
      }
    }

    // ── Hasar tarafi ──────────────────────────────────────────────────────
    events.push({
      type: 'claim_opened',
      businessDate: hasar.event_date ?? hasar.notification_date,
      recordedAt: isoyaCevir(hasar.ingested_at),
      label: hasar.event_date ? 'Riziko gerçekleşti' : 'Hasar ihbarı',
      detail: hasar.notification_date ? `İhbar: ${hasar.notification_date}` : null
    });

    /**
     * Karsilik SURUMLERI sirayla okunur ve FARK hesaplanir.
     *
     * `superseded_at` suzgeci YOK: kapatilmis surumler de kronolojinin
     * parcasidir — "20.000'den 60.000'e cikti" cumlesi ancak eski surum
     * gorulerek kurulabilir.
     */
    const karsiliklar = await transaction.all<{
      reserve_minor: string | number;
      reserve_type: string;
      valid_from: string | null;
      recorded_at: string | Date;
    }>(
      `SELECT reserve_minor, reserve_type, valid_from, recorded_at
         FROM insurance_claim_reserve
        WHERE organization_id = ? AND claim_id = ? AND recorded_at <= ?
        ORDER BY recorded_at ASC`,
      [organizationId, claimKey, bilgi]
    );
    const oncekiTure: Record<string, number> = {};
    for (const karsilik of karsiliklar) {
      const tur = karsilik.reserve_type ?? 'case';
      const tutar = Number(karsilik.reserve_minor ?? 0);
      const onceki = oncekiTure[tur];
      events.push({
        type: 'reserve_change',
        businessDate: karsilik.valid_from,
        recordedAt: isoyaCevir(karsilik.recorded_at),
        label: tur === 'ibnr' ? 'IBNR karşılığı' : 'Muallak karşılığı',
        amountMinor: tutar,
        previousAmountMinor: onceki ?? null,
        deltaMinor: onceki === undefined ? null : tutar - onceki,
        detail: tur
      });
      oncekiTure[tur] = tutar;
    }

    const odemeler = await transaction.all<{
      amount_minor: string | number;
      payment_type: string;
      payment_date: string;
      recorded_at: string | Date;
    }>(
      `SELECT amount_minor, payment_type, payment_date, recorded_at
         FROM insurance_claim_payment
        WHERE organization_id = ? AND claim_id = ? AND recorded_at <= ?
        ORDER BY payment_date ASC`,
      [organizationId, claimKey, bilgi]
    );
    for (const odeme of odemeler) {
      const tutar = Number(odeme.amount_minor ?? 0);
      events.push({
        type: 'payment',
        businessDate: odeme.payment_date,
        recordedAt: isoyaCevir(odeme.recorded_at),
        // Sovtaj/rucu GIREN paradir ve negatif yazilir; etiket bunu soyler.
        label: tutar < 0 ? 'Tahsilat (sovtaj/rücu)' : 'Hasar ödemesi',
        amountMinor: tutar,
        detail: odeme.payment_type
      });
    }

    if (hasar.close_date) {
      events.push({
        type: 'claim_closed',
        businessDate: hasar.close_date,
        recordedAt: null,
        label: 'Dosya kapandı',
        detail: hasar.status ?? null
      });
    }

    events.sort(sirala);

    let notificationDelayDays: number | null = null;
    if (hasar.event_date && hasar.notification_date) {
      const riziko = Date.parse(hasar.event_date);
      const ihbar = Date.parse(hasar.notification_date);
      if (Number.isFinite(riziko) && Number.isFinite(ihbar)) {
        notificationDelayDays = Math.round((ihbar - riziko) / GUN_MS);
      }
    }

    return {
      claimKey,
      claimNumber: hasar.claim_number ?? null,
      knowledgeDate: bilgi,
      events,
      notificationDelayDays
    };
  });
}
