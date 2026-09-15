import logger from '../../lib/logger';
import { saveDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { analyzeDatasetIntelligence } from './engine';
import { parseCsv } from '../ml/parser';
import { ingestInsuranceDataset } from '../insurance/ingestion';

/**
 * Rebuild the persisted profile whenever an ingestion path creates or replaces a
 * dataset. Intelligence is derived data, so a profiling failure must not roll
 * back an otherwise successful import or connector synchronization.
 */
export async function refreshDatasetIntelligence(
  organizationId: string,
  datasetId: number | string,
  filename: string,
  fileContent: string
): Promise<boolean> {
  try {
    const intelligence = analyzeDatasetIntelligence(fileContent, String(datasetId), filename);
    await saveDatasetIntelligence(organizationId, intelligence);
    await ingestInsuranceIfApplicable(organizationId, datasetId, fileContent, intelligence);
    return true;
  } catch (error) {
    logger.warn('Dataset intelligence hesaplama başarısız oldu; veri seti kaydı korundu.', {
      organizationId,
      datasetId: String(datasetId),
      error
    });
    return false;
  }
}

/**
 * Sigorta veri setini KANONIK tablolara besler.
 *
 * Neden burada: bu fonksiyon dort ingestion yolunun (yukleme, konektor
 * senkronizasyonu, muhasebe, enterprise) HEPSININ gectigi tek kancadir.
 * Besleme yalnizca yukleme ucuna baglansaydi konektorle gelen veri kanonik
 * modele hic girmezdi.
 *
 * Neden yalnizca sigorta: prim/police alani olmayan bir dosyayi sigorta
 * tablolarina yazmak bos satirlardan baska bir sey uretmez.
 *
 * Neden hata YUTULUYOR: `refreshDatasetIntelligence` sozlesmesi acikca
 * "turetilmis veri hatasi ice aktarmayi geri almaz" der. Kanonik besleme de
 * turetilmis veridir; basarisiz olursa kullanicinin dosyasi yine kaydedilir ve
 * CSV uzerinden analiz calismaya devam eder.
 */
async function ingestInsuranceIfApplicable(
  organizationId: string,
  datasetId: number | string,
  fileContent: string,
  intelligence: ReturnType<typeof analyzeDatasetIntelligence>
): Promise<void> {
  if (intelligence.classification.primaryType !== 'insurance') return;
  try {
    const satirlar = parseCsv(fileContent);
    if (satirlar.length < 2) return;
    const sonuc = await ingestInsuranceDataset(
      organizationId,
      satirlar[0],
      satirlar.slice(1),
      intelligence.semanticMapping,
      String(datasetId)
    );
    logger.info('Sigorta verisi kanonik modele beslendi.', {
      organizationId,
      datasetId: String(datasetId),
      ...sonuc
    });
  } catch (error) {
    logger.warn('Sigorta kanonik beslemesi başarısız oldu; veri seti kaydı korundu.', {
      organizationId,
      datasetId: String(datasetId),
      error
    });
  }
}
