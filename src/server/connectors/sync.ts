import {
  addAuditLog,
  addNotification,
  listOrganizationAdminEmails,
  StorageQuotaError
} from '../../lib/db';
import {
  acquireConnectorSyncLease,
  finalizeConnectorSyncFailure,
  finalizeConnectorSyncSuccess,
  releaseConnectorSyncLease,
  replaceConnectionConfigWithLease,
  renewConnectorSyncLease
} from '../../lib/connectorSyncDb';
import logger from '../../lib/logger';
import { decryptConnectorConfig, encryptConnectorConfig } from '../../lib/secrets';
import { fetchPublicJson, fetchPublicJsonResponseWithOptions, fetchPublicJsonWithOptions } from '../../lib/safeFetch';
import { jsonValueToCsv, recordsToCsv } from '../datasets/normalize';
import { evaluateKpisForOrganization } from '../kpis/service';
import { queryPostgresAsCsv } from './postgres';
import { queryMySqlAsCsv } from './mysql';
import { queryMsSqlAsCsv } from './mssql';
import { fetchTrendyolOrdersAsCsv, TrendyolConnectorError } from './trendyol';
import { fetchTurkcellInvoicesAsCsv, TurkcellMuhasebeError } from './turkcellMuhasebe';
import { collectRestRecords, parseRestAuthConfig, RestAuthError } from './restAuth';
import {
  AccountingBindingError,
  parseAccountingBinding,
  transformSyncedContentToCanonical
} from '../accounting/connectorBinding';
import { parseCsv } from '../ml/parser';
import { refreshDatasetIntelligence } from '../intelligence/persist';
import { deliverBusinessAlert } from '../../lib/notificationChannels';
import { recordOperation } from '../../lib/metrics';
import { recordTenantCost } from '../../lib/tenantCostDb';
import { createParasutConnector, ParasutConnectorError } from './parasut';
import { createXeroConnector, XeroConnectorError } from './xero';

export type ConnectorSyncTrigger = 'manual' | 'scheduled';

export interface ConnectorSyncResult {
  connectionId: number;
  connectionName: string;
  dataset: { id: number; filename: string; rowCount: number; columnCount: number };
  startedAt: string;
  finishedAt: string;
}

export class ConnectorSynchronizationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number
  ) {
    super(message);
    this.name = 'ConnectorSynchronizationError';
  }
}

function synchronizationError(error: unknown): ConnectorSynchronizationError {
  if (error instanceof ConnectorSynchronizationError) return error;
  if (error instanceof StorageQuotaError) return new ConnectorSynchronizationError(error.code, error.message, 413);
  return new ConnectorSynchronizationError(
    'REST_INGEST_FAILED',
    'Veri kaynağı eşitlenirken beklenmeyen bir hata oluştu. Ayrıntılar sunucu kayıtlarına yazıldı.',
    502
  );
}

/**
 * Kullaniciya yalnizca BU DEPODA YAZILMIS hata mesajlarini gosterir; surucuden
 * gelen ham hatalar ic ag ayrintisi sizdirabileceginden genel mesaja dusulur.
 *
 * MySQL ve MS SQL onekleri sonradan eklendi: izin listesi yalnizca PostgreSQL
 * doneminden kalma `SQL ` kalibini tasiyordu ve `^SQL ` kalibi "MS SQL..." ile
 * baslayan metinleri TUTMUYOR. Sonuc olarak MS SQL konnektorunun kendi
 * acik mesajlari ("Bu MS SQL hostu sunucu izin listesinde degil.") kullaniciya
 * hic ulasmiyor, yerine genel "baglanti kurulamadi" cikiyordu — Logo/Netsis
 * kurulumunda teshis edilmesi gereken tam da o hatalar. Eklenen oneklerin
 * hepsi bu depoda yazilan metinlerdir; disaridan gelen hicbir metin eklenmedi.
 */
export function publicSourceMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  return /^(Geçerli bir REST|REST |Bu REST|Özel ağ|JSON |JSON kaynağı|JSON kökü|Bir veri hücresi|Bu PostgreSQL|PostgreSQL |Bu MySQL|MySQL |Bu MS SQL|MS SQL |SQL |SQL konnektörü)/.test(message)
    ? message.slice(0, 500)
    : fallback;
}

function connectorSourceLabel(type: string): string {
  if (type === 'postgresql') return 'PostgreSQL';
  if (type === 'mysql') return 'MySQL';
  if (type === 'mssql') return 'MS SQL Server';
  if (type === 'trendyol') return 'Trendyol';
  if (type === 'turkcell_muhasebe') return 'Turkcell e-Şirket Muhasebe';
  if (type === 'parasut') return 'Paraşüt';
  if (type === 'xero') return 'Xero';
  return 'REST';
}

/**
 * Otomatik muhasebe snapshot'ı ancak eksiksiz ve kayıpsızsa yayınlanır.
 * Dosya önizlemesinde kullanıcı reddedilen satırları görüp karar verebilir;
 * başında insan olmayan scheduler ise aynı kararı veremez. Bu nedenle sayfa
 * sınırı veya tek bir reddedilen kayıt bile önceki doğrulanmış snapshot'ı
 * koruyan açık bir hataya dönüşür.
 */
export function assertCompleteAccountingSnapshot(input: {
  truncated: boolean;
  rejectedCount: number;
}): void {
  if (input.truncated) {
    throw new ConnectorSynchronizationError(
      'ACCOUNTING_SOURCE_INCOMPLETE',
      'Muhasebe kaynağının tamamı sayfa/kayıt sınırı içinde alınamadı; eksik snapshot önceki tam veri setinin üzerine yazılmadı.',
      422
    );
  }
  if (input.rejectedCount > 0) {
    throw new ConnectorSynchronizationError(
      'ACCOUNTING_ROWS_REJECTED',
      `${input.rejectedCount} muhasebe kaydı doğrulamadan geçemedi; kısmi snapshot önceki tam veri setinin üzerine yazılmadı.`,
      422
    );
  }
}

async function secondaryEffects(tasks: Array<Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failed = results.filter((result) => result.status === 'rejected').length;
  if (failed > 0) logger.warn('Konnektör audit/bildirim yan etkisi tamamlanamadı.', { failed });
}

async function notifyOrganizationAdmins(
  organizationId: string,
  fallbackEmail: string,
  title: string,
  message: string
): Promise<void> {
  const admins = await listOrganizationAdminEmails(organizationId);
  const recipients = admins.length > 0 ? admins : [fallbackEmail];
  await Promise.all([...new Set(recipients)].map((email) => addNotification(organizationId, title, message, email)));
  const event = /yeniden|sağlıklı/i.test(title) ? 'connector_recovery' : 'connector_failure';
  await deliverBusinessAlert(organizationId, event, title, message);
}

export async function synchronizeConnector(options: {
  organizationId: string;
  connectionId: number;
  actorEmail: string;
  trigger: ConnectorSyncTrigger;
  ipAddress?: string;
  signal?: AbortSignal;
}): Promise<ConnectorSyncResult> {
  const { organizationId, connectionId, actorEmail, trigger } = options;
  const startedAt = new Date().toISOString();
  const operationStarted = performance.now();
  const lease = await acquireConnectorSyncLease(organizationId, connectionId);
  if (lease.status !== 'acquired') {
    if (lease.status === 'not_found') {
      throw new ConnectorSynchronizationError('NOT_FOUND', 'Bağlantı bulunamadı.', 404);
    }
    throw new ConnectorSynchronizationError(
      'CONNECTOR_SYNC_IN_PROGRESS',
      'Bu bağlantı için başka bir veri yenileme işlemi devam ediyor.',
      409
    );
  }
  const { connection, leaseId } = lease;
  if (!['api', 'rest_auth', 'postgresql', 'mysql', 'mssql', 'parasut', 'xero'].includes(connection.type)) {
    await releaseConnectorSyncLease(organizationId, connectionId, leaseId);
    throw new ConnectorSynchronizationError('CONNECTOR_NOT_IMPLEMENTED', 'Bu konnektör tipi desteklenmiyor.', 501);
  }

  try {
    if (options.signal?.aborted) {
      throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
    }

    let config: Record<string, unknown>;
    try {
      config = JSON.parse(decryptConnectorConfig(connection.config));
    } catch {
      throw new ConnectorSynchronizationError(
        'CONNECTOR_CONFIG_UNAVAILABLE',
        'Konnektör yapılandırması çözülemedi; bağlantıyı yeniden oluşturun.',
        503
      );
    }

    let normalized: ReturnType<typeof jsonValueToCsv>;
    let incremental: { uniqueKey: string; watermark: string | null } | undefined;
    const isCanonicalAccountingProvider = ['parasut', 'xero'].includes(connection.type);
    let accountingProfileKey: string | null = connection.type === 'parasut'
      ? 'parasut_api_v4'
      : connection.type === 'xero'
        ? 'xero_accounting_api'
        : null;
    let accountingWarnings: string[] = [];
    if (connection.type === 'parasut') {
      try {
        const connector = createParasutConnector();
        let lastLeaseHeartbeat = 0;
        const synced = await connector.sync(config, {
          signal: options.signal,
          onProgress: async () => {
            const now = Date.now();
            if (now - lastLeaseHeartbeat < 30_000) return;
            const renewed = await renewConnectorSyncLease(organizationId, connectionId, leaseId, new Date(now));
            if (!renewed) {
              throw new ConnectorSynchronizationError(
                'CONNECTOR_SYNC_SUPERSEDED',
                'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
                409
              );
            }
            lastLeaseHeartbeat = now;
          },
          onConfigUpdated: async (updatedConfig) => {
            const persisted = await replaceConnectionConfigWithLease(
              organizationId,
              connectionId,
              leaseId,
              encryptConnectorConfig(JSON.stringify(updatedConfig))
            );
            if (!persisted) {
              throw new ConnectorSynchronizationError(
                'CONNECTOR_SYNC_SUPERSEDED',
                'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
                409
              );
            }
          }
        });

        // Firma adı ilk bağlantıdan sonra değişmiş olabilir. Son kanonik
        // yapılandırma da yalnız hâlâ bu lease'e aitsek yazılır.
        const persisted = await replaceConnectionConfigWithLease(
          organizationId,
          connectionId,
          leaseId,
          encryptConnectorConfig(JSON.stringify(synced.updatedConfig))
        );
        if (!persisted) {
          throw new ConnectorSynchronizationError(
            'CONNECTOR_SYNC_SUPERSEDED',
            'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
            409
          );
        }
        normalized = {
          csv: synced.csv,
          rowCount: synced.rowCount,
          columnCount: synced.columnCount,
          warnings: []
        };
        const excluded = Object.values(synced.stats.excluded).reduce((sum, value) => sum + value, 0);
        if (excluded > 0) {
          accountingWarnings.push(`${excluded} iptal/teklif/tekrarlayan kayıt muhasebe snapshot'ına alınmadı.`);
        }
      } catch (error) {
        if (error instanceof ConnectorSynchronizationError) throw error;
        if (options.signal?.aborted) {
          throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        }
        if (error instanceof ParasutConnectorError) {
          throw new ConnectorSynchronizationError(
            error.code,
            error.message,
            error.code === 'PARASUT_CONFIG_INVALID' ? 503 : error.status
          );
        }
        throw new ConnectorSynchronizationError(
          'PARASUT_SOURCE_UNAVAILABLE',
          'Paraşüt verisi alınamadı; önceki tam muhasebe snapshot’ı korundu.',
          502
        );
      }
    } else if (connection.type === 'xero') {
      try {
        const connector = createXeroConnector();
        let lastLeaseHeartbeat = 0;
        const synced = await connector.sync(config, {
          signal: options.signal,
          onProgress: async () => {
            const now = Date.now();
            if (now - lastLeaseHeartbeat < 30_000) return;
            const renewed = await renewConnectorSyncLease(organizationId, connectionId, leaseId, new Date(now));
            if (!renewed) {
              throw new ConnectorSynchronizationError(
                'CONNECTOR_SYNC_SUPERSEDED',
                'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
                409
              );
            }
            lastLeaseHeartbeat = now;
          },
          onConfigUpdated: async (updatedConfig) => {
            const persisted = await replaceConnectionConfigWithLease(
              organizationId,
              connectionId,
              leaseId,
              encryptConnectorConfig(JSON.stringify(updatedConfig))
            );
            if (!persisted) {
              throw new ConnectorSynchronizationError(
                'CONNECTOR_SYNC_SUPERSEDED',
                'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
                409
              );
            }
          }
        });
        const persisted = await replaceConnectionConfigWithLease(
          organizationId,
          connectionId,
          leaseId,
          encryptConnectorConfig(JSON.stringify(synced.updatedConfig))
        );
        if (!persisted) {
          throw new ConnectorSynchronizationError(
            'CONNECTOR_SYNC_SUPERSEDED',
            'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
            409
          );
        }
        normalized = {
          csv: synced.csv,
          rowCount: synced.rowCount,
          columnCount: synced.columnCount,
          warnings: []
        };
        const excluded = Object.values(synced.stats.excluded).reduce((sum, value) => sum + value, 0);
        if (excluded > 0) {
          accountingWarnings.push(`${excluded} taslak/iptal/desteklenmeyen Xero kaydı muhasebe snapshot'ına alınmadı.`);
        }
      } catch (error) {
        if (error instanceof ConnectorSynchronizationError) throw error;
        if (options.signal?.aborted) {
          throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        }
        if (error instanceof XeroConnectorError) {
          throw new ConnectorSynchronizationError(
            error.code,
            error.message,
            error.code === 'XERO_CONFIG_INVALID' ? 503 : error.status
          );
        }
        throw new ConnectorSynchronizationError(
          'XERO_SOURCE_UNAVAILABLE',
          'Xero verisi alınamadı; önceki tam muhasebe snapshot’ı korundu.',
          502
        );
      }
    } else if (connection.type === 'rest_auth') {
      // Kimlik doğrulamalı REST: sayfalar toplanır, kayıtlar tabloya çevrilir.
      // Sayfa/kayıt sınırına takılan bir çekim sessizce eksik kalmasın diye
      // uyarı olarak günlüğe yazılır.
      try {
        const restConfig = parseRestAuthConfig(config);
        const collected = await collectRestRecords(
          restConfig,
          {
            fetchJson: fetchPublicJsonWithOptions,
            fetchJsonResponse: fetchPublicJsonResponseWithOptions,
            signal: options.signal
          },
          connection.sync_watermark
        );
        if (collected.truncated) {
          if ((config as Record<string, unknown>).accounting) {
            assertCompleteAccountingSnapshot({ truncated: true, rejectedCount: 0 });
          }
          logger.warn('Kimlik doğrulamalı REST çekimi sınıra takıldı; veri eksik olabilir.', {
            connectionId, organizationId, pages: collected.pagesFetched
          });
        }
        normalized = collected.records.length > 0
          ? recordsToCsv(collected.records, { sourceLabel: 'REST' })
          : { csv: '', rowCount: 0, columnCount: 0, warnings: [] };
        if (restConfig.incremental) {
          incremental = {
            uniqueKey: restConfig.incremental.uniqueKey,
            watermark: collected.nextWatermark
          };
        }
      } catch (error) {
        if (options.signal?.aborted) throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        // RestAuthError mesajları bu modülde yazıldığı için kullanıcıya
        // doğrudan gösterilebilir; içlerinde kimlik bilgisi taşınmaz.
        // Diğer hatalar filtreden geçirilir.
        throw new ConnectorSynchronizationError(
          error instanceof RestAuthError ? error.code : 'REST_AUTH_SOURCE_UNAVAILABLE',
          error instanceof RestAuthError
            ? error.message.slice(0, 500)
            : publicSourceMessage(error, 'Kimlik doğrulamalı REST kaynağından veri alınamadı.'),
          502
        );
      }
    } else if (connection.type === 'turkcell_muhasebe') {
      try {
        normalized = await fetchTurkcellInvoicesAsCsv(config, {}, options.signal);
      } catch (error) {
        if (options.signal?.aborted) throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        if (error instanceof TurkcellMuhasebeError) {
          throw new ConnectorSynchronizationError(error.code, error.message.slice(0, 500), error.status);
        }
        throw new ConnectorSynchronizationError('TURKCELL_SOURCE_UNAVAILABLE', 'Turkcell e-Şirket muhasebe servisine ulaşılamadı.', 502);
      }
    } else if (connection.type === 'trendyol') {
      // Trendyol mesajlari bu depoda yazildi ve kimlik bilgisi tasimaz;
      // dogrudan gosterilebilir. Digerleri genel mesaja duser.
      try {
        normalized = await fetchTrendyolOrdersAsCsv(config, {}, options.signal);
      } catch (error) {
        if (options.signal?.aborted) throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        if (error instanceof TrendyolConnectorError) {
          throw new ConnectorSynchronizationError(error.code, error.message.slice(0, 500), error.status);
        }
        throw new ConnectorSynchronizationError('TRENDYOL_SOURCE_UNAVAILABLE', 'Trendyol sipariş servisine ulaşılamadı.', 502);
      }
    } else if (connection.type === 'postgresql' || connection.type === 'mysql' || connection.type === 'mssql') {
      try {
        normalized = connection.type === 'mssql'
          ? await queryMsSqlAsCsv(config, options.signal)
          : connection.type === 'postgresql'
          ? await queryPostgresAsCsv(config, options.signal)
          : await queryMySqlAsCsv(config, options.signal);
      } catch (error) {
        if (options.signal?.aborted) throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        throw new ConnectorSynchronizationError('SQL_SOURCE_UNAVAILABLE', publicSourceMessage(error, `${connectorSourceLabel(connection.type)} veri kaynağına güvenli bağlantı kurulamadı.`), 502);
      }
    } else {
      let json: unknown;
      try {
        json = await fetchPublicJson(String(config.url || ''), options.signal);
      } catch (error) {
        if (options.signal?.aborted) {
          throw new ConnectorSynchronizationError('CONNECTOR_SYNC_CANCELLED', 'Veri yenileme işlemi durduruldu.', 503);
        }
        throw new ConnectorSynchronizationError(
          'REST_SOURCE_UNAVAILABLE',
          publicSourceMessage(error, 'REST veri kaynağına güvenli bağlantı kurulamadı.'),
          502
        );
      }
      try {
        normalized = jsonValueToCsv(json);
      } catch (error) {
        throw new ConnectorSynchronizationError(
          'REST_DATA_INVALID',
          publicSourceMessage(error, 'REST kaynağındaki JSON verisi tabloya dönüştürülemedi.'),
          422
        );
      }
    }

    // ── Muhasebe bağlaması ───────────────────────────────────────────────
    // Bağlantı bir muhasebe kaynağı olarak işaretlendiyse ham veri değil,
    // kanonik muhasebe veri seti kaydedilir; kullanıcı her senkrondan sonra
    // eşlemeyi elle tetiklemek zorunda kalmaz.
    try {
      const binding = isCanonicalAccountingProvider
        ? null
        : parseAccountingBinding((config as Record<string, unknown>).accounting);
      if (binding) {
        if (incremental) {
          throw new ConnectorSynchronizationError(
            'INCREMENTAL_ACCOUNTING_UNSUPPORTED',
            'Incremental e-ticaret kaynağı ile muhasebe dönüşümü aynı bağlantıda kullanılamaz; ham sipariş bağlantısını ayrı tutun.',
            422
          );
        }
        const headers = parseCsv(normalized.csv)[0] ?? [];
        const transformed = transformSyncedContentToCanonical(normalized.csv, binding, headers);
        assertCompleteAccountingSnapshot({ truncated: false, rejectedCount: transformed.rejectedCount });
        normalized = {
          csv: transformed.csv,
          rowCount: transformed.rowCount,
          columnCount: transformed.columnCount,
          warnings: normalized.warnings
        };
        accountingProfileKey = transformed.profileKey;
        accountingWarnings = transformed.warnings;
      }
    } catch (error) {
      if (error instanceof AccountingBindingError) {
        throw new ConnectorSynchronizationError(error.code, error.message, 422);
      }
      throw error;
    }

    const suffix = accountingProfileKey || (config as Record<string, unknown>).accounting ? '_muhasebe' : '_ingest';
    const filename = `${String(connection.name).replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 80)}${suffix}.csv`;
    const finishedAt = new Date().toISOString();
    const state = await finalizeConnectorSyncSuccess(
      organizationId,
      connectionId,
      actorEmail,
      leaseId,
      {
        filename,
        content: normalized.csv,
        actorEmail,
        rowCount: normalized.rowCount,
        columnCount: normalized.columnCount,
        options: { sourceType: ['postgresql', 'mysql', 'mssql'].includes(connection.type) ? 'sql' : 'rest', sourceRef: `connection:${connectionId}`, replaceExistingSource: true },
        incremental
      },
      {
        rowCount: normalized.rowCount,
        columnCount: normalized.columnCount,
        startedAt,
        finishedAt
      }
    );
    if (!state) {
      throw new ConnectorSynchronizationError(
        'CONNECTOR_SYNC_SUPERSEDED',
        'Bu yenileme daha güncel bir işlem tarafından geçersiz kılındı.',
        409
      );
    }

    // Eşitleme mevcut veri setinin **içeriğini değiştirir**; tür sınıflandırması
    // da yeniden hesaplanmalı, yoksa eski içeriğe ait profil kalır.
    // Snapshot bu noktada atomik olarak commit edildi ve lease kapandı. İkincil
    // profil/KPI/maliyet işlerinden biri düşerse senkronu "başarısız" diye
    // yeniden finalize etmeye çalışmak DB'deki gerçek başarıyla API yanıtını
    // çeliştirirdi. Bu işler gözlemlenir ama kalıcı veri başarısını geri almaz.
    await refreshDatasetIntelligence(organizationId, state.datasetId, filename, state.content)
      .catch((error) => logger.warn('Senkron sonrası veri zekâsı profili yenilenemedi.', {
        connectionId, organizationId, error
      }));

    await evaluateKpisForOrganization(organizationId, actorEmail, { ipAddress: options.ipAddress || trigger })
      .catch((error) => logger.warn('Veri eşitlemesi sonrası KPI değerlendirmesi tamamlanamadı.', {
        connectionId,
        organizationId,
        code: error instanceof Error && 'code' in error ? String(error.code) : 'KPI_EVALUATION_FAILED'
      }));

    const effects: Array<Promise<unknown>> = [
      addAuditLog(
        organizationId,
        trigger === 'scheduled' ? 'Scheduled Data Sync Completed' : 'Data Ingested',
        `${connectorSourceLabel(connection.type)} konnektörü eşitlendi: ${connection.name} (${state.rowCount} satır, ${state.columnCount} kolon)` +
          (accountingProfileKey ? ` [muhasebe şablonu: ${accountingProfileKey}]` : '') +
          (accountingWarnings.length > 0 ? ` [${accountingWarnings.join(' ')}]` : ''),
        options.ipAddress || trigger,
        actorEmail
      )
    ];
    if (trigger === 'manual') {
      effects.push(addNotification(
        organizationId,
        'Veri Eşitleme Tamamlandı',
        `"${connection.name}" konnektörünün güncel snapshot verisi yenilendi.`,
        actorEmail
      ));
    } else if (state.previousStatus === 'failure') {
      effects.push(notifyOrganizationAdmins(
        organizationId,
        actorEmail,
        'Veri Kaynağı Yeniden Sağlıklı',
        `"${connection.name}" otomatik eşitlemesi yeniden başarıyla tamamlandı.`
      ));
    }
    await secondaryEffects(effects);
    recordOperation('connector_sync', performance.now() - operationStarted, true);
    await recordTenantCost(organizationId, { type: 'connector_call', quantity: 1, unit: 'call',
      durationMs: performance.now() - operationStarted, metadata: { connectionType: connection.type, trigger } })
      .catch((error) => logger.warn('Konnektör maliyet olayı yazılamadı.', { connectionId, organizationId, error }));

    return {
      connectionId,
      connectionName: connection.name,
      dataset: { id: state.datasetId, filename, rowCount: state.rowCount, columnCount: state.columnCount },
      startedAt,
      finishedAt
    };
  } catch (rawError) {
    recordOperation('connector_sync', performance.now() - operationStarted, false);
    const error = synchronizationError(rawError);
    if (error.code === 'CONNECTOR_SYNC_CANCELLED') {
      await releaseConnectorSyncLease(organizationId, connectionId, leaseId).catch((releaseError) => {
        logger.warn('Durdurulan konnektörün kilidi bırakılamadı.', { connectionId, organizationId, error: releaseError });
      });
      throw error;
    }
    if (!(rawError instanceof ConnectorSynchronizationError) && !(rawError instanceof StorageQuotaError)) {
      logger.error('REST konnektöründe beklenmeyen eşitleme hatası.', { connectionId, organizationId, error: rawError });
    }

    const finishedAt = new Date().toISOString();
    const state = await finalizeConnectorSyncFailure(organizationId, connectionId, actorEmail, leaseId, {
      errorCode: error.code,
      errorMessage: error.message,
      startedAt,
      finishedAt
    }).catch((recordError) => {
      logger.error('Konnektör eşitleme hatası kaydedilemedi.', { connectionId, organizationId, error: recordError });
      return null;
    });

    if (state) {
      const effects: Array<Promise<unknown>> = [addAuditLog(
        organizationId,
        'Data Sync Failed',
        `${connectorSourceLabel(connection.type)} konnektörü eşitlenemedi: ${connection.name} (${error.code})`,
        options.ipAddress || trigger,
        actorEmail
      )];
      if (state.previousStatus !== 'failure') {
        effects.push(notifyOrganizationAdmins(
          organizationId,
          actorEmail,
          'Veri Eşitleme Hatası',
          `"${connection.name}" kaynağı yenilenemedi: ${error.message}`
        ));
      }
      await secondaryEffects(effects);
    }
    throw error;
  }
}
