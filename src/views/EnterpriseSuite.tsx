import React, { useState, useEffect, useCallback, useMemo } from 'react';
import AccountingConnectorMapper from '../components/AccountingConnectorMapper';
import ConnectionPreviewPanel, { type ConnectionPreview } from '../components/ConnectionPreviewPanel';
import type { TrendyolFormState, TurkcellFormState } from '../lib/connectorForm';
import MsSqlSchemaExplorer, {
  type MsSqlSchemaCatalog,
  type MsSqlSchemaTable
} from '../components/MsSqlSchemaExplorer';
import {
  Database,
  GitBranch,
  FileText,
  Users,
  History,
  Plus,
  Trash2,
  RefreshCw,
  Upload,
  Check,
  AlertTriangle,
  Play,
  Shield,
  Search,
  CheckCircle,
  Clock,
  ChevronDown,
  ChevronUp,
  Bell,
  Send
} from 'lucide-react';
import { cn } from '../lib/utils';
import {
  AccountingFormState,
  applyCommercePreset,
  buildConnectorConfig,
  buildMsSqlSelectQuery,
  connectorTypeLabel,
  ConnectorType,
  EMPTY_ACCOUNTING,
  EMPTY_REST_AUTH,
  EMPTY_TRENDYOL,
  EMPTY_TURKCELL,
  RestAuthFormState
} from '../lib/connectorForm';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';
import type { CanonicalField } from '../lib/accountingImport';
import { User } from '../types';

export type EnterpriseTab =
  | 'connectors'
  | 'etl'
  | 'rag'
  | 'rbac'
  | 'notifications'
  | 'governance'
  | 'audit';

interface EnterpriseSuiteProps {
  user: User;
  onUserUpdate: (updatedUser: User) => void;
  /**
   * BU EKRAN KENAR CUBUGUNDA TEK BIR GIRDIYDI ("Veri Baglantilari") ama icinde
   * birbiriyle ilgisiz YEDI bolum tasiyordu: konnektorler, veri temizleme,
   * belge arsivi, rol/yetkiler, bildirim kanallari, veri yonetisimi ve denetim
   * gunlugu. Menudeki isim bunlardan yalnizca BIRINI soyluyordu, dolayisiyla
   * kalan alti bolum ancak kazara kesfediliyordu.
   *
   * Asagidaki iki prop ekrani PARCALAMADAN sekmelerini disaridan adreslenebilir
   * yapar; her bolum kendi menu girdisinden acilir. Alternatif, 1875 satiri yedi
   * dosyaya bolmekti — ayni sonucu cok daha buyuk bir riskle verirdi.
   */
  initialTab?: EnterpriseTab;
  /**
   * Tek eleman verildiginde sekme sutunu gizlenir ve icerik tam genislige
   * yayilir: tek sekmelik bir sekme cubugu gurultudur.
   */
  visibleTabs?: readonly EnterpriseTab[];
  /** Baska bir ekranin icine gomuluyken kendi basligini basmaz. */
  embedded?: boolean;
  /**
   * Sayfa basligi. `visibleTabs` ile bir bolum acildiginda ekran hala
   * "Kurumsal Yönetim" yaziyordu; kullanici kenar cubugunda "Veri Kalitesi"ne
   * tiklayip baska adli bir sayfaya variyordu. Menude yazan ad ile sayfada
   * yazan ad ayni olmali.
   */
  title?: string;
}

interface EnterpriseConnection {
  id: number;
  type: string;
  name: string;
  config: string | Record<string, unknown>;
  encryptionStatus: string;
  schedule_enabled: number;
  schedule_interval_minutes: number;
  next_sync_at: string | null;
  last_synced_at: string | null;
  last_sync_status: 'success' | 'failure' | null;
  last_sync_error: string | null;
  sync_watermark: string | null;
  sync_schema_hash: string | null;
  accountingConfigured?: boolean;
}

interface ConnectorSyncRun {
  id: string;
  status: 'success' | 'failure';
  row_count: number;
  column_count: number;
  error_message: string | null;
  started_at: string;
  finished_at: string;
}

type BusinessAlertEvent = 'kpi_breach' | 'kpi_recovery' | 'connector_failure' | 'connector_recovery' | 'billing';
interface NotificationSettings {
  emailEnabled: boolean;
  slackConfigured: boolean;
  teamsConfigured: boolean;
  events: BusinessAlertEvent[];
}

const parseConnectionConfig = (config: unknown): Record<string, unknown> => {
  if (config && typeof config === 'object') return config as Record<string, unknown>;
  if (typeof config !== 'string') return {};
  try {
    const parsed = JSON.parse(config);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
};

const apiErrorMessage = async (response: Response, fallback: string) => {
  try {
    const data = await response.json();
    return data.error?.message || fallback;
  } catch {
    return fallback;
  }
};

/**
 * Doküman indeks durumu etiketleri.
 * - indexed : parçalandı ve gömme vektörleri üretildi (anlamsal arama açık)
 * - partial : parçalandı ama gömme yok (kelime aramasıyla çalışır)
 * - failed  : indekslenemedi
 */
function documentIndexLabel(status: unknown): string {
  if (status === 'indexed' || status === 'ready') return 'Anlamsal Arama Hazır';
  if (status === 'partial') return 'Kelime Aramasıyla Hazır';
  if (status === 'failed') return 'İndekslenemedi';
  return 'İndeksleniyor';
}

function documentIndexTone(status: unknown, isDark: boolean): string {
  if (status === 'indexed' || status === 'ready') {
    return isDark ? 'bg-emerald-500/10 text-emerald-400' : 'bg-emerald-50 text-emerald-600';
  }
  if (status === 'partial') {
    return isDark ? 'bg-sky-500/10 text-sky-400' : 'bg-sky-50 text-sky-600';
  }
  if (status === 'failed') {
    return isDark ? 'bg-rose-500/10 text-rose-400' : 'bg-rose-50 text-rose-600';
  }
  return 'bg-amber-500/10 text-amber-400';
}

export default function EnterpriseSuite({ user, initialTab, visibleTabs, embedded = false, title }: EnterpriseSuiteProps) {
  const [activeTab, setActiveTab] = useState<EnterpriseTab>(initialTab ?? 'connectors');
  const [isDark, setIsDark] = useState(true);
  const [loadError, setLoadError] = useState('');

  // States for various tabs
  const [connections, setConnections] = useState<EnterpriseConnection[]>([]);
  const [scheduleDrafts, setScheduleDrafts] = useState<Record<number, number>>({});
  const [busyConnectionId, setBusyConnectionId] = useState<number | null>(null);
  const [expandedConnectionId, setExpandedConnectionId] = useState<number | null>(null);
  const [syncRuns, setSyncRuns] = useState<Record<number, ConnectorSyncRun[]>>({});
  const [newConnName, setNewConnName] = useState('');
  const [newConnType, setNewConnType] = useState<ConnectorType>('api');
  const [newRestAuth, setNewRestAuth] = useState<RestAuthFormState>(EMPTY_REST_AUTH);
  const [newTrendyol, setNewTrendyol] = useState<TrendyolFormState>(EMPTY_TRENDYOL);
  const [newTurkcell, setNewTurkcell] = useState<TurkcellFormState>(EMPTY_TURKCELL);
  const [newAccounting, setNewAccounting] = useState<AccountingFormState>(EMPTY_ACCOUNTING);
  const [accountingProfiles, setAccountingProfiles] = useState<Array<{ key: string; label: string }>>([]);
  const [newConnUrl, setNewConnUrl] = useState('');
  const [newSqlConfig, setNewSqlConfig] = useState({
    host: '', port: '5432', database: '', username: '', password: '',
    query: 'SELECT * FROM public.sales', sslMode: 'require' as 'require' | 'verify-full'
  });
  const [isTestingConn, setIsTestingConn] = useState(false);
  const [connMessage, setConnMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);
  const [preview, setPreview] = useState<ConnectionPreview | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [msSqlSchema, setMsSqlSchema] = useState<MsSqlSchemaCatalog | null>(null);
  const [isDiscoveringSchema, setIsDiscoveringSchema] = useState(false);
  const [schemaSearch, setSchemaSearch] = useState('');
  const [selectedSchemaTableKey, setSelectedSchemaTableKey] = useState('');
  const [selectedSchemaColumns, setSelectedSchemaColumns] = useState<string[]>([]);

  const selectedSchemaTable = useMemo(() => (
    msSqlSchema?.tables.find((table) => JSON.stringify([table.schema, table.name]) === selectedSchemaTableKey) ?? null
  ), [msSqlSchema, selectedSchemaTableKey]);
  const filteredSchemaTables = useMemo(() => {
    const needle = schemaSearch.trim().toLocaleLowerCase('tr-TR');
    if (!msSqlSchema || !needle) return msSqlSchema?.tables ?? [];
    return msSqlSchema.tables.filter((table) => {
      const key = JSON.stringify([table.schema, table.name]);
      return key === selectedSchemaTableKey
        || `${table.schema}.${table.name}`.toLocaleLowerCase('tr-TR').includes(needle);
    });
  }, [msSqlSchema, schemaSearch, selectedSchemaTableKey]);

  const [documents, setDocuments] = useState<any[]>([]);
  const [isUploadingDoc, setIsUploadingDoc] = useState(false);
  const [docMessage, setDocMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);

  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [auditSearch, setAuditSearch] = useState('');

  // ETL veri değiştiren bir işlemdir; kullanıcı seçmeden hiçbir adım hazır
  // gelmez ve pipeline kendiliğinden çalışmaz.
  const [etlOps, setEtlOps] = useState<string[]>([]);
  const [isEtlRunning, setIsEtlRunning] = useState(false);
  const [etlMessage, setEtlMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [notificationSettings, setNotificationSettings] = useState<NotificationSettings>({
    emailEnabled: false,
    slackConfigured: false,
    teamsConfigured: false,
    events: ['kpi_breach', 'kpi_recovery', 'connector_failure', 'connector_recovery', 'billing']
  });
  const [slackWebhook, setSlackWebhook] = useState('');
  const [teamsWebhook, setTeamsWebhook] = useState('');
  const [removeSlack, setRemoveSlack] = useState(false);
  const [removeTeams, setRemoveTeams] = useState(false);
  const [notificationBusy, setNotificationBusy] = useState(false);
  const [notificationMessage, setNotificationMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [retentionPolicy, setRetentionPolicy] = useState({ enabled: false, retentionDays: 365, lastAppliedAt: null as string | null });
  const [governanceBusy, setGovernanceBusy] = useState(false);
  const [governanceMessage, setGovernanceMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains('dark'));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    setIsDark(document.documentElement.classList.contains('dark'));
    return () => observer.disconnect();
  }, []);

  // Fetch initial data
  const fetchData = useCallback(async () => {
    setLoadError('');
    try {
      const headers = authHeaders();
      if (activeTab === 'connectors') {
        const response = await apiFetch(getApiUrl('/api/enterprise/connections'), { headers });
        if (!response.ok) throw new Error(await apiErrorMessage(response, 'REST API bağlantıları yüklenemedi.'));
        const items = await response.json() as EnterpriseConnection[];
        setConnections(items);
        setScheduleDrafts((current) => Object.fromEntries(items.map((item) => [
          item.id,
          current[item.id] || item.schedule_interval_minutes || 60
        ])));
      } else if (activeTab === 'rag') {
        const response = await apiFetch(getApiUrl('/api/enterprise/documents'), { headers });
        if (!response.ok) throw new Error(await apiErrorMessage(response, 'Dokümanlar yüklenemedi.'));
        setDocuments(await response.json());
      } else if (activeTab === 'audit') {
        const response = await apiFetch(getApiUrl('/api/enterprise/audit-logs'), { headers });
        if (!response.ok) throw new Error(await apiErrorMessage(response, 'Denetim kayıtları yüklenemedi.'));
        setAuditLogs(await response.json());
      } else if (activeTab === 'notifications') {
        const response = await apiFetch(getApiUrl('/api/enterprise/notification-settings'), { headers });
        if (!response.ok) throw new Error(await apiErrorMessage(response, 'Bildirim ayarları yüklenemedi.'));
        setNotificationSettings(await response.json());
      } else if (activeTab === 'governance') {
        const response = await apiFetch(getApiUrl('/api/enterprise/data-governance'), { headers });
        if (!response.ok) throw new Error(await apiErrorMessage(response, 'Veri yönetişimi ayarları yüklenemedi.'));
        setRetentionPolicy(await response.json());
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Kurumsal veriler yüklenemedi.');
    }
  }, [activeTab]);

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  // Muhasebe şablonları, bağlantıyı muhasebe kaynağı olarak işaretleyen
  // kullanıcıya listelenir; ayrı bir ekrana gitmesi gerekmez.
  useEffect(() => {
    (async () => {
      try {
        const response = await apiFetch(getApiUrl('/api/accounting/profiles'), { headers: authHeaders() });
        if (!response.ok) return;
        const data = await response.json();
        if (Array.isArray(data.profiles)) {
          setAccountingProfiles(data.profiles.map((profile: { key: string; label: string }) => ({
            key: profile.key,
            label: profile.label
          })));
        }
      } catch {
        // Şablon listesi alınamazsa bağlama yine kurulabilir; sunucu şablonu kendi bulur.
      }
    })();
  }, []);

  // Baska bir sunucu/veritabani icin onceki katalog kullanilmaz. Sorgu bu
  // baglanti alanlarindan bagimsiz degildir; eski tablo secimini sessizce yeni
  // sunucuya tasimak yanlis kaynagi okumaya yol acar.
  useEffect(() => {
    setMsSqlSchema(null);
    setSchemaSearch('');
    setSelectedSchemaTableKey('');
    setSelectedSchemaColumns([]);
    setNewAccounting((current) => ({ ...current, mapping: {} }));
    setPreview(null);
  }, [
    newConnType,
    newSqlConfig.host,
    newSqlConfig.port,
    newSqlConfig.database,
    newSqlConfig.username,
    newSqlConfig.password,
    newSqlConfig.sslMode
  ]);

  // RBAC permissions helper
  const isViewer = user.role.toLowerCase() === 'viewer';
  const isAdmin = user.role.toLowerCase() === 'admin';
  const isSqlConnection = newConnType === 'postgresql' || newConnType === 'mysql' || newConnType === 'mssql';
  const accountingColumns = preview?.columns ?? (newConnType === 'mssql' ? selectedSchemaColumns : []);
  const sqlAccountingNeedsValidation = newAccounting.enabled
    && isSqlConnection
    && preview?.accountingValidation?.status !== 'ready';

  // ── Connection Actions ───────────────────────────────────────────────────
  const applyMsSqlColumnSelection = (table: MsSqlSchemaTable, columns: string[]) => {
    const built = buildMsSqlSelectQuery(table.schema, table.name, columns);
    if (!built.ok || !built.query) {
      setConnMessage({ type: 'error', text: built.error ?? 'MS SQL sorgusu üretilemedi.' });
      return;
    }
    setSelectedSchemaColumns(columns);
    setNewSqlConfig((current) => ({ ...current, query: built.query! }));
    setNewAccounting((current) => ({
      ...current,
      mapping: Object.fromEntries(
        Object.entries(current.mapping ?? {}).filter(([, column]) => columns.includes(column))
      )
    }));
    setPreview(null);
  };

  const selectMsSqlSchemaTable = (key: string) => {
    setSelectedSchemaTableKey(key);
    const table = msSqlSchema?.tables.find((item) => JSON.stringify([item.schema, item.name]) === key);
    if (!table) {
      setSelectedSchemaColumns([]);
      return;
    }
    const initialColumns = table.columns.slice(0, 100).map((column) => column.name);
    applyMsSqlColumnSelection(table, initialColumns);
    if (table.columns.length > 100) {
      setConnMessage({
        type: 'success',
        text: `${table.schema}.${table.name} seçildi. Güvenlik tavanı nedeniyle ilk 100 kolon işaretlendi; gerekirse seçimi daraltın.`
      });
    } else {
      setConnMessage(null);
    }
  };

  const handleDiscoverMsSqlSchema = async () => {
    if (!isAdmin || newConnType !== 'mssql') return;
    setIsDiscoveringSchema(true);
    setConnMessage(null);
    setPreview(null);
    setMsSqlSchema(null);
    setSelectedSchemaTableKey('');
    setSelectedSchemaColumns([]);

    // Sema endpoint'i sorgu istemez. Ayni form dogrulamasini kullanabilmek
    // icin gecici, zararsiz SELECT 1 verilir ve sunucuya gonderilmeden atilir.
    const built = buildConnectorConfig('mssql', {
      sql: { ...newSqlConfig, query: 'SELECT 1' }
    });
    if (!built.ok || !built.config) {
      setConnMessage({ type: 'error', text: built.error ?? 'MS SQL bağlantı bilgileri geçersiz.' });
      setIsDiscoveringSchema(false);
      return;
    }
    const { query: _query, accounting: _accounting, ...connectionConfig } = built.config;

    try {
      const response = await apiFetch(getApiUrl('/api/enterprise/connections/mssql/schema'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        // Arama kutusu SUNUCUYA da gonderilir. Sema kesfinde tablo/kolon sayisi
        // tavani yok; binlerce tabloluk bir ERP'de butun katalogu tarayiciya
        // indirmemek icin daraltma sunucuda yapilir, istemci aramasi bunu
        // yalnizca daha da inceltir.
        body: JSON.stringify({ config: connectionConfig, tableFilter: schemaSearch })
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'MS SQL tabloları okunamadı.'));
      const payload = await response.json() as MsSqlSchemaCatalog;
      if (!payload || !Array.isArray(payload.tables)) throw new Error('Sunucu geçersiz bir şema kataloğu döndürdü.');
      setMsSqlSchema(payload);
      setConnMessage({
        type: 'success',
        text: schemaSearch.trim()
          ? `"${schemaSearch.trim()}" için ${payload.tableCount} tablo/görünüm ve ${payload.columnCount} kolon bulundu. Şimdi veri tablosunu seçin.`
          : `${payload.tableCount} tablo/görünüm ve ${payload.columnCount} kolon bulundu. Şimdi veri tablosunu seçin.`
      });
    } catch (error) {
      setConnMessage({ type: 'error', text: error instanceof Error ? error.message : 'MS SQL tabloları okunamadı.' });
    } finally {
      setIsDiscoveringSchema(false);
    }
  };

  /**
   * Kaydetmeden once baglanip okuyabildigimizi ve kolonlari anlayip
   * anlamadigimizi gosterir. Kayit akisiyla AYNI `buildConnectorConfig`
   * yardimcisini kullanir; iki yerde farkli yapilandirma kurulmasi, onizlemenin
   * gercekte kaydedilecek seyi temsil etmemesi demek olurdu.
   */
  const handlePreviewConnection = async () => {
    if (!isAdmin || isViewer) return;
    setIsPreviewing(true);
    setConnMessage(null);
    setPreview(null);

    const built = buildConnectorConfig(newConnType, {
      url: newConnUrl,
      sql: newSqlConfig,
      restAuth: newRestAuth,
      trendyol: newTrendyol,
      turkcell: newTurkcell,
      accounting: newAccounting
    });
    if (!built.ok) {
      setConnMessage({ type: 'error', text: built.error ?? 'Bağlantı yapılandırması geçersiz.' });
      setIsPreviewing(false);
      return;
    }

    try {
      const res = await apiFetch(getApiUrl('/api/enterprise/connections/preview'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ type: newConnType, config: built.config })
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'Önizleme alınamadı.'));
      const result = await res.json() as ConnectionPreview;
      setPreview(result);
      if (newAccounting.enabled && !newAccounting.profileKey) {
        setNewAccounting((current) => ({
          ...current,
          mapping: {
            ...result.accountingSuggestion,
            ...(current.mapping ?? {})
          }
        }));
      }
    } catch (err: any) {
      setConnMessage({ type: 'error', text: err.message });
    } finally {
      setIsPreviewing(false);
    }
  };

  const handleCreateConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    if (isViewer) return;
    if (!newConnName.trim()) return;

    setIsTestingConn(true);
    setConnMessage(null);

    // Yapılandırma kurma ve doğrulama saf yardımcıda (lib/connectorForm):
    // burada yalnızca sonucu gösteriyoruz.
    const built = buildConnectorConfig(newConnType, {
      url: newConnUrl,
      sql: newSqlConfig,
      restAuth: newRestAuth,
      trendyol: newTrendyol,
      turkcell: newTurkcell,
      accounting: newAccounting
    });
    if (!built.ok) {
      setConnMessage({ type: 'error', text: built.error ?? 'Bağlantı yapılandırması geçersiz.' });
      setIsTestingConn(false);
      return;
    }
    const config = built.config;

    try {
      const res = await apiFetch(getApiUrl('/api/enterprise/connections'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ name: newConnName.trim(), type: newConnType, config })
      });
      if (!res.ok) throw new Error(await apiErrorMessage(res, 'Bağlantı oluşturulamadı.'));
      
      setNewConnName('');
      setNewConnUrl('');
      setNewSqlConfig((current) => ({ ...current, host: '', database: '', username: '', password: '' }));
      // Sırlar formda asılı kalmasın diye kimlik alanları temizlenir.
      setNewRestAuth(EMPTY_REST_AUTH);
      setNewTrendyol(EMPTY_TRENDYOL);
      setNewTurkcell(EMPTY_TURKCELL);
      setNewAccounting(EMPTY_ACCOUNTING);
      setConnMessage({ type: 'success', text: `${connectorTypeLabel(newConnType)} bağlantısı başarıyla kaydedildi.` });
      await fetchData();
    } catch (err: any) {
      setConnMessage({ type: 'error', text: err.message });
    } finally {
      setIsTestingConn(false);
    }
  };

  const handleDeleteConnection = async (id: number) => {
    if (!isAdmin) return;
    if (isViewer) return;
    try {
      const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${id}`), {
        method: 'DELETE',
        headers: authHeaders()
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Bağlantı silinemedi.'));
      setConnMessage({ type: 'success', text: 'Veri bağlantısı silindi.' });
      await fetchData();
    } catch (err) {
      setConnMessage({ type: 'error', text: err instanceof Error ? err.message : 'Bağlantı silinemedi.' });
    }
  };

  const loadSyncHistory = async (connectionId: number) => {
    const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${connectionId}/sync-runs?limit=10`), { headers: authHeaders() });
    if (!response.ok) throw new Error(await apiErrorMessage(response, 'Eşitleme geçmişi yüklenemedi.'));
    const payload = await response.json() as { items: ConnectorSyncRun[] };
    setSyncRuns((current) => ({ ...current, [connectionId]: payload.items }));
  };

  const handleIngestConnection = async (id: number) => {
    if (isViewer) return;
    const shouldRefreshHistory = expandedConnectionId === id || Object.prototype.hasOwnProperty.call(syncRuns, id);
    setBusyConnectionId(id);
    try {
      setConnMessage({ type: 'success', text: 'Veri çekme işlemi başlatıldı, lütfen bekleyin...' });
      const res = await apiFetch(getApiUrl(`/api/enterprise/connections/${id}/ingest`), {
        method: 'POST',
        headers: authHeaders()
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Eşitleme başarısız.');
      await fetchData();
      if (shouldRefreshHistory) {
        try {
          await loadSyncHistory(id);
        } catch (historyError) {
          setConnMessage({
            type: 'error',
            text: `${data.dataset.filename} aktarıldı ancak eşitleme geçmişi yenilenemedi: ${historyError instanceof Error ? historyError.message : 'Bilinmeyen hata.'}`
          });
          return;
        }
      }
      setConnMessage({ type: 'success', text: `${data.dataset.filename} başarıyla platforma aktarıldı.` });
    } catch (err: any) {
      setConnMessage({ type: 'error', text: err.message });
    } finally {
      setBusyConnectionId(null);
    }
  };

  const handleScheduleConnection = async (connection: EnterpriseConnection) => {
    if (!isAdmin) return;
    setBusyConnectionId(connection.id);
    setConnMessage(null);
    try {
      const intervalMinutes = scheduleDrafts[connection.id] || connection.schedule_interval_minutes || 60;
      const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${connection.id}/schedule`), {
        method: 'PATCH',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ enabled: !Boolean(connection.schedule_enabled), intervalMinutes })
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Otomatik yenileme ayarlanamadı.'));
      setConnMessage({
        type: 'success',
        text: connection.schedule_enabled ? 'Otomatik yenileme kapatıldı.' : `Otomatik yenileme ${intervalMinutes} dakikada bir çalışacak.`
      });
      await fetchData();
    } catch (error) {
      setConnMessage({ type: 'error', text: error instanceof Error ? error.message : 'Otomatik yenileme ayarlanamadı.' });
    } finally {
      setBusyConnectionId(null);
    }
  };

  const toggleSyncHistory = async (connectionId: number) => {
    if (expandedConnectionId === connectionId) {
      setExpandedConnectionId(null);
      return;
    }
    setExpandedConnectionId(connectionId);
    try {
      await loadSyncHistory(connectionId);
    } catch (error) {
      setConnMessage({ type: 'error', text: error instanceof Error ? error.message : 'Eşitleme geçmişi yüklenemedi.' });
    }
  };

  // ── Document Actions (RAG) ────────────────────────────────────────────────
  const handleUploadDocument = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (isViewer) return;
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploadingDoc(true);
    setDocMessage(null);

    const formData = new FormData();
    formData.append('file', file);

    try {
      const res = await apiFetch(getApiUrl('/api/enterprise/documents'), {
        method: 'POST',
        headers: authHeaders(),
        body: formData
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Yükleme başarısız.');
      
      setDocMessage({ type: 'success', text: `"${file.name}" başarıyla işlendi ve doküman havuzuna eklendi.` });
      await fetchData();
    } catch (err: any) {
      setDocMessage({ type: 'error', text: err.message });
    } finally {
      setIsUploadingDoc(false);
      e.currentTarget.value = '';
    }
  };

  const handleDeleteDoc = async (id: number) => {
    if (!isAdmin) return;
    if (isViewer) return;
    try {
      const response = await apiFetch(getApiUrl(`/api/enterprise/documents/${id}`), {
        method: 'DELETE',
        headers: authHeaders()
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Doküman silinemedi.'));
      setDocMessage({ type: 'success', text: 'Doküman havuzdan kaldırıldı.' });
      await fetchData();
    } catch (err) {
      setDocMessage({ type: 'error', text: err instanceof Error ? err.message : 'Doküman silinemedi.' });
    }
  };

  // ── ETL Pipeline Trigger ────────────────────────────────────────────────
  const handleRunEtl = async () => {
    if (isViewer) return;
    const confirmed = window.confirm(
      'Seçtiğiniz ETL adımlarıyla yeni bir veri seti oluşturulacak. Kaynak dosyalar silinmeyecek, ancak yeni çıktı analiz kapsamına alınacak. Devam edilsin mi?'
    );
    if (!confirmed) return;
    setIsEtlRunning(true);
    setEtlMessage(null);

    try {
      const res = await apiFetch(getApiUrl('/api/enterprise/etl/run'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ operations: etlOps, confirmed: true })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'ETL başarısız.');
      setEtlMessage({ type: 'success', text: `Pipeline tamamlandı. İşlenen veri seti: ${data.dataset.filename}` });
    } catch (err: any) {
      setEtlMessage({ type: 'error', text: err.message || 'ETL işlemi tamamlanamadı.' });
    } finally {
      setIsEtlRunning(false);
    }
  };

  const toggleNotificationEvent = (event: BusinessAlertEvent) => {
    setNotificationSettings((current) => ({
      ...current,
      events: current.events.includes(event) ? current.events.filter((item) => item !== event) : [...current.events, event]
    }));
  };

  const saveNotifications = async () => {
    if (!isAdmin) return;
    setNotificationBusy(true);
    setNotificationMessage(null);
    try {
      const response = await apiFetch(getApiUrl('/api/enterprise/notification-settings'), {
        method: 'PUT',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({
          emailEnabled: notificationSettings.emailEnabled,
          events: notificationSettings.events,
          slackWebhook: slackWebhook.trim() || undefined,
          teamsWebhook: teamsWebhook.trim() || undefined,
          removeSlack,
          removeTeams
        })
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Bildirim ayarları kaydedilemedi.'));
      setNotificationSettings(await response.json());
      setSlackWebhook('');
      setTeamsWebhook('');
      setRemoveSlack(false);
      setRemoveTeams(false);
      setNotificationMessage({ type: 'success', text: 'Bildirim kanalları güvenli biçimde kaydedildi.' });
    } catch (error) {
      setNotificationMessage({ type: 'error', text: error instanceof Error ? error.message : 'Bildirim ayarları kaydedilemedi.' });
    } finally {
      setNotificationBusy(false);
    }
  };

  const testNotifications = async () => {
    setNotificationBusy(true);
    setNotificationMessage(null);
    try {
      const response = await apiFetch(getApiUrl('/api/enterprise/notification-settings/test'), { method: 'POST', headers: authHeaders() });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Test bildirimi gönderilemedi.'));
      setNotificationMessage({ type: 'success', text: 'Test bildirimi etkin kanallara gönderildi.' });
    } catch (error) {
      setNotificationMessage({ type: 'error', text: error instanceof Error ? error.message : 'Test bildirimi gönderilemedi.' });
    } finally {
      setNotificationBusy(false);
    }
  };

  const saveRetentionPolicy = async () => {
    setGovernanceBusy(true);
    setGovernanceMessage(null);
    try {
      const response = await apiFetch(getApiUrl('/api/enterprise/data-governance'), {
        method: 'PUT', headers: { ...jsonHeaders(), ...authHeaders() }, body: JSON.stringify(retentionPolicy)
      });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Saklama politikası kaydedilemedi.'));
      setRetentionPolicy(await response.json());
      setGovernanceMessage({ type: 'success', text: 'Veri saklama politikası kaydedildi.' });
    } catch (error) {
      setGovernanceMessage({ type: 'error', text: error instanceof Error ? error.message : 'Saklama politikası kaydedilemedi.' });
    } finally { setGovernanceBusy(false); }
  };

  const applyRetentionNow = async () => {
    if (!window.confirm('Süresi dolmuş geçmiş kayıtları şimdi kalıcı olarak silmek istiyor musunuz?')) return;
    setGovernanceBusy(true);
    setGovernanceMessage(null);
    try {
      const response = await apiFetch(getApiUrl('/api/enterprise/data-governance/apply'), { method: 'POST', headers: authHeaders() });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error?.message || 'Saklama politikası uygulanamadı.');
      const total = Object.values(payload.deleted || {}).reduce((sum: number, value) => sum + Number(value || 0), 0);
      setGovernanceMessage({ type: 'success', text: `${total} süresi dolmuş geçmiş kaydı silindi.` });
      await fetchData();
    } catch (error) {
      setGovernanceMessage({ type: 'error', text: error instanceof Error ? error.message : 'Saklama politikası uygulanamadı.' });
    } finally { setGovernanceBusy(false); }
  };

  const exportOrganizationData = async () => {
    setGovernanceBusy(true);
    setGovernanceMessage(null);
    try {
      const response = await apiFetch(getApiUrl('/api/enterprise/data-governance/export'), { headers: authHeaders() });
      if (!response.ok) throw new Error(await apiErrorMessage(response, 'Kurum verisi dışa aktarılamadı.'));
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] || 'reai-kurum-verisi.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
      setGovernanceMessage({ type: 'success', text: 'Kurum verisi güvenli JSON paketi olarak indirildi.' });
    } catch (error) {
      setGovernanceMessage({ type: 'error', text: error instanceof Error ? error.message : 'Kurum verisi dışa aktarılamadı.' });
    } finally { setGovernanceBusy(false); }
  };

  // Tabs layout navigation items
  const tumSekmeler = [
    { id: 'connectors', label: 'Veri Bağlantıları', icon: Database },
    { id: 'etl', label: 'Veri Temizleme', icon: GitBranch },
    { id: 'rag', label: 'Belge Arşivi', icon: FileText },
    { id: 'rbac', label: 'Rol ve Yetkiler', icon: Users },
    { id: 'notifications', label: 'Bildirim Kanalları', icon: Bell },
    { id: 'governance', label: 'Veri Yönetişimi', icon: Shield },
    { id: 'audit', label: 'Denetim Günlüğü', icon: History }
  ] as const;
  const tabs = visibleTabs
    ? tumSekmeler.filter((sekme) => visibleTabs.includes(sekme.id))
    : tumSekmeler;
  // Tek bolum gosteriliyorsa sekme sutunu da baslik da anlamsizdir.
  const tekBolum = tabs.length <= 1;
  // Baslik yalnizca BASKA BIR EKRANIN ICINDE gizlenir. Tek bolum acildiginda
  // sayfanin bir basligi olmali; aksi halde masaustunde ekran adsiz kalir
  // (ust cubuk `md:hidden`).
  const basligiGizle = embedded;

  return (
    <div className={cn("mx-auto max-w-7xl space-y-6", embedded ? "" : "p-4 pb-6 md:p-8")}>
      {/* Top Banner */}
      {!basligiGizle && (
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2.5 text-xl font-bold tracking-tight">
            <Shield className={cn("h-6 w-6", isDark ? "text-indigo-400" : "text-indigo-600")} />
            {title ?? 'Kurumsal Yönetim'}
          </h1>
          <p className={cn("text-xs mt-1", isDark ? "text-white/50" : "text-slate-500")}>
            Dış sistem bağlantılarınızı, belge arşivinizi, kimin neyi yapabileceğini ve işlem geçmişini buradan yönetin.
          </p>
        </div>

      </div>
      )}

      {/* Main Grid: Left Tabs / Right Content */}
      <div className={cn("grid gap-8", tekBolum ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-4")}>
        
        {/* Left Side: Navigation Tabs */}
        {!tekBolum && (
        <div className="lg:col-span-1 flex flex-row lg:flex-col gap-2 overflow-x-auto pb-4 lg:pb-0 shrink-0">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={cn(
                "flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-semibold transition-all border whitespace-nowrap lg:w-full",
                activeTab === tab.id
                  ? (isDark 
                      ? "bg-white/10 text-indigo-400 border-white/10" 
                      : "bg-indigo-50 text-indigo-600 border-indigo-100 shadow-sm")
                  : (isDark 
                      ? "bg-transparent border-transparent opacity-60 hover:opacity-100 hover:bg-white/5" 
                      : "bg-transparent border-transparent text-slate-600 hover:bg-slate-50")
              )}
            >
              <tab.icon className="w-4 h-4 shrink-0" />
              {tab.label}
            </button>
          ))}
        </div>
        )}

        {/* Right Side: Tab Workspace */}
        <div className={tekBolum ? undefined : "lg:col-span-3"}>
          
          {/* RBAC Warning Alert for Viewers */}
          {isViewer && (
            <div className="p-4 mb-6 bg-rose-500/10 border border-rose-500/20 text-rose-400 rounded-2xl text-xs font-bold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Viewer rolüyle giriş yaptınız. Platform ayarlarını değiştiremez, veri ekleyemez veya silemezsiniz.</span>
            </div>
          )}

          {/* 1. VERI BAGLANTILARI (CONNECTORS) */}
          {activeTab === 'connectors' && (
            <div className="space-y-6">
              <div className={cn(
                "p-6 rounded-2xl border transition-colors shadow-sm",
                isDark ? "bg-slate-900 border-white/5" : "bg-white border-slate-200"
              )}>
                <h3 className="text-base font-bold mb-3 flex items-center gap-2">
                  <Database className="w-5 h-5 text-indigo-500" />
                  Yeni Veri Konnektörü Ekle
                </h3>
                
                <form onSubmit={handleCreateConnection} className="space-y-4">
                  <div className="flex gap-2" role="group" aria-label="Konnektör tipi">
                    {(['api', 'rest_auth', 'postgresql', 'mysql', 'mssql', 'trendyol', 'turkcell_muhasebe'] as const).map((type) => (
                      <button
                        key={type}
                        type="button"
                        onClick={() => {
                          setNewConnType(type);
                          // Tur degisince port, kullanici kendi degerini
                          // girmediyse o turun varsayilanina gecer.
                          const varsayilanPortlar: Record<string, string> = { postgresql: '5432', mysql: '3306', mssql: '1433' };
                          const varsayilanSorgular: Record<string, string> = {
                            postgresql: 'SELECT * FROM public.sales',
                            mysql: 'SELECT * FROM sales',
                            // Logo tablo adi canli kurulum gorulmeden
                            // varsayilmaz; sema kesfi sorguyu doldurur.
                            mssql: ''
                          };
                          const yeniPort = varsayilanPortlar[type];
                          if (yeniPort) {
                            setNewSqlConfig((current) => {
                              const next = { ...current };
                              if (Object.values(varsayilanPortlar).includes(current.port)) next.port = yeniPort;
                              if (Object.values(varsayilanSorgular).includes(current.query)) {
                                next.query = varsayilanSorgular[type] ?? current.query;
                              }
                              return next;
                            });
                          }
                        }}
                        className={cn(
                          "rounded-lg px-4 py-2 text-xs font-semibold",
                          newConnType === type
                            ? (isDark ? "bg-indigo-600 text-white" : "bg-indigo-600 text-white")
                            : (isDark ? "bg-white/5 text-white/60" : "bg-slate-100 text-slate-500")
                        )}
                      >
                        {connectorTypeLabel(type)}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-bold uppercase tracking-widest opacity-60 mb-2">Bağlantı İsmi</label>
                      <input
                        type="text"
                        required
                        value={newConnName}
                        onChange={(e) => setNewConnName(e.target.value)}
                        className={cn(
                          "w-full px-4 py-3 rounded-xl border text-xs focus:outline-none",
                          isDark ? "bg-slate-900 border-white/10 text-white focus:border-indigo-400" : "bg-slate-50 border-slate-200 text-slate-800 focus:border-indigo-600"
                        )}
                        placeholder="Örn: Satış REST API"
                      />
                    </div>
                    {newConnType === 'api' && <div>
                      <label className="block text-xs font-bold uppercase tracking-widest opacity-60 mb-2">HTTPS REST API Endpoint</label>
                      <input
                        type="url"
                        required
                        value={newConnUrl}
                        onChange={(e) => setNewConnUrl(e.target.value)}
                        className={cn(
                          "w-full px-4 py-3 rounded-xl border text-xs focus:outline-none",
                          isDark ? "bg-slate-900 border-white/10 text-white" : "bg-slate-50 border-slate-200 text-slate-800"
                        )}
                        placeholder="https://api.sirket.com/v1/veri"
                      />
                    </div>}
                  </div>

                  {newConnType === 'rest_auth' && (
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <select
                        value={newRestAuth.vendorPreset}
                        onChange={(event) => setNewRestAuth((current) => applyCommercePreset(current, event.target.value as RestAuthFormState['vendorPreset']))}
                        className={cn("md:col-span-2 rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                      >
                        <option value="none">Özel REST yapılandırması</option>
                        <option value="shopify_orders">Shopify siparişleri — incremental preset</option>
                        <option value="woocommerce_orders">WooCommerce siparişleri — incremental preset</option>
                      </select>
                      <input
                        required
                        value={newRestAuth.url}
                        onChange={(event) => setNewRestAuth((current) => ({ ...current, url: event.target.value }))}
                        className={cn("md:col-span-2 rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="https://api.parasut.com/v4/1234/sales_invoices"
                      />

                      <select
                        value={newRestAuth.authType}
                        onChange={(event) => setNewRestAuth((current) => ({ ...current, authType: event.target.value as RestAuthFormState['authType'] }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                      >
                        <option value="bearer">Bearer token</option>
                        <option value="header">Özel başlık (API key)</option>
                        <option value="basic">Kullanıcı adı / parola</option>
                        <option value="oauth2_client_credentials">OAuth2 (client credentials)</option>
                        <option value="none">Kimlik doğrulama yok</option>
                      </select>

                      <input
                        value={newRestAuth.dataPath}
                        onChange={(event) => setNewRestAuth((current) => ({ ...current, dataPath: event.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="Kayıt listesinin yolu (ör. data)"
                      />

                      {newRestAuth.authType === 'bearer' && (
                        <input required type="password" autoComplete="new-password" value={newRestAuth.token} onChange={(event) => setNewRestAuth((current) => ({ ...current, token: event.target.value }))} className={cn("md:col-span-2 rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Erişim anahtarı (token)" />
                      )}

                      {newRestAuth.authType === 'header' && (
                        <>
                          <input required value={newRestAuth.headerName} onChange={(event) => setNewRestAuth((current) => ({ ...current, headerName: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Başlık adı (X-Api-Key)" />
                          <input required type="password" autoComplete="new-password" value={newRestAuth.token} onChange={(event) => setNewRestAuth((current) => ({ ...current, token: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Başlık değeri" />
                        </>
                      )}

                      {newRestAuth.authType === 'basic' && (
                        <>
                          <input required value={newRestAuth.username} onChange={(event) => setNewRestAuth((current) => ({ ...current, username: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Kullanıcı adı" />
                          <input required type="password" autoComplete="new-password" value={newRestAuth.password} onChange={(event) => setNewRestAuth((current) => ({ ...current, password: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Parola" />
                        </>
                      )}

                      {newRestAuth.authType === 'oauth2_client_credentials' && (
                        <>
                          <input required value={newRestAuth.tokenUrl} onChange={(event) => setNewRestAuth((current) => ({ ...current, tokenUrl: event.target.value }))} className={cn("md:col-span-2 rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Token adresi (https://.../oauth/token)" />
                          <input required value={newRestAuth.clientId} onChange={(event) => setNewRestAuth((current) => ({ ...current, clientId: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Client ID" />
                          <input required type="password" autoComplete="new-password" value={newRestAuth.clientSecret} onChange={(event) => setNewRestAuth((current) => ({ ...current, clientSecret: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Client secret" />
                          <input value={newRestAuth.scope} onChange={(event) => setNewRestAuth((current) => ({ ...current, scope: event.target.value }))} className={cn("md:col-span-2 rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Kapsam (scope) — opsiyonel" />
                        </>
                      )}

                      <select
                        value={newRestAuth.paginationMode}
                        onChange={(event) => setNewRestAuth((current) => ({ ...current, paginationMode: event.target.value as RestAuthFormState['paginationMode'] }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                      >
                        <option value="page">Sayfa numarasıyla sayfalama</option>
                        <option value="offset">Kaydırma (offset) ile sayfalama</option>
                        <option value="cursor">İmleç (cursor) ile sayfalama</option>
                        <option value="record_cursor">Kayıt ID'si ile sayfalama</option>
                        <option value="link">HTTP Link başlığıyla sayfalama</option>
                        <option value="none">Sayfalama yok</option>
                      </select>

                      {newRestAuth.paginationMode !== 'none' && (
                        <input inputMode="numeric" value={newRestAuth.pageSize} onChange={(event) => setNewRestAuth((current) => ({ ...current, pageSize: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Sayfa boyutu (100)" />
                      )}

                      <label className="md:col-span-2 flex items-center gap-2 text-xs font-bold">
                        <input
                          type="checkbox"
                          checked={newRestAuth.incrementalEnabled}
                          onChange={(event) => setNewRestAuth((current) => ({ ...current, incrementalEnabled: event.target.checked }))}
                        />
                        Kalıcı incremental senkron (watermark + benzersiz kayıt anahtarı)
                      </label>
                      {newRestAuth.incrementalEnabled && (
                        <>
                          <input value={newRestAuth.watermarkParam} onChange={(event) => setNewRestAuth((current) => ({ ...current, watermarkParam: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Watermark query parametresi" />
                          <input value={newRestAuth.watermarkField} onChange={(event) => setNewRestAuth((current) => ({ ...current, watermarkField: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Kayıttaki watermark alanı" />
                          <input value={newRestAuth.uniqueKey} onChange={(event) => setNewRestAuth((current) => ({ ...current, uniqueKey: event.target.value }))} className={cn("md:col-span-2 rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Benzersiz kayıt anahtarı (id)" />
                        </>
                      )}

                      <p className="md:col-span-2 text-[10px] opacity-55">
                        Kimlik bilgileri şifrelenerek saklanır ve hiçbir yanıtta geri dönmez. Hedef adres sunucudaki REST izin listesinde bulunmalıdır; özel ağ adreslerine bağlantı kurulmaz.
                      </p>
                    </div>
                  )}

                  {newConnType === 'turkcell_muhasebe' && (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <input required value={newTurkcell.username}
                        onChange={(e) => setNewTurkcell((c) => ({ ...c, username: e.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="Kullanıcı adı (e-posta)" />
                      <input required type="password" value={newTurkcell.password}
                        onChange={(e) => setNewTurkcell((c) => ({ ...c, password: e.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="Parola" />
                      <select value={newTurkcell.direction}
                        onChange={(e) => setNewTurkcell((c) => ({ ...c, direction: e.target.value === 'gelen' ? 'gelen' : 'giden' }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-white")}>
                        <option value="giden">Giden faturalar (satış)</option>
                        <option value="gelen">Gelen faturalar (alış)</option>
                      </select>
                      <label className="flex items-center gap-2 text-xs">
                        <input type="checkbox" checked={newTurkcell.useTestEnvironment}
                          onChange={(e) => setNewTurkcell((c) => ({ ...c, useTestEnvironment: e.target.checked }))}
                          className="h-4 w-4" />
                        Test ortamı
                      </label>
                      <p className="md:col-span-2 text-[10px] opacity-60">
                        Test ortamı işaretliyken canlı muhasebe verinize hiç dokunulmaz. Bağlantı yalnızca fatura listesini okur; Turkcell e-Şirket tarafına veri yazılmaz.
                      </p>
                    </div>
                  )}

                  {newConnType === 'trendyol' && (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      <input required inputMode="numeric" value={newTrendyol.sellerId}
                        onChange={(event) => setNewTrendyol((current) => ({ ...current, sellerId: event.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="Satıcı numarası (Supplier ID)" />
                      <input required inputMode="numeric" value={newTrendyol.lookbackDays}
                        onChange={(event) => setNewTrendyol((current) => ({ ...current, lookbackDays: event.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="Kaç gün geriye bakılsın (365)" />
                      <input required value={newTrendyol.apiKey}
                        onChange={(event) => setNewTrendyol((current) => ({ ...current, apiKey: event.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="API anahtarı" />
                      <input required type="password" value={newTrendyol.apiSecret}
                        onChange={(event) => setNewTrendyol((current) => ({ ...current, apiSecret: event.target.value }))}
                        className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}
                        placeholder="API gizli anahtarı" />
                      <p className="md:col-span-2 text-[10px] opacity-60">
                        Bu bilgiler Trendyol satıcı panelindeki “Entegrasyon Bilgileri” bölümünde, yönetici kullanıcıyla giriş yapıldığında görünür.
                        Uzun geçmiş tahmin kalitesini yükseltir; siparişler tarih pencerelerine bölünerek çekilir.
                      </p>
                    </div>
                  )}

                  {(newConnType === 'postgresql' || newConnType === 'mysql' || newConnType === 'mssql') && (
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                      <input required value={newSqlConfig.host} onChange={(event) => setNewSqlConfig((current) => ({ ...current, host: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Veritabanı hostu" />
                      <input required inputMode="numeric" value={newSqlConfig.port} onChange={(event) => setNewSqlConfig((current) => ({ ...current, port: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder={newConnType === 'mysql' ? '3306' : newConnType === 'mssql' ? '1433' : '5432'} />
                      <input required value={newSqlConfig.database} onChange={(event) => setNewSqlConfig((current) => ({ ...current, database: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Veritabanı adı" />
                      <input required value={newSqlConfig.username} onChange={(event) => setNewSqlConfig((current) => ({ ...current, username: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Salt-okunur kullanıcı" />
                      <input required type="password" autoComplete="new-password" value={newSqlConfig.password} onChange={(event) => setNewSqlConfig((current) => ({ ...current, password: event.target.value }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder="Parola" />
                      <select value={newSqlConfig.sslMode} onChange={(event) => setNewSqlConfig((current) => ({ ...current, sslMode: event.target.value as 'require' | 'verify-full' }))} className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")}>
                        <option value="require">SSL zorunlu</option>
                        <option value="verify-full">SSL sertifikasını doğrula</option>
                      </select>

                      {newConnType === 'mssql' && (
                        <MsSqlSchemaExplorer
                          isDark={isDark}
                          isAdmin={isAdmin}
                          busy={isDiscoveringSchema}
                          catalog={msSqlSchema}
                          filteredTables={filteredSchemaTables}
                          search={schemaSearch}
                          selectedTableKey={selectedSchemaTableKey}
                          selectedTable={selectedSchemaTable}
                          selectedColumns={selectedSchemaColumns}
                          onDiscover={() => void handleDiscoverMsSqlSchema()}
                          onSearch={setSchemaSearch}
                          onSelectTable={selectMsSqlSchemaTable}
                          onSelectColumns={applyMsSqlColumnSelection}
                        />
                      )}

                      <label className="md:col-span-2 text-[10px] font-bold uppercase tracking-widest opacity-60">
                        {newConnType === 'mssql' ? 'Sistem tarafından üretilen salt-okunur sorgu' : 'Salt-okunur sorgu'}
                      </label>
                      <textarea required rows={4} value={newSqlConfig.query} onChange={(event) => {
                        setNewSqlConfig((current) => ({ ...current, query: event.target.value }));
                        setPreview(null);
                      }} className={cn("md:col-span-2 rounded-xl border px-4 py-3 font-mono text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-slate-50")} placeholder={newConnType === 'mysql' ? 'SELECT order_date, product, quantity, revenue FROM sales' : newConnType === 'mssql' ? 'Önce “Tabloları bul” ile tablo ve kolon seçin; sorgu otomatik oluşur.' : 'SELECT tarih, urun, adet, ciro FROM public.sales'} />
                      <p className="md:col-span-2 text-[10px] opacity-55">Yalnızca salt-okunur SELECT sorguları çalışır. Host ayrıca sunucudaki SQL izin listesinde bulunmalıdır.</p>
                    </div>
                  )}

                  {/* Muhasebe bağlaması — her konnektör tipinde geçerli */}
                  <div className={cn(
                    "rounded-xl border p-3",
                    isDark ? "border-white/10 bg-white/[0.03]" : "border-slate-200 bg-slate-50"
                  )}>
                    <label className="flex items-center gap-2 text-xs font-bold">
                      <input
                        type="checkbox"
                        checked={newAccounting.enabled}
                        onChange={(event) => {
                          setNewAccounting((current) => ({ ...current, enabled: event.target.checked }));
                          setPreview(null);
                        }}
                        className="h-4 w-4"
                      />
                      Bu bir muhasebe kaynağı
                    </label>
                    <p className="mt-1 text-[10px] opacity-60">
                      İşaretlerseniz her veri yenilemesinde kayıtlar otomatik olarak muhasebe biçimine çevrilir; ayrıca "Muhasebe Aktar" ekranına gitmeniz gerekmez.
                    </p>

                    {newAccounting.enabled && (
                      <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                        <select
                          value={newAccounting.profileKey}
                          onChange={(event) => {
                            setNewAccounting((current) => ({
                              ...current,
                              profileKey: event.target.value,
                              mapping: event.target.value ? {} : current.mapping
                            }));
                            setPreview(null);
                          }}
                          className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-white")}
                        >
                          <option value="">Şablonu otomatik bul</option>
                          {accountingProfiles.map((profile) => (
                            <option key={profile.key} value={profile.key}>{profile.label}</option>
                          ))}
                        </select>
                        <select
                          value={newAccounting.defaultDocumentType}
                          onChange={(event) => {
                            setNewAccounting((current) => ({ ...current, defaultDocumentType: event.target.value }));
                            setPreview(null);
                          }}
                          className={cn("rounded-xl border px-4 py-3 text-xs", isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-white")}
                        >
                          <option value="">Belge türü: kolondan</option>
                          <option value="sales_invoice">Tümü: Satış faturası</option>
                          <option value="purchase_invoice">Tümü: Alış faturası</option>
                          <option value="expense">Tümü: Gider</option>
                          <option value="payment_in">Tümü: Tahsilat</option>
                          <option value="payment_out">Tümü: Ödeme</option>
                        </select>
                      </div>
                    )}

                    {newAccounting.enabled && isSqlConnection && accountingColumns.length > 0 && (
                      <AccountingConnectorMapper
                        isDark={isDark}
                        columns={accountingColumns}
                        selections={newAccounting.mapping ?? {}}
                        onChange={(field: CanonicalField, column: string) => {
                          setNewAccounting((current) => ({
                            ...current,
                            profileKey: '',
                            mapping: { ...(current.mapping ?? {}), [field]: column }
                          }));
                          setPreview(null);
                        }}
                      />
                    )}
                  </div>

                  {connMessage && (
                    <div className={cn(
                      "p-3 rounded-xl text-xs font-bold flex items-center gap-2",
                      connMessage.type === 'success' 
                        ? (isDark ? "bg-emerald-500/10 text-emerald-400" : "bg-emerald-50 text-emerald-600")
                        : (isDark ? "bg-rose-500/10 text-rose-400" : "bg-rose-50 text-rose-600")
                    )}>
                      <Check className="w-4 h-4 shrink-0" />
                      <span>{connMessage.text}</span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="submit"
                    disabled={isTestingConn || !isAdmin || sqlAccountingNeedsValidation}
                    className={cn(
                      "px-6 py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 shadow-sm flex items-center gap-2",
                      isDark
                        ? "bg-indigo-600 text-white hover:bg-indigo-500"
                        : "bg-indigo-600 text-white hover:bg-indigo-700",
                      (isViewer || sqlAccountingNeedsValidation) && "opacity-50 cursor-not-allowed"
                    )}
                  >
                    <Plus className="w-4 h-4" />
                    {isTestingConn ? 'Kaydediliyor...' : `${connectorTypeLabel(newConnType)} Bağlantısını Kaydet`}
                  </button>

                  {/*
                    Onizleme yalnizca SQL konnektorlerinde sunulur: REST
                    tarafinda henuz ayni guvenli okuma yolu yok ve olmayan bir
                    ozelligi buton olarak gostermek kullaniciyi yaniltir.
                  */}
                  {(newConnType === 'postgresql' || newConnType === 'mysql' || newConnType === 'mssql') && (
                    <button
                      type="button"
                      onClick={() => void handlePreviewConnection()}
                      disabled={isPreviewing || !isAdmin}
                      className={cn(
                        "px-5 py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 flex items-center gap-2 border",
                        isDark
                          ? "border-white/15 text-white hover:bg-white/5"
                          : "border-slate-300 text-slate-700 hover:bg-slate-100",
                        (isViewer || !isAdmin) && "opacity-50 cursor-not-allowed"
                      )}
                    >
                      <Play className="w-4 h-4" />
                      {isPreviewing ? 'Bağlanılıyor...' : 'Kaydetmeden dene'}
                    </button>
                  )}
                  </div>

                  {sqlAccountingNeedsValidation && (
                    <p className="text-[10px] text-amber-600 dark:text-amber-300">
                      Muhasebe kaynağını kaydetmeden önce “Kaydetmeden dene” ile eşlemenin belge ürettiğini doğrulayın.
                    </p>
                  )}

                  {preview && <ConnectionPreviewPanel preview={preview} isDark={isDark} />}
                </form>
              </div>

              {/* Active Connectors List */}
              <div className="space-y-4">
                <h4 className="text-sm font-bold uppercase tracking-widest opacity-60">Tanımlı Veri Konnektörleri</h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {connections.map((conn) => {
                    const cfg = parseConnectionConfig(conn.config);
                    return (
                      <div
                        key={conn.id}
                        className={cn(
                          "p-5 rounded-2xl border flex flex-col justify-between transition-colors shadow-sm",
                          isDark ? "bg-slate-900 border-white/5" : "bg-white border-slate-200"
                        )}
                      >
                        <div>
                          <div className="flex items-center justify-between mb-3">
                            <span className={cn(
                              "px-2.5 py-1 rounded-lg text-[10px] font-black uppercase tracking-wider",
                              isDark ? "bg-sky-500/10 text-sky-400" : "bg-sky-50 text-sky-600"
                            )}>
                              {connectorTypeLabel(conn.type as ConnectorType)}
                            </span>
                            <span className="text-[10px] opacity-40">ID: {conn.id}</span>
                          </div>
                          
                          <h5 className="font-bold text-sm">{conn.name}</h5>
                          <p className="text-[10px] opacity-50 mt-1 truncate">
                            {conn.type === 'postgresql' || conn.type === 'mysql' || conn.type === 'mssql'
                              ? `Sunucu: ${String(cfg.host || '—')}:${String(cfg.port || (conn.type === 'mysql' ? 3306 : conn.type === 'mssql' ? 1433 : 5432))} / ${String(cfg.database || '—')}`
                              : conn.type === 'rest_auth'
                                ? `Endpoint: ${String(cfg.url || '—')} · Kimlik: ${String(cfg.authType || '—')}`
                                : `Endpoint: ${String(cfg.url || 'Yapılandırma kullanılamıyor')}`}
                          </p>
                          {conn.accountingConfigured && (
                            <p className="mt-2 inline-flex rounded-full bg-emerald-500/10 px-2 py-1 text-[9px] font-bold text-emerald-600 dark:text-emerald-300">
                              Otomatik muhasebe eşlemesi etkin
                            </p>
                          )}

                          <div className={cn(
                            "mt-4 space-y-3 rounded-xl border p-3",
                            isDark ? "border-white/10 bg-white/[0.03]" : "border-slate-200 bg-slate-50"
                          )}>
                            <div className="flex items-center justify-between gap-3">
                              <span className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-wider opacity-70">
                                <Clock className="h-3.5 w-3.5" /> Otomatik Yenileme
                              </span>
                              <span className={cn(
                                "rounded-full px-2 py-1 text-[9px] font-black uppercase",
                                conn.schedule_enabled
                                  ? "bg-emerald-500/10 text-emerald-500"
                                  : "bg-slate-500/10 text-slate-400"
                              )}>
                                {conn.schedule_enabled ? 'Etkin' : 'Kapalı'}
                              </span>
                            </div>
                            <div className="flex gap-2">
                              <select
                                aria-label={`${conn.name} yenileme aralığı`}
                                value={scheduleDrafts[conn.id] || conn.schedule_interval_minutes || 60}
                                disabled={!isAdmin || Boolean(conn.schedule_enabled)}
                                onChange={(event) => setScheduleDrafts((current) => ({
                                  ...current,
                                  [conn.id]: Number(event.target.value)
                                }))}
                                className={cn(
                                  "min-w-0 flex-1 rounded-lg border px-2 py-2 text-[10px] font-bold outline-none",
                                  isDark ? "border-white/10 bg-slate-900 text-white" : "border-slate-200 bg-white text-slate-700",
                                  (!isAdmin || Boolean(conn.schedule_enabled)) && "opacity-60"
                                )}
                              >
                                <option value={15}>15 dakikada bir</option>
                                <option value={30}>30 dakikada bir</option>
                                <option value={60}>Saatlik</option>
                                <option value={360}>6 saatte bir</option>
                                <option value={1440}>Günlük</option>
                              </select>
                              <button
                                type="button"
                                disabled={!isAdmin || busyConnectionId === conn.id || conn.encryptionStatus !== 'encrypted'}
                                onClick={() => void handleScheduleConnection(conn)}
                                className={cn(
                                  "rounded-lg px-3 py-2 text-[9px] font-black uppercase tracking-wider",
                                  conn.schedule_enabled
                                    ? "bg-rose-500/10 text-rose-500"
                                    : "bg-indigo-500/10 text-indigo-500",
                                  (!isAdmin || busyConnectionId === conn.id || conn.encryptionStatus !== 'encrypted') && "cursor-not-allowed opacity-40"
                                )}
                              >
                                {conn.schedule_enabled ? 'Kapat' : 'Etkinleştir'}
                              </button>
                            </div>
                            <div className="space-y-1 text-[9px] opacity-55">
                              <p>
                                Son deneme: {conn.last_synced_at ? new Date(conn.last_synced_at).toLocaleString('tr-TR') : 'Henüz çalışmadı'}
                                {conn.last_sync_status && (
                                  <span className={cn("ml-2 font-bold", conn.last_sync_status === 'success' ? "text-emerald-500" : "text-rose-500")}>
                                    {conn.last_sync_status === 'success' ? 'Başarılı' : 'Hatalı'}
                                  </span>
                                )}
                              </p>
                              {conn.schedule_enabled && conn.next_sync_at && (
                                <p>Sonraki çalışma: {new Date(conn.next_sync_at).toLocaleString('tr-TR')}</p>
                              )}
                              {conn.last_sync_status === 'failure' && conn.last_sync_error && (
                                <p className="text-rose-500">{conn.last_sync_error}</p>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 border-t border-dashed border-white/10 pt-4 mt-4">
                          <button
                            disabled={isViewer || busyConnectionId === conn.id || conn.encryptionStatus !== 'encrypted'}
                            onClick={() => handleIngestConnection(conn.id)}
                            className={cn(
                              "flex flex-1 items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-[10px] font-bold uppercase tracking-wider transition-all",
                              isDark ? "bg-white/5 hover:bg-white/10 text-white" : "bg-slate-100 hover:bg-slate-200 text-slate-700",
                              (isViewer || busyConnectionId === conn.id || conn.encryptionStatus !== 'encrypted') && "opacity-40 cursor-not-allowed"
                            )}
                          >
                            <RefreshCw className={cn("w-3.5 h-3.5", busyConnectionId === conn.id && "animate-spin")} />
                            Şimdi Yenile
                          </button>

                          <button
                            type="button"
                            onClick={() => void toggleSyncHistory(conn.id)}
                            aria-expanded={expandedConnectionId === conn.id}
                            className={cn(
                              "flex items-center gap-1 rounded-lg px-3 py-2 text-[10px] font-bold uppercase",
                              isDark ? "bg-white/5 text-white" : "bg-slate-100 text-slate-700"
                            )}
                          >
                            Geçmiş
                            {expandedConnectionId === conn.id ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                          </button>

                          <button
                            disabled={!isAdmin}
                            onClick={() => handleDeleteConnection(conn.id)}
                            className={cn(
                              "p-2 text-rose-500 hover:bg-rose-500/10 rounded-lg transition-colors",
                              isViewer && "opacity-40 cursor-not-allowed"
                            )}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>

                        {expandedConnectionId === conn.id && (
                          <div className={cn(
                            "mt-3 max-h-48 space-y-2 overflow-y-auto rounded-xl border p-3",
                            isDark ? "border-white/10 bg-black/20" : "border-slate-200 bg-slate-50"
                          )}>
                            {(syncRuns[conn.id] || []).map((run) => (
                              <div key={run.id} className="flex items-start justify-between gap-3 border-b border-white/5 pb-2 text-[9px] last:border-0 last:pb-0">
                                <div>
                                  <p className={cn("font-bold", run.status === 'success' ? "text-emerald-500" : "text-rose-500")}>
                                    {run.status === 'success' ? 'Başarılı' : 'Başarısız'}
                                  </p>
                                  <p className="mt-0.5 opacity-55">{new Date(run.finished_at).toLocaleString('tr-TR')}</p>
                                  {run.error_message && <p className="mt-1 text-rose-500">{run.error_message}</p>}
                                </div>
                                {run.status === 'success' && (
                                  <span className="whitespace-nowrap opacity-55">{run.row_count} satır · {run.column_count} kolon</span>
                                )}
                              </div>
                            ))}
                            {(syncRuns[conn.id] || []).length === 0 && (
                              <p className="py-2 text-center text-[9px] opacity-45">Henüz eşitleme geçmişi yok.</p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* 2. ETL IS AKISI (DATA TRANSFORMATION) */}
          {activeTab === 'etl' && (
            <div className={cn(
              "p-6 rounded-2xl border transition-colors shadow-sm space-y-6",
              isDark ? "bg-slate-900 border-white/5" : "bg-white border-slate-200"
            )}>
              <div>
                <h3 className="text-base font-bold flex items-center gap-2">
                  <GitBranch className="w-5 h-5 text-emerald-500" />
                  Gelişmiş ETL Pipeline Motoru
                </h3>
                <p className="text-xs opacity-60 mt-1">
                  Pipeline otomatik çalışmaz. Yalnızca seçtiğiniz adımlar, açık onayınızdan sonra uygulanır; tekrar eden satırlar kendiliğinden silinmez.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                {/* Operations Selector */}
                <div className="space-y-4">
                  <h4 className="text-sm font-bold uppercase tracking-widest opacity-60">ETL Adımları</h4>
                  
                  <div className="space-y-2">
                    {[
                      { id: 'imputation', label: 'Eksik Değerleri Tamamla', desc: 'Boş hücreleri, o kolonun ortanca değeriyle doldurur.' },
                      { id: 'type_sync', label: 'Veri Tipi Senkronizasyonu (Schema Mapping)', desc: 'Sayısal ve tarihsel kolonları standartlaştırır.' },
                      { id: 'anomaly_clean', label: 'Aykırı Değer Temizliği (Anomaly Removal)', desc: 'Aşırı yüksek veya alçak uç değerleri budar.' },
                      { id: 'dataset_merge', label: 'Çoklu Kaynak Birleştirme (Join/Merge)', desc: 'Aktif datasetleri tek şemada birleştirir.' }
                    ].map(op => (
                      <label
                        key={op.id}
                        className={cn(
                          "flex items-start gap-3 p-4 rounded-xl border cursor-pointer transition-colors",
                          etlOps.includes(op.id)
                            ? (isDark ? "bg-emerald-500/5 border-emerald-500/30" : "bg-emerald-50/50 border-emerald-300")
                            : (isDark ? "bg-white/5 border-white/5" : "bg-slate-50 border-slate-100")
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={etlOps.includes(op.id)}
                          onChange={() => {
                            setEtlOps(prev => prev.includes(op.id) ? prev.filter(x => x !== op.id) : [...prev, op.id]);
                          }}
                          className="mt-1 accent-emerald-500"
                        />
                        <div>
                          <p className="text-xs font-bold">{op.label}</p>
                          <p className="text-[10px] opacity-50 mt-0.5">{op.desc}</p>
                        </div>
                      </label>
                    ))}
                  </div>

                  <button
                    onClick={handleRunEtl}
                    disabled={isEtlRunning || isViewer || etlOps.length === 0}
                    className={cn(
                      "w-full py-3 rounded-xl text-sm font-semibold transition-all duration-200 shadow-sm flex items-center justify-center gap-2",
                      isDark
                        ? "bg-indigo-600 text-white hover:bg-indigo-500"
                        : "bg-indigo-600 text-white hover:bg-indigo-700",
                      (isViewer || etlOps.length === 0) && "opacity-50 cursor-not-allowed"
                    )}
                  >
                    <Play className="w-4 h-4 fill-current" />
                    {isEtlRunning ? 'Pipeline Çalıştırılıyor...' : 'Pipeline İş Akışını Başlat'}
                  </button>
                </div>

                {/* Pipeline visual diagram */}
                <div className={cn(
                  "p-5 rounded-2xl border flex flex-col justify-center items-center gap-4 text-center min-h-[300px]",
                  isDark ? "bg-white/5 border-white/5" : "bg-slate-50 border-slate-100"
                )}>
                  {isEtlRunning ? (
                    <div className="space-y-3">
                      <RefreshCw className="w-10 h-10 animate-spin text-emerald-500 mx-auto" />
                      <p className="text-xs font-bold">ETL Modülü veri kümelerini normalize ediyor...</p>
                    </div>
                  ) : etlMessage ? (
                    <div className="space-y-3">
                      {etlMessage.type === 'success'
                        ? <CheckCircle className="w-12 h-12 text-emerald-500 mx-auto" />
                        : <AlertTriangle className="w-12 h-12 text-rose-500 mx-auto" />}
                      <p className={cn("text-xs font-bold", etlMessage.type === 'success' ? "text-emerald-500" : "text-rose-500")}>{etlMessage.text}</p>
                      <p className="text-[10px] opacity-50">Sonuçlar yalnızca tamamlanan dönüşüm adımlarına dayanır; kaynak veri setleri korunur.</p>
                    </div>
                  ) : (
                    <div className="space-y-4 max-w-xs">
                      <div className="w-12 h-12 rounded-full bg-indigo-500/10 text-indigo-500 flex items-center justify-center mx-auto">
                        <GitBranch className="w-6 h-6" />
                      </div>
                      <h5 className="font-bold text-xs uppercase tracking-widest">Pipeline Yapılandırıcı</h5>
                      <p className="text-[10px] opacity-50">
                        Sol taraftan uygulamak istediğiniz ETL veri mühendisliği dönüşümlerini seçip pipeline iş akışını tetikleyin.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 3. RAG & PDF HAVUZU */}
          {activeTab === 'rag' && (
            <div className="space-y-6">
              <div className={cn(
                "p-6 rounded-2xl border transition-colors shadow-sm",
                isDark ? "bg-slate-900 border-white/5" : "bg-white border-slate-200"
              )}>
                <h3 className="text-base font-bold mb-2 flex items-center gap-2">
                  <FileText className="w-5 h-5 text-indigo-500" />
                  Doküman Destekli Arama Havuzu
                </h3>
                <p className="text-xs opacity-60 mb-6">
                  PDF veya TXT kurumsal belgeleri yükleyin. Belgeler yerel olarak metin parçalarına ayrılır; ilgili parçalar AI sorgularında bağlam olarak seçilir.
                </p>

                {/* Upload drag-drop area */}
                <div className={cn(
                  "border-2 border-dashed rounded-2xl p-8 text-center transition-all duration-200 cursor-pointer relative",
                  isDark 
                    ? "border-white/10 hover:border-indigo-400 hover:bg-white/5" 
                    : "border-slate-300 hover:border-indigo-600 hover:bg-slate-50"
                )}>
                  <input
                    type="file"
                    disabled={isViewer}
                    accept=".pdf,.txt"
                    onChange={handleUploadDocument}
                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
                  />
                  <div className="space-y-3">
                    <Upload className="w-10 h-10 mx-auto text-indigo-500" />
                    <div>
                      <p className="text-xs font-bold">
                        {isUploadingDoc ? 'Doküman Yükleniyor & İndeksleniyor...' : 'Bir PDF veya TXT dosyası seçin veya sürükleyin'}
                      </p>
                      <p className="text-[10px] opacity-40 mt-1">Maksimum dosya boyutu: 10MB</p>
                    </div>
                  </div>
                </div>

                {docMessage && (
                  <div className={cn(
                    "p-3 mt-4 rounded-xl text-xs font-bold flex items-center gap-2",
                    docMessage.type === 'success' 
                      ? (isDark ? "bg-emerald-500/10 text-emerald-400" : "bg-emerald-50 text-emerald-600")
                      : (isDark ? "bg-rose-500/10 text-rose-400" : "bg-rose-50 text-rose-600")
                  )}>
                    <Check className="w-4 h-4 shrink-0" />
                    <span>{docMessage.text}</span>
                  </div>
                )}
              </div>

              {/* Indexed document list */}
              <div className="space-y-4">
                <h4 className="text-sm font-bold uppercase tracking-widest opacity-60">İndekslenmiş Kurumsal Dokümanlar</h4>
                <div className={cn(
                  "border rounded-2xl overflow-hidden shadow-sm",
                  isDark ? "border-white/5 bg-slate-900" : "border-slate-200 bg-white"
                )}>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className={cn(
                          "border-b font-bold uppercase tracking-wider text-[10px]",
                          isDark ? "border-white/10 bg-white/5 text-white/50" : "border-slate-100 bg-slate-50 text-slate-500"
                        )}>
                          <th className="py-4 px-6">Dosya Adı</th>
                          <th className="py-4 px-6">Parça (Chunk) Sayısı</th>
                          <th className="py-4 px-6">Durum</th>
                          <th className="py-4 px-6">Yüklenme Tarihi</th>
                          <th className="py-4 px-6 text-right">Aksiyon</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5">
                        {documents.map((doc) => (
                          <tr key={doc.id} className={isDark ? "hover:bg-white/5" : "hover:bg-slate-50"}>
                            <td className="py-4 px-6 font-bold flex items-center gap-2">
                              <FileText className="w-4 h-4 text-indigo-400" />
                              {doc.filename}
                            </td>
                            <td className="py-4 px-6">{doc.chunks_count} parça</td>
                            <td className="py-4 px-6">
                              <span className={cn(
                                "px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider",
                                documentIndexTone(doc.status, isDark)
                              )}>
                                {documentIndexLabel(doc.status)}
                              </span>
                              {doc.status === 'partial' && (
                                <p className="mt-1 text-[10px] opacity-60">
                                  Anlamsal arama kapalı; kelime aramasıyla çalışıyor.
                                </p>
                              )}
                              {doc.index_error && (
                                <p className="mt-1 max-w-[280px] text-[10px] text-rose-400" title={doc.index_error}>
                                  {String(doc.index_error).slice(0, 90)}
                                </p>
                              )}
                            </td>
                            <td className="py-4 px-6 opacity-60">
                              {new Date(doc.created_at).toLocaleDateString('tr-TR')}
                            </td>
                            <td className="py-4 px-6 text-right">
                              <button
                                disabled={!isAdmin}
                                onClick={() => handleDeleteDoc(doc.id)}
                                className={cn(
                                  "p-2 text-rose-500 hover:bg-rose-500/10 rounded-lg transition-colors",
                                  isViewer && "opacity-40 cursor-not-allowed"
                                )}
                              >
                                <Trash2 className="w-4.5 h-4.5" />
                              </button>
                            </td>
                          </tr>
                        ))}
                        {documents.length === 0 && (
                          <tr>
                            <td colSpan={5} className="py-8 text-center opacity-40">
                              Henüz belge yüklenmemiş.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 4. ROL BAZLI YETKILENDIRME (RBAC) */}
          {activeTab === 'rbac' && (
            <div className={cn(
              "p-6 rounded-2xl border transition-colors shadow-sm space-y-6",
              isDark ? "bg-slate-900 border-white/5" : "bg-white border-slate-200"
            )}>
              <div>
                <h3 className="text-base font-bold flex items-center gap-2">
                  <Users className="w-5 h-5 text-indigo-500" />
                  Granular Rol Bazlı Erişim Yetkileri (RBAC)
                </h3>
                <p className="text-xs opacity-60 mt-1">
                  Rolünüz sunucu tarafında uygulanır. Rol değişikliklerini yalnızca yetkili yönetici API üzerinden yapabilir.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {[
                  { role: 'admin', label: 'Administrator', desc: 'Tam Yetki: Veri yazma, silme, konnektör ekleme ve yetkilendirmeleri yapabilir.' },
                  { role: 'analyst', label: 'Analyst', desc: 'Veri Analiz Yetkisi: Veri ekleyebilir ve inceleyebilir, ancak konnektörleri silemez.' },
                  { role: 'viewer', label: 'Viewer (Sınırlı)', desc: 'Salt Okunur Yetki: Veri setlerini inceleyebilir, ancak hiçbir silme/ekleme operasyonu yapamaz.' }
                ].map(r => (
                  <div
                    key={r.role}
                    className={cn(
                      "p-5 rounded-2xl border text-left flex flex-col justify-between",
                      user.role.toLowerCase() === r.role 
                        ? (isDark ? "bg-indigo-400/5 border-indigo-400 text-white" : "bg-indigo-50/50 border-indigo-600 text-indigo-900")
                        : (isDark ? "bg-white/5 border-white/5 hover:bg-white/10" : "bg-slate-50 border-slate-100 hover:bg-slate-100/50")
                    )}
                  >
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <span className="font-bold text-sm">{r.label}</span>
                        {user.role.toLowerCase() === r.role && <CheckCircle className="w-4 h-4 text-emerald-500" />}
                      </div>
                      <p className="text-[10px] opacity-50 leading-relaxed">{r.desc}</p>
                    </div>
                    <span className="text-[10px] font-bold uppercase tracking-widest mt-6 opacity-60">
                      {user.role.toLowerCase() === r.role ? 'Aktif Rol' : 'Yönetici Tarafından Atanabilir'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'notifications' && (
            <div className={cn(
              'space-y-6 rounded-2xl border p-6 shadow-sm',
              isDark ? 'border-white/5 bg-slate-900' : 'border-slate-200 bg-white'
            )}>
              <div>
                <h3 className="flex items-center gap-2 text-base font-bold"><Bell className="h-5 w-5 text-indigo-500" /> İş Bildirim Kanalları</h3>
                <p className="mt-1 text-xs opacity-60">KPI, veri eşitleme ve abonelik olaylarını kurum yöneticilerine e-posta, Slack veya Teams üzerinden iletin.</p>
              </div>

              <div className="grid gap-4 md:grid-cols-3">
                <label className={cn('rounded-xl border p-4', isDark ? 'border-white/10 bg-white/5' : 'border-slate-200 bg-slate-50')}>
                  <span className="flex items-center justify-between text-xs font-bold"><span>Yönetici e-postaları</span><input type="checkbox" checked={notificationSettings.emailEnabled} disabled={!isAdmin} onChange={(event) => setNotificationSettings((current) => ({ ...current, emailEnabled: event.target.checked }))} /></span>
                  <p className="mt-2 text-[10px] opacity-50">Resend ve doğrulanmış gönderen adresi kullanılır.</p>
                </label>
                <div className={cn('rounded-xl border p-4', isDark ? 'border-white/10 bg-white/5' : 'border-slate-200 bg-slate-50')}>
                  <p className="text-xs font-bold">Slack {notificationSettings.slackConfigured && <span className="text-emerald-500">· bağlı</span>}</p>
                  <input type="url" value={slackWebhook} disabled={!isAdmin || removeSlack} onChange={(event) => setSlackWebhook(event.target.value)} className={cn('mt-3 w-full rounded-lg border px-3 py-2 text-xs', isDark ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-white')} placeholder="https://hooks.slack.com/services/..." />
                  {notificationSettings.slackConfigured && <label className="mt-2 flex items-center gap-2 text-[10px]"><input type="checkbox" checked={removeSlack} onChange={(event) => setRemoveSlack(event.target.checked)} /> Kayıtlı Slack kanalını kaldır</label>}
                </div>
                <div className={cn('rounded-xl border p-4', isDark ? 'border-white/10 bg-white/5' : 'border-slate-200 bg-slate-50')}>
                  <p className="text-xs font-bold">Microsoft Teams {notificationSettings.teamsConfigured && <span className="text-emerald-500">· bağlı</span>}</p>
                  <input type="url" value={teamsWebhook} disabled={!isAdmin || removeTeams} onChange={(event) => setTeamsWebhook(event.target.value)} className={cn('mt-3 w-full rounded-lg border px-3 py-2 text-xs', isDark ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-white')} placeholder="https://...webhook.office.com/..." />
                  {notificationSettings.teamsConfigured && <label className="mt-2 flex items-center gap-2 text-[10px]"><input type="checkbox" checked={removeTeams} onChange={(event) => setRemoveTeams(event.target.checked)} /> Kayıtlı Teams kanalını kaldır</label>}
                </div>
              </div>

              <div>
                <p className="text-[10px] font-bold uppercase tracking-widest opacity-55">Gönderilecek olaylar</p>
                <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {[
                    ['kpi_breach', 'KPI eşik ihlali'],
                    ['kpi_recovery', 'KPI yeniden sağlıklı'],
                    ['connector_failure', 'Konnektör hatası'],
                    ['connector_recovery', 'Konnektör düzeldi'],
                    ['billing', 'Abonelik ve ödeme'],
                  ].map(([event, label]) => (
                    <label key={event} className={cn('flex items-center gap-3 rounded-lg border px-3 py-2 text-xs', isDark ? 'border-white/10' : 'border-slate-200')}>
                      <input type="checkbox" disabled={!isAdmin} checked={notificationSettings.events.includes(event as BusinessAlertEvent)} onChange={() => toggleNotificationEvent(event as BusinessAlertEvent)} />
                      {label}
                    </label>
                  ))}
                </div>
              </div>

              {notificationMessage && <div className={cn('rounded-xl px-4 py-3 text-xs font-bold', notificationMessage.type === 'success' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-rose-500/10 text-rose-500')}>{notificationMessage.text}</div>}
              <div className="flex flex-wrap gap-3">
                <button type="button" disabled={!isAdmin || notificationBusy} onClick={() => void saveNotifications()} className={cn('inline-flex items-center gap-2 rounded-xl px-5 py-3 text-xs font-bold uppercase', isDark ? 'bg-indigo-600 text-white' : 'bg-indigo-600 text-white', (!isAdmin || notificationBusy) && 'opacity-40')}><Check className="h-4 w-4" /> Kaydet</button>
                <button type="button" disabled={!isAdmin || notificationBusy} onClick={() => void testNotifications()} className={cn('inline-flex items-center gap-2 rounded-xl border px-5 py-3 text-xs font-bold uppercase', isDark ? 'border-white/15' : 'border-slate-300', (!isAdmin || notificationBusy) && 'opacity-40')}><Send className="h-4 w-4" /> Test gönder</button>
              </div>
            </div>
          )}

          {activeTab === 'governance' && (
            <div className={cn('space-y-6 rounded-2xl border p-6 shadow-sm', isDark ? 'border-white/5 bg-slate-900' : 'border-slate-200 bg-white')}>
              <div>
                <h3 className="flex items-center gap-2 text-base font-bold"><Shield className="h-5 w-5 text-emerald-500" /> Veri Saklama ve Taşınabilirlik</h3>
                <p className="mt-1 text-xs opacity-60">KVKK/GDPR operasyonları için geçmiş kayıt saklama süresini yönetin ve kurum verisinin taşınabilir kopyasını alın.</p>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                <label className={cn('rounded-xl border p-4', isDark ? 'border-white/10 bg-white/5' : 'border-slate-200 bg-slate-50')}>
                  <span className="flex items-center justify-between text-xs font-bold"><span>Otomatik geçmiş temizliği</span><input type="checkbox" disabled={!isAdmin} checked={retentionPolicy.enabled} onChange={(event) => setRetentionPolicy((current) => ({ ...current, enabled: event.target.checked }))} /></span>
                  <p className="mt-2 text-[10px] opacity-50">Veri setleri ve belgeler korunur; audit, bildirim, analiz, eşitleme ve KPI geçmişleri süre dolunca temizlenir.</p>
                </label>
                <label className={cn('rounded-xl border p-4', isDark ? 'border-white/10 bg-white/5' : 'border-slate-200 bg-slate-50')}>
                  <span className="text-xs font-bold">Saklama süresi (gün)</span>
                  <input type="number" min={30} max={3650} disabled={!isAdmin} value={retentionPolicy.retentionDays} onChange={(event) => setRetentionPolicy((current) => ({ ...current, retentionDays: Number(event.target.value) }))} className={cn('mt-3 w-full rounded-lg border px-3 py-2 text-xs', isDark ? 'border-white/10 bg-black/20' : 'border-slate-200 bg-white')} />
                  <p className="mt-2 text-[10px] opacity-50">Son uygulama: {retentionPolicy.lastAppliedAt ? new Date(retentionPolicy.lastAppliedAt).toLocaleString('tr-TR') : 'Henüz uygulanmadı'}</p>
                </label>
              </div>
              {governanceMessage && <div className={cn('rounded-xl px-4 py-3 text-xs font-bold', governanceMessage.type === 'success' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-rose-500/10 text-rose-500')}>{governanceMessage.text}</div>}
              <div className="flex flex-wrap gap-3">
                <button type="button" disabled={!isAdmin || governanceBusy} onClick={() => void saveRetentionPolicy()} className={cn('rounded-xl px-5 py-3 text-xs font-bold uppercase', isDark ? 'bg-indigo-600 text-white' : 'bg-indigo-600 text-white', (!isAdmin || governanceBusy) && 'opacity-40')}>Politikayı kaydet</button>
                <button type="button" disabled={!isAdmin || governanceBusy} onClick={() => void applyRetentionNow()} className={cn('rounded-xl border px-5 py-3 text-xs font-bold uppercase text-rose-500', isDark ? 'border-rose-500/20' : 'border-rose-200', (!isAdmin || governanceBusy) && 'opacity-40')}>Şimdi uygula</button>
                <button type="button" disabled={!isAdmin || governanceBusy} onClick={() => void exportOrganizationData()} className={cn('rounded-xl border px-5 py-3 text-xs font-bold uppercase', isDark ? 'border-white/15' : 'border-slate-300', (!isAdmin || governanceBusy) && 'opacity-40')}>Kurum verisini dışa aktar</button>
              </div>
              <p className="text-[10px] leading-5 opacity-50">Dışa aktarım; veri setleri, belgeler, analizler, KPI tanımları, üyeler ve denetim kayıtlarını JSON olarak içerir. Şifrelenmiş bağlantı parolaları ve webhook adresleri dışa aktarılmaz.</p>
            </div>
          )}

          {/* 7. DENETIM GUNLUGU (AUDIT LOG) */}
          {activeTab === 'audit' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-4">
                <h3 className="text-base font-bold flex items-center gap-2">
                  <History className="w-5 h-5 text-indigo-500" />
                  Sistem Denetim Günlüğü (Immutable Audit Trail)
                </h3>

                {/* Search */}
                <div className="relative">
                  <Search className="absolute left-3 top-2.5 w-4 h-4 opacity-40" />
                  <input
                    type="text"
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    className={cn(
                      "pl-9 pr-4 py-2 w-64 rounded-xl border text-xs focus:outline-none",
                      isDark ? "bg-slate-900 border-white/10 text-white focus:border-indigo-400" : "bg-white border-slate-200 text-slate-800 focus:border-indigo-600"
                    )}
                    placeholder="Loglarda ara..."
                  />
                </div>
              </div>

              <div className={cn(
                "border rounded-2xl overflow-hidden shadow-sm",
                isDark ? "border-white/5 bg-slate-900" : "border-slate-200 bg-white"
              )}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr className={cn(
                        "border-b font-bold uppercase tracking-wider text-[10px]",
                        isDark ? "border-white/10 bg-white/5 text-white/50" : "border-slate-100 bg-slate-50 text-slate-500"
                      )}>
                        <th className="py-4 px-6">Kullanıcı</th>
                        <th className="py-4 px-6">İşlem / Olay</th>
                        <th className="py-4 px-6">Detaylar</th>
                        <th className="py-4 px-6">IP Adresi</th>
                        <th className="py-4 px-6">Tarih</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5">
                      {auditLogs
                        .filter(log => 
                          log.action.toLowerCase().includes(auditSearch.toLowerCase()) || 
                          log.details.toLowerCase().includes(auditSearch.toLowerCase())
                        )
                        .map((log) => (
                          <tr key={log.id} className={isDark ? "hover:bg-white/5" : "hover:bg-slate-50"}>
                            <td className="py-4 px-6 font-bold">{log.email}</td>
                            <td className="py-4 px-6">
                              <span className={cn(
                                "px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider",
                                isDark ? "bg-indigo-500/10 text-indigo-400" : "bg-indigo-50 text-indigo-600"
                              )}>
                                {log.action}
                              </span>
                            </td>
                            <td className="py-4 px-6 opacity-80">{log.details}</td>
                            <td className="py-4 px-6 opacity-60 font-mono">{log.ip_address}</td>
                            <td className="py-4 px-6 opacity-60">
                              {new Date(log.created_at).toLocaleString('tr-TR')}
                            </td>
                          </tr>
                        ))}
                      {auditLogs.length === 0 && (
                        <tr>
                          <td colSpan={5} className="py-8 text-center opacity-40">
                            Kayıtlı sistem günlüğü bulunamadı.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

        </div>
      </div>
    </div>
  );
}
