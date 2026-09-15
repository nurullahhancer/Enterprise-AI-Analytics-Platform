/**
 * E-ticaret ve muhasebe kayıtlarının kanonik biçime çevrilmesi.
 *
 * Sözleşme: **eksik veri uydurulmaz.** Bilinmeyen bir alan `null` kalır, kayıt
 * `NEEDS_REVIEW` işaretlenir ve gerekçesi kayıt başına raporlanır. Karar motoru
 * bu kayıtlardan finansal sonuç üretmemelidir.
 *
 * Bu modül üretim yoluna bağlanmadan önce şu varsayımları taşıyordu; hepsi
 * gerçek bir müşteride sessizce yanlış para rakamı üretirdi:
 *
 *   quantity  || 1            Miktarı bilinmeyen satır 1 adet sayılıyordu. Üstelik
 *                             `||` gerçek bir 0'ı da 1'e çeviriyordu.
 *   status    || 'DELIVERED'  Durumu bilinmeyen sipariş teslim edilmiş sayılıp
 *                             ciroya giriyordu; iptal ve iadeler ciroyu şişiriyordu.
 *   type      || 'INCOME'     Tanınmayan muhasebe kaydı gelir sayılıyordu. Bir
 *                             gider dosyası yanlış eşlenirse kâr iki katı görünürdü.
 *   date      || new Date()   Tarihsiz kayıt **bugüne** yazılıyordu; aylık nakit
 *                             akışı ve eğilim grafikleri bozuluyordu.
 *   Math.abs(amount)          İade/alacak dekontunun eksi işareti siliniyor, gider
 *                             gelire dönüyordu.
 *   unitPrice || 0            Fiyatı bilinmeyen satır 0 TL'lik gerçek bir satış
 *                             gibi ortalamalara giriyordu.
 *   orderId/sku uydurma       `ORD-1000`, `SKU-1` gibi sıra numaraları; iki farklı
 *                             dosya çakışan kimlikler üretip kayıtları birbirine
 *                             karıştırırdı.
 *
 * Sayılar ve tarihler projedeki ortak çözümleyicilerle okunur: ondalık ayracı ve
 * gün/ay sırası kararı **kolonun tamamına** bakılarak verilir (bkz.
 * `scripts/check-numeric-parsing.mjs`).
 */

import { columnToDates, columnToNumbers, formatDateOnly, normalizeLabel } from '../ml/parser';

export type ConnectorPlatform =
  | 'EXCEL_CSV'
  | 'TRENDYOL'
  | 'SHOPIFY'
  | 'AMAZON'
  | 'WOOCOMMERCE'
  | 'LOGO'
  | 'PARASUT'
  | 'REST_API';

/** Kaydın karar motoruna girmeye uygun olup olmadığı. */
export type ReviewStatus = 'OK' | 'NEEDS_REVIEW';

export type OrderStatus = 'DELIVERED' | 'SHIPPED' | 'CANCELLED' | 'RETURNED' | 'UNKNOWN';
export type TransactionType = 'INCOME' | 'EXPENSE' | 'RECEIVABLE' | 'PAYABLE' | 'UNKNOWN';

export interface ConnectorDataQuality {
  /** Hangi alanların en az bir kayıtta eksik olduğu. */
  missingFields: string[];
  recordsWithMissingCost: number;
  recordsNeedingReview: number;
  totalRecords: number;
  /** İncelemeye ihtiyaç duymayan kayıtların yüzdesi (0-100). */
  completenessPct: number;
}

interface ReviewableRecord {
  reviewStatus: ReviewStatus;
  reviewReasons: string[];
}

export interface EComOrderRecord extends ReviewableRecord {
  orderId: string | null;
  channel: string;
  /** ISO yyyy-aa-gg. Çözülemeyen veya olmayan tarih `null`. */
  orderDate: string | null;
  sku: string | null;
  productName: string | null;
  quantity: number | null;
  unitPrice: number | null;
  totalAmount: number | null;
  costPrice: number | null;
  profitMargin: number | null;
  customerCity: string | null;
  status: OrderStatus;
}

export interface EComReviewRecord {
  reviewId: string;
  channel: string;
  sku: string;
  rating: number;
  comment: string;
  createdAt: string;
}

export interface AccountingTransactionRecord extends ReviewableRecord {
  transactionId: string | null;
  date: string | null;
  type: TransactionType;
  category: string | null;
  /** İşareti korunur: iade/alacak dekontu eksi kalır. */
  amount: number | null;
  description: string | null;
}

export interface NormalizeResult<T> {
  records: T[];
  dataQuality: ConnectorDataQuality;
}

/** Ham değerden metin çıkarır; boş/eksik değer `null` döner. */
function text(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const value = String(candidate).trim();
    if (value) return value;
  }
  return null;
}

/**
 * Bir alanın tüm kayıtlardaki sayısal karşılığı. Karar kolon bütünü için bir
 * kez verilir; satır satır okumak "1.234" gibi değerleri 1000 kat şişirir.
 */
function numericColumn(rows: Array<Record<string, unknown>>, keys: string[]): Array<number | null> {
  return columnToNumbers(rows.map((row) => text(...keys.map((key) => row[key])) ?? ''));
}

function dateColumn(rows: Array<Record<string, unknown>>, keys: string[]): Array<Date | null> {
  return columnToDates(rows.map((row) => text(...keys.map((key) => row[key])) ?? ''));
}

/** Ham değer var ama sayıya çevrilemedi mi? Eksik olmakla aynı şey değildir. */
function present(row: Record<string, unknown>, keys: string[]): boolean {
  return text(...keys.map((key) => row[key])) !== null;
}

const ORDER_STATUS_PATTERNS: Array<{ status: OrderStatus; pattern: RegExp }> = [
  { status: 'RETURNED', pattern: /iade|return|refund/ },
  { status: 'CANCELLED', pattern: /iptal|cancel|void/ },
  { status: 'SHIPPED', pattern: /kargo|sevk|shipped|shipping|yolda|transit/ },
  { status: 'DELIVERED', pattern: /teslim|delivered|tamamlan|completed|basarili/ }
];

const TRANSACTION_TYPE_PATTERNS: Array<{ type: TransactionType; pattern: RegExp }> = [
  { type: 'EXPENSE', pattern: /gider|masraf|expense|harcama|odeme/ },
  { type: 'RECEIVABLE', pattern: /alacak|receivable|tahsil/ },
  { type: 'PAYABLE', pattern: /borc|payable|tedarik/ },
  { type: 'INCOME', pattern: /gelir|income|satis|revenue|hasilat/ }
];

function summarize<T extends ReviewableRecord>(
  records: T[],
  missingFields: Set<string>,
  recordsWithMissingCost: number
): NormalizeResult<T> {
  const needingReview = records.filter((record) => record.reviewStatus === 'NEEDS_REVIEW').length;
  return {
    records,
    dataQuality: {
      missingFields: [...missingFields].sort(),
      recordsWithMissingCost,
      recordsNeedingReview: needingReview,
      totalRecords: records.length,
      completenessPct: records.length === 0
        ? 100
        : Math.round(((records.length - needingReview) / records.length) * 100)
    }
  };
}

function emptyResult<T extends ReviewableRecord>(): NormalizeResult<T> {
  return summarize<T>([], new Set(), 0);
}

export class EComAccountingConnectorManager {
  /** Ham sipariş verisini kanonik biçime çevirir; eksik alanı uydurmaz. */
  public static normalizeEComOrders(
    platform: ConnectorPlatform,
    rawData: unknown[]
  ): NormalizeResult<EComOrderRecord> {
    if (!Array.isArray(rawData) || rawData.length === 0) return emptyResult<EComOrderRecord>();
    const rows = rawData.map((item) => (item && typeof item === 'object' ? item as Record<string, unknown> : {}));

    const quantities = numericColumn(rows, ['quantity', 'qty', 'adet']);
    const unitPrices = numericColumn(rows, ['unitPrice', 'price', 'birim_fiyat']);
    const totals = numericColumn(rows, ['totalAmount', 'total_price', 'tutar']);
    const costs = numericColumn(rows, ['costPrice', 'maliyet', 'cost']);
    const dates = dateColumn(rows, ['orderDate', 'created_at', 'tarih', 'siparis_tarihi']);

    const missingFields = new Set<string>();
    let recordsWithMissingCost = 0;

    const records = rows.map((row, index): EComOrderRecord => {
      const reasons: string[] = [];
      const note = (reason: string, field: string) => { reasons.push(reason); missingFields.add(field); };

      const orderId = text(row.orderId, row.order_number, row.id, row.siparis_no);
      if (!orderId) note('SIPARIS_NO_YOK', 'orderId');

      const sku = text(row.sku, row.product_code, row.barkod, row.stok_kodu);
      if (!sku) note('URUN_KODU_YOK', 'sku');

      const productName = text(row.productName, row.title, row.urun_adi);
      if (!productName) missingFields.add('productName');

      const orderDate = dates[index] ? formatDateOnly(dates[index]!) : null;
      if (!orderDate) {
        note(present(row, ['orderDate', 'created_at', 'tarih', 'siparis_tarihi']) ? 'TARIH_COZULEMEDI' : 'TARIH_YOK', 'orderDate');
      }

      const quantity = quantities[index];
      if (quantity === null) {
        note(present(row, ['quantity', 'qty', 'adet']) ? 'MIKTAR_COZULEMEDI' : 'MIKTAR_YOK', 'quantity');
      }

      const unitPrice = unitPrices[index];
      if (unitPrice === null) {
        note(present(row, ['unitPrice', 'price', 'birim_fiyat']) ? 'FIYAT_COZULEMEDI' : 'FIYAT_YOK', 'unitPrice');
      }

      // Tutar yoksa yalnızca **iki girdi de gerçekse** türetilir.
      const totalAmount = totals[index] ?? (quantity !== null && unitPrice !== null ? quantity * unitPrice : null);
      if (totalAmount === null) note('TUTAR_HESAPLANAMADI', 'totalAmount');

      const costPrice = costs[index];
      if (costPrice === null) {
        recordsWithMissingCost += 1;
        missingFields.add('costPrice');
      }

      // Marj yalnızca pozitif bir ciro tabanı varken tanımlıdır; taban sıfırken
      // "%0 marj" demek, hesaplanamayan bir değeri ölçülmüş gibi göstermektir.
      const profitMargin = costPrice !== null && totalAmount !== null && totalAmount > 0
        ? (totalAmount - costPrice) / totalAmount
        : null;

      const customerCity = text(row.city, row.sehir, row.il);
      if (!customerCity) missingFields.add('customerCity');

      const rawStatus = text(row.status, row.durum, row.siparis_durumu);
      let status: OrderStatus = 'UNKNOWN';
      if (rawStatus) {
        const normalized = normalizeLabel(rawStatus);
        status = ORDER_STATUS_PATTERNS.find((entry) => entry.pattern.test(normalized))?.status ?? 'UNKNOWN';
        if (status === 'UNKNOWN') note('DURUM_TANINMADI', 'status');
      } else {
        note('DURUM_YOK', 'status');
      }

      return {
        orderId,
        channel: platform === 'EXCEL_CSV' ? (text(row.channel) ?? 'E-Ticaret') : platform,
        orderDate,
        sku,
        productName,
        quantity,
        unitPrice,
        totalAmount,
        costPrice,
        profitMargin,
        customerCity,
        status,
        reviewStatus: reasons.length > 0 ? 'NEEDS_REVIEW' : 'OK',
        reviewReasons: reasons
      };
    });

    return summarize(records, missingFields, recordsWithMissingCost);
  }

  /** Ham muhasebe kayıtlarını kanonik biçime çevirir; türü uydurmaz. */
  public static normalizeAccountingRecords(rawData: unknown[]): NormalizeResult<AccountingTransactionRecord> {
    if (!Array.isArray(rawData) || rawData.length === 0) return emptyResult<AccountingTransactionRecord>();
    const rows = rawData.map((item) => (item && typeof item === 'object' ? item as Record<string, unknown> : {}));

    const amounts = numericColumn(rows, ['amount', 'tutar']);
    const dates = dateColumn(rows, ['date', 'tarih', 'islem_tarihi']);
    const missingFields = new Set<string>();

    const records = rows.map((row, index): AccountingTransactionRecord => {
      const reasons: string[] = [];
      const note = (reason: string, field: string) => { reasons.push(reason); missingFields.add(field); };

      const transactionId = text(row.id, row.islem_no, row.transactionId);
      if (!transactionId) note('ISLEM_NO_YOK', 'transactionId');

      const date = dates[index] ? formatDateOnly(dates[index]!) : null;
      if (!date) note(present(row, ['date', 'tarih', 'islem_tarihi']) ? 'TARIH_COZULEMEDI' : 'TARIH_YOK', 'date');

      const rawType = text(row.type, row.tur, row.islem_turu);
      let type: TransactionType = 'UNKNOWN';
      if (rawType) {
        const normalized = normalizeLabel(rawType);
        type = TRANSACTION_TYPE_PATTERNS.find((entry) => entry.pattern.test(normalized))?.type ?? 'UNKNOWN';
        if (type === 'UNKNOWN') note('ISLEM_TURU_TANINMADI', 'type');
      } else {
        note('ISLEM_TURU_YOK', 'type');
      }

      // İşaret korunur. Eksi tutar meşru olabilir (iade, alacak dekontu, düzeltme
      // kaydı) ama türle birlikte yorumlanması gerekir; bu yüzden incelemeye
      // işaretlenir, sessizce pozitife çevrilmez.
      const amount = amounts[index];
      if (amount === null) note(present(row, ['amount', 'tutar']) ? 'TUTAR_COZULEMEDI' : 'TUTAR_YOK', 'amount');
      else if (amount < 0) note('NEGATIF_TUTAR', 'amount');

      const category = text(row.category, row.kategori);
      if (!category) missingFields.add('category');

      return {
        transactionId,
        date,
        type,
        category,
        amount,
        description: text(row.description, row.aciklama),
        reviewStatus: reasons.length > 0 ? 'NEEDS_REVIEW' : 'OK',
        reviewReasons: reasons
      };
    });

    return summarize(records, missingFields, 0);
  }
}
