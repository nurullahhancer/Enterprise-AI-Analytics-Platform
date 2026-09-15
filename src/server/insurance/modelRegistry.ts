/**
 * MODEL KAYIT DEFTERI ve ONAY KAPISI (YAPILACAK P7).
 *
 * ── BU DOSYA MODEL EGITMEZ ──────────────────────────────────────────────────
 *
 * Burada model YOKTUR ve bilerek yoktur. P7'nin "etiket tanimi hasar/fraud
 * ekibiyle ONAYLANIR" maddesi Neova'nin alan uzmanlarina baglidir; onaylanmis
 * bir etiket olmadan egitilen modelin precision/recall degeri anlamsiz bir
 * sayidir. Sentetik veride yuksek metrik uretip "model calisiyor" demek,
 * dogrulanmamis bir seyi dogrulanmis gibi sunmak olurdu.
 *
 * Yapilan sey, model geldiginde ONU TUTACAK KORKULUKLARDIR: surumleme, onay
 * kapisi, alias yonetimi ve geri donus.
 *
 * ── ONAY KAPISI NEDEN KRITIK ────────────────────────────────────────────────
 *
 * P7 testi acik: "Onaysiz model production alias'ina ATANAMAMALIDIR."
 *
 * Bir modelin uretime cikmasi teknik degil KURUMSAL bir karardir: musteri
 * dosyalarinin oncelik sirasini degistirir. Kayit defteri onaylanmamis bir
 * surumun `production` alias'ina baglanmasini REDDEDER.
 *
 * ── KILL SWITCH ─────────────────────────────────────────────────────────────
 *
 * `production` alias'i BOSALTILABILIR. Bosaldiginda skorlama devre disi kalir
 * ve sistem P6 kural baseline'ina duser — P7'nin bir baska testi budur:
 * "Model servisi kapaliyken P6 kural baseline'i CALISMAYA DEVAM ETMELIDIR."
 *
 * Kural motoru zaten modelden bagimsizdir (`modelVersion: null`), dolayisiyla
 * bu dusme kendiliginden calisir; kayit defteri yalnizca anahtari saglar.
 */

import crypto from 'node:crypto';
import { database } from '../../lib/database';
import { databaseReady } from '../../lib/db';

export type ModelStatus = 'draft' | 'approved' | 'retired';
export type ModelAlias = 'production' | 'challenger' | 'shadow';

export interface ModelVersionInput {
  modelKey: string;
  version: string;
  /** Egitimde kullanilan feature kimlikleri; sizinti denetimi icin saklanir. */
  featureIds: string[];
  /** Feature sozlesmesinin surumu. */
  featureSetVersion: string;
  /** Egitim verisinin zaman araligi. */
  trainingWindowStart?: string | null;
  trainingWindowEnd?: string | null;
  /** Model kartinin ozeti; bos birakilamaz. */
  modelCard: string;
  /** Bagimsiz test setindeki olcumler. */
  metrics?: Record<string, number> | null;
  createdBy: string;
}

export interface ModelVersionRecord {
  id: string;
  modelKey: string;
  version: string;
  status: ModelStatus;
  featureIds: string[];
  featureSetVersion: string;
  modelCard: string;
  metrics: Record<string, number> | null;
  approvedBy: string | null;
  approvedAt: string | null;
  createdBy: string;
  createdAt: string;
}

export class ModelGovernanceError extends Error {
  readonly status = 409;
  readonly code = 'MODEL_GOVERNANCE';
}

function kimlik(): string {
  return crypto.randomUUID();
}

function isoya(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  return String(value);
}

/**
 * Yeni model surumu kaydeder — DAIMA `draft` olarak.
 *
 * Kaydin kendisi bir onay DEGILDIR. Onay ayri ve bilincli bir adimdir.
 */
export async function registerModelVersion(
  organizationId: string,
  girdi: ModelVersionInput
): Promise<string> {
  await databaseReady;
  if (!girdi.modelCard.trim()) {
    throw new ModelGovernanceError(
      'Model kartı zorunludur: modelin ne yaptığı, hangi veriyle eğitildiği ve bilinen sınırları yazılmadan sürüm kaydedilemez.'
    );
  }
  if (girdi.featureIds.length === 0) {
    throw new ModelGovernanceError('En az bir özellik bildirilmelidir.');
  }

  return database.tenantTransaction(organizationId, async (transaction) => {
    const mevcut = await transaction.get<{ id: string }>(
      'SELECT id FROM insurance_model_version WHERE organization_id = ? AND model_key = ? AND version = ?',
      [organizationId, girdi.modelKey, girdi.version]
    );
    if (mevcut) {
      // Ayni surumu yeniden yazmak, uretimdeki bir modelin altini degistirmek
      // olurdu; surum ETIKET degil KIMLIKTIR.
      throw new ModelGovernanceError(
        `${girdi.modelKey} ${girdi.version} zaten kayıtlı. Sürüm numarası yeniden kullanılamaz.`
      );
    }

    const id = kimlik();
    await transaction.run(
      `INSERT INTO insurance_model_version
         (id, organization_id, model_key, version, status, feature_ids, feature_set_version,
          training_window_start, training_window_end, model_card, metrics_json, created_by, created_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        organizationId,
        girdi.modelKey,
        girdi.version,
        JSON.stringify(girdi.featureIds),
        girdi.featureSetVersion,
        girdi.trainingWindowStart ?? null,
        girdi.trainingWindowEnd ?? null,
        girdi.modelCard,
        girdi.metrics ? JSON.stringify(girdi.metrics) : null,
        girdi.createdBy,
        new Date().toISOString()
      ]
    );
    return id;
  });
}

/**
 * Model surumunu ONAYLAR.
 *
 * Onaylayan, olusturandan FARKLI olmak zorundadir — dort goz ilkesi. Kendi
 * modelini onaylayabilen biri, onay kapisini tek basina gecer ve kapi anlamini
 * yitirir.
 */
export async function approveModelVersion(
  organizationId: string,
  modelKey: string,
  version: string,
  approver: string
): Promise<void> {
  await databaseReady;
  await database.tenantTransaction(organizationId, async (transaction) => {
    const satir = await transaction.get<{ id: string; status: string; created_by: string }>(
      'SELECT id, status, created_by FROM insurance_model_version WHERE organization_id = ? AND model_key = ? AND version = ?',
      [organizationId, modelKey, version]
    );
    if (!satir) throw new ModelGovernanceError(`${modelKey} ${version} bulunamadı.`);
    if (satir.status === 'retired') {
      throw new ModelGovernanceError('Emekliye ayrılmış sürüm onaylanamaz.');
    }
    if (satir.created_by === approver) {
      throw new ModelGovernanceError(
        'Dört göz ilkesi: bir model sürümünü kaydeden kişi onaylayamaz.'
      );
    }

    await transaction.run(
      `UPDATE insurance_model_version
          SET status = 'approved', approved_by = ?, approved_at = ?
        WHERE id = ? AND organization_id = ?`,
      [approver, new Date().toISOString(), satir.id, organizationId]
    );
  });
}

/**
 * Alias atar — ONAYSIZ SURUM `production`A BAGLANAMAZ.
 *
 * `challenger` ve `shadow` icin onay aranmaz: ikisi de karar URETMEZ,
 * yalnizca karsilastirma ve gozlem icindir.
 */
export async function setModelAlias(
  organizationId: string,
  alias: ModelAlias,
  modelKey: string,
  version: string
): Promise<void> {
  await databaseReady;
  await database.tenantTransaction(organizationId, async (transaction) => {
    const satir = await transaction.get<{ status: string }>(
      'SELECT status FROM insurance_model_version WHERE organization_id = ? AND model_key = ? AND version = ?',
      [organizationId, modelKey, version]
    );
    if (!satir) throw new ModelGovernanceError(`${modelKey} ${version} bulunamadı.`);

    if (alias === 'production' && satir.status !== 'approved') {
      throw new ModelGovernanceError(
        `Onaysız sürüm production alias'ına atanamaz (durum: ${satir.status}).`
      );
    }

    await transaction.run(
      'DELETE FROM insurance_model_alias WHERE organization_id = ? AND alias = ?',
      [organizationId, alias]
    );
    await transaction.run(
      `INSERT INTO insurance_model_alias (id, organization_id, alias, model_key, version, assigned_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [kimlik(), organizationId, alias, modelKey, version, new Date().toISOString()]
    );
  });
}

/**
 * KILL SWITCH — alias'i bosaltir.
 *
 * `production` bosaldiginda skorlama devre disi kalir ve sistem P6 kural
 * baseline'ina duser. Kural motoru modelden bagimsiz oldugu icin bu dusme
 * kendiliginden calisir.
 */
export async function clearModelAlias(
  organizationId: string,
  alias: ModelAlias
): Promise<boolean> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const sonuc = await transaction.run(
      'DELETE FROM insurance_model_alias WHERE organization_id = ? AND alias = ?',
      [organizationId, alias]
    );
    return sonuc.changes > 0;
  });
}

export interface AliasResolution {
  alias: ModelAlias;
  modelKey: string;
  version: string;
  assignedAt: string;
}

/** Alias'in bagli oldugu surum; bagli degilse `null`. */
export async function resolveModelAlias(
  organizationId: string,
  alias: ModelAlias
): Promise<AliasResolution | null> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const satir = await transaction.get<{
      alias: string;
      model_key: string;
      version: string;
      assigned_at: string | Date;
    }>(
      'SELECT alias, model_key, version, assigned_at FROM insurance_model_alias WHERE organization_id = ? AND alias = ?',
      [organizationId, alias]
    );
    if (!satir) return null;
    return {
      alias: satir.alias as ModelAlias,
      modelKey: satir.model_key,
      version: satir.version,
      assignedAt: isoya(satir.assigned_at) ?? ''
    };
  });
}

/** Kayitli surumler — en yeniden eskiye. */
export async function listModelVersions(
  organizationId: string,
  modelKey?: string
): Promise<ModelVersionRecord[]> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const satirlar = await transaction.all<{
      id: string;
      model_key: string;
      version: string;
      status: string;
      feature_ids: string;
      feature_set_version: string;
      model_card: string;
      metrics_json: string | null;
      approved_by: string | null;
      approved_at: string | Date | null;
      created_by: string;
      created_at: string | Date;
    }>(
      modelKey
        ? `SELECT * FROM insurance_model_version WHERE organization_id = ? AND model_key = ? ORDER BY created_at DESC`
        : `SELECT * FROM insurance_model_version WHERE organization_id = ? ORDER BY created_at DESC`,
      modelKey ? [organizationId, modelKey] : [organizationId]
    );

    return satirlar.map((satir) => ({
      id: satir.id,
      modelKey: satir.model_key,
      version: satir.version,
      status: satir.status as ModelStatus,
      featureIds: JSON.parse(satir.feature_ids) as string[],
      featureSetVersion: satir.feature_set_version,
      modelCard: satir.model_card,
      metrics: satir.metrics_json ? (JSON.parse(satir.metrics_json) as Record<string, number>) : null,
      approvedBy: satir.approved_by,
      approvedAt: isoya(satir.approved_at),
      createdBy: satir.created_by,
      createdAt: isoya(satir.created_at) ?? ''
    }));
  });
}
