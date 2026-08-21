import { describe, it, expect } from 'vitest';
import { databaseTimestampMs, isAfter } from './dbTime';

/**
 * Bu testlerin varlık sebebi somut bir üretim hatasıdır: konnektör senkron
 * kilidi `sync_lease_expires_at > nowIso` diye denetleniyordu. SQLite kolonu
 * metin döndürdüğü için testler geçiyor, PostgreSQL `Date` döndürdüğü için
 * denetim üretimde DAİMA `false` veriyordu — yani kilit hiç kilitlemiyordu.
 */
describe('veritabanı zaman damgası karşılaştırması', () => {
  const ref = Date.UTC(2026, 7, 21, 8, 0, 0);

  it('PostgreSQL Date nesnesini doğru karşılaştırır', () => {
    expect(isAfter(new Date(Date.UTC(2026, 7, 21, 9, 0, 0)), ref)).toBe(true);
    expect(isAfter(new Date(Date.UTC(2026, 7, 21, 7, 0, 0)), ref)).toBe(false);
  });

  it('ISO metnini doğru karşılaştırır', () => {
    expect(isAfter('2026-08-21T09:00:00.000Z', ref)).toBe(true);
    expect(isAfter('2026-08-21T07:00:00.000Z', ref)).toBe(false);
  });

  it('SQLite CURRENT_TIMESTAMP biçimini UTC sayar', () => {
    // Saat dilimi taşımayan bu biçim yerel saat sanılırsa, UTC+3'te üç saatlik
    // kayma oluşur ve süresi dolmuş kilit hâlâ geçerli görünür.
    expect(databaseTimestampMs('2026-08-21 09:00:00')).toBe(Date.UTC(2026, 7, 21, 9, 0, 0));
    expect(isAfter('2026-08-21 09:00:00', ref)).toBe(true);
    expect(isAfter('2026-08-21 07:00:00', ref)).toBe(false);
  });

  it('naif metin karşılaştırmasının neden yanlış olduğunu gösterir', () => {
    // Eski kod, kolonu `string` sanan bir arayüz tipine güvenerek Date
    // nesnesiyle ISO metnini `>` ile karşılaştırıyordu. Tip doğruyu söyleseydi
    // TypeScript bunu zaten reddederdi; `unknown` üzerinden çalıştırmak
    // çalışma zamanındaki gerçek davranışı gösterir.
    const stored: unknown = new Date(Date.UTC(2026, 7, 21, 9, 0, 0));
    const nowIso = new Date(ref).toISOString();
    // Gelecekte olmasına rağmen sonuç false — hatanın kendisi budur.
    expect((stored as never) > (nowIso as never)).toBe(false);
    // Doğrusu:
    expect(isAfter(stored, ref)).toBe(true);
  });

  it('okunamayan ya da boş değeri "süresi dolmuş" sayar', () => {
    expect(isAfter(null, ref)).toBe(false);
    expect(isAfter(undefined, ref)).toBe(false);
    expect(isAfter('gecersiz-tarih', ref)).toBe(false);
    expect(databaseTimestampMs('gecersiz-tarih')).toBeNull();
    expect(databaseTimestampMs(new Date('gecersiz'))).toBeNull();
  });

  it('epoch milisaniye sayısını olduğu gibi kabul eder', () => {
    expect(databaseTimestampMs(ref)).toBe(ref);
    expect(isAfter(ref + 1, ref)).toBe(true);
    expect(isAfter(ref, ref)).toBe(false);
  });
});
