import { describe, expect, it, vi } from 'vitest';
import type { AiResponse } from '../ai/provider';
import { extractJsonObject, generateQueryPlan, NlqPlannerError } from './planner';
import { ColumnCatalogEntry } from './planSchema';

const CATALOG: ColumnCatalogEntry[] = [
  { name: 'bolge', type: 'categorical' },
  { name: 'urun', type: 'categorical' },
  { name: 'ciro', type: 'currency' },
  { name: 'adet', type: 'numeric' },
  { name: 'tarih', type: 'datetime' }
];

function aiResponse(text: string): AiResponse {
  return {
    text,
    provider: 'gemini',
    model: 'test-model',
    usage: { inputTokens: 10, outputTokens: 20, costMicroUsd: 5, estimated: true }
  };
}

/** Sirayla verilen yanitlari donduren sahte LLM. */
function scriptedGenerator(...responses: string[]) {
  const calls: string[] = [];
  const fn = vi.fn(async (prompt: string) => {
    calls.push(prompt);
    const next = responses.shift();
    if (next === undefined) throw new Error('Beklenmeyen ek LLM cagrisi');
    return aiResponse(next);
  });
  return { fn, calls };
}

const VALID_PLAN = JSON.stringify({
  groupBy: ['bolge'],
  aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam_ciro' }],
  orderBy: [{ column: 'toplam_ciro', direction: 'desc' }],
  limit: 10
});

describe('extractJsonObject', () => {
  it('duz JSON metnini ayristirir', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });

  it('markdown kod blogunu temizler', () => {
    expect(extractJsonObject('```json\n{"a":2}\n```')).toEqual({ a: 2 });
  });

  it('cevresindeki aciklama metnini yok sayar', () => {
    expect(extractJsonObject('Iste plan:\n{"a":3}\nUmarim yardimci olur.')).toEqual({ a: 3 });
  });

  it('JSON bulunamazsa PLAN_NOT_JSON firlatir', () => {
    try {
      extractJsonObject('bu bir plan degil');
      throw new Error('hata bekleniyordu');
    } catch (error) {
      expect(error).toBeInstanceOf(NlqPlannerError);
      expect((error as NlqPlannerError).code).toBe('PLAN_NOT_JSON');
    }
  });
});

describe('generateQueryPlan — mutlu yol', () => {
  it('gecerli plani tek cagrida dondurur', async () => {
    const { fn } = scriptedGenerator(VALID_PLAN);
    const result = await generateQueryPlan('Bolgeye gore toplam ciro nedir?', CATALOG, { generate: fn });

    expect(result.attempts).toBe(1);
    expect(result.repaired).toBe(false);
    expect(result.plan.groupBy).toEqual(['bolge']);
    expect(result.plan.aggregate[0].as).toBe('toplam_ciro');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('istemde kolon katalogunu ve soruyu tasir', async () => {
    const { fn, calls } = scriptedGenerator(VALID_PLAN);
    await generateQueryPlan('Ege bolgesinde ne kadar sattik?', CATALOG, {
      generate: fn,
      sampleValues: { bolge: ['Ege', 'Marmara'] },
      datasetName: 'satislar.csv'
    });

    expect(calls[0]).toContain('Ege bolgesinde ne kadar sattik?');
    expect(calls[0]).toContain('- bolge (kategorik metin)');
    expect(calls[0]).toContain('örnek değerler: Ege, Marmara');
    expect(calls[0]).toContain('satislar.csv');
  });

  it('modelin notes alanini korur', async () => {
    const withNotes = JSON.stringify({
      select: [{ column: 'bolge' }],
      notes: 'Yalnizca bolge kolonu istendi.'
    });
    const { fn } = scriptedGenerator(withNotes);
    const result = await generateQueryPlan('Bolgeleri listele', CATALOG, { generate: fn });
    expect(result.notes).toBe('Yalnizca bolge kolonu istendi.');
  });
});

describe('generateQueryPlan — tek duzeltme denemesi', () => {
  it('gecersiz plandan sonra hata listesiyle yeniden dener', async () => {
    const invalid = JSON.stringify({ select: [{ column: 'olmayan_kolon' }] });
    const { fn, calls } = scriptedGenerator(invalid, VALID_PLAN);

    const result = await generateQueryPlan('Ne kadar sattik?', CATALOG, { generate: fn });

    expect(result.attempts).toBe(2);
    expect(result.repaired).toBe(true);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(calls[1]).toContain('UNKNOWN_COLUMN');
    expect(calls[1]).toContain('olmayan_kolon');
  });

  it('iki deneme de basarisizsa PLAN_VALIDATION_FAILED firlatir', async () => {
    const invalid = JSON.stringify({ select: [{ column: 'yok' }] });
    const { fn } = scriptedGenerator(invalid, invalid);

    await expect(generateQueryPlan('Sacma bir soru', CATALOG, { generate: fn }))
      .rejects.toMatchObject({ code: 'PLAN_VALIDATION_FAILED' });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('ikinci denemeden fazla cagri yapmaz', async () => {
    const invalid = JSON.stringify({ select: [{ column: 'yok' }] });
    const fn = vi.fn(async () => aiResponse(invalid));
    await generateQueryPlan('Soru', CATALOG, { generate: fn }).catch(() => undefined);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('iki cagrinin kullanimini toplar', async () => {
    const invalid = JSON.stringify({ select: [{ column: 'yok' }] });
    const { fn } = scriptedGenerator(invalid, VALID_PLAN);
    const result = await generateQueryPlan('Soru', CATALOG, { generate: fn });
    expect(result.usage.inputTokens).toBe(20);
    expect(result.usage.outputTokens).toBe(40);
    expect(result.rawResponses).toHaveLength(2);
  });
});

describe('generateQueryPlan — reddetme ve girdi dogrulama', () => {
  it('model soruyu cevaplanamaz bulursa QUESTION_NOT_ANSWERABLE firlatir', async () => {
    const { fn } = scriptedGenerator(JSON.stringify({ error: 'Bu soru veri setiyle ilgili degil.' }));
    await expect(generateQueryPlan('Hava nasil?', CATALOG, { generate: fn }))
      .rejects.toMatchObject({ code: 'QUESTION_NOT_ANSWERABLE' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('bos soruyu LLM cagrisi yapmadan reddeder', async () => {
    const fn = vi.fn(async () => aiResponse(VALID_PLAN));
    await expect(generateQueryPlan('   ', CATALOG, { generate: fn }))
      .rejects.toMatchObject({ code: 'EMPTY_QUESTION' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('bos katalogu LLM cagrisi yapmadan reddeder', async () => {
    const fn = vi.fn(async () => aiResponse(VALID_PLAN));
    await expect(generateQueryPlan('Soru', [], { generate: fn }))
      .rejects.toMatchObject({ code: 'EMPTY_CATALOG' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('JSON olmayan yanitta PLAN_NOT_JSON firlatir', async () => {
    const { fn } = scriptedGenerator('Uzgunum, bunu yapamam.');
    await expect(generateQueryPlan('Soru', CATALOG, { generate: fn }))
      .rejects.toMatchObject({ code: 'PLAN_NOT_JSON' });
  });
});

describe('generateQueryPlan — guvenlik', () => {
  it('SQL enjeksiyon denemesi plan dogrulamasindan gecemez', async () => {
    const malicious = JSON.stringify({
      select: [{ column: "ciro; DROP TABLE users; --" }]
    });
    const { fn } = scriptedGenerator(malicious, malicious);
    await expect(generateQueryPlan('Tabloyu sil', CATALOG, { generate: fn }))
      .rejects.toMatchObject({ code: 'PLAN_VALIDATION_FAILED' });
  });

  it('semada olmayan alanlar plana tasinmaz', async () => {
    const extra = JSON.stringify({
      select: [{ column: 'bolge' }],
      rawSql: 'SELECT * FROM users',
      tables: ['users']
    });
    const { fn } = scriptedGenerator(extra);
    const result = await generateQueryPlan('Bolgeleri listele', CATALOG, { generate: fn });
    expect(Object.keys(result.plan).sort()).toEqual(
      ['aggregate', 'filters', 'groupBy', 'having', 'limit', 'orderBy', 'select', 'timeColumn', 'timeGrain'].sort()
    );
    expect(JSON.stringify(result.plan)).not.toContain('rawSql');
  });
});
