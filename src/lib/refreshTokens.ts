import crypto from 'node:crypto';
import { database } from './database';
import { createOpaqueToken, hashOpaqueToken } from './securityTokens';

const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;

export interface IssuedRefreshToken {
  token: string;
  expiresAt: string;
}

function tokenId(): string {
  return `refresh_${crypto.randomBytes(18).toString('base64url')}`;
}

export async function issueRefreshToken(email: string): Promise<IssuedRefreshToken> {
  const generated = createOpaqueToken();
  const expiresAt = new Date(Date.now() + REFRESH_TTL_MS).toISOString();
  await database.run(
    `INSERT INTO auth_refresh_tokens (id, email, family_id, token_hash, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    [tokenId(), email, crypto.randomUUID(), generated.hash, expiresAt]
  );
  return { token: generated.token, expiresAt };
}

/**
 * Tüketilmiş bir token'ın "iyi niyetli tekrar" sayılacağı süre.
 *
 * İki sekme aynı anda yenileme yaparsa ya da yanıt ağda kaybolup istemci eski
 * token'la tekrar denerse, katı bir "tüketilmiş token = hırsızlık" kuralı
 * kullanıcıyı hiçbir saldırı olmadan tüm cihazlardan atar. Bu pencere içinde
 * ve **ardıl token hâlâ geçerliyse** olay yeniden kullanım sayılmaz.
 *
 * Pencere kasıtlı olarak kısa: gerçek bir hırsız çalınan token'ı saniyeler
 * içinde değil, genelde çok sonra kullanır ve o durumda aile yine kapanır.
 */
function reuseGraceMs(): number {
  const configured = Number(process.env.REFRESH_REUSE_GRACE_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 30_000;
}

function databaseTimestampMs(value: string): number {
  // SQLite CURRENT_TIMESTAMP uses `YYYY-MM-DD HH:mm:ss` in UTC but JavaScript
  // interprets that timezone-less shape as local time. PostgreSQL/ISO values
  // that already include a timezone must be left untouched.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  return new Date(normalized).getTime();
}

export async function rotateRefreshToken(token: string): Promise<
  | { status: 'rotated'; email: string; tokenVersion: number; refresh: IssuedRefreshToken }
  | { status: 'invalid' | 'reuse' | 'raced' }
> {
  const tokenHash = hashOpaqueToken(token);
  return database.transaction(async (transaction) => {
    const current = await transaction.get<{
      id: string; email: string; family_id: string; expires_at: string;
      consumed_at: string | null; revoked_at: string | null; replaced_by: string | null;
    }>('SELECT id, email, family_id, expires_at, consumed_at, revoked_at, replaced_by FROM auth_refresh_tokens WHERE token_hash = ?', [tokenHash]);
    if (!current || current.revoked_at || new Date(current.expires_at).getTime() <= Date.now()) return { status: 'invalid' };
    if (current.consumed_at) {
      // Yarış durumu mu, gerçek yeniden kullanım mı? Ardıl token hâlâ
      // yaşıyorsa ve tüketim çok yeniyse bu bir eşzamanlılık yarışıdır.
      const consumedAgo = Date.now() - databaseTimestampMs(current.consumed_at);
      const successor = current.replaced_by
        ? await transaction.get<{ revoked_at: string | null; consumed_at: string | null; expires_at: string }>(
            'SELECT revoked_at, consumed_at, expires_at FROM auth_refresh_tokens WHERE id = ?',
            [current.replaced_by]
          )
        : null;
      const successorAlive = Boolean(
        successor && !successor.revoked_at && new Date(successor.expires_at).getTime() > Date.now()
      );

      if (consumedAgo >= 0 && consumedAgo <= reuseGraceMs() && successorAlive) {
        // Aileyi kapatmıyoruz; çağıran taraf istemciye "tekrar dene" der.
        return { status: 'raced' };
      }

      await transaction.run('UPDATE auth_refresh_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE family_id = ? AND revoked_at IS NULL', [current.family_id]);
      await transaction.run('UPDATE users SET token_version = token_version + 1 WHERE email = ?', [current.email]);
      return { status: 'reuse' };
    }

    const generated = createOpaqueToken();
    const replacementId = tokenId();
    const expiresAt = new Date(Date.now() + REFRESH_TTL_MS).toISOString();
    const consumed = await transaction.run(
      `UPDATE auth_refresh_tokens SET consumed_at = CURRENT_TIMESTAMP, replaced_by = ?
       WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
      [replacementId, current.id]
    );
    if (!consumed.changes) {
      await transaction.run('UPDATE auth_refresh_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE family_id = ? AND revoked_at IS NULL', [current.family_id]);
      await transaction.run('UPDATE users SET token_version = token_version + 1 WHERE email = ?', [current.email]);
      return { status: 'reuse' };
    }
    await transaction.run(
      `INSERT INTO auth_refresh_tokens (id, email, family_id, token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [replacementId, current.email, current.family_id, generated.hash, expiresAt]
    );
    const user = await transaction.get<{ token_version: number }>('SELECT token_version FROM users WHERE email = ?', [current.email]);
    if (!user) return { status: 'invalid' };
    return { status: 'rotated', email: current.email, tokenVersion: Number(user.token_version), refresh: { token: generated.token, expiresAt } };
  });
}

export async function revokeRefreshTokensForUser(email: string): Promise<void> {
  await database.run(
    'UPDATE auth_refresh_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE email = ? AND revoked_at IS NULL',
    [email]
  );
}

/**
 * Yalnızca verilen token'ın ait olduğu oturum zincirini (aileyi) kapatır.
 *
 * `family_id` şeması cihaz başına ayrı bir zincir tutmak için var, ama çıkış
 * bu ayrımı hiç kullanmıyordu: telefondan çıkan kullanıcının masaüstü oturumu
 * da anında düşüyordu. Tek cihazdan çıkmak yalnızca o cihazı kapatmalı;
 * "tüm cihazlardan çık" ayrı ve açık bir eylemdir.
 *
 * Token tanınmazsa hiçbir şey yapmaz — çıkış her hâlükârda başarılı sayılır,
 * çünkü çerez zaten silinir.
 */
export async function revokeRefreshTokenFamily(token: string): Promise<boolean> {
  const tokenHash = hashOpaqueToken(token);
  return database.transaction(async (transaction) => {
    const current = await transaction.get<{ family_id: string }>(
      'SELECT family_id FROM auth_refresh_tokens WHERE token_hash = ?',
      [tokenHash]
    );
    if (!current) return false;
    await transaction.run(
      'UPDATE auth_refresh_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE family_id = ? AND revoked_at IS NULL',
      [current.family_id]
    );
    return true;
  });
}
