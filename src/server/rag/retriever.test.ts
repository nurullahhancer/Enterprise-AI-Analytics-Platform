import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUserWithOrganization, saveDocument } from '../../lib/db';
import { countDocumentChunks } from '../../lib/documentChunksDb';
import { indexDocument } from './indexer';
import {
  buildContextBlock,
  NO_MATCHING_SOURCE,
  retrieveRelevantChunks,
  scoreByKeywords,
  tokenize,
  toSourceReferences
} from './retriever';

afterEach(() => vi.unstubAllEnvs());

const SOZLESME = `Odeme kosullari bu maddede duzenlenmistir. Fatura tarihinden itibaren otuz gun icinde odeme yapilir.
Gec odeme halinde aylik yuzde iki vade farki uygulanir. Vade farki toplam borca eklenir.

Teslimat kosullari ayri bir maddede yer alir. Urunler siparis onayindan sonra bes is gunu icinde sevk edilir.
Sevkiyat masraflari alici tarafindan karsilanir.

Gizlilik yukumlulugu sozlesme suresince ve sonrasinda uc yil boyunca gecerlidir.
Taraflar ticari sirlari ucuncu kisilerle paylasamaz.`;

const IK_POLITIKASI = `Yillik izin hakki calisanin kidemine gore belirlenir. Bir yildan bes yila kadar kidemi olanlar on dort gun izin kullanir.
Bes yildan fazla kidemi olanlar yirmi gun izin kullanir.

Mesai saatleri hafta ici dokuz ile alti arasindadir. Uzaktan calisma haftada iki gun olarak uygulanir.`;

async function seedOrganization(label: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const email = `${label}-${suffix}@example.test`;
  const organizationId = await createUserWithOrganization(email, `${label} owner`, 'test-hash', { emailVerified: true });
  return { organizationId, email };
}

async function seedDocument(organizationId: string, email: string, filename: string, content: string) {
  const documentId = await saveDocument(organizationId, filename, content, 0, email);
  const result = await indexDocument(organizationId, documentId, content, email);
  return { documentId, result };
}

describe('tokenize', () => {
  it('kisa sozcukleri ve noktalama isaretlerini ayiklar', () => {
    expect(tokenize('Odeme, kosullari ve bu madde!')).toEqual(['odeme', 'kosullari', 'madde']);
  });

  it('bos metinde bos dizi doner', () => {
    expect(tokenize('   ,.  ')).toEqual([]);
  });
});

describe('scoreByKeywords', () => {
  const chunk = (id: number, content: string) => ({
    id, documentId: 1, chunkIndex: id, content,
    charStart: 0, charEnd: content.length, tokenEstimate: 1,
    embeddingModel: 'none', embeddingDim: 0, filename: 'test.txt'
  });

  it('nadir sozcuk tasiyan parcayi one alir', () => {
    const chunks = [
      chunk(1, 'genel hukumler ve taraflar arasindaki iliski'),
      chunk(2, 'vade farki hesaplamasi ve gecikme faizi'),
      chunk(3, 'genel hukumler ve taraflar arasindaki bildirim')
    ];
    const ranked = scoreByKeywords(chunks, 'vade farki nasil hesaplanir');
    expect(ranked[0].chunk.id).toBe(2);
  });

  it('cekim eklerine ragmen eslesir', () => {
    const ranked = scoreByKeywords([chunk(1, 'sozlesmede belirtilen kosullar')], 'sozlesme kosullari');
    expect(ranked).toHaveLength(1);
    expect(ranked[0].score).toBeGreaterThan(0);
  });

  it('alakasiz soruda bos doner', () => {
    const ranked = scoreByKeywords([chunk(1, 'teslimat suresi bes is gunu')], 'kurumlar vergisi beyannamesi');
    expect(ranked).toEqual([]);
  });

  it('cok kisa sorgu sozcuklerini yok sayar', () => {
    expect(scoreByKeywords([chunk(1, 'bir metin')], 'bu ve o')).toEqual([]);
  });
});

describe('indexDocument', () => {
  it('parcalari kalici olarak yazar ve dokuman durumunu gunceller', async () => {
    vi.stubEnv('RAG_CHUNK_CHARS', '260');
    vi.stubEnv('RAG_CHUNK_OVERLAP_CHARS', '60');
    const { organizationId, email } = await seedOrganization('rag-index');
    const { result } = await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);

    expect(result.chunkCount).toBeGreaterThan(1);
    expect(result.embeddedCount).toBe(result.chunkCount);
    expect(result.status).toBe('indexed');
    expect(await countDocumentChunks(organizationId)).toBe(result.chunkCount);
  });

  it('yeniden indeksleme parcalari cogaltmaz', async () => {
    const { organizationId, email } = await seedOrganization('rag-reindex');
    const { documentId, result } = await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);

    await indexDocument(organizationId, documentId, SOZLESME, email);
    expect(await countDocumentChunks(organizationId)).toBe(result.chunkCount);
  });

  it('bos dokumani basarisiz olarak isaretler', async () => {
    const { organizationId, email } = await seedOrganization('rag-empty');
    const documentId = await saveDocument(organizationId, 'bos.txt', 'x', 0, email);
    const result = await indexDocument(organizationId, documentId, '    ', email);
    expect(result.status).toBe('failed');
    expect(result.chunkCount).toBe(0);
  });

  it('gomme kapaliyken bile parcalari saklar', async () => {
    vi.stubEnv('EMBEDDING_PROVIDER', 'none');
    const { organizationId, email } = await seedOrganization('rag-noembed');
    const { result } = await seedDocument(organizationId, email, 'ik.txt', IK_POLITIKASI);

    expect(result.chunkCount).toBeGreaterThan(0);
    expect(result.embeddedCount).toBe(0);
    expect(result.status).toBe('partial');
    expect(await countDocumentChunks(organizationId)).toBe(result.chunkCount);
  });
});

describe('retrieveRelevantChunks', () => {
  it('soruyla ilgili parcayi getirir ve etiketler', async () => {
    const { organizationId, email } = await seedOrganization('rag-retrieve');
    await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);

    const result = await retrieveRelevantChunks(organizationId, 'vade farki ne kadar uygulanir');
    expect(result.chunks.length).toBeGreaterThan(0);
    expect(result.chunks[0].tag).toBe('K1');
    expect(result.chunks[0].content.toLocaleLowerCase('tr-TR')).toContain('vade farki');
  });

  it('kiracilar arasinda sizinti yapmaz', async () => {
    const owner = await seedOrganization('rag-tenant-a');
    const other = await seedOrganization('rag-tenant-b');
    await seedDocument(owner.organizationId, owner.email, 'sozlesme.txt', SOZLESME);

    const leaked = await retrieveRelevantChunks(other.organizationId, 'vade farki ne kadar uygulanir');
    expect(leaked.chunks).toEqual([]);
  });

  it('dokuman yokken bos sonuc ve kaynak yok bloku doner', async () => {
    const { organizationId } = await seedOrganization('rag-nodocs');
    const result = await retrieveRelevantChunks(organizationId, 'herhangi bir soru');
    expect(result.chunks).toEqual([]);
    expect(buildContextBlock(result.chunks)).toBe(NO_MATCHING_SOURCE);
  });

  it('topK sinirina uyar', async () => {
    const { organizationId, email } = await seedOrganization('rag-topk');
    await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);
    await seedDocument(organizationId, email, 'ik.txt', IK_POLITIKASI);

    const result = await retrieveRelevantChunks(organizationId, 'izin ve odeme kosullari', { topK: 2 });
    expect(result.chunks).toHaveLength(2);
  });

  it('tek dokumanin baglami ele gecirmesini engeller', async () => {
    const { organizationId, email } = await seedOrganization('rag-diversity');
    await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);
    await seedDocument(organizationId, email, 'ik.txt', IK_POLITIKASI);

    const result = await retrieveRelevantChunks(organizationId, 'kosullar ve gunler', { topK: 6, maxPerDocument: 1 });
    const documentIds = result.chunks.map((chunk) => chunk.documentId);
    expect(new Set(documentIds).size).toBe(documentIds.length);
  });

  it('gomme kapaliyken kelime moduna duser ama sonuc uretir', async () => {
    vi.stubEnv('EMBEDDING_PROVIDER', 'none');
    const { organizationId, email } = await seedOrganization('rag-keyword');
    await seedDocument(organizationId, email, 'ik.txt', IK_POLITIKASI);

    const result = await retrieveRelevantChunks(organizationId, 'yillik izin hakki kac gun');
    expect(result.mode).toBe('keyword');
    expect(result.chunks.length).toBeGreaterThan(0);
  });

  it('baglam karakter siniri asilmaz', async () => {
    const { organizationId, email } = await seedOrganization('rag-context-limit');
    await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);

    const result = await retrieveRelevantChunks(organizationId, 'odeme teslimat gizlilik', { maxContextChars: 300 });
    const totalChars = result.chunks.reduce((total, chunk) => total + chunk.content.length, 0);
    expect(totalChars).toBeLessThanOrEqual(300);
  });

  it('kaynak listesi konum bilgisi ve onizleme tasir', async () => {
    const { organizationId, email } = await seedOrganization('rag-sources');
    await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);

    const result = await retrieveRelevantChunks(organizationId, 'gizlilik yukumlulugu kac yil');
    const sources = toSourceReferences(result.chunks);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources[0]).toMatchObject({ tag: 'K1', filename: 'sozlesme.txt' });
    expect(sources[0].charEnd).toBeGreaterThan(sources[0].charStart);
    expect(sources[0].preview.length).toBeGreaterThan(0);
  });

  it('baglam bloku etiket ve dosya adi icerir', async () => {
    const { organizationId, email } = await seedOrganization('rag-context-block');
    await seedDocument(organizationId, email, 'sozlesme.txt', SOZLESME);

    const result = await retrieveRelevantChunks(organizationId, 'teslimat suresi kac is gunu');
    const block = buildContextBlock(result.chunks);
    expect(block).toContain('[K1]');
    expect(block).toContain('sozlesme.txt');
  });
});
