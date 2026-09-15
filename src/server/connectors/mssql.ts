import dns from 'node:dns/promises';
import net from 'node:net';
import sql from 'mssql';
import { recordsToCsv, type NormalizedTabularData } from '../datasets/normalize';
import { validateReadOnlyQuery } from './postgres';

/**
 * Microsoft SQL Server konnektoru — salt okunur.
 *
 * NEDEN GEREKLI: Turkiye'deki yerel ERP'lerin neredeyse tamami MS SQL Server
 * uzerinde calisir — Logo (Tiger/GO/Wings), Netsis, Mikro, Zirve, Nebim. Urun
 * `sql` kaynak turunu destekliyordu ama yalnizca PostgreSQL ve MySQL
 * konusabiliyordu; yani KOBI tabaninin en buyuk dilimindeki hicbir ERP'ye
 * baglanilamiyordu. Dosya yukleme disinda bir yol yoktu.
 *
 * `mysql.ts` ve `postgres.ts` ile AYNI guvenlik sozlesmesini uygular; yeni bir
 * kalip icat edilmemistir:
 *   - salt okunur sorgu dogrulamasi (tek SELECT/WITH, veri degistiren komut yok)
 *   - host izin listesi (`SQL_CONNECTOR_ALLOWED_HOSTS`) ve DNS cozumleme sonrasi
 *     ozel/loopback/multicast adres reddi (SSRF korumasi)
 *   - satir ve kolon tavani
 *   - baglanti ve sorgu zaman asimi, iptal (abort) destegi
 */

const DEFAULT_PORT = 1433;
const MAX_ROWS = 10_000;
const MAX_COLUMNS = 100;
const CONNECT_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 20_000;

export interface MsSqlConnectionConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  /** `require`: sifreli ama sertifika dogrulanmaz. `verify-full`: sertifika dogrulanir. */
  sslMode: 'require' | 'verify-full';
}

export interface MsSqlConnectorConfig extends MsSqlConnectionConfig {
  query: string;
}

export interface MsSqlSchemaColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  ordinal: number;
}

export interface MsSqlSchemaTable {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  columns: MsSqlSchemaColumn[];
}

export interface MsSqlSchemaCatalog {
  tables: MsSqlSchemaTable[];
  tableCount: number;
  columnCount: number;
}

function boundedText(value: unknown, field: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength || /[\r\n\0]/.test(text)) throw new Error(`${field} alanı geçersiz.`);
  return text;
}

/**
 * MS SQL'e ozgu tehlikeli yapilar.
 *
 * Ortak `validateReadOnlyQuery` veri degistiren komutlari zaten eliyor; burada
 * yalnizca SQL Server'a ozgu, SELECT icinde gizlenebilen yan etkiler kapatilir:
 * `xp_cmdshell` isletim sistemi komutu calistirir, `OPENROWSET`/`OPENDATASOURCE`
 * baska bir sunucuya baglanir (SSRF), `WAITFOR DELAY` sunucuyu bekletir.
 */
export function validateMsSqlReadOnlyQuery(value: unknown): string {
  const query = validateReadOnlyQuery(value);
  if (/\b(xp_cmdshell|sp_executesql|sp_oacreate|openrowset|opendatasource|openquery|waitfor|bulk\s+insert|for\s+xml\s+path\s*\(\s*''\s*\))\b/i.test(query)) {
    throw new Error('MS SQL konnektöründe sistem prosedürlerine, dış veri kaynaklarına veya gecikme komutlarına izin verilmez.');
  }
  return query;
}

export function parseMsSqlConnectionConfig(value: unknown): MsSqlConnectionConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MS SQL yapılandırması geçersiz.');
  const input = value as Record<string, unknown>;
  const host = boundedText(input.host, 'host', 253).toLowerCase();
  if (host === 'localhost' || host === 'mssql' || host === 'sqlserver' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Bu MS SQL hostuna güvenlik nedeniyle bağlanılamaz.');
  }
  const port = input.port === undefined || input.port === '' ? DEFAULT_PORT : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('MS SQL portu geçersiz.');
  return {
    host,
    port,
    database: boundedText(input.database, 'database', 128),
    username: boundedText(input.username, 'username', 128),
    password: boundedText(input.password, 'password', 512),
    sslMode: input.sslMode === 'verify-full' ? 'verify-full' : 'require'
  };
}

export function parseMsSqlConnectorConfig(value: unknown): MsSqlConnectorConfig {
  const connection = parseMsSqlConnectionConfig(value);
  const input = value as Record<string, unknown>;
  return { ...connection, query: validateMsSqlReadOnlyQuery(input.query) };
}

async function validateAllowedHost(host: string): Promise<void> {
  const allowed = new Set((process.env.SQL_CONNECTOR_ALLOWED_HOSTS || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean));
  if (allowed.size === 0 || !allowed.has(host)) throw new Error('Bu MS SQL hostu sunucu izin listesinde değil.');
  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error('MS SQL hostu çözümlenemedi.');
  const unsafe = addresses.some(({ address }) => {
    if (net.isIPv4(address)) {
      const [a, b] = address.split('.').map(Number);
      return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
    }
    const normalized = address.toLowerCase().split('%')[0];
    return normalized === '::' || normalized === '::1' || /^fe[89ab]/.test(normalized);
  });
  if (unsafe) throw new Error('MS SQL hostu güvenli olmayan bir ağ adresine çözümleniyor.');
}

export function msSqlConnectionConfig(config: MsSqlConnectionConfig): sql.config {
  return {
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.username,
    password: config.password,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    requestTimeout: QUERY_TIMEOUT_MS,
    options: {
      encrypt: true,
      // `require` modunda sertifika dogrulanmaz: kurumsal ic aglarda Logo/Mikro
      // sunuculari cogu zaman kendinden imzali sertifika kullanir. Dogrulama
      // isteyen musteri `verify-full` secer.
      trustServerCertificate: config.sslMode !== 'verify-full',
      // Uygulama niyetini salt okunur bildirmek, Always On yapilandirmalarinda
      // okuma replikasina yonlendirilmeyi saglar ve yazma denemesini engeller.
      readOnlyIntent: true
    },
    pool: { max: 1, min: 0, idleTimeoutMillis: 1_000 }
  };
}

/** Satir tavanini SQL Server soz diziminde uygular (`LIMIT` yerine `TOP`). */
export function msSqlBoundedQuery(query: string): string {
  return `SELECT TOP (${MAX_ROWS + 1}) * FROM (${query}) AS reai_source`;
}

/**
 * ERP semasi hakkinda varsayim yapmaz; yalniz SQL Server'in standart metadata
 * gorunumlerini okur. Kullaniciya Logo/Mikro/Netsis tablo adi uydurmak yerine
 * canli kurulumunda GERCEKTEN var olan nesneler gosterilir.
 *
 * TABLO/KOLON SAYISI SINIRI YOKTUR — bilerek kaldirildi.
 *
 * Ilk surumde 500 tablo / 5.000 kolon tavani vardi ve asildiginda kismi sonuc
 * degil HATA donuyordu. Bu, ozelligi tam da yazildigi veritabanlarinda
 * calismaz hale getiriyordu: mutevazi bir ERP'de 300 tablo x 30 kolon zaten
 * 9.000 kolon eder, Logo ise firma ve donem basina ayri tablo uretir
 * (`LG_001_01_*`, `LG_001_02_*`). Yani musteri ilk denemede "daha dar yetkili
 * bir rapor kullanicisi olusturun" hatasi aliyordu.
 *
 * Okunan sey yalnizca metadata'dir: tablo adi, kolon adi, veri tipi. Veri
 * satiri okunmaz. Alan basina dogrulama (`metadataText`) yerinde durur; kaldirilan
 * sey yalnizca NESNE SAYISI tavanidir.
 */
/**
 * LIKE joker karakterlerini kacirir.
 *
 * NEDEN ONEMLI: SQL Server'da `_` TEK KARAKTER jokeridir ve bu urunun hedef
 * kitlesindeki tablo adlari alt cizgi doludur — `LG_001_01_INVOICE`. Kacis
 * olmadan "LG_001" aramasi "LGX001" gibi alakasiz adlari da tutardi; yani
 * kullanici aradigini bulamadigi gibi bulmadigini bulurdu.
 */
export function escapeMsSqlLikePattern(value: string): string {
  return value.replace(/[\\%_[\]]/g, (character) => `\\${character}`);
}

/** Kullanicidan gelen tablo filtresini dogrular; bos filtre "hepsi" demektir. */
export function normalizeMsSqlSchemaFilter(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  if (text.length > 128 || /[\r\n\0]/.test(text)) {
    throw new Error('MS SQL tablo filtresi geçersiz.');
  }
  return text;
}

export function msSqlSchemaDiscoveryQuery(): string {
  return `SELECT
    t.TABLE_SCHEMA AS table_schema,
    t.TABLE_NAME AS table_name,
    t.TABLE_TYPE AS table_type,
    c.COLUMN_NAME AS column_name,
    c.ORDINAL_POSITION AS ordinal_position,
    c.DATA_TYPE AS data_type,
    c.IS_NULLABLE AS is_nullable
  FROM INFORMATION_SCHEMA.TABLES AS t
  INNER JOIN INFORMATION_SCHEMA.COLUMNS AS c
    ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
  WHERE t.TABLE_TYPE IN ('BASE TABLE', 'VIEW')
    AND t.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')
    AND (@tableFilter IS NULL OR (t.TABLE_SCHEMA + '.' + t.TABLE_NAME) LIKE @tableFilter ESCAPE '\')
  ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME, c.ORDINAL_POSITION`;
}

interface RawSchemaRow {
  table_schema?: unknown;
  table_name?: unknown;
  table_type?: unknown;
  column_name?: unknown;
  ordinal_position?: unknown;
  data_type?: unknown;
  is_nullable?: unknown;
}

function metadataText(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 128 || /[\r\n\0]/.test(text)) {
    throw new Error(`MS SQL ${label} bilgisi geçersiz döndü.`);
  }
  return text;
}

/** SQL sonucunu deterministik, sinirli bir katalog haline getirir. */
export function groupMsSqlSchemaRows(rows: RawSchemaRow[]): MsSqlSchemaCatalog {
  const tables = new Map<string, MsSqlSchemaTable>();
  for (const row of rows) {
    const schema = metadataText(row.table_schema, 'şema');
    const name = metadataText(row.table_name, 'tablo');
    const columnName = metadataText(row.column_name, 'kolon');
    const dataType = metadataText(row.data_type, 'veri tipi');
    const ordinal = Number(row.ordinal_position);
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 100_000) {
      throw new Error('MS SQL kolon sırası geçersiz döndü.');
    }
    const key = `${schema}\0${name}`;
    let table = tables.get(key);
    if (!table) {
      table = {
        schema,
        name,
        kind: String(row.table_type).toUpperCase() === 'VIEW' ? 'view' : 'table',
        columns: []
      };
      tables.set(key, table);
    }
    if (table.columns.some((column) => column.name === columnName)) {
      throw new Error('MS SQL şema keşfinde yinelenen kolon bilgisi döndü.');
    }
    table.columns.push({
      name: columnName,
      dataType,
      nullable: String(row.is_nullable).toUpperCase() === 'YES',
      ordinal
    });
  }

  const output = [...tables.values()];
  for (const table of output) table.columns.sort((a, b) => a.ordinal - b.ordinal);
  return { tables: output, tableCount: output.length, columnCount: rows.length };
}

/**
 * Kaydetmeden once yalniz metadata okur. Veri satiri, tablo icerigi veya
 * kimlik bilgisi yanita eklenmez; ayni host izin listesi/SSRF/TLS yolu kosar.
 */
export async function discoverMsSqlSchema(
  rawConfig: unknown,
  tableFilter?: unknown,
  signal?: AbortSignal
): Promise<MsSqlSchemaCatalog> {
  const config = parseMsSqlConnectionConfig(rawConfig);
  const filter = normalizeMsSqlSchemaFilter(tableFilter);
  await validateAllowedHost(config.host);
  if (signal?.aborted) throw new Error('MS SQL şema keşfi durduruldu.');

  const pool = new sql.ConnectionPool(msSqlConnectionConfig(config));
  const abort = () => { void pool.close().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await pool.connect();
    // Filtre SORGU METNINE GOMULMEZ, parametre olarak gecer: sorgu sabit kalir
    // ve enjeksiyon yuzeyi acilmaz.
    const request = pool.request();
    request.input('tableFilter', sql.NVarChar(400), filter === null ? null : `%${escapeMsSqlLikePattern(filter)}%`);
    const result = await request.query(msSqlSchemaDiscoveryQuery());
    return groupMsSqlSchemaRows((result.recordset ?? []) as RawSchemaRow[]);
  } finally {
    signal?.removeEventListener('abort', abort);
    await pool.close().catch(() => undefined);
  }
}

export async function queryMsSqlAsCsv(rawConfig: unknown, signal?: AbortSignal): Promise<NormalizedTabularData> {
  const config = parseMsSqlConnectorConfig(rawConfig);
  await validateAllowedHost(config.host);
  if (signal?.aborted) throw new Error('MS SQL veri yenileme işlemi durduruldu.');

  const pool = new sql.ConnectionPool(msSqlConnectionConfig(config));
  const abort = () => { void pool.close().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await pool.connect();
    const result = await pool.request().query(msSqlBoundedQuery(config.query));
    const rows = (result.recordset ?? []) as Array<Record<string, unknown>>;
    if (rows.length > MAX_ROWS) {
      throw new Error(`MS SQL sorgusu en fazla ${MAX_ROWS.toLocaleString('tr-TR')} satır döndürebilir.`);
    }
    const columns = Object.keys(result.recordset?.columns ?? {});
    if (columns.length === 0) throw new Error('MS SQL sorgusu kolon döndürmedi.');
    if (columns.length > MAX_COLUMNS) throw new Error(`MS SQL sorgusu en fazla ${MAX_COLUMNS} kolon döndürebilir.`);
    return recordsToCsv(rows, { maxRows: MAX_ROWS, maxColumns: MAX_COLUMNS });
  } finally {
    signal?.removeEventListener('abort', abort);
    await pool.close().catch(() => undefined);
  }
}
