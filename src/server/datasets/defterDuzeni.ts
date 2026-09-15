/**
 * HESAP BLOKLU DEFTER ÇIKTILARI (Büyük Defter / Defteri Kebir).
 *
 * Gerçek bir Logo Bulut "Büyük Defter" çıktısında ölçüldü (2026-09-12).
 * Bu rapor DÜZ BİR TABLO DEĞİLDİR; iki ayrı yapıyı birden taşır:
 *
 * 1) HESAP BLOKLARI — her muhasebe hesabı için ayrı bölüm:
 *
 *      Hesap Kodu/Açıklaması | : | 100 | / | KASA HESABI      <- blok başı
 *      Tarih | Fiş Türü | ... | Borç | Tarih | ... | Alacak    <- kolon başlığı
 *      <satırlar>
 *      (boş) | Sayfa Toplamları | ... | Borç | 5.000 TL | ...  <- toplam
 *
 *    HESAP KODU YALNIZCA BLOK BAŞINDA vardır; satırların kendisinde yoktur.
 *    Blok başı satırı atılırsa dosya "hangi hesap" bilgisini tümüyle
 *    kaybeder ve Tekdüzen Hesap Planı özeti üretilemez.
 *
 * 2) ÇİFT TARAFLI (T) DÜZEN — borç ve alacak YAN YANA iki tablodur:
 *
 *      Tarih|Fiş Türü|Fiş No|Yev.No|Açıklama|Borç ‖ Tarih|Fiş Türü|Fiş No|Yev.No|Açıklama|Alacak
 *
 *    Kolon adları bilerek tekrar eder. Her satırın YA sol YA sağ tarafı
 *    doludur; biri borç, öbürü alacak kaydıdır.
 *
 * ÖLÇÜLEN ZARAR: ürün bu dosyayı HATA VERMEDEN yüklüyor, blok başı satırını
 * kolon başlığı sanıyor ve hiçbir kolonu tanıyamıyordu (kapsam %0). Sessizce
 * yanlış okumak, reddetmekten daha kötüdür — kullanıcı fark etmez.
 *
 * UYDURMA YOK: buradaki tek "ekleme" blok başındaki hesap kodunun o bloğun
 * satırlarına taşınmasıdır. Bilgi dosyada zaten vardır; yalnızca satır
 * düzeyine indirilir. Tutar, tarih veya hesap ADI tahmin edilmez.
 */

import { normalizeLabel, etiketSatiriMi, satirOlcusu } from '../ml/parser';

export interface CiftTarafliDuzen {
  /** Sol ve sağ tablonun kolon sayısı (ikisi eşit). */
  yariGenislik: number;
}

export interface HesapBloku {
  kod: string;
  ad: string;
}

const metin = (deger: unknown): string => (deger === null || deger === undefined ? '' : String(deger)).trim();

/**
 * Başlık satırı çift taraflı mı?
 *
 * Koşul bilerek DAR tutuldu: iki yarı, SON hücreleri dışında birebir aynı
 * etiketleri taşımalı (son hücreler ise farklı olmalı — `Borç` ve `Alacak`).
 * Yalnızca "kolon adı tekrar ediyor" demek yeterli değildir; gerçek bir
 * tabloda da aynı ad iki kez geçebilir (ölçüldü: Logo Ayrıntılı Fiş
 * Listesi `Har. Özel Kodu` başlığını meşru olarak iki kez taşıyor).
 */
export function ciftTarafliDuzen(basliklar: string[]): CiftTarafliDuzen | null {
  const genislik = basliklar.length;
  if (genislik < 4 || genislik % 2 !== 0) return null;
  const yariGenislik = genislik / 2;

  for (let index = 0; index < yariGenislik - 1; index += 1) {
    const sol = normalizeLabel(metin(basliklar[index]));
    const sag = normalizeLabel(metin(basliklar[yariGenislik + index]));
    if (!sol || sol !== sag) return null;
  }
  const solSon = normalizeLabel(metin(basliklar[yariGenislik - 1]));
  const sagSon = normalizeLabel(metin(basliklar[genislik - 1]));
  if (!solSon || !sagSon || solSon === sagSon) return null;
  return { yariGenislik };
}

/** Katlanmış başlık: sol yarının tamamı + sağ yarının SON kolonu. */
export function katlanmisBasliklar(basliklar: string[], duzen: CiftTarafliDuzen): string[] {
  return [...basliklar.slice(0, duzen.yariGenislik), basliklar[basliklar.length - 1]];
}

/**
 * Bir fiziksel satırı katlanmış düzene çevirir.
 *
 * İki taraf da doluysa İKİ AYRI satır üretilir. Tek satıra sıkıştırmak,
 * birbiriyle ilgisiz iki kaydı birleştirmek olurdu.
 */
export function katlanmisSatirlar(degerler: unknown[], duzen: CiftTarafliDuzen): unknown[][] {
  const { yariGenislik } = duzen;
  const sol = degerler.slice(0, yariGenislik);
  const sag = degerler.slice(yariGenislik, yariGenislik * 2);
  const doluMu = (dizi: unknown[]) => dizi.some((deger) => metin(deger) !== '');

  const satirlar: unknown[][] = [];
  if (doluMu(sol)) satirlar.push([...sol, '']);
  if (doluMu(sag)) satirlar.push([...sag.slice(0, yariGenislik - 1), '', sag[yariGenislik - 1]]);
  return satirlar;
}

/**
 * Blok başı satırından hesap kodu ve adını çıkarır.
 *
 * Şekil: `Hesap Kodu/Açıklaması | : | 100 | / | KASA HESABI`
 * Ad ayracı `/` yoksa ad boş bırakılır — UYDURULMAZ.
 */
export function hesapBlokBasligi(degerler: unknown[]): HesapBloku | null {
  if (metin(degerler[1]) !== ':') return null;
  if (!/^hesap kodu/.test(normalizeLabel(metin(degerler[0])))) return null;
  const kod = metin(degerler[2]);
  if (!kod) return null;
  return { kod, ad: metin(degerler[3]) === '/' ? metin(degerler[4]) : '' };
}

/**
 * Rapor toplamı satırı mı? (`Sayfa Toplamları`, `Büyük Defter Genel Toplamı`)
 *
 * İlk DOLU hücreye bakılır; bu satırlarda ilk hücre boştur, etiket ikinci
 * hücrededir. Kural yalnızca defter düzeni tanındığında uygulanır, bu yüzden
 * başka dosya biçimlerine dokunmaz.
 */
export function defterToplamSatiriMi(degerler: unknown[]): boolean {
  const ilkDolu = degerler.map(metin).find((deger) => deger !== '');
  if (!ilkDolu) return false;
  return /(^|\s)(toplam|toplami|toplamlari)$/.test(normalizeLabel(ilkDolu));
}

/**
 * YEVMİYE DEFTERİ — madde bloklu düzen.
 *
 * Gerçek bir Logo Bulut "Yevmiye Defteri" çıktısında ölçüldü (2026-09-12):
 *
 *     Madde | Hesap/İsim/Açıklama | Detay | Borç | Alacak   <- kolon başlığı
 *     0     | 11.09.2026                                    <- MADDE BAŞI
 *     120   | ALICILAR            |       | 12000 | 0
 *     391   | HESAPLANAN KDV      |       | 0     | 2000
 *
 * `Madde` kolonu İKİ İŞ YAPAR: madde başı satırında madde numarasını,
 * kalem satırlarında HESAP KODUNU taşır. `Hesap/İsim/Açıklama` kolonu da
 * madde başında FİŞ TARİHİNİ, kalemlerde hesap adını taşır.
 *
 * ÖLÇÜLEN ZARAR: madde başı satırları veri sayılıyor, dosyanın tek tarih
 * bilgisi (fiş tarihi) hiçbir kolona bağlanamıyor ve hesap kodu
 * tanınmadığı için mali özet hiç üretilemiyordu.
 */

/** Başlık `Madde` ile başlıyor ve borç/alacak çifti varsa yevmiye düzenidir. */
export function yevmiyeDuzeniMi(basliklar: string[]): boolean {
  const etiketler = basliklar.map((baslik) => normalizeLabel(metin(baslik)));
  if (etiketler[0] !== 'madde') return false;
  return etiketler.includes('borc') && etiketler.includes('alacak');
}

export interface MaddeBloku {
  maddeNo: string;
  tarih: unknown;
}

/**
 * Madde başı satırı: ilk hücre madde no, ikinci hücre GERÇEK BİR TARİH,
 * geri kalan hücrelerin TAMAMI boş. Son koşul şart: bir kalem satırında
 * her zaman borç ya da alacak doludur, dolayısıyla kalem satırı bu kalıba
 * hiçbir zaman uymaz.
 */
export function maddeBlokBasligi(degerler: unknown[]): MaddeBloku | null {
  if (!(degerler[1] instanceof Date)) return null;
  const maddeNo = metin(degerler[0]);
  if (!maddeNo) return null;
  if (degerler.slice(2).some((deger) => metin(deger) !== '')) return null;
  return { maddeNo, tarih: degerler[1] };
}

/**
 * GRUP BAŞLIĞI KATMANI — kolon başlığının ÜSTÜNDEKİ süs bandı.
 *
 * Gerçek bir Logo Bulut "Malzeme Ekstresi" çıktısında ölçüldü (2026-09-13):
 *
 *     satır 3   Girişler | Çıkışlar                              <- SÜS BANDI
 *     satır 4   Fiş Tarihi | Saat | ... | G. Miktar | ... |
 *               Ç. Miktar | ... | Ç. Toplam                      <- ASIL BAŞLIK
 *     satır 5+  <veri>
 *
 * ÖLÇÜLEN ZARAR: başlık arayıcısı 3. satırı seçiyordu (ilk hücresi dolu,
 * iki hücresi kesintisiz, tarih hücresi yok — hiçbir önsöz koşuluna
 * takılmıyor). Dosya `["Girişler","Çıkışlar"]` iki kolon olarak okunuyor,
 * kapsam %0 çıkıyordu. HATA VERİLMİYORDU.
 *
 * Bant BİRLEŞTİRİLMİŞ HÜCRE DEĞİLDİR (ölçüldü: dosyada hiç birleşik alan
 * yok, Logo iki ayrı hücreye yazıyor), dolayısıyla birleşme bilgisinden
 * anlaşılamaz.
 *
 * KULLANILAN AYIRT EDİCİ — ve neden sağlam olduğu: 2 kolonluk bir tablonun
 * 21 kolonluk veri satırı OLAMAZ. Başlık tablonun genişliğini tanımlar;
 * altındaki satır KESİNTİSİZ olarak daha genişse üstteki satır o tablonun
 * başlığı değildir. Alt satırın ayrıca BAŞLIK ŞEKLİNDE olması da istenir:
 * boşluksuz ve her hücresi HARF içeren bir etiket. Bir veri satırında
 * neredeyse her zaman tarih ya da çıplak sayı bulunur ve o zaman kural
 * çalışmaz — "başlıktan geniş veri satırı" olan bozuk dosyalar eskisi gibi
 * açık hatayla reddedilmeye devam eder.
 *
 * Kural GRUP ADLARINA BAKMAZ: `Girişler`/`Çıkışlar` etiketleri hiçbir yerde
 * geçmez, yalnızca iki satırın şekli karşılaştırılır.
 */
export function grupBasligiKatmaniMi(ustSatir: unknown[], altSatir: unknown[]): boolean {
  const ust = satirOlcusu(ustSatir);
  const alt = satirOlcusu(altSatir);
  /**
   * IKI SATIRIN DA ETIKET SEKLINDE OLMASI SARTTIR.
   *
   * Kural ilk yazildiginda yalnizca ALT satira bakiyordu ve GERCEK VERI
   * SATIRLARINI YUTTU (olculdu 2026-09-13, Yevmiye Defteri fixture'i):
   * `600 | YURTICI SATISLAR | (bos) | 0 | 10000` kaleminin kesintisiz dizisi
   * 2'dir, cunku `Detay` hucresi bostur; hemen ardindan rapor kolon
   * basligini TEKRARLADIGI icin alt satir 5 hucreyle daha genisti. Sonuc:
   * sekiz kalemden ikisi kayboldu (9 satir yerine 7).
   *
   * Bir grup bandi BOSLUKSUZDUR (`Girisler | Cikislar`); bir kalem satiri
   * ise neredeyse her zaman bosluklu ve icinde ciplak sayi tasir. `dolu ===
   * kesintisiz` ve "her hucre harf tasir" kosullari ikisini birbirinden
   * kesin olarak ayirir.
   */
  if (!etiketSatiriMi(ustSatir)) return false;
  if (!etiketSatiriMi(altSatir)) return false;
  // Asil baslik tablonun genisligini tanimlar: altindaki satir DAHA GENIS olamaz.
  return alt.kesintisiz > ust.kesintisiz;
}

/**
 * MALZEME BLOKLU EKSTRE — malzeme kodu blok başındadır, satırlarda YOKTUR.
 *
 * Gerçek bir Logo Bulut "Malzeme Ekstresi" çıktısında ölçüldü (2026-09-13).
 * Rapor her malzeme için ayrı bölüm yazar ve bölüm başına `Etiket : Değer`
 * çeşnisi bir satır koyar:
 *
 *     (boş) | Malzeme/Hizmet Türü | : | (TM) Ticari Mal |
 *     Malzeme/Hizmet Kodu | REAI.TEST.STK.10 | (boş) | Ana Birim | : |
 *     ADET | ... | Malzeme/Hizmet Açıklaması | : | REAI TEST URUN KDV10 | ...
 *
 * ÖLÇÜLEN ZARAR: satır atılıyordu ve dosyadaki ÜÇ hareketin hangi malzemeye
 * ait olduğu tümden kayboluyordu — ikisi STK.10, biri STK.20. Malzemesi
 * bilinmeyen bir stok ekstresi hiçbir şeye yaramaz.
 *
 * Dikkat: `Malzeme/Hizmet Kodu` etiketinin ardından İKİ NOKTA YOKTUR, değer
 * doğrudan gelir; `Açıklaması` etiketinin ardından ise vardır. Bu yüzden
 * arayıcı ayracı atlar ama BOŞLUĞU atlamaz: değer bulunamazsa boş döner,
 * UYDURULMAZ (Logo'nun "başlığı bir sol sütuna yazma" alışkanlığı biliniyor
 * ve o durumda tahmin yapmamak kuralın kendisidir).
 *
 * `hesapBlokBasligi` ile aynı iştir, farklı şekilde: orada `: | kod | / | ad`
 * sabit dizilimi vardı, burada etiket/değer çiftleri satır içinde dağınıktır.
 */
export interface MalzemeBloku {
  kod: string;
  ad: string;
}

/** `Etiket : Değer` çeşnisi içinde bir etiketin değerini bulur. */
function blokEtiketDegeri(degerler: unknown[], kalip: RegExp): string {
  for (let index = 0; index < degerler.length; index += 1) {
    if (!kalip.test(normalizeLabel(metin(degerler[index])))) continue;
    for (let sonra = index + 1; sonra < degerler.length; sonra += 1) {
      const deger = metin(degerler[sonra]);
      if (deger === ':') continue;
      return deger;
    }
    return '';
  }
  return '';
}

const MALZEME_KODU = /^(malzeme|malzeme hizmet|stok|urun) kodu$/;
const MALZEME_ADI = /^(malzeme|malzeme hizmet|stok|urun) (aciklamasi|adi)$/;

export function malzemeBlokBasligi(degerler: unknown[]): MalzemeBloku | null {
  /**
   * KOLON BASLIGI BLOK BASI DEGILDIR.
   *
   * OLCULEN CAPRAZ-SATICI HATASI (2026-09-13): Netsis stok hareketi
   * fixture'inin kolon basligi `STOK_KODU;STOK_ADI;STHAR_TARIH;...` seklinde
   * ve `STOK_KODU` normalize edilince tam olarak `stok kodu` cikiyor. Kural
   * once yalnizca etikete bakiyordu ve Netsis BASLIGINI blok basi sanip
   * kod olarak `STOK_ADI` degerini aliyordu. Satisilar arasi regresyon testi
   * yakaladi -- kullanicinin "birini duzeltirken obürünü bozmak" endisesi
   * tam olarak buydu.
   *
   * AYIRT EDICI, kod tabaninin kendi deyimi: blok basi bir `Etiket : Deger`
   * cesnisidir ve TEK BASINA DURAN bir ":" hucresi tasir. `hesapBlokBasligi`,
   * `onsozMu` ve `raporDipnotuMu` ayni isareti kullanir. Gercek bir kolon
   * basliginda ya da veri satirinda tek basina iki nokta bulunmaz.
   */
  if (!degerler.some((deger) => metin(deger) === ':')) return null;
  const kod = blokEtiketDegeri(degerler, MALZEME_KODU);
  if (!kod) return null;
  return { kod, ad: blokEtiketDegeri(degerler, MALZEME_ADI) };
}
