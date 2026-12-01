import React, { useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import {
  User,
  LogOut,
  Sliders,
  CheckCircle2,
  Clock,
  Menu,
  X,
  PhoneCall,
  Mail,
  Store as StoreIcon,
  Smartphone,
} from 'lucide-react';
import { maskPhoneNumber } from '../lib/maskUtils';
import { sanitizeSafeCatalogOrImageUrl } from '../lib/securityUtils';

interface NavbarProps {
  onOpenAuth: () => void;
  onOpenCreateStore?: () => void;
  onOpenAdmin: () => void;
  onOpenMemberDashboard: () => void;
  onOpenAirtime?: () => void;
  isAirtimeActive?: boolean;
  isAdminActive?: boolean;
}

export const Navbar: React.FC<NavbarProps> = ({
  onOpenAuth,
  onOpenCreateStore,
  onOpenAdmin,
  onOpenMemberDashboard,
  onOpenAirtime,
  isAirtimeActive = false,
  isAdminActive = false,
}) => {
  const { user, userProfile, isAdmin, isApproved, isPending, logout } = useAuth();
  const { siteSettings, stores, currentStore, setActiveStoreSlug } = useData();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const isSuper = isSuperAdminIdentity(user);
  const isStoreOwner = !isSuper && (userProfile?.role === 'store_owner' || userProfile?.accountIntent === 'store_owner');
  const cleanEmail = (userProfile?.email || user?.email)?.trim().toLowerCase();
  const myStore = !isSuper
    ? stores.find(
        (s) =>
          (user && s.ownerUid === user.uid) ||
          (cleanEmail && s.ownerEmail && s.ownerEmail.toLowerCase() === cleanEmail) ||
          (cleanEmail && s.contactEmail && s.contactEmail.toLowerCase() === cleanEmail)
      )
    : undefined;

  return (
    <header className="sticky top-0 z-40 bg-white border-b border-gray-200 shadow-2xs">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
        {/* Brand Logo */}
        <div
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          className="flex items-center gap-3 group cursor-pointer select-none"
          title={siteSettings.title || 'Bingwa Data Solutions'}
        >
          {!currentStore && sanitizeSafeCatalogOrImageUrl(siteSettings.storeLogoUrl) ? (
            <img
              src={sanitizeSafeCatalogOrImageUrl(siteSettings.storeLogoUrl)}
              alt={siteSettings.title || 'Main Store Logo'}
              className="h-9 w-9 rounded-xl object-cover border border-emerald-200 bg-white shadow-xs shrink-0"
            />
          ) : (
            <div className="h-9 w-9 rounded-xl bg-[#0a9f35] flex items-center justify-center text-white font-black text-lg shadow-xs shrink-0">
              <span>{(siteSettings.title || 'B').trim().charAt(0).toUpperCase() || 'B'}</span>
            </div>
          )}
          <div className="flex flex-col">
            <span className="text-lg sm:text-xl font-black tracking-tight text-gray-900 leading-none">
              {!siteSettings.title || siteSettings.title === 'Bingwa Data Solutions' ? (
                <>
                  Bingwa <span className="text-[#0a9f35]">Data</span> Solutions
                </>
              ) : (
                siteSettings.title
              )}
            </span>
            <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest mt-0.5 truncate max-w-[200px] sm:max-w-[280px]">
              {siteSettings.badge || 'Telecom Packages Kenya'}
            </span>
          </div>
        </div>

        {/* Right Actions */}
        <div className="flex items-center gap-2 sm:gap-3">
          {onOpenAirtime && (
            <button
              type="button"
              onClick={onOpenAirtime}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-extrabold transition-all shadow-xs cursor-pointer ${
                isAirtimeActive
                  ? 'bg-gray-900 text-white'
                  : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-900 border border-emerald-200'
              }`}
              title="Buy Instant Airtime (Safaricom, Airtel, Telkom, Equitel, JTL)"
            >
              <Smartphone className="w-4 h-4 text-[#0a9f35]" />
              <span>Buy Airtime</span>
            </button>
          )}

          {!user ? (
            <button
              onClick={onOpenAuth}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs sm:text-sm font-extrabold bg-[#0a9f35] hover:bg-[#087e2a] text-white transition-all shadow-xs cursor-pointer"
            >
              <User className="w-4 h-4" />
              <span>Create Store / Login</span>
            </button>
          ) : isPending ? (
            <div className="flex items-center gap-2">
              <button
                onClick={onOpenMemberDashboard}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 transition-all cursor-pointer"
              >
                <Clock className="w-3.5 h-3.5 text-amber-600 animate-spin" />
                <span>Pending Approval</span>
              </button>
              <button
                onClick={logout}
                className="p-2 text-gray-400 hover:text-gray-600 rounded-lg hover:bg-gray-100 cursor-pointer"
                title="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {/* Super Admin Hub Button (Only for Super Admins, NOT store owners) */}
              {isAdmin && !isStoreOwner && (
                <button
                  onClick={onOpenAdmin}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer shadow-xs ${
                    isAdminActive
                      ? 'bg-[#0a9f35] text-white ring-2 ring-emerald-200'
                      : 'bg-gray-900 hover:bg-black text-white'
                  }`}
                  title={isAdminActive ? 'Viewing Centralized Admin Hub Page' : 'Open Centralized Admin Hub Page'}
                >
                  <Sliders className={`w-4 h-4 ${isAdminActive ? 'text-white' : 'text-emerald-400'}`} />
                  <span>Admin Hub</span>
                </button>
              )}

              {/* Store Owner Quick Direct Store Button or Create Store Action */}
              {myStore ? (
                <button
                  onClick={() => {
                    setActiveStoreSlug(myStore.slug);
                    const url = new URL(window.location.href);
                    url.searchParams.set('store', myStore.slug);
                    window.history.pushState({}, '', url.toString());
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-[#0a9f35] hover:bg-[#087e2a] text-white transition-all cursor-pointer shadow-xs"
                  title="Open My Store"
                >
                  <StoreIcon className="w-4 h-4" />
                  <span>My Store</span>
                </button>
              ) : (
                !isAdmin &&
                onOpenCreateStore && (
                  <button
                    onClick={onOpenCreateStore}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-[#0a9f35] hover:bg-[#087e2a] text-white transition-all cursor-pointer shadow-xs"
                    title="Create Your Store"
                  >
                    <StoreIcon className="w-4 h-4" />
                    <span>Create Store</span>
                  </button>
                )
              )}

              <button
                onClick={onOpenMemberDashboard}
                className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-emerald-50 text-emerald-900 border border-emerald-200 hover:bg-emerald-100 transition-all cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4 text-[#0a9f35]" />
                <span className="max-w-[120px] sm:max-w-[150px] truncate">
                  {userProfile?.displayName || (userProfile?.email || user.email)?.split('@')[0]}
                </span>
                {userProfile?.referralCode && (
                  <span className="hidden md:inline-block bg-[#0a9f35] text-white text-[10px] px-1.5 py-0.5 rounded font-mono font-bold">
                    {userProfile.referralCode}
                  </span>
                )}
              </button>

              <button
                onClick={logout}
                className="p-2 text-gray-500 hover:text-red-600 rounded-lg hover:bg-gray-100 transition-colors cursor-pointer"
                title="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* Mobile Menu Toggle for Support info */}
          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="sm:hidden p-2 text-gray-600 hover:text-black rounded-lg hover:bg-gray-100 cursor-pointer"
            aria-label="Toggle Navigation Menu"
          >
            {mobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6 text-gray-900" />}
          </button>
        </div>
      </div>

      {/* Mobile Drawer (Contact & Quick Links) */}
      {mobileMenuOpen && (
        <div className="sm:hidden border-t border-gray-200 bg-white px-4 py-4 space-y-3 animate-in fade-in">
          {onOpenAirtime && (
            <button
              type="button"
              onClick={() => {
                onOpenAirtime();
                setMobileMenuOpen(false);
              }}
              className="w-full py-2.5 px-3 text-left rounded-xl text-xs font-extrabold flex items-center gap-2 bg-emerald-50 text-emerald-900 border border-emerald-200 cursor-pointer"
            >
              <Smartphone className="w-4 h-4 text-[#0a9f35]" />
              <span>Buy Airtime (Safaricom, Airtel, Telkom, Equitel, JTL)</span>
            </button>
          )}

          {!user ? (
            <button
              onClick={() => {
                onOpenAuth();
                setMobileMenuOpen(false);
              }}
              className="w-full py-2.5 px-3 text-center rounded-xl text-xs font-extrabold bg-[#0a9f35] text-white cursor-pointer shadow-xs"
            >
              Create Store / Login
            </button>
          ) : (
            <div className="space-y-2">
              {isAdmin && !isStoreOwner && (
                <button
                  onClick={() => {
                    onOpenAdmin();
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full py-2.5 px-3 text-left rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer ${
                    isAdminActive ? 'bg-[#0a9f35] text-white' : 'bg-gray-900 text-white'
                  }`}
                >
                  <Sliders className={`w-4 h-4 ${isAdminActive ? 'text-white' : 'text-emerald-400'}`} />
                  <span>Centralized Admin Hub</span>
                </button>
              )}
              <button
                onClick={() => {
                  onOpenMemberDashboard();
                  setMobileMenuOpen(false);
                }}
                className="w-full py-2.5 px-3 text-left rounded-xl text-xs font-bold flex items-center gap-2 bg-emerald-50 text-emerald-900 cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4 text-[#0a9f35]" />
                <span>My Store & Account</span>
              </button>
              <button
                onClick={() => {
                  logout();
                  setMobileMenuOpen(false);
                }}
                className="w-full py-2 px-3 text-left rounded-xl text-xs font-bold text-red-600 hover:bg-red-50 flex items-center gap-2 cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
                <span>Sign Out</span>
              </button>
            </div>
          )}

          <div className="pt-3 border-t border-gray-100 space-y-1.5 text-xs text-gray-600">
            <div className="flex items-center gap-2">
              <PhoneCall className="w-3.5 h-3.5 text-[#0a9f35]" />
              <span>Support Phone: <strong>{maskPhoneNumber(siteSettings.supportPhone || '0114429864')}</strong></span>
            </div>
            <div className="flex items-center gap-2">
              <Mail className="w-3.5 h-3.5 text-[#0a9f35]" />
              <span>Email: <strong>{siteSettings.supportEmail || 'bingwadatasolutions@gmail.com'}</strong></span>
            </div>
          </div>
        </div>
      )}
    </header>
  );
};
