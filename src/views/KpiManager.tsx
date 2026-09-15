import React, { useEffect, useState, useCallback } from 'react';
import {
  Target,
  Plus,
  Trash2,
  Play,
  CheckCircle2,
  AlertTriangle,
  MinusCircle,
  History,
  Loader2,
} from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';

interface KpiItem {
  id: string;
  name: string;
  description: string;
  columnName: string;
  aggregation: 'sum' | 'average' | 'min' | 'max' | 'count';
  displayFormat: string;
  thresholdType: 'none' | 'minimum' | 'maximum';
  thresholdValue: number | null;
  enabled: boolean;
  latest?: {
    id: string;
    value: number | null;
    status: 'healthy' | 'breach' | 'unavailable';
    rowCount: number;
    message: string;
    evaluatedAt: string;
  } | null;
}

interface KpiEvaluation {
  id: string;
  kpiId: string;
  value: number | null;
  status: 'healthy' | 'breach' | 'unavailable';
  rowCount: number;
  message: string;
  evaluatedAt: string;
}

interface KpiColumns {
  allColumns: string[];
  numericColumns: Array<{ name: string; nonEmptyCount: number }>;
}

const AGGREGATION_LABELS: Record<KpiItem['aggregation'], string> = {
  sum: 'Toplam',
  average: 'Ortalama',
  min: 'Minimum',
  max: 'Maksimum',
  count: 'Kayıt Sayısı'
};

export const KpiManager: React.FC = () => {
  const [kpis, setKpis] = useState<KpiItem[]>([]);
  const [evaluations, setEvaluations] = useState<Record<string, KpiEvaluation>>({});
  const [columns, setColumns] = useState<KpiColumns>({ allColumns: [], numericColumns: [] });
  const [hasDataset, setHasDataset] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);

  const [name, setName] = useState('');
  const [columnName, setColumnName] = useState('');
  const [aggregation, setAggregation] = useState<KpiItem['aggregation']>('average');
  const [thresholdType, setThresholdType] = useState<'none' | 'minimum' | 'maximum'>('minimum');
  const [thresholdValue, setThresholdValue] = useState('');

  const loadData = useCallback(async () => {
    setIsBusy(true);
    try {
      const columnsResponse = await fetch(getApiUrl('/api/kpis/columns'), { headers: authHeaders() });
      if (columnsResponse.status === 404) {
        setHasDataset(false);
      } else if (columnsResponse.ok) {
        setHasDataset(true);
        setColumns(await columnsResponse.json());
      }

      const listResponse = await apiFetch(getApiUrl('/api/kpis'), { headers: authHeaders() });
      if (listResponse.ok) {
        const data = await listResponse.json();
        const items: KpiItem[] = data.items ?? [];
        setKpis(items);
        const map: Record<string, KpiEvaluation> = {};
        for (const item of items) {
          if (item.latest) {
            map[item.id] = {
              id: item.latest.id,
              kpiId: item.id,
              value: item.latest.value,
              status: item.latest.status,
              rowCount: item.latest.rowCount,
              message: item.latest.message,
              evaluatedAt: item.latest.evaluatedAt
            };
          }
        }
        setEvaluations(map);
      }
    } catch (error) {
      console.error('KPI verileri yüklenemedi:', error);
    } finally {
      setIsBusy(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreate = async () => {
    if (!name.trim() || !columnName) return;
    setIsBusy(true);
    try {
      const response = await apiFetch(getApiUrl('/api/kpis'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          name: name.trim(),
          columnName,
          aggregation,
          displayFormat: 'number',
          thresholdType,
          thresholdValue: thresholdType === 'none' ? null : Number(thresholdValue),
          enabled: true
        })
      });
      if (response.ok) {
        setShowForm(false);
        setName('');
        setThresholdValue('');
        await loadData();
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setIsBusy(true);
    try {
      await apiFetch(getApiUrl(`/api/kpis/${encodeURIComponent(id)}`), {
        method: 'DELETE',
        headers: authHeaders()
      });
      await loadData();
    } finally {
      setIsBusy(false);
    }
  };

  const handleEvaluateAll = async () => {
    setIsBusy(true);
    try {
      const response = await apiFetch(getApiUrl('/api/kpis/evaluate'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({})
      });
      if (response.ok) {
        const data = await response.json();
        const map: Record<string, KpiEvaluation> = {};
        for (const entry of (data.items ?? []) as Array<{ kpi: { id: string }; evaluation: KpiEvaluation }>) {
          map[entry.kpi.id] = entry.evaluation;
        }
        setEvaluations(map);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const statusBadge = (status?: KpiEvaluation['status']) => {
    if (status === 'healthy') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-950/70 text-emerald-400 border border-emerald-800/60">
          <CheckCircle2 className="w-3.5 h-3.5" /> Hedefte
        </span>
      );
    }
    if (status === 'breach') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-red-950/70 text-red-400 border border-red-800/60">
          <AlertTriangle className="w-3.5 h-3.5" /> Eşik İhlali
        </span>
      );
    }
    if (status === 'unavailable') {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-slate-800 text-slate-400 border border-slate-700">
          <MinusCircle className="w-3.5 h-3.5" /> Hesaplanamadı
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-slate-900 text-slate-500 border border-slate-800">
        <History className="w-3.5 h-3.5" /> Henüz değerlendirilmedi
      </span>
    );
  };

  const numericColumnNames = columns.numericColumns.map((column) => column.name);

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <h3 className="text-lg font-bold text-white flex items-center gap-2">
          <Target className="w-5 h-5 text-indigo-400" /> Hedeflerim (KPI)
        </h3>
        <div className="flex items-center gap-2">
          <button
            onClick={handleEvaluateAll}
            disabled={isBusy || kpis.length === 0}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-sm font-semibold transition-colors"
          >
            {isBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            Tümünü Değerlendir
          </button>
          <button
            onClick={() => setShowForm((previous) => !previous)}
            disabled={!hasDataset}
            title={hasDataset ? 'Yeni hedef tanımla' : 'Hedef tanımlamak için önce veri yükleyin'}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-sm font-semibold border border-slate-700 transition-colors"
          >
            <Plus className="w-4 h-4" /> Yeni Hedef
          </button>
        </div>
      </div>

      {!hasDataset && (
        <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 text-sm text-slate-400">
          Hedef tanımlamak için önce <strong className="text-indigo-300">Verilerim</strong> sayfasından bir veri seti yükleyin.
        </div>
      )}

      {showForm && hasDataset && (
        <div className="p-5 rounded-2xl bg-slate-900/90 border border-indigo-800/40 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <label className="space-y-1.5 block">
              <span className="text-xs font-semibold text-slate-300">Hedef Adı</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Ör. Ortalama Günlük Satış"
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm focus:border-indigo-500 focus:outline-none"
              />
            </label>
            <label className="space-y-1.5 block">
              <span className="text-xs font-semibold text-slate-300">Ölçülecek Kolon</span>
              <select
                value={columnName}
                onChange={(event) => setColumnName(event.target.value)}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm focus:border-indigo-500 focus:outline-none"
              >
                <option value="">Seçin…</option>
                {numericColumnNames.map((option) => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            </label>
            <label className="space-y-1.5 block">
              <span className="text-xs font-semibold text-slate-300">Hesaplama</span>
              <select
                value={aggregation}
                onChange={(event) => setAggregation(event.target.value as KpiItem['aggregation'])}
                className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm focus:border-indigo-500 focus:outline-none"
              >
                {(Object.keys(AGGREGATION_LABELS) as Array<KpiItem['aggregation']>).map((key) => (
                  <option key={key} value={key}>{AGGREGATION_LABELS[key]}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1.5 block">
                <span className="text-xs font-semibold text-slate-300">Eşik Türü</span>
                <select
                  value={thresholdType}
                  onChange={(event) => setThresholdType(event.target.value as 'none' | 'minimum' | 'maximum')}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm focus:border-indigo-500 focus:outline-none"
                >
                  <option value="none">Eşik yok</option>
                  <option value="minimum">Asgari (altına düşerse uyar)</option>
                  <option value="maximum">Azami (üstüne çıkarsa uyar)</option>
                </select>
              </label>
              <label className="space-y-1.5 block">
                <span className="text-xs font-semibold text-slate-300">Eşik Değeri</span>
                <input
                  type="number"
                  value={thresholdValue}
                  onChange={(event) => setThresholdValue(event.target.value)}
                  disabled={thresholdType === 'none'}
                  placeholder="250"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white text-sm focus:border-indigo-500 focus:outline-none disabled:opacity-40"
                />
              </label>
            </div>
          </div>
          <button
            onClick={handleCreate}
            disabled={isBusy || !name.trim() || !columnName || (thresholdType !== 'none' && !thresholdValue)}
            className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-sm font-bold transition-colors"
          >
            Hedefi Kaydet
          </button>
        </div>
      )}

      {kpis.length === 0 && hasDataset ? (
        <div className="p-6 rounded-xl bg-slate-950/80 border border-slate-800 text-sm text-slate-400 text-center">
          Henüz hedef tanımlanmadı. "Yeni Hedef" ile ilk KPI'nızı oluşturun.
        </div>
      ) : (
        <div className="space-y-3">
          {kpis.map((kpi) => {
            const evaluation = evaluations[kpi.id];
            return (
              <div key={kpi.id} className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-white">{kpi.name}</span>
                    {statusBadge(evaluation?.status)}
                  </div>
                  <p className="text-xs text-slate-400 mt-1">
                    {kpi.columnName} · {AGGREGATION_LABELS[kpi.aggregation]}
                    {kpi.thresholdType === 'minimum' && kpi.thresholdValue !== null && ` · asgari ${kpi.thresholdValue}`}
                    {kpi.thresholdType === 'maximum' && kpi.thresholdValue !== null && ` · azami ${kpi.thresholdValue}`}
                  </p>
                  {evaluation && (
                    <p className={`text-xs mt-1 ${evaluation.status === 'breach' ? 'text-red-300' : evaluation.status === 'healthy' ? 'text-emerald-300' : 'text-slate-500'}`}>
                      Ölçülen: {evaluation.value ?? '—'} · {evaluation.message}
                    </p>
                  )}
                </div>
                <button
                  onClick={() => handleDelete(kpi.id)}
                  disabled={isBusy}
                  className="self-start md:self-auto p-2 rounded-lg bg-red-950/50 hover:bg-red-900/60 text-red-400 border border-red-900/60 transition-colors"
                  title="Hedefi sil"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default KpiManager;
