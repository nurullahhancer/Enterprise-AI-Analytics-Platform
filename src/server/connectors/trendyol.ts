import { recordsToCsv, type NormalizedTabularData } from '../datasets/normalize';

/**
 * Trendyol Satici (Marketplace) konnektoru — salt okunur.
 *
 * NEDEN BU KAYNAK: Tahmin tezgahinin kapanmamis 1 NUMARALI engeli, korpusta
 * hic Turkce musteri verisi olmamasi (bkz. `ml-service/benchmarks/README.md`).
 * Korpustaki 23 gercek serinin tamami yabanci acik veri. Trendyol satici
 * hesabi, gunluk ve uzun gecmisli GERCEK Turk satis verisi veren, musteri
 * beklemeden erisilebilen tek kaynak: mevsimsellik, kampanya etkisi ve bayram
 * kaymasi hepsi icinde.
 *
 * DOGRULANMIS OLANLAR (resmi dokumantasyon, developers.trendyol.com):
 *   - `GET {base}/integration/order/sellers/{sellerId}/orders`
 *   - Basic auth (API Key : API Secret)
 *   - `User-Agent` ZORUNLU; yoksa 403. Bicim: `"{sellerId} - SelfIntegration"`
 *   - Sayfalama: `page` (0'dan), `size` (varsayilan ve azami 200)
 *   - Yanit zarfi: `page`, `size`, `totalPages`, `totalElements`, `content`
 *   - `startDate`/`endDate`: Unix zaman damgasi MILISANIYE
 *   - Hiz siniri: 10 saniyede 50 istek; asilirsa 429
 *   - Satir kalemi alanlari: `productName`, `barcode`, `quantity`, `price`, `amount`
 *
 * DOGRULANMAMIS OLAN — ve bu yuzden savunmaci davraniliyor:
 *   1. SIPARIS TARIHI. Semada ust duzey `orderDate` alani GORULMEDI; tarih
 *      `packageHistory[].createdDate` uzerinden turetiliyor gibi duruyor ama
 *      iki ayri okuma celisti. Zaman serisi icin en kritik alan bu oldugu icin
 *      `resolveOrderDate` bilinen adaylari SIRAYLA dener ve hicbirini
 *      bulamazsa tarihi bos birakip UYARI uretir — uydurmaz.
 *   2. Sunucu tarafindaki azami tarih araligi. Bazi Trendyol uclari istek
 *      basina dar bir pencere kabul eder. Sinir dogrulanamadigi icin istekler
 *      zaten pencerelere BOLUNEREK gonderilir: sinir varsa uyulmus olur, yoksa
 *      yalnizca birkac istek fazla atilir. Iki durumda da dogru calisir.
 */

export const TRENDYOL_API_BASE_URL = 'https://apigw.trendyol.com';
export const TRENDYOL_PAGE_SIZE = 200;

/** Hiz siniri 10 saniyede 50 istek; guvenli tarafta kalmak icin ~4/sn. */
const MIN_REQUEST_INTERVAL_MS = 250;
const DEFAULT_WINDOW_DAYS = 14;
const DEFAULT_LOOKBACK_DAYS = 365;
const MAX_LOOKBACK_DAYS = 3 * 365;
const MAX_PAGES_PER_WINDOW = 500;
const MAX_ROWS = 200_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;

export interface TrendyolConnectorConfig {
  sellerId: number;
  apiKey: string;
  apiSecret: string;
  /** Kac gun geriye bakilacagi. Tahmin icin uzun gecmis degerlidir. */
  lookbackDays: number;
  /** Istek basina tarih penceresi; sunucu siniri dogrulanmadigi icin bolunur. */
  windowDays: number;
}

export class TrendyolConnectorError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'TrendyolConnectorError';
    this.code = code;
    this.status = status;
  }
}

function boundedText(value: unknown, field: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength || /[\r\n\0]/.test(text)) {
    throw new TrendyolConnectorError('TRENDYOL_CONFIG_INVALID', `${field} alanı geçersiz.`, 400);
  }
  return text;
}

function boundedDays(value: unknown, fallback: number, max: number, field: string): number {
  if (value === undefined || value === null || value === '') return fallback;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > max) {
    throw new TrendyolConnectorError('TRENDYOL_CONFIG_INVALID', `${field} 1 ile ${max} arasında olmalıdır.`, 400);
  }
  return days;
}

export function parseTrendyolConnectorConfig(value: unknown): TrendyolConnectorConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TrendyolConnectorError('TRENDYOL_CONFIG_INVALID', 'Trendyol yapılandırması geçersiz.', 400);
  }
  const input = value as Record<string, unknown>;
  const sellerId = Number(input.sellerId);
  if (!Number.isInteger(sellerId) || sellerId <= 0 || sellerId > 999_999_999) {
    throw new TrendyolConnectorError('TRENDYOL_CONFIG_INVALID', 'Trendyol satıcı numarası geçersiz.', 400);
  }
  return {
    sellerId,
    apiKey: boundedText(input.apiKey, 'API anahtarı', 256),
    apiSecret: boundedText(input.apiSecret, 'API gizli anahtarı', 256),
    lookbackDays: boundedDays(input.lookbackDays, DEFAULT_LOOKBACK_DAYS, MAX_LOOKBACK_DAYS, 'Geçmiş gün sayısı'),
    windowDays: boundedDays(input.windowDays, DEFAULT_WINDOW_DAYS, 90, 'Pencere gün sayısı')
  };
}

/**
 * Zorunlu `User-Agent`. Dokumanda acikca yaziyor: bu baslik olmadan istek 403
 * doner. Araci firma kullanilmadigi icin `SelfIntegration` bicimi gecerlidir.
 */
export function trendyolUserAgent(sellerId: number): string {
  return `${sellerId} - SelfIntegration`;
}

export function trendyolAuthorizationHeader(apiKey: string, apiSecret: string): string {
  return `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString('base64')}`;
}

/** Tarih araligini pencerelere boler — gerekce dosya basindaki notta. */
export function splitDateWindows(startMs: number, endMs: number, windowDays: number): Array<{ start: number; end: number }> {
  const span = windowDays * 86_400_000;
  const windows: Array<{ start: number; end: number }> = [];
  for (let cursor = startMs; cursor < endMs; cursor += span) {
    windows.push({ start: cursor, end: Math.min(cursor + span, endMs) });
  }
  return windows;
}

interface OrderLine {
  productName?: unknown;
  barcode?: unknown;
  quantity?: unknown;
  price?: unknown;
  amount?: unknown;
}

interface ShipmentPackage {
  orderNumber?: unknown;
  status?: unknown;
  totalPrice?: unknown;
  grossAmount?: unknown;
  customerId?: unknown;
  lines?: unknown;
  packageHistory?: unknown;
  [key: string]: unknown;
}

/**
 * Siparis tarihini cozer.
 *
 * Ust duzey `orderDate` semada GORULMEDIGI icin adaylar sirayla denenir ve
 * hicbiri bulunamazsa `null` doner. Tarihi tahmin etmek — ornegin "bugun" ya da
 * pencere baslangici koymak — sessizce yanlis bir zaman serisi uretirdi; bu
 * urunde kanitsiz deger uretmek yasak.
 */
export function resolveOrderDate(pkg: ShipmentPackage): { ms: number | null; source: string } {
  for (const field of ['orderDate', 'packageCreationDate', 'createdDate', 'originShipmentDate']) {
    const raw = Number(pkg[field]);
    if (Number.isFinite(raw) && raw > 0) return { ms: raw, source: field };
  }
  // `packageHistory` bir durum gecmisidir; siparisin olusma ani en ERKEN kayittir.
  if (Array.isArray(pkg.packageHistory)) {
    const stamps = pkg.packageHistory
      .map((entry) => Number((entry as { createdDate?: unknown })?.createdDate))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (stamps.length > 0) return { ms: Math.min(...stamps), source: 'packageHistory.createdDate' };
  }
  return { ms: null, source: 'bulunamadi' };
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function numberOrEmpty(value: unknown): number | '' {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : '';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

/**
 * Siparisleri kalem bazinda satirlara cevirir.
 *
 * Basliklar Turkce ve urunun semantik sozlugundeki adlarla secildi
 * (`tarih`, `tutar`, `adet`, `birim_fiyat`, `urun`) — boylece dosya ice
 * alindiginda esleyici kolonlari kendiliginden taniyor ve tahmin motoru hedef
 * kolonu bulabiliyor.
 */
export function ordersToRecords(packages: ShipmentPackage[]): {
  records: Array<Record<string, string | number>>;
  missingDateCount: number;
  dateSources: Set<string>;
} {
  const records: Array<Record<string, string | number>> = [];
  const dateSources = new Set<string>();
  let missingDateCount = 0;

  for (const pkg of packages) {
    const { ms, source } = resolveOrderDate(pkg);
    dateSources.add(source);
    if (ms === null) missingDateCount += 1;
    const lines = Array.isArray(pkg.lines) ? (pkg.lines as OrderLine[]) : [];
    const common = {
      tarih: ms === null ? '' : isoDate(ms),
      siparis_no: text(pkg.orderNumber),
      durum: text(pkg.status),
      musteri_id: text(pkg.customerId)
    };
    if (lines.length === 0) {
      // Kalemi olmayan paket de seriye girmeli; tutari pakette duruyor.
      records.push({ ...common, urun: '', barkod: '', adet: '', birim_fiyat: '', tutar: numberOrEmpty(pkg.totalPrice) });
      continue;
    }
    for (const line of lines) {
      records.push({
        ...common,
        urun: text(line.productName),
        barkod: text(line.barcode),
        adet: numberOrEmpty(line.quantity),
        birim_fiyat: numberOrEmpty(line.price),
        tutar: numberOrEmpty(line.amount)
      });
    }
  }
  return { records, missingDateCount, dateSources };
}

export interface TrendyolFetchDependencies {
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function sanitizedError(status: number): TrendyolConnectorError {
  if (status === 401) {
    return new TrendyolConnectorError('TRENDYOL_UNAUTHORIZED', 'Trendyol kimlik bilgileri kabul edilmedi. API anahtarı ve gizli anahtarı kontrol edin.', 401);
  }
  if (status === 403) {
    return new TrendyolConnectorError('TRENDYOL_FORBIDDEN', 'Trendyol isteği reddetti. Satıcı numarası ve entegrasyon yetkilerini kontrol edin.', 403);
  }
  if (status === 429) {
    return new TrendyolConnectorError('TRENDYOL_RATE_LIMITED', 'Trendyol hız sınırı aşıldı. Bir süre sonra yeniden deneyin.', 429);
  }
  return new TrendyolConnectorError('TRENDYOL_SOURCE_UNAVAILABLE', 'Trendyol sipariş servisine ulaşılamadı.', 502);
}

export async function fetchTrendyolOrdersAsCsv(
  rawConfig: unknown,
  dependencies: TrendyolFetchDependencies = {},
  signal?: AbortSignal
): Promise<NormalizedTabularData> {
  const config = parseTrendyolConnectorConfig(rawConfig);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const baseUrl = (dependencies.apiBaseUrl ?? TRENDYOL_API_BASE_URL).replace(/\/$/, '');
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));

  const endMs = now();
  const startMs = endMs - config.lookbackDays * 86_400_000;
  const windows = splitDateWindows(startMs, endMs, config.windowDays);

  const headers = {
    Authorization: trendyolAuthorizationHeader(config.apiKey, config.apiSecret),
    'User-Agent': trendyolUserAgent(config.sellerId),
    Accept: 'application/json'
  };

  const packages: ShipmentPackage[] = [];
  const warnings: string[] = [];
  let lastRequestAt = 0;

  const requestPage = async (window: { start: number; end: number }, page: number): Promise<{ content: ShipmentPackage[]; totalPages: number }> => {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      if (signal?.aborted) throw new TrendyolConnectorError('TRENDYOL_CANCELLED', 'Trendyol veri yenileme işlemi durduruldu.', 503);
      // Hiz sinirina uyum: istekler arasinda en az MIN_REQUEST_INTERVAL_MS.
      const wait = MIN_REQUEST_INTERVAL_MS - (now() - lastRequestAt);
      if (wait > 0) await sleep(wait);
      lastRequestAt = now();

      const url = new URL(`${baseUrl}/integration/order/sellers/${config.sellerId}/orders`);
      url.searchParams.set('startDate', String(window.start));
      url.searchParams.set('endDate', String(window.end));
      url.searchParams.set('page', String(page));
      url.searchParams.set('size', String(TRENDYOL_PAGE_SIZE));
      url.searchParams.set('orderByField', 'CreatedDate');
      url.searchParams.set('orderByDirection', 'ASC');

      let response: Response;
      try {
        response = await fetchImpl(url.toString(), { headers, signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (error) {
        if (signal?.aborted) throw new TrendyolConnectorError('TRENDYOL_CANCELLED', 'Trendyol veri yenileme işlemi durduruldu.', 503);
        if (attempt === MAX_RETRIES) throw sanitizedError(0);
        await sleep(Math.min(1_000 * 2 ** attempt, 8_000));
        continue;
      }

      if (response.status === 429 && attempt < MAX_RETRIES) {
        await sleep(Math.min(1_000 * 2 ** attempt, 8_000));
        continue;
      }
      if (!response.ok) throw sanitizedError(response.status);

      const payload = await response.json().catch(() => null) as
        { content?: unknown; totalPages?: unknown } | null;
      if (!payload || !Array.isArray(payload.content)) {
        throw new TrendyolConnectorError('TRENDYOL_RESPONSE_INVALID', 'Trendyol beklenmeyen bir yanıt döndürdü.', 502);
      }
      const totalPages = Number(payload.totalPages);
      return {
        content: payload.content as ShipmentPackage[],
        totalPages: Number.isInteger(totalPages) && totalPages >= 0 ? totalPages : 1
      };
    }
    throw sanitizedError(0);
  };

  for (const window of windows) {
    let page = 0;
    let totalPages = 1;
    while (page < totalPages && page < MAX_PAGES_PER_WINDOW) {
      const result = await requestPage(window, page);
      totalPages = result.totalPages;
      packages.push(...result.content);
      if (packages.length > MAX_ROWS) {
        throw new TrendyolConnectorError(
          'TRENDYOL_TOO_MANY_ROWS',
          `Trendyol aktarımı en fazla ${MAX_ROWS.toLocaleString('tr-TR')} sipariş satırı taşıyabilir; geçmiş gün sayısını azaltın.`,
          413
        );
      }
      page += 1;
    }
    if (page >= MAX_PAGES_PER_WINDOW) {
      warnings.push(`Bir tarih penceresinde sayfa sınırına ulaşıldı; o pencerede bazı siparişler alınamamış olabilir.`);
    }
  }

  const { records, missingDateCount, dateSources } = ordersToRecords(packages);
  if (records.length === 0) {
    throw new TrendyolConnectorError('TRENDYOL_EMPTY', 'Seçilen tarih aralığında Trendyol siparişi bulunamadı.', 404);
  }

  // Tarih kaynagini KULLANICIYA bildir: hangi alandan turetildigi, serinin
  // dogrulugu icin belirleyici ve semada belirsiz olan tek nokta buydu.
  const usedSources = [...dateSources].filter((source) => source !== 'bulunamadi');
  if (usedSources.length > 0) {
    warnings.push(`Sipariş tarihi şu alandan türetildi: ${usedSources.join(', ')}.`);
  }
  if (missingDateCount > 0) {
    warnings.push(`${missingDateCount.toLocaleString('tr-TR')} siparişte tarih bulunamadı; bu satırların tarihi boş bırakıldı, tahmin edilmedi.`);
  }

  const normalized = recordsToCsv(records, { maxRows: MAX_ROWS, maxColumns: 32 });
  return { ...normalized, warnings: [...normalized.warnings, ...warnings] };
}
