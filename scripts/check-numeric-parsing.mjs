#!/usr/bin/env node
/**
 * Sayı ve tarih çözümlemesinde tekrar eden hata sınıfını **yazılamaz** hale
 * getiren kontrol.
 *
 * Sorun şudur: `toNumber("1.234")` doğru cevap veremez, çünkü doğru cevap
 * girdisinde yoktur. "1.234" İngilizce biçimde 1,234; Türkçe biçimde 1234.
 * Aynı belirsizlik tarihlerde de var: "05/03/2026" 5 Mart da olabilir,
 * 3 Mayıs da. Karar ancak **kolonun tamamına** bakılarak verilebilir; bir
 * satırda "12.50" görülmesi noktanın ondalık olduğunu, "1/27/2019" görülmesi
 * ayın önde olduğunu kanıtlar.
 *
 * Bu yüzden tek değer alan çözümleyiciler analiz kodunda yasaktır. Bunun
 * yerine kolon düzeyinde karar veren şu fonksiyonlar kullanılır:
 *
 *   columnToNumbers(values)                  -> Array<number | null>
 *   columnToDates(values)                    -> Array<Date | null>
 *   inferDecimalSeparator / toNumberWithSeparator
 *   inferDateOrder / parseDateWithOrder
 *
 * Ölçülmüş sonuçlar (bu kural yokken):
 *   - Aynı kolonda "12.50" ve "1.234" birlikteyken toplam 47,93 yerine
 *     4.677,30 çıkıyordu (97 kat). KPI eşiği "aşıldı" diye gerçek olmayan
 *     uyarı ve webhook gönderiliyordu.
 *   - aa/gg/yyyy biçimli 1000 satırlık gerçek bir dosyada 373 tarih yanlış
 *     okunuyor, üç aylık veri on iki aya yayılıyordu.
 *
 * Kontrol iki şeye bakar:
 *   1. Yasak fonksiyonların analiz kodunda içe aktarılması/çağrılması.
 *   2. Aynı isimde **yerel kopya** tanımlanması. (Veri profili modülü kendi
 *      `toNumber` kopyasını taşıyordu ve bütün noktaları binlik ayracı
 *      sayıyordu; ekrandaki istatistikler analizin kullandığı sayılarla
 *      çelişiyordu.)
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARANAN_DIZIN = path.join(KOK, 'src');
const YASAK = ['toNumber', 'parseFlexibleDate'];

/**
 * Muaf dosyalar.
 * - `parser.ts`: bu fonksiyonların tanımlandığı ve tek değer için meşru
 *   biçimde kullanıldığı yer (kolon kararı "unknown" ise geri düşülür).
 * - Testler: tek değerlik davranışın kendisi test edilmelidir.
 */
const MUAF = [
  path.join('src', 'server', 'ml', 'parser.ts')
];

const TEST_DESENI = /\.(test|spec)\.tsx?$/;

function dosyalariTopla(dizin) {
  const sonuc = [];
  for (const ad of readdirSync(dizin)) {
    const tamYol = path.join(dizin, ad);
    if (statSync(tamYol).isDirectory()) {
      sonuc.push(...dosyalariTopla(tamYol));
    } else if (/\.tsx?$/.test(ad)) {
      sonuc.push(tamYol);
    }
  }
  return sonuc;
}

function muafMi(tamYol) {
  const goreli = path.relative(KOK, tamYol);
  return MUAF.includes(goreli) || TEST_DESENI.test(goreli);
}

const bulgular = [];

for (const dosya of dosyalariTopla(TARANAN_DIZIN)) {
  if (muafMi(dosya)) continue;
  const satirlar = readFileSync(dosya, 'utf-8').split('\n');
  const goreli = path.relative(KOK, dosya);

  satirlar.forEach((satir, index) => {
    // Yorum satırlarını atla: açıklamalarda bu isimler geçebilir.
    const kirpik = satir.trim();
    if (kirpik.startsWith('*') || kirpik.startsWith('//') || kirpik.startsWith('/*')) return;

    for (const ad of YASAK) {
      // 1. İçe aktarım
      if (new RegExp(`^\\s*import\\s[^;]*\\b${ad}\\b`).test(satir) || new RegExp(`^\\s+${ad},?\\s*$`).test(satir)) {
        bulgular.push({
          dosya: goreli,
          satir: index + 1,
          ad,
          tur: 'ice-aktarim',
          metin: kirpik
        });
      }
      // 2. Yerel kopya tanımı
      if (new RegExp(`(function|const|let)\\s+${ad}\\b`).test(satir)) {
        bulgular.push({
          dosya: goreli,
          satir: index + 1,
          ad,
          tur: 'yerel-kopya',
          metin: kirpik
        });
      }
    }
  });
}

if (bulgular.length === 0) {
  console.log('✓ Sayı/tarih çözümlemesi: kolon düzeyinde karar kuralı korunuyor.');
  process.exit(0);
}

console.error('');
console.error('✗ Sayı/tarih çözümleme kuralı ihlal edildi.');
console.error('');
for (const bulgu of bulgular) {
  const aciklama = bulgu.tur === 'yerel-kopya'
    ? `"${bulgu.ad}" adında yerel bir kopya tanımlanmış`
    : `"${bulgu.ad}" analiz kodunda içe aktarılmış`;
  console.error(`  ${bulgu.dosya}:${bulgu.satir}`);
  console.error(`    ${aciklama}`);
  console.error(`    ${bulgu.metin}`);
  console.error('');
}
console.error('  Neden yasak: tek bir değere bakarak "1.234" sayısı ya da');
console.error('  "05/03/2026" tarihi çözülemez. Karar kolonun tamamına bakılarak');
console.error('  bir kez verilmelidir. Bunun yerine şunları kullanın:');
console.error('');
console.error('    columnToNumbers(values)   // Array<number | null>');
console.error('    columnToDates(values)     // Array<Date | null>');
console.error('');
console.error('  Ayrıntı: scripts/check-numeric-parsing.mjs başındaki açıklama.');
console.error('');
process.exit(1);
