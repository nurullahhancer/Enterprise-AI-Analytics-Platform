import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady, resolveOrganizationScope } from './db';
import { DatabaseTimestamp, isAfter } from './dbTime';

const STATE_TTL_MS = 10 * 60_000;
const ORGANIZATION_ID = /^[A-Za-z0-9_-]{8,80}$/;
const PROVIDER_ID = /^[a-z0-9_-]{2,40}$/;

interface StoredOAuthState {
  state_hash: string;
  organization_id: string;
  email: string;
  provider: string;
  requested_company_id: string | null;
  expires_at: DatabaseTimestamp;
}

export interface ConsumedConnectorOAuthState {
  organizationId: string;
  email: string;
  provider: string;
  requestedCompanyId: string | null;
}

function stateHash(state: string): string {
  return crypto.createHash('sha256').update(state, 'utf8').digest('hex');
}

function stateOrganizationId(state: string): string | null {
  if (typeof state !== 'string' || state.length > 200) return null;
  const separator = state.indexOf('.');
  if (separator <= 0) return null;
  const organizationId = state.slice(0, separator);
  const nonce = state.slice(separator + 1);
  return ORGANIZATION_ID.test(organizationId) && /^[A-Za-z0-9_-]{40,80}$/.test(nonce)
    ? organizationId
    : null;
}

/**
 * OAuth `state` değeri kiracı kimliğini yalnız yönlendirme için taşır; güven
 * kararı bu değere göre verilmez. Tam değerin SHA-256 özeti tenant-RLS altında
 * saklanır ve callback'te atomik olarak tek kez tüketilir. Böylece callback
 * oturum çerezi taşımayan mobil/tarayıcı akışında da çalışır; başka bir kiracı
 * veya tekrar oynatılan callback bağlantı oluşturamaz.
 */
export async function createConnectorOAuthState(input: {
  organizationId: string;
  email: string;
  provider: string;
  requestedCompanyId?: string | null;
  now?: Date;
}): Promise<string> {
  await databaseReady;
  const organizationId = await resolveOrganizationScope(input.organizationId);
  const provider = input.provider.trim().toLowerCase();
  if (!PROVIDER_ID.test(provider)) throw new Error('OAuth sağlayıcı kimliği geçersiz.');
  const requestedCompanyId = input.requestedCompanyId?.trim() || null;
  if (requestedCompanyId && !/^\d{1,30}$/.test(requestedCompanyId)) {
    throw new Error('Muhasebe şirket numarası geçersiz.');
  }

  const state = `${organizationId}.${crypto.randomBytes(32).toString('base64url')}`;
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + STATE_TTL_MS).toISOString();
  await database.tenantTransaction(organizationId, async (transaction) => {
    // Süresi dolmuş state kayıtları sır taşımaz ama gereksiz büyümemelidir.
    await transaction.run(
      'DELETE FROM connector_oauth_states WHERE organization_id = ? AND expires_at <= ?',
      [organizationId, now.toISOString()]
    );
    await transaction.run(
      `INSERT INTO connector_oauth_states
       (state_hash, organization_id, email, provider, requested_company_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [stateHash(state), organizationId, input.email.trim().toLowerCase(), provider, requestedCompanyId, expiresAt]
    );
  });
  return state;
}

/** Callback state'ini tenant transaction içinde tek kullanımlık tüketir. */
export async function consumeConnectorOAuthState(
  state: string,
  expectedProvider: string,
  now = new Date()
): Promise<ConsumedConnectorOAuthState | null> {
  await databaseReady;
  const organizationId = stateOrganizationId(state);
  const provider = expectedProvider.trim().toLowerCase();
  if (!organizationId || !PROVIDER_ID.test(provider)) return null;

  return database.tenantTransaction(organizationId, async (transaction) => {
    const hash = stateHash(state);
    const stored = await transaction.get<StoredOAuthState>(
      `SELECT state_hash, organization_id, email, provider, requested_company_id, expires_at
       FROM connector_oauth_states
       WHERE state_hash = ? AND organization_id = ? AND provider = ?`,
      [hash, organizationId, provider]
    );
    if (!stored) return null;

    // Önce sil: süresi dolmuş state de, geçerli state de yeniden oynatılamaz.
    const deleted = await transaction.run(
      'DELETE FROM connector_oauth_states WHERE state_hash = ? AND organization_id = ? AND provider = ?',
      [hash, organizationId, provider]
    );
    if (deleted.changes !== 1 || !isAfter(stored.expires_at, now.getTime())) return null;
    return {
      organizationId: stored.organization_id,
      email: stored.email,
      provider: stored.provider,
      requestedCompanyId: stored.requested_company_id
    };
  });
}
