import type { DatasetType } from '../../types';
import type { DetailedColumnProfile } from './types';
import type { ValueSignature } from './valueSignatures';

export type SemanticCriticality = 'LOW' | 'MEDIUM' | 'HIGH';
export type CanonicalDomain =
  | 'sales'
  | 'profitability'
  | 'accounting'
  | 'inventory'
  | 'customer'
  | 'feedback'
  | 'hr'
  | 'operations'
  | 'churn'
  /** Sigorta alt alanlari (YAPILACAK P3 §7.5). */
  | 'policy'
  | 'claim'
  | 'agency'
  | 'generic';

/**
 * VERI HASSASIYET SINIFI (YAPILACAK P3, P5'in hazirligi).
 *
 * `none`      Ticari veri; ozel erisim kisiti gerektirmez.
 * `pii`       Gercek kisiyi tanimlar veya tanimlanabilir kilar (ad, TCKN,
 *             telefon, adres, plaka). P5'te tokenlastirma/maskeleme hedefi.
 * `sensitive` KVKK'nin OZEL NITELIKLI verisi (saglik, bedeni hasar) veya
 *             finansal kimlik (IBAN). `pii`den daha dar erisim ister.
 *
 * NEDEN SEMANTIK KATMANDA: bir kolonun kisisel veri olup olmadigi ADINDAN
 * degil ANLAMINDAN bilinir. Eslemeyi yapan katman bunu biliyorsa maskeleme,
 * AI Gateway politikasi ve saklama kurallari TEK kaynaktan beslenir; her
 * modulun kendi kolon adi listesini tutmasi gerekmez.
 */
export type SemanticSensitivity = 'none' | 'pii' | 'sensitive';

export interface SemanticFieldDefinition {
  id: string;
  /** Existing analytics engines consume this stable compatibility key. */
  key: string;
  label: string;
  datasetType: DatasetType;
  domain: CanonicalDomain;
  expectedTypes: DetailedColumnProfile['type'][];
  aliases: string[];
  criticality: SemanticCriticality;
  nullable: boolean;
  required?: boolean;
  /**
   * "Bu alan ZORUNLU, ancak su alanlardan biri eslesmediyse."
   *
   * NEDEN VAR: `financial` tek bir belge turu degildir -- fatura listesi de,
   * MIZAN da, banka ekstresi de bu tiptedir. `required` global bir bayrak
   * oldugu icin fatura alanlari (`document_date` = Belge Tarihi,
   * `net_amount` = KDV Haric Tutar) MIZANDAN da isteniyordu. Mizanda ikisi
   * de YOKTUR ve olmasi da gerekmez; sonucta kolonlarinin tamami dogru
   * taninan bir mizan `requiredCoveragePct = 0` aliyordu (olculdu
   * 2026-09-12: 11 kolonun 8'i dogru eslesmisken).
   *
   * Ayirt edici olarak CIFT TARAFLI KAYIT kullanilir (`debit`/`credit`) --
   * `capabilityEngine` icinde GENERAL_LEDGER ayrimi da aynen budur.
   */
  requiredUnlessAny?: string[];
  roles?: DetailedColumnProfile['role'][];
  signatures?: ValueSignature[];
  /** Varsayilan `none`; yalnizca kisisel/ozel nitelikli alanlarda belirtilir. */
  sensitivity?: SemanticSensitivity;
}

const dateAliases = ['date', 'tarih', 'transaction date', 'islem tarihi', 'created at', 'olusturma tarihi'];
const amountAliases = ['amount', 'tutar', 'total amount', 'toplam tutar', 'value', 'deger'];

type Seed = Omit<SemanticFieldDefinition, 'datasetType' | 'nullable' | 'criticality' | 'expectedTypes'> & {
  criticality?: SemanticCriticality;
  expectedTypes?: DetailedColumnProfile['type'][];
  nullable?: boolean;
};

const field = (datasetType: DatasetType, seed: Seed): SemanticFieldDefinition => ({
  datasetType,
  nullable: seed.nullable ?? !seed.required,
  criticality: seed.criticality ?? 'LOW',
  expectedTypes: seed.expectedTypes ?? [],
  ...seed
});

const registry: SemanticFieldDefinition[] = [
  // Accounting / finance
  field('financial', { id: 'INVOICE_ID', key: 'document_id', label: 'Belge/Fatura No', domain: 'accounting', aliases: ['invoice no', 'invoice number', 'fatura no', 'belge no', 'document no', 'voucher no', 'evrak no', 'fatura numarasi', 'belge numarasi', 'evrak numarasi', 'irsaliye numarasi'], roles: ['identifier'] }),
  field('financial', { id: 'DOCUMENT_TYPE', key: 'document_type', label: 'Belge Türü', domain: 'accounting', aliases: ['document type', 'invoice type', 'voucher type', 'belge turu', 'fatura turu', 'fis turu', 'evrak turu', 'fatura tipi', 'type', 'fis turu kodu', 'belge turu kodu', 'fatura turu kodu', 'evrak turu kodu', 'document type code', 'fis tipi kodu', 'belge tipi kodu', 'fatura tipi kodu', 'turu', 'tur'], roles: ['dimension'], signatures: ['document_type_label'] }),
  field('financial', { id: 'INVOICE_DATE', key: 'document_date', label: 'Belge Tarihi', domain: 'accounting', aliases: ['invoice date', 'fatura tarihi', 'belge tarihi', 'duzenleme tarihi', 'evrak tarihi', 'fis tarihi'], required: true, requiredUnlessAny: ['debit', 'credit'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'TRANSACTION_DATE', key: 'transaction_date', label: 'İşlem/Muhasebe Tarihi', domain: 'accounting', aliases: ['transaction date', 'booking date', 'posting date', 'accounting date', 'islem tarihi', 'muhasebe tarihi', 'kayit tarihi', 'tarih'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'VALUE_DATE', key: 'value_date', label: 'Valör Tarihi', domain: 'accounting', aliases: ['value date', 'availability date', 'valor date', 'valor tarihi', 'valor', 'valör tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'PAYMENT_DATE', key: 'payment_date', label: 'Ödeme/Tahsilat Tarihi', domain: 'accounting', aliases: ['payment date', 'paid at', 'settlement date', 'clearing date', 'odeme tarihi', 'tahsilat tarihi', 'kapama tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'ACCOUNT_CODE', key: 'account_code', label: 'Hesap Kodu', domain: 'accounting', aliases: ['account code', 'gl account', 'ledger account', 'nominal code', 'hesap kodu', 'ana hesap', 'muhasebe kodu', 'muhasebe hesap kodu'], roles: ['identifier', 'dimension'] }),
  field('financial', { id: 'COUNTERPARTY_ID', key: 'counterparty_id', label: 'Cari/Müşteri/Tedarikçi Kodu', domain: 'accounting', aliases: ['counterparty id', 'counterparty code', 'customer id', 'customer code', 'supplier id', 'supplier code', 'vendor id', 'vendor code', 'cari kodu', 'cari no', 'musteri id', 'musteri kodu', 'tedarikci id', 'tedarikci kodu', 'musteri tedarikci kodu', 'musteri satici kodu', 'cari hesap kodu'], roles: ['identifier'] }),
  field('financial', { id: 'CUSTOMER_NAME', key: 'counterparty', label: 'Cari/Müşteri/Tedarikçi', domain: 'accounting', aliases: ['counterparty', 'counterparty name', 'customer', 'customer name', 'supplier', 'supplier name', 'vendor', 'vendor name', 'client', 'client name', 'cari hesap', 'cari', 'cari unvan', 'cari adi', 'musteri', 'musteri adi', 'tedarikci', 'tedarikci adi', 'alici', 'satici', 'cari unvani', 'cari isim', 'unvan', 'hesap adi', 'contact', 'contact name', 'musteri satici unvani', 'musteri tedarikci unvani', 'musteri satici', 'musteri tedarikci', 'ad soyad unvan', 'cari hesap unvani', 'c h unvani'], roles: ['dimension'] }),
  /**
   * `belge toplami` INVOICE_TOTAL takma adlarina eklendi.
   *
   * Urunun kendi kanonik CSV'si brut tutari `belge_toplami` kolonunda yaziyor
   * (`accounting/canonical.ts`) ama sozlukte bu ad yoktu; `gross_amount` alani
   * kanonik dosyalarda bos kaliyordu.
   *
   * Olculdu: `belge toplami` olmadan gercek kanonik dosyada `gross_amount`
   * `ambiguous` kaliyor, takma ad eklenince `belge_toplami` kolonuna
   * eslesiyor.
   *
   * `net tutar` takma adi INVOICE_SUBTOTAL'da BIRAKILDI. Once INVOICE_TOTAL'a
   * tasindi, sonra olculerek geri alindi: gercek Turk muhasebe disa
   * aktarimlarinda `Net_Tutar` ile `Brut_Tutar` YAN YANA gelir ve orada
   * `Net_Tutar` KDV haric tutardir (`semanticMapper.test.ts`). Tasima, o
   * dosyalarda iki kolonu ayni alana aday yapip ikisini birden bosa
   * dusuruyordu.
   *
   * SOZLUKLE COZULEMEZ: `net tutar` kanonik dosyada BRUT, gercek ihracatta
   * MATRAH demek. Ayni basligin iki zit anlami oldugu icin hicbir takma ad
   * atamasi ikisini birden dogru yapamaz. Ayirt eden kanit DEGERLERDE
   * (`matrah + KDV = toplam`) ve `semanticMapper.ts` icindeki fatura tutar
   * ucgeni vetosuyla cozuluyor.
   *
   * BILINEN, BILEREK DUZELTILMEYEN KUSUR: `canonical.ts` brut tutari hem
   * `belge_toplami` hem de `net_tutar` adiyla iki kez yaziyor; ikinci ad
   * yaniltici. Kaldirmak olculdu — hedef kabul testini HIC duzeltmedi ve
   * bicime bagli 8 testi kirdi, o yuzden geri alindi. Bicim degisikligi ayri
   * bir karar olarak duruyor.
   */
  field('financial', { id: 'INVOICE_SUBTOTAL', key: 'net_amount', label: 'KDV Hariç Tutar/Matrah', domain: 'accounting', aliases: ['tax base', 'taxable amount', 'tax exclusive amount', 'line extension amount', 'amount excluding tax', 'amount before tax', 'net amount', 'subtotal', 'matrah', 'net tutar', 'kdv matrahi', 'vergi matrahi', 'kdv haric tutar', 'ara toplam', 'line amount', 'lineamount', 'subtotal', 'sub total', 'kdv siz tutar', 'kdvsiz tutar'], required: true, requiredUnlessAny: ['debit', 'credit'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'INVOICE_TOTAL', key: 'gross_amount', label: 'Brüt/Genel Toplam', domain: 'accounting', aliases: ['gross amount', 'gross total', 'brut tutar', 'brut toplam', 'invoice total', 'grand total', 'payable amount', 'tax inclusive amount', 'genel toplam', 'fatura toplami', 'odenecek tutar', 'toplam', 'belge toplami', 'toplam tutar', 'item amount', 'total'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'DEBIT_AMOUNT', key: 'debit', label: 'Borç', domain: 'accounting', aliases: ['debit', 'debit amount', 'entered debit', 'debit try', 'borc', 'borc tutari', 'borc try', 'toplam borc'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'CREDIT_AMOUNT', key: 'credit', label: 'Alacak', domain: 'accounting', aliases: ['credit', 'credit amount', 'entered credit', 'credit try', 'alacak', 'alacak tutari', 'alacak try', 'toplam alacak'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'RECEIVABLE_AMOUNT', key: 'receivable_amount', label: 'Ticari Alacak', domain: 'accounting', aliases: ['receivable', 'receivable amount', 'accounts receivable', 'trade receivables', 'alacak', 'alacak tutari', 'ticari alacak'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'PAYABLE_AMOUNT', key: 'payable_amount', label: 'Ticari Borç', domain: 'accounting', aliases: ['payable', 'payable amount', 'accounts payable', 'trade payables', 'borc bakiyesi', 'odenecek borc'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TAX_AMOUNT', key: 'tax_amount', label: 'Vergi/KDV Tutarı', domain: 'accounting', aliases: ['tax amount', 'vat amount', 'total tax', 'kdv tutari', 'vergi tutari', 'hesaplanan kdv', 'kdv', 'vat', 'kdv tutar', 'toplam kdv', 'diger kdv tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  /**
   * TEVKIFAT — KDV'nin bir kismini ALICI beyan eder.
   *
   * Turkiye'ye ozgu bir mekanizmadir ve normal KDV'den AYRI tutulmalidir:
   * tevkifatli bir faturada satici KDV'nin yalnizca kendi payini tahsil eder.
   * Ayni alana yazilsaydi hesaplanan KDV oldugundan fazla gorunur ve odenecek
   * vergi yanlis raporlanirdi.
   *
   * Gercek Logo Isbasi ihracatinda hem satis/alis faturalarinda hem serbest
   * meslek makbuzu sayfalarinda AYRI KOLON olarak gelir (2026-09-05).
   *
   * ALAN ANAHTARI BILEREK TURKCE: eslestirici anahtarin KENDISINI de terim
   * olarak kullanir. `withholding_tax_amount` anahtari [withholding, tax,
   * amount] token'larina ayrilip Xero'nun `TaxAmount` kolonuna %60 benzerlik
   * veriyordu ve dosyayi gereksiz yere "uzman incelemesi gerekir" durumuna
   * dusuruyordu. `tevkifat` tek token'dir ve hicbir Ingilizce kolonla
   * carpismaz.
   */
  field('financial', { id: 'TEVKIFAT', key: 'tevkifat', label: 'Tevkifat Tutarı', domain: 'accounting', aliases: ['tevkifat', 'tevkifat tutari', 'tevkif edilecek kdv', 'tevkifat kdv', 'tevkifatli kdv'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  /**
   * INDIRIM TUTARI — mevcut `discount_rate` ORAN'dir, tutar degildir.
   * Logo/Isbasi ihracatlari "Toplam Indirim" kolonunu TUTAR olarak verir;
   * oran alanina baglanirsa yuzde sanilir ve anlamsiz sonuc uretir.
   *
   * ANAHTAR TURKCE: eslestirici anahtarin KENDISINI de terim olarak kullanir.
   * `discount_amount` -> [discount, amount] token'lari Xero'nun `TaxAmount`,
   * `UnitAmount`, `LineAmount`, `InvoiceAmountDue` kolonlariyla carpisip
   * dosyayi gereksiz yere "uzman incelemesi gerekir" durumuna dusuruyordu
   * (olculdu 2026-09-05). `indirim_tutari` hicbir Ingilizce kolonla carpismaz.
   */
  field('financial', { id: 'INDIRIM_TUTARI', key: 'indirim_tutari', label: 'İndirim Tutarı', domain: 'accounting', aliases: ['indirim tutari', 'toplam indirim', 'iskonto tutari', 'indirim toplami'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  /**
   * BAKIYE — kasa, banka ve cari ekstrelerinde YURUYEN bakiye kolonu.
   *
   * `open_amount` (Acik Bakiye) bir BELGENIN odenmemis kismidir; bu ise
   * hesabin o andaki durumudur. Ayni alana yazilirsa "vadesi gecmis alacak"
   * hesabi ekstre bakiyesini borc sanip yanlis toplar.
   *
   * Gercek Logo Isbasi ihracatinda dort ayri sayfada gecer: Kasalar,
   * Musteriler&Tedarikciler, Kasa Hareketleri, Banka Hareketleri (2026-09-05).
   *
   * ANAHTAR TURKCE: eslestirici anahtarin kendisini de terim olarak kullanir;
   * `balance_amount` gibi bir anahtar Ingilizce tutar kolonlariyla carpisirdi.
   */
  field('financial', { id: 'BAKIYE', key: 'bakiye', label: 'Bakiye', domain: 'accounting', aliases: ['bakiye', 'bakiye tl', 'firma bakiye', 'baslangic bakiyesi', 'devreden bakiye', 'yuruyen bakiye', 'kalan bakiye'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  /**
   * KATEGORI — Logo/Isbasi neredeyse her sayfada bir kategori kolonu tasir.
   * Kirilim (breakdown) uretmek icin boyut olarak taninmasi yeterlidir.
   */
  field('financial', { id: 'KATEGORI', key: 'kategori', label: 'Kategori', domain: 'accounting', aliases: ['kategori', 'kategorisi', 'kategori adi', 'gider kategorisi', 'islem kategorisi'], roles: ['dimension'] }),
  /**
   * VERGI DAIRESI — `tax_type` (KDV turu) ILE KARISTIRILMAMALIDIR; o vergi
   * oranini/turunu, bu ise mukellefin bagli oldugu daireyi anlatir. Olculdu:
   * eslesmeyince en yakin aday `tax_type` cikiyordu (0.50) — yanlis hedef.
   */
  field('financial', { id: 'VERGI_DAIRESI', key: 'vergi_dairesi', label: 'Vergi Dairesi', domain: 'accounting', aliases: ['vergi dairesi', 'vergi dairesi adi', 'bagli vergi dairesi'], roles: ['dimension'] }),
  /**
   * LOGO ORGANIZASYON BOYUTLARI.
   *
   * Gercek Logo Bulut ERP ekranlarindan cikarildi (2026-09-08, 16 ekran):
   * `Bolum` 10 ekranda, `Organizasyonel Birim Kodu` 8 ekranda geciyor — yani
   * Logo kullanan her sirkette kirilimin dogal ekseni bunlar. Taninmazlarsa
   * masraf merkezi / sube bazli analiz hic yapilamaz.
   *
   * ANAHTARLAR TURKCE: eslestirici anahtarin kendisini de terim olarak
   * kullanir; `department`/`branch` gibi Ingilizce anahtarlar baska kolonlarla
   * carpisirdi (bkz. `tevkifat` ve `indirim_tutari` notlari).
   */
  field('financial', { id: 'BOLUM', key: 'bolum', label: 'Bölüm', domain: 'accounting', aliases: ['bolum', 'bolum kodu', 'bolum adi'], roles: ['dimension'] }),
  field('financial', { id: 'ORGANIZASYONEL_BIRIM', key: 'organizasyonel_birim', label: 'Organizasyonel Birim', domain: 'accounting', aliases: ['organizasyonel birim', 'organizasyonel birim kodu'], roles: ['dimension'] }),
  /**
   * OZEL KOD — Logo'da kullanicinin kendi tanimladigi serbest kirilim alani.
   * Sirketler bunu proje, kampanya ya da sube ayrimi icin kullanir; iceriÄŸi
   * kuruluma ozeldir ama VARLIGI standarttir.
   */
  field('financial', { id: 'OZEL_KOD', key: 'ozel_kod', label: 'Özel Kod', domain: 'accounting', aliases: ['ozel kod', 'ozel kod 1', 'ozel kod 2'], roles: ['dimension'] }),
  /**
   * LOGO ANALIZ BOYUTU / PROJE DAGITIMI.
   *
   * Gercek Logo "Analiz Detaylari" aktarim sablonlarindan cikarildi
   * (2026-09-08, 7 sablon): `Analiz Boyutu Kodu`, `Proje Kodu` ve `Proje
   * Aktivite Kodu` YEDISINDE birden geciyor -- banka, cari hesap, fatura,
   * irsaliye, malzeme, muhasebe ve siparis fisleri. Logo bir gideri/geliri bu
   * eksenlere dagitir; taninmazlarsa proje ya da masraf merkezi bazli kirilim
   * hic yapilamaz.
   *
   * UC AYRI ALAN, tek alan degil: sablonlarda ucu de AYNI ANDA bulunuyor. Tek
   * alan tanimlansaydi uc kolon ayni alan icin yarisir, aralarindaki fark
   * `closeConflict` esigine takilir ve UCU BIRDEN esitlenip kaybolurdu.
   */
  field('financial', { id: 'ANALIZ_BOYUTU', key: 'analiz_boyutu', label: 'Analiz Boyutu', domain: 'accounting', aliases: ['analiz boyutu', 'analiz boyutu kodu', 'analiz boyutu adi'], roles: ['dimension'] }),
  field('financial', { id: 'PROJE_KODU', key: 'proje_kodu', label: 'Proje Kodu', domain: 'accounting', aliases: ['proje', 'proje kodu', 'proje adi'], roles: ['dimension'] }),
  field('financial', { id: 'PROJE_AKTIVITE', key: 'proje_aktivite', label: 'Proje Aktivite Kodu', domain: 'accounting', aliases: ['proje aktivite', 'proje aktivite kodu', 'aktivite kodu'], roles: ['dimension'] }),
  /**
   * DAGITIM ORANI -- bir satirin ilgili boyuta hangi YUZDEYLE dagitildigi.
   * Sablonlarda zorunlu alan; tutar degil ORAN oldugu icin para birimi yok.
   */
  field('financial', { id: 'DAGITIM_ORANI', key: 'dagitim_orani', label: 'Dağıtım Oranı', domain: 'accounting', aliases: ['dagitim orani', 'dagitim yuzdesi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  /**
   * SATIR NUMARASI -- fis icindeki satir sirasi.
   *
   * Kendi basina analitik degeri sinirlidir; ASIL KAZANIM taninmasidir. Olculdu
   * (2026-09-08): taninmadiginda `document_id`, `document_reference`,
   * `tax_number` ve `bank_account` alanlarina 0,50 ile aday oluyor, `Fis
   * Numarasi` ile arasindaki fark `closeConflict` esiginin altinda kaliyor ve
   * DORT ALANI BIRDEN belirsize dusuruyordu.
   */
  field('financial', { id: 'SATIR_NUMARASI', key: 'satir_numarasi', label: 'Satır Numarası', domain: 'accounting', aliases: ['satir numarasi', 'satir no', 'kalem no', 'kalem numarasi'], roles: ['identifier'] }),
  /**
   * GRUP KODU -- Logo'nun ikinci serbest kirilim alani (`ozel_kod` ile ayni
   * amac, ayri kolon). Ikisi ayni dosyada birlikte bulunabildigi icin ayri.
   */
  field('financial', { id: 'GRUP_KODU', key: 'grup_kodu', label: 'Grup Kodu', domain: 'accounting', aliases: ['grup kodu', 'grup kodu 1', 'grup kodu 2'], roles: ['dimension'] }),
  /**
   * HESAP TURU -- dagitim satirinin HANGI hesap turune bagli oldugu (cari,
   * muhasebe, banka...). `account_code` ile karistirilmamalidir: biri hesabin
   * KIMLIGI, oteki SINIFI.
   *
   * Olculdu (2026-09-08): alan yokken `Hesap Turu` kolonu `account_code` ve
   * `counterparty` alanlarina 0,62 ile aday oluyordu -- yani hesap KODU
   * bekleyen bir alana hesap SINIFI baglanabilirdi.
   */
  field('financial', { id: 'HESAP_TURU', key: 'hesap_turu', label: 'Hesap Türü', domain: 'accounting', aliases: ['hesap turu', 'hesap tipi', 'hesap sinifi'], roles: ['dimension'] }),
  /**
   * DAGITILACAK TUTAR TURU -- dagitimin HANGI tutar tabanina uygulandigi
   * (brut, net, KDV haric...). Tutarin KENDISI degil, tabanin ADIDIR.
   */
  field('financial', { id: 'DAGITILACAK_TUTAR_TURU', key: 'dagitilacak_tutar_turu', label: 'Dağıtılacak Tutar Türü', domain: 'accounting', aliases: ['dagitilacak tutar turu', 'dagitim tutar turu'], roles: ['dimension'] }),
  /**
   * FIS TURU KODU -- belge turunun KODLU karsiligi.
   *
   * `document_type` bu aliasi zaten tasiyor ve TASIMAYA DEVAM EDER: yalnizca
   * `Fatura Turu Kodu` bulunan dosyalarda belge turu o kolondan okunur, alias
   * cekilseydi o dosyalar belge turunu tumden kaybederdi (iade tespiti buna
   * bagli). Ayri alan YALNIZCA ikisi bir arada oldugunda devreye girer; ayrimi
   * `semanticMapper` icindeki baglam kurali yapar.
   */
  field('financial', { id: 'FIS_TURU_KODU', key: 'fis_turu_kodu', label: 'Fiş Türü Kodu', domain: 'accounting', aliases: ['fis turu kodu', 'belge turu kodu', 'fatura turu kodu', 'evrak turu kodu', 'fis tipi kodu', 'belge tipi kodu', 'fatura tipi kodu'], roles: ['dimension'] }),
  /**
   * e-BELGE DURUMU — GIB/e-Fatura/e-Arsiv/e-Irsaliye durum kolonlari.
   *
   * Genel `status`tan AYRI tutuldu: fatura durumu (odendi/acik) ile e-belge
   * durumu (GIB'e gonderildi/kabul edildi) FARKLI seylerdir. Ayni alana
   * yazilirsa "odenmemis fatura" sorgusu e-belge bekleyenleri de sayardi.
   */
  /**
   * DURUM AILESI -- HER BIRI AYRI ALAN.
   *
   * Olculdu (2026-09-08, gercek Logo Bulut ekranlari): tek bir `status` alani
   * ve tek bir `ebelge_durumu` alani varken 7 ekranda `status`, 4 ekranda
   * `ebelge_durumu` cakisiyor ve HICBIRI baglanmiyordu. Sebep vokabuler eksigi
   * degil: Logo bu durumlari AYNI EKRANDA yan yana gosteriyor. Satis
   * faturalari ekraninda sekiz tanesi birden var:
   *   Iptal | Durum | Odeme Durumu | e-Donusum | e-Fatura Durumu |
   *   GIB Durumu | e-Arsiv Durumu | Kilit Durumu
   * Tek alan tek kolon baglayabildigi icin sekizi de belirsize dusuyordu.
   *
   * Her biri Logo'da AYRI bir operasyonel durumdur; ayirmak modelleme olarak
   * da dogrudur. `odeme_durumu` ve `faturalanma_durumu` ayrica analitik
   * degeri en yuksek olanlardir: biri alacak yaslandirmasinin, oteki
   * siparis bekleyen is yukunun dayanagidir.
   */
  field('financial', { id: 'EBELGE_DURUMU', key: 'ebelge_durumu', label: 'e-Belge Durumu', domain: 'accounting', aliases: ['e belge durumu', 'ebelge durumu'], roles: ['dimension'] }),
  field('financial', { id: 'GIB_DURUMU', key: 'gib_durumu', label: 'GİB Durumu', domain: 'accounting', aliases: ['gib durumu', 'gib gonderim durumu', 'gib yaniti'], roles: ['dimension'] }),
  field('financial', { id: 'EFATURA_DURUMU', key: 'efatura_durumu', label: 'e-Fatura Durumu', domain: 'accounting', aliases: ['e fatura durumu', 'efatura durumu'], roles: ['dimension'] }),
  field('financial', { id: 'EARSIV_DURUMU', key: 'earsiv_durumu', label: 'e-Arşiv Durumu', domain: 'accounting', aliases: ['e arsiv durumu', 'earsiv durumu', 'e arsiv e mustahsil durumu'], roles: ['dimension'] }),
  field('financial', { id: 'EIRSALIYE_DURUMU', key: 'eirsaliye_durumu', label: 'e-İrsaliye Durumu', domain: 'accounting', aliases: ['e irsaliye durumu', 'eirsaliye durumu'], roles: ['dimension'] }),
  field('financial', { id: 'EIRSALIYE', key: 'eirsaliye', label: 'e-İrsaliye', domain: 'accounting', aliases: ['e irsaliye', 'eirsaliye'], roles: ['dimension'] }),
  field('financial', { id: 'SANAL_EIRSALIYE', key: 'sanal_eirsaliye', label: 'Sanal e-İrsaliye', domain: 'accounting', aliases: ['sanal e irsaliye', 'sanal eirsaliye'], roles: ['dimension'] }),
  field('financial', { id: 'IRSALIYE_YANITI', key: 'irsaliye_yaniti', label: 'İrsaliye Yanıtı', domain: 'accounting', aliases: ['irsaliye yaniti'], roles: ['dimension'] }),
  field('financial', { id: 'EDONUSUM', key: 'edonusum', label: 'e-Dönüşüm', domain: 'accounting', aliases: ['e donusum', 'edonusum'], roles: ['dimension'] }),
  field('financial', { id: 'ODEME_DURUMU', key: 'odeme_durumu', label: 'Ödeme Durumu', domain: 'accounting', aliases: ['odeme durumu', 'tahsilat durumu'], roles: ['dimension'] }),
  field('financial', { id: 'FATURALANMA_DURUMU', key: 'faturalanma_durumu', label: 'Faturalanma Durumu', domain: 'accounting', aliases: ['faturalanma durumu'], roles: ['dimension'] }),
  field('financial', { id: 'KILIT_DURUMU', key: 'kilit_durumu', label: 'Kilit Durumu', domain: 'accounting', aliases: ['kilit durumu'], roles: ['dimension'] }),
  field('financial', { id: 'IPTAL_DURUMU', key: 'iptal_durumu', label: 'İptal Durumu', domain: 'accounting', aliases: ['iptal', 'iptal durumu'], roles: ['dimension'] }),
  field('financial', { id: 'KAYNAK_FIS_DURUMU', key: 'kaynak_fis_durumu', label: 'Kaynak Fiş Durumu', domain: 'accounting', aliases: ['kaynak fis durumu'], roles: ['dimension'] }),
  /**
   * DENETIM ZAMAN DAMGALARI -- kaydin ne zaman OLUSTURULDUGU/DEGISTIRILDIGI.
   *
   * Islem tarihinden AYRI tutulmalidir: bir fatura 5 Mart tarihli olup 12
   * Nisan'da girilmis olabilir. Ayrica taninmadiklarinda gercek tarih alanina
   * aday olup onu belirsize dusuruyorlardi -- Logo ekranlarinin dordunde
   * ikisi birden bulunuyor.
   */
  field('financial', { id: 'KAYIT_TARIHI', key: 'kayit_tarihi', label: 'Kayıt Tarihi', domain: 'accounting', aliases: ['kayit eklenme tarihi', 'kayit tarihi', 'olusturma tarihi', 'olusturulma tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'DEGISTIRME_TARIHI', key: 'degistirme_tarihi', label: 'Değiştirme Tarihi', domain: 'accounting', aliases: ['degistirme tarihi', 'guncelleme tarihi', 'son degisiklik tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  /**
   * AMBAR -- `inventory` tipinde zaten var ama finansal ekranlarda kapsam
   * disi kaliyordu. Logo'nun irsaliye/siparis listeleri finansal siniflanir
   * ve `Ambar` alti ekranda geciyor. `BANK_ACCOUNT` de ayni sekilde iki veri
   * tipinde tanimli.
   */
  field('financial', { id: 'WAREHOUSE', key: 'warehouse', label: 'Ambar/Depo', domain: 'accounting', aliases: ['ambar', 'ambar kodu', 'ambar adi', 'depo', 'depo kodu', 'depo adi'], roles: ['dimension'] }),
  /**
   * TUR AILESI -- Logo bir ekranda birden cok "tur" kolonu gosterir.
   *
   * Olculdu (2026-09-08): banka fisleri ekraninda `Turu`, `Fis Turu
   * Aciklamasi` ve `Islem Turu` YAN YANA duruyor; ucunun de sozlugu
   * `document_type` altindaydi ve 0,99'da esitlenip UCU DE baglanmiyordu.
   */
  field('financial', { id: 'ISLEM_TURU', key: 'islem_turu', label: 'İşlem Türü', domain: 'accounting', aliases: ['islem turu', 'islem tipi', 'hareket turu', 'hareket tipi'], roles: ['dimension'] }),
  field('financial', { id: 'FIS_TURU_ACIKLAMASI', key: 'fis_turu_aciklamasi', label: 'Fiş Türü Açıklaması', domain: 'accounting', aliases: ['fis turu aciklamasi', 'belge turu aciklamasi', 'fatura turu aciklamasi'], roles: ['text', 'dimension'] }),
  /**
   * ISYERI -- `organizasyonel_birim` ile AYNI SATIRDA bulunabilir; Logo banka
   * fisleri ekraninda `Isyeri` ve `Organizasyonel Birim Kodu` birlikte geciyor
   * ve tek alan tek kolon baglayabildigi icin ikincisi bosta kaliyordu.
   */
  field('financial', { id: 'ISYERI', key: 'isyeri', label: 'İşyeri', domain: 'accounting', aliases: ['isyeri', 'isyeri kodu', 'isyeri adi'], roles: ['dimension'] }),
  /**
   * ORGANIZASYONEL BIRIM ACIKLAMASI -- kod ile aciklama Logo'nun banka ve kasa
   * hesaplari ekranlarinda YAN YANA duruyor; ikisi de ayni alanin sozlugunde
   * oldugu icin aciklama 0,99 ile kodu yenip kodu bosta birakiyordu.
   */
  field('financial', { id: 'ORGANIZASYONEL_BIRIM_ACIKLAMASI', key: 'organizasyonel_birim_aciklamasi', label: 'Organizasyonel Birim Açıklaması', domain: 'accounting', aliases: ['organizasyonel birim aciklamasi', 'organizasyonel birim adi'], roles: ['text', 'dimension'] }),
  /**
   * BANKA KIMLIK KOLONLARI -- hepsi ayni ekranda birlikte bulunur (banka
   * hesaplari listesinde `Banka Kodu`, `Banka Adi`, `Hesap No`, `IBAN` yan
   * yana). Tek `bank_account` alani altindayken dordu de 0,87-0,99 arasinda
   * esitlenip HICBIRI baglanmiyordu.
   *
   * IBAN `bank_account`ta BIRAKILDI. Once ayri alana tasindi, sonra olculdu:
   * ISO 20022 camt ekstresinde IBAN banka hesabinin TA KENDISIDIR ve ayirmak
   * `BANK_ACTIVITY` yetenegini dusuruyordu. Cakismayi cozmek icin DIGER uc
   * kolonu ayirmak yeterli.
   */
  field('financial', { id: 'BANKA_KODU', key: 'banka_kodu', label: 'Banka Kodu', domain: 'accounting', aliases: ['banka kodu', 'bank code'], roles: ['dimension'] }),
  field('financial', { id: 'BANKA_ADI', key: 'banka_adi', label: 'Banka Adı', domain: 'accounting', aliases: ['banka adi', 'bank name'], roles: ['dimension'] }),
  field('financial', { id: 'HESAP_NO', key: 'hesap_no', label: 'Hesap No', domain: 'accounting', aliases: ['hesap no', 'hesap numarasi'], roles: ['identifier'], sensitivity: 'sensitive' }),
  /**
   * PARA BIRIMI VARYANTLARI -- Logo ayni olcuyu IPB (islem para birimi) ve
   * RPB (raporlama para birimi) kolonlarinda TEKRAR EDER. Ayni alana
   * baglanirlarsa ya esitlenip kaybolurlar ya da ayni para IKI KEZ sayilir.
   */
  field('financial', { id: 'BAKIYE_ISLEM_PB', key: 'bakiye_islem_pb', label: 'Bakiye (İPB)', domain: 'accounting', aliases: ['bakiye ipb'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'BAKIYE_RAPORLAMA_PB', key: 'bakiye_raporlama_pb', label: 'Bakiye (RPB)', domain: 'accounting', aliases: ['bakiye rpb'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TUTAR_ISLEM_PB', key: 'tutar_islem_pb', label: 'Tutar (İPB)', domain: 'accounting', aliases: ['tutar ipb'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TUTAR_RAPORLAMA_PB', key: 'tutar_raporlama_pb', label: 'Tutar (RPB)', domain: 'accounting', aliases: ['tutar rpb'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'RAPORLAMA_PARA_BIRIMI', key: 'raporlama_para_birimi', label: 'Raporlama Para Birimi', domain: 'accounting', aliases: ['rpb', 'raporlama para birimi'], roles: ['dimension'] }),
  /**
   * COGRAFI KIRILIM -- cari hesap listelerinde `Il` ve `Ulke` standarttir;
   * sigortada bolge bazli hasar analizi, muhasebede satis kirilimi buna dayanir.
   */
  field('financial', { id: 'SEHIR', key: 'sehir', label: 'İl/Şehir', domain: 'accounting', aliases: ['il', 'sehir', 'city', 'province'], roles: ['dimension'] }),
  field('financial', { id: 'ULKE', key: 'ulke', label: 'Ülke', domain: 'accounting', aliases: ['ulke', 'country'], roles: ['dimension'] }),
  /**
   * CARI HESAP KARTI ALANLARI -- gercek bir Logo Bulut "Cari Hesap Listesi"
   * DISA AKTARIMINDAN alindi (2026-09-11).
   *
   * BU ADLAR EKRAN SOZLUGUNDE YOKTU. Ekran grid'i `Kod | Unvan | Bakiye |
   * Organizasyonel Birim | Il | Ulke` gosterirken, DISA AKTARIM `Cari Hesap
   * Kodu | Unvani | Ozel Kodu | Yetki Kodu | Kayit Turu | Vergi Dairesi |
   * Vergi No | Muhasebe kodu | O. Plani Kodu | O. Plani Grup Kodu | Muh.
   * Baglanti Grubu` veriyor. Yani ekrandan cikarilan sozluk dosyayi tek
   * basina kapsamiyor; bu alanlar o farki kapatir.
   *
   * `kayit_turu` ANALITIK OLARAK EN DEGERLISI: bir carinin musteri mi,
   * tedarikci mi, yoksa ikisi birden mi oldugunu soyler ((MT) Musteri +
   * Tedarikci gibi). Alacak ve borc ayrimi buna dayanir.
   *
   * `odeme_plani` vade tahmininin dayanagidir; vade tarihi tasimayan bir
   * belgede odeme plani biliniyorsa yaslandirma yine de kurulabilir.
   *
   * KOD ve GRUP KODU AYRI ALANLAR: ikisi ayni satirda yan yana duruyor; tek
   * alan tanimlansaydi 0,99'da esitlenip ikisi de eslesmeden kalirdi.
   */
  field('financial', { id: 'KAYIT_TURU', key: 'kayit_turu', label: 'Kayıt Türü', domain: 'accounting', aliases: ['kayit turu', 'kayit tipi', 'cari hesap turu', 'cari tur'], roles: ['dimension'] }),
  field('financial', { id: 'ODEME_PLANI', key: 'odeme_plani', label: 'Ödeme Planı', domain: 'accounting', aliases: ['odeme plani', 'odeme plani kodu', 'o plani kodu', 'odeme kosulu'], roles: ['dimension'] }),
  field('financial', { id: 'ODEME_PLANI_GRUBU', key: 'odeme_plani_grubu', label: 'Ödeme Planı Grup Kodu', domain: 'accounting', aliases: ['odeme plani grup kodu', 'o plani grup kodu'], roles: ['dimension'] }),
  field('financial', { id: 'YETKI_KODU', key: 'yetki_kodu', label: 'Yetki Kodu', domain: 'accounting', aliases: ['yetki kodu'], roles: ['dimension'] }),
  field('financial', { id: 'MUHASEBE_BAGLANTI_GRUBU', key: 'muhasebe_baglanti_grubu', label: 'Muhasebe Bağlantı Grubu', domain: 'accounting', aliases: ['muh baglanti grubu', 'muhasebe baglanti grubu', 'muhasebe baglanti kodu'], roles: ['dimension'] }),
  /**
   * ANA HESAP PLANI EKRANININ KALAN KOLONLARI.
   *
   * Canli Logo Bulut hesabindan, ekranin "Sutun Ayarlari" penceresinden
   * birebir alindi (2026-09-11). O pencere GIZLI kolonlari da listeledigi
   * icin gorunen grid'den daha eksiksizdir: 15 kolonun 4'u varsayilan olarak
   * kapali geliyor ama kullanici acabiliyor, actiginda da aktarima giriyor.
   *
   * Olculdu: bu kolon setinin 9/15'i taniniyordu.
   *
   * DENETIM KULLANICILARI zaman damgalariyla CIFT calisir: `kayit_tarihi` ile
   * `ekleyen_kullanici`, `degistirme_tarihi` ile `degistiren_kullanici`.
   * "Bu kaydi kim, ne zaman degistirdi" sorusu muhasebede iz surmenin
   * temelidir; yalnizca tarihi tanimak sorunun yarisini birakir.
   */
  field('financial', { id: 'ACIKLAMA_2', key: 'aciklama_2', label: 'İkinci Açıklama', domain: 'accounting', aliases: ['2 aciklama', 'ikinci aciklama', 'aciklama 2'], roles: ['text'] }),
  field('financial', { id: 'ONAY_TANIMI', key: 'onay_tanimi', label: 'Onay Tanımı Kodu', domain: 'accounting', aliases: ['onay tanimi kodu', 'onay tanimi'], roles: ['dimension'] }),
  field('financial', { id: 'EKLEYEN_KULLANICI', key: 'ekleyen_kullanici', label: 'Ekleyen Kullanıcı', domain: 'accounting', aliases: ['ekleyen kullanici adi', 'ekleyen kullanici', 'olusturan kullanici', 'kaydi ekleyen'], roles: ['dimension'] }),
  field('financial', { id: 'DEGISTIREN_KULLANICI', key: 'degistiren_kullanici', label: 'Değiştiren Kullanıcı', domain: 'accounting', aliases: ['degistiren kullanici adi', 'degistiren kullanici', 'guncelleyen kullanici', 'kaydi degistiren'], roles: ['dimension'] }),
  field('financial', { id: 'ETIKETLER', key: 'etiketler', label: 'Etiketler', domain: 'accounting', aliases: ['etiketler', 'etiket'], roles: ['dimension'] }),
  /**
   * MUHASEBE HESAP LISTESI CIKTISININ KOLONLARI.
   *
   * GERCEK bir Logo Bulut XLSX aktarimindan alindi (2026-09-11, 296 hesap).
   * Bu, urunun isledigi ILK dolu Logo ciktisidir.
   *
   * `hesap_aciklamasi` EN ONEMLISI: hesabin ADIDIR ve aktarimda `Hesap
   * Aciklamasi` olarak geliyor. Sozlukte yoktu -- yani gercek bir Logo hesap
   * planinda hesap adlari hic taninmiyordu. Anahtar `hesap_aciklamasi`
   * secildi: `hesap_adi` olsaydi terimleri `Hesap Adi` kolonuyla 0,99'da
   * esitlenip `counterparty` ile cakisirdi. `Hesap Adi` cari ekstrelerinde
   * MUSTERI adi anlamina da geldigi icin `counterparty`de BIRAKILDI.
   *
   * `Birim` BILEREK EKLENMEDI: tek kelimelik jenerik bir baslik ve Logo'nun
   * `Organizasyonel Birim` kolonuyla karisma riski tasiyor. Tahmin etmek
   * yerine taninmamasi tercih edildi.
   */
  field('financial', { id: 'HESAP_ACIKLAMASI', key: 'hesap_aciklamasi', label: 'Hesap Adı/Açıklaması', domain: 'accounting', aliases: ['hesap aciklamasi', 'muhasebe hesap aciklamasi', 'hesap ismi'], roles: ['text', 'dimension'] }),
  /**
   * KUR FARKI HESAPLARI -- dovizli hesaplarda olusan kur farkinin yazilacagi
   * muhasebe hesaplari. Ikisi AYNI SATIRDA yan yana duruyor, o yuzden ayri.
   */
  field('financial', { id: 'KUR_FARKI_HESABI', key: 'kur_farki_hesabi', label: 'Kur Farkı Hesap Kodu', domain: 'accounting', aliases: ['kur farki hesap kodu', 'kur farki hesabi'], roles: ['dimension'] }),
  field('financial', { id: 'KUR_FARKI_BORC_HESABI', key: 'kur_farki_borc_hesabi', label: 'Kur Farkı Borç Hesap Kodu', domain: 'accounting', aliases: ['kur farki borc hesap kodu', 'kur farki borc hesabi'], roles: ['dimension'] }),
  /**
   * DAGITIM KONTROL BAYRAKLARI -- hesaba kayit girilirken analiz boyutu ya da
   * proje girilmesinin ZORUNLU olup olmadigini soyler. `boyutDagitimi.ts`
   * kirilimlarinin neden bos cikabilecegini aciklar: kontrol kapaliysa
   * kullanicilar boyutu bos birakmis olabilir.
   */
  field('financial', { id: 'DAGITIM_ANALIZ_KONTROLU', key: 'dagitim_analiz_kontrolu', label: 'Dağıtımda Analiz Boyutu Kontrolü', domain: 'accounting', aliases: ['dagitimda analiz boyutu kontrolu', 'analiz boyutu kontrolu'], roles: ['dimension'] }),
  field('financial', { id: 'DAGITIM_PROJE_KONTROLU', key: 'dagitim_proje_kontrolu', label: 'Dağıtımda Proje Kontrolü', domain: 'accounting', aliases: ['dagitimda proje kontrolu', 'proje kontrolu'], roles: ['dimension'] }),
  field('financial', { id: 'DAGITIM_SABLONU', key: 'dagitim_sablonu', label: 'Dağıtım Şablonu', domain: 'accounting', aliases: ['dagitim sablon kodu ve aciklamasi', 'dagitim sablonu', 'dagitim sablon kodu'], roles: ['dimension'] }),
  field('financial', { id: 'MIKTAR_KONTROLU', key: 'miktar_kontrolu', label: 'Miktar Kontrolü', domain: 'accounting', aliases: ['mikt kont', 'miktar kontrolu', 'miktar kontrol'], roles: ['dimension'] }),
  /**
   * MUHASEBE FISI EKRANININ KOLONLARI.
   *
   * Gercek Logo Bulut ekranindan alindi (2026-09-11, 29 kolon). Olculdu:
   * 29 kolonun 18'i taniniyordu.
   *
   * IKI EKLEME BASKA ALANLARI DA KURTARIR: `onay_durumu` cikmadan once
   * `Durumu` ile `Onay Durumu` `status` altinda 0,99'da esitlenip IKISI DE
   * dusuyordu; ayni sekilde `kaynak_turu` cikmadan `Turu` ile `Kaynak Turu`
   * `document_type` altinda carpisiyordu.
   *
   * `ters_islem` MUHASEBEDE EN DEGERLISI: ters kayit, onceki bir fisi iptal
   * eden fistir. Isaretlenmezse hem asil fis hem ters kaydi toplanir ve ciro
   * da gider de oldugundan buyuk gorunur.
   *
   * `yevmiye_madde_no` FIS NO'DAN AYRIDIR: fis numarasi sirketin kendi
   * numarasi, yevmiye madde numarasi kanuni deftere islenirken verilen sira
   * numarasidir. `journal_entry_no` FIS NO'YU baglamaya devam eder -- fis
   * bazli denklik denetimi ve dagitim gruplamasi ona dayaniyor.
   */
  field('financial', { id: 'ONAY_DURUMU', key: 'onay_durumu', label: 'Onay Durumu', domain: 'accounting', aliases: ['onay durumu', 'onaylanma durumu'], roles: ['dimension'] }),
  field('financial', { id: 'ONAY_TARIHI', key: 'onay_tarihi', label: 'Onay Tarihi', domain: 'accounting', aliases: ['onay tarihi', 'onaylanma tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'KAYNAK_TURU', key: 'kaynak_turu', label: 'Kaynak Türü', domain: 'accounting', aliases: ['kaynak turu', 'kaynak tipi'], roles: ['dimension'] }),
  field('financial', { id: 'YEVMIYE_MADDE_NO', key: 'yevmiye_madde_no', label: 'Yevmiye Madde Numarası', domain: 'accounting', aliases: ['yevmiye madde numarasi', 'yevmiye madde no'], roles: ['identifier'] }),
  field('financial', { id: 'TERS_ISLEM', key: 'ters_islem', label: 'Ters İşlem', domain: 'accounting', aliases: ['ters islem', 'ters kayit', 'iptal kaydi'], roles: ['dimension'] }),
  field('financial', { id: 'DUZELTME_ISLEMI', key: 'duzeltme_islemi', label: 'Düzeltme İşlemi', domain: 'accounting', aliases: ['duzeltme islemi', 'duzeltme kaydi'], roles: ['dimension'] }),
  field('financial', { id: 'ENTEGRASYON_KAYNAKLI', key: 'entegrasyon_kaynakli', label: 'Entegrasyonla Geldi', domain: 'accounting', aliases: ['entegrasyon ile gelmis', 'entegrasyon kaynakli', 'entegrasyondan geldi'], roles: ['dimension'] }),
  field('financial', { id: 'ENTEGRASYON_FIS_NO', key: 'entegrasyon_fis_no', label: 'Entegrasyon Fiş No', domain: 'accounting', aliases: ['entegrasyon fis no', 'entegrasyon fis numarasi'], roles: ['identifier'] }),
  /**
   * SMM MAHSUBU -- satilan malin maliyetinin muhasebelestirildigi fis
   * isareti. Maliyet analizinde hangi fisin SMM kaydi oldugunu bilmek gerekir.
   */
  field('financial', { id: 'SMM_MAHSUBU', key: 'smm_mahsubu', label: 'SMM Mahsubu', domain: 'accounting', aliases: ['smm mahsubu'], roles: ['dimension'] }),
  field('financial', { id: 'SMM_FARK_MAHSUBU', key: 'smm_fark_mahsubu', label: 'SMM Fark Mahsubu', domain: 'accounting', aliases: ['smm fark mahsubu'], roles: ['dimension'] }),
  /**
   * DOVIZLI TUTAR — Logo tutarlari IPB (islem para birimi) ve RPB (raporlama
   * para birimi) olarak AYRI kolonlarda verir. Yerel tutarla ayni alana
   * baglanirsa biri otekini ezer ve toplam kur farki kadar kayar.
   */
  field('financial', { id: 'DOVIZLI_TUTAR', key: 'dovizli_tutar', label: 'Dövizli Tutar', domain: 'accounting', aliases: ['dovizli tutar', 'doviz tutari'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TAX_RATE', key: 'tax_rate', label: 'Vergi/KDV Oranı', domain: 'accounting', aliases: ['tax rate', 'vat rate', 'tax percent', 'kdv orani', 'vergi orani'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric'] }),
  field('financial', { id: 'EXPENSE_AMOUNT', key: 'cost', label: 'Maliyet/Gider', domain: 'accounting', aliases: ['cost', 'expense', 'cogs', 'cost of goods sold', 'total cost', 'maliyet', 'gider', 'toplam maliyet'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'CURRENCY', key: 'currency', label: 'Para Birimi', domain: 'accounting', aliases: ['currency', 'currency code', 'ccy', 'para birimi', 'doviz', 'doviz kodu', 'doviz cinsi', 'doviz turu', 'para cinsi', 'ipb', 'islem para birimi'], roles: ['dimension'] }),
  field('financial', { id: 'EXCHANGE_RATE', key: 'exchange_rate', label: 'Döviz Kuru', domain: 'accounting', aliases: ['exchange rate', 'fx rate', 'conversion rate', 'currency rate', 'rate', 'kur', 'kur try', 'doviz kuru', 'kur degeri', 'kur carpani', 'islem kuru'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric'] }),
  field('financial', { id: 'OUTSTANDING_AMOUNT', key: 'open_amount', label: 'Açık Bakiye', domain: 'accounting', aliases: ['open amount', 'outstanding amount', 'remaining', 'remaining amount', 'remaining balance', 'open balance', 'acik tutar', 'kalan', 'kalan tutar', 'kalan bakiye', 'acik bakiye'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'DUE_DATE', key: 'due_date', label: 'Vade Tarihi', domain: 'accounting', aliases: ['due date', 'maturity date', 'vade', 'vade tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'PAYMENT_AMOUNT', key: 'payment_amount', label: 'Ödeme Tutarı', domain: 'accounting', aliases: ['payment amount', 'paid amount', 'settled amount', 'odeme tutari', 'tahsilat tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'DOCUMENT_REFERENCE', key: 'document_reference', label: 'Belge Referansı', domain: 'accounting', aliases: ['document reference', 'invoice reference', 'belge referansi', 'fatura referansi', 'hareket numarasi', 'islem no'], roles: ['identifier', 'dimension'] }),
  field('financial', { id: 'TAX_NUMBER', key: 'tax_number', label: 'Vergi/TC Kimlik No', domain: 'accounting', aliases: ['tax number', 'tax identification number', 'vat number', 'vergi no', 'vergi numarasi', 'vergi kimlik no', 'vkn', 'tckn', 'tc kimlik no', 'musteri satici vergi no', 'musteri vkn tckn', 'tedarikci tckn vkn', 'vkn tckn'], roles: ['identifier'] }),
  field('financial', { id: 'LINE_DESCRIPTION', key: 'description', label: 'Satır Açıklaması', domain: 'accounting', aliases: ['line description', 'item description', 'satir aciklamasi', 'kalem aciklamasi', 'aciklama', 'product service description', 'item description', 'malzeme aciklamasi', 'malzeme hizmet aciklamasi', 'malzeme adi'], roles: ['text', 'dimension'] }),
  field('financial', { id: 'ITEM_CODE', key: 'item_code', label: 'Ürün/Hizmet Kodu', domain: 'accounting', aliases: ['inventory item code', 'item code', 'product code', 'stock code', 'urun kodu', 'hizmet kodu', 'stok kodu', 'malzeme kodu', 'malzeme hizmet kodu'], roles: ['identifier'] }),
  field('financial', { id: 'QUANTITY', key: 'quantity', label: 'Adet/Miktar', domain: 'accounting', aliases: ['quantity', 'qty', 'units', 'adet', 'miktar'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('financial', { id: 'UNIT_PRICE', key: 'unit_price', label: 'Birim Fiyat', domain: 'accounting', aliases: ['unit amount', 'unit price', 'item price', 'birim tutar', 'birim fiyat'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'DISCOUNT_RATE', key: 'discount_rate', label: 'İndirim Oranı', domain: 'accounting', aliases: ['discount rate', 'discount percent', 'indirim orani', 'iskonto orani'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('financial', { id: 'TAX_CODE', key: 'tax_type', label: 'Vergi/KDV Türü', domain: 'accounting', aliases: ['tax type', 'tax code', 'vat code', 'vergi turu', 'kdv turu', 'kdv kodu'], roles: ['dimension'] }),
  field('financial', { id: 'INVOICE_STATUS', key: 'status', label: 'Fatura Durumu', domain: 'accounting', aliases: ['invoice status', 'document status', 'fatura durumu', 'belge durumu', 'durum', 'durumu', 'uygulama yaniti durumu'], roles: ['dimension'] }),
  field('financial', { id: 'TRANSACTION_AMOUNT', key: 'transaction_amount', label: 'Banka İşlem Tutarı', domain: 'accounting', aliases: ['transaction amount', 'entry amount', 'movement amount', 'islem tutari', 'hareket tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TRANSACTION_DIRECTION', key: 'transaction_direction', label: 'Borç/Alacak Yönü', domain: 'accounting', aliases: ['credit debit indicator', 'debit credit indicator', 'credit debit', 'debit credit', 'flow direction', 'transaction direction', 'borc alacak yonu', 'islem yonu', 'b a', 'borc alacak'], roles: ['dimension'] }),
  field('financial', { id: 'BANK_ACCOUNT', key: 'bank_account', label: 'Banka Hesabı/IBAN', domain: 'accounting', aliases: ['iban', 'account iban', 'hesap iban', 'bank account', 'banka hesabi', 'kasa banka adi', 'sube adi', 'kasa kodu', 'kasa aciklamasi'], roles: ['identifier'], signatures: ['iban'] }),
  /**
   * YEVMIYE MADDE NUMARASI — `ENTRY_REFERENCE`'tan AYRI bir kavramdir.
   *
   * `ENTRY_REFERENCE` bir BANKA EKSTRESI kayit referansidir. Yevmiye madde
   * `Fis No` BILEREK BURAYA AITTIR, `document_id`'ye degil. Logo'da ikisi
   * FARKLI seydir: `Belge No` resmi/dis belge numarasi, `Fis No` ic fis
   * numarasidir. Ikisi de `document_id` isteyince skorlar berabere kaliyor ve
   * eslestirici (dogru olarak) tahmin etmeyi reddediyordu — sonucta IKISI DE
   * eslesmiyordu. Olculdu (2026-09-08, Logo Bulut ekran sozlugu).
   *
   * Fis numarasi yevmiyede kalir cunku fis bazli denklik denetimi ona baglidir;
   * fatura listelerinde ise genelde ayrica `Belge No`/`Fatura No` bulunur.
   *
   * numarasi ise bir FISIN borc/alacak satirlarini gruplar ve cift taraflı
   * kayitta en kritik denetimi mumkun kilar: her fisin borc toplami alacak
   * toplamina esit olmalidir. Ikisini ayni alana baglamak bu denetimi
   * imkansiz kilardi — satirlar hangi fise ait bilinemezdi.
   */
  field('financial', { id: 'JOURNAL_ENTRY_NO', key: 'journal_entry_no', label: 'Yevmiye Madde No', domain: 'accounting', aliases: ['entry number', 'entry no', 'journal entry number', 'journal entry no', 'journal no', 'yevmiye no', 'yevmiye madde no', 'madde no', 'fis no', 'fis numarasi', 'yevmiye numarasi', 'voucher number'], roles: ['identifier'] }),
  field('financial', { id: 'ENTRY_REFERENCE', key: 'entry_reference', label: 'Ekstre Kayıt Referansı', domain: 'accounting', aliases: ['entry reference', 'statement entry reference', 'ekstre kayit referansi'], roles: ['identifier'] }),
  field('financial', { id: 'PAYMENT_REFERENCE', key: 'payment_reference', label: 'Ödeme Referansı', domain: 'accounting', aliases: ['end to end id', 'endtoendid', 'payment reference', 'transaction reference', 'odeme referansi', 'islem referansi'], roles: ['identifier'] }),
  field('financial', { id: 'REMITTANCE_INFORMATION', key: 'remittance_information', label: 'Havale/Ödeme Açıklaması', domain: 'accounting', aliases: ['remittance information', 'unstructured remittance information', 'payment description', 'transaction description', 'odeme aciklamasi', 'havale aciklamasi', 'islem aciklamasi'], roles: ['text', 'dimension'] }),

  // Sales, customer and profitability
  field('sales', { id: 'ORDER_ID', key: 'order_id', label: 'Sipariş No', domain: 'sales', aliases: ['id', 'order id', 'order number', 'order no', 'amazon order id', 'merchant order id', 'siparis id', 'siparis no', 'siparis numarasi', 'invoice id', 'invoice no', 'invoice number', 'fatura no'], required: true, roles: ['identifier'] }),
  field('sales', { id: 'ORDER_DATE', key: 'order_date', label: 'Sipariş Tarihi', domain: 'sales', aliases: ['order date', 'purchase date', 'date created', 'created date', 'sale date', 'sales date', 'invoice date', 'siparis tarihi', 'satis tarihi', 'fatura tarihi', ...dateAliases], required: true, roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('sales', { id: 'PRODUCT_NAME', key: 'product', label: 'Ürün', domain: 'sales', aliases: ['product', 'product name', 'product line', 'item', 'item name', 'lineitem name', 'line item name', 'line items name', 'sku name', 'description', 'urun', 'urun adi', 'urun grubu', 'mal adi', 'hizmet', 'hizmet adi', 'malzeme adi'], roles: ['dimension', 'identifier'] }),
  field('sales', { id: 'PRODUCT_CATEGORY', key: 'product_category', label: 'Ürün Kategorisi', domain: 'sales', aliases: ['product category', 'item category', 'category', 'department', 'collection', 'urun kategorisi', 'kategori', 'urun grubu', 'koleksiyon'], roles: ['dimension'] }),
  field('sales', { id: 'SKU', key: 'sku', label: 'SKU/Barkod', domain: 'sales', aliases: ['sku', 'stock code', 'line items sku', 'line item sku', 'product code', 'item code', 'barcode', 'ean', 'stok kodu', 'urun kodu', 'barkod', 'hizmet kodu', 'malzeme kodu'], roles: ['identifier'], signatures: ['sku_code', 'barcode_ean13'] }),
  field('sales', { id: 'CUSTOMER_ID', key: 'customer', label: 'Müşteri', domain: 'customer', aliases: ['customer', 'customer id', 'client', 'buyer', 'member', 'musteri', 'musteri id', 'alici', 'uye'], roles: ['identifier', 'dimension'] }),
  field('sales', { id: 'QUANTITY', key: 'quantity', label: 'Adet/Miktar', domain: 'sales', aliases: ['quantity', 'lineitem quantity', 'line item quantity', 'line items quantity', 'qty', 'units', 'units sold', 'adet', 'miktar', 'satis adedi'], required: true, roles: ['metric'], expectedTypes: ['numeric'] }),
  field('sales', { id: 'RETURN_QUANTITY', key: 'return_quantity', label: 'İade Adedi', domain: 'sales', aliases: ['return quantity', 'returned quantity', 'refunded quantity', 'return units', 'iade adedi', 'iade miktari'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('sales', { id: 'UNIT_PRICE', key: 'unit_price', label: 'Birim Fiyat', domain: 'sales', aliases: ['unit price', 'item price', 'lineitem price', 'price', 'birim fiyat', 'birim fiyati', 'satis fiyati', 'fiyat'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'NET_REVENUE', key: 'line_total', label: 'Satır/Sipariş Tutarı', domain: 'sales', aliases: ['line total', 'line items total', 'line item total', 'line amount', 'total price', 'total amount', 'item total', 'order total', 'invoice total', 'grand total', 'total', 'net revenue', 'revenue', 'sales amount', 'ciro', 'gelir', 'satis tutari', 'satir toplami', 'siparis toplami', 'fatura toplami', 'genel toplam', 'toplam fiyat', 'toplam tutar'], required: true, criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'GROSS_REVENUE', key: 'gross_sales', label: 'Brüt Satış', domain: 'sales', aliases: ['gross sales', 'gross revenue', 'item gross sales', 'brut satis', 'brut satislar', 'brut ciro'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'NET_REVENUE', key: 'net_sales', label: 'Net Satış', domain: 'sales', aliases: ['net sales', 'net item sales', 'net product sales', 'net revenue', 'net satis', 'net satislar', 'net ciro'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'DISCOUNT_AMOUNT', key: 'discount_amount', label: 'İndirim', domain: 'sales', aliases: ['discount', 'discount amount', 'discount total', 'discounts', 'total discounts', 'indirim', 'indirim tutari', 'iskonto tutari'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'REFUND_AMOUNT', key: 'return_amount', label: 'İade Tutarı', domain: 'sales', aliases: ['return amount', 'returns', 'refund amount', 'refunded amount', 'iade tutari', 'iadeler'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'TAX_AMOUNT', key: 'tax_amount', label: 'Vergi/KDV', domain: 'sales', aliases: ['tax', 'tax 5%', 'tax 5', 'tax amount', 'total tax', 'vat', 'vat amount', 'kdv', 'kdv tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'SHIPPING_REVENUE', key: 'shipping_amount', label: 'Müşteriden Alınan Kargo', domain: 'sales', aliases: ['shipping', 'shipping amount', 'shipping total', 'shipping price', 'kargo', 'kargo tutari', 'teslimat ucreti'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'SHIPPING_COST', key: 'shipping_cost', label: 'Kargo Maliyeti', domain: 'profitability', aliases: ['shipping cost', 'carrier cost', 'fulfillment shipping cost', 'kargo maliyeti', 'tasima maliyeti'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'PRODUCT_COST', key: 'unit_cost', label: 'Birim Maliyet', domain: 'profitability', aliases: ['unit cost', 'cost per item', 'merchant cost', 'birim maliyet', 'alis fiyati', 'urun maliyeti'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'PRODUCT_COST', key: 'total_cost', label: 'Toplam Maliyet', domain: 'profitability', aliases: ['total cost', 'line cost', 'cogs', 'cost of goods sold', 'cost', 'maliyet', 'satir maliyeti', 'toplam maliyet'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'SALES_CHANNEL', key: 'channel', label: 'Satış Kanalı', domain: 'sales', aliases: ['sales channel', 'channel', 'order channel', 'source', 'satis kanali', 'kanal', 'pazaryeri'], roles: ['dimension'] }),
  field('sales', { id: 'SESSION_ID', key: 'session_id', label: 'Oturum/Ziyaret Kimliği', domain: 'sales', aliases: ['session id', 'visit id', 'web session', 'analytics session id', 'oturum id', 'ziyaret id'], roles: ['identifier'] }),
  field('sales', { id: 'ORDER_STATUS', key: 'status', label: 'Sipariş Durumu', domain: 'sales', aliases: ['order status', 'financial status', 'payment status', 'status', 'siparis durumu', 'odeme durumu', 'durum'], roles: ['dimension'] }),
  field('sales', { id: 'CURRENCY', key: 'currency', label: 'Para Birimi', domain: 'sales', aliases: ['currency', 'currency code', 'para birimi', 'doviz'], roles: ['dimension'] }),

  // Inventory
  field('inventory', { id: 'SKU', key: 'sku', label: 'SKU/Stok Kodu', domain: 'inventory', aliases: ['sku', 'stock code', 'item code', 'product code', 'stok kodu', 'urun kodu', 'malzeme kodu', 'barkod'], required: true, roles: ['identifier'], signatures: ['sku_code', 'barcode_ean13'] }),
  field('inventory', { id: 'GTIN', key: 'gtin', label: 'GTIN/EAN', domain: 'inventory', aliases: ['gtin', 'global trade item number', 'ean', 'ean 13', 'barkod', 'urun barkodu', 'hizmet barkodu', 'barkod no'], roles: ['identifier'], signatures: ['barcode_ean13'] }),
  field('inventory', { id: 'SSCC', key: 'sscc', label: 'Lojistik Birim Kodu (SSCC)', domain: 'inventory', aliases: ['sscc', 'serial shipping container code', 'lojistik birim kodu'], roles: ['identifier'] }),
  field('inventory', { id: 'LOT_NUMBER', key: 'lot_number', label: 'Parti/Lot No', domain: 'inventory', aliases: ['batch lot', 'batch lot number', 'batch number', 'lot number', 'lot', 'parti no', 'parti numarasi', 'lot no'], roles: ['identifier'] }),
  field('inventory', { id: 'EXPIRATION_DATE', key: 'expiration_date', label: 'Son Kullanma Tarihi', domain: 'inventory', aliases: ['expiration date', 'expiry date', 'best before date', 'sell by date', 'son kullanma tarihi', 'skt', 'tavsiye edilen tuketim tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('inventory', { id: 'PRODUCT_NAME', key: 'product', label: 'Ürün', domain: 'inventory', aliases: ['product', 'product name', 'item', 'item name', 'urun', 'urun adi', 'malzeme adi', 'malzeme aciklamasi'], roles: ['dimension'] }),
  field('inventory', { id: 'STOCK_QUANTITY', key: 'stock_quantity', label: 'Fiziksel/Mevcut Stok', domain: 'inventory', aliases: ['stock', 'stock quantity', 'on hand', 'on hand quantity', 'physical inventory', 'inventory quantity', 'stok', 'stok adedi', 'mevcut stok', 'fiziksel stok', 'eldeki miktar', 'gercek stok miktari', 'stok miktari', 'fiili stok', 'gercek stok', 'envanter miktari'], required: true, criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'RESERVED_STOCK', key: 'reserved_stock', label: 'Rezerve Stok', domain: 'inventory', aliases: ['reserved stock', 'physical reserved', 'reserved physical', 'allocated stock', 'rezerve stok', 'ayrilmis stok', 'rezerve haric miktar'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'AVAILABLE_STOCK', key: 'available_stock', label: 'Kullanılabilir Stok', domain: 'inventory', aliases: ['available stock', 'available physical', 'available on hand', 'free stock', 'unreserved stock', 'kullanilabilir stok', 'serbest stok'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'SAFETY_STOCK', key: 'safety_stock', label: 'Güvenlik Stoku', domain: 'inventory', aliases: ['safety stock', 'minimum stock', 'critical level', 'guvenlik stogu', 'minimum stok', 'kritik seviye'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'REORDER_POINT', key: 'reorder_point', label: 'Yeniden Sipariş Noktası', domain: 'inventory', aliases: ['reorder point', 'reorder level', 'order point', 'yeniden siparis noktasi', 'siparis noktasi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  /**
   * BIRIM ve MARKA — Logo/Isbasi urun ve hizmet kartlarinda standart kolonlar.
   * Ikisi de KIRILIM boyutudur; taninmazsa urun analizi marka/birim bazinda
   * gruplanamaz.
   */
  field('inventory', { id: 'URUN_BIRIMI', key: 'urun_birimi', label: 'Birim', domain: 'inventory', aliases: ['urun birimi', 'hizmet birimi', 'birim', 'olcu birimi', 'stok birimi', 'ana birim'], roles: ['dimension'] }),
  field('inventory', { id: 'MARKA', key: 'marka', label: 'Marka', domain: 'inventory', aliases: ['marka', 'marka adi', 'brand'], roles: ['dimension'] }),
  /**
   * SATIS/ALIS FIYATI — KDV dahil ve haric AYRI kolonlardir. Ayni alana
   * baglanirlarsa biri digerini ezer ve marj hesabi KDV kadar kayar.
   */
  field('inventory', { id: 'SATIS_FIYATI', key: 'satis_fiyati', label: 'Satış Fiyatı', domain: 'inventory', aliases: ['satis fiyati', 'urun satis fiyati kdv siz', 'hizmet satis fiyati kdv siz', 'satis fiyati kdv haric'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('inventory', { id: 'ALIS_FIYATI', key: 'alis_fiyati', label: 'Alış Fiyatı', domain: 'inventory', aliases: ['alis fiyati', 'urun alis fiyati kdv siz', 'hizmet alis fiyati kdv siz', 'alis fiyati kdv haric'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('inventory', { id: 'WAREHOUSE', key: 'warehouse', label: 'Depo', domain: 'inventory', aliases: ['warehouse', 'warehouse name', 'location', 'store', 'depo', 'depo adi', 'lokasyon', 'magaza', 'ambar', 'ambar kodu', 'ambar adi'], roles: ['dimension'] }),
  field('inventory', { id: 'STOCK_OUTFLOW', key: 'outflow', label: 'Stok Çıkışı/Satış', domain: 'inventory', aliases: ['outflow', 'stock out', 'consumption', 'sales quantity', 'cikis miktari', 'stok cikisi', 'tuketim', 'satis adedi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'STOCK_VALUE', key: 'stock_value', label: 'Stok Değeri', domain: 'inventory', aliases: ['stock value', 'inventory value', 'stok degeri', 'envanter degeri', 'envanter tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('inventory', { id: 'LEAD_TIME', key: 'lead_time', label: 'Tedarik Süresi', domain: 'inventory', aliases: ['lead time', 'supplier lead time', 'tedarik suresi', 'temin suresi'], roles: ['metric'], expectedTypes: ['numeric'] }),

  // Customer feedback
  field('customer_feedback', { id: 'REVIEW_ID', key: 'feedback_id', label: 'Yorum No', domain: 'feedback', aliases: ['review id', 'feedback id', 'comment id', 'ticket id', 'complaint id', 'yorum no', 'geri bildirim no', 'sikayet no'], roles: ['identifier'] }),
  field('customer_feedback', { id: 'REVIEW_TEXT', key: 'feedback_text', label: 'Yorum/Talep Metni', domain: 'feedback', aliases: ['review', 'review text', 'content', 'description', 'comment', 'comment text', 'customer feedback', 'feedback', 'complaint', 'complaint what happened', 'message', 'yorum', 'yorum metni', 'musteri yorumu', 'geri bildirim', 'sikayet', 'mesaj', 'talep aciklamasi'], required: true, roles: ['text', 'dimension'], signatures: ['free_text'] }),
  field('customer_feedback', { id: 'RATING', key: 'rating', label: 'Puan', domain: 'feedback', aliases: ['rating', 'overall rating', 'score', 'stars', 'review score', 'csat', 'puan', 'yildiz', 'degerlendirme puani', 'memnuniyet puani'], roles: ['metric'], expectedTypes: ['numeric'], signatures: ['rating_scale'] }),
  field('customer_feedback', { id: 'REVIEW_DATE', key: 'feedback_date', label: 'Yorum/Talep Tarihi', domain: 'feedback', aliases: ['review date', 'review timestamp', 'feedback date', 'comment date', 'date received', 'created at', 'yorum tarihi', 'geri bildirim tarihi', 'olusturma tarihi', ...dateAliases], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('customer_feedback', { id: 'CUSTOMER_ID', key: 'customer', label: 'Müşteri/Talep Sahibi', domain: 'customer', aliases: ['customer', 'customer id', 'requester id', 'user', 'user id', 'member', 'musteri', 'musteri id', 'kullanici', 'uye', 'talep sahibi'], roles: ['identifier', 'dimension'] }),
  field('customer_feedback', { id: 'PRODUCT_REFERENCE', key: 'product', label: 'Ürün/Hizmet', domain: 'feedback', aliases: ['product', 'product name', 'service', 'place id', 'item', 'urun', 'urun adi', 'hizmet'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'FEEDBACK_CHANNEL', key: 'channel', label: 'Geri Bildirim Kanalı', domain: 'feedback', aliases: ['channel', 'via channel', 'submitted via', 'source', 'feedback channel', 'kanal', 'kaynak', 'geri bildirim kanali'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'TICKET_SUBJECT', key: 'ticket_subject', label: 'Talep Konusu', domain: 'feedback', aliases: ['subject', 'issue', 'ticket subject', 'request subject', 'konu', 'talep konusu'], roles: ['dimension', 'text'] }),
  field('customer_feedback', { id: 'TICKET_STATUS', key: 'ticket_status', label: 'Talep Durumu', domain: 'feedback', aliases: ['status', 'company response', 'ticket status', 'request status', 'talep durumu', 'cozum durumu'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'TICKET_PRIORITY', key: 'ticket_priority', label: 'Talep Önceliği', domain: 'feedback', aliases: ['priority', 'ticket priority', 'urgency', 'oncelik', 'aciliyet'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'TICKET_TYPE', key: 'ticket_type', label: 'Talep Türü', domain: 'feedback', aliases: ['type', 'ticket type', 'request type', 'talep turu', 'bilet turu'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'ASSIGNEE_ID', key: 'assignee_id', label: 'Atanan Temsilci', domain: 'feedback', aliases: ['assignee id', 'agent id', 'assigned agent', 'atanan temsilci', 'temsilci id'], roles: ['identifier'] }),
  field('customer_feedback', { id: 'SATISFACTION_LABEL', key: 'satisfaction_label', label: 'Memnuniyet Etiketi', domain: 'feedback', aliases: ['satisfaction score', 'satisfaction label', 'csat label', 'memnuniyet etiketi', 'memnuniyet sonucu'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'SATISFACTION_COMMENT', key: 'satisfaction_comment', label: 'Memnuniyet Yorumu', domain: 'feedback', aliases: ['satisfaction comment', 'csat comment', 'memnuniyet yorumu'], roles: ['text', 'dimension'] }),
  field('customer_feedback', { id: 'VERIFIED_PURCHASE', key: 'verified_purchase', label: 'Doğrulanmış Satın Alma', domain: 'feedback', aliases: ['is verified purchase', 'verified purchase', 'dogrulanmis satin alma'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'REVIEW_LANGUAGE', key: 'language', label: 'Yorum Dili', domain: 'feedback', aliases: ['review language', 'language', 'yorum dili', 'dil'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'REVIEW_COUNTRY', key: 'country', label: 'Yorum Ülkesi', domain: 'feedback', aliases: ['review country', 'country', 'yorum ulkesi', 'ulke'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'PRODUCT_GTIN', key: 'product_gtin', label: 'Ürün GTIN', domain: 'feedback', aliases: ['gtin', 'product gtin'], roles: ['identifier'], signatures: ['barcode_ean13'] }),
  field('customer_feedback', { id: 'PRODUCT_SKU', key: 'product_sku', label: 'Ürün SKU', domain: 'feedback', aliases: ['sku', 'product sku'], roles: ['identifier'], signatures: ['sku_code'] }),
  field('customer_feedback', { id: 'BRAND', key: 'brand', label: 'Marka', domain: 'feedback', aliases: ['brand', 'marka'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'COLLECTION_METHOD', key: 'collection_method', label: 'Yorum Toplama Yöntemi', domain: 'feedback', aliases: ['collection method', 'review collection method', 'yorum toplama yontemi'], roles: ['dimension'] }),

  // HR
  field('hr', { id: 'EMPLOYEE_ID', key: 'employee_id', label: 'Çalışan No', domain: 'hr', aliases: ['id', 'employee id', 'employee number', 'person id external', 'personnel id', 'personnel number', 'worker id', 'staff id', 'user id', 'sicil no', 'sicil numarasi', 'personel no', 'personel id', 'personel kimlik no', 'calisan id', 'calisan no', 'calisan numarasi'], required: true, roles: ['identifier'] }),
  field('hr', { id: 'DEPARTMENT', key: 'department', label: 'Departman', domain: 'hr', aliases: ['department', 'organization unit', 'departman', 'birim', 'bolum'], roles: ['dimension'] }),
  field('hr', { id: 'SALARY_AMOUNT', key: 'salary', label: 'Brüt Maaş/Ücret', domain: 'hr', aliases: ['salary', 'monthly income', 'wage', 'gross pay', 'gross salary', 'maas', 'aylik gelir', 'brut ucret', 'brut maas'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('hr', { id: 'HIRE_DATE', key: 'hire_date', label: 'İşe Giriş Tarihi', domain: 'hr', aliases: ['hire date', 'hiring date', 'start date', 'employment start date', 'date of joining', 'employment date', 'date hired', 'ise giris tarihi', 'ise giris', 'isegiris tarihi', 'giris tarihi', 'baslama tarihi', 'ise baslama tarihi', 'ise basladigi tarih'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('hr', { id: 'TENURE', key: 'tenure', label: 'Kıdem', domain: 'hr', aliases: ['tenure', 'years at company', 'service years', 'kidem', 'kidem yili', 'calisma suresi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('hr', { id: 'JOB_ROLE', key: 'job_role', label: 'Pozisyon', domain: 'hr', aliases: ['job role', 'job title', 'position', 'occupation', 'pozisyon', 'unvan', 'gorev'], roles: ['dimension'] }),
  field('hr', { id: 'ATTRITION_FLAG', key: 'attrition', label: 'İşten Ayrılma Etiketi', domain: 'hr', aliases: ['attrition', 'turnover', 'left company', 'termination flag', 'isten ayrilma', 'ayrilma durumu'], roles: ['dimension'] }),
  field('hr', { id: 'EMPLOYMENT_END_DATE', key: 'employment_end_date', label: 'İşten Ayrılma/Bitiş Tarihi', domain: 'hr', aliases: ['end date', 'termination date', 'employment end date', 'last working date', 'isten cikis tarihi', 'ayrilis tarihi', 'bitis tarihi'], roles: ['datetime', 'dimension'] }),
  field('hr', { id: 'EMPLOYMENT_STATUS', key: 'employment_status', label: 'Çalışma Durumu', domain: 'hr', aliases: ['employment status', 'employee status', 'hr status', 'calisma durumu', 'personel durumu'], roles: ['dimension'] }),
  field('hr', { id: 'COMPANY', key: 'company', label: 'Şirket/Tüzel Kişilik', domain: 'hr', aliases: ['company', 'legal entity', 'employer', 'sirket', 'tuzel kisilik', 'isveren'], roles: ['dimension'] }),
  field('hr', { id: 'BUSINESS_UNIT', key: 'business_unit', label: 'İş Birimi', domain: 'hr', aliases: ['business unit', 'businessunit', 'is birimi'], roles: ['dimension'] }),
  field('hr', { id: 'DIVISION', key: 'division', label: 'Bölüm/Divizyon', domain: 'hr', aliases: ['division', 'divizyon'], roles: ['dimension'] }),
  field('hr', { id: 'WORK_LOCATION', key: 'location', label: 'Çalışma Yeri', domain: 'hr', aliases: ['location', 'work location', 'job location', 'calisma yeri', 'is yeri'], roles: ['dimension'] }),
  field('hr', { id: 'MANAGER_ID', key: 'manager_id', label: 'Yönetici No', domain: 'hr', aliases: ['manager id', 'supervisor id', 'yonetici id', 'amir sicil no'], roles: ['identifier'] }),
  field('hr', { id: 'FTE', key: 'fte', label: 'Tam Zaman Eşdeğeri (FTE)', domain: 'hr', aliases: ['fte', 'full time equivalent', 'fulltime equivalency percentage', 'tam zaman esdegeri'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('hr', { id: 'PAYROLL_PERIOD', key: 'payroll_period', label: 'Bordro Dönemi', domain: 'hr', aliases: ['payroll period', 'pay period', 'bordro donemi', 'ucret donemi'], roles: ['datetime', 'dimension'] }),
  field('hr', { id: 'NET_PAY', key: 'net_pay', label: 'Net Ücret', domain: 'hr', aliases: ['net pay', 'net salary', 'net ucret', 'net maas'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('hr', { id: 'OVERTIME_HOURS', key: 'overtime_hours', label: 'Fazla Mesai Saati', domain: 'hr', aliases: ['overtime hours', 'overtime hour', 'fazla mesai saati', 'mesai saati'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('hr', { id: 'ABSENCE_DAYS', key: 'absence_days', label: 'Devamsızlık Günü', domain: 'hr', aliases: ['absence days', 'absent days', 'devamsizlik gunu', 'raporlu gun'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('hr', { id: 'LEAVE_BALANCE', key: 'leave_balance', label: 'İzin Bakiyesi', domain: 'hr', aliases: ['leave balance', 'remaining leave', 'izin bakiyesi', 'kalan izin'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('hr', { id: 'CURRENCY', key: 'currency', label: 'Para Birimi', domain: 'hr', aliases: ['currency', 'currency code', 'para birimi', 'doviz'], roles: ['dimension'] }),

  // Churn (müşteri kaybı tahmini)
  field('churn', { id: 'CUSTOMER_ID', key: 'customer_id', label: 'Müşteri No', domain: 'churn', aliases: ['customerid', 'customer id', 'client id', 'account id', 'musteri no', 'musteri id', 'hesap no'], required: true, roles: ['identifier'] }),
  field('churn', { id: 'TENURE', key: 'tenure', label: 'Abonelik Süresi', domain: 'churn', aliases: ['tenure', 'subscription length', 'months subscribed', 'kidem', 'abonelik suresi', 'uyelik suresi'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric'] }),
  field('churn', { id: 'CONTRACT_TYPE', key: 'contract_type', label: 'Kontrat Türü', domain: 'churn', aliases: ['contract', 'contract type', 'tariff plan', 'plan type', 'sozlesme tipi', 'sozlesme turu', 'tarife plani'], roles: ['dimension'] }),
  field('churn', { id: 'MONTHLY_CHARGE', key: 'monthly_charge', label: 'Aylık Ücret', domain: 'churn', aliases: ['monthlycharges', 'monthly charges', 'monthly charge', 'charge amount', 'aylik ucret', 'aylik tutar'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('churn', { id: 'TOTAL_CHARGE', key: 'total_charge', label: 'Toplam Ücret', domain: 'churn', aliases: ['totalcharges', 'total charges', 'total charge', 'toplam tutar', 'toplam ucret'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('churn', { id: 'PAYMENT_METHOD', key: 'payment_method', label: 'Ödeme Yöntemi', domain: 'churn', aliases: ['payment method', 'paymentmethod', 'odeme yontemi', 'odeme sekli'], roles: ['dimension'] }),
  field('churn', { id: 'SERVICE_TYPE', key: 'service_type', label: 'Hizmet Türü', domain: 'churn', aliases: ['internet service', 'phone service', 'service type', 'hizmet turu', 'internet hizmeti'], roles: ['dimension'] }),
  field('churn', { id: 'CHURN_FLAG', key: 'churn_flag', label: 'Müşteri Kaybı Etiketi', domain: 'churn', aliases: ['churn', 'churned', 'exited', 'attrition flag', 'cayma', 'musteri kaybi', 'kayip'], criticality: 'HIGH', roles: ['dimension'] }),

  // Operations
  field('operations', { id: 'OPERATION_ID', key: 'operation_id', label: 'Operasyon/İş Emri/Sevkiyat No', domain: 'operations', aliases: ['operation id', 'event id', 'shipment id', 'work order', 'job id', 'process id', 'operasyon no', 'is emri no', 'uretim emri', 'sevkiyat no', 'gonderi no'], roles: ['identifier'] }),
  field('operations', { id: 'OPERATION_DATE', key: 'date', label: 'Operasyon Tarihi', domain: 'operations', aliases: ['operation date', 'production date', 'event date', 'flight date', 'date time', 'dteday', 'open date', 'opening date', 'event time', 'timestamp', 'operasyon tarihi', 'uretim tarihi', 'islem tarihi', 'sefer tarihi', ...dateAliases], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('operations', { id: 'MACHINE', key: 'machine', label: 'Makine/Hat', domain: 'operations', aliases: ['machine', 'machine id', 'equipment', 'production line', 'makine', 'makine no', 'ekipman', 'uretim hatti'], roles: ['identifier', 'dimension'] }),
  field('operations', { id: 'SHIFT', key: 'shift', label: 'Vardiya', domain: 'operations', aliases: ['shift', 'shift name', 'work shift', 'vardiya', 'vardiya adi'], roles: ['dimension'] }),
  field('operations', { id: 'OUTPUT_QUANTITY', key: 'output', label: 'Operasyon Hacmi/Çıktısı', domain: 'operations', aliases: ['output', 'production quantity', 'units produced', 'throughput', 'quantity', 'rented bike count', 'rental count', 'bike demand', 'package count', 'shipment count', 'count', 'cnt', 'traffic count', 'traffic volume', 'passenger count', 'ridership', 'total ridership', 'estimated ridership', 'scheduled trips', 'trip count', 'transaction count', 'total orders', 'total order count', 'uretim', 'uretim miktari', 'uretilen adet', 'islem adedi', 'paket sayisi', 'gonderi sayisi', 'yolcu sayisi', 'sefer sayisi', 'toplam siparis', 'toplam siparis sayisi'], required: true, roles: ['metric'], expectedTypes: ['numeric'] }),
  field('operations', { id: 'DOWNTIME', key: 'downtime', label: 'Duruş Süresi', domain: 'operations', aliases: ['downtime', 'downtime minutes', 'stoppage time', 'idle time', 'delay', 'delay minutes', 'durus', 'durus suresi', 'durus dk', 'gecikme', 'gecikme suresi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('operations', { id: 'DEFECT_QUANTITY', key: 'defect', label: 'Hatalı Ürün', domain: 'operations', aliases: ['defect', 'defect count', 'scrap', 'rejected units', 'hatali urun', 'hata adedi', 'fire', 'red miktari'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('operations', { id: 'FAILURE', key: 'failure', label: 'Arıza', domain: 'operations', aliases: ['failure', 'machine failure', 'breakdown', 'fault', 'ariza', 'makine arizasi', 'hata turu'], roles: ['dimension', 'metric'] }),
  field('operations', { id: 'TRACKING_NUMBER', key: 'tracking_number', label: 'Kargo Takip No', domain: 'operations', aliases: ['tracking number', 'tracking no', 'tracking code', 'kargo takip no', 'takip numarasi'], roles: ['identifier'] }),
  field('operations', { id: 'CARRIER', key: 'carrier', label: 'Taşıyıcı/Kargo Firması', domain: 'operations', aliases: ['carrier', 'shipping carrier', 'cargo company', 'tasiyici', 'kargo firmasi'], roles: ['dimension'] }),
  field('operations', { id: 'DISPATCH_DATE', key: 'dispatch_date', label: 'Sevk Tarihi', domain: 'operations', aliases: ['dispatch date', 'dispatched at', 'shipped at', 'shipment date', 'sevk tarihi', 'kargoya verilis tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('operations', { id: 'PROMISED_DELIVERY_DATE', key: 'promised_delivery_date', label: 'Taahhüt Edilen Teslim Tarihi', domain: 'operations', aliases: ['promised delivery date', 'expected delivery date', 'delivery due date', 'taahhut edilen teslim tarihi', 'beklenen teslim tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('operations', { id: 'DELIVERY_DATE', key: 'delivery_date', label: 'Gerçek Teslim Tarihi', domain: 'operations', aliases: ['delivered at', 'actual delivery date', 'delivery date', 'teslim tarihi', 'gercek teslim tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('operations', { id: 'OPERATION_STATUS', key: 'operation_status', label: 'Operasyon/Teslim Durumu', domain: 'operations', aliases: ['delivery status', 'shipment status', 'operation status', 'teslim durumu', 'sevkiyat durumu', 'operasyon durumu'], roles: ['dimension'] }),
  field('operations', { id: 'EVENT_TYPE', key: 'event_type', label: 'Olay Türü', domain: 'operations', aliases: ['event type', 'epcis event type', 'olay turu'], roles: ['dimension'] }),
  field('operations', { id: 'BUSINESS_STEP', key: 'business_step', label: 'İş Adımı', domain: 'operations', aliases: ['biz step', 'business step', 'is adimi'], roles: ['dimension'] }),
  field('operations', { id: 'DISPOSITION', key: 'disposition', label: 'Nesne Durumu', domain: 'operations', aliases: ['disposition', 'object disposition', 'nesne durumu'], roles: ['dimension'] }),
  field('operations', { id: 'READ_POINT', key: 'read_point', label: 'Okuma Noktası', domain: 'operations', aliases: ['read point', 'scan point', 'okuma noktasi', 'tarama noktasi'], roles: ['dimension', 'identifier'] }),
  field('operations', { id: 'BUSINESS_LOCATION', key: 'business_location', label: 'İş Lokasyonu', domain: 'operations', aliases: ['biz location', 'business location', 'is lokasyonu'], roles: ['dimension', 'identifier'] }),
  field('operations', { id: 'TRACEABLE_OBJECT', key: 'traceable_object', label: 'İzlenen Nesne/EPC', domain: 'operations', aliases: ['epc', 'epc list', 'traceable object', 'izlenen nesne'], roles: ['identifier'] }),

  // Generic exploratory fields are deliberately non-business semantics.
  field('generic_tabular', { id: 'RECORD_ID', key: 'record_id', label: 'Kayıt Kimliği', domain: 'generic', aliases: ['id', 'record id', 'row id', 'kayit no', 'kayit id'], roles: ['identifier'] }),
  field('generic_tabular', { id: 'GENERIC_DATE', key: 'date', label: 'Tarih', domain: 'generic', aliases: dateAliases, roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('generic_tabular', { id: 'GENERIC_NUMBER', key: 'amount', label: 'Sayısal Değer', domain: 'generic', aliases: amountAliases, roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('generic_tabular', { id: 'GENERIC_CATEGORY', key: 'category', label: 'Kategori/Boyut', domain: 'generic', aliases: ['category', 'type', 'group', 'segment', 'kategori', 'tur', 'grup'], roles: ['dimension'] }),
  field('generic_tabular', { id: 'GENERIC_TEXT', key: 'text', label: 'Açıklama/Metin', domain: 'generic', aliases: ['description', 'note', 'text', 'message', 'aciklama', 'not', 'metin'], roles: ['text'], expectedTypes: ['text'] }),

  // ── SIGORTA (YAPILACAK P3) ───────────────────────────────────────────────
  //
  // Alt alanlar: `policy` (police/teklif/teminat), `claim` (hasar/muallak/
  // odeme), `agency` (dagitim kanali).
  //
  // TAKMA AD SECIMI KURALI: yalnizca bu alanin ANLAMINI tasiyan adlar. Ornegin
  // POLICY_GROSS_PREMIUM icin sade `prim` ALINMADI — bordroda "prim" ikramiye
  // demektir ve iki kritik alan ayni kolona sessizce baglanabilirdi.
  //
  // Kaynak sistem karsiliklari (Neova/SBM/sektor yaygin kullanimi) takma
  // adlara dahildir: `policy_no`, `polNo`, `police_no`, `PoliceNo` gibi
  // teknik basliklar `normalizeLabel` tarafindan ayni forma indirgenir.

  // Poliçe ve teminat
  field('insurance', { id: 'POLICY_NUMBER', key: 'policy_number', label: 'Poliçe No', domain: 'policy', aliases: ['police no', 'police numarasi', 'policeno', 'polis no', 'policy no', 'policy number', 'policy id', 'pol no', 'polno'], required: true, criticality: 'HIGH', roles: ['identifier', 'dimension'] }),
  field('insurance', { id: 'ENDORSEMENT_NUMBER', key: 'endorsement_number', label: 'Zeyil No', domain: 'policy', aliases: ['zeyil no', 'zeyilno', 'zeyil', 'zeyilname no', 'endorsement no', 'endorsement number', 'endorsement'], roles: ['identifier', 'dimension'] }),
  field('insurance', { id: 'LINE_OF_BUSINESS', key: 'line_of_business', label: 'Branş', domain: 'policy', aliases: ['brans', 'bransi', 'brans adi', 'brans kodu', 'line of business', 'lob', 'business line', 'sigorta brans', 'urun grubu'], criticality: 'HIGH', roles: ['dimension'] }),
  field('insurance', { id: 'PRODUCT_NAME', key: 'product_name', label: 'Ürün/Tarife', domain: 'policy', aliases: ['urun', 'urun adi', 'tarife', 'tarife adi', 'product', 'product name', 'plan', 'paket'], roles: ['dimension'] }),
  field('insurance', { id: 'POLICY_STATUS', key: 'policy_status', label: 'Poliçe Durumu', domain: 'policy', aliases: ['police durumu', 'policy status', 'durum', 'police statusu', 'status'], roles: ['dimension'] }),
  /**
   * ZEYIL TARIHI — zeyilin YURURLUGE GIRDIGI an.
   *
   * Police baslangicindan AYRIDIR ve karistirilmasi somut bir kusura yol acar:
   * zeyil surumunun gecerlilik baslangici police baslangicindan yazilirsa,
   * "zeyilden hemen sonra hasar" kurali "police baslangicindan hemen sonra
   * hasar" kuralinin kopyasina doner ve teminat artirimi sonrasi hasar kalibi
   * HIC yakalanamaz. Olculdu: ekilen 5 kalibin 0'i yakalandi.
   */
  field('insurance', { id: 'ENDORSEMENT_DATE', key: 'endorsement_date', label: 'Zeyil Tarihi', domain: 'policy', aliases: ['zeyil tarihi', 'zeyilname tarihi', 'zeyil duzenleme tarihi', 'endorsement date', 'endorsement effective date'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'POLICY_START_DATE', key: 'policy_start_date', label: 'Poliçe Başlangıç Tarihi', domain: 'policy', aliases: ['baslangic tarihi', 'police baslangic', 'police baslangic tarihi', 'inception date', 'effective date', 'start date', 'policy start date'], criticality: 'HIGH', roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'POLICY_END_DATE', key: 'policy_end_date', label: 'Poliçe Bitiş Tarihi', domain: 'policy', aliases: ['bitis tarihi', 'police bitis', 'police bitis tarihi', 'expiry date', 'expiration date', 'end date', 'policy end date', 'vade tarihi'], criticality: 'HIGH', roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'POLICY_ISSUE_DATE', key: 'policy_issue_date', label: 'Tanzim Tarihi', domain: 'policy', aliases: ['tanzim tarihi', 'issue date', 'duzenleme tarihi', 'policy issue date'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'SUM_INSURED', key: 'sum_insured', label: 'Teminat Bedeli', domain: 'policy', aliases: ['teminat bedeli', 'teminat limiti', 'teminat tutari', 'sigorta bedeli', 'sum insured', 'insured amount', 'coverage amount', 'limit'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'DEDUCTIBLE', key: 'deductible', label: 'Muafiyet', domain: 'policy', aliases: ['muafiyet', 'muafiyet tutari', 'deductible', 'excess'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),

  // Prim (parasal çekirdek)
  field('insurance', { id: 'GROSS_PREMIUM', key: 'gross_premium', label: 'Brüt Prim', domain: 'policy', aliases: ['brut prim', 'gross premium', 'yazilan prim', 'written premium', 'prim tutari', 'premium amount', 'prim uretimi', 'toplam prim', 'gross written premium', 'gwp', 'premium', 'annual premium', 'policy annual premium', 'yillik prim', 'premium value'], required: true, criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'NET_PREMIUM', key: 'net_premium', label: 'Net Prim', domain: 'policy', aliases: ['net prim', 'net premium', 'net yazilan prim', 'net written premium'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'EARNED_PREMIUM', key: 'earned_premium', label: 'Kazanılmış Prim', domain: 'policy', aliases: ['kazanilmis prim', 'earned premium', 'net earned premium', 'kazanilmis prim tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'COMMISSION_AMOUNT', key: 'commission_amount', label: 'Komisyon', domain: 'agency', aliases: ['komisyon', 'komisyon tutari', 'commission', 'commission amount', 'acente komisyonu', 'commission in value', 'commision', 'commision in value', 'commision amount', 'commission value'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'CURRENCY', key: 'currency', label: 'Para Birimi', domain: 'policy', aliases: ['para birimi', 'currency', 'currency code', 'doviz', 'doviz cinsi'], roles: ['dimension'] }),

  // Hasar
  field('insurance', { id: 'CLAIM_NUMBER', key: 'claim_number', label: 'Hasar No', domain: 'claim', aliases: ['hasar no', 'hasarno', 'hasar dosya no', 'hasar dosya', 'claim no', 'claim number', 'claim id', 'dosya no'], criticality: 'HIGH', roles: ['identifier', 'dimension'] }),
  field('insurance', { id: 'CLAIM_STATUS', key: 'claim_status', label: 'Hasar Durumu', domain: 'claim', aliases: ['hasar durumu', 'claim status', 'dosya durumu', 'hasar statusu', 'claim', 'claim flag', 'fraud reported', 'fraud', 'fraud flag', 'is fraud'], criticality: 'HIGH', roles: ['dimension'] }),
  /**
   * RIZIKO TARIHI — hasarin GERCEKLESTIGI an; ihbar edildigi an DEGIL.
   *
   * Ikisi arasindaki gecikme IBNR'in (gerceklesmis ama raporlanmamis hasar)
   * ta kendisidir. Ayrica aktueryanin temel gruplamasi olan KAZA YILI
   * (accident year) bu tarihe gore olusur: Aralik 2025'te olan, Ocak 2026'da
   * ihbar edilen hasar 2025 kaza yilina aittir. Ihbar tarihine gore gruplamak
   * gec ihbarlari yanlis yila tasir ve hasar gelisim ucgenini bozar.
   *
   * Takma adlar "hasar ihbar tarihi" ile CAKISMAYACAK sekilde secildi.
   */
  field('insurance', { id: 'CLAIM_EVENT_DATE', key: 'claim_event_date', label: 'Riziko/Hasar Tarihi', domain: 'claim', aliases: ['riziko tarihi', 'rizikonun gerceklestigi tarih', 'olay tarihi', 'kaza tarihi', 'vukuu tarihi', 'vuku tarihi', 'loss date', 'date of loss', 'accident date', 'occurrence date', 'event date', 'claim event date', 'incident date', 'date of incident', 'incident dt', 'olay tarih'], criticality: 'HIGH', roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'CLAIM_NOTIFICATION_DATE', key: 'claim_notification_date', label: 'İhbar Tarihi', domain: 'claim', aliases: ['ihbar tarihi', 'notification date', 'reported date', 'report date', 'bildirim tarihi', 'claim notification date'], criticality: 'HIGH', roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'LOSS_DATE', key: 'loss_date', label: 'Olay/Hasar Tarihi', domain: 'claim', aliases: ['olay tarihi', 'hasar tarihi', 'loss date', 'date of loss', 'occurrence date', 'kaza tarihi'], criticality: 'HIGH', roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'CLAIM_CLOSE_DATE', key: 'claim_close_date', label: 'Hasar Kapanış Tarihi', domain: 'claim', aliases: ['kapanis tarihi', 'hasar kapanis tarihi', 'close date', 'closed date', 'settlement date', 'odeme tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  /**
   * MUALLAK — bu urunun en kolay yanlis anlasilan alani.
   *
   * Odenmemis bir BORC degildir; henuz kesinlesmemis bir yukumluluk
   * TAHMINIDIR. Genel muhasebe motoruna "acik bakiye" gibi baglanirsa
   * bilanco ve nakit akisi raporlari sessizce yanlis cikar. Bu yuzden
   * takma adlarina `acik bakiye|outstanding balance` ALINMADI.
   */
  field('insurance', { id: 'OUTSTANDING_RESERVE', key: 'outstanding_reserve', label: 'Muallak Hasar Karşılığı', domain: 'claim', aliases: ['muallak', 'muallak tutar', 'muallak hasar', 'muallak hasar karsiligi', 'outstanding claim', 'outstanding reserve', 'case reserve', 'reserve amount', 'rezerv'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'CLAIM_PAID', key: 'claim_paid', label: 'Ödenen Tazminat', domain: 'claim', aliases: ['odenen hasar', 'odenen tazminat', 'tazminat tutari', 'claim paid', 'paid claim', 'paid amount', 'indemnity', 'indemnity amount', 'hasar odemesi', 'claim amount', 'total claim amount', 'claim total', 'hasar tutari', 'loss amount', 'injury claim', 'property claim', 'vehicle claim'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'SERVICE_PROVIDER', key: 'service_provider', label: 'Eksper/Servis Sağlayıcı', domain: 'claim', aliases: ['eksper', 'eksper kodu', 'eksper adi', 'adjuster', 'loss adjuster', 'surveyor', 'servis', 'anlasmali servis', 'saglik kurumu', 'provider', 'service provider'], roles: ['identifier', 'dimension'] }),
  field('insurance', { id: 'SALVAGE_SUBROGATION', key: 'salvage_subrogation', label: 'Sovtaj/Rücu', domain: 'claim', aliases: ['sovtaj', 'rucu', 'salvage', 'subrogation', 'rucu tutari', 'sovtaj tutari'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),

  // Dağıtım kanalı
  field('insurance', { id: 'AGENCY_CODE', key: 'agency_code', label: 'Acente Kodu', domain: 'agency', aliases: ['acente kodu', 'acente no', 'agency code', 'agent code', 'agency no', 'partaj kodu'], criticality: 'HIGH', roles: ['identifier', 'dimension'] }),
  field('insurance', { id: 'AGENCY_NAME', key: 'agency_name', label: 'Acente', domain: 'agency', aliases: ['acente', 'acente adi', 'acente unvani', 'agency', 'agency name', 'agent', 'agent name', 'broker', 'broker adi'], roles: ['dimension'] }),
  field('insurance', { id: 'DISTRIBUTION_CHANNEL', key: 'distribution_channel', label: 'Dağıtım Kanalı', domain: 'agency', aliases: ['kanal', 'dagitim kanali', 'satis kanali', 'channel', 'distribution channel', 'sales channel', 'policy sales channel', 'police satis kanali', 'sales channel code', 'channel code'], roles: ['dimension'] }),
  field('insurance', { id: 'REGION', key: 'region', label: 'Bölge', domain: 'agency', aliases: ['bolge', 'bolge adi', 'region', 'territory', 'il', 'sehir', 'city', 'region code', 'bolge kodu', 'il kodu', 'territory code'], roles: ['dimension'] }),

  /**
   * KISISEL VERI ALANLARI.
   *
   * Bunlar analiz icin GEREKLI DEGILDIR; yalnizca kaynak dosyada bulunduklarinda
   * TANINIP isaretlensinler diye kayitlidir. Isaretleme, P5'teki maskeleme ve
   * AI Gateway politikasinin tek kaynagidir: "bu kolon kisisel veri" bilgisi
   * kolon adindan degil, semantik eslemeden gelir.
   */
  field('insurance', { id: 'INSURED_PARTY_ID', key: 'insured_party_id', label: 'Sigortalı Kimliği', domain: 'policy', aliases: ['sigortali no', 'sigortali kimlik', 'sigortali tckn', 'tckn', 'tc kimlik no', 'vergi no', 'vkn', 'musteri no', 'insured id', 'policyholder id', 'customer no'], criticality: 'HIGH', roles: ['identifier'], sensitivity: 'pii' }),
  field('insurance', { id: 'INSURED_PARTY_NAME', key: 'insured_party_name', label: 'Sigortalı Adı', domain: 'policy', aliases: ['sigortali', 'sigortali adi', 'sigortali unvani', 'sigorta ettiren', 'policyholder', 'policy holder', 'insured', 'insured name', 'ad soyad'], roles: ['dimension'], sensitivity: 'pii' }),
  field('insurance', { id: 'RISK_OBJECT_ID', key: 'risk_object_id', label: 'Risk Nesnesi (Plaka/Şasi/Adres)', domain: 'policy', aliases: ['plaka', 'plate', 'plate no', 'sasi no', 'sasi', 'chassis', 'vin', 'motor no', 'risk adresi', 'ruhsat no'], roles: ['identifier'], sensitivity: 'pii' }),
  /**
   * SAGLIK/BEDENI HASAR — KVKK ozel nitelikli veri.
   *
   * `sensitive`, `pii`den DAHA DAR erisim ister (YAPILACAK §7.1, §11). Ayri
   * sinif olmasinin sebebi budur; "hepsi PII" demek bu ayrimi kaybettirirdi.
   */
  field('insurance', { id: 'HEALTH_INFORMATION', key: 'health_information', label: 'Sağlık/Bedeni Hasar Bilgisi', domain: 'claim', aliases: ['teshis', 'tani', 'diagnosis', 'diagnosis code', 'icd', 'icd kodu', 'saglik durumu', 'saglik bilgisi', 'tedavi', 'tedavi turu', 'yaralanma', 'injury', 'injury type', 'sakatlik', 'maluliyet', 'maluliyet orani', 'disability', 'bedeni hasar', 'bedensel hasar', 'bedeni zarar', 'bodily injury'], roles: ['dimension', 'text'], sensitivity: 'sensitive' }),
  field('insurance', { id: 'BANK_ACCOUNT', key: 'bank_account', label: 'Banka Hesabı/IBAN', domain: 'claim', aliases: ['iban', 'hesap no', 'banka hesabi', 'bank account', 'account number', 'hesap numarasi'], roles: ['identifier'], sensitivity: 'sensitive' }),

  // ── SEKTORUN DIGER DALLARI ───────────────────────────────────────────────
  //
  // Yukarisi her sirkette bulunan CEKIRDEKTIR. Asagisi sektorun geri kalanini
  // kapsar: motor, saglik, hayat, bireysel emeklilik, reasurans, aktueryal
  // karsiliklar ve resmi havuz referanslari. Bir sirket bunlarin yalnizca bir
  // kismini yazsa da, tanimlarin burada olmasi BASKA bir sirketin dosyasinin da
  // taninmasini saglar.

  // ── Motor (kasko/trafik) ─────────────────────────────────────────────────
  field('insurance', { id: 'VEHICLE_PLATE', key: 'vehicle_plate', label: 'Plaka', domain: 'policy', aliases: ['plaka', 'plaka no', 'arac plaka', 'plate', 'plate no', 'licence plate', 'license plate'], roles: ['identifier'], sensitivity: 'pii' }),
  field('insurance', { id: 'VEHICLE_CHASSIS', key: 'vehicle_chassis', label: 'Şasi/Motor No', domain: 'policy', aliases: ['sasi no', 'sasi', 'chassis', 'chassis no', 'vin', 'motor no', 'engine no'], roles: ['identifier'], sensitivity: 'pii' }),
  field('insurance', { id: 'VEHICLE_MODEL_YEAR', key: 'vehicle_model_year', label: 'Model Yılı', domain: 'policy', aliases: ['model yili', 'model yil', 'arac yasi', 'model year', 'vehicle year'], roles: ['metric', 'dimension'], expectedTypes: ['numeric'] }),
  field('insurance', { id: 'VEHICLE_USAGE_TYPE', key: 'vehicle_usage_type', label: 'Kullanım Tarzı', domain: 'policy', aliases: ['kullanim tarzi', 'kullanim sekli', 'usage type', 'vehicle usage', 'arac cinsi'], roles: ['dimension'] }),
  /**
   * HASARSIZLIK KADEMESI (bonus-malus).
   *
   * Trafik ve kaskoda primin en guclu belirleyicilerinden biridir ve yenileme
   * davranisini dogrudan etkiler. Sektorde 0-8 arasi KADEME olarak yazilir;
   * bazi sirketler indirim YUZDESI yazar. Ikisi de bu alana baglanir.
   */
  field('insurance', { id: 'NO_CLAIM_DISCOUNT_STEP', key: 'no_claim_discount_step', label: 'Hasarsızlık Kademesi', domain: 'policy', aliases: ['hasarsizlik kademesi', 'hasarsizlik', 'hasarsizlik indirimi', 'basamak', 'kademe', 'bonus malus', 'no claim discount', 'ncd'], roles: ['metric', 'dimension'], expectedTypes: ['numeric'] }),
  field('insurance', { id: 'TOTAL_LOSS_FLAG', key: 'total_loss_flag', label: 'Pert/Tam Hasar', domain: 'claim', aliases: ['pert', 'pert toplam', 'tam hasar', 'total loss', 'write off', 'hurda'], roles: ['dimension'] }),

  // ── Saglik ───────────────────────────────────────────────────────────────
  field('insurance', { id: 'PREAUTHORIZATION_NUMBER', key: 'preauthorization_number', label: 'Provizyon No', domain: 'claim', aliases: ['provizyon', 'provizyon no', 'provizyon numarasi', 'preauthorization', 'authorization no'], roles: ['identifier'] }),
  field('insurance', { id: 'HEALTHCARE_PROVIDER', key: 'healthcare_provider', label: 'Anlaşmalı Sağlık Kurumu', domain: 'claim', aliases: ['anlasmali kurum', 'saglik kurumu', 'hastane', 'healthcare provider', 'hospital', 'provider name'], roles: ['dimension'] }),
  /** SUT kodu (SGK islem kodu) tibbi ISLEMI tanimlar; teshis kodundan farklidir. */
  field('insurance', { id: 'MEDICAL_PROCEDURE_CODE', key: 'medical_procedure_code', label: 'Tıbbi İşlem Kodu (SUT)', domain: 'claim', aliases: ['sut kodu', 'islem kodu', 'procedure code', 'cpt kodu', 'tibbi islem'], roles: ['identifier', 'dimension'], sensitivity: 'sensitive' }),
  field('insurance', { id: 'COVERAGE_UTILIZATION', key: 'coverage_utilization', label: 'Teminat Kullanım Tutarı', domain: 'claim', aliases: ['teminat kullanimi', 'kullanilan teminat', 'kalan teminat', 'coverage used', 'kullanim tutari'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),

  // ── Hayat ────────────────────────────────────────────────────────────────
  field('insurance', { id: 'BENEFICIARY', key: 'beneficiary', label: 'Lehtar', domain: 'policy', aliases: ['lehtar', 'lehdar', 'beneficiary', 'hak sahibi'], roles: ['dimension'], sensitivity: 'pii' }),
  /**
   * DAIN-I MURTEHIN — kredi teminatli policelerde alacakli kurum.
   *
   * Bankasurans ve kredi hayat urunlerinde standarttir; sigortali DEGILDIR ama
   * tazminatin kime odenecegini belirler.
   */
  field('insurance', { id: 'LOSS_PAYEE', key: 'loss_payee', label: 'Dain-i Mürtehin', domain: 'policy', aliases: ['dain i murtehin', 'dain murtehin', 'alacakli kurum', 'loss payee', 'mortgagee'], roles: ['dimension'] }),
  field('insurance', { id: 'MATHEMATICAL_RESERVE', key: 'mathematical_reserve', label: 'Matematik Karşılık', domain: 'policy', aliases: ['matematik karsilik', 'matematik karsiligi', 'mathematical reserve', 'aktuaryal karsilik'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'SURRENDER_VALUE', key: 'surrender_value', label: 'İştira Değeri', domain: 'policy', aliases: ['istira', 'istira degeri', 'surrender value', 'cayma degeri'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'PROFIT_SHARE', key: 'profit_share', label: 'Kâr Payı', domain: 'policy', aliases: ['kar payi', 'profit share', 'kar pay tutari'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),

  // ── Bireysel emeklilik (BES) ─────────────────────────────────────────────
  /**
   * BES AYRI BIR REJIMDIR: prim yerine KATKI PAYI, hasar yerine BIRIKIM.
   * Ayni kovaya konursa "hasar/prim orani" anlamsiz cikar; bu yuzden alanlar
   * ayridir ve `pension` brans grubuyla birlikte calisir.
   */
  field('insurance', { id: 'PENSION_CONTRIBUTION', key: 'pension_contribution', label: 'Katkı Payı', domain: 'policy', aliases: ['katki payi', 'duzenli katki', 'contribution', 'pension contribution'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'STATE_CONTRIBUTION', key: 'state_contribution', label: 'Devlet Katkısı', domain: 'policy', aliases: ['devlet katkisi', 'state contribution', 'government contribution'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'PENSION_FUND_VALUE', key: 'pension_fund_value', label: 'Birikim/Fon Tutarı', domain: 'policy', aliases: ['birikim', 'birikim tutari', 'fon tutari', 'hesap degeri', 'fund value', 'account value'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'PENSION_FUND_CODE', key: 'pension_fund_code', label: 'Fon Kodu', domain: 'policy', aliases: ['fon kodu', 'fon adi', 'fund code', 'fund name'], roles: ['identifier', 'dimension'] }),

  // ── Reasurans / saklama payi ─────────────────────────────────────────────
  /**
   * KONSERVASYON (saklama payi) — sirketin KENDI uzerinde tuttugu kisim.
   *
   * Brut ile net prim arasindaki fark reasurore devredilendir. Konservasyonu
   * bilmeden brut rakamlara bakmak, sirketin gercek risk tasimasini oldugundan
   * BUYUK gosterir.
   */
  field('insurance', { id: 'RETENTION_AMOUNT', key: 'retention_amount', label: 'Saklama Payı (Konservasyon)', domain: 'policy', aliases: ['saklama payi', 'konservasyon', 'retention', 'retained premium'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'CEDED_PREMIUM', key: 'ceded_premium', label: 'Devredilen Prim (Reasürör Payı)', domain: 'policy', aliases: ['devredilen prim', 'reasurans primi', 'reasuror payi', 'ceded premium', 'reinsurance premium'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'CEDED_CLAIM', key: 'ceded_claim', label: 'Reasüröre Devredilen Hasar', domain: 'claim', aliases: ['reasurans hasar payi', 'devredilen hasar', 'ceded claim', 'reinsurance recovery'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'REINSURER_NAME', key: 'reinsurer_name', label: 'Reasürör', domain: 'policy', aliases: ['reasuror', 'reasurans sirketi', 'reinsurer'], roles: ['dimension'] }),

  // ── Aktueryal karsiliklar ────────────────────────────────────────────────
  field('insurance', { id: 'IBNR_RESERVE', key: 'ibnr_reserve', label: 'IBNR Karşılığı', domain: 'claim', aliases: ['ibnr', 'ibnr karsiligi', 'incurred but not reported'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'UNEARNED_PREMIUM_RESERVE', key: 'unearned_premium_reserve', label: 'Kazanılmamış Prim Karşılığı', domain: 'policy', aliases: ['kazanilmamis prim karsiligi', 'kazanilmamis prim', 'unearned premium reserve', 'upr'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),

  // ── Tahsilat, iptal, yenileme ────────────────────────────────────────────
  /**
   * TAHSILAT PRIMDEN FARKLIDIR. Yazilan prim bir yukumluluk dogurur; tahsilat
   * paranin gelmis olmasidir. Ikisini ayni alana baglamak, tahsilat oranini
   * her zaman %100 gosterirdi.
   */
  field('insurance', { id: 'PREMIUM_COLLECTED', key: 'premium_collected', label: 'Tahsil Edilen Prim', domain: 'policy', aliases: ['prim tahsilat', 'tahsil edilen prim', 'tahsilat tutari', 'collected premium', 'premium collected', 'tahsil edilen', 'collection amount'], roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('insurance', { id: 'CANCELLATION_DATE', key: 'cancellation_date', label: 'İptal Tarihi', domain: 'policy', aliases: ['iptal tarihi', 'fesih tarihi', 'cancellation date', 'lapse date'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('insurance', { id: 'RENEWAL_FLAG', key: 'renewal_flag', label: 'Yenileme Durumu', domain: 'policy', aliases: ['yenileme', 'yenileme durumu', 'yenilenen police', 'renewal', 'is renewal', 'yeni is'], roles: ['dimension'] }),

  // ── Resmi havuz referanslari ─────────────────────────────────────────────
  /**
   * SBM/TRAMER/HAYMER/SAGMER/DASK/TARSIM referansi tasiyan kolonlar.
   *
   * Varliklarini bilmek fraud capraz kontrolu icin degerlidir: sirket ici veri
   * ile resmi havuz verisinin ayristigi dosyalar oncelikli inceleme adayidir.
   */
  field('insurance', { id: 'SECTOR_REFERENCE_ID', key: 'sector_reference_id', label: 'Sektör Referans No (SBM/TRAMER/DASK)', domain: 'policy', aliases: ['sbm no', 'sbm referans', 'tramer no', 'tramer referans', 'haymer no', 'sagmer no', 'hatmer no', 'dask police no', 'tarsim police no'], roles: ['identifier'] })
];

const ids = new Set<string>();
for (const definition of registry) {
  const identity = `${definition.datasetType}:${definition.key}`;
  if (ids.has(identity)) throw new Error(`Duplicate semantic registry key: ${identity}`);
  ids.add(identity);
}

export const SEMANTIC_REGISTRY: readonly SemanticFieldDefinition[] = Object.freeze(registry);

export function semanticFieldsForDataset(datasetType: DatasetType): SemanticFieldDefinition[] {
  return registry.filter((definition) => definition.datasetType === datasetType);
}

export function semanticFieldByKey(datasetType: DatasetType, key: string): SemanticFieldDefinition | undefined {
  return registry.find((definition) => definition.datasetType === datasetType && definition.key === key);
}

export function semanticFieldById(datasetType: DatasetType, id: string): SemanticFieldDefinition | undefined {
  return registry.find((definition) => definition.datasetType === datasetType && definition.id === id);
}

/**
 * Sigorta alanlari eklendigi icin 11'e cikti (YAPILACAK P3).
 *
 * Surum, onbellek anahtarlarinda ve kayitli analiz sonuclarinda kullanilir;
 * artmasi eski analizlerin yeni sozlukle yeniden degerlendirilmesini saglar.
 */
export const SEMANTIC_REGISTRY_VERSION = 38;

/** Kisisel/ozel nitelikli olarak isaretlenmis alanlar (P5 maskeleme kaynagi). */
export function sensitiveSemanticFields(datasetType: DatasetType): SemanticFieldDefinition[] {
  return registry.filter(
    (definition) => definition.datasetType === datasetType && (definition.sensitivity ?? 'none') !== 'none'
  );
}

/** Bir alanin hassasiyet sinifi; tanimsizsa `none`. */
export function semanticSensitivity(definition: SemanticFieldDefinition): SemanticSensitivity {
  return definition.sensitivity ?? 'none';
}
