import { normalizeLabel } from '../ml/parser';
import { scoreHeaderEvidence } from '../shared/headerMatch';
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
  /** Kisisel/ozel nitelikli veri sinifi; esleme sonucuna tasinir. */
  sensitivity?: 'none' | 'pii' | 'sensitive';
  required?: boolean;
  /** Kayit defterinden gelir: "su alanlardan biri eslestiyse zorunlu degil". */
  requiredUnlessAny?: string[];
  roles?: DetailedColumnProfile['role'][];
  types?: DetailedColumnProfile['type'][];
  expectedTypes?: DetailedColumnProfile['type'][];
  signatures?: ValueSignature[];
}

/**
 * Tüm semantik alan tanımları TEK KAYNAK olarak `semanticRegistry.ts`
 * üzerinden yönetilir; bu dosyada ayrı bir alias listesi tutulmaz. Eski
 * `DEFINITIONS` sabiti, iki katmanın aynı kolon hakkında farklı karar
 * vermesine yol açtığı için kaldırıldı.
 */
const round2 = (value: number): number => Math.round(value * 100) / 100;
const bandOf = (score: number): ConfidenceBand => score >= 0.8 ? 'high' : score >= 0.55 ? 'medium' : 'low';

/**
 * FATURA TUTAR ÜÇGENİ — `matrah + KDV = belge toplamı`.
 *
 * NEDEN GEREKLİ: `net_tutar` başlığı Türkçe muhasebede İKİ ZIT anlama gelir ve
 * hangisi olduğu BAŞLIKTAN ANLAŞILAMAZ:
 *   - bu ürünün kanonik biçiminde: matrah=1000,   KDV=200, net_tutar=1200  → BRÜT
 *   - gerçek ERP ihracatlarında:   Net_Tutar=1000, KDV=200, Brut_Tutar=1200 → MATRAH
 * Ayırt eden kanıt başlıkta değil DEĞERLERDE: bir kolon "başka bir kolon + KDV"
 * ediyorsa o kolon belge toplamıdır, matrah olamaz.
 *
 * ÖLÇÜLDÜ — bu kontrol yokken kanonik dosyada `net_amount` adayları
 * net_tutar (1.00) ve matrah (0.97) arasında 0.03 farkla kalıyor; marj 0.12
 * eşiğinin altında olduğu için alan `ambiguous` işaretlenip BOŞ bırakılıyor ve
 * finansal motor `totalRevenue: 0`, `documentTypeCertainty: 'unknown'` dönüyordu.
 *
 * ÖLÇÜLÜP REDDEDİLEN İKİ ALTERNATİF:
 *  1. Sözlükte `net tutar` takma adını INVOICE_TOTAL'a taşımak — 4 kabul testini
 *     düzeltti, gerçek ihracat testini (`semanticMapper.test.ts`) kırdı. Başlık
 *     iki dosyada zıt anlamda olduğu için hiçbir sözlük ataması ikisini birden
 *     doğru yapamaz.
 *  2. Kanonik biçimden `net_tutar` kolonunu kaldırmak — hedef testi HİÇ
 *     düzeltmedi (o fixture kolonu kendi taşıyor, kanonik yazıcıdan gelmiyor)
 *     ve biçime bağlı 8 testi kırdı.
 * Marj eşiğini (0.12) büyütmek denenmedi: tezgâhın sayacını sabit oynatarak
 * iyileştirmek, bu depoda açıkça yasak olan şeydir.
 */
function taxAmountColumn(profile: DatasetProfile): DetailedColumnProfile | undefined {
  // Yalnizca KDV TUTARI; `kdv_orani` (oran) bilerek disarida birakildi.
  // Duz `KDV` basligi de kabul edilir: Logo, Parasut ve Bizim Hesap
  // ihracatlarinda kolon adi sadece "KDV"dir ve eski kalip (tutari/amount
  // soneki ZORUNLU) bunlari tanimiyordu. Sonuc: o dosyalarda aritmetik veto
  // hic ateslenmiyor, `matrah` ile `net_tutar` belirsiz kalip bos biraliyordu.
  // `kdv orani` BILEREK disarida: oran tutar degildir.
  return profile.columns.find((item) => {
    const label = normalizeLabel(item.name);
    if (/(orani?|rate|%)/.test(label)) return false;
    return /^(kdv|vergi|tax|vat)([ _]?(tutari|tutar|amount|total))?$/.test(label);
  });
}

function numericSample(value: string | undefined): number {
  return value === undefined ? Number.NaN : Number(value.trim().replace(',', '.'));
}

/**
 * Kolon "baska bir kolon + KDV" ediyorsa, kaç satırda doğrulandığını döndürür.
 * Sifir bulundugunda iddia edilecek bir sey yoktur.
 */
function invoiceTotalConfirmations(profile: DatasetProfile, column: DetailedColumnProfile): number {
  const tax = taxAmountColumn(profile);
  if (!tax || tax.name === column.name) return 0;
  let best = 0;
  for (const base of profile.columns) {
    if (base.name === column.name || base.name === tax.name) continue;
    const limit = Math.min(column.sampleValues.length, base.sampleValues.length, tax.sampleValues.length, 5);
    let checked = 0;
    let matched = 0;
    for (let index = 0; index < limit; index += 1) {
      const total = numericSample(column.sampleValues[index]);
      const subtotal = numericSample(base.sampleValues[index]);
      const taxValue = numericSample(tax.sampleValues[index]);
      if (![total, subtotal, taxValue].every(Number.isFinite)) continue;
      // KDV sifirsa matrah zaten toplama esittir; o satir hangi kolonun toplam
      // oldugunu AYIRT ETMEZ, kanit sayilamaz.
      if (taxValue === 0) continue;
      checked += 1;
      if (Math.abs(total - (subtotal + taxValue)) <= Math.max(0.01, Math.abs(total) * 0.005)) matched += 1;
    }
    if (checked > 0 && matched / checked >= 0.8) best = Math.max(best, checked);
  }
  return best;
}

function scoreCandidate(profile: DatasetProfile, column: DetailedColumnProfile, definition: FieldDefinition): SemanticColumnCandidate | null {
  const header = scoreHeaderEvidence(column.name, [definition.key, ...definition.aliases]);
  let score = header.score;
  const evidence = [...header.evidence];
  const normalized = normalizeLabel(column.name);
  /**
   * VERGI NUMARASI ILE VERGI TUTARI FARKLI SEYLERDIR.
   *
   * `tax_number` alan anahtari, bulanik baslik eslesmesinde `TaxTotal` (0.62),
   * `TaxAmount` ve `TaxType` ile eslesiyordu. Skorlar kabul barajinin altinda
   * kaldigi icin alan zaten bos kaliyordu — ama uc aday CAKISMA olarak
   * raporlaniyor ve kullaniciya cozmesi gereken bir sorun varmis gibi
   * gorunuyordu. Gercek bir Xero ihracatinda bu tam olarak boyle oldu.
   *
   * Kural bir esik degil, bir anlam ayrimi: tutar, toplam veya tip bildiren
   * bir baslik kimlik numarasi tasimaz.
   */
  if (definition.id === 'TAX_NUMBER' && /(amount|total|tutar|toplam|type|tipi?|orani?|rate)/.test(normalized)) {
    evidence.push('VETO: tutar/toplam/tip bildiren bir başlık vergi kimlik numarası değildir.');
    return header.score > 0
      ? { column: column.name, semanticType: definition.id, score: 0.05, confidenceBand: 'low', evidence }
      : null;
  }

  const schema = new Set(profile.columns.map((item) => normalizeLabel(item.name)));
  if (definition.id === 'GROSS_PREMIUM' && /^(charges?|net sales|net premium|net prim|net written premium|net yazilan prim|earned premium|kazanilmis prim|net earned premium)$/.test(normalized)) return null;
  /**
   * TOPLAM vs BILESEN — toplam alanlarinda toplam kolon kazanir.
   *
   * `claim_paid` bir TOPLAM alanidir (Σ odenen tazminat). `injury_claim` ve
   * `vehicle_claim` bilesen, `total_claim_amount` toplamin ta kendisidir.
   * Baslik kaniti esitken (ikisi de tam takma ad eslesmesi) alan `ambiguous`
   * kaliyor ve hasar toplami uretilemiyordu. Bilesen kolonlar kirilimlarda
   * kullanilmaya devam eder; yalnizca TOPLAM alana adayliklari zayiflatilir.
   */
  const SUM_FIELD_IDS = new Set(['CLAIM_PAID', 'GROSS_PREMIUM', 'OUTSTANDING_RESERVE', 'NET_PREMIUM', 'EARNED_PREMIUM']);
  if ((SUM_FIELD_IDS.has(definition.id ?? ''))
    && /^(injury|property|vehicle)[ _]claim$/.test(normalized)
    && [...schema].some((name) => /total[ _]claim[ _]amount|claim[ _]total/.test(name))) {
    // 0.25: tepe aday 1.00 tavaninda oldugu icin daha kucuk bir indirim
    // 0.12'lik marji acamaz — olculdu: 0.15 indirim marji 0.06'da
    // birakip alani `ambiguous` tutuyordu.
    score = Math.max(0, score - 0.25);
    evidence.push('Toplam hasar kolonu varken bileşen kolon toplam alan adayı olarak zayıflatıldı.');
  }
  /**
   * LOGO: "Fis No" BAGLAMA GORE BELGE NO YA DA YEVMIYE FIS NO'DUR.
   *
   * Logo'da ikisi farkli seydir ve ayni etiketi kullanirlar:
   *   - Fatura listesi raporunda `Fis No` FATURANIN belge numarasidir.
   *   - Muhasebe fisi/yevmiye dokumunde `Fis No` yevmiye madde numarasidir
   *     (borc/alacak satirlarini gruplar; fis bazli denklik denetimi buna dayanir).
   *
   * Etiketi HER IKI alanin sozlugune koymak skorlari beraber getiriyor ve
   * eslestirici (dogru olarak) tahmin etmeyi reddedip IKISINI DE bos
   * birakiyordu. Olculdu (2026-09-08): `Belge No + Fis No` tasiyan bir dosyada
   * hicbir alan eslesmiyordu.
   *
   * Cozum Xero demetiyle ayni desendir: dosyanin FATURA sekli oldugu baslik
   * demetiyle dogrulanirsa `Fis No` belge numarasi sayilir. Yevmiye seklinde
   * (hesap kodu + borc/alacak) sozluk zaten yevmiyeye yonlendirir.
   */
  const logoFaturaContext = ['fis no', 'cari unvan', 'matrah', 'kdv'].every((name) => schema.has(name));
  if (logoFaturaContext && normalized === 'fis no' && definition.id === 'INVOICE_ID') {
    score = Math.max(score, 0.97);
    evidence.push('Logo fatura listesi başlık demeti "Fiş No" kolonunu belge numarası olarak doğruladı.');
  }

  /**
   * BELGE TURU ile BELGE TURU KODU AYNI DOSYADA BULUNABILIR ve Logo aktarim
   * sablonlarinda yan yana dururlar. Ikisinin sozlugu de `document_type`
   * altindayken tek alan tek kolon baglayabildigi icin biri sessizce
   * dusuyordu; ayrim artik `fis_turu_kodu` alaniyla yapiliyor.
   *
   * BURAYA BAGLAM KURALI YAZILMADI. Once iki yonlu bir kural yazildi, sonra
   * OLCULDU (2026-09-08): `turu`/`tipi` x `fis|belge|fatura|evrak` capraziyla
   * 10 senaryoda kural VARKEN ve YOKKEN sonuclar birebir ayni cikti — mevcut
   * skorlama zaten dogru ayiriyor. Kural ölü koddu, kaldirildi. Davranis
   * `logoAnalizBoyutu.test.ts` ile kilitlidir; sozluk degisirse orasi kirilir.
   */



  const xeroSalesInvoiceContext = [
    'invoice number', 'invoice date', 'invoice amount paid', 'invoice amount due',
    'line amount', 'account code', 'tax type', 'type', 'status'
  ].every((name) => schema.has(name));

  /**
   * Xero'nun Sales Invoices CSV'si yalın `Type`, `Status`, `Reference` ve
   * `Description` başlıkları kullanır. Bunları bağlamdan koparıp genel bir
   * finans sözlüğüne eklemek banka ekstresi/yevmiye dosyalarında yanlış anlam
   * üretir. Tam Xero başlık demeti birlikte bulunduğunda ise anlamları
   * deterministiktir; bu sözlük dosya bağlamına özel kesin kanıt sağlar.
   */
  const xeroHeaderSemantic: Record<string, string> = {
    'contact name': 'CUSTOMER_NAME',
    type: 'DOCUMENT_TYPE',
    'line amount': 'INVOICE_SUBTOTAL',
    total: 'INVOICE_TOTAL',
    'invoice amount paid': 'PAYMENT_AMOUNT',
    'invoice amount due': 'OUTSTANDING_AMOUNT',
    reference: 'DOCUMENT_REFERENCE',
    description: 'LINE_DESCRIPTION',
    'inventory item code': 'ITEM_CODE',
    quantity: 'QUANTITY',
    'unit amount': 'UNIT_PRICE',
    discount: 'DISCOUNT_RATE',
    'tax type': 'TAX_CODE',
    status: 'INVOICE_STATUS'
  };
  if (xeroSalesInvoiceContext && xeroHeaderSemantic[normalized] === definition.id) {
    score = Math.max(score, 0.97);
    evidence.push('Xero Sales Invoices başlık demeti bu kolonun anlamını doğruladı.');
  }

  // Xero fatura dosyasındaki benzer kelimeler banka/ödeme semantiği değildir.
  // Bu vetolar olmazsa AccountCode -> IBAN, Reference -> ödeme referansı ve
  // Description -> havale açıklaması gibi kullanıcıya gösterilen sahte
  // "uzman incelemesi" satırları oluşuyordu.
  if (xeroSalesInvoiceContext) {
    if (definition.id === 'TAX_RATE' && normalized !== 'tax rate') return null;
    if (definition.id === 'BANK_ACCOUNT' && normalized === 'account code') return null;
    if ((definition.id === 'ENTRY_REFERENCE' || definition.id === 'PAYMENT_REFERENCE') && normalized === 'reference') return null;
    if (definition.id === 'REMITTANCE_INFORMATION' && normalized === 'description') return null;
  }

  const identifierHeader = /(^| )(id|no|number|numara|kod|kodu|code|sku|barkod|barcode)( |$)/.test(normalized);
  const monetarySemantic = new Set([
    'INVOICE_TOTAL', 'INVOICE_SUBTOTAL', 'NET_REVENUE', 'GROSS_REVENUE', 'TAX_AMOUNT',
    'EXPENSE_AMOUNT', 'DEBIT_AMOUNT', 'CREDIT_AMOUNT', 'RECEIVABLE_AMOUNT', 'PAYABLE_AMOUNT',
    'OUTSTANDING_AMOUNT', 'PAYMENT_AMOUNT', 'UNIT_PRICE', 'PRODUCT_COST', 'SHIPPING_COST'
  ]).has(definition.id ?? '');
  if (monetarySemantic && identifierHeader) {
    if (header.score === 0) return null;
    return {
      column: column.name,
      semanticType: definition.id,
      score: 0.05,
      confidenceBand: 'low',
      evidence: [...evidence, 'VETO: kimlik/kod kolonu parasal bir alan olarak kullanılamaz.']
    };
  }
  if (definition.id === 'CUSTOMER_NAME' && identifierHeader) {
    if (header.score === 0) return null;
    return {
      column: column.name,
      semanticType: definition.id,
      score: 0.05,
      confidenceBand: 'low',
      evidence: [...evidence, 'VETO: müşteri/cari kimliği, müşteri/cari adı değildir.']
    };
  }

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

  /**
   * AYNI ARITMETIK, TERS YONDE: "matrah + KDV" eden kolon TOPLAMDIR.
   *
   * Veto yalnizca "bu matrah olamaz" diyordu; ayni kanit "bu toplamdir" demeye
   * de yeter. Logo ihracatinda kolon adi `Net Tutar`dir ve sozlukte brut
   * anlamina gelen bir takma ad yoktur; veto onu matrahtan eliyor ama hicbir
   * yere yerlestirmiyordu.
   */
  if (definition.id === 'INVOICE_TOTAL') {
    const confirmations = invoiceTotalConfirmations(profile, column);
    if (confirmations > 0) {
      score = Math.max(score, 0.97);
      evidence.push(`Bu kolon ${confirmations} satırda "başka kolon + KDV" değerine eşit, yani belge toplamı.`);
    }
  }

  // Fatura tutar ucgeni vetosu — gerekce `invoiceTotalConfirmations` uzerinde.
  if (definition.id === 'INVOICE_SUBTOTAL') {
    const confirmations = invoiceTotalConfirmations(profile, column);
    if (confirmations > 0) {
      return {
        column: column.name,
        semanticType: definition.id,
        score: 0.05,
        confidenceBand: 'low',
        evidence: [...evidence, `VETO: bu kolon ${confirmations} satırda "başka kolon + KDV" değerine eşit, yani belge toplamı; matrah olamaz.`]
      };
    }
  }

  const hasAny = (patterns: RegExp[]) => [...schema].some((name) => patterns.some((pattern) => pattern.test(name)));
  const invoiceContext = hasAny([/due date|vade/, /remaining|outstanding|kalan/]);
  // `fis no` ve `evrak no` eklendi: Logo, Mikro ve Zirve ihracatlarinda belge
  // numarasinin adi budur. Bu baglam, duz `Tarih` basligini belge tarihi
  // saymak icin kullaniliyor; listede olmayinca Logo dosyasinda tarih kolonu
  // bos kaliyordu.
  const invoiceIdentityContext = hasAny([/invoice (id|no|number)|fatura no|belge no|document no|fis no|evrak no/]);
  const orderContext = (hasAny([/order|siparis/]) || hasAny([/lineitem|line item/]))
    && hasAny([/quantity|qty|adet|miktar/, /product|urun|sku|lineitem/]);
  /**
   * BELGE LISTESI BAGLAMI -- her satir BIR BELGE (fatura/irsaliye/siparis
   * listesi), kalem degil. Bu tanede duz `Tutar` belgenin toplamidir.
   *
   * Olculdu (2026-09-08): Logo irsaliye listesinde `Tutar` TEK para kolonu
   * olmasina ragmen hicbir alana baglanmiyordu; asagidaki kurtarma yalnizca
   * fatura (vade/kalan) ve siparis (adet/urun) baglamlarini taniyordu.
   *
   * `adet/miktar` YOKLUGU sart: kalem satiri varsa tane belge degildir ve
   * `Tutar` kalem tutari olabilir. Bu sart ayni zamanda `orderContext` ile
   * karsilikli dislamayi saglar.
   */
  const belgeListesiContext = invoiceIdentityContext
    && hasAny([/cari|musteri|customer|satici|supplier|unvan|tedarikci/])
    && !hasAny([/quantity|qty|adet|miktar/]);
  const ledgerContext = hasAny([/^debit$|^borc$|borc tutari/]) && hasAny([/^credit$|^alacak$|alacak tutari/]);
  /**
   * YEVMIYE DEFTERI BAGLAMI -- `Madde` kolonu bu raporda HESAP KODU tasir.
   *
   * Gercek bir Logo "Yevmiye Defteri" ciktisinda olculdu (2026-09-12):
   * kolon madde basi satirinda madde numarasini, KALEM satirlarinda hesap
   * kodunu tasiyor (120, 391, 600, 100, 191, 770 -- Tekduzen kodlari).
   * Hesap kodu taninmadigi icin mali ozet hic uretilemiyordu.
   *
   * Baglam `Madde No` kolonunun VARLIGINA baglandi; o kolonu yalnizca
   * `normalize.ts` madde bloklu duzeni tanidiginda ekler. Yani yapisal
   * tespit anlamsal karari besler ve kural baska dosyalara sizmaz --
   * `madde` kelimesine tek basina guvenmek bunu saglamazdi.
   */
  const yevmiyeContext = hasAny([/^madde$/]) && hasAny([/^madde no$/]) && ledgerContext;

  /**
   * YASLANDIRMA RAPORU BAGLAMI -- `Bakiye` burada ACIK BAKIYEDIR.
   *
   * Gercek bir Logo "Borc Yaslandirma Raporu" ciktisinda olculdu
   * (2026-09-13). Rapor, bakiyenin yaninda GUN ARALIGI kolonlari tasir:
   *
   *   Cari Hesap Kodu | Unvan | Para Birimi | Bakiye | '- / 0 | 0 / 29 |
   *   30 / 59 | 60 / 89 | ... | 300 / +
   *
   * Bu kolon adlari baska hicbir raporda gecmez; uc ya da daha fazlasi
   * varsa dosya bir yaslandirma raporudur.
   *
   * AYRIM NEDEN GEREKLI: `Bakiye` her raporda ayni sey degildir. Cari hesap
   * EKSTRESINDE yuruyen bakiyedir (her satirda degisir, toplanamaz);
   * YASLANDIRMA raporunda ise cari hesabin ACIK BAKIYESIDIR. Sozluk ikisini
   * ayri alan olarak tutuyor (`BAKIYE` ve `OUTSTANDING_AMOUNT`) ve dogru
   * yapiyor; ayirt edici baglamdir.
   *
   * OLCULEN ZARAR: alacak analizi "Eksik zorunlu alanlar: Acik Bakiye"
   * diyerek kapaliydi -- oysa dosya tam da o veriyi tasiyordu.
   */
  /**
   * KAPANMAMIS ISLEMLER BAGLAMI -- satirin tutari ACIK BAKIYEDIR.
   *
   * Gercek bir Logo "Kapanmamis Islemler Dokumu" ciktisinda olculdu
   * (2026-09-13). Rapor YALNIZCA kapanmamis (odenmemis/eslesmemis)
   * islemleri listeler ve her satirda VADE TARIHI tasir:
   *
   *   Islem Tarihi | Islem No | Islem Turu | BORC | Vade Tarihi |
   *   Ihtar Seviyesi | Islem Tutari | Ihtar Gonderilme Tarihi | ...
   *
   * Ayirt edici `Ihtar` kolonlaridir: ihtar seviyesi/gonderilme tarihi
   * yalnizca acik kalem takibinde bulunur, baska raporda gecmez.
   *
   * ONEMI: bu rapor vade tarihini TASIDIGI icin gecikme ve yaslandirma
   * yetenekleri kova anlamini TAHMIN ETMEDEN acilabilir. (Yaslandirma
   * raporunun kovalarindan gecikme uretmek, `0 / 29` sinirinin "vadesi
   * gecmis gun" mu "vadeye kalan gun" mu oldugunu bilmeyi gerektirirdi.)
   *
   * OLCULEMEYEN NOKTA -- BILEREK YAZILIYOR: elimizdeki ornekte hicbir
   * islem KISMEN odenmemis; `BORC` ve `Islem Tutari` birebir ayni
   * (2.300 ve 1.650). Dolayisiyla `Islem Tutari`nin ASIL tutar mi yoksa
   * KALAN tutar mi oldugu bu veriyle ayirt edilemedi. Kapanmamis islem
   * dokumunun tanimi geregi kalan tutar olmasi beklenir; kismi odemeli
   * bir ornek geldiginde DOGRULANMALI. Yanlissa kismi odemeli alacaklar
   * fazla gosterilir.
   */
  const kapanmamisIslemContext = hasAny([/^ihtar seviyesi$/, /^ihtar gonderilme tarihi$/])
    && hasAny([/^vade tarihi$/]);

  const GUN_ARALIGI_KOLONU = /^\s*(['"]?\s*-|\d+)\s*\/\s*(\d+|\+)\s*$/;
  const yaslandirmaContext = profile.columns.filter((item) => GUN_ARALIGI_KOLONU.test(item.name)).length >= 3;
  const shopifyContext = hasAny([/lineitem/]) && hasAny([/^email$/]) && hasAny([/created at/]);
  const wooCommerceContext = hasAny([/^line items name$/, /^line item name$/])
    && hasAny([/^line items quantity$/, /^line item quantity$/])
    && hasAny([/^date created$/]);
  const amazonOrderContext = hasAny([/^amazon order id$/, /^merchant order id$/])
    && hasAny([/^purchase date$/])
    && hasAny([/^product name$/, /^sku$/]);
  if (definition.id === 'ORDER_ID' && normalized === 'name' && shopifyContext
    && column.sampleValues.filter(Boolean).every((value) => /^#\d+$/.test(value.trim()))) {
    score = 0.9;
    evidence.push('Shopify şeması ve # numara değer biçimi sipariş kimliğini doğruladı.');
  }
  if (definition.id === 'CUSTOMER_ID' && normalized === 'email' && shopifyContext) {
    score = Math.max(score, 0.9);
    evidence.push('Shopify sipariş şemasında Email müşteri kimliği olarak kullanılır.');
  }
  // WooCommerce REST dışa aktarımlarında satır toplamı ile sipariş toplamı
  // aynı dosyada birlikte bulunur. `line_items_total` satır geliridir;
  // yalın `total` ise sipariş düzeyi toplamdır. Bağlam kuralı olmazsa iki tam
  // isim eşleşmesi aynı puanı alır ve doğru alan gereksiz yere belirsiz kalır.
  if (wooCommerceContext && definition.id === 'NET_REVENUE') {
    if (normalized === 'line items total' || normalized === 'line item total') {
      score = Math.max(score, 0.95);
      evidence.push('WooCommerce satır kalemi bağlamı Line Items Total alanını satır geliri olarak doğruladı.');
    } else if (normalized === 'total') {
      score = Math.min(score, 0.72);
      evidence.push('WooCommerce bağlamında yalın Total sipariş düzeyi toplamdır; satır geliri adayı zayıflatıldı.');
    }
  }
  // Amazon sipariş raporundaki ItemPrice, birim fiyat değil kalem ara
  // toplamıdır. Yanında Amazon sipariş kimliği ve satın alma tarihi olmadan bu
  // özel anlam uygulanmaz; genel "item price" dosyaları etkilenmez.
  if (amazonOrderContext && normalized === 'item price') {
    if (definition.id === 'NET_REVENUE') {
      score = Math.max(score, 0.9);
      evidence.push('Amazon sipariş raporu bağlamında ItemPrice kalem satış tutarıdır.');
    }
    if (definition.id === 'UNIT_PRICE') {
      score = Math.min(score, 0.4);
      evidence.push('Amazon raporunda ItemPrice birim fiyat değil kalem toplamıdır.');
    }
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
  if (kapanmamisIslemContext && definition.id === 'OUTSTANDING_AMOUNT' && /^islem tutari$/.test(normalized)) {
    score = Math.max(score, 0.95);
    evidence.push('Kapanmamış işlemler bağlamı: satırın tutarı açık bakiyedir.');
  }
  if (yaslandirmaContext && definition.id === 'OUTSTANDING_AMOUNT' && /^bakiye$/.test(normalized)) {
    score = Math.max(score, 0.95);
    evidence.push('Yaşlandırma raporu bağlamı: "Bakiye" kolonu açık bakiyedir.');
  }
  /**
   * Genel `BAKIYE` alanini ayrica geri cekmeye GEREK YOK: olculdu
   * (2026-09-13) -- baskilamali ve baskilamasiz sonuc AYNI, `bakiye` her
   * iki durumda da kolonu talep edemiyor (0,97 ile bile belirsiz kaliyor).
   * Kanitlanamayan kural kodda birakilmadi; asagidaki testte invariant
   * sabitlendi, ileride bir dosya tersini gosterirse test duser.
   */
  if (definition.id === 'ACCOUNT_CODE' && /^madde$/.test(normalized) && yevmiyeContext) {
    score = Math.max(score, 0.9);
    evidence.push('Yevmiye defteri bağlamı: "Madde" kolonu kalem satırlarında hesap kodu taşıyor.');
  }
  if (definition.id === 'OUTSTANDING_AMOUNT' && invoiceContext && /remaining|outstanding|kalan/.test(normalized)) {
    score = Math.max(score, 0.88);
    evidence.push('Fatura toplamı/vade bağlamı açık bakiyeyi doğruladı.');
  }
  if (definition.id === 'INVOICE_DATE' && /^(date|tarih)$/.test(normalized) && invoiceIdentityContext) {
    score = Math.max(score, 0.88);
    evidence.push('Fatura/belge numarası bağlamı genel tarih kolonunun belge tarihi olduğunu doğruladı.');
  }
  if (score < 0.76 && /^(amount|total|toplam|tutar)$/.test(normalized)) {
    if (definition.id === 'INVOICE_TOTAL' && (invoiceContext || belgeListesiContext)) {
      score = 0.76;
      evidence.push('Belge listesi bağlamı (belge no + cari, kalem kolonu yok); tutar belge toplamı adayıdır.');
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

  // Bazı yorum ihracatları aynı satırda fayda, yan etki ve genel yorum gibi
  // birden fazla uzun metin taşır. Üçünde de "review" geçtiği için eşit puan
  // vermek zorunlu geri bildirim alanını belirsiz bırakıyordu. Yalnızca açıkça
  // genel yorum/narrative anlamı taşıyan başlığı birincil metin yapar; fayda ve
  // yan etki kolonları veri setinde korunur fakat genel yorum yerine geçmez.
  if (definition.id === 'REVIEW_TEXT') {
    if (/^(comments? review|review comments?|review text|yorum metni|genel yorum|complaint what happened|consumer complaint narrative|narrative)$/.test(normalized)) {
      score += 0.15;
      evidence.push('Başlık genel yorum/anlatı alanını açıkça belirtiyor.');
    } else if (/(^| )(benefits?|side effects?|pros?|cons?)( |$)/.test(normalized)) {
      score = Math.max(0, score - 0.08);
      evidence.push('Başlık genel yorumdan ziyade konuya özel bir yorum parçasını belirtiyor.');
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
      criticality: definition.criticality ?? 'LOW', sensitivity: definition.sensitivity ?? 'none', autoAcceptThreshold: threshold, decisionStatus: 'UNKNOWN',
      required: Boolean(definition.required), requiredUnlessAny: definition.requiredUnlessAny,
      column: null, score: top?.score ?? 0, confidenceBand: 'low', status: 'unmapped',
      source: 'deterministic', candidates, conflictReason: null,
      explanation: 'Yeterli başlık veya içerik kanıtı bulunamadı.'
    };
  }

  const closeConflict = Boolean(runnerUp && margin < 0.12);
  const ambiguous = top.score < threshold || closeConflict;
  return {
    field: definition.key, semanticType: definition.id, label: definition.label,
    criticality: definition.criticality ?? 'LOW', sensitivity: definition.sensitivity ?? 'none', autoAcceptThreshold: threshold,
    decisionStatus: ambiguous ? (closeConflict ? 'CONFLICT' : 'REVIEW_REQUIRED') : 'ACCEPTED',
    required: Boolean(definition.required), requiredUnlessAny: definition.requiredUnlessAny,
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

/**
 * ESLEME OLCUTLERI -- projedeki TEK hesap.
 *
 * NEDEN TEK YERDE: ayni formul UC yere kopyalanmisti (`semanticMapper`,
 * `aiSemanticResolver.recalculate`, `semanticMappingFeedbackDb.refreshMapping`)
 * ve coktan birbirinden ayrilmisti -- ucuncusunun guven bandinda
 * `requiredCoveragePct >= 50` dali hic yoktu. Ayni dosya, kimin son
 * dokundugune gore farkli band aliyordu.
 *
 * Duzeltilen uc kusur (hepsi gercek bir Logo mizaninda olculdu, 2026-09-12;
 * 11 kolonun 8'i DOGRU taninmis durumda):
 *
 * 1) `coveragePct` paydasi KAYIT DEFTERININ buyuklugu idi: 8/115 = %6,96.
 *    Sigorta alani eklemek bir mizanin skorunu dusuruyordu. Soru "bu DOSYANIN
 *    ne kadarini anladik" oldugu icin payda dosyanin kolon sayisidir: 8/11.
 *
 * 2) `requiresExpertReview` her `ambiguous` alanda yaniyordu. O 14 alanin
 *    HEPSI kendi kabul barajinin altindaydi (`receivable_amount` 0,74'e karsi
 *    baraj 0,97; `transaction_direction` 0,38) -- belirsizlik degil, zayif
 *    eslesmeme. Kolonlar zaten dogru alanlara atanmisti. Sonuc kozmetik de
 *    degildi: arayuz "Belirsiz kolonlari ikinci uzmana sor" dugmesini acip
 *    her mizan icin bir LLM cagrisi teklif ediyordu. Ayrim ZATEN vardi ama
 *    yalnizca `conflicts` listesine uygulanmisti: tepe aday kabul barajini
 *    geciyorsa alani durduran sey beraberliktir. Ayni kosul buraya da gelir.
 *
 * 3) `requiredCoveragePct` fatura alanlarini MIZANDAN da istiyordu; bkz.
 *    kayit defterindeki `requiredUnlessAny`.
 *
 * OLCULDU ve REDDEDILDI: "alanin dosyada adayi yoksa zorunlu sayma" kurali
 * yazilacakti. Tarih kolonu GERCEKTEN olan ama adi anlasilmayan bir dosyada
 * da aday cikmiyor -- kural gercek bir basarisizligi affederdi. O yuzden
 * ayrim belge turunden (cift tarafli kayit) alinir, aday varligindan degil.
 */
export function semantikKapsamOlcutleri(
  fields: SemanticColumnMatch[],
  kolonSayisi: number
): Pick<SemanticColumnMapping, 'coveragePct' | 'requiredCoveragePct' | 'confidenceBand' | 'requiresExpertReview' | 'expertEligibleFields'> {
  const eslesenAlanlar = new Set(fields.filter((field) => field.status === 'mapped').map((field) => field.field));
  const mappedCount = eslesenAlanlar.size;

  const gercektenZorunlu = (field: SemanticColumnMatch) =>
    field.required && !(field.requiredUnlessAny ?? []).some((anahtar) => eslesenAlanlar.has(anahtar));
  const required = fields.filter(gercektenZorunlu);
  const requiredMapped = required.filter((field) => field.status === 'mapped').length;

  /** `conflicts` ile AYNI yeterlilik kosulu: tepe aday kabul barajini gecmis olmali. */
  const gercekBelirsizlik = (field: SemanticColumnMatch) =>
    field.status === 'ambiguous'
    && field.autoAcceptThreshold !== undefined
    && field.score >= field.autoAcceptThreshold;

  const expertEligibleFields = fields.filter(gercekBelirsizlik).map((field) => field.field);
  const requiresExpertReview = expertEligibleFields.length > 0;
  const coveragePct = kolonSayisi > 0 ? round2(mappedCount / kolonSayisi * 100) : 0;
  const requiredCoveragePct = required.length ? round2(requiredMapped / required.length * 100) : 100;
  const confidenceBand: ConfidenceBand = requiredCoveragePct === 100 && !requiresExpertReview
    ? 'high'
    : requiredCoveragePct >= 50 || mappedCount > 0 ? 'medium' : 'low';

  return { coveragePct, requiredCoveragePct, confidenceBand, requiresExpertReview, expertEligibleFields };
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

  /**
   * BELIRSIZ HER ALAN BIR CAKISMA DEGILDIR.
   *
   * Cakisma sayisi kullaniciya "cozmen gereken is" olarak gorunur
   * (`DataImport.tsx` ekranda "N çakışma" yazar). Burasi her `ambiguous` alan
   * icin bir cakisma uretiyordu; oysa bir alan iki AYRI sebeple belirsiz
   * kalabilir:
   *
   *   - kanit YETERLI ama iki kolon berabere  -> kullanici karar verebilir,
   *     bu GERCEK bir cakismadir
   *   - kanit ZAYIF                            -> alan muhtemelen dosyada yok,
   *     soylenecek bir sey de yok
   *
   * Olculdu (2026-09-02, 15 gercek satici profili): 136 cakisma raporlaniyordu,
   * 131'i ikinci turdendi. Kusursuz eslenen kanonik dosyada kullaniciya
   * "12 çakışma" gosteriliyordu ve on ikisi de gurultuydu — urun, tam
   * anladigi bir dosyada bozukmus gibi gorunuyordu.
   *
   * Ayrim bir esik degil bir yeterlilik kosulu: tepe aday kabul barajini
   * geciyorsa alani durduran sey beraberliktir. Ayni ayrim
   * `connectors/preview.ts` icinde de uygulanir.
   *
   * NOT: yukaridaki "kaybeden alan" dali (bir kolon daha guclu bir alana
   * atandiginda) DEGISMEDI; orada kolon gercekten elden gitmistir ve bu
   * kullaniciya soylenmelidir.
   */
  for (const field of fields) {
    if (field.status !== 'ambiguous' || !field.conflictReason) continue;
    if (conflicts.some((item) => item.field === field.field)) continue;
    const threshold = field.autoAcceptThreshold;
    if (threshold === undefined || field.score < threshold) continue;
    conflicts.push({ field: field.field, columns: field.candidates.map((item) => item.column), reason: field.conflictReason });
  }

  const { coveragePct, requiredCoveragePct, confidenceBand, requiresExpertReview, expertEligibleFields }
    = semantikKapsamOlcutleri(fields, profile.columns.length);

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
