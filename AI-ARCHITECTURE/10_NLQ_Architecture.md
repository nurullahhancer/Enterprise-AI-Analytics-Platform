# 10 - Doğal Dil Sorgu Mimarisi (NLQ / "Veriye Sor")

## 🎯 Amaç

Kullanıcı verisine Türkçe soru sorup tablo yanıtı alabilsin — ama modele veri tabanı üzerinde hiçbir yürütme yetkisi verilmeden. Bu, ADR-007'nin "yalnızca salt-okunur SQL" kararının SQL üretmeden uygulanmış hâlidir (ADR-013).

---

## 🔄 Zincir

```
Soru --> Kolon Kataloğu --> LLM (JSON plan) --> Şema Doğrulaması --> Deterministik Yürütme --> Tablo + Türkçe Açıklama
```

1. **Kolon Kataloğu** (`src/server/nlq/catalog.ts`): İstek anında kiracının birleşik veri setinden türetilir. Kolon adı ve tipi (`numeric`, `currency`, `datetime`, `categorical`, `text`, `id`) çıkarılır; düşük kardinaliteli kategorik kolonlar için en sık değerler örnek olarak eklenir. Katalog kalıcı tutulmaz — veri seti değişince kendiliğinden değişir.

2. **Planlama** (`src/server/nlq/planner.ts`): Modele katalog, şema sözleşmesi ve soru verilir; modelden **yalnızca JSON** istenir. Model soruyu veriyle cevaplanamaz bulursa `{"error": "..."}` döndürür ve zincir orada durur.

3. **Doğrulama** (`src/server/nlq/planSchema.ts`): Tek kapı. Her kolon adı katalogda birebir bulunmalıdır; sayısal olmayan kolonda `gt`/`sum` gibi işlemler reddedilir; `having` yalnızca toplama takma adına veya gruplama kolonuna referans verebilir; tüm boyutlar `MAX_NLQ_*` sınırlarıyla kapalıdır. Geçersiz plan, hata listesiyle birlikte modele **bir kez** geri verilir; ikinci başarısızlık isteği reddeder.

4. **Yürütme** (`src/server/nlq/executor.ts`): Doğrulanmış plan, hâlihazırda birleştirilmiş CSV metni üzerinde saf JavaScript ile çalıştırılır. Veri tabanına sorgu gitmez, harici bir motor kullanılmaz. Senkron JS kesilemediği için motor sıcak döngülerde yumuşak bir süre bütçesi kontrol eder ve aşıldığında `EXECUTION_TIMEOUT` ile durur.

5. **Açıklama** (`src/server/nlq/explain.ts`): Plan, saf ve deterministik bir fonksiyonla Türkçe cümleye çevrilir ve sonucun **üstünde** gösterilir. Açıklamayı ikinci bir model çağrısı üretseydi açıklama ile yürütülen plan ayrışabilirdi.

---

## 🔐 Güvenlik Duruşu

- **Enjeksiyon yüzeyi yapısal olarak sıfırdır.** Plan şemasında tablo adı, alt sorgu, `UNION`, yorum veya fonksiyon çağrısı ifade edilebilecek bir alan yoktur. Güvenlik "tehlikeli dizeyi yakaladım mı?" sorusuna değil, o dizenin yaşayacak yeri olmamasına dayanır.
- **Kolon düzeyinde yetki** kataloğun kendisinden gelir: katalogda olmayan ad `UNKNOWN_COLUMN`'dur.
- **Kiracı izolasyonu** yürütme katmanında da korunur: motor yalnızca kendisine verilen `fileContent` üzerinde çalışır, başka hiçbir veri kaynağına erişimi yoktur.
- **Dışarı çıkan veri** soru metni ve kolon adlarıdır; satır verisi sağlayıcıya gönderilmez. Yol yine `ALLOW_EXTERNAL_AI_DATA`, AI hız sınırı ve `ai_requests` kotasına tabidir; başarısız istekte kota iade edilir.
- **Denetim**: Her sorgu, üretilen planıyla birlikte `audit_logs`'a yazılır.

---

## 📐 Sınırlar

Bilinçli olarak dışarıda bırakılanlar: JOIN, pencere fonksiyonları ve serbest ifadeler. Çok kaynaklı sorular, mevcut veri seti birleştirme adımıyla karşılanır. Bu sınır, ifade gücünü güvenlik ve açıklanabilirlik lehine kısıtlayan bilinçli bir tercihtir (ADR-013).
