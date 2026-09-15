import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, CheckCircle2, Clock3, FileSpreadsheet, Info, Link2,
  Loader2, RefreshCw, ShieldCheck, Table2, Trash2, Upload
} from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';
import { cn } from '../lib/utils';
import { ConfidenceBadge, confidenceBandFromScore } from '../components/ui/ConfidenceBadge';
import {
  accountingSourceFingerprint,
  buildImportRequest,
  CANONICAL_FIELD_LABELS,
  describeIssueCode,
  DOCUMENT_TYPE_LABELS,
  DocumentType,
  evaluateReadiness,
  formatCurrency,
  formatDateRange,
  isAccountingFileSupported,
  isTextImportable,
  PreviewResponse,
  shouldStageAccountingFile,
  summarizeIssues,
  toFieldMap,
  toSelections
} from '../lib/accountingImport';

/**
 * Muhasebe içe aktarma ekranı.
 *
 * Akış bilinçli olarak iki adımdır: kullanıcı önce hangi kolonun neye
 * eşlendiğini ve kaç satırın neden reddedildiğini görür, sonra aktarır.
 * Muhasebe verisinde sessiz bir eşleme hatası, sonraki bütün analizleri
 * sessizce yanlış yapar.
 */

interface ProfileOption {
  key: string;
  label: string;
  vendor: string;
  description: string;
  defaultDocumentType?: DocumentType;
}

interface DatasetOption {
  id: number;
  filename: string;
}

interface AccountingProvider {
  id: string;
  name: string;
  connectionMode: 'oauth2' | 'mssql' | 'provider_api';
  status: 'ready' | 'configuration_required' | 'source_connection' | 'official_api_limited' | 'provider_access_required';
  available: boolean;
  automatic: boolean;
  directAuthorization: boolean;
  defaultSyncIntervalMinutes: number;
  capabilities: string[];
  missingConfiguration: string[];
  description: string;
  documentationUrl: string | null;
}

interface ProviderConnection {
  id: number;
  provider: string;
  name: string;
  companyId: string;
  companyName: string | null;
  accountId?: string;
  accountName?: string | null;
  scheduleEnabled: boolean;
  scheduleIntervalMinutes: number;
  nextSyncAt: string | null;
  lastSyncedAt: string | null;
  lastSyncStatus: 'success' | 'failure' | null;
  lastSyncError: string | null;
}

type ConnectionNotice = { tone: 'success' | 'error' | 'info'; text: string };

const PROVIDER_LABEL: Record<string, string> = { parasut: 'Paraşüt', xero: 'Xero' };

const OAUTH_MESSAGE: Record<string, string> = {
  connector_quota: 'Paketinizde yeni bağlantı için boş konnektör kotası bulunmuyor.',
  sync_in_progress: 'Bağlantı şu anda veri çekiyor; tamamlandıktan sonra yeniden yetkilendirin.',
  invalid_state: 'Yetkilendirme oturumu geçersiz veya süresi dolmuş. Bağlantıyı yeniden başlatın.',
  tenant_selection_required: 'Birden fazla Xero şirketi seçildi. Yanlış firmaya bağlanmamak için yeniden bağlanıp yalnız bir şirket seçin.'
};

function oauthMessage(providerId: string, code: string, success: boolean): string {
  const provider = PROVIDER_LABEL[providerId] || 'Muhasebe sağlayıcısı';
  if (OAUTH_MESSAGE[code]) return OAUTH_MESSAGE[code];
  const byCode: Record<string, string> = {
    connected: `${provider} bağlantısı kuruldu. İlk muhasebe verisi arka planda çekiliyor.`,
    reauthorized: `${provider} bağlantısı yeniden yetkilendirildi ve veri yenileme başlatıldı.`,
    access_denied: `${provider} yetkilendirmesi kullanıcı tarafından onaylanmadı.`,
    company_not_authorized: `Bu ${provider} hesabında erişime açılmış uygun bir şirket bulunamadı.`,
    invalid_callback: `${provider} yetkilendirme dönüşü eksik veya geçersizdi. Bağlantıyı yeniden başlatın.`,
    server_configuration: `${provider} sunucu ayarları tamamlanmadı.`,
    token_exchange_failed: `${provider} yetkilendirme kodu güvenli token ile değiştirilemedi.`,
    provider_unavailable: `${provider} servisine şu anda ulaşılamıyor.`,
    connection_failed: `${provider} bağlantısı tamamlanamadı.`
  };
  return byCode[code] || (success
    ? `${provider} bağlantısı başarıyla kuruldu.`
    : `${provider} bağlantısı tamamlanamadı.`);
}

async function apiMessage(response: Response, fallback: string): Promise<string> {
  const body = await response.clone().json().catch(() => null);
  return body?.error?.message || fallback;
}

function intervalLabel(minutes: number): string {
  if (minutes === 24 * 60) return 'Her gün';
  if (minutes % 60 === 0) return `${minutes / 60} saatte bir`;
  return `${minutes} dakikada bir`;
}

export default function AccountingImport({
  onImported,
  userRole
}: {
  onImported?: () => void;
  userRole: string;
}) {
  const [profiles, setProfiles] = useState<ProfileOption[]>([]);
  const [datasets, setDatasets] = useState<DatasetOption[]>([]);
  const [providers, setProviders] = useState<AccountingProvider[]>([]);
  const [providerConnections, setProviderConnections] = useState<ProviderConnection[]>([]);
  const [companyId, setCompanyId] = useState('');
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [connectionBusy, setConnectionBusy] = useState<string | null>(null);
  const [connectionNotice, setConnectionNotice] = useState<ConnectionNotice | null>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [filename, setFilename] = useState<string>('');
  const [datasetId, setDatasetId] = useState<number | null>(null);
  const [profileKey, setProfileKey] = useState<string>('');
  const [defaultDocumentType, setDefaultDocumentType] = useState<DocumentType | ''>('');
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewFingerprint, setPreviewFingerprint] = useState<string | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadProviderData = async (showFailure = false) => {
    setConnectionsLoading(true);
    try {
      const [providerResponse, connectionResponse] = await Promise.all([
        apiFetch(getApiUrl('/api/accounting/providers'), { headers: authHeaders() }),
        apiFetch(getApiUrl('/api/accounting/provider-connections'), { headers: authHeaders() })
      ]);
      if (!providerResponse.ok || !connectionResponse.ok) {
        throw new Error(await apiMessage(
          !providerResponse.ok ? providerResponse : connectionResponse,
          'Muhasebe bağlantıları yüklenemedi.'
        ));
      }
      const providerPayload = await providerResponse.json();
      const connectionPayload = await connectionResponse.json();
      setProviders(Array.isArray(providerPayload.providers) ? providerPayload.providers : []);
      setProviderConnections(Array.isArray(connectionPayload.items) ? connectionPayload.items : []);
    } catch (caught) {
      if (showFailure) {
        setConnectionNotice({
          tone: 'error',
          text: caught instanceof Error ? caught.message : 'Muhasebe bağlantıları yüklenemedi.'
        });
      }
    } finally {
      setConnectionsLoading(false);
    }
  };

  useEffect(() => {
    void loadProviderData(true);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthStatus = params.get('accounting_oauth');
    if (!oauthStatus) return;
    const code = params.get('accounting_code') || '';
    const providerId = params.get('accounting_provider') || '';
    setConnectionNotice({
      tone: oauthStatus === 'success' ? 'success' : 'error',
      text: oauthMessage(providerId, code, oauthStatus === 'success')
    });
    params.delete('accounting_oauth');
    params.delete('accounting_provider');
    params.delete('accounting_code');
    const query = params.toString();
    window.history.replaceState({}, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  }, []);

  const authorizeProvider = async (providerId: 'parasut' | 'xero') => {
    if (userRole !== 'admin') {
      setConnectionNotice({ tone: 'error', text: 'Yeni muhasebe bağlantısını yalnız çalışma alanı yöneticisi kurabilir.' });
      return;
    }
    if (providerId === 'parasut' && (!/^\d{1,30}$/.test(companyId.trim()) || /^0+$/.test(companyId.trim()))) {
      setConnectionNotice({ tone: 'error', text: 'Paraşüt firma numarasını yalnız rakamlarla girin.' });
      return;
    }
    const providerLabel = PROVIDER_LABEL[providerId];
    setConnectionBusy(`authorize:${providerId}`);
    setConnectionNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/accounting/providers/${providerId}/authorize`), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify(providerId === 'parasut' ? { companyId: companyId.trim() } : {})
      });
      if (!response.ok) throw new Error(await apiMessage(response, `${providerLabel} yetkilendirmesi başlatılamadı.`));
      const payload = await response.json();
      const target = new URL(String(payload.authorizationUrl || ''));
      const validTarget = providerId === 'parasut'
        ? target.origin === 'https://api.parasut.com' && target.pathname === '/oauth/authorize'
        : target.origin === 'https://login.xero.com' && target.pathname === '/identity/connect/authorize';
      if (!validTarget) {
        throw new Error(`Sunucu geçersiz bir ${providerLabel} yetkilendirme adresi döndürdü.`);
      }
      window.location.assign(target.toString());
    } catch (caught) {
      setConnectionNotice({
        tone: 'error',
        text: caught instanceof Error ? caught.message : `${providerLabel} yetkilendirmesi başlatılamadı.`
      });
      setConnectionBusy(null);
    }
  };

  const syncConnection = async (connection: ProviderConnection) => {
    const providerLabel = PROVIDER_LABEL[connection.provider] || connection.name;
    setConnectionBusy(`sync:${connection.id}`);
    setConnectionNotice({ tone: 'info', text: `${connection.companyName || connection.companyId} verisi ${providerLabel} üzerinden çekiliyor…` });
    try {
      const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${connection.id}/ingest`), {
        method: 'POST',
        headers: authHeaders()
      });
      if (!response.ok) throw new Error(await apiMessage(response, `${providerLabel} verisi yenilenemedi.`));
      const payload = await response.json();
      setConnectionNotice({
        tone: 'success',
        text: `${payload.dataset?.rowCount ?? 0} muhasebe kaydı güncellendi. Eski snapshot atomik olarak yenisiyle değiştirildi.`
      });
      await loadProviderData();
    } catch (caught) {
      setConnectionNotice({ tone: 'error', text: caught instanceof Error ? caught.message : `${providerLabel} verisi yenilenemedi.` });
    } finally {
      setConnectionBusy(null);
    }
  };

  const toggleSchedule = async (connection: ProviderConnection) => {
    setConnectionBusy(`schedule:${connection.id}`);
    setConnectionNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${connection.id}/schedule`), {
        method: 'PATCH',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ enabled: !connection.scheduleEnabled, intervalMinutes: connection.scheduleIntervalMinutes })
      });
      if (!response.ok) throw new Error(await apiMessage(response, 'Otomatik yenileme ayarı değiştirilemedi.'));
      setConnectionNotice({
        tone: 'success',
        text: connection.scheduleEnabled ? 'Otomatik yenileme durduruldu.' : 'Otomatik yenileme açıldı.'
      });
      await loadProviderData();
    } catch (caught) {
      setConnectionNotice({ tone: 'error', text: caught instanceof Error ? caught.message : 'Otomatik yenileme ayarı değiştirilemedi.' });
    } finally {
      setConnectionBusy(null);
    }
  };

  const removeConnection = async (connection: ProviderConnection) => {
    const providerLabel = PROVIDER_LABEL[connection.provider] || connection.name;
    if (!window.confirm(`${connection.companyName || connection.companyId} ${providerLabel} bağlantısı kaldırılsın mı? Daha önce çekilmiş veri seti silinmez.`)) return;
    setConnectionBusy(`delete:${connection.id}`);
    setConnectionNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${connection.id}`), {
        method: 'DELETE',
        headers: authHeaders()
      });
      if (!response.ok) throw new Error(await apiMessage(response, `${providerLabel} bağlantısı kaldırılamadı.`));
      setConnectionNotice({ tone: 'success', text: `${providerLabel} bağlantısı kaldırıldı; mevcut analiz verisi korundu.` });
      await loadProviderData();
    } catch (caught) {
      setConnectionNotice({ tone: 'error', text: caught instanceof Error ? caught.message : `${providerLabel} bağlantısı kaldırılamadı.` });
    } finally {
      setConnectionBusy(null);
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const [profileResponse, datasetResponse] = await Promise.all([
          apiFetch(getApiUrl('/api/accounting/profiles'), { headers: authHeaders() }),
          apiFetch(getApiUrl('/api/datasets'), { headers: authHeaders() })
        ]);
        if (profileResponse.ok) {
          const data = await profileResponse.json();
          setProfiles(Array.isArray(data.profiles) ? data.profiles : []);
        }
        if (datasetResponse.ok) {
          const data = await datasetResponse.json();
          const list = Array.isArray(data.datasets) ? data.datasets : Array.isArray(data) ? data : [];
          setDatasets(list.map((item: { id: number; filename: string }) => ({ id: item.id, filename: item.filename })));
        }
      } catch {
        setError('Sunucuya bağlanılamadı.');
      }
    })();
  }, []);

  const hasSource = Boolean(pendingFile || fileContent.trim() || datasetId);
  const currentFingerprint = useMemo(() => accountingSourceFingerprint({
    content: fileContent,
    filename,
    datasetId,
    pendingFile,
    profileKey,
    defaultDocumentType,
    selections
  }), [fileContent, filename, datasetId, pendingFile, profileKey, defaultDocumentType, selections]);
  const baseReadiness = evaluateReadiness(preview);
  const previewIsCurrent = Boolean(preview && previewFingerprint === currentFingerprint);
  const readiness = preview && !previewIsCurrent
    ? { canImport: false, reason: 'Kaynak, şablon, belge türü veya kolon eşlemesi değişti. “Eşlemeyi uygula” ile yeniden kontrol edin.' }
    : baseReadiness;
  const issueSummary = useMemo(() => preview?.issueSummary
    ? {
        errorCount: preview.issueSummary.filter((item) => item.severity === 'error').reduce((sum, item) => sum + item.count, 0),
        warningCount: preview.issueSummary.filter((item) => item.severity === 'warning').reduce((sum, item) => sum + item.count, 0),
        byCode: preview.issueSummary
      }
    : summarizeIssues(preview?.issues || []), [preview]);
  const fieldMatchByField = useMemo(
    () => new Map((preview?.fieldMatches || []).map((match) => [match.field, match])),
    [preview]
  );

  const resetResult = () => {
    setPreview(null);
    setPreviewFingerprint(null);
    setSuccess(null);
  };

  const handleFile = (file: File | undefined) => {
    if (!file) return;
    resetResult();
    setError(null);
    if (!isAccountingFileSupported(file.name)) {
      setError('CSV, TSV, TXT, JSON, XLS, XLSX veya UBL XML dosyası seçin.');
      return;
    }
    setPendingFile(file);
    setFileContent('');
    setFilename(file.name);
    setDatasetId(null);
    setProfileKey('');
    setDefaultDocumentType('');
    setSelections({});
  };

  const runPreview = async (overrides: { profileKey?: string; selections?: Record<string, string> } = {}) => {
    if (!hasSource) {
      setError('Önce bir dosya seçin veya yüklenmiş bir veri seti belirtin.');
      return;
    }
    setIsPreviewing(true);
    setError(null);
    setSuccess(null);
    try {
      let effectiveContent = fileContent;
      let effectiveFilename = filename;
      let effectiveDatasetId = datasetId;
      let effectivePendingFile = pendingFile;
      const requestedProfile = overrides.profileKey ?? profileKey;
      const requestedSelections = overrides.selections ?? selections;
      let response: Response | null = null;

      if (pendingFile) {
        if (isTextImportable(pendingFile.name) && !shouldStageAccountingFile(pendingFile.name, pendingFile.size)) {
          effectiveContent = await pendingFile.text();
          effectiveFilename = pendingFile.name;
          effectiveDatasetId = null;
          setFileContent(effectiveContent);
          setDatasetId(null);
          setPendingFile(null);
          effectivePendingFile = null;
        } else {
          const isXml = pendingFile.name.toLocaleLowerCase('tr-TR').endsWith('.xml');
          if (isXml && !['sales_invoice', 'purchase_invoice'].includes(defaultDocumentType)) {
            setError('UBL XML için önce “Tümü: Satış faturası” veya “Tümü: Alış faturası” belge türünü seçin.');
            return;
          }
          const form = new FormData();
          form.append('file', pendingFile);
          if (requestedProfile) form.append('profileKey', requestedProfile);
          if (defaultDocumentType) form.append('defaultDocumentType', defaultDocumentType);
          const mappedFields = toFieldMap(requestedSelections);
          if (Object.keys(mappedFields).length > 0) form.append('mapping', JSON.stringify(mappedFields));
          response = await apiFetch(getApiUrl('/api/accounting/preview-file'), {
            method: 'POST',
            headers: authHeaders(),
            body: form
          });
          effectiveContent = '';
          effectiveDatasetId = null;
          effectiveFilename = pendingFile.name;
        }
      }

      if (!pendingFile || !shouldStageAccountingFile(pendingFile.name, pendingFile.size)) {
        const body = buildImportRequest({
          content: effectiveContent,
          filename: effectiveFilename,
          datasetId: effectiveDatasetId,
          profileKey: requestedProfile || null,
          defaultDocumentType: defaultDocumentType || null,
          mapping: requestedSelections
        });
        response = await apiFetch(getApiUrl('/api/accounting/preview'), {
          method: 'POST',
          headers: { ...jsonHeaders(), ...authHeaders() },
          body: JSON.stringify(body)
        });
      }
      if (!response) throw new Error('Önizleme isteği oluşturulamadı.');
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setPreview(null);
        setError(data?.error?.message || 'Önizleme yapılamadı.');
        return;
      }
      const result = data as PreviewResponse;
      const resolvedSelections = toSelections(result.mapping?.fields);
      const resolvedProfile = result.mapping?.profileKey ?? requestedProfile;
      const resolvedDocumentType = result.mapping?.defaultDocumentType ?? defaultDocumentType;
      // Şablon varsayılanı kullanıldıysa seçimi ekranda görünür kıl: kullanıcı
      // aktarmadan önce "bu dosya satış mı alış mı" sorusunu görmüş olur.
      if (result.documentTypeSource === 'profile_default' && result.mapping?.defaultDocumentType) {
        setDefaultDocumentType(result.mapping.defaultDocumentType);
      }
      // Sunucunun çözdüğü eşlemeyi ekrana taşı ki kullanıcı üzerinde
      // oynayabilsin; boş bırakırsak her düzeltmede sıfırdan başlaması gerekir.
      setSelections(resolvedSelections);
      setProfileKey(resolvedProfile || '');
      setDefaultDocumentType(resolvedDocumentType || '');
      setPreviewFingerprint(accountingSourceFingerprint({
        content: effectiveContent,
        filename: effectiveFilename,
        datasetId: effectiveDatasetId,
        pendingFile: effectivePendingFile,
        profileKey: resolvedProfile || '',
        defaultDocumentType: resolvedDocumentType || '',
        selections: resolvedSelections
      }));
      setPreview(result);
    } catch {
      setPreview(null);
      setError('Sunucuya bağlanılamadı.');
    } finally {
      setIsPreviewing(false);
    }
  };

  const runImport = async () => {
    if (!readiness.canImport) {
      setError(readiness.reason || 'Aktarmadan önce eşlemeyi yeniden kontrol edin.');
      return;
    }
    setIsImporting(true);
    setError(null);
    try {
      let response: Response;
      if (pendingFile) {
        const form = new FormData();
        form.append('file', pendingFile);
        if (profileKey) form.append('profileKey', profileKey);
        if (defaultDocumentType) form.append('defaultDocumentType', defaultDocumentType);
        const mappedFields = toFieldMap(selections);
        if (Object.keys(mappedFields).length > 0) form.append('mapping', JSON.stringify(mappedFields));
        response = await apiFetch(getApiUrl('/api/accounting/import-file'), {
          method: 'POST',
          headers: authHeaders(),
          body: form
        });
      } else {
        const body = buildImportRequest({
          content: fileContent,
          filename,
          datasetId,
          profileKey: profileKey || null,
          defaultDocumentType: defaultDocumentType || null,
          mapping: selections
        });
        response = await apiFetch(getApiUrl('/api/accounting/import'), {
          method: 'POST',
          headers: { ...jsonHeaders(), ...authHeaders() },
          body: JSON.stringify(body)
        });
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data?.error?.message || 'İçe aktarma başarısız oldu.');
        return;
      }
      const warning = data.dataset?.warning ? ` Uyarılar: ${data.dataset.warning}` : '';
      setSuccess(`${data.counts?.imported ?? 0} belge "${data.dataset?.filename}" veri setine aktarıldı.${warning}`);
    } catch {
      setError('Sunucuya bağlanılamadı.');
    } finally {
      setIsImporting(false);
    }
  };

  const headers = preview?.source.headers || [];
  const parasutProvider = providers.find((provider) => provider.id === 'parasut');
  const xeroProvider = providers.find((provider) => provider.id === 'xero');
  const guidedProviders = providers.filter((provider) => !provider.directAuthorization);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-8">
      <header className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900 md:p-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white">
            <FileSpreadsheet className="h-4.5 w-4.5" />
          </div>
          <div>
            <h1 className="text-base font-bold text-slate-900 dark:text-slate-100">Muhasebe Bağlantıları</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Muhasebe programınızı bir kez bağlayın; satış ve alış kayıtları her gün otomatik yenilensin.
            </p>
          </div>
        </div>
      </header>

      {connectionNotice && (
        <div className={cn(
          'flex items-start gap-2 rounded-xl border p-3 text-xs',
          connectionNotice.tone === 'success'
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-200'
            : connectionNotice.tone === 'error'
              ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300'
              : 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-200'
        )}>
          {connectionNotice.tone === 'success'
            ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            : connectionNotice.tone === 'error'
              ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              : <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />}
          <span className="font-medium">{connectionNotice.text}</span>
        </div>
      )}

      <section className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-sm dark:border-blue-500/20 dark:bg-slate-900">
        <div className="border-b border-slate-200/70 bg-gradient-to-r from-blue-50 to-white p-5 dark:border-slate-800 dark:from-blue-500/10 dark:to-transparent md:p-6">
          <div className="flex flex-col justify-between gap-4 md:flex-row md:items-center">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-white shadow-sm">
                <Link2 className="h-5 w-5" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">Otomatik muhasebe bağlantıları</h2>
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                    API + canlı veritabanı
                  </span>
                </div>
                <p className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  Bulut uygulamaları OAuth ile, şirket içi programlar salt okunur MS SQL bağlantısıyla çekilir. Jetonlar ve parolalar tarayıcıya gönderilmez.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
              <ShieldCheck className="h-4 w-4 text-emerald-500" />
              Salt okunur · atomik snapshot
            </div>
          </div>
        </div>

        <div className="space-y-5 p-5 md:p-6">
          {connectionsLoading ? (
            <div className="flex min-h-24 items-center justify-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" /> Bağlantılar kontrol ediliyor…
            </div>
          ) : providerConnections.length > 0 ? (
            <div className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Bağlı şirketler</h3>
              {providerConnections.map((connection) => {
                const syncBusy = connectionBusy === `sync:${connection.id}`;
                const scheduleBusy = connectionBusy === `schedule:${connection.id}`;
                const deleteBusy = connectionBusy === `delete:${connection.id}`;
                const providerLabel = PROVIDER_LABEL[connection.provider] || connection.name;
                return (
                  <article key={connection.id} className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-slate-900/50">
                    <div className="flex flex-col justify-between gap-3 md:flex-row md:items-start">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="truncate text-sm font-bold text-slate-900 dark:text-slate-100">
                            {connection.companyName || `${providerLabel} şirketi`}
                          </h3>
                          <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-700 dark:bg-slate-800 dark:text-slate-300">{providerLabel}</span>
                          <span className={cn(
                            'rounded-full px-2 py-0.5 text-[10px] font-bold',
                            connection.lastSyncStatus === 'failure'
                              ? 'bg-red-100 text-red-700 dark:bg-red-500/10 dark:text-red-300'
                              : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300'
                          )}>
                            {connection.lastSyncStatus === 'failure' ? 'Dikkat gerekli' : 'Bağlı'}
                          </span>
                          <span className={cn(
                            'rounded-full px-2 py-0.5 text-[10px] font-bold',
                            connection.scheduleEnabled
                              ? 'bg-blue-100 text-blue-700 dark:bg-blue-500/10 dark:text-blue-300'
                              : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                          )}>
                            {connection.scheduleEnabled ? `${intervalLabel(connection.scheduleIntervalMinutes)} otomatik` : 'Otomatik kapalı'}
                          </span>
                        </div>
                        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="flex items-center gap-1">
                            <Clock3 className="h-3.5 w-3.5" />
                            Son çekim: {connection.lastSyncedAt ? new Date(connection.lastSyncedAt).toLocaleString('tr-TR') : 'İlk çekim bekleniyor'}
                          </span>
                          {connection.scheduleEnabled && connection.nextSyncAt && (
                            <span>Sonraki: {new Date(connection.nextSyncAt).toLocaleString('tr-TR')}</span>
                          )}
                        </div>
                        {connection.lastSyncStatus === 'failure' && connection.lastSyncError && (
                          <p className="mt-2 max-w-2xl text-[11px] font-medium text-red-600 dark:text-red-300">{connection.lastSyncError}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" onClick={() => void syncConnection(connection)} disabled={Boolean(connectionBusy) || userRole === 'viewer'} className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-[11px] font-bold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45">
                          {syncBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Şimdi yenile
                        </button>
                        {userRole === 'admin' && (
                          <>
                            <button type="button" onClick={() => void toggleSchedule(connection)} disabled={Boolean(connectionBusy)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-[11px] font-bold text-slate-700 transition hover:border-blue-400 disabled:opacity-45 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200">
                              {scheduleBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {connection.scheduleEnabled ? 'Otomatiği durdur' : 'Otomatiği aç'}
                            </button>
                            <button type="button" onClick={() => void removeConnection(connection)} disabled={Boolean(connectionBusy)} aria-label={`${connection.companyName || connection.companyId} bağlantısını kaldır`} className="inline-flex items-center justify-center rounded-lg border border-red-200 bg-white p-2 text-red-600 transition hover:bg-red-50 disabled:opacity-45 dark:border-red-500/20 dark:bg-slate-900 dark:text-red-300">
                              {deleteBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
              Henüz bağlı muhasebe şirketi yok. Aşağıdan kullandığınız sistemi seçin.
            </div>
          )}

          <div className="space-y-3">
            <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Doğrudan API ile bağlan</h3>
            <div className="grid gap-3 lg:grid-cols-2">
              <article className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                <div className="flex items-start justify-between gap-3">
                  <div><h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">Paraşüt</h4><p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">Satış, alış ve cari kayıtlarını resmî API’den her gün çeker.</p></div>
                  <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-bold text-blue-700 dark:bg-blue-500/10 dark:text-blue-300">OAuth</span>
                </div>
                {parasutProvider && !parasutProvider.available && <p className="mt-2 text-[10px] font-medium text-amber-700 dark:text-amber-300">Sunucu kurulumu bekliyor: {parasutProvider.missingConfiguration.join(', ')}</p>}
                <label className="mt-3 block text-[11px] font-semibold text-slate-700 dark:text-slate-300">Firma numarası
                  <input value={companyId} onChange={(event) => setCompanyId(event.target.value.replace(/\D/g, '').slice(0, 30))} inputMode="numeric" placeholder="Örn. 123456" className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none focus:border-blue-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" />
                </label>
                <button type="button" onClick={() => void authorizeProvider('parasut')} disabled={connectionBusy === 'authorize:parasut' || !parasutProvider?.available || userRole !== 'admin'} className="mt-3 inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45">
                  {connectionBusy === 'authorize:parasut' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />} Paraşüt'e güvenli bağlan
                </button>
              </article>

              <article className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                <div className="flex items-start justify-between gap-3">
                  <div><h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">Xero</h4><p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">Onaylanmış satış ve alış faturalarını resmî salt-okunur API’den 15 dakikada bir çeker.</p></div>
                  <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">Yeni</span>
                </div>
                {xeroProvider && !xeroProvider.available && <p className="mt-2 text-[10px] font-medium text-amber-700 dark:text-amber-300">Sunucu kurulumu bekliyor: {xeroProvider.missingConfiguration.join(', ')}</p>}
                <div className="mt-3 rounded-lg bg-slate-50 p-3 text-[10px] leading-relaxed text-slate-600 dark:bg-slate-900/70 dark:text-slate-300">Xero onay ekranında yalnız bir şirket seçin. Erişim ve yenileme jetonları şifreli saklanır.</div>
                <button type="button" onClick={() => void authorizeProvider('xero')} disabled={connectionBusy === 'authorize:xero' || !xeroProvider?.available || userRole !== 'admin'} className="mt-3 inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45 dark:bg-slate-100 dark:text-slate-900">
                  {connectionBusy === 'authorize:xero' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />} Xero'ya güvenli bağlan
                </button>
              </article>
            </div>
          </div>

          {!connectionsLoading && guidedProviders.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">Diğer muhasebe sistemleri</h3>
              <div className="grid gap-3 md:grid-cols-2">
                {guidedProviders.map((provider) => {
                  const sourceReady = provider.status === 'source_connection';
                  return <article key={provider.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-800">
                    <div className="flex items-start justify-between gap-2">
                      <h4 className="text-sm font-bold text-slate-900 dark:text-slate-100">{provider.name}</h4>
                      <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-bold', sourceReady ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300')}>
                        {sourceReady ? 'MS SQL ile hazır' : provider.status === 'official_api_limited' ? 'Resmî API sınırlı' : 'Sağlayıcı erişimi gerekli'}
                      </span>
                    </div>
                    <p className="mt-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">{provider.description}</p>
                    <p className="mt-2 text-[10px] font-semibold text-slate-600 dark:text-slate-300">{sourceReady ? `${intervalLabel(provider.defaultSyncIntervalMinutes)} otomatik çekim · Veri Bağlantıları > MS SQL` : 'Doğrulanmış okuma sözleşmesi olmadan bağlantı açılmaz.'}</p>
                    {provider.documentationUrl && <a href={provider.documentationUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex text-[10px] font-semibold text-blue-600 underline dark:text-blue-400">Resmî dokümanı aç</a>}
                  </article>;
                })}
              </div>
            </div>
          )}
          {userRole !== 'admin' && <p className="text-[11px] text-slate-500 dark:text-slate-400">Yeni bağlantı ve otomatik çalışma ayarlarını çalışma alanı yöneticisi değiştirir.</p>}
        </div>
      </section>

      <details className="group rounded-2xl border border-slate-200/70 bg-white shadow-sm dark:border-slate-800/70 dark:bg-slate-900">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-5 text-sm font-bold text-slate-800 marker:hidden dark:text-slate-200">
          <span>
            Dosya ile tek seferlik aktarım
            <span className="mt-1 block text-[11px] font-normal text-slate-500 dark:text-slate-400">API bağlantısı olmayan eski sistemler için yedek yöntem</span>
          </span>
          <Upload className="h-4 w-4 text-slate-400 transition group-open:text-blue-500" />
        </summary>
        <div className="space-y-4 border-t border-slate-200/70 p-5 dark:border-slate-800/70">

      {/* 1. Kaynak */}
      <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
        <h2 className="mb-3 text-sm font-bold text-slate-900 dark:text-slate-100">1. Dosya</h2>
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.txt,.tsv,.json,.xls,.xlsx,.xml"
            className="hidden"
            onChange={(event) => {
              handleFile(event.target.files?.[0]);
              event.currentTarget.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:border-blue-400 hover:text-blue-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <Upload className="h-4 w-4" /> Muhasebe dosyası seç
          </button>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {filename || 'Dosya seçilmedi'}
            {pendingFile && shouldStageAccountingFile(pendingFile.name, pendingFile.size)
              ? ' · Önizlemede güvenli yükleme yapılacak'
              : ''}
          </span>

          <div className="md:ml-auto">
            <label className="mr-2 text-xs text-slate-500 dark:text-slate-400">veya yüklenmiş veri seti:</label>
            <select
              value={datasetId ?? ''}
              onChange={(event) => {
                const value = event.target.value ? Number(event.target.value) : null;
                setDatasetId(value);
                setPendingFile(null);
                setFileContent('');
                setFilename('');
                setProfileKey('');
                setDefaultDocumentType('');
                setSelections({});
                resetResult();
              }}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            >
              <option value="">Seçiniz</option>
              {datasets.map((dataset) => (
                <option key={dataset.id} value={dataset.id}>{dataset.filename}</option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* 2. Şablon */}
      <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
        <h2 className="mb-3 text-sm font-bold text-slate-900 dark:text-slate-100">2. Muhasebe programı</h2>
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <select
            value={profileKey}
            onChange={(event) => {
              setProfileKey(event.target.value);
              setSelections({});
              resetResult();
            }}
            className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <option value="">Otomatik tanı (şablon seçme)</option>
            {profiles.map((profile) => (
              <option key={profile.key} value={profile.key}>{profile.label}</option>
            ))}
          </select>

          <select
            value={defaultDocumentType}
            onChange={(event) => setDefaultDocumentType(event.target.value as DocumentType | '')}
            className="rounded-lg border border-slate-300 bg-white px-2 py-2 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
            title="Dosyada belge türü kolonu yoksa kullanılır"
          >
            <option value="">Belge türü: kolondan</option>
            {(Object.keys(DOCUMENT_TYPE_LABELS) as DocumentType[]).map((type) => (
              <option key={type} value={type}>Tümü: {DOCUMENT_TYPE_LABELS[type]}</option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => runPreview()}
            disabled={!hasSource || isPreviewing}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isPreviewing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Table2 className="h-4 w-4" />}
            Önizle
          </button>
        </div>

        {preview && preview.suggestedProfiles.length > 0 && (
          <p className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <Info className="h-3 w-3" />
            Bu dosya <strong className="font-semibold">{preview.suggestedProfiles[0].label}</strong> şablonuna
            %{Math.round(preview.suggestedProfiles[0].score * 100)} uyuyor.
            {preview.mapping.profileKey !== preview.suggestedProfiles[0].key && (
              <button
                type="button"
                onClick={() => {
                  setProfileKey(preview.suggestedProfiles[0].key);
                  setSelections({});
                  void runPreview({ profileKey: preview.suggestedProfiles[0].key, selections: {} });
                }}
                className="font-semibold text-blue-600 underline dark:text-blue-400"
              >
                Bu şablonu kullan
              </button>
            )}
          </p>
        )}
      </section>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p className="font-medium">{error}</p>
        </div>
      )}

      {success && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <p className="font-medium">{success}</p>
          {onImported && (
            <button type="button" onClick={onImported} className="ml-auto rounded-md bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-700">
              Sonuçları aç
            </button>
          )}
        </div>
      )}

      {preview && (
        <>
          {/* 3. Eşleme */}
          <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">3. Kolon eşlemesi</h2>
              <button
                type="button"
                onClick={() => runPreview()}
                disabled={isPreviewing}
                className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 transition hover:border-blue-400 hover:text-blue-600 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300"
              >
                Eşlemeyi uygula
              </button>
            </div>

            {!previewIsCurrent && (
              <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>Seçimler değişti. Aşağıdaki sonuçlar önceki eşlemeye ait; içe aktarmadan önce “Eşlemeyi uygula” ile yeniden kontrol edin.</span>
              </div>
            )}

            <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
              <table className="w-full min-w-max text-left text-[11px]">
                <thead className="bg-slate-100 dark:bg-slate-900">
                  <tr>
                    {['Alan', 'Kolon', 'Örnek değer', 'Güven'].map((header) => (
                      <th key={header} className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {CANONICAL_FIELD_LABELS.map(({ field, label, required, hint }) => {
                    const match = fieldMatchByField.get(field);
                    const isMapped = Boolean(selections[field]);
                    const bestSuggestion = match?.candidates.find((candidate) => candidate.column !== selections[field]);
                    const activeCandidate = match?.candidates.find((candidate) => candidate.column === selections[field]);
                    const reason = activeCandidate?.evidence.join(' ');
                    return (
                      <tr key={field} className="border-t border-slate-200 align-top dark:border-slate-800">
                        <td className="px-2 py-1.5 text-slate-600 dark:text-slate-300" title={hint}>
                          {label}
                          {required && <span className="ml-0.5 text-red-500">*</span>}
                        </td>
                        <td className="px-2 py-1.5">
                          <select
                            value={selections[field] || ''}
                            onChange={(event) => setSelections((previous) => ({ ...previous, [field]: event.target.value }))}
                            className={cn(
                              'min-w-[9rem] rounded-md border px-2 py-1 text-[11px]',
                              isMapped
                                ? 'border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
                                : 'border-dashed border-slate-300 bg-slate-50 text-slate-400 dark:border-slate-700 dark:bg-slate-900/60'
                            )}
                          >
                            <option value="">— eşlenmedi —</option>
                            {headers.map((header) => (
                              <option key={header} value={header}>{header}</option>
                            ))}
                          </select>
                          {!isMapped && bestSuggestion && bestSuggestion.score >= 0.4 && (
                            <button
                              type="button"
                              onClick={() => setSelections((previous) => ({ ...previous, [field]: bestSuggestion.column }))}
                              className="ml-1.5 text-[10px] font-semibold text-blue-600 underline dark:text-blue-400"
                            >
                              Öneri: “{bestSuggestion.column}” · kullan
                            </button>
                          )}
                        </td>
                        <td className="px-2 py-1.5 text-slate-500 dark:text-slate-400">
                          {isMapped && match?.sampleValues.length ? match.sampleValues.slice(0, 2).join(' · ') : '—'}
                        </td>
                        <td className="px-2 py-1.5">
                          {isMapped ? (
                            <ConfidenceBadge band={confidenceBandFromScore(activeCandidate?.score ?? match?.score ?? null)} reason={reason} />
                          ) : (
                            <span className="text-slate-400 dark:text-slate-500">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {(preview.documentTypeWarning || (preview.directionWarnings && preview.directionWarnings.length > 0)) && (
              <div className="mt-3 space-y-1.5">
                {preview.documentTypeWarning && (
                  <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{preview.documentTypeWarning}</span>
                  </div>
                )}
                {(preview.directionWarnings || []).map((warning) => (
                  <div key={warning} className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-[11px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{warning}</span>
                  </div>
                ))}
              </div>
            )}

            {preview.unmappedColumns.length > 0 && (
              <p className="mt-3 text-[11px] text-slate-500 dark:text-slate-400">
                Kullanılmayan kolonlar: {preview.unmappedColumns.join(', ')}
              </p>
            )}
          </section>

          {/* 4. Doğrulama */}
          <section className="rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900">
            <h2 className="mb-3 text-sm font-bold text-slate-900 dark:text-slate-100">4. Kontrol</h2>

            <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
              <Metric label="Okunan satır" value={String(preview.counts.read)} />
              <Metric label="Aktarılacak belge" value={String(preview.counts.imported)} tone={preview.counts.imported > 0 ? 'good' : 'bad'} />
              <Metric label="Reddedilen satır" value={String(preview.counts.rejected)} tone={preview.counts.rejected > 0 ? 'warn' : 'neutral'} />
              <Metric label="Yinelenen red" value={String(preview.counts.duplicatesRejected ?? 0)} tone={(preview.counts.duplicatesRejected ?? 0) > 0 ? 'warn' : 'neutral'} />
              <Metric label="Tarih aralığı" value={formatDateRange(preview.summary.dateRange)} />
              <Metric label="Cari sayısı" value={String(preview.summary.counterpartyCount)} />
              <Metric label="Net KDV (raporlama para birimi)" value={formatCurrency(preview.summary.taxSummary?.net ?? null, preview.summary.reportingCurrency || 'TRY')} />
            </div>

            {preview.summary.currencyWarning && (
              <div className={cn(
                'mt-3 flex items-start gap-2 rounded-lg border p-2.5 text-[11px]',
                preview.summary.conversionApplied
                  ? 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-500/20 dark:bg-blue-500/10 dark:text-blue-200'
                  : 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300'
              )}>
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{preview.summary.currencyWarning}</span>
              </div>
            )}

            {preview.summary.byCurrency && Object.keys(preview.summary.byCurrency).length > 0 && (
              <p className="mt-3 text-[11px] text-slate-600 dark:text-slate-300">
                Para birimi kırılımı: {Object.entries(preview.summary.byCurrency).map(([currency, totals]) =>
                  `${currency}: satış ${formatCurrency(totals.salesGross, currency)}, alış/gider ${formatCurrency(totals.purchaseGross, currency)}, KDV ${formatCurrency(totals.netTax, currency)} (${totals.documentCount} belge)`
                ).join(' · ')}
              </p>
            )}

            {preview.summary.bySubtype && Object.values(preview.summary.bySubtype).some((count) => count > 0) && (
              <p className="mt-1 text-[11px] text-slate-600 dark:text-slate-300">
                İadeler: satış {preview.summary.bySubtype.sales_return ?? 0} · alış {preview.summary.bySubtype.purchase_return ?? 0}
              </p>
            )}

            {issueSummary.byCode.length > 0 && (
              <div className="mt-3 space-y-1.5">
                {preview.issuesTruncated && (
                  <p className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    Toplam {preview.issueCount.toLocaleString('tr-TR')} sorun bulundu. Aşağıdaki sayılar tüm dosyayı kapsar; ham örnekler ilk 50 kayıtla sınırlandı.
                  </p>
                )}
                {issueSummary.byCode.map((issue) => (
                  <div
                    key={issue.code}
                    className={cn(
                      'flex items-start gap-2 rounded-lg border p-2 text-[11px]',
                      issue.severity === 'error'
                        ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300'
                        : 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-300'
                    )}
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      <strong className="font-semibold">{describeIssueCode(issue.code)}</strong> — {issue.count} kayıt.
                      <span className="opacity-80"> Örnek: {issue.sample}</span>
                    </span>
                  </div>
                ))}
              </div>
            )}

            {preview.preview.length > 0 && (
              <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full min-w-max text-left text-[11px]">
                  <thead className="bg-slate-100 dark:bg-slate-900">
                    <tr>
                      {['Kaynak', 'Tür', 'Belge no', 'Tarih', 'Cari', 'Matrah', 'KDV', 'Toplam'].map((header) => (
                        <th key={header} className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.preview.slice(0, 10).map((document, index) => (
                      <tr key={index} className="border-t border-slate-200 dark:border-slate-800">
                        <td className="px-2 py-1 text-slate-500 dark:text-slate-400">{String(document.sourceRow ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">
                          {DOCUMENT_TYPE_LABELS[document.documentType as DocumentType] || String(document.documentType ?? '')}
                          {document.documentSubtype ? ` · ${document.documentSubtype === 'sales_return' ? 'Satış iade' : 'Alış iade'}` : ''}
                        </td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{String(document.documentNo ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{String(document.documentDate ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{String(document.counterparty ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{formatCurrency(document.netAmount as number | null, String(document.currency || preview.summary.reportingCurrency || 'TRY'))}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{formatCurrency(document.taxAmount as number | null, String(document.currency || preview.summary.reportingCurrency || 'TRY'))}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{formatCurrency(document.grossAmount as number | null, String(document.currency || preview.summary.reportingCurrency || 'TRY'))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {readiness.reason || 'Eşleme doğruysa aktarabilirsiniz. Aynı dosyanın tekrar aktarımı önceki veri setini tazeler.'}
              </p>
              <button
                type="button"
                onClick={runImport}
                disabled={!readiness.canImport || isImporting}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isImporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}
                İçe aktar
              </button>
            </div>
          </section>
        </>
      )}
        </div>
      </details>
    </div>
  );
}

function Metric({ label, value, tone = 'neutral' }: { label: string; value: string; tone?: 'neutral' | 'good' | 'warn' | 'bad' }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-2.5 dark:border-slate-800 dark:bg-slate-900/60">
      <p className="text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
      <p className={cn(
        'mt-0.5 text-sm font-bold',
        tone === 'good' && 'text-emerald-600 dark:text-emerald-400',
        tone === 'warn' && 'text-amber-600 dark:text-amber-400',
        tone === 'bad' && 'text-red-600 dark:text-red-400',
        tone === 'neutral' && 'text-slate-800 dark:text-slate-100'
      )}>
        {value}
      </p>
    </div>
  );
}
