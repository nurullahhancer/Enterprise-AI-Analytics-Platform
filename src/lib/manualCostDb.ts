import crypto from 'node:crypto';
import { database } from './database';
import { databaseReady } from './db';
import type { DatabaseTimestamp } from './dbTime';

/**
 * Kullanıcının elle girdiği maliyetlerin saklanması.
 *
 * Bu kayıtlar sistemin ürettiği tahminler DEĞİL, kullanıcının beyan ettiği
 * olgulardır: "bu ürünün bana birim maliyeti şu kadar". Bu yüzden kim ne zaman
 * girdi kaydedilir ve motor sonucu daima "elle girildi" olarak işaretler.
 *
 * `basis`:
 *  - `unit` — girilen tutar BİRİM maliyettir; satır maliyeti = tutar × miktar
 *  - `row`  — girilen tutar SATIR maliyetidir; miktar kolonuna bakılmaz
 */
export type ManualCostBasis = 'unit' | 'row';

export interface ManualCostEntry {
  keyColumn: string;
  keyValue: string;
  amount: number;
  basis: ManualCostBasis;
  currency: string | null;
  note: string | null;
  createdBy: string;
  updatedAt: DatabaseTimestamp;
}

interface ManualCostRow {
  key_column: string;
  key_value: string;
  amount: number | string;
  basis: string;
  currency: string | null;
  note: string | null;
  created_by: string;
  updated_at: DatabaseTimestamp;
}

/** Boş dizgeler ve sadece boşluktan oluşan anahtarlar kabul edilmez. */
export const MANUAL_COST_KEY_MAX_LENGTH = 300;
export const MANUAL_COST_NOTE_MAX_LENGTH = 500;
/**
 * Üst sınır, bir yazım hatasının (ör. fazladan üç sıfır) tüm marjı ters yüz
 * etmesini engellemek için var; iş kuralı değil, akıl sağlığı denetimi.
 */
export const MANUAL_COST_MAX_AMOUNT = 1_000_000_000_000;

export class ManualCostValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'ManualCostValidationError';
  }
}

function toRow(row: ManualCostRow): ManualCostEntry {
  return {
    keyColumn: row.key_column,
    keyValue: row.key_value,
    amount: Number(row.amount),
    basis: row.basis === 'row' ? 'row' : 'unit',
    currency: row.currency,
    note: row.note,
    createdBy: row.created_by,
    updatedAt: row.updated_at
  };
}

export async function listManualCosts(
  organizationId: string,
  datasetId: number | string
): Promise<ManualCostEntry[]> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const rows = await transaction.all<ManualCostRow>(
      `SELECT key_column, key_value, amount, basis, currency, note, created_by, updated_at
       FROM dataset_manual_costs
       WHERE organization_id = ? AND dataset_id = ?
       ORDER BY key_value`,
      [organizationId, String(datasetId)]
    );
    return rows.map(toRow);
  });
}

/**
 * Birden çok veri seti için tek çağrıda okur. Panonun analiz kapsamı birkaç
 * veri setini birleştirebiliyor; her biri için ayrı sorgu atmak istek başına
 * gereksiz gidiş-geliş demek olurdu.
 */
export async function listManualCostsForDatasets(
  organizationId: string,
  datasetIds: Array<number | string>
): Promise<Map<string, ManualCostEntry[]>> {
  const result = new Map<string, ManualCostEntry[]>();
  const unique = [...new Set(datasetIds.map((id) => String(id)))];
  if (unique.length === 0) return result;

  await databaseReady;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = await database.tenantTransaction(organizationId, (transaction) =>
    transaction.all<ManualCostRow & { dataset_id: string }>(
      `SELECT dataset_id, key_column, key_value, amount, basis, currency, note, created_by, updated_at
       FROM dataset_manual_costs
       WHERE organization_id = ? AND dataset_id IN (${placeholders})
       ORDER BY key_value`,
      [organizationId, ...unique]
    ));

  for (const row of rows) {
    const bucket = result.get(row.dataset_id) ?? [];
    bucket.push(toRow(row));
    result.set(row.dataset_id, bucket);
  }
  return result;
}

export interface ManualCostInput {
  keyColumn: string;
  keyValue: string;
  amount: number;
  basis: ManualCostBasis;
  currency?: string | null;
  note?: string | null;
}

/**
 * Girdiyi doğrular. Doğrulama yazımdan ayrı bir işlev, çünkü aynı kurallar
 * hem tekil hem toplu kaydetmede geçerli ve hata mesajı kullanıcıya doğrudan
 * gösterilir.
 */
export function validateManualCostInput(input: ManualCostInput): ManualCostInput {
  const keyColumn = String(input.keyColumn ?? '').trim();
  const keyValue = String(input.keyValue ?? '').trim();
  if (!keyColumn || keyColumn.length > MANUAL_COST_KEY_MAX_LENGTH) {
    throw new ManualCostValidationError('GECERSIZ_ANAHTAR_KOLON', 'Maliyetin bağlanacağı kolon adı geçersiz.');
  }
  if (!keyValue || keyValue.length > MANUAL_COST_KEY_MAX_LENGTH) {
    throw new ManualCostValidationError('GECERSIZ_ANAHTAR_DEGER', 'Maliyetin bağlanacağı değer boş olamaz.');
  }
  const amount = Number(input.amount);
  if (!Number.isFinite(amount)) {
    throw new ManualCostValidationError('GECERSIZ_TUTAR', 'Maliyet sayısal bir değer olmalıdır.');
  }
  if (amount < 0) {
    throw new ManualCostValidationError('NEGATIF_TUTAR', 'Maliyet negatif olamaz.');
  }
  if (amount > MANUAL_COST_MAX_AMOUNT) {
    throw new ManualCostValidationError('TUTAR_COK_BUYUK', 'Girilen maliyet olağandışı büyük; bir yazım hatası olabilir.');
  }
  if (input.basis !== 'unit' && input.basis !== 'row') {
    throw new ManualCostValidationError('GECERSIZ_TABAN', 'Maliyet tabanı "unit" ya da "row" olmalıdır.');
  }
  const currency = input.currency ? String(input.currency).trim().toLocaleUpperCase('tr-TR') : null;
  if (currency && !/^[A-Z]{3}$/.test(currency)) {
    throw new ManualCostValidationError('GECERSIZ_PARA_BIRIMI', 'Para birimi üç harfli kod olmalıdır (ör. TRY).');
  }
  const note = input.note ? String(input.note).trim().slice(0, MANUAL_COST_NOTE_MAX_LENGTH) : null;

  return { keyColumn, keyValue, amount, basis: input.basis, currency, note };
}

/**
 * Bir maliyet kaydını yazar ya da günceller. `created_by` ilk yazımda sabitlenir;
 * sonraki güncelleme kimin yaptığını `updated_at` ile birlikte üzerine yazar,
 * çünkü denetim kaydı ayrıca audit_logs'a düşer.
 */
export async function upsertManualCost(
  organizationId: string,
  datasetId: number | string,
  input: ManualCostInput,
  actorEmail: string
): Promise<ManualCostEntry> {
  const clean = validateManualCostInput(input);
  await databaseReady;
  const now = new Date().toISOString();

  return database.tenantTransaction(organizationId, async (transaction) => {
    const existing = await transaction.get<{ created_by: string }>(
      `SELECT created_by FROM dataset_manual_costs
       WHERE organization_id = ? AND dataset_id = ? AND key_column = ? AND key_value = ?`,
      [organizationId, String(datasetId), clean.keyColumn, clean.keyValue]
    );

    if (existing) {
      await transaction.run(
        `UPDATE dataset_manual_costs
         SET amount = ?, basis = ?, currency = ?, note = ?, created_by = ?, updated_at = ?
         WHERE organization_id = ? AND dataset_id = ? AND key_column = ? AND key_value = ?`,
        [
          clean.amount, clean.basis, clean.currency ?? null, clean.note ?? null, actorEmail, now,
          organizationId, String(datasetId), clean.keyColumn, clean.keyValue
        ]
      );
    } else {
      await transaction.run(
        `INSERT INTO dataset_manual_costs
           (id, organization_id, dataset_id, key_column, key_value, amount, basis, currency, note, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `mc_${crypto.randomUUID()}`, organizationId, String(datasetId),
          clean.keyColumn, clean.keyValue, clean.amount, clean.basis,
          clean.currency ?? null, clean.note ?? null, actorEmail, now, now
        ]
      );
    }

    return {
      keyColumn: clean.keyColumn,
      keyValue: clean.keyValue,
      amount: clean.amount,
      basis: clean.basis,
      currency: clean.currency ?? null,
      note: clean.note ?? null,
      createdBy: actorEmail,
      updatedAt: now
    };
  });
}

export async function deleteManualCost(
  organizationId: string,
  datasetId: number | string,
  keyColumn: string,
  keyValue: string
): Promise<boolean> {
  await databaseReady;
  return database.tenantTransaction(organizationId, async (transaction) => {
    const result = await transaction.run(
      `DELETE FROM dataset_manual_costs
       WHERE organization_id = ? AND dataset_id = ? AND key_column = ? AND key_value = ?`,
      [organizationId, String(datasetId), String(keyColumn).trim(), String(keyValue).trim()]
    );
    return (result.changes ?? 0) > 0;
  });
}
