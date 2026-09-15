/**
 * Muhasebe programı eşleme şablonları.
 *
 * Bu dosya bilinçli olarak **veri**dir, mantık değil: yeni bir program
 * desteklemek yeni bir şablon eklemektir, yeni bir istemci yazmak değil.
 * Şablonlar programların yaygın export başlıklarını kanonik alanlara bağlar;
 * başlıklar müşteriden müşteriye değişebildiği için eşleme kullanıcı
 * tarafından düzeltilebilir ve düzeltilmiş hâli saklanabilir.
 *
 * Şablon bulunmayan bir dosya da desteklenir: `autoDetectMapping` başlıklardan
 * eşlemeyi çıkarır, kullanıcı eksik kalanı tamamlar.
 */

import { DocumentType } from './canonical';
import { FieldMap, MappingProfile } from './mapping';

interface ProfileDefinition extends MappingProfile {
  /** Dosyada belge türü kolonu yoksa varsayılan tür. */
  defaultDocumentType?: DocumentType;
  /** Şablonun bu dosyaya uyup uymadığını ölçmek için beklenen başlıklar. */
  signatureHeaders: string[];
  /** Aynı belge numarasını taşıyan satır kalemlerini tek belgeye birleştir. */
  aggregateByDocumentNo?: boolean;
  /** Yalnız muhasebeleşmiş/etkin belge durumlarını içe al. */
  allowedPaymentStatuses?: string[];
}

const column = (name: string): FieldMap[keyof FieldMap] => ({ column: name });

export const ACCOUNTING_PROFILES: ProfileDefinition[] = [
  {
    key: 'parasut_satis_faturalari',
    label: 'Paraşüt — Satış Faturaları',
    vendor: 'Paraşüt',
    description: 'Paraşüt "Satış Faturaları" Excel/CSV dışa aktarımı.',
    defaultDocumentType: 'sales_invoice',
    signatureHeaders: ['fatura no', 'düzenleme tarihi', 'müşteri', 'ara toplam', 'kdv', 'genel toplam'],
    fields: {
      documentNo: column('Fatura No'),
      documentDate: column('Düzenleme Tarihi'),
      dueDate: column('Vade Tarihi'),
      counterparty: column('Müşteri'),
      description: column('Açıklama'),
      netAmount: column('Ara Toplam'),
      taxAmount: column('KDV'),
      grossAmount: column('Genel Toplam'),
      currency: column('Para Birimi')
    }
  },
  {
    key: 'parasut_giderler',
    label: 'Paraşüt — Giderler',
    vendor: 'Paraşüt',
    description: 'Paraşüt "Giderler" dışa aktarımı.',
    defaultDocumentType: 'expense',
    signatureHeaders: ['tarih', 'tedarikçi', 'kategori', 'ara toplam', 'genel toplam'],
    fields: {
      documentNo: column('Belge No'),
      documentDate: column('Tarih'),
      counterparty: column('Tedarikçi'),
      category: column('Kategori'),
      description: column('Açıklama'),
      netAmount: column('Ara Toplam'),
      taxAmount: column('KDV'),
      grossAmount: column('Genel Toplam')
    }
  },
  {
    key: 'logo_fatura',
    label: 'Logo rapor dışa aktarımı — Fatura Listesi (veritabanı şablonu değil)',
    vendor: 'Logo',
    description: 'Logo fatura listesi raporunun Excel dışa aktarım başlıkları; Tiger/GO veritabanı tablo sözleşmesi değildir.',
    signatureHeaders: ['fiş no', 'tarih', 'cari unvan', 'matrah', 'kdv', 'net tutar'],
    fields: {
      documentType: column('Fiş Türü'),
      documentNo: column('Fiş No'),
      documentDate: column('Tarih'),
      counterparty: column('Cari Unvan'),
      taxNumber: column('Vergi No'),
      netAmount: column('Matrah'),
      taxAmount: column('KDV'),
      grossAmount: column('Net Tutar'),
      accountCode: column('Muhasebe Kodu')
    }
  },
  {
    key: 'mikro_fatura',
    label: 'Mikro — Fatura Dökümü',
    vendor: 'Mikro',
    description: 'Mikro fatura dökümü raporunun Excel dışa aktarımı.',
    signatureHeaders: ['evrak no', 'evrak tarihi', 'cari isim', 'kdv matrahı', 'kdv tutarı', 'genel toplam'],
    fields: {
      documentType: column('Evrak Türü'),
      documentNo: column('Evrak No'),
      documentDate: column('Evrak Tarihi'),
      counterparty: column('Cari İsim'),
      taxNumber: column('Vergi No'),
      netAmount: column('KDV Matrahı'),
      taxAmount: column('KDV Tutarı'),
      grossAmount: column('Genel Toplam')
    }
  },
  {
    key: 'netsis_fatura',
    label: 'Netsis — Fatura Listesi',
    vendor: 'Netsis',
    description: 'Netsis fatura listesi dışa aktarımı.',
    signatureHeaders: ['fatura no', 'fatura tarihi', 'cari adı', 'matrah', 'kdv tutarı', 'toplam tutar'],
    fields: {
      documentType: column('Fatura Tipi'),
      documentNo: column('Fatura No'),
      documentDate: column('Fatura Tarihi'),
      dueDate: column('Vade Tarihi'),
      counterparty: column('Cari Adı'),
      netAmount: column('Matrah'),
      taxAmount: column('KDV Tutarı'),
      grossAmount: column('Toplam Tutar')
    }
  },
  {
    key: 'luca_yevmiye',
    label: 'Luca — Yevmiye / Muavin Dökümü',
    vendor: 'Luca',
    description: 'Luca yevmiye veya muavin defter dökümü.',
    signatureHeaders: ['fiş tarihi', 'hesap kodu', 'açıklama', 'borç', 'alacak'],
    fields: {
      documentNo: column('Fiş No'),
      documentDate: column('Fiş Tarihi'),
      accountCode: column('Hesap Kodu'),
      counterparty: column('Hesap Adı'),
      description: column('Açıklama'),
      grossAmount: column('Alacak')
    }
  },
  {
    key: 'bizim_hesap_fatura',
    label: 'Bizim Hesap — Faturalar',
    vendor: 'Bizim Hesap',
    description: 'Bizim Hesap fatura listesi dışa aktarımı.',
    defaultDocumentType: 'sales_invoice',
    signatureHeaders: ['fatura no', 'tarih', 'cari', 'tutar', 'kdv', 'toplam'],
    fields: {
      documentNo: column('Fatura No'),
      documentDate: column('Tarih'),
      counterparty: column('Cari'),
      netAmount: column('Tutar'),
      taxAmount: column('KDV'),
      grossAmount: column('Toplam')
    }
  },
  {
    key: 'zirve_fatura',
    label: 'Zirve — Fatura / Evrak Dökümü',
    vendor: 'Zirve',
    description: 'Zirve Yazılım fatura/evrak dökümü raporunun Excel dışa aktarımı.',
    signatureHeaders: ['evrak no', 'evrak türü', 'evrak tarihi', 'cari kodu', 'cari ünvanı', 'vade tarihi', 'kdv matrahı', 'kdv tutarı', 'genel toplam'],
    fields: {
      documentType: column('Evrak Türü'),
      documentNo: column('Evrak No'),
      documentDate: column('Evrak Tarihi'),
      dueDate: column('Vade Tarihi'),
      counterparty: column('Cari Ünvanı'),
      taxNumber: column('Vergi No'),
      netAmount: column('KDV Matrahı'),
      taxAmount: column('KDV Tutarı'),
      grossAmount: column('Genel Toplam'),
      accountCode: column('Muhasebe Kodu')
    }
  },
  {
    key: 'nebim_v3_fatura',
    label: 'Nebim V3 — Fatura / Belge Listesi',
    vendor: 'Nebim',
    description: 'Nebim V3 fatura veya belge listesi raporunun Excel dışa aktarımı.',
    signatureHeaders: ['belge no', 'belge türü', 'belge tarihi', 'vade tarihi', 'cari kodu', 'cari adı', 'net tutar', 'kdv tutarı', 'toplam tutar'],
    fields: {
      documentType: column('Belge Türü'),
      documentNo: column('Belge No'),
      documentDate: column('Belge Tarihi'),
      dueDate: column('Vade Tarihi'),
      counterparty: column('Cari Adı'),
      netAmount: column('Net Tutar'),
      taxRate: column('KDV Oranı'),
      taxAmount: column('KDV Tutarı'),
      grossAmount: column('Toplam Tutar'),
      currency: column('Para Birimi')
    }
  },
  {
    key: 'datasoft_fatura',
    label: 'Datasoft — Fatura / Belge Dökümü',
    vendor: 'Datasoft',
    description: 'Datasoft Ticari/Muhasebe belge dökümü raporunun Excel dışa aktarımı.',
    signatureHeaders: ['belge no', 'belge tarihi', 'cari kodu', 'cari ünvanı', 'matrah', 'kdv tutarı', 'ödenecek tutar'],
    fields: {
      documentType: column('Belge Türü'),
      documentNo: column('Belge No'),
      documentDate: column('Belge Tarihi'),
      counterparty: column('Cari Ünvanı'),
      netAmount: column('Matrah'),
      taxRate: column('KDV Oranı'),
      taxAmount: column('KDV Tutarı'),
      grossAmount: column('Ödenecek Tutar')
    }
  },
  {
    key: 'efatura_ubl_ozet',
    label: 'e-Fatura / e-Arşiv — Özet Liste',
    vendor: 'e-Fatura entegratörü',
    description: 'Entegratörlerin (Nilvera, Uyumsoft, Foriba vb.) verdiği fatura özet listesi.',
    signatureHeaders: ['ettn', 'fatura tarihi', 'unvan', 'vergi no', 'matrah', 'kdv', 'ödenecek tutar'],
    fields: {
      documentType: column('Fatura Tipi'),
      documentNo: column('Fatura No'),
      documentDate: column('Fatura Tarihi'),
      counterparty: column('Unvan'),
      taxNumber: column('Vergi No'),
      netAmount: column('Matrah'),
      taxAmount: column('KDV'),
      grossAmount: column('Ödenecek Tutar')
    }
  },
  {
    key: 'quickbooks_online_invoice_import',
    label: 'QuickBooks Online — Fatura CSV şablonu',
    vendor: 'QuickBooks Online',
    description: 'QuickBooks Online resmi çoklu fatura CSV içe aktarma şablonuyla uyumlu satır biçimi; dışa aktarım profili değildir.',
    contractKind: 'import_template',
    sourceUrl: 'https://quickbooks.intuit.com/learn-support/en-us/help-article/import-export-data-files/import-multiple-invoices/L7E9Xrd8l_US_en_US',
    defaultDocumentType: 'sales_invoice',
    signatureHeaders: ['invoice no', 'customer', 'invoice date', 'due date', 'item amount'],
    fields: {
      documentNo: column('Invoice No'),
      documentDate: column('Invoice Date'),
      dueDate: column('Due Date'),
      counterparty: column('Customer'),
      description: column('Product/Service Description'),
      grossAmount: column('Item Amount'),
      currency: column('Currency')
    }
  },
  {
    key: 'xero_sales_invoices_export',
    label: 'Xero — Satış Faturaları CSV dışa aktarımı',
    vendor: 'Xero',
    description: 'Xero Sales > Invoices ekranından indirilen satır kalemli CSV. Aynı fatura numarasındaki kalemler tek belgede birleştirilir; taslaklar dışarıda bırakılır.',
    contractKind: 'export',
    sourceUrl: 'https://central.xero.com/0/article/Export-invoices-and-bills',
    defaultDocumentType: 'sales_invoice',
    aggregateByDocumentNo: true,
    allowedPaymentStatuses: ['Awaiting Payment', 'Paid'],
    signatureHeaders: [
      'ContactName', 'InvoiceNumber', 'InvoiceDate', 'InvoiceAmountPaid',
      'InvoiceAmountDue', 'LineAmount', 'TaxAmount', 'Currency', 'Type', 'Status'
    ],
    fields: {
      documentType: column('Type'),
      documentNo: column('InvoiceNumber'),
      documentDate: column('InvoiceDate'),
      dueDate: column('DueDate'),
      counterparty: column('ContactName'),
      description: column('Description'),
      currency: column('Currency'),
      netAmount: column('LineAmount'),
      taxAmount: column('TaxAmount'),
      paymentStatus: column('Status'),
      paidAmount: column('InvoiceAmountPaid'),
      openAmount: column('InvoiceAmountDue'),
      openItemType: { constant: 'receivable' },
      openCurrency: column('Currency')
    }
  },
  {
    key: 'xero_api_invoice_summary',
    label: 'Xero — Accounting API fatura özeti',
    vendor: 'Xero',
    description: 'Xero Accounting API Invoices yanıtının CSV olarak düzleştirilmiş fatura özeti.',
    contractKind: 'api_response',
    sourceUrl: 'https://developer.xero.com/documentation/api/accounting/invoices',
    defaultDocumentType: 'sales_invoice',
    signatureHeaders: ['type', 'invoiceid', 'invoicenumber', 'contact', 'date', 'subtotal', 'totaltax', 'total', 'currencycode'],
    fields: {
      documentType: column('Type'),
      documentNo: column('InvoiceNumber'),
      documentDate: column('Date'),
      dueDate: column('DueDate'),
      counterparty: column('Contact'),
      description: column('Reference'),
      netAmount: column('SubTotal'),
      taxAmount: column('TotalTax'),
      grossAmount: column('Total'),
      currency: column('CurrencyCode')
    }
  },
  {
    key: 'sap_sales_orders',
    label: 'SAP — Satış Siparişleri (rapor dışa aktarımı)',
    vendor: 'SAP',
    description: 'SAP satış sipariş listesi raporunun CSV dışa aktarımı (noktalı virgül + TR ondalık). Dosya fatura türü taşımaz: tüm satırlar SATIŞ varsayımıyla alınır ve tür kaynağı `profile_default` olarak işaretlenir; faturalı/faturasız ayrımı için BILLINGSTATUS ayrıca incelenmelidir.',
    defaultDocumentType: 'sales_invoice',
    signatureHeaders: ['salesorderid', 'createdat', 'partnerid', 'grossamount', 'netamount', 'taxamount'],
    fields: {
      documentNo: column('SALESORDERID'),
      documentDate: column('CREATEDAT'),
      counterparty: column('PARTNERID'),
      netAmount: column('NETAMOUNT'),
      taxAmount: column('TAXAMOUNT'),
      grossAmount: column('GROSSAMOUNT'),
      currency: column('CURRENCY')
    }
  },
  {
    key: 'kanonik',
    label: 'Kanonik biçim (bu platformun standardı)',    vendor: 'Platform',
    description: 'Daha önce bu platformdan alınmış veya kanonik başlıklarla hazırlanmış dosya.',
    contractKind: 'platform',
    signatureHeaders: ['belge_turu', 'belge_no', 'belge_tarihi', 'cari_hesap', 'matrah', 'kdv_tutari', 'net_tutar'],
    fields: {
      documentType: column('belge_turu'),
      documentNo: column('belge_no'),
      documentDate: column('belge_tarihi'),
      dueDate: column('vade_tarihi'),
      paymentDate: column('tahsilat_tarihi'),
      counterparty: column('cari_hesap'),
      taxNumber: column('vergi_no'),
      description: column('aciklama'),
      accountCode: column('hesap_kodu'),
      category: column('kategori'),
      costType: column('gider_turu'),
      currency: column('para_birimi'),
      exchangeRate: column('kur'),
      netAmount: column('matrah'),
      taxRate: column('kdv_orani'),
      taxAmount: column('kdv_tutari'),
      grossAmount: column('net_tutar')
    }
  }
];

export function listProfiles(): Array<Omit<ProfileDefinition, 'fields' | 'signatureHeaders'>> {
  return ACCOUNTING_PROFILES.map(({
    fields: _fields,
    signatureHeaders: _signature,
    aggregateByDocumentNo: _aggregate,
    allowedPaymentStatuses: _statuses,
    ...rest
  }) => rest);
}

export function getProfile(key: string): ProfileDefinition | null {
  return ACCOUNTING_PROFILES.find((profile) => profile.key === key) ?? null;
}

function normalize(value: string): string {
  return value
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface ProfileSuggestion {
  key: string;
  label: string;
  vendor: string;
  /** 0-1 arası: şablonun imza başlıklarının kaçı dosyada var. */
  score: number;
  matchedHeaders: string[];
}

/**
 * Dosya başlıklarına bakarak hangi şablonun uyduğunu tahmin eder.
 *
 * Tahmin bağlayıcı değildir: kullanıcı listeden başka bir şablon seçebilir
 * veya eşlemeyi elle düzeltebilir. Amaç ilk kurulumda tıklama sayısını
 * azaltmak, kararı kullanıcıdan almak değil.
 */
export function suggestProfiles(headers: string[]): ProfileSuggestion[] {
  const normalizedHeaders = new Set(headers.map(normalize));

  return ACCOUNTING_PROFILES
    .map((profile) => {
      const matched = profile.signatureHeaders.filter((header) => normalizedHeaders.has(normalize(header)));
      return {
        key: profile.key,
        label: profile.label,
        vendor: profile.vendor,
        score: profile.signatureHeaders.length === 0 ? 0 : matched.length / profile.signatureHeaders.length,
        matchedHeaders: matched
      };
    })
    .filter((suggestion) => suggestion.score > 0)
    .sort((left, right) => right.score - left.score);
}
