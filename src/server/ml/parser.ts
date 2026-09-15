/**
 * CSV parsing and data-type utilities.
 * Extracted from server.ts for modularity.
 */

/**
 * Desteklenen alan ayıraçları. Sıra önemlidir: eşit puanda önce gelen kazanır,
 * yani belirsizlikte tarihsel davranış (virgül) korunur.
 */
export const CSV_DELIMITERS = [',', ';', '\t', '|'] as const;
export type CsvDelimiter = (typeof CSV_DELIMITERS)[number];

/** Çıkarım için okunacak en fazla karakter — büyük dosyada tüm metni taramayalım. */
const DELIMITER_SAMPLE_CHARS = 64_000;
/** Çıkarım için değerlendirilecek en fazla satır. */
const DELIMITER_SAMPLE_ROWS = 20;
/** Bir adayın kabul edilmesi için satırların bu oranı aynı kolon sayısını vermeli. */
const DELIMITER_MIN_CONSISTENCY = 0.8;

/**
 * Alan ayıracını dosya başına BİR kez belirler.
 *
 * Neden çıkarım gerekiyor: Windows'un Türkçe bölge ayarında liste ayıracı
 * ";" olduğundan Excel'in "CSV" çıktısı ve Paraşüt/Logo/Mikro dışa
 * aktarımları noktalı virgülle ayrılır. Ayıraç virgül varsayıldığında bu
 * dosyalar tek kolon olarak okunuyor, tüm satırlar reddediliyordu.
 *
 * Karar, ondalık ayıracı ve tarih sırası kararlarıyla aynı disiplini izler:
 * kanıt tek bir hücrede değil kolon/dosya düzeyinde olduğu için karar da o
 * düzeyde verilir. Hiçbir aday tutarlı bir çok-kolonlu tablo üretemiyorsa
 * virgüle geri dönülür; yani mevcut virgüllü dosyaların davranışı değişmez.
 */
export function inferDelimiter(text: string): CsvDelimiter {
  const sample = text.length > DELIMITER_SAMPLE_CHARS ? text.slice(0, DELIMITER_SAMPLE_CHARS) : text;
  if (sample.trim().length === 0) return ',';

  // Örnek kırpıldıysa son satır yarım kalmış olabilir; onu puanlamaya katmayız.
  const truncated = sample.length < text.length;
  let best: CsvDelimiter = ',';
  let bestScore = 0;

  for (const candidate of CSV_DELIMITERS) {
    let rows: string[][];
    try {
      rows = parseCsvWithDelimiter(sample, candidate, DELIMITER_SAMPLE_ROWS);
    } catch {
      // Kırpılmış örnekte kapanmamış tırnak: bu aday puanlanamaz.
      continue;
    }
    if (rows.length === 0) continue;
    const dropLast = (truncated || rows.length >= DELIMITER_SAMPLE_ROWS) && rows.length > 1;
    const judged = dropLast ? rows.slice(0, -1) : rows;

    /**
     * ILK SATIRA DEGIL, EN SIK GORULEN ALAN SAYISINA bakilir.
     *
     * Eskiden `rows[0].length` esas alinip 2'den kucukse aday eleniyordu.
     * Gercek muhasebe ciktilarinda (Logo, Mikro, Luca) tablonun ustunde
     * serbest metin satirlari bulunur ("ABC TICARET A.S.", "Rapor Tarihi: ...").
     * O satirlarda ayirac gecmedigi icin DOGRU ayirac eleniyor ve tum dosya
     * TEK KOLONA cokuyordu. Olculdu (2026-09-05): ust bilgili bir Logo yevmiyesi
     * `columnCount:1` okunuyor, hicbir sayi uretilmiyor, uyari da verilmiyordu.
     *
     * Tablonun asil genisligi en sik gorulen alan sayisidir; onu esas almak
     * normal dosyalarda davranisi degistirmez (orada zaten ilk satir = mod).
     */
    const dagilim = new Map<number, number>();
    for (const row of judged) dagilim.set(row.length, (dagilim.get(row.length) ?? 0) + 1);
    let fieldCount = 0;
    let enCok = 0;
    for (const [genislik, adet] of dagilim) {
      if (genislik >= 2 && (adet > enCok || (adet === enCok && genislik > fieldCount))) {
        fieldCount = genislik;
        enCok = adet;
      }
    }
    // Tek kolon, "bu ayıraç dosyada yok" demektir.
    if (fieldCount < 2) continue;

    /**
     * TUTARLILIK, TABLONUN BASLADIGI YERDEN olculur.
     *
     * Ust bilgi satirlari paydaya girerse oran yapay olarak duser: 3 tablo +
     * 3 baslik satirinda %50 cikar ve dogru ayirac esigi gecemez. Bastaki DAR
     * satirlar tablonun parcasi degildir; onlar atlanip kalan satirlarda olculur.
     * Normal dosyada tablo 0'dan basladigi icin bu hicbir sey degistirmez.
     */
    let tabloBasi = 0;
    while (tabloBasi < judged.length && judged[tabloBasi].length < fieldCount) tabloBasi += 1;
    const tabloSatirlari = judged.slice(tabloBasi);
    const consistency = tabloSatirlari.length > 0
      ? tabloSatirlari.filter((row) => row.length === fieldCount).length / tabloSatirlari.length
      : 0;
    if (consistency < DELIMITER_MIN_CONSISTENCY) continue;
    // Tutarlılık eşit olduğunda daha çok kolon üreten aday gerçek ayıraçtır.
    const score = consistency * fieldCount;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
}

function parseCsvWithDelimiter(text: string, delimiter: CsvDelimiter, maxRows?: number): string[][] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  const finishRow = () => {
    row.push(cell.trim());
    if (row.some((value) => value.length > 0)) rows.push(row);
    row = [];
    cell = '';
  };

  for (let index = 0; index < normalized.length; index += 1) {
    if (maxRows !== undefined && rows.length >= maxRows) break;
    const character = normalized[index];
    if (character === '"') {
      if (quoted && normalized[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (character === delimiter && !quoted) {
      row.push(cell.trim());
      cell = '';
    } else if (character === '\n' && !quoted) {
      finishRow();
    } else {
      cell += character;
    }
  }

  if (quoted) throw new Error('CSV dosyasında kapanmamış bir tırnak işareti var.');
  if (maxRows !== undefined && rows.length >= maxRows) return rows;
  if (cell.length > 0 || row.length > 0) finishRow();
  return rows;
}

/**
 * CSV metnini tabloya çevirir. `delimiter` verilmezse ayıraç dosyadan
 * çıkarılır (bkz. `inferDelimiter`); kanonik CSV gibi ayıracı kesin bilinen
 * yerlerde açıkça geçirilmelidir.
 */
export function parseCsv(text: string, delimiter?: CsvDelimiter): string[][] {
  return parseCsvWithDelimiter(text, delimiter ?? inferDelimiter(text));
}

/**
 * Aynı CSV içeriğini tekrar tekrar ayrıştırmayı önleyen küçük LRU önbellek.
 *
 * Neden gerekli: tek bir "/api/dashboard/dynamic" isteği veri profilini, ML
 * içgörülerini, veri seti özetini, NLP kümelerini ve alan analizini üretirken
 * **aynı** dosyayı altı-yedi kez ayrıştırıyordu. 20.000 satırlık bir dosyada
 * ayrıştırmanın tek seferi ~260 ms; toplamı saniyelerce CPU demek. Node tek
 * iş parçacığında çalıştığı için bu süre boyunca sunucu başka isteğe de yanıt
 * veremiyordu.
 *
 * SÖZLEŞME: dönen tablo **paylaşılır**. Çağıran taraf diziyi veya satırları
 * değiştirmemelidir; değiştirecekse `parseCsv` kullanmalıdır.
 */
const PARSE_CACHE_MAX_ENTRIES = 3;
const PARSE_CACHE_MAX_CHARS = 6_000_000;

const parseCache = new Map<string, string[][]>();
let parseCacheChars = 0;
const scopedParseCache = new Map<string, { rows: string[][]; references: number }>();

/**
 * Tek bir ağır analiz isteği boyunca büyük CSV'nin de yalnız bir kez
 * ayrıştırılmasını sağlar. Genel LRU'ya büyük dosya koymayız; çağıran scope
 * bittiğinde referans ve tablo serbest bırakılır.
 */
export function acquireSharedCsv(text: string): string[][] {
  const existing = scopedParseCache.get(text);
  if (existing) { existing.references += 1; return existing.rows; }
  const rows = parseCache.get(text) ?? parseCsv(text);
  scopedParseCache.set(text, { rows, references: 1 });
  return rows;
}

export function releaseSharedCsv(text: string): void {
  const existing = scopedParseCache.get(text);
  if (!existing) return;
  existing.references -= 1;
  if (existing.references <= 0) scopedParseCache.delete(text);
}

/**
 * DOSYA BASINDAKI RAPOR/SIRKET BASLIGI SATIRLARINI ATAR.
 *
 * Gercek muhasebe programi ciktilari (Logo, Mikro, Luca...) tablonun ustune
 * serbest metin koyar:
 *
 *   ABC TICARET A.S.
 *   Rapor Tarihi: 05.03.2026
 *   (bos satir)
 *   Fis No;Fis Turu;Tarih;Hesap Kodu;Borc;Alacak     <- ASIL BASLIK
 *   YEV-101;Mahsup;...
 *
 * OLCULDU (2026-09-05): boyle bir dosyada ilk satir kolon adi sanılıyor ve
 * TUM TABLO TEK KOLONA cokuyordu — `rowCount:4, columnCount:1`, kolon adi
 * "ABC TICARET A.S.". Hicbir sayi uretilmiyor ve UYARI DA VERILMIYORDU;
 * kullanici dosyasinin okunmadigini fark etmiyordu.
 *
 * KURAL: satirlarin ALAN SAYISI'na bakilir. Tablonun asil genisligi en sik
 * gorulen alan sayisidir; bastaki satirlar bundan DAR ise onlar tablo degil,
 * serbest metindir. Ilk satir zaten tam genislikteyse hicbir sey yapilmaz.
 *
 * DAR TUTULDU — su durumlarda DOKUNULMAZ:
 *   - Tablo genisligi 2'den az (tek kolonlu dosya)
 *   - Atlanacak satirlarin herhangi biri tam genislikteyse (veri olabilir)
 *   - Tam genislikte en az 2 satir yoksa (kanit zayif)
 *   - Dosyanin yarisindan fazlasi atlanacaksa (yanlis teshis)
 */
export function onBilgiSatirlariniAt(rows: string[][]): string[][] {
  if (rows.length < 3) return rows;

  const genislikler = rows.map((row) => row.length);
  const sayac = new Map<number, number>();
  for (const g of genislikler) sayac.set(g, (sayac.get(g) ?? 0) + 1);

  let asilGenislik = 0;
  let enCok = 0;
  for (const [genislik, adet] of sayac) {
    if (genislik >= 2 && (adet > enCok || (adet === enCok && genislik > asilGenislik))) {
      asilGenislik = genislik;
      enCok = adet;
    }
  }
  if (asilGenislik < 2 || enCok < 2) return rows;

  const ilkTamSatir = genislikler.indexOf(asilGenislik);
  if (ilkTamSatir <= 0) return rows;
  // Atlanacaklarin HEPSI dar olmali; biri tam genislikteyse veri olabilir.
  if (genislikler.slice(0, ilkTamSatir).some((g) => g >= asilGenislik)) return rows;
  if (ilkTamSatir > rows.length / 2) return rows;

  return rows.slice(ilkTamSatir);
}

/** Gun/ay/yil ya da yil-ay-gun; CIPLAK YIL kabul edilmez (`2026 Toplami` baslik olabilir). */
const TARIH_GORUNUMLU = /^(\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}-\d{1,2}-\d{1,2})([ T].*)?$/;

/**
 * Bir satir KOLON BASLIGI olabilir mi?
 *
 * Kosullar Excel yolundaki `basligiBul` kurallarinin metin karsiligidir.
 * Excel'de ayirt edici DATE HUCRE TIPI idi; CSV'de her sey metin oldugu
 * icin tarih KALIBI kullanilir -- ciplak yil bilerek disarida birakildi.
 */
function basliktanSayilirMi(row: string[]): boolean {
  const hucreler = row.map((hucre) => (hucre ?? '').trim());
  const dolu = hucreler.filter((hucre) => hucre !== '');
  if (dolu.length < 2) return false;            // tek hucrelik serbest metin
  if (hucreler[0] === '') return false;          // onsoz satirlari bos hucreyle baslar
  if (hucreler[1] === ':') return false;         // `Etiket : Deger` dizisi
  if (dolu.some((hucre) => TARIH_GORUNUMLU.test(hucre))) return false; // kolon adi tarih olmaz
  return true;
}

/**
 * ICERIK TABANLI ONSOZ ATLAMA -- genislik kurali karar veremediginde.
 *
 * `onBilgiSatirlariniAt` satirlarin ALAN SAYISINA bakar. Gercek bir Logo
 * "Cari Hesap Ekstresi" metin ciktisinda bu kural CARESIZ kaldi (olculdu
 * 2026-09-12): dosyadaki her satirin genisligi FARKLI (12, 8, 15, 16, 13),
 * hicbir genislik iki kez gecmiyor, dolayisiyla "kanit zayif" deyip hic
 * dokunmuyordu. Sonuc: onsoz satiri BASLIK sanildi, kolonlar `Rapor Adi`,
 * `12/09/2026`, `Kullanici Adi` oldu ve kapsam %0 cikti.
 *
 * Excel yolundaki butun baslik tespiti (`basligiBul`) bu yolda YOKTU; bu
 * fonksiyon o kurallari metin dunyasina tasir.
 *
 * DAR TUTULDU: baslik gibi duran ILK satira kadar atlanir. Boyle bir satir
 * hic yoksa ya da dosyanin yarisindan fazlasi atlanacaksa DOKUNULMAZ --
 * basliksiz (dogrudan veriyle baslayan) bir dosyada hicbir satir baslik
 * testini gecemez ve dosya oldugu gibi kalir.
 */
/**
 * TURKCE ONDALIK: istege bagli binlik noktalar, sonra TEK virgul, sonra
 * rakamlar ve ardindan bosluk ya da satir sonu. `2.300,50` gecerli;
 * `0,2.300` DEGIL -- virgulden sonra nokta gelemez.
 */
const TURKCE_ONDALIK = /^\d{1,3}(\.\d{3})*,\d+(\s|$)/;

/**
 * VIRGULLE AYRILMIS DOSYADA BOLUNMUS ONDALIK SAYIYI ONARIR.
 *
 * Gercek bir Logo "Cari Hesap Ekstresi" METIN ciktisinda olculdu
 * (2026-09-12): dosya VIRGULLE ayrilmis ama degerler Turkce ondalik
 * virgulu tasiyor ve TIRNAK YOK. `47,5 (B)` iki alana bolunuyor, satir
 * basliktan bir alan FAZLA cikiyor ve o noktadan sonraki butun kolonlar
 * bir saga kayiyor -- sessizce yanlis deger.
 *
 * ONARIM TAHMIN DEGIL, SAYIM: baslik bize beklenen alan sayisini soyler,
 * yani KAC bolunme oldugunu kesin biliriz. Bitisik ciftler arasinda
 * yalnizca birlesince GECERLI TURKCE SAYI olusturanlar aday sayilir.
 *
 * OLCULDU -- ayni satirda iki aday goruntusu vardi:
 *   (8,9)   "0" + "2.300 (B)"  -> "0,2.300 (B)"  GECERSIZ (virgulden sonra nokta)
 *   (12,13) "47" + "5 (B)"     -> "47,5 (B)"     GECERLI
 * Yalnizca ikincisi sayiya donustugu icin onarim TEK ANLAMLIDIR.
 *
 * ADAY SAYISI FAZLA ALAN SAYISINA ESIT DEGILSE DOKUNULMAZ. Ust uste binen
 * adaylarda da vazgecilir. Tahminle birlestirmek, bir muhasebe urununde
 * tutari yanlis kolona yazmanin yoludur; emin olunamiyorsa satir oldugu
 * gibi birakilir.
 */
export function ondalikVirgulOnar(rows: string[][]): string[][] {
  if (rows.length < 2) return rows;
  const genislik = rows[0].length;
  if (genislik < 2) return rows;

  return rows.map((row, index) => {
    if (index === 0) return row;
    const fazla = row.length - genislik;
    if (fazla <= 0) return row;

    const adaylar: number[] = [];
    for (let i = 0; i < row.length - 1; i += 1) {
      const sol = (row[i] ?? '').trim();
      const sag = (row[i + 1] ?? '').trim();
      if (!/^\d+$/.test(sol)) continue;
      if (!TURKCE_ONDALIK.test(`${sol},${sag}`)) continue;
      if (adaylar.length > 0 && adaylar[adaylar.length - 1] === i - 1) return row; // ust uste: belirsiz
      adaylar.push(i);
    }
    if (adaylar.length !== fazla) return row;

    const sonuc = [...row];
    for (const i of [...adaylar].reverse()) {
      sonuc.splice(i, 2, `${(sonuc[i] ?? '').trim()},${(sonuc[i + 1] ?? '').trim()}`);
    }
    return sonuc;
  });
}

/**
 * RAPOR TOPLAMI SATIRI -- projedeki TEK kalip.
 *
 * Ayni kavram Logo ciktilarinda dort sekilde gecti; ayirt edici ILK DOLU
 * HUCRENIN toplam etiketi olmasidir (`Toplam`, `TOPLAM :`, `Sayfa
 * Toplamlari`). Kalip iki ucundan bagli: icinde "toplam" GECEN bir urun
 * adi ("Toplam Blok Beton") takilmaz.
 *
 * Hem Excel yolu (`normalize.ts`) hem CSV/metin yolu bunu kullanir --
 * onceki halinde kural yalnizca Excel'de vardi ve CSV olarak yuklenen bir
 * fatura listesinde toplam satiri tutarlari IKI KATINA cikarirdi.
 */
const TOPLAM_SATIRI = /^(genel |sayfa |ara )?toplam(i|lari)?$/;

/**
 * AYNI SAYFAYA EKLENMIS IKINCI TABLONUN KUYRUGUNU ATAR.
 *
 * Gercek Logo "Satis Faturalari KDV Raporu" ciktisinda olculdu, IKI ayri
 * ornekle dogrulandi (2026-09-12). Rapor fatura satirlarindan SONRA ORAN
 * BAZLI bir ozet blogu ekler ve o blok ana tablonun kolonlarina HIC hizali
 * degildir:
 *
 *   Fatura Turu          | Fatura No | Belge No | Tarihi | Cari ... | oran|KDV|matrah ...
 *   Toptan Satis Faturasi| 2609...   |          | <TARIH>| REAI ... | 20 |200|1000 | 10|100|1000
 *   Toptan Satis Faturasi| 2609...   |          | <TARIH>| REAI ... | 10 |150|1500
 *   10                   | 250       | 2500     | 0      <- ORAN OZETI
 *   20                   | 200       | 1000     | 0      <- ORAN OZETI
 *
 * Ozet satirlari veri sayilinca `Fatura Turu` degeri "10"/"20" oluyordu.
 *
 * TAHMIN DOGRULANDI: ilk ornekte tek fatura vardi; ikinci faturayi (tek
 * oranli, matrah 1.500) ekleyip raporu yeniden cektim ve ozet blogunun
 * %10 icin 2.500/250, %20 icin 1.000/200 verecegini ONCEDEN soyledim --
 * birebir cikti. Yapi boylece iki ornekle sabitlendi.
 *
 * KURAL BILEREK DAR, UC KOSUL BIRDEN:
 *   1. Satirlar dosyanin KUYRUGUNDA olmali.
 *   2. Gercek TARIH tasiyan bir kolona tarih OLMAYAN dolu deger koymali.
 *   3. Atilacaklarin HEPSI, kalanlarin HEPSINDEN dar olmali.
 * Ucuncu kosul asil yuku tasir: tek bir tarih "burasi tarih kolonu" demek
 * icin zayif kanittir, ama ekli ozet blogu ana tablonun kimlik kolonlarini
 * doldurmadigi icin her zaman belirgin sekilde dardir.
 *
 * ATILAN BILGI KAYBEDILIYOR: oran bazli KDV kirilimi gercek veridir ama tek
 * dosya = tek tablo mimarisinde temsil edilemez. Ana tabloyu bozmaktansa
 * disarida birakmak dogru; kirilim zaten `Satis Faturalari Dokumu`nden
 * toplam olarak geliyor.
 */
export function ekliTabloKuyrugunuAt(rows: string[][]): string[][] {
  if (rows.length < 4) return rows;
  const govde = rows.slice(1);
  const doluSayisi = (row: string[]) => row.filter((hucre) => (hucre ?? '').trim() !== '').length;
  // Ucuz onkosul: kuyruk ilk veri satirindan DAR degilse ekli tablo aramayiz.
  if (doluSayisi(govde[govde.length - 1]) >= doluSayisi(govde[0])) return rows;

  for (let kolon = 0; kolon < rows[0].length; kolon += 1) {
    const degerler = govde.map((row) => (row[kolon] ?? '').trim());
    const tarihler = columnToDates(degerler);
    if (!tarihler.some(Boolean)) continue;

    let kes = govde.length;
    while (kes > 0 && degerler[kes - 1] !== '' && !tarihler[kes - 1]) kes -= 1;
    if (kes === govde.length || kes === 0) continue;

    /**
     * TEK BIR TARIH "burasi tarih kolonu" demek icin ZAYIF kanittir; bu
     * yuzden asil yuku YAPI tasir: atilacak satirlarin HEPSI, kalan
     * satirlarin HEPSINDEN dar olmali. Ekli ozet blogu ana tablonun kimlik
     * kolonlarini (belge turu, belge no, tarih, cari) doldurmaz, dolayisiyla
     * her zaman belirgin sekilde dardir. Genisligi ayni olan bir satir ayni
     * tablonun satiridir ve DOKUNULMAZ.
     */
    const kalanEnDar = Math.min(...govde.slice(0, kes).map(doluSayisi));
    const atilanEnGenis = Math.max(...govde.slice(kes).map(doluSayisi));
    if (atilanEnGenis < kalanEnDar) return [rows[0], ...govde.slice(0, kes)];
  }
  return rows;
}

export function raporToplamiSatiriMi(row: readonly unknown[]): boolean {
  const ilkDolu = row.map((hucre) => String(hucre ?? '').trim()).find((hucre) => hucre !== '');
  if (!ilkDolu) return false;
  return TOPLAM_SATIRI.test(normalizeLabel(ilkDolu.replace(/\s*:\s*$/, '')));
}

export function onsozSatirlariniAt(rows: string[][]): string[][] {
  if (rows.length < 3) return rows;
  const taranacak = Math.min(rows.length, 20);

  let baslik = -1;
  for (let index = 0; index < taranacak; index += 1) {
    if (basliktanSayilirMi(rows[index])) { baslik = index; break; }
  }
  if (baslik <= 0) return rows;
  if (baslik > rows.length / 2) return rows;
  return rows.slice(baslik);
}

export function parseCsvShared(text: string): string[][] {
  const scoped = scopedParseCache.get(text);
  if (scoped) return scoped.rows;
  const cached = parseCache.get(text);
  if (cached) {
    // LRU: en son kullanılanı sona taşı.
    parseCache.delete(text);
    parseCache.set(text, cached);
    return cached;
  }

  const cozulmus = onsozSatirlariniAt(onBilgiSatirlariniAt(parseCsv(text)));
  // Onarim YALNIZCA virgulle ayrilmis dosyalarda anlamli; `;` ayracinda
  // Turkce ondalik virgulu zaten bolunmez.
  const onarilmis = inferDelimiter(text) === ',' ? ondalikVirgulOnar(cozulmus) : cozulmus;
  /**
   * IC ICE ANA/DETAY once cozulur: `ekliTabloKuyrugunuAt` TEK tablo varsayar
   * ve iki tablolu bir dosyada detay satirlarini "dar kuyruk" sanabilir.
   */
  /**
   * Ic ice duzenler once cozulur. Ikisi AYRIK: `icIceAnaDetayBirlestir` detay
   * basliginin DAHA DAR oldugu sekli, `altBlokSatirlariniAt` ise AYNI
   * GENISLIKTE oldugu sekli ele alir.
   */
  const govde = ekliTabloKuyrugunuAt(altBlokSatirlariniAt(icIceAnaDetayBirlestir(onarilmis)));
  // Baslik satiri KORUNUR; toplam satiri yalnizca govdeden elenir.
  const rows = govde.length > 1
    ? [govde[0], ...govde.slice(1).filter((satir) => !raporToplamiSatiriMi(satir))]
    : govde;

  // Çok büyük içerikleri önbelleğe almıyoruz: bellek tavanını tek dosya
  // yiyip başka hiçbir şeye yer bırakmasın.
  if (text.length > PARSE_CACHE_MAX_CHARS) return rows;

  parseCache.set(text, rows);
  parseCacheChars += text.length;

  while (parseCache.size > PARSE_CACHE_MAX_ENTRIES || parseCacheChars > PARSE_CACHE_MAX_CHARS) {
    const oldest = parseCache.keys().next();
    if (oldest.done) break;
    parseCache.delete(oldest.value);
    parseCacheChars -= oldest.value.length;
  }

  return rows;
}

/** Testler ve bellek baskısı için önbelleği boşaltır. */
export function clearParseCache(): void {
  parseCache.clear();
  scopedParseCache.clear();
  parseCacheChars = 0;
}

/**
 * Ayraç belirsizliği olmayan sayılar için hızlı yol.
 *
 * "1.234" gibi bir değer Türkçe/İngilizce ayrım belirsizliği taşır (bin ayracı
 * mı, ondalık mı) ve aşağıdaki yavaş yolda çözülmelidir. Ama "1234", "-12",
 * "1234.56" ve "1234.56789" tek anlamlıdır. Veri kümelerinin ezici çoğunluğu bu
 * biçimde geldiği için dört regex + string kopyalamayı atlamak, 20.000 satırlık
 * bir dosyada yüz binlerce çağrıda ölçülebilir zaman kazandırır.
 *
 * DİKKAT: Bu desen bilerek dar tutulmuştur; yavaş yolun sonucuyla birebir aynı
 * sayıyı üretmeyen hiçbir girdi buraya eklenmemelidir (bkz. parser.test.ts).
 */
const UNAMBIGUOUS_NUMBER = /^-?\d+(?:\.(?:\d{1,2}|\d{4,}))?$/;

/** Para birimi simgeleri: değerin herhangi bir yerinde görünebilir. */
const CURRENCY_SYMBOLS = /[₺$€£¥]/g;
/**
 * Harfli para birimi kodları yalnızca **başta veya sonda** temizlenir
 * ("1.234,56 TL", "TRY 500"). Ortada geçen harfler koddur, para birimi değil,
 * ve aşağıdaki harf kontrolüne takılmalıdır.
 */
const CURRENCY_CODE_AFFIX = /^(?:try|tl|usd|eur|gbp|jpy)\.?|(?:try|tl|usd|eur|gbp|jpy)\.?$/gi;
const WHITESPACE_AND_PERCENT = /[%\s\u00A0']/g;
const CONTAINS_LETTER = /\p{L}/u;

/**
 * MUHASEBE/ERP ISARET GOSTERIMLERINI COZER.
 *
 * Tek bir eksi isareti uc ayri bicimde yazilir ve ucu de gercek ihracat
 * dosyalarinda bulunur:
 *
 *   -1.234,56    yaygin
 *   (1.234,56)   muhasebe standardi (Xero, QuickBooks, Excel, mali tablolar)
 *   1.234,56-    SAP ve pek cok ERP (sondaki eksi)
 *
 * OLCULDU (2026-09-05) — ikisi de bozuktu:
 *   "(1.234,56)" -> +1234.56   ISARET SESSIZCE KAYBOLUYORDU
 *   "1.234,56-"  -> null       DEGER TAMAMEN KAYBOLUYORDU
 *
 * PARANTEZ VAKASI DAHA TEHLIKELIYDI: parantezler `[^0-9,.-]` temizliginde
 * siliniyordu, yani -1.234,56 olmasi gereken bir alacak kaydi +1.234,56 olarak
 * okunuyordu. Bir mizanda bu, bakiyeyi iki kat tutarinda kaydirir ve HICBIR
 * uyari uretmez. `null` en azindan gorunur; ters isaret gorunmez.
 *
 * DAR TUTULDU: yalnizca DIS uctaki isaretler sayilir. Icteki eksi ("100-200"
 * araligi, "2025-01" donemi) isaret degildir ve buradan gecmez; cift isaret
 * ("-(123)", "--123", "(123)-") reddedilir cunku niyeti belirsizdir.
 */
function isaretiAyikla(raw: string): { magnitude: string; negative: boolean } | null {
  const trimmed = raw.trim();

  /**
   * LOGO BORC/ALACAK YON ISARETI: `2.300 (B)`, `47,5 (A)`.
   *
   * Parantez burada SAYIYI SARMAZ, sonuna eklenen bir YON harfidir --
   * B = Borc, A = Alacak. Asagidaki muhasebe parantezinden ayrilir: orada
   * parantez tum degeri sarar (`(1.234,56)`), burada rakamlardan SONRA
   * gelir ve icinde harf vardir. Ikisi cakismaz.
   *
   * OLCULDU (2026-09-12, gercek Logo "Cari Hesap Ekstresi"): `Bakiye`
   * kolonu `2.300 (B)`, `TUTAR (RPB)` kolonu `47,5 (B)` tasiyor ve IKISI DE
   * `null` okunuyordu -- yani bakiye kolonu tumuyle kullanilamazdi.
   *
   * ISARET TAHMIN DEGIL: Logo ayni urunun "Muavin Defter" ciktisinda ayni
   * kavrami SAYISAL yaziyor ve alacak tarafini NEGATIF veriyor (olculdu:
   * alacak 2.000 -> Bakiye -2000, Tutar(RPB) -41.32). `(A)` icin negatif
   * kurali o konvansiyonun aynisidir.
   *
   * Yalnizca B/A kabul edilir. Ingilizce ciktilardaki D/C karsiligi ORNEK
   * GORULMEDIGI icin eklenmedi.
   */
  const yonIsareti = /^(.*[0-9])\s*\(\s*([BA])\s*\)$/i.exec(trimmed);
  if (yonIsareti) {
    const govde = yonIsareti[1].trim();
    if (/[()+-]/.test(govde)) return null;
    return { magnitude: govde, negative: yonIsareti[2].toLocaleUpperCase('tr-TR') === 'A' };
  }

  const parantezli = /^\((.*)\)$/.exec(trimmed);
  if (parantezli) {
    const ic = parantezli[1].trim();
    // Parantez ICINDE ayrica isaret varsa niyet belirsizdir.
    if (!ic || /[()+-]/.test(ic)) return null;
    return { magnitude: ic, negative: true };
  }

  const sondaEksi = /^(.*[0-9])\s*-$/.exec(trimmed);
  if (sondaEksi) {
    const govde = sondaEksi[1].trim();
    if (/[()+-]/.test(govde)) return null;
    return { magnitude: govde, negative: true };
  }

  const sondaArti = /^(.*[0-9])\s*\+$/.exec(trimmed);
  if (sondaArti) {
    const govde = sondaArti[1].trim();
    if (/[()+-]/.test(govde)) return null;
    return { magnitude: govde, negative: false };
  }

  return { magnitude: trimmed, negative: false };
}

export function toNumber(value: string | number | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (!value) return null;

  if (UNAMBIGUOUS_NUMBER.test(value)) {
    const fast = Number(value);
    return Number.isFinite(fast) ? fast : null;
  }

  // Isaret, para birimi temizliginden ONCE ayiklanir: "(1.234,56 TL)" gibi
  // degerlerde parantez dis katmandir ve once o cozulmelidir.
  const isaret = isaretiAyikla(value);
  if (!isaret) return null;

  const withoutCurrency = isaret.magnitude
    .trim()
    .replace(CURRENCY_SYMBOLS, "")
    .replace(CURRENCY_CODE_AFFIX, "")
    .replace(WHITESPACE_AND_PERCENT, "");

  // Para birimi isaretleri cikarildiktan sonra hala harf varsa bu bir sayi
  // degil, bir koddur. Eskiden harfler sessizce siliniyordu: "Temsilci-17"
  // -17'ye, "URN-100" -100'e donusuyordu. Bu kolonlar "sayisal olcut" sanilip
  // panolarda toplaniyor, hatta tahmin hedefi olarak sunuluyordu.
  if (CONTAINS_LETTER.test(withoutCurrency)) return null;

  // SAYI OLMAYAN AYIRICILAR SESSIZCE SILINMEZ.
  //
  // Ustteki harf kontrolu ayni hata sinifini harfler icin kapatiyordu; ayni
  // sey noktalama icin gecerli degildi ve "rakam, virgul, nokta, eksi disinda
  // her seyi sil" kurali sayi OLMAYAN yapili degerleri sayiya ceviriyordu:
  //
  //   "13:08" -> 1308      (saat)
  //   "09:15" ->  915      (saat)
  //   "2026/09" -> 202609  (donem)
  //
  // Olculdu (2026-09-02, 1000 satirlik gercek bir perakende dosyasi): saat
  // iceren Time kolonu type=numeric, role=metric olarak siniflandi ve
  // min 1000 / max 2059 / ortalama 1521,1 gibi anlamsiz istatistikler uretildi.
  // Bu haliyle kolon bir OLCU olarak secilebiliyor, toplanabiliyor ve grafige
  // konabiliyordu.
  //
  // Kural: temizlikten sonra sayi dilbilgisine ait olmayan bir karakter kalmissa
  // bu deger sayi degildir; silip devam etmek yerine reddedilir.
  // Parantezler artik `isaretiAyikla` tarafindan tuketiliyor; burada hala
  // parantez kalmissa deger ya dengesiz ("(123") ya da cift isaretlidir
  // ("-(123)"). Ikisinde de niyet belirsizdir — sessizce silinmez.
  if (/[^0-9,.\-+]/.test(withoutCurrency)) return null;

  let normalized = withoutCurrency.replace(/[^0-9,.\-]/g, "");

  if (!normalized || normalized === "-" || normalized === "," || normalized === ".") return null;

  const commaIndex = normalized.lastIndexOf(",");
  const dotIndex = normalized.lastIndexOf(".");
  if (commaIndex >= 0 && dotIndex >= 0) {
    const decimalSeparator = commaIndex > dotIndex ? "," : ".";
    const thousandsSeparator = decimalSeparator === "," ? "." : ",";
    normalized = normalized
      .replace(new RegExp(`\\${thousandsSeparator}`, "g"), "")
      .replace(decimalSeparator, ".");
  } else if (commaIndex >= 0) {
    const parts = normalized.split(",");
    normalized =
      parts.length > 2 || parts.at(-1)?.length === 3
        ? parts.join("")
        : normalized.replace(",", ".");
  } else if (dotIndex >= 0) {
    const parts = normalized.split(".");
    normalized =
      parts.length > 2 || parts.at(-1)?.length === 3 ? parts.join("") : normalized;
  }

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return isaret.negative ? -parsed : parsed;
}

/**
 * Bir kolonun ondalik ayracini **kolonun tamamina** bakarak belirler.
 *
 * Tek bir degere bakarak "548.972" cozulemez: 548972 (Turkce binlik) de
 * 548,972 (Ingilizce ondalik) de olabilir. Kolonun tamamina bakinca cozulur.
 *
 * Gercek veriyle olculdu: 1.000 satirlik bir perakende dosyasinda "Total"
 * kolonunun 604 degeri uc ondalikliydi. Deger bazinda "binlik ayraci" varsayimi
 * bunlari 1000 kat sisirdi ve 322.966,75 olmasi gereken ciro 187.716.499,64
 * gorundu. Ayni kolondaki 234 deger dort ondalikliydi — yani kanit kolonun
 * icindeydi, sadece bakilmiyordu.
 */
export type DecimalSeparator = 'dot' | 'comma' | 'unknown';

// Nokta ondalik KANITI: binlik grubu daima tam 3 hanedir, bu yuzden 1-2 veya
// 4+ haneli bir kesir noktadan sonra geliyorsa nokta ondalik ayracidir.
const DOT_DECIMAL_EVIDENCE = /^[^,]*\.(\d{1,2}|\d{4,})$/;
const COMMA_DECIMAL_EVIDENCE = /^[^.]*,(\d{1,2}|\d{4,})$/;
const TWO_OR_MORE_DOTS = /\..*\./;
/** Yalnız rakamlardan (opsiyonel işaret) oluşan tam sayı; ayraç kanıtı taşımaz. */
const NO_SEPARATOR_INTEGER = /^[+-]?\d{1,14}$/;
const TWO_OR_MORE_COMMAS = /,.*,/;

export function inferDecimalSeparator(values: Iterable<string>): DecimalSeparator {
  let dotDecimal = 0;
  let commaDecimal = 0;
  for (const raw of values) {
    if (!raw) continue;
    const value = raw.trim();
    if (!value || !/\d/.test(value)) continue;
    // Hızlı yol: düz tam sayılar ayraç kanıtı TAŞIMAZ (aşağıdaki dört desen
    // de nokta/virgül gerektirir); tek testle atlanır. Çıktı birebir aynıdır.
    if (value.length <= 15 && NO_SEPARATOR_INTEGER.test(value)) continue;

    // Hem nokta hem virgul varsa sonda gelen ondaliktir; bu zaten tek anlamli.
    const lastDot = value.lastIndexOf('.');
    const lastComma = value.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      if (lastComma > lastDot) commaDecimal += 1;
      else dotDecimal += 1;
      continue;
    }

    if (TWO_OR_MORE_DOTS.test(value)) commaDecimal += 1;      // nokta binlik ise ondalik virguldur
    else if (TWO_OR_MORE_COMMAS.test(value)) dotDecimal += 1;
    else if (DOT_DECIMAL_EVIDENCE.test(value)) dotDecimal += 1;
    else if (COMMA_DECIMAL_EVIDENCE.test(value)) commaDecimal += 1;
  }

  if (dotDecimal === 0 && commaDecimal === 0) return 'unknown';
  if (dotDecimal > 0 && commaDecimal === 0) return 'dot';
  if (commaDecimal > 0 && dotDecimal === 0) return 'comma';
  // Karisik kolon: cogunluga uyuyoruz ama esitlikte karar vermiyoruz.
  if (dotDecimal > commaDecimal * 2) return 'dot';
  if (commaDecimal > dotDecimal * 2) return 'comma';
  return 'unknown';
}

/** Düz nokta-ondalık sayı: temizleme/ayraç dönüşümü gerektirmeyen biçim. */
const PLAIN_DOT_NUMBER = /^[+-]?\d{1,15}(?:\.\d+)?$/;

/** Ayraci bilinen bir kolondaki tek degeri cozer. */
export function toNumberWithSeparator(
  value: string | number | undefined,
  separator: DecimalSeparator
): number | null {
  if (separator === 'unknown') return toNumber(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value) return null;

  // Hızlı yol: 'dot' ayracında binlik grubu yoksa ("1234", "12.5", "-3")
  // temizleme zinciri sonucu değiştirmez; çıktı birebir aynı kalır ve hücre
  // başına 4 regex + split/join maliyeti atlanır. Geniş tablolarda bu döngü
  // profilin en sıcak noktasıdır (ölçüldü: 96 kolon x 6,8K satırda ~%30).
  if (separator === 'dot' && value.length <= 17 && PLAIN_DOT_NUMBER.test(value)) {
    const direct = Number(value);
    return Number.isFinite(direct) ? direct : null;
  }

  // `columnToNumbers` bu yoldan gecer; isaret kurali BURADA da uygulanmazsa
  // kolon profillemesi parantezli alacak kayitlarini pozitif okur.
  const isaretW = isaretiAyikla(String(value));
  if (!isaretW) return null;

  const cleaned = isaretW.magnitude
    .trim()
    .replace(CURRENCY_SYMBOLS, '')
    .replace(CURRENCY_CODE_AFFIX, '')
    .replace(WHITESPACE_AND_PERCENT, '');
  if (CONTAINS_LETTER.test(cleaned)) return null;

  const thousands = separator === 'dot' ? ',' : '.';
  const normalized = cleaned
    .split(thousands).join('')
    .replace(separator === 'dot' ? '.' : ',', '.');
  if (!normalized || normalized === '-' || normalized === '.') return null;

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return isaretW.negative ? -parsed : parsed;
}

/** Bir kolonun tum degerlerini tek bir ayrac karariyla sayiya cevirir. */
export function columnToNumbers(values: string[]): Array<number | null> {
  const separator = inferDecimalSeparator(values);
  return values.map((value) => toNumberWithSeparator(value, separator));
}

export function normalizeLabel(value: string): string {
  return value
    // ERP/API exports frequently use camelCase/PascalCase instead of visible
    // separators: InvoiceNumber, TotalTax, GLAccount, VATAmount. Split both
    // ordinary word boundaries and acronym-to-word boundaries before lower
    // casing so the same vocabulary covers CSV labels and JSON-derived keys.
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function findColumn(headers: string[], candidates: string[]): number {
  const normalizedHeaders = headers.map(normalizeLabel);
  return normalizedHeaders.findIndex((header) =>
    candidates.some((candidate) => header.includes(normalizeLabel(candidate)))
  );
}

/**
 * Ay adlari (TR + EN). Anahtarlar `normalizeLabel` ciktisiyla ayni bicimde
 * tutulur; boylece "Agustos", "AGUSTOS" ve "ağustos" ayni anahtara duser.
 */
const MONTH_NAMES: Record<string, number> = {
  ocak: 1, subat: 2, mart: 3, nisan: 4, mayis: 5, haziran: 6,
  temmuz: 7, agustos: 8, eylul: 9, ekim: 10, kasim: 11, aralik: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12
};

const ISO_DATE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const LOCAL_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/;
const DAY_MONTH_YEAR_TEXT = /^(\d{1,2})\s+([\p{L}]+)\s+(\d{4})$/u;
const MONTH_DAY_YEAR_TEXT = /^([\p{L}]+)\s+(\d{1,2}),?\s+(\d{4})$/u;
/** "12/1/2010 8:26", "05.01.2026 14:30:00" gibi yerel tarih + saat bicimlerinde saat kismi. */
const LOCAL_TIME_OF_DAY_SUFFIX = /^(.+?)[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?$/;

/**
 * Yerel (ISO olmayan) tarih bicimlerinde saat kismini ayirir.
 *
 * Excel/ERP disa aktarimlarinda "12/1/2010 8:26" gibi gun/ay/yil + saat
 * degerleri cok yaygindir. Asagidaki LOCAL_DATE deseni yalnizca tarihi
 * bekledigi icin saat eklenince hicbir zaman eslesmiyor, butun kolon
 * sessizce tarih-disi sayiliyordu. Saat bilgisi burada atilir; gunun kendisi
 * onemlidir, tahmin/trend serisi zaten gunluk gruplaniyor.
 */
function stripLocalTimeOfDay(raw: string): string {
  const match = raw.match(LOCAL_TIME_OF_DAY_SUFFIX);
  return match ? match[1].trim() : raw;
}

const buildDate = (year: number, month: number, day: number): Date | null => {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return null;
  // 31 Subat gibi tasan tarihleri reddet: Date bunlari sessizce kaydirir.
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
};

/**
 * Tarih cozumleyici. **Bilerek katidir.**
 *
 * Onceki surum, taninmayan her degeri JavaScript'in `Date.parse`'ina
 * birakiyordu. V8'in bu esnek ayristiricisi ise urun ve musteri kodlarini
 * tarih sanir: `Date.parse("URN-100")` yil -100'u, `Date.parse("Musteri-5")`
 * Mayis 2001'i dondurur. Sonucta SKU kolonlari "tarih kolonu" olarak
 * siniflaniyor, tahmin motoruna zaman ekseni diye veriliyordu. Ayni ayristirici
 * gercek Turkce tarihleri de kaciriyordu: `Date.parse("14.02.2026")` NaN'dir,
 * cunku 14 ay yoktur — deger gg.aa.yyyy degil aa.gg.yyyy okunur.
 *
 * Artik yalnizca acikca taninan bicimler kabul edilir. Taninmayan bir bicimle
 * karsilasilirsa dogru davranis, o degeri tarih saymamaktir.
 */
export function parseFlexibleDate(value: string | undefined): Date | null {
  if (!value) return null;
  const raw = value.trim();
  if (!raw) return null;

  // SAP/ERP bicimi: ayiracsiz YYYYMMDD ("20150412"). Dogrulanir: yil
  // 1900-2100 araliginda ve gecerli ay/gun olmalidir; "12345678" gibi bir
  // olcut tarih sanilmaz. Sayisal olcut korumasindan ONCE bakilir, cunku
  // 8 haneli gecerli bir tarih de salt rakamdir.
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    const compactYear = Number(compact[1]);
    if (compactYear >= 1900 && compactYear <= 2100) {
      const compactDate = buildDate(compactYear, Number(compact[2]), Number(compact[3]));
      if (compactDate) return compactDate;
    }
    return null;
  }

  // Sadece rakamdan olusan kisa degerler tarih degil olcuttur (adet, tutar...).
  if (!Number.isNaN(Number(raw)) && raw.length < 10) return null;

  const iso = raw.match(ISO_DATE);
  if (iso) return buildDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  if (ISO_DATETIME.test(raw)) {
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? null : new Date(parsed);
  }

  const dateOnly = stripLocalTimeOfDay(raw);

  const local = dateOnly.match(LOCAL_DATE);
  if (local) {
    const first = Number(local[1]);
    const second = Number(local[2]);
    const year = Number(local[3].length === 2 ? `20${local[3]}` : local[3]);
    // Iki alan da 12'den kucukse Turkce bicim varsayilir: gun once gelir.
    const day = first > 12 ? first : second > 12 ? second : first;
    const month = first > 12 ? second : second > 12 ? first : second;
    return buildDate(year, month, day);
  }

  const dayFirst = dateOnly.match(DAY_MONTH_YEAR_TEXT);
  if (dayFirst) {
    const month = MONTH_NAMES[normalizeLabel(dayFirst[2])];
    if (month) return buildDate(Number(dayFirst[3]), month, Number(dayFirst[1]));
    return null;
  }

  const monthFirst = dateOnly.match(MONTH_DAY_YEAR_TEXT);
  if (monthFirst) {
    const month = MONTH_NAMES[normalizeLabel(monthFirst[1])];
    if (month) return buildDate(Number(monthFirst[3]), month, Number(monthFirst[2]));
    return null;
  }

  return null;
}

/**
 * Bir tarih kolonunda gun mu once yaziliyor, ay mi.
 *
 * `unknown` "karar verilemedi" demektir; cagiran taraf urun varsayilanina
 * (Turkce icin gun-onde) doner.
 */
export type DateOrder = 'dayfirst' | 'monthfirst' | 'unknown';

/**
 * Tarih siralamasini **kolonun tamamina** bakarak belirler.
 *
 * Tek bir "05.01.2026" degeri cozulemez: 5 Ocak da 1 Mayis da olabilir. Ama
 * kolonun tamamina bakinca cozulur — bir satirda ilk bilesen 12'yi asiyorsa o
 * bilesen gundur.
 *
 * Bu, gercek veriyle olculmus bir gerekliliktir. 1000 satirlik gercek bir
 * perakende dosyasi (aa/gg/yyyy) satir satir cozuldugunde 373 tarih yanlis
 * okunuyordu: Ocak-Mart arasi uc aylik veri, on iki aya yayilmis gorunuyor,
 * gosterge panelindeki tarih araligi, aylik egilim grafigi ve tahmin serisi
 * bu uydurma aylara gore kuruluyordu. Ayni duzeltme Python tarafinda
 * (`infer_dayfirst`) zaten yapilmisti; TypeScript tarafi geride kalmisti.
 */
export function inferDateOrder(values: Iterable<string>): DateOrder {
  let firstExceeds = false;
  let secondExceeds = false;
  for (const value of values) {
    const match = stripLocalTimeOfDay(String(value ?? '').trim()).match(LOCAL_DATE);
    if (!match) continue;
    if (Number(match[1]) > 12) firstExceeds = true;
    if (Number(match[2]) > 12) secondExceeds = true;
    if (firstExceeds && secondExceeds) break;
  }
  // Iki bilesen de 12'yi asiyorsa kolon tutarsizdir; tek bir yorum butun
  // satirlari dogru cozemez. Karar verilemedi deyip kaybi gorunur birakiyoruz.
  if (firstExceeds && secondExceeds) return 'unknown';
  if (firstExceeds) return 'dayfirst';
  if (secondExceeds) return 'monthfirst';
  return 'unknown';
}

/**
 * `inferDateOrder`'in 'unknown' cevabi TEK BIR SEY DEMEK DEGILDIR ve ikisini
 * ayirmadan raporlamak tahmini kesinlik gibi gosterir:
 *
 *   - kolonda ayrac'li yerel tarih HIC yoktur (ISO `2018-11-30` gibi) —
 *     belirsizlik yok, okuma kesindir;
 *   - ayrac'li yerel tarih vardir ama hicbir satirda bir bilesen 12'yi asmaz
 *     (`05/03/2026`, on gunluk bir disa aktarim) — okuma bir TAHMINDIR,
 *     urun gun-onde varsayar (Turkce bicim). Dogru olabilir, ama olculmus
 *     degildir;
 *   - iki bilesen de bir yerde 12'yi asar — kolon kendi icinde tutarsizdir,
 *     tek bir yorum butun satirlari dogru cozemez.
 *
 * Bu ayrim cagirana lazim: birinci durumda soylenecek bir sey yok, ikinci ve
 * ucuncude kullaniciya "bu eksen varsayima dayaniyor" denmelidir.
 */
export type DateOrderEvidence = 'resolved' | 'ambiguous' | 'inconsistent' | 'not_applicable';

export function dateOrderEvidence(values: Iterable<string>): DateOrderEvidence {
  let firstExceeds = false;
  let secondExceeds = false;
  let sawLocal = false;
  for (const value of values) {
    const match = stripLocalTimeOfDay(String(value ?? '').trim()).match(LOCAL_DATE);
    if (!match) continue;
    sawLocal = true;
    if (Number(match[1]) > 12) firstExceeds = true;
    if (Number(match[2]) > 12) secondExceeds = true;
  }
  if (!sawLocal) return 'not_applicable';
  if (firstExceeds && secondExceeds) return 'inconsistent';
  if (firstExceeds || secondExceeds) return 'resolved';
  return 'ambiguous';
}

/** Kolon karari verilmis bir tarihi cozer. */
export function parseDateWithOrder(value: string | undefined, order: DateOrder): Date | null {
  if (order === 'unknown') return parseFlexibleDate(value);
  const raw = stripLocalTimeOfDay((value ?? '').trim());
  const local = raw.match(LOCAL_DATE);
  if (!local) return parseFlexibleDate(value);
  const first = Number(local[1]);
  const second = Number(local[2]);
  const year = Number(local[3].length === 2 ? `20${local[3]}` : local[3]);
  // Kolon karari, tek tek degerlerin gorunusunu ezer: "3/12/2019" ay-onde bir
  // kolonda 12 Mart'tir, 3 Aralik degil.
  const day = order === 'dayfirst' ? first : second;
  const month = order === 'dayfirst' ? second : first;
  return buildDate(year, month, day);
}

/** Bir tarih kolonunu tek bir karara gore cozer. */
export function columnToDates(values: string[]): Array<Date | null> {
  const order = inferDateOrder(values);
  return values.map((value) => parseDateWithOrder(value, order));
}

export function formatDateOnly(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export type ColumnKind = "numeric" | "categorical" | "datetime" | "currency" | "text" | "id";

export function isIdentifierHeader(header: string): boolean {
  const name = normalizeLabel(header);
  if (!name) return false;
  return (
    /(^| )(id|uuid|guid|key|sku|ean|iban)( |$)/.test(name) ||
    /^(user|item|order|orderdetail|address|customer|product|stock|transaction|record|employee|personnel)(id|code|key|no|number)$/.test(name) ||
    /^(username|login|kullanici adi)$/.test(name) ||
    /(^| )(kod|kodu|code|ref|referans|barkod|barcode|email|mail|telefon|phone|gsm|zip)( |$)/.test(name) ||
    /(posta kodu|postal code|tc kimlik|vergi no|vergi numarasi|tax no|tax number)/.test(name) ||
    /(siparis|order|fatura|invoice|musteri|customer|urun|product|stok|stock|islem|transaction|kayit|record|personel|employee|calisan) (no|numara|numarasi|number)$/.test(name)
  );
}

const BOOLEAN_TOKENS = new Set(['0', '1', 'true', 'false', 'yes', 'no', 'evet', 'hayir']);
const CONTAINS_DIGIT = /\d/;

export function inferColumnKind(
  header: string,
  values: string[],
  numericValues: number[]
): ColumnKind {
  // Business identifiers remain identifiers even when they repeat (for example,
  // one order ID appearing on multiple line items). They are never measures.
  // Bu kontrol başlığa bakar; değerleri hiç taramaya gerek yok.
  if (isIdentifierHeader(header)) return "id";

  const normalizedHeader = normalizeLabel(header);
  const nonEmptyValues = values.filter((v) => v.trim().length > 0);
  const distinctValues = new Set(nonEmptyValues);
  const uniqueCount = distinctValues.size;

  // Tarih tespiti icin kati cozumleyici kullanilir. Daha once burada dogrudan
  // `Date.parse` cagriliyordu; V8 "URN-100" ve "Musteri-5" gibi kodlari tarih
  // sandigi icin urun/musteri kolonlari "datetime" olarak siniflaniyordu.
  // Rakam icermeyen hicbir deger tarih olamaz; o degerleri hic cozumlemiyoruz.
  let dateCount = 0;
  for (const value of nonEmptyValues) {
    const trimmed = value.trim();
    if (!CONTAINS_DIGIT.test(trimmed)) continue;
    if (parseFlexibleDate(trimmed) !== null) dateCount += 1;
  }

  const numericRatio =
    nonEmptyValues.length === 0 ? 0 : numericValues.length / nonEmptyValues.length;
  const dateRatio = nonEmptyValues.length === 0 ? 0 : dateCount / nonEmptyValues.length;
  const currencyHint =
    /ciro|gelir|revenue|sales|amount|tutar|cost|maliyet|price|fiyat|₺|\$|eur|usd/.test(
      normalizedHeader
    );

  // Tekil değerler üzerinde ve ilk uyumsuzlukta durarak ilerliyoruz: 20.000
  // satırlık bir müşteri kolonunda tek bir normalizeLabel çağrısı yetiyor.
  let booleanValues = uniqueCount > 0;
  if (booleanValues) {
    for (const value of distinctValues) {
      if (!BOOLEAN_TOKENS.has(normalizeLabel(value))) {
        booleanValues = false;
        break;
      }
    }
  }

  if (dateRatio >= 0.65) return "datetime";
  if (booleanValues) return "categorical";
  if (currencyHint && numericRatio >= 0.6) return "currency";
  if (numericRatio >= 0.7) return "numeric";
  if (uniqueCount <= Math.max(20, nonEmptyValues.length * 0.35)) return "categorical";
  return "text";
}

/** Satırın kesintisiz dolu dizisi ve toplam dolu hücre sayısı. */
export function satirOlcusu(degerler: readonly unknown[]): { kesintisiz: number; dolu: number } {
  let kesintisiz = 0;
  let dolu = 0;
  for (let index = 0; index < degerler.length; index += 1) {
    const varMi = String(degerler[index] ?? '').trim() !== '';
    if (varMi) dolu += 1;
    if (varMi && kesintisiz === index) kesintisiz = index + 1;
  }
  return { kesintisiz, dolu };
}

/**
 * Satır BAŞLIK ŞEKLİNDE mi: boşluksuz ve her hücresi HARF taşıyan bir etiket.
 *
 * Tarih ve çıplak sayı VERİ işaretidir. Bu iki koşul bir kolon başlığını bir
 * veri satırından kesin olarak ayırır: bir kalem satırı neredeyse her zaman
 * boşluklu olur ve içinde çıplak sayı ya da tarih taşır.
 *
 * `defterDuzeni.ts` ve bu dosya aynı ayrımı kullanıyor; tek tanım burada
 * durur çünkü bağımlılık yönü `defterDuzeni -> parser` şeklindedir.
 */
export function etiketSatiriMi(degerler: readonly unknown[]): boolean {
  const olcu = satirOlcusu(degerler);
  if (olcu.kesintisiz < 1) return false;
  if (olcu.dolu !== olcu.kesintisiz) return false;
  return degerler.slice(0, olcu.kesintisiz).every((deger) => {
    if (deger instanceof Date || typeof deger === 'number') return false;
    return /\p{L}/u.test(String(deger ?? '').trim());
  });
}

/**
 * İÇ İÇE ANA/DETAY TABLOLARINI TEK TABLODA BİRLEŞTİRİR.
 *
 * Gerçek bir Logo Bulut "Envanter Raporu" çıktısında ölçüldü (2026-09-13).
 * Dosya TEK tablo değil, İKİ tablonun dönüşümlü tekrarıdır:
 *
 *   Malzeme Türü|Malzeme Kodu|...|Envanter Miktarı|...        <- ANA BAŞLIK (14)
 *   TM|REAI...STK.10|...|0|ADET|0|0|0                         <- ANA SATIR   (14)
 *   Ambar|Ambar Adı|Envanter Miktarı|Birim|...                <- DETAY BAŞLIK (7)
 *   01.01.02|01|-13|ADET|0|0|0                                <- DETAY SATIR  (7)
 *   <ana başlık yeniden>  ...                                 <- DÖNÜŞÜMLÜ
 *
 * ÖLÇÜLEN ZARAR: dosya 14 kolonluk ana başlıkla okunuyor, 7 kolonluk detay
 * satırları o çerçeveye hizalanıyordu. GERÇEK MİKTAR (-13) `Varyant
 * Açıklaması` hücresine düşüyordu. Kapsam %0'dı ve HATA VERİLMİYORDU --
 * sessizce KARIŞMIŞ bir okuma, reddetmekten kötüdür.
 *
 * VERİNİN TANESİ DETAYDIR. Ana satırın `Envanter Miktarı` değeri 0'dır;
 * gerçek miktar ambar satırındadır (ölçüldü: ana 0, detay -13). Ana satır bir
 * BLOK BAŞIDIR ve malzeme kimliğini taşır -- `hesapBlokBasligi` ve
 * `malzemeBlokBasligi` ile aynı iş, kimlik bu kez bir TABLO SATIRINDA.
 *
 * Sonuç: ana tablonun YALNIZCA detayda bulunmayan kolonları + detay
 * tablosunun tüm kolonları. Çakışan kolonlarda DETAY değeri kazanır, çünkü
 * tane odur.
 *
 * AYIRT EDİCİ -- neden "eklenmiş ikinci tablo" ile karışmaz: ekli tabloda
 * ikinci başlık BİR KEZ görünür ve ardından dosya biter; iç içe yapıda ana
 * başlık detay başlığından SONRA YENİDEN görünür. Dönüşümlülük testi ikisini
 * kesin olarak ayırır (bkz. `ekliTabloKuyrugunuAt`).
 *
 * ÖLÇÜLEMEYEN SINIR -- BİLEREK YAZILIYOR: tek malzemeli bir envanter
 * raporunda ana başlık tekrar etmez, dolayısıyla kural çalışmaz ve dosya
 * eskisi gibi okunur. Dönüşümlülükten daha zayıf bir koşul, ekli tablo
 * raporlarını da yakalayıp onları bozardı; kaçırmak, yanlış birleştirmekten
 * iyidir. Çok bloklu bir örnek elde varken tek bloklu örnek yoktu.
 */
export function icIceAnaDetayBirlestir(rows: string[][]): string[][] {
  if (rows.length < 4) return rows;
  const anaBaslik = rows[0];
  if (!etiketSatiriMi(anaBaslik)) return rows;

  const etiketler = (row: readonly string[]) => row.map((hucre) => normalizeLabel(hucre ?? ''));
  const ayniBaslik = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && etiketler(a).every((etiket, index) => etiket === etiketler(b)[index]);

  // DETAY BASLIGI: ana basliktan DAR, farkli ve etiket seklinde ilk satir.
  const detayIndeks = rows.findIndex((row, index) =>
    index > 0 && row.length < anaBaslik.length && etiketSatiriMi(row) && !ayniBaslik(row, anaBaslik));
  if (detayIndeks < 0) return rows;
  const detayBaslik = rows[detayIndeks];

  // DONUSUMLULUK: ana baslik detay basligindan SONRA yeniden gorunmeli.
  if (!rows.slice(detayIndeks + 1).some((row) => ayniBaslik(row, anaBaslik))) return rows;

  const detayEtiketleri = new Set(etiketler(detayBaslik));
  const anaTekilIndeksler = anaBaslik
    .map((_, index) => index)
    .filter((index) => !detayEtiketleri.has(normalizeLabel(anaBaslik[index] ?? '')));

  const birlesikBaslik = [...anaTekilIndeksler.map((index) => anaBaslik[index]), ...detayBaslik];
  const birlesik: string[][] = [birlesikBaslik];
  let anaDegerler: string[] = anaTekilIndeksler.map(() => '');

  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (ayniBaslik(row, anaBaslik) || ayniBaslik(row, detayBaslik)) continue;
    if (row.length === anaBaslik.length) {
      // Ana satir VERI DEGILDIR ama KIMLIK TASIR; detay satirlarina inilir.
      anaDegerler = anaTekilIndeksler.map((kolon) => row[kolon] ?? '');
      continue;
    }
    if (row.length === detayBaslik.length) birlesik.push([...anaDegerler, ...row]);
  }

  // Hic detay satiri cikmadiysa birlestirme bir sey kazandirmiyor.
  return birlesik.length > 1 ? birlesik : rows;
}

/**
 * ALT BLOK (DETAY) SATIRLARINI ATAR — aynı genişlikte iç içe düzen.
 *
 * Gerçek bir Logo Bulut "Borç Yaşlandırma Raporu" METİN çıktısında ölçüldü
 * (2026-09-13). XLSX çıktısı yalnızca cari düzeyi verir; METİN çıktısı her
 * carinin altına FİŞ DÜZEYİ bir alt blok ekler ve alt başlık ana başlıkla
 * AYNI GENİŞLİKTEDİR -- yalnızca baştaki kimlik kolonları yeniden adlanır,
 * 12 yaşlandırma kovası birebir aynı kalır:
 *
 *   Cari Hesap Kodu|Cari Hesap Ünvanı|Para Birimi|Bakiye|-/0|0/29|...   <- ANA
 *   ORNEK.MUS.001  |ÖRNEK MÜŞTERİ    |TRY        |3.950 | 0 |3.950|...  <- CARİ
 *   Vade Tarihi|İşlem Tarihi|Fiş No|İşlem Türü   |-/0|0/29|...          <- ALT BAŞLIK
 *   12/09/2026 |12/09/2026  |2609..|(08) Toptan Satış Faturası|...      <- FİŞ
 *
 * ÖLÇÜLEN ZARAR: alt başlık VERİ SATIRI sayılıyordu; `Cari Hesap Kodu`
 * hücresine "Vade Tarihi" METNİ, `Bakiye` hücresine "İşlem Türü" giriyordu.
 * Kapsam %18.75'te takılıyordu ve HATA VERİLMİYORDU.
 *
 * NEDEN BİRLEŞTİRİLMİYOR DA ATILIYOR -- ölçülerek karar verildi:
 *
 *   1. `Bakiye` CARİ DÜZEYİ TOPLAMDIR. Her fiş satırına kopyalanırsa
 *      toplandığında 3.950 yerine 7.900 çıkar. Bir muhasebe ürününde bu,
 *      sessizce yanlış cevap üretmektir.
 *   2. Fiş satırlarının `Bakiye` karşılığı YOKTUR; fişin tutarı kova
 *      kolonlarının içindedir. Kova SINIRLARININ anlamı (`0 / 29` vadesi
 *      geçmiş gün mü, vadeye kalan gün mü?) tek örnekten çıkarılamadığı için
 *      bilerek yorumlanmıyor -- dolayısıyla birleştirme hiçbir alanı
 *      açmazdı, yalnızca çift sayma riski eklerdi.
 *   3. Atıldığında dosya aynı raporun XLSX çıktısıyla BİREBİR aynı okunur ve
 *      `Bakiye` açık bakiye olarak eşleşir (bkz. `yaslandirmaContext`).
 *
 * ATILAN BİLGİ KAYBEDİLİYOR: fiş düzeyi yaşlandırma gerçek veridir. Fiş
 * bazında vade takibi zaten "Kapanmamış İşlemler Dökümü"nden GERÇEK VADE
 * TARİHİYLE geliyor; oradaki okuma kova yorumu gerektirmediği için daha
 * güvenilirdir.
 *
 * AYIRT EDİCİ: alt başlık, ana başlığın kolonlarının ÇOĞUNU birebir tekrar
 * eder ve yalnızca baştaki kimlik kolonlarını yeniden adlandırır. Ortak SON
 * EK en az yarı genişlik olmalı; birebir AYNI başlık ise alt blok değil,
 * sıradan bir başlık tekrarıdır.
 */
export function altBlokSatirlariniAt(rows: string[][]): string[][] {
  if (rows.length < 3) return rows;
  const baslik = rows[0];
  /**
   * `etiketSatiriMi` BURADA KULLANILMAZ. O kural her hucrenin HARF tasimasini
   * ister; yaslandirma basligindaki kova adlari (`0 / 29`, `300 / +`) ise
   * harf tasimaz ve kural ana basligi hic baslik saymazdi (olculdu
   * 2026-09-13: kural bu yuzden hic tetiklenmedi). Etiket sarti yalnizca
   * FARKLILASAN ON EKE uygulanir -- ortak son ek tanim geregi basligin kendi
   * etiketleridir ve sinanmasi gereksizdir.
   */
  const etiketler = (row: readonly string[]) => row.map((hucre) => normalizeLabel(hucre ?? ''));
  const anaEtiketler = etiketler(baslik);
  const ayniBaslik = (row: readonly string[]) =>
    row.length === baslik.length && etiketler(row).every((etiket, index) => etiket === anaEtiketler[index]);

  /** Ana baslikla ortak SON EK uzunlugu. */
  const ortakSonEk = (row: readonly string[]): number => {
    const satirEtiketleri = etiketler(row);
    let uzunluk = 0;
    while (uzunluk < row.length
      && satirEtiketleri[row.length - 1 - uzunluk] === anaEtiketler[baslik.length - 1 - uzunluk]) uzunluk += 1;
    return uzunluk;
  };

  /**
   * TEK AYIRT EDICI ORTAK SON EKTIR, ve tek basina yeterlidir: bir VERI
   * satiri basligin son etiketlerini birebir yeniden uretmez. Sayisal
   * degerler kova adlarina esit cikmaz.
   *
   * OLCULDU VE YAZILMADI (2026-09-13): "farklilasan on ek bir etiket dizisi
   * olmali" kosulu da yazilmisti. SABOTAJ GEREKLILIGINI KANITLAYAMADI --
   * kaldirildiginda hicbir test dusmedi, cunku son ek sarti zaten her veri
   * satirini eliyor. Ustelik kolon adi SAYI olan mesru bir alt basligi
   * (ornegin bir yil kolonu) yanlislikla reddedebilirdi. Kanitlanamayan ve
   * zarar verebilecek satir eklenmedi.
   *
   * `ayniBaslik` kontrolu de burada GEREKSIZDI: esit genislikte iken ortak
   * son ekin satirin tamami olmasi, basligin birebir tekrari demektir. Tek
   * kosula indirildi. (Donguda `ayniBaslik` yuk tasiyor: alt blogu kapatir.)
   */
  const altBaslikMi = (row: readonly string[]) => {
    if (row.length !== baslik.length) return false;
    const sonEk = ortakSonEk(row);
    if (sonEk < 2 || sonEk < baslik.length / 2) return false;
    return sonEk < row.length;
  };

  if (!rows.some((row, index) => index > 0 && altBaslikMi(row))) return rows;

  const kalan: string[][] = [baslik];
  let altBloktayiz = false;
  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (altBaslikMi(row)) { altBloktayiz = true; continue; }
    // Ana basligin tekrari alt blogu KAPATIR; kendisi de veri degildir.
    if (ayniBaslik(row)) { altBloktayiz = false; continue; }
    if (!altBloktayiz) kalan.push(row);
  }
  return kalan.length > 1 ? kalan : rows;
}
