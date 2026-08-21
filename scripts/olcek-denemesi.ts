/**
 * Ölçek denemesi — büyük perakende dosyaları bu sisteme giriyor mu?
 *
 * NEDEN: Hedef kitle bir yıllık market/perakende satış verisi yüklemek
 * istiyor. Bir kasadan günde 300 fiş çıkan tek şubeli bir market yılda
 * ~110.000 satıra ulaşır; çok şubeli bir zincir milyonlara. Sistemin bu
 * boyutta ne yaptığı, sınıflandırmanın doğruluğu kadar belirleyicidir:
 * dosya içeri giremiyorsa geri kalan hiçbir şeyin önemi yok.
 *
 * ÖLÇÜLEN: ayrıştırma, profil çıkarma, sınıflandırma ve finansal motorun
 * satır sayısına göre süresi ve bellek kullanımı.
 *
 * DÜRÜSTLÜK NOTU: Satırlar sentetiktir — burada ölçülen ANLAM değil KAPASİTE.
 * Kolon şeması gerçek bir veri setinden alınmıştır (İstanbul AVM perakende
 * veri seti, kolon adları doğrulandı); süre ve bellek dosyanın boyutuna ve
 * biçimine bağlıdır, içeriğin anlamına değil.
 */
import { parseCsv } from '../src/server/ml/parser';
import { buildDatasetProfile } from '../src/server/intelligence/profiler';
import { classifyDataset } from '../src/server/intelligence/classifier';
import { analyzeFinancialDataset } from '../src/server/intelligence/engines/financial';

const BASLIKLAR = ['invoice_no', 'customer_id', 'gender', 'age', 'category', 'quantity', 'price', 'payment_method', 'invoice_date', 'shopping_mall'];
const KATEGORILER = ['Clothing', 'Shoes', 'Books', 'Cosmetics', 'Food & Beverage', 'Toys', 'Technology', 'Souvenir'];
const AVM = ['Kanyon', 'Forum Istanbul', 'Metrocity', 'Metropol AVM', 'Istinye Park', 'Mall of Istanbul', 'Emaar Square', 'Cevahir AVM'];
const ODEME = ['Credit Card', 'Debit Card', 'Cash'];

/** Deterministik sözde-rastgele: aynı boyut her çalıştırmada aynı dosyayı verir. */
function tohum(index: number, mod: number): number {
  return (index * 2654435761) % mod;
}

function veriUret(satirSayisi: number): string {
  const parcalar: string[] = [BASLIKLAR.join(',')];
  for (let i = 0; i < satirSayisi; i += 1) {
    const gun = (tohum(i, 28) + 1).toString().padStart(2, '0');
    const ay = (tohum(i + 7, 12) + 1).toString().padStart(2, '0');
    const yil = 2021 + tohum(i + 13, 3);
    const adet = tohum(i + 3, 5) + 1;
    const fiyat = (tohum(i + 5, 300000) / 100 + 10).toFixed(2);
    parcalar.push([
      `I${100000 + i}`,
      `C${200000 + tohum(i, 50000)}`,
      tohum(i, 2) === 0 ? 'Female' : 'Male',
      String(18 + tohum(i + 11, 55)),
      KATEGORILER[tohum(i, KATEGORILER.length)],
      String(adet),
      fiyat,
      ODEME[tohum(i + 2, ODEME.length)],
      `${gun}/${ay}/${yil}`,
      AVM[tohum(i + 4, AVM.length)]
    ].join(','));
  }
  return parcalar.join('\n');
}

function mb(bayt: number): string {
  return `${(bayt / 1024 / 1024).toFixed(1)} MB`;
}

function bellekMb(): number {
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

function sure<T>(is: () => T): { ms: number; sonuc: T } {
  const bas = performance.now();
  const sonuc = is();
  return { ms: Math.round(performance.now() - bas), sonuc };
}

const BOYUTLAR = [10_000, 50_000, 100_000, 250_000, 500_000, 1_000_000];

/** Yükleme yolundaki sabit sınırlar (src/server/routes/dataset.ts). */
const YUKLEME_SINIRI_BAYT = 25 * 1024 * 1024;
const SATIR_SINIRI = 50_000;

console.log('\n══ ÖLÇEK DENEMESİ — perakende satış dosyası ══');
console.log(`Yükleme sınırı: ${mb(YUKLEME_SINIRI_BAYT)}   Satır sınırı: ${SATIR_SINIRI.toLocaleString('tr-TR')}\n`);
console.log('satır'.padStart(10) + 'boyut'.padStart(10) + 'kabul'.padStart(8)
  + 'ayrıştır'.padStart(11) + 'profil'.padStart(10) + 'sınıfla'.padStart(9)
  + 'finans'.padStart(9) + 'toplam'.padStart(9) + 'bellek'.padStart(10));
console.log('─'.repeat(86));

for (const satirSayisi of BOYUTLAR) {
  const csv = veriUret(satirSayisi);
  const bayt = Buffer.byteLength(csv, 'utf-8');

  const boyutTamam = bayt <= YUKLEME_SINIRI_BAYT;
  const satirTamam = satirSayisi <= SATIR_SINIRI;
  const kabul = boyutTamam && satirTamam
    ? 'evet'
    : !satirTamam && !boyutTamam ? 'HAYIR*' : !satirTamam ? 'HAYIR^' : 'HAYIR#';

  if (global.gc) global.gc();
  const oncesi = bellekMb();

  const ayristir = sure(() => parseCsv(csv));
  const profil = sure(() => buildDatasetProfile(csv, 'market.csv'));
  const sinifla = sure(() => classifyDataset(profil.sonuc));
  const finans = sure(() => analyzeFinancialDataset(csv));

  const bellek = bellekMb() - oncesi;
  const toplam = ayristir.ms + profil.ms + sinifla.ms + finans.ms;

  console.log(
    satirSayisi.toLocaleString('tr-TR').padStart(10)
    + mb(bayt).padStart(10)
    + kabul.padStart(8)
    + `${ayristir.ms} ms`.padStart(11)
    + `${profil.ms} ms`.padStart(10)
    + `${sinifla.ms} ms`.padStart(9)
    + `${finans.ms} ms`.padStart(9)
    + `${toplam} ms`.padStart(9)
    + `${bellek.toFixed(0)} MB`.padStart(10)
  );

  // Sonucun hâlâ doğru olduğunu her boyutta denetle: hızlı ama yanlış bir
  // boru hattı ölçüm değildir.
  const tur = sinifla.sonuc.primaryType;
  if (tur !== 'sales') console.log(`   ⚠  ${satirSayisi} satırda tür "sales" değil: ${tur}`);
  if (profil.sonuc.rowCount !== satirSayisi) {
    console.log(`   ⚠  profil satır sayısı yanlış: ${profil.sonuc.rowCount} ≠ ${satirSayisi}`);
  }
}

console.log('\n^ satır sınırı aşıldı   # boyut sınırı aşıldı   * ikisi de');
console.log('\nNot: Süreler tek istek içindir. Pano bir istekte bu boru hattını');
console.log('birden çok kez çalıştırır (önbellek devredeyse bir kez).\n');
