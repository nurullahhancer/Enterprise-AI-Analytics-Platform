import crypto from 'node:crypto';
import { database } from '../../lib/database';
import { databaseReady, resolveOrganizationScope } from '../../lib/db';
import { recordObservation } from '../../lib/metrics';
import { columnToNumbers, parseCsvShared } from '../ml/parser';

export interface DriftFeatureProfile {
  kind: 'numeric' | 'categorical';
  count: number;
  missingRatio: number;
  mean?: number;
  std?: number;
  quantiles?: number[];
  distribution?: Record<string, number>;
  /**
   * Kolondaki FARKLI değer sayısı. `distribution` yalnızca en sık
   * `CATEGORY_CAP` değeri tutar; bu alan olmadan dağılımın kırpılıp
   * kırpılmadığı anlaşılamaz, dolayısıyla karşılaştırmanın güvenilir olup
   * olmadığı da bilinemez. Eski profillerde bulunmayabilir.
   */
  distinctCount?: number;
}
export interface DriftProfile {
  version: 1;
  rowCount: number;
  features: Record<string, DriftFeatureProfile>;
  metadata?: Record<string, number | string | null>;
}
export interface DriftResult {
  status: 'baseline_created' | 'stable' | 'warning' | 'critical';
  score: number;
  comparedWith: string | null;
  warnings: string[];
  changes: Array<{ feature: string; kind: string; score: number; detail: string }>;
}

/** `distribution` içinde tutulan en fazla kategori sayısı. */
const CATEGORY_CAP = 20;

/**
 * Aynı dağılımdan çekilen iki örnek arasında BEKLENEN toplam değişim uzaklığı.
 *
 * İki örnek birebir aynı süreçten gelse bile oranları örnekleme gürültüsü
 * kadar ayrışır; bu taban çıkarılmadan sabit bir eşikle karşılaştırmak, hiçbir
 * şey değişmemişken drift raporlamak demektir. Her kategori için
 * E|p̂₁−p̂₂| ≈ √(2/π · p(1−p) · (1/n₁+1/n₂)) yaklaşımı kullanılır.
 *
 * Ölçüldü (aynı dağılımdan 25 çift örnek): kırpma YOKKEN kestirim gözlenen
 * değeri birebir tutuyor — 5 kategori/n=50: 0.1504 gözlenen, 0.1571 kestirim;
 * 20 kategori/n=200: 0.1752 / 0.1714; 10 kategori/n=1000: 0.0538 / 0.0535.
 */
function expectedNullVariation(
  distribution: Record<string, number>,
  leftCount: number,
  rightCount: number
): number {
  const pooled = 1 / Math.max(1, leftCount) + 1 / Math.max(1, rightCount);
  let sum = 0;
  for (const share of Object.values(distribution)) {
    sum += Math.sqrt((2 / Math.PI) * share * (1 - share) * pooled);
  }
  return sum / 2;
}

const quantile = (values: number[], p: number): number => {
  if (values.length === 0) return 0;
  const index = (values.length - 1) * p; const lower = Math.floor(index); const fraction = index - lower;
  return values[lower] + (values[Math.min(values.length - 1, lower + 1)] - values[lower]) * fraction;
};

export function buildDataDriftProfile(csv: string, metadata?: DriftProfile['metadata']): DriftProfile {
  const rows = parseCsvShared(csv); const headers = (rows[0] ?? []).slice(0, 60); const body = rows.slice(1, 5_001);
  const features: Record<string, DriftFeatureProfile> = {};
  headers.forEach((header, index) => {
    const raw = body.map((row) => String(row[index] ?? '').trim());
    const present = raw.filter(Boolean); const numbers = columnToNumbers(raw).filter((value): value is number => value !== null);
    if (present.length > 0 && numbers.length / present.length >= 0.7) {
      const sorted = [...numbers].sort((a, b) => a - b); const mean = numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
      const std = Math.sqrt(numbers.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, numbers.length));
      features[header] = { kind: 'numeric', count: numbers.length, missingRatio: 1 - present.length / Math.max(1, raw.length), mean, std,
        quantiles: [0.1, 0.25, 0.5, 0.75, 0.9].map((p) => quantile(sorted, p)) };
    } else {
      const counts = new Map<string, number>(); for (const value of present) counts.set(value.slice(0, 120), (counts.get(value.slice(0, 120)) ?? 0) + 1);
      const distribution = Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, CATEGORY_CAP).map(([key, count]) => [key, count / Math.max(1, present.length)]));
      features[header] = { kind: 'categorical', count: present.length, missingRatio: 1 - present.length / Math.max(1, raw.length), distribution, distinctCount: counts.size };
    }
  });
  return { version: 1, rowCount: rows.length > 0 ? rows.length - 1 : 0, features, metadata };
}

export function compareDriftProfiles(previous: DriftProfile, current: DriftProfile, comparedWith: string | null = null): DriftResult {
  const changes: DriftResult['changes'] = []; const warnings: string[] = [];
  const previousNames = new Set(Object.keys(previous.features)); const currentNames = new Set(Object.keys(current.features));

  // ── Karşılaştırılabilirlik koruması ──────────────────────────────────────
  // Drift yalnız AYNI mantıksal veri setinin sürümleri arasında anlamlıdır.
  // Alan (domain) farklıysa ya da şema benzerliği düşükse "kritik veri
  // bozulması" alarmı ÜRETİLMEZ; yeni dosya kendi baseline'ını oluşturur.
  const previousDomain = previous.metadata?.domain ?? null;
  const currentDomain = current.metadata?.domain ?? null;
  const previousType = previous.metadata?.primaryType ?? null;
  const currentType = current.metadata?.primaryType ?? null;
  const domainChanged = (previousDomain !== null && currentDomain !== null && previousDomain !== currentDomain)
    || (previousType !== null && currentType !== null && previousType !== currentType);
  const sharedNames = [...previousNames].filter((name) => currentNames.has(name));
  const unionSize = new Set([...previousNames, ...currentNames]).size;
  const schemaOverlap = unionSize === 0 ? 1 : sharedNames.length / unionSize;

  if (domainChanged || schemaOverlap < 0.5) {
    const reason = domainChanged
      ? `Farklı veri alanı (${String(previousDomain ?? previousType)} → ${String(currentDomain ?? currentType)});`
      : `Şema benzerliği %${Math.round(schemaOverlap * 100)} (eşleşen kolon: ${sharedNames.length}/${unionSize});`;
    return {
      status: 'baseline_created',
      score: 0,
      comparedWith,
      warnings: [`KARSILASTIRILAMAZ_VERI_SETI: ${reason} önceki snapshot ile değer dağılımı karşılaştırması yapılmadı; bu dosya yeni baseline olarak kaydedildi.`],
      changes: []
    };
  }

  const removed = [...previousNames].filter((name) => !currentNames.has(name)); const added = [...currentNames].filter((name) => !previousNames.has(name));
  if (removed.length || added.length) changes.push({ feature: 'schema', kind: 'schema', score: Math.min(3, (removed.length + added.length) / Math.max(1, previousNames.size) * 5), detail: `Eklenen: ${added.join(', ') || 'yok'}; kaldırılan: ${removed.join(', ') || 'yok'}` });
  for (const name of [...previousNames].filter((item) => currentNames.has(item))) {
    const left = previous.features[name]; const right = current.features[name];
    if (left.kind !== right.kind) { changes.push({ feature: name, kind: 'type', score: 3, detail: `${left.kind} → ${right.kind}` }); continue; }
    if (left.kind === 'numeric') {
      const scale = Math.max(Math.abs(left.std ?? 0), Math.abs(left.mean ?? 0) * 0.05, 1e-9);
      const meanShift = Math.abs((right.mean ?? 0) - (left.mean ?? 0)) / scale;
      const missingShift = Math.abs(right.missingRatio - left.missingRatio) * 5;
      const score = Math.max(meanShift, missingShift);
      if (score >= 0.5) changes.push({ feature: name, kind: 'numeric_distribution', score, detail: `Normalize ortalama kayması ${meanShift.toFixed(2)}σ; eksik oran farkı %${(Math.abs(right.missingRatio - left.missingRatio) * 100).toFixed(1)}` });
    } else {
      const missingScore = Math.abs(right.missingRatio - left.missingRatio) * 5;
      // `distribution` yalnız en sık CATEGORY_CAP değeri tutar. Farklı değer
      // sayısı bu sınırı aşıyorsa, hangi kategorilerin listeye gireceği
      // örnekten örneğe DEĞİŞİR; iki tarafın tuttuğu anahtar kümeleri farklı
      // olduğu için fark yapay olarak şişer.
      //
      // Ölçüldü (aynı dağılımdan iki örnek, hiçbir değişiklik yok):
      //   50 kategori / n=200  -> 20/20 uyarı, 7/20 "KRİTİK"
      //   50 kategori / n=1000 -> 20/20 uyarı
      //   20 kategori / n=200  -> kırpma yok, sorun yok
      // Yani ürün kodu, müşteri, şehir, SKU gibi çok değerli kolonlar HER
      // karşılaştırmada alarm veriyordu. Kırpılan kütleyi "diğer" kovasında
      // saklamak denendi ve ÇÖZMEDİ (gözlenen 0.37 → 0.37); sorun kaybolan
      // kütle değil, tutulan kümenin kendisinin rastgele değişmesi.
      // Kırpılmış dağılımdan drift iddia etmek yerine bunu söylüyoruz.
      const truncated = (left.distinctCount ?? Object.keys(left.distribution ?? {}).length) > CATEGORY_CAP
        || (right.distinctCount ?? Object.keys(right.distribution ?? {}).length) > CATEGORY_CAP;
      if (truncated) {
        if (missingScore >= 0.5) {
          changes.push({ feature: name, kind: 'categorical_missing', score: missingScore, detail: `Eksik oran farkı %${(Math.abs(right.missingRatio - left.missingRatio) * 100).toFixed(1)}` });
        }
        warnings.push(`DAGILIM_KARSILASTIRILMADI: '${name}' kolonunda farklı değer sayısı ${CATEGORY_CAP} sınırını aşıyor; kırpılmış dağılımdan güvenilir drift ölçülemediği için yalnız eksik veri oranı karşılaştırıldı.`);
        continue;
      }
      const keys = new Set([...Object.keys(left.distribution ?? {}), ...Object.keys(right.distribution ?? {})]);
      const variation = [...keys].reduce((sum, key) => sum + Math.abs((left.distribution?.[key] ?? 0) - (right.distribution?.[key] ?? 0)), 0) / 2;
      // Örnekleme gürültüsünün beklenen payı düşülür; kalan, gerçekten
      // açıklanması gereken değişimdir.
      const expectedNoise = expectedNullVariation(left.distribution ?? {}, left.count, right.count);
      const excessVariation = Math.max(0, variation - expectedNoise);
      const score = Math.max(excessVariation * 5, missingScore);
      if (score >= 0.5) changes.push({ feature: name, kind: 'categorical_distribution', score, detail: `Dağılım değişimi %${(variation * 100).toFixed(1)} (örnekleme gürültüsü payı %${(expectedNoise * 100).toFixed(1)} düşüldü)` });
    }
  }
  for (const key of new Set([...Object.keys(previous.metadata ?? {}), ...Object.keys(current.metadata ?? {})])) {
    const left = Number(previous.metadata?.[key]); const right = Number(current.metadata?.[key]);
    if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
    const relative = Math.abs(right - left) / Math.max(Math.abs(left), 1e-9);
    if (relative >= 0.2) changes.push({ feature: key, kind: 'model_metric', score: Math.min(3, relative * 2), detail: `${left.toFixed(3)} → ${right.toFixed(3)}` });
  }
  changes.sort((a, b) => b.score - a.score); const score = changes[0]?.score ?? 0;
  // Şema değişimi ile değer dağılımı drift'i AYRI raporlanır; "kritik veri
  // bozulması" yalnız değer dağılımı kanıtından gelir. Yalnız şema farkı
  // varsa durum en çok 'warning' olur.
  const valueDriftScore = changes
    .filter((change) => change.kind !== 'schema')
    .reduce((max, change) => Math.max(max, change.score), 0);
  const schemaOnlyShift = score >= 1 && valueDriftScore < 1;
  const status = valueDriftScore >= 2 ? 'critical' : score >= 1 ? 'warning' : 'stable';
  if (status !== 'stable') warnings.push(`${valueDriftScore >= 2 ? 'Kritik' : 'Belirgin'} drift algılandı; karar vermeden önce değişen kolonları ve veri üretim sürecini inceleyin.`);
  if (schemaOnlyShift) warnings.push('SCHEMA_DRIFT: Değişiklik şema düzeyinde; değer dağılımında kritik kayma ölçülmedi.');
  recordObservation('drift_score', score);
  return { status, score: Math.round(score * 1_000) / 1_000, comparedWith, warnings, changes: changes.slice(0, 20).map((item) => ({ ...item, score: Math.round(item.score * 1_000) / 1_000 })) };
}

export async function evaluateAndStoreDrift(scope: string, subjectKey: string, kind: 'data' | 'forecast' | 'classification' | 'ml', profile: DriftProfile): Promise<DriftResult> {
  await databaseReady; const organizationId = await resolveOrganizationScope(scope);
  return database.tenantTransaction(organizationId, async (transaction) => {
    const previous = await transaction.get<{ id: string; profile_json: string; created_at: string }>(
      `SELECT id, profile_json, created_at FROM drift_snapshots WHERE organization_id = ? AND subject_key = ? AND drift_kind = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      [organizationId, subjectKey, kind]);
    let result: DriftResult = { status: 'baseline_created', score: 0, comparedWith: null, warnings: [], changes: [] };
    if (previous) { try { result = compareDriftProfiles(JSON.parse(previous.profile_json), profile, previous.created_at); } catch { /* replace corrupt baseline */ } }
    await transaction.run(`INSERT INTO drift_snapshots (id, organization_id, subject_key, drift_kind, profile_json, result_json) VALUES (?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), organizationId, subjectKey.slice(0, 180), kind, JSON.stringify(profile), JSON.stringify(result)]);
    const stale = await transaction.all<{ id: string }>(`SELECT id FROM drift_snapshots WHERE organization_id = ? AND subject_key = ? AND drift_kind = ? ORDER BY created_at DESC, id DESC LIMIT 1000 OFFSET 30`, [organizationId, subjectKey, kind]);
    for (const row of stale) await transaction.run('DELETE FROM drift_snapshots WHERE id = ? AND organization_id = ?', [row.id, organizationId]);
    return result;
  });
}
