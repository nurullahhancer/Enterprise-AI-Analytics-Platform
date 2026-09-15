/**
 * "Top-N, gruplanmış, sıralanmış" sorular için LLM'e hiç gitmeyen
 * deterministik plan üretici.
 *
 * Ölçüldü: Arayüzün kendi önerdiği hazır soru — "En çok satan ilk 10 ürünü
 * göster" — canlı bir müşteri testinde `PLAN_VALIDATION_FAILED` (HTTP 422)
 * ile başarısız oluyordu. Kök neden mimari: `/api/nlq/query` her soru için
 * (özel "neden düştü" yolu hariç) bir LLM çağrısı GEREKTİRİYOR; sağlayıcı
 * yapılandırılmamışsa istek en baştan reddediliyor, yapılandırılmışsa bile
 * modelin iki denemede de geçerli bir plan üretmesi garanti değil. Ürünün
 * KENDİ önerdiği bir soru, sağlayıcının o anki davranışına bağımlı olmamalı.
 *
 * Bu modül, "en çok satan/en yüksek N X göster" kalıbındaki sorular için
 * planı LLM'siz, tamamen deterministik kurar: bir gruplama kolonu (ör. ürün/
 * bölge/müşteri) + bir ölçü kolonu (ör. adet/miktar) + azalan sıralama +
 * limit. "En çok satan" ifadesi bilerek ADET/miktar toplamına bağlanır —
 * ciro/tutar değil — çünkü kaynakta tek bir ciro kolonu olmayabilir (ör.
 * Online Retail: yalnız Quantity + UnitPrice) ve iki kolonu çarpıp türetilmiş
 * bir "ciro" üretmek bu şemanın (tek kolonlu aggregate) kapsamı dışındadır;
 * ayrıca kullanıcı "satan" derken açıkça HACİM soruyordur.
 *
 * Kapsam bilerek dar tutuldu: yalnız "top-N grupla-sırala" kalıbı. Diğer iki
 * örnek soru ("Aylık toplam satış nedir?", "Bölgeye göre toplam ciroyu en
 * yüksekten sırala") bu koşuda arızalı raporlanmadı; LLM planlayıcısı üzerinde
 * kalmaya devam ediyor.
 */

import { normalizeLabel } from '../ml/parser';
import { ColumnCatalogEntry, PlanLimits, QueryPlan, resolvePlanLimits, validateQueryPlan } from './planSchema';

const TOP_N_INTENT = /(en\s*çok|en\s*fazla|en\s*yüksek|en\s*yuksek)\s*(satan|satılan|satilan|görüntülenen|tercih edilen|getiren|kazandıran|kazandiran)|\bilk\s*\d+\b|top[\s-]?\d+|\bbest[\s-]?sell(ing)?\b|\bbest[\s-]?rated\b/i;
const EXPLICIT_LIMIT = /(?:ilk|top|first)\s*(\d{1,4})|(\d{1,4})\s*(?:tane|adet)?\s*(?:en\s*çok|top)/i;
const DEFAULT_TOP_N = 10;
const MAX_TOP_N = 100;

/** Soru hangi boyutta gruplama istiyor: TR/EN eş anlamlılar başlıklarla eşleşir. */
const DIMENSION_HINTS: Array<{ intent: RegExp; headerHint: RegExp }> = [
  { intent: /ürün|urun|product|item/i, headerHint: /^(description|product|product name|urun|urun adi|item|item name|stockcode|stok kodu)$/i },
  { intent: /bölge|bolge|region|şehir|sehir|city|ülke|ulke|country/i, headerHint: /^(region|bolge|country|ulke|city|sehir|market)$/i },
  { intent: /müşteri|musteri|customer|client/i, headerHint: /^(customer|customerid|musteri|musteri adi|client|client name)$/i },
  { intent: /kategori|category/i, headerHint: /^(category|kategori)$/i },
  { intent: /kanal|channel/i, headerHint: /^(channel|kanal|sales channel)$/i }
];

/** Ölçü: "satan/satılan/sold" -> adet/miktar; kaynakta tek bir ciro kolonu yoksa bu her zaman güvenli varsayımdır. */
const QUANTITY_HEADER = /^(quantity|qty|adet|miktar|satis adedi|units|units sold|lineitem quantity)$/i;
const REVENUE_HEADER = /(ciro|gelir|revenue|sales amount|net sales|net satis|toplam tutar|tutar|amount|total)/i;
const ID_LIKE = /(^id$|_id$| id$|kod$|code$|no$|numarasi$|number$)/i;

function findColumn(catalog: ColumnCatalogEntry[], pattern: RegExp, allowedTypes: Set<string>): ColumnCatalogEntry | undefined {
  return catalog.find((entry) => allowedTypes.has(entry.type) && pattern.test(normalizeLabel(entry.name).replace(/\s+/g, ' ')));
}

function bestDimensionColumn(question: string, catalog: ColumnCatalogEntry[]): ColumnCatalogEntry | undefined {
  const explicitHint = DIMENSION_HINTS.find((hint) => hint.intent.test(question));
  if (explicitHint) {
    const match = findColumn(catalog, explicitHint.headerHint, new Set(['categorical', 'text']));
    if (match) return match;
  }
  // Açık bir ipucu yoksa veya eşleşmediyse: kimlik/tarih olmayan, makul
  // kardinaliteli ilk kategorik kolonu al — "hangi grup" mutlaka bir şeydir,
  // kullanıcıya boş sonuç dönmek yerine en olası grubu öneririz.
  return catalog.find((entry) => entry.type === 'categorical' && !ID_LIKE.test(normalizeLabel(entry.name)));
}

function bestMeasureColumn(question: string, catalog: ColumnCatalogEntry[]): { column: ColumnCatalogEntry; label: string } | undefined {
  const numericTypes = new Set(['numeric', 'currency']);
  const wantsRevenue = /ciro|gelir|revenue|tutar|satış tutarı|satis tutari/i.test(question);
  if (wantsRevenue) {
    const revenue = findColumn(catalog, REVENUE_HEADER, numericTypes);
    if (revenue) return { column: revenue, label: 'toplam_tutar' };
  }
  // "satan/satılan/sold" -> hacim. Bu, kaynakta tek bir ciro kolonu olmasa
  // bile (Online Retail gibi) her zaman doğrudan cevaplanabilir bir metriktir.
  const quantity = findColumn(catalog, QUANTITY_HEADER, numericTypes);
  if (quantity) return { column: quantity, label: 'toplam_adet' };
  const revenueFallback = findColumn(catalog, REVENUE_HEADER, numericTypes);
  if (revenueFallback) return { column: revenueFallback, label: 'toplam_tutar' };
  // Son çare: kimlik/vergi olmayan ilk sayısal kolon.
  const anyNumeric = catalog.find((entry) => numericTypes.has(entry.type) && !ID_LIKE.test(normalizeLabel(entry.name)));
  return anyNumeric ? { column: anyNumeric, label: `toplam_${normalizeLabel(anyNumeric.name).replace(/\s+/g, '_')}` } : undefined;
}

function extractLimit(question: string): number {
  const match = question.match(EXPLICIT_LIMIT);
  const raw = match ? Number(match[1] ?? match[2]) : NaN;
  if (Number.isInteger(raw) && raw > 0) return Math.min(raw, MAX_TOP_N);
  return DEFAULT_TOP_N;
}

/* ─────────────────────────────────────────────────────────────────────────
   EK SABLONLAR

   Olculdu (2026-09-02, 30 taze veri seti / 78 gercekci soru): bu modulun
   kapsami yalnizca "en cok satan ilk N" kalibiydi ve kosuda SIFIR kez
   devreye girdi. Butun sorular LLM'e gitti; saglayici limitine takilan 31
   soru (%40) cevapsiz kaldi. Yani bu dosyanin ustundeki gerekce ("urunun
   kendi onerdigi bir soru saglayicinin o anki davranisina bagimli olmamali")
   pratikte karsilanmiyordu.

   GENISLETME KURALI: sablon yalnizca soru bir kolonu KESIN olarak
   isaretlediginde devreye girer. Belirsizlikte `null` doner ve cagiran LLM
   planlayicisina duser. Yanlis bir deterministik cevap, LLM cevabindan daha
   kotudur; cunku kullanici onu sorgulamaz.
   ───────────────────────────────────────────────────────────────────────── */

/* Sorular `normalizeLabel` ile sadelestirilip ASCII desenlerle eslesir;
   boylece "Kaç", "kac" ve "KAÇ" ayni yola duser. */
const COUNT_WORDS = /\bkac\s+(kayit|satir|adet|tane|fatura|islem|veri|urun|musteri)?\s*(var|bulunuyor|mevcut)\b|\bkayit sayisi\b|\bsatir sayisi\b|\bhow many rows\b|\brow count\b|\brecord count\b/;
const DISTINCT_WORDS = /\bkac\s+(farkli|benzersiz|ayri|essiz)\b|\bdistinct\b|\bunique\b/;
const SUM_WORDS = /\btoplam\b|\btoplami\b|\bsum\b|\btotal\b/;
const AVG_WORDS = /\bortalama\b|\bortalamasi\b|\baverage\b|\bavg\b|\bmean\b/;
const MAX_WORDS = /\ben\s+(yuksek|buyuk|fazla|pahali)\b|\bmaksimum\b|\bmax\b|\bhighest\b|\bmaximum\b/;
const MIN_WORDS = /\ben\s+(dusuk|kucuk|az|ucuz)\b|\bminimum\b|\bmin\b|\blowest\b/;
const GROUP_WORDS = /\bbazinda\b|\bgore\b|\bkirilim\b|\bkiriliminda\b|\bbazli\b|\bher bir\b/;

const NUMERIC_TYPES: ReadonlySet<string> = new Set(['numeric', 'currency']);
const GROUPABLE_TYPES: ReadonlySet<string> = new Set(['categorical', 'text', 'date']);

/**
 * Sorunun icinde gecen bir kolon adini bulur.
 *
 * BELIRSIZLIKTE UNDEFINED DONER. Iki kolon adi ayni uzunlukta eslesiyorsa
 * hangisinin kastedildigi bilinemez; tahmin etmek yerine LLM'e birakilir.
 * Cok kisa adlar (tek harf) kazara eslesmesin diye elenir.
 */
function questionColumn(
  normalizedQuestion: string,
  catalog: ColumnCatalogEntry[],
  allowedTypes: ReadonlySet<string>
): ColumnCatalogEntry | undefined {
  const matches = catalog.filter((entry) => {
    if (!allowedTypes.has(entry.type)) return false;
    const name = normalizeLabel(entry.name).replace(/\s+/g, ' ').trim();
    if (name.length < 2) return false;
    return normalizedQuestion.includes(name);
  });
  if (matches.length === 0) return undefined;

  const longest = matches.reduce((best, entry) =>
    normalizeLabel(entry.name).length > normalizeLabel(best.name).length ? entry : best);
  const longestLength = normalizeLabel(longest.name).length;
  const tied = matches.filter((entry) => normalizeLabel(entry.name).length === longestLength);
  return tied.length === 1 ? longest : undefined;
}

/* Takma ad kullanicinin gordugu TABLO BASLIGIDIR; "sum_ciro" degil
   "toplam_ciro" yazmali. Mevcut top-N sablonu da ayni bicimi kullaniyor. */
const FN_LABEL: Record<string, string> = {
  sum: 'toplam',
  avg: 'ortalama',
  min: 'en_dusuk',
  max: 'en_yuksek',
  count: 'sayi',
  countDistinct: 'benzersiz'
};

function aggregateAlias(fn: string, column: ColumnCatalogEntry): string {
  const etiket = FN_LABEL[fn] ?? fn;
  return `${etiket}_${normalizeLabel(column.name).replace(/\s+/g, '_')}`.slice(0, 80);
}

export interface DeterministicTemplateMatch {
  plan: QueryPlan;
  templateId:
    | 'top_n_grouped'
    | 'grouped_aggregate'
    | 'row_count'
    | 'distinct_count'
    | 'column_aggregate';
  dimensionColumn: string;
  measureColumn: string;
}

/**
 * "En çok satan ilk N X göster" kalıbını tanırsa doğrulanmış bir plan döner;
 * tanımazsa veya gerekli kolonlar bulunamazsa `null` döner (çağıran normal
 * LLM planlayıcısına düşer — bu asla tek yol değildir, yalnız bir kısayoldur).
 */
export function matchDeterministicTemplate(
  question: string,
  catalog: ColumnCatalogEntry[],
  limits: PlanLimits = resolvePlanLimits()
): DeterministicTemplateMatch | null {
  if (!TOP_N_INTENT.test(question)) return matchExtendedTemplate(question, catalog, limits);

  const dimension = bestDimensionColumn(question, catalog);
  const measure = bestMeasureColumn(question, catalog);
  if (!dimension || !measure) return null;
  if (dimension.name === measure.column.name) return null;

  const rawPlan = {
    groupBy: [dimension.name],
    aggregate: [{ fn: 'sum', column: measure.column.name, as: measure.label }],
    orderBy: [{ column: measure.label, direction: 'desc' }],
    limit: extractLimit(question),
    select: [],
    filters: [],
    having: []
  };

  const validation = validateQueryPlan(rawPlan, catalog, limits);
  if (!validation.ok || !validation.plan) return null;

  return {
    plan: validation.plan,
    templateId: 'top_n_grouped',
    dimensionColumn: dimension.name,
    measureColumn: measure.column.name
  };
}


/**
 * Top-N kalibina uymayan sorular icin ek deterministik sablonlar.
 *
 * Sira onemlidir: "kac farkli X" once benzersiz sayima, sonra satir sayimina
 * bakilir; gruplama ifadesi ("bazinda", "gore") tekil olcu sablonlarindan
 * once denenir, cunku "bolgeye gore en yuksek ciro" bir gruplamadir, tekil
 * bir maksimum degil.
 */
function matchExtendedTemplate(
  question: string,
  catalog: ColumnCatalogEntry[],
  limits: PlanLimits
): DeterministicTemplateMatch | null {
  const q = normalizeLabel(question).replace(/\s+/g, ' ').trim();
  if (!q) return null;

  /*
   * NIYET, KOLON ADININ ICINDE ARANMAZ.
   *
   * Olculdu (2026-09-02): "Toplam Max_TemperatureC ne kadar?" sorusu MAKSIMUM
   * sanildi (beklenen 364.350, donen 54) cunku `max` deseni kolon ADININ
   * icinde eslesti. Ayni sekilde "Toplam 10 Min Sampled Avg" minimum sanildi
   * (beklenen 4.246,8, donen 4,9).
   *
   * Cozum: niyet kelimeleri, sorudan kolon adlarinin ILK gecisi cikarildiktan
   * sonra aranir. Ilk gecis cikarilir cunku "Toplam Toplam Tutar" gibi bir
   * soruda kolon adi disindaki "toplam" niyeti tasir ve korunmalidir.
   */
  const qIntent = catalog.reduce((metin, entry) => {
    const ad = normalizeLabel(entry.name).replace(/\s+/g, ' ').trim();
    return ad.length >= 2 ? metin.replace(ad, ' ') : metin;
  }, q).replace(/\s+/g, ' ').trim();

  const build = (
    rawPlan: Record<string, unknown>,
    templateId: DeterministicTemplateMatch['templateId'],
    dimensionColumn: string,
    measureColumn: string
  ): DeterministicTemplateMatch | null => {
    const validation = validateQueryPlan(rawPlan, catalog, limits);
    if (!validation.ok || !validation.plan) return null;
    return { plan: validation.plan, templateId, dimensionColumn, measureColumn };
  };

  // 1) "X bazinda toplam Y" / "X'e gore Y"
  if (GROUP_WORDS.test(qIntent)) {
    const measure = questionColumn(q, catalog, NUMERIC_TYPES);
    const dimension = questionColumn(q, catalog, GROUPABLE_TYPES);
    if (measure && dimension && measure.name !== dimension.name) {
      const fn = AVG_WORDS.test(qIntent) ? 'avg' : 'sum';
      const alias = aggregateAlias(fn, measure);
      return build({
        groupBy: [dimension.name],
        aggregate: [{ fn, column: measure.name, as: alias }],
        orderBy: [{ column: alias, direction: MIN_WORDS.test(qIntent) ? 'asc' : 'desc' }],
        limit: extractLimit(question),
        select: [], filters: [], having: []
      }, 'grouped_aggregate', dimension.name, measure.name);
    }
  }

  // 2) "Kac farkli X var?"
  if (DISTINCT_WORDS.test(qIntent)) {
    const column = questionColumn(q, catalog, new Set([...GROUPABLE_TYPES, ...NUMERIC_TYPES]));
    if (column) {
      return build({
        groupBy: [],
        aggregate: [{ fn: 'countDistinct', column: column.name, as: aggregateAlias('countDistinct', column) }],
        orderBy: [], limit: 1, select: [], filters: [], having: []
      }, 'distinct_count', '', column.name);
    }
    return null;
  }

  // 3) Tekil olcu: toplam / ortalama / en yuksek / en dusuk
  const fn = MAX_WORDS.test(qIntent) ? 'max'
    : MIN_WORDS.test(qIntent) ? 'min'
      : AVG_WORDS.test(qIntent) ? 'avg'
        : SUM_WORDS.test(qIntent) ? 'sum'
          : null;
  if (fn) {
    const column = questionColumn(q, catalog, NUMERIC_TYPES);
    if (column) {
      return build({
        groupBy: [],
        aggregate: [{ fn, column: column.name, as: aggregateAlias(fn, column) }],
        orderBy: [], limit: 1, select: [], filters: [], having: []
      }, 'column_aggregate', '', column.name);
    }
    // Kolon cozulemedi: tahmin etmek yerine LLM'e birak.
    return null;
  }

  // 4) "Kac kayit var?" — kolon gerektirmez, belirsizlik yoktur.
  if (COUNT_WORDS.test(qIntent)) {
    return build({
      groupBy: [],
      aggregate: [{ fn: 'count', as: 'kayit_sayisi' }],
      orderBy: [], limit: 1, select: [], filters: [], having: []
    }, 'row_count', '', '');
  }

  return null;
}
