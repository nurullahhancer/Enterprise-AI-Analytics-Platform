/**
 * Paraşüt API V4 read-only accounting adapter.
 *
 * The adapter deliberately has no persistence or HTTP-route concerns. OAuth
 * secrets are supplied by the server, connection tokens are returned through
 * `updatedConfig`, and every external side effect is injectable for tests.
 *
 * Official API contract: https://apidocs.parasut.com/
 */

import { CanonicalDocument, toCanonicalCsv } from '../accounting/canonical';

export const PARASUT_API_BASE_URL = 'https://api.parasut.com';
export const PARASUT_PAGE_SIZE = 25;

const DEFAULT_MAX_PAGES = 2_000;
const DEFAULT_MAX_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 10_000;
const EXPIRY_SKEW_MS = 60_000;

export interface ParasutOAuthEnvironment {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface ParasutEnvironmentReadiness {
  ready: boolean;
  missing: Array<'PARASUT_CLIENT_ID' | 'PARASUT_CLIENT_SECRET' | 'PARASUT_REDIRECT_URI'>;
}

export interface ParasutTokenSet {
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: string;
}

export interface ParasutSyncConfig extends ParasutTokenSet {
  provider: 'parasut';
  companyId: string;
  companyName: string | null;
}

export interface ParasutCompany {
  id: string;
  name: string | null;
}

export interface ParasutExcludedStats {
  cancelled: number;
  estimate: number;
  recurring: number;
  unsupported: number;
}

export interface ParasutSyncStats {
  company: ParasutCompany;
  fetched: {
    contacts: number;
    salesInvoices: number;
    purchaseBills: number;
  };
  included: {
    salesInvoices: number;
    purchaseBills: number;
  };
  excluded: ParasutExcludedStats;
  pages: {
    contacts: number;
    salesInvoices: number;
    purchaseBills: number;
  };
  retryCount: number;
  tokenRefreshed: boolean;
}

export interface ParasutSyncResult {
  csv: string;
  rowCount: number;
  columnCount: number;
  updatedConfig: ParasutSyncConfig;
  stats: ParasutSyncStats;
}

export type ParasutFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface ParasutConnectorDependencies {
  fetch?: ParasutFetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
  maxPages?: number;
  apiBaseUrl?: string;
}

export interface ParasutSyncOptions {
  signal?: AbortSignal;
  /** Persist rotated refresh tokens before the remaining snapshot is read. */
  onConfigUpdated?: (config: ParasutSyncConfig) => Promise<void>;
  /** Called before each provider request so the caller can renew its lease. */
  onProgress?: () => Promise<void>;
}

export type ParasutErrorCode =
  | 'PARASUT_CONFIG_INVALID'
  | 'PARASUT_OAUTH_FAILED'
  | 'PARASUT_UNAUTHORIZED'
  | 'PARASUT_FORBIDDEN'
  | 'PARASUT_COMPANY_NOT_AUTHORIZED'
  | 'PARASUT_RATE_LIMITED'
  | 'PARASUT_UPSTREAM_UNAVAILABLE'
  | 'PARASUT_RESPONSE_INVALID'
  | 'PARASUT_SNAPSHOT_CHANGED'
  | 'PARASUT_SNAPSHOT_LIMIT';

/** Provider errors contain only a stable code, a safe Turkish message and status. */
export class ParasutConnectorError extends Error {
  readonly code: ParasutErrorCode;
  readonly status: number;

  constructor(code: ParasutErrorCode, message: string, status: number) {
    super(message);
    this.name = 'ParasutConnectorError';
    this.code = code;
    this.status = status;
  }
}

interface JsonApiResource {
  id?: unknown;
  type?: unknown;
  attributes?: unknown;
  relationships?: unknown;
}

interface JsonApiPage {
  data?: unknown;
  included?: unknown;
  meta?: unknown;
}

interface SnapshotPageResult {
  data: JsonApiResource[];
  included: JsonApiResource[];
  pages: number;
}

interface TokenPayload {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

interface RequestContext {
  onRetry?: () => void;
}

const sleepDefault = (milliseconds: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, milliseconds);
});

function requiredText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalText(value: unknown): string | null {
  return requiredText(value);
}

function validRedirectUri(value: unknown): boolean {
  const text = requiredText(value);
  if (!text) return false;
  try {
    const url = new URL(text);
    const secure = url.protocol === 'https:';
    const localDevelopment = process.env.NODE_ENV !== 'production'
      && url.protocol === 'http:'
      && ['localhost', '127.0.0.1'].includes(url.hostname);
    return (secure || localDevelopment)
      && url.pathname.endsWith('/api/accounting/oauth/parasut/callback');
  } catch {
    return false;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveInteger(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function nonNegativeInteger(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function dateOnly(value: unknown): string | null {
  const text = optionalText(value);
  if (!text) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(text);
  if (!match) return null;
  const parsed = new Date(`${match[1]}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== match[1]
    ? null
    : match[1];
}

function normalizeCurrency(value: unknown): string | null {
  const currency = optionalText(value)?.toUpperCase() ?? null;
  return currency === 'TRL' ? 'TRY' : currency;
}

function signed(value: unknown, negative: boolean): number | null {
  const amount = finiteNumber(value);
  if (amount === null) return null;
  if (!negative) return amount;
  return amount === 0 ? 0 : -Math.abs(amount);
}

function resourceId(resource: JsonApiResource): string | null {
  if (typeof resource.id === 'string' || typeof resource.id === 'number') {
    const id = String(resource.id).trim();
    return id || null;
  }
  return null;
}

function resourceType(resource: JsonApiResource): string | null {
  return optionalText(resource.type);
}

function attributes(resource: JsonApiResource): Record<string, unknown> {
  return record(resource.attributes) ?? {};
}

function relationshipId(resource: JsonApiResource, relationshipName: string): string | null {
  const relationships = record(resource.relationships);
  const relationship = relationships ? record(relationships[relationshipName]) : null;
  const data = relationship ? record(relationship.data) : null;
  const id = data?.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

function resourceKey(resource: JsonApiResource): string | null {
  const type = resourceType(resource);
  const id = resourceId(resource);
  return type && id ? `${type}:${id}` : null;
}

function parseResourceArray(value: unknown): JsonApiResource[] | null {
  if (!Array.isArray(value)) return null;
  if (value.some((item) => !record(item))) return null;
  return value as JsonApiResource[];
}

function responseInvalid(): ParasutConnectorError {
  return new ParasutConnectorError(
    'PARASUT_RESPONSE_INVALID',
    'Paraşüt beklenmeyen bir yanıt döndürdü; hiçbir kayıt içe aktarılmadı.',
    502
  );
}

function configInvalid(message: string): ParasutConnectorError {
  return new ParasutConnectorError('PARASUT_CONFIG_INVALID', message, 400);
}

function sanitizedProviderError(status: number, oauth = false): ParasutConnectorError {
  if (oauth) {
    return new ParasutConnectorError(
      'PARASUT_OAUTH_FAILED',
      'Paraşüt yetkilendirmesi tamamlanamadı. Bağlantıyı yeniden yetkilendirin.',
      status
    );
  }
  if (status === 401) {
    return new ParasutConnectorError(
      'PARASUT_UNAUTHORIZED',
      'Paraşüt oturumu geçersiz veya süresi dolmuş. Bağlantıyı yeniden yetkilendirin.',
      401
    );
  }
  if (status === 403) {
    return new ParasutConnectorError(
      'PARASUT_FORBIDDEN',
      'Paraşüt bu işlem için erişim izni vermedi.',
      403
    );
  }
  if (status === 429) {
    return new ParasutConnectorError(
      'PARASUT_RATE_LIMITED',
      'Paraşüt istek sınırı aşıldı. Daha sonra yeniden deneyin.',
      429
    );
  }
  return new ParasutConnectorError(
    'PARASUT_UPSTREAM_UNAVAILABLE',
    'Paraşüt servisine şu anda ulaşılamıyor; hiçbir kayıt içe aktarılmadı.',
    status >= 500 && status <= 599 ? status : 502
  );
}

export function parasutEnvReadiness(
  env: Record<string, string | undefined> = process.env
): ParasutEnvironmentReadiness {
  const missing: ParasutEnvironmentReadiness['missing'] = [];
  if (!requiredText(env.PARASUT_CLIENT_ID)) missing.push('PARASUT_CLIENT_ID');
  if (!requiredText(env.PARASUT_CLIENT_SECRET)) missing.push('PARASUT_CLIENT_SECRET');
  if (!validRedirectUri(env.PARASUT_REDIRECT_URI)) missing.push('PARASUT_REDIRECT_URI');
  return { ready: missing.length === 0, missing };
}

export const getParasutEnvReadiness = parasutEnvReadiness;

export function parseParasutEnv(
  env: Record<string, string | undefined> = process.env
): ParasutOAuthEnvironment {
  const readiness = parasutEnvReadiness(env);
  if (!readiness.ready) {
    throw configInvalid(`Paraşüt sunucu ayarları eksik: ${readiness.missing.join(', ')}.`);
  }
  const redirectUri = requiredText(env.PARASUT_REDIRECT_URI)!;
  if (!validRedirectUri(redirectUri)) {
    throw configInvalid('PARASUT_REDIRECT_URI HTTPS callback adresi olmalıdır.');
  }
  return {
    clientId: requiredText(env.PARASUT_CLIENT_ID)!,
    clientSecret: requiredText(env.PARASUT_CLIENT_SECRET)!,
    redirectUri
  };
}

export function parseParasutSyncConfig(value: unknown): ParasutSyncConfig {
  const input = record(value);
  if (!input || input.provider !== 'parasut') {
    throw configInvalid('Paraşüt bağlantı yapılandırması geçersiz.');
  }
  const companyId = requiredText(input.companyId);
  const accessToken = requiredText(input.accessToken);
  const refreshToken = requiredText(input.refreshToken);
  const tokenExpiresAt = requiredText(input.tokenExpiresAt);
  if (!companyId || !/^\d+$/.test(companyId) || Number(companyId) <= 0) {
    throw configInvalid('Paraşüt firma numarası pozitif bir sayı olmalıdır.');
  }
  if (!accessToken || !refreshToken || !tokenExpiresAt || Number.isNaN(Date.parse(tokenExpiresAt))) {
    throw configInvalid('Paraşüt bağlantı jetonları eksik veya geçersiz.');
  }
  return {
    provider: 'parasut',
    companyId,
    companyName: optionalText(input.companyName),
    accessToken,
    refreshToken,
    tokenExpiresAt: new Date(tokenExpiresAt).toISOString()
  };
}

/** Pure authorization URL builder. `state` is mandatory for CSRF protection. */
export function buildParasutAuthorizationUrl(
  environment: ParasutOAuthEnvironment,
  state: string,
  apiBaseUrl = PARASUT_API_BASE_URL
): string {
  const safeState = requiredText(state);
  if (!safeState) throw configInvalid('Paraşüt yetkilendirmesi için state değeri zorunludur.');
  const url = new URL('/oauth/authorize', apiBaseUrl);
  url.searchParams.set('client_id', environment.clientId);
  url.searchParams.set('redirect_uri', environment.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', safeState);
  return url.toString();
}

export class ParasutConnector {
  private readonly fetchImpl: ParasutFetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly maxPages: number;
  private readonly apiBaseUrl: string;

  constructor(
    private readonly environment: ParasutOAuthEnvironment,
    dependencies: ParasutConnectorDependencies = {}
  ) {
    this.fetchImpl = dependencies.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep = dependencies.sleep ?? sleepDefault;
    this.now = dependencies.now ?? Date.now;
    this.maxRetries = dependencies.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxPages = dependencies.maxPages ?? DEFAULT_MAX_PAGES;
    this.apiBaseUrl = (dependencies.apiBaseUrl ?? PARASUT_API_BASE_URL).replace(/\/$/, '');
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > 10) {
      throw configInvalid('Paraşüt yeniden deneme sınırı 0 ile 10 arasında olmalıdır.');
    }
    if (!Number.isInteger(this.maxPages) || this.maxPages < 1) {
      throw configInvalid('Paraşüt sayfa sınırı pozitif bir sayı olmalıdır.');
    }
  }

  buildAuthorizationUrl(state: string): string {
    return buildParasutAuthorizationUrl(this.environment, state, this.apiBaseUrl);
  }

  async exchangeAuthorizationCode(code: string, signal?: AbortSignal): Promise<ParasutTokenSet> {
    const safeCode = requiredText(code);
    if (!safeCode) throw configInvalid('Paraşüt yetkilendirme kodu zorunludur.');
    const form = new FormData();
    form.set('grant_type', 'authorization_code');
    form.set('client_id', this.environment.clientId);
    form.set('client_secret', this.environment.clientSecret);
    form.set('code', safeCode);
    form.set('redirect_uri', this.environment.redirectUri);
    return this.requestToken(form, signal);
  }

  async refreshAccessToken(refreshToken: string, signal?: AbortSignal): Promise<ParasutTokenSet> {
    const safeRefreshToken = requiredText(refreshToken);
    if (!safeRefreshToken) throw configInvalid('Paraşüt yenileme jetonu zorunludur.');
    const form = new FormData();
    form.set('grant_type', 'refresh_token');
    form.set('client_id', this.environment.clientId);
    form.set('client_secret', this.environment.clientSecret);
    form.set('refresh_token', safeRefreshToken);
    return this.requestToken(form, signal);
  }

  async verifyCompanyAccess(
    config: Pick<ParasutSyncConfig, 'companyId' | 'accessToken'>
  ): Promise<ParasutCompany> {
    const companyId = requiredText(config.companyId);
    const accessToken = requiredText(config.accessToken);
    if (!companyId || !/^\d+$/.test(companyId) || !accessToken) {
      throw configInvalid('Paraşüt firma veya erişim bilgisi geçersiz.');
    }
    const payload = await this.authorizedJson('/v4/me?include=companies', accessToken);
    return this.companyFromMe(payload, companyId);
  }

  async sync(rawConfig: unknown, options: ParasutSyncOptions = {}): Promise<ParasutSyncResult> {
    let current = parseParasutSyncConfig(rawConfig);
    let tokenRefreshed = false;
    let retriedUnauthorized = false;
    let retryCount = 0;

    const applyToken = async (token: ParasutTokenSet) => {
      current = { ...current, ...token };
      tokenRefreshed = true;
      await options.onConfigUpdated?.(current);
    };

    if (Date.parse(current.tokenExpiresAt) <= this.now() + EXPIRY_SKEW_MS) {
      await applyToken(await this.refreshAccessToken(current.refreshToken, options.signal));
    }

    const authorized = async (path: string): Promise<unknown> => {
      await options.onProgress?.();
      try {
        return await this.authorizedJson(path, current.accessToken, {
          onRetry: () => { retryCount += 1; }
        }, options.signal);
      } catch (error) {
        if (
          error instanceof ParasutConnectorError
          && error.code === 'PARASUT_UNAUTHORIZED'
          && !retriedUnauthorized
        ) {
          retriedUnauthorized = true;
          await applyToken(await this.refreshAccessToken(current.refreshToken, options.signal));
          return this.authorizedJson(path, current.accessToken, {
            onRetry: () => { retryCount += 1; }
          }, options.signal);
        }
        throw error;
      }
    };

    const me = await authorized('/v4/me?include=companies');
    const company = this.companyFromMe(me, current.companyId);
    current = { ...current, companyName: company.name };

    const companyPath = `/v4/${encodeURIComponent(current.companyId)}`;
    const contacts = await this.fetchSnapshot(
      `${companyPath}/contacts`,
      { include: 'category' },
      authorized
    );
    const sales = await this.fetchSnapshot(
      `${companyPath}/sales_invoices`,
      {
        include: 'category,contact',
        sort: 'id',
        // API varsayılanı export faturalarını döndürmez.
        'filter[item_type]': 'invoice,refund,estimate,export'
      },
      authorized
    );
    const purchases = await this.fetchSnapshot(
      `${companyPath}/purchase_bills`,
      { include: 'category', sort: 'id' },
      authorized
    );

    const lookup = new Map<string, JsonApiResource>();
    const addResources = (resources: JsonApiResource[]) => {
      for (const resource of resources) {
        const key = resourceKey(resource);
        if (key) lookup.set(key, resource);
      }
    };
    addResources(contacts.data);
    addResources(contacts.included);
    addResources(sales.included);
    addResources(purchases.included);

    const excluded: ParasutExcludedStats = {
      cancelled: 0,
      estimate: 0,
      recurring: 0,
      unsupported: 0
    };
    const documents: CanonicalDocument[] = [];
    let includedSales = 0;
    let includedPurchases = 0;

    for (const invoice of sales.data) {
      const itemType = optionalText(attributes(invoice).item_type);
      if (!this.includeSalesType(itemType, excluded)) continue;
      documents.push(this.mapSalesInvoice(invoice, lookup, documents.length + 2));
      includedSales += 1;
    }
    for (const bill of purchases.data) {
      const itemType = optionalText(attributes(bill).item_type);
      if (!this.includePurchaseType(itemType, excluded)) continue;
      documents.push(this.mapPurchaseBill(bill, lookup, documents.length + 2));
      includedPurchases += 1;
    }

    const csv = toCanonicalCsv(documents);
    return {
      csv,
      rowCount: documents.length,
      columnCount: csv.slice(0, csv.indexOf('\n')).split(',').length,
      updatedConfig: current,
      stats: {
        company,
        fetched: {
          contacts: contacts.data.length,
          salesInvoices: sales.data.length,
          purchaseBills: purchases.data.length
        },
        included: {
          salesInvoices: includedSales,
          purchaseBills: includedPurchases
        },
        excluded,
        pages: {
          contacts: contacts.pages,
          salesInvoices: sales.pages,
          purchaseBills: purchases.pages
        },
        retryCount,
        tokenRefreshed
      }
    };
  }

  private async requestToken(form: FormData, signal?: AbortSignal): Promise<ParasutTokenSet> {
    const payload = await this.requestJson('/oauth/token', { method: 'POST', body: form, signal }, {}, true);
    const token = record(payload) as TokenPayload | null;
    const accessToken = requiredText(token?.access_token);
    const refreshToken = requiredText(token?.refresh_token);
    const expiresIn = positiveInteger(token?.expires_in);
    // A missing rotated refresh token must never silently retain the old one.
    if (!accessToken || !refreshToken || !expiresIn) throw responseInvalid();
    return {
      accessToken,
      refreshToken,
      tokenExpiresAt: new Date(this.now() + expiresIn * 1_000).toISOString()
    };
  }

  private async authorizedJson(
    path: string,
    accessToken: string,
    context: RequestContext = {},
    signal?: AbortSignal
  ): Promise<unknown> {
    return this.requestJson(path, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.api+json',
        Authorization: `Bearer ${accessToken}`
      },
      signal
    }, context);
  }

  private async requestJson(
    path: string,
    init: RequestInit,
    context: RequestContext = {},
    oauth = false
  ): Promise<unknown> {
    const url = new URL(path, this.apiBaseUrl).toString();
    let response: Response | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        response = await this.fetchImpl(url, init);
      } catch {
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        if (attempt < this.maxRetries) {
          context.onRetry?.();
          await this.sleep(Math.min(500 * (2 ** attempt), MAX_RETRY_DELAY_MS));
          continue;
        }
        // Never copy a transport exception: it can contain request headers/body.
        throw sanitizedProviderError(502, oauth);
      }
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt === this.maxRetries) break;
      context.onRetry?.();
      const retryAfter = this.retryAfterMilliseconds(response.headers.get('retry-after'));
      // Paraşüt resmi sınırı 10 saniyede 10 istektir. Retry-After yoksa
      // 429'da tüm pencereyi beklemek, 500 ms'lik hızlı tekrar döngüsünden
      // kaçınır ve gerçek senkronların sürekli hata vermesini önler.
      const backoff = response.status === 429
        ? MAX_RETRY_DELAY_MS
        : Math.min(500 * (2 ** attempt), MAX_RETRY_DELAY_MS);
      await this.sleep(retryAfter ?? backoff);
    }
    if (!response?.ok) throw sanitizedProviderError(response?.status ?? 502, oauth);
    try {
      return await response.json();
    } catch {
      throw responseInvalid();
    }
  }

  private retryAfterMilliseconds(header: string | null): number | null {
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
    }
    const date = Date.parse(header);
    if (Number.isNaN(date)) return null;
    return Math.min(Math.max(0, date - this.now()), MAX_RETRY_DELAY_MS);
  }

  private companyFromMe(payload: unknown, companyId: string): ParasutCompany {
    const body = record(payload);
    const data = body ? record(body.data) : null;
    if (!data) throw responseInvalid();
    const relationships = record(data.relationships);
    const companies = relationships ? record(relationships.companies) : null;
    const companyRefs = companies ? parseResourceArray(companies.data) : null;
    if (!companyRefs) throw responseInvalid();
    if (!companyRefs.some((company) => resourceId(company) === companyId && resourceType(company) === 'companies')) {
      throw new ParasutConnectorError(
        'PARASUT_COMPANY_NOT_AUTHORIZED',
        'Seçilen Paraşüt firmasına bu kullanıcıyla erişilemiyor.',
        403
      );
    }
    const included = parseResourceArray(body?.included ?? []);
    if (!included) throw responseInvalid();
    const company = included.find((candidate) => (
      resourceType(candidate) === 'companies' && resourceId(candidate) === companyId
    ));
    return { id: companyId, name: company ? optionalText(attributes(company).name) : null };
  }

  private async fetchSnapshot(
    path: string,
    query: Record<string, string>,
    authorized: (path: string) => Promise<unknown>
  ): Promise<SnapshotPageResult> {
    const allData: JsonApiResource[] = [];
    const allIncluded: JsonApiResource[] = [];
    let page = 1;
    let expectedTotalPages: number | null = null;
    let expectedTotalCount: number | null = null;

    for (;;) {
      const params = new URLSearchParams(query);
      params.set('page[number]', String(page));
      params.set('page[size]', String(PARASUT_PAGE_SIZE));
      const payload = await authorized(`${path}?${params.toString()}`);
      const body = record(payload) as JsonApiPage | null;
      const pageData = parseResourceArray(body?.data);
      const pageIncluded = parseResourceArray(body?.included ?? []);
      if (!body || !pageData || !pageIncluded) throw responseInvalid();

      const meta = record(body.meta);
      const totalPages = meta ? nonNegativeInteger(meta.total_pages) : null;
      const totalCount = meta ? nonNegativeInteger(meta.total_count) : null;
      const currentPage = meta ? positiveInteger(meta.current_page) : null;
      if (
        meta
        && (
          totalPages === null
          || totalCount === null
          || !currentPage
          || currentPage !== page
          || (totalPages === 0 && (page !== 1 || pageData.length !== 0))
        )
      ) throw responseInvalid();
      if (expectedTotalPages === null) expectedTotalPages = totalPages;
      if (expectedTotalCount === null) expectedTotalCount = totalCount;
      if (expectedTotalPages !== totalPages || expectedTotalCount !== totalCount) {
        throw new ParasutConnectorError(
          'PARASUT_SNAPSHOT_CHANGED',
          'Paraşüt verisi aktarım sırasında değişti; tutarsız snapshot kaydedilmedi. Yenileme yeniden denenebilir.',
          409
        );
      }
      if (totalPages !== null && totalPages > this.maxPages) {
        throw new ParasutConnectorError(
          'PARASUT_SNAPSHOT_LIMIT',
          'Paraşüt veri hacmi güvenli tam aktarım sınırını aşıyor; kısmi veri kaydedilmedi.',
          409
        );
      }

      allData.push(...pageData);
      allIncluded.push(...pageIncluded);
      const hasMore = totalPages !== null ? page < totalPages : pageData.length === PARASUT_PAGE_SIZE;
      if (!hasMore) {
        const unique = new Map<string, JsonApiResource>();
        for (const resource of allData) {
          const key = resourceKey(resource);
          if (!key) throw responseInvalid();
          unique.set(key, resource);
        }
        if (expectedTotalCount !== null && unique.size !== expectedTotalCount) {
          throw new ParasutConnectorError(
            'PARASUT_SNAPSHOT_CHANGED',
            'Paraşüt verisi aktarım sırasında değişti; tutarsız snapshot kaydedilmedi. Yenileme yeniden denenebilir.',
            409
          );
        }
        return { data: [...unique.values()], included: allIncluded, pages: page };
      }
      if (page >= this.maxPages) {
        throw new ParasutConnectorError(
          'PARASUT_SNAPSHOT_LIMIT',
          'Paraşüt veri hacmi güvenli tam aktarım sınırını aşıyor; kısmi veri kaydedilmedi.',
          409
        );
      }
      page += 1;
    }
  }

  private includeSalesType(itemType: string | null, excluded: ParasutExcludedStats): boolean {
    if (itemType === 'invoice' || itemType === 'export' || itemType === 'refund') return true;
    if (itemType === 'cancelled') excluded.cancelled += 1;
    else if (itemType === 'estimate') excluded.estimate += 1;
    else if (itemType?.startsWith('recurring_')) excluded.recurring += 1;
    else excluded.unsupported += 1;
    return false;
  }

  private includePurchaseType(itemType: string | null, excluded: ParasutExcludedStats): boolean {
    if (itemType === 'purchase_bill' || itemType === 'refund') return true;
    if (itemType === 'cancelled') excluded.cancelled += 1;
    else if (itemType?.startsWith('recurring_')) excluded.recurring += 1;
    else excluded.unsupported += 1;
    return false;
  }

  private relatedResource(
    resource: JsonApiResource,
    relationship: string,
    type: string,
    lookup: Map<string, JsonApiResource>
  ): JsonApiResource | null {
    const id = relationshipId(resource, relationship);
    return id ? lookup.get(`${type}:${id}`) ?? null : null;
  }

  private mapSalesInvoice(
    invoice: JsonApiResource,
    lookup: Map<string, JsonApiResource>,
    sourceRow: number
  ): CanonicalDocument {
    const values = attributes(invoice);
    const refund = values.item_type === 'refund';
    const contact = this.relatedResource(invoice, 'contact', 'contacts', lookup);
    const contactValues = contact ? attributes(contact) : {};
    const category = this.relatedResource(invoice, 'category', 'item_categories', lookup);
    return {
      documentType: 'sales_invoice',
      documentSubtype: refund ? 'sales_return' : null,
      documentTypeSource: 'explicit',
      documentNo: optionalText(values.invoice_no),
      documentDate: dateOnly(values.issue_date),
      dueDate: dateOnly(values.due_date),
      paymentDate: null,
      counterparty: optionalText(contactValues.name),
      taxNumber: optionalText(values.tax_number) ?? optionalText(contactValues.tax_number),
      description: optionalText(values.description),
      accountCode: null,
      category: category ? optionalText(attributes(category).name) : null,
      costType: null,
      currency: normalizeCurrency(values.currency),
      exchangeRate: finiteNumber(values.exchange_rate),
      netAmount: signed(values.before_taxes_total, refund),
      taxRate: null,
      taxAmount: signed(values.total_vat, refund),
      grossAmount: signed(values.net_total, refund),
      paymentStatus: optionalText(values.payment_status),
      paidAmount: null,
      openAmount: signed(values.remaining, refund),
      openItemType: optionalText(values.item_type),
      openCurrency: normalizeCurrency(values.currency),
      debitBaseAmount: null,
      creditBaseAmount: null,
      baseCurrency: null,
      quantity: null,
      unitPrice: null,
      discountRate: null,
      discountAmount: signed(values.total_discount, refund),
      sourceRow
    };
  }

  private mapPurchaseBill(
    bill: JsonApiResource,
    lookup: Map<string, JsonApiResource>,
    sourceRow: number
  ): CanonicalDocument {
    const values = attributes(bill);
    const refund = values.item_type === 'refund';
    const supplier = this.relatedResource(bill, 'supplier', 'contacts', lookup);
    const supplierValues = supplier ? attributes(supplier) : {};
    const category = this.relatedResource(bill, 'category', 'item_categories', lookup);
    return {
      documentType: 'purchase_invoice',
      documentSubtype: refund ? 'purchase_return' : null,
      documentTypeSource: 'explicit',
      documentNo: optionalText(values.invoice_no),
      documentDate: dateOnly(values.issue_date),
      dueDate: dateOnly(values.due_date),
      paymentDate: null,
      counterparty: optionalText(supplierValues.name),
      taxNumber: optionalText(supplierValues.tax_number),
      description: optionalText(values.description),
      accountCode: null,
      category: category ? optionalText(attributes(category).name) : null,
      costType: null,
      currency: normalizeCurrency(values.currency),
      exchangeRate: finiteNumber(values.exchange_rate),
      // PurchaseBill'de gross_total ara toplam, net_total genel toplamdır.
      // Kanonik maliyet KDV hariç tutulduğu için matrahı ara toplamdan alırız.
      netAmount: signed(values.gross_total, refund),
      taxRate: null,
      taxAmount: signed(values.total_vat, refund),
      grossAmount: signed(values.net_total, refund),
      paymentStatus: optionalText(values.payment_status),
      paidAmount: signed(values.total_paid, refund),
      openAmount: signed(values.remaining, refund),
      openItemType: optionalText(values.item_type),
      openCurrency: normalizeCurrency(values.currency),
      debitBaseAmount: null,
      creditBaseAmount: null,
      baseCurrency: null,
      quantity: null,
      unitPrice: null,
      discountRate: null,
      discountAmount: signed(values.total_discount, refund),
      sourceRow
    };
  }
}

export function createParasutConnector(
  environment: ParasutOAuthEnvironment = parseParasutEnv(),
  dependencies: ParasutConnectorDependencies = {}
): ParasutConnector {
  return new ParasutConnector(environment, dependencies);
}
