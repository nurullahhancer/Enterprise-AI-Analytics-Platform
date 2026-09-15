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

/**
 * Kardinalite oraninin TEK BASINA kimlik kanıtı sayilabilmesi icin gereken en
 * az FARKLI deger sayisi. Bunun altinda "hepsi benzersiz" bir tesaduftur:
 * 2 satirlik bir dosyada brans kolonu da benzersiz gorunur.
 */
const MIN_UNIQUE_FOR_CARDINALITY_EVIDENCE = 8;

/**
 * Degerler bir KOD/ANAHTAR bicimine benziyor mu?
 *
 * Kucuk orneklemde kardinalite oraninin bilgi degeri yoktur, bu yuzden yerine
 * degerin BICIMINE bakariz: kimlikler rakam tasir (536365, 85123A, POL-01),
 * kategoriler tasimaz (Kasko, Ödendi, management). Bu ayrim orneklem
 * buyuklugunden bagimsizdir.
 */
function kimlikBicimindeDegerler(sampleValues: string[]): boolean {
  const dolu = sampleValues.filter((value) => String(value ?? '').trim() !== '');
  if (dolu.length === 0) return false;
  return dolu.every((value) => /\d/.test(String(value)));
}

export function deduceColumnRole(
  header: string,
  colType: ColumnKind,
  uniqueCount: number,
  cardinalityRatio: number,
  avgTextLength: number,
  validDateRate: number,
  /** Kucuk orneklemde kardinalite yerine bicim kanıtı icin kullanilir. */
  sampleValues: string[] = []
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
  //
  // Kardinalite ORANI kucuk orneklemde ANLAMSIZDIR: 2 satirda 2 farkli brans
  // orani 1.0 yapar ve "Kasko/Trafik" kolonunu kimlik sanmamiza yol acar. Bu
  // yalnizca test verisinde degil, kucuk dosya yuklemesinde ve on-izleme
  // orneklemesinde de olur; kolon rolu bozulunca semantik esleme rol bonusunu
  // kaybeder ve alan "ambiguous" kalir.
  //
  // Bu yuzden oran ya yeterli sayida FARKLI degerle DESTEKLENMELI, ya da
  // degerler kod/anahtar bicimine benzemeli. Ikisi de yoksa "hepsi benzersiz"
  // bilgi tasimaz. Basliga (`isIdentifierHeader`) veya tipe (`id`) dayali
  // kimlik tespiti istatistik degil KANIT oldugu icin bu esikten etkilenmez.
  //
  // Ayni sezgi bu dosyada `inferDateFrequency` icinde de var (`length < 3`).
  const kardinaliteKanitiGecerli =
    uniqueCount >= MIN_UNIQUE_FOR_CARDINALITY_EVIDENCE || kimlikBicimindeDegerler(sampleValues);
  if (
    colType === 'id' ||
    isIdentifierHeader(header) ||
    (kardinaliteKanitiGecerli &&
      cardinalityRatio > 0.95 &&
      avgTextLength < 35 &&
      (colType === 'numeric' || colType === 'categorical' || colType === 'text'))
  ) {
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

  /**
   * IS GUNU TAKVIMI, `daily`DEN ONCE denenir.
   *
   * Hafta sonu bosluklari 3 gunluk fark uretir; ortalama ~1.4 cikar ve
   * `max(2, ...)` toleransi bunu "duzgun" saydigi icin seri `daily` goruluyordu.
   * Fark onemsiz degildir: haftalik mevsimsellik periyodu 5'tir ve 7 varsayan
   * bir model var olmayan hafta sonu noktalari tahmin eder.
   */
  // `getDay()` (yerel) kullanilir, `getUTCDay()` DEGIL: ayristirici tarihleri
  // YEREL gece yarisinda olusturur, bu yuzden UTC gunu bir gun kayar
  // (olculdu: 2025-01-01 Carsamba, `getUTCDay()` Sali diyordu).
  const haftaIci = sorted.filter((d) => d.getDay() !== 0 && d.getDay() !== 6).length;
  const haftaSonuOrani = 1 - haftaIci / sorted.length;
  const haftaSonuBoslugu = diffsDays.filter((d) => d === 3).length;
  if (
    avgDiff >= 0.8 && avgDiff <= 1.9 &&
    haftaSonuOrani <= 0.05 &&
    sorted.length >= 10 &&
    haftaSonuBoslugu >= 2 &&
    diffsDays.every((d) => d <= 4)
  ) {
    return 'business_daily';
  }

  if (avgDiff >= 0.8 && avgDiff <= 1.5 && isUniform) return 'daily';
  if (avgDiff >= 6 && avgDiff <= 8 && isUniform) return 'weekly';
  if (avgDiff >= 27 && avgDiff <= 32 && isUniform) return 'monthly';
  return 'irregular';
}

function detectPatterns(values: string[]): Array<{ name: string; matchRate: number }> {
  if (values.length === 0) return [];
  const patterns: Array<[string, RegExp]> = [
    ['email', /^[^\s@]+@[^\s@]+\.[^\s@]+$/i],
    ['iban', /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/i],
    ['currency_code', /^(TRY|TL|USD|EUR|GBP|CHF|JPY|CAD|AUD)$/i],
    ['iso_date', /^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/],
    ['localized_date', /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/],
    ['integer', /^[+-]?\d+$/],
    ['decimal', /^[+-]?(?:\d+[.,]\d+|\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?)$/],
    ['phone', /^\+?[\d\s().-]{7,20}$/]
  ];
  return patterns
    .map(([name, regex]) => ({
      name,
      matchRate: Math.round(values.filter((value) => regex.test(value.trim())).length / values.length * 1000) / 1000
    }))
    .filter((item) => item.matchRate >= 0.2)
    .sort((left, right) => right.matchRate - left.matchRate)
    .slice(0, 5);
}

function deterministicSample<T>(values: T[], limit: number): T[] {
  if (values.length <= limit) return values;
  const step = values.length / limit;
  return Array.from({ length: limit }, (_unused, index) => values[Math.floor(index * step)]);
}

function detectMonotonicity(values: number[]): DetailedColumnProfile['monotonicity'] {
  if (values.length < 2) return 'none';
  let increasing = true;
  let decreasing = true;
  let allEqual = true;
  for (let index = 1; index < values.length; index++) {
    if (values[index] < values[index - 1]) increasing = false;
    if (values[index] > values[index - 1]) decreasing = false;
    if (values[index] !== values[index - 1]) allEqual = false;
  }
  if (allEqual) return 'constant';
  if (increasing) return 'increasing';
  if (decreasing) return 'decreasing';
  return 'none';
}

function pearson(left: Array<number | null>, right: Array<number | null>): { coefficient: number; sampleSize: number } | null {
  const pairs: Array<[number, number]> = [];
  const limit = Math.min(left.length, right.length, 5_000);
  for (let index = 0; index < limit; index++) {
    if (left[index] !== null && right[index] !== null) pairs.push([left[index]!, right[index]!]);
  }
  if (pairs.length < 3) return null;
  const leftMean = pairs.reduce((sum, pair) => sum + pair[0], 0) / pairs.length;
  const rightMean = pairs.reduce((sum, pair) => sum + pair[1], 0) / pairs.length;
  let numerator = 0;
  let leftSquares = 0;
  let rightSquares = 0;
  for (const [leftValue, rightValue] of pairs) {
    const leftDelta = leftValue - leftMean;
    const rightDelta = rightValue - rightMean;
    numerator += leftDelta * rightDelta;
    leftSquares += leftDelta ** 2;
    rightSquares += rightDelta ** 2;
  }
  const denominator = Math.sqrt(leftSquares * rightSquares);
  if (denominator === 0) return null;
  return { coefficient: Math.round(numerator / denominator * 10_000) / 10_000, sampleSize: pairs.length };
}


/**
 * BASLIK SATIRI YOK MU?
 *
 * Basliksiz bir CSV yuklendiginde ilk VERI satiri baslik olarak tuketilir.
 * Iki zarar birden olur: (1) bir kayit sessizce kaybolur, (2) kolon adlari
 * "1", "Ahmet", "1500" oldugu icin hicbir anlamsal esleme calismaz — urun
 * dosyayi hic anlamaz ve kullaniciya SEBEBINI soylemez.
 *
 * SEZGI: bir baslik satiri veriden FARKLI gorunur. Basliklar metindir; veri
 * sayi/tarihtir. Baslik hucresi kendi kolonunun verisiyle AYNI tipteyse o
 * hucre muhtemelen veridir.
 *
 * YANLIS POZITIFE KARSI KORUMA — YIL BASLIKLI PIVOT TABLOLAR:
 * `urun,2023,2024,2025` gecerli bir genis format tablodur ve basliklarinin
 * 3'u de sayidir. Bu yuzden tum sayisal basliklar makul yil araliginda
 * (1900-2100) 4 haneli tam sayilarsa basliksiz SAYILMAZ.
 */
function basliksizGorunuyor(headers: string[], body: string[][]): boolean {
  if (headers.length < 2 || body.length < 2) return false;

  /**
   * KOLON BAZLI AYRISTIRMA (tek deger ayristirma YASAK — bkz.
   * `scripts/check-numeric-parsing.mjs`). Baslik hucresi kolonun BASINA
   * eklenerek ayni ayrac/tarih karariyla cozulur; bu hem kurala uyar hem de
   * daha dogrudur: baslik, kendi kolonunun bicim karariyla degerlendirilir.
   */
  let ayniTipSayisi = 0;
  let veriBenzeriBaslikVar = false;

  for (let i = 0; i < headers.length; i++) {
    const kolon = [headers[i] ?? '', ...body.slice(0, 50).map((r) => r[i] ?? '')];
    const sayilar = columnToNumbers(kolon);
    const tarihler = columnToDates(kolon);

    const baslikTipi: 'sayi' | 'tarih' | null =
      tarihler[0] !== null ? 'tarih' : sayilar[0] !== null ? 'sayi' : null;
    if (baslikTipi === null) continue;
    veriBenzeriBaslikVar = true;

    const govde = kolon.slice(1);
    const dolu = govde.map((_, j) => j).filter((j) => (govde[j] ?? '').trim() !== '');
    if (dolu.length === 0) continue;

    const eslesen = dolu.filter((j) =>
      baslikTipi === 'tarih' ? tarihler[j + 1] !== null : sayilar[j + 1] !== null
    ).length;
    if (eslesen / dolu.length >= 0.7) ayniTipSayisi++;
  }

  if (!veriBenzeriBaslikVar) return false;

  /**
   * YANLIS POZITIFE KARSI KORUMA — YIL BASLIKLI PIVOT TABLOLAR.
   * `urun,2023,2024,2025` gecerli bir genis format tablodur ve basliklarinin
   * ucu de sayidir. Sayisal basliklarin TAMAMI makul yil araliginda 4 haneli
   * tam sayiysa dosya basliksiz SAYILMAZ.
   */
  const sayisalBasliklar = headers.filter((h) => /^\s*-?[\d.,]+\s*$/.test(h ?? ''));
  const tumuYil = sayisalBasliklar.length > 0 && sayisalBasliklar.every((h) => /^\s*(19|20)\d{2}\s*$/.test(h));
  if (tumuYil) return false;

  return ayniTipSayisi >= 2 && ayniTipSayisi / headers.length >= 0.5;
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
      targetCandidates: [],
      correlations: []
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
  const numericSeriesByColumn = new Map<number, Array<number | null>>();
  let minDatasetDate: number | null = null;
  let maxDatasetDate: number | null = null;

  const columns: DetailedColumnProfile[] = headers.map((header, colIdx) => {
    const normalizedName = normalizeLabel(header);
    // Tek geçişte ham kolon, dolu değerler ve değer sayımları üretilir; üç ayrı
    // dizide gezinmek geniş tablolarda ölçülebilir ayırma/GC yükü yaratıyordu.
    const rawValues: string[] = new Array(rowCount);
    const nonEmptyValues: string[] = [];
    const valueCounts = new Map<string, number>();
    for (let rowIdx = 0; rowIdx < rowCount; rowIdx++) {
      const cell = body[rowIdx][colIdx] ?? '';
      rawValues[rowIdx] = cell;
      if (cell.trim().length > 0) {
        nonEmptyValues.push(cell);
        valueCounts.set(cell, (valueCounts.get(cell) || 0) + 1);
      }
    }
    const nullCount = rowCount - nonEmptyValues.length;
    const nullRate = Math.round((nullCount / rowCount) * 1000) / 10;

    const sampleValues = nonEmptyValues.slice(0, 5);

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
    const parsedNumericValues = columnToNumbers(rawValues);
    const numericValues = parsedNumericValues.filter((v): v is number => v !== null);
    numericSeriesByColumn.set(colIdx, deterministicSample(parsedNumericValues, 2_000));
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
    //
    // Başlık kanıtı TAM TOKEN/bileşik ad gerektirir: "Payment" tek başına ödeme
    // yöntemi kategorisidir, "Time" saat dilimidir (HH:mm); yalnız payment_date,
    // transaction_date, islem_tarihi gibi bileşik adlar ya da doğrudan
    // date/tarih/timestamp token'ı tarih kanıtıdır. Ölçüldü: market verisindeki
    // Payment ve Time kolonları 1.000'er sahte "geçersiz tarih" uyarısı
    // üretip kalite skorunu 76'ya düşürüyordu.
    const simpleDateToken = /(^| )(date|timestamp|tarih|tarihi|tarihleri|vade|vadesi)( |$)/.test(normalizedName);
    const compoundDateToken = /(^| )((payment|transaction|order|invoice|ship|shipping|delivery|due|posting|value|document|belge|fatura|islem|odeme|tahsilat|sevk|teslim) (date|time|tarih|tarihi|gunu)|((created|updated|paid|posted) (at|date|tarih)))( |$)/.test(normalizedName);
    const dateLikeHeader = simpleDateToken || compoundDateToken;
    const parsedDateValues = type === 'datetime' || dateLikeHeader ? columnToDates(nonEmptyValues) : [];
    const parsedDates = parsedDateValues.filter((d): d is Date => d !== null);
    const validDateRate = nonEmptyValues.length > 0 ? parsedDates.length / nonEmptyValues.length : 0;
    // Değer kanıtı: başlık tarih gibi görünse bile değerlerin en az yarısı ve
    // en az 3 örnek ayrıştırılmıyorsa kolon tarih SAYILMAZ; geçersiz-tarih
    // uyarısı da üretilmez. Kalite skoru ile profil özeti bu tek kararı paylaşır.
    const treatAsDateColumn = (type === 'datetime' || dateLikeHeader)
      && parsedDates.length >= 3
      && validDateRate >= 0.5;
    const invalidValueCount = treatAsDateColumn ? parsedDateValues.filter((date) => date === null).length : 0;
    const futureThreshold = Date.now() + 24 * 60 * 60 * 1000;
    const futureDateCount = parsedDates.filter((date) => date.getTime() > futureThreshold).length;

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

    const role = deduceColumnRole(header, type, uniqueCount, cardinalityRatio, avgTextLength, validDateRate, nonEmptyValues);
    const normalizedCategoryCounts = new Map<string, Set<string>>();
    /**
     * Kategori casing/whitespace kontrolü YALNIZ gerçek metinsel kategorik
     * kolonlarda çalışır. `type !== 'numeric' && type !== 'currency'` şartı
     * bilerek `role === 'dimension'`e ek olarak konuldu: düşük kardinaliteli
     * sayısal bir kolon (ör. `Quantity`: 1, -1, 2, -2 ...) kardinalite
     * sezgisiyle yanlışlıkla `dimension` rolü alsa bile buradan geçemez.
     *
     * Ölçüldü: `normalizeLabel`, sayı olmayan her karakteri (eksi işareti
     * dahil) boşlukla değiştirip kırpıyor — "-1" ve "1" AYNI normalize
     * anahtara düşüyor. Bu, düşük kardinaliteli bir sayısal kolonda (satış
     * verisinde iade nedeniyle negatif adetler dahil) "büyük/küçük harf veya
     * boşluk farkından oluşan kategori varyantı" gibi tamamen anlamsız bir
     * veri kalitesi uyarısı üretiyordu.
     */
    if (role === 'dimension' && type !== 'numeric' && type !== 'currency') {
      // Unicode/locale normalization is deliberately sampled. Running it for
      // every cell made a 100k x 40 profile 8x slower while adding little
      // evidence after a few thousand evenly selected values.
      for (const value of deterministicSample(nonEmptyValues, 2_000)) {
        const normalized = normalizeLabel(value);
        if (!normalizedCategoryCounts.has(normalized)) normalizedCategoryCounts.set(normalized, new Set());
        normalizedCategoryCounts.get(normalized)!.add(value.trim());
      }
    }
    const normalizedCategoryCollisionCount = Array.from(normalizedCategoryCounts.values())
      .filter((variants) => variants.size > 1)
      .reduce((sum, variants) => sum + variants.size - 1, 0);
    const encodingErrorCount = nonEmptyValues.filter((value) => value.includes('\uFFFD') || /Ã.|Â.|â€/.test(value)).length;
    const negativeCount = istatistikUygun ? numericValues.filter((value) => value < 0).length : 0;
    const numericScale = istatistikUygun && median !== null
      ? Math.round(Math.log10(Math.max(1, Math.abs(median))) * 100) / 100
      : null;
    const sequentialNumeric = numericValues.length > 1
      && numericValues.every((value, index) => index === 0 || Math.abs(value - numericValues[index - 1]) === 1);
    const idLikelihood = Math.round(Math.min(1,
      (isIdentifierHeader(header) ? 0.55 : 0)
      + cardinalityRatio * 0.35
      + (sequentialNumeric ? 0.2 : 0)
      // YUVARLANMIS ORANA DEGIL HAM SAYIYA SORULUYOR.
      // Bu satir "kolon eksiksiz mi" diye sorar ve kimlik kolonu olma puanina
      // katki verir. `nullRate` yuvarlandigi icin 28.156 satirda 2 bos hucresi
      // olan bir kolon "eksiksiz" sayilip bu puani aliyordu; oysa icinde bosluk
      // olan bir kolon kimlik kolonu olamaz.
      + (nullCount === 0 ? 0.05 : 0)
    ) * 1000) / 1000;
    const validValueRate = nonEmptyValues.length === 0
      ? 0
      : dateLikeHeader
        ? Math.round(validDateRate * 1000) / 1000
        : 1;

    if (role === 'metric' && numericValues.length > 0) {
      targetCandidates.push({
        name: header,
        variance,
        mean: mean ?? 0
      });
    }

    return {
      name: header,
      normalizedName,
      type,
      nullCount,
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
      topValues,
      validValueRate,
      invalidValueCount,
      futureDateCount,
      negativeCount,
      encodingErrorCount,
      normalizedCategoryCollisionCount,
      monotonicity: detectMonotonicity(numericValues),
      idLikelihood,
      numericScale,
      patterns: detectPatterns(deterministicSample(nonEmptyValues, 500))
    };
  });

  const numericColumnIndexes = columns
    .map((column, index) => ({ column, index }))
    .filter(({ column }) => column.type === 'numeric' || column.type === 'currency')
    .slice(0, 20);
  const numericSeries = new Map<number, Array<number | null>>();
  for (const { index } of numericColumnIndexes) {
    numericSeries.set(index, numericSeriesByColumn.get(index) ?? []);
  }
  const correlations: DatasetProfile['correlations'] = [];
  for (let leftIndex = 0; leftIndex < numericColumnIndexes.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < numericColumnIndexes.length; rightIndex++) {
      const left = numericColumnIndexes[leftIndex];
      const right = numericColumnIndexes[rightIndex];
      const result = pearson(numericSeries.get(left.index)!, numericSeries.get(right.index)!);
      if (result && Math.abs(result.coefficient) >= 0.3) {
        correlations.push({ left: left.column.name, right: right.column.name, ...result });
      }
    }
  }
  correlations.sort((left, right) => Math.abs(right.coefficient) - Math.abs(left.coefficient));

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
    targetCandidates,
    correlations: correlations.slice(0, 50),
    looksHeaderless: basliksizGorunuyor(headers, body)
  };
}
