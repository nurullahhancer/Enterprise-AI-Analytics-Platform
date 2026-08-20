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
    label: 'Logo (Tiger / GO / İşbaşı) — Fatura Listesi',
    vendor: 'Logo',
    description: 'Logo fatura listesi raporunun Excel dışa aktarımı.',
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
    key: 'kanonik',
    label: 'Kanonik biçim (bu platformun standardı)',
    vendor: 'Platform',
    description: 'Daha önce bu platformdan alınmış veya kanonik başlıklarla hazırlanmış dosya.',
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
  return ACCOUNTING_PROFILES.map(({ fields: _fields, signatureHeaders: _signature, ...rest }) => rest);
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
