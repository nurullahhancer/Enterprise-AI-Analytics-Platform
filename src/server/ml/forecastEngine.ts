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
  quality_grade: 'high' | 'medium' | 'low' | 'very_low';
  decision_support: string;
  candidate_metrics: CandidateMetric[];
  /**
   * Model SEÇİMİ için kullanılan rolling-origin kat (fold) sayısı; 0 ise seri
   * çoklu kat için yetersizdi ve tek bölmeye düşüldü. Üstteki mae/rmse/smape/r2
   * her durumda hiç dokunulmamış TEK bir nihai test penceresinden gelir —
   * kat sayısı yalnız hangi modelin kazandığını nasıl seçtiğimizi etkiler.
   */
  cv_folds: number;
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
/**
 * Doğrulama için gereken en az gözlem, UFKA GÖRE ölçeklenir.
 *
 * Sabit 8 idi ve bu, ufkun uzunluğunu hiç dikkate almıyordu. Ölçüldü: 12 dönem
 * ileri tahmin istenen 8 gözlemlik bir seride bu motor 0.64 güven bildiriyordu.
 * Python servisi aynı veride "doğrulama yok, skor 0" diyor — çünkü onun eşiği
 * `max(12, ufuk * 4)`. Yani ana motorun iddia edilemez dediği şeyi yedek motor
 * orta güvenle iddia ediyordu.
 *
 * 8 gözlemden 12 dönem ileri tahmin etmek, gözlem başına 1.5 dönem ekstrapole
 * etmek demektir; ölçülen hata payı böyle bir tahmin hakkında bilgi taşımaz.
 * Formül servis motoruyla aynı tutuldu: iki motor aynı veride aynı kararı
 * vermeli.
 */
const minimumPointsForValidation = (periods: number): number => Math.max(12, Math.max(1, periods) * 4);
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

/**
 * Mevsimsel modeller icin TAKVIM hizali geri bakis.
 *
 * Modeller `number[]` uzerinde calisir ve "bir sezon geri" demek icin
 * `history.length - seasonLength` yani DIZI POZISYONU kullaniyordu. Bu, seri
 * kesintisizse dogrudur; gercek is verisinde degildir.
 *
 * OLCULDU — "7 pozisyon geri" gercekten "7 gun geri" mi:
 *   01-online-retail  %0.0    (Cumartesi HIC yok: magaza kapali, her hafta
 *                              bir gun eksik, i-7 daima 8 takvim gunu geride)
 *   07-facebook-live  %39.6
 *   tr-01             %69.5
 *   21-istanbul       %87.5
 *   tr-03             %92.6
 *   16-seoul-bike     %100.0  (eksiksiz gunluk veri)
 * Yani `01-online-retail`'de mevsimsel model HER SEFERINDE yanlis haftagunuyle
 * kiyasliyordu — ve motor o dosyada tam da `seasonal_naive` seciyordu.
 *
 * Duzeltmenin olculen etkisi — urunun tam yolundan, 20 farkli baslangicli
 * (rolling origin) ufuk-3 olcumu, dosya basina 50-60 karsilastirma noktasi
 * (`scripts/holdout-real-datasets.ts` -> `rollMASE` sutunu):
 *   01-online-retail  1.188 -> 0.880   (%-25.9)  <- hizalamanin %0 oldugu dosya
 *   07-facebook-live  1.073 -> 1.033   (%-3.7)
 *   tr-01             1.116 -> 1.090   (%-2.3)
 *   21-istanbul       1.069 -> 1.049   (%-1.9)
 *   tr-02             0.969 -> 0.991   (%+2.3)   <- tek kotulesme
 *   15-bike-sharing   1.235 -> 1.235   (fark yok)
 *   16-seoul-bike     1.336 -> 1.336   (fark yok; veri eksiksiz)
 *   tr-03             0.623 -> 0.623   (fark yok)
 *   tr-05             2.552 -> 2.552   (fark yok)
 * Eksiksiz veride sonuc bit duzeyinde ayni kaliyor — beklenen davranis budur.
 *
 * NEDEN COK BASLANGICLI OLCTUM: tek bir %70/%30 bolmesinde urun yolu yalnizca
 * 1-3 nokta karsilastirir (ufuk 3'e sabit). O olcumde `01-online-retail`
 * 0.198 -> 0.349 ve `12-garment` 0.427 -> 0.721 diye KOTULESME goruluyordu;
 * ikisi de sirasiyla 2 ve 1 noktadan hesaplanmisti. Ayni dosya 50 noktaya
 * cikarilinca %26 IYILESME cikti. Tek-iki noktalik MASE bir kanit degildir.
 *
 * Geri bakilan tarih seride YOKSA `null` doner ve model eski pozisyon
 * mantigina duser — uydurma bir deger URETILMEZ.
 */
function dayKey(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function stepForward(base: Date, stepDays: number, steps: number): Date {
  if (stepDays >= 28 && stepDays <= 31) return addMonthsClamped(base, steps);
  if (stepDays >= 360 && stepDays <= 370) return addMonthsClamped(base, 12 * steps);
  const next = new Date(base.getTime());
  next.setDate(next.getDate() + stepDays * steps);
  return next;
}

function buildSeasonalIndexer(
  valueDates: Array<Date | null>,
  stepDays: number | null,
  seasonLength: number
): ((targetIndex: number, seasonsBack?: number) => number | null) | null {
  if (!stepDays) return null;
  const known = new Map<number, number>();
  let lastDate: Date | null = null;
  let lastIndex = -1;
  valueDates.forEach((date, index) => {
    if (!date) return;
    known.set(dayKey(date), index);
    lastDate = date;
    lastIndex = index;
  });
  if (known.size === 0 || !lastDate) return null;
  const son: Date = lastDate;
  const sonIndex = lastIndex;
  // `seasonsBack` kac sezon geriye bakilacagini soyler; `seasonal_mean` gibi
  // birden fazla cevrimi ortalayan modeller icin gerekli.
  return (targetIndex: number, seasonsBack = 1): number | null => {
    const hedef = targetIndex < valueDates.length
      ? valueDates[targetIndex]
      : stepForward(son, stepDays, targetIndex - sonIndex);
    if (!hedef) return null;
    const geri = stepForward(hedef, stepDays, -seasonLength * seasonsBack);
    const bulunan = known.get(dayKey(geri));
    return bulunan === undefined ? null : bulunan;
  };
}

/**
 * "Bir sezon geri" indeksini verir. Once TAKVIM hizali arar; o tarih seride
 * yoksa (ya da tarih bilgisi hic yoksa) eski POZISYON mantigina duser.
 * Uydurma deger uretmez.
 */
function mevsimGeriIndeks(
  history: number[],
  stepsAhead: number,
  seasonLength: number,
  seasonAt: ((targetIndex: number, seasonsBack?: number) => number | null) | null
): number {
  if (seasonAt) {
    const hedefIndeks = history.length + stepsAhead - 1;
    const bulunan = seasonAt(hedefIndeks);
    if (bulunan !== null && bulunan < history.length) return bulunan;
  }
  const offset = ((stepsAhead - 1) % seasonLength) + 1;
  return history.length - seasonLength + (offset - 1);
}

/**
 * HARMAN (model ortalamasi) adayi.
 *
 * Tahmin yazinindaki en tutarli tek iyilestirme model KOMBINASYONUDUR:
 * farkli modellerin hatalari tam ortusmedigi icin ortalamalari tek tek
 * hepsinden daha kararli olma egilimindedir.
 *
 * Python motorunda bu aday zaten var ve `benchmarks/README.md`deki oracle
 * olcumu onun asil is goren mekanizma oldugunu soyluyor: "sentetik veride
 * motor zaten tek adaylarin en iyisini geciyor (HARMAN sayesinde), gercek
 * veride kusursuz secim bile MASE 0.672'de kaliyor — kalan hata secimde
 * degil, adaylarin kendisinde." Yedek motorda bu aday yoktu.
 *
 * IDDIA DEGIL ADAY: harman da herkesle ayni dogrulama protokolunde yarisir;
 * kazanip kazanmadigina dogrulama karar verir. Yardim etmedigi seride
 * kendiliginden elenir.
 *
 * OLCULDU — cok baslangicli, iki ufukta ayri ayri (dosya basina 50-180
 * karsilastirma noktasi):
 *
 *   UFUK 12 (roll12MASE, 139-180 nokta/dosya) — 6 iyi / 2 kotu:
 *     tr-01              1.266 -> 1.109  (%-12.4)
 *     15-bike-sharing    1.187 -> 1.121  (%-5.6)
 *     16-seoul-bike      1.658 -> 1.620  (%-2.3)
 *     tr-05              3.021 -> 2.980  (%-1.4)
 *     07-facebook-live   0.692 -> 0.683  (%-1.3)
 *     21-istanbul        0.872 -> 0.868  (%-0.5)
 *     tr-02              0.723 -> 0.755  (%+4.4)   <- kotulesme
 *     mh-01 muhasebe     0.828 -> 0.851  (%+2.8)   <- kotulesme
 *     01-online-retail, tr-03: degismedi
 *   Referans korpusta ufuk-12'de tabani gecen 3/6 -> 4/6.
 *
 *   UFUK 3 (rollMASE, 50-60 nokta/dosya) — 2 iyi / 5 kotu, net %+0.6:
 *     tr-02 0.991 -> 0.905, mh-01 0.701 -> 0.679 (iyi)
 *     07-fb 1.033 -> 1.079, tr-03 0.623 -> 0.641, 16-seoul 1.336 -> 1.373,
 *     tr-05 2.552 -> 2.585, 21-istanbul 1.049 -> 1.056 (kotu)
 *
 * KARAR: gonderildi. Kisa ufuktaki fark yonsuz ve buyuklugu gurultu
 * mertebesinde (%0.6 net, dosya basina +-3%); uzun ufuktaki kazanc tutarli
 * ve buyuk. Bu ayrisma mekanizmanin kendisiyle uyumludur: harmanin faydasi
 * hangi modelin dogru oldugunu BILEMEMEKTEN gelir ve o belirsizlik ufukla
 * buyur. Kisa ufukta tek bir model cogu zaman acikca en iyisidir.
 *
 * NE OLCULMEDI: agirlikli harman (esit agirlik yerine performansa gore).
 * Denenmedi; buradaki sayilar onunla kiyas DEGILDIR.
 *
 * UYELIK KURALI (Python tarafindan olculerek turetildi, v8.0): kosulsuz
 * harman motorun ZAYIF oldugu ailelerde belirgin yardim ediyor ama GUCLU
 * oldugu ailelerde suluyordu (`monthly_trend` 0.108 -> 0.114,
 * `daily_weekend_retail` 0.915 -> 1.108). Teori de bunu soyler: harmanin
 * faydasi hangi modelin dogru oldugunu BILEMEMEKTEN gelir. Bir aday acik ara
 * daha iyiyse zayif adaylari ona karistirmak yalnizca bozar. Bu yuzden
 * kazanandan belirgin sekilde kotu olan aday harmana hic girmez.
 */
export const COMBINATION_SIZE = 3;
export const COMBINATION_TOLERANCE = 0.10;

export function buildCombinationModel(
  ranked: Evaluation[],
  size: number = COMBINATION_SIZE,
  tolerance: number = COMBINATION_TOLERANCE
): ForecastModel | null {
  if (ranked.length < 2) return null;
  const bestScore = ranked[0].rmse;
  const members = ranked
    .slice(0, size)
    .filter((evaluation) => bestScore <= 1e-12 || (evaluation.rmse - bestScore) / Math.abs(bestScore) <= tolerance)
    // Kendisi harman olan aday uye alinmaz; ic ice harman agirliklari sessizce
    // carpitir ve hangi modelin ne kadar katkida bulundugu okunamaz hale gelir.
    .map((evaluation) => evaluation.model)
    .filter((model) => model.key !== 'combination');
  if (members.length < 2) return null;
  return {
    key: 'combination',
    label: `Harman (${members.map((member) => member.label).join(' + ')})`,
    description: `Combination of ${members.map((member) => member.key).join(', ')}`,
    // Harman ancak BUTUN uyeleri kurulabildigi gecmiste degerlendirilebilir.
    minHistory: Math.max(...members.map((member) => member.minHistory)),
    predictNext: (history, stepsAhead) => {
      let total = 0;
      for (const member of members) total += member.predictNext(history, stepsAhead);
      return total / members.length;
    }
  };
}

function buildModels(train: number[], seasonLength: number | null, seasonAt: ((targetIndex: number, seasonsBack?: number) => number | null) | null = null): ForecastModel[] {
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
    /**
     * REDDEDILDI — SONUMLU KAYMA (`damped_drift`).
     *
     * Hipotez: mevcut `drift` iki yerde kirilgan. Egimi (son - ilk) / (n-1)
     * ile aliyor (tek bir uc deger egimi belirleyebilir) ve o egimi ufuk
     * boyunca sonsuza kadar dogrusal uzatiyor. Python'daki `damped_drift`
     * ikisini birden duzeltiyor: egim son 31 farkin MEDYANI, uzatma her adimda
     * phi^(adim-1) kadar sonumlu (phi = 0.90). Python bunu kucuk serilerde
     * seciyor.
     *
     * TS'e birebir tasinip olculdu. Sonumlemenin ASIL iddiasi uzun ufukta
     * kacmayi engellemekti; orada tam tersi cikti.
     *
     *   UFUK 12 (roll12MASE, 139-180 nokta/dosya):
     *     15-bike-sharing  1.134 -> 1.166  (%+2.8)
     *     tr-01            1.185 -> 1.211  (%+2.2)
     *     tr-02            0.755 -> 0.761  (%+0.8)
     *     mh-01 muhasebe   0.846 -> 0.853  (%+0.8)
     *     16-seoul-bike    1.685 -> 1.681  (%-0.2)
     *     21-istanbul      0.908 -> 0.907  (%-0.1)
     *     01-retail, 07-fb, tr-03, tr-05: degismedi
     *
     *   UFUK 3 (rollMASE): basabas — 21-istanbul 1.043 -> 1.007 disinda butun
     *   degisimler %1.2'nin altinda ve yonsuz.
     *
     * Uzun ufukta 4 kotu / 2 ihmal edilir iyi. GERI ALINDI.
     *
     * NE OGRENILDI: `drift` modelinin sinirsiz uzatmasi, en azindan ufuk 12'ye
     * kadar, varsaydigim basarisizlik bicimi DEGIL. Motor zaten uzun ufukta
     * kayma modelini nadiren seciyor; sonumleme cogunlukla harmanin icine
     * girip iyi bir uyeyi seyreltiyor.
     */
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

  /**
   * REDDEDILDI — LOG UZAYI (CARPIMSAL) VARYANTLARI.
   *
   * Hipotez: ciro/talep serilerinin buyumesi cogu zaman carpimsaldir; ayni
   * modelleri `log1p` uzayinda kosup `expm1` ile geri donmek onlari carpimsal
   * hale getirir. Python motorunda bu varyantlar var ve 71 serilik referans
   * korpusta secilen modellerin 17'si log varyanti (`calendar_harmonic_log` 6,
   * `ses_log` 4, `huber_trend_log` 3, `seasonal_mean_log` 2,
   * `linear_trend_log` 2). Guclu bir gerekce vardi.
   *
   * TS motorunda uygulanip olculdu (cok baslangicli rollMASE, ufuk 3):
   *     15-bike-sharing   1.238 -> 1.397  (%+12.8)  <-- buyuk kayip
   *     16-seoul-bike     1.373 -> 1.576  (%+14.8)  <-- buyuk kayip
   *     21-istanbul       1.056 -> 1.078  (%+2.1)
   *     tr-02             0.905 -> 0.909  (%+0.4)
   *     tr-01             1.090 -> 1.057  (%-3.0)
   *     07-facebook-live  1.079 -> 1.053  (%-2.4)
   *     tr-03             0.641 -> 0.627  (%-2.2)
   *     tr-05             2.585 -> 2.565  (%-0.8)
   *     01-online-retail, mh-01: degismedi
   *   Referans korpusta ufuk-12'de tabani gecen 4/6 -> 3/6 (mansette geriye).
   *
   * Dort kucuk kazanc, iki buyuk kayip. GERI ALINDI.
   *
   * MUHTEMEL SEBEP (olculmedi, hipotez): log uzayi yuksek degerleri sikistirir,
   * dusuk degerleri acar. Iki buyuk kayip da bisiklet paylasim serisi — kis ve
   * gece degerleri sifira cok yakin. Orada `log1p` dusuk degerlerdeki hatayi
   * asiri agirliklandiriyor, oysa MASE ORIJINAL olcekte hesaplaniyor: model
   * olculenden baska bir seyi optimize etmis oluyor.
   *
   * Python'da ise kazanmasinin sebebi muhtemelen havuzun cok daha zengin
   * olmasi — orada log varyanti yalnizca gercekten carpimsal serilerde
   * seciliyor, yanindaki 15+ alternatif yuzunden. TS'in sade havuzunda ayni
   * eleme gucu yok.
   *
   * TEKRAR DENENECEKSE: once havuzu zenginlestir, sonra log varyantini ekle;
   * tersi sirada olcum bu sonucu verdi.
   */

  if (seasonLength && train.length >= seasonLength * 2) {
    models.push({
      key: 'seasonal_naive',
      label: `Mevsimsel naive (${seasonLength} dönem)`,
      description: `Seasonal naive with period ${seasonLength}`,
      minHistory: seasonLength,
      predictNext: (history, stepsAhead) => {
        const index = mevsimGeriIndeks(history, stepsAhead, seasonLength, seasonAt);
        return history[index] ?? history[history.length - 1] ?? 0;
      }
    });

    /**
     * MEVSIMSEL ORTALAMA — ayni takvim konumunun BUTUN gecmis cevrimlerdeki
     * ortalamasi.
     *
     * `seasonal_naive` yalnizca SON cevrime bakar; tek bir kotu hafta butun
     * tahmini belirler. Ortalama, ayni konumun tekrar eden bilesenini o
     * cevrime ozgu gurultuden ayirir.
     *
     * Python motorunda bu aday var ve 71 serilik referans korpusta 6 kez
     * seciliyor (`seasonal_mean` 4, `seasonal_mean_log` 2); yedek motorda yoktu.
     *
     * Takvim hizali: geri bakis dizi pozisyonuyla degil TARIHLE yapilir, bu
     * yuzden eksik gunlu serilerde de dogru konuma bakar. Bir cevrim seride
     * yoksa o cevrim ortalamaya KATILMAZ; uydurma deger uretilmez.
     *
     * OLCULDU — cok baslangicli rollMASE (ufuk 3, dosya basina 50-60 nokta),
     * 7 iyi / 2 kotu / 1 ayni:
     *     01-online-retail  0.880 -> 0.785  (%-10.8)
     *     tr-05             2.585 -> 2.466  (%-4.6)
     *     tr-01             1.090 -> 1.061  (%-2.7)
     *     16-seoul-bike     1.373 -> 1.347  (%-1.9)
     *     tr-03             0.641 -> 0.630  (%-1.7)
     *     21-istanbul       1.056 -> 1.043  (%-1.2)
     *     15-bike-sharing   1.238 -> 1.226  (%-1.0)
     *     tr-02             0.905 -> 0.905  (ayni)
     *     07-facebook-live  1.079 -> 1.138  (%+5.5)  <- kotulesme
     *     mh-01 muhasebe    0.679 -> 0.726  (%+6.9)  <- kotulesme
     *   Referans korpusta ufuk-12'de tabani gecen 4/6 -> 5/6.
     *   Hedef kolon isabeti 10/10 (degismedi).
     *
     * Iki kotulesme de gecmisi kisa ya da cok duzensiz seriler: az cevrim
     * ortalandiginda gurultu azalmiyor, yalnizca son cevrimin bilgisi
     * seyreliyor. `minHistory = seasonLength * 2` bunun en ucunu eliyor ama
     * tamamini degil; harman zaten bu durumda tek model secmeyi tercih ediyor.
     *
     * NE OLCULMEDI: agirlikli mevsimsel ortalama (yakin cevrimlere daha cok
     * agirlik). Denenmedi; buradaki sayilar onunla kiyas DEGILDIR.
     */
    models.push({
      key: 'seasonal_mean',
      label: `Mevsimsel ortalama (${seasonLength} dönem)`,
      description: `Seasonal mean with period ${seasonLength}`,
      minHistory: seasonLength * 2,
      predictNext: (history, stepsAhead) => {
        const degerler: number[] = [];
        const enCokCevrim = Math.floor(history.length / seasonLength);
        for (let cevrim = 1; cevrim <= enCokCevrim; cevrim += 1) {
          const indeks = seasonAt
            ? seasonAt(history.length + stepsAhead - 1, cevrim)
            : history.length - seasonLength * cevrim + ((stepsAhead - 1) % seasonLength);
          if (indeks === null || indeks < 0 || indeks >= history.length) continue;
          const deger = history[indeks];
          if (Number.isFinite(deger)) degerler.push(deger);
        }
        if (degerler.length === 0) return history[history.length - 1] ?? 0;
        return degerler.reduce((sum, value) => sum + value, 0) / degerler.length;
      }
    });

    /**
     * ARANAN BOSLUK: mevsimsellik VE seviye degisimi ayni anda.
     *
     * Havuzda bu ikisi birbirini disliyordu: `seasonal_naive` mevsimi gorur ama
     * seviye kaymasini tasimaz (bir yil oncekini aynen tekrarlar);
     * `linear_trend`/`moving_average` seviyeyi tasir ama mevsimi duzler.
     * Ikisinin birden gerektigi seri tipiktir: yillik mevsimselligi olan ve
     * ayni zamanda buyuyen/kuculen aylik is verisi.
     *
     * Model, Hyndman'in "seasonal naive with drift" formulasyonudur; yeni bir
     * sey icat edilmiyor. Kayma TUM gecmisten kestirilir: ilk sezonun sonundan
     * bugune, donem basina ortalama degisim.
     *
     * OLCULDU — iki korpusta, uc durum karsilastirildi.
     * (`scripts/holdout-real-datasets.ts`, urun yolu MASE / ufuk-12 MASE)
     *
     *   tr-06-deniz-iskele-yolcu-2021-2024 (48 aylik nokta, yillik mevsimsellik
     *   + COVID sonrasi toparlanma) — degisikligin hedefi:
     *     model yok            MASE 2.717  (sapma %-45.1, model: hareketli ort.)
     *     REDDEDILEN varyant   MASE 0.953  (sapma %+15.8)
     *     kabul edilen         MASE 0.700  (sapma %+11.6)
     *
     *   01-online-retail (305 gunluk nokta, m=7) — regresyon nobetcisi:
     *     model yok            MASE 0.212  (ufuk12 1.075, seasonal_naive)
     *     REDDEDILEN varyant   MASE 0.555  (ufuk12 1.254, seasonal_drift) <-- GERILEME
     *     kabul edilen         MASE 0.198  (ufuk12 1.075, seasonal_naive)
     *
     * REDDEDILEN HIPOTEZ: kaymayi SON IKI SEZONDAN kestirmek
     * (`(ortalama(son m) - ortalama(onceki m)) / m`). Aylik veride makuldu ama
     * gunluk veride m=7 demek kaymayi 14 noktadan kestirmek demek; o fark
     * gurultudur ve `stepsAhead` ile carpilinca buyur. `01-online-retail`
     * MASE'sini 0.212'den 0.555'e cikardi. Tum gecmisten kestirim bu
     * dengesizligi tasimıyor.
     *
     * KABUL EDILENIN BEDELI (gizlenmiyor): `tr-01-gunluk-arac-sayimi-2023`
     * ufuk-12 MASE'si 0.793'ten 0.810'a ciktı — bu dosyada seasonal_drift
     * seasonal_naive'i secimde geciyor ama nihai testte %2 daha kotu.
     * `tr-05` 4.190 -> 4.198 ve `16-seoul-bike` 0.746 -> 0.747 olcum gurultusu
     * mertebesinde. Iki korpusun ozet sayilari degismedi (referans 6/21 ve 4/6;
     * ufuk-12 3/6). Kazanc tek bir dosyada ama buyuk (MASE 2.717 -> 0.700);
     * bedel uc dosyada ve kucuk.
     *
     * NE OLCULMEDI: Holt-Winters gibi carpimsal/duzeltmeli mevsimsel modeller.
     * Bu havuza girmedi; buradaki sayilar onlarla kiyas DEGILDIR.
     */
    models.push({
      key: 'seasonal_drift',
      label: `Mevsimsel naive + seviye kayması (${seasonLength} dönem)`,
      description: `Seasonal naive with drift, period ${seasonLength}`,
      minHistory: seasonLength * 2,
      predictNext: (history, stepsAhead) => {
        const taban = history[mevsimGeriIndeks(history, stepsAhead, seasonLength, seasonAt)] ?? history[history.length - 1] ?? 0;
        if (history.length < seasonLength * 2) return taban;
        // Kayma TUM gecmisten kestirilir (Hyndman'in "seasonal naive with
        // drift" formulasyonu): ilk sezonun sonundan bugune donem basina
        // ortalama degisim.
        const kayma = (history[history.length - 1] - history[seasonLength - 1]) / (history.length - seasonLength);
        return taban + kayma * stepsAhead;
      }
    });
  }

  return models;
}

export interface Evaluation {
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

const MIN_CV_TRAIN = 4;
/**
 * REDDEDILDI — MODEL SECIMININ KANIT PENCERESINI BUYUTMEK (iki varyant).
 *
 * TESHIS (dogru ve hala gecerli): model secimi `MAX_CV_FOLDS` (5) x
 * `foldTestSize` (2) = 10 noktaya bakiyor ve bu sayi serinin uzunlugundan
 * BAGIMSIZ. 7 gunluk dongusu olan bir seride 10 nokta, haftalik oruntuyu
 * gormeden bir kazanan ilan eder.
 *
 * Olculdu — `data/tr-elektrik-gunluk` (1.704 gunluk gercek TR elektrik
 * tuketimi, 62 origin): secilen modeller seasonal_naive 15, seasonal_drift 13,
 * combination 13, naive 11, exponential_smoothing 8, seasonal_mean 2. Yani
 * neredeyse her ucuncu origin'de haftalik oruntuyu YOK SAYAN bir model
 * kazaniyor. Motor MASE 0.819 iken saf `seasonal_naive` 0.629 — secim,
 * elindeki en iyi adaydan %23 kotu bir cikti uretiyor.
 *
 * VARYANT 1 — kat SAYISINI sezona gore buyut (en az 2 sezonu kapsa).
 *   TR elektrik MASE 0.819 -> 0.840 (KOTULESTI). Secim yine dagilik kaldi
 *   (naive 13, exponential_smoothing 9). Kat sayisini artirmak her kati yine
 *   2 noktada biraktigi icin mekanizmayi yanlis yerden zorluyor.
 *
 * VARYANT 2 — kat PENCERESINI sezon kadar uzat (`foldTestSize = seasonLength`).
 *   Ayni sayida yeniden uydurma, kat basina daha cok nokta; teshise daha
 *   uygun ve daha ucuz. TR elektrikte 0.819 -> 0.792 ve ana korpusta
 *   rollMASE dortte bes iyilesti:
 *     01-online-retail 0.785 -> 0.778   07-facebook-live 1.138 -> 1.107
 *     15-bike-sharing  1.226 -> 1.058   16-seoul-bike    1.347 -> 1.277
 *     21-istanbul      1.043 -> 1.076
 *   AMA URUN YOLU COKTU — kullanicinin ekranda gordugu tahmin:
 *     21-istanbul MASE 0.280 -> 5.739   12-garment 0.037 -> 1.221
 *     tabani gecen (ufuk 3) 4/6 -> 2/6, ufuk 12 5/6 -> 4/6
 *   Ortalama iyilesiyor diye ekrandaki tahmini yirmi kat bozmak kabul
 *   edilemez. GERI ALINDI.
 *
 * BIR SONRAKI KISIYE: teshis dogru, cozum yanlisti. Kanit penceresini
 * buyutmek secimi kararli yapmiyor; muhtemelen sorun siralama OLCUTUNDE
 * (`rmse` ile siralaniyor) ya da adaylarin birbirine cok yakin skor uretip
 * kucuk farklarla yer degistirmesinde. Denenmemis yon: mevsimsellik saptanan
 * seride mevsimsiz adaylari elemek yerine, adaylari HARMANLAMAK (mevcut
 * `combination`) ve harmanin agirligini kanit gucune baglamak.
 */
/**
 * MODEL SECIMI KUSURLU — TESHIS KESIN, COZUM BULUNAMADI (2026-09-01).
 *
 * BULGU: Motor, ELINDEKI EN IYI ADAYDAN %30 KOTU cikti uretiyor.
 *
 * Olculdu — `data/tr-elektrik-gunluk` (1.704 gunluk gercek TR elektrik
 * tuketimi, guclu haftalik mevsimsellik). Adaylar TEK TEK SABIT tutulup
 * olculdugunde (t-1 taban, cok baslangicli):
 *
 *     seasonal_drift        0.628      naive                 1.000
 *     seasonal_naive        0.629      drift                 1.000
 *     moving_average        0.934      linear_trend          1.347
 *     exponential_smoothing 0.993      seasonal_mean         1.349
 *
 * Motorun uyarlamali secimi: 0.819. Yani 0.628'lik IKI model elindeyken,
 * origin'ler arasinda gidip gelerek %30 daha kotu bir sonuc uretiyor.
 * 62 origin boyunca sectikleri: seasonal_naive 15, seasonal_drift 13,
 * combination 13, naive 11, exponential_smoothing 8, seasonal_mean 2 —
 * neredeyse her ucuncu origin'de haftalik oruntuyu YOK SAYAN bir model.
 *
 * Yakin sebep: secim 9 adayi `MAX_CV_FOLDS` (5) x `foldTestSize` (2) = 10
 * noktada `rmse` ile siraliyor ve bu sayi serinin uzunlugundan bagimsiz.
 *
 * DORT COZUM DENENDI, DORDU DE OLCUMDE DUSTU:
 *
 *  1. Kat SAYISINI sezona gore buyut (>= 2 sezon).
 *     TR elektrik 0.819 -> 0.840. Secim yine dagilik. Kat sayisi artsa da her
 *     kat 2 noktada kaldigi icin mekanizmanin yanlis yerine baski yapiyor.
 *
 *  2. Kat PENCERESINI sezon kadar uzat (`foldTestSize = seasonLength`).
 *     Ana korpusta rollMASE dortte iyilesti (0.785->0.778, 1.138->1.107,
 *     1.226->1.058, 1.347->1.277) AMA urun yolu coktu: 21-istanbul 0.280 ->
 *     5.739, 12-garment 0.037 -> 1.221, tabani gecen 4/6 -> 2/6.
 *
 *  3. Mevsimsellik saptandiysa mevsimsiz adaylari ELE.
 *     TR elektrik 1.049 -> 0.796 (buyuk kazanc) ama 07-facebook-live
 *     1.138 -> 1.453 ve 16-seoul-bike 1.347 -> 1.783. "Sezon saptandi"
 *     ile "sezon baskin" ayni sey degil; zayif mevsimsellikte zarar veriyor.
 *
 *  4. Secimi BUTUN gelistirme penceresinde yap (10 nokta yerine hepsi).
 *     Ana korpusta BESI DE iyilesti (0.785->0.757, 1.138->1.020, 1.226->1.167,
 *     1.347->1.298, 1.043->0.958) ama TR ELEKTRIK 1.049 -> 1.479'a cikti ve
 *     mevsimsiz `exponential_smoothing` secildi. Daha cok kanit yardim
 *     etmiyorsa sorun kanit MIKTARINDA degil.
 *
 *  5. Secimi kullanilacak ufukta yap (`foldTestSize = periods`).
 *     Neredeyse her yerde kotu: TR elektrik 1.049 -> 1.348, ana korpusta uc
 *     seri geriledi, ufuk-12 tabani gecen 5/6 -> 3/6.
 *
 * ORTAK DESEN — ve asil bulgu bu: HER varyant bir korpusu duzeltip digerini
 * bozuyor. Bu, seciciyi daha iyi ayarlama sorunu degil; seciciye verilen
 * kanitin, serileri birbirinden AYIRT ETMEYE yetmedigini gosteriyor.
 *
 * DENENMEMIS YON: secmeyi tamamen birakip her zaman harmanlamak. Bir kez
 * denendi ama degisiklik devreye GIRMEDI (kazanani dizi sirasi degil,
 * asagidaki "ufkun tamaminda aralik icinde kalan ilk model" kurali belirliyor),
 * dolayisiyla test edilmis SAYILMAZ. Bunu deneyecek kisi kazanan secme
 * noktasini degistirmeli.
 *
 * URUNE ETKISI: bu kusur gunluk, guclu haftalik mevsimselligi olan serilerde
 * belirgin. Aylik toplulastirilmis muhasebe serilerinde haftanin gunu etkisi
 * zaten kayboldugu icin etkisi kucuktur. Hedef musterinin hangi cozunurlukte
 * tahmin istedigi, bu isin onceligini belirler.
 */
const MAX_CV_FOLDS = 5;

/**
 * Model SEÇİMİ için birden çok rolling-origin katı (fold) üretir.
 *
 * Ölçüldü: tek bir sabit bölme, küçük bir test penceresinde SANS ESERİ bir
 * modeli kazanan seçebiliyordu — saf gürültülü, gerçek örüntüsü olmayan bir
 * seride bile bazen bir aday o TEK pencerede rakiplerini geçip yüksek bir
 * "güven" bildiriyordu. Birden çok pencerede ortalanan bir seçim bu şansı
 * azaltır. Nihai raporlanan mae/rmse/smape/r2 buradan DEĞİL, hâlâ hiç
 * dokunulmamış tek bir son test penceresinden gelir (bkz. `buildValidatedForecast`).
 */
function buildFoldOrigins(developmentLength: number, foldTestSize: number, maxFolds: number): number[] {
  const minTrain = Math.max(MIN_CV_TRAIN, foldTestSize);
  const latestOrigin = developmentLength - foldTestSize;
  if (latestOrigin < minTrain) return [];

  const origins: number[] = [];
  let origin = minTrain;
  const step = Math.max(1, foldTestSize);
  while (origin <= latestOrigin) {
    origins.push(origin);
    origin += step;
  }
  if (origins.length === 0) return [];
  if (origins[origins.length - 1] !== latestOrigin) origins.push(latestOrigin);
  if (origins.length <= maxFolds) return origins;

  const picked: number[] = [];
  for (let index = 0; index < maxFolds; index += 1) {
    const position = Math.round((index * (origins.length - 1)) / (maxFolds - 1));
    picked.push(origins[position]);
  }
  return Array.from(new Set(picked)).sort((left, right) => left - right);
}

/** Bir modelin birden çok kat üzerindeki hatalarını TEK bir havuzda toplar. */
function evaluatePooled(model: ForecastModel, development: number[], origins: number[], foldTestSize: number): Evaluation | null {
  if (development.length < model.minHistory) return null;
  const residuals: number[] = [];
  let absoluteSum = 0;
  let squaredSum = 0;
  let symmetricSum = 0;
  let count = 0;

  for (const origin of origins) {
    const foldTrain = development.slice(0, origin);
    const foldTest = development.slice(origin, origin + foldTestSize);
    if (foldTrain.length < model.minHistory || foldTest.length === 0) continue;
    const history = [...foldTrain];
    for (const actual of foldTest) {
      const predicted = model.predictNext(history, 1);
      if (!Number.isFinite(predicted)) return null;
      const error = actual - predicted;
      residuals.push(error);
      absoluteSum += Math.abs(error);
      squaredSum += error ** 2;
      const scale = (Math.abs(actual) + Math.abs(predicted)) / 2;
      symmetricSum += scale === 0 ? 0 : Math.abs(error) / scale;
      history.push(actual);
      count += 1;
    }
  }
  if (count === 0) return null;

  return {
    model,
    mae: round(absoluteSum / count),
    rmse: round(Math.sqrt(squaredSum / count)),
    smape: round((symmetricSum / count) * 100, 1),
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

/** Ay/yil eklerken takvim tasmasini onler: 31 Ocak + 1 ay = 28/29 Subat, 2 Mart degil. */
function addMonthsClamped(base: Date, months: number): Date {
  const gun = base.getDate();
  const hedef = new Date(base.getFullYear(), base.getMonth() + months, 1);
  const ayinSonGunu = new Date(hedef.getFullYear(), hedef.getMonth() + 1, 0).getDate();
  hedef.setDate(Math.min(gun, ayinSonGunu));
  return hedef;
}

/**
 * Tahmin noktalarinin etiketi GECMIS SERININ etiketiyle ayni bicimde olmalidir.
 *
 * Burada aylik adimli seriler `2025-01`, yillik adimlilar `2025` doneruyordu;
 * oysa `pipeline.ts` gecmis seriyi her zaman `formatDateOnly` ile, yani
 * `2024-12-01` bicminde uretir. Ayni serinin gecmisi ve tahmini iki farkli
 * bicimde etiketleniyordu ve etiketle birlestiren her tuketici (grafik, tablo,
 * tutma testi) esleme kuramiyordu.
 *
 * Olculdu — `data/external-forecast-holdout/tr-06-deniz-iskele-yolcu-2021-2024.csv`
 * (IBB deniz iskeleleri, 2021-2024, 48 aylik nokta):
 *   gecmisin son uc etiketi : 2024-10-01, 2024-11-01, 2024-12-01
 *   tahminin etiketleri     : 2025-01, 2025-02, 2025-03
 * Tutma testi bu dosyada `etiket_eslesmedi` deyip hic olcum uretemiyordu.
 *
 * Kusur yeni degil, gizliydi: referans korpusta aylik adimli seri yoktu, bu
 * yuzden hicbir olcum onu gostermemisti. Yil/ay kolonlarindan eksen kurulunca
 * (`pickCompositeDateAxis`) aylik seri ilk kez olusabildi ve kusur gorunur oldu.
 */
function futureLabel(lastDate: Date | undefined, stepDays: number | null, stepsAhead: number, fallbackIndex: number): string {
  if (!lastDate || !stepDays) return `Gelecek Dönem ${fallbackIndex}`;
  let next = new Date(lastDate.getTime());

  if (stepDays >= 28 && stepDays <= 31) {
    next = addMonthsClamped(next, stepsAhead);
  } else if (stepDays >= 360 && stepDays <= 370) {
    next = addMonthsClamped(next, 12 * stepsAhead);
  } else {
    next.setDate(next.getDate() + stepDays * stepsAhead);
  }
  return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
}

/**
 * Kalite notu = doğruluk çarpanı × güven çarpanı.
 *
 * Bu, Python servis motorundaki `_quality_score` ile AYNI formül ve AYNI
 * sabitlerdir. Kasıtlı: iki motorun model havuzu farklı olabilir (yedek motor
 * bilinçli olarak daha sadedir) ama bir kullanıcı aynı veride birinden
 * "yüksek güven", diğerinden "düşük güven" görmemelidir.
 *
 * Eskiden burada iki sert tavan vardı: `skillScore <= 0 || r2 <= 0` ise not
 * doğrudan `low`, güven 0.4'e çakılıyordu. Servis motorunda ölçüldü
 * (`ml-service/benchmarks/`): bu tavanlar skorların yarısını iki değere
 * yığıyor ve neredeyse özdeş iki seriyi tavanın iki yanına düşürüp birine
 * "low" birine "high" verdiriyordu.
 *
 * R² ayrıca kısa tahmin pencerelerinde güvenilmezdir: referansı pencerenin
 * kendi ortalaması olduğu için, düz bir pencerede gerçek hata sıfıra yakınken
 * bile negatife düşer. Artık notu belirlemez; raporlanır ve gerektiğinde ayrı
 * bir uyarı üretir.
 *
 * Eski yorumdaki endişe — "düzleştirici, saf gürültüde naive'i RMSE'de her
 * zaman geçer, o yüzden skill tek başına yetmez" — geçerlidir ve karşılıksız
 * kalmadı: doğruluk çarpanı sMAPE'ye bakar, dolayısıyla gürültülü bir seride
 * skill pozitif olsa bile hata payı büyük olduğu için not yükselemez.
 */

/** Tipik hatası bu yüzdede olan bir tahmin, doğruluk çarpanının ~yarısına oturur. */
const ACCURACY_HALF_POINT_PERCENT = 35;
const ACCURACY_SHARPNESS = 1.6;

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function accuracyFactor(smape: number): number {
  const normalized = Math.max(0, smape) / ACCURACY_HALF_POINT_PERCENT;
  return 1 / (1 + Math.pow(normalized, ACCURACY_SHARPNESS));
}

/**
 * Ölçülen doğruluğun geleceğe taşınacağına ne kadar güveniyoruz?
 *
 * `skillScore` burada RMSE tabanlıdır (`1 - rmse/naive_rmse`); servis motoru
 * MAE oranı kullanır. Oran `1 - skillScore` olarak türetilir: yön ve ölçek
 * uyumludur, yalnız norm farklıdır.
 */
function trustFactor(
  skillScore: number,
  meanRatio: number | null,
  trainRows: number,
  testRows: number,
  selectedIsBaseline: boolean
): number {
  // İKİ referans taban çizgisinin kötü olanı belirleyicidir.
  //
  // "Son değeri tekrarla" tek başına yeterli bir taban DEĞİLDİR: durağan bir
  // seride herhangi bir düzleştirici onu matematiksel olarak geçer, çünkü
  // düzleştirme tahminin kendi varyansını azaltır. Ölçüldü (servis motoru,
  // 1000 ± 100 saf gürültü): model naive'i %22 geçiyor ve sMAPE %4.7 çıkıyor —
  // yani hem beceri hem doğruluk göstergesi "iyi" diyor, oysa seride sinyal yok.
  //
  // "Eğitim ortalamasını tekrarla" bu boşluğu kapatır: durağan bir seride
  // ortalama zaten optimal tahmindir, dolayısıyla onu geçemeyen model sinyal
  // bulmamıştır. Trendli seride ise ortalama çok kötüdür ve gerçek bir model onu
  // rahatça geçer — bu taban yalnız sinyalsizliği cezalandırır.
  const naiveRatio = 1 - skillScore;
  const ratios = [naiveRatio, meanRatio].filter(
    (value): value is number => value !== null && Number.isFinite(value)
  );
  const effectiveRatio = ratios.length ? Math.max(...ratios) : naiveRatio;
  // Kazanan modelin taban çizgisinin KENDİSİ olması naive oranını tanımı gereği
  // 1.0 yapar ve bilgi taşımaz; ortalama oranı hâlâ bilgi taşır.
  const skillTrust = selectedIsBaseline && meanRatio === null
    ? 1
    : clamp(1.15 - 0.3 * (selectedIsBaseline ? (meanRatio ?? 1) : effectiveRatio), 0.4, 1);
  const depthTrust = 0.6 + 0.25 * Math.min(1, trainRows / 60) + 0.15 * Math.min(1, testRows / 20);
  return skillTrust * depthTrust;
}

/**
 * Doğrulama penceresinde HİÇBİR ŞEY olmadıysa metrikler bilgi taşımaz.
 *
 * Servis motorunda ölçüldü: 52 haftada toplam 1 adet satan bir üründe test
 * penceresi tamamen sıfır olduğu için sMAPE 0.0 çıkıyor ve tahmin "kusursuz"
 * görünüyordu. Sıfır hata orada modelin iyi olduğunun değil, ölçülecek bir şey
 * bulunmadığının kanıtıdır.
 *
 * Yüksek seviyede sabit seriler (sürekli 500 satan bir ürün) bu kapıya
 * takılmaz: pencere düzdür ama seviye ihmal edilebilir değildir.
 */
function validationIsUninformative(testValues: number[], trainValues: number[]): boolean {
  if (testValues.length === 0) return true;
  const scale = trainValues.length
    ? trainValues.reduce((sum, value) => sum + Math.abs(value), 0) / trainValues.length
    : 0;
  const spread = Math.max(...testValues) - Math.min(...testValues);
  const level = testValues.reduce((sum, value) => sum + Math.abs(value), 0) / testValues.length;
  return spread <= Math.max(1e-12, scale * 0.01) && level <= Math.max(1e-12, scale * 0.05);
}

/**
 * MASE = MAE / ortalama|y[t] - y[t-gecikme]|
 *
 * Servis motorundaki `_mase_scale_errors` + `_score` ikilisinin birebir
 * karsiligi: olcek gecmisin kendi naive hatasidir, gecikme mevsimsel uzunluk
 * (yoksa 1). Tanim iki motorda ayni olmazsa kapinin kendisi ayrisma uretir.
 */
export function maseAgainstNaiveScale(history: number[], mae: number, lag: number | null): number | null {
  const effectiveLag = Math.max(1, Math.trunc(lag ?? 1));
  if (history.length <= effectiveLag) return null;
  let toplam = 0;
  let adet = 0;
  for (let index = effectiveLag; index < history.length; index += 1) {
    const diff = history[index] - history[index - effectiveLag];
    if (Number.isFinite(diff)) { toplam += Math.abs(diff); adet += 1; }
  }
  if (adet === 0) return null;
  const denominator = toplam / adet;
  return denominator > 1e-12 ? mae / denominator : null;
}

/**
 * Surekli skoru NOKTA BECERISI KAPILI nota cevirir.
 *
 * AYRISMA: servis motoru `forecasting_v8.4` ile "MASE >= 1 iken medium/high
 * verilemez" kapisini kazandi; yedek motorda bu kapi YOKTU. Python servisi
 * ulasilamaz oldugunda — `src/lib/healthStatus.ts` bunu desteklenen bir durum
 * sayar ve uygulama 200 dondurur — kullanici ayni veride farkli guven notu
 * gorebiliyordu. `ML_MODEL_CARD.md` iki motorun ayni notu vermesini sart kosar.
 *
 * KAPI: MASE >= 1 tanimi geregi tahminin olcek naive'inden iyi olmadigini
 * soyler; 1.0 tezgaha bakilarak secilmis bir sabit degil, MASE'in tanimidir.
 * Kapi TEK YONLUDUR: notu yalniz dusurebilir, asla yukseltemez.
 *
 * OLCULDU (2026-09-02, `scripts/engine-alignment-ts.ts` + `.py`, 22 seri):
 * kapi bu korpusta HIC ateslemedi — notlar kapili ve kapisiz birebir ayni
 * cikti (11/22 uyum). Yani olculen kazanci sifirdir; buna ragmen tutulmasinin
 * sebebi tuning degil GUVENLIK olmasidir: servis motorunda var olan tek yonlu
 * bir yanlis-iddia korumasinin yedek motorda bulunmamasi, ileride ateslendigi
 * anda dogrudan ayrisma uretir.
 */
export function gradeFromScore(
  score: number,
  validationMase: number | null = null
): 'high' | 'medium' | 'low' | 'very_low' {
  const grade = gradeFromScoreRaw(score);
  if (
    validationMase !== null
    && Number.isFinite(validationMase)
    && validationMase >= 1
    && (grade === 'high' || grade === 'medium')
  ) {
    return 'low';
  }
  return grade;
}

function gradeFromScoreRaw(score: number): 'high' | 'medium' | 'low' | 'very_low' {
  if (score >= 0.75) return 'high';
  if (score >= 0.55) return 'medium';
  if (score >= 0.35) return 'low';
  return 'very_low';
}

function decisionSupportText(grade: 'high' | 'medium' | 'low' | 'very_low', skillScore: number, r2: number): string {
  if (grade === 'high') {
    return 'Model, geçmiş veriden ayrılan test döneminde ölçülebilir bir isabet gösterdi; planlamada baz alınabilir, yine de alt/üst bant birlikte okunmalıdır.';
  }
  if (grade === 'medium') {
    return 'Model test döneminde makul bir isabet gösterdi; yön göstergesi olarak kullanılabilir, tek başına bütçe kararına dayanak yapılmamalıdır.';
  }
  if (grade === 'low') {
    if (skillScore <= 0) {
      return 'Model, "son değeri tekrarla" taban çizgisini geçemedi; sonuç kaba bir referanstır, tek başına karar dayanağı yapılmamalıdır.';
    }
    return 'Test dönemindeki hata payı yüksek; sonuç yalnızca kaba bir gösterge olarak değerlendirilmelidir.';
  }
  if (r2 <= 0) {
    return 'Model test döneminin kendi ortalamasını dahi açıklayamıyor (R² ≤ 0); bu genellikle gerçek bir eğilim değil, düz gürültü olduğunu gösterir. Sonuç yalnızca keşifsel amaçla kullanılmalı, harekete geçmeden önce yeniden doğrulanmalıdır.';
  }
  return 'Ölçülen hata payı bu tahmini operasyonel kullanım için elverişsiz kılıyor; yalnızca keşifsel amaçla değerlendirin ve harekete geçmeden önce yeniden doğrulayın.';
}

/**
 * Seriyi kronolojik olarak bölüp modelleri yarıştırır ve kazananla geleceği
 * tahmin eder.
 */
export function isClearlyNonNegativeForecastTarget(targetColumn?: string | null): boolean {
  const name = normalizeForecastTargetName(targetColumn);
  if (!name) return false;
  const nonNegative = /ciro|gelir|revenue|sales|satis|amount|tutar|adet|quantity|qty|miktar|count|stok|stock|price|fiyat|visitor|ziyaret|traffic|trafik|demand|talep/.test(name);
  const signed = isSignedMetricTarget(name);
  return nonNegative && !signed;
}

function normalizeForecastTargetName(targetColumn?: string | null): string | null {
  if (!targetColumn) return null;
  return targetColumn
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ı/g, 'i')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isSignedMetricTarget(name: string): boolean {
  // "kar" alt dize olarak "market" içinde de geçer; kelime sınırlarıyla aranır.
  return /profit|loss|zarar|margin|marj|growth|buyume|change|degisim|delta|fark|difference|variance|varyans|balance|bakiye|cash flow|nakit akis/.test(name)
    || /(^| )(kar|zarar)( |$)/.test(name);
}

/**
 * Hedefin anlamından ve gözlemlenen değer aralığından türetilen tahmin
 * sınırları. Kullanıcının "1–5 puan" verisine model serbest kalsa, güven
 * aralığı "-4,38 – 9,05" gibi imkânsız değerler üretebiliyordu; tahmin ve
 * aralık hedefin geçerli sınırında kırpılır.
 */
export function forecastBoundsForTarget(
  targetColumn: string | null | undefined,
  observedValues: number[]
): { lower: number | null; upper: number | null } {
  const name = normalizeForecastTargetName(targetColumn);
  if (!name) return { lower: null, upper: null };
  const finite = observedValues.filter((value) => Number.isFinite(value));
  const allInRange = (low: number, high: number) =>
    finite.length > 0 && finite.every((value) => value >= low && value <= high);

  // Puan/skor ölçeği (1–5): bütün gözlemler bu aralıktaysa sınırlar kilitlenir.
  if (/puan|skor|score|rating|csat|memnuniyet|derece|yildiz|star/.test(name) && allInRange(1, 5)) {
    return { lower: 1, upper: 5 };
  }
  // Kâr/marj/bakiye gibi işaretli metrikler kırpılmaz.
  if (isSignedMetricTarget(name)) return { lower: null, upper: null };
  // Yüzde/oran hedefleri negatif olamaz; gözlemler 0-100 içindeyse üstten de kırpılır.
  if (/oran|rate|yuzde|percent|pct/.test(name)) {
    return { lower: 0, upper: allInRange(0, 100) ? 100 : null };
  }
  if (isClearlyNonNegativeForecastTarget(targetColumn)) return { lower: 0, upper: null };
  return { lower: null, upper: null };
}

export function buildValidatedForecast(
  series: SeriesPoint[],
  periods: number,
  targetColumn?: string | null
): ForecastResult {
  const warnings: string[] = [];
  // Deger ve TARIH birlikte suzuluyor: ayri ayri suzulurse sonlu olmayan tek
  // bir deger butun tarih hizalamasini kaydirir.
  const finiteSeries = series.filter((point) => Number.isFinite(point.actual));
  const values = finiteSeries.map((point) => point.actual);
  const valueDates: Array<Date | null> = finiteSeries.map((point) => point.date ?? null);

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

  // Tarihsiz seride tahmin ÜRETİLMEZ.
  //
  // Satır sırası güvenilir bir zaman ekseni değildir: satırlar sıralanmamış,
  // gruplanmış ya da tekrarlı olabilir ve bunların hiçbiri veriden anlaşılmaz.
  // Python servisi bu durumda tahmini atlıyor (`build_regression_forecast_v7`
  // None döner, `predict_history_v7` hata verir); ölçüldü, bu motor ise
  // 0.74 güvenle "medium" notlu bir tahmin üretiyordu. İki motor aynı veride
  // aynı kararı vermeli.
  const datedPoints = series.filter((point) => point.date instanceof Date && !Number.isNaN(point.date.getTime()));
  if (datedPoints.length < series.length * 0.8) {
    return {
      model: 'Tahmin üretilemedi',
      modelKey: 'none',
      confidence: null,
      metrics: null,
      data: [],
      warnings: [
        'TARIH_YOK: Kullanılabilir bir tarih ekseni yok; satır sırası güvenilir bir zaman ekseni değildir. Tahmin üretilmedi.'
      ]
    };
  }

  const stepDays = detectStepDays(series);
  const lastDate = series[series.length - 1]?.date;
  const horizon = Math.max(1, Math.min(periods, 12));
  const requiredPoints = minimumPointsForValidation(horizon);
  // Hedefin anlamından türeyen alt/üst sınır (puan 1–5, yüzde 0–100, tutar ≥0).
  const { lower: lowerBound, upper: upperBound } = forecastBoundsForTarget(targetColumn, values);

  // ── Doğrulamaya yetmeyen seri ────────────────────────────────────────────
  if (values.length < requiredPoints) {
    const rawFallback = values[values.length - 1];
    const fallback = lowerBound === null ? rawFallback : Math.max(lowerBound, rawFallback);
    warnings.push(
      `DOGRULAMA_YOK: Seride ${values.length} nokta var; ${horizon} dönemlik bir tahmini doğrulamak için en az ${requiredPoints} nokta gerekir. Doğruluk metriği hesaplanmadı.`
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
  // `development`: model SEÇİMİ için kullanılır (çoklu-katlı CV, mümkünse).
  // `finalTest`: hiçbir seçim kararında kullanılmaz; yalnız kazananın ve
  // naive'in NİHAİ, dokunulmamış performansını raporlamak için ayrılır.
  const testSize = Math.max(MIN_TEST_POINTS, Math.floor(values.length * HOLDOUT_RATIO));
  const trainSize = values.length - testSize;
  const development = values.slice(0, trainSize);
  const finalTest = values.slice(trainSize);

  const seasonLength = detectSeasonLength(development, stepDays);
  // Mevsimsel modeller "bir sezon geri"yi TAKVIMDEN cozer; seri kesintisizse
  // sonuc pozisyon mantigiyla aynidir, kesintiliyse dogru gune bakar.
  const seasonAt = seasonLength ? buildSeasonalIndexer(valueDates, stepDays, seasonLength) : null;
  const models = buildModels(development, seasonLength, seasonAt);

  const foldTestSize = Math.max(1, Math.min(MIN_TEST_POINTS, Math.floor(testSize / 2) || 1));
  const foldOrigins = buildFoldOrigins(development.length, foldTestSize, MAX_CV_FOLDS);
  const cvEvaluations = foldOrigins.length >= 2
    ? models.map((model) => evaluatePooled(model, development, foldOrigins, foldTestSize)).filter((evaluation): evaluation is Evaluation => evaluation !== null)
    : [];

  // Seçim için kat (fold) yeterliyse çoklu-katlı skor, değilse tek bölmeye düşülür.
  const selectionEvaluations = (cvEvaluations.length > 0 ? cvEvaluations : models.map((model) => evaluate(model, development, finalTest)).filter((evaluation): evaluation is Evaluation => evaluation !== null))
    .sort((left, right) => left.rmse - right.rmse);

  /**
   * Kazanan model, TAHMINI GERCEKTEN URETEBILEN en iyi modeldir.
   *
   * Model secimi gelistirme penceresinde yapilir; ama secilen model o
   * pencerede olmayan bir bozulmaya SON tahmin aninda yakalanabilir. O zaman
   * cikti hedefin dogal araligi disina duser, sinira kirpilir ve kullaniciya
   * sinirin kendisi "tahmin" diye gosterilir.
   *
   * Olculdu — `data/muhasebe-holdout/mh-01-online-retail-tam-tablo.csv`
   * (41.685 satirlik gercek muhasebe disa aktarimi, 305 gunluk ciro serisi).
   * Serinin son gununde tek bir iptal kaydi (`C581484`, -80.995 adet)
   * -168.469,60 tasiyor; o gunun kalan 125 satiri normal (+3.910,84). Son 12
   * gunun ortalamasi -10.671 cikiyor, hedef negatif olamadigi icin 0'a
   * kirpiliyor ve urun "2011-12-10: 0, 2011-12-11: 0, 2011-12-12: 0"
   * gosteriyordu. Ayni pencerenin MEDYANI 4.015'tir ve son gunlerin
   * normaliyle uyumludur.
   *
   * Ortalamanin kirilma noktasi sifirdir; tek nokta kestirimi goturur. Model
   * secimi bunu goremez cunku aykiri nokta gelistirme penceresinde degildir.
   *
   * KURAL: siralamada, ufkun TAMAMINDA hedefin dogal araliginda kalan ilk
   * model kazanir. Yeni bir esik veya sabit YOKTUR — "imkansiz" tanimi zaten
   * hedefin anlamindan tureyen `forecastBoundsForTarget` sinirlaridir. Hicbir
   * aday araligi tutturamiyorsa eski davranis surer (kirp + uyar), cunku o
   * durumda dususu gercekten butun modeller goruyordur ve bu bir SINYALDIR.
   *
   * MALIYETI OLCULDU: yok. Cok baslangicli MASE (dosya basina 50-60 nokta) iki
   * referans korpusun HICBIR dosyasinda degismedi (01-online-retail 0.880,
   * 07-facebook-live 1.033, 15-bike-sharing 1.235, 16-seoul-bike 1.336,
   * 21-istanbul 1.049, tr-01 1.090, tr-02 0.991, tr-03 0.623, tr-05 2.552 —
   * oncesi ve sonrasi ayni). Kural yalnizca cikti gercekten aralik disina
   * dustugunde devreye giriyor; o da bu korpuslarda hic olmuyor.
   *
   * REDDEDILEN EK: `moving_median` adayi (hareketli ortalamanin robust
   * karsiligi). Muhasebe dosyasinda tahmini 848'den 4.015'e, rollMASE'i
   * 0.701'den 0.605'e cekiyordu — ama iki referans korpusta net ZARARLIYDI:
   *     15-bike-sharing 1.235 -> 1.319   tr-01 1.090 -> 1.128
   *     07-facebook-live 1.033 -> 1.050  tr-02 0.991 -> 1.007
   *     21-istanbul 1.049 -> 1.056       16-seoul-bike 1.336 -> 1.308 (tek iyilesme)
   * Olculen dokuz dosyanin besinde kotu, ikisinde iyi. Medyan pencereyi
   * ozetlerken gercek kisa donemli hareketi de duzluyor; kazanci tek bir
   * patolojik dosyadan geliyordu. Geri alindi.
   */
  const feasible = (model: ForecastModel): boolean => {
    if (lowerBound === null && upperBound === null) return true;
    const probe = [...values];
    for (let step = 1; step <= horizon; step += 1) {
      const raw = model.predictNext(probe, step);
      if (!Number.isFinite(raw)) return false;
      if (lowerBound !== null && raw < lowerBound) return false;
      if (upperBound !== null && raw > upperBound) return false;
    }
    return true;
  };
  const combinationModel = buildCombinationModel(selectionEvaluations);
  if (combinationModel) {
    const combinationEvaluation = cvEvaluations.length > 0
      ? evaluatePooled(combinationModel, development, foldOrigins, foldTestSize)
      : evaluate(combinationModel, development, finalTest);
    if (combinationEvaluation) {
      selectionEvaluations.push(combinationEvaluation);
      selectionEvaluations.sort((left, right) => left.rmse - right.rmse);
    }
  }

  const rankedWinner = selectionEvaluations[0]?.model;
  const feasibleEvaluation = selectionEvaluations.find((evaluation) => feasible(evaluation.model));
  if (rankedWinner && feasibleEvaluation && feasibleEvaluation.model.key !== rankedWinner.key) {
    warnings.push(
      `MODEL_ARALIK_DISI_ELENDI: "${rankedWinner.label}" bu seride hedefin geçerli aralığı dışında bir tahmin ürettiği için kullanılmadı; yerine "${feasibleEvaluation.model.label}" seçildi. Geçmişteki sert sıçrama/düşüş ayrıca incelenmelidir.`
    );
  }
  const winnerModel = feasibleEvaluation?.model ?? rankedWinner;
  if (!winnerModel) {
    return {
      model: 'Tahmin üretilemedi',
      modelKey: 'none',
      confidence: null,
      metrics: null,
      data: [],
      warnings: ['MODEL_YOK: Hiçbir aday model bu seride değerlendirilemedi.']
    };
  }

  const naiveModel = models.find((model) => model.key === 'naive');
  const winner = evaluate(winnerModel, development, finalTest) ?? selectionEvaluations[0];
  const naive = naiveModel ? evaluate(naiveModel, development, finalTest) : undefined;

  const naiveRmse = naive ? naive.rmse : winner.rmse;
  const skillScore = naiveRmse === 0
    ? (winner.rmse === 0 ? 0 : -1)
    : round(1 - winner.rmse / naiveRmse, 3);

  // R² NİHAİ test kümesinde hesaplanır ve **kırpılmaz**: negatif R², modelin
  // test döneminde ortalamadan bile kötü olduğunu söyler ve bu bilgi saklanmamalıdır.
  const testMean = mean(finalTest);
  const totalSum = finalTest.reduce((sum, value) => sum + (value - testMean) ** 2, 0);
  const residualSum = winner.residuals.reduce((sum, error) => sum + error ** 2, 0);
  const r2 = totalSum === 0 ? 0 : round(1 - residualSum / totalSum, 3);

  // Kalite = doğruluk × güven; servis motoruyla aynı formül ve sabitler.
  const selectedIsBaseline = winner.model.key === 'naive';
  // İkinci referans: eğitim ortalamasını tekrarla. Tahmin anında bilinebilir ve
  // R²'nin aksine kısa pencerede kararlıdır (R²'nin referansı test penceresinin
  // KENDİ ortalamasıdır; düz bir pencerede gerçek hata sıfıra yakınken bile
  // negatife düşer).
  const developmentMean = mean(development);
  const meanBaselineMae = finalTest.reduce((sum, value) => sum + Math.abs(value - developmentMean), 0) / finalTest.length;
  const meanRatio = meanBaselineMae > 1e-12 ? winner.mae / meanBaselineMae : null;
  let confidenceRaw = accuracyFactor(winner.smape)
    * trustFactor(skillScore, meanRatio, development.length, finalTest.length, selectedIsBaseline);
  const uninformative = validationIsUninformative(finalTest, development);
  if (uninformative) {
    // Ölçülecek bir şeyin olmadığı pencerede sıfır hata, kalite kanıtı değil.
    confidenceRaw = Math.min(confidenceRaw, 0.2);
  }
  // Sabit seri: kararlılık gözlemlenebilir ama taban çizgisine üstünlük
  // kanıtlanamaz — hiçbir model sabit bir seriyi "tahmin etmiş" sayılmaz.
  // Servis motorundaki `is_constant` yolunun birebir karşılığı; olmadığında
  // iki motor aynı veride "low" ve "high" veriyordu.
  const seriesSpread = Math.max(...values) - Math.min(...values);
  const isConstant = seriesSpread <= Math.max(1e-12, Math.abs(mean(values)) * 1e-12);
  if (isConstant) {
    confidenceRaw = Math.min(0.4, 0.25 + 0.15 * Math.min(1, development.length / 60));
  }
  // Üst sınır 0.95: geçmiş doğrulama hiçbir zaman kesinlik iddiası olamaz.
  const confidence = round(clamp(confidenceRaw, 0, 0.95), 2);
  const validationMase = maseAgainstNaiveScale(values, winner.mae, seasonLength);
  const grade = gradeFromScore(confidence, validationMase);
  if (uninformative) {
    warnings.push(
      'OLCULEMEZ_PENCERE: Doğrulama penceresinde neredeyse hiç hareket yok; hatanın sıfıra yakın çıkması modelin isabetli olduğunu değil, ölçülecek bir şey bulunmadığını gösterir. Bu tahmin doğrulanmamış sayılmalıdır.'
    );
  }
  if (isConstant) {
    warnings.push(
      'SABIT_HEDEF: Hedef sabit bir değer; kararlılık gözlemlenebilir, ancak referans taban çizgisine üstünlük kanıtlanamaz.'
    );
  }
  if (!isConstant && meanRatio !== null && meanRatio >= 0.95) {
    // Not DÜŞÜRÜLMEZ — durağan bir seriyi ortalamasında tahmin etmek gerçekten
    // güvenilirdir — ama kullanıcı modelin bir desen BULDUĞUNU sanmamalıdır.
    warnings.push(
      'EGILIM_YOK: Seride kullanılabilir bir eğilim bulunamadı; tahmin esasen geçmiş ortalamayı tekrarlıyor. Sayı bu seri için güvenilir olabilir, ancak bir desen keşfedildiği anlamına gelmez.'
    );
  }
  if (r2 <= 0) {
    warnings.push(
      'NEGATIF_R2: Örneklem dışı R² pozitif değil; model, test döneminin kendi ortalamasından daha iyi değil. Kalite notunu belirlemez ama kaba bir uyarıdır.'
    );
  }

  // Tahmin aralığı, test kümesindeki gerçek artıkların dağılımından üretilir
  // ve ufka göre genişler: iki dönem sonrası bir dönem sonrasından daha
  // belirsizdir.
  const residualStd = standardDeviation(winner.residuals) || Math.abs(winner.mae) || 0;
  const historyNonNegative = values.every((value) => value >= 0);
  const history = [...values];
  const data: ForecastPoint[] = [];
  let constrainedNegativeForecast = false;
  let unconstrainedNegativeForecast = false;
  let constrainedBoundForecast = false;
  /** Alt/üst sınırı olan hedefte tahmini ve aralığı geçerli alanda tutar. */
  const clampToBounds = (value: number): number => {
    let clamped = value;
    if (lowerBound !== null) clamped = Math.max(lowerBound, clamped);
    if (upperBound !== null) clamped = Math.min(upperBound, clamped);
    return clamped;
  };
  const outOfBounds = (value: number): boolean =>
    (lowerBound !== null && value < lowerBound) || (upperBound !== null && value > upperBound);
  for (let step = 1; step <= horizon; step += 1) {
    const rawPredicted = winner.model.predictNext(history, step);
    const margin = Z_90 * residualStd * Math.sqrt(step);
    const rawLower = rawPredicted - margin;
    const rawUpper = rawPredicted + margin;
    const predicted = clampToBounds(rawPredicted);
    const boundedLower = clampToBounds(rawLower);
    const boundedUpper = clampToBounds(rawUpper);
    if (rawPredicted < 0 || rawLower < 0 || rawUpper < 0) {
      if (lowerBound !== null) constrainedNegativeForecast = true;
      else unconstrainedNegativeForecast = true;
    }
    if ((outOfBounds(rawPredicted) || outOfBounds(rawUpper)) && upperBound !== null) {
      constrainedBoundForecast = true;
    }
    // Her motor aynı matematiksel sözleşmeyi taşır: alt sınır ≤
    // nokta tahmini ≤ üst sınır. Domain kırpmasından ve
    // yuvarlamadan sonra bu değişmez açıkça korunur.
    const lower = Math.min(boundedLower, predicted);
    const upper = Math.max(boundedUpper, predicted);
    data.push({
      row: futureLabel(lastDate, stepDays, step, step),
      predicted: round(predicted),
      lower: round(lower),
      upper: round(upper)
    });
  }

  if (constrainedNegativeForecast) {
    warnings.push('NEGATIF_TAHMIN_SINIRLANDI: Hedef doğası gereği negatif olamayacağından tahmin ve aralık sıfır altında gösterilmedi; sert düşüş sinyali ayrıca incelenmelidir.');
  } else if (historyNonNegative && unconstrainedNegativeForecast) {
    // Kâr/bakiye gibi işaretli hedefler negatif olabilir. Değeri gizlemeyiz,
    // fakat geçmişle çelişen ekstrapolasyonu açıkça uyarırız.
    warnings.push('NEGATIF_TAHMIN: Geçmişte negatif değer olmamasına rağmen model negatif değer öngörüyor; trend sert düşüş gösteriyor olabilir.');
  }
  if (constrainedBoundForecast) {
    warnings.push(`HEDEF_SINIRI_ASILDI: Modelin ham çıktısı hedefin anlamsal sınırını (${upperBound}) aşıyordu; tahmin ve aralık bu sınıra kırpıldı.`);
  }
  if (skillScore <= 0) {
    warnings.push('TABAN_CIZGISI_GECILEMEDI: Hiçbir model "son değeri tekrarla" taban çizgisini geçemedi; seri büyük olasılıkla öngörülebilir bir örüntü içermiyor.');
  }

  // candidate_metrics, model SEÇİMİNDE kullanılan skorları gösterir (mümkünse
  // çoklu-katlı havuzlanmış skor); üstteki mae/rmse/smape/r2 ise her zaman
  // yalnızca hiç dokunulmamış `finalTest` penceresinden gelir.
  const candidateMetrics: CandidateMetric[] = selectionEvaluations.map((evaluation, index) => ({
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
      train_rows: development.length,
      test_rows: finalTest.length,
      validation_method: 'chronological_holdout',
      naive_rmse: naiveRmse,
      skill_score: skillScore,
      quality_grade: grade,
      decision_support: decisionSupportText(grade, skillScore, r2),
      candidate_metrics: candidateMetrics,
      cv_folds: cvEvaluations.length > 0 ? foldOrigins.length : 0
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
        minValue: round(usable.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY)),
        maxValue: round(usable.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY))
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
      minValue: round(group.members.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY)),
      maxValue: round(group.members.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY))
    })),
    warnings: []
  };
}
