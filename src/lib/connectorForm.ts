import type { CanonicalField } from './accountingImport';

/**
 * Konnektör formunun saf mantığı.
 *
 * Yapılandırma kurma ve doğrulama, arayüz bileşeninden ayrı tutulur: bu
 * kısım gerçekten test edilebilir ve kimlik bilgisi taşıyan bir alanın
 * yanlışlıkla adrese ya da yanlış tipe düşmesi testle yakalanır.
 */

export type ConnectorType = 'api' | 'postgresql' | 'mysql' | 'mssql' | 'rest_auth' | 'parasut' | 'trendyol' | 'turkcell_muhasebe';

/**
 * Trendyol satici hesabi. Kimlik bilgileri yalnizca sifreli yapilandirmada
 * durur; `sellerId` zorunlu `User-Agent` basliginda da kullanildigi icin
 * ayri bir alan olarak tutulur.
 */
export interface TrendyolFormState {
  sellerId: string;
  apiKey: string;
  apiSecret: string;
  lookbackDays: string;
}

export interface TurkcellFormState {
  username: string;
  password: string;
  direction: 'gelen' | 'giden';
  useTestEnvironment: boolean;
}

export const EMPTY_TURKCELL: TurkcellFormState = { username: '', password: '', direction: 'giden', useTestEnvironment: true };

export const EMPTY_TRENDYOL: TrendyolFormState = { sellerId: '', apiKey: '', apiSecret: '', lookbackDays: '365' };

export type RestAuthType = 'none' | 'bearer' | 'header' | 'basic' | 'oauth2_client_credentials';
export type PaginationMode = 'none' | 'page' | 'offset' | 'cursor' | 'record_cursor' | 'link';
export type CommercePreset = 'none' | 'shopify_orders' | 'woocommerce_orders';

export interface RestAuthFormState {
  url: string;
  authType: RestAuthType;
  token: string;
  headerName: string;
  username: string;
  password: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
  dataPath: string;
  paginationMode: PaginationMode;
  pageParam: string;
  sizeParam: string;
  pageSize: string;
  cursorParam: string;
  cursorPath: string;
  cursorField: string;
  vendorPreset: CommercePreset;
  incrementalEnabled: boolean;
  watermarkParam: string;
  watermarkField: string;
  uniqueKey: string;
}

/**
 * Muhasebe bağlaması: bağlantı bir kez işaretlenince her senkron ham veri
 * yerine kanonik muhasebe veri seti üretir.
 */
export interface AccountingFormState {
  enabled: boolean;
  profileKey: string;
  defaultDocumentType: string;
  /** Bir kez seçilir; sonraki otomatik senkronlarda yeniden kullanılır. */
  mapping?: Partial<Record<CanonicalField, string>>;
}

export const EMPTY_ACCOUNTING: AccountingFormState = {
  enabled: false,
  profileKey: '',
  defaultDocumentType: '',
  mapping: {}
};

export interface SqlFormState {
  host: string;
  port: string;
  database: string;
  username: string;
  password: string;
  query: string;
  sslMode: 'require' | 'verify-full';
}

export interface MsSqlSelectQueryResult {
  ok: boolean;
  query?: string;
  error?: string;
}

function safeMsSqlIdentifier(value: string, label: string): { ok: boolean; quoted?: string; error?: string } {
  const text = value.trim();
  // ERP nesnelerinde bosluk, tire, $, # ve @ gorulebilir. Noktalivirgul,
  // koseli parantez ve yorum karakterleri secimden SQL'e tasinmaz; kesif
  // sonucundan gelse bile istemci girdisine guvenilmez.
  if (!text || text.length > 128 || !/^[\p{L}\p{N}_@$# .-]+$/u.test(text) || /--|\/\*/.test(text)) {
    return { ok: false, error: `${label} adı güvenli bir SQL tanımlayıcısı değil.` };
  }
  return { ok: true, quoted: `[${text}]` };
}

/** Şema sihirbazındaki seçimlerden yazma yetkisi olmayan tek SELECT üretir. */
export function buildMsSqlSelectQuery(
  schema: string,
  table: string,
  columns: string[]
): MsSqlSelectQueryResult {
  const safeSchema = safeMsSqlIdentifier(schema, 'Şema');
  if (!safeSchema.ok) return { ok: false, error: safeSchema.error };
  const safeTable = safeMsSqlIdentifier(table, 'Tablo');
  if (!safeTable.ok) return { ok: false, error: safeTable.error };
  const uniqueColumns = [...new Set(columns.map((column) => column.trim()).filter(Boolean))];
  if (uniqueColumns.length === 0) return { ok: false, error: 'En az bir kolon seçin.' };
  if (uniqueColumns.length > 100) return { ok: false, error: 'En fazla 100 kolon seçilebilir.' };
  const quotedColumns: string[] = [];
  for (const column of uniqueColumns) {
    const safeColumn = safeMsSqlIdentifier(column, 'Kolon');
    if (!safeColumn.ok) return { ok: false, error: safeColumn.error };
    quotedColumns.push(safeColumn.quoted!);
  }
  return {
    ok: true,
    query: `SELECT ${quotedColumns.join(', ')} FROM ${safeSchema.quoted}.${safeTable.quoted}`
  };
}

export const EMPTY_REST_AUTH: RestAuthFormState = {
  url: '',
  authType: 'bearer',
  token: '',
  headerName: 'X-Api-Key',
  username: '',
  password: '',
  tokenUrl: '',
  clientId: '',
  clientSecret: '',
  scope: '',
  dataPath: 'data',
  paginationMode: 'page',
  pageParam: 'page',
  sizeParam: 'limit',
  pageSize: '100',
  cursorParam: 'cursor',
  cursorPath: 'next_cursor',
  cursorField: 'id',
  vendorPreset: 'none',
  incrementalEnabled: false,
  watermarkParam: 'updated_since',
  watermarkField: 'updated_at',
  uniqueKey: 'id'
};

/** Seçilen mağaza için sırları doldurmadan güvenli sipariş preset'ini uygular. */
export function applyCommercePreset(form: RestAuthFormState, preset: CommercePreset): RestAuthFormState {
  if (preset === 'shopify_orders') {
    return {
      ...form,
      vendorPreset: preset,
      authType: 'header',
      headerName: 'X-Shopify-Access-Token',
      dataPath: 'orders',
      paginationMode: 'link',
      sizeParam: 'limit',
      pageSize: '250',
      incrementalEnabled: true,
      watermarkParam: 'updated_at_min',
      watermarkField: 'updated_at',
      uniqueKey: 'id'
    };
  }
  if (preset === 'woocommerce_orders') {
    return {
      ...form,
      vendorPreset: preset,
      authType: 'basic',
      dataPath: '',
      paginationMode: 'page',
      pageParam: 'page',
      sizeParam: 'per_page',
      pageSize: '100',
      incrementalEnabled: true,
      watermarkParam: 'modified_after',
      watermarkField: 'date_modified_gmt',
      uniqueKey: 'id'
    };
  }
  return { ...form, vendorPreset: 'none' };
}

/**
 * Proje `strict` modda derlenmediği için ayrıştırılmış birleşim (discriminated
 * union) daraltması güvenilir çalışmıyor; sonuç bu yüzden tek bir şekil olarak
 * modellenir: `ok` true ise `config`, değilse `error` doludur.
 */
export interface BuildResult {
  ok: boolean;
  config?: Record<string, unknown>;
  error?: string;
}

interface UrlResult {
  ok: boolean;
  url?: string;
  error?: string;
}

function normalizeHttpsUrl(rawUrl: string, label: string): UrlResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: `${label} zorunludur.` };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: `Geçerli bir ${label.toLocaleLowerCase('tr-TR')} girin.` };
  }
  if (url.protocol !== 'https:') return { ok: false, error: `${label} HTTPS olmalıdır.` };
  if (url.username || url.password) {
    return { ok: false, error: 'Adres içinde kullanıcı adı veya parola taşınamaz.' };
  }
  // Kimlik bilgisi adres parametresinde taşınmamalı: adresler loglara ve
  // proxy kayıtlarına sızar. Sunucu da bunu reddediyor; kullanıcıya hatayı
  // isteği göndermeden önce göstermek daha iyi.
  const sensitive = /(^|[_-])(api[_-]?key|access[_-]?token|token|secret|password|passwd|credential|signature|sig|auth)($|[_-])/i;
  if ([...url.searchParams.keys()].some((key) => sensitive.test(key))) {
    return { ok: false, error: 'Kimlik bilgilerini adres parametresi yerine kimlik doğrulama alanlarına girin.' };
  }
  return { ok: true, url: url.toString() };
}

export function buildRestAuthConfig(form: RestAuthFormState): BuildResult {
  const normalized = normalizeHttpsUrl(form.url, 'Veri adresi');
  if (!normalized.ok) return { ok: false, error: normalized.error };

  const config: Record<string, unknown> = {
    url: normalized.url,
    authType: form.authType,
    paginationMode: form.paginationMode
  };
  if (form.vendorPreset !== 'none') config.vendorPreset = form.vendorPreset;
  if (form.dataPath.trim()) config.dataPath = form.dataPath.trim();

  if (form.authType === 'bearer') {
    if (!form.token.trim()) return { ok: false, error: 'Erişim anahtarı zorunludur.' };
    config.token = form.token.trim();
  } else if (form.authType === 'header') {
    if (!form.headerName.trim()) return { ok: false, error: 'Başlık adı zorunludur.' };
    if (!/^[A-Za-z0-9-]+$/.test(form.headerName.trim())) {
      return { ok: false, error: 'Başlık adı yalnızca harf, rakam ve tire içerebilir.' };
    }
    if (!form.token.trim()) return { ok: false, error: 'Başlık değeri zorunludur.' };
    config.headerName = form.headerName.trim();
    config.token = form.token.trim();
  } else if (form.authType === 'basic') {
    if (!form.username.trim() || !form.password) return { ok: false, error: 'Kullanıcı adı ve parola zorunludur.' };
    config.username = form.username.trim();
    config.password = form.password;
  } else if (form.authType === 'oauth2_client_credentials') {
    const tokenUrl = normalizeHttpsUrl(form.tokenUrl, 'Token adresi');
    if (!tokenUrl.ok) return { ok: false, error: tokenUrl.error };
    if (!form.clientId.trim() || !form.clientSecret) return { ok: false, error: 'Client ID ve client secret zorunludur.' };
    config.tokenUrl = tokenUrl.url;
    config.clientId = form.clientId.trim();
    config.clientSecret = form.clientSecret;
    if (form.scope.trim()) config.scope = form.scope.trim();
  }

  if (form.paginationMode === 'page' || form.paginationMode === 'offset') {
    config.pageParam = form.pageParam.trim() || (form.paginationMode === 'page' ? 'page' : 'offset');
    config.sizeParam = form.sizeParam.trim() || 'limit';
    config.pageSize = Number(form.pageSize) > 0 ? Number(form.pageSize) : 100;
  } else if (form.paginationMode === 'cursor') {
    config.cursorParam = form.cursorParam.trim() || 'cursor';
    config.cursorPath = form.cursorPath.trim() || 'next_cursor';
    config.sizeParam = form.sizeParam.trim() || 'limit';
    config.pageSize = Number(form.pageSize) > 0 ? Number(form.pageSize) : 100;
  } else if (form.paginationMode === 'record_cursor') {
    config.cursorParam = form.cursorParam.trim() || 'since_id';
    config.cursorField = form.cursorField.trim() || 'id';
    config.sizeParam = form.sizeParam.trim() || 'limit';
    config.pageSize = Number(form.pageSize) > 0 ? Number(form.pageSize) : 100;
  }

  if (form.incrementalEnabled) {
    if (!form.watermarkParam.trim() || !form.watermarkField.trim() || !form.uniqueKey.trim()) {
      return { ok: false, error: 'Incremental senkron için watermark parametresi, alanı ve benzersiz anahtar zorunludur.' };
    }
    config.incremental = {
      watermarkParam: form.watermarkParam.trim(),
      watermarkField: form.watermarkField.trim(),
      uniqueKey: form.uniqueKey.trim(),
      lookbackSeconds: form.vendorPreset === 'none' ? 0 : 300
    };
  }

  return { ok: true, config };
}

/** Form durumundan sunucunun beklediği muhasebe bloğunu kurar. */
export function buildAccountingBinding(form: AccountingFormState | undefined): Record<string, unknown> | null {
  if (!form || !form.enabled) return null;
  const binding: Record<string, unknown> = {};
  if (form.profileKey.trim()) binding.profileKey = form.profileKey.trim();
  if (form.defaultDocumentType.trim()) binding.defaultDocumentType = form.defaultDocumentType.trim();
  const fields = Object.fromEntries(
    Object.entries(form.mapping ?? {})
      .map(([field, column]) => [field, typeof column === 'string' ? column.trim() : ''] as const)
      .filter(([, column]) => Boolean(column))
      .map(([field, column]) => [field, { column }])
  );
  if (Object.keys(fields).length > 0) binding.mapping = fields;
  // Boş bir bağlama da anlamlıdır: "muhasebe kaynağı, şablonu sen bul".
  return binding;
}

export function buildConnectorConfig(
  type: ConnectorType,
  input: {
    url?: string;
    sql?: SqlFormState;
    restAuth?: RestAuthFormState;
    trendyol?: TrendyolFormState;
    turkcell?: TurkcellFormState;
    accounting?: AccountingFormState;
  }
): BuildResult {
  const accounting = buildAccountingBinding(input.accounting);
  const withAccounting = (config: Record<string, unknown>): Record<string, unknown> =>
    (accounting ? { ...config, accounting } : config);

  if (type === 'api') {
    const normalized = normalizeHttpsUrl(input.url || '', 'REST API adresi');
    if (!normalized.ok) return { ok: false, error: normalized.error };
    return { ok: true, config: withAccounting({ url: normalized.url, method: 'GET' }) };
  }
  if (type === 'rest_auth') {
    if (!input.restAuth) return { ok: false, error: 'REST yapılandırması eksik.' };
    const built = buildRestAuthConfig(input.restAuth);
    return built.ok && built.config ? { ok: true, config: withAccounting(built.config) } : built;
  }
  if (type === 'parasut') {
    return { ok: false, error: 'Paraşüt bağlantısını Muhasebe Bağlantıları ekranındaki güvenli OAuth akışıyla kurun.' };
  }
  if (type === 'turkcell_muhasebe') {
    if (!input.turkcell) return { ok: false, error: 'Turkcell e-Şirket yapılandırması eksik.' };
    const username = input.turkcell.username.trim();
    const password = input.turkcell.password.trim();
    if (!username || !password) return { ok: false, error: 'Turkcell e-Şirket kullanıcı adı ve parolası zorunludur.' };
    return { ok: true, config: withAccounting({
      username,
      password,
      direction: input.turkcell.direction === 'gelen' ? 'gelen' : 'giden',
      useTestEnvironment: input.turkcell.useTestEnvironment === true
    }) };
  }
  if (type === 'trendyol') {
    if (!input.trendyol) return { ok: false, error: 'Trendyol yapılandırması eksik.' };
    const sellerId = Number(input.trendyol.sellerId);
    if (!Number.isInteger(sellerId) || sellerId <= 0) {
      return { ok: false, error: 'Trendyol satıcı numarası pozitif bir sayı olmalıdır.' };
    }
    const apiKey = input.trendyol.apiKey.trim();
    const apiSecret = input.trendyol.apiSecret.trim();
    if (!apiKey || !apiSecret) return { ok: false, error: 'Trendyol API anahtarı ve gizli anahtarı zorunludur.' };
    const lookbackDays = Number(input.trendyol.lookbackDays || '365');
    if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 1_095) {
      return { ok: false, error: 'Geçmiş gün sayısı 1 ile 1095 arasında olmalıdır.' };
    }
    return { ok: true, config: withAccounting({ sellerId, apiKey, apiSecret, lookbackDays }) };
  }
  // Hata metni tur etiketinden uretilir; her yeni SQL turu icin uclu operator
  // zincirini buyutmek, bir turu eklemeyi unutmayi kolaylastiriyordu.
  const sqlLabel = connectorTypeLabel(type);
  if (!input.sql) return { ok: false, error: `${sqlLabel} yapılandırması eksik.` };
  const port = Number(input.sql.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, error: `${sqlLabel} portu geçersiz.` };
  }
  return { ok: true, config: withAccounting({ ...input.sql, port }) };
}

export function connectorTypeLabel(type: ConnectorType): string {
  if (type === 'postgresql') return 'PostgreSQL';
  if (type === 'mysql') return 'MySQL';
  if (type === 'trendyol') return 'Trendyol (Satıcı API)';
  if (type === 'turkcell_muhasebe') return 'Turkcell e-Şirket (Muhasebe)';
  // Logo (Tiger/GO/Wings), Netsis, Mikro, Zirve ve Nebim MS SQL Server uzerinde
  // calisir; Turkiye'deki yerel ERP tabaninin buyuk cogunlugu bu turden baglanir.
  if (type === 'mssql') return 'MS SQL Server (Logo, Mikro, Netsis)';
  if (type === 'rest_auth') return 'Kimlik Doğrulamalı REST';
  if (type === 'parasut') return 'Paraşüt';
  return 'REST API';
}
