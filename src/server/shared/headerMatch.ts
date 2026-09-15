/**
 * Kolon başlığını bir alan/sözlük listesine karşı puanlayan tek ortak motor.
 *
 * Başta yalnızca `intelligence/semanticMapper.ts` içinde yaşıyordu. Muhasebe
 * içe aktarma ekranının kolon eşlemesi ayrı, saf regex tabanlı bir motorla
 * (`accounting/mapping.ts`'teki `autoDetectMapping`) çalıştığı için kullanıcıya
 * hiçbir güven/kanıt sinyali göstermiyordu — dosya doğru okunsa bile arayüz
 * "çalışmıyormuş" hissi veriyordu. Bu dosya, iki alanın da AYNI puanlama
 * mantığını (tam eşleşme > kapsama > token örtüşmesi) kullanmasını sağlar;
 * `accounting/fieldConfidence.ts` bunu içe aktarma ekranının güven rozetleri
 * için kullanır, `intelligence/semanticMapper.ts` ise genel veri seti alan
 * eşlemesi için kullanmaya devam eder.
 */

import { normalizeLabel } from '../ml/parser';

const tokens = (value: string): string[] => normalizeLabel(value).split(' ').filter(Boolean);

const GENERIC_TOKENS = new Set([
  'amount', 'value', 'total', 'date', 'id', 'no', 'number', 'code', 'status', 'type', 'name', 'rate',
  'tutar', 'deger', 'toplam', 'tarih', 'kod', 'kodu', 'durum', 'durumu', 'tur', 'turu', 'adi', 'oran', 'orani'
]);

/**
 * Basliktaki para birimi / olcu ekleri. `Tutar (TL)` ile `Tutar` ayni seydir.
 *
 * Olculdu: gercek Turk Excel ihracatlarinda kolon adlari sik sik birim eki
 * tasir (`Genel Toplam (TL)`, `KDV (TL)`). `normalizeLabel` parantezi bosluga
 * cevirdigi icin baslik `genel toplam tl` oluyor ve TAM eslesme (0.87) yerine
 * "kapsama" eslesmesi (0.58) aliyordu — kabul barajinin altinda. 15 satici
 * profilinde bu tek basina 45 alani bos biraktiriyordu (%96.9 -> %65.4).
 *
 * Yalnizca para birimi kodlari ve sembolleri listelenir; `(KDV Dahil)` gibi
 * ANLAM tasiyan parantezler bozulmaz cunku iceriklerindeki kelimeler burada yok.
 */
const UNIT_TOKENS = new Set(['tl', 'try', 'usd', 'eur', 'gbp', 'chf', 'jpy', 'rub', 'azn']);


/**
 * KISALTMA SOZLUGU — sigorta/finans sistemlerinin kolon adlari.
 *
 * ── NEDEN GEREKLI ───────────────────────────────────────────────────────────
 *
 * Sigorta cekirdek sistemleri (ve onlardan alinan Excel/CSV ihracatlari) kolon
 * adlarini AGIR SEKILDE kisaltir. Gercekte karsilasilan bicimler:
 *
 *   POL_NO, PLC_NO, BRUT_PRM, MUALLAK_TUT, HSR_NO, DSY_NO, TNZ_TAR,
 *   SGRT_BEDELI, ODNN_TZMNT, TAHS_TUT, KOM_ORANI
 *
 * `normalizeLabel` bunlari "pol no", "brut prm" haline getirir ama sozlukteki
 * "police no", "brut prim" ile ESLESMEZ. Sonuc: gercek bir sirket dosyasinda
 * kolonlarin buyuk kismi bos kalir ve urun "calismiyormus" gibi gorunur.
 *
 * ── NEDEN AYRI BIR GECIS ────────────────────────────────────────────────────
 *
 * Genisletme `normalizeLabel` icine KONULMADI: o fonksiyon tum urun tarafindan
 * (48 tablo, onlarca dedektor) kullaniliyor ve "tar" → "tarih" gibi bir kural
 * baska alanlarda ("tarife") yanlis eslesme uretebilirdi.
 *
 * Bunun yerine genisletilmis bicim EK bir aday olarak denenir ve puani tam
 * eslesmenin ALTINDA tutulur: gercek bir tam eslesme her zaman kazanir,
 * genisletme yalnizca hicbir sey eslesmediginde devreye girer.
 *
 * ── TR ve EN AYRI TUTULUR ───────────────────────────────────────────────────
 *
 * Sozluk aliaslari Turkce agirlikli, Ingilizce varyantlari da var. Tek bir
 * karisik sozluk "clm" → "hasar" gibi diller arasi sicramalar uretirdi. Iki
 * ayri genisletme denenir.
 */
const TR_ABBREVIATIONS: Readonly<Record<string, string>> = Object.freeze({
  pol: 'police', plc: 'police', polc: 'police',
  prm: 'prim', prim: 'prim',
  tut: 'tutar', tutr: 'tutar',
  tar: 'tarih', trh: 'tarih',
  bas: 'baslangic', bsl: 'baslangic', bslngc: 'baslangic',
  bit: 'bitis', btk: 'bitis',
  hsr: 'hasar', dsy: 'dosya',
  tzmnt: 'tazminat', tzm: 'tazminat', tazm: 'tazminat',
  odnn: 'odenen', odn: 'odenen',
  mual: 'muallak', mlk: 'muallak',
  brt: 'brut', nt: 'net',
  sgrt: 'sigorta', sig: 'sigorta', sgt: 'sigorta',
  sgrtli: 'sigortali', sgtl: 'sigortali',
  brns: 'brans', brn: 'brans',
  tnz: 'tanzim',
  tahs: 'tahsilat', thsl: 'tahsilat',
  kom: 'komisyon', kms: 'komisyon',
  tem: 'teminat', tmn: 'teminat',
  bed: 'bedel', bdl: 'bedel',
  muaf: 'muafiyet',
  rzk: 'riziko',
  acnt: 'acente', acen: 'acente',
  mus: 'musteri', mst: 'musteri', mstr: 'musteri',
  zyl: 'zeyil',
  adr: 'adres', tel: 'telefon',
  kaz: 'kazanilmis',
  ihb: 'ihbar',
  kpns: 'kapanis', kpn: 'kapanis'
});

const EN_ABBREVIATIONS: Readonly<Record<string, string>> = Object.freeze({
  pol: 'policy', plcy: 'policy',
  clm: 'claim', clms: 'claims',
  prem: 'premium', prm: 'premium',
  amt: 'amount', amnt: 'amount',
  dt: 'date',
  num: 'number', nbr: 'number',
  ins: 'insured', insd: 'insured',
  os: 'outstanding', outst: 'outstanding',
  pd: 'paid',
  res: 'reserve', rsv: 'reserve',
  gwp: 'gross written premium',
  nwp: 'net written premium',
  gep: 'gross earned premium',
  nep: 'net earned premium',
  lob: 'line of business',
  si: 'sum insured',
  ded: 'deductible',
  comm: 'commission', cmsn: 'commission',
  eff: 'effective', exp: 'expiry',
  desc: 'description',
  cust: 'customer', cst: 'customer'
});

/**
 * Kisaltmalari genisletir. Sozlukte olmayan token DEGISMEDEN kalir.
 *
 * Yalnizca KISA token'lar (<= 6 karakter) genisletilir: uzun bir kelimenin
 * kisaltma olma ihtimali dusuktur ve gereksiz risk alinmaz.
 */
function expandAbbreviations(normalized: string, sozluk: Readonly<Record<string, string>>): string {
  let degisti = false;
  const genisletilmis = normalized
    .split(' ')
    .filter(Boolean)
    .map((token) => {
      if (token.length > 6) return token;
      const karsilik = sozluk[token];
      if (!karsilik) return token;
      degisti = true;
      return karsilik;
    })
    .join(' ');
  // Hicbir sey degismediyse ikinci bir gecis yapmanin anlami yok.
  return degisti ? genisletilmis : '';
}

/**
 * Baslığın SOZLUK ESLESTIRME bicimi: normalize hali + kisaltma acilimlari.
 *
 * Siniflandirici regex tabanli calisir ve `normalizeLabel` ciktisinda arama
 * yapar. Kisaltmali bir baslik ("BRUT_PRM") sozluk kaliplarina ("prim")
 * takilmaz ve veri seti hic siniflanamaz — sonra semantik esleme de devreye
 * girmez.
 *
 * Bu fonksiyon acilimlari EKLER, degistirmez: hem "brut prm" hem "brut prim"
 * ayni metinde bulunur, dolayisiyla mevcut eslesmelerin hicbiri kaybolmaz.
 */
/**
 * SINIFLANDIRICIYA GITMEYECEK acilimlar.
 *
 * Bunlar JENERIK token'lara acilir (`num` → `number`, `dt` → `date`) ve
 * ayirt edici degildir. `scoreHeaderEvidence` icinde zararsizdirlar cunku
 * orada `GENERIC_TOKENS` suzgeci var; ama siniflandirici HAM REGEX calistirir
 * ve boyle bir korumasi yoktur.
 *
 * Olculdu: `num` → `number` acilimi, Adult Census veri setindeki
 * `education-num` kolonunu IK sozlugune baglayip demografik bir dosyayi
 * "kurum ici IK verisi" olarak siniflandiriyordu.
 */
const GENERIC_EXPANSIONS = new Set(['num', 'nbr', 'dt', 'amt', 'desc', 'no', 'kod']);

export function headerVocabularyForm(name: string): string {
  const normalized = normalizeLabel(name);
  const ayirtEdici = (sozluk: Readonly<Record<string, string>>): Record<string, string> =>
    Object.fromEntries(
      Object.entries(sozluk).filter(([kisaltma]) => !GENERIC_EXPANSIONS.has(kisaltma))
    );

  const parcalar = [normalized];
  const tr = expandAbbreviations(normalized, ayirtEdici(TR_ABBREVIATIONS));
  if (tr) parcalar.push(tr);
  const en = expandAbbreviations(normalized, ayirtEdici(EN_ABBREVIATIONS));
  if (en && en !== tr) parcalar.push(en);
  return parcalar.join(' ');
}

/**
 * TURKCE IYELIK EKI NORMALIZASYONU.
 *
 * Turkce kolon adlari ekli ve eksiz bicimde serbestce karisir:
 *
 *   "Tarih" / "Tarihi",  "Durum" / "Durumu",  "Kod" / "Kodu",
 *   "Tutar" / "Tutari",  "Bedel" / "Bedeli",  "Oran" / "Orani"
 *
 * Sozluk aliaslari bir bicimi secmek zorunda ve digeri kaciyor. Olculdu:
 * kisaltma acilimi eklendikten sonra bile kalan 8 eslesmeyenin 6'si YALNIZCA
 * bu ekten kaynaklaniyordu ("baslangic tarih" ile "baslangic tarihi").
 *
 * Ek, KARSILASTIRMA icin her iki taraftan da dusurulur; hicbir bicim
 * kaybolmaz cunku ayni kural hem basliga hem aliasa uygulanir.
 *
 * Yalnizca >= 4 harfli token'larda ve yalnizca sondaki `i`/`u` icin calisir:
 * kisa kelimelerde son sesli genellikle kokun parcasidir.
 */
function stripPossessive(value: string): string {
  return value
    .split(' ')
    .filter(Boolean)
    .map((token) => (token.length >= 4 && /[iu]$/.test(token) ? token.slice(0, -1) : token))
    .join(' ');
}

export interface HeaderEvidence {
  score: number;
  evidence: string[];
}

/**
 * Bir kolon başlığını verilen sözlük/alias listesine karşı 0-1 arası puanlar.
 *
 * - Tam eşleşme (normalize edilmiş): 0.87
 * - Başlık, alias'ı bir alt dize olarak kapsıyorsa: 0.58
 * - Aksi hâlde anlamlı token örtüşmesi oranına göre 0.25-0.50
 *
 * `extraGenericTokens`: çağıranın kendi alan kümesinde AYIRT EDİCİ OLMAYAN,
 * ama ortak `GENERIC_TOKENS` listesinde bulunmayan ek kelimeler. Örneğin
 * muhasebe alanlarında "fatura"/"belge"/"evrak" hem "Fatura No" hem "Fatura
 * Tarihi" hem "Fatura Türü" başlıklarında geçer; bu ortak önek tek başına iki
 * token'lı bir alias'ı ("Fatura Türü") tamamen alakasız bir başlığa ("Fatura
 * No") bağlayabilir. Ölçüldü: bu ek olmadan "Belge türü" alanı "Fatura No"
 * kolonunu 0.50 puanla öneriyordu.
 */
export function scoreHeaderEvidence(header: string, aliases: string[], extraGenericTokens: string[] = []): HeaderEvidence {
  const genericTokens = extraGenericTokens.length > 0
    ? new Set([...GENERIC_TOKENS, ...extraGenericTokens])
    : GENERIC_TOKENS;
  const normalized = normalizeLabel(header);
  // Birim eki cikarilmis ikinci bicim; tam eslesme sansini yok etmesin diye
  // ASIL bicim once denenir.
  const withoutUnits = tokens(normalized).filter((token) => !UNIT_TOKENS.has(token)).join(' ');

  /**
   * Denenecek baslik bicimleri ve puan tavanlari.
   *
   * ASIL bicim once ve TAM puanla denenir; genisletilmis bicimler bir CIKARIM
   * oldugu icin tavanlari dusuktur. Boylece gercek bir tam eslesme her zaman
   * genisletmeye galip gelir.
   */
  const adaylar: { metin: string; cikarim: boolean }[] = [{ metin: normalized, cikarim: false }];
  const trGenis = expandAbbreviations(normalized, TR_ABBREVIATIONS);
  if (trGenis) adaylar.push({ metin: trGenis, cikarim: true });
  const enGenis = expandAbbreviations(normalized, EN_ABBREVIATIONS);
  if (enGenis && enGenis !== trGenis) adaylar.push({ metin: enGenis, cikarim: true });

  let best = 0;
  let matched = '';
  let bestCikarim = false;

  for (const aday of adaylar) {
    const adaySizUnits = tokens(aday.metin).filter((token) => !UNIT_TOKENS.has(token)).join(' ');
    const asilSizUnits = aday.metin === normalized ? withoutUnits : adaySizUnits;

    for (const rawAlias of aliases) {
      const alias = normalizeLabel(rawAlias);
      if (!alias) continue;
      const meaningfulAliasTokens = tokens(alias).filter((token) => !genericTokens.has(token));
      let score = 0;
      /**
       * Tam eslesme, iyelik eki DUSURULMUS bicimde de aranir. Ek her iki
       * tarafa da ayni sekilde uygulandigi icin bu bir tahmin degil, bicim
       * birlestirmesidir.
       */
      const ekSizAday = stripPossessive(aday.metin);
      const ekSizAlias = stripPossessive(alias);
      if (
        aday.metin === alias ||
        (asilSizUnits !== aday.metin && asilSizUnits === alias) ||
        ekSizAday === ekSizAlias ||
        stripPossessive(asilSizUnits) === ekSizAlias
      ) score = 0.87;
      else if (meaningfulAliasTokens.length > 0 && ` ${aday.metin} `.includes(` ${alias} `)) score = 0.58;
      else {
        const aliasTokens = meaningfulAliasTokens;
        const headerTokens = new Set(tokens(aday.metin).filter((token) => !genericTokens.has(token)));
        const overlap = aliasTokens.filter((token) => headerTokens.has(token)).length / Math.max(aliasTokens.length, headerTokens.size, 1);
        if (overlap >= 0.5) score = 0.25 + overlap * 0.25;
      }
      /**
       * GENISLETME SONRASI PUANLAMA.
       *
       * TAM eslesme, hangi normalizasyon yolundan gelirse gelsin gucludur:
       * "POL_NO" acilinca "police no" aliasina TAM esitse, eklenen tek cikarim
       * kuratorlu bir alan kisaltmasidir. Bu yuzden tam eslesme puani KIRPILMAZ
       * — aksi halde kisaltma kullanan her cekirdek sistem ihracatinda kritik
       * alanlar otomatik kabul esigini (0.97) gecemez ve kullanici 16 kolonu
       * tek tek onaylamak zorunda kalir.
       *
       * BULANIK eslesme ise ayri: cikarim uzerine bir de token ortusmesi
       * tahmini binerse guven dusuktur ve puan KIRPILIR.
       */
      if (aday.cikarim && score < 0.87) score = Math.min(score, 0.55);
      if (score > best) {
        best = score;
        matched = rawAlias;
        bestCikarim = aday.cikarim;
      }
    }
  }

  return {
    score: best,
    evidence: best > 0
      ? [
          bestCikarim
            ? `Başlık kısaltması açılarak "${matched}" sözlüğüyle eşleşti.`
            : `Başlık "${matched}" sözlüğüyle eşleşti.`
        ]
      : []
  };
}
