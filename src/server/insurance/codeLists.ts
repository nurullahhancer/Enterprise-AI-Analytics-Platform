/**
 * SIGORTA KOD LISTELERI — surumlu (YAPILACAK P3: "Kod listeleri surumlenir:
 * brans, hasar durumu, teminat, kanal, odeme turu vb.").
 *
 * ── KAPSAM: SEKTORUN TAMAMI, TEK SIRKET DEGIL ───────────────────────────────
 *
 * Bu listeler Turkiye sigorta sektorunun genelini hedefler:
 *   - Hayat disi (elementer) branslar
 *   - Hayat branslari
 *   - Bireysel emeklilik (BES) — ayri bir rejim, ayri alanlar
 *   - Zorunlu branslar (ZMSS, DASK, Yesil Kart, TARSIM...)
 *   - Reasurans / retakaful
 *   - Katilim (tekaful) esasli urunler
 *
 * Tek bir sirketin urun agacina gore daraltilmaz; genis tutulur ki her
 * sirketin dosyasi taninabilsin. Taninmayan bir brans SESSIZCE yanlis gruba
 * atanmaz, `other` olarak isaretlenir ve ham deger korunur.
 *
 * ── NEDEN SERBEST METIN YETMEZ ──────────────────────────────────────────────
 *
 * Ayni brans kaynak sistemlerde farkli yazilir: "Kasko", "KASKO",
 * "Kara Araclari", "Motor Own Damage", "MOD", "Oto Kasko". Kirilim analizi
 * ham metne bakarsa ayni brans 4 farkli satir olur ve hasar/prim orani her biri
 * icin ayri ayri, YANLIS hesaplanir. Normalizasyon bu yuzden kod listesindedir.
 */

/** Kod listesi surumu; degistiginde kayitli analizler yeniden degerlendirilir. */
export const INSURANCE_CODE_LIST_VERSION = 1;

/**
 * BRANS GRUBU — sektorun ust seviye ayrimi.
 *
 * `pension` (BES) teknik olarak sigorta DEGILDIR; ayri bir tasarruf/emeklilik
 * rejimidir ve prim yerine KATKI PAYI, hasar yerine BIRIKIM/IHTIRA tasir.
 * Ayni kovaya konursa "hasar/prim orani" gibi KPI'lar anlamsiz cikar — bu
 * yuzden ayri grup.
 */
export type InsuranceBranchGroup =
  | 'motor'
  | 'property'
  | 'marine'
  | 'engineering'
  | 'agriculture'
  | 'health'
  | 'accident'
  | 'liability'
  | 'financial_lines'
  | 'legal_assistance'
  | 'life'
  | 'pension'
  | 'reinsurance'
  | 'other';

export interface BranchDefinition {
  /** Kanonik kod; kirilimlarda ve KPI gruplamasinda bu kullanilir. */
  code: string;
  label: string;
  group: InsuranceBranchGroup;
  /** Zorunlu (kanunla dayatilan) brans mi? Yenileme davranisi farklidir. */
  compulsory?: boolean;
  /**
   * Normalizasyonda aranan yazimlar. Turkce/Ingilizce ve sektor kisaltmalari.
   * `normalizeBranch` bunlari kucuk harf + aksansiz karsilastirir.
   */
  aliases: string[];
}

/**
 * BRANS KAYIT DEFTERI.
 *
 * SIRA ONEMSIZDIR: `normalizeBranch` EN OZGUL (en uzun) takma adi secer, ilk
 * yazilani degil. Boylece "Tamamlayici Saglik" -> `HEALTH_COMPLEMENTARY`,
 * "Birikimli Hayat" -> `LIFE_SAVINGS` olur; listeye sonradan genel bir terim
 * eklendiginde eski eslesmeler sessizce bozulmaz.
 */
export const INSURANCE_BRANCHES: readonly BranchDefinition[] = Object.freeze([
  // ── Motor ────────────────────────────────────────────────────────────────
  {
    code: 'MOTOR_TPL',
    label: 'Zorunlu Trafik (ZMSS)',
    group: 'motor',
    compulsory: true,
    aliases: [
      'trafik', 'trafik sigortasi', 'zmss', 'zorunlu trafik', 'zorunlu mali sorumluluk',
      'kara araclari sorumluluk', 'motor tpl', 'mtpl', 'third party liability', 'motor third party liability'
    ]
  },
  {
    code: 'MOTOR_OWN_DAMAGE',
    label: 'Kasko',
    group: 'motor',
    aliases: ['kasko', 'oto kasko', 'kara araclari', 'motor own damage', 'own damage', 'mod', 'casco', 'motor hull']
  },
  {
    code: 'MOTOR_GREEN_CARD',
    label: 'Yeşil Kart',
    group: 'motor',
    compulsory: true,
    aliases: ['yesil kart', 'green card', 'yesilkart']
  },
  {
    code: 'MOTOR_SEAT_ACCIDENT',
    label: 'Zorunlu Koltuk Ferdi Kaza',
    group: 'motor',
    compulsory: true,
    aliases: ['zorunlu koltuk', 'koltuk ferdi kaza', 'zorunlu koltuk ferdi kaza', 'seat accident']
  },

  // ── Yangin / mulk ────────────────────────────────────────────────────────
  {
    code: 'PROPERTY_DASK',
    label: 'DASK (Zorunlu Deprem)',
    group: 'property',
    compulsory: true,
    aliases: ['dask', 'zorunlu deprem', 'zorunlu deprem sigortasi', 'tcip', 'compulsory earthquake']
  },
  {
    code: 'PROPERTY_FIRE',
    label: 'Yangın ve Doğal Afetler',
    group: 'property',
    aliases: ['yangin', 'yangin ve dogal afetler', 'fire', 'fire and natural disasters', 'property', 'konut', 'konut paket', 'isyeri', 'isyeri paket', 'ticari paket', 'homeowner', 'householder']
  },
  {
    code: 'PROPERTY_BUSINESS_INTERRUPTION',
    label: 'Kâr Kaybı',
    group: 'property',
    aliases: ['kar kaybi', 'business interruption', 'bi', 'kazanc kaybi']
  },

  // ── Nakliyat ─────────────────────────────────────────────────────────────
  {
    code: 'MARINE_CARGO',
    label: 'Nakliyat (Emtia)',
    group: 'marine',
    aliases: ['nakliyat', 'emtia', 'emtea', 'cargo', 'marine cargo', 'tasima']
  },
  {
    code: 'MARINE_HULL',
    label: 'Tekne',
    group: 'marine',
    aliases: ['tekne', 'su araclari', 'marine hull', 'hull', 'yat']
  },
  {
    code: 'AVIATION',
    label: 'Hava Araçları',
    group: 'marine',
    aliases: ['hava araclari', 'aviation', 'ucak', 'aircraft']
  },

  // ── Muhendislik ──────────────────────────────────────────────────────────
  {
    code: 'ENGINEERING_CAR_EAR',
    label: 'İnşaat/Montaj All Risk',
    group: 'engineering',
    aliases: ['insaat all risk', 'montaj all risk', 'car', 'ear', 'inşaat', 'insaat', 'montaj', 'construction all risk', 'erection all risk']
  },
  {
    code: 'ENGINEERING_MACHINERY',
    label: 'Makine Kırılması',
    group: 'engineering',
    aliases: ['makine kirilmasi', 'machinery breakdown', 'makina kirilmasi']
  },
  {
    code: 'ENGINEERING_ELECTRONIC',
    label: 'Elektronik Cihaz',
    group: 'engineering',
    aliases: ['elektronik cihaz', 'electronic equipment', 'elektronik esya']
  },

  // ── Tarim ────────────────────────────────────────────────────────────────
  {
    code: 'AGRICULTURE_TARSIM',
    label: 'Tarım Sigortaları (TARSİM)',
    group: 'agriculture',
    compulsory: true,
    aliases: ['tarsim', 'tarim', 'tarim sigortasi', 'bitkisel urun', 'hayvan hayat', 'sera', 'kumes', 'su urunleri', 'agriculture', 'crop']
  },

  // ── Saglik ───────────────────────────────────────────────────────────────
  {
    code: 'HEALTH_PRIVATE',
    label: 'Özel Sağlık',
    group: 'health',
    aliases: ['saglik', 'ozel saglik', 'health', 'private health', 'medical']
  },
  {
    code: 'HEALTH_COMPLEMENTARY',
    label: 'Tamamlayıcı Sağlık',
    group: 'health',
    aliases: ['tamamlayici saglik', 'tss', 'complementary health', 'tamamlayici']
  },
  {
    code: 'HEALTH_TRAVEL',
    label: 'Seyahat Sağlık',
    group: 'health',
    aliases: ['seyahat saglik', 'seyahat', 'travel health', 'travel insurance']
  },

  // ── Kaza ─────────────────────────────────────────────────────────────────
  {
    code: 'PERSONAL_ACCIDENT',
    label: 'Ferdi Kaza',
    group: 'accident',
    aliases: ['ferdi kaza', 'personal accident', 'fk', 'kaza']
  },

  // ── Sorumluluk ───────────────────────────────────────────────────────────
  {
    code: 'LIABILITY_GENERAL',
    label: 'Genel Sorumluluk',
    group: 'liability',
    aliases: ['genel sorumluluk', 'general liability', 'sorumluluk', 'ucuncu sahis mali sorumluluk']
  },
  {
    code: 'LIABILITY_EMPLOYER',
    label: 'İşveren Sorumluluk',
    group: 'liability',
    aliases: ['isveren sorumluluk', 'employer liability', 'isveren mali sorumluluk']
  },
  {
    code: 'LIABILITY_PROFESSIONAL',
    label: 'Mesleki Sorumluluk',
    group: 'liability',
    aliases: ['mesleki sorumluluk', 'professional indemnity', 'tibbi kotu uygulama', 'hekim sorumluluk', 'malpractice']
  },
  {
    code: 'LIABILITY_PRODUCT',
    label: 'Ürün Sorumluluk',
    group: 'liability',
    aliases: ['urun sorumluluk', 'product liability']
  },

  // ── Finansal ─────────────────────────────────────────────────────────────
  {
    code: 'CREDIT',
    label: 'Kredi',
    group: 'financial_lines',
    aliases: ['kredi', 'credit', 'ticari alacak', 'trade credit']
  },
  {
    code: 'SURETY',
    label: 'Kefalet',
    group: 'financial_lines',
    aliases: ['kefalet', 'surety', 'bond']
  },
  {
    code: 'FIDELITY',
    label: 'Emniyeti Suistimal',
    group: 'financial_lines',
    aliases: ['emniyeti suistimal', 'fidelity', 'guven suistimali']
  },
  {
    code: 'FINANCIAL_LOSS',
    label: 'Finansal Kayıplar',
    group: 'financial_lines',
    aliases: ['finansal kayiplar', 'financial loss', 'finansal kayip']
  },
  {
    code: 'CYBER',
    label: 'Siber Risk',
    group: 'financial_lines',
    aliases: ['siber', 'siber risk', 'cyber', 'cyber risk']
  },

  // ── Hukuksal koruma / asistans ───────────────────────────────────────────
  {
    code: 'LEGAL_PROTECTION',
    label: 'Hukuksal Koruma',
    group: 'legal_assistance',
    aliases: ['hukuksal koruma', 'legal protection', 'hukuki koruma']
  },
  {
    code: 'ASSISTANCE',
    label: 'Asistans/Destek',
    group: 'legal_assistance',
    aliases: ['asistans', 'destek', 'assistance']
  },

  // ── Hayat ────────────────────────────────────────────────────────────────
  {
    code: 'LIFE_TERM',
    label: 'Hayat (Risk/Vefat)',
    group: 'life',
    aliases: ['hayat', 'risk hayat', 'vefat', 'term life', 'life', 'yasam', 'kredi hayat', 'borc koruma']
  },
  {
    code: 'LIFE_SAVINGS',
    label: 'Birikimli Hayat',
    group: 'life',
    aliases: ['birikimli hayat', 'karma hayat', 'endowment', 'savings life', 'birikimli']
  },
  {
    code: 'LIFE_ANNUITY',
    label: 'İrat/Annüite',
    group: 'life',
    aliases: ['irat', 'annuite', 'annuity']
  },

  // ── Bireysel emeklilik ───────────────────────────────────────────────────
  {
    code: 'PENSION_BES',
    label: 'Bireysel Emeklilik (BES)',
    group: 'pension',
    aliases: ['bes', 'bireysel emeklilik', 'emeklilik', 'pension', 'individual pension', 'ots', 'otomatik katilim']
  },

  // ── Reasurans ────────────────────────────────────────────────────────────
  {
    code: 'REINSURANCE_TREATY',
    label: 'Reasürans (Treaty)',
    group: 'reinsurance',
    aliases: ['reasurans', 'treaty', 'reinsurance treaty', 'trete']
  },
  {
    code: 'REINSURANCE_FACULTATIVE',
    label: 'Reasürans (Fakültatif)',
    group: 'reinsurance',
    aliases: ['fakultatif', 'facultative', 'ihtiyari reasurans']
  },
  {
    code: 'RETAKAFUL',
    label: 'Retekafül',
    group: 'reinsurance',
    aliases: ['retakaful', 'retekaful', 'retekafül', 'katilim reasurans']
  }
]);

/**
 * Turkce aksanlari sadelestirir; kod listesi karsilastirmasi icin.
 *
 * DUZELTME ISARETI (â, î, û) DA SADELESTIRILIR.
 *
 * OLCULDU: "Kâr Kaybı" tanınmıyordu. `â` harfi listede yoktu, `[^a-z0-9]`
 * suzgecine takilip BOSLUGA donusuyor ve arama metni "k r kaybi" oluyordu —
 * hicbir takma adla eslesmiyordu. Duzeltme isareti Turkce sigorta ve muhasebe
 * belgelerinde yaygindir ("kâr payı", "kâr kaybı", "hâsılat"); yalnizca bu
 * teste ozgu bir durum degildir.
 */
function sadelestir(value: string): string {
  return String(value ?? '')
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[âä]/g, 'a')
    .replace(/[îï]/g, 'i')
    .replace(/[ûù]/g, 'u')
    .replace(/[éèê]/g, 'e')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * EN OZGUL TAKMA AD KAZANIR.
 *
 * OLCULDU: siraya dayali eslesmede "Tamamlayici Saglik" once `HEALTH_PRIVATE`
 * ile eslesiyordu, cunku o tanimin `saglik` takma adi kelime sinirinda
 * tutuyordu. Ayni sekilde "Birikimli Hayat" -> `LIFE_TERM`, "Yeniden Acildi"
 * -> `notified`. Tanim sirasini elle ayarlamak kirilgandir: listeye yeni bir
 * genel terim eklendiginde sessizce geri gelir.
 *
 * Cozum yapisaldir: butun takma adlar UZUNLUGA gore siralanir ve en uzun
 * (yani en ozgul) eslesme kazanir. "tamamlayici saglik" (18) > "saglik" (6).
 */
interface AliasEntry<T> {
  alias: string;
  value: T;
}

function aliasIndeksi<T>(items: readonly T[], aliasesOf: (item: T) => readonly string[]): AliasEntry<T>[] {
  const liste: AliasEntry<T>[] = [];
  for (const item of items) {
    for (const alias of aliasesOf(item)) {
      const normal = sadelestir(alias);
      if (normal) liste.push({ alias: normal, value: item });
    }
  }
  return liste.sort((a, b) => b.alias.length - a.alias.length || a.alias.localeCompare(b.alias));
}

function enOzgulEslesme<T>(arama: string, indeks: readonly AliasEntry<T>[]): AliasEntry<T> | null {
  for (const giris of indeks) {
    if (arama === giris.alias) return giris;
    // Takma adlar `sadelestir` sonrasi yalnizca [a-z0-9 ] icerir; yine de
    // duzenli ifade ozel karakterleri kacilir ki liste genisletildiginde
    // beklenmedik bir karakter kaliba donusmesin.
    const kacisli = giris.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^| )${kacisli}( |$)`).test(arama)) return giris;
  }
  return null;
}

const BRANCH_ALIAS_INDEX = aliasIndeksi(INSURANCE_BRANCHES, (item) => item.aliases);

export interface BranchResolution {
  /** Kanonik kod; tanınmadıysa `null`. */
  code: string | null;
  label: string;
  group: InsuranceBranchGroup;
  compulsory: boolean;
  /** Kaynaktaki HAM deger; hicbir zaman kaybedilmez. */
  raw: string;
  /** Kod listesinde bulunamadi mi? */
  unmapped: boolean;
}

/**
 * Ham brans metnini kanonik koda cevirir.
 *
 * TANINMAYAN DEGER UYDURULMAZ: `code = null`, `group = 'other'` doner ve
 * `unmapped = true` isaretlenir. Kirilim analizinde bu satirlar "Sınıflanmamış"
 * olarak GORUNUR; sessizce en yakin bransa atanmaz — yanlis bransa atanmis bir
 * hasar/prim orani, hic hesaplanmamis olandan daha zararlidir.
 */
export function normalizeBranch(raw: string): BranchResolution {
  const ham = String(raw ?? '').trim();
  const arama = sadelestir(ham);
  if (!arama) {
    return { code: null, label: 'Belirtilmemiş', group: 'other', compulsory: false, raw: ham, unmapped: true };
  }

  const eslesme = enOzgulEslesme(arama, BRANCH_ALIAS_INDEX);
  if (eslesme) {
    const tanim = eslesme.value;
    return {
      code: tanim.code,
      label: tanim.label,
      group: tanim.group,
      compulsory: Boolean(tanim.compulsory),
      raw: ham,
      unmapped: false
    };
  }
  return { code: null, label: ham || 'Sınıflanmamış', group: 'other', compulsory: false, raw: ham, unmapped: true };
}

/**
 * HASAR DURUMU kod listesi.
 *
 * Kaynak sistemler farkli yazar ("Odendi", "ODENDI", "Paid", "Kapandi").
 * Kanonik durum, "acik dosya" ile "kapanmis dosya" ayrimini gerektiren her
 * KPI'in (kapanis suresi, muallak yeterliligi) temelidir.
 */
export type CanonicalClaimStatus =
  | 'notified'
  | 'under_review'
  | 'approved'
  | 'paid'
  | 'rejected'
  | 'closed'
  | 'reopened'
  | 'unknown';

const CLAIM_STATUS_ALIASES: ReadonlyArray<[CanonicalClaimStatus, string[]]> = Object.freeze([
  ['notified', ['ihbar', 'ihbar edildi', 'yeni', 'acildi', 'notified', 'reported', 'open', 'acik']],
  ['under_review', ['incelemede', 'inceleme', 'degerlendirmede', 'eksper atandi', 'under review', 'in progress', 'pending', 'beklemede']],
  ['approved', ['onaylandi', 'kabul', 'kabul edildi', 'approved', 'accepted']],
  ['paid', ['odendi', 'odeme yapildi', 'tazmin edildi', 'paid', 'settled']],
  ['rejected', ['reddedildi', 'ret', 'red', 'kabul edilmedi', 'rejected', 'denied', 'declined']],
  ['closed', ['kapandi', 'kapali', 'kapatildi', 'closed', 'finalized', 'sonuclandi']],
  ['reopened', ['yeniden acildi', 'tekrar acildi', 'reopened', 'reopen']]
]);

const CLAIM_STATUS_INDEX = aliasIndeksi(CLAIM_STATUS_ALIASES, ([, aliases]) => aliases);

export function normalizeClaimStatus(raw: string): { status: CanonicalClaimStatus; raw: string } {
  const ham = String(raw ?? '').trim();
  const arama = sadelestir(ham);
  if (!arama) return { status: 'unknown', raw: ham };
  const eslesme = enOzgulEslesme(arama, CLAIM_STATUS_INDEX);
  return { status: eslesme ? eslesme.value[0] : 'unknown', raw: ham };
}

/** Kapanmis sayilan durumlar; kapanis suresi ve muallak yeterliligi bunlara bakar. */
export const CLOSED_CLAIM_STATUSES: ReadonlySet<CanonicalClaimStatus> = new Set(['paid', 'rejected', 'closed']);

/** DAGITIM KANALI kod listesi (YAPILACAK §2: acente %68, banka %17, broker %5...). */
export type CanonicalChannel = 'agency' | 'bank' | 'broker' | 'direct' | 'digital' | 'corporate' | 'other';

const CHANNEL_ALIASES: ReadonlyArray<[CanonicalChannel, string[]]> = Object.freeze([
  ['agency', ['acente', 'acenta', 'tali acente', 'agency', 'agent']],
  ['bank', ['banka', 'bankasurans', 'bancassurance', 'bank', 'sube', 'branch']],
  ['broker', ['broker', 'brokerlik', 'aracilik']],
  ['direct', ['direkt', 'direct', 'merkez', 'head office', 'genel mudurluk']],
  ['digital', ['dijital', 'online', 'internet', 'web', 'mobil', 'digital', 'e ticaret']],
  ['corporate', ['kurumsal', 'corporate', 'grup', 'group']]
]);

const CHANNEL_INDEX = aliasIndeksi(CHANNEL_ALIASES, ([, aliases]) => aliases);

export function normalizeChannel(raw: string): { channel: CanonicalChannel; raw: string } {
  const ham = String(raw ?? '').trim();
  const arama = sadelestir(ham);
  if (!arama) return { channel: 'other', raw: ham };
  const eslesme = enOzgulEslesme(arama, CHANNEL_INDEX);
  return { channel: eslesme ? eslesme.value[0] : 'other', raw: ham };
}

/**
 * SEKTOR VERI KAYNAKLARI — kaynak referansi tasiyan kolonlarin tanimlanmasi.
 *
 * Turkiye'de sigorta verisinin buyuk bolumu bu merkezlerden dogrular:
 *   SBM      Sigorta Bilgi ve Gozetim Merkezi (cati)
 *   TRAMER   Trafik sigortasi bilgi merkezi
 *   HAYMER   Hayat sigortasi bilgi merkezi
 *   SAGMER   Saglik sigortasi bilgi merkezi
 *   HATMER   Hasar takip
 *   KAZAMER  Ferdi kaza
 *   TARSIM   Tarim sigortalari havuzu
 *   DASK     Dogal Afet Sigortalari Kurumu
 *
 * Bir dosyada bu referanslarin bulunmasi, verinin RESMI havuzla dogrulanmis
 * oldugunu gosterir ve fraud analizinde carpraz kontrol icin degerlidir
 * (YAPILACAK ilk degerlendirme, oneri (a)).
 */
export const SECTOR_DATA_SOURCES = Object.freeze([
  'SBM', 'TRAMER', 'HAYMER', 'SAGMER', 'HATMER', 'KAZAMER', 'TARSIM', 'DASK', 'SEDDK'
] as const);

export type SectorDataSource = (typeof SECTOR_DATA_SOURCES)[number];
