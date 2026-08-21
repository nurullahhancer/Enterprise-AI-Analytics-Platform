import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildDatasetProfile } from './profiler';
import { classifyDataset } from './classifier';

/**
 * Sözlük simetrisi — yapısal koruma.
 *
 * Yakalanan hata: kolon adı kalıpları Türkçe yazılmış, İngilizce karşılıklar
 * sonradan tek tek eklenmişti. "fatura" vardı, "invoice" yoktu. Sonuç: bir
 * QuickBooks fatura listesi — dünyanın en tipik muhasebe dosyası — eşiğin bir
 * puan altında kalıp "genel tablo" oluyordu.
 *
 * Bu test o hatanın sınıfını kapatır: her kavramın İKİ dilde de sözlükte
 * bulunduğunu denetler. Yeni bir terim yalnızca tek dilde eklenirse burası
 * kırmızıya döner — kimse fark etmeyi beklemek zorunda kalmaz.
 *
 * Denetim metnin kendisi üzerinden yapılır, çünkü korunmak istenen şey
 * davranış değil YAZIM DİSİPLİNİ: terim sözlükte iki dilde de yazılı olmalı.
 */
const kaynak = readFileSync(path.join(__dirname, 'classifier.ts'), 'utf-8');
const sozlukMetni = kaynak.slice(kaynak.indexOf('const SOZLUK'), kaynak.indexOf('} as const;'));

/** Türkçe terim ↔ İngilizce karşılığı. İkisi de sözlükte bulunmalı. */
const CIFTLER: Array<[string, string]> = [
  ['fatura', 'invoice'],
  ['belge', 'document'],
  ['kdv', 'vat'],
  ['vergi', 'tax'],
  ['cari', 'account'],
  ['defter', 'ledger'],
  ['borc', 'debit'],
  ['alacak', 'credit'],
  ['bakiye', 'balance'],
  ['mizan', 'trial balance'],
  ['yevmiye', 'journal'],
  ['muhasebe', 'accounting'],
  ['bilanco', 'balance sheet'],
  ['gelir tablosu', 'income statement'],
  ['kar zarar', 'profit and loss'],
  ['nakit akis tablosu', 'cash flow statement'],
  ['hesap plani', 'chart of accounts'],
  ['ana hesap', 'main account'],
  ['masraf merkezi', 'cost center'],
  ['kar merkezi', 'profit center'],
  ['sabit kiymet', 'fixed asset'],
  ['amortisman', 'depreciation'],
  ['stopaj', 'withholding'],
  ['tediye', 'cash disbursement'],
  ['tahsilat', 'collection'],
  ['odeme', 'payment'],
  ['iade', 'refund'],
  ['satis', 'sale'],
  ['siparis', 'order'],
  ['ciro', 'revenue'],
  ['sepet', 'cart'],
  ['indirim', 'discount'],
  ['urun', 'product'],
  ['hizmet', 'service'],
  ['kalem', 'lineitem'],
  ['adet', 'quantity'],
  ['fiyat', 'price'],
  ['tutar', 'amount'],
  ['musteri', 'customer'],
  ['kategori', 'category'],
  ['kanal', 'channel'],
  ['magaza', 'store'],
  ['personel', 'employee'],
  ['maas', 'salary'],
  ['departman', 'department'],
  ['stok', 'stock'],
  ['depo', 'warehouse'],
  ['makine', 'machine'],
  ['ariza', 'failure'],
  ['bakim', 'maintenance'],
  ['uretim', 'production'],
  ['durus', 'downtime'],
  ['vardiya', 'shift'],
  ['teslim', 'delivery'],
  ['kargo', 'shipment'],
  ['yorum', 'review'],
  ['sikayet', 'complaint'],
  ['memnuniyet', 'satisfaction'],
  ['puan', 'rating']
];

describe('kolon adı sözlüğü — iki dilli simetri', () => {
  for (const [turkce, ingilizce] of CIFTLER) {
    it(`"${turkce}" ve "${ingilizce}" birlikte tanımlı`, () => {
      expect(sozlukMetni, `Türkçe terim "${turkce}" sözlükte yok`).toContain(turkce);
      expect(
        sozlukMetni,
        `"${turkce}" sözlükte var ama İngilizcesi "${ingilizce}" yok — ` +
        'İngilizce dışa aktarım yapan dosyalar (Shopify, QuickBooks, Stripe…) sessizce tanınmaz'
      ).toContain(ingilizce);
    });
  }

  it('sözlük doğrudan sinyallerin içine gömülü kalıplarla atlatılmamış', () => {
    // Sinyaller sözlükten beslenmeli. Uzun bir kalıbın doğrudan `evaluate`
    // içine yazılması, simetri denetiminin göremeyeceği bir arka kapıdır.
    const gomulu = kaynak.match(/evaluate:[^\n]*\/[a-z|_ ]{60,}\//g) ?? [];
    expect(gomulu, `Sinyal içine gömülü uzun kalıp bulundu: ${gomulu.join(' , ')}`).toHaveLength(0);
  });
});

/**
 * Sözlük genişlerken en büyük risk, bir sınıfın diğerinin dosyalarını
 * çalmasıdır. Bu testler o sınırları sabitler: her biri gerçekte bir kez
 * kırılmış senaryodur.
 */
describe('sınıf sınırları — genişleyen sözlük komşu sınıfı çalmamalı', () => {
  const siniflandir = (csv: string) => classifyDataset(buildDatasetProfile(csv, 'x.csv')).primaryType;

  it('barkodlu stok listesi "satış" olmaz', () => {
    // Barkod hem satış hem stok dosyasında bulunur; belirleyici olan depo ve
    // kritik seviyedir.
    const csv = 'Stok Kodu,Stok Adı,Barkod,Depo,Mevcut Miktar,Kritik Seviye\n'
      + 'STK-1,Tisort,8691234567895,Merkez,120,30\n'
      + 'STK-2,Canta,8699876543210,Sube,18,25\n'
      + 'STK-3,Cuzdan,8695555666677,Merkez,64,20\n';
    expect(siniflandir(csv)).toBe('inventory');
  });

  it('komisyon kolonu olan pazaryeri sipariş raporu "finansal" olmaz', () => {
    // Komisyon bir muhasebe defterinin değil, pazaryeri raporunun alanıdır.
    const csv = 'Sipariş Numarası,Sipariş Tarihi,Ürün Adı,Adet,Birim Fiyat,Toplam Tutar,Komisyon\n'
      + 'SPR-1,05/01/2026,Tisort,2,299.90,599.80,65.98\n'
      + 'SPR-2,06/01/2026,Canta,1,450.00,450.00,49.50\n'
      + 'SPR-3,07/01/2026,Cuzdan,3,600.00,1800.00,198.00\n';
    expect(siniflandir(csv)).toBe('sales');
  });

  it('fatura numarası taşıyan satış listesi "finansal" olmaz', () => {
    // Satış işlem listelerinde de fatura numarası bulunur; muhasebeyi ayıran
    // KDV/cari/borç-alacak alanlarıdır.
    const csv = 'invoice_no,invoice_date,customer_id,category,quantity,price,shopping_mall\n'
      + 'I-1,05/08/2022,C-1,Clothing,5,1500.40,Kanyon\n'
      + 'I-2,12/12/2021,C-2,Shoes,3,1800.51,Forum\n'
      + 'I-3,09/11/2021,C-3,Books,1,300.08,Metrocity\n';
    expect(siniflandir(csv)).toBe('sales');
  });

  it('idari/istatistik tablo hâlâ "genel tablo" kalır', () => {
    // Sözlük genişledikçe her tabloyu bir kategoriye sokma riski artar.
    const csv = 'Yıl,İlçe,Karar Türü,Karar Sayısı\n2024,Kadıköy,Trafik,145\n2024,Beşiktaş,Yaya,89\n2025,Üsküdar,Sinyal,212\n';
    expect(siniflandir(csv)).toBe('generic_tabular');
  });
});
