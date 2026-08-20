import { parseCsvShared, normalizeLabel, columnToNumbers, columnToDates } from '../../ml/parser';
import type { FinancialSpecializedAnalysis } from '../types';

/**
 * Muhasebe/finans veri setleri için deterministik hesaplama motoru.
 *
 * Tasarım kuralı: **veri yoksa metrik de yoktur.** Sonuç doğrudan LLM'e
 * "sunucuda hesaplanmış kanıt" olarak veriliyor; bu yüzden eksik maliyet
 * verisini 0 sayıp %100 brüt marj üretmek yerine ilgili alanlar `null` döner
 * ve nedeni `warnings` içine yazılır.
 *
 * Sayı ve tarih ayrıştırması `ml/parser`'ın test edilmiş yardımcılarına
 * devredilmiştir; bu modül kendi ayrıştırıcısını yazmaz (eski yerel
 * `parseNum`, "10.5" değerini binlik ayracı sanıp 105'e çeviriyordu).
 */

type ColumnRole =
  | 'revenueNet' | 'revenueGross' | 'cost' | 'costType'
  | 'taxRate' | 'taxAmount' | 'documentDate' | 'paymentDate';

interface ColumnMatch {
  index: number;
  header: string;
}

/**
 * Kolon eşleştirme, ilk eşleşen kelimeyi değil **en spesifik** kalıbı seçer:
 * "kdv_orani" ile "kdv_tutari" arasındaki fark büyüklük tahminiyle değil
 * kolon adıyla çözülür, çünkü 90 TL matrah üzerindeki 18 TL'lik KDV tutarı
 * büyüklük bakımından bir orandan ayırt edilemez.
 */
const COLUMN_PATTERNS: Array<{ role: ColumnRole; patterns: RegExp[] }> = [
  {
    role: 'paymentDate',
    patterns: [/^tahsilat_?tarihi?$/, /^odeme_?tarihi?$/, /^payment_?date$/, /^paid_?at$/, /tahsil_tarih/, /odendi_tarih/]
  },
  {
    role: 'documentDate',
    patterns: [/^tarih$/, /^belge_?tarihi?$/, /^fatura_?tarihi?$/, /^islem_?tarihi?$/, /^date$/, /^invoice_?date$/, /tarih/, /date/]
  },
  {
    role: 'taxRate',
    patterns: [/^kdv_?orani?$/, /^vergi_?orani?$/, /^tax_?rate$/, /kdv_oran/, /vergi_oran/, /tax_rate/, /kdv_?%$/]
  },
  {
    role: 'taxAmount',
    patterns: [/^kdv_?tutari?$/, /^kdv$/, /^vergi_?tutari?$/, /^tax_?amount$/, /^vat$/, /kdv_tutar/, /vergi_tutar/, /tax_amount/]
  },
  {
    role: 'costType',
    patterns: [/^gider_?turu$/, /^maliyet_?turu$/, /^cost_?type$/, /gider_tur/, /maliyet_tur/, /cost_type/]
  },
  {
    role: 'cost',
    patterns: [/^maliyet$/, /^gider$/, /^cost$/, /^expense$/, /^alis_?fiyati?$/, /^cogs$/, /maliyet/, /gider/, /^cost_/, /expense/, /alis_fiyat/]
  },
  {
    role: 'revenueNet',
    patterns: [/^matrah$/, /^kdv_?haric_?tutar$/, /^net_?matrah$/, /matrah/, /kdv_haric/]
  },
  {
    role: 'revenueGross',
    patterns: [
      /^ciro$/, /^gelir$/, /^revenue$/, /^satis(_tutari?)?$/, /^net_?tutar$/, /^toplam_?tutar$/,
      /^genel_?toplam$/, /^total(_amount)?$/, /^odenen(_tutar)?$/, /^tutar$/,
      /^ciro/, /^gelir/, /revenue/, /net_tutar/, /toplam_tutar/, /^satis/
    ]
  }
];

/**
 * `normalizeLabel` alfanümerik olmayan her şeyi boşluğa çevirir ("kdv_orani"
 * → "kdv orani"). Kalıpları okunur tutmak için boşlukları alt çizgiye geri
 * çeviriyoruz. Eski sürüm bunu atladığı için `includes('net_tutar')` gibi
 * kontroller hiçbir zaman eşleşmiyordu.
 */
function canonicalHeader(raw: string): string {
  return normalizeLabel(raw).replace(/\s+/g, '_');
}

function matchColumns(headers: string[]): Partial<Record<ColumnRole, ColumnMatch>> {
  const found: Partial<Record<ColumnRole, ColumnMatch>> = {};
  const taken = new Set<number>();

  for (const { role, patterns } of COLUMN_PATTERNS) {
    for (const pattern of patterns) {
      const index = headers.findIndex((header, position) => !taken.has(position) && pattern.test(header));
      if (index !== -1) {
        found[role] = { index, header: headers[index] };
        taken.add(index);
        break;
      }
    }
  }
  return found;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function monthKeyOf(date: Date | null): string | null {
  if (!date) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function emptyResult(warning: string): FinancialSpecializedAnalysis {
  return {
    totalRevenue: 0,
    totalCost: null,
    grossProfit: null,
    grossMarginPct: null,
    totalTaxKdv: null,
    cashRunwayMonths: null,
    flowBasis: 'accrual',
    monthlyCashFlow: [],
    breakEvenPoint: null,
    revenueBasis: 'unknown',
    sourceColumns: { revenue: null, cost: null, tax: null, date: null, dateKind: null },
    rowsAnalyzed: 0,
    rowsSkipped: 0,
    warnings: [warning]
  };
}

export function analyzeFinancialDataset(fileContent: string): FinancialSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return emptyResult('VERI_YOK: Veri setinde başlık dışında satır bulunamadı.');
  }

  const headers = rows[0].map(canonicalHeader);
  const body = rows.slice(1);
  const columns = matchColumns(headers);
  const warnings: string[] = [];

  // Ciro tabanı: matrah (KDV hariç) varsa o tercih edilir, çünkü ciroyu KDV
  // dahil tutardan okumak cirodan KDV kadar fazla göstermek demektir.
  const revenueColumn = columns.revenueNet ?? columns.revenueGross;
  const revenueBasis: FinancialSpecializedAnalysis['revenueBasis'] = columns.revenueNet
    ? 'net_of_tax'
    : columns.revenueGross
      ? 'gross_of_tax'
      : 'unknown';

  if (!revenueColumn) {
    return emptyResult('CIRO_KOLONU_YOK: Ciro/matrah/tutar anlamına gelen bir kolon bulunamadı.');
  }
  if (revenueBasis === 'gross_of_tax' && (columns.taxRate || columns.taxAmount)) {
    warnings.push('CIRO_KDV_DAHIL: Ciro KDV dahil tutardan okundu; KDV hariç matrah kolonu bulunamadı.');
  }

  const costColumn = columns.cost ?? null;
  const hasCostData = costColumn !== null;
  if (!hasCostData) {
    warnings.push('MALIYET_VERISI_YOK: Maliyet/gider kolonu bulunmadığı için brüt kâr, marj ve başabaş noktası hesaplanmadı.');
  }

  const taxColumn = columns.taxAmount ?? columns.taxRate ?? null;
  const taxIsRate = !columns.taxAmount && Boolean(columns.taxRate);

  // Tahsilat tarihi varsa akış gerçekten nakit bazlıdır; yoksa fatura tarihine
  // dayanır ve bu "nakit akışı" değil tahakkuktur. İkisini aynı ada koymak
  // vadeli satışta yanıltıcı olur.
  const dateColumn = columns.paymentDate ?? columns.documentDate ?? null;
  const flowBasis: FinancialSpecializedAnalysis['flowBasis'] = columns.paymentDate ? 'cash' : 'accrual';
  if (!dateColumn) {
    warnings.push('TARIH_KOLONU_YOK: Tarih kolonu bulunamadığı için aylık akış hesaplanmadı.');
  } else if (flowBasis === 'accrual') {
    warnings.push('TAHAKKUK_BAZI: Aylık akış fatura/belge tarihine göre hesaplandı; tahsilat tarihi bilinmediği için gerçek nakit akışı değildir.');
  }

  let totalRevenue = 0;
  let totalCost = 0;
  let totalTax = 0;
  let fixedCost = 0;
  let variableCost = 0;
  let unclassifiedCost = 0;
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  let unparsableDates = 0;
  let taxMismatches = 0;

  const monthly = new Map<string, { inflow: number; outflow: number; tax: number }>();

  /**
   * Sayısal kolonlar **kolon bütünü** olarak çözülür.
   *
   * Ölçüldü: satır satır okunduğunda "12.50" ondalık, "1.234" binlik ayracı
   * sanılıyordu; aynı dosyada toplam ciro 47,93 yerine 4.677,30 çıkıyordu.
   * Bu ekran muhasebe verisinin gösterildiği yer — 97 katlık bir sapma
   * kullanıcının kâr/zarar okumasını tamamen bozar.
   */
  const columnValues = (index: number) => columnToNumbers(body.map((row) => row[index] ?? ''));
  const revenueValues = columnValues(revenueColumn.index);
  const costValues = costColumn ? columnValues(costColumn.index) : null;
  const taxValues = taxColumn ? columnValues(taxColumn.index) : null;
  const grossValues = columns.revenueGross ? columnValues(columns.revenueGross.index) : null;
  // Gün/ay sırası da kolon bütünüyle belirlenir: aa/gg/yyyy biçimli bir
  // dosyada satır satır okumak, üç aylık veriyi on iki aya yayıyordu.
  const dateValues = dateColumn ? columnToDates(body.map((row) => row[dateColumn.index] ?? '')) : null;

  for (const [rowIndex, row] of body.entries()) {
    if (row.every((cell) => !cell || !cell.trim())) continue;

    const revenue = revenueValues[rowIndex];
    if (revenue === null) {
      rowsSkipped += 1;
      continue;
    }
    rowsAnalyzed += 1;
    totalRevenue += revenue;

    const cost = costValues ? costValues[rowIndex] : null;
    if (cost !== null) {
      totalCost += cost;
      if (columns.costType) {
        const kind = normalizeLabel(row[columns.costType.index] || '');
        if (/sabit|fixed/.test(kind)) fixedCost += cost;
        else if (/degisken|variable/.test(kind)) variableCost += cost;
        else unclassifiedCost += cost;
      }
    }

    let tax: number | null = null;
    if (taxColumn) {
      const rawTax = taxValues ? taxValues[rowIndex] : null;
      if (rawTax !== null) {
        tax = taxIsRate ? (revenue * rawTax) / 100 : rawTax;
        totalTax += tax;
      }
    }

    // Tutarlılık denetimi: matrah + KDV, net tutarı vermeli. Vermiyorsa
    // kolonlardan biri beklediğimiz anlamda değildir; sonucu sessizce
    // kabul etmek yerine uyarı üretiriz.
    if (columns.revenueNet && columns.revenueGross && tax !== null) {
      const gross = grossValues ? grossValues[rowIndex] : null;
      if (gross !== null && Math.abs(revenue + tax - gross) > Math.max(0.02, Math.abs(gross) * 0.01)) {
        taxMismatches += 1;
      }
    }

    if (dateColumn) {
      const key = monthKeyOf(dateValues ? dateValues[rowIndex] : null);
      if (!key) {
        unparsableDates += 1;
      } else {
        const bucket = monthly.get(key) || { inflow: 0, outflow: 0, tax: 0 };
        bucket.inflow += revenue;
        bucket.outflow += cost ?? 0;
        bucket.tax += tax ?? 0;
        monthly.set(key, bucket);
      }
    }
  }

  if (rowsSkipped > 0) {
    warnings.push(`SAYISAL_OLMAYAN_SATIR: ${rowsSkipped} satırda ciro değeri sayıya çevrilemediği için satır atlandı.`);
  }
  if (unparsableDates > 0) {
    warnings.push(`TARIH_COZUMLENEMEDI: ${unparsableDates} satırın tarihi tanınmadığı için aylık akışa dahil edilmedi.`);
  }
  if (taxMismatches > 0) {
    warnings.push(`KDV_TUTARSIZ: ${taxMismatches} satırda matrah + KDV, net tutara eşit değil; kolon eşleştirmesi doğrulanmalı.`);
  }
  if (rowsAnalyzed === 0) {
    return emptyResult('SAYISAL_VERI_YOK: Hiçbir satırda geçerli bir ciro değeri bulunamadı.');
  }

  const monthlyCashFlow = Array.from(monthly.entries())
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([month, flow]) => ({
      month,
      inflow: round2(flow.inflow),
      outflow: round2(flow.outflow),
      tax: round2(flow.tax),
      // KDV bir gider değil, tahsil edilip devlete aktarılan bir yükümlülüktür;
      // bu yüzden maliyetle toplanmaz, ayrı kalemde net'ten düşülür.
      net: round2(flow.inflow - flow.outflow - flow.tax)
    }));

  const grossProfit = hasCostData ? round2(totalRevenue - totalCost) : null;
  const grossMarginPct = hasCostData && totalRevenue !== 0
    ? Math.round(((totalRevenue - totalCost) / totalRevenue) * 1000) / 10
    : null;

  // Başabaş noktası = sabit maliyet / katkı payı oranı. Bu yalnızca sabit ve
  // değişken maliyet ayrıştırılabildiğinde tanımlıdır; eski sürüm toplam
  // maliyeti sabit maliyet sanıp bir sayı üretiyordu — o sayının finansal bir
  // karşılığı yoktu.
  let breakEvenPoint: number | null = null;
  if (hasCostData && columns.costType && fixedCost > 0 && totalRevenue > 0) {
    const contributionMarginRatio = (totalRevenue - variableCost) / totalRevenue;
    if (contributionMarginRatio > 0) {
      breakEvenPoint = round2(fixedCost / contributionMarginRatio);
      if (unclassifiedCost > 0) {
        warnings.push(`BASABAS_KISMI: ${round2(unclassifiedCost)} tutarındaki maliyet sabit/değişken olarak sınıflanmadığı için başabaş hesabına girmedi.`);
      }
    } else {
      warnings.push('BASABAS_HESAPLANAMADI: Katkı payı sıfır veya negatif olduğu için başabaş noktası tanımlı değil.');
    }
  } else if (hasCostData) {
    warnings.push('BASABAS_HESAPLANAMADI: Sabit/değişken maliyet ayrımı (ör. "gider_turu" kolonu) olmadan başabaş noktası hesaplanamaz.');
  }

  // Nakit runway, dönem başı nakit mevcudunu gerektirir; brüt kâr nakit
  // değildir. Bilanço/kasa verisi olmadan tahmin üretmiyoruz.
  const cashRunwayMonths = null;
  warnings.push('RUNWAY_HESAPLANAMADI: Nakit mevcudu (kasa/banka bakiyesi) verisi olmadan nakit tükenme süresi hesaplanamaz.');

  return {
    totalRevenue: round2(totalRevenue),
    totalCost: hasCostData ? round2(totalCost) : null,
    grossProfit,
    grossMarginPct,
    totalTaxKdv: taxColumn ? round2(totalTax) : null,
    cashRunwayMonths,
    flowBasis,
    monthlyCashFlow,
    breakEvenPoint,
    revenueBasis,
    sourceColumns: {
      // Kullanıcı hangi kolonun okunduğunu kendi dosyasındaki hâliyle görsün
      // diye ham başlık döndürülür, normalize edilmiş biçim değil.
      revenue: rows[0][revenueColumn.index] ?? revenueColumn.header,
      cost: costColumn ? rows[0][costColumn.index] ?? costColumn.header : null,
      tax: taxColumn ? rows[0][taxColumn.index] ?? taxColumn.header : null,
      date: dateColumn ? rows[0][dateColumn.index] ?? dateColumn.header : null,
      dateKind: dateColumn ? (columns.paymentDate ? 'payment' : 'document') : null
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}
