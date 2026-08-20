import { describe, expect, it } from 'vitest';
import { BIEngine } from './engine';

/**
 * Bu motorun en tehlikeli davranisi sessizce guven vermekti.
 *
 * Olculdu: `BIEngine.evaluate({})` — yani sifir girdi, sifir calisan kural —
 * "EXCELLENT" donuyordu. Ekranda yesil bir "Saglik Durumu: Mukemmel" rozeti
 * ve "Harika! Kritik bir is riski tespit edilmedi" cumlesi cikiyordu. Bir
 * isletme sahibi bunu "islerim yolunda" diye okur; oysa dogru cumle
 * "degerlendirecek veri bulamadim"dir.
 */
describe('BIEngine — kanitin yoklugu saglik kaniti degildir', () => {
  it('hicbir kural calismadiysa saglik durumu bilinmiyordur', () => {
    const sonuc = BIEngine.evaluate({});
    expect(sonuc.overallHealthStatus).toBe('UNKNOWN');
    expect(sonuc.evaluatedRules).toBe(0);
    expect(sonuc.riskSignals).toEqual([]);
  });

  it('hangi verinin eksik oldugunu soyler', () => {
    const sonuc = BIEngine.evaluate({});
    expect(sonuc.missingInputs.length).toBeGreaterThan(0);
    expect(sonuc.missingInputs.join(' ')).toMatch(/kâr marjı|iade oranı/);
  });

  it('kural calisti ve sorun yoksa gercekten mukemmeldir', () => {
    const sonuc = BIEngine.evaluate({ profitMarginPct: 0.35, returnRatePct: 0.02, churnRatePct: 0.01 });
    expect(sonuc.evaluatedRules).toBe(3);
    expect(sonuc.overallHealthStatus).toBe('EXCELLENT');
  });

  it('tek bir kural bile calistiysa artik UNKNOWN degildir', () => {
    const sonuc = BIEngine.evaluate({ returnRatePct: 0.02 });
    expect(sonuc.evaluatedRules).toBe(1);
    expect(sonuc.overallHealthStatus).not.toBe('UNKNOWN');
  });

  it('gercek sorunlarda kritik uyarir', () => {
    const sonuc = BIEngine.evaluate({ returnRatePct: 0.35, churnRatePct: 0.40, profitMarginPct: -0.15 });
    expect(sonuc.overallHealthStatus).toBe('CRITICAL');
    expect(sonuc.riskSignals.length).toBeGreaterThanOrEqual(2);
  });

  it('eksik girdi listesi dolan alanlari icermez', () => {
    const sonuc = BIEngine.evaluate({ profitMarginPct: 0.2, returnRatePct: 0.03 });
    expect(sonuc.missingInputs.join(' ')).not.toMatch(/kâr marjı/);
    expect(sonuc.missingInputs.join(' ')).not.toMatch(/iade oranı/);
    expect(sonuc.missingInputs.join(' ')).toMatch(/müşteri kayıp oranı/);
  });
});
