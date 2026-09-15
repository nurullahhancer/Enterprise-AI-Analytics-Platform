/**
 * Yapay zekâ özelliklerinin kullanılabilirliği ve **kullanıcıya anlatılabilir**
 * karşılığı.
 *
 * Önceki mesajlar mühendis diliyle yazılmıştı: "AI özelliği için servis
 * anahtarı henüz yapılandırılmadı." Bu cümleyi okuyan bir bakkal ne olduğunu,
 * kimin çözeceğini ve bu arada sistemin işe yarayıp yaramadığını bilmiyor.
 *
 * Buradaki metinler üç şeyi birden söyler: ne olmadığını, kimin
 * açabileceğini ve **asistan olmadan neyin çalışmaya devam ettiğini**. Sonuncusu
 * önemli: ürünün sayısal tarafı yapay zekâdan bağımsız çalışır ve kullanıcı
 * bir hata mesajı yüzünden ürünün tamamının bozuk olduğunu sanmamalıdır.
 */

import { getAiConfiguration } from './provider';

export type AiAvailabilityReason = 'READY' | 'NOT_CONFIGURED' | 'DATA_SHARING_DISABLED';

export interface AiAvailability {
  available: boolean;
  reason: AiAvailabilityReason;
  /** `available` false ise kullanıcıya gösterilecek metin. */
  message: string | null;
  /** HTTP karşılığı (503 yapılandırma eksik, 403 yönetici kapatmış). */
  status: number | null;
  code: string | null;
}

const CALISMAYA_DEVAM = 'Gösterge paneli, hedefler, raporlar ve tahmin bu özellikten bağımsız çalışmaya devam eder.';

export function checkAiAvailability(): AiAvailability {
  if (!getAiConfiguration().configured) {
    return {
      available: false,
      reason: 'NOT_CONFIGURED',
      status: 503,
      code: 'AI_NOT_CONFIGURED',
      message: `Yapay zekâ asistanı bu kurulumda henüz açık değil. Açılması için platform sağlayıcınıza başvurun. ${CALISMAYA_DEVAM}`
    };
  }
  if (process.env.ALLOW_EXTERNAL_AI_DATA !== 'true') {
    return {
      available: false,
      reason: 'DATA_SHARING_DISABLED',
      status: 403,
      code: 'AI_DATA_SHARING_DISABLED',
      message: `Verilerinizin yapay zekâ servisine gönderilmesi kapalı olduğu için asistan yanıt veremiyor. Bu bilinçli bir gizlilik ayarıdır; açılmasını istiyorsanız yöneticinize başvurun. ${CALISMAYA_DEVAM}`
    };
  }
  return { available: true, reason: 'READY', status: null, code: null, message: null };
}

/** Hata gövdesi: `{ status, body }` doğrudan `res.status(...).json(...)`'a verilir. */
export function aiUnavailableResponse(availability: AiAvailability): { status: number; body: { error: { code: string; message: string; reason: AiAvailabilityReason } } } {
  return {
    status: availability.status ?? 503,
    body: {
      error: {
        code: availability.code ?? 'AI_NOT_CONFIGURED',
        message: availability.message ?? 'Yapay zekâ özelliği şu anda kullanılamıyor.',
        reason: availability.reason
      }
    }
  };
}
