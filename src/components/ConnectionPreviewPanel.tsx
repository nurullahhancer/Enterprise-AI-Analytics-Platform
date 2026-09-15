/**
 * BAGLANTI ONIZLEME PANELI.
 *
 * Kurulum aninda tek soru vardir: "sistem gercekten benim ERP'imi okuyabiliyor
 * mu, ve okuduklarini ANLIYOR mu?" Bu panel ikisini de kaydetmeden gosterir.
 *
 * Uc tasarim karari — ucu de bu urunun veri denetimi panelindeki kurallarla ayni:
 *  - ANLASILAN KOLONLAR ONCE GELIR. "Baglanti basarili" bir sey ifade etmez;
 *    `NETTOTAL` kolonunun "Brut/Genel Toplam" oldugunu gormek eder. Urunun
 *    semantik katmani burada vaat degil KANIT haline gelir.
 *  - ANLASILMAYAN KOLON GIZLENMEZ. Sessizce atlanan kolon, aylar sonra bos
 *    rapor olarak geri doner. Kurulum aninda soylemek ucuzdur.
 *  - BOS SONUC HATA DEGILDIR. Sorgu calisip 0 satir donmesi cok yaygindir
 *    (yanlis firma/donem numarasi, dar tarih filtresi); bunu "basarisiz"
 *    diye gostermek kullaniciyi yanlis yere bakmaya iter.
 */
interface UnderstoodColumn { column: string; field: string; label: string; confidence: string }
interface ReviewField { field: string; label: string; candidates: string[] }
interface AccountingValidation {
  status: 'ready' | 'needs_mapping';
  documentCount: number;
  rejectedCount: number;
  profileKey: string | null;
  warnings: string[];
  message: string | null;
}

export interface ConnectionPreview {
  rowCount: number;
  columnCount: number;
  columns: string[];
  sampleRows: string[][];
  sampleTruncated: boolean;
  datasetType: string;
  understoodColumnCount: number;
  understoodColumnPercentage: number;
  understood: UnderstoodColumn[];
  needsReview: ReviewField[];
  unrecognizedColumns: string[];
  warnings: string[];
  accountingSuggestion: Record<string, string>;
  accountingValidation: AccountingValidation | null;
}

const tr = (value: number): string => new Intl.NumberFormat('tr-TR').format(value);

export default function ConnectionPreviewPanel({ preview, isDark }: { preview: ConnectionPreview; isDark: boolean }) {
  const kutu = isDark ? 'border-white/10 bg-white/[0.03]' : 'border-slate-200 bg-slate-50';

  return (
    <div className={`mt-3 rounded-xl border p-3 ${kutu}`}>
      <p className="text-xs font-bold">
        {tr(preview.columnCount)} kolon okundu, {tr(preview.rowCount)} satır alındı
      </p>

      <div className="mt-3" aria-label={`Kolon anlama oranı yüzde ${preview.understoodColumnPercentage}`}>
        <div className="flex items-center justify-between gap-3 text-[11px]">
          <span className="font-semibold">Kolonların {tr(preview.understoodColumnCount)} / {tr(preview.columnCount)} tanesi anlaşıldı</span>
          <span className="font-bold">%{preview.understoodColumnPercentage}</span>
        </div>
        <div className={`mt-1 h-1.5 overflow-hidden rounded-full ${isDark ? 'bg-white/10' : 'bg-slate-200'}`}>
          <div
            className="h-full rounded-full bg-indigo-500 transition-all"
            style={{ width: `${Math.max(0, Math.min(preview.understoodColumnPercentage, 100))}%` }}
          />
        </div>
        <p className="mt-1 text-[9px] opacity-50">
          Bu oran yalnız kolon adlarının semantik eşleşmesini ölçer; kayıtların doğruluğunu veya ERP şemasının doğrulandığını ölçmez.
        </p>
      </div>

      {preview.warnings.map((uyari) => (
        <p key={uyari} className="mt-2 rounded-lg border border-amber-300/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-200">
          {uyari}
        </p>
      ))}

      {preview.accountingValidation && (
        <div className={`mt-3 rounded-lg border px-3 py-2 text-[11px] ${
          preview.accountingValidation.status === 'ready'
            ? 'border-emerald-400/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200'
            : 'border-amber-400/40 bg-amber-500/10 text-amber-700 dark:text-amber-200'
        }`}>
          <p className="font-bold">
            {preview.accountingValidation.status === 'ready'
              ? `Muhasebe eşlemesi hazır: ${tr(preview.accountingValidation.documentCount)} belge doğrulandı`
              : 'Muhasebe eşlemesi tamamlanmalı'}
          </p>
          {preview.accountingValidation.rejectedCount > 0 && (
            <p className="mt-1">{tr(preview.accountingValidation.rejectedCount)} satır doğrulamada reddedildi.</p>
          )}
          {preview.accountingValidation.message && <p className="mt-1">{preview.accountingValidation.message}</p>}
          {preview.accountingValidation.warnings.map((warning) => <p key={warning} className="mt-1">{warning}</p>)}
        </div>
      )}

      {preview.understood.length > 0 && (
        <>
          <p className="mt-3 text-[10px] font-bold uppercase tracking-widest opacity-60">Sistemin anladığı kolonlar</p>
          <ul className="mt-1 space-y-1">
            {preview.understood.map((item) => (
              <li key={item.field} className="flex flex-wrap items-center gap-2 text-[11px]">
                <code className={`rounded px-1.5 py-0.5 font-mono ${isDark ? 'bg-white/10' : 'bg-slate-200'}`}>{item.column}</code>
                <span className="opacity-50">→</span>
                <span className="font-semibold">{item.label}</span>
                {item.confidence !== 'high' && (
                  <span className="rounded-full border border-amber-400/40 px-1.5 py-0.5 text-[9px] uppercase text-amber-600 dark:text-amber-300">
                    {item.confidence === 'medium' ? 'orta güven' : 'düşük güven'}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {preview.needsReview.length > 0 && (
        <>
          <p className="mt-3 text-[10px] font-bold uppercase tracking-widest opacity-60">Karar bekleyen</p>
          <ul className="mt-1 space-y-1">
            {preview.needsReview.map((alan) => (
              <li key={alan.field} className="text-[11px]">
                <span className="font-semibold">{alan.label}</span>
                <span className="opacity-60"> için birden fazla kolon aday: </span>
                <span className="font-mono">{alan.candidates.join(', ')}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {preview.unrecognizedColumns.length > 0 && (
        <p className="mt-3 text-[11px] opacity-60">
          <span className="font-semibold">Tanınmayan kolonlar:</span>{' '}
          <span className="font-mono">{preview.unrecognizedColumns.join(', ')}</span>
          {' — '}bu kolonlar veri setinde korunur, yalnızca muhasebe alanlarına eşlenmez.
        </p>
      )}

      {preview.sampleRows.length > 0 && (
        <details className="mt-3">
          <summary className="cursor-pointer text-[11px] font-semibold opacity-70">
            Örnek satırlar ({tr(preview.sampleRows.length)}{preview.sampleTruncated ? ' / ilk' : ''})
          </summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-[10px]">
              <thead className="opacity-60">
                <tr>{preview.columns.map((ad) => <th key={ad} className="whitespace-nowrap px-2 py-1 font-mono">{ad}</th>)}</tr>
              </thead>
              <tbody>
                {preview.sampleRows.map((satir, index) => (
                  <tr key={index} className={isDark ? 'border-t border-white/5' : 'border-t border-slate-200'}>
                    {satir.map((hucre, sutun) => <td key={sutun} className="whitespace-nowrap px-2 py-1">{hucre}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <p className="mt-3 text-[10px] opacity-50">
        Önizleme hiçbir şey kaydetmez: bağlantı, veri seti veya zamanlama oluşturulmaz.
      </p>
    </div>
  );
}
