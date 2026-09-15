/**
 * Muhasebe kolon eşlemesi için güven skoru katmanı.
 *
 * `autoDetectMapping` (bkz. `mapping.ts`) kesin, tek-kazanan bir regex motoru:
 * hangi kolonun hangi kanonik alana gideceğine karar verir ve bu karar
 * gerçek belge/tutar hesaplamasını besler — burada DEĞİŞTİRİLMEZ, çünkü
 * finansal doğruluk bulanık bir tahmine bırakılamaz.
 *
 * Ama o motor kullanıcıya hiçbir gerekçe göstermez: bir kolon eşlense de
 * eşlenmese de arayüzde yalnızca dolu/boş bir `<select>` görünür. Bu, genel
 * veri seti eşleme ekranındaki (bkz. `intelligence/semanticMapper.ts`) zengin
 * "güven + kanıt + alternatif aday" deneyimiyle tam tersi bir izlenim
 * bırakıyordu — kullanıcı "sanki çalışmıyormuş" hissetti.
 *
 * Bu dosya, semanticMapper'la AYNI puanlama motorunu (`scoreHeaderEvidence`)
 * kullanarak her kanonik alan için 0-1 arası bir güven skoru ve alternatif
 * aday listesi üretir. Skor yalnızca arayüzde gösterilir; hangi kolonun
 * gerçekten kullanılacağına hâlâ `autoDetectMapping`/şablon/kullanıcı seçimi
 * karar verir.
 */

import { normalizeLabel } from '../ml/parser';
import { scoreHeaderEvidence } from '../shared/headerMatch';
import { CANONICAL_FIELDS, CanonicalField } from './canonical';
import { autoDetectMapping, FieldMap } from './mapping';

/**
 * Alan başına Türkçe + İngilizce sözlük. `mapping.ts`teki `AUTO_PATTERNS`
 * regex'leriyle AYNI kavramları kapsar; buradaki liste kesin eşleşme değil,
 * kısmi/bulanık benzerlik için kullanılır (ör. "Fatura Tarihi (KDV)" gibi
 * hiçbir regex'e tam uymayan ama açıkça tarih olan bir başlık).
 */
const ALIASES: Record<CanonicalField, string[]> = {
  documentType: ['belge turu', 'fatura turu', 'fis turu', 'hareket turu', 'kayit turu', 'islem turu', 'tur', 'type', 'document type', 'transaction type', 'entry type', 'voucher type'],
  documentSubtype: ['belge alt turu', 'alt tur', 'iade turu', 'document subtype'],
  documentNo: ['belge no', 'belge numarasi', 'fatura no', 'fatura numarasi', 'evrak no', 'fis no', 'yevmiye no', 'hareket no', 'invoice no', 'invoice number', 'bill no', 'voucher no', 'document no', 'document number'],
  documentDate: ['belge tarihi', 'fatura tarihi', 'duzenleme tarihi', 'tanzim tarihi', 'kayit tarihi', 'muhasebe tarihi', 'yevmiye tarihi', 'islem tarihi', 'hareket tarihi', 'evrak tarihi', 'fis tarihi', 'tarih', 'date', 'issue date', 'invoice date', 'bill date', 'posting date', 'transaction date', 'entry date', 'accounting date'],
  dueDate: ['vade tarihi', 'vade', 'son odeme tarihi', 'due date', 'payment due date', 'maturity date'],
  paymentDate: ['tahsilat tarihi', 'odeme tarihi', 'tediye tarihi', 'kapama tarihi', 'payment date', 'settlement date', 'clearing date', 'cleared date', 'receipt date', 'paid date', 'paid at'],
  counterparty: ['cari hesap', 'cari unvan', 'cari adi', 'cari kodu', 'firma adi', 'firma unvani', 'musteri adi', 'musteri unvani', 'tedarikci adi', 'satici adi', 'unvan', 'cari', 'musteri', 'tedarikci', 'satici', 'contact', 'customer', 'client', 'supplier', 'vendor', 'counterparty', 'payee', 'payer'],
  taxNumber: ['vergi no', 'vergi numarasi', 'vergi kimlik no', 'vkn', 'tckn', 'tax no', 'tax number', 'tax id', 'vat no', 'vat number', 'gst no'],
  description: ['aciklama', 'islem aciklamasi', 'hareket aciklamasi', 'satir aciklamasi', 'izahat', 'description', 'transaction description', 'line description', 'memo', 'narrative', 'reference', 'note', 'notes'],
  accountCode: ['hesap kodu', 'hesap no', 'hesap numarasi', 'ana hesap', 'alt hesap', 'yardimci hesap', 'muhasebe hesap kodu', 'defteri kebir hesabi', 'account code', 'account no', 'account number', 'ledger account', 'gl account', 'nominal code'],
  category: ['kategori', 'urun hizmet', 'urun ve hizmet', 'gider kategorisi', 'masraf merkezi', 'kar merkezi', 'mali boyut', 'grup', 'category', 'expense category', 'account category', 'cost center', 'profit center', 'financial dimension'],
  costType: ['gider turu', 'maliyet turu', 'cost type', 'expense type', 'cost classification'],
  currency: ['para birimi', 'doviz', 'doviz cinsi', 'doviz kodu', 'hareket para birimi', 'belge para birimi', 'currency', 'currency code', 'transaction currency', 'document currency', 'invoice currency'],
  exchangeRate: ['kur', 'kur try', 'kur tl', 'try kuru', 'tl kuru', 'kur degeri', 'doviz kuru', 'exchange rate', 'fx rate', 'conversion rate', 'currency rate'],
  netAmount: ['matrah', 'net tutar', 'kdv matrahi', 'vergi matrahi', 'kdv haric tutar', 'kdv haric toplam', 'vergiler haric toplam', 'mal hizmet toplam tutari', 'net matrah', 'ara toplam', 'net amount', 'sub total', 'subtotal', 'tax base', 'taxable amount', 'line extension amount', 'amount excluding tax', 'amount before tax'],
  taxRate: ['kdv orani', 'vergi orani', 'tevkifat orani', 'stopaj orani', 'otv orani', 'kdv yuzde', 'tax rate', 'vat rate', 'sales tax rate', 'gst rate', 'withholding tax rate'],
  taxAmount: ['kdv tutari', 'hesaplanan kdv', 'indirilecek kdv', 'vergi tutari', 'tevkifat tutari', 'stopaj tutari', 'kdv', 'tax amount', 'tax total', 'total tax', 'vat', 'vat amount', 'sales tax', 'gst', 'withholding tax amount', 'input tax', 'output tax'],
  grossAmount: ['genel toplam', 'brut tutar', 'brut toplam', 'belge toplami', 'fatura toplami', 'odenecek tutar', 'net tutar', 'toplam tutar', 'kdv dahil tutar', 'kdv dahil toplam', 'vergiler dahil toplam', 'tutar', 'gross amount', 'total amount', 'invoice total', 'bill total', 'payable amount', 'tax inclusive amount', 'amount including tax'],
  paymentStatus: ['odeme durumu', 'tahsilat durumu', 'payment status', 'paid status'],
  paidAmount: ['odenen tutar', 'kapanan tutar', 'paid amount', 'settled amount'],
  openAmount: ['acik tutar', 'kalan tutar', 'bakiye', 'open amount', 'outstanding amount'],
  openItemType: ['acik kalem turu', 'open item type'], openCurrency: ['acik para birimi', 'open currency'],
  debitBaseAmount: ['borc try', 'baz borc', 'debit base amount'], creditBaseAmount: ['alacak try', 'baz alacak', 'credit base amount'],
  baseCurrency: ['baz para birimi', 'base currency'], quantity: ['miktar', 'adet', 'quantity', 'qty'],
  unitPrice: ['birim fiyat', 'birim tutar', 'unit price', 'item price'], discountRate: ['iskonto orani', 'indirim orani', 'discount rate'],
  discountAmount: ['iskonto tutari', 'indirim tutari', 'discount amount']
};

/**
 * Muhasebe belgesi başlıklarında sık geçen ama tek başına ayırt edici
 * OLMAYAN önekler. "Fatura No", "Fatura Tarihi" ve "Fatura Türü" hepsi
 * "fatura" kelimesini paylaşır; bu kelime tek başına hangi alana ait
 * olduğunu söylemez. `scoreHeaderEvidence`'ın bulanık token örtüşmesi
 * bunları eleyecek şekilde bu kelimeleri jenerik sayar.
 */
/** `scoreHeaderEvidence`'ın birebir başlık eşleşmesine verdiği en yüksek skor. */
const EXACT_HEADER_MATCH_SCORE = 0.87;
/** Otomatik tanımanın hemfikir olmasının getirdiği sınırlı destek payı. */
const AUTO_DETECT_CORROBORATION = 0.15;

const ACCOUNTING_GENERIC_TOKENS = ['fatura', 'belge', 'evrak', 'fis', 'yevmiye', 'hareket', 'islem', 'cari', 'kayit'];

export interface AccountingFieldCandidate {
  column: string;
  score: number;
  evidence: string[];
}

export interface AccountingFieldMatch {
  field: CanonicalField;
  column: string | null;
  /** 0-1 arası; arayüz bunu `confidenceBandFromScore`/`ConfidenceBadge` ile gösterir. */
  score: number;
  status: 'mapped' | 'unmapped';
  candidates: AccountingFieldCandidate[];
  sampleValues: string[];
}

function collectSampleValues(headers: string[], sampleRows: string[][]): Map<string, string[]> {
  const byHeader = new Map<string, string[]>();
  headers.forEach((header, index) => {
    const values: string[] = [];
    for (const row of sampleRows) {
      const raw = row[index];
      const value = raw?.trim();
      if (value && !values.includes(value)) values.push(value);
      if (values.length >= 3) break;
    }
    byHeader.set(header, values);
  });
  return byHeader;
}

/**
 * Her kanonik alan için, dosyadaki kolonlara karşı güven skoru ve alternatif
 * adaylar üretir. `activeMapping`, o an gerçekten uygulanan eşlemedir (şablon,
 * otomatik tanıma veya kullanıcının elle düzelttiği eşleme olabilir); bu
 * fonksiyon o kararı DEĞİŞTİRMEZ, yalnızca ne kadar güvenilir göründüğünü
 * ölçer.
 */
export function scoreAccountingFieldCandidates(
  headers: string[],
  sampleRows: string[][],
  activeMapping: FieldMap
): AccountingFieldMatch[] {
  const autoDetected = autoDetectMapping(headers);
  const sampleValuesByHeader = collectSampleValues(headers, sampleRows);

  return CANONICAL_FIELDS.map((field) => {
    const aliases = ALIASES[field] ?? [];
    const autoColumn = autoDetected[field]?.column ?? null;

    const candidates: AccountingFieldCandidate[] = headers
      .map((header) => {
        const { score, evidence } = scoreHeaderEvidence(header, aliases, ACCOUNTING_GENERIC_TOKENS);
        const isAutoDetected = autoColumn !== null && normalizeLabel(header) === normalizeLabel(autoColumn);
        if (!isAutoDetected) return { column: header, score, evidence };
        // Otomatik tanıma ile hemfikir olmak EK kanıttır, kanıtın YERİNE geçmez.
        //
        // Burada eskiden `Math.max(score, 0.93)` vardı: otomatik tanıma bir
        // kolonu seçtiyse skor 0.93'e sabitleniyor ve gerekçeye "Kesin desen
        // eşleşmesi" yazılıyordu. İki sorunu vardı.
        //
        // Birincisi, dayatılan taban ölçen puanlayıcının TAVANINDAN yüksekti:
        // `scoreHeaderEvidence` başlığın sözlükle birebir eşleşmesine bile
        // 0.87 verir. `autoDetectMapping` ise yalnızca başlık üzerinde regex
        // çalıştırır — değerlere bakmaz — yani daha AZ kanıtla daha yüksek not
        // alıyordu.
        //
        // İkincisi ve asıl zararlısı, sabit olduğu için hiçbir bilgi
        // taşımıyordu. Ölçüldü (gerçekçi başlık setleri):
        //   "Fatura No"    -> dayatılan 0.93, ham kanıt 0.87  (birebir)
        //   "Customer Name"-> dayatılan 0.93, ham kanıt 0.58  (alt dize)
        //   "Total"        -> dayatılan 0.93, ham kanıt 0.00  (sözlükte YOK)
        //   "Satis Fatura Duzenlenme Tarihi" -> 0.93, ham kanıt 0.00
        // Yani sözlük kanıtı hiç olmayan eşlemeler de "yüksek güven" rozetiyle
        // ve "kesin eşleşme" gerekçesiyle sunuluyordu — hangi kolonun genel
        // toplam olduğu kararı dahil.
        //
        // Bonusun 0.15 olması bir ölçüm değil, arayüz bandlarına (0.85 yüksek,
        // 0.60 orta) göre verilmiş bir karardır: birebir eşleşme tavanda
        // "yüksek" kalır, alt dize eşleşmesi "orta"ya çıkar ama "yüksek"e
        // ulaşamaz, sözlük kanıtı sıfır olan eşleme "düşük" görünür — yani
        // kullanıcı tam da incelenmesi gereken satırlarda uyarılır.
        const corroborated = Math.min(EXACT_HEADER_MATCH_SCORE, score + AUTO_DETECT_CORROBORATION);
        return {
          column: header,
          score: corroborated,
          evidence: [
            ...evidence,
            score > 0
              ? 'Otomatik tanıma motoru da bu kolonu seçti (bağımsız ikinci sinyal).'
              : 'Yalnızca otomatik tanıma deseni eşleşti; başlık sözlüğünde karşılığı bulunamadı.'
          ]
        };
      })
      .filter((candidate) => candidate.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);

    const activeColumnRaw = activeMapping[field]?.column ?? null;
    const activeColumn = activeColumnRaw
      ? headers.find((header) => normalizeLabel(header) === normalizeLabel(activeColumnRaw)) ?? activeColumnRaw
      : null;

    if (!activeColumn) {
      return { field, column: null, score: 0, status: 'unmapped', candidates, sampleValues: [] };
    }

    const matchedCandidate = candidates.find((candidate) => candidate.column === activeColumn);
    const score = matchedCandidate?.score ?? scoreHeaderEvidence(activeColumn, aliases, ACCOUNTING_GENERIC_TOKENS).score;

    return {
      field,
      column: activeColumn,
      score,
      status: 'mapped',
      candidates,
      sampleValues: sampleValuesByHeader.get(activeColumn) ?? []
    };
  });
}
