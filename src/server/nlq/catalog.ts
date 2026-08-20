/**
 * Veri setinden sorgulanabilir kolon kataloğunu türetir.
 *
 * Katalog, NLQ zincirinin güven sınırıdır: planlayıcı yalnızca burada listelenen
 * kolon adlarını görür ve `validateQueryPlan` yalnızca bu listeyi kabul eder.
 * Bu yüzden katalog her istekte kiracının kendi birleşik veri setinden yeniden
 * üretilir; kalıcı bir "şema" nesnesi tutulmaz (veri seti değişince katalog da
 * kendiliğinden değişsin diye).
 */

import { buildDataProfile } from '../ml/pipeline';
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

export function buildDatasetCatalog(fileContent: string): DatasetCatalog {
  const profile = buildDataProfile(fileContent);
  const columns: ColumnCatalogEntry[] = [];
  const sampleValues: Record<string, string[]> = {};

  for (const column of profile.columns.slice(0, MAX_CATALOG_COLUMNS)) {
    columns.push({ name: column.name, type: column.type });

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

  return { columns, sampleValues, rowCount: profile.rowCount };
}
