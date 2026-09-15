/**
 * Mevcut dokümanları yeni parça/gömme indeksine taşır.
 *
 * Kullanım:
 *   npx tsx scripts/backfill-document-embeddings.ts [--dry-run] [--force] [--limit=N]
 *
 * Davranış:
 * - Yalnızca indeksi eksik veya bayat olan dokümanları işler (`--force` ile hepsi).
 * - Devam ettirilebilir: yarıda kesilirse yeniden çalıştırmak kaldığı yerden sürer,
 *   çünkü tamamlanmış dokümanlar model kimliğine göre atlanır.
 * - Maliyet tavanı: `--limit` ile tek seferde işlenecek doküman sayısı sınırlanır.
 *
 * Bu script üretim veri tabanına yazar; önce `--dry-run` ile çalıştırın.
 */
import { database } from '../src/lib/database';
import { databaseReady } from '../src/lib/db';
import { embeddingModelIdentity, getEmbeddingConfiguration } from '../src/lib/embeddingConfig';
import { indexDocument } from '../src/server/rag/indexer';

interface DocumentRow {
  id: string | number;
  organization_id: string;
  email: string;
  filename: string;
  content: string;
  status: string | null;
  embedding_model: string | null;
}

function parseArguments(argv: string[]) {
  const limitArgument = argv.find((argument) => argument.startsWith('--limit='));
  const parsedLimit = limitArgument ? Number(limitArgument.split('=')[1]) : Number.NaN;
  return {
    dryRun: argv.includes('--dry-run'),
    force: argv.includes('--force'),
    limit: Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 1_000
  };
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  await databaseReady;

  const config = getEmbeddingConfiguration();
  const identity = embeddingModelIdentity();

  console.log('Gömme yapılandırması:', {
    provider: config.provider,
    model: config.model,
    dimensions: config.dimensions,
    configured: config.configured,
    issue: config.issue
  });
  if (!config.configured) {
    console.warn('Gömme servisi kapalı. Dokümanlar yine de parçalanacak, ancak vektör üretilmeyecek.');
  }

  // RLS altında organizasyon bağlamı gerektiği için dokümanlar organizasyon
  // organizasyon işlenir.
  const organizations = await database.all<{ id: string }>(
    'SELECT id FROM saas_organizations ORDER BY id ASC'
  );

  let scanned = 0;
  let processed = 0;
  let skipped = 0;
  let failed = 0;

  for (const organization of organizations) {
    if (processed >= options.limit) break;

    const documents = await database.tenantTransaction(organization.id, (transaction) => transaction.all<DocumentRow>(
      `SELECT id, organization_id, email, filename, content, status, embedding_model
       FROM user_documents WHERE organization_id = ? ORDER BY id ASC`,
      [organization.id]
    ));

    for (const document of documents) {
      if (processed >= options.limit) break;
      scanned += 1;

      const isFresh = document.status === 'indexed' && document.embedding_model === identity.model;
      if (isFresh && !options.force) {
        skipped += 1;
        continue;
      }

      if (options.dryRun) {
        console.log(`[dry-run] indekslenecek: org=${organization.id} doc=${document.id} ${document.filename}`);
        processed += 1;
        continue;
      }

      try {
        const result = await indexDocument(
          organization.id,
          Number(document.id),
          String(document.content || ''),
          String(document.email || 'system@local')
        );
        processed += 1;
        console.log(`indekslendi: doc=${result.documentId} parça=${result.chunkCount} vektör=${result.embeddedCount} durum=${result.status}`);
      } catch (error) {
        failed += 1;
        console.error(`HATA: doc=${document.id}`, error instanceof Error ? error.message : error);
      }
    }
  }

  console.log('Özet:', { organizations: organizations.length, scanned, processed, skipped, failed, dryRun: options.dryRun });
  await database.close();
  if (failed > 0) process.exitCode = 1;
}

main().catch(async (error) => {
  console.error('Backfill başarısız:', error);
  await database.close().catch(() => undefined);
  process.exit(1);
});
