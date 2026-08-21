import ExcelJS from 'exceljs';
import * as XLSX from '@e965/xlsx';
import { normalizeLabel } from '../ml/parser';

export interface NormalizedTabularData {
  csv: string;
  rowCount: number;
  columnCount: number;
  warnings: string[];
}

const DEFAULT_MAX_ROWS = 250_000;
const DEFAULT_MAX_COLUMNS = 500;
const MAX_ZIP_ENTRIES = 2_048;
const MAX_ZIP_UNCOMPRESSED_BYTES = 150 * 1024 * 1024;
const MAX_ZIP_COMPRESSION_RATIO = 100;
const XLS_CFB_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function neutralizeSpreadsheetFormula(value: string): string {
  return /^[\t\r ]*[=+\-@]/.test(value) ? `'${value}` : value;
}

export function csvCell(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const raw = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
  if (raw.length > 65_536) throw new Error('Bir veri hücresi izin verilen 65.536 karakter sınırını aşıyor.');
  const text = typeof value === 'string' ? neutralizeSpreadsheetFormula(raw) : raw;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function recordsToCsv(
  input: unknown[],
  options: { maxRows?: number; maxColumns?: number; sourceLabel?: string } = {}
): NormalizedTabularData {
  const sourceLabel = options.sourceLabel || 'JSON';
  const maxRows = Math.max(1, Math.min(options.maxRows || DEFAULT_MAX_ROWS, DEFAULT_MAX_ROWS));
  const maxColumns = Math.max(1, Math.min(options.maxColumns || DEFAULT_MAX_COLUMNS, DEFAULT_MAX_COLUMNS));
  if (input.length === 0) throw new Error(`${sourceLabel} kaynağında analiz edilecek kayıt bulunamadı.`);
  if (input.length > maxRows) throw new Error(`${sourceLabel} kaynağı en fazla ${maxRows.toLocaleString('tr-TR')} kayıt içerebilir.`);
  if (input.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new Error(`${sourceLabel} verisi nesnelerden oluşan bir liste olmalıdır.`);
  }

  const records = input as Array<Record<string, unknown>>;
  const headers: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    for (const rawHeader of Object.keys(record)) {
      const header = rawHeader.replace(/[\r\n\0]/g, ' ').trim();
      if (!header || seen.has(header)) continue;
      if (headers.length >= maxColumns) throw new Error(`${sourceLabel} kaynağı en fazla ${maxColumns} kolon içerebilir.`);
      seen.add(header);
      headers.push(header);
    }
  }
  if (headers.length === 0) throw new Error(`${sourceLabel} kayıtlarında kolon bulunamadı.`);

  return {
    csv: [
      headers.map(csvCell).join(','),
      ...records.map((record) => headers.map((header) => csvCell(record[header])).join(','))
    ].join('\n'),
    rowCount: records.length,
    columnCount: headers.length,
    warnings: []
  };
}

export function jsonValueToCsv(parsed: unknown): NormalizedTabularData {
  if (Array.isArray(parsed)) return recordsToCsv(parsed, { sourceLabel: 'JSON' });
  if (!parsed || typeof parsed !== 'object') throw new Error('JSON kökü bir nesne veya nesne listesi olmalıdır.');
  const record = parsed as Record<string, unknown>;
  for (const key of ['data', 'items', 'results', 'records']) {
    if (Array.isArray(record[key])) return recordsToCsv(record[key] as unknown[], { sourceLabel: 'JSON' });
  }
  return recordsToCsv([record], { sourceLabel: 'JSON' });
}

export function jsonToCsv(content: string): NormalizedTabularData {
  try {
    return jsonValueToCsv(JSON.parse(content));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('JSON dosyası geçerli bir JSON belgesi değil.');
    throw error;
  }
}

function validateXlsxArchive(buffer: Buffer): void {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('Dosya uzantısı XLSX olsa da içerik geçerli bir XLSX arşivi değil.');
  }
  const searchStart = Math.max(0, buffer.length - 65_557);
  let endOffset = -1;
  for (let offset = buffer.length - 22; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) throw new Error('XLSX merkez dizini bulunamadı.');
  const entryCount = buffer.readUInt16LE(endOffset + 10);
  let offset = buffer.readUInt32LE(endOffset + 16);
  if (entryCount < 1 || entryCount > MAX_ZIP_ENTRIES) throw new Error('XLSX arşivi güvenli dosya sayısı sınırını aşıyor.');

  let totalCompressed = 0;
  let totalUncompressed = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('XLSX merkez dizini bozuk.');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) throw new Error('XLSX dosya adı alanı bozuk.');
    const name = buffer.subarray(nameStart, nameEnd).toString('utf8').replace(/\\/g, '/');
    if ((flags & 0x1) !== 0) throw new Error('Şifreli XLSX dosyaları desteklenmiyor.');
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error('XLSX arşivinde güvenli olmayan dosya yolu var.');
    if (/vbaproject\.bin|macrosheets|xlm/i.test(name)) throw new Error('Makro içeren Excel dosyaları kabul edilmiyor.');
    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
    offset = nameEnd + extraLength + commentLength;
  }
  const ratio = totalUncompressed / Math.max(totalCompressed, 1);
  if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES || ratio > MAX_ZIP_COMPRESSION_RATIO) {
    throw new Error('XLSX arşivi güvenli açılmış boyut veya sıkıştırma oranı sınırını aşıyor.');
  }
}

function excelCellValue(cell: ExcelJS.Cell): unknown {
  const value = cell.value;
  if (value && typeof value === 'object') {
    if ('formula' in value || 'sharedFormula' in value) throw new Error('Excel formülleri güvenlik nedeniyle kabul edilmiyor.');
    if ('richText' in value && Array.isArray(value.richText)) return value.richText.map((part) => part.text).join('');
    if ('text' in value && typeof value.text === 'string') return value.text;
    if (value instanceof Date) return value;
  }
  return value;
}

export async function excelBufferToCsv(
  buffer: Buffer,
  options: { maxRows?: number; maxColumns?: number } = {}
): Promise<NormalizedTabularData> {
  validateXlsxArchive(buffer);
  const maxRows = Math.max(1, Math.min(options.maxRows || DEFAULT_MAX_ROWS, DEFAULT_MAX_ROWS));
  const maxColumns = Math.max(1, Math.min(options.maxColumns || DEFAULT_MAX_COLUMNS, DEFAULT_MAX_COLUMNS));
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new Error('Excel dosyası okunamadı. Lütfen geçerli ve şifresiz bir .xlsx dosyası yükleyin.');
  }
  const worksheets = workbook.worksheets.filter((worksheet) => worksheet.rowCount >= 2);
  if (worksheets.length === 0) throw new Error('Excel dosyasında başlık ve veri satırı içeren çalışma sayfası bulunamadı.');

  const readHeaders = (worksheet: ExcelJS.Worksheet): string[] => {
    if (worksheet.columnCount > maxColumns) throw new Error(`"${worksheet.name}" sayfası en fazla ${maxColumns} kolon içerebilir.`);
    const headers: string[] = [];
    const seen = new Set<string>();
    for (let column = 1; column <= worksheet.columnCount; column += 1) {
      const header = String(excelCellValue(worksheet.getCell(1, column)) ?? '').replace(/[\r\n\0]/g, ' ').trim();
      if (!header) throw new Error(`"${worksheet.name}" sayfasının başlık satırında boş kolon adı bulunuyor.`);
      const normalized = normalizeLabel(header);
      if (seen.has(normalized)) throw new Error(`"${worksheet.name}" sayfasında yinelenen kolon adı var: ${header}`);
      seen.add(normalized);
      headers.push(header);
    }
    return headers;
  };

  const headers = readHeaders(worksheets[0]);
  const expectedHeaders = headers.map(normalizeLabel);
  const records: Array<Record<string, unknown>> = [];
  for (const worksheet of worksheets) {
    const sheetHeaders = readHeaders(worksheet);
    const compatible = sheetHeaders.length === headers.length
      && sheetHeaders.every((header, index) => normalizeLabel(header) === expectedHeaders[index]);
    if (!compatible) {
      throw new Error(
        `Excel sayfalarının kolonları farklı: "${worksheets[0].name}" ve "${worksheet.name}". ` +
        'Yanlış tabloların birleşmemesi için her sayfayı ayrı XLSX veya CSV dosyası olarak yükleyin.'
      );
    }
    for (let row = 2; row <= worksheet.rowCount; row += 1) {
      const record = Object.fromEntries(headers.map((header, index) => [header, excelCellValue(worksheet.getCell(row, index + 1))]));
      if (Object.values(record).some((value) => value !== null && value !== '')) records.push(record);
      if (records.length > maxRows) throw new Error(`Excel kaynağı en fazla ${maxRows.toLocaleString('tr-TR')} kayıt içerebilir. Hiçbir satır içe aktarılmadı.`);
    }
  }
  const normalized = recordsToCsv(records, { maxRows, maxColumns, sourceLabel: 'Excel' });
  return {
    ...normalized,
    warnings: worksheets.length > 1
      ? [`${worksheets.length} uyumlu Excel sayfası tek veri setinde birleştirildi: ${worksheets.map((sheet) => sheet.name).join(', ')}.`]
      : []
  };
}

/**
 * Excel 97-2003 BIFF (`.xls`) dönüştürücüsü.
 *
 * XLS, ZIP değil OLE/CFB kapsayıcısıdır; XLSX güvenlik denetimleri ona
 * uygulanamaz. Bu nedenle önce gerçek CFB imzası doğrulanır, ardından hücre
 * formülleri/makrolar reddedilir ve sayfa aralıkları JSON'a açılmadan önce
 * satır/kolon sınırlarına karşı kontrol edilir.
 */
export function legacyExcelBufferToCsv(
  buffer: Buffer,
  options: { maxRows?: number; maxColumns?: number } = {}
): NormalizedTabularData {
  if (buffer.length < XLS_CFB_SIGNATURE.length || !buffer.subarray(0, 8).equals(XLS_CFB_SIGNATURE)) {
    throw new Error('Dosya uzantısı XLS olsa da içerik geçerli bir Excel 97-2003 dosyası değil.');
  }
  const maxRows = Math.max(1, Math.min(options.maxRows || DEFAULT_MAX_ROWS, DEFAULT_MAX_ROWS));
  const maxColumns = Math.max(1, Math.min(options.maxColumns || DEFAULT_MAX_COLUMNS, DEFAULT_MAX_COLUMNS));
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, {
      type: 'buffer',
      raw: true,
      cellDates: true,
      cellFormula: true,
      cellHTML: false,
      cellNF: false,
      cellText: false,
      bookVBA: true,
      WTF: false
    });
  } catch {
    throw new Error('XLS dosyası okunamadı. Dosya bozuk, şifreli veya desteklenmeyen bir eski Excel biçiminde olabilir.');
  }
  if ((workbook as XLSX.WorkBook & { vbaraw?: unknown }).vbaraw) {
    throw new Error('Makro içeren XLS dosyaları güvenlik nedeniyle kabul edilmiyor.');
  }

  const dataSheets: Array<{ name: string; rows: unknown[][] }> = [];
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet || !sheet['!ref']) continue;
    const range = XLSX.utils.decode_range(sheet['!ref']);
    const rowCount = range.e.r - range.s.r + 1;
    const columnCount = range.e.c - range.s.c + 1;
    if (rowCount < 2) continue;
    if (columnCount > maxColumns) throw new Error(`"${name}" sayfası en fazla ${maxColumns} kolon içerebilir.`);
    if (rowCount - 1 > maxRows) throw new Error(`"${name}" sayfası en fazla ${maxRows.toLocaleString('tr-TR')} kayıt içerebilir; hiçbir satır içe aktarılmadı.`);
    for (const [address, cell] of Object.entries(sheet)) {
      if (address.startsWith('!')) continue;
      if (cell && typeof cell === 'object' && 'f' in cell && cell.f) {
        throw new Error('Excel formülleri güvenlik nedeniyle kabul edilmiyor. Formülleri değer olarak yapıştırıp yeniden yükleyin.');
      }
    }
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '' });
    dataSheets.push({ name, rows });
  }
  if (dataSheets.length === 0) throw new Error('XLS dosyasında başlık ve veri satırı içeren çalışma sayfası bulunamadı.');

  const headers = dataSheets[0].rows[0].map((value) => String(value ?? '').replace(/[\r\n\0]/g, ' ').trim());
  if (headers.some((header) => !header)) throw new Error(`"${dataSheets[0].name}" sayfasının başlık satırında boş kolon adı bulunuyor.`);
  const normalizedHeaders = headers.map(normalizeLabel);
  if (new Set(normalizedHeaders).size !== normalizedHeaders.length) throw new Error(`"${dataSheets[0].name}" sayfasında yinelenen kolon adı var.`);

  const records: Array<Record<string, unknown>> = [];
  for (const sheet of dataSheets) {
    const sheetHeaders = sheet.rows[0].map((value) => String(value ?? '').replace(/[\r\n\0]/g, ' ').trim());
    const compatible = sheetHeaders.length === headers.length
      && sheetHeaders.every((header, index) => normalizeLabel(header) === normalizedHeaders[index]);
    if (!compatible) {
      throw new Error(
        `XLS sayfalarının kolonları farklı: "${dataSheets[0].name}" ve "${sheet.name}". ` +
        'Yanlış tabloların birleşmemesi için her sayfayı ayrı XLS veya CSV dosyası olarak yükleyin.'
      );
    }
    for (const row of sheet.rows.slice(1)) {
      if (!row.some((value) => value !== null && value !== undefined && value !== '')) continue;
      records.push(Object.fromEntries(headers.map((header, index) => [header, row[index] ?? ''])));
      if (records.length > maxRows) throw new Error(`XLS kaynağı en fazla ${maxRows.toLocaleString('tr-TR')} kayıt içerebilir; hiçbir satır içe aktarılmadı.`);
    }
  }
  const normalized = recordsToCsv(records, { maxRows, maxColumns, sourceLabel: 'XLS' });
  return {
    ...normalized,
    warnings: dataSheets.length > 1
      ? [`${dataSheets.length} uyumlu XLS sayfası tek veri setinde birleştirildi: ${dataSheets.map((sheet) => sheet.name).join(', ')}.`]
      : []
  };
}
