/**
 * Tek merkezi para gösterim sözleşmesi (MoneyDisplayContract).
 *
 * Kural: para birimi kaynakta bilinmiyorsa (kolon yok, ya da karışık para
 * birimi ve kur bilinmiyor) hiçbir sembol veya kod uydurulmaz — sayı çıplak
 * gösterilir. Bu dosyadan önce aynı hata (tutarın önüne kayıtsızca ₺ koymak)
 * dashboard genel widget'larında, İK maaş tablosunda ve finans/satış
 * motorlarında BAĞIMSIZ olarak üç kez ortaya çıkmıştı — her biri ayrı ayrı
 * düzeltiliyordu. Tek kaynak, aynı hatanın dördüncü bir yerde tekrarlanmasını
 * engeller.
 */

const DASH = '—';

/**
 * Panodaki büyük başlık sayıları için (KPI/tahmin/anomali/top-N). Tam sayıya
 * yuvarlanır — bu bir özet rakamıdır, muhasebe kalemlerinin kuruşu değil.
 */
export function formatMoney(value: number, currency?: string | null): string {
  if (!currency) return value.toLocaleString('tr-TR');
  try {
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency, maximumFractionDigits: 0 }).format(value);
  } catch {
    // Tanınmayan/geçersiz ISO kodu: sembol uydurmak yerine kodun kendisi yazılır.
    return `${value.toLocaleString('tr-TR')} ${currency}`;
  }
}

/**
 * Finans/satış/İK gibi ayrıntılı tablolarda tek bir tutar için. `null`/
 * `undefined`/sonlu-olmayan değerler `dash` ile gösterilir — hesaplanamayan
 * bir metrik 0 DEĞİLDİR ("maliyet kolonu yok" ile "maliyet sıfır" aynı şey
 * değildir).
 */
export function moneyIn(value: number | null | undefined, currency: string | null | undefined, dash: string = DASH): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return dash;
  if (!currency) return value.toLocaleString('tr-TR');
  try {
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency, maximumFractionDigits: 2 }).format(value);
  } catch {
    return `${value.toLocaleString('tr-TR')} ${currency}`;
  }
}

/** Widget'ların genel `format` alanına göre değer biçimlendirir. */
export function formatValue(value: number, format?: string, currency?: string | null): string {
  if (format === 'currency') return formatMoney(value, currency);
  if (format === 'percent') return `${value.toFixed(1)}%`;
  return new Intl.NumberFormat('tr-TR').format(value);
}
