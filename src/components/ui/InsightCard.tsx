import { AlertTriangle, CheckCircle2, ChevronDown, Info } from 'lucide-react';
import { cn } from '../../lib/utils';

export type InsightSeverity = 'warning' | 'success' | 'info';

const SEVERITY_CONFIG: Record<InsightSeverity, { label: string; icon: typeof AlertTriangle; badgeClass: string }> = {
  warning: { label: 'Dikkat', icon: AlertTriangle, badgeClass: 'bg-red-50 text-red-600 dark:bg-red-500/10 dark:text-red-400' },
  success: { label: 'Olumlu', icon: CheckCircle2, badgeClass: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400' },
  info: { label: 'Bilgi', icon: Info, badgeClass: 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/10 dark:text-indigo-400' }
};

/** Ham "0.82 SKOR" yerine ne kadar öncelikli olduğunu düz dille söyler. */
function priorityLabel(score: number): string {
  if (score >= 0.75) return 'Yüksek öncelik';
  if (score >= 0.45) return 'Orta öncelik';
  return 'Bilgi amaçlı';
}

export interface InsightCardProps {
  title: string;
  severity: InsightSeverity;
  score: number;
  /** Genişletildiğinde gösterilen açıklama; kart varsayılan olarak kısa kalır. */
  detail?: string;
  expanded: boolean;
  onToggle: () => void;
  actionLabel?: string;
  onAction?: () => void;
  className?: string;
}

export function InsightCard({ title, severity, score, detail, expanded, onToggle, actionLabel, onAction, className }: InsightCardProps) {
  const config = SEVERITY_CONFIG[severity];
  const Icon = config.icon;
  return (
    <div className={cn('rounded-xl border border-slate-200/70 bg-white px-5 py-4 shadow-sm dark:border-white/10 dark:bg-black/25', className)}>
      <div className="flex items-center justify-between gap-3">
        <h4 className="text-sm font-bold text-slate-800 dark:text-white">{title}</h4>
        <span className={cn('inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide', config.badgeClass)}>
          <Icon className="h-3 w-3" />
          {priorityLabel(score)}
        </span>
      </div>
      {expanded && detail && (
        <div className="mt-3 rounded-lg border border-slate-100 bg-slate-50 p-3 dark:border-white/10 dark:bg-black/25">
          <p className="text-xs leading-relaxed text-slate-600 md:text-sm dark:text-white/70">{detail}</p>
          {actionLabel && onAction && (
            <button
              type="button"
              onClick={onAction}
              className="mt-2.5 inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-700"
            >
              {actionLabel}
            </button>
          )}
        </div>
      )}
      {detail && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-3 flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:bg-slate-50 active:scale-95 dark:border-white/10 dark:bg-white/5 dark:text-white/80 dark:hover:bg-white/10"
        >
          <ChevronDown className={cn('h-3 w-3 transition-transform', expanded && 'rotate-180')} />
          {expanded ? 'Detayları Gizle' : 'Detayları Gör'}
        </button>
      )}
    </div>
  );
}
