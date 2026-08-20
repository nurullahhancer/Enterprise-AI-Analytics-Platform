# 09 - RAG Mimarisi (Retrieval-Augmented Generation)

## 📚 Kurumsal Doküman Vektörleştirme ve Bilgi Erişimi

Enterprise AI Analytics Platform, işletmelerin PDF, Word, Excel ve sözleşme dokümanlarını RAG mimarisi ile analiz eder (`src/views/EnterpriseSuite.tsx` & `/api/enterprise/documents`).

---

## 🔄 RAG İş Akış Adımları

```
Doküman Yükleme  --->  Metin Parçalama (Chunking)  --->  Vektör Gömmeleri (Embeddings)  --->  Vektör Veritabanı Indeksi  --->  Soru-Cevap Anlamsal Arama
```

1. **Parçalama (Chunking)**: Dokümanlar cümle sınırına duyarlı, varsayılan 800 karakterlik ve 150 karakter örtüşen parçalara bölünür (`src/server/rag/chunker.ts`). Her parça orijinal metindeki konumunu (`char_start`/`char_end`) taşır.
2. **Vektörleştirme (Embeddings)**: Parçalar `gemini-embedding-001` veya `nvidia/nv-embedqa-e5-v5` ile vektörleştirilir (`src/server/ai/embeddings.ts`). Belge ve soru için farklı `input_type` kullanılır. Vektörler birim uzunluğa normalize edilir.
3. **Saklama**: Parçalar ve vektörler `document_chunks` tablosunda, diğer kiracı tabloları ile aynı forced RLS koruması altında saklanır. PostgreSQL + pgvector varsa `vector` kolonu ve HNSW indeksi, yoksa ikili (BYTEA/BLOB) saklama kullanılır (bkz. ADR-012).
4. **Hibrit Arama**: Vektör benzerliği ile IDF ağırlıklı kelime skoru Reciprocal Rank Fusion ile birleştirilir (`src/server/rag/retriever.ts`). Böylece eş anlamlılar da, madde numarası gibi birebir terimler de yakalanır.
5. **Eşik ve Çeşitlilik**: `RAG_MIN_SIMILARITY` altındaki parçalar bağlama girmez; tek bir dokümanın bağlamı ele geçirmemesi için doküman başına parça sınırı uygulanır.
6. **Bağlam Enjeksiyonu ve Alıntı**: Seçilen parçalar `[K1]`, `[K2]` etiketleriyle prompta eklenir. Aynı etiketler API yanıtında yapılandırılmış `sources` dizisi olarak döner ve arayüzde tıklanabilir kaynak rozetlerine dönüşür.

Hiçbir parça eşiği geçemezse asistana `SORUYLA_ESLESEN_KAYNAK_YOK` bildirilir ve cevabın belgelerde bulunamadığını söylemesi istenir. Gömme servisi kapalı veya ulaşılamaz olduğunda sistem kelime aramasıyla çalışmaya devam eder.
