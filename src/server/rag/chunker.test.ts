import { describe, expect, it } from 'vitest';
import { chunkDocument, DEFAULT_CHUNK_OPTIONS, estimateTokens } from './chunker';

const paragraph = (sentences: number, word = 'kelime') =>
  Array.from({ length: sentences }, (_, index) => `${word} ${index} boyunca uzayan bir cumle metni.`).join(' ');

describe('chunkDocument', () => {
  it('bos veya yalnizca bosluk iceren metin icin bos dizi doner', () => {
    expect(chunkDocument('')).toEqual([]);
    expect(chunkDocument('   \n\n\t  ')).toEqual([]);
  });

  it('kisa metni tek parca olarak dondurur', () => {
    const chunks = chunkDocument('Tek cumlelik kisa bir dokuman.');
    expect(chunks).toHaveLength(1);
    expect(chunks[0].index).toBe(0);
    expect(chunks[0].content).toBe('Tek cumlelik kisa bir dokuman.');
    expect(chunks[0].charStart).toBe(0);
  });

  it('parcalarin konum bilgisi orijinal metinle birebir ortusur', () => {
    const text = paragraph(60);
    const chunks = chunkDocument(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(text.slice(chunk.charStart, chunk.charEnd)).toBe(chunk.content);
    }
  });

  it('parca indeksleri sifirdan baslayip kesintisiz artar', () => {
    const chunks = chunkDocument(paragraph(80));
    expect(chunks.map((chunk) => chunk.index)).toEqual(chunks.map((_, index) => index));
  });

  it('parcalar ust siniri asmaz', () => {
    const chunks = chunkDocument(paragraph(120), { maxChars: 500, overlapChars: 100 });
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(500);
    }
  });

  it('ardisik parcalar ortusur', () => {
    const chunks = chunkDocument(paragraph(80), { maxChars: 600, overlapChars: 200 });
    expect(chunks.length).toBeGreaterThan(1);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index].charStart).toBeLessThan(chunks[index - 1].charEnd);
    }
  });

  it('parcalar dokumani bastan sona kapsar', () => {
    const text = paragraph(90);
    const chunks = chunkDocument(text);
    expect(chunks[0].charStart).toBe(0);
    expect(chunks[chunks.length - 1].charEnd).toBe(text.length);
  });

  it('tek segment ust sinirdan uzunsa bolunur', () => {
    const text = 'a'.repeat(5_000);
    const chunks = chunkDocument(text, { maxChars: 400, overlapChars: 50 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(400);
    }
  });

  it('bosluksuz cok uzun metinde sonsuz donguye girmez', () => {
    const chunks = chunkDocument('x'.repeat(20_000), { maxChars: 300, overlapChars: 100 });
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.length).toBeLessThan(500);
  });

  it('CRLF satir sonlarini normalize eder', () => {
    const chunks = chunkDocument('Birinci satir.\r\n\r\nIkinci satir.');
    expect(chunks.every((chunk) => !chunk.content.includes('\r'))).toBe(true);
  });

  it('parca icerigi bosluklardan arindirilmis olarak doner', () => {
    const chunks = chunkDocument('   Basta ve sonda bosluk var.   ');
    expect(chunks[0].content).toBe('Basta ve sonda bosluk var.');
  });

  it('gecersiz secenekleri reddeder', () => {
    expect(() => chunkDocument('metin', { maxChars: 0 })).toThrow();
    expect(() => chunkDocument('metin', { maxChars: 100, overlapChars: 100 })).toThrow();
  });

  it('varsayilan secenekler 09_RAG_Architecture.md araligina uyar', () => {
    expect(DEFAULT_CHUNK_OPTIONS.maxChars).toBeGreaterThanOrEqual(500);
    expect(DEFAULT_CHUNK_OPTIONS.maxChars).toBeLessThanOrEqual(1_000);
    expect(DEFAULT_CHUNK_OPTIONS.overlapChars).toBeLessThan(DEFAULT_CHUNK_OPTIONS.maxChars);
  });

  it('token tahmini uzunlukla artar', () => {
    expect(estimateTokens('kisa')).toBeGreaterThanOrEqual(1);
    expect(estimateTokens('a'.repeat(400))).toBeGreaterThan(estimateTokens('a'.repeat(40)));
  });

  it('kisaltmalardan sonra cumleyi bolmez', () => {
    const text = 'Sozlesme Dr. Ayse Yilmaz tarafindan imzalandi ve vb. maddeler eklendi. Ikinci cumle burada.';
    const chunks = chunkDocument(text, { maxChars: 200, overlapChars: 40 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0].content).toBe(text);
  });

  it('kucuk harfle baslayan Turkce cumleleri de sinir kabul eder', () => {
    const text = Array.from({ length: 40 }, (_, index) => `bu ${index}. maddede odeme kosullari duzenlenmistir.`).join(' ');
    const chunks = chunkDocument(text, { maxChars: 400, overlapChars: 100 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(400);
      expect(text.slice(chunk.charStart, chunk.charEnd)).toBe(chunk.content);
    }
  });

  it('paragraf sinirlarinda boler', () => {
    const text = `${'Birinci paragraf. '.repeat(20)}\n\n${'Ikinci paragraf. '.repeat(20)}`;
    const chunks = chunkDocument(text, { maxChars: 300, overlapChars: 60 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.content.length <= 300)).toBe(true);
  });

  it('ortusme sifir oldugunda parcalar bitisiktir', () => {
    const text = Array.from({ length: 30 }, (_, index) => `Cumle ${index} icerigi burada.`).join(' ');
    const chunks = chunkDocument(text, { maxChars: 200, overlapChars: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index].charStart).toBeGreaterThanOrEqual(chunks[index - 1].charEnd);
    }
  });
});
