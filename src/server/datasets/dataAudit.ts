import {
  parseCsv,
  inferDateOrder,
  parseDateWithOrder,
  formatDateOnly,
  columnToNumbers,
  dateOrderEvidence
} from '../ml/parser';

/**
 * VERI DENETCISI — dosyadaki somut, DOGRULANABILIR sorunlari bulur.
 *
 * Neden ayri bir yetenek: bir tahmin "bekleyip gorulur", ama bir veri bulgusu
 * bugun kontrol edilebilir. Kullanici dosyasini acip bakar, dogru cikar,
 * urune guvenir. Olculdu — `data/muhasebe-holdout/mh-01-online-retail-tam-tablo.csv`
 * (41.685 satir, gercek muhasebe disa aktarimi) su dordunu birden tasiyor:
 * tek kaydin gunu belirlemesi, sistematik eksik gun, Excel kacis karakterli
 * sayilar ve yinelenen kayitlar.
 *
 * UC KURAL, HEPSI ZORUNLU:
 *
 * 1. HER BULGU SATIR GOSTERIR. "Veri kaliteniz dusuk" gibi denetlenemez bir
 *    puan uretmiyoruz; kullanicinin acip bakabilecegi satir siralari veriyoruz.
 * 2. HER BULGU NE OLMADIGINI SOYLER (`limitation`). Bir kaydin sira disi
 *    olmasi hata veya suistimal KANITI degildir; cogu zaman mesru bir toplu
 *    islemdir. Bunu yazmayan bir denetci, kullaniciyi yanlis suclamaya iter.
 * 3. TEMIZ VERIDE SUSAR. Her kontrolun yanlis pozitif orani korpuslarda
 *    olculur; oten ama aciklanamayan kontrol urune girmez.
 */
export interface AuditFinding {
  code: string;
  title: string;
  /** Ne bulundu — sayilarla, kullanicinin dilinde. */
  detail: string;
  /** Bu bulgunun NE OLMADIGI. Bos birakilamaz. */
  limitation: string;
  /** Kullanicinin dogrulayabilmesi icin govde satir siralari (0 tabanli). */
  affectedRowIndexes: number[];
  /**
   * Bu bulgunun dogru cevabi satiri HARIC TUTMAK mi?
   *
   * Her bulgu icin degil. `KACIS_KARAKTERLI_SAYI` bulgusu kendi metninde
   * "bu bir hesaplama hatasi degildir" diyor — yanina "haric tut" dugmesi
   * koymak kullaniciyi saglam kayitlari silmeye iter. Bulgunun soyledigi sey
   * ile sunulan eylem celisemez.
   *
   * Satir gosteren her bulgu eyleme donusmek zorunda degil; bazilari yalnizca
   * BILGIDIR ve dogru davranis kullanicinin bilgilenip devam etmesidir.
   */
  actionable: boolean;
  /** Siralama icin buyukluk; anlami koda gore degisir. */
  magnitude: number;
}

export interface DataAuditResult {
  filename: string;
  rowCount: number;
  /** Kac kontrol kosuldu — "hicbir sey bulunamadi" ile "hic bakilmadi" ayrilsin. */
  checksRun: number;
  findings: AuditFinding[];
}

const GUN_ADLARI = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const tr = (value: number): string => new Intl.NumberFormat('tr-TR', { maximumFractionDigits: 2 }).format(value);

const medyan = (values: number[]): number => {
  const sirali = [...values].sort((left, right) => left - right);
  const orta = sirali.length >> 1;
  return sirali.length % 2 ? sirali[orta] : (sirali[orta - 1] + sirali[orta]) / 2;
};

/**
 * Tek bir kaydin TIPIK BIR GUNUN TAMAMINDAN buyuk olmasi.
 *
 * Olcut "gunun geri kalanina gore" DEGIL, "tipik bir gune gore". Ikisi
 * olculerek karsilastirildi (en yuksek oran, dosya basina):
 *
 *                             kalana gore   TIPIK GUNE gore
 *   mh-01 (gercek sorun)         53.7x          77.3x
 *   07-facebook-live             41.9x           8.6x
 *   21-istanbul-daily-traffic    36.1x           1.2x
 *   15-bike-sharing               1.5x           0.9x
 *   tr-01/02/03/05, 16-seoul   0.0-0.4x       0.0-0.2x
 *
 * "Kalana gore" olcutu `21-istanbul`'u 36x ile en tepeye koyuyordu; oysa orada
 * kayit tipik bir gunun ancak 1.2 katı, yani seriyi bozmuyor. `15-bike` de
 * 1.5x ile otuyordu ama tipik gune gore 0.9x, yani hic bulgu degil.
 *
 * ESIK UYDURULMADI: oran > 1 demek, "bu tek kayit normal bir GUNUN tamamindan
 * buyuk" demektir. Olcutu cumlenin kendisi tanimliyor.
 */
function tekKayitHakimiyeti(
  body: string[][],
  gunler: Array<string | null>,
  degerler: Array<number | null>
): AuditFinding | null {
  const donemler = new Map<string, Array<{ index: number; value: number }>>();
  body.forEach((_row, index) => {
    const gun = gunler[index];
    const value = degerler[index];
    if (!gun || value === null) return;
    const kova = donemler.get(gun) ?? [];
    kova.push({ index, value });
    donemler.set(gun, kova);
  });
  if (donemler.size < 10) return null;

  const gunlukBuyukluk = Array.from(donemler.values())
    .map((kayitlar) => Math.abs(kayitlar.reduce((sum, item) => sum + item.value, 0)));
  const tipikGun = medyan(gunlukBuyukluk);
  if (!(tipikGun > 0)) return null;

  const bulgular: Array<{ gun: string; index: number; oran: number; value: number }> = [];
  for (const [gun, kayitlar] of donemler) {
    const enBuyuk = kayitlar.reduce((max, item) => (Math.abs(item.value) > Math.abs(max.value) ? item : max), kayitlar[0]);
    const oran = Math.abs(enBuyuk.value) / tipikGun;
    if (oran <= 1) continue;
    bulgular.push({ gun, index: enBuyuk.index, oran, value: enBuyuk.value });
  }
  if (bulgular.length === 0) return null;
  bulgular.sort((left, right) => right.oran - left.oran);
  const enUst = bulgular.slice(0, 5);

  return {
    code: 'TEK_KAYIT_DONEMI_BELIRLIYOR',
    title: 'Tek bir kayıt, normal bir günün tamamından büyük',
    detail: `${bulgular.length} kayıt, tipik bir günün tamamından (${tr(Math.round(tipikGun))}) büyük. `
      + `En büyüğü ${enUst[0].gun} tarihli kayıt: ${tr(enUst[0].value)}, yani tipik günün `
      + `${tr(Math.round(enUst[0].oran * 10) / 10)} katı.`,
    limitation: 'Bu, kaydın hatalı olduğunun kanıtı DEĞİLDİR; toplu bir sipariş ya da iptal tamamen meşru olabilir. '
      + 'Söylenen tek şey, o günün toplamının tek bir kayda dayandığı ve günlük eğilim gibi okunmasının yanıltacağıdır.',
    affectedRowIndexes: enUst.map((item) => item.index),
    // Tek seferlik toplu bir kayit gunluk egilimi bozuyorsa, haric tutmak
    // mesru bir kullanici karari.
    actionable: true,
    magnitude: enUst[0].oran
  };
}

/**
 * Haftanin bir gununun tamamen eksik olmasi.
 *
 * Olculdu (`mh-01`): 305 gunluk seride Cumartesi sayisi SIFIR, diger gunler
 * 47-53 arasi. Isletme o gun kapali; bu, mevsimsel modelin haftalik deseni
 * yanlis ogrenmesine yol acar ve kullanicinin bilmesi gereken bir seydir.
 *
 * En az 8 haftalik acikligi olan serilerde bakilir; kisa seride bir gunun hic
 * dusmemesi tesaduf olabilir.
 */
function sistematikEksikGun(gunler: Array<string | null>): AuditFinding | null {
  const benzersiz = Array.from(new Set(gunler.filter((gun): gun is string => Boolean(gun))));
  if (benzersiz.length < 56) return null;
  const sayac = new Map<number, number>();
  for (const gun of benzersiz) {
    const haftaGunu = new Date(`${gun}T00:00:00`).getDay();
    sayac.set(haftaGunu, (sayac.get(haftaGunu) ?? 0) + 1);
  }
  const eksikler = [0, 1, 2, 3, 4, 5, 6].filter((gun) => (sayac.get(gun) ?? 0) === 0);
  if (eksikler.length === 0 || eksikler.length > 2) return null;
  const doluOrtalama = [0, 1, 2, 3, 4, 5, 6]
    .filter((gun) => (sayac.get(gun) ?? 0) > 0)
    .reduce((sum, gun) => sum + (sayac.get(gun) ?? 0), 0) / (7 - eksikler.length);

  return {
    code: 'SISTEMATIK_EKSIK_GUN',
    title: 'Haftanın bir günü veride hiç yok',
    detail: `${eksikler.map((gun) => GUN_ADLARI[gun]).join(' ve ')} günlerine ait hiç kayıt yok; `
      + `diğer günlerde ortalama ${tr(Math.round(doluOrtalama))} gün kaydı var.`,
    limitation: 'Bu bir veri kaybı olmayabilir — işletme o gün kapalı olabilir. Ancak haftalık desen bu boşlukla '
      + 'öğrenildiği için, haftalık mevsimsellik içeren tahminler eksik gün üzerinden yorumlanmamalıdır.',
    affectedRowIndexes: [],
    actionable: false,
    magnitude: eksikler.length
  };
}

/**
 * Excel kacis karakteriyle yazilmis sayilar (`'-1.70`).
 *
 * Olculdu (`mh-01`): 724 tutar bu bicimde. Urunun ayristiricisi bunlari dogru
 * okuyor, ama kullanicinin bilmesi gerekir: bu degerler Excel'de METIN olarak
 * durur ve kendi formullerinde sessizce sifir sayilirlar.
 */
function kacisKarakterliSayilar(header: string[], body: string[][]): AuditFinding | null {
  const etkilenen: number[] = [];
  let kolon = '';
  for (let sutun = 0; sutun < header.length; sutun += 1) {
    const siralar: number[] = [];
    body.forEach((row, index) => {
      const ham = (row[sutun] ?? '').trim();
      if (ham.length > 1 && ham.startsWith("'") && /^-?[0-9]/.test(ham.slice(1))) siralar.push(index);
    });
    if (siralar.length > etkilenen.length) { etkilenen.length = 0; etkilenen.push(...siralar); kolon = header[sutun]; }
  }
  if (etkilenen.length === 0) return null;
  return {
    code: 'KACIS_KARAKTERLI_SAYI',
    title: 'Sayılar Excel kaçış karakteriyle yazılmış',
    detail: `"${kolon}" kolonunda ${tr(etkilenen.length)} değer kesme işaretiyle başlıyor (örnek: '-1.70). `
      + 'Bu sistem onları doğru okur.',
    limitation: 'Bu bir hesaplama hatası değildir — bu sistemde sayılar doğru okunuyor. Uyarının sebebi şu: '
      + 'aynı dosyayı Excel’de açıp formül yazarsanız bu hücreler METİN sayılır ve toplamlara girmez.',
    // BILGI AMACLI: bu satirlarda yanlis bir sey yok, sistem onlari dogru
    // okuyor. Haric tutulacak bir sey yok.
    affectedRowIndexes: etkilenen.slice(0, 20),
    actionable: false,
    magnitude: etkilenen.length
  };
}

/** Birebir ayni govde satirinin tekrari. */
function yinelenenKayitlar(body: string[][]): AuditFinding | null {
  const gorulen = new Map<string, number>();
  const tekrarlar: number[] = [];
  body.forEach((row, index) => {
    const anahtar = row.join('');
    if (gorulen.has(anahtar)) tekrarlar.push(index);
    else gorulen.set(anahtar, index);
  });
  if (tekrarlar.length === 0) return null;
  return {
    code: 'YINELENEN_KAYIT',
    title: 'Birebir aynı kayıt birden fazla kez var',
    detail: `${tr(tekrarlar.length)} satır, kendisinden önceki bir satırla TÜM kolonlarda aynı.`,
    limitation: 'Aynı olması hatalı olduğu anlamına gelmez; aynı gün aynı ürünün aynı adette iki kez satılması '
      + 'mümkündür. Yalnızca çift kayıt ihtimaline dikkat çekilir.',
    affectedRowIndexes: tekrarlar.slice(0, 20),
    // Cift kayit gercekse haric tutmak dogru cevap; kullanici karar verir.
    actionable: true,
    magnitude: tekrarlar.length
  };
}

/** Tarih duzeni veriden cozulemediyse (bkz. `dateOrderEvidence`). */
function belirsizTarihDuzeni(header: string[], body: string[][], dateIndex: number): AuditFinding | null {
  if (dateIndex < 0) return null;
  const kanit = dateOrderEvidence(body.map((row) => row[dateIndex] ?? ''));
  if (kanit === 'resolved' || kanit === 'not_applicable') return null;
  const tutarsiz = kanit === 'inconsistent';
  return {
    code: tutarsiz ? 'TARIH_DUZENI_TUTARSIZ' : 'TARIH_DUZENI_VARSAYILDI',
    title: tutarsiz ? 'Tarih biçimi satırdan satıra değişiyor' : 'Gün/ay sırası veriden belirlenemedi',
    detail: tutarsiz
      ? `"${header[dateIndex]}" kolonunda bazı satırlarda ilk bileşen, bazılarında ikinci bileşen 12'yi aşıyor.`
      : `"${header[dateIndex]}" kolonunda hiçbir satırda ilk iki bileşen 12'yi aşmıyor; Türkçe biçim varsayılarak gün önde okundu.`,
    limitation: tutarsiz
      ? 'Tek bir okuma bütün satırları doğru çözemez; tarihe dayanan her sonuç bu kolondan etkilenir.'
      : 'Varsayım doğru olabilir. Ancak dosya ay/gün biçimindeyse tarihler yanlış aylara düşer ve bu, veriden anlaşılamaz.',
    affectedRowIndexes: [],
    actionable: false,
    magnitude: tutarsiz ? 2 : 1
  };
}

/** Bir dosyayi denetler. Kolon secimleri cagirandan gelir; burada tahmin edilmez. */
export function auditDataset(
  fileContent: string,
  filename: string,
  options: { dateColumn?: string | null; targetColumn?: string | null } = {}
): DataAuditResult {
  const rows = parseCsv(fileContent);
  const header = rows[0] ?? [];
  const body = rows.slice(1);
  const findings: AuditFinding[] = [];
  let checksRun = 0;

  const dateIndex = options.dateColumn ? header.indexOf(options.dateColumn) : -1;
  const targetIndex = options.targetColumn ? header.indexOf(options.targetColumn) : -1;

  const gunler: Array<string | null> = new Array(body.length).fill(null);
  if (dateIndex >= 0) {
    const duzen = inferDateOrder(body.map((row) => row[dateIndex] ?? ''));
    body.forEach((row, index) => {
      const cozulen = parseDateWithOrder(row[dateIndex], duzen);
      gunler[index] = cozulen ? formatDateOnly(cozulen) : null;
    });
  }
  const degerler: Array<number | null> = targetIndex >= 0
    ? columnToNumbers(body.map((row) => row[targetIndex] ?? ''))
    : new Array(body.length).fill(null);

  if (dateIndex >= 0 && targetIndex >= 0) {
    checksRun += 1;
    const bulgu = tekKayitHakimiyeti(body, gunler, degerler);
    if (bulgu) findings.push(bulgu);
  }
  if (dateIndex >= 0) {
    checksRun += 2;
    const eksik = sistematikEksikGun(gunler);
    if (eksik) findings.push(eksik);
    const duzen = belirsizTarihDuzeni(header, body, dateIndex);
    if (duzen) findings.push(duzen);
  }
  checksRun += 2;
  const kacis = kacisKarakterliSayilar(header, body);
  if (kacis) findings.push(kacis);
  const yinelenen = yinelenenKayitlar(body);
  if (yinelenen) findings.push(yinelenen);

  return { filename, rowCount: body.length, checksRun, findings };
}
