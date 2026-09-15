/**
 * MUHASEBE METRİK KAYIT DEFTERİ.
 *
 * ── NEDEN TEK MERKEZ ────────────────────────────────────────────────────────
 *
 * Muhasebe hesapları bugüne kadar ÜÇ AYRI YERE dağılmıştı: `buildDatasetSummary`
 * (pano toplamı), `analyzeFinancialDataset` (finansal motor) ve `maliOzet`
 * (hesap planı özeti). Aynı sayı iki yerden farklı çıkabiliyordu ve bu oturumda
 * bulunan hataların SINIFI tam olarak buydu:
 *
 *   - İade faturası bir yerde düşülüyor, ötekinde toplanıyordu.
 *   - Hasar/prim oranında payda (yazılan mı, kazanılmış mı) yazılı değildi.
 *   - Aynı dosya iki kez yüklenince toplamlar iki katına çıkıyordu.
 *
 * Üçü de "formül tek yerde tanımlı değil" probleminin belirtisiydi. Bu modül
 * sigorta KPI katmanındaki deseni birebir izler: her metrik KENDİ formülünü,
 * gerekli alanlarını ve uyarısını BEYAN EDER.
 *
 * ── SÖZLEŞME ────────────────────────────────────────────────────────────────
 *
 * 1. Hesaplanamayan metrik `null` döner ve NEDENİNİ söyler. Tahmin üretilmez.
 * 2. `formula` alanı insan okunur ve arayüzde AYNEN gösterilir; kullanıcı hangi
 *    sayının nasıl çıktığını görebilmelidir.
 * 3. `caveat` boş bırakılmaz — her metriğin yaygın bir yanlış anlaması vardır.
 * 4. Sayılar KOLON BAZINDA çözülür (`columnToNumbers`); değer bazında okumak
 *    `1.234` gibi değerlerde bin kat hata üretir.
 */

import { columnToDates, columnToNumbers } from '../ml/parser';
import { resolveFinancialDocuments } from '../shared/financialDocument';
import { semanticColumnIndex } from './semanticMapper';
import type { SemanticColumnMapping } from './types';

export type MuhasebeKpiId =
  | 'BRUT_SATIS'
  | 'NET_SATIS'
  | 'TOPLAM_KDV'
  | 'TEVKIFAT_TOPLAMI'
  | 'ODENECEK_KDV'
  | 'ACIK_BAKIYE'
  | 'VADESI_GECMIS'
  | 'VADESI_GECMEMIS'
  | 'BORC_ALACAK_FARKI'
  | 'BELGE_SAYISI';

export interface MuhasebeKpiDefinition {
  id: MuhasebeKpiId;
  label: string;
  /** İnsan okunur formül; raporda ve arayüzde AYNEN gösterilir. */
  formula: string;
  unit: 'currency' | 'count';
  /** Hesap için ZORUNLU kanonik alanlar. */
  requires: string[];
  owner: 'muhasebe' | 'finans';
  /** Yaygın yanlış anlamayı önleyen not; boş bırakılmaz. */
  caveat: string;
}

export const MUHASEBE_KPI_TANIMLARI: MuhasebeKpiDefinition[] = [
  {
    id: 'BRUT_SATIS',
    label: 'Brüt Satış',
    formula: 'Σ belge tutarı (iade belgeleri HARİÇ)',
    unit: 'currency',
    requires: ['gross_amount'],
    owner: 'muhasebe',
    caveat: 'İade faturaları bu toplama girmez; net satış için ayrıca düşülürler.'
  },
  {
    id: 'NET_SATIS',
    label: 'Net Belge Tutarı (KDV dahil)',
    formula: 'brüt satış − iade belgeleri − indirim tutarı',
    unit: 'currency',
    requires: ['gross_amount'],
    owner: 'muhasebe',
    caveat: 'İade bir belge TÜRÜDÜR, eksi tutar değildir. Ciroya eklenirse hasılat olduğundan fazla görünür.'
  },
  {
    id: 'TOPLAM_KDV',
    label: 'Toplam KDV',
    formula: 'Σ KDV tutarı (iade vergileri düşülür)',
    unit: 'currency',
    requires: ['tax_amount'],
    owner: 'muhasebe',
    caveat: 'Tevkifat dahildir. Belge vergilerinin toplamıdır; hesaplanan ve indirilecek KDV ayrımı veya beyan hesabı değildir.'
  },
  {
    id: 'TEVKIFAT_TOPLAMI',
    label: 'Tevkifat Toplamı',
    formula: 'Σ tevkifat tutarı',
    unit: 'currency',
    requires: ['tevkifat'],
    owner: 'muhasebe',
    caveat: 'Tevkifat KDV’nin ALICI tarafından beyan edilen kısmıdır; satıcı bu tutarı tahsil etmez.'
  },
  {
    id: 'ODENECEK_KDV',
    label: 'Tevkifat Sonrası Belge KDV’si',
    formula: 'toplam KDV − tevkifat',
    unit: 'currency',
    requires: ['tax_amount'],
    owner: 'muhasebe',
    caveat: 'Beyan hesabı değildir. Tevkifat kolonu yoksa bu indirim doğrulanamaz; sonuç toplam belge KDV’si ile aynıdır.'
  },
  {
    id: 'ACIK_BAKIYE',
    label: 'Açık Bakiye',
    formula: 'Σ kalan/açık tutar',
    unit: 'currency',
    requires: ['open_amount'],
    owner: 'finans',
    caveat: 'Belgenin ödenmemiş kısmıdır; hesabın yürüyen bakiyesi (ekstre bakiyesi) ile aynı şey değildir.'
  },
  {
    id: 'VADESI_GECMIS',
    label: 'Vadesi Geçmiş',
    formula: 'Σ açık tutar (vade < ölçüm tarihi)',
    unit: 'currency',
    requires: ['open_amount', 'due_date'],
    owner: 'finans',
    caveat: 'Vadesi bugün olan belge GEÇMİŞ SAYILMAZ. Vade kolonu olmayan satırlar hesaba girmez.'
  },
  {
    id: 'VADESI_GECMEMIS',
    label: 'Vadesi Gelmemiş',
    formula: 'Σ açık tutar (vade ≥ ölçüm tarihi)',
    unit: 'currency',
    requires: ['open_amount', 'due_date'],
    owner: 'finans',
    caveat: 'Gelecek vadeli tutardır; tahsilat gecikmesi göstergesi değildir.'
  },
  {
    id: 'BORC_ALACAK_FARKI',
    label: 'Borç–Alacak Farkı',
    formula: 'Σ borç − Σ alacak',
    unit: 'currency',
    requires: ['debit', 'credit'],
    owner: 'muhasebe',
    caveat: 'Çift taraflı kayıtta SIFIR olmalıdır. Sıfırdan farklıysa dosyada eksik ya da fazla satır vardır.'
  },
  {
    id: 'BELGE_SAYISI',
    label: 'Belge Sayısı',
    formula: 'benzersiz belge numarası adedi',
    unit: 'count',
    requires: ['document_id'],
    owner: 'muhasebe',
    caveat: 'Kalem bazlı dosyalarda satır sayısından AZDIR; bir belge birden çok satır taşıyabilir.'
  }
];

export interface MuhasebeKpiResult {
  id: MuhasebeKpiId;
  label: string;
  formula: string;
  unit: MuhasebeKpiDefinition['unit'];
  owner: MuhasebeKpiDefinition['owner'];
  caveat: string;
  /** Hesaplanamadıysa `null`; asla tahmin üretilmez. */
  value: number | null;
  unavailableReason?: string;
  /** Hesaba giren satır sayısı. */
  sampleSize: number;
  /**
   * Yalnızca tevkifata bağlı metrikler: tevkifat kolonu var mıydı?
   * Yoksa sonuç eksik olabilir ve kullanıcı bunu BİLMELİDİR.
   */
  basis?: 'tevkifat_dahil' | 'tevkifat_kolonu_yok';
}

/**
 * İADE BELGESİ TESPİTİ — `pipeline.ts` ile AYNI kural.
 *
 * Muhasebede iade, satışı tersine çeviren bir BELGEDİR. Kural iki yerde ayrı
 * yazılırsa biri güncellenip öteki unutulur; bu modülün var oluş sebebi de o.
 * Tutar ZATEN NEGATİFSE çevrilmez — birçok sistem iadeyi eksi işaretli verir.
 */
const yuvarla = (v: number) => Math.round(v * 100) / 100;

/**
 * Tanınmış kanonik alanlardan muhasebe metriklerini üretir.
 *
 * `measurementDate` vade karşılaştırmasının referansıdır; varsayılan bugündür.
 */
export function computeMuhasebeKpis(
  headers: string[],
  rows: string[][],
  mapping: SemanticColumnMapping,
  measurementDate: string = new Date().toISOString()
): MuhasebeKpiResult[] {
  const idx = (key: string): number | null => {
    const konum = semanticColumnIndex(mapping, key, headers);
    return konum >= 0 ? konum : null;
  };
  const sayilar = (konum: number | null): Array<number | null> =>
    konum === null ? [] : columnToNumbers(rows.map((satir) => satir[konum] ?? ''));

  const brutIdx = idx('gross_amount');
  const kdvIdx = idx('tax_amount');
  const tevkifatIdx = idx('tevkifat');
  const indirimIdx = idx('indirim_tutari');
  const acikIdx = idx('open_amount');
  const vadeIdx = idx('due_date');
  const borcIdx = idx('debit');
  const alacakIdx = idx('credit');
  const belgeIdx = idx('document_id');
  const turIdx = idx('document_type');

  const brut = sayilar(brutIdx);
  const kdv = sayilar(kdvIdx);
  const tevkifat = sayilar(tevkifatIdx);
  const indirim = sayilar(indirimIdx);
  const acik = sayilar(acikIdx);
  const borc = sayilar(borcIdx);
  const alacak = sayilar(alacakIdx);
  const vadeler = vadeIdx === null ? [] : columnToDates(rows.map((satir) => satir[vadeIdx] ?? ''));

  const olcum = new Date(measurementDate);
  const olcumGun = Number.isFinite(olcum.getTime())
    ? Date.UTC(olcum.getUTCFullYear(), olcum.getUTCMonth(), olcum.getUTCDate())
    : Date.now();

  const documentResolution = resolveFinancialDocuments(headers, rows, turIdx === null ? null : headers[turIdx]);
  const iade = documentResolution.kinds.map((kind) => kind === 'salesReturns' || kind === 'purchaseReturns');
  const signed = (values: Array<number | null>) => values.map((value, i) => value === null ? null : iade[i] ? -Math.abs(value) : value);

  const topla = (degerler: Array<number | null>, suzgec?: (i: number) => boolean) => {
    let toplam = 0;
    let adet = 0;
    for (let i = 0; i < degerler.length; i++) {
      const v = degerler[i];
      if (v === null || v === undefined) continue;
      if (suzgec && !suzgec(i)) continue;
      toplam += v;
      adet += 1;
    }
    return { toplam, adet };
  };

  const bulunamadi = (tanim: MuhasebeKpiDefinition, eksik: string[]): MuhasebeKpiResult => ({
    id: tanim.id,
    label: tanim.label,
    formula: tanim.formula,
    unit: tanim.unit,
    owner: tanim.owner,
    caveat: tanim.caveat,
    value: null,
    unavailableReason: `Hesaplanamadı: ${eksik.join(', ')} alanı eşleşmedi.`,
    sampleSize: 0
  });

  const sonuc = (
    tanim: MuhasebeKpiDefinition,
    value: number | null,
    sampleSize: number,
    basis?: MuhasebeKpiResult['basis']
  ): MuhasebeKpiResult => ({
    id: tanim.id,
    label: tanim.label,
    formula: tanim.formula,
    unit: tanim.unit,
    owner: tanim.owner,
    caveat: tanim.caveat,
    value: value === null ? null : yuvarla(value),
    sampleSize,
    ...(basis ? { basis } : {})
  });

  const tanim = (id: MuhasebeKpiId) => MUHASEBE_KPI_TANIMLARI.find((t) => t.id === id)!;
  const cikti: MuhasebeKpiResult[] = [];

  // ── Satış ─────────────────────────────────────────────────────────────────
  const brutDef = tanim('BRUT_SATIS');
  if (brutIdx === null) cikti.push(bulunamadi(brutDef, ['gross_amount']));
  else {
    const { toplam, adet } = topla(brut, (i) => !iade[i]);
    cikti.push(sonuc(brutDef, toplam, adet));
  }

  const netDef = tanim('NET_SATIS');
  if (brutIdx === null) cikti.push(bulunamadi(netDef, ['gross_amount']));
  else {
    const net = topla(signed(brut));
    const indirimToplam = indirimIdx === null ? { toplam: 0, adet: 0 } : topla(indirim);
    cikti.push(sonuc(netDef, net.toplam - indirimToplam.toplam, net.adet));
  }

  // ── KDV ───────────────────────────────────────────────────────────────────
  const kdvDef = tanim('TOPLAM_KDV');
  if (kdvIdx === null) cikti.push(bulunamadi(kdvDef, ['tax_amount']));
  else {
    const { toplam, adet } = topla(signed(kdv));
    cikti.push(sonuc(kdvDef, toplam, adet));
  }

  const tevDef = tanim('TEVKIFAT_TOPLAMI');
  if (tevkifatIdx === null) cikti.push(bulunamadi(tevDef, ['tevkifat']));
  else {
    const { toplam, adet } = topla(signed(tevkifat));
    cikti.push(sonuc(tevDef, toplam, adet));
  }

  const odenecekDef = tanim('ODENECEK_KDV');
  if (kdvIdx === null) cikti.push(bulunamadi(odenecekDef, ['tax_amount']));
  else {
    const kdvToplam = topla(signed(kdv));
    const tevToplam = tevkifatIdx === null ? { toplam: 0, adet: 0 } : topla(signed(tevkifat));
    cikti.push(sonuc(
      odenecekDef,
      kdvToplam.toplam - tevToplam.toplam,
      kdvToplam.adet,
      tevkifatIdx === null ? 'tevkifat_kolonu_yok' : 'tevkifat_dahil'
    ));
  }

  // ── Alacak / vade ─────────────────────────────────────────────────────────
  const acikDef = tanim('ACIK_BAKIYE');
  if (acikIdx === null) cikti.push(bulunamadi(acikDef, ['open_amount']));
  else {
    const { toplam, adet } = topla(acik);
    cikti.push(sonuc(acikDef, toplam, adet));
  }

  const gecmisDef = tanim('VADESI_GECMIS');
  const gelmemisDef = tanim('VADESI_GECMEMIS');
  if (acikIdx === null || vadeIdx === null) {
    const eksik = [acikIdx === null ? 'open_amount' : '', vadeIdx === null ? 'due_date' : ''].filter(Boolean);
    cikti.push(bulunamadi(gecmisDef, eksik));
    cikti.push(bulunamadi(gelmemisDef, eksik));
  } else {
    const vadeGunu = (i: number): number | null => {
      const d = vadeler[i];
      return d ? Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) : null;
    };
    // Vadesi BUGUN olan belge gecmis SAYILMAZ; kiyas kati kucuktur.
    const gecmis = topla(acik, (i) => { const g = vadeGunu(i); return g !== null && g < olcumGun; });
    const gelmemis = topla(acik, (i) => { const g = vadeGunu(i); return g !== null && g >= olcumGun; });
    cikti.push(sonuc(gecmisDef, gecmis.toplam, gecmis.adet));
    cikti.push(sonuc(gelmemisDef, gelmemis.toplam, gelmemis.adet));
  }

  // ── Denklik ───────────────────────────────────────────────────────────────
  const denklikDef = tanim('BORC_ALACAK_FARKI');
  if (borcIdx === null || alacakIdx === null) {
    cikti.push(bulunamadi(denklikDef, [borcIdx === null ? 'debit' : '', alacakIdx === null ? 'credit' : ''].filter(Boolean)));
  } else {
    const b = topla(borc);
    const a = topla(alacak);
    cikti.push(sonuc(denklikDef, b.toplam - a.toplam, Math.max(b.adet, a.adet)));
  }

  // ── Belge sayısı ──────────────────────────────────────────────────────────
  const belgeDef = tanim('BELGE_SAYISI');
  if (belgeIdx === null) cikti.push(bulunamadi(belgeDef, ['document_id']));
  else {
    const kume = new Set<string>();
    for (const satir of rows) {
      const v = String(satir[belgeIdx] ?? '').trim();
      if (v) kume.add(v);
    }
    cikti.push(sonuc(belgeDef, kume.size, kume.size));
  }

  const directionDependent = new Set<MuhasebeKpiId>(['BRUT_SATIS', 'NET_SATIS', 'TOPLAM_KDV', 'TEVKIFAT_TOPLAMI', 'ODENECEK_KDV']);
  return documentResolution.conflictingRows.length === 0 ? cikti : cikti.map((result) => directionDependent.has(result.id)
    ? { ...result, value: null, sampleSize: 0, unavailableReason: 'Hesaplanamadı: belge türü kolonları farklı yön gösteriyor; eşlemeyi düzeltin.' }
    : result);
}
