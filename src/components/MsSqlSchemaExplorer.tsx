import React from 'react';
import { Search } from 'lucide-react';
import { cn } from '../lib/utils';

export interface MsSqlSchemaColumn {
  name: string;
  dataType: string;
  nullable: boolean;
  ordinal: number;
}

export interface MsSqlSchemaTable {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  columns: MsSqlSchemaColumn[];
}

export interface MsSqlSchemaCatalog {
  tables: MsSqlSchemaTable[];
  tableCount: number;
  columnCount: number;
}

export default function MsSqlSchemaExplorer({
  isDark,
  isAdmin,
  busy,
  catalog,
  filteredTables,
  search,
  selectedTableKey,
  selectedTable,
  selectedColumns,
  onDiscover,
  onSearch,
  onSelectTable,
  onSelectColumns
}: {
  isDark: boolean;
  isAdmin: boolean;
  busy: boolean;
  catalog: MsSqlSchemaCatalog | null;
  filteredTables: MsSqlSchemaTable[];
  search: string;
  selectedTableKey: string;
  selectedTable: MsSqlSchemaTable | null;
  selectedColumns: string[];
  onDiscover: () => void;
  onSearch: (value: string) => void;
  onSelectTable: (key: string) => void;
  onSelectColumns: (table: MsSqlSchemaTable, columns: string[]) => void;
}) {
  return (
    <div className={cn(
      'md:col-span-2 rounded-xl border p-4',
      isDark ? 'border-indigo-400/20 bg-indigo-500/[0.05]' : 'border-indigo-200 bg-indigo-50/60'
    )}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold">Tablo ve kolonları sistem bulsun</p>
          <p className="mt-1 text-[10px] opacity-60">
            Yalnız şema bilgisi okunur; veri satırı alınmaz ve bağlantı kaydedilmez.
          </p>
        </div>
        <button
          type="button"
          onClick={onDiscover}
          disabled={busy || !isAdmin}
          className={cn(
            'flex items-center gap-2 rounded-lg px-3 py-2 text-[10px] font-bold',
            isDark ? 'bg-indigo-500/15 text-indigo-300' : 'bg-indigo-600 text-white',
            (busy || !isAdmin) && 'cursor-not-allowed opacity-50'
          )}
        >
          <Search className="h-3.5 w-3.5" />
          {busy ? 'Şema okunuyor...' : 'Tabloları bul'}
        </button>
      </div>

      {catalog && (
        <div className="mt-4 space-y-3">
          <p className="text-[10px] opacity-60">
            {catalog.tableCount} tablo/görünüm ve {catalog.columnCount} kolon bulundu.
          </p>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            <input
              value={search}
              onChange={(event) => onSearch(event.target.value)}
              className={cn('rounded-lg border px-3 py-2 text-xs', isDark ? 'border-white/10 bg-slate-900 text-white' : 'border-slate-200 bg-white')}
              placeholder="Tablo veya görünüm ara"
            />
            <select
              value={selectedTableKey}
              onChange={(event) => onSelectTable(event.target.value)}
              className={cn('rounded-lg border px-3 py-2 text-xs', isDark ? 'border-white/10 bg-slate-900 text-white' : 'border-slate-200 bg-white')}
            >
              <option value="">Veri tablosunu seçin</option>
              {filteredTables.map((table) => {
                const key = JSON.stringify([table.schema, table.name]);
                return (
                  <option key={key} value={key}>
                    {table.schema}.{table.name} · {table.columns.length} kolon · {table.kind === 'view' ? 'görünüm' : 'tablo'}
                  </option>
                );
              })}
            </select>
          </div>

          {selectedTable && (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10px] font-bold uppercase tracking-widest opacity-60">
                  Kolonlar · {selectedColumns.length} seçili
                </p>
                <button
                  type="button"
                  onClick={() => onSelectColumns(
                    selectedTable,
                    selectedTable.columns.slice(0, 100).map((column) => column.name)
                  )}
                  className="text-[10px] font-semibold text-indigo-500"
                >
                  İlk 100'ü seç
                </button>
              </div>
              <div className={cn(
                'mt-2 grid max-h-56 grid-cols-1 gap-1 overflow-y-auto rounded-lg border p-2 sm:grid-cols-2 lg:grid-cols-3',
                isDark ? 'border-white/10 bg-black/10' : 'border-slate-200 bg-white'
              )}>
                {selectedTable.columns.map((column) => {
                  const checked = selectedColumns.includes(column.name);
                  return (
                    <label key={column.name} className="flex items-start gap-2 rounded px-2 py-1.5 text-[10px] hover:bg-indigo-500/5">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={checked && selectedColumns.length === 1}
                        onChange={(event) => {
                          const next = event.target.checked
                            ? [...selectedColumns, column.name]
                            : selectedColumns.filter((name) => name !== column.name);
                          onSelectColumns(selectedTable, next);
                        }}
                      />
                      <span className="min-w-0">
                        <span className="block truncate font-mono font-semibold">{column.name}</span>
                        <span className="opacity-50">{column.dataType}{column.nullable ? ' · boş olabilir' : ''}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
