/**
 * Ağır analiz sonuçları için küçük, süreç içi LRU önbellek.
 *
 * Neden: gösterge paneli açıldığında veri profili, ML içgörüleri, veri seti
 * özeti, NLP kümeleri ve alan analizi baştan hesaplanıyordu. Veri seti
 * değişmediği sürece bu hesabın sonucu **birebir aynı**; kullanıcı sekmeler
 * arasında gezindikçe aynı saniyeler tekrar tekrar harcanıyordu.
 *
 * Doğruluk sözleşmesi: anahtar, sonucu belirleyen **tüm** girdileri içermelidir
 * (veri içeriğinin özeti, organizasyon, veri seti türü...). Girdilerden biri
 * anahtarın dışında kalırsa önbellek bayat/yanlış sonuç döndürür — bu yüzden
 * anahtar üretimi çağıran tarafta değil, `analysisCacheKey` içinde toplanır.
 *
 * Kiracı yalıtımı: anahtar her zaman organizasyon kimliğiyle başlar; iki
 * organizasyon aynı içeriği yüklese bile kayıtları ayrı kalır.
 */

import { createHash } from 'node:crypto';

const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Süreçte açılmış tüm önbellekler. Kullanıcı bir dosyayı sildiğinde o
 * organizasyona ait hesaplanmış çıktıların bellekte durmaya devam etmemesi
 * için tek noktadan temizlenirler.
 */
const liveCaches = new Set<{ invalidateOrganization(organizationId: string): void }>();

/** Bir organizasyonun tüm önbelleğe alınmış analiz çıktılarını düşürür. */
export function invalidateOrganizationCaches(organizationId: string): void {
  for (const cache of liveCaches) cache.invalidateOrganization(organizationId);
}

export class AnalysisCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  constructor(
    private readonly maxEntries: number = DEFAULT_MAX_ENTRIES,
    private readonly ttlMs: number = DEFAULT_TTL_MS
  ) {
    liveCaches.add(this);
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    // LRU: en son kullanılanı sona taşı.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  /** Bir organizasyona ait tüm kayıtları düşürür (veri yüklendi/silindi). */
  invalidateOrganization(organizationId: string): void {
    const prefix = `${organizationId}${KEY_SEPARATOR}`;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Anahtar parçalarını ayıran kontrol karakteri: hiçbir kimlik/başlık içeremez. */
const KEY_SEPARATOR = '\u0000';

/**
 * İçerik özeti + sonucu etkileyen diğer tüm girdilerden anahtar üretir.
 * Parçalar NUL karakteriyle ayrılır; hiçbir kimlik veya başlık bu karakteri
 * içeremeyeceği için iki farklı parça birleşimi aynı anahtarı üretemez.
 */
export function analysisCacheKey(
  organizationId: string,
  content: string,
  ...parts: Array<string | number | null | undefined>
): string {
  const digest = createHash('sha1').update(content).digest('hex');
  return [organizationId, digest, ...parts.map((part) => String(part ?? ''))].join(KEY_SEPARATOR);
}
