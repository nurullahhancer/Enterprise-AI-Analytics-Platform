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

import { columnToNumbers, columnToDates, normalizeLabel, parseCsvShared, toNumber } from '../../ml/parser';
import type { SalesSpecializedAnalysis } from '../types';

/** Satır toplamı gibi görünen kolonlar; birim fiyat ve vergi bilerek dışarıda. */
const REVENUE_PATTERNS = [
  /(^| )(total|toplam)( |$)/,
  /genel toplam|net tutar|satir toplam|line total|amount|tutar|ciro|revenue|gelir|hasilat|sales amount/
];
const REVENUE_EXCLUDE = /birim|unit|kdv|vergi|tax|vat|maliyet|cost|iskonto|indirim|discount|oran|rate|margin|marj|yuzde|percent/;

const QUANTITY_PATTERN = /(^| )(adet|miktar|quantity|qty|units)( |$)/;
const PRODUCT_PATTERN = /urun|product|item|sku|malzeme|stok adi|mal|kategori|category|hizmet/;
const CUSTOMER_PATTERN = /musteri|customer|client|alici|cari|user|uye|member/;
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

/**
 * Ciro kolonunu seçer. Aday birden fazlaysa **toplamı en büyük** olan kazanır:
 * satır toplamı, birim fiyattan da vergiden de büyüktür.
 */
function pickRevenueColumn(headers: string[], body: string[][]): number {
  const candidates: Array<{ index: number; total: number }> = [];
  headers.forEach((header, index) => {
    if (REVENUE_EXCLUDE.test(header)) return;
    if (!REVENUE_PATTERNS.some((pattern) => pattern.test(header))) return;
    const total = columnToNumbers(columnValues(body, index)).reduce((sum, value) => sum + (value ?? 0), 0);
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
      : nonEmpty.filter((value) => toNumber(value) !== null).length / nonEmpty.length;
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
    topProductsPareto: [],
    rfmSegments: [],
    cohorts: [],
    sourceColumns: { revenue: null, quantity: null, product: null, customer: null, date: null },
    rowsAnalyzed: 0,
    rowsSkipped: 0,
    warnings
  };
}

export function analyzeSalesDataset(fileContent: string): SalesSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) return emptyResult(['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.']);

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);

  const revenueIdx = pickRevenueColumn(headers, body);
  const qtyIdx = findColumnIndex(headers, (header) => QUANTITY_PATTERN.test(header));
  const productIdx = findColumnIndex(headers, (header) => PRODUCT_PATTERN.test(header));
  const customerIdx = pickCustomerColumn(headers, body);
  const dateIdx = findColumnIndex(headers, (header) => /tarih|date|zaman/.test(header));

  // Sayilar kolon basina tek bir ayrac karariyla cozulur; deger bazinda karar
  // vermek gercek veride cironun 580 kat sismesine yol acmisti.
  const revenueValues = revenueIdx === -1 ? [] : columnToNumbers(columnValues(body, revenueIdx));

  const warnings: string[] = [];

  if (revenueIdx === -1) {
    // Ciro bilinmiyorsa uydurulmaz. Adet toplamı yine de bilgi verir ama
    // "ciro" diye sunulmaz.
    warnings.push('CIRO_KOLONU_YOK: Satır toplamı/tutar anlamına gelen bir kolon bulunamadı; ciro ve ortalama sepet hesaplanamadı.');
  }
  if (customerIdx === -1) {
    warnings.push('MUSTERI_KOLONU_YOK: Müşteri kimliği içeren bir kolon bulunamadı; RFM segmentleri ve cohort analizi üretilemedi.');
  }
  if (productIdx === -1) {
    warnings.push('URUN_KOLONU_YOK: Ürün/kategori kolonu bulunamadı; ürün kırılımı üretilemedi.');
  }

  let totalSales = 0;
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  const productSales = new Map<string, number>();
  const customers = new Map<string, { orders: number; spend: number; months: Set<string> }>();

  // Tarih sırası kolon bütünüyle bir kez belirlenir.
  const dateValues = dateIdx === -1 ? null : columnToDates(body.map((row) => row[dateIdx] ?? ''));
  body.forEach((row, rowIndex) => {
    const revenue = revenueIdx === -1 ? null : revenueValues[rowIndex];
    if (revenueIdx !== -1 && (revenue === null || revenue === undefined)) {
      rowsSkipped += 1;
      return;
    }
    rowsAnalyzed += 1;
    const value = revenue ?? 0;
    totalSales += value;

    if (productIdx !== -1) {
      const product = (row[productIdx] ?? '').trim() || 'Belirtilmemiş';
      productSales.set(product, (productSales.get(product) ?? 0) + value);
    }

    if (customerIdx !== -1) {
      const customer = (row[customerIdx] ?? '').trim();
      if (customer) {
        const entry = customers.get(customer) ?? { orders: 0, spend: 0, months: new Set<string>() };
        entry.orders += 1;
        entry.spend += value;
        if (dateIdx !== -1) {
          const parsed = dateValues ? dateValues[rowIndex] : null;
          if (parsed) entry.months.add(`${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}`);
        }
        customers.set(customer, entry);
      }
    }
  });

  if (rowsSkipped > 0) {
    warnings.push(`SAYISAL_OLMAYAN_SATIR: ${rowsSkipped} satırda tutar sayıya çevrilemediği için satır atlandı.`);
  }

  const hasRevenue = revenueIdx !== -1 && rowsAnalyzed > 0;
  const round2 = (value: number) => Math.round(value * 100) / 100;

  const topProductsPareto: SalesSpecializedAnalysis['topProductsPareto'] = [];
  if (hasRevenue && productSales.size > 0) {
    let cumulative = 0;
    for (const [product, revenue] of [...productSales.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
      const sharePct = totalSales > 0 ? (revenue / totalSales) * 100 : 0;
      cumulative += sharePct;
      topProductsPareto.push({
        product,
        revenue: round2(revenue),
        sharePct: Math.round(sharePct * 10) / 10,
        cumulativeSharePct: Math.round(cumulative * 10) / 10,
        abcClass: cumulative <= 80 ? 'A' : cumulative <= 95 ? 'B' : 'C'
      });
    }
  }

  const rfmSegments: SalesSpecializedAnalysis['rfmSegments'] = [];
  if (hasRevenue && customers.size > 0) {
    const buckets: Record<string, { count: number; revenue: number }> = {
      Champions: { count: 0, revenue: 0 },
      Loyal: { count: 0, revenue: 0 },
      Potential: { count: 0, revenue: 0 },
      'At-Risk': { count: 0, revenue: 0 },
      Hibernating: { count: 0, revenue: 0 },
      Lost: { count: 0, revenue: 0 }
    };
    const averageSpend = totalSales / customers.size;
    for (const entry of customers.values()) {
      let segment: keyof typeof buckets;
      if (entry.orders >= 4 && entry.spend >= averageSpend * 1.5) segment = 'Champions';
      else if (entry.orders >= 3) segment = 'Loyal';
      else if (entry.orders === 2) segment = 'Potential';
      else if (entry.spend > averageSpend) segment = 'At-Risk';
      else segment = 'Hibernating';
      buckets[segment].count += 1;
      buckets[segment].revenue += entry.spend;
    }
    for (const [segment, data] of Object.entries(buckets)) {
      rfmSegments.push({
        segment: segment as SalesSpecializedAnalysis['rfmSegments'][number]['segment'],
        count: data.count,
        percentage: Math.round((data.count / customers.size) * 1000) / 10,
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
    warnings.push('TARIH_KOLONU_YOK: Tarih kolonu bulunamadığı için cohort (elde tutma) analizi üretilemedi.');
  }

  return {
    totalSales: hasRevenue ? round2(totalSales) : null,
    totalOrders: body.length,
    averageOrderValue: hasRevenue && rowsAnalyzed > 0 ? round2(totalSales / rowsAnalyzed) : null,
    topProductsPareto,
    rfmSegments,
    cohorts,
    sourceColumns: {
      revenue: revenueIdx === -1 ? null : rawHeaders[revenueIdx],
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
