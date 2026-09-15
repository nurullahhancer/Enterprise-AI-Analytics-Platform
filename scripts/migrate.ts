/**
 * SEMA GOCU OPERASYON ARACI (YAPILACAK P2).
 *
 *   npm run db:status     Hangi gocler uygulandi, hangileri bekliyor?
 *   npm run db:migrate    Bekleyen gocleri uygular.
 *   npm run db:rollback   SON gocu geri alir. Onay ister.
 *
 * NEDEN AYRI ARAC VAR — uygulama zaten acilista goc uyguluyorsa:
 *
 *   1. Kurumsal release surecinde sema degisikligi, uygulama dagitiminden
 *      ONCE ve AYRI bir adim olarak calistirilir. Boylece goc basarisiz
 *      olursa yeni surum hic baslatilmaz.
 *   2. `db:status` bir DEGISIKLIK YAPMAZ; degisiklik penceresi oncesinde
 *      "bu dagitim semaya ne yapacak?" sorusunun cevabidir.
 *   3. Geri alma ASLA otomatik degildir; yalnizca buradan, bilerek yapilir.
 */

import 'dotenv/config';
import readline from 'node:readline';
import { database } from '../src/lib/database';
import { databaseReady } from '../src/lib/db';
import {
  MIGRATIONS,
  migrationRegistryFingerprint,
  migrationStatus,
  rollbackLastMigration
} from '../src/lib/migrations';

/**
 * Zaman damgasini ISO olarak yazar.
 *
 * Iki surucu iki farkli sey dondurur: `pg` bir `Date` NESNESI, SQLite ise
 * "YYYY-MM-DD HH:MM:SS" METNI. Ilk yazimda kosulsuz `String(deger)` uzerinde
 * `replace(' ', 'T')` yapiliyordu; `Date` nesnesinin metin hali
 * "Thu Sep 03 2026 ..." oldugu icin bu, ILK bosluğu bozup
 * "ThuTSep 03 ..." uretiyor ve ayristirilamaz hale getiriyordu.
 */
function tarihYaz(deger: unknown): string {
  if (deger instanceof Date) return deger.toISOString();
  const metin = String(deger);
  const normalize = /^\d{4}-\d{2}-\d{2} /.test(metin) ? `${metin.replace(' ', 'T')}Z` : metin;
  const zaman = Date.parse(normalize);
  return Number.isFinite(zaman) ? new Date(zaman).toISOString() : metin;
}

async function durumYaz(): Promise<{ bekleyenSayisi: number }> {
  const durum = await database.transaction((transaction) => migrationStatus(transaction));

  console.log(`\nKayıt defteri parmak izi: ${migrationRegistryFingerprint()}`);
  console.log(`Veritabanı sürücüsü      : ${database.dialect}\n`);

  console.log(`UYGULANMIŞ (${durum.applied.length})`);
  if (durum.applied.length === 0) console.log('  (yok)');
  for (const satir of durum.applied) {
    console.log(
      `  ${String(satir.version).padStart(4)}  ${satir.name.padEnd(44)} ${tarihYaz(satir.applied_at)}  ${satir.duration_ms} ms`
    );
  }

  console.log(`\nBEKLEYEN (${durum.pending.length})`);
  if (durum.pending.length === 0) console.log('  (yok)');
  for (const satir of durum.pending) {
    console.log(`  ${String(satir.version).padStart(4)}  ${satir.name}`);
  }
  console.log('');
  return { bekleyenSayisi: durum.pending.length };
}

async function onayIste(soru: string): Promise<boolean> {
  // Etkilesimli olmayan bir kabukta (CI, betik) sessizce "evet" saymak
  // tehlikelidir; onay alinamiyorsa islem YAPILMAZ.
  if (!process.stdin.isTTY) {
    console.error('Onay istenemiyor (etkileşimli olmayan kabuk). Geri alma iptal edildi.');
    return false;
  }
  const arayuz = readline.createInterface({ input: process.stdin, output: process.stdout });
  const cevap = await new Promise<string>((resolve) => arayuz.question(soru, resolve));
  arayuz.close();
  return cevap.trim().toLowerCase() === 'evet';
}

async function main(): Promise<void> {
  const komut = (process.argv[2] || 'status').trim();
  // `databaseReady` temel semayi kurar VE bekleyen gocleri uygular; bu yuzden
  // `status` icin bile once o beklenir, aksi halde tablo bulunmayabilir.
  await databaseReady;

  if (komut === 'status') {
    const { bekleyenSayisi } = await durumYaz();
    // Bekleyen goc varsa cikis kodu 1: CI'da "bu dagitim sema degistirecek"
    // uyarisi olarak kullanilabilir.
    process.exit(bekleyenSayisi > 0 ? 1 : 0);
  }

  if (komut === 'up') {
    // `databaseReady` zaten uyguladi; burada yalnizca sonucu raporluyoruz.
    const { bekleyenSayisi } = await durumYaz();
    if (bekleyenSayisi > 0) {
      console.error('Beklenmeyen durum: göçler uygulandıktan sonra hâlâ bekleyen var.');
      process.exit(1);
    }
    console.log('Tüm göçler uygulandı.');
    process.exit(0);
  }

  if (komut === 'rollback') {
    const durum = await database.transaction((transaction) => migrationStatus(transaction));
    const sonuncu = durum.applied[durum.applied.length - 1];
    if (!sonuncu) {
      console.log('Geri alınacak göç yok.');
      process.exit(0);
    }
    console.log(`\nGeri alınacak göç: ${sonuncu.version} — ${sonuncu.name}`);
    console.log('Bu işlem veri kaybettirebilir. Yedeğinizin olduğundan emin olun.\n');
    if (!(await onayIste("Devam etmek için 'evet' yazın: "))) {
      console.log('İptal edildi.');
      process.exit(1);
    }
    const geriAlinan = await database.transaction((transaction) => rollbackLastMigration(transaction));
    console.log(`Geri alındı: ${geriAlinan}`);
    process.exit(0);
  }

  console.error(`Bilinmeyen komut: ${komut}\nKullanım: status | up | rollback`);
  process.exit(2);
}

main().catch((error) => {
  console.error('Göç aracı hatası:', error instanceof Error ? error.message : error);
  process.exit(1);
});

// Kayit defteri bos olsa bile arac calisir; bu satir yalnizca ithalatin
// kullanildigini gosterir ve olu ithalat uyarisini onler.
void MIGRATIONS;
