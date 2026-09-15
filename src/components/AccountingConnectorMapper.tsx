import React from 'react';
import { AlertTriangle, Link2 } from 'lucide-react';
import { CANONICAL_FIELD_LABELS, type CanonicalField } from '../lib/accountingImport';
import { cn } from '../lib/utils';

const CORE_FIELDS = new Set<CanonicalField>([
  'documentDate', 'documentNo', 'documentType', 'counterparty',
  'netAmount', 'taxAmount', 'grossAmount', 'currency'
]);

export default function AccountingConnectorMapper({
  isDark,
  columns,
  selections,
  onChange
}: {
  isDark: boolean;
  columns: string[];
  selections: Partial<Record<CanonicalField, string>>;
  onChange: (field: CanonicalField, column: string) => void;
}) {
  const selectedValues = Object.values(selections).filter((value): value is string => Boolean(value));
  const duplicates = new Set(selectedValues.filter((value, index) => selectedValues.indexOf(value) !== index));
  const hasDate = Boolean(selections.documentDate || selections.paymentDate);
  const hasAmount = Boolean(selections.netAmount || selections.grossAmount);
  const core = CANONICAL_FIELD_LABELS.filter((item) => CORE_FIELDS.has(item.field));
  const optional = CANONICAL_FIELD_LABELS.filter((item) => !CORE_FIELDS.has(item.field));

  const fieldSelect = ({ field, label, required, hint }: typeof CANONICAL_FIELD_LABELS[number]) => (
    <label key={field} className="block text-[10px]">
      <span className="mb-1 block font-semibold">
        {label}{required ? ' *' : ''}
        {hint && <span className="ml-1 font-normal opacity-50">· {hint}</span>}
      </span>
      <select
        value={selections[field] ?? ''}
        onChange={(event) => onChange(field, event.target.value)}
        className={cn(
          'w-full rounded-lg border px-3 py-2 text-xs',
          isDark ? 'border-white/10 bg-slate-900 text-white' : 'border-slate-200 bg-white'
        )}
      >
        <option value="">— eşlenmedi —</option>
        {columns.map((column) => <option key={column} value={column}>{column}</option>)}
      </select>
    </label>
  );

  return (
    <div className={cn(
      'mt-3 rounded-xl border p-3',
      isDark ? 'border-indigo-400/20 bg-indigo-500/[0.04]' : 'border-indigo-200 bg-indigo-50/50'
    )}>
      <div className="flex items-start gap-2">
        <Link2 className="mt-0.5 h-4 w-4 shrink-0 text-indigo-500" />
        <div>
          <p className="text-xs font-bold">Muhasebe kolon eşlemesi</p>
          <p className="mt-1 text-[10px] opacity-60">
            Bir kez doğrulayın; seçim bağlantıda saklanır ve her otomatik yenilemede yeniden uygulanır.
            Bu eşleme Logo tablo yapısının doğrulandığı anlamına gelmez.
          </p>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">{core.map(fieldSelect)}</div>

      <details className="mt-3">
        <summary className="cursor-pointer text-[10px] font-bold uppercase tracking-widest opacity-60">
          İsteğe bağlı alanlar ({optional.filter((item) => selections[item.field]).length} seçili)
        </summary>
        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">{optional.map(fieldSelect)}</div>
      </details>

      {(!hasDate || !hasAmount) && (
        <p className="mt-3 flex items-start gap-2 text-[10px] text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {!hasDate
            ? 'Belge/ödeme tarihi eşlenmeden muhasebe aktarımı doğrulanamaz.'
            : 'Matrah veya genel toplam eşlenmeden muhasebe aktarımı doğrulanamaz.'}
        </p>
      )}
      {duplicates.size > 0 && (
        <p className="mt-2 flex items-start gap-2 text-[10px] text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          Aynı kaynak kolonu birden fazla alana bağlandı: {[...duplicates].join(', ')}. Kaydetmeden önce doğrulayın.
        </p>
      )}
    </div>
  );
}
