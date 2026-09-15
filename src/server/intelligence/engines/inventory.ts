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
  /**
   * URUN TANIMLAYICISI: `sku` YOKSA `gtin`e DUSULUR.
   *
   * GS1 izlenebilirlik dosyalarinda ayri bir "stok kodu" kolonu bulunmaz;
   * urunu tanimlayan alan GTIN'dir (Global Trade Item Number) — mevzuatla
   * tanimli, kuresel tekil bir urun kodudur.
   *
   * Olculdu (2026-09-08, GS1/Dynamics kabul dosyasi): yalnizca `sku` araninca
   * kolon bulunamiyor, her satir "kodu bos" sayiliyor ve urun cesitliligi
   * `null` donuyordu — oysa dosyada urun kimligi ACIKCA vardi. Bu bir yanlis
   * negatiftir: "hesaplayamadim" demek, hesaplanabilir bir seyde dogru degil.
   */
  const skuKendi = mappedIndex('sku', findIndex(headers, SKU_PATTERN));
  // `semanticColumnIndexOrFallback` alan DEGERLENDIRILIP baglanmadiysa -1 doner
  // (geri dusus kullanmaz); bu yuzden GTIN ayrica cozulur.
  const skuIdx = skuKendi >= 0 ? skuKendi : mappedIndex('gtin', -1);
  const skuValues = columnValues(body, skuIdx);
  const missingSkus = skuIdx < 0 ? body.length : skuValues.filter((value) => !value).length;
  const totalSkus = missingSkus > 0 ? null : new Set(skuValues).size;
  const stockIdx = mappedIndex('stock_quantity', findIndex(headers, STOCK_PATTERN));
  const semanticSafetyIdx = semanticColumnIndex(semanticMapping, 'safety_stock', rawHeaders);
  const safetyStockIdx = semanticSafetyIdx !== -1 ? semanticSafetyIdx : findIndex(headers, /kritik|asgari|minimum|min stok|safety stock|emniyet|esik/);
  const semanticReorderIdx = semanticColumnIndex(semanticMapping, 'reorder_point', rawHeaders);
  const reorderPointIdx = semanticReorderIdx !== -1 ? semanticReorderIdx : findIndex(headers, /reorder|siparis noktasi|order point/);
  const thresholdIdx = reorderPointIdx !== -1 ? reorderPointIdx : safetyStockIdx;
  const outflowIdx = mappedIndex('outflow', findIndex(headers, OUTFLOW_PATTERN));

  const warnings: string[] = [];
  if (stockIdx === -1) warnings.push('STOK_KOLONU_YOK: Mevcut stok miktarını içeren bir kolon bulunamadı; stok analizi üretilemedi.');
  if (thresholdIdx === -1) warnings.push('KRITIK_ESIK_YOK: Kritik/asgari stok eşiği kolonu bulunamadı. Eşik olmadan bir ürünün "kritik" olup olmadığı belirlenemez; kritik SKU sayısı hesaplanmadı.');
  else {
    const esikKaynaklari = [
      reorderPointIdx !== -1 ? `"${rawHeaders[reorderPointIdx]}" (yeniden sipariş noktası)` : null,
      safetyStockIdx !== -1 && safetyStockIdx !== reorderPointIdx ? `"${rawHeaders[safetyStockIdx]}" (kritik/güvenlik seviyesi)` : null
    ].filter(Boolean).join(' ve ');
    warnings.push(`ESIK_KAYNAK: Eşik değerleri ${esikKaynaklari} kolonundan aynen alındı; çarpanla türetilmedi.`);
  }
  if (outflowIdx === -1) warnings.push('CIKIS_VERISI_YOK: Satış/çıkış miktarı kolonu bulunamadı. Devir hızı ve kaç günlük stok kaldığı bu veri olmadan hesaplanamaz.');
  if (skuIdx === -1) warnings.push('SKU_KOLONU_YOK: Ürün kodu kolonu bulunamadı; ürün kırılımı satır sırasıyla gösterildi.');
  else if (missingSkus > 0) warnings.push(`SKU_EKSIK: ${missingSkus} satırda ürün kodu boş; ürün çeşitliliği kesin olarak hesaplanamadı.`);

  if (stockIdx === -1) {
    return { ...empty, totalSkus, rowsAnalyzed: body.length, warnings, sourceColumns: { sku: skuIdx === -1 ? null : rawHeaders[skuIdx], stock: null, threshold: null, outflow: null } };
  }

  const stockValues = columnToNumbers(columnValues(body, stockIdx));
  const safetyStockValues = safetyStockIdx === -1 ? [] : columnToNumbers(columnValues(body, safetyStockIdx));
  const reorderPointValues = reorderPointIdx === -1 ? [] : columnToNumbers(columnValues(body, reorderPointIdx));
  const outflowValues = outflowIdx === -1 ? [] : columnToNumbers(columnValues(body, outflowIdx));
  let totalStockQty = 0;
  let totalOutflow = 0;
  // Devir hızının payı ve paydası AYNI satır kümesinden gelmelidir; bu yüzden
  // çıkış verisi olan satırların stoğu ve sayısı ayrıca tutulur.
  let outflowRows = 0;
  let stockOnOutflowRows = 0;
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
    if (outflow !== null && outflow !== undefined) {
      totalOutflow += outflow;
      outflowRows += 1;
      stockOnOutflowRows += stock;
    }

    // Kullanicinin verdigi guvenlik stogu ve siparis noktasi AYNEN kullanilir;
    // carpanla turetilen sahte degerler (esik x 1,2 / x 1,5) kaldirildi.
    const providedSafety = safetyStockIdx === -1 ? null : safetyStockValues[index] ?? null;
    const providedReorder = reorderPointIdx === -1 ? null : reorderPointValues[index] ?? null;
    // Kritik karsilastirma: siparis noktasi onceliklidir; yoksa kritik seviye.
    const compareLevel = providedReorder ?? providedSafety;

    let status: InventorySpecializedAnalysis['criticalItems'][number]['status'] = 'unknown';
    if (compareLevel !== null) {
      if (stock <= compareLevel) {
        status = 'critical';
        criticalStockCount += 1;
      } else if (providedReorder !== null && providedSafety !== null && providedReorder > providedSafety && stock <= providedReorder) {
        status = 'warning';
      } else {
        status = 'normal';
      }
    }

    items.push({
      sku: skuIdx === -1 ? `Satır ${index + 1}` : (row[skuIdx] ?? '').trim() || `Satır ${index + 1}`,
      currentStock: stock,
      safetyStock: providedSafety,
      reorderPoint: providedReorder,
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
  // Devir hızı, çıkış verisi OLAN satırlar üzerinden hesaplanır.
  //
  // Önceki hâlinde pay `totalOutflow` yalnız çıkışı dolu satırlardan
  // toplanıyor, ama `rowsAnalyzed`'a — yani stoğu olan TÜM satırlara —
  // bölünüyordu. Pay ve payda farklı kümelerdi.
  //
  // Ölçüldü (her SKU'da stok 100, çıkış verisi olanlarda günlük çıkış 10,
  // yani doğru cevap her durumda 10 gün):
  //   1000 SKU'nun 1000'inde çıkış -> 10 gün   (doğru)
  //   1000 SKU'nun  500'ünde çıkış -> 20 gün
  //   1000 SKU'nun  100'ünde çıkış -> 100 gün
  //   1000 SKU'nun   50'sinde çıkış -> 200 gün
  // Hata yönü tehlikeli olan yön: gün stoğu OLDUĞUNDAN YÜKSEK çıkıyor, yani
  // "stok bol, sipariş verme" denir. Kapsam %5 iken 20 kat şişiyordu.
  const averageStockOnOutflowRows = outflowRows > 0 ? stockOnOutflowRows / outflowRows : 0;
  const outflowCoverage = rowsAnalyzed > 0
    ? Math.round((outflowRows / rowsAnalyzed) * 1000) / 1000
    : null;
  if (outflowIdx !== -1 && outflowCoverage !== null && outflowCoverage < 1 && outflowRows > 0) {
    warnings.push(
      `CIKIS_KAPSAMI_KISMI: Devir hızı ve gün stoğu, çıkış verisi bulunan ${outflowRows} kalemden `
      + `hesaplandı; bu, stok taşıyan ${rowsAnalyzed} kalemin %${(outflowCoverage * 100).toFixed(1)}'idir. `
      + 'Değerler tüm envanteri değil bu alt kümeyi tarif eder.'
    );
  }
  const turnoverVelocityRate = outflowIdx !== -1 && outflowRows > 0 && averageStockOnOutflowRows > 0
    ? Math.round((totalOutflow / outflowRows / averageStockOnOutflowRows) * 1000) / 1000
    : null;
  const estimatedDaysOfInventory = turnoverVelocityRate !== null && turnoverVelocityRate > 0
    ? Math.round(1 / turnoverVelocityRate)
    : null;

  return {
    totalSkus,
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

