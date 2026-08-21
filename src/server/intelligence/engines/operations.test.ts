import { describe, expect, it } from 'vitest';
import { analyzeOperationsDataset } from './operations';

const withoutPlanned = [
  'vardiya,uretim,durus_dk',
  'Vardiya-A,500,20',
  'Vardiya-B,480,35',
  'Vardiya-A,520,15',
  'Vardiya-C,420,60',
  'Vardiya-B,490,25'
].join('\n');

const withPlanned = [
  'vardiya,uretim,durus_dk,planlanan_dk,hatali_adet',
  'Vardiya-A,500,20,480,10',
  'Vardiya-B,480,35,480,20',
  'Vardiya-A,520,15,480,5',
  'Vardiya-C,420,60,480,40'
].join('\n');

describe('Operations Specialized Engine', () => {
  it('okunan kolonlardan gercek sayilari cikarir', () => {
    const result = analyzeOperationsDataset(withoutPlanned);
    expect(result.totalOperations).toBe(5);
    expect(result.averageDowntimeMinutes).toBe(31); // (20+35+15+60+25)/5
    expect(result.shiftPerformance.length).toBe(3);
    expect(result.sourceColumns.downtime).toBe('durus_dk');
    expect(result.sourceColumns.output).toBe('uretim');
  });

  it('planlanan sure yoksa OEE UYDURMAZ', () => {
    // Olculdu: eski surum planlanan sureyi hic okumadan, uretim kolonu yoksa
    // 100 adet ve durus kolonu yoksa 15 dakika varsayarak bir OEE yuzdesi
    // uretiyordu. Kullanilabilirlik orani planlanan sure olmadan tanimsizdir.
    const result = analyzeOperationsDataset(withoutPlanned);
    expect(result.oeeEstimatedPct).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('OEE_HESAPLANAMADI'))).toBe(true);
  });

  it('planlanan sure ve hatali adet varsa OEE gercekten hesaplanir', () => {
    const result = analyzeOperationsDataset(withPlanned);
    // Kullanilabilirlik = (1920 - 130) / 1920 = 0,93229
    // Kalite = (1920 - 75) / 1920 = 0,960938
    // OEE = 0,93229 * 0,960938 = 0,89588 -> %89,6
    expect(result.oeeEstimatedPct).toBeCloseTo(89.6, 1);
    expect(result.warnings.some((w) => w.startsWith('OEE_KISMI'))).toBe(true);
  });

  it('OEE kismi oldugunu acikca soyler', () => {
    // Performans bileseni ideal cevrim suresi gerektirir; veri setinde yok.
    // Eksik bileseni sessizce 1 kabul edip "OEE" demek yaniltici olurdu.
    const result = analyzeOperationsDataset(withPlanned);
    const note = result.warnings.find((w) => w.startsWith('OEE_KISMI'));
    expect(note).toMatch(/performans/i);
  });

  it('durus kolonu yoksa ortalama durus null olur', () => {
    const csv = 'vardiya,uretim\nA,500\nB,480';
    const result = analyzeOperationsDataset(csv);
    expect(result.averageDowntimeMinutes).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('DURUS_KOLONU_YOK'))).toBe(true);
  });

  it('vardiya bazinda verimlilik yalnizca planlanan sure varsa uretilir', () => {
    const withoutPlan = analyzeOperationsDataset(withoutPlanned);
    expect(withoutPlan.shiftPerformance.every((s) => s.efficiencyPct === null)).toBe(true);

    const withPlan = analyzeOperationsDataset(withPlanned);
    expect(withPlan.shiftPerformance.every((s) => s.efficiencyPct !== null)).toBe(true);
    // Vardiya-A: planlanan 960, durus 35 -> %96,4
    const shiftA = withPlan.shiftPerformance.find((s) => s.shift === 'Vardiya-A');
    expect(shiftA!.efficiencyPct).toBeCloseTo(96.4, 1);
  });

  it('hicbir olcut okunamayan satiri analize katmaz', () => {
    const csv = 'vardiya,uretim,durus_dk\nA,500,20\nB,,\nC,400,10';
    const result = analyzeOperationsDataset(csv);
    expect(result.rowsAnalyzed).toBe(2);
    expect(result.rowsSkipped).toBe(1);
    // Ortalama durus atlanan satirdan etkilenmemeli: (20+10)/2 = 15
    expect(result.averageDowntimeMinutes).toBe(15);
    expect(result.warnings.some((w) => w.startsWith('OLCUM_YOK'))).toBe(true);
  });

  it('makine ariza bayraklarindan oran ve tur dagilimi hesaplar', () => {
    const csv = [
      'UDI,Product ID,Machine failure,TWF,HDF,PWF,OSF,RNF',
      '1,M1,0,0,0,0,0,0',
      '2,M2,1,1,0,0,0,0',
      '3,M3,1,0,1,0,0,0',
      '4,M4,0,0,0,0,0,0'
    ].join('\n');
    const result = analyzeOperationsDataset(csv);

    expect(result.failureCount).toBe(2);
    expect(result.failureRatePct).toBe(50);
    expect(result.failureBreakdown).toEqual([
      { failureType: 'TWF', count: 1, ratePct: 25 },
      { failureType: 'HDF', count: 1, ratePct: 25 }
    ]);
    expect(result.rowsAnalyzed).toBe(4);
    expect(result.sourceColumns.failure).toBe('Machine failure');
  });
});
