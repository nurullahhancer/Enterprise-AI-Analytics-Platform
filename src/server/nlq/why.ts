import crypto from 'node:crypto';
import { columnToDates, columnToNumbers, formatDateOnly, parseCsvShared } from '../ml/parser';
import { detectAnomalies } from '../ml/forecastEngine';
import type { SemanticColumnMapping } from '../intelligence/types';

export interface WhyDriver {
  dimension: string;
  value: string;
  previousValue: number;
  currentValue: number;
  change: number;
  contributionPct: number | null;
}

export interface WhyAnalysisResult {
  analysisKind: 'associational_decomposition';
  metric: 'REVENUE';
  previousPeriod: string;
  currentPeriod: string;
  previousValue: number;
  currentValue: number;
  change: number;
  changePct: number | null;
  drivers: WhyDriver[];
  priceVolume: {
    available: boolean;
    previousUnits: number | null;
    currentUnits: number | null;
    previousAverageUnitRevenue: number | null;
    currentAverageUnitRevenue: number | null;
    volumeEffect: number | null;
    priceMixEffect: number | null;
  };
  additionalSignals: {
    inventory: null | {
      column: string;
      previousAverage: number;
      currentAverage: number;
      changePct: number | null;
      semantics: 'concurrent_association_not_causal';
    };
    anomalies: Array<{ date: string; revenue: number; score: number }>;
  };
  confidence: number;
  confidenceGrade: 'HIGH' | 'MEDIUM' | 'LOW';
  evidence: string[];
  limitations: string[];
  summary: string;
}

export class WhyAnalysisError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'WhyAnalysisError';
  }
}

export function isWhyAnalysisQuestion(question: string): boolean {
  return /\b(neden|niçin|niye|why|sebep|düşüşün nedeni|artışın nedeni)\b/iu.test(question)
    && /\b(satış|satis|ciro|gelir|revenue|sales)\b/iu.test(question);
}

function acceptedColumn(mapping: SemanticColumnMapping, semanticType: string): { column: string; score: number } | null {
  const matches = mapping.fields
    .filter((field) => (field.semanticType ?? field.field) === semanticType)
    .filter((field) => field.column && field.status === 'mapped' && (field.decisionStatus === undefined || field.decisionStatus === 'ACCEPTED'))
    .sort((left, right) => right.score - left.score);
  return matches[0]?.column ? { column: matches[0].column, score: matches[0].score } : null;
}

function monthKey(date: Date): string {
  // Ortak tarih çözümleyici takvim tarihlerini yerel gece olarak kurar. UTC'ye
  // çevirmek UTC+ bölgelerde ayın ilk gününü önceki aya kaydırır.
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function rounded(value: number): number {
  return Math.round(value * 100) / 100;
}

function safeDimensionValue(semanticType: string, value: string): string {
  return semanticType === 'CUSTOMER_ID'
    ? `Müşteri grubu ${crypto.createHash('sha256').update(value).digest('hex').slice(0, 10)}`
    : value;
}

export function performRevenueWhyAnalysis(fileContent: string, mapping: SemanticColumnMapping): WhyAnalysisResult {
  const dateField = acceptedColumn(mapping, 'ORDER_DATE');
  const revenueField = acceptedColumn(mapping, 'NET_REVENUE');
  if (!dateField || !revenueField) {
    throw new WhyAnalysisError('WHY_ANALYSIS_INELIGIBLE', 'Satış nedeni analizi için kabul edilmiş sipariş tarihi ve net gelir eşleşmeleri gerekir.');
  }

  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const dateIndex = headers.indexOf(dateField.column);
  const revenueIndex = headers.indexOf(revenueField.column);
  if (dateIndex < 0 || revenueIndex < 0) throw new WhyAnalysisError('WHY_ANALYSIS_SCHEMA_CHANGED', 'Eşlenmiş kolonlar güncel veri şemasında bulunamadı.');

  const dates = columnToDates(body.map((row) => row[dateIndex] ?? ''));
  const revenues = columnToNumbers(body.map((row) => row[revenueIndex] ?? ''));
  const valid = body.flatMap((row, index) => {
    const date = dates[index];
    const revenue = revenues[index];
    return date && revenue !== null ? [{ row, sourceIndex: index, date, revenue }] : [];
  });
  const periods = [...new Set(valid.map((entry) => monthKey(entry.date)))].sort();
  if (periods.length < 2) throw new WhyAnalysisError('WHY_ANALYSIS_INSUFFICIENT_HISTORY', 'Neden analizi için en az iki farklı takvim ayı gerekir.');
  const [previousPeriod, currentPeriod] = periods.slice(-2);
  const previousRows = valid.filter((entry) => monthKey(entry.date) === previousPeriod);
  const currentRows = valid.filter((entry) => monthKey(entry.date) === currentPeriod);
  const previousValue = previousRows.reduce((sum, entry) => sum + entry.revenue, 0);
  const currentValue = currentRows.reduce((sum, entry) => sum + entry.revenue, 0);
  const change = currentValue - previousValue;
  const changePct = previousValue === 0 ? null : (change / Math.abs(previousValue)) * 100;

  const dimensionFields = ['PRODUCT_CATEGORY', 'PRODUCT_NAME', 'CUSTOMER_ID']
    .flatMap((semanticType) => {
      const field = acceptedColumn(mapping, semanticType);
      if (!field) return [];
      const index = headers.indexOf(field.column);
      return index >= 0 ? [{ semanticType, column: field.column, index }] : [];
    });
  const drivers: WhyDriver[] = [];
  for (const dimension of dimensionFields) {
    const previous = new Map<string, number>();
    const current = new Map<string, number>();
    for (const entry of previousRows) {
      const value = (entry.row[dimension.index] ?? '').trim() || 'Belirtilmemiş';
      previous.set(value, (previous.get(value) ?? 0) + entry.revenue);
    }
    for (const entry of currentRows) {
      const value = (entry.row[dimension.index] ?? '').trim() || 'Belirtilmemiş';
      current.set(value, (current.get(value) ?? 0) + entry.revenue);
    }
    for (const value of new Set([...previous.keys(), ...current.keys()])) {
      const before = previous.get(value) ?? 0;
      const after = current.get(value) ?? 0;
      const delta = after - before;
      drivers.push({
        dimension: dimension.column,
        value: safeDimensionValue(dimension.semanticType, value),
        previousValue: rounded(before),
        currentValue: rounded(after),
        change: rounded(delta),
        contributionPct: change === 0 ? null : rounded((delta / change) * 100)
      });
    }
  }
  drivers.sort((left, right) => Math.abs(right.change) - Math.abs(left.change));

  const quantityField = acceptedColumn(mapping, 'QUANTITY');
  const quantityIndex = quantityField ? headers.indexOf(quantityField.column) : -1;
  let priceVolume: WhyAnalysisResult['priceVolume'] = {
    available: false,
    previousUnits: null,
    currentUnits: null,
    previousAverageUnitRevenue: null,
    currentAverageUnitRevenue: null,
    volumeEffect: null,
    priceMixEffect: null
  };
  if (quantityIndex >= 0) {
    const quantities = columnToNumbers(body.map((row) => row[quantityIndex] ?? ''));
    const unitsFor = (entries: typeof valid) => entries.reduce((sum, entry) => {
      return sum + (quantities[entry.sourceIndex] ?? 0);
    }, 0);
    const previousUnits = unitsFor(previousRows);
    const currentUnits = unitsFor(currentRows);
    if (previousUnits > 0 && currentUnits > 0) {
      const previousAverageUnitRevenue = previousValue / previousUnits;
      const currentAverageUnitRevenue = currentValue / currentUnits;
      const volumeEffect = (currentUnits - previousUnits) * previousAverageUnitRevenue;
      const priceMixEffect = currentUnits * (currentAverageUnitRevenue - previousAverageUnitRevenue);
      priceVolume = {
        available: true,
        previousUnits: rounded(previousUnits), currentUnits: rounded(currentUnits),
        previousAverageUnitRevenue: rounded(previousAverageUnitRevenue), currentAverageUnitRevenue: rounded(currentAverageUnitRevenue),
        volumeEffect: rounded(volumeEffect), priceMixEffect: rounded(priceMixEffect)
      };
    }
  }


  const inventoryField = ['AVAILABLE_STOCK', 'STOCK_QUANTITY']
    .map((semanticType) => acceptedColumn(mapping, semanticType))
    .find(Boolean) ?? null;
  let inventory: WhyAnalysisResult['additionalSignals']['inventory'] = null;
  if (inventoryField) {
    const inventoryIndex = headers.indexOf(inventoryField.column);
    if (inventoryIndex >= 0) {
      const values = columnToNumbers(body.map((row) => row[inventoryIndex] ?? ''));
      const averageFor = (entries: typeof valid) => {
        const present = entries.flatMap((entry) => values[entry.sourceIndex] === null ? [] : [values[entry.sourceIndex]!]);
        return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
      };
      const previousAverage = averageFor(previousRows);
      const currentAverage = averageFor(currentRows);
      if (previousAverage !== null && currentAverage !== null) {
        inventory = {
          column: inventoryField.column,
          previousAverage: rounded(previousAverage),
          currentAverage: rounded(currentAverage),
          changePct: previousAverage === 0 ? null : rounded((currentAverage - previousAverage) / Math.abs(previousAverage) * 100),
          semantics: 'concurrent_association_not_causal'
        };
      }
    }
  }

  const dailyRevenue = new Map<string, number>();
  for (const entry of [...previousRows, ...currentRows]) {
    const day = formatDateOnly(entry.date);
    dailyRevenue.set(day, (dailyRevenue.get(day) ?? 0) + entry.revenue);
  }
  const anomalySignals = detectAnomalies([...dailyRevenue.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([row, actual]) => ({ row, actual })))
    .points.map((point) => ({ date: point.label, revenue: point.value, score: point.score }));

  const sampleSize = previousRows.length + currentRows.length;
  const mappingConfidence = Math.min(dateField.score, revenueField.score, quantityField?.score ?? 1);
  const sampleSupport = Math.min(1, sampleSize / 200);
  const confidence = rounded(Math.min(0.95, mappingConfidence * 0.65 + sampleSupport * 0.35));
  const confidenceGrade = confidence >= 0.8 ? 'HIGH' : confidence >= 0.6 ? 'MEDIUM' : 'LOW';
  const direction = change < 0 ? 'düştü' : change > 0 ? 'arttı' : 'değişmedi';
  const leading = drivers.find((driver) => change === 0 || Math.sign(driver.change) === Math.sign(change));

  return {
    analysisKind: 'associational_decomposition', metric: 'REVENUE', previousPeriod, currentPeriod,
    previousValue: rounded(previousValue), currentValue: rounded(currentValue), change: rounded(change),
    changePct: changePct === null ? null : rounded(changePct), drivers: drivers.slice(0, 12), priceVolume,
    additionalSignals: { inventory, anomalies: anomalySignals },
    confidence, confidenceGrade,
    evidence: [
      `${sampleSize} geçerli kayıt, ${previousPeriod} ve ${currentPeriod} dönemlerinde deterministik olarak toplandı.`,
      `REVENUE -> ${revenueField.column}; ORDER_DATE -> ${dateField.column}.`,
      `${dimensionFields.length} uygun kırılımda önceki ve güncel dönem farkları hesaplandı.`,
      `${anomalySignals.length} günlük sıra dışı gelir adayı kontrol edildi; stok sinyali ${inventory ? 'mevcut' : 'mevcut değil'}.`
    ],
    limitations: [
      'Katkı ayrıştırması gözlemsel bir ilişkidir; nedensellik kanıtı değildir.',
      'Yalnız son iki mevcut takvim ayını ve yüklenen kolonları kapsar; kampanya, stok veya dış pazar etkileri veride yoksa değerlendirilemez.',
      'Stok ve anomali sinyalleri aynı dönemdeki birlikteliği gösterir; satış değişiminin nedeni olduklarını kanıtlamaz.'
    ],
    summary: leading
      ? `${currentPeriod} geliri ${previousPeriod} dönemine göre ${changePct === null ? '' : `%${Math.abs(changePct).toFixed(1)} `}${direction}. En büyük ilişkili katkı sinyali '${leading.dimension} = ${leading.value}' kırılımındaki ${rounded(leading.change)} değişimidir; bu bir nedensellik iddiası değildir.`
      : `${currentPeriod} geliri ${previousPeriod} dönemine göre ${direction}; güvenilir bir kırılım sürücüsü çıkarılamadı.`
  };
}
