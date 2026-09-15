import { normalizeLabel } from '../ml/parser';

export type FinancialDocumentKind = 'salesInvoices' | 'salesReturns' | 'purchaseInvoices'
  | 'purchaseReturns' | 'expenses' | 'paymentsIn' | 'paymentsOut' | 'other';

/** Shared by the overview, financial engine and accounting KPIs. */
export function financialDocumentKind(rawType: string, rawSubtype = ''): FinancialDocumentKind {
  const value = normalizeLabel(rawSubtype || rawType);
  if (/alis.*iade|purchase.*return|vendor.*credit/.test(value)) return 'purchaseReturns';
  if (/satis.*iade|sales.*return|customer.*credit|credit ?note/.test(value)
    || /(^| )(iade|iade faturasi|refund|return|returned|reversal|storno)( |$)/.test(value)) return 'salesReturns';
  if (/satis.*fatura|sales.*invoice/.test(value) || /^(satis|tevkifat|istisna|ihrackayitli)$/.test(value)) return 'salesInvoices';
  if (/alis.*fatura|purchase.*invoice/.test(value) || value === 'alis') return 'purchaseInvoices';
  if (/gider|expense/.test(value)) return 'expenses';
  if (/tahsil|payment.*in|collection/.test(value)) return 'paymentsIn';
  if (/odeme|payment.*out|tediye/.test(value)) return 'paymentsOut';
  return 'other';
}

export function isReturnDocument(value: string): boolean {
  const kind = financialDocumentKind(value);
  return kind === 'salesReturns' || kind === 'purchaseReturns';
}

/** Compare explicit type columns row by row; column order cannot decide the sign. */
export function resolveFinancialDocuments(headers: string[], rows: string[][], preferredColumn?: string | null) {
  const normalized = headers.map(normalizeLabel);
  const preferred = preferredColumn ? headers.indexOf(preferredColumn) : -1;
  const indices = preferred >= 0 ? [preferred] : normalized.flatMap((name, index) =>
    /^(belge|fatura|fis|evrak|islem|hareket) (turu|tipi|tur|tip)$|^(document|invoice|voucher|transaction) type$|^type$/.test(name) ? [index] : []);
  const subtype = normalized.indexOf('belge alt turu');
  const conflictingRows: number[] = [];
  const kinds = rows.map((row, index) => {
    const alternatives = indices.map((column) => financialDocumentKind(row[column] ?? '', subtype < 0 ? '' : row[subtype] ?? ''));
    if (indices.length === 0 && subtype >= 0) alternatives.push(financialDocumentKind('', row[subtype] ?? ''));
    const known = [...new Set(alternatives.filter((kind) => kind !== 'other'))];
    if (known.length > 1) conflictingRows.push(index + 2);
    return known.length === 1 ? known[0] : 'other';
  });
  return { indices, kinds, conflictingRows, hasTypeColumn: indices.length > 0 || subtype >= 0 };
}
