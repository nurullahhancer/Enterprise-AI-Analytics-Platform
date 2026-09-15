import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';

/**
 * P2.4 kalan riski: gerçekleşen dönem değerlerini otomatik eşleştiren bir
 * dış "ground truth arrival" hattı yoktu; actual-vs-forecast sinyali yalnız
 * time-series backtest SMAPE/MAE üzerinden izleniyordu.
 *
 * Bu modül gerçekleşen değerlerin kaydını tutar. Mutabakat hesabı
 * forecastReconciliation'da yapılır; burada hiçbir hata metriği uydurulmaz.
 */

export interface ForecastActualInput {
  datasetId?: number | null;
  targetColumn: string;
  actuals: Array<{ periodIndex: number; value: number }>;
  source?: 'manual' | 'connector';
}

export interface ForecastActualRecord {
  periodIndex: number;
  value: number;
  source: string;
  createdAt: string;
}

const MAX_ACTUALS_PER_REQUEST = 24;

export interface ValidatedForecastActuals {
  datasetId: number;
  targetColumn: string;
  source: 'manual' | 'connector';
  actuals: Array<{ periodIndex: number; value: number }>;
}

export function validateForecastActuals(input: unknown): ValidatedForecastActuals {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Gerçekleşen değer gövdesi geçersiz.');
  const value = input as Record<string, unknown>;
  const targetColumn = String(value.targetColumn ?? '').trim().slice(0, 128);
  if (!targetColumn) throw new Error('Hedef kolon gereklidir.');
  const datasetId = Number.isInteger(Number(value.datasetId)) && Number(value.datasetId) > 0 ? Number(value.datasetId) : 0;
  const source = value.source === 'connector' ? 'connector' : 'manual';
  if (!Array.isArray(value.actuals) || value.actuals.length === 0) throw new Error('En az bir gerçekleşen değer gereklidir.');
  if (value.actuals.length > MAX_ACTUALS_PER_REQUEST) throw new Error('Tek istekte en fazla 24 gerçekleşen değer gönderilebilir.');
  const actuals = value.actuals.map((item) => {
    const entry = item as Record<string, unknown>;
    const periodIndex = Number(entry.periodIndex);
    const numeric = Number(entry.value);
    if (!Number.isInteger(periodIndex) || periodIndex < 1 || periodIndex > 12) throw new Error('Dönem indeksi 1-12 arasında olmalıdır.');
    if (!Number.isFinite(numeric)) throw new Error('Gerçekleşen değer sonlu bir sayı olmalıdır.');
    return { periodIndex, value: numeric };
  });
  return { datasetId, targetColumn, source, actuals };
}

export async function recordForecastActuals(scope: string, input: unknown): Promise<{ stored: number; datasetId: number; targetColumn: string }> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const validated = validateForecastActuals(input);
  await database.tenantTransaction(organizationId, async (transaction) => {
    for (const actual of validated.actuals) {
      await transaction.run(
        `INSERT INTO forecast_actuals
         (id, organization_id, dataset_id, target_column, period_index, actual_value, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (organization_id, dataset_id, target_column, period_index)
         DO UPDATE SET actual_value = excluded.actual_value, source = excluded.source, created_at = CURRENT_TIMESTAMP`,
        [crypto.randomUUID(), organizationId, validated.datasetId, validated.targetColumn, actual.periodIndex, actual.value, validated.source]
      );
    }
  });
  return { stored: validated.actuals.length, datasetId: validated.datasetId, targetColumn: validated.targetColumn };
}

export async function listForecastActuals(scope: string, datasetId: number, targetColumn: string): Promise<ForecastActualRecord[]> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const rows = await database.tenantTransaction(organizationId, (transaction) => transaction.all<{
    period_index: number; actual_value: number; source: string; created_at: string;
  }>(
    `SELECT period_index, actual_value, source, created_at FROM forecast_actuals
     WHERE organization_id = ? AND dataset_id = ? AND target_column = ?
     ORDER BY period_index ASC`,
    [organizationId, datasetId, targetColumn]
  ));
  return rows.map((row) => ({
    periodIndex: Number(row.period_index),
    value: Number(row.actual_value),
    source: row.source,
    createdAt: row.created_at
  }));
}
