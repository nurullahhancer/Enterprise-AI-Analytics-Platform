/**
 * Doğrulanmış bir `QueryPlan`'ı Türkçe, tek paragraflık bir özete çevirir.
 *
 * Amaç şeffaflık: kullanıcı, doğal dil sorusunun sisteme *tam olarak* ne
 * yaptırdığını sonucu görmeden önce okuyabilsin. Bu fonksiyon saf ve
 * deterministiktir — LLM çağrısı yapmaz, veriye dokunmaz — çünkü açıklamanın
 * yürütülen planla birebir örtüşmesi gerekir; ikinci bir model çağrısı bu
 * garantiyi bozardı.
 */

import { AggregateFunction, FilterOperator, PlanFilter, QueryPlan, TimeGrain } from './planSchema';

const AGGREGATE_LABEL: Record<AggregateFunction, string> = {
  sum: 'toplamını',
  avg: 'ortalamasını',
  min: 'en düşük değerini',
  max: 'en yüksek değerini',
  count: 'kayıt sayısını',
  countDistinct: 'benzersiz değer sayısını',
  median: 'medyanını'
};

const TIME_GRAIN_LABEL: Record<TimeGrain, string> = {
  day: 'güne',
  week: 'haftaya',
  month: 'aya',
  quarter: 'çeyreğe',
  year: 'yıla'
};

const OPERATOR_LABEL: Record<FilterOperator, string> = {
  eq: 'eşittir',
  neq: 'eşit değildir',
  gt: 'büyüktür',
  gte: 'büyük veya eşittir',
  lt: 'küçüktür',
  lte: 'küçük veya eşittir',
  contains: 'içerir',
  notContains: 'içermez',
  in: 'şunlardan biridir',
  notIn: 'şunlardan hiçbiri değildir',
  between: 'şu aralıktadır',
  isNull: 'boştur',
  isNotNull: 'boş değildir'
};

const MAX_LISTED_VALUES = 5;

function formatValue(value: PlanFilter['value']): string {
  if (value === undefined) return '';
  if (Array.isArray(value)) {
    const shown = value.slice(0, MAX_LISTED_VALUES).map((item) => String(item));
    const rest = value.length - shown.length;
    return rest > 0 ? `${shown.join(', ')} ve ${rest} değer daha` : shown.join(', ');
  }
  return String(value);
}

function describeFilter(filter: PlanFilter): string {
  const label = OPERATOR_LABEL[filter.op];
  if (filter.op === 'isNull' || filter.op === 'isNotNull') {
    return `"${filter.column}" ${label}`;
  }
  if (filter.op === 'between' && Array.isArray(filter.value)) {
    return `"${filter.column}" ${filter.value[0]} ile ${filter.value[1]} arasındadır`;
  }
  return `"${filter.column}" ${label} ${formatValue(filter.value)}`;
}

function joinClauses(parts: string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')} ve ${parts[parts.length - 1]}`;
}

/**
 * Planın insan tarafından okunabilir özeti. Arayüzde sonuç tablosunun
 * üstünde gösterilir; kullanıcı yanlış yorumlanmış bir soruyu buradan fark eder.
 */
export function explainQueryPlan(plan: QueryPlan): string {
  const sentences: string[] = [];

  if (plan.filters.length > 0) {
    sentences.push(`Önce ${joinClauses(plan.filters.map(describeFilter))} koşulunu sağlayan satırları süzdüm.`);
  }

  if (plan.groupBy.length > 0) {
    const grouped = plan.groupBy.map((column) => {
      if (plan.timeColumn === column && plan.timeGrain) {
        return `"${column}" kolonunu ${TIME_GRAIN_LABEL[plan.timeGrain]} göre`;
      }
      return `"${column}" kolonuna göre`;
    });
    sentences.push(`Ardından ${joinClauses(grouped)} grupladım.`);
  }

  if (plan.aggregate.length > 0) {
    const aggregates = plan.aggregate.map((item) => {
      if (item.fn === 'count' && item.column === '*') {
        return `her gruptaki kayıt sayısını "${item.as}" olarak hesapladım`;
      }
      return `"${item.column}" kolonunun ${AGGREGATE_LABEL[item.fn]} "${item.as}" olarak hesapladım`;
    });
    sentences.push(`${joinClauses(aggregates)}.`);
  } else if (plan.select.length > 0) {
    const columns = plan.select.map((item) => (item.as ? `"${item.column}" (${item.as})` : `"${item.column}"`));
    sentences.push(`${joinClauses(columns)} kolonlarını listeledim.`);
  }

  if (plan.having.length > 0) {
    sentences.push(`Gruplardan yalnızca ${joinClauses(plan.having.map(describeFilter))} olanları bıraktım.`);
  }

  if (plan.orderBy.length > 0) {
    const ordered = plan.orderBy.map(
      (item) => `"${item.column}" kolonuna göre ${item.direction === 'desc' ? 'azalan' : 'artan'}`
    );
    sentences.push(`Sonuçları ${joinClauses(ordered)} sırayla dizdim.`);
  }

  sentences.push(`En fazla ${plan.limit} satır gösteriyorum.`);

  return sentences.join(' ');
}
