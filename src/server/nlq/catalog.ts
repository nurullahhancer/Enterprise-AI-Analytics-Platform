/**
 * Veri setinden sorgulanabilir kolon kataloğunu türetir.
 *
 * Katalog, NLQ zincirinin güven sınırıdır: planlayıcı yalnızca burada listelenen
 * kolon adlarını görür ve `validateQueryPlan` yalnızca bu listeyi kabul eder.
 * Bu yüzden katalog her istekte kiracının kendi birleşik veri setinden yeniden
 * üretilir; kalıcı bir "şema" nesnesi tutulmaz (veri seti değişince katalog da
 * kendiliğinden değişsin diye).
 */

import { buildDataProfile, detectQuantityPriceRevenueDerivation, DERIVED_NET_SALES_LABEL } from '../ml/pipeline';
import { ColumnCatalogEntry } from './planSchema';

export interface DatasetCatalog {
  columns: ColumnCatalogEntry[];
  /** Kategorik kolonlar için en sık görülen değerler; planlayıcı istemine örnek olarak konur. */
  sampleValues: Record<string, string[]>;
  rowCount: number;
}

const MAX_CATALOG_COLUMNS = 120;
const MAX_SAMPLES_PER_COLUMN = 8;
/** Bu eşiğin üstünde benzersiz değeri olan kolon örneklenmez: kimlik benzeri kolonların değerlerini isteme koymak hem gürültü hem gereksiz veri paylaşımıdır. */
const MAX_UNIQUE_FOR_SAMPLING = 50;

/**
 * `inferColumnKind` (ml/parser.ts), yalnızca "0"/"1" değerlerinden oluşan bir
 * kolonu (churn, is_active, survived vb.) `categorical` sınıflandırır — bu,
 * P0.3/P0.4/dashboard'ın ortak temeli olduğu için bilerek DEĞİŞTİRİLMEDİ.
 * Ama bunun sonucu: NLQ'da "kaç tanesi 1 oldu, gruba göre" (= bayrağın
 * toplamı) gibi son derece yaygın bir iş sorusu `sum` reddedildiği için
 * cevaplanamıyor, düzeltme denemesi de alakasız bir kolona kayıyordu (canlı
 * bir 20-veri-seti taramasında titanic.csv'nin "survived" kolonuyla ölçüldü).
 * Bu yardımcı yalnız NLQ katalogsuna dar bir `binaryFlag` bayrağı ekler;
 * `inferColumnKind`'ın kendisine veya profiler/pipeline/dashboard'a dokunmaz.
 */
function isBinaryFlagColumn(column: { type: string; uniqueCount: number; topValues: Array<{ value: string }> }): boolean {
  if (column.type !== 'categorical') return false;
  if (column.uniqueCount === 0 || column.uniqueCount > 2) return false;
  return column.topValues.every((item) => item.value === '0' || item.value === '1');
}

export function buildDatasetCatalog(fileContent: string): DatasetCatalog {
  const profile = buildDataProfile(fileContent);
  const columns: ColumnCatalogEntry[] = [];
  const sampleValues: Record<string, string[]> = {};

  for (const column of profile.columns.slice(0, MAX_CATALOG_COLUMNS)) {
    columns.push({ name: column.name, type: column.type, binaryFlag: isBinaryFlagColumn(column) });

    const samplable = (column.type === 'categorical' || column.type === 'text')
      && column.uniqueCount > 0
      && column.uniqueCount <= MAX_UNIQUE_FOR_SAMPLING;
    if (!samplable) continue;

    const values = column.topValues
      .slice(0, MAX_SAMPLES_PER_COLUMN)
      .map((item) => item.value)
      .filter((value) => typeof value === 'string' && value.trim().length > 0);
    if (values.length > 0) sampleValues[column.name] = values;
  }

  // Açık bir ciro/toplam kolonu yoksa ama adet + birim fiyat kolonları
  // varsa, "Gelecek Tahmini" ekranıyla AYNI türetilmiş net-satış kavramını
  // NLQ kataloğuna da ekle (bkz. detectQuantityPriceRevenueDerivation'ın
  // üstündeki not — bu, canlı bir taramada bulunan gerçek bir NLQ boşluğunu
  // kapatır: "ülkeye göre toplam satışı göster" gibi bir soru artık
  // UnitPrice'ı anlamsızca toplamak yerine bu türetilmiş kolonu kullanabilir).
  const derivation = detectQuantityPriceRevenueDerivation(columns);
  if (derivation) {
    columns.push({
      name: DERIVED_NET_SALES_LABEL,
      type: 'currency',
      derivedFrom: derivation
    });
  }

  return { columns, sampleValues, rowCount: profile.rowCount };
}
