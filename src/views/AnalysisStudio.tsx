import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BarChart3,
  CheckCircle2,
  Download,
  FileSearch,
  LoaderCircle,
  Lightbulb,
  Minus,
  Play,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  Users,
} from 'lucide-react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';
import AnomalyRowExclusion from '../components/AnomalyRowExclusion';
import DataAuditPanel from '../components/DataAuditPanel';
import { cn } from '../lib/utils';
import { formatMoney } from '../lib/money';
import MarkdownContent from '../components/MarkdownContent';
import ForecastReconciliation from '../components/ForecastReconciliation';
import type { ForecastTarget } from '../types';

export interface AnalysisProfile {
  rowCount: number;
  columnCount: number;
  datasetType: string;
  columns: Array<{
    name: string;
    type: string;
    nullRate: number;
    uniqueCount: number;
    mean: number | null;
  }>;
}

interface AnalysisStudioProps {
  profile: AnalysisProfile | null;
  datasetFilename?: string;
  datasetCount?: number;
  /**
   * Sunucunun ürettiği tahmin hedefi listesi (puana göre sıralı, ilki önerilen).
   * Liste istemcide `type === 'numeric' || 'currency'` filtresiyle kuruluyordu;
   * o filtre tarih ve isim kolonlarını da geçiriyor, sunucunun reddettiği
   * seçenekleri kullanıcıya sunuyordu.
   */
  forecastTargets?: ForecastTarget[];
  isDark: boolean;
  /**
   * Kaynakta bilinen para birimi (ISO kod) — bilinmiyorsa `null`/`undefined`.
   * Ölçüldü: bu ekranın kendi `formatBusinessValue`'u, hedefin adı "tutar"
   * benzeri bir kelime (ör. türetilmiş "Adet × Birim Fiyat" hedefindeki
   * "fiyat") içerince otomatik olarak ₺'ye sabitleniyordu — kaynakta hiçbir
   * para birimi kolonu olmasa bile. `src/lib/money.ts` ile aynı sözleşme.
   */
  reportingCurrency?: string | null;
}

type JsonRecord = Record<string, unknown>;
type JobState = 'queued' | 'running' | 'completed' | 'failed';

interface ForecastPoint {
  row: string;
  predicted: number;
  lower?: number;
  upper?: number;
}

interface CandidateModelMetric {
  model: string;
  label?: string;
  mae?: number;
  rmse?: number;
  smape?: number;
  rank?: number;
  selected: boolean;
}

interface ClassificationUseCase {
  useCase: string;
  label: string;
  targetColumn: string;
  model: string;
  confidence: number;
  trainRows?: number;
  testRows?: number;
  accuracy?: number;
  precision?: number;
  recall?: number;
  f1?: number;
  risks: JsonRecord[];
  drivers: JsonRecord[];
}

interface AnalysisResult {
  analysisRunId?: string;
  datasetFilename?: string;
  datasetCount?: number;
  sourceFilenames: string[];
  datasetType?: string;
  targetColumn?: string;
  modelName?: string;
  selectedModel?: string;
  selectionMetric?: string;
  confidence?: number;
  trainRows?: number;
  testRows?: number;
  metrics: {
    mae?: number;
    rmse?: number;
    r2?: number;
    smape?: number;
  };
  /**
   * Modelin kendi kalite notu: sonucu ne kadar ciddiye almak gerektiğini söyler.
   * `very_low`, `low`'dan DAHA KÖTÜ bir kategoridir (yalnızca gerçek ML
   * servisinin ürettiği bir değer — yerleşik yedek motor hiç üretmez). Bu alan
   * eskiden yalnızca üç değer kabul ediyordu; gerçek servis ulaşılamaz
   * olduğunda bu hiç fark edilmiyordu (bkz. aşağıdaki kullanım noktalarındaki not).
   */
  qualityGrade?: 'high' | 'medium' | 'low' | 'very_low';
  /** Motorun ürettiği karar desteği cümlesi; düşük kalitede uyarı içerir. */
  decisionSupport?: string;
  forecast: ForecastPoint[];
  anomalies: JsonRecord[];
  anomalyExplanations: JsonRecord[];
  anomalyModel?: string;
  segments: JsonRecord[];
  segmentModel?: string;
  warnings: string[];
  /** Sonucu hangi motor uretti: ana servis mi, yerlesik yedek mi. */
  engine?: string;
  candidateModels: CandidateModelMetric[];
  classifications: ClassificationUseCase[];
}

interface InterpretationResult {
  text: string;
  provider?: string;
  model?: string;
  cached: boolean;
}

const POLL_INTERVAL_MS = 1_500;
const POLL_TIMEOUT_MS = 2 * 60_000;

const isRecord = (value: unknown): value is JsonRecord => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const textValue = (...values: unknown[]): string | undefined => {
  const value = values.find((candidate) => typeof candidate === 'string' && candidate.trim().length > 0);
  return typeof value === 'string' ? value.trim() : undefined;
};

const numberValue = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const parsed = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const listOfRecords = (value: unknown): JsonRecord[] => (
  Array.isArray(value) ? value.filter(isRecord) : []
);

const listOfStrings = (value: unknown): string[] => (
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
);

const responseError = (payload: unknown, fallback: string): string => {
  if (!isRecord(payload)) return fallback;
  if (typeof payload.error === 'string' && payload.error.trim()) return payload.error;
  if (isRecord(payload.error)) {
    return textValue(payload.error.message, payload.error.code) || fallback;
  }
  return textValue(payload.message) || fallback;
};

const normalizeForecastPoint = (value: JsonRecord, index: number): ForecastPoint | null => {
  const predicted = numberValue(value.predicted, value.value, value.yhat);
  if (predicted === undefined) return null;
  return {
    row: textValue(value.date, value.row, value.period, value.label) || `T+${index + 1}`,
    predicted,
    lower: numberValue(value.lower, value.lowerBound, value.lower_bound),
    upper: numberValue(value.upper, value.upperBound, value.upper_bound),
  };
};

const normalizeAnalysisResult = (payload: unknown): AnalysisResult => {
  if (!isRecord(payload)) throw new Error('ML servisi geçersiz bir analiz sonucu döndürdü.');

  const source = isRecord(payload.result) ? payload.result : payload;
  const dataset = isRecord(source.dataset) ? source.dataset : {};
  const forecastEnvelope = isRecord(source.forecast) ? source.forecast : {};
  const forecastMetrics = isRecord(forecastEnvelope.metrics) ? forecastEnvelope.metrics : {};
  const topMetrics = isRecord(source.metrics) ? source.metrics : {};
  const validation = isRecord(source.validation) ? source.validation : {};
  const validationMetrics = isRecord(validation.metrics) ? validation.metrics : {};
  const anomaliesEnvelope = isRecord(source.anomalies) ? source.anomalies : {};
  const segmentsEnvelope = isRecord(source.segments) ? source.segments : {};
  const classifications = (Array.isArray(source.classifications) ? source.classifications : [])
    .filter(isRecord)
    .flatMap((envelope): ClassificationUseCase[] => {
      const metrics = isRecord(envelope.metrics) ? envelope.metrics : {};
      const useCase = textValue(metrics.use_case, metrics.useCase);
      const target = textValue(metrics.target_column, metrics.targetColumn);
      if (!useCase || !target) return [];
      return [{
        useCase,
        label: textValue(metrics.label) || useCase,
        targetColumn: target,
        model: textValue(envelope.model) || 'Sınıflandırma modeli',
        confidence: numberValue(envelope.confidence, metrics.roc_auc) || 0,
        trainRows: numberValue(metrics.train_rows, metrics.trainRows),
        testRows: numberValue(metrics.test_rows, metrics.testRows),
        accuracy: numberValue(metrics.accuracy),
        precision: numberValue(metrics.precision),
        recall: numberValue(metrics.recall),
        f1: numberValue(metrics.f1),
        risks: listOfRecords(envelope.data),
        drivers: listOfRecords(metrics.drivers),
      }];
    });

  const forecastRows = Array.isArray(forecastEnvelope.data)
    ? forecastEnvelope.data
    : Array.isArray(source.forecastData)
      ? source.forecastData
      : [];
  const forecast = forecastRows
    .filter(isRecord)
    .map(normalizeForecastPoint)
    .filter((point): point is ForecastPoint => point !== null);

  const warnings = [
    ...listOfStrings(source.warnings),
    ...listOfStrings(forecastEnvelope.warnings),
  ].filter((warning, index, all) => all.indexOf(warning) === index);
  const candidateModels = listOfRecords(forecastMetrics.candidate_metrics ?? forecastMetrics.candidateMetrics)
    .map((candidate): CandidateModelMetric | null => {
      const model = textValue(candidate.model);
      if (!model) return null;
      return {
        model,
        label: textValue(candidate.label),
        mae: numberValue(candidate.mae),
        rmse: numberValue(candidate.rmse),
        smape: numberValue(candidate.smape),
        rank: numberValue(candidate.rank),
        selected: candidate.selected === true,
      };
    })
    .filter((candidate): candidate is CandidateModelMetric => candidate !== null)
    .sort((left, right) => (left.rank ?? 999) - (right.rank ?? 999));

  return {
    analysisRunId: textValue(source.analysisRunId, source.analysis_run_id),
    datasetFilename: textValue(source.datasetFilename, source.dataset_filename, dataset.filename, dataset.name),
    datasetCount: numberValue(source.datasetCount, source.dataset_count, dataset.count),
    sourceFilenames: listOfStrings(source.sourceFilenames ?? source.source_filenames),
    datasetType: textValue(source.datasetType, source.dataset_type, dataset.type),
    targetColumn: textValue(source.targetColumn, source.target_column, forecastEnvelope.targetColumn, forecastEnvelope.target_column),
    modelName: textValue(source.modelName, source.model_name, forecastEnvelope.model),
    selectedModel: textValue(forecastMetrics.selected_model, forecastMetrics.selectedModel),
    selectionMetric: textValue(forecastMetrics.selection_metric, forecastMetrics.selectionMetric),
    confidence: numberValue(source.confidence, source.validationScore, source.validation_score, forecastEnvelope.confidence, validation.confidence),
    trainRows: numberValue(
      source.trainRows,
      source.train_rows,
      forecastEnvelope.trainRows,
      forecastEnvelope.train_rows,
      forecastMetrics.trainRows,
      forecastMetrics.train_rows,
      validation.trainRows,
      validation.train_rows,
    ),
    testRows: numberValue(
      source.testRows,
      source.test_rows,
      forecastEnvelope.testRows,
      forecastEnvelope.test_rows,
      forecastMetrics.testRows,
      forecastMetrics.test_rows,
      validation.testRows,
      validation.test_rows,
    ),
    metrics: {
      mae: numberValue(forecastMetrics.mae, validationMetrics.mae, topMetrics.mae),
      rmse: numberValue(forecastMetrics.rmse, validationMetrics.rmse, topMetrics.rmse),
      r2: numberValue(forecastMetrics.r2, validationMetrics.r2, topMetrics.r2),
      smape: numberValue(forecastMetrics.smape, validationMetrics.smape, topMetrics.smape),
    },
    qualityGrade: (textValue(forecastMetrics.quality_grade, forecastMetrics.qualityGrade) as AnalysisResult['qualityGrade']) || undefined,
    decisionSupport: textValue(forecastMetrics.decision_support, forecastMetrics.decisionSupport),
    forecast,
    engine: textValue(source.engine),
    anomalies: listOfRecords(anomaliesEnvelope.data ?? source.anomalyData ?? source.anomaly_data),
    anomalyExplanations: listOfRecords(anomaliesEnvelope.time_series_explanations ?? anomaliesEnvelope.timeSeriesExplanations),
    anomalyModel: textValue(anomaliesEnvelope.model),
    segments: listOfRecords(segmentsEnvelope.data ?? source.segmentData ?? source.segment_data),
    segmentModel: textValue(segmentsEnvelope.model),
    warnings,
    candidateModels,
    classifications,
  };
};

const formatNumber = (value: number | undefined, maximumFractionDigits = 2): string => (
  value === undefined
    ? '—'
    : new Intl.NumberFormat('tr-TR', { maximumFractionDigits }).format(value)
);

const formatPercent = (value: number | undefined): string => {
  if (value === undefined) return '—';
  const percent = Math.abs(value) <= 1 ? value * 100 : value;
  return `%${new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 1 }).format(percent)}`;
};

const normalizedColumnName = (value: string): string => (
  value
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ı/g, 'i')
);

export const friendlyTargetLabel = (target: string): string => {
  const normalized = normalizedColumnName(target);
  const isCount = /adet|quantity|qty|miktar|count/.test(normalized);
  const isMoney = /tutar|amount|ciro|revenue|gelir|kazanc|kar|profit/.test(normalized);

  if (/satis|sales/.test(normalized)) {
    if (isCount) return 'satış adedi';
    if (isMoney) return 'satış tutarı';
    return 'satış';
  }
  if (/siparis|order/.test(normalized)) return isMoney ? 'sipariş tutarı' : 'sipariş adedi';
  if (/talep|demand/.test(normalized)) return 'talep';
  if (/ciro|revenue/.test(normalized)) return 'ciro';
  if (/gelir|income/.test(normalized)) return 'gelir';
  if (/kar|profit/.test(normalized)) return 'kâr';

  return target.replace(/[_-]+/g, ' ').trim().toLocaleLowerCase('tr-TR') || 'seçilen değer';
};

const isAdditiveTarget = (target: string): boolean => (
  /satis|sales|siparis|order|talep|demand|adet|quantity|qty|miktar|count|tutar|amount|ciro|revenue|gelir|income|kazanc|kar|profit|maliyet|cost/.test(normalizedColumnName(target))
);

interface BusinessForecastSummary {
  headline: string;
  windowLabel: string;
  valueLabel: string;
  value: string;
  trendLabel: string;
  trendDetail: string;
  trend: 'up' | 'down' | 'flat';
  range: string;
  action: string;
}

export const isMoneyTarget = (target: string): boolean => (
  /tutar|amount|ciro|revenue|gelir|income|kazanc|kar|profit|maliyet|cost|gider|expense|fiyat|price|matrah|kdv|vergi|tax|bakiye|balance|nakit|cash|tahsilat|odeme|payment|borc|debit|alacak|credit/.test(normalizedColumnName(target))
);

export const isCountTarget = (target: string): boolean => (
  /adet|quantity|qty|miktar|count|satis|sales|siparis|order|talep|demand/.test(normalizedColumnName(target)) && !isMoneyTarget(target)
);

export const formatBusinessValue = (value: number, target: string, currency: string | null = null): string => {
  if (isMoneyTarget(target)) {
    return formatMoney(value, currency);
  }
  return `${formatNumber(value)}${isCountTarget(target) ? ' adet' : ''}`;
};

/** MAE/RMSE hedefle aynı boyuttadır; birimsiz bir hata sayısı gösterilmez. */
export const formatForecastErrorMetric = (
  value: number | undefined,
  target: string,
  currency: string | null = null
): string => value === undefined ? '—' : formatBusinessValue(value, target, currency);

/**
 * Bazı segment motorları `share`, yerleşik motor ise yalnızca `count`
 * döndürür. Pay yokken count / toplam-count ile aynı anlamı üretir;
 * bilgi yoksa sahte `%0` yerine null döner.
 */
export const resolveSegmentSharePercent = (
  share: number | undefined,
  count: number | undefined,
  totalCount: number
): number | null => {
  if (share !== undefined && Number.isFinite(share) && share >= 0) {
    return share <= 1 ? share * 100 : share;
  }
  if (count === undefined || !Number.isFinite(count) || count < 0 || totalCount <= 0) return null;
  return count / totalCount * 100;
};

const forecastDate = (value: string): Date | null => {
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatForecastPeriod = (value: string): string => {
  const date = forecastDate(value);
  return date
    ? new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)
    : value.replace(/^row\s*/i, 'Kayıt ').replace(/^dönem\s*/i, 'Dönem ');
};

/**
 * "3 dönem" kullaniciya hicbir sey soylemiyordu: gun mu, hafta mi, ay mi?
 * Donem uzunlugunu sunucu veriye bakarak seciyor; burada uretilen tahmin
 * tarihlerinin araligindan geri okuyup etikete yaziyoruz.
 */
type PeriodUnit = { singular: string; plural: string; days: number };

const detectPeriodUnit = (forecast: ForecastPoint[]): PeriodUnit | null => {
  const dates = forecast.map((point) => forecastDate(point.row)).filter((date): date is Date => date !== null);
  if (dates.length < 2) return null;
  const gaps: number[] = [];
  for (let index = 1; index < dates.length; index += 1) {
    gaps.push(Math.abs(dates[index].getTime() - dates[index - 1].getTime()) / 86_400_000);
  }
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  if (!Number.isFinite(median) || median <= 0) return null;
  if (median <= 1.5) return { singular: 'gün', plural: 'gün', days: 1 };
  if (median <= 10) return { singular: 'hafta', plural: 'hafta', days: 7 };
  if (median <= 45) return { singular: 'ay', plural: 'ay', days: 30 };
  return { singular: 'dönem', plural: 'dönem', days: median };
};

const forecastWindowLabel = (forecast: ForecastPoint[]): string => {
  const first = forecastDate(forecast[0]?.row || '');
  const last = forecastDate(forecast.at(-1)?.row || '');
  if (!first || !last) return `Önümüzdeki ${forecast.length} dönem`;
  const formatter = new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  if (first.getTime() === last.getTime()) return formatter.format(first);
  return `${formatter.format(first)} – ${formatter.format(last)}`;
};

const buildBusinessForecastSummary = (result: AnalysisResult, fallbackTarget: string, currency: string | null): BusinessForecastSummary | null => {
  if (result.forecast.length === 0) return null;

  const target = result.targetColumn || fallbackTarget;
  const targetLabel = friendlyTargetLabel(target);
  const additive = isAdditiveTarget(target);
  const predicted = result.forecast.map((point) => point.predicted);
  const total = predicted.reduce((sum, value) => sum + value, 0);
  const centralValue = additive ? total : total / predicted.length;
  const first = predicted[0];
  const last = predicted[predicted.length - 1];
  const change = first === 0 ? undefined : ((last - first) / Math.abs(first)) * 100;
  const trend: BusinessForecastSummary['trend'] = change === undefined || Math.abs(change) < 2 ? 'flat' : change > 0 ? 'up' : 'down';
  const lowerValues = result.forecast.map((point) => point.lower).filter((value): value is number => value !== undefined);
  const upperValues = result.forecast.map((point) => point.upper).filter((value): value is number => value !== undefined);
  const hasCompleteRange = lowerValues.length === predicted.length && upperValues.length === predicted.length;
  const lower = hasCompleteRange
    ? lowerValues.reduce((sum, value) => sum + value, 0) / (additive ? 1 : lowerValues.length)
    : undefined;
  const upper = hasCompleteRange
    ? upperValues.reduce((sum, value) => sum + value, 0) / (additive ? 1 : upperValues.length)
    : undefined;
  const formattedValue = formatBusinessValue(centralValue, target, currency);
  const periodCount = result.forecast.length;
  const windowLabel = forecastWindowLabel(result.forecast);
  const firstDate = forecastDate(result.forecast[0]?.row || '');
  const lastDate = forecastDate(result.forecast.at(-1)?.row || '');
  const windowPhrase = firstDate && lastDate
    ? firstDate.getTime() === lastDate.getTime() ? `${windowLabel} tarihinde` : `${windowLabel} arasında`
    : `Önümüzdeki ${periodCount} dönemde`;

  const headline = targetLabel === 'satış adedi' || targetLabel === 'satış'
    ? `${windowPhrase} yaklaşık ${formattedValue} satış bekleniyor.`
    : additive
      ? `${windowPhrase} toplam ${targetLabel} için yaklaşık ${formattedValue} bekleniyor.`
      : `${windowPhrase} dönem başına ortalama ${formattedValue} ${targetLabel} bekleniyor.`;

  const trendDetail = change === undefined
    ? 'Başlangıç değeri sıfır olduğu için değişim oranı hesaplanamadı.'
    : trend === 'flat'
      ? `İlk ve son dönem arasında belirgin bir değişim beklenmiyor (%${formatNumber(Math.abs(change), 1)}).`
      : `İlk dönemden son döneme %${formatNumber(Math.abs(change), 1)} ${trend === 'up' ? 'artış' : 'azalış'} bekleniyor.`;

  const action = trend === 'up'
    ? `${targetLabel.charAt(0).toLocaleUpperCase('tr-TR') + targetLabel.slice(1)} artışına hazırlanmak için stok, ekip ve hizmet kapasitenizi gözden geçirin.`
    : trend === 'down'
      ? `${targetLabel.charAt(0).toLocaleUpperCase('tr-TR') + targetLabel.slice(1)} düşüşüne karşı fiyat, kampanya ve müşteri kaybı nedenlerini erkenden inceleyin.`
      : 'Görünüm dengeli. Mevcut planı koruyun ve gerçekleşen sonuçları her dönem tahminle karşılaştırın.';

  return {
    headline,
    windowLabel,
    valueLabel: additive ? `Beklenen toplam ${targetLabel}` : `Ortalama ${targetLabel}`,
    value: formattedValue,
    trendLabel: trend === 'up' ? 'Yükseliş bekleniyor' : trend === 'down' ? 'Düşüş bekleniyor' : 'Dengeli görünüm',
    trendDetail,
    trend,
    range: lower !== undefined && upper !== undefined
      ? `${formatBusinessValue(lower, target, currency)} – ${formatBusinessValue(upper, target, currency)}`
      : 'Yeterli aralık bilgisi yok',
    action,
  };
};

/**
 * Uyarı cümleleri Türkçeye çevrildi (bkz. `ml-service/app/forecasting_v7.py`),
 * ama referans model karşılaştırması yapan cümleler ("Seçilen model ...
 * referans taban çizgisini (Seasonal naive (lag 7)) geçemedi." gibi) içine
 * sunucunun İngilizce aday-model etiketini gömüyor — bu isimler henüz
 * Türkçeleştirilmedi (bkz. `candidateModelLabel`'in üstündeki not: dahili
 * Python etiketlerini değiştirmek çok daha büyük bir kapsam gerektirirdi).
 * Bu yüzden en azından cümle içine gömülü bilinen İngilizce model adları da
 * burada Türkçeye çevrilir — "(lag N)" gibi dinamik sayı korunur.
 */
const EMBEDDED_MODEL_LABEL_TRANSLATIONS: Array<[RegExp, string]> = [
  [/Recent-window linear trend/g, 'Yakın dönem doğrusal trend'],
  [/Recent-window robust Huber trend/g, 'Yakın dönem sağlam (Huber) trend'],
  [/Robust Huber trend/g, 'Sağlam (Huber) trend'],
  [/Linear trend/g, 'Doğrusal trend'],
  [/Naive last value/g, 'Son değer yaklaşımı'],
  [/Damped robust drift/g, 'Sönümlü kayma (drift) modeli'],
  [/3-point moving average/g, '3 dönemli hareketli ortalama'],
  [/Seasonal growth \(lag (\d+)\)/g, 'Mevsimsel büyüme modeli (gecikme: $1)'],
  [/Seasonal naive \(lag (\d+)\)/g, 'Mevsimsel tekrar modeli (gecikme: $1)'],
  [/Seasonal mean \(lag (\d+)\)/g, 'Mevsimsel ortalama modeli (gecikme: $1)'],
  [/Random forest lag autoregression \(lag (\d+)\)/g, 'Gecikmeli otoregresyon (rastgele orman, gecikme: $1)'],
];

/**
 * Sunucu tarafı, `YEDEK_MOTOR: ...` / `HEDEF_KOLON_BULUNAMADI: ...` gibi
 * makine-eşleşebilir önekler kullanıyor (bkz. `server/routes/ml.ts`,
 * `server/ml/pipeline.ts`) — bu önekler testlerde (`warning.startsWith(...)`)
 * sabit birer kanca olarak kullanıldığı için sunucu tarafında kaldırılamaz.
 * Kullanıcıya ise ham "KOD: cümle" biçimi değil, yalnızca düz Türkçe cümle
 * gösterilmeli.
 */
export const humanizeWarning = (warning: string): string => {
  const withoutPrefix = warning.replace(/^[A-ZÇĞİÖŞÜ_]{3,}:\s*/, '');
  return EMBEDDED_MODEL_LABEL_TRANSLATIONS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    withoutPrefix
  );
};

/**
 * `very_low`, gerçek ML servisinin ürettiği, `low`'dan DAHA KÖTÜ bir
 * kategoridir (yerleşik yedek motor hiç üretmez). Canlı bir testte bulundu:
 * bu ayrım yapılmadan önce ekran yalnızca `'low'`e bakıyordu — sonuç,
 * sistemin KENDİSİNİN "en az güvenilir" dediği tahminlerde "bu tahmini
 * kullanma" uyarısı hiç görünmüyor, üstelik aksiyon önerisi kutusu tam
 * tersine görünüyordu.
 */
/**
 * Kalite notunun kullanıcıya gösterilecek karşılığı.
 *
 * Not KELİMEYLE gösterilir, yüzdeyle değil. Bu ekran daha önce skoru
 * `formatPercent` ile "%85" diye basıyordu ve bu, kullanıcıya "tahminin %85
 * tutma olasılığı var" diye okunuyordu. Motor bunun tersini açıkça söylüyor:
 * cevapta `confidence_is_probability: false` ve
 * `confidence_semantics: "historical_validation_quality_not_probability"`
 * alanları var. Yüzde işareti, motorun bütün dürüstlük çalışmasını son adımda
 * geri alıyordu.
 *
 * Skor kaybolmuyor — yardımcı satırda, bağlamıyla birlikte duruyor.
 */
export const forecastGradeLabel = (grade: AnalysisResult['qualityGrade']): string => ({
  high: 'Yüksek',
  medium: 'Orta',
  low: 'Düşük',
  very_low: 'Çok düşük',
}[grade ?? ''] ?? '—');

/**
 * Nota karşılık gelen karar desteği cümlesi.
 *
 * Motorun kendi `decision_support` alanı KULLANILMIYOR, çünkü iki motor farklı
 * biçim üretiyor: Python servisi `"supporting_signal_with_monitoring"` gibi bir
 * kod, TypeScript yedek motoru ise Türkçe bir cümle. Ham basmak, servis
 * ulaşılabilirken kullanıcıya İngilizce kod göstermek demekti — nitekim alan
 * eşleniyor ama hiçbir yerde render edilmiyordu.
 *
 * Cümleyi nottan türetmek iki motorda da aynı metni verir; kullanıcı hangi
 * motorun cevap verdiğine göre farklı bir dil görmez.
 */
export const forecastDecisionSupport = (grade: AnalysisResult['qualityGrade']): string => ({
  high: 'Geçmiş veride ölçülen isabet yüksek; planlamada baz alınabilir, alt/üst bantla birlikte okuyun.',
  medium: 'Ölçülen isabet makul; yön göstergesi olarak kullanın, tek başına bütçe kararına dayanak yapmayın.',
  low: 'Ölçülen hata payı yüksek; yalnızca kaba bir gösterge sayın.',
  very_low: 'Bu tahmin doğrulanamadı; harekete geçmeden önce yeniden değerlendirin.',
}[grade ?? ''] ?? 'Kalite notu üretilemedi; bu sonucu doğrulanmamış sayın.');

export const isWeakForecastGrade = (grade: AnalysisResult['qualityGrade']): boolean => (
  grade === 'low' || grade === 'very_low'
);

/**
 * Ölçüldü: gerçek ML servisi (yerel port çakışması giderilip ulaşılabilir hale
 * getirildikten sonra) 11 aday model kullanıyor; bu sözlük yalnızca 4'ünü
 * biliyordu. Kalan 7'si için ekran, sunucunun İngilizce `label` alanına (ör.
 * "Recent-window linear trend", "Random forest lag autoregression (lag 7)")
 * ya da hiç etiketi yoksa ham makine anahtarına (`linear_recent` gibi)
 * düşüyordu — ikisi de kullanıcıya gösterilecek bir şey değil. Artık
 * sözlük gerçek motorun ürettiği TÜM model anahtarlarını kapsıyor.
 */
export const candidateModelLabel = (candidate: CandidateModelMetric): string => ({
  linear_trend: 'Doğrusal trend',
  linear_recent: 'Yakın dönem doğrusal trend',
  huber_trend: 'Sağlam (Huber) trend',
  huber_recent: 'Yakın dönem sağlam (Huber) trend',
  naive_last_value: 'Son değer yaklaşımı',
  moving_average_3: '3 dönemli hareketli ortalama',
  seasonal_naive: 'Mevsimsel tekrar modeli',
  seasonal_growth: 'Mevsimsel büyüme modeli',
  seasonal_mean: 'Mevsimsel ortalama modeli',
  damped_drift: 'Sönümlü kayma (drift) modeli',
  tree_autoregression: 'Gecikmeli otoregresyon (rastgele orman)',
}[candidate.model] || candidate.label || candidate.model);

const waitForNextPoll = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) {
    reject(new DOMException('İstek iptal edildi.', 'AbortError'));
    return;
  }
  const handleAbort = () => {
    clearTimeout(timer);
    reject(new DOMException('İstek iptal edildi.', 'AbortError'));
  };
  const timer = window.setTimeout(() => {
    signal.removeEventListener('abort', handleAbort);
    resolve();
  }, POLL_INTERVAL_MS);
  signal.addEventListener('abort', handleAbort, { once: true });
});

const resolveStatusUrl = (statusUrl: string): string => {
  const apiRoot = new URL(getApiUrl('/'));
  const resolved = new URL(statusUrl, apiRoot);
  if (resolved.origin !== apiRoot.origin) {
    throw new Error('ML işi için geçersiz durum adresi döndürüldü.');
  }
  return resolved.toString();
};

export default function AnalysisStudio({
  profile,
  datasetFilename,
  datasetCount,
  forecastTargets,
  isDark,
  reportingCurrency = null,
}: AnalysisStudioProps) {
  // Sunucu listesi varsa o kullanılır. Eski istemci filtresi yalnızca sunucu
  // henüz liste göndermiyorsa (eski önbellek/yanıt) yedek olarak devrededir.
  const targets = useMemo<ForecastTarget[]>(() => {
    if (forecastTargets && forecastTargets.length > 0) return forecastTargets;
    return (profile?.columns || [])
      .filter((column) => column.type === 'numeric' || column.type === 'currency')
      .map((column, index) => ({ column: column.name, score: 0, recommended: index === 0, coverage: 1, note: null }));
  }, [forecastTargets, profile]);
  const numericColumns = useMemo(() => (
    targets
      .map((target) => profile?.columns.find((column) => column.name === target.column))
      .filter((column): column is AnalysisProfile['columns'][number] => Boolean(column))
  ), [targets, profile]);
  const useCasePresets = useMemo(() => {
    const normalized = (value: string) => value.toLocaleLowerCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');
    const find = (pattern: RegExp) => numericColumns.find((column) => pattern.test(normalized(column.name)));
    return [
      { key: 'demand', label: 'Talep / Satış Tahmini', column: find(/talep|demand|adet|quantity|qty|satis|sales/) },
      { key: 'cash', label: 'Nakit Akışı', column: find(/nakit|cash|bakiye|balance|net|ciro|gelir|revenue|amount|tutar/) },
      { key: 'churn', label: 'Müşteri Kaybı Riski', column: find(/churn|kayip|terk|iptal|turnover|attrition/) },
    ].filter((preset): preset is { key: string; label: string; column: AnalysisProfile['columns'][number] } => Boolean(preset.column));
  }, [numericColumns]);
  const [targetColumn, setTargetColumn] = useState('');
  const [periods, setPeriods] = useState(3);
  const [isRunning, setIsRunning] = useState(false);
  const [jobState, setJobState] = useState<JobState | null>(null);
  const [jobProgress, setJobProgress] = useState({ value: 0, stage: 'queued' });
  const [error, setError] = useState('');
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [interpretation, setInterpretation] = useState<InterpretationResult | null>(null);
  const [isInterpreting, setIsInterpreting] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [actionNotice, setActionNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  /** Ayni veri seti + hedef icin otomatik tahmini yalnizca bir kez calistirir. */
  const autoRunKey = useRef<string | null>(null);

  const recommendedTarget = useMemo(
    () => targets.find((target) => target.recommended)?.column || targets[0]?.column || '',
    [targets]
  );
  const activeTarget = useMemo(
    () => targets.find((target) => target.column === targetColumn) || null,
    [targets, targetColumn]
  );
  const periodUnit = useMemo(() => (result ? detectPeriodUnit(result.forecast) : null), [result]);

  useEffect(() => {
    if (!profile || targets.length === 0) {
      setTargetColumn('');
      setResult(null);
      setInterpretation(null);
      return;
    }
    // Varsayilan, kolon sirasindaki ilk sayisal kolon degil, is anlami en
    // yuksek olan kolondur. Eskiden "adet" gibi bir kolon varsayilan geliyordu.
    setTargetColumn((current) => (
      targets.some((target) => target.column === current) ? current : recommendedTarget
    ));
  }, [targets, profile, recommendedTarget]);

  useEffect(() => {
    setResult(null);
    setInterpretation(null);
    autoRunKey.current = null;
  }, [datasetFilename]);

  useEffect(() => () => activeRequest.current?.abort(), []);

  const pollJob = async (statusUrl: string, signal: AbortSignal): Promise<unknown> => {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    const url = resolveStatusUrl(statusUrl);

    while (Date.now() < deadline) {
      const response = await apiFetch(url, { headers: authHeaders(), signal });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(responseError(payload, 'ML işinin durumu alınamadı.'));
      if (!isRecord(payload)) throw new Error('ML işi geçersiz bir durum yanıtı döndürdü.');

      const status = textValue(payload.status)?.toLowerCase() as JobState | undefined;
      setJobProgress({
        value: Math.max(0, Math.min(100, Number(payload.progress) || 0)),
        stage: textValue(payload.stage) || status || 'running'
      });
      if (status === 'completed') {
        setJobState('completed');
        if (!payload.result) throw new Error('ML işi tamamlandı ancak analiz sonucu bulunamadı.');
        return payload.result;
      }
      if (status === 'failed') {
        setJobState('failed');
        throw new Error(responseError(payload, 'ML analizi tamamlanamadı.'));
      }
      if (status !== 'queued' && status !== 'running') {
        throw new Error('ML işi bilinmeyen bir durumda döndü.');
      }

      setJobState(status);
      await waitForNextPoll(signal);
    }

    throw new Error('ML analizi beklenen sürede tamamlanmadı. Lütfen yeniden deneyin.');
  };

  const runAnalysis = async () => {
    if (!targetColumn || periods < 1 || periods > 12 || isRunning) return;

    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setIsRunning(true);
    setJobState(null);
    setJobProgress({ value: 0, stage: 'queued' });
    setError('');
    setResult(null);
    setInterpretation(null);
    setActionNotice(null);

    try {
      const response = await apiFetch(getApiUrl('/api/ml/analyze'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ target_column: targetColumn, periods }),
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(responseError(payload, 'ML analizi başlatılamadı.'));

      let completedPayload: unknown = payload;
      if (response.status === 202) {
        if (!isRecord(payload)) throw new Error('ML kuyruğu geçersiz bir yanıt döndürdü.');
        const statusUrl = textValue(payload.statusUrl, payload.status_url);
        if (!statusUrl) throw new Error('ML işi için durum adresi döndürülmedi.');
        setJobState(textValue(payload.status)?.toLowerCase() === 'running' ? 'running' : 'queued');
        completedPayload = await pollJob(statusUrl, controller.signal);
      }

      const normalized = normalizeAnalysisResult(completedPayload);
      setResult(normalized);
      setJobState('completed');
    } catch (requestError) {
      if (requestError instanceof DOMException && requestError.name === 'AbortError') return;
      setJobState('failed');
      setError(requestError instanceof Error ? requestError.message : 'ML analizi tamamlanamadı.');
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setIsRunning(false);
      }
    }
  };

  /**
   * Ekran acildiginda tahmini kendiliginden calistirir.
   *
   * Onceki davranis: kullanici bos bir form goruyordu ve hicbir sey olmuyordu.
   * Kullanicilarin buyuk bolumu "sistem tahmin yapamiyor" diye okudu. Sistem
   * zaten en anlamli metrigi secebiliyor; secip calistirmamak icin bir sebep
   * yok. Kullanici metrigi veya donem sayisini degistirdiginde formu elle
   * calistirmaya devam eder.
   */
  useEffect(() => {
    if (!targetColumn || isRunning) return;
    const key = `${datasetFilename || ''}::${targetColumn}::${periods}`;
    if (autoRunKey.current === key) return;

    // Kisa gecikme: kullanici acilir listede hizlica gezinirken her adim icin
    // istek atilmasin.
    const timer = setTimeout(() => {
      autoRunKey.current = key;
      void runAnalysis();
    }, 350);
    return () => clearTimeout(timer);
    // runAnalysis kasitli olarak bagimlilik listesinde degil: her render'da
    // yeniden olusuyor ve listeye eklenirse dongu olur. Tekrari engelleyen
    // sey autoRunKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetColumn, datasetFilename, periods, isRunning]);

  const interpretAnalysis = async () => {
    if (!result?.analysisRunId || isInterpreting) return;
    setIsInterpreting(true);
    setActionNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/ml/analyses/${encodeURIComponent(result.analysisRunId)}/interpret`), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ refresh: true }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(responseError(payload, 'Sonuç açıklanamadı.'));
      if (!isRecord(payload)) throw new Error('Sonuç açıklaması alınamadı.');
      const text = textValue(payload.interpretation);
      if (!text) throw new Error('Sonuç açıklaması boş geldi.');
      setInterpretation({
        text,
        provider: textValue(payload.provider),
        model: textValue(payload.model),
        cached: payload.cached === true,
      });
    } catch (interpretError) {
      setActionNotice({ type: 'error', text: interpretError instanceof Error ? interpretError.message : 'Sonuç açıklanamadı.' });
    } finally {
      setIsInterpreting(false);
    }
  };

  const downloadAnalysisReport = async () => {
    if (!result?.analysisRunId || isDownloading) return;
    setIsDownloading(true);
    setActionNotice(null);
    try {
      const response = await apiFetch(
        getApiUrl(`/reports/download?type=analysis&analysisId=${encodeURIComponent(result.analysisRunId)}`),
        { headers: authHeaders() },
      );
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(responseError(payload, 'Analiz raporu indirilemedi.'));
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const disposition = response.headers.get('content-disposition') || '';
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] || `analiz-${result.analysisRunId}.csv`;
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
      setActionNotice({ type: 'success', text: 'Analiz raporu indirildi.' });
    } catch (downloadError) {
      setActionNotice({ type: 'error', text: downloadError instanceof Error ? downloadError.message : 'Analiz raporu indirilemedi.' });
    } finally {
      setIsDownloading(false);
    }
  };

  const chartTooltipStyle = isDark
    ? { backgroundColor: '#111', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '10px', color: '#fff', fontSize: '12px' }
    : { backgroundColor: '#fff', border: '1px solid #e2e8f0', borderRadius: '10px', color: '#0f172a', fontSize: '12px' };

  const businessForecast = useMemo(
    () => result ? buildBusinessForecastSummary(result, targetColumn, reportingCurrency) : null,
    [result, targetColumn, reportingCurrency],
  );
  const isWeakForecast = isWeakForecastGrade(result?.qualityGrade);
  const resultTarget = result?.targetColumn || targetColumn;
  const segmentTotalCount = result
    ? result.segments.reduce((sum, segment) => sum + (numberValue(segment.count) ?? 0), 0)
    : 0;

  const metricCards = result ? [
    { label: 'MAE', value: formatForecastErrorMetric(result.metrics.mae, resultTarget, reportingCurrency), helper: 'Kontrol dönemindeki ortalama mutlak sapma' },
    { label: 'RMSE', value: formatForecastErrorMetric(result.metrics.rmse, resultTarget, reportingCurrency), helper: 'Büyük hataları daha fazla ağırlıklandırır' },
    { label: 'R²', value: formatNumber(result.metrics.r2, 3), helper: 'Test verisinde açıklanan varyans' },
    { label: 'SMAPE', value: result.metrics.smape === undefined ? '—' : `%${formatNumber(result.metrics.smape)}`, helper: 'Simetrik yüzde hata' },
  ] : [];

  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900 md:p-6">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs font-semibold text-blue-600 dark:text-blue-400">
              <Sparkles className="h-4 w-4" />
              Gelecek Dönem Analizi
            </div>
            <h3 className="mt-1.5 text-xl font-bold text-slate-900 dark:text-slate-100 md:text-2xl">Gelecek Tahmini</h3>
            <p className="mt-1 max-w-2xl text-xs leading-5 text-slate-500 dark:text-slate-400">
              En anlamlı metrik için tahmin otomatik hesaplanır. İsterseniz metriği veya kaç dönem ileriye
              bakılacağını değiştirin; sonuç kendiliğinden yenilenir.
            </p>
            <p className="mt-1 max-w-2xl text-[11px] leading-5 text-slate-400 dark:text-slate-500">
              {periodUnit
                ? `Bu veri için dönem uzunluğu ${periodUnit.singular} olarak seçildi; tahmin edilen tarihler aşağıda görünür.`
                : 'Dönem uzunluğu (gün / hafta / ay) veriye bakılarak otomatik seçilir; tahmin edilen tarih aralığı sonuçta yazar.'}
            </p>
            {profile && (
              <p className="mt-2.5 text-xs text-slate-400 dark:text-slate-500">
                {datasetFilename || 'Veri seti'} · {datasetCount === undefined ? '1 kaynak' : `${datasetCount} veri kaynağı`} · {profile.rowCount.toLocaleString('tr-TR')} satır
              </p>
            )}
            {useCasePresets.length > 0 && (
              <div className="mt-3.5 flex flex-wrap gap-2" aria-label="Hazır analiz şablonları">
                {useCasePresets.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setTargetColumn(preset.column.name)}
                    className={cn(
                      'rounded-md border px-3 py-1 text-xs font-medium transition-colors',
                      targetColumn === preset.column.name
                        ? 'border-blue-600 bg-blue-600 text-white'
                        : 'border-slate-200 text-slate-600 hover:border-blue-300 dark:border-slate-700 dark:text-slate-300 dark:hover:border-slate-600',
                    )}
                  >
                  {preset.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_140px_auto] lg:max-w-2xl">
            <label className="block min-w-0">
              <span className="mb-1.5 block text-xs font-medium text-slate-500 dark:text-slate-400">Tahmin Edilecek Alan</span>
              <select
                value={targetColumn}
                onChange={(event) => setTargetColumn(event.target.value)}
                disabled={isRunning || targets.length === 0}
                className="min-h-10 w-full rounded-lg border border-slate-300 bg-slate-50 px-3 text-xs font-semibold text-slate-900 outline-none focus:border-blue-500 disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              >
                {targets.length === 0 && <option value="">Tahmin edilecek alan yok</option>}
                {targets.map((target) => (
                  <option key={target.column} value={target.column}>
                    {friendlyTargetLabel(target.column)}{target.recommended ? ' — önerilen' : ''}
                  </option>
                ))}
              </select>
              {activeTarget?.note && (
                <p className="mt-1.5 text-[11px] leading-snug text-amber-600 dark:text-amber-400">{activeTarget.note}</p>
              )}
            </label>

            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-slate-500 dark:text-slate-400">
                {periodUnit ? `Kaç ${periodUnit.singular} ileri?` : 'Dönem Sayısı'}
              </span>
              <select
                value={periods}
                onChange={(event) => setPeriods(Number(event.target.value))}
                disabled={isRunning}
                className="min-h-10 w-full rounded-lg border border-slate-300 bg-slate-50 px-3 text-xs font-semibold text-slate-900 outline-none focus:border-blue-500 disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
              >
                {Array.from({ length: 12 }, (_, index) => index + 1).map((period) => (
                  <option key={period} value={period}>
                    {period} {periodUnit ? (period === 1 ? periodUnit.singular : periodUnit.plural) : 'dönem'}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              onClick={() => void runAnalysis()}
              disabled={!profile || !targetColumn || isRunning}
              className="inline-flex min-h-10 items-center justify-center gap-2 self-end rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40 shadow-sm"
            >
              {isRunning ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
              {isRunning ? 'Hesaplanıyor' : 'Tahmin Oluştur'}
            </button>
          </div>
        </div>
      </section>

      {!profile && (
        <div className="flex min-h-48 flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 bg-white px-6 text-center dark:border-slate-800 dark:bg-slate-900">
          <FileSearch className="h-8 w-8 text-slate-300 dark:text-slate-600" />
          <p className="mt-3 text-sm font-semibold text-slate-800 dark:text-slate-200">Tahmin için henüz veri bulunmuyor</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Başlamak için Veri Yönetimi ekranından dosya yükleyin.</p>
        </div>
      )}

      {profile && targets.length === 0 && (
        <div role="alert" className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Bu dosyada tahmin edilebilecek sayısal bir iş ölçütü bulunamadı. Tarih, kimlik ve metin kolonları
            tahmin hedefi olamaz. Tutar, ciro, adet veya benzeri bir ölçüt içeren bir dosya yükleyin.
          </span>
        </div>
      )}

      {isRunning && (
        <div role="status" aria-live="polite" className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-xs font-medium text-blue-700 dark:border-blue-900/40 dark:bg-blue-950/30 dark:text-blue-300">
          <div className="flex items-center gap-3"><LoaderCircle className="h-4 w-4 animate-spin" />
            <span>{jobState === 'running' ? `Analiz sürüyor: ${jobProgress.stage} · %${jobProgress.value}` : jobState === 'queued' ? 'Tahmin işi sıraya alındı…' : 'Sonuçlar hazırlanıyor…'}</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-blue-100 dark:bg-blue-950"><div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${jobProgress.value}%` }} /></div>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {actionNotice && (
        <div role={actionNotice.type === 'error' ? 'alert' : 'status'} className={cn(
          'flex items-start gap-3 rounded-lg border px-4 py-3 text-xs font-medium',
          actionNotice.type === 'error'
            ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300'
            : 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-300',
        )}>
          {actionNotice.type === 'error' ? <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /> : <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />}
          <span>{actionNotice.text}</span>
        </div>
      )}

      {result && (
        <>
          <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900 md:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-lg font-bold text-slate-900 dark:text-slate-100">Tahmin Özeti</h3>
                  <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:border-emerald-500/20 dark:bg-emerald-950/30 dark:text-emerald-400">Tamamlandı</span>
                </div>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  {result.datasetFilename || 'Veri seti'} · Tahmin edilen alan: <strong className="text-slate-800 dark:text-slate-200">{friendlyTargetLabel(result.targetColumn || targetColumn)}</strong>
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void interpretAnalysis()}
                  disabled={!result.analysisRunId || isInterpreting}
                  className="inline-flex min-h-9 items-center justify-center gap-2 rounded-lg bg-blue-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {isInterpreting ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  {isInterpreting ? 'Yorumlanıyor' : interpretation ? 'Yorumu Yenile' : 'Analiz Yorumu Al'}
                </button>
                <button
                  type="button"
                  onClick={() => void downloadAnalysisReport()}
                  disabled={!result.analysisRunId || isDownloading}
                  className="inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border border-slate-300 px-3.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  {isDownloading ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                  {isDownloading ? 'İndiriliyor' : 'Raporu İndir'}
                </button>
              </div>
            </div>

            {/*
              Modelin kendi kalite notu ekranda gorunmek zorunda.
              Gercek veriyle olculdu: gunluk ciro serisinde motor
              quality_grade="low", R²=-0,06 uretti ve tuttugu tahmin "egitim
              ortalamasini" ancak %0,8 gecti. Ekran ise kalin bir rakam ve
              "mevcut plani koruyun" onerisi gosteriyordu. Model kendi
              guvenmedigi bir sayiyi kullaniciya guvenle sunmak, urunun
              guvenilirligini toptan yok eder.

              Canlı testte ikinci, daha ciddi bir bulgu: gerçek ML servisi
              (yerel port çakışması giderilip ulaşılabilir hale getirildikten
              sonra) gürültülü/mevsimsel bir seride "very_low" (low'dan DAHA
              KÖTÜ) bir not döndürdü. Bu kontrol yalnızca "low" değerine
              bakıyordu; "very_low" hiç yakalanmıyordu — sonuç: sistemin
              KENDİSİNİN "en az güvenilir" dediği tam da o tahminlerde bu uyarı
              HİÇ görünmüyor, üstelik aşağıdaki "Aksiyon Önerisi" kutusu
              (yalnızca "low" değilse gösterilen) tam tersine görünüyordu.
            */}
            {isWeakForecast && (
              <div role="alert" className="mt-5 flex items-start gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-500/30 dark:bg-amber-500/10">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="text-xs leading-5 text-amber-900 dark:text-amber-200">
                  <p className="font-bold">Bu tahmin zayıf: karar dayanağı olarak kullanmayın.</p>
                  <p className="mt-1">
                    Model, geçmiş veride kendini sınadığında “geçmiş ortalamayı söylemekten” anlamlı ölçüde
                    daha iyi sonuç veremedi. Aşağıdaki sayı bir <strong>kaba referans</strong>tır; stok, nakit
                    veya personel kararı için tek başına yeterli değildir.
                    {result.metrics.smape !== undefined && <> Ortalama sapma: <strong>%{formatNumber(result.metrics.smape, 1)}</strong>.</>}
                  </p>
                  <p className="mt-1">
                    Daha güvenilir tahmin için: daha uzun geçmiş (en az 6-12 ay), düzenli aralıklı kayıtlar ve
                    tek bir ölçüt üzerinde toplanmış veri gerekir.
                  </p>
                </div>
              </div>
            )}

            {businessForecast ? (
              <div className="mt-5 overflow-hidden rounded-xl border border-slate-200 bg-slate-50/70 p-5 dark:border-slate-800 dark:bg-slate-900/40">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-white shadow-sm">
                    {businessForecast.trend === 'up' ? <TrendingUp className="h-4 w-4" /> : businessForecast.trend === 'down' ? <TrendingDown className="h-4 w-4" /> : <Minus className="h-4 w-4" />}
                  </span>
                  <div>
                    <p className="text-xs font-semibold text-blue-600 dark:text-blue-400">Özet İçgörü</p>
                    <h2 className="mt-1 max-w-4xl text-base font-bold leading-snug text-slate-900 dark:text-slate-100 md:text-lg">{businessForecast.headline}</h2>
                  </div>
                </div>

                <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-xl border border-slate-200/70 bg-white p-4 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{businessForecast.valueLabel}</p>
                    <p className="mt-1 text-xl font-bold text-slate-900 dark:text-slate-100">{businessForecast.value}</p>
                  </div>
                  <div className="rounded-xl border border-slate-200/70 bg-white p-4 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Değişim Yönü</p>
                    <p className={cn('mt-1 text-sm font-bold', businessForecast.trend === 'up' ? 'text-emerald-600 dark:text-emerald-400' : businessForecast.trend === 'down' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-700 dark:text-slate-300')}>{businessForecast.trendLabel}</p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{businessForecast.trendDetail}</p>
                  </div>
                  <div className="rounded-xl border border-slate-200/70 bg-white p-4 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Tahmin Güven Aralığı</p>
                    <p className="mt-1 text-sm font-bold text-slate-900 dark:text-slate-100">{businessForecast.range}</p>
                  </div>
                </div>

                {/* Zayif bir tahminden is tavsiyesi uretilmez (low VE very_low). */}
                {!isWeakForecast && (
                  <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-blue-100 bg-blue-50/70 p-3.5 text-blue-900 dark:border-blue-900/40 dark:bg-blue-950/30 dark:text-blue-200">
                    <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                    <div>
                      <p className="text-xs font-bold">Aksiyon Önerisi</p>
                      <p className="mt-0.5 text-xs leading-5">{businessForecast.action}</p>
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            {/* Tahmin tuttu mu? Bu soru tahminin KENDISINDEN sonra gelir ve
                ayri durur: yukarisi ne bekledigimizi, burasi gecmiste ne
                bekledigimizin ne kadar tuttugunu gosterir. */}
            <ForecastReconciliation className="mt-5" refreshToken={result.analysisRunId ?? result.selectedModel ?? ''} />

            <details className="group mt-5 rounded-xl border border-slate-200 bg-slate-50 dark:border-white/10 dark:bg-black/20">
              <summary className="cursor-pointer list-none px-4 py-3 text-xs font-bold text-slate-600 marker:hidden dark:text-white/60">
                <span className="flex items-center justify-between gap-3">
                  Nasıl hesaplandığını göster
                  <span className="text-[10px] font-medium text-slate-400 group-open:hidden">İsteğe bağlı</span>
                  <span className="hidden text-[10px] font-medium text-slate-400 group-open:inline">Gizle</span>
                </span>
              </summary>
              <div className="border-t border-slate-200 p-4 dark:border-white/10">
                <p className="text-xs text-slate-500 dark:text-white/45">
                  Kullanılan yöntem: <strong>{result.selectedModel ? candidateModelLabel({ model: result.selectedModel, selected: true }) : result.modelName || 'Bilgi yok'}</strong>
                </p>
                <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
                  {metricCards.map((metric) => (
                    <div key={metric.label} className="rounded-xl border border-slate-200 bg-white p-4 dark:border-white/5 dark:bg-white/5">
                      <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400 dark:text-white/35">{metric.label}</p>
                      <p className="mt-2 text-xl font-black text-slate-900 dark:text-white">{metric.value}</p>
                      <p className="mt-1 text-[10px] leading-4 text-slate-400 dark:text-white/35">{metric.helper}</p>
                    </div>
                  ))}
                </div>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-xl border border-slate-200/70 bg-white px-4 py-3.5 dark:border-white/10 dark:bg-white/5"><p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Öğrenme verisi</p><p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">{result.trainRows === undefined ? '—' : `${result.trainRows.toLocaleString('tr-TR')} kayıt`}</p></div>
                  <div className="rounded-xl border border-slate-200/70 bg-white px-4 py-3.5 dark:border-white/10 dark:bg-white/5"><p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Kontrol verisi</p><p className="mt-1 text-lg font-bold text-slate-900 dark:text-white">{result.testRows === undefined ? '—' : `${result.testRows.toLocaleString('tr-TR')} kayıt`}</p></div>
                  <div className="rounded-xl border border-slate-200/70 bg-white px-4 py-3.5 dark:border-white/10 dark:bg-white/5"><p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Geçmiş doğrulama skoru</p><p className="mt-1 text-lg font-bold text-indigo-600 dark:text-indigo-400">{forecastGradeLabel(result.qualityGrade)}</p><p className="mt-1 text-[10px] leading-4 text-slate-400 dark:text-white/35">{result.confidence === undefined ? 'Ölçülemedi' : `Ölçülen skor ${formatNumber(result.confidence, 2)} · tutma olasılığı değildir`}</p></div>
                </div>
                <p className="mt-3 rounded-xl border border-slate-200/70 bg-slate-50 px-4 py-3 text-xs leading-5 text-slate-600 dark:border-white/10 dark:bg-white/5 dark:text-white/60">
                  {forecastDecisionSupport(result.qualityGrade)}
                </p>
                {result.candidateModels.length > 0 && (
                  <div className="mt-4 overflow-x-auto rounded-xl border border-slate-200 bg-white dark:border-white/10 dark:bg-white/5">
                    <table className="w-full min-w-[560px] text-left text-xs">
                      <thead className="text-[9px] uppercase tracking-wider text-slate-400 dark:text-white/30"><tr><th className="px-4 py-2.5 font-bold">Yöntem</th><th className="px-3 py-2.5 font-bold">MAE</th><th className="px-3 py-2.5 font-bold">RMSE</th><th className="px-3 py-2.5 font-bold">SMAPE</th><th className="px-4 py-2.5 text-right font-bold">Durum</th></tr></thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-white/5">
                        {result.candidateModels.map((candidate) => (
                          <tr key={candidate.model} className={candidate.selected ? 'bg-emerald-50/60 dark:bg-emerald-500/5' : undefined}>
                            <td className="px-4 py-3 font-semibold text-slate-700 dark:text-white/70">{candidateModelLabel(candidate)}</td><td className="px-3 py-3 text-slate-500 dark:text-white/45">{formatForecastErrorMetric(candidate.mae, resultTarget, reportingCurrency)}</td><td className="px-3 py-3 text-slate-500 dark:text-white/45">{formatForecastErrorMetric(candidate.rmse, resultTarget, reportingCurrency)}</td><td className="px-3 py-3 text-slate-500 dark:text-white/45">{candidate.smape === undefined ? '—' : `%${formatNumber(candidate.smape)}`}</td><td className="px-4 py-3 text-right text-[9px] font-bold text-slate-400">{candidate.selected ? 'Kullanıldı' : 'Karşılaştırıldı'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </details>
          </section>

          {interpretation && (
            <section className="rounded-2xl border border-indigo-200 bg-indigo-50/70 p-5 shadow-sm dark:border-indigo-400/20 dark:bg-indigo-400/10 md:p-6">
              <h3 className="flex items-center gap-2 text-base font-bold text-indigo-900 dark:text-indigo-400"><Sparkles className="h-5 w-5" /> Bunun işiniz için anlamı</h3>
              <p className="mt-1 text-xs text-indigo-700/65 dark:text-white/45">Beklenen sonuç, önemli değişimler ve atabileceğiniz adımlar sade bir dille özetlendi.</p>
              <MarkdownContent content={interpretation.text} className="mt-4 text-sm text-slate-700 dark:text-white/75" />
            </section>
          )}

          {result.warnings.length > 0 && (
            <section aria-label="Analiz uyarıları" className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-amber-900 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
              <h3 className="flex items-center gap-2 text-sm font-bold"><AlertCircle className="h-4 w-4" /> Dikkat edilmesi gerekenler</h3>
              <ul className="mt-3 list-disc space-y-1 pl-5 text-xs leading-5">
                {result.warnings.map((warning, index) => <li key={`${warning}-${index}`}>{humanizeWarning(warning)}</li>)}
              </ul>
            </section>
          )}

          {/*
            YEDEK MOTOR UYARISI.

            Urunde iki tahmin motoru var ve kaliteleri esit degil. Ana servise
            ulasilamadiginda sistem yerlesik motora duser ve SESSIZCE cok daha
            zayif bir sonuc uretir. Olculdu: ana motor 71 serilik referans
            korpusta naif tabani %75,7 oraninda geciyor; yerlesik motor olculen
            dokuz dosyanin BESINDE naif tabandan kotu.

            Hangi motorun calistigini soylemeyen bir urun, ayni ekranda cok
            farkli guvenilirlikte sayilar gosterip kullaniciyi bundan habersiz
            birakir.
          */}
          {result.engine === 'builtin' && (
            <section aria-label="Yedek motor uyarısı" className="rounded-2xl border border-orange-300 bg-orange-50 p-5 text-orange-900 dark:border-orange-400/30 dark:bg-orange-400/10 dark:text-orange-200">
              <h3 className="flex items-center gap-2 text-sm font-bold"><AlertCircle className="h-4 w-4" /> Bu sonuç yedek motorla üretildi</h3>
              <p className="mt-2 text-xs leading-5">
                Ana tahmin servisine ulaşılamadığı için yerleşik yedek motor devreye girdi. İkisi aynı kalitede değil:
                ana motor 71 serilik referans ölçümünde naif tabanı %75,7 oranında geçiyor; yerleşik motor ise ölçülen
                dokuz dosyanın beşinde naif tabandan daha kötü sonuç veriyor.
              </p>
              <p className="mt-1 text-xs leading-5 opacity-80">
                Sayılar yine ölçülerek üretildi ve uydurma değil — ancak bu tahmini karar dayanağı yapmadan önce
                ana servisin çalıştığından emin olun.
              </p>
            </section>
          )}

          {/*
            Veri denetimi SONUCLARDAN ONCE gelir. Kullanici sayilari
            yorumlamadan once verisine guvenip guvenemeyecegini bilmeli;
            tersi sirada, bulgu artik gec kalmis bir uyari olur.
          */}
          <DataAuditPanel onChanged={() => { void runAnalysis(); }} />

          {result.classifications.map((classification) => (
            <section key={classification.useCase} className="rounded-2xl border border-violet-200 bg-violet-50/60 p-5 shadow-sm dark:border-violet-500/20 dark:bg-violet-500/10 md:p-6">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <h3 className="flex items-center gap-2 text-base font-bold text-violet-950 dark:text-violet-200"><Users className="h-5 w-5" /> {classification.label}</h3>
                  <p className="mt-1 text-xs text-violet-700/70 dark:text-violet-200/60">Hangi kayıtların daha fazla dikkat istediğini gösterir · İncelenen bilgi: {classification.targetColumn}</p>
                </div>
                <span className="rounded-full bg-violet-100 px-3 py-1 text-[10px] font-black uppercase text-violet-700 dark:bg-violet-500/20 dark:text-violet-200">Tahmin gücü {formatPercent(classification.confidence)}</span>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  ['Doğruluk', classification.accuracy],
                  ['Bulunan risklerin doğruluğu', classification.precision],
                  ['Riskleri yakalama oranı', classification.recall],
                  ['Genel başarı', classification.f1],
                ].map(([label, value]) => (
                  <div key={String(label)} className="rounded-xl border border-violet-200/70 bg-white/70 p-3 dark:border-violet-500/15 dark:bg-black/15">
                    <p className="text-[9px] font-bold uppercase tracking-wider opacity-55">{String(label)}</p>
                    <p className="mt-1 text-xl font-black">{formatPercent(value as number | undefined)}</p>
                  </div>
                ))}
              </div>
              <div className="mt-4 grid gap-4 lg:grid-cols-2">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-widest opacity-55">Öncelikle kontrol edilecek kayıtlar</p>
                  <div className="mt-2 space-y-1.5">
                    {classification.risks.slice(0, 5).map((risk, index) => (
                      <div key={`${String(risk.row)}-${index}`} className="flex justify-between rounded-lg bg-white/70 px-3 py-2 text-xs dark:bg-black/15">
                        <span>Satır {Number(risk.row) + 1}</span><strong>{formatPercent(numberValue(risk.risk_score))}</strong>
                      </div>
                    ))}
                  </div>
                </div>
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-widest opacity-55">Sonucu en çok etkileyen bilgiler</p>
                  <div className="mt-2 space-y-1.5">
                    {classification.drivers.slice(0, 5).map((driver, index) => (
                      <div key={`${String(driver.feature)}-${index}`} className="flex justify-between gap-3 rounded-lg bg-white/70 px-3 py-2 text-xs dark:bg-black/15">
                        <span className="truncate">{textValue(driver.feature) || `Etken ${index + 1}`}</span><strong>{formatNumber(numberValue(driver.coefficient), 3)}</strong>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              <p className="mt-4 text-[10px] opacity-55">Bu bölüm yalnız önceliklendirme içindir. Kişisel bilgiler sonuç ekranında gösterilmez.</p>
            </section>
          ))}

          <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-white/10 dark:bg-white/5 md:p-6">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h3 className="flex items-center gap-2 text-base font-bold text-slate-900 dark:text-white"><BarChart3 className="h-5 w-5 text-indigo-500 dark:text-indigo-400" /> Beklenen Sonucun Zaman İçindeki Değişimi</h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-white/40">{businessForecast?.windowLabel || `Önümüzdeki ${result.forecast.length} dönem`} için beklenen sonuç ve oluşabilecek düşük–yüksek aralık.</p>
              </div>
              <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">{friendlyTargetLabel(result.targetColumn || targetColumn)}</span>
            </div>
            {result.forecast.length > 0 ? (
              <div className="mt-6 h-[300px] w-full md:h-[380px]" role="img" aria-label={`${result.targetColumn || targetColumn} için tahmin grafiği`}>
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={result.forecast} margin={{ top: 10, right: 12, left: -18, bottom: 5 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={isDark ? '#27272a' : '#e2e8f0'} />
                    <XAxis dataKey="row" axisLine={false} tickLine={false} tick={{ fill: isDark ? '#a1a1aa' : '#64748b', fontSize: 11 }} />
                    <YAxis axisLine={false} tickLine={false} tick={{ fill: isDark ? '#a1a1aa' : '#64748b', fontSize: 10 }} />
                    <Tooltip contentStyle={chartTooltipStyle} formatter={(value: any, name: string) => [formatBusinessValue(numberValue(value) || 0, result.targetColumn || targetColumn, reportingCurrency), name]} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Line type="monotone" dataKey="predicted" name="Beklenen sonuç" stroke={isDark ? '#818CF8' : '#4F46E5'} strokeWidth={3} dot={{ r: 4 }} activeDot={{ r: 6 }} />
                    <Line type="monotone" dataKey="lower" name="Olası en düşük" stroke={isDark ? '#38bdf8' : '#0284c7'} strokeWidth={2} strokeDasharray="5 5" connectNulls={false} dot={false} />
                    <Line type="monotone" dataKey="upper" name="Olası en yüksek" stroke={isDark ? '#f472b6' : '#db2777'} strokeWidth={2} strokeDasharray="5 5" connectNulls={false} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="mt-5 rounded-xl border border-dashed border-slate-300 px-5 py-10 text-center text-sm text-slate-500 dark:border-white/10 dark:text-white/40">Sunucu tahmin noktası döndürmedi.</div>
            )}
            {result.forecast.length > 0 && (
              <div className="mt-5 overflow-x-auto rounded-xl border border-slate-200 dark:border-white/10">
                <table className="w-full min-w-[560px] text-left text-xs">
                  <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500 dark:bg-white/5 dark:text-white/40">
                    <tr><th className="px-4 py-3 font-bold">Tarih / dönem</th><th className="px-4 py-3 text-right font-bold">Beklenen</th><th className="px-4 py-3 text-right font-bold">Olası en düşük</th><th className="px-4 py-3 text-right font-bold">Olası en yüksek</th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-white/10">
                    {result.forecast.map((point, index) => (
                      <tr key={`${point.row}-${index}`} className="bg-white even:bg-slate-50/60 dark:bg-transparent dark:even:bg-white/[0.025]">
                        <td className="px-4 py-3 font-semibold text-slate-700 dark:text-white/70">{formatForecastPeriod(point.row)}</td>
                        <td className="px-4 py-3 text-right font-black text-indigo-600 dark:text-indigo-400">{formatBusinessValue(point.predicted, result.targetColumn || targetColumn, reportingCurrency)}</td>
                        <td className="px-4 py-3 text-right text-slate-500 dark:text-white/45">{point.lower === undefined ? '—' : formatBusinessValue(point.lower, result.targetColumn || targetColumn, reportingCurrency)}</td>
                        <td className="px-4 py-3 text-right text-slate-500 dark:text-white/45">{point.upper === undefined ? '—' : formatBusinessValue(point.upper, result.targetColumn || targetColumn, reportingCurrency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-white/10 dark:bg-white/5">
              <h3 className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-white"><Target className="h-4 w-4 text-pink-500" /> Dikkat Çeken Kayıtlar</h3>
              <p className="mt-1 text-[10px] text-slate-400 dark:text-white/35">İncelenmesi önerilen {result.anomalies.length} sıra dışı kayıt adayı bulundu; bunlar tek başına hata veya suistimal kanıtı değildir.</p>
              <div className="mt-4 space-y-2">
                {result.anomalyExplanations.slice(0, 3).map((explanation, index) => {
                  const range = isRecord(explanation.expectedRange) ? explanation.expectedRange : {};
                  const breakdowns = listOfRecords(explanation.breakdowns);
                  return (
                    <div key={`${textValue(explanation.date) || 'zaman-anomalisi'}-${index}`} className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-xs dark:border-amber-500/20 dark:bg-amber-500/10">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <strong className="text-amber-900 dark:text-amber-200">{textValue(explanation.date) || 'Anormal dönem'} · inceleme adayı</strong>
                        <span className="text-amber-800 dark:text-amber-300">{formatNumber(numberValue(explanation.observed))} gözlenen · beklenen {formatNumber(numberValue(explanation.expected))}</span>
                      </div>
                      <p className="mt-1 text-[10px] text-amber-800/80 dark:text-amber-200/70">Beklenen aralık {formatNumber(numberValue(range.lower))}–{formatNumber(numberValue(range.upper))}; sapma {formatNumber(numberValue(explanation.deviation))} ({formatPercent(numberValue(explanation.deviationPct))}).</p>
                      {breakdowns.slice(0, 3).map((breakdown) => {
                        const items = listOfRecords(breakdown.contributors).slice(0, 3);
                        return items.length > 0 ? (
                          <p key={textValue(breakdown.dimension)} className="mt-1 text-[10px] text-slate-600 dark:text-white/55">
                            {textValue(breakdown.dimension) || 'Boyut'}: {items.map((item) => `${textValue(item.value) || '—'} ${formatNumber(numberValue(item.delta))}`).join(' · ')}
                          </p>
                        ) : null;
                      })}
                      <p className="mt-1 text-[9px] text-slate-500 dark:text-white/40">Katkılar her boyut içinde ayrı tahmindir; nedensellik veya doğrulanmış finansal kayıp değildir.</p>
                    </div>
                  );
                })}
                {result.anomalies.slice(0, 6).map((anomaly, index) => {
                  const contributors = listOfRecords(anomaly.top_contributors ?? anomaly.topContributors);
                  const rawMonetaryImpact = anomaly.monetary_impact ?? anomaly.monetaryImpact;
                  const monetaryImpact = isRecord(rawMonetaryImpact) ? rawMonetaryImpact : {};
                  const dimensionContext = listOfRecords(anomaly.dimension_context ?? anomaly.dimensionContext);
                  return (
                    <div key={`${textValue(anomaly.row, anomaly.label) || 'anomali'}-${index}`} className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2 text-xs dark:border-white/5 dark:bg-black/20">
                      <div className="flex items-center justify-between gap-3">
                        <span className="truncate text-slate-700 dark:text-white/70">{textValue(anomaly.label, anomaly.row, anomaly.name) || `İnceleme adayı ${index + 1}`}</span>
                        <strong className="text-pink-600 dark:text-pink-400">Skor {formatNumber(numberValue(anomaly.score, anomaly.value), 4)}</strong>
                      </div>
                      {contributors.length > 0 && (
                        <p className="mt-1 text-[10px] text-slate-400 dark:text-white/35">
                          En güçlü sinyaller: {contributors.map((item) => `${textValue(item.feature) || 'özellik'} (${formatNumber(numberValue(item.robust_deviation, item.robustDeviation), 2)})`).join(' · ')}
                        </p>
                      )}
                      {Object.keys(monetaryImpact).length > 0 && (
                        <p className="mt-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                          Tahmini parasal sapma: {textValue(monetaryImpact.target) || 'parasal alan'} için {formatNumber(numberValue(monetaryImpact.delta_from_reference, monetaryImpact.deltaFromReference), 2)} (medyan referansına göre; doğrulanmış finansal kayıp değildir)
                        </p>
                      )}
                      {dimensionContext.length > 0 && (
                        <p className="mt-1 text-[10px] text-slate-400 dark:text-white/35">
                          İlişkisel boyut bağlamı: {dimensionContext.map((item) => `${textValue(item.dimension) || 'boyut'}=${textValue(item.value) || '—'} (${formatNumber(numberValue(item.group_vs_overall_delta, item.groupVsOverallDelta), 2)})`).join(' · ')}; nedensel veya toplamsal katkı değildir.
                        </p>
                      )}
                      {/*
                        Anomali GUN duzeyinde tespit edilir, duzeltme SATIR
                        duzeyinde yapilir. Kullanici hangi kaydin gunu
                        goturdugunu goremezse elinde yalnizca bir uyari kalir.
                        Bu panel yalnizca etiketi bir tarih olan (zaman serisi)
                        anomalilerde acilir.
                      */}
                      {/^\d{4}-\d{2}-\d{2}$/.test(textValue(anomaly.label, anomaly.row, anomaly.name) || '') && (
                        <AnomalyRowExclusion
                          date={textValue(anomaly.label, anomaly.row, anomaly.name) as string}
                          onChanged={() => { void runAnalysis(); }}
                        />
                      )}
                    </div>
                  );
                })}
                {result.anomalies.length === 0 && <p className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-400 dark:border-white/10 dark:text-white/35">Normalden farklı görünen bir kayıt bulunmadı.</p>}
              </div>
            </section>

            <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-white/10 dark:bg-white/5">
              <h3 className="flex items-center gap-2 text-sm font-bold text-slate-900 dark:text-white"><Users className="h-4 w-4 text-cyan-500" /> Benzer Kayıt Grupları</h3>
              <p className="mt-1 text-[10px] text-slate-400 dark:text-white/35">Birbirine benzeyen {result.segments.length} grup bulundu</p>
              <div className="mt-4 space-y-2">
                {result.segments.slice(0, 6).map((segment, index) => {
                  const averages = isRecord(segment.averages) ? segment.averages : {};
                  const differentiators = listOfRecords(segment.top_differentiators ?? segment.topDifferentiators);
                  const characteristicSummary = differentiators.slice(0, 2).map((item) => {
                    const effect = numberValue(item.robust_effect, item.robustEffect) || 0;
                    return `${textValue(item.feature) || 'özellik'}: ${effect >= 0 ? 'yüksek' : 'düşük'}`;
                  }).join(' · ');
                  const averageSummary = characteristicSummary || Object.entries(averages).slice(0, 2).map(([key, value]) => `${key}: ${formatNumber(numberValue(value))}`).join(' · ');
                  const segmentSharePercent = resolveSegmentSharePercent(
                    numberValue(segment.share),
                    numberValue(segment.count),
                    segmentTotalCount
                  );
                  return (
                    <div key={`${textValue(segment.label) || String(segment.segment ?? index)}-${index}`} className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2 text-xs dark:border-white/5 dark:bg-black/20">
                      <div className="flex items-center justify-between gap-3">
                        <span className="font-bold text-slate-700 dark:text-white/75">{textValue(segment.label, segment.name) || `Grup ${String(segment.segment ?? index + 1)}`}</span>
                        <strong className="text-cyan-600 dark:text-cyan-400">{numberValue(segment.count)?.toLocaleString('tr-TR') || '—'} kayıt · {segmentSharePercent === null ? '—' : `%${formatNumber(segmentSharePercent, 1)}`}</strong>
                      </div>
                      {averageSummary && <p className="mt-1 truncate text-[10px] text-slate-400 dark:text-white/35">{averageSummary}</p>}
                      {textValue(segment.recommended_action, segment.recommendedAction) && <p className="mt-1 text-[10px] text-slate-500 dark:text-white/45">Öneri: {textValue(segment.recommended_action, segment.recommendedAction)}</p>}
                    </div>
                  );
                })}
                {result.segments.length === 0 && <p className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-xs text-slate-400 dark:border-white/10 dark:text-white/35">Benzer özelliklere sahip bir kayıt grubu oluşturulamadı.</p>}
              </div>
            </section>
          </div>

        </>
      )}
    </div>
  );
}
