/**
 * SIGORTA PORTFOY UCLARI.
 *
 * ── DOSYA GORUNUMU ILE PORTFOY GORUNUMU AYRI SEYLERDIR ──────────────────────
 *
 * `/api/dataset/...` uclari TEK BIR DOSYAYI analiz eder. Buradaki uclar ise
 * kanonik tablolardan PORTFOYUN TAMAMINI okur: birden cok yukleme birikmis
 * olabilir, ve cift zamanli depo sayesinde "gecmiste ne biliyorduk" da
 * sorulabilir.
 *
 * Bir aktuerin sordugu sorular tek dosyaya sigmaz:
 *   - 2025 yil sonu oranimiz neydi, Ocak'ta raporladigimizla ayni mi?
 *   - Hangi kaza yili kotu gelisiyor?
 *   - Net oranimiz brutten ne kadar farkli?
 *
 * ── TARIH PARAMETRELERI DOGRULANIR ──────────────────────────────────────────
 *
 * Gecersiz tarih SESSIZCE bugune duşmez; 400 doner. Sessiz varsayilan,
 * kullanicinin istedigi tarihten baska bir tarihin sonucunu dogru sanmasina
 * yol acardi.
 */

import { NextFunction, Response, Router } from 'express';
import { AuthenticatedRequest } from '../index';
import { lossRatioAsOf } from '../insurance/canonicalStore';
import { earnedPremiumAsOf, technicalRatiosAsOf } from '../insurance/earnedPremium';
import { developmentTriangle, type TriangleMeasure } from '../insurance/developmentTriangle';
import { listDecisionsForClaim, reviewQueue, runClaimDecisions } from '../insurance/decisionStore';
import { buildClaimChronology } from '../insurance/claimChronology';
import { FRAUD_RULES, FRAUD_RULESET_VERSION } from '../insurance/fraudRules';
import { requireRoles } from '../index';

export const insuranceRouter = Router();

/** ISO tarih dogrular. Gecersizse `null` doner ve cagiran 400 uretir. */
function tarihCoz(ham: unknown, varsayilan: string): string | null {
  if (ham === undefined || ham === null || ham === '') return varsayilan;
  if (typeof ham !== 'string') return null;
  const zaman = Date.parse(ham);
  if (!Number.isFinite(zaman)) return null;
  return new Date(zaman).toISOString();
}

function hataliTarih(res: Response, alan: string) {
  return res.status(400).json({
    error: { code: 'INVALID_DATE', message: `${alan} geçerli bir ISO tarih olmalıdır.` }
  });
}

/**
 * Teknik oranlar: brut, net ve iki payda yan yana.
 *
 * `measurementDate` kazanmanin olculdugu tarih, `knowledgeDate` ise bilgi
 * tarihidir. Ikisi AYRI parametredir; birlestirmek cift zamanli modelin
 * anlamini yok eder.
 */
insuranceRouter.get(
  '/portfolio/ratios',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organization!.organization_id;
      const simdi = new Date().toISOString();
      const olcum = tarihCoz(req.query.measurementDate, simdi);
      if (olcum === null) return hataliTarih(res, 'measurementDate');
      const bilgi = tarihCoz(req.query.knowledgeDate, simdi);
      if (bilgi === null) return hataliTarih(res, 'knowledgeDate');

      const hasar = await lossRatioAsOf(organizationId, bilgi);
      const oranlar = await technicalRatiosAsOf(
        organizationId,
        olcum,
        hasar.incurredClaimsMinor,
        bilgi
      );
      return res.json({ ratios: oranlar, claims: hasar });
    } catch (error) {
      return next(error);
    }
  }
);

/** Kazanilmis prim ve kazanilmamis prim karsiligi (KPK). */
insuranceRouter.get(
  '/portfolio/earned-premium',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organization!.organization_id;
      const simdi = new Date().toISOString();
      const olcum = tarihCoz(req.query.measurementDate, simdi);
      if (olcum === null) return hataliTarih(res, 'measurementDate');
      const bilgi = tarihCoz(req.query.knowledgeDate, simdi);
      if (bilgi === null) return hataliTarih(res, 'knowledgeDate');

      return res.json(await earnedPremiumAsOf(organizationId, olcum, bilgi));
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * Hasar gelisim ucgeni.
 *
 * `measure=paid|incurred`. Ucgen ham gelisim faktorlerini de dondurur ama
 * IBNR SAYISI URETMEZ: faktor secimi aktueryal yargidir (bkz.
 * `developmentTriangle.ts` basligi).
 */
insuranceRouter.get(
  '/portfolio/triangle',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organization!.organization_id;
      const hamOlcu = req.query.measure;
      if (hamOlcu !== undefined && hamOlcu !== 'paid' && hamOlcu !== 'incurred') {
        return res.status(400).json({
          error: { code: 'INVALID_MEASURE', message: "measure yalnızca 'paid' veya 'incurred' olabilir." }
        });
      }
      const bilgi = tarihCoz(req.query.knowledgeDate, new Date().toISOString());
      if (bilgi === null) return hataliTarih(res, 'knowledgeDate');

      const ucgen = await developmentTriangle(organizationId, {
        measure: (hamOlcu as TriangleMeasure | undefined) ?? 'paid',
        knowledgeDate: bilgi
      });
      return res.json(ucgen);
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * INCELEME KUYRUGU — en yuksek oncelikli dosyalar.
 *
 * `limit` ZORUNLUDUR ve 500'de kesilir: ekibin gunluk kapasitesi sinirlidir ve
 * 4.000 satirlik bir kuyruga kimse bakmaz.
 */
insuranceRouter.get(
  '/claims/review-queue',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organization!.organization_id;
      const hamLimit = Number(req.query.limit ?? 25);
      if (!Number.isInteger(hamLimit) || hamLimit < 1 || hamLimit > 500) {
        return res.status(400).json({
          error: { code: 'INVALID_LIMIT', message: 'limit 1 ile 500 arasında bir tam sayı olmalıdır.' }
        });
      }
      return res.json({ queue: await reviewQueue(organizationId, hamLimit) });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * Tek dosyanin KARAR GEREKCESI ve OLAY KRONOLOJISI.
 *
 * Uzmanin ilk ihtiyaci skor degil zaman cizgisidir: fraud kaliplari tek tek
 * olaylarda degil, olaylarin SIRASINDA gorunur.
 */
insuranceRouter.get(
  '/claims/:claimKey',
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organization!.organization_id;
      const claimKey = String(req.params.claimKey);
      const bilgi = tarihCoz(req.query.knowledgeDate, new Date().toISOString());
      if (bilgi === null) return hataliTarih(res, 'knowledgeDate');

      const chronology = await buildClaimChronology(organizationId, claimKey, {
        knowledgeDate: bilgi
      });
      if (!chronology) {
        return res.status(404).json({
          error: { code: 'CLAIM_NOT_FOUND', message: 'Hasar dosyası bulunamadı.' }
        });
      }
      return res.json({
        chronology,
        // Karar GECMISI doner: kural surumu degistikce ayni dosya icin birden
        // cok karar olusur ve hepsi saklanir.
        decisions: await listDecisionsForClaim(organizationId, claimKey)
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * Kural setini gorunur kilar.
 *
 * Uzman "bu kural neden var, ne zaman yanlis alarm verir" sorusunu ekrandan
 * cevaplayabilmelidir; kural gerekcesi koda gomulu kalirsa kimse okumaz.
 */
insuranceRouter.get('/fraud-rules', (_req: AuthenticatedRequest, res: Response) => {
  return res.json({
    ruleSetVersion: FRAUD_RULESET_VERSION,
    rules: FRAUD_RULES.map((kural) => ({
      id: kural.id,
      label: kural.label,
      status: kural.status,
      owner: kural.owner,
      rationale: kural.rationale,
      falsePositiveNote: kural.falsePositiveNote,
      weight: kural.weight,
      requires: kural.requires
    }))
  });
});

/**
 * Kararlari YENIDEN URETIR.
 *
 * ── NEDEN ROL KISITI VAR ────────────────────────────────────────────────────
 *
 * Bu uc, tum portfoyu degerlendirip inceleme kuyrugunu yeniden kurar; siradan
 * bir okuma degildir. `admin`/`analyst` ile sinirlandi.
 *
 * ── EKSIK OLAN NE ───────────────────────────────────────────────────────────
 *
 * P6 "kural degisiklikleri DORT GOZ ONAYINA baglanir" diyor. Bu uc kural
 * DEGISTIRMEZ, yalnizca mevcut kurallari calistirir — dolayisiyla dort goz
 * onayinin konusu degildir. Kural yayinlama ucu, P5'in rol modeli inmeden
 * ACILMAYACAKTIR; onaysiz bir yayin ucu acmak, kontrolu olmayan bir kaldirac
 * yaratirdi.
 */
insuranceRouter.post(
  '/decisions/run',
  requireRoles('admin', 'analyst'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organization!.organization_id;
      const bilgi = tarihCoz(req.body?.knowledgeDate, new Date().toISOString());
      if (bilgi === null) return hataliTarih(res, 'knowledgeDate');

      /**
       * TASLAK kurallari calistirmak ACIK ISTEK gerektirir.
       *
       * Varsayilan yalnizca `active` kurallardir. Taslak bir kurali sessizce
       * calistirmak, dogrulanmamis bir sezgiyi kurumsal karara donusturmek
       * olurdu.
       */
      const taslakDahil = req.body?.includeDraftRules === true;
      const sonuc = await runClaimDecisions(organizationId, {
        knowledgeDate: bilgi,
        includeStatuses: taslakDahil ? (['draft', 'active'] as const) : (['active'] as const)
      });
      return res.json({ ...sonuc, includedDraftRules: taslakDahil });
    } catch (error) {
      return next(error);
    }
  }
);

export default insuranceRouter;
