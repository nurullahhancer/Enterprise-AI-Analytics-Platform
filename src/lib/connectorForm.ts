/**
 * Konnektör formunun saf mantığı.
 *
 * Yapılandırma kurma ve doğrulama, arayüz bileşeninden ayrı tutulur: bu
 * kısım gerçekten test edilebilir ve kimlik bilgisi taşıyan bir alanın
 * yanlışlıkla adrese ya da yanlış tipe düşmesi testle yakalanır.
 */

export type ConnectorType = 'api' | 'postgresql' | 'rest_auth';

export type RestAuthType = 'none' | 'bearer' | 'header' | 'basic' | 'oauth2_client_credentials';
export type PaginationMode = 'none' | 'page' | 'offset' | 'cursor';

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
}

/**
 * Muhasebe bağlaması: bağlantı bir kez işaretlenince her senkron ham veri
 * yerine kanonik muhasebe veri seti üretir.
 */
export interface AccountingFormState {
  enabled: boolean;
  profileKey: string;
  defaultDocumentType: string;
}

export const EMPTY_ACCOUNTING: AccountingFormState = {
  enabled: false,
  profileKey: '',
  defaultDocumentType: ''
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
  cursorPath: 'next_cursor'
};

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
  }

  return { ok: true, config };
}

/** Form durumundan sunucunun beklediği muhasebe bloğunu kurar. */
export function buildAccountingBinding(form: AccountingFormState | undefined): Record<string, unknown> | null {
  if (!form || !form.enabled) return null;
  const binding: Record<string, unknown> = {};
  if (form.profileKey.trim()) binding.profileKey = form.profileKey.trim();
  if (form.defaultDocumentType.trim()) binding.defaultDocumentType = form.defaultDocumentType.trim();
  // Boş bir bağlama da anlamlıdır: "muhasebe kaynağı, şablonu sen bul".
  return binding;
}

export function buildConnectorConfig(
  type: ConnectorType,
  input: { url?: string; sql?: SqlFormState; restAuth?: RestAuthFormState; accounting?: AccountingFormState }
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
  if (!input.sql) return { ok: false, error: 'PostgreSQL yapılandırması eksik.' };
  const port = Number(input.sql.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, error: 'PostgreSQL portu geçersiz.' };
  }
  return { ok: true, config: withAccounting({ ...input.sql, port }) };
}

export function connectorTypeLabel(type: ConnectorType): string {
  if (type === 'postgresql') return 'PostgreSQL';
  if (type === 'rest_auth') return 'Kimlik Doğrulamalı REST';
  return 'REST API';
}
