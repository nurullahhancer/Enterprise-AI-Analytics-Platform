import { describe, expect, it } from 'vitest';
import {
  buildAccountingBinding,
  buildConnectorConfig,
  buildRestAuthConfig,
  connectorTypeLabel,
  EMPTY_ACCOUNTING,
  EMPTY_REST_AUTH,
  RestAuthFormState,
  SqlFormState
} from './connectorForm';

const restForm = (overrides: Partial<RestAuthFormState> = {}): RestAuthFormState => ({
  ...EMPTY_REST_AUTH,
  url: 'https://api.parasut.com/v4/1234/sales_invoices',
  token: 'gizli-token',
  ...overrides
});

const sqlForm = (overrides: Partial<SqlFormState> = {}): SqlFormState => ({
  host: 'db.ornek.com',
  port: '5432',
  database: 'muhasebe',
  username: 'okuyucu',
  password: 'parola',
  query: 'SELECT 1',
  sslMode: 'require',
  ...overrides
});

describe('buildRestAuthConfig — kimlik dogrulama turleri', () => {
  it('bearer yapilandirmasini kurar', () => {
    const result = buildRestAuthConfig(restForm());
    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({ authType: 'bearer', token: 'gizli-token', dataPath: 'data' });
  });

  it('bearer icin token zorunludur', () => {
    const result = buildRestAuthConfig(restForm({ token: '  ' }));
    expect(result).toEqual({ ok: false, error: 'Erişim anahtarı zorunludur.' });
  });

  it('ozel baslik adini dogrular', () => {
    const bad = buildRestAuthConfig(restForm({ authType: 'header', headerName: 'X Api Key' }));
    expect(bad.ok).toBe(false);

    const good = buildRestAuthConfig(restForm({ authType: 'header', headerName: 'X-Api-Key', token: 'anahtar' }));
    expect(good.ok).toBe(true);
    expect(good.config).toMatchObject({ headerName: 'X-Api-Key', token: 'anahtar' });
  });

  it('basic icin kullanici adi ve parola ister', () => {
    const missing = buildRestAuthConfig(restForm({ authType: 'basic', username: '', password: '' }));
    expect(missing.ok).toBe(false);

    const ok = buildRestAuthConfig(restForm({ authType: 'basic', username: 'ali', password: 'sifre' }));
    expect(ok.ok).toBe(true);
    expect(ok.config).toMatchObject({ username: 'ali', password: 'sifre' });
  });

  it('oauth2 icin token adresi ve istemci bilgilerini ister', () => {
    const missing = buildRestAuthConfig(restForm({ authType: 'oauth2_client_credentials' }));
    expect(missing.ok).toBe(false);

    const ok = buildRestAuthConfig(restForm({
      authType: 'oauth2_client_credentials',
      tokenUrl: 'https://api.parasut.com/oauth/token',
      clientId: 'id', clientSecret: 'secret', scope: 'read'
    }));
    expect(ok.ok).toBe(true);
    expect(ok.config).toMatchObject({ tokenUrl: 'https://api.parasut.com/oauth/token', clientId: 'id', scope: 'read' });
  });

  it('oauth2 token adresi HTTPS olmalidir', () => {
    const result = buildRestAuthConfig(restForm({
      authType: 'oauth2_client_credentials',
      tokenUrl: 'http://api.parasut.com/oauth/token',
      clientId: 'id', clientSecret: 'secret'
    }));
    expect(result).toEqual({ ok: false, error: 'Token adresi HTTPS olmalıdır.' });
  });
});

describe('buildRestAuthConfig — adres guvenligi', () => {
  it('HTTP adresi reddedilir', () => {
    expect(buildRestAuthConfig(restForm({ url: 'http://api.ornek.com/v1' })).ok).toBe(false);
  });

  it('adres icinde kimlik bilgisi reddedilir', () => {
    const result = buildRestAuthConfig(restForm({ url: 'https://ali:sifre@api.ornek.com/v1' }));
    expect(result).toEqual({ ok: false, error: 'Adres içinde kullanıcı adı veya parola taşınamaz.' });
  });

  it('adres parametresinde anahtar tasimak reddedilir', () => {
    const result = buildRestAuthConfig(restForm({ url: 'https://api.ornek.com/v1?access_token=abc' }));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/kimlik doğrulama alanlarına/i);
  });

  it('gecersiz adres reddedilir', () => {
    expect(buildRestAuthConfig(restForm({ url: 'adres-degil' })).ok).toBe(false);
  });
});

describe('buildRestAuthConfig — sayfalama', () => {
  it('sayfa modunda parametreleri doldurur', () => {
    const result = buildRestAuthConfig(restForm({ paginationMode: 'page', pageSize: '50' }));
    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({ pageParam: 'page', sizeParam: 'limit', pageSize: 50 });
  });

  it('bos parametre adlarinda guvenli varsayilan kullanir', () => {
    const result = buildRestAuthConfig(restForm({ paginationMode: 'offset', pageParam: '', sizeParam: '', pageSize: '0' }));
    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({ pageParam: 'offset', sizeParam: 'limit', pageSize: 100 });
  });

  it('imlec modunda imlec alanlarini gonderir', () => {
    const result = buildRestAuthConfig(restForm({ paginationMode: 'cursor' }));
    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({ cursorParam: 'cursor', cursorPath: 'next_cursor' });
  });

  it('sayfalama kapaliyken sayfa alanlarini gondermez', () => {
    const result = buildRestAuthConfig(restForm({ paginationMode: 'none' }));
    expect(result.ok).toBe(true);
    expect(result.config?.pageParam).toBeUndefined();
    expect(result.config?.cursorParam).toBeUndefined();
  });
});

describe('buildConnectorConfig — tip yonlendirmesi', () => {
  it('duz REST icin url ve GET doner', () => {
    const result = buildConnectorConfig('api', { url: 'https://api.ornek.com/v1/veri' });
    expect(result).toEqual({ ok: true, config: { url: 'https://api.ornek.com/v1/veri', method: 'GET' } });
  });

  it('PostgreSQL portunu sayiya cevirir', () => {
    const result = buildConnectorConfig('postgresql', { sql: sqlForm() });
    expect(result.ok).toBe(true);
    expect(result.config?.port).toBe(5432);
  });

  it('gecersiz portu reddeder', () => {
    const result = buildConnectorConfig('postgresql', { sql: sqlForm({ port: 'abc' }) });
    expect(result).toEqual({ ok: false, error: 'PostgreSQL portu geçersiz.' });
  });

  it('kimlik dogrulamali REST icin form durumunu kullanir', () => {
    const result = buildConnectorConfig('rest_auth', { restAuth: restForm() });
    expect(result.ok).toBe(true);
    expect(result.config?.authType).toBe('bearer');
  });

  it('eksik yapilandirmayi bildirir', () => {
    expect(buildConnectorConfig('rest_auth', {})).toEqual({ ok: false, error: 'REST yapılandırması eksik.' });
    expect(buildConnectorConfig('postgresql', {})).toEqual({ ok: false, error: 'PostgreSQL yapılandırması eksik.' });
  });
});

describe('connectorTypeLabel', () => {
  it('her tip icin okunur etiket verir', () => {
    expect(connectorTypeLabel('api')).toBe('REST API');
    expect(connectorTypeLabel('postgresql')).toBe('PostgreSQL');
    expect(connectorTypeLabel('rest_auth')).toBe('Kimlik Doğrulamalı REST');
  });
});

describe('buildAccountingBinding — muhasebe baglamasi', () => {
  it('kapali oldugunda baglama uretmez', () => {
    expect(buildAccountingBinding({ ...EMPTY_ACCOUNTING })).toBeNull();
    expect(buildAccountingBinding(undefined)).toBeNull();
  });

  it('acikken bos baglama da anlamlidir (sablonu sen bul)', () => {
    expect(buildAccountingBinding({ enabled: true, profileKey: '', defaultDocumentType: '' })).toEqual({});
  });

  it('sablon ve varsayilan belge turunu tasir', () => {
    expect(buildAccountingBinding({
      enabled: true, profileKey: 'parasut_satis_faturalari', defaultDocumentType: 'sales_invoice'
    })).toEqual({ profileKey: 'parasut_satis_faturalari', defaultDocumentType: 'sales_invoice' });
  });

  it('her konnektor tipinde yapilandirmaya eklenir', () => {
    const accounting = { enabled: true, profileKey: 'mikro_fatura', defaultDocumentType: '' };

    const rest = buildConnectorConfig('api', { url: 'https://api.ornek.com/v1', accounting });
    expect(rest.config?.accounting).toEqual({ profileKey: 'mikro_fatura' });

    const restAuth = buildConnectorConfig('rest_auth', { restAuth: restForm(), accounting });
    expect(restAuth.config?.accounting).toEqual({ profileKey: 'mikro_fatura' });

    const sql = buildConnectorConfig('postgresql', { sql: sqlForm(), accounting });
    expect(sql.config?.accounting).toEqual({ profileKey: 'mikro_fatura' });
  });

  it('muhasebe isaretlenmediginde yapilandirma degismez', () => {
    const rest = buildConnectorConfig('api', { url: 'https://api.ornek.com/v1' });
    expect(rest.config?.accounting).toBeUndefined();
  });
});
