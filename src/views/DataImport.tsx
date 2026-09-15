import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BarChart3,
  BrainCircuit,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  FileText,
  Network,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { useDropzone } from 'react-dropzone';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';
import { cn } from '../lib/utils';
import { ConfidenceBadge } from '../components/ui/ConfidenceBadge';
import { resolveStatusVerdict } from '../components/ui/StatusVerdict';
import type { User, DatasetType, DatasetIntelligenceSummary } from '../types';
import DataAuditPanel from '../components/DataAuditPanel';

interface DatasetMeta {
  id: number;
  filename: string;
  row_count: number;
  column_count: number;
  is_active: number;
  include_in_analysis: number;
  source_type: 'file' | 'json' | 'rest' | 'sql' | 'etl';
  source_ref: string | null;
  warning: string | null;
  created_at: string;
}

interface ConnectionMeta {
  id: number;
  name: string;
  type: string;
  config: string | Record<string, unknown>;
  encryptionStatus?: string;
  created_at: string;
}

interface DocumentMeta {
  id: number;
  filename: string;
  chunks_count: number;
  status: string;
  created_at: string;
}

interface AnalysisGroup {
  datasetIds: number[];
  /**
   * Analizi gerçekten yöneten dosya. `is_active` bayrağı tek başına yeterli
   * değil: kapsam dışı bırakılan bir dosya aktif işaretli kalabiliyor ve
   * ekranda "Ana Dosya" rozeti yanlış dosyanın üstünde görünüyordu.
   */
  anchorDatasetId: number | null;
  datasetCount: number;
  selectedDatasetCount: number;
  excludedFilenames: string[];
  filename: string | null;
  rowCount: number;
  columnCount: number;
  sourceColumnCount?: number;
  scopeReason?: 'READY' | 'NO_DATASET' | 'ALL_EXCLUDED';
  scopeMessage?: string | null;
}

interface DataImportProps {
  user: User;
  onNextView?: () => void;
  onOpenEnterprise?: () => void;
}

type WorkspaceTab = 'files' | 'api';
type Notice = { type: 'success' | 'error'; text: string } | null;

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('tr-TR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const parseConnectionUrl = (config: ConnectionMeta['config']) => {
  try {
    const parsed = typeof config === 'string' ? JSON.parse(config) : config;
    if (typeof parsed?.url === 'string') return parsed.url;
    if (typeof parsed?.host === 'string') return `${parsed.host}:${parsed.port || 5432}/${parsed.database || ''}`;
    return 'Gizli bağlantı yapılandırması';
  } catch {
    return 'Gizli bağlantı yapılandırması';
  }
};

const TYPE_LABELS: Record<DatasetType, string> = {
  insurance: 'Sigorta (poliçe, hasar, acente)',
  financial: 'Finansal / Muhasebe Verisi',
  sales: 'Satış ve E-Ticaret Verisi',
  hr: 'İnsan Kaynakları / Personel Verisi',
  inventory: 'Stok ve Depo Yönetimi',
  operations: 'Operasyon ve Üretim Verisi',
  customer_feedback: 'Müşteri Geri Bildirimleri & Yorumlar',
  churn: 'Müşteri Kaybı (Churn) Verisi',
  generic_tabular: 'Genel Tablosal Veri'
};

export default function DataImport({ user, onNextView, onOpenEnterprise }: DataImportProps) {
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('files');
  const [datasets, setDatasets] = useState<DatasetMeta[]>([]);
  const [analysisGroup, setAnalysisGroup] = useState<AnalysisGroup | null>(null);
  const [connections, setConnections] = useState<ConnectionMeta[]>([]);
  const [documents, setDocuments] = useState<DocumentMeta[]>([]);
  const [activeIntelligence, setActiveIntelligence] = useState<DatasetIntelligenceSummary | null>(null);
  const [isSuggestingType, setIsSuggestingType] = useState(false);
  const [isResolvingSemantics, setIsResolvingSemantics] = useState(false);
  const [confirmingMapping, setConfirmingMapping] = useState<string | null>(null);
  const [editingField, setEditingField] = useState<string | null>(null);
  const [typeSuggestion, setTypeSuggestion] = useState<{ type: DatasetType; reason: string; confidence: string } | null>(null);
  const [isChangingTypeOpen, setIsChangingTypeOpen] = useState(false);
  const [isUpdatingType, setIsUpdatingType] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isUploading, setIsUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [scopingId, setScopingId] = useState<number | null>(null);
  const [focusingId, setFocusingId] = useState<number | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const [pendingXmlFile, setPendingXmlFile] = useState<File | null>(null);

  const canWrite = user.role === 'admin' || user.role === 'analyst';
  const canManageConnections = user.role === 'admin';

  /**
   * `sadeceVeriSetleri` verildiginde baglanti ve belge uclari YENIDEN CEKILMEZ.
   *
   * Bir dosyanin analiz kapsamini acip kapatmak ya da ana dosyayi degistirmek,
   * kurumsal baglantilari veya yuklenmis belgeleri etkileyemez; buna ragmen her
   * islemden sonra dort ucun dordu birden cagriliyordu. Ikisi bu islemler icin
   * her zaman gereksiz ve kullaniciyi bekletiyordu.
   */
  const loadSourceData = useCallback(async (sadeceVeriSetleri = false) => {
    setIsLoading(true);
    try {
      const headers = authHeaders();
      const [datasetResponse, analysisGroupResponse, connectionResponse, documentResponse] = await Promise.all([
        apiFetch(getApiUrl('/api/dataset/list'), { headers }),
        apiFetch(getApiUrl('/api/dataset/analysis-group'), { headers }),
        sadeceVeriSetleri ? Promise.resolve(null) : apiFetch(getApiUrl('/api/enterprise/connections'), { headers }),
        sadeceVeriSetleri ? Promise.resolve(null) : apiFetch(getApiUrl('/api/enterprise/documents'), { headers }),
      ]);

      if (!datasetResponse.ok) throw new Error('Veri kaynakları yüklenemedi.');
      const datasetList: DatasetMeta[] = await datasetResponse.json();
      setDatasets(datasetList);
      setAnalysisGroup(analysisGroupResponse.ok ? await analysisGroupResponse.json() : null);
      if (connectionResponse) setConnections(connectionResponse.ok ? await connectionResponse.json() : []);
      if (documentResponse) setDocuments(documentResponse.ok ? await documentResponse.json() : []);

      const activeDs = datasetList.find((d) => Number(d.is_active) === 1) || datasetList[0];
      if (activeDs) {
        try {
          const intelRes = await apiFetch(getApiUrl(`/api/dataset/${activeDs.id}/intelligence`), { headers });
          if (intelRes.ok) {
            const intelData = await intelRes.json();
            setActiveIntelligence(intelData);
          } else {
            setActiveIntelligence(null);
          }
        } catch {
          setActiveIntelligence(null);
        }
      } else {
        setActiveIntelligence(null);
      }
    } catch (error) {
      setNotice({
        type: 'error',
        text: error instanceof Error ? error.message : 'Veri merkezi yüklenemedi.',
      });
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Kural motoru türü belirleyemediğinde (genel tablo) kullanıcı isterse
   * yapay zekâdan öneri ister. Öneri otomatik uygulanmaz: kullanıcı görüp
   * onaylayınca mevcut "türü değiştir" akışıyla kaydedilir.
   */
  const handleSuggestType = async () => {
    if (!activeIntelligence || !canWrite) return;
    setIsSuggestingType(true);
    setTypeSuggestion(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${activeIntelligence.datasetId}/intelligence/suggest-type`), {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data?.error?.message || 'Tür önerisi alınamadı.');
      }
      setTypeSuggestion(data.suggestion);
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Tür önerisi alınamadı.' });
    } finally {
      setIsSuggestingType(false);
    }
  };

  const handleUpdateDatasetType = async (newType: DatasetType) => {
    if (!activeIntelligence || !canWrite) return;
    setIsUpdatingType(true);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${activeIntelligence.datasetId}/intelligence`), {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ datasetType: newType })
      });
      if (response.ok) {
        const updated = await response.json();
        setActiveIntelligence(updated);
        setIsChangingTypeOpen(false);
        setNotice({ type: 'success', text: `Veri seti türü '${TYPE_LABELS[newType] || newType}' olarak güncellendi.` });
      } else {
        throw new Error('Veri seti türü güncellenemedi.');
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Veri seti türü güncellenemedi.' });
    } finally {
      setIsUpdatingType(false);
    }
  };

  const handleResolveSemantics = async () => {
    if (!activeIntelligence || !canWrite || !activeIntelligence.semanticMapping?.requiresExpertReview) return;
    setIsResolvingSemantics(true);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${activeIntelligence.datasetId}/intelligence/resolve-semantics`), {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' }
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.error?.message || 'Kolon belirsizlikleri çözümlenemedi.');
      setActiveIntelligence((current) => current ? { ...current, semanticMapping: data.mapping } : current);
      const resolvedCount = Array.isArray(data.decisions)
        ? data.decisions.filter((decision: { column?: string | null }) => Boolean(decision.column)).length
        : 0;
      setNotice({
        type: 'success',
        text: resolvedCount > 0
          ? `İkinci uzman ${resolvedCount} kolon belirsizliğini çözdü.`
          : 'İkinci uzman yeterli kanıt bulamadı; belirsiz alanlar güvenli biçimde boş bırakıldı.'
      });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Kolon belirsizlikleri çözümlenemedi.' });
    } finally {
      setIsResolvingSemantics(false);
    }
  };

  const handleConfirmMapping = async (sourceColumn: string, semanticType: string | null) => {
    if (!activeIntelligence || !canWrite) return;
    setConfirmingMapping(`${sourceColumn}:${semanticType ?? 'UNKNOWN'}`);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${activeIntelligence.datasetId}/intelligence/confirm-mapping`), {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceColumn, semanticType })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.error?.message || 'Kolon eşlemesi kaydedilemedi.');
      setActiveIntelligence((current) => current ? {
        ...current,
        semanticMapping: data.mapping,
        capabilities: data.capabilities,
        resultsConfig: data.resultsConfig
      } : current);
      setNotice({ type: 'success', text: semanticType ? `${sourceColumn} → ${semanticType} doğrulandı.` : `${sourceColumn} bilinmeyen alan olarak bırakıldı.` });
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Kolon eşlemesi kaydedilemedi.' });
    } finally {
      setConfirmingMapping(null);
    }
  };

  useEffect(() => {
    void loadSourceData();
  }, [loadSourceData]);

  const analysisDatasetIds = useMemo(() => new Set(analysisGroup?.datasetIds || []), [analysisGroup]);
  const analysisDatasets = useMemo(() => datasets.filter((dataset) => analysisDatasetIds.has(dataset.id)), [analysisDatasetIds, datasets]);
  const totalRows = Number(analysisGroup?.rowCount || 0);
  // Sistemin ekledigi `kaynak_dosya` kolonu kullanicinin verisi degil; ekranda
  // "Toplam sütun sayısı" olarak sunucunun verdigi kullanici kolon sayisi
  // gosterilir. Eski deger, 9 kolonluk bir dosyanin altinda "10" yaziyordu.
  const totalColumns = Number(analysisGroup?.sourceColumnCount ?? analysisGroup?.columnCount ?? 0);
  const latestUpdate = useMemo(() => {
    const timestamps = [
      ...datasets.map((item) => item.created_at),
      ...connections.map((item) => item.created_at),
      ...documents.map((item) => item.created_at),
    ].filter(Boolean);
    if (timestamps.length === 0) return 'Henüz veri yok';
    return formatDate(timestamps.sort((a, b) => Date.parse(b) - Date.parse(a))[0]);
  }, [connections, datasets, documents]);

  const uploadFile = useCallback(async (file: File, invoiceDirection?: 'sales_invoice' | 'purchase_invoice') => {
    setIsUploading(true);
    setNotice(null);
    const formData = new FormData();
    formData.append('file', file);
    if (invoiceDirection) formData.append('invoiceDirection', invoiceDirection);

    try {
      const response = await apiFetch(getApiUrl('/api/upload'), {
        method: 'POST',
        headers: authHeaders(),
        body: formData,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || 'Dosya yüklenemedi.');

      setNotice({
        type: 'success',
        text: `${data.filename} yüklendi ve ana dosya olarak seçildi: ${Number(data.rowCount).toLocaleString('tr-TR')} satır, ${data.columnCount} sütun.${data.warning ? ` ${data.warning}` : ''}`,
      });
      await loadSourceData();
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Dosya yüklenemedi.' });
    } finally {
      setIsUploading(false);
    }
  }, [canWrite, loadSourceData]);

  const onDrop = useCallback(async (acceptedFiles: File[]) => {
    const file = acceptedFiles[0];
    if (!file || !canWrite) return;
    if (file.name.toLocaleLowerCase('tr-TR').endsWith('.xml')) {
      setPendingXmlFile(file);
      setNotice(null);
      return;
    }
    await uploadFile(file);
  }, [canWrite, uploadFile]);

  const handleDelete = async (dataset: DatasetMeta) => {
    if (!canWrite || !window.confirm(`"${dataset.filename}" veri setini silmek istiyor musunuz?`)) return;
    setDeletingId(dataset.id);
    setNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${dataset.id}`), {
        method: 'DELETE',
        headers: authHeaders(),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Veri seti silinemedi.');
      setNotice({ type: 'success', text: `${dataset.filename} veri merkezinden kaldırıldı.` });
      await loadSourceData();
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Veri seti silinemedi.' });
    } finally {
      setDeletingId(null);
    }
  };

  const handleSync = async (connection: ConnectionMeta) => {
    if (!canWrite || connection.encryptionStatus !== 'encrypted') return;
    setSyncingId(connection.id);
    setNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/enterprise/connections/${connection.id}/ingest`), {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Veri kaynağı eşitlenemedi.');
      setNotice({
        type: 'success',
        text: `${connection.name} güncellendi. Son alınan ${Number(data.dataset?.rowCount || 0).toLocaleString('tr-TR')} satır incelemeye hazır.`,
      });
      await loadSourceData();
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Veri kaynağı eşitlenemedi.' });
    } finally {
      setSyncingId(null);
    }
  };

  const handleAnalysisScope = async (dataset: DatasetMeta) => {
    if (!canWrite) return;
    const enabled = Number(dataset.include_in_analysis) !== 1;
    setScopingId(dataset.id);
    setNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${dataset.id}/analysis-scope`), {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Analiz kapsamı güncellenemedi.');
      setNotice({
        type: 'success',
        text: enabled
          ? `${dataset.filename} incelemeye eklendi.`
          : `${dataset.filename} silinmeden inceleme dışında bırakıldı.`,
      });
      await loadSourceData(true);
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Analiz kapsamı güncellenemedi.' });
    } finally {
      setScopingId(null);
    }
  };

  const handleAnalysisFocus = async (dataset: DatasetMeta) => {
    if (!canWrite || Number(dataset.include_in_analysis) !== 1 || Number(dataset.is_active) === 1) return;
    setFocusingId(dataset.id);
    setNotice(null);
    try {
      const response = await apiFetch(getApiUrl(`/api/dataset/${dataset.id}/active`), {
        method: 'PUT',
        headers: authHeaders(),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || 'Ana dosya değiştirilemedi.');
      setNotice({ type: 'success', text: `${dataset.filename} ana dosya yapıldı. Birlikte incelenebilen diğer dosyalar otomatik olarak eklendi.` });
      await loadSourceData(true);
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Ana dosya değiştirilemedi.' });
    } finally {
      setFocusingId(null);
    }
  };

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    onDropRejected: (rejections) => {
      const code = rejections[0]?.errors[0]?.code;
      setNotice({
        type: 'error',
        text: code === 'file-too-large'
          ? 'Dosya 25 MiB sınırını aşıyor; hiçbir veri yüklenmedi. Büyük veri için Veritabanı/REST bağlantısını kullanın veya dosyayı bölün.'
          : 'Bu dosya biçimi desteklenmiyor. CSV, TSV, TXT, XLS, XLSX, UBL XML veya JSON dosyası seçin.'
      });
    },
    onDragEnter: () => undefined,
    onDragLeave: () => undefined,
    onDragOver: () => undefined,
    accept: {
      'text/csv': ['.csv', '.txt'],
      'text/plain': ['.csv', '.tsv', '.txt'],
      'text/tab-separated-values': ['.tsv'],
      'application/json': ['.json'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
      'application/vnd.ms-excel': ['.xls'],
      'application/xml': ['.xml'],
      'text/xml': ['.xml'],
    },
    multiple: false,
    maxFiles: 1,
    maxSize: 25 * 1024 * 1024,
    disabled: !canWrite || isUploading,
  });

  const metrics = [
    { label: 'Birlikte İncelenen', value: analysisDatasets.length.toLocaleString('tr-TR'), helper: `${analysisGroup?.selectedDatasetCount || 0} seçili dosya içinden`, icon: Database },
    { label: 'Toplam Satır', value: totalRows.toLocaleString('tr-TR'), helper: 'İncelenecek bilgiler', icon: BarChart3 },
    { label: 'Bilgi Başlığı', value: totalColumns.toLocaleString('tr-TR'), helper: 'Toplam sütun sayısı', icon: Network },
    { label: 'Son Güncelleme', value: latestUpdate, helper: 'En son değişiklik', icon: RefreshCw },
  ];

  const flow = [
    { label: 'Veri Ekle', helper: `${datasets.length + connections.length} dosya veya bağlantı`, icon: Database, ready: datasets.length + connections.length > 0 },
    { label: 'Kontrol Et', helper: `${analysisDatasets.length} dosya hazır`, icon: ShieldCheck, ready: analysisDatasets.length > 0 },
    { label: 'Sonuçları Gör', helper: `${totalRows.toLocaleString('tr-TR')} satır`, icon: BarChart3, ready: totalRows > 0 },
    { label: 'Asistana Sor', helper: `${documents.length} ek belge`, icon: Sparkles, ready: analysisDatasets.length > 0 },
    { label: 'Tahmin Al', helper: 'Otomatik tahmin', icon: BrainCircuit, ready: totalRows >= 3 },
  ];

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-6 p-4 pb-6 md:p-8 lg:p-10">
      {pendingXmlFile && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="xml-direction-title">
          <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl dark:border-slate-700 dark:bg-slate-900">
            <h2 id="xml-direction-title" className="text-lg font-bold text-slate-900 dark:text-white">Bu e-Fatura hangi yönde?</h2>
            <p className="mt-2 break-all text-xs font-semibold text-indigo-600 dark:text-indigo-300">{pendingXmlFile.name}</p>
            <p className="mt-3 text-sm leading-6 text-slate-600 dark:text-slate-300">
              Gelir ve giderin ters hesaplanmaması için sistem fatura yönünü tahmin etmez. Dosyanıza uygun seçeneği seçin.
            </p>
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => {
                  const file = pendingXmlFile;
                  setPendingXmlFile(null);
                  void uploadFile(file, 'sales_invoice');
                }}
                className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-left transition-colors hover:bg-emerald-100 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:hover:bg-emerald-500/15"
              >
                <span className="block text-sm font-bold text-emerald-800 dark:text-emerald-300">Kestiğim satış faturası</span>
                <span className="mt-1 block text-xs leading-5 text-emerald-700/75 dark:text-emerald-200/65">Müşteriye düzenledim; satış/gelir olarak incelensin.</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const file = pendingXmlFile;
                  setPendingXmlFile(null);
                  void uploadFile(file, 'purchase_invoice');
                }}
                className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-left transition-colors hover:bg-amber-100 dark:border-amber-500/25 dark:bg-amber-500/10 dark:hover:bg-amber-500/15"
              >
                <span className="block text-sm font-bold text-amber-800 dark:text-amber-300">Gelen alış faturası</span>
                <span className="mt-1 block text-xs leading-5 text-amber-700/75 dark:text-amber-200/65">Tedarikçiden aldım; alış/gider olarak incelensin.</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => setPendingXmlFile(null)}
              className="mt-4 w-full rounded-lg border border-slate-300 px-4 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Vazgeç
            </button>
          </div>
        </div>
      )}
      <header className="relative flex flex-col gap-4 overflow-hidden rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 md:p-8 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            Verileriniz Güvenli Alanınızda Saklanır
          </div>
          {/*
            BASLIK VE ACIKLAMA KALDIRILDI.
            Bu ekran artik tek basina degil, "Veri Kaynakları" catisinin
            "Dosya yükle" sekmesi olarak calisiyor (`DataSources.tsx`). Ust
            tarafta zaten sayfa basligi, bir aciklama satiri ve sekmenin kendi
            yardim metni var; buradaki ikinci baslik masaustunde ayni boyutta
            IKI sayfa basligi ust uste gorunmesine yol aciyordu (olculdu
            2026-09-02: "Veri Kaynakları" ve "Veri Yönetimi", ikisi de 24px).
            Guvenlik rozeti ve sagdaki eylem dugmeleri korundu; onlar tekrar
            etmiyor ve is yapiyorlar.
          */}
        </div>
        <div className="relative flex flex-wrap gap-2.5">
          {onOpenEnterprise && canManageConnections && (
            <button
              type="button"
              onClick={onOpenEnterprise}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <ShieldCheck className="h-4 w-4 text-blue-500" />
              Sistem Bağlantısı Ekle
            </button>
          )}
          {onNextView && (
            <button
              type="button"
              onClick={onNextView}
              disabled={analysisDatasets.length === 0}
              className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40 shadow-sm"
            >
              Sonuçları Gör
              <ArrowRight className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {metrics.map((metric) => (
          <div
            key={metric.label}
            className="interactive-card animate-fade-in-up min-w-0 rounded-2xl border border-slate-200/70 bg-white p-5 shadow-sm transition-shadow duration-200 hover:shadow-md dark:border-slate-800/70 dark:bg-slate-900 md:p-6"
          >
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{metric.label}</p>
              <metric.icon className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            </div>
            <p className="mt-2.5 truncate text-2xl font-bold text-slate-900 dark:text-slate-100">{metric.value}</p>
            <p className="mt-0.5 text-xs text-slate-400 dark:text-slate-500">{metric.helper}</p>
          </div>
        ))}
      </section>

      {/*
        Denetim, YUKLEMEDEN HEMEN SONRA gorunur.
        Urunun ilk temas noktasi bu: bir tahmin "bekleyip gorulur", ama bir veri
        bulgusu bugun dogrulanabilir. Kullanici dosyasini yukler, bulgu cikar,
        acip bakar, dogru cikar — guven burada kurulur.
        `key` veri seti degisince paneli yeniden kurar; aksi halde yeni dosya
        yuklendiginde eski dosyanin denetimi ekranda kalirdi.
      */}
      {datasets.length > 0 && (
        <DataAuditPanel key={`${datasets.length}-${datasets[datasets.length - 1]?.id ?? 0}`} />
      )}

      <section className="border-y border-slate-200 py-4 dark:border-slate-800">
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 dark:border-slate-800 dark:bg-slate-800 md:grid-cols-5">
          {flow.map((step, index) => (
            <div key={step.label} className="relative flex min-h-20 items-center gap-3 bg-white px-4 py-3 dark:bg-slate-900">
              <div className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-md border',
                step.ready
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-600 dark:border-emerald-500/20 dark:bg-emerald-950/30 dark:text-emerald-400'
                  : 'border-slate-200 bg-slate-50 text-slate-400 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-500',
              )}>
                <step.icon className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-slate-400">0{index + 1}</span>
                  <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">{step.label}</p>
                </div>
                <p className="mt-0.5 truncate text-xs text-slate-400 dark:text-slate-500">{step.helper}</p>
              </div>
            </div>
          ))}
        </div>
      </section>

      {notice && (
        <div
          role="status"
          className={cn(
            'flex items-start gap-3 rounded-lg border px-4 py-3 text-sm font-medium',
            notice.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-300'
              : 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300',
          )}
        >
          {notice.type === 'success' ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />}
          {notice.text}
        </div>
      )}

      {!canWrite && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-300">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
          Viewer rolüyle veri kaynaklarını görüntüleyebilirsiniz; yükleme, eşitleme ve silme işlemleri kapalıdır.
        </div>
      )}

      <div className="flex items-center gap-1 border-b border-slate-200 dark:border-white/10" role="tablist" aria-label="Veri kaynağı türü">
        <button
          type="button"
          role="tab"
          aria-selected={workspaceTab === 'files'}
          onClick={() => setWorkspaceTab('files')}
          className={cn(
            'flex items-center gap-2 border-b-2 px-4 py-3 text-xs font-bold transition-colors',
            workspaceTab === 'files'
              ? 'border-indigo-600 text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
              : 'border-transparent text-slate-400 hover:text-slate-700 dark:hover:text-white',
          )}
        >
          <FileSpreadsheet className="h-4 w-4" />
          Yüklediğim Dosyalar
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-white/10 dark:text-white/50">{datasets.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspaceTab === 'api'}
          onClick={() => setWorkspaceTab('api')}
          className={cn(
            'flex items-center gap-2 border-b-2 px-4 py-3 text-xs font-bold transition-colors',
            workspaceTab === 'api'
              ? 'border-indigo-600 text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
              : 'border-transparent text-slate-400 hover:text-slate-700 dark:hover:text-white',
          )}
        >
          <Network className="h-4 w-4" />
          Bağlı Sistemler
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-white/10 dark:text-white/50">{connections.length}</span>
        </button>
      </div>

      {workspaceTab === 'files' ? (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
          <section className="min-w-0">
            <div className="mb-4 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-slate-900 dark:text-white">İncelenecek dosyalar</h2>
                <p className="mt-1 text-xs text-slate-500 dark:text-white/45">Ana dosyayla benzer başlıklara sahip dosyalar birlikte incelenir. Farklı bilgiler içeren dosyalarınız ayrı ve güvenli biçimde saklanır.</p>
              </div>
              {isLoading && <RefreshCw className="h-4 w-4 animate-spin text-slate-400" />}
            </div>

            {/*
              Bir dosya analiz grubuna GIRMEDIGINDE sebebi burada yazilir.
              Onceden yalnizca "hicbiri kapsamda degil" durumu anlatiliyordu;
              kismi dislanmada ekran "Birlikte İncelenen 1 / 2 seçili dosya
              içinden" deyip susuyordu ve kullanici nedenini ogrenemiyordu.
            */}
            {analysisGroup?.scopeReason !== 'ALL_EXCLUDED'
              && (analysisGroup?.excludedFilenames?.length ?? 0) > 0
              && analysisGroup?.scopeMessage && (
              <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300">
                <p className="font-bold">Bazı dosyalar ayrı inceleniyor</p>
                <p className="mt-1">{analysisGroup.scopeMessage}</p>
              </div>
            )}

            {analysisGroup?.scopeReason === 'ALL_EXCLUDED' && (
              <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300">
                <p className="font-bold">Hiçbir dosya inceleme kapsamında değil</p>
                <p className="mt-1">
                  {analysisGroup.scopeMessage
                    || 'Dosyalarınız duruyor ama hepsi inceleme dışında bırakılmış. Aşağıdan en az bir dosyayı incelemeye ekleyin; gösterge paneli ve raporlar o zaman dolacak.'}
                </p>
              </div>
            )}

            {activeIntelligence && (
              <div className="mb-6 overflow-hidden rounded-xl border border-indigo-200 bg-gradient-to-br from-indigo-50/70 via-white to-sky-50/50 p-5 shadow-sm dark:border-indigo-900/50 dark:from-slate-900 dark:via-slate-900 dark:to-slate-950">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between border-b border-indigo-100 pb-4 dark:border-indigo-900/40">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm dark:bg-indigo-500">
                      <Sparkles className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">Veri Seti Zekası</span>
                        <ConfidenceBadge band={activeIntelligence.classification.confidenceBand} />
                      </div>
                      <h3 className="text-base font-bold text-slate-900 dark:text-white">
                        {TYPE_LABELS[activeIntelligence.classification.primaryType] || activeIntelligence.classification.primaryType}
                      </h3>
                      {activeIntelligence.classification.primaryType === 'generic_tabular' && canWrite && (
                        <button
                          type="button"
                          onClick={handleSuggestType}
                          disabled={isSuggestingType}
                          className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-600 underline decoration-dotted underline-offset-2 hover:text-indigo-700 disabled:opacity-50 dark:text-indigo-400"
                        >
                          {isSuggestingType ? 'Yapay zekâ inceliyor…' : 'Türü yapay zekâ ile tahmin ettir'}
                        </button>
                      )}
                    </div>
                  </div>

                  {canWrite && (
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => setIsChangingTypeOpen(!isChangingTypeOpen)}
                        disabled={isUpdatingType}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 shadow-sm transition hover:bg-indigo-50 dark:border-indigo-800 dark:bg-slate-800 dark:text-indigo-300 dark:hover:bg-slate-700"
                      >
                        {isUpdatingType ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <BrainCircuit className="h-3.5 w-3.5" />}
                        Türü Değiştir
                      </button>

                      {isChangingTypeOpen && (
                        <div className="absolute right-0 top-full z-20 mt-1.5 w-64 overflow-hidden rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl dark:border-slate-700 dark:bg-slate-900">
                          <p className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">Kategori Seçin</p>
                          {(Object.keys(TYPE_LABELS) as DatasetType[]).map((typeKey) => (
                            <button
                              key={typeKey}
                              type="button"
                              onClick={() => void handleUpdateDatasetType(typeKey)}
                              className={cn(
                                'flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs font-medium transition',
                                activeIntelligence.classification.primaryType === typeKey
                                  ? 'bg-indigo-50 font-bold text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                                  : 'text-slate-700 hover:bg-slate-50 dark:text-slate-200 dark:hover:bg-slate-800'
                              )}
                            >
                              <span>{TYPE_LABELS[typeKey]}</span>
                              {activeIntelligence.classification.primaryType === typeKey && <CheckCircle2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 text-xs">
                  {typeSuggestion && (
                    <div className="sm:col-span-3 rounded-lg border border-indigo-200 bg-indigo-50/60 p-3 dark:border-indigo-800/60 dark:bg-indigo-950/30">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                        Yapay zekâ önerisi ({typeSuggestion.confidence === 'medium' ? 'orta güven' : 'düşük güven'})
                      </p>
                      <p className="mt-1 text-slate-800 dark:text-slate-200">
                        <strong>{TYPE_LABELS[typeSuggestion.type] || typeSuggestion.type}</strong> — {typeSuggestion.reason}
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleUpdateDatasetType(typeSuggestion.type)}
                          disabled={isUpdatingType}
                          className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          Bu türü uygula
                        </button>
                        <button
                          type="button"
                          onClick={() => setTypeSuggestion(null)}
                          className="rounded-md border border-slate-300 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:border-slate-700 dark:text-slate-300"
                        >
                          Yok say
                        </button>
                        <span className="text-[10px] text-slate-500 dark:text-slate-400">Öneri, siz uygulamadıkça kaydedilmez.</span>
                      </div>
                    </div>
                  )}

                  <div>
                    <span className="font-semibold text-slate-500 dark:text-slate-400">Tespit Nedenleri:</span>
                    <p className="mt-1 text-slate-800 dark:text-slate-200 leading-relaxed">
                      {activeIntelligence.classification.matchedSignals.length > 0
                        ? activeIntelligence.classification.matchedSignals.join(' · ')
                        : 'Genel tablo ve kolon dağılımı analizi uygulandı.'}
                    </p>
                  </div>

                  {activeIntelligence.semanticMapping && (
                    <div className="sm:col-span-2 lg:col-span-3 rounded-lg border border-slate-200 bg-white/70 p-3 dark:border-slate-700 dark:bg-slate-900/40">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-semibold text-slate-700 dark:text-slate-200">Semantik Kolon Eşleme</span>
                          <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                            {activeIntelligence.semanticMapping.fields.filter((field) => field.status === 'mapped').length} alan eşlendi
                            {' · '}zorunlu alan kapsaması %{activeIntelligence.semanticMapping.requiredCoveragePct}
                            {' · '}{activeIntelligence.semanticMapping.conflicts.length} çakışma
                          </p>
                        </div>
                        {activeIntelligence.semanticMapping.requiresExpertReview && !activeIntelligence.semanticMapping.resolvedAt && canWrite && (
                          <button
                            type="button"
                            onClick={() => void handleResolveSemantics()}
                            disabled={isResolvingSemantics}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                          >
                            {isResolvingSemantics ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <BrainCircuit className="h-3.5 w-3.5" />}
                            Belirsiz kolonları ikinci uzmana sor
                          </button>
                        )}
                        {activeIntelligence.semanticMapping.requiresExpertReview && activeIntelligence.semanticMapping.resolvedAt && (
                          <span className="text-[10px] font-semibold text-amber-600 dark:text-amber-300">
                            İkinci uzman inceledi; kanıtı yetersiz alanlar kullanılmıyor.
                          </span>
                        )}
                      </div>
                      {(() => {
                        /**
                         * Yalnizca GERCEK belirsizlikler listelenir; hangisinin
                         * gercek oldugunu esleme zaten `expertEligibleFields`
                         * icinde soyluyor (kabul barajini gecmis tepe aday).
                         *
                         * OLCULEN ZARAR (2026-09-12, gercek Logo mizani): baraj
                         * ALTINDA kalan 14 zayif eslesme de "belirsiz" sayiliyor,
                         * belirsizler BASA siralanip ilk 14 alindigi icin dogru
                         * taninan 8 kolon ekrandan tumuyle disari itiliyordu.
                         * Kullanici kolonlarinin tamami dogru eslesmisken sadece
                         * "Dusuk guven" satirlari goruyordu.
                         */
                        const gercekBelirsiz = new Set(activeIntelligence.semanticMapping.expertEligibleFields);
                        const rows = activeIntelligence.semanticMapping.fields
                          .filter((field) => field.status === 'mapped' || gercekBelirsiz.has(field.field))
                          .sort((a, b) => (a.status === b.status ? 0 : a.status === 'ambiguous' ? -1 : 1))
                          .slice(0, 14);
                        const sampleValuesFor = (column: string | null) => {
                          if (!column || !activeIntelligence.profile) return null;
                          const col = activeIntelligence.profile.columns.find((c) => c.name === column);
                          return col?.sampleValues?.length ? col.sampleValues.slice(0, 3).join(', ') : null;
                        };
                        return (
                          <div className="mt-2 overflow-x-auto">
                            <table className="w-full min-w-[560px] text-left text-[11px]">
                              <thead>
                                <tr className="text-slate-500 dark:text-slate-400">
                                  <th className="py-1.5 pr-3 font-semibold">Kolon</th>
                                  <th className="py-1.5 pr-3 font-semibold">Sistemin anladığı anlam</th>
                                  <th className="py-1.5 pr-3 font-semibold">Örnek değer</th>
                                  <th className="py-1.5 pr-3 font-semibold">Güven</th>
                                  {canWrite && <th className="py-1.5 font-semibold">&nbsp;</th>}
                                </tr>
                              </thead>
                              <tbody>
                                {rows.map((field) => {
                                  const isEditing = editingField === field.field;
                                  const sample = sampleValuesFor(field.column) ?? sampleValuesFor(field.candidates[0]?.column ?? null);
                                  return (
                                    <React.Fragment key={field.field}>
                                      <tr className="border-t border-slate-100 dark:border-slate-800">
                                        <td className="py-1.5 pr-3 font-medium text-slate-800 dark:text-slate-100">{field.column ?? '—'}</td>
                                        <td className="py-1.5 pr-3 text-slate-600 dark:text-slate-300">
                                          {field.label}
                                          {field.status === 'ambiguous' && (
                                            <span className="ml-1.5 text-[10px] text-amber-600 dark:text-amber-400">· {field.conflictReason || 'Ek doğrulama gerekli.'}</span>
                                          )}
                                        </td>
                                        <td className="py-1.5 pr-3 text-slate-500 dark:text-slate-400">{sample ?? '—'}</td>
                                        <td className="py-1.5 pr-3">
                                          {field.status === 'ambiguous'
                                            ? <ConfidenceBadge band="low" reason="İki aday birbirine çok yakın; doğrulama gerekiyor." />
                                            : <ConfidenceBadge band={field.confidenceBand} reason={`%${Math.round(field.score * 100)} eşleşme skoru`} />}
                                        </td>
                                        {canWrite && (
                                          <td className="py-1.5">
                                            <button
                                              type="button"
                                              onClick={() => setEditingField(isEditing ? null : field.field)}
                                              className="rounded border border-slate-200 px-2 py-1 text-[10px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                                            >
                                              {isEditing ? 'Kapat' : 'Değiştir'}
                                            </button>
                                          </td>
                                        )}
                                      </tr>
                                      {isEditing && (
                                        <tr>
                                          <td colSpan={canWrite ? 5 : 4} className="pb-2.5 pt-1">
                                            <div className="rounded-md bg-slate-50 p-2 dark:bg-slate-900/50">
                                              <div className="flex flex-wrap gap-1">
                                                {field.candidates.slice(0, 4).map((candidate) => (
                                                  <button
                                                    type="button"
                                                    key={`${field.field}-${candidate.column}`}
                                                    onClick={() => { void handleConfirmMapping(candidate.column, field.semanticType || field.field.toUpperCase()); setEditingField(null); }}
                                                    disabled={Boolean(confirmingMapping)}
                                                    className={cn(
                                                      'rounded border px-2 py-1 text-[10px] font-medium disabled:opacity-50',
                                                      candidate.column === field.column
                                                        ? 'border-blue-300 bg-blue-50 text-blue-800 dark:border-blue-700 dark:bg-blue-950/30 dark:text-blue-200'
                                                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-200'
                                                    )}
                                                  >
                                                    {candidate.column} · %{Math.round(candidate.score * 100)}
                                                  </button>
                                                ))}
                                                <button
                                                  type="button"
                                                  onClick={() => { void handleConfirmMapping(field.column || field.candidates[0]?.column, null); setEditingField(null); }}
                                                  disabled={Boolean(confirmingMapping) || (!field.column && !field.candidates[0])}
                                                  className="rounded border border-slate-300 px-2 py-1 text-[10px] text-slate-600 disabled:opacity-50 dark:border-slate-600 dark:text-slate-300"
                                                >
                                                  Hiçbiri / bilinmiyor
                                                </button>
                                              </div>
                                            </div>
                                          </td>
                                        </tr>
                                      )}
                                    </React.Fragment>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        );
                      })()}
                      {activeIntelligence.capabilities && (
                        <div className="mt-3 space-y-3 border-t border-slate-200 pt-3 dark:border-slate-700">
                          {activeIntelligence.capabilities.some((c) => c.status === 'AVAILABLE') && (
                            <div>
                              <p className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">Bu veriyle yapabileceklerin</p>
                              <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                                {activeIntelligence.capabilities.filter((c) => c.status === 'AVAILABLE').slice(0, 9).map((capability) => (
                                  <div key={capability.id} className="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1.5 text-[10px] text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/20 dark:text-emerald-200">
                                    <span>✓ {capability.label}</span>
                                    {typeof capability.confidence === 'number' && (
                                      <span> · %{Math.round(capability.confidence * 100)} güven</span>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {activeIntelligence.capabilities.some((c) => c.status !== 'AVAILABLE') && (
                            <div>
                              <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">Daha fazla veri gerekiyor</p>
                              <div className="mt-1.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                                {activeIntelligence.capabilities.filter((c) => c.status !== 'AVAILABLE').slice(0, 9).map((capability) => (
                                  <div key={capability.id} className={cn(
                                    'rounded-md border px-2 py-1.5 text-[10px]',
                                    capability.status === 'PARTIAL'
                                      ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/20 dark:text-amber-200'
                                      : 'border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400'
                                  )}>
                                    <strong>{capability.label}</strong>
                                    <p className="mt-0.5">Eksik: {capability.reason}</p>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div>
                    {(() => {
                      const verdict = resolveStatusVerdict(
                        activeIntelligence.quality.score,
                        activeIntelligence.quality.issues.some((issue) => issue.severity === 'high')
                      );
                      return (
                        <div className="flex items-center gap-2">
                          <span className={cn('font-semibold', verdict.textClass)}>{verdict.title}</span>
                          <span className="text-[10px] text-slate-400 dark:text-slate-500">({activeIntelligence.quality.score}/100)</span>
                        </div>
                      );
                    })()}
                    {activeIntelligence.quality.dimensions && (
                      <div className="mt-2 grid grid-cols-2 gap-1 sm:grid-cols-3">
                        {[
                          ['Tamlık', activeIntelligence.quality.dimensions.completeness],
                          ['Geçerlilik', activeIntelligence.quality.dimensions.validity],
                          ['Tutarlılık', activeIntelligence.quality.dimensions.consistency],
                          ['Benzersizlik', activeIntelligence.quality.dimensions.uniqueness],
                          ['Güncellik', activeIntelligence.quality.dimensions.timeliness],
                          ['İstatistiksel güven', activeIntelligence.quality.dimensions.statisticalReliability]
                        ].map(([label, value]) => (
                          <div key={String(label)} className="rounded border border-slate-200 bg-white/70 px-2 py-1 text-[10px] dark:border-slate-700 dark:bg-slate-900/60">
                            <span className="text-slate-500 dark:text-slate-400">{label}</span>{' '}
                            <strong className="text-slate-800 dark:text-slate-100">{Number(value)}/100</strong>
                          </div>
                        ))}
                      </div>
                    )}
                    {activeIntelligence.quality.issues.length > 0 ? (
                      <ul className="mt-1 space-y-1 text-slate-600 dark:text-slate-300">
                        {activeIntelligence.quality.issues.slice(0, 2).map((iss, idx) => (
                          <li key={idx} className="flex items-start gap-1.5 text-[11px]">
                            <AlertCircle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
                            <span>{iss.message}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-1 text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                        <CheckCircle2 className="h-3 w-3" /> Veri temiz ve eksiksiz.
                      </p>
                    )}
                  </div>

                  <div className="sm:col-span-2 lg:col-span-1">
                    <span className="font-semibold text-slate-500 dark:text-slate-400">Önerilen Analizler:</span>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {(activeIntelligence.recommendedAnalyses || []).map((analysisName, idx) => (
                        <span
                          key={idx}
                          className="rounded-md bg-white/80 px-2 py-0.5 text-[10px] font-medium text-slate-700 border border-slate-200 shadow-2xs dark:bg-slate-800/80 dark:border-slate-700 dark:text-slate-200"
                        >
                          {analysisName}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )}

            <div className="overflow-hidden border border-slate-200 bg-white dark:border-white/10 dark:bg-white/[0.035]">
              {isLoading ? (
                <div className="p-10 text-center text-xs font-bold uppercase tracking-widest text-slate-400">Kaynaklar yükleniyor</div>
              ) : datasets.length === 0 ? (
                <div className="p-10 text-center">
                  <FileSpreadsheet className="mx-auto h-8 w-8 text-slate-300 dark:text-white/25" />
                  <p className="mt-3 text-sm font-bold text-slate-700 dark:text-white">Analiz havuzu boş</p>
                  <p className="mt-1 text-xs text-slate-400 dark:text-white/40">CSV, Excel, UBL XML veya JSON yükleyin ya da REST kaynağından veri eşitleyin.</p>
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-white/10">
                  {datasets.map((dataset) => {
                    const fromApi = dataset.source_type === 'rest' || dataset.filename.endsWith('_ingest.csv');
                    const lowerName = dataset.filename.toLowerCase();
                    const isExcel = lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls');
                    const sourceLabel = dataset.source_type === 'sql'
                      ? 'SQL'
                      : fromApi
                        ? 'REST'
                        : isExcel
                          ? lowerName.endsWith('.xls') ? 'XLS' : 'XLSX'
                          : lowerName.endsWith('.xml')
                            ? 'UBL XML'
                            : lowerName.endsWith('.tsv')
                              ? 'TSV'
                              : lowerName.endsWith('.txt')
                                ? 'TXT'
                                : dataset.source_type === 'json'
                                  ? 'JSON'
                                  : dataset.source_type === 'etl' ? 'ETL' : 'CSV';
                    const included = Number(dataset.include_in_analysis) === 1;
                    const inCurrentGroup = analysisDatasetIds.has(dataset.id);
                    // Analiz grubu yüklendiyse tek doğru kaynak çapa kimliğidir.
                    // Hiçbir dosya kapsamda değilken çapa da yoktur; o durumda
                    // hiçbir dosyaya "Ana Dosya" demek doğru olmaz.
                    const isFocus = analysisGroup
                      ? analysisGroup.anchorDatasetId === dataset.id
                      : Number(dataset.is_active) === 1;
                    return (
                      <div key={dataset.id} className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex min-w-0 items-center gap-3">
                          <div className={cn(
                            'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border',
                            fromApi
                              ? 'border-sky-200 bg-sky-50 text-sky-600 dark:border-sky-500/20 dark:bg-sky-500/10 dark:text-sky-400'
                              : isExcel
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-600 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-400'
                                : 'border-indigo-200 bg-indigo-50 text-indigo-600 dark:border-indigo-400/20 dark:bg-indigo-400/10 dark:text-indigo-400',
                          )}>
                            {fromApi ? <Network className="h-4 w-4" /> : <FileSpreadsheet className="h-4 w-4" />}
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="truncate text-sm font-bold text-slate-800 dark:text-white">{dataset.filename}</p>
                              <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[9px] font-bold uppercase text-slate-500 dark:bg-white/10 dark:text-white/45">
                                {sourceLabel}
                              </span>
                              <span className={cn(
                                'shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase',
                                inCurrentGroup
                                  ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400'
                                  : included
                                    ? 'bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400'
                                  : 'bg-slate-100 text-slate-500 dark:bg-white/10 dark:text-white/40',
                              )}>
                                {inCurrentGroup ? 'Birlikte İnceleniyor' : included ? 'Ayrı İncelenecek' : 'İnceleme Dışı'}
                              </span>
                              {isFocus && (
                                <span className="shrink-0 rounded bg-indigo-50 px-1.5 py-0.5 text-[9px] font-bold uppercase text-indigo-600 dark:bg-indigo-400/10 dark:text-indigo-400">
                                  Ana Dosya
                                </span>
                              )}
                            </div>
                            <p className="mt-1 text-[11px] text-slate-400 dark:text-white/35">
                              {Number(dataset.row_count).toLocaleString('tr-TR')} satır · {dataset.column_count} kolon · {formatDate(dataset.created_at)}
                            </p>
                            {dataset.warning && <p className="mt-1 text-[11px] text-amber-500">{dataset.warning}</p>}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                          {included && !isFocus && (
                            <button
                              type="button"
                              onClick={() => void handleAnalysisFocus(dataset)}
                              disabled={!canWrite || focusingId === dataset.id}
                              className="inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg border border-indigo-200 px-3 text-[10px] font-bold uppercase tracking-wide text-indigo-600 transition-colors hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-30 dark:border-indigo-400/20 dark:text-indigo-400 dark:hover:bg-indigo-400/10 sm:min-h-9 sm:flex-none"
                            >
                              {focusingId === dataset.id ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Database className="h-3.5 w-3.5" />}
                              Ana Dosya Yap
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleAnalysisScope(dataset)}
                            disabled={!canWrite || scopingId === dataset.id}
                            className={cn(
                              'inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg border px-3 text-[10px] font-bold uppercase tracking-wide transition-colors disabled:cursor-not-allowed disabled:opacity-30 sm:min-h-9 sm:flex-none',
                              included
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-300'
                                : 'border-slate-300 text-slate-600 hover:bg-slate-50 dark:border-white/15 dark:text-white/60 dark:hover:bg-white/5',
                            )}
                          >
                            {scopingId === dataset.id ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                            {included ? 'İnceleme Dışı Bırak' : 'İncelemeye Ekle'}
                          </button>
                          <button
                            type="button"
                            title="Veri setini sil"
                            aria-label={`${dataset.filename} veri setini sil`}
                            onClick={() => void handleDelete(dataset)}
                            disabled={!canWrite || deletingId === dataset.id}
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-red-200 text-red-500 transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-30 dark:border-red-500/20 dark:hover:bg-red-500/10 sm:h-9 sm:w-9"
                          >
                            {deletingId === dataset.id ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <aside className="min-w-0">
            <div className="mb-4">
              <h2 className="text-lg font-bold text-slate-900 dark:text-white">Dosya yükle</h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-white/45">CSV, TSV, TXT, Excel (XLS/XLSX), UBL e-Fatura XML veya JSON · en fazla 25 MiB / 250.000 satır</p>
            </div>
            <div
              {...getRootProps()}
              className={cn(
                'flex min-h-64 flex-col items-center justify-center border-2 border-dashed p-7 text-center transition-colors',
                isDragActive
                  ? 'border-indigo-500 bg-indigo-50 dark:border-indigo-400 dark:bg-indigo-400/10'
                  : 'border-slate-300 bg-white hover:border-indigo-400 dark:border-white/15 dark:bg-white/[0.035] dark:hover:border-indigo-400/60',
                (!canWrite || isUploading) && 'cursor-not-allowed opacity-55',
                canWrite && !isUploading && 'cursor-pointer',
              )}
            >
              <input {...getInputProps()} />
              <div className="flex h-12 w-12 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600 dark:bg-indigo-400/10 dark:text-indigo-400">
                {isUploading ? <RefreshCw className="h-5 w-5 animate-spin" /> : <UploadCloud className="h-5 w-5" />}
              </div>
              <p className="mt-4 text-sm font-bold text-slate-800 dark:text-white">
                {isUploading ? 'Dosya işleniyor' : isDragActive ? 'Dosyayı bırakın' : 'CSV, TSV, TXT, Excel, UBL XML veya JSON dosyasını sürükleyin'}
              </p>
              <p className="mt-2 text-xs leading-5 text-slate-400 dark:text-white/35">veya cihazınızdan güvenli bir veri dosyası seçin</p>
              <span className="mt-5 inline-flex items-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold text-slate-600 dark:border-white/15 dark:text-white/70">
                <Plus className="h-4 w-4" />
                Dosya Seç
              </span>
            </div>
          </aside>
        </div>
      ) : (
        <section>
          <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h2 className="text-lg font-bold text-slate-900 dark:text-white">Bağlı sistemler</h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-white/45">Satış veya iş sistemlerinizden gelen güncel verileri buradan alabilirsiniz.</p>
            </div>
            {onOpenEnterprise && (
              <button
                type="button"
                onClick={onOpenEnterprise}
                disabled={!canManageConnections}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15 dark:bg-white/5 dark:text-white dark:hover:bg-white/10"
              >
                <Plus className="h-4 w-4" />
                Yeni Sistem Bağla
              </button>
            )}
          </div>

          <div className="overflow-hidden border border-slate-200 bg-white dark:border-white/10 dark:bg-white/[0.035]">
            {isLoading ? (
              <div className="p-10 text-center text-xs font-bold uppercase tracking-widest text-slate-400">Bağlantılar yükleniyor</div>
            ) : connections.length === 0 ? (
              <div className="p-10 text-center">
                <Network className="mx-auto h-8 w-8 text-slate-300 dark:text-white/25" />
                <p className="mt-3 text-sm font-bold text-slate-700 dark:text-white">Tanımlı REST kaynağı yok</p>
                <p className="mt-1 text-xs text-slate-400 dark:text-white/40">Yönetici rolüyle güvenli bir REST bağlantısı tanımlayabilirsiniz.</p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-white/10">
                {connections.map((connection) => {
                  const canSync = canWrite && connection.encryptionStatus === 'encrypted';
                  return (
                    <div key={connection.id} className="flex flex-col gap-4 p-5 md:flex-row md:items-center md:justify-between">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-sky-200 bg-sky-50 text-sky-600 dark:border-sky-500/20 dark:bg-sky-500/10 dark:text-sky-400">
                          <Network className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-bold text-slate-800 dark:text-white">{connection.name}</p>
                            <span className={cn(
                              'rounded px-1.5 py-0.5 text-[9px] font-bold uppercase',
                              connection.encryptionStatus === 'encrypted'
                                ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400'
                                : 'bg-amber-50 text-amber-600 dark:bg-amber-500/10 dark:text-amber-400',
                            )}>
                              {connection.encryptionStatus === 'encrypted' ? 'Güvenli' : 'Yapılandırma gerekli'}
                            </span>
                          </div>
                          <p className="mt-1 max-w-2xl truncate text-[11px] text-slate-400 dark:text-white/35">{parseConnectionUrl(connection.config)}</p>
                          <p className="mt-1 text-[10px] text-slate-400 dark:text-white/30">Oluşturulma: {formatDate(connection.created_at)}</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleSync(connection)}
                        disabled={!canSync || syncingId === connection.id}
                        className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-xs font-bold text-white transition-colors hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-35 dark:bg-indigo-600 dark:text-white dark:hover:bg-indigo-500"
                      >
                        <RefreshCw className={cn('h-4 w-4', syncingId === connection.id && 'animate-spin')} />
                        {syncingId === connection.id ? 'Eşitleniyor' : 'Şimdi Eşitle'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="mt-6 grid grid-cols-1 border border-slate-200 bg-white dark:border-white/10 dark:bg-white/[0.035] md:grid-cols-2">
            <div className="flex items-start gap-3 p-5 md:border-r md:border-slate-200 md:dark:border-white/10">
              <FileText className="mt-0.5 h-5 w-5 text-fuchsia-500" />
              <div>
                <p className="text-sm font-bold text-slate-800 dark:text-white">AI bilgi havuzu</p>
                <p className="mt-1 text-xs leading-5 text-slate-500 dark:text-white/45">{documents.length} PDF/TXT dokümanı, yapay zekâ yanıtlarında kurumsal bağlam olarak kullanılmaya hazır.</p>
              </div>
            </div>
            <div className="flex items-start gap-3 border-t border-slate-200 p-5 dark:border-white/10 md:border-t-0">
              <ShieldCheck className="mt-0.5 h-5 w-5 text-emerald-500" />
              <div>
                <p className="text-sm font-bold text-slate-800 dark:text-white">Kaynak güvenliği</p>
                <p className="mt-1 text-xs leading-5 text-slate-500 dark:text-white/45">Bağlantı sırları şifrelenir; dış REST erişimi yalnızca izinli HTTPS adresleriyle sınırlandırılır.</p>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
