import { parseCsvShared, normalizeLabel, columnToNumbers, columnToDates } from '../../ml/parser';
import type { FinancialSpecializedAnalysis, FinancialStatementSummary, SemanticColumnMapping } from '../types';
import { semanticColumnIndex } from '../semanticMapper';

/**
 * Muhasebe/finans veri setleri için deterministik hesaplama motoru.
 *
 * Tasarım kuralı: **veri yoksa metrik de yoktur.** Sonuç doğrudan LLM'e
 * "sunucuda hesaplanmış kanıt" olarak veriliyor; bu yüzden eksik maliyet
 * verisini 0 sayıp %100 brüt marj üretmek yerine ilgili alanlar `null` döner
 * ve nedeni `warnings` içine yazılır.
 *
 * Sayı ve tarih ayrıştırması `ml/parser`'ın test edilmiş yardımcılarına
 * devredilmiştir; bu modül kendi ayrıştırıcısını yazmaz (eski yerel
 * `parseNum`, "10.5" değerini binlik ayracı sanıp 105'e çeviriyordu).
 */

export type ColumnRole =
  | 'revenueNet' | 'revenueGross' | 'cost' | 'costType'
  | 'taxRate' | 'taxAmount' | 'documentDate' | 'paymentDate'
  | 'currency' | 'exchangeRate' | 'quantity';

export interface ColumnMatch {
  index: number;
  header: string;
}

/**
 * Kolon eşleştirme, ilk eşleşen kelimeyi değil **en spesifik** kalıbı seçer:
 * "kdv_orani" ile "kdv_tutari" arasındaki fark büyüklük tahminiyle değil
 * kolon adıyla çözülür, çünkü 90 TL matrah üzerindeki 18 TL'lik KDV tutarı
 * büyüklük bakımından bir orandan ayırt edilemez.
 */
const COLUMN_PATTERNS: Array<{ role: ColumnRole; patterns: RegExp[] }> = [
  {
    role: 'exchangeRate',
    patterns: [/^kur$/, /^kur_?degeri$/, /^doviz_?kuru$/, /^exchange_?rate$/, /^fx_?rate$/, /^conversion_?rate$/, /^currency_?rate$/, /^rate$/, /doviz_kur/]
  },
  {
    role: 'currency',
    patterns: [/^para_?birimi$/, /^doviz(_?cinsi|_?kodu|_?turu)?$/, /^hareket_?para_?birimi$/, /^belge_?para_?birimi$/, /^currency$/, /^currency_?code$/, /^transaction_?currency(_?code)?$/, /^document_?currency(_?code)?$/, /^invoice_?currency$/, /^source_?currency_?code$/, /^ccy$/, /para_birim/]
  },
  {
    role: 'paymentDate',
    patterns: [/^tahsilat_?tarihi?$/, /^odeme_?tarihi?$/, /^tediye_?tarihi?$/, /^kapama_?tarihi?$/, /^payment_?date$/, /^settlement_?date$/, /^clearing_?date$/, /^cleared_?date$/, /^receipt_?date$/, /^paid_?date$/, /^paid_?at$/, /tahsil_tarih/, /odendi_tarih/]
  },
  {
    role: 'documentDate',
    patterns: [/^tarih$/, /^belge_?tarihi?$/, /^fatura_?tarihi?$/, /^islem_?tarihi?$/, /^hareket_?tarihi?$/, /^muhasebe_?tarihi?$/, /^yevmiye_?tarihi?$/, /^deftere_?nakil_?tarihi?$/, /^date$/, /^invoice_?date$/, /^bill_?date$/, /^issue_?date$/, /^posting_?date$/, /^transaction_?date$/, /^entry_?date$/, /^accounting_?date$/, /^ledger_?date$/, /^effective_?date$/, /tarih/, /date/]
  },
  {
    role: 'taxRate',
    patterns: [/^kdv_?orani?$/, /^vergi_?orani?$/, /^tevkifat_?orani?$/, /^stopaj_?orani?$/, /^tax_?rate$/, /^vat_?rate$/, /^sales_?tax_?rate$/, /^gst_?rate$/, /^withholding_?tax_?rate$/, /^tax_?(percent|percentage)$/, /kdv_oran/, /vergi_oran/, /tax_rate/, /kdv_?%$/]
  },
  {
    role: 'taxAmount',
    patterns: [/^kdv_?tutari?$/, /^hesaplanan_?kdv$/, /^indirilecek_?kdv$/, /^kdv$/, /^vergi_?tutari?$/, /^tevkifat_?tutari?$/, /^stopaj_?tutari?$/, /^tax_?amount$/, /^tax_?total$/, /^total_?tax$/, /^vat$/, /^vat_?amount$/, /^sales_?tax$/, /^sales_?tax_?amount$/, /^gst$/, /^gst_?amount$/, /^withholding_?tax_?amount$/, /^input_?tax$/, /^output_?tax$/, /kdv_tutar/, /vergi_tutar/, /tax_amount/]
  },
  {
    role: 'costType',
    patterns: [/^gider_?turu$/, /^maliyet_?turu$/, /^cost_?type$/, /^expense_?type$/, /^cost_?classification$/, /gider_tur/, /maliyet_tur/, /cost_type/]
  },
  {
    // Miktar, yalnızca BİRİM maliyet girildiğinde kullanılır: satır maliyeti
    // birim maliyet × miktar olur. Kolon yoksa birim maliyet uygulanamaz ve
    // bu, uydurma bir miktar varsaymak yerine açıkça bildirilir.
    role: 'quantity',
    patterns: [/^miktar$/, /^adet$/, /^adedi?$/, /^quantity$/, /^qty$/, /^birim_?sayisi$/, /^satis_?adedi?$/, /miktar/, /^adet_/, /quantity/]
  },
  {
    role: 'cost',
    patterns: [/^maliyet$/, /^gider$/, /^satislarin_?maliyeti$/, /^satilan_?malin_?maliyeti$/, /^faaliyet_?giderleri?$/, /^toplam_?giderler?$/, /^cost$/, /^expense$/, /^alis_?fiyati?$/, /^cogs$/, /^cost_?of_?goods_?sold$/, /^cost_?of_?revenue$/, /^cost_?of_?sales$/, /^total_?cost$/, /^total_?expenses?$/, /^expense_?amount$/, /^operating_?costs?$/, /^operating_?expenses?$/, /^opex$/, /^direct_?cost$/, /^purchase_?amount$/, /maliyet/, /gider/, /^cost_/, /expense/, /alis_fiyat/]
  },
  {
    role: 'revenueNet',
    patterns: [/^matrah$/, /^kdv_?matrahi?$/, /^vergi_?matrahi?$/, /^kdv_?haric_?tutar$/, /^vergiler_?haric_?toplam$/, /^mal_?hizmet_?toplam_?tutari?$/, /^net_?matrah$/, /^net_?satislar?$/, /^tax_?base$/, /^taxable_?(amount|value)$/, /^net_?sales$/, /^net_?revenue$/, /^sales_?ex_?tax$/, /^amount_?excluding_?tax$/, /^amount_?before_?tax$/, /^line_?extension_?amount$/, /^sub_?total$/, /matrah/, /kdv_haric/]
  },
  {
    role: 'revenueGross',
    patterns: [
      /^ciro$/, /^gelir$/, /^revenue$/, /^sales_?revenue$/, /^service_?revenue$/, /^gross_?revenue$/,
      /^income$/, /^income_?amount$/, /^turnover$/, /^net_?turnover$/, /^operating_?revenue$/, /^total_?income$/, /^satis(_tutari?)?$/, /^net_?tutar$/, /^toplam_?tutar$/,
      /^genel_?toplam$/, /^belge_?toplami?$/, /^fatura_?toplami?$/, /^odenecek_?tutar$/, /^total(_amount)?$/, /^gross_?amount$/, /^invoice_?total$/, /^payable_?amount$/, /^odenen(_tutar)?$/, /^tutar$/,
      /^ciro/, /^gelir/, /revenue/, /net_tutar/, /toplam_tutar/, /^satis/
    ]
  }
];

/**
 * `normalizeLabel` alfanümerik olmayan her şeyi boşluğa çevirir ("kdv_orani"
 * → "kdv orani"). Kalıpları okunur tutmak için boşlukları alt çizgiye geri
 * çeviriyoruz. Eski sürüm bunu atladığı için `includes('net_tutar')` gibi
 * kontroller hiçbir zaman eşleşmiyordu.
 */
export function canonicalHeader(raw: string): string {
  return normalizeLabel(raw).replace(/\s+/g, '_');
}

/**
 * Kolon eşleştirmesi dışa açıktır: eksik maliyet analizinin motorla AYNI
 * kolonları görmesi gerekir. İki ayrı eşleştirme yazmak, kullanıcının
 * "eksik" diye gördüğü satırlarla motorun eksik saydığı satırların
 * birbirini tutmamasına yol açardı.
 */
export function matchFinancialColumns(headers: string[]): Partial<Record<ColumnRole, ColumnMatch>> {
  const found: Partial<Record<ColumnRole, ColumnMatch>> = {};
  const taken = new Set<number>();

  for (const { role, patterns } of COLUMN_PATTERNS) {
    for (const pattern of patterns) {
      const index = headers.findIndex((header, position) => !taken.has(position) && pattern.test(header));
      if (index !== -1) {
        found[role] = { index, header: headers[index] };
        taken.add(index);
        break;
      }
    }
  }
  return found;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function monthKeyOf(date: Date | null): string | null {
  if (!date) return null;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

type TransactionSummary = NonNullable<FinancialSpecializedAnalysis['transactionSummary']>;

type StatementMetric = FinancialStatementSummary['metrics'][number];

/**
 * Finans dosyalarının hepsi satış listesi değildir. Mizanı, bilançoyu veya
 * sabit kıymet listesini ciro motoruna zorlamak hem anlamsız uyarılar hem de
 * yanlış toplamlar üretir. Bu katman başlıklardan tablo türünü belirler ve
 * yalnızca o tablonun tanımlı metriklerini hesaplar.
 */
function analyzeFinancialStatement(
  rawHeaders: string[],
  headers: string[],
  body: string[][]
): { summary: FinancialStatementSummary; currencies: string[]; reportingCurrency: string | null } | null {
  const nonEmptyRows = body.filter((row) => row.some((cell) => String(cell ?? '').trim()));
  if (nonEmptyRows.length === 0) return null;

  const find = (...patterns: RegExp[]): number => headers.findIndex((header) => patterns.some((pattern) => pattern.test(header)));
  const values = (index: number): Array<number | null> => index < 0
    ? []
    : columnToNumbers(nonEmptyRows.map((row) => row[index] ?? ''));
  const sum = (index: number): number | null => {
    if (index < 0) return null;
    const parsed = values(index).filter((value): value is number => value !== null && Number.isFinite(value));
    return parsed.length > 0 ? round2(parsed.reduce((total, value) => total + value, 0)) : null;
  };
  const latest = (index: number): number | null => {
    if (index < 0) return null;
    const parsed = values(index);
    for (let cursor = parsed.length - 1; cursor >= 0; cursor -= 1) {
      if (parsed[cursor] !== null) return round2(parsed[cursor]!);
    }
    return null;
  };
  const distinctCount = (index: number): number | null => index < 0
    ? null
    : new Set(nonEmptyRows.map((row) => String(row[index] ?? '').trim()).filter(Boolean)).size;
  const metric = (
    key: string,
    label: string,
    index: number,
    aggregation: StatementMetric['aggregation'] = 'sum',
    format: StatementMetric['format'] = 'currency',
    explicitValue?: number | null
  ): StatementMetric => ({
    key,
    label,
    value: explicitValue !== undefined ? explicitValue : aggregation === 'latest' ? latest(index) : sum(index),
    sourceColumn: index < 0 ? null : rawHeaders[index],
    aggregation,
    format
  });

  const currencyIndex = find(/^para_birimi$/, /^doviz(_cinsi|_kodu)?$/, /^currency(_code)?$/, /^transaction_currency$/);
  const currencies = currencyIndex < 0 ? [] : [...new Set(nonEmptyRows
    .map((row) => String(row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR'))
    .filter(Boolean))].sort();
  const reportingCurrency = currencies.length === 1 ? currencies[0] : null;
  const mixedCurrencies = currencies.length > 1;
  const warnings: string[] = [];
  if (mixedCurrencies) {
    warnings.push(`KARISIK_PARA_BIRIMI: ${currencies.join(', ')} aynı tabloda ve kur bilgisi olmadan birleştirilemez; parasal özetler gösterilmedi.`);
  }

  const periodIndex = find(/^donem$/, /^rapor_donemi$/, /^mali_donem$/, /^fiscal_period$/, /^reporting_period$/, /^period$/, /^tarih$/, /^date$/);
  const period = periodIndex < 0
    ? null
    : [...nonEmptyRows].reverse().map((row) => String(row[periodIndex] ?? '').trim()).find(Boolean) ?? null;
  const accountIndex = find(
    /^hesap_kodu$/, /^muhasebe_hesabi$/, /^cari(_hesap)?_kodu$/, /^musteri_kodu$/, /^tedarikci_kodu$/,
    /^account_code$/, /^gl_account$/, /^main_account$/, /^ledger_account$/, /^customer_account$/, /^vendor_account$/
  );

  const openingDebit = find(/^acilis_borc$/, /^opening_debit(_balance)?$/);
  const openingCredit = find(/^acilis_alacak$/, /^opening_credit(_balance)?$/);
  const periodDebit = find(/^donem(_ici)?_borc$/, /^period_debit$/, /^debit_turnover$/, /^toplam_borc$/, /^total_debit$/);
  const periodCredit = find(/^donem(_ici)?_alacak$/, /^period_credit$/, /^credit_turnover$/, /^toplam_alacak$/, /^total_credit$/);
  const closingDebit = find(/^kapanis_borc$/, /^closing_debit(_balance)?$/);
  const closingCredit = find(/^kapanis_alacak$/, /^closing_credit(_balance)?$/);
  const closingBalance = find(/^kapanis_bakiye(si)?$/, /^closing_balance$/, /^ending_balance$/);

  let kind: FinancialStatementSummary['kind'] | null = null;
  let label = '';
  let metrics: StatementMetric[] = [];
  let balanceCheck: FinancialStatementSummary['balanceCheck'] = null;

  if (openingDebit >= 0 || openingCredit >= 0 || periodDebit >= 0 || periodCredit >= 0 || closingDebit >= 0 || closingCredit >= 0) {
    kind = 'trial_balance';
    label = 'Mizan Özeti';
    metrics = [
      metric('accountCount', 'Hesap Sayısı', accountIndex, 'count', 'number', distinctCount(accountIndex)),
      metric('openingDebit', 'Açılış Borç', openingDebit),
      metric('openingCredit', 'Açılış Alacak', openingCredit),
      metric('periodDebit', 'Dönem Borç', periodDebit),
      metric('periodCredit', 'Dönem Alacak', periodCredit),
      metric('closingDebit', 'Kapanış Borç', closingDebit),
      metric('closingCredit', 'Kapanış Alacak', closingCredit),
      metric('closingBalance', 'Kapanış Bakiye', closingBalance)
    ].filter((item) => item.value !== null);
    const left = sum(periodDebit >= 0 ? periodDebit : closingDebit);
    const right = sum(periodCredit >= 0 ? periodCredit : closingCredit);
    if (left !== null && right !== null) {
      const difference = round2(left - right);
      balanceCheck = { leftLabel: periodDebit >= 0 ? 'Dönem Borç' : 'Kapanış Borç', rightLabel: periodCredit >= 0 ? 'Dönem Alacak' : 'Kapanış Alacak', difference, balanced: Math.abs(difference) < 0.01 };
    }
  }

  const totalAssets = find(/^toplam_varliklar$/, /^aktif_toplami$/, /^total_assets$/);
  const currentAssets = find(/^donen_varliklar$/, /^current_assets$/);
  const nonCurrentAssets = find(/^duran_varliklar$/, /^non_?current_assets$/, /^fixed_assets$/);
  const totalLiabilities = find(/^toplam_yukumlulukler$/, /^pasif_toplami$/, /^total_liabilities$/);
  const currentLiabilities = find(/^kisa_vadeli_(yukumlulukler|yabanci_kaynaklar)$/, /^current_liabilities$/);
  const nonCurrentLiabilities = find(/^uzun_vadeli_(yukumlulukler|yabanci_kaynaklar)$/, /^non_?current_liabilities$/);
  const equity = find(/^ozkaynaklar$/, /^oz_sermaye$/, /^equity$/, /^shareholders_equity$/, /^owners_equity$/);
  if (!kind && (totalAssets >= 0 || (currentAssets >= 0 && equity >= 0))) {
    kind = 'balance_sheet';
    label = 'Bilanço Özeti';
    const assetValue = latest(totalAssets) ?? ((latest(currentAssets) ?? 0) + (latest(nonCurrentAssets) ?? 0));
    const liabilityValue = latest(totalLiabilities) ?? ((latest(currentLiabilities) ?? 0) + (latest(nonCurrentLiabilities) ?? 0));
    const equityValue = latest(equity);
    metrics = [
      metric('totalAssets', 'Toplam Varlıklar', totalAssets, 'latest', 'currency', assetValue),
      metric('currentAssets', 'Dönen Varlıklar', currentAssets, 'latest'),
      metric('nonCurrentAssets', 'Duran Varlıklar', nonCurrentAssets, 'latest'),
      metric('totalLiabilities', 'Toplam Yükümlülükler', totalLiabilities, 'latest', 'currency', liabilityValue),
      metric('equity', 'Özkaynaklar', equity, 'latest')
    ].filter((item) => item.value !== null);
    if (assetValue !== null && equityValue !== null) {
      const difference = round2(assetValue - liabilityValue - equityValue);
      balanceCheck = { leftLabel: 'Varlıklar', rightLabel: 'Yükümlülükler + Özkaynaklar', difference, balanced: Math.abs(difference) < 0.01 };
    }
  }

  const acquisitionCost = find(/^edinme_maliyeti$/, /^iktisap_bedeli$/, /^maliyet_bedeli$/, /^acquisition_cost$/, /^asset_cost$/, /^original_cost$/);
  const accumulatedDepreciation = find(/^birikmis_amortisman(_tutari)?$/, /^accumulated_depreciation$/);
  const netBookValue = find(/^net_defter_degeri$/, /^defter_degeri$/, /^net_book_value$/, /^carrying_amount$/);
  const assetId = find(/^varlik_kodu$/, /^demirbas_kodu$/, /^asset_id$/, /^asset_code$/, /^fixed_asset_number$/);
  if (!kind && acquisitionCost >= 0 && (accumulatedDepreciation >= 0 || netBookValue >= 0)) {
    kind = 'fixed_assets';
    label = 'Sabit Kıymet Özeti';
    const cost = sum(acquisitionCost);
    const depreciation = sum(accumulatedDepreciation);
    const net = sum(netBookValue) ?? (cost !== null && depreciation !== null ? round2(cost - depreciation) : null);
    metrics = [
      metric('assetCount', 'Varlık Sayısı', assetId, 'count', 'number', distinctCount(assetId) ?? nonEmptyRows.length),
      metric('acquisitionCost', 'Edinme Maliyeti', acquisitionCost),
      metric('accumulatedDepreciation', 'Birikmiş Amortisman', accumulatedDepreciation),
      metric('netBookValue', 'Net Defter Değeri', netBookValue, 'sum', 'currency', net)
    ].filter((item) => item.value !== null);
  }

  const netSales = find(/^net_satislar$/, /^net_sales$/, /^net_revenue$/, /^sales_revenue$/);
  const cogs = find(/^satislarin_maliyeti$/, /^satilan_malin_maliyeti$/, /^cost_of_goods_sold$/, /^cost_of_sales$/, /^cogs$/);
  const opex = find(/^faaliyet_giderleri$/, /^operating_expenses$/, /^opex$/);
  const netProfit = find(/^net_kar(_zarar)?$/, /^donem_net_kari?$/, /^net_profit$/, /^net_income$/, /^profit_after_tax$/);
  if (!kind && netSales >= 0 && (cogs >= 0 || opex >= 0 || netProfit >= 0)) {
    kind = 'income_statement';
    label = 'Gelir Tablosu Özeti';
    const sales = sum(netSales);
    const goods = sum(cogs);
    const expenses = sum(opex);
    const derivedNet = sales !== null && goods !== null && expenses !== null ? round2(sales - goods - expenses) : null;
    metrics = [
      metric('netSales', 'Net Satışlar', netSales),
      metric('costOfSales', 'Satışların Maliyeti', cogs),
      metric('operatingExpenses', 'Faaliyet Giderleri', opex),
      metric('netProfit', 'Net Kâr / Zarar', netProfit, 'sum', 'currency', sum(netProfit) ?? derivedNet)
    ].filter((item) => item.value !== null);
  }

  const operatingCash = find(/^faaliyetlerden_nakit_akisi$/, /^operating_cash_flow$/, /^cash_flow_from_operating_activities$/);
  const investingCash = find(/^yatirimlardan_nakit_akisi$/, /^investing_cash_flow$/, /^cash_flow_from_investing_activities$/);
  const financingCash = find(/^finansmandan_nakit_akisi$/, /^financing_cash_flow$/, /^cash_flow_from_financing_activities$/);
  const endingCash = find(/^donem_sonu_nakit$/, /^ending_cash$/, /^cash_and_cash_equivalents_end$/);
  if (!kind && operatingCash >= 0 && (investingCash >= 0 || financingCash >= 0 || endingCash >= 0)) {
    kind = 'cash_flow_statement';
    label = 'Nakit Akış Tablosu Özeti';
    metrics = [
      metric('operatingCashFlow', 'Faaliyet Nakit Akışı', operatingCash),
      metric('investingCashFlow', 'Yatırım Nakit Akışı', investingCash),
      metric('financingCashFlow', 'Finansman Nakit Akışı', financingCash),
      metric('endingCash', 'Dönem Sonu Nakit', endingCash, 'latest')
    ].filter((item) => item.value !== null);
  }

  const outputTax = find(/^hesaplanan_kdv$/, /^output_tax$/, /^output_vat$/, /^vat_payable$/);
  const inputTax = find(/^indirilecek_kdv$/, /^input_tax$/, /^input_vat$/, /^vat_receivable$/);
  const taxableBase = find(/^vergi_matrahi$/, /^kdv_matrahi$/, /^taxable_base$/, /^tax_base$/);
  if (!kind && outputTax >= 0 && inputTax >= 0) {
    kind = 'tax_report';
    label = 'Vergi / KDV Özeti';
    const payable = round2((sum(outputTax) ?? 0) - (sum(inputTax) ?? 0));
    metrics = [
      metric('taxableBase', 'Vergi Matrahı', taxableBase),
      metric('outputTax', 'Hesaplanan KDV', outputTax),
      metric('inputTax', 'İndirilecek KDV', inputTax),
      metric('taxPayable', 'Ödenecek / Devreden KDV', -1, 'difference', 'currency', payable)
    ].filter((item) => item.value !== null);
  }

  // Bazı ERP'ler finansal tabloları geniş kolonlar yerine dikey
  // `Kalem,Tutar` biçiminde dışa aktarır. Tek başına "Tutar" kolonunu ciro
  // saymak, varlık + borç + özkaynak satırlarını gelir diye toplardı.
  const lineIndex = find(/^kalem$/, /^hesap_kalemi$/, /^tablo_kalemi$/, /^hesap_adi$/, /^line_item$/, /^statement_line$/, /^account_name$/);
  const lineAmountIndex = find(/^tutar$/, /^cari_donem$/, /^current_period$/, /^current_year$/, /^amount$/);
  if (!kind && lineIndex >= 0 && lineAmountIndex >= 0) {
    const amountValues = values(lineAmountIndex);
    const lineValue = (...patterns: RegExp[]): number | null => {
      for (let index = nonEmptyRows.length - 1; index >= 0; index -= 1) {
        const line = normalizeLabel(nonEmptyRows[index][lineIndex] ?? '').replace(/\s+/g, '_');
        if (patterns.some((pattern) => pattern.test(line)) && amountValues[index] !== null) return round2(amountValues[index]!);
      }
      return null;
    };
    const verticalAssets = lineValue(/^toplam_varliklar$/, /^aktif_toplami$/, /^total_assets$/);
    const verticalLiabilities = lineValue(/^toplam_yukumlulukler$/, /^total_liabilities$/);
    const verticalEquity = lineValue(/^ozkaynaklar$/, /^oz_sermaye$/, /^equity$/, /^shareholders_equity$/);
    const verticalPassive = lineValue(/^pasif_toplami$/, /^total_liabilities_and_equity$/);
    if (verticalAssets !== null && (verticalPassive !== null || verticalLiabilities !== null || verticalEquity !== null)) {
      kind = 'balance_sheet';
      label = 'Bilanço Özeti';
      const right = verticalPassive ?? round2((verticalLiabilities ?? 0) + (verticalEquity ?? 0));
      const difference = round2(verticalAssets - right);
      metrics = [
        metric('totalAssets', 'Toplam Varlıklar', lineAmountIndex, 'latest', 'currency', verticalAssets),
        metric('totalLiabilities', 'Toplam Yükümlülükler', lineAmountIndex, 'latest', 'currency', verticalLiabilities),
        metric('equity', 'Özkaynaklar', lineAmountIndex, 'latest', 'currency', verticalEquity),
        metric('liabilitiesAndEquity', 'Pasif Toplamı', lineAmountIndex, 'latest', 'currency', right)
      ].filter((item) => item.value !== null);
      balanceCheck = { leftLabel: 'Varlıklar', rightLabel: 'Yükümlülükler + Özkaynaklar', difference, balanced: Math.abs(difference) < 0.01 };
    } else {
      const verticalSales = lineValue(/^net_satislar$/, /^net_sales$/, /^net_revenue$/, /^sales_revenue$/);
      const verticalCogs = lineValue(/^satislarin_maliyeti$/, /^satilan_malin_maliyeti$/, /^cost_of_goods_sold$/, /^cost_of_sales$/, /^cogs$/);
      const verticalOpex = lineValue(/^faaliyet_giderleri$/, /^operating_expenses$/, /^opex$/);
      const verticalProfit = lineValue(/^net_kar(_zarar)?$/, /^donem_net_kari?$/, /^net_profit$/, /^net_income$/);
      if (verticalSales !== null && (verticalCogs !== null || verticalOpex !== null || verticalProfit !== null)) {
        kind = 'income_statement';
        label = 'Gelir Tablosu Özeti';
        const derivedProfit = verticalProfit ?? (
          verticalCogs !== null && verticalOpex !== null
            ? round2(verticalSales - verticalCogs - verticalOpex)
            : null
        );
        metrics = [
          metric('netSales', 'Net Satışlar', lineAmountIndex, 'latest', 'currency', verticalSales),
          metric('costOfSales', 'Satışların Maliyeti', lineAmountIndex, 'latest', 'currency', verticalCogs),
          metric('operatingExpenses', 'Faaliyet Giderleri', lineAmountIndex, 'latest', 'currency', verticalOpex),
          metric('netProfit', 'Net Kâr / Zarar', lineAmountIndex, 'latest', 'currency', derivedProfit)
        ].filter((item) => item.value !== null);
      }
    }
  }

  const debit = find(/^borc(_tutari)?$/, /^debit$/, /^debit_amount$/);
  const credit = find(/^alacak(_tutari)?$/, /^credit$/, /^credit_amount$/);
  const entryAmount = find(/^yevmiye_tutari$/, /^fis_tutari$/, /^entry_amount$/, /^voucher_amount$/, /^accounting_amount$/);
  const debitCredit = find(/^borc_alacak$/, /^debit_credit$/, /^debit_credit_indicator$/, /^entry_side$/);
  const postingDate = find(/^yevmiye_tarihi$/, /^muhasebe_tarihi$/, /^posting_date$/, /^entry_date$/, /^ledger_date$/);
  if (!kind && accountIndex >= 0 && ((debit >= 0 && credit >= 0) || (entryAmount >= 0 && debitCredit >= 0))) {
    const ledgerContext = postingDate >= 0 || find(/^yevmiye_no$/, /^fis_no$/, /^journal_entry$/, /^voucher_number$/) >= 0;
    kind = ledgerContext ? 'general_ledger' : 'account_statement';
    label = ledgerContext ? 'Genel Defter Özeti' : 'Cari Hesap Özeti';
    let debitTotal = sum(debit);
    let creditTotal = sum(credit);
    if (entryAmount >= 0 && debitCredit >= 0) {
      const amountValues = values(entryAmount);
      debitTotal = 0;
      creditTotal = 0;
      nonEmptyRows.forEach((row, index) => {
        const amount = amountValues[index];
        if (amount === null) return;
        const side = normalizeLabel(row[debitCredit] ?? '');
        if (/^(borc|debit|d)$/.test(side)) debitTotal! += Math.abs(amount);
        if (/^(alacak|credit|c)$/.test(side)) creditTotal! += Math.abs(amount);
      });
      debitTotal = round2(debitTotal);
      creditTotal = round2(creditTotal);
    }
    const difference = round2((debitTotal ?? 0) - (creditTotal ?? 0));
    metrics = [
      metric('entryCount', ledgerContext ? 'Kayıt Sayısı' : 'İşlem Sayısı', -1, 'count', 'number', nonEmptyRows.length),
      metric('accountCount', 'Hesap Sayısı', accountIndex, 'count', 'number', distinctCount(accountIndex)),
      metric('totalDebit', 'Toplam Borç', debit >= 0 ? debit : entryAmount, 'sum', 'currency', debitTotal),
      metric('totalCredit', 'Toplam Alacak', credit >= 0 ? credit : entryAmount, 'sum', 'currency', creditTotal),
      metric('difference', 'Borç - Alacak Farkı', -1, 'difference', 'currency', difference),
      metric('closingBalance', 'Son Bakiye', closingBalance, 'latest')
    ].filter((item) => item.value !== null);
    balanceCheck = { leftLabel: 'Toplam Borç', rightLabel: 'Toplam Alacak', difference, balanced: Math.abs(difference) < 0.01 };
  }

  if (!kind) return null;
  if (mixedCurrencies) {
    metrics = metrics.map((item) => item.format === 'currency' ? { ...item, value: null } : item);
    balanceCheck = null;
  }
  return {
    summary: { kind, label, metrics, period, balanceCheck, rowsAnalyzed: nonEmptyRows.length, warnings },
    currencies,
    reportingCurrency
  };
}

function emptyResult(
  warning: string,
  transaction?: { summary: TransactionSummary; amountHeader: string; typeHeader: string | null },
  statement?: { summary: FinancialStatementSummary; currencies: string[]; reportingCurrency: string | null },
  openItemAging?: NonNullable<FinancialSpecializedAnalysis['openItemAging']>
): FinancialSpecializedAnalysis {
  const warnings = [warning, ...(statement?.summary.warnings ?? []), ...(openItemAging?.warnings ?? [])];
  if (transaction && transaction.summary.directionCoveragePct < 100) {
    warnings.push(
      `ISLEM_YONU_KISMI: İşlem yönü tutarlı satırların %${transaction.summary.directionCoveragePct}'inde belirlenebildi. ` +
      'Belirsiz transferler giriş veya çıkış sayılmadı; net akış hesaplanmadı.'
    );
  }
  return {
    statementSummary: statement?.summary ?? null,
    openItemAging: openItemAging ?? null,
    totalRevenue: 0,
    totalCost: null,
    grossProfit: null,
    grossMarginPct: null,
    costDataStatus: 'missing',
    costCoveragePct: 0,
    costSource: 'none',
    manualCostRows: 0,
    totalTaxKdv: null,
    cashRunwayMonths: null,
    flowBasis: 'accrual',
    monthlyCashFlow: [],
    breakEvenPoint: null,
    revenueBasis: 'unknown',
    documentTypeCertainty: 'unknown',
    currencies: statement?.currencies ?? openItemAging?.currencies ?? [],
    reportingCurrency: statement?.reportingCurrency ?? openItemAging?.reportingCurrency ?? null,
    transactionSummary: transaction?.summary ?? null,
    sourceColumns: {
      revenue: null, cost: null, tax: null, date: null, dateKind: null,
      transactionAmount: transaction?.amountHeader ?? null,
      transactionType: transaction?.typeHeader ?? null
    },
    rowsAnalyzed: statement?.summary.rowsAnalyzed ?? openItemAging?.rowsAnalyzed ?? transaction?.summary.transactionCount ?? 0,
    rowsSkipped: openItemAging?.rowsSkipped ?? 0,
    warnings
  };
}

type OpenItemAging = NonNullable<FinancialSpecializedAnalysis['openItemAging']>;

/**
 * Açık fatura/borç dosyasını belge düzeyinde yaşlandırır. Kesim tarihi yoksa
 * bugünü kullanmaz: veri setindeki en son belge/vade tarihi gözlem tarihi olur.
 * Böylece aynı dosya yarın tekrar çalıştırıldığında sonuç kendiliğinden değişmez.
 */
function analyzeOpenItems(rawHeaders: string[], headers: string[], body: string[][]): OpenItemAging | null {
  const find = (...patterns: RegExp[]) => headers.findIndex((header) => patterns.some((pattern) => pattern.test(header)));
  const counterpartyIndex = find(
    /^(cari|cari_kodu|cari_unvan|cari_adi|musteri|musteri_adi|customer|customer_name|customer_id|tedarikci|tedarikci_adi|supplier|supplier_name|vendor|vendor_name|vendor_id|counterparty)$/
  );
  const documentIndex = find(/^(belge_no|fatura_no|invoice_no|invoice_number|document_no|document_number|bill_no|voucher_no)$/);
  const documentDateIndex = find(/^(belge_tarihi|fatura_tarihi|invoice_date|document_date|bill_date|issue_date|posting_date)$/);
  const dueDateIndex = find(/^(vade_tarihi|son_odeme_tarihi|due_date|payment_due_date|maturity_date|invoice_due_date)$/);
  const asOfDateIndex = find(/^(rapor_tarihi|kesim_tarihi|yaslandirma_tarihi|as_of_date|report_date|cutoff_date|aging_date)$/);
  const originalAmountIndex = find(/^(fatura_tutari|belge_tutari|orijinal_tutar|original_amount|invoice_amount|invoice_total|document_total|bill_amount|gross_amount)$/);
  const settledAmountIndex = find(/^(tahsil_edilen|tahsilat_tutari|odenen_tutar|kapanan_tutar|mahsup_tutari|settled_amount|paid_amount|collected_amount|applied_amount|cleared_amount)$/);
  const openAmountIndex = find(/^(acik_tutar|kalan_tutar|acik_bakiye|outstanding_amount|open_amount|amount_due|balance_due|remaining_amount|unpaid_amount)$/);
  const currencyIndex = find(/^(para_birimi|doviz_kodu|currency|currency_code|document_currency|invoice_currency|ccy)$/);
  const directionIndex = find(/^(acik_kalem_turu|cari_turu|hesap_turu|direction|open_item_type|account_type|ar_ap)$/);

  const amountCanBeResolved = openAmountIndex >= 0 || (originalAmountIndex >= 0 && settledAmountIndex >= 0);
  if (dueDateIndex < 0 || !amountCanBeResolved || (counterpartyIndex < 0 && documentIndex < 0)) return null;

  const dueDates = columnToDates(body.map((row) => row[dueDateIndex] ?? ''));
  const documentDates = documentDateIndex < 0 ? [] : columnToDates(body.map((row) => row[documentDateIndex] ?? ''));
  const explicitAsOfDates = asOfDateIndex < 0 ? [] : columnToDates(body.map((row) => row[asOfDateIndex] ?? ''));
  const newest = (dates: Array<Date | null>) => dates.reduce<Date | null>(
    (latest, value) => value && (!latest || value.getTime() > latest.getTime()) ? value : latest,
    null
  );
  const explicitAsOf = newest(explicitAsOfDates);
  const fallbackAsOf = newest([...dueDates, ...documentDates]);
  const asOf = explicitAsOf ?? fallbackAsOf;
  if (!asOf) return null;

  const originalValues = originalAmountIndex < 0 ? [] : columnToNumbers(body.map((row) => row[originalAmountIndex] ?? ''));
  const settledValues = settledAmountIndex < 0 ? [] : columnToNumbers(body.map((row) => row[settledAmountIndex] ?? ''));
  const openValues = openAmountIndex < 0 ? [] : columnToNumbers(body.map((row) => row[openAmountIndex] ?? ''));
  const currencies = currencyIndex < 0
    ? []
    : [...new Set(body.map((row) => (row[currencyIndex] ?? '').trim().toLocaleUpperCase('tr-TR')).filter(Boolean))].sort();
  const mixedCurrency = currencies.length > 1;
  const warnings: string[] = [];
  if (!explicitAsOf) warnings.push('YASLANDIRMA_KESIM_TARIHI_YOK: Dosyada kesim tarihi bulunmadı; veri setindeki en son belge/vade tarihi kullanıldı.');
  if (mixedCurrency) warnings.push(`YASLANDIRMA_KARISIK_PARA_BIRIMI: ${currencies.join(', ')} kur olmadan toplanamaz; parasal yaşlandırma toplamları gösterilmedi.`);

  type BucketKey = OpenItemAging['buckets'][number]['key'];
  const bucketLabels: Record<BucketKey, string> = {
    not_due: 'Vadesi Gelmemiş', '1_30': '1–30 Gün', '31_60': '31–60 Gün',
    '61_90': '61–90 Gün', '90_plus': '90+ Gün', unknown: 'Vade Bilinmiyor'
  };
  const buckets = new Map<BucketKey, { amount: number; documents: Set<string> }>();
  const counterparties = new Map<string, { open: number; overdue: number; documents: Set<string>; oldest: number | null }>();
  const directionKinds = new Set<'receivable' | 'payable'>();
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  let dueKnown = 0;
  let negativeOpenCount = 0;
  let documentTotal = 0;
  let settledTotal = 0;
  let openTotal = 0;
  let originalCoverage = 0;
  let settledCoverage = 0;

  const headerContext = headers.join(' ');
  if (/(musteri|customer|alici|receivable|accounts_receivable)/.test(headerContext)) directionKinds.add('receivable');
  if (/(tedarikci|supplier|vendor|satici|payable|accounts_payable)/.test(headerContext)) directionKinds.add('payable');

  body.forEach((row, rowIndex) => {
    if (row.every((cell) => !cell?.trim())) return;
    const original = originalAmountIndex < 0 ? null : originalValues[rowIndex] ?? null;
    const settled = settledAmountIndex < 0 ? null : settledValues[rowIndex] ?? null;
    const explicitOpen = openAmountIndex < 0 ? null : openValues[rowIndex] ?? null;
    const open = explicitOpen ?? (original !== null && settled !== null ? original - settled : null);
    if (open === null || !Number.isFinite(open)) { rowsSkipped += 1; return; }

    rowsAnalyzed += 1;
    if (original !== null) { documentTotal += original; originalCoverage += 1; }
    if (settled !== null) { settledTotal += settled; settledCoverage += 1; }
    openTotal += open;
    if (open < 0) negativeOpenCount += 1;

    if (directionIndex >= 0) {
      const direction = normalizeLabel(row[directionIndex] ?? '');
      if (/^(alacak|receivable|customer|musteri|ar)$/.test(direction)) directionKinds.add('receivable');
      if (/^(borc|payable|supplier|vendor|tedarikci|ap)$/.test(direction)) directionKinds.add('payable');
    }

    const due = dueDates[rowIndex];
    const ageDays = due ? Math.floor((asOf.getTime() - due.getTime()) / 86_400_000) : null;
    if (due) dueKnown += 1;
    const bucketKey: BucketKey = ageDays === null ? 'unknown'
      : ageDays <= 0 ? 'not_due'
        : ageDays <= 30 ? '1_30'
          : ageDays <= 60 ? '31_60'
            : ageDays <= 90 ? '61_90' : '90_plus';
    const document = (documentIndex < 0 ? '' : row[documentIndex]?.trim()) || `Satır ${rowIndex + 2}`;
    const bucket = buckets.get(bucketKey) ?? { amount: 0, documents: new Set<string>() };
    bucket.amount += open;
    bucket.documents.add(document);
    buckets.set(bucketKey, bucket);

    const counterparty = (counterpartyIndex < 0 ? '' : row[counterpartyIndex]?.trim()) || 'Belirtilmemiş';
    const party = counterparties.get(counterparty) ?? { open: 0, overdue: 0, documents: new Set<string>(), oldest: null };
    party.open += open;
    if (ageDays !== null && ageDays > 0) {
      party.overdue += open;
      party.oldest = Math.max(party.oldest ?? 0, ageDays);
    }
    party.documents.add(document);
    counterparties.set(counterparty, party);
  });

  if (rowsAnalyzed === 0) return null;
  if (dueKnown < rowsAnalyzed) warnings.push(`VADE_TARIHI_KISMI: ${rowsAnalyzed - dueKnown} açık kalemin vadesi çözümlenemedi; "Vade Bilinmiyor" kovasına alındı.`);
  if (negativeOpenCount > 0) warnings.push(`NEGATIF_ACIK_BAKIYE: ${negativeOpenCount} satır mahsup edilmemiş ödeme/avans veya fazla kapama olabilir; toplamdan çıkarılmadan ayrı doğrulanmalı.`);

  const round = (value: number) => Math.round(value * 100) / 100;
  const iso = `${asOf.getFullYear()}-${String(asOf.getMonth() + 1).padStart(2, '0')}-${String(asOf.getDate()).padStart(2, '0')}`;
  const direction: OpenItemAging['direction'] = directionKinds.size > 1 ? 'mixed'
    : directionKinds.has('receivable') ? 'receivable'
      : directionKinds.has('payable') ? 'payable' : 'unknown';
  const allReconciliationFields = originalCoverage === rowsAnalyzed && settledCoverage === rowsAnalyzed;
  const difference = allReconciliationFields ? round(documentTotal - settledTotal - openTotal) : null;
  if (!allReconciliationFields) warnings.push('ACIK_KALEM_MUTABAKAT_KISMI: Orijinal/kapanan tutarlar her satırda bulunmadığı için belge = kapanan + açık kontrolü tamamlanamadı.');

  const resultBuckets = (Object.keys(bucketLabels) as BucketKey[])
    .map((key) => ({ key, label: bucketLabels[key], amount: round(buckets.get(key)?.amount ?? 0), documentCount: buckets.get(key)?.documents.size ?? 0 }))
    .filter((bucket) => bucket.documentCount > 0);
  const topCounterparties = [...counterparties.entries()]
    .map(([counterparty, data]) => ({ counterparty, openAmount: round(data.open), overdueAmount: round(data.overdue), documentCount: data.documents.size, oldestOverdueDays: data.oldest }))
    .sort((left, right) => Math.abs(right.overdueAmount) - Math.abs(left.overdueAmount))
    .slice(0, 15);

  return {
    direction,
    asOfDate: iso,
    asOfSource: explicitAsOf ? 'file' : 'latest_available_date',
    totalOpen: mixedCurrency ? null : round(openTotal),
    overdueOpen: mixedCurrency ? null : round(resultBuckets.filter((bucket) => bucket.key !== 'not_due' && bucket.key !== 'unknown').reduce((sum, bucket) => sum + bucket.amount, 0)),
    notDueOpen: mixedCurrency ? null : round(resultBuckets.find((bucket) => bucket.key === 'not_due')?.amount ?? 0),
    dueDateCoveragePct: Math.round((dueKnown / rowsAnalyzed) * 1000) / 10,
    buckets: mixedCurrency ? [] : resultBuckets,
    topCounterparties: mixedCurrency ? [] : topCounterparties,
    reconciliation: {
      documentTotal: mixedCurrency || originalCoverage !== rowsAnalyzed ? null : round(documentTotal),
      settledTotal: mixedCurrency || settledCoverage !== rowsAnalyzed ? null : round(settledTotal),
      openTotal: mixedCurrency ? null : round(openTotal),
      difference: mixedCurrency ? null : difference,
      balanced: mixedCurrency || difference === null ? null : Math.abs(difference) < 0.01
    },
    currencies,
    reportingCurrency: currencies.length === 1 ? currencies[0] : null,
    sourceColumns: {
      counterparty: counterpartyIndex < 0 ? null : rawHeaders[counterpartyIndex],
      document: documentIndex < 0 ? null : rawHeaders[documentIndex],
      documentDate: documentDateIndex < 0 ? null : rawHeaders[documentDateIndex],
      dueDate: rawHeaders[dueDateIndex],
      asOfDate: asOfDateIndex < 0 ? null : rawHeaders[asOfDateIndex],
      originalAmount: originalAmountIndex < 0 ? null : rawHeaders[originalAmountIndex],
      settledAmount: settledAmountIndex < 0 ? null : rawHeaders[settledAmountIndex],
      openAmount: openAmountIndex < 0 ? null : rawHeaders[openAmountIndex],
      currency: currencyIndex < 0 ? null : rawHeaders[currencyIndex]
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}

/**
 * Kullanıcının elle girdiği bir maliyet kaydı.
 *
 * Motor bu değerleri kendisi ÜRETMEZ; yalnızca kullanıcının beyan ettiği
 * olguları uygular ve sonucun bir kısmının elle girildiğini raporlar. Bu ayrım
 * korunmazsa kullanıcı, kendi girdiği tahmini bir sayıyı dosyadan ölçülmüş
 * gerçek bir maliyet sanabilir.
 */
export interface ManualCostRule {
  /** Maliyetin bağlandığı kolonun başlığı (ör. "Ürün"). */
  keyColumn: string;
  /** O kolondaki değer (ör. "Kalem"). Karşılaştırma büyük/küçük harf duyarsızdır. */
  keyValue: string;
  amount: number;
  /** `unit`: tutar × miktar. `row`: tutar doğrudan satır maliyetidir. */
  basis: 'unit' | 'row';
}

export interface FinancialAnalysisOptions {
  manualCosts?: ManualCostRule[];
}

/** Anahtar karşılaştırması için değerleri sadeleştirir. */
function manualCostKey(value: string): string {
  return String(value ?? '').trim().toLocaleLowerCase('tr-TR');
}

function transactionDirection(value: string, bankPerspective: boolean): 'inflow' | 'outflow' | null {
  const normalized = normalizeLabel(value);
  if (/(^| )(income|inflow|deposit|incoming|received|receipt|customer payment|cash receipt|sale|collection|tahsilat|gelen havale|gelen eft|giris|satis)( |$)/.test(normalized)) return 'inflow';
  if (/(^| )(expense|outflow|withdrawal|outgoing|sent|supplier payment|vendor payment|cash payment|cash disbursement|purchase|payment|bank charge|gider|giden havale|giden eft|tediye|cikis|alis|odeme)( |$)/.test(normalized)) return 'outflow';
  // Debit/credit means account-side posting in a general ledger, not cash
  // direction. It is only an inflow/outflow proxy when the file explicitly
  // has bank-account/statement context.
  if (bankPerspective && /^(credit|alacak)$/.test(normalized)) return 'inflow';
  if (bankPerspective && /^(debit|borc)$/.test(normalized)) return 'outflow';
  return null;
}

/**
 * Genel finans hareketini ciroya çevirmeden özetler. `transfer` gibi yönü
 * bilinmeyen kayıtlar toplam hacme girer ama giriş/çıkış veya nete yazılmaz.
 */
function analyzeTransactionRows(
  rawHeaders: string[],
  headers: string[],
  body: string[][]
): { summary: TransactionSummary; amountHeader: string; typeHeader: string | null } | null {
  const amountIndex = headers.findIndex((header) =>
    /^(amount|transaction_amount|transaction_value|transaction_currency_amount|amount_in_transaction_currency|amount_in_local_currency|accounting_currency_amount|source_currency_amount|local_currency_amount|voucher_amount|entry_amount|islem_tutari|hareket_tutari|fis_tutari|yevmiye_tutari|islem_miktari)$/.test(header));
  if (amountIndex < 0) return null;
  const typeIndex = headers.findIndex((header) =>
    /^(transaction_type|entry_type|payment_type|islem_tipi|hareket_tipi|direction|flow_direction|yon|debit_credit|debit_credit_indicator)$/.test(header));
  const bankPerspective = headers.some((header) =>
    /^(bank_account|bank_statement|banka_hesabi|banka_ekstresi|iban)$/.test(header));
  const amounts = columnToNumbers(body.map((row) => row[amountIndex] ?? ''));
  let transactionCount = 0;
  let totalProcessedAmount = 0;
  let inflowAmount = 0;
  let outflowAmount = 0;
  let knownDirectionCount = 0;
  const types = new Map<string, { count: number; amount: number }>();

  body.forEach((row, index) => {
    const amount = amounts[index];
    if (amount === null) return;
    const absolute = Math.abs(amount);
    transactionCount += 1;
    totalProcessedAmount += absolute;
    const rawType = typeIndex < 0 ? '' : (row[typeIndex] ?? '').trim();
    const label = rawType || 'Belirtilmemiş';
    const bucket = types.get(label) ?? { count: 0, amount: 0 };
    bucket.count += 1;
    bucket.amount += absolute;
    types.set(label, bucket);

    // Negatif tutar kendi başına çıkış kanıtıdır. Pozitif tutar ise işlem türü
    // bilinmiyorsa giriş varsayılmaz; bazı bankalar tüm hareketleri pozitif verir.
    const direction = amount < 0 ? 'outflow' : transactionDirection(rawType, bankPerspective);
    if (direction === 'inflow') { inflowAmount += absolute; knownDirectionCount += 1; }
    if (direction === 'outflow') { outflowAmount += absolute; knownDirectionCount += 1; }
  });
  if (transactionCount === 0) return null;
  const directionCoveragePct = Math.round((knownDirectionCount / transactionCount) * 1000) / 10;
  return {
    amountHeader: rawHeaders[amountIndex],
    typeHeader: typeIndex < 0 ? null : rawHeaders[typeIndex],
    summary: {
      transactionCount,
      totalProcessedAmount: round2(totalProcessedAmount),
      inflowAmount: knownDirectionCount > 0 ? round2(inflowAmount) : null,
      outflowAmount: knownDirectionCount > 0 ? round2(outflowAmount) : null,
      netFlow: knownDirectionCount === transactionCount ? round2(inflowAmount - outflowAmount) : null,
      directionCoveragePct,
      byType: [...types.entries()]
        .map(([transactionType, data]) => ({ transactionType, count: data.count, amount: round2(data.amount) }))
        .sort((left, right) => right.amount - left.amount)
        .slice(0, 8)
    }
  };
}

export function analyzeFinancialDataset(
  fileContent: string,
  options: FinancialAnalysisOptions = {},
  semanticMapping?: SemanticColumnMapping
): FinancialSpecializedAnalysis {
  const rows = parseCsvShared(fileContent);
  if (rows.length < 2) {
    return emptyResult('VERI_YOK: Veri setinde başlık dışında satır bulunamadı.');
  }

  const rawHeaders = rows[0];
  const headers = rawHeaders.map(canonicalHeader);
  const body = rows.slice(1);
  const columns = matchFinancialColumns(headers);
  const semanticRoles: Array<[ColumnRole, string]> = [
    ['revenueNet', 'net_amount'], ['revenueGross', 'gross_amount'], ['cost', 'cost'],
    ['taxRate', 'tax_rate'], ['taxAmount', 'tax_amount'], ['documentDate', 'document_date'],
    ['paymentDate', 'payment_date'], ['currency', 'currency'], ['quantity', 'quantity']
  ];
  for (const [role, field] of semanticRoles) {
    const semanticField = semanticMapping?.fields.find((item) => item.field === field);
    if (semanticField) delete columns[role];
    const index = semanticColumnIndex(semanticMapping, field, rawHeaders);
    if (index !== -1) columns[role] = { index, header: headers[index] };
  }
  const warnings: string[] = [];
  const transaction = analyzeTransactionRows(rawHeaders, headers, body);
  const statement = analyzeFinancialStatement(rawHeaders, headers, body);
  const openItemAging = analyzeOpenItems(rawHeaders, headers, body);

  // Ciro tabanı: matrah (KDV hariç) varsa o tercih edilir, çünkü ciroyu KDV
  // dahil tutardan okumak cirodan KDV kadar fazla göstermek demektir.
  const revenueColumn = columns.revenueNet ?? columns.revenueGross;
  const revenueBasis: FinancialSpecializedAnalysis['revenueBasis'] = columns.revenueNet
    ? 'net_of_tax'
    : columns.revenueGross
      ? 'gross_of_tax'
      : 'unknown';

  if (!revenueColumn) {
    if (statement || openItemAging) {
      const recognized = [statement?.summary.label, openItemAging ? 'Cari Açık Kalem Yaşlandırması' : null].filter(Boolean).join(' ve ');
      return emptyResult(
        `FINANSAL_TABLO_TANINDI: ${recognized} oluşturuldu; bu tablo türünde ciro beklenen bir metrik değildir.`,
        transaction ?? undefined,
        statement ?? undefined,
        openItemAging ?? undefined
      );
    }
    return emptyResult('CIRO_KOLONU_YOK: Ciro/matrah/tutar anlamına gelen bir kolon bulunamadı; hareket tutarı ciro varsayılmadı.', transaction ?? undefined);
  }
  if (revenueBasis === 'gross_of_tax' && (columns.taxRate || columns.taxAmount)) {
    warnings.push('CIRO_KDV_DAHIL: Ciro KDV dahil tutardan okundu; KDV hariç matrah kolonu bulunamadı.');
  }

  /**
   * Sayısal kolonlar **kolon bütünü** olarak çözülür.
   *
   * Ölçüldü: satır satır okunduğunda "12.50" ondalık, "1.234" binlik ayracı
   * sanılıyordu; aynı dosyada toplam ciro 47,93 yerine 4.677,30 çıkıyordu.
   * Bu ekran muhasebe verisinin gösterildiği yer — 97 katlık bir sapma
   * kullanıcının kâr/zarar okumasını tamamen bozar.
   */
  const columnValues = (index: number) => columnToNumbers(body.map((row) => row[index] ?? ''));

  const costColumn = columns.cost ?? null;
  const hasCostColumn = costColumn !== null;

  // ── Elle girilen maliyetler ───────────────────────────────────────────────
  // Kurallar anahtar kolonlarına göre gruplanır. Bir satır birden fazla
  // kolondan FARKLI tutarlarla eşleşirse hangisinin doğru olduğu bilinemez;
  // birini seçmek yerine o satır maliyetsiz sayılır ve durum bildirilir.
  const manualRules = options.manualCosts ?? [];
  const manualGroups = new Map<string, { index: number; values: Map<string, ManualCostRule> }>();
  const manualMissingColumns: string[] = [];
  for (const rule of manualRules) {
    if (!Number.isFinite(rule.amount) || rule.amount < 0) continue;
    const normalized = normalizeLabel(rule.keyColumn).replace(/\s+/g, '_');
    let group = manualGroups.get(normalized);
    if (!group) {
      const index = headers.findIndex((header) => normalizeLabel(header).replace(/\s+/g, '_') === normalized);
      if (index < 0) {
        if (!manualMissingColumns.includes(rule.keyColumn)) manualMissingColumns.push(rule.keyColumn);
        continue;
      }
      group = { index, values: new Map() };
      manualGroups.set(normalized, group);
    }
    group.values.set(manualCostKey(rule.keyValue), rule);
  }
  if (manualMissingColumns.length > 0) {
    warnings.push(
      `MALIYET_ANAHTAR_KOLON_YOK: Elle girilen maliyetler "${manualMissingColumns.join('", "')}" kolonuna bağlı ` +
      'ancak bu kolon veri setinde yok; o kayıtlar uygulanmadı.'
    );
  }
  const hasManualRules = manualGroups.size > 0;

  const quantityColumn = columns.quantity ?? null;
  const quantityValues = quantityColumn ? columnValues(quantityColumn.index) : null;
  let manualNeedsQuantity = false;
  let manualAmbiguous = 0;

  /** Satırın elle girilmiş maliyetini döndürür; yoksa `null`. */
  const manualCostForRow = (row: string[], rowIndex: number): number | null => {
    if (!hasManualRules) return null;
    let resolved: number | null = null;
    let conflicting = false;
    for (const group of manualGroups.values()) {
      const rule = group.values.get(manualCostKey(row[group.index] ?? ''));
      if (!rule) continue;
      let amount: number | null;
      if (rule.basis === 'row') {
        amount = rule.amount;
      } else {
        const quantity = quantityValues ? quantityValues[rowIndex] : null;
        if (quantity === null || !Number.isFinite(quantity)) {
          // Birim maliyet girilmiş ama miktar okunamıyor. Miktarı 1 varsaymak
          // sessizce yanlış bir maliyet üretirdi; satır maliyetsiz kalır.
          manualNeedsQuantity = true;
          continue;
        }
        amount = rule.amount * quantity;
      }
      if (resolved !== null && Math.abs(resolved - amount) > 0.005) conflicting = true;
      resolved = resolved === null ? amount : resolved;
    }
    if (conflicting) {
      manualAmbiguous += 1;
      return null;
    }
    return resolved;
  };

  if (!hasCostColumn && !hasManualRules) {
    warnings.push('MALIYET_VERISI_YOK: Maliyet/gider kolonu bulunmadığı için brüt kâr, marj ve başabaş noktası hesaplanmadı.');
  }

  const taxColumn = columns.taxAmount ?? columns.taxRate ?? null;
  const taxIsRate = !columns.taxAmount && Boolean(columns.taxRate);

  // Tahsilat tarihi varsa akış gerçekten nakit bazlıdır; yoksa fatura tarihine
  // dayanır ve bu "nakit akışı" değil tahakkuktur. İkisini aynı ada koymak
  // vadeli satışta yanıltıcı olur.
  const dateColumn = columns.paymentDate ?? columns.documentDate ?? null;
  const flowBasis: FinancialSpecializedAnalysis['flowBasis'] = columns.paymentDate ? 'cash' : 'accrual';
  if (!dateColumn) {
    warnings.push('TARIH_KOLONU_YOK: Tarih kolonu bulunamadığı için aylık akış hesaplanmadı.');
  } else if (flowBasis === 'accrual') {
    warnings.push('TAHAKKUK_BAZI: Aylık akış fatura/belge tarihine göre hesaplandı; tahsilat tarihi bilinmediği için gerçek nakit akışı değildir.');
  }

  let totalRevenue = 0;
  let totalCost = 0;
  let totalTax = 0;
  let fixedCost = 0;
  let variableCost = 0;
  let unclassifiedCost = 0;
  let rowsAnalyzed = 0;
  let rowsSkipped = 0;
  // Maliyet kapsamı: kolonun varlığı yetmez, kaç satırında değer olduğu
  // sayılır. Boş hücreyi 0 saymak marjı sessizce şişirir.
  //
  // Ama "boş maliyet" her dosyada eksik veri demek DEĞİLDİR; iki farklı
  // veri şekli var ve ayırt edilmeleri gerekir:
  //
  //  A) Satır bazlı (kalem) veri — her satırda hem satış hem o satışın
  //     maliyeti bulunur. Burada boş maliyet gerçekten eksik veridir.
  //  B) Defter (kanonik muhasebe) verisi — satış belgeleri ciro kolonunu,
  //     alış/gider belgeleri maliyet kolonunu doldurur; ikisi ayrı
  //     satırlardadır. Burada satış satırının maliyetinin boş olması
  //     tasarım gereğidir, eksiklik değil.
  //
  // Şekli başlık adından değil veriden okuruz: aynı satırda hem ciro hem
  // maliyet taşıyan satır varsa (A), yoksa ve maliyet ayrı satırlardaysa (B).
  let rowsRevenueOnly = 0;
  let rowsCostOnly = 0;
  let rowsWithBoth = 0;
  /** Maliyeti dosyadan değil kullanıcının elle girişinden gelen satır sayısı. */
  let rowsManualCost = 0;
  let unparsableDates = 0;
  let taxMismatches = 0;

  const monthly = new Map<string, { inflow: number; outflow: number; tax: number }>();

  /**
   * Para birimi denetimi.
   *
   * Ölçüldü: veri setinde `para_birimi` kolonu olmasına rağmen motor ona hiç
   * bakmıyordu; 1000 TRY + 1000 USD + 2000 TRY toplamı hiçbir uyarı olmadan
   * "4000" diye raporlanıyordu. Böyle bir büyüklük yoktur. Yurt dışına satan
   * bir işletme için bu, kâr/zarar okumasını tamamen anlamsız yapar.
   *
   * Kur kolonu varsa dönüşüm bir tahmin değil, veridir: tutar × kur.
   * Kur yoksa toplam **üretilmez** — eksik girdi, yanlış cevaba çevrilmez.
   */
  /**
   * Belge türü varsayıma mı dayanıyor?
   *
   * Kanonik CSV `belge_turu_kaynagi` kolonunu taşır: `kolon` (veriden okundu),
   * `secim` (kullanıcı seçti), `varsayim` (şablon varsayımı). Ciro tamamen
   * varsayıma dayanıyorsa ve dosya aslında bir alış/gider listesiyse rapor
   * edilen ciro tamamen yanlıştır — bunu söylemek zorundayız.
   */
  const provenanceIndex = headers.findIndex(
    (header) => normalizeLabel(header).replace(/\s+/g, '_') === 'belge_turu_kaynagi'
  );
  const provenanceValues = provenanceIndex >= 0
    ? body.map((row) => normalizeLabel(row[provenanceIndex] ?? '')).filter(Boolean)
    : [];
  const assumedCount = provenanceValues.filter((value) => value === 'varsayim').length;
  const documentTypeCertainty: FinancialSpecializedAnalysis['documentTypeCertainty'] =
    provenanceValues.length === 0
      ? 'unknown'
      : assumedCount === 0
        ? 'known'
        : assumedCount === provenanceValues.length
          ? 'assumed'
          : 'partial';

  if (documentTypeCertainty === 'assumed' || documentTypeCertainty === 'partial') {
    const kapsam = documentTypeCertainty === 'assumed'
      ? 'Bütün belgelerin'
      : `${assumedCount.toLocaleString('tr-TR')} belgenin`;
    warnings.push(
      `BELGE_TURU_VARSAYIM: ${kapsam} türü veriden okunmadı; aktarım sırasında seçilen şablonun ` +
      'varsayılanı kullanıldı. Bu dosya bir alış/gider listesiyse buradaki tutarlar ciro değil ' +
      'maliyettir ve kâr hesabı tersine döner. Kaynak dosyaya belge türü kolonu ekleyin veya ' +
      'aktarım ekranından türü elle seçin.'
    );
  }

  const currencyValues = columns.currency
    ? body.map((row) => (row[columns.currency!.index] ?? '').trim().toLocaleUpperCase('tr-TR')).filter(Boolean)
    : [];
  const currencies = [...new Set(currencyValues)].sort();
  const rateValues = columns.exchangeRate ? columnValues(columns.exchangeRate.index) : null;
  const mixedCurrency = currencies.length > 1;
  /** Kur, yalnızca her satırda geçerli bir çarpan varsa kullanılabilir. */
  const canConvert = mixedCurrency && rateValues !== null
    && rateValues.every((rate) => rate !== null && Number.isFinite(rate) && rate > 0);
  /** Baz para birimi: kuru 1 olan birim; yoksa alfabetik ilk. */
  const baseCurrency = canConvert
    ? (body.map((row, index) => ({
        code: (row[columns.currency!.index] ?? '').trim().toLocaleUpperCase('tr-TR'),
        rate: rateValues![index]
      })).find((entry) => entry.rate === 1)?.code ?? currencies[0])
    : currencies[0] ?? null;

  if (mixedCurrency && !canConvert) {
    warnings.push(
      `KARISIK_PARA_BIRIMI: Veride ${currencies.join(', ')} birimleri birlikte bulunuyor ve kur kolonu yok. ` +
      'Farklı para birimlerindeki tutarlar toplanamayacağı için ciro, kâr ve nakit akışı hesaplanmadı. ' +
      'Dosyaya "kur" kolonu ekleyin veya her para birimini ayrı dosya olarak yükleyin.'
    );
  } else if (canConvert) {
    warnings.push(
      `KUR_ILE_CEVRILDI: Tutarlar dosyadaki "kur" kolonu kullanılarak ${baseCurrency} birimine çevrildi ` +
      `(${currencies.join(', ')}). Kur değerleri veriden okundu, tahmin edilmedi.`
    );
  }

  /** Satırın tutarını raporlama birimine çevirir. */
  const inBaseCurrency = (value: number | null, rowIndex: number): number | null => {
    if (value === null) return null;
    if (!canConvert) return value;
    const rate = rateValues![rowIndex];
    return rate === null ? null : value * rate;
  };

  const revenueValues = columnValues(revenueColumn.index);
  const costValues = costColumn ? columnValues(costColumn.index) : null;
  const taxValues = taxColumn ? columnValues(taxColumn.index) : null;
  const grossValues = columns.revenueGross ? columnValues(columns.revenueGross.index) : null;
  // Gün/ay sırası da kolon bütünüyle belirlenir: aa/gg/yyyy biçimli bir
  // dosyada satır satır okumak, üç aylık veriyi on iki aya yayıyordu.
  const dateValues = dateColumn ? columnToDates(body.map((row) => row[dateColumn.index] ?? '')) : null;

  for (const [rowIndex, row] of body.entries()) {
    if (row.every((cell) => !cell || !cell.trim())) continue;

    // Tutarlar raporlama birimine çevrilerek toplanır (kur varsa).
    const revenue = inBaseCurrency(revenueValues[rowIndex], rowIndex);
    if (revenue === null) {
      rowsSkipped += 1;
      continue;
    }
    rowsAnalyzed += 1;
    totalRevenue += revenue;

    // Dosyadan okunan maliyet önceliklidir; elle girilen değer yalnızca
    // dosyada maliyet YOKKEN devreye girer. Aksi hâlde kullanıcının bir kereki
    // girişi, sonradan gelen gerçek muhasebe verisini sessizce ezerdi.
    const fileCost = inBaseCurrency(costValues ? costValues[rowIndex] : null, rowIndex);
    const manualCost = fileCost === null ? manualCostForRow(row, rowIndex) : null;
    if (manualCost !== null) rowsManualCost += 1;
    const cost = fileCost ?? manualCost;
    if (cost === null) {
      if (revenue !== 0) rowsRevenueOnly += 1;
    } else {
      if (revenue === 0) rowsCostOnly += 1;
      else rowsWithBoth += 1;
      totalCost += cost;
      if (columns.costType) {
        const kind = normalizeLabel(row[columns.costType.index] || '');
        if (/sabit|fixed/.test(kind)) fixedCost += cost;
        else if (/degisken|variable/.test(kind)) variableCost += cost;
        else unclassifiedCost += cost;
      }
    }

    let tax: number | null = null;
    if (taxColumn) {
      // KDV tutarı da aynı birime çevrilir; oran ise birimsizdir.
      const rawTax = taxIsRate
        ? (taxValues ? taxValues[rowIndex] : null)
        : inBaseCurrency(taxValues ? taxValues[rowIndex] : null, rowIndex);
      if (rawTax !== null) {
        tax = taxIsRate ? (revenue * rawTax) / 100 : rawTax;
        totalTax += tax;
      }
    }

    // Tutarlılık denetimi: matrah + KDV, net tutarı vermeli. Vermiyorsa
    // kolonlardan biri beklediğimiz anlamda değildir; sonucu sessizce
    // kabul etmek yerine uyarı üretiriz.
    if (columns.revenueNet && columns.revenueGross && tax !== null) {
      const gross = inBaseCurrency(grossValues ? grossValues[rowIndex] : null, rowIndex);
      if (gross !== null && Math.abs(revenue + tax - gross) > Math.max(0.02, Math.abs(gross) * 0.01)) {
        taxMismatches += 1;
      }
    }

    if (dateColumn) {
      const key = monthKeyOf(dateValues ? dateValues[rowIndex] : null);
      if (!key) {
        unparsableDates += 1;
      } else {
        const bucket = monthly.get(key) || { inflow: 0, outflow: 0, tax: 0 };
        bucket.inflow += revenue;
        bucket.outflow += cost ?? 0;
        bucket.tax += tax ?? 0;
        monthly.set(key, bucket);
      }
    }
  }

  if (rowsSkipped > 0) {
    warnings.push(`SAYISAL_OLMAYAN_SATIR: ${rowsSkipped} satırda ciro değeri sayıya çevrilemediği için satır atlandı.`);
  }
  if (unparsableDates > 0) {
    warnings.push(`TARIH_COZUMLENEMEDI: ${unparsableDates} satırın tarihi tanınmadığı için aylık akışa dahil edilmedi.`);
  }
  if (taxMismatches > 0) {
    warnings.push(`KDV_TUTARSIZ: ${taxMismatches} satırda matrah + KDV, net tutara eşit değil; kolon eşleştirmesi doğrulanmalı.`);
  }
  if (rowsAnalyzed === 0) {
    return emptyResult('SAYISAL_VERI_YOK: Hiçbir satırda geçerli bir ciro değeri bulunamadı.');
  }

  // Maliyet kapsamı kararı: kolonun VARLIĞI değil, kaç satırında DEĞER
  // olduğu belirler. Kısmi kapsamda toplanmış maliyet gerçek maliyetin
  // altındadır; ondan türeyen kâr, marj, başabaş ve net akış da yanlıştır.
  // Bu yüzden hepsi null döner — güvenle yanlış bir sayı vermek yerine.
  const hasAnyCost = rowsCostOnly > 0 || rowsWithBoth > 0;

  // Elle girilen maliyet, sonucun kaynağını değiştirir; kullanıcı kendi
  // girdiği sayıyı dosyadan ölçülmüş bir maliyet sanmamalı.
  if (rowsManualCost > 0) {
    warnings.push(
      `MALIYET_MANUEL: ${rowsManualCost} satırın maliyeti dosyadan değil, elle girilen değerlerden hesaplandı. ` +
      'Marj ve kâr bu girdilerin doğruluğu kadar doğrudur.'
    );
  }
  if (manualNeedsQuantity) {
    warnings.push(
      'MALIYET_MIKTAR_YOK: Birim maliyet girilmiş ancak bazı satırların miktarı okunamadı. ' +
      'Miktar 1 varsayılmadı; o satırlar maliyetsiz sayıldı. Miktar kolonu ekleyin ya da ' +
      'maliyeti satır bazında girin.'
    );
  }
  if (manualAmbiguous > 0) {
    warnings.push(
      `MALIYET_CELISKILI: ${manualAmbiguous} satır, farklı tutarlar taşıyan birden çok elle girilmiş ` +
      'maliyet kaydıyla eşleşti. Hangisinin geçerli olduğu bilinemediği için o satırlar maliyetsiz sayıldı.'
    );
  }
  /** Defter şekli (B): maliyet ayrı satırlarda; ciro satırının boş maliyeti eksiklik değildir. */
  const ledgerShape = rowsWithBoth === 0 && rowsCostOnly > 0;
  const costDataStatus: 'complete' | 'partial' | 'missing' =
    !hasCostColumn || !hasAnyCost ? 'missing'
      : ledgerShape || rowsRevenueOnly === 0 ? 'complete'
        : 'partial';
  const costCoveragePct = costDataStatus === 'missing'
    ? 0
    : costDataStatus === 'complete'
      ? 100
      : Math.round((rowsWithBoth / (rowsWithBoth + rowsRevenueOnly)) * 1000) / 10;
  const costIsComplete = costDataStatus === 'complete';

  if (costDataStatus === 'partial') {
    warnings.push(
      `MALIYET_KISMI: Ciro taşıyan ${rowsRevenueOnly} satırda maliyet boş (kapsam %${costCoveragePct}). ` +
      'Eksik maliyet sıfır sayılsaydı marj olduğundan yüksek çıkardı; bu yüzden brüt kâr, marj, ' +
      'başabaş noktası ve aylık net akış hesaplanmadı. Eksik satırların maliyetini tamamlayın.'
    );
  } else if (hasCostColumn && !hasAnyCost) {
    warnings.push('MALIYET_VERISI_YOK: Maliyet kolonu var ancak hiçbir satırda değer okunamadı; brüt kâr, marj ve başabaş noktası hesaplanmadı.');
  }

  const monthlyCashFlow = Array.from(monthly.entries())
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([month, flow]) => ({
      month,
      inflow: round2(flow.inflow),
      outflow: costIsComplete ? round2(flow.outflow) : null,
      tax: round2(flow.tax),
      // KDV bir gider değil, tahsil edilip devlete aktarılan bir yükümlülüktür;
      // bu yüzden maliyetle toplanmaz, ayrı kalemde net'ten düşülür.
      net: costIsComplete ? round2(flow.inflow - flow.outflow - flow.tax) : null
    }));

  const grossProfit = costIsComplete ? round2(totalRevenue - totalCost) : null;
  const grossMarginPct = costIsComplete && totalRevenue !== 0
    ? Math.round(((totalRevenue - totalCost) / totalRevenue) * 1000) / 10
    : null;

  // Başabaş noktası = sabit maliyet / katkı payı oranı. Bu yalnızca sabit ve
  // değişken maliyet ayrıştırılabildiğinde tanımlıdır; eski sürüm toplam
  // maliyeti sabit maliyet sanıp bir sayı üretiyordu — o sayının finansal bir
  // karşılığı yoktu.
  let breakEvenPoint: number | null = null;
  if (costIsComplete && columns.costType && fixedCost > 0 && totalRevenue > 0) {
    const contributionMarginRatio = (totalRevenue - variableCost) / totalRevenue;
    if (contributionMarginRatio > 0) {
      breakEvenPoint = round2(fixedCost / contributionMarginRatio);
      if (unclassifiedCost > 0) {
        warnings.push(`BASABAS_KISMI: ${round2(unclassifiedCost)} tutarındaki maliyet sabit/değişken olarak sınıflanmadığı için başabaş hesabına girmedi.`);
      }
    } else {
      warnings.push('BASABAS_HESAPLANAMADI: Katkı payı sıfır veya negatif olduğu için başabaş noktası tanımlı değil.');
    }
  } else if (costIsComplete) {
    warnings.push('BASABAS_HESAPLANAMADI: Sabit/değişken maliyet ayrımı (ör. "gider_turu" kolonu) olmadan başabaş noktası hesaplanamaz.');
  }

  // Nakit runway, dönem başı nakit mevcudunu gerektirir; brüt kâr nakit
  // değildir. Bilanço/kasa verisi olmadan tahmin üretmiyoruz.
  const cashRunwayMonths = null;
  warnings.push('RUNWAY_HESAPLANAMADI: Nakit mevcudu (kasa/banka bakiyesi) verisi olmadan nakit tükenme süresi hesaplanamaz.');

  // Karışık para birimi çevrilemiyorsa toplanmış hiçbir büyüklük anlamlı
  // değildir: ciro, maliyet, kâr, KDV, aylık akış ve başabaş noktası
  // gösterilmez. Satır sayıları ve kolon bilgisi yine raporlanır.
  const toplanabilir = !(mixedCurrency && !canConvert);

  return {
    statementSummary: statement?.summary ?? null,
    openItemAging,
    totalRevenue: toplanabilir ? round2(totalRevenue) : null,
    totalCost: toplanabilir && costIsComplete ? round2(totalCost) : null,
    costDataStatus,
    costCoveragePct,
    costSource: rowsManualCost === 0
      ? (hasAnyCost ? 'file' : 'none')
      : (rowsCostOnly + rowsWithBoth > rowsManualCost ? 'file_and_manual' : 'manual'),
    manualCostRows: rowsManualCost,
    grossProfit: toplanabilir ? grossProfit : null,
    grossMarginPct: toplanabilir ? grossMarginPct : null,
    totalTaxKdv: toplanabilir && taxColumn ? round2(totalTax) : null,
    cashRunwayMonths,
    flowBasis,
    monthlyCashFlow: toplanabilir ? monthlyCashFlow : [],
    breakEvenPoint: toplanabilir ? breakEvenPoint : null,
    documentTypeCertainty,
    currencies,
    reportingCurrency: toplanabilir ? baseCurrency : null,
    transactionSummary: transaction?.summary ?? null,
    revenueBasis,
    sourceColumns: {
      // Kullanıcı hangi kolonun okunduğunu kendi dosyasındaki hâliyle görsün
      // diye ham başlık döndürülür, normalize edilmiş biçim değil.
      revenue: rows[0][revenueColumn.index] ?? revenueColumn.header,
      cost: costColumn ? rows[0][costColumn.index] ?? costColumn.header : null,
      tax: taxColumn ? rows[0][taxColumn.index] ?? taxColumn.header : null,
      date: dateColumn ? rows[0][dateColumn.index] ?? dateColumn.header : null,
      dateKind: dateColumn ? (columns.paymentDate ? 'payment' : 'document') : null,
      transactionAmount: transaction?.amountHeader ?? null,
      transactionType: transaction?.typeHeader ?? null
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}
