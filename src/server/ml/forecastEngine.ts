/**
 * Yerleşik tahmin motoru — istatistiksel olarak dürüst sürüm.
 *
 * Bu modül, ML servisi (FastAPI) ulaşılamadığında devreye giren yedek motordur.
 * Eski sürümün üç temel sorunu vardı ve üçü de kullanıcıyı yanıltıyordu:
 *
 * 1. **Doğrulama yoktu.** Modeller tüm veriye uydurulup aynı veri üzerinde
 *    ölçülüyordu; bildirilen MAE/RMSE/R² iyimserdi. Doğrusal veride R² = 1,
 *    MAE = 0 çıkıyordu — yani "kusursuz model" iddiası.
 * 2. **Güven skoru uyduruluyordu.** `max(0.65, ...)` ile taban konduğu için en
 *    kötü model bile %65 güven bildiriyor ve "bütçe kararlarında doğrudan baz
 *    alınabilir" cümlesi eşlik ediyordu.
 * 3. **Veri yoksa veri uyduruyordu.** Sayısal seri kurulamadığında `[100, 120,
 *    110]` dizisi üretilip üzerine tahmin yapılıyordu.
 *
 * Yeni tasarımın kuralı finansal motorla aynı: **ölçemiyorsak iddia etmeyiz.**
 * Metrikler kronolojik hold-out üzerinde hesaplanır, modeller naive taban
 * çizgisiyle karşılaştırılır, seri doğrulamaya yetmiyorsa metrik `null` döner
 * ve nedeni `warnings` içinde yazılıdır.
 */

export interface SeriesPoint {
  row: string;
  actual: number;
  date?: Date;
}

export interface CandidateMetric {
  model: string;
  label: string;
  mae: number;
  rmse: number;
  smape: number;
  rank: number;
  selected: boolean;
}

export interface ForecastMetrics {
  mae: number;
  rmse: number;
  r2: number;
  smape: number;
  selected_model: string;
  selection_metric: 'rmse';
  train_rows: number;
  test_rows: number;
  validation_method: 'chronological_holdout';
  /** Naive (son değeri tekrarla) taban çizgisinin aynı test kümesindeki RMSE'si. */
  naive_rmse: number;
  /** 1 - rmse/naive_rmse. Negatifse model taban çizgisinden kötüdür. */
  skill_score: number;
  quality_grade: 'high' | 'medium' | 'low';
  decision_support: string;
  candidate_metrics: CandidateMetric[];
}

export interface ForecastPoint {
  row: string;
  predicted: number;
  lower: number;
  upper: number;
}

export interface ForecastResult {
  model: string;
  modelKey: string;
  /** Hold-out ölçülemediyse null — uydurma bir sayı döndürülmez. */
  confidence: number | null;
  metrics: ForecastMetrics | null;
  data: ForecastPoint[];
  warnings: string[];
}

/** Hold-out doğrulaması için gereken en az nokta sayısı. */
const MIN_POINTS_FOR_VALIDATION = 8;
const MIN_TEST_POINTS = 2;
const HOLDOUT_RATIO = 0.2;
/** %90 tahmin aralığı için normal dağılım katsayısı. */
const Z_90 = 1.645;

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1));
}

/**
 * Tek adım ileri tahmin üreten model.
 *
 * `predictNext(history)` çağrısı yalnızca `history` içindeki geçmişi görür;
 * gelecekteki hiçbir noktaya erişemez. Sızıntıyı (data leakage) tip düzeyinde
 * imkânsız kılmak için arayüz bilinçli olarak böyle dar tutulmuştur.
 */
interface ForecastModel {
  key: string;
  label: string;
  description: string;
  /** Modelin çalışabilmesi için gereken en az geçmiş nokta sayısı. */
  minHistory: number;
  predictNext(history: number[], stepsAhead: number): number;
}

function linearFit(values: number[]): { intercept: number; slope: number } {
  const n = values.length;
  if (n < 2) return { intercept: values[0] ?? 0, slope: 0 };
  const xMean = (n - 1) / 2;
  const yMean = mean(values);
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < n; index += 1) {
    numerator += (index - xMean) * (values[index] - yMean);
    denominator += (index - xMean) ** 2;
  }
  const slope = denominator === 0 ? 0 : numerator / denominator;
  return { intercept: yMean - slope * xMean, slope };
}

/** Basit üstel düzeltme; alpha eğitim kümesinde ızgara aramasıyla seçilir. */
function sesLevel(values: number[], alpha: number): number {
  let level = values[0] ?? 0;
  for (let index = 1; index < values.length; index += 1) {
    level = alpha * values[index] + (1 - alpha) * level;
  }
  return level;
}

function bestAlpha(train: number[]): number {
  let best = 0.3;
  let bestError = Number.POSITIVE_INFINITY;
  for (let alpha = 0.1; alpha <= 0.9001; alpha += 0.1) {
    let level = train[0] ?? 0;
    let squaredError = 0;
    for (let index = 1; index < train.length; index += 1) {
      squaredError += (train[index] - level) ** 2;
      level = alpha * train[index] + (1 - alpha) * level;
    }
    if (squaredError < bestError) {
      bestError = squaredError;
      best = Math.round(alpha * 10) / 10;
    }
  }
  return best;
}

function buildModels(train: number[], seasonLength: number | null): ForecastModel[] {
  const alpha = bestAlpha(train);
  const window = Math.min(12, Math.max(3, Math.round(train.length / 4)));

  const models: ForecastModel[] = [
    {
      // Taban çizgisi: "yarın bugüne benzer". Yenemeyen hiçbir model
      // kullanıcıya güvenilir diye sunulmamalıdır.
      key: 'naive',
      label: 'Naive (son değer) taban çizgisi',
      description: 'Naive baseline — repeats the last observed value',
      minHistory: 1,
      predictNext: (history) => history[history.length - 1] ?? 0
    },
    {
      key: 'drift',
      label: 'Kayma (drift) modeli',
      description: 'Drift model — last value plus average historical change',
      minHistory: 3,
      predictNext: (history, stepsAhead) => {
        const first = history[0];
        const last = history[history.length - 1];
        const drift = history.length > 1 ? (last - first) / (history.length - 1) : 0;
        return last + drift * stepsAhead;
      }
    },
    {
      key: 'moving_average',
      label: `Hareketli ortalama (${window} nokta)`,
      description: `${window}-point moving average`,
      minHistory: 3,
      predictNext: (history) => mean(history.slice(-window))
    },
    {
      key: 'exponential_smoothing',
      label: `Basit üstel düzeltme (alpha=${alpha})`,
      description: `Simple exponential smoothing (alpha=${alpha})`,
      minHistory: 3,
      predictNext: (history) => sesLevel(history, alpha)
    },
    {
      key: 'linear_trend',
      label: 'Doğrusal trend regresyonu',
      description: 'Ordinary least squares linear trend',
      minHistory: 4,
      predictNext: (history, stepsAhead) => {
        const { intercept, slope } = linearFit(history);
        return intercept + slope * (history.length - 1 + stepsAhead);
      }
    }
  ];

  if (seasonLength && train.length >= seasonLength * 2) {
    models.push({
      key: 'seasonal_naive',
      label: `Mevsimsel naive (${seasonLength} dönem)`,
      description: `Seasonal naive with period ${seasonLength}`,
      minHistory: seasonLength,
      predictNext: (history, stepsAhead) => {
        const offset = ((stepsAhead - 1) % seasonLength) + 1;
        const index = history.length - seasonLength + (offset - 1);
        return history[index] ?? history[history.length - 1] ?? 0;
      }
    });
  }

  return models;
}

interface Evaluation {
  model: ForecastModel;
  mae: number;
  rmse: number;
  smape: number;
  residuals: number[];
}

/**
 * Test kümesinde tek adım ileri (rolling) değerlendirme.
 *
 * Her adımda model yalnızca o ana kadarki gerçek gözlemleri görür; tahmin
 * ettiği nokta geçmişe eklenerek bir sonraki adıma geçilir. Zaman serisi
 * doğrulamasının standart yöntemi budur ve rastgele bölme (train_test_split)
 * ile karıştırılmamalıdır — rastgele bölme gelecekten geçmişe bilgi sızdırır.
 */
function evaluate(model: ForecastModel, train: number[], test: number[]): Evaluation | null {
  if (train.length < model.minHistory) return null;

  const history = [...train];
  const residuals: number[] = [];
  let absoluteSum = 0;
  let squaredSum = 0;
  let symmetricSum = 0;

  for (const actual of test) {
    const predicted = model.predictNext(history, 1);
    if (!Number.isFinite(predicted)) return null;
    const error = actual - predicted;
    residuals.push(error);
    absoluteSum += Math.abs(error);
    squaredSum += error ** 2;
    const scale = (Math.abs(actual) + Math.abs(predicted)) / 2;
    symmetricSum += scale === 0 ? 0 : Math.abs(error) / scale;
    history.push(actual);
  }

  return {
    model,
    mae: round(absoluteSum / test.length),
    rmse: round(Math.sqrt(squaredSum / test.length)),
    smape: round((symmetricSum / test.length) * 100, 1),
    residuals
  };
}

/**
 * Günlük seride haftalık, aylık seride yıllık gibi bir mevsimsellik olup
 * olmadığını kaba biçimde kestirir. Yanlış bir mevsim uzunluğu modeli
 * bozacağı için yalnızca yeterli veri varsa döndürülür.
 */
function detectSeasonLength(values: number[], stepDays: number | null): number | null {
  if (!stepDays || values.length < 14) return null;
  if (stepDays === 1 && values.length >= 21) return 7;
  if (stepDays === 7 && values.length >= 24) return 4;
  if (stepDays >= 28 && stepDays <= 31 && values.length >= 24) return 12;
  return null;
}

/** Ardışık tarihler arasındaki tipik gün farkı — gelecek etiketleri için. */
function detectStepDays(points: SeriesPoint[]): number | null {
  const dates = points.map((point) => point.date).filter((date): date is Date => date instanceof Date);
  if (dates.length < 3) return null;
  const gaps: number[] = [];
  for (let index = 1; index < dates.length; index += 1) {
    const gap = (dates[index].getTime() - dates[index - 1].getTime()) / 86_400_000;
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return null;
  const typical = median(gaps);
  return typical > 0 ? Math.round(typical) : null;
}

function futureLabel(lastDate: Date | undefined, stepDays: number | null, stepsAhead: number, fallbackIndex: number): string {
  if (!lastDate || !stepDays) return `Gelecek Dönem ${fallbackIndex}`;
  const next = new Date(lastDate.getTime());

  if (stepDays >= 28 && stepDays <= 31) {
    next.setMonth(next.getMonth() + stepsAhead);
    return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`;
  }
  if (stepDays >= 360 && stepDays <= 370) {
    next.setFullYear(next.getFullYear() + stepsAhead);
    return String(next.getFullYear());
  }
  next.setDate(next.getDate() + stepDays * stepsAhead);
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
}

function qualityGrade(skillScore: number, smape: number, testRows: number): 'high' | 'medium' | 'low' {
  // Taban çizgisini yenemeyen bir model hiçbir koşulda "yüksek" olamaz.
  if (skillScore <= 0) return 'low';
  if (testRows < 4) return 'medium';
  if (skillScore >= 0.3 && smape <= 15) return 'high';
  if (skillScore >= 0.1 && smape <= 30) return 'medium';
  return 'low';
}

function decisionSupportText(grade: 'high' | 'medium' | 'low', skillScore: number): string {
  if (grade === 'high') {
    return 'Model, geçmiş veriden ayrılan test döneminde naive taban çizgisini belirgin biçimde geçti; planlamada baz alınabilir, yine de alt/üst bant birlikte okunmalıdır.';
  }
  if (grade === 'medium') {
    return 'Model test döneminde taban çizgisinden bir miktar iyi; yön göstergesi olarak kullanılabilir, tek başına bütçe kararına dayanak yapılmamalıdır.';
  }
  return skillScore <= 0
    ? 'Model, "son değeri tekrarla" taban çizgisini geçemedi; bu veri için güvenilir bir tahmin üretilemiyor, sonuç yalnızca gösterge niteliğindedir.'
    : 'Test dönemindeki hata payı yüksek; sonuç yalnızca kaba bir gösterge olarak değerlendirilmelidir.';
}

/**
 * Seriyi kronolojik olarak bölüp modelleri yarıştırır ve kazananla geleceği
 * tahmin eder.
 */
export function buildValidatedForecast(series: SeriesPoint[], periods: number): ForecastResult {
  const warnings: string[] = [];
  const values = series.map((point) => point.actual).filter((value) => Number.isFinite(value));

  if (values.length === 0) {
    return {
      model: 'Tahmin üretilemedi',
      modelKey: 'none',
      confidence: null,
      metrics: null,
      data: [],
      warnings: ['SERI_YOK: Sayısal bir zaman serisi kurulamadı; tahmin üretilmedi.']
    };
  }

  const stepDays = detectStepDays(series);
  const lastDate = series[series.length - 1]?.date;
  const horizon = Math.max(1, Math.min(periods, 12));

  // ── Doğrulamaya yetmeyen seri ────────────────────────────────────────────
  if (values.length < MIN_POINTS_FOR_VALIDATION) {
    const fallback = values[values.length - 1];
    warnings.push(
      `DOGRULAMA_YOK: Seride yalnızca ${values.length} nokta var; güvenilir bir hold-out testi için en az ${MIN_POINTS_FOR_VALIDATION} nokta gerekir. Doğruluk metriği hesaplanmadı.`
    );
    return {
      model: 'Naive (son değer) — doğrulanmamış',
      modelKey: 'naive',
      confidence: null,
      metrics: null,
      data: Array.from({ length: horizon }, (_, index) => ({
        row: futureLabel(lastDate, stepDays, index + 1, index + 1),
        predicted: round(fallback),
        lower: round(fallback),
        upper: round(fallback)
      })),
      warnings
    };
  }

  // ── Kronolojik hold-out ──────────────────────────────────────────────────
  const testSize = Math.max(MIN_TEST_POINTS, Math.floor(values.length * HOLDOUT_RATIO));
  const trainSize = values.length - testSize;
  const train = values.slice(0, trainSize);
  const test = values.slice(trainSize);

  const seasonLength = detectSeasonLength(train, stepDays);
  const evaluations = buildModels(train, seasonLength)
    .map((model) => evaluate(model, train, test))
    .filter((evaluation): evaluation is Evaluation => evaluation !== null)
    .sort((left, right) => left.rmse - right.rmse);

  const naive = evaluations.find((evaluation) => evaluation.model.key === 'naive');
  const winner = evaluations[0];
  if (!winner) {
    return {
      model: 'Tahmin üretilemedi',
      modelKey: 'none',
      confidence: null,
      metrics: null,
      data: [],
      warnings: ['MODEL_YOK: Hiçbir aday model bu seride değerlendirilemedi.']
    };
  }

  const naiveRmse = naive ? naive.rmse : winner.rmse;
  const skillScore = naiveRmse === 0
    ? (winner.rmse === 0 ? 0 : -1)
    : round(1 - winner.rmse / naiveRmse, 3);

  // R² test kümesinde hesaplanır ve **kırpılmaz**: negatif R², modelin test
  // döneminde ortalamadan bile kötü olduğunu söyler ve bu bilgi saklanmamalıdır.
  const testMean = mean(test);
  const totalSum = test.reduce((sum, value) => sum + (value - testMean) ** 2, 0);
  const residualSum = winner.residuals.reduce((sum, error) => sum + error ** 2, 0);
  const r2 = totalSum === 0 ? 0 : round(1 - residualSum / totalSum, 3);

  const grade = qualityGrade(skillScore, winner.smape, test.length);
  // Güven, ölçülen hata payından türetilir; taban yoktur, %65 gibi bir zemin
  // konmaz. Taban çizgisini geçemeyen model 0.4'ün üstüne çıkamaz.
  const accuracy = Math.max(0, 1 - winner.smape / 100);
  const smallSamplePenalty = test.length < 4 ? 0.8 : 1;
  const confidenceRaw = accuracy * smallSamplePenalty;
  const confidence = round(Math.max(0.05, Math.min(skillScore <= 0 ? 0.4 : 0.95, confidenceRaw)), 2);

  // Tahmin aralığı, test kümesindeki gerçek artıkların dağılımından üretilir
  // ve ufka göre genişler: iki dönem sonrası bir dönem sonrasından daha
  // belirsizdir.
  const residualStd = standardDeviation(winner.residuals) || Math.abs(winner.mae) || 0;
  const historyNonNegative = values.every((value) => value >= 0);
  const history = [...values];
  const data: ForecastPoint[] = [];
  for (let step = 1; step <= horizon; step += 1) {
    const predicted = winner.model.predictNext(history, step);
    const margin = Z_90 * residualStd * Math.sqrt(step);
    const lower = predicted - margin;
    data.push({
      row: futureLabel(lastDate, stepDays, step, step),
      predicted: round(predicted),
      // Ciro, adet, stok gibi ölçüler sıfırın altına inemez. Kırpmadan önce
      // ekranda "olası en düşük: -2.596 ₺" gibi bir değer çıkıyordu; bu, aralığı
      // anlamsız kıldığı gibi ürünün ciddiyetini de zedeliyordu. Nokta tahmini
      // kırpılmaz (aşağıda uyarı üretilir) — kırpılan yalnızca alt sınırdır.
      lower: round(historyNonNegative ? Math.max(0, lower) : lower),
      upper: round(predicted + margin)
    });
  }

  if (historyNonNegative && data.some((point) => point.predicted < 0)) {
    // Değer kırpmak yerine uyarıyoruz: negatif tahmin modelin bir şey
    // söylediği anlamına gelir (sert düşüş trendi), gizlenmemelidir.
    warnings.push('NEGATIF_TAHMIN: Geçmişte negatif değer olmamasına rağmen model negatif değer öngörüyor; trend sert düşüş gösteriyor olabilir.');
  }
  if (skillScore <= 0) {
    warnings.push('TABAN_CIZGISI_GECILEMEDI: Hiçbir model "son değeri tekrarla" taban çizgisini geçemedi; seri büyük olasılıkla öngörülebilir bir örüntü içermiyor.');
  }

  const candidateMetrics: CandidateMetric[] = evaluations.map((evaluation, index) => ({
    model: evaluation.model.key,
    label: evaluation.model.label,
    mae: evaluation.mae,
    rmse: evaluation.rmse,
    smape: evaluation.smape,
    rank: index + 1,
    selected: evaluation.model.key === winner.model.key
  }));

  return {
    model: winner.model.description,
    modelKey: winner.model.key,
    confidence,
    metrics: {
      mae: winner.mae,
      rmse: winner.rmse,
      r2,
      smape: winner.smape,
      selected_model: winner.model.key,
      selection_metric: 'rmse',
      train_rows: train.length,
      test_rows: test.length,
      validation_method: 'chronological_holdout',
      naive_rmse: naiveRmse,
      skill_score: skillScore,
      quality_grade: grade,
      decision_support: decisionSupportText(grade, skillScore),
      candidate_metrics: candidateMetrics
    },
    data,
    warnings
  };
}

export interface AnomalyPoint {
  label: string;
  value: number;
  score: number;
}

export interface AnomalyResult {
  model: string;
  method: 'modified_z_score' | 'z_score' | 'none';
  points: AnomalyPoint[];
  warnings: string[];
}

/**
 * Aykırı değer tespiti — medyan ve MAD tabanlı (robust) z-skoru.
 *
 * Ortalama ve standart sapma, aykırı değerlerin kendisinden etkilenir; bu
 * yüzden birkaç uç nokta kendi tespitini bastırabiliyordu. Medyan/MAD bu
 * maskelenmeye karşı dayanıklıdır. MAD sıfır olduğunda (yarıdan fazlası aynı
 * değer) klasik z-skoruna düşülür ve yöntem sonuçta bildirilir.
 */
export function detectAnomalies(series: SeriesPoint[], minPoints = 8): AnomalyResult {
  const warnings: string[] = [];
  if (series.length < minPoints) {
    return {
      model: 'Aykırı değer analizi yapılmadı',
      method: 'none',
      points: [],
      warnings: [`ANOMALI_YOK: Aykırı değer analizi için en az ${minPoints} nokta gerekir (mevcut: ${series.length}).`]
    };
  }

  const values = series.map((point) => point.actual);
  const centre = median(values);
  const absoluteDeviations = values.map((value) => Math.abs(value - centre));
  const mad = median(absoluteDeviations);

  let method: 'modified_z_score' | 'z_score' = 'modified_z_score';
  let scores: number[];
  let threshold = 3.5;

  if (mad > 0) {
    scores = values.map((value) => Math.abs((0.6745 * (value - centre)) / mad));
  } else {
    const deviation = standardDeviation(values);
    if (deviation === 0) {
      return {
        model: 'Aykırı değer bulunamadı (tüm değerler eşit)',
        method: 'none',
        points: [],
        warnings: ['ANOMALI_YOK: Tüm değerler aynı olduğu için aykırı değer tanımlı değil.']
      };
    }
    method = 'z_score';
    threshold = 3;
    const average = mean(values);
    scores = values.map((value) => Math.abs((value - average) / deviation));
    warnings.push('ANOMALI_YONTEMI: Medyan mutlak sapma sıfır olduğu için klasik z-skoru kullanıldı.');
  }

  const points = series
    .map((point, index) => ({ label: point.row, value: point.actual, score: round(scores[index]) }))
    .filter((point) => point.score >= threshold)
    .sort((left, right) => right.score - left.score)
    .slice(0, 20);

  return {
    model: method === 'modified_z_score'
      ? 'Medyan/MAD tabanlı robust aykırı değer analizi'
      : 'Z-skoru tabanlı aykırı değer analizi',
    method,
    points,
    warnings
  };
}

export interface SegmentGroup {
  label: string;
  count: number;
  averageValue: number;
  minValue: number;
  maxValue: number;
}

export interface SegmentResult {
  model: string;
  groups: SegmentGroup[];
  warnings: string[];
}

/**
 * Tek boyutlu k-means (Lloyd) ile değer segmentasyonu.
 *
 * Eski sürüm üçe bölünmüş çeyreklikleri "K-Means Segmentasyon" diye
 * adlandırıyordu; yöntemi olmadığı bir şeyle etiketlemek kullanıcıyı yanıltır.
 * Burada gerçekten k-means çalıştırılır ve küme sayısı, benzersiz değer
 * sayısını aşamaz.
 */
export function buildSegments(values: number[], requestedClusters = 3): SegmentResult {
  const usable = values.filter((value) => Number.isFinite(value));
  if (usable.length === 0) {
    return { model: 'Segmentasyon yapılmadı', groups: [], warnings: ['SEGMENT_YOK: Sayısal değer bulunamadı.'] };
  }

  const unique = [...new Set(usable)];
  const k = Math.max(1, Math.min(requestedClusters, unique.length));
  if (k === 1) {
    return {
      model: 'Tek küme (tüm değerler aynı)',
      groups: [{
        label: 'Tüm kayıtlar',
        count: usable.length,
        averageValue: round(mean(usable)),
        minValue: round(Math.min(...usable)),
        maxValue: round(Math.max(...usable))
      }],
      warnings: []
    };
  }

  const sorted = [...usable].sort((left, right) => left - right);
  // Başlangıç merkezleri çeyrekliklerden seçilir: rastgele başlatma aynı veride
  // farklı sonuç üretir, bu da raporların tekrarlanabilirliğini bozardı.
  let centroids = Array.from({ length: k }, (_, index) => sorted[Math.floor(((index + 0.5) / k) * sorted.length)]);

  let assignments: number[] = new Array(usable.length).fill(0);
  for (let iteration = 0; iteration < 25; iteration += 1) {
    let changed = false;
    assignments = usable.map((value, index) => {
      let bestCluster = 0;
      let bestDistance = Number.POSITIVE_INFINITY;
      centroids.forEach((centroid, cluster) => {
        const distance = Math.abs(value - centroid);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestCluster = cluster;
        }
      });
      if (assignments[index] !== bestCluster) changed = true;
      return bestCluster;
    });

    const nextCentroids = centroids.map((centroid, cluster) => {
      const members = usable.filter((_, index) => assignments[index] === cluster);
      return members.length === 0 ? centroid : mean(members);
    });
    centroids = nextCentroids;
    if (!changed && iteration > 0) break;
  }

  const groups = centroids
    .map((centroid, cluster) => {
      const members = usable.filter((_, index) => assignments[index] === cluster);
      return { centroid, members };
    })
    .filter((group) => group.members.length > 0)
    .sort((left, right) => left.centroid - right.centroid);

  const labels = groups.length === 3
    ? ['Düşük değer grubu', 'Orta değer grubu', 'Yüksek değer grubu']
    : groups.map((_, index) => `Küme ${index + 1}`);

  return {
    model: `Tek boyutlu k-means segmentasyonu (k=${groups.length})`,
    groups: groups.map((group, index) => ({
      label: labels[index] ?? `Küme ${index + 1}`,
      count: group.members.length,
      averageValue: round(mean(group.members)),
      minValue: round(Math.min(...group.members)),
      maxValue: round(Math.max(...group.members))
    })),
    warnings: []
  };
}
