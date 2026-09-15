import { headerVocabularyForm } from '../shared/headerMatch';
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
  defter: 'cari|cari hesap|cari ekstre|account|muhasebe|accounting|mali tablo|financial statement|bilanco|balance sheet|gelir tablosu|income statement|kar zarar|profit and loss|p l statement|nakit akis tablosu|cash flow statement|statement of cash flows|defter|ledger|general ledger|gl account|ledger account|main account|nominal code|chart of accounts|hesap plani|ana hesap|alt hesap|yardimci hesap|defteri kebir|muavin|yevmiye|yevmiye maddesi|journal|journal entry|journal batch|journal line|posting|posting date|booking date|value date|credit debit indicator|debit credit indicator|remittance information|end to end id|transaction amount|posting key|fiscal year|fiscal period|period name|accounting document|company code|legal entity|subledger|offset account|balancing account|mizan|trial balance|borc|debit|entered debit|accounted debit|alacak|credit|entered credit|accounted credit|bakiye|balance|opening balance|closing balance|running balance|accounts payable|account payable|payable|accounts receivable|account receivable|receivable|mutabakat|reconciliation|reconcile|bank statement|bank account|iban|masraf merkezi|cost center|kar merkezi|profit center|mali boyut|financial dimension|amount in transaction currency|amount in local currency|transaction currency amount|accounting currency amount|sabit kiymet|fixed asset|amortisman|depreciation|birikmis amortisman|accumulated depreciation|faydali omur|useful life|defter degeri|book value|transaction|islem tipi',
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
  satisIslem: 'satis|sale|sales|siparis|order|orderid|orderno|ordernumber|ordertotal|date created|line items|line item|discount total|shipping total|ciro|revenue|turnover|sepet|cart|basket|checkout|indirim|discount|kupon|coupon',
  /**
   * Satılan şey (satır kalemi).
   *
   * `barkod|sku|stok kodu` BİLEREK yok: barkod bir stok dosyasının da
   * alanıdır. Ölçüldü — eklendiğinde Türkçe stok/depo listesi "satış" sanılıyor
   * ve stok analizleri çalışmıyordu. Gerçek satış dosyasında zaten
   * sipariş/satış/ürün/fiyat alanları bulunur; barkod fazladan bir kanıttır,
   * belirleyici olan değil.
   */
  kalem: 'urun|urunadi|product|productname|hizmet adi|service name|kalem|lineitem|line item|itemname|item name',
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
  personel: 'personel|calisan|employee|staff|workforce|labor force|labour force|job|occupation|meslek|employment|employment status|person id external|business unit|manager id|fte|full time equivalent|unemployment|issizlik|istihdam|maas|salary|gross pay|net pay|earnings|kazanc|brut ucret|net ucret|saat ucreti|wage|payroll|pay period|bordro|bordro donemi|departman|department|ise giris|hire date|start date|end date|isten cikis|termination|izin|leave|leave balance|devamsizlik|absence|sicil|kidem|seniority',
  /** Stok/depo. */
  stok: 'stok|stock|inventory|envanter|ambar|physical inventory|physical reserved|available physical|depo|warehouse|kritik seviye|reorder|safety stock|guvenlik stogu|raf|shelf|gtin|sscc|batch lot|expiration date|expiry date|lot|parti',
  /** Operasyon/lojistik. */
  operasyon: 'makine|machine|ekipman|equipment|ariza|failure|breakdown|bakim|maintenance|uretim|production|durus|downtime|vardiya|shift|sensor|teslim|delivery|delivered at|promised delivery|delivery status|kargo|tracking number|carrier|package count|shipment|shipment id|cargo|sevkiyat|dispatch|dispatched at|lojistik|logistics|epcis|event type|biz step|business step|disposition|read point|biz location|business location|epc|rota|route|flight|aircraft|airline|airport|ridership|passenger|subway|metro|railway|bus|traffic|trip|journey|sefer|yolcu|ulasim|istasyon|station|sla|gonderi|parcel',
  /** Geri bildirim. */
  geriBildirim: 'yorum|comment|review|feedback|geri bildirim|sikayet|complaint|memnuniyet|satisfaction|puan|rating|yildiz|star|score|nps|csat|anket|survey',
  /**
   * Müşteri kaybı (churn) tahmini — abonelik/kontratlı hizmet ilişkisinin
   * sürüp sürmediğini gösteren şema. Yalın "musteri" veya "abonelik" tek
   * başına ayırt edici DEĞİLDİR (satış ve muhasebe verisinde de bulunur);
   * churn etiketi veya kontrat/tenure kombinasyonu gerekir.
   */
  musteriKayip: 'churn|churned|cayma|musteri kaybi|musteri kaybı|kayip|kaybedilen musteri|exited|attrition flag|tenure|subscription length|abonelik suresi|kontrat|contract|contract type|sozlesme tipi|sozlesme turu|month to month|one year|two year|payment method|odeme yontemi|internet service|phone service|churn probability|churn risk|churn label',

  // ── Metrik ve boyut alt kümeleri ────────────────────────────────────────
  // Sinyaller kendi kalıplarını YAZMAZ; hepsi buradan beslenir. Aksi hâlde
  // simetri denetiminin göremediği bir arka kapı açılır.
  personelMetrik: 'maas|salary|gross pay|net pay|brut ucret|net ucret|saat ucreti|wage|prim|bonus|payroll|bordro|devamsizlik|absence|absence days|leave balance|fte|mesai|overtime|overtime hours|kidem|seniority',
  personelBoyut: 'departman|department|business unit|division|company|employment status|manager id|person id external|unvan|title|pozisyon|position|personel id|employee id|sicil|gorev|role|kadro|job|occupation|meslek|sex|gender|cinsiyet|industry|sector|sektor',
  stokMetrik: 'stok|stock|inventory|envanter|physical inventory|physical reserved|available physical|kritik seviye|reorder|safety stock|guvenlik stogu|on hand|mevcut miktar',
  stokBoyut: 'depo|warehouse|gtin|sscc|batch lot|lot|expiration date|raf|shelf|lokasyon|location|sube|branch|bolge|zone',
  operasyonMetrik: 'durus|downtime|ariza sayisi|failure count|uretim miktari|output|quantity|package count|shipment count|verim|efficiency|oee|sicaklik|temperature|basinc|pressure|gecikme|delay|delay minutes|teslim suresi|delivery time|lead time|cevrim suresi|cycle time|sla',
  operasyonBoyut: 'makine|machine|ekipman|equipment|hat|line|vardiya|shift|teknisyen|technician|operator|kurye|courier|surucu|driver|arac|vehicle|tasiyici|carrier|tracking number|shipment id|event type|biz step|business step|disposition|read point|biz location|business location|airport|airline|aircraft|station|istasyon|route|rota|sevk durumu|teslim durumu|delivery status|siparis durumu|durum|status',
  puanlama: 'puan|rating|yildiz|star|score|nps|csat',
  musteriKayipMetrik: 'tenure|subscription length|abonelik suresi|kidem|monthly charges|monthly charge|aylik ucret|aylik tutar|total charges|total charge|toplam tutar|churn probability|churn risk|churn score',
  musteriKayipBoyut: 'contract|contract type|sozlesme tipi|sozlesme turu|month to month|payment method|odeme yontemi|internet service|phone service|churn|churned|cayma|attrition flag|exited|customer id|musteri no|musteri id',

  /**
   * SIGORTA (YAPILACAK P3).
   *
   * NEDEN GUCLU AYIRT EDICI: police/hasar dosyasi tutar, tarih ve taraf
   * tasidigi icin `financial` sozlugune de carpar (`odeme`, `defter`).
   * Asagidaki terimlerin HICBIRI bir muhasebe defterinde veya satis raporunda
   * bulunmaz — "police no", "muallak", "zeyil", "teminat bedeli", "hasarsizlik",
   * "eksper", "retesyon" yalnizca sigortada gecer.
   *
   * BILEREK DISARIDA BIRAKILANLAR:
   *   `prim`      Bordroda "prim" ikramiye demektir ve `personelMetrik` icinde
   *               zaten var; tek basina sigorta kaniti DEGILDIR. Yalnizca
   *               bilesik bicimleri ("brut prim", "yazilan prim") alindi.
   *   `hasar`     Uretimde "hasarli urun" olabilir. Yalnizca bilesikleri
   *               ("hasar no", "odenen hasar", "muallak") alindi.
   *   `komisyon`  Pazaryeri satis raporunun da alanidir.
   *   `tazminat`  Tek basina is hukuku (kidem tazminati) alanidir; bilesik
   *               bicimleri ("odenen tazminat", "tazminat tutari") alindi.
   */
  sigorta:
    'police no|policeno|police numarasi|polis no|policy no|policy number|policy id|zeyil|zeyilname|endorsement|teminat bedeli|teminat limiti|sum insured|insured amount|sigorta bedeli|muafiyet|deductible|brans|bransi|line of business|sigortali|sigorta ettiren|policyholder|policy holder|lehtar|lehdar|beneficiary|dain i murtehin|dain murtehin|loss payee|hasar no|hasarno|hasar dosya|hasar dosya no|claim no|claim number|claim id|muallak|outstanding claim|case reserve|ibnr|kazanilmamis prim|unearned premium|matematik karsilik|mathematical reserve|istira|surrender value|odenen hasar|odenen tazminat|tazminat tutari|indemnity|claim paid|paid claim|ihbar tarihi|notification date|olay tarihi|loss date|date of loss|eksper|loss adjuster|adjuster|pert|total loss|reasurans|reinsurance|retakaful|retekaful|retesyon|retention|saklama payi|konservasyon|reasuror|reinsurer|devredilen prim|ceded premium|sedan|cedant|tanzim tarihi|police baslangic|police bitis|inception date|hasarsizlik|no claim discount|bonus malus|acente no|acente kodu|agency code|agent code|tali acente|bankasurans|bancassurance|rucu|subrogation|sovtaj|salvage|aktuerya|actuarial|azmm|chain ladder|kazanilmis prim|earned premium|yazilan prim|written premium|brut prim|gross premium|net prim|net premium|prim uretimi|premium production|prim tahsilat|tahsil edilen prim|collected premium|hasar prim orani|loss ratio|birlesik oran|combined ratio|provizyon|preauthorization|anlasmali kurum|sut kodu|teminat kullanimi|katki payi|devlet katkisi|state contribution|bireysel emeklilik|emeklilik plani|fon kodu|fon dagilimi|birikim tutari|kasko|trafik sigortasi|zmss|dask|zorunlu deprem|yesil kart|zorunlu koltuk|tarsim|nakliyat|emtia sigortasi|tekne sigortasi|makine kirilmasi|elektronik cihaz|insaat all risk|montaj all risk|tamamlayici saglik|ferdi kaza|hukuksal koruma|emniyeti suistimal|kar kaybi|zorunlu mali sorumluluk|katilim sigortasi|tekaful|takaful|sbm|tramer|haymer|sagmer|hatmer|kazamer|seddk|policy annual premium|annual premium|yillik prim|total claim amount|claim amount|claim total|injury claim|property claim|vehicle claim|previously insured|policy sales channel|claims history|hasar gecmisi',
  /** Sigortaya ozgu OLCUTLER (yalnizca `metric` rolundeki kolonlarda aranir). */
  sigortaMetrik:
    'brut prim|gross premium|net prim|net premium|yazilan prim|written premium|kazanilmis prim|earned premium|kazanilmamis prim|unearned premium|prim tutari|premium amount|prim uretimi|prim tahsilat|tahsil edilen prim|collected premium|teminat bedeli|sum insured|insured amount|sigorta bedeli|muafiyet|deductible|muallak|outstanding claim|case reserve|ibnr|matematik karsilik|mathematical reserve|odenen hasar|odenen tazminat|claim paid|paid claim|tazminat tutari|indemnity amount|hasar tutari|loss amount|rucu|sovtaj|salvage|saklama payi|konservasyon|retention|devredilen prim|ceded premium|devredilen hasar|ceded claim|katki payi|devlet katkisi|birikim tutari|fon tutari|hesap degeri|istira degeri|surrender value|kar payi|teminat kullanimi|hasar prim orani|loss ratio|annual premium|policy annual premium|yillik prim|total claim amount|claim amount|claim total|injury claim|property claim|vehicle claim',
  /** Sigortaya ozgu BOYUTLAR (kirilim kolonlari). */
  sigortaBoyut:
    'brans|bransi|line of business|police no|police durumu|policy status|hasar durumu|claim status|acente|acente kodu|agency|agent|broker|bankasurans|dagitim kanali|distribution channel|kanal|eksper|adjuster|anlasmali kurum|saglik kurumu|reasuror|reinsurer|sigortali|policyholder|lehtar|dain i murtehin|risk grubu|risk group|kullanim tarzi|usage type|arac cinsi|model yili|plaka|sasi no|hasarsizlik kademesi|no claim step|pert|total loss|fon kodu|fon adi|emeklilik plani|yenileme durumu|iptal nedeni|zeyil|endorsement|fraud reported|previously insured|policy sales channel|agency type|vehicle damage|arac hasari'
} as const;

/** Sözlük parçasını, kolon adına uygulanacak bir kalıba çevirir. */
const kalip = (...parcalar: string[]): RegExp =>
  new RegExp(`(^| )(?:${parcalar.join('|')})(?= |$)`);

/** Risk/kredi skoru bir müşteri puanı değildir. */
function isFeedbackHeader(rawName: string): boolean {
  if (/^\s*_/.test(rawName)) return false;
  const name = normalizeLabel(rawName);
  if (/(^| )(risk|fraud|anomaly|credit|kredi|dolandiricilik) score( |$)/.test(name)) return false;
  if (/(^| )(yorum|comment|review|feedback|geri bildirim|sikayet|complaint|gorus|opinion|mesaj|message)( |$)/.test(name)) return true;
  // Yalın "score" spor, risk ve kalite tablolarında çok yaygındır.
  // Müşteri geri bildirimi için puanın anlamını belirten bir başlık gerekir.
  return /(^| )(memnuniyet|satisfaction|puan|rating|yildiz|stars?|nps|csat|anket|survey)( |$)/.test(name);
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
          kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, SOZLUK.odeme, SOZLUK.belge).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'fin_metrics',
        description: 'Finansal tutar, KDV veya bakiye metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' &&
          kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, 'tutar|amount|total|subtotal|sub total|net|brut|gross').test(headerVocabularyForm(c.name)))
      },
      {
        id: 'fin_fatura_date',
        description: 'İşlem/fatura tarihi ve cari kayıt yapısı mevcut',
        weight: 2.0,
        evaluate: (p) => p.dateColumns.length > 0 && p.columns.some((c) =>
          kalip(SOZLUK.belge, SOZLUK.defter, SOZLUK.odeme, 'islem|transaction').test(headerVocabularyForm(c.name)))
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
          kalip(SOZLUK.satisIslem, SOZLUK.kalem).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'sales_metrics',
        description: 'Ciro, adet veya satış tutarı metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' &&
          kalip(SOZLUK.satisIslem, SOZLUK.miktarFiyat).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'sales_dimensions',
        description: 'Ürün, kategori, müşteri, mağaza veya satış kanalı boyutları mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => (c.role === 'dimension' || c.role === 'identifier') &&
          kalip(SOZLUK.kalem, SOZLUK.satisBoyut).test(headerVocabularyForm(c.name)))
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
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.personel).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'hr_metrics',
        description: 'Personel maaş, ücret veya devamsızlık metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.personelMetrik).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'hr_dimensions',
        description: 'Departman, unvan veya personel kimlik boyutu mevcut',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.personelBoyut).test(headerVocabularyForm(c.name)))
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
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.stok).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'inv_metrics',
        description: 'Mevcut stok adedi veya kritik eşik metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.stokMetrik).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'inv_dimensions',
        description: 'Depo, lokasyon veya raf bilgisi mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.stokBoyut).test(headerVocabularyForm(c.name)))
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
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.operasyon).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'ops_metrics',
        description: 'Duruş süresi, arıza adedi, teslim süresi veya gecikme metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.operasyonMetrik).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'ops_dimensions',
        description: 'Makine, hat, vardiya, taşıyıcı veya sevkiyat durumu bilgisi mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.operasyonBoyut).test(headerVocabularyForm(c.name)))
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
        evaluate: (p) => p.columns.some((c) => isFeedbackHeader(c.name))
      },
      {
        id: 'feedback_text_role',
        description: 'Uzun metinli serbest müşteri yorumu kolonları tespit edildi',
        weight: 4.5,
        // Uzun olması yetmez: UUID, e-posta veya stok kodu gibi kimlik benzeri
        // değerler de uzundur ve bunlar yorum değildir. Bu yüzden kolonun
        // içerik imzası kimlik türündeyse metin sinyali sayılmaz.
        evaluate: (p) => p.columns.some((c) => {
          if (/^\s*_/.test(c.name)) return false;
          const name = normalizeLabel(c.name);
          // `JobSatisfaction`, `EnvironmentSatisfaction` gibi ölçek alanları
          // serbest metin değildir. Yalnızca gerçekten anlatı taşıyan başlıklar
          // kısa metinleri yorum rolüne yükseltebilir.
          const explicitFeedbackHeader = !/^\s*_/.test(c.name)
            && /(^| )(yorum|comment|review|feedback|geri bildirim|sikayet|complaint|gorus|opinion|degerlendirme|evaluation|mesaj|message)( |$)/.test(name);
          const hasFinancialSchema = p.columns.some((candidate) =>
            kalip(SOZLUK.vergi, SOZLUK.defter, SOZLUK.maliRapor, SOZLUK.odeme, SOZLUK.belge).test(normalizeLabel(candidate.name)));
          const textSamples = [...(c.sampleValues ?? []), ...c.topValues.map((item) => item.value)]
            .map((value) => value.trim()).filter(Boolean);
          const urlRatio = textSamples.length === 0 ? 0
            : textSamples.filter((value) => /^https?:\/\/\S+$/i.test(value)).length / textSamples.length;
          if (urlRatio >= 0.7) return false;
          const looksLikeText = explicitFeedbackHeader || (!hasFinancialSchema && (c.role === 'text' || (c.type === 'text' && c.avgTextLength > 30)));
          if (!looksLikeText) return false;
          if (/(^| )(item name|itemname|product name|productname|urun adi|urunadi|mal adi|maladi|name surname|namesurname|ad soyad|adsoyad|username|user name|category|kategori|brand|marka|address|adres|location name|lokasyon adi|region|bolge|city|sehir|town|ilce|district|mahalle|airport|airline|division|home team|away team|team|organization|organisation|url|uri|link|website|title|baslik|epc|sscc|gtin|tracking number|tracking code|shipment id|event id|read point|biz location|business location)( |$)/.test(name)) return false;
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
          return isFeedbackHeader(c.name) && kalip(SOZLUK.puanlama).test(name);
        })
      }
    ]
  },
  {
    type: 'churn',
    signals: [
      {
        id: 'churn_col_names',
        description: 'Müşteri kaybı (churn) etiketi veya abonelik/kontrat alanları tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.musteriKayip).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'churn_metrics',
        description: 'Abonelik süresi (tenure) veya aylık/toplam ücret metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.musteriKayipMetrik).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'churn_dimensions',
        description: 'Kontrat türü, ödeme yöntemi veya churn etiketi boyutu mevcut',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.musteriKayipBoyut).test(headerVocabularyForm(c.name)))
      }
    ]
  },
  {
    /**
     * SIGORTA (YAPILACAK P3).
     *
     * AGIRLIKLAR NEDEN YUKSEK: police/hasar dosyasi `financial` kategorisinin
     * `odeme` ve `defter` sinyallerine de carpar (tutar, tarih, taraf, odeme).
     * Sigorta terimleri ise BASKA hicbir dikeyde bulunmaz; bu yuzden dogru
     * eslesme finansal gurultuyu gecmelidir. Olculdu: 4.0/4.0/2.5 agirliklariyla
     * 21 kolonluk police+hasar dosyasi `insurance` (skor 1.00), `financial`
     * 0.44'te kaliyor.
     */
    type: 'insurance',
    signals: [
      {
        id: 'ins_col_names',
        description: 'Sigorta alanları (poliçe, zeyil, teminat, hasar, muallak) tespit edildi',
        weight: 4.0,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.sigorta).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'ins_metrics',
        description: 'Sigorta ölçütü bulundu (brüt/net prim, muallak, ödenen tazminat, teminat bedeli)',
        weight: 4.0,
        evaluate: (p) =>
          p.columns.some((c) => c.role === 'metric' && kalip(SOZLUK.sigortaMetrik).test(headerVocabularyForm(c.name)))
      },
      {
        id: 'ins_dimensions',
        description: 'Branş, acente, poliçe/hasar durumu gibi sigorta kırılımları mevcut',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => kalip(SOZLUK.sigortaBoyut).test(headerVocabularyForm(c.name)))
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
    churn: 0,
    insurance: 0,
    generic_tabular: 0
  };

  const matchedSignalsMap: Record<DatasetType, string[]> = {
    financial: [],
    sales: [],
    hr: [],
    inventory: [],
    operations: [],
    customer_feedback: [],
    churn: [],
    insurance: [],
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
    const hasFeedbackHeader = profile.columns.some((column) => isFeedbackHeader(column.name));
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

  /**
   * Basliklar KISALTMA ACILIMLARIYLA BIRLIKTE okunur.
   *
   * Cekirdek sistem ihracatlari kolon adlarini agir sekilde kisaltir
   * (POL_NO, BRUT_PRM, HSR_NO). Yalnizca `normalizeLabel` kullanildiginda
   * bunlar sozluk kaliplarina takilmiyor ve dosya `generic_tabular` olarak
   * siniflaniyordu — olculdu: 16 sigorta alanindan 0'i eslesti.
   */
  const normalizedHeaders = profile.columns.map((column) => headerVocabularyForm(column.name));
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
    /(^| )(employee|personel|department|departman|job role|payroll|bordro|reason for absence|absenteeism|absence)( |$)/.test(name));
  const absenteeismContext = normalizedHeaders.some((name) => /(^| )(reason for absence|absenteeism time in hours)( |$)/.test(name))
    && normalizedHeaders.some((name) => /(^| )(service time|month of absence|day of the week)( |$)/.test(name));
  if (absenteeismContext) {
    scores.hr = Math.max(scores.hr, 0.75);
    matchedSignalsMap.hr.push('Çapraz kolon bağlamı: devamsızlık nedeni/süresi ve çalışma dönemi alanları birlikte bulundu.');
  }
  const hasNarrativeFeedback = profile.columns.some((column) => column.role === 'text'
    && /(^| )(yorum|comment|review|feedback|geri bildirim|sikayet|complaint|gorus|opinion|mesaj|message)( |$)/.test(normalizeLabel(column.name)));
  // Çalışan memnuniyeti ölçekleri geri bildirim motoruna ikincil tür olarak da
  // sızmamalı; aksi halde müşteri duygu analizi çalışan anketine uygulanır.
  if (hasHrContext && !hasNarrativeFeedback && scores.hr >= 0.6) {
    scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
  }

  // GeoJSON zarfından açılan URL/tür listeleri uzun ve benzersiz metin
  // olabilir; bunlar müşteri cümlesi değil makine metadatasıdır.
  const geoJsonContext = normalizedHeaders.some((name) => name === 'geometry type')
    && normalizedHeaders.some((name) => /^(latitude|longitude|geometry coordinates|altitude or depth)$/.test(name));
  if (geoJsonContext && !hasNarrativeFeedback) {
    scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
  }

  // Yatay/dikey taşımacılık tabloları "airport", "flight", "ridership"
  // gibi sözcüklerle kendini belli eder. En az iki bağımsız alan istemek,
  // tek bir şehir veya rota kolonundan alan uydurulmasını engeller.
  const aviationEvidence = normalizedHeaders.filter((name) =>
    /(^| )(airport|airline|aircraft|flight|origin|destination|start lat|start lon|end lat|end lon)( |$)/.test(name));
  const transitEvidence = normalizedHeaders.filter((name) =>
    /(^| )(ridership|passenger|subway|metro|railway|bus|traffic|scheduled trips?|journeys?|sefer|yolcu|ulasim|istasyon)( |$)/.test(name));
  const transportActivityContext = transitEvidence.length >= 1 && normalizedHeaders.some((name) =>
    /(^| )(islem adedi|islem sayisi|transaction count|trip count|sefer sayisi)( |$)/.test(name));
  const trafficVolumeContext = normalizedHeaders.includes('traffic volume')
    && normalizedHeaders.some((name) => /^(date time|date|timestamp|tarih|zaman)$/.test(name));
  if (aviationEvidence.length >= 2 || transitEvidence.length >= 2 || transportActivityContext || trafficVolumeContext) {
    scores.operations = Math.max(scores.operations, 0.75);
    matchedSignalsMap.operations.push('Çapraz kolon bağlamı: birden fazla havacılık/ulaşım operasyon alanı birlikte bulundu.');
    scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
  }

  // Sipariş hacmi tek başına satış kanıtı değildir. Birden fazla öncelik/tür/
  // sektör kırılımı ve toplam sipariş birlikteyse tablo, sipariş satırlarından
  // çok operasyon ekibinin günlük iş yükü/talep planını temsil eder.
  const orderVolumeColumns = normalizedHeaders.filter((name) => /(^| )orders?( |$)/.test(name));
  const operationalOrderDemandContext = normalizedHeaders.includes('total orders')
    && orderVolumeColumns.length >= 4
    && normalizedHeaders.some((name) => /^(week of the month|day of the week|date|tarih)$/.test(name));
  if (operationalOrderDemandContext) {
    scores.operations = Math.max(scores.operations, 0.75);
    matchedSignalsMap.operations.push('Çapraz kolon bağlamı: dönem, sipariş önceliği/türü ve toplam iş yükü birlikte bulundu.');
  }

  const bikeDemandContext = (normalizedHeaders.some((name) => /^(rented bike count|rental count|bike demand|bisiklet kiralama sayisi)$/.test(name))
      && normalizedHeaders.some((name) => /^(date|tarih|hour|saat)$/.test(name)))
    || (normalizedHeaders.includes('cnt') && normalizedHeaders.includes('casual')
      && normalizedHeaders.includes('registered') && normalizedHeaders.includes('dteday'));
  if (bikeDemandContext) {
    scores.operations = Math.max(scores.operations, 0.75);
    matchedSignalsMap.operations.push('Çapraz kolon bağlamı: zaman ve açık bisiklet kiralama talebi alanları birlikte bulundu.');
  }

  const storeOpeningContext = normalizedHeaders.some((name) => /(^| )(open date|opening date|opendate|conversion date)( |$)/.test(name))
    && normalizedHeaders.some((name) => /(^| )(store|store number|storenum|store type|type store|magaza|sube)( |$)/.test(name));
  if (storeOpeningContext) {
    scores.operations = Math.max(scores.operations, 0.7);
    matchedSignalsMap.operations.push('Çapraz kolon bağlamı: mağaza ve açılış tarihi alanları operasyon olayını gösteriyor.');
  }

  const quarterlyRetailContext = normalizedHeaders.some((name) => /(^| )(retailer type|retail type|perakendeci tipi)( |$)/.test(name))
    && normalizedHeaders.filter((name) => /^q[1-4]$/.test(name)).length >= 3;
  if (quarterlyRetailContext) {
    scores.sales = Math.max(scores.sales, 0.7);
    matchedSignalsMap.sales.push('Çapraz kolon bağlamı: perakendeci türü ve çeyreklik satış alanları birlikte bulundu.');
  }

  const weeklyProductSalesContext = normalizedHeaders.some((name) => /^(product code|sku|urun kodu)$/.test(name))
    && normalizedHeaders.filter((name) => /^w\d+$/.test(name)).length >= 4;
  if (weeklyProductSalesContext) {
    scores.sales = Math.max(scores.sales, 0.75);
    matchedSignalsMap.sales.push('Çapraz kolon bağlamı: ürün kodu ve çoklu haftalık satış alanları birlikte bulundu.');
  }

  const capitalMarketContext = normalizedHeaders.some((name) => /^(symbol|ticker|stock|hisse|menkul kiymet)$/.test(name))
    && normalizedHeaders.some((name) => /(^| )(price|close|open|high|low|volume|fiyat|kapanis)( |$)/.test(name));
  const budgetContext = normalizedHeaders.some((name) => /(^| )(budget|butce)( |$)/.test(name))
    && normalizedHeaders.some((name) => /(^| )(value|amount|total|forecast|actual|deger|tutar)( |$)/.test(name));
  const contributionContext = normalizedHeaders.filter((name) =>
    /(^| )(receipts?|disbursements?|contributions?|loans?|debts?|cash|refunds?|bagis|katki|borc|nakit)( |$)/.test(name)).length >= 2;
  if (capitalMarketContext || budgetContext || contributionContext) {
    scores.financial = Math.max(scores.financial, contributionContext ? 0.75 : 0.7);
    matchedSignalsMap.financial.push('Çapraz kolon bağlamı: sermaye piyasası, bütçe veya finansman alanları birlikte bulundu.');
  }

  const hasSalesTransaction = normalizedHeaders.some((name) =>
    /(^| )(siparis no|siparis numarasi|order id|order number|amazon order id|merchant order id|invoice|fatura|transaction id|islem no)( |$)/.test(name));
  const hasSalesQuantity = normalizedHeaders.some((name) =>
    /(^| )(adet|quantity|qty|lineitem quantity|miktar)( |$)/.test(name));
  const hasExplicitSalesAmount = normalizedHeaders.some((name) =>
    /(^| )(ciro|revenue|net sales|gross sales|sales amount|line total|order total|total amount|toplam tutar|satis tutari|net satis)( |$)/.test(name));
  const hasProductContext = normalizedHeaders.some((name) =>
    /(^| )(urun|product|item|lineitem|kategori|category|sku|stock code|stok kodu|product code)( |$)/.test(name))
    || (normalizedHeaders.some((name) => name === 'description')
      && normalizedHeaders.some((name) => /^(quantity|qty|adet|miktar|unit price|birim fiyat)$/.test(name)));
  const shopifyOrderContext = normalizedHeaders.some((name) => name === 'name')
    && normalizedHeaders.some((name) => /^lineitem (name|quantity|price|sku)$/.test(name))
    && normalizedHeaders.some((name) => name === 'created at');
  const hasUnitPrice = normalizedHeaders.some((name) => /^(unit price|birim fiyat|lineitem price)$/.test(name));
  const marketplaceOrderContext = hasSalesTransaction && hasProductContext && hasSalesQuantity
    && (hasExplicitSalesAmount || hasUnitPrice || normalizedHeaders.some((name) => /(^| )(hak edis|hakedis|settlement|payout|komisyon|commission)( |$)/.test(name)));
  if (shopifyOrderContext || marketplaceOrderContext) {
    scores.sales = Math.max(scores.sales, 0.9);
    matchedSignalsMap.sales.push('Çapraz kolon bağlamı: sipariş kimliği, ürün, miktar ve e-ticaret tutarları birlikte bulundu.');
  }

  // Ürün adı/SKU/liste fiyatı içeren bir katalog, işlem veya satılan miktar
  // kanıtı yoksa satış hareketi değildir. Fiyat listesini ciro sanmıyoruz.
  const productCatalogOnly = hasProductContext && !hasSalesTransaction && !hasSalesQuantity && !hasExplicitSalesAmount
    && !weeklyProductSalesContext;
  if (productCatalogOnly) {
    scores.sales = Math.min(scores.sales, 0.44);
    matchedSignalsMap.sales = matchedSignalsMap.sales.filter((signal) => !/Satış|Ciro/.test(signal));
  }

  // Desteklenmeyen ama sık görülen deney/riske yönelik tabloları, tek bir
  // `balance`, `failure`, `comment` veya demografi alanından mevcut dikeylere
  // zorlamıyoruz. Bu bağlamların her biri birden fazla bağımsız şema kanıtı
  // ister ve güvenli genel tablo geri dönüşünü seçer.
  const marketingCampaignContext = normalizedHeaders.includes('campaign')
    && normalizedHeaders.includes('contact') && normalizedHeaders.includes('poutcome');
  const customerChurnContext = normalizedHeaders.includes('churn')
    && normalizedHeaders.some((name) => /^(subscription length|customer value|frequency of use)$/.test(name));
  const socialEngagementMetricsContext = ['comment', 'like', 'share'].every((name) => normalizedHeaders.includes(name))
    && profile.columns.filter((column) => ['comment', 'like', 'share'].includes(normalizeLabel(column.name)))
      .every((column) => column.type === 'numeric' || column.type === 'currency');
  const propertyValuationContext = normalizedHeaders.some((name) => name.includes('house price of unit area'))
    && normalizedHeaders.includes('x5 latitude') && normalizedHeaders.includes('x6 longitude');
  const couponExperimentContext = normalizedHeaders.includes('coupon')
    && normalizedHeaders.includes('destination') && normalizedHeaders.includes('to coupon geq15min');
  const ecommerceIntentContext = normalizedHeaders.includes('administrative')
    && normalizedHeaders.includes('product related')
    && profile.columns.some((column) => normalizeLabel(column.name) === 'revenue'
      && column.type !== 'numeric' && column.type !== 'currency');
  if (marketingCampaignContext) {
    scores.financial = Math.min(scores.financial, 0.44);
    scores.hr = Math.min(scores.hr, 0.44);
  }
  if (customerChurnContext) {
    // Churn etiketi + abonelik/kullanım metriği birlikteyse artık kendi
    // dikeyi var; diğer sınıflara zayıf tek sinyalle sızmasını engellemeye
    // devam ediyoruz ama artık "genel tablo"ya değil "churn"e düşürüyoruz.
    scores.operations = Math.min(scores.operations, 0.44);
    scores.financial = Math.min(scores.financial, 0.44);
    scores.sales = Math.min(scores.sales, 0.44);
    scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
    scores.churn = Math.max(scores.churn, 0.75);
    matchedSignalsMap.churn.push('Çapraz kolon bağlamı: churn etiketi ve abonelik/kullanım metriği birlikte bulundu.');
  }
  if (socialEngagementMetricsContext) scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
  if (propertyValuationContext) {
    scores.operations = Math.min(scores.operations, 0.44);
    scores.sales = Math.min(scores.sales, 0.44);
    scores.financial = Math.min(scores.financial, 0.44);
  }
  if (couponExperimentContext) {
    scores.hr = Math.min(scores.hr, 0.44);
    scores.operations = Math.min(scores.operations, 0.44);
    scores.sales = Math.min(scores.sales, 0.44);
    scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);
  }
  if (ecommerceIntentContext) scores.sales = Math.min(scores.sales, 0.44);

  // Yevmiye/defter baglami musteri geri bildirimi DEGILDIR. `description`
  // kolonu serbest metin imzasi tasidigi icin defter dosyalari
  // `customer_feedback`e siziyordu (UK yevmiye ornegi: feedback 0.50 ile
  // birinci, oysa dosyada yorum/puan basligi yok). En az iki defter terimi
  // (`entry number`, `posted`, ...) ve hicbir geri bildirim basligi yoksa
  // geri bildirim skoru tavanlanir; dosya `generic_tabular`a duser.
  const journalLedgerContext =
    normalizedHeaders.filter((name) =>
      /^(entry number|entry date|posted|source module|journal entry|is adjusting|is reversal|ledger|yevmiye)$/.test(name)
    ).length >= 2 &&
    !profile.columns.some((column) => isFeedbackHeader(column.name));
  if (journalLedgerContext) scores.customer_feedback = Math.min(scores.customer_feedback, 0.44);

  // Adult/Census gibi nüfus örnekleri kişi düzeyinde meslek ve cinsiyet taşır,
  // fakat çalışan ana verisi, bordro veya kurum içi İK olayı değildir. Bu dar
  // şema imzası, demografik araştırmayı İK analizi olarak sunmayı engeller.
  const populationCensusContext = normalizedHeaders.includes('fnlwgt')
    && normalizedHeaders.includes('workclass')
    && normalizedHeaders.includes('native country')
    && normalizedHeaders.includes('education num')
    && normalizedHeaders.includes('income');
  if (populationCensusContext) scores.hr = Math.min(scores.hr, 0.44);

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
    // `envanter` ve `ambar` Turkce karsiliklardir; Logo raporlari `depo`
    // yerine `Ambar`, `stok` yerine `Envanter` yazar (olculdu 2026-09-13).
    return /(^| )(stok|stock|inventory|envanter|ambar|reorder|kritik seviye|safety stock|warehouse|depo)( |$)/.test(name);
  });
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
  const hasRetailLineItems = hasProductContext
    && normalizedHeaders.some((name) => /(^| )(adet|quantity|qty|lineitem quantity|birim fiyat|unit price|lineitem price|price)( |$)/.test(name));
  const accountingEvidence = normalizedHeaders.filter((name) =>
    /(^| )(matrah|vergi matrahi|tax base|taxable amount|taxable value|cari|cari hesap|cari ekstre|ledger|general ledger|gl account|ledger account|main account|nominal code|chart of accounts|hesap plani|journal|journal entry|journal batch|journal line|posting date|posting key|fiscal year|fiscal period|period name|accounting document|company code|subledger|defter|yevmiye|mizan|trial balance|borc|debit|entered debit|accounted debit|alacak|credit|entered credit|accounted credit|bakiye|balance|opening balance|closing balance|running balance|accounts payable|accounts receivable|payable|receivable|bank statement|masraf merkezi|cost center|kar merkezi|profit center|fixed asset|depreciation|sabit kiymet|amortisman|donen varliklar?|duran varliklar?|yabanci kaynaklar?|ozkaynaklar?|donem net kari|current assets|noncurrent assets|current liabilities|noncurrent liabilities|shareholders equity|retained earnings|net income|iban|hesap kodu|account code|belge turu|document type)( |$)/.test(name));
  const hasUnambiguousAccountingEvidence = accountingEvidence.some((name) =>
    /(^| )(matrah|tax base|taxable amount|taxable value|ledger|general ledger|gl account|ledger account|chart of accounts|journal|journal entry|accounting document|subledger|defter|yevmiye|mizan|trial balance|accounts payable|accounts receivable|bank statement|account code|hesap kodu)( |$)/.test(name));
  // Tek bir `balance` pazarlama/CRM dosyalarında hesap bakiyesi anlamına da
  // gelebilir. Finans sınıfını ancak iki bağımsız muhasebe kavramı veya
  // doğrudan defter/mizan kanıtı zorlayabilir.
  const hasStrongAccountingEvidence = hasUnambiguousAccountingEvidence || accountingEvidence.length >= 2;
  if (hasRetailLineItems && !hasInventoryPolicy && !hasStrongAccountingEvidence && scores.sales >= 0.55) {
    topCategory = { type: 'sales', score: scores.sales };
  }
  if (hasStrongAccountingEvidence && scores.financial >= 0.7) {
    topCategory = { type: 'financial', score: scores.financial };
  }

  /**
   * SIGORTA, FINANS ESITLIGINI KAZANIR — ama yalnizca MUNHASIR kanit varsa.
   *
   * OLCULDU (2026-09-04, `data/neova_sigorta_hazine_nakit_akisi.csv`):
   * bir sigorta sirketinin hazine nakit akisi dosyasi hem `financial` hem
   * `insurance` icin 1.00 skor uretti. Esitligi kategori sirasi cozuyordu ve
   * `financial` kazaniyordu.
   *
   * NEDEN BU YANLIS: dosyada `Muallak_Hasar_Karsiligi_TL` var. Muallak
   * odenmemis bir BORC degil, kesinlesmemis bir yukumluluk TAHMINIDIR. Finans
   * motoruna baglandiginda "acik bakiye" gibi islenir ve nakit akisi ile
   * bilanco raporlari SESSIZCE yanlis cikar. Yanlis sinifin maliyeti burada
   * simetrik degildir: sigorta secilirse en fazla genel muhasebe ozeti
   * kaybedilir; finans secilirse YANLIS SAYI uretilir.
   *
   * KURAL DAR TUTULDU: yalnizca bir muhasebe defterinde ASLA bulunmayacak
   * terimler sayilir. `prim` (bordro ikramiyesi), `komisyon` (pazaryeri) ve
   * sade `hasar` (uretim firesi) BILEREK disaridadir — bunlar tek baslarina
   * sigorta kaniti degildir ve baska dikeyleri yanlis siniflandirirlardi.
   */
  const insuranceExclusiveEvidence = normalizedHeaders.filter((name) =>
    /(^| )(muallak|police no|policeno|policy no|policy number|zeyil|zeyilname|endorsement no|teminat bedeli|teminat limiti|sum insured|hasar no|hasarno|hasar dosya|claim no|claim number|brut prim|yazilan prim|kazanilmis prim|gross premium|written premium|earned premium|hasarsizlik|no claim discount|bonus malus|eksper|loss adjuster|reasurans|reinsurance|retakaful|sigortali|sigorta ettiren|policyholder|odenen tazminat|odenen hasar|claim paid|sovtaj|rucu|subrogation|previously insured|policy sales channel|annual premium|policy annual premium|total claim amount)( |$)/.test(name)
  );
  /**
   * KAPSAM `sales` ICIN DE GECERLI (2026-09-04).
   *
   * Ayni asimetri satista da var. Olculdu: seyahat sigortasi uretim dosyasi
   * (`Agency, Agency Type, Distribution Channel, Claim, Net Sales, Commision`)
   * `sales` 1.00 / `insurance` 0.62 uretiyordu; saglik capraz satis dosyasi
   * (`Previously_Insured, Annual_Premium, Policy_Sales_Channel`) `sales` 0.75 /
   * `insurance` 0.62. Ikisinde de satis sozlugunu tetikleyen sey sigortanin
   * KENDI terimiydi: "Policy **Sales Channel**" ve "**Net Sales**".
   *
   * Maliyet yine simetrik degil: `Net Sales` bu dosyada NET PRIMDIR. Satis
   * secilirse perakende cirosu gibi islenir ve ciro raporu sessizce yanlis
   * cikar; sigorta secilirse en fazla genel satis ozeti kaybedilir.
   */
  const insuranceBeatsFinancialOrSales =
    scores.insurance >= 0.45 &&
    scores.insurance >= scores.financial &&
    scores.insurance >= scores.sales * 0.8;
  if (insuranceExclusiveEvidence.length > 0 && insuranceBeatsFinancialOrSales) {
    topCategory = { type: 'insurance', score: scores.insurance };
  }

  /**
   * DESTEKLEYICI KANIT: tek basina ayirt edici OLMAYAN, birlikte olan terimler.
   *
   * `claim`, `agency type`, `distribution channel`, `deductible` — her biri tek
   * basina baska dikeylerde bulunur (pazarlama ajansi, perakende kanali, saglik
   * katilim payi). UCU BIR ARADA yalnizca bir sigorta dagitim dosyasinda olur.
   * Bu yuzden EN AZ UC farkli terim aranir; iki terim yetmez.
   */
  const insuranceCorroboratingEvidence = new Set(
    normalizedHeaders.flatMap((name) => {
      const m = name.match(
        /(^| )(claim|agency type|agency|distribution channel|deductible|muafiyet|insured|premium|prim|policy|police)( |$)/
      );
      return m ? [m[2]] : [];
    })
  );
  if (insuranceCorroboratingEvidence.size >= 3 && insuranceBeatsFinancialOrSales) {
    topCategory = { type: 'insurance', score: scores.insurance };
  }

  /**
   * UC DESTEKLEYICI KANIT + SATIS SOZLUGU CATISMASI.
   *
   * `claim` + `agency/agency type` + `distribution channel` uclusu yalnizca bir
   * sigorta dagitim dosyasinda bir arada bulunur; ama "Policy Sales Channel"
   * ve "Net Sales" gibi terimler satis sozlugunu de atesledigi icin satis skoru
   * 1.00'e cikip normal esigi (`satis × 0.8`) kapatiyordu (seyahat sigortasi
   * uretim dosyasi: satis 1.00 / sigorta 0.62). Carpisan terimler sigortanin
   * KENDI terimleri oldugundan, uc bagimsiz kanit varken satis baraji 0.6'ya
   * gevsetilir. Iki veya daha az kanitta normal baraj gecerlidir.
   */
  /**
   * CEKIRDEK TOKEN SARTI (2026-09-05).
   *
   * Yalnizca "3 farkli token" saymak yetmiyordu: `agency` + `agency type` +
   * `channel` uclusu bir REKLAM AJANSI dosyasinda da bulunur. Ayirt edici
   * olan `claim`/`policy`/`premium` ailesidir — bir pazarlama dosyasinda
   * HASAR YOKTUR. Bu yuzden destekleyici kanit, en az bir cekirdek terim
   * icermedikce sigorta lehine karar veremez.
   *
   * Cekirdek terim varken kategori skoru sarti GEVSETILIR: `claim` +
   * `agency type` + `distribution channel` tasiyan seyahat sigortasi uretim
   * dosyasinda sigorta skoru 0.24'te kalir (terimlerin cogu 4.0 agirlikli
   * kolon-adi sozlugunde degil, 2.5 agirlikli boyut sozlugundedir) ama dosya
   * tartismasiz sigortadir.
   */
  const cekirdekSigortaTerimi = ['claim', 'policy', 'police', 'premium', 'prim', 'insured', 'deductible', 'muafiyet']
    .some((t) => insuranceCorroboratingEvidence.has(t));
  /**
   * KATEGORI SKORU KARSILASTIRMASI YAPILMAZ.
   *
   * Cekirdek terim + 3 bagimsiz dagitim terimi nitel olarak guclu kanittir ve
   * bu dosyalarda kategori skoru YANILTICIDIR: terimlerin cogu 4.0 agirlikli
   * kolon-adi sozlugunde degil 2.5 agirlikli boyut sozlugunde oldugu icin
   * sigorta 0.24'te kalir; oysa satis skorunu 1.00'e cikaran "Net Sales" ve
   * "Policy Sales Channel" SIGORTANIN KENDI terimleridir. Olculdu: seyahat
   * sigortasi uretim dosyasi sigorta 0.24 / satis 1.00 / finans 0.44.
   */
  const insuranceCorroboratedAgainstSales =
    insuranceCorroboratingEvidence.size >= 3 && cekirdekSigortaTerimi;
  if (insuranceCorroboratedAgainstSales && !(topCategory && topCategory.type === 'insurance')) {
    topCategory = { type: 'insurance', score: Math.max(scores.insurance, 0.6) };
  }

  /**
   * SAGLIK SIGORTASI FIYATLAMA DOSYASI (bmi + smoker + charges).
   *
   * Bu ucludeki hicbir kolon tek basina sigorta kaniti degildir ve dosyada
   * "policy"/"claim" gecmez — bu yuzden skor 0.00 kalir. Ama vucut kitle
   * indeksi + sigara kullanimi + tutar UCLUSU yalnizca bir saglik sigortasi
   * risk/fiyatlama dosyasinda bir arada bulunur; `charges` orada PRIMDIR.
   *
   * Kategori skoruna DOKUNULMADI: sigortaya 4. sinyal eklemek toplam agirligi
   * 10.5'ten 14.5'e cikarir ve iki sinyal yakalayan MEVCUT dosyalari 0.62'den
   * 0.45'e dusururdu (bkz. yukaridaki "yeni sinyal eklemek eski dosyalarin
   * skorunu dusurmemeli" kurali). Bu yuzden yalnizca secim asamasinda calisir.
   */
  const saglikFiyatlamaUclusu =
    normalizedHeaders.some((n) => /(^| )(bmi|vucut kitle indeksi|body mass index)( |$)/.test(n)) &&
    normalizedHeaders.some((n) => /(^| )(smoker|sigara|tobacco)( |$)/.test(n)) &&
    normalizedHeaders.some((n) => /(^| )(charges|charge|premium|prim)( |$)/.test(n));
  // `topCategory` her zaman bir nesnedir (en yuksek skorlu kategori, skoru 0
  // olsa bile); `!topCategory` hicbir zaman dogru olmazdi ve bu kural olu kod
  // olarak HIC ateslenmiyordu — bmi/smoker/charges uclusu hep `generic_tabular`
  // kaliyordu. Dogru kosul: henuz GUVENLI bir karar verilmemis olmasi.
  if (saglikFiyatlamaUclusu && scores.insurance <= 0.45 && (!topCategory || topCategory.score < 0.45)) {
    topCategory = { type: 'insurance', score: 0.6 };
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
