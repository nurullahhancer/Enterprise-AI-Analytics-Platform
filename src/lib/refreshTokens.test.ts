import { beforeEach, describe, expect, it } from 'vitest';
import { initializeSchema } from './schema';
import { createUserWithOrganization, replacePassword, updateUser } from './db';
import { issueRefreshToken, revokeRefreshTokenFamily, rotateRefreshToken } from './refreshTokens';

/**
 * Yenileme token'i akisinin iki kritik davranisi:
 *  - Gercek yeniden kullanim aileyi kapatmali (guvenlik).
 *  - Es zamanli yenileme aileyi kapatMAMALI (kullanilabilirlik).
 * Ikisi ayni kod yolundan geciyor; birini duzeltirken digerini bozmak kolay.
 */
const email = () => `refresh-${Math.random().toString(36).slice(2)}@ornek.com`;

async function kullanici(): Promise<string> {
  const adres = email();
  await createUserWithOrganization(adres, 'Test', 'x'.repeat(60), { organizationName: 'Test Org' });
  return adres;
}

describe('rotateRefreshToken', () => {
  beforeEach(async () => { await initializeSchema(); });

  it('gecerli token yenilenir', async () => {
    const adres = await kullanici();
    const ilk = await issueRefreshToken(adres);
    const sonuc = await rotateRefreshToken(ilk.token);
    expect(sonuc.status).toBe('rotated');
  });

  it('es zamanli ikinci yenileme aileyi KAPATMAZ', async () => {
    // Olculdu: eski surum bunu "hirsizlik" sayip kullaniciyi tum cihazlardan
    // atiyordu. Iki sekme ayni anda yenilediginde yasanan normal bir yaris.
    const adres = await kullanici();
    const ilk = await issueRefreshToken(adres);
    const birinci = await rotateRefreshToken(ilk.token);
    expect(birinci.status).toBe('rotated');

    const ikinci = await rotateRefreshToken(ilk.token);
    expect(ikinci.status).toBe('raced');

    // Ardil token hala calisiyor olmali: oturum hayatta.
    if (birinci.status === 'rotated') {
      const ucuncu = await rotateRefreshToken(birinci.refresh.token);
      expect(ucuncu.status).toBe('rotated');
    }
  });

  it('aile kapatildiktan sonra eski token calismaz', async () => {
    const adres = await kullanici();
    const ilk = await issueRefreshToken(adres);
    const birinci = await rotateRefreshToken(ilk.token);
    expect(birinci.status).toBe('rotated');

    if (birinci.status === 'rotated') {
      await revokeRefreshTokenFamily(birinci.refresh.token);
      // Aile zaten kapali: yapacak bir sey yok, token reddedilir.
      expect((await rotateRefreshToken(ilk.token)).status).toBe('invalid');
      expect((await rotateRefreshToken(birinci.refresh.token)).status).toBe('invalid');
    }
  });

  it('tolerans penceresi disinda tekrar kullanim aileyi kapatir', async () => {
    // Gercek hirsizlik senaryosu: calinan token cok sonra kullanilir.
    // Pencereyi sifirlayarak "cok sonra"yi testte simule ediyoruz.
    const onceki = process.env.REFRESH_REUSE_GRACE_MS;
    process.env.REFRESH_REUSE_GRACE_MS = '0';
    try {
      const adres = await kullanici();
      const ilk = await issueRefreshToken(adres);
      const birinci = await rotateRefreshToken(ilk.token);
      expect(birinci.status).toBe('rotated');

      const tekrar = await rotateRefreshToken(ilk.token);
      expect(tekrar.status).toBe('reuse');

      // Aile kapandigi icin ardil token da artik gecersiz olmali.
      if (birinci.status === 'rotated') {
        expect((await rotateRefreshToken(birinci.refresh.token)).status).toBe('invalid');
      }
    } finally {
      if (onceki === undefined) delete process.env.REFRESH_REUSE_GRACE_MS;
      else process.env.REFRESH_REUSE_GRACE_MS = onceki;
    }
  });

  it('bilinmeyen token gecersizdir', async () => {
    const sonuc = await rotateRefreshToken('y'.repeat(64));
    expect(sonuc.status).toBe('invalid');
  });
});

describe('revokeRefreshTokenFamily', () => {
  beforeEach(async () => { await initializeSchema(); });

  it('yalnizca kendi zincirini kapatir, diger cihazi etkilemez', async () => {
    // Olculdu: cikis tum aileleri kapatiyordu; telefondan cikan kullanicinin
    // masaustu oturumu da dusuyordu.
    const adres = await kullanici();
    const telefon = await issueRefreshToken(adres);
    const masaustu = await issueRefreshToken(adres);

    expect(await revokeRefreshTokenFamily(telefon.token)).toBe(true);

    expect((await rotateRefreshToken(telefon.token)).status).toBe('invalid');
    expect((await rotateRefreshToken(masaustu.token)).status).toBe('rotated');
  });

  it('bilinmeyen token icin false doner ve hata firlatmaz', async () => {
    expect(await revokeRefreshTokenFamily('z'.repeat(64))).toBe(false);
  });
});

describe('Şifre değişimi ve oturum iptali atomikliği', () => {
  it('şifre değişimi, yenileme token\'larını aynı işlemde iptal eder', async () => {
    const email = `atomik-${Date.now()}-${Math.random().toString(16).slice(2)}@ornek.com`;
    await createUserWithOrganization(email, 'Atomik', 'eski-hash', { emailVerified: true });

    const ilk = await issueRefreshToken(email);
    expect((await rotateRefreshToken(ilk.token)).status).toBe('rotated');

    const ikinci = await issueRefreshToken(email);
    // Kullanıcı şifresini değiştiriyor.
    await updateUser(email, 'Atomik', 'yeni-hash');

    // Ölçüldü: eski sürümde yazım ve iptal iki ayrı `await` idi; arada süreç
    // düşerse şifre değişmiş ama çalınmış bir yenileme token'ı hâlâ geçerli
    // kalırdı. Kullanıcı saldırganı attığını sanırken saldırgan erişim
    // token'ı üretmeye devam ederdi.
    expect((await rotateRefreshToken(ikinci.token)).status).not.toBe('rotated');
  });

  it('şifre yenileme (unutuldu) akışı da aynı garantiyi verir', async () => {
    const email = `sifirla-${Date.now()}-${Math.random().toString(16).slice(2)}@ornek.com`;
    await createUserWithOrganization(email, 'Sifirla', 'eski-hash', { emailVerified: true });
    const token = await issueRefreshToken(email);

    expect(await replacePassword(email, 'yepyeni-hash')).toBe(true);
    expect((await rotateRefreshToken(token.token)).status).not.toBe('rotated');
  });

  it('yalnızca isim güncellemesi oturumları düşürmez', async () => {
    const email = `isim-${Date.now()}-${Math.random().toString(16).slice(2)}@ornek.com`;
    await createUserWithOrganization(email, 'Eski Isim', 'hash', { emailVerified: true });
    const token = await issueRefreshToken(email);

    await updateUser(email, 'Yeni Isim');

    expect((await rotateRefreshToken(token.token)).status).toBe('rotated');
  });
});
