import { describe, expect, it, vi } from 'vitest';
import {
  collectRestRecords,
  extractByPath,
  parseRestAuthConfig,
  publicRestAuthConfig,
  RestAuthConfig,
  RestAuthError
} from './restAuth';

interface Call { url: string; options: Record<string, unknown> }

/** Sahte taşıma katmanı: URL'ye göre yanıt döndürür ve çağrıları kaydeder. */
function fakeTransport(responder: (url: string, options: any) => unknown) {
  const calls: Call[] = [];
  const fetchJson = vi.fn(async (url: string, options: any = {}) => {
    calls.push({ url, options });
    return responder(url, options);
  });
  return { fetchJson: fetchJson as any, calls };
}

const baseConfig = (overrides: Partial<RestAuthConfig> = {}): RestAuthConfig => ({
  url: 'https://api.ornek.com/v1/faturalar',
  authType: 'none',
  paginationMode: 'none',
  maxPages: 10,
  ...overrides
});

describe('parseRestAuthConfig — dogrulama', () => {
  it('gecerli bearer yapilandirmasini kabul eder', () => {
    const config = parseRestAuthConfig({
      url: 'https://api.ornek.com/v1/faturalar',
      authType: 'bearer',
      token: 'gizli-token',
      dataPath: 'data.items',
      paginationMode: 'page',
      pageSize: 50
    });

    expect(config.authType).toBe('bearer');
    expect(config.dataPath).toBe('data.items');
    expect(config.pageParam).toBe('page');
    expect(config.pageSize).toBe(50);
  });

  it('kimlik bilgisini adres parametresinde tasimayi reddeder', () => {
    expect(() => parseRestAuthConfig({
      url: 'https://api.ornek.com/v1/faturalar?api_key=123',
      authType: 'none'
    })).toThrow(RestAuthError);
  });

  it('adres icinde kullanici adi/parolayi reddeder', () => {
    expect(() => parseRestAuthConfig({
      url: 'https://kullanici:parola@api.ornek.com/v1',
      authType: 'none'
    })).toThrow(/kullanıcı adı veya parola/i);
  });

  it('bilinmeyen kimlik dogrulama turunu reddeder', () => {
    expect(() => parseRestAuthConfig({ url: 'https://api.ornek.com', authType: 'sihir' }))
      .toThrow(/Desteklenmeyen kimlik doğrulama/);
  });

  it('bearer icin token zorunludur', () => {
    expect(() => parseRestAuthConfig({ url: 'https://api.ornek.com', authType: 'bearer' }))
      .toThrow(/Erişim anahtarı/);
  });

  it('gecersiz baslik adini reddeder', () => {
    expect(() => parseRestAuthConfig({
      url: 'https://api.ornek.com', authType: 'header', headerName: 'X Api Key', token: 'a'
    })).toThrow(/Başlık adı/);
  });

  it('satir sonu iceren degeri reddeder (baslik enjeksiyonu)', () => {
    expect(() => parseRestAuthConfig({
      url: 'https://api.ornek.com', authType: 'bearer', token: 'abc\r\nX-Injected: 1'
    })).toThrow(/geçersiz/i);
  });

  it('sayfa sinirini ust sinira kirpar', () => {
    const config = parseRestAuthConfig({
      url: 'https://api.ornek.com', authType: 'none', paginationMode: 'page', maxPages: 9_999
    });
    expect(config.maxPages).toBe(50);
  });

  it('oauth2 icin token adresi ve istemci bilgileri zorunludur', () => {
    expect(() => parseRestAuthConfig({ url: 'https://api.ornek.com', authType: 'oauth2_client_credentials' }))
      .toThrow(/Token adresi/);

    const config = parseRestAuthConfig({
      url: 'https://api.ornek.com',
      authType: 'oauth2_client_credentials',
      tokenUrl: 'https://api.ornek.com/oauth/token',
      clientId: 'id',
      clientSecret: 'secret'
    });
    expect(config.clientId).toBe('id');
  });
});

describe('extractByPath', () => {
  it('noktali yolu cozer', () => {
    expect(extractByPath({ data: { items: [1, 2] } }, 'data.items')).toEqual([1, 2]);
  });

  it('yol yoksa koku doner', () => {
    expect(extractByPath([1, 2], undefined)).toEqual([1, 2]);
  });

  it('olmayan yolda undefined doner', () => {
    expect(extractByPath({ a: 1 }, 'b.c')).toBeUndefined();
  });
});

describe('collectRestRecords — kimlik dogrulama', () => {
  it('bearer basligini gonderir', async () => {
    const transport = fakeTransport(() => [{ id: 1 }]);
    await collectRestRecords(baseConfig({ authType: 'bearer', token: 'gizli' }), transport);

    expect(transport.calls[0].options.headers).toEqual({ Authorization: 'Bearer gizli' });
  });

  it('ozel baslik gonderir', async () => {
    const transport = fakeTransport(() => [{ id: 1 }]);
    await collectRestRecords(
      baseConfig({ authType: 'header', headerName: 'X-Api-Key', token: 'anahtar' }),
      transport
    );

    expect(transport.calls[0].options.headers).toEqual({ 'X-Api-Key': 'anahtar' });
  });

  it('basic kimlik dogrulamasini base64 kodlar', async () => {
    const transport = fakeTransport(() => [{ id: 1 }]);
    await collectRestRecords(baseConfig({ authType: 'basic', username: 'ali', password: 'sifre' }), transport);

    const expected = `Basic ${Buffer.from('ali:sifre').toString('base64')}`;
    expect((transport.calls[0].options.headers as Record<string, string>).Authorization).toBe(expected);
  });

  it('oauth2 akisinda once token alir sonra veriyi ceker', async () => {
    const transport = fakeTransport((url) => {
      if (url.includes('/oauth/token')) return { access_token: 'yeni-token', expires_in: 3600 };
      return [{ id: 1 }];
    });

    await collectRestRecords(baseConfig({
      authType: 'oauth2_client_credentials',
      tokenUrl: 'https://api.ornek.com/oauth/token',
      clientId: 'id', clientSecret: 'secret', scope: 'read'
    }), transport);

    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0].options.method).toBe('POST');
    expect(String(transport.calls[0].options.body)).toContain('grant_type=client_credentials');
    expect(String(transport.calls[0].options.body)).toContain('scope=read');
    expect((transport.calls[1].options.headers as Record<string, string>).Authorization).toBe('Bearer yeni-token');
  });

  it('token alinamazsa acik hata verir', async () => {
    const transport = fakeTransport(() => ({ hata: 'yok' }));
    await expect(collectRestRecords(baseConfig({
      authType: 'oauth2_client_credentials',
      tokenUrl: 'https://api.ornek.com/oauth/token',
      clientId: 'id', clientSecret: 'secret'
    }), transport)).rejects.toMatchObject({ code: 'OAUTH_TOKEN_MISSING' });
  });
});

describe('collectRestRecords — sayfalama', () => {
  it('sayfa modunda dolu sayfalar bitene kadar ilerler', async () => {
    const pages: Record<string, unknown> = {
      '1': { data: [{ id: 1 }, { id: 2 }] },
      '2': { data: [{ id: 3 }, { id: 4 }] },
      '3': { data: [{ id: 5 }] }
    };
    const transport = fakeTransport((url) => pages[new URL(url).searchParams.get('page') || '1']);

    const result = await collectRestRecords(baseConfig({
      dataPath: 'data', paginationMode: 'page', pageParam: 'page', sizeParam: 'limit', pageSize: 2, startPage: 1
    }), transport);

    expect(result.records).toHaveLength(5);
    expect(result.pagesFetched).toBe(3);
    expect(result.truncated).toBe(false);
    expect(new URL(transport.calls[0].url).searchParams.get('limit')).toBe('2');
  });

  it('offset modunda kaydirmayi dogru hesaplar', async () => {
    const transport = fakeTransport((url) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      return offset === 0 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }];
    });

    const result = await collectRestRecords(baseConfig({
      paginationMode: 'offset', pageParam: 'offset', sizeParam: 'limit', pageSize: 2, startPage: 0
    }), transport);

    expect(result.records).toHaveLength(3);
    expect(new URL(transport.calls[1].url).searchParams.get('offset')).toBe('2');
  });

  it('imlec modunda sonraki imleci takip eder', async () => {
    const transport = fakeTransport((url) => {
      const cursor = new URL(url).searchParams.get('cursor');
      if (!cursor) return { items: [{ id: 1 }], next_cursor: 'abc' };
      return { items: [{ id: 2 }], next_cursor: null };
    });

    const result = await collectRestRecords(baseConfig({
      dataPath: 'items', paginationMode: 'cursor', cursorParam: 'cursor', cursorPath: 'next_cursor', pageSize: 1
    }), transport);

    expect(result.records.map((record) => record.id)).toEqual([1, 2]);
    expect(result.pagesFetched).toBe(2);
  });

  it('sayfa sinirina takilirsa truncated bildirir', async () => {
    const transport = fakeTransport(() => ({ data: [{ id: 1 }, { id: 2 }] }));

    const result = await collectRestRecords(baseConfig({
      dataPath: 'data', paginationMode: 'page', pageParam: 'page', sizeParam: 'limit', pageSize: 2, startPage: 1, maxPages: 3
    }), transport);

    expect(result.pagesFetched).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.records).toHaveLength(6);
  });

  it('sayfalama kapaliyken tek istek atar', async () => {
    const transport = fakeTransport(() => [{ id: 1 }]);
    const result = await collectRestRecords(baseConfig({ paginationMode: 'none', maxPages: 10 }), transport);

    expect(transport.calls).toHaveLength(1);
    expect(result.pagesFetched).toBe(1);
  });

  it('bos sayfada durur', async () => {
    const transport = fakeTransport((url) => (new URL(url).searchParams.get('page') === '1' ? [{ id: 1 }, { id: 2 }] : []));
    const result = await collectRestRecords(baseConfig({
      paginationMode: 'page', pageParam: 'page', sizeParam: 'limit', pageSize: 2, startPage: 1
    }), transport);

    expect(result.records).toHaveLength(2);
    expect(result.pagesFetched).toBe(2);
  });
});

describe('collectRestRecords — yanit bicimi', () => {
  it('kok dizi doner', async () => {
    const transport = fakeTransport(() => [{ id: 1 }, { id: 2 }]);
    const result = await collectRestRecords(baseConfig(), transport);
    expect(result.records).toHaveLength(2);
  });

  it('tek nesne dondugunde tek kayit sayar', async () => {
    const transport = fakeTransport(() => ({ id: 1, tutar: 100 }));
    const result = await collectRestRecords(baseConfig(), transport);
    expect(result.records).toEqual([{ id: 1, tutar: 100 }]);
  });

  it('kayit listesi bulunamazsa sessizce bos donmez', async () => {
    const transport = fakeTransport(() => ({ mesaj: 'ok', sonuc: 42 }));
    await expect(collectRestRecords(baseConfig({ dataPath: 'data' }), transport))
      .rejects.toMatchObject({ code: 'REST_DATA_SHAPE' });
  });
});

describe('publicRestAuthConfig', () => {
  it('sirlari disari vermez ve parametreleri maskeler', () => {
    const config = parseRestAuthConfig({
      url: 'https://api.ornek.com/v1/faturalar?sirket=42',
      authType: 'bearer',
      token: 'cok-gizli-token'
    });
    const summary = JSON.stringify(publicRestAuthConfig(config));

    expect(summary).not.toContain('cok-gizli-token');
    expect(summary).toContain('REDACTED');
    expect(summary).toContain('bearer');
  });
});
