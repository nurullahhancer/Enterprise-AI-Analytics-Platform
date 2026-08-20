import { afterEach, describe, expect, it } from 'vitest';
import { appLink } from './email';

/**
 * Davet ve sifre sifirlama baglantilari kullaniciya giden tek yoldur.
 * `APP_URL` yanlissa arizanin belirtisi yok: e-posta gider, kullanici tiklar,
 * hicbir sey olmaz. Uretimde bunu fark etmenin tek yolu davet ettiginiz kisinin
 * "calismiyor" demesidir — bu yuzden eksik yapilandirmada yuksek sesle hata verir.
 */
const onceki = { url: process.env.APP_URL, env: process.env.NODE_ENV, port: process.env.PORT };

afterEach(() => {
  process.env.APP_URL = onceki.url ?? '';
  process.env.NODE_ENV = onceki.env ?? 'test';
  process.env.PORT = onceki.port ?? '';
  if (!onceki.url) delete process.env.APP_URL;
  if (!onceki.port) delete process.env.PORT;
});

describe('appLink', () => {
  it('yapilandirilmis adresi kullanir', () => {
    process.env.APP_URL = 'https://panel.ornek.com';
    expect(appLink('/', { invite: 'abc' })).toBe('https://panel.ornek.com/?invite=abc');
  });

  it('sondaki egik cizgiyi tekrarlamaz', () => {
    process.env.APP_URL = 'https://panel.ornek.com///';
    expect(appLink('/', { invite: 'abc' })).toBe('https://panel.ornek.com/?invite=abc');
  });

  it('uretimde APP_URL yoksa sessizce yanlis link uretmez', () => {
    delete process.env.APP_URL;
    process.env.NODE_ENV = 'production';
    expect(() => appLink('/', { invite: 'abc' })).toThrow(/APP_URL/);
  });

  it('gelistirmede calisan porta duser, sabit 3000e degil', () => {
    // Olculdu: sunucu 3010'da calisirken davet baglantisi 3000'e cikiyordu.
    delete process.env.APP_URL;
    process.env.NODE_ENV = 'development';
    process.env.PORT = '3010';
    expect(appLink('/', { invite: 'abc' })).toBe('http://localhost:3010/?invite=abc');
  });

  it('parametreleri kodlar', () => {
    process.env.APP_URL = 'https://panel.ornek.com';
    expect(appLink('/', { token: 'a b&c' })).toContain('token=a+b%26c');
  });
});
