import crypto from 'node:crypto';
import { csvCell } from '../datasets/normalize';
import { parseCsv } from '../ml/parser';

export interface IncrementalCsvMergeResult {
  csv: string;
  rowCount: number;
  columnCount: number;
  schemaHash: string;
  schemaChanged: boolean;
}

function schemaHash(headers: string[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(headers)).digest('hex');
}

function table(csv: string, label: string): { headers: string[]; rows: string[][] } | null {
  if (!csv.trim()) return null;
  const parsed = parseCsv(csv, ',');
  if (parsed.length === 0 || parsed[0].length === 0) throw new Error(`${label} CSV başlığı bulunamadı.`);
  const headers = parsed[0];
  if (headers.some((header) => !header)) throw new Error(`${label} CSV boş kolon adı içeriyor.`);
  if (new Set(headers).size !== headers.length) throw new Error(`${label} CSV yinelenen kolon adı içeriyor.`);
  const rows = parsed.slice(1);
  if (rows.some((row) => row.length !== headers.length)) throw new Error(`${label} CSV kolon sayısı tutarsız.`);
  return { headers, rows };
}

/**
 * Bir incremental sayfayı mevcut snapshot ile birincil anahtar üzerinden
 * birleştirir. Mevcut sıra korunur, aynı anahtarın yeni hali eski satırın
 * yerini alır ve gerçekten yeni anahtarlar sona eklenir. Bu özellik aynı
 * sayfanın yeniden işlenmesini idempotent yapar.
 */
export function mergeIncrementalCsv(
  existingCsv: string | null | undefined,
  incomingCsv: string,
  uniqueKey: string
): IncrementalCsvMergeResult {
  const existing = table(existingCsv || '', 'Mevcut');
  const incoming = table(incomingCsv, 'Yeni');
  if (!existing && !incoming) throw new Error('Incremental senkron için mevcut veya yeni veri bulunamadı.');

  const headers = [...(existing?.headers || [])];
  for (const header of incoming?.headers || []) if (!headers.includes(header)) headers.push(header);
  if (!headers.includes(uniqueKey)) throw new Error(`Incremental benzersiz anahtar kolonu bulunamadı: ${uniqueKey}`);

  const keyed = new Map<string, Record<string, string>>();
  const ingest = (source: { headers: string[]; rows: string[][] } | null, label: string) => {
    if (!source) return;
    const keyIndex = source.headers.indexOf(uniqueKey);
    if (keyIndex < 0) throw new Error(`${label} veride benzersiz anahtar kolonu bulunamadı: ${uniqueKey}`);
    for (const row of source.rows) {
      const key = row[keyIndex]?.trim();
      if (!key) throw new Error(`${label} veride boş incremental benzersiz anahtar bulundu.`);
      keyed.set(key, Object.fromEntries(source.headers.map((header, index) => [header, row[index] ?? ''])));
    }
  };
  ingest(existing, 'Mevcut');
  ingest(incoming, 'Yeni');

  const csv = [
    headers.map(csvCell).join(','),
    ...[...keyed.values()].map((record) => headers.map((header) => csvCell(record[header] ?? '')).join(','))
  ].join('\n');
  const previousHash = existing ? schemaHash(existing.headers) : null;
  const currentHash = schemaHash(headers);
  return {
    csv,
    rowCount: keyed.size,
    columnCount: headers.length,
    schemaHash: currentHash,
    schemaChanged: previousHash !== null && previousHash !== currentHash
  };
}

