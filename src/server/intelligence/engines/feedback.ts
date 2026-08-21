import { columnToNumbers, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { FeedbackSpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndexOrFallback } from '../semanticMapper';
import { classifyTurkishSentiment, normalizeTurkishReview } from '../turkishSentiment';

/**
 * Sayı çevrimi paylaşılan çözümleyiciye devredildi.
 *
 * Buradaki eski yerel sürüm tüm noktaları binlik ayracı sayıyordu: `"0.5"` → 5,
 * `"548.9715"` → 5.489.715. Gerçek bir perakende veri setinde ölçüldü; İngilizce
 * biçimli her ondalık değer 10^ondalık kadar şişiyordu. `toNumber` para birimi
 * işaretlerini, yüzdeyi ve iki ayracı da doğru ele alır.
 *
 * Çözülemeyen değer eskiden 0 dönüyordu; 0 gerçek bir ölçümmüş gibi
 * ortalamalara giriyordu. Artık `null` döner ve çağıran taraf atlar.
 */
function parseColumn(values: string[]): Array<number | null> {
  return columnToNumbers(values);
}

/**
 * Puan ölçeğini veriden çıkarır (5'lik mi 10'luk mu 100'lük mü).
 *
 * Ölçek bilinmeden "ortalama puan 4,2" cümlesi hiçbir şey ifade etmez: 5
 * üzerinden çok iyi, 10 üzerinden kötüdür. Önceki sürüm puan kolonu yokken
 * metinden `((pozitif-negatif)/n)*50+50` diye 0-100 arası bir sayı **üretiyor**
 * ve bunu gerçek puanlarla aynı alanda gösteriyordu; iki farklı ölçek tek
 * alanda karışıyordu.
 */
function inferScoreScale(values: number[]): number | null {
  if (values.length === 0) return null;
  const max = Math.max(...values);
  if (max <= 5) return 5;
  if (max <= 10) return 10;
  if (max <= 100) return 100;
  return null;
}

const THEMES = [
  { key: 'Kargo & Teslimat', keywords: ['kargo', 'teslimat', 'gecikti', 'paket', 'kutu', 'ezik', 'gec'] },
  { key: 'Ürün Kalitesi & Malzeme', keywords: ['kalite', 'malzeme', 'plastik', 'kirik', 'bozuk', 'saglam', 'dokusu'] },
  { key: 'Müşteri Hizmetleri & İade', keywords: ['iade', 'musteri temsilcisi', 'ulasmak', 'servis', 'cevap', 'garanti'] },
  { key: 'Fiyat & Performans', keywords: ['fiyat', 'performans', 'pahali', 'uygun', 'degmez', 'kurus'] }
];

export function analyzeFeedbackDataset(fileContent: string, semanticMapping?: SemanticColumnMapping): FeedbackSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return {
      averageSentimentScore: null,
      sentimentScoreScale: null,
      sentimentDistribution: { positive: 0, neutral: 0, negative: 0 },
      topComplaintThemes: [],
      sourceColumns: { text: null, score: null },
      rowsAnalyzed: 0,
      rowsSkipped: 0,
      warnings: ['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.']
    };
  }

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);
  const scoreValues: number[] = [];

  const textIdx = semanticColumnIndexOrFallback(semanticMapping, 'feedback_text', rawHeaders, headers.findIndex((h) =>
    h.includes('yorum') || h.includes('metin') || h.includes('feedback') || h.includes('comment') || h.includes('review') ||
    h.includes('aciklama') || h.includes('text') || h.includes('gorus') || h.includes('degerlendirme') || h.includes('sikayet') || h.includes('mesaj')
  ));
  const scoreIdx = semanticColumnIndexOrFallback(semanticMapping, 'rating', rawHeaders, headers.findIndex((h) =>
    h.includes('puan') || h.includes('score') || h.includes('rating') || h.includes('yildiz') || h.includes('star')
  ));

  let totalScore = 0;
  let scoreEntriesCount = 0;
  let positiveCount = 0;
  let neutralCount = 0;
  let negativeCount = 0;

  const themeCounts = new Map<string, { count: number; negativeCount: number }>();
  for (const t of THEMES) {
    themeCounts.set(t.key, { count: 0, negativeCount: 0 });
  }

  // Puanlar önce toplanır: eşikler ölçeğe göre belirleneceği için tek geçişte
  // karar verilemez. 10'luk bir ölçekte 4 puan "olumlu" değildir; eski kod
  // eşiği 5'lik ölçeğe sabitlediği için 10'luk veride tersine sonuç veriyordu.
  const perRowScores: Array<number | null> = scoreIdx === -1
    ? body.map(() => null)
    : parseColumn(body.map((row) => row[scoreIdx] ?? ''));
  for (const score of perRowScores) {
    if (score !== null) scoreValues.push(score);
  }
  const sentimentScoreScale = inferScoreScale(scoreValues);
  const positiveCut = sentimentScoreScale === null ? null : sentimentScoreScale * 0.7;
  const neutralCut = sentimentScoreScale === null ? null : sentimentScoreScale * 0.5;

  let rowsSkipped = 0;

  body.forEach((row, index) => {
    const rawText = textIdx !== -1 ? (row[textIdx] || '') : '';
    const normalizedText = normalizeTurkishReview(rawText);
    const rating = perRowScores[index];

    let sentiment: 'positive' | 'neutral' | 'negative' | null = null;

    if (rating !== null && positiveCut !== null && neutralCut !== null) {
      totalScore += rating;
      scoreEntriesCount++;
      if (rating >= positiveCut) sentiment = 'positive';
      else if (rating >= neutralCut) sentiment = 'neutral';
      else sentiment = 'negative';
    } else if (rawText.trim().length > 0) {
      sentiment = classifyTurkishSentiment(rawText).label;
    }

    // Ne puan ne metin varsa bu satır hakkında hiçbir şey bilmiyoruz.
    // Eskiden "nötr" sayılıyor ve dağılımı sessizce şişiriyordu.
    if (sentiment === null) {
      rowsSkipped += 1;
      return;
    }

    if (sentiment === 'positive') positiveCount++;
    else if (sentiment === 'negative') negativeCount++;
    else neutralCount++;

    for (const theme of THEMES) {
      if (theme.keywords.some((k) => normalizedText.includes(k))) {
        const item = themeCounts.get(theme.key)!;
        item.count++;
        if (sentiment === 'negative') item.negativeCount++;
      }
    }
  });

  const warnings: string[] = [];
  if (scoreIdx === -1) {
    warnings.push('PUAN_KOLONU_YOK: Puan/yıldız kolonu bulunamadı; ortalama memnuniyet puanı hesaplanmadı. Duygu dağılımı yalnızca yorum metinlerinden çıkarıldı.');
  } else if (sentimentScoreScale === null) {
    warnings.push('PUAN_OLCEGI_BELIRSIZ: Puan kolonu bulundu ancak ölçeği (5, 10 veya 100 üzerinden) belirlenemedi; ortalama yorumlanamaz.');
  }
  if (textIdx === -1) {
    warnings.push('YORUM_KOLONU_YOK: Yorum/metin kolonu bulunamadı; şikâyet temaları çıkarılamadı.');
  }
  if (rowsSkipped > 0) {
    warnings.push(`OLCUM_YOK: ${rowsSkipped} satırda ne puan ne yorum bulunduğu için satır analize katılmadı.`);
  }

  // Ortalama yalnızca gerçek puanlardan gelir. Metinden puan üretilmez:
  // "olumlu-olumsuz farkı" bir memnuniyet puanı değildir ve gerçek puanlarla
  // aynı alanda gösterilirse iki farklı ölçek karışır.
  const averageSentimentScore = scoreEntriesCount > 0 && sentimentScoreScale !== null
    ? Math.round((totalScore / scoreEntriesCount) * 10) / 10
    : null;

  const topComplaintThemes = Array.from(themeCounts.entries())
    .map(([theme, data]) => {
      const negRate = data.count > 0 ? data.negativeCount / data.count : 0;
      let severity: 'low' | 'medium' | 'high' = 'low';
      if (negRate >= 0.4 || data.negativeCount >= 5) severity = 'high';
      else if (negRate >= 0.2) severity = 'medium';

      return {
        theme,
        frequency: data.count,
        severity,
        sentimentImpact: Math.round(negRate * 100)
      };
    })
    .sort((a, b) => b.frequency - a.frequency);

  return {
    averageSentimentScore,
    sentimentScoreScale,
    sentimentDistribution: {
      positive: positiveCount,
      neutral: neutralCount,
      negative: negativeCount
    },
    topComplaintThemes,
    sourceColumns: {
      text: textIdx === -1 ? null : rawHeaders[textIdx],
      score: scoreIdx === -1 ? null : rawHeaders[scoreIdx]
    },
    rowsAnalyzed: positiveCount + neutralCount + negativeCount,
    rowsSkipped,
    warnings
  };
}
