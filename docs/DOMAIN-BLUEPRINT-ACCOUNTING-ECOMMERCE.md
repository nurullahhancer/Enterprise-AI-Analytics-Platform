# Muhasebe ve E-Ticaret Alan Tasarımı

Bu belge ürünün muhasebe ve e-ticaret verisini nasıl tanıyacağını, hangi
hesapları hangi kanıtlarla yapacağını ve kullanıcıya hangi kararları
destekleyeceğini tanımlar. Amaç bir muhasebe programının kayıt/posting işlevini
taklit etmek değil; işletmenin mevcut kaynaklarından denetlenebilir yönetim
analitiği üretmektir.

## Değişmez doğruluk kuralları

1. **Satır, sipariş değildir.** Bir sipariş birden fazla ürün satırı taşıyabilir.
   Sipariş sayısı benzersiz sipariş kimliğinden hesaplanır; kimlik yoksa her
   satırın sipariş varsayıldığı açıkça belirtilir.
2. **Brüt satış, net satış ve tahsil edilen toplam farklıdır.** Vergi ve kargo
   ürün geliri değildir; indirim ve iade ayrı düzeltmelerdir.
3. **İade, iptal ve refund aynı olay değildir.** Fiziksel dönüş, sipariş iptali
   ve müşteriye para çıkışı ayrı durum/tarih/tutar alanlarıyla izlenir. Shopify
   da bir refund kaydının tek başına ödemenin gerçekten tamamlandığını garanti
   etmediğini, işlem durumunun ayrıca kontrol edilmesi gerektiğini belirtir.
4. **Tahakkuk ve nakit ayrılır.** Fatura tarihi gelir/giderin, ödeme/tahsilat
   tarihi nakdin dönemini belirler. Fatura toplamı banka girişi değildir.
5. **Maliyet kapsamı tam değilse kâr yoktur.** Boş maliyet sıfır sayılmaz.
6. **Farklı para birimleri kur olmadan toplanmaz.** Mağaza para birimi ile
   müşterinin gördüğü para birimi ayrı tutulur.
7. **Vergi oranı kod içine sabitlenmez.** Mevzuat ve oranlar değişebilir;
   dosyadan, belge satırından veya sürümlü kullanıcı yapılandırmasından gelir.
8. **Tekrarlanan satırlar silinmez.** Gerekli metrik doğru veri seviyesinde
   (sipariş, kalem, ödeme, iade) gruplanır; ham veri korunur.
9. **Her sonuç kaynak kolonunu ve kapsamını taşır.** Hesaplanamayan değer
   `null` olur ve eksik alan kullanıcıya söylenir.

## Muhasebe dünyası

### Veri katmanları

| Katman | Temel kayıtlar | Kullanıcının cevabını aradığı sorular |
|---|---|---|
| Belge | satış/alış faturası, iade, masraf, e-Fatura/e-Arşiv | Ne sattım/aldım, matrah ve vergi doğru mu? |
| Tahsilat/ödeme | banka, kasa, POS, ödeme sağlayıcı, mahsup | Para gerçekten geldi mi, hangi belge kapandı? |
| Cari alt defter | müşteri/tedarikçi açık kalemleri | Kimden ne kadar alacağım, kime ne zaman ödeyeceğim? |
| Genel defter | yevmiye, fiş, hesap, borç/alacak, boyut | Kayıt dengeli mi, hangi hesap/masraf merkezi hareket etti? |
| Finansal tablo | mizan, bilanço, gelir, nakit akışı, özkaynak | Kârlılık, finansal durum ve nakit üretimi nasıl? |
| Yönetim muhasebesi | bütçe, gerçekleşen, ürün/proje/merkez maliyeti | Sapma nereden geliyor, hangi iş gerçekten kârlı? |
| Vergi/mutabakat | hesaplanan/indirilecek KDV, stopaj, beyan dönemi | Defter, belge ve beyan toplamları uyuşuyor mu? |

KGK; TFRS, BOBİ FRS ve KÜMİ FRS için finansal durum, kâr/zarar, nakit akışı
ve özkaynak değişim tablolarının resmî elektronik raporlama şablonlarını
yayımlar. Ürünün tablo sözlüğü bu sürümlü şablonlardan beslenmelidir:
[KGK Elektronik Finansal Raporlama](https://kgk.gov.tr/DynamicContentDetail/9190/Elektronik-Finansal-Raporlama).

### Muhasebe raporları ve hesap sözleşmeleri

#### Mizan ve genel defter

- Gerekli alanlar: hesap kodu, dönem, açılış borç/alacak, dönem borç/alacak,
  kapanış borç/alacak veya bakiye.
- Kontrol: aynı kapsamda toplam borç ile toplam alacak farkı.
- Genel defterde ek alanlar: kayıt tarihi, fiş/yevmiye no, belge no, açıklama,
  hesap ve finansal boyutlar.
- Borç/alacak, banka bağlamı yoksa nakit giriş/çıkış anlamına gelmez.
- Özet ve detay mizanlarda açılış, borç, alacak, net fark ve kapanış alanları
  yaygın standarttır: [Microsoft Dynamics mizan raporları](https://learn.microsoft.com/en-us/dynamics365/finance/general-ledger/trial-balance-financial-reports).

#### Finansal durum (bilanço)

- Ana denklem: `Varlıklar = Yükümlülükler + Özkaynaklar`.
- En az iki karşılaştırmalı dönem desteklenmeli; yalnızca son satırı toplamak
  yerine dönem sütunu açıkça seçilmelidir.
- Dikey `Kalem/Tutar`, geniş kolonlu ve hesap-kodu hiyerarşili formatlar ayrı
  biçimlerdir.
- Kullanıcıya toplamın yanında dönen/duran varlık, kısa/uzun vadeli
  yükümlülük, özkaynak ve dönemsel değişim gösterilir.

#### Kâr veya zarar tablosu

- Satış hasılatı, satış indirimleri/iade, net satış, satışların maliyeti,
  brüt kâr, faaliyet giderleri, esas faaliyet sonucu, finansman, vergi ve net
  dönem sonucu ayrı kalemlerdir.
- `Brüt kâr = net satış - satışların maliyeti`.
- `Brüt marj = brüt kâr / net satış`; net satış sıfırsa tanımsızdır.
- Faaliyet gideri COGS içine sessizce eklenmez; brüt ve faaliyet kârı ayrılır.

#### Nakit akış tablosu

- Faaliyet, yatırım ve finansman akışları ayrı gösterilir.
- Doğrudan yöntemde ana tahsilat/ödeme sınıfları; dolaylı yöntemde kâr,
  nakit dışı kalemler ve işletme sermayesi düzeltmeleri gerekir.
- Nakit gerektirmeyen yatırım/finansman işlemleri nakit akışına yazılmaz.
- Dönem sonu nakit, bilançodaki nakit ve nakit benzerleriyle uzlaştırılır.
  Kaynak: [IFRS IAS 7](https://www.ifrs.org/issued-standards/list-of-standards/ias-7-statement-of-cash-flows/).

#### Cari yaşlandırma ve tahsilat

- Gerekli alanlar: cari kimliği, belge no, belge tarihi, vade tarihi, orijinal
  tutar, kapanan tutar, açık tutar, para birimi ve mahsup/kapama bağlantısı.
- Yaş `rapor kesim tarihi - vade tarihi` ile hesaplanır; fatura tarihine göre
  yaşlandırma ancak kullanıcı özellikle seçerse yapılır.
- Varsayılan kovalar yapılandırılabilir olmalı: vadesi gelmemiş, 1–30, 31–60,
  61–90, 90+ gün.
- Negatif bakiyeler, mahsup edilmemiş ödemeler ve işlem para birimi ayrı
  seçeneklerdir: [Dynamics müşteri yaşlandırma raporu](https://learn.microsoft.com/en-us/dynamics365/finance/accounts-receivable/customer-aging).
- Karar çıktıları: geciken toplam, en riskli cariler, yaklaşan ödeme yükü,
  tahsilat önceliği ve açık belge listesine drill-down.

#### Vergi ve belge mutabakatı

- Satış KDV'si (hesaplanan/output), alış KDV'si (indirilecek/input), tevkifat,
  istisna kodu ve matrah türleri ayrı taşınır.
- Kontroller satır ve belge düzeyinde yapılır: matrah + vergiler + diğer
  masraflar - indirimler = ödenecek tutar.
- e-Fatura/e-Arşiv alanları UBL-TR ve güncel GİB kılavuzlarına göre sürümlenir;
  XML yönü tahmin edilmez. Kaynak: [GİB e-Belge kılavuzları](https://ebelge.gib.gov.tr/dosyalar/kilavuzlar/).
- Ürün vergi danışmanlığı vermez; dosyadaki/beyan yapılandırmasındaki veriyi
  uzlaştırır ve tutarsızlığı gösterir.

### Muhasebe kullanıcısının beklediği karar ekranları

1. Finans yöneticisi: kâr, nakit, işletme sermayesi, bütçe sapması.
2. Muhasebeci: mizan/fiş dengesi, hesap hareketi, KDV ve belge mutabakatı.
3. Tahsilat sorumlusu: açık alacak, yaşlandırma, vade ve müşteri riski.
4. Satın alma: açık borç, yaklaşan ödeme, tedarikçi yoğunlaşması.
5. İşletme sahibi: “para nereden geldi, nereye gitti, gerçekten ne kazandım?”
   sorusunun belgeye kadar izlenebilir cevabı.

## E-ticaret dünyası

### Veri olayları ve seviyeleri

| Seviye | Kimlik | Örnek alanlar |
|---|---|---|
| Oturum/olay | session/event id | view_item, add_to_cart, begin_checkout, purchase |
| Sipariş | order id | tarih, müşteri, kanal, ödeme/durum, toplam |
| Sipariş kalemi | order id + line id/SKU | ürün, varyant, miktar, fiyat, indirim, maliyet |
| Ödeme | transaction id | provider, captured/pending/failed, tutar, ücret |
| Gönderi | fulfillment/tracking id | depo, taşıyıcı, sevk/teslim zamanı, kargo maliyeti |
| İade | return id + line id | neden, miktar, fiziksel durum, stok geri girişi |
| Refund | refund/transaction id | gerçek para iadesi, durum, tarih, vergi/kargo payı |
| Pazaryeri hakedişi | settlement id | komisyon, hizmet/reklam/kargo kesintisi, net ödeme |
| Stok hareketi | SKU + konum + zaman | başlangıç, giriş, satış, iade, düzeltme, kapanış |

Shopify sipariş nesnesi finansal durum, gönderim durumu, satış kanalı, risk,
kalem ve müşteri ilişkilerini ayrı taşır; iade ve refund kayıtları da ayrı
nesnelerdir: [Shopify Orders API](https://shopify.dev/docs/api/admin-graphql/latest/queries/orders),
[Shopify Refund](https://shopify.dev/docs/api/admin-graphql/latest/queries/Refund).

### Satış şelalesi ve temel formüller

- `Brüt ürün satışı = Σ(liste/satış fiyatı × net satılan miktar)`.
- `Net ürün satışı = brüt satış - indirimler - ürün iadeleri`.
- `Sipariş toplamı = net ürün satışı + vergiler + kargo + ücretler` (kaynak
  platformun bileşen tanımına göre).
- `Sipariş sayısı = benzersiz order_id`; ürün satırı sayısı değildir.
- `AOV = net satış / sipariş sayısı` ürünün varsayılan tanımıdır. Platform
  karşılaştırmasında tanım etiketi taşınır; Shopify pazarlama raporunda AOV
  brüt satış eksi indirim / sipariş, WooCommerce'te net satış / sipariş olarak
  tanımlanır.
- WooCommerce resmî tanımı: brüt satış ürün fiyatı × miktar; net satış brüt
  eksi iade ve kupon; toplam satış bunlara vergi ve kargoyu ekler:
  [WooCommerce Analytics](https://woocommerce.com/document/woocommerce-analytics/).
- `Brüt kâr = net ürün satışı - COGS`.
- `Brüt marj = brüt kâr / net ürün satışı`. Maliyet yalnızca bazı ürünlerde
  varsa marj gösterilmez: [Shopify profit reports](https://help.shopify.com/en/manual/reports-and-analytics/shopify-reports/report-types/default-reports/profit-reports).

### Kullanıcının ihtiyaç duyduğu e-ticaret analizleri

#### Sipariş ve ürün kârlılığı

- Ürün/varyant/kategori/marka/kanal bazında net satış, COGS, brüt kâr.
- Pazaryeri komisyonu, ödeme komisyonu, kargo maliyeti, reklam ve iade maliyeti
  geldikçe katkı kârı: `net satış - COGS - değişken kanal maliyetleri`.
- Maliyet yoksa ciro sıralaması kârlılık sıralaması diye sunulmaz.

#### Dönüşüm hunisi ve pazarlama

- Olaylar: ürün listeleme/görüntüleme, sepete ekleme/çıkarma, checkout,
  ödeme bilgisi, purchase ve refund. GA4, `purchase` için transaction id,
  currency, value ve items; ürün bazlı refund analizi için refund kalemlerini
  önerir: [GA4 e-commerce ölçümü](https://developers.google.com/analytics/devguides/collection/ga4/ecommerce).
- `Dönüşüm = sipariş / oturum`, `Sepete ekleme = add_to_cart / ürün oturumu`,
  `Checkout tamamlama = purchase / begin_checkout`.
- `ROAS = ilişkilendirilen satış / reklam harcaması`.
- `CAC = reklam + satış harcaması / ilişkilendirilen yeni müşteri`.
- `CTR = tıklama / gösterim`; payda ve attribution modeli görünür olmalıdır.
  Kaynak: [Shopify marketing performance](https://help.shopify.com/en/manual/promoting-marketing/analyze-marketing/marketing-performance).
- Reklam platformu satışları ile mağaza siparişleri attribution farkı yüzünden
  birebir eşit kabul edilmez.

#### Müşteri ve retention

- Yeni/geri dönen müşteri, tekrar satın alma oranı, siparişler arası süre,
  cohort retention ve RFM.
- RFM gerçekten `recency + frequency + monetary` kullanmalıdır; yalnızca
  sipariş sayısı ve harcama ile “At-Risk/Lost” denmez.
- LTV ölçülen dönem, brüt kâr temeli ve gözlem penceresiyle etiketlenir;
  kısa geçmişten ömür boyu değer kesin sayı olarak sunulmaz.

#### İade ve operasyon

- Sipariş iptali, return talebi, fiziksel teslim alma, kalite kontrol, stok geri
  girişi ve refund başarı durumu ayrı aşamalardır.
- Ürün/varyant/beden, iade nedeni, kanal, taşıyıcı ve teslimat süresi kırılımları.
- İade oranının hem sipariş hem adet hem tutar tanımı ayrı gösterilir.

#### Stok ve tedarik

- SKU + varyant + lokasyon seviyesinde başlangıç/giriş/satış/iade/düzeltme/
  kapanış mutabakatı.
- `Sell-through = satılan / (satılan + dönem sonu stok)`.
- `Kalan stok günü = dönem sonu stok / günlük satış hızı`; satış penceresi ve
  stokta olmayan günler belirtilir.
- ABC gelir temelliyse kâr ABC'si diye sunulmaz. Shopify'ın resmî raporu A/B/C
  sınıflarını gelir katkısıyla ve sell-through'u yukarıdaki formülle tanımlar:
  [Shopify inventory reports](https://help.shopify.com/en/manual/reports-and-analytics/shopify-reports/report-types/default-reports/inventory-reports).
- Amazon FBA stok defteri başlangıç, giriş, müşteri siparişi, iade, düzeltme,
  removal ve kapanış bakiyesini uzlaştırır:
  [Amazon FBA Inventory Ledger](https://developer-docs.amazon.com/sp-api/lang-en_EN/docs/report-type-values-fba).

## Kanonik veri sözleşmesi

Tek bir dev tablo yerine ilişkili olay tabloları kullanılmalıdır:

- `commerce_orders`: sipariş kimliği, müşteri, kanal, tarihler, durumlar,
  mağaza/sunum para birimleri ve sipariş düzeyi tutarlar.
- `commerce_order_lines`: kalem kimliği, SKU/varyant, net miktar, birim fiyat,
  satır indirimi, net satış ve satış anındaki birim maliyet.
- `commerce_payments`: capture/refund/chargeback işlemleri ve sağlayıcı ücreti.
- `commerce_fulfillments`: depo, taşıyıcı, takip ve teslimat süreleri.
- `commerce_returns`: neden, durum, fiziksel adet ve stok etkisi.
- `commerce_settlements`: pazaryeri hakedişi ile komisyon/kesinti/net ödeme.
- `accounting_documents`: belge/matrah/vergi/toplam ve cari.
- `accounting_entries`: fiş, hesap, borç/alacak ve finansal boyut.
- `accounting_open_items`: vade, açık tutar ve kapama bağlantıları.

CSV yüklemesi bu seviyelerden hangisini içerdiğini belirler; farklı seviyedeki
alanları aynı satırda bulsa bile toplama seviyesi metrik bazında seçilir.

## Uygulama yol haritası

### P0 — ölçüm doğruluğu

- [x] Mizan/bilanço/gelir/nakit/cari/sabit kıymet türüne özel analiz.
- [x] Satır sayısı yerine benzersiz sipariş sayısı ve doğru AOV.
- [x] Brüt satış, indirim, iade, net satış, vergi, kargo ve COGS ayrımı.
- [x] Çoklu para birimi ve eksik maliyet koruması.
- [x] Gerçek RFM recency skoru ve veri setinin son alışveriş tarihine bağlı gözlem penceresi.

### P1 — işletmenin para kararları

- [x] Cari açık kalem ve müşteri/tedarikçi yaşlandırma.
- [x] E-ticaret pazaryeri hakediş/komisyon/kargo/reklam sonrası katkı kârı.
- [x] Sipariş–ödeme–refund ve fatura–tahsilat mutabakatı.
- [x] Ürün/varyant/kanal bazında kârlılık ve iade nedeni.

Uygulanan güvenlik sınırları: kesim tarihi yoksa bugünün tarihi yerine dosyanın
son tarihi kullanılır; karışık para birimleri kur olmadan toplanmaz; ödeme ve
hakedişler ürün satırlarında tekrar etse bile kimlik/sipariş düzeyinde bir kez
sayılır; sipariş düzeyi giderler ürünlere keyfî oranla dağıtılmaz. Bu kurallar
`p1Domain.test.ts` içindeki bağımsız beklenen değerlerle ve gerçek
yükleme/pano API'sini kullanan iki kabul senaryosuyla sabitlenmiştir.

### P2 — büyüme ve stok

- [ ] GA4 event-funnel veri türü ve dönüşüm aşamaları.
- [ ] Kampanya/kanal ROAS, CAC ve attribution etiketi.
- [ ] SKU-lokasyon stok defteri, sell-through, stokta kalma günü, reorder.
- [ ] Cohort retention, tekrar satın alma ve ölçülü LTV.

### P3 — yönetim muhasebesi

- [ ] Bütçe–gerçekleşen ve sapma ağacı.
- [ ] Masraf merkezi, proje ve ürün katkı kârlılığı.
- [ ] Doğrudan/dolaylı nakit akışı ile bilanço mutabakatı.
- [ ] Dönem karşılaştırma, oranlar ve belgeye drill-down.

Her faz gerçek müşteri exportlarıyla kabul testine girer. Platform adı veya
kolon sözlüğü tek başına başarı sayılmaz; beklenen sonuç bağımsız olarak
hesaplanır ve testte sabitlenir.
