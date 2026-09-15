import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import * as XLSX from '@e965/xlsx';
import { normalizeLabel, raporToplamiSatiriMi } from '../ml/parser';
import { ciftTarafliDuzen, katlanmisBasliklar, katlanmisSatirlar, hesapBlokBasligi, defterToplamSatiriMi, yevmiyeDuzeniMi, maddeBlokBasligi, grupBasligiKatmaniMi, malzemeBlokBasligi } from './defterDuzeni';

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
const SPREADSHEETML_NAMESPACE = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const XLSX_COMPATIBILITY_XML = /^(?:xl\/(?:workbook|styles|sharedStrings)\.xml|xl\/worksheets\/[^/]+\.xml|xl\/tables\/[^/]+\.xml|xl\/comments[^/]*\.xml)$/i;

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

function primitiveArrayToRecords(
  values: unknown[],
  parent: Record<string, unknown>,
  valueKey: string
): Array<Record<string, unknown>> {
  const scalarMetadata = Object.fromEntries(
    Object.entries(parent)
      .filter(([key, value]) => key !== valueKey && (value === null || ['string', 'number', 'boolean'].includes(typeof value)))
      .map(([key, value]) => [`metadata_${key}`, value])
  );
  return values.map((value, index) => ({ index, value, ...scalarMetadata }));
}

function geoJsonFeaturesToRecords(features: unknown[]): Array<Record<string, unknown>> {
  return features.map((rawFeature, index) => {
    if (!rawFeature || typeof rawFeature !== 'object' || Array.isArray(rawFeature)) {
      return { feature_index: index, value: rawFeature };
    }
    const feature = rawFeature as Record<string, unknown>;
    const properties = feature.properties && typeof feature.properties === 'object' && !Array.isArray(feature.properties)
      ? feature.properties as Record<string, unknown>
      : {};
    const geometry = feature.geometry && typeof feature.geometry === 'object' && !Array.isArray(feature.geometry)
      ? feature.geometry as Record<string, unknown>
      : {};
    const coordinates = Array.isArray(geometry.coordinates) ? geometry.coordinates : null;
    const pointCoordinates = coordinates !== null && geometry.type === 'Point' && coordinates.length >= 2
      && coordinates.every((value) => typeof value === 'number' && Number.isFinite(value));

    return {
      feature_index: index,
      ...(feature.id === undefined ? {} : { feature_id: feature.id }),
      ...properties,
      ...(geometry.type === undefined ? {} : { geometry_type: geometry.type }),
      ...(pointCoordinates
        ? {
            longitude: coordinates![0],
            latitude: coordinates![1],
            ...(coordinates!.length >= 3 ? { altitude_or_depth: coordinates![2] } : {})
          }
        : coordinates === null ? {} : { geometry_coordinates: coordinates })
    };
  });
}

export function jsonValueToCsv(parsed: unknown): NormalizedTabularData {
  if (Array.isArray(parsed)) {
    const records = parsed.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ? parsed
      : primitiveArrayToRecords(parsed, {}, 'value');
    return recordsToCsv(records, { sourceLabel: 'JSON' });
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('JSON kökü bir nesne veya nesne listesi olmalıdır.');
  const record = parsed as Record<string, unknown>;

  if (record.type === 'FeatureCollection' && Array.isArray(record.features)) {
    return recordsToCsv(geoJsonFeaturesToRecords(record.features), { sourceLabel: 'GeoJSON' });
  }

  for (const key of ['data', 'items', 'results', 'records']) {
    if (!Array.isArray(record[key])) continue;
    const values = record[key] as unknown[];
    const records = values.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ? values
      : primitiveArrayToRecords(values, record, key);
    return recordsToCsv(records, { sourceLabel: 'JSON' });
  }

  // Bazı veri kaynakları (Vega raster/grid setleri gibi) kayıt dizisini
  // `values` adıyla, bazıları ise özel bir zarf anahtarıyla sunar.
  // Kök nesnenin tamamını tek hücreye JSON olarak koymak hem 64 KiB hücre
  // sınırını aşıyor hem de analize uygun değil. En büyük dizi tablo
  // omurgasıdır; skaler kök metadatası her satıra izlenebilirlik için eklenir.
  const arrayEntries = Object.entries(record)
    .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]) && entry[1].length > 0)
    .sort((a, b) => b[1].length - a[1].length);
  const [arrayKey, values] = arrayEntries[0] ?? [];
  if (arrayKey && values) {
    const records = values.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ? values
      : primitiveArrayToRecords(values, record, arrayKey);
    return recordsToCsv(records, { sourceLabel: 'JSON' });
  }

  const containsNestedCollection = Object.values(record).some((value) => value && typeof value === 'object');
  if (containsNestedCollection) {
    throw new Error('JSON nesnesi tabloya dönüştürülebilen bir kayıt listesi içermiyor. Kayıtları bir dizi olarak gönderin.');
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

class UnsafeSpreadsheetXmlError extends Error {}

interface XmlRootInfo {
  start: number;
  end: number;
  qName: string;
  localName: string;
  defaultNamespace: string | null;
  spreadsheetPrefixes: string[];
}

function xmlTagEnd(xml: string, start: number): number {
  let quote = '';
  for (let position = start + 1; position < xml.length; position += 1) {
    const character = xml[position];
    if (quote) {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '>') return position;
  }
  return -1;
}

function xmlRootInfo(xml: string): XmlRootInfo | null {
  let position = xml.charCodeAt(0) === 0xFEFF ? 1 : 0;
  while (position < xml.length) {
    while (/\s/.test(xml[position] || '')) position += 1;
    if (xml.startsWith('<?', position)) {
      const end = xml.indexOf('?>', position + 2);
      if (end === -1) return null;
      position = end + 2;
      continue;
    }
    if (xml.startsWith('<!--', position)) {
      const end = xml.indexOf('-->', position + 4);
      if (end === -1) return null;
      position = end + 3;
      continue;
    }
    break;
  }
  if (xml[position] !== '<' || /[!/?]/.test(xml[position + 1] || '')) return null;
  const end = xmlTagEnd(xml, position);
  if (end === -1) return null;
  const rootTag = xml.slice(position, end + 1);
  const nameMatch = rootTag.match(/^<([A-Za-z_][\w.:-]*)/);
  if (!nameMatch) return null;
  const qName = nameMatch[1];
  const defaultMatch = rootTag.match(/\sxmlns\s*=\s*(["'])([^"']+)\1/);
  const spreadsheetPrefixes = [...rootTag.matchAll(/\sxmlns:([A-Za-z_][\w.-]*)\s*=\s*(["'])([^"']+)\2/g)]
    .filter((match) => match[3] === SPREADSHEETML_NAMESPACE)
    .map((match) => match[1]);
  return {
    start: position,
    end,
    qName,
    localName: qName.includes(':') ? qName.slice(qName.indexOf(':') + 1) : qName,
    defaultNamespace: defaultMatch?.[2] ?? null,
    spreadsheetPrefixes: [...new Set(spreadsheetPrefixes)]
  };
}

interface XmlAttribute {
  name: string;
  value: string;
}

function xmlStartTagAttributes(tag: string): XmlAttribute[] {
  const elementMatch = tag.match(/^<[A-Za-z_][\w.:-]*/);
  if (!elementMatch) throw new UnsafeSpreadsheetXmlError('Excel XML etiketi güvenli biçimde ayrıştırılamadı.');
  const attributes: XmlAttribute[] = [];
  const seen = new Set<string>();
  let position = elementMatch[0].length;
  while (position < tag.length) {
    while (/\s/.test(tag[position] || '')) position += 1;
    if (tag[position] === '>' || (tag[position] === '/' && tag[position + 1] === '>')) return attributes;
    const nameMatch = tag.slice(position).match(/^([A-Za-z_][\w.:-]*)/);
    if (!nameMatch) throw new UnsafeSpreadsheetXmlError('Excel XML niteliği güvenli biçimde ayrıştırılamadı.');
    const name = nameMatch[1];
    if (seen.has(name)) throw new UnsafeSpreadsheetXmlError('Excel XML etiketinde yinelenen nitelik bulundu.');
    seen.add(name);
    position += name.length;
    while (/\s/.test(tag[position] || '')) position += 1;
    if (tag[position] !== '=') throw new UnsafeSpreadsheetXmlError('Excel XML niteliği güvenli biçimde ayrıştırılamadı.');
    position += 1;
    while (/\s/.test(tag[position] || '')) position += 1;
    const quote = tag[position];
    if (quote !== '"' && quote !== "'") throw new UnsafeSpreadsheetXmlError('Excel XML niteliği güvenli biçimde ayrıştırılamadı.');
    const valueEnd = tag.indexOf(quote, position + 1);
    if (valueEnd === -1) throw new UnsafeSpreadsheetXmlError('Excel XML niteliği güvenli biçimde ayrıştırılamadı.');
    const value = tag.slice(position + 1, valueEnd);
    if (value.includes('<')) throw new UnsafeSpreadsheetXmlError('Excel XML niteliğinde güvenli olmayan içerik bulundu.');
    attributes.push({ name, value });
    position = valueEnd + 1;
  }
  throw new UnsafeSpreadsheetXmlError('Excel XML etiketi güvenli biçimde ayrıştırılamadı.');
}

function assertSafeSpreadsheetPrefixRewrite(xml: string, root: XmlRootInfo, prefixes: Set<string>): void {
  let position = 0;
  while (position < xml.length) {
    const tagStart = xml.indexOf('<', position);
    if (tagStart === -1) return;
    const opaqueEnd = xml.startsWith('<!--', tagStart)
      ? xml.indexOf('-->', tagStart + 4)
      : xml.startsWith('<![CDATA[', tagStart)
        ? xml.indexOf(']]>', tagStart + 9)
        : xml.startsWith('<?', tagStart)
          ? xml.indexOf('?>', tagStart + 2)
          : -2;
    if (opaqueEnd !== -2) {
      if (opaqueEnd === -1) throw new UnsafeSpreadsheetXmlError('Excel XML içeriği güvenli biçimde ayrıştırılamadı.');
      position = opaqueEnd + (xml.startsWith('<?', tagStart) ? 2 : 3);
      continue;
    }
    if (xml.startsWith('<!', tagStart)) {
      throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde desteklenmeyen bir bildirim var.');
    }
    const tagEnd = xmlTagEnd(xml, tagStart);
    if (tagEnd === -1) throw new UnsafeSpreadsheetXmlError('Excel XML etiketi güvenli biçimde ayrıştırılamadı.');
    if (xml[tagStart + 1] !== '/') {
      const attributes = xmlStartTagAttributes(xml.slice(tagStart, tagEnd + 1));
      const isRoot = tagStart === root.start;
      for (const attribute of attributes) {
        if (attribute.name === 'xmlns') {
          if (!isRoot && attribute.value !== SPREADSHEETML_NAMESPACE) {
            throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde çakışan alt ad alanı bulundu.');
          }
          continue;
        }
        if (attribute.name.startsWith('xmlns:')) {
          const declaredPrefix = attribute.name.slice('xmlns:'.length);
          if (prefixes.has(declaredPrefix)
            && (!isRoot || attribute.value !== SPREADSHEETML_NAMESPACE)) {
            throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde yeniden bağlanan ad alanı öneki bulundu.');
          }
          continue;
        }
        const separator = attribute.name.indexOf(':');
        if (separator !== -1 && prefixes.has(attribute.name.slice(0, separator))) {
          throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde güvenle dönüştürülemeyen önekli nitelik bulundu.');
        }
      }
    }
    position = tagEnd + 1;
  }
}

/**
 * Rewrites element QNames only. Attribute names (`r:id`), comments, CDATA,
 * processing instructions and cell text are deliberately left untouched.
 */
function stripElementNamespacePrefixes(xml: string, prefixes: Set<string>): string {
  let result = '';
  let position = 0;
  while (position < xml.length) {
    const tagStart = xml.indexOf('<', position);
    if (tagStart === -1) return result + xml.slice(position);
    result += xml.slice(position, tagStart);

    const opaqueEnd = xml.startsWith('<!--', tagStart)
      ? xml.indexOf('-->', tagStart + 4)
      : xml.startsWith('<![CDATA[', tagStart)
        ? xml.indexOf(']]>', tagStart + 9)
        : xml.startsWith('<?', tagStart)
          ? xml.indexOf('?>', tagStart + 2)
          : -2;
    if (opaqueEnd !== -2) {
      if (opaqueEnd === -1) throw new UnsafeSpreadsheetXmlError('Excel XML içeriği güvenli biçimde ayrıştırılamadı.');
      const terminatorLength = xml.startsWith('<?', tagStart) ? 2 : 3;
      result += xml.slice(tagStart, opaqueEnd + terminatorLength);
      position = opaqueEnd + terminatorLength;
      continue;
    }

    let nameStart = tagStart + 1;
    if (xml[nameStart] === '/') nameStart += 1;
    const nameMatch = xml.slice(nameStart).match(/^([A-Za-z_][\w.:-]*)/);
    if (!nameMatch) {
      result += '<';
      position = tagStart + 1;
      continue;
    }
    const qName = nameMatch[1];
    const separator = qName.indexOf(':');
    const prefix = separator === -1 ? '' : qName.slice(0, separator);
    result += xml.slice(tagStart, nameStart);
    result += prefix && prefixes.has(prefix) ? qName.slice(separator + 1) : qName;
    position = nameStart + qName.length;
  }
  return result;
}

function normalizePrefixedSpreadsheetXml(xml: string): string | null {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde güvenli olmayan DTD/ENTITY tanımı var.');
  }
  const root = xmlRootInfo(xml);
  if (!root || root.spreadsheetPrefixes.length === 0) return null;
  const rootPrefix = root.qName.includes(':') ? root.qName.slice(0, root.qName.indexOf(':')) : '';
  if (!rootPrefix || !root.spreadsheetPrefixes.includes(rootPrefix)) return null;
  if (root.defaultNamespace && root.defaultNamespace !== SPREADSHEETML_NAMESPACE) {
    throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde çakışan kök ad alanı bulundu.');
  }

  const spreadsheetPrefixes = new Set(root.spreadsheetPrefixes);
  assertSafeSpreadsheetPrefixRewrite(xml, root, spreadsheetPrefixes);
  let normalized = stripElementNamespacePrefixes(xml, spreadsheetPrefixes);
  if (!root.defaultNamespace) {
    const normalizedRoot = xmlRootInfo(normalized);
    if (!normalizedRoot) throw new UnsafeSpreadsheetXmlError('Excel XML kökü güvenli biçimde okunamadı.');
    const rootTag = normalized.slice(normalizedRoot.start, normalizedRoot.end + 1);
    const namespaceDeclaration = [...rootTag.matchAll(/\sxmlns:([A-Za-z_][\w.-]*)\s*=\s*(["'])([^"']+)\2/g)]
      .find((match) => match[1] === rootPrefix && match[3] === SPREADSHEETML_NAMESPACE);
    if (!namespaceDeclaration || namespaceDeclaration.index === undefined) {
      throw new UnsafeSpreadsheetXmlError('Excel XML ad alanı güvenli biçimde normalleştirilemedi.');
    }
    const leadingWhitespace = namespaceDeclaration[0].match(/^\s+/)?.[0] || ' ';
    const quote = namespaceDeclaration[2];
    const promotedDeclaration = `${leadingWhitespace}xmlns=${quote}${SPREADSHEETML_NAMESPACE}${quote}`;
    const declarationStart = normalizedRoot.start + namespaceDeclaration.index;
    normalized = normalized.slice(0, declarationStart)
      + promotedDeclaration
      + normalized.slice(declarationStart + namespaceDeclaration[0].length);
  }
  return normalized;
}

async function normalizePrefixedSpreadsheetMlArchive(buffer: Buffer): Promise<Buffer | null> {
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true, createFolders: false });
  const workbookEntry = zip.file('xl/workbook.xml');
  if (!workbookEntry) return null;
  const workbookXml = await workbookEntry.async('string');
  if (/<!DOCTYPE|<!ENTITY/i.test(workbookXml)) {
    throw new UnsafeSpreadsheetXmlError('Excel XML içeriğinde güvenli olmayan DTD/ENTITY tanımı var.');
  }
  const workbookRoot = xmlRootInfo(workbookXml);
  const workbookPrefix = workbookRoot?.qName.includes(':')
    ? workbookRoot.qName.slice(0, workbookRoot.qName.indexOf(':'))
    : '';
  if (workbookRoot?.localName !== 'workbook'
    || !workbookPrefix
    || !workbookRoot.spreadsheetPrefixes.includes(workbookPrefix)) return null;

  let changed = false;
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !XLSX_COMPATIBILITY_XML.test(entry.name)) continue;
    const xml = await entry.async('string');
    const normalized = normalizePrefixedSpreadsheetXml(xml);
    if (normalized === null || normalized === xml) continue;
    zip.file(entry.name, normalized);
    changed = true;
  }
  if (!changed) return null;

  /**
   * UYUMLULUK YOLUNDA BELGE USTVERISI DUSURULUR.
   *
   * OLCULDU (2026-09-05, gercek Logo Isbasi "Toplu Veri Aktarimi" dosyasi):
   * onek normalizasyonu calistiktan SONRA bile ExcelJS
   *   "Cannot read properties of undefined (reading 'company')"
   * ile dusuyordu. Sebep `docProps/app.xml`: .NET tarafinda uretilen paketlerde
   * o dosya `ap:Properties` seklinde ONEKLI gelir; ExcelJS ise oneksiz
   * `<Properties>` bekler ve alan okurken patlar.
   *
   * `docProps` SALT USTVERIDIR (uygulama adi, sirket, sayfa basliklari) —
   * tablo verisiyle hicbir ilgisi yoktur. Bu yuzden okunabilirlik ugruna
   * dusurulur.
   *
   * KAPSAM DAR: bu kod YALNIZCA ExcelJS dosyayi zaten acamadigi zaman
   * calisir. Normal calisan dosyalarda bu yola hic girilmez, dolayisiyla
   * calisan hicbir davranis degismez.
   */
  for (const ad of ['docProps/app.xml', 'docProps/core.xml']) {
    if (zip.file(ad)) zip.remove(ad);
  }
  return Buffer.from(await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  }));
}

/**
 * Baslik aranirken taranacak en fazla satir sayisi. ERP onsozleri birkac
 * satirdir; sinir, basligi cok asagida "bulup" tablonun basini veri sanmayi
 * onler.
 */
const HEADER_SCAN_ROWS = 20;

export async function excelBufferToCsv(
  buffer: Buffer,
  options: { maxRows?: number; maxColumns?: number } = {}
): Promise<NormalizedTabularData> {
  validateXlsxArchive(buffer);
  const maxRows = Math.max(1, Math.min(options.maxRows || DEFAULT_MAX_ROWS, DEFAULT_MAX_ROWS));
  const maxColumns = Math.max(1, Math.min(options.maxColumns || DEFAULT_MAX_COLUMNS, DEFAULT_MAX_COLUMNS));
  let workbook = new ExcelJS.Workbook();
  let compatibilityWarning = '';
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    let compatibleBuffer: Buffer | null;
    try {
      compatibleBuffer = await normalizePrefixedSpreadsheetMlArchive(buffer);
    } catch (error) {
      if (error instanceof UnsafeSpreadsheetXmlError) throw error;
      throw new Error('Excel dosyası okunamadı. Lütfen geçerli ve şifresiz bir .xlsx dosyası yükleyin.');
    }
    if (!compatibleBuffer) {
      throw new Error('Excel dosyası okunamadı. Lütfen geçerli ve şifresiz bir .xlsx dosyası yükleyin.');
    }
    validateXlsxArchive(compatibleBuffer);
    workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(compatibleBuffer);
    } catch {
      throw new Error('Excel dosyası okunamadı. Lütfen geçerli ve şifresiz bir .xlsx dosyası yükleyin.');
    }
    compatibilityWarning = 'Excel dosyasındaki standart ad alanı önekleri güvenli uyumluluk modunda normalleştirildi.';
  }
  const worksheets = workbook.worksheets.filter((worksheet) => worksheet.rowCount >= 2);
  if (worksheets.length === 0) {
    /**
     * BOŞ RAPOR ile OKUNAMAYAN DOSYA AYRI ŞEYLERDİR.
     *
     * Gerçek bir Logo Bulut "Cari Hesap Ekstresi" çıktısında ölçüldü
     * (2026-09-13): rapor çalıştı ama filtrelere uyan hiç kayıt bulamadı ve
     * Logo dosyaya YALNIZCA rapor başlığı satırını yazdı:
     *
     *   Rapor Adı | Cari Hesap Ekstresi | Rapor Tarihi / Saati |
     *   <TARİH> | <TARİH> | Kurum | 192 | İŞ SAHİBİ | ...
     *
     * Kolon başlığı yok, veri yok. Eski mesaj "başlık ve veri satırı içeren
     * çalışma sayfası bulunamadı" diyordu; bu kullanıcıyı DOSYADA kusur
     * aramaya yönlendiriyor, oysa dosya sağlam ve sorun ERP tarafındaki
     * filtrededir. Yanlış yere bakmaya yollayan bir hata mesajı, hatanın
     * kendisi kadar pahalıdır.
     *
     * AYIRT EDİCİ, kod tabanının zaten ölçtüğü işaret: BİR KOLON BAŞLIĞI
     * SATIRI GERÇEK DATE HÜCRESİ TAŞIMAZ (bkz. `tarihHucresiVar`), rapor
     * önsözü ise taşır. Tek satırlık ve o satırı tarih taşıyan bir sayfa,
     * başlıksız bir tablo değil, kayıtsız bir RAPORDUR.
     */
    const tekSatirOnsoz = workbook.worksheets.length > 0
      && workbook.worksheets.every((worksheet) => {
        if (worksheet.rowCount !== 1) return false;
        for (let column = 1; column <= worksheet.columnCount; column += 1) {
          if (worksheet.getCell(1, column).value instanceof Date) return true;
        }
        return false;
      });
    throw new Error(tekSatirOnsoz
      ? 'Rapor çıktısı yalnızca rapor başlığı satırını içeriyor; sorgu hiç kayıt döndürmemiş. '
        + 'Dosya bozuk değil. Raporu ERP tarafında tarih aralığını, cari/hesap filtresini '
        + 'veya şube seçimini genişletip yeniden alın.'
      : 'Excel dosyasında başlık ve veri satırı içeren çalışma sayfası bulunamadı.');
  }

  const yinelenenBasliklar = new Set<string>();
  const orijinalBasliklar: string[] = [];
  const hucreMetni = (worksheet: ExcelJS.Worksheet, row: number, column: number): string =>
    String(excelCellValue(worksheet.getCell(row, column)) ?? '').replace(/[\r\n\0]/g, ' ').trim();

  /**
   * BASLIK SATIRI ARANIR, ILK SATIR VARSAYILMAZ.
   *
   * ERP raporlari tablonun ustune rapor onsozu koyar. Gercek bir Logo Bulut
   * "Cari Hesap Listesi" ciktisinda olculdu (2026-09-11):
   *
   *   satir 1  Rapor Adi : Cari Hesap Listesi | Rapor Tarihi/Saati : ... <- ONSOZ
   *   satir 2  Cari Hesap Kodu | Unvani | Ozel Kodu | ...                <- ASIL BASLIK
   *   satir 3  REAI.TEST.MUS.001 | ... (seyrek, bos hucreli)            <- VERI
   *   satir 5  Listelenen Kayit Sayisi | : | 2                          <- DIPNOT
   *
   * Onceki davranis 1. satiri baslik sayiyor, ilk hucresi bos oldugu icin
   * "baslik satirinda bos kolon adi" hatasi firlatiyordu: LOGO'NUN HICBIR
   * EXCEL CIKTISI YUKLENEMIYORDU.
   *
   * `parser.ts` icindeki `onBilgiSatirlariniAt` bu dosyada CALISMAZ; o kural
   * "onsoz tablodan DARDIR" varsayar, Logo'nun onsozu ise 17 hucreyle
   * tablodan GENISTIR (olculdu: genislikler 17, 11, 5, 5, 3, 3).
   *
   * KULLANILAN AYIRT EDICI: baslik satirinda BOSLUK OLMAZ. 1. sutundan
   * baslayan kesintisiz dolu hucre dizisi olculur; onsozde 0 (ilk hucre bos),
   * veride 2, dipnotta 3, baslikta 11 cikar. En uzun kesintisiz diziye sahip
   * ILK satir basliktir - normal dosyalarda bu zaten 1. satirdir, yani
   * davranis degismez.
   */
  const basligiBul = (worksheet: ExcelJS.Worksheet): { satir: number; genislik: number } => {
    const olc = (row: number) => {
      let kesintisiz = 0;
      let dolu = 0;
      for (let column = 1; column <= worksheet.columnCount; column += 1) {
        const varMi = hucreMetni(worksheet, row, column) !== '';
        if (varMi) dolu += 1;
        if (varMi && kesintisiz === column - 1) kesintisiz = column;
      }
      return { kesintisiz, dolu };
    };

    /**
     * ATLAMA DAR TUTULDU. Yalnizca su iki sekil onsoz sayilir:
     *   - ILK HUCRESI BOS satir (Logo'nun rapor basligi boyle: ilk hucre bos,
     *     icerik 2. sutundan itibaren dagilmis)
     *   - TEK dolu hucresi olan satir (serbest metin, ornegin firma unvani)
     *
     * Bunun disindaki hicbir satir atlanmaz. Ozellikle "ilk hucre dolu ama
     * ortada bosluk var" sekli ATLANMAZ: o bozuk bir BASLIKTIR ve kullaniciya
     * acik hata verilmesi gerekir. Olculdu (2026-09-11): daha genis bir kural
     * boyle bir dosyada VERI SATIRINI baslik sanip tabloyu bosaltiyordu.
     */
    /**
     * BASLIK SATIRINDA TARIH HUCRESI OLMAZ.
     *
     * Ucuncu sekil gercek bir Logo mizan ciktisinda olculdu (2026-09-11):
     * onsoz satirinin ILK HUCRESI DOLU ve sekiz hucrelik kesintisiz dizisi
     * var, yani "ilk hucre bos" ve "tek dolu hucre" kosullarinin ikisine de
     * uymuyordu:
     *
     *   Rapor Adi | Iki Tarih Arasi Mizan | Rapor Tarihi / Saati |
     *   <tarih> | <tarih> | Kurum | 192 | IS SAHIBI
     *
     * ONCE "yinelenen etiket" kurali yazildi (ayni tarih iki kez geciyordu).
     * SONRA GERCEK BIR DOSYA ONU CURUTTU (2026-09-12, Ayrintili Fis
     * Listesi): o raporun ASIL basligi `Har. Ozel Kodu` etiketini MESRU
     * olarak iki kez tasiyor. Yinelenen etiket kurali o basligi onsoz sanip
     * atliyor, tablo bir alt satirdan okunmaya calisiliyor ve dosya
     * "bos kolon adi" hatasiyla reddediliyordu.
     *
     * Dogru ayirt edici hucre TIPI: olculdu ki onsoz satirlari gercek DATE
     * hucreleri tasiyor, baslik satirlari ise tamamen metindir. Bir kolon
     * adinin tarih olmasi beklenmez.
     */
    const tarihHucresiVar = (row: number, genislik: number) => {
      for (let column = 1; column <= genislik; column += 1) {
        if (worksheet.getCell(row, column).value instanceof Date) return true;
      }
      return false;
    };

    const onsozMu = (row: number) => {
      const { dolu, kesintisiz } = olc(row);
      if (dolu === 0) return true;
      if (dolu === 1) return true;
      if (hucreMetni(worksheet, row, 1) === '') return true;
      /**
       * KOLON BASLIGINDA TEK BASINA IKI NOKTA OLMAZ.
       *
       * Gercek bir Logo "Buyuk Defter" ciktisinda olculdu (2026-09-12): rapor
       * her hesap icin ayri blok yazar ve blok basina
       * `Hesap Kodu/Aciklamasi | : | 100 | / | KASA HESABI` satirini koyar.
       * Bu satirin ilk hucresi DOLU, tarih hucresi YOK ve bes hucresi
       * kesintisiz -- yukaridaki kosullarin hicbirine takilmiyordu. Sonuc:
       * blok basi satiri BASLIK sanildi, asil kolon basligi veri satiri oldu
       * ve dosya HATA VERMEDEN tamamen anlamsiz okundu (kapsam %0).
       *
       * Bir kolon ADI tek basina iki nokta olamaz; bu isaret her zaman
       * "etiket : deger" dizisinin parcasidir.
       */
      if (hucreMetni(worksheet, row, 2) === ':') return true;
      return kesintisiz >= 2 && tarihHucresiVar(row, kesintisiz);
    };

    /**
     * Ham hucre degerleriyle satir; `grupBasligiKatmaniMi` tarih/sayi tipine bakar.
     *
     * SINIR SART: ExcelJS `getCell` OKUMAKLA KALMAZ, YOKSA HUCREYI OLUSTURUR.
     * Sayfa sonunun otesine bakmak satiri gercekten var eder ve `rowCount`
     * buyur. Bir ileri bakis bu yuzden her zaman `sonSatir` ile sinirlanir --
     * aksi halde govde dongusu (`row <= sonSatir`) kendi hedefini onunde
     * ilerletir ve HIC BITMEZ (olculdu 2026-09-13: butun Excel testleri
     * "JavaScript heap out of memory" ile dustu).
     */
    const sonSatir = worksheet.rowCount;
    const hamSatir = (row: number) => row > sonSatir ? []
      : Array.from({ length: worksheet.columnCount }, (_, index) => excelCellValue(worksheet.getCell(row, index + 1)));

    const taranacak = Math.min(worksheet.rowCount, HEADER_SCAN_ROWS);
    let satir = 1;
    while (satir < taranacak
      && (onsozMu(satir) || grupBasligiKatmaniMi(hamSatir(satir), hamSatir(satir + 1)))) satir += 1;

    const { kesintisiz, dolu } = olc(satir);
    /**
     * BASLIKTA BOSLUK OLMAZ. Dolu hucre sayisi kesintisiz diziden fazlaysa
     * arada adsiz bir kolon var demektir; eski davranisin korudugu durum
     * budur ve hata `readHeaders` icinde firlatilir.
     */
    if (dolu > kesintisiz) return { satir, genislik: worksheet.columnCount };
    return { satir, genislik: Math.max(kesintisiz, 1) };
  };

  /**
   * RAPOR DIPNOTU: `Etiket | : | Deger` uclusu.
   *
   * Logo tabloyu "Listelenen Kayit Sayisi : 2" ve "Sayfa No : 1" ile bitirir.
   * Atilmazsa bunlar VERI SATIRI sayilir; cari listesinde "Listelenen Kayit
   * Sayisi" adinda bir cari hesap belirir ve kayit sayisi 2 yerine 4 gorunur.
   *
   * Kural dar tutuldu: tam olarak uc dolu hucre, ilk uc sutunda ve ORTADAKI
   * hucre yalnizca iki nokta. Gercek bir veri satirinin 2. kolonunda tek
   * basina ":" bulunmasi beklenmez.
   */
  /**
   * RAPOR TOPLAM SATIRINI TANIYAN ETIKETLER.
   *
   * Gercek Logo mizani tabloyu `Toplam : 12.000 TL | 12.000 TL | ...` satiriyla
   * bitiriyor. Bu satir ON hucre dolu oldugu icin asagidaki uclu kalibina
   * girmiyor, ama VERI DE DEGIL: raporun kendi toplamidir.
   */
  /**
   * `sayfa toplami` de eklendi: gercek bir Logo "Yevmiye Defteri" ciktisi
   * tabloyu `Sayfa Toplami | : | | 18.200 TL | 18.200 TL` satiriyla bitirir
   * (olculdu 2026-09-12). Etiket "sayfa" ile BASLADIGI icin onceki kalip
   * tutmuyordu ve satir VERI sayiliyordu.
   *
   * OLCULEN ZARAR (sabotajla dogrulandi): bu dosyada toplamlar BOZULMUYOR --
   * `maliOzetCikar` satiri gecersiz hesap kodu ("Sayfa Toplami") yuzunden
   * disarida birakiyor. Zarar, kullaniciya gosterilen tabloda sahte bir
   * satir kalmasi ve satir sayisinin yanlis olmasi. Hesap kodu kolonu
   * bulunmayan bir dosyada ayni satirin toplamlara girmesini engelleyen
   * hicbir sey olmazdi; kural bu yuzden burada, kaynakta duruyor.
   */
  const TOPLAM_ETIKETI = /^(genel |sayfa |ara )?(toplam|listelenen kayit sayisi|sayfa no)/;

  const raporDipnotuMu = (degerler: unknown[]): boolean => {
    const dolu = degerler.filter((value) => value !== null && value !== undefined && String(value).trim() !== '');
    const ikinciIkiNokta = String(degerler[1] ?? '').trim() === ':';
    if (dolu.length === 3 && ikinciIkiNokta) return true;
    /**
     * Genis toplam satiri: ikinci hucre iki nokta VE ilk hucre bilinen bir
     * ozet etiketi. Iki kosul birlikte arandi -- yalnizca iki noktaya bakmak
     * `Saat | : | 12 | adet` gibi gercek veri satirlarini da atardi.
     */
    if (ikinciIkiNokta && TOPLAM_ETIKETI.test(normalizeLabel(String(degerler[0] ?? '')))) return true;
    /**
     * RAPOR TOPLAMI SATIRI: ILK DOLU HUCRE etiketin kendisidir.
     *
     * Ayni kavram Logo ciktilarinda DORT farkli sekilde cikti ve ucunu ayri
     * ayri yamamistim; kural burada birlestirildi (olculdu 2026-09-12):
     *
     *   `Toplam | : | 12.000`                 mizan          (3 hucre kurali)
     *   `TOPLAM : | ... | 2000 | 300 | 2300`  satis faturasi (iki nokta hucre ICINDE)
     *   `(bos)x4 | Toplam | : | 2.300 TL`     cari ekstre    (etiket 5. hucrede)
     *   `(bos) | Sayfa Toplamlari | ...`      buyuk defter
     *
     * Hepsinin ortak yani: ILK DOLU hucre "toplam" etiketidir. Kalip iki
     * ucundan bagli -- icinde "toplam" GECEN bir urun adi takilmaz. Elenmese
     * her biri kendi tutarini bir kez daha toplama katardi.
     */
    if (raporToplamiSatiriMi(degerler)) return true;
    /**
     * COK ALANLI FIS BASLIGI: `Fis Turu | : | 04 | Madde No. | : | 0 | ...`
     *
     * Gercek bir Logo "Ayrintili Fis Listesi" ciktisinda olculdu (2026-09-12).
     * Rapor her fisin ustune bir metadata satiri yazar; satir BOS HUCREYLE
     * BASLADIGI icin iki nokta 1. degil 2. indekste kaliyor ve yukaridaki iki
     * kural da tutmuyordu.
     *
     * OLCULEN ZARAR -- satir sayisini sismekle kalmiyordu: metadata satiri
     * `Para Birimi` kolonuna ":" yaziyor, `resolveCurrencyContract` bunu tek
     * para birimi kodu sayiyor ve EKRANDAKI HER TUTAR "3.800 :" olarak
     * basiliyordu. Mali ozetin tamami boyle cikti.
     *
     * Ayirt edici, tek basina duran iki nokta hucresinin SAYISI. Bir veri
     * satirinda bir deger olarak ":" bulunabilir (`Saat | : | 12 | adet`),
     * ama ikisi bulunmaz; iki ve uzeri her zaman etiket/deger dizisidir.
     */
    const ikiNoktaSayisi = degerler.filter((value) => String(value ?? '').trim() === ':').length;
    return ikiNoktaSayisi >= 2;
  };

  const readHeaders = (worksheet: ExcelJS.Worksheet, bas: { satir: number; genislik: number }): string[] => {
    if (worksheet.columnCount > maxColumns) throw new Error(`"${worksheet.name}" sayfası en fazla ${maxColumns} kolon içerebilir.`);
    const headers: string[] = [];
    const seen = new Set<string>();
    for (let column = 1; column <= bas.genislik; column += 1) {
      const header = hucreMetni(worksheet, bas.satir, column);
      if (!header) throw new Error(`"${worksheet.name}" sayfasının başlık satırında boş kolon adı bulunuyor.`);
      /**
       * YINELENEN BASLIK REDDEDILMEZ, AYIRT EDILIR.
       *
       * Once dosya tumden reddediliyordu. Gercek bir Logo raporu bunu curuttu
       * (2026-09-12, Ayrintili Fis Listesi): rapor `Har. Ozel Kodu` basligini
       * MESRU olarak iki kez tasiyor. Reddetmek, tek bir tekrar eden etiket
       * yuzunden kullanicinin BUTUN dosyasini kaybetmesi demekti.
       *
       * Ikinci ve sonraki tekrarlar `(2)`, `(3)` ekiyle ayrilir. Eklenen ek
       * anlam UYDURMAZ: sonek tasiyan kolonun sozlukte karsiligi olmadigi
       * icin eslesmez, yani veri tasinir ama yorumlanmaz.
       */
      const normalized = normalizeLabel(header);
      let benzersiz = header;
      let normalizeEdilmis = normalized;
      let sira = 2;
      while (seen.has(normalizeEdilmis)) {
        benzersiz = `${header} (${sira})`;
        normalizeEdilmis = normalizeLabel(benzersiz);
        sira += 1;
      }
      if (benzersiz !== header) yinelenenBasliklar.add(header);
      seen.add(normalizeEdilmis);
      headers.push(benzersiz);
      orijinalBasliklar[column - 1] = header;
    }
    return headers;
  };

  const ilkBaslik = basligiBul(worksheets[0]);
  const hamBasliklar = readHeaders(worksheets[0], ilkBaslik);
  /**
   * HESAP BLOKLU / CIFT TARAFLI DEFTER DUZENI. Ayrintili gerekce ve olcum
   * icin bkz. `defterDuzeni.ts`. Tanınmazsa dosya eskisi gibi duz tablo
   * olarak okunur; bu dal yalnizca sekli birebir tutan dosyalara girer.
   */
  /**
   * Tespit TEKILLESTIRME ONCESI etiketlerle yapilir. `readHeaders` yinelenen
   * adlara "(2)" ekledigi icin `hamBasliklar` icinde sag yarı `Tarih (2)`,
   * `Fis Turu (2)`... olur ve sol yariya hicbir zaman esit cikmaz -- kural
   * ilk yazildiginda tam bu yuzden hic tetiklenmedi (olculdu 2026-09-12).
   */
  const defterDuzen = ciftTarafliDuzen(orijinalBasliklar.slice(0, hamBasliklar.length));
  const benzersizKolon = (istenen: string, mevcut: string[]): string => {
    let ad = istenen;
    let sira = 2;
    while (mevcut.some((baslik) => normalizeLabel(baslik) === normalizeLabel(ad))) {
      ad = `${istenen} (${sira})`;
      sira += 1;
    }
    return ad;
  };
  /**
   * HESAP BLOKLU OLMAK ile CIFT TARAFLI OLMAK AYRI OZELLIKLERDIR.
   *
   * Buyuk Defter ikisini birden tasir; Muavin Defter YALNIZCA bloklu.
   * Ikisi tek bayrakta birlestirilince Muavin bloklarin toplam satirlari
   * veri sayiliyor ve borc/alacak TAM IKI KATINA cikiyordu (olculdu
   * 2026-09-12: 18.200 yerine 36.400).
   *
   * Blok yapisi, kolon basliginin USTUNDE bir blok basi satiri olmasindan
   * anlasilir -- olculen iki dosyada da ilk blok basi baslikten oncedir.
   */
  const ustBlokBul = (worksheet: ExcelJS.Worksheet, baslikSatiri: number) => {
    for (let row = baslikSatiri - 1; row >= 1; row -= 1) {
      const degerler = hamBasliklar.map((_, index) => excelCellValue(worksheet.getCell(row, index + 1)));
      const blok = hesapBlokBasligi(degerler);
      if (blok) return blok;
    }
    return null;
  };
  const defterBloklu = ustBlokBul(worksheets[0], ilkBaslik.satir) !== null;
  /**
   * MALZEME BLOKLU EKSTRE. Defter bloklariyla ayni gerekce: ilk blogun basi
   * kolon basliginin USTUNDEDIR, oradan geriye taranir. Bkz. `defterDuzeni.ts`.
   */
  const ustMalzemeBlokBul = (worksheet: ExcelJS.Worksheet, baslikSatiri: number) => {
    for (let row = baslikSatiri - 1; row >= 1; row -= 1) {
      const degerler = Array.from({ length: worksheet.columnCount },
        (_, index) => excelCellValue(worksheet.getCell(row, index + 1)));
      const blok = malzemeBlokBasligi(degerler);
      if (blok) return blok;
    }
    return null;
  };
  const malzemeBloklu = ustMalzemeBlokBul(worksheets[0], ilkBaslik.satir) !== null;

  const katlanmis = defterDuzen ? katlanmisBasliklar(hamBasliklar, defterDuzen) : hamBasliklar;
  const hesapKoduKolonu = defterBloklu ? benzersizKolon('Hesap Kodu', katlanmis) : '';
  const hesapAdiKolonu = defterBloklu ? benzersizKolon('Hesap Adı', [...katlanmis, hesapKoduKolonu]) : '';
  const blokluBasliklar = defterBloklu ? [...katlanmis, hesapKoduKolonu, hesapAdiKolonu] : katlanmis;

  /**
   * YEVMIYE (madde bloklu) duzeni: madde basi satirindaki FIS TARIHI ve
   * MADDE NO kalemlere inilir. Dosyanin baska tarih kolonu yoktur; bu bilgi
   * atilirsa tumden kaybolur.
   */
  const malzemeKoduKolonu = malzemeBloklu ? benzersizKolon('Malzeme Kodu', blokluBasliklar) : '';
  const malzemeAdiKolonu = malzemeBloklu
    ? benzersizKolon('Malzeme Açıklaması', [...blokluBasliklar, malzemeKoduKolonu]) : '';
  const malzemeliBasliklar = malzemeBloklu
    ? [...blokluBasliklar, malzemeKoduKolonu, malzemeAdiKolonu] : blokluBasliklar;

  const yevmiyeDuzen = yevmiyeDuzeniMi(hamBasliklar);
  const fisTarihiKolonu = yevmiyeDuzen ? benzersizKolon('Fiş Tarihi', malzemeliBasliklar) : '';
  const maddeNoKolonu = yevmiyeDuzen ? benzersizKolon('Madde No', [...malzemeliBasliklar, fisTarihiKolonu]) : '';
  const headers = yevmiyeDuzen ? [...malzemeliBasliklar, fisTarihiKolonu, maddeNoKolonu] : malzemeliBasliklar;
  /**
   * TEKRAR EDEN BASLIK SATIRI VERI DEGILDIR.
   *
   * Gercek bir Logo "Ayrintili Fis Listesi" ciktisinda olculdu (2026-09-12):
   * rapor her fis icin ayri bir blok yazar ve KOLON BASLIKLARINI HER BLOKTA
   * TEKRARLAR. O satirlar veri sayilinca yalnizca satir sayisi sismiyordu --
   * `Alacak` kolonunun icine "Alacak" METNI giriyor, kolon sayisal olmaktan
   * cikiyor ve ALANA HIC ESLESMIYORDU. Sonuc: toplam borc 18.200 dogru
   * cikarken toplam alacak 0 kaliyor, mizan denksiz gorunuyordu.
   *
   * Karsilastirma ORIJINAL etiketlerle yapilir; `headers` icindeki "(2)"
   * sonekli surumlerle degil.
   */
  const basligiTekrarMi = (degerler: unknown[]): boolean => {
    let eslesen = 0;
    for (let index = 0; index < ilkBaslik.genislik; index += 1) {
      const hucre = normalizeLabel(String(degerler[index] ?? ''));
      if (!hucre) continue;
      if (hucre !== normalizeLabel(orijinalBasliklar[index] ?? '')) return false;
      eslesen += 1;
    }
    return eslesen >= 2;
  };
  const expectedHeaders = hamBasliklar.map(normalizeLabel);
  const records: Array<Record<string, unknown>> = [];
  for (const worksheet of worksheets) {
    const sayfaBasligi = worksheet === worksheets[0] ? ilkBaslik : basligiBul(worksheet);
    const sheetHeaders = readHeaders(worksheet, sayfaBasligi);
    const compatible = sheetHeaders.length === hamBasliklar.length
      && sheetHeaders.every((header, index) => normalizeLabel(header) === expectedHeaders[index]);
    if (!compatible) {
      throw new Error(
        `Excel sayfalarının kolonları farklı: "${worksheets[0].name}" ve "${worksheet.name}". ` +
        'Yanlış tabloların birleşmemesi için her sayfayı ayrı XLSX veya CSV dosyası olarak yükleyin.'
      );
    }
    /**
     * ILK BLOGUN BASLIGI KOLON BASLIGININ USTUNDEDIR.
     *
     * Sekil: satir 2 = `Hesap Kodu/Aciklamasi : 100 / KASA HESABI`,
     * satir 3 = kolon basligi, satir 4+ = veri. Dongu kolon basligindan
     * SONRA basladigi icin ilk blogun kodu hic gorulmuyordu: 100 KASA
     * satirlari hesapsiz kaliyor, nakit 0 cikiyor ve mizan 13.200/17.000
     * ile DENKSIZ gorunuyordu (olculdu 2026-09-12).
     *
     * Ilk veri satirina ait blok, kolon basliginin USTUNDEKI en yakin blok
     * basligidir; oradan geriye dogru aranir.
     */
    let aktifHesap = ustBlokBul(worksheet, sayfaBasligi.satir) ?? { kod: '', ad: '' };
    let aktifMadde: { maddeNo: string; tarih: unknown } = { maddeNo: '', tarih: '' };
    let aktifMalzeme = ustMalzemeBlokBul(worksheet, sayfaBasligi.satir) ?? { kod: '', ad: '' };
    // Bkz. `basligiBul` icindeki SINIR SART aciklamasi: ileri bakis sayfa
    // sonunu asamaz, yoksa `getCell` satir uretir ve dongu bitmez.
    const sonSatir = worksheet.rowCount;
    const satirDegerleri = (row: number) => row > sonSatir ? []
      : hamBasliklar.map((_, index) => excelCellValue(worksheet.getCell(row, index + 1)));
    for (let row = sayfaBasligi.satir + 1; row <= sonSatir; row += 1) {
      const degerler = satirDegerleri(row);
      /**
       * BLOK BASI HER SEYDEN ONCE OKUNUR.
       *
       * Once dipnot/tekrar kontrolleri yapiliyordu ve Muavin Defter'in blok
       * basi satiri (`Hesap Kodu : 100 | ... | Hesap Ozel Kodu : | ...`) UC
       * adet ":" tasidigi icin dipnot sayilip ATILIYORDU. Sonuc: hesap kodu
       * hic guncellenmiyor, butun satirlar ilk blogun koduyla etiketleniyordu
       * (olculdu 2026-09-12: sekiz satirin sekizi de "100 KASA HESABI").
       * Blok basi VERI DEGILDIR ama BILGI TASIR; once o okunur.
       */
      if (defterBloklu) {
        const blok = hesapBlokBasligi(degerler);
        if (blok) { aktifHesap = blok; continue; }
      }
      if (malzemeBloklu) {
        /**
         * Malzeme blok basi VERI DEGILDIR ama BILGI TASIR; dipnot
         * kontrollerinden ONCE okunur. Satir bes adet ":" tasidigi icin
         * `raporDipnotuMu` onu once tuketirdi ve malzeme kodu hic
         * guncellenmezdi -- Muavin Defter'de bire bir ayni hata olculmustu.
         */
        const blok = malzemeBlokBasligi(degerler);
        if (blok) { aktifMalzeme = blok; continue; }
      }
      if (yevmiyeDuzen) {
        // Madde basi VERI DEGILDIR; tasidigi fis tarihi kalemlere inilir.
        const madde = maddeBlokBasligi(degerler);
        if (madde) { aktifMadde = madde; continue; }
      }
      if (raporDipnotuMu(degerler)) continue;
      if (basligiTekrarMi(degerler)) continue;
      /**
       * GRUP BASLIGI BANDI DA HER BLOKTA TEKRAR EDER.
       *
       * Malzeme Ekstresi her malzeme icin `Girisler | Cikislar` bandini ve
       * ardindan kolon basligini yeniden yazar. Baslik tekrari yukarida
       * atiliyordu ama BANT atilmiyordu: iki hucrelik satir veri sayiliyor ve
       * `Fis Tarihi` kolonuna "Girisler" METNI giriyordu (olculdu 2026-09-13).
       * Ayni sekil kurali kullanilir -- altindaki satir kesintisiz olarak daha
       * genis ve tamamen etiket ise, bu satir veri degildir.
       */
      if (grupBasligiKatmaniMi(degerler, satirDegerleri(row + 1))) continue;
      // `Sayfa Toplamlari` / `Genel Toplam` satirlari kayit degildir.
      if (defterBloklu && defterToplamSatiriMi(degerler)) continue;

      const katlanmislar = defterDuzen ? katlanmisSatirlar(degerler, defterDuzen) : [degerler];
      const blokEklenmis = defterBloklu
        ? katlanmislar.map((satir) => [...satir, aktifHesap.kod, aktifHesap.ad])
        : katlanmislar;
      const malzemeEklenmis = malzemeBloklu
        ? blokEklenmis.map((satir) => [...satir, aktifMalzeme.kod, aktifMalzeme.ad])
        : blokEklenmis;
      const satirlar = yevmiyeDuzen
        ? malzemeEklenmis.map((satir) => [...satir, aktifMadde.tarih, aktifMadde.maddeNo])
        : malzemeEklenmis;

      for (const satir of satirlar) {
        if (!satir.some((value) => value !== null && value !== '')) continue;
        records.push(Object.fromEntries(headers.map((header, index) => [header, satir[index] ?? ''])));
        if (records.length > maxRows) throw new Error(`Excel kaynağı en fazla ${maxRows.toLocaleString('tr-TR')} kayıt içerebilir. Hiçbir satır içe aktarılmadı.`);
      }
    }
  }
  /**
   * BASLIGI OLUP VERISI OLMAYAN KOLON UYARISI.
   *
   * Gercek bir Logo "Malzeme ve Hizmet Listesi" ciktisinda olculdu
   * (2026-09-12): `SATINALMA KDV ORANI(%)` basligi K sutununda, oranlar (10
   * ve 20) L sutununda duruyor. Hucreler BIRLESTIRILMIS DEGIL; Logo basligi
   * bir sutun solda yaziyor. Sonuc: KDV orani kolonu bos okunuyor, oranlar
   * kayboluyor.
   *
   * KAYDIRMA TAHMINI YAPILMIYOR. Tek bir dosyadan "baslik bir sag sutuna
   * aittir" kurali cikarmak, yanlis oldugunda KDV oranini YANLIS kolona
   * baglardi -- bir muhasebe urununde sessizce yanlis cevap uretmenin
   * yoludur. Bunun yerine durum kullaniciya SOYLENIR; kolonu kendisi
   * duzeltebilir ya da farkli bir cikti alabilir.
   */
  const bosBaslikliKolonlar = headers.filter((header, index) =>
    records.length > 0 && records.every((record) => {
      const value = record[header];
      return value === null || value === undefined || String(value).trim() === '';
    }) && index < headers.length);

  // Defter duzeninde artan kolonlar KAYMA degil, katlanan sag tarafin kendisidir.
  const kayipVeriUyarisi = !defterDuzen && bosBaslikliKolonlar.length > 0 && worksheets[0].columnCount > headers.length
    ? [`Şu kolonlar başlıklı ama tamamen boş: ${bosBaslikliKolonlar.join(', ')}. `
      + `Sayfada başlıksız ${worksheets[0].columnCount - headers.length} kolon daha var; `
      + 'Logo bazı raporlarda başlığı değerin bir solundaki sütuna yazıyor. Değerler tahminle kaydırılmadı.']
    : [];

  const normalized = recordsToCsv(records, { maxRows, maxColumns, sourceLabel: 'Excel' });
  return {
    ...normalized,
    warnings: [
      ...(compatibilityWarning ? [compatibilityWarning] : []),
      ...kayipVeriUyarisi,
      // Defter duzeninde tekrar eden kolon adi kusur degil, T duzeninin kendisidir.
      ...(!defterDuzen && yinelenenBasliklar.size > 0
        ? [`Aynı kolon adı birden çok kez geçiyor; tekrarlar "(2)" ekiyle ayrıldı: ${[...yinelenenBasliklar].join(', ')}.`]
        : []),
      ...(worksheets.length > 1
        ? [`${worksheets.length} uyumlu Excel sayfası tek veri setinde birleştirildi: ${worksheets.map((sheet) => sheet.name).join(', ')}.`]
        : [])
    ]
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
