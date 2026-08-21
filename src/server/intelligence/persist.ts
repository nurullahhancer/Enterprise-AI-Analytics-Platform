import logger from '../../lib/logger';
import { saveDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { analyzeDatasetIntelligence } from './engine';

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
