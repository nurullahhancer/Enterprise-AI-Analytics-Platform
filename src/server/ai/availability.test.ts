/**
 * Asistan kapalıyken kullanıcıya ne söylendiği.
 *
 * Bu ekranın hata metni bir mühendise değil, dükkânını yöneten birine
 * yazılıyor. Üç şeyi söylemek zorunda: ne olmadığı, kimin açabileceği ve
 * asistan olmadan neyin çalışmaya devam ettiği.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiUnavailableResponse, checkAiAvailability } from './availability';

afterEach(() => vi.unstubAllEnvs());

function anahtarlariTemizle() {
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
}

describe('Yapay zekâ kullanılabilirliği', () => {
  it('anahtar yoksa açık olmadığını ve kime başvurulacağını söyler', () => {
    anahtarlariTemizle();
    const durum = checkAiAvailability();

    expect(durum.available).toBe(false);
    expect(durum.reason).toBe('NOT_CONFIGURED');
    expect(durum.status).toBe(503);
    // Eski metin: "AI özelliği için servis anahtarı henüz yapılandırılmadı."
    expect(durum.message).not.toMatch(/servis anahtarı/i);
    expect(durum.message).toMatch(/platform sağlayıcınıza başvurun/i);
    // Kullanıcı, ürünün tamamının bozulduğunu sanmamalı.
    expect(durum.message).toMatch(/Gösterge paneli, hedefler, raporlar ve tahmin/);
  });

  it('veri paylaşımı kapalıysa bunun bilinçli bir gizlilik ayarı olduğunu söyler', () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-anahtari');
    vi.stubEnv('ALLOW_EXTERNAL_AI_DATA', 'false');
    const durum = checkAiAvailability();

    expect(durum.available).toBe(false);
    expect(durum.reason).toBe('DATA_SHARING_DISABLED');
    expect(durum.status).toBe(403);
    expect(durum.message).toMatch(/gizlilik ayarıdır/i);
    expect(durum.message).toMatch(/yöneticinize başvurun/i);
  });

  it('her şey hazırsa mesaj üretmez', () => {
    vi.stubEnv('GEMINI_API_KEY', 'test-anahtari');
    vi.stubEnv('ALLOW_EXTERNAL_AI_DATA', 'true');
    const durum = checkAiAvailability();

    expect(durum.available).toBe(true);
    expect(durum.reason).toBe('READY');
    expect(durum.message).toBeNull();
  });

  it('hata gövdesi durum kodunu ve sebebini birlikte taşır', () => {
    anahtarlariTemizle();
    const { status, body } = aiUnavailableResponse(checkAiAvailability());

    expect(status).toBe(503);
    expect(body.error.code).toBe('AI_NOT_CONFIGURED');
    expect(body.error.reason).toBe('NOT_CONFIGURED');
    expect(body.error.message.length).toBeGreaterThan(40);
  });
});
