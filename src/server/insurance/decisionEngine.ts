/**
 * KARAR ZARFI (DecisionEnvelope) — sinyalleri tek denetlenebilir karara
 * birlestirir (YAPILACAK P6).
 *
 * ── KARAR NEDEN "ZARF" ──────────────────────────────────────────────────────
 *
 * Bir skor tek basina denetlenemez. Denetci ve hasar uzmani sunu sorar:
 * "Bu karar HANGI kurallarla, HANGI surumle, HANGI veriyle uretildi ve bugun
 * ayni girdiyle ayni sonucu verir mi?"
 *
 * Zarf bu sorulari cevaplayacak her seyi TASIR: neden kodlari, kanit, kural
 * seti surumu ve degerlendirilemeyen kurallar.
 *
 * ── YENIDEN URETILEBILIRLIK ─────────────────────────────────────────────────
 *
 * P6 testi: "Ayni girdiye ayni kural surumu DETERMINISTIK sonuc vermelidir."
 * Bu yuzden karar hesabinda `Date.now()`, rastgelelik ya da harici cagri
 * KULLANILMAZ. `createdAt` disaridan verilebilir; verilmezse yalnizca damga
 * icin uretilir ve SKORA GIRMEZ.
 *
 * ── DEGERLENDIRILEMEYEN KURAL SKORU DUSURMEZ ────────────────────────────────
 *
 * Bir kural veri eksikliginden calisamadiysa, o kuralin agirligi paydadan
 * DUSULUR. Aksi halde veri eksikligi otomatik olarak "daha az riskli" sonucu
 * uretirdi — yani veri saklamak dosyayi temiz gosterirdi. Bu, kotuye
 * kullanilabilir bir tesvik olurdu.
 *
 * Bunun yerine kac kuralin degerlendirilemedigi zarfta AYRICA raporlanir:
 * "%40 skor, ama 8 kuraldan 5'i degerlendirilemedi" bambaska bir cumledir.
 */

import crypto from 'node:crypto';
import {
  FRAUD_RULES,
  FRAUD_RULESET_VERSION,
  type ClaimFacts,
  type FraudRule,
  type RuleEvaluation
} from './fraudRules';

/** Skor bandi. */
export type DecisionBand = 'LOW' | 'MEDIUM' | 'HIGH' | 'INSUFFICIENT_DATA';

export type RecommendedAction = 'NO_ACTION' | 'MANUAL_REVIEW' | 'PRIORITY_REVIEW' | 'COLLECT_DATA';

export interface DecisionEnvelope {
  decisionId: string;
  /** TOKENLESTIRILMIS hasar kimligi; ham numara zarfa girmez. */
  claimKey: string;
  decisionType: 'CLAIM_REVIEW_PRIORITY';
  /** 0-1. Degerlendirilebilen kurallarin agirlikli orani. */
  score: number | null;
  band: DecisionBand;
  /** Tetiklenen kurallarin kimlikleri; uzmana gosterilen gerekce. */
  reasonCodes: string[];
  /** Her kuralin ciktisi — kanitin tamami. */
  evaluations: RuleEvaluation[];
  ruleSetVersion: string;
  /** Bu surumde model YOK; alan bilerek bos birakildi. */
  modelVersion: null;
  recommendedAction: RecommendedAction;
  /**
   * Karar OTOMATIK UYGULANMAZ.
   *
   * P6 bir ONERI sistemidir; aksiyon P8'in insan onayi akisina baglidir.
   * Bu alan her zaman `true`dur ve bilerek sabittir: otomatik aksiyon,
   * dogrulanmamis taslak kurallarla musteriyi etkilemek olurdu.
   */
  requiresHumanApproval: true;
  /** Degerlendirilemeyen kural sayisi; skorun ne kadar eksik bilgiye dayandigi. */
  notEvaluatedCount: number;
  evaluatedCount: number;
  createdAt: string;
}

export interface DecisionOptions {
  /** Yalnizca bu durumdaki kurallar calisir. Varsayilan: `active`. */
  includeStatuses?: readonly ('draft' | 'active' | 'retired')[];
  /** Deterministik testler icin sabitlenebilir. Skora GIRMEZ. */
  createdAt?: string;
  rules?: readonly FraudRule[];
  ruleSetVersion?: string;
}

/**
 * Skorun anlamli sayilmasi icin degerlendirilmesi gereken en az AGIRLIK orani.
 *
 * Bunun altinda skor uretilmez (`null`) ve band `INSUFFICIENT_DATA` olur:
 * kurallarin ucte ikisi calisamamisken "%20 risk" demek, sayiya sahte bir
 * kesinlik yuklemektir.
 */
const MIN_EVALUATED_WEIGHT_RATIO = 0.5;

/**
 * BANT, ORANA DEGIL ATESLENEN MUTLAK KANITA BAGLIDIR.
 *
 * ── ILK TASARIM YANLISTI ────────────────────────────────────────────────────
 *
 * Bant once skora (= atesleyen agirlik ÷ degerlendirilen agirlik) baglanmisti.
 * Sentetik portfoyde calistirilinca sonuc olculdu ve TERS oldugu goruldu:
 *
 *   Tum kurallar degerlendirilebiliyorsa toplam agirlik 1.80'dir ve TEK bir
 *   kuralin ateslemesi en fazla 0.30/1.80 = %16.7 uretir. Yani neredeyse
 *   hicbir tek sinyal esigi gecemiyordu.
 *
 *   Daha kotusu: bir dosyada veri EKSIK oldugunda payda kuculuyor ve ayni tek
 *   sinyal esigi GECIYORDU. Sonuc olarak VERISI EKSIK DOSYA, VERISI TAM
 *   DOSYADAN DAHA COK YUZEYE CIKIYORDU. Bu tam tersi olmaliydi.
 *
 * ── DOGRU MODEL ─────────────────────────────────────────────────────────────
 *
 * Bir kural ateslendiyse, o kuralin belgeledigi kalip DOSYADA VARDIR. Kural
 * zaten bunun icin yazilmistir; uzman bakmalidir. Dolayisiyla:
 *
 *   ateslenen agirlik = 0            → LOW    (bakilacak bir sey yok)
 *   0 < ateslenen < 0.45             → MEDIUM (en az bir kalip var)
 *   ateslenen >= 0.45                → HIGH   (birden fazla/guclu kalip)
 *
 * Bu mutlak olcu degerlendirilebilirlikten BAGIMSIZDIR; veri eksikligi artik
 * bandi yukseltemez. Eksik verinin kendisi ayrica `INSUFFICIENT_DATA` ile
 * raporlanir.
 *
 * `score` sirlama icin korunur (kuyrukta hangi dosya once gorunecek).
 *
 * Esikler sabit degildir: `backtestRules` bir degisikligin kac dosyayi kuyruga
 * sokacagini ONCEDEN gosterir ve her sirket kendi inceleme kapasitesine gore
 * ayarlar.
 */
const TRIGGERED_WEIGHT_HIGH = 0.45;

function bandBelirle(tetiklenenAgirlik: number): DecisionBand {
  if (tetiklenenAgirlik >= TRIGGERED_WEIGHT_HIGH) return 'HIGH';
  if (tetiklenenAgirlik > 0) return 'MEDIUM';
  return 'LOW';
}

function aksiyonBelirle(band: DecisionBand): RecommendedAction {
  if (band === 'INSUFFICIENT_DATA') return 'COLLECT_DATA';
  if (band === 'HIGH') return 'PRIORITY_REVIEW';
  if (band === 'MEDIUM') return 'MANUAL_REVIEW';
  return 'NO_ACTION';
}

/**
 * Karar kimligi — ICERIKTEN turetilir, rastgele DEGIL.
 *
 * Ayni girdi + ayni kural surumu ayni kimligi uretir. Bu, "yeniden
 * uretilebilirlik" testini kimlik duzeyinde de saglar ve ayni kararin iki kez
 * kaydedilmesini tespit edilebilir kilar.
 */
function kararKimligi(claimKey: string, ruleSetVersion: string, reasonCodes: string[]): string {
  const govde = [claimKey, ruleSetVersion, [...reasonCodes].sort().join(',')].join(' ');
  return `dec_${crypto.createHash('sha256').update(govde, 'utf8').digest('hex').slice(0, 24)}`;
}

/**
 * Hasar dosyasi icin karar zarfi uretir.
 *
 * DETERMINISTIKTIR: ayni `facts` + ayni kural seti = ayni zarf (yalnizca
 * `createdAt` degisir, o da skora girmez).
 */
export function evaluateClaim(facts: ClaimFacts, options: DecisionOptions = {}): DecisionEnvelope {
  const kurallar = options.rules ?? FRAUD_RULES;
  const durumlar = options.includeStatuses ?? (['active'] as const);
  const ruleSetVersion = options.ruleSetVersion ?? FRAUD_RULESET_VERSION;

  const calisacak = kurallar.filter((kural) => durumlar.includes(kural.status));

  const evaluations: RuleEvaluation[] = [];
  let tetiklenenAgirlik = 0;
  let degerlendirilenAgirlik = 0;
  let toplamAgirlik = 0;
  const reasonCodes: string[] = [];

  for (const kural of calisacak) {
    toplamAgirlik += kural.weight;
    const sonuc = kural.evaluate(facts);
    evaluations.push({ ruleId: kural.id, ...sonuc });

    if (sonuc.outcome === 'not_evaluated') continue;

    // Degerlendirilemeyen kural paydaya GIRMEZ: veri eksikligi dosyayi
    // otomatik olarak "daha temiz" gostermemelidir.
    degerlendirilenAgirlik += kural.weight;
    if (sonuc.outcome === 'triggered') {
      tetiklenenAgirlik += kural.weight;
      reasonCodes.push(kural.id);
    }
  }

  const notEvaluatedCount = evaluations.filter((e) => e.outcome === 'not_evaluated').length;
  const evaluatedCount = evaluations.length - notEvaluatedCount;

  const kapsamOrani = toplamAgirlik > 0 ? degerlendirilenAgirlik / toplamAgirlik : 0;

  let score: number | null;
  let band: DecisionBand;
  if (degerlendirilenAgirlik === 0 || kapsamOrani < MIN_EVALUATED_WEIGHT_RATIO) {
    // Sahte kesinlik uretmemek icin skor VERILMEZ.
    score = null;
    band = 'INSUFFICIENT_DATA';
  } else {
    score = Number((tetiklenenAgirlik / degerlendirilenAgirlik).toFixed(4));
    // Bant SKORA degil ateslenen MUTLAK agirliga bakar (bkz. yukaridaki not).
    band = bandBelirle(tetiklenenAgirlik);
  }

  return {
    decisionId: kararKimligi(facts.claimKey, ruleSetVersion, reasonCodes),
    claimKey: facts.claimKey,
    decisionType: 'CLAIM_REVIEW_PRIORITY',
    score,
    band,
    reasonCodes,
    evaluations,
    ruleSetVersion,
    modelVersion: null,
    recommendedAction: aksiyonBelirle(band),
    requiresHumanApproval: true,
    notEvaluatedCount,
    evaluatedCount,
    createdAt: options.createdAt ?? new Date().toISOString()
  };
}

export interface BacktestResult {
  ruleSetVersion: string
  total: number;
  byBand: Record<DecisionBand, number>;
  /** Kural bazinda tetiklenme sayisi; esik ayarlamak icin. */
  triggerCountByRule: Record<string, number>;
  /** Kural bazinda degerlendirilememe sayisi; veri boslugunu gosterir. */
  notEvaluatedByRule: Record<string, number>;
}

/**
 * Kural seti geriye donuk calistirilir (backtest).
 *
 * ── NEDEN GEREKLI ───────────────────────────────────────────────────────────
 *
 * Bir esigi degistirmenin kac dosyayi inceleme kuyruguna sokacagi ONCEDEN
 * bilinmelidir. Kapasitesi gunde 50 dosya olan bir ekibe 4.000 dosya
 * gonderen bir kural seti, teknik olarak dogru olsa da KULLANILAMAZ.
 *
 * `notEvaluatedByRule` ayrica veri bosluklarini gosterir: bir kural
 * dosyalarin %90'inda calisamiyorsa sorun kuralda degil BESLEMEDEDIR.
 */
export function backtestRules(
  facts: readonly ClaimFacts[],
  options: DecisionOptions = {}
): BacktestResult {
  const byBand: Record<DecisionBand, number> = {
    LOW: 0,
    MEDIUM: 0,
    HIGH: 0,
    INSUFFICIENT_DATA: 0
  };
  const triggerCountByRule: Record<string, number> = {};
  const notEvaluatedByRule: Record<string, number> = {};

  for (const dosya of facts) {
    const zarf = evaluateClaim(dosya, options);
    byBand[zarf.band] += 1;
    for (const degerlendirme of zarf.evaluations) {
      if (degerlendirme.outcome === 'triggered') {
        triggerCountByRule[degerlendirme.ruleId] = (triggerCountByRule[degerlendirme.ruleId] ?? 0) + 1;
      }
      if (degerlendirme.outcome === 'not_evaluated') {
        notEvaluatedByRule[degerlendirme.ruleId] = (notEvaluatedByRule[degerlendirme.ruleId] ?? 0) + 1;
      }
    }
  }

  return {
    ruleSetVersion: options.ruleSetVersion ?? FRAUD_RULESET_VERSION,
    total: facts.length,
    byBand,
    triggerCountByRule,
    notEvaluatedByRule
  };
}
