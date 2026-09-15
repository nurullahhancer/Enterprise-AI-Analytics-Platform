import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description?: string;
  /** Boş ekranın hep bir sonraki adımı göstermesi için: her boş durum bir CTA taşımalı. */
  actionLabel?: string;
  onAction?: () => void;
  actionIcon?: LucideIcon;
  children?: ReactNode;
  className?: string;
}

/**
 * Ortak boş durum kalıbı: ikon + başlık + açıklama + (varsa) birincil aksiyon.
 * Kullanıcının bir sonraki adımı görmeden bir ekranı boş bırakmaması için
 * `actionLabel`/`onAction` sağlanmadığında bile başlık/açıklama hep beraber
 * gösterilir; buton isteğe bağlıdır (ör. aksiyon başka bir bileşende zaten
 * varsa) ama verilmesi şiddetle tavsiye edilir.
 */
export function EmptyState({ icon: Icon, title, description, actionLabel, onAction, actionIcon: ActionIcon, children, className }: EmptyStateProps) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-6 py-10 text-center dark:border-slate-700 dark:bg-slate-900/40', className)}>
      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-slate-400 shadow-sm dark:bg-slate-800 dark:text-slate-500">
        <Icon className="h-5 w-5" />
      </div>
      <div className="max-w-sm">
        <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">{title}</p>
        {description && <p className="mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400">{description}</p>}
      </div>
      {actionLabel && onAction && (
        <button
          type="button"
          onClick={onAction}
          className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700"
        >
          {ActionIcon && <ActionIcon className="h-3.5 w-3.5" />}
          {actionLabel}
        </button>
      )}
      {children}
    </div>
  );
}
