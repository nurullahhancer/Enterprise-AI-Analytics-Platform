import { describe, expect, it } from 'vitest';
import { AnalysisCache, analysisCacheKey } from './analysisCache';

describe('analysisCacheKey', () => {
  it('ayni girdi icin ayni anahtari uretir', () => {
    expect(analysisCacheKey('org_1', 'a,b\n1,2', 'dosya.csv', 'sales'))
      .toBe(analysisCacheKey('org_1', 'a,b\n1,2', 'dosya.csv', 'sales'));
  });

  it('icerik degisince anahtar degisir — bayat sonuc dondurulemez', () => {
    const before = analysisCacheKey('org_1', 'a,b\n1,2', 'dosya.csv', 'sales');
    const after = analysisCacheKey('org_1', 'a,b\n1,3', 'dosya.csv', 'sales');
    expect(after).not.toBe(before);
  });

  it('veri seti turu degisince anahtar degisir', () => {
    expect(analysisCacheKey('org_1', 'a,b\n1,2', 'dosya.csv', 'financial'))
      .not.toBe(analysisCacheKey('org_1', 'a,b\n1,2', 'dosya.csv', 'sales'));
  });

  it('organizasyonlar ayni icerikte bile ayrisir (kiraci yalitimi)', () => {
    expect(analysisCacheKey('org_1', 'ayni', 'd.csv'))
      .not.toBe(analysisCacheKey('org_2', 'ayni', 'd.csv'));
  });

  it('parca sinirlari kaymaz: "ab"+"c" ile "a"+"bc" ayni anahtari uretmez', () => {
    expect(analysisCacheKey('org_1', 'x', 'ab', 'c'))
      .not.toBe(analysisCacheKey('org_1', 'x', 'a', 'bc'));
  });

  it('bos ve tanimsiz parcalari kararli sekilde ele alir', () => {
    expect(analysisCacheKey('org_1', 'x', null)).toBe(analysisCacheKey('org_1', 'x', undefined));
    expect(analysisCacheKey('org_1', 'x', null)).toBe(analysisCacheKey('org_1', 'x', ''));
  });
});

describe('AnalysisCache', () => {
  it('yazileni geri okur', () => {
    const cache = new AnalysisCache<number>();
    cache.set('a', 1);
    expect(cache.get('a')).toBe(1);
  });

  it('olmayan anahtarda undefined doner', () => {
    expect(new AnalysisCache<number>().get('yok')).toBeUndefined();
  });

  it('kapasite asilinca en eski kaydi duser', () => {
    const cache = new AnalysisCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });

  it('okunan kayit tazelenir: LRU en az kullanilani duser', () => {
    const cache = new AnalysisCache<number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.get('a');       // 'a' yeniden en tazesi olur
    cache.set('c', 3);    // dusen 'b' olmali
    expect(cache.get('a')).toBe(1);
    expect(cache.get('b')).toBeUndefined();
  });

  it('suresi dolan kayit dondurulmez', async () => {
    const cache = new AnalysisCache<number>(4, 20);
    cache.set('a', 1);
    expect(cache.get('a')).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(cache.get('a')).toBeUndefined();
  });

  it('organizasyon bazli temizlik yalnizca o kiraciyi etkiler', () => {
    const cache = new AnalysisCache<number>();
    cache.set(analysisCacheKey('org_1', 'x'), 1);
    cache.set(analysisCacheKey('org_2', 'x'), 2);
    cache.invalidateOrganization('org_1');
    expect(cache.get(analysisCacheKey('org_1', 'x'))).toBeUndefined();
    expect(cache.get(analysisCacheKey('org_2', 'x'))).toBe(2);
  });

  it('benzer isimli organizasyon onekini yanlislikla silmez', () => {
    const cache = new AnalysisCache<number>();
    cache.set(analysisCacheKey('org_1', 'x'), 1);
    cache.set(analysisCacheKey('org_10', 'x'), 2);
    cache.invalidateOrganization('org_1');
    expect(cache.get(analysisCacheKey('org_10', 'x'))).toBe(2);
  });
});
