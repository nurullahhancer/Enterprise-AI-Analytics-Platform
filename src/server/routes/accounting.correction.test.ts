/**
 * "Muhasebe Aktar" ekranında **eşleme düzeltme** akışı.
 *
 * Kullanıcının gerçek yolu şu: dosyayı önizler, tutarların yanlış kolondan
 * geldiğini görür, açılır listeden doğru kolonu seçer, tekrar önizler ve
 * aktarır. Bu testteki beklenen değerler dosyadan **elle** hesaplandı; motorun
 * ürettiği sayı değil.
 */

import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createUserWithOrganization, getUserDataset, listUserDatasets } from '../../lib/db';
import { AuthenticatedRequest } from '../index';
import accountingRouter from './accounting';

/**
 * Küçük bir işletmenin kendi Excel'inden çıkmış, hiçbir şablona uymayan dosya.
 * "Toplam" tahsil edilen tutarı değil fatura toplamını gösteriyor; "Odenen"
 * ise kısmi tahsilat. Doğru matrah kolonu "Tutar".
 *
 * Elle hesap:  matrah = 1.250,50 + 3.400,00 + 780,25 = 5.430,75
 *              kdv    =   250,10 +   680,00 + 156,05 = 1.086,15
 */
const DUKKAN_DOSYASI = [
  'Tarih,Musteri,Aciklama,Tutar,KDV,Toplam,Odenen',
  '05.01.2026,Mahalle Bakkali,Toptan teslimat,"1.250,50","250,10","1.500,60","1.500,60"',
  '11.01.2026,Koy Marketi,Aylik siparis,"3.400,00","680,00","4.080,00","2.000,00"',
  '19.01.2026,Kirtasiye Sen,Ek siparis,"780,25","156,05","936,30","0,00"'
].join('\n');

describe('Muhasebe eşleme düzeltme akışı', () => {
  const app = express();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ownerEmail = `acc-fix-${suffix}@example.com`;
  let organizationId = '';

  beforeAll(async () => {
    organizationId = await createUserWithOrganization(ownerEmail, 'Dükkân Sahibi', 'hash', { emailVerified: true });
    app.use(express.json({ limit: '2mb' }));
    app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      req.user = { email: ownerEmail, name: 'Dükkân Sahibi', role: 'admin', token_version: 0 };
      req.organization = {
        organization_id: organizationId,
        organization_name: 'Dükkân',
        organization_slug: 'dukkan',
        plan_key: 'starter'
      };
      next();
    });
    app.use('/api/accounting', accountingRouter);
    app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: { code: 'INTERNAL', message: error.message } });
    });
  });

  it('kullanıcının düzelttiği eşleme, otomatik tanımayı ezer', async () => {
    // 1. Kullanıcı dosyayı önizler.
    const ilkOnizleme = await request(app)
      .post('/api/accounting/preview')
      .send({ content: DUKKAN_DOSYASI, filename: 'ocak.csv' })
      .expect(200);

    // 2. Tutarları yanlış bulup matrahı "Tutar" kolonuna, KDV'yi "KDV"
    //    kolonuna elle bağlar.
    const duzeltilmis = {
      documentDate: { column: 'Tarih' },
      counterparty: { column: 'Musteri' },
      description: { column: 'Aciklama' },
      netAmount: { column: 'Tutar' },
      taxAmount: { column: 'KDV' }
    };

    const ikinciOnizleme = await request(app)
      .post('/api/accounting/preview')
      .send({
        content: DUKKAN_DOSYASI,
        filename: 'ocak.csv',
        profileKey: ilkOnizleme.body.mapping.profileKey,
        defaultDocumentType: 'sales_invoice',
        mapping: duzeltilmis
      })
      .expect(200);

    // Kullanıcının seçimi kaynak olarak "custom" görünmeli; şablon geri
    // gelmemeli.
    expect(ikinciOnizleme.body.mapping.source).toBe('custom');
    expect(ikinciOnizleme.body.resolvedColumns.netAmount).toBe('Tutar');
    expect(ikinciOnizleme.body.counts.imported).toBe(3);
    expect(ikinciOnizleme.body.summary.totalNet).toBeCloseTo(5430.75, 2);
    expect(ikinciOnizleme.body.summary.totalTax).toBeCloseTo(1086.15, 2);

    // 3. Aktarır. Kaydedilen kanonik veri, önizlemede görülen sayıların
    //    aynısını içermeli — önizleme ile aktarım arasında sessiz bir fark
    //    olmamalı.
    const aktarim = await request(app)
      .post('/api/accounting/import')
      .send({
        content: DUKKAN_DOSYASI,
        filename: 'ocak.csv',
        profileKey: ilkOnizleme.body.mapping.profileKey,
        defaultDocumentType: 'sales_invoice',
        mapping: duzeltilmis
      })
      .expect(201);

    expect(aktarim.body.summary.totalNet).toBeCloseTo(5430.75, 2);
    expect(aktarim.body.counts.imported).toBe(3);

    const kaydedilen = await getUserDataset(organizationId, aktarim.body.dataset.id);
    expect(kaydedilen).not.toBeNull();
    const satirlar = kaydedilen!.file_content.trim().split('\n');
    expect(satirlar).toHaveLength(4); // başlık + 3 belge
    expect(satirlar[0]).toContain('matrah');
  });

  it('düzeltip yeniden aktarınca ikinci bir kopya oluşmaz', async () => {
    const gonder = (mapping?: Record<string, { column: string }>) => request(app)
      .post('/api/accounting/import')
      .send({
        content: DUKKAN_DOSYASI,
        filename: 'subat.csv',
        defaultDocumentType: 'sales_invoice',
        ...(mapping ? { mapping } : {})
      })
      .expect(201);

    const ilk = await gonder({
      documentDate: { column: 'Tarih' },
      counterparty: { column: 'Musteri' },
      netAmount: { column: 'Toplam' } // yanlış kolon
    });
    const ikinci = await gonder({
      documentDate: { column: 'Tarih' },
      counterparty: { column: 'Musteri' },
      netAmount: { column: 'Tutar' }, // düzeltildi
      taxAmount: { column: 'KDV' }
    });

    // Aynı kaynak dosyanın düzeltilmiş aktarımı, öncekinin **yerine** geçmeli.
    // Aksi hâlde iki kopya birlikte incelenir ve ciro iki katı görünür.
    expect(ikinci.body.dataset.id).toBe(ilk.body.dataset.id);
    expect(ikinci.body.summary.totalNet).toBeCloseTo(5430.75, 2);

    const subatKopyalari = (await listUserDatasets(organizationId))
      .filter((dataset) => dataset.filename === 'subat_kanonik.csv');
    expect(subatKopyalari).toHaveLength(1);
  });
});
