/**
 * KIMLIK TOKENLESTIRME (KVKK).
 *
 * ── DUZ HASH ANONIMLESTIRME DEGILDIR ────────────────────────────────────────
 *
 * TCKN'nin SHA-256'sini almak kimligi GIZLEMEZ. Arama uzayi 11 haneli sayilarla
 * sinirlidir ve gecerlilik algoritmasiyla daha da daralir; siradan bir makine
 * tum uzayi saniyeler icinde tarayip hash'i geri cozer. VKN icin durum daha da
 * kotudur (10 hane).
 *
 * Bu yuzden tokenlestirme ANAHTARLI olmak zorundadir (HMAC). Anahtar
 * bilinmeden token geri cozulemez.
 *
 * ── KIRACIYA OZEL ANAHTAR ───────────────────────────────────────────────────
 *
 * Anahtar `DATA_ENCRYPTION_KEY`'den HKDF ile, `organizationId` bilgi alani
 * olarak kullanilarak turetilir. Sonuc: AYNI TCKN iki farkli kiracıda FARKLI
 * token uretir. Boylece iki musteri veritabani yan yana konsa bile ortak kisi
 * ESLESTIRILEMEZ. Kiracı icinde ise ayni kisi tutarli sekilde eslesir — ki
 * musteri bazli hasar gecmisi analizi bunu gerektirir.
 *
 * ── ANAHTAR YOKSA KIMLIK YAZILMAZ ───────────────────────────────────────────
 *
 * `DATA_ENCRYPTION_KEY` tanimli degilse fonksiyon `null` doner ve cagiran taraf
 * kimlik ALANINI HIC YAZMAZ. Anahtarsiz duz hash yazmak, yukaridaki sebeple,
 * acik metin yazmakla neredeyse esdegerdir; "en azindan hash'lenmis" yanilsamasi
 * uretmek daha tehlikelidir cunku sonraki gelistirici onu guvenli sanir.
 *
 * ── ANAHTAR DONDURULURSE ────────────────────────────────────────────────────
 *
 * `DATA_ENCRYPTION_KEY` degisirse tum tokenler degisir ve eski kayitlarla
 * ESLESMEZ. Bu bilincli bir tercihtir: alternatif, anahtari veritabaninda
 * saklamak olurdu ve o zaman veritabanini ele geciren taraf anahtari da ele
 * gecirirdi. Dondurme yapilacaksa kimlik alanlarinin yeniden uretilmesi gerekir.
 */

import crypto from 'node:crypto';

/** Kimlik turu. `other` pasaport, yabanci kimlik vb. icin. */
export type IdentityKind = 'tckn' | 'vkn' | 'other';

export interface IdentityToken {
  token: string;
  kind: IdentityKind;
}

/** HKDF'in sabit tuzu; gizli degildir, alan ayrimi icin vardir. */
const HKDF_SALT = 'enterprise-ai:insurance-identity:v1';

function anaAnahtar(): Buffer | null {
  const value = process.env.DATA_ENCRYPTION_KEY?.trim();
  if (!value) return null;
  if (/^[a-f0-9]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  try {
    const decoded = Buffer.from(value, 'base64');
    return decoded.length === 32 ? decoded : null;
  } catch {
    return null;
  }
}

/** Tokenlestirme yapilandirilmis mi? Besleme bunu kontrol eder. */
export function isIdentityTokenizationConfigured(): boolean {
  return anaAnahtar() !== null;
}

/**
 * Kiracıya ozel HMAC anahtari turetir.
 *
 * `info` alanina kiracı kimligi girer; HKDF farkli `info` icin farkli anahtar
 * uretir ve bu, kiracılar arasi token eslesmesini imkansiz kilar.
 */
function kiraciAnahtari(organizationId: string): Buffer | null {
  const ana = anaAnahtar();
  if (!ana) return null;
  const turetilmis = crypto.hkdfSync(
    'sha256',
    ana,
    Buffer.from(HKDF_SALT, 'utf8'),
    Buffer.from(`org:${organizationId}`, 'utf8'),
    32
  );
  return Buffer.from(turetilmis);
}

/**
 * Kimligi normallestirir: yalnizca rakamlar.
 *
 * "123 456 789 01", "123.456.789.01" ve "12345678901" AYNI kisidir; normalizasyon
 * olmadan uc ayri token uretir ve musteri bazli analiz coker.
 */
function normallestir(ham: string): string {
  return ham.replace(/\D/g, '');
}

/**
 * TCKN algoritmik gecerlilik kontrolu.
 *
 * Yalnizca TUR ayrimi icin kullanilir, kayit REDDETMEK icin degil: gecersiz
 * gorunen bir numara yabanci kimlik ya da eski kayit olabilir ve veriyi
 * dislamak, analizden gercek policeleri silmek olurdu.
 */
function tcknGecerliMi(hane: string): boolean {
  if (!/^[1-9][0-9]{10}$/.test(hane)) return false;
  const rakam = hane.split('').map(Number);
  const tek = rakam[0] + rakam[2] + rakam[4] + rakam[6] + rakam[8];
  const cift = rakam[1] + rakam[3] + rakam[5] + rakam[7];
  const onuncu = (tek * 7 - cift) % 10;
  if (onuncu !== rakam[9]) return false;
  const ilkOn = rakam.slice(0, 10).reduce((toplam, deger) => toplam + deger, 0);
  return ilkOn % 10 === rakam[10];
}

function turBelirle(hane: string): IdentityKind {
  if (hane.length === 11) return tcknGecerliMi(hane) ? 'tckn' : 'other';
  if (hane.length === 10) return 'vkn';
  return 'other';
}

/**
 * Kimligi geri cozulemez bir tokene cevirir.
 *
 * `null` doner:
 *   - `DATA_ENCRYPTION_KEY` yapilandirilmamissa (anahtarsiz hash yazilmaz),
 *   - ham deger bos ya da rakam icermiyorsa.
 *
 * Cagiran taraf `null` gorunce kimlik alanini BOS birakmalidir; ham degeri
 * yazmamalidir.
 */
export function tokenizeIdentity(organizationId: string, ham: string | null | undefined): IdentityToken | null {
  const metin = String(ham ?? '').trim();
  if (!metin) return null;
  const hane = normallestir(metin);
  if (!hane) return null;

  const anahtar = kiraciAnahtari(organizationId);
  if (!anahtar) return null;

  const token = crypto.createHmac('sha256', anahtar).update(hane, 'utf8').digest('hex');
  return { token, kind: turBelirle(hane) };
}

/**
 * Serbest metinli tanimlayicilari (plaka, sasi) tokenlestirir.
 *
 * Rakam zorunlulugu YOKTUR; plaka harf icerir. Normalizasyon bosluk ve
 * noktalama temizler, buyuk harfe cevirir: "34 ABC 123" ile "34ABC123" ayni
 * araci gosterir.
 */
export function tokenizeIdentifier(organizationId: string, ham: string | null | undefined): string | null {
  const metin = String(ham ?? '').trim();
  if (!metin) return null;
  const normal = metin.toLocaleUpperCase('tr-TR').replace(/[^A-Z0-9ÇĞİÖŞÜ]/g, '');
  if (!normal) return null;

  const anahtar = kiraciAnahtari(organizationId);
  if (!anahtar) return null;

  return crypto.createHmac('sha256', anahtar).update(normal, 'utf8').digest('hex');
}
