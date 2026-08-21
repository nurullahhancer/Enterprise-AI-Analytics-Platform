import { beforeAll, describe, expect, it } from 'vitest';
import { database } from './database';
import { databaseReady } from './db';
import { initializeSchema, personalOrganizationId } from './schema';

/**
 * Bu testler önceden yalnızca SQLite'ta çalışabiliyordu: şema denetimi için
 * `PRAGMA` kullanıyor, eski (organization_id boş) satırları da doğrudan
 * ekliyorlardı. PostgreSQL'de `PRAGMA` sözdizimi hatası veriyor, zorunlu RLS
 * de o eklemeyi reddediyordu — yani üretimde kullanılan dialect'te göç
 * (migration) yolu HİÇ test edilmiyordu. Oysa göç, sistemin en riskli kodu.
 *
 * Aşağıdaki yardımcılar denetimi dialect'e göre yapar; eski satır kurulumu da
 * göçün kendi yaptığını taklit eder: RLS geçici olarak askıya alınır, satır
 * eklenir, `initializeSchema()` sonrasında RLS yeniden zorunlu hâle gelir.
 */
const isPostgres = () => database.dialect === 'postgres';

async function columnNames(table: string): Promise<string[]> {
  if (isPostgres()) {
    const rows = await database.all<{ name: string }>(
      'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?',
      [table]
    );
    return rows.map((row) => row.name);
  }
  const rows = await database.all<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.map((row) => row.name);
}

async function indexNames(table: string): Promise<string[]> {
  if (isPostgres()) {
    const rows = await database.all<{ name: string }>(
      'SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ?',
      [table]
    );
    return rows.map((row) => row.name);
  }
  const rows = await database.all<{ name: string }>(`PRAGMA index_list(${table})`);
  return rows.map((row) => row.name);
}

async function tableExists(table: string): Promise<boolean> {
  if (isPostgres()) {
    const row = await database.get<{ name: string }>(
      'SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?',
      [table]
    );
    return row?.name === table;
  }
  const row = await database.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [table]
  );
  return row?.name === table;
}

/** Eski (RLS öncesi) bir veritabanının hâlini taklit eder. */
async function withRlsSuspended<T>(table: string, work: () => Promise<T>): Promise<T> {
  if (!isPostgres()) return work();
  await database.run(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
  await database.run(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
  await database.run(`ALTER TABLE ${table} ALTER COLUMN organization_id DROP NOT NULL`);
  try {
    return await work();
  } finally {
    // `initializeSchema()` RLS'i geri açar; yine de test yarıda kalırsa
    // veritabanı korumasız kalmasın diye burada da geri alınır.
    await database.run(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`).catch(() => undefined);
    await database.run(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`).catch(() => undefined);
  }
}

describe('transactional schema migration', () => {
  beforeAll(async () => {
    await databaseReady;
  });

  it('is idempotent and installs connector sync lease storage', async () => {
    await expect(initializeSchema()).resolves.toBeUndefined();

    expect(await columnNames('user_connections')).toEqual(expect.arrayContaining([
      'sync_lease_id',
      'sync_lease_expires_at'
    ]));
    expect(await columnNames('organization_notification_settings')).toEqual(expect.arrayContaining([
      'organization_id', 'email_enabled', 'events_json'
    ]));
    expect(await columnNames('dashboard_preferences')).toEqual(expect.arrayContaining([
      'organization_id', 'email', 'widget_order_json', 'hidden_widgets_json'
    ]));
    expect(await columnNames('organization_data_policies')).toEqual(expect.arrayContaining([
      'organization_id', 'retention_enabled', 'retention_days', 'last_applied_at'
    ]));

    expect(await columnNames('user_documents')).toEqual(expect.arrayContaining([
      'embedding_model', 'indexed_at', 'index_error'
    ]));
    expect(await columnNames('document_chunks')).toEqual(expect.arrayContaining([
      'organization_id', 'document_id', 'chunk_index', 'content',
      'char_start', 'char_end', 'token_estimate', 'embedding_model', 'embedding_dim', 'embedding'
    ]));
    expect(await indexNames('document_chunks')).toContain('idx_document_chunks_document');
    expect(await indexNames('user_connections')).toContain('idx_connections_sync_lease');

    for (const table of ['user_usage_counters', 'organization_ai_settings', 'organization_ai_credit_wallet', 'usage_bonus_allocations', 'usage_threshold_events', 'ai_credit_purchases']) {
      expect(await tableExists(table)).toBe(true);
    }
  });

  it('backfills legacy business rows inside the schema migration', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const email = `legacy-schema-${suffix}@example.test`;
    await database.run(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES (?, 'Legacy Schema', 'unused-test-hash', 'analyst')`,
      [email]
    );
    await withRlsSuspended('user_connections', () => database.run(
      `INSERT INTO user_connections (organization_id, email, type, name, config)
       VALUES (NULL, ?, 'api', 'Legacy REST', 'legacy-test-config')`,
      [email]
    ));

    await initializeSchema();

    const organizationId = personalOrganizationId(email);
    // Göç sonrası satır kendi kiracısına bağlanmış olmalı; RLS zorunlu
    // olduğu için okuma da o kiracının bağlamında yapılır.
    const connection = isPostgres()
      ? await database.tenantTransaction(organizationId, (transaction) =>
          transaction.get<{ organization_id: string }>(
            'SELECT organization_id FROM user_connections WHERE email = ?',
            [email]
          ))
      : await database.get<{ organization_id: string }>(
          'SELECT organization_id FROM user_connections WHERE email = ?',
          [email]
        );
    expect(connection?.organization_id).toBe(organizationId);
  });

  it('zorunlu RLS göçten sonra yeniden etkin olur', async () => {
    if (!isPostgres()) return;
    const row = await database.get<{ forced: boolean; enabled: boolean }>(
      `SELECT relforcerowsecurity AS forced, relrowsecurity AS enabled
       FROM pg_class WHERE relname = 'user_connections'`
    );
    expect(row?.enabled).toBe(true);
    expect(row?.forced).toBe(true);
  });
});
