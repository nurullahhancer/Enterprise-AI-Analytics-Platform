import { parseCsvShared, inferColumnKind, ColumnKind, isIdentifierHeader, columnToNumbers, columnToDates, formatDateOnly, normalizeLabel } from '../ml/parser';
import type { DatasetProfile, DetailedColumnProfile, ColumnRole, DateFrequency, DateColumnInfo, TargetCandidate } from './types';

/**
 * Sayı ve tarih okuma, projedeki **tek** ayrıştırıcıya devredildi.
 *
 * Bu dosyanın kendi kopyaları vardı ve ikisi de ortak ayrıştırıcıyla
 * çelişiyordu. Ölçüldü:
 *  - Yerel `toNumber` bütün noktaları binlik ayracı sayıyor, "12.50" değerini
 *    1250 okuyordu; ekrandaki en küçük/en büyük/ortalama istatistikleri
 *    analizin kullandığı sayılarla uyuşmuyordu.
 *  - Yerel tarih okuyucusu `Date.parse`'a düşüyordu: "1", "2", "3" gibi
 *    tutarlar 2001-01-01 gibi tarihlere dönüşüp tutar kolonu "tarih kolonu"
 *    olarak listeleniyor; "03/05/2026" ise ay/gün sırası ters çevrilip
 *    analizin okuduğundan farklı bir tarihe gidiyordu.
 *
 * İki ayrı doğru yoktur: kullanıcı aynı dosya için iki farklı tarih aralığı
 * görmemeli.
 */

function computeQuantiles(sortedValues: number[]): { median: number; p25: number; p75: number } {
  if (sortedValues.length === 0) return { median: 0, p25: 0, p75: 0 };
  const getP = (p: number) => {
    const pos = (sortedValues.length - 1) * p;
    const base = Math.floor(pos);
    const rest = pos - base;
    if (sortedValues[base + 1] !== undefined) {
      return sortedValues[base] + rest * (sortedValues[base + 1] - sortedValues[base]);
    }
    return sortedValues[base];
  };
  return {
    median: getP(0.5),
    p25: getP(0.25),
    p75: getP(0.75)
  };
}

export function deduceColumnRole(
  header: string,
  colType: ColumnKind,
  uniqueCount: number,
  cardinalityRatio: number,
  avgTextLength: number,
  validDateRate: number
): ColumnRole {
  const normalizedHeader = normalizeLabel(header);
  // Açık semantik başlık, küçük örneklemdeki kardinalite sezgisinden üstündür.
  // Dört farklı kısa yorumun tamamı benzersiz diye kolon kimlik alanı olmaz.
  if (/(^| )(yorum|comment|review|feedback|geri bildirim|sikayet|complaint|gorus|opinion|mesaj|message)( |$)/.test(normalizedHeader)) {
    return 'text';
  }
  // Uzun ürün adları anlatı/yorum değildir; katalog boyutudur.
  if (/(^| )(item name|itemname|product name|productname|urun adi|urunadi|mal adi|maladi|category|kategori|brand|marka)( |$)/.test(normalizedHeader)) {
    return 'dimension';
  }
  // 1. Long text (reviews, feedback, comments, descriptions)
  if (avgTextLength > 35 || (colType === 'text' && avgTextLength > 20)) {
    return 'text';
  }

  // 2. Datetime
  if (colType === 'datetime' || validDateRate >= 0.6) {
    return 'datetime';
  }

  // 3. Identifier
  if (colType === 'id' || isIdentifierHeader(header) || (cardinalityRatio > 0.95 && avgTextLength < 35 && (colType === 'numeric' || colType === 'categorical' || colType === 'text'))) {
    return 'identifier';
  }

  // 4. Metric
  if ((colType === 'numeric' || colType === 'currency') && cardinalityRatio > 0.05) {
    return 'metric';
  }

  // 5. Dimension
  if (uniqueCount <= 50 || cardinalityRatio < 0.2) {
    return 'dimension';
  }

  return 'unknown';
}

function inferDateFrequency(dates: Date[]): DateFrequency {
  if (dates.length < 3) return null;
  const sorted = [...dates].sort((a, b) => a.getTime() - b.getTime());
  const diffsDays: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const diffDays = Math.round((sorted[i].getTime() - sorted[i - 1].getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays > 0) diffsDays.push(diffDays);
  }
  if (diffsDays.length === 0) return 'daily';

  const avgDiff = diffsDays.reduce((a, b) => a + b, 0) / diffsDays.length;
  const isUniform = diffsDays.every((d) => Math.abs(d - avgDiff) <= Math.max(2, avgDiff * 0.3));

  if (avgDiff >= 0.8 && avgDiff <= 1.5 && isUniform) return 'daily';
  if (avgDiff >= 6 && avgDiff <= 8 && isUniform) return 'weekly';
  if (avgDiff >= 27 && avgDiff <= 32 && isUniform) return 'monthly';
  return 'irregular';
}

export function buildDatasetProfile(fileContent: string, _filename = 'dataset.csv'): DatasetProfile {
  const rows = parseCsvShared(fileContent);
  const headers = rows[0] ?? [];
  const body = rows.slice(1);
  const rowCount = body.length;
  const columnCount = headers.length;

  if (rowCount === 0 || columnCount === 0) {
    return {
      rowCount: 0,
      columnCount: 0,
      columns: [],
      duplicateRowCount: 0,
      duplicateRowRate: 0,
      dateColumns: [],
      timeSpanDays: null,
      hasTextData: false,
      targetCandidates: []
    };
  }

  // Calculate duplicate row rate
  const rowStrings = new Set<string>();
  let duplicateRowCount = 0;
  for (const row of body) {
    const str = row.join('|||');
    if (rowStrings.has(str)) {
      duplicateRowCount++;
    } else {
      rowStrings.add(str);
    }
  }
  const duplicateRowRate = Math.round((duplicateRowCount / rowCount) * 1000) / 10;

  const dateColumns: DateColumnInfo[] = [];
  const targetCandidates: TargetCandidate[] = [];
  let minDatasetDate: number | null = null;
  let maxDatasetDate: number | null = null;

  const columns: DetailedColumnProfile[] = headers.map((header, colIdx) => {
    const rawValues = body.map((r) => r[colIdx] ?? '');
    const nonEmptyValues = rawValues.filter((v) => v.trim().length > 0);
    const nullCount = rowCount - nonEmptyValues.length;
    const nullRate = Math.round((nullCount / rowCount) * 1000) / 10;

    const sampleValues = nonEmptyValues.slice(0, 5);

    // Value counts for cardinality & topValues
    const valueCounts = new Map<string, number>();
    for (const val of nonEmptyValues) {
      valueCounts.set(val, (valueCounts.get(val) || 0) + 1);
    }
    const uniqueCount = valueCounts.size;
    const cardinalityRatio = rowCount > 0 ? uniqueCount / rowCount : 0;
    const isConstant = uniqueCount <= 1 && rowCount > 0;

    const topValues = Array.from(valueCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([value, count]) => ({ value, count }));

    // Numbers & statistics
    // Ondalık ayracı kararı kolon bütünü için bir kez verilir; satır satır
    // yorumlandığında "12.50" ondalık, "1.234" binlik ayracı sanılıyor ve
    // ekrandaki en küçük/en büyük/ortalama istatistikleri anlamsız çıkıyordu.
    const numericValues = columnToNumbers(rawValues).filter((v): v is number => v !== null);
    const type = inferColumnKind(header, rawValues, numericValues);

    let min: number | null = null;
    let max: number | null = null;
    let mean: number | null = null;
    let median: number | null = null;
    let p25: number | null = null;
    let p75: number | null = null;
    let stdDev: number | null = null;
    let outlierCount = 0;
    let outlierRate = 0;
    let variance = 0;

    /**
     * İstatistikler yalnızca SAYISAL kolonlara aittir.
     *
     * Ölçüldü: tür denetimi olmadığında "05/01/2023" tarihi eğik çizgileri
     * atılıp 5.012.023 sayısına dönüşüyor ve kullanıcı "Veri Profili"
     * ekranında `invoice_date` için min=1.122.023, ortalama=13.252.023 gibi
     * hiçbir anlamı olmayan değerler görüyordu. Üstelik aynı ekranda doğru
     * tarih aralığı da ayrıca yazıyordu: aynı kolon için iki çelişen bilgi.
     *
     * Aynı sorun rakamdan oluşan belge numaralarında da vardı — bir fatura
     * numarasının ortalaması diye bir büyüklük yoktur.
     */
    const istatistikUygun = type === 'numeric' || type === 'currency';

    if (istatistikUygun && numericValues.length > 0) {
      const sortedNums = [...numericValues].sort((a, b) => a - b);
      min = sortedNums[0];
      max = sortedNums[sortedNums.length - 1];
      const sum = sortedNums.reduce((acc, val) => acc + val, 0);
      mean = Math.round((sum / sortedNums.length) * 100) / 100;

      const q = computeQuantiles(sortedNums);
      median = Math.round(q.median * 100) / 100;
      p25 = Math.round(q.p25 * 100) / 100;
      p75 = Math.round(q.p75 * 100) / 100;

      const iqr = q.p75 - q.p25;
      const lowerFence = q.p25 - 1.5 * iqr;
      const upperFence = q.p75 + 1.5 * iqr;
      outlierCount = sortedNums.filter((v) => v < lowerFence || v > upperFence).length;
      outlierRate = Math.round((outlierCount / sortedNums.length) * 1000) / 10;

      variance = sortedNums.reduce((acc, val) => acc + (val - mean!) ** 2, 0) / sortedNums.length;
      stdDev = Math.round(Math.sqrt(variance) * 100) / 100;
    }

    // Text length
    const totalChars = nonEmptyValues.reduce((acc, val) => acc + val.length, 0);
    const avgTextLength = nonEmptyValues.length > 0 ? Math.round((totalChars / nonEmptyValues.length) * 10) / 10 : 0;

    // Tarih analizi yalnızca **tarih olarak sınıflandırılmış** kolonlar için
    // yapılır. Aksi hâlde ayrıştırıcının tarihe benzettiği her sayı kolonu
    // "tarih kolonu" listesine giriyordu.
    const parsedDates = type === 'datetime'
      ? columnToDates(nonEmptyValues).filter((d): d is Date => d !== null)
      : [];
    const validDateRate = nonEmptyValues.length > 0 ? parsedDates.length / nonEmptyValues.length : 0;

    if (parsedDates.length >= 3 && validDateRate >= 0.5) {
      const sortedTimes = parsedDates.map((d) => d.getTime()).sort((a, b) => a - b);
      // `toISOString()` UTC'ye çevirir ve yerel bir tarihi bir gün geriye
      // kaydırabilir; `formatDateOnly` yerel takvim gününü korur.
      const minD = formatDateOnly(new Date(sortedTimes[0]));
      const maxD = formatDateOnly(new Date(sortedTimes[sortedTimes.length - 1]));

      if (minDatasetDate === null || sortedTimes[0] < minDatasetDate) minDatasetDate = sortedTimes[0];
      if (maxDatasetDate === null || sortedTimes[sortedTimes.length - 1] > maxDatasetDate) maxDatasetDate = sortedTimes[sortedTimes.length - 1];

      dateColumns.push({
        name: header,
        frequency: inferDateFrequency(parsedDates),
        minDate: minD,
        maxDate: maxD
      });
    }

    const role = deduceColumnRole(header, type, uniqueCount, cardinalityRatio, avgTextLength, validDateRate);

    if (role === 'metric' && numericValues.length > 0) {
      targetCandidates.push({
        name: header,
        variance,
        mean: mean ?? 0
      });
    }

    return {
      name: header,
      type,
      nullRate,
      uniqueCount,
      min,
      max,
      mean,
      median,
      p25,
      p75,
      stdDev,
      outlierCount,
      outlierRate,
      cardinalityRatio: Math.round(cardinalityRatio * 1000) / 1000,
      isConstant,
      sampleValues,
      avgTextLength,
      role,
      topValues
    };
  });

  targetCandidates.sort((a, b) => b.variance - a.variance);

  let timeSpanDays: number | null = null;
  if (minDatasetDate !== null && maxDatasetDate !== null) {
    timeSpanDays = Math.round((maxDatasetDate - minDatasetDate) / (1000 * 60 * 60 * 24));
  }

  const hasTextData = columns.some((c) => c.role === 'text');

  return {
    rowCount,
    columnCount,
    columns,
    duplicateRowCount,
    duplicateRowRate,
    dateColumns,
    timeSpanDays,
    hasTextData,
    targetCandidates
  };
}
