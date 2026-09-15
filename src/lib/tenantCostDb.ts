import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';

export type TenantCostType = 'ml_compute' | 'connector_call' | 'processing';

const envRate = (name: string, fallback: number): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export async function recordTenantCost(scope: string, input: {
  type: TenantCostType; quantity: number; unit: string; durationMs?: number; traceId?: string; metadata?: Record<string, unknown>;
}): Promise<void> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const quantity = Math.max(0, Number(input.quantity) || 0);
  const rateMicroUsd = input.type === 'ml_compute'
    ? envRate('ML_COMPUTE_COST_MICROUSD_PER_SECOND', 50)
    : input.type === 'connector_call'
      ? envRate('CONNECTOR_CALL_COST_MICROUSD', 10)
      : envRate('PROCESSING_COST_MICROUSD_PER_SECOND', 20);
  const billableQuantity = input.type === 'connector_call' ? quantity : Math.max(0, Number(input.durationMs) || 0) / 1_000;
  const costMicroUsd = Math.round(billableQuantity * rateMicroUsd);
  const metadata = JSON.stringify(input.metadata ?? {});
  if (metadata.length > 10_000) throw new Error('Maliyet olayı bağlamı çok büyük.');
  await database.tenantTransaction(organizationId, (transaction) => transaction.run(
    `INSERT INTO tenant_cost_events
     (id, organization_id, cost_type, quantity, unit, cost_microusd, duration_ms, trace_id, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [crypto.randomUUID(), organizationId, input.type, quantity, input.unit.slice(0, 40), costMicroUsd,
      Math.max(0, Number(input.durationMs) || 0), input.traceId?.slice(0, 100) ?? null, metadata]
  ));
}

export async function getTenantCostSummary(scope: string, periodStart?: string): Promise<Record<string, unknown>> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(scope);
  const startIso = periodStart && /^\d{4}-\d{2}-\d{2}/.test(periodStart)
    ? new Date(periodStart).toISOString()
    : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  return database.tenantTransaction(organizationId, async (transaction) => {
    // SQLite's CURRENT_TIMESTAMP uses a space while ISO strings use `T`;
    // comparing those as TEXT would silently omit every event in the month.
    const start = transaction.dialect === 'sqlite' ? startIso.replace('T', ' ').replace('Z', '') : startIso;
    const ai = await transaction.all<{ request_kind: string; input_tokens: number; output_tokens: number; cost: number }>(
      `SELECT request_kind, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_microusd) AS cost
       FROM ai_provider_usage WHERE organization_id = ? AND created_at >= ? GROUP BY request_kind`, [organizationId, start]
    );
    const events = await transaction.all<{ cost_type: string; quantity: number; duration: number; cost: number }>(
      `SELECT cost_type, SUM(quantity) AS quantity, SUM(duration_ms) AS duration, SUM(cost_microusd) AS cost
       FROM tenant_cost_events WHERE organization_id = ? AND created_at >= ? GROUP BY cost_type`, [organizationId, start]
    );
    const byteLength = transaction.dialect === 'postgres'
      ? (column: string) => `OCTET_LENGTH(${column})`
      : (column: string) => `LENGTH(CAST(${column} AS BLOB))`;
    const storage = await transaction.get<{ bytes: number }>(
      // `content_bytes` GERCEK (sifresiz) boyuttur. Sifreli blob uzunlugunu
      // olcmek, kullaniciyi sifreleme yuku icin faturalandirirdi. Eski
      // satirlarda kolon bos olabilir; o zaman olculen uzunluge duşulur.
      `SELECT COALESCE((SELECT SUM(COALESCE(content_bytes, ${byteLength('file_content')})) FROM user_datasets_v2 WHERE organization_id = ?), 0) +
              COALESCE((SELECT SUM(COALESCE(content_bytes, ${byteLength('content')})) FROM user_documents WHERE organization_id = ?), 0) AS bytes`,
      [organizationId, organizationId]
    );
    const org = await transaction.get<{ plan_key: string }>('SELECT plan_key FROM saas_organizations WHERE id = ?', [organizationId]);
    const storageBytes = Number(storage?.bytes ?? 0);
    const storageCost = Math.round(storageBytes / (1024 ** 3) * envRate('STORAGE_COST_MICROUSD_PER_GB_MONTH', 25_000));
    const aiBreakdown = Object.fromEntries(ai.map((row) => [row.request_kind, {
      inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens), costMicroUsd: Number(row.cost)
    }]));
    const eventBreakdown = Object.fromEntries(events.map((row) => [row.cost_type, {
      quantity: Number(row.quantity), durationMs: Number(row.duration), costMicroUsd: Number(row.cost)
    }]));
    const aiCost = ai.reduce((sum, row) => sum + Number(row.cost), 0);
    const operationalCost = events.reduce((sum, row) => sum + Number(row.cost), 0);
    const totalCostMicroUsd = aiCost + operationalCost + storageCost;
    const plan = org?.plan_key ?? 'starter';
    const revenueUsd = Number(process.env[`PLAN_MONTHLY_REVENUE_USD_${plan.toUpperCase()}`]);
    const revenueMicroUsd = Number.isFinite(revenueUsd) && revenueUsd >= 0 ? Math.round(revenueUsd * 1_000_000) : null;
    const grossMarginPct = revenueMicroUsd && revenueMicroUsd > 0
      ? Math.round((revenueMicroUsd - totalCostMicroUsd) / revenueMicroUsd * 10_000) / 100
      : null;
    return {
      periodStart: startIso, currency: 'USD', plan,
      llmAndEmbedding: aiBreakdown,
      operations: eventBreakdown,
      storage: { bytes: storageBytes, costMicroUsd: storageCost },
      totalCostMicroUsd,
      estimatedMonthlyRevenueMicroUsd: revenueMicroUsd,
      estimatedGrossMarginPct: grossMarginPct,
      assumptions: {
        mlComputeMicroUsdPerSecond: envRate('ML_COMPUTE_COST_MICROUSD_PER_SECOND', 50),
        connectorCallMicroUsd: envRate('CONNECTOR_CALL_COST_MICROUSD', 10),
        processingMicroUsdPerSecond: envRate('PROCESSING_COST_MICROUSD_PER_SECOND', 20),
        storageMicroUsdPerGbMonth: envRate('STORAGE_COST_MICROUSD_PER_GB_MONTH', 25_000)
      },
      limitations: revenueMicroUsd === null || revenueMicroUsd <= 0
        ? ['Pozitif plan geliri yapılandırılmadığı için gross margin hesaplanmadı.']
        : []
    };
  });
}
