/**
 * Stok alan analizi.
 *
 * Önceki sürüm üç ayrı uydurma yapıyordu ve üçü de ekranda gerçek KPI gibi
 * görünüyordu:
 *
 * 1. Kritik eşik kolonu yoksa eşik "mevcut stoğun %25'i" varsayılıyordu. Bu
 *    tanım gereği dairesel: stoğu az olan her ürün kritik görünmüyor, stoğu çok
 *    olan da kritik görünmüyordu. Üretilen "kritik SKU sayısı" bilgi taşımıyordu.
 * 2. Devir hızı `4,2 + (kritik/toplam) × 2` formülüyle hesaplanıyordu. 4,2
 *    sabitinin veriyle hiçbir ilgisi yok; devir hızı satış/çıkış verisi olmadan
 *    hesaplanamaz.
 * 3. "Kaç günlük stok" bu uydurma devir hızından türetiliyordu.
 *
 * Yeni kural: eşik yoksa kritik sayısı `null`, çıkış verisi yoksa devir hızı
 * `null`. Neyin neden hesaplanamadığı `warnings` ile söylenir.
 */

import { columnToNumbers, normalizeLabel, parseCsvShared } from '../../ml/parser';
import type { InventorySpecializedAnalysis, SemanticColumnMapping } from '../types';
import { semanticColumnIndex, semanticColumnIndexOrFallback } from '../semanticMapper';

const SKU_PATTERN = /sku|stok kodu|urun kodu|product id|productid|barkod|item|malzeme kodu|parca/;
const STOCK_PATTERN = /(^| )(stok|stock|mevcut|current stock|eldeki|on hand|bakiye)( |$)|stok miktari|stok adedi|stock quantity/;
const THRESHOLD_PATTERN = /kritik|asgari|minimum|min stok|safety|emniyet|esik|reorder|siparis noktasi/;
/** Devir hızı için gereken çıkış/satış verisi. */
const OUTFLOW_PATTERN = /satilan|satis adedi|satis hacmi|sales volume|cikis|tuketim|kullanim|sold|consumed|issued|sevk/;

function columnValues(body: string[][], index: number): string[] {
  return index < 0 ? [] : body.map((row) => (row[index] ?? '').trim());
}

function findIndex(headers: string[], pattern: RegExp): number {
  return headers.findIndex((header) => pattern.test(header));
}

export function analyzeInventoryDataset(fileContent: string, semanticMapping?: SemanticColumnMapping): InventorySpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  const empty: InventorySpecializedAnalysis = {
    totalSkus: 0,
    totalStockQty: null,
    criticalStockCount: null,
    criticalItems: [],
    turnoverVelocityRate: null,
    estimatedDaysOfInventory: null,
    sourceColumns: { sku: null, stock: null, threshold: null, outflow: null },
    rowsAnalyzed: 0,
    rowsSkipped: 0,
    warnings: ['VERI_YOK: Dosyada analiz edilecek satır bulunamadı.']
  };
  if (rows.length < 2) return empty;

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(normalizeLabel);
  const body = rows.slice(1);

  const mappedIndex = (field: string, fallback: number): number => {
    return semanticColumnIndexOrFallback(semanticMapping, field, rawHeaders, fallback);
  };
  const skuIdx = mappedIndex('sku', findIndex(headers, SKU_PATTERN));
  const stockIdx = mappedIndex('stock_quantity', findIndex(headers, STOCK_PATTERN));
  const safetyStockIdx = semanticColumnIndex(semanticMapping, 'safety_stock', rawHeaders);
  const reorderPointIdx = semanticColumnIndex(semanticMapping, 'reorder_point', rawHeaders);
  const thresholdIdx = safetyStockIdx !== -1 ? safetyStockIdx : reorderPointIdx !== -1 ? reorderPointIdx : findIndex(headers, THRESHOLD_PATTERN);
  const outflowIdx = mappedIndex('outflow', findIndex(headers, OUTFLOW_PATTERN));

  const warnings: string[] = [];
  if (stockIdx === -1) warnings.push('STOK_KOLONU_YOK: Mevcut stok miktarını içeren bir kolon bulunamadı; stok analizi üretilemedi.');
  if (thresholdIdx === -1) warnings.push('KRITIK_ESIK_YOK: Kritik/asgari stok eşiği kolonu bulunamadı. Eşik olmadan bir ürünün "kritik" olup olmadığı belirlenemez; kritik SKU sayısı hesaplanmadı.');
  if (outflowIdx === -1) warnings.push('CIKIS_VERISI_YOK: Satış/çıkış miktarı kolonu bulunamadı. Devir hızı ve kaç günlük stok kaldığı bu veri olmadan hesaplanamaz.');
  if (skuIdx === -1) warnings.push('SKU_KOLONU_YOK: Ürün kodu kolonu bulunamadı; ürün kırılımı satır sırasıyla gösterildi.');

  if (stockIdx === -1) {
    return { ...empty, totalSkus: body.length, warnings, sourceColumns: { sku: skuIdx === -1 ? null : rawHeaders[skuIdx], stock: null, threshold: null, outflow: null } };
  }

  const stockValues = columnToNumbers(columnValues(body, stockIdx));
  const thresholdValues = thresholdIdx === -1 ? [] : columnToNumbers(columnValues(body, thresholdIdx));
  const outflowValues = outflowIdx === -1 ? [] : columnToNumbers(columnValues(body, outflowIdx));

  let totalStockQty = 0;
  let totalOutflow = 0;
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  let criticalStockCount = 0;
  const items: InventorySpecializedAnalysis['criticalItems'] = [];

  body.forEach((row, index) => {
    const stock = stockValues[index];
    if (stock === null || stock === undefined) {
      rowsSkipped += 1;
      return;
    }
    rowsAnalyzed += 1;
    totalStockQty += stock;

    const outflow = outflowValues[index];
    if (outflow !== null && outflow !== undefined) totalOutflow += outflow;

    const threshold = thresholdIdx === -1 ? null : thresholdValues[index] ?? null;
    // Emniyet stoğu ve sipariş noktası ancak gerçek bir eşik varsa türetilir.
    // Çarpanlar (1,2 ve 1,5) sektör pratiğidir ve eşiğe göredir; eşik yokken
    // bunları uydurmak, hiç olmayan bir stok politikasını varsaymak olurdu.
    const safetyStock = threshold === null ? null : Math.round(threshold * 1.2);
    const reorderPoint = threshold === null ? null : Math.round(threshold * 1.5);

    let status: InventorySpecializedAnalysis['criticalItems'][number]['status'] = 'unknown';
    if (threshold !== null) {
      if (stock <= threshold) {
        status = 'critical';
        criticalStockCount += 1;
      } else if (reorderPoint !== null && stock <= reorderPoint) {
        status = 'warning';
      } else {
        status = 'normal';
      }
    }

    items.push({
      sku: skuIdx === -1 ? `Satır ${index + 1}` : (row[skuIdx] ?? '').trim() || `Satır ${index + 1}`,
      currentStock: stock,
      safetyStock,
      reorderPoint,
      status
    });
  });

  if (rowsSkipped > 0) {
    warnings.push(`SAYISAL_OLMAYAN_SATIR: ${rowsSkipped} satırda stok miktarı sayıya çevrilemediği için satır atlandı.`);
  }

  const statusOrder: Record<string, number> = { critical: 0, warning: 1, unknown: 2, normal: 3 };
  items.sort((a, b) => (statusOrder[a.status] - statusOrder[b.status]) || (a.currentStock - b.currentStock));

  /**
   * Devir hızı = dönem içi çıkış / ortalama stok. Çıkış verisi yoksa
   * hesaplanamaz; sabitten türetmek sahte bir KPI üretirdi.
   */
  const averageStock = rowsAnalyzed > 0 ? totalStockQty / rowsAnalyzed : 0;
  const turnoverVelocityRate = outflowIdx !== -1 && averageStock > 0
    ? Math.round((totalOutflow / rowsAnalyzed / averageStock) * 1000) / 1000
    : null;
  const estimatedDaysOfInventory = turnoverVelocityRate !== null && turnoverVelocityRate > 0
    ? Math.round(1 / turnoverVelocityRate)
    : null;

  return {
    totalSkus: items.length,
    totalStockQty: Math.round(totalStockQty * 100) / 100,
    criticalStockCount: thresholdIdx === -1 ? null : criticalStockCount,
    criticalItems: items.slice(0, 15),
    turnoverVelocityRate,
    estimatedDaysOfInventory,
    sourceColumns: {
      sku: skuIdx === -1 ? null : rawHeaders[skuIdx],
      stock: rawHeaders[stockIdx],
      threshold: thresholdIdx === -1 ? null : rawHeaders[thresholdIdx],
      outflow: outflowIdx === -1 ? null : rawHeaders[outflowIdx]
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}
