import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeInventoryDataset } from './inventory';

const fixturesDir = path.resolve(__dirname, '../__fixtures__');
const stok = readFileSync(path.join(fixturesDir, 'stok.csv'), 'utf-8');

describe('Inventory Specialized Engine', () => {
  it('stok ve kritik esik kolonlarindan gercek sayilari cikarir', () => {
    const result = analyzeInventoryDataset(stok);

    expect(result.totalSkus).toBe(35);
    expect(result.totalStockQty).toBeGreaterThan(0);
    expect(result.criticalStockCount).not.toBeNull();
    expect(result.criticalItems.length).toBeGreaterThan(0);
    expect(result.sourceColumns.stock).toBe('stok_adedi');
    expect(result.sourceColumns.threshold).toBe('kritik_seviye');
  });

  it('kritik esigi veriden okur, mevcut stoktan turetmez', () => {
    // stok.csv'nin ikinci satiri: stok 28, kritik esik 30 -> kritik.
    // Eski surum esigi "stogun %25'i" (7) diye uyduruyordu ve bu urun
    // "normal" gorunuyordu.
    const result = analyzeInventoryDataset(stok);
    const item = result.criticalItems.find((entry) => entry.sku === 'STK-002');
    expect(item).toBeDefined();
    expect(item!.currentStock).toBe(28);
    expect(item!.safetyStock).toBe(36); // 30 * 1,2
    expect(item!.reorderPoint).toBe(45); // 30 * 1,5
    expect(item!.status).toBe('critical');
  });

  it('cikis verisi yoksa devir hizini UYDURMAZ', () => {
    // Olculdu: eski surum devir hizini `4,2 + (kritik/toplam) * 2` ile
    // hesapliyordu. 4,2 sabitinin veriyle hicbir ilgisi yok; devir hizi
    // satis/cikis verisi olmadan tanimsizdir.
    const result = analyzeInventoryDataset(stok);
    expect(result.sourceColumns.outflow).toBeNull();
    expect(result.turnoverVelocityRate).toBeNull();
    expect(result.estimatedDaysOfInventory).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('CIKIS_VERISI_YOK'))).toBe(true);
  });

  it('cikis verisi varsa devir hizini gercekten hesaplar', () => {
    const csv = [
      'urun_kodu,stok_adedi,kritik_seviye,satilan_adet',
      'A,100,20,50',
      'B,200,40,100',
      'C,300,60,150'
    ].join('\n');
    const result = analyzeInventoryDataset(csv);
    // Ortalama stok 200, ortalama cikis 100 -> devir 0,5
    expect(result.turnoverVelocityRate).toBeCloseTo(0.5, 3);
    expect(result.estimatedDaysOfInventory).toBe(2);
  });

  it('kritik esik kolonu yoksa kritik sayisi null olur', () => {
    const csv = 'urun_kodu,stok_adedi\nA,100\nB,5\nC,300';
    const result = analyzeInventoryDataset(csv);
    expect(result.criticalStockCount).toBeNull();
    expect(result.criticalItems.every((item) => item.status === 'unknown')).toBe(true);
    expect(result.criticalItems.every((item) => item.safetyStock === null)).toBe(true);
    expect(result.warnings.some((w) => w.startsWith('KRITIK_ESIK_YOK'))).toBe(true);
  });

  it('stok kolonu yoksa sayi uretmez', () => {
    const csv = 'urun_kodu,depo\nA,Kuzey\nB,Guney';
    const result = analyzeInventoryDataset(csv);
    expect(result.totalStockQty).toBeNull();
    expect(result.criticalStockCount).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('STOK_KOLONU_YOK'))).toBe(true);
  });

  it('sayiya cevrilemeyen satirlari sayar ve bildirir', () => {
    const csv = 'urun_kodu,stok_adedi,kritik_seviye\nA,100,20\nB,bilinmiyor,20\nC,300,20';
    const result = analyzeInventoryDataset(csv);
    expect(result.rowsAnalyzed).toBe(2);
    expect(result.rowsSkipped).toBe(1);
    expect(result.totalStockQty).toBe(400);
    expect(result.warnings.some((w) => w.startsWith('SAYISAL_OLMAYAN_SATIR'))).toBe(true);
  });

  it('ingilizce ondalik bicimli stok kolonunu sismeden okur', () => {
    // Kolon duzeyinde ayrac karari: "12.5" ve "8.25" birlikte noktanin
    // ondalik oldugunu kanitlar.
    const csv = 'urun_kodu,stok_adedi,kritik_seviye\nA,12.5,2\nB,8.25,2\nC,10.125,2';
    const result = analyzeInventoryDataset(csv);
    // Motor toplami iki ondaliga yuvarlar: 12,5 + 8,25 + 10,125 = 30,875 -> 30,88
    expect(result.totalStockQty).toBe(30.88);
  });

  it('yaygin Ingilizce stok export kolonlarini tanir', () => {
    const csv = [
      'Product_ID,Stock_Quantity,Reorder_Level,Sales_Volume',
      'P-1,46,64,96',
      'P-2,120,40,80',
      'P-3,15,25,140'
    ].join('\n');
    const result = analyzeInventoryDataset(csv);

    expect(result.sourceColumns).toEqual({
      sku: 'Product_ID',
      stock: 'Stock_Quantity',
      threshold: 'Reorder_Level',
      outflow: 'Sales_Volume'
    });
    expect(result.totalStockQty).toBe(181);
    expect(result.criticalStockCount).toBe(2);
    expect(result.rowsAnalyzed).toBe(3);
  });
});
