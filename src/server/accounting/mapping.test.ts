import { describe, expect, it } from 'vitest';
import { analyzeFinancialDataset } from '../intelligence/engines/financial';
import { summarizeDocuments, toCanonicalCsv } from './canonical';
import { applyMapping, autoDetectMapping } from './mapping';
import { getProfile, suggestProfiles } from './profiles';

const PARASUT_EXPORT = [
  'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
  'FTR-001,05.01.2026,05.02.2026,ABC Teknoloji,Danışmanlık,"10.000,00","2.000,00","12.000,00",TRY',
  'FTR-002,09.01.2026,09.02.2026,XYZ Lojistik,Nakliye,"7.500,00","1.500,00","9.000,00",TRY'
].join('\n');

const MIKRO_EXPORT = [
  'Evrak Türü,Evrak No,Evrak Tarihi,Cari İsim,Vergi No,KDV Matrahı,KDV Tutarı,Genel Toplam',
  'Satış,EVR-1,15/01/2026,Mega Gıda,1234567890,"5.000,00","1.000,00","6.000,00"',
  'Alış,EVR-2,20/01/2026,Tedarik AŞ,9876543210,"3.000,00","600,00","3.600,00"'
].join('\n');

describe('applyMapping — sablonla iceri aktarma', () => {
  it('Parasut export unu kanonik belgelere cevirir', () => {
    const profile = getProfile('parasut_satis_faturalari')!;
    const result = applyMapping(PARASUT_EXPORT, profile.fields, {
      defaultDocumentType: profile.defaultDocumentType
    });

    expect(result.rowsImported).toBe(2);
    expect(result.rowsRejected).toBe(0);
    expect(result.documents[0]).toMatchObject({
      documentType: 'sales_invoice',
      documentNo: 'FTR-001',
      documentDate: '2026-01-05',
      dueDate: '2026-02-05',
      counterparty: 'ABC Teknoloji',
      netAmount: 10_000,
      taxAmount: 2_000,
      grossAmount: 12_000
    });
  });

  it('belge turu kolonundan satis ve alis ayrimini yapar', () => {
    const profile = getProfile('mikro_fatura')!;
    const result = applyMapping(MIKRO_EXPORT, profile.fields);

    expect(result.documents.map((document) => document.documentType))
      .toEqual(['sales_invoice', 'purchase_invoice']);
    // 15/01/2026 gun/ay/yil olarak cozulur.
    expect(result.documents[0].documentDate).toBe('2026-01-15');
  });

  it('eslemede olmayan kolonu bildirir ama iceri aktarmayi durdurmaz', () => {
    const result = applyMapping(PARASUT_EXPORT, {
      documentDate: { column: 'Düzenleme Tarihi' },
      grossAmount: { column: 'Genel Toplam' },
      counterparty: { column: 'Olmayan Kolon' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.rowsImported).toBe(2);
    expect(result.issues.some((issue) => issue.code === 'KOLON_BULUNAMADI')).toBe(true);
  });

  it('eslenmeyen kaynak kolonlarini listeler', () => {
    const result = applyMapping(PARASUT_EXPORT, {
      documentDate: { column: 'Düzenleme Tarihi' },
      grossAmount: { column: 'Genel Toplam' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.unmappedColumns).toContain('Müşteri');
    expect(result.unmappedColumns).toContain('KDV');
  });
});

describe('applyMapping — tutar turetme ve dogrulama', () => {
  const base = { documentDate: { column: 'tarih' } };

  it('matrah ve KDV den genel toplami turetir', () => {
    const result = applyMapping('tarih,matrah,kdv\n2026-01-05,1000,200\n', {
      ...base, netAmount: { column: 'matrah' }, taxAmount: { column: 'kdv' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.documents[0].grossAmount).toBe(1200);
  });

  it('genel toplam ve KDV den matrahi turetir', () => {
    const result = applyMapping('tarih,toplam,kdv\n2026-01-05,1200,200\n', {
      ...base, grossAmount: { column: 'toplam' }, taxAmount: { column: 'kdv' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.documents[0].netAmount).toBe(1000);
  });

  it('KDV orani verildiginde matrahtan KDV yi hesaplar', () => {
    const result = applyMapping('tarih,matrah,oran\n2026-01-05,1000,20\n', {
      ...base, netAmount: { column: 'matrah' }, taxRate: { column: 'oran' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.documents[0].taxAmount).toBe(200);
    expect(result.documents[0].grossAmount).toBe(1200);
  });

  it('KDV dahil tutardan oranla matrahi ayirir', () => {
    const result = applyMapping('tarih,toplam,oran\n2026-01-05,1200,20\n', {
      ...base, grossAmount: { column: 'toplam' }, taxRate: { column: 'oran' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.documents[0].netAmount).toBe(1000);
    expect(result.documents[0].taxAmount).toBe(200);
  });

  it('tutarlar birbirini tutmuyorsa uyarir ama satiri alir', () => {
    const result = applyMapping('tarih,matrah,kdv,toplam\n2026-01-05,1000,200,1500\n', {
      ...base, netAmount: { column: 'matrah' }, taxAmount: { column: 'kdv' }, grossAmount: { column: 'toplam' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.rowsImported).toBe(1);
    expect(result.issues.some((issue) => issue.code === 'TUTAR_TUTARSIZ')).toBe(true);
  });

  it('negate kurali ile alis tutarlarinin isaretini duzeltir', () => {
    const result = applyMapping('tarih,tutar\n2026-01-05,-500\n', {
      ...base, grossAmount: { column: 'tutar', transform: 'number', negate: true }
    }, { defaultDocumentType: 'purchase_invoice' });

    expect(result.documents[0].grossAmount).toBe(500);
  });
});

describe('applyMapping — reddedilen satirlar ve uyarilar', () => {
  it('tutari olmayan satiri reddeder', () => {
    const result = applyMapping('tarih,tutar\n2026-01-05,\n2026-01-06,100\n', {
      documentDate: { column: 'tarih' }, grossAmount: { column: 'tutar' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.rowsImported).toBe(1);
    expect(result.rowsRejected).toBe(1);
    expect(result.issues.some((issue) => issue.code === 'ZORUNLU_ALAN_EKSIK')).toBe(true);
  });

  it('tarihi olmayan satiri reddeder', () => {
    const result = applyMapping('tarih,tutar\n,100\n', {
      documentDate: { column: 'tarih' }, grossAmount: { column: 'tutar' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.rowsRejected).toBe(1);
  });

  it('belge turu ne kolonda ne varsayilanda varsa satiri reddeder', () => {
    const result = applyMapping('tarih,tutar\n2026-01-05,100\n', {
      documentDate: { column: 'tarih' }, grossAmount: { column: 'tutar' }
    });

    expect(result.rowsImported).toBe(0);
    expect(result.issues.some((issue) => issue.code === 'BELGE_TURU_YOK')).toBe(true);
  });

  it('mukerrer belge numarasini isaretler', () => {
    const result = applyMapping(
      'no,tarih,tutar\nFTR-1,2026-01-05,100\nFTR-1,2026-01-06,100\n',
      { documentNo: { column: 'no' }, documentDate: { column: 'tarih' }, grossAmount: { column: 'tutar' } },
      { defaultDocumentType: 'sales_invoice' }
    );

    expect(result.rowsImported).toBe(2);
    expect(result.issues.some((issue) => issue.code === 'MUKERRER_BELGE_NO')).toBe(true);
  });

  it('cozulemeyen tarihi uyari olarak bildirir', () => {
    const result = applyMapping('tarih,tutar\nyok,100\n', {
      documentDate: { column: 'tarih' }, grossAmount: { column: 'tutar' }
    }, { defaultDocumentType: 'sales_invoice' });

    expect(result.issues.some((issue) => issue.code === 'TARIH_COZUMLENEMEDI')).toBe(true);
  });

  it('bos dosyada hata firlatmaz', () => {
    const result = applyMapping('tarih,tutar\n', {}, { defaultDocumentType: 'sales_invoice' });
    expect(result.documents).toEqual([]);
    expect(result.issues[0].code).toBe('VERI_YOK');
  });
});

describe('autoDetectMapping', () => {
  it('bilinmeyen bir dosyanin basliklarindan eslemeyi cikarir', () => {
    const mapping = autoDetectMapping([
      'Fatura No', 'Fatura Tarihi', 'Vade Tarihi', 'Müşteri Adı', 'Matrah', 'KDV Tutarı', 'Genel Toplam'
    ]);

    expect(mapping.documentNo?.column).toBe('Fatura No');
    expect(mapping.documentDate?.column).toBe('Fatura Tarihi');
    expect(mapping.dueDate?.column).toBe('Vade Tarihi');
    expect(mapping.counterparty?.column).toBe('Müşteri Adı');
    expect(mapping.netAmount?.column).toBe('Matrah');
    expect(mapping.taxAmount?.column).toBe('KDV Tutarı');
    expect(mapping.grossAmount?.column).toBe('Genel Toplam');
  });

  it('tahsilat tarihini belge tarihiyle karistirmaz', () => {
    const mapping = autoDetectMapping(['Belge Tarihi', 'Tahsilat Tarihi', 'Tutar']);
    expect(mapping.documentDate?.column).toBe('Belge Tarihi');
    expect(mapping.paymentDate?.column).toBe('Tahsilat Tarihi');
  });

  it('otomatik esleme ile bilinmeyen export iceri aktarilabilir', () => {
    const csv = 'Fatura Tarihi,Müşteri Adı,Matrah,KDV Tutarı\n2026-01-05,ABC,1000,200\n';
    const result = applyMapping(csv, autoDetectMapping(
      ['Fatura Tarihi', 'Müşteri Adı', 'Matrah', 'KDV Tutarı']
    ), { defaultDocumentType: 'sales_invoice' });

    expect(result.rowsImported).toBe(1);
    expect(result.documents[0].grossAmount).toBe(1200);
  });
});

describe('suggestProfiles', () => {
  it('Parasut basliklarinda Parasut sablonunu one cikarir', () => {
    const suggestions = suggestProfiles(PARASUT_EXPORT.split('\n')[0].split(','));
    expect(suggestions[0].vendor).toBe('Paraşüt');
    expect(suggestions[0].score).toBeGreaterThan(0.5);
  });

  it('alakasiz basliklarda oneri uretmez', () => {
    expect(suggestProfiles(['ad', 'soyad', 'sehir'])).toEqual([]);
  });
});

describe('kanonik CSV — analiz yigini ile uyum', () => {
  it('satis ve alis belgeleri ciro ve maliyet kolonlarina dogru yazilir', () => {
    const profile = getProfile('mikro_fatura')!;
    const { documents } = applyMapping(MIKRO_EXPORT, profile.fields);
    const csv = toCanonicalCsv(documents);
    const analysis = analyzeFinancialDataset(csv);

    // Satis faturasi ciroya, alis faturasi maliyete gider; alis KDV si
    // (indirilecek KDV) maliyete eklenmez.
    expect(analysis.totalRevenue).toBe(5000);
    expect(analysis.totalCost).toBe(3000);
    expect(analysis.totalTaxKdv).toBe(1000);
    expect(analysis.grossMarginPct).toBe(40);
    expect(analysis.sourceColumns.revenue).toBe('matrah');
  });

  it('tahsilat kaydi ciro veya maliyet olarak sayilmaz', () => {
    const csv = toCanonicalCsv(applyMapping(
      'tarih,tutar\n2026-01-05,1000\n',
      { paymentDate: { column: 'tarih' }, grossAmount: { column: 'tutar' } },
      { defaultDocumentType: 'payment_in' }
    ).documents);

    const analysis = analyzeFinancialDataset(csv);
    expect(analysis.totalRevenue).toBe(0);
    expect(csv).toContain('tahsilat');
  });

  it('kanonik CSV tekrar okunabilir (gidis-donus kaybi yok)', () => {
    const profile = getProfile('parasut_satis_faturalari')!;
    const first = applyMapping(PARASUT_EXPORT, profile.fields, { defaultDocumentType: 'sales_invoice' });
    const csv = toCanonicalCsv(first.documents);

    const canonicalProfile = getProfile('kanonik')!;
    const second = applyMapping(csv, canonicalProfile.fields);

    expect(second.rowsImported).toBe(first.rowsImported);
    expect(second.documents[0].netAmount).toBe(first.documents[0].netAmount);
    expect(second.documents[0].counterparty).toBe(first.documents[0].counterparty);
    expect(second.documents[0].documentType).toBe('sales_invoice');
  });

  it('bastan sona bos opsiyonel kolonlar CSV ye yazilmaz', () => {
    // Paraşüt satış export'unda tahsilat tarihi, maliyet ve hesap kodu yok;
    // bunları boş kolon olarak yazmak veri profilleyiciyi yanıltıyordu.
    const profile = getProfile('parasut_satis_faturalari')!;
    const { documents } = applyMapping(PARASUT_EXPORT, profile.fields, { defaultDocumentType: 'sales_invoice' });
    const header = toCanonicalCsv(documents).split('\n')[0].split(',');

    expect(header).not.toContain('tahsilat_tarihi');
    expect(header).not.toContain('hesap_kodu');
    expect(header).not.toContain('odeme_tutari');
    // Çekirdek kolonlar her zaman kalır.
    expect(header).toEqual(expect.arrayContaining(['belge_turu', 'belge_tarihi', 'cari_hesap', 'matrah', 'kdv_tutari', 'net_tutar']));
    // Dolu opsiyonel kolonlar korunur.
    expect(header).toContain('vade_tarihi');
    expect(header).toContain('para_birimi');
  });

  it('dolu olan opsiyonel kolonlari korur', () => {
    const profile = getProfile('mikro_fatura')!;
    const { documents } = applyMapping(MIKRO_EXPORT, profile.fields);
    const header = toCanonicalCsv(documents).split('\n')[0].split(',');

    expect(header).toContain('maliyet');
    expect(header).toContain('vergi_no');
  });

  it('ozet dogru sayar', () => {
    const profile = getProfile('mikro_fatura')!;
    const summary = summarizeDocuments(applyMapping(MIKRO_EXPORT, profile.fields).documents);

    expect(summary.documentCount).toBe(2);
    expect(summary.byType.sales_invoice).toBe(1);
    expect(summary.byType.purchase_invoice).toBe(1);
    expect(summary.totalGross).toBe(9600);
    expect(summary.dateRange).toEqual({ from: '2026-01-15', to: '2026-01-20' });
    expect(summary.counterpartyCount).toBe(2);
  });
});
