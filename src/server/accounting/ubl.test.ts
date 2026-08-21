import { describe, expect, it } from 'vitest';
import { parseCsv } from '../ml/parser';
import { ublXmlToCanonicalCsv } from './ubl';

const invoiceXml = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"
 xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
 xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:ID>FAT2026000000001</cbc:ID>
  <cbc:UUID>123e4567-e89b-12d3-a456-426614174000</cbc:UUID>
  <cbc:IssueDate>2026-08-21</cbc:IssueDate>
  <cbc:DueDate>2026-09-20</cbc:DueDate>
  <cbc:InvoiceTypeCode>SATIS</cbc:InvoiceTypeCode>
  <cbc:DocumentCurrencyCode>TRY</cbc:DocumentCurrencyCode>
  <cbc:Note>30 gün vadeli</cbc:Note>
  <cac:AccountingSupplierParty><cac:Party>
    <cac:PartyIdentification><cbc:ID schemeID="VKN">1111111111</cbc:ID></cac:PartyIdentification>
    <cac:PartyName><cbc:Name>Örnek Satıcı A.Ş.</cbc:Name></cac:PartyName>
  </cac:Party></cac:AccountingSupplierParty>
  <cac:AccountingCustomerParty><cac:Party>
    <cac:PartyIdentification><cbc:ID schemeID="VKN">2222222222</cbc:ID></cac:PartyIdentification>
    <cac:PartyName><cbc:Name>Deneme Müşteri Ltd.</cbc:Name></cac:PartyName>
  </cac:Party></cac:AccountingCustomerParty>
  <cac:TaxTotal><cbc:TaxAmount currencyID="TRY">200.00</cbc:TaxAmount>
    <cac:TaxSubtotal><cac:TaxCategory><cbc:Percent>20</cbc:Percent></cac:TaxCategory></cac:TaxSubtotal>
  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:TaxExclusiveAmount currencyID="TRY">1000.00</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="TRY">1200.00</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="TRY">1200.00</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
  <cac:InvoiceLine><cbc:ID>1</cbc:ID><cac:Item><cbc:Name>Kurumsal danışmanlık</cbc:Name></cac:Item></cac:InvoiceLine>
</Invoice>`;

describe('UBL-TR invoice normalization', () => {
  it('maps an outgoing invoice to exact sales, tax and counterparty fields', () => {
    const result = ublXmlToCanonicalCsv(invoiceXml, 'sales_invoice');
    const [headers, row] = parseCsv(result.csv);
    const record = Object.fromEntries(headers.map((header, index) => [header, row[index]]));

    expect(result).toMatchObject({ rowCount: 1 });
    expect(record).toMatchObject({
      belge_turu: 'satis_faturasi',
      belge_turu_kaynagi: 'secim',
      belge_no: 'FAT2026000000001',
      belge_tarihi: '2026-08-21',
      vade_tarihi: '2026-09-20',
      cari_hesap: 'Deneme Müşteri Ltd.',
      vergi_no: '2222222222',
      para_birimi: 'TRY',
      matrah: '1000',
      kdv_orani: '20',
      kdv_tutari: '200',
      net_tutar: '1200'
    });
    expect(record.aciklama).toContain('123e4567-e89b-12d3-a456-426614174000');
    expect(record.aciklama).toContain('Kurumsal danışmanlık');
  });

  it('maps the same document as an incoming purchase only when explicitly selected', () => {
    const [headers, row] = parseCsv(ublXmlToCanonicalCsv(invoiceXml, 'purchase_invoice').csv);
    const record = Object.fromEntries(headers.map((header, index) => [header, row[index]]));
    expect(record).toMatchObject({
      belge_turu: 'alis_faturasi',
      belge_turu_kaynagi: 'secim',
      cari_hesap: 'Örnek Satıcı A.Ş.',
      vergi_no: '1111111111',
      matrah: '0',
      maliyet: '1000',
      indirilecek_kdv: '200'
    });
    expect(record.net_tutar).toBe('');
  });

  it('rejects a missing direction and XML entity declarations', () => {
    expect(() => ublXmlToCanonicalCsv(invoiceXml, 'expense')).toThrow(/seçilmelidir/i);
    const entityXml = invoiceXml.replace('<Invoice ', '<!DOCTYPE Invoice [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>\n<Invoice ');
    expect(() => ublXmlToCanonicalCsv(entityXml, 'sales_invoice')).toThrow(/DOCTYPE veya ENTITY/i);
  });

  it('records a credit note as a negative adjustment', () => {
    const creditNote = invoiceXml
      .replace(/Invoice/g, 'CreditNote')
      .replace(/InvoiceTypeCode/g, 'CreditNoteTypeCode')
      .replace(/InvoiceLine/g, 'CreditNoteLine')
      .replace('FAT2026000000001', 'IADE2026000000001');
    const [headers, row] = parseCsv(ublXmlToCanonicalCsv(creditNote, 'sales_invoice').csv);
    const record = Object.fromEntries(headers.map((header, index) => [header, row[index]]));
    expect(record).toMatchObject({ matrah: '-1000', kdv_tutari: '-200', net_tutar: '-1200' });
  });
});
