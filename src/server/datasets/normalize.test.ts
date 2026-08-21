import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import * as XLSX from '@e965/xlsx';
import { Dataset } from '../../lib/db';
import { combineDatasets, DatasetCompatibilityError } from './combined';
import { excelBufferToCsv, jsonToCsv, legacyExcelBufferToCsv } from './normalize';
import { inferColumnKind, parseCsv, toNumber } from '../ml/parser';

function dataset(id: number, filename: string, fileContent: string): Dataset {
  return {
    id,
    organization_id: 'org_test',
    email: 'test@example.com',
    filename,
    file_content: fileContent,
    warning: null,
    is_active: id === 1 ? 1 : 0,
    include_in_analysis: 1,
    source_type: 'file',
    source_ref: null,
    row_count: Math.max(0, parseCsv(fileContent).length - 1),
    column_count: parseCsv(fileContent)[0]?.length || 0,
    created_at: new Date(2026, 0, id).toISOString(),
    updated_at: new Date(2026, 0, id).toISOString()
  };
}

describe('tabular source normalization', () => {
  it('treats business identifiers and binary flags as dimensions rather than measures', () => {
    const kind = (header: string, values: string[]) => inferColumnKind(
      header,
      values,
      values.map(toNumber).filter((value): value is number => value !== null)
    );

    expect(kind('Sipariş No', ['1001', '1001', '1002'])).toBe('id');
    expect(kind('musteri_numarasi', ['42', '42', '51'])).toBe('id');
    expect(kind('Telefon', ['5320000000', '5330000000'])).toBe('id');
    expect(kind('aktif_mi', ['1', '0', '1'])).toBe('categorical');
    expect(kind('satış_adedi', ['2', '4', '8'])).toBe('numeric');
  });

  it('parses quoted multiline CSV cells without splitting the record', () => {
    const rows = parseCsv('name,note,value\nA,"iki\nsatır",10\nB,"tırnak ""test""",20');
    expect(rows).toEqual([
      ['name', 'note', 'value'],
      ['A', 'iki\nsatır', '10'],
      ['B', 'tırnak "test"', '20']
    ]);
  });

  it('normalizes common JSON envelope shapes into CSV', () => {
    const normalized = jsonToCsv(JSON.stringify({
      items: [
        { tarih: '2026-01-01', ciro: 120, bolge: 'A' },
        { tarih: '2026-01-02', ciro: 180, bolge: 'B' }
      ]
    }));
    expect(normalized).toMatchObject({ rowCount: 2, columnCount: 3 });
    expect(parseCsv(normalized.csv)).toEqual([
      ['tarih', 'ciro', 'bolge'],
      ['2026-01-01', '120', 'A'],
      ['2026-01-02', '180', 'B']
    ]);
  });

  it('converts safe XLSX buffers into normalized CSV', async () => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Sayfa1');
    worksheet.addRows([
      ['Urun', 'Fiyat', 'Stok'],
      ['Kalem', 15, 100],
      ['Defter', 35, 50]
    ]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const normalized = await excelBufferToCsv(buffer);
    expect(normalized.rowCount).toBe(2);
    expect(normalized.columnCount).toBe(3);
    expect(parseCsv(normalized.csv)).toEqual([
      ['Urun', 'Fiyat', 'Stok'],
      ['Kalem', '15', '100'],
      ['Defter', '35', '50']
    ]);
    expect(normalized.warnings).toEqual([]);
  });

  it('birden fazla uyumlu Excel sayfasini veri kaybetmeden birlestirir', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Ocak').addRows([['Urun', 'Tutar'], ['Kalem', 100], ['Defter', 200]]);
    workbook.addWorksheet('Subat').addRows([['ürün', 'tutar'], ['Silgi', 50]]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const normalized = await excelBufferToCsv(buffer);
    expect(normalized.rowCount).toBe(3);
    expect(parseCsv(normalized.csv)).toEqual([
      ['Urun', 'Tutar'],
      ['Kalem', '100'],
      ['Defter', '200'],
      ['Silgi', '50']
    ]);
    expect(normalized.warnings[0]).toMatch(/2 uyumlu Excel sayfası/);
  });

  it('kolonlari farkli Excel sayfalarini sessizce atmak yerine aciklar', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Satis').addRows([['Urun', 'Tutar'], ['Kalem', 100]]);
    workbook.addWorksheet('Personel').addRows([['Calisan', 'Maas'], ['Ayse', 50000]]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(excelBufferToCsv(buffer)).rejects.toThrow(/Satis.*Personel.*ayrı XLSX veya CSV/i);
  });

  it('rejects files that only pretend to be XLSX archives', async () => {
    await expect(excelBufferToCsv(Buffer.from('not-a-zip'))).rejects.toThrow(/geçerli bir XLSX/i);
  });

  it('rejects formula cells and neutralizes spreadsheet formulas in text input', async () => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Sayfa1');
    worksheet.addRow(['name', 'value']);
    worksheet.addRow(['unsafe', { formula: 'HYPERLINK("https://example.invalid")', result: 'click' }]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(excelBufferToCsv(buffer)).rejects.toThrow(/formülleri güvenlik nedeniyle/i);
    expect(parseCsv(jsonToCsv(JSON.stringify([{ value: '=2+2' }])).csv)).toEqual([
      ['value'],
      ["'=2+2"]
    ]);
  });

  it('converts a real BIFF8 XLS workbook without losing rows or values', () => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
      ['Personel', 'Departman', 'Maas'],
      ['Ayşe Yılmaz', 'Finans', 48_500],
      ['Mehmet Kaya', 'Satış', 52_000]
    ]), 'Bordro');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'biff8' });

    const normalized = legacyExcelBufferToCsv(Buffer.from(buffer));
    expect(normalized).toMatchObject({ rowCount: 2, columnCount: 3 });
    expect(parseCsv(normalized.csv)).toEqual([
      ['Personel', 'Departman', 'Maas'],
      ['Ayşe Yılmaz', 'Finans', '48500'],
      ['Mehmet Kaya', 'Satış', '52000']
    ]);
  });

  it('combines compatible XLS sheets and rejects incompatible sheets', () => {
    const compatible = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(compatible, XLSX.utils.aoa_to_sheet([['Tarih', 'Tutar'], ['2026-01-01', 100]]), 'Ocak');
    XLSX.utils.book_append_sheet(compatible, XLSX.utils.aoa_to_sheet([['tarih', 'tutar'], ['2026-02-01', 200]]), 'Subat');
    const normalized = legacyExcelBufferToCsv(Buffer.from(XLSX.write(compatible, { type: 'buffer', bookType: 'biff8' })));
    expect(normalized.rowCount).toBe(2);
    expect(normalized.warnings[0]).toMatch(/2 uyumlu XLS sayfası/);

    const incompatible = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(incompatible, XLSX.utils.aoa_to_sheet([['Tarih', 'Tutar'], ['2026-01-01', 100]]), 'Satis');
    XLSX.utils.book_append_sheet(incompatible, XLSX.utils.aoa_to_sheet([['Calisan', 'Maas'], ['Ayse', 50_000]]), 'Personel');
    const incompatibleBuffer = Buffer.from(XLSX.write(incompatible, { type: 'buffer', bookType: 'biff8' }));
    expect(() => legacyExcelBufferToCsv(incompatibleBuffer)).toThrow(/Satis.*Personel.*ayrı XLS veya CSV/i);
  });

  it('rejects fake XLS content and neutralizes formula-like XLS text', () => {
    expect(() => legacyExcelBufferToCsv(Buffer.from('not-an-ole-workbook'))).toThrow(/geçerli bir Excel 97-2003/i);

    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([['Ad', 'Deger'], ['riskli', '=2+2']]);
    XLSX.utils.book_append_sheet(workbook, sheet, 'Formul');
    const buffer = Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: 'biff8' }));
    expect(parseCsv(legacyExcelBufferToCsv(buffer).csv)[1]).toEqual(['riskli', "'=2+2"]);
  });

  it('merges compatible schemas case-insensitively and records source lineage', () => {
    const combined = combineDatasets([
      dataset(1, 'ocak.csv', 'Tarih,Ciro,Bölge\n2026-01-01,100,A'),
      dataset(2, 'subat.csv', 'tarih,ciro,bölge\n2026-02-01,200,B')
    ]);
    expect(combined?.row_count).toBe(2);
    expect(parseCsv(combined!.file_content)).toEqual([
      ['Tarih', 'Ciro', 'Bölge', 'kaynak_dosya'],
      ['2026-01-01', '100', 'A', 'ocak.csv'],
      ['2026-02-01', '200', 'B', 'subat.csv']
    ]);
  });

  it('merges related business sources that share dimensions but have different measures', () => {
    const combined = combineDatasets([
      dataset(1, 'eticaret.csv', 'siparis_id,tarih,kategori,urun_adi,bolge,satis_kanali,adet,birim_fiyat,toplam_tutar,musteri_memnuniyet_skoru,iade_edildi\n1,2026-01-01,A,Urun,A,Web,2,10,20,5,hayir'),
      dataset(2, 'satis.csv', 'IslemID,Tarih,Kategori,Bolge,Musteri_Skoru,Satis_Miktari,Kar_Orani\n2,2026-01-02,B,B,4,30,0.2')
    ]);

    expect(combined?.dataset_count).toBe(2);
    expect(combined?.row_count).toBe(2);
    expect(parseCsv(combined!.file_content)[0]).toEqual(expect.arrayContaining([
      'tarih', 'kategori', 'bolge', 'toplam_tutar', 'Satis_Miktari', 'kaynak_dosya'
    ]));
  });

  it('rejects unrelated schemas instead of silently producing misleading KPIs', () => {
    expect(() => combineDatasets([
      dataset(1, 'satis.csv', 'tarih,ciro,bolge\n2026-01-01,100,A'),
      dataset(2, 'personel.csv', 'calisan,departman,izin_gunu\nAyse,Finans,3')
    ])).toThrow(DatasetCompatibilityError);
  });
});

describe('anchorDatasetId — derin alan analitigi dogru veri setinin turunu kullanir', () => {
  /**
   * Gösterge paneli veri seti türünü eskiden `datasetIds[0]`'dan okuyordu. O dizi
   * yükleme tarihine göre sıralıdır, yani en ESKİ dosyayı verir. Kullanıcı yeni
   * bir muhasebe dosyası yükleyip onu ana dosya yaptığında tür hâlâ eski
   * dosyadan okunuyor, "Derin Alan Analitiği" boş kalıyordu. Artık çapa
   * (referans) veri seti açıkça dışa aktarılıyor.
   */
  it('capa, referans olarak verilen veri setidir — listenin ilki degil', () => {
    const combined = combineDatasets(
      [
        dataset(1, 'eski.csv', 'tarih,ciro,bolge\n2026-01-01,100,A'),
        dataset(2, 'yeni.csv', 'tarih,ciro,bolge\n2026-02-01,200,B')
      ],
      2
    );

    expect(combined?.datasetIds[0]).toBe(1);
    expect(combined?.anchorDatasetId).toBe(2);
  });

  it('referans verilmezse ilk veri seti capa olur', () => {
    const combined = combineDatasets([
      dataset(1, 'eski.csv', 'tarih,ciro,bolge\n2026-01-01,100,A'),
      dataset(2, 'yeni.csv', 'tarih,ciro,bolge\n2026-02-01,200,B')
    ]);
    expect(combined?.anchorDatasetId).toBe(1);
  });

  it('tek dosyada capa o dosyadir', () => {
    const combined = combineDatasets([dataset(7, 'tek.csv', 'tarih,ciro\n2026-01-01,100')]);
    expect(combined?.anchorDatasetId).toBe(7);
  });
});
