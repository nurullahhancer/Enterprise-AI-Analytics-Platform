import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, CheckCircle2, FileSpreadsheet, Info, Loader2, Table2, Upload
} from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';
import { cn } from '../lib/utils';
import {
  buildImportRequest,
  CANONICAL_FIELD_LABELS,
  describeIssueCode,
  DOCUMENT_TYPE_LABELS,
  DocumentType,
  evaluateReadiness,
  formatCurrency,
  formatDateRange,
  isTextImportable,
  PreviewResponse,
  summarizeIssues,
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

export default function AccountingImport({ onImported }: { onImported?: () => void }) {
  const [profiles, setProfiles] = useState<ProfileOption[]>([]);
  const [datasets, setDatasets] = useState<DatasetOption[]>([]);
  const [fileContent, setFileContent] = useState<string>('');
  const [filename, setFilename] = useState<string>('');
  const [datasetId, setDatasetId] = useState<number | null>(null);
  const [profileKey, setProfileKey] = useState<string>('');
  const [defaultDocumentType, setDefaultDocumentType] = useState<DocumentType | ''>('');
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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

  const hasSource = Boolean(fileContent.trim() || datasetId);
  const readiness = evaluateReadiness(preview);
  const issueSummary = useMemo(() => summarizeIssues(preview?.issues || []), [preview]);

  const resetResult = () => {
    setPreview(null);
    setSuccess(null);
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    resetResult();
    setError(null);
    if (!isTextImportable(file.name)) {
      setError('Excel dosyalarını önce "Verilerim" ekranından yükleyin, sonra buradan veri seti olarak seçin.');
      return;
    }
    const text = await file.text();
    setFileContent(text);
    setFilename(file.name);
    setDatasetId(null);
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
      const body = buildImportRequest({
        content: fileContent,
        filename,
        datasetId,
        profileKey: overrides.profileKey ?? profileKey ?? null,
        defaultDocumentType: defaultDocumentType || null,
        mapping: overrides.selections ?? selections
      });
      const response = await apiFetch(getApiUrl('/api/accounting/preview'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify(body)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setPreview(null);
        setError(data?.error?.message || 'Önizleme yapılamadı.');
        return;
      }
      const result = data as PreviewResponse;
      setPreview(result);
      // Şablon varsayılanı kullanıldıysa seçimi ekranda görünür kıl: kullanıcı
      // aktarmadan önce "bu dosya satış mı alış mı" sorusunu görmüş olur.
      if (result.documentTypeSource === 'profile_default' && result.mapping?.defaultDocumentType) {
        setDefaultDocumentType(result.mapping.defaultDocumentType);
      }
      // Sunucunun çözdüğü eşlemeyi ekrana taşı ki kullanıcı üzerinde
      // oynayabilsin; boş bırakırsak her düzeltmede sıfırdan başlaması gerekir.
      setSelections(toSelections(result.mapping?.fields));
      if (result.mapping?.profileKey) setProfileKey(result.mapping.profileKey);
      if (result.mapping?.defaultDocumentType) setDefaultDocumentType(result.mapping.defaultDocumentType);
    } catch {
      setPreview(null);
      setError('Sunucuya bağlanılamadı.');
    } finally {
      setIsPreviewing(false);
    }
  };

  const runImport = async () => {
    if (!readiness.canImport) return;
    setIsImporting(true);
    setError(null);
    try {
      const body = buildImportRequest({
        content: fileContent,
        filename,
        datasetId,
        profileKey: profileKey || null,
        defaultDocumentType: defaultDocumentType || null,
        mapping: selections
      });
      const response = await apiFetch(getApiUrl('/api/accounting/import'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify(body)
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data?.error?.message || 'İçe aktarma başarısız oldu.');
        return;
      }
      setSuccess(`${data.counts?.imported ?? 0} belge "${data.dataset?.filename}" veri setine aktarıldı.`);
      onImported?.();
    } catch {
      setError('Sunucuya bağlanılamadı.');
    } finally {
      setIsImporting(false);
    }
  };

  const headers = preview?.source.headers || [];

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-8">
      <header className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E] md:p-5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-blue-600 text-white">
            <FileSpreadsheet className="h-4.5 w-4.5" />
          </div>
          <div>
            <h1 className="text-base font-bold text-slate-900 dark:text-slate-100">Muhasebe Verisi Aktar</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Paraşüt, Logo, Mikro, Netsis, Luca veya e-Fatura dosyanızı aktarın — aktarmadan önce eşlemeyi kontrol edin.
            </p>
          </div>
        </div>
      </header>

      {/* 1. Kaynak */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
        <h2 className="mb-3 text-sm font-bold text-slate-900 dark:text-slate-100">1. Dosya</h2>
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.txt,.tsv"
            className="hidden"
            onChange={(event) => handleFile(event.target.files?.[0])}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 transition hover:border-blue-400 hover:text-blue-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
          >
            <Upload className="h-4 w-4" /> CSV dosyası seç
          </button>
          <span className="text-xs text-slate-500 dark:text-slate-400">{filename || 'Dosya seçilmedi'}</span>

          <div className="md:ml-auto">
            <label className="mr-2 text-xs text-slate-500 dark:text-slate-400">veya yüklenmiş veri seti:</label>
            <select
              value={datasetId ?? ''}
              onChange={(event) => {
                const value = event.target.value ? Number(event.target.value) : null;
                setDatasetId(value);
                if (value) { setFileContent(''); setFilename(''); }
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
      <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
        <h2 className="mb-3 text-sm font-bold text-slate-900 dark:text-slate-100">2. Muhasebe programı</h2>
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <select
            value={profileKey}
            onChange={(event) => { setProfileKey(event.target.value); resetResult(); }}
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
        <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-700 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-300">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <p className="font-medium">{success}</p>
        </div>
      )}

      {preview && (
        <>
          {/* 3. Eşleme */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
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

            <div className="grid gap-2 md:grid-cols-2">
              {CANONICAL_FIELD_LABELS.map(({ field, label, required, hint }) => (
                <div key={field} className="flex items-center gap-2">
                  <label className="w-40 shrink-0 text-[11px] text-slate-600 dark:text-slate-300" title={hint}>
                    {label}
                    {required && <span className="ml-0.5 text-red-500">*</span>}
                  </label>
                  <select
                    value={selections[field] || ''}
                    onChange={(event) => setSelections((previous) => ({ ...previous, [field]: event.target.value }))}
                    className={cn(
                      'min-w-0 flex-1 rounded-md border px-2 py-1 text-[11px]',
                      selections[field]
                        ? 'border-slate-300 bg-white text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200'
                        : 'border-dashed border-slate-300 bg-slate-50 text-slate-400 dark:border-slate-700 dark:bg-slate-900/60'
                    )}
                  >
                    <option value="">— eşlenmedi —</option>
                    {headers.map((header) => (
                      <option key={header} value={header}>{header}</option>
                    ))}
                  </select>
                </div>
              ))}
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
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
            <h2 className="mb-3 text-sm font-bold text-slate-900 dark:text-slate-100">4. Kontrol</h2>

            <div className="grid grid-cols-2 gap-3 text-xs md:grid-cols-4">
              <Metric label="Okunan satır" value={String(preview.counts.read)} />
              <Metric label="Aktarılacak belge" value={String(preview.counts.imported)} tone={preview.counts.imported > 0 ? 'good' : 'bad'} />
              <Metric label="Reddedilen satır" value={String(preview.counts.rejected)} tone={preview.counts.rejected > 0 ? 'warn' : 'neutral'} />
              <Metric label="Tarih aralığı" value={formatDateRange(preview.summary.dateRange)} />
              <Metric label="Toplam matrah" value={formatCurrency(preview.summary.totalNet)} />
              <Metric label="Toplam KDV" value={formatCurrency(preview.summary.totalTax)} />
              <Metric label="Genel toplam" value={formatCurrency(preview.summary.totalGross)} />
              <Metric label="Cari sayısı" value={String(preview.summary.counterpartyCount)} />
            </div>

            {issueSummary.byCode.length > 0 && (
              <div className="mt-3 space-y-1.5">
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
                      {['Tür', 'Belge no', 'Tarih', 'Cari', 'Matrah', 'KDV', 'Toplam'].map((header) => (
                        <th key={header} className="px-2 py-1.5 font-bold text-slate-700 dark:text-slate-200">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.preview.slice(0, 10).map((document, index) => (
                      <tr key={index} className="border-t border-slate-200 dark:border-slate-800">
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">
                          {DOCUMENT_TYPE_LABELS[document.documentType as DocumentType] || String(document.documentType ?? '')}
                        </td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{String(document.documentNo ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{String(document.documentDate ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{String(document.counterparty ?? '—')}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{formatCurrency(document.netAmount as number | null)}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{formatCurrency(document.taxAmount as number | null)}</td>
                        <td className="px-2 py-1 text-slate-600 dark:text-slate-300">{formatCurrency(document.grossAmount as number | null)}</td>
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
