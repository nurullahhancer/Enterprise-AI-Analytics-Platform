import { AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import { cn } from '../../lib/utils';

export interface StatusVerdictResult {
  title: string;
  description: string;
  textClass: string;
  surfaceClass: string;
  Icon: typeof CheckCircle2;
}

/**
 * "Veri hazır mı?" sorusuna DataImport ve Dashboard'un artık tek, tutarlı bir
 * cevap vermesi için tek kaynak. Önceden bu iki ekran aynı veri için farklı
 * eşiklerle farklı bir ifade kullanıyordu; ikisi de artık bunu çağırır.
 */
export function resolveStatusVerdict(score: number, hasCriticalIssue: boolean): StatusVerdictResult {
  if (score >= 95 && !hasCriticalIssue) {
    return {
      title: 'Veriniz analiz için uygun',
      description: 'Alanların büyük bölümü dolu ve doğrudan analiz edilebilir.',
      textClass: 'text-emerald-700 dark:text-emerald-300',
      surfaceClass: 'border-emerald-200 bg-emerald-50 dark:border-emerald-500/20 dark:bg-emerald-500/10',
      Icon: CheckCircle2
    };
  }
  if (score >= 80 && !hasCriticalIssue) {
    return {
      title: 'Veriniz kullanılabilir durumda',
      description: 'Analize başlayabilirsiniz; birkaç alanı kontrol etmek sonucu iyileştirir.',
      textClass: 'text-amber-700 dark:text-amber-300',
      surfaceClass: 'border-amber-200 bg-amber-50 dark:border-amber-500/20 dark:bg-amber-500/10',
      Icon: AlertTriangle
    };
  }
  return {
    title: 'Analizden önce bazı sorunları düzeltmeniz öneriliyor',
    description: 'Eksik veya tutarsız alanlar sonuçları etkileyebilir; işaretlenen alanları gözden geçirin.',
    textClass: 'text-rose-700 dark:text-rose-300',
    surfaceClass: 'border-rose-200 bg-rose-50 dark:border-rose-500/20 dark:bg-rose-500/10',
    Icon: ShieldAlert
  };
}

export interface StatusVerdictProps {
  score: number;
  hasCriticalIssue?: boolean;
  className?: string;
}

export function StatusVerdict({ score, hasCriticalIssue = false, className }: StatusVerdictProps) {
  const verdict = resolveStatusVerdict(score, hasCriticalIssue);
  const Icon = verdict.Icon;
  return (
    <div className={cn('flex items-start gap-2.5 rounded-lg border px-3 py-2.5', verdict.surfaceClass, className)}>
      <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', verdict.textClass)} />
      <div>
        <p className={cn('text-sm font-semibold', verdict.textClass)}>{verdict.title}</p>
        <p className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{verdict.description}</p>
      </div>
    </div>
  );
}
