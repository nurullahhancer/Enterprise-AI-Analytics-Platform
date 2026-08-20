import express, { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserWithOrganization, listAuditLogs, saveUserDataset } from '../../lib/db';
import { AuthenticatedRequest } from '../index';

// Planlayıcı gerçek bir LLM çağırmamalı: sağlayıcı katmanı sahteleniyor.
// getAiConfiguration "yapılandırılmış" döndürüyor ki route kotayı ve akışı
// gerçek üretimdeki gibi yürütsün.
const generateAiResponse = vi.fn();
vi.mock('../ai/provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ai/provider')>();
  return {
    ...actual,
    getAiConfiguration: () => ({ provider: 'gemini' as const, configured: true, model: 'test-model' }),
    generateAiResponse: (prompt: string) => generateAiResponse(prompt)
  };
});

const { default: nlqRouter } = await import('./nlq');

function aiResponse(text: string) {
  return {
    text,
    provider: 'gemini' as const,
    model: 'test-model',
    usage: { inputTokens: 5, outputTokens: 7, costMicroUsd: 1, estimated: true }
  };
}

describe('NLQ route', () => {
  const app = express();
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const ownerEmail = `nlq-route-${suffix}@example.com`;
  let organizationId = '';

  beforeAll(async () => {
    process.env.ALLOW_EXTERNAL_AI_DATA = 'true';
    organizationId = await createUserWithOrganization(ownerEmail, 'NLQ Owner', 'test-hash', { emailVerified: true });
    await saveUserDataset(
      organizationId,
      'satis.csv',
      [
        'bolge,urun,ciro,tarih',
        'Marmara,Kalem,1000,2026-01-05',
        'Marmara,Defter,500,2026-01-20',
        'Ege,Kalem,700,2026-02-03',
        'Ege,Defter,300,2026-02-14'
      ].join('\n'),
      '',
      4,
      4,
      ownerEmail
    );

    app.use(express.json());
    app.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      req.user = { email: ownerEmail, name: 'NLQ Owner', role: 'admin', token_version: 0 };
      req.organization = {
        organization_id: organizationId,
        organization_name: 'NLQ Test',
        organization_slug: 'nlq-test',
        plan_key: 'starter'
      };
      next();
    });
    app.use('/api/nlq', nlqRouter);
    app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
      res.status(500).json({ error: { code: 'INTERNAL', message: error.message } });
    });
  });

  beforeEach(() => generateAiResponse.mockReset());

  it('kolon katalogunu dondurur', async () => {
    const response = await request(app).get('/api/nlq/columns').expect(200);
    const names = response.body.columns.map((column: { name: string }) => column.name);
    expect(names).toContain('bolge');
    expect(names).toContain('ciro');
    expect(response.body.limits.maxRows).toBeGreaterThan(0);
    expect(generateAiResponse).not.toHaveBeenCalled();
  });

  it('dogal dil sorusunu plana cevirip yurutur', async () => {
    generateAiResponse.mockResolvedValueOnce(aiResponse(JSON.stringify({
      groupBy: ['bolge'],
      aggregate: [{ fn: 'sum', column: 'ciro', as: 'toplam_ciro' }],
      orderBy: [{ column: 'toplam_ciro', direction: 'desc' }],
      limit: 10
    })));

    const response = await request(app)
      .post('/api/nlq/query')
      .send({ question: 'Bolgeye gore toplam ciro nedir?' })
      .expect(200);

    expect(response.body.rowCount).toBe(2);
    expect(response.body.rows[0]).toEqual({ bolge: 'Marmara', toplam_ciro: 1500 });
    expect(response.body.explanation).toContain('grupladım');
    expect(response.body.plan.aggregate[0].fn).toBe('sum');
    expect(response.body.repaired).toBe(false);
  });

  it('sorguyu denetim kaydina yazar', async () => {
    generateAiResponse.mockResolvedValueOnce(aiResponse(JSON.stringify({
      select: [{ column: 'bolge' }], limit: 5
    })));

    await request(app).post('/api/nlq/query').send({ question: 'Bolgeleri listele' }).expect(200);

    const logs = await listAuditLogs(organizationId);
    const entry = logs.find((log: { action: string }) => log.action === 'NLQ Query');
    expect(entry).toBeDefined();
    expect(String(entry.details)).toContain('Bolgeleri listele');
  });

  it('bos soruyu 400 ile reddeder ve LLM cagirmaz', async () => {
    const response = await request(app).post('/api/nlq/query').send({ question: '  ' }).expect(400);
    expect(response.body.error.code).toBe('INVALID_QUESTION');
    expect(generateAiResponse).not.toHaveBeenCalled();
  });

  it('cok uzun soruyu reddeder', async () => {
    const response = await request(app)
      .post('/api/nlq/query')
      .send({ question: 'a'.repeat(600) })
      .expect(400);
    expect(response.body.error.code).toBe('INVALID_QUESTION');
  });

  it('gecersiz plan iki denemede de duzelmezse 422 doner', async () => {
    const invalid = aiResponse(JSON.stringify({ select: [{ column: 'olmayan_kolon' }] }));
    generateAiResponse.mockResolvedValueOnce(invalid).mockResolvedValueOnce(invalid);

    const response = await request(app)
      .post('/api/nlq/query')
      .send({ question: 'Olmayan kolonu getir' })
      .expect(422);

    expect(response.body.error.code).toBe('PLAN_VALIDATION_FAILED');
    expect(generateAiResponse).toHaveBeenCalledTimes(2);
  });

  it('model soruyu cevaplanamaz bulursa 422 doner', async () => {
    generateAiResponse.mockResolvedValueOnce(aiResponse(JSON.stringify({ error: 'Veriyle ilgisiz soru.' })));
    const response = await request(app)
      .post('/api/nlq/query')
      .send({ question: 'Hava nasil?' })
      .expect(422);
    expect(response.body.error.code).toBe('QUESTION_NOT_ANSWERABLE');
  });

  it('veri paylasimi kapaliysa 403 doner', async () => {
    process.env.ALLOW_EXTERNAL_AI_DATA = 'false';
    try {
      const response = await request(app).post('/api/nlq/query').send({ question: 'Toplam ciro' }).expect(403);
      expect(response.body.error.code).toBe('AI_DATA_SHARING_DISABLED');
    } finally {
      process.env.ALLOW_EXTERNAL_AI_DATA = 'true';
    }
  });
});
