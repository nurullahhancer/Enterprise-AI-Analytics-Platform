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
  /** Kaynak dosyadaki satır numarası (1 tabanlı, başlık hariç) — denetim izi. */
  sourceRow: number;
}

export const CANONICAL_FIELDS = [
  'documentType', 'documentNo', 'documentDate', 'dueDate', 'paymentDate',
  'counterparty', 'taxNumber', 'description', 'accountCode', 'category',
  'costType', 'currency', 'exchangeRate', 'netAmount', 'taxRate',
  'taxAmount', 'grossAmount'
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
      kur: numberCell(document.exchangeRate),
      matrah: amounts.matrah,
      kdv_orani: amounts.kdv_orani,
      kdv_tutari: amounts.kdv_tutari,
      net_tutar: amounts.net_tutar,
      maliyet: amounts.maliyet,
      indirilecek_kdv: amounts.indirilecek_kdv,
      tahsilat_tutari: amounts.tahsilat_tutari,
      odeme_tutari: amounts.odeme_tutari
    };
    return row;
  }
}

export interface CanonicalSummary {
  documentCount: number;
  byType: Record<DocumentType, number>;
  totalNet: number;
  totalTax: number;
  totalGross: number;
  dateRange: { from: string | null; to: string | null };
  counterpartyCount: number;
}

/** İçe aktarma sonrası kullanıcıya gösterilecek özet — neyin geldiğini görsün. */
export function summarizeDocuments(documents: CanonicalDocument[]): CanonicalSummary {
  const byType = DOCUMENT_TYPES.reduce((accumulator, type) => {
    accumulator[type] = 0;
    return accumulator;
  }, {} as Record<DocumentType, number>);

  let totalNet = 0;
  let totalTax = 0;
  let totalGross = 0;
  let from: string | null = null;
  let to: string | null = null;
  const counterparties = new Set<string>();

  for (const document of documents) {
    byType[document.documentType] += 1;
    totalNet += document.netAmount ?? 0;
    totalTax += document.taxAmount ?? 0;
    totalGross += document.grossAmount ?? 0;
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
    totalNet: round2(totalNet),
    totalTax: round2(totalTax),
    totalGross: round2(totalGross),
    dateRange: { from, to },
    counterpartyCount: counterparties.size
  };
}
