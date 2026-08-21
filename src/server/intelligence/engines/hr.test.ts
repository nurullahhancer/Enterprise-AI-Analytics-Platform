import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { analyzeHrDataset } from './hr';

const fixturesDir = path.resolve(__dirname, '../__fixtures__');
const ik = readFileSync(path.join(fixturesDir, 'ik.csv'), 'utf-8');

describe('HR Specialized Engine', () => {
  it('kadro, departman ve maas dagilimini veriden cikarir', () => {
    const result = analyzeHrDataset(ik);
    expect(result.totalHeadcount).toBe(35);
    expect(result.departmentBreakdown.length).toBeGreaterThan(0);
    expect(result.salaryDisparityGini).toBeGreaterThanOrEqual(0);
    expect(result.salaryDisparityGini).toBeLessThanOrEqual(1);
    expect(result.sourceColumns.salary).toBe('maas');
    expect(result.sourceColumns.department).toBe('departman');
  });

  it('ise giris tarihinden kidemi hesaplar', () => {
    const result = analyzeHrDataset(ik);
    expect(result.sourceColumns.tenure).toBe('ise_giris');
    expect(result.avgTenureYears).not.toBeNull();
    expect(result.avgTenureYears!).toBeGreaterThan(0);
  });

  it('kidem kolonu yoksa ortalama kidemi UYDURMAZ', () => {
    // Olculdu: eski surum kidem kolonu yokken ortalamayi 2,5 yil yaziyordu.
    const csv = 'personel_id,departman,maas\nP1,Yazilim,75000\nP2,Satis,48000';
    const result = analyzeHrDataset(csv);
    expect(result.avgTenureYears).toBeNull();
    expect(result.warnings.some((w) => w.startsWith('KIDEM_KOLONU_YOK'))).toBe(true);
  });

  it('maas kolonu yoksa esitsizlik olcusu null olur', () => {
    const csv = 'personel_id,departman,kidem_yili\nP1,Yazilim,4\nP2,Satis,2';
    const result = analyzeHrDataset(csv);
    expect(result.salaryDisparityGini).toBeNull();
    expect(result.departmentBreakdown.every((d) => d.avgSalary === null)).toBe(true);
    expect(result.warnings.some((w) => w.startsWith('MAAS_KOLONU_YOK'))).toBe(true);
  });

  it('risk esigi sabit tutar degil, veri setinin kendi dagilimidir', () => {
    // Eski surum "maas < 45000" diye sabit bir esik kullaniyordu; bu esik
    // para birimi, ulke ve yil degisince anlamsizlasir. Asagidaki iki veri
    // seti ayni yapida ama olcegi 1000 kat farkli; risk dagilimi ayni olmali.
    const kucuk = 'personel_id,departman,maas,kidem_yili\nP1,A,30,1\nP2,A,60,1\nP3,A,90,5\nP4,A,120,6';
    const buyuk = 'personel_id,departman,maas,kidem_yili\nP1,A,30000,1\nP2,A,60000,1\nP3,A,90000,5\nP4,A,120000,6';
    const a = analyzeHrDataset(kucuk);
    const b = analyzeHrDataset(buyuk);
    const risk = (r: typeof a) => r.attritionRiskGroups.map((g) => `${g.riskLevel}:${g.count}`).join(',');
    expect(risk(a)).toBe(risk(b));
  });

  it('kidem ve devamsizlik yoksa risk grubu uretmez', () => {
    const csv = 'personel_id,departman,maas\nP1,Yazilim,75000\nP2,Satis,48000';
    const result = analyzeHrDataset(csv);
    expect(result.attritionRiskGroups).toEqual([]);
    expect(result.warnings.some((w) => w.startsWith('RISK_SINYALI_YOK'))).toBe(true);
  });

  it('kidem kolonu yil sayisi olarak da verilebilir', () => {
    const csv = 'personel_id,departman,maas,kidem_yili\nP1,A,50000,4\nP2,A,50000,6';
    const result = analyzeHrDataset(csv);
    expect(result.avgTenureYears).toBe(5);
  });

  it('maasi olmayan personeli kadroda sayar ama maas ortalamasina katmaz', () => {
    const csv = 'personel_id,departman,maas,kidem_yili\nP1,A,50000,4\nP2,A,,6\nP3,A,70000,3';
    const result = analyzeHrDataset(csv);
    expect(result.totalHeadcount).toBe(3);
    const dept = result.departmentBreakdown[0];
    expect(dept.count).toBe(3);
    expect(dept.avgSalary).toBe(60000);
  });

  it('IBM tarzi MonthlyIncome ve YearsAtCompany kolonlarini dogru okur', () => {
    const csv = [
      'EmployeeNumber,Department,MonthlyIncome,PercentSalaryHike,YearsAtCompany,JobSatisfaction',
      '1,Sales,5993,11,6,4',
      '2,Research & Development,5130,23,10,2',
      '3,Research & Development,2090,15,0,3'
    ].join('\n');
    const result = analyzeHrDataset(csv);

    expect(result.sourceColumns.salary).toBe('MonthlyIncome');
    expect(result.sourceColumns.tenure).toBe('YearsAtCompany');
    expect(result.avgTenureYears).toBe(5.3);
    expect(result.departmentBreakdown.find((row) => row.department === 'Sales')?.avgSalary).toBe(5993);
  });
});
