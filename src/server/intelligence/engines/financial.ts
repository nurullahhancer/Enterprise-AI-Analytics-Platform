import { parseCsvShared, normalizeLabel, columnToNumbers, columnToDates } from '../../ml/parser';
import { maliOzetCikar } from '../../accounting/hesapPlani';
import { boyutKirilimiCikar, dagitimOraniDenetle } from '../../accounting/boyutDagitimi';
import { computeMuhasebeKpis } from '../muhasebeKpi';
import type { FinancialSpecializedAnalysis, FinancialStatementSummary, SemanticColumnMapping } from '../types';
import { semanticColumnIndex } from '../semanticMapper';
import { resolveCurrencyContract as sharedResolveCurrencyContract, paraBirimiKodu, paraBirimiKodlari } from '../../shared/currencyContract';
import type { CurrencyContract } from '../../shared/currencyContract';
import { financialDocumentKind, resolveFinancialDocuments } from '../../shared/financialDocument';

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
  | 'taxRate' | 'taxAmount' | 'inputTaxAmount' | 'documentDate' | 'paymentDate'
  | 'currency' | 'exchangeRate' | 'quantity' | 'documentType';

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
    patterns: [/^kur$/, /^kur_?try$/, /^kur_?degeri$/, /^doviz_?kuru$/, /^exchange_?rate$/, /^fx_?rate$/, /^conversion_?rate$/, /^currency_?rate$/, /^rate$/, /doviz_kur/]
  },
  {
    role: 'documentType',
    patterns: [/^belge_?turu$/, /^fatura_?tipi$/, /^fatura_?turu$/, /^fis_?turu$/, /^document_?type$/, /^invoice_?type$/, /^voucher_?type$/]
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
    role: 'inputTaxAmount',
    patterns: [/^indirilecek_?kdv$/, /^indirilecek_?vergi$/, /^input_?tax$/, /^input_?vat$/, /^vat_?receivable$/]
  },
  {
    role: 'taxAmount',
    patterns: [/^kdv_?tutari?$/, /^hesaplanan_?kdv$/, /^kdv$/, /^vergi_?tutari?$/, /^tevkifat_?tutari?$/, /^stopaj_?tutari?$/, /^tax_?amount$/, /^tax_?total$/, /^total_?tax$/, /^vat$/, /^vat_?amount$/, /^sales_?tax$/, /^sales_?tax_?amount$/, /^gst$/, /^gst_?amount$/, /^withholding_?tax_?amount$/, /^output_?tax$/, /kdv_tutar/, /vergi_tutar/, /tax_amount/]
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
    patterns: [/^matrah$/, /^kdv_?matrahi?$/, /^vergi_?matrahi?$/, /^kdv_?haric_?tutar$/, /^vergiler_?haric_?toplam$/, /^mal_?hizmet_?toplam_?tutari?$/, /^net_?matrah$/, /^net_?tutar$/, /^net_?satislar?$/, /^tax_?base$/, /^taxable_?(amount|value)$/, /^net_?amount$/, /^net_?sales$/, /^net_?revenue$/, /^sales_?ex_?tax$/, /^amount_?excluding_?tax$/, /^amount_?before_?tax$/, /^line_?extension_?amount$/, /^sub_?total$/, /matrah/, /kdv_haric/]
  },
  {
    role: 'revenueGross',
    patterns: [
      /^ciro$/, /^gelir$/, /^revenue$/, /^sales_?revenue$/, /^service_?revenue$/, /^gross_?revenue$/,
      /^income$/, /^income_?amount$/, /^turnover$/, /^net_?turnover$/, /^operating_?revenue$/, /^total_?income$/, /^satis(_tutari?)?$/, /^brut_?tutar$/, /^brut_?toplam$/, /^net_?tutar$/, /^toplam_?tutar$/,
      /^genel_?toplam$/, /^belge_?toplami?$/, /^fatura_?toplami?$/, /^odenecek_?tutar$/, /^total(_amount)?$/, /^gross_?amount$/, /^invoice_?total$/, /^payable_?amount$/, /^odenen(_tutar)?$/, /^tutar$/,
      /^ciro/, /^gelir/, /revenue/, /brut_tutar/, /toplam_tutar/, /^satis/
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

/**
 * Para birimi kararı projedeki TEK sözleşmedir (`shared/currencyContract`).
 * Boş para birimi olan parasal satır, ya da yabancı para satırındaki
 * eksik/geçersiz kur birleşik toplamı kapatır; buna karşılık yerel para
 * kırılımları hesaplamaya devam eder.
 */
const resolveCurrencyContract = sharedResolveCurrencyContract;

type DocumentCountSummary = FinancialSpecializedAnalysis['documentCounts'];

function emptyDocumentCounts(): DocumentCountSummary {
  return {
    salesInvoices: 0, salesReturns: 0, purchaseInvoices: 0, purchaseReturns: 0,
    expenses: 0, paymentsIn: 0, paymentsOut: 0, other: 0
  };
}

function documentCountKey(rawType: string, rawSubtype: string): keyof DocumentCountSummary {
  return financialDocumentKind(rawType, rawSubtype);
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

  const currencyIndex = find(/^para_birimi$/, /^doviz(_cinsi|_kodu|_turu)?$/, /^currency(_code)?$/, /^transaction_currency$/);
  /**
   * Kodlar `paraBirimiKodu` ile DOGRULANIR. Once ham hucre oldugu gibi
   * aliniyordu; bir Logo fis ust bilgisi satirinin kolona yazdigi ":" tek
   * kod sayilip raporlama para birimi olmus ve mali ozetin her rakami
   * ekrana "3.800 :" diye basilmisti (2026-09-12 olculdu).
   */
  const currencies = currencyIndex < 0 ? [] : paraBirimiKodlari(nonEmptyRows.map((row) => row[currencyIndex]));
  const reportingCurrency = currencies.length === 1 ? currencies[0] : null;
  const mixedCurrencies = currencies.length > 1;
  const missingCurrency = currencyIndex >= 0 && currencies.length > 0
    && nonEmptyRows.some((row) => !paraBirimiKodu(row[currencyIndex]));
  const currencyUnavailable = mixedCurrencies || missingCurrency;
  const warnings: string[] = [];
  if (mixedCurrencies) {
    warnings.push(`KARISIK_PARA_BIRIMI: ${currencies.join(', ')} aynı tabloda ve kur bilgisi olmadan birleştirilemez; parasal özetler gösterilmedi.`);
  }
  if (missingCurrency) warnings.push('PARA_BIRIMI_EKSIK: Para birimi kolonu bazı satırlarda boş; parasal toplamlar ve denklik doğrulanamadı.');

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
  const closingDebit = find(/^kapanis_borc$/, /^borc_bakiye(si)?$/, /^closing_debit(_balance)?$/);
  const closingCredit = find(/^kapanis_alacak$/, /^alacak_bakiye(si)?$/, /^closing_credit(_balance)?$/);
  const closingBalance = find(/^kapanis_bakiye(si)?$/, /^bakiye$/, /^closing_balance$/, /^ending_balance$/);

  let kind: FinancialStatementSummary['kind'] | null = null;
  let label = '';
  let metrics: StatementMetric[] = [];
  let balanceCheck: FinancialStatementSummary['balanceCheck'] = null;
  const balanceChecks: NonNullable<FinancialStatementSummary['balanceChecks']> = [];
  const addCheck = (scope: NonNullable<FinancialStatementSummary['balanceChecks']>[number]['scope'], reference: string, left: number | null, right: number | null) => {
    if (currencyUnavailable) return;
    const difference = left === null || right === null ? null : round2(left - right);
    balanceChecks.push({ scope, reference, left, right, difference, balanced: difference === null ? null : Math.abs(difference) < 0.01 });
  };
  // Empty sides of a journal entry mean zero; malformed amounts never do.
  const checkedValues = (index: number) => {
    const parsed = values(index);
    return nonEmptyRows.map((row, i) => index < 0 ? null : String(row[index] ?? '').trim() === '' ? 0 : parsed[i] ?? null);
  };
  const checkedSum = (index: number) => {
    if (index < 0) return null;
    const parsed = checkedValues(index);
    return parsed.some((value) => value === null) ? null : round2(parsed.reduce<number>((total, value) => total + value!, 0));
  };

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
    for (const [scope, title, debitIndex, creditIndex] of [
      ['opening', 'Açılış borç / alacak', openingDebit, openingCredit],
      ['period', 'Dönem borç / alacak', periodDebit, periodCredit],
      ['closing', 'Kapanış borç / alacak', closingDebit, closingCredit]
    ] as const) {
      if (debitIndex >= 0 || creditIndex >= 0) addCheck(scope, title, checkedSum(debitIndex), checkedSum(creditIndex));
    }
    // Reconcile every account, so opposite closing errors cannot cancel out.
    const actualPeriodDebit = find(/^donem(_ici)?_borc$/, /^period_debit$/, /^debit_turnover$/);
    const actualPeriodCredit = find(/^donem(_ici)?_alacak$/, /^period_credit$/, /^credit_turnover$/);
    if ([openingDebit, openingCredit, actualPeriodDebit, actualPeriodCredit, closingDebit, closingCredit].every((index) => index >= 0)) {
      const [od, oc, pd, pc, cd, cc] = [openingDebit, openingCredit, actualPeriodDebit, actualPeriodCredit, closingDebit, closingCredit].map(checkedValues);
      nonEmptyRows.forEach((row, i) => {
        const valid = [od[i], oc[i], pd[i], pc[i], cd[i], cc[i]].every((value) => value !== null);
        addCheck('account', `${accountIndex < 0 ? `Satır ${i + 2}` : row[accountIndex]}: açılış + hareket = kapanış`,
          valid ? round2(od[i]! - oc[i]! + pd[i]! - pc[i]!) : null,
          valid ? round2(cd[i]! - cc[i]!) : null);
      });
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
    const voucherIndex = find(/^yevmiye_no$/, /^fis_no$/, /^journal_entry$/, /^voucher_number$/);
    const customerAccount = /^(cari(_hesap)?_kodu|musteri_kodu|tedarikci_kodu|customer_account|vendor_account)$/.test(headers[accountIndex]);
    const ledgerContext = !customerAccount && (postingDate >= 0 || voucherIndex >= 0);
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
    balanceCheck = ledgerContext ? { leftLabel: 'Toplam Borç', rightLabel: 'Toplam Alacak', difference, balanced: Math.abs(difference) < 0.01 } : null;
    if (ledgerContext && voucherIndex >= 0) {
      const dateIndex = postingDate >= 0 ? postingDate : find(/^tarih$/, /^date$/);
      const typeIndex = find(/^fis_turu$/, /^voucher_type$/);
      const contextIndices = [dateIndex, typeIndex, find(/^sirket(_kodu)?$/, /^company(_code)?$/), find(/^sube(_kodu)?$/, /^branch(_code)?$/), find(/^kaynak_dosya$/)].filter((index) => index >= 0);
      const debits = checkedValues(debit);
      const credits = checkedValues(credit);
      const amounts = checkedValues(entryAmount);
      const vouchers = new Map<string, { reference: string; debit: number; credit: number; valid: boolean }>();
      nonEmptyRows.forEach((row, i) => {
        const number = String(row[voucherIndex] ?? '').trim();
        const context = contextIndices.map((index) => String(row[index] ?? '').trim());
        const key = JSON.stringify([number || `missing:${i}`, ...context]);
        const voucher = vouchers.get(key) ?? { reference: `${number || `Fiş no eksik (satır ${i + 2})`} ${context.join(' · ')}`.trim(), debit: 0, credit: 0, valid: Boolean(number) };
        let d = debits[i], c = credits[i];
        if (entryAmount >= 0 && debitCredit >= 0) {
          const side = normalizeLabel(row[debitCredit] ?? '');
          const amount = amounts[i];
          const validSide = /^(borc|debit|d|alacak|credit|c)$/.test(side);
          d = amount === null || !validSide ? null : /^(borc|debit|d)$/.test(side) ? Math.abs(amount) : 0;
          c = amount === null || !validSide ? null : /^(alacak|credit|c)$/.test(side) ? Math.abs(amount) : 0;
        }
        voucher.valid &&= d !== null && c !== null;
        voucher.debit += d ?? 0;
        voucher.credit += c ?? 0;
        vouchers.set(key, voucher);
      });
      metrics.unshift(metric('voucherCount', 'Fiş Sayısı', voucherIndex, 'count', 'number', vouchers.size));
      for (const voucher of vouchers.values()) addCheck('voucher', voucher.reference, voucher.valid ? round2(voucher.debit) : null, voucher.valid ? round2(voucher.credit) : null);
    } else if (ledgerContext) {
      addCheck('voucher', 'Fiş numarası kolonu yok; fiş bazında denklik doğrulanamadı', null, null);
    }
  }

  if (!kind) return null;
  if (balanceChecks.some((check) => check.balanced !== true)) {
    if (balanceCheck) balanceCheck.balanced = false;
    warnings.push(`DENKLIK_KONTROLU: ${balanceChecks.filter((check) => check.balanced === false).length} kontrolde fark bulundu, ${balanceChecks.filter((check) => check.balanced === null).length} kontrol hesaplanamadı. Fiş/hesap ayrıntılarını kontrol edin.`);
  }
  if (currencyUnavailable) {
    metrics = metrics.map((item) => item.format === 'currency' ? { ...item, value: null } : item);
    balanceCheck = null;
  }
  return {
    summary: { kind, label, metrics, period, balanceCheck, balanceChecks, rowsAnalyzed: nonEmptyRows.length, warnings },
    currencies,
    reportingCurrency
  };
}

function emptyResult(
  warning: string,
  transaction?: { summary: TransactionSummary; amountHeader: string; typeHeader: string | null },
  statement?: { summary: FinancialStatementSummary; currencies: string[]; reportingCurrency: string | null },
  openItemAging?: NonNullable<FinancialSpecializedAnalysis['openItemAging']>,
  /**
   * MUHASEBE CIKTILARI ERKEN CIKISLARDA DA TASINIR.
   *
   * Mizanda ciro kolonu yoktur ve fonksiyon `CIRO_KOLONU_YOK` ile erken
   * doner. Bu ciktilar o donuse konulmazsa, tam da en cok ise yaradiklari
   * dosyada kaybolurlardi. Logo'nun analiz sablonlarinda da ciro kolonu
   * yoktur; boyut kirilimi ve dagitim denetimi ayni erken cikistan gecer.
   */
  muhasebe?: {
    maliOzet: FinancialSpecializedAnalysis['maliOzet'];
    muhasebeKpis: FinancialSpecializedAnalysis['muhasebeKpis'];
    boyutKirilimi: FinancialSpecializedAnalysis['boyutKirilimi'];
    dagitimDenetimi: FinancialSpecializedAnalysis['dagitimDenetimi'];
  }
): FinancialSpecializedAnalysis {
  const maliOzet = muhasebe?.maliOzet ?? null;
  const muhasebeKpis = muhasebe?.muhasebeKpis ?? [];
  const boyutKirilimi = muhasebe?.boyutKirilimi ?? [];
  const dagitimDenetimi = muhasebe?.dagitimDenetimi ?? null;
  const warnings = [warning, ...(statement?.summary.warnings ?? []), ...(openItemAging?.warnings ?? [])];
  if (transaction && transaction.summary.directionCoveragePct < 100) {
    warnings.push(
      `ISLEM_YONU_KISMI: İşlem yönü tutarlı satırların %${transaction.summary.directionCoveragePct}'inde belirlenebildi. ` +
      'Belirsiz transferler giriş veya çıkış sayılmadı; net akış hesaplanmadı.'
    );
  }
  return {
    maliOzet,
    muhasebeKpis,
    boyutKirilimi,
    dagitimDenetimi,
    statementSummary: statement?.summary ?? null,
    openItemAging: openItemAging ?? null,
    totalRevenue: null,
    totalCost: null,
    profitBasis: 'unknown',
    salesLessPurchases: null,
    grossProfit: null,
    grossMarginPct: null,
    costDataStatus: 'missing',
    costCoveragePct: 0,
    costSource: 'none',
    manualCostRows: 0,
    totalTaxKdv: null,
    outputTaxKdv: null,
    inputTaxKdv: null,
    netTaxKdv: null,
    unclassifiedTaxKdv: null,
    cashRunwayMonths: null,
    flowBasis: 'accrual',
    monthlyCashFlow: [],
    breakEvenPoint: null,
    revenueBasis: 'unknown',
    documentTypeCertainty: 'unknown',
    currencies: statement?.currencies ?? openItemAging?.currencies ?? [],
    reportingCurrency: statement?.reportingCurrency ?? openItemAging?.reportingCurrency ?? null,
    currencyStatus: {
      status: statement?.reportingCurrency || openItemAging?.reportingCurrency ? 'single' : 'unitless',
      rateColumnPresent: false,
      missingCurrencyRows: 0,
      missingRateRows: 0,
      invalidRateRows: 0
    },
    currencySummaries: [],
    documentCounts: emptyDocumentCounts(),
    transactionSummary: transaction?.summary ?? null,
    sourceColumns: {
      revenue: null, cost: null, tax: null, outputTax: null, inputTax: null, date: null, dateKind: null,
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
function analyzeOpenItems(
  rawHeaders: string[],
  headers: string[],
  body: string[][],
  requestedAsOfDate?: string
): OpenItemAging | null {
  const find = (...patterns: RegExp[]) => headers.findIndex((header) => patterns.some((pattern) => pattern.test(header)));
  const counterpartyIndex = find(
    /^(cari|cari_kodu|cari_unvan|cari_adi|musteri|musteri_adi|customer|customer_name|customer_id|tedarikci|tedarikci_adi|supplier|supplier_name|vendor|vendor_name|vendor_id|counterparty)$/
  );
  const documentIndex = find(/^(belge_no|fatura_no|invoice_no|invoice_number|document_no|document_number|bill_no|voucher_no)$/);
  const documentDateIndex = find(/^(belge_tarihi|fatura_tarihi|invoice_date|document_date|bill_date|issue_date|posting_date)$/);
  const dueDateIndex = find(/^(vade_tarihi|son_odeme_tarihi|due_date|payment_due_date|maturity_date|invoice_due_date)$/);
  const asOfDateIndex = find(/^(rapor_tarihi|kesim_tarihi|yaslandirma_tarihi|as_of_date|report_date|cutoff_date|aging_date)$/);
  const originalAmountIndex = find(/^(fatura_tutari|belge_tutari|belge_toplami|orijinal_tutar|original_amount|invoice_amount|invoice_total|document_total|bill_amount|gross_amount)$/);
  const settledAmountIndex = find(/^(tahsil_edilen|tahsilat_tutari|odenen_tutar|kapanan_tutar|mahsup_tutari|settled_amount|paid_amount|collected_amount|applied_amount|cleared_amount)$/);
  const openAmountIndex = find(/^(acik_tutar|kalan_tutar|acik_bakiye|outstanding_amount|open_amount|amount_due|balance_due|remaining_amount|unpaid_amount)$/);
  const paymentStatusIndex = find(/^(odeme_durumu|tahsilat_durumu|payment_status|settlement_status|paid_status|status)$/);
  const openCurrencyIndex = find(/^(acik_para_birimi|open_currency|outstanding_currency)$/);
  const currencyIndex = openCurrencyIndex >= 0
    ? openCurrencyIndex
    : find(/^(para_birimi|doviz_kodu|currency|currency_code|document_currency|invoice_currency|ccy)$/);
  const directionIndex = find(/^(acik_kalem_turu|cari_turu|hesap_turu|direction|open_item_type|account_type|ar_ap)$/);
  const documentTypeIndex = find(/^(belge_turu|document_type|invoice_type)$/);
  const documentSubtypeIndex = find(/^(belge_alt_turu|document_subtype)$/);

  const amountCanBeResolved = openAmountIndex >= 0
    || (originalAmountIndex >= 0 && (settledAmountIndex >= 0 || paymentStatusIndex >= 0));
  if (dueDateIndex < 0 || !amountCanBeResolved || (counterpartyIndex < 0 && documentIndex < 0)) return null;

  const dueDates = columnToDates(body.map((row) => row[dueDateIndex] ?? ''));
  const documentDates = documentDateIndex < 0 ? [] : columnToDates(body.map((row) => row[documentDateIndex] ?? ''));
  const explicitAsOfDates = asOfDateIndex < 0 ? [] : columnToDates(body.map((row) => row[asOfDateIndex] ?? ''));
  const newest = (dates: Array<Date | null>) => dates.reduce<Date | null>(
    (latest, value) => value && (!latest || value.getTime() > latest.getTime()) ? value : latest,
    null
  );
  const requestedAsOf = requestedAsOfDate
    ? columnToDates([requestedAsOfDate])[0] ?? null
    : null;
  const explicitAsOf = newest(explicitAsOfDates);
  const fallbackAsOf = newest([...dueDates, ...documentDates]);
  const asOf = requestedAsOf ?? explicitAsOf ?? fallbackAsOf;
  if (!asOf) return null;

  const originalValues = originalAmountIndex < 0 ? [] : columnToNumbers(body.map((row) => row[originalAmountIndex] ?? ''));
  const settledValues = settledAmountIndex < 0 ? [] : columnToNumbers(body.map((row) => row[settledAmountIndex] ?? ''));
  const openValues = openAmountIndex < 0 ? [] : columnToNumbers(body.map((row) => row[openAmountIndex] ?? ''));
  const warnings: string[] = [];
  if (requestedAsOfDate && !requestedAsOf) {
    warnings.push(`YASLANDIRMA_KESIM_TARIHI_GECERSIZ: "${requestedAsOfDate}" çözümlenemedi; dosyadaki tarih kullanıldı.`);
  }
  if (!requestedAsOf && !explicitAsOf) warnings.push('YASLANDIRMA_KESIM_TARIHI_YOK: Dosyada kesim tarihi bulunmadı; veri setindeki en son belge/vade tarihi kullanıldı.');

  type BucketKey = OpenItemAging['buckets'][number]['key'];
  const bucketLabels: Record<BucketKey, string> = {
    not_due: 'Vadesi Gelmemiş', '1_30': '1–30 Gün', '31_60': '31–60 Gün',
    '61_90': '61–90 Gün', '90_plus': '90+ Gün', unknown: 'Vade Bilinmiyor'
  };
  const buckets = new Map<BucketKey, { amount: number; documents: Set<string> }>();
  const counterparties = new Map<string, { open: number; overdue: number; documents: Set<string>; oldest: number | null }>();
  const currencyBuckets = new Map<string, { open: number; overdue: number; notDue: number; documents: Set<string> }>();
  const openCurrencies = new Set<string>();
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
    const paymentStatus = paymentStatusIndex < 0 ? '' : canonicalHeader(row[paymentStatusIndex] ?? '');
    const isPaid = /^(odendi|paid|settled|closed|kapandi)$/.test(paymentStatus);
    const isUnpaid = /^(odenmedi|unpaid|open|acik)$/.test(paymentStatus);
    const resolvedSettled = settled ?? (original !== null && isPaid ? original : original !== null && isUnpaid ? 0 : null);
    const open = explicitOpen
      ?? (original !== null && resolvedSettled !== null ? original - resolvedSettled : null);
    if (open === null || !Number.isFinite(open)) { rowsSkipped += 1; return; }
    // Kapanmış belge yaşlandırmanın satırı değildir. Sıfır açık tutar toplamı
    // değiştirmese bile belge sayısını ve vade kapsamını şişirmemelidir.
    if (Math.abs(open) < 0.005) return;

    rowsAnalyzed += 1;
    if (original !== null) { documentTotal += original; originalCoverage += 1; }
    if (resolvedSettled !== null) { settledTotal += resolvedSettled; settledCoverage += 1; }
    openTotal += open;
    if (open < 0) negativeOpenCount += 1;

    if (directionIndex >= 0) {
      const direction = normalizeLabel(row[directionIndex] ?? '');
      if (/^(alacak|receivable|customer|musteri|ar)$/.test(direction)) directionKinds.add('receivable');
      if (/^(borc|payable|supplier|vendor|tedarikci|ap)$/.test(direction)) directionKinds.add('payable');
    } else if (documentTypeIndex >= 0 || documentSubtypeIndex >= 0) {
      const kind = documentCountKey(
        documentTypeIndex < 0 ? '' : row[documentTypeIndex] ?? '',
        documentSubtypeIndex < 0 ? '' : row[documentSubtypeIndex] ?? ''
      );
      if (kind === 'salesInvoices' || kind === 'salesReturns') directionKinds.add('receivable');
      if (kind === 'purchaseInvoices' || kind === 'purchaseReturns' || kind === 'expenses') directionKinds.add('payable');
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

    // Ayni dogrulama: cop deger ne `byCurrency` kovasi olur ne raporlama birimi.
    const currency = currencyIndex < 0 ? '' : paraBirimiKodu(row[currencyIndex]);
    if (currency) openCurrencies.add(currency);
    const currencyBucket = currencyBuckets.get(currency) ?? { open: 0, overdue: 0, notDue: 0, documents: new Set<string>() };
    currencyBucket.open += open;
    if (ageDays !== null && ageDays > 0) currencyBucket.overdue += open;
    if (ageDays !== null && ageDays <= 0) currencyBucket.notDue += open;
    currencyBucket.documents.add(document);
    currencyBuckets.set(currency, currencyBucket);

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
  const currencies = [...openCurrencies].sort();
  const mixedCurrency = currencies.length > 1 || (currencies.length > 0 && currencyBuckets.has(''));
  if (mixedCurrency) warnings.push(`YASLANDIRMA_KARISIK_PARA_BIRIMI: ${currencies.join(', ')}${currencyBuckets.has('') ? ', belirtilmeyen' : ''} birlikte toplanamaz; birleşik parasal yaşlandırma toplamları gösterilmedi.`);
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
  const byCurrency = [...currencyBuckets.entries()]
    .map(([currency, data]) => ({
      currency: currency || null,
      totalOpen: round(data.open),
      overdueOpen: round(data.overdue),
      notDueOpen: round(data.notDue),
      documentCount: data.documents.size
    }))
    .sort((left, right) => (left.currency ?? '').localeCompare(right.currency ?? '', 'tr'));

  return {
    direction,
    asOfDate: iso,
    asOfSource: requestedAsOf ? 'requested' : explicitAsOf ? 'file' : 'latest_available_date',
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
    byCurrency,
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
  /** Yaşlandırma kesim tarihi; saf motorun sistem saatine bağlı kalmasını önler. */
  asOfDate?: string;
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
  // ISO 20022 CreditDebitCode değerleri CRDT/DBIT'tir. Bunlar yalnızca banka
  // ekstresi bağlamında nakit yönüne çevrilir; genel muhasebe fişindeki
  // borç/alacak tarafını yanlışlıkla nakit akışı saymamak için aynı koruma
  // CRDT/DBIT kodlarında da geçerlidir.
  if (bankPerspective && /^(credit|crdt|alacak)$/.test(normalized)) return 'inflow';
  if (bankPerspective && /^(debit|dbit|borc)$/.test(normalized)) return 'outflow';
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
    /^(transaction_type|entry_type|payment_type|islem_tipi|hareket_tipi|direction|flow_direction|yon|debit_credit|credit_debit|debit_credit_indicator|credit_debit_indicator)$/.test(header));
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
    ['paymentDate', 'payment_date'], ['currency', 'currency'], ['exchangeRate', 'exchange_rate'],
    ['quantity', 'quantity'], ['documentType', 'document_type']
  ];
  for (const [role, field] of semanticRoles) {
    const semanticField = semanticMapping?.fields.find((item) => item.field === field);
    if (semanticField) delete columns[role];
    const index = semanticColumnIndex(semanticMapping, field, rawHeaders);
    if (index !== -1) columns[role] = { index, header: headers[index] };
  }
  const documentResolution = resolveFinancialDocuments(rawHeaders, body,
    semanticMapping?.fields.find((field) => field.field === 'document_type' && field.status === 'mapped')?.column);
  const documentTypeIndex = documentResolution.indices[0] ?? -1;
  const documentSubtypeIndex = headers.findIndex((header) => header === 'belge_alt_turu');
  const hasTypedPurchaseDocuments = (documentTypeIndex >= 0 || documentSubtypeIndex >= 0)
    && documentResolution.kinds.some((kind) => {
      return kind === 'purchaseInvoices' || kind === 'purchaseReturns' || kind === 'expenses';
    });
  /**
   * TEKDUZEN HESAP PLANI OZETI.
   *
   * Kanonik alanlardan `account_code` + `debit`/`credit` varsa, TARIH OLMADAN
   * mali ozet uretilir. Mizanin hicbir sey uretememesinin sebebi buydu: butun
   * muhasebe yetenekleri `TRANSACTION_DATE` sart kosuyordu, oysa mizan bir
   * anlik goruntudur ve tarih tasimaz.
   *
   * Sayilar KOLON BAZINDA cozulur; deger bazinda okumak `1.234` gibi
   * degerlerde bin kat hata uretirdi.
   */
  const hesapKoduIndex = semanticColumnIndex(semanticMapping, 'account_code', rawHeaders);
  const borcIndex = semanticColumnIndex(semanticMapping, 'debit', rawHeaders);
  const alacakIndex = semanticColumnIndex(semanticMapping, 'credit', rawHeaders);
  let maliOzet: FinancialSpecializedAnalysis['maliOzet'] = null;
  if (hesapKoduIndex >= 0 && (borcIndex >= 0 || alacakIndex >= 0)) {
    const borclar = borcIndex >= 0 ? columnToNumbers(body.map((row) => row[borcIndex] ?? '')) : [];
    const alacaklar = alacakIndex >= 0 ? columnToNumbers(body.map((row) => row[alacakIndex] ?? '')) : [];
    /**
     * TASLAK BELGE MUHASEBE KAYDI DEGILDIR.
     *
     * Mizanda risk yok -- Logo mizani zaten yalnizca onayli fisleri tasir
     * (olculdu 2026-09-11: taslak fis varken mizan "0 Kayit" donuyordu). Risk
     * FIS LISTESI aktariminda: o dosya taslak fisleri de TUTARLARIYLA icerir.
     *
     * Durum once `onay_durumu`, yoksa genel `status` kolonundan okunur;
     * ikisi de yoksa `null` gecer ve hicbir satir elenmez.
     */
    const durumIndex = [
      semanticColumnIndex(semanticMapping, 'onay_durumu', rawHeaders),
      semanticColumnIndex(semanticMapping, 'status', rawHeaders)
    ].find((index) => index >= 0) ?? -1;

    maliOzet = maliOzetCikar(body.map((row, i) => ({
      hesapKodu: row[hesapKoduIndex] ?? '',
      borc: borclar[i] ?? null,
      alacak: alacaklar[i] ?? null,
      durum: durumIndex >= 0 ? (row[durumIndex] ?? null) : null
    })));
  }

  /**
   * MUHASEBE METRIKLERI — tek merkezden.
   *
   * Formuller uc ayri yere dagilmis oldugu icin ayni sayi iki yerden farkli
   * cikabiliyordu (iade isareti, payda, mukerrer sayim). Kayit defteri her
   * metrigin formulunu ve gerekli alanlarini tek yerde tanimlar.
   */
  const muhasebeKpis = semanticMapping
    ? computeMuhasebeKpis(rawHeaders, body, semanticMapping, options.asOfDate)
    : [];

  /**
   * BOYUT KIRILIMI VE DAGITIM DENETIMI.
   *
   * Kolonlarin taninmasi tek basina bir sey hesaplamaz; burasi o kolonlari
   * sayiya cevirir. Logo bir tutari birden cok boyuta YUZDEYLE dagitir ve
   * ayni tutari her dagitim satirinda tekrar eder -- oran uygulanmazsa
   * toplam gercek tutarin katina cikar (bkz. `boyutDagitimi.test.ts`).
   */
  const boyutKirilimi = boyutKirilimiCikar(rawHeaders, body, semanticMapping);
  const dagitimDenetimi = dagitimOraniDenetle(rawHeaders, body, semanticMapping);
  const muhasebeCiktilari = { maliOzet, muhasebeKpis, boyutKirilimi, dagitimDenetimi };

  const warnings: string[] = [];
  const transaction = analyzeTransactionRows(rawHeaders, headers, body);
  const statement = analyzeFinancialStatement(rawHeaders, headers, body);
  const openItemAging = analyzeOpenItems(rawHeaders, headers, body, options.asOfDate);
  if (documentResolution.conflictingRows.length > 0) {
    return emptyResult(`BELGE_TURU_CELISKISI: ${documentResolution.conflictingRows.length} satırda belge türleri farklı yön gösteriyor (dosya satırları: ${documentResolution.conflictingRows.slice(0, 20).join(', ')}). Eşlemeyi düzeltin; ciro ve KDV hesaplanmadı.`);
  }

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
        openItemAging ?? undefined,
        muhasebeCiktilari
      );
    }
    return emptyResult('CIRO_KOLONU_YOK: Ciro/matrah/tutar anlamına gelen bir kolon bulunamadı; hareket tutarı ciro varsayılmadı.', transaction ?? undefined, undefined, undefined, muhasebeCiktilari);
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
  // Bazı fatura dışa aktarımlarında satış ve alış belgeleri aynı Net_Tutar /
  // Matrah kolonunu kullanır. Belge türü alış/gideri açıkça kanıtlıyorsa bu
  // satırlar ciroya eklenmez; aynı tutar yalnızca "alış/gider vekili" olur.
  // Bu vekil COGS veya muhasebe kârı değildir (aşağıda purchase_proxy).
  const sharedAmountPurchaseProxy = costColumn === null && hasTypedPurchaseDocuments;
  const hasCostColumn = costColumn !== null || sharedAmountPurchaseProxy;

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

  const outputTaxColumn = columns.taxAmount ?? columns.taxRate ?? null;
  const outputTaxIsRate = !columns.taxAmount && Boolean(columns.taxRate);
  const inputTaxColumn = columns.inputTaxAmount ?? null;
  const taxFollowsDocumentDirection = Boolean(
    outputTaxColumn
    && (documentTypeIndex >= 0 || documentSubtypeIndex >= 0)
    && (outputTaxIsRate || /^(kdv_tutari?|vergi_tutari?|tax_amount|vat_amount|total_tax)$/.test(outputTaxColumn.header))
  );

  // Belge tarihi varsa dönemleştirme tahakkuk bazlıdır. Tahsilat tarihi ancak
  // belge tarihi bulunmayan gerçek hareket dosyalarında nakit bazı olarak
  // kullanılır; aksi hâlde boş tahsilat tarihleri satışları trendden düşürür.
  const dateColumn = columns.documentDate ?? columns.paymentDate ?? null;
  const flowBasis: FinancialSpecializedAnalysis['flowBasis'] = columns.documentDate
    ? 'accrual'
    : columns.paymentDate ? 'cash' : 'accrual';
  if (!dateColumn) {
    warnings.push('TARIH_KOLONU_YOK: Tarih kolonu bulunamadığı için aylık akış hesaplanmadı.');
  } else if (flowBasis === 'accrual') {
    warnings.push('TAHAKKUK_BAZI: Aylık akış fatura/belge tarihine göre hesaplandı; tahsilat tarihi bilinmediği için gerçek nakit akışı değildir.');
  }

  let totalRevenue = 0;
  let totalCost = 0;
  let totalOutputTax = 0;
  let totalInputTax = 0;
  // Belge türü kolonu varken tanınamayan satırların vergisi Hesaplanan KDV'ye
  // eklenmez; "Sınıflandırılamayan KDV" olarak ayrı bildirilir.
  let unclassifiedTaxRows = 0;
  let totalUnclassifiedTax = 0;
  // İade etkisi kanıtı: kaç satır belge türüne göre negatif çevrildi?
  let salesReturnRows = 0;
  let purchaseReturnRows = 0;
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

  const monthly = new Map<string, { inflow: number; outflow: number; outputTax: number; inputTax: number }>();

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
      ? (documentTypeIndex >= 0 || documentSubtypeIndex >= 0 ? 'known' : 'unknown')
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

  const rateValues = columns.exchangeRate ? columnValues(columns.exchangeRate.index) : null;
  const currencyContract = resolveCurrencyContract(
    body,
    columns.currency?.index ?? -1,
    rateValues,
    columns.exchangeRate?.index ?? -1
  );
  const { currencies } = currencyContract;
  if (currencyContract.missingCurrencyRows.length > 0) {
    warnings.push(
      `PARA_BIRIMI_EKSIK: ${currencyContract.missingCurrencyRows.length} parasal satırda para birimi boş; ` +
      'birleşik toplamlar gösterilmedi.'
    );
  }
  if (currencyContract.missingRateRows.length > 0) {
    warnings.push(
      `KUR_DEGERI_EKSIK: ${currencyContract.missingRateRows.length} yabancı para satırında kur boş; ` +
      'TRY satırlarında boş kur 1 kabul edilir, yabancı para için kur zorunludur.'
    );
  }
  if (currencyContract.invalidRateRows.length > 0) {
    warnings.push(
      `KUR_DEGERI_GECERSIZ: ${currencyContract.invalidRateRows.length} satırda kur sıfır, negatif veya baz para için 1 dışında.`
    );
  }
  if (currencyContract.baseCurrencyAmbiguous) {
    warnings.push('KUR_BAZ_PARA_BELIRSIZ: TRY yok ve yalnızca bir para birimini baz (kur=1) olarak belirlemek mümkün değil.');
  }
  if (!currencyContract.summable) {
    const reasons = [
      currencyContract.missingCurrencyRows.length > 0 ? 'eksik para birimi' : null,
      currencyContract.missingRateRows.length > 0 ? 'eksik kur' : null,
      currencyContract.invalidRateRows.length > 0 ? 'geçersiz kur' : null,
      currencyContract.baseCurrencyAmbiguous ? 'belirsiz baz para' : null
    ].filter(Boolean).join(', ');
    warnings.push(
      `KARISIK_PARA_BIRIMI: Para birimi sözleşmesi tamamlanamadı (${reasons || 'uyumsuz para birimleri'}); ` +
      'birleşik ciro, maliyet, KDV ve dönem toplamları gösterilmedi. Para birimi kırılımları kullanılabilir.'
    );
  } else if (currencyContract.conversionApplied) {
    warnings.push(
      `KUR_ILE_CEVRILDI: Tutarlar dosyadaki kur değerleri kullanılarak ${currencyContract.reportingCurrency} birimine çevrildi ` +
      `(${currencies.join(', ')}). Kur değerleri veriden okundu, tahmin edilmedi.`
    );
  }

  /** Satırın tutarını raporlama birimine çevirir. */
  const inBaseCurrency = (value: number | null, rowIndex: number): number | null => {
    if (value === null) return null;
    if (!currencyContract.conversionApplied) return value;
    const rate = currencyContract.effectiveRates[rowIndex];
    return rate === null ? null : value * rate;
  };

  const revenueValues = columnValues(revenueColumn.index);
  const costValues = costColumn ? columnValues(costColumn.index) : null;
  const outputTaxValues = outputTaxColumn ? columnValues(outputTaxColumn.index) : null;
  const inputTaxValues = inputTaxColumn ? columnValues(inputTaxColumn.index) : null;
  const grossValues = columns.revenueGross ? columnValues(columns.revenueGross.index) : null;
  // Gün/ay sırası da kolon bütünüyle belirlenir: aa/gg/yyyy biçimli bir
  // dosyada satır satır okumak, üç aylık veriyi on iki aya yayıyordu.
  const dateValues = dateColumn ? columnToDates(body.map((row) => row[dateColumn.index] ?? '')) : null;
  const documentCounts = emptyDocumentCounts();
  const costRowKinds: Array<keyof DocumentCountSummary> = [];
  type CurrencySummaryAccumulator = {
    documentCount: number;
    totalRevenue: number;
    totalCost: number;
    hasCost: boolean;
    outputTax: number;
    inputTax: number;
    counts: DocumentCountSummary;
  };
  const currencySummaryMap = new Map<string, CurrencySummaryAccumulator>();

  for (const [rowIndex, row] of body.entries()) {
    if (row.every((cell) => !cell || !cell.trim())) continue;

    const documentKind = documentResolution.kinds[rowIndex];
    documentCounts[documentKind] += 1;
    const currency = columns.currency
      ? (row[columns.currency.index] ?? '').trim().toLocaleUpperCase('tr-TR')
      : '';
    const summary = currencySummaryMap.get(currency) ?? {
      documentCount: 0, totalRevenue: 0, totalCost: 0, hasCost: false,
      outputTax: 0, inputTax: 0, counts: emptyDocumentCounts()
    };
    summary.documentCount += 1;
    summary.counts[documentKind] += 1;
    currencySummaryMap.set(currency, summary);

    // Tutarlar raporlama birimine çevrilerek toplanır (kur varsa).
    const rawDocumentAmount = revenueValues[rowIndex];
    const documentAmount = inBaseCurrency(rawDocumentAmount, rowIndex);
    if (documentAmount === null) {
      rowsSkipped += 1;
      continue;
    }
    rowsAnalyzed += 1;
    const purchaseDocument = documentKind === 'purchaseInvoices'
      || documentKind === 'purchaseReturns'
      || documentKind === 'expenses';
    const amountIsPurchaseProxy = sharedAmountPurchaseProxy && purchaseDocument;
    const rawRevenue = amountIsPurchaseProxy ? 0 : rawDocumentAmount;
    const revenue = amountIsPurchaseProxy ? 0 : documentAmount;
    // Satış iadesinin işaretine güvenilmez: belge türü negatif etkiyi belirler.
    // Diğer satırlarda dosyadaki işaret korunur (negatif matrah satış düşüşüdür).
    if (documentKind === 'salesReturns') salesReturnRows += 1;
    const signedRevenue = documentKind === 'salesReturns'
      ? -Math.abs(revenue)
      : revenue;
    totalRevenue += signedRevenue;
    summary.totalRevenue += documentKind === 'salesReturns'
      ? -Math.abs(rawRevenue ?? 0)
      : (rawRevenue ?? 0);

    // Dosyadan okunan maliyet önceliklidir; elle girilen değer yalnızca
    // dosyada maliyet YOKKEN devreye girer. Aksi hâlde kullanıcının bir kereki
    // girişi, sonradan gelen gerçek muhasebe verisini sessizce ezerdi.
    const rawFileCost = costValues
      ? costValues[rowIndex]
      : amountIsPurchaseProxy ? rawDocumentAmount : null;
    const fileCost = inBaseCurrency(rawFileCost, rowIndex);
    const manualCost = fileCost === null ? manualCostForRow(row, rowIndex) : null;
    if (manualCost !== null) rowsManualCost += 1;
    const cost = fileCost ?? manualCost;
    // Aylık akışta kullanılacak imzalı maliyet; maliyeti olmayan satırda null.
    // Yalnızca açıkça alış iadesi sınıflandırılan satırda işaret zorlanır.
    const signedCost = cost === null
      ? null
      : documentKind === 'purchaseReturns' ? -Math.abs(cost) : cost;
    if (cost === null) {
      if (revenue !== 0) rowsRevenueOnly += 1;
    } else {
      if (revenue === 0) rowsCostOnly += 1;
      else rowsWithBoth += 1;
      // Alış iadesi de işaretine güvenilmez: alış tarafında negatif etkidir.
      if (documentKind === 'purchaseReturns') purchaseReturnRows += 1;
      totalCost += signedCost!;
      summary.totalCost += documentKind === 'purchaseReturns'
        ? -Math.abs(rawFileCost ?? manualCost ?? 0)
        : (rawFileCost ?? manualCost ?? 0);
      summary.hasCost = true;
      if (revenue === 0) costRowKinds.push(documentKind);
      if (columns.costType) {
        const kind = normalizeLabel(row[columns.costType.index] || '');
        if (/sabit|fixed/.test(kind)) fixedCost += cost;
        else if (/degisken|variable/.test(kind)) variableCost += cost;
        else unclassifiedCost += cost;
      }
    }

    let outputTax: number | null = null;
    let inputTax: number | null = null;
    if (outputTaxColumn) {
      // KDV tutarı da aynı birime çevrilir; oran ise birimsizdir.
      const rawTax = outputTaxIsRate
        ? (outputTaxValues ? outputTaxValues[rowIndex] : null)
        : inBaseCurrency(outputTaxValues ? outputTaxValues[rowIndex] : null, rowIndex);
      if (rawTax !== null) {
        // Genel KDV_Tutari/KDV_Orani kolonu belge türüne göre yön değiştirir:
        // satışta hesaplanan, alış/giderde indirilecek KDV'dir. Açıkça
        // "hesaplanan_kdv" adlı kolon ise alış tarafına taşınmaz.
        const taxBase = amountIsPurchaseProxy ? (signedCost ?? 0) : signedRevenue;
        const directedTax = outputTaxIsRate ? (taxBase * rawTax) / 100 : rawTax;
        const signedTax = documentKind === 'salesReturns' || documentKind === 'purchaseReturns'
          ? -Math.abs(directedTax)
          : directedTax;
        if ((documentTypeIndex >= 0 || documentSubtypeIndex >= 0) && documentKind === 'other') {
          // Belge türü kolonu var ama değer tanınamıyor: bütün vergiyi
          // Hesaplanan KDV kabul etmek yasak; ayrı biriktirilir.
          totalUnclassifiedTax += Math.abs(signedTax);
          unclassifiedTaxRows += 1;
        } else if (purchaseDocument && taxFollowsDocumentDirection) {
          inputTax = signedTax;
          totalInputTax += inputTax;
          const nativeInputTax = outputTaxIsRate
            ? ((rawFileCost ?? 0) * rawTax) / 100
            : (outputTaxValues?.[rowIndex] ?? 0);
          summary.inputTax += documentKind === 'purchaseReturns'
            ? -Math.abs(nativeInputTax)
            : nativeInputTax;
        } else {
          outputTax = signedTax;
          totalOutputTax += outputTax;
          const nativeOutputTax = outputTaxIsRate
            ? ((rawRevenue ?? 0) * rawTax) / 100
            : (outputTaxValues?.[rowIndex] ?? 0);
          summary.outputTax += documentKind === 'salesReturns'
            ? -Math.abs(nativeOutputTax)
            : nativeOutputTax;
        }
      }
    }
    const rawInputTax = inBaseCurrency(inputTaxValues ? inputTaxValues[rowIndex] : null, rowIndex);
    // Alış iadesi indirilecek KDV'yi de azaltır.
    const explicitInputTax = documentKind === 'purchaseReturns' && rawInputTax !== null
      ? -Math.abs(rawInputTax)
      : rawInputTax;
    if (explicitInputTax !== null) {
      inputTax = (inputTax ?? 0) + explicitInputTax;
      totalInputTax += explicitInputTax;
      const nativeExplicitInputTax = inputTaxValues?.[rowIndex] ?? 0;
      summary.inputTax += documentKind === 'purchaseReturns'
        ? -Math.abs(nativeExplicitInputTax)
        : nativeExplicitInputTax;
    }

    // Tutarlılık denetimi: matrah + KDV, net tutarı vermeli. Vermiyorsa
    // kolonlardan biri beklediğimiz anlamda değildir; sonucu sessizce
    // kabul etmek yerine uyarı üretiriz. İade satırlarında brüt kolonun
    // işareti bilinemediği için denetim yapılmaz.
    const documentTax = outputTax ?? inputTax;
    if (documentKind !== 'salesReturns' && documentKind !== 'purchaseReturns'
      && columns.revenueNet && columns.revenueGross && documentTax !== null) {
      const gross = inBaseCurrency(grossValues ? grossValues[rowIndex] : null, rowIndex);
      const netBase = amountIsPurchaseProxy ? (signedCost ?? 0) : signedRevenue;
      if (gross !== null && Math.abs(netBase + documentTax - gross) > Math.max(0.02, Math.abs(gross) * 0.01)) {
        taxMismatches += 1;
      }
    }

    if (dateColumn) {
      const key = monthKeyOf(dateValues ? dateValues[rowIndex] : null);
      const rawDate = row[dateColumn.index]?.trim() ?? '';
      if (!key && rawDate) {
        unparsableDates += 1;
      } else if (key) {
        const bucket = monthly.get(key) || { inflow: 0, outflow: 0, outputTax: 0, inputTax: 0 };
        bucket.inflow += signedRevenue;
        bucket.outflow += signedCost ?? 0;
        bucket.outputTax += outputTax ?? 0;
        bucket.inputTax += inputTax ?? 0;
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
  if (salesReturnRows > 0) {
    warnings.push(`SATIS_IADES_DUSULDU: ${salesReturnRows} satış iadesi satırı belge türüne göre satış matrahı ve hesaplanan KDV'den düşüldü; tutarın işaretine güvenilmedi.`);
  }
  if (unclassifiedTaxRows > 0) {
    warnings.push(
      `SINIFLANDIRILAMAYAN_KDV: ${unclassifiedTaxRows} satırın belge türü tanınamadığı için ` +
      `${round2(totalUnclassifiedTax)} tutarındaki vergisi Hesaplanan KDV'ye eklenmedi; ` +
      'ayrı raporlanır. Belge türü kolonundaki değerleri kontrol edin.'
    );
  }
  if (rowsAnalyzed === 0) {
    return emptyResult('SAYISAL_VERI_YOK: Hiçbir satırda geçerli bir ciro değeri bulunamadı.', undefined, undefined, undefined, muhasebeCiktilari);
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
    .map(([month, flow]) => {
      const netTax = flow.outputTax - flow.inputTax;
      return {
        month,
        inflow: round2(flow.inflow),
        outflow: costIsComplete ? round2(flow.outflow) : null,
        outputTax: round2(flow.outputTax),
        inputTax: round2(flow.inputTax),
        netTax: round2(netTax),
        // `tax`, eski istemciler için net KDV takma adıdır.
        tax: round2(netTax),
        net: costIsComplete ? round2(flow.inflow - flow.outflow - netTax) : null
      };
    });

  const allLedgerCostsArePurchases = costRowKinds.length > 0 && costRowKinds.every((kind) =>
    kind === 'purchaseInvoices' || kind === 'purchaseReturns' || kind === 'expenses'
  );
  const typedPurchaseLedger = (documentTypeIndex >= 0 || documentSubtypeIndex >= 0)
    && allLedgerCostsArePurchases;
  const profitBasis: FinancialSpecializedAnalysis['profitBasis'] = !costIsComplete
    ? 'unknown'
    : (ledgerShape && allLedgerCostsArePurchases) || typedPurchaseLedger
      ? 'purchase_proxy'
      : 'cogs';
  const difference = costIsComplete ? round2(totalRevenue - totalCost) : null;
  const salesLessPurchases = profitBasis === 'purchase_proxy' ? difference : null;
  const grossProfit = profitBasis === 'cogs' ? difference : null;
  const grossMarginPct = profitBasis === 'cogs' && totalRevenue !== 0
    ? Math.round(((totalRevenue - totalCost) / totalRevenue) * 1000) / 10
    : null;
  if (profitBasis === 'purchase_proxy') {
    warnings.push(
      'ALIS_GIDER_KAR_DEGIL: Alış/gider belgeleri satılan malın maliyeti değildir; Satış − Alış/Gider farkı ' +
      'gösterilir ancak brüt kâr ve marj hesaplanmaz.'
    );
  }

  // Başabaş noktası = sabit maliyet / katkı payı oranı. Bu yalnızca sabit ve
  // değişken maliyet ayrıştırılabildiğinde tanımlıdır; eski sürüm toplam
  // maliyeti sabit maliyet sanıp bir sayı üretiyordu — o sayının finansal bir
  // karşılığı yoktu.
  let breakEvenPoint: number | null = null;
  if (profitBasis === 'cogs' && columns.costType && fixedCost > 0 && totalRevenue > 0) {
    const contributionMarginRatio = (totalRevenue - variableCost) / totalRevenue;
    if (contributionMarginRatio > 0) {
      breakEvenPoint = round2(fixedCost / contributionMarginRatio);
      if (unclassifiedCost > 0) {
        warnings.push(`BASABAS_KISMI: ${round2(unclassifiedCost)} tutarındaki maliyet sabit/değişken olarak sınıflanmadığı için başabaş hesabına girmedi.`);
      }
    } else {
      warnings.push('BASABAS_HESAPLANAMADI: Katkı payı sıfır veya negatif olduğu için başabaş noktası tanımlı değil.');
    }
  } else if (profitBasis === 'cogs') {
    warnings.push('BASABAS_HESAPLANAMADI: Sabit/değişken maliyet ayrımı (ör. "gider_turu" kolonu) olmadan başabaş noktası hesaplanamaz.');
  }

  // Nakit runway, dönem başı nakit mevcudunu gerektirir; brüt kâr nakit
  // değildir. Bilanço/kasa verisi olmadan tahmin üretmiyoruz.
  const cashRunwayMonths = null;
  warnings.push('RUNWAY_HESAPLANAMADI: Nakit mevcudu (kasa/banka bakiyesi) verisi olmadan nakit tükenme süresi hesaplanamaz.');

  // Karışık para birimi çevrilemiyorsa toplanmış hiçbir büyüklük anlamlı
  // değildir: ciro, maliyet, kâr, KDV, aylık akış ve başabaş noktası
  // gösterilmez. Satır sayıları ve kolon bilgisi yine raporlanır.
  const toplanabilir = currencyContract.summable;
  const currencySummaries = [...currencySummaryMap.entries()]
    .map(([currency, item]) => {
      const perCurrencyCost = item.hasCost ? round2(item.totalCost) : null;
      return {
        currency: currency || null,
        documentCount: item.documentCount,
        totalRevenue: round2(item.totalRevenue),
        totalCost: perCurrencyCost,
        salesLessPurchases: profitBasis === 'purchase_proxy' && perCurrencyCost !== null
          ? round2(item.totalRevenue - perCurrencyCost)
          : null,
        outputTax: outputTaxColumn ? round2(item.outputTax) : null,
        inputTax: inputTaxColumn || taxFollowsDocumentDirection ? round2(item.inputTax) : null,
        netTax: outputTaxColumn || inputTaxColumn || taxFollowsDocumentDirection ? round2(item.outputTax - item.inputTax) : null,
        salesInvoiceCount: item.counts.salesInvoices,
        salesReturnCount: item.counts.salesReturns,
        purchaseInvoiceCount: item.counts.purchaseInvoices,
        purchaseReturnCount: item.counts.purchaseReturns
      };
    })
    .sort((left, right) => (left.currency ?? '').localeCompare(right.currency ?? ''));

  return {
    maliOzet,
    muhasebeKpis,
    boyutKirilimi,
    dagitimDenetimi,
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
    profitBasis,
    salesLessPurchases: toplanabilir ? salesLessPurchases : null,
    grossProfit: toplanabilir ? grossProfit : null,
    grossMarginPct: toplanabilir ? grossMarginPct : null,
    outputTaxKdv: toplanabilir && outputTaxColumn ? round2(totalOutputTax) : null,
    inputTaxKdv: toplanabilir && (inputTaxColumn || taxFollowsDocumentDirection) ? round2(totalInputTax) : null,
    netTaxKdv: toplanabilir && (outputTaxColumn || inputTaxColumn || taxFollowsDocumentDirection) ? round2(totalOutputTax - totalInputTax) : null,
    totalTaxKdv: toplanabilir && outputTaxColumn ? round2(totalOutputTax) : null,
    unclassifiedTaxKdv: unclassifiedTaxRows > 0 ? round2(totalUnclassifiedTax) : null,
    cashRunwayMonths,
    flowBasis,
    monthlyCashFlow: toplanabilir ? monthlyCashFlow : [],
    breakEvenPoint: toplanabilir ? breakEvenPoint : null,
    documentTypeCertainty,
    currencies,
    reportingCurrency: toplanabilir ? currencyContract.reportingCurrency : null,
    currencyStatus: {
      status: columns.currency
        ? currencyContract.summable
          ? currencyContract.conversionApplied ? 'converted' : 'single'
          : 'blocked'
        : 'unitless',
      rateColumnPresent: currencyContract.rateColumnPresent,
      missingCurrencyRows: currencyContract.missingCurrencyRows.length,
      missingRateRows: currencyContract.missingRateRows.length,
      invalidRateRows: currencyContract.invalidRateRows.length
    },
    currencySummaries,
    documentCounts,
    transactionSummary: transaction?.summary ?? null,
    revenueBasis,
    sourceColumns: {
      // Kullanıcı hangi kolonun okunduğunu kendi dosyasındaki hâliyle görsün
      // diye ham başlık döndürülür, normalize edilmiş biçim değil.
      revenue: rows[0][revenueColumn.index] ?? revenueColumn.header,
      cost: costColumn
        ? rows[0][costColumn.index] ?? costColumn.header
        : sharedAmountPurchaseProxy ? rows[0][revenueColumn.index] ?? revenueColumn.header : null,
      outputTax: outputTaxColumn ? rows[0][outputTaxColumn.index] ?? outputTaxColumn.header : null,
      inputTax: inputTaxColumn
        ? rows[0][inputTaxColumn.index] ?? inputTaxColumn.header
        : sharedAmountPurchaseProxy && outputTaxColumn
          ? rows[0][outputTaxColumn.index] ?? outputTaxColumn.header
          : null,
      tax: outputTaxColumn ? rows[0][outputTaxColumn.index] ?? outputTaxColumn.header : null,
      date: dateColumn ? rows[0][dateColumn.index] ?? dateColumn.header : null,
      dateKind: dateColumn ? (columns.documentDate ? 'document' : 'payment') : null,
      transactionAmount: transaction?.amountHeader ?? null,
      transactionType: transaction?.typeHeader ?? null
    },
    rowsAnalyzed,
    rowsSkipped,
    warnings
  };
}
