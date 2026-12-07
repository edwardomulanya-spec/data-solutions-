import React, { useEffect, useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { emitTopNotification } from '../context/NotificationContext';
import {
  X,
  Clock,
  ShoppingBag,
  Sliders,
  AlertCircle,
  Mail,
  UserCog,
  Store as StoreIcon,
  FileText,
  BarChart3,
  Settings,
  KeyRound,
} from 'lucide-react';
import { normalizeEmail } from '../lib/identityUtils';
import {
  apiGetMyPayments,
  apiGetMyWallet,
  apiResendAccountDetailsEmail,
  apiSendDailySalesReport,
} from '../lib/backendApi';
import {
  generateAccountDetailsPdfWithQr,
  generatePaymentReceiptPdfWithQr,
  generateQrCodeDataUrl,
  generateStoreDetailsPdfWithQr,
  generateStoreLicensePdfWithQr,
  getStoreLicenseData,
} from '../lib/pdfGenerator';
import { UnifiedAccountSettingsPanel } from './UnifiedAccountSettingsPanel';
import { StoreCredentialsSettingsPage } from './StoreCredentialsSettingsPage';

interface MemberDashboardProps {
  isOpen: boolean;
  initialTab?: 'overview' | 'orders' | 'account';
  initialSettingsSubTab?: 'general' | 'credentials';
  onClose: () => void;
  onOpenAdmin: () => void;
  onOpenCreateStore?: () => void;
  onShowToast: (msg: string) => void;
}

export const MemberDashboard: React.FC<MemberDashboardProps> = ({
  isOpen,
  initialTab = 'overview',
  initialSettingsSubTab = 'general',
  onClose,
  onOpenAdmin,
  onOpenCreateStore,
  onShowToast,
}) => {
  const { user, userProfile, isPending, isApproved, isRejected, isSuspended, logout } = useAuth();
  const { orders, stores } = useData();

  const [activeTab, setActiveTab] = useState<'overview' | 'orders' | 'account'>(initialTab);
  const [settingsSubTab, setSettingsSubTab] = useState<'general' | 'credentials'>(initialSettingsSubTab);
  const [myPayments, setMyPayments] = useState<Array<Record<string, any>>>([]);
  const [loadingPayments, setLoadingPayments] = useState(false);
  const [resendingAccountDocs, setResendingAccountDocs] = useState(false);
  const [sendingDailyReport, setSendingDailyReport] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setSettingsSubTab(initialSettingsSubTab || 'general');
    }
  }, [isOpen, initialTab, initialSettingsSubTab]);

  useEffect(() => {
    if (isOpen && user) {
      setLoadingPayments(true);
      apiGetMyPayments()
        .then((rows) => setMyPayments(rows))
        .catch(() => setMyPayments([]))
        .finally(() => setLoadingPayments(false));
    }
  }, [isOpen, user?.uid]);

  if (!isOpen || !user) return null;

  const activeEmail = userProfile?.email || user.email || '';
  const activePhone = userProfile?.phone || '';

  const myOwnedStore = stores.find(
    (s) =>
      s.ownerUid === user.uid ||
      (activeEmail && normalizeEmail(s.ownerEmail) === normalizeEmail(activeEmail))
  );

  const handleResendAccountDetailsAndPdfs = async () => {
    if (!user || resendingAccountDocs) return;
    setResendingAccountDocs(true);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://bingwadatasolutions.com';
      const walletRes = await apiGetMyWallet().catch(() => null);
      const w = walletRes?.wallet;
      const storeNum = myOwnedStore
        ? myOwnedStore.storeNumber || `STORE-${myOwnedStore.id.slice(0, 6).toUpperCase()}`
        : '';
      const directStoreUrl = myOwnedStore ? `${origin}/?store=${myOwnedStore.slug}` : `${origin}/`;
      const qrImg = await generateQrCodeDataUrl(directStoreUrl).catch(() => '');

      const accountPdf = await generateAccountDetailsPdfWithQr({
        uid: user.uid,
        fullName: userProfile?.displayName || user.displayName || activeEmail.split('@')[0],
        email: activeEmail,
        phone: activePhone || undefined,
        role: userProfile?.role || 'user',
        status: userProfile?.status || 'approved',
        accountIntent: userProfile?.accountIntent,
        totalOrders: orders.length,
        walletBalance: Number(w?.balance ?? 0),
        walletAvailable: Number(w?.availableBalance ?? w?.balance ?? 0),
        walletCredited: Number(w?.totalCredited ?? 0),
        walletWithdrawn: Number(w?.totalWithdrawn ?? 0),
        ownedStore: myOwnedStore
          ? {
              storeNumber: storeNum,
              storeName: myOwnedStore.name,
              storeUrl: directStoreUrl,
              planName: myOwnedStore.subscription?.planName || myOwnedStore.subscription?.plan || 'Store Plan',
              status: myOwnedStore.subscription?.status || (myOwnedStore.active ? 'active' : 'pending'),
              expiresAt: myOwnedStore.subscription?.expiresAt
                ? new Date(myOwnedStore.subscription.expiresAt).toLocaleDateString('en-KE')
                : 'Active',
            }
          : null,
        portalUrl: origin,
        qrCodeDataUrl: qrImg || undefined,
      });

      const attachments: Array<{ filename: string; dataUrl: string }> = [
        {
          filename: `Account_Details_${user.uid.slice(0, 6).toUpperCase()}.pdf`,
          dataUrl: accountPdf.output('datauristring'),
        },
      ];

      if (myOwnedStore) {
        const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(myOwnedStore.slug)}`;
        const licQr = await generateQrCodeDataUrl(licenseVerifyUrl).catch(() => qrImg);
        const sub = myOwnedStore.subscription || {};
        const actDate = sub.activatedAt ? new Date(sub.activatedAt).toLocaleDateString('en-KE') : new Date().toLocaleDateString('en-KE');
        const expDate = sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString('en-KE') : 'Active';

        const [detailsPdf, receiptPdf] = await Promise.all([
          generateStoreDetailsPdfWithQr({
            storeNumber: storeNum,
            storeName: myOwnedStore.name,
            ownerName: userProfile?.displayName || myOwnedStore.ownerEmail?.split('@')[0] || myOwnedStore.name,
            storeUrl: directStoreUrl,
            storeEmail: myOwnedStore.ownerEmail || activeEmail,
            contactPhone: myOwnedStore.contactPhone || activePhone || '',
            contactEmail: myOwnedStore.contactEmail || myOwnedStore.ownerEmail || activeEmail,
            activationDate: actDate,
            expiryDate: expDate,
            planName: sub.planName || sub.plan || 'Store Plan',
            qrCodeDataUrl: qrImg || undefined,
          }),
          generatePaymentReceiptPdfWithQr({
            receiptNo: sub.mpesaReceipt || storeNum,
            storeName: myOwnedStore.name,
            storeNumber: storeNum,
            ownerName: userProfile?.displayName || myOwnedStore.name,
            ownerEmail: myOwnedStore.ownerEmail || activeEmail,
            payerPhone: myOwnedStore.contactPhone || activePhone || '0700000000',
            planName: sub.planName || sub.plan || 'Store Plan',
            amount: Number(sub.monthlyFee ?? 0),
            paidAt: actDate,
            expiresAt: expDate,
            storeUrl: directStoreUrl,
            qrCodeDataUrl: qrImg || undefined,
          }),
        ]);
        const licenseData = getStoreLicenseData(myOwnedStore, origin, licQr || qrImg || undefined);
        const licensePdf = await generateStoreLicensePdfWithQr(licenseData);

        attachments.push(
          { filename: `${storeNum}_Store_Details.pdf`, dataUrl: detailsPdf.output('datauristring') },
          { filename: `${licenseData.licenseNumber}_Store_License.pdf`, dataUrl: licensePdf.output('datauristring') },
          { filename: `${storeNum}_Payment_Receipt.pdf`, dataUrl: receiptPdf.output('datauristring') }
        );
        if (qrImg) {
          attachments.push({ filename: `${storeNum}_QR_Code.png`, dataUrl: qrImg });
        }
      }

      const res = await apiResendAccountDetailsEmail({ attachments });
      emitTopNotification(res.message, res.emailSent ? 'success' : 'warning');
      onShowToast(res.message);
    } catch (err: any) {
      const msg = err?.message || 'Unable to resend account details and PDFs right now.';
      emitTopNotification(msg, 'error');
      onShowToast(msg);
    } finally {
      setResendingAccountDocs(false);
    }
  };

  const handleSendDailySalesReport = async () => {
    if (!user || sendingDailyReport) return;
    setSendingDailyReport(true);
    try {
      const res = await apiSendDailySalesReport();
      emitTopNotification(res.message, res.success ? 'success' : 'warning');
      onShowToast(res.message);
    } catch (err: any) {
      const msg = err?.message || 'Unable to send daily sales & commission report.';
      emitTopNotification(msg, 'error');
      onShowToast(msg);
    } finally {
      setSendingDailyReport(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in">
      <div className="relative w-full max-w-2xl bg-white rounded-3xl shadow-2xl border border-gray-100 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="bg-[#151a20] text-white p-5 sm:p-6 flex items-center justify-between border-b border-white/10">
          <div className="flex items-center gap-3.5">
            <div className="h-11 w-11 rounded-2xl bg-white/10 text-[#0a9f35] flex items-center justify-center text-lg font-black border border-white/10 shrink-0">
              {user.displayName?.[0]?.toUpperCase() || activeEmail[0]?.toUpperCase() || 'U'}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-lg sm:text-xl font-bold tracking-tight text-white leading-tight">
                  {userProfile?.displayName || user.displayName || activeEmail.split('@')[0]}
                </h3>
                {isApproved && (
                  <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-[#0a9f35] text-white">
                    {userProfile?.role || 'Member'}
                  </span>
                )}
                {isPending && (
                  <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-amber-500 text-white">
                    Pending Approval
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-400 mt-0.5 font-mono">{activeEmail}</p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {(user?.uid === 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2' || isSuperAdminIdentity(user) || userProfile?.role === 'super_admin') && (
              <button
                onClick={() => {
                  onClose();
                  onOpenAdmin();
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-[#0a9f35] text-white hover:bg-[#087e2a] transition-all cursor-pointer shadow-xs"
                title="Launch Centralized Admin Workspace"
              >
                <Sliders className="w-3.5 h-3.5" />
                <span>Admin Console</span>
              </button>
            )}
            <button
              onClick={onClose}
              className="p-1.5 text-gray-400 hover:text-white rounded-full hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Pending Approval Screen State */}
        {isPending ? (
          <div className="p-6 sm:p-8 space-y-6 overflow-y-auto">
            <div className="text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center mx-auto border border-amber-200 shadow-xs">
                <Clock className="w-7 h-7" />
              </div>

              <div className="max-w-md mx-auto">
                <h4 className="text-xl font-black text-gray-900">
                  Account Awaiting Admin Approval
                </h4>
                <p className="text-xs text-gray-600 mt-1.5 leading-relaxed">
                  Your account registration is queued for administrator review. You can manage your settings or verify a new email/phone below using OTP.
                </p>
              </div>
            </div>

            <UnifiedAccountSettingsPanel onShowToast={onShowToast} />

            <div className="pt-2 flex flex-col sm:flex-row justify-center gap-3 border-t border-gray-100">
              <button
                onClick={onClose}
                className="py-2.5 px-6 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold text-xs transition-colors cursor-pointer"
              >
                Continue as Guest Shopper
              </button>
              <button
                onClick={() => {
                  logout();
                  onClose();
                }}
                className="py-2.5 px-6 rounded-xl border border-gray-300 hover:bg-gray-50 text-gray-600 font-bold text-xs transition-colors cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </div>
        ) : isSuspended ? (
          <div className="p-8 text-center space-y-4">
            <div className="w-16 h-16 rounded-3xl bg-purple-100 text-purple-700 flex items-center justify-center mx-auto border border-purple-200">
              <AlertCircle className="w-8 h-8" />
            </div>
            <h4 className="text-xl font-bold text-gray-900">Account Temporarily Suspended</h4>
            <p className="text-sm text-gray-600 max-w-sm mx-auto">
              Your account access has been temporarily suspended by an administrator.
            </p>
            {userProfile?.suspensionReason && (
              <div className="bg-purple-50 border border-purple-200 rounded-xl p-3 text-xs text-purple-900 max-w-sm mx-auto">
                <strong>Reason:</strong> {userProfile.suspensionReason}
              </div>
            )}
            <button
              onClick={() => {
                logout();
                onClose();
              }}
              className="py-2.5 px-6 rounded-xl bg-gray-900 text-white font-bold text-xs hover:bg-black cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        ) : isRejected ? (
          <div className="p-8 text-center space-y-4">
            <div className="w-16 h-16 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto">
              <AlertCircle className="w-8 h-8" />
            </div>
            <h4 className="text-xl font-bold text-gray-900">Application Declined</h4>
            <p className="text-sm text-gray-600 max-w-sm mx-auto">
              This account registration was not approved. You can still purchase data bundles as a guest anytime.
            </p>
            {userProfile?.rejectionReason && (
              <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-xs text-red-800 max-w-sm mx-auto">
                <strong>Admin Feedback:</strong> {userProfile.rejectionReason}
              </div>
            )}
            <button
              onClick={() => {
                logout();
                onClose();
              }}
              className="py-2.5 px-6 rounded-xl bg-gray-900 text-white font-bold text-xs hover:bg-black cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        ) : (
          /* Approved Member Dashboard */
          <div className="flex-1 flex flex-col overflow-hidden">
            {/* Nav Tabs */}
            <div className="flex border-b border-gray-200 bg-gray-50 px-6 pt-3 overflow-x-auto">
              <button
                onClick={() => setActiveTab('overview')}
                className={`pb-3 px-3 text-xs font-extrabold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'overview'
                    ? 'border-b-2 border-[#0a9f35] text-[#0a9f35]'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                <UserCog className="w-4 h-4" />
                <span>Account Overview</span>
              </button>

              <button
                onClick={() => setActiveTab('orders')}
                className={`pb-3 px-3 text-xs font-extrabold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'orders'
                    ? 'border-b-2 border-[#0a9f35] text-[#0a9f35]'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                <ShoppingBag className="w-4 h-4" />
                <span>My Purchase History ({orders.length})</span>
              </button>

              <button
                onClick={() => setActiveTab('account')}
                className={`pb-3 px-3 text-xs font-extrabold flex items-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${
                  activeTab === 'account'
                    ? 'border-b-2 border-[#0a9f35] text-[#0a9f35]'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                <Settings className="w-4 h-4" />
                <span>Settings</span>
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-6">
              {activeTab === 'overview' && (
                <>
                  {!myOwnedStore && !isSuperAdminIdentity(user) && onOpenCreateStore && (
                    <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <h4 className="text-xs font-black text-blue-950 flex items-center gap-1.5">
                          <StoreIcon className="w-4 h-4 text-blue-600" />
                          <span>Launch Your Own Storefront</span>
                        </h4>
                        <p className="text-[11px] text-blue-800 mt-0.5">
                          You are signed in as <span className="font-mono font-bold">{activeEmail}</span>. Create your own branded telecom storefront anytime.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={onOpenCreateStore}
                        className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold cursor-pointer whitespace-nowrap shadow-xs"
                      >
                        <StoreIcon className="w-3.5 h-3.5" />
                        <span>Create Store</span>
                      </button>
                    </div>
                  )}

                  {/* Quick Account & Store Status Cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200">
                      <div className="text-xs text-gray-500 font-semibold">Total Orders</div>
                      <div className="text-2xl font-black text-gray-900 mt-1 tabular-nums">
                        {orders.length}
                      </div>
                      <div className="text-[10px] text-gray-400 mt-0.5">
                        {orders.filter((o) => o.status === 'completed').length} completed
                      </div>
                    </div>

                    <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200">
                      <div className="text-xs text-gray-500 font-semibold">Registered Phone</div>
                      <div className="text-sm font-black font-mono text-gray-900 mt-1.5 truncate">
                        {activePhone || 'Not configured'}
                      </div>
                      <button
                        type="button"
                        onClick={() => setActiveTab('account')}
                        className="text-[10px] font-bold text-[#0a9f35] hover:underline mt-1 cursor-pointer"
                      >
                        Update in Settings
                      </button>
                    </div>

                    <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200">
                      <div className="text-xs text-gray-500 font-semibold">Store Status</div>
                      <div className="text-sm font-black text-gray-900 mt-1.5 truncate">
                        {myOwnedStore ? myOwnedStore.name : isSuperAdminIdentity(user) ? 'Main Hub Admin' : 'Customer Account'}
                      </div>
                      <button
                        type="button"
                        onClick={() => setActiveTab('account')}
                        className="text-[10px] font-bold text-[#0a9f35] hover:underline mt-1 cursor-pointer"
                      >
                        Manage Settings &amp; Logo
                      </button>
                    </div>
                  </div>

                  {/* Email Resend & Daily Sales Report Center */}
                  <div className="bg-slate-900 text-white rounded-2xl p-4 sm:p-5 border border-slate-800 space-y-3">
                    <div>
                      <h4 className="text-sm font-black flex items-center gap-2 text-white">
                        <Mail className="w-4 h-4 text-emerald-400" />
                        <span>Official Account PDFs &amp; Daily Sales Email Reports</span>
                      </h4>
                      <p className="text-[11px] text-slate-300 mt-1">
                        Resend your full account statement{myOwnedStore ? ', store details, license certificate & receipt PDFs' : ' PDF'} anytime, or request today&rsquo;s sales and commission report sent straight to <span className="font-mono text-emerald-300">{activeEmail}</span>. Daily reports are also dispatched automatically every evening.
                      </p>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2.5">
                      <button
                        type="button"
                        onClick={handleResendAccountDetailsAndPdfs}
                        disabled={resendingAccountDocs}
                        className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-60"
                      >
                        <FileText className="w-4 h-4" />
                        <span>
                          {resendingAccountDocs ? 'Generating PDFs & Sending...' : 'Resend Account Details & PDFs'}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={handleSendDailySalesReport}
                        disabled={sendingDailyReport}
                        className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white text-xs font-extrabold cursor-pointer disabled:opacity-60"
                      >
                        <BarChart3 className="w-4 h-4 text-emerald-400" />
                        <span>
                          {sendingDailyReport ? 'Preparing Report...' : "Email Today's Sales & Commission"}
                        </span>
                      </button>
                    </div>
                  </div>
                </>
              )}

              {activeTab === 'orders' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="bg-gray-50 rounded-xl p-3 border border-gray-200">
                      <div className="text-[10px] font-bold uppercase text-gray-400">Total Orders</div>
                      <div className="text-xl font-black text-gray-900 mt-0.5 tabular-nums">{orders.length}</div>
                    </div>
                    <div className="bg-emerald-50/70 rounded-xl p-3 border border-emerald-200">
                      <div className="text-[10px] font-bold uppercase text-emerald-700">Successful</div>
                      <div className="text-xl font-black text-emerald-900 mt-0.5 tabular-nums">
                        {orders.filter((o) => o.status === 'completed').length}
                      </div>
                    </div>
                    <div className="bg-amber-50/70 rounded-xl p-3 border border-amber-200">
                      <div className="text-[10px] font-bold uppercase text-amber-700">Pending</div>
                      <div className="text-xl font-black text-amber-900 mt-0.5 tabular-nums">
                        {orders.filter((o) => o.status === 'pending' || o.status === 'processing').length}
                      </div>
                    </div>
                    <div className="bg-red-50/70 rounded-xl p-3 border border-red-200">
                      <div className="text-[10px] font-bold uppercase text-red-700">Failed / Cancelled</div>
                      <div className="text-xl font-black text-red-900 mt-0.5 tabular-nums">
                        {orders.filter((o) => o.status === 'failed' || o.status === 'cancelled' || o.status === 'insufficient_funds').length}
                      </div>
                    </div>
                  </div>

                  <div className="space-y-3">
                    {orders.length === 0 ? (
                      <div className="py-10 text-center text-gray-400 text-sm">
                        No purchase orders placed yet with this account.
                      </div>
                    ) : (
                      orders.map((ord) => (
                        <div
                          key={ord.id}
                          className="p-4 rounded-2xl border border-gray-200 bg-gray-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-extrabold text-sm text-gray-900">
                                {ord.bundleName}
                              </span>
                              <span className="font-semibold text-gray-500">
                                ({ord.network} • {ord.category})
                              </span>
                            </div>
                            <div className="text-gray-500 mt-0.5 font-mono">
                              To: {ord.recipientPhone} • M-Pesa: {ord.mpesaRef || 'Pending STK'}
                            </div>
                          </div>

                          <div className="flex sm:flex-col items-center sm:items-end justify-between sm:justify-center">
                            <span className="font-black text-sm text-gray-900 tabular-nums">
                              KSh {ord.amount.toLocaleString()}
                            </span>
                            <span
                              className={`text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-md mt-1 ${
                                ord.status === 'completed'
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : ord.status === 'processing'
                                  ? 'bg-blue-100 text-blue-800'
                                  : ord.status === 'failed'
                                  ? 'bg-red-100 text-red-800'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {ord.status}
                            </span>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="pt-3 border-t border-gray-200 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <h5 className="text-xs font-extrabold uppercase tracking-wider text-gray-500">
                        Payment Transactions ({myPayments.length})
                      </h5>
                      {loadingPayments && <span className="text-[11px] text-gray-400">Syncing...</span>}
                    </div>
                    {myPayments.length === 0 ? (
                      <div className="p-4 text-center rounded-xl border border-dashed border-gray-200 text-xs text-gray-400">
                        No M-Pesa payment transactions recorded on this account yet.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {myPayments.map((pay) => (
                          <div
                            key={pay.id}
                            className="p-3 rounded-xl border border-gray-200 bg-white flex items-center justify-between gap-3 text-xs"
                          >
                            <div>
                              <div className="font-mono font-bold text-gray-900">
                                {pay.mpesaCode || pay.accountReference || pay.id}
                              </div>
                              <div className="text-[11px] text-gray-500">
                                Order: {pay.orderId} • Method: {String(pay.paymentMethod || 'mpesa').toUpperCase()}
                              </div>
                            </div>
                            <div className="text-right">
                              <div className="font-black text-gray-900 tabular-nums">
                                KSh {Number(pay.amount || 0).toLocaleString()}
                              </div>
                              <span
                                className={`inline-block text-[10px] font-extrabold uppercase px-2 py-0.5 rounded mt-0.5 ${
                                  pay.status === 'SUCCESSFUL'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : pay.status === 'FAILED' || pay.status === 'CANCELLED'
                                    ? 'bg-red-100 text-red-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {pay.status || 'PENDING'}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {activeTab === 'account' && (
                <div className="space-y-5">
                  {/* Store-Owner-Only Settings Page Switcher (General Settings vs Credentials) */}
                  {myOwnedStore && myOwnedStore.id !== 'main' && (
                    <div className="flex flex-wrap items-center gap-2 bg-gray-100 p-1.5 rounded-2xl border border-gray-200">
                      <button
                        type="button"
                        onClick={() => setSettingsSubTab('general')}
                        className={`flex-1 min-w-[150px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs font-extrabold transition-all cursor-pointer ${
                          settingsSubTab === 'general'
                            ? 'bg-white text-gray-900 shadow-xs'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        <Settings className="w-3.5 h-3.5 text-[#0a9f35]" />
                        <span>Account &amp; Store Settings</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setSettingsSubTab('credentials')}
                        className={`flex-1 min-w-[150px] inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs font-extrabold transition-all cursor-pointer ${
                          settingsSubTab === 'credentials'
                            ? 'bg-white text-gray-900 shadow-xs'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        <KeyRound className="w-3.5 h-3.5 text-[#0a9f35]" />
                        <span>Credentials</span>
                      </button>
                    </div>
                  )}

                  {myOwnedStore && myOwnedStore.id !== 'main' && settingsSubTab === 'credentials' ? (
                    <StoreCredentialsSettingsPage onShowToast={onShowToast} />
                  ) : (
                    <>
                      <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                        <div>
                          <div className="font-black text-emerald-950 flex items-center gap-1.5">
                            <FileText className="w-4 h-4 text-emerald-700" />
                            <span>Email Copy of Account Details &amp; Official PDFs</span>
                          </div>
                          <p className="text-[11px] text-emerald-800 mt-0.5">
                            Deliver your Account Statement PDF{myOwnedStore ? ' + Store Certificate, License & Receipt PDFs' : ''} and daily sales summary to {activeEmail}.
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={handleResendAccountDetailsAndPdfs}
                            disabled={resendingAccountDocs}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold text-xs cursor-pointer disabled:opacity-60"
                          >
                            <Mail className="w-3.5 h-3.5" />
                            <span>{resendingAccountDocs ? 'Sending...' : 'Resend Details & PDFs'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={handleSendDailySalesReport}
                            disabled={sendingDailyReport}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-black text-white font-extrabold text-xs cursor-pointer disabled:opacity-60"
                          >
                            <BarChart3 className="w-3.5 h-3.5 text-emerald-400" />
                            <span>{sendingDailyReport ? 'Sending...' : 'Daily Sales Report'}</span>
                          </button>
                        </div>
                      </div>

                      <UnifiedAccountSettingsPanel onShowToast={onShowToast} />
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
