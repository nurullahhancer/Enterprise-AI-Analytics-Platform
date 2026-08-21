import type { DatasetType } from '../../types';
import type { DetailedColumnProfile } from './types';
import type { ValueSignature } from './valueSignatures';

export type SemanticCriticality = 'LOW' | 'MEDIUM' | 'HIGH';
export type CanonicalDomain = 'sales' | 'profitability' | 'accounting' | 'inventory' | 'customer' | 'feedback' | 'hr' | 'operations' | 'generic';

export interface SemanticFieldDefinition {
  id: string;
  /** Existing analytics engines consume this stable compatibility key. */
  key: string;
  label: string;
  datasetType: DatasetType;
  domain: CanonicalDomain;
  expectedTypes: DetailedColumnProfile['type'][];
  aliases: string[];
  criticality: SemanticCriticality;
  nullable: boolean;
  required?: boolean;
  roles?: DetailedColumnProfile['role'][];
  signatures?: ValueSignature[];
}

const dateAliases = ['date', 'tarih', 'transaction date', 'islem tarihi', 'created at', 'olusturma tarihi'];
const amountAliases = ['amount', 'tutar', 'total amount', 'toplam tutar', 'value', 'deger'];

type Seed = Omit<SemanticFieldDefinition, 'datasetType' | 'nullable' | 'criticality' | 'expectedTypes'> & {
  criticality?: SemanticCriticality;
  expectedTypes?: DetailedColumnProfile['type'][];
  nullable?: boolean;
};

const field = (datasetType: DatasetType, seed: Seed): SemanticFieldDefinition => ({
  datasetType,
  nullable: seed.nullable ?? !seed.required,
  criticality: seed.criticality ?? 'LOW',
  expectedTypes: seed.expectedTypes ?? [],
  ...seed
});

const registry: SemanticFieldDefinition[] = [
  // Accounting / finance
  field('financial', { id: 'INVOICE_ID', key: 'document_id', label: 'Belge/Fatura No', domain: 'accounting', aliases: ['invoice no', 'invoice number', 'fatura no', 'belge no', 'document no', 'voucher no', 'fis no'], roles: ['identifier'] }),
  field('financial', { id: 'INVOICE_DATE', key: 'document_date', label: 'Belge Tarihi', domain: 'accounting', aliases: ['invoice date', 'fatura tarihi', 'belge tarihi'], required: true, roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'TRANSACTION_DATE', key: 'transaction_date', label: 'İşlem/Muhasebe Tarihi', domain: 'accounting', aliases: ['transaction date', 'posting date', 'accounting date', 'islem tarihi', 'muhasebe tarihi', 'kayit tarihi', 'tarih'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'PAYMENT_DATE', key: 'payment_date', label: 'Ödeme/Tahsilat Tarihi', domain: 'accounting', aliases: ['payment date', 'paid at', 'settlement date', 'clearing date', 'odeme tarihi', 'tahsilat tarihi', 'kapama tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'ACCOUNT_CODE', key: 'account_code', label: 'Hesap Kodu', domain: 'accounting', aliases: ['account code', 'gl account', 'ledger account', 'nominal code', 'hesap kodu', 'ana hesap'], roles: ['identifier', 'dimension'] }),
  field('financial', { id: 'CUSTOMER_NAME', key: 'counterparty', label: 'Cari/Müşteri/Tedarikçi', domain: 'accounting', aliases: ['counterparty', 'customer', 'customer name', 'supplier', 'vendor', 'client', 'cari hesap', 'cari', 'musteri', 'musteri adi', 'tedarikci', 'alici', 'satici'], roles: ['dimension', 'identifier'] }),
  field('financial', { id: 'INVOICE_SUBTOTAL', key: 'net_amount', label: 'KDV Hariç Tutar/Matrah', domain: 'accounting', aliases: ['tax base', 'taxable amount', 'tax exclusive amount', 'line extension amount', 'amount excluding tax', 'amount before tax', 'subtotal', 'matrah', 'kdv matrahi', 'vergi matrahi', 'kdv haric tutar'], required: true, criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'INVOICE_TOTAL', key: 'gross_amount', label: 'Brüt/Genel Toplam', domain: 'accounting', aliases: ['gross amount', 'net amount', 'net tutar', 'invoice total', 'grand total', 'payable amount', 'tax inclusive amount', 'genel toplam', 'fatura toplami', 'odenecek tutar', 'toplam'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'DEBIT_AMOUNT', key: 'debit', label: 'Borç', domain: 'accounting', aliases: ['debit', 'debit amount', 'entered debit', 'borc', 'borc tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'CREDIT_AMOUNT', key: 'credit', label: 'Alacak', domain: 'accounting', aliases: ['credit', 'credit amount', 'entered credit', 'alacak', 'alacak tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'RECEIVABLE_AMOUNT', key: 'receivable_amount', label: 'Ticari Alacak', domain: 'accounting', aliases: ['receivable', 'receivable amount', 'accounts receivable', 'trade receivables', 'alacak', 'alacak tutari', 'ticari alacak'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'PAYABLE_AMOUNT', key: 'payable_amount', label: 'Ticari Borç', domain: 'accounting', aliases: ['payable', 'payable amount', 'accounts payable', 'trade payables', 'borc bakiyesi', 'odenecek borc'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TAX_AMOUNT', key: 'tax_amount', label: 'Vergi/KDV Tutarı', domain: 'accounting', aliases: ['tax amount', 'vat amount', 'total tax', 'kdv tutari', 'vergi tutari', 'hesaplanan kdv'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'TAX_RATE', key: 'tax_rate', label: 'Vergi/KDV Oranı', domain: 'accounting', aliases: ['tax rate', 'vat rate', 'tax percent', 'kdv orani', 'vergi orani'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric'] }),
  field('financial', { id: 'EXPENSE_AMOUNT', key: 'cost', label: 'Maliyet/Gider', domain: 'accounting', aliases: ['cost', 'expense', 'cogs', 'cost of goods sold', 'total cost', 'maliyet', 'gider', 'toplam maliyet'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'CURRENCY', key: 'currency', label: 'Para Birimi', domain: 'accounting', aliases: ['currency', 'currency code', 'ccy', 'para birimi', 'doviz', 'doviz kodu'], roles: ['dimension'] }),
  field('financial', { id: 'OUTSTANDING_AMOUNT', key: 'open_amount', label: 'Açık Bakiye', domain: 'accounting', aliases: ['open amount', 'outstanding amount', 'remaining', 'remaining amount', 'remaining balance', 'open balance', 'acik tutar', 'kalan', 'kalan tutar', 'kalan bakiye', 'acik bakiye'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('financial', { id: 'DUE_DATE', key: 'due_date', label: 'Vade Tarihi', domain: 'accounting', aliases: ['due date', 'maturity date', 'vade', 'vade tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('financial', { id: 'PAYMENT_AMOUNT', key: 'payment_amount', label: 'Ödeme Tutarı', domain: 'accounting', aliases: ['payment amount', 'paid amount', 'settled amount', 'odeme tutari', 'tahsilat tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),

  // Sales, customer and profitability
  field('sales', { id: 'ORDER_ID', key: 'order_id', label: 'Sipariş No', domain: 'sales', aliases: ['order id', 'order number', 'order no', 'siparis id', 'siparis no', 'siparis numarasi', 'invoice no', 'fatura no'], required: true, roles: ['identifier'] }),
  field('sales', { id: 'ORDER_DATE', key: 'order_date', label: 'Sipariş Tarihi', domain: 'sales', aliases: ['order date', 'sale date', 'sales date', 'siparis tarihi', 'satis tarihi', ...dateAliases], required: true, roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('sales', { id: 'PRODUCT_NAME', key: 'product', label: 'Ürün', domain: 'sales', aliases: ['product', 'product name', 'item', 'item name', 'lineitem name', 'line item name', 'sku name', 'urun', 'urun adi', 'mal adi', 'hizmet'], roles: ['dimension', 'identifier'] }),
  field('sales', { id: 'SKU', key: 'sku', label: 'SKU/Barkod', domain: 'sales', aliases: ['sku', 'product code', 'item code', 'barcode', 'ean', 'stok kodu', 'urun kodu', 'barkod'], roles: ['identifier'], signatures: ['sku_code', 'barcode_ean13'] }),
  field('sales', { id: 'CUSTOMER_ID', key: 'customer', label: 'Müşteri', domain: 'customer', aliases: ['customer', 'customer id', 'client', 'buyer', 'member', 'musteri', 'musteri id', 'alici', 'uye'], roles: ['identifier', 'dimension'] }),
  field('sales', { id: 'QUANTITY', key: 'quantity', label: 'Adet/Miktar', domain: 'sales', aliases: ['quantity', 'lineitem quantity', 'line item quantity', 'qty', 'units', 'units sold', 'adet', 'miktar', 'satis adedi'], required: true, roles: ['metric'], expectedTypes: ['numeric'] }),
  field('sales', { id: 'UNIT_PRICE', key: 'unit_price', label: 'Birim Fiyat', domain: 'sales', aliases: ['unit price', 'item price', 'lineitem price', 'price', 'birim fiyat', 'satis fiyati', 'fiyat'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'NET_REVENUE', key: 'line_total', label: 'Satır Net Tutarı', domain: 'sales', aliases: ['line total', 'line amount', 'total price', 'total amount', 'item total', 'net revenue', 'revenue', 'sales amount', 'ciro', 'gelir', 'satis tutari', 'satir toplami', 'toplam fiyat', 'toplam tutar'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'GROSS_REVENUE', key: 'gross_sales', label: 'Brüt Satış', domain: 'sales', aliases: ['gross sales', 'gross revenue', 'item gross sales', 'brut satis', 'brut satislar', 'brut ciro'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'NET_REVENUE', key: 'net_sales', label: 'Net Satış', domain: 'sales', aliases: ['net sales', 'net item sales', 'net product sales', 'net revenue', 'net satis', 'net satislar', 'net ciro'], required: true, criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'DISCOUNT_AMOUNT', key: 'discount_amount', label: 'İndirim', domain: 'sales', aliases: ['discount', 'discount amount', 'discounts', 'total discounts', 'indirim', 'indirim tutari', 'iskonto tutari'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'REFUND_AMOUNT', key: 'return_amount', label: 'İade Tutarı', domain: 'sales', aliases: ['return amount', 'returns', 'refund amount', 'refunded amount', 'iade tutari', 'iadeler'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'TAX_AMOUNT', key: 'tax_amount', label: 'Vergi/KDV', domain: 'sales', aliases: ['tax', 'tax amount', 'total tax', 'vat', 'vat amount', 'kdv', 'kdv tutari'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'SHIPPING_REVENUE', key: 'shipping_amount', label: 'Müşteriden Alınan Kargo', domain: 'sales', aliases: ['shipping', 'shipping amount', 'shipping total', 'shipping price', 'kargo', 'kargo tutari', 'teslimat ucreti'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'SHIPPING_COST', key: 'shipping_cost', label: 'Kargo Maliyeti', domain: 'profitability', aliases: ['shipping cost', 'carrier cost', 'fulfillment shipping cost', 'kargo maliyeti', 'tasima maliyeti'], criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'PRODUCT_COST', key: 'unit_cost', label: 'Birim Maliyet', domain: 'profitability', aliases: ['unit cost', 'cost per item', 'merchant cost', 'birim maliyet', 'alis fiyati', 'urun maliyeti'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'PRODUCT_COST', key: 'total_cost', label: 'Toplam Maliyet', domain: 'profitability', aliases: ['total cost', 'line cost', 'cogs', 'cost of goods sold', 'satir maliyeti', 'toplam maliyet'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('sales', { id: 'SALES_CHANNEL', key: 'channel', label: 'Satış Kanalı', domain: 'sales', aliases: ['sales channel', 'channel', 'order channel', 'source', 'satis kanali', 'kanal', 'pazaryeri'], roles: ['dimension'] }),
  field('sales', { id: 'ORDER_STATUS', key: 'status', label: 'Sipariş Durumu', domain: 'sales', aliases: ['order status', 'financial status', 'payment status', 'status', 'siparis durumu', 'odeme durumu', 'durum'], roles: ['dimension'] }),
  field('sales', { id: 'CURRENCY', key: 'currency', label: 'Para Birimi', domain: 'sales', aliases: ['currency', 'currency code', 'para birimi', 'doviz'], roles: ['dimension'] }),

  // Inventory
  field('inventory', { id: 'SKU', key: 'sku', label: 'SKU/Stok Kodu', domain: 'inventory', aliases: ['sku', 'stock code', 'item code', 'product code', 'stok kodu', 'urun kodu', 'malzeme kodu', 'barkod'], required: true, roles: ['identifier'], signatures: ['sku_code', 'barcode_ean13'] }),
  field('inventory', { id: 'PRODUCT_NAME', key: 'product', label: 'Ürün', domain: 'inventory', aliases: ['product', 'product name', 'item', 'item name', 'urun', 'urun adi', 'malzeme adi'], roles: ['dimension'] }),
  field('inventory', { id: 'STOCK_QUANTITY', key: 'stock_quantity', label: 'Mevcut Stok', domain: 'inventory', aliases: ['stock', 'stock quantity', 'on hand', 'inventory quantity', 'available stock', 'stok', 'stok adedi', 'mevcut stok', 'eldeki miktar'], required: true, criticality: 'MEDIUM', roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'RESERVED_STOCK', key: 'reserved_stock', label: 'Rezerve Stok', domain: 'inventory', aliases: ['reserved stock', 'allocated stock', 'rezerve stok', 'ayrilmis stok'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'AVAILABLE_STOCK', key: 'available_stock', label: 'Kullanılabilir Stok', domain: 'inventory', aliases: ['available stock', 'free stock', 'kullanilabilir stok', 'serbest stok'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'SAFETY_STOCK', key: 'safety_stock', label: 'Güvenlik Stoku', domain: 'inventory', aliases: ['safety stock', 'minimum stock', 'critical level', 'guvenlik stogu', 'minimum stok', 'kritik seviye'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'REORDER_POINT', key: 'reorder_point', label: 'Yeniden Sipariş Noktası', domain: 'inventory', aliases: ['reorder point', 'reorder level', 'order point', 'yeniden siparis noktasi', 'siparis noktasi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'WAREHOUSE', key: 'warehouse', label: 'Depo', domain: 'inventory', aliases: ['warehouse', 'warehouse name', 'location', 'store', 'depo', 'depo adi', 'lokasyon', 'magaza'], roles: ['dimension'] }),
  field('inventory', { id: 'STOCK_OUTFLOW', key: 'outflow', label: 'Stok Çıkışı/Satış', domain: 'inventory', aliases: ['outflow', 'stock out', 'consumption', 'sales quantity', 'cikis miktari', 'stok cikisi', 'tuketim', 'satis adedi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('inventory', { id: 'STOCK_VALUE', key: 'stock_value', label: 'Stok Değeri', domain: 'inventory', aliases: ['stock value', 'inventory value', 'stok degeri', 'envanter degeri'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('inventory', { id: 'LEAD_TIME', key: 'lead_time', label: 'Tedarik Süresi', domain: 'inventory', aliases: ['lead time', 'supplier lead time', 'tedarik suresi', 'temin suresi'], roles: ['metric'], expectedTypes: ['numeric'] }),

  // Customer feedback
  field('customer_feedback', { id: 'REVIEW_ID', key: 'feedback_id', label: 'Yorum No', domain: 'feedback', aliases: ['review id', 'feedback id', 'comment id', 'ticket id', 'yorum no', 'geri bildirim no', 'sikayet no'], roles: ['identifier'] }),
  field('customer_feedback', { id: 'REVIEW_TEXT', key: 'feedback_text', label: 'Yorum Metni', domain: 'feedback', aliases: ['review', 'review text', 'comment', 'comment text', 'customer feedback', 'feedback', 'complaint', 'message', 'yorum', 'yorum metni', 'musteri yorumu', 'geri bildirim', 'sikayet', 'mesaj'], required: true, roles: ['text'], expectedTypes: ['text'], signatures: ['free_text'] }),
  field('customer_feedback', { id: 'RATING', key: 'rating', label: 'Puan', domain: 'feedback', aliases: ['rating', 'score', 'stars', 'review score', 'csat', 'puan', 'yildiz', 'degerlendirme puani', 'memnuniyet puani'], roles: ['metric'], expectedTypes: ['numeric'], signatures: ['rating_scale'] }),
  field('customer_feedback', { id: 'REVIEW_DATE', key: 'feedback_date', label: 'Yorum Tarihi', domain: 'feedback', aliases: ['review date', 'feedback date', 'comment date', 'created at', 'yorum tarihi', 'geri bildirim tarihi', 'olusturma tarihi', ...dateAliases], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('customer_feedback', { id: 'CUSTOMER_ID', key: 'customer', label: 'Müşteri', domain: 'customer', aliases: ['customer', 'customer id', 'user', 'member', 'musteri', 'musteri id', 'kullanici', 'uye'], roles: ['identifier', 'dimension'] }),
  field('customer_feedback', { id: 'PRODUCT_REFERENCE', key: 'product', label: 'Ürün/Hizmet', domain: 'feedback', aliases: ['product', 'product name', 'service', 'item', 'urun', 'urun adi', 'hizmet'], roles: ['dimension'] }),
  field('customer_feedback', { id: 'FEEDBACK_CHANNEL', key: 'channel', label: 'Geri Bildirim Kanalı', domain: 'feedback', aliases: ['channel', 'source', 'feedback channel', 'kanal', 'kaynak', 'geri bildirim kanali'], roles: ['dimension'] }),

  // HR
  field('hr', { id: 'EMPLOYEE_ID', key: 'employee_id', label: 'Çalışan No', domain: 'hr', aliases: ['employee id', 'personnel id', 'worker id', 'sicil no', 'personel no', 'calisan id'], required: true, roles: ['identifier'] }),
  field('hr', { id: 'DEPARTMENT', key: 'department', label: 'Departman', domain: 'hr', aliases: ['department', 'business unit', 'organization unit', 'departman', 'birim', 'bolum'], roles: ['dimension'] }),
  field('hr', { id: 'SALARY_AMOUNT', key: 'salary', label: 'Maaş/Ücret', domain: 'hr', aliases: ['salary', 'monthly income', 'wage', 'gross pay', 'net pay', 'maas', 'aylik gelir', 'brut ucret', 'net ucret'], criticality: 'HIGH', roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('hr', { id: 'HIRE_DATE', key: 'hire_date', label: 'İşe Giriş Tarihi', domain: 'hr', aliases: ['hire date', 'start date', 'date of joining', 'employment date', 'ise giris tarihi', 'baslama tarihi'], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('hr', { id: 'TENURE', key: 'tenure', label: 'Kıdem', domain: 'hr', aliases: ['tenure', 'years at company', 'service years', 'kidem', 'kidem yili', 'calisma suresi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('hr', { id: 'JOB_ROLE', key: 'job_role', label: 'Pozisyon', domain: 'hr', aliases: ['job role', 'job title', 'position', 'occupation', 'pozisyon', 'unvan', 'gorev'], roles: ['dimension'] }),
  field('hr', { id: 'ATTRITION_FLAG', key: 'attrition', label: 'İşten Ayrılma Etiketi', domain: 'hr', aliases: ['attrition', 'turnover', 'left company', 'termination flag', 'isten ayrilma', 'ayrilma durumu'], roles: ['dimension'] }),

  // Operations
  field('operations', { id: 'OPERATION_ID', key: 'operation_id', label: 'Operasyon/İş Emri No', domain: 'operations', aliases: ['operation id', 'work order', 'job id', 'process id', 'operasyon no', 'is emri no', 'uretim emri'], roles: ['identifier'] }),
  field('operations', { id: 'OPERATION_DATE', key: 'date', label: 'Operasyon Tarihi', domain: 'operations', aliases: ['operation date', 'production date', 'event time', 'timestamp', 'operasyon tarihi', 'uretim tarihi', ...dateAliases], roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('operations', { id: 'MACHINE', key: 'machine', label: 'Makine/Hat', domain: 'operations', aliases: ['machine', 'machine id', 'equipment', 'production line', 'makine', 'makine no', 'ekipman', 'uretim hatti'], roles: ['identifier', 'dimension'] }),
  field('operations', { id: 'SHIFT', key: 'shift', label: 'Vardiya', domain: 'operations', aliases: ['shift', 'shift name', 'work shift', 'vardiya', 'vardiya adi'], roles: ['dimension'] }),
  field('operations', { id: 'OUTPUT_QUANTITY', key: 'output', label: 'Üretim Çıktısı', domain: 'operations', aliases: ['output', 'production quantity', 'units produced', 'throughput', 'uretim', 'uretim miktari', 'uretilen adet'], required: true, roles: ['metric'], expectedTypes: ['numeric'] }),
  field('operations', { id: 'DOWNTIME', key: 'downtime', label: 'Duruş Süresi', domain: 'operations', aliases: ['downtime', 'downtime minutes', 'stoppage time', 'idle time', 'delay', 'delay minutes', 'durus', 'durus suresi', 'durus dk', 'gecikme', 'gecikme suresi'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('operations', { id: 'DEFECT_QUANTITY', key: 'defect', label: 'Hatalı Ürün', domain: 'operations', aliases: ['defect', 'defect count', 'scrap', 'rejected units', 'hatali urun', 'hata adedi', 'fire', 'red miktari'], roles: ['metric'], expectedTypes: ['numeric'] }),
  field('operations', { id: 'FAILURE', key: 'failure', label: 'Arıza', domain: 'operations', aliases: ['failure', 'machine failure', 'breakdown', 'fault', 'ariza', 'makine arizasi', 'hata turu'], roles: ['dimension', 'metric'] }),

  // Generic exploratory fields are deliberately non-business semantics.
  field('generic_tabular', { id: 'RECORD_ID', key: 'record_id', label: 'Kayıt Kimliği', domain: 'generic', aliases: ['id', 'record id', 'row id', 'kayit no', 'kayit id'], roles: ['identifier'] }),
  field('generic_tabular', { id: 'GENERIC_DATE', key: 'date', label: 'Tarih', domain: 'generic', aliases: dateAliases, roles: ['datetime'], expectedTypes: ['datetime'] }),
  field('generic_tabular', { id: 'GENERIC_NUMBER', key: 'amount', label: 'Sayısal Değer', domain: 'generic', aliases: amountAliases, roles: ['metric'], expectedTypes: ['numeric', 'currency'] }),
  field('generic_tabular', { id: 'GENERIC_CATEGORY', key: 'category', label: 'Kategori/Boyut', domain: 'generic', aliases: ['category', 'type', 'group', 'segment', 'kategori', 'tur', 'grup'], roles: ['dimension'] }),
  field('generic_tabular', { id: 'GENERIC_TEXT', key: 'text', label: 'Açıklama/Metin', domain: 'generic', aliases: ['description', 'note', 'text', 'message', 'aciklama', 'not', 'metin'], roles: ['text'], expectedTypes: ['text'] })
];

const ids = new Set<string>();
for (const definition of registry) {
  const identity = `${definition.datasetType}:${definition.key}`;
  if (ids.has(identity)) throw new Error(`Duplicate semantic registry key: ${identity}`);
  ids.add(identity);
}

export const SEMANTIC_REGISTRY: readonly SemanticFieldDefinition[] = Object.freeze(registry);

export function semanticFieldsForDataset(datasetType: DatasetType): SemanticFieldDefinition[] {
  return registry.filter((definition) => definition.datasetType === datasetType);
}

export function semanticFieldByKey(datasetType: DatasetType, key: string): SemanticFieldDefinition | undefined {
  return registry.find((definition) => definition.datasetType === datasetType && definition.key === key);
}

export function semanticFieldById(datasetType: DatasetType, id: string): SemanticFieldDefinition | undefined {
  return registry.find((definition) => definition.datasetType === datasetType && definition.id === id);
}

export const SEMANTIC_REGISTRY_VERSION = 2;
