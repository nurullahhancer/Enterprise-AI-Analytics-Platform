import { normalizeLabel } from '../ml/parser';
import type { DatasetProfile, SemanticClassification, DatasetType, ConfidenceBand } from './types';
import { detectColumnSignatures, detectDatasetSignatures, ValueSignature } from './valueSignatures';

interface SignalDefinition {
  id: string;
  description: string;
  weight: number;
  evaluate: (profile: DatasetProfile) => boolean;
}

interface CategoryDefinition {
  type: DatasetType;
  signals: SignalDefinition[];
}

/**
 * ── Kolon adı sözlüğü ──────────────────────────────────────────────────────
 *
 * NEDEN AYRI BİR SÖZLÜK: Kalıplar önce doğrudan sinyallerin içine gömülüydü ve
 * Türkçe önce, İngilizce sonradan tek tek eklendiği için **asimetrik** kaldı.
 * Ölçüldü (scripts/siniflandirici-denetimi.ts): "fatura" sözlükteydi ama
 * "invoice" değildi; "ürün" vardı ama "lineitem" yoktu. Sonuç:
 *
 *   Shopify sipariş dosyası  → satış 0.44 (eşik 0.45) → "genel tablo"
 *   QuickBooks fatura listesi → finans 0.44           → "genel tablo"
 *   Stripe ödeme dökümü      → finans 0.44           → "genel tablo"
 *
 * Yani dünyanın en tipik fatura dosyası tanınmıyor, hiçbir uzman analiz
 * çalışmıyordu. Üçünün de eşiğin bir puan altında kalması tesadüf değil:
 * üç sinyalden yalnızca biri eşleşince skor daima ~0.44 çıkıyor.
 *
 * KURAL: Her kavram BURAYA, Türkçesi ve İngilizcesi BİRLİKTE yazılır. Bir
 * kavramın yalnızca tek dilde eklenmesi, o dildeki dosyaların sessizce
 * tanınmaması demektir. `classifier.vocabulary.test.ts` bu simetriyi denetler.
 */
const SOZLUK = {
  /** Belge kimliği. Hem satış hem muhasebe dosyalarında bulunur — tek başına ayırt edici DEĞİLDİR. */
  belge: 'fatura|invoice|bill|credit note|debit note|alacak dekontu|borc dekontu|belge|document|muhasebe fisi|mahsup fisi|tahsil fisi|tediye fisi|fis|receipt|cash receipt|cash payment|dekont|irsaliye|waybill|gider pusulasi|expense voucher|serbest meslek makbuzu|professional service receipt|mustahsil makbuzu|producer receipt|e arsiv|e invoice|makbuz|voucher|voucher number|external document|remittance advice',
  /** Vergi. Muhasebe verisinin en güçlü ayırt edicisi. */
  vergi: 'kdv|hesaplanan kdv|indirilecek kdv|devreden kdv|vat|value added tax|vergi|tax|sales tax|gst|goods and services tax|matrah|vergi matrahi|ozel matrah|tax base|taxable amount|taxable value|input tax|output tax|tax amount|tax rate|tax code|tax payable|tax receivable|tevkifat|withholding|withholding tax|stopaj|otv|excise tax|damga vergisi|stamp duty',
  /** Defter/cari kavramları. */
  defter: 'cari|cari hesap|cari ekstre|account|muhasebe|accounting|mali tablo|financial statement|bilanco|balance sheet|gelir tablosu|income statement|kar zarar|profit and loss|p l statement|nakit akis tablosu|cash flow statement|statement of cash flows|defter|ledger|general ledger|gl account|ledger account|main account|nominal code|chart of accounts|hesap plani|ana hesap|alt hesap|yardimci hesap|defteri kebir|muavin|yevmiye|yevmiye maddesi|journal|journal entry|journal batch|journal line|posting|posting date|posting key|fiscal year|fiscal period|period name|accounting document|company code|legal entity|subledger|offset account|balancing account|mizan|trial balance|borc|debit|entered debit|accounted debit|alacak|credit|entered credit|accounted credit|bakiye|balance|opening balance|closing balance|running balance|accounts payable|account payable|payable|accounts receivable|account receivable|receivable|mutabakat|reconciliation|reconcile|bank statement|bank account|masraf merkezi|cost center|kar merkezi|profit center|mali boyut|financial dimension|amount in transaction currency|amount in local currency|transaction currency amount|accounting currency amount|sabit kiymet|fixed asset|amortisman|depreciation|birikmis amortisman|accumulated depreciation|faydali omur|useful life|defter degeri|book value|transaction|islem tipi',
  /** Bilanço, gelir tablosu ve nakit akışı satır/kolon başlıkları. */
  maliRapor: 'donen varliklar?|duran varliklar?|yabanci kaynaklar?|ozkaynaklar?|donem net kar(?:i|ı)?|net satislar?|satislarin maliyeti|faaliyet giderleri|brut kar|faaliyet kari|nakit ve nakit benzeri|current assets|noncurrent assets|non current assets|current liabilities|noncurrent liabilities|non current liabilities|shareholders equity|stockholders equity|retained earnings|net income|gross profit|operating profit|sales revenue|cost of goods sold|operating expenses|cash and cash equivalents|operating cash flow|investing cash flow|financing cash flow|closing cash balance',
  /**
   * Tahsilat/ödeme hareketi.
   *
   * `komisyon|fee|masraf` BİLEREK yok: bunlar bir muhasebe defterinin değil,
   * pazaryeri satış raporunun da alanlarıdır. Ölçüldü — eklendiklerinde Türk
   * pazaryeri sipariş raporu "finansal" sanılıyor, satış analizleri
   * çalışmıyordu. Gerçek muhasebe dosyasında zaten KDV/cari/borç/alacak/fatura
   * bulunur; komisyon tek başına muhasebe kanıtı değildir.
   */
  odeme: 'tahsilat|collection|tediye|odeme|payment|payout|paid amount|amount paid|payment status|cash disbursement|settlement|clearing|clearing date|clearing document|open amount|remaining amount|unapplied amount|havale|wire transfer|transfer|eft|direct debit|bank charge|iade|refund|refunded|amount refunded|refunded amount|outstanding|amount due|balance due',
  /** Satış işlemi. */
  satisIslem: 'satis|sale|sales|siparis|order|orderid|orderno|ordernumber|ordertotal|ciro|revenue|turnover|sepet|cart|basket|checkout|indirim|discount|kupon|coupon',
  /**
   * Satılan şey (satır kalemi).
   *
   * `barkod|sku|stok kodu` BİLEREK yok: barkod bir stok dosyasının da
   * alanıdır. Ölçüldü — eklendiğinde Türkçe stok/depo listesi "satış" sanılıyor
   * ve stok analizleri çalışmıyordu. Gerçek satış dosyasında zaten
   * sipariş/satış/ürün/fiyat alanları bulunur; barkod fazladan bir kanıttır,
   * belirleyici olan değil.
   */
  kalem: 'urun|urunadi|product|productname|goods|hizmet|service|kalem|lineitem|line item|item|itemname',
  /** Miktar/fiyat metrikleri. */
  miktarFiyat: 'adet|quantity|qty|miktar|amount sold|birim fiyat|unit price|unitprice|fiyat|price|tutar|amount|total|subtotal|sub total|totalprice|totalamount|ara toplam|genel toplam',
  /** Satışın boyutları: kim, nerede, hangi kanal. */
  satisBoyut: 'musteri|customer|customerid|client|alici|buyer|kategori|category|category1|category2|category3|category4|kanal|channel|magaza|store|sube|branch|mall|shoppingmall|avm|pazaryeri|marketplace|shipping|teslimat adresi',
  /**
   * İnsan kaynakları.
   *
   * Yalın "ucret" BİLEREK yok: Türkçede hem maaş hem bedel anlamına gelir.
   * Ölçüldü — "Kargo Ücreti" kolonu yüzünden kargo takip dosyası "insan
   * kaynakları" sanılıyordu. Maaş bağlamı ancak nitelenmiş biçimlerle
   * ("brüt ücret", "net ücret") güvenli. İngilizce "wage" tek anlamlı,
   * olduğu gibi kalır.
   */
  personel: 'personel|calisan|employee|staff|maas|salary|brut ucret|net ucret|saat ucreti|wage|payroll|bordro|departman|department|ise giris|hire date|isten cikis|termination|izin|leave|devamsizlik|absence|sicil|kidem|seniority',
  /** Stok/depo. */
  stok: 'stok|stock|inventory|depo|warehouse|kritik seviye|reorder|safety stock|guvenlik stogu|raf|shelf|lot|parti',
  /** Operasyon/lojistik. */
  operasyon: 'makine|machine|ekipman|equipment|ariza|failure|breakdown|bakim|maintenance|uretim|production|durus|downtime|vardiya|shift|sensor|teslim|delivery|kargo|shipment|cargo|sevkiyat|dispatch|lojistik|logistics|rota|route|sla|gonderi|parcel',
  /** Geri bildirim. */
  geriBildirim: 'yorum|comment|review|feedback|geri bildirim|sikayet|complaint|memnuniyet|satisfaction|puan|rating|yildiz|star|score|nps|csat|anket|survey',

  // ── Metrik ve boyut alt kümeleri ────────────────────────────────────────
  // Sinyaller kendi kalıplarını YAZMAZ; hepsi buradan beslenir. Aksi hâlde
  // simetri denetiminin göremediği bir arka kapı açılır.
  personelMetrik: 'maas|salary|brut ucret|net ucret|saat ucreti|wage|prim|bonus|payroll|bordro|devamsizlik|absence|mesai|overtime|kidem|seniority',
  personelBoyut: 'departman|department|unvan|title|pozisyon|position|personel id|employee id|sicil|gorev|role|kadro',
  stokMetrik: 'stok|stock|inventory|kritik seviye|reorder|safety stock|guvenlik stogu|on hand|mevcut miktar',
  stokBoyut: 'depo|warehouse|raf|shelf|lokasyon|location|sube|branch|bolge|zone',
  operasyonMetrik: 'durus|downtime|ariza sayisi|failure count|uretim miktari|output|verim|efficiency|oee|sicaklik|temperature|basinc|pressure|gecikme|delay|teslim suresi|delivery time|lead time|cevrim suresi|cycle time|sla',
  operasyonBoyut: 'makine|machine|ekipman|equipment|hat|line|vardiya|shift|teknisyen|technician|operator|kurye|courier|surucu|driver|arac|vehicle|tasiyici|carrier|sevk durumu|teslim durumu|siparis durumu|durum|status',
  puanlama: 'puan|rating|yildiz|star|score|nps|csat'
} as const;

/** Sözlük parçasını, kolon adına uygulanacak bir kalıba çevirir. */
const kalip = (...parcalar: string[]): RegExp =>
  new RegExp(`(^| )(?:${parcalar.join('|')})(?= |$)`);

/** Risk/kredi skoru bir müşteri puanı değildir. */
function isFeedbackHeader(name: string): boolean {
  return kalip(SOZLUK.geriBildirim).test(name)
    && !/(^| )(risk|fraud|anomaly|credit|kredi|dolandiricilik) score( |$)/.test(name);
}

const CATEGORY_DEFINITIONS: CategoryDefinition[] = [
  {
    type: 'financial',
    signals: [
      {
        id: 'fin_col_names',
        description: 'Finansal veya muhasebe alanları (KDV/vergi, cari/defter, tahsilat/ödeme, fatura) tespit edildi',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) =>
          kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, SOZLUK.odeme, SOZLUK.belge).test(normalizeLabel(c.name)))
      },
      {
        id: 'fin_metrics',
        description: 'Finansal tutar, KDV veya bakiye metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' &&
          kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, 'tutar|amount|total|subtotal|sub total|net|brut|gross').test(normalizeLabel(c.name)))
      },
      {
        id: 'fin_fatura_date',
        description: 'İşlem/fatura tarihi ve cari kayıt yapısı mevcut',
        weight: 2.0,
        evaluate: (p) => p.dateColumns.length > 0 && p.columns.some((c) =>
          kalip(SOZLUK.belge, SOZLUK.defter, SOZLUK.odeme, 'islem|transaction').test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'sales',
    signals: [
      {
        id: 'sales_col_names',
        description: 'Satış, sipariş, ciro veya satır kalemi (ürün/lineitem) alanları tespit edildi',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) =>
          kalip(SOZLUK.satisIslem, SOZLUK.kalem).test(normalizeLabel(c.name)))
      },
      {
        id: 'sales_metrics',
        description: 'Ciro, adet veya satış tutarı metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' &&
          kalip(SOZLUK.satisIslem, SOZLUK.miktarFiyat).test(normalizeLabel(c.name)))
      },
      {
        id: 'sales_dimensions',
        description: 'Ürün, kategori, müşteri, mağaza veya satış kanalı boyutları mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => (c.role === 'dimension' || c.role === 'identifier') &&
          kalip(SOZLUK.kalem, SOZLUK.satisBoyut).test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'hr',
    signals: [
      {
        id: 'hr_col_names',
        description: 'İnsan kaynakları ve personel alanları (maaş, departman, işe giriş) tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.personel).test(normalizeLabel(c.name)))
      },
      {
        id: 'hr_metrics',
        description: 'Personel maaş, ücret veya devamsızlık metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.personelMetrik).test(normalizeLabel(c.name)))
      },
      {
        id: 'hr_dimensions',
        description: 'Departman, unvan veya personel kimlik boyutu mevcut',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.personelBoyut).test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'inventory',
    signals: [
      {
        id: 'inv_col_names',
        description: 'Stok yönetimi ve depo alanları (stok adedi, depo, kritik seviye) tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.stok).test(normalizeLabel(c.name)))
      },
      {
        id: 'inv_metrics',
        description: 'Mevcut stok adedi veya kritik eşik metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.stokMetrik).test(normalizeLabel(c.name)))
      },
      {
        id: 'inv_dimensions',
        description: 'Depo, lokasyon veya raf bilgisi mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.stokBoyut).test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'operations',
    signals: [
      {
        id: 'ops_col_names',
        // Operasyon yalnızca üretim/bakım değildir: teslimat, kargo ve sevkiyat
        // verisi de operasyonel performans verisidir ve bu ürünün hedef
        // kitlesinde en sık görülen operasyon verisi budur.
        description: 'Operasyon alanları (makine, arıza, bakım, üretim, duruş, teslimat, kargo, sevkiyat) tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.operasyon).test(normalizeLabel(c.name)))
      },
      {
        id: 'ops_metrics',
        description: 'Duruş süresi, arıza adedi, teslim süresi veya gecikme metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.operasyonMetrik).test(normalizeLabel(c.name)))
      },
      {
        id: 'ops_dimensions',
        description: 'Makine, hat, vardiya, taşıyıcı veya sevkiyat durumu bilgisi mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.operasyonBoyut).test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'customer_feedback',
    signals: [
      {
        id: 'feedback_col_names',
        description: 'Müşteri yorumu, şikayet veya değerlendirme alanları tespit edildi',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => isFeedbackHeader(normalizeLabel(c.name)))
      },
      {
        id: 'feedback_text_role',
        description: 'Uzun metinli serbest müşteri yorumu kolonları tespit edildi',
        weight: 4.5,
        // Uzun olması yetmez: UUID, e-posta veya stok kodu gibi kimlik benzeri
        // değerler de uzundur ve bunlar yorum değildir. Bu yüzden kolonun
        // içerik imzası kimlik türündeyse metin sinyali sayılmaz.
        evaluate: (p) => p.columns.some((c) => {
          const name = normalizeLabel(c.name);
          // `JobSatisfaction`, `EnvironmentSatisfaction` gibi ölçek alanları
          // serbest metin değildir. Yalnızca gerçekten anlatı taşıyan başlıklar
          // kısa metinleri yorum rolüne yükseltebilir.
          const explicitFeedbackHeader = /(^| )(yorum|comment|review|feedback|geri bildirim|sikayet|complaint|gorus|opinion|degerlendirme|evaluation|mesaj|message)( |$)/.test(name);
          const hasFinancialSchema = p.columns.some((candidate) =>
            kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, SOZLUK.odeme, SOZLUK.belge).test(normalizeLabel(candidate.name)));
          const looksLikeText = explicitFeedbackHeader || (!hasFinancialSchema && (c.role === 'text' || (c.type === 'text' && c.avgTextLength > 30)));
          if (!looksLikeText) return false;
          if (/(^| )(item name|itemname|product name|productname|urun adi|urunadi|mal adi|maladi|name surname|namesurname|ad soyad|adsoyad|username|user name|category|kategori|brand|marka|address|adres|location name|lokasyon adi|region|bolge|city|sehir|town|ilce|district|mahalle)( |$)/.test(name)) return false;
          const columnSignatures = detectColumnSignatures({
            name: c.name,
            sampleValues: c.sampleValues ?? [],
            topValues: c.topValues,
            avgTextLength: c.avgTextLength,
            uniqueCount: c.uniqueCount
          }).map((match) => match.signature);
          return !columnSignatures.some((signature) =>
            signature === 'invoice_uuid' || signature === 'email' || signature === 'sku_code' || signature === 'iban');
        })
      },
      {
        id: 'feedback_ratings',
        description: 'Memnuniyet puanı veya yıldız değerlendirme metriği bulundu',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => {
          const name = normalizeLabel(c.name);
          return isFeedbackHeader(name) && kalip(SOZLUK.puanlama).test(name);
        })
      }
    ]
  }
];

/**
 * İçerik tabanlı kanıt: kolon **adları** değil, kolon **değerleri**.
 *
 * Bu sinyaller başlık sinyallerinin toplamına eklenmez, üstüne **bonus**
 * olarak binerler. Sebebi ölçüm bütünlüğü: aynı paydaya eklenselerdi, içerik
 * kanıtı bulunmayan dosyaların skoru sırf yeni bir sinyal tanımlandığı için
 * düşer ve daha önce doğru tanınan veri setleri "genel tablo"ya kayabilirdi.
 * Bonus, kanıt varsa yukarı çeker; yoksa hiçbir şeyi bozmaz.
 */
const CONTENT_SIGNALS: Array<{ type: DatasetType; signature: ValueSignature; weight: number }> = [
  { type: 'financial', signature: 'iban', weight: 1.0 },
  { type: 'financial', signature: 'tax_number_vkn', weight: 1.0 },
  { type: 'financial', signature: 'invoice_uuid', weight: 0.8 },
  { type: 'financial', signature: 'document_type_label', weight: 0.8 },
  { type: 'financial', signature: 'currency_amount', weight: 0.5 },

  { type: 'sales', signature: 'barcode_ean13', weight: 0.8 },
  { type: 'sales', signature: 'sku_code', weight: 0.6 },
  { type: 'sales', signature: 'currency_amount', weight: 0.5 },

  { type: 'inventory', signature: 'barcode_ean13', weight: 0.9 },
  { type: 'inventory', signature: 'sku_code', weight: 0.8 },

  { type: 'hr', signature: 'identity_number_tckn', weight: 1.2 },
  { type: 'hr', signature: 'iban', weight: 0.4 },

  { type: 'operations', signature: 'logistics_status', weight: 1.2 },

  { type: 'customer_feedback', signature: 'free_text', weight: 1.0 },
  { type: 'customer_feedback', signature: 'rating_scale', weight: 0.8 }
];

/**
 * İçerik kanıtının puana dönüşümü.
 *
 * Bilerek "eşleşen ağırlık / olası tüm ağırlıklar" oranı **kullanılmaz**: bir
 * dosyada tüm imzaların aynı anda bulunması beklenemez (bir fatura listesinde
 * hem IBAN hem barkod olması gerekmez), dolayısıyla oran yaklaşımı güçlü
 * kanıtı sistematik olarak küçültürdü. Bunun yerine her bağımsız kanıt puana
 * eklenir ve toplam bir tavanla sınırlanır — kanıtın nasıl biriktiğine daha
 * yakın bir model.
 *
 * Tavan 0.60, birincil tür eşiği 0.45: iki güçlü imza (ör. geçerli VKN +
 * IBAN) başlık hiç yardımcı olmasa bile türü tanımaya yeter; tek zayıf imza
 * (ör. yalnızca para biçimi) yetmez.
 */
const CONTENT_WEIGHT_TO_SCORE = 0.3;
const MAX_CONTENT_BONUS = 0.6;

export function classifyDataset(profile: DatasetProfile, userOverride?: DatasetType | null): SemanticClassification {
  const scores: Record<DatasetType, number> = {
    financial: 0,
    sales: 0,
    hr: 0,
    inventory: 0,
    operations: 0,
    customer_feedback: 0,
    generic_tabular: 0
  };

  const matchedSignalsMap: Record<DatasetType, string[]> = {
    financial: [],
    sales: [],
    hr: [],
    inventory: [],
    operations: [],
    customer_feedback: [],
    generic_tabular: []
  };

  for (const category of CATEGORY_DEFINITIONS) {
    let matchedWeight = 0;
    const totalWeight = category.signals.reduce((s, sig) => s + sig.weight, 0);

    for (const signal of category.signals) {
      if (signal.evaluate(profile)) {
        matchedWeight += signal.weight;
        matchedSignalsMap[category.type].push(signal.description);
      }
    }

    const normalizedScore = totalWeight > 0 ? Math.round((matchedWeight / totalWeight) * 100) / 100 : 0;
    scores[category.type] = normalizedScore;
  }

  // ── İçerik kanıtı (kolon değerleri) ─────────────────────────────────────
  const signatures = detectDatasetSignatures(profile.columns.map((column) => ({
    name: column.name,
    sampleValues: column.sampleValues ?? [],
    topValues: column.topValues,
    avgTextLength: column.avgTextLength,
    uniqueCount: column.uniqueCount
  })));

  for (const category of CATEGORY_DEFINITIONS) {
    const applicable = CONTENT_SIGNALS.filter((signal) => signal.type === category.type);
    if (applicable.length === 0) continue;
    const hasFeedbackHeader = profile.columns.some((column) => isFeedbackHeader(normalizeLabel(column.name)));
    const matchedContentWeight = applicable
      .filter((signal) => {
        if (!signatures.all.has(signal.signature)) return false;
        // 1-10 arası her sayı puan değildir. Satış adedi gibi kolonlar ancak
        // yanında gerçek serbest yorum veya açık bir puan/yorum başlığı varsa
        // müşteri geri bildirimi kanıtı oluşturur.
        if (category.type === 'customer_feedback' && signal.signature === 'rating_scale') {
          return hasFeedbackHeader || signatures.all.has('free_text');
        }
        return true;
      })
      .reduce((sum, signal) => sum + signal.weight, 0);
    if (matchedContentWeight === 0) continue;

    const bonus = Math.min(MAX_CONTENT_BONUS, Math.round(matchedContentWeight * CONTENT_WEIGHT_TO_SCORE * 100) / 100);
    scores[category.type] = Math.min(1, Math.round((scores[category.type] + bonus) * 100) / 100);

    for (const signal of applicable) {
      if (!signatures.all.has(signal.signature)) continue;
      if (category.type === 'customer_feedback' && signal.signature === 'rating_scale' && !hasFeedbackHeader && !signatures.all.has('free_text')) continue;
      const detail = signatures.descriptionBySignature[signal.signature];
      if (detail) matchedSignalsMap[category.type].push(`İçerik kanıtı: ${detail}`);
    }
  }

  const normalizedHeaders = profile.columns.map((column) => normalizeLabel(column.name));
  const normalizedSampleValues = profile.columns.flatMap((column) => [...(column.sampleValues ?? []), ...column.topValues.map((item) => item.value)]).map(normalizeLabel);
  const strongFinancialHeaders = normalizedHeaders.filter((name) =>
    kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, SOZLUK.odeme, SOZLUK.belge).test(name));
  const statementValues = normalizedSampleValues.filter((value) => kalip(SOZLUK.maliRapor).test(value));
  // Küçük mizan/gelir tablosunda sayılar benzersiz olduğundan profiler bunları
  // identifier görebilir. İki bağımsız muhasebe başlığı veya mali tablo satır
  // kavramı, role sezgisinden daha güçlü bağlamsal kanıttır.
  if (strongFinancialHeaders.length >= 2 || statementValues.length > 0) {
    scores.financial = Math.max(scores.financial, 0.75);
    matchedSignalsMap.financial.push('Çapraz kolon bağlamı: birden fazla muhasebe/mali tablo kavramı birlikte bulundu.');
  }
  const hasHrContext = normalizedHeaders.some((name) =>
    /(^| )(employee|personel|department|departman|job role|payroll|bordro)( |$)/.test(name));
  const hasNarrativeFeedback = normalizedHeaders.some((name) =>
    /(^| )(yorum|comment|review|feedback|geri bildirim|sikayet|complaint|gorus|opinion|mesaj|message)( |$)/.test(name));
  // Çalışan memnuniyeti ölçekleri geri bildirim motoruna ikincil tür olarak da
  // sızmamalı; aksi halde müşteri duygu analizi çalışan anketine uygulanır.
  if (hasHrContext && !hasNarrativeFeedback && scores.hr >= 0.6) {
    scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
  }

  // Sort categories by score descending
  const sortedCategories = CATEGORY_DEFINITIONS
    .map((cat) => ({ type: cat.type, score: scores[cat.type] }))
    .sort((a, b) => b.score - a.score);

  let topCategory = sortedCategories[0];

  // Bir ürün kartı dosyasında satış hacmi/fiyat alanları bulunabilir; bu onu
  // sipariş hareketi yapmaz. Stok politikası (stock/inventory/reorder/depo)
  // güçlü ve sipariş/fatura işlemi yoksa eşitliği envanter lehine çöz.
  const hasInventoryPolicy = normalizedHeaders.some((name) => {
    // `stok_kodu` / `stock_code` bir ürün kimliğidir; stok seviyesi veya
    // ikmal politikası değildir. Online Retail gibi satış hareketlerinde bu
    // alanın bulunması satış–finans eşitliğini yanlışlıkla bozuyordu.
    if (/^(stok kodu|stock code|sku|urun kodu|product code|item code)$/.test(name)) return false;
    return /(^| )(stok|stock|inventory|reorder|kritik seviye|safety stock|warehouse|depo)( |$)/.test(name);
  });
  const hasSalesTransaction = normalizedHeaders.some((name) =>
    /(^| )(siparis no|siparis numarasi|order id|order number|invoice|fatura|transaction id|islem no)( |$)/.test(name));
  const hasStrongInventoryPolicy = normalizedHeaders.some((name) => /(^| )(stock quantity|stok adedi|inventory quantity)( |$)/.test(name))
    && normalizedHeaders.some((name) => /(^| )(reorder|reorder level|kritik seviye|safety stock)( |$)/.test(name));
  if (hasInventoryPolicy && !hasSalesTransaction
    && scores.inventory >= (hasStrongInventoryPolicy ? 0.55 : 0.7)
    && (scores.inventory >= scores.sales || hasStrongInventoryPolicy)) {
    topCategory = { type: 'inventory', score: scores.inventory };
  }

  // Perakende hareketlerinde `invoice_no` ve `total_amount` bulunması normaldir;
  // bunlar tek başına dosyayı muhasebe defteri yapmaz. Ürün + miktar/fiyat
  // satır yapısı varken ve KDV/matrah/cari gibi güçlü muhasebe kanıtı yokken
  // finans-satış eşitliğini satış lehine çöz. Gerçek fatura/muhasebe export'ları
  // güçlü kanıt taşıdığı için bu kural onların sınıfını değiştirmez.
  const hasRetailLineItems = normalizedHeaders.some((name) => /(^| )(urun|product|item|kategori|category)( |$)/.test(name))
    && normalizedHeaders.some((name) => /(^| )(adet|quantity|qty|birim fiyat|unit price|price)( |$)/.test(name));
  const hasStrongAccountingEvidence = normalizedHeaders.some((name) =>
    /(^| )(matrah|vergi matrahi|tax base|taxable amount|taxable value|cari|cari hesap|cari ekstre|ledger|general ledger|gl account|ledger account|main account|nominal code|chart of accounts|hesap plani|journal|journal entry|journal batch|journal line|posting date|posting key|fiscal year|fiscal period|period name|accounting document|company code|subledger|defter|yevmiye|mizan|trial balance|borc|debit|entered debit|accounted debit|alacak|credit|entered credit|accounted credit|bakiye|balance|opening balance|closing balance|running balance|accounts payable|accounts receivable|payable|receivable|bank statement|masraf merkezi|cost center|kar merkezi|profit center|fixed asset|depreciation|sabit kiymet|amortisman|donen varliklar?|duran varliklar?|yabanci kaynaklar?|ozkaynaklar?|donem net kari|current assets|noncurrent assets|current liabilities|noncurrent liabilities|shareholders equity|retained earnings|net income|iban|hesap kodu|account code|belge turu|document type)( |$)/.test(name));
  if (hasRetailLineItems && !hasInventoryPolicy && !hasStrongAccountingEvidence && scores.sales >= 0.6) {
    topCategory = { type: 'sales', score: scores.sales };
  }
  if (hasStrongAccountingEvidence && scores.financial >= 0.7) {
    topCategory = { type: 'financial', score: scores.financial };
  }

  // Çalışan anketlerindeki "JobSatisfaction" gibi sayısal ölçekler müşteri
  // yorumu değildir. Güçlü personel bağlamı varken gerçek bir yorum/şikâyet
  // metni yoksa İK türü önceliklidir.
  if (hasHrContext && !hasNarrativeFeedback && scores.hr >= 0.6 && scores.hr >= scores.customer_feedback * 0.6) {
    topCategory = { type: 'hr', score: scores.hr };
  }
  let primaryType: DatasetType = 'generic_tabular';
  let matchedSignals: string[] = [];

  if (topCategory && topCategory.score >= 0.45) {
    primaryType = topCategory.type;
    matchedSignals = matchedSignalsMap[primaryType];
  } else {
    primaryType = 'generic_tabular';
    matchedSignals = ['Genel tablo yapısı algılandı, belirgin bir dikey kategori sinyali bulunamadı.'];
  }

  // Secondary categories: score >= 0.60 and >= 0.70 * topCategory.score
  const secondaryTypes: DatasetType[] = [];
  if (primaryType !== 'generic_tabular' && topCategory) {
    for (const cat of sortedCategories) {
      if (cat.type !== primaryType && cat.score >= 0.60 && cat.score >= topCategory.score * 0.70) {
        secondaryTypes.push(cat.type);
      }
    }
  }

  const primaryScore = scores[primaryType] || 0;
  let confidenceBand: ConfidenceBand = 'low';
  if (primaryType === 'generic_tabular') {
    confidenceBand = 'medium';
  } else if (primaryScore >= 0.70) {
    confidenceBand = 'high';
  } else if (primaryScore >= 0.45) {
    confidenceBand = 'medium';
  } else {
    confidenceBand = 'low';
  }

  const isOverridden = Boolean(userOverride && userOverride.trim().length > 0);
  if (isOverridden && userOverride) {
    return {
      primaryType: userOverride,
      secondaryTypes,
      scores,
      confidenceBand: 'high',
      matchedSignals: [`Kullanıcı tarafından manuel olarak '${userOverride}' seçildi.`, ...matchedSignals],
      source: 'user_override'
    };
  }

  return {
    primaryType,
    secondaryTypes,
    scores,
    confidenceBand,
    matchedSignals,
    source: 'auto'
  };
}
