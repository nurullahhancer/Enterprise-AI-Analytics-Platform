/**
 * SIGORTA KANONIK DEPOSU — cift zamanli yazma ve "o gun nasil biliyorduk"
 * sorgusu.
 *
 * ── BU MODULUN VAR OLMA SEBEBI ──────────────────────────────────────────────
 *
 * Tablolari kurmak tek basina bir sey ifade etmez; onlari CSV'den yeniden
 * hesaplamaktan farkli kilan sey `asOf` sorgusudur.
 *
 * Somut senaryo — her sigorta sirketinde her yil yasanir:
 *
 *   1. Aralik 2025'te bir hasar ihbar edilir, muallak 20.000 TL konur.
 *   2. Ocak 2026'da aktuer yil sonu raporunu yazar: hasar/prim %20.
 *   3. Subat 2026'da eksper raporu gelir, muallak 60.000 TL'ye cikarilir.
 *   4. Mart 2026'da denetci Ocak raporunu sorar.
 *
 * Tek zaman eksenli bir sistemde 4. adimda %60 gorunur ve Ocak'ta raporlanan
 * %20 GERI GETIRILEMEZ. Rapor "yanlisti" gibi durur; oysa yanlis degildi, o
 * gunku bilgiyle dogruydu. Bu modul iki sayiyi da uretir ve ikisinin de
 * dogru oldugunu gosterir.
 *
 * ── KURAL: DUZELTME SILMEZ ──────────────────────────────────────────────────
 *
 * Karsilik veya prim guncellemesi UPDATE degildir. Eski satir
 * `superseded_at` ile kapatilir, yeni satir yazilir. `asOf` sorgusu su iki
 * kosulu arar:
 *
 *   recorded_at   <= asOf                       (o tarihte biliniyordu)
 *   superseded_at IS NULL OR superseded_at > asOf  (o tarihte hala gecerliydi)
 */

import crypto from 'node:crypto';
import { database, QueryExecutor } from '../../lib/database';
import { databaseReady } from '../../lib/db';

/** ISO 8601 zaman damgasi. */
export type IsoTimestamp = string;

export interface PolicyVersionInput {
  policyNumber: string;
  branchCode?: string | null;
  /** Kurus. Ondalikli tutar KABUL EDILMEZ; cagiran taraf cevirir. */
  grossPremiumMinor: number;
  currency?: string;
  channel?: string | null;
  endorsementNo?: string | null;
  endorsementType?: string;
  /** Police BASLANGIC tarihi. Kazanilmis prim gun esasli buradan hesaplanir. */
  validFrom: string;
  /** Police BITIS tarihi. Yoksa kazanilmis prim HESAPLANAMAZ, tahmin edilmez. */
  validTo?: string | null;
  /** Bu bilginin OGRENILDIGI an. Testler ve geri yuklemeler icin verilebilir. */
  recordedAt?: IsoTimestamp;
  sourceSystem?: string | null;
  sourceRef?: string | null;
}

export interface ClaimReserveInput {
  claimNumber: string;
  policyNumber?: string | null;
  branchCode?: string | null;
  /** Kurus. */
  reserveMinor: number;
  reserveType?: string;
  currency?: string;
  validFrom: string;
  validTo?: string | null;
  recordedAt?: IsoTimestamp;
  eventDate?: string | null;
  notificationDate?: string | null;
  /** Dosyanin kapandigi tarih; muallak yeterliligi bunu gerektirir. */
  closeDate?: string | null;
  status?: string | null;
  sourceSystem?: string | null;
  sourceRef?: string | null;
}

export interface ClaimPaymentInput {
  claimNumber: string;
  /** Kurus. Sovtaj/rucu NEGATIF yazilir. */
  amountMinor: number;
  paymentType?: string;
  currency?: string;
  paymentDate: string;
  recordedAt?: IsoTimestamp;
  sourceSystem?: string | null;
  sourceRef?: string | null;
}

export interface ReinsuranceCessionInput {
  policyNumber?: string | null;
  claimNumber?: string | null;
  treatyCode?: string | null;
  cessionType?: string;
  /** Kurus. Reasurore DEVREDILEN prim. */
  cededPremiumMinor?: number;
  /** Kurus. Reasurorun ustlendigi hasar. */
  cededClaimMinor?: number;
  /** Saklama payi orani (0-1). Konservasyon. */
  retentionRatio?: number | null;
  currency?: string;
  validFrom: string;
  validTo?: string | null;
  recordedAt?: IsoTimestamp;
  sourceSystem?: string | null;
  sourceRef?: string | null;
}

function kimlik(): string {
  return crypto.randomUUID();
}

function simdi(): IsoTimestamp {
  return new Date().toISOString();
}

/**
 * Tutarin kurus (tamsayi) oldugunu ZORLAR.
 *
 * Ondalikli bir deger sessizce yuvarlanirsa mutabakat kurus kurus kayar ve
 * hata ancak muhasebe karsilastirmasinda, aylar sonra fark edilir.
 */
function kurusDogrula(value: number, alan: string): number {
  if (!Number.isInteger(value)) {
    throw new Error(`${alan} kuruş (tamsayı) olmalıdır; ondalıklı değer alındı: ${value}`);
  }
  return value;
}

/**
 * Bu kaynak satiri DAHA ONCE yazildi mi?
 *
 * Ayni dosyanin iki kez yuklenmesi primi IKIYE KATLAMAMALIDIR. `source_ref`
 * kaynak satirin ICERIK ozetidir (bkz. `ingestion.ts`): satir degismediyse ozet
 * ayni kalir ve kayit atlanir; prim veya karsilik degistiyse ozet degisir ve
 * cift zamanli YENI SURUM yazilir — ki dogru davranis budur.
 *
 * Yarisa karsi tek basina yeterli DEGILDIR; asil garanti goc 3'teki benzersiz
 * indekstir. Bu kontrol yalnizca gereksiz supersede/insert ciftini onler.
 */
async function kaynakSatiriVar(
  transaction: QueryExecutor,
  tablo: string,
  organizationId: string,
  sourceRef: string | null | undefined
): Promise<string | null> {
  if (!sourceRef) return null;
  const satir = await transaction.get<{ id: string }>(
    `SELECT id FROM ${tablo} WHERE organization_id = ? AND source_ref = ?`,
    [organizationId, sourceRef]
  );
  return satir?.id ?? null;
}

async function policeKimligiBul(
  transaction: QueryExecutor,
  organizationId: string,
  policyNumber: string,
  branchCode: string | null,
  sourceSystem: string | null,
  sourceRef: string | null
): Promise<string> {
  const mevcut = await transaction.get<{ id: string }>(
    'SELECT id FROM insurance_policy WHERE organization_id = ? AND policy_number = ?',
    [organizationId, policyNumber]
  );
  if (mevcut?.id) return mevcut.id;

  const id = kimlik();
  await transaction.run(
    `INSERT INTO insurance_policy (id, organization_id, policy_number, branch_code, source_system, source_ref)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, organizationId, policyNumber, branchCode, sourceSystem, sourceRef]
  );
  return id;
}

/**
 * Hasar kimligini bulur; yoksa olusturur.
 *
 * `ingested_at` CAGIRANIN bildirdigi ogrenme anindan yazilir, veritabani
 * varsayilanindan DEGIL.
 *
 * Olculdu: varsayilan kullanildiginda gecmise donuk bir yukleme tum dosyalari
 * "bugun ogrendik" diye damgaliyordu ve point-in-time kronoloji sorgusu
 * (`ingested_at <= knowledgeDate`) gecmis bir tarihte HICBIR dosya
 * dondurmuyordu — yani "o gun ne biliyorduk" sorusu cevapsiz kaliyordu.
 */
async function hasarKimligiBul(
  transaction: QueryExecutor,
  organizationId: string,
  girdi: ClaimReserveInput | ClaimPaymentInput,
  policyId: string | null,
  kayitAni?: IsoTimestamp
): Promise<string> {
  const mevcut = await transaction.get<{ id: string }>(
    'SELECT id FROM insurance_claim WHERE organization_id = ? AND claim_number = ?',
    [organizationId, girdi.claimNumber]
  );
  if (mevcut?.id) return mevcut.id;

  const rezerv = girdi as ClaimReserveInput;
  const id = kimlik();
  await transaction.run(
    `INSERT INTO insurance_claim
       (id, organization_id, claim_number, policy_id, branch_code, event_date, notification_date, close_date, status, source_system, source_ref, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      organizationId,
      girdi.claimNumber,
      policyId,
      rezerv.branchCode ?? null,
      rezerv.eventDate ?? null,
      rezerv.notificationDate ?? null,
      // Kapanis tarihi YAZILMAZSA muallak yeterliligi hicbir dosya olcemez:
      // her dosya "acik" gorunur. Olculdu: 85 dosyanin 85'i olculemedi.
      rezerv.closeDate ?? null,
      rezerv.status ?? null,
      girdi.sourceSystem ?? null,
      girdi.sourceRef ?? null,
      kayitAni ?? simdi()
    ]
  );
  return id;
}

/**
 * Police surumu yazar. Ayni policenin acik surumu varsa KAPATIR.
 *
 * Zeyil geldiginde eski surum silinmez: eski rapor onu gormeye devam
 * etmelidir.
 */
export async function recordPolicyVersion(
  organizationId: string,
  girdi: PolicyVersionInput
): Promise<string> {
  await databaseReady;
  kurusDogrula(girdi.grossPremiumMinor, 'grossPremiumMinor');
  const kayitAni = girdi.recordedAt ?? simdi();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const zatenVar = await kaynakSatiriVar(
      transaction,
      'insurance_policy_version',
      organizationId,
      girdi.sourceRef
    );
    if (zatenVar) return zatenVar;

    const policyId = await policeKimligiBul(
      transaction,
      organizationId,
      girdi.policyNumber,
      girdi.branchCode ?? null,
      girdi.sourceSystem ?? null,
      girdi.sourceRef ?? null
    );

    await transaction.run(
      `UPDATE insurance_policy_version
          SET superseded_at = ?
        WHERE organization_id = ? AND policy_id = ? AND superseded_at IS NULL`,
      [kayitAni, organizationId, policyId]
    );

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_policy_version
         (id, organization_id, policy_id, endorsement_no, endorsement_type, channel, currency,
          gross_premium_minor, valid_from, valid_to, recorded_at, source_system, source_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        policyId,
        girdi.endorsementNo ?? null,
        girdi.endorsementType ?? 'new',
        girdi.channel ?? null,
        girdi.currency ?? 'TRY',
        girdi.grossPremiumMinor,
        girdi.validFrom,
        girdi.validTo ?? null,
        kayitAni,
        girdi.sourceSystem ?? null,
        girdi.sourceRef ?? null
      ]
    );
    return id;
  });
}

/**
 * Muallak karsiligi yazar. Ayni hasarin ayni turdeki acik karsiligini KAPATIR.
 *
 * Karsilik turleri (`case` / `ibnr` / `expense`) birbirini kapatmaz: dosya
 * bazli karsiligin guncellenmesi IBNR'i gecersiz kilmaz.
 */
export async function recordClaimReserve(
  organizationId: string,
  girdi: ClaimReserveInput
): Promise<string> {
  await databaseReady;
  kurusDogrula(girdi.reserveMinor, 'reserveMinor');
  const kayitAni = girdi.recordedAt ?? simdi();
  const tur = girdi.reserveType ?? 'case';

  return database.tenantTransaction(organizationId, async (transaction) => {
    const zatenVar = await kaynakSatiriVar(
      transaction,
      'insurance_claim_reserve',
      organizationId,
      girdi.sourceRef
    );
    if (zatenVar) return zatenVar;

    const policyId = girdi.policyNumber
      ? await policeKimligiBul(
          transaction,
          organizationId,
          girdi.policyNumber,
          girdi.branchCode ?? null,
          girdi.sourceSystem ?? null,
          girdi.sourceRef ?? null
        )
      : null;
    const claimId = await hasarKimligiBul(transaction, organizationId, girdi, policyId, kayitAni);

    await transaction.run(
      `UPDATE insurance_claim_reserve
          SET superseded_at = ?
        WHERE organization_id = ? AND claim_id = ? AND reserve_type = ? AND superseded_at IS NULL`,
      [kayitAni, organizationId, claimId, tur]
    );

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_claim_reserve
         (id, organization_id, claim_id, reserve_type, currency, reserve_minor,
          valid_from, valid_to, recorded_at, source_system, source_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        claimId,
        tur,
        girdi.currency ?? 'TRY',
        girdi.reserveMinor,
        girdi.validFrom,
        girdi.validTo ?? null,
        kayitAni,
        girdi.sourceSystem ?? null,
        girdi.sourceRef ?? null
      ]
    );
    return id;
  });
}

/**
 * Hasar odemesi yazar.
 *
 * Odeme bir DEFTER KAYDIDIR: kapatilmaz, ustune yazilmaz. Yanlis odeme ters
 * kayitla duzeltilir. Bu yuzden `superseded_at` yoktur; `recorded_at` tek
 * basina "ne zaman ogrendik" sorusunu cevaplar.
 */
export async function recordClaimPayment(
  organizationId: string,
  girdi: ClaimPaymentInput
): Promise<string> {
  await databaseReady;
  kurusDogrula(girdi.amountMinor, 'amountMinor');
  const kayitAni = girdi.recordedAt ?? simdi();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const zatenVar = await kaynakSatiriVar(
      transaction,
      'insurance_claim_payment',
      organizationId,
      girdi.sourceRef
    );
    if (zatenVar) return zatenVar;

    const claimId = await hasarKimligiBul(transaction, organizationId, girdi, null, kayitAni);
    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_claim_payment
         (id, organization_id, claim_id, payment_type, currency, amount_minor,
          payment_date, recorded_at, source_system, source_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        claimId,
        girdi.paymentType ?? 'indemnity',
        girdi.currency ?? 'TRY',
        girdi.amountMinor,
        girdi.paymentDate,
        kayitAni,
        girdi.sourceSystem ?? null,
        girdi.sourceRef ?? null
      ]
    );
    return id;
  });
}

export interface AsOfLossRatio {
  /** Sorgunun bilgi tarihi: "bu tarihte ne biliyorduk". */
  asOf: IsoTimestamp;
  writtenPremiumMinor: number;
  paidClaimsMinor: number;
  outstandingReserveMinor: number;
  incurredClaimsMinor: number;
  /** Prim sifirsa `null` — sifira bolme sessizce Infinity uretmez. */
  lossRatio: number | null;
  policyCount: number;
  claimCount: number;
}

/**
 * Belirli bir BILGI TARIHINDEKI hasar/prim oranini uretir.
 *
 * `asOf` gecmise alindiginda sonuc, o tarihte uretilmis raporla AYNI olmalidir
 * — bu modulun tum varlik sebebi budur.
 *
 * Not: bu ilk surum portfoyun tamamini kapsar. Donem suzgeci (kazanilmis prim
 * esasli) bilerek EKLENMEDI; kazanilmis prim gun esasli dagitim gerektirir ve
 * onu yaklasik hesaplamak, yanlis bir sayiyi dogru gibi sunmak olurdu.
 */
export async function lossRatioAsOf(
  organizationId: string,
  asOf: IsoTimestamp
): Promise<AsOfLossRatio> {
  await databaseReady;

  return database.tenantTransaction(organizationId, async (transaction) => {
    const prim = await transaction.get<{ toplam: string | number | null; adet: string | number }>(
      `SELECT COALESCE(SUM(gross_premium_minor), 0) AS toplam, COUNT(DISTINCT policy_id) AS adet
         FROM insurance_policy_version
        WHERE organization_id = ?
          AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, asOf, asOf]
    );

    // Odeme bir defter kaydidir; kapatilmaz, yalnizca `recorded_at` suzulur.
    const odeme = await transaction.get<{ toplam: string | number | null }>(
      `SELECT COALESCE(SUM(amount_minor), 0) AS toplam
         FROM insurance_claim_payment
        WHERE organization_id = ? AND recorded_at <= ?`,
      [organizationId, asOf]
    );

    const karsilik = await transaction.get<{ toplam: string | number | null; adet: string | number }>(
      `SELECT COALESCE(SUM(reserve_minor), 0) AS toplam, COUNT(DISTINCT claim_id) AS adet
         FROM insurance_claim_reserve
        WHERE organization_id = ?
          AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, asOf, asOf]
    );

    const writtenPremiumMinor = Number(prim?.toplam ?? 0);
    const paidClaimsMinor = Number(odeme?.toplam ?? 0);
    const outstandingReserveMinor = Number(karsilik?.toplam ?? 0);
    const incurredClaimsMinor = paidClaimsMinor + outstandingReserveMinor;

    return {
      asOf,
      writtenPremiumMinor,
      paidClaimsMinor,
      outstandingReserveMinor,
      incurredClaimsMinor,
      lossRatio: writtenPremiumMinor > 0 ? incurredClaimsMinor / writtenPremiumMinor : null,
      policyCount: Number(prim?.adet ?? 0),
      claimCount: Number(karsilik?.adet ?? 0)
    };
  });
}

/**
 * Reasurans devri yazar (konservasyon).
 *
 * ── NEDEN GEREKLI ───────────────────────────────────────────────────────────
 *
 * Net hasar/prim orani bu kayit olmadan HESAPLANAMAZ. Bir deprem hasari brutte
 * sirketi batirir gorunurken nette tretede kalabilir; ikisini ayirt edemeyen
 * bir rapor yanlis alarm uretir. Tersi de olur: brutte iyi gorunen bir portfoy
 * saklama payi yuksekse nette kotu olabilir.
 *
 * Cift zamanlidir: devir orani zeyille degisebilir ve eski oranla uretilmis
 * rapor geri getirilebilmelidir.
 */
export async function recordReinsuranceCession(
  organizationId: string,
  girdi: ReinsuranceCessionInput
): Promise<string> {
  await databaseReady;
  const cededPremium = kurusDogrula(girdi.cededPremiumMinor ?? 0, 'cededPremiumMinor');
  const cededClaim = kurusDogrula(girdi.cededClaimMinor ?? 0, 'cededClaimMinor');
  const kayitAni = girdi.recordedAt ?? simdi();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const zatenVar = await kaynakSatiriVar(
      transaction,
      'insurance_reinsurance_cession',
      organizationId,
      girdi.sourceRef
    );
    if (zatenVar) return zatenVar;

    const policyVersionId = girdi.policyNumber
      ? (
          await transaction.get<{ id: string }>(
            `SELECT pv.id AS id
               FROM insurance_policy_version pv
               JOIN insurance_policy p ON p.id = pv.policy_id
              WHERE pv.organization_id = ? AND p.policy_number = ? AND pv.superseded_at IS NULL`,
            [organizationId, girdi.policyNumber]
          )
        )?.id ?? null
      : null;

    const claimId = girdi.claimNumber
      ? (
          await transaction.get<{ id: string }>(
            'SELECT id FROM insurance_claim WHERE organization_id = ? AND claim_number = ?',
            [organizationId, girdi.claimNumber]
          )
        )?.id ?? null
      : null;

    // Ayni police surumunun acik devrini kapat; devir orani degistiginde eski
    // kayit SILINMEZ, kapatilir.
    if (policyVersionId) {
      await transaction.run(
        `UPDATE insurance_reinsurance_cession
            SET superseded_at = ?
          WHERE organization_id = ? AND policy_version_id = ? AND superseded_at IS NULL`,
        [kayitAni, organizationId, policyVersionId]
      );
    }

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_reinsurance_cession
         (id, organization_id, policy_version_id, claim_id, treaty_code, cession_type, currency,
          ceded_premium_minor, ceded_claim_minor, retention_ratio,
          valid_from, valid_to, recorded_at, source_system, source_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        policyVersionId,
        claimId,
        girdi.treatyCode ?? null,
        girdi.cessionType ?? 'quota_share',
        girdi.currency ?? 'TRY',
        cededPremium,
        cededClaim,
        girdi.retentionRatio ?? null,
        girdi.validFrom,
        girdi.validTo ?? null,
        kayitAni,
        girdi.sourceSystem ?? null,
        girdi.sourceRef ?? null
      ]
    );
    return id;
  });
}

export interface CededTotals {
  cededPremiumMinor: number;
  cededClaimMinor: number;
  cessionCount: number;
}

/** Belirli bir bilgi tarihinde gecerli devir toplamlari. */
export async function cededTotalsAsOf(
  organizationId: string,
  knowledgeDate: IsoTimestamp
): Promise<CededTotals> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const satir = await transaction.get<{
      prim: string | number | null;
      hasar: string | number | null;
      adet: string | number;
    }>(
      `SELECT COALESCE(SUM(ceded_premium_minor), 0) AS prim,
              COALESCE(SUM(ceded_claim_minor), 0)   AS hasar,
              COUNT(*)                              AS adet
         FROM insurance_reinsurance_cession
        WHERE organization_id = ?
          AND recorded_at <= ?
          AND (superseded_at IS NULL OR superseded_at > ?)`,
      [organizationId, knowledgeDate, knowledgeDate]
    );
    return {
      cededPremiumMinor: Number(satir?.prim ?? 0),
      cededClaimMinor: Number(satir?.hasar ?? 0),
      cessionCount: Number(satir?.adet ?? 0)
    };
  });
}

export interface PartyInput {
  /** ZATEN TOKENLESTIRILMIS kimlik. Ham TCKN/VKN bu fonksiyona GECMEZ. */
  identityToken: string;
  identityKind?: string | null;
  partyType?: string;
  birthYear?: number | null;
  gender?: string | null;
  city?: string | null;
  region?: string | null;
  sourceSystem?: string | null;
}

/**
 * Taraf kaydi (tekillestirilmis).
 *
 * Ayni token daha once yazildiysa YENI SATIR ACILMAZ, mevcut kimlik doner —
 * bir kisinin on policesi varsa tek taraf kaydi olmalidir; musteri bazli hasar
 * gecmisi analizi buna dayanir.
 *
 * Fonksiyon HAM kimlik KABUL ETMEZ: cagiran taraf `tokenizeIdentity` ile
 * tokenlestirmek zorundadir. Boylece ham deger bu katmana hic ulasmaz.
 */
export async function recordParty(organizationId: string, girdi: PartyInput): Promise<string> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const mevcut = await transaction.get<{ id: string }>(
      'SELECT id FROM insurance_party WHERE organization_id = ? AND identity_token = ?',
      [organizationId, girdi.identityToken]
    );
    if (mevcut?.id) return mevcut.id;

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_party
         (id, organization_id, party_type, identity_kind, identity_token, birth_year, gender, city, region, source_system)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        girdi.partyType ?? 'person',
        girdi.identityKind ?? null,
        girdi.identityToken,
        girdi.birthYear ?? null,
        girdi.gender ?? null,
        girdi.city ?? null,
        girdi.region ?? null,
        girdi.sourceSystem ?? null
      ]
    );
    return id;
  });
}

/** Policeyi sigortali tarafa baglar. Zaten bagliysa dokunmaz. */
export async function linkPolicyToParty(
  organizationId: string,
  policyNumber: string,
  partyId: string
): Promise<void> {
  await databaseReady;
  await database.tenantTransaction(organizationId, async (transaction) => {
    await transaction.run(
      `UPDATE insurance_policy
          SET insured_party_id = ?
        WHERE organization_id = ? AND policy_number = ? AND insured_party_id IS NULL`,
      [partyId, organizationId, policyNumber]
    );
  });
}

export interface RiskObjectInput {
  policyNumber?: string | null;
  objectType: string;
  /** ZATEN TOKENLESTIRILMIS plaka/sasi. Ham deger GECMEZ. */
  identifierToken?: string | null;
  city?: string | null;
  region?: string | null;
  /** Kimlik ICERMEYEN nitelikler: model yili, kullanim tarzi, yapi tarzi. */
  attributes?: Record<string, unknown> | null;
  sourceSystem?: string | null;
}

/**
 * Riziko (sigortalanan sey) kaydi.
 *
 * Plaka ve sasi KIMLIK BILGISIDIR ve tokenlestirilmis gelir. Segmentasyon icin
 * gereken nitelikler (`attributes`) kimlik icermez: model yili bir araci
 * tanimlamaz, plaka tanimlar.
 */
export async function recordRiskObject(
  organizationId: string,
  girdi: RiskObjectInput
): Promise<string> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    if (girdi.identifierToken) {
      const mevcut = await transaction.get<{ id: string }>(
        'SELECT id FROM insurance_risk_object WHERE organization_id = ? AND identifier_token = ?',
        [organizationId, girdi.identifierToken]
      );
      if (mevcut?.id) return mevcut.id;
    }

    const policyId = girdi.policyNumber
      ? (
          await transaction.get<{ id: string }>(
            'SELECT id FROM insurance_policy WHERE organization_id = ? AND policy_number = ?',
            [organizationId, girdi.policyNumber]
          )
        )?.id ?? null
      : null;

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_risk_object
         (id, organization_id, policy_id, object_type, identifier_token, city, region, attributes_json, source_system)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        policyId,
        girdi.objectType,
        girdi.identifierToken ?? null,
        girdi.city ?? null,
        girdi.region ?? null,
        girdi.attributes ? JSON.stringify(girdi.attributes) : null,
        girdi.sourceSystem ?? null
      ]
    );
    return id;
  });
}

export interface CoverageInput {
  policyVersionId: string;
  coverageCode: string;
  /** Kurus. */
  sumInsuredMinor?: number | null;
  /** Kurus. */
  deductibleMinor?: number | null;
  /** Kurus. */
  premiumMinor?: number | null;
  currency?: string;
  validFrom: string;
  validTo?: string | null;
  recordedAt?: IsoTimestamp;
  sourceSystem?: string | null;
  sourceRef?: string | null;
}

/**
 * Teminat kaydi (cift zamanli).
 *
 * Muafiyet ayri tutulur: hasar tutari muafiyetin altindaysa ODEME CIKMAZ ama
 * DOSYA ACILIR. Frekans hesabinda bu dosyalar sayilir, tutar hesabinda
 * sayilmaz; ikisini ayirt edebilmek icin muafiyet bilinmelidir.
 */
export async function recordCoverage(organizationId: string, girdi: CoverageInput): Promise<string> {
  await databaseReady;
  const kayitAni = girdi.recordedAt ?? simdi();
  return database.tenantTransaction(organizationId, async (transaction) => {
    const zatenVar = await kaynakSatiriVar(
      transaction,
      'insurance_coverage',
      organizationId,
      girdi.sourceRef
    );
    if (zatenVar) return zatenVar;

    await transaction.run(
      `UPDATE insurance_coverage
          SET superseded_at = ?
        WHERE organization_id = ? AND policy_version_id = ? AND coverage_code = ? AND superseded_at IS NULL`,
      [kayitAni, organizationId, girdi.policyVersionId, girdi.coverageCode]
    );

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_coverage
         (id, organization_id, policy_version_id, coverage_code, currency,
          sum_insured_minor, deductible_minor, premium_minor,
          valid_from, valid_to, recorded_at, source_system, source_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        girdi.policyVersionId,
        girdi.coverageCode,
        girdi.currency ?? 'TRY',
        girdi.sumInsuredMinor ?? null,
        girdi.deductibleMinor ?? null,
        girdi.premiumMinor ?? null,
        girdi.validFrom,
        girdi.validTo ?? null,
        kayitAni,
        girdi.sourceSystem ?? null,
        girdi.sourceRef ?? null
      ]
    );
    return id;
  });
}

export interface PremiumTransactionInput {
  policyVersionId: string;
  /** written | earned | cancelled | refund | collection */
  transactionType: string;
  /** Kurus. */
  amountMinor: number;
  transactionDate: string;
  currency?: string;
  recordedAt?: IsoTimestamp;
  sourceSystem?: string | null;
  sourceRef?: string | null;
}

/**
 * Prim hareketi (defter kaydi).
 *
 * Tahsilat ile yazilan prim AYRI hareketlerdir: police kesilir (yazilan) ama
 * primi aylar sonra tahsil edilir ya da hic edilmez. Ikisini ayirt etmeyen bir
 * rapor, tahsil edilmemis primi gelir sanir.
 */
export async function recordPremiumTransaction(
  organizationId: string,
  girdi: PremiumTransactionInput
): Promise<string> {
  await databaseReady;
  kurusDogrula(girdi.amountMinor, 'amountMinor');
  const kayitAni = girdi.recordedAt ?? simdi();
  return database.tenantTransaction(organizationId, async (transaction) => {
    const zatenVar = await kaynakSatiriVar(
      transaction,
      'insurance_premium_transaction',
      organizationId,
      girdi.sourceRef
    );
    if (zatenVar) return zatenVar;

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_premium_transaction
         (id, organization_id, policy_version_id, transaction_type, currency,
          amount_minor, transaction_date, recorded_at, source_system, source_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        girdi.policyVersionId,
        girdi.transactionType,
        girdi.currency ?? 'TRY',
        girdi.amountMinor,
        girdi.transactionDate,
        kayitAni,
        girdi.sourceSystem ?? null,
        girdi.sourceRef ?? null
      ]
    );
    return id;
  });
}
