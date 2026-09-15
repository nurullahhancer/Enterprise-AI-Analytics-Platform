/**
 * HASAR GELISIM UCGENI — kaza yili × gelisim yili.
 *
 * ── AKTUERIN EN COK BAKTIGI TABLO ───────────────────────────────────────────
 *
 * Bir hasar dosyasi acildigi yil kapanmaz. 2023'te olan bir trafik hasari
 * 2025'te hala odeme uretebilir. Ucgen bunu gosterir:
 *
 *      kaza yili │ gel.0    gel.1    gel.2
 *      ──────────┼──────────────────────────
 *      2023      │  100      140      150
 *      2024      │  120      165       —
 *      2025      │  130       —        —
 *
 * Sag alt UCGEN BOSTUR cunku o gelisim donemleri HENUZ YASANMADI. IBNR
 * tahmini (gerceklesmis ama raporlanmamis hasar) bu bosluğun doldurulmasidir
 * ve Chain-Ladder'in girdisi tam olarak bu tablodur.
 *
 * ── KAZA YILI NEDEN IHBAR YILI DEGIL ────────────────────────────────────────
 *
 * Kohort RIZIKO tarihine (`event_date`) gore kurulur. Aralik 2025'te olan,
 * Ocak 2026'da ihbar edilen hasar 2025 kaza yilina aittir; onu 2026'ya koymak
 * gec ihbarlari yanlis yila tasir ve ucgenin GELISIM DESENINI bozar — ki
 * ucgenin tum amaci o deseni olcmektir.
 *
 * Riziko tarihi yoksa ihbar tarihine DUSULEBILIR ama bu sessizce yapilmaz:
 * `basis` alani hangi temelin kullanildigini soyler. Ikisi farkli tablolardir
 * ve ayni ada sahip olmamalidirlar.
 *
 * ── NEDEN IBNR SAYISI URETILMEZ ─────────────────────────────────────────────
 *
 * Ham gelisim faktorleri (link ratio) MEKANIKTIR ve hesaplanir. Ama nihai
 * IBNR, faktor SECIMI gerektirir: hangi yillar ortalamaya girer, aykiri yil
 * dislanir mi, kuyruk faktoru ne olur. Bunlar aktueryal YARGIDIR ve sirketin
 * sorumlulugundadir. Otomatik bir IBNR sayisi uretip "hesaplandi" demek,
 * imzalanamayacak bir rakami imzalanmis gibi sunmak olurdu.
 *
 * Bu modul aktuere CALISMA MALZEMESINI verir, yargisinin yerine gecmez.
 */

import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';
import type { IsoTimestamp } from './canonicalStore';

/** Kohortun hangi tarihe gore kuruldugu. */
export type TriangleBasis = 'accident_year' | 'reporting_year';

/** Ucgenin neyi biriktirdigi. */
export type TriangleMeasure = 'paid' | 'incurred';

export interface TriangleRow {
  /** Kaza (veya ihbar) yili. */
  cohort: number;
  /**
   * Gelisim yiline gore KUMULATIF tutar (kurus).
   *
   * Dizinin `n`. elemani `cohort + n` yilinin SONU itibariyle birikmis
   * tutardir. Henuz yasanmamis gelisim donemleri icin `null` doner — sifir
   * DEGIL, cunku "odeme olmadi" ile "o yil daha gelmedi" ayri seylerdir.
   */
  cumulative: (number | null)[];
  /** Bu kohorttaki benzersiz hasar dosyasi sayisi. */
  claimCount: number;
}

export interface DevelopmentTriangle {
  basis: TriangleBasis;
  measure: TriangleMeasure;
  /** En eskiden en yeniye kohortlar. */
  rows: TriangleRow[];
  /** Ucgenin sag sinirini belirleyen degerleme yili. */
  valuationYear: number;
  /**
   * Kolondan kolona HAM gelisim faktorleri (hacim agirlikli).
   *
   * `factors[n]` = gel.(n+1) toplami ÷ gel.(n) toplami, YALNIZCA iki donemi de
   * dolu olan kohortlar uzerinden. Bunlar SECILMEMIS faktorlerdir; IBNR icin
   * dogrudan kullanilmazlar (bkz. dosya basligi).
   */
  rawLinkRatios: (number | null)[];
  /** Riziko/ihbar tarihi okunamadigi icin ucgene GIRMEYEN dosya sayisi. */
  excludedClaims: number;
  /** Kohort temeli neden bu secildi. */
  basisReason: string;
}

interface HareketSatiri {
  claim_id: string;
  event_date: string | null;
  notification_date: string | null;
  tutar: string | number;
  hareket_tarihi: string | null;
}

function yil(tarih: string | null): number | null {
  if (!tarih) return null;
  const zaman = Date.parse(tarih);
  if (!Number.isFinite(zaman)) return null;
  return new Date(zaman).getUTCFullYear();
}

/**
 * Gelisim ucgenini uretir.
 *
 * `measure`:
 *   `paid`     odenen tazminat hareketleri (Chain-Ladder'in klasik girdisi)
 *   `incurred` odenen + o donemde gecerli muallak karsiligi
 *
 * `knowledgeDate` cift zamanli suzgectir: "bu tarihte bildiklerimizle ucgen
 * neye benziyordu". Verilmezse bugunku bilgi kullanilir.
 */
export async function developmentTriangle(
  organizationId: string,
  options: {
    measure?: TriangleMeasure;
    knowledgeDate?: IsoTimestamp;
    valuationYear?: number;
  } = {}
): Promise<DevelopmentTriangle> {
  await databaseReady;

  const measure = options.measure ?? 'paid';
  const knowledgeDate = options.knowledgeDate ?? new Date().toISOString();
  const valuationYear = options.valuationYear ?? new Date().getUTCFullYear();

  return database.tenantTransaction(organizationId, async (transaction) => {
    /**
     * Odeme hareketleri. `payment_date` hareketin GERCEKLESTIGI tarihtir ve
     * gelisim donemini O belirler; `recorded_at` yalnizca bilgi suzgecidir.
     */
    const odemeler = await transaction.all<HareketSatiri>(
      `SELECT p.claim_id            AS claim_id,
              c.event_date          AS event_date,
              c.notification_date   AS notification_date,
              p.amount_minor        AS tutar,
              p.payment_date        AS hareket_tarihi
         FROM insurance_claim_payment p
         JOIN insurance_claim c ON c.id = p.claim_id
        WHERE p.organization_id = ? AND p.recorded_at <= ?`,
      [organizationId, knowledgeDate]
    );

    const karsiliklar =
      measure === 'incurred'
        ? await transaction.all<HareketSatiri>(
            `SELECT r.claim_id          AS claim_id,
                    c.event_date        AS event_date,
                    c.notification_date AS notification_date,
                    r.reserve_minor     AS tutar,
                    r.valid_from        AS hareket_tarihi
               FROM insurance_claim_reserve r
               JOIN insurance_claim c ON c.id = r.claim_id
              WHERE r.organization_id = ?
                AND r.recorded_at <= ?
                AND (r.superseded_at IS NULL OR r.superseded_at > ?)`,
            [organizationId, knowledgeDate, knowledgeDate]
          )
        : [];

    const hareketler = [...odemeler, ...karsiliklar];

    // Kohort temeli: riziko tarihi VARSA o kullanilir. Yoksa ihbar tarihine
    // dusulur ve bu RAPORLANIR; sessizce yer degistirmez.
    const rizikoOlan = hareketler.filter((h) => yil(h.event_date) !== null).length;
    const basis: TriangleBasis = rizikoOlan > 0 ? 'accident_year' : 'reporting_year';
    const basisReason =
      basis === 'accident_year'
        ? 'Riziko tarihi eşlendiği için kohortlar kaza yılına göre kuruldu.'
        : 'Riziko tarihi bulunamadı; kohortlar İHBAR yılına göre kuruldu. Bu farklı bir tablodur: geç ihbarlar kendi kaza yılına değil ihbar yılına düşer.';

    const kohortlar = new Map<number, { kumulatif: Map<number, number>; hasarlar: Set<string> }>();
    let excludedClaims = 0;
    const dislanan = new Set<string>();

    for (const hareket of hareketler) {
      const kohortYili = basis === 'accident_year' ? yil(hareket.event_date) : yil(hareket.notification_date);
      const hareketYili = yil(hareket.hareket_tarihi);
      if (kohortYili === null || hareketYili === null) {
        dislanan.add(hareket.claim_id);
        continue;
      }
      // Hareket kohorttan ONCE olamaz; olursa veri hatasidir ve sayilir.
      const gelisim = hareketYili - kohortYili;
      if (gelisim < 0) {
        dislanan.add(hareket.claim_id);
        continue;
      }

      let kohort = kohortlar.get(kohortYili);
      if (!kohort) {
        kohort = { kumulatif: new Map(), hasarlar: new Set() };
        kohortlar.set(kohortYili, kohort);
      }
      kohort.hasarlar.add(hareket.claim_id);
      kohort.kumulatif.set(gelisim, (kohort.kumulatif.get(gelisim) ?? 0) + Number(hareket.tutar ?? 0));
    }
    excludedClaims = dislanan.size;

    const kohortYillari = [...kohortlar.keys()].sort((a, b) => a - b);
    const enFazlaGelisim = kohortYillari.length > 0 ? valuationYear - kohortYillari[0] : 0;

    const rows: TriangleRow[] = kohortYillari.map((kohortYili) => {
      const kohort = kohortlar.get(kohortYili)!;
      const cumulative: (number | null)[] = [];
      let birikim = 0;
      for (let gelisim = 0; gelisim <= enFazlaGelisim; gelisim += 1) {
        // Bu gelisim donemi HENUZ YASANMADIYSA hucre `null` kalir. Sifir
        // yazmak "odeme cikmadi" demek olurdu ve faktorleri bozardi.
        if (kohortYili + gelisim > valuationYear) {
          cumulative.push(null);
          continue;
        }
        birikim += kohort.kumulatif.get(gelisim) ?? 0;
        cumulative.push(birikim);
      }
      return { cohort: kohortYili, cumulative, claimCount: kohort.hasarlar.size };
    });

    return {
      basis,
      measure,
      rows,
      valuationYear,
      rawLinkRatios: hamGelisimFaktorleri(rows),
      excludedClaims,
      basisReason
    };
  });
}

/**
 * Hacim agirlikli HAM gelisim faktorleri.
 *
 * Yalnizca HEM `n` HEM `n+1` donemi dolu olan kohortlar paya ve paydaya
 * girer; aksi halde eksik bir satir faktoru asagi ceker. Payda sifirsa faktor
 * `null` doner — sonsuz bir faktor uretmek yerine hesaplanamadigi soylenir.
 *
 * Bunlar SECILMEMIS faktorlerdir. IBNR icin faktor secimi aktueryal yargidir
 * ve bu modul onu yapmaz.
 */
export function hamGelisimFaktorleri(rows: TriangleRow[]): (number | null)[] {
  if (rows.length === 0) return [];
  const donemSayisi = Math.max(...rows.map((row) => row.cumulative.length));
  const faktorler: (number | null)[] = [];

  for (let n = 0; n + 1 < donemSayisi; n += 1) {
    let pay = 0;
    let payda = 0;
    for (const row of rows) {
      const simdiki = row.cumulative[n];
      const sonraki = row.cumulative[n + 1];
      if (simdiki === null || simdiki === undefined) continue;
      if (sonraki === null || sonraki === undefined) continue;
      payda += simdiki;
      pay += sonraki;
    }
    faktorler.push(payda > 0 ? pay / payda : null);
  }
  return faktorler;
}
