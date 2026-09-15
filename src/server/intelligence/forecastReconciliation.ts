import { getLatestAnalysisRun } from '../../lib/analysisDb';
import { listForecastActuals } from '../../lib/forecastActualsDb';
import { evaluateAndStoreDrift, type DriftResult } from './drift';

/**
 * Gerçekleşen dönem (ground truth arrival) ile kayıtlı forecast noktalarını
 * eşleştirir. Sadece GERÇEKTEN gelmiş dönemler üzerinden MAE/SMAPE hesaplar;
 * eksik dönemler tahmin edilmez, "matchedCount < periods" durumu sonuçta
 * açıkça bildirilir. Hesaplanan realized hata, mevcut drift motoruna
 * 'forecast' türünde beslenir; böylece gerçekleşen dönem mutabakatı,
 * yalnız backtest'e dayanan model drift sinyalinin yerine geçmez, ona
 * eklenir.
 */

/**
 * Mutabakat tablosunun tek satırı: bir dönem için tahmin, gerçekleşen ve fark.
 *
 * Hata İŞARETLİ tutulur. Sürekli yüksek tahmin etmekle rastgele sapmak farklı
 * şeylerdir ve mutabakat tablosunun asıl işi bu ayrımı göstermektir: mutlak
 * değere çevirmek, sistematik yanlılığı gürültüye benzetir.
 */
export interface ForecastReconciliationRow {
  periodIndex: number;
  predicted: number;
  actual: number;
  /** gerçekleşen − tahmin. Pozitif = model DÜŞÜK tahmin etmiş. */
  error: number;
  /** Payda sıfıra yakınsa null; sıfıra bölüp sonsuz üretmeyiz. */
  percentError: number | null;
}

export interface ForecastReconciliation {
  subjectKey: string;
  analysisRunId: string | null;
  targetColumn: string;
  matchedPeriods: number[];
  missingActualPeriods: number[];
  /** Dönem bazlı karşılaştırma; ekrandaki tablo bunu gösterir. */
  rows: ForecastReconciliationRow[];
  mae: number | null;
  smapePct: number | null;
  /**
   * Ortalama İŞARETLİ hata. Sıfırdan belirgin şekilde uzaksa model sistematik
   * olarak bir yöne sapıyor demektir — MAE bunu göstermez, çünkü işareti yok.
   */
  bias: number | null;
  drift: DriftResult | null;
  limitations: string[];
}

interface ForecastPoint { row?: unknown; predicted?: unknown }

function extractForecastPoints(result: Record<string, unknown>): Array<{ periodIndex: number; predicted: number }> {
  const forecast = result.forecast as Record<string, unknown> | null | undefined;
  const data = forecast?.data as unknown;
  if (!Array.isArray(data)) return [];
  const points: Array<{ periodIndex: number; predicted: number }> = [];
  for (const item of data as ForecastPoint[]) {
    const match = typeof item?.row === 'string' ? /^T\+(\d{1,2})$/.exec(item.row) : null;
    const predicted = Number(item?.predicted);
    if (!match || !Number.isFinite(predicted)) continue;
    const periodIndex = Number(match[1]);
    if (periodIndex >= 1 && periodIndex <= 12) points.push({ periodIndex, predicted });
  }
  return points.sort((a, b) => a.periodIndex - b.periodIndex);
}

export async function reconcileForecastWithArrivedActuals(scope: string): Promise<ForecastReconciliation> {
  const run = await getLatestAnalysisRun(scope);
  const limitations: string[] = [];
  if (!run) {
    return {
      subjectKey: 'forecast:none', analysisRunId: null, targetColumn: '',
      matchedPeriods: [], missingActualPeriods: [], rows: [], mae: null, smapePct: null,
      bias: null, drift: null, limitations: ['Mutabakat için kayıtlı bir analiz koşusu yok.']
    };
  }
  const datasetId = run.datasetIds[0] ?? 0;
  const targetColumn = run.targetColumn ?? '';
  const points = extractForecastPoints(run.result);
  if (points.length === 0 || !targetColumn) {
    return {
      subjectKey: `forecast:${datasetId}:${targetColumn}`, analysisRunId: run.id, targetColumn,
      matchedPeriods: [], missingActualPeriods: [], rows: [], mae: null, smapePct: null,
      bias: null, drift: null, limitations: ['Son analiz koşusunda karşılaştırılabilir bir nokta forecast yok.']
    };
  }

  const actuals = await listForecastActuals(scope, datasetId, targetColumn);
  const byPeriod = new Map(actuals.map((actual) => [actual.periodIndex, actual.value]));
  const matched = points.filter((point) => byPeriod.has(point.periodIndex));
  const missingActualPeriods = points.filter((point) => !byPeriod.has(point.periodIndex)).map((point) => point.periodIndex);
  if (missingActualPeriods.length > 0) limitations.push(`Dönem T+${Math.min(...missingActualPeriods)}–T+${Math.max(...missingActualPeriods)} arasından ${missingActualPeriods.length} dönem için gerçekleşen değer gelmedi; bu dönemler uydurulmadı.`);

  const rows: ForecastReconciliationRow[] = matched.map((point) => {
    const actual = Number(byPeriod.get(point.periodIndex));
    const denominator = Math.abs(actual);
    return {
      periodIndex: point.periodIndex,
      predicted: point.predicted,
      actual,
      error: Math.round((actual - point.predicted) * 10_000) / 10_000,
      percentError: denominator > 1e-9
        ? Math.round(((actual - point.predicted) / denominator) * 10_000) / 100
        : null
    };
  });

  let mae: number | null = null;
  let smapePct: number | null = null;
  let bias: number | null = null;
  if (matched.length > 0) {
    bias = Math.round((rows.reduce((sum, row) => sum + row.error, 0) / rows.length) * 10_000) / 10_000;
    const errors = matched.map((point) => Math.abs(Number(byPeriod.get(point.periodIndex)) - point.predicted));
    mae = Math.round(errors.reduce((sum, value) => sum + value, 0) / errors.length * 10_000) / 10_000;
    const smapeParts = matched
      .map((point) => ({ actual: Number(byPeriod.get(point.periodIndex)), predicted: point.predicted }))
      .filter((pair) => Math.abs(pair.actual) + Math.abs(pair.predicted) > 0)
      .map((pair) => Math.abs(pair.actual - pair.predicted) / ((Math.abs(pair.actual) + Math.abs(pair.predicted)) / 2));
    if (smapeParts.length > 0) smapePct = Math.round(smapeParts.reduce((sum, value) => sum + value, 0) / smapeParts.length * 10_000) / 100;
  } else {
    limitations.push('Hiçbir dönem için gerçekleşen değer gelmedi; hata metriği hesaplanmadı.');
  }

  // Realized hata drift motoruna model-metadata sinyali olarak beslenir:
  // önceki snapshot'taki realized SMAPE ile kıyaslanır; sıfır uydurulmaz,
  // eşleşme yoksa drift snapshot'ı da güncellenmez.
  let drift: DriftResult | null = null;
  if (smapePct !== null && mae !== null) {
    drift = await evaluateAndStoreDrift(scope, `forecast:${datasetId}:${targetColumn}`, 'forecast', {
      version: 1,
      rowCount: matched.length,
      features: {},
      metadata: { realized_smape_pct: smapePct, realized_mae: mae }
    });
  }

  return {
    subjectKey: `forecast:${datasetId}:${targetColumn}`,
    analysisRunId: run.id,
    targetColumn,
    matchedPeriods: matched.map((point) => point.periodIndex),
    missingActualPeriods,
    rows,
    mae,
    smapePct,
    bias,
    drift,
    limitations
  };
}
