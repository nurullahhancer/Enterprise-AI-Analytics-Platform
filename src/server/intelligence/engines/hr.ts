/**
 * İK alan analizi.
 *
 * Önceki sürümün üç sorunu vardı:
 *
 * 1. Kıdem kolonu yoksa ortalama kıdem **2,5 yıl** olarak uyduruluyordu.
 * 2. Ayrılma riski `maaş < 45000` gibi sabit bir eşiğe bakıyordu. Bu sayı hangi
 *    para biriminde, hangi yılda, hangi ülkede geçerli? Hiçbirinde. Sabit bir
 *    tutar eşiği ürünü tek bir pazara ve tek bir yıla çiviler ve sessizce
 *    yanlış sinyal üretir. Artık risk, **veri setinin kendi dağılımına** göre
 *    (alt çeyrek maaş) belirlenir.
 * 3. Kıdem tarihi `new Date(...)` ile çözülüyordu; bu ayrıştırıcı "URN-100" gibi
 *    metinleri bile tarih sanar. Artık projenin katı çözümleyicisi kullanılır.
 */

import { columnToNumbers, columnToDates, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { HrSpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndex, semanticColumnIndexOrFallback } from '../semanticMapper';

const DEPARTMENT_PATTERN = /departman|department|birim|bolum|unvan|pozisyon|gorev/;
const SALARY_PATTERN = /maas|salary|ucret|brut|net ucret|prim|monthlyincome|monthly income|annual income|compensation/;
const TENURE_PATTERN = /kidem|tenure|ise giris|giris tarihi|baslangic|hire date|yearsat|years at/;
const ABSENCE_PATTERN = /devamsizlik|rapor|izin gunu|absent|absence/;
const CURRENCY_PATTERN = /^(para_?birimi|doviz(_?cinsi)?|currency|ccy)$/;

/**
 * Maaş kolonunun para birimini yalnız dosya açıkça söylüyorsa döndürür.
 *
 * Ölçüldü: İK dosyalarında para birimi kolonu neredeyse hiç bulunmaz; bu
 * durumda `null` dönmek zorunludur — aksi hâlde arayüz maaşın hangi para
 * biriminde olduğunu tahmin eder (ör. her zaman ₺ göstermek), ki bu satış/
 * finans motorlarında zaten yasaklanmış bir hatadır (bkz. `pipeline.ts`,
 * `moneyIn`). Birden fazla farklı değer varsa da (karışık para birimi,
 * dönüşüm kuru olmadan) toplu bir "ortalama maaş" göstermek yanıltıcıdır.
 */
function detectReportingCurrency(headers: string[], body: string[][]): string | null {
  const currencyIdx = headers.findIndex((header) => CURRENCY_PATTERN.test(header.replace(/\s+/g, '_')));
  if (currencyIdx === -1) return null;
  const values = [...new Set(body.map((row) => (row[currencyIdx] ?? '').trim().toLocaleUpperCase('tr-TR')).filter(Boolean))];
  return values.length === 1 ? values[0] : null;
}

function columnValues(body: string[][], index: number): string[] {
  return index < 0 ? [] : body.map((row) => (row[index] ?? '').trim());
}

function findIndex(headers: string[], pattern: RegExp): number {
  return headers.findIndex((header) => pattern.test(header));
}

/** Gini katsayısı: 0 tam eşitlik, 1 tam eşitsizlik. */
function calculateGini(values: number[]): number | null {
  if (values.length <= 1) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const total = sorted.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return null;
  // O(n) biçim: sum((2i - n - 1) * x_i) / (n * sum(x))
  let weighted = 0;
  for (let index = 0; index < n; index += 1) {
    weighted += (2 * (index + 1) - n - 1) * sorted[index];
  }
  return Math.round((weighted / (n * total)) * 1000) / 1000;
}

function quantile(sortedValues: number[], fraction: number): number | null {
  if (sortedValues.length === 0) return null;
  const position = (sortedValues.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedValues[lower];
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (position - lower);
}

/**
 * Kıdemi yıl olarak çözer. Kolon ya doğrudan yıl sayısı ("3", "4,5") ya da işe
 * giriş tarihi ("2019-04-01") içerebilir; ikisi de desteklenir.
 */
function resolveTenureYears(date: Date | null, numeric: number | null, referenceYear: number): number | null {
  if (date) {
    const years = (Date.now() - date.getTime()) / (365.25 * 24 * 3600 * 1000);
    return years >= 0 && years < 60 ? Math.round(years * 10) / 10 : null;
  }
  if (numeric === null) return null;
  // Dört haneli bir sayı yıl olabilir ("2019"); kıdem değil giriş yılıdır.
  if (numeric >= 1950 && numeric <= referenceYear) return referenceYear - numeric;
  return numeric >= 0 && numeric < 60 ? numeric : null;
}

export function analyzeHrDataset(fileContent: string, semanticMapping?: SemanticColumnMapping): HrSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return {
      totalHeadcount: 0,
      departmentBreakdown: [],
      salaryDisparityGini: null,
      salaryCoverage: { measured: 0, ratio: null },
      tenureCoverage: { measured: 0, ratio: null },
      avgTenureYears: null,
      attritionRiskGroups: [],
      sourceColumns: { department: null, salary: null, tenure: null, absence: null },
      rowsAnalyzed: 0,
      rowsSkipped: 0,
      warnings: ['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.'],
      reportingCurrency: null
    };
  }

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);
  const referenceYear = new Date().getFullYear();

  const mappedIndex = (field: string, fallback: number): number => {
    return semanticColumnIndexOrFallback(semanticMapping, field, rawHeaders, fallback);
  };
  const deptIdx = mappedIndex('department', findIndex(headers, DEPARTMENT_PATTERN));
  const salaryIdx = mappedIndex('salary', findIndex(headers, SALARY_PATTERN));
  const mappedTenure = semanticColumnIndex(semanticMapping, 'tenure', rawHeaders);
  const mappedHireDate = semanticColumnIndex(semanticMapping, 'hire_date', rawHeaders);
  const tenureIdx = mappedTenure !== -1 ? mappedTenure : mappedHireDate !== -1 ? mappedHireDate : findIndex(headers, TENURE_PATTERN);
  const absenceIdx = findIndex(headers, ABSENCE_PATTERN);

  const warnings: string[] = [];
  if (salaryIdx === -1) warnings.push('MAAS_KOLONU_YOK: Maaş/ücret kolonu bulunamadı; maaş dağılımı ve eşitsizlik ölçülemedi.');
  if (tenureIdx === -1) warnings.push('KIDEM_KOLONU_YOK: Kıdem veya işe giriş tarihi kolonu bulunamadı; ortalama kıdem hesaplanmadı.');
  if (deptIdx === -1) warnings.push('DEPARTMAN_KOLONU_YOK: Departman kolonu bulunamadı; departman kırılımı üretilemedi.');
  if (absenceIdx === -1 && tenureIdx === -1) {
    warnings.push('RISK_SINYALI_YOK: Devamsızlık ve kıdem bilgisi olmadan ayrılma riski değerlendirilemez.');
  }

  const salaryValues = salaryIdx === -1 ? [] : columnToNumbers(columnValues(body, salaryIdx));
  const absenceValues = absenceIdx === -1 ? [] : columnToNumbers(columnValues(body, absenceIdx));
  const tenureNumbers = tenureIdx === -1 ? [] : columnToNumbers(columnValues(body, tenureIdx));
  // Kıdem kolonu işe giriş tarihi içeriyorsa gün/ay sırası kolon bütünüyle
  // çözülür; tek tek bakıldığında "03/05/2019" iki farklı tarihe gidebiliyor.
  const tenureDates = tenureIdx === -1 ? null : columnToDates(columnValues(body, tenureIdx));

  const salaries: number[] = [];
  const tenures: number[] = [];
  const perRow: Array<{ dept: string; salary: number | null; tenure: number | null; absence: number | null }> = [];
  let rowsSkipped = 0;

  body.forEach((row, index) => {
    const dept = deptIdx === -1 ? 'Genel' : (row[deptIdx] ?? '').trim() || 'Belirtilmemiş';
    const salary = salaryIdx === -1 ? null : salaryValues[index] ?? null;
    const absence = absenceIdx === -1 ? null : absenceValues[index] ?? null;
    const tenure = tenureIdx === -1
      ? null
      : resolveTenureYears(tenureDates ? tenureDates[index] : null, tenureNumbers[index] ?? null, referenceYear);

    if (salary === null && tenure === null && absence === null && deptIdx === -1) {
      rowsSkipped += 1;
      return;
    }
    if (salary !== null && salary > 0) salaries.push(salary);
    if (tenure !== null) tenures.push(tenure);
    perRow.push({ dept, salary, tenure, absence });
  });

  const sortedSalaries = [...salaries].sort((a, b) => a - b);
  // Risk eşiği veri setinin kendi dağılımından gelir: alt çeyrek maaş.
  // Sabit bir tutar (eski kodda 45.000) para birimi ve yıl değişince anlamsızlaşır.
  const lowSalaryThreshold = quantile(sortedSalaries, 0.25);

  const riskTally = {
    low: { count: 0, depts: new Set<string>() },
    medium: { count: 0, depts: new Set<string>() },
    high: { count: 0, depts: new Set<string>() }
  };
  const canAssessRisk = absenceIdx !== -1 || tenureIdx !== -1;

  if (canAssessRisk) {
    for (const entry of perRow) {
      let level: 'low' | 'medium' | 'high' = 'low';
      const shortTenure = entry.tenure !== null && entry.tenure <= 1;
      const lowPaid = entry.salary !== null && lowSalaryThreshold !== null && entry.salary <= lowSalaryThreshold;
      const highAbsence = entry.absence !== null && entry.absence >= 6;
      const someAbsence = entry.absence !== null && entry.absence >= 3;

      if (highAbsence || (shortTenure && lowPaid)) level = 'high';
      else if (someAbsence || (entry.tenure !== null && entry.tenure <= 2)) level = 'medium';

      riskTally[level].count += 1;
      riskTally[level].depts.add(entry.dept);
    }
  }

  const deptMap = new Map<string, number[]>();
  const deptCounts = new Map<string, number>();
  for (const entry of perRow) {
    deptCounts.set(entry.dept, (deptCounts.get(entry.dept) ?? 0) + 1);
    if (entry.salary !== null && entry.salary > 0) {
      const list = deptMap.get(entry.dept) ?? [];
      list.push(entry.salary);
      deptMap.set(entry.dept, list);
    }
  }

  const departmentBreakdown = [...deptCounts.entries()].map(([department, count]) => {
    const list = deptMap.get(department) ?? [];
    return {
      department,
      count,
      avgSalary: list.length > 0 ? Math.round(list.reduce((sum, value) => sum + value, 0) / list.length) : null,
      minSalary: list.length > 0 ? list.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY) : null,
      maxSalary: list.length > 0 ? list.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY) : null
    };
  }).sort((a, b) => b.count - a.count);

  if (salaryIdx !== -1 && salaries.length === 0) {
    warnings.push('MAAS_OKUNAMADI: Maaş kolonu bulundu ancak hiçbir satırda geçerli bir tutar okunamadı.');
  }
  if (tenureIdx !== -1 && tenures.length === 0) {
    warnings.push('KIDEM_OKUNAMADI: Kıdem kolonu bulundu ancak değerler yıl veya tarih olarak çözülemedi.');
  }

  // Bir oranın PAYDASI görünür olmalı. Ölçüldü: 1000 çalışanın yalnız 50'sinde
  // maaş değeri varken çıktı `totalHeadcount: 1000`, `salaryDisparityGini:
  // 0.241` diyordu ve hiçbir uyarı yoktu — yani maaş eşitsizliği ölçüsü
  // kadronun %5'inden geliyorken 1000 kişilik kadro sayısının yanında
  // duruyordu. Kolonun VARLIĞI zaten kontrol ediliyordu; eksik olan, kolonun
  // ne kadarının DOLU olduğuydu.
  //
  // %80 eşiği bir ölçüm değil karardır (churn motorundaki eşikle aynı):
  // çalışanların beşte biri veya fazlası eksikse ölçü artık kadroyu tarif
  // ettiği varsayılamaz. Kapsam her durumda alan olarak döner.
  const headcount = body.length;
  const coverageOf = (measured: number) => ({
    measured,
    ratio: headcount > 0 ? Math.round((measured / headcount) * 1000) / 1000 : null
  });
  const salaryCoverage = coverageOf(salaries.length);
  const tenureCoverage = coverageOf(tenures.length);
  const salaryGini = calculateGini(salaries);
  if (salaryGini !== null && salaryCoverage.ratio !== null && salaryCoverage.ratio < 0.8) {
    warnings.push(
      `MAAS_KAPSAMI_DUSUK: Maaş eşitsizliği ${salaries.length} çalışanın maaşından hesaplandı; `
      + `bu, ${headcount} kişilik kadronun %${(salaryCoverage.ratio * 100).toFixed(1)}'idir. `
      + 'Ölçü tüm kadroyu değil bu alt kümeyi tarif eder.'
    );
  }
  if (tenures.length > 0 && tenureCoverage.ratio !== null && tenureCoverage.ratio < 0.8) {
    warnings.push(
      `KIDEM_KAPSAMI_DUSUK: Ortalama kıdem ${tenures.length} çalışandan hesaplandı; `
      + `bu, ${headcount} kişilik kadronun %${(tenureCoverage.ratio * 100).toFixed(1)}'idir.`
    );
  }

  return {
    totalHeadcount: headcount,
    departmentBreakdown,
    salaryDisparityGini: salaryGini,
    salaryCoverage,
    tenureCoverage,
    avgTenureYears: tenures.length > 0
      ? Math.round((tenures.reduce((sum, value) => sum + value, 0) / tenures.length) * 10) / 10
      : null,
    attritionRiskGroups: canAssessRisk
      ? (['high', 'medium', 'low'] as const).map((riskLevel) => ({
          riskLevel,
          count: riskTally[riskLevel].count,
          departments: [...riskTally[riskLevel].depts].slice(0, 3)
        }))
      : [],
    sourceColumns: {
      department: deptIdx === -1 ? null : rawHeaders[deptIdx],
      salary: salaryIdx === -1 ? null : rawHeaders[salaryIdx],
      tenure: tenureIdx === -1 ? null : rawHeaders[tenureIdx],
      absence: absenceIdx === -1 ? null : rawHeaders[absenceIdx]
    },
    rowsAnalyzed: perRow.length,
    rowsSkipped,
    warnings,
    reportingCurrency: detectReportingCurrency(headers, body)
  };
}
