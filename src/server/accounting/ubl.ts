import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { parseCsvShared } from '../ml/parser';
import { CanonicalDocument, DocumentType, toCanonicalCsv } from './canonical';

const MAX_XML_TAGS = 200_000;
const MAX_XML_DEPTH = 128;

export interface UblNormalizedInvoice {
  csv: string;
  rowCount: number;
  columnCount: number;
  warnings: string[];
}

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value).trim() || null;
  if (typeof value === 'object' && '#text' in (value as Record<string, unknown>)) return text((value as Record<string, unknown>)['#text']);
  return null;
}

function finiteNumber(value: unknown): number | null {
  const raw = text(value);
  if (!raw) return null;
  const parsed = Number(raw.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

function safeXmlShape(xml: string): void {
  if (!/^\s*<\?xml\b|^\s*<(?:[A-Za-z_][\w.-]*:)?(?:Invoice|CreditNote)\b/.test(xml)) {
    throw new Error('XML içeriği UBL Invoice veya CreditNote belgesi değil.');
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error('DOCTYPE veya ENTITY içeren XML dosyaları güvenlik nedeniyle kabul edilmiyor.');
  }
  if (xml.includes('\0') || xml.includes('\uFFFD')) throw new Error('XML dosyası geçerli UTF-8 metin değil.');
  const tags = xml.match(/<[^>]+>/g) ?? [];
  if (tags.length > MAX_XML_TAGS) throw new Error('XML dosyası güvenli etiket sayısı sınırını aşıyor.');
  let depth = 0;
  for (const tag of tags) {
    if (/^<\//.test(tag)) depth -= 1;
    else if (!/^<\?|^<!|\/>$/.test(tag)) depth += 1;
    if (depth > MAX_XML_DEPTH) throw new Error('XML dosyası güvenli iç içe geçme sınırını aşıyor.');
    if (depth < 0) throw new Error('XML etiket yapısı geçersiz.');
  }
}

function partyName(partyContainer: unknown): string | null {
  const party = (partyContainer as Record<string, unknown> | undefined)?.Party as Record<string, unknown> | undefined;
  const partyNameValue = asArray(party?.PartyName as unknown[] | undefined)[0] as Record<string, unknown> | undefined;
  return text(partyNameValue?.Name)
    ?? text((party?.PartyLegalEntity as Record<string, unknown> | undefined)?.RegistrationName)
    ?? null;
}

function partyTaxNumber(partyContainer: unknown): string | null {
  const party = (partyContainer as Record<string, unknown> | undefined)?.Party as Record<string, unknown> | undefined;
  const identifications = asArray(party?.PartyIdentification as unknown[] | undefined) as Array<Record<string, unknown>>;
  const preferred = identifications.find((entry) => {
    const id = entry?.ID as Record<string, unknown> | undefined;
    return /^(VKN|TCKN)$/.test(String(id?.['@_schemeID'] ?? '').toLocaleUpperCase('tr-TR'));
  }) ?? identifications[0];
  return text(preferred?.ID);
}

function invoiceLineDescription(root: Record<string, unknown>): string | null {
  const lines = asArray((root.InvoiceLine ?? root.CreditNoteLine) as unknown[] | undefined) as Array<Record<string, unknown>>;
  const names = lines.map((line) => {
    const item = line.Item as Record<string, unknown> | undefined;
    return text(item?.Name) ?? text(item?.Description);
  }).filter((value): value is string => Boolean(value));
  return names.length > 0 ? names.slice(0, 5).join(' | ') : null;
}

/**
 * UBL-TR/e-Fatura XML'ini kanonik muhasebe CSV'sine dönüştürür.
 * Fatura yönü XML'den tahmin edilmez; kullanıcı `sales_invoice` veya
 * `purchase_invoice` seçimini yükleme sırasında açıkça yapar.
 */
export function ublXmlToCanonicalCsv(xml: string, direction: DocumentType): UblNormalizedInvoice {
  if (direction !== 'sales_invoice' && direction !== 'purchase_invoice') {
    throw new Error('UBL faturası için "Kesilen satış faturası" veya "Gelen alış faturası" seçilmelidir.');
  }
  safeXmlShape(xml);
  const validation = XMLValidator.validate(xml, { allowBooleanAttributes: false });
  if (validation !== true) throw new Error('XML dosyası sözdizimi bakımından geçerli değil.');

  let parsed: Record<string, unknown>;
  try {
    parsed = new XMLParser({
      removeNSPrefix: true,
      ignoreAttributes: false,
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: true,
      processEntities: false
    }).parse(xml) as Record<string, unknown>;
  } catch {
    throw new Error('UBL XML dosyası güvenli biçimde çözümlenemedi.');
  }
  const isCreditNote = Boolean(parsed.CreditNote);
  const root = (parsed.Invoice ?? parsed.CreditNote) as Record<string, unknown> | undefined;
  if (!root) throw new Error('XML kökünde UBL Invoice veya CreditNote bulunamadı.');

  const monetary = (root.LegalMonetaryTotal ?? root.RequestedMonetaryTotal) as Record<string, unknown> | undefined;
  const taxTotal = asArray(root.TaxTotal as unknown[] | undefined)[0] as Record<string, unknown> | undefined;
  const taxSubtotal = asArray(taxTotal?.TaxSubtotal as unknown[] | undefined)[0] as Record<string, unknown> | undefined;
  const taxCategory = taxSubtotal?.TaxCategory as Record<string, unknown> | undefined;
  const sign = isCreditNote ? -1 : 1;
  const signed = (value: number | null) => value === null ? null : Math.abs(value) * sign;
  const supplier = root.AccountingSupplierParty;
  const customer = root.AccountingCustomerParty;
  const counterparty = direction === 'sales_invoice' ? customer : supplier;
  const notes = asArray(root.Note as unknown[] | undefined).map(text).filter((value): value is string => Boolean(value));
  const lineDescription = invoiceLineDescription(root);
  const uuid = text(root.UUID);

  const document: CanonicalDocument = {
    documentType: direction,
    documentSubtype: isCreditNote ? (direction === 'sales_invoice' ? 'sales_return' : 'purchase_return') : null,
    documentTypeSource: 'explicit',
    documentNo: text(root.ID),
    documentDate: text(root.IssueDate),
    dueDate: text(root.DueDate),
    paymentDate: null,
    counterparty: partyName(counterparty),
    taxNumber: partyTaxNumber(counterparty),
    description: [uuid ? `ETTN: ${uuid}` : null, ...notes.slice(0, 2), lineDescription].filter(Boolean).join(' | ') || null,
    accountCode: null,
    category: text(root.InvoiceTypeCode ?? root.CreditNoteTypeCode),
    costType: null,
    currency: text(root.DocumentCurrencyCode),
    exchangeRate: null,
    netAmount: signed(finiteNumber(monetary?.TaxExclusiveAmount ?? monetary?.LineExtensionAmount)),
    taxRate: finiteNumber(taxCategory?.Percent),
    taxAmount: signed(finiteNumber(taxTotal?.TaxAmount)),
    grossAmount: signed(finiteNumber(monetary?.PayableAmount ?? monetary?.TaxInclusiveAmount)),
    paymentStatus: null,
    paidAmount: null,
    openAmount: null,
    openItemType: null,
    openCurrency: null,
    debitBaseAmount: null,
    creditBaseAmount: null,
    baseCurrency: null,
    quantity: null,
    unitPrice: null,
    discountRate: null,
    discountAmount: null,
    sourceRow: 1
  };
  if (!document.documentNo || !document.documentDate || document.grossAmount === null) {
    throw new Error('UBL belgesinde fatura numarası, düzenleme tarihi veya ödenecek tutar bulunamadı.');
  }
  const csv = toCanonicalCsv([document]);
  const rows = parseCsvShared(csv);
  const warnings = [
    direction === 'sales_invoice'
      ? 'UBL belgesi kullanıcı seçimine göre kesilen satış faturası olarak aktarıldı.'
      : 'UBL belgesi kullanıcı seçimine göre gelen alış faturası olarak aktarıldı.'
  ];
  if (isCreditNote) warnings.push('UBL CreditNote belgesi tutarları azaltıcı etki için negatif aktarıldı.');
  return { csv, rowCount: 1, columnCount: rows[0]?.length ?? 0, warnings };
}
