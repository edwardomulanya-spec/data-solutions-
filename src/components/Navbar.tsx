import React, { useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { useNotification, CARD_THEME_STYLES } from '../context/NotificationContext';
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
  Bell,
  BellRing,
  CheckCheck,
  RefreshCw,
  AlertTriangle,
  AlertCircle,
  Info,
  Trash2,
} from 'lucide-react';
import { sanitizeSafeCatalogOrImageUrl } from '../lib/securityUtils';
import type { NotificationCardTheme } from '../types';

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
  const { user, userProfile, isAdmin, isPending, logout } = useAuth();
  const { siteSettings, stores, currentStore, setActiveStoreSlug } = useData();
  const {
    inboxNotifications,
    unreadCount,
    inboxLoading,
    pushPermission,
    refreshInbox,
    markNotificationRead,
    markAllRead,
    deleteNotification,
    clearInboxNotifications,
    enablePushNotifications,
  } = useNotification();

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [notifDrawerOpen, setNotifDrawerOpen] = useState(false);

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

  const openNotificationsCenter = () => {
    setNotifDrawerOpen(true);
    refreshInbox();
  };

  return (
    <>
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

            {user && (
              <button
                type="button"
                onClick={openNotificationsCenter}
                className="relative p-2.5 rounded-xl bg-gray-50 hover:bg-emerald-50 border border-gray-200 hover:border-emerald-200 text-gray-700 hover:text-emerald-800 transition-all cursor-pointer"
                title="Notifications & Email Push Alerts"
                aria-label="Open Notification Center"
              >
                {unreadCount > 0 ? (
                  <BellRing className="w-4 h-4 text-emerald-600 animate-pulse" />
                ) : (
                  <Bell className="w-4 h-4" />
                )}
                {unreadCount > 0 && (
                  <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-black flex items-center justify-center shadow-sm">
                    {unreadCount > 9 ? '9+' : unreadCount}
                  </span>
                )}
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

            {user && (
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  openNotificationsCenter();
                }}
                className="w-full py-2.5 px-3 text-left rounded-xl text-xs font-extrabold flex items-center justify-between bg-slate-900 text-white cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <BellRing className="w-4 h-4 text-emerald-400" />
                  <span>Notification Center</span>
                </span>
                {unreadCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-black">
                    {unreadCount} unread
                  </span>
                )}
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
              <a
                href={`tel:${currentStore?.contactPhone || siteSettings.supportPhone || '0114429864'}`}
                className="flex items-center gap-2 hover:text-[#0a9f35]"
              >
                <PhoneCall className="w-3.5 h-3.5 text-[#0a9f35]" />
                <span>Support Phone: <strong>{currentStore?.contactPhone || siteSettings.supportPhone || '0114429864'}</strong></span>
              </a>
              <a
                href={`mailto:${currentStore?.contactEmail || siteSettings.supportEmail || 'bingwadatasolutions@gmail.com'}`}
                className="flex items-center gap-2 hover:text-[#0a9f35]"
              >
                <Mail className="w-3.5 h-3.5 text-[#0a9f35]" />
                <span>Email: <strong>{currentStore?.contactEmail || siteSettings.supportEmail || 'bingwadatasolutions@gmail.com'}</strong></span>
              </a>
            </div>
          </div>
        )}
      </header>

      {/* Rich Notification Cards Modal */}
      {notifDrawerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-2xs animate-in fade-in">
          <div className="bg-slate-950 text-white rounded-3xl max-w-2xl w-full shadow-2xl border border-slate-800 overflow-hidden flex flex-col max-h-[90vh]">
            <div className="p-5 border-b border-slate-800 bg-gradient-to-r from-slate-900 via-[#0d281f] to-slate-900 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-400/35 flex items-center justify-center text-emerald-300">
                  <BellRing className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base sm:text-lg font-black tracking-tight text-white">
                    Notification &amp; Email Alerts
                  </h3>
                  <p className="text-[11px] text-slate-300">
                    All emails mirrored officially via <span className="text-emerald-300 font-semibold">bingwadatasolutions@gmail.com</span>
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {pushPermission !== 'granted' && pushPermission !== 'unsupported' && (
                  <button
                    type="button"
                    onClick={enablePushNotifications}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-black text-[11px] cursor-pointer"
                  >
                    <Bell className="w-3.5 h-3.5" />
                    <span>Enable Push Alerts</span>
                  </button>
                )}
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllRead}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-[11px] cursor-pointer"
                  >
                    <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Mark all read</span>
                  </button>
                )}
                {inboxNotifications.length > 0 && (
                  <button
                    type="button"
                    onClick={clearInboxNotifications}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-rose-200 font-bold text-[11px] cursor-pointer"
                    title="Delete all notifications"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear all</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={refreshInbox}
                  disabled={inboxLoading}
                  className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 cursor-pointer"
                  title="Refresh Notifications"
                >
                  <RefreshCw className={`w-4 h-4 ${inboxLoading ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setNotifDrawerOpen(false)}
                  className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-3.5 bg-slate-950">
              {inboxLoading && inboxNotifications.length === 0 ? (
                <div className="py-12 text-center text-slate-400 text-xs font-bold">
                  Loading notification cards...
                </div>
              ) : inboxNotifications.length === 0 ? (
                <div className="py-12 text-center space-y-2 border border-dashed border-slate-800 rounded-2xl bg-slate-900/40">
                  <Bell className="w-8 h-8 text-slate-600 mx-auto" />
                  <p className="text-sm font-extrabold text-slate-300">No notifications yet</p>
                  <p className="text-xs text-slate-500 max-w-sm mx-auto">
                    Store activations, 2-day subscription expiry reminders, sales payouts, wallet credits, and OTP notices will appear here as rich cards.
                  </p>
                </div>
              ) : (
                inboxNotifications.map((item) => {
                  const themeKey: NotificationCardTheme =
                    item.cardTheme ||
                    (item.type === 'error'
                      ? 'crimson'
                      : item.type === 'warning'
                      ? 'amber'
                      : item.type === 'info'
                      ? 'indigo'
                      : 'emerald');
                  const cardStyle = CARD_THEME_STYLES[themeKey] || CARD_THEME_STYLES.emerald;
                  const CardIcon =
                    item.type === 'error'
                      ? AlertCircle
                      : item.type === 'warning'
                      ? AlertTriangle
                      : item.type === 'info'
                      ? Info
                      : CheckCircle2;

                  return (
                    <div
                      key={item.id}
                      onClick={() => {
                        if (!item.isRead) markNotificationRead(item.id);
                      }}
                      className={`relative rounded-2xl border p-4 overflow-hidden transition-all cursor-pointer ${cardStyle.bgGradient} ${cardStyle.border} ${
                        !item.isRead ? 'ring-1 ring-white/25 shadow-lg' : 'opacity-85'
                      }`}
                    >
                      {/* Decorative card background orbs + mesh */}
                      <div className={`pointer-events-none absolute -top-10 -right-10 w-36 h-36 rounded-full blur-2xl ${cardStyle.orbPrimary}`} />
                      <div className={`pointer-events-none absolute -bottom-12 -left-10 w-32 h-32 rounded-full blur-2xl ${cardStyle.orbSecondary}`} />
                      <svg
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 w-full h-full opacity-[0.06]"
                        xmlns="http://www.w3.org/2000/svg"
                      >
                        <defs>
                          <pattern id={`inbox-grid-${item.id}`} width="24" height="24" patternUnits="userSpaceOnUse">
                            <path d="M 24 0 L 0 0 0 24" fill="none" stroke="white" strokeWidth="0.7" />
                          </pattern>
                        </defs>
                        <rect width="100%" height="100%" fill={`url(#inbox-grid-${item.id})`} />
                      </svg>

                      <div className="relative flex items-start gap-3">
                        <div className={`w-10 h-10 rounded-xl border flex items-center justify-center shrink-0 ${cardStyle.iconBg}`}>
                          <CardIcon className={`w-5 h-5 ${cardStyle.iconText}`} />
                        </div>

                        <div className="flex-1 min-w-0 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span
                                className={`inline-block text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md border ${cardStyle.badgeBg} ${cardStyle.badgeText}`}
                              >
                                {item.badge || item.category.replace(/_/g, ' ').toUpperCase()}
                              </span>
                              {!item.isRead && (
                                <span className="inline-block w-2 h-2 rounded-full bg-emerald-400" title="Unread" />
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] text-white/60 font-medium">
                                {item.createdAt ? new Date(item.createdAt).toLocaleString('en-KE') : ''}
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  deleteNotification(item.id);
                                }}
                                className="p-1.5 rounded-lg bg-black/30 hover:bg-rose-500/30 border border-white/10 hover:border-rose-400/40 text-white/65 hover:text-rose-200 transition-colors cursor-pointer"
                                title="Delete notification"
                                aria-label="Delete notification"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          <h4 className={`text-sm font-black leading-snug ${cardStyle.titleText}`}>
                            {item.title}
                          </h4>
                          <p className={`text-xs leading-relaxed ${cardStyle.bodyText}`}>{item.message}</p>

                          {Array.isArray(item.details) && item.details.length > 0 && (
                            <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-1.5 bg-black/25 border border-white/10 rounded-xl p-2.5 text-[11px]">
                              {item.details.map((d, idx) => (
                                <div key={idx} className="flex items-center justify-between gap-2">
                                  <span className="text-white/60 font-semibold">{d.label}:</span>
                                  <span className="text-white font-bold truncate">{d.value}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          <div className="pt-1 flex items-center justify-between text-[10px] text-white/65">
                            <span>
                              {item.emailSent
                                ? '✓ Email copy delivered via bingwadatasolutions@gmail.com'
                                : 'In-app push notification card'}
                            </span>
                            {!item.isRead && (
                              <span className="font-bold text-emerald-300">Tap to mark read</span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};

