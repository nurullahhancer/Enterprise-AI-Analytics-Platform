/**
 * ML pipeline: forecasting, anomaly detection, segmentation, dashboard widgets.
 * All heavy computation lives here; routes just call these pure functions.
 */

import logger from '../../lib/logger';
import { resolveFinancialDocuments } from '../shared/financialDocument';
import {
  columnToNumbers, parseCsvShared, toNumber, normalizeLabel, findColumn,
  parseFlexibleDate, parseDateWithOrder, inferDateOrder, dateOrderEvidence, DateOrderEvidence, formatDateOnly, inferColumnKind, ColumnKind
} from './parser';
import { buildSegments, buildValidatedForecast, detectAnomalies, SeriesPoint } from './forecastEngine';
import { resolveCurrencyContract } from '../shared/currencyContract';
import { semanticColumnIndex } from '../intelligence/semanticMapper';
import type { SemanticColumnMapping } from '../intelligence/types';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ForecastPoint { row: string; actual?: number; predicted: number }
export interface AnomalyPoint  { index: number; name: string; value: number; z: number }

/**
 * Tahminin neye dayandığı ve neyin garantisi olmadığı.
 *
 * Ekrandaki büyük yüzde, geçmiş veriye **uyum** skorudur; gelecekteki isabet
 * ölçüsü değildir (kodun kendi yorumu da bunu söylüyordu ama ekran "Uyum
 * Skoru" başlığıyla otoriter bir sayı gösteriyordu). Bir bakkal bu sayıyı
 * "tahmin %55 doğru" diye okur. Ürün, neyin ölçüldüğünü ve daha iyi bir
 * tahmin için neyin gerektiğini kendisi söylemek zorunda.
 */
export interface ForecastReadiness {
  level: 'good' | 'limited' | 'insufficient';
  /** Zaman ekseni olarak kullanılan kolon; yoksa tahmin sıra numarasına dayanır. */
  dateColumn: string | null;
  /** Seride kaç zaman noktası var (gün veya seçilen dönem). */
  timePoints: number;
  periodLabel: string;
  /** Kullanıcının yapabileceği somut şeyler. */
  requirements: string[];
  /** Her durumda geçerli olan dürüst sınırlar. */
  caveats: string[];
  headline: string;
}

export interface MlForecastResult {
  filename: string;
  model: string;
  targetColumn: string | null;
  rowCount: number;
  featureCount: number;
  trainRows: number;
  testRows: number;
  confidence: number;
  accuracy: number;
  metrics: { mae: number; rmse: number; r2: number; rawConfidence: number };
  debug: Record<string, unknown>;
  series: Array<{ row: string; actual: number; predicted: number }>;
  forecast: Array<{ row: string; predicted: number }>;
  anomalies: AnomalyPoint[];
  readiness: ForecastReadiness;
  /**
   * Motorun sessizce aldigi kararlarin makine-okunur listesi (`KOD: aciklama`).
   *
   * `readiness.requirements` kullaniciya YAZI yazar; bu alan cagiran KODUN
   * dallanabilmesi icindir. Ikisi ayni olayi anlatabilir, ama bir metni
   * `includes('tarih')` ile yoklamak kirilgan bir sozlesmedir.
   *
   * `buildFullValidatedAnalysis` bu listeyi zaten uretiyordu; `buildMlForecast`
   * uretmiyordu, yani ayni motorun iki girisi farkli seyler soyluyordu.
   */
  warnings: string[];
  /**
   * Kaynak kumesi sabit tutuldugunda ("ayni magaza satislari") ortaya cikan
   * ALTERNATIF seri ve tahmini. Yalnizca kapsam kaydiginda ve bir kaynak kolonu
   * bulunabildiginde dolar.
   *
   * Ana seri DEGISTIRILMEZ: kullanici "gunluk toplam" istedi, sistem onun
   * yerine sessizce baska bir buyuklugu tahmin etmez. Bu alan, kullanicinin
   * bilerek secebilecegi ikinci bir okumadir.
   */
  coverageAdjusted: CoverageAdjustedSeries | null;
  /**
   * Bu sonucu HANGI motor uretti.
   *
   * Urunde iki tahmin motoru var ve kaliteleri esit DEGIL:
   *   `ml_service` — Python/FastAPI ana motor. 71 serilik referans korpusta
   *                  naif tabani %75,7 oraninda geciyor (MASE medyan 0,676).
   *   `builtin`    — TypeScript yerlesik motor. Ana servise ulasilamadiginda
   *                  devreye girer. Olculen dokuz dosyanin BESINDE naif tabandan
   *                  kotu (cok baslangicli MASE 0,62-2,55).
   *
   * Hangisinin calistigi kullaniciya SOYLENMEZSE, ayni urun sessizce cok farkli
   * kalitede sonuc verir ve kullanici bunu bilemez. Bu, urunun butun durustluk
   * iddiasinin tam ortasindaki bir acikti.
   *
   * `buildMlForecast` her zaman yerlesik motordur; ana motoru `/api/ml/analyze`
   * yolu dener ve yalnizca ulasilamazsa buraya duser.
   */
  engine: 'builtin';
}

export interface CoverageAdjustedSeries {
  /** Kaynak kimligini tasiyan kolon (magaza/sensor/sube). */
  sourceColumn: string;
  /** Seri boyunca en az bir kez veri gonderen kaynak sayisi. */
  totalSources: number;
  /** Donemlerin en az `coverageThreshold` kadarinda veri gonderen kaynak sayisi. */
  stableSources: number;
  coverageThreshold: number;
  series: Array<{ row: string; actual: number }>;
  forecast: Array<{ row: string; predicted: number }>;
  model: string;
  confidence: number | null;
  /** Bu serinin ana seriden NE FARKI oldugunu anlatan cumle. */
  note: string;
}

export interface MlInsightsResult {
  forecast: {
    type: string; confidence: number; targetColumn: string | null;
    model: string; metrics: Record<string, number>;
    debug: Record<string, unknown>;
    data: Array<{ row: string; predicted: number }>;
  };
  anomalies: {
    type: string; confidence: number; model: string;
    data: Array<{ label: string; value: number; score: number }>;
  };
  segments: {
    type: string; confidence: number; model: string;
    data: Array<{ label: string; count: number; averageValue: number }>;
  };
}

export interface DatasetSummary {
  filename: string;
  rowCount: number;
  columnCount: number;
  columns: string[];
  regionColumn: string | null;
  valueColumn: string | null;
  costColumn: string | null;
  churnColumn: string | null;
  returnColumn: string | null;
  /**
   * Karışık para birimi çevrilemiyorsa `null` — 1000 TL ile 1000 USD'nin
   * toplamı diye bir büyüklük yoktur.
   */
  totalRevenue: number | null;
  totalCost: number | null;
  churnRate: number | null;
  returnRate: number | null;
  grossMargin: number | null;
  /** Veride görülen para birimleri (alfabetik). Kolon yoksa boş dizi. */
  currencies: string[];
  /** Tutarların raporlandığı birim; karışık ve çevrilemiyorsa null. */
  reportingCurrency: string | null;
  /**
   * `metric: 'count'` ise `ciro` alanı parasal toplam değil grup satır sayısıdır;
   * arayüz para formatı uygulamaz.
   */
  chartData: Array<{ name: string; ciro: number; maliyet: number; churn: number | null; metric?: 'money' | 'count' }>;
}

export interface DataProfile {
  rowCount: number;
  columnCount: number;
  datasetType: string;
  columns: Array<{
    name: string; type: ColumnKind; nullRate: number; uniqueCount: number;
    min: number | null; max: number | null; mean: number | null;
    topValues: Array<{ value: string; count: number }>;
  }>;
}

export interface DashboardWidget {
  id: string; type: string; title: string;
  score: number; confidence?: number; data: unknown;
}

export interface DashboardTemplate {
  key: 'retail' | 'finance' | 'hr' | 'inventory' | 'operations' | 'feedback' | 'insurance' | 'general';
  label: string;
  reason: string;
}

export interface AutoInsights {
  generatedAt: string;
  datasetType: string | null;
  rowCount: number;
  summary: string;
  items: Array<{ title: string; description: string; severity: 'info'|'success'|'warning'; score: number }>;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

function linearConfidence(values: number[]): number {
  const n = values.length;
  if (n < 3) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  if (mean === 0 || variance === 0 || !values.some((v) => v !== 0)) return 0;
  const xMean = (n - 1) / 2;
  const slopeDen = values.reduce((s, _, i) => s + (i - xMean) ** 2, 0);
  const slope = slopeDen === 0 ? 0 : values.reduce((s, v, i) => s + (i - xMean) * (v - mean), 0) / slopeDen;
  const intercept = mean - slope * xMean;
  const rmse = Math.sqrt(values.reduce((s, v, i) => s + (v - (intercept + slope * i)) ** 2, 0) / n);
  return Math.max(0.35, Math.min(0.95, 1 - Math.min(1, Math.abs(rmse / mean))));
}

function aggregateByFixedPeriod(
  series: Array<{ row: string; actual: number }>,
  periodDays: number
): Array<{ row: string; actual: number }> {
  const dated = series
    // `row` bu noktada zaten ISO biçimli (yyyy-aa-gg); sıra belirsizliği yok.
    .map((p) => ({ ...p, date: parseFlexibleDate(p.row) }))
    .filter((p): p is { row: string; actual: number; date: Date } => p.date !== null)
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  if (dated.length === 0) return [];
  const startTime = dated[0].date.getTime();
  const groups = new Map<number, { start: Date; end: Date; actual: number }>();
  dated.forEach((p) => {
    const bucket = Math.floor((p.date.getTime() - startTime) / (periodDays * 86_400_000));
    const cur = groups.get(bucket) ?? { start: p.date, end: p.date, actual: 0 };
    cur.end = p.date; cur.actual += p.actual;
    groups.set(bucket, cur);
  });
  return Array.from(groups.entries())
    .sort(([a], [b]) => a - b)
    .map(([, g]) => ({ row: `${formatDateOnly(g.start)} / ${formatDateOnly(g.end)}`, actual: Math.round(g.actual * 100) / 100 }));
}

function pickDateColumn(headers: string[], body: string[][]) {
  const candidates = headers.map((header, i) => {
    const values = body.map((r) => r[i] ?? "").filter((v) => v.trim().length > 0);
    const validCount = values.filter((v) => parseFlexibleDate(v) !== null).length;
    const invalidCount = values.length - validCount;
    const normalizedHeader = normalizeLabel(header);
    const headerScore = /date|tarih|zaman|time|gun|ay|month/.test(normalizedHeader) ? 2 : 0;
    /**
     * Fatura/sipariş tutarını, tahsil edildiği veya vadesinin geldiği
     * güne taşımak tahakkuk serisini sessizce nakit serisine çevirir. Bir
     * ödeme/vade kolonu daha dolu olsa bile belgenin oluştuğu tarih işlem
     * tahmininin varsayılan zaman eksenidir. Nakit hedefi açıkça seçildiğinde
     * ödeme tarihini kullanmak ayrı bir hedef-semantik kararıdır; genel tarih
     * sezgisi bu anlamı kendiliğinden uydurmamalıdır.
     */
    const semanticPriority = /belge.*tarih|document.*date|invoice.*date|fatura.*tarih|siparis.*tarih|order.*date|islem.*tarih|transaction.*date|posting.*date/.test(normalizedHeader)
      ? 1.5
      : /tahsilat|odeme|payment|paid|vade|due/.test(normalizedHeader)
        ? -0.5
        : 0;
    const ratio = values.length === 0 ? 0 : validCount / values.length;
    return { index: i, header, validCount, invalidCount, score: ratio + headerScore + semanticPriority };
  });
  const best = candidates.sort((a, b) => b.score - a.score)[0];
  return best && best.validCount > 0 && best.score >= 0.65
    ? { index: best.index, header: best.header, invalidCount: best.invalidCount, validCount: best.validCount }
    : { index: -1, header: null, invalidCount: 0, validCount: 0 };
}

interface TargetCandidate {
  header: string;
  index: number;
  parsedCount: number;
  nonZeroCount: number;
  missingCount: number;
  zeroCount: number;
  score: number;
  columnType: ColumnKind;
  /** Yalnız türetilmiş hedeflerde (ör. Adet × Birim Fiyat) doludur. */
  derivedValues?: Array<number | null>;
}

/**
 * Sütun 1,2,3... gibi sabit adımla artan benzersiz bir sayaç mı?
 *
 * Böyle bir kolon satır kimliğidir, iş metriği değildir. Ölçüldü: tam kapsamı
 * ve yüksek varyansı olduğu için skorlayıcıda gerçek metrikle AYNI puanı
 * alıyordu; `15-bike-sharing.csv` dosyasında `cnt` (kiralama sayısı) varken
 * hedef olarak `instant` (satır sayacı) seçiliyordu.
 */
function looksLikeRowIndex(values: number[], rowCount: number): boolean {
  if (values.length < 10 || values.length < rowCount * 0.9) return false;
  // Sabit adım aramak yetmiyor: `15-bike-sharing.csv` dosyasında `instant`
  // sütunu 1, 2, 4, 6, 7... diye ilerliyor (veri saatlik kümenin alt örneği)
  // ve sabit adım testi bunu kaçırıyordu.
  //
  // Ayırt edici özellik: sayaç KESİNTİSİZ ARTAR, TAM SAYIDIR ve değer aralığı
  // satır sayısı mertebesindedir. Kümülatif ciro da artar ve tam sayı olabilir
  // ama aralığı satır sayısıyla orantısızdır (10 bin satırda milyonlar), bu
  // yüzden aralık oranı üst sınırla korunuyor.
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] <= values[i - 1]) return false;
    if (!Number.isInteger(values[i])) return false;
  }
  if (!Number.isInteger(values[0])) return false;
  const span = values[values.length - 1] - values[0];
  const ratio = span / Math.max(1, rowCount);
  return ratio >= 0.5 && ratio <= 5;
}

/**
 * Sütun sayısal görünen bir KATEGORİ KODU mu? (mevsim=1..4, ay=1..12, saat=0..23)
 *
 * Ölçüldü: `15-bike-sharing.csv` dosyasında hedef olarak önce `instant`
 * (satır sayacı), o elendikten sonra `season` (1..4) seçiliyordu — oysa
 * dosyada `cnt` (kiralama adedi) var. Bu kolonlar tam kapsam ve sıfırdan
 * büyük varyansa sahip olduğu için skorlayıcıda gerçek ölçüyle aynı puanı
 * alıyor, başlık sırasında önce geldikleri için kazanıyorlardı.
 *
 * Ayırt edici özellik: az sayıda farklı TAM SAYI değeri, çok sayıda satıra
 * yayılmış. Gerçek bir ölçü (adet, tutar) bu kadar dar bir değer kümesine
 * sıkışmaz. Küçük dosyalarda yanlış eleme yapmamak için satır alt sınırı var.
 */
/** Başlık bir ÖLÇÜ adı mı? (adet, puan, süre...) */
// "saat"/"hour" çıplak hâlde GÜNÜN SAATİdir (0..23 kategori kodu), çoğul veya
// iyelik hâlinde SÜRE ÖLÇÜSÜdür ("time in hours", "çalışma saati"). Ayrım
// buradan yapılıyor; aksi hâlde `16-seoul-bike.csv` dosyasındaki `Hour`
// kolonu ölçü sayılıp kategori elemesinden kaçıyordu.
const MEASURE_NAME = /adet|sayi|count|miktar|quantity|qty|tutar|amount|ciro|gelir|revenue|sales|satis|toplam|total|puan|score|rating|oran|rate|sure|duration|hours|saati|saatleri|productivity|uretkenlik|fiyat|price|stok|stock/;
/** Başlık bir GRUP etiketi mi? (ekip, sebep, kategori...) */
const GROUP_NAME = /team|ekip|grup|group|kategori|category|tur|type|sinif|class|bolge|region|sebep|reason|durum|status|season|mevsim|kod|code|segment|kanal|channel|departman|department|vardiya|shift/;
/** Takvim parçaları da kategori kodudur: ay=1..12, gün=1..31, çeyrek=1..4. */
const CALENDAR_PART = /(^|_| )(month|ay|day|gun|year|yil|week|hafta|quarter|ceyrek|weekday|holiday|workingday)($|_| )/;
/**
 * Fiziksel/çevresel ölçümler iş hedefi değil, GİRDİdir.
 *
 * Ölçüldü: `15-bike-sharing.csv` dosyasında sayaç ve kategori kodları
 * elendikten sonra hedef olarak `temp` (normalize sıcaklık, 0..1 ondalık)
 * seçiliyordu — oysa dosyanın iş metriği `cnt` (kiralama adedi). Sıcaklık
 * ondalık olduğu için kategori testine takılmıyor; adıyla ayrılması gerekir.
 * Bir işletme sıcaklığı tahmin etmek istemez, sıcaklığın etkilediği talebi
 * tahmin etmek ister.
 */
const ENVIRONMENT_NAME = /(^|_| )(temp|atemp|sicaklik|hum|nem|humidity|windspeed|ruzgar|wind|visibility|gorus|dew|solar|rainfall|yagis|snowfall|kar|pressure|basinc|weather|hava)($|_| )/;
/**
 * Plan/hedef kolonları gerçekleşen değildir.
 *
 * Ölçüldü: `12-garment-productivity.csv` dosyasında hem `targeted_productivity`
 * hem `actual_productivity` var; ikisi de ölçü adı taşıdığı için eşit puan
 * alıyor ve başlık sırası nedeniyle hedef olan seçiliyordu. Bir işletme planı
 * değil GERÇEKLEŞENİ tahmin etmek ister; plan zaten bilinen bir sayıdır.
 */
const PLAN_NAME = /(^|_| )(target|targeted|hedef|hedeflenen|planned|plan|budget|butce|expected|beklenen|forecast|ongoru)($|_| )/;

function looksLikeCategoryCode(header: string, values: number[], rowCount: number): boolean {
  if (rowCount < 50 || values.length < rowCount * 0.9) return false;
  if (!values.every((value) => Number.isInteger(value))) return false;
  const distinct = new Set(values).size;
  const nh = normalizeLabel(header);
  // Yapı tek başına yetmiyor: `rating` (1..5) ile `team` (1..12) yapısal
  // olarak AYNI görünür, ama biri ölçü diğeri grup etiketidir. Ölçüldü —
  // eşiği yapısal olarak gevşetmek `14-restaurant-ratings.csv` dosyasında
  // doğru olan `rating` seçimini bozuyordu. Bu yüzden ad sinyali belirleyici:
  // ölçü adı taşıyan kolon elenmez, grup adı taşıyan daha geniş bir dağılımda
  // bile elenir.
  if (MEASURE_NAME.test(nh)) return false;
  // Ölçüt "kaç farklı değer var" değil, "her değer ortalama kaç kez
  // tekrarlanıyor" — böylece dosya boyutundan bağımsız olur. Oran tabanlı ilk
  // sürüm (farklı/toplam < 0.01) büyük dosyalarda çalışıyor, 200 satırlık bir
  // dosyada 0..23 saat kolonunu kaçırıyordu.
  const isLabelName = GROUP_NAME.test(nh) || CALENDAR_PART.test(nh);
  if (distinct > (isLabelName ? 60 : 30)) return false;
  return values.length / distinct >= 4;
}

function selectTargetColumn(headers: string[], body: string[][], filename = "dataset.csv") {
  // Adet/sayı cezası yalnızca gerçek bir ciro kolonu VARKEN anlamlıdır.
  //
  // Ölçüldü: ceza koşulsuz uygulandığında, ciro kolonu bulunmayan dosyalarda
  // asıl iş metriğini eliyordu — `16-seoul-bike.csv` dosyasında hedef
  // "Rented Bike Count" olmalıyken (-2 ceza aldığı için) "Hour" seçiliyordu
  // ve %70/%30 tutma testinde MASE 255 çıkıyordu. Birçok işletme için sayının
  // kendisi metriktir: kiralama adedi, ziyaretçi sayısı, satılan birim.
  const revenueColumnExists = headers.some((header) => {
    const nh = normalizeLabel(header);
    return /ciro|gelir|revenue|sales|satis|amount|tutar|toplam|total|net|brut|matrah/.test(nh)
      && !/(^|_)(kdv|vergi|tax|vat|stopaj|tevkifat|otv)(_|$)/.test(nh);
  });
  const numericColumns: TargetCandidate[] = headers
    .map((header, i): TargetCandidate => {
      const rawValues = body.map((r) => r[i] ?? "");
      const parsedValues = columnToNumbers(rawValues).filter((v): v is number => v !== null);
      const columnType = inferColumnKind(header, rawValues, parsedValues);
      const nonZeroCount = parsedValues.filter((v) => v !== 0).length;
      const mean = parsedValues.length === 0 ? 0 : parsedValues.reduce((s, v) => s + v, 0) / parsedValues.length;
      const variance = parsedValues.length === 0 ? 0 : parsedValues.reduce((s, v) => s + (v - mean) ** 2, 0) / parsedValues.length;
      const nh = normalizeLabel(header);
      const totalValueHint = /ciro|gelir|revenue|sales|satis|amount|tutar|toplam|total|net|brut|matrah/.test(nh) ? 6 : 0;
      // Vergi kolonu bir işletmenin "toplam değeri" değildir: KDV tahsil edilip
      // devlete aktarılır. Ciro kolonuyla aynı puanı alırsa panonun başlık
      // metriği KDV'yi gösterebiliyordu.
      const taxPenalty = /(^|_)(kdv|vergi|tax|vat|stopaj|tevkifat|otv)(_|$)|kdv|vergi/.test(nh) ? -4 : 0;
      const unitPriceHint = /fiyat|price/.test(nh) ? 2 : 0;
      const weakHint = revenueColumnExists && /birim|unit|adet|quantity|qty|miktar|count|sayi|number/.test(nh) ? -2 : 0;
      const idPenalty = /(^id$| id$|_id|kod|code|telefon|phone|email|mail)/.test(nh) ? -5 : 0;
      // "time" içeren her başlık tarih değildir. Ölçüldü: bu ceza
      // `10-absenteeism.csv` dosyasında "Absenteeism time in hours" kolonunu
      // -5 ile eliyordu; oysa o bir SÜRE ÖLÇÜSÜ ve dosyanın asıl metriği.
      // Aynı şey "teslimat süresi", "cycle time", "processing time" için de
      // geçerli. Ölçü adı taşıyan kolon tarih cezası almaz.
      const datePenalty = /date|tarih|zaman|time/.test(nh) && !MEASURE_NAME.test(nh) ? -5 : 0;
      const rowIndexPenalty = looksLikeRowIndex(parsedValues, body.length) ? -6 : 0;
      const categoryCodePenalty = looksLikeCategoryCode(header, parsedValues, body.length) ? -3 : 0;
      const environmentPenalty = ENVIRONMENT_NAME.test(nh) ? -3 : 0;
      const planPenalty = PLAN_NAME.test(nh) ? -2 : 0;
      // Dosya adı konuyu söyler: "absenteeism.csv" içinde "Absenteeism time in
      // hours" kolonu, eşit puanlı başka bir ölçüden daha olası hedeftir.
      const fileStem = normalizeLabel(filename.replace(/\.[^.]+$/, "").replace(/^[0-9]+[-_ ]*/, ""));
      const fileWords = fileStem.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
      const filenameAffinity = fileWords.some((w) => nh.includes(w)) ? 2 : 0;
      const coverage = body.length === 0 ? 0 : parsedValues.length / body.length;
      const score = totalValueHint + unitPriceHint + weakHint + idPenalty + datePenalty + taxPenalty + rowIndexPenalty + categoryCodePenalty + environmentPenalty + planPenalty + filenameAffinity + coverage + (nonZeroCount > 0 ? 1 : -3) + (variance > 0 ? 1 : -2);
      return { header, index: i, parsedCount: parsedValues.length, nonZeroCount, missingCount: body.length - parsedValues.length, zeroCount: parsedValues.length - nonZeroCount, score: Math.round(score * 1000) / 1000, columnType };
    })
    .filter((c) => (c.columnType === "numeric" || c.columnType === "currency") && c.parsedCount > 0)
    .sort((a, b) => b.score - a.score);

  /**
   * Adet × Birim Fiyat türetilmiş satış hedefi.
   *
   * Ölçüldü: Online Retail gibi bir dosyada (Quantity, UnitPrice var; açık
   * bir Toplam/Ciro kolonu yok) yukarıdaki skorlayıcı "UnitPrice"ı en üste
   * koyuyordu — başlığı hem "unit" (zayıf kolon cezası -2) hem "price"
   * (fiyat bonusu +2) içerdiği için ikisi birbirini götürüyor, Quantity ise
   * yalnız cezayı alıyor. Sonuç: sistem birim fiyatı "satış tahmini" gibi
   * öneriyordu — bir işletme için "yarın 4,25 TL'lik ürün satacağız" demek
   * anlamsızdır. Gerçek bir ciro/toplam kolonu yoksa Adet×Fiyat'ı türetip
   * listenin başına koyarız; bu her zaman UnitPrice'tan daha anlamlıdır.
   */
  const hasStrongRevenueColumn = numericColumns.some((c) => {
    const nh = normalizeLabel(c.header);
    return /ciro|gelir|revenue|sales|satis|amount|tutar|toplam|total|net|brut|matrah/.test(nh)
      && !/(^|_)(kdv|vergi|tax|vat|stopaj|tevkifat|otv)(_|$)/.test(nh);
  });
  const quantityCandidate = numericColumns.find((c) => /^(quantity|qty|adet|miktar|lineitem quantity)$/.test(normalizeLabel(c.header)));
  const priceCandidate = numericColumns.find((c) => /^(unit price|birim fiyat|lineitem price|price|fiyat)$/.test(normalizeLabel(c.header)));

  if (!hasStrongRevenueColumn && quantityCandidate && priceCandidate) {
    const quantityValues = columnToNumbers(body.map((r) => r[quantityCandidate.index] ?? ''));
    const priceValues = columnToNumbers(body.map((r) => r[priceCandidate.index] ?? ''));
    const derivedValues = body.map((_, rowIndex) => {
      const q = quantityValues[rowIndex];
      const p = priceValues[rowIndex];
      return q === null || p === null ? null : q * p;
    });
    const parsedCount = derivedValues.filter((v) => v !== null).length;
    if (parsedCount > 0) {
      numericColumns.push({
        header: DERIVED_NET_SALES_LABEL,
        index: -1,
        parsedCount,
        nonZeroCount: derivedValues.filter((v) => v !== null && v !== 0).length,
        missingCount: body.length - parsedCount,
        zeroCount: derivedValues.filter((v) => v === 0).length,
        // Her zaman en üstte: ciro kolonu olmayan bir satış dosyasında
        // üretilen tek gerçek iş anlamı taşıyan toplamdır.
        score: (numericColumns[0]?.score ?? 0) + 10,
        columnType: 'currency' as ColumnKind,
        derivedValues
      });
      numericColumns.sort((a, b) => b.score - a.score);
    }
  }

  const best = numericColumns[0];
  if (!best) {
    logger.warn("ML target selection failed: no numeric target column found", { columnCount: headers.length });
    return { index: -1, header: null, reason: "No numeric column found", numericColumns };
  }
  logger.info("ML target column selected", { candidateCount: numericColumns.length, bestScore: best.score });
  return { index: best.index, header: best.header, reason: "highest scored numeric column", numericColumns };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * "Gelecek Tahmini" (bkz. `selectTargetColumn` yukarıda) ve "Veriye Sor"
 * (NLQ) ekranları AYNI türetilmiş net-satış kavramını kullansın diye tek,
 * paylaşılan etiket. `selectTargetColumn`'un kendi (kanıtlanmış, ayrı) iç
 * mantığına dokunulmadı; bu yalnızca NLQ kataloğu (bkz. `nlq/catalog.ts`)
 * için EK, dar kapsamlı bir yardımcıdır.
 */
export const DERIVED_NET_SALES_LABEL = 'Net Ürün Satışı (Adet × Birim Fiyat)';

/**
 * Ölçüldü (20-veri-seti taraması + titanic sonrası ML mimarisi
 * değerlendirmesi): NLQ'nun yapılandırılmış sorgu motoru (planSchema/
 * executor), yalnızca TEK bir fiziksel kolonu toplayabiliyordu — "ciro"
 * kolonu olmayan bir satış dosyasında (yalnız Quantity+UnitPrice) "ülkeye
 * göre toplam satışı göster" sorusu, `UnitPrice`'ın anlamsızca toplanmasına
 * yol açıyordu (Adet×Fiyat=ciro kavramı NLQ'da hiç yoktu). Bu fonksiyon,
 * `selectTargetColumn`'daki AYNI kuralı (açık bir ciro/toplam kolonu yoksa
 * VE hem adet hem birim fiyat kolonu varsa, ikisini çarp) NLQ kataloğu için
 * tekrar üretir; `selectTargetColumn`'un kendisi değiştirilmedi.
 */
export function detectQuantityPriceRevenueDerivation(
  columns: Array<{ name: string; type: ColumnKind }>
): { quantityColumn: string; priceColumn: string } | null {
  const numericOrCurrency = columns.filter((c) => c.type === 'numeric' || c.type === 'currency');
  const hasStrongRevenueColumn = numericOrCurrency.some((c) => {
    const nh = normalizeLabel(c.name);
    return /ciro|gelir|revenue|sales|satis|amount|tutar|toplam|total|net|brut|matrah/.test(nh)
      && !/(^|_)(kdv|vergi|tax|vat|stopaj|tevkifat|otv)(_|$)/.test(nh);
  });
  if (hasStrongRevenueColumn) return null;
  const quantityColumn = numericOrCurrency.find((c) => /^(quantity|qty|adet|miktar|lineitem quantity)$/.test(normalizeLabel(c.name)));
  const priceColumn = numericOrCurrency.find((c) => /^(unit price|birim fiyat|lineitem price|price|fiyat)$/.test(normalizeLabel(c.name)));
  if (!quantityColumn || !priceColumn) return null;
  return { quantityColumn: quantityColumn.name, priceColumn: priceColumn.name };
}

export function buildDatasetSummary(fileContent: string, filename = "dataset.csv"): DatasetSummary {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  // Metadata ve teknik kimlik kolonları grafik boyutu OLAMAZ: kaynak_dosya
  // gibi bir alan tek anlamsız grup üretir, satır numarası her satırı kendi
  // grubuna hapseder. Ölçüldü: muhasebe dosyasında "en yüksek tutarlar"
  // grafiği kaynak_dosya = muhasebe.csv diye tek çubuk gösteriyordu.
  const METADATA_DIMENSION = /kaynak_?dosya|source_?file|file_?name|import(ed)?_?(at|time)|yukleme(_?tarihi)?|satir_?(no|numarasi)|row_?(no|number|id)|^id$|uuid|guid|timestamp|zaman_?damgasi|kayit_?no/;
  // Boyut adayları TOKEN eşleşmesiyle aranır. Alt dize araması tehlikelidir:
  // şehir anlamındaki "il" adayı, "email" kolonunun alt dizesi olduğu için
  // e-posta kolonunu bölge sanıyordu ve müşteri e-postaları grafiğe
  // grup olarak sıziyordu.
  const findDimensionColumn = (candidates: string[]): number => {
    const normalizedCandidates = candidates.map((candidate) => normalizeLabel(candidate));
    return headers.findIndex((header) => {
      const tokens = normalizeLabel(header).split(' ');
      return normalizedCandidates.some((candidate) => tokens.includes(candidate));
    });
  };
  let regionIndex = findDimensionColumn(["region", "bölge", "bolge", "şehir", "sehir", "il"]);
  if (regionIndex === -1) regionIndex = findDimensionColumn(["departman", "department", "birim", "kategori", "category", "marka", "brand", "urun", "product", "kanal", "channel", "tip", "type", "segment", "ulke", "country"]);
  if (regionIndex === -1) {
    const profiles = headers.map((h, i) => {
      const vals = body.map((r) => r[i] ?? "");
      const nums = columnToNumbers(vals).filter((v): v is number => v !== null);
      return { index: i, type: inferColumnKind(h, vals, nums) };
    });
    // Rastgele ilk kategorik kolon seçilmez: metadata dışlanır, en az 2 ama
    // satır sayısından belirgin şekilde az farklı değer taşıyan kolon aranır
    // (kimlik kolonları neredeyse her satırda farklıdır).
    const first = profiles.find((c) => c.type === "categorical"
      && !METADATA_DIMENSION.test(normalizeLabel(headers[c.index])));
    if (first) {
      const distinct = new Set(body.map((r) => (r[first.index] ?? "").trim()).filter(Boolean)).size;
      if (distinct >= 2 && distinct < Math.max(2, body.length * 0.9)) regionIndex = first.index;
    }
  }
  // Anlamlı boyut yoksa grafik uydurulmaz; kart yerine boş sonuç döner.
  const regionColumn = regionIndex >= 0 ? headers[regionIndex] : null;
  // Pano özeti bir ML hedef seçicisi değildir. Önceki davranış, açık bir
  // parasal alan bulunmadığında ID, puan, bisiklet adedi veya başka herhangi
  // bir sayısal kolonu "ciro" diye topluyordu. Gelir yalnızca adı ve veri
  // türü bunu açıkça destekleyen bir kolondan ya da miktar × birim fiyat
  // formülünden üretilebilir.
  const isNumericAmountColumn = (index: number) => {
    if (index < 0) return false;
    const rawValues = body.map((row) => row[index] ?? '');
    const parsedValues = columnToNumbers(rawValues).filter((value): value is number => value !== null);
    const kind = inferColumnKind(headers[index], rawValues, parsedValues);
    const distinct = new Set(rawValues.map(normalizeLabel).filter(Boolean));
    const booleanLike = distinct.size > 0 && [...distinct].every((value) => /^(0|1|true|false|yes|no|evet|hayir|y|n)$/.test(value));
    return !booleanLike && (kind === 'numeric' || kind === 'currency') && parsedValues.length > 0;
  };
  let revenueIndex = headers.findIndex((header, index) => {
    const name = normalizeLabel(header);
    return /^(ciro|gelir|revenue|sales|amount|tutar|net sales|gross sales|sales amount|line total|order total|total amount|toplam tutar|satis tutari|net satis|matrah|tax base|taxable amount|taxable value)$/.test(name)
      && isNumericAmountColumn(index);
  });
  const quantityIndex = headers.findIndex((header, index) =>
    /^(quantity|qty|adet|miktar|lineitem quantity)$/.test(normalizeLabel(header)) && isNumericAmountColumn(index));
  const unitPriceIndex = headers.findIndex((header, index) =>
    /^(unit price|birim fiyat|lineitem price)$/.test(normalizeLabel(header)) && isNumericAmountColumn(index));
  // `Total` tek başına belirsizdir (risk skoru toplamı da olabilir). Ancak
  // aynı satırda miktar ve birim fiyat bulunuyorsa satış satırı toplamıdır;
  // vergi/indirim içerebildiği için çıplak miktar × fiyat türetiminden önce
  // açık toplamı kullanırız.
  if (revenueIndex < 0 && quantityIndex >= 0 && unitPriceIndex >= 0) {
    revenueIndex = headers.findIndex((header, index) => normalizeLabel(header) === 'total' && isNumericAmountColumn(index));
  }
  const derivedRevenue = revenueIndex < 0 && quantityIndex >= 0 && unitPriceIndex >= 0;
  const costIndex = headers.findIndex((header, index) =>
    /^(cost|maliyet|expense|gider|total cost|toplam maliyet|cogs|cost of goods sold)$/.test(normalizeLabel(header)) && isNumericAmountColumn(index));
  const churnIndex = findColumn(headers, ["churn", "kayıp", "kayip", "müşteri kaybı", "musteri kaybi"]);
  const returnIndex = findColumn(headers, ["iade", "returned", "return", "refund"]);
  /**
   * Sayılar kolon başına tek bir ayraç kararıyla okunur.
   *
   * Ölçüldü: gerçek bir perakende dosyasında değer bazında okuma, indirilen
   * "Dashboard Raporu"nda toplam değeri 322.966,75 yerine 187.716.499,64
   * gösteriyordu. Bu rakam kullanıcının muhasebecisine verdiği rapora
   * giriyordu — panodaki bir grafikten çok daha ciddi bir hata.
   */
  const columnNumbers: Array<Array<number | null> | undefined> = [];
  const numbersFor = (index: number): Array<number | null> => {
    if (index < 0) return [];
    const cached = columnNumbers[index];
    if (cached) return cached;
    const parsed = columnToNumbers(body.map((row) => row[index] ?? ''));
    columnNumbers[index] = parsed;
    return parsed;
  };

  /**
   * Para birimi denetimi — finansal motorla **aynı** kural.
   *
   * Ölçüldü: finansal motor karışık para birimini fark edip toplam üretmeyi
   * bıraktıktan sonra bile pano başlığı "₺4.000" yazmaya devam ediyordu,
   * çünkü o başlığı bu fonksiyon besliyor. Aynı hata sınıfının iki modülde
   * ayrı ayrı kapatılması gerekiyordu; kullanıcının sayı gördüğü her yer
   * aynı kuralı uygulamalı.
   */
  const currencyIndex = headers.findIndex((header) => /^(para_?birimi|doviz(_?cinsi)?|currency|ccy)$/.test(normalizeLabel(header).replace(/\s+/g, '_')));
  const rateIndex = headers.findIndex((header) => /^(kur|doviz_?kuru|exchange_?rate)$/.test(normalizeLabel(header).replace(/\s+/g, '_')));
  const currencies = currencyIndex >= 0
    ? [...new Set(body.map((row) => (row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR')).filter(Boolean))].sort()
    : [];
  const rateValues = rateIndex >= 0 ? numbersFor(rateIndex) : null;
  const mixedCurrency = currencies.length > 1;
  // Ortak para birimi sözleşmesi (`shared/currencyContract`): finans motoru ve
  // tahmin bağlamıyla AYNI karar. Raporlama para birimi yalnız kanıtla (TRY ya
  // da kuru tam 1 olan tek kod) belirlenir; ilk satır ASLA baz sanılmaz.
  const currencyContract = resolveCurrencyContract(body, currencyIndex, rateValues, rateIndex);
  const canConvert = currencyContract.conversionApplied;
  const reportingCurrency = currencyContract.reportingCurrency;
  const documentResolution = resolveFinancialDocuments(headers, body);
  const summable = currencyContract.summable && documentResolution.conflictingRows.length === 0;

  /**
   * IADE/ALACAK BELGELERI TOPLAMDAN DUSULUR.
   *
   * OLCULDU (2026-09-05, Logo fatura listesi): 5 satis + 1 iade faturasi
   * iceren dosyada ciro 30.000 cikiyordu; dogrusu 26.000'dir. Iade satirinin
   * matrahi POZITIF toplaniyordu.
   *
   * Muhasebede iade, satisi TERSINE CEVIREN bir belgedir; ciroya eklenmesi
   * hasilati oldugundan fazla gosterir ve KDV matrahini da sisirir. Hata
   * sessizdir: tek tek bakildiginda her satir dogru gorunur.
   *
   * DAR TUTULDU:
   *   - Yalnizca BELGE TURU kolonundaki acik iade ifadeleri sayilir. Mevcut
   *     `returnIndex` bir BAYRAK kolonudur (iade oranlari icin) ve tutarin
   *     isaretini belirlemez; ona dokunulmadi.
   *   - Tutar ZATEN NEGATIFSE cevrilmez. Bircok sistem iadeyi eksi isaretli
   *     dısa aktarir; cevirmek onu artiya dondurup hatayi TERSINE cevirirdi.
   */
  const satirIade = (rowIndex: number): boolean => {
    const kind = documentResolution.kinds[rowIndex];
    return kind === 'salesReturns' || kind === 'purchaseReturns';
  };
  /** Iade satirinda POZITIF tutari negatife cevirir; zaten negatifse dokunmaz. */
  const belgeIsaretliDeger = (value: number, rowIndex: number): number =>
    value > 0 && satirIade(rowIndex) ? -value : value;

  const sumColumn = (index: number) => {
    if (index < 0) return null;
    return numbersFor(index).reduce<number>((sum, value, rowIndex) => {
      if (value === null) return sum;
      const rate = currencyContract.effectiveRates[rowIndex] ?? 1;
      return sum + belgeIsaretliDeger(value, rowIndex) * rate;
    }, 0);
  };
  const revenueForRow = (rowIndex: number): number | null => {
    const rowRate = currencyContract.effectiveRates[rowIndex] ?? 1;
    if (revenueIndex >= 0) {
      const value = numbersFor(revenueIndex)[rowIndex];
      return value === null || value === undefined ? null : belgeIsaretliDeger(value, rowIndex) * rowRate;
    }
    if (derivedRevenue) {
      const quantity = numbersFor(quantityIndex)[rowIndex];
      const unitPrice = numbersFor(unitPriceIndex)[rowIndex];
      return quantity === null || quantity === undefined || unitPrice === null || unitPrice === undefined
        ? null
        : belgeIsaretliDeger(quantity * unitPrice, rowIndex) * rowRate;
    }
    return null;
  };
  const rawTotalRevenue = revenueIndex >= 0
    ? sumColumn(revenueIndex)
    : (derivedRevenue ? body.reduce((sum, _row, index) => sum + (revenueForRow(index) ?? 0), 0) : null);
  const rawTotalCost = sumColumn(costIndex);

  const isPos = (v?: string) => {
    if (!v) return false;
    const n = v.trim().toLowerCase();
    return n === "evet" || n === "yes" || n === "true" || n === "1" || n === "y";
  };

  const computeColumnRate = (colIndex: number): { rate: number | null; isAmount: boolean; isRate: boolean } => {
    if (colIndex < 0) return { rate: null, isAmount: false, isRate: false };
    const colHeader = normalizeLabel(headers[colIndex]);
    const rawVals = body.map((r) => r[colIndex] ?? '');
    const numVals = numbersFor(colIndex).filter((v): v is number => v !== null);

    const isRateOrPercent = /oran|rate|pct|yuzde|ratio|yüzde/.test(colHeader);
    const isAmountOrCurrency = /tutar|amount|fiyat|price|cost|maliyet|gelir|tl|usd|eur|\$|₺/.test(colHeader)
      || (!isRateOrPercent && numVals.length > 0 && numVals.some((v) => v > 1.0) && numVals.some((v) => v > 10.0));

    let calculatedRate = 0;
    if (isAmountOrCurrency) {
      const totalAmount = sumColumn(colIndex);
      calculatedRate = rawTotalRevenue !== null && rawTotalRevenue > 0 && totalAmount !== null ? (totalAmount / rawTotalRevenue) * 100 : 0;
    } else if (isRateOrPercent && numVals.length > 0) {
      const avg = numVals.reduce((s, v) => s + v, 0) / numVals.length;
      calculatedRate = avg <= 1.0 ? avg * 100 : avg;
    } else {
      // Bayrak kolonu (0/1 veya "evet/hayır"): sayısal karşılıklar kolon
      // bütünüyle çözülür ki ayraç kararı her yerde aynı olsun.
      const flagNumbers = columnToNumbers(body.map((r) => r[colIndex] ?? ''));
      const count = body.filter((r, i) => {
        const n = flagNumbers[i];
        return n !== null ? n === 1 : isPos(r[colIndex]);
      }).length;
      calculatedRate = body.length === 0 ? 0 : (count / body.length) * 100;
    }
    return { rate: calculatedRate, isAmount: isAmountOrCurrency, isRate: isRateOrPercent };
  };

  const churnInfo = computeColumnRate(churnIndex);
  const returnInfo = computeColumnRate(returnIndex);
  const churnRate = churnInfo.rate;
  const returnRate = returnInfo.rate;

  const grossMargin = rawTotalRevenue !== null && rawTotalCost !== null && rawTotalRevenue !== 0
    ? ((rawTotalRevenue - rawTotalCost) / rawTotalRevenue) * 100
    : null;

  const groups = new Map<string, { name: string; ciro: number; maliyet: number; churnAmount: number; churnCount: number; count: number; rates: number[] }>();
  // Anlamlı kategorik boyut yoksa satır bazında sahte gruplar üretilmez;
  // churn/iade oranları yukarıda kolon bütünüyle hesaplandığı için etkilenmez.
  if (regionIndex >= 0) body.forEach((r, i) => {
    const name = r[regionIndex] || `Satır ${i + 1}`;
    const cur = groups.get(name) ?? { name, ciro: 0, maliyet: 0, churnAmount: 0, churnCount: 0, count: 0, rates: [] };
    // Grafik satırları da aynı kolon kararını **ve** aynı kur dönüşümünü
    // kullanır; aksi hâlde toplam ile grafiğin toplamı birbirini tutmazdı.
    const rowRate = currencyContract.effectiveRates[i] ?? 1;
    const rowCiro = revenueForRow(i) ?? 0;
    const rowCost = (costIndex >= 0 ? numbersFor(costIndex)[i] ?? 0 : 0) * rowRate;
    cur.ciro += rowCiro;
    cur.maliyet += rowCost;
    cur.count += 1;

    if (churnIndex >= 0) {
      const v = r[churnIndex];
      const numVal = numbersFor(churnIndex)[i] ?? null;
      if (churnInfo.isAmount) {
        cur.churnAmount += numVal ?? 0;
      } else if (churnInfo.isRate) {
        if (numVal !== null) cur.rates.push(numVal <= 1.0 ? numVal * 100 : numVal);
      } else {
        const isPosVal = isPos(v) || numVal === 1;
        cur.churnCount += isPosVal ? 1 : 0;
      }
    }
    groups.set(name, cur);
  });

  // Parasal değer kolonu yoksa (ör. İK, stok) boyut dağılımı satır sayısıyla
  // üretilir ve `metric: 'count'` ile işaretlenir; arayüz bunu para olarak
  // formatlamaz. "Departman bilgisi varken grafik Veri yok" hatasını kapatır.
  const distributionMetric: 'money' | 'count' = rawTotalRevenue === null ? 'count' : 'money';
  const chartData = Array.from(groups.values()).slice(0, 12).map((g) => {
    let groupChurnRate: number | null = null;
    if (churnIndex >= 0) {
      if (churnInfo.isAmount) {
        groupChurnRate = g.ciro > 0 ? (g.churnAmount / g.ciro) * 100 : 0;
      } else if (churnInfo.isRate && g.rates.length > 0) {
        groupChurnRate = g.rates.reduce((s, r) => s + r, 0) / g.rates.length;
      } else if (g.count > 0) {
        groupChurnRate = (g.churnCount / g.count) * 100;
      }
    }
    return {
      name: g.name,
      ciro: distributionMetric === 'count' ? g.count : Math.round(g.ciro * 100) / 100,
      maliyet: Math.round(g.maliyet * 100) / 100,
      churn: groupChurnRate !== null ? Math.round(groupChurnRate * 10) / 10 : null,
      metric: distributionMetric
    };
  });

  return {
    filename,
    rowCount: body.length,
    columnCount: headers.length,
    columns: headers,
    regionColumn,
    valueColumn: revenueIndex >= 0 ? headers[revenueIndex] : (derivedRevenue ? `${headers[quantityIndex]} × ${headers[unitPriceIndex]}` : null),
    costColumn: costIndex >= 0 ? headers[costIndex] : null,
    churnColumn: churnIndex >= 0 ? headers[churnIndex] : null,
    returnColumn: returnIndex >= 0 ? headers[returnIndex] : null,
    // Karışık para birimi çevrilemiyorsa toplanmış hiçbir büyüklük anlamlı
    // değildir. Oranlar (kayıp/iade) tutar içermediği için etkilenmez.
    totalRevenue: summable && rawTotalRevenue !== null ? Math.round(rawTotalRevenue * 100) / 100 : null,
    totalCost: summable && rawTotalCost !== null ? Math.round(rawTotalCost * 100) / 100 : null,
    churnRate: churnRate !== null ? Math.round(churnRate * 10) / 10 : null,
    returnRate: returnRate !== null ? Math.round(returnRate * 10) / 10 : null,
    grossMargin: summable && grossMargin !== null ? Math.round(grossMargin * 10) / 10 : null,
    currencies,
    reportingCurrency,
    // Karışık para birimi çevrilemiyorsa gruplanmış tutarlar da anlamsızdır:
    // aynı çubukta TL ve USD toplanamaz, "en yüksek değer" listesi de
    // 1000 USD'yi ₺1.000 diye gösterirdi. Parasal kolon yoksa dağılım
    // satır sayısıyla ('count') üretilir; yalnız para karışıklığı kapatır.
    chartData: summable ? chartData : []
  };
}

export function buildDataProfile(fileContent: string): DataProfile {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const rowCount = body.length;
  const columns = headers.map((header, i) => {
    const values = body.map((r) => r[i] ?? "");
    const nonEmpty = values.filter((v) => v.trim().length > 0);
    // Kolon profili (min/ort/maks) da kolon bazlı ayraç kararını kullanır;
    // aksi hâlde panodaki kolon özeti ile toplamlar birbirini tutmazdı.
    const nums = columnToNumbers(values).filter((v): v is number => v !== null);
    const type = inferColumnKind(header, values, nums);
    const supNum = type === "numeric" || type === "currency";
    const topMap = new Map<string, number>();
    nonEmpty.forEach((v) => topMap.set(v, (topMap.get(v) ?? 0) + 1));
    const topValues = Array.from(topMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => ({ value, count }));
    const bounds = nums.reduce((state, value) => ({ min: Math.min(state.min, value), max: Math.max(state.max, value) }), { min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY });
    return { name: header, type, nullRate: rowCount === 0 ? 0 : Math.round(((rowCount - nonEmpty.length) / rowCount) * 1000) / 10, uniqueCount: new Set(nonEmpty).size, min: supNum && nums.length > 0 ? bounds.min : null, max: supNum && nums.length > 0 ? bounds.max : null, mean: supNum && nums.length > 0 ? Math.round((nums.reduce((s, v) => s + v, 0) / nums.length) * 100) / 100 : null, topValues };
  });
  const types = new Set(columns.map((c) => c.type));
  const headerText = headers.join(" ").toLowerCase();
  const datasetType = types.has("datetime") && (types.has("numeric") || types.has("currency")) ? "time_series" : /customer|musteri|müşteri|client|segment|email/.test(headerText) ? "crm" : /order|invoice|transaction|siparis|sipariş|fatura/.test(headerText) ? "transactional" : types.has("currency") ? "financial" : "categorical";
  return { rowCount, columnCount: headers.length, datasetType, columns };
}

/**
 * Tahmin edilebilir hedef kolonlar.
 *
 * Neden ayrı bir liste: "Gelecek Tahmini" ekranı hedef listesini istemci
 * tarafında `type === 'numeric' || 'currency'` diye kuruyordu ve kolon
 * sırasındaki ilkini varsayılan yapıyordu. Sonuç: kullanıcıya tahmin hedefi
 * olarak "temsilci" (bir isim kolonu) ve "Düzenleme Tarihi" (bir tarih kolonu)
 * sunuluyor, varsayılan olarak da "adet" seçiliyordu. Tarih kolonu seçilirse
 * sunucu 400 dönüyordu — yani arayüz, sunucunun kabul etmediği bir seçeneği
 * sunuyordu.
 *
 * Artık listeyi sunucu üretir; hem ekran hem doğrulama aynı kaynağı kullanır.
 */
export interface ForecastTarget {
  column: string;
  /** İş anlamı puanı; liste bu puana göre azalan sıradadır. */
  score: number;
  /** Ekranın varsayılan seçimi. */
  recommended: boolean;
  /** Değeri olan satırların oranı (0-1). */
  coverage: number;
  /** Kullanıcıya gösterilecek kısa uyarı; yoksa null. */
  note: string | null;
}

export interface ForecastCurrencyContext {
  currencies: string[];
  baseCurrency: string | null;
  unresolvedMixedCurrency: boolean;
  missingCurrencyRows: number;
  exchangeRateFailureRows: number;
  reasons: Array<'MISSING_CURRENCY' | 'MISSING_EXCHANGE_RATE' | 'BASE_CURRENCY_UNKNOWN'>;
}

/**
 * Tahmin hedefinin para birimi taşıyan bir büyüklük olup olmadığını
 * sunucu tarafında belirler. Adet/miktar gibi hacimler para biriminden
 * bağımsızdır ve karışık para birimli bir dosyada da tahmin edilebilir.
 */
export function isMonetaryForecastTarget(header: string): boolean {
  const name = normalizeLabel(header);
  const countLike = /adet|quantity|qty|miktar|count/.test(name);
  const explicitMoney = /tutar|amount|ciro|revenue|gelir|income|satis|sales|matrah|fiyat|price|maliyet|cost|gider|expense|kdv|vergi|tax|kar|profit|zarar|loss|bakiye|balance|nakit|cash|tahsilat|odeme|payment|borc|debit|alacak|credit|gross/.test(name);
  if (countLike && !explicitMoney) return false;
  return explicitMoney || /toplam|total|\bnet\b/.test(name);
}

/** Teknik satır kimliği/oran alanları iş sonucu değildir ve tahmin hedefi olmaz. */
function isForecastMetadataTarget(header: string): boolean {
  const name = normalizeLabel(header).replace(/\s+/g, '_');
  return /^(kaynak_?satir|source_?row|row_?(number|no|index)|satir_?(no|numarasi)|kur|doviz_?kuru|exchange_?rate|kdv_?orani|tax_?rate|iskonto_?orani|discount_?rate)$/.test(name);
}

/**
 * Dashboard toplamlarıyla aynı para birimi kuralı: birden fazla birim varsa
 * her satır için pozitif bir kur gerekir. Kur çözülemiyorsa parasal hedefleri
 * toplamak/tahmin etmek boyutsal olarak geçersizdir.
 */
export function forecastCurrencyContext(fileContent: string): ForecastCurrencyContext {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const normalized = headers.map((header) => normalizeLabel(header).replace(/\s+/g, '_'));
  const currencyIndex = normalized.findIndex((header) => /^(para_?birimi|doviz(_?cinsi)?|currency|ccy)$/.test(header));
  const rateIndex = normalized.findIndex((header) => /^(kur|doviz_?kuru|exchange_?rate)$/.test(header));
  const monetaryIndexes = headers
    .map((header, index) => isMonetaryForecastTarget(header) ? index : -1)
    .filter((index) => index >= 0);
  const monetaryRows = body.map((row, index) => ({ row, index })).filter(({ row }) => (
    monetaryIndexes.some((columnIndex) => (row[columnIndex] ?? '').trim().length > 0)
  ));
  const currencies = currencyIndex >= 0
    ? [...new Set(body.map((row) => (row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR')).filter(Boolean))].sort()
    : [];
  // Kaynakta para birimi kolonu hiç yoksa sembol uydurulmaz ama tahmin
  // engellenmez. Kolon VAR olup parasal bir satırda boşsa ise satırın
  // hangi ölçü biriminde olduğu bilinemez.
  const missingCurrencyRows = currencyIndex < 0
    ? 0
    : monetaryRows.filter(({ row }) => !(row[currencyIndex] ?? '').trim()).length;
  const rates = rateIndex >= 0 ? columnToNumbers(body.map((row) => row[rateIndex] ?? '')) : [];

  // Tek, eksiksiz bir para birimi kendi doğal biriminde tahmin edilebilir;
  // USD-only dosyaya gereksiz bir kur zorunluluğu konmaz.
  if (currencies.length <= 1) {
    const reasons: ForecastCurrencyContext['reasons'] = missingCurrencyRows > 0 ? ['MISSING_CURRENCY'] : [];
    return {
      currencies,
      baseCurrency: currencies[0] ?? null,
      unresolvedMixedCurrency: reasons.length > 0,
      missingCurrencyRows,
      exchangeRateFailureRows: 0,
      reasons
    };
  }

  const explicitBase = monetaryRows
    .map(({ row, index }) => ({
      currency: (row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR'),
      rate: rates[index]
    }))
    .find((entry) => entry.currency && entry.rate === 1)?.currency;
  const baseCurrency = explicitBase ?? (currencies.includes('TRY') ? 'TRY' : null);
  const exchangeRateFailureRows = monetaryRows.filter(({ row, index }) => {
    const currency = (row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR');
    if (!currency) return false; // Ayrı MISSING_CURRENCY nedeni.
    const rawRate = rateIndex >= 0 ? (row[rateIndex] ?? '').trim() : '';
    const rate = rateIndex >= 0 ? rates[index] : null;
    // Baz para biriminde BOŞ kur, muhasebe kanoniğindeki "1" kısaltmasıdır.
    if (currency === baseCurrency && rawRate.length === 0) return false;
    return rate === null || !Number.isFinite(rate) || rate <= 0;
  }).length;
  const reasons: ForecastCurrencyContext['reasons'] = [];
  if (missingCurrencyRows > 0) reasons.push('MISSING_CURRENCY');
  if (!baseCurrency) reasons.push('BASE_CURRENCY_UNKNOWN');
  if (exchangeRateFailureRows > 0) reasons.push('MISSING_EXCHANGE_RATE');
  return {
    currencies,
    baseCurrency,
    unresolvedMixedCurrency: reasons.length > 0,
    missingCurrencyRows,
    exchangeRateFailureRows,
    reasons
  };
}

function forecastTargetNote(header: string, coverage: number): string | null {
  const name = normalizeLabel(header);
  if (/(^|_)(kdv|vergi|tax|vat|stopaj|tevkifat|otv)(_|$)|kdv|vergi/.test(name)) {
    return 'Vergi kolonu: tahsil edilip devlete aktarılır, işletmenin geliri değildir.';
  }
  if (/birim|unit/.test(name) && /fiyat|price/.test(name)) {
    return 'Bu bir FİYAT tahminidir, satış/talep tahmini değildir. Adet/miktar kolonu da varsa toplam tutarı (adet × fiyat) tahmin etmek genelde daha anlamlıdır.';
  }
  if (/adet|quantity|qty|miktar|count|sayi/.test(name)) {
    return 'Adet/miktar kolonu: tutar yerine hacim tahmin edilir.';
  }
  if (coverage < 0.6) {
    // Yuvarlama "%0" gösteremez: 20.005 satırın 5'inde değer olması "%0" değil,
    // "%0,02"dir. Sıfır göstermek kolonu tamamen boş sanmaya yol açardı.
    const percent = coverage * 100;
    const formatted = percent >= 1 ? String(Math.round(percent)) : percent.toFixed(2).replace('.', ',');
    return `Satırların yalnızca %${formatted}'inde değer var; tahmin zayıf olabilir.`;
  }
  return null;
}

export function listForecastTargets(fileContent: string, filename = "dataset.csv"): ForecastTarget[] {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const selection = selectTargetColumn(headers, body, filename);

  const currencyContext = forecastCurrencyContext(fileContent);
  const targets = selection.numericColumns.map((candidate) => {
    const coverage = body.length === 0 ? 0 : candidate.parsedCount / body.length;
    return {
      column: candidate.header,
      score: candidate.score,
      recommended: false,
      coverage: Math.round(coverage * 100) / 100,
      // Türetilmiş hedefin kendi notu vardır; `forecastTargetNote` başlığa
      // bakarak çalışır ve "Adet × Birim Fiyat" ifadesindeki "birim fiyat"
      // alt dizesini gerçek bir birim fiyat kolonuyla karıştırıp bu türetilmiş
      // toplamı yanlışlıkla "birim fiyat" diye uyarabilirdi.
      note: candidate.derivedValues
        ? 'Dosyada doğrudan bir ciro/toplam kolonu yok; bu değer Adet × Birim Fiyat çarpımından türetildi.'
        : forecastTargetNote(candidate.header, coverage)
    };
  });

  return targets
    .filter((target) => !isForecastMetadataTarget(target.column))
    .filter((target) => !(currencyContext.unresolvedMixedCurrency && isMonetaryForecastTarget(target.column)))
    .map((target, index) => ({ ...target, recommended: index === 0 }));
}

/**
 * Gunluk TOPLAM, o gun katki veren kayit sayisiyla birlikte mi hareket ediyor?
 *
 * Bir doneme dusen satirlar toplandiginda, ortaya cikan seri iki seyi ayni anda
 * tasir: olcunun kendisi VE o gun kac kaydin veri gonderdigi. Ikisi ayrilmadan
 * bakildiginda kapsam degisimi trend gibi gorunur.
 *
 * Olculdu — `data/external-forecast-holdout/tr-05-gunluk-arac-sayimi-2016-2020.csv`
 * (Istanbul gunluk arac sayimi, 468.272 satir, 1809 gun, 424 sensor):
 *   yil  gunluk ortalama sensor  gunluk ortalama toplam  sensor basina
 *   2016          293,3               25.565.623            87.152
 *   2019          220,0               21.670.938            98.489
 * Sensor basina trafik ARTARKEN toplam DUSUYOR; dusus trafigin degil, veri
 * gonderen sensor sayisinin dususu. Motor bu seride `linear_trend` secip
 * %43,7 dusuk tahmin uretti (MASE 4,19). Ayni dosyada gunluk sensor sayisi
 * 1 ile 340 arasinda degisiyor — 1 sensorun bildirdigi gun, trafigin coktugu
 * gun gibi gorunuyor.
 *
 * Musteri karsiligi birebir aynidir: magaza acilip kapandikca "gunluk toplam
 * ciro" zipler, motor bunu buyume/kucume sanir.
 *
 * ESIKLER VE NEDEN BUNLAR: |r| >= 0.7 ve kapsam kaymasi >= %10. Iki korpusta
 * olculdu (ilk/son %15'lik pencerelerin ortalamasi karsilastirilarak):
 *   REFERANS KORPUS (kapsam kararli olan dosyalar) — HICBIRI atesLEMIYOR:
 *     16-seoul-bike       her gun tam 24 kayit, kayma %0.0
 *     21-istanbul-traffic r=0.816 ama kayma %2.4
 *     12-garment          r=0.838 ama kayma %1.2
 *     15-bike-sharing     r=0.153
 *     07-facebook-live    kayma %323 ama r=0.487
 *   INDIRILEN TR VERISI — 4 olculebilir dosyanin 3'u atesliyor:
 *     tr-05  r=0.910  kayma %-16.4
 *     tr-03  r=0.924  kayma %+10.0
 *     tr-01  r=0.801  kayma %-14.2
 * Yani esikler "kotu tahmini bulsun" diye degil, kapsamin KARARLI oldugu
 * dosyalari disarida biraksin diye secildi.
 *
 * NE IDDIA ETMIYOR: bu uyari tahminin yanlis olacagini SOYLEMEZ. tr-01 bu
 * uyariyi aliyor ve 12 adimlik MASE'si 0.793 (tabandan iyi). Soyledigi tek sey
 * olgusal: serinin duzeyi kapsama bagli ve kapsam sabit degil.
 *
 * NE OLCULMEDI: kapsami duzelten bir donusum (ornegin kayit basina ortalama)
 * tahmini iyilestirir mi. Toplam ile ortalama FARKLI is sorularidir; motorun
 * kullanicinin sormadigi soruyu sessizce cevaplamasi bu projede zaten
 * reddedilmis bir kaliptir.
 */
function kapsamBagimliligi(katkiSayilari: number[], toplamlar: number[]): { r: number; kayma: number } | null {
  const n = katkiSayilari.length;
  if (n < 20) return null;
  const enAz = Math.min(...katkiSayilari);
  const enCok = Math.max(...katkiSayilari);
  if (enAz === enCok) return null; // her donemde ayni sayida kayit: kapsam sabit
  const ortA = katkiSayilari.reduce((s, v) => s + v, 0) / n;
  const ortB = toplamlar.reduce((s, v) => s + v, 0) / n;
  let pay = 0, kareA = 0, kareB = 0;
  for (let i = 0; i < n; i += 1) {
    const x = katkiSayilari[i] - ortA;
    const y = toplamlar[i] - ortB;
    pay += x * y; kareA += x * x; kareB += y * y;
  }
  if (kareA === 0 || kareB === 0) return null;
  const r = pay / Math.sqrt(kareA * kareB);
  const pencere = Math.max(1, Math.floor(n * 0.15));
  const bas = katkiSayilari.slice(0, pencere).reduce((s, v) => s + v, 0) / pencere;
  const son = katkiSayilari.slice(-pencere).reduce((s, v) => s + v, 0) / pencere;
  if (bas === 0) return null;
  return { r, kayma: (son - bas) / bas };
}

/**
 * Tarih ekseni tek bir kolonda olmayabilir: `yil` ve `ay` AYRI kolonlar olabilir.
 *
 * Bu Turk ERP/idari disa aktarimlarinda cok yaygin bir bicimdir. Olculdu —
 * `data/external-forecast-holdout/tr-04-deniz-iskele-yolcu-2024.csv` (IBB deniz
 * iskeleleri yolcu sayilari, 970 satir) `yil,ay,otorite_adi,istasyon_adi,...`
 * kolonlariyla gelir; motor tek tarih kolonu aradigi icin `GECERLI_TARIH_YOK`
 * deyip tahmin uretmiyordu. Veri eksikse dogru cevap budur, ama burada veri
 * eksik degil, sadece iki kolona bolunmustu.
 *
 * SADECE YEDEK YOL: once `pickDateColumn` calisir. Gercek bir tarih kolonu
 * varsa o kazanir; `yil`/`ay` kolonlari onu ASLA ezmez. Boylece hem tarih hem
 * yil/ay tasiyan dosyalarda davranis degismez.
 *
 * KANIT ARANIR, BASLIGA GUVENILMEZ: baslik eslesse bile degerler dogrulanir —
 * yil 1900..2200, ay 1..12, gun 1..31 araliginda ve TAM SAYI olmali, kolonun
 * en az %95'inde. "Ay" basligi tasiyan ama 0-100 arasi bir oran kolonu ekseni
 * ele geciremez.
 *
 * Gun kolonu yoksa eksen AYLIKTIR ve oyle etiketlenir; her satir ayin 1'ine
 * yazilir. Bu, gunluk gibi gosterilip sonra 12 nokta uretmekten durusttur.
 */
function pickCompositeDateAxis(headers: string[], body: string[][]): { yearIndex: number; monthIndex: number; dayIndex: number; header: string } | null {
  const normalized = headers.map((header) => normalizeLabel(header));
  const bul = (kalip: RegExp, enAz: number, enCok: number): number => {
    for (let i = 0; i < headers.length; i += 1) {
      if (!kalip.test(normalized[i])) continue;
      let uygun = 0;
      let toplam = 0;
      for (const row of body) {
        const raw = (row[i] ?? '').trim();
        if (raw.length === 0) continue;
        toplam += 1;
        const sayi = Number(raw);
        if (Number.isInteger(sayi) && sayi >= enAz && sayi <= enCok) uygun += 1;
      }
      if (toplam >= 10 && uygun / toplam >= 0.95) return i;
    }
    return -1;
  };
  const yearIndex = bul(/^(yil|year|yr)$/, 1900, 2200);
  if (yearIndex < 0) return null;
  const monthIndex = bul(/^(ay|month|mon)$/, 1, 12);
  if (monthIndex < 0) return null;
  const dayIndex = bul(/^(gun|day)$/, 1, 31);
  const header = dayIndex >= 0
    ? `${headers[yearIndex]} + ${headers[monthIndex]} + ${headers[dayIndex]}`
    : `${headers[yearIndex]} + ${headers[monthIndex]}`;
  return { yearIndex, monthIndex, dayIndex, header };
}

export interface DateAxisSelection {
  /** Tek kolonluk eksende kolonun indeksi; bilesik eksende -1. */
  index: number;
  header: string | null;
  invalidCount: number;
  validCount: number;
  /** Yil/ay(/gun) kolonlarindan kurulmus eksen; tek kolonluk eksende null. */
  composite: { yearIndex: number; monthIndex: number; dayIndex: number } | null;
}

function hasDateAxis(selection: DateAxisSelection): boolean {
  return selection.index >= 0 || selection.composite !== null;
}

/** Eksen gunluk mu (haftalik mevsimsellik aranabilir mi)? Aylik eksende hayir. */
function isDailyAxis(selection: DateAxisSelection): boolean {
  if (selection.composite) return selection.composite.dayIndex >= 0;
  return selection.index >= 0;
}

function pickDateAxis(headers: string[], body: string[][]): DateAxisSelection {
  const single = pickDateColumn(headers, body);
  if (single.index >= 0) return { ...single, composite: null };
  const composite = pickCompositeDateAxis(headers, body);
  if (!composite) return { ...single, composite: null };
  let validCount = 0;
  for (const row of body) {
    if (buildCompositeDate(row, composite) !== null) validCount += 1;
  }
  return {
    index: -1,
    header: composite.header,
    validCount,
    invalidCount: body.length - validCount,
    composite: { yearIndex: composite.yearIndex, monthIndex: composite.monthIndex, dayIndex: composite.dayIndex }
  };
}

function buildCompositeDate(row: string[], spec: { yearIndex: number; monthIndex: number; dayIndex: number }): Date | null {
  const year = Number((row[spec.yearIndex] ?? '').trim());
  const month = Number((row[spec.monthIndex] ?? '').trim());
  if (!Number.isInteger(year) || !Number.isInteger(month)) return null;
  if (year < 1900 || year > 2200 || month < 1 || month > 12) return null;
  let day = 1;
  if (spec.dayIndex >= 0) {
    const d = Number((row[spec.dayIndex] ?? '').trim());
    if (!Number.isInteger(d) || d < 1 || d > 31) return null;
    day = d;
  }
  const date = new Date(year, month - 1, day);
  // Takvimde olmayan gun (31 Subat gibi) sessizce kaydirilmaz, reddedilir.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

/**
 * Secilen eksene gore bir satirin tarihini cozer.
 *
 * Tek kolonluk eksende gun/ay sirasi kolonun TAMAMINA bakilarak bir kez
 * belirlenir (bkz. `inferDateOrder`); bilesik eksende boyle bir belirsizlik
 * yoktur, hangi kolonun ay oldugu zaten bellidir.
 */
function makeDateResolver(selection: DateAxisSelection, body: string[][]): (row: string[]) => Date | null {
  if (selection.composite) {
    const spec = selection.composite;
    return (row) => buildCompositeDate(row, spec);
  }
  const order = inferDateOrder(body.map((row) => row[selection.index] ?? ''));
  return (row) => parseDateWithOrder(row[selection.index], order);
}

/**
 * Kaynak (panel) kolonu: magaza, sube, sensor, istasyon.
 *
 * TANIMLAYICI YAPI, BASLIK DEGIL: bir kaynak her donemde EN FAZLA BIR kez
 * gorunur. Kolonun donem ici benzersizligi (o donemdeki farkli deger sayisi /
 * satir sayisi) 1'e yakinsa o kolon panel anahtaridir.
 *
 * Iki koruma olculerek eklendi:
 *  - ZAMAN BILESENLERI dislanir. `saat`/`hour` de donem icinde benzersizdir
 *    (gunde 24 satir, 24 farkli saat) ama kaynak degildir; `15-bike-sharing` ve
 *    `16-seoul-bike` dosyalarinda tam olarak bu kolonlar secilmisti.
 *  - KAYNAK TEKRAR EDER: kardinalitesi bir donemdeki satir sayisi
 *    mertebesindedir. Bir OLCUM kolonu da donem ici benzersiz gorunebilir
 *    (`ARAC TOPLAM`, benzersizlik 0.993) ama kardinalitesi satir sayisi
 *    mertebesindedir (174.947). `kardinalite <= 3 x donemdeki en cok satir`
 *    ikisini ayirir.
 *
 * Esigi gecen adaylar neredeyse ayni bolumlemeyi verir; secim pratikte
 * kullaniciya gosterilen ETIKETI degistirir. Bu yuzden esitlikte kimlik
 * tasidigi belli olan baslik tercih edilir: `tr-05`'te hem `Sensor No`
 * (benzersizlik 0.994) hem `X Koordinati` (1.000) gecerli anahtardir, ama
 * kullaniciya "kaynak kolonu: X Koordinati" demek anlamsiz olurdu.
 */
const ZAMAN_BILESENI = /^(saat|hour|hr|dakika|minute|min|saniye|second|ay|month|yil|year|gun|day|hafta|week|ceyrek|quarter|donem|period|seans|shift)$/;
const KIMLIK_BASLIGI = /(^| )(ad|adi|isim|name|no|id|kod|code|sensor|istasyon|station|magaza|sube|store|branch|bayi|musteri|customer|urun|product)( |$)/;

function pickSourceColumn(
  headers: string[],
  body: string[][],
  periodKeys: Array<string | null>,
  dateIndex: number,
  targetIndex: number
): { index: number; header: string } | null {
  let best: { index: number; oran: number; kart: number; kimlik: boolean } | null = null;
  for (let i = 0; i < headers.length; i += 1) {
    if (i === dateIndex || i === targetIndex) continue;
    if (ZAMAN_BILESENI.test(normalizeLabel(headers[i]))) continue;
    const raw = body.map((row) => row[i] ?? '');
    const kind = inferColumnKind(headers[i], raw, columnToNumbers(raw).filter((v): v is number => v !== null));
    if (kind === 'datetime') continue;
    const perPeriod = new Map<string, { rows: number; distinct: Set<string> }>();
    const all = new Set<string>();
    body.forEach((row, k) => {
      const period = periodKeys[k];
      if (!period) return;
      const value = (row[i] ?? '').trim();
      if (value.length === 0) return;
      all.add(value);
      const current = perPeriod.get(period) ?? { rows: 0, distinct: new Set<string>() };
      current.rows += 1;
      current.distinct.add(value);
      perPeriod.set(period, current);
    });
    if (all.size < 2 || perPeriod.size === 0) continue;
    const buckets = Array.from(perPeriod.values()).filter((c) => c.rows > 0);
    if (buckets.length === 0) continue;
    const oran = buckets.reduce((sum, c) => sum + c.distinct.size / c.rows, 0) / buckets.length;
    if (oran < 0.98) continue;
    const enCokSatir = buckets.reduce((max, c) => Math.max(max, c.rows), 0);
    if (all.size > enCokSatir * 3) continue;
    const kimlik = KIMLIK_BASLIGI.test(normalizeLabel(headers[i]));
    const better = !best
      || (kimlik && !best.kimlik)
      || (kimlik === best.kimlik && (oran > best.oran + 1e-9 || (Math.abs(oran - best.oran) < 1e-9 && all.size > best.kart)));
    if (better) best = { index: i, oran, kart: all.size, kimlik };
  }
  return best ? { index: best.index, header: headers[best.index] } : null;
}

/**
 * Kaynak kumesi sabit tutulunca seri ne oluyor? ("ayni magaza satislari")
 *
 * Kapsam kaydiginda ham toplam iki seyi birden tasir; bu fonksiyon donemlerin
 * en az %90'inda veri gonderen kaynaklarla SINIRLI bir seri kurar, boylece
 * duzey degisimi kapsam degisiminden ayrilir.
 *
 * ESIK %90 OLCULEREK SECILDI (`scripts/holdout-real-datasets.ts`, ufuk3/ufuk12 MASE):
 *   tr-05  ham 5.050/3.146 | %90 -> 1.580/0.868 | %80 -> 0.949/1.860 | %70 -> 5.452/2.962
 *   tr-01  ham 0.353/0.810 | %90 -> 0.237/0.605 | %95 -> 0.255/0.588 | %99 -> 0.540/0.621
 *   21-istanbul (kapsami KARARLI) %90 -> 6/6 kaynak kalir, seri AYNEN ayni
 *                                %95 -> 6 kaynaktan 1'e duser ve MASE bozulur
 * %90, kapsami kararli dosyada hicbir sey degistirmeyen TEK esiktir; daha
 * yukarisi saglam dosyayi bozuyor, daha asagisi kayan dosyayi duzeltmiyor.
 *
 * REDDEDILEN ALTERNATIF — kaynak basina ORTALAMA almak. Olculdu, ham toplamdan
 * da kotu: tr-05 6.442/2.999 (ham 5.050/3.146), tr-01 0.554/0.408. Ustelik
 * "toplam ciro" ile "magaza basina ortalama ciro" farkli is sorularidir.
 */
const KAPSAM_ESIGI = 0.9;

export function buildMlForecast(fileContent: string, filename = "dataset.csv"): MlForecastResult {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const targetSelection = selectTargetColumn(headers, body, filename);
  const dateSelection = pickDateAxis(headers, body);

  // Geçerli bir tarih/zaman ekseni olmadan zaman serisi tahmini ÜRETİLMEZ.
  // Satır sırası zaman değildir: aynı dosya ters çevrildiğinde tamamen farklı
  // "tahminler" üretiliyordu. Kullanıcı isterse açıkça sıra kolonu seçebilir;
  // sessizce dosya sırasını kullanmak güven kaybıdır.
  if (!hasDateAxis(dateSelection)) {
    return {
      filename,
      model: 'Tahmin üretilemedi',
      targetColumn: targetSelection.header,
      rowCount: body.length,
      featureCount: Math.max(headers.length - 1, 0),
      trainRows: 0,
      testRows: 0,
      confidence: 0,
      accuracy: 0,
      metrics: { mae: 0, rmse: 0, r2: 0, rawConfidence: 0 },
      debug: {
        targetColumn: targetSelection.header,
        dateColumn: null,
        validationMethod: 'no_date_axis',
        reason: 'GECERLI_TARIH_YOK'
      },
      series: [],
      forecast: [],
      anomalies: [],
      readiness: {
        level: 'insufficient',
        dateColumn: null,
        timePoints: 0,
        periodLabel: 'gün',
        requirements: [
          'GECERLI_TARIH_YOK: Geçerli bir tarih/zaman alanı bulunamadı (dosyada tarih kolonu yok). Zaman serisi tahmini satır sırası üzerine kurulmaz; tarih içeren bir kolon ekleyin.'
        ],
        caveats: ['Tahmin için en az 8, tercihen 24 zaman noktası gerekir.'],
        headline: 'Geçerli bir tarih/zaman alanı bulunamadı; tahmin üretilmedi.'
      },
      warnings: ['GECERLI_TARIH_YOK: Geçerli bir tarih/zaman alanı bulunamadı; zaman serisi tahmini üretilmedi.'],
      coverageAdjusted: null,
      engine: 'builtin'
    };
  }

  let series: Array<{ row: string; actual: number; date?: Date }> = [];
  // Tahmin serisi, hedef kolonun **kolon düzeyinde** çözülmüş sayılarından
  // kurulur. Satır satır çevrildiğinde "12.50" ondalık, "1.234" binlik ayracı
  // sanılıyor ve tahmin girdisi baştan bozuk oluyordu.
  //
  // Türetilmiş bir hedef (ör. Adet × Birim Fiyat) `index: -1` taşır — bu,
  // "hiçbir hedef bulunamadı" durumuyla AYNI sentineldir. İkisini header'a
  // bakarak ayırıyoruz: türetilmiş hedefin kendi önceden hesaplanmış
  // `derivedValues` dizisi kullanılır, fiziksel bir kolon `columnToNumbers`
  // ile okunur.
  const targetCandidate = targetSelection.header !== null
    ? targetSelection.numericColumns.find((c) => c.header === targetSelection.header && c.index === targetSelection.index)
    : undefined;
  // Türetilmiş hedefin kendisi bir tutar/gelirdir — "adet × BİRİM FİYAT"
  // etiketindeki "fiyat" alt dizesi yüzünden aşağıdaki `useAverage` sezgisi
  // bunu yanlışlıkla ortalanacak bir oran/skor sanıp günlük TOPLAM yerine
  // günlük ORTALAMA alabilirdi; bu bayrak o karışıklığı önler.
  const isDerivedTarget = Boolean(targetCandidate?.derivedValues);

  /**
   * SAYIM SERISI: tarih var ama olculecek sayisal kolon yok.
   *
   * Bu dosyalarda her satir bir OLAYDIR ve is sorusu "kac tane oldu"dur:
   * gunluk siparis adedi, sikayet, cagri, is emri, ziyaret, fatura sayisi.
   * Onceki davranis hicbir sey uretmemekti — `20-cfpb-complaints.csv`
   * (5.000 sikayet, `date_received` kolonu dolu) tahmin edilebilir bir dosya
   * oldugu halde "SERI_YOK" doneriyordu.
   *
   * YALNIZ SON CARE: sayisal bir hedef bulunduysa ASLA devreye girmez. Kullanici
   * ciro sordugunda satir sayisini tahmin etmek, sordugunun yerine baska bir
   * seyi cevaplamak olurdu.
   *
   * Hedef adi turetilmis oldugunu acikca soyler; dosyada boyle bir kolon yok.
   */
  const isCountSeries = targetSelection.header === null && hasDateAxis(dateSelection) && body.length > 0;
  // "Adet" bilincli secildi: `isClearlyNonNegativeForecastTarget` sezgisi bu
  // kelimeyi zaten taniyor, boylece sayim serisi negatif olamama sinirini
  // paylasilan bir sezgiye dokunmadan aliyor. Bir sayim eksi olamaz.
  const countTargetHeader = 'Kayıt Adedi';
  const targetNumbers = isCountSeries
    ? new Array<number | null>(body.length).fill(1)
    : (targetCandidate?.derivedValues
      ?? (targetSelection.index >= 0 ? columnToNumbers(body.map((r) => r[targetSelection.index] ?? '')) : []));
  const effectiveTargetHeader = isCountSeries ? countTargetHeader : targetSelection.header;
  const targetMissingRows = body.length - targetNumbers.filter((value) => value !== null).length;
  // Gun/ay sirasi VERIDEN cozuldu mu, yoksa varsayildi mi? Ikisi ayni sey degil.
  let dateEvidence: DateOrderEvidence = 'not_applicable';
  // Gunluk toplam, o gun katki veren kayit sayisiyla mi hareket ediyor?
  let kapsam: { r: number; kayma: number } | null = null;
  // Her satirin dustugu donem; kaynak kolonu aramasi ve panel icin gerekli.
  const donemAnahtari: Array<string | null> = new Array(body.length).fill(null);

  if (hasDateAxis(dateSelection)) {
    const dailyGroups = new Map<string, { date: Date; values: number[] }>();
    // Gun/ay sirasi kolonun tamamina bakilarak bir kez belirlenir; aksi halde
    // aa/gg/yyyy bicimli bir dosyada satirlarin bir kismi yanlis aya dusuyor.
    // Bilesik eksende (yil+ay kolonlari) boyle bir belirsizlik yoktur.
    if (dateSelection.index >= 0) {
      dateEvidence = dateOrderEvidence(body.map((r) => r[dateSelection.index] ?? ''));
    }
    const cozTarih = makeDateResolver(dateSelection, body);
    body.forEach((r, rowIndex) => {
      const actual = targetNumbers[rowIndex] ?? null;
      const parsedDate = cozTarih(r);
      if (actual !== null && parsedDate !== null) {
        const ds = formatDateOnly(parsedDate);
        donemAnahtari[rowIndex] = ds;
        const cur = dailyGroups.get(ds) ?? { date: parsedDate, values: [] };
        cur.values.push(actual); dailyGroups.set(ds, cur);
      }
    });
    const tl = effectiveTargetHeader ? normalizeLabel(effectiveTargetHeader) : "";
    const useAverage = !isDerivedTarget && /fiyat|price|skor|score|oran|rate|memnuniyet|derece/.test(tl);
    const siraliGruplar = Array.from(dailyGroups.values())
      .map((g) => ({ row: formatDateOnly(g.date), actual: Math.round((useAverage ? g.values.reduce((s, v) => s + v, 0) / g.values.length : g.values.reduce((s, v) => s + v, 0)) * 100) / 100, parsedDate: g.date, katki: g.values.length }))
      .sort((a, b) => a.parsedDate.getTime() - b.parsedDate.getTime());
    series = siraliGruplar.map(({ row, actual, parsedDate }) => ({ row, actual, date: parsedDate }));
    // Toplanan bir seride duzey, o doneme kac kaydin dustuguyle birlikte
    // hareket eder. Ortalanan seride (fiyat/oran/skor) bu sorun yoktur.
    if (!useAverage) {
      // SAYIM SERISINDE KAPSAM KONTROLU ANLAMSIZDIR: donem toplami ile o
      // donemin kayit sayisi TANIMI GEREGI ayni sayidir, dolayisiyla r her
      // zaman 1.0 cikar ve uyari her dosyada oter. Uyarinin metni de yanlis
      // olurdu — "egilimin bir kismi kayit sayisinin degisimi olabilir"
      // derken, sayim serisinde kayit sayisi ZATEN olculen metriktir.
      if (!isCountSeries) {
        kapsam = kapsamBagimliligi(siraliGruplar.map((g) => g.katki), siraliGruplar.map((g) => g.actual));
      }
    }
  } else {
    series = body.map((_, i) => ({ row: `Satır ${i + 1}`, actual: targetNumbers[i] ?? 0 })).filter((p) => p.actual !== 0);
  }

  const tl = effectiveTargetHeader ? normalizeLabel(effectiveTargetHeader) : "";
  const targetUsesAverage = !isDerivedTarget && /fiyat|price|skor|score|oran|rate|memnuniyet|derece/.test(tl);
  const dailyConfidence = linearConfidence(series.map((p) => p.actual));
  let aggregationPeriodDays = 1;
  let aggregationReason: string | null = null;

  // Otomatik dönem toplulaştırması KALDIRILDI (ölçümle).
  //
  // Buradaki kural, günlük seri "gürültülü" göründüğünde veriyi 7/14/30 günlük
  // toplamlara indiriyor ve seçimi `linearConfidence` ile yapıyordu — yani
  // DÜZ BİR DOĞRUNUN ne kadar iyi oturduğuna bakarak. İki kusuru vardı:
  // toplamak her zaman daha doğrusal görünür, ve düz doğru ölçütü HAFTALIK
  // MEVSİMSELLİĞİ gürültü sayar. Oysa mevsimsellik sinyaldir, motorun tam da
  // modellemesi gereken şeydir.
  //
  // Sonuç, kullanıcının vermediği sessiz bir dönüşümdü: 731 günlük gözlemi
  // olan `15-bike-sharing.csv` 25 aylık noktaya indiriliyor, ardından
  // "tahmin için yetersiz" deniyordu.
  //
  // Ölçüldü — 21 gerçek veri setinde uçtan uca %70/%30 tutma testi
  // (`scripts/holdout-real-datasets.ts`):
  //   kural açıkken          : 3/21 tahmin edilebildi, 2/3 tabanı geçti
  //   toplulaştırma en az 60 nokta bırakmaya zorlanınca : 5/21, 4/5
  //   kural kaldırılınca     : 6/21 tahmin edilebildi, 4/6 tabanı geçti
  // Kaldırılınca `01-online-retail` MASE 0.212, `16-seoul-bike` 0.746 verdi;
  // ikisi de kural açıkken hiç tahmin üretemiyordu.
  //
  // Kullanıcı isterse dönemi kendisi seçebilir; sistem onun adına sessizce
  // granülerlik düşürmez.

  const values = series.map((p) => p.actual);
  const n = values.length;
  const mean = n === 0 ? 0 : values.reduce((s, v) => s + v, 0) / n;
  const variance = n === 0 ? 0 : values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  // Aykırı değer kuralı: medyan/MAD tabanlı düzeltilmiş z-skoru, eşik 3.5
  // (`forecastEngine.ts`'teki `detectAnomalies` ile aynı kural). Öncesinde
  // burada ortalama/standart sapma tabanlı `z >= 2.2` kullanılıyordu; aynı
  // dosyada iki farklı aykırı değer kuralı vardı ve kullanıcıya görünen yol
  // sağlam OLMAYANI kullanıyordu.
  //
  // Ölçüldü — temiz veride kaç nokta işaretleniyor (gerçek aykırı sayısı 0):
  //   normal n=200  -> z>=2.2: 10 nokta,  MAD>=3.5: 0
  //   normal n=1000 -> z>=2.2: 31 nokta,  MAD>=3.5: 0
  // z>=2.2 normal dağılımda yapısal olarak ~%2.8'i işaretler; bu sayı bir
  // bulgu değil, eşiğin kendisidir. Ayrıca ortalama ve standart sapma aykırı
  // değerlerle şişer (maskeleme), medyan ve MAD şişmez.
  // Gerçek aykırı değerleri kaçırmıyor: 3 adet 10/50/200 sigma aykırı değer
  // eklenen seride iki kural da 3'ünü de buldu.
  //
  // Bu sayı yalnızca ekrandaki kartı değil, `chat.ts`'te modele verilen
  // `unusualRecords` bağlamını ve rapordaki "Anomali Sayısı"nı da besliyor;
  // yanlış pozitifler oralarda anlatıya dönüşüyordu.
  const anomalyCentre = medianOfValues(values);
  const anomalyMad = medianOfValues(values.map((v) => Math.abs(v - anomalyCentre)));
  const anomalyThreshold = anomalyMad > 0 ? 3.5 : 3;
  const anomalyScore = (value: number): number => {
    if (anomalyMad > 0) return Math.abs((0.6745 * (value - anomalyCentre)) / anomalyMad);
    return std === 0 ? 0 : Math.abs((value - mean) / std);
  };
  const anomalies: AnomalyPoint[] = series
    .map((p, i) => ({ index: i, name: p.row, value: p.actual, z: anomalyScore(p.actual) }))
    .filter((p) => p.z >= anomalyThreshold);

  const xMean = n <= 1 ? 0 : (n - 1) / 2;
  const slopeDen = values.reduce((s, _, i) => s + (i - xMean) ** 2, 0);
  const slope = slopeDen === 0 ? 0 : values.reduce((s, v, i) => s + (i - xMean) * (v - mean), 0) / slopeDen;
  const intercept = mean - slope * xMean;
  const movingWindow = Math.min(14, Math.max(3, Math.floor(n / 5)));
  const smoothingAlpha = 0.35;
  // Aylik eksende haftalik mevsimsellik aramak anlamsizdir.
  const hasWeekly = isDailyAxis(dateSelection) && n >= 21;

  const linearFitted = values.map((_, i) => intercept + slope * i);
  const maFitted = values.map((_, i) => { if (i === 0) return values[0]; const w = values.slice(Math.max(0, i - movingWindow), i); return w.reduce((s, v) => s + v, 0) / w.length; });
  let level = values[0] ?? 0;
  const expFitted = values.map((v, i) => { if (i === 0) return v; const pred = level; level = smoothingAlpha * v + (1 - smoothingAlpha) * level; return pred; });
  const seasonalFitted = values.map((v, i) => hasWeekly && i >= 7 ? values[i - 7] : maFitted[i] ?? v);

  const candidates = [
    { name: "Linear trend", description: "Linear trend forecast + z-score anomaly detection", fitted: linearFitted, predict: (s: number) => intercept + slope * (n + s) },
    { name: "Moving average", description: `${movingWindow}-point moving average`, fitted: maFitted, predict: () => { const w = values.slice(Math.max(0, values.length - movingWindow)); return w.reduce((s, v) => s + v, 0) / Math.max(w.length, 1); } },
    { name: "Exponential smoothing", description: "Exponential smoothing forecast", fitted: expFitted, predict: () => level },
    { name: "Weekly seasonal naive", description: "Weekly seasonal forecast", fitted: seasonalFitted, predict: (s: number) => { if (!hasWeekly) { const w = values.slice(Math.max(0, values.length - movingWindow)); return w.reduce((x, v) => x + v, 0) / Math.max(w.length, 1); } return values[Math.max(0, values.length - 7 + (s % 7))] ?? mean; } }
  ];

  const score = (c: typeof candidates[0]) => {
    const start = c.name === "Weekly seasonal naive" && hasWeekly ? 7 : 1;
    const errs = values.map((v, i) => i >= start ? v - c.fitted[i] : null).filter((e): e is number => e !== null && Number.isFinite(e));
    const mae = errs.length === 0 ? 0 : errs.reduce((s, e) => s + Math.abs(e), 0) / errs.length;
    const rmse = errs.length === 0 ? 0 : Math.sqrt(errs.reduce((s, e) => s + e ** 2, 0) / errs.length);
    return { ...c, mae, rmse };
  };

  const selectedModel = candidates.map(score).filter((c) => hasWeekly || c.name !== "Weekly seasonal naive").sort((a, b) => a.rmse - b.rmse)[0] ?? score(candidates[0]);
  const fitted = selectedModel.fitted;
  /**
   * Gösterilen güven artık gerçek bir kronolojik holdout'tan geliyor — aynı
   * `forecastEngine.ts` motoru "Gelecek Tahmini" ekranının (`/api/ml/analyze`)
   * kullandığı motordur. Önceden bu fonksiyon, modelin KENDİ eğitildiği veriye
   * (in-sample) ne kadar uyduğunu ölçüp bunu "güven" diye gösteriyordu — aynı
   * veri seti için Dashboard'daki bu widget ile "Gelecek Tahmini" ekranı
   * FARKLI (biri iyimser/in-sample, biri dürüst/holdout) güven sayısı
   * veriyordu. Yukarıdaki `candidates`/`selectedModel`/`fitted`, yalnızca
   * geçmiş çizginin GÖRSEL uyum eğrisi için kalıyor; döndürülen güven/metrik/
   * tahmin sayıları artık ondan değil, `validated`den geliyor.
   */
  const validated = buildValidatedForecast(series, 3, effectiveTargetHeader);
  const hasValidated = validated.metrics !== null;
  const displayConfidence = validated.confidence ?? 0;
  const returnedMae = validated.metrics?.mae ?? 0;
  const returnedRmse = validated.metrics?.rmse ?? 0;
  const returnedR2 = validated.metrics?.r2 ?? 0;

  // Doğrulanmış tahmin yoksa sahte noktalar (son değer ya da üç sıfır)
  // üretilmez; boş liste + insufficient readiness dürüst sonuçtur.
  const forecast = validated.data.map((point) => ({ row: point.row, predicted: point.predicted }));

  // Yil+ay kolonlarindan kurulan eksende donem AYdir; 'gun' demek yanlis olurdu.
  const periodLabel = aggregationPeriodDays > 1
    ? `${aggregationPeriodDays} günlük dönem`
    : (dateSelection.composite && dateSelection.composite.dayIndex < 0 ? 'ay' : 'gün');
  const requirements: string[] = [];
  const caveats: string[] = [
    'Gösterilen oran, geçmişten ayrılmış bir test döneminde ölçülen isabettir; gelecekte de aynı sonucu garanti etmez.',
    'Tahmin yalnızca geçmiş eğilimi uzatır. Kampanya, zam, tatil veya tek seferlik olayları bilemez.'
  ];

  let hazirlik: ForecastReadiness['level'] = 'good';
  if (!hasDateAxis(dateSelection)) {
    hazirlik = 'insufficient';
    // Metin, motorun gerçekte ne yaptığını söylemeli. Tahmin motoru artık
    // tarihsiz seride tahmin ÜRETMİYOR (satır sırası güvenilir bir zaman
    // ekseni değil); "satır sırasına göre yapıldı" demek yanlış olurdu.
    requirements.push('Dosyada tarih kolonu yok. Satır sırası güvenilir bir zaman ekseni olmadığı için tahmin üretilmedi; tarih içeren bir kolon ekleyin.');
  }
  if (!hasValidated || n < 12) {
    hazirlik = 'insufficient';
    // Eşik motorunkiyle aynı olmalı: `max(12, ufuk * 4)`. Kullanıcıya 8 nokta
    // yeterliymiş gibi söylenip sonra motorun reddetmesi, çelişkili bir mesaj.
    requirements.push(`Şu an ${n} veri noktası var (${periodLabel} bazında). Anlamlı bir eğilim için en az 12, tercihen 24 nokta gerekir; uzun ufuklu tahminler daha fazlasını ister.`);
  } else if (n < 24) {
    if (hazirlik !== 'insufficient') hazirlik = 'limited';
    requirements.push(`${n} veri noktasıyla çalışıldı (${periodLabel} bazında). 24 nokta ve üzeri geçmiş, eğilimi çok daha güvenilir yapar.`);
  }
  if (hazirlik !== 'insufficient' && displayConfidence < 0.5) {
    hazirlik = 'limited';
    requirements.push('Geçmiş veri oldukça dalgalı; eğilim zayıf. Bu tahmini tek başına karar dayanağı yapmayın.');
  }
  if (targetMissingRows > 0) {
    requirements.push(`${targetMissingRows.toLocaleString('tr-TR')} satırda "${targetSelection.header ?? 'hedef'}" değeri okunamadığı için tahmine katılmadı.`);
  }
  if (dateSelection.invalidCount > 0) {
    requirements.push(`${dateSelection.invalidCount.toLocaleString('tr-TR')} satırdaki tarih çözülemedi ve zaman eksenine katılmadı.`);
  }
  // Gün/ay sırası veriden çözülemediyse bunu SÖYLEMEK gerekir. "05/03/2026"
  // biçimindeki bir kolonda hiçbir satırda gün 12'yi aşmıyorsa hangi bileşenin
  // gün olduğu veriden bilinemez; ürün Türkçe biçimi (gün önde) varsayar.
  // Varsayım doğru olabilir ama ölçülmüş değildir ve seri yanlış aylara
  // dağılmışsa tahmin de mevsimselliği yanlış öğrenir.
  if (dateEvidence === 'ambiguous') {
    requirements.push(`"${dateSelection.header}" kolonunda gün/ay sırası veriden belirlenemedi (hiçbir satırda ilk iki bileşen 12'yi aşmıyor); Türkçe biçim varsayılarak gün önde okundu. Dosya ay/gün biçimindeyse tarihler yanlış aylara düşer.`);
  } else if (dateEvidence === 'inconsistent') {
    requirements.push(`"${dateSelection.header}" kolonunda tarih biçimi tutarsız: bazı satırlarda ilk bileşen, bazılarında ikinci bileşen 12'yi aşıyor. Tek bir okuma bütün satırları doğru çözemez.`);
  }

  // Esikler yukarida `kapsamBagimliligi` yorumunda olculerek gerekcelendirildi.
  const kapsamUyarisi = kapsam !== null && Math.abs(kapsam.r) >= 0.7 && Math.abs(kapsam.kayma) >= 0.10 ? kapsam : null;
  if (kapsamUyarisi) {
    const yon = kapsamUyarisi.kayma < 0 ? 'azalmış' : 'artmış';
    requirements.push(
      `Bu seri her dönemin kayıtlarını TOPLUYOR ve dönem başına kayıt sayısı seri boyunca %${Math.abs(Math.round(kapsamUyarisi.kayma * 100))} ${yon} (toplamla ilişkisi r=${kapsamUyarisi.r.toFixed(2)}). Gördüğünüz eğilimin bir kısmı "${targetSelection.header ?? 'hedef'}" değerinin değil, o dönem veri gönderen kayıt sayısının değişimi olabilir. Kaynak (mağaza, şube, sensör) kümesi sabit değilse önce onu sabitleyin.`
    );
  }

  // Kapsam kaydiysa, kaynak kumesi sabit tutuldugunda serinin ne oldugunu da
  // hesapla. Bu ANA SERIYI DEGISTIRMEZ; kullaniciya ikinci bir okuma sunar.
  let coverageAdjusted: CoverageAdjustedSeries | null = null;
  if (kapsamUyarisi && dateSelection.index >= 0) {
    const kaynak = pickSourceColumn(headers, body, donemAnahtari, dateSelection.index, targetSelection.index);
    if (kaynak) {
      const donemKaynak = new Map<string, Map<string, number>>();
      const kaynakDonemleri = new Map<string, Set<string>>();
      body.forEach((row, rowIndex) => {
        const donem = donemAnahtari[rowIndex];
        const deger = targetNumbers[rowIndex];
        if (!donem || deger === null || deger === undefined) return;
        const kimlik = (row[kaynak.index] ?? '').trim();
        if (kimlik.length === 0) return;
        if (!donemKaynak.has(donem)) donemKaynak.set(donem, new Map());
        const kova = donemKaynak.get(donem)!;
        kova.set(kimlik, (kova.get(kimlik) ?? 0) + deger);
        if (!kaynakDonemleri.has(kimlik)) kaynakDonemleri.set(kimlik, new Set());
        kaynakDonemleri.get(kimlik)!.add(donem);
      });
      const donemler = Array.from(donemKaynak.keys()).sort();
      const kararli = new Set(
        Array.from(kaynakDonemleri.entries())
          .filter(([, donemKumesi]) => donemKumesi.size >= donemler.length * KAPSAM_ESIGI)
          .map(([kimlik]) => kimlik)
      );
      if (kararli.size >= 1 && kararli.size < kaynakDonemleri.size) {
        const panelSeri = donemler
          .map((donem) => {
            const kova = donemKaynak.get(donem)!;
            let toplam = 0;
            let katki = 0;
            for (const [kimlik, deger] of kova) {
              if (!kararli.has(kimlik)) continue;
              toplam += deger; katki += 1;
            }
            return { row: donem, actual: Math.round(toplam * 100) / 100, katki, date: new Date(Date.parse(donem)) };
          })
          .filter((p) => p.katki > 0);
        if (panelSeri.length >= 12) {
          const panelTahmin = buildValidatedForecast(
            panelSeri.map((p) => ({ row: p.row, actual: p.actual, date: p.date })),
            3,
            targetSelection.header
          );
          coverageAdjusted = {
            sourceColumn: kaynak.header,
            totalSources: kaynakDonemleri.size,
            stableSources: kararli.size,
            coverageThreshold: KAPSAM_ESIGI,
            series: panelSeri.map((p) => ({ row: p.row, actual: p.actual })),
            forecast: panelTahmin.data.map((p) => ({ row: p.row, predicted: p.predicted })),
            model: panelTahmin.model,
            confidence: panelTahmin.confidence,
            note: `Bu seri, "${kaynak.header}" kolonundaki ${kaynakDonemleri.size.toLocaleString('tr-TR')} kaynaktan dönemlerin en az %${Math.round(KAPSAM_ESIGI * 100)}'inde veri gönderen ${kararli.size.toLocaleString('tr-TR')} tanesiyle sınırlıdır. Seviyesi ana seriden DÜŞÜKTÜR ve onunla aynı büyüklük değildir; karşılaştırılabilir olan, zaman içindeki değişimidir.`
          };
        }
      }
    }
  }

  // Turetilmis bir hedefle calisildigi SESSIZ kalmamali: kullanici dosyasinda
  // "Kayit Adedi" diye bir kolon aramaya cikar ve bulamaz.
  if (isCountSeries) {
    requirements.push(
      'Bu dosyada ölçülecek sayısal bir kolon bulunamadı; bunun yerine DÖNEM BAŞINA KAYIT ADEDİ tahmin edildi '
      + '(ör. günlük şikâyet/sipariş/işlem sayısı). "Kayıt Adedi" dosyanızda bir kolon değildir, satırlar sayılarak üretilmiştir. '
      + 'Tutar veya miktar tahmini istiyorsanız dosyaya sayısal bir ölçü kolonu ekleyin.'
    );
  }

  const warnings: string[] = [];
  if (isCountSeries) {
    warnings.push('SAYIM_SERISI: Sayısal ölçü kolonu bulunamadığı için dönem başına kayıt adedi tahmin edildi.');
  }
  if (kapsamUyarisi) {
    warnings.push(`KAPSAM_DEGISIYOR: Dönem başına kayıt sayısı %${Math.abs(Math.round(kapsamUyarisi.kayma * 100))} değişmiş ve toplamla r=${kapsamUyarisi.r.toFixed(2)} ilişkili; eğilim kısmen kapsam değişimi olabilir.`);
  }
  if (coverageAdjusted) {
    warnings.push(`SABIT_KAYNAK_SERISI_VAR: "${coverageAdjusted.sourceColumn}" kolonundaki ${coverageAdjusted.totalSources} kaynaktan ${coverageAdjusted.stableSources} tanesi dönem boyunca sürekli veri göndermiş; kapsamdan arındırılmış alternatif seri hesaplandı.`);
    requirements.push(`Kapsam etkisini dışlamak isterseniz, dönem boyunca kesintisiz veri gönderen ${coverageAdjusted.stableSources} kaynakla sınırlı bir seri de hazır ("aynı mağaza satışları" mantığı). Bu serinin seviyesi daha düşüktür; karşılaştırılabilir olan değişimidir.`);
  }
  if (dateEvidence === 'ambiguous') {
    warnings.push(`TARIH_DUZENI_VARSAYILDI: "${dateSelection.header}" kolonunda gün/ay sırası veriden çözülemedi; gün önde varsayıldı.`);
  }
  if (dateEvidence === 'inconsistent') {
    warnings.push(`TARIH_DUZENI_TUTARSIZ: "${dateSelection.header}" kolonunda gün/ay sırası satırdan satıra değişiyor.`);
  }
  if (dateSelection.invalidCount > 0) {
    warnings.push(`TARIH_COZULEMEDI: ${dateSelection.invalidCount} satırdaki tarih çözülemedi ve zaman eksenine katılmadı.`);
  }
  if (targetMissingRows > 0) {
    warnings.push(`HEDEF_DEGER_OKUNAMADI: ${targetMissingRows} satırda "${targetSelection.header ?? 'hedef'}" değeri sayıya çevrilemedi.`);
  }
  if (!hasValidated) {
    warnings.push('DOGRULANMIS_TAHMIN_YOK: Kronolojik holdout kurulamadı; güven ve hata metrikleri ölçülmedi.');
  }
  /**
   * MOTORUN KENDI UYARILARI DA TASINIR.
   *
   * `buildValidatedForecast` zaten `NEGATIF_TAHMIN_SINIRLANDI`, `NEGATIF_R2`,
   * `DOGRULAMA_YOK` gibi kodlanmis uyarilar uretiyordu; bu fonksiyon onlari
   * ATIYORDU. Sonuc, gercek veride sessiz bir yanlis anlama uretiyordu.
   *
   * Olculdu — `data/muhasebe-holdout/mh-01-online-retail-tam-tablo.csv`
   * (41.685 satirlik gercek muhasebe disa aktarimi, 305 gunluk ciro serisi):
   * serinin son gunu tek basina -164.582 (toplu iptal/duzeltme partisi; toplam
   * ciro 640.577). Hareketli ortalama bu yuzden negatife dusuyor, hedef
   * "negatif olamaz" oldugu icin 0'a KIRPILIYOR ve kullaniciya "2011-12-10: 0,
   * 2011-12-11: 0, 2011-12-12: 0" gosteriliyordu. Motor bunu
   * `NEGATIF_TAHMIN_SINIRLANDI` ile bildiriyordu ama uyari cagirana hic
   * ulasmiyordu; kullanicinin gordugu tek aciklama "gecmis veri oldukca
   * dalgali" idi.
   *
   * Sifir bir tahmin degil, bir SINIRIN kendisidir. Bunu soylemeden gostermek,
   * olcmedigimiz bir seyi olcmus gibi sunmaktir.
   */
  for (const uyari of validated.warnings) {
    if (!warnings.includes(uyari)) warnings.push(uyari);
  }
  if (validated.warnings.some((w) => w.startsWith('NEGATIF_TAHMIN_SINIRLANDI'))) {
    requirements.push(
      `Tahmin edilen değer sıfırın altına düştüğü için sıfırda sınırlandı — gösterilen "0" bir tahmin değil, alt sınırın kendisidir. Geçmişteki sert düşüşün (ör. toplu iade/iptal günü) gerçekten tekrarlanacak bir eğilim mi yoksa tek seferlik bir kayıt mı olduğunu kontrol edin.`
    );
  }

  const headline = hazirlik === 'insufficient'
    ? 'Bu veriyle güvenilir bir gelecek tahmini yapılamaz; aşağıdaki eksikler giderilmeden sonuca dayanmayın.'
    : hazirlik === 'limited'
      ? 'Tahmin üretildi ama dayanağı zayıf; yön fikri verir, kesin sayı olarak kullanmayın.'
      : 'Geçmiş veri eğilimi izlemeye yetiyor; tahmin yön göstergesi olarak kullanılabilir.';

  const readiness: ForecastReadiness = {
    level: hazirlik,
    dateColumn: dateSelection.header ?? null,
    timePoints: n,
    periodLabel,
    requirements,
    caveats,
    headline
  };

  return {
    filename,
    model: hasValidated ? validated.model : (aggregationPeriodDays > 1 ? `${aggregationPeriodDays}-day aggregated ${selectedModel.description}` : selectedModel.description),
    targetColumn: effectiveTargetHeader,
    rowCount: body.length,
    featureCount: Math.max(headers.length - 1, 0),
    trainRows: validated.metrics?.train_rows ?? series.length,
    testRows: validated.metrics?.test_rows ?? 0,
    confidence: displayConfidence,
    accuracy: Math.round(displayConfidence * 100),
    metrics: { mae: Math.round(returnedMae * 100) / 100, rmse: Math.round(returnedRmse * 100) / 100, r2: Math.round(returnedR2 * 1000) / 1000, rawConfidence: Math.round(displayConfidence * 1000) / 1000 },
    debug: { targetColumn: effectiveTargetHeader, isCountSeries, dateColumn: dateSelection.header, targetMissingRows, invalidDateRows: dateSelection.invalidCount, dateOrderEvidence: dateEvidence, coverageCorrelation: kapsam === null ? null : Math.round(kapsam.r * 1000) / 1000, coverageDrift: kapsam === null ? null : Math.round(kapsam.kayma * 1000) / 1000, aggregationPeriodDays, aggregationReason, selectedModel: hasValidated ? validated.modelKey : selectedModel.name, validationMethod: hasValidated ? 'chronological_holdout' : 'insufficient_data', chartOverlayModel: selectedModel.name },
    series: series.map((p, i) => ({ row: p.row, actual: p.actual, predicted: Math.round(fitted[i] * 100) / 100 })),
    forecast,
    anomalies,
    readiness,
    warnings,
    coverageAdjusted,
    engine: 'builtin'
  };
}

/**
 * Ölçüldü: bu widget'ların "güven" değeri sabit kodlanmıştı (aykırı değer
 * varsa hep %82, yoksa hep %55; segment sayısı >=2 ise hep %78) — verinin
 * gerçek özelliklerine bakmadan basit bir boolean koşuluna bağlıydı. Bu
 * fonksiyonlar aynı dürüstlük ilkesini (forecastEngine.ts'teki gibi:
 * ölçemiyorsak iddia etmeyiz) anomali/segment tarafına da taşır.
 */
function anomalyScanConfidence(sampleSize: number, points: Array<{ z: number }>): number {
  // forecastEngine.ts'teki MIN_POINTS_FOR_VALIDATION ile aynı eşik: bu kadar
  // az noktada aykırı değer taraması istatistiksel olarak güvenilir değildir.
  if (sampleSize < 8) return 0;
  const sampleAdequacy = Math.min(1, sampleSize / 30);
  if (points.length === 0) {
    // "Aykırı değer bulunamadı" bilgisinin kendisi de örneklem yeterliliğine
    // bağlı bir güvenilirlik taşır; küçük bir örneklemde "yok" demek daha az
    // güvenilirdir.
    return Math.round(Math.min(0.6, 0.3 + sampleAdequacy * 0.3) * 100) / 100;
  }
  const averageZ = points.reduce((sum, p) => sum + p.z, 0) / points.length;
  // z=2.2 tespit eşiğinin kendisidir (bkz. forecastEngine.ts); z arttıkça
  // (ör. 4+) sinyalin gürültüden ayrışması daha nettir.
  const strength = Math.max(0, Math.min(1, (averageZ - 2.2) / 3.8));
  return Math.round(Math.min(0.9, Math.max(0.3, sampleAdequacy * 0.4 + strength * 0.6)) * 100) / 100;
}

/**
 * Segment (düşük/orta/yüksek) ayrımının ne kadar anlamlı olduğunu, gruplar
 * arası/toplam varyans oranı (eta-kare) YERİNE gerçek yayılıma (değişim
 * katsayısı) bakarak ölçer.
 *
 * Ölçüldü: eta-kare burada DAİRESEL bir hesaptır — düşük/orta/yüksek bantları
 * zaten AYNI değerler SIRALANIP üçe bölünerek üretiliyor; bu yüzden değerler
 * pratikte birbirine çok yakın olsa bile (ör. 95-105 arası) sıralı bir üçe
 * bölme neredeyse her zaman yüksek bir eta-kare üretir (bitişik sıralı
 * noktalar zaten birbirine yakın, bantlar arası fark ise büyütülmüş olur).
 * Yani "gruplar ayrışık mı" sorusunu, bantların KENDİSİNİ oluşturduğumuz aynı
 * sıralamadan sormak yanıltıcı yüksek bir sayı verir. Değişim katsayısı
 * (std/ortalama), bantlamadan bağımsız, ham verinin gerçekten ne kadar
 * yayıldığını ölçer.
 */
function medianOfValues(input: number[]): number {
  if (input.length === 0) return 0;
  const ordered = [...input].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? (ordered[middle - 1] + ordered[middle]) / 2 : ordered[middle];
}

function segmentSeparationConfidence(values: number[]): number {
  // `values` burada işlem satırları değil, zaten bölge/kategori bazında
  // toplanmış grup değerleridir (bkz. `summary.chartData`).
  if (values.length < 6) return 0;
  // Yayılım medyan/MAD ile ölçülür, ortalama/standart sapma ile DEĞİL.
  //
  // Ölçüldü (12 grup): değişim katsayısı (CV) sıralamayı TERS çeviriyordu —
  //   6'sı düşük 6'sı yüksek (gerçek ayrışma) -> CV 0.80
  //   11'i aynı + tek aşırı uç değer          -> CV 2.54
  //   14'ü aynı + tek baskın müşteri          -> CV 2.86
  // Yani ayrışması OLMAYAN veri, gerçek ayrışmadan yüksek güven alıyordu;
  // panoya "güçlü segmentasyon, 0.90" yazdırmak için tek bir baskın
  // müşteri/bölge yetiyordu ki bu gerçek iş verisinde çok yaygındır.
  // MAD/medyan aynı üç durumda 0.80 / 0.00 / 0.00 verir ve gerçek ayrışmalarda
  // CV ile neredeyse aynı ölçeğe oturur (3 kademeli segment: 0.83'e karşı
  // 0.79), bu yüzden aşağıdaki 0.5 kalibrasyonu değişmeden kalabiliyor.
  //
  // Bilinen ve kabul edilen sınır: grupların yarıdan fazlası aynı değerdeyse
  // MAD 0 olur, yani AZINLIK bölünmeleri (7/5, 9/3, 10/2) düşük güven alır.
  // Bu bir eksiklik ama yönü doğru: taban 0.2 sayesinde çıktı 0 değil ~0.3'tür,
  // yani kart kaybolmaz, yalnızca "zayıf kanıt" der.
  //
  // Ölçüldü — 11 senaryoda gerçek ayrışmanın en düşüğü ile ayrışma olmayanın
  // en yükseği:
  //   CV            : gerçek 0.53  /  yanlış 2.66  -> sıralama TERS
  //   budanmış CV   : gerçek 0.44  /  yanlış 2.39  -> iki uç değerde çöküyor
  //   MAD/medyan    : gerçek 0.00  /  yanlış 0.01  -> asla ters değil
  // IQR/medyan da denendi ve düzensiz çıktı (0.00, 0.00, 2.00, 8.00, 49.75).
  // Azınlık bölünmesini "birkaç uç değer"den ayıran bir ölçü BULUNAMADI;
  // 900 ile 20000 arasında ilkeli bir kesme noktası yok. Bu yüzden hata yönü
  // bilerek "az iddia etmek" seçildi.
  const centre = medianOfValues(values);
  if (centre === 0) return 0;
  const meanAbsoluteDeviation = medianOfValues(values.map((v) => Math.abs(v - centre)));
  const dispersion = meanAbsoluteDeviation / Math.abs(centre);
  // Tipik grubun medyandan sapması, medyanın en az yarısı kadarsa tam güven.
  const spreadConfidence = Math.min(1, dispersion / 0.5);
  const sampleAdequacy = Math.min(1, values.length / 12);
  return Math.round(Math.min(0.9, Math.max(0.2, spreadConfidence * 0.7 + sampleAdequacy * 0.3)) * 100) / 100;
}

export function buildMlInsights(fileContent: string, filename = "dataset.csv"): MlInsightsResult {
  const summary = buildDatasetSummary(fileContent, filename);
  const forecastBase = buildMlForecast(fileContent, filename);
  const numericValues = summary.chartData.map((p) => p.ciro).filter((v) => Number.isFinite(v));
  const sorted = [...numericValues].sort((a, b) => a - b);
  const lowCut = sorted[Math.floor(sorted.length / 3)] ?? 0;
  const highCut = sorted[Math.floor((sorted.length * 2) / 3)] ?? lowCut;
  const segMap = new Map<string, { count: number; total: number }>();
  numericValues.forEach((v) => {
    const label = v <= lowCut ? "Düşük değer" : v <= highCut ? "Orta değer" : "Yüksek değer";
    const cur = segMap.get(label) ?? { count: 0, total: 0 };
    cur.count += 1; cur.total += v; segMap.set(label, cur);
  });
  return {
    forecast: { type: "forecast", confidence: forecastBase.confidence, targetColumn: forecastBase.targetColumn, model: "Linear trend regression", metrics: forecastBase.metrics, debug: forecastBase.debug, data: forecastBase.forecast },
    anomalies: { type: "anomaly", confidence: anomalyScanConfidence(forecastBase.series.length, forecastBase.anomalies), model: "Z-score anomaly detection", data: forecastBase.anomalies.map((a) => ({ label: a.name, value: a.value, score: Math.round((a.z ?? 0) * 100) / 100 })) },
    segments: { type: "segment", confidence: segMap.size >= 2 ? segmentSeparationConfidence(numericValues) : 0, model: "Value-band segmentation", data: Array.from(segMap.entries()).map(([label, v]) => ({ label, count: v.count, averageValue: v.count === 0 ? 0 : Math.round((v.total / v.count) * 100) / 100 })) }
  };
}

export function buildAutomaticInsights(profile: DataProfile, insights: MlInsightsResult, summary: DatasetSummary): AutoInsights {
  const items: AutoInsights['items'] = [];
  const topGroup = [...summary.chartData].sort((a, b) => b.ciro - a.ciro)[0];
  const riskyColumns = profile.columns.filter((c) => c.nullRate >= 20).slice(0, 3);
  if (topGroup) items.push({ title: "En yüksek değer öne çıktı", description: `${topGroup.name} grubu ${Math.round(topGroup.ciro).toLocaleString("tr-TR")} değer ile ilk sırada.`, severity: "success", score: 0.95 });
  // Güveni 0 olan bir model çıktısı "değerlendiremedim" demektir; ondan içgörü
  // üretmek, olmayan bir kanıttan iddia çıkarmaktır.
  //
  // Ölçüldü: "Segment farkı oluştu" kartı 0.00 güvenle ekrana çıkıyordu.
  // Sebep, gösterim koşulunun güvenden BAŞKA bir şeye bakmasıydı:
  // `segments.data` üçe bölmeyle (tertile) üretiliyor, yani "Düşük/Orta/Yüksek
  // değer" her veri kümesinde garantili olarak oluşuyor ve koşul daima
  // sağlanıyordu. `segmentSeparationConfidence` ise 6'dan az grupta 0 döner —
  // yani ayrışmayı ölçemediğini söylüyordu. Kart yine de ayrışma iddia etti.
  if (insights.anomalies.data.length > 0 && insights.anomalies.confidence > 0) {
    const a = insights.anomalies.data[0] as any;
    items.push({ title: "Aykırı değer adayı", description: `${a.label} kaydı diğerlerinden belirgin biçimde ayrışıyor; incelenmesi önerilir.`, severity: "warning", score: 0.94 });
  }
  if (insights.segments.data.length >= 2 && insights.segments.confidence > 0) {
    const s = [...insights.segments.data].sort((a: any, b: any) => b.averageValue - a.averageValue)[0] as any;
    items.push({ title: "Segment farkı oluştu", description: `${s.label} segmenti ortalama değer açısından ayrışıyor.`, severity: "info", score: insights.segments.confidence });
  }
  // Karışık para birimi yüzünden marj hesaplanamamışsa içgörü üretilmez.
  const margin = summary.grossMargin;
  if (margin !== null && margin !== 0 && summary.costColumn !== null) items.push({ title: "Kârlılık oranı hesaplandı", description: `Brüt kâr oranı yaklaşık %${margin.toFixed(1)}.`, severity: margin < 20 ? "warning" : "success", score: margin < 20 ? 0.81 : 0.78 });
  if (riskyColumns.length > 0) items.push({ title: "Veri kalitesi kontrolü önerilir", description: `${riskyColumns.map((c) => c.name).join(", ")} kolonlarında boş değer oranı yüksek.`, severity: "warning", score: 0.86 });
  if (items.length === 0) items.push({ title: "Daha fazla veri gerekli", description: "Veri arttıkça tahmin, anomali ve segment içgörüleri daha anlamlı hale gelecek.", severity: "info", score: 0.5 });
  return { generatedAt: new Date().toISOString(), datasetType: profile.datasetType, rowCount: profile.rowCount, summary: `${profile.rowCount} satır ve ${profile.columnCount} kolon üzerinden ${Math.min(items.length, 5)} otomatik içgörü üretildi.`, items: items.sort((a, b) => b.score - a.score).slice(0, 5) };
}

export function detectDashboardTemplate(profile: DataProfile, verifiedDatasetType?: string | null): DashboardTemplate {
  // Doğrulanmış veri türü (profiler + classifier zinciri) varsa şablon ondan
  // seçilir; başlık regex'i yalnızca tür doğrulanamadığında ipucu olarak kalır.
  // Ölçüldü: stok dosyası başlığındaki 'stok' kelimesi perakende regex'ini
  // yakalayıp "Toplam Satış Değeri" kartı basıyordu.
  const verifiedTypeMap: Partial<Record<string, DashboardTemplate['key']>> = {
    sales: 'retail',
    financial: 'finance',
    insurance: 'insurance',
    hr: 'hr',
    inventory: 'inventory',
    operations: 'operations',
    customer_feedback: 'feedback'
  };
  if (verifiedDatasetType && verifiedTypeMap[verifiedDatasetType]) {
    const key = verifiedTypeMap[verifiedDatasetType]!;
    const verifiedLabels: Record<'retail' | 'finance' | 'hr' | 'inventory' | 'operations' | 'feedback' | 'insurance', string> = {
      insurance: 'Sigorta Poliçe ve Hasar Analizi',
      retail: 'Perakende ve E-ticaret',
      finance: 'Finans ve Nakit Akışı',
      hr: 'İnsan Kaynakları',
      inventory: 'Stok ve Depo Yönetimi',
      operations: 'Operasyon ve Üretim',
      feedback: 'Müşteri Geri Bildirimleri ve Yorumlar'
    };
    return { key, label: verifiedLabels[key], reason: `Doğrulanmış veri türü: ${verifiedDatasetType}.` };
  }
  const headers = profile.columns.map((column) => normalizeLabel(column.name)).join(' ');
  const candidates: Array<{ key: DashboardTemplate['key']; label: string; pattern: RegExp; reason: string }> = [
    // Ölçüldü: kanonik "Online Retail" veri seti (InvoiceNo, StockCode,
    // Description, Quantity, UnitPrice, CustomerID) bu desenle HİÇ eşleşmiyordu
    // ("stok" İngilizce "stock"u, "urun/order/siparis" ise "Quantity"/"UnitPrice"
    // gibi çok yaygın İngilizce perakende kolon adlarını yakalamıyordu) — dosya
    // sayfanın kendisinde "Satış Analitiği" diye doğru tanınırken, KPI/Trend
    // widget başlıkları yanlışlıkla "Finans" şablonuna (invoice eşleşmesiyle)
    // düşüyordu. "quantity/miktar/adet" ve "stock" eklenmesi bu gerçek retail
    // veri setini finans'tan ÖNCE (dizideki sırasıyla) doğru yakalar; finans'ın
    // "invoice/fatura" sinyaline dokunulmadı ki gerçek bir fatura/tahsilat
    // (AP/AR) veri seti hâlâ finans olarak sınıflansın.
    { key: 'retail', label: 'Perakende ve E-ticaret', pattern: /urun|product|siparis|order|stok|stock|inventory|iade|return|sepet|cart|quantity|miktar|adet/, reason: 'Ürün, sipariş, stok/miktar veya iade alanları algılandı.' },
    { key: 'finance', label: 'Finans ve Nakit Akışı', pattern: /nakit|cash|fatura|invoice|tahsilat|bakiye|balance|butce|budget|maliyet|cost/, reason: 'Finans, tahsilat, bütçe veya maliyet alanları algılandı.' },
    { key: 'hr', label: 'İnsan Kaynakları', pattern: /personel|employee|calisan|departman|department|turnover|attrition|ise alim|hiring/, reason: 'Personel, departman veya çalışan kaybı alanları algılandı.' },
    { key: 'operations', label: 'Operasyon ve Üretim', pattern: /ekipman|equipment|makine|machine|ariza|failure|tedarik|supplier|uretim|production/, reason: 'Ekipman, üretim veya tedarik alanları algılandı.' },
  ];
  const match = candidates.find((candidate) => candidate.pattern.test(headers));
  return match || { key: 'general', label: 'Genel Kurumsal Analitik', reason: 'Genel tablo yapısı kullanıldı.' };
}

export function recommendWidgets(profile: DataProfile, insights: MlInsightsResult, summary: DatasetSummary, verifiedDatasetType?: string | null): DashboardWidget[] {
  const template = detectDashboardTemplate(profile, verifiedDatasetType);
  const labels = {
    retail: { total: 'Toplam Satış Değeri', risk: 'İade / Kayıp Oranı', distribution: 'Ürün ve Kanal Dağılımı', top: 'En Yüksek Satışlar' },
    finance: { total: 'Toplam Finansal Hacim', risk: 'Tahsilat / Risk Oranı', distribution: 'Finansal Dağılım', top: 'En Yüksek Tutarlar' },
    hr: { total: 'Toplam Ölçülen Değer', risk: 'Personel Kayıp Oranı', distribution: 'Departman Dağılımı', top: 'Öne Çıkan Gruplar' },
    // Stok adedi paradan farklı birimdedir; "satış değeri" kartı basılmaz.
    inventory: { total: 'Toplam Stok', risk: 'Kritik Stok Oranı', distribution: 'Ürün Bazında Stok Dağılımı', top: 'En Yüksek Stoklar' },
    operations: { total: 'Toplam Operasyon Değeri', risk: 'Arıza / Risk Oranı', distribution: 'Operasyon Dağılımı', top: 'En Yüksek Operasyonlar' },
    feedback: { total: 'Toplam Puan', risk: 'Olumsuz Yorum Oranı', distribution: 'Yorum Konusu Dağılımı', top: 'En Sık Konular' },
    general: { total: 'Toplam Değer', risk: 'Risk / Kayıp Oranı', distribution: 'Kategori Bazlı Değer Dağılımı', top: 'En Yüksek Değerler' }
    ,insurance: { total: 'Prim', risk: 'Hasar/Prim Oranı', distribution: 'Poliçe Dağılımı', top: 'Poliçeler' }
  }[template.key];
  const widgets: DashboardWidget[] = [
    // Ölçülebilir parasal toplam yoksa kart tamamen gizlenir; "—" ya da
    // boş değerle "Toplam Satış Değeri" göstermek yanıltıcıdır.
    { id: "kpi-revenue", type: "kpi", title: labels.total, score: summary.totalRevenue !== null && summary.totalRevenue > 0 ? 0.96 : 0, data: { value: summary.totalRevenue, helper: `${summary.rowCount} satır, ${summary.columnCount} kolon`, format: summary.totalRevenue !== null ? "currency" : "number" } },
    { id: "kpi-risk", type: "kpi", title: labels.risk, score: (summary.churnRate !== null && summary.churnRate > 0) || (summary.returnRate !== null && summary.returnRate > 0) ? 0.9 : ((summary.churnRate !== null || summary.returnRate !== null) ? 0.5 : 0), data: { value: summary.churnRate ?? summary.returnRate ?? null, helper: (summary.churnRate !== null || summary.returnRate !== null) ? "Yüklenen veriden otomatik hesaplandı" : "Hesaplanamadı", format: "percent" } },
    { id: "trend", type: "trend", title: `${summary.regionColumn || "Kategori"} · ${labels.distribution}`, score: summary.chartData.length > 1 ? 0.88 : 0, data: summary.chartData },
    { id: "top-n", type: "topN", title: labels.top, score: summary.chartData.length > 0 ? 0.76 : 0, data: [...summary.chartData].sort((a, b) => b.ciro - a.ciro).slice(0, 5) },
    { id: "profile", type: "profile", title: "Veri Profili", score: profile.columns.length > 0 ? 0.72 : 0, data: profile }
  ];
  const visible = widgets.filter((w) => w.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
  // Geri bildirim KPI'ları uzman motorunda puan ölçeği, duygu ve konu kanıtıyla
  // üretilir. Genel sayısal motor rating toplamını "toplam değer", product
  // kolonunu da satış dağılımı gibi sunmamalıdır.
  return verifiedDatasetType === 'customer_feedback' || verifiedDatasetType === 'insurance'
    ? visible.filter((widget) => widget.type === 'profile')
    : visible;
}

export function buildExportPayload(title: string, rows: Array<{ metric: string; value: string | number }>) {
  const safeTitle = (title.trim() || "Rapor").replace(/[\r\n]+/g, " ").slice(0, 150);
  const safeCell = (input: unknown) => {
    let value = String(input ?? "");
    if (/^[\t\r ]*[=+\-@]/.test(value)) value = `'${value}`;
    return `"${value.replace(/"/g, '""')}"`;
  };
  const header = "Metrik,Deger";
  const csvRows = rows.map((row) => `${safeCell(row.metric)},${safeCell(row.value)}`);
  const csv = [safeCell(safeTitle), "", header, ...csvRows].join("\n");
  const slug = safeTitle.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "rapor";
  return { fileName: `${slug}.csv`, contentType: "text/csv;charset=utf-8", base64Content: Buffer.from(csv, "utf8").toString("base64") };
}

export interface NlpClusterItem {
  topic: string;
  count: number;
  percentage: number;
}

export interface NlpAnalysisResult {
  hasComments: boolean;
  totalComments: number;
  topComplaint: NlpClusterItem | null;
  clusters: NlpClusterItem[];
  columnHeader: string | null;
}

export function extractNlpComplaints(fileContent: string, semanticMapping?: SemanticColumnMapping): NlpAnalysisResult {
  const rows = parseCsvShared(fileContent);
  if (rows.length <= 1) {
    return { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
  }

  const headers = rows[0] ?? [];
  const body = rows.slice(1);

  const commentHeaderPattern = /(^| )(yorum|comment|complaint|feedback|sikayet|review|narrative|destek|talep|metin|mesaj|aciklama|gorus)( |$)/;

  let targetColIndex = -1;
  let targetColHeader: string | null = null;
  let isExplicitCommentHeader = false;

  // Pano ve uzman geri bildirim motoru aynı metin kolonunu kullanmalıdır.
  // Kabul edilmiş semantik karar varsa başlık sırasına göre başka bir "review"
  // kolonuna düşmek iki katmanın farklı satırları analiz etmesine yol açar.
  const mappedCommentIndex = semanticColumnIndex(semanticMapping, 'feedback_text', headers);
  if (mappedCommentIndex !== -1) {
    targetColIndex = mappedCommentIndex;
    targetColHeader = headers[mappedCommentIndex];
    isExplicitCommentHeader = true;
  }

  for (let i = 0; targetColIndex === -1 && i < headers.length; i++) {
    // `_comment` gibi alanlar veri kaynağının metadata notudur; bir
    // satırda "Data courtesy of ..." bulunması müşteri yorumu değildir.
    const normalizedHeader = normalizeLabel(headers[i]);
    if (!/^\s*_/.test(headers[i]) && commentHeaderPattern.test(normalizedHeader)
      && !/(^| )(id|no|number|reference)( |$)/.test(normalizedHeader)) {
      targetColIndex = i;
      targetColHeader = headers[i];
      isExplicitCommentHeader = true;
      break;
    }
  }

  if (targetColIndex === -1) {
    for (let i = 0; i < headers.length; i++) {
      const vals = body.map((r) => r[i] ?? '').filter((v) => v.trim().length > 0);
      if (vals.length === 0) continue;
      const avgLen = vals.reduce((s, v) => s + v.length, 0) / vals.length;
      const numericCount = columnToNumbers(vals).filter((v) => v !== null).length;
      const distinctRatio = new Set(vals).size / vals.length;
      // Başlığı belirsiz bir kolon ancak gerçekten serbest metin görünümündeyse
      // adaydır. Ürün adları/açıklamaları çoğunlukla 20-30 karakterdir ve NLP
      // yorumu değildir.
      if (avgLen >= 40 && distinctRatio > 0.5 && numericCount / vals.length < 0.1) {
        targetColIndex = i;
        targetColHeader = headers[i];
        break;
      }
    }
  }

  if (targetColIndex === -1) {
    return { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
  }

  const commentRows = body.filter((row) => (row[targetColIndex] ?? '').trim().length > 0);
  const comments = commentRows.map((row) => (row[targetColIndex] ?? '').trim());

  if (comments.length === 0) {
    return { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
  }

  // Kaynakta doğrulanmış bir konu/issue kolonu varsa konu dağılımı doğrudan
  // o değerlerden çıkarılır. Böylece kredi raporu şikâyetindeki "report was
  // delivered" gibi ifadeler perakende "Kargo" konusu diye etiketlenmez.
  const structuredTopicIndex = semanticColumnIndex(semanticMapping, 'ticket_subject', headers);
  if (structuredTopicIndex !== -1) {
    const structuredCounts = new Map<string, number>();
    for (const row of commentRows) {
      const topic = String(row[structuredTopicIndex] ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (topic) structuredCounts.set(topic, (structuredCounts.get(topic) ?? 0) + 1);
    }
    if (structuredCounts.size > 0) {
      const totalComments = comments.length;
      const clusters = [...structuredCounts.entries()]
        .map(([topic, count]) => ({ topic, count, percentage: Number(((count / totalComments) * 100).toFixed(2)) }))
        .sort((left, right) => right.count - left.count || left.topic.localeCompare(right.topic, 'tr'));
      return {
        hasComments: true,
        totalComments,
        topComplaint: clusters[0] ?? null,
        clusters,
        columnHeader: targetColHeader
      };
    }
  }

  const topicDefinitions: Array<{ topic: string; keywords: string[] }> = [
    { topic: 'Kargo ve Teslimat Gecikmesi', keywords: ['kargo', 'gecikme', 'teslimat', 'kurye', 'varis', 'posta', 'gec geldi', 'ulasmadi', 'teslim', 'shipping', 'delivery', 'delay', 'delayed', 'courier', 'mail', 'arrived', 'late'] },
    { topic: 'Beden / Ebat Uyuşmazlığı', keywords: ['beden', 'ebat', 'olcu', 'kucuk', 'buyuk', 'dar', 'bol', 'kesim', 'numara', 'boyut', 'size', 'fit', 'small', 'large', 'tight', 'loose', 'measurement'] },
    { topic: 'Ambalaj / Paket Kutusunda Hasar', keywords: ['ambalaj', 'paket', 'kutu', 'hasar', 'yirtik', 'ezik', 'kirik', 'patlak', 'deforme', 'packaging', 'package', 'box', 'damaged', 'broken', 'torn', 'crushed'] },
    { topic: 'Ürün Kalitesi ve Kusur', keywords: ['kalite', 'kumas', 'ip', 'renk', 'soluk', 'kusur', 'bozuk', 'cabuk', 'kotu', 'kalitesiz', 'quality', 'defect', 'defective', 'poor', 'fabric', 'color'] },
    { topic: 'Fiyat / İade ve Fatura İşlemleri', keywords: ['fiyat', 'iade', 'ucret', 'pahali', 'fatura', 'odeme', 'para', 'tutar', 'price', 'refund', 'fee', 'expensive', 'bill', 'payment', 'money', 'amount', 'charged'] },
    { topic: 'Müşteri Hizmetleri ve Destek', keywords: ['musteri', 'destek', 'iletisim', 'cevap', 'telefon', 'temsilci', 'ilgisiz', 'customer', 'support', 'contact', 'response', 'phone', 'representative', 'service', 'agent'] }
  ];

  const counts: Record<string, number> = {};
  let matchedComplaintCount = 0;

  for (const comment of comments) {
    const searchable = ` ${normalizeLabel(comment)} `;
    let matched = false;
    for (const def of topicDefinitions) {
      if (def.keywords.some((keyword) => searchable.includes(` ${keyword} `))) {
        counts[def.topic] = (counts[def.topic] || 0) + 1;
        matchedComplaintCount += 1;
        matched = true;
        break;
      }
    }
    if (!matched) {
      counts['Diğer Müşteri Geri Bildirimleri'] = (counts['Diğer Müşteri Geri Bildirimleri'] || 0) + 1;
    }
  }

  const otherCount = counts['Diğer Müşteri Geri Bildirimleri'] || 0;
  // Eğer kolon açıkça bir yorum kolonu değilse ve hiçbir yorum bir şikayet/destek konusuna uymadıysa (hepsi "Diğer" ise)
  // bu kolon bir geri bildirim kolonu değildir (örn: Kategori, Durum, Şehir vb.).
  const minimumFallbackEvidence = Math.max(3, Math.ceil(comments.length * 0.05));
  if (!isExplicitCommentHeader && matchedComplaintCount < minimumFallbackEvidence) {
    return { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
  }

  const totalComments = comments.length;
  // Varsayılan perakende sözlüğü yorumların çoğunu açıklayamıyorsa, tesadüfen
  // eşleşen küçük bir azınlığı "en sık şikâyet" diye sunmak güvenilir değildir.
  // Metnin varlığını ve sayısını koruruz; konu listesini kanıt yetersizliği
  // nedeniyle boş bırakırız.
  if (otherCount / totalComments > 0.5) {
    return { hasComments: true, totalComments, topComplaint: null, clusters: [], columnHeader: targetColHeader };
  }
  const clusters: NlpClusterItem[] = Object.entries(counts)
    .map(([topic, count]) => ({
      topic,
      count,
      // Pozitif, seyrek bir kümeyi "%0" diye göstermek veriyle çelişir.
      // API iki ondalık saklar; istemci daha da küçük pozitif payları
      // count bilgisine bakarak "<%0,1" biçiminde sunar.
      percentage: Number(((count / totalComments) * 100).toFixed(2))
    }))
    .sort((a, b) => b.count - a.count);

  const topComplaint = clusters[0] ?? null;

  return {
    hasComments: true,
    totalComments,
    topComplaint,
    clusters,
    columnHeader: targetColHeader
  };
}

/**
 * Yerleşik (yedek) tam analiz.
 *
 * ML servisi ulaşılamadığında bu yol devreye girer. Tahmin, aykırı değer ve
 * segmentasyon hesapları `forecastEngine` modülüne devredilmiştir; buradaki iş
 * yalnızca CSV'den güvenilir bir zaman serisi çıkarmak ve sonucu API zarfına
 * yerleştirmektir.
 *
 * Önemli davranış: seri kurulamazsa **veri uydurulmaz**. Eski sürüm bu durumda
 * `[100, 120, 110]` dizisi üretip üzerine tahmin yapıyordu; artık tahmin boş
 * döner ve nedeni `warnings` içinde bildirilir.
 */
export function buildFullValidatedAnalysis(
  fileContent: string,
  filename = "dataset.csv",
  customTargetColumn: string | null = null,
  periods: number = 3
) {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const warnings: string[] = [];

  let targetIndex = customTargetColumn ? headers.indexOf(customTargetColumn) : -1;
  let targetHeader: string | null = customTargetColumn;
  // Türetilmiş bir hedefin (ör. Adet × Birim Fiyat) fiziksel karşılığı yok;
  // `selectTargetColumn` bunu `index: -1` ile işaretler — "hiçbir hedef
  // bulunamadı" durumuyla AYNI sentinel. Bu değişken ikisini ayırt eder.
  let derivedTargetValues: Array<number | null> | undefined;

  if (targetIndex === -1) {
    const targetSelection = selectTargetColumn(headers, body, filename);
    const candidate = targetSelection.header !== null
      ? targetSelection.numericColumns.find((c) => c.header === targetSelection.header && c.index === targetSelection.index)
      : undefined;
    // Kullanıcının yazdığı isim gerçekten bulunamadıysa VE otomatik seçilenle
    // aynı değilse uyar; aynıysa (ör. kullanıcı zaten önerilen türetilmiş
    // hedefi seçtiyse) yanlışlıkla "kolonu veride yok" demeyiz.
    if (customTargetColumn && customTargetColumn !== targetSelection.header) {
      warnings.push(`HEDEF_KOLON_BULUNAMADI: "${customTargetColumn}" kolonu veride yok; "${targetSelection.header ?? 'bilinmiyor'}" kolonu kullanıldı.`);
    }
    targetIndex = targetSelection.index;
    targetHeader = targetSelection.header;
    derivedTargetValues = candidate?.derivedValues;
  }

  if (targetIndex === -1 && !derivedTargetValues) {
    return {
      engine: 'builtin' as const,
      dataset_type: 'unknown',
      target_column: null,
      feature_columns: headers,
      forecast: null,
      anomalies: { model: 'Analiz yapılmadı', metrics: { count: 0 }, data: [] },
      segments: { model: 'Analiz yapılmadı', metrics: { groupCount: 0 }, data: [] },
      warnings: [...warnings, 'SAYISAL_KOLON_YOK: Veri setinde analiz edilebilecek sayısal bir kolon bulunamadı.']
    };
  }

  // Ayni eksen secimi: `buildMlForecast` yil+ay kolonlarindan eksen kurabiliyorsa
  // bu giris de kurabilmeli, yoksa ayni dosya iki yoldan farkli cevap verir.
  const dateSelection = pickDateAxis(headers, body);
  let series: SeriesPoint[] = [];

  // Hedef kolonun sayilari **kolon basina tek bir ayrac karariyla** cozulur.
  // Deger bazinda karar vermek gercek veride felaketti: gunluk ciro serisinde
  // uc ondalikli degerler binlik ayraci sanilip 1000 kat sisiyor, MAE 3.700
  // yerine 1.208.137 cikiyordu. Kanit kolonun icinde (dort ondalikli komsu
  // degerlerde) zaten vardi. Türetilmiş bir hedef için önceden hesaplanmış
  // `derivedTargetValues` doğrudan kullanılır — `row[-1]` okumak anlamsızdır.
  const targetValues = derivedTargetValues ?? columnToNumbers(body.map((row) => row[targetIndex] ?? ''));

  if (hasDateAxis(dateSelection)) {
    // Aynı güne düşen kayıtlar birleştirilir. Tutar/adet gibi ölçüler toplanır;
    // fiyat, oran, skor gibi ölçüler ortalanır — bir günde iki fiyatın toplamı
    // anlamsız olurdu.
    const dailyGroups = new Map<string, { date: Date; values: number[] }>();
    const cozTarih = makeDateResolver(dateSelection, body);
    body.forEach((row, rowIndex) => {
      const actual = targetValues[rowIndex] ?? null;
      const parsedDate = cozTarih(row);
      if (actual !== null && parsedDate !== null) {
        const key = formatDateOnly(parsedDate);
        const current = dailyGroups.get(key) ?? { date: parsedDate, values: [] };
        current.values.push(actual);
        dailyGroups.set(key, current);
      }
    });
    const label = targetHeader ? normalizeLabel(targetHeader) : "";
    // Türetilmiş hedef her zaman bir tutar/toplamdır; etiketindeki "Birim
    // Fiyat" alt dizesi yüzünden yanlışlıkla günlük ORTALAMA alınmamalı.
    const useAverage = !derivedTargetValues && /fiyat|price|skor|score|oran|rate|memnuniyet|derece/.test(label);
    series = Array.from(dailyGroups.values())
      .map((group) => ({
        row: formatDateOnly(group.date),
        actual: Math.round((useAverage
          ? group.values.reduce((sum, value) => sum + value, 0) / group.values.length
          : group.values.reduce((sum, value) => sum + value, 0)) * 100) / 100,
        date: group.date
      }))
      .sort((left, right) => left.date.getTime() - right.date.getTime());
  } else {
    // Tarih kolonu yoksa satır sırası kullanılır. Sıfır değerler **atılmaz**:
    // satışın sıfır olduğu bir dönem, veri eksikliği değil bilgidir.
    series = body
      .map((_row, index) => ({ row: `Dönem ${index + 1}`, actual: targetValues[index] ?? null }))
      .filter((point): point is { row: string; actual: number } => point.actual !== null);
    warnings.push('TARIH_KOLONU_YOK: Tarih kolonu bulunamadığı için seri satır sırasına göre kuruldu; mevsimsellik değerlendirilemedi.');
  }

  const forecast = buildValidatedForecast(series, periods, targetHeader);
  const anomalies = detectAnomalies(series);
  const segments = buildSegments(series.map((point) => point.actual));

  return {
    engine: 'builtin' as const,
    dataset_type: hasDateAxis(dateSelection) ? "time_series" : "transactional",
    target_column: targetHeader,
    feature_columns: headers.filter((header) => header !== targetHeader),
    forecast: forecast.metrics === null && forecast.data.length === 0 ? null : {
      model: forecast.model,
      confidence: forecast.confidence,
      target_column: targetHeader,
      metrics: forecast.metrics,
      data: forecast.data
    },
    anomalies: {
      model: anomalies.model,
      metrics: { count: anomalies.points.length, method: anomalies.method },
      data: anomalies.points
    },
    segments: {
      model: segments.model,
      metrics: { groupCount: segments.groups.length },
      data: segments.groups
    },
    warnings: [...warnings, ...forecast.warnings, ...anomalies.warnings, ...segments.warnings]
  };
}
