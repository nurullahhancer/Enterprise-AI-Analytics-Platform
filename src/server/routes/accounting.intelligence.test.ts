/**
 * "Muhasebe Aktar" akışının, aktardığı veriyi analiz katmanına **tanıtması**
 * gerekir.
 *
 * Ölçüldü: aktarım kanonik CSV'yi normal bir veri seti olarak kaydediyor ama
 * veri seti zekâ kaydını hiç yazmıyordu. Gösterge paneli türü çapa dosyanın
 * zekâ kaydından okuduğu için muhasebe verisi `generic_tabular` sayılıyor,
 * "Derin Alan Analitiği" özel muhasebe/satış analizini atlıyordu. Yani
 * kullanıcı Paraşüt dosyasını doğru aktarsa bile ürünün en görünür özelliği
 * bu veride çalışmıyordu.
 */

import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createUserWithOrganization } from '../../lib/db';
import { getDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { AuthenticatedRequest } from '../index';
import accountingRouter from './accounting';

const PARASUT = [
  'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
  'FTR-001,05.01.2026,05.02.2026,ABC Teknoloji,Danışmanlık,"10.000,00","2.000,00","12.000,00",TRY',
  'FTR-002,09.01.2026,09.02.2026,XYZ Lojistik,Nakliye,"7.500,00","1.500,00","9.000,00",TRY',
  'FTR-003,15.01.2026,15.02.2026,ABC Teknoloji,Bakım,"5.000,00","1.000,00","6.000,00",TRY'
].join('\n');

describe('Muhasebe aktarımı ve veri seti zekâsı', () => {
  const app = express();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ownerEmail = `acc-intel-${suffix}@example.com`;
  let organizationId = '';

  beforeAll(async () => {
    organizationId = await createUserWithOrganization(ownerEmail, 'Muhasebe Sahibi', 'hash', { emailVerified: true });
    app.use(express.json({ limit: '2mb' }));
    app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      req.user = { email: ownerEmail, name: 'Muhasebe Sahibi', role: 'admin', token_version: 0 };
      req.organization = {
        organization_id: organizationId,
        organization_name: 'Muhasebe',
        organization_slug: 'muhasebe',
        plan_key: 'starter'
      };
      next();
    });
    app.use('/api/accounting', accountingRouter);
    app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: { code: 'INTERNAL', message: error.message } });
    });
  });

  it('aktarılan veri seti için zekâ kaydı yazılır', async () => {
    const response = await request(app)
      .post('/api/accounting/import')
      .send({ content: PARASUT, filename: 'ocak-faturalar.csv' })
      .expect(201);

    const datasetId = response.body.dataset.id;
    const intelligence = await getDatasetIntelligence(organizationId, String(datasetId));

    expect(intelligence).not.toBeNull();
    expect(intelligence!.profile.columns.map((column) => column.name)).toContain('net_tutar');
    // Kanonik muhasebe CSV'si genel bir tablo olarak değil, tanınmış bir tür
    // olarak sınıflandırılmalı; aksi hâlde özel analiz devreye girmez.
    expect(intelligence!.classification.primaryType).not.toBe('generic_tabular');
  });

  it('aynı kaynak yeniden aktarıldığında zekâ kaydı da tazelenir', async () => {
    const first = await request(app)
      .post('/api/accounting/import')
      .send({ content: PARASUT, filename: 'subat-faturalar.csv' })
      .expect(201);

    const genisletilmis = `${PARASUT}\nFTR-004,20.01.2026,20.02.2026,Yeni Musteri,Kurulum,"1.000,00","200,00","1.200,00",TRY`;
    const second = await request(app)
      .post('/api/accounting/import')
      .send({ content: genisletilmis, filename: 'subat-faturalar.csv' })
      .expect(201);

    // Aynı kaynak referansı: yeni veri seti yığılmaz, mevcut olan tazelenir.
    expect(second.body.dataset.id).toBe(first.body.dataset.id);

    const intelligence = await getDatasetIntelligence(organizationId, String(second.body.dataset.id));
    expect(intelligence).not.toBeNull();
    // Profil, yenilenen içeriğin satır sayısını yansıtmalı (3 değil 4).
    expect(intelligence!.profile.rowCount).toBe(4);
  });
});
