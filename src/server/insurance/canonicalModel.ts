/**
 * SIGORTA KANONIK VERI MODELI — surumlu SPESIFIKASYON (YAPILACAK P3 §7.4).
 *
 * ── BU DOSYA NEDIR, NE DEGILDIR ─────────────────────────────────────────────
 *
 * Bu, varlik SOZLESMESIDIR: alan adlari, tipleri, kimlik ayrimi ve zaman
 * modeli. Fiziksel tablolar (migration) BILEREK YAZILMADI.
 *
 * NEDEN: `YAPILACAK.txt` P4, kanonik modelin Neova'nin GERCEK kaynak
 * semalarindan (DWH gorunumleri, Hasar 360, API Gateway) turetilmesini sart
 * kosuyor. O semalar gorulmeden 19 tabloyu bitemporal alanlarla fiziksel hale
 * getirmek, buyuk olasilikla YANLIS modeli insa etmek ve sonra veri tasiyarak
 * geri almak demektir. Tip seviyesinde sabitlemek, incelemeye ve tartismaya
 * aciktir; migration ise geri alinmasi pahalidir.
 *
 * Bu yuzden model burada TIP olarak yasar; P4'te veri sozlesmeleri
 * sabitlendiginde `src/lib/migrations.ts` icine numarali gocler olarak iner.
 *
 * ── UC TASARIM KARARI ───────────────────────────────────────────────────────
 *
 * 1. **Is kimligi ile teknik kimlik ayrilir.** `policyNumber` (is) ile
 *    `policyKey` (teknik surrogate) ayni sey degildir. Is kimligi kaynak
 *    sistemde DEGISEBILIR (zeyil, birlesme, duzeltme); teknik kimlik asla.
 *    Ikisini birlestirmek, gecmis raporun kimligi degistiginde kirilmasi
 *    demektir.
 *
 * 2. **Gercek kisi kimligi TOKENDIR.** `partyToken` bir TCKN degildir; TCKN'ye
 *    cozulebilen opak bir referanstir ve cozum tablosu AYRI guvenlik
 *    bolgesinde durur (P5). Analitik katman gercek kimligi hic gormez.
 *
 * 3. **Cift zamanli (bitemporal) model.** `validFrom/validTo` isin gercekligi,
 *    `recordedAt/supersededAt` sistemin bilgisidir. Yalnizca `updatedAt`
 *    yeterli DEGILDIR: "1 Mart'ta bu policenin teminati neydi?" sorusu ile
 *    "1 Mart'ta SISTEM bu policenin teminatini ne saniyordu?" farkli
 *    sorulardir ve model dogrulamasinda ikincisi gerekir.
 */

/** ISO 8601 zaman damgasi. */
export type IsoTimestamp = string;
/** ISO 4217 para birimi kodu (TRY, USD, EUR). */
export type CurrencyCode = string;

/**
 * PARASAL TUTAR.
 *
 * NEDEN `number` DEGIL: kayan noktali sayi para icin guvenli degildir
 * (0.1 + 0.2 !== 0.3). Tutar, EN KUCUK BIRIM cinsinden tamsayi olarak tutulur
 * (kurus) ve para birimi ondan AYRILMAZ. "Tutar" tek basina anlamsizdir;
 * 100 TRY ile 100 USD toplanamaz.
 */
export interface MonetaryAmount {
  /** En kucuk birim cinsinden tamsayi (ornegin 1.234,56 TRY -> 123456). */
  minorUnits: number;
  currency: CurrencyCode;
  /**
   * Kur donusumu YAPILDIYSA kaynak bilgisi. Donusum yapilmadiysa `undefined`.
   * Kur olmadan farkli para birimlerini toplamak yasaktir.
   */
  conversion?: {
    rate: number;
    /** Kurun gecerli oldugu tarih; "bugunku kur" ile gecmis rapor uretilmez. */
    rateDate: IsoTimestamp;
    source: string;
  };
}

/**
 * CIFT ZAMANLI KAYIT.
 *
 * `validFrom/validTo`      Isin gercekliginde gecerli oldugu donem.
 * `recordedAt/supersededAt` Sistemin bu bilgiyi bildigi donem.
 *
 * Ornek: 1 Mart'ta baslayan bir zeyil 15 Mart'ta sisteme girilirse
 * `validFrom = 1 Mart`, `recordedAt = 15 Mart` olur. 10 Mart'ta uretilmis bir
 * rapor yeniden calistirilirsa zeyil GORUNMEMELIDIR — o tarihte sistem onu
 * bilmiyordu.
 */
export interface BitemporalRecord {
  validFrom: IsoTimestamp;
  /** Acik uclu donem icin `null`. */
  validTo: IsoTimestamp | null;
  recordedAt: IsoTimestamp;
  /** Bu kayit bir yenisiyle degistirildiyse zamani; guncelse `null`. */
  supersededAt: IsoTimestamp | null;
}

/** Kaynak sistem izlenebilirligi (P4 lineage hazirligi). */
export interface SourceLineage {
  /** Kaynak sistem adi (ornegin 'hasar360', 'dwh', 'police_core'). */
  source: string;
  /** Kaynaktaki birincil anahtar; kanonik anahtarla KARISTIRILMAZ. */
  sourceKey: string;
  schemaVersion: string;
  ingestedAt: IsoTimestamp;
  correlationId?: string;
}

/**
 * TARAF — musteri, sigortali, sigorta ettiren, hak sahibi.
 *
 * Gercek kimlik TASINMAZ. `partyToken` opak referanstir; TCKN/VKN cozumu ayri
 * guvenlik bolgesindedir (P5).
 */
export interface Party {
  partyKey: string;
  partyToken: string;
  partyType: 'individual' | 'organization';
  /** Segment gibi TURETILMIS, kisiyi tanimlamayan nitelikler serbesttir. */
  segment?: string;
  /** KVKK amac sinirlamasi referansi (P5). */
  consentReference?: string;
  lineage: SourceLineage;
}

export interface Quote {
  quoteKey: string;
  quoteNumber: string;
  productVersionKey: string;
  distributionPartyKey: string;
  partyToken: string;
  premium: MonetaryAmount;
  status: 'draft' | 'offered' | 'accepted' | 'declined' | 'expired';
  quotedAt: IsoTimestamp;
  /** Teklif policeye donustuyse; yenileme orani hesabinin kaynagi. */
  convertedPolicyKey?: string;
  lineage: SourceLineage;
}

/** POLICE — sabit kimlik. Degisen her sey `PolicyVersion` icindedir. */
export interface Policy {
  policyKey: string;
  policyNumber: string;
  partyToken: string;
  productVersionKey: string;
  distributionPartyKey: string;
  lineOfBusiness: string;
  lineage: SourceLineage;
}

/**
 * POLICE SURUMU — zeyil geçmisi burada yasar.
 *
 * Zeyil yeni bir POLICE degildir; ayni policenin yeni SURUMUDUR. Zeyili ayri
 * police saymak, police adedini ve yenileme oranini sisirir.
 */
export interface PolicyVersion extends BitemporalRecord {
  policyVersionKey: string;
  policyKey: string;
  /** 0 = asil police, 1..n = zeyiller. */
  endorsementSequence: number;
  endorsementReason?: string;
  grossPremium: MonetaryAmount;
  netPremium?: MonetaryAmount;
  commission?: MonetaryAmount;
  status: 'active' | 'cancelled' | 'expired' | 'suspended';
  lineage: SourceLineage;
}

export interface Coverage extends BitemporalRecord {
  coverageKey: string;
  policyVersionKey: string;
  coverageCode: string;
  sumInsured: MonetaryAmount;
  deductible?: MonetaryAmount;
  /** Istisna metinleri serbest metindir; kod listesi degildir. */
  exclusions?: string[];
}

/** RISK NESNESI — arac, konut, is yeri. Tanimlayici nitelikler TOKENDIR. */
export interface RiskObject {
  riskObjectKey: string;
  objectType: 'vehicle' | 'property' | 'liability' | 'health' | 'other';
  /** Plaka/sasi/adres gibi tanimlayicilar tokenlastirilir (P5). */
  identifierToken?: string;
  /** Genellestirilmis risk lokasyonu (il/ilce); acik adres DEGIL. */
  riskLocation?: string;
  attributes?: Record<string, string | number>;
  lineage: SourceLineage;
}

export interface Claim {
  claimKey: string;
  claimNumber: string;
  policyKey: string;
  riskObjectKey?: string;
  lineOfBusiness: string;
  notifiedAt: IsoTimestamp;
  lossAt: IsoTimestamp;
  closedAt?: IsoTimestamp;
  status: 'notified' | 'under_review' | 'approved' | 'paid' | 'rejected' | 'closed' | 'reopened';
  lineage: SourceLineage;
}

/**
 * HASAR OLAYI — yasam dongusundeki HER degisiklik.
 *
 * Yalnizca son durumu tutmak, "bu dosya ne zaman incelemeye alindi, kim
 * yaptigini degistirdi" sorularini cevapsiz birakir ve point-in-time model
 * egitimini imkansiz kilar (P7).
 */
export interface ClaimEvent {
  claimEventKey: string;
  claimKey: string;
  eventType: string;
  occurredAt: IsoTimestamp;
  /** Aktör tokenlastirilir; kullanici adi analitik katmana tasinmaz. */
  actorToken?: string;
  previousStatus?: Claim['status'];
  newStatus?: Claim['status'];
  lineage: SourceLineage;
}

/** MUALLAK/REZERV GELISIMI — her degisiklik yeni SATIRDIR, guncelleme degil. */
export interface ClaimReserve extends BitemporalRecord {
  claimReserveKey: string;
  claimKey: string;
  reserveType: 'case' | 'ibnr' | 'expense';
  amount: MonetaryAmount;
}

export interface ClaimPayment {
  claimPaymentKey: string;
  claimKey: string;
  paymentType: 'indemnity' | 'expense' | 'salvage' | 'subrogation';
  amount: MonetaryAmount;
  paidAt: IsoTimestamp;
  /** Alici tokenlastirilir; IBAN analitik katmana tasinmaz (P5). */
  payeeToken?: string;
  status: 'pending' | 'paid' | 'reversed';
  lineage: SourceLineage;
}

export interface ServiceProvider {
  serviceProviderKey: string;
  providerType: 'adjuster' | 'repair_shop' | 'health_facility' | 'lawyer' | 'other';
  region?: string;
  contractStatus?: 'active' | 'suspended' | 'terminated';
  lineage: SourceLineage;
}

export interface DistributionParty {
  distributionPartyKey: string;
  code: string;
  channel: 'agency' | 'bank' | 'broker' | 'direct' | 'other';
  region?: string;
  segment?: string;
  contractStatus?: 'active' | 'suspended' | 'terminated';
  lineage: SourceLineage;
}

export interface ProductVersion extends BitemporalRecord {
  productVersionKey: string;
  productCode: string;
  lineOfBusiness: string;
  version: string;
  approvalStatus: 'draft' | 'approved' | 'withdrawn';
}

export interface ReinsuranceContract extends BitemporalRecord {
  reinsuranceContractKey: string;
  contractType: 'treaty' | 'facultative';
  /** Katilim sigortaciligi icin retakaful ayrimi (Neova'ya ozgu). */
  isRetakaful: boolean;
  capacity?: MonetaryAmount;
  cededShare?: number;
}

export interface Complaint {
  complaintKey: string;
  channel: string;
  subject: string;
  policyKey?: string;
  claimKey?: string;
  openedAt: IsoTimestamp;
  resolvedAt?: IsoTimestamp;
  lineage: SourceLineage;
}

/** FRAUD SINYALI — kural ve model supheleri ORTAK formatta. */
export interface FraudSignal {
  fraudSignalKey: string;
  claimKey: string;
  origin: 'rule' | 'model' | 'manual';
  /** Kural veya model surumu; hangi surumun urettigi kayitlidir. */
  originVersion: string;
  score?: number;
  reasonCodes: string[];
  evidenceRefs?: string[];
  status: 'open' | 'confirmed' | 'dismissed';
  createdAt: IsoTimestamp;
}

/** KATILIM UYGUNLUK KARARI — Neova'nin kimligine ozgu (YAPILACAK §9.3). */
export interface ParticipationDecision extends BitemporalRecord {
  participationDecisionKey: string;
  subjectType: 'product' | 'policy_wording' | 'process' | 'document';
  subjectKey: string;
  committeeDecisionReference: string;
  outcome: 'approved' | 'approved_with_conditions' | 'rejected';
  conditions?: string[];
  approvedBy: string;
}

/**
 * MODEL KARARI — yeniden URETILEBILIR olmalidir.
 *
 * Skor tek basina yetmez: hangi veri anlik goruntusu, hangi ozellik surumu ve
 * hangi esikle uretildigi olmadan karar denetlenemez ve itiraz incelenemez
 * (YAPILACAK §5.5).
 */
export interface ModelDecision {
  modelDecisionKey: string;
  subjectType: 'claim' | 'policy' | 'distribution_party';
  subjectKey: string;
  modelName: string;
  modelVersion: string;
  featureSetVersion: string;
  inputSnapshotRef: string;
  score: number;
  band?: string;
  reasonCodes: string[];
  threshold?: number;
  createdAt: IsoTimestamp;
}

/** INSAN KARARI — modelin onerisine verilen yanit; tarihsel olarak KORUNUR. */
export interface HumanDecision {
  humanDecisionKey: string;
  modelDecisionKey?: string;
  subjectType: ModelDecision['subjectType'];
  subjectKey: string;
  outcome: 'accepted' | 'rejected' | 'modified';
  /** Ret veya degisiklikte ZORUNLU; bos gerekce kabul edilmez (P8). */
  justification: string;
  actorToken: string;
  decidedAt: IsoTimestamp;
}

/**
 * KANONIK MODEL SURUMU.
 *
 * Alan eklemek/cikarmak bu surumu artirir. Fiziksel gocler P4'te bu surume
 * bagli olarak uretilecektir.
 */
export const INSURANCE_CANONICAL_MODEL_VERSION = 1;

/** Modeldeki varlik adlari; belge ve test tutarliligi icin tek kaynak. */
export const INSURANCE_CANONICAL_ENTITIES = [
  'Party',
  'Quote',
  'Policy',
  'PolicyVersion',
  'Coverage',
  'RiskObject',
  'Claim',
  'ClaimEvent',
  'ClaimReserve',
  'ClaimPayment',
  'ServiceProvider',
  'DistributionParty',
  'ProductVersion',
  'ReinsuranceContract',
  'Complaint',
  'FraudSignal',
  'ParticipationDecision',
  'ModelDecision',
  'HumanDecision'
] as const;

export type InsuranceCanonicalEntity = (typeof INSURANCE_CANONICAL_ENTITIES)[number];

/** Cift zamanli alan tasiyan varliklar; P4 gocleri bunlari ayri ele alir. */
export const BITEMPORAL_ENTITIES: readonly InsuranceCanonicalEntity[] = Object.freeze([
  'PolicyVersion',
  'Coverage',
  'ClaimReserve',
  'ProductVersion',
  'ReinsuranceContract',
  'ParticipationDecision'
]);
