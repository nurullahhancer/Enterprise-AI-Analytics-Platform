# 🚀 Enterprise AI Analytics Platform

[![Node.js](https://img.shields.io/badge/Node.js-v22.x-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![React](https://img.shields.io/badge/React-v19.x-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-v5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-v0.110+-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-v17-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Docker](https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white)](https://www.docker.com/)
[![License](https://img.shields.io/badge/License-Proprietary-red.svg)](#)

> **Enterprise AI Analytics Platform**, kurumların karmaşık veri kaynaklarını (CSV, JSON, REST API) güvenli biçimde tek analiz kapsamında topladığı; otomatik ETL, gerçek Makine Öğrenimi (ML) tahminlemesi, anomali tespiti ve üretken yapay zekâ (LLM) yorumlaması sunduğu **çok kiracılı (Multi-Tenant) B2B SaaS** platformudur.

---

## 📌 İçindekiler
- [Genel Mimari](#-genel-mimari)
- [Öne Çıkan Özellikler](#-öne-çıkan-özellikler)
- [Teknoloji Yığını](#-teknoloji-yığını)
- [Kurulum & Hızlı Başlangıç](#-kurulum--hızlı-başlangıç)
- [Yetkilendirme ve Rol Yönetimi (RBAC)](#-yetkilendirme-ve-rol-yönetimi-rbac)
- [Ortam Değişkenleri (.env)](#-ortam-değişkenleri-env)
- [Test ve Doğrulama](#-test-ve-doğrulama)
- [Güvenlik ve Mimari İlkeleri](#-güvenlik-ve-mimari-ilkeleri)

---

## 🏗️ Genel Mimari

Uygulama, yüksek güvenlik standartlarına uygun olarak mikroservis benzeri bir konteyner mimarisi ile çalışır. Dış dünya yalnızca Nginx SSL/TLS ters proxy üzerinden iletişim kurar; ML servisi dış ağa kapalıdır.

```text
  [ Tarayıcı / Mobil ]
           │ (HTTPS / SSL - Port 443)
           ▼
     ┌──────────┐
     │  Nginx   │  (SSL Termination & Reverse Proxy)
     └────┬─────┘
          │ (Internal loopback: 127.0.0.1:3000)
          ▼
  ┌───────────────────────────────────────────────────────────┐
  │  Node.js (Express API) + React SPA (Vite)                │
  │  - Scrypt Password Hashing & Rotating JWT Sessions       │
  │  - Row Level Security (RLS) & Multi-Tenant Routing       │
  └───────────────┬───────────────────────────┬───────────────┘
                  │                           │
  (Internal Docker Net)                       │ (DB Connection)
                  ▼                           ▼
       ┌──────────────────┐        ┌──────────────────┐
       │ FastAPI Service  │        │  PostgreSQL 17   │
       │ (Scikit-learn/   │        │  (Forced RLS     │
       │  Pandas ML)      │        │   Isolation)     │
       └──────────────────┘        └──────────────────┘
```

---

## 🌟 Öne Çıkan Özellikler

### 📊 1. Gelişmiş ML Analitik & Tahmin Motoru
* **Zaman Serisi Tahminleme (Forecasting)**: Chronological holdout ile `MAE`, `RMSE`, `R²` ve `SMAPE` metriklerini hesaplayan doğrulanabilir `LinearRegression` tahmin modelleri.
* **Anomali Tespiti**: `IsolationForest` algoritması ile şüpheli veya aykırı veri satırlarının otomatik tespiti.
* **Müşteri & Veri Segmentasyonu**: `K-Means Clustering` ile veri noktalarının otomatik gruplanması.
* **Otomatik Sınıflandırma**: `Logistic Regression` ile ikili sınıflandırma (F1-score, Precision, Recall, ROC-AUC).

### 🛡️ 2. Kurumsal Güvenlik & Çoklu Kiracılık (Multi-Tenancy)
* **PostgreSQL Forced RLS**: 24 tenant veri tablosunda `ENABLE` + `FORCE ROW LEVEL SECURITY`; tenant context transaction-local olarak taşınır ve pool reuse testleriyle doğrulanır.
* **Granüler Yetkilendirme (RBAC)**: `Admin`, `Analyst` ve `Viewer` rolleri ile dinamik arayüz ve API erişim kısıtlaması.
* **Kısa Ömürlü Oturumlar**: 30 dakikalık access token, hashlenmiş refresh token rotation, reuse tespiti ve token ailesi iptali.
* **Audit & Denetim Günlüğü**: Kullanıcıların tüm kritik işlemleri (giriş, veri yükleme, analiz, rol değişimi) değiştirilemez log kayıtları olarak saklanır.

### 💳 3. B2B SaaS ve Faturalandırma Altyapısı
* **iyzico Abonelik Entegrasyonu**: Başlangıç, Profesyonel ve Kurumsal paketler için iyzico hosted checkout altyapısı.
* **Kota ve Limit Yönetimi**: Aylık AI/ML kullanım sayaçları, veri boyutu ve üye kısıtlamaları.

### 🔄 4. Veri İşleme (ETL) ve Konnektörler
* **CSV / TSV / TXT / JSON / XLS / XLSX İçe Aktarım**: 25 MiB/250.000 satır/500 kolon sınırı; uyumlu Excel sayfalarını veri kaybetmeden birleştirme, gerçek dosya imzası, zip-bomb, makro, path traversal ve formül enjeksiyonu kontrolleri.
* **UBL-TR e-Fatura XML**: `Invoice` ve `CreditNote` belgelerini doğrudan kanonik muhasebe verisine çevirir. Gelir/gideri ters çevirmemek için kullanıcı “kestiğim satış” veya “gelen alış” yönünü açıkça seçer; sistem yön tahmin etmez. `DOCTYPE`/`ENTITY`, aşırı etiket ve derin XML yapıları reddedilir.
* **REST API Konnektörü**: Şifrelenmiş (AES-256-GCM) ve SSRF korumalı dış REST kaynaklarından anlık görüntü senkronizasyonu.
* **ETL Pipeline**: Medyan doldurma, IQR aykırı değer temizleme, otomatik şema eşleştirme ve `kaynak_dosya` izleme (lineage).

### 🤖 5. Üretken Yapay Zeka (LLM) & RAG Doküman Havuzu
* **AI İş Yorumları**: Gerçekleştirilen ML analiz çıktılarının NVIDIA / Gemini modelleri ile doğal dile dönüştürülmesi.
* **PDF & TXT Doküman RAG Havuzu**: PDF ve TXT belgelerinden metin çıkarımı; parçalar kalıcı olarak indekslenir (`document_chunks`, forced RLS altında), gömme vektörleri ile anlamsal arama ve IDF ağırlıklı kelime araması Reciprocal Rank Fusion ile birleştirilir. Yanıtlar `[K1]` biçiminde tıklanabilir kaynak alıntıları taşır; eşik altında kaynak bulunamazsa asistan tahmin yürütmez. Gömme anahtarı yoksa sistem kelime aramasıyla çalışmaya devam eder.
* **Kimlik Doğrulamalı REST Konnektörü**: Bearer token, özel API anahtarı başlığı, kullanıcı adı/parola veya OAuth2 client-credentials ile korunan uçlardan veri çeker; sayfa/offset/imleç sayfalaması ve kayıt listesi yolu ayarlanabilir. Kimlik bilgileri şifreli saklanır, yanıtlarda dönmez; host izin listesi ve özel ağ reddi aynen geçerlidir.
* **Geniş İki Dilli Muhasebe İçe Aktarma**: Paraşüt, Logo, Mikro, Netsis, Luca, Bizim Hesap ve e-Fatura özetlerinin yanında QuickBooks, Xero, SAP, Dynamics/Business Central ve Oracle tarzı ERP dışa aktarımlarını da tanır. Türkçe/İngilizce fatura, cari hesap, yevmiye, mizan, banka, KDV/stopaj, bilanço, gelir tablosu, masraf merkezi ve sabit kıymet alanları; `accounts payable/receivable`, `general ledger`, `journal entry`, `trial balance`, `posting date`, `VAT/GST`, `net sales`, `COGS`, `cost center` ve CamelCase teknik başlıklarla birlikte sınıflandırma, metrik ve otomatik eşleme katmanlarında desteklenir. Aktarmadan önce önizleme ve doğrulama raporu (eşleşmeyen kolon, reddedilen satır, mükerrer belge no, tutar tutarsızlığı), ardından kanonik veri seti üretimi yapılır (ADR-014).
* **Veriye Sor (Doğal Dil Sorgu)**: Türkçe soru, LLM tarafından SQL'e değil kapalı şemalı bir JSON sorgu planına çevrilir; plan kiracının kendi veri setinden türetilen kolon kataloğuna karşı doğrulanır ve deterministik bir motorla çalıştırılır (ADR-013). Sonuç tablosunun üstünde planın Türkçe açıklaması gösterilir, tablo CSV olarak indirilebilir. Geçersiz plana tek düzeltme hakkı verilir; her sorgu üretilen planıyla birlikte denetim kaydına yazılır.

---

## 🛠️ Teknoloji Yığını

| Katman | Teknolojiler |
|---|---|
| **Frontend** | React 19, Vite, TypeScript, TailwindCSS, Lucide Icons |
| **Backend API** | Node.js 22, Express.js, TypeScript, Scrypt, JWT |
| **Veritabanı** | PostgreSQL 17 + pgvector (Forced RLS), SQLite (Dev/Migration) |
| **ML Engine** | Python 3.11+, FastAPI, Scikit-learn, Pandas, NumPy |
| **Ters Proxy & Sunucu** | Nginx, Docker Engine, Docker Compose v2 |
| **Mobil Kabuk** | Capacitor (Android) |

---

## 📁 Depo Yapısı

| Yol | İçerik |
|---|---|
| `src/` | **Çalışan ürün.** React arayüzü (`src/views`, `src/components`) ve Express sunucusu (`src/server`, `src/lib`). |
| `server.ts` | Uygulama giriş noktası; rotaları ve güvenlik katmanlarını bağlar. |
| `ml-service/` | Tahmin, anomali ve segmentasyon için FastAPI servisi (Python). Dış ağa kapalıdır. |
| `docs/` | Mimari karar kayıtları (ADR) ve teknik notlar. |
| `AI-ARCHITECTURE/` | Yapay zekâ katmanının tasarım dokümanları. |
| `deploy/`, `infra/` | Nginx, Prometheus, PostgreSQL başlangıç betikleri ve yedekleme yapılandırması. |
| `android/` | Capacitor Android kabuğu. |
| `scripts/` | Bakım ve göç betikleri (SQLite→PostgreSQL, embedding backfill, mobil paketleme). |
| `backend/` | .NET 8 referans servisi. Ürünün çalışma yolunda **değildir**; CI'da ayrı bir iş olarak derlenip test edilir. |
| `frontend/`, `apps/` | Next.js ve Python referans iskeletleri. Ürün arayüzü `src/` altındadır. |

> Üretimde çalışan yol `src/` + `server.ts` + `ml-service/`'tir. `backend/`, `frontend/` ve `apps/` klasörleri referans amaçlı tutulur; bunları kaldırmak ürünü etkilemez, yalnızca CI'daki ilgili işlerin de kaldırılması gerekir.

---

## 🚀 Kurulum & Hızlı Başlangıç

### Gereksinimler
- Linux VDS / Sunucu (Ubuntu 22.04 LTS önerilir)
- Docker Engine & Docker Compose v2

### 1. Depoyu Klonlayın ve Ortam Dosyasını Hazırlayın
```bash
git clone https://github.com/nurullahhancer/Enterprise-AI-Analytics-Platform.git
cd Enterprise-AI-Analytics-Platform
cp .env.example .env
chmod 600 .env
```

### 2. .env Dosyasını Yapılandırın
`.env` içerisindeki kritik anahtarları güncelleyin:
```env
JWT_SECRET=en_az_32_karakterlik_tahmin_edilemez_gizli_anahtar
DATA_ENCRYPTION_KEY=32_baytlik_base64_veya_64_karakter_hex_aes_anahtari
POSTGRES_PASSWORD=benzersiz_32_karakterden_uzun_yonetim_parolasi
POSTGRES_APP_PASSWORD=benzersiz_32_karakterden_uzun_uygulama_parolasi
DATABASE_URL=postgresql://reai_app:URL_ENCODED_PAROLA@postgres:5432/reai
ML_INTERNAL_API_KEY=benzersiz_32_karakterden_uzun_internal_anahtar
BACKUP_AGE_RECIPIENT=age1...
BACKUP_AGE_IDENTITY_FILE=./secrets/backup-age-key.txt
BOOTSTRAP_ADMIN_EMAIL=admin@kurumunuz.com
BOOTSTRAP_ADMIN_TOKEN=en_az_32_karakterlik_bootstrap_secret
APP_URL=https://sunucu-ip-veya-domain.com
```

### 3. Konteynerleri Başlatın
```bash
docker compose up -d --build
```

### 4. İlk Yönetici Hesabını Oluşturun
```bash
read -rsp 'İlk admin parolası: ' INITIAL_ADMIN_PASSWORD
printf '\n'
printf '%s' "$INITIAL_ADMIN_PASSWORD" | docker compose exec -T app node -e '
let password = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { password += chunk; });
process.stdin.on("end", async () => {
  const response = await fetch("http://127.0.0.1:3010/api/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bootstrap-Token": process.env.BOOTSTRAP_ADMIN_TOKEN },
    body: JSON.stringify({ email: process.env.BOOTSTRAP_ADMIN_EMAIL, name: "İlk Yönetici", password })
  });
  const result = await response.json();
  console.log(response.status, result.message || result.error?.code);
  process.exit(response.ok ? 0 : 1);
});'
unset INITIAL_ADMIN_PASSWORD
```

---

## 👥 Yetkilendirme ve Rol Yönetimi (RBAC)

| İşlem / Yetki | Admin | Analyst | Viewer |
|---|:---:|:---:|:---:|
| Dashboard, Grafik ve Rapor Görüntüleme | ✅ | ✅ | ✅ |
| CSV/JSON/Excel/UBL XML ve Doküman Yükleme | ✅ | ✅ | ❌ |
| ETL İş Akışı Çalıştırma | ✅ | ✅ | ❌ |
| ML Analizi ve Tahmin Çalıştırma | ✅ | ✅ | ✅ |
| REST API Konnektörü Ekleme / Silme | ✅ | ❌ | ❌ |
| REST Konnektöründen İnceleme (Ingest) | ✅ | ✅ | ❌ |
| Kullanıcı Rolü Değiştirme & Doküman Silme | ✅ | ❌ | ❌ |

---

## ⚙️ Ortam Değişkenleri (.env)

Eksiksiz yapılandırma seçenekleri `.env.example` dosyasında yer almaktadır.

| Değişken | Açıklama |
|---|---|
| `APP_URL` | Uygulamanın dış dünyaya açık HTTPS adresi |
| `JWT_SECRET` | 32+ karakterlik JWT imzalama anahtarı |
| `DATABASE_URL` | PostgreSQL bağlantı adresi (`NOBYPASSRLS` erişim rolü ile) |
| `DATA_ENCRYPTION_KEY` | Konnektör şifrelemeleri için AES-256 key |
| `ML_SERVICE_URL` | İç Docker ağındaki FastAPI servis adresi (`http://ml-service:8000`) |
| `ML_INTERNAL_API_KEY` | Node→FastAPI model/cache çağrılarında zorunlu 32+ karakter anahtar |
| `BACKUP_AGE_RECIPIENT` | PostgreSQL dump'larını diske yazılmadan önce şifreleyen age public recipient |
| `IYZICO_*` | iyzico abonelik checkout ve V3 webhook anahtarları |
| `NVIDIA_API_KEY` / `GEMINI_API_KEY` | İsteğe bağlı LLM yapay zeka entegrasyonu anahtarı |
| `EMBEDDING_PROVIDER` / `EMBEDDING_MODEL` / `EMBEDDING_DIM` | RAG gömme sağlayıcısı, modeli ve vektör boyutu (`none` ile kapatılabilir) |
| `RAG_TOP_K` / `RAG_MIN_SIMILARITY` | Prompta girecek parça sayısı ve alaka eşiği |
| `MAX_NLQ_*` | "Veriye Sor" sorgu planı sınırları (satır, gruplama, filtre sayısı vb.) |
| `MAX_NLQ_EXECUTION_MS` | Sorgu motorunun yumuşak süre bütçesi (varsayılan 3000 ms) |

---

## 🧪 Test ve Doğrulama

Depoda **1.221 başarılı otomatik test** bulunur (1.114 Vitest senaryosu + 107 pytest; ayrıca 2 bilinçli olarak atlanan senaryo). Testlerin bir bölümü gerçek, halka
açık bir perakende veri seti üzerinde çalışır ve beklenen değerler bağımsız olarak
elle hesaplanmıştır — motorun kendi çıktısından türetilmemiştir. Sayısal doğruluğa
dair her düzeltme, önceki davranışta başarısız olan bir testle birlikte gelir.

Sayı ve tarih çözümlemesinde tekrar eden hata sınıfı bir kontrolle kapatılmıştır:
`npm run lint`, tek değer alan çözümleyicilerin analiz kodunda kullanılmasını ve
yerel kopyalarının tanımlanmasını reddeder (`scripts/check-numeric-parsing.mjs`).

```bash
# Lokal ortam doğrulaması (kural kontrolü + tip kontrolü)
npm run lint
npm test

# Docker konteyner test suitleri
docker compose --profile test build app-test ml-test
docker compose --profile test run --rm app-test
docker compose --profile test run --rm ml-test
```

---

## 🔒 Güvenlik ve Mimari İlkeleri

- **Fail-Closed Authentication**: `JWT_SECRET` eksik veya geçersiz olduğunda kimlik doğrulama servisi güvenli biçimde kapalı kalır.
- **SSRF Koruması**: REST konnektörlerinde iç ağ IP'lerine (127.0.0.1, 10.x.x.x vb.) erişim yasaktır, yalnızca allowlist adreslerine izin verilir.
- **Formül Enjeksiyon Koruması**: Dışa aktarılan CSV raporlarında `=`, `+`, `-`, `@` ile başlayan hücre değerleri otomatik olarak temizlenir.
- **Scrypt Password Hashing**: Kullanıcı parolaları yüksek maliyetli `scrypt` algoritması ile özetlenir.
- **Internal ML Authentication**: Model ve cache endpoint'leri constant-time karşılaştırılan servis anahtarı olmadan yanıt vermez.
- **Şifreli ve Restore-Testli Backup**: Günlük dump'lar age ile şifrelenir; maintenance profili checksum, decrypt ve izole restore testini gerçekleştirir.

---

## 📄 Lisans & Telif Hakkı

Bu depo **tescilli (proprietary)** yazılım içerir; açık kaynak değildir.
Kaynağı görüntülemek kullanım hakkı vermez. Ayrıntılar için [LICENSE](LICENSE).

© 2026 Nurullah Hancer. Tüm hakları saklıdır.
