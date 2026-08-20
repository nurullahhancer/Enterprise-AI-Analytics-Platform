import React, { useEffect, useState, useCallback } from 'react';
import { 
  Area, AreaChart, Bar, BarChart, CartesianGrid, 
  ResponsiveContainer, Tooltip, XAxis, YAxis
} from 'recharts';
import { 
  Activity, AlertTriangle, BarChart3, Brain, CalendarDays,
  CheckCircle2, ChevronDown, ChevronUp, Database, Download,
  Hash, KeyRound, Lightbulb, LineChart as LineIcon, PieChart,
  Sparkles, Table2, Tags, TrendingUp, Type as TypeIcon, WalletCards,
  Layers, Users, ShieldAlert, Target, Boxes, Gauge, HeartHandshake,
  ArrowUpRight, ArrowDownRight, Compass
} from 'lucide-react';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';
import { downloadReport } from '../lib/reports';
import { cn } from '../lib/utils';
import type { ForecastTarget, SpecializedAnalysisResult } from '../types';
import ErrorBoundary from '../components/ErrorBoundary';
import AnalysisStudio from './AnalysisStudio';

// ─── Types ────────────────────────────────────────────────────────────────────

type WidgetType = 'kpi' | 'trend' | 'forecast' | 'anomaly' | 'segment' | 'topN' | 'profile';

interface DashboardWidget {
  id: string; 
  type: WidgetType; 
  title: string;
  score: number; 
  confidence?: number; 
  data: any;
}

interface ProfileColumn {
  name: string;
  type: string;
  nullRate: number;
  uniqueCount: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  topValues: Array<{ value: string; count: number }>;
}

interface DynamicDashboardResponse {
  datasetId?: number;
  datasetCount?: number;
  datasetFilename?: string;
  emptyState: string | null;
  profile: {
    rowCount: number; 
    columnCount: number; 
    datasetType: string;
    columns: ProfileColumn[];
  } | null;
  widgets: DashboardWidget[];
  nlp?: {
    hasComments: boolean;
    totalComments: number;
    topComplaint: { topic: string; count: number; percentage: number } | null;
  };
  template?: { key: string; label: string; reason: string };
  specializedAnalysis?: SpecializedAnalysisResult | null;
  /** Sunucunun belirlediği tahmin hedefleri; ilk eleman önerilendir. */
  forecastTargets?: ForecastTarget[];
  preference?: { order: string[]; hidden: string[]; updatedAt: string | null };
}

interface AutoInsightResponse {
  generatedAt: string; 
  datasetType: string | null; 
  rowCount: number;
  summary: string;
  items: Array<{ title: string; description: string; severity: 'info' | 'success' | 'warning'; score: number }>;
}

const emptyDashboard: DynamicDashboardResponse = {
  emptyState: 'Veri arttıkça burada içgörüler görünecek. Başlamak için veri setlerinizi yükleyin.',
  profile: null, 
  widgets: []
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const formatMoney = (v: number) =>
  new Intl.NumberFormat('tr-TR', { style: 'currency', currency: 'TRY', maximumFractionDigits: 0 }).format(v);

const formatValue = (v: number, fmt?: string) =>
  fmt === 'currency' ? formatMoney(v) : fmt === 'percent' ? `${v.toFixed(1)}%` : new Intl.NumberFormat('tr-TR').format(v);

/**
 * Bu sayı geçmiş veriye **uyum** ölçüsüdür; gelecekteki isabet oranı değildir.
 * "Heuristik uyum" bir bakkala hiçbir şey anlatmıyordu; üstelik yanındaki
 * yüzde işareti onu bir doğruluk oranı gibi gösteriyordu.
 */
const confidenceLabel = (v?: number) => `Geçmişe uyum %${Math.round((v ?? 0) * 100)}`;

// ─── Widget Components ────────────────────────────────────────────────────────

function WidgetShell({
  widget,
  children,
  isDark,
  description
}: {
  widget: DashboardWidget;
  children: React.ReactNode;
  isDark: boolean;
  description?: string;
}) {
  return (
    <section className="interactive-card animate-fade-in-up bg-white dark:bg-[#151E2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 shadow-sm min-w-0 transition-all">
      <div className="flex items-start justify-between gap-3 mb-4">
        <div className="min-w-0">
          <h3 className="text-sm md:text-base font-semibold text-slate-900 dark:text-slate-100 truncate">{widget.title}</h3>
          {description ? (
            <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{description}</p>
          ) : (
            <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">Öncelik seviyesi: %{Math.round(widget.score * 100)}</p>
          )}
        </div>
        {widget.confidence !== undefined && (
          <span className="shrink-0 px-2.5 py-0.5 rounded-md bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-100 dark:border-blue-800/40 text-xs font-medium">
            %{Math.round((widget.confidence ?? 0) * 100)} Uyum
          </span>
        )}
      </div>
      {children}
    </section>
  );
}

function KpiWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  return (
    <WidgetShell widget={widget} isDark={isDark}>
      <div className="flex items-center justify-between gap-4 py-1">
        <div>
          <p className="text-2xl md:text-3xl font-bold tracking-tight text-blue-600 dark:text-blue-400">
            {formatValue(Number(widget.data.value ?? 0), widget.data.format)}
          </p>
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400 mt-1">{widget.data.helper}</p>
        </div>
        <div className="w-10 h-10 rounded-lg bg-blue-50 dark:bg-slate-800 border border-blue-100 dark:border-slate-700 flex items-center justify-center">
          <Activity className="w-5 h-5 text-blue-600 dark:text-blue-400" />
        </div>
      </div>
    </WidgetShell>
  );
}

function TrendWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  const data = Array.isArray(widget.data) && widget.data.length > 0 ? widget.data : [{ name: 'Veri yok', ciro: 0 }];
  const accentColor = isDark ? "#3B82F6" : "#2563EB";
  const gridColor = isDark ? "rgba(255,255,255,0.06)" : "#F1F5F9";
  const tooltipStyle = isDark 
    ? { backgroundColor: '#111827', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.1)', color: '#F1F5F9', fontSize: '12px' }
    : { backgroundColor: '#ffffff', borderRadius: '8px', border: '1px solid #E2E8F0', color: '#0F172A', fontSize: '12px' };

  return (
    <WidgetShell widget={widget} isDark={isDark}>
      <div className="h-[240px] md:h-[280px]">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
            <defs>
              <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor={accentColor} stopOpacity={0.2} />
                <stop offset="95%" stopColor={accentColor} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={gridColor} />
            <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: isDark ? '#94A3B8' : '#64748B', fontSize: 11 }} />
            <YAxis axisLine={false} tickLine={false} tick={{ fill: isDark ? '#94A3B8' : '#64748B', fontSize: 11 }} />
            <Tooltip contentStyle={tooltipStyle} />
            <Area type="monotone" dataKey="ciro" stroke={accentColor} strokeWidth={2.5} fill="url(#trendGrad)" />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </WidgetShell>
  );
}

function ForecastWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  const points = widget.data.data ?? [];
  const expectedTotal = points.reduce((sum: number, point: any) => sum + Number(point.predicted ?? 0), 0);
  return (
    <WidgetShell widget={widget} isDark={isDark}>
      <div className="mb-3 flex flex-col gap-1 text-xs text-slate-600 dark:text-slate-300">
        <div className="flex items-center gap-2">
          <Brain className="w-4 h-4 text-blue-600 dark:text-blue-400" />
          <span className="font-semibold">{widget.data.targetColumn || 'Tahmin Alanı'}</span>
        </div>
        {points.length > 0 && <div className="pl-6 text-xs text-slate-700 dark:text-slate-200">Önümüzdeki {points.length} dönemde beklenen toplam: <strong className="text-blue-600 dark:text-blue-400">{formatMoney(expectedTotal)}</strong></div>}
      </div>
      {widget.data.debug?.rmseIsSuspicious && (
        <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-500/20 dark:bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-300">
          Geçmiş veriler yüksek benzerlik gösterdiği için tahmini dengeli değerlendirin.
        </div>
      )}
      {points.length === 0 && (
        <div className="mb-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 px-3 py-2 text-xs text-slate-500 dark:text-slate-400">
          Tahmin oluşturmak için en az 3 dönem geçmiş veri gereklidir.
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        {points.map((p: any) => (
          <div key={p.row} className="rounded-lg bg-slate-50 dark:bg-slate-900/50 border border-slate-200/60 dark:border-slate-800 p-3">
            <p className="text-xs text-slate-400">{p.row}</p>
            <p className="text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">{formatMoney(Number(p.predicted ?? 0))}</p>
          </div>
        ))}
      </div>
    </WidgetShell>
  );
}

function AnomalyWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  const anomalies = widget.data.data ?? [];
  return (
    <WidgetShell widget={widget} isDark={isDark}>
      <div className="flex items-center gap-2 text-rose-600 dark:text-rose-400 mb-3">
        <AlertTriangle className="w-4 h-4" />
        <p className="text-xs font-semibold">{anomalies.length} adet alışılmadık değişim tespit edildi.</p>
      </div>
      <div className="space-y-2">
        {anomalies.slice(0, 4).map((item: any) => (
          <div key={item.label} className="flex items-center justify-between gap-3 text-xs rounded-lg bg-rose-50 dark:bg-rose-950/20 border border-rose-100 dark:border-rose-900/40 px-3 py-2 text-slate-800 dark:text-slate-200">
            <span className="truncate">{item.label}</span>
            <strong className="text-rose-600 dark:text-rose-400">{formatMoney(Number(item.value ?? 0))}</strong>
          </div>
        ))}
      </div>
    </WidgetShell>
  );
}

function SegmentWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  const data = widget.data.data ?? [];
  const gridColor = isDark ? "#222" : "#E2E8F0";
  const barColor = isDark ? "#22d3ee" : "#06b6d4";
  const tooltipStyle = isDark 
    ? { backgroundColor: '#111', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.1)', color: '#fff', fontSize: '12px' }
    : { backgroundColor: '#fff', borderRadius: '8px', border: '1px solid #e2e8f0', color: '#000', fontSize: '12px' };

  return (
    <WidgetShell widget={widget} isDark={isDark}>
      <div className="h-[260px]">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 8, right: 8, left: -24, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} stroke={gridColor} />
            <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: isDark ? '#888' : '#64748B', fontSize: 10 }} />
            <YAxis axisLine={false} tickLine={false} tick={{ fill: isDark ? '#888' : '#64748B', fontSize: 10 }} />
            <Tooltip contentStyle={tooltipStyle} />
            <Bar dataKey="averageValue" fill={barColor} radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </WidgetShell>
  );
}

function TopNWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  const rows = Array.isArray(widget.data) ? widget.data : [];
  return (
    <WidgetShell widget={widget} isDark={isDark}>
      <div className="space-y-2">
        {rows.map((r: any, i: number) => (
          <div key={`${r.name}-${i}`} className="flex items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-black/25 border border-slate-200/50 dark:border-white/5 px-3 py-2 text-sm text-slate-800 dark:text-white">
            <span className="truncate">{i + 1}. {r.name}</span>
            <strong className="text-indigo-600 dark:text-[#FFD700]">{formatMoney(Number(r.ciro ?? 0))}</strong>
          </div>
        ))}
      </div>
    </WidgetShell>
  );
}

function ProfileWidget({ widget, isDark }: { widget: DashboardWidget; isDark: boolean }) {
  const profile = widget.data;
  const columns: ProfileColumn[] = Array.isArray(profile.columns) ? profile.columns : [];
  const [showAllColumns, setShowAllColumns] = useState(false);
  const numericColumns = columns.filter((column) => column.type === 'numeric' || column.type === 'currency');
  const dateColumns = columns.filter((column) => column.type === 'datetime');
  const categoricalColumns = columns.filter((column) => column.type === 'categorical' || column.type === 'text');
  const identifierColumns = columns.filter((column) => column.type === 'id');
  const attentionColumns = columns.filter((column) => Number(column.nullRate ?? 0) >= 10);
  const criticalColumns = columns.filter((column) => Number(column.nullRate ?? 0) >= 50);
  const readyColumns = columns.filter((column) => Number(column.nullRate ?? 0) < 50);
  const qualityScore = columns.length === 0
    ? 0
    : Math.round(columns.reduce((sum, column) => sum + (100 - Number(column.nullRate ?? 0)), 0) / columns.length);
  const visibleColumns = showAllColumns ? columns : columns.slice(0, 6);
  
  const typeLabels: Record<string, string> = { 
    time_series: 'Zaman Serisi', 
    crm: 'Müşteri İlişkileri (CRM)', 
    transactional: 'İşlem Verisi', 
    financial: 'Finansal Veri', 
    categorical: 'Kategorik Veri' 
  };
  const colLabels: Record<string, string> = {
    numeric: 'Ölçüm', currency: 'Para', datetime: 'Tarih', categorical: 'Kategori',
    text: 'Metin', id: 'Kimlik / referans'
  };
  const quality = qualityScore >= 95 && criticalColumns.length === 0
    ? {
        title: 'Veriniz analize hazır',
        description: 'Alanların büyük bölümü dolu ve doğrudan analiz edilebilir.',
        textClass: 'text-emerald-700 dark:text-emerald-300',
        surfaceClass: 'border-emerald-200 bg-emerald-50 dark:border-emerald-500/20 dark:bg-emerald-500/10',
        barClass: 'bg-emerald-500'
      }
    : qualityScore >= 80 && criticalColumns.length === 0
      ? {
          title: 'Veriniz kullanılabilir durumda',
          description: 'Analize başlayabilirsiniz; birkaç alanı kontrol etmek sonucu iyileştirir.',
          textClass: 'text-amber-700 dark:text-[#FFD700]',
          surfaceClass: 'border-amber-200 bg-amber-50 dark:border-[#FFD700]/20 dark:bg-[#FFD700]/10',
          barClass: 'bg-amber-500 dark:bg-[#FFD700]'
        }
      : {
          title: 'Analizden önce kısa bir kontrol önerilir',
          description: 'Eksik alanlar sonuçları etkileyebilir; işaretlenen alanları gözden geçirin.',
          textClass: 'text-rose-700 dark:text-rose-300',
          surfaceClass: 'border-rose-200 bg-rose-50 dark:border-rose-500/20 dark:bg-rose-500/10',
          barClass: 'bg-rose-500'
        };
  const typeIcon = (type: string) => {
    if (type === 'currency') return <WalletCards className="h-4 w-4" />;
    if (type === 'numeric') return <Hash className="h-4 w-4" />;
    if (type === 'datetime') return <CalendarDays className="h-4 w-4" />;
    if (type === 'id') return <KeyRound className="h-4 w-4" />;
    if (type === 'categorical') return <Tags className="h-4 w-4" />;
    return <TypeIcon className="h-4 w-4" />;
  };
  const columnSummary = (column: ProfileColumn): string => {
    if (column.type === 'id') return 'Kayıtları ayırt eder; toplam ve ortalama hesabına katılmaz.';
    if (column.type === 'datetime') return 'Sıralama, dönem karşılaştırması ve trend için kullanılır.';
    if ((column.type === 'numeric' || column.type === 'currency') && column.mean !== null) {
      const format = column.type === 'currency' ? 'currency' : undefined;
      const parts = [`Ortalama ${formatValue(Number(column.mean), format)}`];
      if (column.min !== null) parts.push(`en düşük ${formatValue(Number(column.min), format)}`);
      if (column.max !== null) parts.push(`en yüksek ${formatValue(Number(column.max), format)}`);
      return parts.join(' · ');
    }
    const mostCommon = Array.isArray(column.topValues) ? column.topValues[0] : null;
    return mostCommon ? `En sık görülen: ${mostCommon.value} (${mostCommon.count} kayıt)` : 'Özetlenecek dolu değer bulunamadı.';
  };
  const columnHealth = (column: ProfileColumn) => {
    const nullRate = Number(column.nullRate ?? 0);
    if (nullRate >= 50) return {
      label: 'Eksik yoğun',
      className: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-500/20 dark:bg-rose-500/10 dark:text-rose-300'
    };
    if (nullRate >= 10) return {
      label: 'Kontrol et',
      className: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-[#FFD700]/20 dark:bg-[#FFD700]/10 dark:text-[#FFD700]'
    };
    return {
      label: 'Hazır',
      className: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/20 dark:bg-emerald-500/10 dark:text-emerald-300'
    };
  };
  const opportunities = [
    dateColumns.length > 0 && `${dateColumns.length} tarih alanıyla dönem ve trend analizi`,
    numericColumns.length > 0 && `${numericColumns.length} sayısal alanla karşılaştırma ve tahmin`,
    categoricalColumns.length > 0 && `${categoricalColumns.length} grup alanıyla kırılım analizi`
  ].filter((item): item is string => Boolean(item));
  
  return (
    <WidgetShell
      widget={widget}
      isDark={isDark}
      description="Verinizin yapısını, ne kadarının analize hazır olduğunu ve dikkat edilmesi gereken alanları gösterir."
    >
      <div className={cn('mb-4 rounded-2xl border p-4 md:p-5', quality.surfaceClass)}>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <div className={cn('flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white/70 shadow-sm dark:bg-black/20', quality.textClass)}>
              {qualityScore >= 80 && criticalColumns.length === 0
                ? <CheckCircle2 className="h-6 w-6" />
                : <AlertTriangle className="h-6 w-6" />}
            </div>
            <div className="min-w-0">
              <p className={cn('text-base font-extrabold', quality.textClass)}>{quality.title}</p>
              <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-white/60">{quality.description}</p>
            </div>
          </div>
          <div className="shrink-0 sm:text-right">
            <div className={cn('text-3xl font-black tracking-tight', quality.textClass)}>%{qualityScore}</div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-white/40">veri doluluğu</div>
          </div>
        </div>
        <div className="mt-4 h-2 overflow-hidden rounded-full bg-white/70 dark:bg-black/25">
          <div className={cn('h-full rounded-full transition-all duration-500', quality.barClass)} style={{ width: `${qualityScore}%` }} />
        </div>
      </div>
      
      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: 'Kayıt', value: new Intl.NumberFormat('tr-TR').format(Number(profile.rowCount ?? 0)), helper: 'incelenen satır', icon: <Database className="h-4 w-4" /> },
          { label: 'Alan', value: profile.columnCount, helper: 'toplam bilgi alanı', icon: <Table2 className="h-4 w-4" /> },
          { label: 'Analize Uygun', value: readyColumns.length, helper: `${columns.length} alanın içinde`, icon: <CheckCircle2 className="h-4 w-4" /> },
          { label: 'Veri Türü', value: typeLabels[profile.datasetType] || 'Genel', helper: 'otomatik tanındı', icon: <BarChart3 className="h-4 w-4" /> }
        ].map((metric) => (
          <div key={metric.label} className="rounded-xl border border-slate-200/60 bg-slate-50 p-3 dark:border-white/5 dark:bg-black/25">
            <div className="flex items-center gap-2 text-indigo-600 dark:text-[#FFD700]">
              {metric.icon}
              <p className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-white/40">{metric.label}</p>
            </div>
            <p className="mt-2 truncate text-xl font-black text-slate-800 dark:text-white" title={String(metric.value)}>{metric.value}</p>
            <p className="mt-0.5 text-[10px] text-slate-400 dark:text-white/35">{metric.helper}</p>
          </div>
        ))}
      </div>
      
      <div className="mb-5 grid gap-3 md:grid-cols-2">
        <div className="rounded-xl border border-indigo-100 bg-indigo-50/60 p-4 dark:border-white/10 dark:bg-white/5">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-white">
            <Sparkles className="h-4 w-4 text-indigo-600 dark:text-[#FFD700]" />
            Bu veriyle neler yapılabilir?
          </div>
          <div className="mt-3 space-y-2">
            {opportunities.length > 0 ? opportunities.map((opportunity) => (
              <div key={opportunity} className="flex items-start gap-2 text-xs leading-relaxed text-slate-600 dark:text-white/60">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                <span>{opportunity}</span>
              </div>
            )) : (
              <p className="text-xs leading-relaxed text-slate-500 dark:text-white/50">Alan türleri netleştikçe uygun analiz önerileri burada görünür.</p>
            )}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200/60 bg-slate-50 p-4 dark:border-white/10 dark:bg-black/25">
          <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-white">
            {attentionColumns.length > 0
              ? <AlertTriangle className="h-4 w-4 text-amber-500 dark:text-[#FFD700]" />
              : <CheckCircle2 className="h-4 w-4 text-emerald-500" />}
            Dikkat edilmesi gerekenler
          </div>
          <p className="mt-3 text-xs leading-relaxed text-slate-600 dark:text-white/60">
            {criticalColumns.length > 0
              ? `${criticalColumns.slice(0, 2).map((column) => column.name).join(', ')} alanlarında verinin yarısından fazlası eksik. Analizden önce tamamlayın veya kapsam dışı bırakın.`
              : attentionColumns.length > 0
                ? `${attentionColumns.slice(0, 3).map((column) => column.name).join(', ')} alanlarında eksik değerler var. Analiz yapılabilir, ancak bu alanları kontrol etmek sonucu iyileştirir.`
                : 'Belirgin bir eksik veri sorunu görünmüyor. Doğrudan analize geçebilirsiniz.'}
          </p>
          {identifierColumns.length > 0 && (
            <p className="mt-2 text-[10px] leading-relaxed text-slate-400 dark:text-white/40">
              {identifierColumns.length} kimlik alanı hesaplamalara katılmadan yalnızca kayıtları ayırt etmek için kullanılacak.
            </p>
          )}
        </div>
      </div>

      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h4 className="text-sm font-extrabold text-slate-800 dark:text-white">Alanları tanıyın</h4>
          <p className="mt-1 text-xs text-slate-500 dark:text-white/45">Her alanın ne işe yaradığını ve veri durumunu sade biçimde görün.</p>
        </div>
        <div className="flex flex-wrap gap-2 text-[10px] font-bold text-slate-500 dark:text-white/45">
          {numericColumns.length > 0 && <span>{numericColumns.length} sayısal</span>}
          {dateColumns.length > 0 && <span>• {dateColumns.length} tarih</span>}
          {categoricalColumns.length > 0 && <span>• {categoricalColumns.length} grup/metin</span>}
        </div>
      </div>

      <div className="grid gap-2 lg:grid-cols-2">
        {visibleColumns.map((column) => {
          const health = columnHealth(column);
          return (
            <div key={column.name} className="rounded-xl border border-slate-200/60 bg-slate-50 p-3.5 dark:border-white/5 dark:bg-black/20">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2.5">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-indigo-600 shadow-sm dark:bg-white/5 dark:text-[#FFD700]">
                    {typeIcon(column.type)}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-xs font-bold text-slate-800 dark:text-white" title={column.name}>{column.name}</p>
                    <p className="mt-0.5 text-[10px] font-medium text-indigo-600 dark:text-[#FFD700]/80">{colLabels[column.type] || 'Bilgi alanı'}</p>
                  </div>
                </div>
                <span className={cn('shrink-0 rounded-full border px-2 py-1 text-[9px] font-bold', health.className)}>
                  {health.label}
                </span>
              </div>
              <p className="mt-3 text-[11px] leading-relaxed text-slate-600 dark:text-white/55">{columnSummary(column)}</p>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-slate-400 dark:text-white/35">
                <span>{new Intl.NumberFormat('tr-TR').format(column.uniqueCount)} farklı değer</span>
                <span>{Number(column.nullRate ?? 0) > 0 ? `%${column.nullRate} eksik` : 'Eksik değer yok'}</span>
              </div>
            </div>
          );
        })}
      </div>

      {columns.length > 6 && (
        <button
          type="button"
          onClick={() => setShowAllColumns((current) => !current)}
          className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10"
        >
          {showAllColumns ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          {showAllColumns ? 'Alanları daralt' : `Tüm ${columns.length} alanı göster`}
        </button>
      )}
    </WidgetShell>
  );
}

function renderWidget(widget: DashboardWidget, isDark: boolean) {
  if (widget.type === 'kpi') return <KpiWidget widget={widget} isDark={isDark} />;
  if (widget.type === 'trend') return <TrendWidget widget={widget} isDark={isDark} />;
  if (widget.type === 'forecast') return <ForecastWidget widget={widget} isDark={isDark} />;
  if (widget.type === 'anomaly') return <AnomalyWidget widget={widget} isDark={isDark} />;
  if (widget.type === 'segment') return <SegmentWidget widget={widget} isDark={isDark} />;
  if (widget.type === 'topN') return <TopNWidget widget={widget} isDark={isDark} />;
  return <ProfileWidget widget={widget} isDark={isDark} />;
}

/**
 * Hesaplanamayan bir metrik `null` gelir (0 DEĞİL — "maliyet kolonu yok" ile
 * "maliyet sıfır" aynı şey değildir). Ekranda tire gösterip nedenini uyarı
 * kutusunda anlatıyoruz. Doğrudan `.toLocaleString()` çağırmak, maliyet kolonu
 * olmayan her satış faturası dosyasında sekmeyi çökertiyordu.
 */
const DASH = '—';
const money = (value: number | null | undefined): string =>
  typeof value === 'number' && Number.isFinite(value) ? `₺${value.toLocaleString('tr-TR')}` : DASH;
const percent = (value: number | null | undefined): string =>
  typeof value === 'number' && Number.isFinite(value) ? `%${value.toLocaleString('tr-TR')}` : DASH;

const count = (value: number | null | undefined, suffix = ''): string =>
  typeof value === 'number' && Number.isFinite(value)
    ? `${value.toLocaleString('tr-TR')}${suffix}`
    : DASH;

/**
 * Motorun hangi kolonları kullandığını ve neyi hesaplayamadığını gösterir.
 *
 * Bu şerit isteğe bağlı bir süs değil: motorlar artık eksik girdiyi
 * uydurmuyor, `null` döndürüyor. Kullanıcı tirenin neden orada olduğunu
 * göremezse "sistem çalışmıyor" diye okur.
 */
function EngineAuditStrip({
  sourceColumns,
  rowsAnalyzed,
  rowsSkipped,
  warnings
}: {
  sourceColumns: Record<string, string | null>;
  rowsAnalyzed: number;
  rowsSkipped: number;
  warnings: string[];
}) {
  const used = Object.entries(sourceColumns).filter(([, column]) => Boolean(column));
  if (used.length === 0 && warnings.length === 0) return null;
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs dark:border-slate-800 dark:bg-white/5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-500 dark:text-slate-400">
        <span>
          <strong className="text-slate-700 dark:text-slate-200">{rowsAnalyzed.toLocaleString('tr-TR')}</strong> satır incelendi
          {rowsSkipped > 0 && <> · <strong className="text-amber-600 dark:text-amber-400">{rowsSkipped.toLocaleString('tr-TR')}</strong> satır atlandı</>}
        </span>
        {used.map(([key, column]) => (
          <span key={key}>{key}: <strong className="text-slate-700 dark:text-slate-200">{column}</strong></span>
        ))}
      </div>
      {warnings.length > 0 && (
        <ul className="mt-3 space-y-1 border-t border-slate-200 pt-3 dark:border-slate-800">
          {warnings.map((warning) => (
            <li key={warning} className="flex items-start gap-2 text-amber-700 dark:text-amber-400">
              <span aria-hidden="true">•</span>
              <span>{warning.replace(/^[A-ZÇĞİÖŞÜ_]+:\s*/, '')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Metrik kartı: değer yoksa tire ve isteğe bağlı kısa açıklama gösterir. */
function MetricCard({ label, value, tone, hint }: { label: string; value: string; tone?: string; hint?: string }) {
  const missing = value === DASH;
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
      <p className="text-xs font-medium text-slate-500 dark:text-slate-400">{label}</p>
      <p className={cn('mt-2 text-xl font-bold', missing ? 'text-slate-400 dark:text-slate-600' : (tone || 'text-slate-900 dark:text-white'))}>
        {value}
      </p>
      {missing && hint && <p className="mt-1 text-[10px] leading-snug text-slate-400 dark:text-slate-500">{hint}</p>}
    </div>
  );
}

function SpecializedDashboardView({
  analysis,
  isDark,
  isLoading
}: {
  analysis?: SpecializedAnalysisResult | null;
  isDark: boolean;
  isLoading?: boolean;
}) {
  if (!analysis) {
    // Eskiden burada her koşulda "Hazırlanıyor..." yazıyordu; veri hiç
    // gelmediğinde de dönen bir animasyon gösterip kullanıcıyı sonsuza kadar
    // bekletiyordu. Artık yüklenme ile "sonuç yok" ayrı ayrı anlatılıyor.
    if (isLoading) {
      return (
        <div className="flex min-h-[360px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-800">
          <Sparkles className="mb-3 h-10 w-10 text-indigo-500 animate-pulse" />
          <h3 className="text-base font-bold text-slate-800 dark:text-slate-200">Derin Alan Analitiği Hazırlanıyor</h3>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">Veri setinin türü ve metrikleri işleniyor...</p>
        </div>
      );
    }
    return (
      <div className="flex min-h-[360px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-800">
        <Sparkles className="mb-3 h-10 w-10 text-slate-400" />
        <h3 className="text-base font-bold text-slate-800 dark:text-slate-200">Henüz derin analiz yok</h3>
        <p className="mt-1 max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          Bu sekme için önce bir veri seti yüklemeniz gerekiyor. “Verilerim” ekranından CSV/Excel dosyanızı
          yükleyin; tür otomatik tanınır ve alan analizi burada görünür.
        </p>
      </div>
    );
  }

  const { rootCause, sales, financial, hr, inventory, operations, feedback } = analysis;
  const hasDomainAnalysis = Boolean(sales || financial || hr || inventory || operations || feedback);

  // Tür tanınmadıysa (generic_tabular) ve kök neden de çıkarılamadıysa ekran
  // bomboş kalıyordu. Kullanıcıya sebebini ve ne yapabileceğini söylüyoruz.
  if (!hasDomainAnalysis && !rootCause) {
    return (
      <div className="flex min-h-[360px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-800">
        <Sparkles className="mb-3 h-10 w-10 text-slate-400" />
        <h3 className="text-base font-bold text-slate-800 dark:text-slate-200">Bu veri seti için alan analizi çıkarılamadı</h3>
        <p className="mt-1 max-w-lg text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          Derin alan analizi, veri setinin türü (satış, finans, stok, İK, operasyon, müşteri geri bildirimi)
          tanındığında çalışır. Bu dosyada tanıdık kolonlar bulunamadı.
          <span className="mt-2 block">
            Yapabilecekleriniz: <strong>Verilerim → Türü Değiştir</strong> ile türü elle seçin, ya da kolon
            başlıklarını anlamlı hâle getirip (ör. “tutar”, “tarih”, “müşteri”) dosyayı yeniden yükleyin.
            Diğer sekmeler — Genel Özet ve Gelecek Tahmini — bu veriyle çalışmaya devam eder.
          </span>
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* 1. Root Cause Analysis Banner */}
      {rootCause && (
        <section className="overflow-hidden rounded-2xl border border-indigo-200 bg-gradient-to-r from-indigo-950/70 via-slate-900 to-slate-900 p-6 shadow-sm dark:border-indigo-800/40">
          <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between border-b border-white/10 pb-5">
            <div className="flex items-start gap-3.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-md">
                <Compass className="h-5 w-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-400">Otomatik Kök Neden Analizi (Root Cause)</span>
                  <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-[10px] font-bold uppercase text-indigo-300">
                    Hedef: {rootCause.targetMetric}
                  </span>
                </div>
                <p className="mt-1.5 text-base font-bold text-white leading-relaxed">
                  {rootCause.summaryNarrative}
                </p>
              </div>
            </div>
          </div>

          {rootCause.primaryDrivers.length > 0 && (
            <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
              {rootCause.primaryDrivers.map((driver, idx) => (
                <div key={idx} className="rounded-xl border border-white/10 bg-white/5 p-4 backdrop-blur-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-200 uppercase tracking-tight">
                      {driver.dimension}: <span className="text-indigo-400">{driver.value}</span>
                    </span>
                    <span className={cn(
                      "rounded px-2 py-0.5 text-[10px] font-black uppercase",
                      driver.direction === 'negative' ? "bg-rose-500/20 text-rose-300" : "bg-emerald-500/20 text-emerald-300"
                    )}>
                      %{driver.impactScore} Etki
                    </span>
                  </div>
                  <div className="mt-2.5 flex items-center justify-between text-[11px] text-slate-400 border-t border-white/5 pt-2">
                    <span>Genel Ort: {driver.baselineAverage.toLocaleString('tr-TR')}</span>
                    <span className="font-bold text-white">Grup: {driver.currentValue.toLocaleString('tr-TR')}</span>
                  </div>
                  <p className="mt-2 text-xs text-slate-300 leading-relaxed">{driver.narrative}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 2. Financial Specialized Domain */}
      {financial && (
        <section className="space-y-6">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <MetricCard
              label={financial.revenueBasis === 'gross_of_tax' ? 'Toplam Gelir (KDV dahil)' : 'Toplam Gelir / Matrah'}
              value={money(financial.totalRevenue)}
              hint="Ciro/matrah kolonu bulunamadı."
            />
            <MetricCard
              label="Toplam Maliyet / Gider"
              value={money(financial.totalCost)}
              hint="Bu dosyada maliyet/gider kolonu yok."
            />
            <MetricCard
              label="Brüt Kâr"
              value={money(financial.grossProfit)}
              tone={(financial.grossProfit ?? 0) >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}
              hint="Maliyet bilinmeden kâr hesaplanamaz."
            />
            <MetricCard
              label="Brüt Kâr Marjı"
              value={percent(financial.grossMarginPct)}
              tone="text-indigo-600 dark:text-indigo-400"
              hint="Maliyet bilinmeden marj hesaplanamaz."
            />
            <MetricCard
              label="Toplam KDV / Vergi"
              value={money(financial.totalTaxKdv)}
              hint="KDV kolonu bulunamadı."
            />
          </div>

          {/* Sonucun neye dayandığı ve nelerin eksik olduğu görünür olmalı. */}
          <EngineAuditStrip {...financial} />

          {financial.monthlyCashFlow.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h4 className="text-sm font-bold text-slate-900 dark:text-white">Aylık Nakit Akışı & Runway Projeksiyonu</h4>
                  {financial.cashRunwayMonths && (
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                      Tahmini Nakit Dayanma Süresi (Runway): <span className="font-bold text-emerald-600 dark:text-emerald-400">{financial.cashRunwayMonths} Ay</span>
                    </p>
                  )}
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="pb-2 font-semibold">Dönem</th>
                      <th className="pb-2 font-semibold">Giriş (Inflow)</th>
                      <th className="pb-2 font-semibold">Çıkış (Outflow)</th>
                      <th className="pb-2 font-semibold">Net Akış</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {financial.monthlyCashFlow.map((flow) => (
                      <tr key={flow.month}>
                        <td className="py-2.5 font-bold text-slate-800 dark:text-slate-200">{flow.month}</td>
                        <td className="py-2.5 text-emerald-600 dark:text-emerald-400">₺{flow.inflow.toLocaleString('tr-TR')}</td>
                        <td className="py-2.5 text-rose-600 dark:text-rose-400">₺{flow.outflow.toLocaleString('tr-TR')}</td>
                        <td className={cn("py-2.5 font-bold", flow.net >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400")}>
                          ₺{flow.net.toLocaleString('tr-TR')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 3. Sales Specialized Domain */}
      {sales && (
        <section className="space-y-6">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Toplam Satış Hacmi</p>
              <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{money(sales.totalSales)}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">İşlem / Sipariş Sayısı</p>
              <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{sales.totalOrders.toLocaleString('tr-TR')}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Ortalama Sepet Tutarı (AOV)</p>
              <p className="mt-2 text-2xl font-bold text-indigo-600 dark:text-indigo-400">{money(sales.averageOrderValue)}</p>
            </div>
          </div>

          {sales.rfmSegments.length > 0 && (
            <div>
              <h4 className="mb-3 text-sm font-bold text-slate-900 dark:text-white uppercase tracking-tight">RFM Müşteri Segmentasyonu</h4>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
                {sales.rfmSegments.map((seg) => (
                  <div key={seg.segment} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
                    <span className="rounded bg-indigo-50 px-2 py-0.5 text-[10px] font-bold uppercase text-indigo-600 dark:bg-indigo-950/50 dark:text-indigo-300">
                      {seg.segment}
                    </span>
                    <p className="mt-2 text-xl font-bold text-slate-900 dark:text-white">{seg.count} Müşteri</p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">%{seg.percentage} Pay · ₺{seg.totalRevenue.toLocaleString('tr-TR')}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {sales.topProductsPareto.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <h4 className="mb-4 text-sm font-bold text-slate-900 dark:text-white">Pareto (ABC) Ürün Dağılımı (Top Gelir Getirenler)</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="pb-2 font-semibold">Ürün</th>
                      <th className="pb-2 font-semibold">Ciro</th>
                      <th className="pb-2 font-semibold">Ciro Payı</th>
                      <th className="pb-2 font-semibold">Kümülatif Pay</th>
                      <th className="pb-2 font-semibold">ABC Sınıfı</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {sales.topProductsPareto.map((prod, idx) => (
                      <tr key={idx}>
                        <td className="py-2.5 font-bold text-slate-800 dark:text-slate-200">{prod.product}</td>
                        <td className="py-2.5 font-semibold text-slate-900 dark:text-white">₺{prod.revenue.toLocaleString('tr-TR')}</td>
                        <td className="py-2.5 text-slate-600 dark:text-slate-300">%{prod.sharePct}</td>
                        <td className="py-2.5 text-slate-500 dark:text-slate-400">%{prod.cumulativeSharePct}</td>
                        <td className="py-2.5">
                          <span className={cn(
                            "rounded px-2 py-0.5 text-[10px] font-black",
                            prod.abcClass === 'A' ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300" : prod.abcClass === 'B' ? "bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300" : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                          )}>
                            Sınıf {prod.abcClass}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <EngineAuditStrip {...sales} />
        </section>
      )}

      {/* 4. HR Specialized Domain */}
      {hr && (
        <section className="space-y-6">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Toplam Personel Sayısı</p>
              <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{hr.totalHeadcount}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Ortalama Kıdem Süresi</p>
              <p className={cn('mt-2 text-2xl font-bold', hr.avgTenureYears === null ? 'text-slate-400 dark:text-slate-600' : 'text-slate-900 dark:text-white')}>
                {count(hr.avgTenureYears, ' Yıl')}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Maaş Eşitsizlik Endeksi (Gini)</p>
              <p className={cn('mt-2 text-2xl font-bold', hr.salaryDisparityGini === null ? 'text-slate-400 dark:text-slate-600' : 'text-indigo-600 dark:text-indigo-400')}>
                {count(hr.salaryDisparityGini)}
              </p>
            </div>
          </div>

          {hr.departmentBreakdown.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <h4 className="mb-4 text-sm font-bold text-slate-900 dark:text-white">Departman Maaş Dağılımı ve Eşitlik Tablosu</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="pb-2 font-semibold">Departman</th>
                      <th className="pb-2 font-semibold">Kişi Sayısı</th>
                      <th className="pb-2 font-semibold">Ortalama Maaş</th>
                      <th className="pb-2 font-semibold">Min - Max Maaş</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {hr.departmentBreakdown.map((dept) => (
                      <tr key={dept.department}>
                        <td className="py-2.5 font-bold text-slate-800 dark:text-slate-200">{dept.department}</td>
                        <td className="py-2.5 text-slate-600 dark:text-slate-300">{dept.count} Çalışan</td>
                        <td className="py-2.5 font-bold text-emerald-600 dark:text-emerald-400">{money(dept.avgSalary)}</td>
                        <td className="py-2.5 text-slate-500 dark:text-slate-400">{money(dept.minSalary)} - {money(dept.maxSalary)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <EngineAuditStrip {...hr} />
        </section>
      )}

      {/* 5. Inventory Specialized Domain */}
      {inventory && (
        <section className="space-y-6">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Toplam SKU Çeşitliliği</p>
              <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{inventory.totalSkus}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Toplam Stok Adedi</p>
              <p className={cn('mt-2 text-2xl font-bold', inventory.totalStockQty === null ? 'text-slate-400 dark:text-slate-600' : 'text-slate-900 dark:text-white')}>
                {count(inventory.totalStockQty)}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Kritik Stok Uyarısı</p>
              <p className={cn('mt-2 text-2xl font-bold', inventory.criticalStockCount === null ? 'text-slate-400 dark:text-slate-600' : 'text-rose-600 dark:text-rose-400')}>
                {count(inventory.criticalStockCount, ' SKU')}
              </p>
              {inventory.criticalStockCount === null && (
                <p className="mt-1 text-[10px] leading-snug text-slate-400 dark:text-slate-500">Kritik eşik kolonu yok.</p>
              )}
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Tahmini Stok Günü</p>
              <p className={cn('mt-2 text-2xl font-bold', inventory.estimatedDaysOfInventory === null ? 'text-slate-400 dark:text-slate-600' : 'text-indigo-600 dark:text-indigo-400')}>
                {count(inventory.estimatedDaysOfInventory, ' Gün')}
              </p>
              {inventory.estimatedDaysOfInventory === null && (
                <p className="mt-1 text-[10px] leading-snug text-slate-400 dark:text-slate-500">Satış/çıkış verisi yok.</p>
              )}
            </div>
          </div>

          {inventory.criticalItems.length > 0 && (
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <h4 className="mb-4 text-sm font-bold text-slate-900 dark:text-white">Stok Seviyesi & Yeniden Sipariş Noktası Tablosu</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="pb-2 font-semibold">SKU / Ürün</th>
                      <th className="pb-2 font-semibold">Mevcut Stok</th>
                      <th className="pb-2 font-semibold">Emniyet Stoğu</th>
                      <th className="pb-2 font-semibold">Sipariş Eşiği</th>
                      <th className="pb-2 font-semibold">Durum</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {inventory.criticalItems.map((item, idx) => (
                      <tr key={idx}>
                        <td className="py-2.5 font-bold text-slate-800 dark:text-slate-200">{item.sku}</td>
                        <td className="py-2.5 font-bold text-slate-900 dark:text-white">{item.currentStock}</td>
                        <td className="py-2.5 text-slate-500 dark:text-slate-400">{count(item.safetyStock)}</td>
                        <td className="py-2.5 text-slate-500 dark:text-slate-400">{count(item.reorderPoint)}</td>
                        <td className="py-2.5">
                          <span className={cn(
                            "rounded px-2 py-0.5 text-[10px] font-black uppercase",
                            item.status === 'critical' ? "bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
                              : item.status === 'warning' ? "bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                              : item.status === 'unknown' ? "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
                              : "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                          )}>
                            {item.status === 'critical' ? 'Kritik' : item.status === 'warning' ? 'Uyarı' : item.status === 'unknown' ? 'Eşik yok' : 'Normal'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <EngineAuditStrip {...inventory} />
        </section>
      )}

      {/* 6. Operations Specialized Domain */}
      {operations && (
        <section className="space-y-6">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Toplam İşlem / Vardiya</p>
              <p className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{operations.totalOperations}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Ortalama Duruş Süresi</p>
              <p className={cn('mt-2 text-2xl font-bold', operations.averageDowntimeMinutes === null ? 'text-slate-400 dark:text-slate-600' : 'text-rose-600 dark:text-rose-400')}>
                {count(operations.averageDowntimeMinutes, ' Dk')}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">OEE Verimlilik (kısmi)</p>
              <p className={cn('mt-2 text-2xl font-bold', operations.oeeEstimatedPct === null ? 'text-slate-400 dark:text-slate-600' : 'text-emerald-600 dark:text-emerald-400')}>
                {percent(operations.oeeEstimatedPct)}
              </p>
              {operations.oeeEstimatedPct === null && (
                <p className="mt-1 text-[10px] leading-snug text-slate-400 dark:text-slate-500">Planlanan süre kolonu yok.</p>
              )}
            </div>
          </div>

          <EngineAuditStrip {...operations} />
        </section>
      )}

      {/* 7. Feedback Specialized Domain */}
      {feedback && (
        <section className="space-y-6">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Ortalama Müşteri Puanı{feedback.sentimentScoreScale ? ` (${feedback.sentimentScoreScale} üzerinden)` : ''}
              </p>
              <p className={cn('mt-2 text-2xl font-bold', feedback.averageSentimentScore === null ? 'text-slate-400 dark:text-slate-600' : 'text-indigo-600 dark:text-indigo-400')}>
                {count(feedback.averageSentimentScore)}
              </p>
              {feedback.averageSentimentScore === null && (
                <p className="mt-1 text-[10px] leading-snug text-slate-400 dark:text-slate-500">Puan kolonu yok; metinden puan üretilmez.</p>
              )}
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Pozitif Geri Bildirim</p>
              <p className="mt-2 text-2xl font-bold text-emerald-600 dark:text-emerald-400">{feedback.sentimentDistribution.positive}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-[#151E2E]">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Negatif / Şikayet</p>
              <p className="mt-2 text-2xl font-bold text-rose-600 dark:text-rose-400">{feedback.sentimentDistribution.negative}</p>
            </div>
          </div>

          <EngineAuditStrip {...feedback} />
        </section>
      )}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function Dashboard() {
  const [dashboard, setDashboard] = useState<DynamicDashboardResponse>(emptyDashboard);
  const [isDashboardLoading, setIsDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState('');
  const [reportStatus, setReportStatus] = useState('');
  const [autoInsights, setAutoInsights] = useState<AutoInsightResponse | null>(null);
  const [isInsightLoading, setIsInsightLoading] = useState(false);
  const [expandedInsights, setExpandedInsights] = useState<Record<string, boolean>>({});
  
  // Tab control inside Dashboard
  const [subTab, setSubTab] = useState<'overview' | 'specialized' | 'forecast'>('overview');
  
  // Drag and Drop Layout states
  const [widgets, setWidgets] = useState<DashboardWidget[]>([]);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [isEditMode, setIsEditMode] = useState(false);
  const [hiddenWidgetIds, setHiddenWidgetIds] = useState<string[]>([]);

  useEffect(() => {
    if (dashboard.widgets && dashboard.widgets.length > 0) {
      const serverOrder = dashboard.preference?.order || [];
      const savedOrder = serverOrder.length > 0
        ? JSON.stringify(serverOrder)
        : localStorage.getItem(`reai_widget_order_${dashboard.datasetFilename}`);
      if (savedOrder) {
        try {
          const orderedIds = JSON.parse(savedOrder);
          const ordered = orderedIds.map((id: string) => dashboard.widgets.find(w => w.id === id)).filter(Boolean);
          const remaining = dashboard.widgets.filter(w => !orderedIds.includes(w.id));
          setWidgets([...ordered, ...remaining]);
        } catch (e) {
          setWidgets(dashboard.widgets);
        }
      } else {
        setWidgets(dashboard.widgets);
      }
      setHiddenWidgetIds(dashboard.preference?.hidden || []);
    } else {
      setWidgets([]);
    }
  }, [dashboard]);

  const persistDashboardPreference = useCallback(async (order: string[], hidden: string[]) => {
    try {
      const response = await apiFetch(getApiUrl('/api/dashboard/preference'), {
        method: 'PUT',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ order, hidden })
      });
      if (!response.ok) throw new Error('Dashboard düzeni kaydedilemedi.');
    } catch (error) {
      setReportStatus(error instanceof Error ? error.message : 'Dashboard düzeni kaydedilemedi.');
    }
  }, []);

  const handleDragStart = (id: string) => {
    if (!isEditMode) return;
    setDraggedId(id);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!isEditMode) return;
    e.preventDefault();
  };

  const handleDrop = (targetId: string) => {
    if (!isEditMode || !draggedId || draggedId === targetId) return;

    const dragIndex = widgets.findIndex(w => w.id === draggedId);
    const targetIndex = widgets.findIndex(w => w.id === targetId);

    const reordered = [...widgets];
    const [draggedItem] = reordered.splice(dragIndex, 1);
    reordered.splice(targetIndex, 0, draggedItem);

    setWidgets(reordered);
    localStorage.setItem(`reai_widget_order_${dashboard.datasetFilename}`, JSON.stringify(reordered.map(w => w.id)));
    void persistDashboardPreference(reordered.map((widget) => widget.id), hiddenWidgetIds);
    setDraggedId(null);
  };

  const toggleWidgetVisibility = (widgetId: string) => {
    const hidden = hiddenWidgetIds.includes(widgetId)
      ? hiddenWidgetIds.filter((id) => id !== widgetId)
      : [...hiddenWidgetIds, widgetId];
    setHiddenWidgetIds(hidden);
    void persistDashboardPreference(widgets.map((widget) => widget.id), hidden);
  };

  // Theme check helper
  const [isDark, setIsDark] = useState(true);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsDark(document.documentElement.classList.contains('dark'));
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    setIsDark(document.documentElement.classList.contains('dark'));
    return () => observer.disconnect();
  }, []);

  // Load dashboard from all uploaded files.
  const loadDashboard = useCallback(async () => {
    setIsDashboardLoading(true);
    setDashboardError('');
    setAutoInsights(null);
    try {
      const res = await apiFetch(getApiUrl('/api/dashboard/dynamic'), { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Dashboard hazırlanamadı.');
      setDashboard(data);
    } catch (err) {
      console.error(err);
      setDashboard(emptyDashboard);
      setDashboardError(err instanceof Error ? err.message : 'Analiz kapsamı hazırlanamadı.');
    } finally {
      setIsDashboardLoading(false);
    }
  }, []);

  useEffect(() => { 
    loadDashboard(); 
  }, [loadDashboard]);

  const hasDataset = Boolean(dashboard.profile);

  const loadAutoInsights = async () => {
    if (!hasDataset) { setReportStatus('Otomatik içgörü almak için önce veri yükleyin.'); return; }
    setIsInsightLoading(true);
    try {
      const res = await apiFetch(getApiUrl('/api/insights/auto'), { headers: authHeaders() });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error?.message || 'Otomatik içgörü üretilemedi.');
      setAutoInsights(data);
      setExpandedInsights({});
    } catch (err) {
      setReportStatus(err instanceof Error ? err.message : 'Otomatik içgörü üretilemedi.');
    } finally {
      setIsInsightLoading(false);
    }
  };

  const downloadDashboardReport = async () => {
    if (!hasDataset) { setReportStatus('Rapor indirmek için önce veri yükleyin.'); return; }
    try {
      await downloadReport('dashboard');
      setReportStatus('Rapor indirme işlemi arka planda başlatıldı.');
    } catch {
      setReportStatus('Rapor oluşturulurken bir hata oluştu.');
    }
  };

  const toggleInsightDetail = (title: string) => setExpandedInsights((cur) => ({ ...cur, [title]: !cur[title] }));

  return (
    <div className="p-4 md:p-8 flex-1 flex flex-col gap-4 md:gap-6 overflow-y-auto">
      {/* Header */}
      <div className={cn(
        "flex flex-col lg:flex-row lg:justify-between lg:items-center pb-5 gap-4 border-b",
        isDark ? "border-slate-800" : "border-slate-200"
      )}>
        <div className="flex items-center gap-3">
          <div className={cn(
            "w-10 h-10 rounded-xl flex items-center justify-center border shadow-sm shrink-0",
            isDark ? "bg-slate-800 border-slate-700 text-blue-400" : "bg-blue-50 border-blue-100 text-blue-600"
          )}>
            <BarChart3 className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-2xl md:text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Analiz ve İçgörüler
            </h2>
            {dashboard.datasetFilename && (
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-md">
                Veri kaynağı: <span className="font-semibold">{dashboard.datasetFilename}</span>
              </p>
            )}
            {dashboard.template && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <span className="rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300">{dashboard.template.label}</span>
                <span className="text-xs text-slate-400">{dashboard.template.reason}</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Sub-tab selection */}
          <div className={cn(
            "flex items-center p-1 rounded-lg border",
            isDark ? "bg-slate-900 border-slate-800" : "bg-slate-100 border-slate-200"
          )}>
            <button
              onClick={() => setSubTab('overview')}
              className={cn(
                "px-3.5 py-1.5 rounded-md text-xs font-semibold transition-all",
                subTab === 'overview'
                  ? (isDark ? "bg-slate-800 text-white shadow-sm" : "bg-white text-slate-900 shadow-sm")
                  : "text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              )}
            >
              Genel Özet
            </button>
            <button
              onClick={() => setSubTab('specialized')}
              className={cn(
                "px-3.5 py-1.5 rounded-md text-xs font-semibold transition-all flex items-center gap-1.5",
                subTab === 'specialized'
                  ? (isDark ? "bg-slate-800 text-white shadow-sm" : "bg-white text-slate-900 shadow-sm")
                  : "text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              )}
            >
              <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
              Derin Alan Analitiği
            </button>
            <button
              onClick={() => setSubTab('forecast')}
              className={cn(
                "px-3.5 py-1.5 rounded-md text-xs font-semibold transition-all",
                subTab === 'forecast'
                  ? (isDark ? "bg-slate-800 text-white shadow-sm" : "bg-white text-slate-900 shadow-sm")
                  : "text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              )}
            >
              Gelecek Tahmini
            </button>
          </div>

          {subTab === 'overview' && hasDataset && (
            <button
              onClick={() => setIsEditMode(!isEditMode)}
              className={cn(
                "px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 border",
                isEditMode
                  ? "bg-rose-50 border-rose-200 text-rose-600 dark:bg-rose-950/30 dark:border-rose-900/40 dark:text-rose-400"
                  : (isDark
                      ? "border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300"
                      : "border-slate-200 bg-white hover:bg-slate-50 text-slate-700")
              )}
            >
              <TrendingUp className="w-3.5 h-3.5 shrink-0" />
              {isEditMode ? 'Düzenlemeyi Tamamla' : 'Düzeni Düzenle'}
            </button>
          )}

          {subTab === 'overview' && (
            <>
              <button
                onClick={loadAutoInsights}
                disabled={!hasDataset || isInsightLoading}
                className={cn(
                  "px-4 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed shadow-sm border",
                  isDark
                    ? "bg-blue-600 border-blue-500 text-white hover:bg-blue-500"
                    : "bg-blue-600 border-blue-600 text-white hover:bg-blue-700"
                )}
              >
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                {isInsightLoading ? 'Hesaplanıyor' : 'Akıllı İçgörüler'}
              </button>

              <button
                onClick={downloadDashboardReport}
                disabled={!hasDataset}
                className={cn(
                  "px-3.5 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed border",
                  isDark
                    ? "border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300"
                    : "border-slate-200 bg-white hover:bg-slate-50 text-slate-700"
                )}
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                Rapor İndir
              </button>
            </>
          )}
        </div>
      </div>

      {/* Status Warning / Info */}
      {dashboardError && (
        <div className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-700 dark:border-red-500/20 dark:bg-red-500/10 dark:text-red-300" role="alert">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{dashboardError}</span>
        </div>
      )}
      {subTab === 'overview' && reportStatus && (
        <div className={cn(
          "border rounded-2xl px-4 py-3 text-xs font-bold uppercase tracking-wider shadow-sm flex items-center gap-2",
          isDark 
            ? "bg-[#FFD700]/10 border-[#FFD700]/20 text-[#FFD700]" 
            : "bg-indigo-50 border-indigo-100 text-indigo-700"
        )}>
          <AlertTriangle className="w-4 h-4" />
          {reportStatus}
        </div>
      )}

      {/* Loading Skeleton */}
      {isDashboardLoading && (
        <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-6">
          {[1, 2, 3].map((i) => (
            <div key={i} className="bg-white dark:bg-white/5 border border-slate-100 dark:border-white/5 rounded-2xl p-6 h-56 animate-pulse" />
          ))}
        </div>
      )}

      {/* Auto Insights Drawer/Panel */}
      {subTab === 'overview' && !isDashboardLoading && autoInsights && (
        <section className={cn(
          "border rounded-2xl p-6 shadow-sm",
          isDark ? "bg-[#FFD700]/10 border-[#FFD700]/20" : "bg-indigo-50/50 border-indigo-100/50"
        )}>
          <div className="flex items-start gap-4 mb-4">
            <div className={cn(
              "w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-sm",
              isDark ? "bg-[#FFD700] text-black" : "bg-[#4F46E5] text-white"
            )}>
              <Lightbulb className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-800 dark:text-white uppercase tracking-tight">Akıllı İçgörü Özet Raporu</h3>
              <p className="text-sm text-slate-600 dark:text-white/70 mt-1 leading-relaxed">{autoInsights.summary}</p>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-5">
            {autoInsights.items.map((item) => (
              <div key={item.title} className="rounded-xl bg-white dark:bg-black/25 border border-slate-200/55 dark:border-white/10 px-5 py-4 shadow-sm">
                <div className="flex items-center justify-between gap-3">
                  <h4 className="text-sm font-bold text-slate-800 dark:text-white uppercase tracking-tight">{item.title}</h4>
                  <span className={cn(
                    "text-[10px] font-black uppercase px-2 py-0.5 rounded",
                    item.severity === 'warning' 
                      ? 'bg-red-50 text-red-500 dark:bg-red-500/10 dark:text-red-400' 
                      : item.severity === 'success' 
                        ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400' 
                        : 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400'
                  )}>
                    {Math.round(item.score * 100)} SKOR
                  </span>
                </div>
                {expandedInsights[item.title] && (
                  <div className="mt-3 rounded-lg bg-slate-50 dark:bg-black/25 border border-slate-100 dark:border-white/10 p-3">
                    <p className="text-xs md:text-sm text-slate-600 dark:text-white/70 leading-relaxed">{item.description}</p>
                  </div>
                )}
                <button 
                  onClick={() => toggleInsightDetail(item.title)} 
                  className={cn(
                    "mt-3 px-3 py-1.5 rounded-full border text-[10px] font-bold uppercase tracking-widest flex items-center gap-2 active:scale-95 transition-colors",
                    isDark
                      ? "border-white/10 bg-white/5 text-white/80 hover:bg-white/10"
                      : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                  )}
                >
                  <ChevronDownIcon className={cn('w-3 h-3 transition-transform', expandedInsights[item.title] && 'rotate-180')} />
                  {expandedInsights[item.title] ? 'Detayları Gizle' : 'Detayları Gör'}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Tab Contents */}
      {!isDashboardLoading && (
        subTab === 'forecast' ? (
          <ErrorBoundary section="Gelecek Tahmini" isDark={isDark}>
            <AnalysisStudio
              profile={dashboard.profile}
              datasetFilename={dashboard.datasetFilename}
              datasetCount={dashboard.datasetCount}
              forecastTargets={dashboard.forecastTargets}
              isDark={isDark}
            />
          </ErrorBoundary>
        ) : subTab === 'specialized' ? (
          <ErrorBoundary section="Derin Alan Analitiği" isDark={isDark}>
            <SpecializedDashboardView
              analysis={dashboard.specializedAnalysis}
              isDark={isDark}
              isLoading={isDashboardLoading}
            />
          </ErrorBoundary>
        ) : dashboard.widgets.length === 0 ? (
          <div className="min-h-[380px] flex flex-col items-center justify-center text-center border border-dashed border-slate-300 dark:border-white/10 rounded-3xl bg-white dark:bg-white/5 px-6">
            <LineIcon className="w-12 h-12 text-slate-400 dark:text-[#FFD700] mb-4" />
            <h3 className="text-lg font-bold text-slate-800 dark:text-white uppercase tracking-tight">Analiz Edilecek Veri Bekleniyor</h3>
            <p className="text-sm text-slate-500 dark:text-white/50 max-w-md mt-2 leading-relaxed">{dashboard.emptyState}</p>
          </div>
        ) : (
          /* OVERVIEW TAB */
          <div className="space-y-6">
            {/* Karar Odaklı Üst Özet Kartları (Decision Cards) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-gradient-to-r from-emerald-950/40 via-slate-900 to-slate-900 border border-emerald-500/30">
                <div className="text-[10px] font-bold text-emerald-400 uppercase tracking-wider mb-1 flex items-center gap-1.5">
                  <TrendingUp className="w-3.5 h-3.5" /> Aktif Veri Analitiği
                </div>
                <div className="text-sm font-bold text-white">
                  {dashboard.datasetFilename ? `${dashboard.datasetFilename} inceleniyor.` : 'Veri seti aktif.'}
                </div>
                <div className="text-xs text-slate-400 mt-1">
                  {dashboard.profile ? `${dashboard.profile.rowCount.toLocaleString('tr-TR')} satır, ${dashboard.profile.columnCount} sütun analiz edildi.` : 'Özet metrikler hesaplandı.'}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-gradient-to-r from-red-950/40 via-slate-900 to-slate-900 border border-red-500/30">
                <div className="text-[10px] font-bold text-red-400 uppercase tracking-wider mb-1 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5" /> Kalite & Risk Sinyali
                </div>
                <div className="text-sm font-bold text-white">
                  {dashboard.profile?.columns.some((c) => c.nullRate > 20)
                    ? 'Yüksek eksik değer oranına sahip kolonlar var.'
                    : 'Veri kalitesi ve tutarlılığı uygun seviyede.'}
                </div>
                <div className="text-xs text-slate-400 mt-1">
                  {dashboard.profile?.columns.filter((c) => c.nullRate > 20).length
                    ? `${dashboard.profile.columns.filter((c) => c.nullRate > 20).length} kolonda %20+ eksik veri var.`
                    : 'Tüm kolonlarda eksik veri oranı <%20.'}
                </div>
              </div>

              <div className="p-4 rounded-xl bg-gradient-to-r from-indigo-950/40 via-slate-900 to-slate-900 border border-indigo-500/30">
                <div className="text-[10px] font-bold text-indigo-400 uppercase tracking-wider mb-1 flex items-center gap-1.5">
                  <Brain className="w-3.5 h-3.5" /> NLP Müşteri Trendi
                </div>
                <div className="text-sm font-bold text-white">
                  {dashboard.nlp?.hasComments && dashboard.nlp.topComplaint
                    ? `Şikayetlerin %${dashboard.nlp.topComplaint.percentage}'i "${dashboard.nlp.topComplaint.topic}" kaynaklı.`
                    : 'Aktif veri setinde metin/yorum kolonu tespit edilmedi.'}
                </div>
                <div className="text-xs text-slate-400 mt-1">
                  {dashboard.nlp?.hasComments
                    ? `${dashboard.nlp.totalComments.toLocaleString('tr-TR')} Yorum Analiz Edildi`
                    : 'Yorum analizi için metin kolonu içeren CSV yükleyin.'}
                </div>
              </div>
            </div>

            {isEditMode && (

              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-indigo-300 bg-indigo-50/50 p-3 dark:border-[#FFD700]/20 dark:bg-[#FFD700]/5">
                <span className="mr-1 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-white/45">Görünür kartlar</span>
                {dashboard.widgets.map((widget) => (
                  <label key={widget.id} className="flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[10px] font-bold dark:border-white/10 dark:bg-black/20">
                    <input type="checkbox" checked={!hiddenWidgetIds.includes(widget.id)} onChange={() => toggleWidgetVisibility(widget.id)} />
                    {widget.title}
                  </label>
                ))}
              </div>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-6">
              {widgets.filter((widget) => !hiddenWidgetIds.includes(widget.id)).map((widget) => (
                <div
                  key={widget.id}
                  draggable={isEditMode}
                  onDragStart={() => handleDragStart(widget.id)}
                  onDragOver={handleDragOver}
                  onDrop={() => handleDrop(widget.id)}
                  className={cn(
                    widget.type === 'trend' || widget.type === 'profile' ? 'xl:col-span-2' : '',
                    isEditMode && "cursor-move border border-dashed border-indigo-500/50 rounded-2xl relative select-none",
                    draggedId === widget.id && "opacity-30"
                  )}
                >
                  {isEditMode && (
                    <div className={cn(
                      "absolute top-3 right-3 rounded-lg px-2 py-1 text-[8px] font-black uppercase tracking-wider z-20 pointer-events-none shadow-sm",
                      isDark ? "bg-[#FFD700] text-black" : "bg-[#4F46E5] text-white"
                    )}>
                      Sürükle
                    </div>
                  )}
                  {renderWidget(widget, isDark)}
                </div>
              ))}
            </div>
          </div>
          )
      )}

      {/* Footer Profile Data */}
      {!isDashboardLoading && dashboard.profile && (
        <div className="flex items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-slate-400 dark:text-white/35 mt-auto">
          <BarChart3 className="w-4 h-4" /><span>{dashboard.profile.datasetType}</span>
          <span className="opacity-20">|</span>
          <PieChart className="w-4 h-4" /><span>{dashboard.profile.columnCount} kolon</span>
          <span className="opacity-20">|</span>
          <Table2 className="w-4 h-4" /><span>{dashboard.profile.rowCount} satır</span>
        </div>
      )}
    </div>
  );
}

// ─── Simple local icons for this view ─────────────────────────────────────────

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg className={className} xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
    </svg>
  );
}
