/**
 * SIGORTA BESLEMESI — yuklenen veriden kanonik tablolara.
 *
 * ── BU KATMAN OLMADAN KANONIK MODEL OLU ─────────────────────────────────────
 *
 * P4'te 11 tablo ve cift zamanli depo kuruldu ama urun yolunda hicbir sey
 * onlara YAZMIYORDU; analiz her seferinde CSV'yi yeniden ayristiriyordu. Bu,
 * bir tur once KPI katmani icin duzeltilen hatanin ta kendisiydi.
 *
 * ── KAYNAKTAN BAGIMSIZLIK ───────────────────────────────────────────────────
 *
 * Bu modul HICBIR sirketin kolon adini bilmez. Kolonlari semantik esleme
 * (`SemanticColumnMapping`) uzerinden bulur: "brut_prim", "GROSS_PREMIUM",
 * "Prim Tutari" — hepsi ayni semantik alana duser. Yeni bir sirketin dosyasi
 * geldiginde degisen sey SOZLUKTUR, bu kod degil.
 *
 * ── AYNI DOSYAYI IKI KEZ YUKLEMEK PRIMI IKIYE KATLAMAZ ──────────────────────
 *
 * Her kaynak satir icin ICERIK OZETI (`source_ref`) uretilir:
 *
 *   - Satir degismediyse ozet aynidir  → kayit ATLANIR.
 *   - Prim/karsilik degistiyse ozet degisir → cift zamanli YENI SURUM yazilir,
 *     eskisi kapatilir ama SILINMEZ.
 *
 * Yani ayni dosyanin tekrari sessizdir, guncellenmis dosya ise tarihce uretir —
 * ki `lossRatioAsOf` tam olarak bunu okur.
 *
 * ── NEDEN SESSIZCE BASARISIZ OLUR ───────────────────────────────────────────
 *
 * Besleme `refreshDatasetIntelligence` icinden cagrilir ve o fonksiyonun
 * sozlesmesi acikca sudur: turetilmis veri hatasi ICE AKTARMAYI GERI ALMAZ.
 * Bir satirin primi okunamiyorsa o satir atlanir ve SAYILIR; kullanicinin
 * dosyasi reddedilmez.
 */

import crypto from 'node:crypto';
import type { SemanticColumnMapping } from '../intelligence/types';
import { semanticColumnIndex } from '../intelligence/semanticMapper';
import { parseAmount } from '../intelligence/insuranceKpi';
import { normalizeBranch, normalizeChannel } from './codeLists';
import {
  linkPolicyToParty,
  recordClaimPayment,
  recordClaimReserve,
  recordCoverage,
  recordParty,
  recordPolicyVersion,
  recordPremiumTransaction,
  recordReinsuranceCession,
  recordRiskObject
} from './canonicalStore';
import {
  isIdentityTokenizationConfigured,
  tokenizeIdentifier,
  tokenizeIdentity
} from './identityToken';
import logger from '../../lib/logger';

export interface IngestionResult {
  policyVersions: number;
  claimReserves: number;
  claimPayments: number;
  cessions: number;
  parties: number;
  riskObjects: number;
  coverages: number;
  premiumTransactions: number;
  /** Zorunlu alani okunamadigi icin atlanan satir sayisi. */
  skippedRows: number;
  /** Kanonik modele yazilamayan sebepler; kullaniciya gosterilebilir. */
  warnings: string[];
}

/** Tutari KURUSA cevirir. Kayan nokta artigi burada biter. */
function kurusaCevir(value: string | undefined): number | null {
  const tutar = parseAmount(value ?? '');
  if (tutar === null) return null;
  // 100 ile carpim kayan noktada 1234.56 -> 123455.99... uretebilir; yuvarlanir.
  return Math.round(tutar * 100);
}

/**
 * Kaynak satirin icerik ozeti.
 *
 * Ozet, kanonik modele GIREN degerlerden uretilir; kaynak dosyadaki ilgisiz
 * kolonlar degisirse ozet degismemelidir, yoksa her yeni dosya sahte bir
 * "duzeltme" tarihcesi uretir.
 */
function icerikOzeti(parcalar: (string | number | null | undefined)[]): string {
  const metin = parcalar.map((parca) => String(parca ?? '')).join('');
  return crypto.createHash('sha256').update(metin).digest('hex').slice(0, 32);
}

/**
 * Saklama payi ORANI (0-1).
 *
 * Kaynak kolon genellikle TUTAR tasir; oran, tutarin brut prime bolunmesiyle
 * bulunur. Prim yoksa oran uretilmez — tutari oran gibi kaydetmek, %100'un
 * uzerinde sacma degerler dogururdu.
 */
function saklamaOrani(hamDeger: string | undefined, brutPrim: number | null): number | null {
  const tutar = parseAmount(hamDeger ?? '');
  if (tutar === null || brutPrim === null || brutPrim <= 0) return null;
  return tutar / brutPrim;
}

function primDegeri(row: string[], index: number): number | null {
  if (index < 0) return null;
  return parseAmount(row[index] ?? '');
}

function metin(row: string[], index: number): string {
  if (index < 0) return '';
  return String(row[index] ?? '').trim();
}

/**
 * Yuklenen veri setini kanonik tablolara yazar.
 *
 * `datasetId` kaynak izidir (`source_ref` degil): hangi dosyadan geldigi
 * `source_system` ile birlikte kayda islenir.
 */
export async function ingestInsuranceDataset(
  organizationId: string,
  headers: string[],
  rows: string[][],
  mapping: SemanticColumnMapping,
  datasetId: string
): Promise<IngestionResult> {
  const idx = (key: string): number => semanticColumnIndex(mapping, key, headers);

  const policeNoIdx = idx('policy_number');
  const primIdx = idx('gross_premium');
  const baslangicIdx = idx('policy_start_date');
  const bitisIdx = idx('policy_end_date');
  const bransIdx = idx('line_of_business');
  const kanalIdx = idx('distribution_channel');
  const zeyilIdx = idx('endorsement_number');
  const zeyilTarihIdx = idx('endorsement_date');

  const sigortaliIdx = idx('insured_party_id');
  // Semantik esleyici plaka kolonunu cogu zaman `risk_object_id` alanina
  // atar (o alan "Plaka/Sasi/Adres"i birlikte modeller ve daha guclu kanit
  // tasir). Bu yuzden ONCE o alana bakilir; yoksa plaka/sasi alanlarina
  // duşulur. Yalnizca `vehicle_plate`e bakmak, esleyicinin secimini gormezden
  // gelip riziko kaydini hic yazmamak olurdu.
  const rizikoTanimIdx = idx('risk_object_id');
  const plakaIdx = idx('vehicle_plate');
  const sasiIdx = idx('vehicle_chassis');
  const modelYiliIdx = idx('vehicle_model_year');
  const kullanimIdx = idx('vehicle_usage_type');
  const bedelIdx = idx('sum_insured');
  const muafiyetIdx = idx('deductible');
  const tahsilatIdx = idx('premium_collected');
  const bolgeIdx = idx('region');

  const devirPrimIdx = idx('ceded_premium');
  const devirHasarIdx = idx('ceded_claim');
  const saklamaIdx = idx('retention_amount');

  const hasarNoIdx = idx('claim_number');
  const muallakIdx = idx('outstanding_reserve');
  const odenenIdx = idx('claim_paid');
  const ihbarIdx = idx('claim_notification_date');
  const rizikoIdx = idx('claim_event_date');
  const kapanisIdx = idx('claim_close_date');
  const durumIdx = idx('claim_status');

  const sonuc: IngestionResult = {
    policyVersions: 0,
    claimReserves: 0,
    claimPayments: 0,
    cessions: 0,
    parties: 0,
    riskObjects: 0,
    coverages: 0,
    premiumTransactions: 0,
    skippedRows: 0,
    warnings: []
  };

  const kaynak = `dataset:${datasetId}`;

  if (policeNoIdx < 0 && hasarNoIdx < 0) {
    sonuc.warnings.push(
      'Poliçe no ve hasar no kolonlarının ikisi de eşlenmedi; kanonik modele yazılamadı.'
    );
    return sonuc;
  }

  for (const row of rows) {
    const policeNo = metin(row, policeNoIdx);
    const hasarNo = metin(row, hasarNoIdx);
    if (!policeNo && !hasarNo) {
      sonuc.skippedRows += 1;
      continue;
    }

    // Teminat ve prim hareketi police SURUMUNE baglanir; kimligi asagida
    // yazildiktan sonra dolar.
    let policyVersionId: string | null = null;

    // Brans ve kanal HAM degil KANONIK kodla yazilir; aksi halde "Kasko" ile
    // "KASKO" veritabaninda iki ayri brans olur.
    const bransKodu = bransIdx >= 0 ? normalizeBranch(metin(row, bransIdx)).code : null;
    const kanalKodu = kanalIdx >= 0 ? normalizeChannel(metin(row, kanalIdx)).channel : null;

    if (policeNo) {
      const primKurus = kurusaCevir(row[primIdx]);
      const baslangic = baslangicIdx >= 0 ? metin(row, baslangicIdx) : '';
      const bitis = bitisIdx >= 0 ? metin(row, bitisIdx) : '';
      const zeyilNo = zeyilIdx >= 0 ? metin(row, zeyilIdx) : '';
      const zeyilTarihi = zeyilTarihIdx >= 0 ? metin(row, zeyilTarihIdx) : '';

      if (primKurus === null) {
        sonuc.skippedRows += 1;
      } else {
        try {
          policyVersionId = await recordPolicyVersion(organizationId, {
            policyNumber: policeNo,
            branchCode: bransKodu,
            channel: kanalKodu,
            endorsementNo: zeyilNo || null,
            grossPremiumMinor: primKurus,
            // Donem tarihi yoksa baslangic olarak bos birakilamaz (NOT NULL);
            // bitis `null` kalir ve kazanilmis prim O ZAMAN hesaplanmaz —
            // tahmin uretilmez, police `excludedPolicies` icinde sayilir.
            /**
             * ZEYIL SURUMUNUN GECERLILIGI ZEYIL TARIHINDE BASLAR.
             *
             * Police baslangicindan yazilirsa "zeyilden sonra hasar" kurali
             * "police baslangicindan sonra hasar" kuralinin kopyasi olur ve
             * teminat artirimi kalibi hic yakalanamaz.
             */
            validFrom: zeyilTarihi || baslangic || '1970-01-01',
            validTo: bitis || null,
            sourceSystem: kaynak,
            sourceRef: icerikOzeti([
              'pv',
              policeNo,
              zeyilNo,
              primKurus,
              zeyilTarihi,
              baslangic,
              bitis,
              bransKodu,
              kanalKodu
            ])
          });
          sonuc.policyVersions += 1;
        } catch (error) {
          sonuc.skippedRows += 1;
          logger.warn('Poliçe sürümü kanonik modele yazılamadı.', {
            organizationId,
            policeNo,
            error
          });
        }
      }
    }


    // ── Sigortali taraf (KVKK: kimlik TOKENLENEREK yazilir) ────────────────
    //
    // Tokenlestirme yapilandirilmamissa kimlik ALANI HIC YAZILMAZ. Anahtarsiz
    // duz hash, TCKN'nin dar arama uzayi yuzunden geri cozulebilir; onu
    // yazmak "en azindan hash'li" yanilsamasi uretirdi.
    if (policeNo && sigortaliIdx >= 0 && isIdentityTokenizationConfigured()) {
      const token = tokenizeIdentity(organizationId, metin(row, sigortaliIdx));
      if (token) {
        try {
          const partyId = await recordParty(organizationId, {
            identityToken: token.token,
            identityKind: token.kind,
            region: bolgeIdx >= 0 ? metin(row, bolgeIdx) || null : null,
            sourceSystem: kaynak
          });
          await linkPolicyToParty(organizationId, policeNo, partyId);
          sonuc.parties += 1;
        } catch (error) {
          logger.warn('Taraf kaydi yazilamadi.', { organizationId, error });
        }
      }
    }

    // ── Riziko (plaka/sasi TOKENLENIR, nitelikler acik kalir) ──────────────
    const rizikoHamTanim =
      metin(row, rizikoTanimIdx) || metin(row, plakaIdx) || metin(row, sasiIdx);
    if (policeNo && (rizikoTanimIdx >= 0 || plakaIdx >= 0 || sasiIdx >= 0)) {
      const tanimlayici = isIdentityTokenizationConfigured()
        ? tokenizeIdentifier(organizationId, rizikoHamTanim)
        : null;
      const nitelikler: Record<string, unknown> = {};
      if (modelYiliIdx >= 0 && metin(row, modelYiliIdx)) {
        nitelikler.modelYear = metin(row, modelYiliIdx);
      }
      if (kullanimIdx >= 0 && metin(row, kullanimIdx)) {
        nitelikler.usageType = metin(row, kullanimIdx);
      }
      if (tanimlayici || Object.keys(nitelikler).length > 0) {
        try {
          await recordRiskObject(organizationId, {
            policyNumber: policeNo,
            objectType: 'vehicle',
            identifierToken: tanimlayici,
            region: bolgeIdx >= 0 ? metin(row, bolgeIdx) || null : null,
            attributes: Object.keys(nitelikler).length > 0 ? nitelikler : null,
            sourceSystem: kaynak
          });
          sonuc.riskObjects += 1;
        } catch (error) {
          logger.warn('Riziko kaydi yazilamadi.', { organizationId, policeNo, error });
        }
      }
    }

    // ── Teminat (bedel + muafiyet) ─────────────────────────────────────────
    if (policyVersionId && (bedelIdx >= 0 || muafiyetIdx >= 0)) {
      const bedel = bedelIdx >= 0 ? kurusaCevir(row[bedelIdx]) : null;
      const muafiyet = muafiyetIdx >= 0 ? kurusaCevir(row[muafiyetIdx]) : null;
      if (bedel !== null || muafiyet !== null) {
        try {
          await recordCoverage(organizationId, {
            policyVersionId,
            // Brans kodu yoksa teminat kodu genel kalir; uydurulmaz.
            coverageCode: bransKodu || 'UNSPECIFIED',
            sumInsuredMinor: bedel,
            deductibleMinor: muafiyet,
            validFrom: (baslangicIdx >= 0 ? metin(row, baslangicIdx) : '') || '1970-01-01',
            validTo: (bitisIdx >= 0 ? metin(row, bitisIdx) : '') || null,
            sourceSystem: kaynak,
            sourceRef: icerikOzeti(['cv', policeNo, bransKodu, bedel, muafiyet])
          });
          sonuc.coverages += 1;
        } catch (error) {
          logger.warn('Teminat kaydi yazilamadi.', { organizationId, policeNo, error });
        }
      }
    }

    // ── Prim hareketleri ───────────────────────────────────────────────────
    //
    // Yazilan prim ile TAHSILAT ayri hareketlerdir: police kesilir ama primi
    // aylar sonra tahsil edilir ya da hic edilmez. Ikisini ayirt etmeyen bir
    // rapor tahsil edilmemis primi gelir sanir.
    if (policyVersionId) {
      const primKurus2 = kurusaCevir(row[primIdx]);
      const hareketTarihi = (baslangicIdx >= 0 ? metin(row, baslangicIdx) : '') || '1970-01-01';
      if (primKurus2 !== null) {
        try {
          await recordPremiumTransaction(organizationId, {
            policyVersionId,
            transactionType: 'written',
            amountMinor: primKurus2,
            transactionDate: hareketTarihi,
            sourceSystem: kaynak,
            sourceRef: icerikOzeti(['pt-w', policeNo, primKurus2, hareketTarihi])
          });
          sonuc.premiumTransactions += 1;
        } catch (error) {
          logger.warn('Prim hareketi yazilamadi.', { organizationId, policeNo, error });
        }
      }
      if (tahsilatIdx >= 0) {
        const tahsilat = kurusaCevir(row[tahsilatIdx]);
        if (tahsilat !== null) {
          try {
            await recordPremiumTransaction(organizationId, {
              policyVersionId,
              transactionType: 'collection',
              amountMinor: tahsilat,
              transactionDate: hareketTarihi,
              sourceSystem: kaynak,
              sourceRef: icerikOzeti(['pt-c', policeNo, tahsilat, hareketTarihi])
            });
            sonuc.premiumTransactions += 1;
          } catch (error) {
            logger.warn('Tahsilat hareketi yazilamadi.', { organizationId, policeNo, error });
          }
        }
      }
    }

    // Reasurans devri: police surumu YAZILDIKTAN sonra, cunku devir o surume
    // baglanir.
    if (policeNo && (devirPrimIdx >= 0 || devirHasarIdx >= 0)) {
      const devirPrim = devirPrimIdx >= 0 ? kurusaCevir(row[devirPrimIdx]) : null;
      const devirHasar = devirHasarIdx >= 0 ? kurusaCevir(row[devirHasarIdx]) : null;
      if (devirPrim !== null || devirHasar !== null) {
        try {
          await recordReinsuranceCession(organizationId, {
            policyNumber: policeNo,
            claimNumber: hasarNo || null,
            cededPremiumMinor: devirPrim ?? 0,
            cededClaimMinor: devirHasar ?? 0,
            retentionRatio: saklamaIdx >= 0 ? saklamaOrani(row[saklamaIdx], primDegeri(row, primIdx)) : null,
            validFrom: (baslangicIdx >= 0 ? metin(row, baslangicIdx) : '') || '1970-01-01',
            sourceSystem: kaynak,
            sourceRef: icerikOzeti(['rc', policeNo, hasarNo, devirPrim, devirHasar])
          });
          sonuc.cessions += 1;
        } catch (error) {
          sonuc.skippedRows += 1;
          logger.warn('Reasürans devri kanonik modele yazılamadı.', {
            organizationId,
            policeNo,
            error
          });
        }
      }
    }

    if (hasarNo) {
      const muallakKurus = muallakIdx >= 0 ? kurusaCevir(row[muallakIdx]) : null;
      const odenenKurus = odenenIdx >= 0 ? kurusaCevir(row[odenenIdx]) : null;
      const ihbar = ihbarIdx >= 0 ? metin(row, ihbarIdx) : '';
      const riziko = rizikoIdx >= 0 ? metin(row, rizikoIdx) : '';
      const kapanis = kapanisIdx >= 0 ? metin(row, kapanisIdx) : '';
      const durum = durumIdx >= 0 ? metin(row, durumIdx) : '';

      if (muallakKurus !== null) {
        try {
          await recordClaimReserve(organizationId, {
            claimNumber: hasarNo,
            policyNumber: policeNo || null,
            branchCode: bransKodu,
            reserveMinor: muallakKurus,
            validFrom: ihbar || riziko || '1970-01-01',
            eventDate: riziko || null,
            notificationDate: ihbar || null,
            closeDate: kapanis || null,
            status: durum || null,
            /**
             * KARSILIGIN OGRENILME ANI IHBAR TARIHIDIR.
             *
             * Varsayilan "simdi" birakilirsa gecmise donuk bir yukleme tum
             * karsiliklari bugun ogrenilmis gibi damgalar. Sonuc olculdu:
             * muallak yeterliligi sorgusu "en erken kaydedilen karsilik"i
             * ararken ayri bir kaynaktan gelen GECMIS TARIHLI revizyonu ilk
             * karsilik saniyor ve yeterlilik orani %0 cikiyordu.
             *
             * Ayni sinif hata `insurance_claim.ingested_at` icin de vardi.
             */
            recordedAt: ihbar
              ? `${ihbar}T00:00:00.000Z`
              : riziko
                ? `${riziko}T00:00:00.000Z`
                : undefined,
            sourceSystem: kaynak,
            sourceRef: icerikOzeti(['cr', hasarNo, muallakKurus, ihbar, riziko, kapanis, durum])
          });
          sonuc.claimReserves += 1;
        } catch (error) {
          sonuc.skippedRows += 1;
          logger.warn('Muallak karşılığı kanonik modele yazılamadı.', {
            organizationId,
            hasarNo,
            error
          });
        }
      }

      // Sifir odeme KAYIT DEGILDIR: henuz odeme yapilmamis dosya icin satir
      // acmak defteri anlamsizca sisirir.
      if (odenenKurus !== null && odenenKurus !== 0) {
        try {
          await recordClaimPayment(organizationId, {
            claimNumber: hasarNo,
            amountMinor: odenenKurus,
            paymentDate: ihbar || riziko || '1970-01-01',
            // Odemenin ogrenilme ani da is tarihinden yazilir (yukaridaki not).
            recordedAt: ihbar
              ? `${ihbar}T00:00:00.000Z`
              : riziko
                ? `${riziko}T00:00:00.000Z`
                : undefined,
            sourceSystem: kaynak,
            sourceRef: icerikOzeti(['cp', hasarNo, odenenKurus, ihbar, riziko])
          });
          sonuc.claimPayments += 1;
        } catch (error) {
          sonuc.skippedRows += 1;
          logger.warn('Hasar ödemesi kanonik modele yazılamadı.', {
            organizationId,
            hasarNo,
            error
          });
        }
      }
    }
  }

  if (sigortaliIdx >= 0 && !isIdentityTokenizationConfigured()) {
    sonuc.warnings.push(
      'DATA_ENCRYPTION_KEY tanımlı olmadığı için sigortalı kimliği kanonik modele YAZILMADI. ' +
        'Anahtarsız düz hash, TCKN\'nin dar arama uzayı nedeniyle geri çözülebilir.'
    );
  }

  if (bitisIdx < 0) {
    sonuc.warnings.push(
      'Poliçe bitiş tarihi eşlenmedi; kazanılmış prim ve kazanılmamış prim karşılığı hesaplanamaz.'
    );
  }

  return sonuc;
}
