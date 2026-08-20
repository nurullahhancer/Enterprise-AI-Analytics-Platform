# 12 - Muhasebe Analitiği (Accounting Analytics)

## 💰 Finansal Analitik

Muhasebe/finans veri setleri `src/server/intelligence/engines/financial.ts` içinde deterministik olarak hesaplanır. Sonuç doğrudan LLM'e "sunucuda hesaplanmış kanıt" olarak verildiği için motorun tek kuralı şudur: **veri yoksa metrik de yoktur.** Hesaplanamayan her alan `null` döner ve nedeni `warnings` dizisine yazılır; model de eksik metriği uydurmamakla yükümlüdür (bkz. sistem istemi madde 8).

---

## 🔎 Kolon Eşleştirme

Kolonlar başlık adına göre, en spesifik kalıptan en genele doğru eşleştirilir. Kritik ayrımlar:

| Rol | Örnek başlıklar | Not |
|---|---|---|
| Ciro (KDV hariç) | `matrah`, `kdv_haric_tutar` | Varsa tercih edilir |
| Ciro (KDV dahil) | `ciro`, `net_tutar`, `toplam_tutar` | Matrah yoksa kullanılır, uyarı üretilir |
| Maliyet | `maliyet`, `gider`, `alis_fiyati`, `cogs` | Yoksa kâr/marj hesaplanmaz |
| Gider türü | `gider_turu` (`sabit` / `değişken`) | Başabaş noktasının ön koşulu |
| KDV oranı | `kdv_orani` | Yüzde olarak uygulanır |
| KDV tutarı | `kdv_tutari` | Doğrudan tutar kabul edilir |
| Belge tarihi | `tarih`, `fatura_tarihi` | Tahakkuk bazı |
| Tahsilat tarihi | `tahsilat_tarihi`, `odeme_tarihi` | Varsa nakit bazına geçilir |

KDV oranı ile tutarı **büyüklüğe bakarak değil kolon adıyla** ayrılır: 90 TL matrah üzerindeki 18 TL'lik KDV tutarı, büyüklük olarak bir orandan ayırt edilemez. `matrah + KDV = net tutar` eşitliği sağlanmıyorsa `KDV_TUTARSIZ` uyarısı üretilir.

Sayı ve tarih ayrıştırması `ml/parser`'ın test edilmiş `toNumber` ve `parseFlexibleDate` yardımcılarına devredilmiştir; motor kendi ayrıştırıcısını yazmaz. Böylece `"10.000,00"` binlik ayraçlı tutar ile `10.5` ondalık değeri karışmaz, `05.01.2026` gibi gün.ay.yıl tarihleri doğru aya düşer.

---

## 📈 Hesaplanan Metrikler ve Ön Koşulları

| Metrik | Ön koşul | Yoksa |
|---|---|---|
| Toplam ciro | Ciro/matrah kolonu | Boş sonuç + `CIRO_KOLONU_YOK` |
| Toplam maliyet, brüt kâr, brüt marj | Maliyet kolonu | `null` + `MALIYET_VERISI_YOK` |
| Toplam KDV | KDV oranı veya tutarı kolonu | `null` |
| Aylık akış | Tarih kolonu | Boş dizi + `TARIH_KOLONU_YOK` |
| Başabaş noktası | Sabit/değişken gider ayrımı | `null` + `BASABAS_HESAPLANAMADI` |
| Nakit tükenme süresi (runway) | Kasa/banka bakiyesi | `null` + `RUNWAY_HESAPLANAMADI` |

Başabaş noktası = **sabit maliyet / katkı payı oranı**. Toplam maliyeti sabit maliyet sayan hesap finansal olarak anlamsızdır ve kullanılmaz.

---

## 🗓️ Tahakkuk ve Nakit Ayrımı

`monthlyCashFlow` alanının bazı `flowBasis` ile bildirilir:

- **`accrual` (tahakkuk)**: Tutarlar fatura/belge tarihine yazılır. Vadeli satışta bu, paranın kasaya girdiği ay değildir — bu yüzden ayrıca `TAHAKKUK_BAZI` uyarısı üretilir.
- **`cash` (nakit)**: Veri setinde tahsilat/ödeme tarihi bulunduğunda tutarlar tahsil edildikleri aya yazılır.

KDV, aylık akışta ayrı bir kalemdir (`tax`) ve maliyetle toplanmaz: tahsil edilip devlete aktarılan bir yükümlülüktür, işletmenin gideri değildir. Aylık net = `inflow - outflow - tax`.

---

## 🚧 Kapsam Dışı (Henüz)

Tekdüzen hesap planı eşlemesi, mizan/bilanço/gelir tablosu üretimi, cari hesap yaşlandırma, e-Fatura (UBL-TR) alımı ve bulut muhasebe (Paraşüt/Logo) konnektörleri henüz yoktur. `src/server/connectors/ecom_connectors.ts` içindeki `LOGO`/`PARASUT` platform adları yalnızca normalize edici bir taslaktır ve hiçbir akışa bağlı değildir.
