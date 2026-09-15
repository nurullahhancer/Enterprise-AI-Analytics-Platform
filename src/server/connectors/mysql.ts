import dns from 'node:dns/promises';
import net from 'node:net';
import { createConnection, type ConnectionOptions, type FieldPacket } from 'mysql2/promise';
import { recordsToCsv, type NormalizedTabularData } from '../datasets/normalize';
import { validateReadOnlyQuery } from './postgres';

const DEFAULT_PORT = 3306;
const MAX_ROWS = 10_000;
const MAX_COLUMNS = 100;
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 20_000;

export interface MySqlConnectorConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  query: string;
  sslMode: 'require' | 'verify-full';
}

function boundedText(value: unknown, field: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength || /[\r\n\0]/.test(text)) throw new Error(`${field} alanı geçersiz.`);
  return text;
}

export function validateMySqlReadOnlyQuery(value: unknown): string {
  const query = validateReadOnlyQuery(value);
  if (/\b(into\s+(out|dump)file|load_file|sleep|benchmark|get_lock|release_lock)\b/i.test(query)) {
    throw new Error('MySQL konnektöründe dosya, gecikme veya kilit fonksiyonlarına izin verilmez.');
  }
  return query;
}

export function parseMySqlConnectorConfig(value: unknown): MySqlConnectorConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MySQL yapılandırması geçersiz.');
  const input = value as Record<string, unknown>;
  const host = boundedText(input.host, 'host', 253).toLowerCase();
  if (host === 'localhost' || host === 'mysql' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Bu MySQL hostuna güvenlik nedeniyle bağlanılamaz.');
  }
  const port = input.port === undefined || input.port === '' ? DEFAULT_PORT : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MySQL portu geçersiz.');
  return {
    host,
    port,
    database: boundedText(input.database, 'database', 128),
    username: boundedText(input.username, 'username', 128),
    password: boundedText(input.password, 'password', 512),
    query: validateMySqlReadOnlyQuery(input.query),
    sslMode: input.sslMode === 'verify-full' ? 'verify-full' : 'require'
  };
}

async function validateAllowedHost(host: string): Promise<void> {
  const allowed = new Set((process.env.SQL_CONNECTOR_ALLOWED_HOSTS || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean));
  if (allowed.size === 0 || !allowed.has(host)) throw new Error('Bu MySQL hostu sunucu izin listesinde değil.');
  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error('MySQL hostu çözümlenemedi.');
  const unsafe = addresses.some(({ address }) => {
    if (net.isIPv4(address)) {
      const [a, b] = address.split('.').map(Number);
      return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
    }
    const normalized = address.toLowerCase().split('%')[0];
    return normalized === '::' || normalized === '::1' || /^fe[89ab]/.test(normalized);
  });
  if (unsafe) throw new Error('MySQL hostu güvenli olmayan bir ağ adresine çözümleniyor.');
}

function connectionOptions(config: MySqlConnectorConfig): ConnectionOptions {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.username,
    password: config.password,
    connectTimeout: CONNECT_TIMEOUT_MS,
    ssl: { rejectUnauthorized: config.sslMode === 'verify-full' },
    rowsAsArray: true,
    multipleStatements: false
  };
}

export async function queryMySqlAsCsv(rawConfig: unknown, signal?: AbortSignal): Promise<NormalizedTabularData> {
  const config = parseMySqlConnectorConfig(rawConfig);
  await validateAllowedHost(config.host);
  if (signal?.aborted) throw new Error('MySQL veri yenileme işlemi durduruldu.');
  const connection = await createConnection(connectionOptions(config));
  const abort = () => connection.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await connection.query('SET SESSION TRANSACTION READ ONLY');
    await connection.query('START TRANSACTION READ ONLY');
    const [rawRows, rawFields] = await connection.query({
      sql: `SELECT * FROM (${config.query}) AS reai_source LIMIT ${MAX_ROWS + 1}`,
      rowsAsArray: true,
      timeout: QUERY_TIMEOUT_MS
    });
    const rows = rawRows as unknown[][];
    const fields = rawFields as FieldPacket[];
    if (rows.length > MAX_ROWS) throw new Error(`MySQL sorgusu en fazla ${MAX_ROWS.toLocaleString('tr-TR')} satır döndürebilir.`);
    if (fields.length === 0) throw new Error('MySQL sorgusu kolon döndürmedi.');
    if (fields.length > MAX_COLUMNS) throw new Error(`MySQL sorgusu en fazla ${MAX_COLUMNS} kolon döndürebilir.`);
    const headers = fields.map((field) => field.name);
    const records = rows.map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index]])));
    return recordsToCsv(records, { maxRows: MAX_ROWS, maxColumns: MAX_COLUMNS });
  } finally {
    signal?.removeEventListener('abort', abort);
    await connection.rollback().catch(() => undefined);
    await connection.end().catch(() => undefined);
  }
}
