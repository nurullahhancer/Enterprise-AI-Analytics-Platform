import { createHash } from 'node:crypto';
import {
  parseCsv,
  inferDelimiter,
  inferDateOrder,
  parseDateWithOrder,
  formatDateOnly,
  columnToNumbers,
  type CsvDelimiter
} from '../ml/parser';

/**
 * Kullanicinin bir veri setinden HARIC TUTTUGU satirlar.
 *
 * NEDEN VAR: gercek dosyalarda tek bir yanlis kayit butun analizi bozabiliyor.
 * Olculdu — `data/muhasebe-holdout/mh-01-online-retail-tam-tablo.csv` (41.685
 * satirlik gercek muhasebe disa aktarimi): `C581484` faturasinin tek satiri
 * -168.469,60 TL (80.995 adet iade) tasiyor. O gunun kalan 125 satiri normal
 * (+3.910,84); tek kayit gunun geri kalaninin 43 kati ve yilin butun
 * iadelerinin %74,5'i. Bu kayit yuzunden tahmin sifira kirpiliyordu.
 *
 * TASARIMIN TEK KURALI: HARIC TUTMA YUKARIDA OLUR.
 *
 * Yalnizca tahmin yolunda filtrelemek, bu projenin surekli duzelttigi hata
 * sinifini yeniden uretirdi: ayni ekranda "ciro" etiketli iki sayi, iki farkli
 * satir kumesinden. Olculdu — bugun `buildDatasetSummary.totalRevenue` ile
 * tahmin serisinin toplami BIREBIR ayni (640.577,30). Tek bir kayit yalnizca
 * tahminden dusulseydi tahmin 809.046,90 uzerinden kurulur, gosterge paneli
 * 640.577,30 gostermeye devam ederdi: %26 fark.
 *
 * Bu yuzden filtre, veri setinin OKUNDUGU tek noktaya uygulanir; ozet, tahmin,
 * anomali ve rapor ayni satir kumesini gorur. Analiz onbelleginin anahtari
 * icerigin hash'i oldugu icin (`analysisCacheKey`) filtre degistiginde onbellek
 * de kendiliginden gecersizlesir.
 *
 * VERI SILINMEZ: orijinal `file_content` oldugu gibi durur, filtre yalnizca
 * okurken uygulanir. Kullanici karari geri alabilir.
 */
export interface RowExclusion {
  /** Govdedeki (basliksiz) 0 tabanli satir sirasi. */
  index: number;
  /**
   * Satirin icerik parmak izi.
   *
   * Sadece sira numarasi saklamak kirilgandir: dosya guncellenirse ayni sira
   * BASKA bir kaydi gosterir ve kullanicinin hic gormedigi bir satir sessizce
   * silinir. Parmak izi tutmuyorsa haric tutma UYGULANMAZ ve durum cagirana
   * bildirilir — yanlis satiri atmaktansa hic atmamak dogrudur.
   */
  fingerprint: string;
  /** Kullanicinin gerekcesi (ornegin "hatali giris"). Serbest metin. */
  reason?: string;
}

export interface RowExclusionResult {
  /** Haric tutulanlar cikarilmis CSV metni. */
  content: string;
  /** Gercekten cikarilan satir sayisi. */
  removedCount: number;
  /**
   * Parmak izi tutmadigi icin UYGULANMAYAN haric tutmalar. Sessizce
   * yutulmaz; cagiran bunu kullaniciya gosterebilsin diye doner.
   */
  staleExclusions: RowExclusion[];
}

/** Bir govde satirinin parmak izi. Ayiractan bagimsiz olsun diye hucrelerden uretilir. */
export function rowFingerprint(cells: string[]): string {
  return createHash('sha1').update(cells.join(' ')).digest('hex').slice(0, 12);
}

function serializeCell(value: string, delimiter: CsvDelimiter): string {
  const needsQuote = value.includes(delimiter)
    || value.includes('"')
    || value.includes(String.fromCharCode(10))
    || value.includes(String.fromCharCode(13));
  return needsQuote ? '"' + value.replace(/"/g, '""') + '"' : value;
}

/**
 * Haric tutulan satirlari cikarip CSV'yi yeniden uretir.
 *
 * Ayirac korunur: `;` ile gelen bir Turk Excel disa aktarimi `;` ile geri
 * yazilir. Baslik her zaman kalir.
 */
export function applyRowExclusions(fileContent: string, exclusions: RowExclusion[]): RowExclusionResult {
  if (exclusions.length === 0) {
    return { content: fileContent, removedCount: 0, staleExclusions: [] };
  }
  const delimiter = inferDelimiter(fileContent);
  const rows = parseCsv(fileContent, delimiter);
  if (rows.length <= 1) {
    return { content: fileContent, removedCount: 0, staleExclusions: exclusions };
  }
  const header = rows[0];
  const body = rows.slice(1);

  const drop = new Set<number>();
  const stale: RowExclusion[] = [];
  for (const exclusion of exclusions) {
    const row = body[exclusion.index];
    if (!row || rowFingerprint(row) !== exclusion.fingerprint) {
      stale.push(exclusion);
      continue;
    }
    drop.add(exclusion.index);
  }
  if (drop.size === 0) {
    return { content: fileContent, removedCount: 0, staleExclusions: stale };
  }

  const kept = body.filter((_row, index) => !drop.has(index));
  const lines = [header, ...kept].map((row) => row.map((cell) => serializeCell(cell, delimiter)).join(delimiter));
  return { content: lines.join(String.fromCharCode(10)), removedCount: drop.size, staleExclusions: stale };
}

/** Kullanicinin gordugu satirdan haric tutma kaydi uretir. */
export function buildExclusion(fileContent: string, bodyIndex: number, reason?: string): RowExclusion | null {
  const rows = parseCsv(fileContent);
  const row = rows[bodyIndex + 1];
  if (!row) return null;
  return { index: bodyIndex, fingerprint: rowFingerprint(row), ...(reason ? { reason } : {}) };
}

/** Saklanan JSON'u guvenle okur; bozuk kayit analizi durdurmaz. */
export function parseStoredExclusions(raw: string | null | undefined): RowExclusion[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RowExclusion =>
      Boolean(item)
      && typeof item === 'object'
      && Number.isInteger((item as RowExclusion).index)
      && (item as RowExclusion).index >= 0
      && typeof (item as RowExclusion).fingerprint === 'string'
      && (item as RowExclusion).fingerprint.length > 0);
  } catch {
    return [];
  }
}

/** Bir donemi (gunu) olusturan satirlardan biri. */
export interface PeriodRow {
  /** Govdedeki 0 tabanli sira — haric tutma bu sirayi kullanir. */
  index: number;
  /** Satirin hedef kolondaki degeri. */
  value: number;
  /** Bu satirin donemin TOPLAM BUYUKLUGU icindeki payi (yuzde). */
  sharePct: number;
  /** Kullanicinin satiri tanimasi icin birkac kolon. */
  label: Record<string, string>;
}

export interface PeriodBreakdown {
  period: string;
  /** Donemin net toplami (isaretli). */
  total: number;
  /** Donemdeki satir sayisi. */
  rowCount: number;
  /** Buyukluge gore siralanmis satirlar. */
  rows: PeriodRow[];
}

/**
 * Bir gunu OLUSTURAN satirlari, buyukluge gore siralanmis dondurur.
 *
 * ANOMALI ILE HARIC TUTMA ARASINDAKI KOPRU: anomali tespiti GUN duzeyinde
 * calisir ("2011-12-09 sira disi"), haric tutma ise SATIR duzeyinde. Kullanici
 * "bu kaydi cikar" diyebilmek icin o gunun icinde hangi satirin baskin oldugunu
 * gormek zorunda. Mevcut anomali aciklamasi BOYUT kirilimi veriyor (ulke, urun)
 * — satir kimligi vermiyor.
 *
 * `sharePct`, satirin donemin TOPLAM BUYUKLUGUNE (mutlak degerlerin toplami)
 * oranidir; net toplama degil. Net toplam sifira yakinsa (buyuk bir satis ve
 * buyuk bir iade ayni gunde) net'e bolmek sonsuza giden anlamsiz yuzdeler
 * uretirdi.
 */
export function findPeriodRows(
  fileContent: string,
  dateColumn: string,
  targetColumn: string,
  period: string,
  limit = 10
): PeriodBreakdown | null {
  const rows = parseCsv(fileContent);
  if (rows.length <= 1) return null;
  const header = rows[0];
  const body = rows.slice(1);
  const dateIndex = header.indexOf(dateColumn);
  const targetIndex = header.indexOf(targetColumn);
  if (dateIndex < 0 || targetIndex < 0) return null;

  const order = inferDateOrder(body.map((row) => row[dateIndex] ?? ''));
  const values = columnToNumbers(body.map((row) => row[targetIndex] ?? ''));

  // Kullanicinin satiri tanimasi icin kimlik tasiyan birkac kolon.
  //
  // Turkce muhasebe kimlikleri ayrica listelenir: `fatura`, `belge`, `siparis`
  // gibi basliklar `no`/`id` gibi genel eklerle bitmeyebiliyor (ornek: sadece
  // "fatura"). Bunlar disarida kalinca kullanici, cikaracagi satiri ekranda
  // taniyamiyordu.
  const KIMLIK_KOLONU = /no|id|kod|code|ad|adi|isim|name|urun|product|musteri|customer|tip|type|fatura|invoice|belge|document|siparis|order|hesap|account/i;
  const labelIndexes = header
    .map((name, index) => ({ name, index }))
    .filter(({ name, index }) => index !== dateIndex && index !== targetIndex && KIMLIK_KOLONU.test(name))
    .slice(0, 4);

  const matched: PeriodRow[] = [];
  let total = 0;
  let magnitude = 0;
  body.forEach((row, index) => {
    const parsed = parseDateWithOrder(row[dateIndex], order);
    if (!parsed || formatDateOnly(parsed) !== period) return;
    const value = values[index];
    if (value === null) return;
    total += value;
    magnitude += Math.abs(value);
    const label: Record<string, string> = {};
    for (const { name, index: columnIndex } of labelIndexes) label[name] = (row[columnIndex] ?? '').slice(0, 80);
    matched.push({ index, value, sharePct: 0, label });
  });
  if (matched.length === 0) return null;

  for (const row of matched) {
    row.sharePct = magnitude === 0 ? 0 : Math.round((Math.abs(row.value) / magnitude) * 1000) / 10;
  }
  matched.sort((left, right) => Math.abs(right.value) - Math.abs(left.value));

  return {
    period,
    total: Math.round(total * 100) / 100,
    rowCount: matched.length,
    rows: matched.slice(0, Math.max(1, limit))
  };
}
