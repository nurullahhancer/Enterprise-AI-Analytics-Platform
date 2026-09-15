/**
 * KARAR SAKLAMA ve UCTAN UCA KOSUCU (YAPILACAK P6).
 *
 * ── KARARLAR NEDEN SAKLANIR ─────────────────────────────────────────────────
 *
 * "Bu dosya neden inceleme kuyruguna girdi?" sorusu aylar sonra sorulur.
 * Karari o an hesaplayip atmak, cevabi YENIDEN HESAPLAMAYA baglar — ve o gunku
 * kural surumu artik yururlukte olmayabilir. Zarf, uretildigi kural seti
 * surumuyle birlikte saklanir; boylece gecmis karar savunulabilir.
 *
 * ── AYNI KARAR IKI KEZ YAZILMAZ ─────────────────────────────────────────────
 *
 * `decisionId` icerikten turetilir (hasar + kural surumu + neden kodlari).
 * Ayni girdi ayni kimligi uretir ve benzersiz indeks tekrar yazmayi onler.
 * Yani kosucuyu iki kez calistirmak kuyrugu ikiye katlamaz.
 *
 * Karar DEGISTIYSE (yeni sinyal, yeni kural surumu) kimlik de degisir ve YENI
 * bir kayit olusur — eskisi silinmez. Karar gecmisi budur.
 */

import crypto from 'node:crypto';
import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';
import { buildClaimFacts } from './claimGold';
import { evaluateClaim, type DecisionEnvelope, type DecisionOptions } from './decisionEngine';

export interface StoredDecision {
  decisionId: string;
  claimKey: string;
  score: number | null;
  band: string;
  reasonCodes: string[];
  ruleSetVersion: string;
  recommendedAction: string;
  evaluatedCount: number;
  notEvaluatedCount: number;
  createdAt: string;
}

export interface DecisionRunResult {
  /** Gold katmanindan uretilen dosya sayisi. */
  claimsEvaluated: number;
  /** Yeni yazilan karar sayisi. */
  decisionsWritten: number;
  /** Ayni kimlikle zaten var oldugu icin atlanan karar sayisi. */
  decisionsSkipped: number;
  /** Yazilan fraud sinyali sayisi. */
  signalsWritten: number;
  ruleSetVersion: string;
  /** Bant dagilimi; inceleme kapasitesi planlamasi icin. */
  byBand: Record<string, number>;
}

function kimlik(): string {
  return crypto.randomUUID();
}

/**
 * Bir kiracının tum hasar dosyalarini degerlendirir ve kararlari saklar.
 *
 * `knowledgeDate` hem Gold katmanina hem zarfa gecer: gecmis bir tarihle
 * calistirildiginda o gunku bilgiyle uretilmis kararlar cikar.
 */
export async function runClaimDecisions(
  organizationId: string,
  options: DecisionOptions & { knowledgeDate?: string } = {}
): Promise<DecisionRunResult> {
  await databaseReady;

  const facts = await buildClaimFacts(organizationId, { knowledgeDate: options.knowledgeDate });
  const byBand: Record<string, number> = {};
  let decisionsWritten = 0;
  let decisionsSkipped = 0;
  let signalsWritten = 0;
  let ruleSetVersion = '';

  for (const dosya of facts) {
    const zarf = evaluateClaim(dosya, options);
    ruleSetVersion = zarf.ruleSetVersion;
    byBand[zarf.band] = (byBand[zarf.band] ?? 0) + 1;

    const yazildi = await persistDecision(organizationId, zarf, options.knowledgeDate);
    if (yazildi.written) {
      decisionsWritten += 1;
      signalsWritten += yazildi.signals;
    } else {
      decisionsSkipped += 1;
    }
  }

  return {
    claimsEvaluated: facts.length,
    decisionsWritten,
    decisionsSkipped,
    signalsWritten,
    ruleSetVersion,
    byBand
  };
}

/**
 * Tek bir zarfi saklar.
 *
 * Zaten varsa YAZMAZ ve `written: false` doner — kosucunun tekrar
 * calistirilmasi kuyrugu ikiye katlamamalidir.
 */
export async function persistDecision(
  organizationId: string,
  envelope: DecisionEnvelope,
  knowledgeDate?: string
): Promise<{ written: boolean; signals: number }> {
  await databaseReady;

  return database.tenantTransaction(organizationId, async (transaction) => {
    const mevcut = await transaction.get<{ id: string }>(
      'SELECT id FROM insurance_decision WHERE organization_id = ? AND decision_id = ?',
      [organizationId, envelope.decisionId]
    );
    if (mevcut) return { written: false, signals: 0 };

    await transaction.run(
      `INSERT INTO insurance_decision
         (id, organization_id, decision_id, claim_key, decision_type, score, band, reason_codes,
          rule_set_version, model_version, recommended_action, requires_human_approval,
          evaluated_count, not_evaluated_count, evaluations_json, knowledge_date, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        kimlik(),
        organizationId,
        envelope.decisionId,
        envelope.claimKey,
        envelope.decisionType,
        envelope.score,
        envelope.band,
        JSON.stringify(envelope.reasonCodes),
        envelope.ruleSetVersion,
        envelope.modelVersion,
        envelope.recommendedAction,
        envelope.requiresHumanApproval ? 1 : 0,
        envelope.evaluatedCount,
        envelope.notEvaluatedCount,
        // Kanitin TAMAMI saklanir: hangi kural neden tetiklendi/tetiklenmedi.
        JSON.stringify(envelope.evaluations),
        knowledgeDate ?? null,
        envelope.createdAt
      ]
    );

    let signals = 0;
    for (const degerlendirme of envelope.evaluations) {
      // Yalnizca TETIKLENEN kurallar sinyal uretir; tetiklenmeyen ve
      // degerlendirilemeyenler zarfin icinde kanit olarak zaten duruyor.
      if (degerlendirme.outcome !== 'triggered') continue;
      await transaction.run(
        `INSERT INTO insurance_fraud_signal
           (id, organization_id, decision_id, claim_key, rule_id, origin, origin_version,
            explanation, evidence_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'rule', ?, ?, ?, 'open', ?)`,
        [
          kimlik(),
          organizationId,
          envelope.decisionId,
          envelope.claimKey,
          degerlendirme.ruleId,
          envelope.ruleSetVersion,
          degerlendirme.explanation,
          JSON.stringify(degerlendirme.evidence),
          envelope.createdAt
        ]
      );
      signals += 1;
    }

    return { written: true, signals };
  });
}

/**
 * Bir hasar dosyasinin karar GECMISI — en yeniden eskiye.
 *
 * Kural surumu degistikce ayni dosya icin birden cok karar olusur; hepsi
 * saklanir cunku "o gun neden boyle karar verdik" sorusu ancak boyle
 * cevaplanir.
 */
export async function listDecisionsForClaim(
  organizationId: string,
  claimKey: string
): Promise<StoredDecision[]> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const satirlar = await transaction.all<{
      decision_id: string;
      claim_key: string;
      score: number | null;
      band: string;
      reason_codes: string;
      rule_set_version: string;
      recommended_action: string;
      evaluated_count: number;
      not_evaluated_count: number;
      created_at: string | Date;
    }>(
      `SELECT decision_id, claim_key, score, band, reason_codes, rule_set_version,
              recommended_action, evaluated_count, not_evaluated_count, created_at
         FROM insurance_decision
        WHERE organization_id = ? AND claim_key = ?
        ORDER BY created_at DESC, decision_id DESC`,
      [organizationId, claimKey]
    );

    return satirlar.map((satir) => ({
      decisionId: satir.decision_id,
      claimKey: satir.claim_key,
      score: satir.score === null ? null : Number(satir.score),
      band: satir.band,
      reasonCodes: JSON.parse(satir.reason_codes) as string[],
      ruleSetVersion: satir.rule_set_version,
      recommendedAction: satir.recommended_action,
      evaluatedCount: Number(satir.evaluated_count),
      notEvaluatedCount: Number(satir.not_evaluated_count),
      createdAt:
        satir.created_at instanceof Date ? satir.created_at.toISOString() : String(satir.created_at)
    }));
  });
}

/**
 * Inceleme kuyrugu: en yuksek oncelikli dosyalar.
 *
 * `limit` ZORUNLUDUR ve bilinclidir: ekibin gunluk kapasitesi sinirlidir ve
 * "tum yuksek riskli dosyalar" listesi 4.000 satir donerse kimse bakmaz.
 * Kapasiteye gore kesmek kuyrugu kullanilabilir kilar.
 */
export async function reviewQueue(
  organizationId: string,
  limit: number
): Promise<StoredDecision[]> {
  await databaseReady;
  const sinir = Math.max(1, Math.min(Math.trunc(limit), 500));

  return database.tenantTransaction(organizationId, async (transaction) => {
    const satirlar = await transaction.all<{
      decision_id: string;
      claim_key: string;
      score: number | null;
      band: string;
      reason_codes: string;
      rule_set_version: string;
      recommended_action: string;
      evaluated_count: number;
      not_evaluated_count: number;
      created_at: string | Date;
    }>(
      `SELECT decision_id, claim_key, score, band, reason_codes, rule_set_version,
              recommended_action, evaluated_count, not_evaluated_count, created_at
         FROM insurance_decision
        WHERE organization_id = ? AND band IN ('HIGH', 'MEDIUM')
        ORDER BY score DESC, created_at DESC
        LIMIT ?`,
      [organizationId, sinir]
    );

    return satirlar.map((satir) => ({
      decisionId: satir.decision_id,
      claimKey: satir.claim_key,
      score: satir.score === null ? null : Number(satir.score),
      band: satir.band,
      reasonCodes: JSON.parse(satir.reason_codes) as string[],
      ruleSetVersion: satir.rule_set_version,
      recommendedAction: satir.recommended_action,
      evaluatedCount: Number(satir.evaluated_count),
      notEvaluatedCount: Number(satir.not_evaluated_count),
      createdAt:
        satir.created_at instanceof Date ? satir.created_at.toISOString() : String(satir.created_at)
    }));
  });
}
