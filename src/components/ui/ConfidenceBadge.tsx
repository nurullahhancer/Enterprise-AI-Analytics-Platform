import { HelpCircle, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { cn } from '../../lib/utils';

export type ConfidenceBand = 'high' | 'medium' | 'low' | 'insufficient';

/**
 * Tek kaynak: güven seviyesini kullanıcıya her zaman aynı etiket/ikon/renk
 * üçlüsüyle gösterir. Ham bir yüzde veya "confidenceGrade"/"confidenceBasis"
 * gibi teknik enum değerini doğrudan ekrana basmak yerine bunu kullan.
 */
const CONFIG: Record<ConfidenceBand, { label: string; icon: typeof ShieldCheck; className: string }> = {
  high: {
    label: 'Yüksek güven',
    icon: ShieldCheck,
    className: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
  },
  medium: {
    label: 'Orta güven',
    icon: ShieldQuestion,
    className: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300'
  },
  low: {
    label: 'Düşük güven',
    icon: ShieldAlert,
    className: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
  },
  insufficient: {
    label: 'Yetersiz veri',
    icon: HelpCircle,
    className: 'border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
  }
};

/** 0-1 aralığındaki bir skoru bu bileşenin bantlarından birine çevirir. */
export function confidenceBandFromScore(score: number | null | undefined): ConfidenceBand {
  if (score === null || score === undefined || Number.isNaN(score)) return 'insufficient';
  if (score >= 0.85) return 'high';
  if (score >= 0.6) return 'medium';
  return 'low';
}

export interface ConfidenceBadgeProps {
  band: ConfidenceBand;
  /** Kullanıcının "neden bu güven seviyesi" sorusuna cevap veren tek cümle, ör. "18.421 işlem üzerinden doğrudan hesaplandı." */
  reason?: string;
  size?: 'sm' | 'md';
  className?: string;
}

export function ConfidenceBadge({ band, reason, size = 'sm', className }: ConfidenceBadgeProps) {
  const config = CONFIG[band];
  const Icon = config.icon;
  return (
    <span
      title={reason}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border font-semibold',
        size === 'sm' ? 'px-2 py-0.5 text-[10px]' : 'px-2.5 py-1 text-xs',
        config.className,
        className
      )}
    >
      <Icon className={size === 'sm' ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
      {config.label}
    </span>
  );
}
