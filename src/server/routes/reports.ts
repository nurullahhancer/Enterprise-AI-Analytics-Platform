import { Router, Response, NextFunction } from 'express';
import { AuthenticatedRequest } from '../index';
import { analysisScopeError, getCombinedUserDataset } from '../datasets/combined';
import {
  buildAutomaticInsights,
  buildDataProfile,
  buildDatasetSummary,
  buildExportPayload,
  buildMlForecast,
  buildMlInsights
} from '../ml/pipeline';
import { getAnalysisRun } from '../../lib/analysisDb';
import { getDatasetIntelligence } from '../../lib/datasetIntelligenceDb';
import { listManualCostsForDatasets } from '../../lib/manualCostDb';
import { mergeManualCostRules } from '../intelligence/costGaps';
import { runSpecializedAnalysis } from '../intelligence/specialized';
import type { DatasetSummary } from '../ml/pipeline';
import type { DatasetType, SpecializedAnalysisResult } from '../intelligence/types';

const router = Router();

function sendFile(res: Response, payload: ReturnType<typeof buildExportPayload>) {
  const buf = Buffer.from(payload.base64Content, 'base64');
  res.setHeader('Content-Type', payload.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${payload.fileName}"`);
  res.setHeader('Content-Length', buf.length.toString());
  res.send(buf);
}

const DATASET_TYPE_LABELS: Record<DatasetType, string> = {
  insurance: 'Sigorta',
  financial: 'Muhasebe ve Finans',
  sales: 'Satış ve Sipariş',
  hr: 'İnsan Kaynakları',
  inventory: 'Stok ve Envanter',
  operations: 'Operasyon',
  customer_feedback: 'Müşteri Geri Bildirimleri ve Yorumlar',
  churn: 'Müşteri Kaybı',
  generic_tabular: 'Genel Tablo'
};

type ReportRow = { metric: string; value: string | number };

function appendWarnings(rows: ReportRow[], warnings: string[] | undefined) {
  (warnings ?? []).slice(0, 20).forEach((warning, index) => {
    rows.push({ metric: `Uyarı ${index + 1}`, value: warning });
  });
}

export function buildTypedDashboardReportRows(input: {
  datasetCount: number;
  filenames: string[];
  primaryType: DatasetType;
  summary: DatasetSummary;
  analysis: SpecializedAnalysisResult;
}): ReportRow[] {
  const { datasetCount, filenames, primaryType, summary, analysis } = input;
  const rows: ReportRow[] = [
    { metric: 'Veri Turu', value: DATASET_TYPE_LABELS[primaryType] },
    { metric: 'Dosya Sayisi', value: datasetCount },
    { metric: 'Dosyalar', value: filenames.join(', ') },
    { metric: 'Satir Sayisi', value: summary.rowCount },
    { metric: 'Kolon Sayisi', value: summary.columnCount }
  ];

  if (primaryType === 'customer_feedback' && analysis.feedback) {
    const feedback = analysis.feedback;
    const sentimentAvailable = !['unsupported_language', 'unavailable'].includes(feedback.sentimentMethod) && feedback.rowsAnalyzed > 0;
    const textRows = feedback.topicCoverage.matchedRows + feedback.topicCoverage.otherRows;
    rows.push(
      { metric: 'Yorum Sayisi', value: textRows },
      { metric: 'Yorum Metni Kolonu', value: feedback.sourceColumns.text ?? 'Bulunamadi' },
      { metric: 'Puan Kolonu', value: feedback.sourceColumns.score ?? 'Bulunamadi' },
      {
        metric: 'Ortalama Puan',
        value: feedback.averageSentimentScore !== null && feedback.sentimentScoreScale !== null
          ? `${feedback.averageSentimentScore} / ${feedback.sentimentScoreScale}`
          : 'Hesaplanamadi; gecerli puan kolonu yok'
      },
      { metric: 'Duygu Kaniti', value: feedback.sentimentMethod },
      { metric: 'Olumlu Yorum', value: sentimentAvailable ? feedback.sentimentDistribution.positive : 'Hesaplanamadi; yorum dili desteklenmiyor' },
      { metric: 'Notr Yorum', value: sentimentAvailable ? feedback.sentimentDistribution.neutral : 'Hesaplanamadi; yorum dili desteklenmiyor' },
      { metric: 'Olumsuz Yorum', value: sentimentAvailable ? feedback.sentimentDistribution.negative : 'Hesaplanamadi; yorum dili desteklenmiyor' },
      {
        metric: 'En Sik Konu',
        value: feedback.mostMentionedTheme
          ? `${feedback.mostMentionedTheme.theme} (${feedback.mostMentionedTheme.mentionCount} kayit)`
          : feedback.mentionedTieThemes.length > 1
            ? `Esitlik: ${feedback.mentionedTieThemes.join(', ')}`
            : 'Guvenilir konu bulunamadi'
      },
      { metric: 'Konu Kapsami', value: `%${Math.max(0, 100 - feedback.topicCoverage.otherRatioPct).toFixed(1)}` },
      { metric: 'Konu Kaynagi', value: feedback.sourceColumns.topic ?? feedback.taxonomySource }
    );
    appendWarnings(rows, feedback.warnings);
    return rows;
  }

  if (primaryType === 'financial' && analysis.financial) {
    const financial = analysis.financial;
    if (financial.statementSummary) {
      rows.push({ metric: 'Finansal Tablo Turu', value: financial.statementSummary.kind });
      if (financial.statementSummary.period) rows.push({ metric: 'Donem', value: financial.statementSummary.period });
      financial.statementSummary.metrics
        .filter((metric) => metric.value !== null)
        .forEach((metric) => rows.push({ metric: metric.label, value: metric.value! }));
      if (financial.statementSummary.balanceCheck) {
        rows.push({
          metric: 'Denge Kontrolu',
          value: financial.statementSummary.balanceCheck.balanced
            ? 'Dengeli'
            : `Fark: ${financial.statementSummary.balanceCheck.difference}`
        });
      }
    }
    if (financial.transactionSummary) {
      rows.push(
        { metric: 'Islem Sayisi', value: financial.transactionSummary.transactionCount },
        { metric: 'Toplam Islem Tutari', value: financial.transactionSummary.totalProcessedAmount },
        { metric: 'Yon Kapsami', value: `%${financial.transactionSummary.directionCoveragePct.toFixed(1)}` }
      );
      if (financial.transactionSummary.inflowAmount !== null) rows.push({ metric: 'Giris Tutari', value: financial.transactionSummary.inflowAmount });
      if (financial.transactionSummary.outflowAmount !== null) rows.push({ metric: 'Cikis Tutari', value: financial.transactionSummary.outflowAmount });
      if (financial.transactionSummary.netFlow !== null) rows.push({ metric: 'Net Akis', value: financial.transactionSummary.netFlow });
    }
    if (financial.openItemAging) {
      rows.push(
        { metric: 'Acik Belge Yonu', value: financial.openItemAging.direction },
        { metric: 'Vade Kapsami', value: `%${financial.openItemAging.dueDateCoveragePct.toFixed(1)}` }
      );
      if (financial.openItemAging.totalOpen !== null) rows.push({ metric: 'Toplam Acik Bakiye', value: financial.openItemAging.totalOpen });
      if (financial.openItemAging.overdueOpen !== null) rows.push({ metric: 'Vadesi Gecmis Bakiye', value: financial.openItemAging.overdueOpen });
      if (financial.openItemAging.notDueOpen !== null) rows.push({ metric: 'Vadesi Gelmemis Bakiye', value: financial.openItemAging.notDueOpen });
    }
    const documentCount = Object.values(financial.documentCounts).reduce((sum, count) => sum + count, 0);
    const hasInvoiceEvidence = financial.revenueBasis !== 'unknown' || documentCount > 0;
    if (hasInvoiceEvidence) {
      if (financial.totalRevenue !== null) rows.push({ metric: 'Toplam Ciro', value: financial.totalRevenue });
      if (financial.totalCost !== null) rows.push({ metric: 'Toplam Maliyet', value: financial.totalCost });
      if (financial.profitBasis === 'cogs') {
        if (financial.grossProfit !== null) rows.push({ metric: 'Brüt Kâr', value: financial.grossProfit });
        if (financial.grossMarginPct !== null) rows.push({ metric: 'Brüt Kâr Oranı', value: `${financial.grossMarginPct.toFixed(1)}%` });
      } else if (financial.profitBasis === 'purchase_proxy' && financial.salesLessPurchases !== null) {
        rows.push({ metric: 'Satış-Alış Farkı', value: financial.salesLessPurchases });
      }
      if (financial.outputTaxKdv !== null) rows.push({ metric: 'Hesaplanan KDV', value: financial.outputTaxKdv });
      if (financial.inputTaxKdv !== null) rows.push({ metric: 'İndirilecek KDV', value: financial.inputTaxKdv });
      if (financial.netTaxKdv !== null) rows.push({ metric: 'Net KDV', value: financial.netTaxKdv });
      rows.push(
        { metric: 'Maliyet Veri Durumu', value: financial.costDataStatus },
        { metric: 'Maliyet Kapsami', value: `%${financial.costCoveragePct.toFixed(1)}` },
        { metric: 'Satis Faturasi', value: financial.documentCounts.salesInvoices },
        { metric: 'Satis Iadesi', value: financial.documentCounts.salesReturns },
        { metric: 'Alis Faturasi', value: financial.documentCounts.purchaseInvoices },
        { metric: 'Alis Iadesi', value: financial.documentCounts.purchaseReturns },
        { metric: 'Belge Turu Guveni', value: financial.documentTypeCertainty }
      );
    }
    rows.push(
      { metric: 'Para Birimleri', value: financial.currencies.length > 0 ? financial.currencies.join(', ') : 'Belirtilmemis' },
      { metric: 'Para Birimi Durumu', value: financial.currencyStatus.status },
      { metric: 'Kur Kolonu', value: financial.currencyStatus.rateColumnPresent ? 'Var' : 'Yok' },
      { metric: 'Para Birimi Eksik Satir', value: financial.currencyStatus.missingCurrencyRows },
      { metric: 'Kur Eksik Satir', value: financial.currencyStatus.missingRateRows },
      { metric: 'Kur Gecersiz Satir', value: financial.currencyStatus.invalidRateRows }
    );
    if (financial.currencyStatus.status === 'blocked' || financial.currencySummaries.length > 1) {
      financial.currencySummaries.forEach((item) => {
        const label = item.currency ?? 'Belirtilmeyen';
        rows.push({ metric: `${label} Belge Sayisi`, value: item.documentCount });
        rows.push({ metric: `${label} Satis / Gelir`, value: item.totalRevenue });
        if (item.totalCost !== null) rows.push({ metric: `${label} Alis / Gider`, value: item.totalCost });
        if (item.salesLessPurchases !== null) rows.push({ metric: `${label} Satis-Alis Farki`, value: item.salesLessPurchases });
        if (item.outputTax !== null) rows.push({ metric: `${label} Hesaplanan KDV`, value: item.outputTax });
        if (item.inputTax !== null) rows.push({ metric: `${label} Indirilecek KDV`, value: item.inputTax });
        if (item.netTax !== null) rows.push({ metric: `${label} Net KDV`, value: item.netTax });
      });
    }
    appendWarnings(rows, financial.warnings);
    return rows;
  }

  if (primaryType === 'sales' && analysis.sales) {
    const sales = analysis.sales;
    if (sales.totalSales !== null) rows.push({ metric: 'Toplam Satis', value: sales.totalSales });
    rows.push({ metric: 'Siparis Sayisi', value: sales.totalOrders });
    if (sales.averageOrderValue !== null) rows.push({ metric: 'Ortalama Siparis Degeri', value: sales.averageOrderValue });
    if (sales.commerceSummary.returnOrderRatePct !== null) rows.push({ metric: 'Iade Siparis Orani', value: `${sales.commerceSummary.returnOrderRatePct.toFixed(1)}%` });
    appendWarnings(rows, sales.warnings);
    return rows;
  }

  // Genel ve desteklenmeyen alanlarda yalnızca doğrudan gözlenen dosya
  // kapsamı raporlanır. "Toplam değer", "iade" veya "kâr" uydurulmaz.
  return rows;
}

router.get('/download', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const type = typeof req.query.type === 'string' ? req.query.type : 'dashboard';
    if (!['dashboard', 'insights', 'prediction', 'quality', 'analysis', 'table'].includes(type)) {
      return res.status(400).json({ error: { code: 'INVALID_REPORT_TYPE', message: 'Geçersiz rapor tipi.' } });
    }
    if (type === 'analysis') {
      const analysisId = typeof req.query.analysisId === 'string' ? req.query.analysisId : '';
      if (!analysisId) {
        return res.status(400).json({ error: { code: 'ANALYSIS_ID_REQUIRED', message: 'Analiz raporu için analiz kimliği gereklidir.' } });
      }
      const run = await getAnalysisRun(req.organization!.organization_id, analysisId);
      if (!run) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Analiz kaydı bulunamadı.' } });
      const result = run.result as Record<string, any>;
      const forecast = result.forecast as Record<string, any> | null | undefined;
      const rows: Array<{ metric: string; value: string | number }> = [
        { metric: 'Analiz Kimliği', value: run.id },
        { metric: 'Veri Kapsamı', value: run.datasetFilename },
        { metric: 'Veri Seti Kimlikleri', value: run.datasetIds.join(', ') },
        { metric: 'Hedef Kolon', value: run.targetColumn || result.target_column || 'Otomatik' },
        { metric: 'Tahmin Ufku', value: run.periods },
        { metric: 'Model', value: forecast?.model || 'Tahmin modeli üretilemedi' },
        { metric: 'Seçilen Model', value: forecast?.metrics?.selected_model || 'Model karşılaştırması uygulanmadı' },
        { metric: 'Model Seçim Ölçütü', value: forecast?.metrics?.selection_metric || 'Yok' },
        { metric: 'Doğrulama Güveni', value: `${(Number(forecast?.confidence || 0) * 100).toFixed(1)}%` },
        { metric: 'Doğrulama Yöntemi', value: forecast?.metrics?.validation_method || 'Yok' },
        { metric: 'Eğitim Satırı', value: forecast?.metrics?.train_rows ?? 0 },
        { metric: 'Test Satırı', value: forecast?.metrics?.test_rows ?? 0 },
        { metric: 'MAE', value: forecast?.metrics?.mae ?? 'Hesaplanamadı' },
        { metric: 'RMSE', value: forecast?.metrics?.rmse ?? 'Hesaplanamadı' },
        { metric: 'R²', value: forecast?.metrics?.r2 ?? 'Hesaplanamadı' },
        { metric: 'SMAPE', value: forecast?.metrics?.smape ?? 'Hesaplanamadı' },
        { metric: 'Anomali Sayısı', value: result.anomalies?.metrics?.anomaly_count ?? 0 },
        { metric: 'Segment Sayısı', value: result.segments?.metrics?.segments ?? 0 }
      ];
      (Array.isArray(forecast?.metrics?.candidate_metrics) ? forecast.metrics.candidate_metrics : []).slice(0, 10).forEach((candidate: Record<string, unknown>) => {
        rows.push({
          metric: `Model Adayı #${String(candidate.rank ?? '')} ${String(candidate.label || candidate.model || '')}`,
          value: `MAE=${String(candidate.mae ?? '')}; RMSE=${String(candidate.rmse ?? '')}; SMAPE=${String(candidate.smape ?? '')}; seçildi=${candidate.selected === true ? 'evet' : 'hayır'}`
        });
      });
      (Array.isArray(result.warnings) ? result.warnings : []).slice(0, 20).forEach((warning: unknown, index: number) => {
        rows.push({ metric: `Veri/Model Uyarısı ${index + 1}`, value: String(warning) });
      });
      (Array.isArray(forecast?.data) ? forecast.data : []).slice(0, 24).forEach((point: Record<string, unknown>) => {
        rows.push({
          metric: `Tahmin ${String(point.date || point.row || '')}`,
          value: `değer=${String(point.predicted ?? '')}; alt=${String(point.lower ?? '')}; üst=${String(point.upper ?? '')}`
        });
      });
      if (run.interpretation) rows.push({ metric: 'AI Yorumu', value: run.interpretation });
      return sendFile(res, buildExportPayload(`Dogrulanmis Analiz Raporu - ${run.datasetFilename}`, rows));
    }
    const dataset = await getCombinedUserDataset(req.organization!.organization_id);
    if (!dataset) {
      return res.status(404).json({ error: await analysisScopeError(req.organization!.organization_id) });
    }

    if (type === 'table') {
      // Özet rapor değil, Sonuçlar ekranındaki analiz kapsamının birebir
      // tablosu. UTF-8 BOM, Türkçe karakterlerin Excel'de bozulmasını önler.
      const csv = Buffer.from(`\uFEFF${dataset.file_content}`, 'utf8');
      const baseName = dataset.filename
        .replace(/\.[^.]+$/, '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 100) || 'veri-tablosu';
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}-tam-tablo.csv"`);
      res.setHeader('Content-Length', csv.length.toString());
      return res.send(csv);
    }

    if (type === 'insights') {
      const profile = buildDataProfile(dataset.file_content);
      const ml = buildMlInsights(dataset.file_content, dataset.filename);
      const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
      const insights = buildAutomaticInsights(profile, ml, summary);
      return sendFile(
        res,
        buildExportPayload(
          'Otomatik Icgöru Raporu',
          insights.items.map((item) => ({ metric: `${item.title} (${item.severity})`, value: item.description }))
        )
      );
    }

    if (type === 'dashboard') {
      const summary = buildDatasetSummary(dataset.file_content, dataset.filename);
      const intelligence = await getDatasetIntelligence(req.organization!.organization_id, String(dataset.anchorDatasetId));
      const primaryType: DatasetType = intelligence?.classification.primaryType ?? 'generic_tabular';
      const manualCostEntries = await listManualCostsForDatasets(req.organization!.organization_id, dataset.datasetIds);
      const { rules: manualCosts } = mergeManualCostRules(manualCostEntries.values());
      const analysis = runSpecializedAnalysis(
        dataset.file_content,
        primaryType,
        undefined,
        { manualCosts, asOfDate: new Date().toISOString().slice(0, 10) },
        intelligence?.semanticMapping
      );
      return sendFile(res, buildExportPayload(
        `Dashboard Raporu - ${dataset.filename}`,
        buildTypedDashboardReportRows({
          datasetCount: dataset.dataset_count,
          filenames: dataset.filenames,
          primaryType,
          summary,
          analysis
        })
      ));
    }

    if (type === 'prediction') {
      const forecast = buildMlForecast(dataset.file_content, dataset.filename);
      // İndirilen rapor çoğu zaman başkasına gösterilir (muhasebeci, ortak,
      // banka). Sayının ne olduğu ve neyin garantisi olmadığı **dosyanın
      // içinde** yazmalı; ekranda kalan bir uyarı raporla birlikte gitmez.
      const rows: Array<{ metric: string; value: string | number }> = [
        { metric: 'Degerlendirme', value: forecast.readiness.headline },
        { metric: 'Hedef Kolon', value: forecast.targetColumn || 'Sayısal hedef bulunamadı' },
        { metric: 'Zaman Ekseni', value: forecast.readiness.dateColumn || 'Tarih kolonu yok; satır sırası kullanıldı' },
        { metric: 'Gecmis Nokta Sayisi', value: `${forecast.readiness.timePoints} nokta (${forecast.readiness.periodLabel} bazinda)` },
        { metric: 'Model', value: forecast.model },
        { metric: 'Gecmise Uyum', value: `${forecast.accuracy.toFixed(1)}%` },
        { metric: 'Bu Oran Nedir', value: 'Gecmis verideki dalgalanmaya uyum olcusudur; gelecekteki isabet orani DEGILDIR.' },
        { metric: 'MAE', value: forecast.metrics.mae },
        { metric: 'RMSE', value: forecast.metrics.rmse },
        { metric: 'R²', value: forecast.metrics.r2 },
        { metric: 'Anomali Sayısı', value: forecast.anomalies.length }
      ];
      forecast.readiness.requirements.forEach((madde, index) => {
        rows.push({ metric: `Dikkat ${index + 1}`, value: madde });
      });
      forecast.readiness.caveats.forEach((madde, index) => {
        rows.push({ metric: `Sinir ${index + 1}`, value: madde });
      });
      forecast.forecast.slice(0, 24).forEach((point) => {
        rows.push({ metric: `Tahmin ${point.row}`, value: point.predicted });
      });
      return sendFile(res, buildExportPayload(`Tahmin ve Anomali Raporu - ${dataset.filename}`, rows));
    }

    const profile = buildDataProfile(dataset.file_content);
    const qualityRows: Array<{ metric: string; value: string | number }> = [
      { metric: 'Dosya Sayısı', value: dataset.dataset_count },
      { metric: 'Satır Sayısı', value: profile.rowCount },
      { metric: 'Kolon Sayısı', value: profile.columnCount },
      { metric: 'Veri Türü', value: profile.datasetType }
    ];
    profile.columns.forEach((column) => {
      qualityRows.push({
        metric: `${column.name} / kalite`,
        value: `tür=${column.type}; boş=%${column.nullRate}; benzersiz=${column.uniqueCount}`
      });
    });
    return sendFile(res, buildExportPayload(`Veri Kalite Raporu - ${dataset.filename}`, qualityRows));
  } catch (err) {
    next(err);
  }
});

router.post('/export', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { title, rows } = req.body;
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 10_000) {
      return res.status(400).json({ error: 'Rapor icin veri bulunamadi.' });
    }
    res.json(buildExportPayload(String(title || 'Rapor'), rows));
  } catch (err) {
    next(err);
  }
});

export default router;
