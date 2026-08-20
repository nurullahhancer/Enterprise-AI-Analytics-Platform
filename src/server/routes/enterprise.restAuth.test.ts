import crypto from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createUserWithOrganization, deleteConnection, getConnection } from '../../lib/db';
import { decryptConnectorConfig } from '../../lib/secrets';
import { AuthenticatedRequest } from '../index';

process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { default: enterpriseRouter } = await import('./enterprise');

/**
 * Kimlik doğrulamalı REST konnektörünün uçtan uca kaydı: yapılandırma
 * doğrulanıyor mu, sırlar şifreli mi saklanıyor ve yanıtta sızıyor mu.
 */
describe('Enterprise route — kimlik dogrulamali REST konnektoru', () => {
  const app = express();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ownerEmail = `restauth-${suffix}@example.com`;
  let organizationId = '';

  beforeAll(async () => {
    organizationId = await createUserWithOrganization(ownerEmail, 'Rest Auth Owner', 'test-hash', { emailVerified: true });

    app.use(express.json());
    app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      req.user = { email: ownerEmail, name: 'Rest Auth Owner', role: 'admin', token_version: 0 };
      req.organization = {
        organization_id: organizationId,
        organization_name: 'Rest Auth Test',
        organization_slug: 'rest-auth-test',
        plan_key: 'starter'
      };
      next();
    });
    app.use('/api/enterprise', enterpriseRouter);
    app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: { code: 'INTERNAL', message: error.message } });
    });
  });

  it('bearer konnektorunu kaydeder ve token i yanitta dondurmez', async () => {
    const response = await request(app)
      .post('/api/enterprise/connections')
      .send({
        name: 'Paraşüt Faturalar',
        type: 'rest_auth',
        config: {
          url: 'https://api.parasut.com/v4/1234/sales_invoices',
          authType: 'bearer',
          token: 'cok-gizli-erisim-anahtari',
          dataPath: 'data',
          paginationMode: 'page',
          pageSize: 25
        }
      })
      .expect(201);

    expect(response.body.type).toBe('rest_auth');
    expect(JSON.stringify(response.body)).not.toContain('cok-gizli-erisim-anahtari');
    expect(response.body.config.authType).toBe('bearer');
    expect(response.body.config.paginationMode).toBe('page');

    // Starter planında konnektör kotası 2; testler birbirinin kotasını
    // tüketmesin diye oluşturulan bağlantı siliniyor.
    await deleteConnection(organizationId, response.body.id);
  });

  it('yapilandirmayi sifreli saklar', async () => {
    const created = await request(app)
      .post('/api/enterprise/connections')
      .send({
        name: 'Sifreli Kaynak',
        type: 'rest_auth',
        config: { url: 'https://api.ornek.com/v1/kayitlar', authType: 'bearer', token: 'sifrelenecek-token' }
      })
      .expect(201);

    const stored = await getConnection(organizationId, created.body.id);
    expect(stored).not.toBeNull();
    // Ham sütun şifreli; yalnızca çözüldüğünde token görünür.
    expect(stored!.config).not.toContain('sifrelenecek-token');
    expect(decryptConnectorConfig(stored!.config)).toContain('sifrelenecek-token');

    await deleteConnection(organizationId, created.body.id);
  });

  it('adres parametresinde kimlik bilgisi tasiyan yapilandirmayi reddeder', async () => {
    const response = await request(app)
      .post('/api/enterprise/connections')
      .send({
        name: 'Hatali Kaynak',
        type: 'rest_auth',
        config: { url: 'https://api.ornek.com/v1?api_key=123', authType: 'none' }
      })
      .expect(400);

    expect(response.body.error.message).toMatch(/adres parametresinde/i);
  });

  it('eksik token ile bearer konnektorunu reddeder', async () => {
    const response = await request(app)
      .post('/api/enterprise/connections')
      .send({ name: 'Eksik Token', type: 'rest_auth', config: { url: 'https://api.ornek.com/v1', authType: 'bearer' } })
      .expect(400);

    expect(response.body.error.message).toMatch(/Erişim anahtarı/);
  });

  it('plan kotasi dolunca 500 degil acik bir hata doner', async () => {
    // Starter planı 2 konnektörle sınırlı: üçüncüsü kota hatası vermeli.
    const first = await request(app).post('/api/enterprise/connections')
      .send({ name: 'Kota 1', type: 'api', config: { url: 'https://api.ornek.com/1' } }).expect(201);
    const second = await request(app).post('/api/enterprise/connections')
      .send({ name: 'Kota 2', type: 'api', config: { url: 'https://api.ornek.com/2' } }).expect(201);

    const third = await request(app).post('/api/enterprise/connections')
      .send({ name: 'Kota 3', type: 'api', config: { url: 'https://api.ornek.com/3' } })
      .expect(413);
    expect(third.body.error.code).toBe('CONNECTOR_QUOTA_EXCEEDED');

    await deleteConnection(organizationId, first.body.id);
    await deleteConnection(organizationId, second.body.id);
  });

  it('desteklenmeyen konnektor tipini reddeder', async () => {
    const response = await request(app)
      .post('/api/enterprise/connections')
      .send({ name: 'Bilinmeyen', type: 'ftp', config: { url: 'ftp://ornek.com' } })
      .expect(422);

    expect(response.body.error.code).toBe('CONNECTOR_NOT_SUPPORTED');
  });

  it('duz REST konnektoru eskisi gibi calismaya devam eder', async () => {
    const response = await request(app)
      .post('/api/enterprise/connections')
      .send({ name: 'Duz REST', type: 'api', config: { url: 'https://api.ornek.com/v1/acik-veri' } })
      .expect(201);

    expect(response.body.type).toBe('api');
    expect(response.body.config.url).toContain('api.ornek.com');

    await deleteConnection(organizationId, response.body.id);
  });
});
