/**
 * GUN ESASLI KAZANMA — saf hesap, veritabani YOK.
 *
 * ── NEDEN AYRI DOSYA ────────────────────────────────────────────────────────
 *
 * Bu formul iki YERDE gerekiyor:
 *
 *   1. `earnedPremium.ts`  — kanonik tablolardan portfoy seviyesinde (async).
 *   2. `insuranceKpi.ts`   — yuklenen dosyadan, senkron analiz yolunda.
 *
 * Ikincisi `analyzeDatasetIntelligence` icinden cagrilir ve o yol VERITABANINA
 * DOKUNMAZ. Formulu `earnedPremium.ts` icinde birakip oradan almak, tum analiz
 * yoluna veritabani baglantisi tasirdi. Bu yuzden saf kisim burada durur ve
 * iki taraf da buradan alir — kopyalanmaz, cunku iki kopya zamanla ayrisir ve
 * ayni sayi iki farkli yerde farkli cikar.
 */


const GUN_MS = 86_400_000;

/**
 * Tek bir tarih girdisini epoch-ms'e cevirir.
 *
 * YALNIZCA KESIN BICIMLER kabul edilir: ISO (`Date.parse`) ya da cagiranin
 * KOLON BAZLI cozup verdigi epoch sayisi. Belirsiz bicimler burada
 * COZULMEZ — `05/03/2026` tek basina 5 Mart mi 3 Mayis mi bilinemez; karar
 * kolonun tamamina bakilarak bir kez verilmelidir (`columnToDates`).
 * Bu fonksiyon tek deger gordugu icin o karari veremez ve vermeye
 * calismamalidir. Bkz. `scripts/check-numeric-parsing.mjs`.
 */
function zamanCoz(value: string | number | null): number | null {
  if (value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const dogrudan = Date.parse(value);
  return Number.isFinite(dogrudan) ? dogrudan : null;
}

/**
 * Bir policenin belirli bir tarihe kadar KAZANILMIS prim kismini hesaplar.
 *
 *   toplam gun  = bitis - baslangic
 *   gecen gun   = clamp(olcum - baslangic, 0, toplam gun)
 *   kazanilmis  = prim × gecen gun / toplam gun
 *
 * Hesaplanamiyorsa `null` doner — SIFIR DEGIL. Sifir "kazanilmadi" demektir;
 * dogru cevap "bilinmiyor"dur ve cagiran taraf bu ikisini ayri raporlar.
 *
 * `grossPremium` birimi cagirana aittir (kurus ya da TL); fonksiyon yalnizca
 * oranla carpar, birim donusturmez.
 */
export function kazanilmisKisim(
  grossPremium: number,
  validFrom: string | number | null,
  validTo: string | number | null,
  measurementDate: string | number
): number | null {
  if (validFrom === null || validTo === null) return null;

  // ISO girdilerde `Date.parse` sonucu BIREBIR korunur (UTC gece yarisi);
  // urunun kati cozumleyicisi yalnizca `Date.parse`in cozEMEDIGI bicimler
  // (TR `GG.AA.YYYY`, SAP `YYYYMMDD`) icin devreye girer ve UTC gece yarisina
  // normalize edilir. Boylece ayni tarih her yerde ayni ana karsilik gelir
  // ve gun farklarinda saat dilimi kaymasi olusmaz.
  const baslangic = zamanCoz(validFrom);
  const bitis = zamanCoz(validTo);
  const olcum = zamanCoz(measurementDate);
  if (baslangic === null || bitis === null || olcum === null) return null;

  const toplamGun = (bitis - baslangic) / GUN_MS;
  // Sifir veya negatif sureli police bir VERI HATASIDIR; sifira bolme yerine
  // hesaptan cikarilir ve cagiran tarafca sayilir.
  if (toplamGun <= 0) return null;

  const gecenGun = Math.min(Math.max((olcum - baslangic) / GUN_MS, 0), toplamGun);
  return (grossPremium * gecenGun) / toplamGun;
}
