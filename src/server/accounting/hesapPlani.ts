/**
 * TEKDÜZEN HESAP PLANI (THP) — hesap kodundan ANLAM çıkarır.
 *
 * ── NEDEN ───────────────────────────────────────────────────────────────────
 *
 * Ürün bugüne kadar hesap kodunu OPAK BİR METİN olarak taşıyordu: `120` ile
 * `320` arasındaki fark, bir kırılım etiketinden ibaretti. Oysa Tekdüzen Hesap
 * Planı **mevzuatla belirlenmiş ulusal bir standarttır** (Muhasebe Sistemi
 * Uygulama Genel Tebliği); `120` her şirkette ticari alacak, `600` her
 * şirkette yurtiçi satıştır.
 *
 * Bu bilgi kullanılmadığında, tarih kolonu olmayan bir MİZAN hiçbir şey
 * üretemiyordu: `ACCOUNTING_SUMMARY` yeteneği `TRANSACTION_DATE` şart koşuyor,
 * mizanda ise tarih YOKTUR ve olması da gerekmez — mizan bir anlık görüntüdür.
 * Ölçüldü (2026-09-05): dengeli bir mizan `financial`/`GENERAL_LEDGER` olarak
 * doğru sınıflanıyor, borç/alacak kolonları doğru eşleşiyor, ama tek bir mali
 * sayı üretilmiyordu.
 *
 * Hesap kodunun anlamı bilinince tarihe İHTİYAÇ KALMAZ: nakit, alacak, borç,
 * net satış, satılan malın maliyeti, brüt kâr ve KDV pozisyonu doğrudan
 * mizandan çıkar.
 *
 * ── NEDEN ÖNEK EŞLEMESİ YETERLİ ─────────────────────────────────────────────
 *
 * THP'de **ilk üç hane mevzuatla sabittir**. Şirketler özelleştirmeyi ALT
 * kırılımda yapar (`120.01.001` = Alıcılar → Yurtiçi → ABC Ltd). Ana hesap
 * değişmediği için önek eşlemesi büyük gruplarda da çalışır; kullanıcıdan
 * yapılandırma istemez.
 *
 * ── TAHMİN YOK ──────────────────────────────────────────────────────────────
 *
 * Burada olasılık, ML veya bulanık eşleme YOKTUR. Tanınmayan kod `null`
 * döner; uydurulmaz. Bir mali müşavir çıktıyı satır satır doğrulayabilmelidir.
 */

/** THP hesap sınıfı — kodun İLK hanesi. */
import { normalizeLabel } from '../ml/parser';

export type HesapSinifi =
  | 'donen_varlik'                 // 1
  | 'duran_varlik'                 // 2
  | 'kisa_vadeli_yabanci_kaynak'   // 3
  | 'uzun_vadeli_yabanci_kaynak'   // 4
  | 'ozkaynak'                     // 5
  | 'gelir_tablosu'                // 6
  | 'maliyet'                      // 7
  | 'serbest'                      // 8
  | 'nazim';                       // 9

/** Mali özet üretirken kullanılan işlevsel rol. */
export type HesapRolu =
  | 'nakit'
  | 'ticari_alacak'
  | 'ticari_borc'
  | 'stok'
  | 'indirilecek_kdv'
  | 'hesaplanan_kdv'
  | 'satis_geliri'
  | 'satis_indirimi'
  | 'satilan_mal_maliyeti'
  | 'faaliyet_gideri'
  | 'ozkaynak'
  | 'diger';

export interface HesapBilgisi {
  /** Mevzuattaki üç haneli ana hesap (`120.01.001` → `120`). */
  anaHesap: string;
  sinif: HesapSinifi;
  rol: HesapRolu;
  ad: string;
  /**
   * Bakiye hangi tarafta oluşur? Varlık ve giderler BORÇ, kaynak ve gelirler
   * ALACAK bakiye verir. Mali özet işareti buna göre belirler; aksi halde
   * borç ile alacağı toplamak yön hatası üretirdi.
   */
  bakiyeTarafi: 'borc' | 'alacak';
}

const SINIFLAR: Record<string, HesapSinifi> = {
  '1': 'donen_varlik',
  '2': 'duran_varlik',
  '3': 'kisa_vadeli_yabanci_kaynak',
  '4': 'uzun_vadeli_yabanci_kaynak',
  '5': 'ozkaynak',
  '6': 'gelir_tablosu',
  '7': 'maliyet',
  '8': 'serbest',
  '9': 'nazim'
};

/**
 * Mali özete giren ana hesaplar. Liste BİLEREK dardır: yalnızca anlamı
 * mevzuatla sabit ve özette kullanılan hesaplar. Buradaki bir hata sessiz
 * yanlış sayı üretir, bu yüzden şüpheli kod eklenmez — `diger` olarak geçer.
 */
const ANA_HESAPLAR: Record<string, { rol: HesapRolu; ad: string; bakiyeTarafi: 'borc' | 'alacak' }> = {
  // ── Hazır değerler ────────────────────────────────────────────────────────
  '100': { rol: 'nakit', ad: 'Kasa', bakiyeTarafi: 'borc' },
  '101': { rol: 'nakit', ad: 'Alınan Çekler', bakiyeTarafi: 'borc' },
  '102': { rol: 'nakit', ad: 'Bankalar', bakiyeTarafi: 'borc' },
  '108': { rol: 'nakit', ad: 'Diğer Hazır Değerler', bakiyeTarafi: 'borc' },
  /**
   * KARŞIT (CONTRA) HESAPLAR — bakiye tarafı BAZ hesabınkiyle aynı verilir.
   *
   * `103` alacak bakiye çalışır ve nakdi AZALTIR. `bakiyeTarafi: 'borc'`
   * yazıldığında formül `borç − alacak` uygular; alacak ağırlıklı bakiye
   * doğal olarak NEGATİF çıkar ve nakitten düşer. `'alacak'` yazmak işareti
   * ters çevirir ve çeki nakit gibi EKLERDİ.
   *
   * Gerçek bir Logo hesap planına karşı doğrulandı (2026-09-05, 296 hesap):
   * Logo bu hesapları adında `(-)` ile işaretliyor. Türkiye'de çek kullanımı
   * yaygın olduğu için `103` sık görülür; atlanırsa nakit şişer.
   */
  '103': { rol: 'nakit', ad: 'Verilen Çekler ve Ödeme Emirleri (-)', bakiyeTarafi: 'borc' },

  // ── Ticari alacaklar ──────────────────────────────────────────────────────
  '120': { rol: 'ticari_alacak', ad: 'Alıcılar', bakiyeTarafi: 'borc' },
  '121': { rol: 'ticari_alacak', ad: 'Alacak Senetleri', bakiyeTarafi: 'borc' },
  '126': { rol: 'ticari_alacak', ad: 'Verilen Depozito ve Teminatlar', bakiyeTarafi: 'borc' },
  '127': { rol: 'ticari_alacak', ad: 'Diğer Ticari Alacaklar', bakiyeTarafi: 'borc' },
  '128': { rol: 'ticari_alacak', ad: 'Şüpheli Ticari Alacaklar', bakiyeTarafi: 'borc' },
  '129': { rol: 'ticari_alacak', ad: 'Şüpheli Ticari Alacaklar Karşılığı (-)', bakiyeTarafi: 'borc' },
  '136': { rol: 'ticari_alacak', ad: 'Diğer Çeşitli Alacaklar', bakiyeTarafi: 'borc' },

  // ── Stoklar ───────────────────────────────────────────────────────────────
  '150': { rol: 'stok', ad: 'İlk Madde ve Malzeme', bakiyeTarafi: 'borc' },
  '151': { rol: 'stok', ad: 'Yarı Mamuller', bakiyeTarafi: 'borc' },
  '152': { rol: 'stok', ad: 'Mamuller', bakiyeTarafi: 'borc' },
  '153': { rol: 'stok', ad: 'Ticari Mallar', bakiyeTarafi: 'borc' },

  // ── KDV ───────────────────────────────────────────────────────────────────
  '190': { rol: 'indirilecek_kdv', ad: 'Devreden KDV', bakiyeTarafi: 'borc' },
  '191': { rol: 'indirilecek_kdv', ad: 'İndirilecek KDV', bakiyeTarafi: 'borc' },
  '391': { rol: 'hesaplanan_kdv', ad: 'Hesaplanan KDV', bakiyeTarafi: 'alacak' },

  // ── Ticari borçlar ────────────────────────────────────────────────────────
  '320': { rol: 'ticari_borc', ad: 'Satıcılar', bakiyeTarafi: 'alacak' },
  '321': { rol: 'ticari_borc', ad: 'Borç Senetleri', bakiyeTarafi: 'alacak' },
  '329': { rol: 'ticari_borc', ad: 'Diğer Ticari Borçlar', bakiyeTarafi: 'alacak' },
  '336': { rol: 'ticari_borc', ad: 'Diğer Çeşitli Borçlar', bakiyeTarafi: 'alacak' },
  '360': { rol: 'diger', ad: 'Ödenecek Vergi ve Fonlar', bakiyeTarafi: 'alacak' },

  // ── Özkaynaklar ───────────────────────────────────────────────────────────
  '500': { rol: 'ozkaynak', ad: 'Sermaye', bakiyeTarafi: 'alacak' },
  '501': { rol: 'ozkaynak', ad: 'Ödenmemiş Sermaye', bakiyeTarafi: 'borc' },
  '590': { rol: 'ozkaynak', ad: 'Dönem Net Kârı', bakiyeTarafi: 'alacak' },
  '591': { rol: 'ozkaynak', ad: 'Dönem Net Zararı', bakiyeTarafi: 'borc' },

  // ── Gelir tablosu ─────────────────────────────────────────────────────────
  '600': { rol: 'satis_geliri', ad: 'Yurtiçi Satışlar', bakiyeTarafi: 'alacak' },
  '601': { rol: 'satis_geliri', ad: 'Yurtdışı Satışlar', bakiyeTarafi: 'alacak' },
  '602': { rol: 'satis_geliri', ad: 'Diğer Gelirler', bakiyeTarafi: 'alacak' },
  // 61x gelir AZALTICIDIR: borç bakiye verir ve satıştan DÜŞÜLÜR.
  '610': { rol: 'satis_indirimi', ad: 'Satıştan İadeler', bakiyeTarafi: 'borc' },
  '611': { rol: 'satis_indirimi', ad: 'Satış İskontoları', bakiyeTarafi: 'borc' },
  '612': { rol: 'satis_indirimi', ad: 'Diğer İndirimler', bakiyeTarafi: 'borc' },
  '620': { rol: 'satilan_mal_maliyeti', ad: 'Satılan Mamuller Maliyeti', bakiyeTarafi: 'borc' },
  '621': { rol: 'satilan_mal_maliyeti', ad: 'Satılan Ticari Mallar Maliyeti', bakiyeTarafi: 'borc' },
  '622': { rol: 'satilan_mal_maliyeti', ad: 'Satılan Hizmet Maliyeti', bakiyeTarafi: 'borc' },
  '630': { rol: 'faaliyet_gideri', ad: 'Araştırma ve Geliştirme Giderleri', bakiyeTarafi: 'borc' },
  '631': { rol: 'faaliyet_gideri', ad: 'Pazarlama Satış ve Dağıtım Giderleri', bakiyeTarafi: 'borc' },
  '632': { rol: 'faaliyet_gideri', ad: 'Genel Yönetim Giderleri', bakiyeTarafi: 'borc' },
  '660': { rol: 'faaliyet_gideri', ad: 'Kısa Vadeli Borçlanma Giderleri', bakiyeTarafi: 'borc' },

  // ── Maliyet hesapları (7) ─────────────────────────────────────────────────
  '750': { rol: 'faaliyet_gideri', ad: 'Araştırma ve Geliştirme Giderleri', bakiyeTarafi: 'borc' },
  '760': { rol: 'faaliyet_gideri', ad: 'Pazarlama Satış ve Dağıtım Giderleri', bakiyeTarafi: 'borc' },
  '770': { rol: 'faaliyet_gideri', ad: 'Genel Yönetim Giderleri', bakiyeTarafi: 'borc' },
  '780': { rol: 'faaliyet_gideri', ad: 'Finansman Giderleri', bakiyeTarafi: 'borc' }
};

/**
 * Hesap kodunu çözümler. Tanınmayan/hesap kodu olmayan girdi `null` döner.
 *
 * `120.01.001`, `120-01-001`, `12001001` ve `120` aynı ana hesabı verir.
 * Kod BİLEREK katı doğrulanır: rastgele bir sayının (tutar, adet, yıl) hesap
 * kodu sanılması, mali özeti sessizce bozardı.
 */
export function hesabiCozumle(kod: string | null | undefined): HesapBilgisi | null {
  if (!kod) return null;
  const temiz = String(kod).trim();
  if (!temiz) return null;

  // Yalnızca rakam ve ayraç: "Kasa" ya da "ABC-120" hesap kodu değildir.
  if (!/^\d[\d._\-/]*$/.test(temiz)) return null;

  const rakamlar = temiz.replace(/[^\d]/g, '');
  if (rakamlar.length < 3) return null;

  const anaHesap = rakamlar.slice(0, 3);
  const sinif = SINIFLAR[anaHesap[0]];
  if (!sinif) return null;

  const tanim = ANA_HESAPLAR[anaHesap];
  return {
    anaHesap,
    sinif,
    rol: tanim?.rol ?? 'diger',
    ad: tanim?.ad ?? `${anaHesap} (tanımlı olmayan ana hesap)`,
    // Tanımsız hesapta sınıftan türetilir: varlık/gider borç, kaynak/gelir alacak.
    bakiyeTarafi: tanim?.bakiyeTarafi
      ?? (sinif === 'donen_varlik' || sinif === 'duran_varlik' || sinif === 'maliyet' ? 'borc' : 'alacak')
  };
}

export interface MaliOzetSatiri {
  hesapKodu: string;
  borc: number | null;
  alacak: number | null;
  /**
   * Belge/fis durum metni (`Taslak`, `Onayli`...). TASLAK SATIRLAR TOPLANMAZ.
   *
   * Kolon yoksa `null` gecilir ve hicbir satir elenmez -- mizan gibi durum
   * kolonu tasimayan dosyalarda davranis degismez.
   */
  durum?: string | null;
}

export interface MaliOzet {
  nakit: number;
  ticariAlacak: number;
  ticariBorc: number;
  stok: number;
  brutSatis: number;
  satisIndirimi: number;
  netSatis: number;
  satilanMalMaliyeti: number;
  brutKar: number;
  faaliyetGideri: number;
  indirilecekKdv: number;
  hesaplananKdv: number;
  /** Pozitif = ödenecek KDV, negatif = devreden KDV. */
  kdvPozisyonu: number;
  /** Borç ve alacak toplamları — mizan denkliği denetimi için. */
  toplamBorc: number;
  toplamAlacak: number;
  denk: boolean;
  taninanSatir: number;
  taninmayanSatir: number;
  /**
   * Alt kirilimi bulundugu icin TOPLAMA KATILMAYAN ara toplam satiri sayisi.
   * Sifirdan buyukse dosya hiyerarsik bir mizandir.
   */
  araToplamSatir: number;
  /** Taslak oldugu icin toplanmayan satir sayisi. */
  taslakSatir: number;
}

/**
 * Hesap kodu taşıyan satırlardan mali özet üretir. TARİH GEREKMEZ.
 *
 * İşaret yönü hesabın bakiye tarafından gelir: varlık/gider hesabında
 * `borç − alacak`, kaynak/gelir hesabında `alacak − borç`. Bu ayrım olmadan
 * toplamlar yön hatası üretirdi (ör. satış geliri eksi çıkardı).
 */
/**
 * TASLAK BELGE MUHASEBE KAYDI DEGILDIR.
 *
 * Logo'nun kendisi de boyle davranir; bu OLCULDU (2026-09-11): elle girilen
 * bir mahsup fisi `Taslak` durumundayken Genel Mizan "0 Kayit" donuyordu,
 * fis onaylandiktan sonra mizana girdi.
 *
 * RISK MIZANDA DEGIL, FIS LISTESINDE: mizan zaten yalnizca onayli fisleri
 * tasir. Ama kullanici "Muhasebe Fisleri" listesini disari aktarirsa o dosya
 * TASLAK fisleri de TUTARLARIYLA icerir (olculdu: `Durumu=Taslak`,
 * `Toplam Borc=12.000,00`). O dosya toplanirsa henuz kesinlesmemis, belki de
 * silinecek bir belge gercek ciro sayilir.
 *
 * TERS ISLEM BILEREK ELENMEZ. Once elenmesi dusunuldu, sonra muhasebe
 * mantigi gozden gecirildi: ters kayit, cift tarafli defterde KARSI
 * ISARETLI GERCEK bir kayittir. Asil fisle birlikte toplandiginda dogru
 * sekilde SIFIRLANIR; elenirse asil fis iptal edilmemis gorunur ve ciro
 * OLDUGUNDAN BUYUK cikar. Yani ters islemi atmak duzeltme degil, hata olurdu.
 */
const TASLAK_DURUMLARI = /^(taslak|draft|onaylanmamis|onay bekliyor|beklemede)$/;

function taslakMi(durum: string | null | undefined): boolean {
  if (!durum) return false;
  return TASLAK_DURUMLARI.test(normalizeLabel(String(durum)));
}

export function maliOzetCikar(satirlar: MaliOzetSatiri[]): MaliOzet | null {
  const toplam: Record<HesapRolu, number> = {
    nakit: 0, ticari_alacak: 0, ticari_borc: 0, stok: 0,
    indirilecek_kdv: 0, hesaplanan_kdv: 0, satis_geliri: 0, satis_indirimi: 0,
    satilan_mal_maliyeti: 0, faaliyet_gideri: 0, ozkaynak: 0, diger: 0
  };
  let toplamBorc = 0;
  let toplamAlacak = 0;
  let taninan = 0;
  let taninmayan = 0;
  let araToplam = 0;
  let taslak = 0;

  /**
   * ARA TOPLAM SATIRLARI TOPLANMAZ.
   *
   * Mizanlar ayni tutari birden cok kirilim seviyesinde TEKRAR EDER. Gercek
   * bir yayimlanmis mizanda olculdu (Turhal TSO, 2018, 424 satir):
   *
   *   100          KASA HESABI        2.041,14   <- ana hesap toplami
   *   100.00       Merkez TL Kasasi   2.041,14   <- alt kirilim toplami
   *   100.00.001   TL KASA HESABI     2.041,14   <- GERCEK kayit
   *
   * Hepsi toplandiginda kasa TAM 3 KATINA cikiyordu. Sinif/grup satirlari
   * (`1`, `10`) zaten uc hane sarti ile eleniyordu; asil sizinti uc haneden
   * UZUN kodlarin olusturdugu hiyerarsiydi.
   *
   * EN SINSI TARAFI: borc ve alacak ESIT SISTIGI icin mizan denkligi yine
   * `true` donuyor, yani sisme denetimden gecip fark edilmiyordu.
   *
   * KURAL: ayraclar atildiktan sonra bir kodun rakam dizisi, baska bir kodun
   * ONEKI ise o satir ara toplamdir. Duz (tek seviyeli) mizanlarda hicbir kod
   * digerinin oneki olmaz, yani davranis DEGISMEZ.
   */
  const rakamlari = (kod: string | null | undefined) => String(kod ?? '').replace(/[^\d]/g, '');
  const ustKodlar = new Set<string>();
  for (const satir of satirlar) {
    const kod = rakamlari(satir.hesapKodu);
    for (let uzunluk = 3; uzunluk < kod.length; uzunluk += 1) ustKodlar.add(kod.slice(0, uzunluk));
  }

  for (const satir of satirlar) {
    const hesap = hesabiCozumle(satir.hesapKodu);
    const borc = satir.borc ?? 0;
    const alacak = satir.alacak ?? 0;
    if (!hesap) {
      if (borc !== 0 || alacak !== 0) taninmayan += 1;
      continue;
    }
    if (ustKodlar.has(rakamlari(satir.hesapKodu))) {
      araToplam += 1;
      continue;
    }
    if (taslakMi(satir.durum)) {
      taslak += 1;
      continue;
    }
    taninan += 1;
    toplamBorc += borc;
    toplamAlacak += alacak;
    toplam[hesap.rol] += hesap.bakiyeTarafi === 'borc' ? borc - alacak : alacak - borc;
  }

  if (taninan === 0) return null;

  const netSatis = toplam.satis_geliri - toplam.satis_indirimi;
  const yuvarla = (v: number) => Math.round(v * 100) / 100;

  return {
    nakit: yuvarla(toplam.nakit),
    ticariAlacak: yuvarla(toplam.ticari_alacak),
    ticariBorc: yuvarla(toplam.ticari_borc),
    stok: yuvarla(toplam.stok),
    brutSatis: yuvarla(toplam.satis_geliri),
    satisIndirimi: yuvarla(toplam.satis_indirimi),
    netSatis: yuvarla(netSatis),
    satilanMalMaliyeti: yuvarla(toplam.satilan_mal_maliyeti),
    brutKar: yuvarla(netSatis - toplam.satilan_mal_maliyeti),
    faaliyetGideri: yuvarla(toplam.faaliyet_gideri),
    indirilecekKdv: yuvarla(toplam.indirilecek_kdv),
    hesaplananKdv: yuvarla(toplam.hesaplanan_kdv),
    kdvPozisyonu: yuvarla(toplam.hesaplanan_kdv - toplam.indirilecek_kdv),
    toplamBorc: yuvarla(toplamBorc),
    toplamAlacak: yuvarla(toplamAlacak),
    // 1 kuruş tolerans: yuvarlama farkını tolere eder, gerçek hatayı yakalar.
    denk: Math.abs(toplamBorc - toplamAlacak) < 0.01,
    taninanSatir: taninan,
    taninmayanSatir: taninmayan,
    araToplamSatir: araToplam,
    taslakSatir: taslak
  };
}
