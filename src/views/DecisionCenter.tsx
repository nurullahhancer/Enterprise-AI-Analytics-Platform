import React, { useEffect, useState, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  TrendingUp,
  PackageX,
  DollarSign,
  ShoppingCart,
  MessageSquare,
  ShieldAlert,
  Zap,
  ArrowUpRight,
  RefreshCw,
  Sparkles,
  Info,
  Layers,
  ChevronRight,
  X,
  Play,
  Bot,
  Clock,
  Check,
  FileText,
} from 'lucide-react';
import type { User, BusinessRiskSignal, BusinessOpportunitySignal, BIEngineEvaluationResult, RiskSeverity } from '../types';
import { apiFetch, authHeaders, getApiUrl } from '../lib/api';
import KpiManager from './KpiManager';

const EMPTY_BI_RESULT: BIEngineEvaluationResult = {
  riskSignals: [],
  opportunitySignals: [],
  // Veri gelmeden önce "Stabil" demek de bir iddiadır; başlangıç durumu
  // "değerlendirilemedi" olmalı.
  overallHealthStatus: 'UNKNOWN',
  evaluatedRules: 0,
  missingInputs: [],
  summaryCounts: {
    criticalCount: 0,
    warningCount: 0,
    opportunityCount: 0
  }
};

interface DecisionCenterProps {
  user: User;
  onNavigate?: (view: string) => void;
  onAskAi?: (prompt: string) => void;
}

interface NlpClusterItem {
  topic: string;
  count: number;
  percentage: number;
}

interface NlpData {
  hasComments: boolean;
  totalComments: number;
  topComplaint: NlpClusterItem | null;
  clusters: NlpClusterItem[];
  columnHeader: string | null;
}

export const formatNlpClusterPercentage = (percentage: number, count: number): string => {
  if (count > 0 && percentage < 0.1) return '<%0,1';
  return `%${new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 2 }).format(percentage)}`;
};

export const nlpClusterBarWidth = (percentage: number, count: number): number => (
  count > 0 ? Math.max(1, Math.min(100, percentage)) : 0
);

export const DecisionCenter: React.FC<DecisionCenterProps> = ({
  user,
  onNavigate,
  onAskAi,
}) => {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [datasetFilename, setDatasetFilename] = useState<string | null>(null);
  const [nlpData, setNlpData] = useState<NlpData | null>(null);

  const [biResult, setBiResult] = useState<BIEngineEvaluationResult>(EMPTY_BI_RESULT);
  // API hatası "risk bulunamadı" ile KARIŞTIRILAMAZ: hata, veri yokluğu ve
  // gerçekten temiz sonuç ayrı durumlar olarak gösterilir.
  const [apiError, setApiError] = useState<string | null>(null);

  // Interactive Action States
  const [selectedSignal, setSelectedSignal] = useState<BusinessRiskSignal | null>(null);
  const [actionNote, setActionNote] = useState('');
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'info' } | null>(null);
  const [executedActions, setExecutedActions] = useState<Record<string, { timestamp: string; note: string }>>(() => {
    try {
      const stored = localStorage.getItem('reai_executed_actions');
      return stored ? JSON.parse(stored) : {};
    } catch {
      return {};
    }
  });

  const showToast = (message: string, type: 'success' | 'info' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 4000);
  };

  const loadData = useCallback(async () => {
    setIsRefreshing(true);
    try {
      const response = await apiFetch(getApiUrl('/api/dashboard/dynamic'), {
        headers: authHeaders(),
      });
      if (response.status === 401 || response.status === 403) {
        setApiError('Oturum doğrulanamadı (yetkisiz erişim). Lütfen sayfayı yenileyip tekrar giriş yapın.');
      } else if (!response.ok) {
        setApiError(`Karar Merkezi verisi alınamadı (sunucu hatası ${response.status}). Lütfen tekrar deneyin.`);
      } else {
        setApiError(null);
        const data = await response.json();
        if (data.biResult) {
          setBiResult(data.biResult);
        }
        if (data.nlp) {
          setNlpData(data.nlp);
        }
        setDatasetFilename(data.datasetFilename || null);
      }
    } catch (err) {
      // Hata sessizce yutulmaz: kullanıcı "risk bulunamadı" yerine hatayı görür.
      console.error('Error loading decision center data:', err);
      setApiError('Karar Merkezi verisi alınırken beklenmeyen bir hata oluştu. Lütfen tekrar deneyin.');
    } finally {
      setIsRefreshing(false);
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleStartAction = (signal: BusinessRiskSignal) => {
    setSelectedSignal(signal);
    setActionNote(executedActions[signal.id]?.note || '');
  };

  const handleConfirmAction = (signal: BusinessRiskSignal) => {
    const updated = {
      ...executedActions,
      [signal.id]: {
        timestamp: new Date().toISOString(),
        note: actionNote.trim() || signal.actionRequired,
      },
    };
    setExecutedActions(updated);
    try {
      localStorage.setItem('reai_executed_actions', JSON.stringify(updated));
    } catch (e) {
      console.error('Failed to save executed actions:', e);
    }
    // Bu işlem hiçbir şey **başlatmaz**: notu yalnızca bu tarayıcıya kaydeder.
    // Önceki metin "aksiyon başlatıldı ve operasyon takip listesine alındı"
    // diyordu; ortada ne başlatılan bir iş ne de bir takip listesi vardı.
    // Kullanıcı, başka bir cihazdan girdiğinde kaydını bulamayınca sistemin
    // veri kaybettiğini sanardı.
    showToast(`"${signal.title}" için notunuz bu cihaza kaydedildi. Bu bir hatırlatmadır; sistem sizin adınıza bir işlem başlatmaz.`, 'success');
    setSelectedSignal(null);
  };

  const handleAskAiForAction = (signal: BusinessRiskSignal) => {
    const prompt = `Aşağıdaki kritik iş riski ve önerilen aksiyon için şirketim adına adım adım uygulanabilir, detaylı bir operasyonel plan hazırla:\n\n` +
      `📌 Risk: ${signal.title}\n` +
      `⚠️ Tetiklenen Durum: ${signal.conditionTriggered} (${signal.currentValue} ${signal.unit})\n` +
      `🔍 Kanıt: ${signal.evidence}\n` +
      `🎯 Gerekli Aksiyon: ${signal.actionRequired}\n\n` +
      `Lütfen bu aksiyonu en hızlı ve en az maliyetle nasıl hayata geçirebileceğimizi maddeler halinde açıkla.`;

    if (onAskAi) {
      onAskAi(prompt);
    } else if (onNavigate) {
      onNavigate('chat');
    } else {
      showToast('AI Asistanı yönlendirmesi hazırlandı.', 'info');
    }
  };

  const getSeverityBadge = (severity: RiskSeverity) => {
    if (severity === 'CRITICAL') {
      return (
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-red-950/80 text-red-400 border border-red-800/80 shadow-sm animate-pulse">
          <AlertTriangle className="w-3.5 h-3.5" /> KRİTİK RİSK
        </span>
      );
    }
    if (severity === 'WARNING') {
      return (
        <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-950/80 text-amber-400 border border-amber-800/80 shadow-sm">
          <AlertTriangle className="w-3.5 h-3.5" /> DİKKAT / UYARI
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-950/80 text-blue-400 border border-blue-800/80 shadow-sm">
        <Info className="w-3.5 h-3.5" /> BİLGİ
      </span>
    );
  };

  const getHealthBadge = (status: BIEngineEvaluationResult['overallHealthStatus']) => {
    switch (status) {
      case 'UNKNOWN':
        // Sıfır kural çalıştıysa sağlık hakkında hiçbir iddiada bulunulmaz.
        return (
          <div className="flex items-center gap-2 px-4 py-2 rounded-lg bg-slate-500/10 border border-slate-500/30 text-slate-300 text-sm font-bold">
            <AlertTriangle className="w-4 h-4 text-slate-400" /> Sağlık Durumu: Değerlendirilemedi
          </div>
        );
      case 'EXCELLENT':
        return (
          <div className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-950/60 border border-emerald-800/60 text-emerald-300 text-sm font-semibold">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" /> Sağlık Durumu: Mükemmel
          </div>
        );
      case 'STABLE':
        return (
          <div className="flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-950/60 border border-blue-800/60 text-blue-300 text-sm font-semibold">
            <CheckCircle2 className="w-4 h-4 text-blue-400" /> Sağlık Durumu: Stabil
          </div>
        );
      case 'AT_RISK':
        return (
          <div className="flex items-center gap-2 px-4 py-2 rounded-xl bg-amber-950/60 border border-amber-800/60 text-amber-300 text-sm font-semibold">
            <AlertTriangle className="w-4 h-4 text-amber-400" /> Sağlık Durumu: Risk Altında
          </div>
        );
      case 'CRITICAL':
        return (
          <div className="flex items-center gap-2 px-4 py-2 rounded-xl bg-red-950/60 border border-red-800/60 text-red-300 text-sm font-semibold">
            <AlertTriangle className="w-4 h-4 text-red-400" /> Sağlık Durumu: Kritik Müdahale Gerekli
          </div>
        );
    }
  };

  return (
    <div className="space-y-8 max-w-7xl mx-auto pb-12">
      {/* Toast Notification */}
      {toast && (
        <div className="fixed top-20 right-6 z-50 animate-fade-in-up bg-slate-900 border border-emerald-500/50 text-white px-5 py-3.5 rounded-2xl shadow-2xl flex items-center gap-3">
          <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
          <span className="text-sm font-medium">{toast.message}</span>
        </div>
      )}

      {/* Header Banner */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-slate-900 via-indigo-950/40 to-slate-900 border border-slate-800 p-6 md:p-8 shadow-2xl">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 relative z-10">
          <div className="space-y-2 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/10 text-indigo-400 border border-indigo-500/20">
              <Zap className="w-3.5 h-3.5" /> Sabit kurallarla çalışır — tahmin değil, ölçüm
            </div>
            <h1 className="text-xl md:text-2xl font-bold tracking-tight text-white">
              Hedefler, Riskler ve Karar Merkezi
            </h1>
            <p className="text-sm text-slate-300 leading-relaxed">
              Verilerinizde öne çıkan riskleri ve hedeflerinizin durumunu buradan izleyin; her uyarının hangi ölçüme dayandığı yanında yazar.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
            {getHealthBadge(biResult.overallHealthStatus)}
            <button
              onClick={loadData}
              disabled={isRefreshing}
              className="p-2.5 rounded-xl bg-slate-800/80 hover:bg-slate-700/80 border border-slate-700 text-slate-300 transition-colors flex items-center justify-center disabled:opacity-50"
              title="Analizleri Yenile"
            >
              <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Source info */}
        <div className="mt-6 pt-4 border-t border-slate-800/60 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-slate-300">Aktif Veri Seti:</span>
            <span className="font-mono text-indigo-300 bg-indigo-950/60 px-2 py-0.5 rounded border border-indigo-800/40">
              {datasetFilename || 'Yüklü Veri Yok'}
            </span>
          </div>
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1.5 text-slate-300">
              <ShieldAlert className="w-3.5 h-3.5 text-red-400" /> {biResult.summaryCounts.criticalCount} Kritik Risk
            </span>
            <span className="flex items-center gap-1.5 text-slate-300">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400" /> {biResult.summaryCounts.warningCount} Uyarı
            </span>
            <span className="flex items-center gap-1.5 text-slate-300">
              <Check className="w-3.5 h-3.5 text-emerald-400" /> {Object.keys(executedActions).length} işaretlediğiniz madde (bu cihazda)
            </span>
          </div>
        </div>
      </div>

      {/* Main Section: Decision Cards */}
      <div className="space-y-4">
        <div className="p-6 rounded-3xl bg-gradient-to-br from-slate-900 via-indigo-950/30 to-slate-900 border border-slate-800 shadow-xl">
          <KpiManager />
        </div>
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <ShieldAlert className="w-5 h-5 text-red-400" /> Verinizde Öne Çıkan Riskler ve Öneriler
          </h2>
          <span className="text-xs text-slate-400">
            {biResult.riskSignals.length} risk tespit edildi
          </span>
        </div>

        {apiError && (
          <div className="p-5 rounded-2xl bg-red-950/60 border border-red-800/60 flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="text-sm font-bold text-red-300">Veri alınamadı</p>
              <p className="text-xs text-red-200/80 mt-1">{apiError}</p>
            </div>
            <button
              type="button"
              onClick={loadData}
              className="px-3 py-1.5 rounded-lg bg-red-900/60 hover:bg-red-800/60 text-xs font-semibold text-red-200 border border-red-700/60 flex items-center gap-1.5 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Tekrar dene
            </button>
          </div>
        )}

        {!apiError && biResult.riskSignals.length === 0 && biResult.evaluatedRules === 0 ? (
          /*
            Hiçbir kural çalışamadı. "Risk tespit edilmedi" demek burada yanlış
            olurdu: sistem risk aramadı, arayacak veriyi bulamadı. Kullanıcıya
            neyi yüklerse neyin çalışacağını söylüyoruz.
          */
          <div className="p-8 rounded-2xl bg-slate-900/90 border border-slate-800 text-sm space-y-3">
            <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
            <p className="font-semibold text-white text-center">Bu veri setiyle risk değerlendirmesi yapılamadı.</p>
            <p className="text-xs text-slate-400 text-center">
              Risk kuralları belirli ölçütler ister; yüklediğiniz dosyada bunlardan hiçbiri bulunamadı.
              Bu, “işletmeniz risksiz” anlamına <strong>gelmez</strong>.
            </p>
            {biResult.missingInputs.length > 0 && (
              <div className="mx-auto max-w-lg rounded-xl border border-slate-800 bg-black/20 p-4">
                <p className="text-xs font-bold text-slate-300 mb-2">Şunları içeren bir dosya yüklerseniz değerlendirme yapılabilir:</p>
                <ul className="space-y-1">
                  {biResult.missingInputs.map((eksik) => (
                    <li key={eksik} className="flex items-start gap-2 text-xs text-slate-400">
                      <span aria-hidden="true">•</span><span>{eksik}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : biResult.riskSignals.length === 0 ? (
          <div className="p-8 rounded-2xl bg-slate-900/90 border border-slate-800 text-slate-400 text-sm text-center space-y-2">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto mb-2" />
            <p className="font-semibold text-white">Aktif veri setinizde kritik bir iş riski tespit edilmedi.</p>
            <p className="text-xs text-slate-400">
              {biResult.evaluatedRules} kural çalıştırıldı ve hepsi standart aralıkta çıktı.
              {biResult.missingInputs.length > 0 && ' Daha fazla kuralın çalışması için eksik veriler var.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4">
            {biResult.riskSignals.map((signal: BusinessRiskSignal) => {
              const isExecuted = Boolean(executedActions[signal.id]);
              return (
                <div
                  key={signal.id}
                  className={`p-6 rounded-2xl bg-slate-900/90 border transition-all shadow-lg space-y-4 ${
                    isExecuted
                      ? 'border-emerald-500/40 bg-slate-900/95 ring-1 ring-emerald-500/20'
                      : 'border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      {getSeverityBadge(signal.severity)}
                      <h3 className="text-base font-bold text-white">{signal.title}</h3>
                      {isExecuted && (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800">
                          <Check className="w-3 h-3" /> İşaretlediniz
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-400 bg-slate-800/60 px-3 py-1 rounded-lg border border-slate-700/50">
                      Tetiklenen Kural: <span className="font-mono text-indigo-300">{signal.conditionTriggered}</span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 bg-slate-950/60 p-4 rounded-xl border border-slate-800/60">
                    <div>
                      <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider block mb-1">
                        🔍 Veriye Dayalı Kanıt
                      </span>
                      <p className="text-sm text-slate-200">{signal.evidence}</p>
                    </div>
                    <div>
                      <span className="text-xs font-semibold text-indigo-400 uppercase tracking-wider block mb-1">
                        🎯 Ne Yapmalı
                      </span>
                      <p className="text-sm text-indigo-200 font-medium">{signal.actionRequired}</p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-800/40">
                    <button
                      onClick={() => handleAskAiForAction(signal)}
                      className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1.5 transition-colors font-medium"
                    >
                      <Bot className="w-3.5 h-3.5" /> Asistana sor: nasıl çözerim?
                    </button>

                    <button
                      onClick={() => handleStartAction(signal)}
                      className={`px-4 py-2 text-xs font-semibold rounded-lg transition-all flex items-center gap-1.5 shadow-md ${
                        isExecuted
                          ? 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/10'
                          : 'bg-indigo-600 hover:bg-indigo-500 text-white shadow-indigo-600/10'
                      }`}
                    >
                      {isExecuted ? (
                        <>
                          <Check className="w-3.5 h-3.5" /> Notumu Güncelle
                        </>
                      ) : (
                        <>
                          <Play className="w-3.5 h-3.5" /> Not Al ve İşaretle <ChevronRight className="w-3.5 h-3.5" />
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Action Execution Modal */}
      {selectedSignal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-fade-in">
          <div className="relative w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-3xl p-6 md:p-8 shadow-2xl space-y-6 text-slate-100">
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  {getSeverityBadge(selectedSignal.severity)}
                  <span className="text-xs text-slate-400 font-mono">ID: {selectedSignal.id}</span>
                </div>
                <h3 className="text-xl font-bold text-white">{selectedSignal.title}</h3>
              </div>
              <button
                onClick={() => setSelectedSignal(null)}
                className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Evidence & Action Summary */}
            <div className="space-y-3 bg-slate-950/80 p-4 rounded-2xl border border-slate-800/80 text-xs md:text-sm">
              <div>
                <span className="font-semibold text-slate-400 block mb-0.5">Kanıt & Durum:</span>
                <p className="text-slate-200">{selectedSignal.evidence}</p>
              </div>
              <div className="pt-2 border-t border-slate-800/60">
                <span className="font-semibold text-indigo-400 block mb-0.5">Önerilen adım:</span>
                <p className="text-indigo-200 font-medium">{selectedSignal.actionRequired}</p>
              </div>
            </div>

            {/* 3-Step Execution Plan */}
            <div className="space-y-2">
              <span className="text-xs font-bold text-slate-400 uppercase tracking-wider block">
                📋 İzlenebilecek adımlar:
              </span>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
                <div className="p-3 rounded-xl bg-slate-800/40 border border-slate-700/50 space-y-1">
                  <span className="font-bold text-indigo-300">1. Bildirim</span>
                  <p className="text-slate-400">İlgili departman ve ekip yöneticisine uyarı iletilir.</p>
                </div>
                <div className="p-3 rounded-xl bg-slate-800/40 border border-slate-700/50 space-y-1">
                  <span className="font-bold text-indigo-300">2. Müdahale</span>
                  <p className="text-slate-400">Fiyat, stok veya kampanya parametreleri güncellenir.</p>
                </div>
                <div className="p-3 rounded-xl bg-slate-800/40 border border-slate-700/50 space-y-1">
                  <span className="font-bold text-indigo-300">3. 7 Günlük Takip</span>
                  <p className="text-slate-400">Metrik değişimi dashboard üzerinde izlemeye alınır.</p>
                </div>
              </div>
            </div>

            {/* Optional Note input */}
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-400">
                Operasyon Notu veya Görevli Kişi (Opsiyonel):
              </label>
              <input
                type="text"
                value={actionNote}
                onChange={(e) => setActionNote(e.target.value)}
                placeholder="Örn: Pazarlama ekibi bilgilendirildi, indirimler revize ediliyor."
                className="w-full px-4 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>

            {/* Modal Actions */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 border-t border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setSelectedSignal(null);
                  handleAskAiForAction(selectedSignal);
                }}
                className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-indigo-300 border border-indigo-500/30 flex items-center justify-center gap-2 transition-colors"
              >
                <Bot className="w-4 h-4" /> AI ile Strateji Çıkar
              </button>

              <div className="flex items-center gap-2 w-full sm:w-auto justify-end">
                <button
                  type="button"
                  onClick={() => setSelectedSignal(null)}
                  className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-300 transition-colors"
                >
                  Vazgeç
                </button>
                <button
                  type="button"
                  onClick={() => handleConfirmAction(selectedSignal)}
                  className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-bold text-white shadow-lg shadow-emerald-600/20 flex items-center justify-center gap-2 transition-colors"
                >
                  <Check className="w-4 h-4" /> Notumu Kaydet
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Opportunity Signals — risklerden ayrı, fırsatlar kendi kartlarında */}
      {!apiError && biResult.opportunitySignals.length > 0 && (
        <div className="p-6 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-emerald-400" /> Verinizde Öne Çıkan Fırsatlar
            </h2>
            <span className="text-xs text-slate-400">
              {biResult.opportunitySignals.length} fırsat sinyali
            </span>
          </div>
          <div className="grid grid-cols-1 gap-4">
            {biResult.opportunitySignals.map((signal) => (
              <div key={signal.id} className="p-6 rounded-2xl bg-emerald-950/30 border border-emerald-800/40 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-emerald-400 shrink-0" /> {signal.title}
                  </h3>
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-900/60 text-emerald-300 border border-emerald-800/60 uppercase font-bold shrink-0">
                    {String(signal.category)}
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">{signal.evidence}</p>
                <p className="text-xs text-emerald-300"><strong>Tahmini etki:</strong> {signal.estimatedImpact}</p>
                <p className="text-xs text-slate-400"><strong>Öneri:</strong> {signal.suggestedAction}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* NLP Reviews & Feedback Section */}
      <div className="p-6 rounded-2xl bg-slate-900/90 border border-slate-800 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-white flex items-center gap-2">
              <MessageSquare className="w-5 h-5 text-indigo-400" /> Müşteri Yorumları & Geri Bildirim Analizi
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {nlpData?.hasComments ? (
                <span>NLP Katmanı tarafından <strong>{nlpData.totalComments.toLocaleString('tr-TR')} yorum</strong> (Kolon: <code className="text-indigo-300">{nlpData.columnHeader}</code>) otomatik analiz edilmiş ve ana konulara göre kümelenmiştir.</span>
              ) : (
                <span>Aktif veri setiniz için metin/yorum analizi görünümü.</span>
              )}
            </p>
          </div>
          <span className="text-xs px-3 py-1 rounded-full bg-indigo-950 text-indigo-300 border border-indigo-800">
            Yorum metinlerinden çıkarıldı
          </span>
        </div>

        {nlpData?.hasComments && nlpData.clusters.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
            {nlpData.clusters.slice(0, 3).map((item, idx) => (
              <div key={item.topic} className={`p-4 rounded-xl bg-slate-950/80 border space-y-2 ${idx === 0 ? 'border-red-500/20' : 'border-amber-500/20'}`}>
                <div className="flex items-center justify-between text-xs text-slate-400">
                  <span>Şikayet Konusu #{idx + 1}</span>
                  <span className={`font-bold ${idx === 0 ? 'text-red-400' : 'text-amber-400'}`}>{formatNlpClusterPercentage(item.percentage, item.count)}</span>
                </div>
                <div className="text-sm font-bold text-white">{item.topic}</div>
                <div className="text-xs text-slate-400">{item.count} Müşteri Yorumu</div>
                <div className="w-full bg-slate-800 h-2 rounded-full overflow-hidden">
                  <div className={`h-full rounded-full ${idx === 0 ? 'bg-red-500' : 'bg-amber-500'}`} style={{ width: `${nlpClusterBarWidth(item.percentage, item.count)}%` }}></div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="p-5 rounded-xl bg-slate-950/80 border border-slate-800 text-slate-400 text-sm leading-relaxed">
            Aktif yüklenen veri setinde müşteri yorum/metin kolonu tespit edilmedi.
            Yorum analizi için metin veya şikayet kolonu içeren bir CSV/Excel dosyasını <strong className="text-indigo-300">Verilerim</strong> sayfasından yükleyebilirsiniz.
          </div>
        )}
      </div>
    </div>
  );
};

export default DecisionCenter;
