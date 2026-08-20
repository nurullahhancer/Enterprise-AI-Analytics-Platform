import crypto from 'node:crypto';
import logger from './logger';

interface TransactionalEmail {
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
}

export function isEmailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim() && process.env.EMAIL_FROM?.trim());
}

export async function sendTransactionalEmail(message: TransactionalEmail): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  if (!apiKey || !from) {
    if (process.env.NODE_ENV === 'production' && process.env.REQUIRE_EMAIL_VERIFICATION === 'true') {
      throw new Error('E-posta servisi yapılandırılmadı.');
    }
    logger.info('İşlem e-postası geliştirme ortamında atlandı.', {
      recipientHash: crypto.createHash('sha256').update(message.to).digest('hex').slice(0, 12),
      subject: message.subject,
    });
    return;
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': message.idempotencyKey.slice(0, 256),
      'User-Agent': 'ReAi-SaaS/1.0',
    },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      from,
      to: [message.to],
      subject: message.subject,
      text: message.text,
    }),
  });

  if (!response.ok) {
    await response.body?.cancel();
    logger.error('İşlem e-postası gönderilemedi.', { status: response.status });
    throw new Error('E-posta gönderilemedi.');
  }
  await response.body?.cancel();
}

/**
 * Kullanıcıya gidecek bağlantıyı üretir (davet, şifre sıfırlama, doğrulama).
 *
 * `APP_URL` tanımsızsa sabit bir varsayılana düşmek sessiz bir arıza üretir:
 * bağlantı oluşur, e-posta gider, kullanıcı tıklar ve hiçbir şey olmaz. Üretimde
 * bunu fark etmenin tek yolu, davet ettiğiniz kişinin size "çalışmıyor"
 * demesidir.
 *
 * Bu yüzden yalnızca geliştirme ortamında varsayılana düşülür; diğer her yerde
 * eksik yapılandırma yüksek sesle hata verir.
 */
export function appLink(pathname: string, params: Record<string, string>): string {
  const configured = (process.env.APP_URL || '').trim();
  if (!configured && process.env.NODE_ENV === 'production') {
    throw Object.assign(new Error('APP_URL tanımlı değil; davet ve şifre sıfırlama bağlantıları üretilemez.'), {
      status: 503,
      code: 'APP_URL_NOT_CONFIGURED'
    });
  }
  const baseUrl = (configured || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
  const url = new URL(pathname, `${baseUrl}/`);
  Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
  return url.toString();
}

