import crypto from 'node:crypto';
import { database, QueryExecutor, indeksOlustur, indeksOnbelleginiSifirla } from './database';
import { schemaVectorDimensions } from './embeddingConfig';
import logger from './logger';
import { applyPendingMigrations, migrationRegistryFingerprint } from './migrations';

const BUSINESS_TABLES = [
  'user_datasets_v2',
  'user_connections',
  'connector_oauth_states',
  'connector_sync_runs',
  'user_documents',
  'audit_logs',
  'user_notifications',
  'organization_notification_settings',
  'dashboard_preferences',
  'organization_data_policies',
  'analysis_runs',
  'kpi_definitions',
  'kpi_evaluations',
  'chat_sessions',
  'chat_messages'
] as const;

const SAAS_TENANT_TABLES = [
  'organization_subscriptions',
  'organization_entitlements',
  'billing_checkouts',
  'billing_events',
  'usage_counters',
  'user_usage_counters',
  'organization_ai_settings',
  'organization_ai_credit_wallet',
  'usage_bonus_allocations',
  'usage_threshold_events',
  'ai_credit_purchases',
  'ai_provider_usage'
] as const;

/**
 * Türetilmiş kiracı tabloları: kaynak kaydından (ör. user_documents) üretilir,
 * kendi `email` kolonu yoktur ve organizasyon kimliği olmayan eski satır
 * barındırmaz. Bu yüzden geriye dönük veri taşımaya girmez ama RLS kapsamına
 * BUSINESS_TABLES ile aynı katılıkta dahil edilir.
 */
const DERIVED_TENANT_TABLES = [
  'document_chunks',
  'dataset_intelligence',
  'dataset_manual_costs',
  'feedback_topic_discoveries',
  'organization_feedback_taxonomies',
  'analysis_feedback',
  'feedback_training_exports',
  'analysis_trace_events',
  'tenant_cost_events',
  'drift_snapshots',
  'forecast_actuals',
  'platform_jobs'
] as const;

const POSTGRES_RLS_TABLES = [...BUSINESS_TABLES, ...DERIVED_TENANT_TABLES, ...SAAS_TENANT_TABLES] as const;

const SCHEMA_MIGRATION_LOCK = 'enterprise-ai-analytics:schema-migration:v1';

/**
 * Gömme vektörlerinin nasıl saklandığı.
 * - `vector`: PostgreSQL + pgvector uzantısı mevcut; arama HNSW indeksiyle
 *   veri tabanı tarafında yapılır.
 * - `binary`: SQLite (BLOB) veya pgvector'sız PostgreSQL (BYTEA); arama
 *   organizasyon kapsamındaki parçalar üzerinde uygulama tarafında yapılır.
 */
export type EmbeddingStorageMode = 'vector' | 'binary';

let embeddingStorageMode: EmbeddingStorageMode | null = null;

async function postgresHasVectorType(transaction: QueryExecutor): Promise<boolean> {
  if (transaction.dialect !== 'postgres') return false;
  const row = await transaction.get<{ present: string | number }>(
    "SELECT COUNT(*) AS present FROM pg_type WHERE typname = 'vector'"
  );
  return Number(row?.present || 0) > 0;
}

/**
 * Şema hazırlanırken belirlenen saklama biçimini döndürür.
 * initializeSchema() çağrılmadan sorulursa güvenli varsayılan olan ikili
 * biçime düşer; bu, uygulama tarafı aramayı seçtirir ve asla yanlış SQL
 * üretmez.
 */
export function getEmbeddingStorageMode(): EmbeddingStorageMode {
  return embeddingStorageMode ?? 'binary';
}

export function personalOrganizationId(email: string): string {
  return `org_${crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex').slice(0, 24)}`;
}

function slugFor(email: string, organizationId: string): string {
  const local = email.split('@')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'workspace';
  return `${local}-${organizationId.slice(-8)}`;
}

async function sqliteHasColumn(transaction: QueryExecutor, table: string, column: string): Promise<boolean> {
  const columns = await transaction.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return columns.some((item) => item.name === column);
}

async function addColumn(transaction: QueryExecutor, table: string, column: string, definition: string): Promise<void> {
  if (transaction.dialect === 'postgres') {
    await transaction.run(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} ${definition}`);
  } else if (!await sqliteHasColumn(transaction, table, column)) {
    await transaction.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

async function createCoreTables(transaction: QueryExecutor): Promise<void> {
  const id = transaction.dialect === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const timestamp = transaction.dialect === 'postgres' ? 'TIMESTAMPTZ' : 'DATETIME';

  await transaction.run(`
    CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'analyst' CHECK (role IN ('admin', 'analyst', 'viewer')),
      token_version INTEGER NOT NULL DEFAULT 0,
      email_verified_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await addColumn(transaction, 'users', 'role', "TEXT NOT NULL DEFAULT 'analyst'");
  await addColumn(transaction, 'users', 'token_version', 'INTEGER NOT NULL DEFAULT 0');
  await addColumn(transaction, 'users', 'email_verified_at', timestamp);

  await transaction.run(`
    CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
      family_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at ${timestamp} NOT NULL,
      consumed_at ${timestamp},
      revoked_at ${timestamp},
      replaced_by TEXT,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON auth_refresh_tokens(email, family_id, revoked_at)');

  await transaction.run(`
    CREATE TABLE IF NOT EXISTS saas_organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      owner_email TEXT NOT NULL,
      plan_key TEXT NOT NULL DEFAULT 'starter' CHECK (plan_key IN ('starter', 'professional', 'enterprise')),
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_members (
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'analyst', 'viewer')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      joined_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, email)
    )
  `);
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_members_email ON organization_members(email)');

  await transaction.run(`
    CREATE TABLE IF NOT EXISTS user_datasets_v2 (
      id ${id},
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      filename TEXT NOT NULL,
      file_content TEXT NOT NULL,
      warning TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      include_in_analysis INTEGER NOT NULL DEFAULT 1,
      source_type TEXT NOT NULL DEFAULT 'file',
      source_ref TEXT,
      row_count INTEGER NOT NULL DEFAULT 0,
      column_count INTEGER NOT NULL DEFAULT 0,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS user_connections (
      id ${id},
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      config TEXT NOT NULL,
      schedule_enabled INTEGER NOT NULL DEFAULT 0,
      schedule_interval_minutes INTEGER NOT NULL DEFAULT 60,
      next_sync_at ${timestamp},
      last_synced_at ${timestamp},
      last_sync_status TEXT,
      last_sync_error TEXT,
      sync_watermark TEXT,
      sync_schema_hash TEXT,
      sync_lease_id TEXT,
      sync_lease_expires_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS connector_oauth_states (
      state_hash TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      provider TEXT NOT NULL,
      requested_company_id TEXT,
      expires_at ${timestamp} NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS connector_sync_runs (
      id TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      connection_id INTEGER NOT NULL REFERENCES user_connections(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('success', 'failure')),
      dataset_id INTEGER,
      row_count INTEGER NOT NULL DEFAULT 0,
      column_count INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      error_message TEXT,
      started_at ${timestamp} NOT NULL,
      finished_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS user_documents (
      id ${id},
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      filename TEXT NOT NULL,
      content TEXT NOT NULL,
      chunks_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'indexed',
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await addColumn(transaction, 'user_documents', 'embedding_model', 'TEXT');
  await addColumn(transaction, 'user_documents', 'indexed_at', timestamp);
  await addColumn(transaction, 'user_documents', 'index_error', 'TEXT');

  // ── Doküman parçaları ve gömme vektörleri ────────────────────────────────
  // Parçalar kalıcı olarak saklanır; her sohbet isteğinde dokümanı yeniden
  // bölmek yerine hazır parçalar üzerinde arama yapılır.
  const vectorSupported = await postgresHasVectorType(transaction);
  embeddingStorageMode = vectorSupported ? 'vector' : 'binary';
  const embeddingColumn = vectorSupported
    ? `vector(${schemaVectorDimensions()})`
    : (transaction.dialect === 'postgres' ? 'BYTEA' : 'BLOB');

  await transaction.run(`
    CREATE TABLE IF NOT EXISTS document_chunks (
      id ${id},
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      document_id INTEGER NOT NULL REFERENCES user_documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      char_start INTEGER NOT NULL DEFAULT 0,
      char_end INTEGER NOT NULL DEFAULT 0,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      embedding_model TEXT NOT NULL,
      embedding_dim INTEGER NOT NULL DEFAULT 0,
      embedding ${embeddingColumn},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_document_chunks_document ON document_chunks(organization_id, document_id, chunk_index)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_document_chunks_model ON document_chunks(organization_id, embedding_model)');
  if (vectorSupported) {
    // Kosinüs mesafesi için HNSW. Vektörler birim uzunlukta saklandığından
    // `<=>` mesafesi doğrudan 1 - kosinüs benzerliğine karşılık gelir.
    await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding ON document_chunks USING hnsw (embedding vector_cosine_ops)').catch(() => {
      // Uzantı var ama indeks oluşturulamadıysa (ör. yetersiz bellek) arama
      // yine çalışır, yalnızca yavaşlar. Şema hazırlığı bu yüzden durmaz.
      logger.warn('document_chunks HNSW indeksi oluşturulamadı; arama indekssiz çalışacak.');
    });
  }

  await transaction.run(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id ${id},
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      action TEXT NOT NULL,
      details TEXT NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '127.0.0.1',
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS user_notifications (
      id ${id},
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      read_status INTEGER NOT NULL DEFAULT 0,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_notification_settings (
      organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      email_enabled INTEGER NOT NULL DEFAULT 0,
      slack_webhook_encrypted TEXT,
      teams_webhook_encrypted TEXT,
      events_json TEXT NOT NULL DEFAULT '["kpi_breach","kpi_recovery","connector_failure","connector_recovery","billing"]',
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS dashboard_preferences (
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      widget_order_json TEXT NOT NULL DEFAULT '[]',
      hidden_widgets_json TEXT NOT NULL DEFAULT '[]',
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, email)
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_data_policies (
      organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      retention_enabled INTEGER NOT NULL DEFAULT 0,
      retention_days INTEGER NOT NULL DEFAULT 365,
      last_applied_at ${timestamp},
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS analysis_runs (
      id TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      dataset_ids_json TEXT NOT NULL,
      dataset_filename TEXT NOT NULL,
      target_column TEXT,
      periods INTEGER NOT NULL,
      result_json TEXT NOT NULL,
      interpretation TEXT,
      ai_provider TEXT,
      ai_model TEXT,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS kpi_definitions (
      id TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      column_name TEXT NOT NULL,
      aggregation TEXT NOT NULL CHECK (aggregation IN ('sum', 'average', 'min', 'max', 'count')),
      display_format TEXT NOT NULL DEFAULT 'number' CHECK (display_format IN ('number', 'currency', 'percent')),
      threshold_type TEXT NOT NULL DEFAULT 'none' CHECK (threshold_type IN ('none', 'minimum', 'maximum')),
      threshold_value REAL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS kpi_evaluations (
      id TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      kpi_id TEXT NOT NULL REFERENCES kpi_definitions(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      value REAL,
      status TEXT NOT NULL CHECK (status IN ('healthy', 'breach', 'unavailable')),
      row_count INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL,
      evaluated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      title TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'dataset',
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      sources TEXT,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Ölçüldü: RAG (Belgelerim) modunda alıntı kaynakları yalnızca CANLI yanıtın
  // bir parçası olarak istemciye gönderiliyordu, hiçbir yerde kalıcı
  // olmuyordu — kullanıcı geçmiş bir sohbeti yeniden açtığında önceki
  // yanıtların tıklanabilir kaynak rozetleri sessizce kayboluyordu.
  await addColumn(transaction, 'chat_messages', 'sources', 'TEXT');
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS dataset_intelligence (
      id TEXT PRIMARY KEY,
      organization_id TEXT REFERENCES saas_organizations(id) ON DELETE CASCADE,
      dataset_id TEXT NOT NULL,
      profile_version INTEGER NOT NULL,
      profile TEXT NOT NULL,
      classification TEXT NOT NULL,
      semantic_mapping TEXT,
      quality TEXT NOT NULL,
      user_override_type TEXT,
      user_override_by TEXT,
      user_override_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_dataset_intelligence_org_dataset
    ON dataset_intelligence(organization_id, dataset_id)
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS semantic_mapping_feedback (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      dataset_id TEXT NOT NULL,
      source_column TEXT NOT NULL,
      system_prediction TEXT,
      system_confidence REAL NOT NULL DEFAULT 0,
      user_selection TEXT,
      dataset_type TEXT NOT NULL,
      mapper_version INTEGER NOT NULL,
      global_training_consent INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      created_by TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `
    CREATE INDEX IF NOT EXISTS idx_semantic_feedback_org_dataset
    ON semantic_mapping_feedback(organization_id, dataset_id, created_at)
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS feedback_topic_discoveries (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      dataset_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      embedding_model TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_topic_discovery_unique
    ON feedback_topic_discoveries(organization_id, dataset_id, content_hash, embedding_model)
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_feedback_taxonomies (
      organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
      taxonomy_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
      updated_by TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS analysis_feedback (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      schema_version INTEGER NOT NULL CHECK (schema_version > 0),
      feedback_type TEXT NOT NULL CHECK (feedback_type IN ('wrong_column_mapping','insight_usefulness','wrong_interpretation','wrong_topic','segment_name_accuracy','analysis_quality')),
      verdict TEXT NOT NULL CHECK (verdict IN ('useful','not_useful','correct','incorrect','needs_review')),
      dataset_ids_json TEXT NOT NULL DEFAULT '[]',
      analysis_run_id TEXT,
      target_type TEXT NOT NULL,
      target_id TEXT,
      correction_json TEXT,
      comment TEXT,
      trace_id TEXT NOT NULL,
      context_json TEXT NOT NULL,
      evaluation_status TEXT NOT NULL DEFAULT 'pending' CHECK (evaluation_status IN ('pending','accepted','rejected','resolved')),
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_analysis_feedback_org_created ON analysis_feedback(organization_id, created_at)`);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS feedback_training_exports (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      requested_by TEXT NOT NULL,
      approved_by TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','revoked')),
      row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
      snapshot_json TEXT NOT NULL DEFAULT '[]',
      policy_json TEXT NOT NULL DEFAULT '{}',
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_feedback_exports_org_created ON feedback_training_exports(organization_id, created_at)`);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS analysis_trace_events (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      trace_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      dataset_ids_json TEXT NOT NULL DEFAULT '[]',
      model_json TEXT NOT NULL DEFAULT '{}',
      prompt_json TEXT NOT NULL DEFAULT '{}',
      query_json TEXT NOT NULL DEFAULT '{}',
      calculation_json TEXT NOT NULL DEFAULT '{}',
      sources_json TEXT NOT NULL DEFAULT '[]',
      duration_ms REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('success','failure','partial')),
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_analysis_trace_org_trace ON analysis_trace_events(organization_id, trace_id, created_at)`);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS tenant_cost_events (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      cost_type TEXT NOT NULL CHECK (cost_type IN ('ml_compute','connector_call','processing')),
      quantity REAL NOT NULL CHECK (quantity >= 0),
      unit TEXT NOT NULL,
      cost_microusd INTEGER NOT NULL DEFAULT 0 CHECK (cost_microusd >= 0),
      duration_ms REAL NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
      trace_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_tenant_cost_org_created ON tenant_cost_events(organization_id, created_at)`);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS drift_snapshots (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      subject_key TEXT NOT NULL,
      drift_kind TEXT NOT NULL CHECK (drift_kind IN ('data','forecast','classification','ml')),
      profile_json TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_drift_org_subject ON drift_snapshots(organization_id, subject_key, drift_kind, created_at)`);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS forecast_actuals (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      dataset_id INTEGER NOT NULL DEFAULT 0,
      target_column TEXT NOT NULL,
      period_index INTEGER NOT NULL CHECK (period_index >= 1 AND period_index <= 12),
      actual_value REAL NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','connector')),
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (organization_id, dataset_id, target_column, period_index)
    )
  `);
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_forecast_actuals_org_subject ON forecast_actuals(organization_id, dataset_id, target_column, period_index)`);

  /**
   * DAYANIKLI IS KUYRUGU (ADR-015).
   *
   * Onceki hal: ML isleri `src/server/ml/jobQueue.ts` icinde surec bellegindeki
   * bir `Map` + dizi kuyrugundaydi. `docker compose restart app` calisan ve
   * bekleyen her isi siliyordu; ikinci bir API kopyasi acilirsa her kopyanin
   * kendi kuyrugu olurdu.
   *
   * NEDEN `payload_ref`, `payload` DEGIL: is mesajinin icine ham CSV veya hasar
   * verisi konmaz. Tabloda yalnizca veriye ULASILACAK referans durur (dataset
   * kimligi gibi). Aksi halde her is kaydi veriyi ikinci kez cogaltir, satir
   * boyu patlar ve kisisel veri kuyruk tablosuna sizar.
   *
   * NEDEN `available_at`: yeniden deneme (retry) ustel bekleme ile yapilir.
   * Is hemen degil, `available_at` gelince tekrar sahiplenilebilir hale gelir.
   *
   * NEDEN `lease_owner` + `lease_expires_at`: worker olurse (OOM, konteyner
   * yeniden baslatma) isi kimse serbest birakmaz. Kiralamanin suresi dolunca
   * is otomatik olarak yeniden sahiplenilebilir; bu, "sonsuza kadar running'de
   * asili kalan is" durumunu engeller.
   *
   * NEDEN `idempotency_key`: ayni is iki kez kuyruga girerse cift sonuc ve
   * (ileride hedef sisteme yazarken) cift gorev olusur.
   */
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS platform_jobs (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      job_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued','running','retrying','completed','failed','cancelled','dead_letter')),
      requested_by TEXT NOT NULL,
      idempotency_key TEXT,
      payload_ref TEXT NOT NULL,
      correlation_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      available_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      lease_owner TEXT,
      lease_expires_at ${timestamp},
      progress INTEGER NOT NULL DEFAULT 0,
      stage TEXT NOT NULL DEFAULT 'queued',
      result_json TEXT,
      error_message TEXT,
      error_kind TEXT,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      started_at ${timestamp},
      finished_at ${timestamp},
      UNIQUE (organization_id, job_type, idempotency_key)
    )
  `);
  // Sahiplenme sorgusunun taradigi tam sira: tur + durum + uygunluk zamani.
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_platform_jobs_claim ON platform_jobs(job_type, status, available_at)`);
  // Kullanici basina aktif is sayaci ve durum ekrani bu indeksi kullanir.
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_platform_jobs_org_status ON platform_jobs(organization_id, status, created_at)`);
  // Suresi dolmus kiralamalarin taranmasi.
  await indeksOlustur(transaction, `CREATE INDEX IF NOT EXISTS idx_platform_jobs_lease ON platform_jobs(status, lease_expires_at)`);

  /**
   * Kullanıcının ELLE girdiği maliyetler.
   *
   * Neden gerekli: motor, maliyeti eksik olan satırlar yüzünden marjı
   * hesaplamayı reddediyor — doğru ama tek başına işe yaramaz bir davranış.
   * KOBİ maliyetini bilir, dosyada yazmıyordur sadece. Bu tablo o bilgiyi
   * kullanıcıdan alır.
   *
   * Girilen değer bir VARSAYIM değil, kullanıcının beyan ettiği bir OLGUdur;
   * bu yüzden saklanır, kim ne zaman girdi kaydedilir ve motor sonucu
   * "elle girildi" olarak işaretler. Sistem hiçbir maliyeti kendiliğinden
   * uydurmaz.
   *
   * `basis`:
   *  - `unit` — girilen tutar BİRİM maliyettir, satır maliyeti = tutar × miktar
   *  - `row`  — girilen tutar SATIR maliyetidir, miktara bakılmaz
   */
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS dataset_manual_costs (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      dataset_id TEXT NOT NULL,
      key_column TEXT NOT NULL,
      key_value TEXT NOT NULL,
      amount REAL NOT NULL CHECK (amount >= 0),
      basis TEXT NOT NULL CHECK (basis IN ('unit', 'row')),
      currency TEXT,
      note TEXT,
      created_by TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_dataset_manual_costs_key
    ON dataset_manual_costs(organization_id, dataset_id, key_column, key_value)
  `);

  for (const table of BUSINESS_TABLES) await addColumn(transaction, table, 'organization_id', 'TEXT');
  await addColumn(transaction, 'user_datasets_v2', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
  await addColumn(transaction, 'user_datasets_v2', 'include_in_analysis', 'INTEGER NOT NULL DEFAULT 1');
  await addColumn(transaction, 'user_datasets_v2', 'source_type', "TEXT NOT NULL DEFAULT 'file'");
  await addColumn(transaction, 'user_datasets_v2', 'source_ref', 'TEXT');
  await addColumn(transaction, 'user_datasets_v2', 'row_count', 'INTEGER NOT NULL DEFAULT 0');
  await addColumn(transaction, 'user_datasets_v2', 'column_count', 'INTEGER NOT NULL DEFAULT 0');
  // Kullanicinin haric tuttugu satirlar (bkz. `server/datasets/rowExclusions.ts`).
  // Orijinal `file_content` DEGISMEZ; filtre yalnizca okurken uygulanir, boylece
  // karar geri alinabilir ve ozet/tahmin/anomali ayni satir kumesini gorur.
  await addColumn(transaction, 'user_datasets_v2', 'excluded_rows_json', 'TEXT');
  await addColumn(transaction, 'user_datasets_v2', 'updated_at', `${timestamp} DEFAULT CURRENT_TIMESTAMP`);
  await addColumn(transaction, 'dataset_intelligence', 'semantic_mapping', 'TEXT');
  await addColumn(transaction, 'user_connections', 'schedule_enabled', 'INTEGER NOT NULL DEFAULT 0');
  await addColumn(transaction, 'user_connections', 'schedule_interval_minutes', 'INTEGER NOT NULL DEFAULT 60');
  await addColumn(transaction, 'user_connections', 'next_sync_at', timestamp);
  await addColumn(transaction, 'user_connections', 'last_synced_at', timestamp);
  await addColumn(transaction, 'user_connections', 'last_sync_status', 'TEXT');
  await addColumn(transaction, 'user_connections', 'last_sync_error', 'TEXT');
  await addColumn(transaction, 'user_connections', 'sync_watermark', 'TEXT');
  await addColumn(transaction, 'user_connections', 'sync_schema_hash', 'TEXT');
  await addColumn(transaction, 'user_connections', 'sync_lease_id', 'TEXT');
  await addColumn(transaction, 'user_connections', 'sync_lease_expires_at', timestamp);
  await addColumn(transaction, 'user_connections', 'updated_at', `${timestamp} DEFAULT CURRENT_TIMESTAMP`);

  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_datasets_org ON user_datasets_v2(organization_id)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_connections_org ON user_connections(organization_id)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_connector_oauth_states_org_expiry ON connector_oauth_states(organization_id, expires_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_documents_org ON user_documents(organization_id)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_audit_org_created ON audit_logs(organization_id, created_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_notifications_org_user ON user_notifications(organization_id, email, created_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_datasets_analysis_scope ON user_datasets_v2(organization_id, include_in_analysis, created_at)');
  await indeksOlustur(transaction, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_datasets_source_ref ON user_datasets_v2(organization_id, source_type, source_ref) WHERE source_ref IS NOT NULL');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_analysis_runs_org_created ON analysis_runs(organization_id, created_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_connector_sync_runs_org_connection ON connector_sync_runs(organization_id, connection_id, finished_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_connections_due_sync ON user_connections(organization_id, schedule_enabled, next_sync_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_connections_sync_lease ON user_connections(organization_id, sync_lease_expires_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_kpi_definitions_org ON kpi_definitions(organization_id, enabled, created_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_kpi_evaluations_org_kpi ON kpi_evaluations(organization_id, kpi_id, evaluated_at)');
}

async function createSaasTables(transaction: QueryExecutor): Promise<void> {
  const timestamp = transaction.dialect === 'postgres' ? 'TIMESTAMPTZ' : 'DATETIME';
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_invitations (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'analyst', 'viewer')),
      token_hash TEXT NOT NULL UNIQUE,
      invited_by TEXT NOT NULL,
      expires_at ${timestamp} NOT NULL,
      accepted_at ${timestamp},
      revoked_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_invitations_org ON organization_invitations(organization_id, email)');
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS auth_action_tokens (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
      token_hash TEXT NOT NULL UNIQUE,
      expires_at ${timestamp} NOT NULL,
      consumed_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_auth_tokens_email ON auth_action_tokens(email, purpose)');
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_subscriptions (
      organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
      provider TEXT NOT NULL DEFAULT 'manual',
      provider_customer_reference TEXT,
      provider_subscription_reference TEXT,
      plan_key TEXT NOT NULL DEFAULT 'starter' CHECK (plan_key IN ('starter', 'professional', 'enterprise')),
      status TEXT NOT NULL DEFAULT 'active',
      current_period_start ${timestamp},
      current_period_end ${timestamp},
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS billing_subscription_scopes (
      provider_subscription_reference TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_entitlements (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      entitlement_type TEXT NOT NULL CHECK (entitlement_type IN (
        'unlimited_trial', 'unlimited_ai', 'unlimited_ml',
        'unlimited_datasets', 'internal_demo', 'beta_access'
      )),
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      starts_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      expires_at ${timestamp},
      granted_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (organization_id, entitlement_type)
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS billing_checkouts (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      requested_by TEXT NOT NULL,
      plan_key TEXT NOT NULL,
      provider_token TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL UNIQUE,
      checkout_form_content TEXT NOT NULL,
      expires_at ${timestamp} NOT NULL,
      completed_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS billing_events (
      event_key TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      processed_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS billing_record_scopes (
      record_id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      record_type TEXT NOT NULL CHECK (record_type IN ('subscription_checkout', 'ai_credit_purchase')),
      provider_token_hash TEXT NOT NULL UNIQUE,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS usage_counters (
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      metric TEXT NOT NULL CHECK (metric IN ('ai_requests', 'ml_runs')),
      period_key TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, metric, period_key)
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS user_usage_counters (
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      metric TEXT NOT NULL CHECK (metric IN ('ai_requests')),
      period_key TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, email, metric, period_key)
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_ai_settings (
      organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
      per_user_monthly_limit INTEGER,
      auto_use_prepaid_credits INTEGER NOT NULL DEFAULT 0,
      auto_credit_bundle INTEGER NOT NULL DEFAULT 1000 CHECK (auto_credit_bundle IN (1000, 5000)),
      updated_by TEXT,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS organization_ai_credit_wallet (
      organization_id TEXT PRIMARY KEY REFERENCES saas_organizations(id) ON DELETE CASCADE,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS usage_bonus_allocations (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      metric TEXT NOT NULL CHECK (metric IN ('ai_requests')),
      period_key TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      source TEXT NOT NULL CHECK (source IN ('manual', 'automatic', 'purchase')),
      created_by TEXT NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS usage_threshold_events (
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      metric TEXT NOT NULL,
      period_key TEXT NOT NULL,
      threshold INTEGER NOT NULL,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (organization_id, metric, period_key, threshold)
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS ai_credit_purchases (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      requested_by TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity IN (1000, 5000)),
      amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
      currency TEXT NOT NULL DEFAULT 'TRY',
      status TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'paid', 'failed')),
      provider_token TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL UNIQUE,
      checkout_form_content TEXT NOT NULL,
      payment_id TEXT UNIQUE,
      expires_at ${timestamp} NOT NULL,
      completed_at ${timestamp},
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await transaction.run(`
    CREATE TABLE IF NOT EXISTS ai_provider_usage (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES saas_organizations(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      request_kind TEXT NOT NULL CHECK (request_kind IN ('chat', 'analysis_interpretation', 'embedding', 'nlq')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
      output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
      cost_microusd INTEGER NOT NULL DEFAULT 0 CHECK (cost_microusd >= 0),
      usage_estimated INTEGER NOT NULL DEFAULT 0 CHECK (usage_estimated IN (0, 1)),
      request_id TEXT,
      created_at ${timestamp} NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_user_usage_period ON user_usage_counters(organization_id, period_key, email)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_usage_bonus_period ON usage_bonus_allocations(organization_id, metric, period_key)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_ai_credit_purchases_org ON ai_credit_purchases(organization_id, created_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_entitlements_org_active ON organization_entitlements(organization_id, entitlement_type, enabled, expires_at)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_billing_record_scopes_org ON billing_record_scopes(organization_id, record_type)');
  await indeksOlustur(transaction, 'CREATE INDEX IF NOT EXISTS idx_ai_provider_usage_org_created ON ai_provider_usage(organization_id, created_at)');
  // Mevcut kurulumlarda request_kind kontrolü 'embedding' değerini tanımıyordu.
  // PostgreSQL'de kısıt yerinde genişletilebilir; SQLite'ta kısıt tablo ile
  // birlikte yaratıldığından eski geliştirme veri tabanları gömme kullanım
  // kaydını atlar (kayıt yazımı zaten hata toleranslıdır).
  if (transaction.dialect === 'postgres') {
    await transaction.run('ALTER TABLE ai_provider_usage DROP CONSTRAINT IF EXISTS ai_provider_usage_request_kind_check');
    await transaction.run(
      `ALTER TABLE ai_provider_usage ADD CONSTRAINT ai_provider_usage_request_kind_check
       CHECK (request_kind IN ('chat', 'analysis_interpretation', 'embedding', 'nlq'))`
    );
  }
  await transaction.run(`
    INSERT INTO billing_record_scopes (record_id, organization_id, record_type, provider_token_hash)
    SELECT id, organization_id, 'subscription_checkout', provider_token FROM billing_checkouts
    WHERE 1 = 1
    ON CONFLICT (record_id) DO NOTHING
  `);
  await transaction.run(`
    INSERT INTO billing_record_scopes (record_id, organization_id, record_type, provider_token_hash)
    SELECT id, organization_id, 'ai_credit_purchase', provider_token FROM ai_credit_purchases
    WHERE 1 = 1
    ON CONFLICT (record_id) DO NOTHING
  `);
  await transaction.run(`
    INSERT INTO billing_subscription_scopes (provider_subscription_reference, organization_id)
    SELECT provider_subscription_reference, organization_id FROM organization_subscriptions
    WHERE provider_subscription_reference IS NOT NULL
    ON CONFLICT (provider_subscription_reference) DO UPDATE SET organization_id = excluded.organization_id
  `);
}

async function upsertPersonalOrganization(transaction: QueryExecutor, email: string, name: string, role: string): Promise<string> {
  const normalizedEmail = email.trim().toLowerCase();
  const organizationId = personalOrganizationId(normalizedEmail);
  const safeRole = ['admin', 'analyst', 'viewer'].includes(role) ? role : 'analyst';
  await transaction.run(
    `INSERT INTO saas_organizations (id, name, slug, owner_email, plan_key)
     VALUES (?, ?, ?, ?, 'starter') ON CONFLICT DO NOTHING`,
    [organizationId, `${name.trim() || normalizedEmail} Çalışma Alanı`, slugFor(normalizedEmail, organizationId), normalizedEmail]
  );
  await transaction.run(
    `INSERT INTO organization_members (organization_id, email, role, status)
     VALUES (?, ?, ?, 'active') ON CONFLICT (organization_id, email) DO NOTHING`,
    [organizationId, normalizedEmail, safeRole]
  );
  return organizationId;
}

async function migrateLegacyData(transaction: QueryExecutor): Promise<void> {
  const users = await transaction.all<{ email: string; name: string; role: string }>('SELECT email, name, role FROM users');
  for (const user of users) {
    const organizationId = await upsertPersonalOrganization(transaction, user.email, user.name, user.role);
    for (const table of BUSINESS_TABLES) {
      await transaction.run(`UPDATE ${table} SET organization_id = ? WHERE organization_id IS NULL AND email = ?`, [organizationId, user.email]);
    }
  }

  for (const table of BUSINESS_TABLES) {
    const orphanEmails = await transaction.all<{ email: string }>(`SELECT DISTINCT email FROM ${table} WHERE organization_id IS NULL`);
    for (const orphan of orphanEmails) {
      const organizationId = await upsertPersonalOrganization(transaction, orphan.email, orphan.email.split('@')[0], 'analyst');
      await transaction.run(`UPDATE ${table} SET organization_id = ? WHERE organization_id IS NULL AND email = ?`, [organizationId, orphan.email]);
    }
  }
}

/**
 * Halihazirda DOGRU yapilandirilmis RLS tablolarini bulur.
 *
 * NEDEN GEREKLI: `configurePostgresRls` ve `suspendPostgresRlsForMigration`
 * kosulsuz calisiyordu. Olculdu (2026-09-05, 54 kiracı tablosu): her acilista
 * ~378 DDL ifadesi uretiliyor ve 54 tablonun TAMAMINDA `ACCESS EXCLUSIVE`
 * kilit aliniyordu — hicbir sey degismemis olsa bile.
 *
 * GERCEK ZARAR: bu kilitler CANLI TRAFIKLE cakisir. Postgres'in kendi
 * raporundan (paralel kosum):
 *
 *   Process 99: ALTER TABLE platform_jobs NO FORCE ROW LEVEL SECURITY
 *               -> AccessExclusiveLock bekliyor, 98 blokluyor
 *   Process 98: INSERT INTO platform_jobs ...
 *               -> RowExclusiveLock bekliyor, 99 blokluyor
 *   ERROR: deadlock detected
 *
 * Yatay olcekli bir dagitimda tam olarak bu olur: yeni bir replika acilirken
 * `initializeSchema` calistirir, digerleri trafik alir. Kilitlenen taraf ya
 * acilis ya da bir kullanici istegidir.
 *
 * Bu yuzden DDL yalnizca GERCEKTEN gerekli tablolarda uretilir.
 */
async function postgresRlsDurumu(transaction: QueryExecutor): Promise<Set<string>> {
  const satirlar = await transaction.all<{ relname: string }>(
    `SELECT c.relname
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_policies p ON p.schemaname = n.nspname
                         AND p.tablename = c.relname
                         AND p.policyname = c.relname || '_tenant_isolation'
       JOIN information_schema.columns col ON col.table_schema = n.nspname
                                          AND col.table_name = c.relname
                                          AND col.column_name = 'organization_id'
      WHERE n.nspname = current_schema()
        AND c.relrowsecurity
        AND c.relforcerowsecurity
        AND col.is_nullable = 'NO'`
  );
  return new Set(satirlar.map((satir) => satir.relname));
}

async function configurePostgresRls(transaction: QueryExecutor): Promise<void> {
  if (transaction.dialect !== 'postgres') return;
  const zatenKurulu = await postgresRlsDurumu(transaction);
  for (const table of POSTGRES_RLS_TABLES) {
    // Zaten dogru durumda olan tablo icin DDL uretilmez: her acilista
    // `ACCESS EXCLUSIVE` kilit almanin tek sonucu canli trafikle cakismaktir.
    // Yeni eklenen tablolar bu kumede olmadigi icin normal sekilde kurulur.
    if (zatenKurulu.has(table)) continue;
    const orphan = await transaction.get<{ count: string | number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE organization_id IS NULL`);
    if (Number(orphan?.count || 0) > 0) {
      throw new Error(`Cannot enable forced RLS on ${table}: rows without organization_id require an explicit migration.`);
    }
    await transaction.run(`ALTER TABLE ${table} ALTER COLUMN organization_id SET NOT NULL`);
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

async function suspendPostgresRlsForMigration(transaction: QueryExecutor): Promise<void> {
  if (transaction.dialect !== 'postgres') return;
  /**
   * SUSPANSIYON YALNIZCA ESKI VERI TASINACAKSA GEREKLI.
   *
   * `migrateLegacyData` sadece `organization_id IS NULL` satirlarina dokunur.
   * `configurePostgresRls` o kolonu `NOT NULL` yaptigi icin, kurulumu tamamlanmis
   * bir tabloda boyle bir satir BULUNAMAZ — dolayisiyla RLS'i kaldirmanin hicbir
   * islevi kalmaz, yalnizca 54 tabloda `ACCESS EXCLUSIVE` kilit alir ve canli
   * trafikle kilitlenir (bkz. `postgresRlsDurumu` aciklamasi).
   *
   * `users`/`organizations`/`organization_members` zaten RLS'siz oldugu icin
   * kisisel organizasyon geri doldurmasi suspansiyon olmadan da calisir.
   */
  const zatenKurulu = await postgresRlsDurumu(transaction);
  for (const table of POSTGRES_RLS_TABLES) {
    if (zatenKurulu.has(table)) continue;
    await transaction.run(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    await transaction.run(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
  }
}

export async function initializeSchema(): Promise<void> {
  // Katalog onbellegi her kurulumda tazelenir.
  indeksOnbelleginiSifirla();
  let uygulananGocler: number[] = [];
  if (database.dialect === 'sqlite') {
    await database.run('PRAGMA foreign_keys = ON');
    await database.run('PRAGMA busy_timeout = 5000');
    if (process.env.DB_PATH !== ':memory:') await database.run('PRAGMA journal_mode = WAL');
  }
  await database.transaction(async (transaction) => {
    if (transaction.dialect === 'postgres') {
      await transaction.run(
        "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))",
        [SCHEMA_MIGRATION_LOCK]
      );
    }
    await createCoreTables(transaction);
    await createSaasTables(transaction);
    await suspendPostgresRlsForMigration(transaction);
    await migrateLegacyData(transaction);
    await configurePostgresRls(transaction);

    /**
     * SURUMLU GOCLER — temel semadan SONRA (YAPILACAK P2, ADR-015 sonrasi).
     *
     * Yukarisi "temel"dir: her aciliste calisan, idempotent `CREATE TABLE IF
     * NOT EXISTS` kurulumu. Buradan itibaren her sema degisikligi numarali ve
     * BIR KEZ uygulanan bir gocctur; ne zaman, hangi surumle geldigi
     * `schema_migrations` tablosunda kayitlidir.
     *
     * Ayni advisory kilidin ALTINDA calisir: iki uygulama/worker kopyasi ayni
     * anda acilirsa ayni goc iki kez calismaz.
     *
     * YENI SEMA DEGISIKLIGI YUKARIYA EKLENMEZ; `src/lib/migrations.ts` icine
     * eklenir. Gerekce o dosyanin basinda yazili.
     */
    uygulananGocler = await applyPendingMigrations(transaction);
  });
  logger.info('SaaS veritabanı şeması hazır.', {
    dialect: database.dialect,
    migrationsApplied: uygulananGocler.length,
    registry: migrationRegistryFingerprint()
  });
}
