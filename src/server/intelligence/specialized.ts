import type { DatasetType, SemanticColumnMapping, SpecializedAnalysisResult } from './types';
import { analyzeFinancialDataset, type FinancialAnalysisOptions } from './engines/financial';
import { analyzeSalesDataset } from './engines/sales';
import { analyzeHrDataset } from './engines/hr';
import { analyzeInventoryDataset } from './engines/inventory';
import { analyzeOperationsDataset } from './engines/operations';
import { analyzeFeedbackDataset, type FeedbackAnalysisOptions } from './engines/feedback';
import { analyzeChurnDataset } from './engines/churn';
import { performRootCauseAnalysis } from './engines/rootCause';
import { analyzeInsuranceDataset } from './engines/insurance';

export function runSpecializedAnalysis(
  fileContent: string,
  datasetType: DatasetType,
  targetMetric?: string,
  // Elle girilen maliyetler yalnızca finansal motoru ilgilendirir; diğer
  // motorlar bu girdiyi görmez.
  financialOptions?: FinancialAnalysisOptions,
  semanticMapping?: SemanticColumnMapping,
  feedbackOptions?: FeedbackAnalysisOptions
): SpecializedAnalysisResult {
  const result: SpecializedAnalysisResult = {
    type: datasetType,
    // Muhasebe/finans satırlarında belge türü, hesap ve cari gibi
    // kategorilere tek yönlü ANOVA uygulamak nedensel bir "kök neden"
    // üretmez; yalnızca defterin yapısal ayrımlarını yeniden keşfeder.
    // Finans motorunun mutabakat ve hesap kimlikleri bu veri türü için
    // daha savunulabilir olduğundan ilişki taraması burada atlanır.
    rootCause: datasetType === 'financial' || datasetType === 'insurance'
      ? null
      : performRootCauseAnalysis(fileContent, targetMetric)
  };

  switch (datasetType) {
    case 'insurance':
      result.insurance = analyzeInsuranceDataset(fileContent, semanticMapping, financialOptions?.asOfDate);
      break;
    case 'financial':
      result.financial = analyzeFinancialDataset(fileContent, financialOptions, semanticMapping);
      break;
    case 'sales': {
      result.sales = analyzeSalesDataset(fileContent, semanticMapping);
      // KOBİ'lerin en yaygın dosyası maliyet kolonu da taşıyan bir satış
      // listesidir. Sınıflandırıcı ona "sales" dediği için finansal motor
      // hiç çalışmıyor, kâr/marj/KDV — kullanıcının en çok merak ettiği
      // sayılar — hiç hesaplanmıyordu. Satış verisi finansal veri olmaktan
      // çıkmaz; ciro kolonu varsa finansal analiz de üretilir.
      const financial = analyzeFinancialDataset(fileContent, financialOptions, semanticMapping);
      // Ciro kolonu bulunamadıysa boş bir "Finansal Analiz" bölümü
      // göstermek, hesaplanacak bir şey varmış izlenimi verirdi.
      if (financial.rowsAnalyzed > 0) result.financial = financial;
      break;
    }
    case 'hr':
      result.hr = analyzeHrDataset(fileContent, semanticMapping);
      break;
    case 'inventory':
      result.inventory = analyzeInventoryDataset(fileContent, semanticMapping);
      break;
    case 'operations':
      result.operations = analyzeOperationsDataset(fileContent, semanticMapping);
      break;
    case 'customer_feedback':
      result.feedback = analyzeFeedbackDataset(fileContent, semanticMapping, feedbackOptions);
      break;
    case 'churn':
      result.churn = analyzeChurnDataset(fileContent, semanticMapping);
      break;
    case 'generic_tabular':
    default:
      // For generic tabular, attempt root cause analysis and sales/financial fallback if applicable
      break;
  }

  return result;
}
