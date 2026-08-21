/**
 * "Verilerim" ekranındaki etkileşimli akışların sözleşmesi.
 *
 * Buradaki her beklenti, önce mevcut kodda **ölçülerek** doğrulanmış bir
 * davranış bozukluğundan geliyor:
 *
 * 1. Kullanıcı bir dosyayı sildiğinde ekranda "veri merkezinden kaldırıldı"
 *    yazıyordu ama dosyanın örnek değerleri (müşteri adları, tutarlar)
 *    `dataset_intelligence` içinde, analiz çıktıları da `analysis_runs`
 *    içinde kalmaya devam ediyordu.
 * 2. Kullanıcı ana dosyayı inceleme dışında bıraktığında ekranda "Ana dosya"
 *    rozeti o dosyada kalıyordu; oysa analiz artık başka bir dosyayı çapa
 *    alıyordu. Ekran, hangi dosyanın analizi yönettiği konusunda yanlış
 *    bilgi veriyordu.
 * 3. Kapsam dışı bir dosya API üzerinden ana dosya yapılabiliyordu; sonuç,
 *    hiçbir etkisi olmayan bir "ana dosya" seçimiydi.
 */

import { describe, expect, it } from 'vitest';
import {
  createUserWithOrganization,
  deleteDataset,
  getUserDatasets,
  saveUserDataset,
  setActiveDataset,
  setDatasetAnalysisScope
} from '../../lib/db';
import { database } from '../../lib/database';
import { getCombinedUserDataset } from './combined';
import { analyzeDatasetIntelligence } from '../intelligence/engine';
import { getDatasetIntelligence, saveDatasetIntelligence } from '../../lib/datasetIntelligenceDb';

const SATIS = [
  'tarih,musteri,tutar',
  '2026-01-01,Ahmet Yilmaz,1000',
  '2026-01-02,Mehmet Demir,2000',
  '2026-01-03,Ayse Kaya,3000'
].join('\n');

const SATIS_SUBAT = [
  'tarih,musteri,tutar',
  '2026-02-01,Fatma Sahin,4000',
  '2026-02-02,Ali Vural,5000'
].join('\n');

async function newOrganization(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const email = `${prefix}-${suffix}@example.com`;
  const organizationId = await createUserWithOrganization(email, 'Lifecycle', 'hash', { emailVerified: true });
  return { organizationId, email };
}

describe('Veri seti yaşam döngüsü', () => {
  it('silinen veri setinin zekâ kaydı da silinir', async () => {
    const { organizationId, email } = await newOrganization('lc-intel');
    const id = await saveUserDataset(organizationId, 'satis.csv', SATIS, '', 3, 3, email);
    await saveDatasetIntelligence(organizationId, analyzeDatasetIntelligence(SATIS, String(id), 'satis.csv'));

    // Ölçüldü: eski sürümde bu kayıt silmeden sonra da duruyordu ve içinde
    // her kolonun ilk beş gerçek değeri (müşteri adları dâhil) yer alıyordu.
    expect(await getDatasetIntelligence(organizationId, String(id))).not.toBeNull();

    await deleteDataset(organizationId, id);

    expect(await getDatasetIntelligence(organizationId, String(id))).toBeNull();
  });

  it('silinen veri setine ait analiz çalıştırmaları da silinir', async () => {
    const { organizationId, email } = await newOrganization('lc-runs');
    const silinen = await saveUserDataset(organizationId, 'satis.csv', SATIS, '', 3, 3, email);
    const kalan = await saveUserDataset(organizationId, 'diger.csv', SATIS_SUBAT, '', 2, 3, email);

    const insertRun = (runId: string, datasetIds: number[]) => database.tenantTransaction(organizationId, (tx) => tx.run(
      `INSERT INTO analysis_runs (id, organization_id, email, dataset_ids_json, dataset_filename, target_column, periods, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [runId, organizationId, email, JSON.stringify(datasetIds), 'satis.csv', 'tutar', 3, JSON.stringify({ ozet: 'Ahmet Yilmaz 1000' })]
    ));

    await insertRun('run_silinecek', [silinen]);
    await insertRun('run_karisik', [silinen, kalan]);
    await insertRun('run_kalacak', [kalan]);

    await deleteDataset(organizationId, silinen);

    const remaining = await database.tenantTransaction(organizationId, (tx) => tx.all<{ id: string }>(
      'SELECT id FROM analysis_runs WHERE organization_id = ? ORDER BY id', [organizationId]
    ));
    // Silinen dosyaya değen her çalıştırma gider; yalnızca duran dosyaya ait
    // olan kalır. Karışık çalıştırma da silinir: içeriği artık var olmayan bir
    // dosyadan üretilmiştir ve kullanıcı o dosyayı kaldırmayı seçmiştir.
    expect(remaining.map((row) => row.id)).toEqual(['run_kalacak']);
  });

  it('ana dosya inceleme dışında bırakılınca ana dosya rozeti gerçek çapaya geçer', async () => {
    const { organizationId, email } = await newOrganization('lc-anchor');
    const eski = await saveUserDataset(organizationId, 'eski.csv', SATIS, '', 3, 3, email);
    const yeni = await saveUserDataset(organizationId, 'yeni.csv', SATIS_SUBAT, '', 2, 3, email);

    // Yükleme sonrası en son dosya aktiftir.
    let rows = await getUserDatasets(organizationId);
    expect(rows.find((row) => row.id === yeni)!.is_active).toBe(1);

    await setDatasetAnalysisScope(organizationId, yeni, false);

    rows = await getUserDatasets(organizationId);
    const combined = await getCombinedUserDataset(organizationId);

    // Ölçüldü: eski sürümde `yeni.csv` hem `is_active=1` hem
    // `include_in_analysis=0` kalıyordu; ekranda "Ana dosya" rozeti onun
    // üzerindeydi ama analiz `eski.csv`yi çapa alıyordu.
    expect(combined!.anchorDatasetId).toBe(eski);
    expect(rows.find((row) => row.id === yeni)!.is_active).toBe(0);
    expect(rows.find((row) => row.id === eski)!.is_active).toBe(1);
  });

  it('tek dosya inceleme dışında bırakılırsa aktiflik başkasına devredilmez', async () => {
    const { organizationId, email } = await newOrganization('lc-anchor-solo');
    const tek = await saveUserDataset(organizationId, 'tek.csv', SATIS, '', 3, 3, email);
    await setDatasetAnalysisScope(organizationId, tek, false);

    const rows = await getUserDatasets(organizationId);
    // Devredilecek başka dosya yok; kullanıcı tekrar kapsama aldığında aynı
    // dosya ana dosya olarak kalsın diye işaret korunur.
    expect(rows[0].is_active).toBe(1);
    expect(rows[0].include_in_analysis).toBe(0);
  });

  it('bir dosya ana dosya yapıldığında inceleme kapsamına da alınır', async () => {
    const { organizationId, email } = await newOrganization('lc-focus');
    const a = await saveUserDataset(organizationId, 'a.csv', SATIS, '', 3, 3, email);
    await saveUserDataset(organizationId, 'b.csv', SATIS_SUBAT, '', 2, 3, email);
    await setDatasetAnalysisScope(organizationId, a, false);

    expect(await setActiveDataset(organizationId, a)).toBe(true);

    const rows = await getUserDatasets(organizationId);
    const secilen = rows.find((row) => row.id === a)!;
    // Ölçüldü: eski sürümde bu dosya `is_active=1, include_in_analysis=0`
    // oluyordu; yani "ana dosya" seçilmiş ama analize hiç girmiyordu.
    expect(secilen.is_active).toBe(1);
    expect(secilen.include_in_analysis).toBe(1);

    const combined = await getCombinedUserDataset(organizationId);
    expect(combined!.anchorDatasetId).toBe(a);
  });

  it('dosya varken hepsi kapsam dışıysa bunu "veri yok" saymaz', async () => {
    const { organizationId, email } = await newOrganization('lc-scope');
    const a = await saveUserDataset(organizationId, 'a.csv', SATIS, '', 3, 3, email);
    const b = await saveUserDataset(organizationId, 'b.csv', SATIS_SUBAT, '', 2, 3, email);
    await setDatasetAnalysisScope(organizationId, a, false);
    await setDatasetAnalysisScope(organizationId, b, false);

    const { getAnalysisScopeState } = await import('./combined');
    const state = await getAnalysisScopeState(organizationId);

    expect(state.totalDatasets).toBe(2);
    expect(state.selectedDatasets).toBe(0);
    expect(state.reason).toBe('ALL_EXCLUDED');
  });

  it('hiç dosya yoksa sebep "veri yok" olur', async () => {
    const { organizationId } = await newOrganization('lc-empty');
    const { getAnalysisScopeState } = await import('./combined');
    const state = await getAnalysisScopeState(organizationId);

    expect(state.totalDatasets).toBe(0);
    expect(state.reason).toBe('NO_DATASET');
  });
});
