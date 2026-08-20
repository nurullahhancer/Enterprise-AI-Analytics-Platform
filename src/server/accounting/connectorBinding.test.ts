import { describe, expect, it } from 'vitest';
import { analyzeFinancialDataset } from '../intelligence/engines/financial';
import {
  AccountingBindingError,
  parseAccountingBinding,
  transformSyncedContentToCanonical
} from './connectorBinding';

const PARASUT_ROWS = [
  'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
  'FTR-001,05.01.2026,05.02.2026,ABC Teknoloji,Danışmanlık,"10.000,00","2.000,00","12.000,00",TRY',
  'FTR-002,09.01.2026,09.02.2026,XYZ Lojistik,Nakliye,"7.500,00","1.500,00","9.000,00",TRY'
].join('\n');

const headersOf = (csv: string) => csv.split('\n')[0].split(',');

describe('parseAccountingBinding', () => {
  it('bos degeri bagli olmayan kaynak sayar', () => {
    expect(parseAccountingBinding(undefined)).toBeNull();
    expect(parseAccountingBinding(null)).toBeNull();
    expect(parseAccountingBinding('')).toBeNull();
  });

  it('gecerli baglamayi kabul eder', () => {
    const binding = parseAccountingBinding({
      profileKey: 'parasut_satis_faturalari',
      defaultDocumentType: 'sales_invoice'
    });
    expect(binding).toEqual({ profileKey: 'parasut_satis_faturalari', defaultDocumentType: 'sales_invoice' });
  });

  it('bilinmeyen sablonu reddeder', () => {
    expect(() => parseAccountingBinding({ profileKey: 'olmayan_sablon' }))
      .toThrow(/Bilinmeyen muhasebe şablonu/);
  });

  it('bilinmeyen belge turunu reddeder', () => {
    expect(() => parseAccountingBinding({ defaultDocumentType: 'sihirli_belge' }))
      .toThrow(/Bilinmeyen belge türü/);
  });

  it('nesne olmayan baglamayi reddeder', () => {
    expect(() => parseAccountingBinding('sablon')).toThrow(AccountingBindingError);
    expect(() => parseAccountingBinding([1, 2])).toThrow(AccountingBindingError);
  });
});

describe('transformSyncedContentToCanonical', () => {
  it('sablonla kanonik CSV uretir', () => {
    const result = transformSyncedContentToCanonical(
      PARASUT_ROWS,
      { profileKey: 'parasut_satis_faturalari', defaultDocumentType: 'sales_invoice' },
      headersOf(PARASUT_ROWS)
    );

    expect(result.documentCount).toBe(2);
    expect(result.profileKey).toBe('parasut_satis_faturalari');
    expect(result.csv.split('\n')[0]).toContain('matrah');

    // Cikti dogrudan finansal motorun okuyabildigi bicimde olmali.
    const analysis = analyzeFinancialDataset(result.csv);
    expect(analysis.totalRevenue).toBe(17_500);
    expect(analysis.totalTaxKdv).toBe(3_500);
  });

  it('sablon verilmezse basliklardan uyan sablonu bulur', () => {
    // Sablon otomatik bulunur; ama belge turu (yon) yine kullanicidan gelir.
    const result = transformSyncedContentToCanonical(
      PARASUT_ROWS,
      { defaultDocumentType: 'sales_invoice' },
      headersOf(PARASUT_ROWS)
    );
    expect(result.profileKey).toBe('parasut_satis_faturalari');
    expect(result.documentCount).toBe(2);
  });

  it('elle esleme sablonu ezer', () => {
    const result = transformSyncedContentToCanonical(
      PARASUT_ROWS,
      {
        profileKey: 'parasut_satis_faturalari',
        defaultDocumentType: 'sales_invoice',
        mapping: {
          documentDate: { column: 'Düzenleme Tarihi' },
          grossAmount: { column: 'Genel Toplam' },
          counterparty: { column: 'Açıklama' }
        }
      },
      headersOf(PARASUT_ROWS)
    );

    expect(result.csv).toContain('Danışmanlık');
  });

  it('uyan sablon yoksa acik hata verir', () => {
    const csv = 'ad,soyad,sehir\nAli,Yilmaz,Ankara\nAyse,Kaya,Izmir\n';
    expect(() => transformSyncedContentToCanonical(csv, {}, headersOf(csv)))
      .toThrow(/bilinen bir muhasebe şablonuna uymuyor/);
  });

  it('hicbir belge uretilemezse hata verir ve onceki verinin korunacagini soyler', () => {
    // Sablon dogru ama kaynak alan adlarini degistirmis: tum satirlar reddedilir.
    const changed = [
      'Belge,Tarihi,Cari,Tutar',
      'FTR-001,,ABC,',
      'FTR-002,,XYZ,'
    ].join('\n');

    try {
      transformSyncedContentToCanonical(changed, { profileKey: 'parasut_satis_faturalari' }, headersOf(changed));
      throw new Error('hata bekleniyordu');
    } catch (error) {
      expect(error).toBeInstanceOf(AccountingBindingError);
      expect((error as AccountingBindingError).code).toBe('ACCOUNTING_MAPPING_EMPTY');
      expect((error as AccountingBindingError).message).toMatch(/önceki veri seti korundu/);
    }
  });

  it('kismi reddedilen satirlari uyari olarak bildirir', () => {
    const partial = [
      'Fatura No,Düzenleme Tarihi,Müşteri,Ara Toplam,KDV,Genel Toplam',
      'FTR-001,05.01.2026,ABC,"10.000,00","2.000,00","12.000,00"',
      'FTR-002,,XYZ,,,'
    ].join('\n');

    const result = transformSyncedContentToCanonical(
      partial,
      { profileKey: 'parasut_satis_faturalari', defaultDocumentType: 'sales_invoice' },
      headersOf(partial)
    );

    expect(result.documentCount).toBe(1);
    expect(result.rejectedCount).toBe(1);
    expect(result.warnings[0]).toMatch(/aktarılmadı/);
  });
});

describe('sessiz yon hatasina karsi koruma', () => {
  it('belge turu kolonu yoksa ve secilmemisse otomatik akista tahmin etmez', () => {
    // Ayni basliklara sahip bir ALIS listesi satis sablonuna birebir uyar.
    // Insan gozu olmayan akista tutar sessizce ciroya yazilmamali.
    const alisListesi = [
      'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
      'ALS-1,05.01.2026,05.02.2026,ABC Tedarik,Hammadde,"10.000,00","2.000,00","12.000,00",TRY'
    ].join('\n');

    try {
      transformSyncedContentToCanonical(alisListesi, {}, headersOf(alisListesi));
      throw new Error('hata bekleniyordu');
    } catch (error) {
      expect(error).toBeInstanceOf(AccountingBindingError);
      expect((error as AccountingBindingError).code).toBe('ACCOUNTING_DOCUMENT_TYPE_REQUIRED');
      expect((error as AccountingBindingError).message).toMatch(/belge türünü/i);
    }
  });

  it('kullanici turu acikca sectiginde calisir ve dogru tarafa yazar', () => {
    const alisListesi = [
      'Fatura No,Düzenleme Tarihi,Vade Tarihi,Müşteri,Açıklama,Ara Toplam,KDV,Genel Toplam,Para Birimi',
      'ALS-1,05.01.2026,05.02.2026,ABC Tedarik,Hammadde,"10.000,00","2.000,00","12.000,00",TRY'
    ].join('\n');

    const result = transformSyncedContentToCanonical(
      alisListesi,
      { profileKey: 'parasut_satis_faturalari', defaultDocumentType: 'purchase_invoice' },
      headersOf(alisListesi)
    );

    const analysis = analyzeFinancialDataset(result.csv);
    // Alis olarak isaretlendigi icin ciro degil maliyet tarafina yazilmali.
    expect(analysis.totalRevenue).toBe(0);
    expect(analysis.totalCost).toBe(10_000);
  });

  it('kaynak veride belge turu kolonu varsa tur secmek gerekmez', () => {
    const mikro = [
      'Evrak Türü,Evrak No,Evrak Tarihi,Cari İsim,Vergi No,KDV Matrahı,KDV Tutarı,Genel Toplam',
      'Satış,EVR-1,15/01/2026,Mega Gıda,1234567806,"5.000,00","1.000,00","6.000,00"',
      'Alış,EVR-2,20/01/2026,Tedarik AŞ,4567891233,"3.000,00","600,00","3.600,00"'
    ].join('\n');

    const result = transformSyncedContentToCanonical(mikro, { profileKey: 'mikro_fatura' }, headersOf(mikro));
    expect(result.documentCount).toBe(2);
    expect(result.documentCount).toBeGreaterThan(0);
  });

  it('tedarikci kolonu satis faturasiyla eslesince yon uyarisi verir', () => {
    const csv = [
      'Fatura No,Düzenleme Tarihi,Tedarikçi,Ara Toplam,KDV,Genel Toplam',
      'F-1,05.01.2026,ABC Tedarik,"10.000,00","2.000,00","12.000,00"'
    ].join('\n');

    const result = transformSyncedContentToCanonical(
      csv,
      {
        defaultDocumentType: 'sales_invoice',
        mapping: {
          documentNo: { column: 'Fatura No' },
          documentDate: { column: 'Düzenleme Tarihi' },
          counterparty: { column: 'Tedarikçi' },
          netAmount: { column: 'Ara Toplam' },
          taxAmount: { column: 'KDV' },
          grossAmount: { column: 'Genel Toplam' }
        }
      },
      headersOf(csv)
    );

    expect(result.warnings.some((warning) => warning.includes('yön ters olabilir'))).toBe(true);
  });
});
