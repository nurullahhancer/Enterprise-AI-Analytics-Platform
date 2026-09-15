/**
 * Doğal dil sorgu (NLQ) plan şeması ve doğrulayıcısı.
 *
 * ADR-007 "yalnızca salt-okunur SQL" kararını SQL'siz bir biçimde uygular:
 * LLM hiçbir zaman sorgu dizesi üretmez, yalnızca bu tipte bir JSON nesnesi
 * üretir. Enjeksiyon yüzeyi bu yüzden yapısal olarak sıfırdır — plan şemada
 * olmayan bir alanı ya da fiili ifade edemez.
 *
 * `validateQueryPlan` tek doğrulama kapısıdır. Yürütme motoru (executor.ts)
 * yalnızca burada geçmiş bir planı görür; planlayıcı (planner.ts) LLM'den
 * gelen ham JSON'u asla doğrudan çalıştırmaz.
 */

import { ColumnKind } from '../ml/parser';

export type FilterOperator =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'notContains' | 'in' | 'notIn' | 'between' | 'isNull' | 'isNotNull';

export type AggregateFunction = 'sum' | 'avg' | 'min' | 'max' | 'count' | 'countDistinct' | 'median';

export type TimeGrain = 'day' | 'week' | 'month' | 'quarter' | 'year';

export interface PlanFilter {
  column: string;
  op: FilterOperator;
  value?: string | number | Array<string | number>;
}

export interface PlanAggregate {
  fn: AggregateFunction;
  column: string;
  as: string;
}

export interface PlanOrderBy {
  column: string;
  direction: 'asc' | 'desc';
}

export interface PlanSelect {
  column: string;
  as?: string;
}

export interface QueryPlan {
  select: PlanSelect[];
  filters: PlanFilter[];
  groupBy: string[];
  aggregate: PlanAggregate[];
  having: PlanFilter[];
  orderBy: PlanOrderBy[];
  limit: number;
  timeGrain?: TimeGrain;
  timeColumn?: string;
}

export interface ColumnCatalogEntry {
  name: string;
  type: ColumnKind;
  /**
   * Yalnızca "0"/"1" değerlerinden oluşan (churn, is_active, survived gibi)
   * bir kategorik bayrak kolonu mu. `inferColumnKind` bu tür kolonları
   * `categorical` sınıflandırır (bkz. catalog.ts) ama sum/avg ile "kaç tanesi
   * 1 oldu" / "oranı nedir" sorularını cevaplamak meşru ve yaygındır — bu
   * bayrak yalnızca o dar durumda sum/avg'e izin vermek için kullanılır.
   */
  binaryFlag?: boolean;
  /**
   * Bu kolon fiziksel değil, TÜRETİLMİŞTİR: veri setinde açık bir ciro/toplam
   * kolonu yoksa Adet × Birim Fiyat çarpımından hesaplanır (bkz.
   * `pipeline.ts`'teki `detectQuantityPriceRevenueDerivation`). Yürütücü
   * (executor.ts) satır bazında bu iki kolonu çarparak değeri hesaplar;
   * doğrulayıcı (planSchema.ts) için sıradan bir `currency` kolonundan farkı
   * yoktur — sum/avg/filtre hepsi normal şekilde çalışır.
   */
  derivedFrom?: { quantityColumn: string; priceColumn: string };
}

export interface PlanLimits {
  maxRows: number;
  maxGroupBy: number;
  maxAggregate: number;
  maxFilters: number;
  maxHaving: number;
  maxSelect: number;
  maxOrderBy: number;
  maxInValues: number;
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

/**
 * Ortam değişkeninden okunur; her çağrıda yeniden hesaplanır ki testler
 * `vi.stubEnv` ile farklı sınırları senaryo başına deneyebilsin.
 */
export function resolvePlanLimits(): PlanLimits {
  return {
    maxRows: boundedInteger(process.env.MAX_NLQ_ROWS, 1_000, 1, 10_000),
    maxGroupBy: boundedInteger(process.env.MAX_NLQ_GROUP_BY, 3, 1, 10),
    maxAggregate: boundedInteger(process.env.MAX_NLQ_AGGREGATE, 10, 1, 30),
    maxFilters: boundedInteger(process.env.MAX_NLQ_FILTERS, 20, 1, 60),
    maxHaving: boundedInteger(process.env.MAX_NLQ_HAVING, 10, 1, 30),
    maxSelect: boundedInteger(process.env.MAX_NLQ_SELECT, 20, 1, 60),
    maxOrderBy: boundedInteger(process.env.MAX_NLQ_ORDER_BY, 5, 1, 15),
    maxInValues: boundedInteger(process.env.MAX_NLQ_IN_VALUES, 100, 1, 500)
  };
}

const FILTER_OPERATORS: ReadonlySet<string> = new Set([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'notContains',
  'in', 'notIn', 'between', 'isNull', 'isNotNull'
]);
const AGGREGATE_FUNCTIONS: ReadonlySet<string> = new Set([
  'sum', 'avg', 'min', 'max', 'count', 'countDistinct', 'median'
]);
const TIME_GRAINS: ReadonlySet<string> = new Set(['day', 'week', 'month', 'quarter', 'year']);
const NUMERIC_ONLY_AGGREGATES: ReadonlySet<AggregateFunction> = new Set(['sum', 'avg', 'median']);
const NUMERIC_ONLY_OPERATORS: ReadonlySet<FilterOperator> = new Set(['gt', 'gte', 'lt', 'lte', 'between']);

export interface PlanValidationResult {
  ok: boolean;
  plan?: QueryPlan;
  errors: string[];
}

/**
 * Ham LLM çıktısını doğrulanmış bir `QueryPlan`'a dönüştürür.
 *
 * Her hata mesajı planlayıcının tek düzeltme denemesinde LLM'e geri
 * verilebilecek kadar spesifiktir (ör. "UNKNOWN_COLUMN: bölge_adi").
 * Doğrulama başarısız olursa yürütme motoruna hiçbir şey ulaşmaz.
 */
export function validateQueryPlan(
  raw: unknown,
  catalog: ColumnCatalogEntry[],
  limits: PlanLimits = resolvePlanLimits()
): PlanValidationResult {
  const errors: string[] = [];
  const columnTypes = new Map(catalog.map((entry) => [entry.name, entry.type]));
  const binaryFlagColumns = new Set(catalog.filter((entry) => entry.binaryFlag).map((entry) => entry.name));

  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['INVALID_PLAN: plan bir JSON nesnesi olmalıdır.'] };
  }
  const input = raw as Record<string, unknown>;

  const knownColumn = (column: unknown, context: string): column is string => {
    if (typeof column !== 'string' || !column) {
      errors.push(`${context}: kolon adı boş olamaz.`);
      return false;
    }
    if (!columnTypes.has(column)) {
      errors.push(`UNKNOWN_COLUMN: "${column}" (${context}) veri setinde bulunamadı.`);
      return false;
    }
    return true;
  };

  const isNumericColumn = (column: string): boolean => {
    const type = columnTypes.get(column);
    return type === 'numeric' || type === 'currency' || binaryFlagColumns.has(column);
  };

  // ── select ──────────────────────────────────────────────────────────────
  const selectInput = Array.isArray(input.select) ? input.select : [];
  if (selectInput.length > limits.maxSelect) {
    errors.push(`TOO_MANY_COLUMNS: en fazla ${limits.maxSelect} kolon seçilebilir.`);
  }
  const select: PlanSelect[] = [];
  for (const item of selectInput.slice(0, limits.maxSelect)) {
    if (!item || typeof item !== 'object') { errors.push('INVALID_SELECT: geçersiz seçim girdisi.'); continue; }
    const entry = item as Record<string, unknown>;
    if (!knownColumn(entry.column, 'select')) continue;
    const as = typeof entry.as === 'string' && entry.as.trim() ? entry.as.trim().slice(0, 80) : undefined;
    select.push({ column: entry.column as string, as });
  }

  // ── filters / having (aynı şekil, ayrı sınır) ──────────────────────────
  // `having` bir aggregate takma adına (ör. "toplam_ciro") veya groupBy
  // kolonuna referans verebilir; bunlar ham veri kolonu olmadığı için
  // columnTypes'ta bulunmaz ve tip denetiminden muaf tutulur. Bilinmeyen bir
  // isim, filters bağlamında UNKNOWN_COLUMN, having bağlamında ise daha
  // spesifik INVALID_HAVING_REFERENCE olarak raporlanır.
  function parseFilters(
    value: unknown,
    context: string,
    maxCount: number,
    extraNames: ReadonlySet<string> = new Set(),
    unknownCode = 'UNKNOWN_COLUMN',
    restrictToExtraNames = false
  ): PlanFilter[] {
    const list = Array.isArray(value) ? value : [];
    if (list.length > maxCount) errors.push(`TOO_MANY_${context.toUpperCase()}: en fazla ${maxCount} koşul olabilir.`);
    const parsed: PlanFilter[] = [];
    for (const item of list.slice(0, maxCount)) {
      if (!item || typeof item !== 'object') { errors.push(`INVALID_${context.toUpperCase()}: geçersiz koşul.`); continue; }
      const entry = item as Record<string, unknown>;
      const columnName = entry.column;
      if (typeof columnName !== 'string' || !columnName) { errors.push(`${context}: kolon adı boş olamaz.`); continue; }
      const isExtra = extraNames.has(columnName);
      // having bağlamında ham kolon adları -- gruplamadan sonra artık satırda
      // bulunmadıkları için -- kabul edilmez; yalnızca aggregate takma adları
      // ve groupBy kolonları (ikisi de extraNames içindedir) geçerlidir.
      const isKnown = !restrictToExtraNames && columnTypes.has(columnName);
      if (!isExtra && !isKnown) {
        errors.push(`${unknownCode}: "${columnName}" (${context}) ${restrictToExtraNames ? 'ne bir toplama takma adı ne de gruplama kolonu' : 'veri setinde bulunamadı'}.`);
        continue;
      }
      const column = columnName;
      if (typeof entry.op !== 'string' || !FILTER_OPERATORS.has(entry.op)) {
        errors.push(`INVALID_OPERATOR: "${String(entry.op)}" (${context}.${column}) tanınmıyor.`);
        continue;
      }
      const op = entry.op as FilterOperator;
      if (!isExtra && NUMERIC_ONLY_OPERATORS.has(op) && !isNumericColumn(column)) {
        errors.push(`TYPE_MISMATCH: "${column}" sayısal olmayan bir kolonda "${op}" kullanılamaz.`);
        continue;
      }
      if (op === 'isNull' || op === 'isNotNull') {
        parsed.push({ column, op });
        continue;
      }
      if (op === 'in' || op === 'notIn') {
        const values = Array.isArray(entry.value) ? entry.value : [];
        if (values.length === 0) { errors.push(`EMPTY_VALUE_LIST: "${column}" için değer listesi boş.`); continue; }
        if (values.length > limits.maxInValues) {
          errors.push(`TOO_MANY_VALUES: "${column}" için en fazla ${limits.maxInValues} değer olabilir.`);
          continue;
        }
        parsed.push({ column, op, value: values.filter((v) => typeof v === 'string' || typeof v === 'number') as Array<string | number> });
        continue;
      }
      if (op === 'between') {
        const values = Array.isArray(entry.value) ? entry.value : [];
        if (values.length !== 2 || values.some((v) => typeof v !== 'number')) {
          errors.push(`INVALID_RANGE: "${column}" için between iki sayısal değer gerektirir.`);
          continue;
        }
        parsed.push({ column, op, value: values as number[] });
        continue;
      }
      if (typeof entry.value !== 'string' && typeof entry.value !== 'number') {
        errors.push(`INVALID_VALUE: "${column}.${op}" için değer eksik veya geçersiz tipte.`);
        continue;
      }
      parsed.push({ column, op, value: entry.value });
    }
    return parsed;
  }

  const filters = parseFilters(input.filters, 'filters', limits.maxFilters);

  // ── groupBy ─────────────────────────────────────────────────────────────
  const groupByInput = Array.isArray(input.groupBy) ? input.groupBy : [];
  if (groupByInput.length > limits.maxGroupBy) {
    errors.push(`TOO_MANY_GROUP_BY: en fazla ${limits.maxGroupBy} kolona göre gruplanabilir.`);
  }
  const groupBy: string[] = [];
  for (const column of groupByInput.slice(0, limits.maxGroupBy)) {
    if (knownColumn(column, 'groupBy')) groupBy.push(column as string);
  }

  /**
   * Yürütücü (`executor.ts`), `groupBy` doluyken `select`i TAMAMEN yok sayar
   * (yalnızca groupBy kolonları + aggregate takma adları döner). Yani model
   * "Ülkeye göre toplam satışı göster" gibi bir soruda `groupBy: ["Country"]`
   * yazıp `Quantity`'yi toplama yerine `select`e koyarsa, plan doğrulamadan
   * geçer, 200 döner ama kullanıcının istediği toplam sayı sonuçta HİÇ
   * görünmez — sessizce kaybolur. Canlı bir NLQ değerlendirmesinde ölçüldü:
   * kullanıcı "başarılı" bir yanıt alır ama o yanıt sorusunu cevaplamaz. Bunu
   * doğrulama aşamasında yakalayıp düzeltme (repair) döngüsüne düşürüyoruz.
   */
  if (groupBy.length > 0) {
    const groupByColumns = new Set(groupBy);
    for (const item of select) {
      if (!groupByColumns.has(item.column)) {
        errors.push(
          `SELECT_IGNORED_IN_GROUPED_QUERY: "${item.column}" gruplanmış bir sorguda "select" içinde ` +
            'ama groupBy kolonu değil; bu yüzden sonuçtan tamamen düşer. Bunun yerine bu kolonu ' +
            '"aggregate" listesine (sum/avg/count vb.) ekle.'
        );
      }
    }
  }

  // ── aggregate ───────────────────────────────────────────────────────────
  const aggregateInput = Array.isArray(input.aggregate) ? input.aggregate : [];
  if (aggregateInput.length > limits.maxAggregate) {
    errors.push(`TOO_MANY_AGGREGATE: en fazla ${limits.maxAggregate} toplama işlemi olabilir.`);
  }
  const aggregate: PlanAggregate[] = [];
  const usedAliases = new Set<string>();
  for (const item of aggregateInput.slice(0, limits.maxAggregate)) {
    if (!item || typeof item !== 'object') { errors.push('INVALID_AGGREGATE: geçersiz toplama girdisi.'); continue; }
    const entry = item as Record<string, unknown>;
    if (typeof entry.fn !== 'string' || !AGGREGATE_FUNCTIONS.has(entry.fn)) {
      errors.push(`INVALID_AGGREGATE_FN: "${String(entry.fn)}" tanınmıyor.`);
      continue;
    }
    const fn = entry.fn as AggregateFunction;
    if (fn === 'count') {
      // count satır sayar; kolon şart değil ama verilmişse doğrulanır.
      if (entry.column !== undefined && entry.column !== null && !knownColumn(entry.column, 'aggregate')) continue;
    } else if (!knownColumn(entry.column, 'aggregate')) {
      continue;
    }
    const column = typeof entry.column === 'string' ? entry.column : '*';
    if (NUMERIC_ONLY_AGGREGATES.has(fn) && column !== '*' && !isNumericColumn(column)) {
      errors.push(`TYPE_MISMATCH: "${column}" sayısal olmadığı için "${fn}" uygulanamaz.`);
      continue;
    }
    const as = typeof entry.as === 'string' && entry.as.trim() ? entry.as.trim().slice(0, 80) : `${fn}_${column}`;
    if (usedAliases.has(as)) { errors.push(`DUPLICATE_ALIAS: "${as}" birden fazla kez kullanılıyor.`); continue; }
    usedAliases.add(as);
    aggregate.push({ fn, column, as });
  }

  // having yalnızca aggregate alias'larına, groupBy kolonlarına veya ham
  // veri kolonlarına referans verebilir; başka her şey INVALID_HAVING_REFERENCE
  // olarak reddedilir.
  const havingReferenceable = new Set([...aggregate.map((a) => a.as), ...groupBy]);
  const having = parseFilters(input.having, 'having', limits.maxHaving, havingReferenceable, 'INVALID_HAVING_REFERENCE', true);

  // ── orderBy ─────────────────────────────────────────────────────────────
  const orderByInput = Array.isArray(input.orderBy) ? input.orderBy : [];
  if (orderByInput.length > limits.maxOrderBy) {
    errors.push(`TOO_MANY_ORDER_BY: en fazla ${limits.maxOrderBy} sıralama kolonu olabilir.`);
  }
  const orderBy: PlanOrderBy[] = [];
  const orderableNames = new Set([...columnTypes.keys(), ...aggregate.map((a) => a.as)]);
  for (const item of orderByInput.slice(0, limits.maxOrderBy)) {
    if (!item || typeof item !== 'object') { errors.push('INVALID_ORDER_BY: geçersiz sıralama girdisi.'); continue; }
    const entry = item as Record<string, unknown>;
    if (typeof entry.column !== 'string' || !orderableNames.has(entry.column)) {
      errors.push(`INVALID_ORDER_BY_COLUMN: "${String(entry.column)}" sıralanamaz (seçili kolon veya takma ad değil).`);
      continue;
    }
    const direction = entry.direction === 'desc' ? 'desc' : 'asc';
    orderBy.push({ column: entry.column, direction });
  }

  // ── limit ───────────────────────────────────────────────────────────────
  const rawLimit = Number(input.limit);
  let limit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 100;
  if (limit > limits.maxRows) {
    errors.push(`LIMIT_TOO_HIGH: en fazla ${limits.maxRows} satır istenebilir.`);
    limit = limits.maxRows;
  }

  // ── timeGrain / timeColumn ──────────────────────────────────────────────
  let timeGrain: TimeGrain | undefined;
  let timeColumn: string | undefined;
  if (input.timeGrain !== undefined && input.timeGrain !== null) {
    if (typeof input.timeGrain !== 'string' || !TIME_GRAINS.has(input.timeGrain)) {
      errors.push(`INVALID_TIME_GRAIN: "${String(input.timeGrain)}" tanınmıyor.`);
    } else {
      timeGrain = input.timeGrain as TimeGrain;
    }
  }
  if (input.timeColumn !== undefined && input.timeColumn !== null) {
    if (knownColumn(input.timeColumn, 'timeColumn')) {
      const type = columnTypes.get(input.timeColumn as string);
      if (type !== 'datetime') {
        errors.push(`TYPE_MISMATCH: "${input.timeColumn}" tarih/saat tipinde değil.`);
      } else {
        timeColumn = input.timeColumn as string;
      }
    }
  }
  if (timeGrain && !timeColumn) {
    errors.push('MISSING_TIME_COLUMN: timeGrain belirtildiyse timeColumn da gereklidir.');
  }

  // select veya aggregate/groupBy'dan en az biri olmalı; tamamen boş plan anlamsızdır.
  if (select.length === 0 && aggregate.length === 0 && groupBy.length === 0) {
    errors.push('EMPTY_PLAN: en az bir select, groupBy veya aggregate belirtilmelidir.');
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    errors: [],
    plan: { select, filters, groupBy, aggregate, having, orderBy, limit, timeGrain, timeColumn }
  };
}
