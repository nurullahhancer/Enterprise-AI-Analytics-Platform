/**
 * VERI SETI ICERIGININ SAKLANIRKEN SIFRELENMESI (YAPILACAK P5).
 *
 * ── NE KORUR, NE KORUMAZ ────────────────────────────────────────────────────
 *
 * Bu abartilmamasi gereken bir onlemdir. Acikca:
 *
 *   KORUR:
 *     - Calinan/kopyalanan veritabani YEDEGI      → okunamaz
 *     - Calinan disk veya birim anlik goruntusu   → okunamaz
 *     - Sizan veritabani KIMLIGI (salt SQL erisimi, uygulama ortami yok)
 *                                                 → okunamaz
 *
 *   KORUMAZ:
 *     - Uygulama sunucusu ele gecirilirse         → anahtar orada, OKUNUR
 *     - Uygulama uzerinden SQL enjeksiyonu        → uygulama cozer, OKUNUR
 *     - Uygulamaya erisimi olan kotu niyetli calisan → OKUNUR
 *
 * Yani bu "PII artik guvende" demek DEGILDIR; yedek ve veritabani duzeyindeki
 * maruziyeti kapatir. Kiracılar arasi izolasyon hala RLS'in isidir, cikis
 * kontrolu hala `dataEgressPolicy`nin.
 *
 * ── GERIYE DONUK UYUMLULUK ──────────────────────────────────────────────────
 *
 * Mevcut satirlar DUZ METIN. Cozme fonksiyonu `enc:v1` onekini arar; onek
 * yoksa degeri OLDUGU GIBI dondurur. Boylece:
 *
 *   - Kurulum kesintisiz devam eder,
 *   - Eski satirlar okunmaya devam eder,
 *   - Yeni yazmalar sifreli olur,
 *   - `scripts/encrypt-datasets.ts` ile eski satirlar sonradan sifrelenebilir.
 *
 * ── SESSIZ BASARISIZLIK RISKI VE NASIL KAPATILDI ────────────────────────────
 *
 * Iki yonlu risk var:
 *
 *   1. Bir OKUMA noktasi atlanirsa → "enc:v1:..." metni CSV sanilir ve
 *      ayristirma hemen patlar. GURULTULU hata; sessizce yanlis sonuc uretmez.
 *
 *   2. Bir YAZMA noktasi atlanirsa → duz metin sessizce saklanir. TEHLIKELI
 *      olan budur. Bu yuzden `datasetEncryption.test.ts` icinde kaydetme
 *      yollarindan gecen icerigin veritabaninda duz metin OLMADIGI dogrulanir.
 *
 * ── ANAHTAR YOKKEN NE OLUR ──────────────────────────────────────────────────
 *
 * `enterprise` profilinde YAZMA REDDEDILIR: kurumsal bir kurulumun musteri
 * verisini sifresiz saklamasi kabul edilebilir bir varsayilan degildir.
 *
 * `saas` profilinde duz metin saklanir (bugunku davranis korunur) ama bu
 * SESSIZ DEGILDIR: acilista uyari loglanir. Aksi halde anahtar tanimlamayi
 * unutan bir kurulum, sifreli oldugunu SANARAK calisirdi.
 */

import { isEnterpriseProfile } from './deploymentProfile';
import { decryptConnectorConfig, encryptConnectorConfig, isConnectorEncryptionConfigured } from './secrets';
import logger from './logger';

/** `secrets.ts` ile ayni onek; cozme tarafi bunu arar. */
const ENCRYPTED_PREFIX = 'enc:v1';

/** Veri seti icerigi saklanirken sifreleniyor mu? */
export function isDatasetEncryptionConfigured(): boolean {
  return isConnectorEncryptionConfigured();
}

/** Bu deger sifreli mi? */
export function isEncryptedContent(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(`${ENCRYPTED_PREFIX}:`);
}

export class DatasetEncryptionError extends Error {
  readonly status = 500;
  readonly code = 'DATASET_ENCRYPTION_UNAVAILABLE';
}

/**
 * Saklanacak icerigi sifreler.
 *
 * Anahtar yoksa: kurumsal profilde HATA firlatir, saas profilinde icerigi
 * oldugu gibi dondurur (bkz. dosya basligi).
 */
export function encryptDatasetContent(plain: string): string {
  if (!isDatasetEncryptionConfigured()) {
    if (isEnterpriseProfile()) {
      throw new DatasetEncryptionError(
        'DATA_ENCRYPTION_KEY tanımlı olmadığı için veri seti şifrelenemedi. ' +
          'Kurumsal profilde şifresiz saklama kabul edilmez.'
      );
    }
    return plain;
  }
  // Zaten sifreliyse tekrar sifreleme: cift sifreleme cozme tarafini bozar.
  if (isEncryptedContent(plain)) return plain;
  return encryptConnectorConfig(plain);
}

/**
 * Saklanan icerigi cozer.
 *
 * Onek yoksa deger DUZ METINDIR (sifreleme oncesi yazilmis satir) ve oldugu
 * gibi doner. Bu, geriye donuk uyumlulugun tamamidir.
 */
export function decryptDatasetContent(stored: string | null | undefined): string {
  if (stored === null || stored === undefined) return '';
  if (!isEncryptedContent(stored)) return stored;
  return decryptConnectorConfig(stored);
}

let uyariVerildi = false;

/**
 * Acilista yapilandirma durumunu bildirir.
 *
 * Anahtarsiz calisan bir kurulumun bunu BILMESI gerekir; sessiz kalmak
 * "sifreli sanma" yanilsamasi uretir.
 */
export function reportDatasetEncryptionStatus(): void {
  if (uyariVerildi) return;
  uyariVerildi = true;
  if (isDatasetEncryptionConfigured()) {
    logger.info('Veri seti içerikleri saklanırken şifreleniyor (AES-256-GCM).');
    return;
  }
  logger.warn(
    'DATA_ENCRYPTION_KEY tanımlı değil: veri seti içerikleri veritabanında DÜZ METİN saklanıyor. ' +
      'Yedek veya veritabanı kopyası ele geçerse içerik okunabilir.'
  );
}
