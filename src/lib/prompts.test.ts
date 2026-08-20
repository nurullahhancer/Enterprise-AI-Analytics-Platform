import { describe, expect, it } from 'vitest';
import { cleanAssistantAnswer } from './prompts';

describe('cleanAssistantAnswer', () => {
  it('cleans initial self-generated Q&A prefix when dialogue format is not requested', () => {
    const answer = cleanAssistantAnswer('Soru: Gelecek ay ne olur?\nCevap: Yaklaşık 120 satış bekleniyor.');
    expect(answer).toBe('Yaklaşık 120 satış bekleniyor.');
  });

  it('removes hidden thinking blocks and keeps a normal direct answer unchanged', () => {
    const answer = cleanAssistantAnswer('<think>Kendime birkaç soru sorayım.</think>Satışlarda artış bekleniyor.');
    expect(answer).toBe('Satışlarda artış bekleniyor.');
  });

  it('allows a dialogue format when the user explicitly requests it', () => {
    const source = 'Soru: Satış nedir?\nCevap: Gerçekleşen işlemlerin toplamıdır.';
    expect(cleanAssistantAnswer(source, true)).toBe(source);
  });

  it('preserves valid questions, transition sentences, and markdown tables', () => {
    const responseWithQuestionsAndTable = `Satışlar yükseliyor. Peki bu ne anlama geliyor? Stok hazırlığını artırın.
Vade farkı uygulanmalı mı? Evet, 30 günü aşan vadelerde %2 vade farkı önerilir.

| Metrik | Değer | Durum? |
|---|---|---|
| Ciro | ₺100.000 | Başarılı? |`;

    const answer = cleanAssistantAnswer(responseWithQuestionsAndTable);
    expect(answer).toBe(responseWithQuestionsAndTable);
  });
});
