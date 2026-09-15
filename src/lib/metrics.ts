import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

let activeRequests = 0;
const requests = new Map<string, { count: number; durationSeconds: number }>();
const aiUsage = new Map<string, { requests: number; inputTokens: number; outputTokens: number; costMicroUsd: number }>();
const mlRequests = { total: 0, errors: 0, durationSeconds: 0 };
const operations = new Map<string, { total: number; errors: number; durationSeconds: number }>();
const gauges = new Map<string, number>();
const observations = new Map<string, { count: number; sum: number; min: number; max: number }>();
const featureUsage = new Map<string, number>();
const semanticMetrics = {
  datasets: 0, accepted: 0, reviews: 0, conflicts: 0, mappingDurationSeconds: 0,
  llmFallbacks: 0, llmDurationSeconds: 0, corrections: 0, unsupportedCapabilities: 0,
  resultsDurationSeconds: 0
};

export function recordSemanticAnalysis(input: {
  accepted: number; reviews: number; conflicts: number; unsupportedCapabilities: number;
  mappingDurationMs: number; resultsDurationMs: number;
}): void {
  semanticMetrics.datasets += 1;
  semanticMetrics.accepted += input.accepted;
  semanticMetrics.reviews += input.reviews;
  semanticMetrics.conflicts += input.conflicts;
  semanticMetrics.unsupportedCapabilities += input.unsupportedCapabilities;
  semanticMetrics.mappingDurationSeconds += Math.max(0, input.mappingDurationMs) / 1000;
  semanticMetrics.resultsDurationSeconds += Math.max(0, input.resultsDurationMs) / 1000;
}

export function recordSemanticLlmFallback(durationMs: number): void {
  semanticMetrics.llmFallbacks += 1;
  semanticMetrics.llmDurationSeconds += Math.max(0, durationMs) / 1000;
}

export function recordSemanticCorrection(): void {
  semanticMetrics.corrections += 1;
}

export function recordAiMetrics(
  provider: string,
  usage: { inputTokens: number; outputTokens: number; costMicroUsd: number }
): void {
  const safeProvider = /^[A-Za-z0-9_-]{1,30}$/.test(provider) ? provider : 'unknown';
  const current = aiUsage.get(safeProvider) || { requests: 0, inputTokens: 0, outputTokens: 0, costMicroUsd: 0 };
  current.requests += 1;
  current.inputTokens += Math.max(0, usage.inputTokens);
  current.outputTokens += Math.max(0, usage.outputTokens);
  current.costMicroUsd += Math.max(0, usage.costMicroUsd);
  aiUsage.set(safeProvider, current);
}

const safeMetricName = (value: string): string => /^[a-z][a-z0-9_]{0,60}$/.test(value) ? value : 'unknown';

export function recordOperation(kind: string, durationMs: number, success = true): void {
  const key = safeMetricName(kind);
  const current = operations.get(key) ?? { total: 0, errors: 0, durationSeconds: 0 };
  current.total += 1;
  if (!success) current.errors += 1;
  current.durationSeconds += Math.max(0, durationMs) / 1_000;
  operations.set(key, current);
}

export function setOperationalGauge(kind: string, value: number): void {
  if (Number.isFinite(value)) gauges.set(safeMetricName(kind), value);
}

export function recordObservation(kind: string, value: number): void {
  if (!Number.isFinite(value)) return;
  const key = safeMetricName(kind);
  const current = observations.get(key) ?? { count: 0, sum: 0, min: value, max: value };
  current.count += 1; current.sum += value; current.min = Math.min(current.min, value); current.max = Math.max(current.max, value);
  observations.set(key, current);
}

export function recordFeatureUsage(feature: string): void {
  const key = safeMetricName(feature);
  featureUsage.set(key, (featureUsage.get(key) ?? 0) + 1);
}

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/internal/metrics') return next();
  const started = process.hrtime.bigint();
  activeRequests += 1;
  let recorded = false;
  const record = () => {
    if (recorded) return;
    recorded = true;
    activeRequests = Math.max(0, activeRequests - 1);
    const durationSeconds = Number(process.hrtime.bigint() - started) / 1_000_000_000;
    const statusClass = `${Math.floor(res.statusCode / 100)}xx`;
    const key = `${req.method}:${statusClass}`;
    const current = requests.get(key) || { count: 0, durationSeconds: 0 };
    current.count += 1;
    current.durationSeconds += durationSeconds;
    requests.set(key, current);
    if (req.path.startsWith('/api/ml/')) {
      mlRequests.total += 1;
      mlRequests.durationSeconds += durationSeconds;
      if (res.statusCode >= 500) mlRequests.errors += 1;
    }
  };
  res.once('finish', record);
  res.once('close', record);
  next();
}

function tokenMatches(req: Request): boolean {
  const expected = process.env.METRICS_TOKEN?.trim();
  if (!expected) return process.env.NODE_ENV !== 'production';
  const supplied = String(req.headers['x-metrics-token'] || '').trim();
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function renderMetrics(req: Request, res: Response): void {
  if (!tokenMatches(req)) {
    res.status(404).end();
    return;
  }
  const memory = process.memoryUsage();
  const lines = [
    '# HELP reai_http_active_requests Current in-flight HTTP requests.',
    '# TYPE reai_http_active_requests gauge',
    `reai_http_active_requests ${activeRequests}`,
    '# HELP reai_process_uptime_seconds Node.js process uptime.',
    '# TYPE reai_process_uptime_seconds gauge',
    `reai_process_uptime_seconds ${process.uptime().toFixed(3)}`,
    '# HELP reai_process_resident_memory_bytes Resident memory size.',
    '# TYPE reai_process_resident_memory_bytes gauge',
    `reai_process_resident_memory_bytes ${memory.rss}`,
    '# HELP reai_ml_requests_total ML API requests.',
    '# TYPE reai_ml_requests_total counter',
    `reai_ml_requests_total ${mlRequests.total}`,
    '# HELP reai_ml_errors_total ML API server errors.',
    '# TYPE reai_ml_errors_total counter',
    `reai_ml_errors_total ${mlRequests.errors}`,
    '# HELP reai_ml_request_duration_seconds_sum Cumulative ML API latency.',
    '# TYPE reai_ml_request_duration_seconds_sum counter',
    `reai_ml_request_duration_seconds_sum ${mlRequests.durationSeconds.toFixed(6)}`,
    '# HELP reai_semantic_datasets_total Dataset mappings completed.',
    '# TYPE reai_semantic_datasets_total counter',
    `reai_semantic_datasets_total ${semanticMetrics.datasets}`,
    `reai_semantic_mapping_accepted_total ${semanticMetrics.accepted}`,
    `reai_semantic_mapping_review_total ${semanticMetrics.reviews}`,
    `reai_semantic_mapping_conflict_total ${semanticMetrics.conflicts}`,
    `reai_semantic_mapping_duration_seconds_sum ${semanticMetrics.mappingDurationSeconds.toFixed(6)}`,
    `reai_semantic_llm_fallback_total ${semanticMetrics.llmFallbacks}`,
    `reai_semantic_llm_duration_seconds_sum ${semanticMetrics.llmDurationSeconds.toFixed(6)}`,
    `reai_semantic_user_correction_total ${semanticMetrics.corrections}`,
    `reai_semantic_unsupported_capability_total ${semanticMetrics.unsupportedCapabilities}`,
    `reai_results_generation_duration_seconds_sum ${semanticMetrics.resultsDurationSeconds.toFixed(6)}`,
    '# HELP reai_http_requests_total HTTP requests grouped by method and status class.',
    '# TYPE reai_http_requests_total counter',
  ];
  for (const [key, value] of [...requests.entries()].sort()) {
    const [method, statusClass] = key.split(':');
    lines.push(`reai_http_requests_total{method="${method}",status_class="${statusClass}"} ${value.count}`);
    lines.push(`reai_http_request_duration_seconds_sum{method="${method}",status_class="${statusClass}"} ${value.durationSeconds.toFixed(6)}`);
    lines.push(`reai_http_request_duration_seconds_count{method="${method}",status_class="${statusClass}"} ${value.count}`);
  }
  lines.push('# HELP reai_llm_requests_total Completed external LLM requests.');
  lines.push('# TYPE reai_llm_requests_total counter');
  for (const [provider, value] of [...aiUsage.entries()].sort()) {
    lines.push(`reai_llm_requests_total{provider="${provider}"} ${value.requests}`);
    lines.push(`reai_llm_input_tokens_total{provider="${provider}"} ${value.inputTokens}`);
    lines.push(`reai_llm_output_tokens_total{provider="${provider}"} ${value.outputTokens}`);
    lines.push(`reai_llm_cost_microusd_total{provider="${provider}"} ${value.costMicroUsd}`);
  }
  for (const [kind, value] of [...operations.entries()].sort()) {
    lines.push(`reai_operation_total{kind="${kind}"} ${value.total}`);
    lines.push(`reai_operation_errors_total{kind="${kind}"} ${value.errors}`);
    lines.push(`reai_operation_duration_seconds_sum{kind="${kind}"} ${value.durationSeconds.toFixed(6)}`);
    lines.push(`reai_operation_duration_seconds_count{kind="${kind}"} ${value.total}`);
  }
  for (const [kind, value] of [...gauges.entries()].sort()) lines.push(`reai_operational_gauge{kind="${kind}"} ${value}`);
  for (const [kind, value] of [...observations.entries()].sort()) {
    lines.push(`reai_observation_sum{kind="${kind}"} ${value.sum}`);
    lines.push(`reai_observation_count{kind="${kind}"} ${value.count}`);
    lines.push(`reai_observation_min{kind="${kind}"} ${value.min}`);
    lines.push(`reai_observation_max{kind="${kind}"} ${value.max}`);
  }
  for (const [feature, total] of [...featureUsage.entries()].sort()) lines.push(`reai_feature_usage_total{feature="${feature}"} ${total}`);
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(`${lines.join('\n')}\n`);
}
