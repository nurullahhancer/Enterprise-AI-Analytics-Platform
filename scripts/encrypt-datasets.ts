/**
 * MEVCUT ICERIKLERI SIFRELER (YAPILACAK P5).
 *
 * Kapsam: veri setleri, belgeler, belge parcalari ve sohbet mesajlari.
 *
 * Sifreleme devreye alindiginda YENI yazmalar sifrelenir ama eski satirlar duz
 * metin kalir. Bu betik onlari yerinde sifreler.
 *
 * ── NEDEN OTOMATIK DEGIL ────────────────────────────────────────────────────
 *
 * Acilista otomatik calistirilmaz. Sebep: buyuk bir kurulumda tum veri
 * setlerini okuyup yeniden yazmak uzun surer ve acilisi kilitler. Ayrica
 * anahtar YANLIS yapilandirildiysa otomatik calisma, verinin geri
 * cozulemeyecek sekilde sifrelenmesine yol acabilir. Bu bilincli bir karardir.
 *
 * ── GERI ALINAMAZ DEGIL, AMA ANAHTARA BAGLI ─────────────────────────────────
 *
 * Sifrelendikten sonra icerik YALNIZCA `DATA_ENCRYPTION_KEY` ile okunabilir.
 * Anahtar kaybedilirse veri kaybedilir. Calistirmadan once yedek alin.
 *
 * Kullanim:
 *   npm run db:encrypt-datasets -- --dry-run   (yalnizca sayar)
 *   npm run db:encrypt-datasets                 (yazar)
 */

import { database } from '../src/lib/database';
import { databaseReady } from '../src/lib/db';
import {
  encryptDatasetContent,
  isDatasetEncryptionConfigured,
  isEncryptedContent
} from '../src/lib/datasetEncryption';
import logger from '../src/lib/logger';

async function main(): Promise<void> {
  const denemeModu = process.argv.includes('--dry-run');

  if (!isDatasetEncryptionConfigured()) {
    console.error(
      'DATA_ENCRYPTION_KEY tanımlı değil. Şifreleme yapılamaz; önce anahtarı ayarlayın.'
    );
    process.exitCode = 1;
    return;
  }

  await databaseReady;

  // Kiracı listesi RLS DISINDA okunur (organizasyon dizini kiracıya ait
  // degildir); her kiracının satirlari KENDI baglaminda islenir.
  const organizasyonlar = await database.all<{ id: string }>('SELECT id FROM saas_organizations');

  const sayac: Record<string, { incelenen: number; sifrelenen: number }> = {};
  const say = (tablo: string) => (sayac[tablo] ??= { incelenen: 0, sifrelenen: 0 });

  for (const organizasyon of organizasyonlar) {
    await database.tenantTransaction(organizasyon.id, async (transaction) => {
      // ── Veri setleri ────────────────────────────────────────────────────
      const veriSetleri = await transaction.all<{ id: number; file_content: string }>(
        'SELECT id, file_content FROM user_datasets_v2 WHERE organization_id = ?',
        [organizasyon.id]
      );
      for (const satir of veriSetleri) {
        const s = say('user_datasets_v2');
        s.incelenen += 1;
        if (isEncryptedContent(satir.file_content)) continue;
        s.sifrelenen += 1;
        if (denemeModu) continue;
        // `content_bytes` de doldurulur: sifreli uzunluk muhasebeye girmemeli.
        await transaction.run(
          'UPDATE user_datasets_v2 SET file_content = ?, content_bytes = ? WHERE id = ? AND organization_id = ?',
          [
            encryptDatasetContent(satir.file_content),
            Buffer.byteLength(satir.file_content ?? '', 'utf8'),
            satir.id,
            organizasyon.id
          ]
        );
      }

      // ── Belgeler ────────────────────────────────────────────────────────
      const belgeler = await transaction.all<{ id: number; content: string }>(
        'SELECT id, content FROM user_documents WHERE organization_id = ?',
        [organizasyon.id]
      );
      for (const satir of belgeler) {
        const s = say('user_documents');
        s.incelenen += 1;
        if (isEncryptedContent(satir.content)) continue;
        s.sifrelenen += 1;
        if (denemeModu) continue;
        // Kota KARAKTER, maliyet BAYT olcer; ikisi de gercek degerden gelir.
        await transaction.run(
          'UPDATE user_documents SET content = ?, content_chars = ?, content_bytes = ? WHERE id = ? AND organization_id = ?',
          [
            encryptDatasetContent(satir.content),
            (satir.content ?? '').length,
            Buffer.byteLength(satir.content ?? '', 'utf8'),
            satir.id,
            organizasyon.id
          ]
        );
      }

      // ── Belge parcalari ─────────────────────────────────────────────────
      //
      // Parcalar belgenin AYNI metnini tasir; belgeyi sifreleyip parcalari
      // acik birakmak korumayi anlamsiz kilardi.
      const parcalar = await transaction.all<{ id: number; content: string }>(
        'SELECT id, content FROM document_chunks WHERE organization_id = ?',
        [organizasyon.id]
      );
      for (const satir of parcalar) {
        const s = say('document_chunks');
        s.incelenen += 1;
        if (isEncryptedContent(satir.content)) continue;
        s.sifrelenen += 1;
        if (denemeModu) continue;
        await transaction.run(
          'UPDATE document_chunks SET content = ? WHERE id = ? AND organization_id = ?',
          [encryptDatasetContent(satir.content), satir.id, organizasyon.id]
        );
      }

      // ── Sohbet mesajlari ────────────────────────────────────────────────
      const mesajlar = await transaction.all<{ id: string; content: string }>(
        'SELECT id, content FROM chat_messages WHERE organization_id = ?',
        [organizasyon.id]
      );
      for (const satir of mesajlar) {
        const s = say('chat_messages');
        s.incelenen += 1;
        if (isEncryptedContent(satir.content)) continue;
        s.sifrelenen += 1;
        if (denemeModu) continue;
        await transaction.run(
          'UPDATE chat_messages SET content = ? WHERE id = ? AND organization_id = ?',
          [encryptDatasetContent(satir.content), satir.id, organizasyon.id]
        );
      }
    });
  }

  const toplamIncelenen = Object.values(sayac).reduce((t, s) => t + s.incelenen, 0);
  const toplamSifrelenen = Object.values(sayac).reduce((t, s) => t + s.sifrelenen, 0);

  logger.info(denemeModu ? 'Deneme modu: hiçbir satır yazılmadı.' : 'İçerikler şifrelendi.', {
    organizations: organizasyonlar.length,
    inspected: toplamIncelenen,
    encrypted: toplamSifrelenen,
    byTable: sayac
  });
  for (const [tablo, s] of Object.entries(sayac)) {
    console.log(`  ${tablo.padEnd(20)} ${s.incelenen} incelendi, ${s.sifrelenen} şifrelen${denemeModu ? 'ecek' : 'di'}`);
  }
  console.log(
    `${denemeModu ? '[deneme] ' : ''}TOPLAM: ${toplamIncelenen} kayıt incelendi, ${toplamSifrelenen} tanesi şifrelen${denemeModu ? 'ecek' : 'di'}.`
  );
}

main().catch((error) => {
  logger.error('Veri seti şifreleme başarısız oldu.', { error });
  console.error(error);
  process.exitCode = 1;
});
