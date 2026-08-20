/**
 * Kimlik doğrulamalı REST konnektörü.
 *
 * Neden gerekli: mevcut REST konnektörü yalnızca `Accept` başlığıyla tek bir
 * GET atıyor. Hiçbir bulut muhasebe API'si (Paraşüt, Bizim Hesap, Dia, Logo
 * İşbaşı) kimlik doğrulaması olmadan veri vermediği için o konnektörle bu
 * sistemlere bağlanmak mümkün değildi. Bu modül eksik üç yeteneği ekler:
 * kimlik doğrulama, sayfalama ve yanıt içindeki kayıt listesinin yolu.
 *
 * Güvenlik duruşu değişmez: istekler `safeFetch` üzerinden gider, yani host
 * izin listesi, özel ağ reddi, yönlendirme yasağı, boyut ve süre sınırları
 * aynen uygulanır. Kimlik bilgileri yalnızca şifreli konnektör
 * yapılandırmasında durur, loglara ve API yanıtlarına taşınmaz.
 */

import { fetchPublicJsonWithOptions } from '../../lib/safeFetch';

export type RestAuthType = 'none' | 'bearer' | 'header' | 'basic' | 'oauth2_client_credentials';
export type PaginationMode = 'none' | 'page' | 'offset' | 'cursor';

export interface RestAuthConfig {
  url: string;
  authType: RestAuthType;
  token?: string;
  headerName?: string;
  username?: string;
  password?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  /** Yanıt içinde kayıt dizisinin yolu, ör. "data.items". Boşsa kök beklenir. */
  dataPath?: string;
  paginationMode: PaginationMode;
  pageParam?: string;
  sizeParam?: string;
  pageSize?: number;
  startPage?: number;
  cursorParam?: string;
  cursorPath?: string;
  maxPages: number;
}

export class RestAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'RestAuthError';
  }
}

const MAX_RECORDS = 10_000;
const MAX_PAGES_LIMIT = 50;
const DEFAULT_MAX_PAGES = 10;
const DEFAULT_PAGE_SIZE = 100;

function boundedText(value: unknown, field: string, maxLength: number, required = true): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new RestAuthError('INVALID_CONFIG', `${field} alanı zorunludur.`);
    return undefined;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength || /[\r\n\0]/.test(text)) {
    throw new RestAuthError('INVALID_CONFIG', `${field} alanı geçersiz.`);
  }
  return text;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function assertSafeUrl(rawUrl: string, field: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new RestAuthError('INVALID_CONFIG', `${field} geçerli bir adres değil.`);
  }
  if (url.username || url.password) {
    throw new RestAuthError('INVALID_CONFIG', 'Adres içinde kullanıcı adı veya parola taşınamaz.');
  }
  // Kimlik bilgisi query parametresinde taşınmamalı: URL'ler loglara,
  // proxy kayıtlarına ve hata mesajlarına sızar.
  const sensitive = /(^|[_-])(api[_-]?key|access[_-]?token|token|secret|password|passwd|credential|signature|sig|auth)($|[_-])/i;
  if ([...url.searchParams.keys()].some((key) => sensitive.test(key))) {
    throw new RestAuthError('INVALID_CONFIG', 'Kimlik bilgileri adres parametresinde taşınamaz.');
  }
  return url.toString();
}

export function parseRestAuthConfig(value: unknown): RestAuthConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RestAuthError('INVALID_CONFIG', 'Konnektör yapılandırması geçersiz.');
  }
  const input = value as Record<string, unknown>;
  const url = assertSafeUrl(boundedText(input.url, 'Adres', 2_000)!, 'Adres');

  const authType = String(input.authType || 'none') as RestAuthType;
  if (!['none', 'bearer', 'header', 'basic', 'oauth2_client_credentials'].includes(authType)) {
    throw new RestAuthError('INVALID_CONFIG', 'Desteklenmeyen kimlik doğrulama türü.');
  }

  const config: RestAuthConfig = {
    url,
    authType,
    dataPath: boundedText(input.dataPath, 'Veri yolu', 200, false),
    paginationMode: (['none', 'page', 'offset', 'cursor'].includes(String(input.paginationMode))
      ? String(input.paginationMode)
      : 'none') as PaginationMode,
    maxPages: boundedInteger(input.maxPages, DEFAULT_MAX_PAGES, 1, MAX_PAGES_LIMIT)
  };

  if (authType === 'bearer') {
    config.token = boundedText(input.token, 'Erişim anahtarı', 4_000);
  } else if (authType === 'header') {
    config.headerName = boundedText(input.headerName, 'Başlık adı', 64);
    if (!/^[A-Za-z0-9-]+$/.test(config.headerName!)) {
      throw new RestAuthError('INVALID_CONFIG', 'Başlık adı yalnızca harf, rakam ve tire içerebilir.');
    }
    config.token = boundedText(input.token, 'Başlık değeri', 4_000);
  } else if (authType === 'basic') {
    config.username = boundedText(input.username, 'Kullanıcı adı', 200);
    config.password = boundedText(input.password, 'Parola', 500);
  } else if (authType === 'oauth2_client_credentials') {
    config.tokenUrl = assertSafeUrl(boundedText(input.tokenUrl, 'Token adresi', 2_000)!, 'Token adresi');
    config.clientId = boundedText(input.clientId, 'Client ID', 300);
    config.clientSecret = boundedText(input.clientSecret, 'Client secret', 500);
    config.scope = boundedText(input.scope, 'Kapsam', 300, false);
  }

  if (config.paginationMode === 'page' || config.paginationMode === 'offset') {
    config.pageParam = boundedText(input.pageParam, 'Sayfa parametresi', 64, false)
      ?? (config.paginationMode === 'page' ? 'page' : 'offset');
    config.sizeParam = boundedText(input.sizeParam, 'Sayfa boyutu parametresi', 64, false) ?? 'limit';
    config.pageSize = boundedInteger(input.pageSize, DEFAULT_PAGE_SIZE, 1, 1_000);
    config.startPage = boundedInteger(input.startPage, config.paginationMode === 'page' ? 1 : 0, 0, 1_000_000);
  } else if (config.paginationMode === 'cursor') {
    config.cursorParam = boundedText(input.cursorParam, 'İmleç parametresi', 64, false) ?? 'cursor';
    config.cursorPath = boundedText(input.cursorPath, 'İmleç yolu', 200, false) ?? 'next_cursor';
    config.pageSize = boundedInteger(input.pageSize, DEFAULT_PAGE_SIZE, 1, 1_000);
    config.sizeParam = boundedText(input.sizeParam, 'Sayfa boyutu parametresi', 64, false) ?? 'limit';
  }

  return config;
}

/** "data.items" gibi noktalı bir yolu güvenle çözer. */
export function extractByPath(payload: unknown, path?: string): unknown {
  if (!path) return payload;
  let current: unknown = payload;
  for (const segment of path.split('.')) {
    if (!segment) continue;
    if (!current || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function asRecords(payload: unknown, path: string | undefined, page: number): Array<Record<string, unknown>> {
  const target = extractByPath(payload, path);
  if (Array.isArray(target)) {
    return target.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
  }
  // Tek nesne dönen uçlar da desteklenir; ama beklenmedik bir tipte sessizce
  // boş liste dönmek "veri yok" gibi görünürdü, bu yüzden hata veriyoruz.
  if (target && typeof target === 'object') return [target as Record<string, unknown>];
  throw new RestAuthError(
    'REST_DATA_SHAPE',
    path
      ? `Yanıtın "${path}" yolunda kayıt listesi bulunamadı (sayfa ${page}).`
      : `Yanıt kökünde kayıt listesi bulunamadı (sayfa ${page}). Veri yolu ayarını doldurun.`
  );
}

export interface RestAuthDeps {
  fetchJson: typeof fetchPublicJsonWithOptions;
  signal?: AbortSignal;
}

const defaultDeps = (): RestAuthDeps => ({ fetchJson: fetchPublicJsonWithOptions });

/**
 * OAuth2 client credentials akışı. Token yalnızca bu senkronizasyon süresince
 * bellekte tutulur; kalıcı bir token deposu bilinçli olarak yok — sızma
 * yüzeyini büyütmemek için her çalışmada yeniden alınır.
 */
async function fetchAccessToken(config: RestAuthConfig, deps: RestAuthDeps): Promise<string> {
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.clientId!,
    client_secret: config.clientSecret!
  });
  if (config.scope) form.set('scope', config.scope);

  const payload = await deps.fetchJson(config.tokenUrl!, {
    method: 'POST',
    body: form.toString(),
    contentType: 'application/x-www-form-urlencoded',
    signal: deps.signal
  });

  const token = payload && typeof payload === 'object'
    ? (payload as Record<string, unknown>).access_token
    : undefined;
  if (typeof token !== 'string' || !token) {
    throw new RestAuthError('OAUTH_TOKEN_MISSING', 'Token servisinden access_token alınamadı.');
  }
  return token;
}

async function authHeadersFor(config: RestAuthConfig, deps: RestAuthDeps): Promise<Record<string, string>> {
  switch (config.authType) {
    case 'bearer':
      return { Authorization: `Bearer ${config.token}` };
    case 'header':
      return { [config.headerName!]: config.token! };
    case 'basic':
      return { Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}` };
    case 'oauth2_client_credentials':
      return { Authorization: `Bearer ${await fetchAccessToken(config, deps)}` };
    case 'none':
    default:
      return {};
  }
}

function pageUrl(config: RestAuthConfig, pageIndex: number, cursor: string | null): string {
  const url = new URL(config.url);
  if (config.paginationMode === 'page') {
    url.searchParams.set(config.pageParam!, String((config.startPage ?? 1) + pageIndex));
    url.searchParams.set(config.sizeParam!, String(config.pageSize));
  } else if (config.paginationMode === 'offset') {
    url.searchParams.set(config.pageParam!, String((config.startPage ?? 0) + pageIndex * (config.pageSize ?? DEFAULT_PAGE_SIZE)));
    url.searchParams.set(config.sizeParam!, String(config.pageSize));
  } else if (config.paginationMode === 'cursor') {
    url.searchParams.set(config.sizeParam!, String(config.pageSize));
    if (cursor) url.searchParams.set(config.cursorParam!, cursor);
  }
  return url.toString();
}

export interface RestAuthResult {
  records: Array<Record<string, unknown>>;
  pagesFetched: number;
  truncated: boolean;
}

/**
 * Yapılandırmaya göre tüm sayfaları toplar.
 *
 * Durma koşulları: boş sayfa, sayfa boyutundan az kayıt, imleç bitişi, sayfa
 * sınırı veya kayıt sınırı. Sınıra takıldığında sonuç `truncated` ile
 * işaretlenir — sessizce kesilmiş bir veri seti, eksik olduğu bilinmeyen bir
 * veri setidir.
 */
export async function collectRestRecords(
  config: RestAuthConfig,
  deps: RestAuthDeps = defaultDeps()
): Promise<RestAuthResult> {
  const headers = await authHeadersFor(config, deps);
  const records: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  let pagesFetched = 0;
  let truncated = false;

  const pageLimit = config.paginationMode === 'none' ? 1 : config.maxPages;

  for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
    const payload = await deps.fetchJson(pageUrl(config, pageIndex, cursor), {
      method: 'GET',
      headers,
      signal: deps.signal
    });
    pagesFetched += 1;

    const pageRecords = asRecords(payload, config.dataPath, pageIndex + 1);
    for (const record of pageRecords) {
      if (records.length >= MAX_RECORDS) {
        truncated = true;
        break;
      }
      records.push(record);
    }
    if (truncated) break;

    if (config.paginationMode === 'none') break;
    if (pageRecords.length === 0) break;

    if (config.paginationMode === 'cursor') {
      const next = extractByPath(payload, config.cursorPath);
      if (typeof next !== 'string' || !next) break;
      cursor = next;
    } else if (config.pageSize && pageRecords.length < config.pageSize) {
      break;
    }

    if (pageIndex === pageLimit - 1) truncated = true;
  }

  return { records, pagesFetched, truncated };
}

/** Konnektör listesinde gösterilecek, sır içermeyen özet. */
export function publicRestAuthConfig(config: RestAuthConfig): Record<string, unknown> {
  const url = new URL(config.url);
  for (const parameter of [...url.searchParams.keys()]) url.searchParams.set(parameter, '[REDACTED]');
  return {
    url: url.toString(),
    authType: config.authType,
    paginationMode: config.paginationMode,
    dataPath: config.dataPath ?? null,
    maxPages: config.maxPages
  };
}
