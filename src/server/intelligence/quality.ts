import { normalizeLabel } from '../ml/parser';
import type { DatasetProfile, QualityResult, QualityIssue, DatasetType } from './types';

export function evaluateDataQuality(profile: DatasetProfile, primaryType?: DatasetType): QualityResult {
  const issues: QualityIssue[] = [];
  let scoreDeduction = 0;
  let blocksAnalysis = false;

  // 1. Insufficient rows check
  if (profile.rowCount < 30) {
    issues.push({
      message: `Veri setinde yalnızca ${profile.rowCount} satır bulunuyor (güvenilir analiz için en az 30 satır gereklidir).`,
      severity: 'high',
      recommendation: 'Daha geniş bir veri seti yükleyerek modellerin eğitilmesini sağlayın.'
    });
    scoreDeduction += 35;
    blocksAnalysis = true;
  }

  // 2. Duplicate rows check
  if (profile.duplicateRowRate > 5) {
    issues.push({
      message: `Veri setinde %${profile.duplicateRowRate} oranında mükerrer/tekrarlı satır tespit edildi.`,
      severity: 'medium',
      recommendation: 'Tekrarlanan satırları temizleyerek veri kalitesini artırın.'
    });
    scoreDeduction += Math.min(15, Math.round(profile.duplicateRowRate));
  }

  // 3. Column checks
  const metricColumns = profile.columns.filter((c) => c.role === 'metric');
  let highNullMetricCount = 0;

  for (const col of profile.columns) {
    // High missing values
    if (col.nullRate > 30) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonunun %${col.nullRate.toFixed(1)}'i boş değer içeriyor.`,
        severity: col.nullRate > 60 ? 'high' : 'medium',
        recommendation: 'Eksik veri doldurma (imputation) uygulayın veya kaynağı denetleyin.'
      });
      scoreDeduction += col.nullRate > 60 ? 12 : 6;
      if (col.role === 'metric') {
        highNullMetricCount++;
      }
    }

    // Constant column
    if (col.isConstant && profile.rowCount > 1) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonu tüm satırlarda tek bir sabit değer içeriyor.`,
        severity: 'low',
        recommendation: 'Bilgi taşımayan sabit kolonları veri setinden çıkarabilirsiniz.'
      });
      scoreDeduction += 4;
    }

    // Excessive cardinality on dimension
    if (col.role === 'dimension' && col.cardinalityRatio > 0.8 && profile.rowCount > 20) {
      issues.push({
        column: col.name,
        message: `'${col.name}' boyutu %${Math.round(col.cardinalityRatio * 100)} oranında benzersiz değer içeriyor.`,
        severity: 'medium',
        recommendation: 'Yüksek kardinalite gruplamayı zorlaştırabilir, kategorileri basitleştirin.'
      });
      scoreDeduction += 6;
    }

    // Outlier density on metrics
    if (col.role === 'metric' && col.outlierRate > 10) {
      issues.push({
        column: col.name,
        message: `'${col.name}' metriğinde %${col.outlierRate.toFixed(1)} oranında IQR aykırı değer bulundu.`,
        severity: 'medium',
        recommendation: 'Uç değerleri inceleyerek veri giriş hatası veya olağandışı hareketleri teyit edin.'
      });
      scoreDeduction += 6;
    }
  }

  // Check if all metrics are mostly null
  if (metricColumns.length > 0 && highNullMetricCount === metricColumns.length && metricColumns.every((c) => c.nullRate > 50)) {
    blocksAnalysis = true;
    issues.push({
      message: 'Veri setindeki tüm sayısal metrik kolonların %50\'den fazlası boş.',
      severity: 'high',
      recommendation: 'Analiz çalıştırılabilmesi için temel metrik kolonlarının doldurulması gerekir.'
    });
  }

  // 4. Date frequency consistency
  for (const dateCol of profile.dateColumns) {
    if (dateCol.frequency === 'irregular') {
      issues.push({
        column: dateCol.name,
        message: `'${dateCol.name}' tarih kolonundaki kayıt aralıkları düzensiz görünüyor.`,
        severity: 'medium',
        recommendation: 'Zaman serisi analizi için veriyi günlük/aylık periyotlarda toplulaştırın.'
      });
      scoreDeduction += 5;
    }
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(100 - scoreDeduction)));

  return {
    score: finalScore,
    issues,
    blocksAnalysis
  };
}
