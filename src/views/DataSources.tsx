import { useState } from 'react';
import { ArrowLeftRight, Database, FileSpreadsheet, Upload } from 'lucide-react';
import DataImport from './DataImport';
import AccountingImport from './AccountingImport';
import EnterpriseSuite from './EnterpriseSuite';
import Mutabakat from './Mutabakat';
import { User } from '../types';
import { cn } from '../lib/utils';

export type SourceTab = 'files' | 'accounting' | 'systems' | 'mutabakat';

interface DataSourcesProps {
  user: User;
  initialTab?: SourceTab;
  onImported: () => void;
  onNextView: () => void;
  onUserUpdate: (updatedUser: User) => void;
}

/**
 * VERI GIRISININ TEK CATISI.
 *
 * NEDEN: veri sisteme UC ayri ekrandan giriyordu ve hangisinin ne yaptigi
 * isimlerinden anlasilmiyordu:
 *
 *   "Verilerim"             → dosya yukler + bagli sistemleri LISTELER, ama
 *                             "Yeni Sistem Bagla" dugmesi kullaniciyi baska
 *                             bir ekrana atiyordu (kendisi baglayamiyordu).
 *   "Muhasebe Baglantilari" → Parasut/Xero baglar + AYRI bir dosya akisi
 *                             tasir (1. Dosya → 4. Kontrol).
 *   "Veri Baglantilari"     → SQL/REST/Trendyol/Turkcell konnektorlerinin
 *                             GERCEKTEN kuruldugu yer, ustelik kenar
 *                             cubugunda "Hesap ve Entegrasyon" grubunda,
 *                             yani veriyle degil faturayla ayni yerde.
 *
 * Sonuc: dosya yukleme iki ekranda, baglanti kurma uc ekranda. Parasut'u
 * baglamak isteyen birinin tiklayacagi uc aday vardi ve hicbirinin adi dogru
 * olani soylemiyordu.
 *
 * COZUM: ekranlarin ICI degil, GIRIS NOKTASI birlestirildi. Ucu de burada
 * sekme olarak duruyor; her biri kendi bilesenini oldugu gibi calistiriyor.
 * Bilesenlerin ic mantigina dokunulmadi — 3.500 satirlik uc ekrani birlestirmek
 * ayni kullanici faydasini cok daha buyuk bir riskle verirdi.
 */
export default function DataSources({
  user,
  initialTab = 'files',
  onImported,
  onNextView,
  onUserUpdate
}: DataSourcesProps) {
  const [activeTab, setActiveTab] = useState<SourceTab>(initialTab);

  const sekmeler = [
    {
      id: 'files' as const,
      label: 'Dosya yükle',
      helper: 'Excel, CSV veya e-Fatura XML dosyalarınızı buraya bırakın.',
      icon: Upload
    },
    {
      id: 'accounting' as const,
      label: 'Muhasebe programı',
      helper: 'Paraşüt, Xero ve benzeri programlardan verinizi otomatik alın.',
      icon: FileSpreadsheet
    },
    {
      id: 'systems' as const,
      label: 'Veritabanı ve API',
      helper: 'SQL sunucusu, REST servisi, Trendyol veya Turkcell e-Şirket bağlayın.',
      icon: Database
    },
    {
      id: 'mutabakat' as const,
      label: 'Mutabakat',
      helper: 'İki kaydı karşılaştırın: hangi belge tutmuyor ve neden.',
      icon: ArrowLeftRight
    }
  ];

  const aktif = sekmeler.find((sekme) => sekme.id === activeTab);

  return (
    <div className="mx-auto w-full max-w-[1440px]">
      <header className="px-4 pt-4 md:px-8 md:pt-8">
        {/*
          Dar ekranda uygulama kabugu zaten ust cubukta aktif ekranin adini
          basiyor (`App.tsx`, `md:hidden` header). Bu baslik da gorunur kalirsa
          "Veri Kaynakları" ayni ekranda 69 piksel arayla IKI KEZ yaziyordu
          (olculdu 2026-09-02, 375px genislik). Ust cubugun gizlendigi
          genislikten itibaren gosteriliyor; aciklama satiri her iki durumda da
          kalir cunku o tekrar etmiyor.
        */}
        <h1 className="hidden text-xl font-bold tracking-tight text-slate-900 dark:text-white md:block md:text-2xl">
          Veri Kaynakları
        </h1>
        <p className="mt-1 text-xs text-slate-500 dark:text-white/50">
          Veri sisteme buradan girer. Elinizde dosya varsa yükleyin, bir programda duruyorsa bağlayın.
        </p>
      </header>

      <div className="mt-5 px-4 md:px-8">
        <nav
          role="tablist"
          aria-label="Veri kaynağı türü"
          className="flex gap-1 overflow-x-auto border-b border-slate-200 dark:border-white/10"
        >
          {sekmeler.map((sekme) => {
            const secili = sekme.id === activeTab;
            return (
              <button
                key={sekme.id}
                type="button"
                role="tab"
                aria-selected={secili}
                onClick={() => setActiveTab(sekme.id)}
                className={cn(
                  'flex shrink-0 items-center gap-2 border-b-2 px-4 py-3 text-sm font-semibold transition-colors',
                  secili
                    ? 'border-indigo-600 text-slate-900 dark:border-indigo-400 dark:text-white'
                    : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-white/50 dark:hover:text-white'
                )}
              >
                <sekme.icon className="h-4 w-4 shrink-0" />
                {sekme.label}
              </button>
            );
          })}
        </nav>
        {aktif && (
          <p className="mt-3 text-xs text-slate-500 dark:text-white/45">{aktif.helper}</p>
        )}
      </div>

      {/*
        Alt ekranlar kendi dolgularini tasiyor, o yuzden burada tekrar dolgu
        verilmiyor. AccountingImport tek istisna: kok kapsayicisinda yatay dolgu
        yok, ekranin kenarina yapisirdi.
      */}
      <div className="mt-2">
        {activeTab === 'files' && (
          <DataImport
            user={user}
            onNextView={onNextView}
            /*
              Eskiden bu dugme kullaniciyi bambaska bir ekrana goturuyordu.
              Artik konnektorler yan sekmede oldugu icin sadece sekme degistirir.
            */
            onOpenEnterprise={() => setActiveTab('systems')}
          />
        )}
        {activeTab === 'accounting' && (
          <div className="px-4 pt-4 md:px-8">
            <AccountingImport userRole={user.role} onImported={onImported} />
          </div>
        )}
        {activeTab === 'mutabakat' && (
          <div className="px-4 pt-4 md:px-8">
            <Mutabakat />
          </div>
        )}
        {activeTab === 'systems' && (
          <div className="px-4 pt-4 md:px-8">
            <EnterpriseSuite
              user={user}
              onUserUpdate={onUserUpdate}
              initialTab="connectors"
              visibleTabs={['connectors']}
              embedded
            />
          </div>
        )}
      </div>
    </div>
  );
}
