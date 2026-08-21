import { describe, expect, it } from 'vitest';
import { buildDatasetSummary, buildMlForecast, extractNlpComplaints } from './pipeline';

describe('extractNlpComplaints', () => {
  it('returns hasComments: false when dataset has no text/comment columns', () => {
    const csvData = `tarih,ciro,maliyet\n2026-01-01,100,50\n2026-01-02,120,60`;
    const result = extractNlpComplaints(csvData);
    expect(result.hasComments).toBe(false);
    expect(result.totalComments).toBe(0);
    expect(result.topComplaint).toBeNull();
    expect(result.clusters).toEqual([]);
  });

  it('returns hasComments: false when dataset only has short category/status text columns', () => {
    const csvData = `Tarih,Kategori,Satis_Tutari\n2024-01-01,Elektronik,48500\n2024-01-02,Giyim,31500\n2024-01-03,Ev_Yasam,28500`;
    const result = extractNlpComplaints(csvData);
    expect(result.hasComments).toBe(false);
    expect(result.totalComments).toBe(0);
    expect(result.topComplaint).toBeNull();
    expect(result.clusters).toEqual([]);
  });

  it('does not interpret product names containing keyword fragments as customer comments', () => {
    const csvData = `fatura_no,urun,adet,birim_fiyat
1,COSY SLIPPER SHOES SMALL RED,2,3.75
2,WOODEN ADVENT CALENDAR RED,1,5.95
3,EDWARDIAN PARASOL BLACK,4,2.50
4,DOTCOM POSTAGE,1,10.00
5,RIBBON REEL STRIPES DESIGN,3,1.25`;
    const result = extractNlpComplaints(csvData);
    expect(result.hasComments).toBe(false);
    expect(result.totalComments).toBe(0);
    expect(result.columnHeader).toBeNull();
  });

  it('dynamically extracts and categorizes comments from a comment dataset', () => {
    const csvData = `musteri_id,gorus_ve_yorumlar\n101,Kargo cok gec geldi kurye paket getirmedi\n102,Beden dar geldi degisim istiyorum\n103,Kutu ezik ve ambalaj yirtik geldi\n104,Kargo teslimat suresi cok uzundu`;
    const result = extractNlpComplaints(csvData);

    expect(result.hasComments).toBe(true);
    expect(result.totalComments).toBe(4);
    expect(result.columnHeader).toBe('gorus_ve_yorumlar');
    expect(result.topComplaint?.topic).toBe('Kargo ve Teslimat Gecikmesi');
    expect(result.topComplaint?.count).toBe(2);
    expect(result.topComplaint?.percentage).toBe(50.0);
  });
});

describe('buildDatasetSummary churn and return separation', () => {
  it('correctly distinguishes between churn and return columns and returns null when column is missing', async () => {
    const { buildDatasetSummary } = await import('./pipeline');
    
    // Dataset with return column only
    const returnCsv = `tarih,ciro,iade\n2026-01-01,1000,evet\n2026-01-02,2000,hayır`;
    const returnSummary = buildDatasetSummary(returnCsv, 'returns.csv');
    expect(returnSummary.returnRate).toBe(50);
    expect(returnSummary.churnRate).toBeNull();
    expect(returnSummary.returnColumn).toBe('iade');
    expect(returnSummary.churnColumn).toBeNull();

    // Dataset with churn column only
    const churnCsv = `tarih,ciro,kayip\n2026-01-01,1000,1\n2026-01-02,2000,0`;
    const churnSummary = buildDatasetSummary(churnCsv, 'churn.csv');
    expect(churnSummary.churnRate).toBe(50);
    expect(churnSummary.returnRate).toBeNull();
    expect(churnSummary.churnColumn).toBe('kayip');
    expect(churnSummary.returnColumn).toBeNull();

    // Dataset with neither column
    const plainCsv = `tarih,ciro,maliyet\n2026-01-01,1000,500\n2026-01-02,2000,1000`;
    const plainSummary = buildDatasetSummary(plainCsv, 'plain.csv');
    expect(plainSummary.churnRate).toBeNull();
    expect(plainSummary.returnRate).toBeNull();
    expect(plainSummary.churnColumn).toBeNull();
    expect(plainSummary.returnColumn).toBeNull();
  });
});

describe('selectTargetColumn — vergi kolonu basligi kapmaz', () => {
  it('KDV yerine matrahi hedef metrik secer', () => {
    const csv = [
      'belge_tarihi,cari_hesap,matrah,kdv_tutari,net_tutar',
      '2026-01-05,ABC,10000,2000,12000',
      '2026-01-09,XYZ,7500,1500,9000',
      '2026-02-02,DEF,9900,1980,11880'
    ].join('\n');

    const summary = buildDatasetSummary(csv, 'muhasebe.csv');
    expect(summary.valueColumn).toBe('matrah');
    expect(summary.totalRevenue).toBe(27400);
  });
});

describe('Tahmin hazırlık bildirimi', () => {
  const seri = (gun: number, deger: (i: number) => number) => {
    const satirlar = ['tarih,ciro'];
    for (let i = 0; i < gun; i += 1) {
      const t = new Date(2026, 0, 1 + i);
      satirlar.push(`${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')},${deger(i)}`);
    }
    return satirlar.join('\n');
  };

  it('tarih kolonu yoksa bunu açıkça söyler ve yetersiz sayar', () => {
    const sonuc = buildMlForecast('urun,ciro\nA,100\nB,120\nC,140\nD,160\nE,180');
    expect(sonuc.readiness.level).toBe('insufficient');
    expect(sonuc.readiness.dateColumn).toBeNull();
    expect(sonuc.readiness.requirements.join(' ')).toMatch(/tarih kolonu yok/i);
  });

  it('kısa geçmişte "yetersiz" der ve kaç nokta gerektiğini yazar', () => {
    const sonuc = buildMlForecast(seri(5, (i) => 100 + i * 10));
    expect(sonuc.readiness.level).toBe('insufficient');
    expect(sonuc.readiness.requirements.join(' ')).toMatch(/en az 8, tercihen 24 nokta/);
  });

  it('orta uzunlukta geçmişte "sınırlı" der', () => {
    const sonuc = buildMlForecast(seri(12, (i) => 100 + i * 10));
    expect(sonuc.readiness.level).toBe('limited');
    expect(sonuc.readiness.timePoints).toBe(12);
  });

  it('yeterli ve makul düzenli geçmişte "iyi" der', () => {
    // Kusursuz doğru değil: gerçek satışta olduğu gibi eğilim + küçük gürültü.
    const sonuc = buildMlForecast(seri(40, (i) => 1000 + i * 25 + ((i * 37) % 11) * 3));
    expect(sonuc.readiness.level).toBe('good');
    expect(sonuc.readiness.dateColumn).not.toBeNull();
  });

  it('kusursuz uyumu "başarı" değil, şüphe olarak bildirir', () => {
    // Ölçüldü: tam doğrusal bir seride hata payı sıfır çıkıyor, motor bunu
    // şüpheli sayıp uyum skorunu 0 yapıyordu. Ekran ise "veri oldukça
    // dalgalı" diyordu — gerçeğin tam tersi. Sebep doğru anlatılmalı.
    const sonuc = buildMlForecast(seri(40, (i) => 1000 + i * 25));
    expect(sonuc.readiness.level).toBe('limited');
    expect(sonuc.readiness.requirements.join(' ')).toMatch(/kusursuz uyuyor/);
    expect(sonuc.readiness.requirements.join(' ')).not.toMatch(/dalgalı/);
  });

  it('uyarıları her durumda taşır: uyum skoru isabet değildir', () => {
    const sonuc = buildMlForecast(seri(40, (i) => 1000 + i * 25));
    // Ekrandaki büyük yüzde bir isabet oranı sanılmamalı.
    expect(sonuc.readiness.caveats.join(' ')).toMatch(/gelecekteki isabetin ölçüsü değildir/i);
    expect(sonuc.readiness.caveats.join(' ')).toMatch(/Kampanya, zam, tatil/);
  });

  it('okunamayan hedef değerlerini sayıp bildirir', () => {
    const csv = ['tarih,ciro', '2026-01-01,100', '2026-01-02,bilinmiyor', '2026-01-03,140'].join('\n');
    const sonuc = buildMlForecast(csv);
    expect(sonuc.readiness.requirements.join(' ')).toMatch(/okunamadığı için tahmine katılmadı/);
  });
});
