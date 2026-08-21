import { describe, expect, it } from 'vitest';
import { buildDatasetProfile } from './profiler';

/**
 * İstatistikler yalnızca SAYISAL kolonlara aittir.
 *
 * Yakalanan hata: profil çıkarıcı, kolonun türüne bakmadan her kolonu sayıya
 * çevirip min/max/ortalama/standart sapma hesaplıyordu. "05/01/2023" tarihi
 * eğik çizgileri atılınca 5.012.023 sayısına dönüşüyor ve kullanıcı "Veri
 * Profili" ekranında şunu görüyordu:
 *
 *   invoice_date   min=1.122.023  max=28.072.023  ortalama=13.252.023
 *
 * Bu sayıların hiçbir anlamı yok. Üstelik aynı ekranda doğru tarih aralığı da
 * (2023-01-05 – 2023-12-01) ayrıca gösteriliyordu: kullanıcı aynı kolon için
 * birbiriyle çelişen iki şey görüyordu.
 *
 * Kural: bir kolonun türü sayısal değilse istatistiği yoktur — 0 değil, `null`.
 */
describe('kolon istatistikleri yalnızca sayısal kolonlara ait', () => {
  // Satır sayısı bilerek gerçekçi: beş satırlık bir dosyada "adet" kolonunun
  // her değeri farklı olur ve kardinalite bakımından bir kimlik kolonundan
  // ayırt edilemez. Gerçek dosyalarda adet değerleri tekrar eder.
  const satirlar = [
    ['05/01/2023', 'Clothing', '20230105', '120.50', '2'],
    ['12/02/2023', 'Shoes', '20230212', '340.00', '1'],
    ['20/03/2023', 'Books', '20230320', '45.90', '5'],
    ['01/12/2023', 'Toys', '20231201', '89.90', '3'],
    ['28/07/2023', 'Clothing', '20230728', '210.00', '4']
  ];
  const govde: string[] = [];
  for (let tekrar = 0; tekrar < 8; tekrar += 1) {
    for (const [i, satir] of satirlar.entries()) {
      // Belge numarası her satırda benzersiz kalmalı (gerçek hayattaki gibi).
      govde.push([satir[0], satir[1], String(20230000 + tekrar * 100 + i), satir[3], satir[4]].join(','));
    }
  }
  const csv = ['invoice_date,category,invoice_no,price,quantity', ...govde].join('\n');

  const profil = buildDatasetProfile(csv, 'market.csv');
  const kolon = (ad: string) => profil.columns.find((c) => c.name === ad)!;

  it('tarih kolonuna sayısal istatistik yazmaz', () => {
    const tarih = kolon('invoice_date');
    expect(tarih.type).toBe('datetime');
    expect(tarih.min).toBeNull();
    expect(tarih.max).toBeNull();
    expect(tarih.mean).toBeNull();
    expect(tarih.median).toBeNull();
    expect(tarih.stdDev).toBeNull();
    expect(tarih.outlierCount).toBe(0);
    expect(tarih.outlierRate).toBe(0);
  });

  it('tarih aralığı doğru yerde ve doğru şekilde durur', () => {
    // Tarihin gerçek bilgisi burada; rakamlarından üretilmiş sayılarda değil.
    expect(profil.dateColumns).toContainEqual(
      expect.objectContaining({ name: 'invoice_date', minDate: '2023-01-05', maxDate: '2023-12-01' })
    );
  });

  it('metin kolonuna sayısal istatistik yazmaz', () => {
    const kategori = kolon('category');
    expect(kategori.min).toBeNull();
    expect(kategori.mean).toBeNull();
  });

  it('rakamdan oluşan belge numarasına ortalama yazmaz', () => {
    // Fatura numarasının ortalaması diye bir büyüklük yoktur.
    const no = kolon('invoice_no');
    expect(no.role).toBe('identifier');
    expect(no.mean).toBeNull();
    expect(no.stdDev).toBeNull();
  });

  it('gerçek sayısal kolonlarda istatistikler eskisi gibi hesaplanır', () => {
    const fiyat = kolon('price');
    expect(fiyat.min).toBe(45.9);
    expect(fiyat.max).toBe(340);
    expect(fiyat.mean).toBe(161.26);
    expect(fiyat.median).toBe(120.5);
    expect(fiyat.stdDev).not.toBeNull();

    const adet = kolon('quantity');
    expect(adet.min).toBe(1);
    expect(adet.max).toBe(5);
    expect(adet.mean).toBe(3);
  });

  it('sayısal kolonlar hâlâ tahmin hedefi adayı olabiliyor', () => {
    // İstatistikleri kısıtlarken tahmin motorunun girdisini kesmemeliyiz.
    expect(profil.targetCandidates.map((t) => t.name)).toEqual(
      expect.arrayContaining(['price', 'quantity'])
    );
    // Tarih ve kimlik kolonları hedef aday OLMAMALI.
    expect(profil.targetCandidates.map((t) => t.name)).not.toContain('invoice_date');
    expect(profil.targetCandidates.map((t) => t.name)).not.toContain('invoice_no');
  });
});
