/**
 * Connector normalizasyonunun sözleşmesi: **eksik veri uydurulmaz.**
 *
 * Bu modül üretim yoluna bağlanmadan önce yazıldı ve içinde, gerçek bir
 * müşteride sessizce yanlış finansal sonuç üretecek varsayımlar vardı:
 *
 *   quantity  || 1                     → miktarı bilinmeyen satır 1 adet sayılıyordu
 *   status    || 'DELIVERED'           → iptal/iade bilinmiyorsa teslim edilmiş sayılıyordu
 *   type      || 'INCOME'              → tanınmayan muhasebe kaydı gelir sayılıyordu
 *   orderDate || new Date()            → tarihsiz sipariş **bugüne** yazılıyordu
 *   amount: Math.abs(...)              → iade/alacak dekontu işareti kaybedip gelire dönüyordu
 *   unitPrice || 0                     → fiyatı bilinmeyen satır 0 TL'lik gerçek satır oluyordu
 *   orderId/sku uydurma                → iki farklı dosya çakışan kimlikler üretiyordu
 *
 * Yeni sözleşme: bilinmeyen alan `null` kalır, satır `NEEDS_REVIEW` işaretlenir
 * ve gerekçesi kayıt başına raporlanır. Karar motoru bu satırlardan finansal
 * sonuç çıkarmamalıdır.
 */

import { describe, expect, it } from 'vitest';
import { EComAccountingConnectorManager } from './ecom_connectors';

const N = EComAccountingConnectorManager;

describe('E-ticaret sipariş normalizasyonu', () => {
  it('maliyet yoksa uydurmaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 2, unitPrice: 25, totalAmount: 50, orderDate: '2026-01-05', status: 'DELIVERED' },
      { orderId: 'A2', sku: 'S2', quantity: 1, unitPrice: 50, totalAmount: 50, maliyet: 30, sehir: 'Ankara', orderDate: '2026-01-06', status: 'DELIVERED' }
    ]);

    expect(sonuc.records[0].costPrice).toBeNull();
    expect(sonuc.records[0].profitMargin).toBeNull();
    expect(sonuc.records[0].customerCity).toBeNull();
    expect(sonuc.records[1].costPrice).toBe(30);
    expect(sonuc.records[1].profitMargin).toBeCloseTo((50 - 30) / 50);
    expect(sonuc.dataQuality.recordsWithMissingCost).toBe(1);
  });

  it('miktar bilinmiyorsa 1 varsaymaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', unitPrice: 25, orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].quantity).toBeNull();
    expect(sonuc.records[0].reviewReasons).toContain('MIKTAR_YOK');
    expect(sonuc.records[0].reviewStatus).toBe('NEEDS_REVIEW');
  });

  it('miktarı sıfır olan gerçek satırı eksik saymaz', () => {
    // `quantity || 1` mantığı gerçek bir sıfırı da 1'e çeviriyordu.
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 0, unitPrice: 25, orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].quantity).toBe(0);
  });

  it('sipariş durumu bilinmiyorsa TESLİM EDİLDİ varsaymaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: 25, orderDate: '2026-01-05' }
    ]);
    expect(sonuc.records[0].status).toBe('UNKNOWN');
    expect(sonuc.records[0].reviewReasons).toContain('DURUM_YOK');
  });

  it('tanınmayan durum metnini teslim edilmiş saymaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: 25, orderDate: '2026-01-05', status: 'beklemede' }
    ]);
    expect(sonuc.records[0].status).toBe('UNKNOWN');
  });

  it('bilinen durumları doğru çevirir', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: '1', sku: 'S', quantity: 1, unitPrice: 1, orderDate: '2026-01-05', status: 'İade edildi' },
      { orderId: '2', sku: 'S', quantity: 1, unitPrice: 1, orderDate: '2026-01-05', status: 'İptal' },
      { orderId: '3', sku: 'S', quantity: 1, unitPrice: 1, orderDate: '2026-01-05', durum: 'Kargoya verildi' },
      { orderId: '4', sku: 'S', quantity: 1, unitPrice: 1, orderDate: '2026-01-05', status: 'Teslim edildi' }
    ]);
    expect(sonuc.records.map((r) => r.status)).toEqual(['RETURNED', 'CANCELLED', 'SHIPPED', 'DELIVERED']);
  });

  it('tarih yoksa bugünü yazmaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: 25, status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].orderDate).toBeNull();
    expect(sonuc.records[0].reviewReasons).toContain('TARIH_YOK');
  });

  it('çözülemeyen tarihi kabul etmez', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: 25, orderDate: 'gecen hafta', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].orderDate).toBeNull();
    expect(sonuc.records[0].reviewReasons).toContain('TARIH_COZULEMEDI');
  });

  it('sipariş numarası ve ürün kodu uydurmaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { quantity: 1, unitPrice: 25, orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].orderId).toBeNull();
    expect(sonuc.records[0].sku).toBeNull();
    expect(sonuc.records[0].reviewReasons).toEqual(expect.arrayContaining(['SIPARIS_NO_YOK', 'URUN_KODU_YOK']));
  });

  it('fiyat yoksa sıfır saymaz ve tutarı türetmez', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 3, orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].unitPrice).toBeNull();
    expect(sonuc.records[0].totalAmount).toBeNull();
  });

  it('miktar ve fiyat varsa tutarı türetir', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 3, unitPrice: 25, orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].totalAmount).toBe(75);
  });

  it('tutar sıfırken kâr marjını sıfır göstermez', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: 0, totalAmount: 0, maliyet: 10, orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].profitMargin).toBeNull();
  });

  it('Türkçe ondalık biçimli tutarı doğru okur', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: '1.250,50', totalAmount: '1.250,50', orderDate: '05.01.2026', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].unitPrice).toBeCloseTo(1250.5, 2);
    expect(sonuc.records[0].orderDate).toBe('2026-01-05');
  });

  it('temiz kayıtta inceleme bayrağı açmaz', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', productName: 'Kalem', quantity: 2, unitPrice: 25, totalAmount: 50, maliyet: 30, sehir: 'Ankara', orderDate: '2026-01-05', status: 'DELIVERED' }
    ]);
    expect(sonuc.records[0].reviewStatus).toBe('OK');
    expect(sonuc.records[0].reviewReasons).toEqual([]);
    expect(sonuc.dataQuality.recordsNeedingReview).toBe(0);
  });

  it('veri kalitesi özetini kayıt bazında raporlar', () => {
    const sonuc = N.normalizeEComOrders('EXCEL_CSV', [
      { orderId: 'A1', sku: 'S1', quantity: 1, unitPrice: 25, orderDate: '2026-01-05', status: 'DELIVERED' },
      { unitPrice: 25 }
    ]);
    expect(sonuc.dataQuality.totalRecords).toBe(2);
    expect(sonuc.dataQuality.recordsNeedingReview).toBe(1);
    expect(sonuc.dataQuality.completenessPct).toBe(50);
  });
});

describe('Muhasebe kaydı normalizasyonu', () => {
  it('tanınmayan işlem türünü GELİR saymaz', () => {
    const sonuc = N.normalizeAccountingRecords([
      { id: 'T1', tarih: '2026-01-05', tutar: 100, tur: 'virman' }
    ]);
    expect(sonuc.records[0].type).toBe('UNKNOWN');
    expect(sonuc.records[0].reviewStatus).toBe('NEEDS_REVIEW');
    expect(sonuc.records[0].reviewReasons).toContain('ISLEM_TURU_TANINMADI');
  });

  it('işlem türü hiç yoksa GELİR saymaz', () => {
    const sonuc = N.normalizeAccountingRecords([{ id: 'T1', tarih: '2026-01-05', tutar: 100 }]);
    expect(sonuc.records[0].type).toBe('UNKNOWN');
    expect(sonuc.records[0].reviewReasons).toContain('ISLEM_TURU_YOK');
  });

  it('bilinen türleri doğru çevirir', () => {
    const sonuc = N.normalizeAccountingRecords([
      { id: '1', tarih: '2026-01-05', tutar: 1, tur: 'Gider' },
      { id: '2', tarih: '2026-01-05', tutar: 1, tur: 'Alacak' },
      { id: '3', tarih: '2026-01-05', tutar: 1, tur: 'Borç' },
      { id: '4', tarih: '2026-01-05', tutar: 1, tur: 'Gelir' }
    ]);
    expect(sonuc.records.map((r) => r.type)).toEqual(['EXPENSE', 'RECEIVABLE', 'PAYABLE', 'INCOME']);
  });

  it('negatif tutarın işaretini korur', () => {
    // `Math.abs` bir iade/alacak dekontunu sessizce gelire çeviriyordu.
    const sonuc = N.normalizeAccountingRecords([
      { id: 'T1', tarih: '2026-01-05', tutar: -450, tur: 'Gelir' }
    ]);
    expect(sonuc.records[0].amount).toBe(-450);
    expect(sonuc.records[0].reviewReasons).toContain('NEGATIF_TUTAR');
  });

  it('tutar yoksa sıfır yazmaz', () => {
    const sonuc = N.normalizeAccountingRecords([{ id: 'T1', tarih: '2026-01-05', tur: 'Gelir' }]);
    expect(sonuc.records[0].amount).toBeNull();
    expect(sonuc.records[0].reviewReasons).toContain('TUTAR_YOK');
  });

  it('tarih ve kimlik uydurmaz', () => {
    const sonuc = N.normalizeAccountingRecords([{ tutar: 100, tur: 'Gelir' }]);
    expect(sonuc.records[0].transactionId).toBeNull();
    expect(sonuc.records[0].date).toBeNull();
    expect(sonuc.records[0].reviewReasons).toEqual(expect.arrayContaining(['ISLEM_NO_YOK', 'TARIH_YOK']));
  });

  it('kategori uydurmaz', () => {
    const sonuc = N.normalizeAccountingRecords([{ id: 'T1', tarih: '2026-01-05', tutar: 100, tur: 'Gelir' }]);
    expect(sonuc.records[0].category).toBeNull();
  });

  it('boş girdide boş sonuç döner', () => {
    expect(N.normalizeAccountingRecords([]).records).toEqual([]);
    expect(N.normalizeEComOrders('EXCEL_CSV', []).records).toEqual([]);
    expect(N.normalizeEComOrders('EXCEL_CSV', null as never).dataQuality.totalRecords).toBe(0);
  });
});
