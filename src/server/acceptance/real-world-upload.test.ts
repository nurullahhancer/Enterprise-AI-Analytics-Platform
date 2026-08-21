import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import ExcelJS from 'exceljs';
import * as XLSX from '@e965/xlsx';
import type { Express } from 'express';
import { serverAppPromise } from '../../../server';
import type { DatasetType } from '../../types';

type Dashboard = Record<string, any>;
type UploadCase = {
  name: string;
  filename: string;
  contentType: string;
  expectedType: DatasetType;
  expectedRows: number;
  data: () => Buffer | Promise<Buffer>;
  fields?: Record<string, string>;
  verify: (dashboard: Dashboard) => void;
};

const ublInvoice = (kind: 'Invoice' | 'CreditNote' = 'Invoice') => `<?xml version="1.0" encoding="UTF-8"?>
<${kind} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${kind}-2"
 xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
 xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
 <cbc:ID>${kind === 'Invoice' ? 'FAT' : 'IADE'}2026000000001</cbc:ID><cbc:UUID>123e4567-e89b-12d3-a456-426614174000</cbc:UUID>
 <cbc:IssueDate>2026-08-21</cbc:IssueDate><cbc:DueDate>2026-09-20</cbc:DueDate>
 <cbc:${kind}TypeCode>SATIS</cbc:${kind}TypeCode><cbc:DocumentCurrencyCode>TRY</cbc:DocumentCurrencyCode>
 <cac:AccountingSupplierParty><cac:Party><cac:PartyIdentification><cbc:ID schemeID="VKN">1111111111</cbc:ID></cac:PartyIdentification><cac:PartyName><cbc:Name>Örnek Satıcı A.Ş.</cbc:Name></cac:PartyName></cac:Party></cac:AccountingSupplierParty>
 <cac:AccountingCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID schemeID="VKN">2222222222</cbc:ID></cac:PartyIdentification><cac:PartyName><cbc:Name>Deneme Müşteri Ltd.</cbc:Name></cac:PartyName></cac:Party></cac:AccountingCustomerParty>
 <cac:TaxTotal><cbc:TaxAmount currencyID="TRY">200</cbc:TaxAmount><cac:TaxSubtotal><cac:TaxCategory><cbc:Percent>20</cbc:Percent></cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>
 <cac:${kind === 'Invoice' ? 'LegalMonetaryTotal' : 'RequestedMonetaryTotal'}><cbc:TaxExclusiveAmount>1000</cbc:TaxExclusiveAmount><cbc:TaxInclusiveAmount>1200</cbc:TaxInclusiveAmount><cbc:PayableAmount>1200</cbc:PayableAmount></cac:${kind === 'Invoice' ? 'LegalMonetaryTotal' : 'RequestedMonetaryTotal'}>
 <cac:${kind}Line><cbc:ID>1</cbc:ID><cac:Item><cbc:Name>Kurumsal danışmanlık</cbc:Name></cac:Item></cac:${kind}Line>
</${kind}>`;

async function xlsxBuffer(sheets: Array<{ name: string; rows: Array<Array<string | number>> }>): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  for (const sheet of sheets) workbook.addWorksheet(sheet.name).addRows(sheet.rows);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function xlsBuffer(rows: Array<Array<string | number>>): Buffer {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Veri');
  return Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: 'biff8' }));
}

const cases: UploadCase[] = [
  {
    name: 'Türk perakende satış hareketleri', filename: 'avm-satislari.csv', contentType: 'text/csv', expectedType: 'sales', expectedRows: 3,
    data: () => Buffer.from('invoice_no,customer_id,category,quantity,price,total_amount,invoice_date,shopping_mall\nI1,C1,Giyim,2,100,200,2026-01-02,Forum\nI2,C2,Kitap,1,80,80,2026-01-03,Kanyon\nI3,C1,Giyim,1,140,140,2026-02-01,Forum'),
    verify: (d) => { expect(d.specializedAnalysis.sales).toMatchObject({ totalSales: 420, totalOrders: 3, averageOrderValue: 140 }); }
  },
  {
    name: 'Shopify sipariş dışa aktarımı', filename: 'shopify-orders.csv', contentType: 'text/csv', expectedType: 'sales', expectedRows: 2,
    data: () => Buffer.from('Name,Email,Created at,Lineitem name,Lineitem quantity,Lineitem price,Total,Shipping City\n#1001,a@example.com,2026-02-01,Tişört,2,250,500,İstanbul\n#1002,b@example.com,2026-02-02,Çanta,1,700,700,Ankara'),
    verify: (d) => { expect(d.specializedAnalysis.sales.totalSales).toBe(1200); expect(d.specializedAnalysis.sales.sourceColumns.revenue).toBe('Total'); }
  },
  {
    name: 'E-ticaret JSON siparişleri', filename: 'pazaryeri.json', contentType: 'application/json', expectedType: 'sales', expectedRows: 2,
    data: () => Buffer.from(JSON.stringify({ orders: undefined, items: [
      { order_id: 'O1', customer_id: 'C1', product: 'Kahve', quantity: 2, revenue: 300, order_date: '2026-03-01' },
      { order_id: 'O2', customer_id: 'C2', product: 'Çay', quantity: 1, revenue: 125, order_date: '2026-03-02' }
    ] })),
    verify: (d) => { expect(d.specializedAnalysis.sales).toMatchObject({ totalSales: 425, totalOrders: 2 }); }
  },
  {
    name: 'UBL-TR kesilen satış e-Faturası', filename: 'giden-efatura.xml', contentType: 'application/xml', expectedType: 'financial', expectedRows: 1,
    fields: { invoiceDirection: 'sales_invoice' }, data: () => Buffer.from(ublInvoice()),
    verify: (d) => { expect(d.specializedAnalysis.financial).toMatchObject({ totalRevenue: 1000, totalTaxKdv: 200, documentTypeCertainty: 'known' }); }
  },
  {
    name: 'UBL-TR gelen alış e-Faturası', filename: 'gelen-efatura.xml', contentType: 'text/xml', expectedType: 'financial', expectedRows: 1,
    fields: { invoiceDirection: 'purchase_invoice' }, data: () => Buffer.from(ublInvoice()),
    verify: (d) => { expect(d.specializedAnalysis.financial).toMatchObject({ totalRevenue: 0, totalCost: 1000, documentTypeCertainty: 'known' }); }
  },
  {
    name: 'UBL-TR satış iade belgesi', filename: 'satis-iadesi.xml', contentType: 'application/xml', expectedType: 'financial', expectedRows: 1,
    fields: { invoiceDirection: 'sales_invoice' }, data: () => Buffer.from(ublInvoice('CreditNote')),
    verify: (d) => { expect(d.specializedAnalysis.financial).toMatchObject({ totalRevenue: -1000, totalTaxKdv: -200 }); }
  },
  {
    name: 'Eski Excel XLS bordro', filename: 'bordro.xls', contentType: 'application/vnd.ms-excel', expectedType: 'hr', expectedRows: 3,
    data: () => xlsBuffer([['personel_id', 'departman', 'maas', 'kidem', 'devamsizlik'], ['P1', 'Finans', 50000, 4, 1], ['P2', 'Satış', 60000, 2, 8], ['P3', 'Satış', 55000, 6, 0]]),
    verify: (d) => { expect(d.specializedAnalysis.hr).toMatchObject({ totalHeadcount: 3, avgTenureYears: 4 }); }
  },
  {
    name: 'Çalışan bağlılığı ve ayrılma CSV', filename: 'employee-attrition.csv', contentType: 'text/csv', expectedType: 'hr', expectedRows: 3,
    data: () => Buffer.from('EmployeeNumber,Department,MonthlyIncome,YearsAtCompany,AbsenceDays,Attrition\n1,Sales,50000,1,12,Yes\n2,Research,70000,8,1,No\n3,Sales,55000,3,5,No'),
    verify: (d) => { expect(d.specializedAnalysis.hr.totalHeadcount).toBe(3); expect(d.specializedAnalysis.hr.sourceColumns.salary).toBe('MonthlyIncome'); }
  },
  {
    name: 'Çok sayfalı XLSX stok sayımı', filename: 'depo-sayimi.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', expectedType: 'inventory', expectedRows: 3,
    data: () => xlsxBuffer([{ name: 'Merkez', rows: [['sku', 'depo', 'stok', 'kritik seviye', 'cikis miktari'], ['A1', 'Merkez', 10, 15, 4], ['A2', 'Merkez', 40, 10, 5]] }, { name: 'Şube', rows: [['SKU', 'DEPO', 'STOK', 'KRİTİK SEVİYE', 'CIKIS MIKTARI'], ['B1', 'Şube', 5, 8, 2]] }]),
    verify: (d) => { expect(d.specializedAnalysis.inventory).toMatchObject({ totalSkus: 3, totalStockQty: 55, criticalStockCount: 2 }); }
  },
  {
    name: 'Depo envanteri JSON', filename: 'warehouse-stock.json', contentType: 'application/json', expectedType: 'inventory', expectedRows: 2,
    data: () => Buffer.from(JSON.stringify({ records: [{ sku: 'K-1', warehouse: 'A', stock: 12, reorder_point: 15 }, { sku: 'K-2', warehouse: 'B', stock: 30, reorder_point: 10 }] })),
    verify: (d) => { expect(d.specializedAnalysis.inventory).toMatchObject({ totalSkus: 2, totalStockQty: 42, criticalStockCount: 1 }); }
  },
  {
    name: 'Makine bakım ve arıza CSV', filename: 'machine-maintenance.csv', contentType: 'text/csv', expectedType: 'operations', expectedRows: 4,
    data: () => Buffer.from('machine,shift,production_output,downtime,planned_time,machine_failure,failure_type\nM1,A,100,10,480,0,\nM2,A,90,30,480,1,Power Failure\nM1,B,110,5,480,0,\nM2,B,80,45,480,1,Tool Wear'),
    verify: (d) => { expect(d.specializedAnalysis.operations).toMatchObject({ totalOperations: 4, averageDowntimeMinutes: 22.5, failureCount: 2, failureRatePct: 50 }); }
  },
  {
    name: 'Kargo teslimat TSV', filename: 'shipment-performance.tsv', contentType: 'text/tab-separated-values', expectedType: 'operations', expectedRows: 3,
    data: () => Buffer.from('shipment_id\tcarrier\tdelivery_time\tdelay\tstatus\nS1\tA Kargo\t24\t0\tDelivered\nS2\tB Kargo\t72\t24\tDelayed\nS3\tA Kargo\t36\t4\tDelivered'),
    verify: (d) => { expect(d.specializedAnalysis.operations.totalOperations).toBe(3); expect(d.specializedAnalysis.operations.sourceColumns.downtime).toBe('delay'); }
  },
  {
    name: 'IoT üretim sensörü noktalı virgül TXT', filename: 'iot-sensors.txt', contentType: 'text/plain', expectedType: 'operations', expectedRows: 3,
    data: () => Buffer.from('sensor_id;machine;temperature;pressure;production_output;downtime;planned_time;failure\nSN1;Pres-1;72;5.2;120;0;480;0\nSN2;Pres-2;95;7.1;80;60;480;1\nSN3;Pres-1;75;5.4;115;10;480;0'),
    verify: (d) => { expect(d.specializedAnalysis.operations).toMatchObject({ totalOperations: 3, failureCount: 1 }); }
  },
  {
    name: 'Türkçe ürün yorumları CSV', filename: 'urun-yorumlari.csv', contentType: 'text/csv', expectedType: 'customer_feedback', expectedRows: 3,
    data: () => Buffer.from('review_id,urun,customer_feedback,rating\nR1,Kulaklık,"Ses kalitesi mükemmel, çok memnun kaldım",5\nR2,Kulaklık,"Kargo çok geç geldi ve ürün bozuk çıktı",1\nR3,Kulaklık,"Ürün idare eder, ne iyi ne kötü",3'),
    verify: (d) => { expect(d.specializedAnalysis.feedback).toMatchObject({ averageSentimentScore: 3, sentimentScoreScale: 5, sentimentDistribution: { positive: 1, neutral: 1, negative: 1 } }); }
  },
  {
    name: 'İngilizce destek talebi JSON', filename: 'support-feedback.json', contentType: 'application/json', expectedType: 'customer_feedback', expectedRows: 3,
    data: () => Buffer.from(JSON.stringify({ data: [{ ticket_id: 'T1', feedback: 'Excellent and fast support, thank you', score: 5 }, { ticket_id: 'T2', feedback: 'The problem is still unresolved and service was terrible', score: 1 }, { ticket_id: 'T3', feedback: 'Average response time', score: 3 }] })),
    verify: (d) => { expect(d.specializedAnalysis.feedback).toMatchObject({ averageSentimentScore: 3, sentimentScoreScale: 5 }); }
  },
  {
    name: 'NPS memnuniyet anketi TSV', filename: 'nps-survey.tsv', contentType: 'text/tab-separated-values', expectedType: 'customer_feedback', expectedRows: 3,
    data: () => Buffer.from('customer_id\tsurvey_comment\tnps_score\nC1\tKesinlikle tavsiye ederim, hizmet harika\t10\nC2\tBekleme süresi çok uzundu ve memnun kalmadım\t2\nC3\tGenel olarak normal bir deneyimdi\t7'),
    verify: (d) => { expect(d.specializedAnalysis.feedback).toMatchObject({ averageSentimentScore: 6.3, sentimentScoreScale: 10 }); }
  },
  {
    name: 'Banka hesap hareketleri CSV', filename: 'bank-transactions.csv', contentType: 'text/csv', expectedType: 'financial', expectedRows: 3,
    data: () => Buffer.from('transaction_id,transaction_date,transaction_type,amount,iban,currency\nT1,2026-01-01,deposit,1000,TR330006100519786457841326,TRY\nT2,2026-01-02,payment,250,TR330006100519786457841326,TRY\nT3,2026-01-03,refund,100,TR330006100519786457841326,TRY'),
    verify: (d) => { expect(d.specializedAnalysis.financial.totalRevenue).toBe(0); expect(d.specializedAnalysis.financial.transactionSummary).toMatchObject({ transactionCount: 3, totalProcessedAmount: 1350 }); }
  },
  {
    name: 'Muhasebe defteri XLSX', filename: 'muhasebe-defteri.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', expectedType: 'financial', expectedRows: 2,
    data: () => xlsxBuffer([{ name: 'Fişler', rows: [['belge_turu', 'belge_turu_kaynagi', 'belge_no', 'belge_tarihi', 'cari_hesap', 'matrah', 'kdv_tutari', 'net_tutar', 'maliyet', 'para_birimi'], ['satis_faturasi', 'secim', 'F1', '2026-01-01', 'Müşteri A', 1000, 200, 1200, '', 'TRY'], ['alis_faturasi', 'secim', 'A1', '2026-01-02', 'Tedarikçi B', 0, '', '', 400, 'TRY']] }]),
    verify: (d) => { expect(d.specializedAnalysis.financial).toMatchObject({ totalRevenue: 1000, totalCost: 400, grossProfit: 600, documentTypeCertainty: 'known' }); }
  },
  {
    name: 'Müşteri açık kalem ve vade yaşlandırması', filename: 'acik-alacaklar.csv', contentType: 'text/csv', expectedType: 'financial', expectedRows: 3,
    data: () => Buffer.from('Müşteri Adı,Fatura No,Fatura Tarihi,Vade Tarihi,Rapor Tarihi,Fatura Tutarı,Tahsil Edilen,Açık Tutar,Para Birimi\nAtlas AŞ,F-1,2026-03-01,2026-04-15,2026-04-30,1000,200,800,TRY\nAtlas AŞ,F-2,2026-04-01,2026-05-15,2026-04-30,500,0,500,TRY\nBora Ltd,F-3,2026-01-01,2026-01-15,2026-04-30,900,600,300,TRY'),
    verify: (d) => { expect(d.specializedAnalysis.financial.openItemAging).toMatchObject({ totalOpen: 1600, overdueOpen: 1100, notDueOpen: 500, direction: 'receivable', asOfDate: '2026-04-30' }); }
  },
  {
    name: 'Pazaryeri hakediş ve ödeme mutabakatı', filename: 'pazaryeri-hakedis.csv', contentType: 'text/csv', expectedType: 'sales', expectedRows: 2,
    data: () => Buffer.from('Order ID,Product,Channel,Quantity,Net Item Sales,Line Cost,Tax,Shipping,Commission Amount,Payment Fee,Shipping Cost,Advertising Cost,Service Fee,Other Deductions,Settlement Amount,Payment ID,Payment Amount,Payment Transaction Status,Currency\nO-1,Kalem,Pazaryeri,1,100,60,20,15,10,5,7,3,2,1,247,P-1,275,Captured,TRY\nO-1,Defter,Pazaryeri,1,140,100,20,15,10,5,7,3,2,1,247,P-1,275,Captured,TRY'),
    verify: (d) => {
      expect(d.specializedAnalysis.sales.sourceColumns.revenue).toBe('Net Item Sales');
      expect(d.specializedAnalysis.sales.marketplaceSettlement).toMatchObject({ totalVariableCosts: 28, expectedSettlement: 247, actualSettlement: 247, contributionProfit: 52 });
      expect(d.specializedAnalysis.sales.paymentReconciliation).toMatchObject({ expectedOrderTotal: 275, capturedPayments: 275, orderPaymentDifference: 0, matched: true });
    }
  },
  {
    name: 'Belediye tesis konumları CSV negatif testi', filename: 'belediye-tesisleri.csv', contentType: 'text/csv', expectedType: 'generic_tabular', expectedRows: 3,
    data: () => Buffer.from('tesis_id,tesis_adi,ilce,enlem,boylam\n1,Atatürk Kültür Merkezi,Beyoğlu,41.0369,28.9850\n2,Spor Kompleksi,Kadıköy,40.9917,29.0277\n3,Kütüphane,Üsküdar,41.0256,29.0156'),
    verify: (d) => { expect(d.specializedAnalysis.type).toBe('generic_tabular'); expect(d.nlp).toMatchObject({ hasComments: false, totalComments: 0 }); }
  },
  {
    name: 'Elektrik sayaç zaman serisi TXT negatif testi', filename: 'electricity-meter.txt', contentType: 'text/plain', expectedType: 'generic_tabular', expectedRows: 3,
    data: () => Buffer.from('timestamp|meter_id|kwh|voltage\n2026-08-21 10:00|MTR-1|12.4|229\n2026-08-21 11:00|MTR-1|13.1|231\n2026-08-21 12:00|MTR-1|11.8|230'),
    verify: (d) => { expect(d.specializedAnalysis.type).toBe('generic_tabular'); expect(d.nlp.hasComments).toBe(false); }
  }
];

describe('22 gerçek hayat dosyası — satış öncesi yükleme kabulü', () => {
  let app: Express;
  let authorization: string;

  beforeAll(async () => {
    app = await serverAppPromise;
    const email = `acceptance-20-${Date.now()}@enterprise.com`;
    await request(app).post('/api/register').send({ email, name: '20 Dosya Kabul', password: 'securePassword123' }).expect(201);
    const login = await request(app).post('/api/login').send({ email, password: 'securePassword123' }).expect(200);
    authorization = `Bearer ${login.body.token}`;
  });

  it.each(cases)('$name dosyasını gerçek API akışında doğru işler', async (testCase) => {
    let uploadRequest = request(app).post('/api/upload').set('Authorization', authorization);
    for (const [key, value] of Object.entries(testCase.fields ?? {})) uploadRequest = uploadRequest.field(key, value);
    const uploaded = await uploadRequest.attach('file', await testCase.data(), {
      filename: testCase.filename,
      contentType: testCase.contentType
    });

    expect(uploaded.status, uploaded.body?.error?.message).toBe(200);
    expect(uploaded.body).toMatchObject({ filename: testCase.filename, rowCount: testCase.expectedRows });

    const intelligence = await request(app)
      .get(`/api/dataset/${uploaded.body.id}/intelligence`)
      .set('Authorization', authorization);
    expect(intelligence.status).toBe(200);
    expect(intelligence.body.classification.primaryType).toBe(testCase.expectedType);
    expect(intelligence.body.profile.rowCount).toBe(testCase.expectedRows);

    const dashboard = await request(app).get('/api/dashboard/dynamic').set('Authorization', authorization);
    expect(dashboard.status).toBe(200);
    expect(dashboard.body.anchorDatasetId).toBe(uploaded.body.id);
    expect(dashboard.body.specializedAnalysis.type).toBe(testCase.expectedType);
    testCase.verify(dashboard.body);

    await request(app).delete(`/api/dataset/${uploaded.body.id}`).set('Authorization', authorization).expect(200);
  }, 20_000);

  it('UBL yönü seçilmeden belgeyi kaydetmez', async () => {
    const response = await request(app)
      .post('/api/upload')
      .set('Authorization', authorization)
      .attach('file', Buffer.from(ublInvoice()), { filename: 'yonsuz.xml', contentType: 'application/xml' });
    expect(response.status).toBe(400);
    expect(response.body.error.message).toMatch(/seçilmelidir/i);
  });

  it('DTD/entity içeren XML ile sahte XLS içeriğini kaydetmez', async () => {
    const entityXml = ublInvoice().replace('<Invoice ', '<!DOCTYPE Invoice [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<Invoice ');
    const entity = await request(app)
      .post('/api/upload')
      .set('Authorization', authorization)
      .field('invoiceDirection', 'sales_invoice')
      .attach('file', Buffer.from(entityXml), { filename: 'entity.xml', contentType: 'application/xml' });
    const fakeXls = await request(app)
      .post('/api/upload')
      .set('Authorization', authorization)
      .attach('file', Buffer.from('personel,maas\nAyse,50000'), { filename: 'sahte.xls', contentType: 'application/vnd.ms-excel' });

    expect(entity.status).toBe(400);
    expect(entity.body.error.message).toMatch(/DOCTYPE veya ENTITY/i);
    expect(fakeXls.status).toBe(400);
    expect(fakeXls.body.error.message).toMatch(/Excel 97-2003/i);
  });
});
