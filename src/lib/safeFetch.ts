import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224;
  }

  const normalized = address.toLowerCase().split('%')[0];
  return normalized === '::' || normalized === '::1' ||
    normalized.startsWith('fc') || normalized.startsWith('fd') ||
    normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
    normalized.startsWith('fea') || normalized.startsWith('feb') ||
    normalized.startsWith('::ffff:');
}

function allowedHosts(): Set<string> {
  return new Set(
    (process.env.REST_CONNECTOR_ALLOWED_HOSTS || '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * Konnektör kaydedilirken (henüz hiçbir ağ isteği atılmadan) erken geri
 * bildirim verir: URL biçimi, kimlik bilgisi ve **açıkça** özel/iç ağ hedefi
 * (localhost, 127.0.0.1, 169.254.x.x, 10.x.x.x, ::1 vb. literal adresler)
 * reddedilir. Kasıtlı olarak host izin listesini (REST_CONNECTOR_ALLOWED_HOSTS)
 * VE DNS çözümlemesini kontrol ETMEZ: allowlist ayrı, sonradan (dağıtım/ops
 * tarafından) güncellenebilecek bir ayardır — bir iş kullanıcısı konnektörü
 * ops allowlist'i güncellemeden önce ekleyebilmelidir. Gerçek veri çekme
 * anında `fetchPublicJson*` → `validateUrl` zaten allowlist'i VE DNS sonrası
 * adresi tam olarak kontrol eder (DNS rebinding'e karşı da); bu yüzden bu
 * hafif ön kontrolün gevşek olması güvenliği zayıflatmaz, sadece bariz
 * SSRF hedeflerini (kod incelemesinde/testte olduğu gibi) en erken anda
 * yakalar.
 */
export function assertNoObviousSsrfTarget(rawUrl: string): void {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Geçerli bir REST endpoint adresi girin.');
  }
  if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && url.protocol === 'http:')) {
    throw new Error('REST bağlantıları production ortamında HTTPS kullanmalıdır.');
  }
  if (url.username || url.password) throw new Error('URL içinde kullanıcı adı veya parola kullanılamaz.');

  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Özel ağ adreslerine bağlantı kurulamaz.');
  }
  if (net.isIP(host) && isPrivateAddress(host)) {
    throw new Error('Özel ağ adreslerine bağlantı kurulamaz.');
  }
}

async function validateUrl(rawUrl: string): Promise<{ url: URL; address: string; family: 4 | 6 }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Geçerli bir REST endpoint adresi girin.');
  }

  if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && url.protocol === 'http:')) {
    throw new Error('REST bağlantıları production ortamında HTTPS kullanmalıdır.');
  }
  if (url.username || url.password) throw new Error('URL içinde kullanıcı adı veya parola kullanılamaz.');

  const host = url.hostname.toLowerCase();
  const allowlist = allowedHosts();
  if (allowlist.size === 0 || !allowlist.has(host)) {
    throw new Error('Bu REST hostu sunucu izin listesinde değil.');
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Özel ağ adreslerine bağlantı kurulamaz.');
  }

  const addresses = await dns.lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error('REST hostu güvenli olmayan bir ağ adresine çözümleniyor.');
  }
  const selected = addresses[0];
  return { url, address: selected.address, family: selected.family as 4 | 6 };
}

export interface SafeRequestOptions {
  method?: 'GET' | 'POST';
  /**
   * Ek istek başlıkları (ör. Authorization). Değerler asla loglanmaz; hata
   * mesajlarına da taşınmaz.
   */
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
  signal?: AbortSignal;
}

export interface SafeJsonResponse {
  body: unknown;
  /** Yalnızca sayfalama için gereken güvenli başlık dışarı açılır. */
  headers: { link?: string };
}

export class SafeFetchHttpError extends Error {
  constructor(public readonly status: number, public readonly retryAfter?: string) {
    super(`REST servisi HTTP ${status} döndürdü.`);
    this.name = 'SafeFetchHttpError';
  }
}

const ALLOWED_METHODS = new Set(['GET', 'POST']);
const MAX_HEADER_COUNT = 20;
const MAX_HEADER_VALUE_LENGTH = 4_096;

/**
 * `fetchPublicJson`'ın kimlik doğrulamalı sürümü.
 *
 * SSRF korumalarının tamamı aynen korunur: host izin listesi, özel ağ
 * reddi, yönlendirme yasağı, boyut ve süre sınırları. Tek fark, isteğe
 * başlık/gövde eklenebilmesidir — bulut muhasebe API'leri kimlik doğrulaması
 * olmadan erişilemediği için bu yetenek zorunludur.
 */
export async function fetchPublicJsonWithOptions(rawUrl: string, options: SafeRequestOptions = {}): Promise<unknown> {
  return (await fetchPublicJsonResponseWithOptions(rawUrl, options)).body;
}

export async function fetchPublicJsonResponseWithOptions(
  rawUrl: string,
  options: SafeRequestOptions = {}
): Promise<SafeJsonResponse> {
  const method = options.method ?? 'GET';
  if (!ALLOWED_METHODS.has(method)) throw new Error('Yalnızca GET ve POST istekleri desteklenir.');

  const extraHeaders: Record<string, string> = {};
  const entries = Object.entries(options.headers || {});
  if (entries.length > MAX_HEADER_COUNT) throw new Error('Çok fazla istek başlığı tanımlandı.');
  for (const [name, value] of entries) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) throw new Error('Geçersiz istek başlığı adı.');
    // Başlık enjeksiyonuna karşı: satır sonu içeren değer kabul edilmez.
    if (typeof value !== 'string' || /[\r\n\0]/.test(value) || value.length > MAX_HEADER_VALUE_LENGTH) {
      throw new Error('Geçersiz istek başlığı değeri.');
    }
    extraHeaders[name] = value;
  }

  return requestJson(rawUrl, {
    method,
    headers: extraHeaders,
    body: options.body,
    contentType: options.contentType,
    signal: options.signal
  });
}

export async function fetchPublicJson(rawUrl: string, signal?: AbortSignal): Promise<unknown> {
  return (await requestJson(rawUrl, { method: 'GET', headers: {}, signal })).body;
}

interface InternalRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  contentType?: string;
  signal?: AbortSignal;
}

async function requestJson(rawUrl: string, options: InternalRequest): Promise<SafeJsonResponse> {
  const { url, address, family } = await validateUrl(rawUrl);
  const transport = url.protocol === 'https:' ? https : http;

  const result = await new Promise<{ text: string; link?: string }>((resolve, reject) => {
    const request = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: options.method,
      headers: {
        Accept: 'application/json',
        ...options.headers,
        ...(options.body !== undefined
          ? {
              'Content-Type': options.contentType || 'application/json',
              'Content-Length': String(Buffer.byteLength(options.body))
            }
          : {})
      },
      signal: options.signal,
      servername: net.isIP(url.hostname) ? undefined : url.hostname,
      // Node lookup callback'i dizi formatinda adres bekler: (err, [{address,
    // family}], ...). Eskiden (err, address, family) donduruluyordu; Node bu
    // bicimi "undefined address" olarak cozuyor ve her istek
    // "Invalid IP address: undefined" hatasiyla dusüyordu — gercek bir REST
    // konnektörü izin listesinde olsa bile tek bir veri cekilemiyordu.
      lookup: (_hostname, _options, callback) => callback(null, [{ address, family }])
    }, (response) => {
      const remoteAddress = response.socket.remoteAddress || '';
      if (!remoteAddress || isPrivateAddress(remoteAddress)) {
        response.destroy();
        return reject(new Error('REST bağlantısı güvenli olmayan bir ağ adresine yönlendi.'));
      }
      if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) {
        response.resume();
        return reject(new Error('REST yönlendirmeleri güvenlik nedeniyle desteklenmiyor.'));
      }
      if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
        const status = response.statusCode ?? 500;
        const retryAfter = typeof response.headers['retry-after'] === 'string' ? response.headers['retry-after'] : undefined;
        response.resume();
        return reject(new SafeFetchHttpError(status, retryAfter));
      }

      const contentType = String(response.headers['content-type'] || '');
      if (!contentType.toLowerCase().includes('json')) {
        response.resume();
        return reject(new Error('REST servisi JSON döndürmedi.'));
      }
      const advertisedLength = Number(response.headers['content-length'] || 0);
      if (advertisedLength > MAX_RESPONSE_BYTES) {
        response.destroy();
        return reject(new Error('REST yanıtı izin verilen boyutu aşıyor.'));
      }

      const chunks: Buffer[] = [];
      let received = 0;
      response.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        received += buffer.length;
        if (received > MAX_RESPONSE_BYTES) {
          response.destroy(new Error('REST yanıtı izin verilen boyutu aşıyor.'));
          return;
        }
        chunks.push(buffer);
      });
      response.on('end', () => resolve({
        text: Buffer.concat(chunks).toString('utf8'),
        ...(typeof response.headers.link === 'string' ? { link: response.headers.link } : {})
      }));
      response.on('error', reject);
    });

    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error('REST isteği zaman aşımına uğradı.')));
    request.on('error', reject);
    request.end(options.body !== undefined ? options.body : undefined);
  });

  try {
    return { body: JSON.parse(result.text), headers: { ...(result.link ? { link: result.link } : {}) } };
  } catch {
    throw new Error('REST servisi geçersiz JSON döndürdü.');
  }
}
