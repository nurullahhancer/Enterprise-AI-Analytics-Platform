/**
 * Müşteri kaybı (churn) alan analizi.
 *
 * HR motorundaki disiplin aynen uygulanır: churn etiketi, kıdem veya aylık
 * ücret kolonu yoksa ilgili metrik null döner ve nedeni warnings'e yazılır;
 * hiçbir oran veya risk sınıfı sabit bir varsayımdan uydurulmaz. Risk eşiği
 * veri setinin kendi dağılımından (alt/üst çeyrek) türetilir.
 */

import { columnToNumbers, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { ChurnSpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndexOrFallback } from '../semanticMapper';

const CUSTOMER_ID_PATTERN = /customer ?id|client id|account id|musteri no|musteri id|hesap no/;
const CHURN_FLAG_PATTERN = /^churn$|churned|exited|attrition flag|cayma|musteri kaybi|kayip/;
const TENURE_PATTERN = /tenure|subscription length|kidem|abonelik suresi|uyelik suresi/;
const CONTRACT_PATTERN = /contract|tariff plan|sozlesme tipi|sozlesme turu|tarife plani/;
const MONTHLY_CHARGE_PATTERN = /monthly ?charges?|charge amount|aylik ucret|aylik tutar/;
const TOTAL_CHARGE_PATTERN = /total ?charges?|toplam tutar|toplam ucret/;

function columnValues(body: string[][], index: number): string[] {
  return index < 0 ? [] : body.map((row) => (row[index] ?? '').trim());
}

function findIndex(headers: string[], pattern: RegExp): number {
  return headers.findIndex((header) => pattern.test(header));
}

function quantile(sortedValues: number[], fraction: number): number | null {
  if (sortedValues.length === 0) return null;
  const position = (sortedValues.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedValues[lower];
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (position - lower);
}

/** Churn etiketini boolean'a çözer; tanınmayan/boş değer null (bilinmiyor) kalır. */
function resolveChurnFlag(raw: string): boolean | null {
  const value = raw.trim().toLocaleLowerCase('tr-TR');
  if (value === '') return null;
  if (['1', 'true', 'yes', 'evet', 'churned', 'churn', 'kaybedildi', 'ayrildi', 'exited'].includes(value)) return true;
  if (['0', 'false', 'no', 'hayir', 'kalan', 'retained', 'stayed'].includes(value)) return false;
  return null;
}

function average(values: number[]): number | null {
  return values.length === 0 ? null : Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 100) / 100;
}

export function analyzeChurnDataset(fileContent: string, semanticMapping?: SemanticColumnMapping): ChurnSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return {
      totalCustomers: 0,
      customerCountBasis: 'row_count',
      churnRate: null,
      labeledCustomers: 0,
      churnLabelCoverage: null,
      avgTenureChurned: null,
      avgTenureRetained: null,
      avgMonthlyChargeChurned: null,
      avgMonthlyChargeRetained: null,
      revenueAtRiskMonthly: null,
      churnByContractType: [],
      riskSegments: [],
      sourceColumns: { customerId: null, churnFlag: null, tenure: null, contractType: null, monthlyCharge: null, totalCharge: null },
      rowsAnalyzed: 0,
      rowsSkipped: 0,
      warnings: ['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.']
    };
  }

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);

  const mappedIndex = (field: string, fallback: number): number =>
    semanticColumnIndexOrFallback(semanticMapping, field, rawHeaders, fallback);

  const customerIdIdx = mappedIndex('customer_id', findIndex(headers, CUSTOMER_ID_PATTERN));
  const churnFlagIdx = mappedIndex('churn_flag', findIndex(headers, CHURN_FLAG_PATTERN));
  const tenureIdx = mappedIndex('tenure', findIndex(headers, TENURE_PATTERN));
  const contractIdx = mappedIndex('contract_type', findIndex(headers, CONTRACT_PATTERN));
  const monthlyChargeIdx = mappedIndex('monthly_charge', findIndex(headers, MONTHLY_CHARGE_PATTERN));
  const totalChargeIdx = mappedIndex('total_charge', findIndex(headers, TOTAL_CHARGE_PATTERN));

  const warnings: string[] = [];
  if (churnFlagIdx === -1) warnings.push('CHURN_ETIKETI_YOK: Churn/kayıp etiketi kolonu bulunamadı; churn oranı ve risk segmentasyonu hesaplanamadı.');
  if (tenureIdx === -1) warnings.push('KIDEM_KOLONU_YOK: Abonelik süresi (tenure) kolonu bulunamadı; kıdem karşılaştırması üretilemedi.');
  if (monthlyChargeIdx === -1) warnings.push('AYLIK_UCRET_KOLONU_YOK: Aylık ücret kolonu bulunamadı; gelir etkisi hesaplanamadı.');
  if (contractIdx === -1) warnings.push('SOZLESME_TIPI_YOK: Kontrat türü kolonu bulunamadı; kontrat bazlı kırılım üretilemedi.');

  const tenureValues = tenureIdx === -1 ? [] : columnToNumbers(columnValues(body, tenureIdx));
  const monthlyChargeValues = monthlyChargeIdx === -1 ? [] : columnToNumbers(columnValues(body, monthlyChargeIdx));
  const churnFlagValues = churnFlagIdx === -1 ? [] : columnValues(body, churnFlagIdx).map(resolveChurnFlag);
  // Toplam musteri benzersiz kimlikten sayilir; kimlik yoksa satir sayisi
  // kullanilir ve bu acikca raporlanir (ayni musterinin gecmis kayitlari
  // musteri sayisini sisirmemeli).
  const customerIdValues = customerIdIdx === -1 ? [] : columnValues(body, customerIdIdx);
  const distinctCustomerIds = new Set(customerIdValues.map((value) => value.trim()).filter(Boolean));
  const customerCountBasis: 'distinct_id' | 'row_count' = distinctCustomerIds.size > 0 ? 'distinct_id' : 'row_count';
  if (customerCountBasis === 'row_count') {
    warnings.push('MUSTERI_KIMLIGI_YOK: Musteri kimligi kolonu bulunamadi; toplam musteri sayisi satir sayisindan alindi.');
  }

  const contractValues = contractIdx === -1 ? [] : columnValues(body, contractIdx);

  interface Row { churned: boolean | null; tenure: number | null; monthlyCharge: number | null; contract: string | null }
  const perRow: Row[] = [];
  let rowsSkipped = 0;

  body.forEach((_row, index) => {
    const churned = churnFlagIdx === -1 ? null : churnFlagValues[index] ?? null;
    const tenure = tenureIdx === -1 ? null : tenureValues[index] ?? null;
    const monthlyCharge = monthlyChargeIdx === -1 ? null : monthlyChargeValues[index] ?? null;
    const contract = contractIdx === -1 ? null : (contractValues[index] || '').trim() || null;

    if (churned === null && tenure === null && monthlyCharge === null && contract === null && customerIdIdx === -1) {
      rowsSkipped += 1;
      return;
    }
    perRow.push({ churned, tenure, monthlyCharge, contract });
  });

  const churnedRows = perRow.filter((row) => row.churned === true);
  const retainedRows = perRow.filter((row) => row.churned === false);
  const labeledCount = churnedRows.length + retainedRows.length;

  const churnRate = labeledCount > 0 ? Math.round((churnedRows.length / labeledCount) * 1000) / 1000 : null;

  const numbersOnly = (values: Array<number | null>): number[] => values.filter((value): value is number => value !== null);

  const avgTenureChurned = average(numbersOnly(churnedRows.map((row) => row.tenure)));
  const avgTenureRetained = average(numbersOnly(retainedRows.map((row) => row.tenure)));
  const avgMonthlyChargeChurned = average(numbersOnly(churnedRows.map((row) => row.monthlyCharge)));
  const avgMonthlyChargeRetained = average(numbersOnly(retainedRows.map((row) => row.monthlyCharge)));

  const churnedMonthlyCharges = numbersOnly(churnedRows.map((row) => row.monthlyCharge));
  const revenueAtRiskMonthly = churnFlagIdx !== -1 && monthlyChargeIdx !== -1 && churnedMonthlyCharges.length > 0
    ? Math.round(churnedMonthlyCharges.reduce((sum, value) => sum + value, 0) * 100) / 100
    : null;

  const contractMap = new Map<string, { count: number; churned: number }>();
  if (contractIdx !== -1) {
    for (const row of perRow) {
      const key = row.contract ?? 'Belirtilmemiş';
      const entry = contractMap.get(key) ?? { count: 0, churned: 0 };
      entry.count += 1;
      if (row.churned === true) entry.churned += 1;
      contractMap.set(key, entry);
    }
  }
  const churnByContractType = [...contractMap.entries()]
    .map(([contractType, stats]) => ({
      contractType,
      count: stats.count,
      churned: stats.churned,
      churnRatePct: churnFlagIdx !== -1 ? Math.round((stats.churned / stats.count) * 1000) / 10 : null
    }))
    .sort((a, b) => b.count - a.count);

  // Risk eşiği veri setinin kendi dağılımından: alt çeyrek kıdem = kısa süreli
  // müşteri, üst çeyrek aylık ücret = yüksek harcamalı müşteri. Sabit bir
  // ay/tutar eşiği (ör. "6 aydan az") yoktur — pazar ve para birimi değişince
  // anlamsızlaşırdı (bkz. hr.ts'teki aynı disiplin).
  const sortedTenures = numbersOnly(tenureValues).sort((a, b) => a - b);
  const sortedCharges = numbersOnly(monthlyChargeValues).sort((a, b) => a - b);
  const shortTenureThreshold = quantile(sortedTenures, 0.25);
  const highChargeThreshold = quantile(sortedCharges, 0.75);
  const canAssessRisk = tenureIdx !== -1 || monthlyChargeIdx !== -1;

  const riskTally = { low: 0, medium: 0, high: 0 };
  if (canAssessRisk) {
    for (const row of perRow) {
      const shortTenure = row.tenure !== null && shortTenureThreshold !== null && row.tenure <= shortTenureThreshold;
      const highCharge = row.monthlyCharge !== null && highChargeThreshold !== null && row.monthlyCharge >= highChargeThreshold;
      let level: 'low' | 'medium' | 'high' = 'low';
      if (shortTenure && highCharge) level = 'high';
      else if (shortTenure || highCharge) level = 'medium';
      riskTally[level] += 1;
    }
  }

  const totalCustomers = customerCountBasis === 'distinct_id' ? distinctCustomerIds.size : body.length;
  const churnLabelCoverage = totalCustomers > 0
    ? Math.round((labeledCount / totalCustomers) * 1000) / 1000
    : null;
  // Oranın PAYDASI görünür olmalı. Ölçüldü: 1000 müşterinin yalnız 50'sinde
  // okunabilir churn etiketi varken çıktı `churnRate: 0.5`, `totalCustomers:
  // 1000`, `rowsAnalyzed: 1000`, `rowsSkipped: 0` diyordu — yani oran verinin
  // %5'inden geliyorken bunu söyleyen hiçbir alan yoktu ve `rowsAnalyzed`
  // bin satırın da orana katıldığını ima ediyordu.
  //
  // %80 eşiği bir ÖLÇÜM DEĞİL, karardır: müşterilerin beşte biri veya fazlası
  // etiketsizse oran artık tabanı tarif ettiği varsayılamaz. Kapsam her
  // durumda alan olarak döner; uyarı yalnız bu eşiğin altında eklenir.
  if (churnRate !== null && churnLabelCoverage !== null && churnLabelCoverage < 0.8) {
    warnings.push(
      `CHURN_ETIKET_KAPSAMI_DUSUK: Churn oranı ${labeledCount} etiketli müşteriden hesaplandı; `
      + `bu, toplam ${totalCustomers} müşterinin %${(churnLabelCoverage * 100).toFixed(1)}'idir. `
      + 'Oran tüm müşteri tabanını değil bu alt kümeyi tarif eder.'
    );
  }

  return {
    totalCustomers,
    customerCountBasis,
    churnRate,
    labeledCustomers: labeledCount,
    churnLabelCoverage,
    avgTenureChurned,
    avgTenureRetained,
    avgMonthlyChargeChurned,
    avgMonthlyChargeRetained,
    revenueAtRiskMonthly,
    churnByContractType,
    riskSegments: canAssessRisk
      ? (['high', 'medium', 'low'] as const).map((riskLevel) => ({ riskLevel, count: riskTally[riskLevel] }))
      : [],
    sourceColumns: {
      customerId: customerIdIdx === -1 ? null : rawHeaders[customerIdIdx],
      churnFlag: churnFlagIdx === -1 ? null : rawHeaders[churnFlagIdx],
      tenure: tenureIdx === -1 ? null : rawHeaders[tenureIdx],
      contractType: contractIdx === -1 ? null : rawHeaders[contractIdx],
      monthlyCharge: monthlyChargeIdx === -1 ? null : rawHeaders[monthlyChargeIdx],
      totalCharge: totalChargeIdx === -1 ? null : rawHeaders[totalChargeIdx]
    },
    rowsAnalyzed: perRow.length,
    rowsSkipped,
    warnings
  };
}
