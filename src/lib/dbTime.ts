/**
 * Veritabanından okunan zaman damgalarını KARŞILAŞTIRILABİLİR bir sayıya çevirir.
 *
 * Neden ayrı bir modül: sürücüler aynı kolonu farklı JavaScript türleriyle
 * döndürür. PostgreSQL `timestamptz` kolonunu `Date` nesnesi olarak, SQLite ise
 * `TEXT` olarak verir. Bu fark JavaScript tarafında sessiz bir hataya dönüşür:
 *
 *     new Date('2026-08-21T09:00:00Z') > '2026-08-21T08:00:00.000Z'  // false!
 *
 * `>` operatörü Date'i önce metne çevirir ("Fri Aug 21 2026 09:00:00 GMT+0000")
 * ve iki metni harf harf karşılaştırır; sonuç her zaman `false` olur. Yani
 * "süresi dolmuş mu" denetimi SQLite'ta doğru, PostgreSQL'de DAİMA yanlış
 * çalışır — ve üretim PostgreSQL kullanır.
 *
 * Bu yüzden zaman damgaları asla metin olarak karşılaştırılmaz; önce buradan
 * geçirilip epoch milisaniyeye çevrilir.
 */
export function databaseTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;

  // SQLite'ın CURRENT_TIMESTAMP çıktısı `YYYY-MM-DD HH:mm:ss` biçimindedir ve
  // UTC'dir; JavaScript ise saat dilimi taşımayan bu biçimi YEREL saat sayar.
  // Saat dilimi bilgisi içeren ISO değerlerine dokunulmaz.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
    ? `${value.replace(' ', 'T')}Z`
    : value;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Zaman damgası verilen ana göre gelecekte mi?
 *
 * Okunamayan ya da boş bir değer "gelecekte değil" sayılır: kilit/oturum
 * süresi çözülemiyorsa süresi dolmuş kabul etmek, süresiz geçerli saymaktan
 * güvenlidir.
 */
export function isAfter(value: unknown, referenceMs: number): boolean {
  const ms = databaseTimestampMs(value);
  return ms !== null && ms > referenceMs;
}

/**
 * Veritabanından okunan bir zaman damgasının JavaScript tarafındaki gerçek
 * türü. PostgreSQL `timestamptz` için `Date`, SQLite `TEXT` için `string`
 * döndürür; bu yüzden alanları `string` diye tiplemek derleyiciye yalan
 * söylemek olur ve metin karşılaştırmasına kapı açar.
 */
export type DatabaseTimestamp = string | Date | null;
