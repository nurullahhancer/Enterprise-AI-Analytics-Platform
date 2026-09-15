/**
 * BOYUT KIRILIMI VE DAGITIM ORANI DENETIMI.
 *
 * Logo bir gideri/geliri tek bir hesaba yazmakla kalmaz; onu analiz boyutu,
 * proje, bolum gibi eksenlere YUZDEYLE dagitir. Kolonlari `semanticRegistry`
 * tanir (bkz. `logoAnalizBoyutu.test.ts`), ama tanimak tek basina bir sey
 * hesaplamaz -- bu modul o kolonlari sayiya cevirir.
 *
 * IKI AYRI IS YAPAR, cunku Logo verisi iki ayri sekilde gelir:
 *
 *   1. BOYUT KIRILIMI (`boyutKirilimiCikar`) - tutar kolonu ile boyut kolonu
 *      AYNI dosyadaysa (muhasebe fisi dokumu, mizan, fatura listesi) tutarlar
 *      boyuta gore gruplanir.
 *
 *   2. DAGITIM ORANI DENETIMI (`dagitimOraniDenetle`) - Logo'nun "Analiz
 *      Detaylari" aktarim sablonlarinda TUTAR KOLONU YOKTUR; dosya yalnizca
 *      fis/satir kimligi, boyut ve oran tasir. Tutar ana fis dosyasindadir.
 *      O dosyadan para hesaplanamaz, ama bir sey denetlenebilir: bir satirin
 *      oranlari %100 etmelidir. Logo etmeyen aktarimi reddeder; kullanicinin
 *      bunu yuklemeden once gormesi gerekir.
 *
 * UYDURMA YOK: tutar kolonu yoksa `tutar` alani `null` doner, sifir DEGIL.
 * Sifir "bu boyuta hic para gitmemis" demek olurdu.
 */

import { columnToNumbers } from '../ml/parser';
import { semanticColumnIndex } from '../intelligence/semanticMapper';
import type { SemanticColumnMapping } from '../intelligence/types';

/**
 * Kirilim yapilabilecek boyutlar, ONCELIK sirasiyla.
 *
 * Sira raporda hangi kirilimin once gosterilecegini belirler. Basa Logo'nun
 * analiz/proje eksenleri konuldu: sablonlarin YEDISINDE birden bulunuyorlar,
 * yani Logo kullanan bir sirkette dogal kirilim once bunlardir.
 */
export const BOYUT_ALANLARI = [
  'analiz_boyutu',
  'proje_kodu',
  'proje_aktivite',
  'bolum',
  'organizasyonel_birim',
  'grup_kodu',
  'ozel_kod',
  'kategori'
] as const;

export type BoyutAlani = (typeof BOYUT_ALANLARI)[number];

export interface BoyutDilimi {
  /** Kolondaki HAM deger. Kod listesine zorlanmaz. */
  key: string;
  /** Deger bos: satir bir boyuta atanmamis. Ayri grup, sessizce dagitilmaz. */
  atanmamis: boolean;
  /** Tutar kolonu yoksa `null`. */
  tutar: number | null;
  satirSayisi: number;
  /** Dilimin toplam icindeki payi (0-1). Toplam sifir ya da yoksa `null`. */
  pay: number | null;
}

export interface BoyutKirilimi {
  boyut: BoyutAlani;
  label: string;
  /** Boyutun okundugu ham kolon adi. */
  kolon: string;
  /** Tutarin okundugu kolon(lar); tutar kolonu yoksa `null`. */
  tutarKaynagi: string | null;
  /**
   * Tutar nasil olculdu.
   *
   * `net_hareket`  borc eksi alacak (yevmiye/mizan)
   * `matrah`       KDV haric tutar
   * `brut`         genel toplam
   * `sayisal`      jenerik sayisal kolon
   * `yok`          tutar kolonu bulunamadi; yalnizca satir sayisi uretildi
   */
  olcu: 'net_hareket' | 'matrah' | 'brut' | 'sayisal' | 'yok';
  /** Dagitim orani kolonu bulundu ve tutarlara uygulandi. */
  oranUygulandi: boolean;
  /** Tutara gore azalan; tutar yoksa satir sayisina gore. */
  dilimler: BoyutDilimi[];
  toplam: number | null;
  satirSayisi: number;
}

function metin(row: string[], index: number): string {
  if (index < 0) return '';
  return String(row[index] ?? '').trim();
}

/**
 * Tutar kolonunu secer.
 *
 * SIRA GEREKCELI: borc/alacak ikilisi varsa dosya bir yevmiye/mizandir ve tek
 * dogru olcu NET HAREKETTIR. Yoksa MATRAH brut toplamdan once gelir, cunku KDV
 * ne gider ne gelirdir -- devlete aktarilan bir gecis kalemidir. Masraf merkezi
 * analizinde brut kullanilirsa her dilim KDV orani kadar sisip birbirleriyle
 * farkli oranlarda kiyaslanir hale gelir.
 */
function tutarKolonu(
  mapping: SemanticColumnMapping,
  rawHeaders: string[]
): { olcu: BoyutKirilimi['olcu']; kaynak: string | null; borc: number; alacak: number; tek: number } {
  const borc = semanticColumnIndex(mapping, 'debit', rawHeaders);
  const alacak = semanticColumnIndex(mapping, 'credit', rawHeaders);
  if (borc >= 0 && alacak >= 0) {
    return {
      olcu: 'net_hareket',
      kaynak: `${rawHeaders[borc]} - ${rawHeaders[alacak]}`,
      borc,
      alacak,
      tek: -1
    };
  }
  for (const [alan, olcu] of [['net_amount', 'matrah'], ['gross_amount', 'brut'], ['amount', 'sayisal']] as const) {
    const idx = semanticColumnIndex(mapping, alan, rawHeaders);
    if (idx >= 0) return { olcu, kaynak: rawHeaders[idx], borc: -1, alacak: -1, tek: idx };
  }
  return { olcu: 'yok', kaynak: null, borc: -1, alacak: -1, tek: -1 };
}

function alanEtiketi(mapping: SemanticColumnMapping, alan: string, varsayilan: string): string {
  return mapping.fields.find((f) => f.field === alan)?.label ?? varsayilan;
}

/**
 * Taninan her boyut icin kirilim uretir.
 *
 * `rawHeaders` ham baslik satiri, `rows` basliksiz veri satirlaridir.
 * Eslenmemis boyut icin kirilim URETILMEZ; dizide yer almaz.
 */
export function boyutKirilimiCikar(
  rawHeaders: string[],
  rows: string[][],
  mapping: SemanticColumnMapping | null | undefined
): BoyutKirilimi[] {
  if (!mapping || rows.length === 0) return [];

  const tutar = tutarKolonu(mapping, rawHeaders);
  /**
   * SAYILAR KOLON DUZEYINDE cozulur. Satir satir cozmek "1.234"u bir satirda
   * 1,234 baska satirda 1234 okumaya acik birakirdi (bkz. `parser.ts`).
   */
  const borcDegerleri = tutar.borc >= 0 ? columnToNumbers(rows.map((r) => String(r[tutar.borc] ?? ''))) : null;
  const alacakDegerleri = tutar.alacak >= 0 ? columnToNumbers(rows.map((r) => String(r[tutar.alacak] ?? ''))) : null;
  const tekDegerler = tutar.tek >= 0 ? columnToNumbers(rows.map((r) => String(r[tutar.tek] ?? ''))) : null;

  const oranIdx = semanticColumnIndex(mapping, 'dagitim_orani', rawHeaders);
  const oranlar = oranIdx >= 0 ? columnToNumbers(rows.map((r) => String(r[oranIdx] ?? ''))) : null;

  const sonuc: BoyutKirilimi[] = [];
  for (const boyut of BOYUT_ALANLARI) {
    const idx = semanticColumnIndex(mapping, boyut, rawHeaders);
    if (idx < 0) continue;

    const gruplar = new Map<string, { tutar: number; satir: number; gecerliTutar: boolean }>();
    rows.forEach((row, i) => {
      const key = metin(row, idx);
      const grup = gruplar.get(key) ?? { tutar: 0, satir: 0, gecerliTutar: false };
      grup.satir += 1;

      let deger: number | null = null;
      if (borcDegerleri && alacakDegerleri) deger = (borcDegerleri[i] ?? 0) - (alacakDegerleri[i] ?? 0);
      else if (tekDegerler) deger = tekDegerler[i];

      if (deger !== null) {
        /**
         * DAGITIM ORANI YUZDEDIR. Oran kolonu varsa satirin tutari o boyuta
         * TAMAMEN degil, orani kadar yazilir; aksi halde ayni tutar birden
         * cok boyuta tam yazilip toplam gercek tutari asar.
         */
        const oran = oranlar ? oranlar[i] : null;
        grup.tutar += oranlar ? deger * ((oran ?? 0) / 100) : deger;
        grup.gecerliTutar = true;
      }
      gruplar.set(key, grup);
    });

    const tutarVar = tutar.olcu !== 'yok';
    const toplam = tutarVar ? [...gruplar.values()].reduce((a, g) => a + g.tutar, 0) : null;
    const dilimler: BoyutDilimi[] = [...gruplar.entries()].map(([key, g]) => ({
      key,
      atanmamis: key === '',
      tutar: tutarVar && g.gecerliTutar ? g.tutar : null,
      satirSayisi: g.satir,
      pay: tutarVar && toplam !== null && toplam !== 0 ? g.tutar / toplam : null
    }));
    dilimler.sort((a, b) =>
      a.tutar !== null && b.tutar !== null ? Math.abs(b.tutar) - Math.abs(a.tutar) : b.satirSayisi - a.satirSayisi
    );

    sonuc.push({
      boyut,
      label: alanEtiketi(mapping, boyut, boyut),
      kolon: rawHeaders[idx],
      tutarKaynagi: tutar.kaynak,
      olcu: tutar.olcu,
      oranUygulandi: oranlar !== null && tutarVar,
      dilimler,
      toplam,
      satirSayisi: rows.length
    });
  }
  return sonuc;
}

export interface DagitimIhlali {
  /** Fis kimligi ve varsa satir numarasi. */
  fis: string;
  satir: string;
  toplamOran: number;
  parcaSayisi: number;
}

export interface DagitimDenetimi {
  uygulanabilir: boolean;
  /** Uygulanamiyorsa HANGI kolonun eksik oldugunu soyler. */
  gerekce?: string;
  /** Gruplama neye gore yapildi. */
  gruplama: 'fis_ve_satir' | 'fis';
  grupSayisi: number;
  /** Yuzde 100 etmeyen gruplar. */
  ihlaller: DagitimIhlali[];
}

/**
 * ORAN TOPLAMI YUZDE 100 DENETIMI.
 *
 * Tolerans 0,02'dir ve bu bir yuvarlama payidir: uc esit parcali bir dagitimda
 * kullanici 33,33 + 33,33 + 33,33 = 99,99 yazar. Gercek bir hatayi (50 + 30 =
 * 80 gibi) hala yakalar. Daha genis bir tolerans hatayi kacirir, daha dar
 * olani her ucluye yanlis alarm verirdi.
 */
const ORAN_TOLERANSI = 0.02;

export function dagitimOraniDenetle(
  rawHeaders: string[],
  rows: string[][],
  mapping: SemanticColumnMapping | null | undefined
): DagitimDenetimi {
  const bos: DagitimDenetimi = { uygulanabilir: false, gruplama: 'fis', grupSayisi: 0, ihlaller: [] };
  if (!mapping) return { ...bos, gerekce: 'Semantik eşleme yok.' };

  const oranIdx = semanticColumnIndex(mapping, 'dagitim_orani', rawHeaders);
  if (oranIdx < 0) return { ...bos, gerekce: 'Dağıtım oranı kolonu bulunamadı.' };

  const fisIdx =
    [
      semanticColumnIndex(mapping, 'journal_entry_no', rawHeaders),
      semanticColumnIndex(mapping, 'document_id', rawHeaders)
    ].find((i) => i >= 0) ?? -1;
  if (fisIdx < 0) {
    return { ...bos, gerekce: 'Fiş/belge numarası kolonu bulunamadı; oranlar hangi belgeye ait bilinemiyor.' };
  }

  const satirIdx = semanticColumnIndex(mapping, 'satir_numarasi', rawHeaders);
  const oranlar = columnToNumbers(rows.map((r) => String(r[oranIdx] ?? '')));

  const gruplar = new Map<string, { toplam: number; adet: number; fis: string; satir: string }>();
  rows.forEach((row, i) => {
    const oran = oranlar[i];
    if (oran === null) return;
    const fis = metin(row, fisIdx);
    const satir = metin(row, satirIdx);
    const key = `${fis} ${satir}`;
    const grup = gruplar.get(key) ?? { toplam: 0, adet: 0, fis, satir };
    grup.toplam += oran;
    grup.adet += 1;
    gruplar.set(key, grup);
  });

  const ihlaller = [...gruplar.values()]
    .filter((g) => Math.abs(g.toplam - 100) > ORAN_TOLERANSI)
    .map((g) => ({ fis: g.fis, satir: g.satir, toplamOran: g.toplam, parcaSayisi: g.adet }))
    .sort((a, b) => Math.abs(b.toplamOran - 100) - Math.abs(a.toplamOran - 100));

  return {
    uygulanabilir: true,
    gruplama: satirIdx >= 0 ? 'fis_ve_satir' : 'fis',
    grupSayisi: gruplar.size,
    ihlaller
  };
}
