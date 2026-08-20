/**
 * "Gerçekten test koşusunda mıyız?" sorusunun **tek** cevabı.
 *
 * Projede üç güvenlik kontrolü test modunda gevşiyor: JWT sırrı depoda gömülü
 * bir sabite düşüyor, bearer token her istemciye veriliyor ve herkese açık
 * kayıt açılıyor. Bunların hepsi tek bir çevre değişkenine (`NODE_ENV=test`)
 * bağlıydı. Bir dağıtımda bu değişkenin yanlışlıkla `test` olması — barındırma
 * platformunun varsayılanı, yanlış kopyalanmış bir `.env`, farklı bir giriş
 * betiği — üç korumayı birden kaldırırdı ve JWT sırrı **herkesin okuyabildiği**
 * bir sabit olurdu.
 *
 * `NODE_ENV=test` tek başına yeterli değil; süreç ayrıca test koşucusu
 * tarafından başlatılmış olmalı. `VITEST` değişkenini Vitest kendi süreçlerine
 * koyar; bir üretim dağıtımının bunu kazara üretmesi mümkün değildir.
 *
 * Yanlış yapılandırılmış bir dağıtım artık gevşemek yerine **kapalı** tarafa
 * düşer: kimlik doğrulama "yapılandırılmadı" der ve sistem çalışmayı reddeder.
 * Sessizce güvensiz çalışmaktansa açıkça durmak doğrudur.
 */
export function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test' && Boolean(process.env.VITEST);
}
