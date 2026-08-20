import { describe, expect, it } from 'vitest';
import {
  buildImportRequest,
  describeIssueCode,
  evaluateReadiness,
  formatCurrency,
  formatDateRange,
  isTextImportable,
  MappingIssue,
  PreviewResponse,
  summarizeIssues,
  toFieldMap,
  toSelections
} from './accountingImport';

function previewResponse(overrides: Partial<PreviewResponse> = {}): PreviewResponse {
  return {
    source: { name: 'parasut.csv', headers: ['Fatura No', 'Tarih'], rowCount: 2 },
    suggestedProfiles: [],
    mapping: { source: 'profile', profileKey: 'parasut_satis_faturalari', fields: {}, defaultDocumentType: null },
    resolvedColumns: {},
    unmappedColumns: [],
    preview: [],
    summary: {
      documentCount: 2,
      byType: { sales_invoice: 2, purchase_invoice: 0, expense: 0, payment_in: 0, payment_out: 0 },
      totalNet: 100, totalTax: 20, totalGross: 120,
      dateRange: { from: '2026-01-05', to: '2026-01-09' },
      counterpartyCount: 2
    },
    counts: { read: 2, imported: 2, rejected: 0 },
    issues: [],
    issueCount: 0,
    ...overrides
  };
}

describe('buildImportRequest', () => {
  it('dosya icerigi ve dosya adini gonderir', () => {
    const body = buildImportRequest({ content: 'a,b\n1,2\n', filename: 'muhasebe.csv' });
    expect(body).toEqual({ content: 'a,b\n1,2\n', filename: 'muhasebe.csv' });
  });

  it('datasetId verildiyse icerigi gondermez', () => {
    const body = buildImportRequest({ content: 'a,b\n1,2\n', filename: 'x.csv', datasetId: 7 });
    expect(body).toEqual({ datasetId: 7 });
  });

  it('bos eslemeyi gondermez ki sunucu otomatik tanimayi kullanabilsin', () => {
    const body = buildImportRequest({ content: 'a\n1\n', mapping: {} });
    expect(body.mapping).toBeUndefined();
  });

  it('bos kolon secimlerini eslemeye koymaz', () => {
    const body = buildImportRequest({
      content: 'a\n1\n',
      mapping: { documentDate: 'Tarih', counterparty: '', taxNumber: '   ' }
    });
    expect(body.mapping).toEqual({ documentDate: { column: 'Tarih' } });
  });

  it('sablon ve varsayilan belge turunu tasir', () => {
    const body = buildImportRequest({
      content: 'a\n1\n', profileKey: 'mikro_fatura', defaultDocumentType: 'sales_invoice'
    });
    expect(body.profileKey).toBe('mikro_fatura');
    expect(body.defaultDocumentType).toBe('sales_invoice');
  });

  it('gecersiz datasetId degerlerini yok sayar', () => {
    expect(buildImportRequest({ content: 'a\n1\n', datasetId: 0 }).content).toBe('a\n1\n');
    expect(buildImportRequest({ content: 'a\n1\n', datasetId: null }).content).toBe('a\n1\n');
  });

  it('ne icerik ne datasetId varsa bos govde uretir', () => {
    expect(buildImportRequest({})).toEqual({});
  });
});

describe('esleme donusumleri', () => {
  it('sunucu eslemesini ekran secimlerine cevirir', () => {
    const selections = toSelections({ documentDate: { column: 'Tarih' }, netAmount: { column: 'Matrah' } });
    expect(selections).toEqual({ documentDate: 'Tarih', netAmount: 'Matrah' });
  });

  it('kolonsuz kurallari secimlere tasimaz', () => {
    expect(toSelections({ documentType: { constant: 'sales_invoice' } })).toEqual({});
  });

  it('gidis-donus esleme bilgisini korur', () => {
    const fields = { documentDate: { column: 'Tarih' }, grossAmount: { column: 'Genel Toplam' } };
    expect(toFieldMap(toSelections(fields))).toEqual(fields);
  });

  it('tanimsiz esleme bos nesne doner', () => {
    expect(toSelections(undefined)).toEqual({});
  });
});

describe('summarizeIssues', () => {
  const issues: MappingIssue[] = [
    { row: 2, field: 'documentDate', code: 'TARIH_COZUMLENEMEDI', message: 'a', severity: 'warning' },
    { row: 3, field: 'documentDate', code: 'TARIH_COZUMLENEMEDI', message: 'b', severity: 'warning' },
    { row: 4, field: null, code: 'ZORUNLU_ALAN_EKSIK', message: 'c', severity: 'error' }
  ];

  it('hata ve uyarilari ayri sayar', () => {
    const summary = summarizeIssues(issues);
    expect(summary.errorCount).toBe(1);
    expect(summary.warningCount).toBe(2);
  });

  it('ayni kodu tekrar listelemez, sayar', () => {
    const summary = summarizeIssues(issues);
    expect(summary.byCode).toHaveLength(2);
    expect(summary.byCode[0]).toMatchObject({ code: 'TARIH_COZUMLENEMEDI', count: 2, sample: 'a' });
  });

  it('bos listede sifir doner', () => {
    expect(summarizeIssues([])).toEqual({ errorCount: 0, warningCount: 0, byCode: [] });
  });

  it('bilinen kodlari Turkce anlatir, bilinmeyeni oldugu gibi birakir', () => {
    expect(describeIssueCode('MUKERRER_BELGE_NO')).toMatch(/belge numarası/i);
    expect(describeIssueCode('BILINMEYEN_KOD')).toBe('BILINMEYEN_KOD');
  });
});

describe('evaluateReadiness', () => {
  it('onizleme yoksa aktarima izin vermez', () => {
    expect(evaluateReadiness(null)).toEqual({ canImport: false, reason: 'Önce dosyayı önizleyin.' });
  });

  it('hic belge olusmadiysa engeller', () => {
    const state = evaluateReadiness(previewResponse({ counts: { read: 5, imported: 0, rejected: 5 } }));
    expect(state.canImport).toBe(false);
    expect(state.reason).toMatch(/eşlemesini düzeltin/);
  });

  it('belge turu eksikse hangi alanin secilecegini soyler', () => {
    const state = evaluateReadiness(previewResponse({
      counts: { read: 8, imported: 0, rejected: 8 },
      issues: [{ row: 2, field: 'documentType', code: 'BELGE_TURU_YOK', message: 'x', severity: 'error' }]
    }));
    expect(state.canImport).toBe(false);
    expect(state.reason).toMatch(/Belge türü/);
  });

  it('kismi aktarima izin verir', () => {
    const state = evaluateReadiness(previewResponse({ counts: { read: 5, imported: 3, rejected: 2 } }));
    expect(state.canImport).toBe(true);
    expect(state.reason).toBeNull();
  });
});

describe('bicimlendirme yardimcilari', () => {
  it('tutari Turk Lirasi olarak yazar', () => {
    expect(formatCurrency(1234.5)).toContain('1.234,5');
  });

  it('gecersiz tutari tire olarak gosterir', () => {
    expect(formatCurrency(null)).toBe('—');
    expect(formatCurrency(Number.NaN)).toBe('—');
  });

  it('tarih araligini okunur yazar', () => {
    expect(formatDateRange({ from: '2026-01-05', to: '2026-02-09' })).toBe('2026-01-05 — 2026-02-09');
    expect(formatDateRange({ from: '2026-01-05', to: '2026-01-05' })).toBe('2026-01-05');
    expect(formatDateRange({ from: null, to: null })).toBe('—');
  });

  it('yalnizca metin dosyalarini tarayicida okunabilir sayar', () => {
    expect(isTextImportable('muhasebe.csv')).toBe(true);
    expect(isTextImportable('MUHASEBE.CSV')).toBe(true);
    expect(isTextImportable('rapor.xlsx')).toBe(false);
  });
});
