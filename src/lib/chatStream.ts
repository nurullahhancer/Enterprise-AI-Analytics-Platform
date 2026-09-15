/**
 * Sohbet akışı (SSE) sırasında `/api/chat/sessions`'ın ne zaman yeniden
 * çekileceğine karar veren SAF mantık.
 *
 * Projede DOM test altyapısı yok (bkz. `accountingImport.ts`); bu yüzden
 * bileşenin karar mantığı bileşenden ayrılır ki gerçekten test edilebilsin.
 *
 * Ölçüldü: sunucu (`src/server/routes/chat.ts`) akışın HER token olayında
 * `sessionId` alanını gönderiyor — yalnız ilk olayda değil. Bileşen eskiden
 * yalnızca "aktif bir oturum yoksa" diye kontrol ediyordu; bu kontrol, bu
 * fonksiyonun kapanışında sabit kalan bir React state değerine bakıyordu ve
 * her tek token için tekrar tekrar `true` veriyordu. 30 saniyelik bir yanıtta
 * bu, `/api/chat/sessions`'a yüzlerce eşzamanlı istek anlamına geliyordu.
 */
export function shouldFetchSessionsForStreamEvent(input: {
  hasActiveSessionId: boolean;
  alreadyFetchedForThisStream: boolean;
  incomingSessionId: string | null | undefined;
}): boolean {
  return Boolean(input.incomingSessionId) && !input.hasActiveSessionId && !input.alreadyFetchedForThisStream;
}
