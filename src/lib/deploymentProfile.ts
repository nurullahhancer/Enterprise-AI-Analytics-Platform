/**
 * DAGITIM PROFILI — urunun hangi yuzle calistiginin TEK kaynagi.
 *
 * NEDEN VAR: ayni kod tabani iki farkli musteriye cikiyor.
 *
 *   `saas`       Genel B2B SaaS urunu. iyzico abonelik, paket satin alma,
 *                AI kredi satisi ve acik kayit ACIK.
 *   `enterprise` Kurum ici (on-premise) kurulum. Yukaridakilerin hicbiri yok:
 *                lisans sozlesmeyle gelir, kullanicilar kurumun kimlik
 *                saglayicisindan gelir, disariya odeme cagrisi yapilmaz.
 *
 * NEDEN AYRI DOSYA: bu karar bugun UC yerde birbirinden bagimsiz veriliyordu
 * (rota kayitlari, `ALLOW_PUBLIC_REGISTRATION`, arayuz menusu). Uc yerin biri
 * unutuldugunda kurumsal kurulumda odeme ekrani acik kaliyor. Tek kaynaga
 * baglandi; hem sunucu hem istemci ayni cevabi okur.
 *
 * NEDEN 404, 403 DEGIL: kapali profilde odeme uclari yok SAYILIR. 403 donmek
 * "burada bir odeme sistemi var ama sana kapali" demektir; kurumsal kurulumda
 * bu bilgi sizmamalidir ve saldiri yuzeyini gorunur kilar.
 *
 * GENEL URUN BOZULMAZ: varsayilan `saas`. Ortam degiskeni verilmediginde
 * bugunku davranis harfiyen aynidir.
 */

export type DeploymentProfile = 'saas' | 'enterprise';

/**
 * Profile bagli olarak acilip kapanan yetenekler.
 *
 * `billing`              iyzico abonelik, paket satin alma, AI kredi satisi.
 * `publicRegistration`   Davetsiz, disaridan hesap acma.
 * `ecommerceConnectors`  Trendyol/Shopify/WooCommerce gibi perakende
 *                        baglayicilarinin arayuzde onerilmesi.
 */
export interface ProfileFeatures {
  readonly billing: boolean;
  readonly publicRegistration: boolean;
  readonly ecommerceConnectors: boolean;
}

const PROFILES: Readonly<Record<DeploymentProfile, ProfileFeatures>> = Object.freeze({
  saas: Object.freeze({
    billing: true,
    publicRegistration: true,
    ecommerceConnectors: true
  }),
  enterprise: Object.freeze({
    billing: false,
    publicRegistration: false,
    ecommerceConnectors: false
  })
});

function readProfile(): DeploymentProfile {
  const raw = (process.env.DEPLOYMENT_PROFILE ?? '').trim().toLowerCase();
  if (raw === 'enterprise') return 'enterprise';
  if (raw === 'saas' || raw === '') return 'saas';
  // Bilinmeyen deger sessizce `saas`'a dusmez: yanlis yazilmis bir profil
  // adiyla kurumsal kurulum yapan biri, odeme uclari ACIK halde canliya
  // cikardi. Fail-closed davranis burada dogru olandir.
  throw new Error(
    `Unsafe configuration: DEPLOYMENT_PROFILE must be "saas" or "enterprise", received "${raw}"`
  );
}

/** Yururlukteki dagitim profili. Her cagride ortamdan okunur (test edilebilirlik). */
export function deploymentProfile(): DeploymentProfile {
  return readProfile();
}

/** Yururlukteki profilin yetenek kumesi. */
export function profileFeatures(): ProfileFeatures {
  return PROFILES[readProfile()];
}

export function isEnterpriseProfile(): boolean {
  return readProfile() === 'enterprise';
}

/**
 * Faturalama yuzeyi acik mi?
 *
 * DIKKAT: bu, iyzico'nun YAPILANDIRILMIS olup olmadigindan farklidir.
 * Yapilandirma eksikse `saas` profilinde de odeme calismaz; burasi yalnizca
 * yuzeyin urunde VAR OLUP OLMADIGINI soyler.
 */
export function isBillingEnabled(): boolean {
  return profileFeatures().billing;
}

/**
 * Acik kayit izni.
 *
 * Kurumsal profilde `ALLOW_PUBLIC_REGISTRATION=true` verilse BILE kapalidir;
 * ortam degiskeni profili ezemez. Bootstrap token'i ile ilk yonetici acma
 * yolu bundan etkilenmez (bkz. `src/server/routes/auth.ts`).
 */
export function isPublicRegistrationEnabled(): boolean {
  if (!profileFeatures().publicRegistration) return false;
  return process.env.ALLOW_PUBLIC_REGISTRATION === 'true';
}
