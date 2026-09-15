/**
 * SIGORTA ICGORU BIRLESTIRICISI.
 *
 * ── NEDEN BU DOSYA VAR ──────────────────────────────────────────────────────
 *
 * P3'te KPI kayit defteri, kod listeleri ve kirilim motoru kuruldu; ancak
 * hicbiri URUN YOLUNA baglanmamisti — yalnizca testler cagiriyordu. Bir veri
 * seti yuklendiginde kullanici bunlarin hicbirini gormuyordu.
 *
 * Bu modul, sigorta olarak siniflanan bir veri seti icin uretilecek TUM
 * sigorta ciktilarini tek noktada toplar ve `analyzeDatasetIntelligence`
 * tarafindan cagrilir.
 *
 * ── SURUM DAMGASI ───────────────────────────────────────────────────────────
 *
 * Cikti, uretildigi KPI/kod listesi/kanonik model surumlerini tasir. Formul
 * veya kod listesi degistiginde kayitli eski sonucun YENI formulle uretilmis
 * gibi gorunmesini engeller; yeniden hesaplama bu damgayla tetiklenir.
 */

import type { SemanticColumnMapping } from './types';
import {
  INSURANCE_KPI_REGISTRY_VERSION,
  computeInsuranceKpis,
  type InsuranceKpiResult
} from './insuranceKpi';
import {
  computeInsuranceBreakdown,
  computeClaimDuration,
  type ClaimDurationResult,
  type InsuranceBreakdownDimension,
  type InsuranceBreakdownResult
} from './insuranceBreakdown';
import { INSURANCE_CODE_LIST_VERSION } from '../insurance/codeLists';
import { INSURANCE_CANONICAL_MODEL_VERSION } from '../insurance/canonicalModel';

export interface InsuranceInsights {
  kpiRegistryVersion: number;
  codeListVersion: number;
  canonicalModelVersion: number;
  kpis: InsuranceKpiResult[];
  /**
   * Kullanilamayan kirilimlar da DONER (`available: false`), cunku kullanicinin
   * "brans kirilimi neden yok?" sorusunun cevabini gormesi gerekir.
   */
  breakdowns: InsuranceBreakdownResult[];
  claimDuration: ClaimDurationResult;
}

/** Uretilen kirilim boyutlari; aktueryal onceligi yansitan sirada. */
const BREAKDOWN_DIMENSIONS: InsuranceBreakdownDimension[] = ['branch', 'channel', 'agency', 'region'];

export function computeInsuranceInsights(
  headers: string[],
  rows: string[][],
  mapping: SemanticColumnMapping
): InsuranceInsights {
  return {
    kpiRegistryVersion: INSURANCE_KPI_REGISTRY_VERSION,
    codeListVersion: INSURANCE_CODE_LIST_VERSION,
    canonicalModelVersion: INSURANCE_CANONICAL_MODEL_VERSION,
    kpis: computeInsuranceKpis(headers, rows, mapping),
    breakdowns: BREAKDOWN_DIMENSIONS.map((dimension) =>
      computeInsuranceBreakdown(headers, rows, mapping, dimension)
    ),
    claimDuration: computeClaimDuration(headers, rows, mapping)
  };
}
