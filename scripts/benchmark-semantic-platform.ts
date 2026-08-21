import { performance } from 'node:perf_hooks';
import { buildDatasetProfile } from '../src/server/intelligence/profiler';
import { buildSemanticColumnMapping } from '../src/server/intelligence/semanticMapper';
import { detectCapabilities, detectDatasetSubtype } from '../src/server/intelligence/capabilityEngine';
import { buildDynamicResultsConfig } from '../src/server/intelligence/resultsEngine';

interface Scenario { rows: number; columns: number; label: string }

const scenarios: Scenario[] = [
  { rows: 10_000, columns: 10, label: '10 columns / 10k rows' },
  { rows: 100_000, columns: 40, label: '40 columns / 100k rows' }
];

function createSalesCsv(rows: number, columns: number): string {
  const core = ['order_id', 'order_date', 'sku', 'product', 'quantity', 'unit_price', 'total_amount', 'customer_id'];
  const extra = Array.from({ length: Math.max(0, columns - core.length) }, (_, index) => `dimension_${index + 1}`);
  const headers = [...core, ...extra].slice(0, columns);
  const lines = new Array<string>(rows + 1);
  lines[0] = headers.join(',');
  for (let index = 0; index < rows; index += 1) {
    const quantity = index % 5 + 1;
    const price = index % 50 + 10;
    const values = [
      `O-${Math.floor(index / 3)}`, `2026-${String(index % 12 + 1).padStart(2, '0')}-${String(index % 28 + 1).padStart(2, '0')}`,
      `SKU-${index % 500}`, `Product-${index % 500}`, String(quantity), String(price), String(quantity * price), `C-${index % 2_000}`,
      ...extra.map((_, extraIndex) => `V${extraIndex}-${index % 7}`)
    ];
    lines[index + 1] = values.slice(0, columns).join(',');
  }
  return lines.join('\n');
}

for (const scenario of scenarios) {
  const before = process.memoryUsage().rss;
  const csv = createSalesCsv(scenario.rows, scenario.columns);
  const profileStarted = performance.now();
  const profile = buildDatasetProfile(csv, 'benchmark.csv');
  const profilingMs = performance.now() - profileStarted;
  const mappingStarted = performance.now();
  const mapping = buildSemanticColumnMapping(profile, 'sales');
  mapping.datasetSubtype = detectDatasetSubtype(mapping);
  const capabilities = detectCapabilities(mapping);
  const mappingMs = performance.now() - mappingStarted;
  const resultsStarted = performance.now();
  const results = buildDynamicResultsConfig(mapping, capabilities);
  const resultsMs = performance.now() - resultsStarted;
  const after = process.memoryUsage().rss;
  console.log(JSON.stringify({
    scenario: scenario.label,
    profilingMs: Math.round(profilingMs * 100) / 100,
    mappingMs: Math.round(mappingMs * 100) / 100,
    llmMs: 0,
    resultsMs: Math.round(resultsMs * 100) / 100,
    totalMs: Math.round((profilingMs + mappingMs + resultsMs) * 100) / 100,
    rssDeltaMb: Math.round((after - before) / 1024 / 1024 * 100) / 100,
    mappedFields: mapping.fields.filter((field) => field.status === 'mapped').length,
    widgets: results.widgets.length
  }));
}

console.log(JSON.stringify({
  scenario: '100 columns / 1M rows',
  status: 'REJECTED_BY_UPLOAD_CONTRACT',
  reason: 'MAX_DATASET_ROWS defaults to 250000; one-million-row files require the planned streaming/background ingestion path.'
}));
