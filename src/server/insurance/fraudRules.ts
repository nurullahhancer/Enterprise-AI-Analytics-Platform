/**
 * HASAR FRAUD KURAL MOTORU — surumlu, deterministik, aciklanabilir
 * (YAPILACAK P6).
 *
 * ── NEDEN MODEL DEGIL KURAL ─────────────────────────────────────────────────
 *
 * P6'nin kabul olcutu acik: "Model olmadan calisan ACIKLANABILIR bir baseline
 * karar sistemi". Ilk is degeri modeli egitmekten degil, mevcut fraud
 * bilgisini tek denetlenebilir kararda toplamaktan gelir.
 *
 * Bir hasar uzmanina "model 0.81 dedi" demek is gormez. "Police 12 gun once
 * baslamis, hasar teminat limitinin %97'si, ve dosya gec ihbar edilmis" demek
 * is gorur — cunku uzman bunu DOGRULAYABILIR ya da CURUTEBILIR.
 *
 * ── SEKTOR STANDARDI KURALLAR, SIRKETE GORE AYARLANIR ───────────────────────
 *
 * Buradaki kurallar Turkiye motor/saglik hasar pratiginde YAYGIN OLARAK
 * KULLANILAN gostergelerdir ve urun bunlarla CALISIR halde gelir. Sifir aktif
 * kuralla gelen bir fraud urunu, urun degildir.
 *
 * Her sirketin portfoyu farklidir: filo agirlikli bir portfoyde frekans
 * esigi, bireysel portfoydekiyle ayni olamaz. Bu yuzden:
 *
 *   - Her kural `status` tasir; sirket bir kurali `retired` yapabilir.
 *   - Her kural ESIGINI ve AGIRLIGINI acikca yazar.
 *   - `backtestRules` bir esik degisikliginin kac dosyayi kuyruga sokacagini
 *     ONCEDEN gosterir.
 *
 * Yani varsayilanlar makuldur ama DOKUNULMAZ DEGILDIR; ayarlama beklenen bir
 * kurulum adimidir.
 *
 * ── EKSIK VERI "TEMIZ" DEMEK DEGILDIR ───────────────────────────────────────
 *
 * Bir kural calisamiyorsa sonuc `not_evaluated`tir, `false` DEGIL. Ikisini
 * karistirmak en tehlikeli hatadir: veri eksikligi, dosyanin temiz oldugu
 * izlenimi yaratir ve inceleme kuyrugundan DUSER.
 */


/** Kural sonucu. `not_evaluated` bir "hayir" DEGILDIR. */
export type RuleOutcome = 'triggered' | 'not_triggered' | 'not_evaluated';

/** Kuralin yasam dongusu. Yalnizca `active` kurallar karara girer. */
export type RuleStatus = 'draft' | 'active' | 'retired';

export interface ClaimFacts {
  claimKey: string;
  /** Kanonik brans kodu (`normalizeBranch` ciktisi). */
  branchCode?: string | null;
  /** Police baslangici (ISO tarih). */
  policyStartDate?: string | null;
  policyEndDate?: string | null;
  /** Rizikonun GERCEKLESTIGI tarih. */
  eventDate?: string | null;
  /** Ihbar tarihi. */
  notificationDate?: string | null;
  /** Kurus. */
  claimAmountMinor?: number | null;
  /** Kurus. Teminat bedeli. */
  sumInsuredMinor?: number | null;
  /** Kurus. Yazilan prim. */
  grossPremiumMinor?: number | null;
  /** Kurus. Tahsil edilen prim. */
  collectedPremiumMinor?: number | null;
  /** Bu sigortalinin son 12 aydaki hasar adedi. */
  claimCountLast12Months?: number | null;
  /** Police son zeyil tarihi (teminat artirimi tespiti icin). */
  lastEndorsementDate?: string | null;
  /** Dosya daha once kapanip yeniden acildi mi. */
  reopened?: boolean | null;
  /** Hasar durumu (kanonik). */
  claimStatus?: string | null;
}

export interface RuleEvaluation {
  ruleId: string;
  outcome: RuleOutcome;
  /** Insan okunur gerekce; uzmana GOSTERILIR. */
  explanation: string;
  /** Karara giren olculen degerler; kanit olarak saklanir. */
  evidence: Record<string, unknown>;
  /** `not_evaluated` ise hangi alanlar eksikti. */
  missingFields?: string[];
}

export interface FraudRule {
  id: string;
  label: string;
  status: RuleStatus;
  /** Kuralin is sahibi. Sahipsiz kural yayinlanmaz. */
  owner: 'hasar' | 'fraud' | 'aktuerya' | 'teknik';
  /** Neden bu gosterge fraud isareti sayiliyor. Bos birakilmaz. */
  rationale: string;
  /** Kuralin YANLIS POZITIF uretebilecegi mesru durum. Bos birakilmaz. */
  falsePositiveNote: string;
  /** Tetiklenirse karara katilan agirlik (0-1). */
  weight: number;
  /** Hesaba giren alanlar; eksikse `not_evaluated`. */
  requires: (keyof ClaimFacts)[];
  evaluate(facts: ClaimFacts): Omit<RuleEvaluation, 'ruleId'>;
}

const GUN_MS = 86_400_000;

function gunFarki(a: string | null | undefined, b: string | null | undefined): number | null {
  if (!a || !b) return null;
  const ilk = Date.parse(a);
  const ikinci = Date.parse(b);
  if (!Number.isFinite(ilk) || !Number.isFinite(ikinci)) return null;
  return (ikinci - ilk) / GUN_MS;
}

/** Gerekli alanlarin hepsi dolu mu? */
function eksikAlanlar(facts: ClaimFacts, gerekli: (keyof ClaimFacts)[]): string[] {
  return gerekli.filter((alan) => {
    const deger = facts[alan];
    return deger === null || deger === undefined || deger === '';
  }) as string[];
}

function degerlendirilemedi(missing: string[]): Omit<RuleEvaluation, 'ruleId'> {
  return {
    outcome: 'not_evaluated',
    explanation: `Değerlendirilemedi: ${missing.join(', ')} alanı yok.`,
    evidence: {},
    missingFields: missing
  };
}

/**
 * KURAL KAYIT DEFTERI.
 *
 * Her kural sahip, gerekce ve YANLIS POZITIF NOTU tasir. Son alan bilerek
 * ZORUNLUDUR: yanlis pozitif uretmeyecegini iddia eden bir fraud kurali,
 * yazani onu yeterince dusunmemis demektir — ve uzman ilk yanlis alarmdan
 * sonra tum sisteme guvenini yitirir.
 */
export const FRAUD_RULES: readonly FraudRule[] = Object.freeze([
  {
    id: 'R01_EARLY_CLAIM',
    label: 'Poliçe başlangıcına çok yakın hasar',
    status: 'active',
    owner: 'fraud',
    rationale:
      'Hasarın zaten gerçekleşmiş olduğu bilinerek poliçe alınması yaygın bir kalıptır; ilk günlerdeki hasar yoğunluğu bunun göstergesidir.',
    falsePositiveNote:
      'Yeni araç alıp hemen kaza yapmak tamamen meşrudur. Tek başına şüphe değildir; diğer sinyallerle birlikte değerlendirilmelidir.',
    weight: 0.25,
    requires: ['policyStartDate', 'eventDate'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['policyStartDate', 'eventDate']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const gun = gunFarki(facts.policyStartDate, facts.eventDate);
      if (gun === null) return degerlendirilemedi(['policyStartDate', 'eventDate']);
      const tetik = gun >= 0 && gun <= 15;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? `Riziko, poliçe başlangıcından ${Math.round(gun)} gün sonra gerçekleşmiş.`
          : `Riziko poliçe başlangıcından ${Math.round(gun)} gün sonra; eşik 15 gün.`,
        evidence: { daysAfterInception: Math.round(gun), thresholdDays: 15 }
      };
    }
  },
  {
    id: 'R02_LATE_NOTIFICATION',
    label: 'Geç ihbar',
    status: 'active',
    owner: 'hasar',
    rationale:
      'Riziko ile ihbar arasındaki uzun gecikme, olayın sonradan kurgulanmasına ya da delilin kaybolmasına işaret edebilir.',
    falsePositiveNote:
      'Ağır yaralanmalı kazalarda sigortalı haftalarca ihbar edemeyebilir. Bedeni hasar dosyalarında bu kural tek başına anlamsızdır.',
    weight: 0.2,
    requires: ['eventDate', 'notificationDate'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['eventDate', 'notificationDate']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const gun = gunFarki(facts.eventDate, facts.notificationDate);
      if (gun === null) return degerlendirilemedi(['eventDate', 'notificationDate']);
      const tetik = gun > 30;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? `İhbar, rizikodan ${Math.round(gun)} gün sonra yapılmış.`
          : `İhbar gecikmesi ${Math.round(gun)} gün; eşik 30 gün.`,
        evidence: { notificationDelayDays: Math.round(gun), thresholdDays: 30 }
      };
    }
  },
  {
    id: 'R03_NEAR_LIMIT',
    label: 'Talep teminat limitine çok yakın',
    status: 'active',
    owner: 'fraud',
    rationale:
      'Talebin teminat bedeline neredeyse eşit olması, tutarın hasara göre değil limite göre belirlendiğine işaret edebilir.',
    falsePositiveNote:
      'Tam hasar (pert) dosyalarında talep zaten limite eşittir ve tamamen meşrudur. Pert kayıtları ayrıştırılmadan bu kural yüksek yanlış pozitif üretir.',
    weight: 0.2,
    requires: ['claimAmountMinor', 'sumInsuredMinor'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['claimAmountMinor', 'sumInsuredMinor']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const bedel = Number(facts.sumInsuredMinor);
      if (bedel <= 0) return degerlendirilemedi(['sumInsuredMinor']);
      const oran = Number(facts.claimAmountMinor) / bedel;
      const tetik = oran >= 0.95 && oran <= 1.0;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? `Talep, teminat bedelinin %${(oran * 100).toFixed(1)}'i.`
          : `Talep/teminat oranı %${(oran * 100).toFixed(1)}; eşik %95–%100.`,
        evidence: { claimToSumInsuredRatio: Number(oran.toFixed(4)), thresholdRatio: 0.95 }
      };
    }
  },
  {
    id: 'R04_UNPAID_PREMIUM',
    label: 'Primi tahsil edilmemiş poliçede hasar',
    status: 'active',
    owner: 'hasar',
    rationale:
      'Primi hiç ödenmemiş bir poliçeden hasar talebi gelmesi, poliçenin yalnızca hasar için alındığına işaret edebilir.',
    falsePositiveNote:
      'Taksitli poliçelerde ilk taksit henüz vadesi gelmemiş olabilir; tahsilat verisi gecikmeli akıyorsa bu kural masum dosyaları işaretler.',
    weight: 0.25,
    requires: ['grossPremiumMinor', 'collectedPremiumMinor'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['grossPremiumMinor', 'collectedPremiumMinor']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const yazilan = Number(facts.grossPremiumMinor);
      const tahsil = Number(facts.collectedPremiumMinor);
      if (yazilan <= 0) return degerlendirilemedi(['grossPremiumMinor']);
      const oran = tahsil / yazilan;
      const tetik = oran === 0;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? 'Poliçe primi hiç tahsil edilmemiş.'
          : `Primin %${(oran * 100).toFixed(1)}'i tahsil edilmiş.`,
        evidence: { collectionRatio: Number(oran.toFixed(4)) }
      };
    }
  },
  {
    id: 'R05_ENDORSEMENT_THEN_CLAIM',
    label: 'Zeyilden hemen sonra hasar',
    status: 'active',
    owner: 'fraud',
    rationale:
      'Teminat artırıldıktan kısa süre sonra gelen hasar, artırımın hasar bilgisiyle yapıldığına işaret edebilir.',
    falsePositiveNote:
      'Zeyil çoğu zaman adres/araç değişikliği gibi masum sebeplerle yapılır. Zeyil TÜRÜ bilinmeden bu kural ayrım yapamaz ve bu hâliyle zayıftır.',
    weight: 0.25,
    requires: ['lastEndorsementDate', 'eventDate'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['lastEndorsementDate', 'eventDate']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const gun = gunFarki(facts.lastEndorsementDate, facts.eventDate);
      if (gun === null) return degerlendirilemedi(['lastEndorsementDate', 'eventDate']);
      const tetik = gun >= 0 && gun <= 10;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? `Riziko, son zeyilden ${Math.round(gun)} gün sonra gerçekleşmiş.`
          : `Zeyil ile riziko arası ${Math.round(gun)} gün; eşik 10 gün.`,
        evidence: { daysAfterEndorsement: Math.round(gun), thresholdDays: 10 }
      };
    }
  },
  {
    id: 'R06_HIGH_FREQUENCY',
    label: 'Kısa sürede çok sayıda hasar',
    status: 'active',
    owner: 'fraud',
    rationale:
      'Aynı sigortalının 12 ayda birden çok hasarı, tekrarlayan bir kalıba işaret edebilir.',
    falsePositiveNote:
      'Ticari filo ve yoğun kullanım araçlarında yüksek frekans normaldir. Kural, kullanım tarzı ayrıştırılmadan filoları toplu olarak işaretler.',
    weight: 0.2,
    requires: ['claimCountLast12Months'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['claimCountLast12Months']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const adet = Number(facts.claimCountLast12Months);
      const tetik = adet >= 3;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? `Son 12 ayda ${adet} hasar dosyası.`
          : `Son 12 ayda ${adet} hasar; eşik 3.`,
        evidence: { claimCountLast12Months: adet, threshold: 3 }
      };
    }
  },
  {
    id: 'R07_REOPENED',
    label: 'Yeniden açılmış dosya',
    status: 'active',
    owner: 'hasar',
    rationale:
      'Kapanmış dosyanın yeniden açılması, ek talep ya da tutar şişirme girişimine işaret edebilir.',
    falsePositiveNote:
      'Gizli hasarın sonradan ortaya çıkması ve bedeni hasarda tedavinin uzaması tamamen meşrudur; bu kural tek başına şüphe değildir.',
    weight: 0.15,
    requires: ['reopened'],
    evaluate(facts) {
      if (facts.reopened === null || facts.reopened === undefined) {
        return degerlendirilemedi(['reopened']);
      }
      const tetik = facts.reopened === true;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik ? 'Dosya daha önce kapanıp yeniden açılmış.' : 'Dosya yeniden açılmamış.',
        evidence: { reopened: facts.reopened }
      };
    }
  },
  {
    id: 'R08_CLAIM_AFTER_EXPIRY',
    label: 'Poliçe bitişinden sonraki riziko',
    status: 'active',
    owner: 'hasar',
    rationale:
      'Teminat dışı bir tarihte gerçekleşen riziko, tarihin poliçe dönemine çekilmeye çalışıldığına işaret edebilir.',
    falsePositiveNote:
      'Veri giriş hatası bu kuralı sık tetikler. Tetiklenmesi çoğu zaman FRAUD DEĞİL VERİ KALİTESİ sorunudur ve önce o kontrol edilmelidir.',
    weight: 0.3,
    requires: ['policyEndDate', 'eventDate'],
    evaluate(facts) {
      const missing = eksikAlanlar(facts, ['policyEndDate', 'eventDate']);
      if (missing.length > 0) return degerlendirilemedi(missing);
      const gun = gunFarki(facts.policyEndDate, facts.eventDate);
      if (gun === null) return degerlendirilemedi(['policyEndDate', 'eventDate']);
      const tetik = gun > 0;
      return {
        outcome: tetik ? 'triggered' : 'not_triggered',
        explanation: tetik
          ? `Riziko, poliçe bitişinden ${Math.round(gun)} gün SONRA gerçekleşmiş.`
          : 'Riziko poliçe dönemi içinde.',
        evidence: { daysAfterExpiry: Math.round(gun) }
      };
    }
  }
]);

/** Kural setinin surumu. Kural EKLENIR/DEGISIR/ESIK OYNARSA ARTAR. */
export const FRAUD_RULESET_VERSION = 'claims-fraud-0.1.0-draft';

/**
 * Kayit defteri tutarli mi?
 *
 * Yayin oncesi cagrilir: sahipsiz, gerekcesiz ya da yanlis pozitif notu
 * olmayan bir kural sisteme GIREMEZ.
 */
export function validateRuleRegistry(rules: readonly FraudRule[] = FRAUD_RULES): void {
  const gorulen = new Set<string>();
  for (const kural of rules) {
    if (gorulen.has(kural.id)) throw new Error(`Yinelenen kural kimliği: ${kural.id}`);
    gorulen.add(kural.id);
    if (!kural.rationale.trim()) throw new Error(`${kural.id}: gerekçe zorunludur.`);
    if (!kural.falsePositiveNote.trim()) {
      throw new Error(`${kural.id}: yanlış pozitif notu zorunludur.`);
    }
    if (kural.weight <= 0 || kural.weight > 1) {
      throw new Error(`${kural.id}: ağırlık 0 ile 1 arasında olmalıdır.`);
    }
    if (kural.requires.length === 0) {
      throw new Error(`${kural.id}: en az bir giriş alanı bildirilmelidir.`);
    }
  }
}
