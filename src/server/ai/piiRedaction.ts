/**
 * Harici AI sağlayıcısına gönderilecek veri özetinden olası kişisel veri
 * (PII) içeren örnek değerleri ayıklar.
 *
 * Ölçüldü: `/api/chat` ucu, her kolonun en sık görülen değerlerini
 * (`topValues`) FİLTRESİZ biçimde sağlayıcıya gönderiyordu. Bir dosyada
 * "E-posta", "Telefon" veya "TCKN" gibi bir kolon varsa, gerçek e-posta
 * adresleri, telefon numaraları veya kimlik numaraları harici bir LLM
 * sağlayıcısına gidiyordu — kolonun VAR OLMASI ve istatistikleri (null
 * oranı, benzersiz değer sayısı, tip) analiz için gereklidir ve PII
 * DEĞİLDİR; yalnız kolonun ÖRNEK DEĞERLERİ kaldırılır.
 *
 * Tespit iki bağımsız kanıttan biriyle tetiklenir:
 * 1. Başlık adı (email/telefon/tckn/vkn/iban/adres/ad-soyad gibi).
 * 2. Değer imzası (`detectColumnSignatures`) — başlık farklı adlandırılmış
 *    olsa bile (ör. "İletişim") değerlerin kendisi e-posta/telefon/IBAN/
 *    TCKN/VKN biçimindeyse yine tespit edilir.
 */

import { detectColumnSignatures } from '../intelligence/valueSignatures';
import { normalizeLabel } from '../ml/parser';

const SENSITIVE_HEADER_PATTERN = /(^| )(email|e posta|eposta|mail|telefon|phone|gsm|cep|tckn|vkn|kimlik no|kimlik numarasi|iban|adres|address|kredi kart|credit card|sifre|password|token|api key|apikey|iletisim)( |$)/;
const NAME_HEADER_PATTERN = /^(ad|soyad|adi|soyadi|ad soyad|adsoyad|isim|full name|fullname|customer name|musteri adi|contact name|contact|first name|last name|firstname|lastname)$/;
const SENSITIVE_SIGNATURES = new Set(['email', 'phone_tr', 'iban', 'identity_number_tckn', 'tax_number_vkn']);

export interface RedactableColumn {
  name: string;
  topValues?: Array<{ value: string; count: number }>;
}

/** Bu kolonun örnek değerleri sağlayıcıya gönderilmemeli mi? */
export function isSensitiveColumn(column: RedactableColumn): boolean {
  const header = normalizeLabel(column.name).replace(/\s+/g, ' ');
  if (SENSITIVE_HEADER_PATTERN.test(header) || NAME_HEADER_PATTERN.test(header)) return true;

  const signatures = detectColumnSignatures({
    name: column.name,
    sampleValues: [],
    topValues: column.topValues ?? []
  });
  return signatures.some((match) => SENSITIVE_SIGNATURES.has(match.signature));
}

export interface RedactedTopValues {
  mostCommonValues: Array<{ value: string; count: number }>;
  mostCommonValuesRedacted: boolean;
}

/**
 * Bir kolonun `topValues`'unu, PII şüphesi varsa boşaltıp işaretler; yoksa
 * olduğu gibi döner. Sunucu tarafındaki tek doğrulama noktasıdır — provider
 * promptunu kuran kod bunu atlayarak ham değer gönderemez.
 */
export function redactColumnTopValues(column: RedactableColumn): RedactedTopValues {
  if (isSensitiveColumn(column)) {
    return { mostCommonValues: [], mostCommonValuesRedacted: true };
  }
  return { mostCommonValues: column.topValues ?? [], mostCommonValuesRedacted: false };
}
