import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createUser, createUserWithOrganization, saveUserDataset, listAuditLogs } from '../../lib/db';
import { acceptInvitation, createInvitation } from '../../lib/saasDb';
import { AuthenticatedRequest } from '../index';
import costsRouter from './costs';
import { listManualCosts } from '../../lib/manualCostDb';

/**
 * Elle maliyet girişi, kullanıcının beyan ettiği finansal veriyi saklar. Bu
 * yüzden testler yalnızca "çalışıyor mu"yu değil, üç şeyi birden korur:
 *  - kiracı sınırı (bir organizasyonun maliyeti diğerine sızmamalı),
 *  - rol denetimi (izleyici yazamaz),
 *  - doğrulama (negatif/sayı olmayan/olağandışı büyük tutar reddedilir).
 */
describe('elle maliyet girişi rotaları', () => {
  const app = express();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ownerEmail = `cost-route-${suffix}@example.com`;
  const viewerEmail = `cost-route-viewer-${suffix}@example.com`;
  const otherEmail = `cost-route-other-${suffix}@example.com`;
  let organizationId = '';
  let otherOrganizationId = '';
  let datasetId = 0;
  let otherDatasetId = 0;

  const csv = [
    'Tarih,Urun,Miktar,Matrah,Maliyet',
    '05/01/2026,Kalem,10,1000,600',
    '06/01/2026,Defter,5,3000,',
    '07/01/2026,Silgi,20,500,'
  ].join('\n');

  beforeAll(async () => {
    organizationId = await createUserWithOrganization(ownerEmail, 'Cost Owner', 'test-hash', { emailVerified: true });
    await createUser(viewerEmail, 'Cost Viewer', 'test-hash', 'viewer', true);
    const invitationHash = `cost-invitation-${suffix}`;
    await createInvitation(organizationId, viewerEmail, 'viewer', ownerEmail, invitationHash, new Date(Date.now() + 60_000));
    await acceptInvitation(invitationHash, viewerEmail);

    datasetId = await saveUserDataset(organizationId, 'satis.csv', csv, '', 3, 5, ownerEmail);

    otherOrganizationId = await createUserWithOrganization(otherEmail, 'Other Owner', 'test-hash', { emailVerified: true });
    otherDatasetId = await saveUserDataset(otherOrganizationId, 'baska.csv', csv, '', 3, 5, otherEmail);

    app.use(express.json());
    app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      const requestedRole = req.headers['x-test-role'];
      const role = requestedRole === 'viewer' ? 'viewer' : 'admin';
      req.user = { email: role === 'viewer' ? viewerEmail : ownerEmail, name: 'Cost Test', role, token_version: 0 };
      req.organization = {
        organization_id: organizationId,
        organization_name: 'Cost Test',
        organization_slug: 'cost-test',
        plan_key: 'starter'
      };
      next();
    });
    app.use('/api', costsRouter);
    app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: { code: 'TEST_ERROR', message: error.message } });
    });
  });

  it('eksik maliyetleri ciroya göre sıralı listeler', async () => {
    const res = await request(app).get('/api/costs/gaps').query({ datasetId });
    expect(res.status).toBe(200);
    expect(res.body.keyColumn).toBe('Urun');
    expect(res.body.missingRows).toBe(2);
    expect(res.body.missingRevenue).toBe(3500);
    expect(res.body.supportedBasis).toEqual(['unit', 'row']);
    expect(res.body.items.map((item: { keyValue: string }) => item.keyValue)).toEqual(['Defter', 'Silgi']);
  });

  it('izleyici maliyet yazamaz', async () => {
    const res = await request(app)
      .put('/api/costs/manual')
      .set('x-test-role', 'viewer')
      .send({ datasetId, entries: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: 100, basis: 'unit' }] });
    expect(res.status).toBe(403);
  });

  it('negatif tutarı reddeder ve hangi kaydın reddedildiğini söyler', async () => {
    const res = await request(app)
      .put('/api/costs/manual')
      .send({ datasetId, entries: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: -5, basis: 'unit' }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('NEGATIF_TUTAR');
    expect(res.body.error.keyValue).toBe('Defter');
  });

  it('sayı olmayan tutarı reddeder', async () => {
    const res = await request(app)
      .put('/api/costs/manual')
      .send({ datasetId, entries: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: 'bes lira', basis: 'unit' }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('GECERSIZ_TUTAR');
  });

  it('olağandışı büyük tutarı reddeder', async () => {
    const res = await request(app)
      .put('/api/costs/manual')
      .send({ datasetId, entries: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: 1e15, basis: 'unit' }] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('TUTAR_COK_BUYUK');
  });

  it('kaydeder, günceller ve denetim kaydı bırakır — tutarı loglamadan', async () => {
    const created = await request(app)
      .put('/api/costs/manual')
      .send({ datasetId, entries: [
        { keyColumn: 'Urun', keyValue: 'Defter', amount: 80, basis: 'unit' },
        { keyColumn: 'Urun', keyValue: 'Silgi', amount: 2, basis: 'unit' }
      ] });
    expect(created.status).toBe(200);
    expect(created.body.saved).toBe(2);

    // Aynı anahtar tekrar yazıldığında yeni kayıt açılmaz, üzerine yazılır.
    const updated = await request(app)
      .put('/api/costs/manual')
      .send({ datasetId, entries: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: 90, basis: 'unit' }] });
    expect(updated.status).toBe(200);

    const stored = await listManualCosts(organizationId, datasetId);
    expect(stored).toHaveLength(2);
    expect(stored.find((entry) => entry.keyValue === 'Defter')?.amount).toBe(90);
    expect(stored.find((entry) => entry.keyValue === 'Defter')?.createdBy).toBe(ownerEmail);

    const logs = await listAuditLogs(organizationId);
    const entry = logs.find((log) => log.action === 'Manual Cost Entry');
    expect(entry).toBeTruthy();
    // Finansal ham veri denetim kaydına yazılmamalı.
    expect(entry?.details).not.toContain('90');
    expect(entry?.details).not.toContain('80');
  });

  it('kaydedilen maliyet eksik listesinde geri gösterilir', async () => {
    const res = await request(app).get('/api/costs/gaps').query({ datasetId });
    expect(res.status).toBe(200);
    const defter = res.body.items.find((item: { keyValue: string }) => item.keyValue === 'Defter');
    expect(defter.existing).toMatchObject({ amount: 90, basis: 'unit' });
  });

  it('başka bir organizasyonun veri setine maliyet yazılamaz', async () => {
    const res = await request(app)
      .put('/api/costs/manual')
      .send({ datasetId: otherDatasetId, entries: [{ keyColumn: 'Urun', keyValue: 'Defter', amount: 10, basis: 'unit' }] });
    expect(res.status).toBe(404);

    // Karşı taraf hiçbir şey görmemeli.
    expect(await listManualCosts(otherOrganizationId, otherDatasetId)).toHaveLength(0);
  });

  it('kaydı siler', async () => {
    const removed = await request(app)
      .delete('/api/costs/manual')
      .send({ datasetId, keyColumn: 'Urun', keyValue: 'Silgi' });
    expect(removed.status).toBe(200);
    expect(await listManualCosts(organizationId, datasetId)).toHaveLength(1);

    const again = await request(app)
      .delete('/api/costs/manual')
      .send({ datasetId, keyColumn: 'Urun', keyValue: 'Silgi' });
    expect(again.status).toBe(404);
  });

  it('bilinmeyen veri seti kimliği 404 döner', async () => {
    const res = await request(app).get('/api/costs/gaps').query({ datasetId: 999_999 });
    expect(res.status).toBe(404);
  });
});
