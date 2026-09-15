import {
  Bell,
  CreditCard,
  Database,
  FileText,
  Gauge,
  GitBranch,
  LayoutDashboard,
  MessageSquare,
  Settings as SettingsIcon,
  Shield,
  UsersRound, ShieldAlert } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ViewState } from './types';

/**
 * Menunun bagli olabilecegi dagitim ozellik anahtarlari.
 *
 * NEDEN `deploymentProfile.ts`'ten ITHAL EDILMIYOR: o modul `process.env` okur
 * ve sunucu tarafidir; tarayici paketine girmesi istenmiyor. Menu yalnizca
 * anahtarin ADINI bilir; degeri sunucudan `/api/config` ile gelir.
 */
export type NavFeatureKey = 'billing' | 'publicRegistration' | 'ecommerceConnectors';

/** `/api/config` yanitindaki `features` alaninin istemci gorunumu. */
export type NavFeatures = Partial<Record<NavFeatureKey, boolean>>;

export interface NavItem {
  id: ViewState;
  /** Kenar cubugundaki tam ad. */
  label: string;
  /** Mobil alt cubuk icin kisaltilmis ad. */
  mobileLabel: string;
  /** Adin tek basina yetmedigi yerde tek satirlik aciklama. */
  helper: string;
  icon: LucideIcon;
  /**
   * Bu girdinin gorunmesi icin acik olmasi gereken ozellik.
   *
   * Tanimsizsa girdi her profilde gorunur. Kurum ici kurulumda odeme/paket
   * ekrani menude durmamalidir; bkz. `src/lib/deploymentProfile.ts`.
   */
  requiresFeature?: NavFeatureKey;
}

export interface NavSection {
  label: string;
  items: NavItem[];
}

/**
 * MENUNUN TEK KAYNAGI.
 *
 * NEDEN AYRI DOSYA: ayni menu IKI yerde ayri ayri tanimliydi — `Sidebar.tsx`
 * icinde gruplu haliyle, `App.tsx` icinde mobil alt cubuk icin duz listesiyle.
 * Ikisi elle senkron tutuluyordu; bir girdi eklenip digerine eklenmedigi anda
 * mobil ile masaustu ayrisirdi. Tek kaynaga baglandi.
 *
 * GRUPLAMA NEDEN DEGISTI: onceki yapida veri girisi UC ayri yere dagilmisti ve
 * konnektor ekranı ("Veri Baglantilari") faturayla ayni grupta duruyordu:
 *
 *   Veri                  → Verilerim, Muhasebe Baglantilari
 *   Hesap ve Entegrasyon  → Veri Baglantilari, Ekibim, Paketim, Hesabim
 *
 * Yani veri kaynagi olan bir ekran, hesap ayarlarinin yanindaydi. Ustelik
 * "Muhasebe Baglantilari" ile "Veri Baglantilari" isimleri birbirinden ayirt
 * edilemiyordu. Simdi veri girisi tek girdide ("Veri Kaynaklari") toplandi ve
 * hesapla ilgili olanlar "Yonetim" altina alindi.
 *
 * `EnterpriseSuite` icindeki yedi bolum de buradan adreslenir: ekran tek menu
 * girdisiydi ama icinde birbiriyle ilgisiz yedi is tasiyordu ve menudeki isim
 * yalnizca birini soyluyordu.
 */
export const navSections: NavSection[] = [
  {
    label: 'Veri',
    items: [
      {
        id: 'sources',
        label: 'Veri Kaynakları',
        mobileLabel: 'Veriler',
        helper: 'Dosya yükleyin veya bir programdan otomatik veri alın',
        icon: Database
      },
      {
        id: 'quality',
        label: 'Veri Kalitesi',
        mobileLabel: 'Kalite',
        helper: 'Verinizi temizleyin ve yapılan işlemleri geriye dönük görün',
        icon: GitBranch
      },
      {
        id: 'documents',
        label: 'Belge Arşivi',
        mobileLabel: 'Belgeler',
        helper: 'Sözleşme ve belgelerinizi yükleyip içinde arayın',
        icon: FileText
      }
    ]
  },
  {
    label: 'Analiz ve Karar',
    items: [
      {
        id: 'dashboard',
        label: 'Analizler',
        mobileLabel: 'Analizler',
        helper: 'Grafiklerle ve içgörülerle genel durumu görün',
        icon: LayoutDashboard
      },
      {
        id: 'insurance',
        label: 'Sigorta Portföyü',
        mobileLabel: 'Portföy',
        helper: 'Kazanılmış prim, net oran ve hasar gelişim üçgeni',
        icon: Shield
      },
      {
        id: 'claim-review',
        label: 'Hasar İnceleme',
        mobileLabel: 'İnceleme',
        helper: 'Fraud sinyalleri, gerekçeler ve dosya kronolojisi',
        icon: ShieldAlert
      },
      {
        id: 'decisions',
        label: 'Hedefler ve Uyarılar',
        mobileLabel: 'Hedefler',
        helper: 'Risklerinizi ve hedeflerinizi takip edin',
        icon: Gauge
      },
      {
        id: 'chat',
        label: 'Asistana Sor',
        mobileLabel: 'Asistan',
        helper: 'Verileriniz hakkında soru sorun',
        icon: MessageSquare
      }
    ]
  },
  {
    label: 'Yönetim',
    items: [
      {
        id: 'team',
        label: 'Ekibim',
        mobileLabel: 'Ekip',
        helper: 'Kişileri, rollerini ve yetkilerini yönetin',
        icon: UsersRound
      },
      {
        id: 'notifications',
        label: 'Bildirimler',
        mobileLabel: 'Bildirim',
        helper: 'Uyarıların nereye gideceğini seçin',
        icon: Bell
      },
      {
        id: 'governance',
        label: 'Veri Yönetişimi',
        mobileLabel: 'Yönetişim',
        helper: 'Veri saklama süresi ve dışa taşıma',
        icon: Shield
      },
      {
        id: 'billing',
        label: 'Paketim',
        mobileLabel: 'Paket',
        helper: 'Paketinizi ve kullanımı görün',
        icon: CreditCard,
        requiresFeature: 'billing'
      },
      {
        id: 'settings',
        label: 'Hesabım',
        mobileLabel: 'Hesabım',
        helper: 'Bilgilerinizi ve şifrenizi değiştirin',
        icon: SettingsIcon
      }
    ]
  }
];

/**
 * Bir girdinin yururlukteki profilde gorunup gorunmedigi.
 *
 * VARSAYILAN ACIK: `features` henuz yuklenmediyse (uygulama `/api/config`
 * cevabini beklerken) girdi GORUNUR. Sebep: varsayilan kapali olsaydi menu
 * her acilista bir an eksik cizilip sonra genisler, bu da titreme yaratirdi.
 * Guvenlik kapisi zaten sunucudadir (`src/server/routes/saas.ts`); buradaki
 * filtre kozmetiktir.
 */
export function navItemVisible(item: NavItem, features?: NavFeatures): boolean {
  if (!item.requiresFeature) return true;
  const value = features?.[item.requiresFeature];
  return value !== false;
}

/** Profile gore suzulmus menu bolumleri; bosalan bolum tamamen dusurulur. */
export function visibleNavSections(features?: NavFeatures): NavSection[] {
  return navSections
    .map((section) => ({ ...section, items: section.items.filter((item) => navItemVisible(item, features)) }))
    .filter((section) => section.items.length > 0);
}

/** Mobil alt cubuk gruplama tasimaz; duz liste ondan turetilir. */
export const navItems: NavItem[] = navSections.flatMap((section) => section.items);

/** Profile gore suzulmus duz liste. */
export function visibleNavItems(features?: NavFeatures): NavItem[] {
  return navItems.filter((item) => navItemVisible(item, features));
}

/**
 * Mobil alt cubuk yalnizca dort girdi tasir; sirasi menu sirasindan bagimsizdir
 * cunku telefonda en sik acilanlar farklidir. Geri kalani "Daha fazla" altinda.
 */
export const mobilePrimaryIds: ViewState[] = ['sources', 'dashboard', 'decisions', 'chat'];

export const mobilePrimaryItems: NavItem[] = mobilePrimaryIds
  .map((id) => navItems.find((item) => item.id === id))
  .filter((item): item is NavItem => Boolean(item));
