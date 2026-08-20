import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildDatasetProfile } from './profiler';

const fixturesDir = path.resolve(__dirname, '__fixtures__');

describe('Dataset Profiler', () => {
  it('correctly profiles muhasebe.csv and detects columns, statistical metrics and roles', () => {
    const csvContent = readFileSync(path.join(fixturesDir, 'muhasebe.csv'), 'utf-8');
    const profile = buildDatasetProfile(csvContent, 'muhasebe.csv');

    expect(profile.rowCount).toBe(35);
    expect(profile.columnCount).toBe(6);
    expect(profile.duplicateRowCount).toBe(0);
    expect(profile.duplicateRowRate).toBe(0);

    const tarihCol = profile.columns.find((c) => c.name === 'tarih');
    expect(tarihCol).toBeDefined();
    expect(tarihCol?.role).toBe('datetime');
    expect(profile.dateColumns.length).toBeGreaterThanOrEqual(1);

    const faturaCol = profile.columns.find((c) => c.name === 'fatura_no');
    expect(faturaCol).toBeDefined();
    expect(faturaCol?.role).toBe('identifier');

    const netTutarCol = profile.columns.find((c) => c.name === 'net_tutar');
    expect(netTutarCol).toBeDefined();
    expect(netTutarCol?.role).toBe('metric');
    expect(netTutarCol?.min).toBeGreaterThan(0);
    expect(netTutarCol?.max).toBeGreaterThan(netTutarCol?.min || 0);
    expect(netTutarCol?.median).toBeGreaterThan(0);
    expect(netTutarCol?.stdDev).toBeGreaterThan(0);
  });

  it('detects long text columns with average text length > 40', () => {
    const csvContent = readFileSync(path.join(fixturesDir, 'yorumlar.csv'), 'utf-8');
    const profile = buildDatasetProfile(csvContent, 'yorumlar.csv');

    const yorumCol = profile.columns.find((c) => c.name === 'yorum_metni');
    expect(yorumCol).toBeDefined();
    expect(yorumCol?.role).toBe('text');
    expect(yorumCol?.avgTextLength).toBeGreaterThan(40);
  });

  it('identifies outliers using IQR method for metric columns', () => {
    const csvWithOutliers = `id,deger\n1,10\n2,11\n3,10\n4,12\n5,11\n6,10\n7,11\n8,12\n9,10\n10,11\n11,10\n12,12\n13,11\n14,10\n15,11\n16,12\n17,10\n18,11\n19,10\n20,12\n21,11\n22,10\n23,11\n24,12\n25,10\n26,11\n27,10\n28,12\n29,11\n30,500`;
    const profile = buildDatasetProfile(csvWithOutliers, 'test_outliers.csv');

    const degerCol = profile.columns.find((c) => c.name === 'deger');
    expect(degerCol).toBeDefined();
    expect(degerCol?.outlierCount).toBeGreaterThan(0);
    expect(degerCol?.outlierRate).toBeGreaterThan(0);
  });
});

describe('Profiler: sayı ve tarih okuma tutarlılığı', () => {
  it('İngilizce ondalık biçimli kolonun istatistiklerini şişirmez', () => {
    // Ölçüldü: profiler kendi `toNumber` kopyasını kullanıyor ve **bütün**
    // noktaları binlik ayracı sayıyordu. "12.50" 1250, "1.234" 1234 oluyor;
    // ekranda en küçük 875, en büyük 3400, ortalama 1792,8 yazıyordu. Doğru
    // değerler 1,234 / 22,05 / 9,587.
    const profile = buildDatasetProfile(
      'urun,ciro\nA,12.50\nB,8.75\nC,1.234\nD,3.400\nE,22.05'
    );
    const ciro = profile.columns.find((column) => column.name === 'ciro')!;
    expect(ciro.min).toBeCloseTo(1.234, 3);
    expect(ciro.max).toBeCloseTo(22.05, 2);
    expect(ciro.mean).toBeCloseTo(9.59, 2);
  });

  it('sayısal kolonları tarih kolonu diye raporlamaz', () => {
    // Ölçüldü: profiler `Date.parse` kullandığı için "1", "2", "3" değerleri
    // 2001-01-01 gibi tarihlere dönüşüyor ve tutar kolonu "tarih kolonu"
    // olarak listeleniyordu; ürün kodu kolonu (2020..2024) da öyle.
    const profile = buildDatasetProfile('kod,tutar\n2020,1\n2021,2\n2022,3\n2023,4\n2024,5');
    expect(profile.dateColumns.map((column) => column.name)).toEqual([]);
  });

  it('tarihleri analizin kullandığı ayrıştırıcıyla aynı yönde okur', () => {
    // 03/05/2026 … 06/05/2026: ortak ayrıştırıcı bunu 3-6 Mayıs (günlük)
    // olarak okur. Profiler `Date.parse` ile ay/gün sırasını ters çevirip
    // "Mart-Haziran, aylık" diyordu; kullanıcıya veri aralığı hakkında
    // analizle çelişen bir bilgi gösteriliyordu.
    const profile = buildDatasetProfile(
      'tarih,tutar\n03/05/2026,1\n04/05/2026,2\n05/05/2026,3\n06/05/2026,4'
    );
    const tarih = profile.dateColumns.find((column) => column.name === 'tarih')!;
    expect(tarih.minDate).toBe('2026-05-03');
    expect(tarih.maxDate).toBe('2026-05-06');
  });
});
