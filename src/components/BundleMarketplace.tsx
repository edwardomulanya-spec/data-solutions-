import React, { useEffect, useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { Bundle, OFFER_CATEGORIES, OfferCategory, StoreMpesaCapabilities } from '../types';
import { apiGetPublicMpesaConfig } from '../lib/backendApi';
import { checkProductAvailability } from '../lib/productAvailability';
import {
  ShoppingCart,
  Sparkles,
  Search,
  Star,
  MessageSquare,
  Package,
  Plus,
  Gift,
  AlertTriangle,
  Clock,
  Layers,
  Store as StoreIcon,
  X,
  Smartphone,
  MessageCircle,
  Users,
  ExternalLink,
} from 'lucide-react';
import { BundleReviewsModal } from './BundleReviewsModal';
import { getStoreTheme } from '../lib/storeThemes';
import {
  sanitizeSafeCatalogOrImageUrl,
  sanitizeSafeExternalUrl,
} from '../lib/securityUtils';
import { doesOfferBelongToStore, isMainStoreOffer } from '../lib/storeOfferScope';

interface BundleMarketplaceProps {
  onSelectBundle: (bundle: Bundle, mode?: 'self' | 'other') => void;
  onOpenAdmin?: () => void;
  onOpenAirtime?: () => void;
}

export const BundleMarketplace: React.FC<BundleMarketplaceProps> = ({
  onSelectBundle,
  onOpenAdmin,
  onOpenAirtime,
}) => {
  const { user, userProfile, isAdmin } = useAuth();
  const {
    bundles,
    stores,
    siteSettings,
    subscriptionPlans,
    setActiveStoreSlug,
    activeStoreSlug,
    getBundleRatingSummary,
    currentStore,
    loading,
  } = useData();

  const storeTheme = getStoreTheme(currentStore?.theme);

  const [selectedOfferCategory, setSelectedOfferCategory] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedReviewBundle, setSelectedReviewBundle] = useState<Bundle | null>(null);
  const [storeCapabilities, setStoreCapabilities] = useState<StoreMpesaCapabilities | null>(null);

  useEffect(() => {
    let active = true;
    apiGetPublicMpesaConfig(currentStore?.id || null)
      .then((cfg) => {
        if (active) setStoreCapabilities(cfg?.storeCapabilities || null);
      })
      .catch(() => {
        if (active) setStoreCapabilities(null);
      });
    return () => {
      active = false;
    };
  }, [currentStore?.id]);

  // Check if search query matches any registered store
  const cleanSearch = searchQuery.trim().toLowerCase();
  const matchingStores = cleanSearch.length >= 2
    ? stores.filter(
        (s) =>
          s.active !== false &&
          s.slug !== currentStore?.slug &&
          (s.slug?.toLowerCase().includes(cleanSearch) ||
            s.name?.toLowerCase().includes(cleanSearch) ||
            s.storeNumber?.toLowerCase().includes(cleanSearch))
      )
    : [];

  const canAdmin = isAdmin || isSuperAdminIdentity(user);
  const effectiveUserEmail = (userProfile?.email || user?.email || '').trim().toLowerCase();
  const isCurrentStoreOwnerOrStaff = Boolean(
    user &&
    currentStore &&
    (user.uid === currentStore.ownerUid ||
      (effectiveUserEmail && effectiveUserEmail === currentStore.ownerEmail?.toLowerCase()) ||
      (effectiveUserEmail && effectiveUserEmail === currentStore.contactEmail?.toLowerCase()) ||
      (currentStore.staff || []).some(
        (s) => s.id === user.uid || (effectiveUserEmail && s.email?.toLowerCase() === effectiveUserEmail)
      ))
  );
  const canSeeOwnerCommission = Boolean(canAdmin || isCurrentStoreOwnerOrStaff);
  const matchedSubPlan = currentStore
    ? subscriptionPlans.find((p) => p.id === currentStore.subscription?.plan)
    : undefined;
  const currentStorePlanFee = Number(
    matchedSubPlan?.price ?? currentStore?.subscription?.monthlyFee ?? currentStore?.subscription?.price ?? 0
  );
  const storeCommissionSharePercent = currentStorePlanFee > 0 ? 100 : 50;

  // Check store subscription expiry status
  const isStoreSubscriptionExpired = currentStore && (
    currentStore.subscription?.status === 'expired' ||
    currentStore.subscription?.status === 'suspended' ||
    currentStore.active === false ||
    (currentStore.subscription?.expiresAt && new Date(currentStore.subscription.expiresAt).getTime() < Date.now())
  );

  // Strictly display only offers owned by the currently open store (never show another store's offers)
  const normalizedStoreSlug = activeStoreSlug ? activeStoreSlug.trim().toLowerCase() : '';
  const isViewingSubStore = Boolean(normalizedStoreSlug && normalizedStoreSlug !== 'main');
  const baseStoreBundles = bundles.filter((b) => {
    if (isViewingSubStore) {
      return currentStore ? doesOfferBelongToStore(b, currentStore) : false;
    }
    return isMainStoreOffer(b);
  });

  // Helper to match offer category
  const matchesCategory = (b: Bundle, catId: string): boolean => {
    if (catId === 'all') return true;
    const target = catId.toLowerCase();
    const bCat = (b.offerCategory || '').toLowerCase();
    const bTag = (b.tag || '').toLowerCase();
    const bName = (b.name || '').toLowerCase();
    const bVal = (b.validity || '').toLowerCase();

    if (bCat === target) return true;
    if (target === 'bingwa' && (bTag.includes('bingwa') || bName.includes('bingwa'))) return true;
    if (target === 'tunukiwa' && (bTag.includes('tunukiwa') || bName.includes('tunukiwa'))) return true;
    if (target === 'sms' && (bTag.includes('sms') || bName.includes('sms') || b.category === 'sms')) return true;
    if (target === 'minutes' && (bTag.includes('minute') || bName.includes('minute') || b.category === 'minutes')) return true;
    if (target === 'monthly' && (bTag.includes('month') || bName.includes('month') || bVal.includes('month') || bVal.includes('30 day'))) return true;
    if (target === 'weekly' && (bTag.includes('week') || bName.includes('week') || bVal.includes('7 day') || bVal.includes('week'))) return true;
    if (target === 'special' && (bTag.includes('special') || bName.includes('special'))) return true;

    return bCat.includes(target) || bTag.includes(target);
  };

  // Helper to get matching category styling metadata for product card
  const getCardCategoryMeta = (b: Bundle) => {
    const bCat = (b.offerCategory || '').toLowerCase();
    const bTag = (b.tag || '').toLowerCase();
    const bName = (b.name || '').toLowerCase();
    const bVal = (b.validity || '').toLowerCase();

    for (const oc of OFFER_CATEGORIES) {
      if (bCat === oc.id) return oc;
      if (oc.id === 'bingwa' && (bTag.includes('bingwa') || bName.includes('bingwa'))) return oc;
      if (oc.id === 'tunukiwa' && (bTag.includes('tunukiwa') || bName.includes('tunukiwa'))) return oc;
      if (oc.id === 'sms' && (bTag.includes('sms') || bName.includes('sms') || b.category === 'sms')) return oc;
      if (oc.id === 'minutes' && (bTag.includes('minute') || bName.includes('minute') || b.category === 'minutes')) return oc;
      if (oc.id === 'monthly' && (bTag.includes('month') || bName.includes('month') || bVal.includes('30 day') || bVal.includes('month'))) return oc;
      if (oc.id === 'weekly' && (bTag.includes('week') || bName.includes('week') || bVal.includes('7 day') || bVal.includes('week'))) return oc;
      if (oc.id === 'special' && (bTag.includes('special') || bName.includes('special'))) return oc;
    }
    return OFFER_CATEGORIES[0];
  };

  // Filter active bundles by category and search
  const filtered = baseStoreBundles.filter((b) => {
    if (b.active === false && !canAdmin) return false;
    if (!matchesCategory(b, selectedOfferCategory)) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      return (
        b.name.toLowerCase().includes(q) ||
        (b.offerCategory && b.offerCategory.toLowerCase().includes(q)) ||
        b.validity.toLowerCase().includes(q) ||
        (b.tag && b.tag.toLowerCase().includes(q))
      );
    }
    return true;
  });

  // If visiting an expired store, display store unavailable screen
  if (currentStore && isStoreSubscriptionExpired && !canAdmin) {
    return (
      <section className="my-8 w-full">
        <div className="bg-white rounded-2xl p-8 sm:p-12 border border-red-200 text-center w-full shadow-xs space-y-4">
          <div className="w-16 h-16 rounded-2xl bg-red-50 text-red-600 border border-red-200 flex items-center justify-center mx-auto">
            <AlertTriangle className="w-8 h-8" />
          </div>
          <div>
            <h3 className="text-xl sm:text-2xl font-black text-gray-900 tracking-tight">
              This store is currently unavailable
            </h3>
            <p className="text-xs sm:text-sm text-gray-500 mt-2 max-w-md mx-auto leading-relaxed">
              The subscription plan for <strong>{currentStore.name}</strong> has expired or is awaiting renewal. Products in this store will be accessible once the plan is renewed by the owner.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const normalizedMainWaChannel = sanitizeSafeExternalUrl(siteSettings?.whatsappChannelLink);
  const safeStoreLogoUrl = sanitizeSafeCatalogOrImageUrl(siteSettings?.storeLogoUrl);
  const cleanMainWaNumber = (siteSettings?.supportWhatsApp || '')
    .replace(/[^0-9]/g, '')
    .replace(/^0([71])/, '254$1');
  const showMainIdentityBar =
    !currentStore &&
    Boolean(
      safeStoreLogoUrl ||
      normalizedMainWaChannel ||
      cleanMainWaNumber ||
      (siteSettings?.showAnnouncement && siteSettings?.announcement)
    );

  return (
    <section id="bundles-section" className="scroll-mt-16 mb-8 mt-4">
      {/* Main Store Identity, Badge/Logo & WhatsApp Channel Card */}
      {showMainIdentityBar && (
        <div className="mb-4 bg-gradient-to-r from-emerald-50/90 via-white to-teal-50/80 rounded-2xl border border-emerald-200/80 p-3.5 sm:p-4 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {safeStoreLogoUrl ? (
              <img
                src={safeStoreLogoUrl}
                alt={siteSettings.title || 'Main Store Logo'}
                className="w-12 h-12 rounded-xl object-cover border border-emerald-200 bg-white shadow-xs shrink-0"
              />
            ) : (
              <div className="w-12 h-12 rounded-xl bg-[#0a9f35] text-white flex items-center justify-center font-black text-lg shadow-xs shrink-0">
                {(siteSettings.title || 'B').trim().charAt(0).toUpperCase() || 'B'}
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm sm:text-base font-black text-gray-900 truncate">
                  {siteSettings.title || 'Bingwa Data Solutions'}
                </h2>
                {siteSettings.badge && (
                  <span className="text-[10px] font-black uppercase tracking-wide px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 border border-emerald-200">
                    {siteSettings.badge}
                  </span>
                )}
              </div>
              {siteSettings.showAnnouncement && siteSettings.announcement ? (
                <p className="text-xs font-semibold text-emerald-800 mt-0.5 line-clamp-2">
                  {siteSettings.announcement}
                </p>
              ) : (
                <p className="text-[11px] text-gray-600 mt-0.5 line-clamp-1">
                  {siteSettings.subtitle || 'Instant M-Pesa data bundles, minutes, SMS & airtime'}
                </p>
              )}
            </div>
          </div>

          {(normalizedMainWaChannel || cleanMainWaNumber) && (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {normalizedMainWaChannel && (
                <a
                  href={normalizedMainWaChannel}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#075e54] hover:bg-[#128C7E] text-white text-xs font-black shadow-xs transition-colors"
                >
                  <Users className="w-3.5 h-3.5" />
                  <span>Join Our WhatsApp Channel / Group</span>
                  <ExternalLink className="w-3 h-3 opacity-80" />
                </a>
              )}
              {cleanMainWaNumber && (
                <a
                  href={`https://wa.me/${cleanMainWaNumber}?text=${encodeURIComponent(`Hello ${siteSettings.title || 'Bingwa Data Solutions'}, I would like assistance.`)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#25D366] hover:bg-[#1ebe5b] text-white text-xs font-black shadow-xs transition-colors"
                >
                  <MessageCircle className="w-3.5 h-3.5 fill-white" />
                  <span>Chat on WhatsApp</span>
                </a>
              )}
            </div>
          )}
        </div>
      )}

      {/* Organized 7 Offer Categories Filter Toolbar & Search */}
      {baseStoreBundles.length > 0 && (
        <div className="mb-5 bg-white rounded-2xl border border-gray-200 shadow-2xs p-2 sm:p-2.5">
          <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-2.5">
            {/* Offer Categories Filter Pills: All Offers, Bingwa, Tunukiwa, SMS, Minutes, Monthly, Weekly, Special */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 lg:pb-0 scrollbar-none py-0.5">
              <button
                type="button"
                onClick={() => setSelectedOfferCategory('all')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 shrink-0 ${
                  selectedOfferCategory === 'all'
                    ? 'bg-gray-900 text-white shadow-2xs'
                    : 'bg-gray-50 text-gray-700 hover:bg-gray-100 border border-gray-200'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                <span>All Offers</span>
              </button>

              {OFFER_CATEGORIES.map((cat) => {
                const isSelected = selectedOfferCategory === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setSelectedOfferCategory(cat.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 shrink-0 ${
                      isSelected
                        ? `bg-linear-to-r ${cat.colorGrad} text-white shadow-xs ring-1 ring-black/10`
                        : `${cat.badgeBg} ${cat.badgeText} border ${cat.badgeBorder} hover:opacity-90`
                    }`}
                  >
                    <span>{cat.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Search Input with Clear Button */}
            <div className="relative min-w-[220px] lg:w-72 shrink-0">
              <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-gray-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search offer e.g. 10GB, 500 SMS..."
                className="w-full pl-8 pr-7 py-1.5 bg-gray-50 rounded-xl border border-gray-200 text-xs font-semibold focus:outline-none focus:border-[#0a9f35] focus:bg-white transition-all placeholder:text-gray-400"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-2 text-gray-400 hover:text-gray-600 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {onOpenAirtime && (
              <button
                type="button"
                onClick={onOpenAirtime}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-black transition-colors cursor-pointer shrink-0 shadow-2xs"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Buy Airtime</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* MATCHING STORE SEARCH RESULT BANNER */}
      {matchingStores.length > 0 && (
        <div className="mb-6 p-4 rounded-2xl bg-gradient-to-r from-emerald-50 via-teal-50 to-emerald-50 border border-emerald-300 shadow-xs animate-in fade-in">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-[#0a9f35] text-white flex items-center justify-center font-bold shrink-0 shadow-xs">
                <StoreIcon className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded bg-emerald-200 text-emerald-900">
                    Store Found
                  </span>
                  <h4 className="font-extrabold text-sm text-gray-900">{matchingStores[0].name}</h4>
                </div>
                <p className="text-xs text-gray-600 mt-0.5 font-mono">
                  Direct Store URL: ?store={matchingStores[0].slug}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setActiveStoreSlug(matchingStores[0].slug);
                const url = new URL(window.location.href);
                url.searchParams.set('store', matchingStores[0].slug);
                window.history.pushState({}, '', url.toString());
                setSearchQuery('');
              }}
              className="px-4 py-2 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold text-xs shadow-xs cursor-pointer flex items-center justify-center gap-1.5 transition-colors self-start sm:self-auto"
            >
              <StoreIcon className="w-3.5 h-3.5" />
              <span>Open Storefront</span>
            </button>
          </div>
        </div>
      )}

      {/* Loading or Blank State when No Offers */}
      {(loading || (isViewingSubStore && !currentStore)) && baseStoreBundles.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 sm:p-14 border border-gray-200 text-center w-full my-6 shadow-xs space-y-3">
          <div className="w-10 h-10 rounded-full border-3 border-emerald-200 border-t-[#0a9f35] animate-spin mx-auto" />
          <p className="text-sm font-bold text-gray-700">Loading available offers...</p>
        </div>
      ) : baseStoreBundles.length === 0 ? (
        <div className="bg-white rounded-2xl p-10 sm:p-14 border border-gray-200 text-center w-full my-6 shadow-xs space-y-4">
          <div className="w-16 h-16 rounded-2xl bg-emerald-50 text-[#0a9f35] border border-emerald-100 flex items-center justify-center mx-auto">
            <Package className="w-8 h-8" />
          </div>
          <div>
            <h3 className="text-lg sm:text-xl font-black text-gray-900 tracking-tight">
              {currentStore ? `No Offers Listed in ${currentStore.name}` : 'No Offers Available in System'}
            </h3>
            <p className="text-xs sm:text-sm text-gray-500 mt-1 max-w-md mx-auto leading-relaxed">
              {currentStore
                ? 'This store is currently blank with zero active packages. The store owner can click "Add Product" above to populate offers.'
                : 'The store is currently blank with zero active packages. Offers are managed strictly inside the Centralized Admin Dashboard.'}
            </p>
          </div>
          {canAdmin && onOpenAdmin && !currentStore && (
            <button
              onClick={onOpenAdmin}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-bold transition-all shadow-xs cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Open Admin Hub to Add Products</span>
            </button>
          )}
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-white rounded-2xl p-8 text-center border border-gray-200 w-full">
          <p className="text-gray-700 font-bold text-sm">No packages match the selected offer category or search query.</p>
          <button
            onClick={() => {
              setSelectedOfferCategory('all');
              setSearchQuery('');
            }}
            className="mt-3 px-4 py-1.5 bg-gray-900 text-white rounded-xl text-xs font-bold hover:bg-black cursor-pointer"
          >
            Reset Filters
          </button>
        </div>
      ) : (
        /* Offer Cards Grid: Stable white cards with visible Offer Category badges */
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
          {filtered.map((bundle) => {
            const catMeta = getCardCategoryMeta(bundle);
            const ratingStats = getBundleRatingSummary(bundle.id);
            const availability = checkProductAvailability(bundle);

            return (
              <div
                key={bundle.id}
                className={`relative bg-white border rounded-2xl p-3.5 sm:p-4 flex flex-col justify-between shadow-2xs hover:shadow-md select-none transition-all duration-200 group ${
                  availability.isAvailable
                    ? `border-gray-200 ${storeTheme.cardHoverBorder}`
                    : 'border-red-200/80 bg-gray-50/50 opacity-90'
                }`}
              >
                {/* Top Info */}
                <div>
                  {/* Row 1: Category Badge (Left) & Rating / Reviews (Right) */}
                  <div className="flex items-center justify-between gap-1.5 mb-2.5">
                    <span
                      className={`text-[10px] font-black tracking-wide px-2.5 py-0.5 rounded-lg border ${catMeta.badgeBg} ${catMeta.badgeText} ${catMeta.badgeBorder} shadow-2xs`}
                    >
                      {catMeta.label}
                    </span>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedReviewBundle(bundle);
                      }}
                      className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-700 bg-amber-50 hover:bg-amber-100 px-2 py-0.5 rounded-lg border border-amber-200 transition-colors cursor-pointer"
                      title="View reviews & ratings"
                    >
                      <Star className="w-2.5 h-2.5 fill-amber-400 text-amber-400 shrink-0" />
                      <span>{ratingStats.averageRating.toFixed(1)}</span>
                      <span className="text-gray-400 font-normal">({ratingStats.totalReviews})</span>
                    </button>
                  </div>

                  {/* Product Title with fixed min-height for uniform grid card layout */}
                  <h3
                    className="text-sm sm:text-base font-black text-gray-900 tracking-tight leading-snug line-clamp-2 min-h-[2.5rem] flex items-center"
                    title={bundle.name}
                  >
                    {bundle.name}
                  </h3>

                  {/* Row 3: Validity Badge & Optional Tag */}
                  <div className="flex flex-wrap items-center gap-1.5 mt-1.5 mb-2">
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-gray-600 bg-gray-100 px-2 py-0.5 rounded-md">
                      <Clock className="w-2.5 h-2.5 text-gray-400 shrink-0" />
                      <span>{bundle.validity}</span>
                    </span>

                    {bundle.tag && bundle.tag.toLowerCase() !== catMeta.label.toLowerCase() && (
                      <span className="text-[10px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-100 line-clamp-1 max-w-[120px]">
                        {bundle.tag}
                      </span>
                    )}
                  </div>

                  {/* Availability Status Row */}
                  {!availability.isAvailable && (
                    <div className="mb-2">
                      <span
                        className="inline-flex items-center gap-1 text-[10px] font-black px-2 py-0.5 rounded-md bg-red-100 text-red-800 border border-red-200"
                        title={availability.reason || availability.statusLabel}
                      >
                        <Clock className="w-2.5 h-2.5 shrink-0 text-red-600" />
                        <span>{availability.statusLabel}</span>
                      </span>
                    </div>
                  )}
                  {/* Owner/Admin-only Commission Metadata (hidden from public shoppers) */}
                  {canSeeOwnerCommission && bundle.storeId && bundle.storeId !== 'main' && (
                    <div className="mb-2 text-[11px] font-medium text-slate-600 tabular-nums">
                      <span>Comm: KSh {Number(bundle.commission ?? 0).toLocaleString()}</span>
                      <span aria-hidden="true" className="mx-1 text-slate-300">·</span>
                      <span className={storeCommissionSharePercent >= 100 ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                        Earns KSh {(Math.round(((Number(bundle.commission ?? 0) * storeCommissionSharePercent) / 100) * 100) / 100).toLocaleString()} ({storeCommissionSharePercent}%)
                      </span>
                    </div>
                  )}
                </div>

                {/* Bottom: Price & Action Buttons */}
                <div className="mt-2 pt-2.5 border-t border-gray-100">
                  {/* Price Row */}
                  <div className="flex items-baseline justify-between gap-1 mb-2">
                    <div className="text-base sm:text-lg font-black text-gray-900 tracking-tight">
                      KSh {bundle.price.toLocaleString()}
                    </div>
                    <span className="text-[10px] font-bold text-emerald-600 bg-emerald-50 px-1.5 py-0.2 rounded">
                      Instant M-Pesa
                    </span>
                  </div>

                  {/* Actions Row: Buy Now (Till) + Gift a Friend (Paybill) Side-by-Side */}
                  {availability.isAvailable ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectBundle(bundle, 'self')}
                        style={{ backgroundColor: storeTheme.buttonHex, color: storeTheme.buttonTextHex }}
                        className="flex-1 py-2 px-3 rounded-xl font-black text-xs flex items-center justify-center gap-1.5 transition-all shadow-xs cursor-pointer hover:brightness-110"
                        title="Buy Now via M-Pesa Till Number"
                      >
                        <ShoppingCart className="w-3.5 h-3.5" />
                        <span>Buy Now</span>
                      </button>

                      <button
                        type="button"
                        disabled={Boolean(storeCapabilities && !storeCapabilities.allowsOtherPurchase)}
                        onClick={() => {
                          if (storeCapabilities && !storeCapabilities.allowsOtherPurchase) return;
                          onSelectBundle(bundle, 'other');
                        }}
                        className={`p-2 sm:px-2.5 py-2 rounded-xl font-bold text-xs flex items-center justify-center gap-1 border transition-all ${
                          storeCapabilities && !storeCapabilities.allowsOtherPurchase
                            ? 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed opacity-70'
                            : `bg-gray-50 text-gray-700 border-gray-200 ${storeTheme.secondaryHoverBorder} ${storeTheme.secondaryHoverText} cursor-pointer`
                        }`}
                        title={
                          storeCapabilities && !storeCapabilities.allowsOtherPurchase
                            ? 'This store uses Till-only credentials (Buy for Self only)'
                            : "Gift a Friend via M-Pesa Paybill (Friend's number as Account No.)"
                        }
                      >
                        <Gift
                          className="w-3.5 h-3.5"
                          style={{
                            color:
                              storeCapabilities && !storeCapabilities.allowsOtherPurchase
                                ? '#9ca3af'
                                : storeTheme.primaryColor,
                          }}
                        />
                        <span className="hidden sm:inline">
                          {storeCapabilities && !storeCapabilities.allowsOtherPurchase
                            ? 'Self Only'
                            : 'Gift a Friend'}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled
                      title={availability.reason || 'This product is currently unavailable.'}
                      className="w-full py-2 px-3 rounded-xl font-black text-xs flex items-center justify-center gap-1.5 bg-red-100 text-red-700 cursor-not-allowed opacity-90 border border-red-200"
                    >
                      <Clock className="w-3.5 h-3.5 text-red-600" />
                      <span className="truncate">{availability.statusLabel}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Bundle Reviews & Rating Modal */}
      {selectedReviewBundle && (
        <BundleReviewsModal
          bundle={selectedReviewBundle}
          isOpen={!!selectedReviewBundle}
          onClose={() => setSelectedReviewBundle(null)}
        />
      )}
    </section>
  );
};
