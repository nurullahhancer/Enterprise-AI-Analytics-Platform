/**
 * Test modu gevşetmelerinin **yanlışlıkla** üretimde açılamaması.
 *
 * Üç güvenlik kontrolü test koşusunda gevşiyor: JWT sırrı depoda gömülü bir
 * sabite düşüyor, bearer token her istemciye veriliyor ve herkese açık kayıt
 * açılıyor. Hepsi tek bir çevre değişkenine bağlıydı; `NODE_ENV=test` yanlışlıkla
 * bir dağıtımda ayarlanırsa üçü birden düşüyor ve JWT sırrı herkesin
 * okuyabildiği bir sabite dönüşüyordu.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTestRuntime } from './testRuntime';
import { isAuthConfigured } from './auth';

afterEach(() => vi.unstubAllEnvs());

describe('Test koşusu tespiti', () => {
  it('gerçek test koşusunda doğrudur', () => {
    expect(isTestRuntime()).toBe(true);
  });

  it('NODE_ENV=test tek başına yeterli değildir', () => {
    // Yanlış yapılandırılmış bir dağıtımın üretebileceği tek şey budur.
    vi.stubEnv('VITEST', '');
    expect(process.env.NODE_ENV).toBe('test');
    expect(isTestRuntime()).toBe(false);
  });

  it('test dışı ortamda kapalıdır', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(isTestRuntime()).toBe(false);
  });

  it('gömülü JWT sırrı yalnızca gerçek test koşusunda kullanılır', () => {
    // Sır yok + test koşusu değil → kimlik doğrulama "yapılandırılmadı" der.
    // Sessizce herkesin bildiği bir sırla çalışmaktansa açıkça durmak doğrudur.
    vi.stubEnv('VITEST', '');
    vi.stubEnv('JWT_SECRET', '');
    expect(isAuthConfigured()).toBe(false);
  });

  it('gerçek bir JWT sırrı her ortamda kabul edilir', () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', 'x'.repeat(48));
    expect(isAuthConfigured()).toBe(true);
  });
});
