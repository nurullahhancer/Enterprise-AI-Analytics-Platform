import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPublicJson, fetchPublicJsonWithOptions } from './safeFetch';

afterEach(() => vi.unstubAllEnvs());

/**
 * Bu testler ağa çıkmaz: her senaryo, istek kurulmadan önceki doğrulama
 * katmanında reddedilir. Amaç, kimlik doğrulamalı isteklerin eklenmesiyle
 * SSRF ve başlık enjeksiyonu korumalarının gevşemediğini kanıtlamaktır.
 */
describe('fetchPublicJsonWithOptions — istek dogrulama', () => {
  it('izin listesinde olmayan hostu reddeder', async () => {
    vi.stubEnv('REST_CONNECTOR_ALLOWED_HOSTS', 'api.izinli.com');
    await expect(fetchPublicJsonWithOptions('https://baska.com/v1'))
      .rejects.toThrow(/izin listesinde değil/);
  });

  it('izin listesi bos ise hicbir hosta izin vermez', async () => {
    vi.stubEnv('REST_CONNECTOR_ALLOWED_HOSTS', '');
    await expect(fetchPublicJsonWithOptions('https://api.izinli.com/v1'))
      .rejects.toThrow(/izin listesinde değil/);
  });

  it('ozel ag adreslerine izin vermez', async () => {
    vi.stubEnv('REST_CONNECTOR_ALLOWED_HOSTS', 'localhost');
    await expect(fetchPublicJsonWithOptions('https://localhost/v1'))
      .rejects.toThrow(/Özel ağ adreslerine/);
  });

  it('adres icinde kimlik bilgisini reddeder', async () => {
    vi.stubEnv('REST_CONNECTOR_ALLOWED_HOSTS', 'api.izinli.com');
    await expect(fetchPublicJsonWithOptions('https://kullanici:parola@api.izinli.com/v1'))
      .rejects.toThrow(/kullanıcı adı veya parola/);
  });

  it('satir sonu iceren baslik degerini reddeder (baslik enjeksiyonu)', async () => {
    await expect(fetchPublicJsonWithOptions('https://api.izinli.com/v1', {
      headers: { Authorization: 'Bearer abc\r\nX-Injected: 1' }
    })).rejects.toThrow(/Geçersiz istek başlığı değeri/);
  });

  it('gecersiz baslik adini reddeder', async () => {
    await expect(fetchPublicJsonWithOptions('https://api.izinli.com/v1', {
      headers: { 'Bad Header': 'x' }
    })).rejects.toThrow(/Geçersiz istek başlığı adı/);
  });

  it('cok uzun baslik degerini reddeder', async () => {
    await expect(fetchPublicJsonWithOptions('https://api.izinli.com/v1', {
      headers: { Authorization: 'a'.repeat(5_000) }
    })).rejects.toThrow(/Geçersiz istek başlığı değeri/);
  });

  it('cok fazla basligi reddeder', async () => {
    const headers = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`X-H${index}`, 'v']));
    await expect(fetchPublicJsonWithOptions('https://api.izinli.com/v1', { headers }))
      .rejects.toThrow(/Çok fazla istek başlığı/);
  });

  it('GET ve POST disindaki yontemleri reddeder', async () => {
    await expect(fetchPublicJsonWithOptions('https://api.izinli.com/v1', { method: 'DELETE' as 'GET' }))
      .rejects.toThrow(/GET ve POST/);
  });

  it('production disinda bile izin listesi zorunludur', async () => {
    vi.stubEnv('REST_CONNECTOR_ALLOWED_HOSTS', 'api.izinli.com');
    await expect(fetchPublicJsonWithOptions('http://izinsiz.com/v1'))
      .rejects.toThrow(/izin listesinde değil/);
  });
});

describe('fetchPublicJson — mevcut davranis korunur', () => {
  it('izin listesi disindaki hostu hala reddeder', async () => {
    vi.stubEnv('REST_CONNECTOR_ALLOWED_HOSTS', 'api.izinli.com');
    await expect(fetchPublicJson('https://baska.com/v1')).rejects.toThrow(/izin listesinde değil/);
  });

  it('gecersiz adresi reddeder', async () => {
    await expect(fetchPublicJson('adres-degil')).rejects.toThrow(/Geçerli bir REST endpoint/);
  });
});
