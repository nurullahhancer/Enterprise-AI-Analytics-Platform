import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest, requireRoles } from '../index';
import { addAuditLog, getUserDataset, listUserDatasets } from '../../lib/db';
import {
  deleteManualCost,
  listManualCosts,
  upsertManualCost,
  ManualCostValidationError,
  type ManualCostEntry,
  type ManualCostInput
} from '../../lib/manualCostDb';
import { analyzeCostGaps } from '../intelligence/costGaps';
import logger from '../../lib/logger';

const router = Router();

/** Tek istekte kaydedilebilecek en fazla kayıt — toplu girişin üst sınırı. */
const MAX_BULK_ENTRIES = 200;

/**
 * Elle maliyet girişi.
 *
 * Motor, maliyeti eksik satırlar yüzünden marjı hesaplamayı reddediyor. Bu
 * doğru ama tek başına çıkmaz sokak: KOBİ maliyetini bilir, dosyasında
 * yazmıyordur. Bu rotalar o bilgiyi kullanıcıdan alır.
 *
 * Girilen değer sistemin ürettiği bir tahmin DEĞİL, kullanıcının beyan ettiği
 * bir olgudur; bu yüzden kim girdi kaydedilir ve sonuç ekranında "elle
 * girildi" olarak işaretlenir.
 */

/**
 * İstekteki veri seti kimliğini çözer.
 *
 * Kimlik gövdeden de okunur: yalnızca sorgu dizesine bakıldığında, gövdesinde
 * `datasetId` gönderen bir istemcinin maliyetleri sessizce BAŞKA (etkin) bir
 * veri setine yazılıyordu. Sessiz yanlış hedef, hata vermekten çok daha kötü:
 * kullanıcı A dosyası için girdiği maliyetin B dosyasına işlendiğini fark
 * edemez.
 *
 * Kimlik her hâlükârda çağıranın organizasyonu içinde doğrulanır; başka bir
 * kiracının veri seti "bulunamadı" döner.
 */
async function resolveDatasetId(req: AuthenticatedRequest): Promise<number | null> {
  const organizationId = req.organization!.organization_id;
  const body = (req.body || {}) as { datasetId?: unknown };
  const raw = req.params.id ?? req.query.datasetId ?? body.datasetId;
  if (raw !== undefined && raw !== null && String(raw).length > 0) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) return null;
    const dataset = await getUserDataset(organizationId, id);
    return dataset ? id : null;
  }
  // Kimlik verilmediyse etkin veri seti kullanılır — pano da onu gösteriyor.
  const datasets = await listUserDatasets(organizationId);
  const active = datasets.find((dataset) => dataset.is_active === 1) ?? datasets[0];
  return active ? active.id : null;
}

/**
 * Eksik maliyetlerin dökümü: hangi ürün/kategori, kaç satır, ne kadar ciro.
 * Kullanıcı en çok fark yaratan girişi önce yapabilsin diye ciroya göre sıralı.
 */
router.get('/costs/gaps', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const datasetId = await resolveDatasetId(req);
    if (datasetId === null) {
      return res.status(404).json({ error: { code: 'DATASET_NOT_FOUND', message: 'Veri seti bulunamadı.' } });
    }

    const dataset = await getUserDataset(organizationId, datasetId);
    if (!dataset) {
      return res.status(404).json({ error: { code: 'DATASET_NOT_FOUND', message: 'Veri seti bulunamadı.' } });
    }

    const preferred = typeof req.query.keyColumn === 'string' ? req.query.keyColumn : null;
    const entries = await listManualCosts(organizationId, datasetId);
    const report = analyzeCostGaps(dataset.file_content, entries, preferred);

    res.json({
      datasetId,
      datasetFilename: dataset.filename,
      entries,
      ...report
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Maliyet kaydı ekler ya da günceller. Tekil ve toplu giriş aynı uçtan geçer;
 * arayüz birkaç ürünü tek seferde kaydediyor.
 */
router.put('/costs/manual', requireRoles('admin', 'analyst'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const email = req.user!.email;
    const datasetId = await resolveDatasetId(req);
    if (datasetId === null) {
      return res.status(404).json({ error: { code: 'DATASET_NOT_FOUND', message: 'Veri seti bulunamadı.' } });
    }

    const body = req.body || {};
    const raw: unknown = Array.isArray(body.entries) ? body.entries : [body];
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ error: { code: 'BOS_ISTEK', message: 'Kaydedilecek maliyet bulunamadı.' } });
    }
    if (raw.length > MAX_BULK_ENTRIES) {
      return res.status(413).json({
        error: { code: 'COK_FAZLA_KAYIT', message: `Tek seferde en fazla ${MAX_BULK_ENTRIES} maliyet kaydedilebilir.` }
      });
    }

    const saved: ManualCostEntry[] = [];
    for (const item of raw as ManualCostInput[]) {
      try {
        saved.push(await upsertManualCost(organizationId, datasetId, item, email));
      } catch (error) {
        if (error instanceof ManualCostValidationError) {
          return res.status(422).json({
            error: {
              code: error.code,
              message: error.message,
              // Hangi kaydın reddedildiği söylenmezse kullanıcı 30 satırlık
              // bir formda hatayı arar.
              keyValue: typeof item?.keyValue === 'string' ? item.keyValue : null
            }
          });
        }
        throw error;
      }
    }

    await addAuditLog(
      organizationId,
      'Manual Cost Entry',
      // Tutarlar denetim kaydına yazılmaz: finansal ham veri loglara girmez.
      `Elle maliyet girişi: ${saved.length} kayıt (veri seti ${datasetId}).`,
      req.ip,
      email
    ).catch((error) => logger.warn('Maliyet girişi denetim kaydı yazılamadı.', { error }));

    res.json({ datasetId, saved: saved.length, entries: saved });
  } catch (err) {
    next(err);
  }
});

router.delete('/costs/manual', requireRoles('admin', 'analyst'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const organizationId = req.organization!.organization_id;
    const datasetId = await resolveDatasetId(req);
    if (datasetId === null) {
      return res.status(404).json({ error: { code: 'DATASET_NOT_FOUND', message: 'Veri seti bulunamadı.' } });
    }

    const keyColumn = String((req.body || {}).keyColumn ?? req.query.keyColumn ?? '').trim();
    const keyValue = String((req.body || {}).keyValue ?? req.query.keyValue ?? '').trim();
    if (!keyColumn || !keyValue) {
      return res.status(400).json({ error: { code: 'EKSIK_ANAHTAR', message: 'Silinecek kaydın kolonu ve değeri belirtilmeli.' } });
    }

    const removed = await deleteManualCost(organizationId, datasetId, keyColumn, keyValue);
    if (!removed) {
      return res.status(404).json({ error: { code: 'KAYIT_BULUNAMADI', message: 'Silinecek maliyet kaydı bulunamadı.' } });
    }

    await addAuditLog(
      organizationId,
      'Manual Cost Entry',
      `Elle maliyet kaydı silindi (veri seti ${datasetId}).`,
      req.ip,
      req.user!.email
    ).catch((error) => logger.warn('Maliyet silme denetim kaydı yazılamadı.', { error }));

    res.json({ datasetId, deleted: true });
  } catch (err) {
    next(err);
  }
});

export default router;
