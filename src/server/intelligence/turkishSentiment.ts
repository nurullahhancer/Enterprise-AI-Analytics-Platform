import modelData from './models/turkish-sentiment-model.json';

export type TurkishSentiment = 'positive' | 'neutral' | 'negative';

type FeatureTuple = [token: string, idf: number, weight: number];
interface ModelBlock { features: FeatureTuple[] }
interface SentimentModel {
  version: string;
  intercept: number;
  negativeThreshold: number;
  positiveThreshold: number;
  word: ModelBlock;
  char: ModelBlock;
}

const model = modelData as unknown as SentimentModel;
let wordFeatures: Map<string, [number, number]> | null = null;
let charFeatures: Map<string, [number, number]> | null = null;

function featureMap(block: ModelBlock): Map<string, [number, number]> {
  return new Map(block.features.map(([token, idf, weight]) => [token, [idf, weight]]));
}

/** scikit-learn strip_accents="unicode" + lowercase ile aynı sıra. */
export function normalizeTurkishReview(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function wordNgrams(text: string): string[] {
  const words = normalizeTurkishReview(text).match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  const result = [...words];
  for (let index = 0; index + 1 < words.length; index += 1) {
    result.push(`${words[index]} ${words[index + 1]}`);
  }
  return result;
}

/** scikit-learn char_wb (3-5) üretimi. */
function charNgrams(text: string): string[] {
  const result: string[] = [];
  for (const word of normalizeTurkishReview(text).split(' ').filter(Boolean)) {
    const padded = ` ${word} `;
    for (let length = 3; length <= 5; length += 1) {
      let offset = 0;
      result.push(padded.slice(offset, offset + length));
      while (offset + length < padded.length) {
        offset += 1;
        result.push(padded.slice(offset, offset + length));
      }
      if (offset === 0) break;
    }
  }
  return result;
}

function blockScore(tokens: string[], features: Map<string, [number, number]>): number {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    if (features.has(token)) counts.set(token, (counts.get(token) ?? 0) + 1);
  }

  const weighted: Array<[value: number, coefficient: number]> = [];
  let squaredNorm = 0;
  for (const [token, count] of counts) {
    const [idf, coefficient] = features.get(token)!;
    const value = (1 + Math.log(count)) * idf;
    squaredNorm += value * value;
    weighted.push([value, coefficient]);
  }
  if (squaredNorm === 0) return 0;
  const norm = Math.sqrt(squaredNorm);
  return weighted.reduce((sum, [value, coefficient]) => sum + (value / norm) * coefficient, 0);
}

export interface TurkishSentimentPrediction {
  label: TurkishSentiment;
  positiveProbability: number;
  model: string;
}

export function classifyTurkishSentiment(text: string): TurkishSentimentPrediction {
  wordFeatures ??= featureMap(model.word);
  charFeatures ??= featureMap(model.char);
  const normalized = normalizeTurkishReview(text);
  const decision = model.intercept
    + blockScore(wordNgrams(text), wordFeatures)
    + blockScore(charNgrams(text), charFeatures);
  const positiveProbability = 1 / (1 + Math.exp(-decision));
  // Türkçede sıfat + "değil" yapısı anlamı tersine çevirir. Bu iki yaygın,
  // yüksek kesinlikli kalıp eğitim örneklerinde az olduğu için istatistiksel
  // model bazen kaçırıyor; açık dilbilgisi kuralı belirsizliği giderir.
  const explicitPositiveNegation = normalized.includes('kotu degil') || normalized.includes('fena degil');
  const label: TurkishSentiment = explicitPositiveNegation
    ? 'positive'
    : positiveProbability >= model.positiveThreshold
    ? 'positive'
    : positiveProbability <= model.negativeThreshold
      ? 'negative'
      : 'neutral';
  return {
    label,
    positiveProbability: explicitPositiveNegation ? Math.max(0.75, Math.round(positiveProbability * 10_000) / 10_000) : Math.round(positiveProbability * 10_000) / 10_000,
    model: model.version
  };
}
