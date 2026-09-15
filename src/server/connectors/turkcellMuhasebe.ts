import { recordsToCsv, type NormalizedTabularData } from '../datasets/normalize';

/**
 * Turkcell e-Sirket — Muhasebe API konnektoru (salt okunur).
 *
 * NEDEN: Bulut on muhasebe tarafinda bugune kadar yalnizca Parasut ve Xero
 * vardi; Xero'nun TR karsiligi dusuk ve sozlesmesi tahmin urunu icin belirsiz.
 * Turkcell e-Sirket TR KOBI tabaninda yaygin ve dokumantasyonu KAMUYA ACIK —
 * Logo Isbasi ve Bizim Hesap'in aksine, ki ikisinin de acik gelistirici
 * dokumani yok ve bu yuzden yazilamadi.
 *
 * Ayrica ayni saglayici e-Fatura API'si de sunuyor: kimlik dogrulama ve altyapi
 * ortak oldugu icin iki entegrasyon tek konnektor ailesinden cikar.
 *
 * DOGRULANMIS (resmi dokuman, developer.turkcellesirket.com/muhasebe):
 *   - Taban: `https://bsservice.turkcellesirket.com` (canli)
 *            `https://bsservicetest.isim360.com` (test)
 *   - Token: `https://core.turkcellesirket.com/v1/token` (canli)
 *            `https://coretest.isim360.com/v1/token` (test)
 *   - `GET /v1/currentaccount/list` — dokumanda tablo halinde acikca yazili
 *   - Sayfalama parametreleri: `pageIndex`, `pageSize`, `sortedColumn`,
 *     `filterQuery`, `isDesc`
 *
 * DOGRULANMAMIS — ve bu yuzden savunmaci:
 *   1. (COZULDU) Fatura yollari OpenAPI tanimindan okundu:
 *      `/v1/invoice/sendlist`, `/v1/invoice/receivelist`, `/v1/entry/list`.
 *      Ilk surumdeki turetilmis adlarin UCU DE YANLISTI — "uydurma" kuralinin
 *      neden var oldugunun somut ornegi. Aday deneme mekanizmasi korunuyor ve
 *      kullanilan yolu hala bildiriyor.
 *   2. (KISMEN COZULDU) Sayfalama zarfi dogrulandi: `pageIndex`, `pageSize`,
 *      `totalCount`, `totalPages`, `hasNextPage`, `hasPreviousPage`. Satir
 *      dizisinin hangi alanda geldigi hala taranarak bulunuyor.
 *   3. TARIH FILTRESININ BICIMI. `filterQuery` uzerinden yapildigi anlasiliyor
 *      ama soz dizimi dokumante degil; bu yuzden tarih filtresi GONDERILMEZ ve
 *      filtreleme veri geldikten sonra yapilir. Yanlis soz dizimi sessizce bos
 *      sonuc dondurebilirdi.
 *
 * Alanlar kanonik bicime ELLE eslenmiyor: yanit satirlari oldugu gibi tabloya
 * cevriliyor ve kolonlari urunun kendi semantik katmani yorumluyor. Sebep,
 * alan adlarini dogrulayamamis olmam — uydurulmus bir esleme, sessizce yanlis
 * bir muhasebe tablosu uretirdi. Semantik katman zaten Turkce muhasebe
 * terimlerini taniyor.
 */

export const TURKCELL_MUHASEBE_BASE = 'https://bsservice.turkcellesirket.com';
export const TURKCELL_MUHASEBE_TEST_BASE = 'https://bsservicetest.isim360.com';
export const TURKCELL_TOKEN_URL = 'https://core.turkcellesirket.com/v1/token';
export const TURKCELL_TOKEN_TEST_URL = 'https://coretest.isim360.com/v1/token';

const PAGE_SIZE = 100;
const MAX_PAGES = 500;
const MAX_ROWS = 200_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MIN_REQUEST_INTERVAL_MS = 200;

/** Fatura yonu: gelen (alis) veya giden (satis). */
export type InvoiceDirection = 'gelen' | 'giden';

/**
 * Fatura listesi yollari — OpenAPI TANIMINDAN OKUNDU, artik tahmin degil.
 *
 * Ilk surumde bunlar dokuman menu etiketlerinden turetilmisti ve UCU DE
 * YANLISTI: gercegi `/v1/invoice/sendlist` ve `/v1/invoice/receivelist`,
 * turetilmis hali ise `.../sendinvoicelist` idi. Savunmaci tasarim hatayi
 * yakalardi (hicbir aday tutmayinca denenen yollari bildiriyordu) ama dogru
 * yolu vermezdi. Eski turetilmis adlar ikinci aday olarak birakildi: farkli
 * bir surumde gecerli olabilir ve denemenin maliyeti bir 404'tur.
 */
export const INVOICE_PATH_CANDIDATES: Record<InvoiceDirection, readonly string[]> = {
  gelen: ['/v1/invoice/receivelist', '/v1/invoice/receiveinvoicelist'],
  giden: ['/v1/invoice/sendlist', '/v1/invoice/sendinvoicelist']
};

/** Fis hareketleri (yevmiye) ucu — ayni tanimdan okundu. */
export const LEDGER_ENTRY_PATH = '/v1/entry/list';

export interface TurkcellMuhasebeConfig {
  username: string;
  password: string;
  direction: InvoiceDirection;
  useTestEnvironment: boolean;
}

export class TurkcellMuhasebeError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'TurkcellMuhasebeError';
    this.code = code;
    this.status = status;
  }
}

function boundedText(value: unknown, field: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength || /[\r\n\0]/.test(text)) {
    throw new TurkcellMuhasebeError('TURKCELL_CONFIG_INVALID', `${field} alanı geçersiz.`, 400);
  }
  return text;
}

export function parseTurkcellMuhasebeConfig(value: unknown): TurkcellMuhasebeConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TurkcellMuhasebeError('TURKCELL_CONFIG_INVALID', 'Turkcell e-Şirket yapılandırması geçersiz.', 400);
  }
  const input = value as Record<string, unknown>;
  const direction = input.direction === 'gelen' ? 'gelen' : 'giden';
  return {
    username: boundedText(input.username, 'Kullanıcı adı', 256),
    password: boundedText(input.password, 'Parola', 512),
    direction,
    useTestEnvironment: input.useTestEnvironment === true
  };
}

export function turkcellBaseUrl(useTest: boolean): string {
  return useTest ? TURKCELL_MUHASEBE_TEST_BASE : TURKCELL_MUHASEBE_BASE;
}

export function turkcellTokenUrl(useTest: boolean): string {
  return useTest ? TURKCELL_TOKEN_TEST_URL : TURKCELL_TOKEN_URL;
}

/**
 * Sayfa sorgusunu kurar. Parametre adlari DOGRULANMIS
 * (`pageIndex`, `pageSize`, `sortedColumn`, `filterQuery`, `isDesc`).
 *
 * `filterQuery` BILEREK BOS: soz dizimi dokumante degil ve yanlis bir filtre
 * sessizce bos sonuc dondururdu. Tarih siniri veri alindiktan sonra uygulanir.
 */
export function buildListQuery(pageIndex: number): string {
  const params = new URLSearchParams({
    pageIndex: String(pageIndex),
    pageSize: String(PAGE_SIZE),
    isDesc: 'false'
  });
  return params.toString();
}

/**
 * Sayfalama zarfi — DOGRULANDI (`/v1/currentaccount/list` yanit modeli):
 * `pageIndex`, `pageSize`, `totalCount`, `totalPages`, `hasNextPage`,
 * `hasPreviousPage`. Bu alanlar varsa sayfalama TAHMINLE degil, zarfla yapilir.
 */
export function hasMorePages(payload: unknown, currentPage: number): boolean | null {
  if (!payload || typeof payload !== 'object') return null;
  const envelope = payload as Record<string, unknown>;
  if (typeof envelope.hasNextPage === 'boolean') return envelope.hasNextPage;
  const totalPages = Number(envelope.totalPages);
  if (Number.isInteger(totalPages) && totalPages >= 0) return currentPage + 1 < totalPages;
  return null;
}

/** Yanit zarfindan satir dizisini cikarir; taninmazsa null doner. */
export function extractRows(payload: unknown): Array<Record<string, unknown>> | null {
  const visit = (node: unknown, depth: number): Array<Record<string, unknown>> | null => {
    if (depth > 4 || node === null || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      return node.length > 0 && typeof node[0] === 'object' && node[0] !== null
        ? node as Array<Record<string, unknown>>
        : null;
    }
    for (const value of Object.values(node as Record<string, unknown>)) {
      const found = visit(value, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(payload, 0);
}

export interface TurkcellDependencies {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function sanitizedError(status: number): TurkcellMuhasebeError {
  if (status === 401 || status === 403) {
    return new TurkcellMuhasebeError('TURKCELL_UNAUTHORIZED', 'Turkcell e-Şirket kimlik bilgileri kabul edilmedi. Kullanıcı adı, parola ve API yetkisini kontrol edin.', status);
  }
  if (status === 429) {
    return new TurkcellMuhasebeError('TURKCELL_RATE_LIMITED', 'Turkcell e-Şirket hız sınırı aşıldı. Bir süre sonra yeniden deneyin.', 429);
  }
  return new TurkcellMuhasebeError('TURKCELL_SOURCE_UNAVAILABLE', 'Turkcell e-Şirket muhasebe servisine ulaşılamadı.', 502);
}

export async function fetchTurkcellToken(
  config: TurkcellMuhasebeConfig,
  dependencies: TurkcellDependencies = {},
  signal?: AbortSignal
): Promise<string> {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const response = await fetchImpl(turkcellTokenUrl(config.useTestEnvironment), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ username: config.username, password: config.password }),
    signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw sanitizedError(response.status);
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  // Token alaninin adi dokumante degil; bilinen adlar taranir.
  for (const key of ['access_token', 'accessToken', 'token', 'Token']) {
    const value = payload?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  throw new TurkcellMuhasebeError(
    'TURKCELL_TOKEN_UNRECOGNISED',
    `Turkcell e-Şirket bir token döndürdü ancak alanı tanınamadı. Dönen alanlar: ${Object.keys(payload ?? {}).join(', ') || 'yok'}.`,
    502
  );
}

/**
 * Fatura yolunu cozer: adaylari sirayla dener, ILK 200 doneni kullanir.
 *
 * 404 alinan aday sessizce gecilir — yanlis yol zararsizdir, GET'tir. Ama
 * hicbiri tutmazsa hata verilir ve denenen yollar bildirilir; boylece dogru
 * yol dokumandan bulunup eklenebilir.
 */
export async function resolveInvoicePath(
  config: TurkcellMuhasebeConfig,
  token: string,
  dependencies: TurkcellDependencies = {},
  signal?: AbortSignal
): Promise<{ path: string; payload: unknown }> {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const base = turkcellBaseUrl(config.useTestEnvironment);
  const denenen: string[] = [];
  for (const candidate of INVOICE_PATH_CANDIDATES[config.direction]) {
    denenen.push(candidate);
    const response = await fetchImpl(`${base}${candidate}?${buildListQuery(0)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (response.status === 404) continue;
    if (!response.ok) throw sanitizedError(response.status);
    return { path: candidate, payload: await response.json().catch(() => null) };
  }
  throw new TurkcellMuhasebeError(
    'TURKCELL_PATH_UNRESOLVED',
    `Turkcell e-Şirket fatura listesi yolu bulunamadı. Denenen yollar: ${denenen.join(', ')}. Resmî API dokümanındaki tam yolu doğrulayıp ekleyin.`,
    502
  );
}

export async function fetchTurkcellInvoicesAsCsv(
  rawConfig: unknown,
  dependencies: TurkcellDependencies = {},
  signal?: AbortSignal
): Promise<NormalizedTabularData> {
  const config = parseTurkcellMuhasebeConfig(rawConfig);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const now = dependencies.now ?? Date.now;

  const token = await fetchTurkcellToken(config, dependencies, signal);
  const { path, payload: ilkSayfa } = await resolveInvoicePath(config, token, dependencies, signal);

  const rows: Array<Record<string, unknown>> = [];
  const warnings: string[] = [`Fatura listesi yolu: ${path} (adaylar arasından çözüldü).`];

  const ilk = extractRows(ilkSayfa);
  if (!ilk) {
    throw new TurkcellMuhasebeError(
      'TURKCELL_RESPONSE_UNRECOGNISED',
      `Turkcell e-Şirket yanıt verdi ancak satır dizisi tanınamadı. Kök alanlar: ${Object.keys((ilkSayfa ?? {}) as Record<string, unknown>).join(', ') || 'yok'}.`,
      502
    );
  }
  rows.push(...ilk);

  const base = turkcellBaseUrl(config.useTestEnvironment);
  let lastRequestAt = now();
  for (let page = 1; page < MAX_PAGES; page += 1) {
    if (signal?.aborted) throw new TurkcellMuhasebeError('TURKCELL_CANCELLED', 'Turkcell e-Şirket veri yenileme işlemi durduruldu.', 503);
    if (ilk.length < PAGE_SIZE && page === 1) break;
    const wait = MIN_REQUEST_INTERVAL_MS - (now() - lastRequestAt);
    if (wait > 0) await sleep(wait);
    lastRequestAt = now();

    const response = await fetchImpl(`${base}${path}?${buildListQuery(page)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    if (!response.ok) throw sanitizedError(response.status);
    const govde = await response.json().catch(() => null);
    const sayfa = extractRows(govde);
    if (!sayfa || sayfa.length === 0) break;
    rows.push(...sayfa);
    // Zarf "sayfa var mi" diyorsa ona uy; sayfa dolulugu tahmininden guvenilir.
    const devam = hasMorePages(govde, page);
    if (devam === false) break;
    if (rows.length > MAX_ROWS) {
      throw new TurkcellMuhasebeError(
        'TURKCELL_TOO_MANY_ROWS',
        `Turkcell e-Şirket aktarımı en fazla ${MAX_ROWS.toLocaleString('tr-TR')} satır taşıyabilir.`,
        413
      );
    }
    if (sayfa.length < PAGE_SIZE) break;
  }

  if (rows.length === 0) {
    throw new TurkcellMuhasebeError('TURKCELL_EMPTY', 'Turkcell e-Şirket hesabında fatura bulunamadı.', 404);
  }

  const normalized = recordsToCsv(rows, { maxRows: MAX_ROWS, maxColumns: 100 });
  return { ...normalized, warnings: [...normalized.warnings, ...warnings] };
}
