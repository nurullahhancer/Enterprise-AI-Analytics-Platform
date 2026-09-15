/**
 * Satış alan analizi.
 *
 * Bu motor gerçek bir perakende veri setiyle (1.000 fatura) test edilirken üç
 * ayrı hata ölçüldü; her biri kullanıcıya doğru görünen ama yanlış olan bir
 * sayı üretiyordu:
 *
 * 1. Kendi `parseNum` fonksiyonu tüm noktaları binlik ayracı sayıyordu.
 *    `"548.9715"` → 5.489.715, `"0.5"` → 5. Yani İngilizce biçimli her ondalık
 *    değer 10^ondalık kadar şişiyordu. Projede zaten doğru çalışan `toNumber`
 *    varken kullanılmıyordu.
 * 2. Ciro kolonu bulunamazsa ciro **uyduruluyordu**: `adet × 100`. Gerçek veride
 *    ciro 322.966,75 iken pano 551.000 gösterdi (5.510 adet × 100). "Bilmiyorum"
 *    demek yerine makul görünen bir sayı üretmek, en tehlikeli hata türüdür.
 * 3. Cohort elde tutma oranları `Math.random()` ile üretiliyordu. Ekranda analiz
 *    gibi görünen değerler rastgeleydi.
 *
 * Şimdi: hesaplanamayan her metrik `null` döner, hangi kolonun kullanıldığı
 * `sourceColumns` ile bildirilir, eksik olan her şey `warnings` ile açıklanır.
 */

import { columnToNumbers, columnToDates, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { SalesSpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndex, semanticColumnIndexOrFallback } from '../semanticMapper';

/** Satır toplamı gibi görünen kolonlar; birim fiyat ve vergi bilerek dışarıda. */
const REVENUE_PATTERNS = [
  /(^| )(total|toplam)( |$)/,
  /genel toplam|net tutar|satir toplam|line total|linetotal|total price|totalprice|total amount|totalamount|order total|ordertotal|toplam fiyat|toplamfiyat|toplam tutar|toplamtutar|amount|tutar|ciro|revenue|gelir|hasilat|sales amount/
];
const REVENUE_EXCLUDE = /birim|unit|kdv|vergi|tax|vat|maliyet|cost|iskonto|indirim|discount|oran|rate|margin|marj|yuzde|percent|commission|komisyon|fee|ucret|kesinti|settlement|payout|hak edis|hakedis|payment|odeme|tahsil|refund|return|iade|shipping|kargo|reklam|advertising/;

const QUANTITY_PATTERN = /(^| )(adet|miktar|quantity|qty|units)( |$)/;
const PRODUCT_PATTERN = /urun|product|item|sku|malzeme|stok adi|mal|kategori|category|hizmet/;
const CUSTOMER_PATTERN = /musteri|customer|client|alici|cari|user|uye|member/;
const ORDER_ID_PATTERN = /^(order id|order number|order no|order|siparis id|siparis no|siparis numarasi|fatura no|invoice no|invoice number|transaction id|name)$/;
const STATUS_PATTERN = /^(financial status|payment status|order status|status|siparis durumu|odeme durumu|durum)$/;
const CURRENCY_PATTERN = /^(currency|currency code|para birimi|doviz|doviz kodu)$/;
const UNIT_PRICE_PATTERN = /^(unit price|price|birim fiyat|satis fiyati|lineitem price|line item price)$/;
const COST_PATTERN = /^(cost|unit cost|cost per item|birim maliyet|alis fiyati|urun maliyeti|merchant cost)$/;
const TOTAL_COST_PATTERN = /^(total cost|line cost|satir maliyeti|toplam maliyet|cogs|cost of goods sold)$/;
const GROSS_SALES_PATTERN = /^(gross sales|brut satislar|brut satis|item gross sales)$/;
const NET_SALES_PATTERN = /^(net sales|net item sales|net product sales|net satislar|net satis)$/;
const DISCOUNT_PATTERN = /^(discount amount|discounts|total discounts|lineitem discount|line item discount|indirim tutari|iskonto tutari|toplam indirim)$/;
const RETURN_PATTERN = /^(returns|return amount|refund amount|refunded amount|total refunds|iade tutari)$/;
const TAX_PATTERN = /^(taxes|tax|total tax|order tax|vat|vat amount|kdv|kdv tutari|vergi tutari)$/;
const SHIPPING_PATTERN = /^(shipping|shipping amount|shipping total|shipping price|kargo|kargo tutari|teslimat ucreti)$/;
const CHANNEL_PATTERN = /^(sales channel|channel|order channel|source channel|marketplace|platform|kanal|satis kanali|siparis kanali|pazaryeri)$/;
const VARIANT_PATTERN = /^(variant|variant title|product variant|varyant|varyant adi|secenek|option)$/;
const COMMISSION_PATTERN = /^(commission|commission amount|marketplace commission|sales commission|line item commission|lineitem commission|satir komisyonu|komisyon|komisyon tutari|pazaryeri komisyonu)$/;
const PAYMENT_FEE_PATTERN = /^(payment fee|transaction fee|gateway fee|payment processing fee|line item payment fee|lineitem payment fee|satir odeme komisyonu|odeme komisyonu|pos komisyonu|islem ucreti)$/;
const SHIPPING_COST_PATTERN = /^(shipping cost|carrier cost|fulfillment fee|delivery cost|line item shipping cost|lineitem shipping cost|satir kargo maliyeti|kargo maliyeti|kargo kesintisi|lojistik maliyeti)$/;
const ADVERTISING_COST_PATTERN = /^(advertising cost|ad spend|ads cost|marketing cost|reklam harcamasi|reklam maliyeti)$/;
const SERVICE_FEE_PATTERN = /^(service fee|platform fee|listing fee|subscription fee|hizmet bedeli|hizmet ucreti|platform ucreti)$/;
const OTHER_DEDUCTION_PATTERN = /^(other deductions|other fees|other deduction|diger kesintiler|diger kesinti|diger ucretler)$/;
const SETTLEMENT_PATTERN = /^(settlement amount|net settlement|payout amount|net payout|disbursement amount|hak edis|hakedis|net hakedis|net odeme|hak edis tutari|hakedis tutari)$/;
const PAYMENT_AMOUNT_PATTERN = /^(payment amount|captured amount|capture amount|paid amount|collected amount|tahsil edilen|tahsilat tutari|odenen tutar|odeme tutari)$/;
const PAYMENT_STATUS_PATTERN = /^(payment transaction status|payment status|capture status|transaction status|odeme islem durumu|tahsilat durumu)$/;
const PAYMENT_ID_PATTERN = /^(payment id|payment transaction id|capture id|odeme id|tahsilat id)$/;
const REFUND_PAYMENT_PATTERN = /^(refund payment amount|successful refund amount|refunded payment|actual refund|para iadesi tutari|gercek iade tutari)$/;
const REFUND_STATUS_PATTERN = /^(refund status|refund payment status|iade odeme durumu|para iadesi durumu)$/;
const REFUND_ID_PATTERN = /^(refund id|refund transaction id|iade islem id|para iadesi id)$/;
const RETURN_REASON_PATTERN = /^(return reason|refund reason|reason for return|iade nedeni|iade sebebi|iade neden kodu)$/;
const RETURN_QUANTITY_PATTERN = /^(return quantity|returned quantity|refund quantity|iade adedi|iade miktari|iade edilen adet)$/;
/** Bir cari kolonunun "müşteri kimliği" sayılması için gereken en az tekil değer. */
const MIN_CUSTOMER_CARDINALITY = 8;

function findColumnIndex(headers: string[], test: (header: string) => boolean): number {
  return headers.findIndex(test);
}

function columnValues(body: string[][], index: number): string[] {
  return index < 0 ? [] : body.map((row) => (row[index] ?? '').trim());
}

function distinctCount(values: string[]): number {
  return new Set(values.filter((value) => value.length > 0)).size;
}

/** İnsan tarafından okunabilir ürün adı, kod/kimlik veya kategoriye tercih edilir. */
function pickProductColumn(headers: string[]): number {
  const score = (header: string): number => {
    if (/^(urun adi|urun ismi|product name|item name|itemname|lineitem name|malzeme adi|stok adi)$/.test(header)) return 100;
    if (/^(urun|product|item|hizmet)$/.test(header)) return 90;
    if (/^(sku|urun kodu|product code|item code|itemcode|stok kodu)$/.test(header)) return 70;
    if (/kategori|category/.test(header)) return 50;
    return PRODUCT_PATTERN.test(header) ? 30 : -1;
  };
  return headers
    .map((header, index) => ({ index, score: score(header) }))
    .filter((candidate) => candidate.score >= 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)[0]?.index ?? -1;
}

/**
 * Ciro kolonunu seçer. Aday birden fazlaysa **toplamı en büyük** olan kazanır:
 * satır toplamı, birim fiyattan da vergiden de büyüktür.
 */
function pickRevenueColumn(headers: string[], body: string[][]): number {
  const candidates: Array<{ index: number; total: number }> = [];
  headers.forEach((header, index) => {
    if (REVENUE_EXCLUDE.test(header)) return;
    if (!REVENUE_PATTERNS.some((pattern) => pattern.test(header)) && !NET_SALES_PATTERN.test(header) && !GROSS_SALES_PATTERN.test(header)) return;
    const total = columnToNumbers(columnValues(body, index)).reduce<number>((sum, value) => sum + (value ?? 0), 0);
    if (total > 0) candidates.push({ index, total });
  });
  if (candidates.length === 0) return -1;
  candidates.sort((a, b) => b.total - a.total);
  return candidates[0].index;
}

/**
 * Müşteri kimliği kolonunu seçer. "Customer type" (Member/Normal) gibi düşük
 * çeşitlilikli kolonlar müşteri değil segmenttir; RFM'i iki müşteri üzerinden
 * hesaplamak anlamsız sonuç üretiyordu.
 */
function pickCustomerColumn(headers: string[], body: string[][]): number {
  let best = -1;
  let bestCardinality = 0;
  headers.forEach((header, index) => {
    if (!CUSTOMER_PATTERN.test(header)) return;
    if (/tip|type|segment|grup|group|kanal|channel|puan|skor|score|rating|derece/.test(header)) return;
    const values = columnValues(body, index);
    // Sayısal bir kolon müşteri kimliği değildir. Gerçek veride "Customer
    // stratification rating" (4-10 arası puan) müşteri sanılmış, RFM ve cohort
    // analizi puanlar üzerinden hesaplanmıştı.
    const nonEmpty = values.filter((value) => value.length > 0);
    const numericRatio = nonEmpty.length === 0
      ? 0
      : columnToNumbers(nonEmpty).filter((value) => value !== null).length / nonEmpty.length;
    if (numericRatio > 0.9) return;
    const cardinality = distinctCount(values);
    if (cardinality >= MIN_CUSTOMER_CARDINALITY && cardinality > bestCardinality) {
      best = index;
      bestCardinality = cardinality;
    }
  });
  return best;
}

function emptyResult(warnings: string[]): SalesSpecializedAnalysis {
  return {
    totalSales: null,
    totalOrders: 0,
    averageOrderValue: null,
    commerceSummary: {
      salesBasis: 'unknown', orderCount: 0, lineItemCount: 0, unitsSold: null,
      grossSales: null, discounts: null, returns: null, netSales: null, tax: null,
      shipping: null, orderTotal: null, costOfGoodsSold: null, grossProfit: null,
      grossMarginPct: null, costCoveragePct: 0, cancelledOrderCount: null,
      refundedOrderCount: null, returnOrderRatePct: null, currencies: [],
      reportingCurrency: null, statusBreakdown: [],
      sourceColumns: { orderId: null, status: null, grossSales: null, discount: null, returnAmount: null, tax: null, shipping: null, cost: null, currency: null }
    },
    marketplaceSettlement: null,
    paymentReconciliation: null,
    profitability: null,
    topProductsPareto: [],
    rfmSegments: [],
    cohorts: [],
    sourceColumns: { revenue: null, quantity: null, product: null, customer: null, date: null },
    rowsAnalyzed: 0,
    rowsSkipped: 0,
    warnings
  };
}

export function analyzeSalesDataset(fileContent: string, semanticMapping?: SemanticColumnMapping): SalesSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) return emptyResult(['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.']);

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);

  const mappedIndex = (field: string, fallback: number): number => {
    return semanticColumnIndexOrFallback(semanticMapping, field, rawHeaders, fallback);
  };
  const mappedRevenueIdx = semanticColumnIndex(semanticMapping, 'net_sales', rawHeaders);
  const mappedGrossRevenueIdx = semanticColumnIndex(semanticMapping, 'gross_sales', rawHeaders);
  const mappedLineTotalIdx = semanticColumnIndex(semanticMapping, 'line_total', rawHeaders);
  const revenueIdx = mappedRevenueIdx !== -1 ? mappedRevenueIdx
    : mappedGrossRevenueIdx !== -1 ? mappedGrossRevenueIdx
      : mappedLineTotalIdx !== -1 ? mappedLineTotalIdx
        : semanticMapping?.datasetType === 'sales' ? -1 : pickRevenueColumn(headers, body);
  let qtyIdx = mappedIndex('quantity', findColumnIndex(headers, (header) => QUANTITY_PATTERN.test(header)));
  // Bazı Türk ERP/market export'ları adet kolonuna `AMOUNT`, para kolonuna
  // `TOTALPRICE` adını verir. Total/birim fiyat bağlamı yoksa amount'u adet
  // saymayız; aksi hâlde banka hareketi gibi dosyalarda anlamı ters çevrilir.
  if (qtyIdx === -1
    && !semanticMapping?.fields.some((field) => field.field === 'quantity')
    && headers.some((header) => /^(total ?price|toplam ?fiyat)$/.test(header))
    && headers.some((header) => /^(unit ?price|birim ?fiyat)$/.test(header))) {
    qtyIdx = headers.findIndex((header) => header === 'amount');
  }
  const productIdx = mappedIndex('product', pickProductColumn(headers));
  const customerIdx = mappedIndex('customer', pickCustomerColumn(headers, body));
  const dateIdx = mappedIndex('order_date', findColumnIndex(headers, (header) => /tarih|date|zaman/.test(header)));
  const orderIdIdx = mappedIndex('order_id', findColumnIndex(headers, (header) => ORDER_ID_PATTERN.test(header)));
  const statusIdx = mappedIndex('status', findColumnIndex(headers, (header) => STATUS_PATTERN.test(header)));
  const currencyIdx = mappedIndex('currency', findColumnIndex(headers, (header) => CURRENCY_PATTERN.test(header)));
  const unitPriceIdx = mappedIndex('unit_price', findColumnIndex(headers, (header) => UNIT_PRICE_PATTERN.test(header)));
  const unitCostIdx = mappedIndex('unit_cost', findColumnIndex(headers, (header) => COST_PATTERN.test(header)));
  const totalCostIdx = mappedIndex('total_cost', findColumnIndex(headers, (header) => TOTAL_COST_PATTERN.test(header)));
  const grossSalesIdx = mappedIndex('gross_sales', findColumnIndex(headers, (header) => GROSS_SALES_PATTERN.test(header)));
  const netSalesIdx = mappedIndex('net_sales', findColumnIndex(headers, (header) => NET_SALES_PATTERN.test(header)));
  const discountIdx = mappedIndex('discount_amount', findColumnIndex(headers, (header) => DISCOUNT_PATTERN.test(header)));
  const returnIdx = mappedIndex('return_amount', findColumnIndex(headers, (header) => RETURN_PATTERN.test(header)));
  const taxIdx = mappedIndex('tax_amount', findColumnIndex(headers, (header) => TAX_PATTERN.test(header)));
  const shippingIdx = mappedIndex('shipping_amount', findColumnIndex(headers, (header) => SHIPPING_PATTERN.test(header)));
  const channelIdx = mappedIndex('channel', findColumnIndex(headers, (header) => CHANNEL_PATTERN.test(header)));
  const variantIdx = findColumnIndex(headers, (header) => VARIANT_PATTERN.test(header));
  const commissionIdx = findColumnIndex(headers, (header) => COMMISSION_PATTERN.test(header));
  const paymentFeeIdx = findColumnIndex(headers, (header) => PAYMENT_FEE_PATTERN.test(header));
  const shippingCostIdx = findColumnIndex(headers, (header) => SHIPPING_COST_PATTERN.test(header));
  const advertisingCostIdx = findColumnIndex(headers, (header) => ADVERTISING_COST_PATTERN.test(header));
  const serviceFeeIdx = findColumnIndex(headers, (header) => SERVICE_FEE_PATTERN.test(header));
  const otherDeductionIdx = findColumnIndex(headers, (header) => OTHER_DEDUCTION_PATTERN.test(header));
  const settlementIdx = findColumnIndex(headers, (header) => SETTLEMENT_PATTERN.test(header));
  const paymentAmountIdx = findColumnIndex(headers, (header) => PAYMENT_AMOUNT_PATTERN.test(header));
  const paymentStatusIdx = findColumnIndex(headers, (header) => PAYMENT_STATUS_PATTERN.test(header));
  const paymentIdIdx = findColumnIndex(headers, (header) => PAYMENT_ID_PATTERN.test(header));
  const refundPaymentIdx = findColumnIndex(headers, (header) => REFUND_PAYMENT_PATTERN.test(header));
  const refundStatusIdx = findColumnIndex(headers, (header) => REFUND_STATUS_PATTERN.test(header));
  const refundIdIdx = findColumnIndex(headers, (header) => REFUND_ID_PATTERN.test(header));
  const returnReasonIdx = findColumnIndex(headers, (header) => RETURN_REASON_PATTERN.test(header));
  const returnQuantityIdx = findColumnIndex(headers, (header) => RETURN_QUANTITY_PATTERN.test(header));

  // Sayilar kolon basina tek bir ayrac karariyla cozulur; deger bazinda karar
  // vermek gercek veride cironun 580 kat sismesine yol acmisti.
  const revenueValues = revenueIdx === -1 ? [] : columnToNumbers(columnValues(body, revenueIdx));
  const quantityValues = qtyIdx === -1 ? [] : columnToNumbers(columnValues(body, qtyIdx));
  const unitPriceValues = unitPriceIdx === -1 ? [] : columnToNumbers(columnValues(body, unitPriceIdx));
  const shopifyContinuationRows = orderIdIdx >= 0
    && headers[orderIdIdx] === 'name'
    && headers.some((header) => /^lineitem (name|quantity|price|sku)$/.test(header));
  let previousOrderKey = '';
  const orderKeys = body.map((row, index) => {
    const key = orderIdIdx === -1 ? '' : (row[orderIdIdx] ?? '').trim();
    if (key) previousOrderKey = key;
    // Shopify'ın resmi dışa aktarımında çok kalemli siparişin devam
    // satırlarında sipariş alanları boş bırakılır. Yalnızca bu açık şemada
    // önceki Name değeri güvenle taşınır; genel CSV'lere uygulanmaz.
    if (!key && shopifyContinuationRows && previousOrderKey) return previousOrderKey;
    return key || `__satir_${index}`;
  });
  const orderCount = orderIdIdx === -1 ? 0 : new Set(orderKeys.filter((key) => !key.startsWith('__satir_'))).size;
  const revenueHeader = revenueIdx === -1 ? '' : headers[revenueIdx];
  const hasDerivedLineRevenue = revenueIdx === -1 && unitPriceIdx !== -1 && qtyIdx !== -1;
  const salesBasis: SalesSpecializedAnalysis['commerceSummary']['salesBasis'] = revenueIdx === -1
    ? hasDerivedLineRevenue ? 'gross_sales' : 'unknown'
    : NET_SALES_PATTERN.test(revenueHeader)
      ? 'net_sales'
      : GROSS_SALES_PATTERN.test(revenueHeader)
        ? 'gross_sales'
        : /^(total|order total|order total amount|order value|grand total|genel toplam|siparis toplami|fatura toplami|invoice total)$/.test(revenueHeader)
          ? 'order_total'
          : 'line_total';

  const aggregateColumn = (index: number, scope: 'line' | 'order', absolute = false): number | null => {
    if (index < 0) return null;
    const parsed = columnToNumbers(columnValues(body, index));
    if (scope === 'line') {
      const available = parsed.filter((value): value is number => value !== null);
      if (available.length === 0) return null;
      return available.reduce((sum, value) => sum + (absolute ? Math.abs(value) : value), 0);
    }
    const perOrder = new Map<string, number>();
    parsed.forEach((value, rowIndex) => {
      if (value === null || perOrder.has(orderKeys[rowIndex])) return;
      perOrder.set(orderKeys[rowIndex], absolute ? Math.abs(value) : value);
    });
    return perOrder.size === 0 ? null : [...perOrder.values()].reduce((sum, value) => sum + value, 0);
  };
  const metricScope = (index: number): 'line' | 'order' => index >= 0
    && (/lineitem|line item|satir/.test(headers[index]) || GROSS_SALES_PATTERN.test(headers[index]) || NET_SALES_PATTERN.test(headers[index]))
    ? 'line'
    : 'order';

  /** Ödeme/hakediş satırları ürün satırlarında tekrar edebilir; kimlik varsa
   * işlem kimliğine, yoksa sipariş kimliğine göre yalnızca bir kez sayılır. */
  const aggregateTransactions = (
    amountIndex: number,
    identityIndex: number,
    transactionStatusIndex: number,
    successPattern: RegExp
  ): number | null => {
    if (amountIndex < 0) return null;
    const amounts = columnToNumbers(columnValues(body, amountIndex));
    const seen = new Set<string>();
    let total = 0;
    let count = 0;
    body.forEach((row, rowIndex) => {
      const amount = amounts[rowIndex];
      if (amount === null) return;
      const status = transactionStatusIndex < 0 ? '' : normalizeLabel(row[transactionStatusIndex] ?? '');
      if (transactionStatusIndex >= 0 && !successPattern.test(status)) return;
      const explicitIdentity = identityIndex < 0 ? '' : (row[identityIndex] ?? '').trim();
      const identity = explicitIdentity || orderKeys[rowIndex];
      if (seen.has(identity)) return;
      seen.add(identity);
      total += Math.abs(amount);
      count += 1;
    });
    return count === 0 ? null : total;
  };

  const warnings: string[] = [];

  if (revenueIdx === -1 && !hasDerivedLineRevenue) {
    // Ciro bilinmiyorsa uydurulmaz. Adet toplamı yine de bilgi verir ama
    // "ciro" diye sunulmaz.
    warnings.push('CIRO_KOLONU_YOK: Satır toplamı/tutar anlamına gelen bir kolon bulunamadı; ciro ve ortalama sepet hesaplanamadı.');
  } else if (hasDerivedLineRevenue) {
    warnings.push('CIRO_TURETILDI: Brüt satış, dosyadaki birim fiyat × miktar alanlarından hesaplandı. Vergi, indirim ve iadeler yalnızca ayrı kolon varsa netleştirilir.');
  }
  if (orderIdIdx === -1) {
    warnings.push('SIPARIS_KIMLIGI_YOK: Sipariş numarası bulunamadı; satır sayısı sipariş sayısı kabul edilmedi, ortalama sepet ve sipariş sıklığı segmenti hesaplanmadı.');
  }
  if (customerIdx === -1) {
    warnings.push('MUSTERI_KOLONU_YOK: Müşteri kimliği içeren bir kolon bulunamadı; RFM segmentleri ve cohort analizi üretilemedi.');
  }
  if (productIdx === -1) {
    warnings.push('URUN_KOLONU_YOK: Ürün/kategori kolonu bulunamadı; ürün kırılımı üretilemedi.');
  }
  const duplicateRows = body.length - new Set(body.map((row) => JSON.stringify(row))).size;
  if (duplicateRows > 0) {
    warnings.push(`OLASI_MUKERRER_SATIR: ${duplicateRows} satır başka bir satırla birebir aynı. Satırlar otomatik silinmedi; kaynak dosya kontrol edilmelidir.`);
  }

  let totalSales = 0;
  let identifiedOrderRevenue = 0;
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  const productSales = new Map<string, number>();
  const customers = new Map<string, { orderIds: Set<string>; spendByOrder: Map<string, number>; months: Set<string>; lastPurchaseMs: number | null }>();
  const countedRevenueOrders = new Set<string>();
  const revenueByOrder = new Map<string, number>();
  if (salesBasis === 'order_total') revenueValues.forEach((value, index) => {
    if (value !== null && !revenueByOrder.has(orderKeys[index])) revenueByOrder.set(orderKeys[index], value);
  });

  // Sipariş toplamı çok ürünlü exportlarda her satırda tekrarlanabilir. Ürün
  // kırılımında bu toplamı her ürüne yazmak yerine satır fiyatı × miktar
  // kullanılır; o da yoksa yanlış Pareto üretmeyip kırılımı boş bırakırız.
  const lineSalesValues = body.map((_, rowIndex): number | null => {
    if (unitPriceIdx !== -1 && qtyIdx !== -1) {
      const price = unitPriceValues[rowIndex];
      const quantity = quantityValues[rowIndex];
      return price !== null && quantity !== null ? price * quantity : null;
    }
    return salesBasis === 'order_total' ? null : (revenueValues[rowIndex] ?? null);
  });
  const repeatedOrderRows = orderCount < body.length;
  if (salesBasis === 'order_total' && repeatedOrderRows && lineSalesValues.every((value) => value === null)) {
    warnings.push('URUN_CIROSU_HESAPLANAMADI: Sipariş toplamı birden çok ürün satırında tekrar ediyor; birim fiyat ve miktar olmadan ürün cirosu paylaştırılmadı.');
  }

  // Tarih sırası kolon bütünüyle bir kez belirlenir.
  const dateValues = dateIdx === -1 ? null : columnToDates(body.map((row) => row[dateIdx] ?? ''));
  body.forEach((row, rowIndex) => {
    const revenue = revenueIdx === -1
      ? (hasDerivedLineRevenue ? lineSalesValues[rowIndex] : null)
      : revenueValues[rowIndex] ?? (salesBasis === 'order_total' ? revenueByOrder.get(orderKeys[rowIndex]) ?? null : null);
    if ((revenueIdx !== -1 || hasDerivedLineRevenue) && (revenue === null || revenue === undefined)) {
      rowsSkipped += 1;
      return;
    }
    rowsAnalyzed += 1;
    const value = revenue ?? 0;
    // Sipariş toplamı aynı siparişin her kaleminde tekrar ediyorsa yalnızca
    // bir kez sayılır. Veri satırları silinmez; sadece metrik doğru seviyede
    // gruplanır.
    if (salesBasis !== 'order_total' || !countedRevenueOrders.has(orderKeys[rowIndex])) {
      totalSales += value;
      // Ortalama sipariş değerinin payı ve paydası AYNI sipariş kümesinden
      // gelmelidir; bu yüzden gerçek sipariş kimliğine bağlanabilen ciro
      // ayrıca toplanır. `__satir_` ile başlayan anahtarlar kimliği olmayan
      // satırlardır ve hiçbir siparişe atfedilemez.
      if (!orderKeys[rowIndex].startsWith('__satir_')) identifiedOrderRevenue += value;
    }
    countedRevenueOrders.add(orderKeys[rowIndex]);

    const lineSales = lineSalesValues[rowIndex];
    if (productIdx !== -1 && lineSales !== null) {
      const product = (row[productIdx] ?? '').trim() || 'Belirtilmemiş';
      productSales.set(product, (productSales.get(product) ?? 0) + lineSales);
    }

    if (customerIdx !== -1) {
      const customer = (row[customerIdx] ?? '').trim();
      if (customer) {
        const entry = customers.get(customer) ?? { orderIds: new Set<string>(), spendByOrder: new Map<string, number>(), months: new Set<string>(), lastPurchaseMs: null };
        entry.orderIds.add(orderKeys[rowIndex]);
        if (salesBasis === 'order_total') {
          if (!entry.spendByOrder.has(orderKeys[rowIndex])) entry.spendByOrder.set(orderKeys[rowIndex], value);
        } else {
          entry.spendByOrder.set(orderKeys[rowIndex], (entry.spendByOrder.get(orderKeys[rowIndex]) ?? 0) + value);
        }
        if (dateIdx !== -1) {
          const parsed = dateValues ? dateValues[rowIndex] : null;
          if (parsed) {
            entry.months.add(`${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}`);
            entry.lastPurchaseMs = Math.max(entry.lastPurchaseMs ?? 0, parsed.getTime());
          }
        }
        customers.set(customer, entry);
      }
    }
  });

  if (rowsSkipped > 0) {
    warnings.push(`SAYISAL_OLMAYAN_SATIR: ${rowsSkipped} satırda tutar sayıya çevrilemediği için satır atlandı.`);
  }

  const hasRevenue = (revenueIdx !== -1 || hasDerivedLineRevenue) && rowsAnalyzed > 0;
  const round2 = (value: number) => Math.round(value * 100) / 100;

  const currencies = currencyIdx === -1 ? [] : [...new Set(columnValues(body, currencyIdx).map((value) => value.toLocaleUpperCase('tr-TR')).filter(Boolean))].sort();
  const mixedCurrency = currencies.length > 1;
  if (mixedCurrency) warnings.push(`KARISIK_PARA_BIRIMI: ${currencies.join(', ')} aynı satış dosyasında kur bilgisi olmadan toplanamaz; parasal metrikler gösterilmedi.`);

  const computedGrossSales = unitPriceIdx !== -1 && qtyIdx !== -1
    ? lineSalesValues.filter((value): value is number => value !== null && value > 0).reduce((sum, value) => sum + value, 0)
    : null;
  const grossSales = aggregateColumn(grossSalesIdx, metricScope(grossSalesIdx)) ?? computedGrossSales;
  const discounts = aggregateColumn(discountIdx, metricScope(discountIdx), true);
  const inferredReturns = returnIdx < 0
    ? lineSalesValues.filter((value): value is number => value !== null && value < 0).reduce((sum, value) => sum + Math.abs(value), 0)
    : 0;
  const explicitReturns = aggregateColumn(returnIdx, metricScope(returnIdx), true);
  const returns = explicitReturns ?? (inferredReturns > 0 ? inferredReturns : null);
  const explicitNetSales = aggregateColumn(netSalesIdx, metricScope(netSalesIdx));
  // Net satış öncelik sırası: açık kolon > brüt − düzeltmeler > ölçülen satış.
  // İndirim/iade kolonu HİÇ yoksa düzeltme de olamaz; bu durumda net satış,
  // ölçülen satış temelinin ta kendisidir ve null uydurulmaz. Aksi hâlde COGS
  // tam kapsamdayken bile brüt kâr gösterilemezdi — ürün katkı tablosu 4,8%
  // marj verirken genel özet boş kalırdı.
  const hasDiscountColumn = discountIdx >= 0;
  const hasReturnColumn = returnIdx >= 0;
  const netSales = explicitNetSales
    ?? (grossSales !== null && (hasDiscountColumn || hasReturnColumn)
      ? grossSales - (discounts ?? 0) - (returns ?? 0)
      : (hasDiscountColumn || hasReturnColumn)
        ? (salesBasis === 'net_sales' ? totalSales : null)
        // Düzeltme kolonu hiç yokken ölçülen satır temeli net satışın ta
        // kendisidir; türetilmiş brüt (birim fiyat × miktar) için ise net
        // bilinemez ve null kalır.
        : (salesBasis === 'line_total' || salesBasis === 'order_total') && totalSales !== 0
          ? totalSales
          : null);
  const tax = aggregateColumn(taxIdx, metricScope(taxIdx));
  const shipping = aggregateColumn(shippingIdx, metricScope(shippingIdx));
  const orderTotal = salesBasis === 'order_total' ? totalSales : null;
  const unitsSold = qtyIdx === -1
    ? null
    : quantityValues.filter((value): value is number => value !== null && value > 0).reduce((sum, value) => sum + value, 0);

  const costIdx = totalCostIdx >= 0 ? totalCostIdx : unitCostIdx;
  const costValues = costIdx === -1 ? [] : columnToNumbers(columnValues(body, costIdx));
  let costRows = 0;
  let revenueLineRows = 0;
  let costTotal = 0;
  body.forEach((_, rowIndex) => {
    if (lineSalesValues[rowIndex] === null && revenueValues[rowIndex] === null) return;
    revenueLineRows += 1;
    const rawCost = costValues[rowIndex];
    if (rawCost === null || rawCost === undefined) return;
    if (totalCostIdx >= 0) costTotal += rawCost;
    else {
      const quantity = qtyIdx === -1 ? null : quantityValues[rowIndex];
      if (quantity === null) return;
      costTotal += rawCost * quantity;
    }
    costRows += 1;
  });
  const costCoveragePct = revenueLineRows === 0 ? 0 : Math.round((costRows / revenueLineRows) * 1000) / 10;
  const costOfGoodsSold = costRows > 0 && costRows === revenueLineRows ? costTotal : null;
  if (costIdx >= 0 && costRows > 0 && costRows < revenueLineRows) {
    warnings.push(`MALIYET_KISMI: Satış satırlarının yalnızca %${costCoveragePct}'inde maliyet okunabildi; kâr ve marj hesaplanmadı.`);
  }
  const grossProfit = netSales !== null && costOfGoodsSold !== null ? netSales - costOfGoodsSold : null;
  const grossMarginPct = grossProfit !== null && netSales !== null && netSales !== 0 ? (grossProfit / netSales) * 100 : null;

  // ── Pazaryeri hakedişi ve katkı kârı ────────────────────────────────────
  const feeColumns = [commissionIdx, paymentFeeIdx, shippingCostIdx, advertisingCostIdx, serviceFeeIdx, otherDeductionIdx];
  const observedFeeColumns = feeColumns.filter((index) => index >= 0);
  const aggregateFee = (index: number) => aggregateColumn(index, metricScope(index), true);
  const commission = aggregateFee(commissionIdx);
  const paymentFee = aggregateFee(paymentFeeIdx);
  const shippingCost = aggregateFee(shippingCostIdx);
  const advertisingCost = aggregateFee(advertisingCostIdx);
  const serviceFee = aggregateFee(serviceFeeIdx);
  const otherDeductions = aggregateFee(otherDeductionIdx);
  const feeValues = [commission, paymentFee, shippingCost, advertisingCost, serviceFee, otherDeductions];
  const totalVariableCosts = observedFeeColumns.length === 0
    ? null
    : feeValues.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const actualSettlement = aggregateColumn(settlementIdx, metricScope(settlementIdx));
  const expectedSettlement = netSales === null || totalVariableCosts === null
    ? null
    : netSales + (tax ?? 0) + (shipping ?? 0) - totalVariableCosts;
  const settlementDifference = actualSettlement !== null && expectedSettlement !== null
    ? actualSettlement - expectedSettlement
    : null;
  const contributionProfit = netSales !== null && costOfGoodsSold !== null && totalVariableCosts !== null
    ? netSales - costOfGoodsSold - totalVariableCosts
    : null;
  const contributionMarginPct = contributionProfit !== null && netSales !== null && netSales !== 0
    ? (contributionProfit / netSales) * 100
    : null;
  const marketplaceSettlement: SalesSpecializedAnalysis['marketplaceSettlement'] = observedFeeColumns.length === 0 && settlementIdx < 0
    ? null
    : {
        commission: mixedCurrency || commission === null ? null : round2(commission),
        paymentFee: mixedCurrency || paymentFee === null ? null : round2(paymentFee),
        shippingCost: mixedCurrency || shippingCost === null ? null : round2(shippingCost),
        advertisingCost: mixedCurrency || advertisingCost === null ? null : round2(advertisingCost),
        serviceFee: mixedCurrency || serviceFee === null ? null : round2(serviceFee),
        otherDeductions: mixedCurrency || otherDeductions === null ? null : round2(otherDeductions),
        totalVariableCosts: mixedCurrency || totalVariableCosts === null ? null : round2(totalVariableCosts),
        expectedSettlement: mixedCurrency || expectedSettlement === null ? null : round2(expectedSettlement),
        actualSettlement: mixedCurrency || actualSettlement === null ? null : round2(actualSettlement),
        settlementDifference: mixedCurrency || settlementDifference === null ? null : round2(settlementDifference),
        contributionProfit: mixedCurrency || contributionProfit === null ? null : round2(contributionProfit),
        contributionMarginPct: mixedCurrency || contributionMarginPct === null ? null : Math.round(contributionMarginPct * 10) / 10,
        sourceColumns: {
          commission: commissionIdx < 0 ? null : rawHeaders[commissionIdx],
          paymentFee: paymentFeeIdx < 0 ? null : rawHeaders[paymentFeeIdx],
          shippingCost: shippingCostIdx < 0 ? null : rawHeaders[shippingCostIdx],
          advertisingCost: advertisingCostIdx < 0 ? null : rawHeaders[advertisingCostIdx],
          serviceFee: serviceFeeIdx < 0 ? null : rawHeaders[serviceFeeIdx],
          otherDeductions: otherDeductionIdx < 0 ? null : rawHeaders[otherDeductionIdx],
          settlement: settlementIdx < 0 ? null : rawHeaders[settlementIdx]
        }
      };
  if (marketplaceSettlement && observedFeeColumns.length < feeColumns.length) {
    warnings.push('PAZARYERI_MALIYET_KAPSAMI: Katkı kârı yalnızca dosyada bulunan değişken maliyet alanlarını içerir; boşta kalan komisyon/kargo/reklam türleri sıfır varsayılmadı.');
  }

  // ── Sipariş–ödeme ve return–refund mutabakatı ───────────────────────────
  const capturedPayments = aggregateTransactions(
    paymentAmountIdx, paymentIdIdx, paymentStatusIdx,
    /^(captured|paid|success|successful|completed|settled|basarili|tahsil edildi|odendi)$/
  );
  const effectiveRefundAmountIdx = refundPaymentIdx >= 0
    ? refundPaymentIdx
    : (paymentAmountIdx >= 0 && returnIdx >= 0 ? returnIdx : -1);
  const successfulRefunds = aggregateTransactions(
    effectiveRefundAmountIdx, refundIdIdx, refundStatusIdx,
    /^(refunded|paid|success|successful|completed|basarili|iade edildi|odendi)$/
  );
  const expectedOrderTotal = orderTotal ?? (netSales === null ? null : netSales + (tax ?? 0) + (shipping ?? 0));
  const orderPaymentDifference = capturedPayments !== null && expectedOrderTotal !== null
    ? capturedPayments - expectedOrderTotal
    : null;
  const returnRefundDifference = successfulRefunds !== null && returns !== null
    ? successfulRefunds - returns
    : null;
  const reconciliationComparisons = [orderPaymentDifference, returnRefundDifference].filter((value): value is number => value !== null);
  const reconciliationWarnings: string[] = [];
  if (paymentAmountIdx >= 0 && paymentIdIdx < 0 && repeatedOrderRows) {
    reconciliationWarnings.push('ODEME_KIMLIGI_YOK: Tekrarlanan ürün satırlarında ödeme sipariş başına bir kez sayıldı; bölünmüş ödemeleri doğrulamak için payment_id gerekir.');
  }
  if (paymentAmountIdx >= 0 && paymentStatusIdx < 0) {
    reconciliationWarnings.push('ODEME_DURUMU_YOK: Ödeme tutarları durum filtresi olmadan toplandı; bekleyen/başarısız işlemler ayrıştırılamaz.');
  }
  if (effectiveRefundAmountIdx >= 0 && refundStatusIdx < 0) {
    reconciliationWarnings.push('REFUND_DURUMU_YOK: Refund tutarları başarı durumu olmadan toplandı.');
  }
  if (orderTotal === null && expectedOrderTotal !== null) {
    reconciliationWarnings.push('SIPARIS_TOPLAMI_TURETILDI: Beklenen tahsilat net satış + vergi + kargo alanlarından türetildi.');
  }
  const paymentReconciliation: SalesSpecializedAnalysis['paymentReconciliation'] = paymentAmountIdx < 0 && effectiveRefundAmountIdx < 0
    ? null
    : {
        expectedOrderTotal: mixedCurrency || expectedOrderTotal === null ? null : round2(expectedOrderTotal),
        capturedPayments: mixedCurrency || capturedPayments === null ? null : round2(capturedPayments),
        declaredReturns: mixedCurrency || returns === null ? null : round2(returns),
        successfulRefunds: mixedCurrency || successfulRefunds === null ? null : round2(successfulRefunds),
        orderPaymentDifference: mixedCurrency || orderPaymentDifference === null ? null : round2(orderPaymentDifference),
        returnRefundDifference: mixedCurrency || returnRefundDifference === null ? null : round2(returnRefundDifference),
        matched: mixedCurrency || reconciliationComparisons.length === 0 ? null : reconciliationComparisons.every((value) => Math.abs(value) < 0.01),
        sourceColumns: {
          orderTotal: orderTotal !== null && revenueIdx >= 0 ? rawHeaders[revenueIdx] : null,
          paymentAmount: paymentAmountIdx < 0 ? null : rawHeaders[paymentAmountIdx],
          paymentId: paymentIdIdx < 0 ? null : rawHeaders[paymentIdIdx],
          paymentStatus: paymentStatusIdx < 0 ? null : rawHeaders[paymentStatusIdx],
          returnAmount: returnIdx < 0 ? null : rawHeaders[returnIdx],
          refundAmount: effectiveRefundAmountIdx < 0 ? null : rawHeaders[effectiveRefundAmountIdx],
          refundId: refundIdIdx < 0 ? null : rawHeaders[refundIdIdx],
          refundStatus: refundStatusIdx < 0 ? null : rawHeaders[refundStatusIdx]
        },
        warnings: reconciliationWarnings
      };

  // ── Ürün/varyant/kanal katkı kârlılığı ──────────────────────────────────
  const profitabilityWarnings: string[] = [];
  const numericByColumn = (index: number) => index < 0 ? [] : columnToNumbers(columnValues(body, index));
  const netLineValues = numericByColumn(netSalesIdx);
  const discountValues = numericByColumn(discountIdx);
  const returnValues = numericByColumn(returnIdx);
  const feeRowValues = new Map<number, Array<number | null>>(observedFeeColumns.map((index) => [index, numericByColumn(index)]));
  // Açık `net sales` alanı düzeltmeleri zaten içerir; aynı indirim/iadeyi
  // ikinci kez düşmeyiz. Net alan yoksa sipariş düzeyi düzeltme kanala yazılır.
  const orderScopedAdjustments = netSalesIdx >= 0
    ? []
    : [discountIdx, returnIdx].filter((index) => index >= 0 && metricScope(index) === 'order');
  const orderScopedFees = observedFeeColumns.filter((index) => metricScope(index) === 'order');
  const lineNetForRow = (rowIndex: number): number | null => {
    if (netSalesIdx >= 0 && metricScope(netSalesIdx) === 'line') return netLineValues[rowIndex] ?? null;
    const base = lineSalesValues[rowIndex];
    if (base === null) return null;
    const lineDiscount = discountIdx >= 0 && metricScope(discountIdx) === 'line' ? Math.abs(discountValues[rowIndex] ?? 0) : 0;
    const lineReturn = returnIdx >= 0 && metricScope(returnIdx) === 'line' ? Math.abs(returnValues[rowIndex] ?? 0) : 0;
    return base - lineDiscount - lineReturn;
  };
  const costForRow = (rowIndex: number): number | null => {
    const rawCost = costValues[rowIndex];
    if (rawCost === null || rawCost === undefined) return null;
    if (totalCostIdx >= 0) return rawCost;
    const quantity = qtyIdx < 0 ? null : quantityValues[rowIndex];
    return quantity === null || quantity === undefined ? null : rawCost * quantity;
  };
  type ProfitBucket = { units: number; hasUnits: boolean; netSales: number; returns: number; cogs: number; variableCosts: number };
  const newProfitBucket = (): ProfitBucket => ({ units: 0, hasUnits: false, netSales: 0, returns: 0, cogs: 0, variableCosts: 0 });
  const productBuckets = new Map<string, ProfitBucket>();
  const channelBuckets = new Map<string, ProfitBucket>();
  let allocatableRows = 0;
  let allocatedRows = 0;

  body.forEach((row, rowIndex) => {
    const net = lineNetForRow(rowIndex);
    if (net === null) return;
    allocatableRows += 1;
    const cost = costForRow(rowIndex);
    if (cost === null) return;
    allocatedRows += 1;
    const quantity = qtyIdx < 0 ? null : quantityValues[rowIndex] ?? null;
    const lineReturn = returnIdx >= 0 && metricScope(returnIdx) === 'line' ? Math.abs(returnValues[rowIndex] ?? 0) : 0;
    const lineVariableCosts = observedFeeColumns
      .filter((index) => metricScope(index) === 'line')
      .reduce((sum, index) => sum + Math.abs(feeRowValues.get(index)?.[rowIndex] ?? 0), 0);

    if (productIdx >= 0 && orderScopedAdjustments.length === 0 && orderScopedFees.length === 0) {
      const baseProduct = (row[productIdx] ?? '').trim() || 'Belirtilmemiş';
      const variant = variantIdx < 0 ? '' : (row[variantIdx] ?? '').trim();
      const product = variant ? `${baseProduct} · ${variant}` : baseProduct;
      const bucket = productBuckets.get(product) ?? newProfitBucket();
      bucket.netSales += net; bucket.returns += lineReturn; bucket.cogs += cost; bucket.variableCosts += lineVariableCosts;
      if (quantity !== null) { bucket.units += quantity; bucket.hasUnits = true; }
      productBuckets.set(product, bucket);
    }

    if (channelIdx >= 0) {
      const channel = (row[channelIdx] ?? '').trim() || 'Belirtilmemiş';
      const bucket = channelBuckets.get(channel) ?? newProfitBucket();
      bucket.netSales += net; bucket.returns += lineReturn; bucket.cogs += cost; bucket.variableCosts += lineVariableCosts;
      if (quantity !== null) { bucket.units += quantity; bucket.hasUnits = true; }
      channelBuckets.set(channel, bucket);
    }
  });

  // Sipariş düzeyi indirim/iade/kesintiler ürünlere dağıtılmaz. Kanal ise
  // sipariş üzerinde açıkça bulunduğunda ilgili kanala bir kez yazılabilir.
  if (channelIdx >= 0 && channelBuckets.size > 0) {
    const seen = new Set<string>();
    const applyOrderMetric = (index: number, kind: 'discount' | 'return' | 'fee') => {
      const values = numericByColumn(index);
      body.forEach((row, rowIndex) => {
        const value = values[rowIndex];
        if (value === null || value === undefined) return;
        const channel = (row[channelIdx] ?? '').trim() || 'Belirtilmemiş';
        const identity = `${index}:${orderKeys[rowIndex]}`;
        if (seen.has(identity)) return;
        seen.add(identity);
        const bucket = channelBuckets.get(channel);
        if (!bucket) return;
        const absolute = Math.abs(value);
        if (kind === 'discount') bucket.netSales -= absolute;
        if (kind === 'return') { bucket.netSales -= absolute; bucket.returns += absolute; }
        if (kind === 'fee') bucket.variableCosts += absolute;
      });
    };
    orderScopedAdjustments.forEach((index) => applyOrderMetric(index, index === returnIdx ? 'return' : 'discount'));
    orderScopedFees.forEach((index) => applyOrderMetric(index, 'fee'));
  }
  if (productIdx >= 0 && (orderScopedAdjustments.length > 0 || orderScopedFees.length > 0)) {
    profitabilityWarnings.push('SIPARIS_MALIYETI_URUNE_DAGITILMADI: Sipariş düzeyi indirim/iade/kesintiler ürünlere keyfî oranla paylaştırılmadı; ürün katkı tablosu üretilmedi.');
  }
  if (costIdx < 0 || allocatedRows < allocatableRows) {
    profitabilityWarnings.push('KARLILIK_MALIYET_KAPSAMI: Tam satır maliyeti olmadan eksik satırlar ürün/kanal katkı hesabına alınmadı.');
  }
  if (observedFeeColumns.length === 0) {
    profitabilityWarnings.push('DEGISKEN_KANAL_MALIYETI_YOK: Komisyon/kargo/reklam alanı bulunmadı; katkı kârı yalnızca net satış ve COGS kapsamındadır.');
  }
  const profitRows = (buckets: Map<string, ProfitBucket>, key: 'product' | 'channel') => [...buckets.entries()]
    .map(([label, data]) => {
      const contribution = data.netSales - data.cogs - data.variableCosts;
      return {
        [key]: label,
        units: data.hasUnits ? round2(data.units) : null,
        netSales: round2(data.netSales), returns: round2(data.returns), cogs: round2(data.cogs),
        variableCosts: round2(data.variableCosts), contributionProfit: round2(contribution),
        contributionMarginPct: data.netSales === 0 ? null : Math.round((contribution / data.netSales) * 1000) / 10
      };
    })
    .sort((left, right) => right.contributionProfit - left.contributionProfit)
    .slice(0, 20);
  const returnQuantityValues = numericByColumn(returnQuantityIdx);
  const returnReasonBuckets = new Map<string, { amount: number; amountKnown: boolean; units: number; unitsKnown: boolean; identities: Set<string> }>();
  if (returnReasonIdx >= 0) body.forEach((row, rowIndex) => {
    const reason = (row[returnReasonIdx] ?? '').trim();
    if (!reason) return;
    const identity = `${orderKeys[rowIndex]}:${reason}:${returnIdx >= 0 && metricScope(returnIdx) === 'line' ? rowIndex : 'order'}`;
    const bucket = returnReasonBuckets.get(reason) ?? { amount: 0, amountKnown: false, units: 0, unitsKnown: false, identities: new Set<string>() };
    if (bucket.identities.has(identity)) return;
    bucket.identities.add(identity);
    const amount = returnIdx < 0 ? null : returnValues[rowIndex] ?? null;
    const returnedUnits = returnQuantityIdx < 0 ? null : returnQuantityValues[rowIndex] ?? null;
    if (amount !== null) { bucket.amount += Math.abs(amount); bucket.amountKnown = true; }
    if (returnedUnits !== null) { bucket.units += Math.abs(returnedUnits); bucket.unitsKnown = true; }
    returnReasonBuckets.set(reason, bucket);
  });
  const byReturnReason: NonNullable<SalesSpecializedAnalysis['profitability']>['byReturnReason'] = [...returnReasonBuckets.entries()]
    .map(([reason, data]) => ({
      reason,
      returnAmount: data.amountKnown ? round2(data.amount) : null,
      returnedUnits: data.unitsKnown ? round2(data.units) : null,
      lineCount: data.identities.size
    }))
    .sort((left, right) => (right.returnAmount ?? right.returnedUnits ?? right.lineCount) - (left.returnAmount ?? left.returnedUnits ?? left.lineCount))
    .slice(0, 20);
  const profitability: SalesSpecializedAnalysis['profitability'] = mixedCurrency || (productBuckets.size === 0 && channelBuckets.size === 0 && byReturnReason.length === 0)
    ? null
    : {
        byProduct: profitRows(productBuckets, 'product') as SalesSpecializedAnalysis['profitability'] extends infer T ? T extends { byProduct: infer P } ? P : never : never,
        byChannel: profitRows(channelBuckets, 'channel') as SalesSpecializedAnalysis['profitability'] extends infer T ? T extends { byChannel: infer P } ? P : never : never,
        byReturnReason,
        allocationCoveragePct: allocatableRows === 0 ? 0 : Math.round((allocatedRows / allocatableRows) * 1000) / 10,
        warnings: profitabilityWarnings
      };

  const statusByOrder = new Map<string, string>();
  const statusPriority = (status: string): number => {
    const normalized = normalizeLabel(status);
    if (/cancel|iptal|void|failed|basarisiz/.test(normalized)) return 3;
    if (/refund|return|iade/.test(normalized)) return 2;
    return 1;
  };
  if (statusIdx >= 0) body.forEach((row, index) => {
    const status = (row[statusIdx] ?? '').trim();
    if (!status) return;
    const current = statusByOrder.get(orderKeys[index]);
    if (!current || statusPriority(status) > statusPriority(current)) statusByOrder.set(orderKeys[index], status);
  });
  const statusCounts = new Map<string, number>();
  for (const status of statusByOrder.values()) statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
  const cancelledOrderCount = statusIdx < 0 ? null : [...statusByOrder.values()].filter((status) => /cancel|iptal|void|failed|basarisiz/i.test(normalizeLabel(status))).length;
  const refundedOrderCount = statusIdx < 0 ? null : [...statusByOrder.values()].filter((status) => /refund|return|iade/i.test(normalizeLabel(status))).length;

  const topProductsPareto: SalesSpecializedAnalysis['topProductsPareto'] = [];
  if (hasRevenue && !mixedCurrency && productSales.size > 0) {
    // Standart Pareto: ürünler katkıya göre azalan sıralanır ve sınıf, üründen
    // ÖNCEKİ kümülatif paya göre verilir. Eski kod kümülatifi ürünü EKLEDİKTEN
    // SONRA değerlendiriyordu; cironun tek başına %95,2'sini yapan baskın ürün
    // 95 eşiğini aştığı için "C" sınıfına düşebiliyordu.
    const ranked = [...productSales.entries()].sort((a, b) => b[1] - a[1]);
    const positiveTotal = ranked
      .filter(([, value]) => value > 0)
      .reduce((sum, [, value]) => sum + value, 0);
    let cumulative = 0;
    let nonPositiveCount = 0;
    for (const [product, revenue] of ranked) {
      // Negatif/sıfır net ciro (iade baskın ürünler) ABC sıralamasına girmez;
      // davranış açıkça tanımlı: yalnız pozitif katkı sıralanır.
      if (revenue <= 0 || positiveTotal <= 0) { nonPositiveCount += 1; continue; }
      const sharePct = (revenue / positiveTotal) * 100;
      const cumulativeBefore = cumulative;
      cumulative += sharePct;
      topProductsPareto.push({
        product,
        revenue: round2(revenue),
        sharePct: Math.round(sharePct * 10) / 10,
        cumulativeSharePct: Math.round(cumulative * 10) / 10,
        abcClass: cumulativeBefore < 80 ? 'A' : cumulativeBefore < 95 ? 'B' : 'C'
      });
    }
    if (nonPositiveCount > 0) {
      warnings.push(`PARETO_NEGATIF_ATLANDI: ${nonPositiveCount} ürünün net cirosu sıfırın altında veya sıfır; ABC sınıflandırması yalnızca pozitif cirolu ürünler üzerinden yapıldı.`);
    }
  }

  const rfmSegments: SalesSpecializedAnalysis['rfmSegments'] = [];
  if (hasRevenue && !mixedCurrency && customers.size > 0 && dateIdx !== -1 && orderIdIdx !== -1) {
    const buckets: Record<string, { count: number; revenue: number }> = {
      Champions: { count: 0, revenue: 0 },
      Loyal: { count: 0, revenue: 0 },
      Potential: { count: 0, revenue: 0 },
      'At-Risk': { count: 0, revenue: 0 },
      Hibernating: { count: 0, revenue: 0 },
      Lost: { count: 0, revenue: 0 }
    };
    const latestPurchaseMs = [...customers.values()].reduce((latest, entry) => Math.max(latest, entry.lastPurchaseMs ?? Number.NEGATIVE_INFINITY), Number.NEGATIVE_INFINITY);
    const eligible = [...customers.values()].filter((entry) => entry.lastPurchaseMs !== null && Number.isFinite(latestPurchaseMs));
    const uniqueSorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
    const recencies = uniqueSorted(eligible.map((entry) => Math.max(0, (latestPurchaseMs - entry.lastPurchaseMs!) / 86_400_000)));
    const frequencies = uniqueSorted(eligible.map((entry) => entry.orderIds.size));
    const monetaryValues = uniqueSorted(eligible.map((entry) => [...entry.spendByOrder.values()].reduce((sum, value) => sum + value, 0)));
    const rankScore = (value: number, scale: number[], higherIsBetter: boolean, sameValueScore: number): number => {
      if (scale.length <= 1) return sameValueScore;
      const position = scale.indexOf(value) / (scale.length - 1);
      const quality = higherIsBetter ? position : 1 - position;
      return quality >= 0.66 ? 3 : quality >= 0.33 ? 2 : 1;
    };
    for (const entry of eligible) {
      const orderFrequency = entry.orderIds.size;
      const spend = [...entry.spendByOrder.values()].reduce((sum, value) => sum + value, 0);
      const recencyDays = Math.max(0, (latestPurchaseMs - entry.lastPurchaseMs!) / 86_400_000);
      const recencyScore = rankScore(recencyDays, recencies, false, 3);
      const frequencyScore = rankScore(orderFrequency, frequencies, true, 1);
      const monetaryScore = rankScore(spend, monetaryValues, true, 2);
      let segment: keyof typeof buckets;
      if (recencyScore === 3 && frequencyScore === 3 && monetaryScore >= 2) segment = 'Champions';
      else if (recencyScore >= 2 && frequencyScore === 3) segment = 'Loyal';
      else if (recencyScore === 3) segment = 'Potential';
      else if (recencyScore === 1 && frequencyScore >= 2) segment = 'At-Risk';
      else if (recencyScore === 1 && frequencyScore === 1) segment = 'Lost';
      else segment = 'Hibernating';
      buckets[segment].count += 1;
      buckets[segment].revenue += spend;
    }
    for (const [segment, data] of Object.entries(buckets)) {
      rfmSegments.push({
        segment: segment as SalesSpecializedAnalysis['rfmSegments'][number]['segment'],
        count: data.count,
        percentage: eligible.length === 0 ? 0 : Math.round((data.count / eligible.length) * 1000) / 10,
        totalRevenue: round2(data.revenue)
      });
    }
  }

  /**
   * Cohort elde tutma **gerçek veriden** hesaplanır: bir ay içinde ilk kez
   * görülen müşterilerden kaçı sonraki aylarda tekrar alışveriş yapmış.
   * Önceki sürüm burada rastgele sayı üretiyordu.
   */
  const cohorts: SalesSpecializedAnalysis['cohorts'] = [];
  if (customers.size > 0 && dateIdx !== -1) {
    const firstMonthOf = new Map<string, string>();
    for (const [customer, entry] of customers.entries()) {
      const sorted = [...entry.months].sort();
      if (sorted.length > 0) firstMonthOf.set(customer, sorted[0]);
    }
    const groups = new Map<string, string[]>();
    for (const [customer, month] of firstMonthOf.entries()) {
      if (!groups.has(month)) groups.set(month, []);
      groups.get(month)!.push(customer);
    }
    const allMonths = [...new Set([...firstMonthOf.values()])].sort();
    for (const cohortMonth of allMonths.slice(0, 6)) {
      const members = groups.get(cohortMonth) ?? [];
      if (members.length === 0) continue;
      const monthIndex = allMonths.indexOf(cohortMonth);
      const retention: number[] = [];
      for (let offset = 0; offset < 3; offset += 1) {
        const targetMonth = allMonths[monthIndex + offset];
        if (!targetMonth) break;
        const active = members.filter((customer) => customers.get(customer)?.months.has(targetMonth)).length;
        retention.push(Math.round((active / members.length) * 100));
      }
      cohorts.push({ cohortPeriod: cohortMonth, initialCustomers: members.length, retentionByPeriod: retention });
    }
  } else if (customerIdx !== -1 && dateIdx === -1) {
    warnings.push('TARIH_KOLONU_YOK: Tarih kolonu bulunmadığı için RFM recency ve cohort (elde tutma) analizi üretilemedi.');
  }

  const primarySales = netSales ?? (hasRevenue ? totalSales : null);
  // Ortalama sipariş değeri, cirosu gerçekten sayılmış siparişler üzerinden.
  //
  // Önceki hâli `primarySales / orderCount` idi; pay ciro okunabilen TÜM
  // satırlardan, payda ise sipariş kimliği olan TÜM siparişlerden geliyordu.
  // İki küme çakışmadığında sonuç iki yönde de bozuluyordu — ölçüldü
  // (100 satır, her birinde ciro 100, doğru cevap her durumda 100):
  //   ciro her satırda, kimlik yalnız 20 satırda -> AOV 500  (5 kat şişme)
  //   kimlik her satırda, ciro yalnız 20 satırda -> AOV  20  (5 kat düşme)
  //
  // `identifiedOrderRevenue`, gerçek sipariş kimliğine bağlanabilen ve
  // sayılmış ciro; `ordersWithRevenue` ise o cironun geldiği sipariş sayısı.
  // Net satış düzeltmesi (iade/iskonto) uygulanmışsa aynı oranla ölçeklenir,
  // böylece AOV net tabanda kalır. Kapsam tam olduğunda ifade birebir
  // `primarySales / orderCount`'a indirgenir.
  const ordersWithRevenue = [...countedRevenueOrders].filter((key) => !key.startsWith('__satir_')).length;
  const unattributedRevenue = round2(totalSales - identifiedOrderRevenue);
  const averageOrderValue = primarySales === null || ordersWithRevenue === 0 || totalSales === 0
    ? null
    : round2((primarySales * (identifiedOrderRevenue / totalSales)) / ordersWithRevenue);
  if (averageOrderValue !== null && unattributedRevenue > 0) {
    warnings.push(
      `SIPARISSIZ_CIRO: Sipariş numarası olmayan satırlarda ${unattributedRevenue} tutarında ciro var; `
      + 'bu tutar hiçbir siparişe atfedilemediği için ortalama sipariş değeri hesabına katılmadı.'
    );
  }
  if (averageOrderValue !== null && orderCount > ordersWithRevenue) {
    warnings.push(
      `CIROSUZ_SIPARIS: ${orderCount} siparişin ${orderCount - ordersWithRevenue} tanesinde ciro okunamadı; `
      + 'ortalama sipariş değeri cirosu bilinen ' + `${ordersWithRevenue} sipariş üzerinden hesaplandı.`
    );
  }
  const monetary = (value: number | null): number | null => mixedCurrency ? null : value;
  return {
    totalSales: monetary(primarySales === null ? null : round2(primarySales)),
    totalOrders: orderCount,
    averageOrderValue: monetary(averageOrderValue),
    commerceSummary: {
      salesBasis,
      orderCount,
      lineItemCount: body.length,
      unitsSold: unitsSold === null ? null : round2(unitsSold),
      grossSales: monetary(grossSales === null ? null : round2(grossSales)),
      discounts: monetary(discounts === null ? null : round2(discounts)),
      returns: monetary(returns === null ? null : round2(returns)),
      netSales: monetary(netSales === null ? null : round2(netSales)),
      tax: monetary(tax === null ? null : round2(tax)),
      shipping: monetary(shipping === null ? null : round2(shipping)),
      orderTotal: monetary(orderTotal === null ? null : round2(orderTotal)),
      costOfGoodsSold: monetary(costOfGoodsSold === null ? null : round2(costOfGoodsSold)),
      grossProfit: monetary(grossProfit === null ? null : round2(grossProfit)),
      grossMarginPct: mixedCurrency || grossMarginPct === null ? null : Math.round(grossMarginPct * 10) / 10,
      costCoveragePct,
      cancelledOrderCount,
      refundedOrderCount,
      returnOrderRatePct: refundedOrderCount === null || orderCount === 0 ? null : Math.round((refundedOrderCount / orderCount) * 1000) / 10,
      currencies,
      reportingCurrency: currencies.length === 1 ? currencies[0] : null,
      statusBreakdown: [...statusCounts.entries()].map(([status, count]) => ({ status, orderCount: count })).sort((a, b) => b.orderCount - a.orderCount),
      sourceColumns: {
        orderId: orderIdIdx < 0 ? null : rawHeaders[orderIdIdx],
        status: statusIdx < 0 ? null : rawHeaders[statusIdx],
        grossSales: grossSalesIdx < 0 ? (unitPriceIdx >= 0 && qtyIdx >= 0 ? `${rawHeaders[unitPriceIdx]} × ${rawHeaders[qtyIdx]}` : null) : rawHeaders[grossSalesIdx],
        discount: discountIdx < 0 ? null : rawHeaders[discountIdx],
        returnAmount: returnIdx < 0 ? null : rawHeaders[returnIdx],
        tax: taxIdx < 0 ? null : rawHeaders[taxIdx],
        shipping: shippingIdx < 0 ? null : rawHeaders[shippingIdx],
        cost: costIdx < 0 ? null : rawHeaders[costIdx],
        currency: currencyIdx < 0 ? null : rawHeaders[currencyIdx]
      }
    },
    marketplaceSettlement,
    paymentReconciliation,
    profitability,
    topProductsPareto,
    rfmSegments,
    cohorts,
    sourceColumns: {
      revenue: revenueIdx === -1
        ? hasDerivedLineRevenue ? `${rawHeaders[unitPriceIdx]} × ${rawHeaders[qtyIdx]}` : null
        : rawHeaders[revenueIdx],
      quantity: qtyIdx === -1 ? null : rawHeaders[qtyIdx],
      product: productIdx === -1 ? null : rawHeaders[productIdx],
      customer: customerIdx === -1 ? null : rawHeaders[customerIdx],
      date: dateIdx === -1 ? null : rawHeaders[dateIdx]
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}
