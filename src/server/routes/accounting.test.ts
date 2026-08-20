import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createUser, createUserWithOrganization, getUserDataset, listAuditLogs } from '../../lib/db';
import { acceptInvitation, createInvitation } from '../../lib/saasDb';
import { AuthenticatedRequest } from '../index';
import accountingRouter from './accounting';

const PARASUT_EXPORT = [
  'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
  'FTR-001,05.01.2026,05.02.2026,ABC Teknoloji,Danışmanlık,"10.000,00","2.000,00","12.000,00",TRY',
  'FTR-002,09.01.2026,09.02.2026,XYZ Lojistik,Nakliye,"7.500,00","1.500,00","9.000,00",TRY'
].join('\n');

describe('Accounting import route', () => {
  const app = express();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ownerEmail = `acc-owner-${suffix}@example.com`;
  const viewerEmail = `acc-viewer-${suffix}@example.com`;
  let organizationId = '';

  beforeAll(async () => {
    organizationId = await createUserWithOrganization(ownerEmail, 'Muhasebe Owner', 'test-hash', { emailVerified: true });
    await createUser(viewerEmail, 'Muhasebe Viewer', 'test-hash', 'viewer', true);
    const invitationHash = `acc-invitation-${suffix}`;
    await createInvitation(organizationId, viewerEmail, 'viewer', ownerEmail, invitationHash, new Date(Date.now() + 60_000));
    await acceptInvitation(invitationHash, viewerEmail);

    app.use(express.json({ limit: '2mb' }));
    app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      const asViewer = req.headers['x-test-role'] === 'viewer';
      req.user = {
        email: asViewer ? viewerEmail : ownerEmail,
        name: asViewer ? 'Muhasebe Viewer' : 'Muhasebe Owner',
        role: asViewer ? 'viewer' : 'admin',
        token_version: 0
      };
      req.organization = {
        organization_id: organizationId,
        organization_name: 'Muhasebe Test',
        organization_slug: 'muhasebe-test',
        plan_key: 'starter'
      };
      next();
    });
    app.use('/api/accounting', accountingRouter);
    app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: { code: 'INTERNAL', message: error.message } });
    });
  });

  it('sablon listesini doner', async () => {
    const response = await request(app).get('/api/accounting/profiles').expect(200);

    const vendors = response.body.profiles.map((profile: { vendor: string }) => profile.vendor);
    expect(vendors).toContain('Paraşüt');
    expect(vendors).toContain('Mikro');
    expect(response.body.canonicalHeaders).toContain('matrah');
  });

  it('onizleme veri kaydetmeden esleme ve ozet doner', async () => {
    const response = await request(app)
      .post('/api/accounting/preview')
      .send({ content: PARASUT_EXPORT, profileKey: 'parasut_satis_faturalari', filename: 'parasut.csv' })
      .expect(200);

    expect(response.body.counts).toMatchObject({ read: 2, imported: 2, rejected: 0 });
    expect(response.body.preview[0].counterparty).toBe('ABC Teknoloji');
    expect(response.body.preview[0].netAmount).toBe(10_000);
    expect(response.body.summary.totalGross).toBe(21_000);
    expect(response.body.mapping.source).toBe('profile');
  });

  it('sablon secilmezse uyan sablonu kendiliginden uygular', async () => {
    // Kullanicinin ilk onizlemede "0 belge" gorup sebebini aramasi gerekmesin.
    const response = await request(app)
      .post('/api/accounting/preview')
      .send({ content: PARASUT_EXPORT })
      .expect(200);

    expect(response.body.mapping.source).toBe('auto_profile');
    expect(response.body.mapping.profileKey).toBe('parasut_satis_faturalari');
    expect(response.body.suggestedProfiles[0].vendor).toBe('Paraşüt');
    expect(response.body.counts.imported).toBe(2);
    expect(response.body.counts.rejected).toBe(0);
  });

  it('uyan sablon yoksa basliklardan otomatik eslemeye duser', async () => {
    const csv = [
      'Fatura Tarihi,Müşteri Adı,Matrah,KDV Tutarı',
      '2026-01-05,ABC,1000,200',
      '2026-01-06,XYZ,2000,400'
    ].join('\n');

    const response = await request(app)
      .post('/api/accounting/preview')
      .send({ content: csv, defaultDocumentType: 'sales_invoice' })
      .expect(200);

    expect(response.body.mapping.source).toBe('auto');
    expect(response.body.counts.imported).toBe(2);
  });

  it('kullanicinin elle duzelttigi esleme sablonu ezer', async () => {
    const response = await request(app)
      .post('/api/accounting/preview')
      .send({
        content: PARASUT_EXPORT,
        profileKey: 'parasut_satis_faturalari',
        defaultDocumentType: 'sales_invoice',
        mapping: {
          documentDate: { column: 'Düzenleme Tarihi' },
          grossAmount: { column: 'Genel Toplam' },
          counterparty: { column: 'Açıklama' }
        }
      })
      .expect(200);

    expect(response.body.mapping.source).toBe('custom');
    expect(response.body.preview[0].counterparty).toBe('Danışmanlık');
  });

  it('iceri aktarma kanonik veri seti olusturur', async () => {
    const response = await request(app)
      .post('/api/accounting/import')
      .send({ content: PARASUT_EXPORT, profileKey: 'parasut_satis_faturalari', filename: 'parasut-ocak.csv' })
      .expect(201);

    expect(response.body.counts.imported).toBe(2);
    expect(response.body.dataset.filename).toBe('parasut-ocak_kanonik.csv');

    const dataset = await getUserDataset(organizationId, response.body.dataset.id);
    expect(dataset).not.toBeNull();
    expect(dataset!.file_content.split('\n')[0]).toContain('matrah');
    expect(dataset!.file_content).toContain('satis_faturasi');
    expect(dataset!.file_content).toContain('ABC Teknoloji');
  });

  it('iceri aktarmayi denetim kaydina yazar', async () => {
    await request(app)
      .post('/api/accounting/import')
      .send({ content: PARASUT_EXPORT, profileKey: 'parasut_satis_faturalari', filename: 'denetim.csv' })
      .expect(201);

    const logs = await listAuditLogs(organizationId);
    expect(logs.some((log: { action: string }) => log.action === 'Accounting Import')).toBe(true);
  });

  it('hicbir belge eslesmezse veri seti olusturmaz', async () => {
    const response = await request(app)
      .post('/api/accounting/import')
      .send({ content: 'ad,soyad\nAli,Yilmaz\n', filename: 'alakasiz.csv' })
      .expect(422);

    expect(response.body.error.code).toBe('NO_DOCUMENTS_MAPPED');
  });

  it('icerik veya datasetId yoksa 400 doner', async () => {
    const response = await request(app).post('/api/accounting/preview').send({}).expect(400);
    expect(response.body.error.code).toBe('INPUT_REQUIRED');
  });

  it('olmayan datasetId icin 404 doner', async () => {
    const response = await request(app)
      .post('/api/accounting/preview')
      .send({ datasetId: 999_999 })
      .expect(404);
    expect(response.body.error.code).toBe('DATASET_NOT_FOUND');
  });

  it('viewer rolu iceri aktaramaz', async () => {
    const response = await request(app)
      .post('/api/accounting/import')
      .set('x-test-role', 'viewer')
      .send({ content: PARASUT_EXPORT, profileKey: 'parasut_satis_faturalari' })
      .expect(403);

    expect(response.body.error.code).toBe('FORBIDDEN');
  });

  it('viewer rolu onizleme yapabilir', async () => {
    await request(app)
      .post('/api/accounting/preview')
      .set('x-test-role', 'viewer')
      .send({ content: PARASUT_EXPORT, profileKey: 'parasut_satis_faturalari' })
      .expect(200);
  });
});
