/**
 * ML SERVISI ISTEMCISI.
 *
 * NEDEN AYRI MODUL: `MlServiceError` ve `analyzeWithFastApi` onceden
 * `src/server/routes/ml.ts` icinde tanimliydi. Analiz cekirdegi rotadan
 * ayrilinca (bkz. `analysisRunner.ts`) bu iki parca da rotadan bagimsiz hale
 * gelmeliydi; aksi halde worker, bir HTTP rota dosyasini ithal etmek zorunda
 * kalirdi ve Express uygulamasi worker surecinde de kurulurdu.
 *
 * Davranis DEGISMEDI; kod oldugu gibi tasindi.
 */

import { CombinedDataset } from '../datasets/combined';
import { parseCsv } from './parser';
import logger from '../../lib/logger';

export class MlServiceError extends Error {
  constructor(
    public readonly serviceStatus: number,
    message: string
  ) {
    super(message);
    this.name = 'MlServiceError';
  }
}

function csvToRows(content: string): Record<string, string>[] {
  const rows = parseCsv(content);
  const headers = rows[0] ?? [];
  if (headers.length === 0) return [];

  return rows.slice(1).map((row) =>
    Object.fromEntries(headers.map((header, index) => [header, row[index] ?? '']))
  );
}

export async function analyzeWithFastApi(
  tenantId: string,
  dataset: CombinedDataset,
  body: Record<string, unknown> | undefined
) {
  const mlServiceUrl = (process.env.ML_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, '');
  const internalApiKey = process.env.ML_INTERNAL_API_KEY?.trim() || '';
  if (internalApiKey.length < 32) {
    throw new MlServiceError(503, 'ML servisi kimlik doğrulaması güvenli biçimde yapılandırılmamış.');
  }
  const timeoutValue = Number(process.env.ML_JOB_TIMEOUT_MS || 60_000);
  const timeoutMs = Number.isFinite(timeoutValue) ? Math.max(5_000, Math.min(timeoutValue, 10 * 60_000)) : 60_000;
  const rows = csvToRows(dataset.file_content);
  const response = await fetch(`${mlServiceUrl}/analyze`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Tenant-Id': tenantId,
      'X-Internal-Api-Key': internalApiKey
    },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      rows,
      target_column: body?.target_column ?? body?.targetColumn ?? null,
      periods: body?.periods ?? 3
    })
  });

  if (!response.ok) {
    await response.body?.cancel();
    logger.error('FastAPI /analyze başarısız.', {
      status: response.status,
      rowCount: rows.length,
      columnCount: Object.keys(rows[0] || {}).length
    });
    const message = response.status === 422
      ? 'ML servisi analiz verisini doğrulayamadı. Veri boyutu veya kolon biçimi desteklenen sınırları aşıyor.'
      : 'ML servisi analizi tamamlayamadı.';
    throw new MlServiceError(response.status, message);
  }

  const maxResponseBytes = 5 * 1024 * 1024;
  const advertisedLength = Number(response.headers.get('content-length') || 0);
  if (advertisedLength > maxResponseBytes) {
    await response.body?.cancel();
    throw new Error('ML servisi izin verilen boyuttan büyük yanıt döndürdü.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('ML servisi boş yanıt döndürdü.');
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxResponseBytes) {
      await reader.cancel();
      throw new Error('ML servisi izin verilen boyuttan büyük yanıt döndürdü.');
    }
    chunks.push(value);
  }
  const responseText = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(responseText);
  } catch {
    throw new Error('ML servisi geçersiz JSON döndürdü.');
  }
  if (!data || typeof data !== 'object' || typeof data.dataset_type !== 'string' || !Array.isArray(data.feature_columns)) {
    throw new Error('ML servisi beklenmeyen bir yanıt şeması döndürdü.');
  }
  return {
    ...data,
    datasetIds: dataset.datasetIds,
    datasetCount: dataset.dataset_count,
    datasetFilename: dataset.filename,
    sourceFilenames: dataset.filenames
  };
}
