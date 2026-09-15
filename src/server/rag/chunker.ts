/**
 * Doküman parçalama (chunking).
 *
 * Tasarım kuralları:
 * - Parçalar cümle/paragraf sınırlarına saygı gösterir; mümkün olduğunca kelime
 *   ortasından bölmez.
 * - Ardışık parçalar örtüşür, böylece sınıra denk gelen bir bilgi kaybolmaz.
 *   Cümle sınırı hiç bulunmayan metinlerde (tek uzun blok) örtüşme, önceki
 *   parçanın kuyruğundan sentetik olarak üretilir.
 * - Hiçbir parça `maxChars` sınırını aşmaz.
 * - Her parça orijinal metindeki tam konumunu (charStart/charEnd) taşır; alıntı
 *   gösterimi ve "kaynağı aç" davranışı buna dayanır.
 * - Saf fonksiyon: ağ, veri tabanı veya ortam değişkeni bağımlılığı yoktur.
 */

export interface DocumentChunk {
  index: number;
  content: string;
  charStart: number;
  charEnd: number;
  tokenEstimate: number;
}

export interface ChunkOptions {
  /** Bir parçanın aşamayacağı üst sınır (karakter). */
  maxChars?: number;
  /** Ardışık parçaların hedeflenen örtüşme miktarı (karakter). */
  overlapChars?: number;
  /** Bu uzunluğun altındaki son parça, sığıyorsa bir öncekine eklenir. */
  minChars?: number;
}

export const DEFAULT_CHUNK_OPTIONS: Required<ChunkOptions> = {
  maxChars: 800,
  overlapChars: 150,
  minChars: 120
};

interface Segment {
  text: string;
  start: number;
  end: number;
}

/** Yaklaşık token sayısı. provider.ts içindeki tahmin yöntemiyle tutarlıdır. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Nokta sonrası bölmeyi engelleyen Türkçe kısaltmalar. Bunlar olmadan
 * "Dr. Ayşe" veya "vb. konular" yanlış yerden bölünür.
 */
const ABBREVIATIONS = new Set([
  'vb', 'vs', 'bkz', 'bkz', 'ör', 'örn', 'dr', 'doç', 'prof', 'sn', 'sy', 'no',
  'av', 'mah', 'cad', 'sok', 'apt', 'ltd', 'şti', 'a.ş', 'as', 'tl', 'kdv',
  'md', 'fıkra', 'bl', 'ss', 'yy', 'age', 'agm', 'çev', 'haz', 'ed'
]);

function isAbbreviation(textBeforePunctuation: string): boolean {
  const match = /([\p{L}.]+)$/u.exec(textBeforePunctuation);
  if (!match) return false;
  const token = match[1].toLocaleLowerCase('tr-TR').replace(/\.$/, '');
  // Tek harflik gövdeler baş harf kısaltmasıdır (ör. "M. Ali").
  if (token.length === 1) return true;
  return ABBREVIATIONS.has(token);
}

/**
 * Metni cümle/paragraf benzeri parçalara ayırır ve her birinin orijinal
 * konumunu korur.
 */
function splitIntoSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  const boundary = /[.!?…]+[\s]+|\n{2,}/gu;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = boundary.exec(text)) !== null) {
    const isParagraphBreak = match[0].startsWith('\n');
    if (!isParagraphBreak && isAbbreviation(text.slice(cursor, match.index))) continue;

    const end = match.index + match[0].length;
    const slice = text.slice(cursor, end);
    if (slice.trim()) segments.push({ text: slice, start: cursor, end });
    cursor = end;
  }
  const tail = text.slice(cursor);
  if (tail.trim()) segments.push({ text: tail, start: cursor, end: text.length });

  return segments;
}

/**
 * Tek başına adımdan uzun bir segmenti böler.
 * Adım `maxChars - overlapChars` olarak seçilir; böylece paketleyici parçanın
 * önüne örtüşme ekleyebilse bile üst sınır aşılmaz.
 */
function splitOversizedSegment(segment: Segment, step: number): Segment[] {
  if (segment.text.length <= step) return [segment];

  const pieces: Segment[] = [];
  let offset = 0;
  while (offset < segment.text.length) {
    const remaining = segment.text.length - offset;
    if (remaining <= step) {
      pieces.push({ text: segment.text.slice(offset), start: segment.start + offset, end: segment.end });
      break;
    }
    const window = segment.text.slice(offset, offset + step);
    // Kelime ortasından bölmemek için son boşluğu ara; parçanın en az yarısını
    // dolduran bir boşluk kabul edilir, yoksa sert kesim yapılır.
    const lastSpace = window.lastIndexOf(' ');
    const cut = lastSpace > step * 0.5 ? lastSpace + 1 : step;
    pieces.push({
      text: segment.text.slice(offset, offset + cut),
      start: segment.start + offset,
      end: segment.start + offset + cut
    });
    offset += cut;
  }
  return pieces;
}

/** Bir segmentin son `overlapChars` karakterinden sentetik örtüşme segmenti üretir. */
function syntheticOverlap(segment: Segment, overlapChars: number): Segment | null {
  if (overlapChars <= 0 || segment.text.length <= 1) return null;
  const tailLength = Math.min(overlapChars, segment.text.length - 1);
  let cut = segment.text.length - tailLength;
  // Kelime ortasından başlamamak için ileri doğru ilk boşluğa kay.
  const space = segment.text.indexOf(' ', cut);
  if (space !== -1 && space < segment.text.length - 1 && space - cut < tailLength / 2) cut = space + 1;
  if (cut <= 0 || cut >= segment.text.length) return null;
  return { text: segment.text.slice(cut), start: segment.start + cut, end: segment.end };
}

/**
 * Yeni parçanın başına konacak örtüşmeyi hesaplar.
 * Gerçek segmentlerden örtüşme çıkmıyorsa (tek segmentlik tampon) son
 * segmentin kuyruğundan sentetik bir örtüşme üretilir.
 */
function buildOverlap(buffer: Segment[], overlapChars: number, budget: number): Segment[] {
  if (overlapChars <= 0 || buffer.length === 0) return [];

  const tail: Segment[] = [];
  let total = 0;
  for (let index = buffer.length - 1; index >= 1; index -= 1) {
    const candidate = buffer[index];
    if (total + candidate.text.length > overlapChars) break;
    tail.unshift(candidate);
    total += candidate.text.length;
  }

  if (tail.length === 0) {
    const synthetic = syntheticOverlap(buffer[buffer.length - 1], overlapChars);
    if (synthetic) {
      tail.push(synthetic);
      total = synthetic.text.length;
    }
  }

  // Örtüşme, sıradaki segmentle birlikte üst sınırı aşmamalı.
  while (tail.length > 0 && total > budget) {
    total -= tail[0].text.length;
    tail.shift();
  }
  return tail;
}

function toChunk(buffer: Segment[], index: number): DocumentChunk | null {
  if (buffer.length === 0) return null;
  const raw = buffer.map((segment) => segment.text).join('');
  const content = raw.trim();
  if (!content) return null;

  // trim() ile kırpılan boşlukları konum bilgisine yansıt.
  const leading = raw.length - raw.trimStart().length;
  const trailing = raw.length - raw.trimEnd().length;
  const charStart = buffer[0].start + leading;
  const charEnd = buffer[buffer.length - 1].end - trailing;

  return { index, content, charStart, charEnd, tokenEstimate: estimateTokens(content) };
}

/**
 * Dokümanı örtüşen parçalara böler.
 * Boş veya yalnızca boşluktan oluşan metin için boş dizi döner.
 */
export function chunkDocument(content: string, options: ChunkOptions = {}): DocumentChunk[] {
  const { maxChars, overlapChars, minChars } = { ...DEFAULT_CHUNK_OPTIONS, ...options };
  if (maxChars <= 0) throw new Error('maxChars pozitif olmalıdır.');
  if (overlapChars < 0) throw new Error('overlapChars negatif olamaz.');
  if (overlapChars >= maxChars) throw new Error('overlapChars, maxChars değerinden küçük olmalıdır.');

  const normalized = content.replace(/\r\n/g, '\n').replace(/\0/g, '');
  if (!normalized.trim()) return [];

  const step = Math.max(1, maxChars - overlapChars);
  const segments = splitIntoSegments(normalized).flatMap((segment) => splitOversizedSegment(segment, step));

  const chunks: DocumentChunk[] = [];
  let buffer: Segment[] = [];
  let bufferLength = 0;

  for (const segment of segments) {
    if (bufferLength > 0 && bufferLength + segment.text.length > maxChars) {
      const chunk = toChunk(buffer, chunks.length);
      if (chunk) chunks.push(chunk);
      buffer = buildOverlap(buffer, overlapChars, maxChars - segment.text.length);
      bufferLength = buffer.reduce((total, item) => total + item.text.length, 0);
    }
    buffer.push(segment);
    bufferLength += segment.text.length;
  }

  const last = toChunk(buffer, chunks.length);
  if (last) {
    const previous = chunks[chunks.length - 1];
    const mergedLength = previous ? last.charEnd - previous.charStart : 0;
    if (previous && last.content.length < minChars && last.charEnd > previous.charEnd && mergedLength <= maxChars) {
      const merged = normalized.slice(previous.charStart, last.charEnd).trim();
      chunks[chunks.length - 1] = {
        ...previous,
        content: merged,
        charEnd: last.charEnd,
        tokenEstimate: estimateTokens(merged)
      };
    } else if (!previous || last.charEnd > previous.charEnd) {
      chunks.push(last);
    }
  }

  return chunks;
}
