import { isConnectorEncryptionConfigured } from '../../lib/secrets';
import { getParasutEnvReadiness } from '../connectors/parasut';
import { getXeroEnvReadiness } from '../connectors/xero';

export type AccountingProviderStatus =
  | 'ready'
  | 'configuration_required'
  | 'source_connection'
  | 'official_api_limited'
  | 'provider_access_required';

export interface AccountingProviderDescriptor {
  id: string;
  name: string;
  connectionMode: 'oauth2' | 'mssql' | 'provider_api';
  status: AccountingProviderStatus;
  available: boolean;
  automatic: boolean;
  directAuthorization: boolean;
  defaultSyncIntervalMinutes: number;
  capabilities: string[];
  missingConfiguration: string[];
  description: string;
  documentationUrl: string | null;
}

/**
 * This is a capability registry, not a marketing support list. A provider is
 * marked directly connectable only when this repository contains a verified
 * adapter for its published contract. On-prem products remain actionable via
 * the existing read-only MS SQL schema explorer without pretending that one
 * vendor schema/version fits every customer installation.
 */
export function accountingProviderRegistry(): AccountingProviderDescriptor[] {
  const encryptionReady = isConnectorEncryptionConfigured();
  const parasut = getParasutEnvReadiness();
  const xero = getXeroEnvReadiness();
  return [
    {
      id: 'parasut',
      name: 'Paraşüt',
      connectionMode: 'oauth2',
      status: parasut.ready && encryptionReady ? 'ready' : 'configuration_required',
      available: parasut.ready && encryptionReady,
      automatic: true,
      directAuthorization: true,
      defaultSyncIntervalMinutes: 24 * 60,
      capabilities: ['contacts', 'sales_invoices', 'purchase_bills'],
      missingConfiguration: [
        ...parasut.missing,
        ...(!encryptionReady ? ['DATA_ENCRYPTION_KEY'] : [])
      ],
      description: 'OAuth ile müşteri, satış faturası ve alış faturası snapshot’ı.',
      documentationUrl: 'https://apidocs.parasut.com/'
    },
    {
      id: 'xero',
      name: 'Xero',
      connectionMode: 'oauth2',
      status: xero.ready && encryptionReady ? 'ready' : 'configuration_required',
      available: xero.ready && encryptionReady,
      automatic: true,
      directAuthorization: true,
      defaultSyncIntervalMinutes: 15,
      capabilities: ['sales_invoices', 'purchase_bills', 'rotating_refresh_tokens'],
      missingConfiguration: [
        ...xero.missing,
        ...(!encryptionReady ? ['DATA_ENCRYPTION_KEY'] : [])
      ],
      description: 'Salt okunur OAuth ile onaylanmış ve ödenmiş fatura/bill snapshot’ı.',
      documentationUrl: 'https://developer.xero.com/documentation/api/accounting/invoices'
    },
    {
      id: 'logo_tiger_go',
      name: 'Logo Tiger / GO',
      connectionMode: 'mssql',
      status: 'source_connection',
      available: true,
      automatic: true,
      directAuthorization: false,
      defaultSyncIntervalMinutes: 15,
      capabilities: ['mssql_schema_discovery', 'read_only_query', 'accounting_mapping'],
      missingConfiguration: [],
      description: 'Müşteri kurulumundaki MS SQL veritabanına salt okunur kullanıcıyla bağlanır; tablo ve kolonlar kurulumdan keşfedilir.',
      documentationUrl: null
    },
    {
      id: 'netsis_netopenx',
      name: 'Logo Netsis / NetOpenX',
      connectionMode: 'mssql',
      status: 'source_connection',
      available: true,
      automatic: true,
      directAuthorization: false,
      defaultSyncIntervalMinutes: 15,
      capabilities: ['mssql_schema_discovery', 'read_only_query', 'accounting_mapping'],
      missingConfiguration: [],
      description: 'Kuruluma özel MS SQL şeması bugün bağlanabilir; NetOpenX REST için lisanslı müşteri ortamı ve sürüm sözleşmesi gerekir.',
      documentationUrl: 'https://docs.logo.com.tr/public/nua/files/4489234/4489315/1/1473249486640/NetOpenXRest.pdf'
    },
    {
      id: 'mikro',
      name: 'Mikro Yazılım',
      connectionMode: 'mssql',
      status: 'source_connection',
      available: true,
      automatic: true,
      directAuthorization: false,
      defaultSyncIntervalMinutes: 15,
      capabilities: ['mssql_schema_discovery', 'read_only_query', 'accounting_mapping'],
      missingConfiguration: [],
      description: 'Kurulumdaki MS SQL kaynağı salt okunur bağlantı ve doğrulanmış alan eşlemesiyle otomatik çekilir.',
      documentationUrl: null
    },
    {
      id: 'bizim_hesap',
      name: 'BizimHesap',
      connectionMode: 'provider_api',
      status: 'official_api_limited',
      available: false,
      automatic: false,
      directAuthorization: false,
      defaultSyncIntervalMinutes: 15,
      capabilities: ['products', 'warehouses', 'inventory'],
      missingConfiguration: ['OFFICIAL_INVOICE_LIST_READ_ENDPOINT'],
      description: 'Resmî API ürün/stok okuyor ve fatura yazıyor; muhasebe aktarımı için gereken fatura listesi okuma ucu yayımlanmamış.',
      documentationUrl: 'https://apidocs.bizimhesap.com/'
    },
    {
      id: 'logo_isbasi',
      name: 'Logo İşbaşı',
      connectionMode: 'provider_api',
      status: 'provider_access_required',
      available: false,
      automatic: false,
      directAuthorization: false,
      defaultSyncIntervalMinutes: 15,
      capabilities: [],
      missingConfiguration: ['PROVIDER_DEVELOPER_ACCESS', 'VERIFIED_READ_CONTRACT'],
      description: 'Geliştirici erişimi oturum/partner onayı gerektiriyor; doğrulanmamış endpoint sisteme eklenmez.',
      documentationUrl: 'https://app.isbasi.com/developers-page'
    },
    {
      id: 'luca_uyumsoft',
      name: 'Luca / Uyumsoft',
      connectionMode: 'provider_api',
      status: 'provider_access_required',
      available: false,
      automatic: false,
      directAuthorization: false,
      defaultSyncIntervalMinutes: 15,
      capabilities: [],
      missingConfiguration: ['PROVIDER_TEST_ACCOUNT', 'VERSIONED_API_CONTRACT'],
      description: 'Kuruma özel web servis sözleşmesi ve test hesabı alındığında doğrulanmış adaptör eklenebilir.',
      documentationUrl: null
    }
  ];
}
