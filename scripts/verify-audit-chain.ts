/**
 * DENETIM ZINCIRINI DOGRULAR (YAPILACAK P5).
 *
 * Zincir, dogrulanmadigi surece dekoratiftir. Bu betik her kiracının denetim
 * kaydini bastan sona yurur ve ilk kopmayi raporlar.
 *
 * Duzenli (ornegin gunluk) calistirilmasi ve ciktisinin SIEM'e dusurulmesi
 * beklenir: kopmayi aylar sonra fark etmek, kanit degerini buyuk olcude yitirir.
 *
 * Cikis kodu 1 ise EN AZ BIR kiracının zinciri kopuktur.
 *
 * Kullanim:  npm run audit:verify
 */

import { database } from '../src/lib/database';
import { databaseReady } from '../src/lib/db';
import { verifyAuditChain } from '../src/lib/auditChain';
import logger from '../src/lib/logger';

async function main(): Promise<void> {
  await databaseReady;

  const organizasyonlar = await database.all<{ id: string; name: string }>(
    'SELECT id, name FROM saas_organizations ORDER BY id'
  );

  let kopukSayisi = 0;
  let toplamKontrol = 0;

  for (const organizasyon of organizasyonlar) {
    const sonuc = await verifyAuditChain(organizasyon.id);
    toplamKontrol += sonuc.checked;
    if (sonuc.ok) {
      console.log(`  OK      ${organizasyon.id}  (${sonuc.checked} kayıt)`);
      continue;
    }
    kopukSayisi += 1;
    console.error(
      `  KOPUK   ${organizasyon.id}  seq=${sonuc.brokenAtSeq} id=${sonuc.brokenAtId}  ${sonuc.reason}`
    );
    logger.error('Denetim zinciri kopuk.', {
      organizationId: organizasyon.id,
      brokenAtId: sonuc.brokenAtId,
      brokenAtSeq: sonuc.brokenAtSeq,
      reason: sonuc.reason
    });
  }

  console.log(
    `\n${organizasyonlar.length} kiracı, ${toplamKontrol} kayıt doğrulandı. Kopuk zincir: ${kopukSayisi}.`
  );
  if (kopukSayisi > 0) process.exitCode = 1;
}

main().catch((error) => {
  logger.error('Denetim zinciri doğrulaması başarısız oldu.', { error });
  console.error(error);
  process.exitCode = 1;
});
