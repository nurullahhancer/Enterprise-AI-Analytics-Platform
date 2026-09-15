/**
 * Kanonik muhasebe belge modeli.
 *
 * Amaç: her muhasebe programına ayrı bir istemci yazmak yerine, hepsinin
 * verisini **tek bir belge modeline** indirmek. Program çeşitliliği kodda
 * değil, eşleme şablonlarında (bkz. `profiles.ts`) yaşar; yeni bir program
 * desteklemek yeni kod değil yeni bir şablon demektir.
 *
 * Modelin ikinci işi, kanonik kayıtları mevcut analiz yığınının okuduğu sabit
 * kolonlu bir CSV'ye çevirmektir. Böylece muhasebe verisi ayrı bir ada olmaz;
 * finansal motor, KPI'lar, panolar ve "Veriye Sor" hiçbir değişiklik olmadan
 * bu veriyi kullanır.
 */

export type DocumentType =
  | 'sales_invoice'      // satış faturası
  | 'purchase_invoice'   // alış faturası
  | 'expense'            // gider fişi / masraf
  | 'payment_in'         // tahsilat
  | 'payment_out';       // ödeme

export const DOCUMENT_TYPES: readonly DocumentType[] = [
  'sales_invoice', 'purchase_invoice', 'expense', 'payment_in', 'payment_out'
];

/** Ana belge türünü bozmadan iade yönünü kalıcılaştırır. */
export type DocumentSubtype = 'sales_return' | 'purchase_return';

export const DOCUMENT_SUBTYPE_LABEL: Record<DocumentSubtype, string> = {
  sales_return: 'satis_iade',
  purchase_return: 'alis_iade'
};

/** Belge türünün Türkçe etiketi — kanonik CSV'de ve arayüzde kullanılır. */
export const DOCUMENT_TYPE_LABEL: Record<DocumentType, string> = {
  sales_invoice: 'satis_faturasi',
  purchase_invoice: 'alis_faturasi',
  expense: 'gider',
  payment_in: 'tahsilat',
  payment_out: 'odeme'
};

/**
 * Belge türünün nereden geldiği — **kaydedilen veriye yazılır.**
 *
 * Ölçüldü: şablon varsayımı yalnızca önizleme yanıtında duruyordu; kanonik CSV
 * varsayılan türü kesin bilgi gibi yazıyor ve kayıttan sonra bu bilgi tamamen
 * kayboluyordu. Belge türü kolonu olmayan bir alış listesi satış şablonuyla
 * aktarılırsa ciro sessizce şişer ve hiçbir aşamada bunu fark edecek bir işaret
 * kalmaz. Provenance veriyle birlikte taşınmalıdır.
 */
export type DocumentTypeProvenance = 'column' | 'explicit' | 'profile_default';

/** Kanonik CSV'de görünen Türkçe karşılıklar. */
export const DOCUMENT_TYPE_PROVENANCE_LABEL: Record<DocumentTypeProvenance, string> = {
  column: 'kolon',
  explicit: 'secim',
  profile_default: 'varsayim'
};

export interface CanonicalDocument {
  documentType: DocumentType;
  documentSubtype: DocumentSubtype | null;
  /** Türün veriden mi okunduğu, kullanıcı seçimi mi, şablon varsayımı mı. */
  documentTypeSource: DocumentTypeProvenance;
  documentNo: string | null;
  documentDate: string | null;   // ISO yyyy-mm-dd
  dueDate: string | null;
  paymentDate: string | null;
  counterparty: string | null;   // cari hesap
  taxNumber: string | null;
  description: string | null;
  accountCode: string | null;    // hesap planı kodu
  category: string | null;
  costType: 'sabit' | 'degisken' | null;
  currency: string | null;
  exchangeRate: number | null;
  netAmount: number | null;      // matrah (KDV hariç)
  taxRate: number | null;
  taxAmount: number | null;
  grossAmount: number | null;    // KDV dahil toplam
  paymentStatus: string | null;
  paidAmount: number | null;
  openAmount: number | null;
  openItemType: string | null;
  openCurrency: string | null;
  debitBaseAmount: number | null;
  creditBaseAmount: number | null;
  baseCurrency: string | null;
  quantity: number | null;
  unitPrice: number | null;
  discountRate: number | null;
  discountAmount: number | null;
  /** Kaynak dosyadaki fiziksel satır numarası (başlık dahil) — denetim izi. */
  sourceRow: number;
}

export const CANONICAL_FIELDS = [
  'documentType', 'documentSubtype', 'documentNo', 'documentDate', 'dueDate', 'paymentDate',
  'counterparty', 'taxNumber', 'description', 'accountCode', 'category',
  'costType', 'currency', 'exchangeRate', 'netAmount', 'taxRate',
  'taxAmount', 'grossAmount', 'paymentStatus', 'paidAmount', 'openAmount', 'openItemType',
  'openCurrency', 'debitBaseAmount', 'creditBaseAmount', 'baseCurrency',
  'quantity', 'unitPrice', 'discountRate', 'discountAmount'
] as const;

export type CanonicalField = (typeof CANONICAL_FIELDS)[number];

/**
 * Kanonik CSV başlıkları.
 *
 * İsimler bilinçli olarak `intelligence/engines/financial.ts`'in tanıdığı
 * biçimde seçilmiştir (`matrah`, `kdv_tutari`, `net_tutar`, `maliyet`,
 * `gider_turu`, `belge_tarihi`, `tahsilat_tarihi`, `cari_hesap`): eşleme
 * katmanı herhangi bir programın export'unu bu biçime çevirdiğinde finansal
 * motor hiçbir tahmin yapmak zorunda kalmaz.
 */
export const CANONICAL_CSV_HEADERS = [
  'belge_turu',
  'belge_alt_turu',
  'belge_turu_kaynagi',
  'belge_no',
  'belge_tarihi',
  'vade_tarihi',
  'tahsilat_tarihi',
  'cari_hesap',
  'vergi_no',
  'aciklama',
  'hesap_kodu',
  'kategori',
  'gider_turu',
  'para_birimi',
  'kur',
  'matrah',
  'kdv_orani',
  'kdv_tutari',
  'net_tutar',
  'maliyet',
  'indirilecek_kdv',
  'tahsilat_tutari',
  'odeme_tutari'
  ,'belge_toplami', 'odeme_durumu', 'odenen_tutar', 'acik_tutar', 'acik_kalem_turu', 'acik_para_birimi',
  'baz_borc', 'baz_alacak', 'baz_para_birimi',
  'miktar', 'birim_fiyat', 'iskonto_orani', 'iskonto_tutari', 'kaynak_satir'
] as const;

function csvCell(value: string | number | null): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",;\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function numberCell(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '';
  // Kanonik CSV nokta ondalıklıdır; yerelleştirme yalnızca sunumda yapılır.
  return String(Math.round(value * 100) / 100);
}

function rateCell(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '';
  return String(Math.round(value * 1_000_000) / 1_000_000);
}

/**
 * Belge türüne göre tutarların hangi kolona yazılacağını belirler.
 *
 * - **Satış**: matrah/KDV/net tutar ciro tarafına yazılır.
 * - **Alış ve gider**: tutar `maliyet` kolonuna yazılır ve **KDV hariç**
 *   tutulur; alış KDV'si indirilebilir olduğu için maliyetin parçası değildir,
 *   ayrı `indirilecek_kdv` kolonunda taşınır. Ciro kolonları 0 yazılır — boş
 *   bırakılırsa finansal motor satırı "sayısal olmayan" sayıp atlar.
 * - **Tahsilat/ödeme**: nakit hareketidir, ciro veya gider değildir; kendi
 *   kolonlarına yazılır ki gelir tablosu iki kez saymasın.
 */
function amountColumns(document: CanonicalDocument): Record<string, string> {
  const empty = {
    matrah: '', kdv_orani: '', kdv_tutari: '', net_tutar: '',
    maliyet: '', indirilecek_kdv: '', tahsilat_tutari: '', odeme_tutari: ''
  };

  switch (document.documentType) {
    case 'sales_invoice':
      return {
        ...empty,
        matrah: numberCell(document.netAmount),
        kdv_orani: numberCell(document.taxRate),
        kdv_tutari: numberCell(document.taxAmount),
        net_tutar: numberCell(document.grossAmount)
      };
    case 'purchase_invoice':
    case 'expense':
      return {
        ...empty,
        matrah: '0',
        maliyet: numberCell(document.netAmount ?? document.grossAmount),
        indirilecek_kdv: numberCell(document.taxAmount)
      };
    case 'payment_in':
      return { ...empty, matrah: '0', tahsilat_tutari: numberCell(document.grossAmount ?? document.netAmount) };
    case 'payment_out':
      return { ...empty, matrah: '0', odeme_tutari: numberCell(document.grossAmount ?? document.netAmount) };
    default:
      return empty;
  }
}

/**
 * Her dosyada bulunması gereken çekirdek kolonlar. Tamamen boş olsalar bile
 * kanonik biçimin tanınabilir kalması için korunurlar.
 */
const CORE_CSV_HEADERS: ReadonlySet<string> = new Set([
  // `belge_turu_kaynagi` çekirdek kolondur: türün varsayım olduğu bilgisi,
  // türün kendisi kadar önemlidir ve hiçbir koşulda düşürülmemelidir.
  'belge_turu', 'belge_turu_kaynagi', 'belge_no', 'belge_tarihi', 'cari_hesap', 'matrah', 'kdv_tutari', 'net_tutar'
]);

/**
 * Kanonik belgeleri, analiz yığınının doğrudan okuyabileceği CSV'ye çevirir.
 *
 * Hiçbir satırında değer olmayan opsiyonel kolonlar çıktıya yazılmaz. Bunun
 * nedeni kozmetik değil: baştan sona boş bir kolon, veri profilleyicide
 * "kategorik alan" gibi görünüp panoların onu gruplama ekseni seçmesine ve
 * veri kalitesi skorunun sahte biçimde düşmesine yol açıyordu.
 */
export function toCanonicalCsv(documents: CanonicalDocument[]): string {
  const populated = new Set<string>();
  const rowsForScan = documents.map((document) => buildRow(document));
  for (const row of rowsForScan) {
    for (const header of CANONICAL_CSV_HEADERS) {
      if (row[header] !== '') populated.add(header);
    }
  }
  const headers = CANONICAL_CSV_HEADERS.filter((header) => CORE_CSV_HEADERS.has(header) || populated.has(header));

  const lines = [headers.join(',')];
  for (const row of rowsForScan) {
    lines.push(headers.map((header) => row[header]).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function buildRow(document: CanonicalDocument): Record<(typeof CANONICAL_CSV_HEADERS)[number], string> {
  {
    const amounts = amountColumns(document);
    const row: Record<(typeof CANONICAL_CSV_HEADERS)[number], string> = {
      belge_turu: DOCUMENT_TYPE_LABEL[document.documentType],
      belge_alt_turu: document.documentSubtype ? DOCUMENT_SUBTYPE_LABEL[document.documentSubtype] : '',
      belge_turu_kaynagi: DOCUMENT_TYPE_PROVENANCE_LABEL[document.documentTypeSource],
      belge_no: csvCell(document.documentNo),
      belge_tarihi: csvCell(document.documentDate),
      vade_tarihi: csvCell(document.dueDate),
      tahsilat_tarihi: csvCell(document.paymentDate),
      cari_hesap: csvCell(document.counterparty),
      vergi_no: csvCell(document.taxNumber),
      aciklama: csvCell(document.description),
      hesap_kodu: csvCell(document.accountCode),
      kategori: csvCell(document.category),
      gider_turu: csvCell(document.costType),
      para_birimi: csvCell(document.currency),
      kur: rateCell(document.exchangeRate),
      matrah: amounts.matrah,
      kdv_orani: amounts.kdv_orani,
      kdv_tutari: amounts.kdv_tutari,
      net_tutar: amounts.net_tutar,
      maliyet: amounts.maliyet,
      indirilecek_kdv: amounts.indirilecek_kdv,
      tahsilat_tutari: amounts.tahsilat_tutari,
      odeme_tutari: amounts.odeme_tutari,
      belge_toplami: numberCell(document.grossAmount ?? document.netAmount),
      odeme_durumu: csvCell(document.paymentStatus),
      odenen_tutar: numberCell(document.paidAmount),
      acik_tutar: numberCell(document.openAmount),
      acik_kalem_turu: csvCell(document.openItemType),
      acik_para_birimi: csvCell(document.openCurrency),
      baz_borc: numberCell(document.debitBaseAmount),
      baz_alacak: numberCell(document.creditBaseAmount),
      baz_para_birimi: csvCell(document.baseCurrency),
      miktar: numberCell(document.quantity),
      birim_fiyat: numberCell(document.unitPrice),
      iskonto_orani: numberCell(document.discountRate),
      iskonto_tutari: numberCell(document.discountAmount),
      kaynak_satir: String(document.sourceRow)
    };
    return row;
  }
}

export interface CanonicalSummary {
  documentCount: number;
  byType: Record<DocumentType, number>;
  bySubtype: Record<DocumentSubtype, number>;
  byCurrency: Record<string, {
    documentCount: number; salesNet: number; salesGross: number; purchaseNet: number; purchaseGross: number;
    outputTax: number; inputTax: number; netTax: number;
    salesReturnCount: number; salesReturnGross: number; purchaseReturnCount: number; purchaseReturnGross: number;
  }>;
  taxSummary: { output: number | null; input: number | null; net: number | null };
  totalNet: number | null;
  totalTax: number | null;
  totalGross: number | null;
  dateRange: { from: string | null; to: string | null };
  counterpartyCount: number;
  currencies: string[];
  reportingCurrency: string | null;
  conversionApplied: boolean;
  currencyWarning: string | null;
}

/** İçe aktarma sonrası kullanıcıya gösterilecek özet — neyin geldiğini görsün. */
export function summarizeDocuments(documents: CanonicalDocument[]): CanonicalSummary {
  const byType = DOCUMENT_TYPES.reduce((accumulator, type) => {
    accumulator[type] = 0;
    return accumulator;
  }, {} as Record<DocumentType, number>);
  const bySubtype: Record<DocumentSubtype, number> = { sales_return: 0, purchase_return: 0 };
  const byCurrency: CanonicalSummary['byCurrency'] = {};
  let outputTax = 0;
  let inputTax = 0;

  let totalNet = 0;
  let totalTax = 0;
  let totalGross = 0;
  let from: string | null = null;
  let to: string | null = null;
  const counterparties = new Set<string>();
  const currencies = [...new Set(documents
    .map((document) => document.currency?.trim().toLocaleUpperCase('tr-TR') ?? '')
    .filter(Boolean))].sort();
  const hasPartiallyMissingCurrency = currencies.length > 0
    && documents.some((document) => !document.currency?.trim());
  const needsCurrencyResolution = currencies.length > 1 || hasPartiallyMissingCurrency;
  // Türkiye muhasebe dosyalarında TRY satırının kur hücresi çoğu zaman boştur;
  // bu satırlar baz para olduğu için 1 kabul edilebilir. TRY yoksa baz para
  // ancak dosyada açıkça kur=1 olan bir satırdan anlaşılır.
  const baseCurrency = currencies.includes('TRY')
    ? 'TRY'
    : documents.find((document) => document.currency && document.exchangeRate === 1)
      ?.currency?.trim().toLocaleUpperCase('tr-TR');
  const effectiveRate = (document: CanonicalDocument): number | null => {
    const currency = document.currency?.trim().toLocaleUpperCase('tr-TR');
    if (!currency) return null;
    if (currency === baseCurrency && (document.exchangeRate === null || document.exchangeRate === undefined)) return 1;
    return document.exchangeRate !== null && Number.isFinite(document.exchangeRate) && document.exchangeRate > 0
      ? document.exchangeRate
      : null;
  };
  const canConvert = needsCurrencyResolution
    && Boolean(baseCurrency)
    && documents.every((document) => effectiveRate(document) !== null);
  const reportingCurrency = needsCurrencyResolution
    ? (canConvert ? baseCurrency! : null)
    : currencies[0] ?? null;

  const converted = (value: number | null, document: CanonicalDocument): number => {
    if (value === null) return 0;
    return canConvert ? value * effectiveRate(document)! : value;
  };

  for (const document of documents) {
    byType[document.documentType] += 1;
    if (document.documentSubtype) bySubtype[document.documentSubtype] += 1;
    totalNet += converted(document.netAmount, document);
    totalTax += converted(document.taxAmount, document);
    totalGross += converted(document.grossAmount, document);
    const currency = document.currency?.trim().toLocaleUpperCase('tr-TR') || 'BELIRSIZ';
    const currencySummary = byCurrency[currency] ?? {
      documentCount: 0, salesNet: 0, salesGross: 0, purchaseNet: 0, purchaseGross: 0,
      outputTax: 0, inputTax: 0, netTax: 0,
      salesReturnCount: 0, salesReturnGross: 0, purchaseReturnCount: 0, purchaseReturnGross: 0
    };
    currencySummary.documentCount += 1;
    if (document.documentType === 'sales_invoice') {
      currencySummary.salesNet += document.netAmount ?? 0;
      currencySummary.salesGross += document.grossAmount ?? 0;
      currencySummary.outputTax += document.taxAmount ?? 0;
    }
    if (document.documentType === 'purchase_invoice' || document.documentType === 'expense') {
      currencySummary.purchaseNet += document.netAmount ?? document.grossAmount ?? 0;
      currencySummary.purchaseGross += document.grossAmount ?? document.netAmount ?? 0;
      currencySummary.inputTax += document.taxAmount ?? 0;
    }
    if (document.documentSubtype === 'sales_return') { currencySummary.salesReturnCount += 1; currencySummary.salesReturnGross += document.grossAmount ?? 0; }
    if (document.documentSubtype === 'purchase_return') { currencySummary.purchaseReturnCount += 1; currencySummary.purchaseReturnGross += document.grossAmount ?? 0; }
    currencySummary.netTax = currencySummary.outputTax - currencySummary.inputTax;
    byCurrency[currency] = currencySummary;
    if (document.documentType === 'sales_invoice') outputTax += converted(document.taxAmount, document);
    if (document.documentType === 'purchase_invoice' || document.documentType === 'expense') inputTax += converted(document.taxAmount, document);
    if (document.counterparty) counterparties.add(document.counterparty.toLocaleLowerCase('tr-TR'));
    const date = document.documentDate;
    if (date) {
      if (!from || date < from) from = date;
      if (!to || date > to) to = date;
    }
  }

  const round2 = (value: number) => Math.round(value * 100) / 100;
  return {
    documentCount: documents.length,
    byType,
    bySubtype,
    byCurrency: Object.fromEntries(Object.entries(byCurrency).map(([currency, totals]) => [currency, {
      ...totals,
      salesNet: round2(totals.salesNet), salesGross: round2(totals.salesGross),
      purchaseNet: round2(totals.purchaseNet), purchaseGross: round2(totals.purchaseGross),
      outputTax: round2(totals.outputTax), inputTax: round2(totals.inputTax), netTax: round2(totals.netTax),
      salesReturnGross: round2(totals.salesReturnGross), purchaseReturnGross: round2(totals.purchaseReturnGross)
    }])),
    taxSummary: needsCurrencyResolution && !canConvert
      ? { output: null, input: null, net: null }
      : { output: round2(outputTax), input: round2(inputTax), net: round2(outputTax - inputTax) },
    totalNet: needsCurrencyResolution && !canConvert ? null : round2(totalNet),
    totalTax: needsCurrencyResolution && !canConvert ? null : round2(totalTax),
    totalGross: needsCurrencyResolution && !canConvert ? null : round2(totalGross),
    dateRange: { from, to },
    counterpartyCount: counterparties.size,
    currencies,
    reportingCurrency,
    conversionApplied: canConvert,
    currencyWarning: needsCurrencyResolution && !canConvert
      ? `${currencies.join(', ') || 'Belirtilmeyen'} para birimleri birlikte veya eksik bulunuyor; baz para ve yabancı para kurları kesin belirlenemediği için tutarlar toplanmadı.`
      : canConvert
        ? `Tutarlar dosyadaki kur kolonu kullanılarak ${reportingCurrency} para birimine çevrildi.`
        : null
  };
}
