import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Database, Download, Loader2, Search, Table2 } from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl, jsonHeaders } from '../lib/api';
import { cn } from '../lib/utils';

/**
 * "Veriye Sor" paneli: doğal dil sorusunu sunucudaki NLQ zincirine gönderir
 * ve dönen tabloyu, planın Türkçe açıklamasıyla birlikte gösterir.
 *
 * Açıklama metni bilinçli olarak sonucun üstünde durur: kullanıcı sayıyı
 * okumadan önce sorusunun nasıl yorumlandığını görsün ki yanlış anlaşılmış
 * bir soruyu doğru sanmasın.
 */

interface CatalogColumn { name: string; type: string }

interface QueryResult {
  question: string;
  explanation: string;
  notes?: string;
  repaired: boolean;
  columns: string[];
  rows: Array<Record<string, string | number | null>>;
  rowCount: number;
  scannedRows: number;
  truncated: boolean;
  executionMs: number;
  plan: unknown;
}

const TYPE_BADGE: Record<string, string> = {
  numeric: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
  currency: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
  datetime: 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
  categorical: 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300',
  text: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
  id: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
};

const EXAMPLE_QUESTIONS = [
  'Bölgeye göre toplam ciroyu en yüksekten sırala',
  'Aylık toplam satış nedir?',
  'En çok satan ilk 10 ürünü göster'
];

function csvCell(value: string | number | null): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",;\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function downloadCsv(result: QueryResult): void {
  const header = result.columns.map(csvCell).join(',');
  const body = result.rows.map((row) => result.columns.map((column) => csvCell(row[column])).join(',')).join('\n');
  // BOM, Excel'in Türkçe karakterleri doğru okuması için gereklidir.
  const blob = new Blob([`﻿${header}\n${body}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `veriye-sor-${Date.now()}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

export default function DataQuery() {
  const [question, setQuestion] = useState('');
  const [columns, setColumns] = useState<CatalogColumn[]>([]);
  const [datasetName, setDatasetName] = useState('');
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(true);
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showPlan, setShowPlan] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await apiFetch(getApiUrl('/api/nlq/columns'), { headers: authHeaders() });
        const data = await response.json().catch(() => ({}));
        if (cancelled) return;
        if (!response.ok) {
          setError(data?.error?.message || 'Kolon listesi alınamadı.');
          return;
        }
        setColumns(Array.isArray(data.columns) ? data.columns : []);
        setDatasetName(data?.dataset?.filename || '');
      } catch {
        if (!cancelled) setError('Sunucuya bağlanılamadı.');
      } finally {
        if (!cancelled) setIsLoadingCatalog(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const runQuery = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed || isRunning) return;
    setIsRunning(true);
    setError(null);
    setShowPlan(false);
    try {
      const response = await apiFetch(getApiUrl('/api/nlq/query'), {
        method: 'POST',
        headers: { ...jsonHeaders(), ...authHeaders() },
        body: JSON.stringify({ question: trimmed })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setResult(null);
        setError(data?.error?.message || 'Soru yanıtlanamadı.');
        return;
      }
      setResult(data as QueryResult);
    } catch {
      setResult(null);
      setError('Sunucuya bağlanılamadı.');
    } finally {
      setIsRunning(false);
    }
  };

  const planJson = useMemo(() => (result ? JSON.stringify(result.plan, null, 2) : ''), [result]);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b border-slate-200 bg-slate-50/80 px-3 py-3 dark:border-slate-800 dark:bg-slate-900 md:px-6">
        <form
          onSubmit={(event) => { event.preventDefault(); void runQuery(question); }}
          className="mx-auto flex max-w-3xl items-center gap-2"
        >
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              aria-label="Veri setine sorulacak soru"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              maxLength={500}
              placeholder="Örn: Bölgeye göre toplam ciro nedir?"
              disabled={isRunning}
              className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-9 pr-3 text-xs font-semibold text-slate-900 outline-none transition-colors placeholder:font-normal placeholder:text-slate-500 focus:border-blue-500 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-white dark:placeholder:text-slate-400 md:text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={!question.trim() || isRunning}
            className="flex h-10 shrink-0 items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 text-xs font-semibold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isRunning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Table2 className="h-4 w-4" />}
            <span className="hidden sm:inline">Sorgula</span>
          </button>
        </form>
        {datasetName && (
          <p className="mx-auto mt-2 flex max-w-3xl items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <Database className="h-3 w-3" /> {datasetName} üzerinde çalışıyorsunuz
          </p>
        )}
      </div>

      <div className="flex-1 space-y-4 overflow-y-auto px-3 py-4 md:px-6">
        {error && (
          <div className="mx-auto flex max-w-3xl items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p className="font-medium leading-relaxed">{error}</p>
          </div>
        )}

        {!result && !error && (
          <div className="mx-auto max-w-3xl space-y-4">
            <div>
              <p className="mb-2 text-xs font-semibold text-slate-500 dark:text-slate-400">Örnek Sorular</p>
              <div className="flex flex-col gap-2">
                {EXAMPLE_QUESTIONS.map((example) => (
                  <button
                    key={example}
                    type="button"
                    onClick={() => { setQuestion(example); void runQuery(example); }}
                    disabled={isRunning}
                    className="rounded-lg border border-slate-200 bg-slate-50/60 px-3.5 py-2.5 text-left text-xs font-medium text-slate-700 transition-colors hover:border-blue-300 hover:bg-white hover:text-blue-600 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-300 dark:hover:border-blue-500/40 dark:hover:bg-slate-900 dark:hover:text-blue-400"
                  >
                    {example}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <p className="mb-2 text-xs font-semibold text-slate-500 dark:text-slate-400">
                Sorgulanabilir Kolonlar {isLoadingCatalog && '(yükleniyor…)'}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {columns.map((column) => (
                  <span
                    key={column.name}
                    className={cn('rounded-md px-2 py-1 text-[11px] font-semibold', TYPE_BADGE[column.type] || TYPE_BADGE.text)}
                  >
                    {column.name}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}

        {result && (
          <div className="mx-auto max-w-4xl space-y-3">
            <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-3 text-xs leading-relaxed text-blue-900 dark:border-blue-500/30 dark:bg-blue-950/30 dark:text-blue-100">
              <p className="mb-1 text-[11px] font-bold uppercase tracking-wide text-blue-700 dark:text-blue-300">
                Sorunuzu nasıl yorumladım
              </p>
              <p>{result.explanation}</p>
              {result.notes && <p className="mt-1.5 text-slate-500 dark:text-slate-400">{result.notes}</p>}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
              <span>
                {result.rowCount} satır bulundu{result.truncated && ' · sonuç kırpıldı'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowPlan((value) => !value)}
                  className="rounded-md border border-slate-200 px-2 py-1 font-semibold text-slate-600 transition hover:border-blue-400 hover:text-blue-600 dark:border-slate-700 dark:text-slate-300"
                >
                  {showPlan ? 'Teknik detayları gizle' : 'Teknik detayları göster'}
                </button>
                <button
                  type="button"
                  onClick={() => downloadCsv(result)}
                  disabled={result.rows.length === 0}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 font-semibold text-slate-600 transition hover:border-blue-400 hover:text-blue-600 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300"
                >
                  <Download className="h-3 w-3" /> CSV
                </button>
              </div>
            </div>

            {showPlan && (
              <div className="space-y-2">
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {result.scannedRows} kayıt tarandı · {result.executionMs} ms sürdü
                </p>
                <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-[11px] text-slate-700 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-300">
                  {planJson}
                </pre>
              </div>
            )}

            {result.rows.length === 0 ? (
              <p className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
                Bu koşullara uyan kayıt bulunamadı.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full min-w-max text-left text-xs">
                  <thead className="bg-slate-100 dark:bg-slate-900">
                    <tr>
                      {result.columns.map((column) => (
                        <th key={column} className="whitespace-nowrap px-3 py-2 font-bold text-slate-700 dark:text-slate-200">
                          {column}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((row, index) => (
                      <tr
                        key={index}
                        className={cn(
                          'border-t border-slate-200 dark:border-slate-800',
                          index % 2 === 1 && 'bg-slate-50/60 dark:bg-slate-900/40'
                        )}
                      >
                        {result.columns.map((column) => (
                          <td key={column} className="whitespace-nowrap px-3 py-1.5 text-slate-700 dark:text-slate-300">
                            {row[column] === null || row[column] === undefined
                              ? <span className="text-slate-400">—</span>
                              : typeof row[column] === 'number'
                                ? (row[column] as number).toLocaleString('tr-TR')
                                : String(row[column])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
