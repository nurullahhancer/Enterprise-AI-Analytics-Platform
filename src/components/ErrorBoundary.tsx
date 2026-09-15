import { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

/**
 * Bir bölümdeki render hatasının **tüm ekranı** karartmasını engeller.
 *
 * React'te yakalanmayan bir render hatası tüm ağacı söker: kullanıcı bomboş bir
 * sayfa görür ve hatanın nerede olduğuna dair hiçbir ipucu kalmaz. Gerçekte
 * yaşandı: alan analizinde maliyet kolonu olmayan bir veri setinde
 * `null.toLocaleString()` çağrısı "Derin Alan Analitiği" sekmesini tamamen
 * boşalttı. Sınır bileşeni hatayı o bölümde tutar, kullanıcıya ne olduğunu
 * söyler ve diğer sekmeler çalışmaya devam eder.
 */
interface Props {
  children: ReactNode;
  /** Kullanıcıya hangi bölümün çalışmadığını söylemek için. */
  section: string;
  isDark?: boolean;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Tarayıcı konsoluna bırakıyoruz ki destek istendiğinde izlenebilsin.
    console.error(`[${this.props.section}] bölümü render edilemedi:`, error, info.componentStack);
  }

  private reset = () => this.setState({ error: null });

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex min-h-[320px] flex-col items-center justify-center rounded-2xl border border-amber-300 bg-amber-50 p-8 text-center dark:border-amber-900/50 dark:bg-amber-950/20">
        <AlertTriangle className="mb-3 h-10 w-10 text-amber-500" />
        <h3 className="text-base font-bold text-slate-800 dark:text-slate-100">
          {this.props.section} bölümü gösterilemedi
        </h3>
        <p className="mt-2 max-w-lg text-xs leading-relaxed text-slate-600 dark:text-slate-400">
          Bu bölüm beklenmedik bir veriyle karşılaştı. Uygulamanın geri kalanı çalışmaya devam ediyor;
          diğer sekmeleri kullanabilirsiniz. Sorun sürerse veri setini yeniden yükleyin veya destek
          ekibine aşağıdaki teknik ayrıntıyı iletin.
        </p>
        <code className="mt-3 max-w-lg break-words rounded-lg bg-white/70 px-3 py-2 text-[11px] text-rose-600 dark:bg-black/30 dark:text-rose-400">
          {error.message}
        </code>
        <button
          type="button"
          onClick={this.reset}
          className="mt-4 inline-flex min-h-10 items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/15 dark:bg-white/5 dark:text-white/80 dark:hover:bg-white/10"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Yeniden dene
        </button>
      </div>
    );
  }
}

export default ErrorBoundary;
