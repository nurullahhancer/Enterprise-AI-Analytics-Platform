/**
 * AI VERI CIKIS POLITIKASI (YAPILACAK P5).
 *
 * ── NEDEN MEVCUT REDAKSIYON YETMIYORDU ──────────────────────────────────────
 *
 * `piiRedaction.ts` kolon BASLIGINA ve deger IMZASINA bakar. Bu, e-posta ve
 * telefon icin calisir ama sigorta verisinin ozel nitelikli kisimlarini
 * KACIRIR:
 *
 *   - `plaka`   → basligi desende yok, degeri de bilinen bir imzaya uymaz
 *   - `sasi no` → ayni
 *   - `bedeni hasar` / `saglik bilgisi` → serbest metin, imzasi yok
 *   - `lehtar`  → kisi adi ama "ad/soyad" kalibina uymaz
 *   - `tibbi islem kodu` → sayisal, masum gorunur
 *
 * Oysa semantik kayit defteri bu alanlari ZATEN `pii` / `sensitive` olarak
 * isaretliyor. Eksik olan, o sinflandirmanin cikis sinirinda KULLANILMASIYDI.
 *
 * Bu modul iki kanidi BIRLESTIRIR: semantik sinif (guclu, alan bilgisine
 * dayali) + desen/imza (semantik esleme yapilamamis kolonlar icin emniyet agi).
 *
 * ── IKI HASSASIYET SINIFI AYRI DAVRANIR ─────────────────────────────────────
 *
 * `pii`        Kisisel veri. ORNEK DEGERLER cikmaz; kolonun VARLIGI ve
 *              istatistikleri (tip, null orani, benzersiz sayisi) cikar —
 *              bunlar analiz icin gerekli ve kisiyi tanimlamaz.
 *
 * `sensitive`  Ozel nitelikli veri (saglik, bedeni hasar, tibbi islem).
 *              KVKK bunu ayri bir rejime tabi tutar. Burada kolonun ADI BILE
 *              cikmaz: "bedeni_hasar_aciklamasi" adli bir kolonun varligi
 *              tek basina saglik verisi isler. Kolon tamamen ELENIR.
 *
 * ── KURUMSAL PROFILDE DISARI CIKIS VARSAYILAN KAPALI ────────────────────────
 *
 * Kurumsal kurulumda musteri verisi harici bir LLM saglayicisina VARSAYILAN
 * OLARAK gitmez. Acmak icin `ALLOW_EXTERNAL_LLM=true` bilincli olarak
 * verilmelidir. Sessiz varsayilan, "kurumsal moda aldik" diyen bir kurulumun
 * verisini yurt disina tasirdi.
 */

import { isEnterpriseProfile } from '../../lib/deploymentProfile';
import type { SemanticColumnMapping } from '../intelligence/types';
import { isSensitiveColumn, type RedactableColumn } from './piiRedaction';

/** Kolonun cikis sinirindaki muamelesi. */
export type EgressDecision =
  /** Ornek degerler dahil serbestce cikabilir. */
  | 'allow'
  /** Kolon tanimlanir ama ORNEK DEGERLERI cikmaz. */
  | 'redact_values'
  /** Kolon tamamen elenir; ADI BILE cikmaz. */
  | 'block_column';

export interface ColumnEgressRule {
  column: string;
  decision: EgressDecision;
  /** Karar neden verildi; log ve denetim icin. */
  reason: string;
}

/** Semantik alan anahtarindan hassasiyet sinifina harita. */
function semantikHassasiyet(mapping: SemanticColumnMapping | null | undefined): Map<string, string> {
  const harita = new Map<string, string>();
  if (!mapping) return harita;
  for (const alan of mapping.fields ?? []) {
    // Yalnizca GERCEKTEN eslenmis kolonlar sayilir; aday olan ama secilmeyen
    // bir eslesme uzerinden kolon engellemek, ilgisiz kolonlari susturur.
    if (alan.status !== 'mapped' || !alan.column) continue;
    if (alan.sensitivity && alan.sensitivity !== 'none') {
      harita.set(alan.column, alan.sensitivity);
    }
  }
  return harita;
}

/**
 * Her kolon icin cikis karari uretir.
 *
 * `mapping` verilmezse yalnizca desen/imza emniyet agi calisir — semantik
 * sinif bilinmedigi icin ozel nitelikli veri YAKALANAMAYABILIR. Cagiran taraf
 * eslemeyi mumkun oldugunca gecmelidir.
 */
export function classifyColumnsForEgress(
  columns: RedactableColumn[],
  mapping?: SemanticColumnMapping | null
): ColumnEgressRule[] {
  const hassasiyet = semantikHassasiyet(mapping);

  return columns.map((column) => {
    const semantik = hassasiyet.get(column.name);

    if (semantik === 'sensitive') {
      return {
        column: column.name,
        decision: 'block_column',
        reason: 'Özel nitelikli veri (sağlık/bedeni hasar); kolon adı dahi dışarı çıkmaz.'
      };
    }
    if (semantik === 'pii') {
      return {
        column: column.name,
        decision: 'redact_values',
        reason: 'Semantik sınıf: kişisel veri. Örnek değerler çıkmaz.'
      };
    }

    // Emniyet agi: semantik esleme yoksa ya da alan sinifsizsa desen/imza.
    if (isSensitiveColumn(column)) {
      return {
        column: column.name,
        decision: 'redact_values',
        reason: 'Başlık deseni veya değer imzası kişisel veri gösteriyor.'
      };
    }

    return { column: column.name, decision: 'allow', reason: 'Hassas sınıf tespit edilmedi.' };
  });
}

export interface EgressFilterResult<T> {
  /** Saglayiciya gonderilebilecek kolonlar. */
  columns: T[];
  /** Ornek degerleri kaldirilan kolon adlari. */
  redactedColumns: string[];
  /** Tamamen elenen kolon adlari. */
  blockedColumns: string[];
}

/**
 * Kolon listesini politikaya gore suzer.
 *
 * `stripValues` cagirana birakilir cunku her cagri yerinde ornek degerlerin
 * durdugu alan farklidir (`topValues`, `sampleValues`, ...).
 */
export function applyEgressPolicy<T extends RedactableColumn>(
  columns: T[],
  mapping: SemanticColumnMapping | null | undefined,
  stripValues: (column: T) => T
): EgressFilterResult<T> {
  const kurallar = new Map(
    classifyColumnsForEgress(columns, mapping).map((kural) => [kural.column, kural])
  );

  const cikan: T[] = [];
  const redacted: string[] = [];
  const blocked: string[] = [];

  for (const column of columns) {
    const kural = kurallar.get(column.name);
    if (kural?.decision === 'block_column') {
      blocked.push(column.name);
      continue;
    }
    if (kural?.decision === 'redact_values') {
      redacted.push(column.name);
      cikan.push(stripValues(column));
      continue;
    }
    cikan.push(column);
  }

  return { columns: cikan, redactedColumns: redacted, blockedColumns: blocked };
}

/**
 * Harici LLM saglayicisina veri gonderilmesine izin var mi?
 *
 * Kurumsal profilde varsayilan HAYIR. `ALLOW_EXTERNAL_LLM=true` bilincli
 * olarak verilirse acilir. SaaS profilinde urunun kendisi bu temele
 * dayandigi icin aciktir.
 */
export function isExternalLlmAllowed(): boolean {
  if (!isEnterpriseProfile()) return true;
  return (process.env.ALLOW_EXTERNAL_LLM ?? '').trim().toLowerCase() === 'true';
}

/** Izin yoksa kullaniciya donecek acik gerekce. */
export const EXTERNAL_LLM_BLOCKED_MESSAGE =
  'Kurumsal profilde harici yapay zekâ sağlayıcısına veri gönderimi kapalıdır. ' +
  'Açmak için ALLOW_EXTERNAL_LLM=true ayarlanmalıdır.';

export interface CatalogEgressResult<TColumn> {
  columns: TColumn[];
  sampleValues: Record<string, string[]>;
  redactedColumns: string[];
  blockedColumns: string[];
}

/**
 * NLQ katalogunu politikaya gore suzer.
 *
 * Katalogda ornek degerler kolon nesnesinin ICINDE degil, ayri bir
 * `Record<string, string[]>` icindedir; bu yuzden ayri bir yardimci gerekir.
 *
 * `block_column` alan kolon HEM listeden HEM ornek haritasindan cikar —
 * yalnizca ornekleri silmek, ozel nitelikli kolonun ADINI disari birakirdi.
 */
export function applyCatalogEgressPolicy<TColumn extends { name: string }>(
  columns: TColumn[],
  sampleValues: Record<string, string[]>,
  mapping: SemanticColumnMapping | null | undefined
): CatalogEgressResult<TColumn> {
  const kurallar = new Map(
    classifyColumnsForEgress(
      columns.map((column) => ({
        name: column.name,
        topValues: (sampleValues[column.name] ?? []).map((value) => ({ value, count: 1 }))
      })),
      mapping
    ).map((kural) => [kural.column, kural])
  );

  const cikanKolonlar: TColumn[] = [];
  const cikanOrnekler: Record<string, string[]> = {};
  const redacted: string[] = [];
  const blocked: string[] = [];

  for (const column of columns) {
    const karar = kurallar.get(column.name)?.decision ?? 'allow';
    if (karar === 'block_column') {
      blocked.push(column.name);
      continue;
    }
    cikanKolonlar.push(column);
    if (karar === 'redact_values') {
      redacted.push(column.name);
      continue;
    }
    if (sampleValues[column.name]) cikanOrnekler[column.name] = sampleValues[column.name];
  }

  return {
    columns: cikanKolonlar,
    sampleValues: cikanOrnekler,
    redactedColumns: redacted,
    blockedColumns: blocked
  };
}

