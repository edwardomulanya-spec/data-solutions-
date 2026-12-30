import React, { useState, useEffect } from 'react';
import { AuthProvider, useAuth, isSuperAdminIdentity } from './context/AuthContext';
import { DataProvider, useData } from './context/DataContext';
import { Navbar } from './components/Navbar';
import { BundleMarketplace } from './components/BundleMarketplace';
import { PurchaseModal } from './components/PurchaseModal';
import { AuthModal } from './components/AuthModal';
import { MemberDashboard } from './components/MemberDashboard';
import { AdminDashboard } from './components/AdminDashboard';
import { Footer } from './components/Footer';
import { SplashLoader } from './components/SplashLoader';
import { StoreBanner } from './components/StoreBanner';
import { StoreLicenseCardModal } from './components/StoreLicenseCardModal';
import { BuyAirtimePage } from './components/BuyAirtimePage';
import { NotificationProvider, TopNotificationContainer, useNotification } from './context/NotificationContext';
import { Bundle } from './types';
import { X, AlertTriangle, Eye, Sliders } from 'lucide-react';

const MainApp: React.FC = () => {
  const { user, userProfile, isAdmin } = useAuth();
  const { stores, setActiveStoreSlug, activeStoreSlug, currentStore, verifyStore, loading } = useData();

  const initialLicenseParam =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('license') : null;

  // 6-second green splash loader on site opening (skip when scanning a License QR ?license=...)
  const [isLoadingOffers, setIsLoadingOffers] = useState<boolean>(!initialLicenseParam);
  const [activeLicenseTarget, setActiveLicenseTarget] = useState<string | null>(initialLicenseParam);

  // Modals state
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalInitialMode, setAuthModalInitialMode] = useState<'signin' | 'signup'>('signin');
  const [authModalPrefillEmail, setAuthModalPrefillEmail] = useState<string | null>(null);
  const [adminPageOpen, setAdminPageOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    return (
      params.get('page') === 'admin' ||
      window.location.hash === '#admin' ||
      window.location.hash === '#admin-console'
    );
  });
  const [memberDashboardOpen, setMemberDashboardOpen] = useState(false);
  const [memberDashboardTab, setMemberDashboardTab] = useState<'overview' | 'orders' | 'account'>('overview');
  const [memberSettingsSubTab, setMemberSettingsSubTab] = useState<'general' | 'credentials'>('general');
  const [selectedBundle, setSelectedBundle] = useState<Bundle | null>(null);
  const [purchaseInitialMode, setPurchaseInitialMode] = useState<'self' | 'other'>('self');
  const [airtimePageOpen, setAirtimePageOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('page') === 'airtime' : false
  );

  const openAdminPage = () => {
    setAirtimePageOpen(false);
    setMemberDashboardOpen(false);
    setAdminPageOpen(true);
    const url = new URL(window.location.href);
    url.searchParams.set('page', 'admin');
    url.searchParams.delete('carrier');
    url.searchParams.delete('view');
    url.searchParams.delete('orderId');
    url.searchParams.delete('checkoutRequestId');
    url.hash = '';
    window.history.pushState({}, '', url.pathname + '?' + url.searchParams.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const closeAdminPage = () => {
    setAdminPageOpen(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get('page') === 'admin') {
      url.searchParams.delete('page');
    }
    url.hash = '';
    const qs = url.searchParams.toString();
    window.history.pushState({}, '', url.pathname + (qs ? `?${qs}` : ''));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openAirtimePage = () => {
    setAdminPageOpen(false);
    setAirtimePageOpen(true);
    const url = new URL(window.location.href);
    url.searchParams.set('page', 'airtime');
    url.hash = '';
    window.history.pushState({}, '', url.pathname + '?' + url.searchParams.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const closeAirtimePage = () => {
    setAirtimePageOpen(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get('page') === 'airtime') {
      url.searchParams.delete('page');
    }
    url.searchParams.delete('carrier');
    url.searchParams.delete('view');
    url.searchParams.delete('orderId');
    url.searchParams.delete('checkoutRequestId');
    const qs = url.searchParams.toString();
    window.history.pushState({}, '', url.pathname + (qs ? `?${qs}` : ''));
  };

  // Global top notification dispatcher (auto-dismisses after 5s with attached progress bar)
  const { showNotification } = useNotification();
  const showToast = (msg: string) => {
    showNotification(msg);
  };

  // Direct Login Link Handler (?action=login&email=...) dispatched on email change
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const action = url.searchParams.get('action');
    const prefill = url.searchParams.get('email');
    if (action === 'login') {
      const cleanEmail = prefill ? prefill.trim().toLowerCase() : null;
      setAuthModalPrefillEmail(cleanEmail);
      setAuthModalInitialMode('signin');
      setAuthModalOpen(true);
      url.searchParams.delete('action');
      url.searchParams.delete('email');
      const qs = url.searchParams.toString();
      window.history.replaceState({}, '', url.pathname + (qs ? `?${qs}` : '') + url.hash);
    }
  }, []);

  // Store Email Confirmation Verification Link Handler (?verify_store=slug)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const verifySlug = params.get('verify_store');
    const token = params.get('token');
    if (verifySlug) {
      verifyStore(verifySlug, token || undefined).then((res) => {
        if (res.success && res.store) {
          const cleanSlug = res.store.slug;
          const url = new URL(window.location.href);
          url.searchParams.delete('verify_store');
          url.searchParams.delete('token');
          url.searchParams.set('store', cleanSlug);
          window.history.replaceState({}, '', url.toString());
          setActiveStoreSlug(cleanSlug);
          showToast(`Store verified & activated successfully! Welcome to "${res.store.name}".`);
        } else {
          showToast(res.message || 'Store verification link processed.');
        }
      });
    }
  }, [stores]);

  // Auto-redirect routing on login or entry:
  // When a store URL is explicitly in the query params (e.g. ?store=xyz), NEVER strip or override it!
  // This allows everyone (customers, visitors, and super admins inspecting) to open that specific store.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const currentStoreParam = params.get('store');

    // 1. If URL has an explicit ?store=..., respect it and set activeStoreSlug
    if (currentStoreParam) {
      const cleanSlug = currentStoreParam.toLowerCase().trim();
      if (activeStoreSlug !== cleanSlug) {
        setActiveStoreSlug(cleanSlug);
      }
      return;
    }

    // 1b. If viewing a ?license= verification card directly, do not auto-redirect URL away
    if (params.get('license')) {
      return;
    }

    // 2. If user is logged in as a store owner (and not super admin), route to their store
    if (user && !isSuperAdminIdentity(user) && stores && stores.length > 0) {
      const cleanEmail = (userProfile?.email || user.email)?.trim().toLowerCase();
      const matchingStore = stores.find(
        (s) =>
          (s.ownerUid && s.ownerUid === user.uid) ||
          (cleanEmail && s.ownerEmail && s.ownerEmail.toLowerCase() === cleanEmail) ||
          (cleanEmail && s.contactEmail && s.contactEmail.toLowerCase() === cleanEmail)
      );

      if (matchingStore && matchingStore.active) {
        params.set('store', matchingStore.slug);
        const newUrl = `${window.location.pathname}?${params.toString()}`;
        window.history.replaceState({}, '', newUrl);
        setActiveStoreSlug(matchingStore.slug);
      }
    }
  }, [user, userProfile?.email, stores]);

  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      setActiveLicenseTarget(params.get('license'));
      const pageParam = params.get('page');
      setAirtimePageOpen(pageParam === 'airtime');
      setAdminPageOpen(
        pageParam === 'admin' ||
          window.location.hash === '#admin' ||
          window.location.hash === '#admin-console'
      );
    };
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, []);

  const handleOpenLicenseCard = (target: string) => {
    const clean = target.trim();
    const url = new URL(window.location.href);
    url.searchParams.set('license', clean);
    window.history.pushState({}, '', url.pathname + '?' + url.searchParams.toString());
    setActiveLicenseTarget(clean);
  };

  const handleCloseLicenseCard = () => {
    const url = new URL(window.location.href);
    url.searchParams.delete('license');
    const searchStr = url.searchParams.toString();
    window.history.replaceState({}, '', url.pathname + (searchStr ? `?${searchStr}` : ''));
    setActiveLicenseTarget(null);
  };

  const handleVisitStoreFromLicense = (storeSlug: string | null) => {
    const url = new URL(window.location.href);
    url.searchParams.delete('license');
    url.searchParams.delete('page');
    if (storeSlug) {
      url.searchParams.set('store', storeSlug);
      setActiveStoreSlug(storeSlug);
    } else {
      url.searchParams.delete('store');
      setActiveStoreSlug(null);
    }
    const searchStr = url.searchParams.toString();
    window.history.pushState({}, '', url.pathname + (searchStr ? `?${searchStr}` : ''));
    setAdminPageOpen(false);
    setAirtimePageOpen(false);
    setActiveLicenseTarget(null);
  };

  // Discreet Admin Hotkey (Ctrl+Shift+A) & Hash listener (#admin-console)
  useEffect(() => {
    const isAuthorized = isAdmin || isSuperAdminIdentity(user);

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        e.preventDefault();
        if (isAuthorized) {
          if (adminPageOpen) {
            closeAdminPage();
          } else {
            openAdminPage();
          }
        } else if (!user) {
          showToast('Admin verification required (Designated Admin: omulanyaedward@gmail.com).');
          setAuthModalOpen(true);
        } else {
          showToast('Access restricted: Logged in user does not possess administrative privileges.');
        }
      }
    };

    const handleHash = () => {
      if (window.location.hash === '#admin' || window.location.hash === '#admin-console') {
        if (isAuthorized) {
          openAdminPage();
        } else if (!user) {
          showToast('Administrator login required to open console.');
          setAuthModalOpen(true);
        } else {
          showToast('Access restricted: Designated administrator clearance required.');
        }
      }
    };

    handleHash();
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('hashchange', handleHash);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('hashchange', handleHash);
    };
  }, [user, isAdmin, adminPageOpen]);

  const canAccessAdmin = isAdmin || isSuperAdminIdentity(user);
  const showingAdminPage = canAccessAdmin && adminPageOpen;

  // Store status resolution for searched store URL
  const searchedStore = activeStoreSlug
    ? stores.find((s) => s.slug?.toLowerCase() === activeStoreSlug.toLowerCase() || s.id?.toLowerCase() === activeStoreSlug.toLowerCase()) || currentStore
    : null;

  // Store doesn't exist (e.g. deleted by admin or searched invalid URL)
  const isStoreNotFound = Boolean(activeStoreSlug && !searchedStore && !loading && stores.length > 0);

  // Store is suspended or subscription has ended (expired)
  const isStoreSuspendedOrEnded = Boolean(
    searchedStore &&
      (searchedStore.subscription?.status === 'suspended' ||
        searchedStore.subscription?.status === 'expired' ||
        searchedStore.active === false ||
        (searchedStore.subscription?.expiresAt &&
          new Date(searchedStore.subscription.expiresAt).getTime() < Date.now()))
  );

  const effectiveEmail = (userProfile?.email || user?.email)?.toLowerCase();
  const isStoreOwnerOrAdmin = Boolean(
    user &&
      searchedStore &&
      (user.uid === searchedStore.ownerUid ||
        (effectiveEmail && searchedStore.ownerEmail && effectiveEmail === searchedStore.ownerEmail.toLowerCase()) ||
        isAdmin ||
        isSuperAdminIdentity(user))
  );

  return (
    <>
      {isLoadingOffers && (
        <SplashLoader
          durationSeconds={6}
          onComplete={() => setIsLoadingOffers(false)}
        />
      )}
      <div className="min-h-screen flex flex-col bg-[#f7f9fc]">

        {/* Super Admin Store Inspection Banner (Active when super admin is inspecting any store outside Admin Hub) */}
        {canAccessAdmin && searchedStore && !showingAdminPage && (
          <div className="bg-gradient-to-r from-gray-950 via-indigo-950 to-gray-950 text-white px-4 sm:px-6 lg:px-8 py-2.5 shadow-md border-b border-indigo-500/30">
            <div className="w-full flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="px-2.5 py-0.5 rounded-full bg-indigo-500 text-white font-black text-[10px] uppercase tracking-wider flex items-center gap-1 shadow-xs">
                  <Eye className="w-3 h-3" /> Admin Store Inspection
                </span>
                <span className="font-extrabold text-white text-sm">{searchedStore.name}</span>
                <span className="font-mono text-indigo-200 bg-black/50 px-2 py-0.5 rounded border border-indigo-500/30 text-[11px]">
                  /?store={searchedStore.slug}
                </span>
                <span className="text-gray-300 hidden md:inline text-[11px]">
                  Owner: <strong className="text-white">{searchedStore.ownerEmail || searchedStore.contactEmail}</strong>
                  {' • '}Status:{' '}
                  <span className={`font-bold ${searchedStore.active ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {searchedStore.active ? '✓ Live & Active' : '⚠ Inactive / Pending'}
                  </span>
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={openAdminPage}
                  className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-extrabold text-xs flex items-center gap-1.5 cursor-pointer shadow-xs transition-colors"
                  title="Return to the full Admin Dashboard"
                >
                  <Sliders className="w-3.5 h-3.5" />
                  <span>Return to Admin Hub</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveStoreSlug(null);
                    const url = new URL(window.location.href);
                    url.searchParams.delete('store');
                    window.history.pushState({}, '', url.pathname + (url.search ? url.search : ''));
                  }}
                  className="px-3.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-xs flex items-center gap-1 cursor-pointer transition-colors"
                  title="Exit inspection and return to main central store"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Exit to Main Store</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Navigation Bar */}
        <Navbar
          onOpenAuth={() => {
            setAuthModalInitialMode('signin');
            setAuthModalOpen(true);
          }}
          onOpenCreateStore={() => {
            setAuthModalInitialMode('signup');
            setAuthModalOpen(true);
          }}
          onOpenAdmin={() => (showingAdminPage ? closeAdminPage() : openAdminPage())}
          onOpenMemberDashboard={() => {
            setMemberDashboardTab('overview');
            setMemberSettingsSubTab('general');
            setMemberDashboardOpen(true);
          }}
          onOpenAirtime={() => (airtimePageOpen ? closeAirtimePage() : openAirtimePage())}
          isAirtimeActive={airtimePageOpen}
          isAdminActive={showingAdminPage}
        />

        {/* Independent Storefront Banner (Active when ?store=slug and store exists) */}
        {!isStoreNotFound && !airtimePageOpen && !showingAdminPage && (
          <StoreBanner
            onShowToast={showToast}
            onOpenLicenseCard={handleOpenLicenseCard}
            onOpenAccountSettings={() => {
              setMemberDashboardTab('account');
              setMemberSettingsSubTab('general');
              setMemberDashboardOpen(true);
            }}
            onOpenCredentialsSettings={() => {
              setMemberDashboardTab('account');
              setMemberSettingsSubTab('credentials');
              setMemberDashboardOpen(true);
            }}
          />
        )}

        {/* Dedicated Full-Page Admin Hub OR Storefront Main Content */}
        {showingAdminPage ? (
          <main className="flex-1 w-full bg-[#f8fafc]">
            <AdminDashboard
              isOpen={true}
              onClose={closeAdminPage}
              onShowToast={showToast}
              onOpenLicenseCard={handleOpenLicenseCard}
            />
          </main>
        ) : (
        <>
        <main className="flex-1 px-4 sm:px-6 lg:px-8 w-full">
          {/* CASE 1: Store Deleted or Does Not Exist */}
          {isStoreNotFound ? (
            <div className="py-12 sm:py-16 w-full text-center">
              <div className="bg-white rounded-2xl p-8 sm:p-12 border border-red-200 shadow-xs space-y-4 w-full">
                <div className="w-16 h-16 mx-auto rounded-2xl bg-red-50 text-red-600 flex items-center justify-center border border-red-200">
                  <AlertTriangle className="w-8 h-8" />
                </div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">This store doesn't exist</h2>
                <p className="text-sm text-gray-600 leading-relaxed">
                  The store URL <strong className="font-mono text-red-600">?store={activeStoreSlug}</strong> you searched does not exist or has been removed from the platform.
                </p>
                <div className="pt-2 flex flex-col sm:flex-row gap-2.5 justify-center">
                  <button
                    onClick={() => {
                      setActiveStoreSlug(null);
                      const url = new URL(window.location.href);
                      url.searchParams.delete('store');
                      window.history.replaceState({}, '', url.pathname);
                    }}
                    className="px-5 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-black transition-colors cursor-pointer"
                  >
                    Return to Main Store
                  </button>
                  <button
                    onClick={() => {
                      setAuthModalInitialMode('signup');
                      setAuthModalOpen(true);
                    }}
                    className="px-5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-black transition-colors cursor-pointer"
                  >
                    Create Your Store
                  </button>
                </div>
              </div>
            </div>
          ) : isStoreSuspendedOrEnded && !isStoreOwnerOrAdmin ? (
            /* CASE 2: Store Suspended or Subscription Ended (Customer view: Unavailable for now) */
            <div className="py-12 sm:py-16 w-full text-center">
              <div className="bg-white rounded-2xl p-8 sm:p-12 border border-amber-200 shadow-xs space-y-4 w-full">
                <div className="w-16 h-16 mx-auto rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center border border-amber-200">
                  <AlertTriangle className="w-8 h-8" />
                </div>
                <div className="inline-block px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 text-[11px] font-black uppercase">
                  Store Unavailable
                </div>
                <h2 className="text-2xl font-black text-gray-900 tracking-tight">
                  This store is unavailable for now
                </h2>
                <p className="text-sm text-gray-600 leading-relaxed">
                  <strong>{searchedStore?.name || 'This store'}</strong> is currently unavailable for now because it has been suspended or its subscription has ended. Products cannot be purchased at this time.
                </p>
                <div className="pt-2">
                  <button
                    onClick={() => {
                      setActiveStoreSlug(null);
                      const url = new URL(window.location.href);
                      url.searchParams.delete('store');
                      window.history.replaceState({}, '', url.pathname);
                    }}
                    className="px-5 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-black transition-colors cursor-pointer"
                  >
                    Browse Main Central Store
                  </button>
                </div>
              </div>
            </div>
          ) : airtimePageOpen ? (
            <BuyAirtimePage
              onBack={closeAirtimePage}
              onShowToast={showToast}
            />
          ) : (
            /* CASE 3: Active Storefront or Main Marketplace */
            <BundleMarketplace
              onSelectBundle={(bundle, mode = 'self') => {
                setSelectedBundle(bundle);
                setPurchaseInitialMode(mode);
              }}
              onOpenAdmin={openAdminPage}
              onOpenAirtime={openAirtimePage}
            />
          )}
        </main>

        {/* Footer */}
        <Footer onOpenLicenseCard={handleOpenLicenseCard} />
        </>
        )}

        {/* Store & License QR Verification Card Modal (Opens automatically on ?license=... scan) */}
        {activeLicenseTarget && (
          <StoreLicenseCardModal
            licenseTarget={activeLicenseTarget}
            onClose={handleCloseLicenseCard}
            onVisitStore={handleVisitStoreFromLicense}
            onShowToast={showToast}
          />
        )}

        {/* Purchase Modal */}
        {selectedBundle && (
          <PurchaseModal
            bundle={selectedBundle}
            initialMode={purchaseInitialMode}
            onClose={() => setSelectedBundle(null)}
            onShowToast={showToast}
          />
        )}

        {/* Authentication Modal */}
        <AuthModal
          isOpen={authModalOpen}
          initialMode={authModalInitialMode}
          prefillEmail={authModalPrefillEmail}
          onClose={() => {
            setAuthModalOpen(false);
            setAuthModalPrefillEmail(null);
          }}
          onShowToast={showToast}
        />

        {/* Member Dashboard Modal */}
        <MemberDashboard
          isOpen={memberDashboardOpen}
          initialTab={memberDashboardTab}
          initialSettingsSubTab={memberSettingsSubTab}
          onClose={() => setMemberDashboardOpen(false)}
          onOpenAdmin={openAdminPage}
          onOpenCreateStore={() => {
            setMemberDashboardOpen(false);
            setAuthModalInitialMode('signup');
            setAuthModalOpen(true);
          }}
          onShowToast={showToast}
        />
      </div>
    </>
  );
};

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const raw = error instanceof Error ? error.message : String(error || '');
    return {
      hasError: true,
      errorMessage: raw || 'An unexpected application error occurred.',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#f7f9fc] flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white rounded-3xl border border-slate-200 shadow-xl p-6 text-center space-y-4">
            <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <h2 className="text-lg font-extrabold text-slate-900">Something went wrong</h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              The application encountered an unexpected issue. Reloading the page usually resolves it right away.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-[#0a9f35] text-white text-sm font-bold hover:bg-[#088a2d] transition"
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <AppErrorBoundary>
      <NotificationProvider>
        <TopNotificationContainer />
        <AuthProvider>
          <DataProvider>
            <MainApp />
          </DataProvider>
        </AuthProvider>
      </NotificationProvider>
    </AppErrorBoundary>
  );
}
