/**
 * SURUMLU SEMA GOCU (YAPILACAK P2).
 *
 * ── NEDEN MEVCUT SEMA 48 MIGRATION'A BOLUNMEDI ──────────────────────────────
 *
 * `initializeSchema()` bugun 48 tabloyu `CREATE TABLE IF NOT EXISTS` ile
 * kuruyor ve bu kod URETIMDE CALISIYOR, idempotent ve testli. Onu geriye donuk
 * olarak numarali gocecere bolmek, calisan bir semayi yeniden yazmak demektir:
 * saf risk, sifir kazanc. Standart cozum "baseline"dir.
 *
 * MODEL:
 *   1. `initializeSchema()` TEMELI kurar (degismedi, idempotent).
 *   2. Ardindan numarali gocler sirayla, HER BIRI BIR KEZ uygulanir.
 *   3. Uygulananlar `schema_migrations` tablosuna yazilir.
 *
 * ── BUNDAN SONRAKI KURAL ────────────────────────────────────────────────────
 *
 * Yeni sema degisikligi `schema.ts`'e EKLENMEZ. Buraya yeni bir migration
 * eklenir. Sebep: `schema.ts` "her aciliste calis, zaten varsa dokunma"
 * mantigidir; bir kolonun ne zaman, hangi surumle geldigi kayitli degildir ve
 * geri alinamaz. Kurumsal release/geri donus denetimi bunu ister.
 *
 * ── NEDEN KONTROL TOPLAMI (checksum) YOK ────────────────────────────────────
 *
 * Uygulanmis bir migration'in govdesinin sonradan degistirilmesini yakalamak
 * icin fonksiyon kaynagini hash'lemek CAZIP ama bu depoda YANLIS calisirdi:
 * gelistirmede kod `tsx` ile TypeScript'ten, uretimde `esbuild` ciktisindan
 * okunur; iki metin ayni degildir ve her uretim acilisinda SAHTE "gocc
 * degistirildi" alarmi uretirdi.
 *
 * Bunun yerine `version` + `name` ciftinin sabitligi denetlenir: uygulanmis bir
 * surumun adi degistiyse (numara yeniden kullanildi, gocc silinip yerine baskasi
 * konuldu) uygulama BASLAMAZ. Bu, gercekte yapilan hatayi yakalar. Govde
 * duzenlemesini yakalamaz; kural bu yuzden acikca yazilmistir: **uygulanmis
 * migration duzenlenmez, yenisi eklenir.**
 */

import crypto from 'node:crypto';
import { QueryExecutor } from './database';
import { configureInsuranceRls, createInsuranceTables, dropInsuranceTables } from './insuranceSchema';
import { AUDIT_CHAIN_GENESIS, computeAuditRowHash } from './auditChain';
import logger from './logger';

export interface Migration {
  /** 1'den baslayan, benzersiz ve artan surum numarasi. */
  version: number;
  /** Insan okunur ad. Uygulandiktan SONRA degistirilemez (bkz. dosya basligi). */
  name: string;
  up(transaction: QueryExecutor): Promise<void>;
  /**
   * Acil geri donus. ZORUNLU DEGILDIR ve otomatik calistirilmaz; yalnizca
   * `rollbackLastMigration()` ile, bilerek cagrilir.
   *
   * Veri KAYBEDEN bir geri alma yazmayin: kolon dusurmek, o kolondaki veriyi
   * yok eder ve geri donus "guvenli" olmaktan cikar. Boyle durumlarda `down`
   * tanimlamayin; geri donus yedekten yapilir.
   */
  down?(transaction: QueryExecutor): Promise<void>;
}

/**
 * GOC KAYIT DEFTERI — sira burasidir.
 *
 * Yeni migration SONA eklenir; araya girilmez, numara yeniden kullanilmaz.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'platform_jobs temizlik indeksi',
    /**
     * `purgeTerminalJobs` su sorguyu calistirir:
     *   WHERE organization_id = ? AND status IN (...) AND updated_at <= ?
     *
     * Mevcut `idx_platform_jobs_org_status` indeksi
     * `(organization_id, status, created_at)` uzerindedir; `updated_at`
     * suzgeci indeksten yararlanmaz. Is tablosu buyudukce (TTL varsayilani 7
     * gun) temizlik her kiracı icin tam tarama yapar.
     *
     * Bu ayni zamanda goc mekanizmasinin ILK gercek kullanicisidir: mekanizma
     * bos bir iskelet olarak degil, ise yarar bir degisiklikle dogrulanir.
     */
    async up(transaction) {
      await transaction.run(
        `CREATE INDEX IF NOT EXISTS idx_platform_jobs_purge
         ON platform_jobs(organization_id, status, updated_at)`
      );
    },
    async down(transaction) {
      await transaction.run('DROP INDEX IF EXISTS idx_platform_jobs_purge');
    }
  },
  {
    version: 2,
    name: 'sigorta kanonik fiziksel semasi v1',
    /**
     * P4: sigorta kanonik modelinin FIZIKSEL karsiligi.
     *
     * P3'te model yalnizca TIP duzeyinde vardi; veri her analizde CSV'den
     * yeniden ayristiriliyordu. Bu, gecmisi geri getirmeyi imkansiz kilar:
     * dosya guncellenince eski rapor da sessizce degisir.
     *
     * Tablolar ve gerekceleri `insuranceSchema.ts` icinde yazili.
     *
     * RLS BURADA kurulur: `configurePostgresRls` kendi statik listesini bilir
     * ve gocler ondan SONRA calisir; kurulmazsa tablolar korumasiz kalir.
     */
    async up(transaction) {
      await createInsuranceTables(transaction);
      await configureInsuranceRls(transaction);
    },
    /**
     * Tablolar bu goc ile GELDIGI icin dusurmek veri kaybi sayilmaz: goc
     * oncesinde bu veri zaten yoktu. Yine de otomatik calismaz; yalnizca
     * `rollbackLastMigration()` ile bilerek cagrilir.
     */
    async down(transaction) {
      await dropInsuranceTables(transaction);
    }
  },
  {
    version: 3,
    name: 'sigorta kaynak satiri benzersizligi',
    /**
     * Ayni dosyanin iki kez yuklenmesi primi IKIYE KATLAMAMALIDIR.
     *
     * `ingestion.ts` her kaynak satiri icin icerik ozeti (`source_ref`) uretir
     * ve yazmadan once varligini kontrol eder. Ancak SELECT ile INSERT arasinda
     * ikinci bir yukleme baslarsa kontrol GECERSIZ kalir ve satir iki kez
     * yazilir. Asil garanti uygulama mantigi degil, veritabani kisitidir.
     *
     * `source_ref` NULL olabilir (elle yazilan kayitlar). Hem SQLite hem
     * PostgreSQL benzersiz indekste birden fazla NULL'a izin verir; bu yuzden
     * kisit yalnizca ozeti OLAN satirlari baglar.
     */
    async up(transaction) {
      for (const table of [
        'insurance_policy_version',
        'insurance_claim_reserve',
        'insurance_claim_payment'
      ]) {
        await transaction.run(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_${table}_source_ref
           ON ${table}(organization_id, source_ref)`
        );
      }
    },
    async down(transaction) {
      for (const table of [
        'insurance_policy_version',
        'insurance_claim_reserve',
        'insurance_claim_payment'
      ]) {
        await transaction.run(`DROP INDEX IF EXISTS idx_${table}_source_ref`);
      }
    }
  },
  {
    version: 4,
    name: 'veri seti gercek icerik boyutu',
    /**
     * Depolama muhasebesi bugune kadar `file_content` uzunlugunu topluyordu.
     * Icerik SIFRELENINCE bu deger ~%33 buyur (AES + base64 + IV + etiket) ve
     * kullanici sifreleme yuku icin FATURALANDIRILIR — yanlis olan budur.
     *
     * `content_bytes` gercek (cozulmus) boyutu tasir; muhasebe onu kullanir ve
     * sonuc sifreleme acik/kapali olmasindan BAGIMSIZ kalir.
     *
     * Mevcut satirlar geriye donuk doldurulur: o an icerik henuz duz metin
     * oldugu icin uzunluk dogrudan olculebilir.
     */
    async up(transaction) {
      const varMi = await transaction.get<{ n: string | number }>(
        transaction.dialect === 'postgres'
          ? `SELECT COUNT(*) AS n FROM information_schema.columns
              WHERE table_schema = current_schema() AND table_name = 'user_datasets_v2'
                AND column_name = 'content_bytes'`
          : `SELECT COUNT(*) AS n FROM pragma_table_info('user_datasets_v2') WHERE name = 'content_bytes'`
      );
      if (Number(varMi?.n ?? 0) === 0) {
        await transaction.run('ALTER TABLE user_datasets_v2 ADD COLUMN content_bytes INTEGER');
      }
      const uzunluk =
        transaction.dialect === 'postgres'
          ? 'OCTET_LENGTH(file_content)'
          : 'LENGTH(CAST(file_content AS BLOB))';
      await transaction.run(
        `UPDATE user_datasets_v2 SET content_bytes = ${uzunluk} WHERE content_bytes IS NULL`
      );
    }
    // `down` YOK: kolonu dusurmek olculen boyutlari yok eder ve geri donus
    // "guvenli" olmaktan cikar (bkz. Migration.down aciklamasi).
  },
  {
    version: 5,
    name: 'belge gercek boyut ve karakter sayisi',
    /**
     * Belge icerigi de sifrelenince iki sayi bozulur:
     *
     *   1. KOTA: `plan.limits.documentChars` denetimi `LENGTH(content)`
     *      kullaniyordu. Sifreli metin ~%33 uzun oldugu icin kullanicilar
     *      karakter limitine ERKEN carpardi.
     *   2. FATURA: depolama maliyeti `OCTET_LENGTH(content)` ile olculuyordu;
     *      kullanici sifreleme yuku icin odeme yapardi.
     *
     * Iki kolon da GERCEK (cozulmus) degeri tasir; ikisi de sifreleme
     * acik/kapali olmasindan bagimsiz kalir.
     */
    async up(transaction) {
      const kolonVar = async (ad: string): Promise<boolean> => {
        const satir = await transaction.get<{ n: string | number }>(
          transaction.dialect === 'postgres'
            ? `SELECT COUNT(*) AS n FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'user_documents'
                  AND column_name = '${ad}'`
            : `SELECT COUNT(*) AS n FROM pragma_table_info('user_documents') WHERE name = '${ad}'`
        );
        return Number(satir?.n ?? 0) > 0;
      };

      if (!(await kolonVar('content_chars'))) {
        await transaction.run('ALTER TABLE user_documents ADD COLUMN content_chars INTEGER');
      }
      if (!(await kolonVar('content_bytes'))) {
        await transaction.run('ALTER TABLE user_documents ADD COLUMN content_bytes INTEGER');
      }

      const bayt =
        transaction.dialect === 'postgres'
          ? 'OCTET_LENGTH(content)'
          : 'LENGTH(CAST(content AS BLOB))';
      // Goc anindaki icerik henuz DUZ METIN oldugu icin dogrudan olculebilir.
      await transaction.run(
        `UPDATE user_documents
            SET content_chars = COALESCE(content_chars, LENGTH(content)),
                content_bytes = COALESCE(content_bytes, ${bayt})`
      );
    }
  },
  {
    version: 6,
    name: 'denetim kaydi hash zinciri',
    /**
     * Denetim kayitlarini DEGISTIRILEBILIR olmaktan cikarmak degil,
     * degistirildigini KANITLANABILIR kilmak icin hash zinciri.
     *
     * Gerekce ve tehdit modeli `auditChain.ts` basliginda yazili. Ozetle:
     * sifreleme uygulama ele gecirilirse korumaz; saldirgan denetim kaydini
     * silip izini ortebilir. Zincir bunu yakalar.
     *
     * Mevcut satirlar `id` sirasina gore geriye donuk zincirlenir. Goc
     * anindaki icerik dogru kabul edilir — o ana kadar bir dogrulama mekanizmasi
     * ZATEN YOKTU, dolayisiyla gecmisi "dogrulanmis" saymak yanlis olurdu ama
     * zinciri buradan baslatmak mumkun olanin en iyisidir.
     */
    async up(transaction) {
      const kolonVar = async (ad: string): Promise<boolean> => {
        const satir = await transaction.get<{ n: string | number }>(
          transaction.dialect === 'postgres'
            ? `SELECT COUNT(*) AS n FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'audit_logs'
                  AND column_name = '${ad}'`
            : `SELECT COUNT(*) AS n FROM pragma_table_info('audit_logs') WHERE name = '${ad}'`
        );
        return Number(satir?.n ?? 0) > 0;
      };

      if (!(await kolonVar('seq'))) {
        await transaction.run('ALTER TABLE audit_logs ADD COLUMN seq INTEGER');
      }
      if (!(await kolonVar('prev_hash'))) {
        await transaction.run('ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT');
      }
      if (!(await kolonVar('row_hash'))) {
        await transaction.run('ALTER TABLE audit_logs ADD COLUMN row_hash TEXT');
      }

      // Geriye donuk zincirleme: her kiracı KENDI icinde `id` sirasina gore.
      const kiracilar = await transaction.all<{ organization_id: string }>(
        'SELECT DISTINCT organization_id FROM audit_logs WHERE organization_id IS NOT NULL'
      );
      for (const kiraci of kiracilar) {
        const satirlar = await transaction.all<{
          id: number;
          email: string;
          action: string;
          details: string;
          ip_address: string;
          created_at: string;
        }>(
          `SELECT id, email, action, details, ip_address, created_at
             FROM audit_logs WHERE organization_id = ? AND row_hash IS NULL
            ORDER BY id ASC`,
          [kiraci.organization_id]
        );

        let seq = 0;
        let oncekiHash = AUDIT_CHAIN_GENESIS;
        for (const satir of satirlar) {
          seq += 1;
          const hash = computeAuditRowHash({
            organizationId: kiraci.organization_id,
            seq,
            email: satir.email,
            action: satir.action,
            details: satir.details,
            ipAddress: satir.ip_address,
            createdAt: String(satir.created_at),
            prevHash: oncekiHash
          });
          await transaction.run(
            'UPDATE audit_logs SET seq = ?, prev_hash = ?, row_hash = ? WHERE id = ?',
            [seq, oncekiHash, hash, satir.id]
          );
          oncekiHash = hash;
        }
      }

      /**
       * Es zamanli iki yazmanin zinciri CATALLASTIRMASINI engelleyen son
       * savunma: kaybeden yazma sessizce catallanmak yerine HATA verir.
       */
      await transaction.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_logs_seq
         ON audit_logs(organization_id, seq)`
      );

      /**
       * PostgreSQL'de GUNCELLEME TAMAMEN ENGELLENIR.
       *
       * Denetim satiri hicbir mesru sebeple guncellenmez; yalnizca yazilir ve
       * (saklama siniri asilinca) en eskisi silinir. Tetikleyici, uygulama
       * kodundaki bir hatanin ya da SQL enjeksiyonunun satiri sessizce
       * degistirmesini onler.
       *
       * MUTLAK degildir: uygulama rolu tablonun sahibi oldugu icin
       * tetikleyiciyi dusurebilir. Ama bu artik SIRADAN bir UPDATE degil,
       * bilincli bir DDL adimidir — ve zincir yine de kaniti tasir.
       */
      if (transaction.dialect === 'postgres') {
        await transaction.run(`
          CREATE OR REPLACE FUNCTION audit_logs_no_update() RETURNS TRIGGER AS $$
          BEGIN
            RAISE EXCEPTION 'audit_logs satirlari guncellenemez (denetim butunlugu)';
          END;
          $$ LANGUAGE plpgsql
        `);
        await transaction.run('DROP TRIGGER IF EXISTS audit_logs_block_update ON audit_logs');
        await transaction.run(`
          CREATE TRIGGER audit_logs_block_update
          BEFORE UPDATE ON audit_logs
          FOR EACH ROW EXECUTE FUNCTION audit_logs_no_update()
        `);
      }
    }
  },
  {
    version: 7,
    name: 'fraud sinyali ve karar zarfi saklama',
    /**
     * P6: kararlar SAKLANMAZSA denetlenemez.
     *
     * "Bu dosya neden inceleme kuyruguna girdi?" sorusu aylar sonra sorulur.
     * Karari o an hesaplayip atmak, cevabi yeniden hesaplamaya baglar — ve o
     * gunku kural surumu artik yururlukte olmayabilir.
     *
     * Zarf, uretildigi KURAL SETI SURUMUYLE birlikte saklanir; boylece gecmis
     * karar savunulabilir.
     *
     * `decision_id` icerikten turetilir (bkz. `decisionEngine.ts`), bu yuzden
     * ayni girdi ayni kimligi uretir ve BENZERSIZ indeks tekrar yazmayi
     * sessizce onler.
     */
    async up(transaction) {
      const ts = transaction.dialect === 'postgres' ? 'TIMESTAMPTZ' : 'DATETIME';

      await transaction.run(`
        CREATE TABLE IF NOT EXISTS insurance_decision (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          decision_id TEXT NOT NULL,
          claim_key TEXT NOT NULL,
          decision_type TEXT NOT NULL,
          score REAL,
          band TEXT NOT NULL,
          reason_codes TEXT NOT NULL,
          rule_set_version TEXT NOT NULL,
          model_version TEXT,
          recommended_action TEXT NOT NULL,
          requires_human_approval INTEGER NOT NULL DEFAULT 1,
          evaluated_count INTEGER NOT NULL DEFAULT 0,
          not_evaluated_count INTEGER NOT NULL DEFAULT 0,
          /** Tum kural ciktilari; kanitin tamami. */
          evaluations_json TEXT NOT NULL,
          knowledge_date ${ts},
          created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await transaction.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_decision_id
         ON insurance_decision(organization_id, decision_id)`
      );
      await transaction.run(
        `CREATE INDEX IF NOT EXISTS idx_insurance_decision_claim
         ON insurance_decision(organization_id, claim_key, created_at)`
      );

      /**
       * Sinyaller zarftan AYRI saklanir: bir sinyal insan tarafindan
       * `confirmed` ya da `dismissed` yapilabilir ve bu geri besleme P7'nin
       * egitim verisidir. Zarf ise degismez bir kayittir.
       */
      await transaction.run(`
        CREATE TABLE IF NOT EXISTS insurance_fraud_signal (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          decision_id TEXT NOT NULL,
          claim_key TEXT NOT NULL,
          rule_id TEXT NOT NULL,
          origin TEXT NOT NULL DEFAULT 'rule',
          origin_version TEXT NOT NULL,
          explanation TEXT NOT NULL,
          evidence_json TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await transaction.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_fraud_signal_unique
         ON insurance_fraud_signal(organization_id, decision_id, rule_id)`
      );

      // RLS burada kurulur; `configurePostgresRls` gocleri gormez.
      if (transaction.dialect === 'postgres') {
        for (const table of ['insurance_decision', 'insurance_fraud_signal']) {
          await transaction.run(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
          await transaction.run(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
          await transaction.run(`DROP POLICY IF EXISTS ${table}_tenant_isolation ON ${table}`);
          await transaction.run(`
            CREATE POLICY ${table}_tenant_isolation ON ${table}
            USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), ''))
            WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), ''))
          `);
        }
      }
    },
    async down(transaction) {
      await transaction.run('DROP TABLE IF EXISTS insurance_fraud_signal');
      await transaction.run('DROP TABLE IF EXISTS insurance_decision');
    }
  },
  {
    version: 8,
    name: 'model kayit defteri ve alias',
    /**
     * P7: model KORKULUKLARI. Bu goc model TUTMAZ, modelin YONETIMINI tutar.
     *
     * `insurance_model_version` surumleri, `insurance_model_alias` ise hangi
     * surumun `production`/`challenger`/`shadow` oldugunu tasir.
     *
     * Alias AYRI tabloda: bir surumun uretimde olup olmadigi surumun kendi
     * ozelligi degildir, zamanla degisir ve geri alinabilir olmalidir.
     * Surum satirini guncelleyerek tutmak, gecmisi kaybettirirdi.
     *
     * `(organization_id, alias)` BENZERSIZ: iki model ayni anda `production`
     * olamaz.
     */
    async up(transaction) {
      const ts = transaction.dialect === 'postgres' ? 'TIMESTAMPTZ' : 'DATETIME';

      await transaction.run(`
        CREATE TABLE IF NOT EXISTS insurance_model_version (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          model_key TEXT NOT NULL,
          version TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          feature_ids TEXT NOT NULL,
          feature_set_version TEXT NOT NULL,
          training_window_start TEXT,
          training_window_end TEXT,
          model_card TEXT NOT NULL,
          metrics_json TEXT,
          approved_by TEXT,
          approved_at ${ts},
          created_by TEXT NOT NULL,
          created_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await transaction.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_model_version_unique
         ON insurance_model_version(organization_id, model_key, version)`
      );

      await transaction.run(`
        CREATE TABLE IF NOT EXISTS insurance_model_alias (
          id TEXT PRIMARY KEY,
          organization_id TEXT NOT NULL,
          alias TEXT NOT NULL,
          model_key TEXT NOT NULL,
          version TEXT NOT NULL,
          assigned_at ${ts} NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await transaction.run(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_insurance_model_alias_unique
         ON insurance_model_alias(organization_id, alias)`
      );

      if (transaction.dialect === 'postgres') {
        for (const table of ['insurance_model_version', 'insurance_model_alias']) {
          await transaction.run(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
          await transaction.run(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
          await transaction.run(`DROP POLICY IF EXISTS ${table}_tenant_isolation ON ${table}`);
          await transaction.run(`
            CREATE POLICY ${table}_tenant_isolation ON ${table}
            USING (organization_id = NULLIF(current_setting('app.current_organization_id', true), ''))
            WITH CHECK (organization_id = NULLIF(current_setting('app.current_organization_id', true), ''))
          `);
        }
      }
    },
    async down(transaction) {
      await transaction.run('DROP TABLE IF EXISTS insurance_model_alias');
      await transaction.run('DROP TABLE IF EXISTS insurance_model_version');
    }
  }
];

/** Kayit defterinin kendisi tutarli mi? Yanlis siralama sessizce gecmemeli. */
export function validateMigrationRegistry(migrations: readonly Migration[] = MIGRATIONS): void {
  let previous = 0;
  const adlar = new Set<string>();
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(`Geçersiz göç sürümü: ${migration.version}`);
    }
    if (migration.version <= previous) {
      throw new Error(
        `Göçler artan sırada olmalıdır; ${migration.version} sürümü ${previous} sürümünden sonra geliyor.`
      );
    }
    if (!migration.name.trim()) throw new Error(`Göç ${migration.version} için ad zorunludur.`);
    if (adlar.has(migration.name)) throw new Error(`Yinelenen göç adı: ${migration.name}`);
    adlar.add(migration.name);
    previous = migration.version;
  }
}

async function createMigrationTable(transaction: QueryExecutor): Promise<void> {
  const timestamp = transaction.dialect === 'postgres' ? 'TIMESTAMPTZ' : 'DATETIME';
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      duration_ms INTEGER NOT NULL DEFAULT 0
    )
  `);
}

export interface AppliedMigration {
  version: number;
  name: string;
  applied_at: string;
  duration_ms: number;
}

export async function appliedMigrations(transaction: QueryExecutor): Promise<AppliedMigration[]> {
  await createMigrationTable(transaction);
  return transaction.all<AppliedMigration>(
    'SELECT version, name, applied_at, duration_ms FROM schema_migrations ORDER BY version'
  );
}

/**
 * Bekleyen gocleri sirayla uygular.
 *
 * CAGIRAN, bunu ADVISORY KILIT altindaki bir transaction icinde cagirmalidir
 * (bkz. `initializeSchema`). Iki uygulama kopyasi ayni anda acilirsa ayni gocu
 * iki kez calistirmamalidir; kilit bunu saglar, bu fonksiyon kendi basina
 * saglamaz.
 */
export async function applyPendingMigrations(
  transaction: QueryExecutor,
  migrations: readonly Migration[] = MIGRATIONS
): Promise<number[]> {
  validateMigrationRegistry(migrations);
  const uygulanmis = await appliedMigrations(transaction);
  const uygulanmisMap = new Map(uygulanmis.map((row) => [Number(row.version), row.name]));

  /**
   * SURUM/AD SABITLIGI.
   *
   * Uygulanmis bir surumun adi degistiyse, ya numara yeniden kullanilmistir ya
   * da gocc silinip yerine baskasi konmustur. Ikisi de veritabaninin gercekte
   * hangi degisiklikleri tasidigini BILINMEZ hale getirir. Sessizce devam
   * etmek yerine uygulama baslamaz.
   */
  for (const migration of migrations) {
    const kayitliAd = uygulanmisMap.get(migration.version);
    if (kayitliAd !== undefined && kayitliAd !== migration.name) {
      throw new Error(
        `Göç ${migration.version} veritabanında "${kayitliAd}" olarak kayıtlı fakat kodda "${migration.name}". ` +
          'Uygulanmış bir göç düzenlenmez veya numarası yeniden kullanılmaz; yeni bir göç ekleyin.'
      );
    }
  }

  const calisanlar: number[] = [];
  for (const migration of migrations) {
    if (uygulanmisMap.has(migration.version)) continue;
    const basladi = Date.now();
    await migration.up(transaction);
    const gecen = Date.now() - basladi;
    await transaction.run('INSERT INTO schema_migrations (version, name, duration_ms) VALUES (?, ?, ?)', [
      migration.version,
      migration.name,
      gecen
    ]);
    calisanlar.push(migration.version);
    logger.info('Şema göçü uygulandı.', { version: migration.version, name: migration.name, durationMs: gecen });
  }
  return calisanlar;
}

/**
 * EN SON gocu geri alir. Otomatik cagrilmaz.
 *
 * NEDEN OTOMATIK DEGIL: geri alma, ileri gocten daha risklidir — veri kaybi
 * ihtimali tasir ve dogru karar cogu zaman "yedekten don"dur. Bu fonksiyon
 * kontrollu bir operasyon araci olarak vardir (`npm run db:rollback`), acilis
 * yolunda degil.
 */
export async function rollbackLastMigration(
  transaction: QueryExecutor,
  migrations: readonly Migration[] = MIGRATIONS
): Promise<number | null> {
  const uygulanmis = await appliedMigrations(transaction);
  if (uygulanmis.length === 0) return null;
  const sonuncu = uygulanmis[uygulanmis.length - 1];
  const migration = migrations.find((item) => item.version === Number(sonuncu.version));
  if (!migration) {
    throw new Error(
      `Veritabanında ${sonuncu.version} sürümü kayıtlı fakat kodda bulunamadı; geri alma yapılamaz.`
    );
  }
  if (!migration.down) {
    throw new Error(
      `Göç ${migration.version} ("${migration.name}") geri alma tanımlamıyor. ` +
        'Bu bilinçli olabilir (veri kaybı riski); geri dönüş yedekten yapılmalıdır.'
    );
  }
  await migration.down(transaction);
  await transaction.run('DELETE FROM schema_migrations WHERE version = ?', [migration.version]);
  logger.warn('Şema göçü geri alındı.', { version: migration.version, name: migration.name });
  return migration.version;
}

/** Operasyon gorunumu: hangi gocler uygulandi, hangileri bekliyor. */
export async function migrationStatus(
  transaction: QueryExecutor,
  migrations: readonly Migration[] = MIGRATIONS
): Promise<{ applied: AppliedMigration[]; pending: Array<{ version: number; name: string }> }> {
  const uygulanmis = await appliedMigrations(transaction);
  const surumler = new Set(uygulanmis.map((row) => Number(row.version)));
  return {
    applied: uygulanmis,
    pending: migrations
      .filter((migration) => !surumler.has(migration.version))
      .map((migration) => ({ version: migration.version, name: migration.name }))
  };
}

/** Kayit defterinin parmak izi; log ve tanilamada surum karsilastirmasi icin. */
export function migrationRegistryFingerprint(migrations: readonly Migration[] = MIGRATIONS): string {
  const metin = migrations.map((migration) => `${migration.version}:${migration.name}`).join('|');
  return crypto.createHash('sha256').update(metin).digest('hex').slice(0, 16);
}
