/**
 * SIGORTA KANONIK FIZIKSEL SEMASI (YAPILACAK P4).
 *
 * ── NEDEN GERCEK SEMA BEKLENMEDI ────────────────────────────────────────────
 *
 * Bu model belirli bir sirketin tablolarindan turetilmedi; TURKIYE SIGORTA
 * SEKTORUNUN ortak gerceklerinden turetildi. Bunlar tercih degil, mevzuat ve
 * is akisi zorunlulugudur; hangi sirkete bakarsaniz bakin ayni durur:
 *
 *   - Police bir SATIR degil, bir ZAMAN CIZGISIDIR. Her degisiklik (adres,
 *     arac, teminat, sigortali) bir ZEYIL olarak gelir ve prim gun esasli
 *     yeniden hesaplanir. Bu yuzden kimlik (`policy`) ile surum
 *     (`policy_version`) AYRI tablolardir.
 *   - Muallak bir KOLON degil, bir ZAMAN SERISIDIR. Dosya acilir, karsilik
 *     artar/azalir, odeme yapilir, kapanir, bazen YENIDEN ACILIR.
 *   - Brut ile net arasindaki fark reasurans devridir (konservasyon). Net
 *     hasar/prim orani devir bilinmeden HESAPLANAMAZ.
 *   - TCKN/VKN acik metin tutulamaz (KVKK).
 *
 * Bu yuzden model KAYNAKTAN BAGIMSIZ tasarlandi: her tablo `source_system` ve
 * `source_ref` tasir. Hangi sirketin hangi tablosundan geldigi VERIDIR, semaya
 * gomulmez. Gercek semalar geldiginde degisecek olan ESLEME katmanidir, bu
 * model degil.
 *
 * ── PARA NEDEN TAMSAYI ──────────────────────────────────────────────────────
 *
 * Prim × komisyon orani × reasurans payi kayan noktada kurus kaymasi uretir ve
 * muhasebeyle MUTABAKAT TUTMAZ. Tum tutarlar `*_minor BIGINT` (kurus) olarak,
 * para birimiyle birlikte tutulur. Doviz police (nakliyat, tekne) TRY'ye
 * cevrilerek saklanmaz; cevrim raporlama aninda, o gunun kuruyla yapilir.
 *
 * ── IKI ZAMAN EKSENI NEDEN ZORUNLU ──────────────────────────────────────────
 *
 * `valid_from`/`valid_to`        : teminatin NE ZAMAN yururlukte oldugu.
 * `recorded_at`/`superseded_at`  : bunu NE ZAMAN ogrendigimiz.
 *
 * Somut gerekce: aktuer 2025 hasar/prim oranini Ocak 2026'da raporlar. Mart
 * 2026'da gec ihbarlar gelir ve ayni sorgu farkli sonuc verir. Ikinci eksen
 * olmadan Ocak'ta raporlanan sayi GERI GETIRILEMEZ — gecmis sessizce degismis
 * olur. Denetim ve TFRS-17 bunu kabul etmez.
 *
 * Bu yuzden guncel kayit `superseded_at IS NULL` ile isaretlenir; duzeltme
 * satiri SILMEZ, eskisini kapatip yenisini yazar.
 */

import { QueryExecutor, indeksOlustur } from './database';

/**
 * Kiracıya ait sigorta tablolari. RLS bu listeden uygulanir; yeni tablo
 * eklenip buraya YAZILMAZSA `insuranceSchema.test.ts` kirmizi olur.
 */
export const INSURANCE_TENANT_TABLES = [
  'insurance_party',
  'insurance_distribution_party',
  'insurance_policy',
  'insurance_policy_version',
  'insurance_coverage',
  'insurance_risk_object',
  'insurance_claim',
  'insurance_claim_reserve',
  'insurance_claim_payment',
  'insurance_premium_transaction',
  'insurance_reinsurance_cession'
] as const;

export type InsuranceTenantTable = (typeof INSURANCE_TENANT_TABLES)[number];

/** Kanonik fiziksel sema surumu. Tablo yapisi degisirse ARTAR. */
export const INSURANCE_PHYSICAL_SCHEMA_VERSION = 1;

function zamanDamgasi(executor: QueryExecutor): string {
  return executor.dialect === 'postgres' ? 'TIMESTAMPTZ' : 'DATETIME';
}

/**
 * Tablolari kurar. `IF NOT EXISTS` ile idempotenttir; goc bir kez calissa da
 * yeniden calistirilmasi guvenlidir.
 */
export async function createInsuranceTables(executor: QueryExecutor): Promise<void> {
  const ts = zamanDamgasi(executor);

  /**
   * TARAF — sigortali, sigorta ettiren, hak sahibi, hasar muhatabi.
   *
   * KIMLIK ACIK METIN TUTULMAZ. `identity_token` TCKN/VKN'nin kiracıya ozel
   * tuzla hash'idir: ayni kisiyi police ve hasar arasinda ESLESTIRMEYE yeter,
   * kisiyi GERI URETMEYE yetmez. Dogum tarihi degil `birth_year` tutulur —
   * yas segmentasyonu icin yeterli, kimlik icin yetersiz (veri minimizasyonu).
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_party (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      party_type TEXT NOT NULL,
      identity_kind TEXT,
      identity_token TEXT,
      birth_year INTEGER,
      gender TEXT,
      city TEXT,
      region TEXT,
      country TEXT DEFAULT 'TR',
      source_system TEXT,
      source_ref TEXT,
      ingested_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  /**
   * DAGITIM TARAFI — acente, broker, banka, direkt, dijital.
   *
   * Kanal kirilimi satis performansinin, acente kirilimi ise hasar/prim
   * bozulmasinin ilk bakilan yeridir: kotu bir acente portfoyu tek basina
   * bransin oranini bozar.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_distribution_party (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT,
      channel TEXT NOT NULL,
      city TEXT,
      region TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      source_system TEXT,
      source_ref TEXT,
      created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  /**
   * POLICE KIMLIGI — degismeyen kisim.
   *
   * Police numarasi kiracı icinde benzersizdir. Prim, teminat, sigortali gibi
   * DEGISEN her sey `insurance_policy_version` icindedir; burada yalnizca
   * omur boyu sabit kalan alanlar durur.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_policy (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      policy_number TEXT NOT NULL,
      branch_code TEXT,
      product_code TEXT,
      currency TEXT NOT NULL DEFAULT 'TRY',
      policyholder_party_id TEXT REFERENCES insurance_party(id),
      insured_party_id TEXT REFERENCES insurance_party(id),
      first_issue_date TEXT,
      source_system TEXT,
      source_ref TEXT,
      ingested_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(executor, `CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_policy_number
     ON insurance_policy(organization_id, policy_number)`);

  /**
   * POLICE SURUMU — ZEYIL ZAMAN CIZGISI (cift zamanli).
   *
   * Her zeyil yeni bir satirdir; onceki satir SILINMEZ, `superseded_at` ile
   * kapatilir. "1 Mart'ta yururlukte olan teminat neydi?" ile "1 Mart'i 15
   * Ocak'ta nasil biliyorduk?" AYRI sorulardir ve ikisi de cevaplanabilir.
   *
   * `endorsement_type` iptal/ristorno ayrimini tasir: iptal edilen police
   * primi portfoyden DUSULMELIDIR, aksi halde yazilan prim sisirilir.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_policy_version (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      policy_id TEXT NOT NULL REFERENCES insurance_policy(id),
      endorsement_no TEXT,
      endorsement_type TEXT NOT NULL DEFAULT 'new',
      status TEXT,
      channel TEXT,
      distribution_party_id TEXT REFERENCES insurance_distribution_party(id),
      currency TEXT NOT NULL DEFAULT 'TRY',
      gross_premium_minor BIGINT NOT NULL DEFAULT 0,
      net_premium_minor BIGINT,
      commission_minor BIGINT,
      tax_minor BIGINT,
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      recorded_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      superseded_at ${ts},
      source_system TEXT,
      source_ref TEXT
    )
  `);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_policy_version_asof
     ON insurance_policy_version(organization_id, policy_id, recorded_at, superseded_at)`);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_policy_version_valid
     ON insurance_policy_version(organization_id, valid_from, valid_to)`);

  /**
   * TEMINAT — police surumune bagli (cift zamanli).
   *
   * Muafiyet (`deductible_minor`) ayri tutulur: hasar tutari muafiyetin
   * altindaysa odeme cikmaz ama DOSYA ACILIR. Frekans hesabinda bu dosyalar
   * sayilir, tutar hesabinda sayilmaz.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_coverage (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      policy_version_id TEXT NOT NULL REFERENCES insurance_policy_version(id),
      coverage_code TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'TRY',
      sum_insured_minor BIGINT,
      deductible_minor BIGINT,
      premium_minor BIGINT,
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      recorded_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      superseded_at ${ts},
      source_system TEXT,
      source_ref TEXT
    )
  `);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_coverage_version
     ON insurance_coverage(organization_id, policy_version_id, superseded_at)`);

  /**
   * RIZIKO — sigortalanan sey (arac, bina, yuk, kisi).
   *
   * Plaka ve adres KIMLIK BILGISIDIR; `identifier_token` ile tokenlestirilir.
   * Segmentasyon icin gereken nitelikler (model yili, kullanim tarzi, yapi
   * tarzi, kat) `attributes_json` icinde tutulur — brans basina degisen bu
   * alanlar icin ayri kolon acmak semayi her yeni bransta degistirmek olurdu.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_risk_object (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      policy_id TEXT REFERENCES insurance_policy(id),
      object_type TEXT NOT NULL,
      identifier_token TEXT,
      city TEXT,
      region TEXT,
      attributes_json TEXT,
      source_system TEXT,
      source_ref TEXT,
      created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  /**
   * HASAR KIMLIGI.
   *
   * `event_date` (riziko tarihi) ile `notification_date` (ihbar) AYRIDIR:
   * arasindaki gecikme IBNR'in ta kendisidir. Kapanis tarihi doldugu halde
   * durum "yeniden acildi" olabilir; bu yuzden durum ayri tutulur ve kapanis
   * yalnizca tarihe bakilarak varsayilmaz.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_claim (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      claim_number TEXT NOT NULL,
      policy_id TEXT REFERENCES insurance_policy(id),
      risk_object_id TEXT REFERENCES insurance_risk_object(id),
      branch_code TEXT,
      currency TEXT NOT NULL DEFAULT 'TRY',
      event_date TEXT,
      notification_date TEXT,
      close_date TEXT,
      status TEXT,
      cause_code TEXT,
      source_system TEXT,
      source_ref TEXT,
      ingested_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(executor, `CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_claim_number
     ON insurance_claim(organization_id, claim_number)`);

  /**
   * MUALLAK KARSILIGI — zaman serisi (cift zamanli).
   *
   * Karsilik SILINEREK guncellenmez; yeni satir yazilir, eskisi kapatilir.
   * "31 Aralik itibariyle muallagimiz neydi?" sorusunun cevabi ancak boyle
   * geri getirilebilir — ve bu soru yil sonu kapanisinin merkezidir.
   *
   * `reserve_type` ayrimi onemlidir: dosya bazli karsilik (`case`) ile IBNR
   * ayni sey degildir; IBNR portfoy seviyesinde aktueryal olarak hesaplanir
   * ve dosyaya yazilamaz.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_claim_reserve (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      claim_id TEXT NOT NULL REFERENCES insurance_claim(id),
      reserve_type TEXT NOT NULL DEFAULT 'case',
      currency TEXT NOT NULL DEFAULT 'TRY',
      reserve_minor BIGINT NOT NULL DEFAULT 0,
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      recorded_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      superseded_at ${ts},
      source_system TEXT,
      source_ref TEXT
    )
  `);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_claim_reserve_asof
     ON insurance_claim_reserve(organization_id, claim_id, recorded_at, superseded_at)`);

  /**
   * HASAR ODEMESI — defter kaydi (duzeltilmez, ters kayit atilir).
   *
   * `payment_type` sovtaj (`salvage`) ve rucu (`subrogation`) icerir; bunlar
   * GIREN paradir ve tutarlari NEGATIF yazilir. Gerceklesmis hasari bunlari
   * dusmeden hesaplamak hasari oldugundan buyuk gosterir.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_claim_payment (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      claim_id TEXT NOT NULL REFERENCES insurance_claim(id),
      payment_type TEXT NOT NULL DEFAULT 'indemnity',
      currency TEXT NOT NULL DEFAULT 'TRY',
      amount_minor BIGINT NOT NULL DEFAULT 0,
      payment_date TEXT NOT NULL,
      recorded_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      source_system TEXT,
      source_ref TEXT
    )
  `);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_claim_payment_claim
     ON insurance_claim_payment(organization_id, claim_id, payment_date)`);

  /**
   * PRIM HAREKETI — defter kaydi.
   *
   * Yazilan (`written`), kazanilmis (`earned`), iptal (`cancelled`), iade
   * (`refund`), tahsilat (`collection`) AYRI hareketlerdir. Hasar/prim
   * oraninin paydasi hangisi oldugu KARARDIR, varsayim degil: kazanilmis prim
   * varsa o kullanilir, yoksa yazilan prim kullanilir ve bu raporlanir.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_premium_transaction (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      policy_version_id TEXT NOT NULL REFERENCES insurance_policy_version(id),
      transaction_type TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'TRY',
      amount_minor BIGINT NOT NULL DEFAULT 0,
      transaction_date TEXT NOT NULL,
      recorded_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      source_system TEXT,
      source_ref TEXT
    )
  `);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_premium_transaction_version
     ON insurance_premium_transaction(organization_id, policy_version_id, transaction_date)`);

  /**
   * REASURANS DEVRI — konservasyon (cift zamanli).
   *
   * Net hasar/prim orani bu tablo olmadan HESAPLANAMAZ. Bir deprem hasari
   * brutte sirketi batirir gorunurken nette tretede kalabilir; ikisini ayirt
   * edemeyen bir rapor yanlis alarm uretir.
   */
  await executor.run(`
    CREATE TABLE IF NOT EXISTS insurance_reinsurance_cession (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      policy_version_id TEXT REFERENCES insurance_policy_version(id),
      claim_id TEXT REFERENCES insurance_claim(id),
      treaty_code TEXT,
      cession_type TEXT NOT NULL DEFAULT 'quota_share',
      currency TEXT NOT NULL DEFAULT 'TRY',
      ceded_premium_minor BIGINT NOT NULL DEFAULT 0,
      ceded_claim_minor BIGINT NOT NULL DEFAULT 0,
      retention_ratio REAL,
      valid_from TEXT NOT NULL,
      valid_to TEXT,
      recorded_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      superseded_at ${ts},
      source_system TEXT,
      source_ref TEXT
    )
  `);
  await indeksOlustur(executor, `CREATE INDEX IF NOT EXISTS idx_insurance_cession_version
     ON insurance_reinsurance_cession(organization_id, policy_version_id, superseded_at)`);
}

/**
 * Kiracı izolasyonunu ZORLAR.
 *
 * `initializeSchema()` icindeki `configurePostgresRls` yalnizca kendi statik
 * listesini bilir ve gocler ondan SONRA calisir; bu yuzden RLS'i burada
 * kurmak zorunludur. Kurulmazsa tablolar sessizce KORUMASIZ kalir — testte
 * degil, uretimde fark edilirdi.
 *
 * `FORCE` sart: onsuz tablo sahibi politikayi atlar ve uygulama rolu sahiple
 * ayni ise izolasyon hic calismaz.
 */
export async function configureInsuranceRls(executor: QueryExecutor): Promise<void> {
  if (executor.dialect !== 'postgres') return;
  for (const table of INSURANCE_TENANT_TABLES) {
    await executor.run(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    await executor.run(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    await executor.run(`DROP POLICY IF EXISTS ${table}_tenant_isolation ON ${table}`);
    await executor.run(`
      CREATE POLICY ${table}_tenant_isolation ON ${table}
      USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), ''))
      WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), ''))
    `);
  }
}

/** Geri alma: bagimlilik sirasinin TERSINDEN dusurulur. */
export async function dropInsuranceTables(executor: QueryExecutor): Promise<void> {
  for (const table of [...INSURANCE_TENANT_TABLES].reverse()) {
    await executor.run(`DROP TABLE IF EXISTS ${table}`);
  }
}
