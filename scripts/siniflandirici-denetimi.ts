/**
 * Sınıflandırıcı denetimi — gerçek dışa aktarım başlıklarıyla.
 *
 * NEDEN: `src/server/intelligence/__fixtures__` altındaki dosyaların başlıkları
 * sınıflandırıcının regex'lerini yazan kişiyle aynı kişi tarafından seçildi.
 * Böyle bir testin geçmesi, sistemin GERÇEK dosyaları tanıdığını göstermez;
 * yalnızca kendi varsayımlarıyla tutarlı olduğunu gösterir.
 *
 * Bu betik, Türk KOBİ'lerin fiilen kullandığı yazılımların **belgelenmiş**
 * kolon başlıklarını sınıflandırıcıya verir ve ne dediğini ölçer.
 *
 * DÜRÜSTLÜK NOTU: Başlık satırları gerçek/belgelenmiş kaynaklardan alınmıştır
 * (kaynak her senaryoda `kaynak` alanında yazılıdır). Satır DEĞERLERİ ise
 * temsilîdir — dosyaların kendisi indirilmedi. Dolayısıyla bu ölçüm başlık
 * eşleştirme katmanını dürüstçe ölçer; değer imzası (IBAN, VKN, barkod…)
 * katmanını TAM olarak ölçmez. Gerçek dosyalar elimize geçtiğinde aynı
 * senaryolar dosya üzerinden tekrar çalıştırılmalıdır.
 */
import { analyzeDatasetIntelligence } from '../src/server/intelligence/engine';
import type { DatasetType } from '../src/server/intelligence/types';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

export interface Senaryo {
  ad: string;
  kaynak: string;
  beklenen: DatasetType;
  basliklar: string[];
  satirlar: string[][];
}

/** Aynı gövdeyi çoğaltarak profilin anlamlı çalışacağı satır sayısına çıkarır. */
function coklu(satirlar: string[][], kez: number): string[][] {
  const cikti: string[][] = [];
  for (let i = 0; i < kez; i += 1) for (const satir of satirlar) cikti.push(satir);
  return cikti;
}

export const SENARYOLAR: Senaryo[] = [
  {
    ad: 'Customer Shopping Dataset (İstanbul AVM, 99.457 satır)',
    kaynak: 'kaggle.com/datasets/mehmettahiraslan/customer-shopping-dataset — kolon adları doğrulandı',
    beklenen: 'sales',
    basliklar: ['invoice_no', 'customer_id', 'gender', 'age', 'category', 'quantity', 'price', 'payment_method', 'invoice_date', 'shopping_mall'],
    satirlar: coklu([
      ['I138884', 'C241288', 'Female', '28', 'Clothing', '5', '1500.40', 'Credit Card', '05/08/2022', 'Kanyon'],
      ['I317333', 'C111565', 'Male', '21', 'Shoes', '3', '1800.51', 'Debit Card', '12/12/2021', 'Forum Istanbul'],
      ['I127801', 'C266599', 'Male', '20', 'Clothing', '1', '300.08', 'Cash', '09/11/2021', 'Metrocity'],
      ['I173702', 'C988172', 'Female', '66', 'Shoes', '5', '3000.85', 'Credit Card', '16/05/2021', 'Metropol AVM'],
      ['I337046', 'C189076', 'Female', '53', 'Books', '4', '60.60', 'Cash', '24/10/2021', 'Kanyon']
    ], 8)
  },
  {
    ad: 'Shopify sipariş dışa aktarımı',
    kaynak: 'mcpanalytics.ai — Shopify orders export kolonları doğrulandı',
    beklenen: 'sales',
    basliklar: ['Name', 'Email', 'Financial Status', 'Paid at', 'Fulfillment Status', 'Subtotal', 'Total', 'Discount Code', 'Lineitem quantity', 'Lineitem name', 'Lineitem price', 'Shipping Province', 'Shipping Country'],
    satirlar: coklu([
      ['#1001', 'ali@ornek.com', 'paid', '2026-01-05 10:12:00', 'fulfilled', '1200.00', '1416.00', '', '2', 'Deri Cüzdan', '600.00', 'Istanbul', 'TR'],
      ['#1002', 'ayse@ornek.com', 'paid', '2026-01-06 14:03:00', 'fulfilled', '450.00', '531.00', 'YAZ10', '1', 'Kanvas Çanta', '450.00', 'Ankara', 'TR'],
      ['#1003', 'mehmet@ornek.com', 'pending', '', 'unfulfilled', '890.00', '1050.20', '', '3', 'Pamuk Tişört', '296.67', 'Izmir', 'TR']
    ], 12)
  },
  {
    ad: 'Paraşüt — Satış Faturaları',
    kaynak: 'src/server/accounting/profiles.ts (ürünün kendi şablonu, gerçek dışa aktarımdan)',
    beklenen: 'financial',
    basliklar: ['Fatura No', 'Düzenleme Tarihi', 'Vade Tarihi', 'Müşteri', 'Açıklama', 'Ara Toplam', 'KDV', 'Genel Toplam', 'Para Birimi'],
    satirlar: coklu([
      ['F-2026-001', '05/01/2026', '05/02/2026', 'ABC Ltd. Şti.', 'Danışmanlık', '10.000,00', '2.000,00', '12.000,00', 'TRY'],
      ['F-2026-002', '12/01/2026', '12/02/2026', 'DEF A.Ş.', 'Yazılım lisansı', '25.400,50', '5.080,10', '30.480,60', 'TRY'],
      ['F-2026-003', '20/01/2026', '20/02/2026', 'GHI Ticaret', 'Bakım hizmeti', '7.500,00', '1.500,00', '9.000,00', 'TRY']
    ], 12)
  },
  {
    ad: 'Logo (Tiger/GO) — Fatura Listesi',
    kaynak: 'src/server/accounting/profiles.ts',
    beklenen: 'financial',
    basliklar: ['Belge No', 'Belge Tarihi', 'Cari Ünvan', 'Vergi No', 'Net Tutar', 'KDV Tutarı', 'Toplam Tutar', 'Belge Türü'],
    satirlar: coklu([
      ['EVR-001', '15/01/2026', 'Mega Gıda San. Tic.', '1234567806', '25.000,00', '5.000,00', '30.000,00', 'Satış'],
      ['EVR-002', '22/01/2026', 'Beta Market Ltd.', '4567891233', '18.400,00', '3.680,00', '22.080,00', 'Satış'],
      ['EVR-003', '05/02/2026', 'Tedarik A.Ş.', '7418529637', '9.750,00', '1.950,00', '11.700,00', 'Alış']
    ], 12)
  },
  {
    ad: 'WooCommerce sipariş dışa aktarımı',
    kaynak: 'WooCommerce varsayılan sipariş dışa aktarım kolonları',
    beklenen: 'sales',
    basliklar: ['order_id', 'order_number', 'order_date', 'status', 'customer_note', 'billing_first_name', 'billing_email', 'order_total', 'order_currency', 'item_name', 'item_qty', 'item_total'],
    satirlar: coklu([
      ['4501', '4501', '2026-01-05', 'completed', '', 'Ali', 'ali@ornek.com', '1416.00', 'TRY', 'Deri Cüzdan', '2', '1200.00'],
      ['4502', '4502', '2026-01-06', 'processing', 'Hızlı kargo', 'Ayşe', 'ayse@ornek.com', '531.00', 'TRY', 'Kanvas Çanta', '1', '450.00'],
      ['4503', '4503', '2026-01-07', 'completed', '', 'Mehmet', 'mehmet@ornek.com', '1050.20', 'TRY', 'Pamuk Tişört', '3', '890.00']
    ], 12)
  },
  {
    ad: 'Banka hesap ekstresi (Türk bankası)',
    kaynak: 'Yaygın Türk banka ekstresi kolonları',
    beklenen: 'financial',
    basliklar: ['Tarih', 'Açıklama', 'Borç', 'Alacak', 'Bakiye', 'Karşı Hesap IBAN'],
    satirlar: coklu([
      ['05/01/2026', 'EFT - ABC Ltd', '', '12.000,00', '45.230,10', 'TR330006100519786457841326'],
      ['06/01/2026', 'Kira ödemesi', '8.500,00', '', '36.730,10', 'TR120001000123456789012345'],
      ['07/01/2026', 'POS tahsilatı', '', '3.400,50', '40.130,60', 'TR330006100519786457841326']
    ], 12)
  },
  {
    ad: 'Personel bordro listesi',
    kaynak: 'Yaygın Türk bordro/SGK dışa aktarım kolonları',
    beklenen: 'hr',
    basliklar: ['Sicil No', 'Ad Soyad', 'TC Kimlik No', 'Departman', 'Görev', 'İşe Giriş Tarihi', 'Brüt Ücret', 'SGK Kesintisi', 'Net Ücret'],
    satirlar: coklu([
      ['1001', 'Ali Yılmaz', '10000000146', 'Üretim', 'Operatör', '01/03/2021', '42.000,00', '6.300,00', '33.600,00'],
      ['1002', 'Ayşe Demir', '10000000254', 'Muhasebe', 'Uzman', '15/07/2019', '58.000,00', '8.700,00', '46.400,00'],
      ['1003', 'Mehmet Kaya', '10000000362', 'Satış', 'Temsilci', '10/01/2023', '38.500,00', '5.775,00', '30.800,00']
    ], 12)
  },
  {
    ad: 'Kargo/teslimat takip dosyası',
    kaynak: 'Yaygın kargo firması dışa aktarım kolonları',
    beklenen: 'operations',
    basliklar: ['Gönderi No', 'Alıcı', 'Şehir', 'Kabul Tarihi', 'Teslim Tarihi', 'Durum', 'Desi', 'Kargo Ücreti'],
    satirlar: coklu([
      ['KRG001', 'Ali Yılmaz', 'İstanbul', '05/01/2026', '07/01/2026', 'Teslim Edildi', '2', '89,90'],
      ['KRG002', 'Ayşe Demir', 'Ankara', '05/01/2026', '', 'Dağıtımda', '5', '134,50'],
      ['KRG003', 'Mehmet Kaya', 'İzmir', '06/01/2026', '09/01/2026', 'Teslim Edildi', '1', '69,90']
    ], 12)
  },
  {
    ad: 'Amazon Seller — sipariş raporu',
    kaynak: 'Amazon Seller Central sipariş raporu kolonları (yeniden oluşturuldu)',
    beklenen: 'sales',
    basliklar: ['amazon-order-id', 'purchase-date', 'order-status', 'sku', 'item-name', 'quantity-purchased', 'item-price', 'item-tax', 'ship-city', 'ship-country'],
    satirlar: coklu([
      ['406-1234567-1234567', '2026-01-05T10:12:00Z', 'Shipped', 'TSH-001', 'Pamuk Tisort', '2', '299.90', '59.98', 'Istanbul', 'TR'],
      ['406-7654321-7654321', '2026-01-06T14:03:00Z', 'Shipped', 'CNT-014', 'Kanvas Canta', '1', '450.00', '90.00', 'Ankara', 'TR'],
      ['406-1112223-3334445', '2026-01-07T09:41:00Z', 'Pending', 'CZD-007', 'Deri Cuzdan', '3', '600.00', '120.00', 'Izmir', 'TR']
    ], 12)
  },
  {
    ad: 'Stripe — ödeme dökümü',
    kaynak: 'Stripe payments export kolonları (yeniden oluşturuldu)',
    beklenen: 'financial',
    basliklar: ['id', 'Created date (UTC)', 'Amount', 'Amount Refunded', 'Currency', 'Fee', 'Net', 'Status', 'Description', 'Customer Email'],
    satirlar: coklu([
      ['ch_3Ab1', '2026-01-05 10:12', '1416.00', '0.00', 'try', '41.06', '1374.94', 'Paid', 'Siparis #1001', 'ali@ornek.com'],
      ['ch_3Ab2', '2026-01-06 14:03', '531.00', '0.00', 'try', '15.40', '515.60', 'Paid', 'Siparis #1002', 'ayse@ornek.com'],
      ['ch_3Ab3', '2026-01-07 09:41', '1050.20', '1050.20', 'try', '30.46', '-30.46', 'Refunded', 'Siparis #1003', 'mehmet@ornek.com']
    ], 12)
  },
  {
    ad: 'QuickBooks — fatura listesi',
    kaynak: 'QuickBooks invoice export kolonları (yeniden oluşturuldu)',
    beklenen: 'financial',
    basliklar: ['Invoice No', 'Invoice Date', 'Due Date', 'Customer', 'Description', 'Amount', 'Tax Amount', 'Total', 'Currency', 'Status'],
    satirlar: coklu([
      ['INV-1001', '05/01/2026', '05/02/2026', 'ABC Ltd', 'Consulting', '10000.00', '2000.00', '12000.00', 'TRY', 'Paid'],
      ['INV-1002', '12/01/2026', '12/02/2026', 'DEF Inc', 'Software', '25400.50', '5080.10', '30480.60', 'TRY', 'Open'],
      ['INV-1003', '20/01/2026', '20/02/2026', 'GHI Trade', 'Maintenance', '7500.00', '1500.00', '9000.00', 'TRY', 'Paid']
    ], 12)
  },
  {
    ad: 'Türkçe stok/depo listesi (Excel)',
    kaynak: 'Yaygın Türkçe stok takip dosyası',
    beklenen: 'inventory',
    basliklar: ['Stok Kodu', 'Stok Adı', 'Barkod', 'Depo', 'Mevcut Miktar', 'Kritik Seviye', 'Birim'],
    satirlar: coklu([
      ['STK-001', 'Pamuk Tisort M', '8691234567895', 'Merkez', '120', '30', 'Adet'],
      ['STK-002', 'Kanvas Canta', '8699876543210', 'Sube-1', '18', '25', 'Adet'],
      ['STK-003', 'Deri Cuzdan', '8695555666677', 'Merkez', '64', '20', 'Adet']
    ], 12)
  },
  {
    ad: 'Türkçe e-ticaret sipariş raporu (pazaryeri)',
    kaynak: 'Türk pazaryeri satıcı paneli sipariş raporu (yeniden oluşturuldu)',
    beklenen: 'sales',
    basliklar: ['Sipariş Numarası', 'Sipariş Tarihi', 'Alıcı', 'Ürün Adı', 'Barkod', 'Adet', 'Birim Fiyat', 'Toplam Tutar', 'Komisyon', 'Kargo Durumu'],
    satirlar: coklu([
      ['SPR-100001', '05/01/2026', 'Ali Y.', 'Pamuk Tisort M', '8691234567895', '2', '299,90', '599,80', '65,98', 'Teslim Edildi'],
      ['SPR-100002', '06/01/2026', 'Ayse D.', 'Kanvas Canta', '8699876543210', '1', '450,00', '450,00', '49,50', 'Kargoda'],
      ['SPR-100003', '07/01/2026', 'Mehmet K.', 'Deri Cuzdan', '8695555666677', '3', '600,00', '1.800,00', '198,00', 'Hazirlaniyor']
    ], 12)
  },
  {
    ad: 'Belediye açık verisi (iş verisi DEĞİL)',
    kaynak: 'data.ibb.gov.tr biçimindeki idari tablo — genel tablo çıkmalı',
    beklenen: 'generic_tabular',
    basliklar: ['Yıl', 'İlçe', 'Karar Türü', 'Karar Sayısı'],
    satirlar: coklu([
      ['2024', 'Kadıköy', 'Trafik Düzenlemesi', '145'],
      ['2024', 'Beşiktaş', 'Yaya Geçidi', '89'],
      ['2025', 'Üsküdar', 'Sinyalizasyon', '212']
    ], 12)
  }
];

export function csvYap(senaryo: Senaryo): string {
  const kacir = (deger: string) => (/[",;\n]/.test(deger) ? `"${deger.replace(/"/g, '""')}"` : deger);
  return [senaryo.basliklar.map(kacir).join(','), ...senaryo.satirlar.map((satir) => satir.map(kacir).join(','))].join('\n');
}

/**
 * Rapor yalnızca betik DOĞRUDAN çalıştırıldığında yazdırılır; test dosyası
 * senaryoları buradan içe aktardığı için içe aktarma sırasında çıktı üretmez.
 */
function raporla(): void {
  let dogru = 0;
  const satirlar: string[] = [];

  for (const senaryo of SENARYOLAR) {
    const sonuc = analyzeDatasetIntelligence(csvYap(senaryo), 'denetim', `${senaryo.ad}.csv`);
    const bulunan = sonuc.classification.primaryType;
    const skor = sonuc.classification.scores[bulunan];
    const beklenenSkor = sonuc.classification.scores[senaryo.beklenen];
    const gecti = bulunan === senaryo.beklenen;
    if (gecti) dogru += 1;

    satirlar.push(
      `${gecti ? '✅' : '❌'}  ${senaryo.ad}\n` +
      `    beklenen: ${senaryo.beklenen} (${beklenenSkor})   bulunan: ${bulunan} (${skor})   güven: ${sonuc.classification.confidenceBand}\n` +
      `    kaynak  : ${senaryo.kaynak}\n` +
      (gecti ? '' : `    eşleşen sinyaller: ${sonuc.classification.matchedSignals.join(' | ') || '(hiçbiri)'}\n`) +
      `    tüm skorlar: ${Object.entries(sonuc.classification.scores).filter(([, v]) => v > 0).map(([k, v]) => `${k}=${v}`).join(', ') || '(hepsi 0)'}`
    );
  }

  console.log('\n══ SINIFLANDIRICI DENETİMİ — gerçek dışa aktarım başlıklarıyla ══\n');
  console.log(satirlar.join('\n\n'));
  console.log(`\n── SONUÇ: ${dogru}/${SENARYOLAR.length} doğru ──\n`);

}

function gercekDosyaRaporla(filePath: string, expected?: DatasetType): void {
  const absolutePath = resolve(filePath);
  const startedAt = performance.now();
  const content = readFileSync(absolutePath, 'utf8');
  const result = analyzeDatasetIntelligence(content, 'gercek-dosya-denetimi', basename(absolutePath));
  const durationMs = Math.round(performance.now() - startedAt);
  const profile = result.profile;

  console.log('\n══ GERÇEK DOSYA SINIFLANDIRICI DENETİMİ ══\n');
  console.log(`Dosya        : ${absolutePath}`);
  console.log(`Boyut        : ${(Buffer.byteLength(content) / 1024 / 1024).toFixed(2)} MiB`);
  console.log(`Satır / kolon: ${profile.rowCount.toLocaleString('tr-TR')} / ${profile.columnCount}`);
  console.log(`Bulunan      : ${result.classification.primaryType} (${result.classification.confidenceBand})`);
  if (expected) console.log(`Beklenen     : ${expected} — ${result.classification.primaryType === expected ? '✅' : '❌'}`);
  console.log(`Skorlar      : ${Object.entries(result.classification.scores).map(([key, value]) => `${key}=${value}`).join(', ')}`);
  console.log(`Gerekçeler   : ${result.classification.matchedSignals.join(' | ') || '(hiçbiri)'}`);
  console.log(`Tarih alanı  : ${profile.dateColumns.map((column) => `${column.name} (${column.minDate} → ${column.maxDate})`).join(', ') || '(yok)'}`);
  console.log(`Tekrarlı satır: ${profile.duplicateRowCount.toLocaleString('tr-TR')} (%${profile.duplicateRowRate})`);
  console.log(`Kolon rolleri: ${profile.columns.map((column) => `${column.name}:${column.type}/${column.role}`).join(', ')}`);
  console.log(`Kalite       : ${result.quality.score}/100 — ${result.quality.issues.map((issue) => `${issue.severity}:${issue.column ? `${issue.column}:` : ''}${issue.message}`).join(' | ') || 'uyarı yok'}`);
  console.log(`Süre         : ${durationMs.toLocaleString('tr-TR')} ms\n`);
}

if (process.argv[1] && process.argv[1].endsWith('siniflandirici-denetimi.ts')) {
  const fileFlag = process.argv.indexOf('--file');
  if (fileFlag >= 0) {
    const filePath = process.argv[fileFlag + 1];
    if (!filePath) throw new Error('--file için dosya yolu gerekli.');
    const expectedFlag = process.argv.indexOf('--expected');
    gercekDosyaRaporla(filePath, expectedFlag >= 0 ? process.argv[expectedFlag + 1] as DatasetType : undefined);
  } else {
    raporla();
  }
}
