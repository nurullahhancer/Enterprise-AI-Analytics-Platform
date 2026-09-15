import type { DatasetProfile, QualityResult, QualityIssue, DatasetType, SemanticColumnMapping } from './types';

const clampScore = (value: number) => Math.max(0, Math.min(100, Math.round(value)));


/**
 * ALAN FARKINDALIKLI KALITE: "eksik" her zaman "bozuk" DEMEK DEGILDIR.
 *
 * OLCULDU (2026-09-05, 40 satirlik gercekci police+hasar dosyasi):
 *
 *   anlamsiz dosya (a,b,c)  -> kalite 97, eslesen alan 0
 *   gercek sigorta dosyasi  -> kalite 71, eslesen alan 7
 *
 * Yani urun dosyayi NE KADAR IYI ANLADIYSA O KADAR CEZALANDIRIYORDU. Kesintiler
 * incelendiginde hepsi alan bilgisi acisindan YANLISTI:
 *
 *   "hasar_no kolonunun %65'i bos"       Policelerin cogunda hasar YOKTUR.
 *                                        Bos hasar numarasi DOGRU durumdur;
 *                                        %65 bos = %35 hasar frekansi (yuksek).
 *   "bitis_tarihi'nde 9 gelecek tarih"   Police bitis tarihi ZATEN gelecektedir;
 *                                        yururlukteki police demektir.
 *
 * COZUM eslesme sayisini skora KARISTIRMAK DEGILDIR — o, iyi tanimli bir veri
 * kalitesi metrigini bozardi. Cozum kurallari alan farkindalikli yapmaktir:
 * beklenen seyreklik ve beklenen gelecek tarih CEZALANDIRILMAZ, yalnizca
 * bilgi olarak raporlanir.
 */

/**
 * Bos olmasi BEKLENEN alanlar: bunlar yalnizca olay GERCEKLESMISSE dolar.
 * Bir police dosyasinda hasar kolonlarinin cogunlukla bos olmasi saglikli
 * portfoyun isaretidir; tersi (her policede hasar) felaket demektir.
 */
const SEYREKLIGI_BEKLENEN_ALANLAR = new Set([
  'claim_no', 'claim_number', 'claim_id', 'claim_paid', 'claim_amount',
  'claim_status', 'claim_event_date', 'claim_notification_date',
  'claim_close_date', 'claim_reserve', 'outstanding_reserve',
  'salvage_amount', 'subrogation_amount', 'endorsement_no', 'cancellation_date',
  'cancellation_reason', 'close_date'
]);

/**
 * Gelecek tarih tasimasi BEKLENEN alanlar: bir sozlesmenin bitis/vade tarihi
 * gelecekte olmazsa sozlesme zaten yururlukte degildir.
 */
const GELECEK_TARIHI_BEKLENEN_ALANLAR = new Set([
  'policy_end_date', 'policy_expiry_date', 'valid_to', 'coverage_end_date',
  'maturity_date', 'renewal_date', 'due_date', 'vade_tarihi'
]);

export function evaluateDataQuality(
  profile: DatasetProfile,
  primaryType?: DatasetType,
  semanticMapping?: SemanticColumnMapping
): QualityResult {
  const issues: QualityIssue[] = [];
  let scoreDeduction = 0;
  let blocksAnalysis = false;

  const columnKey = (column: DatasetProfile['columns'][number]) =>
    (column.normalizedName ?? column.name)
      .toLocaleLowerCase('tr-TR')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const profileColumnKeys = new Set(profile.columns.map(columnKey));

  /** Kolon adindan eslesmis anlamsal alan anahtarini bulur. */
  const kolonunAlani = new Map<string, string>();
  for (const alan of semanticMapping?.fields ?? []) {
    if (alan.status === 'mapped' && alan.column) kolonunAlani.set(alan.column, alan.field);
  }
  const seyrekligiBekleniyor = (adi: string) => {
    const alan = kolonunAlani.get(adi);
    return alan !== undefined && SEYREKLIGI_BEKLENEN_ALANLAR.has(alan);
  };
  const gelecekTarihiBekleniyor = (adi: string) => {
    const alan = kolonunAlani.get(adi);
    return alan !== undefined && GELECEK_TARIHI_BEKLENEN_ALANLAR.has(alan);
  };
  const isCanonicalFinancial = primaryType === 'financial'
    && profileColumnKeys.has('belge turu')
    && profileColumnKeys.has('belge turu kaynagi');
  /**
   * Kanonik muhasebe satırı tek bir belge türünü temsil eder: satış
   * faturasında maliyet/ödeme, giderde net satış, tahsilatta KDV alanı
   * yapısal olarak boştur. Bu boşluklar eksik veri değil, şemanın
   * ayrıştırıcı tasarımıdır.
   */
  const canonicalStructuralFields = new Set([
    'vade tarihi', 'tahsilat tarihi', 'vergi no', 'aciklama', 'hesap kodu',
    'kategori', 'gider turu', 'kur', 'matrah', 'kdv orani', 'kdv tutari',
    'net tutar', 'maliyet', 'indirilecek kdv', 'tahsilat tutari', 'odeme tutari'
  ]);
  const isStructuralBlankColumn = (column: DatasetProfile['columns'][number]) =>
    isCanonicalFinancial && canonicalStructuralFields.has(columnKey(column));

  // 1. Insufficient rows check
  if (profile.rowCount < 30) {
    issues.push({
      message: `Veri setinde yalnızca ${profile.rowCount} satır bulunuyor (güvenilir analiz için en az 30 satır gereklidir).`,
      severity: 'high',
      recommendation: 'Daha geniş bir veri seti yükleyerek modellerin eğitilmesini sağlayın.'
    });
    scoreDeduction += 35;
    blocksAnalysis = true;
  }

  // 2. Duplicate rows check
  if (profile.duplicateRowRate > 5) {
    issues.push({
      message: `Veri setinde %${profile.duplicateRowRate} oranında mükerrer/tekrarlı satır tespit edildi.`,
      severity: 'medium',
      recommendation: 'Tekrarlanan satırları temizleyerek veri kalitesini artırın.'
    });
    scoreDeduction += Math.min(15, Math.round(profile.duplicateRowRate));
  }

  // 3. Column checks
  const metricColumns = profile.columns.filter((c) => c.role === 'metric');
  const requiredMetricColumns = metricColumns.filter((column) => !isStructuralBlankColumn(column));
  let highNullMetricCount = 0;
  let invalidValueCount = 0;
  let futureDateCount = 0;
  let encodingErrorCount = 0;
  let categoryCollisionCount = 0;

  for (const col of profile.columns) {
    invalidValueCount += col.invalidValueCount ?? 0;
    // Beklenen gelecek tarihler `validity`/`timeliness` boyut skorlarini da
    // besliyordu; yalnizca kesintiyi atlamak yetmez, birikime de girmemeli.
    if (!gelecekTarihiBekleniyor(col.name)) futureDateCount += col.futureDateCount ?? 0;
    encodingErrorCount += col.encodingErrorCount ?? 0;
    categoryCollisionCount += col.normalizedCategoryCollisionCount ?? 0;
    // High missing values
    if (col.nullRate > 30 && !isStructuralBlankColumn(col)) {
      if (seyrekligiBekleniyor(col.name)) {
        // Olay bazli alan: yalnizca olay gerceklestiginde dolar. Boslugu bir
        // kalite kusuru degil, PORTFOY BILGISIDIR (burada hasar frekansi).
        issues.push({
          column: col.name,
          message: `'${col.name}' kolonunun %${col.nullRate.toFixed(1)}'i boş — bu alan yalnızca ilgili olay gerçekleştiğinde dolar, beklenen durumdur.`,
          severity: 'low',
          recommendation: 'İşlem gerekmiyor; doluluk oranı olay sıklığını (ör. hasar frekansı) gösterir.'
        });
      } else {
        issues.push({
          column: col.name,
          message: `'${col.name}' kolonunun %${col.nullRate.toFixed(1)}'i boş değer içeriyor.`,
          severity: col.nullRate > 60 ? 'high' : 'medium',
          recommendation: 'Eksik veri doldurma (imputation) uygulayın veya kaynağı denetleyin.'
        });
        scoreDeduction += col.nullRate > 60 ? 12 : 6;
        if (col.role === 'metric') {
          highNullMetricCount++;
        }
      }
    }

    // Constant column
    if (col.isConstant && profile.rowCount > 1 && !isStructuralBlankColumn(col)) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonu tüm satırlarda tek bir sabit değer içeriyor.`,
        severity: 'low',
        recommendation: 'Bilgi taşımayan sabit kolonları veri setinden çıkarabilirsiniz.'
      });
      scoreDeduction += 4;
    }

    // Excessive cardinality on dimension
    if (col.role === 'dimension' && col.cardinalityRatio > 0.8 && profile.rowCount > 20) {
      issues.push({
        column: col.name,
        message: `'${col.name}' boyutu %${Math.round(col.cardinalityRatio * 100)} oranında benzersiz değer içeriyor.`,
        severity: 'medium',
        recommendation: 'Yüksek kardinalite gruplamayı zorlaştırabilir, kategorileri basitleştirin.'
      });
      scoreDeduction += 6;
    }

    // Outlier density on metrics
    if (col.role === 'metric' && col.outlierRate > 10) {
      issues.push({
        column: col.name,
        message: `'${col.name}' metriğinde %${col.outlierRate.toFixed(1)} oranında IQR aykırı değer bulundu.`,
        severity: 'medium',
        recommendation: 'Uç değerleri inceleyerek veri giriş hatası veya olağandışı hareketleri teyit edin.'
      });
      scoreDeduction += 6;
    }

    if ((col.invalidValueCount ?? 0) > 0) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonunda ${col.invalidValueCount} geçersiz tarih/değer biçimi bulundu.`,
        severity: col.validValueRate < 0.8 ? 'high' : 'medium',
        recommendation: 'Kaynak biçimini tek bir doğrulanmış standarda dönüştürün; geçersiz kayıtlar analize katılmamalıdır.'
      });
      scoreDeduction += col.validValueRate < 0.8 ? 10 : 5;
    }

    if ((col.futureDateCount ?? 0) > 0 && !gelecekTarihiBekleniyor(col.name)) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonunda ${col.futureDateCount} gelecekte tarihli kayıt bulundu.`,
        severity: 'medium',
        recommendation: 'Saat dilimi ve kaynak tarihlerini kontrol edin; planlanan kayıt değilse düzeltin.'
      });
      scoreDeduction += 5;
    }

    if ((col.encodingErrorCount ?? 0) > 0) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonunda ${col.encodingErrorCount} olası karakter kodlama bozulması bulundu.`,
        severity: 'medium',
        recommendation: 'Dosyayı UTF-8 olarak yeniden dışa aktarın ve bozuk karakterleri kaynak sistemde doğrulayın.'
      });
      scoreDeduction += 6;
    }

    if ((col.normalizedCategoryCollisionCount ?? 0) > 0) {
      issues.push({
        column: col.name,
        message: `'${col.name}' kolonunda büyük/küçük harf veya boşluk farkından oluşan ${col.normalizedCategoryCollisionCount} tutarsız kategori varyantı bulundu.`,
        severity: 'low',
        recommendation: 'Kategori etiketlerini kaynakta kanonik bir sözlüğe göre standardize edin.'
      });
      scoreDeduction += Math.min(5, col.normalizedCategoryCollisionCount);
    }
  }

  /**
   * BASLIKSIZ DOSYA: sessiz veri kaybi. Ilk VERI satiri baslik olarak
   * tuketildigi icin bir kayit yok olur ve kolon adlari anlamsiz oldugundan
   * hicbir anlamsal esleme calismaz. Kullanici bunu bilmeden "urun benim
   * dosyami anlamiyor" sonucuna varir; sebebi soylenmelidir.
   */
  if (profile.looksHeaderless) {
    issues.push({
      message: 'Dosyada başlık satırı bulunamadı; ilk veri satırı sütun adı olarak kullanıldı. Bu nedenle bir kayıt eksik sayılıyor ve alan eşleştirmesi çalışmıyor.',
      severity: 'high',
      recommendation: 'Dosyanın ilk satırına sütun adlarını ekleyip yeniden yükleyin veya içe aktarım sırasında "başlık satırı yok" seçeneğini işaretleyin.'
    });
    scoreDeduction += 25;
  }

  /**
   * HIC ALAN ESLESMEDI AMA YAKIN ADAYLAR VAR — "SESSIZ SIFIR" SORUNU.
   *
   * OLCULDU (2026-09-05): bir QuickBooks ihracati (`Date, Transaction Type,
   * Num, Name, Memo/Description, Account, Split, Amount, Balance`) `financial`
   * olarak siniflaniyor ama SIFIR alan esliyor; 7 aday 0.38-0.70 araliginda
   * belirsiz kaliyor. Kullaniciya yalnizca bos bir sonuc donuyordu — ne
   * "eslesmedi" deniyor ne de ne yapmasi gerektigi soyleniyordu.
   *
   * Belirsiz aday VARLIGI onemli bir ayrimdir: dosya taninabilir bir muhasebe
   * dosyasidir, sadece basliklar yabanci. Bu yuzden mesaj "veri bozuk" demez,
   * dogru eylemi onerir.
   */
  if (semanticMapping) {
    const eslesen = semanticMapping.fields.filter((f) => f.status === 'mapped').length;
    const belirsiz = semanticMapping.fields.filter((f) => f.status === 'ambiguous').length;
    if (eslesen === 0 && belirsiz >= 3) {
      issues.push({
        message: `Sütun adlarının hiçbiri tanınan bir alana eşleşmedi (${belirsiz} aday düşük güvenle yakın kaldı). Dosya yabancı başlıklı bir muhasebe programından geliyorsa Türkçe başlıklı şablonla yeniden dışa aktarın ya da alan eşleştirmesini elle onaylayın.`,
        severity: 'high',
        recommendation: 'İçe aktarım ekranındaki eşleştirme adımında adayları onaylayın veya Türkçe başlıklı dışa aktarım kullanın.'
      });
      scoreDeduction += 15;
    }
  }

  const currencyField = semanticMapping?.fields.find((field) =>
    field.semanticType === 'CURRENCY' && field.status === 'mapped' && field.column
  );
  const currencyColumn = currencyField?.column
    ? profile.columns.find((column) => column.name === currencyField.column)
    : profile.columns.find((column) => /^(currency|para birimi|doviz|döviz)$/i.test(column.normalizedName ?? column.name));
  if (currencyColumn && currencyColumn.uniqueCount > 1) {
    issues.push({
      column: currencyColumn.name,
      message: `'${currencyColumn.name}' kolonunda ${currencyColumn.uniqueCount} farklı para birimi bulundu; parasal toplamlar doğrudan birleştirilemez.`,
      severity: 'high',
      recommendation: 'Kur tarihi ve kur kaynağıyla ortak raporlama para birimine dönüştürmeden finansal toplam üretmeyin.'
    });
    scoreDeduction += 12;
    categoryCollisionCount += currencyColumn.uniqueCount - 1;
  }

  // Check if all metrics are mostly null
  if (requiredMetricColumns.length > 0
    && highNullMetricCount === requiredMetricColumns.length
    && requiredMetricColumns.every((c) => c.nullRate > 50)) {
    blocksAnalysis = true;
    issues.push({
      message: 'Veri setindeki tüm sayısal metrik kolonların %50\'den fazlası boş.',
      severity: 'high',
      recommendation: 'Analiz çalıştırılabilmesi için temel metrik kolonlarının doldurulması gerekir.'
    });
  }

  // Tarihler arasındaki aralığın düzensiz olması tek başına kalite sorunu
  // değildir. Satış işlemleri ve doğum tarihleri doğal olarak eşit aralıklı
  // olmaz. Beklenen bir takvim/cadence bilgisi olmadan ceza vermek, temiz
  // olay verisini hatalı biçimde kusurlu gösterirdi.

  // Beklenen seyreklik `completeness` payindan da DUSULUR. Aksi halde kullaniciya
  // "bu bosluk beklenen durumdur" denip skor yine de dusurulurdu; ayni celiskinin
  // sessiz hali. Yapisal bos kolonlar zaten ayni gerekceyle disarida tutuluyor.
  const completenessColumns = profile.columns.filter(
    (column) => !isStructuralBlankColumn(column) && !seyrekligiBekleniyor(column.name)
  );
  const totalCells = Math.max(1, profile.rowCount * Math.max(1, completenessColumns.length));
  const totalNullCells = completenessColumns.reduce((sum, column) => sum + Math.round(profile.rowCount * column.nullRate / 100), 0);
  const completeness = clampScore(100 - totalNullCells / totalCells * 100);
  const validity = clampScore(100 - (invalidValueCount + futureDateCount + encodingErrorCount) / totalCells * 100 * 4);
  const consistency = clampScore(100 - categoryCollisionCount / Math.max(1, profile.rowCount) * 100);
  const uniqueness = clampScore(100 - profile.duplicateRowRate);
  const timeliness = clampScore(100 - futureDateCount / Math.max(1, profile.rowCount) * 100 * 2);
  const sampleReliability = profile.rowCount >= 100 ? 100 : profile.rowCount >= 30 ? 80 : profile.rowCount >= 10 ? 50 : 20;
  const metricPenalty = metricColumns.length === 0
    ? 0
    : metricColumns.reduce((sum, column) => sum + Math.min(
        30,
        (isStructuralBlankColumn(column) ? 0 : column.nullRate * 0.3) + column.outlierRate * 0.2
      ), 0) / metricColumns.length;
  const statisticalReliability = clampScore(sampleReliability - metricPenalty);
  const dimensions = { completeness, validity, consistency, uniqueness, timeliness, statisticalReliability };
  const dimensionalScore = clampScore(
    completeness * 0.22
    + validity * 0.22
    + consistency * 0.16
    + uniqueness * 0.14
    + timeliness * 0.1
    + statisticalReliability * 0.16
  );
  const finalScore = Math.min(clampScore(100 - scoreDeduction), dimensionalScore);

  return {
    score: finalScore,
    dimensions,
    issues,
    blocksAnalysis
  };
}
