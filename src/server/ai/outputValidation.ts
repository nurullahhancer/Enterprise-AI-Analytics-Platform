/**
 * Sağlayıcıdan gelen yanıt metnini yayınlamadan önce doğrulayan/düzelten
 * son savunma hattı.
 *
 * Ölçüldü: canlı bir müşteri testinde Türkçe bir asistan yanıtında `忠诚度`
 * gibi beklenmeyen Çince karakterler çıktı (muhtemelen modelin dahili
 * "düşünme" veya çeviri artığı). Ayrıca asistan, kaynakta para birimi
 * bilinmediği hâlde ₺ kullanabiliyordu — bu, LLM'in `SYSTEM_PROMPT`
 * talimatına uyacağına güvenmek yerine sunucu tarafında MEKANİK olarak
 * zorlanması gereken bir kuraldır (modeller talimatı bazen görmezden gelir).
 */

const CJK_PATTERN = /[一-鿿぀-ヿㇰ-ㇿ가-힯]/g;
const CYRILLIC_PATTERN = /[Ѐ-ӿ]/g;

export interface ScriptCheckResult {
  cjkCount: number;
  cyrillicCount: number;
  hasUnexpectedScript: boolean;
}

/**
 * Türkçe (Latin alfabesi) bir yanıtta hiçbir zaman meşru biçimde
 * bulunmaması gereken CJK (Çince/Japonca/Korece) veya Kiril karakter
 * sayısını döner. Eşik yok — tek bir karakter bile bir çeviri/karakter
 * bozulması belirtisidir; Türkçe iş metninde bu scriptler hiç geçmez.
 */
export function checkUnexpectedScript(text: string): ScriptCheckResult {
  const cjkCount = (text.match(CJK_PATTERN) || []).length;
  const cyrillicCount = (text.match(CYRILLIC_PATTERN) || []).length;
  return { cjkCount, cyrillicCount, hasUnexpectedScript: cjkCount + cyrillicCount > 0 };
}

/** Para birimi sembolü -> ISO kod. */
const CURRENCY_SYMBOL_TO_CODE: Record<string, string> = { '₺': 'TRY', '$': 'USD', '€': 'EUR', '£': 'GBP' };
const ALL_CURRENCY_SYMBOLS = /[₺$€£]/g;
const CURRENCY_CODE_WORD = /\b(TRY|USD|EUR|GBP|TL)\b/g;

export interface CurrencyGuardResult {
  text: string;
  /** Metinde, izin verilenden farklı veya hiç izin verilmeyen bir para birimi işareti bulunup temizlendi mi. */
  violated: boolean;
  removedMarkers: string[];
}

/**
 * Kaynakta para birimi bilinmiyorsa (`allowedCurrency === null`) metindeki
 * TÜM para birimi sembol/kodlarını (₺, $, €, £, "TL", "USD" vb.) kaldırır —
 * sayının kendisine dokunmaz, yalnızca uydurulmuş birimi siler. Bir para
 * birimi biliniyorsa yalnızca ONUNLA EŞLEŞMEYEN yabancı sembolleri kaldırır
 * (ör. reportingCurrency "TRY" iken metindeki "$" şüpheli sayılır ve silinir;
 * "₺"/"TL" dokunulmadan kalır).
 *
 * "Karakterleri körlemesine silerek anlamı bozma" kuralına uyulur: yalnızca
 * para birimi işareti kaldırılır, sayı ve cümlenin geri kalanı dokunulmadan
 * kalır — "₺145.000" -> "145.000", cümle hâlâ okunabilir ve sayı doğrudur.
 */
export function enforceCurrencyDisplay(text: string, allowedCurrency: string | null): CurrencyGuardResult {
  if (!text) return { text, violated: false, removedMarkers: [] };

  const allowedCode = allowedCurrency ? allowedCurrency.toUpperCase() : null;
  const removedMarkers: string[] = [];

  const cleanedSymbols = text.replace(ALL_CURRENCY_SYMBOLS, (symbol) => {
    const code = CURRENCY_SYMBOL_TO_CODE[symbol];
    if (allowedCode && code === allowedCode) return symbol;
    removedMarkers.push(symbol);
    return '';
  });

  const cleanedWords = cleanedSymbols.replace(CURRENCY_CODE_WORD, (word) => {
    const code = word.toUpperCase() === 'TL' ? 'TRY' : word.toUpperCase();
    if (allowedCode && code === allowedCode) return word;
    removedMarkers.push(word);
    return '';
  });

  return {
    text: cleanedWords.replace(/[ \t]{2,}/g, ' ').trim(),
    violated: removedMarkers.length > 0,
    removedMarkers
  };
}

/**
 * RAG (Belgelerim) modunda, eşleşen kaynak yokken `buildContextBlock`
 * `<kaynaklar>` bloğuna `SORUYLA_ESLESEN_KAYNAK_YOK` işaretini yazar; bu,
 * yalnızca modele "belgede bilgi yok" durumunu bildirmek içindir. Ölçüldü
 * (canlı bir testte): model bunu kendi cevabına, sanki geçerli bir kaynak
 * etiketiymiş gibi ("... [SORUYLA_ESLESEN_KAYNAK_YOK]") kopyalayıp
 * kullanıcıya gösterdi. Prompt talimatı bunu engellemeye yetmedi; bu yüzden
 * sağlayıcıdan bağımsız, mekanik olarak temizlenir — cümlenin geri kalanına
 * dokunulmaz.
 */
export function stripLeakedRagMarker(text: string): { text: string; violated: boolean } {
  if (!text || !text.includes('SORUYLA_ESLESEN_KAYNAK_YOK')) return { text, violated: false };
  const cleaned = text
    .replace(/\s*\[?SORUYLA_ESLESEN_KAYNAK_YOK\]?/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return { text: cleaned, violated: true };
}
