/**
 * Kapalı bir kuruluma ilk yöneticinin kaydolabilmesi.
 *
 * Ölçüldü: üretim varsayılanında (`ALLOW_PUBLIC_REGISTRATION` kapalı) kayıt
 * ucu, "kayıt kapalı" kontrolünü bootstrap token kontrolünden **önce**
 * çalıştırıyordu. Sonuç: doğru token'a sahip ilk yönetici bile 403 alıyor,
 * davet gönderecek bir kullanıcı da olmadığı için sistem kendini kilitliyordu.
 * Kurulumu satan tarafın ilk hesabı açmasının hiçbir yolu yoktu.
 */

import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthenticatedRequest } from '../index';
import authRouter from './auth';

const TOKEN = 'b'.repeat(48);

function uygulama() {
  const app = express();
  app.use(express.json());
  app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => next());
  app.use('/api', authRouter);
  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ error: { code: 'INTERNAL', message: error.message } });
  });
  return app;
}

const app = uygulama();
let sayac = 0;
const yeniEposta = () => `bootstrap-${Date.now()}-${sayac++}@ornek.com`;

describe('Kapalı kurulumda ilk yönetici kaydı', () => {
  beforeAll(() => {
    // Kayıt kapalı: üretim varsayılanı.
    vi.stubEnv('VITEST', '');
    vi.stubEnv('ALLOW_PUBLIC_REGISTRATION', '');
  });

  afterEach(() => {
    vi.stubEnv('BOOTSTRAP_ADMIN_EMAIL', '');
    vi.stubEnv('BOOTSTRAP_ADMIN_TOKEN', '');
  });

  it('kayıt kapalıyken sıradan kullanıcıyı reddeder', async () => {
    const response = await request(app)
      .post('/api/register')
      .send({ email: yeniEposta(), name: 'Sıradan', password: 'CokGucluSifre12345' })
      .expect(403);
    expect(response.body.error.code).toBe('REGISTRATION_DISABLED');
  });

  it('geçerli bootstrap token ile ilk yönetici kaydolabilir', async () => {
    const email = yeniEposta();
    vi.stubEnv('BOOTSTRAP_ADMIN_EMAIL', email);
    vi.stubEnv('BOOTSTRAP_ADMIN_TOKEN', TOKEN);

    await request(app)
      .post('/api/register')
      .set('X-Bootstrap-Token', TOKEN)
      .send({ email, name: 'İlk Yönetici', password: 'CokGucluSifre12345' })
      .expect(201);
  });

  it('yanlış token ile kaydolamaz', async () => {
    const email = yeniEposta();
    vi.stubEnv('BOOTSTRAP_ADMIN_EMAIL', email);
    vi.stubEnv('BOOTSTRAP_ADMIN_TOKEN', TOKEN);

    const response = await request(app)
      .post('/api/register')
      .set('X-Bootstrap-Token', 'c'.repeat(48))
      .send({ email, name: 'Sahte', password: 'CokGucluSifre12345' })
      .expect(403);
    expect(response.body.error.code).toBe('INVALID_BOOTSTRAP_TOKEN');
  });

  it('token hiç gönderilmezse kaydolamaz', async () => {
    const email = yeniEposta();
    vi.stubEnv('BOOTSTRAP_ADMIN_EMAIL', email);
    vi.stubEnv('BOOTSTRAP_ADMIN_TOKEN', TOKEN);

    const response = await request(app)
      .post('/api/register')
      .send({ email, name: 'Sahte', password: 'CokGucluSifre12345' })
      .expect(403);
    expect(response.body.error.code).toBe('INVALID_BOOTSTRAP_TOKEN');
  });

  it('kısa/yapılandırılmamış token ile kurulum açılmaz', async () => {
    const email = yeniEposta();
    vi.stubEnv('BOOTSTRAP_ADMIN_EMAIL', email);
    vi.stubEnv('BOOTSTRAP_ADMIN_TOKEN', 'kisa');

    const response = await request(app)
      .post('/api/register')
      .set('X-Bootstrap-Token', 'kisa')
      .send({ email, name: 'Sahte', password: 'CokGucluSifre12345' })
      .expect(503);
    expect(response.body.error.code).toBe('BOOTSTRAP_NOT_CONFIGURED');
  });

  it('bootstrap e-postası dışında biri token gönderse de kapı açılmaz', async () => {
    vi.stubEnv('BOOTSTRAP_ADMIN_EMAIL', 'sahibi@ornek.com');
    vi.stubEnv('BOOTSTRAP_ADMIN_TOKEN', TOKEN);

    const response = await request(app)
      .post('/api/register')
      .set('X-Bootstrap-Token', TOKEN)
      .send({ email: yeniEposta(), name: 'Baskasi', password: 'CokGucluSifre12345' })
      .expect(403);
    expect(response.body.error.code).toBe('REGISTRATION_DISABLED');
  });
});
