/**
 * Doğal dil sorgu (NLQ) yürütme motoru.
 *
 * `validateQueryPlan` tarafından onaylanmış bir `QueryPlan`'ı, birleştirilmiş
 * veri setinin ham CSV içeriği üzerinde çalıştırır. Bağımsız, saf ve
 * senkrondur: veri tabanı yok, ağ çağrısı yok, dinamik SQL yok — yalnızca
 * dizi işlemleri. Bu yüzden ADR-007'nin "yalnızca salt-okunur erişim"
 * kararı burada yapısal bir zorunluluktur, ayrıca denetlenen bir kural değil.
 *
 * Zaman aşımı sert bir kesme değildir (senkron kod içinde iş parçacığı
 * kesilemez); bunun yerine periyodik kontrol noktalarında bütçe aşılırsa
 * çalışma erken ve temiz biçimde durur.
 */

import {
  DateOrder,
  DecimalSeparator,
  formatDateOnly,
  inferDateOrder,
  inferDecimalSeparator,
  parseDateWithOrder,
  toNumberWithSeparator
} from '../ml/parser';
import {
  AggregateFunction, ColumnCatalogEntry, PlanFilter, PlanLimits, QueryPlan, resolvePlanLimits, TimeGrain
} from './planSchema';

export class NlqExecutionError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'NlqExecutionError';
    this.code = code;
  }
}

export interface ExecutionResult {
  columns: string[];
  rows: Array<Record<string, string | number | null>>;
  rowCount: number;
  scannedRows: number;
  truncated: boolean;
  executionMs: number;
}

type RawRow = Record<string, string>;
type CellValue = string | number | null;

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function executionBudgetMs(): number {
  return boundedInteger(process.env.MAX_NLQ_EXECUTION_MS, 3_000, 200, 30_000);
}

class TimeBudget {
  private readonly deadline: number;
  private checks = 0;

  constructor(budgetMs: number) {
    this.deadline = Date.now() + budgetMs;
  }

  /** Sık çağrılan döngülerde her satırda değil, aralıklarla kontrol eder. */
  tick(): void {
    this.checks += 1;
    if (this.checks % 2_000 !== 0) return;
    if (Date.now() > this.deadline) {
      throw new NlqExecutionError('EXECUTION_TIMEOUT', 'Sorgu ayrılan süre içinde tamamlanamadı; filtreleri daraltmayı deneyin.');
    }
  }
}

/** Basit CSV ayrıştırıcısı satır dizisini nesne dizisine çevirir. */
function toRawRows(headers: string[], body: string[][]): RawRow[] {
  return body.map((cells) => {
    const row: RawRow = {};
    headers.forEach((header, index) => { row[header] = cells[index] ?? ''; });
    return row;
  });
}

/**
 * Katalogdaki türetilmiş (ör. Adet × Birim Fiyat) kolonları, ham satırlara
 * bir kez, satır bazında hesaplanmış bir "sözde-kolon" olarak ekler.
 *
 * Bunu satır satır önceden hesaplayıp normal bir string hücre gibi
 * `row[ad]`'a yazmak — filtre/toplama/projeksiyon fonksiyonlarının HİÇBİRİNE
 * dokunmadan, türetilmiş kolonu sıradan bir kolon gibi çalıştırır: bu
 * fonksiyonların tamamı zaten yalnızca `row[column]` string okuyup
 * `columnNumbers.of(...)` ile sayıya çeviriyor. `String(number)` her zaman
 * nokta-ondalıklı, tek biçimli bir dize ürettiği için (ör. "45.67", "18",
 * "-6") ayraç belirsizliği yoktur; `ColumnNumbers.of` bilinmeyen bir kolon
 * için 'unknown' ayracına düşüp `toNumber` ile ayrıştırır, ki bu tam olarak
 * bu tür temiz dizeler için tasarlanmıştır.
 */
function materializeDerivedColumns(rows: RawRow[], catalog: ColumnCatalogEntry[], columnNumbers: ColumnNumbers): void {
  for (const entry of catalog) {
    if (!entry.derivedFrom) continue;
    const { quantityColumn, priceColumn } = entry.derivedFrom;
    for (const row of rows) {
      const quantity = columnNumbers.of(quantityColumn, (row[quantityColumn] ?? '').trim());
      const price = columnNumbers.of(priceColumn, (row[priceColumn] ?? '').trim());
      row[entry.name] = quantity === null || price === null ? '' : String(quantity * price);
    }
  }
}

/**
 * Ondalık ayracı kararı **kolon bütünü** için bir kez verilir ve filtreden
 * önce, tüm satırlara bakılarak alınır.
 *
 * Ölçüldü: her hücre tek başına yorumlandığında "12.50" ondalık, "1.234"
 * binlik ayracı sanılıyordu. "Veriye Sor" ekranında bu, kullanıcının sorduğu
 * toplamın 97 kat şişmesi ve "tutarı 100'den büyük olanlar" gibi filtrelerin
 * yanlış satırları getirmesi demek. Karar filtreden **önce** alınır: ayraç
 * dosyanın özelliğidir, sorgunun seçtiği alt kümenin değil — aksi hâlde aynı
 * kolonun toplamı, hangi filtrenin uygulandığına göre değişirdi.
 */
class ColumnNumbers {
  private readonly separators = new Map<string, DecimalSeparator>();
  private readonly dateOrders = new Map<string, DateOrder>();

  constructor(headers: string[], body: string[][]) {
    headers.forEach((header, index) => {
      if (this.separators.has(header)) return;
      const cells = body.map((row) => row[index] ?? '');
      this.separators.set(header, inferDecimalSeparator(cells));
      this.dateOrders.set(header, inferDateOrder(cells));
    });
  }

  of(column: string, rawValue: string): number | null {
    return toNumberWithSeparator(rawValue, this.separators.get(column) ?? 'unknown');
  }

  /**
   * Tarih kolonunda gün/ay sırası kolon bütünüyle çözülür. Aksi hâlde
   * "aya göre" gruplayan bir soru, aa/gg/yyyy biçimli bir dosyada satırların
   * bir kısmını yanlış aya koyuyordu.
   */
  dateOf(column: string, rawValue: string): Date | null {
    return parseDateWithOrder(rawValue, this.dateOrders.get(column) ?? 'unknown');
  }

  /** Plan sabitleri (eşik değerleri) her zaman düz JS sayısı olarak gelir. */
  static literal(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    return toNumberWithSeparator(value, 'unknown');
  }
}

function normalizeText(value: string): string {
  return value.trim().toLocaleLowerCase('tr-TR');
}

// ── Zaman dilimleme (timeGrain) ────────────────────────────────────────────

function isoWeek(date: Date): { year: number; week: number } {
  const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNumber = (target.getUTCDay() + 6) % 7; // Pazartesi = 0
  target.setUTCDate(target.getUTCDate() - dayNumber + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((target.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return { year: target.getUTCFullYear(), week };
}

function bucketDate(date: Date, grain: TimeGrain): string {
  switch (grain) {
    case 'day': return formatDateOnly(date);
    case 'week': {
      const { year, week } = isoWeek(date);
      return `${year}-W${String(week).padStart(2, '0')}`;
    }
    case 'month': return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    case 'quarter': return `${date.getFullYear()}-Q${Math.floor(date.getMonth() / 3) + 1}`;
    case 'year': return String(date.getFullYear());
    default: return formatDateOnly(date);
  }
}

/** groupBy/select için bir hücrenin görüntülenecek anahtar değeri. */
function keyValue(row: RawRow, column: string, plan: QueryPlan, numbers: ColumnNumbers): string {
  const raw = row[column] ?? '';
  if (plan.timeGrain && plan.timeColumn === column) {
    const date = numbers.dateOf(column, raw);
    return date ? bucketDate(date, plan.timeGrain) : '(tarih yok)';
  }
  return raw.trim() || '(boş)';
}

// ── Filtre değerlendirme ────────────────────────────────────────────────────

/**
 * `in`/`notIn` eşleşmesi: metin karşılaştırması büyük/küçük harf duyarsızdır;
 * sayısal karşılaştırma yalnızca her iki taraf da geçerli bir sayıya
 * dönüştüğünde denenir — aksi halde iki farklı metin (ör. "Ege" ve
 * "Ic Anadolu") ikisi de sayı olmadığı için null === null nedeniyle
 * yanlışlıkla eşleşir.
 */
function matchesInList(value: PlanFilter['value'], trimmed: string, numericCell: number | null): boolean {
  const options = Array.isArray(value) ? value : [];
  const normalizedCell = normalizeText(trimmed);
  return options.some((option) => {
    if (normalizeText(String(option)) === normalizedCell) return true;
    if (numericCell === null) return false;
    const numericOption = ColumnNumbers.literal(option);
    return numericOption !== null && numericOption === numericCell;
  });
}

function matchesFilter(row: RawRow, filter: PlanFilter, numbers: ColumnNumbers): boolean {
  const raw = row[filter.column] ?? '';
  const trimmed = raw.trim();
  const numeric = numbers.of(filter.column, trimmed);

  switch (filter.op) {
    case 'isNull': return trimmed.length === 0;
    case 'isNotNull': return trimmed.length > 0;
    case 'contains':
      return typeof filter.value === 'string' && normalizeText(trimmed).includes(normalizeText(filter.value));
    case 'notContains':
      return !(typeof filter.value === 'string' && normalizeText(trimmed).includes(normalizeText(filter.value)));
    case 'in': return matchesInList(filter.value, trimmed, numeric);
    case 'notIn': return !matchesInList(filter.value, trimmed, numeric);
    case 'between': {
      const [low, high] = Array.isArray(filter.value) ? filter.value as number[] : [];
      if (numeric === null || typeof low !== 'number' || typeof high !== 'number') return false;
      return numeric >= Math.min(low, high) && numeric <= Math.max(low, high);
    }
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const target = ColumnNumbers.literal(filter.value);
      if (numeric === null || target === null) return false;
      if (filter.op === 'gt') return numeric > target;
      if (filter.op === 'gte') return numeric >= target;
      if (filter.op === 'lt') return numeric < target;
      return numeric <= target;
    }
    case 'eq': case 'neq': {
      const target = filter.value;
      let equal: boolean;
      if (typeof target === 'number') {
        equal = numeric === target;
      } else {
        equal = normalizeText(trimmed) === normalizeText(String(target ?? ''));
      }
      return filter.op === 'eq' ? equal : !equal;
    }
    default:
      return true;
  }
}

function applyFilters(rows: RawRow[], filters: PlanFilter[], budget: TimeBudget, numbers: ColumnNumbers): RawRow[] {
  if (filters.length === 0) return rows;
  return rows.filter((row) => {
    budget.tick();
    return filters.every((filter) => matchesFilter(row, filter, numbers));
  });
}

// ── Toplama (aggregate) ─────────────────────────────────────────────────────

function computeAggregate(fn: AggregateFunction, column: string, rows: RawRow[], columnNumbers: ColumnNumbers): number {
  if (fn === 'count') return rows.length;

  const rawValues = rows.map((row) => row[column] ?? '').map((value) => value.trim()).filter((value) => value.length > 0);

  if (fn === 'countDistinct') return new Set(rawValues.map(normalizeText)).size;

  const numbers = rawValues
    .map((value) => columnNumbers.of(column, value))
    .filter((value): value is number => value !== null);
  if (numbers.length === 0) return 0;

  switch (fn) {
    case 'sum': return round(numbers.reduce((total, value) => total + value, 0));
    case 'avg': return round(numbers.reduce((total, value) => total + value, 0) / numbers.length);
    case 'min': return round(numbers.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY));
    case 'max': return round(numbers.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY));
    case 'median': {
      const sorted = [...numbers].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return round(sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]);
    }
    default: return 0;
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function havingValue(row: RawRow | Record<string, CellValue>, column: string): number | null {
  const value = (row as Record<string, CellValue>)[column];
  if (typeof value === 'number') return value;
  // `having` gruplama sonrası hesaplanmış toplamlara uygulanır; bu değerler
  // zaten sayıdır. Metin gelirse plan sabiti gibi düz sayı kabul edilir.
  if (typeof value === 'string') return ColumnNumbers.literal(value);
  return null;
}

function matchesHaving(row: Record<string, CellValue>, filter: PlanFilter): boolean {
  const value = havingValue(row, filter.column);
  switch (filter.op) {
    case 'isNull': return value === null;
    case 'isNotNull': return value !== null;
    case 'gt': case 'gte': case 'lt': case 'lte': case 'between': case 'eq': case 'neq': {
      if (value === null) return false;
      if (filter.op === 'between') {
        const [low, high] = Array.isArray(filter.value) ? filter.value as number[] : [];
        if (typeof low !== 'number' || typeof high !== 'number') return false;
        return value >= Math.min(low, high) && value <= Math.max(low, high);
      }
      const target = ColumnNumbers.literal(filter.value);
      if (target === null) return false;
      if (filter.op === 'gt') return value > target;
      if (filter.op === 'gte') return value >= target;
      if (filter.op === 'lt') return value < target;
      if (filter.op === 'eq') return value === target;
      if (filter.op === 'neq') return value !== target;
      return value <= target;
    }
    default: return true;
  }
}

// ── Sıralama ve projeksiyon ──────────────────────────────────────────────────

function compareValues(left: CellValue, right: CellValue): number {
  if (left === null && right === null) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left).localeCompare(String(right), 'tr-TR');
}

function applyOrderAndLimit(
  rows: Array<Record<string, CellValue>>,
  plan: QueryPlan,
  limits: PlanLimits
): { rows: Array<Record<string, CellValue>>; truncated: boolean } {
  let ordered = rows;
  if (plan.orderBy.length > 0) {
    ordered = [...rows].sort((a, b) => {
      for (const clause of plan.orderBy) {
        const result = compareValues(a[clause.column] ?? null, b[clause.column] ?? null);
        if (result !== 0) return clause.direction === 'desc' ? -result : result;
      }
      return 0;
    });
  }
  const limit = Math.min(plan.limit, limits.maxRows);
  const truncated = ordered.length > limit;
  return { rows: ordered.slice(0, limit), truncated };
}

/**
 * Sayısal/kur kolonlarını sayıya çevirir, tarih kolonuna zaman dilimlemesi
 * uygulanmışsa dilimlenmiş etiketi kullanır, diğerlerini metin olarak
 * bırakır. Boş hücre null olur (regex tahminiyle değil, katalogdaki gerçek
 * kolon tipiyle karar verilir).
 */
function projectPlainRow(
  row: RawRow,
  plan: QueryPlan,
  columnTypes: Map<string, string>,
  columnNumbers: ColumnNumbers
): Record<string, CellValue> {
  const projected: Record<string, CellValue> = {};
  for (const item of plan.select) {
    const outputKey = item.as || item.column;
    const trimmed = (row[item.column] ?? '').trim();
    if (!trimmed) { projected[outputKey] = null; continue; }

    if (plan.timeGrain && plan.timeColumn === item.column) {
      projected[outputKey] = keyValue(row, item.column, plan, columnNumbers);
      continue;
    }
    const type = columnTypes.get(item.column);
    if (type === 'numeric' || type === 'currency') {
      projected[outputKey] = columnNumbers.of(item.column, trimmed);
    } else {
      projected[outputKey] = trimmed;
    }
  }
  return projected;
}

/**
 * Doğrulanmış bir planı çalıştırır.
 *
 * `fileContent` `getCombinedUserDataset()`'in ürettiği birleştirilmiş CSV'dir;
 * başlıklar `QueryPlan`'daki kolon adlarıyla birebir eşleşir çünkü ikisi de
 * aynı `buildDataProfile()` çıktısından türetilir.
 */
export function executeQueryPlan(
  fileContent: string,
  plan: QueryPlan,
  parseCsv: (text: string) => string[][],
  catalog: ColumnCatalogEntry[] = [],
  limits: PlanLimits = resolvePlanLimits()
): ExecutionResult {
  const startedAt = Date.now();
  const budget = new TimeBudget(executionBudgetMs());
  const columnTypes = new Map(catalog.map((entry) => [entry.name, entry.type as string]));

  const parsed = parseCsv(fileContent);
  const headers = parsed[0] ?? [];
  const body = parsed.slice(1);
  const rawRows = toRawRows(headers, body);
  const scannedRows = rawRows.length;
  const columnNumbers = new ColumnNumbers(headers, body);
  materializeDerivedColumns(rawRows, catalog, columnNumbers);

  const filtered = applyFilters(rawRows, plan.filters, budget, columnNumbers);

  const isAggregated = plan.groupBy.length > 0 || plan.aggregate.length > 0;

  if (!isAggregated) {
    const projected = filtered.map((row) => { budget.tick(); return projectPlainRow(row, plan, columnTypes, columnNumbers); });
    const { rows, truncated } = applyOrderAndLimit(projected, plan, limits);
    const columns = plan.select.map((item) => item.as || item.column);
    return { columns, rows, rowCount: rows.length, scannedRows, truncated, executionMs: Date.now() - startedAt };
  }

  // ── Gruplama ve toplama ──────────────────────────────────────────────────
  const groups = new Map<string, { keys: Record<string, string>; rows: RawRow[] }>();
  for (const row of filtered) {
    budget.tick();
    const keys: Record<string, string> = {};
    for (const column of plan.groupBy) keys[column] = keyValue(row, column, plan, columnNumbers);
    const groupKey = plan.groupBy.map((column) => keys[column]).join('␟');
    const existing = groups.get(groupKey);
    if (existing) existing.rows.push(row);
    else groups.set(groupKey, { keys, rows: [row] });
  }

  // Gruplama yoksa ama aggregate varsa (ör. "toplam ciro kaç"): tek grup.
  if (plan.groupBy.length === 0 && groups.size === 0 && filtered.length > 0) {
    groups.set('__all__', { keys: {}, rows: filtered });
  } else if (plan.groupBy.length === 0 && filtered.length === 0) {
    groups.set('__all__', { keys: {}, rows: [] });
  }

  let aggregatedRows: Array<Record<string, CellValue>> = [];
  for (const group of groups.values()) {
    budget.tick();
    const row: Record<string, CellValue> = { ...group.keys };
    for (const item of plan.aggregate) {
      row[item.as] = computeAggregate(item.fn, item.column, group.rows, columnNumbers);
    }
    aggregatedRows.push(row);
  }

  if (plan.having.length > 0) {
    aggregatedRows = aggregatedRows.filter((row) => plan.having.every((clause) => matchesHaving(row, clause)));
  }

  const { rows, truncated } = applyOrderAndLimit(aggregatedRows, plan, limits);
  const columns = [...plan.groupBy, ...plan.aggregate.map((item) => item.as)];
  return { columns, rows, rowCount: rows.length, scannedRows, truncated, executionMs: Date.now() - startedAt };
}
