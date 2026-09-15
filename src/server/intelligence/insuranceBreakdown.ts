/**
 * SIGORTA KIRILIM MOTORU — brans, kanal, acente ve bolge bazinda KPI.
 *
 * ── NEDEN BU DOSYA VAR ──────────────────────────────────────────────────────
 *
 * Portfoy geneli bir hasar/prim orani tek basina KARAR URETMEZ. Aktueryanin ve
 * teknik ekibin ilk sorusu "hangi BRANSTA kotu?" olur: %85 genel oran, kaskoda
 * %60 ve trafikte %140 demek olabilir; genel sayi ikisini de gizler.
 *
 * `codeLists.ts` icindeki normalizasyon burada KULLANILIR. Ham metne gore
 * gruplamak, "Kasko" / "KASKO" / "Oto Kasko" satirlarini uc ayri brans yapar ve
 * her biri icin AYRI, yanlis oran uretir.
 *
 * ── KUCUK ORNEKLEM UYARISI ──────────────────────────────────────────────────
 *
 * Tek policeli bir bransin hasar/prim orani istatistiksel olarak anlamsizdir
 * ama sayisal olarak carpicidir (%0 veya %900). Bu yuzden her dilim
 * `reliability` tasir ve esigin altindaki dilimler ACIKCA isaretlenir —
 * gizlenmez, cunku kullanicinin o bransin varligini gormesi gerekir.
 */

import type { SemanticColumnMapping } from './types';
import { semanticColumnIndex } from './semanticMapper';
import { parseAmount, computeInsuranceKpis } from './insuranceKpi';
import {
  CLOSED_CLAIM_STATUSES,
  normalizeBranch,
  normalizeChannel,
  normalizeClaimStatus,
  type CanonicalClaimStatus
} from '../insurance/codeLists';

/** Kirilim boyutu. */
export type InsuranceBreakdownDimension = 'branch' | 'channel' | 'agency' | 'region';

export interface InsuranceBreakdownSlice {
  /** Kanonik kod (brans/kanal) veya ham deger (acente/bolge). */
  key: string;
  label: string;
  /** Kod listesinde bulunamayan degerler; sessizce baska gruba KATILMAZ. */
  unmapped: boolean;
  writtenPremium: number | null;
  paidClaims: number | null;
  outstandingReserve: number | null;
  incurredClaims: number | null;
  policyCount: number;
  claimCount: number;
  /** Gerceklesmis hasar ÷ yazilan prim. Prim sifirsa `null`. */
  lossRatio: number | null;
  denominator?: 'written_premium';
  /** Hasar adedi ÷ police adedi. Police sifirsa `null`. */
  claimFrequency: number | null;
  /** Bu dilimin portfoy primi icindeki payi. */
  premiumShare: number | null;
  rowCount: number;
  /**
   * Oranlarin yorumlanabilirligi.
   *
   * `reliable`      Yeterli police sayisi var.
   * `low_sample`    Police sayisi esigin altinda; oran carpici ama anlamsiz
   *                 olabilir. Deger yine de dondurulur, GIZLENMEZ.
   */
  reliability: 'reliable' | 'low_sample';
}

export interface InsuranceBreakdownResult {
  dimension: InsuranceBreakdownDimension;
  /** Boyut kolonu eslenmediyse `false`; `slices` bos doner. */
  available: boolean;
  unavailableReason?: string;
  /** Prim buyuklugune gore azalan sirada. */
  slices: InsuranceBreakdownSlice[];
  /** Oranlarin guvenilir sayilmasi icin gereken en az police sayisi. */
  minimumPolicyCount: number;
}

/**
 * Kucuk orneklem esigi.
 *
 * 5 police, istatistiksel bir esik DEGILDIR; "tek bir hasar orani ikiye
 * katlayamaz" diyebilmek icin secilmis pratik bir alt sinirdir. Aktueryal
 * guven araligi hesabi ayri bir istir ve burada TAHMIN EDILMEZ.
 */
const MIN_POLICY_COUNT = 5;

interface SatirBilgisi {
  key: string;
  label: string;
  unmapped: boolean;
  premium: number;
  paid: number;
  reserve: number;
  policyNumber: string;
  claimNumber: string;
}

function metin(row: string[], index: number | null): string {
  if (index === null || index < 0) return '';
  return String(row[index] ?? '').trim();
}

function tutar(row: string[], index: number | null): number {
  if (index === null || index < 0) return 0;
  return parseAmount(row[index] ?? '') ?? 0;
}

/**
 * Verilen boyutta KPI kirilimi uretir.
 *
 * `headers` ham baslik satiri, `rows` baslik olmadan veri satirlaridir.
 */
export function computeInsuranceBreakdown(
  headers: string[],
  rows: string[][],
  mapping: SemanticColumnMapping,
  dimension: InsuranceBreakdownDimension
): InsuranceBreakdownResult {
  const idx = (key: string): number | null => {
    const konum = semanticColumnIndex(mapping, key, headers);
    return konum < 0 ? null : konum;
  };

  const boyutAlani: Record<InsuranceBreakdownDimension, string> = {
    branch: 'line_of_business',
    channel: 'distribution_channel',
    agency: 'agency_code',
    region: 'region'
  };
  const boyutIndex = idx(boyutAlani[dimension]);
  const primIndex = idx('gross_premium');

  if (boyutIndex === null) {
    return {
      dimension,
      available: false,
      unavailableReason: `Kırılım kolonu eşlenmedi: ${boyutAlani[dimension]}`,
      slices: [],
      minimumPolicyCount: MIN_POLICY_COUNT
    };
  }

  const paidIndex = idx('claim_paid');
  const reserveIndex = idx('outstanding_reserve');
  const policyIndex = idx('policy_number');
  const claimIndex = idx('claim_number');

  const satirlar: SatirBilgisi[] = rows.map((row) => {
    const ham = metin(row, boyutIndex);
    let key: string;
    let label: string;
    let unmapped: boolean;

    if (dimension === 'branch') {
      const cozum = normalizeBranch(ham);
      key = cozum.code ?? `__unmapped__${ham || 'bos'}`;
      label = cozum.label;
      unmapped = cozum.unmapped;
    } else if (dimension === 'channel') {
      const cozum = normalizeChannel(ham);
      key = cozum.channel;
      label = ham || 'Belirtilmemiş';
      unmapped = cozum.channel === 'other';
    } else {
      // Acente kodu ve bolge kanonik bir listeye baglanmaz; ham deger kimliktir.
      key = ham || '__bos__';
      label = ham || 'Belirtilmemiş';
      unmapped = !ham;
    }

    return {
      key,
      label,
      unmapped,
      premium: tutar(row, primIndex),
      paid: tutar(row, paidIndex),
      reserve: tutar(row, reserveIndex),
      policyNumber: metin(row, policyIndex),
      claimNumber: metin(row, claimIndex)
    };
  });

  const gruplar = new Map<
    string,
    {
      label: string;
      unmapped: boolean;
      premium: number;
      paid: number;
      reserve: number;
      policies: Set<string>;
      claims: Set<string>;
      rowCount: number;
      rows: string[][];
    }
  >();

  for (const [index, satir] of satirlar.entries()) {
    let grup = gruplar.get(satir.key);
    if (!grup) {
      grup = {
        label: satir.label,
        unmapped: satir.unmapped,
        premium: 0,
        paid: 0,
        reserve: 0,
        policies: new Set(),
        claims: new Set(),
        rowCount: 0,
        rows: []
      };
      gruplar.set(satir.key, grup);
    }
    grup.premium += satir.premium;
    grup.paid += satir.paid;
    grup.reserve += satir.reserve;
    // Police/hasar SAYISI benzersizdir: zeyil satirlari ayri police sayilmaz.
    if (satir.policyNumber) grup.policies.add(satir.policyNumber);
    if (satir.claimNumber) grup.claims.add(satir.claimNumber);
    grup.rowCount += 1;
    grup.rows.push(rows[index]);
  }

  const policyGroups = new Map<string, Set<string>>();
  for (const row of satirlar) if (row.policyNumber) {
    const groups = policyGroups.get(row.policyNumber) ?? new Set<string>();
    groups.add(row.key); policyGroups.set(row.policyNumber, groups);
  }
  if ([...policyGroups.values()].some(groups => groups.size > 1)) return { dimension, available: false, slices: [], minimumPolicyCount: MIN_POLICY_COUNT, unavailableReason: 'Aynı poliçe birden fazla kırılıma bağlı; prim dağıtım kuralı olmadan toplamlar üretilemez.' };
  const groupKpis = new Map([...gruplar].map(([key, group]) => [key, computeInsuranceKpis(headers, group.rows, mapping)]));
  const metric = (key: string, id: string) => groupKpis.get(key)?.find(kpi => kpi.id === id)?.value ?? null;
  const primler = [...gruplar.keys()].map(key => metric(key, 'WRITTEN_PREMIUM'));
  const toplamPrim = primler.some(value => value === null) ? null : primler.reduce<number>((sum, value) => sum + value!, 0);

  const slices: InsuranceBreakdownSlice[] = [...gruplar.entries()].map(([key, grup]) => {
    const incurred = metric(key, 'INCURRED_CLAIMS');
    const premium = metric(key, 'WRITTEN_PREMIUM');
    const policyCount = grup.policies.size;
    const claimCount = grup.claims.size;
    return {
      key,
      label: grup.label,
      unmapped: grup.unmapped,
      writtenPremium: premium,
      paidClaims: metric(key, 'PAID_CLAIMS'),
      outstandingReserve: metric(key, 'OUTSTANDING_RESERVE'),
      incurredClaims: incurred,
      policyCount,
      claimCount,
      // Sifira bolme SESSIZCE Infinity uretmez.
      lossRatio: premium !== null && premium > 0 && incurred !== null ? incurred / premium : null,
      denominator: 'written_premium',
      claimFrequency: policyCount > 0 ? claimCount / policyCount : null,
      premiumShare: toplamPrim !== null && toplamPrim > 0 && premium !== null ? premium / toplamPrim : null,
      rowCount: grup.rowCount,
      reliability: policyCount >= MIN_POLICY_COUNT ? 'reliable' : 'low_sample'
    };
  });

  slices.sort((a, b) => (b.writtenPremium ?? -Infinity) - (a.writtenPremium ?? -Infinity) || a.label.localeCompare(b.label, 'tr'));

  return { dimension, available: true, slices, minimumPolicyCount: MIN_POLICY_COUNT };
}

export interface ClaimDurationResult {
  /** Ortalama gun; hesaplanamadiysa `null`. */
  averageDays: number | null;
  /** Medyan, aykiri uzun dosyalarin ortalamayi bozdugu durumlar icin. */
  medianDays: number | null;
  /** Hesaba giren KAPANMIS dosya sayisi. */
  closedClaimCount: number;
  /** Kapanis tarihi olmayan veya acik durumda olan dosya sayisi. */
  openClaimCount: number;
  unavailableReason?: string;
  /** Durum kolonu kullanildi mi, yoksa yalnizca tarih varligina mi bakildi? */
  statusAware: boolean;
}

/**
 * Hasar kapanis suresi — DURUM FARKINDA.
 *
 * `insuranceKpi.ts` icindeki basit surum yalnizca "kapanis tarihi dolu mu?"
 * diye bakar. Bu yeterli DEGILDIR:
 *
 *   - "Yeniden Acildi" durumundaki bir dosyanin eski kapanis tarihi hala
 *     dolu olabilir; onu kapanmis saymak sureyi yapay olarak KISALTIR.
 *   - Bazi sistemler acik dosyaya da beklenen kapanis tarihi yazar.
 *
 * Durum kolonu varsa kullanilir; yoksa tarih varligina duser ve bunu
 * `statusAware = false` ile RAPORLAR — sessizce zayif yontem kullanmaz.
 */
export function computeClaimDuration(
  headers: string[],
  rows: string[][],
  mapping: SemanticColumnMapping
): ClaimDurationResult {
  const idx = (key: string): number | null => {
    const konum = semanticColumnIndex(mapping, key, headers);
    return konum < 0 ? null : konum;
  };

  const ihbarIndex = idx('claim_notification_date');
  const kapanisIndex = idx('claim_close_date');
  const durumIndex = idx('claim_status');

  if (ihbarIndex === null || kapanisIndex === null) {
    return {
      averageDays: null,
      medianDays: null,
      closedClaimCount: 0,
      openClaimCount: 0,
      statusAware: durumIndex !== null,
      unavailableReason: `Gerekli alanlar eşlenmedi: ${[
        ihbarIndex === null ? 'claim_notification_date' : '',
        kapanisIndex === null ? 'claim_close_date' : ''
      ]
        .filter(Boolean)
        .join(', ')}`
    };
  }

  const sureler: number[] = [];
  let acik = 0;

  for (const row of rows) {
    const ihbarHam = metin(row, ihbarIndex);
    const kapanisHam = metin(row, kapanisIndex);
    if (!ihbarHam) continue;

    let kapanmis = Boolean(kapanisHam);
    let durum: CanonicalClaimStatus = 'unknown';
    if (durumIndex !== null) {
      durum = normalizeClaimStatus(metin(row, durumIndex)).status;
      // Durum biliniyorsa O belirler; tarih varligi tek basina yetmez.
      if (durum !== 'unknown') kapanmis = CLOSED_CLAIM_STATUSES.has(durum) && Boolean(kapanisHam);
    }

    if (!kapanmis) {
      // Yalnizca gercek bir hasar dosyasi "acik" sayilir; bos satir degil.
      if (kapanisHam || durum !== 'unknown') acik += 1;
      continue;
    }

    const ihbar = Date.parse(ihbarHam);
    const kapanis = Date.parse(kapanisHam);
    if (!Number.isFinite(ihbar) || !Number.isFinite(kapanis)) continue;
    // Negatif sure veri hatasidir; ortalamayi sessizce bozmamalidir.
    if (kapanis < ihbar) continue;
    sureler.push((kapanis - ihbar) / 86_400_000);
  }

  if (sureler.length === 0) {
    return {
      averageDays: null,
      medianDays: null,
      closedClaimCount: 0,
      openClaimCount: acik,
      statusAware: durumIndex !== null,
      unavailableReason: 'Kapanmış hasar dosyası bulunamadı.'
    };
  }

  const sirali = [...sureler].sort((a, b) => a - b);
  const orta = Math.floor(sirali.length / 2);
  const medyan = sirali.length % 2 === 0 ? (sirali[orta - 1] + sirali[orta]) / 2 : sirali[orta];

  return {
    averageDays: sureler.reduce((sum, value) => sum + value, 0) / sureler.length,
    medianDays: medyan,
    closedClaimCount: sureler.length,
    openClaimCount: acik,
    statusAware: durumIndex !== null
  };
}
