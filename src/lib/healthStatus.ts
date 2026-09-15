/**
 * Saglik ucunun HTTP durum kodu karari.
 *
 * NEDEN AYRI BIR DOSYA: karar `server.ts` icinde satir ici yazilmisti ve
 * `NODE_ENV === 'test'` yolunda ML servisi her zaman "ok" sayildigi icin
 * bozuk yol hic test edilemiyordu. Saf fonksiyon olarak ayrilinca sinanabilir.
 *
 * KURAL: 503 yalnizca ZORUNLU bagimliliklar icin verilir.
 *
 * Onceki davranis `database && mlService && auth ? 200 : 503` idi; yani Python
 * ML servisi ulasilamaz oldugunda uygulamanin tamami "olu" bildiriliyordu.
 * Oysa bu depo tam da bu durum icin bir yedek tasiyor:
 * `src/server/ml/forecastEngine.ts` "servis ulasilamadiginda devreye giren
 * yedek motor" olarak yazilmis ve `sync`/analiz yollari onsuz calisiyor.
 *
 * Etkisi operasyoneldir: bir orkestratör (Kubernetes readiness/liveness, yuk
 * dengeleyici saglik yoklamasi) 503 gordugunde ornegi trafikten alir ya da
 * yeniden baslatir. Boylece OPSIYONEL bir bagimliligin kesintisi, zarif
 * bozulma yerine GERCEK bir kesintiye donusur — kullanicilar giris bile
 * yapamaz, oysa veritabani ve kimlik dogrulama saglamdir.
 *
 * Gorunurluk kaybolmaz: govde hala `degraded` der ve `checks.mlService`
 * `error` kalir, yani operator durumu gorur.
 */
export interface HealthChecks {
  /** Zorunlu: veri olmadan urun hicbir sey yapamaz. */
  database: boolean;
  /** Zorunlu: kimlik dogrulama yapilandirilmamissa hic kimse giremez. */
  authentication: boolean;
  /** Opsiyonel: TypeScript yedek motoru bu servis olmadan da tahmin uretir. */
  mlService: boolean;
}

export interface HealthVerdict {
  statusCode: 200 | 503;
  status: 'ok' | 'degraded';
}

export function healthVerdict(checks: HealthChecks): HealthVerdict {
  const requiredOk = checks.database && checks.authentication;
  const everythingOk = requiredOk && checks.mlService;
  return {
    statusCode: requiredOk ? 200 : 503,
    status: everythingOk ? 'ok' : 'degraded'
  };
}
