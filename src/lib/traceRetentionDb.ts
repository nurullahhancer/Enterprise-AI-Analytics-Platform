import { database } from './database';
import { databaseReady } from './db';
import { recordObservation } from './metrics';

export interface TraceRetentionPolicyResult {
  organizationId: string;
  retentionDays: number;
  deleted: number;
}

/**
 * P2.2 kalan riski: analysis_trace_events tablosu için retention.
 *
 * İz olayları sorgu/plan/hesap bağlamı taşıdığı için süresiz birikmesi hem
 * depolama maliyeti hem de veri minimize etme ilkesine aykırıdır. Politika
 * environment ile yapılandırılır; varsayılan 90 gündür ve güvenli alt/üst
 * sınırlarla bağlanır (7–3650). Değer uydurulmaz: geçersiz env değeri
 * varsayılana düşer, negatif/sıfır "hepsini sil" davranışına izin verilmez.
 */
export function traceRetentionDays(): number {
  const value = Number(process.env.TRACE_RETENTION_DAYS);
  return Number.isFinite(value) && value > 0 ? Math.min(3_650, Math.max(7, Math.floor(value))) : 90;
}

export async function applyTraceRetentionPolicy(scope: string, retentionDays = traceRetentionDays()): Promise<TraceRetentionPolicyResult> {
  await databaseReady;
  const days = Math.min(3_650, Math.max(7, Math.floor(retentionDays)));
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
  return database.tenantTransaction(scope, async (transaction) => {
    // SQLite CURRENT_TIMESTAMP biçimi boşluklu ve Z'sizdir; ISO metniyle
    // doğrudan karşılaştırma satırları sessizce dışarıda bırakır (aynı hata
    // tenantCostDb'de aylık pencerede düzeltilmişti).
    const cutoff = transaction.dialect === 'sqlite' ? cutoffIso.replace('T', ' ').replace('Z', '') : cutoffIso;
    const result = await transaction.run(
      'DELETE FROM analysis_trace_events WHERE organization_id = ? AND created_at < ?',
      [scope, cutoff]
    );
    if (result.changes > 0) recordObservation('trace_retention_deleted', result.changes);
    return { organizationId: scope, retentionDays: days, deleted: result.changes };
  });
}

/**
 * Tüm organizasyonlar için politikayı uygular. PostgreSQL business tabloları
 * FORCE RLS altında olduğu gibi, organizasyon dizini kiracı-dışı tek tablodan
 * okunur ve her silme kendi kiracı işlemi içinde yapılır; zamanlayıcı kiracı
 * izolasyonunu asla atlamaz.
 */
export async function applyTraceRetentionToAllOrganizations(retentionDays = traceRetentionDays()): Promise<TraceRetentionPolicyResult[]> {
  await databaseReady;
  const organizations = await database.all<{ id: string }>('SELECT id FROM saas_organizations');
  const results: TraceRetentionPolicyResult[] = [];
  for (const organization of organizations) {
    try {
      results.push(await applyTraceRetentionPolicy(organization.id, retentionDays));
    } catch {
      // Tek kiracıdaki hata diğer kiracıların temizliğini engellemez.
    }
  }
  return results;
}
