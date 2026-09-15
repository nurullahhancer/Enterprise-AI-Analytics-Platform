/**
 * Xero Accounting API read-only adapter.
 *
 * OAuth tokens never leave the server. A sync produces a complete canonical
 * invoice snapshot; partial or structurally invalid provider responses are
 * rejected before the previous dataset can be replaced.
 *
 * Official contracts:
 * - https://developer.xero.com/documentation/guides/oauth2/auth-flow/
 * - https://developer.xero.com/documentation/api/accounting/invoices
 */

import { CanonicalDocument, toCanonicalCsv } from '../accounting/canonical';

export const XERO_AUTHORIZE_URL = 'https://login.xero.com/identity/connect/authorize';
export const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token';
export const XERO_CONNECTIONS_URL = 'https://api.xero.com/connections';
export const XERO_API_BASE_URL = 'https://api.xero.com/api.xro/2.0';
export const XERO_OAUTH_SCOPE = 'openid profile email offline_access accounting.invoices.read';
export const XERO_PAGE_SIZE = 100;

const EXPIRY_SKEW_MS = 60_000;
const DEFAULT_MAX_PAGES = 100;
const DEFAULT_MAX_RETRIES = 3;
const MAX_RETRY_DELAY_MS = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface XeroOAuthEnvironment {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface XeroEnvironmentReadiness {
  ready: boolean;
  missing: Array<'XERO_CLIENT_ID' | 'XERO_CLIENT_SECRET' | 'XERO_REDIRECT_URI'>;
}

export interface XeroTokenSet {
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: string;
}

export interface XeroSyncConfig extends XeroTokenSet {
  provider: 'xero';
  tenantId: string;
  tenantName: string | null;
  connectionId: string | null;
}

export interface XeroTenant {
  connectionId: string;
  tenantId: string;
  tenantName: string;
  tenantType: 'ORGANISATION';
}

export interface XeroSyncResult {
  csv: string;
  rowCount: number;
  columnCount: number;
  updatedConfig: XeroSyncConfig;
  stats: {
    tenant: XeroTenant;
    fetched: number;
    included: { salesInvoices: number; purchaseBills: number };
    excluded: Record<string, number>;
    pages: number;
    retryCount: number;
    tokenRefreshed: boolean;
  };
}

export type XeroFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface XeroConnectorDependencies {
  fetch?: XeroFetch;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
  maxPages?: number;
  authorizeUrl?: string;
  tokenUrl?: string;
  connectionsUrl?: string;
  apiBaseUrl?: string;
}

export interface XeroSyncOptions {
  signal?: AbortSignal;
  onConfigUpdated?: (config: XeroSyncConfig) => Promise<void>;
  onProgress?: () => Promise<void>;
}

export type XeroErrorCode =
  | 'XERO_CONFIG_INVALID'
  | 'XERO_OAUTH_FAILED'
  | 'XERO_UNAUTHORIZED'
  | 'XERO_FORBIDDEN'
  | 'XERO_TENANT_NOT_AUTHORIZED'
  | 'XERO_TENANT_SELECTION_REQUIRED'
  | 'XERO_RATE_LIMITED'
  | 'XERO_UPSTREAM_UNAVAILABLE'
  | 'XERO_RESPONSE_INVALID'
  | 'XERO_SNAPSHOT_CHANGED'
  | 'XERO_SNAPSHOT_LIMIT';

export class XeroConnectorError extends Error {
  constructor(
    public readonly code: XeroErrorCode,
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = 'XeroConnectorError';
  }
}

interface TokenPayload {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

interface RequestContext {
  oauth?: boolean;
  onRetry?: () => void;
}

const sleepDefault = (milliseconds: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, milliseconds);
});

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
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

function validRedirectUri(value: unknown): boolean {
  const raw = text(value);
  if (!raw) return false;
  try {
    const url = new URL(raw);
    const secure = url.protocol === 'https:';
    // Xero permits http://localhost for development, but explicitly does not
    // accept 127.0.0.1 as an OAuth redirect host.
    const localDevelopment = process.env.NODE_ENV !== 'production'
      && url.protocol === 'http:'
      && url.hostname === 'localhost';
    return (secure || localDevelopment)
      && url.pathname.endsWith('/api/accounting/oauth/xero/callback');
  } catch {
    return false;
  }
}

function responseInvalid(): XeroConnectorError {
  return new XeroConnectorError(
    'XERO_RESPONSE_INVALID',
    'Xero beklenmeyen bir yanıt döndürdü; hiçbir kayıt içe aktarılmadı.',
    502
  );
}

function configInvalid(message: string): XeroConnectorError {
  return new XeroConnectorError('XERO_CONFIG_INVALID', message, 400);
}

function providerError(status: number, oauth = false): XeroConnectorError {
  if (oauth) {
    return new XeroConnectorError(
      'XERO_OAUTH_FAILED',
      'Xero yetkilendirmesi tamamlanamadı. Bağlantıyı yeniden yetkilendirin.',
      status >= 400 && status <= 599 ? status : 502
    );
  }
  if (status === 401) {
    return new XeroConnectorError(
      'XERO_UNAUTHORIZED',
      'Xero oturumu geçersiz veya süresi dolmuş. Bağlantıyı yeniden yetkilendirin.',
      401
    );
  }
  if (status === 403) {
    return new XeroConnectorError('XERO_FORBIDDEN', 'Xero bu işlem için erişim izni vermedi.', 403);
  }
  if (status === 429) {
    return new XeroConnectorError(
      'XERO_RATE_LIMITED',
      'Xero istek sınırı aşıldı. Otomatik yenileme daha sonra yeniden denenecek.',
      429
    );
  }
  return new XeroConnectorError(
    'XERO_UPSTREAM_UNAVAILABLE',
    'Xero servisine şu anda ulaşılamıyor; hiçbir kayıt içe aktarılmadı.',
    status >= 500 && status <= 599 ? status : 502
  );
}

function dateOnly(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const dotNet = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(raw);
  const parsed = dotNet ? new Date(Number(dotNet[1])) : new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function normalizeCurrency(value: unknown): string | null {
  const currency = text(value)?.toUpperCase() ?? null;
  return currency === 'TRL' ? 'TRY' : currency;
}

function retryDelay(response: Response, attempt: number): number {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    return Math.min(Number(retryAfter) * 1_000, MAX_RETRY_DELAY_MS);
  }
  return Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

function firstLineDescription(invoice: Record<string, unknown>): string | null {
  const items = invoice.LineItems;
  if (!Array.isArray(items)) return null;
  const descriptions = items
    .map((item) => text(record(item)?.Description))
    .filter((item): item is string => Boolean(item));
  if (descriptions.length === 0) return null;
  return descriptions.slice(0, 3).join(' · ').slice(0, 1_000);
}

function authenticationEventId(accessToken: string): string | null {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = record(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
    const eventId = text(payload?.authentication_event_id);
    return eventId && UUID.test(eventId) ? eventId : null;
  } catch {
    return null;
  }
}

export function xeroEnvReadiness(
  env: Record<string, string | undefined> = process.env
): XeroEnvironmentReadiness {
  const missing: XeroEnvironmentReadiness['missing'] = [];
  if (!text(env.XERO_CLIENT_ID)) missing.push('XERO_CLIENT_ID');
  if (!text(env.XERO_CLIENT_SECRET)) missing.push('XERO_CLIENT_SECRET');
  if (!validRedirectUri(env.XERO_REDIRECT_URI)) missing.push('XERO_REDIRECT_URI');
  return { ready: missing.length === 0, missing };
}

export const getXeroEnvReadiness = xeroEnvReadiness;

export function parseXeroEnv(
  env: Record<string, string | undefined> = process.env
): XeroOAuthEnvironment {
  const readiness = xeroEnvReadiness(env);
  if (!readiness.ready) {
    throw configInvalid(`Xero sunucu ayarları eksik: ${readiness.missing.join(', ')}.`);
  }
  return {
    clientId: text(env.XERO_CLIENT_ID)!,
    clientSecret: text(env.XERO_CLIENT_SECRET)!,
    redirectUri: text(env.XERO_REDIRECT_URI)!
  };
}

export function parseXeroSyncConfig(value: unknown): XeroSyncConfig {
  const input = record(value);
  if (!input || input.provider !== 'xero') throw configInvalid('Xero bağlantı yapılandırması geçersiz.');
  const tenantId = text(input.tenantId);
  const connectionId = text(input.connectionId);
  const accessToken = text(input.accessToken);
  const refreshToken = text(input.refreshToken);
  const tokenExpiresAt = text(input.tokenExpiresAt);
  if (!tenantId || !UUID.test(tenantId)) throw configInvalid('Xero şirket kimliği geçersiz.');
  if (connectionId && !UUID.test(connectionId)) throw configInvalid('Xero bağlantı kimliği geçersiz.');
  if (!accessToken || !refreshToken || !tokenExpiresAt || Number.isNaN(Date.parse(tokenExpiresAt))) {
    throw configInvalid('Xero bağlantı jetonları eksik veya geçersiz.');
  }
  return {
    provider: 'xero',
    tenantId,
    tenantName: text(input.tenantName),
    connectionId,
    accessToken,
    refreshToken,
    tokenExpiresAt: new Date(tokenExpiresAt).toISOString()
  };
}

export function buildXeroAuthorizationUrl(
  environment: XeroOAuthEnvironment,
  state: string,
  authorizeUrl = XERO_AUTHORIZE_URL
): string {
  const safeState = text(state);
  if (!safeState) throw configInvalid('Xero yetkilendirmesi için state değeri zorunludur.');
  const url = new URL(authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', environment.clientId);
  url.searchParams.set('redirect_uri', environment.redirectUri);
  url.searchParams.set('scope', XERO_OAUTH_SCOPE);
  url.searchParams.set('state', safeState);
  return url.toString();
}

export class XeroConnector {
  private readonly fetchImpl: XeroFetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly maxPages: number;
  private readonly authorizeUrl: string;
  private readonly tokenUrl: string;
  private readonly connectionsUrl: string;
  private readonly apiBaseUrl: string;

  constructor(
    private readonly environment: XeroOAuthEnvironment,
    dependencies: XeroConnectorDependencies = {}
  ) {
    this.fetchImpl = dependencies.fetch ?? globalThis.fetch.bind(globalThis);
    this.sleep = dependencies.sleep ?? sleepDefault;
    this.now = dependencies.now ?? Date.now;
    this.maxRetries = dependencies.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxPages = dependencies.maxPages ?? DEFAULT_MAX_PAGES;
    this.authorizeUrl = dependencies.authorizeUrl ?? XERO_AUTHORIZE_URL;
    this.tokenUrl = dependencies.tokenUrl ?? XERO_TOKEN_URL;
    this.connectionsUrl = dependencies.connectionsUrl ?? XERO_CONNECTIONS_URL;
    this.apiBaseUrl = (dependencies.apiBaseUrl ?? XERO_API_BASE_URL).replace(/\/$/, '');
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > 10) {
      throw configInvalid('Xero yeniden deneme sınırı 0 ile 10 arasında olmalıdır.');
    }
    if (!Number.isInteger(this.maxPages) || this.maxPages < 1) {
      throw configInvalid('Xero sayfa sınırı pozitif bir sayı olmalıdır.');
    }
  }

  buildAuthorizationUrl(state: string): string {
    return buildXeroAuthorizationUrl(this.environment, state, this.authorizeUrl);
  }

  async exchangeAuthorizationCode(code: string, signal?: AbortSignal): Promise<XeroTokenSet> {
    const safeCode = text(code);
    if (!safeCode) throw configInvalid('Xero yetkilendirme kodu zorunludur.');
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: safeCode,
      redirect_uri: this.environment.redirectUri
    });
    return this.requestToken(form, signal);
  }

  async refreshAccessToken(refreshToken: string, signal?: AbortSignal): Promise<XeroTokenSet> {
    const safeRefreshToken = text(refreshToken);
    if (!safeRefreshToken) throw configInvalid('Xero yenileme jetonu zorunludur.');
    return this.requestToken(new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: safeRefreshToken
    }), signal);
  }

  async listAuthorizedTenants(accessToken: string, signal?: AbortSignal): Promise<XeroTenant[]> {
    const safeToken = text(accessToken);
    if (!safeToken) throw configInvalid('Xero erişim jetonu zorunludur.');
    // GET /connections may include tenants connected in older OAuth runs.
    // Filter by this token's authentication event so the callback can never
    // attach an old/other company merely because it appears first in the list.
    const authEventId = authenticationEventId(safeToken);
    if (!authEventId) throw responseInvalid();
    const connectionsUrl = new URL(this.connectionsUrl);
    connectionsUrl.searchParams.set('authEventId', authEventId);
    const payload = await this.requestJson(connectionsUrl.toString(), {
      headers: { Authorization: `Bearer ${safeToken}`, Accept: 'application/json' },
      signal
    });
    if (!Array.isArray(payload)) throw responseInvalid();
    const tenants: XeroTenant[] = [];
    for (const item of payload) {
      const value = record(item);
      const connectionId = text(value?.id);
      const tenantId = text(value?.tenantId);
      const tenantName = text(value?.tenantName);
      const tenantType = text(value?.tenantType)?.toUpperCase();
      if (tenantType !== 'ORGANISATION') continue;
      if (!connectionId || !tenantId || !tenantName || !UUID.test(connectionId) || !UUID.test(tenantId)) {
        throw responseInvalid();
      }
      tenants.push({ connectionId, tenantId, tenantName, tenantType: 'ORGANISATION' });
    }
    return tenants;
  }

  async requireSingleTenant(accessToken: string, signal?: AbortSignal): Promise<XeroTenant> {
    const tenants = await this.listAuthorizedTenants(accessToken, signal);
    if (tenants.length === 0) {
      throw new XeroConnectorError(
        'XERO_TENANT_NOT_AUTHORIZED',
        'Xero hesabında erişime açılmış bir şirket bulunamadı.',
        403
      );
    }
    if (tenants.length > 1) {
      throw new XeroConnectorError(
        'XERO_TENANT_SELECTION_REQUIRED',
        'Birden fazla Xero şirketi seçildi. Yanlış firmaya bağlanmamak için yalnız bir şirket seçerek yeniden yetkilendirin.',
        409
      );
    }
    return tenants[0];
  }

  async sync(rawConfig: unknown, options: XeroSyncOptions = {}): Promise<XeroSyncResult> {
    let current = parseXeroSyncConfig(rawConfig);
    let tokenRefreshed = false;
    let retriedUnauthorized = false;
    let retryCount = 0;

    const applyToken = async (token: XeroTokenSet) => {
      current = { ...current, ...token };
      tokenRefreshed = true;
      await options.onConfigUpdated?.(current);
    };
    if (Date.parse(current.tokenExpiresAt) <= this.now() + EXPIRY_SKEW_MS) {
      await applyToken(await this.refreshAccessToken(current.refreshToken, options.signal));
    }

    const authorized = async (url: string): Promise<unknown> => {
      await options.onProgress?.();
      try {
        return await this.requestJson(url, {
          headers: {
            Authorization: `Bearer ${current.accessToken}`,
            Accept: 'application/json',
            'xero-tenant-id': current.tenantId
          },
          signal: options.signal
        }, { onRetry: () => { retryCount += 1; } });
      } catch (error) {
        if (error instanceof XeroConnectorError && error.code === 'XERO_UNAUTHORIZED' && !retriedUnauthorized) {
          retriedUnauthorized = true;
          await applyToken(await this.refreshAccessToken(current.refreshToken, options.signal));
          return this.requestJson(url, {
            headers: {
              Authorization: `Bearer ${current.accessToken}`,
              Accept: 'application/json',
              'xero-tenant-id': current.tenantId
            },
            signal: options.signal
          }, { onRetry: () => { retryCount += 1; } });
        }
        throw error;
      }
    };

    const tenant = await this.verifyTenant(current, authorized);
    current = { ...current, tenantName: tenant.tenantName, connectionId: tenant.connectionId };
    const invoices: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let pages = 0;
    for (let page = 1; page <= this.maxPages; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/Invoices`);
      url.searchParams.set('page', String(page));
      const payload = record(await authorized(url.toString()));
      const pageItems = payload?.Invoices;
      if (!Array.isArray(pageItems) || pageItems.some((item) => !record(item))) throw responseInvalid();
      pages += 1;
      for (const item of pageItems as Record<string, unknown>[]) {
        const id = text(item.InvoiceID);
        if (!id || !UUID.test(id)) throw responseInvalid();
        if (seen.has(id)) {
          throw new XeroConnectorError(
            'XERO_SNAPSHOT_CHANGED',
            'Xero verisi çekim sırasında değişti; tutarlı snapshot için işlem yeniden denenecek.',
            409
          );
        }
        seen.add(id);
        invoices.push(item);
      }
      if (pageItems.length < XERO_PAGE_SIZE) break;
      if (page === this.maxPages) {
        throw new XeroConnectorError(
          'XERO_SNAPSHOT_LIMIT',
          'Xero fatura sayısı güvenli snapshot sınırını aştı; eksik veri yayımlanmadı.',
          422
        );
      }
    }

    const excluded: Record<string, number> = {};
    const documents: CanonicalDocument[] = [];
    let salesInvoices = 0;
    let purchaseBills = 0;
    for (const invoice of invoices) {
      const status = text(invoice.Status)?.toUpperCase() ?? 'UNKNOWN';
      const type = text(invoice.Type)?.toUpperCase();
      if (!['AUTHORISED', 'PAID'].includes(status)) {
        excluded[status] = (excluded[status] ?? 0) + 1;
        continue;
      }
      if (type !== 'ACCREC' && type !== 'ACCPAY') {
        excluded.UNSUPPORTED_TYPE = (excluded.UNSUPPORTED_TYPE ?? 0) + 1;
        continue;
      }
      documents.push(this.mapInvoice(invoice, documents.length + 2));
      if (type === 'ACCREC') salesInvoices += 1;
      else purchaseBills += 1;
    }

    const csv = toCanonicalCsv(documents);
    return {
      csv,
      rowCount: documents.length,
      columnCount: csv.slice(0, csv.indexOf('\n')).split(',').length,
      updatedConfig: current,
      stats: {
        tenant,
        fetched: invoices.length,
        included: { salesInvoices, purchaseBills },
        excluded,
        pages,
        retryCount,
        tokenRefreshed
      }
    };
  }

  private async verifyTenant(
    config: XeroSyncConfig,
    authorized: (url: string) => Promise<unknown>
  ): Promise<XeroTenant> {
    const payload = await authorized(this.connectionsUrl);
    if (!Array.isArray(payload)) throw responseInvalid();
    const match = payload.map(record).find((item) => text(item?.tenantId) === config.tenantId);
    const connectionId = text(match?.id);
    const tenantName = text(match?.tenantName);
    const tenantType = text(match?.tenantType)?.toUpperCase();
    if (!match || !connectionId || !tenantName || tenantType !== 'ORGANISATION') {
      throw new XeroConnectorError(
        'XERO_TENANT_NOT_AUTHORIZED',
        'Xero bağlantısının bu şirkete erişimi kaldırılmış. Bağlantıyı yeniden yetkilendirin.',
        403
      );
    }
    if (!UUID.test(connectionId)) throw responseInvalid();
    return { connectionId, tenantId: config.tenantId, tenantName, tenantType: 'ORGANISATION' };
  }

  private mapInvoice(invoice: Record<string, unknown>, sourceRow: number): CanonicalDocument {
    const type = text(invoice.Type)?.toUpperCase();
    const contact = record(invoice.Contact);
    return {
      documentType: type === 'ACCREC' ? 'sales_invoice' : 'purchase_invoice',
      documentSubtype: null,
      documentTypeSource: 'explicit',
      documentNo: text(invoice.InvoiceNumber),
      documentDate: dateOnly(invoice.DateString ?? invoice.Date),
      dueDate: dateOnly(invoice.DueDateString ?? invoice.DueDate),
      paymentDate: null,
      counterparty: text(contact?.Name),
      taxNumber: text(contact?.TaxNumber),
      description: text(invoice.Reference) ?? firstLineDescription(invoice),
      accountCode: null,
      category: null,
      costType: null,
      currency: normalizeCurrency(invoice.CurrencyCode),
      exchangeRate: finiteNumber(invoice.CurrencyRate),
      netAmount: finiteNumber(invoice.SubTotal),
      taxRate: null,
      taxAmount: finiteNumber(invoice.TotalTax),
      grossAmount: finiteNumber(invoice.Total),
      paymentStatus: text(invoice.Status)?.toLowerCase() ?? null,
      paidAmount: finiteNumber(invoice.AmountPaid),
      openAmount: finiteNumber(invoice.AmountDue),
      openItemType: type ?? null,
      openCurrency: normalizeCurrency(invoice.CurrencyCode),
      debitBaseAmount: null,
      creditBaseAmount: null,
      baseCurrency: null,
      quantity: null,
      unitPrice: null,
      discountRate: null,
      discountAmount: finiteNumber(invoice.TotalDiscount),
      sourceRow
    };
  }

  private async requestToken(form: URLSearchParams, signal?: AbortSignal): Promise<XeroTokenSet> {
    const authorization = Buffer.from(
      `${this.environment.clientId}:${this.environment.clientSecret}`,
      'utf8'
    ).toString('base64');
    const payload = record(await this.requestJson(this.tokenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authorization}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString(),
      signal
    }, { oauth: true }));
    const accessToken = text((payload as TokenPayload | null)?.access_token);
    const refreshToken = text((payload as TokenPayload | null)?.refresh_token);
    const expiresIn = positiveInteger((payload as TokenPayload | null)?.expires_in);
    if (!accessToken || !refreshToken || !expiresIn) throw responseInvalid();
    return {
      accessToken,
      refreshToken,
      tokenExpiresAt: new Date(this.now() + expiresIn * 1_000).toISOString()
    };
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    context: RequestContext = {}
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, init);
      } catch (error) {
        if (init.signal?.aborted) throw error;
        if (attempt < this.maxRetries) {
          context.onRetry?.();
          await this.sleep(Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS));
          continue;
        }
        throw providerError(502, context.oauth);
      }
      if (!response.ok) {
        if ((response.status === 429 || response.status >= 500) && attempt < this.maxRetries) {
          context.onRetry?.();
          await this.sleep(retryDelay(response, attempt));
          continue;
        }
        throw providerError(response.status, context.oauth);
      }
      try {
        return await response.json();
      } catch {
        throw responseInvalid();
      }
    }
  }
}

export function createXeroConnector(
  environment: XeroOAuthEnvironment = parseXeroEnv(),
  dependencies: XeroConnectorDependencies = {}
): XeroConnector {
  return new XeroConnector(environment, dependencies);
}
