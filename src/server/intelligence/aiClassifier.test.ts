import { describe, expect, it, vi } from 'vitest';
import type { AiResponse } from '../ai/provider';
import { buildTypeSuggestionPrompt, maskSample, suggestDatasetType, TypeSuggestionError } from './aiClassifier';
import { buildDatasetProfile } from './profiler';

function aiResponse(text: string): AiResponse {
  return {
    text,
    provider: 'gemini',
    model: 'test-model',
    usage: { inputTokens: 10, outputTokens: 5, costMicroUsd: 2, estimated: true }
  };
}

const HEADERLESS_CSV = [
  'a,b,c,d',
  '2026-01-05,10000000146,TR330006100519786457841326,"1.234,56 ₺"',
  '2026-01-06,10000000146,TR580006400001234567890123,"2.500,00 ₺"',
  '2026-01-07,10000000146,TR890010000000000012345678,"890,00 TL"'
].join('\n');

describe('maskSample — hassas degerler modele acik gitmez', () => {
  it('kimlik ve IBAN degerlerini maskeler', () => {
    expect(maskSample('10000000146', ['identity_number_tckn'])).not.toContain('10000000146');
    expect(maskSample('TR330006100519786457841326', ['iban'])).not.toContain('0006100519786457841326');
  });

  it('e-posta adresinde yalnizca alan adini birakir', () => {
    expect(maskSample('ali.yilmaz@sirket.com', ['email'])).toBe('***@sirket.com');
  });

  it('hassas olmayan kisa degeri oldugu gibi birakir', () => {
    expect(maskSample('Kalem', [])).toBe('Kalem');
  });

  it('uzun serbest metni kirpar', () => {
    const long = 'a'.repeat(200);
    expect(maskSample(long, ['free_text']).length).toBeLessThan(70);
  });
});

describe('buildTypeSuggestionPrompt', () => {
  it('kolon adlarini, tipleri ve maskelenmis ornekleri tasir', () => {
    const prompt = buildTypeSuggestionPrompt(buildDatasetProfile(HEADERLESS_CSV));

    expect(prompt).toContain('KOLONLAR');
    expect(prompt).toContain('financial, sales, hr, inventory, operations, customer_feedback, generic_tabular');
    // Ham IBAN ve TCKN prompt icinde bulunmamali.
    expect(prompt).not.toContain('TR330006100519786457841326');
    expect(prompt).not.toContain('10000000146');
  });

  it('emin olunmadiginda generic_tabular demesini soyler', () => {
    const prompt = buildTypeSuggestionPrompt(buildDatasetProfile(HEADERLESS_CSV));
    expect(prompt).toMatch(/Emin değilsen "generic_tabular"/);
  });
});

describe('suggestDatasetType', () => {
  const profile = buildDatasetProfile(HEADERLESS_CSV);

  it('gecerli oneriyi dondurur', async () => {
    const generate = vi.fn(async () => aiResponse('{"type":"financial","reason":"IBAN ve tutar kolonlari var","confidence":"medium"}'));
    const suggestion = await suggestDatasetType(profile, { generate });

    expect(suggestion.type).toBe('financial');
    expect(suggestion.reason).toContain('IBAN');
    expect(suggestion.confidence).toBe('medium');
  });

  it('markdown kod blogundaki JSON u da okur', async () => {
    const generate = vi.fn(async () => aiResponse('```json\n{"type":"sales","reason":"x","confidence":"low"}\n```'));
    const suggestion = await suggestDatasetType(profile, { generate });
    expect(suggestion.type).toBe('sales');
  });

  it('bilinmeyen tur onerisini reddeder', async () => {
    const generate = vi.fn(async () => aiResponse('{"type":"kripto_madencilik","reason":"x","confidence":"high"}'));
    await expect(suggestDatasetType(profile, { generate })).rejects.toMatchObject({ code: 'UNKNOWN_TYPE' });
  });

  it('JSON olmayan yaniti reddeder', async () => {
    const generate = vi.fn(async () => aiResponse('Bence bu bir muhasebe dosyasi.'));
    await expect(suggestDatasetType(profile, { generate })).rejects.toMatchObject({ code: 'SUGGESTION_NOT_JSON' });
  });

  it('modelin "yuksek guven" beyanini orta seviyeye indirir', async () => {
    // Bir oneri, kural motorunun deterministik kanitiyla ayni agirlikta
    // sunulmamalidir.
    const generate = vi.fn(async () => aiResponse('{"type":"hr","reason":"x","confidence":"high"}'));
    const suggestion = await suggestDatasetType(profile, { generate });
    expect(suggestion.confidence).toBe('medium');
  });

  it('gerekce yoksa uydurmaz, belirtir', async () => {
    const generate = vi.fn(async () => aiResponse('{"type":"generic_tabular","confidence":"low"}'));
    const suggestion = await suggestDatasetType(profile, { generate });
    expect(suggestion.reason).toBe('Model gerekçe belirtmedi.');
  });

  it('kolonsuz profilde model cagrilmaz', async () => {
    const generate = vi.fn(async () => aiResponse('{"type":"sales"}'));
    await expect(suggestDatasetType(buildDatasetProfile(''), { generate }))
      .rejects.toBeInstanceOf(TypeSuggestionError);
    expect(generate).not.toHaveBeenCalled();
  });
});
