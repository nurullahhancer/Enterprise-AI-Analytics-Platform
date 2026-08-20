/**
 * Kök neden analizi: bir ölçütteki değişkenliği hangi boyutun açıkladığı.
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
 * karşılaştırılabilir ve "bu boyut değişkenliğin %N'ini açıklıyor" cümlesi
 * gerçekten doğru olan bir ifade.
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
  );

  if (metricColumns.length === 0 || candidateDimCols.length === 0) return null;

  let targetCol = metricColumns[0];
  if (targetMetricName) {
    const found = metricColumns.find((c) => normalizeLabel(c.name).includes(normalizeLabel(targetMetricName)));
    if (found) targetCol = found;
  } else if (profile.targetCandidates.length > 0) {
    const topCandidate = metricColumns.find((c) => c.name === profile.targetCandidates[0].name);
    if (topCandidate) targetCol = topCandidate;
  }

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

  for (const dimCol of candidateDimCols.slice(0, 8)) {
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
  const best = fits[0];
  if (!best || best.omegaSquared < MIN_OMEGA_SQUARED) {
    // Hiçbir boyut anlamlı açıklama gücü göstermiyor. "En iyi" olanı yine de
    // içgörüymüş gibi sunmak yanıltıcı olurdu.
    return {
      targetMetric: targetCol.name,
      overallChangePct: 0,
      primaryDrivers: [],
      summaryNarrative: `'${targetCol.name}' değerindeki değişkenlik, dosyadaki hiçbir boyutla anlamlı ölçüde açıklanamadı; dalgalanma bu kırılımlardan bağımsız görünüyor.`
    };
  }

  const explainedPct = Math.round(best.omegaSquared * 100);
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
    targetMetric: targetCol.name,
    overallChangePct: explainedPct,
    primaryDrivers,
    summaryNarrative:
      `'${targetCol.name}' değerindeki değişkenliğin %${explainedPct}'i **${best.name}** boyutuyla açıklanıyor` +
      (explainedPct < 10
        ? '; bu zayıf bir ilişki, tek başına karar dayanağı yapmayın.'
        : '.')
  };
}
