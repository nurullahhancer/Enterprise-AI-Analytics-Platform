/**
 * İlişki / olası katkı analizi: bir ölçütteki değişkenliğin hangi boyutların
 * grup farklarıyla ilişkili olduğunu tarar. Gözlemsel veriden nedensellik
 * çıkarmaz ve sonucu "kök neden" olarak sunmaz.
 *
 * Önceki sürümün iki sorunu vardı:
 *
 * 1. "Etki puanı" bir boyutun **kendi içindeki** payıydı ama ekranda "toplam
 *    varyansın %50'sini oluşturdu" diye sunuluyordu. İki gruplu bir boyutta
 *    (ör. Üye/Normal) her grup otomatik olarak ~%50 alıyordu; sinyal değil,
 *    grup sayısının yan etkisiydi. Üstelik farklı boyutlardan gelen puanlar
 *    aynı listede sıralanıyordu — karşılaştırılamaz sayılar yan yana.
 * 2. Kendi `parseNum` fonksiyonu tüm noktaları binlik ayracı sayıyordu.
 *
 * Şimdi boyutlar **korelasyon oranı (eta kare)** ile ölçülüyor: gruplar arası
 * kareler toplamı / toplam kareler toplamı. Bu 0-1 arasında, boyutlar arasında
 * karşılaştırılabilir bir ilişki gücü ölçüsüdür. Bu istatistiksel açıklanan
 * varyans, nedensel açıklama anlamına gelmez.
 */

import { columnToNumbers, normalizeLabel, parseCsvShared } from '../../ml/parser';
import { buildDatasetProfile } from '../profiler';
import type { RootCauseAnalysisResult, RootCauseDriver } from '../types';

/**
 * Kardinalite güvenliği: grup başına ortalama en az bu kadar satır olmalı.
 * Asıl yanlılık düzeltmesini aşağıdaki omega kare yapar; bu koşul yalnızca
 * uç durumları (satır başına tekil kimlik kolonu) ucuza eler.
 */
const MIN_ROWS_PER_GROUP = 3;
/** Bu eşiğin altında açıklama gücü olan boyut raporlanmaz. */
const MIN_OMEGA_SQUARED = 0.02;

interface DimensionFit {
  name: string;
  /** Yanlılığı düzeltilmiş açıklama gücü (omega kare). */
  omegaSquared: number;
  groups: Array<{ value: string; mean: number; count: number; deviation: number }>;
}

const METHOD = 'Tek yönlü ANOVA, serbestlik derecesi düzeltilmiş omega-kare (ω²)';
const CAUSALITY_LIMITATION =
  'Bu gözlemsel ilişki nedensellik kanıtı değildir; karıştırıcı değişkenler ve veri toplama süreci değerlendirilmelidir.';

function confidenceFor(fit: DimensionFit, sampleSize: number): {
  confidence: number;
  grade: RootCauseAnalysisResult['confidenceGrade'];
} {
  // Güveni İLİŞKİNİN GÜCÜ belirler; veri miktarı yalnızca tavan koyar.
  //
  // Önceki formül bunun tersini yapıyordu: toplamın %65'i örneklem ve grup
  // büyüklüğünden, yalnızca %15'i etki büyüklüğünden geliyordu. Ölçüldü
  // (n=200, 4 grup, ayrım artırılarak):
  //   omega kare %8  -> güven 0.90  "HIGH"
  //   omega kare %31 -> güven 1.00  "HIGH"
  //   omega kare %99 -> güven 1.00  "HIGH"
  // Yani varyansın %8'ini açıklayan boyut ile %99'unu açıklayan boyut aynı
  // etiketi alıyordu; MEDIUM/LOW bandı yeterli veride hiç oluşmuyordu ve
  // güven %31'de 1.00'e, yani mutlak kesinliğe çıkıyordu. Gözlemsel bir
  // ilişki için 1.00 savunulamaz — bu sonuç `dataTools.ts` üzerinden modele
  // de araç çıktısı olarak gidiyor ve orada anlatıya dönüşüyordu.
  //
  // Ölçek Cohen'in yerleşik omega/eta kare ölçütlerinden alındı:
  // 0.01 küçük, 0.06 orta, 0.14 büyük etki. Tam not için "büyük" eşiği aranır.
  const minimumGroupSize = Math.min(...fit.groups.map((group) => group.count));
  const effectStrength = Math.min(1, Math.max(0, fit.omegaSquared) / 0.14);
  // Güçlü bir etki de az veriden ölçüldüyse güvenilir değildir; yeterlilik
  // skoru yükseltmez, yalnızca tavanı indirir.
  const dataAdequacy = Math.min(1, sampleSize / 100) * Math.min(1, minimumGroupSize / 10);
  // Servisin geri kalanıyla aynı tavan (bkz. analytics_v7.py): hiçbir gözlemsel
  // bulgu tam kesinlik iddia etmez.
  const confidence = Math.round(0.85 * effectStrength * dataAdequacy * 100) / 100;
  const grade = confidence >= 0.6 ? 'HIGH' : confidence >= 0.35 ? 'MEDIUM' : 'LOW';
  return { confidence, grade };
}

export function performRootCauseAnalysis(
  fileContent: string,
  targetMetricName?: string
): RootCauseAnalysisResult | null {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 5) return null;

  const profile = buildDatasetProfile(fileContent);
  const metricColumns = profile.columns.filter((c) => c.role === 'metric');
  const body = rows.slice(1);
  const candidateDimCols = profile.columns.filter((c) =>
    // Ürün kodu gibi "identifier" rolündeki kolonlar da meşru birer boyuttur:
    // tekrar eden bir ürün kodu gerçek bir kırılımdır. Satır başına tekil olan
    // gerçek kimlikleri aşağıdaki kardinalite koşulu zaten eler.
    (c.role === 'dimension' || c.role === 'identifier' || c.type === 'categorical' || c.type === 'text') &&
    c.uniqueCount >= 2 &&
    // Her grupta ortalama en az birkaç satır olmalı. Aksi hâlde her satırın
    // kendi grubu olduğu bir kimlik kolonu, varyansın %100'ünü "açıklıyor"
    // görünür — bu bir içgörü değil, aşırı uyumdur.
    c.uniqueCount <= Math.floor(body.length / MIN_ROWS_PER_GROUP)
    && !/(kaynak[ _]?dosya|source[ _]?file|file[ _]?name|import(ed)?[ _]?(at|time)|yukleme([ _]?tarihi)?|satir[ _]?(no|numarasi)|row[ _]?(no|number)|uuid|guid|timestamp|zaman[ _]?damgasi)/.test(normalizeLabel(c.name))
  );

  if (metricColumns.length === 0 || candidateDimCols.length === 0) return null;

  const unsafeAutomaticTarget = (name: string) =>
    /(^| )(id|no|number|code|date|time|year|month|day|latitude|longitude|invoice|order|fatura|siparis)( |$)/.test(normalizeLabel(name));
  const recognizableBusinessMetric = (name: string) =>
    /(^| )(ciro|revenue|sales|amount|tutar|gelir|profit|kar|cost|maliyet|quantity|qty|adet|output|throughput|rating|productivity|count|cnt|demand|turnover|spend|price)( |$)/.test(normalizeLabel(name));

  let targetCol = metricColumns.find((column) => !unsafeAutomaticTarget(column.name) && recognizableBusinessMetric(column.name));
  // Kullanicinin istedigi hedef yoksa sessizce baska hedefe gecilmez; geri
  // dusus kanit olarak rapora yazilir.
  let userTargetFallbackNote: string | null = null;
  if (targetMetricName) {
    const found = metricColumns.find((c) => normalizeLabel(c.name).includes(normalizeLabel(targetMetricName)));
    if (found) {
      targetCol = found;
    } else if (targetCol) {
      userTargetFallbackNote = `KULLANICI_HEDEFI_BULUNAMADI: Belirttiginiz hedef '${targetMetricName}' sayisal metrik kolonlari arasinda bulunamadi; analiz otomatik secilen '${targetCol.name}' ile yapildi.`;
    }
  } else if (profile.targetCandidates.length > 0) {
    const topCandidate = profile.targetCandidates
      .map((candidate) => metricColumns.find((column) => column.name === candidate.name))
      .find((column) => column && !unsafeAutomaticTarget(column.name) && recognizableBusinessMetric(column.name));
    if (topCandidate) targetCol = topCandidate;
  }
  // Otomatik çalışmada anlamı belirsiz ilk sayısal kolonu hedef seçmek,
  // fatura/ID toplamlarını "iş metriği" gibi açıklıyordu. Açık hedef veya
  // tanınabilir iş metriği yoksa güvenli davranış analiz üretmemektir.
  if (!targetCol) return null;

  const rawHeaders = rows[0];
  const targetColIdx = rawHeaders.indexOf(targetCol.name);
  if (targetColIdx === -1) return null;

  // Hedef kolon tek bir ayraç kararıyla çözülür.
  const targetValues = columnToNumbers(body.map((row) => row[targetColIdx] ?? ''));
  const present = targetValues
    .map((value, index) => ({ value, index }))
    .filter((entry): entry is { value: number; index: number } => entry.value !== null);

  if (present.length < 5) return null;
  const overallAverage = present.reduce((sum, entry) => sum + entry.value, 0) / present.length;
  const totalSumOfSquares = present.reduce((sum, entry) => sum + (entry.value - overallAverage) ** 2, 0);
  if (totalSumOfSquares === 0) return null;

  const fits: DimensionFit[] = [];

  // Ilk 8 kolon siniri kaldirildi: gercek surucu dokuzuncu kolonda da
  // olabilir; tum uygun adaylar taranir (omega-kare sahte sinyali eler).
  for (const dimCol of candidateDimCols) {
    if (dimCol.name === targetCol.name) continue;
    const dimIdx = rawHeaders.indexOf(dimCol.name);
    if (dimIdx === -1) continue;

    const groups = new Map<string, number[]>();
    for (const entry of present) {
      const label = (body[entry.index][dimIdx] ?? '').trim() || 'Belirtilmemiş';
      const list = groups.get(label) ?? [];
      list.push(entry.value);
      groups.set(label, list);
    }
    if (groups.size < 2) continue;

    // Gruplar arası kareler toplamı: her grubun ortalamasının genel ortalamadan
    // sapmasının, grup büyüklüğüyle ağırlıklandırılmış karesi.
    let betweenSumOfSquares = 0;
    const groupStats: DimensionFit['groups'] = [];
    for (const [value, values] of groups.entries()) {
      if (values.length < 2) continue;
      const mean = values.reduce((sum, item) => sum + item, 0) / values.length;
      const deviation = mean - overallAverage;
      betweenSumOfSquares += values.length * deviation ** 2;
      groupStats.push({ value, mean, count: values.length, deviation });
    }
    if (groupStats.length < 2) continue;

    /**
     * Eta kare (SS_arasi / SS_toplam) grup sayısıyla **şişer**: her grupta iki
     * kayıt olan bir kolon, hiçbir şey açıklamasa bile yüksek puan alır.
     * Gerçek veride ölçüldü — saat kolonu ("16:18" gibi ~500 tekil değer) en
     * açıklayıcı boyut olarak seçiliyordu.
     *
     * Omega kare bu yanlılığı serbestlik derecesiyle düzeltir:
     *   ω² = (SS_arası − (k−1)·MS_içi) / (SS_toplam + MS_içi)
     * Çok gruplu bir kolon, gerçek bir etki yoksa negatife düşer ve elenir.
     */
    const groupCount = groupStats.length;
    const analyzedCount = groupStats.reduce((sum, item) => sum + item.count, 0);
    const withinDegreesOfFreedom = analyzedCount - groupCount;
    if (withinDegreesOfFreedom <= 0) continue;
    const withinSumOfSquares = Math.max(0, totalSumOfSquares - betweenSumOfSquares);
    const meanSquareWithin = withinSumOfSquares / withinDegreesOfFreedom;
    const omegaSquared =
      (betweenSumOfSquares - (groupCount - 1) * meanSquareWithin) /
      (totalSumOfSquares + meanSquareWithin);

    fits.push({
      name: dimCol.name,
      omegaSquared,
      groups: groupStats.sort((a, b) => Math.abs(b.deviation) - Math.abs(a.deviation))
    });
  }

  fits.sort((a, b) => b.omegaSquared - a.omegaSquared);
  const evidenceLines: string[] = [];
  if (userTargetFallbackNote) evidenceLines.push(userTargetFallbackNote);
  const best = fits[0];
  if (!best || best.omegaSquared < MIN_OMEGA_SQUARED) {
    // Hiçbir boyut güvenilir ilişki gücü göstermiyor. "En iyi" olanı yine de
    // içgörüymüş gibi sunmak yanıltıcı olurdu.
    return {
      analysisKind: 'associational',
      targetMetric: targetCol.name,
      overallChangePct: 0,
      confidence: 0,
      confidenceGrade: 'INSUFFICIENT',
      method: METHOD,
      sampleSize: present.length,
      evidence: [
        ...(userTargetFallbackNote ? [userTargetFallbackNote] : []),
        `${present.length.toLocaleString('tr-TR')} geçerli sayısal kayıt incelendi.`,
        `${fits.length.toLocaleString('tr-TR')} aday boyut omega-kare ile karşılaştırıldı.`,
        `Raporlama eşiği: ω² ≥ ${MIN_OMEGA_SQUARED.toFixed(2)}.`
      ],
      limitations: [CAUSALITY_LIMITATION, 'İlişki bulunmaması, değişkenliğin incelenen boyutlardan bağımsız olduğunu kanıtlamaz.'],
      primaryDrivers: [],
      summaryNarrative: `'${targetCol.name}' için incelenen kırılımlarda güvenilir bir ilişki sinyali bulunamadı; bu sonuç bağımsızlık veya nedensizlik kanıtı değildir.`
    };
  }

  const explainedPct = Math.round(best.omegaSquared * 100);
  const { confidence, grade } = confidenceFor(best, present.length);
  const minimumGroupSize = Math.min(...best.groups.map((group) => group.count));
  const primaryDrivers: RootCauseDriver[] = best.groups.slice(0, 3).map((group) => {
    const isNegative = group.deviation < 0;
    const diffPct = overallAverage !== 0 ? (group.deviation / overallAverage) * 100 : 0;
    return {
      dimension: best.name,
      value: group.value,
      // Grubun, bu boyutun açıkladığı değişkenlik içindeki payı.
      impactScore: Math.round(
        (group.count * group.deviation ** 2) /
        best.groups.reduce((sum, item) => sum + item.count * item.deviation ** 2, 0) * 100
      ),
      direction: isNegative ? 'negative' : 'positive',
      baselineAverage: Math.round(overallAverage * 100) / 100,
      currentValue: Math.round(group.mean * 100) / 100,
      narrative:
        `${best.name} = '${group.value}' grubunun ortalaması ${Math.round(group.mean).toLocaleString('tr-TR')}; ` +
        `genel ortalamadan (${Math.round(overallAverage).toLocaleString('tr-TR')}) ` +
        `%${Math.abs(diffPct).toFixed(1)} ${isNegative ? 'daha düşük' : 'daha yüksek'}. ` +
        `${group.count.toLocaleString('tr-TR')} kayıt içeriyor.`
    };
  });

  return {
    analysisKind: 'associational',
    targetMetric: targetCol.name,
    overallChangePct: explainedPct,
    confidence,
    confidenceGrade: grade,
    method: METHOD,
    sampleSize: present.length,
    evidence: [
        ...(userTargetFallbackNote ? [userTargetFallbackNote] : []),
      `${present.length.toLocaleString('tr-TR')} geçerli sayısal kayıt ve ${best.groups.length.toLocaleString('tr-TR')} '${best.name}' grubu incelendi.`,
      `Düzeltilmiş ilişki gücü ω² = ${best.omegaSquared.toFixed(3)}; en küçük grup ${minimumGroupSize.toLocaleString('tr-TR')} kayıt.`,
      `Gösterilen grup katkıları, yalnız '${best.name}' boyutunun gruplar arası varyansı içindeki paylardır.`
    ],
    limitations: [
      CAUSALITY_LIMITATION,
      'Sonuç yalnız yüklenen dosyadaki aday kolonları ve tek değişkenli grup farklarını kapsar; zaman etkileri ve etkileşimler kontrol edilmez.'
    ],
    primaryDrivers,
    summaryNarrative:
      `'${targetCol.name}' değişkenliğinin yaklaşık %${explainedPct}'i **${best.name}** grupları arasındaki farklarla ilişkili; bu boyut olası bir katkı sinyalidir` +
      (explainedPct < 10
        ? '. İlişki zayıftır ve tek başına karar dayanağı yapılmamalıdır.'
        : '. Bu ilişki nedensellik kanıtı değildir.')
  };
}
