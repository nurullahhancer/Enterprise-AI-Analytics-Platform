/**
 * ML pipeline: forecasting, anomaly detection, segmentation, dashboard widgets.
 * All heavy computation lives here; routes just call these pure functions.
 */

import logger from '../../lib/logger';
import {
  columnToNumbers, parseCsvShared, toNumber, normalizeLabel, findColumn,
  parseFlexibleDate, parseDateWithOrder, inferDateOrder, formatDateOnly, inferColumnKind, ColumnKind
} from './parser';
import { buildSegments, buildValidatedForecast, detectAnomalies, SeriesPoint } from './forecastEngine';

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
  regionColumn: string;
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
  chartData: Array<{ name: string; ciro: number; maliyet: number; churn: number | null }>;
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
  key: 'retail' | 'finance' | 'hr' | 'operations' | 'general';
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
    const headerScore = /date|tarih|zaman|time|gun|ay|month/.test(normalizeLabel(header)) ? 2 : 0;
    const ratio = values.length === 0 ? 0 : validCount / values.length;
    return { index: i, header, validCount, invalidCount, score: ratio + headerScore };
  });
  const best = candidates.sort((a, b) => b.score - a.score)[0];
  return best && best.validCount > 0 && best.score >= 0.65
    ? { index: best.index, header: best.header, invalidCount: best.invalidCount, validCount: best.validCount }
    : { index: -1, header: null, invalidCount: 0, validCount: 0 };
}

function selectTargetColumn(headers: string[], body: string[][], filename = "dataset.csv") {
  const numericColumns = headers
    .map((header, i) => {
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
      const weakHint = /birim|unit|adet|quantity|qty|miktar|count|sayi|number/.test(nh) ? -2 : 0;
      const idPenalty = /(^id$| id$|_id|kod|code|telefon|phone|email|mail)/.test(nh) ? -5 : 0;
      const datePenalty = /date|tarih|zaman|time/.test(nh) ? -5 : 0;
      const coverage = body.length === 0 ? 0 : parsedValues.length / body.length;
      const score = totalValueHint + unitPriceHint + weakHint + idPenalty + datePenalty + taxPenalty + coverage + (nonZeroCount > 0 ? 1 : -3) + (variance > 0 ? 1 : -2);
      return { header, index: i, parsedValues, nonZeroCount, missingCount: body.length - parsedValues.length, zeroCount: parsedValues.length - nonZeroCount, score: Math.round(score * 1000) / 1000, columnType };
    })
    .filter((c) => (c.columnType === "numeric" || c.columnType === "currency") && c.parsedValues.length > 0)
    .sort((a, b) => b.score - a.score);

  const best = numericColumns[0];
  if (!best) {
    logger.warn("ML target selection failed: no numeric target column found", { columnCount: headers.length });
    return { index: -1, header: null, reason: "No numeric column found", numericColumns };
  }
  logger.info("ML target column selected", { candidateCount: numericColumns.length, bestScore: best.score });
  return { index: best.index, header: best.header, reason: "highest scored numeric column", numericColumns };
}

// ─── Public API ───────────────────────────────────────────────────────────────

export function buildDatasetSummary(fileContent: string, filename = "dataset.csv"): DatasetSummary {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const targetSelection = selectTargetColumn(headers, body, filename);
  let regionIndex = findColumn(headers, ["region", "bölge", "bolge", "şehir", "sehir", "il"]);
  if (regionIndex === -1) regionIndex = findColumn(headers, ["kategori", "category", "marka", "brand", "urun", "product", "kanal", "channel", "tip", "type", "segment", "ulke", "country"]);
  if (regionIndex === -1) {
    const profiles = headers.map((h, i) => {
      const vals = body.map((r) => r[i] ?? "");
      const nums = columnToNumbers(vals).filter((v): v is number => v !== null);
      return { index: i, type: inferColumnKind(h, vals, nums) };
    });
    const first = profiles.find((c) => c.type === "categorical");
    if (first) regionIndex = first.index;
  }
  const regionColumn = regionIndex >= 0 ? headers[regionIndex] : "Kategori";
  const revenueIndex = findColumn(headers, ["revenue", "ciro", "sales", "satış", "satis", "gelir", "amount", "tutar"]);
  const costIndex = findColumn(headers, ["cost", "maliyet", "expense", "gider"]);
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
  const columnNumbers = headers.map((_, index) => columnToNumbers(body.map((row) => row[index] ?? '')));
  const numericColumns = headers
    .map((h, i) => ({ header: h, index: i, values: columnNumbers[i].filter((v): v is number => v !== null) }))
    .filter((c) => c.values.length > 0);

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
  const rateValues = rateIndex >= 0 ? columnNumbers[rateIndex] : null;
  const mixedCurrency = currencies.length > 1;
  const canConvert = mixedCurrency && rateValues !== null
    && rateValues.every((rate) => rate !== null && Number.isFinite(rate) && rate > 0);
  const reportingCurrency = mixedCurrency && !canConvert
    ? null
    : (canConvert
        ? (body.map((row, index) => ({ code: (row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR'), rate: rateValues![index] }))
            .find((entry) => entry.rate === 1)?.code ?? currencies[0] ?? null)
        : currencies[0] ?? null);
  const summable = !(mixedCurrency && !canConvert);

  const valueIndex = targetSelection.index;
  const sumColumn = (index: number) => {
    if (index < 0) return 0;
    return columnNumbers[index].reduce<number>((sum, value, rowIndex) => {
      if (value === null) return sum;
      const rate = canConvert ? rateValues![rowIndex] : 1;
      return sum + value * (rate ?? 1);
    }, 0);
  };
  const totalRevenue = sumColumn(valueIndex);
  const totalCost = sumColumn(costIndex);

  const isPos = (v?: string) => {
    if (!v) return false;
    const n = v.trim().toLowerCase();
    return n === "evet" || n === "yes" || n === "true" || n === "1" || n === "y";
  };

  const computeColumnRate = (colIndex: number): { rate: number | null; isAmount: boolean; isRate: boolean } => {
    if (colIndex < 0) return { rate: null, isAmount: false, isRate: false };
    const colHeader = normalizeLabel(headers[colIndex]);
    const rawVals = body.map((r) => r[colIndex] ?? '');
    const numVals = columnNumbers[colIndex].filter((v): v is number => v !== null);

    const isRateOrPercent = /oran|rate|pct|yuzde|ratio|yüzde/.test(colHeader);
    const isAmountOrCurrency = /tutar|amount|fiyat|price|cost|maliyet|gelir|tl|usd|eur|\$|₺/.test(colHeader)
      || (!isRateOrPercent && numVals.length > 0 && numVals.some((v) => v > 1.0) && numVals.some((v) => v > 10.0));

    let calculatedRate = 0;
    if (isAmountOrCurrency) {
      const totalAmount = sumColumn(colIndex);
      calculatedRate = totalRevenue > 0 ? (totalAmount / totalRevenue) * 100 : 0;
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

  const grossMargin = totalRevenue === 0 ? 0 : ((totalRevenue - totalCost) / totalRevenue) * 100;

  const groups = new Map<string, { name: string; ciro: number; maliyet: number; churnAmount: number; churnCount: number; count: number; rates: number[] }>();
  body.forEach((r, i) => {
    const name = regionIndex >= 0 ? r[regionIndex] || `Satır ${i + 1}` : `Satır ${i + 1}`;
    const cur = groups.get(name) ?? { name, ciro: 0, maliyet: 0, churnAmount: 0, churnCount: 0, count: 0, rates: [] };
    // Grafik satırları da aynı kolon kararını **ve** aynı kur dönüşümünü
    // kullanır; aksi hâlde toplam ile grafiğin toplamı birbirini tutmazdı.
    const rowRate = canConvert ? (rateValues![i] ?? 1) : 1;
    const rowCiro = (valueIndex >= 0 ? columnNumbers[valueIndex][i] ?? 0 : 0) * rowRate;
    const rowCost = (costIndex >= 0 ? columnNumbers[costIndex][i] ?? 0 : 0) * rowRate;
    cur.ciro += rowCiro;
    cur.maliyet += rowCost;
    cur.count += 1;

    if (churnIndex >= 0) {
      const v = r[churnIndex];
      const numVal = columnNumbers[churnIndex][i] ?? null;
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
      ciro: Math.round(g.ciro * 100) / 100,
      maliyet: Math.round(g.maliyet * 100) / 100,
      churn: groupChurnRate !== null ? Math.round(groupChurnRate * 10) / 10 : null
    };
  });

  return {
    filename,
    rowCount: body.length,
    columnCount: headers.length,
    columns: headers,
    regionColumn,
    valueColumn: targetSelection.header,
    costColumn: costIndex >= 0 ? headers[costIndex] : null,
    churnColumn: churnIndex >= 0 ? headers[churnIndex] : null,
    returnColumn: returnIndex >= 0 ? headers[returnIndex] : null,
    // Karışık para birimi çevrilemiyorsa toplanmış hiçbir büyüklük anlamlı
    // değildir. Oranlar (kayıp/iade) tutar içermediği için etkilenmez.
    totalRevenue: summable ? Math.round(totalRevenue * 100) / 100 : null,
    totalCost: summable ? Math.round(totalCost * 100) / 100 : null,
    churnRate: churnRate !== null ? Math.round(churnRate * 10) / 10 : null,
    returnRate: returnRate !== null ? Math.round(returnRate * 10) / 10 : null,
    grossMargin: summable ? Math.round(grossMargin * 10) / 10 : null,
    currencies,
    reportingCurrency,
    // Karışık para birimi çevrilemiyorsa gruplanmış tutarlar da anlamsızdır:
    // aynı çubukta TL ve USD toplanamaz, "en yüksek değer" listesi de
    // 1000 USD'yi ₺1.000 diye gösterirdi.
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
    return { name: header, type, nullRate: rowCount === 0 ? 0 : Math.round(((rowCount - nonEmpty.length) / rowCount) * 1000) / 10, uniqueCount: new Set(nonEmpty).size, min: supNum && nums.length > 0 ? Math.min(...nums) : null, max: supNum && nums.length > 0 ? Math.max(...nums) : null, mean: supNum && nums.length > 0 ? Math.round((nums.reduce((s, v) => s + v, 0) / nums.length) * 100) / 100 : null, topValues };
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

function forecastTargetNote(header: string, coverage: number): string | null {
  const name = normalizeLabel(header);
  if (/(^|_)(kdv|vergi|tax|vat|stopaj|tevkifat|otv)(_|$)|kdv|vergi/.test(name)) {
    return 'Vergi kolonu: tahsil edilip devlete aktarılır, işletmenin geliri değildir.';
  }
  if (/birim|unit/.test(name) && /fiyat|price/.test(name)) {
    return 'Birim fiyat: toplam tutarı tahmin etmek genelde daha anlamlıdır.';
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

  return selection.numericColumns.map((candidate, index) => {
    const coverage = body.length === 0 ? 0 : candidate.parsedValues.length / body.length;
    return {
      column: candidate.header,
      score: candidate.score,
      recommended: index === 0,
      coverage: Math.round(coverage * 100) / 100,
      note: forecastTargetNote(candidate.header, coverage)
    };
  });
}

export function buildMlForecast(fileContent: string, filename = "dataset.csv"): MlForecastResult {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const targetSelection = selectTargetColumn(headers, body, filename);
  const dateSelection = pickDateColumn(headers, body);
  let series: Array<{ row: string; actual: number }> = [];
  // Tahmin serisi, hedef kolonun **kolon düzeyinde** çözülmüş sayılarından
  // kurulur. Satır satır çevrildiğinde "12.50" ondalık, "1.234" binlik ayracı
  // sanılıyor ve tahmin girdisi baştan bozuk oluyordu.
  const targetNumbers = targetSelection.index >= 0
    ? columnToNumbers(body.map((r) => r[targetSelection.index] ?? ''))
    : [];
  const targetMissingRows = body.length - targetNumbers.filter((value) => value !== null).length;

  if (dateSelection.index >= 0) {
    const dailyGroups = new Map<string, { date: Date; values: number[] }>();
    // Gun/ay sirasi kolonun tamamina bakilarak bir kez belirlenir; aksi halde
    // aa/gg/yyyy bicimli bir dosyada satirlarin bir kismi yanlis aya dusuyor.
    const dateOrder = inferDateOrder(body.map((r) => r[dateSelection.index] ?? ''));
    body.forEach((r, rowIndex) => {
      const actual = targetSelection.index >= 0 ? targetNumbers[rowIndex] : null;
      const parsedDate = parseDateWithOrder(r[dateSelection.index], dateOrder);
      if (actual !== null && parsedDate !== null) {
        const ds = formatDateOnly(parsedDate);
        const cur = dailyGroups.get(ds) ?? { date: parsedDate, values: [] };
        cur.values.push(actual); dailyGroups.set(ds, cur);
      }
    });
    const tl = targetSelection.header ? normalizeLabel(targetSelection.header) : "";
    const useAverage = /fiyat|price|skor|score|oran|rate|memnuniyet|derece/.test(tl);
    series = Array.from(dailyGroups.values())
      .map((g) => ({ row: formatDateOnly(g.date), actual: Math.round((useAverage ? g.values.reduce((s, v) => s + v, 0) / g.values.length : g.values.reduce((s, v) => s + v, 0)) * 100) / 100, parsedDate: g.date }))
      .sort((a, b) => a.parsedDate.getTime() - b.parsedDate.getTime())
      .map(({ row, actual }) => ({ row, actual }));
  } else {
    series = body.map((_, i) => ({ row: `Satır ${i + 1}`, actual: targetSelection.index >= 0 ? targetNumbers[i] ?? 0 : 0 })).filter((p) => p.actual !== 0);
  }

  const tl = targetSelection.header ? normalizeLabel(targetSelection.header) : "";
  const targetUsesAverage = /fiyat|price|skor|score|oran|rate|memnuniyet|derece/.test(tl);
  const dailyConfidence = linearConfidence(series.map((p) => p.actual));
  let aggregationPeriodDays = 1;
  let aggregationReason: string | null = null;

  if (dateSelection.index >= 0 && !targetUsesAverage && series.length >= 60 && dailyConfidence > 0 && dailyConfidence < 0.65) {
    const opts = [7, 14, 30].map((pd) => { const agg = aggregateByFixedPeriod(series, pd); return { periodDays: pd, series: agg, confidence: linearConfidence(agg.map((p) => p.actual)) }; }).filter((o) => o.series.length >= 8).sort((a, b) => b.confidence - a.confidence);
    const best = opts[0];
    if (best && best.confidence >= dailyConfidence + 0.08) { series = best.series; aggregationPeriodDays = best.periodDays; aggregationReason = `Daily noisy (${Math.round(dailyConfidence * 100)}%); selected ${aggregationPeriodDays}-day totals (${Math.round(best.confidence * 100)}%).`; }
  }

  const values = series.map((p) => p.actual);
  const n = values.length;
  const mean = n === 0 ? 0 : values.reduce((s, v) => s + v, 0) / n;
  const variance = n === 0 ? 0 : values.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  const anomalies: AnomalyPoint[] = series.map((p, i) => ({ index: i, name: p.row, value: p.actual, z: std === 0 ? 0 : Math.abs((p.actual - mean) / std) })).filter((p) => p.z >= 2.2);

  const xMean = n <= 1 ? 0 : (n - 1) / 2;
  const slopeDen = values.reduce((s, _, i) => s + (i - xMean) ** 2, 0);
  const slope = slopeDen === 0 ? 0 : values.reduce((s, v, i) => s + (i - xMean) * (v - mean), 0) / slopeDen;
  const intercept = mean - slope * xMean;
  const movingWindow = Math.min(14, Math.max(3, Math.floor(n / 5)));
  const smoothingAlpha = 0.35;
  const hasWeekly = dateSelection.index >= 0 && n >= 21;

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
  const errors = values.map((v, i) => v - fitted[i]);
  const mae = errors.length === 0 ? 0 : errors.reduce((s, e) => s + Math.abs(e), 0) / errors.length;
  const rmse = errors.length === 0 ? 0 : Math.sqrt(errors.reduce((s, e) => s + e ** 2, 0) / errors.length);
  const tss = values.reduce((s, v) => s + (v - mean) ** 2, 0);
  const rss = errors.reduce((s, e) => s + e ** 2, 0);
  const r2 = tss === 0 ? 0 : 1 - rss / tss;
  const hasUsable = values.length >= 3 && values.some((v) => v !== 0) && variance > 0;
  const suspicious = hasUsable && rmse === 0;
  const nrmse = mean === 0 ? 1 : Math.min(1, Math.abs(rmse / mean));
  const rawConfidence = !hasUsable || suspicious ? 0 : Math.max(0.35, Math.min(0.95, 1 - nrmse));
  const depthBoost = Math.min(0.06, Math.max(0, (n - 3) / 100));
  const stabilityBoost = Math.max(0, Math.min(0.07, Math.max(r2, 0) * 0.07));
  // This is an in-sample heuristic fit score, not holdout accuracy. Keep it
  // proportional to observed error and data depth; never apply a cosmetic floor.
  const displayConfidence = !hasUsable || suspicious
    ? 0
    : Math.max(0, Math.min(0.95, rawConfidence * 0.85 + depthBoost + stabilityBoost));

  const forecast = Array.from({ length: 3 }, (_, i) => {
    const raw = selectedModel.predict(i);
    const fallback = values.slice(-3).reduce((s, v) => s + v, 0) / Math.min(3, values.length || 1);
    const guarded = raw <= 0 && values.some((v) => v > 0) ? fallback : raw;
    return { row: aggregationPeriodDays > 1 ? `${aggregationPeriodDays}G+${i + 1}` : `T+${i + 1}`, predicted: Math.round(guarded * 100) / 100 };
  });

  const periodLabel = aggregationPeriodDays > 1 ? `${aggregationPeriodDays} günlük dönem` : 'gün';
  const requirements: string[] = [];
  const caveats: string[] = [
    'Gösterilen oran, geçmiş verideki dalgalanmaya ne kadar uyulduğunu anlatır; gelecekteki isabetin ölçüsü değildir.',
    'Tahmin yalnızca geçmiş eğilimi uzatır. Kampanya, zam, tatil veya tek seferlik olayları bilemez.'
  ];

  let hazirlik: ForecastReadiness['level'] = 'good';
  if (dateSelection.index < 0) {
    hazirlik = 'insufficient';
    requirements.push('Dosyada tarih kolonu yok. Tahmin, satır sırasına göre yapıldı; gerçek bir zaman tahmini için tarih içeren bir kolon ekleyin.');
  }
  if (!hasUsable || n < 8) {
    hazirlik = 'insufficient';
    requirements.push(`Şu an ${n} veri noktası var (${periodLabel} bazında). Anlamlı bir eğilim için en az 8, tercihen 24 nokta gerekir.`);
  } else if (n < 24) {
    if (hazirlik !== 'insufficient') hazirlik = 'limited';
    requirements.push(`${n} veri noktasıyla çalışıldı (${periodLabel} bazında). 24 nokta ve üzeri geçmiş, eğilimi çok daha güvenilir yapar.`);
  }
  if (hazirlik !== 'insufficient' && suspicious) {
    // Kusursuz uyum (hata payı tam sıfır) gerçek bir tahmin gücü değildir:
    // hedef alan neredeyse her zaman zamandan türetilmiştir (sıra numarası,
    // kümülatif toplam, sabit artışlı sayaç). Kullanıcıya "dalgalı veri" demek
    // yanlış olurdu — tam tersi doğru; sebebi söylemek gerekiyor.
    hazirlik = 'limited';
    requirements.push(`"${targetSelection.header ?? 'Hedef'}" alanı geçmiş veriye kusursuz uyuyor. Bu genellikle alanın tarihten türetildiğini gösterir (sıra numarası, kümülatif toplam gibi); gerçek bir tahmin gücü anlamına gelmez.`);
  } else if (hazirlik !== 'insufficient' && displayConfidence < 0.5) {
    hazirlik = 'limited';
    requirements.push('Geçmiş veri oldukça dalgalı; eğilim zayıf. Bu tahmini tek başına karar dayanağı yapmayın.');
  }
  if (targetMissingRows > 0) {
    requirements.push(`${targetMissingRows.toLocaleString('tr-TR')} satırda "${targetSelection.header ?? 'hedef'}" değeri okunamadığı için tahmine katılmadı.`);
  }
  if (dateSelection.invalidCount > 0) {
    requirements.push(`${dateSelection.invalidCount.toLocaleString('tr-TR')} satırdaki tarih çözülemedi ve zaman eksenine katılmadı.`);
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

  return { filename, model: aggregationPeriodDays > 1 ? `${aggregationPeriodDays}-day aggregated ${selectedModel.description}` : selectedModel.description, targetColumn: targetSelection.header, rowCount: body.length, featureCount: Math.max(headers.length - 1, 0), trainRows: series.length, testRows: 0, confidence: displayConfidence, accuracy: Math.round(displayConfidence * 100), metrics: { mae: Math.round(mae * 100) / 100, rmse: Math.round(rmse * 100) / 100, r2: Math.round(r2 * 1000) / 1000, rawConfidence: Math.round(rawConfidence * 1000) / 1000 }, debug: { targetColumn: targetSelection.header, dateColumn: dateSelection.header, targetMissingRows, invalidDateRows: dateSelection.invalidCount, rmseIsSuspicious: suspicious, aggregationPeriodDays, aggregationReason, selectedModel: selectedModel.name }, series: series.map((p, i) => ({ row: p.row, actual: p.actual, predicted: Math.round(fitted[i] * 100) / 100 })), forecast, anomalies, readiness };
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
    anomalies: { type: "anomaly", confidence: forecastBase.anomalies.length > 0 ? 0.82 : 0.55, model: "Z-score anomaly detection", data: forecastBase.anomalies.map((a) => ({ label: a.name, value: a.value, score: Math.round((a.z ?? 0) * 100) / 100 })) },
    segments: { type: "segment", confidence: segMap.size >= 2 ? 0.78 : 0, model: "Value-band segmentation", data: Array.from(segMap.entries()).map(([label, v]) => ({ label, count: v.count, averageValue: v.count === 0 ? 0 : Math.round((v.total / v.count) * 100) / 100 })) }
  };
}

export function buildAutomaticInsights(profile: DataProfile, insights: MlInsightsResult, summary: DatasetSummary): AutoInsights {
  const items: AutoInsights['items'] = [];
  const topGroup = [...summary.chartData].sort((a, b) => b.ciro - a.ciro)[0];
  const riskyColumns = profile.columns.filter((c) => c.nullRate >= 20).slice(0, 3);
  if (topGroup) items.push({ title: "En yüksek değer öne çıktı", description: `${topGroup.name} grubu ${Math.round(topGroup.ciro).toLocaleString("tr-TR")} değer ile ilk sırada.`, severity: "success", score: 0.95 });
  if (insights.anomalies.data.length > 0) { const a = insights.anomalies.data[0] as any; items.push({ title: "Aykırı değer yakalandı", description: `${a.label} normal dağılımdan ayrışıyor.`, severity: "warning", score: 0.94 }); }
  if (insights.segments.data.length >= 2) { const s = [...insights.segments.data].sort((a: any, b: any) => b.averageValue - a.averageValue)[0] as any; items.push({ title: "Segment farkı oluştu", description: `${s.label} segmenti ortalama değer açısından ayrışıyor.`, severity: "info", score: insights.segments.confidence }); }
  // Karışık para birimi yüzünden marj hesaplanamamışsa içgörü üretilmez.
  const margin = summary.grossMargin;
  if (margin !== null && margin !== 0 && summary.costColumn !== null) items.push({ title: "Kârlılık oranı hesaplandı", description: `Brüt kâr oranı yaklaşık %${margin.toFixed(1)}.`, severity: margin < 20 ? "warning" : "success", score: margin < 20 ? 0.81 : 0.78 });
  if (riskyColumns.length > 0) items.push({ title: "Veri kalitesi kontrolü önerilir", description: `${riskyColumns.map((c) => c.name).join(", ")} kolonlarında boş değer oranı yüksek.`, severity: "warning", score: 0.86 });
  if (items.length === 0) items.push({ title: "Daha fazla veri gerekli", description: "Veri arttıkça tahmin, anomali ve segment içgörüleri daha anlamlı hale gelecek.", severity: "info", score: 0.5 });
  return { generatedAt: new Date().toISOString(), datasetType: profile.datasetType, rowCount: profile.rowCount, summary: `${profile.rowCount} satır ve ${profile.columnCount} kolon üzerinden ${Math.min(items.length, 5)} otomatik içgörü üretildi.`, items: items.sort((a, b) => b.score - a.score).slice(0, 5) };
}

export function detectDashboardTemplate(profile: DataProfile): DashboardTemplate {
  const headers = profile.columns.map((column) => normalizeLabel(column.name)).join(' ');
  const candidates: Array<{ key: DashboardTemplate['key']; label: string; pattern: RegExp; reason: string }> = [
    { key: 'retail', label: 'Perakende ve E-ticaret', pattern: /urun|product|siparis|order|stok|inventory|iade|return|sepet|cart/, reason: 'Ürün, sipariş, stok veya iade alanları algılandı.' },
    { key: 'finance', label: 'Finans ve Nakit Akışı', pattern: /nakit|cash|fatura|invoice|tahsilat|bakiye|balance|butce|budget|maliyet|cost/, reason: 'Finans, tahsilat, bütçe veya maliyet alanları algılandı.' },
    { key: 'hr', label: 'İnsan Kaynakları', pattern: /personel|employee|calisan|departman|department|turnover|attrition|ise alim|hiring/, reason: 'Personel, departman veya çalışan kaybı alanları algılandı.' },
    { key: 'operations', label: 'Operasyon ve Üretim', pattern: /ekipman|equipment|makine|machine|ariza|failure|tedarik|supplier|uretim|production/, reason: 'Ekipman, üretim veya tedarik alanları algılandı.' },
  ];
  const match = candidates.find((candidate) => candidate.pattern.test(headers));
  return match || { key: 'general', label: 'Genel Kurumsal Analitik', reason: 'Genel tablo yapısı kullanıldı.' };
}

export function recommendWidgets(profile: DataProfile, insights: MlInsightsResult, summary: DatasetSummary): DashboardWidget[] {
  const template = detectDashboardTemplate(profile);
  const labels = {
    retail: { total: 'Toplam Satış Değeri', risk: 'İade / Kayıp Oranı', distribution: 'Ürün ve Kanal Dağılımı', top: 'En Yüksek Satışlar' },
    finance: { total: 'Toplam Finansal Hacim', risk: 'Tahsilat / Risk Oranı', distribution: 'Finansal Dağılım', top: 'En Yüksek Tutarlar' },
    hr: { total: 'Toplam Ölçülen Değer', risk: 'Personel Kayıp Oranı', distribution: 'Departman Dağılımı', top: 'Öne Çıkan Gruplar' },
    operations: { total: 'Toplam Operasyon Değeri', risk: 'Arıza / Risk Oranı', distribution: 'Operasyon Dağılımı', top: 'En Yüksek Operasyonlar' },
    general: { total: 'Toplam Değer', risk: 'Risk / Kayıp Oranı', distribution: 'Kategori Bazlı Değer Dağılımı', top: 'En Yüksek Değerler' }
  }[template.key];
  const widgets: DashboardWidget[] = [
    { id: "kpi-revenue", type: "kpi", title: labels.total, score: (summary.totalRevenue ?? 0) > 0 ? 0.96 : 0.55, data: { value: summary.totalRevenue, helper: `${summary.rowCount} satır, ${summary.columnCount} kolon`, format: "currency" } },
    { id: "kpi-risk", type: "kpi", title: labels.risk, score: (summary.churnRate !== null && summary.churnRate > 0) || (summary.returnRate !== null && summary.returnRate > 0) ? 0.9 : ((summary.churnRate !== null || summary.returnRate !== null) ? 0.5 : 0), data: { value: summary.churnRate ?? summary.returnRate ?? null, helper: (summary.churnRate !== null || summary.returnRate !== null) ? "Yüklenen veriden otomatik hesaplandı" : "Hesaplanamadı", format: "percent" } },
    { id: "trend", type: "trend", title: `${summary.regionColumn || "Kategori"} · ${labels.distribution}`, score: summary.chartData.length > 1 ? 0.88 : 0.35, data: summary.chartData },
    { id: "top-n", type: "topN", title: labels.top, score: summary.chartData.length > 0 ? 0.76 : 0, data: [...summary.chartData].sort((a, b) => b.ciro - a.ciro).slice(0, 5) },
    { id: "profile", type: "profile", title: "Veri Profili", score: profile.columns.length > 0 ? 0.72 : 0, data: profile }
  ];
  return widgets.filter((w) => w.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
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

export function extractNlpComplaints(fileContent: string): NlpAnalysisResult {
  const rows = parseCsvShared(fileContent);
  if (rows.length <= 1) {
    return { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
  }

  const headers = rows[0] ?? [];
  const body = rows.slice(1);

  const commentHeaderPattern = /(^| )(yorum|comment|feedback|sikayet|review|destek|metin|mesaj|aciklama|gorus)( |$)/;

  let targetColIndex = -1;
  let targetColHeader: string | null = null;
  let isExplicitCommentHeader = false;

  for (let i = 0; i < headers.length; i++) {
    if (commentHeaderPattern.test(normalizeLabel(headers[i]))) {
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

  const comments = body
    .map((r) => (r[targetColIndex] ?? '').trim())
    .filter((c) => c.length > 0);

  if (comments.length === 0) {
    return { hasComments: false, totalComments: 0, topComplaint: null, clusters: [], columnHeader: null };
  }

  const topicDefinitions: Array<{ topic: string; keywords: string[] }> = [
    { topic: 'Kargo ve Teslimat Gecikmesi', keywords: ['kargo', 'gecikme', 'teslimat', 'kurye', 'varis', 'posta', 'gec geldi', 'ulasmadi', 'teslim'] },
    { topic: 'Beden / Ebat Uyuşmazlığı', keywords: ['beden', 'ebat', 'olcu', 'kucuk', 'buyuk', 'dar', 'bol', 'kesim', 'numara', 'boyut'] },
    { topic: 'Ambalaj / Paket Kutusunda Hasar', keywords: ['ambalaj', 'paket', 'kutu', 'hasar', 'yirtik', 'ezik', 'kirik', 'patlak', 'deforme'] },
    { topic: 'Ürün Kalitesi ve Kusur', keywords: ['kalite', 'kumas', 'ip', 'renk', 'soluk', 'kusur', 'bozuk', 'cabuk', 'kotu', 'kalitesiz'] },
    { topic: 'Fiyat / İade ve Fatura İşlemleri', keywords: ['fiyat', 'iade', 'ucret', 'pahali', 'fatura', 'odeme', 'para', 'tutar'] },
    { topic: 'Müşteri Hizmetleri ve Destek', keywords: ['musteri', 'destek', 'iletisim', 'cevap', 'telefon', 'temsilci', 'ilgisiz'] }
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
  const clusters: NlpClusterItem[] = Object.entries(counts)
    .map(([topic, count]) => ({
      topic,
      count,
      percentage: Number(((count / totalComments) * 100).toFixed(1))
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

  if (targetIndex === -1) {
    const targetSelection = selectTargetColumn(headers, body, filename);
    targetIndex = targetSelection.index;
    targetHeader = targetSelection.header;
    if (customTargetColumn) {
      warnings.push(`HEDEF_KOLON_BULUNAMADI: "${customTargetColumn}" kolonu veride yok; "${targetHeader ?? 'bilinmiyor'}" kolonu kullanıldı.`);
    }
  }

  if (targetIndex === -1) {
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

  const dateSelection = pickDateColumn(headers, body);
  let series: SeriesPoint[] = [];

  // Hedef kolonun sayilari **kolon basina tek bir ayrac karariyla** cozulur.
  // Deger bazinda karar vermek gercek veride felaketti: gunluk ciro serisinde
  // uc ondalikli degerler binlik ayraci sanilip 1000 kat sisiyor, MAE 3.700
  // yerine 1.208.137 cikiyordu. Kanit kolonun icinde (dort ondalikli komsu
  // degerlerde) zaten vardi.
  const targetValues = columnToNumbers(body.map((row) => row[targetIndex] ?? ''));

  if (dateSelection.index >= 0) {
    // Aynı güne düşen kayıtlar birleştirilir. Tutar/adet gibi ölçüler toplanır;
    // fiyat, oran, skor gibi ölçüler ortalanır — bir günde iki fiyatın toplamı
    // anlamsız olurdu.
    const dailyGroups = new Map<string, { date: Date; values: number[] }>();
    const dateOrder = inferDateOrder(body.map((row) => row[dateSelection.index] ?? ''));
    body.forEach((row, rowIndex) => {
      const actual = targetValues[rowIndex] ?? null;
      const parsedDate = parseDateWithOrder(row[dateSelection.index], dateOrder);
      if (actual !== null && parsedDate !== null) {
        const key = formatDateOnly(parsedDate);
        const current = dailyGroups.get(key) ?? { date: parsedDate, values: [] };
        current.values.push(actual);
        dailyGroups.set(key, current);
      }
    });
    const label = targetHeader ? normalizeLabel(targetHeader) : "";
    const useAverage = /fiyat|price|skor|score|oran|rate|memnuniyet|derece/.test(label);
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

  const forecast = buildValidatedForecast(series, periods);
  const anomalies = detectAnomalies(series);
  const segments = buildSegments(series.map((point) => point.actual));

  return {
    engine: 'builtin' as const,
    dataset_type: dateSelection.index >= 0 ? "time_series" : "transactional",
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
