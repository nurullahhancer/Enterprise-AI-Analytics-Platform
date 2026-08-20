import { describe, expect, it } from 'vitest';
import { buildDatasetProfile } from './profiler';
import { classifyDataset } from './classifier';

/**
 * Veri türü tanıma doğruluk paketi.
 *
 * Sınıflandırıcı kural tabanlıdır; bu yüzden "hangi veriyi tanıyabiliyoruz"
 * sorusunun cevabı kodun kendisinden değil, gerçek dosya başlıklarına benzeyen
 * bu örneklerden okunmalıdır. Yeni bir veri türü desteklendiğinde buraya örnek
 * eklenir; bir kural genişletildiğinde de bu paket eski türlerin bozulmadığını
 * gösterir.
 */
interface Case { name: string; expected: string | string[]; csv: string }

const cases: Case[] = [
  { name: 'Muhasebe fatura (TR)', expected: 'financial', csv:
    'fatura_tarihi,fatura_no,cari_hesap,matrah,kdv_tutari,net_tutar\n2026-01-05,F-1,ABC Ltd,10000,2000,12000\n2026-01-06,F-2,XYZ AS,7500,1500,9000\n2026-01-07,F-3,Mega Gida,5000,1000,6000\n2026-01-08,F-4,Atlas,3000,600,3600\n' },

  { name: 'Kanonik muhasebe CSV (platform ciktisi)', expected: 'financial', csv:
    'belge_turu,belge_no,belge_tarihi,cari_hesap,matrah,kdv_tutari,net_tutar\nsatis_faturasi,F-1,2026-01-05,ABC Ltd,10000,2000,12000\nsatis_faturasi,F-2,2026-01-09,XYZ AS,7500,1500,9000\nsatis_faturasi,F-3,2026-02-02,Mega,9900,1980,11880\n' },

  { name: 'Parasut ham export (TR basliklar)', expected: 'financial', csv:
    'Fatura No,Düzenleme Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam\nF-1,05.01.2026,ABC,Danismanlik,10000,2000,12000\nF-2,09.01.2026,XYZ,Nakliye,7500,1500,9000\nF-3,15.01.2026,Mega,Bakim,12400,2480,14880\n' },

  { name: 'Satis (TR)', expected: 'sales', csv:
    'tarih,urun,kategori,adet,birim_fiyat,ciro,musteri\n2026-01-01,Kalem,Kirtasiye,10,5,50,ABC\n2026-01-02,Defter,Kirtasiye,4,25,100,XYZ\n2026-01-03,Silgi,Kirtasiye,20,2,40,Mega\n2026-01-04,Kalem,Kirtasiye,15,5,75,Atlas\n' },

  { name: 'Sales (EN)', expected: 'sales', csv:
    'order_date,product,category,quantity,unit_price,revenue,customer\n2026-01-01,Pen,Stationery,10,5,50,ABC\n2026-01-02,Notebook,Stationery,4,25,100,XYZ\n2026-01-03,Eraser,Stationery,20,2,40,Mega\n' },

  { name: 'Insan kaynaklari', expected: 'hr', csv:
    'personel_no,ad_soyad,departman,unvan,ise_giris_tarihi,maas,devamsizlik_gun\n1,Ali Y,Satis,Uzman,2022-01-05,45000,2\n2,Ayse K,IK,Mudur,2020-03-11,72000,0\n3,Mert D,Uretim,Operator,2023-07-01,32000,5\n' },

  { name: 'Stok / envanter', expected: 'inventory', csv:
    'urun_kodu,urun_adi,depo,stok_adedi,kritik_seviye,son_giris_tarihi\nSKU-1,Kalem,Merkez,120,50,2026-01-04\nSKU-2,Defter,Merkez,15,40,2026-01-06\nSKU-3,Silgi,Sube,300,100,2026-01-08\n' },

  { name: 'Operasyon / lojistik', expected: 'operations', csv:
    'siparis_no,cikis_tarihi,teslim_tarihi,teslim_suresi_saat,gecikme_dakika,durum\nS-1,2026-01-01,2026-01-02,26,45,Teslim\nS-2,2026-01-02,2026-01-02,8,0,Teslim\nS-3,2026-01-03,2026-01-06,70,600,Gecikti\n' },

  { name: 'Musteri yorumlari', expected: 'customer_feedback', csv:
    'tarih,musteri,yorum,puan\n2026-01-01,ABC,Kargo cok gec geldi ama urun guzel,3\n2026-01-02,XYZ,Urun kalitesi beklentimin altinda kaldi,2\n2026-01-03,Mega,Hizli teslimat tesekkurler,5\n' },

  { name: 'Alakasiz (kisi listesi)', expected: 'generic_tabular', csv:
    'ad,soyad,sehir,dogum_yili\nAli,Yilmaz,Ankara,1990\nAyse,Kaya,Izmir,1985\nMert,Demir,Bursa,1998\n' },

  { name: 'Sensor / IoT', expected: 'generic_tabular', csv:
    'zaman,cihaz_id,sicaklik,nem,basinc\n2026-01-01T00:00,C1,21.4,45,1012\n2026-01-01T01:00,C1,21.1,46,1011\n2026-01-01T02:00,C2,19.8,52,1013\n' },

  { name: 'Karisik satis + muhasebe', expected: ['sales', 'financial'], csv:
    'fatura_tarihi,fatura_no,musteri,urun,adet,birim_fiyat,matrah,kdv_tutari,net_tutar\n2026-01-01,F-1,ABC,Kalem,10,5,50,10,60\n2026-01-02,F-2,XYZ,Defter,4,25,100,20,120\n2026-01-03,F-3,Mega,Silgi,20,2,40,8,48\n' }
];


describe('classifyDataset — veri turu tanima dogrulugu', () => {
  for (const testCase of cases) {
    it(`${testCase.name} -> ${Array.isArray(testCase.expected) ? testCase.expected.join('/') : testCase.expected}`, () => {
      const profile = buildDatasetProfile(testCase.csv);
      const result = classifyDataset(profile);
      const expected = Array.isArray(testCase.expected) ? testCase.expected : [testCase.expected];
      expect(expected).toContain(result.primaryType);
    });
  }

  it('teslimat kolonlari olan e-ticaret siparis verisinde satis birincil kalir', () => {
    // Operasyon sinyalleri genisletildikten sonraki gerileme testi: siparis
    // verisinde teslim tarihi ve durum kolonu bulunmasi, verinin satis verisi
    // olmaktan cikmasi anlamina gelmez.
    const csv = [
      'siparis_tarihi,urun,kategori,adet,birim_fiyat,ciro,musteri,teslim_tarihi,durum',
      '2026-01-01,Kalem,Kirtasiye,10,5,50,ABC,2026-01-03,Teslim',
      '2026-01-02,Defter,Kirtasiye,4,25,100,XYZ,2026-01-05,Teslim',
      '2026-01-03,Silgi,Kirtasiye,20,2,40,Mega,2026-01-04,Teslim'
    ].join('\n');

    const result = classifyDataset(buildDatasetProfile(csv));
    expect(result.primaryType).toBe('sales');
  });

  it('tanidigi turde gerekce (matchedSignals) doner', () => {
    const csv = 'fatura_tarihi,cari_hesap,matrah,kdv_tutari\n2026-01-05,ABC,1000,200\n2026-01-06,XYZ,2000,400\n';
    const result = classifyDataset(buildDatasetProfile(csv));

    expect(result.primaryType).toBe('financial');
    expect(result.matchedSignals.length).toBeGreaterThan(0);
    expect(result.source).toBe('auto');
  });

  it('taniyamadiginda uydurmaz, generic_tabular der', () => {
    const csv = 'a,b,c\n1,2,3\n4,5,6\n7,8,9\n';
    const result = classifyDataset(buildDatasetProfile(csv));

    expect(result.primaryType).toBe('generic_tabular');
    expect(result.matchedSignals[0]).toMatch(/belirgin bir dikey kategori sinyali bulunamadı/);
  });

  it('kullanici secimi otomatik tanimayi ezer', () => {
    const csv = 'fatura_tarihi,cari_hesap,matrah,kdv_tutari\n2026-01-05,ABC,1000,200\n';
    const result = classifyDataset(buildDatasetProfile(csv), 'hr');

    expect(result.primaryType).toBe('hr');
    expect(result.source).toBe('user_override');
  });
});
