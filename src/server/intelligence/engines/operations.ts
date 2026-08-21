/**
 * Operasyon alan analizi.
 *
 * Önceki sürüm eksik girdileri sabitlerle dolduruyordu: üretim kolonu yoksa her
 * satıra 100 adet, duruş kolonu yoksa 15 dakika, vardiya kolonu yoksa
 * "Hat-1/2/3" yazıyordu. Ardından OEE bu uydurma sayılardan hesaplanıp yüzde
 * olarak gösteriliyordu. Kullanıcı, hiç yüklemediği bir veriden üretilmiş bir
 * verimlilik yüzdesi görüyordu.
 *
 * OEE üç bileşenin çarpımıdır: kullanılabilirlik × performans × kalite.
 * Üçünü de veriden okuyamıyorsak OEE hesaplanamaz — tahmin edilmez.
 */

import { columnToNumbers, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { OperationsSpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndexOrFallback } from '../semanticMapper';

const SHIFT_PATTERN = /vardiya|shift|ekip|operator|hat( |$)|line|istasyon|makine/;
const OUTPUT_PATTERN = /uretim|uretilen|output|islenen|tamamlanan|produced|processed|cikti/;
const DOWNTIME_PATTERN = /durus|downtime|durma|stop|kesinti|gecikme|delay|ariza suresi|failure duration/;
/** Planlanan süre olmadan kullanılabilirlik oranı tanımsızdır. */
const PLANNED_PATTERN = /planlanan|plan suresi|planned|calisma suresi|vardiya suresi|available time/;
/** Kalite bileşeni: hatalı/fire adedi. */
const DEFECT_PATTERN = /hatali|fire|red|scrap|defect|iskarta|kusurlu/;
/** Arıza bayrağı duruş dakikası değildir; ayrı KPI olarak sayılır. */
const FAILURE_PATTERN = /machine failure|equipment failure|failure flag|ariza bayragi|ariza var|failed|(^| )(failure|ariza)( flag| bayragi| var)?( |$)/;
const FAILURE_MODE_PATTERN = /^(twf|hdf|pwf|osf|rnf)$|failure type|failure mode|ariza turu/;

function columnValues(body: string[][], index: number): string[] {
  return index < 0 ? [] : body.map((row) => (row[index] ?? '').trim());
}

function findIndex(headers: string[], pattern: RegExp): number {
  return headers.findIndex((header) => pattern.test(header));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function binaryFlag(value: string): boolean | null {
  const normalized = normalizeLabel(value);
  if (/^(1|true|yes|evet|var|failed|failure|ariza)$/.test(normalized)) return true;
  if (/^(0|false|no|hayir|yok|normal|ok)$/.test(normalized)) return false;
  return null;
}

export function analyzeOperationsDataset(fileContent: string, semanticMapping?: SemanticColumnMapping): OperationsSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return {
      totalOperations: 0,
      averageDowntimeMinutes: null,
      oeeEstimatedPct: null,
      failureCount: null,
      failureRatePct: null,
      failureBreakdown: [],
      shiftPerformance: [],
      sourceColumns: { shift: null, output: null, downtime: null, planned: null, defect: null },
      rowsAnalyzed: 0,
      rowsSkipped: 0,
      warnings: ['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.']
    };
  }

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);

  const mappedIndex = (field: string, fallback: number): number => {
    return semanticColumnIndexOrFallback(semanticMapping, field, rawHeaders, fallback);
  };
  const shiftIdx = mappedIndex('shift', findIndex(headers, SHIFT_PATTERN));
  const outputIdx = mappedIndex('output', findIndex(headers, OUTPUT_PATTERN));
  const downtimeIdx = mappedIndex('downtime', findIndex(headers, DOWNTIME_PATTERN));
  const plannedIdx = findIndex(headers, PLANNED_PATTERN);
  const defectIdx = mappedIndex('defect', findIndex(headers, DEFECT_PATTERN));
  const failureIdx = mappedIndex('failure', findIndex(headers, FAILURE_PATTERN));
  const failureModeIndices = headers
    .map((header, index) => ({ header, index }))
    .filter(({ header, index }) => index !== failureIdx && FAILURE_MODE_PATTERN.test(header));

  const warnings: string[] = [];
  if (outputIdx === -1) warnings.push('URETIM_KOLONU_YOK: Üretim/çıktı miktarı kolonu bulunamadı.');
  if (downtimeIdx === -1) warnings.push('DURUS_KOLONU_YOK: Duruş süresi kolonu bulunamadı; ortalama duruş hesaplanmadı.');
  if (plannedIdx === -1) warnings.push('PLANLANAN_SURE_YOK: Planlanan çalışma süresi kolonu bulunamadı. Kullanılabilirlik oranı bu veri olmadan tanımsızdır.');
  if (shiftIdx === -1) warnings.push('VARDIYA_KOLONU_YOK: Vardiya/hat kolonu bulunamadı; kırılım üretilemedi.');
  if (failureIdx === -1 && failureModeIndices.length === 0) {
    warnings.push('ARIZA_SINYALI_YOK: Arıza bayrağı veya arıza türü kolonu bulunamadı; arıza oranı hesaplanmadı.');
  }

  const outputValues = outputIdx === -1 ? [] : columnToNumbers(columnValues(body, outputIdx));
  const downtimeValues = downtimeIdx === -1 ? [] : columnToNumbers(columnValues(body, downtimeIdx));
  const plannedValues = plannedIdx === -1 ? [] : columnToNumbers(columnValues(body, plannedIdx));
  const defectValues = defectIdx === -1 ? [] : columnToNumbers(columnValues(body, defectIdx));

  let downtimeSum = 0;
  let downtimeCount = 0;
  let outputSum = 0;
  let plannedSum = 0;
  let defectSum = 0;
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  let failureCount = 0;
  let failureObservedRows = 0;
  const failureModeCounts = new Map<string, number>();

  const shifts = new Map<string, { output: number; outputCount: number; downtime: number; downtimeCount: number; planned: number }>();

  body.forEach((row, index) => {
    const output = outputValues[index] ?? null;
    const downtime = downtimeValues[index] ?? null;
    const planned = plannedValues[index] ?? null;
    const defect = defectValues[index] ?? null;
    const explicitFailure = failureIdx === -1 ? null : binaryFlag(row[failureIdx] ?? '');
    const activeModes = failureModeIndices.filter(({ index: modeIdx }) => binaryFlag(row[modeIdx] ?? '') === true);
    const hasFailureObservation = explicitFailure !== null || failureModeIndices.some(({ index: modeIdx }) => binaryFlag(row[modeIdx] ?? '') !== null);
    const failed = explicitFailure ?? (activeModes.length > 0 ? true : hasFailureObservation ? false : null);

    // Hiçbir ölçüt okunamayan satır analize katılmaz; sıfır sayılıp
    // ortalamaları aşağı çekmesi gerçek bir ölçüm gibi davranmak olurdu.
    if (output === null && downtime === null && planned === null && failed === null) {
      rowsSkipped += 1;
      return;
    }
    rowsAnalyzed += 1;

    if (failed !== null) {
      failureObservedRows += 1;
      if (failed) failureCount += 1;
    }
    for (const mode of activeModes) {
      const rawName = rawHeaders[mode.index] ?? mode.header;
      failureModeCounts.set(rawName, (failureModeCounts.get(rawName) ?? 0) + 1);
    }

    if (downtime !== null) { downtimeSum += downtime; downtimeCount += 1; }
    if (output !== null) outputSum += output;
    if (planned !== null) plannedSum += planned;
    if (defect !== null) defectSum += defect;

    if (shiftIdx !== -1) {
      const shift = (row[shiftIdx] ?? '').trim() || 'Belirtilmemiş';
      const entry = shifts.get(shift) ?? { output: 0, outputCount: 0, downtime: 0, downtimeCount: 0, planned: 0 };
      if (output !== null) { entry.output += output; entry.outputCount += 1; }
      if (downtime !== null) { entry.downtime += downtime; entry.downtimeCount += 1; }
      if (planned !== null) entry.planned += planned;
      shifts.set(shift, entry);
    }
  });

  if (rowsSkipped > 0) {
    warnings.push(`OLCUM_YOK: ${rowsSkipped} satırda üretim, duruş ve planlanan süre alanlarının hiçbiri okunamadığı için satır atlandı.`);
  }

  const averageDowntimeMinutes = downtimeCount > 0 ? round1(downtimeSum / downtimeCount) : null;
  const failureRatePct = failureObservedRows > 0 ? round1((failureCount / failureObservedRows) * 100) : null;
  const failureBreakdown = [...failureModeCounts.entries()]
    .map(([failureType, count]) => ({
      failureType,
      count,
      ratePct: failureObservedRows > 0 ? round1((count / failureObservedRows) * 100) : 0
    }))
    .sort((left, right) => right.count - left.count);

  /**
   * OEE = kullanılabilirlik × performans × kalite.
   * - kullanılabilirlik = (planlanan − duruş) / planlanan
   * - kalite = (üretim − hatalı) / üretim
   * - performans veriden okunamıyor (ideal çevrim süresi gerekir), bu yüzden
   *   OEE yalnızca kullanılabilirlik ve kalite ile **kısmi** hesaplanır ve
   *   bunun kısmi olduğu uyarıyla söylenir.
   */
  let oeeEstimatedPct: number | null = null;
  if (plannedIdx !== -1 && downtimeIdx !== -1 && plannedSum > 0) {
    const availability = Math.max(0, (plannedSum - downtimeSum) / plannedSum);
    const quality = defectIdx !== -1 && outputSum > 0 ? Math.max(0, (outputSum - defectSum) / outputSum) : 1;
    oeeEstimatedPct = round1(availability * quality * 100);
    warnings.push(
      defectIdx === -1
        ? 'OEE_KISMI: OEE yalnızca kullanılabilirlikten hesaplandı; hatalı/fire kolonu olmadığı için kalite bileşeni, ideal çevrim süresi olmadığı için performans bileşeni dahil edilmedi.'
        : 'OEE_KISMI: OEE kullanılabilirlik ve kalite bileşenlerinden hesaplandı; ideal çevrim süresi bilinmediği için performans bileşeni dahil edilmedi.'
    );
  } else {
    warnings.push('OEE_HESAPLANAMADI: OEE için planlanan çalışma süresi ve duruş süresi gerekir; bu kolonlar bulunamadı.');
  }

  const shiftPerformance = [...shifts.entries()].map(([shift, data]) => {
    const availability = data.planned > 0 ? Math.max(0, (data.planned - data.downtime) / data.planned) : null;
    return {
      shift,
      output: data.outputCount > 0 ? Math.round(data.output) : null,
      downtime: data.downtimeCount > 0 ? Math.round(data.downtime) : null,
      efficiencyPct: availability === null ? null : round1(availability * 100)
    };
  }).sort((a, b) => (b.efficiencyPct ?? -1) - (a.efficiencyPct ?? -1));

  return {
    totalOperations: body.length,
    averageDowntimeMinutes,
    oeeEstimatedPct,
    failureCount: failureObservedRows > 0 ? failureCount : null,
    failureRatePct,
    failureBreakdown,
    shiftPerformance,
    sourceColumns: {
      shift: shiftIdx === -1 ? null : rawHeaders[shiftIdx],
      output: outputIdx === -1 ? null : rawHeaders[outputIdx],
      downtime: downtimeIdx === -1 ? null : rawHeaders[downtimeIdx],
      planned: plannedIdx === -1 ? null : rawHeaders[plannedIdx],
      defect: defectIdx === -1 ? null : rawHeaders[defectIdx],
      failure: failureIdx === -1 ? null : rawHeaders[failureIdx],
      failureModes: failureModeIndices.length === 0 ? null : failureModeIndices.map(({ index }) => rawHeaders[index]).join(', ')
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}
