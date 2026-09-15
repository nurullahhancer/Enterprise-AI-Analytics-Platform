import { parseCsv, normalizeLabel } from '../ml/parser';
import { runSpecializedAnalysis } from '../intelligence/specialized';
import { performRootCauseAnalysis } from '../intelligence/engines/rootCause';
import type { DatasetType } from '../intelligence/types';

function parseNum(val: string): number | null {
  if (!val) return null;
  const cleaned = val.trim().replace(/\./g, '').replace(/,/g, '.');
  const n = Number(cleaned);
  if (!Number.isNaN(n)) return n;
  const direct = Number(val);
  return Number.isNaN(direct) ? null : direct;
}

export interface DataQueryFilter {
  column: string;
  operator: 'equals' | 'contains' | 'greater_than' | 'less_than';
  value: string;
}

export interface DataQueryParams {
  filter?: DataQueryFilter;
  groupBy?: string;
  aggregateColumn?: string;
  aggregation?: 'sum' | 'avg' | 'count' | 'min' | 'max';
  sortBy?: string;
  sortDirection?: 'asc' | 'desc';
  limit?: number;
}

export function executeDataQuery(fileContent: string, params: DataQueryParams) {
  const rows = parseCsv(fileContent);
  if (rows.length < 2) return { rows: [], totalCount: 0 };

  const headers = rows[0];
  const normalizedHeaders = headers.map(normalizeLabel);
  let body = rows.slice(1);

  // 1. Filtering
  if (params.filter && params.filter.column) {
    const filterColIdx = normalizedHeaders.findIndex((h) => h.includes(normalizeLabel(params.filter!.column)));
    if (filterColIdx !== -1) {
      const { operator, value } = params.filter;
      const targetNum = parseNum(value);
      const targetStr = value.toLowerCase();

      body = body.filter((r) => {
        const cell = (r[filterColIdx] || '').trim();
        const cellNum = parseNum(cell);

        if (operator === 'equals') {
          return cell.toLowerCase() === targetStr || (cellNum !== null && targetNum !== null && cellNum === targetNum);
        }
        if (operator === 'contains') {
          return cell.toLowerCase().includes(targetStr);
        }
        if (operator === 'greater_than' && cellNum !== null && targetNum !== null) {
          return cellNum > targetNum;
        }
        if (operator === 'less_than' && cellNum !== null && targetNum !== null) {
          return cellNum < targetNum;
        }
        return true;
      });
    }
  }

  // 2. GroupBy & Aggregation
  if (params.groupBy) {
    const groupColIdx = normalizedHeaders.findIndex((h) => h.includes(normalizeLabel(params.groupBy!)));
    const aggColIdx = params.aggregateColumn
      ? normalizedHeaders.findIndex((h) => h.includes(normalizeLabel(params.aggregateColumn!)))
      : -1;
    const aggType = params.aggregation || 'sum';

    if (groupColIdx !== -1) {
      const groups = new Map<string, number[]>();
      for (const r of body) {
        const key = (r[groupColIdx] || 'Bilinmeyen').trim();
        const val = aggColIdx !== -1 ? parseNum(r[aggColIdx] || '0') ?? 0 : 1;
        const list = groups.get(key) || [];
        list.push(val);
        groups.set(key, list);
      }

      let aggregatedResults = Array.from(groups.entries()).map(([groupKey, vals]) => {
        let resultVal = 0;
        if (aggType === 'count') resultVal = vals.length;
        else if (aggType === 'sum') resultVal = vals.reduce((a, b) => a + b, 0);
        else if (aggType === 'avg') resultVal = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
        else if (aggType === 'min') resultVal = vals.reduce((best, value) => Math.min(best, value), Number.POSITIVE_INFINITY);
        else if (aggType === 'max') resultVal = vals.reduce((best, value) => Math.max(best, value), Number.NEGATIVE_INFINITY);

        return {
          [params.groupBy!]: groupKey,
          [`${params.aggregateColumn || 'kayit'}_${aggType}`]: Math.round(resultVal * 100) / 100
        };
      });

      if (params.sortDirection === 'asc') {
        aggregatedResults.sort((a, b) => Number(Object.values(a)[1] || 0) - Number(Object.values(b)[1] || 0));
      } else {
        aggregatedResults.sort((a, b) => Number(Object.values(b)[1] || 0) - Number(Object.values(a)[1] || 0));
      }

      const limit = params.limit || 10;
      return {
        isAggregated: true,
        totalCount: aggregatedResults.length,
        rows: aggregatedResults.slice(0, limit)
      };
    }
  }

  // 3. Simple Sort and Limit
  if (params.sortBy) {
    const sortColIdx = normalizedHeaders.findIndex((h) => h.includes(normalizeLabel(params.sortBy!)));
    if (sortColIdx !== -1) {
      body.sort((a, b) => {
        const aNum = parseNum(a[sortColIdx]);
        const bNum = parseNum(b[sortColIdx]);
        if (aNum !== null && bNum !== null) {
          return params.sortDirection === 'asc' ? aNum - bNum : bNum - aNum;
        }
        return params.sortDirection === 'asc'
          ? (a[sortColIdx] || '').localeCompare(b[sortColIdx] || '')
          : (b[sortColIdx] || '').localeCompare(a[sortColIdx] || '');
      });
    }
  }

  const limit = params.limit || 10;
  const mappedRows = body.slice(0, limit).map((r) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => {
      obj[h] = r[i] || '';
    });
    return obj;
  });

  return {
    isAggregated: false,
    totalCount: body.length,
    rows: mappedRows
  };
}

export function executeSpecializedAnalysisTool(fileContent: string, datasetType: DatasetType) {
  return runSpecializedAnalysis(fileContent, datasetType);
}

export function executeRootCauseTool(fileContent: string, metricName?: string) {
  return performRootCauseAnalysis(fileContent, metricName);
}
