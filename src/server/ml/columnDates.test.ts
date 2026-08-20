/**
 * Tarih kolonlarında gün/ay sırasının kolon bütünüyle çözülmesi.
 *
 * Bu, gerçek veriyle ölçülmüş bir gerekliliktir. 1000 satırlık halka açık bir
 * perakende dosyası (aa/gg/yyyy biçimli, Ocak–Mart 2019) satır satır
 * çözüldüğünde 373 tarih yanlış okunuyordu: üç aylık veri on iki aya
 * yayılıyor, gösterge panelindeki tarih aralığı, aylık eğilim ve tahmin
 * serisi bu uydurma aylara göre kuruluyordu.
 *
 * Aynı düzeltme Python tarafında (`infer_dayfirst`) yapılmıştı; TypeScript
 * tarafı geride kalmıştı. İki taraf artık aynı kuralı uyguluyor.
 */

import { describe, expect, it } from 'vitest';
import { columnToDates, formatDateOnly, inferDateOrder, parseDateWithOrder, parseFlexibleDate } from './parser';

const iso = (date: Date | null) => (date ? formatDateOnly(date) : null);

describe('Tarih kolonu sıralaması', () => {
  it('ilk bileşen 12yi aşıyorsa gün öndedir', () => {
    expect(inferDateOrder(['05.01.2026', '14.02.2026', '03.03.2026'])).toBe('dayfirst');
  });

  it('ikinci bileşen 12yi aşıyorsa ay öndedir', () => {
    expect(inferDateOrder(['1/5/2019', '1/27/2019', '3/8/2019'])).toBe('monthfirst');
  });

  it('hiçbir satır ayırt etmiyorsa karar verilemez', () => {
    expect(inferDateOrder(['01/02/2026', '03/04/2026'])).toBe('unknown');
  });

  it('iki bileşen de 12yi aşıyorsa kolon tutarsızdır ve karar verilmez', () => {
    // Tek bir yorum bütün satırları doğru çözemez. Uydurma bir karar vermek
    // yerine belirsizliği koruyup kaybı görünür bırakıyoruz.
    expect(inferDateOrder(['25/01/2026', '01/25/2026'])).toBe('unknown');
  });

  it('kolon kararı tek tek değerlerin görünüşünü ezer', () => {
    // "3/12/2019" ay-önde bir kolonda 12 Mart'tır, 3 Aralık değil.
    expect(iso(parseDateWithOrder('3/12/2019', 'monthfirst'))).toBe('2019-03-12');
    expect(iso(parseDateWithOrder('3/12/2019', 'dayfirst'))).toBe('2019-12-03');
  });

  it('aa/gg/yyyy bir kolonun tamamını doğru aylara dağıtır', () => {
    // Ocak: 3 kayıt, Şubat: 1, Mart: 2 — hepsi ay-önde biçimde.
    const kolon = ['1/5/2019', '1/27/2019', '1/9/2019', '2/8/2019', '3/12/2019', '3/30/2019'];
    const aylar = columnToDates(kolon).map((date) => (date ? date.getMonth() + 1 : null));
    expect(aylar).toEqual([1, 1, 1, 2, 3, 3]);

    // Ölçüldü: satır satır okuyan sürüm "3/12/2019" değerini Aralık sayıyordu.
    expect(parseFlexibleDate('3/12/2019')!.getMonth() + 1).toBe(12);
  });

  it('gg.aa.yyyy Türkçe kolonu bozmadan çözer', () => {
    const kolon = ['05.01.2026', '14.02.2026', '28.03.2026'];
    expect(columnToDates(kolon).map(iso)).toEqual(['2026-01-05', '2026-02-14', '2026-03-28']);
  });

  it('ISO değerler kolon kararından etkilenmez', () => {
    expect(iso(parseDateWithOrder('2026-03-12', 'monthfirst'))).toBe('2026-03-12');
    expect(iso(parseDateWithOrder('2026-03-12', 'dayfirst'))).toBe('2026-03-12');
  });

  it('takvimde olmayan tarihi reddeder', () => {
    expect(parseDateWithOrder('2/30/2026', 'monthfirst')).toBeNull();
    expect(columnToDates(['31/02/2026', '15/01/2026'])[0]).toBeNull();
  });

  it('tarih olmayan değeri tarihe çevirmez', () => {
    expect(columnToDates(['Temsilci-17', 'URN-100', '', '12'])).toEqual([null, null, null, null]);
  });
});
