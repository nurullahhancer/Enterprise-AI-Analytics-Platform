/**
 * FEATURE KAYIT DEFTERI ve SIZINTI SOZLESMESI (YAPILACAK P7).
 *
 * ── ML PROJELERININ SESSIZCE BATTIGI YER ────────────────────────────────────
 *
 * Bir fraud modeli offline'da %95 isabet gosterip uretimde ise yaramiyorsa,
 * sebep neredeyse her zaman aynidir: model GELECEGI gormustur.
 *
 * Somut ornek — bu depoda gercek bir tehlike:
 *
 *   `claimAmountMinor` (gerceklesmis hasar) muallak karsiligini icerir ve
 *   karsilik dosya acildiktan AYLAR SONRA revize edilir. Bir dosyanin nihai
 *   tutarini, o dosya ihbar edildigi ANDA bilmek imkansizdir.
 *
 *   Bu alani egitim ozelligi yapan bir model, "buyuk tutarli dosyalar
 *   supheli" gibi kusursuz gorunen ama tamamen ise yaramaz bir kural ogrenir:
 *   uretimde ihbar aninda o tutar HENUZ YOKTUR.
 *
 * ── COZUM: HER OZELLIK `availableAt` BILDIRIR ───────────────────────────────
 *
 * Her feature, degerinin NE ZAMAN bilinebilir oldugunu soyler:
 *
 *   `notification`  Ihbar aninda bilinir  → egitimde KULLANILABILIR
 *   `post_event`    Sonradan olusur       → egitimde KULLANILAMAZ (sonuc)
 *
 * `buildTrainingRows` ikinci gruptaki alanlari sessizce atmaz; talep edilirse
 * HATA firlatir. Sessizce atmak, veri bilimcinin ozelligi ekledigini sanip
 * eklenmedigini fark etmemesine yol acardi.
 *
 * ── HASSASIYET DE BURADA TASINIR ────────────────────────────────────────────
 *
 * P7 testi: "Aciklamalar hassas alanlari IFSA ETMEMELIDIR." Bir ozellik
 * `sensitive` ise neden kodlarinda ve model aciklamalarinda adiyla
 * gecemez. Sinif, karar aninda degil TANIMDA belirlenir.
 */

import type { ClaimFacts } from './fraudRules';

/** Degerin ne zaman bilinebilir oldugu. */
export type FeatureAvailability =
  /** Ihbar aninda bilinir; egitim ve tahminde kullanilabilir. */
  | 'notification'
  /** Ihbardan SONRA olusur; egitimde kullanilamaz (sonuc/etiket alanidir). */
  | 'post_event';

export type FeatureSensitivity = 'none' | 'pii' | 'sensitive';

export interface FeatureDefinition {
  id: keyof ClaimFacts;
  label: string;
  /** Hangi kanonik tablodan turetildigi. */
  source: string;
  /** Nasil hesaplandigi; insan okunur. */
  transformation: string;
  availability: FeatureAvailability;
  owner: 'hasar' | 'fraud' | 'aktuerya' | 'teknik';
  sensitivity: FeatureSensitivity;
  /** `post_event` ise NEDEN sizinti oldugu; bos birakilmaz. */
  leakageNote?: string;
}

/**
 * FEATURE SOZLESMESI.
 *
 * `availability` alani bu dosyanin tum degeridir: hangi alanin egitimde
 * kullanilabilecegini kod DEGIL sozlesme belirler.
 */
export const CLAIM_FEATURES: readonly FeatureDefinition[] = Object.freeze([
  {
    id: 'policyStartDate',
    label: 'Poliçe başlangıç tarihi',
    source: 'insurance_policy_version.valid_from',
    transformation: 'Poliçenin en erken sürüm başlangıcı',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },
  {
    id: 'policyEndDate',
    label: 'Poliçe bitiş tarihi',
    source: 'insurance_policy_version.valid_to',
    transformation: 'Poliçenin en geç sürüm bitişi',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },
  {
    id: 'eventDate',
    label: 'Riziko tarihi',
    source: 'insurance_claim.event_date',
    transformation: 'Doğrudan',
    availability: 'notification',
    owner: 'hasar',
    sensitivity: 'none'
  },
  {
    id: 'notificationDate',
    label: 'İhbar tarihi',
    source: 'insurance_claim.notification_date',
    transformation: 'Doğrudan',
    availability: 'notification',
    owner: 'hasar',
    sensitivity: 'none'
  },
  {
    id: 'grossPremiumMinor',
    label: 'Yazılan prim',
    source: 'insurance_policy_version.gross_premium_minor',
    transformation: 'Poliçe sürümleri toplamı',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },
  {
    id: 'collectedPremiumMinor',
    label: 'Tahsil edilen prim',
    source: "insurance_premium_transaction (transaction_type = 'collection')",
    transformation: 'İhbar anına kadar kaydedilmiş tahsilat toplamı',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },
  {
    id: 'sumInsuredMinor',
    label: 'Teminat bedeli',
    source: 'insurance_coverage.sum_insured_minor',
    transformation: 'Poliçe sürümündeki en yüksek bedel',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },
  {
    id: 'lastEndorsementDate',
    label: 'Son zeyil tarihi',
    source: 'insurance_policy_version.valid_from (endorsement_no dolu)',
    transformation: 'Zeyil numarası olan sürümlerin en geç başlangıcı',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },
  {
    id: 'claimCountLast12Months',
    label: 'Son 12 ay hasar adedi',
    source: 'insurance_claim (aynı sigortalı)',
    transformation: 'Riziko tarihinden geriye 12 ay içindeki dosya sayısı',
    availability: 'notification',
    owner: 'fraud',
    sensitivity: 'none'
  },
  {
    id: 'branchCode',
    label: 'Branş',
    source: 'insurance_claim.branch_code',
    transformation: 'Kanonik branş kodu',
    availability: 'notification',
    owner: 'teknik',
    sensitivity: 'none'
  },

  // ── SIZINTI ALANLARI: egitimde KULLANILAMAZ ────────────────────────────
  {
    id: 'claimAmountMinor',
    label: 'Gerçekleşmiş hasar',
    source: 'insurance_claim_payment + insurance_claim_reserve',
    transformation: 'Ödenen + muallak karşılığı',
    availability: 'post_event',
    owner: 'hasar',
    sensitivity: 'none',
    leakageNote:
      'Muallak karşılığı dosya açıldıktan aylar sonra revize edilir; ihbar anında nihai tutar bilinemez. Eğitimde kullanmak "büyük tutarlı dosyalar şüpheli" gibi kusursuz görünen ama üretimde çalışmayan bir kural öğretir.'
  },
  {
    id: 'reopened',
    label: 'Yeniden açıldı',
    source: 'insurance_claim.status',
    transformation: 'Durum kanonikleştirilir',
    availability: 'post_event',
    owner: 'hasar',
    sensitivity: 'none',
    leakageNote:
      'Yeniden açılma dosya kapandıktan SONRA olur; ihbar anında bilinemez. Modelin bunu görmesi, sonucu girdiye koymaktır.'
  },
  {
    id: 'claimStatus',
    label: 'Hasar durumu',
    source: 'insurance_claim.status',
    transformation: 'Kanonik durum',
    availability: 'post_event',
    owner: 'hasar',
    sensitivity: 'none',
    leakageNote:
      'Durum dosya yaşam döngüsü boyunca değişir; nihai durum ihbar anında bilinemez.'
  }
]);

/** Egitimde kullanilabilecek ozellikler. */
export function trainableFeatures(): readonly FeatureDefinition[] {
  return CLAIM_FEATURES.filter((ozellik) => ozellik.availability === 'notification');
}

/** Sizinti riski tasidigi icin egitim disi tutulan ozellikler. */
export function leakageFeatures(): readonly FeatureDefinition[] {
  return CLAIM_FEATURES.filter((ozellik) => ozellik.availability === 'post_event');
}

/**
 * Sozlesme tutarli mi?
 *
 * `post_event` bir ozellik NEDEN sizinti oldugunu YAZMAK ZORUNDADIR. Aksi
 * halde sonraki gelistirici alani "gereksiz yere disarida birakilmis" sanip
 * egitime ekler.
 */
export function validateFeatureRegistry(
  features: readonly FeatureDefinition[] = CLAIM_FEATURES
): void {
  const gorulen = new Set<string>();
  for (const ozellik of features) {
    if (gorulen.has(ozellik.id)) throw new Error(`Yinelenen özellik: ${ozellik.id}`);
    gorulen.add(ozellik.id);
    if (!ozellik.source.trim()) throw new Error(`${ozellik.id}: kaynak zorunludur.`);
    if (!ozellik.transformation.trim()) throw new Error(`${ozellik.id}: dönüşüm zorunludur.`);
    if (ozellik.availability === 'post_event' && !ozellik.leakageNote?.trim()) {
      throw new Error(`${ozellik.id}: sızıntı notu zorunludur.`);
    }
  }
}

export class FeatureLeakageError extends Error {
  readonly code = 'FEATURE_LEAKAGE';
  constructor(public readonly featureIds: string[], message: string) {
    super(message);
  }
}

export interface TrainingRow {
  claimKey: string;
  /** Tahminin YAPILDIGI an; ozellikler bu ana gore hesaplanmistir. */
  predictionTime: string;
  features: Record<string, unknown>;
}

/**
 * Egitim satirlari uretir — SIZINTI ALANLARINI REDDEDEREK.
 *
 * `requested` icinde `post_event` bir alan varsa fonksiyon HATA firlatir.
 * Sessizce atmak, veri bilimcinin ozelligi ekledigini sanip eklenmedigini fark
 * etmemesine yol acardi; bu, sessiz basarisizligin en pahali turudur.
 */
export function buildTrainingRows(
  facts: readonly ClaimFacts[],
  options: { requested?: (keyof ClaimFacts)[]; predictionTimeField?: 'notificationDate' | 'eventDate' } = {}
): TrainingRow[] {
  const istenen = options.requested ?? trainableFeatures().map((ozellik) => ozellik.id);
  const zamanAlani = options.predictionTimeField ?? 'notificationDate';

  const sizintiTanimlari = new Map(leakageFeatures().map((ozellik) => [ozellik.id, ozellik]));
  const ihlal = istenen.filter((alan) => sizintiTanimlari.has(alan));
  if (ihlal.length > 0) {
    const gerekceler = ihlal
      .map((alan) => `${alan}: ${sizintiTanimlari.get(alan)!.leakageNote}`)
      .join(' | ');
    throw new FeatureLeakageError(
      ihlal as string[],
      `Şu alanlar ihbar anında bilinemez ve eğitim setine giremez — ${gerekceler}`
    );
  }

  const satirlar: TrainingRow[] = [];
  for (const dosya of facts) {
    const zaman = dosya[zamanAlani];
    // Tahmin ani BILINMIYORSA satir egitime GIREMEZ: ozelliklerin hangi ana
    // gore hesaplandigi belirsiz olurdu.
    if (!zaman) continue;

    const features: Record<string, unknown> = {};
    for (const alan of istenen) features[alan] = dosya[alan] ?? null;
    satirlar.push({ claimKey: dosya.claimKey, predictionTime: String(zaman), features });
  }
  return satirlar;
}

/**
 * Zaman bazli bolme: egitim / dogrulama / test.
 *
 * ── NEDEN RASTGELE BOLUNMEZ ─────────────────────────────────────────────────
 *
 * Rastgele bolme, ayni donemin dosyalarini hem egitime hem teste koyar ve
 * model gelecegi gormus olur. Fraud kaliplari zamanla degisir; gercek soru
 * "gecmisten ogrenip GELECEGI bilebiliyor muyuz" sorusudur.
 *
 * Bu yuzden bolme yalnizca `predictionTime` sirasina gore yapilir.
 */
export function splitByTime(
  rows: readonly TrainingRow[],
  ratios: { train: number; validation: number } = { train: 0.6, validation: 0.2 }
): { train: TrainingRow[]; validation: TrainingRow[]; test: TrainingRow[] } {
  const sirali = [...rows].sort(
    (a, b) => Date.parse(a.predictionTime) - Date.parse(b.predictionTime)
  );
  const egitimSonu = Math.floor(sirali.length * ratios.train);
  const dogrulamaSonu = egitimSonu + Math.floor(sirali.length * ratios.validation);
  return {
    train: sirali.slice(0, egitimSonu),
    validation: sirali.slice(egitimSonu, dogrulamaSonu),
    test: sirali.slice(dogrulamaSonu)
  };
}
