import type { DatasetType, SpecializedAnalysisResult } from './types';
import { analyzeFinancialDataset } from './engines/financial';
import { analyzeSalesDataset } from './engines/sales';
import { analyzeHrDataset } from './engines/hr';
import { analyzeInventoryDataset } from './engines/inventory';
import { analyzeOperationsDataset } from './engines/operations';
import { analyzeFeedbackDataset } from './engines/feedback';
import { performRootCauseAnalysis } from './engines/rootCause';

export function runSpecializedAnalysis(
  fileContent: string,
  datasetType: DatasetType,
  targetMetric?: string
): SpecializedAnalysisResult {
  const result: SpecializedAnalysisResult = {
    type: datasetType,
    rootCause: performRootCauseAnalysis(fileContent, targetMetric)
  };

  switch (datasetType) {
    case 'financial':
      result.financial = analyzeFinancialDataset(fileContent);
      break;
    case 'sales':
      result.sales = analyzeSalesDataset(fileContent);
      break;
    case 'hr':
      result.hr = analyzeHrDataset(fileContent);
      break;
    case 'inventory':
      result.inventory = analyzeInventoryDataset(fileContent);
      break;
    case 'operations':
      result.operations = analyzeOperationsDataset(fileContent);
      break;
    case 'customer_feedback':
      result.feedback = analyzeFeedbackDataset(fileContent);
      break;
    case 'generic_tabular':
    default:
      // For generic tabular, attempt root cause analysis and sales/financial fallback if applicable
      break;
  }

  return result;
}
