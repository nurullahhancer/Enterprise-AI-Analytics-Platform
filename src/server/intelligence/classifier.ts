import { normalizeLabel } from '../ml/parser';
import type { DatasetProfile, SemanticClassification, DatasetType, ConfidenceBand } from './types';
import { detectColumnSignatures, detectDatasetSignatures, ValueSignature } from './valueSignatures';

interface SignalDefinition {
  id: string;
  description: string;
  weight: number;
  evaluate: (profile: DatasetProfile) => boolean;
}

interface CategoryDefinition {
  type: DatasetType;
  signals: SignalDefinition[];
}

const CATEGORY_DEFINITIONS: CategoryDefinition[] = [
  {
    type: 'financial',
    signals: [
      {
        id: 'fin_col_names',
        description: 'Finansal veya muhasebe alanları (KDV, matrah, fatura, vergi, cari hesap) tespit edildi',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => /kdv|matrah|fatura|vergi|tahsilat|borc|alacak|cari|muhasebe|bilanco|defter|muavele/.test(normalizeLabel(c.name)))
      },
      {
        id: 'fin_metrics',
        description: 'Finansal net/brüt tutar veya KDV metrikleri bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && /tutar|amount|net tutar|matrah|kdv|vergi|bakiye|alacak|borc/.test(normalizeLabel(c.name)))
      },
      {
        id: 'fin_fatura_date',
        description: 'İşlem/fatura tarihi ve cari kayıt yapısı mevcut',
        weight: 2.0,
        evaluate: (p) => p.dateColumns.length > 0 && p.columns.some((c) => /fatura|islem|cari|fis|dekont/.test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'sales',
    signals: [
      {
        id: 'sales_col_names',
        description: 'Satış, sipariş, ciro veya ürün kodu alanları tespit edildi',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => /satis|siparis|order|ciro|revenue|adet|miktar|urun|product|barkod|sku|sepet|cart/.test(normalizeLabel(c.name)))
      },
      {
        id: 'sales_metrics',
        description: 'Ciro, adet veya satış tutarı metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && /ciro|sales|revenue|adet|qty|quantity|satis tutari|fiyat|price/.test(normalizeLabel(c.name)))
      },
      {
        id: 'sales_dimensions',
        description: 'Ürün, kategori, müşteri veya satış kanalı boyutları mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => (c.role === 'dimension' || c.role === 'identifier') && /urun|product|kategori|category|kanal|channel|musteri|customer/.test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'hr',
    signals: [
      {
        id: 'hr_col_names',
        description: 'İnsan kaynakları ve personel alanları (maaş, departman, işe giriş) tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => /personel|calisan|employee|maas|salary|departman|department|ise giris|isten cikis|izin|devamsizlik/.test(normalizeLabel(c.name)))
      },
      {
        id: 'hr_metrics',
        description: 'Personel maaş, ücret veya devamsızlık metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && /maas|salary|ucret|prim|devamsizlik|mesai/.test(normalizeLabel(c.name)))
      },
      {
        id: 'hr_dimensions',
        description: 'Departman, unvan veya personel kimlik boyutu mevcut',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => /departman|department|unvan|pozisyon|personel id|sicil|gorev/.test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'inventory',
    signals: [
      {
        id: 'inv_col_names',
        description: 'Stok yönetimi ve depo alanları (stok adedi, depo, kritik seviye) tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => /stok|inventory|depo|warehouse|kritik seviye|raf|reorder|guvenlik stogu/.test(normalizeLabel(c.name)))
      },
      {
        id: 'inv_metrics',
        description: 'Mevcut stok adedi veya kritik eşik metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && /stok|stok adedi|stok miktari|kritik seviye|reorder/.test(normalizeLabel(c.name)))
      },
      {
        id: 'inv_dimensions',
        description: 'Depo, lokasyon veya raf bilgisi mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => /depo|warehouse|raf|lokasyon|sube/.test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'operations',
    signals: [
      {
        id: 'ops_col_names',
        // Operasyon yalnızca üretim/bakım değildir: teslimat, kargo ve sevkiyat
        // verisi de operasyonel performans verisidir ve bu ürünün hedef
        // kitlesinde en sık görülen operasyon verisi budur.
        description: 'Operasyon alanları (makine, arıza, bakım, üretim, duruş, teslimat, kargo, sevkiyat) tespit edildi',
        weight: 3.0,
        evaluate: (p) => p.columns.some((c) => /makine|machine|ekipman|equipment|ariza|failure|bakim|maintenance|uretim|production|durus|downtime|vardiya|sensor|teslim|teslimat|delivery|kargo|shipment|sevkiyat|lojistik|logistics|rota|route|sla/.test(normalizeLabel(c.name)))
      },
      {
        id: 'ops_metrics',
        description: 'Duruş süresi, arıza adedi, teslim süresi veya gecikme metriği bulundu',
        weight: 3.5,
        evaluate: (p) => p.columns.some((c) => c.role === 'metric' && /durus|downtime|ariza sayisi|uretim miktari|verim|oee|sicaklik|basinc|gecikme|delay|teslim suresi|teslimat suresi|lead time|cevrim suresi|cycle time|sla/.test(normalizeLabel(c.name)))
      },
      {
        id: 'ops_dimensions',
        description: 'Makine, hat, vardiya, taşıyıcı veya sevkiyat durumu bilgisi mevcut',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => /makine|ekipman|hat|line|vardiya|teknisyen|operator|kurye|courier|surucu|driver|arac|tasiyici|carrier|sevk durumu|teslim durumu|siparis durumu|durum|status/.test(normalizeLabel(c.name)))
      }
    ]
  },
  {
    type: 'customer_feedback',
    signals: [
      {
        id: 'feedback_col_names',
        description: 'Müşteri yorumu, şikayet veya değerlendirme alanları tespit edildi',
        weight: 2.5,
        evaluate: (p) => p.columns.some((c) => /yorum|comment|feedback|sikayet|complaint|degerlendirme|review|puan|rating|nps|anket/.test(normalizeLabel(c.name)))
      },
      {
        id: 'feedback_text_role',
        description: 'Uzun metinli serbest müşteri yorumu kolonları tespit edildi',
        weight: 4.5,
        // Uzun olması yetmez: UUID, e-posta veya stok kodu gibi kimlik benzeri
        // değerler de uzundur ve bunlar yorum değildir. Bu yüzden kolonun
        // içerik imzası kimlik türündeyse metin sinyali sayılmaz.
        evaluate: (p) => p.columns.some((c) => {
          const looksLikeText = c.role === 'text' || (c.type === 'text' && c.avgTextLength > 30);
          if (!looksLikeText) return false;
          const columnSignatures = detectColumnSignatures({
            name: c.name,
            sampleValues: c.sampleValues ?? [],
            topValues: c.topValues,
            avgTextLength: c.avgTextLength,
            uniqueCount: c.uniqueCount
          }).map((match) => match.signature);
          return !columnSignatures.some((signature) =>
            signature === 'invoice_uuid' || signature === 'email' || signature === 'sku_code' || signature === 'iban');
        })
      },
      {
        id: 'feedback_ratings',
        description: 'Memnuniyet puanı veya yıldız değerlendirme metriği bulundu',
        weight: 2.0,
        evaluate: (p) => p.columns.some((c) => /puan|rating|yildiz|score|nps/.test(normalizeLabel(c.name)))
      }
    ]
  }
];

/**
 * İçerik tabanlı kanıt: kolon **adları** değil, kolon **değerleri**.
 *
 * Bu sinyaller başlık sinyallerinin toplamına eklenmez, üstüne **bonus**
 * olarak binerler. Sebebi ölçüm bütünlüğü: aynı paydaya eklenselerdi, içerik
 * kanıtı bulunmayan dosyaların skoru sırf yeni bir sinyal tanımlandığı için
 * düşer ve daha önce doğru tanınan veri setleri "genel tablo"ya kayabilirdi.
 * Bonus, kanıt varsa yukarı çeker; yoksa hiçbir şeyi bozmaz.
 */
const CONTENT_SIGNALS: Array<{ type: DatasetType; signature: ValueSignature; weight: number }> = [
  { type: 'financial', signature: 'iban', weight: 1.0 },
  { type: 'financial', signature: 'tax_number_vkn', weight: 1.0 },
  { type: 'financial', signature: 'invoice_uuid', weight: 0.8 },
  { type: 'financial', signature: 'document_type_label', weight: 0.8 },
  { type: 'financial', signature: 'currency_amount', weight: 0.5 },

  { type: 'sales', signature: 'barcode_ean13', weight: 0.8 },
  { type: 'sales', signature: 'sku_code', weight: 0.6 },
  { type: 'sales', signature: 'currency_amount', weight: 0.5 },

  { type: 'inventory', signature: 'barcode_ean13', weight: 0.9 },
  { type: 'inventory', signature: 'sku_code', weight: 0.8 },

  { type: 'hr', signature: 'identity_number_tckn', weight: 1.2 },
  { type: 'hr', signature: 'iban', weight: 0.4 },

  { type: 'operations', signature: 'logistics_status', weight: 1.2 },

  { type: 'customer_feedback', signature: 'free_text', weight: 1.0 },
  { type: 'customer_feedback', signature: 'rating_scale', weight: 0.8 }
];

/**
 * İçerik kanıtının puana dönüşümü.
 *
 * Bilerek "eşleşen ağırlık / olası tüm ağırlıklar" oranı **kullanılmaz**: bir
 * dosyada tüm imzaların aynı anda bulunması beklenemez (bir fatura listesinde
 * hem IBAN hem barkod olması gerekmez), dolayısıyla oran yaklaşımı güçlü
 * kanıtı sistematik olarak küçültürdü. Bunun yerine her bağımsız kanıt puana
 * eklenir ve toplam bir tavanla sınırlanır — kanıtın nasıl biriktiğine daha
 * yakın bir model.
 *
 * Tavan 0.60, birincil tür eşiği 0.45: iki güçlü imza (ör. geçerli VKN +
 * IBAN) başlık hiç yardımcı olmasa bile türü tanımaya yeter; tek zayıf imza
 * (ör. yalnızca para biçimi) yetmez.
 */
const CONTENT_WEIGHT_TO_SCORE = 0.3;
const MAX_CONTENT_BONUS = 0.6;

export function classifyDataset(profile: DatasetProfile, userOverride?: DatasetType | null): SemanticClassification {
  const scores: Record<DatasetType, number> = {
    financial: 0,
    sales: 0,
    hr: 0,
    inventory: 0,
    operations: 0,
    customer_feedback: 0,
    generic_tabular: 0
  };

  const matchedSignalsMap: Record<DatasetType, string[]> = {
    financial: [],
    sales: [],
    hr: [],
    inventory: [],
    operations: [],
    customer_feedback: [],
    generic_tabular: []
  };

  for (const category of CATEGORY_DEFINITIONS) {
    let matchedWeight = 0;
    const totalWeight = category.signals.reduce((s, sig) => s + sig.weight, 0);

    for (const signal of category.signals) {
      if (signal.evaluate(profile)) {
        matchedWeight += signal.weight;
        matchedSignalsMap[category.type].push(signal.description);
      }
    }

    const normalizedScore = totalWeight > 0 ? Math.round((matchedWeight / totalWeight) * 100) / 100 : 0;
    scores[category.type] = normalizedScore;
  }

  // ── İçerik kanıtı (kolon değerleri) ─────────────────────────────────────
  const signatures = detectDatasetSignatures(profile.columns.map((column) => ({
    name: column.name,
    sampleValues: column.sampleValues ?? [],
    topValues: column.topValues,
    avgTextLength: column.avgTextLength,
    uniqueCount: column.uniqueCount
  })));

  for (const category of CATEGORY_DEFINITIONS) {
    const applicable = CONTENT_SIGNALS.filter((signal) => signal.type === category.type);
    if (applicable.length === 0) continue;
    const matchedContentWeight = applicable
      .filter((signal) => signatures.all.has(signal.signature))
      .reduce((sum, signal) => sum + signal.weight, 0);
    if (matchedContentWeight === 0) continue;

    const bonus = Math.min(MAX_CONTENT_BONUS, Math.round(matchedContentWeight * CONTENT_WEIGHT_TO_SCORE * 100) / 100);
    scores[category.type] = Math.min(1, Math.round((scores[category.type] + bonus) * 100) / 100);

    for (const signal of applicable) {
      if (!signatures.all.has(signal.signature)) continue;
      const detail = signatures.descriptionBySignature[signal.signature];
      if (detail) matchedSignalsMap[category.type].push(`İçerik kanıtı: ${detail}`);
    }
  }

  // Sort categories by score descending
  const sortedCategories = CATEGORY_DEFINITIONS
    .map((cat) => ({ type: cat.type, score: scores[cat.type] }))
    .sort((a, b) => b.score - a.score);

  const topCategory = sortedCategories[0];
  let primaryType: DatasetType = 'generic_tabular';
  let matchedSignals: string[] = [];

  if (topCategory && topCategory.score >= 0.45) {
    primaryType = topCategory.type;
    matchedSignals = matchedSignalsMap[primaryType];
  } else {
    primaryType = 'generic_tabular';
    matchedSignals = ['Genel tablo yapısı algılandı, belirgin bir dikey kategori sinyali bulunamadı.'];
  }

  // Secondary categories: score >= 0.60 and >= 0.70 * topCategory.score
  const secondaryTypes: DatasetType[] = [];
  if (primaryType !== 'generic_tabular' && topCategory) {
    for (const cat of sortedCategories) {
      if (cat.type !== primaryType && cat.score >= 0.60 && cat.score >= topCategory.score * 0.70) {
        secondaryTypes.push(cat.type);
      }
    }
  }

  const primaryScore = scores[primaryType] || 0;
  let confidenceBand: ConfidenceBand = 'low';
  if (primaryType === 'generic_tabular') {
    confidenceBand = 'medium';
  } else if (primaryScore >= 0.70) {
    confidenceBand = 'high';
  } else if (primaryScore >= 0.45) {
    confidenceBand = 'medium';
  } else {
    confidenceBand = 'low';
  }

  const isOverridden = Boolean(userOverride && userOverride.trim().length > 0);
  if (isOverridden && userOverride) {
    return {
      primaryType: userOverride,
      secondaryTypes,
      scores,
      confidenceBand: 'high',
      matchedSignals: [`Kullanıcı tarafından manuel olarak '${userOverride}' seçildi.`, ...matchedSignals],
      source: 'user_override'
    };
  }

  return {
    primaryType,
    secondaryTypes,
    scores,
    confidenceBand,
    matchedSignals,
    source: 'auto'
  };
}
