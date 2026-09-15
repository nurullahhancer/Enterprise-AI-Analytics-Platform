import { columnToDates, columnToNumbers, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { FeedbackSpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndex, semanticColumnIndexOrFallback } from '../semanticMapper';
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
  const min = values.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY);
  const max = values.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY);

  // 0/1 etiketleri ile 0/1/2 üç seviyeli puanlar gerçek veri setlerinde
  // yaygındır. Bunları yalnızca 0 tabanlı, negatif olmayan TAM SAYI değerler
  // açıkça desteklediğinde kabul ederiz; 0-1 arası olasılık gibi sürekli
  // ölçümleri yanlışlıkla puan ölçeğine çevirmeyiz.
  const zeroBasedIntegerScale = min === 0 && values.every((value) => Number.isInteger(value) && value >= 0);
  if (zeroBasedIntegerScale && max <= 1) return 1;
  if (zeroBasedIntegerScale && max <= 2) return 2;
  if (max <= 5) return 5;
  if (max <= 10) return 10;
  if (max <= 100) return 100;
  return null;
}

const THEMES = [
  { key: 'Kargo & Teslimat', keywords: ['kargo', 'teslimat', 'gecikti', 'gecikme', 'paket', 'kutu', 'ezik'] },
  { key: 'Ürün Kalitesi & Malzeme', keywords: ['kalite', 'malzeme', 'plastik', 'kirik', 'bozuk', 'saglam', 'dokusu'] },
  { key: 'Müşteri Hizmetleri & İade', keywords: ['iade', 'musteri temsilcisi', 'ulasmak', 'servis', 'cevap', 'garanti'] },
  { key: 'Fiyat & Performans', keywords: ['fiyat', 'performans', 'pahali', 'uygun', 'degmez', 'kurus'] }
];

const TURKISH_SENTIMENT_MARKERS = new Set([
  'bir', 'bu', 've', 'ile', 'ama', 'fakat', 'ancak', 'cok', 'urun', 'kargo',
  'teslimat', 'iade', 'fiyat', 'musteri', 'iyi', 'kotu', 'harika', 'memnun',
  'tavsiye', 'degil', 'geldi', 'sorun', 'yorum', 'uygulama', 'donuyor',
  'gecikti', 'kaliteli', 'idare', 'eder', 'aldim', 'pisman'
]);

function supportsTurkishSentiment(texts: string[]): boolean {
  const sample = texts.filter((text) => text.trim().length > 0).slice(0, 200);
  if (sample.length === 0) return false;
  const supportedRows = sample.filter((text) => {
    if (/[çğıöşüİ]/u.test(text)) return true;
    const tokens = normalizeTurkishReview(text).match(/[a-z0-9]{2,}/g) ?? [];
    return tokens.some((token) => TURKISH_SENTIMENT_MARKERS.has(token));
  }).length;
  return supportedRows / sample.length >= 0.1;
}

export interface FeedbackTaxonomyTopic { key: string; keywords: string[] }
export interface FeedbackAnalysisOptions { taxonomy?: FeedbackTaxonomyTopic[] }

function safeTaxonomy(options?: FeedbackAnalysisOptions): FeedbackTaxonomyTopic[] {
  const supplied = options?.taxonomy;
  if (!supplied?.length) return THEMES;
  return supplied.slice(0, 50).flatMap((topic) => {
    const key = String(topic.key ?? '').trim().slice(0, 80);
    const keywords = [...new Set((topic.keywords ?? [])
      .map((keyword) => normalizeTurkishReview(String(keyword)).slice(0, 60))
      .filter(Boolean))].slice(0, 30);
    return key && keywords.length > 0 ? [{ key, keywords }] : [];
  });
}

/**
 * Bir konunun siddetinden soz edebilmek icin gereken en az anma sayisi.
 *
 * Uydurulmadi: `engines/rootCause.ts` icindeki `MIN_ROWS_PER_GROUP` ile ayni
 * gerekce — bu kadar az gozlemli bir gruptan oran cikarmak, oranin kendisini
 * degil grup buyuklugunu olcer.
 */
const MIN_MENTIONS_FOR_SEVERITY = 3;

export function analyzeFeedbackDataset(fileContent: string, semanticMapping?: SemanticColumnMapping, options?: FeedbackAnalysisOptions): FeedbackSpecializedAnalysis {
  const themes = safeTaxonomy(options);
  let taxonomySource: FeedbackSpecializedAnalysis['taxonomySource'] = options?.taxonomy?.length ? 'user_defined' : 'default';
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return {
      averageSentimentScore: null,
      sentimentScoreScale: null,
      sentimentMethod: 'unavailable',
      sentimentDistribution: { positive: 0, neutral: 0, negative: 0 },
      topComplaintThemes: [],
      mostMentionedTheme: null,
      mentionedTieThemes: [],
      mostNegativeTheme: null,
      negativeTieThemes: [],
      aspectSentiment: [],
      topicCoverage: { matchedRows: 0, otherRows: 0, otherRatioPct: 0, status: 'POOR' },
      taxonomySource,
      emergingTopics: [],
      otherCandidateTerms: [],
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
  const dateIdx = semanticColumnIndexOrFallback(semanticMapping, 'feedback_date', rawHeaders, headers.findIndex((h) =>
    h.includes('tarih') || h.includes('date') || h.includes('created') || h.includes('timestamp')
  ));
  // Şikâyet/talep veri setinde `issue` veya konu alanı varsa bu değerler,
  // perakende anahtar kelimelerinden daha doğrudan ve denetlenebilir konu
  // kanıtıdır. Kullanıcı tanımlı taksonomi her zaman önceliklidir.
  const structuredTopicIdx = options?.taxonomy?.length
    ? -1
    : semanticColumnIndex(semanticMapping, 'ticket_subject', rawHeaders);
  if (structuredTopicIdx !== -1) taxonomySource = 'structured_column';
  const perRowDates = dateIdx === -1 ? body.map(() => null) : columnToDates(body.map((row) => row[dateIdx] ?? ''));

  let totalScore = 0;
  let scoreEntriesCount = 0;
  let positiveCount = 0;
  let neutralCount = 0;
  let negativeCount = 0;

  const themeCounts = new Map<string, { count: number; positiveCount: number; neutralCount: number; negativeCount: number }>();
  if (structuredTopicIdx === -1) {
    for (const t of themes) {
      themeCounts.set(t.key, { count: 0, positiveCount: 0, neutralCount: 0, negativeCount: 0 });
    }
  }
  let matchedTopicRows = 0;
  const unmatchedTexts: string[] = [];
  const periodRows = new Map<string, number>();
  const periodTopicCounts = new Map<string, Map<string, number>>();
  const periodKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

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
  const textSentimentSupported = textIdx !== -1 && supportsTurkishSentiment(body.map((row) => row[textIdx] ?? ''));
  const sentimentMethod: FeedbackSpecializedAnalysis['sentimentMethod'] = sentimentScoreScale !== null
    ? 'rating'
    : textIdx === -1
      ? 'unavailable'
      : textSentimentSupported
        ? 'turkish_text_model'
        : 'unsupported_language';

  let rowsSkipped = 0;

  body.forEach((row, index) => {
    const rawText = textIdx !== -1 ? (row[textIdx] || '') : '';
    const normalizedText = normalizeTurkishReview(rawText);
    const rating = perRowScores[index];
    const rowPeriod = perRowDates[index] ? periodKey(perRowDates[index]!) : null;
    if (rowPeriod) periodRows.set(rowPeriod, (periodRows.get(rowPeriod) ?? 0) + 1);

    let sentiment: 'positive' | 'neutral' | 'negative' | null = null;

    if (rating !== null && positiveCut !== null && neutralCut !== null) {
      totalScore += rating;
      scoreEntriesCount++;
      if (rating >= positiveCut) sentiment = 'positive';
      else if (rating >= neutralCut) sentiment = 'neutral';
      else sentiment = 'negative';
    } else if (rawText.trim().length > 0 && textSentimentSupported) {
      sentiment = classifyTurkishSentiment(rawText).label;
    }

    // Ne puan ne metin varsa bu satır hakkında hiçbir şey bilmiyoruz.
    // Eskiden "nötr" sayılıyor ve dağılımı sessizce şişiriyordu.
    if (sentiment === null) {
      rowsSkipped += 1;
    } else if (sentiment === 'positive') positiveCount++;
    else if (sentiment === 'negative') negativeCount++;
    else neutralCount++;

    let rowMatchedTopic = false;
    const recordTopic = (topic: string, aspectLabel: 'positive' | 'neutral' | 'negative' | null) => {
      const item = themeCounts.get(topic) ?? { count: 0, positiveCount: 0, neutralCount: 0, negativeCount: 0 };
      item.count++;
      if (aspectLabel === 'negative') item.negativeCount++;
      else if (aspectLabel === 'positive') item.positiveCount++;
      else if (aspectLabel === 'neutral') item.neutralCount++;
      themeCounts.set(topic, item);
      if (rowPeriod) {
        const counts = periodTopicCounts.get(rowPeriod) ?? new Map<string, number>();
        counts.set(topic, (counts.get(topic) ?? 0) + 1);
        periodTopicCounts.set(rowPeriod, counts);
      }
    };

    if (structuredTopicIdx !== -1) {
      const structuredTopic = String(row[structuredTopicIdx] ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (structuredTopic) {
        rowMatchedTopic = true;
        recordTopic(structuredTopic, sentiment);
      }
    }

    const clauses = rawText
      .split(/[.!?;]|\bama\b|\bfakat\b|\bancak\b/iu)
      .map((clause) => clause.trim())
      .filter(Boolean);
    for (const theme of structuredTopicIdx === -1 ? themes : []) {
      // Anahtar eslesmesi TOKEN bazlidir: kisa adaylar tam token, uzunlar
      // token onekiyle eslesir.
      const clauseMatchesKeyword = (normalizedClause: string, keyword: string): boolean => {
        const tokens = normalizedClause.split(' ').filter(Boolean);
        return keyword.length >= 5 ? tokens.some((token) => token.startsWith(keyword)) : tokens.includes(keyword);
      };
      const matchingClause = clauses.find((clause) => {
        const normalizedClause = normalizeTurkishReview(clause);
        return theme.keywords.some((keyword) => clauseMatchesKeyword(normalizedClause, keyword));
      });
      if (matchingClause || theme.keywords.some((k) => normalizedText.includes(k))) {
        rowMatchedTopic = true;
        // Bir yorum birden fazla, hatta zıt duygu taşıyan konu içerebilir.
        // Konu duygu etiketi eşleşen cümlecikten çıkarılır; satır puanı yalnızca
        // konuya özgü metin yoksa güvenli geri dönüş olarak kullanılır.
        // Cumlecik NOTR derse satirin deterministik puan duygusu kullanilir.
        const clauseLabel = matchingClause && textSentimentSupported ? classifyTurkishSentiment(matchingClause).label : null;
        const aspectLabel = clauseLabel === 'neutral' || clauseLabel === null ? sentiment : clauseLabel;
        recordTopic(theme.key, aspectLabel);
      }
    }
    if (rowMatchedTopic) matchedTopicRows += 1;
    else if (normalizedText) unmatchedTexts.push(normalizedText);
  });

  const warnings: string[] = [];
  if (scoreIdx === -1) {
    warnings.push(sentimentMethod === 'turkish_text_model'
      ? 'PUAN_KOLONU_YOK: Puan/yıldız kolonu bulunamadı; ortalama memnuniyet puanı hesaplanmadı. Duygu dağılımı yalnızca Türkçe yorum metinlerinden çıkarıldı.'
      : 'PUAN_KOLONU_YOK: Puan/yıldız kolonu bulunamadı; ortalama memnuniyet puanı ve puana dayalı duygu dağılımı hesaplanamadı.');
  } else if (sentimentScoreScale === null) {
    warnings.push('PUAN_OLCEGI_BELIRSIZ: Puan kolonu bulundu ancak ölçeği (5, 10 veya 100 üzerinden) belirlenemedi; ortalama yorumlanamaz.');
  }
  if (textIdx === -1) {
    warnings.push('YORUM_KOLONU_YOK: Yorum/metin kolonu bulunamadı; şikâyet temaları çıkarılamadı.');
  }
  if (sentimentMethod === 'unsupported_language') {
    warnings.push('DESTEKLENMEYEN_METIN_DILI: Puan kolonu yok ve yorum dili Türkçe duygu modeliyle güvenilir biçimde değerlendirilemedi; duygu sayıları üretilmedi. Konu dağılımı varsa kaynak konu kolonundan hesaplandı.');
  } else if (rowsSkipped > 0) {
    warnings.push(`OLCUM_YOK: ${rowsSkipped} satırda ne puan ne yorum bulunduğu için satır analize katılmadı.`);
  }

  const rowsWithText = body.filter((row) => textIdx !== -1 && (row[textIdx] ?? '').trim().length > 0).length;
  const otherRows = Math.max(0, rowsWithText - matchedTopicRows);
  const otherRatioPct = rowsWithText > 0 ? Math.round((otherRows / rowsWithText) * 1000) / 10 : 0;
  const topicCoverageStatus: FeedbackSpecializedAnalysis['topicCoverage']['status'] =
    rowsWithText === 0 || otherRatioPct > 50 ? 'POOR' : otherRatioPct > 30 ? 'REVIEW' : 'GOOD';
  if (otherRatioPct > 30) {
    warnings.push(`YUKSEK_OTHER_ORANI: Metinlerin %${otherRatioPct.toLocaleString('tr-TR')}'si mevcut konu taksonomisiyle eşleşmedi; taksonomi gözden geçirilmeli veya yeni yükselen konular incelenmelidir.`);
  }

  // Ortalama yalnızca gerçek puanlardan gelir. Metinden puan üretilmez:
  // "olumlu-olumsuz farkı" bir memnuniyet puanı değildir ve gerçek puanlarla
  // aynı alanda gösterilirse iki farklı ölçek karışır.
  const averageSentimentScore = scoreEntriesCount > 0 && sentimentScoreScale !== null
    ? Math.round((totalScore / scoreEntriesCount) * 10) / 10
    : null;

  // "En sık konu" ile "en olumsuz konu" FARKLI sorulardır: ilki mentionCount,
  // ikincisi negativeCount ile seçilir. Eşitlikte tek kazanan uydurulmaz;
  // adaylar tie alanlarında bildirilir. Sıfır frekanslı temalar kart üretmez.
  const activeThemes = Array.from(themeCounts.entries()).filter(([, data]) => data.count > 0);

  const maxMentions = activeThemes.reduce((best, [, data]) => Math.max(best, data.count), 0);
  const mentionedLeaders = activeThemes.filter(([, data]) => data.count === maxMentions && maxMentions > 0);
  const mostMentionedTheme: FeedbackSpecializedAnalysis['mostMentionedTheme'] =
    mentionedLeaders.length === 1 ? { theme: mentionedLeaders[0][0], mentionCount: maxMentions } : null;
  const mentionedTieThemes = mostMentionedTheme === null ? mentionedLeaders.map(([theme]) => theme) : [];
  if (mentionedTieThemes.length > 1) {
    warnings.push(`EN_SIK_KONU_ESITLIK: ${maxMentions} sözle eşit frekanslı birden çok konu var (${mentionedTieThemes.join(', ')}); tek bir "en sık konu" seçilmedi.`);
  }

  const negativeBearing = activeThemes.filter(([, data]) => data.negativeCount > 0);
  const maxNegative = negativeBearing.reduce((best, [, data]) => Math.max(best, data.negativeCount), 0);
  const negativeLeaders = negativeBearing.filter(([, data]) => data.negativeCount === maxNegative);
  let mostNegativeTheme: FeedbackSpecializedAnalysis['mostNegativeTheme'] = null;
  let negativeTieThemes: string[] = [];
  if (negativeLeaders.length === 1) {
    const [theme, data] = negativeLeaders[0];
    mostNegativeTheme = {
      theme,
      negativeCount: data.negativeCount,
      mentionCount: data.count,
      negativeRatePct: Math.round((data.negativeCount / data.count) * 100)
    };
  } else if (negativeLeaders.length > 1) {
    negativeTieThemes = negativeLeaders.map(([theme]) => theme).sort((a, b) => a.localeCompare(b, 'tr'));
    warnings.push(`EN_OLUMSUZ_KONU_ESITLIK: ${maxNegative} olumsuz sözle eşitliğe sahip birden çok konu var (${negativeTieThemes.join(', ')}); tek bir "en olumsuz konu" seçilmedi.`);
  }

  const topComplaintThemes = Array.from(themeCounts.entries())
    .filter(([, data]) => data.count > 0 && data.negativeCount > 0)
    .map(([theme, data]) => {
      /**
       * SIDDET ile HACIM ayri sinyallerdir; tek etikete cokertilmez.
       *
       * Eski kural `negRate >= 0.4 || data.negativeCount >= 5` idi. `||`
       * yuzunden MUTLAK sayi tek basina "yuksek siddet" tetikliyordu.
       * Olculdu: 1.000 kez anilan ve yalnizca 5 olumsuz yorum alan bir konu
       * (%1 olumsuzluk, yani %99 olumlu) "yuksek siddet" etiketi aliyordu.
       * Bir konunun siddeti, o konudan sikayet ETME ORANIDIR; kac kez
       * anildigi ayri bir bilgidir ve `frequency`/`negativeCount` ile zaten
       * doniyor. Ikisini "veya" ile birlestirmek, hacmi siddet diye sunmakti.
       *
       * AZ GOZLEMDEN SIDDET IDDIA EDILMEZ: iki anmanin biri olumsuzsa oran
       * %50 cikar ama bu bir oran degildir. Esik uydurulmadi; bu depoda bir
       * grup hakkinda konusmak icin kullanilan mevcut alt sinir alindi
       * (`engines/rootCause.ts`, MIN_ROWS_PER_GROUP = 3).
       */
      const negRate = data.count > 0 ? data.negativeCount / data.count : 0;
      let severity: 'low' | 'medium' | 'high' = 'low';
      if (data.count >= MIN_MENTIONS_FOR_SEVERITY) {
        if (negRate >= 0.4) severity = 'high';
        else if (negRate >= 0.2) severity = 'medium';
      }

      return {
        theme,
        frequency: data.count,
        negativeCount: data.negativeCount,
        severity,
        sentimentImpact: Math.round(negRate * 100)
      };
    })
    .sort((a, b) => b.frequency - a.frequency || a.theme.localeCompare(b.theme, 'tr'));

  const aspectSentiment = Array.from(themeCounts.entries())
    .filter(([, data]) => data.count > 0)
    .map(([aspect, data]) => {
      const ranked = [
        ['positive', data.positiveCount],
        ['neutral', data.neutralCount],
        ['negative', data.negativeCount]
      ] as const;
      const sorted = [...ranked].sort((left, right) => right[1] - left[1]);
      const dominantSentiment = sorted.length > 1 && sorted[0][1] === sorted[1][1]
        ? (data.positiveCount + data.neutralCount + data.negativeCount === 0 ? 'unknown' as const : 'mixed' as const)
        : sorted[0][0];
      return {
        aspect,
        mentions: data.count,
        positive: data.positiveCount,
        neutral: data.neutralCount,
        negative: data.negativeCount,
        dominantSentiment
      };
    })
    .sort((left, right) => right.mentions - left.mentions);

  const chronologicalPeriods = [...periodRows.keys()].sort();
  const emergingTopics: FeedbackSpecializedAnalysis['emergingTopics'] = [];
  if (chronologicalPeriods.length >= 2) {
    const [previousPeriod, currentPeriod] = chronologicalPeriods.slice(-2);
    const previousRows = periodRows.get(previousPeriod) ?? 0;
    const currentRows = periodRows.get(currentPeriod) ?? 0;
    for (const theme of themes) {
      const previousMentions = periodTopicCounts.get(previousPeriod)?.get(theme.key) ?? 0;
      const currentMentions = periodTopicCounts.get(currentPeriod)?.get(theme.key) ?? 0;
      const previousRate = previousRows > 0 ? previousMentions / previousRows * 100 : 0;
      const currentRate = currentRows > 0 ? currentMentions / currentRows * 100 : 0;
      const rateChangePctPoints = Math.round((currentRate - previousRate) * 10) / 10;
      if (rateChangePctPoints > 0) emergingTopics.push({
        topic: theme.key, previousPeriod, currentPeriod, previousMentions, currentMentions, rateChangePctPoints
      });
    }
    emergingTopics.sort((left, right) => right.rateChangePctPoints - left.rateChangePctPoints);
  }

  const stopwords = new Set(['icin', 'ama', 'fakat', 'ancak', 'cok', 'bir', 'bu', 've', 'ile', 'gibi', 'daha', 'degil', 'olan', 'olarak', 'the', 'and', 'for', 'that', 'this', 'was', 'were']);
  const candidateCounts = new Map<string, number>();
  for (const text of unmatchedTexts) {
    const uniqueTerms = new Set((text.match(/[a-z0-9]{4,}/g) ?? []).filter((term) => !stopwords.has(term)));
    for (const term of uniqueTerms) candidateCounts.set(term, (candidateCounts.get(term) ?? 0) + 1);
  }
  const otherCandidateTerms = [...candidateCounts.entries()]
    .map(([term, frequency]) => ({ term, frequency }))
    .sort((left, right) => right.frequency - left.frequency || left.term.localeCompare(right.term))
    .slice(0, 12);

  return {
    averageSentimentScore,
    sentimentScoreScale,
    sentimentMethod,
    sentimentDistribution: {
      positive: positiveCount,
      neutral: neutralCount,
      negative: negativeCount
    },
        topComplaintThemes,
    mostMentionedTheme,
    mentionedTieThemes,
    mostNegativeTheme,
    negativeTieThemes, aspectSentiment,
    topicCoverage: {
      matchedRows: matchedTopicRows,
      otherRows,
      otherRatioPct,
      status: topicCoverageStatus
    },
    taxonomySource,
    emergingTopics,
    otherCandidateTerms,
    sourceColumns: {
      text: textIdx === -1 ? null : rawHeaders[textIdx],
      score: scoreIdx === -1 ? null : rawHeaders[scoreIdx],
      topic: structuredTopicIdx === -1 ? null : rawHeaders[structuredTopicIdx]
    },
    rowsAnalyzed: positiveCount + neutralCount + negativeCount,
    rowsSkipped,
    warnings
  };
}
