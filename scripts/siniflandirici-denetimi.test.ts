import { describe, expect, it } from 'vitest';
import { analyzeDatasetIntelligence } from '../src/server/intelligence/engine';
import { SENARYOLAR, csvYap } from './siniflandirici-denetimi';

/**
 * Gerçek dışa aktarım formatları — kalıcı koruma.
 *
 * `__fixtures__` altındaki dosyaların başlıkları sınıflandırıcının kurallarını
 * yazan kişi tarafından seçildi; böyle bir testin geçmesi sistemin GERÇEK
 * dosyaları tanıdığını kanıtlamaz. Bu paket, Türk KOBİ'lerin fiilen kullandığı
 * yazılımların belgelenmiş başlıklarını kullanır.
 *
 * Bu paket bir kez kırmızıya döndü ve gerçek bir hata yakaladı: "fatura"
 * sözlükteydi ama "invoice" değildi; Shopify, Stripe ve QuickBooks dosyaları
 * eşiğin bir puan altında kalıp "genel tablo" oluyor, hiçbir uzman analiz
 * çalışmıyordu.
 */
describe('sınıflandırıcı — gerçek dışa aktarım formatları', () => {
  for (const senaryo of SENARYOLAR) {
    it(`${senaryo.ad} → ${senaryo.beklenen}`, () => {
      const sonuc = analyzeDatasetIntelligence(csvYap(senaryo), 'test', 'test.csv');
      expect(sonuc.classification.primaryType).toBe(senaryo.beklenen);
    });
  }

  it('tanınan her dosyada gerekçe döner — sebepsiz sınıflandırma yok', () => {
    for (const senaryo of SENARYOLAR) {
      if (senaryo.beklenen === 'generic_tabular') continue;
      const sonuc = analyzeDatasetIntelligence(csvYap(senaryo), 'test', 'test.csv');
      expect(sonuc.classification.matchedSignals.length, senaryo.ad).toBeGreaterThan(0);
    }
  });

  it('10M Türk market şemasında ürün adı yorum, miktar puan ve birleşik ID alanları metrik sayılmaz', () => {
    const headers = 'ID,ORDERID,ORDERDETAILID,DATE_,USERID,USERNAME_,NAMESURNAME,STATUS_,ITEMID,ITEMCODE,ITEMNAME,AMOUNT,UNITPRICE,PRICE,TOTALPRICE,CATEGORY1,CATEGORY2,CATEGORY3,CATEGORY4,BRAND,USERGENDER,USERBIRTHDATE,REGION,CITY,TOWN,DISTRICT,ADDRESSID';
    const rows = Array.from({ length: 100 }, (_, index) => [
      index + 1,
      Math.floor(index / 5) + 1,
      index + 1000,
      `202${index % 3 + 1}-01-${String(index % 28 + 1).padStart(2, '0')} 00:00:00`,
      index % 25 + 1,
      `kullanici_${index % 25}@fakehotmail.com`,
      `Müşteri Adı ${index % 25}`,
      1,
      index % 30 + 1,
      7000 + index % 30,
      `UZUN ÜRÜN ADI VE PAKET AÇIKLAMASI MODEL ${index % 30}`,
      index % 10 + 1,
      48.5,
      25.34,
      ((index % 10) + 1) * 25.34,
      'EV', 'KITAP-DERGI-KIRTASIYE', 'KITAP', 'KITAPLAR', 'MARKA', 'K',
      '1991-04-16', 'Karadeniz', 'Zonguldak', 'DEVREK', 'AĞALAR MAH.', index % 25 + 1
    ].join(','));
    const sonuc = analyzeDatasetIntelligence([headers, ...rows].join('\n'), 'test', 'sales10m.csv');
    const kolon = (name: string) => sonuc.profile.columns.find((item) => item.name === name);

    expect(sonuc.classification.primaryType).toBe('sales');
    expect(sonuc.classification.scores.customer_feedback).toBe(0);
    for (const name of ['USERID', 'ITEMID', 'ITEMCODE', 'ORDERID', 'ORDERDETAILID', 'ADDRESSID', 'USERNAME_']) {
      expect(kolon(name)?.role, name).toBe('identifier');
    }
    expect(kolon('AMOUNT')?.role).toBe('metric');
    expect(kolon('ITEMNAME')?.role).toBe('dimension');
  });

  it('puan kolonu olmayan kısa Türkçe yorum dosyasını müşteri geri bildirimi olarak tanır', () => {
    const csv = [
      'yorum,referans',
      '"Çok güzel ve kaliteli",R-1',
      '"Berbat bir ürün",R-2',
      '"Kargo geç geldi",R-3',
      '"Memnun kaldım",R-4'
    ].join('\n');
    const sonuc = analyzeDatasetIntelligence(csv, 'test', 'yorumlar.csv');

    expect(sonuc.classification.primaryType).toBe('customer_feedback');
    expect(sonuc.profile.columns.find((column) => column.name === 'yorum')?.role).toBe('text');
  });
});
