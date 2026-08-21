import { normalizeLabel } from '../ml/parser';
import { detectColumnSignatures } from './valueSignatures';
import type { ValueSignature } from './valueSignatures';
import { SEMANTIC_REGISTRY_VERSION, semanticFieldsForDataset } from './semanticRegistry';
import type { SemanticFieldDefinition } from './semanticRegistry';
import type {
  ConfidenceBand,
  DatasetProfile,
  DatasetType,
  DetailedColumnProfile,
  SemanticColumnCandidate,
  SemanticColumnMapping,
  SemanticColumnMatch
} from './types';

interface FieldDefinition {
  id?: string;
  key: string;
  label: string;
  aliases: string[];
  criticality?: 'LOW' | 'MEDIUM' | 'HIGH';
  required?: boolean;
  roles?: DetailedColumnProfile['role'][];
  types?: DetailedColumnProfile['type'][];
  expectedTypes?: DetailedColumnProfile['type'][];
  signatures?: ValueSignature[];
}

const commonDate = ['date', 'tarih', 'transaction date', 'islem tarihi', 'created at', 'olusturma tarihi'];
const commonAmount = ['amount', 'tutar', 'total amount', 'toplam tutar', 'value', 'deger'];

const DEFINITIONS: Record<DatasetType, FieldDefinition[]> = {
  financial: [
    { key: 'document_id', label: 'Belge/Fatura No', aliases: ['invoice no', 'invoice number', 'fatura no', 'belge no', 'document no', 'voucher no', 'fis no'], roles: ['identifier'] },
    { key: 'document_date', label: 'Belge Tarihi', aliases: ['invoice date', 'fatura tarihi', 'belge tarihi', 'posting date', 'muhasebe tarihi', ...commonDate], required: true, roles: ['datetime'], types: ['datetime'] },
    { key: 'payment_date', label: 'Ödeme/Tahsilat Tarihi', aliases: ['payment date', 'paid at', 'settlement date', 'clearing date', 'odeme tarihi', 'tahsilat tarihi', 'kapama tarihi'], roles: ['datetime'], types: ['datetime'] },
    { key: 'account_code', label: 'Hesap Kodu', aliases: ['account code', 'gl account', 'ledger account', 'nominal code', 'hesap kodu', 'ana hesap'], roles: ['identifier', 'dimension'] },
    { key: 'counterparty', label: 'Cari/Müşteri/Tedarikçi', aliases: ['counterparty', 'customer', 'supplier', 'vendor', 'client', 'cari hesap', 'cari', 'musteri', 'tedarikci', 'alici', 'satici'], roles: ['dimension', 'identifier'] },
    { key: 'net_amount', label: 'KDV Hariç Tutar/Matrah', aliases: ['tax base', 'taxable amount', 'tax exclusive amount', 'line extension amount', 'net revenue', 'net sales', 'sales ex tax', 'amount excluding tax', 'amount before tax', 'subtotal', 'matrah', 'kdv matrahi', 'vergi matrahi', 'kdv haric tutar'], required: true, roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'gross_amount', label: 'Brüt/Genel Toplam', aliases: ['gross amount', 'net amount', 'net tutar', 'invoice total', 'grand total', 'payable amount', 'tax inclusive amount', 'gross revenue', 'ciro', 'gelir', 'genel toplam', 'fatura toplami', 'odenecek tutar'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'debit', label: 'Borç', aliases: ['debit', 'debit amount', 'entered debit', 'borc', 'borc tutari'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'credit', label: 'Alacak', aliases: ['credit', 'credit amount', 'entered credit', 'alacak', 'alacak tutari'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'tax_amount', label: 'Vergi/KDV Tutarı', aliases: ['tax amount', 'vat amount', 'total tax', 'kdv tutari', 'vergi tutari', 'hesaplanan kdv'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'tax_rate', label: 'Vergi/KDV Oranı', aliases: ['tax rate', 'vat rate', 'tax percent', 'kdv orani', 'vergi orani'], roles: ['metric'], types: ['numeric'] },
    { key: 'cost', label: 'Maliyet/Gider', aliases: ['cost', 'expense', 'cogs', 'cost of goods sold', 'total cost', 'maliyet', 'gider', 'toplam maliyet'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'currency', label: 'Para Birimi', aliases: ['currency', 'currency code', 'ccy', 'para birimi', 'doviz', 'doviz kodu'], roles: ['dimension'] },
    { key: 'open_amount', label: 'Açık Bakiye', aliases: ['open amount', 'outstanding amount', 'remaining balance', 'open balance', 'acik tutar', 'kalan bakiye', 'acik bakiye'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'due_date', label: 'Vade Tarihi', aliases: ['due date', 'maturity date', 'vade tarihi'], roles: ['datetime'], types: ['datetime'] }
  ],
  sales: [
    { key: 'order_id', label: 'Sipariş No', aliases: ['order id', 'order number', 'order no', 'siparis id', 'siparis no', 'siparis numarasi', 'invoice no', 'fatura no'], required: true, roles: ['identifier'] },
    { key: 'order_date', label: 'Sipariş Tarihi', aliases: ['order date', 'sale date', 'sales date', 'siparis tarihi', 'satis tarihi', ...commonDate], required: true, roles: ['datetime'], types: ['datetime'] },
    { key: 'product', label: 'Ürün', aliases: ['product', 'product name', 'item', 'item name', 'sku name', 'urun', 'urun adi', 'mal adi', 'hizmet'], roles: ['dimension', 'identifier'] },
    { key: 'sku', label: 'SKU/Barkod', aliases: ['sku', 'product code', 'item code', 'barcode', 'ean', 'stok kodu', 'urun kodu', 'barkod'], roles: ['identifier'], signatures: ['sku_code', 'barcode_ean13'] },
    { key: 'customer', label: 'Müşteri', aliases: ['customer', 'customer id', 'client', 'buyer', 'member', 'musteri', 'musteri id', 'alici', 'uye'], roles: ['identifier', 'dimension'] },
    { key: 'quantity', label: 'Adet/Miktar', aliases: ['quantity', 'qty', 'units', 'units sold', 'adet', 'miktar', 'satis adedi'], required: true, roles: ['metric'], types: ['numeric'] },
    { key: 'unit_price', label: 'Birim Fiyat', aliases: ['unit price', 'item price', 'lineitem price', 'price', 'birim fiyat', 'satis fiyati', 'fiyat'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'line_total', label: 'Satır Toplamı', aliases: ['line total', 'line amount', 'total price', 'total amount', 'item total', 'total', 'revenue', 'sales amount', 'ciro', 'gelir', 'satir toplami', 'toplam fiyat', 'toplam tutar'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'gross_sales', label: 'Brüt Satış', aliases: ['gross sales', 'gross revenue', 'item gross sales', 'brut satis', 'brut satislar', 'brut ciro'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'net_sales', label: 'Net Satış', aliases: ['net sales', 'net item sales', 'net product sales', 'net revenue', 'net satis', 'net satislar', 'net ciro'], required: true, roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'discount_amount', label: 'İndirim', aliases: ['discount', 'discount amount', 'discounts', 'total discounts', 'indirim', 'indirim tutari', 'iskonto tutari'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'return_amount', label: 'İade Tutarı', aliases: ['return amount', 'returns', 'refund amount', 'refunded amount', 'iade tutari', 'iadeler'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'tax_amount', label: 'Vergi/KDV', aliases: ['tax', 'tax amount', 'total tax', 'vat', 'vat amount', 'kdv', 'kdv tutari'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'shipping_amount', label: 'Kargo/Teslimat Tutarı', aliases: ['shipping', 'shipping amount', 'shipping total', 'shipping price', 'kargo', 'kargo tutari', 'teslimat ucreti'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'unit_cost', label: 'Birim Maliyet', aliases: ['unit cost', 'cost per item', 'merchant cost', 'birim maliyet', 'alis fiyati', 'urun maliyeti'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'total_cost', label: 'Toplam Maliyet', aliases: ['total cost', 'line cost', 'cogs', 'cost of goods sold', 'satir maliyeti', 'toplam maliyet'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'channel', label: 'Satış Kanalı', aliases: ['sales channel', 'channel', 'order channel', 'source', 'satis kanali', 'kanal', 'pazaryeri'], roles: ['dimension'] },
    { key: 'status', label: 'Sipariş Durumu', aliases: ['order status', 'financial status', 'payment status', 'status', 'siparis durumu', 'odeme durumu', 'durum'], roles: ['dimension'] },
    { key: 'currency', label: 'Para Birimi', aliases: ['currency', 'currency code', 'para birimi', 'doviz'], roles: ['dimension'] }
  ],
  hr: [
    { key: 'employee_id', label: 'Çalışan No', aliases: ['employee id', 'personnel id', 'worker id', 'sicil no', 'personel no', 'calisan id'], required: true, roles: ['identifier'] },
    { key: 'department', label: 'Departman', aliases: ['department', 'business unit', 'organization unit', 'departman', 'birim', 'bolum'], roles: ['dimension'] },
    { key: 'salary', label: 'Maaş/Ücret', aliases: ['salary', 'monthly income', 'wage', 'gross pay', 'net pay', 'maas', 'aylik gelir', 'brut ucret', 'net ucret'], roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'hire_date', label: 'İşe Giriş Tarihi', aliases: ['hire date', 'start date', 'date of joining', 'employment date', 'ise giris tarihi', 'baslama tarihi'], roles: ['datetime'], types: ['datetime'] },
    { key: 'tenure', label: 'Kıdem', aliases: ['tenure', 'years at company', 'service years', 'kidem', 'kidem yili', 'calisma suresi'], roles: ['metric'], types: ['numeric'] },
    { key: 'job_role', label: 'Pozisyon', aliases: ['job role', 'job title', 'position', 'occupation', 'pozisyon', 'unvan', 'gorev'], roles: ['dimension'] },
    { key: 'attrition', label: 'İşten Ayrılma Etiketi', aliases: ['attrition', 'turnover', 'left company', 'termination flag', 'isten ayrilma', 'ayrilma durumu'], roles: ['dimension'] }
  ],
  inventory: [
    { key: 'sku', label: 'SKU/Stok Kodu', aliases: ['sku', 'stock code', 'item code', 'product code', 'stok kodu', 'urun kodu', 'malzeme kodu', 'barkod'], required: true, roles: ['identifier'], signatures: ['sku_code', 'barcode_ean13'] },
    { key: 'product', label: 'Ürün', aliases: ['product', 'product name', 'item', 'item name', 'urun', 'urun adi', 'malzeme adi'], roles: ['dimension'] },
    { key: 'stock_quantity', label: 'Mevcut Stok', aliases: ['stock', 'stock quantity', 'on hand', 'inventory quantity', 'available stock', 'stok', 'stok adedi', 'mevcut stok', 'eldeki miktar'], required: true, roles: ['metric'], types: ['numeric'] },
    { key: 'safety_stock', label: 'Güvenlik Stoku', aliases: ['safety stock', 'minimum stock', 'critical level', 'guvenlik stogu', 'minimum stok', 'kritik seviye'], roles: ['metric'], types: ['numeric'] },
    { key: 'reorder_point', label: 'Yeniden Sipariş Noktası', aliases: ['reorder point', 'reorder level', 'order point', 'yeniden siparis noktasi', 'siparis noktasi'], roles: ['metric'], types: ['numeric'] },
    { key: 'warehouse', label: 'Depo', aliases: ['warehouse', 'warehouse name', 'location', 'store', 'depo', 'depo adi', 'lokasyon', 'magaza'], roles: ['dimension'] },
    { key: 'outflow', label: 'Stok Çıkışı/Satış', aliases: ['outflow', 'stock out', 'consumption', 'sales quantity', 'cikis miktari', 'stok cikisi', 'tuketim', 'satis adedi'], roles: ['metric'], types: ['numeric'] }
  ],
  operations: [
    { key: 'operation_id', label: 'Operasyon/İş Emri No', aliases: ['operation id', 'work order', 'job id', 'process id', 'operasyon no', 'is emri no', 'uretim emri'], roles: ['identifier'] },
    { key: 'date', label: 'Operasyon Tarihi', aliases: ['operation date', 'production date', 'event time', 'timestamp', 'operasyon tarihi', 'uretim tarihi', ...commonDate], roles: ['datetime'], types: ['datetime'] },
    { key: 'machine', label: 'Makine/Hat', aliases: ['machine', 'machine id', 'equipment', 'production line', 'makine', 'makine no', 'ekipman', 'uretim hatti'], roles: ['identifier', 'dimension'] },
    { key: 'shift', label: 'Vardiya', aliases: ['shift', 'shift name', 'work shift', 'vardiya', 'vardiya adi'], roles: ['dimension'] },
    { key: 'output', label: 'Üretim Çıktısı', aliases: ['output', 'production quantity', 'units produced', 'throughput', 'uretim', 'uretim miktari', 'uretilen adet'], required: true, roles: ['metric'], types: ['numeric'] },
    { key: 'downtime', label: 'Duruş Süresi', aliases: ['downtime', 'downtime minutes', 'stoppage time', 'idle time', 'delay', 'delay minutes', 'durus', 'durus suresi', 'durus dk', 'gecikme', 'gecikme suresi'], roles: ['metric'], types: ['numeric'] },
    { key: 'defect', label: 'Hatalı Ürün', aliases: ['defect', 'defect count', 'scrap', 'rejected units', 'hatali urun', 'hata adedi', 'fire', 'red miktari'], roles: ['metric'], types: ['numeric'] },
    { key: 'failure', label: 'Arıza', aliases: ['failure', 'machine failure', 'breakdown', 'fault', 'ariza', 'makine arizasi', 'hata turu'], roles: ['dimension', 'metric'] }
  ],
  customer_feedback: [
    { key: 'feedback_id', label: 'Yorum No', aliases: ['review id', 'feedback id', 'comment id', 'ticket id', 'yorum no', 'geri bildirim no', 'sikayet no'], roles: ['identifier'] },
    { key: 'feedback_text', label: 'Yorum Metni', aliases: ['review', 'review text', 'comment', 'comment text', 'customer feedback', 'feedback', 'complaint', 'message', 'yorum', 'yorum metni', 'musteri yorumu', 'geri bildirim', 'sikayet', 'mesaj'], required: true, roles: ['text'], types: ['text'], signatures: ['free_text'] },
    { key: 'rating', label: 'Puan', aliases: ['rating', 'score', 'stars', 'review score', 'csat', 'puan', 'yildiz', 'degerlendirme puani', 'memnuniyet puani'], roles: ['metric'], types: ['numeric'], signatures: ['rating_scale'] },
    { key: 'feedback_date', label: 'Yorum Tarihi', aliases: ['review date', 'feedback date', 'comment date', 'created at', 'yorum tarihi', 'geri bildirim tarihi', 'olusturma tarihi', ...commonDate], roles: ['datetime'], types: ['datetime'] },
    { key: 'customer', label: 'Müşteri', aliases: ['customer', 'customer id', 'user', 'member', 'musteri', 'musteri id', 'kullanici', 'uye'], roles: ['identifier', 'dimension'] },
    { key: 'product', label: 'Ürün/Hizmet', aliases: ['product', 'product name', 'service', 'item', 'urun', 'urun adi', 'hizmet'], roles: ['dimension'] },
    { key: 'channel', label: 'Geri Bildirim Kanalı', aliases: ['channel', 'source', 'feedback channel', 'kanal', 'kaynak', 'geri bildirim kanali'], roles: ['dimension'] }
  ],
  generic_tabular: [
    { key: 'record_id', label: 'Kayıt Kimliği', aliases: ['id', 'record id', 'row id', 'kayit no', 'kayit id'], roles: ['identifier'] },
    { key: 'date', label: 'Tarih', aliases: commonDate, roles: ['datetime'], types: ['datetime'] },
    { key: 'amount', label: 'Sayısal Değer', aliases: commonAmount, roles: ['metric'], types: ['numeric', 'currency'] },
    { key: 'category', label: 'Kategori/Boyut', aliases: ['category', 'type', 'group', 'segment', 'kategori', 'tur', 'grup'], roles: ['dimension'] },
    { key: 'text', label: 'Açıklama/Metin', aliases: ['description', 'note', 'text', 'message', 'aciklama', 'not', 'metin'], roles: ['text'], types: ['text'] }
  ]
};

const round2 = (value: number): number => Math.round(value * 100) / 100;
const bandOf = (score: number): ConfidenceBand => score >= 0.8 ? 'high' : score >= 0.55 ? 'medium' : 'low';
const tokens = (value: string): string[] => normalizeLabel(value).split(' ').filter(Boolean);
const GENERIC_TOKENS = new Set([
  'amount', 'value', 'total', 'date', 'id', 'no', 'number', 'code', 'status', 'type', 'name', 'rate',
  'tutar', 'deger', 'toplam', 'tarih', 'kod', 'kodu', 'durum', 'durumu', 'tur', 'turu', 'adi', 'oran', 'orani'
]);

function headerEvidence(header: string, aliases: string[]): { score: number; evidence: string[] } {
  const normalized = normalizeLabel(header);
  let best = 0;
  let matched = '';
  for (const rawAlias of aliases) {
    const alias = normalizeLabel(rawAlias);
    if (!alias) continue;
    const meaningfulAliasTokens = tokens(alias).filter((token) => !GENERIC_TOKENS.has(token));
    let score = 0;
    // Tam iki dilli sözlük eşleşmesi güçlü kanıttır; ancak tek başına finansal
    // alanı kabul ettirmez. Tip uyumu (+0.10) ile birlikte HIGH eşiği 0.97'ye
    // ulaşır, tip uyuşmazlığında ise aşağıdaki profil vetosu devreye girer.
    if (normalized === alias) score = 0.87;
    // Kolon başlığı daha açıklayıcı olabilir ("order id value" gibi), ancak
    // ters yönde kapsama güvenli değildir: "amount", "net amount" sözlüğünün
    // içinde geçiyor diye banka hareketi ciro sayılamaz.
    else if (meaningfulAliasTokens.length > 0 && ` ${normalized} `.includes(` ${alias} `)) score = 0.58;
    else {
      const aliasTokens = meaningfulAliasTokens;
      const headerTokens = new Set(tokens(normalized).filter((token) => !GENERIC_TOKENS.has(token)));
      const overlap = aliasTokens.filter((token) => headerTokens.has(token)).length / Math.max(aliasTokens.length, headerTokens.size, 1);
      if (overlap >= 0.5) score = 0.25 + overlap * 0.25;
    }
    if (score > best) {
      best = score;
      matched = rawAlias;
    }
  }
  return { score: best, evidence: best > 0 ? [`Başlık "${matched}" sözlüğüyle eşleşti.`] : [] };
}

function scoreCandidate(profile: DatasetProfile, column: DetailedColumnProfile, definition: FieldDefinition): SemanticColumnCandidate | null {
  const header = headerEvidence(column.name, [definition.key, ...definition.aliases]);
  let score = header.score;
  const evidence = [...header.evidence];

  const expectedTypes = definition.expectedTypes ?? definition.types ?? [];
  const expectsNumber = expectedTypes.includes('numeric') || expectedTypes.includes('currency');
  const numericLikeSamples = expectsNumber && column.sampleValues.length > 0
    && column.sampleValues.every((value) => Number.isFinite(Number(value.trim().replace(',', '.'))));
  const typeCompatible = expectedTypes.length === 0 || expectedTypes.includes(column.type) || numericLikeSamples;
  if (!typeCompatible) {
    // Finansal bir isim taşısa bile şehir/ad gibi metin kolonları para alanı
    // olamaz. Profil katmanının veto hakkı alias/ML tahmininden üstündür.
    evidence.push(`VETO: ${column.type} veri tipi beklenen ${expectedTypes.join('/')} tipleriyle uyumsuz.`);
    return header.score > 0
      ? { column: column.name, semanticType: definition.id, score: 0.05, confidenceBand: 'low', evidence }
      : null;
  }

  const normalized = normalizeLabel(column.name);
  const schema = new Set(profile.columns.map((item) => normalizeLabel(item.name)));
  const hasAny = (patterns: RegExp[]) => [...schema].some((name) => patterns.some((pattern) => pattern.test(name)));
  const invoiceContext = hasAny([/due date|vade/, /remaining|outstanding|kalan/]);
  const orderContext = (hasAny([/order|siparis/]) || hasAny([/lineitem|line item/]))
    && hasAny([/quantity|qty|adet|miktar/, /product|urun|sku|lineitem/]);
  const ledgerContext = hasAny([/^debit$|^borc$|borc tutari/]) && hasAny([/^credit$|^alacak$|alacak tutari/]);
  const shopifyContext = hasAny([/lineitem/]) && hasAny([/^email$/]) && hasAny([/created at/]);
  if (definition.id === 'ORDER_ID' && normalized === 'name' && shopifyContext
    && column.sampleValues.filter(Boolean).every((value) => /^#\d+$/.test(value.trim()))) {
    score = 0.9;
    evidence.push('Shopify şeması ve # numara değer biçimi sipariş kimliğini doğruladı.');
  }
  if (definition.id === 'CREDIT_AMOUNT' && /^(alacak|alacak tutari)$/.test(normalized) && invoiceContext && !ledgerContext) {
    score = Math.max(0, score - 0.35);
    evidence.push('Fatura/vade bağlamı nedeniyle muhasebe kredi kaydı olasılığı düşürüldü.');
  }
  if (definition.id === 'RECEIVABLE_AMOUNT' && /^(alacak|alacak tutari)$/.test(normalized) && invoiceContext && !ledgerContext) {
    score = Math.min(0.88, score + 0.08);
    evidence.push('Müşteri-vade bağlamı ticari alacak anlamını güçlendirdi.');
  }
  if (definition.id === 'RECEIVABLE_AMOUNT' && /^(alacak|alacak tutari)$/.test(normalized) && ledgerContext) {
    score = Math.max(0, score - 0.35);
    evidence.push('Borç/alacak çift kolon bağlamı nedeniyle ticari alacak olasılığı düşürüldü.');
  }
  if (ledgerContext && ((definition.id === 'DEBIT_AMOUNT' && /^(borc|borc tutari)$/.test(normalized))
    || (definition.id === 'CREDIT_AMOUNT' && /^(alacak|alacak tutari)$/.test(normalized)))) {
    score = Math.max(score, 0.88);
    evidence.push('Borç/alacak çift kolon ilişkisi genel muhasebe yönünü doğruladı.');
  }
  if (definition.id === 'OUTSTANDING_AMOUNT' && invoiceContext && /remaining|outstanding|kalan/.test(normalized)) {
    score = Math.max(score, 0.88);
    evidence.push('Fatura toplamı/vade bağlamı açık bakiyeyi doğruladı.');
  }
  if (score < 0.76 && /^(amount|total|toplam|tutar)$/.test(normalized)) {
    if (definition.id === 'INVOICE_TOTAL' && invoiceContext) {
      score = 0.76;
      evidence.push('Muhasebe bağlamında vade/kalan kolonları bulundu; tutar fatura toplamı adayıdır.');
    } else if (definition.id === 'NET_REVENUE' && orderContext) {
      score = 0.76;
      evidence.push('Sipariş bağlamında ürün/miktar kolonları bulundu; tutar net satış adayıdır.');
    }
  }
  if (definition.id === 'NET_REVENUE' && /^(amount|total|toplam|tutar)$/.test(normalized)) {
    const quantity = profile.columns.find((item) => /quantity|qty|adet|miktar/.test(normalizeLabel(item.name)));
    const unitPrice = profile.columns.find((item) => /unit price|lineitem price|birim fiyat/.test(normalizeLabel(item.name)));
    if (quantity && unitPrice) {
      const sampleCount = Math.min(column.sampleValues.length, quantity.sampleValues.length, unitPrice.sampleValues.length, 5);
      let checked = 0;
      let matched = 0;
      for (let index = 0; index < sampleCount; index += 1) {
        const total = Number(column.sampleValues[index]);
        const qty = Number(quantity.sampleValues[index]);
        const price = Number(unitPrice.sampleValues[index]);
        if (![total, qty, price].every(Number.isFinite)) continue;
        checked += 1;
        if (Math.abs(total - qty * price) <= Math.max(0.01, Math.abs(total) * 0.005)) matched += 1;
      }
      if (checked > 0 && matched / checked >= 0.8) {
        score = Math.max(score, 0.87);
        evidence.push('Çapraz kolon doğrulaması: tutar ≈ miktar × birim fiyat.');
      }
    }
  }

  if (definition.roles?.includes(column.role)) {
    score += 0.12;
    evidence.push(`Kolon rolü ${column.role} ile uyumlu.`);
  }
  if (expectedTypes.includes(column.type) || numericLikeSamples) {
    score += 0.10;
    evidence.push(numericLikeSamples && !expectedTypes.includes(column.type)
      ? 'Sabit/küçük örnekleme rağmen değerlerin tamamı sayısal biçimde.'
      : `Veri tipi ${column.type} ile uyumlu.`);
  }

  const signatures = detectColumnSignatures({
    name: column.name,
    sampleValues: column.sampleValues,
    topValues: column.topValues,
    avgTextLength: column.avgTextLength,
    uniqueCount: column.uniqueCount
  }).map((item) => item.signature);
  const matchedSignature = definition.signatures?.find((signature) => signatures.includes(signature));
  if (matchedSignature) {
    score += 0.18;
    evidence.push(`İçerik imzası ${matchedSignature} ile uyumlu.`);
  }

  // Sadece rol/tip benzerliği kolon anlamını kanıtlamaz. Başlık veya değer
  // imzası yoksa her sayısal kolonu her sayısal alana aday göstermiyoruz.
  if (score === 0 && !matchedSignature) return null;
  score = Math.min(1, round2(score));
  if (score < 0.35) return null;
  return { column: column.name, semanticType: definition.id, score, confidenceBand: bandOf(score), evidence };
}

export const SEMANTIC_CONFIDENCE_THRESHOLDS = Object.freeze({
  LOW: Number(process.env.SEMANTIC_ACCEPT_LOW ?? 0.85),
  MEDIUM: Number(process.env.SEMANTIC_ACCEPT_MEDIUM ?? 0.92),
  HIGH: Number(process.env.SEMANTIC_ACCEPT_HIGH ?? 0.97)
});

function thresholdFor(definition: FieldDefinition): number {
  return SEMANTIC_CONFIDENCE_THRESHOLDS[definition.criticality ?? 'LOW'];
}

function createInitialMatch(profile: DatasetProfile, definition: FieldDefinition): SemanticColumnMatch {
  const candidates = profile.columns
    .map((column) => scoreCandidate(profile, column, definition))
    .filter((candidate): candidate is SemanticColumnCandidate => candidate !== null)
    .sort((a, b) => b.score - a.score || a.column.localeCompare(b.column, 'tr'))
    .slice(0, 5);
  const top = candidates[0];
  const runnerUp = candidates[1];
  const margin = top ? round2(top.score - (runnerUp?.score ?? 0)) : 0;

  const threshold = thresholdFor(definition);
  if (!top || top.score < 0.35) {
    return {
      field: definition.key, semanticType: definition.id, label: definition.label,
      criticality: definition.criticality ?? 'LOW', autoAcceptThreshold: threshold, decisionStatus: 'UNKNOWN',
      required: Boolean(definition.required),
      column: null, score: top?.score ?? 0, confidenceBand: 'low', status: 'unmapped',
      source: 'deterministic', candidates, conflictReason: null,
      explanation: 'Yeterli başlık veya içerik kanıtı bulunamadı.'
    };
  }

  const closeConflict = Boolean(runnerUp && margin < 0.12);
  const ambiguous = top.score < threshold || closeConflict;
  return {
    field: definition.key, semanticType: definition.id, label: definition.label,
    criticality: definition.criticality ?? 'LOW', autoAcceptThreshold: threshold,
    decisionStatus: ambiguous ? (closeConflict ? 'CONFLICT' : 'REVIEW_REQUIRED') : 'ACCEPTED',
    required: Boolean(definition.required),
    column: ambiguous ? null : top.column, score: top.score, confidenceBand: bandOf(top.score),
    status: ambiguous ? 'ambiguous' : 'mapped', source: 'deterministic', candidates,
    conflictReason: ambiguous
      ? runnerUp && margin < 0.12
        ? `"${top.column}" ile "${runnerUp.column}" adayları birbirine çok yakın.`
        : 'Kanıt eşleştirmeyi otomatik kesinleştirmek için yeterli değil.'
      : null,
    explanation: top.evidence.join(' ')
  };
}

export function buildSemanticColumnMapping(profile: DatasetProfile, datasetType: DatasetType): SemanticColumnMapping {
  const definitions = semanticFieldsForDataset(datasetType) as SemanticFieldDefinition[];
  const fields = definitions.map((definition) => createInitialMatch(profile, definition));
  const conflicts: SemanticColumnMapping['conflicts'] = [];

  // Bir fiziksel kolon aynı anda iki farklı kanonik alan olamaz. En yüksek
  // kanıtlı eşleşme korunur; diğeri uzman incelemesine düşer.
  const claims = new Map<string, SemanticColumnMatch[]>();
  for (const field of fields.filter((item) => item.status === 'mapped' && item.column)) {
    const list = claims.get(field.column!) ?? [];
    list.push(field);
    claims.set(field.column!, list);
  }
  for (const [column, claimants] of claims) {
    if (claimants.length < 2) continue;
    claimants.sort((a, b) => b.score - a.score || Number(b.required) - Number(a.required));
    const winner = claimants[0];
    for (const loser of claimants.slice(1)) {
      loser.column = null;
      loser.status = 'ambiguous';
      loser.decisionStatus = 'CONFLICT';
      loser.confidenceBand = 'low';
      loser.conflictReason = `"${column}" kolonu "${winner.label}" alanına daha güçlü kanıtla atandı.`;
      conflicts.push({
        field: loser.field,
        competingField: winner.field,
        columns: [column],
        reason: loser.conflictReason
      });
    }
  }

  for (const field of fields) {
    if (field.status === 'ambiguous' && field.conflictReason && !conflicts.some((item) => item.field === field.field)) {
      conflicts.push({ field: field.field, columns: field.candidates.map((item) => item.column), reason: field.conflictReason });
    }
  }

  const mappedCount = fields.filter((field) => field.status === 'mapped').length;
  const required = fields.filter((field) => field.required);
  const requiredMapped = required.filter((field) => field.status === 'mapped').length;
  const coveragePct = fields.length ? round2(mappedCount / fields.length * 100) : 0;
  const requiredCoveragePct = required.length ? round2(requiredMapped / required.length * 100) : 100;
  const expertEligibleFields = fields.filter((field) => field.status === 'ambiguous').map((field) => field.field);
  const requiresExpertReview = expertEligibleFields.length > 0;
  const confidenceBand: ConfidenceBand = requiredCoveragePct === 100 && !requiresExpertReview
    ? 'high'
    : requiredCoveragePct >= 50 || mappedCount > 0 ? 'medium' : 'low';

  const columnMappings = profile.columns.map((column) => {
    const candidates = fields
      .flatMap((item) => item.candidates
        .filter((candidate) => candidate.column === column.name)
        .map((candidate) => ({ semanticType: item.semanticType ?? item.field, confidence: candidate.score, evidence: candidate.evidence })))
      .sort((a, b) => b.confidence - a.confidence);
    const accepted = fields.find((item) => item.column === column.name && item.status === 'mapped');
    const conflicted = fields.some((item) => item.candidates.some((candidate) => candidate.column === column.name) && item.decisionStatus === 'CONFLICT');
    return {
      sourceColumn: column.name,
      semanticType: accepted?.semanticType ?? null,
      confidence: accepted?.score ?? candidates[0]?.confidence ?? 0,
      status: accepted ? 'ACCEPTED' as const : conflicted ? 'CONFLICT' as const : candidates.length ? 'REVIEW_REQUIRED' as const : 'UNKNOWN' as const,
      evidence: accepted?.candidates.find((candidate) => candidate.column === column.name)?.evidence ?? candidates[0]?.evidence ?? [],
      alternatives: candidates.filter((candidate) => candidate.semanticType !== accepted?.semanticType).slice(0, 4).map(({ semanticType, confidence }) => ({ semanticType, confidence }))
    };
  });

  return {
    version: SEMANTIC_REGISTRY_VERSION,
    datasetType,
    fields,
    columnMappings,
    assignments: Object.fromEntries(fields.map((field) => [field.field, field.column])),
    conflicts,
    coveragePct,
    requiredCoveragePct,
    confidenceBand,
    requiresExpertReview,
    expertEligibleFields,
    resolvedAt: null
  };
}

export function semanticColumn(mapping: SemanticColumnMapping | null | undefined, field: string): string | null {
  const match = mapping?.fields.find((item) => item.field === field);
  return match?.status === 'mapped' ? match.column : null;
}

export function semanticColumnIndex(
  mapping: SemanticColumnMapping | null | undefined,
  field: string,
  rawHeaders: string[]
): number {
  const column = semanticColumn(mapping, field);
  return column === null ? -1 : rawHeaders.indexOf(column);
}

/**
 * Yeni semantik sözleşme ilgili alanı tanıyorsa onun kararına uyar: belirsiz
 * alan için eski motor sezgisine geri dönmek, çözüm katmanını sessizce baypas
 * ederdi. Sözleşmede alan hiç yoksa geriye uyumluluk için eski sonuç korunur.
 */
export function semanticColumnIndexOrFallback(
  mapping: SemanticColumnMapping | null | undefined,
  field: string,
  rawHeaders: string[],
  fallback: number
): number {
  const match = mapping?.fields.find((item) => item.field === field);
  if (!match) return fallback;
  if (match.status !== 'mapped' || !match.column) return -1;
  return rawHeaders.indexOf(match.column);
}
