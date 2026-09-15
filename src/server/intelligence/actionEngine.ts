import type { SpecializedAnalysisResult } from './types';
import type { DriftResult } from './drift';

export interface ActionRecommendation {
  id: string;
  priority: 'high' | 'medium' | 'low';
  whatHappened: string;
  why: string;
  confidence: number;
  confidenceBasis: string;
  recommendedAction: string;
  expectedImpact: {
    status: 'estimated' | 'not_estimable';
    statement: string;
    metric?: string;
    lower?: number;
    upper?: number;
    assumptions: string[];
  };
  evidence: string[];
}

export function buildActionRecommendations(analysis: SpecializedAnalysisResult, drift?: DriftResult): ActionRecommendation[] {
  const actions: ActionRecommendation[] = [];
  const inventory = analysis.inventory;
  const critical = inventory?.criticalItems.filter((item) => item.status === 'critical' && item.reorderPoint !== null) ?? [];
  if (critical.length > 0) {
    const gaps = critical.map((item) => ({ item, gap: Math.max(0, item.reorderPoint! - item.currentStock) }));
    const totalGap = gaps.reduce((sum, item) => sum + item.gap, 0);
    actions.push({
      id: 'replenish-critical-stock', priority: 'high',
      whatHappened: `${critical.length} stok kalemi yeniden sipariş eşiğinin altında.`,
      why: 'Mevcut stok, veri setindeki kullanıcı/işletme tarafından sağlanan yeniden sipariş eşiğiyle karşılaştırıldı.',
      confidence: 0.9, confidenceBasis: 'Eşik ve mevcut stok kolonları doğrudan gözlendi.',
      recommendedAction: `Önce ${gaps.sort((a, b) => b.gap - a.gap).slice(0, 5).map(({ item }) => item.sku).join(', ')} kalemleri için tedarik ve teslim süresini doğrulayın; ardından sipariş taslağı oluşturun.`,
      expectedImpact: { status: 'estimated', metric: 'replenishment_units', lower: totalGap, upper: totalGap,
        statement: `Eşiklere dönmek için en az ${totalGap.toLocaleString('tr-TR')} birim ikmal gerekir.`,
        assumptions: ['Yeniden sipariş eşikleri güncel ve birimler kolonlar arasında aynıdır.', 'Tedarik sırasında ek talep oluşmayacağı varsayılmıştır.'] },
      evidence: gaps.slice(0, 5).map(({ item, gap }) => `${item.sku}: stok ${item.currentStock}, eşik ${item.reorderPoint}, açık ${gap} (eşik − stok)`)
    });
  }

  const aging = analysis.financial?.openItemAging;
  if (aging?.overdueOpen && aging.overdueOpen > 0) {
    const agingCurrency = aging.reportingCurrency ? ` ${aging.reportingCurrency}` : '';
    actions.push({ id: 'collect-overdue-receivables', priority: 'high',
      whatHappened: `${aging.overdueOpen.toLocaleString('tr-TR')}${agingCurrency} tutarında vadesi geçmiş açık kalem var.`,
      why: `Vade tarihleri ${aging.asOfDate} referans tarihine göre karşılaştırıldı.`, confidence: Math.min(0.95, aging.dueDateCoveragePct / 100),
      confidenceBasis: `Vade tarihi kapsamı %${aging.dueDateCoveragePct.toLocaleString('tr-TR')}.`,
      recommendedAction: 'En yüksek gecikmiş bakiyeli karşı taraflarla mutabakat yapın; ihtilaflı ve tahsil edilebilir kalemleri ayırıp takip sırası oluşturun.',
      expectedImpact: { status: 'not_estimable', statement: 'Tahsil edilecek tutar ve tarih ödeme davranışı verisi olmadan güvenilir biçimde tahmin edilemez.', assumptions: [] },
      evidence: aging.topCounterparties.slice(0, 5).map((item) => `${item.counterparty}: gecikmiş ${item.overdueAmount.toLocaleString('tr-TR')}${agingCurrency}`) });
  }

  // "En olumsuz konu" negativeCount ile seçilir; en sık konu otomatik olarak
  // en olumsuz sanılmaz. Eşitlikte tek kazanan uydurulmadığı için aksiyon
  // ancak net bir lider varsa üretilir.
  const negativeTheme = analysis.feedback?.mostNegativeTheme;
  if (negativeTheme) {
    actions.push({ id: 'investigate-feedback-theme', priority: 'high',
      whatHappened: `“${negativeTheme.theme}” konusu ${negativeTheme.negativeCount} olumsuz / ${negativeTheme.mentionCount} söz ile en olumsuz konu (olumsuz oranı %${negativeTheme.negativeRatePct}).`,
      why: 'Konu anahtar kelimeleri ile olumsuz duygu aynı geri bildirim cümleciklerinde birlikte görüldü; sıralama mentionCount değil negativeCount üzerinden yapıldı.',
      confidence: Math.min(0.9, 0.5 + Math.log10(negativeTheme.negativeCount + 1) / 4), confidenceBasis: 'Duygu ve konu eşleşmesi deterministik; müşteri niyeti doğrulanmış değildir.',
      recommendedAction: 'Bu konudan örnek geri bildirimleri insan incelemesine alın, operasyon sahibini belirleyin ve düzeltme sonrası konu oranını izleyin.',
      expectedImpact: { status: 'not_estimable', statement: 'Memnuniyet veya gelir etkisi kontrollü deney/önce-sonra ölçümü olmadan tahmin edilemez.', assumptions: [] },
      evidence: [
        `negativeCount: ${negativeTheme.negativeCount}`,
        `mentionCount: ${negativeTheme.mentionCount}`,
        `negativeRatePct: %${negativeTheme.negativeRatePct}`
      ] });
  }

  const rc = analysis.rootCause;
  // Düşük etki/güven varsa aksiyon üretilmez: zayıf ilişki stratejik keşif
  // gibi sunulmamalıdır. Yalnız HIGH/MEDIUM güven + gerçek sürücü varken.
  if (rc?.primaryDrivers[0] && rc.confidenceGrade !== 'INSUFFICIENT' && rc.confidence >= 0.6) {
    const driver = rc.primaryDrivers[0];
    actions.push({ id: 'validate-associated-driver', priority: 'medium',
      whatHappened: `${driver.dimension}=${driver.value}, hedef metrikte en güçlü gözlemsel ilişkiyi gösterdi.`,
      why: driver.narrative, confidence: rc.confidence,
      confidenceBasis: `${rc.method}; n=${rc.sampleSize}. Nedensellik kanıtlanmadı.`,
      recommendedAction: 'İlişkiyi zaman, kanal ve kontrol gruplarıyla doğrulayın; geri alınabilir küçük bir deneme yapmadan geniş çaplı değişiklik uygulamayın.',
      expectedImpact: { status: 'not_estimable', statement: 'Nedensel etki kanıtlanmadığı için güvenilir bir beklenen etki aralığı üretilemez.', assumptions: [] },
      evidence: rc.evidence.slice(0, 5) });
  }

  if (drift && (drift.status === 'warning' || drift.status === 'critical')) {
    actions.push({ id: 'review-drift', priority: drift.status === 'critical' ? 'high' : 'medium',
      whatHappened: `${drift.changes.length} veri/model dağılım değişikliği algılandı.`, why: drift.changes[0]?.detail ?? 'Dağılım önceki kayıtla farklılaştı.',
      confidence: Math.min(0.95, 0.55 + drift.score / 6), confidenceBasis: 'Önceki kalıcı snapshot ile normalize dağılım karşılaştırması.',
      recommendedAction: 'Şema ve veri üretim değişikliklerini doğrulayın; yeni dağılım beklenen bir iş değişimi değilse modeli/semantik eşlemeyi yeniden değerlendirin.',
      expectedImpact: { status: 'not_estimable', statement: 'Drift düzeltmesinin parasal etkisi etiketli gerçek sonuçlar olmadan hesaplanamaz.', assumptions: [] },
      evidence: drift.changes.slice(0, 5).map((item) => `${item.feature}: ${item.detail}`) });
  }

  const rank = { high: 0, medium: 1, low: 2 };
  return actions.sort((a, b) => rank[a.priority] - rank[b.priority] || b.confidence - a.confidence).slice(0, 8);
}
