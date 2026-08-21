import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeFeedbackDataset } from './feedback';
import { classifyTurkishSentiment } from '../turkishSentiment';

const fixturesDir = path.resolve(__dirname, '../__fixtures__');
const yorumlar = readFileSync(path.join(fixturesDir, 'yorumlar.csv'), 'utf-8');

describe('Feedback Specialized Engine', () => {
  it('puan ve yorumdan duygu dagilimi ve temalari cikarir', () => {
    const result = analyzeFeedbackDataset(yorumlar);
    expect(result.averageSentimentScore).not.toBeNull();
    expect(result.sentimentDistribution.positive).toBeGreaterThan(0);
    expect(result.sentimentDistribution.negative).toBeGreaterThan(0);
    expect(result.topComplaintThemes.length).toBeGreaterThan(0);
    expect(result.sourceColumns.score).toBe('puan');
    expect(result.sourceColumns.text).toBe('yorum_metni');
  });

  it('puan olcegini veriden cikarir ve bildirir', () => {
    const result = analyzeFeedbackDataset(yorumlar);
    expect(result.sentimentScoreScale).toBe(5);
  });

  it('esikler olcege gore degisir: 10luk olcekte 4 puan olumlu degildir', () => {
    // Eski surum esigi 5'lik olcege sabitlemisti (>=4 olumlu). 10 uzerinden
    // 4 puan kotudur; sabit esik tam ters sinyal veriyordu.
    const onluk = 'puan,yorum_metni\n4,idare eder\n9,harika\n2,kotu\n8,cok iyi';
    const result = analyzeFeedbackDataset(onluk);
    expect(result.sentimentScoreScale).toBe(10);
    // 9 ve 8 olumlu (>=7), 4 ve 2 olumsuz (<5)
    expect(result.sentimentDistribution.positive).toBe(2);
    expect(result.sentimentDistribution.negative).toBe(2);
  });

  it('puan kolonu yoksa ortalama puan UYDURMAZ', () => {
    // Olculdu: eski surum metinden ((olumlu-olumsuz)/n)*50+50 diye 0-100
    // arasi bir sayi uretiyor ve gercek puanlarla ayni alanda gosteriyordu.
    const csv = 'yorum_metni\nUrun harika kaliteli\nKargo gecikti kotu\nIdare eder';
    const result = analyzeFeedbackDataset(csv);
    expect(result.averageSentimentScore).toBeNull();
    expect(result.sentimentScoreScale).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('PUAN_KOLONU_YOK'))).toBe(true);
    // Metinden duygu dagilimi yine de cikarilabilir.
    expect(result.sentimentDistribution.positive + result.sentimentDistribution.negative).toBeGreaterThan(0);
  });

  it('ne puan ne yorum olan satiri notr saymaz', () => {
    // Ucuncu kolon satirin tamamen bos sayilip CSV ayristiricisinda
    // dusmesini engeller; boylece motorun davranisini olcebiliyoruz.
    const csv = 'puan,yorum_metni,urun\n5,harika,A\n,,B\n1,kotu,C';
    const result = analyzeFeedbackDataset(csv);
    expect(result.rowsAnalyzed).toBe(2);
    expect(result.rowsSkipped).toBe(1);
    expect(result.sentimentDistribution.neutral).toBe(0);
    expect(result.warnings.some((w) => w.startsWith('OLCUM_YOK'))).toBe(true);
  });

  it('yorum kolonu yoksa tema cikaramadigini soyler', () => {
    const csv = 'puan\n5\n4\n2';
    const result = analyzeFeedbackDataset(csv);
    expect(result.warnings.some((w) => w.startsWith('YORUM_KOLONU_YOK'))).toBe(true);
    expect(result.averageSentimentScore).not.toBeNull();
  });

  it('yalnız Türkçe yorum metninden çevrimdışı duygu çıkarır', () => {
    const csv = [
      'yorum,referans',
      '"Ürün gerçekten harika ve çok kaliteli",R-1',
      '"Bu ürünü aldığıma pişman oldum kesinlikle tavsiye etmiyorum",R-2',
      '"Çok memnun kaldım kesinlikle tavsiye ederim",R-3',
      '"Kalitesi çok kötü ve sürekli bağlantı kopuyor",R-4'
    ].join('\n');
    const result = analyzeFeedbackDataset(csv);

    expect(result.sentimentDistribution.positive).toBe(2);
    expect(result.sentimentDistribution.negative).toBe(2);
    expect(result.sentimentDistribution.neutral).toBe(0);
  });

  it('Türkçe karakterli olumlu ve olumsuz örnekleri ayırır', () => {
    expect(classifyTurkishSentiment('Mükemmel bir ürün, çok memnun kaldım').label).toBe('positive');
    expect(classifyTurkishSentiment('Tam bir hayal kırıklığı, aldığıma pişman oldum').label).toBe('negative');
    expect(classifyTurkishSentiment('Kötü değil, gayet iyi').label).toBe('positive');
  });
});
