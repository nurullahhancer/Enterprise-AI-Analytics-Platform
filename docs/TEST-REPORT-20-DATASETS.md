# 22 farklı veri yükleme — satış öncesi kabul raporu

Tarih: 21 Ağustos 2026

Bu rapordaki 22 senaryo, yalnızca ayrıştırıcı fonksiyon çağrısıyla değil,
kimlik doğrulamalı `POST /api/upload` multipart akışından yüklenmiştir. Her
dosya için kaydedilen satır sayısı, otomatik tür, gösterge panelinin seçtiği
uzman analiz motoru ve önceden hesaplanmış iş sonucu doğrulanmıştır. Her
senaryodan sonra veri seti silinerek bir sonraki dosyayla karışması önlenmiştir.

| # | Kullanım senaryosu | Biçim | Beklenen / bulunan tür | Doğrulanan sonuç | Durum |
|---:|---|---|---|---|:---:|
| 1 | İstanbul AVM perakende hareketi | CSV | Satış / Satış | 3 sipariş, toplam 420, ortalama 140 | Geçti |
| 2 | Shopify sipariş dışa aktarımı | CSV | Satış / Satış | Toplam 1.200; kaynak kolon `Total` | Geçti |
| 3 | Pazaryeri siparişleri | JSON | Satış / Satış | 2 sipariş, toplam 425 | Geçti |
| 4 | Kesilen UBL e-Fatura | XML | Finans / Finans | Matrah 1.000, KDV 200, yön kesin | Geçti |
| 5 | Gelen UBL e-Fatura | XML | Finans / Finans | Ciro 0, maliyet 1.000, yön kesin | Geçti |
| 6 | UBL satış iadesi | XML CreditNote | Finans / Finans | Ciro -1.000, KDV -200 | Geçti |
| 7 | Eski Excel bordro | XLS (BIFF8) | İK / İK | 3 çalışan, ortalama kıdem 4 yıl | Geçti |
| 8 | Çalışan bağlılığı/ayrılma | CSV | İK / İK | 3 çalışan; maaş kaynağı `MonthlyIncome` | Geçti |
| 9 | İki sayfalı depo sayımı | XLSX | Stok / Stok | 3 SKU, 55 adet, 2 kritik | Geçti |
| 10 | Depo envanteri | JSON | Stok / Stok | 2 SKU, 42 adet, 1 kritik | Geçti |
| 11 | Makine bakım/arıza | CSV | Operasyon / Operasyon | 4 kayıt, 2 arıza, %50, 22,5 dk | Geçti |
| 12 | Kargo teslimat performansı | TSV | Operasyon / Operasyon | 3 kayıt; `delay` ölçüm kaynağı | Geçti |
| 13 | IoT üretim sensörleri | `;` TXT | Operasyon / Operasyon | 3 kayıt, 1 gerçek arıza | Geçti |
| 14 | Türkçe ürün yorumları | CSV | Geri bildirim / Geri bildirim | Ortalama 3/5; 1 olumlu, 1 nötr, 1 olumsuz | Geçti |
| 15 | İngilizce destek geri bildirimi | JSON | Geri bildirim / Geri bildirim | Ortalama 3/5 | Geçti |
| 16 | NPS anketi | TSV | Geri bildirim / Geri bildirim | Ortalama 6,3/10 | Geçti |
| 17 | Banka hesap hareketleri | CSV | Finans / Finans | 3 hareket, işlenen 1.350; tutar ciro sayılmadı | Geçti |
| 18 | Muhasebe defteri | XLSX | Finans / Finans | Ciro 1.000, maliyet 400, brüt kâr 600 | Geçti |
| 19 | Müşteri açık alacakları | CSV | Finans / Finans | Açık 1.600; gecikmiş 1.100; kesim ve cari yönü doğru | Geçti |
| 20 | Pazaryeri hakedişi | CSV | Satış / Satış | Kesinti 28; beklenen/gerçek hakediş 247; katkı kârı 52; ödeme mutabık | Geçti |
| 21 | Belediye tesis konumları | CSV | Genel / Genel | Yorum yok; müşteri yorumu uydurulmadı | Geçti |
| 22 | Elektrik sayaç zaman serisi | `|` TXT | Genel / Genel | Yorum yok; yanlış alan motoru açılmadı | Geçti |

## Gerçek açık veriyle hacim kontrolü

Temsilî kabul matrisine ek olarak çalışma alanındaki gerçek, halka açık veri
dosyaları da yeniden ölçüldü:

| Veri | Satır | Bulunan tür | Ölçülen ana sonuç |
|---|---:|---|---|
| Türk market satış örneği | 50.000 | Satış | `TOTALPRICE` toplamı 12.664.199,12; `AMOUNT` adet olarak ayrıldı |
| AI4I kestirimci bakım | 10.000 | Operasyon | 339 arıza, %3,4; beş arıza modu |
| IBM çalışan kaybı | 1.470 | İK | 3 departman; ortalama kıdem 7 yıl |
| Grocery Inventory | 990 | Stok | 55.053 adet; 465 kritik SKU |
| İBB lokasyonları | 907 | Genel | İş alanı uydurulmadı |
| Finansal hareketler | 78.600 | Finans | 39.502.387,35 işlenen tutar; yön kapsamı %63,6; ciro 0 |

## Test sırasında bulunan ve düzeltilen kusurlar

1. `invoice_no` ve `total_amount` taşıyan perakende hareketi muhasebe sanılıyordu.
   Ürün/kategori + adet/fiyat bağlamı satış lehine; KDV/matrah/cari kanıtı finans
   lehine olacak şekilde ayrım eklendi.
2. Lojistik dosyasındaki `delay/gecikme` operasyon ölçümüne bağlanmıyordu.
3. IoT dosyasındaki yalın `failure` bayrağı arıza sayımına girmiyordu.
4. Gerçek Türk market dosyasında `AMOUNT` ciro, `ITEMID` ürün adı sanılıyordu.
   Ciro `TOTALPRICE`, adet `AMOUNT`, ürün `ITEMNAME` olarak düzeltildi. Gerçek
   toplam Python `csv` ile bağımsız hesaplanıp 12.664.199,12 olarak doğrulandı.
5. Pazaryeri kabul dosyasında `Settlement Amount`, gerçek `Net Item Sales`
   alanını ciro seçiminde geçebiliyordu. Ödeme/hakediş/refund/kesinti alanları
   ciro adayından çıkarıldı; net ve brüt satış alanları açık aday yapıldı.

## Güvenlik/ret kontrolleri

- Yön seçilmemiş UBL faturası kaydedilmez.
- `DOCTYPE` veya `ENTITY` içeren XML kaydedilmez.
- Yalnızca uzantısı `.xls` olan sahte metin dosyası kaydedilmez.
- Formül benzeri metin CSV çıktısında etkisizleştirilir.
- Birbiriyle uyumsuz Excel sayfaları sessizce atılmaz veya birleştirilmez.
- Hiçbir testte yinelenen satırlar otomatik silinmemiştir.

Otomatik ve tekrar çalıştırılabilir kabul paketi:
`src/server/acceptance/real-world-upload.test.ts`.
