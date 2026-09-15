import crypto from 'node:crypto';
import {
  columnToDates,
  columnToNumbers,
  formatDateOnly,
  normalizeLabel,
  parseCsvShared
} from './parser';

export interface MonetaryAnomalyContributor {
  value: string;
  observed: number;
  expected: number;
  delta: number;
  contributionPct: number | null;
}

export interface MonetaryAnomalyExplanation {
  date: string;
  targetColumn: string;
  observed: number;
  expected: number;
  expectedRange: { lower: number; upper: number };
  deviation: number;
  deviationPct: number | null;
  score: number;
  breakdowns: Array<{
    dimension: string;
    semantics: 'within_dimension_estimated_monetary_contribution_not_causal';
    contributors: MonetaryAnomalyContributor[];
  }>;
  confidence: number;
  evidence: string[];
  limitations: string[];
}

const round = (value: number): number => Math.round(value * 100) / 100;
const median = (values: number[]): number => {
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 0 ? (ordered[middle - 1] + ordered[middle]) / 2 : ordered[middle];
};

function privateDimensionValue(header: string, value: string): string {
  return /customer|musteri|client|account/.test(normalizeLabel(header))
    ? `Müşteri grubu ${crypto.createHash('sha256').update(value).digest('hex').slice(0, 10)}`
    : value.slice(0, 100);
}

export function explainTimeSeriesAnomalies(
  fileContent: string,
  requestedTarget?: string | null
): MonetaryAnomalyExplanation[] {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  if (body.length < 8) return [];
  const normalized = headers.map(normalizeLabel);
  const dateIndex = normalized.findIndex((header) => /(^| )(date|tarih|time|timestamp|gun)( |$)/.test(header));
  if (dateIndex < 0) return [];
  const targetIndex = requestedTarget && headers.includes(requestedTarget)
    ? headers.indexOf(requestedTarget)
    : normalized.findIndex((header) => /revenue|sales|ciro|gelir|amount|tutar|net satis/.test(header));
  if (targetIndex < 0) return [];
  const targetValues = columnToNumbers(body.map((row) => row[targetIndex] ?? ''));
  const dates = columnToDates(body.map((row) => row[dateIndex] ?? ''));
  const daily = new Map<string, number>();
  body.forEach((_row, index) => {
    const value = targetValues[index];
    const date = dates[index];
    if (value === null || !date) return;
    const key = formatDateOnly(date);
    daily.set(key, (daily.get(key) ?? 0) + value);
  });
  const orderedDays = [...daily.entries()].sort((left, right) => left[0].localeCompare(right[0]));
  if (orderedDays.length < 8) return [];
  const totals = orderedDays.map(([, value]) => value);
  const expected = median(totals);
  const mad = median(totals.map((value) => Math.abs(value - expected)));
  const dominantShare = totals.filter((value) => value === expected).length / totals.length;
  if (mad <= 0 && dominantShare < 0.7) return [];
  const robustSigma = mad > 0 ? mad / 0.6745 : 0;
  const lower = expected - 3.5 * robustSigma;
  const upper = expected + 3.5 * robustSigma;
  const anomalyDays = orderedDays
    .map(([date, observed]) => ({
      date,
      observed,
      score: mad > 0 ? Math.abs(0.6745 * (observed - expected) / mad) : observed === expected ? 0 : 999
    }))
    .filter((item) => item.score >= 3.5)
    .sort((left, right) => right.score - left.score)
    .slice(0, 12);

  const dimensionIndices = normalized.flatMap((header, index) => (
    index !== dateIndex && index !== targetIndex
      && /category|kategori|product|urun|channel|kanal|region|bolge|customer|musteri|segment/.test(header)
      ? [index] : []
  )).filter((index) => {
    const unique = new Set(body.map((row) => String(row[index] ?? '').trim()).filter(Boolean));
    return unique.size >= 2 && unique.size <= 500;
  }).slice(0, 8);

  return anomalyDays.map((anomaly) => {
    const deviation = anomaly.observed - expected;
    const breakdowns = dimensionIndices.flatMap((dimensionIndex) => {
      const byValueDay = new Map<string, Map<string, number>>();
      body.forEach((row, rowIndex) => {
        const value = targetValues[rowIndex];
        const date = dates[rowIndex];
        const dimensionValue = String(row[dimensionIndex] ?? '').trim();
        if (value === null || !date || !dimensionValue) return;
        const dateKey = formatDateOnly(date);
        const byDay = byValueDay.get(dimensionValue) ?? new Map<string, number>();
        byDay.set(dateKey, (byDay.get(dateKey) ?? 0) + value);
        byValueDay.set(dimensionValue, byDay);
      });
      const contributors = [...byValueDay.entries()].flatMap(([value, byDay]) => {
        const observed = byDay.get(anomaly.date) ?? 0;
        const historical = orderedDays
          .filter(([date]) => date !== anomaly.date)
          .map(([date]) => byDay.get(date) ?? 0);
        const dimensionExpected = historical.length > 0 ? median(historical) : 0;
        const delta = observed - dimensionExpected;
        return Math.abs(delta) > 0 ? [{
          value: privateDimensionValue(headers[dimensionIndex], value),
          observed: round(observed),
          expected: round(dimensionExpected),
          delta: round(delta),
          contributionPct: deviation === 0 ? null : round(delta / deviation * 100)
        }] : [];
      }).sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta)).slice(0, 5);
      return contributors.length > 0 ? [{
        dimension: headers[dimensionIndex],
        semantics: 'within_dimension_estimated_monetary_contribution_not_causal' as const,
        contributors
      }] : [];
    });
    const completeness = body.filter((_row, index) => targetValues[index] !== null && dates[index] !== null).length / body.length;
    const confidence = Math.min(0.9, 0.55 + Math.min(orderedDays.length / 100, 0.2) + completeness * 0.15);
    return {
      date: anomaly.date,
      targetColumn: headers[targetIndex],
      observed: round(anomaly.observed),
      expected: round(expected),
      expectedRange: { lower: round(lower), upper: round(upper) },
      deviation: round(deviation),
      deviationPct: expected === 0 ? null : round(deviation / Math.abs(expected) * 100),
      score: round(anomaly.score),
      breakdowns,
      confidence: Math.round(confidence * 100) / 100,
      evidence: [`${orderedDays.length} tarihsel dönem`, `Medyan/MAD beklenen aralığı`, `${headers[targetIndex]} deterministik toplamı`],
      limitations: [
        'Katkılar her boyut içinde ayrı hesaplanır; farklı boyutların tutarları birbiriyle toplanamaz.',
        'Sonuç nedensellik, hata veya suistimal kanıtı değildir; inceleme adayıdır.'
      ]
    };
  });
}
