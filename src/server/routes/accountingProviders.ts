import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest, requireRoles } from '../index';
import {
  addAuditLog,
  addNotification,
  createConnection,
  listConnections,
  StorageQuotaError
} from '../../lib/db';
import {
  replaceConnectionConfigIfIdle,
  updateConnectionSchedule
} from '../../lib/connectorSyncDb';
import {
  createConnectorOAuthState,
  consumeConnectorOAuthState
} from '../../lib/connectorOAuthDb';
import {
  decryptConnectorConfig,
  encryptConnectorConfig,
  isConnectorEncryptionConfigured
} from '../../lib/secrets';
import logger from '../../lib/logger';
import {
  createParasutConnector,
  getParasutEnvReadiness,
  ParasutConnectorError,
  ParasutSyncConfig,
  parseParasutSyncConfig
} from '../connectors/parasut';
import {
  createXeroConnector,
  getXeroEnvReadiness,
  parseXeroSyncConfig,
  XeroConnectorError,
  XeroSyncConfig
} from '../connectors/xero';
import { synchronizeConnector } from '../connectors/sync';
import { accountingProviderRegistry } from '../accounting/providerRegistry';

const router = Router();
export const accountingProviderCallbackRouter = Router();

const PARASUT_SYNC_INTERVAL_MINUTES = 24 * 60;
const XERO_SYNC_INTERVAL_MINUTES = 15;
const COMPANY_ID = /^\d{1,30}$/;

function safeCompanyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const companyId = value.trim();
  return COMPANY_ID.test(companyId) && !/^0+$/.test(companyId) ? companyId : null;
}

function appRedirect(provider: 'parasut' | 'xero', status: 'success' | 'error', code?: string): string {
  const configured = process.env.APP_URL?.trim();
  const configuredPort = Number(process.env.PORT || 3010);
  const fallback = `http://localhost:${Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65_535 ? configuredPort : 3010}`;
  let target: URL;
  try {
    target = new URL(configured || fallback);
  } catch {
    target = new URL(fallback);
  }
  target.searchParams.set('accounting_oauth', status);
  target.searchParams.set('accounting_provider', provider);
  if (code && /^[a-z0-9_-]{2,50}$/.test(code)) target.searchParams.set('accounting_code', code);
  return target.toString();
}

function redirectError(res: Response, provider: 'parasut' | 'xero', code: string): void {
  res.redirect(303, appRedirect(provider, 'error', code));
}

function publicParasutConnection(connection: Record<string, unknown>, config: ParasutSyncConfig) {
  return {
    id: Number(connection.id),
    provider: 'parasut',
    name: String(connection.name || 'Paraşüt'),
    companyId: config.companyId,
    companyName: config.companyName,
    accountId: config.companyId,
    accountName: config.companyName,
    scheduleEnabled: Boolean(connection.schedule_enabled),
    scheduleIntervalMinutes: Number(connection.schedule_interval_minutes || PARASUT_SYNC_INTERVAL_MINUTES),
    nextSyncAt: connection.next_sync_at ?? null,
    lastSyncedAt: connection.last_synced_at ?? null,
    lastSyncStatus: connection.last_sync_status ?? null,
    lastSyncError: connection.last_sync_error ?? null,
    createdAt: connection.created_at ?? null
  };
}

function publicXeroConnection(connection: Record<string, unknown>, config: XeroSyncConfig) {
  return {
    id: Number(connection.id),
    provider: 'xero',
    name: String(connection.name || 'Xero'),
    companyId: config.tenantId,
    companyName: config.tenantName,
    accountId: config.tenantId,
    accountName: config.tenantName,
    scheduleEnabled: Boolean(connection.schedule_enabled),
    scheduleIntervalMinutes: Number(connection.schedule_interval_minutes || XERO_SYNC_INTERVAL_MINUTES),
    nextSyncAt: connection.next_sync_at ?? null,
    lastSyncedAt: connection.last_synced_at ?? null,
    lastSyncStatus: connection.last_sync_status ?? null,
    lastSyncError: connection.last_sync_error ?? null,
    createdAt: connection.created_at ?? null
  };
}

async function parasutConnections(organizationId: string): Promise<Array<ReturnType<typeof publicParasutConnection>>> {
  const connections = await listConnections(organizationId);
  const output: Array<ReturnType<typeof publicParasutConnection>> = [];
  for (const connection of connections) {
    if (connection.type !== 'parasut') continue;
    try {
      const config = parseParasutSyncConfig(JSON.parse(decryptConnectorConfig(connection.config)));
      output.push(publicParasutConnection(connection, config));
    } catch {
      // Şifresi çözülemeyen bağlantıdan token/firma bilgisi sızdırılmaz. Kayıt
      // genel Veri Bağlantıları ekranında yeniden oluşturulabilir olarak kalır.
      logger.warn('Paraşüt bağlantı özeti çözülemedi.', {
        organizationId,
        connectionId: connection.id
      });
    }
  }
  return output;
}

async function xeroConnections(organizationId: string): Promise<Array<ReturnType<typeof publicXeroConnection>>> {
  const connections = await listConnections(organizationId);
  const output: Array<ReturnType<typeof publicXeroConnection>> = [];
  for (const connection of connections) {
    if (connection.type !== 'xero') continue;
    try {
      const config = parseXeroSyncConfig(JSON.parse(decryptConnectorConfig(connection.config)));
      output.push(publicXeroConnection(connection, config));
    } catch {
      logger.warn('Xero bağlantı özeti çözülemedi.', {
        organizationId,
        connectionId: connection.id
      });
    }
  }
  return output;
}

router.get('/providers', (_req: AuthenticatedRequest, res: Response) => {
  res.json({ providers: accountingProviderRegistry() });
});

router.get('/provider-connections', async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const organizationId = req.organization!.organization_id;
    const [parasut, xero] = await Promise.all([
      parasutConnections(organizationId),
      xeroConnections(organizationId)
    ]);
    res.json({ items: [...parasut, ...xero] });
  } catch (error) {
    next(error);
  }
});

router.post('/providers/parasut/authorize', requireRoles('admin'), async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const companyId = safeCompanyId(req.body?.companyId);
    if (!companyId) {
      return res.status(400).json({
        error: { code: 'PARASUT_COMPANY_ID_INVALID', message: 'Paraşüt firma numarası pozitif bir sayı olmalıdır.' }
      });
    }
    const readiness = getParasutEnvReadiness();
    if (!readiness.ready || !isConnectorEncryptionConfigured()) {
      return res.status(503).json({
        error: {
          code: 'PARASUT_CONFIGURATION_REQUIRED',
          message: 'Paraşüt bağlantısı için sunucu OAuth ve şifreleme ayarları henüz tamamlanmadı.'
        }
      });
    }
    const organizationId = req.organization!.organization_id;
    const state = await createConnectorOAuthState({
      organizationId,
      email: req.user!.email,
      provider: 'parasut',
      requestedCompanyId: companyId
    });
    const authorizationUrl = createParasutConnector().buildAuthorizationUrl(state);
    res.json({ authorizationUrl });
  } catch (error) {
    if (error instanceof ParasutConnectorError) {
      return res.status(error.code === 'PARASUT_CONFIG_INVALID' ? 503 : error.status).json({
        error: { code: error.code, message: error.message }
      });
    }
    next(error);
  }
});

router.post('/providers/xero/authorize', requireRoles('admin'), async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const readiness = getXeroEnvReadiness();
    if (!readiness.ready || !isConnectorEncryptionConfigured()) {
      return res.status(503).json({
        error: {
          code: 'XERO_CONFIGURATION_REQUIRED',
          message: 'Xero bağlantısı için sunucu OAuth ve şifreleme ayarları henüz tamamlanmadı.'
        }
      });
    }
    const state = await createConnectorOAuthState({
      organizationId: req.organization!.organization_id,
      email: req.user!.email,
      provider: 'xero'
    });
    res.json({ authorizationUrl: createXeroConnector().buildAuthorizationUrl(state) });
  } catch (error) {
    if (error instanceof XeroConnectorError) {
      return res.status(error.code === 'XERO_CONFIG_INVALID' ? 503 : error.status).json({
        error: { code: error.code, message: error.message }
      });
    }
    next(error);
  }
});

/**
 * Paraşüt bu endpoint'e kullanıcı tarayıcısını yönlendirir; uygulama oturum
 * çerezi callback'te garanti değildir. Yetki kararı tek kullanımlık, tenant'a
 * bağlı state kaydıyla verilir. Query'deki code hiçbir log/audit kaydına girmez.
 */
accountingProviderCallbackRouter.get('/parasut/callback', async (req, res) => {
  const stateValue = typeof req.query.state === 'string' ? req.query.state : '';
  const consumed = await consumeConnectorOAuthState(stateValue, 'parasut').catch((error) => {
    logger.error('Paraşüt OAuth state tüketilemedi.', { error });
    return null;
  });
  if (!consumed) return redirectError(res, 'parasut', 'invalid_state');
  if (typeof req.query.error === 'string') return redirectError(res, 'parasut', 'access_denied');
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  if (!code || code.length > 2_000 || !consumed.requestedCompanyId) {
    return redirectError(res, 'parasut', 'invalid_callback');
  }

  try {
    if (!isConnectorEncryptionConfigured() || !getParasutEnvReadiness().ready) {
      return redirectError(res, 'parasut', 'server_configuration');
    }
    const connector = createParasutConnector();
    const tokens = await connector.exchangeAuthorizationCode(code);
    const company = await connector.verifyCompanyAccess({
      companyId: consumed.requestedCompanyId,
      accessToken: tokens.accessToken
    });
    const config: ParasutSyncConfig = {
      provider: 'parasut',
      companyId: company.id,
      companyName: company.name,
      ...tokens
    };
    const encrypted = encryptConnectorConfig(JSON.stringify(config));
    const existing = (await parasutConnections(consumed.organizationId))
      .find((connection) => connection.companyId === company.id);

    let connectionId: number;
    let reauthorized = false;
    if (existing) {
      const updated = await replaceConnectionConfigIfIdle(
        consumed.organizationId,
        existing.id,
        encrypted
      );
      if (!updated) return redirectError(res, 'parasut', 'sync_in_progress');
      connectionId = existing.id;
      reauthorized = true;
    } else {
      connectionId = await createConnection(
        consumed.organizationId,
        'parasut',
        company.name ? `Paraşüt — ${company.name}` : `Paraşüt — ${company.id}`,
        encrypted,
        consumed.email
      );
    }

    const scheduled = await updateConnectionSchedule(
      consumed.organizationId,
      connectionId,
      true,
      PARASUT_SYNC_INTERVAL_MINUTES
    );
    if (!scheduled) throw new Error('PARASUT_SCHEDULE_NOT_PERSISTED');

    await Promise.allSettled([
      addAuditLog(
        consumed.organizationId,
        reauthorized ? 'Accounting Provider Reauthorized' : 'Accounting Provider Connected',
        `Paraşüt OAuth bağlantısı ${reauthorized ? 'yeniden yetkilendirildi' : 'oluşturuldu'}: firma ${company.id}.`,
        req.ip,
        consumed.email
      ),
      addNotification(
        consumed.organizationId,
        'Paraşüt Bağlantısı Hazır',
        `${company.name || `Firma ${company.id}`} her gün otomatik yenilenecek. İlk veri çekimi başlatıldı.`,
        consumed.email
      )
    ]);

    res.redirect(303, appRedirect('parasut', 'success', reauthorized ? 'reauthorized' : 'connected'));
    setImmediate(() => {
      void synchronizeConnector({
        organizationId: consumed.organizationId,
        connectionId,
        actorEmail: consumed.email,
        trigger: 'manual',
        ipAddress: 'oauth-callback'
      }).catch((error) => {
        logger.warn('Paraşüt ilk eşitlemesi tamamlanamadı.', {
          organizationId: consumed.organizationId,
          connectionId,
          code: error instanceof Error && 'code' in error ? String(error.code) : 'PARASUT_INITIAL_SYNC_FAILED'
        });
      });
    });
  } catch (error) {
    if (error instanceof StorageQuotaError) return redirectError(res, 'parasut', 'connector_quota');
    if (error instanceof ParasutConnectorError) {
      const codeByError: Record<string, string> = {
        PARASUT_COMPANY_NOT_AUTHORIZED: 'company_not_authorized',
        PARASUT_OAUTH_FAILED: 'token_exchange_failed',
        PARASUT_UNAUTHORIZED: 'token_exchange_failed',
        PARASUT_FORBIDDEN: 'access_denied'
      };
      return redirectError(res, 'parasut', codeByError[error.code] || 'provider_unavailable');
    }
    logger.error('Paraşüt OAuth callback tamamlanamadı.', {
      organizationId: consumed.organizationId,
      error
    });
    return redirectError(res, 'parasut', 'connection_failed');
  }
});

/** Xero callback'i de oturum çerezine değil, tek kullanımlık tenant state'ine güvenir. */
accountingProviderCallbackRouter.get('/xero/callback', async (req, res) => {
  const stateValue = typeof req.query.state === 'string' ? req.query.state : '';
  const consumed = await consumeConnectorOAuthState(stateValue, 'xero').catch((error) => {
    logger.error('Xero OAuth state tüketilemedi.', { error });
    return null;
  });
  if (!consumed) return redirectError(res, 'xero', 'invalid_state');
  if (typeof req.query.error === 'string') return redirectError(res, 'xero', 'access_denied');
  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  if (!code || code.length > 2_000) return redirectError(res, 'xero', 'invalid_callback');

  try {
    if (!isConnectorEncryptionConfigured() || !getXeroEnvReadiness().ready) {
      return redirectError(res, 'xero', 'server_configuration');
    }
    const connector = createXeroConnector();
    const tokens = await connector.exchangeAuthorizationCode(code);
    const tenant = await connector.requireSingleTenant(tokens.accessToken);
    const config: XeroSyncConfig = {
      provider: 'xero',
      tenantId: tenant.tenantId,
      tenantName: tenant.tenantName,
      connectionId: tenant.connectionId,
      ...tokens
    };
    const encrypted = encryptConnectorConfig(JSON.stringify(config));
    const existing = (await xeroConnections(consumed.organizationId))
      .find((connection) => connection.companyId === tenant.tenantId);

    let connectionId: number;
    let reauthorized = false;
    if (existing) {
      const updated = await replaceConnectionConfigIfIdle(
        consumed.organizationId,
        existing.id,
        encrypted
      );
      if (!updated) return redirectError(res, 'xero', 'sync_in_progress');
      connectionId = existing.id;
      reauthorized = true;
    } else {
      connectionId = await createConnection(
        consumed.organizationId,
        'xero',
        `Xero — ${tenant.tenantName}`,
        encrypted,
        consumed.email
      );
    }

    const scheduled = await updateConnectionSchedule(
      consumed.organizationId,
      connectionId,
      true,
      XERO_SYNC_INTERVAL_MINUTES
    );
    if (!scheduled) throw new Error('XERO_SCHEDULE_NOT_PERSISTED');

    await Promise.allSettled([
      addAuditLog(
        consumed.organizationId,
        reauthorized ? 'Accounting Provider Reauthorized' : 'Accounting Provider Connected',
        `Xero OAuth bağlantısı ${reauthorized ? 'yeniden yetkilendirildi' : 'oluşturuldu'}: tenant ${tenant.tenantId}.`,
        req.ip,
        consumed.email
      ),
      addNotification(
        consumed.organizationId,
        'Xero Bağlantısı Hazır',
        `${tenant.tenantName} 15 dakikada bir otomatik yenilenecek. İlk veri çekimi başlatıldı.`,
        consumed.email
      )
    ]);

    res.redirect(303, appRedirect('xero', 'success', reauthorized ? 'reauthorized' : 'connected'));
    setImmediate(() => {
      void synchronizeConnector({
        organizationId: consumed.organizationId,
        connectionId,
        actorEmail: consumed.email,
        trigger: 'manual',
        ipAddress: 'oauth-callback'
      }).catch((error) => {
        logger.warn('Xero ilk eşitlemesi tamamlanamadı.', {
          organizationId: consumed.organizationId,
          connectionId,
          code: error instanceof Error && 'code' in error ? String(error.code) : 'XERO_INITIAL_SYNC_FAILED'
        });
      });
    });
  } catch (error) {
    if (error instanceof StorageQuotaError) return redirectError(res, 'xero', 'connector_quota');
    if (error instanceof XeroConnectorError) {
      const codeByError: Record<string, string> = {
        XERO_TENANT_NOT_AUTHORIZED: 'company_not_authorized',
        XERO_TENANT_SELECTION_REQUIRED: 'tenant_selection_required',
        XERO_OAUTH_FAILED: 'token_exchange_failed',
        XERO_UNAUTHORIZED: 'token_exchange_failed',
        XERO_FORBIDDEN: 'access_denied'
      };
      return redirectError(res, 'xero', codeByError[error.code] || 'provider_unavailable');
    }
    logger.error('Xero OAuth callback tamamlanamadı.', {
      organizationId: consumed.organizationId,
      error
    });
    return redirectError(res, 'xero', 'connection_failed');
  }
});

export default router;
