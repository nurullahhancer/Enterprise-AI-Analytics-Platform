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

import { fetchPublicJsonWithOptions, SafeFetchHttpError, SafeJsonResponse } from '../../lib/safeFetch';

export type RestAuthType = 'none' | 'bearer' | 'header' | 'basic' | 'oauth2_client_credentials';
export type PaginationMode = 'none' | 'page' | 'offset' | 'cursor' | 'record_cursor' | 'link';
export type CommercePreset = 'shopify_orders' | 'woocommerce_orders';

export interface RestIncrementalConfig {
  watermarkParam: string;
  watermarkField: string;
  uniqueKey: string;
  lookbackSeconds?: number;
}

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
  cursorField?: string;
  maxPages: number;
  vendorPreset?: CommercePreset;
  incremental?: RestIncrementalConfig;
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

function safeIdentifier(value: unknown, field: string): string {
  const identifier = boundedText(value, field, 100)!;
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(identifier)) {
    throw new RestAuthError('INVALID_CONFIG', `${field} geçersiz.`);
  }
  return identifier;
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
    paginationMode: (['none', 'page', 'offset', 'cursor', 'record_cursor', 'link'].includes(String(input.paginationMode))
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
  } else if (config.paginationMode === 'record_cursor') {
    config.cursorParam = safeIdentifier(input.cursorParam ?? 'since_id', 'Kayıt imleci parametresi');
    config.cursorField = safeIdentifier(input.cursorField ?? 'id', 'Kayıt imleci alanı');
    config.pageSize = boundedInteger(input.pageSize, DEFAULT_PAGE_SIZE, 1, 1_000);
    config.sizeParam = safeIdentifier(input.sizeParam ?? 'limit', 'Sayfa boyutu parametresi');
  }

  if (input.incremental !== undefined) {
    if (!input.incremental || typeof input.incremental !== 'object' || Array.isArray(input.incremental)) {
      throw new RestAuthError('INVALID_CONFIG', 'Incremental senkron yapılandırması geçersiz.');
    }
    const incremental = input.incremental as Record<string, unknown>;
    config.incremental = {
      watermarkParam: safeIdentifier(incremental.watermarkParam, 'Watermark parametresi'),
      watermarkField: safeIdentifier(incremental.watermarkField, 'Watermark alanı'),
      uniqueKey: safeIdentifier(incremental.uniqueKey, 'Benzersiz kayıt anahtarı'),
      lookbackSeconds: boundedInteger(incremental.lookbackSeconds, 0, 0, 86_400)
    };
  }

  if (input.vendorPreset !== undefined) {
    const vendorPreset = String(input.vendorPreset) as CommercePreset;
    if (!['shopify_orders', 'woocommerce_orders'].includes(vendorPreset)) {
      throw new RestAuthError('INVALID_CONFIG', 'Desteklenmeyen e-ticaret preset’i.');
    }
    config.vendorPreset = vendorPreset;
  }

  if (config.vendorPreset === 'shopify_orders') {
    const endpoint = new URL(config.url);
    const valid = endpoint.hostname.endsWith('.myshopify.com')
      && /^\/admin\/api\/(?:latest|\d{4}-\d{2})\/orders\.json$/.test(endpoint.pathname)
      && config.authType === 'header' && config.headerName === 'X-Shopify-Access-Token'
      && config.dataPath === 'orders' && config.paginationMode === 'link'
      && config.incremental?.watermarkParam === 'updated_at_min'
      && config.incremental.watermarkField === 'updated_at' && config.incremental.uniqueKey === 'id';
    if (!valid) throw new RestAuthError('INVALID_COMMERCE_PRESET', 'Shopify sipariş preset’i güvenli endpoint veya incremental sözleşmeyle eşleşmiyor.');
    endpoint.searchParams.set('status', 'any');
    config.url = endpoint.toString();
  } else if (config.vendorPreset === 'woocommerce_orders') {
    const endpoint = new URL(config.url);
    const valid = endpoint.pathname.replace(/\/$/, '') === '/wp-json/wc/v3/orders'
      && config.authType === 'basic' && config.paginationMode === 'page'
      && config.pageParam === 'page' && config.sizeParam === 'per_page'
      && config.incremental?.watermarkParam === 'modified_after'
      && config.incremental.watermarkField === 'date_modified_gmt' && config.incremental.uniqueKey === 'id';
    if (!valid) throw new RestAuthError('INVALID_COMMERCE_PRESET', 'WooCommerce sipariş preset’i güvenli endpoint veya incremental sözleşmeyle eşleşmiyor.');
    endpoint.searchParams.set('dates_are_gmt', 'true');
    endpoint.searchParams.set('orderby', 'modified');
    endpoint.searchParams.set('order', 'asc');
    endpoint.searchParams.set('status', 'any');
    config.url = endpoint.toString();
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
    const records = target.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
    // BOS DIZI ile "DOLU AMA KAYIT ICERMEYEN DIZI" ayni sey degildir.
    //
    // Bos dizi mesru bir cevaptir: sayfalamanin sonu ya da gercekten veri
    // olmamasi. Ama dizi DOLUYSA ve hicbir elemani nesne degilse, bu "veri yok"
    // degil "beklenmeyen bicim"dir ve asagidaki hata yolunun onlemek icin
    // yazildigi durumun tam olarak kendisidir; filtre onu sessizce yutuyordu.
    //
    // Olculdu (2026-09-02, canli deneme): dog.ceo/api/breeds/image/random/5
    // adresi `message` yolunda BES metin dondururken konnektor "0 kayit" deyip
    // hicbir sey soylemiyordu. Kullanici, adresi mi yanlis yazdigini yoksa
    // verinin mi bos oldugunu ayirt edemiyordu.
    if (records.length === 0 && target.length > 0) {
      throw new RestAuthError(
        'REST_DATA_SHAPE',
        path
          ? `Yanıtın "${path}" yolunda ${target.length} öğe var ama hiçbiri tablo satırı değil (sayfa ${page}); liste düz değerler içeriyor. Veri yolunu, satır nesnelerinin bulunduğu alana getirin.`
          : `Yanıt kökünde ${target.length} öğe var ama hiçbiri tablo satırı değil (sayfa ${page}); liste düz değerler içeriyor. Veri yolu ayarıyla satır nesnelerinin bulunduğu alanı gösterin.`
      );
    }
    return records;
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
  fetchJsonResponse?: (url: string, options: Parameters<typeof fetchPublicJsonWithOptions>[1]) => Promise<SafeJsonResponse>;
  signal?: AbortSignal;
  sleep?: (milliseconds: number) => Promise<void>;
}

const defaultDeps = (): RestAuthDeps => ({ fetchJson: fetchPublicJsonWithOptions });

const MAX_REQUEST_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 5_000;

function retryDelay(error: unknown, attempt: number): number | null {
  if (error instanceof SafeFetchHttpError) {
    if (error.status !== 429 && error.status < 500) return null;
    if (error.retryAfter) {
      const seconds = Number(error.retryAfter);
      if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, seconds * 1_000));
      const dateDelay = Date.parse(error.retryAfter) - Date.now();
      if (Number.isFinite(dateDelay)) return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, dateDelay));
    }
  } else {
    const code = error && typeof error === 'object' ? String((error as { code?: unknown }).code ?? '') : '';
    const message = error instanceof Error ? error.message : '';
    if (!/ECONNRESET|ETIMEDOUT|EAI_AGAIN|zaman aşım/i.test(`${code} ${message}`)) return null;
  }
  return Math.min(MAX_RETRY_DELAY_MS, 250 * 2 ** attempt);
}

async function withBoundedRetry<T>(operation: () => Promise<T>, deps: RestAuthDeps): Promise<T> {
  for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt += 1) {
    if (deps.signal?.aborted) throw new RestAuthError('SYNC_ABORTED', 'REST senkronizasyonu iptal edildi.');
    try { return await operation(); }
    catch (error) {
      const delay = retryDelay(error, attempt);
      if (delay === null || attempt === MAX_REQUEST_ATTEMPTS - 1) throw error;
      await (deps.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))))(delay);
    }
  }
  throw new RestAuthError('RETRY_EXHAUSTED', 'REST isteği tekrar sınırını aştı.');
}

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

  const payload = await withBoundedRetry(() => deps.fetchJson(config.tokenUrl!, {
    method: 'POST',
    body: form.toString(),
    contentType: 'application/x-www-form-urlencoded',
    signal: deps.signal
  }), deps);

  const token = payload && typeof payload === 'object'
    ? (payload as Record<string, unknown>).access_token
    : undefined;
  if (typeof token !== 'string' || !token) {
    throw new RestAuthError('OAUTH_TOKEN_MISSING', 'Token servisinden access_token alınamadı.');
  }
  return token;
}

/**
 * Bazi API'ler User-Agent tasimayan istegi reddeder; GitHub bunu ZORUNLU
 * kilar ve basliksiz istege HTTP 403 doner. Bu yol hicbir User-Agent
 * gondermiyordu.
 *
 * Olculdu (2026-09-02, canli deneme): `api.github.com/orgs/nodejs/repos`
 * "REST servisi HTTP 403 dondurdu" ile basarisiz oldu — ustelik bu host
 * `.env` icindeki REST_CONNECTOR_ALLOWED_HOSTS listesinde acikca izinli,
 * yani desteklenmesi amaclanmisti.
 *
 * Kullaniciya ozel bir deger gerekirse `authType: 'header'` ile
 * `headerName: 'User-Agent'` verilebilir; asagidaki yayilim sirasi kullanici
 * degerinin varsayilani ezmesini saglar.
 */
const DEFAULT_USER_AGENT = 'ReAI-Analytics-Connector/1.0';

async function authHeadersFor(config: RestAuthConfig, deps: RestAuthDeps): Promise<Record<string, string>> {
  const base: Record<string, string> = { 'User-Agent': DEFAULT_USER_AGENT };
  switch (config.authType) {
    case 'bearer':
      return { ...base, Authorization: `Bearer ${config.token}` };
    case 'header':
      return { ...base, [config.headerName!]: config.token! };
    case 'basic':
      return { ...base, Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}` };
    case 'oauth2_client_credentials':
      return { ...base, Authorization: `Bearer ${await fetchAccessToken(config, deps)}` };
    case 'none':
    default:
      return base;
  }
}

function pageUrl(config: RestAuthConfig, pageIndex: number, cursor: string | null, watermark: string | null): string {
  const url = new URL(config.url);
  if (config.incremental && watermark) {
    const parsed = Date.parse(watermark);
    const queryWatermark = Number.isFinite(parsed)
      ? new Date(parsed - (config.incremental.lookbackSeconds ?? 0) * 1_000).toISOString()
      : watermark;
    url.searchParams.set(config.incremental.watermarkParam, queryWatermark);
  }
  if (config.paginationMode === 'page') {
    url.searchParams.set(config.pageParam!, String((config.startPage ?? 1) + pageIndex));
    url.searchParams.set(config.sizeParam!, String(config.pageSize));
  } else if (config.paginationMode === 'offset') {
    url.searchParams.set(config.pageParam!, String((config.startPage ?? 0) + pageIndex * (config.pageSize ?? DEFAULT_PAGE_SIZE)));
    url.searchParams.set(config.sizeParam!, String(config.pageSize));
  } else if (config.paginationMode === 'cursor' || config.paginationMode === 'record_cursor') {
    url.searchParams.set(config.sizeParam!, String(config.pageSize));
    if (cursor) url.searchParams.set(config.cursorParam!, cursor);
  }
  return url.toString();
}

export interface RestAuthResult {
  records: Array<Record<string, unknown>>;
  pagesFetched: number;
  truncated: boolean;
  nextWatermark: string | null;
}

export function nextLinkUrl(linkHeader: string | undefined, initialUrl: string): string | null {
  if (!linkHeader) return null;
  const part = linkHeader.split(',').find((entry) => /;\s*rel="?next"?/i.test(entry));
  const match = part?.match(/^\s*<([^>]+)>/);
  if (!match) return null;
  let next: URL;
  const initial = new URL(initialUrl);
  try { next = new URL(match[1]); } catch { throw new RestAuthError('REST_PAGINATION_LINK', 'REST sayfalama bağlantısı geçersiz.'); }
  if (next.origin !== initial.origin || next.pathname !== initial.pathname) {
    throw new RestAuthError('REST_PAGINATION_LINK', 'REST sayfalama bağlantısı beklenmeyen bir hedefe yöneliyor.');
  }
  return next.toString();
}

function laterCursor(values: unknown[], previous: string | null): string | null {
  const candidates = values.map(String).filter((value) => /^\d+$/.test(value));
  if (candidates.length === 0) return previous;
  return candidates.reduce((best, value) => {
    if (!best) return value;
    try { return BigInt(value) > BigInt(best) ? value : best; } catch { return value > best ? value : best; }
  }, previous);
}

function validateIncrementalRecords(
  records: Array<Record<string, unknown>>,
  incremental: RestIncrementalConfig | undefined,
  previousWatermark: string | null
): string | null {
  if (!incremental || records.length === 0) return previousWatermark;
  let latestMs = previousWatermark ? Date.parse(previousWatermark) : Number.NEGATIVE_INFINITY;
  if (previousWatermark && !Number.isFinite(latestMs)) {
    throw new RestAuthError('INCREMENTAL_CONTRACT', 'Kayıtlı incremental watermark geçerli bir tarih değil.');
  }
  for (const record of records) {
    const key = record[incremental.uniqueKey];
    if (key === undefined || key === null || String(key).trim() === '') {
      throw new RestAuthError('INCREMENTAL_CONTRACT', `Kayıtta benzersiz anahtar bulunamadı: ${incremental.uniqueKey}`);
    }
    const rawWatermark = record[incremental.watermarkField];
    const timestamp = typeof rawWatermark === 'string' ? Date.parse(rawWatermark) : Number.NaN;
    if (!Number.isFinite(timestamp)) {
      throw new RestAuthError('INCREMENTAL_CONTRACT', `Kayıtta geçerli watermark bulunamadı: ${incremental.watermarkField}`);
    }
    latestMs = Math.max(latestMs, timestamp);
  }
  return Number.isFinite(latestMs) ? new Date(latestMs).toISOString() : previousWatermark;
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
  deps: RestAuthDeps = defaultDeps(),
  initialWatermark: string | null = null
): Promise<RestAuthResult> {
  const headers = await authHeadersFor(config, deps);
  const records: Array<Record<string, unknown>> = [];
  let cursor: string | null = null;
  let pagesFetched = 0;
  let truncated = false;
  let linkedPageUrl: string | null = null;

  const pageLimit = config.paginationMode === 'none' ? 1 : config.maxPages;

  for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
    const requestUrl = linkedPageUrl || pageUrl(config, pageIndex, cursor, initialWatermark);
    const requestOptions = { method: 'GET' as const, headers, signal: deps.signal };
    const response = await withBoundedRetry<SafeJsonResponse>(() => deps.fetchJsonResponse
      ? deps.fetchJsonResponse(requestUrl, requestOptions)
      : deps.fetchJson(requestUrl, requestOptions).then((body) => ({ body, headers: {} as SafeJsonResponse['headers'] })), deps);
    const payload = response.body;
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

    if (config.paginationMode === 'link') {
      linkedPageUrl = nextLinkUrl(response.headers.link, config.url);
      if (!linkedPageUrl) break;
    } else if (config.paginationMode === 'cursor') {
      const next = extractByPath(payload, config.cursorPath);
      if (typeof next !== 'string' || !next) break;
      cursor = next;
    } else if (config.paginationMode === 'record_cursor') {
      const next = laterCursor(pageRecords.map((record) => record[config.cursorField!]), cursor);
      if (!next || next === cursor) break;
      cursor = next;
      if (config.pageSize && pageRecords.length < config.pageSize) break;
    } else if (config.pageSize && pageRecords.length < config.pageSize) {
      break;
    }

    if (pageIndex === pageLimit - 1) truncated = true;
  }

  return {
    records,
    pagesFetched,
    truncated,
    nextWatermark: validateIncrementalRecords(records, config.incremental, initialWatermark)
  };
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
    maxPages: config.maxPages,
    vendorPreset: config.vendorPreset ?? null,
    incremental: config.incremental
      ? { enabled: true, watermarkField: config.incremental.watermarkField, uniqueKey: config.incremental.uniqueKey }
      : { enabled: false }
  };
}
