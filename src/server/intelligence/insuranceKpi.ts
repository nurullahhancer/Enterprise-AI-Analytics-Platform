/**
 * SIGORTA KPI KAYIT DEFTERI VE MOTORU (YAPILACAK P3 §7.5).
 *
 * ── NEDEN AYRI BIR KPI KAYIT DEFTERI ────────────────────────────────────────
 *
 * `YAPILACAK.txt` §7.5: "KPI tanimlari kod icine dagilmamali; sahip, formul,
 * veri kaynagi, surum ve onay bilgisiyle registry'de tutulmali. Ayni KPI'in
 * hasar, akturya ve yonetim ekranlarinda farkli hesaplanmasi guven kaybettirir."
 *
 * Bu dosya o kaydin ta kendisidir: her KPI'in formulu TEK yerde yazilidir ve
 * hem gosterge paneli hem rapor hem ileride NLQ ayni fonksiyonu cagirir.
 *
 * ── SIGORTADA KOLAY YAPILAN UC HATA ─────────────────────────────────────────
 *
 * 1. **Muallagi yok saymak.** Yalnizca odenen tazminata bakmak, henuz
 *    odenmemis yukumlulugu gormezden gelir ve hasar yukunu SISTEMATIK olarak
 *    dusuk gosterir. Gerceklesmis hasar = odenen + muallak.
 *
 * 2. **Yanlis paydayi kullanmak.** Hasar/prim orani aktuerya dilinde
 *    KAZANILMIS prime bolunur; brut yazilan prime bolmek, yil ortasinda
 *    yazilan poliçeler yuzunden orani YAPAY OLARAK dusuk gosterir. Ikisi de
 *    mesrudur ama AYNI SEY DEGILDIR — bu yuzden motor hangi paydayi
 *    kullandigini `denominator` alaninda ACIKCA raporlar, sessizce secmez.
 *
 * 3. **Hasar frekansini hasar sayisi sanmak.** Frekans = hasar sayisi /
 *    POLICE sayisi. Satir sayisina bolmek, ayni policenin birden fazla
 *    satirda gorundugu dosyalarda yanlis cikar.
 *
 * ── KANIT KURALI ────────────────────────────────────────────────────────────
 *
 * Hicbir KPI, girdisi eksikken TAHMIN URETMEZ. Hesaplanamayan KPI `null`
 * doner ve `unavailableReason` tasir. Bu, urunun geri kalanindaki
 * "kaniti olmayan sayi uretme" kuralinin sigorta tarafindaki karsiligidir.
 */

import type { SemanticColumnMapping } from './types';
import { semanticColumnIndex } from './semanticMapper';
import { columnToDates, columnToNumbers } from '../ml/parser';
import { kazanilmisKisim } from '../insurance/proRata';
import { insuranceAggregation } from './insuranceAggregation';

export type InsuranceKpiId =
  | 'WRITTEN_PREMIUM'
  | 'EARNED_PREMIUM'
  | 'UNEARNED_PREMIUM_RESERVE'
  | 'PAID_CLAIMS'
  | 'OUTSTANDING_RESERVE'
  | 'INCURRED_CLAIMS'
  | 'CLAIM_COUNT'
  | 'POLICY_COUNT'
  | 'CLAIM_FREQUENCY'
  | 'CLAIM_SEVERITY'
  | 'LOSS_RATIO'
  | 'COMMISSION_RATIO'
  | 'AVERAGE_CLAIM_DURATION_DAYS'
  // ── Sektorun geri kalani ────────────────────────────────────────────────
  | 'RETENTION_RATIO'
  | 'CEDED_PREMIUM'
  | 'COLLECTION_RATIO'
  | 'INCURRED_CLAIMS_WITH_IBNR'
  | 'NET_LOSS_RATIO'
  | 'AVERAGE_POLICY_PREMIUM'
  | 'PENSION_CONTRIBUTION_TOTAL'
  | 'PENSION_FUND_VALUE_TOTAL';

export interface InsuranceKpiDefinition {
  id: InsuranceKpiId;
  label: string;
  /** Insan okunur formul; rapor ve arayuzde AYNEN gosterilir. */
  formula: string;
  unit: 'currency' | 'count' | 'ratio' | 'days';
  /** Hesap icin ZORUNLU semantik alanlar. */
  requires: string[];
  /** Bu KPI'in is sahibi (P3: "sahip, formul, kaynak, surum, onay"). */
  owner: 'aktuerya' | 'hasar' | 'teknik' | 'satis';
  /** Yaygin yanlis anlamayi onleyen not; bos birakilmaz. */
  caveat: string;
}

/**
 * KPI KAYIT DEFTERI — surumlu.
 *
 * Surum artisi, kayitli analiz sonuclarinin yeniden degerlendirilmesini
 * tetikler; formul degistiginde eski sonucun yeni formulle uretilmis gibi
 * gorunmesini engeller.
 */
export const INSURANCE_KPI_REGISTRY_VERSION = 3;

export const INSURANCE_KPIS: readonly InsuranceKpiDefinition[] = Object.freeze([
  {
    id: 'WRITTEN_PREMIUM',
    label: 'Yazılan Prim',
    formula: 'Σ brüt prim',
    unit: 'currency',
    requires: ['gross_premium'],
    owner: 'teknik',
    caveat: 'Yazılan prim bir ciro değildir; poliçe süresi boyunca kazanılır.'
  },
  {
    id: 'EARNED_PREMIUM',
    label: 'Kazanılmış Prim',
    formula: 'Kolon varsa Σ kazanılmış prim; yoksa Σ brüt prim × geçen gün / toplam gün',
    unit: 'currency',
    requires: ['gross_premium', 'policy_start_date', 'policy_end_date'],
    owner: 'aktuerya',
    caveat:
      'Kaynak kolonu önceliklidir; yoksa poliçe tarihlerinden gün esasıyla türetilir ve hesap tarihi belirtilir. Eksik dönemler tahmin edilmez.'
  },
  {
    id: 'PAID_CLAIMS',
    label: 'Ödenen Hasar',
    formula: 'Σ ödenen tazminat',
    unit: 'currency',
    requires: ['claim_paid'],
    owner: 'hasar',
    caveat: 'Tek başına hasar yükünü göstermez; muallak hariçtir.'
  },
  {
    id: 'OUTSTANDING_RESERVE',
    label: 'Muallak Hasar Karşılığı',
    formula: 'Σ muallak',
    unit: 'currency',
    requires: ['outstanding_reserve'],
    owner: 'aktuerya',
    caveat: 'Ödenmemiş bir borç değil, kesinleşmemiş bir yükümlülük tahminidir.'
  },
  {
    id: 'INCURRED_CLAIMS',
    label: 'Gerçekleşmiş Hasar',
    formula: 'Σ ödenen tazminat + Σ muallak',
    unit: 'currency',
    requires: ['claim_paid', 'outstanding_reserve'],
    owner: 'aktuerya',
    caveat: 'IBNR (henüz ihbar edilmemiş hasar) dahil DEĞİLDİR; ayrı bir aktüeryal hesaptır.'
  },
  {
    id: 'CLAIM_COUNT',
    label: 'Hasar Adedi',
    formula: 'benzersiz hasar no sayısı',
    unit: 'count',
    requires: ['claim_number'],
    owner: 'hasar',
    caveat: 'Satır sayısı değil, benzersiz dosya sayısıdır.'
  },
  {
    id: 'POLICY_COUNT',
    label: 'Poliçe Adedi',
    formula: 'benzersiz poliçe no sayısı',
    unit: 'count',
    requires: ['policy_number'],
    owner: 'teknik',
    caveat: 'Zeyil satırları ayrı poliçe sayılmaz; poliçe no üzerinden tekilleştirilir.'
  },
  {
    id: 'CLAIM_FREQUENCY',
    label: 'Hasar Frekansı',
    formula: 'benzersiz hasar sayısı ÷ benzersiz poliçe sayısı',
    unit: 'ratio',
    requires: ['claim_number', 'policy_number'],
    owner: 'aktuerya',
    caveat: 'Poliçe adedine bölünür; satır sayısına DEĞİL.'
  },
  {
    id: 'CLAIM_SEVERITY',
    label: 'Hasar Şiddeti',
    formula: 'gerçekleşmiş hasar ÷ benzersiz hasar sayısı',
    unit: 'currency',
    requires: ['claim_paid', 'outstanding_reserve', 'claim_number'],
    owner: 'aktuerya',
    caveat: 'Ortalama dosya maliyeti; muallak dahildir.'
  },
  {
    id: 'UNEARNED_PREMIUM_RESERVE',
    label: 'Kazanılmamış Prim Karşılığı (KPK)',
    formula: 'Yazılan prim - kazanılmış prim (gün esası)',
    unit: 'currency',
    requires: ['gross_premium', 'policy_start_date', 'policy_end_date'],
    owner: 'aktuerya',
    caveat:
      'Brüt gün esasına göre hesaplanır. Mevzuattaki komisyon düşülmüş varyant AYRI bir hesaptır ve burada varsayılmaz.'
  },
  {
    id: 'LOSS_RATIO',
    label: 'Hasar/Prim Oranı',
    formula: 'gerçekleşmiş hasar ÷ (kazanılmış prim varsa o, yoksa yazılan prim)',
    unit: 'ratio',
    requires: ['claim_paid', 'gross_premium'],
    owner: 'aktuerya',
    caveat:
      'Payda AÇIKÇA raporlanır. Yazılan prime bölmek, yıl ortasında yazılan poliçeler nedeniyle oranı yapay olarak DÜŞÜK gösterir.'
  },
  {
    id: 'COMMISSION_RATIO',
    label: 'Komisyon Oranı',
    formula: 'Σ komisyon ÷ Σ brüt prim',
    unit: 'ratio',
    requires: ['commission_amount', 'gross_premium'],
    owner: 'satis',
    caveat: 'Birleşik oranın yalnızca bir bileşenidir; tek başına kârlılık göstermez.'
  },
  // ── SEKTORUN GERI KALANI ─────────────────────────────────────────────────
  {
    id: 'RETENTION_RATIO',
    label: 'Konservasyon (Saklama) Oranı',
    formula: '1 − (Σ devredilen prim ÷ Σ brüt prim)',
    unit: 'ratio',
    requires: ['ceded_premium', 'gross_premium'],
    owner: 'teknik',
    caveat:
      'Şirketin KENDİ üzerinde tuttuğu risk payıdır. Konservasyonu bilmeden brüt rakamlara bakmak, taşınan gerçek riski olduğundan büyük gösterir.'
  },
  {
    id: 'CEDED_PREMIUM',
    label: 'Devredilen Prim (Reasürör Payı)',
    formula: 'Σ devredilen prim',
    unit: 'currency',
    requires: ['ceded_premium'],
    owner: 'teknik',
    caveat: 'Reasüröre devredilen kısımdır; şirketin geliri değildir.'
  },
  {
    id: 'COLLECTION_RATIO',
    label: 'Prim Tahsilat Oranı',
    formula: 'Σ tahsil edilen prim ÷ Σ brüt prim',
    unit: 'ratio',
    requires: ['premium_collected', 'gross_premium'],
    owner: 'satis',
    caveat:
      'Yazılan prim bir yükümlülük doğurur; tahsilat paranın gelmiş olmasıdır. İkisi aynı alana bağlanırsa oran her zaman %100 görünür.'
  },
  {
    id: 'INCURRED_CLAIMS_WITH_IBNR',
    label: 'Gerçekleşmiş Hasar (IBNR dâhil)',
    formula: 'Σ ödenen + Σ muallak + Σ IBNR',
    unit: 'currency',
    requires: ['claim_paid', 'outstanding_reserve', 'ibnr_reserve'],
    owner: 'aktuerya',
    caveat:
      'IBNR kolonu YOKSA hesaplanmaz; aktüeryal bir tahmindir ve motor tarafından üretilmez (AZMM/Chain-Ladder ayrı bir çalışmadır).'
  },
  {
    id: 'NET_LOSS_RATIO',
    label: 'Net Hasar/Prim Oranı (reasürans sonrası)',
    formula: '(gerçekleşmiş hasar − devredilen hasar) ÷ (brüt prim − devredilen prim)',
    unit: 'ratio',
    requires: ['claim_paid', 'gross_premium', 'ceded_premium', 'ceded_claim'],
    owner: 'aktuerya',
    caveat:
      'Brüt oran ile aynı şey DEĞİLDİR. Reasürans koruması güçlü bir portföyde brüt oran kötü, net oran iyi olabilir.'
  },
  {
    id: 'AVERAGE_POLICY_PREMIUM',
    label: 'Ortalama Poliçe Primi',
    formula: 'Σ brüt prim ÷ benzersiz poliçe sayısı',
    unit: 'currency',
    requires: ['gross_premium', 'policy_number'],
    owner: 'satis',
    caveat: 'Zeyil satırları ayrı poliçe sayılmaz; poliçe no üzerinden tekilleştirilir.'
  },
  {
    id: 'PENSION_CONTRIBUTION_TOTAL',
    label: 'Toplam Katkı Payı (BES)',
    formula: 'Σ katkı payı + Σ devlet katkısı',
    unit: 'currency',
    requires: ['pension_contribution'],
    owner: 'satis',
    caveat:
      'BES bir sigorta ürünü DEĞİLDİR; katkı payı prim değildir ve hasar/prim oranı hesabına girmez.'
  },
  {
    id: 'PENSION_FUND_VALUE_TOTAL',
    label: 'Toplam Birikim (BES)',
    formula: 'Σ birikim/fon tutarı',
    unit: 'currency',
    requires: ['pension_fund_value'],
    owner: 'aktuerya',
    caveat: 'Katılımcı birikimidir; şirketin geliri veya karşılığı değildir.'
  },
  {
    id: 'AVERAGE_CLAIM_DURATION_DAYS',
    label: 'Ortalama Hasar Kapanış Süresi',
    formula: 'ort(kapanış tarihi − ihbar tarihi), yalnızca KAPANMIŞ dosyalar',
    unit: 'days',
    requires: ['claim_notification_date', 'claim_close_date'],
    owner: 'hasar',
    caveat: 'Açık dosyalar hariçtir; dahil edilirse süre yapay olarak kısa görünür.'
  }
]);

export interface InsuranceKpiResult {
  id: InsuranceKpiId;
  label: string;
  formula: string;
  unit: InsuranceKpiDefinition['unit'];
  owner: InsuranceKpiDefinition['owner'];
  caveat: string;
  /** Hesaplanamadiysa `null`; asla tahmin uretilmez. */
  value: number | null;
  unavailableReason?: string;
  /** Hesaba giren satir sayisi; sifir ise deger `null` doner. */
  sampleSize: number;
  /**
   * Yalnizca LOSS_RATIO: hangi payda kullanildi.
   *
   * `earned_premium`          kaynak dosyada kazanilmis prim kolonu vardi
   * `earned_premium_derived`  police donemlerinden GUN ESASINA gore turetildi
   * `written_premium`         donem bilgisi de yoktu; oran DUSUK gosterebilir
   */
  denominator?: 'earned_premium' | 'earned_premium_derived' | 'written_premium';
  numerator?: 'incurred_claims' | 'paid_claims';
  numeratorValue?: number;
  denominatorValue?: number;
  /** Deger kaynaktan mi okundu, hesaplanarak mi turetildi. */
  basis?: 'source_column' | 'derived_pro_rata';
  /** Turetilmis kazanma hangi tarihe gore olculdu. */
  measurementDate?: string;
}

/**
 * Turkce/Ingilizce sayi bicimlerini cozer.
 *
 * NEDEN BURADA: "1.234,56" (TR) ile "1,234.56" (EN) ayni karakterleri TERS
 * anlamda kullanir. Yanlis cozum 1000 kat hata uretir ve bir prim toplaminda
 * bu sessizce gecer. Ondalik ayraci, SON gecen ayraca gore secilir.
 */
export function parseAmount(raw: string): number | null {
  const metin = String(raw ?? '').trim();
  if (!metin) return null;
  const temiz = metin.replace(/[^\d,.\-]/g, '');
  if (!temiz || temiz === '-') return null;
  const sonVirgul = temiz.lastIndexOf(',');
  const sonNokta = temiz.lastIndexOf('.');
  let normal: string;
  if (sonVirgul === -1 && sonNokta === -1) normal = temiz;
  else if (sonVirgul > sonNokta) normal = temiz.replace(/\./g, '').replace(',', '.');
  else normal = temiz.replace(/,/g, '');
  const sayi = Number(normal);
  return Number.isFinite(sayi) ? sayi : null;
}

function sutunToplami(rows: string[][], index: number | null): { total: number; count: number } | null {
  if (index === null || index < 0) return null;
  let total = 0;
  let count = 0;
  for (const row of rows) {
    const value = parseAmount(row[index] ?? '');
    if (value === null) continue;
    total += value;
    count += 1;
  }
  return { total, count };
}

/**
 * Kaynak dosyada kazanilmis prim kolonu YOKKEN, police donemlerinden gun
 * esasina gore kazanilmis primi TURETIR.
 *
 * ── NEDEN GEREKLI ───────────────────────────────────────────────────────────
 *
 * Kazanilmis prim kolonu olmadiginda hasar/prim orani YAZILAN prime
 * bolunuyordu. Buyuyen bir portfoyde bu orani SISTEMATIK OLARAK DUSUK
 * gosterir: 1 Temmuz'da yazilan yillik police 31 Aralik'ta priminin yarisini
 * kazanmistir, ama hasari tamamen o yila duser.
 *
 * Donem tarihleri zaten eslendigi icin bu bir TAHMIN degil HESAPTIR.
 *
 * Donem tarihi okunamayan police hesaba KATILMAZ ve `excluded` icinde sayilir;
 * "muhtemelen bir yilliktir" varsayimi yanlis sayiyi dogru gibi sunmak olurdu.
 */
function turetilmisKazanilmisPrim(
  rows: string[][],
  primIndex: number | null,
  baslangicIndex: number | null,
  bitisIndex: number | null,
  measurementDate: string
): { earned: number; written: number; count: number; excluded: number; excludedPremium: number } | null {
  if (primIndex === null || baslangicIndex === null || bitisIndex === null) return null;

  let earned = 0;
  let written = 0;
  let count = 0;
  let excluded = 0;
  let excludedPremium = 0;

  const baslangiclar = tarihKolonu(rows, baslangicIndex);
  const bitisler = tarihKolonu(rows, bitisIndex);
  const primler = columnToNumbers(rows.map(row => row[primIndex] ?? ''));

  for (let i = 0; i < rows.length; i++) {
    const prim = primler[i];
    if (prim === null) continue;
    const kazanilmis = kazanilmisKisim(prim, baslangiclar[i], bitisler[i], measurementDate);
    if (kazanilmis === null) {
      excluded += 1;
      excludedPremium += prim;
      continue;
    }
    earned += kazanilmis;
    written += prim;
    count += 1;
  }

  // Hicbir police donem bilgisi tasimiyorsa turetme YAPILMAMIS sayilir.
  // SIFIR DEGIL null doneriz: 0 "kazanilmadi", null "bilinmiyor" demektir.
  // `excluded` bilgisi korunur; cagiran taraf esleme varken sifir sonucun
  // nedenini ("eslenmedi" DEGIL "tarih okunamadi") dogru raporlar.
  if (count === 0) return { earned: 0, written: 0, count: 0, excluded, excludedPremium };
  return { earned, written, count, excluded, excludedPremium };
}

function benzersizSayi(rows: string[][], index: number | null): number | null {
  if (index === null || index < 0) return null;
  const kume = new Set<string>();
  for (const row of rows) {
    const value = String(row[index] ?? '').trim();
    if (value) kume.add(value);
  }
  return kume.size;
}

/**
 * Bir tarih KOLONUNU tek bir bicim karariyla epoch-ms dizisine cevirir.
 *
 * Tek deger ayristirma BILEREK KULLANILMIYOR: `05/03/2026` tek basina 5 Mart
 * mi 3 Mayis mi bilinemez, kolonun tamamina bakilinca bilinir. Eskiden bu
 * dosya deger bazinda cozuyordu ve TR bicimli bir police dosyasinda
 * kazanilmis prim SESSIZCE yanlis cikabiliyordu.
 *
 * UTC gece yarisina normalize edilir; gun farklari saat diliminden etkilenmez.
 */
function tarihKolonu(rows: string[][], index: number): Array<number | null> {
  const cozulmus = columnToDates(rows.map((row) => String(row[index] ?? '')));
  return cozulmus.map((d) => (d ? Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) : null));
}

function bulunamadi(definition: InsuranceKpiDefinition, eksik: string[]): InsuranceKpiResult {
  return {
    id: definition.id,
    label: definition.label,
    formula: definition.formula,
    unit: definition.unit,
    owner: definition.owner,
    caveat: definition.caveat,
    value: null,
    sampleSize: 0,
    unavailableReason: `Gerekli alanlar eşlenmedi: ${eksik.join(', ')}`
  };
}

function sonuc(
  definition: InsuranceKpiDefinition,
  value: number | null,
  sampleSize: number,
  ek: Partial<InsuranceKpiResult> = {}
): InsuranceKpiResult {
  return {
    id: definition.id,
    label: definition.label,
    formula: definition.formula,
    unit: definition.unit,
    owner: definition.owner,
    caveat: definition.caveat,
    value,
    sampleSize,
    ...ek
  };
}

/**
 * Sigorta KPI'larini hesaplar.
 *
 * `headers` ham baslik satiri, `rows` ise baslik OLMADAN veri satirlaridir.
 * Kolon konumlari semantik eslemeden cozulur; ham kolon adlarina gore
 * tahmin YAPILMAZ — esleme yoksa KPI hesaplanmaz.
 */
export function computeInsuranceKpis(
  headers: string[],
  rows: string[][],
  mapping: SemanticColumnMapping,
  /**
   * Kazanmanin olculdugu tarih. Varsayilan BUGUNDUR: "su an portfoyun ne
   * kadari kazanilmis". Suresi dolmus bir portfoyde kazanilmis = yazilan
   * cikar ve fark KENDILIGINDEN kapanir; fark yalnizca yururlukteki policeler
   * icin olusur — ki dogrusu da budur.
   */
  measurementDate: string = new Date().toISOString()
): InsuranceKpiResult[] {
  // `semanticColumnIndex` eslesme yoksa -1 doner; bu modul `null` ile calisir.
  const idx = (key: string): number | null => {
    const konum = semanticColumnIndex(mapping, key, headers);
    return konum < 0 ? null : konum;
  };

  const aggregation = insuranceAggregation(headers, rows, mapping);
  const gross = aggregation.sum('gross_premium');
  const earned = aggregation.sum('earned_premium');
  const paid = aggregation.sum('claim_paid');
  const reserve = aggregation.sum('outstanding_reserve');
  const commission = aggregation.sum('commission_amount');
  const turetilmis = idx('earned_premium') !== null
    ? null
    : turetilmisKazanilmisPrim(
        aggregation.policyRows,
        idx('gross_premium'),
        idx('policy_start_date'),
        idx('policy_end_date'),
        measurementDate
      );
  const policyCount = benzersizSayi(rows, idx('policy_number'));
  const claimCount = benzersizSayi(rows, idx('claim_number'));

  const kpi = (id: InsuranceKpiId): InsuranceKpiDefinition =>
    INSURANCE_KPIS.find((item) => item.id === id)!;

  const sonuclar: InsuranceKpiResult[] = [];

  // ── Parasal toplamlar ────────────────────────────────────────────────────
  sonuclar.push(
    gross ? sonuc(kpi('WRITTEN_PREMIUM'), gross.total, gross.count) : bulunamadi(kpi('WRITTEN_PREMIUM'), ['gross_premium'])
  );
  /**
   * Kaynak kolon AUTORITEDIR: sirket kendi kazanilmis primini hesaplamissa
   * onun sayisi kullanilir. Yoksa donemlerden turetilir ve bunun TURETILMIS
   * oldugu `basis` ile raporlanir — hesaplanmis bir sayi, okunmus gibi
   * sunulmaz.
   */
  if (earned) {
    sonuclar.push(sonuc(kpi('EARNED_PREMIUM'), earned.total, earned.count, { basis: 'source_column' }));
  } else if (turetilmis && turetilmis.count > 0) {
    sonuclar.push(
      sonuc(kpi('EARNED_PREMIUM'), turetilmis.earned, turetilmis.count, {
        basis: 'derived_pro_rata',
        measurementDate
      })
    );
  } else if (turetilmis) {
    // Kolonlar ESLENDI ama hicbir donem tarihi okunamadi. "Eslenmedi" demek
    // kullaniciyi yanlis yone goturur (eslemeyi duzeltmeye calisir); sorun
    // bicimdedir. Sifir YAZILMAZ: kazanilmamis prim bilinmiyor demektir.
    sonuclar.push({
      ...sonuc(kpi('EARNED_PREMIUM'), null, 0),
      unavailableReason: `Poliçe dönem tarihleri okunamadı (${turetilmis.excluded} poliçe hesaba katılmadı). Tarih biçimi GG.AA.YYYY ya da YYYY-AA-GG olmalıdır.`
    });
  } else {
    sonuclar.push(bulunamadi(kpi('EARNED_PREMIUM'), ['earned_premium', 'policy_start_date', 'policy_end_date']));
  }

  // Kazanilmamis Prim Karsiligi: yazilan - kazanilmis. Ayrica yuvarlanmaz ki
  // kazanilmis + KPK = yazilan esitligi bozulmasin; muhasebe bunu kontrol eder.
  const kpkDef = kpi('UNEARNED_PREMIUM_RESERVE');
  if (earned && gross) {
    sonuclar.push(sonuc(kpkDef, gross.total - earned.total, gross.count, { basis: 'source_column' }));
  } else if (turetilmis && turetilmis.count > 0) {
    sonuclar.push(
      sonuc(kpkDef, turetilmis.written - turetilmis.earned, turetilmis.count, {
        basis: 'derived_pro_rata',
        measurementDate
      })
    );
  } else if (turetilmis) {
    sonuclar.push({
      ...sonuc(kpkDef, null, 0),
      unavailableReason: `Poliçe dönem tarihleri okunamadı (${turetilmis.excluded} poliçe hesaba katılmadı).`
    });
  } else {
    sonuclar.push(bulunamadi(kpkDef, ['gross_premium', 'policy_start_date', 'policy_end_date']));
  }
  sonuclar.push(paid ? sonuc(kpi('PAID_CLAIMS'), paid.total, paid.count) : bulunamadi(kpi('PAID_CLAIMS'), ['claim_paid']));
  sonuclar.push(
    reserve
      ? sonuc(kpi('OUTSTANDING_RESERVE'), reserve.total, reserve.count)
      : bulunamadi(kpi('OUTSTANDING_RESERVE'), ['outstanding_reserve'])
  );

  // ── Gerceklesmis hasar = odenen + muallak ────────────────────────────────
  const incurredDef = kpi('INCURRED_CLAIMS');
  const incurred = paid && reserve ? paid.total + reserve.total : null;
  sonuclar.push(
    incurred === null
      ? bulunamadi(incurredDef, [!paid ? 'claim_paid' : '', !reserve ? 'outstanding_reserve' : ''].filter(Boolean))
      : sonuc(incurredDef, incurred, Math.max(paid!.count, reserve!.count))
  );

  // ── Adetler ──────────────────────────────────────────────────────────────
  sonuclar.push(
    claimCount === null ? bulunamadi(kpi('CLAIM_COUNT'), ['claim_number']) : sonuc(kpi('CLAIM_COUNT'), claimCount, rows.length)
  );
  sonuclar.push(
    policyCount === null
      ? bulunamadi(kpi('POLICY_COUNT'), ['policy_number'])
      : sonuc(kpi('POLICY_COUNT'), policyCount, rows.length)
  );

  // ── Frekans: hasar sayisi / POLICE sayisi ────────────────────────────────
  const freqDef = kpi('CLAIM_FREQUENCY');
  if (claimCount === null || policyCount === null) {
    sonuclar.push(
      bulunamadi(freqDef, [claimCount === null ? 'claim_number' : '', policyCount === null ? 'policy_number' : ''].filter(Boolean))
    );
  } else if (policyCount === 0) {
    // Sifira bolme SESSIZCE Infinity uretmez.
    sonuclar.push({ ...sonuc(freqDef, null, rows.length), unavailableReason: 'Poliçe adedi sıfır; oran hesaplanamaz.' });
  } else {
    sonuclar.push(sonuc(freqDef, claimCount / policyCount, rows.length));
  }

  // ── Siddet: gerceklesmis hasar / hasar sayisi ────────────────────────────
  const sevDef = kpi('CLAIM_SEVERITY');
  if (incurred === null || claimCount === null) {
    sonuclar.push(bulunamadi(sevDef, ['claim_paid', 'outstanding_reserve', 'claim_number']));
  } else if (claimCount === 0) {
    sonuclar.push({ ...sonuc(sevDef, null, rows.length), unavailableReason: 'Hasar adedi sıfır; şiddet hesaplanamaz.' });
  } else {
    sonuclar.push(sonuc(sevDef, incurred / claimCount, claimCount));
  }

  // ── Hasar/prim orani ─────────────────────────────────────────────────────
  const lossDef = kpi('LOSS_RATIO');
  const pay = incurred ?? (paid ? paid.total : null);
  /**
   * PAYDA SECIMI ACIKTIR.
   *
   * Kazanilmis prim varsa aktuerya tanimina uyulur; yoksa yazilan prime
   * bolunur ve bu `denominator` alaninda RAPORLANIR. Sessizce secmek, iki
   * farkli sayinin ayni ada sahip olmasi demektir.
   */
  let paydaDeger: number | null;
  let paydaAd: InsuranceKpiResult['denominator'];
  if (earned) {
    paydaDeger = earned.total;
    paydaAd = 'earned_premium';
  } else if (turetilmis) {
    // Donem tarihlerinden TURETILEN kazanilmis prim, yazilan primden daha
    // dogru bir paydadir; yazilan prim orani dusuk gosterir.
    paydaDeger = turetilmis.earned;
    paydaAd = 'earned_premium_derived';
  } else {
    paydaDeger = gross ? gross.total : null;
    paydaAd = 'written_premium';
  }
  if (pay === null || paydaDeger === null) {
    sonuclar.push(bulunamadi(lossDef, ['claim_paid', 'gross_premium']));
  } else if (paydaDeger === 0) {
    sonuclar.push({ ...sonuc(lossDef, null, rows.length), unavailableReason: 'Prim toplamı sıfır; oran hesaplanamaz.' });
  } else {
    sonuclar.push(sonuc(lossDef, pay / paydaDeger, rows.length, {
      denominator: paydaAd, denominatorValue: paydaDeger, numeratorValue: pay,
      numerator: incurred === null ? 'paid_claims' : 'incurred_claims',
      formula: `${incurred === null ? 'Ödenen hasar' : 'Ödenen hasar + muallak'} ÷ ${paydaAd === 'written_premium' ? 'yazılan prim' : 'kazanılmış prim'}`
    }));
  }

  // ── Komisyon orani ───────────────────────────────────────────────────────
  const comDef = kpi('COMMISSION_RATIO');
  if (!commission || !gross) {
    sonuclar.push(bulunamadi(comDef, [!commission ? 'commission_amount' : '', !gross ? 'gross_premium' : ''].filter(Boolean)));
  } else if (gross.total === 0) {
    sonuclar.push({ ...sonuc(comDef, null, rows.length), unavailableReason: 'Prim toplamı sıfır; oran hesaplanamaz.' });
  } else {
    sonuclar.push(sonuc(comDef, commission.total / gross.total, commission.count));
  }

  // ── Kapanis suresi: yalnizca KAPANMIS dosyalar ───────────────────────────
  const durDef = kpi('AVERAGE_CLAIM_DURATION_DAYS');
  const ihbarIdx = idx('claim_notification_date');
  const kapanisIdx = idx('claim_close_date');
  if (ihbarIdx === null || kapanisIdx === null) {
    sonuclar.push(
      bulunamadi(durDef, [ihbarIdx === null ? 'claim_notification_date' : '', kapanisIdx === null ? 'claim_close_date' : ''].filter(Boolean))
    );
  } else {
    let toplamGun = 0;
    let adet = 0;
    const ihbarlar = tarihKolonu(rows, ihbarIdx);
    const kapanislar = tarihKolonu(rows, kapanisIdx);
    for (let i = 0; i < rows.length; i++) {
      const ihbar = ihbarlar[i];
      const kapanis = kapanislar[i];
      // Acik dosya (kapanis bos) HARICTIR; dahil edilirse sure yapay kisalir.
      if (ihbar === null || kapanis === null) continue;
      // Negatif sure veri hatasidir; sessizce ortalamayi bozmamalidir.
      if (kapanis < ihbar) continue;
      toplamGun += (kapanis - ihbar) / 86_400_000;
      adet += 1;
    }
    sonuclar.push(
      adet === 0
        ? { ...sonuc(durDef, null, 0), unavailableReason: 'Kapanmış hasar dosyası bulunamadı.' }
        : sonuc(durDef, toplamGun / adet, adet)
    );
  }

  // ── SEKTORUN GERI KALANI ─────────────────────────────────────────────────
  const ceded = aggregation.sum('ceded_premium');
  const cededClaim = aggregation.sum('ceded_claim');
  const collected = aggregation.sum('premium_collected');
  const ibnr = aggregation.sum('ibnr_reserve');
  const contribution = aggregation.sum('pension_contribution');
  const stateContribution = aggregation.sum('state_contribution');
  const fundValue = aggregation.sum('pension_fund_value');

  /** Sifira bolmeyi tek yerde ele alir; Infinity SESSIZCE uretilmez. */
  const oran = (
    definition: InsuranceKpiDefinition,
    pay: number | null,
    payda: number | null,
    sampleSize: number,
    eksik: string[]
  ): InsuranceKpiResult => {
    if (pay === null || payda === null) return bulunamadi(definition, eksik);
    if (payda === 0) {
      return { ...sonuc(definition, null, sampleSize), unavailableReason: 'Payda sıfır; oran hesaplanamaz.' };
    }
    return sonuc(definition, pay / payda, sampleSize);
  };

  // Konservasyon: sirketin KENDI uzerinde tuttugu pay.
  sonuclar.push(
    !ceded || !gross
      ? bulunamadi(kpi('RETENTION_RATIO'), [!ceded ? 'ceded_premium' : '', !gross ? 'gross_premium' : ''].filter(Boolean))
      : gross.total === 0
        ? { ...sonuc(kpi('RETENTION_RATIO'), null, rows.length), unavailableReason: 'Prim toplamı sıfır; oran hesaplanamaz.' }
        : sonuc(kpi('RETENTION_RATIO'), 1 - ceded.total / gross.total, rows.length)
  );
  sonuclar.push(
    ceded ? sonuc(kpi('CEDED_PREMIUM'), ceded.total, ceded.count) : bulunamadi(kpi('CEDED_PREMIUM'), ['ceded_premium'])
  );

  sonuclar.push(
    oran(kpi('COLLECTION_RATIO'), collected ? collected.total : null, gross ? gross.total : null, rows.length,
      [!collected ? 'premium_collected' : '', !gross ? 'gross_premium' : ''].filter(Boolean))
  );

  // IBNR dahil gerceklesmis hasar: IBNR kolonu YOKSA hesaplanmaz, TAHMIN EDILMEZ.
  const ibnrDef = kpi('INCURRED_CLAIMS_WITH_IBNR');
  sonuclar.push(
    incurred === null || !ibnr
      ? bulunamadi(ibnrDef, [paid ? '' : 'claim_paid', reserve ? '' : 'outstanding_reserve', ibnr ? '' : 'ibnr_reserve'].filter(Boolean))
      : sonuc(ibnrDef, incurred + ibnr.total, ibnr.count)
  );

  /**
   * NET hasar/prim orani brut oranla AYNI SEY DEGILDIR.
   *
   * Reasurans korumasi guclu bir portfoyde brut oran kotu, net oran iyi
   * olabilir; ikisini karistirmak teknik sonucu yanlis okumaktir.
   */
  const netDef = kpi('NET_LOSS_RATIO');
  if (incurred === null || !gross || !ceded || !cededClaim) {
    sonuclar.push(
      bulunamadi(netDef, [
        paid ? '' : 'claim_paid',
        gross ? '' : 'gross_premium',
        ceded ? '' : 'ceded_premium',
        cededClaim ? '' : 'ceded_claim'
      ].filter(Boolean))
    );
  } else {
    const netPrim = gross.total - ceded.total;
    const netHasar = incurred - cededClaim.total;
    sonuclar.push(
      netPrim === 0
        ? { ...sonuc(netDef, null, rows.length), unavailableReason: 'Net prim sıfır; oran hesaplanamaz.' }
        : sonuc(netDef, netHasar / netPrim, rows.length)
    );
  }

  sonuclar.push(
    oran(kpi('AVERAGE_POLICY_PREMIUM'), gross ? gross.total : null, policyCount, policyCount ?? 0,
      [!gross ? 'gross_premium' : '', policyCount === null ? 'policy_number' : ''].filter(Boolean))
  );

  // BES — prim DEGIL katki payi; hasar/prim hesabina GIRMEZ.
  const besDef = kpi('PENSION_CONTRIBUTION_TOTAL');
  sonuclar.push(
    !contribution
      ? bulunamadi(besDef, ['pension_contribution'])
      : sonuc(besDef, contribution.total + (stateContribution ? stateContribution.total : 0), contribution.count)
  );
  sonuclar.push(
    fundValue
      ? sonuc(kpi('PENSION_FUND_VALUE_TOTAL'), fundValue.total, fundValue.count)
      : bulunamadi(kpi('PENSION_FUND_VALUE_TOTAL'), ['pension_fund_value'])
  );

  const currencyIndex = idx('currency');
  const currencies = currencyIndex === null ? [] : rows.map(row => row[currencyIndex]?.trim().toUpperCase() ?? '');
  const currencyProblem = currencyIndex !== null && (currencies.some(value => !value) || new Set(currencies).size > 1)
    ? 'Para birimleri eksik veya karışık; kur dönüşümü olmadan parasal toplam ve oran hesaplanamaz.' : null;
  return sonuclar.map(result => {
    const definition = kpi(result.id);
    const dependencies = [...definition.requires];
    if (['EARNED_PREMIUM', 'UNEARNED_PREMIUM_RESERVE', 'LOSS_RATIO'].includes(result.id) && idx('earned_premium') !== null) dependencies.push('earned_premium');
    if (['LOSS_RATIO', 'NET_LOSS_RATIO', 'CLAIM_SEVERITY', 'INCURRED_CLAIMS'].includes(result.id)) dependencies.push('outstanding_reserve');
    const problems = dependencies.map(field => aggregation.problems.get(field)).filter(Boolean);
    if (turetilmis && turetilmis.excluded > 0 && ['EARNED_PREMIUM', 'UNEARNED_PREMIUM_RESERVE', 'LOSS_RATIO'].includes(result.id)) {
      problems.push(`${turetilmis.excluded} poliçenin dönem bilgisi eksik/geçersiz; kısmi kazanılmış prim portföy toplamı sayılmadı.`);
    }
    if (currencyProblem && (result.unit === 'currency' || (result.unit === 'ratio' && result.id !== 'CLAIM_FREQUENCY'))) problems.push(currencyProblem);
    return problems.length === 0 ? result : { ...result, value: null, sampleSize: 0, numeratorValue: undefined, denominatorValue: undefined, unavailableReason: [...new Set(problems)].join(' ') };
  });
}
