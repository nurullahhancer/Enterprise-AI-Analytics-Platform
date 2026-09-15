import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';

export interface AnalysisTraceInput {
  traceId: string;
  eventType: string;
  datasetIds?: number[];
  model?: Record<string, unknown>;
  prompt?: Record<string, unknown>;
  query?: Record<string, unknown>;
  calculation?: Record<string, unknown>;
  sources?: Array<Record<string, unknown> | string>;
  durationMs?: number;
  status?: 'success' | 'failure' | 'partial';
}

function safeJson(value: unknown, max: number): string {
  const json = JSON.stringify(value ?? (Array.isArray(value) ? [] : {}));
  if (json.length > max) throw new Error('Analiz iz bağlamı izin verilen boyutu aşıyor.');
  return json;
}

export async function recordAnalysisTrace(scope: string, input: AnalysisTraceInput): Promise<void> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(input.traceId)) throw new Error('Analiz iz kimliği geçersiz.');
  if (!/^[a-z0-9_.-]{1,80}$/i.test(input.eventType)) throw new Error('Analiz iz olay türü geçersiz.');
  await database.tenantTransaction(organizationId, (transaction) => transaction.run(
    `INSERT INTO analysis_trace_events
     (id, organization_id, trace_id, event_type, dataset_ids_json, model_json, prompt_json, query_json,
      calculation_json, sources_json, duration_ms, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [crypto.randomUUID(), organizationId, input.traceId, input.eventType,
      safeJson(input.datasetIds ?? [], 4_000), safeJson(input.model ?? {}, 20_000), safeJson(input.prompt ?? {}, 20_000),
      safeJson(input.query ?? {}, 40_000), safeJson(input.calculation ?? {}, 40_000), safeJson(input.sources ?? [], 20_000),
      Math.max(0, Number(input.durationMs) || 0), input.status ?? 'success']
  ));
}

export async function getAnalysisTrace(scope: string, traceId: string): Promise<Array<Record<string, unknown>>> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  if (!/^[A-Za-z0-9._:-]{8,100}$/.test(traceId)) return [];
  const rows = await database.tenantTransaction(organizationId, (transaction) => transaction.all<Record<string, unknown>>(
    'SELECT * FROM analysis_trace_events WHERE organization_id = ? AND trace_id = ? ORDER BY created_at, id',
    [organizationId, traceId]
  ));
  return rows.map((row) => {
    const parsed = { ...row };
    for (const key of ['dataset_ids_json', 'model_json', 'prompt_json', 'query_json', 'calculation_json', 'sources_json']) {
      try { parsed[key.replace('_json', '')] = JSON.parse(String(row[key] ?? 'null')); } catch { parsed[key.replace('_json', '')] = null; }
      delete parsed[key];
    }
    delete parsed.organization_id;
    return parsed;
  });
}
