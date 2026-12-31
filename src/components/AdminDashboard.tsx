import React, { useState, useEffect } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import {
  Bundle,
  BundleCategory,
  ExternalSyncConfig,
  NetworkKey,
  OrderStatus,
  PermissionMap,
  Review,
  RoleDefinition,
  SiteSettings,
  UserProfile,
  Store,
  Order,
  OFFER_CATEGORIES,
  OfferCategory,
  SubscriptionPlanItem,
  InstalipaConfigSummary,
  InstalipaDefaults,
  StoreWallet,
  WalletTransaction,
} from '../types';
import {
  DEFAULT_CHECKOUT_GUIDE,
  DEFAULT_TERMS_AND_CONDITIONS,
} from '../lib/initialData';
import { checkProductAvailability } from '../lib/productAvailability';
import { maskPhoneNumber } from '../lib/maskUtils';
import { sanitizeSafeCatalogOrImageUrl } from '../lib/securityUtils';
import {
  apiGetHealthDetails,
  getBackendAuthHeaders,
  apiGetInstalipaDefaults,
  apiGetInstalipaConfig,
  apiSaveInstalipaConfig,
  apiRetryPendingAirtime,
  apiDispatchAirtime,
  apiAdminGetPayments,
  apiAdminReconcilePayment,
  apiAdminGetPaybillMonitor,
  apiAdminPollPaybillNow,
  apiAdminRegisterC2BUrls,
  PaybillMonitorSnapshot,
  apiAdminGetActivities,
  apiAdminGetWallets,
  apiAdminCreditStoreWallet,
  apiAdminProcessWalletWithdrawal,
  apiAdminSetOfferCommission,
  apiAdminSyncFirebaseUsers,
  apiAdminBroadcastEmail,
  AdminBroadcastColor,
  apiSendStoreDocumentsEmail,
  apiResendAccountDetailsEmail,
  apiSendDailySalesReport,
  resolveApiUrl,
} from '../lib/backendApi';
import {
  generatePaymentReceiptPdf,
  generateStoreDetailsPdf,
  generatePaymentReceiptPdfWithQr,
  generateStoreDetailsPdfWithQr,
  generateStoreLicensePdfWithQr,
  generateAccountDetailsPdfWithQr,
  generateQrCodeDataUrl,
  generateSalesReportPdf,
  getMainStoreDetailsData,
  getMainStoreLicenseData,
  getStoreLicenseData,
  PaymentReceiptData,
  StoreDetailsData,
  SalesReportData,
} from '../lib/pdfGenerator';
import { doesOfferBelongToStore, isMainStoreOffer } from '../lib/storeOfferScope';
import { UnifiedAccountSettingsPanel } from './UnifiedAccountSettingsPanel';
import {
  X,
  Mail,
  Send,
  QrCode,
  Users,
  ShieldCheck,
  Package,
  ShoppingBag,
  Sliders,
  TrendingUp,
  Plus,
  Check,
  Edit2,
  Trash2,
  AlertCircle,
  Copy,
  ExternalLink,
  Save,
  RotateCcw,
  Sparkles,
  Search,
  Filter,
  CheckCircle2,
  XCircle,
  Smartphone,
  CreditCard,
  Settings,
  Eye,
  EyeOff,
  Star,
  MessageSquare,
  Key,
  Globe,
  Lock,
  RefreshCw,
  ArrowDownCircle,
  ArrowUpRight,
  FileText,
  HelpCircle,
  ListOrdered,
  Store as StoreIcon,
  Download,
  Printer,
  Phone,
  Receipt,
  Ban,
  Clock,
  Calendar,
  BarChart3,
  AlertTriangle,
  UserCog,
  ArrowLeft,
  Wallet,
  Upload,
  Palette,
} from 'lucide-react';
import {
  ResponsiveContainer,
  ComposedChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';

interface AdminDashboardProps {
  isOpen: boolean;
  onClose: () => void;
  onShowToast: (msg: string) => void;
  onOpenLicenseCard?: (target: string) => void;
}

type AdminTab = 'users' | 'roles' | 'bundles' | 'stores' | 'wallets' | 'sales' | 'broadcast' | 'reviews' | 'orders' | 'content' | 'settings' | 'mpesa' | 'analytics';

const BROADCAST_COLOR_PRESETS: Array<{
  id: AdminBroadcastColor;
  label: string;
  swatchHex: string;
  gradientCss: string;
  borderHex: string;
  buttonBg: string;
}> = [
  {
    id: 'emerald',
    label: 'Emerald Green',
    swatchHex: '#0a9f35',
    gradientCss: 'linear-gradient(135deg, #064e3b 0%, #0a9f35 100%)',
    borderHex: '#34d399',
    buttonBg: '#047857',
  },
  {
    id: 'indigo',
    label: 'Royal Indigo',
    swatchHex: '#4f46e5',
    gradientCss: 'linear-gradient(135deg, #312e81 0%, #4f46e5 100%)',
    borderHex: '#818cf8',
    buttonBg: '#3730a3',
  },
  {
    id: 'amber',
    label: 'Warm Gold',
    swatchHex: '#d97706',
    gradientCss: 'linear-gradient(135deg, #78350f 0%, #d97706 100%)',
    borderHex: '#fbbf24',
    buttonBg: '#b45309',
  },
  {
    id: 'crimson',
    label: 'Crimson Alert',
    swatchHex: '#dc2626',
    gradientCss: 'linear-gradient(135deg, #7f1d1d 0%, #dc2626 100%)',
    borderHex: '#f87171',
    buttonBg: '#b91c1c',
  },
  {
    id: 'sky',
    label: 'Ocean Blue',
    swatchHex: '#0284c7',
    gradientCss: 'linear-gradient(135deg, #0c4a6e 0%, #0284c7 100%)',
    borderHex: '#38bdf8',
    buttonBg: '#0369a1',
  },
  {
    id: 'purple',
    label: 'Royal Purple',
    swatchHex: '#7c3aed',
    gradientCss: 'linear-gradient(135deg, #4c1d95 0%, #7c3aed 100%)',
    borderHex: '#a78bfa',
    buttonBg: '#6d28d9',
  },
  {
    id: 'slate',
    label: 'Dark Slate',
    swatchHex: '#1e293b',
    gradientCss: 'linear-gradient(135deg, #0f172a 0%, #334155 100%)',
    borderHex: '#94a3b8',
    buttonBg: '#0f172a',
  },
];

export const AdminDashboard: React.FC<AdminDashboardProps> = ({ isOpen, onClose, onShowToast, onOpenLicenseCard }) => {
  const { user, userProfile, isAdmin, hasPermission } = useAuth();
  const isSuperAdminAccount = isSuperAdminIdentity(user);
  const {
    bundles,
    allBundles,
    siteSettings,
    roles,
    orders,
    allUsers,
    usersLoading,
    usersError,
    refreshAdminData,
    adminCreateUser,
    externalSyncConfig,
    stores,
    storesLoading,
    storesError,
    setActiveStoreSlug,
    updateStore,
    deleteStore,
    adminActivateStore,
    getStoreTodaySales,
    getStoreTotalSales,
    clearSales,
    deleteUser,
    saveBundle,
    deleteBundle,
    updateSiteSettings,
    approveUser,
    rejectUser,
    suspendUser,
    activateUser,
    saveRole,
    deleteRole,
    seedDefaultData,
    saveExternalSyncConfig,
    fetchAndSyncExternalBundles,
    reviews,
    deleteReview,
    toggleHideReview,
    addReview,
    clearAllBundles,
    wipeAllSystemContents,
    subscriptionPlans,
    subscriptionPlansLoaded,
    saveSubscriptionPlan,
    deleteSubscriptionPlan,
    toggleSubscriptionPlanActive,
    restoreDefaultSubscriptionPlans,
    adminUpdateUserContact,
  } = useData();

  const [activeTab, setActiveTab] = useState<AdminTab>('users');
  const [selectedUserDetailUid, setSelectedUserDetailUid] = useState<string | null>(null);
  const [focusedWalletUid, setFocusedWalletUid] = useState<string | null>(null);
  const [focusedStoreOwnerUid, setFocusedStoreOwnerUid] = useState<string | null>(null);
  const [adminResendingUserEmailUid, setAdminResendingUserEmailUid] = useState<string | null>(null);
  const [adminSendingUserReportUid, setAdminSendingUserReportUid] = useState<string | null>(null);

  // Super Admin Broadcast Mail Composer State
  const [broadcastTarget, setBroadcastTarget] = useState<'all' | 'store_owners' | 'customers' | 'custom'>('all');
  const [broadcastSubject, setBroadcastSubject] = useState('');
  const [broadcastMessage, setBroadcastMessage] = useState('');
  const [broadcastCustomEmails, setBroadcastCustomEmails] = useState('');
  const [broadcastCardColor, setBroadcastCardColor] = useState<AdminBroadcastColor>('emerald');
  const [sendingBroadcast, setSendingBroadcast] = useState(false);
  const [broadcastResult, setBroadcastResult] = useState<{
    sentCount: number;
    totalRecipients: number;
    failedCount: number;
    message: string;
  } | null>(null);
  const [uploadingHubLogo, setUploadingHubLogo] = useState(false);

  // Search & Filter States
  const [userFilter, setUserFilter] = useState<'all' | 'pending' | 'approved' | 'rejected' | 'suspended' | 'store_owner' | 'admin'>('all');
  const [userSearch, setUserSearch] = useState('');
  const [bundleScopeFilter, setBundleScopeFilter] = useState<'all' | 'main' | 'stores'>('all');
  const [bundleSearch, setBundleSearch] = useState('');
  const [bundleCategoryFilter, setBundleCategoryFilter] = useState<string>('all');
  const [orderSearch, setOrderSearch] = useState('');
  const [orderStatusFilter, setOrderStatusFilter] = useState<string>('all');

  // Add User Modal & Live Refresh State
  const [addUserModalOpen, setAddUserModalOpen] = useState(false);
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserName, setNewUserName] = useState('');
  const [newUserPhone, setNewUserPhone] = useState('');
  const [newUserRole, setNewUserRole] = useState('user');
  const [newUserStatus, setNewUserStatus] = useState<'approved' | 'pending'>('approved');
  const [savingNewUser, setSavingNewUser] = useState(false);
  const [isRefreshingAdmin, setIsRefreshingAdmin] = useState(false);
  const [syncingFirebaseUsers, setSyncingFirebaseUsers] = useState(false);
  const [healthStatus, setHealthStatus] = useState<{
    status: string;
    databaseConnected: boolean;
    architecture?: string;
    paymentModes?: Record<string, any>;
    endpoints?: string[];
    timestamp?: string;
  } | null>(null);
  const [loadingHealth, setLoadingHealth] = useState(false);

  // Reviews Moderation States
  const [reviewSearch, setReviewSearch] = useState('');
  const [reviewStatusFilter, setReviewStatusFilter] = useState<'all' | 'visible' | 'hidden'>('all');
  const [reviewNetworkFilter, setReviewNetworkFilter] = useState<string>('all');
  const [reviewStarFilter, setReviewStarFilter] = useState<string>('all');

  // User Approval Modal State
  const [approvingUser, setApprovingUser] = useState<UserProfile | null>(null);
  const [approvalRole, setApprovalRole] = useState('user');
  const [customPermissions, setCustomPermissions] = useState<Partial<PermissionMap>>({});

  // User Rejection Modal State
  const [rejectingUser, setRejectingUser] = useState<UserProfile | null>(null);
  const [rejectionReasonInput, setRejectionReasonInput] = useState('');

  // User Suspension Modal State
  const [suspendingUser, setSuspendingUser] = useState<UserProfile | null>(null);
  const [suspensionReasonInput, setSuspensionReasonInput] = useState('');

  // Admin Direct Update User Email & Phone Modal State
  const [editingUserContact, setEditingUserContact] = useState<UserProfile | null>(null);
  const [editUserEmailInput, setEditUserEmailInput] = useState('');
  const [editUserPhoneInput, setEditUserPhoneInput] = useState('');
  const [editUserContactError, setEditUserContactError] = useState<string | null>(null);
  const [savingUserContact, setSavingUserContact] = useState(false);

  // Bundle Edit/Create Modal State
  const [bundleModalOpen, setBundleModalOpen] = useState(false);
  const [editingBundle, setEditingBundle] = useState<Partial<Bundle> | null>(null);

  // Role Edit/Create Modal State
  const [roleModalOpen, setRoleModalOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<RoleDefinition | null>(null);

  // Store Subscription Management State
  const [editingStoreSub, setEditingStoreSub] = useState<Store | null>(null);

  // Store Wallets & Per-Product Commission Modal State
  const [adminWallets, setAdminWallets] = useState<StoreWallet[]>([]);
  const [adminWalletTxs, setAdminWalletTxs] = useState<WalletTransaction[]>([]);
  const [loadingWallets, setLoadingWallets] = useState(false);
  const [creditUid, setCreditUid] = useState('');
  const [creditAmount, setCreditAmount] = useState('');
  const [creditNote, setCreditNote] = useState('');
  const [creditingWallet, setCreditingWallet] = useState(false);
  const [processingWithdrawalId, setProcessingWithdrawalId] = useState<string | null>(null);
  const [withdrawalReceiptMap, setWithdrawalReceiptMap] = useState<Record<string, string>>({});
  const [commissionModalStore, setCommissionModalStore] = useState<Store | null>(null);
  const [commissionDraftMap, setCommissionDraftMap] = useState<Record<string, string>>({});
  const [savingOfferCommissionId, setSavingOfferCommissionId] = useState<string | null>(null);

  // Super Admin: Resend Store Activation Notification Email State
  const [resendingStoreNotification, setResendingStoreNotification] = useState<Store | null>(null);
  const [resendEmailTarget, setResendEmailTarget] = useState<string>('');
  const [isResendingEmail, setIsResendingEmail] = useState<boolean>(false);
  const [resendQrDataUrl, setResendQrDataUrl] = useState<string | null>(null);

  // Super Admin: Store QR Code Inspection & Download State
  const [viewingStoreQr, setViewingStoreQr] = useState<Store | null>(null);
  const [activeStoreQrDataUrl, setActiveStoreQrDataUrl] = useState<string | null>(null);
  const [generatingQr, setGeneratingQr] = useState<boolean>(false);

  // Super Admin: Main Store QR Code & Store Information Document State
  const [mainStoreQrModalOpen, setMainStoreQrModalOpen] = useState<boolean>(false);
  const [mainStoreQrDataUrl, setMainStoreQrDataUrl] = useState<string | null>(null);
  const [generatingMainQr, setGeneratingMainQr] = useState<boolean>(false);

  // Super Admin: Sales Reporting (Daily / Weekly / Monthly / Yearly + Date Range PDF + Clear Sales)
  const formatLocalDateInput = (date: Date) => {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };
  const [salesStoreFilter, setSalesStoreFilter] = useState<string>('all');
  const [salesStartDate, setSalesStartDate] = useState<string>(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  });
  const [salesEndDate, setSalesEndDate] = useState<string>(() => formatLocalDateInput(new Date()));
  const [salesStatusFilter, setSalesStatusFilter] = useState<'completed' | 'all'>('completed');
  const [salesChartMode, setSalesChartMode] = useState<'trend' | 'stores'>('trend');
  const [clearSalesTarget, setClearSalesTarget] = useState<string>('');
  const [clearSalesConfirm, setClearSalesConfirm] = useState<{
    target: 'all' | 'main' | string;
    title: string;
    description: string;
    orderCount: number;
    revenueAmount: number;
  } | null>(null);
  const [isClearingSales, setIsClearingSales] = useState<boolean>(false);

  const handleOpenMainStoreQrModal = async () => {
    setMainStoreQrModalOpen(true);
    setMainStoreQrDataUrl(null);
    setGeneratingMainQr(true);
    try {
      const mainUrl = `${window.location.origin}/`;
      const dataUrl = await generateQrCodeDataUrl(mainUrl);
      setMainStoreQrDataUrl(dataUrl);
    } catch (e) {
      console.error('Failed to generate Main Store QR:', e);
    } finally {
      setGeneratingMainQr(false);
    }
  };

  const handleDownloadMainStorePdf = async () => {
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const qrData = mainStoreQrDataUrl || (await generateQrCodeDataUrl(`${origin}/`));
      const detailsData = getMainStoreDetailsData(origin, {
        storeName: siteSettings?.title || 'Bingwa Data Solutions (Main Store)',
        contactPhone: siteSettings?.supportPhone || '0114429864',
        contactEmail: siteSettings?.supportEmail || 'bingwadatasolutions@gmail.com',
        ownerEmail: user?.email || siteSettings?.supportEmail || 'bingwadatasolutions@gmail.com',
        ownerName: userProfile?.displayName || 'Super Administrator',
        qrCodeDataUrl: qrData || undefined,
      });
      const pdf = await generateStoreDetailsPdfWithQr(detailsData);
      pdf.save('MAIN-HUB-001_Store_Information_Document.pdf');
      onShowToast('Main Store Information Document (PDF) downloaded!');
    } catch (err: any) {
      onShowToast('Error generating Main Store PDF: ' + (err.message || 'Unknown error'));
    }
  };

  const handleDownloadMainStoreLicensePdf = async () => {
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const licenseData = getMainStoreLicenseData(origin, {
        storeName: siteSettings?.title || 'Bingwa Data Solutions (Main Store)',
        contactPhone: siteSettings?.supportPhone || '0114429864',
        contactEmail: siteSettings?.supportEmail || 'bingwadatasolutions@gmail.com',
        ownerName: userProfile?.displayName || 'Super Administrator',
        ownerEmail: user?.email || 'omulanyaedward@gmail.com',
        paybillNumber: siteSettings?.paybillNumber || '1446558',
        accountName: siteSettings?.accountName || 'BINGWA DATA',
      });
      const pdf = await generateStoreLicensePdfWithQr(licenseData);
      pdf.save(`${licenseData.licenseNumber}_Store_License.pdf`);
      onShowToast('Main Store Official License (PDF) downloaded!');
    } catch (err: any) {
      onShowToast('Error generating Main Store License: ' + (err.message || 'Unknown error'));
    }
  };

  const handleOpenStoreQrModal = async (s: Store) => {
    setViewingStoreQr(s);
    setActiveStoreQrDataUrl(null);
    setGeneratingQr(true);
    try {
      const storeUrl = `${window.location.origin}/?store=${s.slug}`;
      const dataUrl = await generateQrCodeDataUrl(storeUrl);
      setActiveStoreQrDataUrl(dataUrl);
    } catch (e) {
      console.error('Failed to generate store QR:', e);
    } finally {
      setGeneratingQr(false);
    }
  };

  const handleOpenResendNotification = async (s: Store) => {
    setResendingStoreNotification(s);
    setResendEmailTarget(s.ownerEmail || s.contactEmail || '');
    setResendQrDataUrl(null);
    try {
      const storeUrl = `${window.location.origin}/?store=${s.slug}`;
      const dataUrl = await generateQrCodeDataUrl(storeUrl);
      setResendQrDataUrl(dataUrl);
    } catch (e) {
      console.error('Failed to generate resend QR:', e);
    }
  };

  // Store Owner Subscription Plan Management State (Admin edit, add, delete plans)
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState<Partial<SubscriptionPlanItem> | null>(null);
  const [editingPlanOriginalId, setEditingPlanOriginalId] = useState<string | null>(null);
  const [planPriceInput, setPlanPriceInput] = useState('1000');
  const [planDurationInput, setPlanDurationInput] = useState('30');
  const [planOrderInput, setPlanOrderInput] = useState('1');
  const [featuresInput, setFeaturesInput] = useState('');
  const [savingPlan, setSavingPlan] = useState(false);
  const [restoringDefaultPlans, setRestoringDefaultPlans] = useState(false);

  // Server M-Pesa (Till + Paybill) Vercel Environment Keys Status & Live Tester
  const [vercelMpesaStatus, setVercelMpesaStatus] = useState<{
    environment: string;
    tillNumber: string;
    tillStoreNumber: string;
    tillConfigured: boolean;
    paybillNumber: string;
    paybillConfigured: boolean;
    callbackUrl: string;
    vercelEnvKeys: Array<{
      key: string;
      group: 'shared' | 'till' | 'paybill' | 'instalipa';
      required: boolean;
      isSecret: boolean;
      description: string;
      configured: boolean;
      preview: string;
    }>;
  } | null>(null);
  const [loadingVercelMpesa, setLoadingVercelMpesa] = useState(false);
  const [mpesaTestMode, setMpesaTestMode] = useState<'till' | 'paybill'>('till');
  const [mpesaTestPhone, setMpesaTestPhone] = useState('');
  const [mpesaTestRecipientPhone, setMpesaTestRecipientPhone] = useState('');
  const [mpesaTestAmount, setMpesaTestAmount] = useState(1);
  const [mpesaTesting, setMpesaTesting] = useState(false);
  const [mpesaTestFeedback, setMpesaTestFeedback] = useState<{
    success: boolean;
    message: string;
    details?: any;
    callbackStatus?: string;
    mpesaRef?: string | null;
  } | null>(null);

  useEffect(() => {
    const checkoutId = mpesaTestFeedback?.details?.checkoutRequestId;
    if (!isOpen || activeTab !== 'mpesa' || !checkoutId) return;
    if (mpesaTestFeedback?.callbackStatus && mpesaTestFeedback.callbackStatus !== 'pending') return;

    let active = true;
    let attempts = 0;
    const pollTestCallback = async () => {
      attempts += 1;
      if (attempts > 36 || !active) return;
      try {
        const res = await fetch(resolveApiUrl(`/api/v1/mpesa/test-status/${encodeURIComponent(checkoutId)}`));
        if (res.ok && active) {
          const stData = await res.json().catch(() => ({}));
          if (stData.status && stData.status !== 'pending') {
            if (stData.status === 'completed' && stData.callbackConfirmed && stData.mpesaRef) {
              setMpesaTestFeedback((prev) =>
                prev
                  ? {
                      ...prev,
                      success: true,
                      callbackStatus: 'completed',
                      mpesaRef: stData.mpesaRef,
                      message: `✅ Test payment completed via Daraja callback! M-Pesa Receipt: ${stData.mpesaRef}`,
                    }
                  : prev
              );
              return;
            } else if (stData.status === 'cancelled' || stData.status === 'failed' || stData.status === 'insufficient_funds') {
              setMpesaTestFeedback((prev) =>
                prev
                  ? {
                      ...prev,
                      success: false,
                      callbackStatus: stData.status,
                      message: `❌ ${stData.failureMessage || 'Test payment has been cancelled.'}`,
                    }
                  : prev
              );
              return;
            }
          }
        }
        if (attempts >= 8 && attempts % 4 === 0 && active) {
          const authHeaders = await getBackendAuthHeaders();
          const qRes = await fetch(
            `/api/v1/payments/query-stk/${encodeURIComponent(checkoutId)}?mode=${mpesaTestMode}`,
            { headers: authHeaders }
          );
          if (qRes.ok && active) {
            const qData = await qRes.json().catch(() => ({}));
            if (qData.normalizedStatus === 'completed' && qData.callbackConfirmed && qData.mpesaRef) {
              setMpesaTestFeedback((prev) =>
                prev
                  ? {
                      ...prev,
                      success: true,
                      callbackStatus: 'completed',
                      mpesaRef: qData.mpesaRef,
                      message: `✅ Test payment completed via Daraja callback! M-Pesa Receipt: ${qData.mpesaRef}`,
                    }
                  : prev
              );
            } else if (qData.normalizedStatus === 'cancelled' || qData.normalizedStatus === 'insufficient_funds') {
              setMpesaTestFeedback((prev) =>
                prev
                  ? {
                      ...prev,
                      success: false,
                      callbackStatus: qData.normalizedStatus,
                      message: `❌ ${qData.failureMessage || 'Test payment has been cancelled.'}`,
                    }
                  : prev
              );
            }
          }
        }
      } catch {
        // Ignore transient poll error
      }
    };

    const timer = setInterval(pollTestCallback, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [isOpen, activeTab, mpesaTestFeedback?.details?.checkoutRequestId, mpesaTestFeedback?.callbackStatus, mpesaTestMode]);

  const fetchVercelMpesaConfig = async () => {
    setLoadingVercelMpesa(true);
    try {
      const authHeaders = await getBackendAuthHeaders();
      const res = await fetch(resolveApiUrl('/api/v1/mpesa/config'), {
        headers: authHeaders,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.config) {
        setVercelMpesaStatus(data.config);
      }
    } catch (err) {
      console.warn('Could not load server M-Pesa Vercel env status:', err);
    } finally {
      setLoadingVercelMpesa(false);
    }
  };

  const [instalipaSummary, setInstalipaSummary] = useState<InstalipaConfigSummary | null>(null);
  const [instalipaDefaults, setInstalipaDefaults] = useState<InstalipaDefaults | null>(null);
  const [instalipaLoading, setInstalipaLoading] = useState(false);
  const [instalipaSaving, setInstalipaSaving] = useState(false);
  const [retryingPendingAirtime, setRetryingPendingAirtime] = useState(false);
  const [instalipaApiKeyInput, setInstalipaApiKeyInput] = useState('');
  const [instalipaSecretKeyInput, setInstalipaSecretKeyInput] = useState('');
  const [instalipaAccountIdInput, setInstalipaAccountIdInput] = useState('');
  const [instalipaApiUrlInput, setInstalipaApiUrlInput] = useState('https://api.instalipa.co.ke/api/v1/airtime/purchase');
  const [instalipaEnvInput, setInstalipaEnvInput] = useState<'sandbox' | 'production'>('production');
  const [instalipaEnabledInput, setInstalipaEnabledInput] = useState(true);
  const [retryingAirtimeOrderId, setRetryingAirtimeOrderId] = useState<string | null>(null);
  const [paybillMonitor, setPaybillMonitor] = useState<PaybillMonitorSnapshot | null>(null);
  const [loadingPaybillMonitor, setLoadingPaybillMonitor] = useState(false);
  const [pollingPaybillNow, setPollingPaybillNow] = useState(false);
  const [registeringC2B, setRegisteringC2B] = useState(false);

  const fetchPaybillMonitor = async () => {
    setLoadingPaybillMonitor(true);
    try {
      const res = await apiAdminGetPaybillMonitor();
      if (res?.monitor) setPaybillMonitor(res.monitor);
    } catch (err) {
      console.warn('Paybill monitor status notice:', err);
    } finally {
      setLoadingPaybillMonitor(false);
    }
  };

  const handlePollPaybillNow = async () => {
    setPollingPaybillNow(true);
    try {
      const res = await apiAdminPollPaybillNow();
      if (res?.monitor) setPaybillMonitor(res.monitor);
      onShowToast(res?.message || 'Paybill live scan completed.');
      if ((res?.awardedCount || 0) > 0) {
        refreshAdminData();
        fetchAdminPaymentsLedger();
      }
    } catch (err: any) {
      onShowToast('Paybill live scan error: ' + (err?.message || 'Failed'));
    } finally {
      setPollingPaybillNow(false);
    }
  };

  const handleRegisterC2BUrls = async () => {
    setRegisteringC2B(true);
    try {
      const res = await apiAdminRegisterC2BUrls();
      onShowToast(res?.message || 'C2B Paybill webhooks registered.');
      fetchPaybillMonitor();
    } catch (err: any) {
      onShowToast('C2B URL registration error: ' + (err?.message || 'Failed'));
    } finally {
      setRegisteringC2B(false);
    }
  };

  const fetchInstalipaConfig = async () => {
    if (!isSuperAdminAccount) return;
    setInstalipaLoading(true);
    try {
      const [cfg, defaultsRes] = await Promise.all([
        apiGetInstalipaConfig(),
        apiGetInstalipaDefaults().catch(() => null),
      ]);
      const resolvedDefaults = cfg.defaults || defaultsRes?.defaults || null;
      if (resolvedDefaults) setInstalipaDefaults(resolvedDefaults);
      setInstalipaSummary(cfg);
      setInstalipaEnabledInput(cfg.enabled);
      setInstalipaEnvInput(cfg.environment === 'sandbox' ? 'sandbox' : resolvedDefaults?.environment || 'production');
      if (cfg.apiUrl) {
        setInstalipaApiUrlInput(cfg.apiUrl);
      } else if (resolvedDefaults?.apiUrl) {
        setInstalipaApiUrlInput(resolvedDefaults.apiUrl);
      }
      setInstalipaAccountIdInput(cfg.accountId || '');
    } catch (err: any) {
      console.warn('Instalipa config notice:', err?.message || err);
    } finally {
      setInstalipaLoading(false);
    }
  };

  const handleSaveInstalipaConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isSuperAdminAccount) {
      onShowToast('Access denied: Only Super Admin can update Instalipa API keys.');
      return;
    }
    setInstalipaSaving(true);
    try {
      const res = await apiSaveInstalipaConfig({
        enabled: instalipaEnabledInput,
        environment: instalipaEnvInput,
        apiUrl:
          instalipaApiUrlInput.trim() ||
          instalipaDefaults?.apiUrl ||
          'https://api.instalipa.co.ke/api/v1/airtime/purchase',
        ...(instalipaApiKeyInput.trim() ? { apiKey: instalipaApiKeyInput.trim() } : {}),
        ...(instalipaSecretKeyInput.trim() ? { secretKey: instalipaSecretKeyInput.trim() } : {}),
        accountId: instalipaAccountIdInput.trim(),
      });
      setInstalipaSummary(res.config);
      if (res.defaults) setInstalipaDefaults(res.defaults);
      setInstalipaApiKeyInput('');
      setInstalipaSecretKeyInput('');
      onShowToast(res.message || 'Instalipa API keys saved securely!');
      if (res.retrySummary && res.retrySummary.dispatched > 0) {
        refreshAdminData();
      }
    } catch (err: any) {
      onShowToast('Failed to save Instalipa keys: ' + (err?.message || 'Error'));
    } finally {
      setInstalipaSaving(false);
    }
  };

  const handleRetryAllPendingAirtime = async () => {
    if (!isSuperAdminAccount) return;
    setRetryingPendingAirtime(true);
    try {
      const res = await apiRetryPendingAirtime();
      onShowToast(res.message || 'Processed waiting paid airtime orders.');
      refreshAdminData();
    } catch (err: any) {
      onShowToast('Airtime batch dispatch notice: ' + (err?.message || 'Error'));
    } finally {
      setRetryingPendingAirtime(false);
    }
  };

  const handleRetryAirtimeDispatch = async (orderId: string) => {
    if (!isSuperAdminAccount) return;
    setRetryingAirtimeOrderId(orderId);
    try {
      const res = await apiDispatchAirtime(orderId);
      onShowToast(
        res.airtimeDispatchMessage ||
          (res.success ? `Instalipa airtime dispatched for ${orderId}` : `Instalipa status: ${res.airtimeStatus}`)
      );
      refreshAdminData();
    } catch (err: any) {
      onShowToast('Instalipa dispatch error: ' + (err?.message || 'Error'));
    } finally {
      setRetryingAirtimeOrderId(null);
    }
  };

  useEffect(() => {
    if (isOpen && isAdmin && allUsers.length === 0 && !usersLoading && !usersError) {
      refreshAdminData();
    }
  }, [isOpen, isAdmin]);

  const [adminPayments, setAdminPayments] = useState<Array<Record<string, any>>>([]);
  const [adminCallbacks, setAdminCallbacks] = useState<Array<Record<string, any>>>([]);
  const [loadingAdminPayments, setLoadingAdminPayments] = useState(false);
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<string>('all');
  const [paymentSearchInput, setPaymentSearchInput] = useState<string>('');
  const [reconcilingPaymentId, setReconcilingPaymentId] = useState<string | null>(null);
  const [reconcileCodeInputs, setReconcileCodeInputs] = useState<Record<string, string>>({});
  const [adminActivities, setAdminActivities] = useState<Array<Record<string, any>>>([]);

  const fetchAdminPaymentsLedger = async () => {
    setLoadingAdminPayments(true);
    try {
      const res = await apiAdminGetPayments({
        status: paymentStatusFilter !== 'all' ? paymentStatusFilter : undefined,
        search: paymentSearchInput.trim() || undefined,
      });
      setAdminPayments(res.payments);
      setAdminCallbacks(res.callbacks);
    } catch (err) {
      console.warn('Payment ledger load notice:', err);
    } finally {
      setLoadingAdminPayments(false);
    }
  };

  const handleReconcileManualPayment = async (paymentId: string) => {
    const code = (reconcileCodeInputs[paymentId] || '').trim().toUpperCase();
    if (!code) {
      onShowToast('Enter the confirmed M-Pesa receipt code before reconciling.');
      return;
    }
    setReconcilingPaymentId(paymentId);
    try {
      const res = await apiAdminReconcilePayment(paymentId, { mpesaCode: code });
      onShowToast(res.message);
      setReconcileCodeInputs((prev) => ({ ...prev, [paymentId]: '' }));
      await Promise.allSettled([fetchAdminPaymentsLedger(), refreshAdminData()]);
    } catch (err: any) {
      onShowToast(err?.message || 'Payment reconciliation failed.');
    } finally {
      setReconcilingPaymentId(null);
    }
  };

  const fetchAdminWalletsLedger = async () => {
    setLoadingWallets(true);
    try {
      const res = await apiAdminGetWallets();
      setAdminWallets(res.wallets || []);
      setAdminWalletTxs(res.transactions || []);
      if (!creditUid && res.wallets.length > 0) {
        setCreditUid(res.wallets[0].uid);
      }
    } catch (err: any) {
      console.warn('Wallet ledger load notice:', err);
    } finally {
      setLoadingWallets(false);
    }
  };

  const handleAdminCreditWallet = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(creditAmount);
    const targetWallet = adminWallets.find((w) => w.uid === creditUid);
    if (!creditUid || !Number.isFinite(amt) || amt <= 0) {
      onShowToast('Select a store owner and enter a positive KSh amount.');
      return;
    }
    setCreditingWallet(true);
    try {
      await apiAdminCreditStoreWallet({
        uid: creditUid,
        amount: amt,
        storeId: targetWallet?.storeId || null,
        storeName: targetWallet?.storeName || null,
        storeSlug: targetWallet?.storeSlug || null,
        ownerEmail: targetWallet?.ownerEmail || null,
        ownerName: targetWallet?.ownerName || null,
        phone: targetWallet?.phone || null,
        note: creditNote.trim() || 'Super Admin manual commission credit',
      });
      setCreditAmount('');
      setCreditNote('');
      await fetchAdminWalletsLedger();
      onShowToast(`Credited KSh ${amt.toLocaleString()} to ${targetWallet?.storeName || targetWallet?.ownerEmail || creditUid}.`);
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to credit store wallet.');
    } finally {
      setCreditingWallet(false);
    }
  };

  const handleAdminProcessWithdrawal = async (txId: string, action: 'approve' | 'reject') => {
    setProcessingWithdrawalId(txId);
    try {
      const mpesaReceipt = (withdrawalReceiptMap[txId] || '').trim() || undefined;
      await apiAdminProcessWalletWithdrawal(txId, { action, mpesaReceipt });
      await fetchAdminWalletsLedger();
      onShowToast(action === 'approve' ? 'Withdrawal marked as paid.' : 'Withdrawal request rejected.');
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to process withdrawal.');
    } finally {
      setProcessingWithdrawalId(null);
    }
  };

  const openStoreCommissionModal = (store: Store) => {
    const storeOffers = allBundles.filter((b) => doesOfferBelongToStore(b, store));
    const drafts: Record<string, string> = {};
    storeOffers.forEach((b) => {
      drafts[b.id] = String(b.commission ?? 0);
    });
    setCommissionDraftMap(drafts);
    setCommissionModalStore(store);
  };

  const handleSaveOfferCommission = async (offerId: string) => {
    if (!isSuperAdminAccount) {
      onShowToast('Only Super Admin can set product commissions.');
      return;
    }
    const raw = Number(commissionDraftMap[offerId] ?? 0);
    if (!Number.isFinite(raw) || raw < 0) {
      onShowToast('Commission must be KSh 0 or greater.');
      return;
    }
    setSavingOfferCommissionId(offerId);
    try {
      const res = await apiAdminSetOfferCommission(offerId, raw);
      await refreshAdminData();
      onShowToast(res.message || `Commission updated to KSh ${raw}.`);
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to update product commission.');
    } finally {
      setSavingOfferCommissionId(null);
    }
  };

  useEffect(() => {
    if (isOpen && activeTab === 'mpesa') {
      fetchVercelMpesaConfig();
      fetchAdminPaymentsLedger();
      fetchPaybillMonitor();
      if (isSuperAdminAccount) {
        fetchInstalipaConfig();
      }
    }
    if (isOpen && (activeTab === 'wallets' || activeTab === 'users')) {
      fetchAdminWalletsLedger();
    }
    if (isOpen && activeTab === 'analytics') {
      setLoadingHealth(true);
      Promise.allSettled([
        apiGetHealthDetails().then((res) => setHealthStatus(res)),
        apiAdminGetActivities().then((logs) => setAdminActivities(logs)),
      ]).finally(() => setLoadingHealth(false));
    }
  }, [isOpen, activeTab, isSuperAdminAccount]);

  const handleTestMpesaOAuth = async () => {
    setMpesaTesting(true);
    setMpesaTestFeedback(null);
    try {
      const authHeaders = await getBackendAuthHeaders();
      const res = await fetch(resolveApiUrl('/api/v1/mpesa/test-connection'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ mode: mpesaTestMode }),
      });
      const data = await res.json().catch(() => ({ success: false, message: `Server returned HTTP ${res.status}` }));
      setMpesaTestFeedback({
        success: Boolean(data.success),
        message: data.message || 'Connection test completed.',
        details: data,
      });
      onShowToast(data.message || 'Daraja test completed.');
    } catch (err: any) {
      setMpesaTestFeedback({ success: false, message: err.message });
    } finally {
      setMpesaTesting(false);
    }
  };

  const handleTestMpesaStkPush = async () => {
    if (!mpesaTestPhone.trim()) {
      onShowToast('Enter a Kenyan M-Pesa phone number to receive the test STK prompt.');
      return;
    }
    setMpesaTesting(true);
    setMpesaTestFeedback(null);
    try {
      const authHeaders = await getBackendAuthHeaders();
      const res = await fetch(resolveApiUrl('/api/v1/mpesa/test-stk'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          mode: mpesaTestMode,
          phone: mpesaTestPhone.trim(),
          recipientPhone: mpesaTestMode === 'paybill' ? (mpesaTestRecipientPhone.trim() || mpesaTestPhone.trim()) : undefined,
          amount: Math.max(1, Number(mpesaTestAmount) || 1),
        }),
      });
      const data = await res.json().catch(() => ({ success: false, message: `Server returned HTTP ${res.status}` }));
      setMpesaTestFeedback({
        success: Boolean(data.success),
        message: data.message || 'STK push test completed.',
        details: data,
        callbackStatus: data.checkoutRequestId ? 'pending' : undefined,
      });
      onShowToast(data.message || 'STK push test dispatched.');
    } catch (err: any) {
      setMpesaTestFeedback({ success: false, message: err.message });
    } finally {
      setMpesaTesting(false);
    }
  };

  const handleCopyAllVercelEnvKeys = () => {
    const template = [
      '# === buy now (till number 4979027 — no account number) ===',
      'till_consumer_key=',
      'till_consumer_secret_key=',
      'till_pass_key=',
      'till_short_code=4979027',
      '# set till_store_number to your m-pesa store/ho number if different from 4979027:',
      'till_store_number=',
      '',
      '# === gift a friend (paybill number 1446558 — account no. = offer recipient) ===',
      'consumer_key=',
      'consumer_secret_key=',
      'pass_key=',
      'short_code=1446558',
      '',
      '# === instalipa / instapay airtime disbursement ===',
      'instalipa_api_key=',
      'instalipa_secret_key=',
      'instalipa_account_id=',
      'instalipa_airtime_url=https://api.instalipa.co.ke/api/v1/airtime/purchase',
      'instalipa_env=production',
      '',
      '# === shared daraja, firebase & hosting settings ===',
      'mpesa_env=production',
      'mpesa_callback_url=https://your-domain.com/api/v1/payments/callback',
      'mpesa_paybill_poll_interval_ms=10000',
      'firebase_database_id=ai-studio-0daa8f1c-c522-4f0c-8a84-1ae044b207ae',
      'firebase_project_id=gen-lang-client-0570892458',
      'vite_api_base_url=',
      'api_origin=',
      'cors_allowed_origins=',
    ].join('\n');
    navigator.clipboard.writeText(template);
    onShowToast('All lowercase API & environment variable keys copied!');
  };

  // External Sync Form State
  const [syncEndpointUrl, setSyncEndpointUrl] = useState(externalSyncConfig.endpointUrl || 'https://api.telecom-partner.co.ke/v1/bundles');
  const [syncAuthType, setSyncAuthType] = useState<'bearer' | 'api_key' | 'none'>(externalSyncConfig.authType || 'bearer');
  const [syncAuthToken, setSyncAuthToken] = useState(externalSyncConfig.apiKeyOrToken || '');
  const [isSyncingExternal, setIsSyncingExternal] = useState(false);
  const [apiDocsLang, setApiDocsLang] = useState<'curl' | 'javascript' | 'python'>('curl');

  // Content Settings Form State
  const [contentForm, setContentForm] = useState<SiteSettings>(() => ({
    ...siteSettings,
    checkoutGuide: siteSettings.checkoutGuide || DEFAULT_CHECKOUT_GUIDE,
    termsAndConditions: siteSettings.termsAndConditions || DEFAULT_TERMS_AND_CONDITIONS,
  }));

  useEffect(() => {
    if (siteSettings) {
      setContentForm((prev) => ({
        ...prev,
        ...siteSettings,
        checkoutGuide: siteSettings.checkoutGuide || DEFAULT_CHECKOUT_GUIDE,
        termsAndConditions: siteSettings.termsAndConditions || DEFAULT_TERMS_AND_CONDITIONS,
      }));
    }
  }, [siteSettings]);

  // Remote Inspection & Sandbox Testing States
  const [inspectModalData, setInspectModalData] = useState<{ url: string; data: any } | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [sandboxEndpoint, setSandboxEndpoint] = useState('/api/v1/bundles');
  const [sandboxKey, setSandboxKey] = useState('');
  const [sandboxMethod, setSandboxMethod] = useState<'GET' | 'POST'>('GET');
  const [sandboxRequestBody, setSandboxRequestBody] = useState('{\n  "recipientPhone": "0114429864",\n  "amount": 99,\n  "bundleName": "1GB Daily Turbo",\n  "network": "saf"\n}');
  const [sandboxResponse, setSandboxResponse] = useState<any | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<number | null>(null);
  const [sandboxTime, setSandboxTime] = useState<number | null>(null);
  const [isTestingApi, setIsTestingApi] = useState(false);

  if (!isOpen || !isAdmin) return null;

  const handleOpenApproveModal = (target: UserProfile) => {
    setApprovingUser(target);
    setApprovalRole(target.role || 'user');
    setCustomPermissions(target.customPermissions || {});
  };

  const handleConfirmApproval = async () => {
    if (!approvingUser) return;
    try {
      await approveUser(
        approvingUser.uid,
        approvalRole,
        customPermissions
      );

      // If the approved user owns a store, ensure it is activated so the store's link is immediately live and accessible!
      const userStore = stores.find(
        (s) =>
          s.ownerUid === approvingUser.uid ||
          (approvingUser.email &&
            (s.ownerEmail?.toLowerCase() === approvingUser.email.toLowerCase() ||
              s.contactEmail?.toLowerCase() === approvingUser.email.toLowerCase()))
      );
      if (userStore) {
        await adminActivateStore(userStore.id);
        onShowToast(`User ${approvingUser.email} approved & store "${userStore.name}" activated!`);
      } else {
        onShowToast(`User ${approvingUser.email} approved with role ${approvalRole}!`);
      }
      setApprovingUser(null);
    } catch (err: any) {
      onShowToast('Approval error: ' + err.message);
    }
  };

  const handleOpenRejectModal = (u: UserProfile) => {
    setRejectingUser(u);
    setRejectionReasonInput('');
  };

  const handleConfirmReject = async () => {
    if (!rejectingUser) return;
    try {
      await rejectUser(rejectingUser.uid, rejectionReasonInput.trim() || undefined);
      onShowToast(`User ${rejectingUser.email} status updated to Rejected.`);
      setRejectingUser(null);
      setRejectionReasonInput('');
    } catch (err: any) {
      onShowToast('Reject error: ' + err.message);
    }
  };

  const handleOpenSuspendModal = (u: UserProfile) => {
    setSuspendingUser(u);
    setSuspensionReasonInput('');
  };

  const handleConfirmSuspend = async () => {
    if (!suspendingUser) return;
    try {
      await suspendUser(suspendingUser.uid, suspensionReasonInput.trim() || undefined);
      onShowToast(`User ${suspendingUser.email} suspended.`);
      setSuspendingUser(null);
      setSuspensionReasonInput('');
    } catch (err: any) {
      onShowToast('Suspend error: ' + err.message);
    }
  };

  const handleOpenEditUserContact = (target: UserProfile) => {
    setEditingUserContact(target);
    setEditUserEmailInput(target.email || '');
    setEditUserPhoneInput(target.phone || '');
    setEditUserContactError(null);
  };

  const handleSaveUserContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUserContact) return;
    setEditUserContactError(null);

    const trimmedEmail = editUserEmailInput.trim();
    const trimmedPhone = editUserPhoneInput.trim();
    if (!trimmedEmail) {
      setEditUserContactError('Login email cannot be empty.');
      return;
    }

    setSavingUserContact(true);
    try {
      await adminUpdateUserContact(editingUserContact.uid, {
        email: trimmedEmail,
        phone: trimmedPhone,
      });
      onShowToast(`Updated & synced ${trimmedEmail} across the database!`);
      setEditingUserContact(null);
    } catch (err: any) {
      const msg = err?.message || 'Failed to update user email/phone.';
      setEditUserContactError(msg);
      onShowToast(msg);
    } finally {
      setSavingUserContact(false);
    }
  };

  const handleActivateUser = async (u: UserProfile) => {
    try {
      await activateUser(u.uid);
      onShowToast(`User ${u.email} activated / restored successfully.`);
    } catch (err: any) {
      onShowToast('Activation error: ' + err.message);
    }
  };

  const handleDeleteUser = async (uid: string, email?: string) => {
    if (confirm(`Permanently delete account for ${email || 'this user'}? This will remove all their records from the system database.`)) {
      try {
        await deleteUser(uid);
        if (selectedUserDetailUid === uid) {
          setSelectedUserDetailUid(null);
        }
        onShowToast('User account permanently deleted.');
      } catch (err: any) {
        onShowToast('Delete user error: ' + err.message);
      }
    }
  };

  const handleAdminResendUserAccountEmail = async (targetUser: UserProfile) => {
    if (!targetUser?.email) {
      onShowToast('This user has no email address configured.');
      return;
    }
    setAdminResendingUserEmailUid(targetUser.uid);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const ownedStore = stores.find(
        (s) =>
          s.ownerUid === targetUser.uid ||
          (targetUser.email &&
            (s.ownerEmail?.toLowerCase() === targetUser.email.toLowerCase() ||
              s.contactEmail?.toLowerCase() === targetUser.email.toLowerCase()))
      );
      const userOrdersCount = orders.filter(
        (o) =>
          o.status === 'completed' &&
          (o.userId === targetUser.uid ||
            (targetUser.email && o.userEmail?.toLowerCase() === targetUser.email.toLowerCase()))
      ).length;
      const userWallet = adminWallets.find((w) => w.uid === targetUser.uid);

      const storeNum = ownedStore
        ? ownedStore.storeNumber || `STORE-${ownedStore.id.slice(0, 6).toUpperCase()}`
        : '';
      const directStoreUrl = ownedStore ? `${origin}/?store=${ownedStore.slug}` : origin;
      const qrImg = await generateQrCodeDataUrl(directStoreUrl).catch(() => '');

      const accountPdf = await generateAccountDetailsPdfWithQr({
        uid: targetUser.uid,
        fullName: targetUser.displayName || targetUser.email.split('@')[0],
        email: targetUser.email,
        phone: targetUser.phone || undefined,
        role: targetUser.role || 'user',
        status: targetUser.status || 'approved',
        accountIntent: targetUser.accountIntent,
        totalOrders: userOrdersCount,
        walletAvailable: Number(userWallet?.availableBalance ?? 0),
        walletCredited: Number(userWallet?.totalCredited ?? 0),
        walletWithdrawn: Number(userWallet?.totalWithdrawn ?? 0),
        ownedStore: ownedStore
          ? {
              storeNumber: storeNum,
              storeName: ownedStore.name,
              storeUrl: directStoreUrl,
              planName: ownedStore.subscription?.planName || ownedStore.subscription?.plan || 'Store Plan',
              status: ownedStore.subscription?.status || (ownedStore.active === false ? 'suspended' : 'active'),
              expiresAt: ownedStore.subscription?.expiresAt
                ? new Date(ownedStore.subscription.expiresAt).toLocaleDateString('en-KE')
                : 'Active',
            }
          : null,
        portalUrl: origin,
        qrCodeDataUrl: qrImg || undefined,
      });

      const attachments: Array<{ filename: string; dataUrl: string }> = [
        {
          filename: `Account_Details_${targetUser.uid.slice(0, 6).toUpperCase()}.pdf`,
          dataUrl: accountPdf.output('datauristring'),
        },
      ];

      if (ownedStore) {
        const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(ownedStore.slug)}`;
        const licQr = await generateQrCodeDataUrl(licenseVerifyUrl).catch(() => qrImg);
        const sub = ownedStore.subscription || {};
        const actDate = sub.activatedAt ? new Date(sub.activatedAt).toLocaleDateString('en-KE') : new Date().toLocaleDateString('en-KE');
        const expDate = sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString('en-KE') : 'Active';

        const [detailsPdf, receiptPdf] = await Promise.all([
          generateStoreDetailsPdfWithQr({
            storeNumber: storeNum,
            storeName: ownedStore.name,
            ownerName: targetUser.displayName || ownedStore.ownerEmail?.split('@')[0] || ownedStore.name,
            storeUrl: directStoreUrl,
            storeEmail: ownedStore.ownerEmail || targetUser.email,
            contactPhone: ownedStore.contactPhone || targetUser.phone || '',
            contactEmail: ownedStore.contactEmail || ownedStore.ownerEmail || targetUser.email,
            activationDate: actDate,
            expiryDate: expDate,
            planName: sub.planName || sub.plan || 'Store Plan',
            qrCodeDataUrl: qrImg || undefined,
          }),
          generatePaymentReceiptPdfWithQr({
            receiptNo: sub.mpesaReceipt || storeNum,
            storeName: ownedStore.name,
            storeNumber: storeNum,
            ownerName: targetUser.displayName || ownedStore.name,
            ownerEmail: ownedStore.ownerEmail || targetUser.email,
            payerPhone: ownedStore.contactPhone || targetUser.phone || '0700000000',
            planName: sub.planName || sub.plan || 'Store Plan',
            amount: Number(sub.monthlyFee ?? 0),
            paidAt: actDate,
            expiresAt: expDate,
            storeUrl: directStoreUrl,
            qrCodeDataUrl: qrImg || undefined,
          }),
        ]);
        const licenseData = getStoreLicenseData(ownedStore, origin, licQr || qrImg || undefined);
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

      const res = await apiResendAccountDetailsEmail({
        targetUid: targetUser.uid,
        recipientEmail: targetUser.email,
        attachments,
      });
      onShowToast(res.message);
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to resend account details email.');
    } finally {
      setAdminResendingUserEmailUid(null);
    }
  };

  const handleAdminSendUserDailyReport = async (targetUser: UserProfile) => {
    setAdminSendingUserReportUid(targetUser.uid);
    try {
      const res = await apiSendDailySalesReport({ targetUid: targetUser.uid });
      onShowToast(res.message);
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to send daily sales & commission report.');
    } finally {
      setAdminSendingUserReportUid(null);
    }
  };

  const handleExportOrdersCsv = () => {
    if (filteredOrders.length === 0) {
      onShowToast('No orders found to export.');
      return;
    }
    const headers = [
      'Order ID',
      'Date',
      'Customer Email',
      'Purchase Type',
      'Recipient Phone',
      'Payment Phone',
      'Bundle Name',
      'Carrier',
      'Category',
      'Amount (KSh)',
      'Discount (KSh)',
      'Status',
      'M-Pesa Reference',
      'Store'
    ];
    const rows = filteredOrders.map((o) => [
      `"${o.id}"`,
      `"${o.createdAt?.seconds ? new Date(o.createdAt.seconds * 1000).toLocaleString() : 'Recent'}"`,
      `"${o.userEmail || 'Guest'}"`,
      `"${o.purchaseType}"`,
      `"${o.recipientPhone}"`,
      `"${o.payerPhone}"`,
      `"${(o.bundleName || '').replace(/"/g, '""')}"`,
      `"${o.network}"`,
      `"${o.category}"`,
      o.amount,
      o.discountAmount || 0,
      `"${o.status}"`,
      `"${o.mpesaRef || 'Pending STK'}"`,
      `"${o.storeName || 'Main Marketplace'}"`
    ]);
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `vidziko_orders_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    onShowToast(`Exported ${filteredOrders.length} orders to CSV successfully!`);
  };

  const handleDeleteStore = async (storeId: string, name: string) => {
    if (confirm(`Are you sure you want to delete store "${name}"? This removes its storefront and recorded sales from the main admin.`)) {
      try {
        await deleteStore(storeId);
        onShowToast(`Store "${name}" deleted.`);
      } catch (err: any) {
        onShowToast('Delete store error: ' + err.message);
      }
    }
  };

  const handleToggleSuspendStore = async (s: Store) => {
    const isSuspended = s.subscription?.status === 'suspended' || s.active === false;
    const newStatus = isSuspended ? 'active' : 'suspended';
    const newActive = isSuspended;
    if (confirm(`${isSuspended ? 'Activate / Unsuspend' : 'Suspend'} store "${s.name}"?`)) {
      try {
        await updateStore(s.id, {
          active: newActive,
          subscription: {
            ...s.subscription,
            status: newStatus,
          },
        });
        onShowToast(`Store "${s.name}" is now ${newStatus}.`);
      } catch (err: any) {
        onShowToast('Store update error: ' + err.message);
      }
    }
  };

  const handleToggleVerifyStore = async (s: Store) => {
    const newVerified = !s.verified;
    try {
      await updateStore(s.id, {
        verified: newVerified,
        verifiedAt: newVerified ? new Date().toISOString() : null,
        active: newVerified ? true : s.active,
        subscription: {
          ...s.subscription,
          status: newVerified ? 'active' : s.subscription?.status || 'pending',
        },
      });
      onShowToast(`Store "${s.name}" marked as ${newVerified ? 'Verified & Active' : 'Unverified'}.`);
    } catch (err: any) {
      onShowToast('Verification update error: ' + err.message);
    }
  };

  // Store Owner Subscription Plan Actions (Admin Add/Edit/Delete)
  const handleOpenAddPlan = () => {
    const nextOrder =
      subscriptionPlans.length > 0
        ? Math.max(...subscriptionPlans.map((p) => (Number.isFinite(Number(p.order)) ? Number(p.order) : 0))) + 1
        : 1;
    setEditingPlanOriginalId(null);
    setEditingPlan({
      id: '',
      name: '',
      price: 1500,
      period: 'per month',
      durationDays: 30,
      features: ['Earns 100% full product commission', 'Custom Store URL link', 'Central M-Pesa processing'],
      active: true,
      popular: false,
      order: nextOrder,
    });
    setPlanPriceInput('1500');
    setPlanDurationInput('30');
    setPlanOrderInput(String(nextOrder));
    setFeaturesInput('Earns 100% full product commission\nCustom Store URL link\nCentral M-Pesa processing');
    setPlanModalOpen(true);
  };

  const handleOpenEditPlan = (plan: SubscriptionPlanItem) => {
    setEditingPlanOriginalId(plan.id);
    setEditingPlan({ ...plan });
    setPlanPriceInput(String(plan.price ?? 0));
    setPlanDurationInput(String(plan.durationDays ?? 30));
    setPlanOrderInput(String(Number.isFinite(Number(plan.order)) ? Number(plan.order) : 1));
    setFeaturesInput(plan.features?.join('\n') || '');
    setPlanModalOpen(true);
  };

  const handleSavePlanSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPlan || !editingPlan.name?.trim()) {
      onShowToast('Please enter a package name.');
      return;
    }
    const parsedPrice = planPriceInput.trim() === '' ? 0 : Number(planPriceInput.trim());
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      onShowToast('Please enter a valid non-negative price (KSh).');
      return;
    }
    const parsedDuration = planDurationInput.trim() === '' ? 30 : Math.round(Number(planDurationInput.trim()));
    if (!Number.isFinite(parsedDuration) || parsedDuration < 1) {
      onShowToast('Duration must be at least 1 day.');
      return;
    }
    const parsedOrder = planOrderInput.trim() === '' ? 1 : Number(planOrderInput.trim());
    const finalOrder = Number.isFinite(parsedOrder) ? parsedOrder : 1;

    setSavingPlan(true);
    try {
      const parsedFeatures = featuresInput
        .split('\n')
        .map((f) => f.trim())
        .filter((f) => f.length > 0);

      const generatedId = editingPlan.id?.trim()
        ? editingPlan.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '')
        : editingPlan.name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');

      await saveSubscriptionPlan({
        id: generatedId || `plan_${Date.now()}`,
        originalId: editingPlanOriginalId || undefined,
        name: editingPlan.name.trim(),
        price: Math.round(parsedPrice * 100) / 100,
        period: (editingPlan.period ?? '').trim() || 'per month',
        durationDays: Math.min(3650, Math.max(1, parsedDuration)),
        features: parsedFeatures.length > 0 ? parsedFeatures : ['Custom store access'],
        active: editingPlan.active !== false,
        popular: !!editingPlan.popular,
        order: finalOrder,
      });

      onShowToast(`Subscription package "${editingPlan.name.trim()}" saved successfully!`);
      setPlanModalOpen(false);
      setEditingPlan(null);
      setEditingPlanOriginalId(null);
    } catch (err: any) {
      onShowToast('Plan save error: ' + err.message);
    } finally {
      setSavingPlan(false);
    }
  };

  const handleDeletePlan = async (planId: string, name: string) => {
    if (confirm(`Delete subscription package "${name}"? Store owners will no longer be able to select this package when creating or renewing stores.`)) {
      try {
        await deleteSubscriptionPlan(planId);
        onShowToast(`Subscription package "${name}" deleted.`);
      } catch (err: any) {
        onShowToast('Delete plan error: ' + err.message);
      }
    }
  };

  const handleRestoreDefaultPlans = async () => {
    if (!confirm('Restore the default store owner subscription packages (Free, Starter, Professional, Enterprise)? Existing custom packages will stay intact unless they share the same ID.')) {
      return;
    }
    setRestoringDefaultPlans(true);
    try {
      await restoreDefaultSubscriptionPlans();
      onShowToast('Default store subscription packages restored.');
    } catch (err: any) {
      onShowToast('Restore defaults error: ' + (err?.message || 'Error'));
    } finally {
      setRestoringDefaultPlans(false);
    }
  };

  const handleSaveBundleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingBundle || !editingBundle.name || editingBundle.price === undefined) return;
    try {
      const selectedCatId = (editingBundle.offerCategory || 'bingwa') as OfferCategory;
      const matchedCat = OFFER_CATEGORIES.find((c) => c.id === selectedCatId) || OFFER_CATEGORIES[0];
      const netKey = (editingBundle.network || 'saf') as NetworkKey;
      const carrierDisplay = netKey === 'air' ? 'Airtel' : netKey === 'tel' ? 'Telkom' : 'Safaricom';
      const resolvedStoreId =
        editingBundle.storeId === 'main' || !editingBundle.storeId ? null : editingBundle.storeId;
      const matchedStore = resolvedStoreId ? stores.find((s) => s.id === resolvedStoreId) : null;

      await saveBundle({
        ...editingBundle,
        price: Number(editingBundle.price),
        ...(isSuperAdminAccount && editingBundle.commission !== undefined
          ? { commission: Math.max(0, Number(editingBundle.commission) || 0) }
          : {}),
        offerCategory: selectedCatId,
        tag: editingBundle.tag?.trim() || matchedCat.label,
        network: netKey,
        networkName: carrierDisplay,
        storeId: resolvedStoreId,
        storeOwnerUid: matchedStore ? matchedStore.ownerUid : (editingBundle.storeOwnerUid || user?.uid || null),
      });
      onShowToast('Product offer saved to database successfully!');
      setBundleModalOpen(false);
      setEditingBundle(null);
    } catch (err: any) {
      onShowToast('Save error: ' + err.message);
    }
  };

  const handleDeleteBundle = async (bundleId: string) => {
    if (confirm('Delete this bundle? It will be removed from the public shop.')) {
      try {
        await deleteBundle(bundleId);
        onShowToast('Bundle deleted.');
      } catch (err: any) {
        onShowToast('Delete error: ' + err.message);
      }
    }
  };

  const handleSaveRoleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRole || !editingRole.roleId || !editingRole.name) return;
    try {
      await saveRole(editingRole);
      onShowToast(`Role "${editingRole.name}" updated successfully!`);
      setRoleModalOpen(false);
      setEditingRole(null);
    } catch (err: any) {
      onShowToast('Role save error: ' + err.message);
    }
  };

  const handleBroadcastEmailSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!broadcastSubject.trim() || !broadcastMessage.trim()) {
      onShowToast('Please enter both an email subject and your message.');
      return;
    }
    const customList =
      broadcastTarget === 'custom'
        ? broadcastCustomEmails
            .split(/[,;\n\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    if (broadcastTarget === 'custom' && (!customList || customList.length === 0)) {
      onShowToast('Enter at least one recipient email address.');
      return;
    }

    setSendingBroadcast(true);
    setBroadcastResult(null);
    try {
      const res = await apiAdminBroadcastEmail({
        audience: broadcastTarget,
        subject: broadcastSubject.trim(),
        message: broadcastMessage.trim(),
        cardColor: broadcastCardColor,
        customEmails: customList,
      });
      setBroadcastResult({
        sentCount: res.sentCount,
        totalRecipients: res.totalRecipients,
        failedCount: res.failedCount,
        message: res.message,
      });
      onShowToast(res.message);
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to send broadcast emails.');
    } finally {
      setSendingBroadcast(false);
    }
  };

  const handleHubLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      onShowToast('Hub logo image must be under 2MB.');
      return;
    }
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext || '')) {
      onShowToast('Only PNG, JPG, JPEG, WEBP, and GIF files are allowed.');
      return;
    }
    setUploadingHubLogo(true);
    const reader = new FileReader();
    reader.onload = () => {
      setContentForm((prev) => ({ ...prev, storeLogoUrl: reader.result as string }));
      setUploadingHubLogo(false);
      onShowToast('Main store logo loaded! Click "Save All Changes" to apply.');
    };
    reader.onerror = () => {
      setUploadingHubLogo(false);
      onShowToast('Failed to read image file.');
    };
    reader.readAsDataURL(file);
  };

  const handleSaveContent = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await updateSiteSettings(contentForm);
      onShowToast('Frontend site settings updated! Changes are now live.');
    } catch (err: any) {
      onShowToast('Settings update error: ' + err.message);
    }
  };

  const handleAdminActivateStore = async (s: Store) => {
    if (confirm(`Activate store "${s.name}" without payment? The store will immediately become live and accessible to all visitors at /?store=${s.slug}.`)) {
      try {
        const res = await adminActivateStore(s.id);
        onShowToast(res.message);
      } catch (err: any) {
        onShowToast('Activation error: ' + err.message);
      }
    }
  };

  const handleInspectStore = (s: Store) => {
    setActiveStoreSlug(s.slug);
    const url = new URL(window.location.href);
    url.searchParams.set('store', s.slug);
    window.history.pushState({}, '', url.toString());
    onClose(); // Instantly close admin dashboard so the store opens in front of the admin
    onShowToast(`Opened store inspection for "${s.name}" (?store=${s.slug})`);
  };

  const handleTriggerExternalSync = async () => {
    setIsSyncingExternal(true);
    try {
      const res = await fetchAndSyncExternalBundles(
        syncEndpointUrl,
        syncAuthType,
        syncAuthToken
      );
      if (res.success) {
        onShowToast(res.message);
      } else {
        onShowToast('Sync notice: ' + res.message);
      }
    } catch (err: any) {
      onShowToast('Sync failure: ' + err.message);
    } finally {
      setIsSyncingExternal(false);
    }
  };

  const handleSaveExternalSyncSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await saveExternalSyncConfig({
        enabled: true,
        providerName: 'External Telecom Supplier',
        endpointUrl: syncEndpointUrl,
        authType: syncAuthType,
        apiKeyOrToken: syncAuthToken,
        syncInterval: 'Daily',
      });
      onShowToast('External sync settings saved!');
    } catch (err: any) {
      onShowToast('Error saving sync configuration: ' + err.message);
    }
  };

  const handleInspectExternalFeed = async () => {
    setIsInspecting(true);
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (syncAuthType === 'bearer' && syncAuthToken) {
        headers['Authorization'] = `Bearer ${syncAuthToken.trim()}`;
      } else if (syncAuthType === 'api_key' && syncAuthToken) {
        headers['X-API-Key'] = syncAuthToken.trim();
      }
      const res = await fetch(syncEndpointUrl, { headers });
      const data = await res.json().catch(() => ({ success: false, status: res.status, message: `Non-JSON response (HTTP ${res.status})` }));
      setInspectModalData({ url: syncEndpointUrl, data });
      onShowToast('Remote feed response received successfully!');
    } catch (err: any) {
      // If direct fetch fails due to CORS, provide informative fallback inspection
      setInspectModalData({
        url: syncEndpointUrl,
        data: {
          notice: 'Direct browser CORS restriction prevented raw inspection; backend sync pipeline uses standard HTTP streaming.',
          hint: 'Select the Local Carrier Wholesale Feed preset (/api/v1/external-sync/sample-feed) to test live data pulling without CORS restrictions.',
          error: err.message,
        },
      });
      onShowToast('Notice: Cross-origin browser preview restriction. Backend sync uses direct HTTP.');
    } finally {
      setIsInspecting(false);
    }
  };

  const handleRunApiSandbox = async () => {
    setIsTestingApi(true);
    setSandboxResponse(null);
    setSandboxStatus(null);
    setSandboxTime(null);
    const start = performance.now();
    try {
      const headers: Record<string, string> = {
        'Accept': 'application/json',
      };
      if (sandboxKey) {
        headers['Authorization'] = `Bearer ${sandboxKey.trim()}`;
      }
      if (sandboxMethod === 'POST') {
        headers['Content-Type'] = 'application/json';
      }

      const res = await fetch(sandboxEndpoint, {
        method: sandboxMethod,
        headers,
        body: sandboxMethod === 'POST' ? sandboxRequestBody : undefined,
      });

      const elapsed = Math.round(performance.now() - start);
      setSandboxTime(elapsed);
      setSandboxStatus(res.status);
      const data = await res.json().catch(() => ({ error: 'Invalid JSON response', status: res.status }));
      setSandboxResponse(data);
      onShowToast(`HTTP ${res.status} returned in ${elapsed}ms`);
    } catch (err: any) {
      const elapsed = Math.round(performance.now() - start);
      setSandboxTime(elapsed);
      setSandboxStatus(0);
      setSandboxResponse({ error: 'Request Exception', message: err.message });
      onShowToast('Request error: ' + err.message);
    } finally {
      setIsTestingApi(false);
    }
  };

  // Analytics Metrics
  const totalRevenue = orders
    .filter((o) => o.status === 'completed')
    .reduce((sum, o) => sum + (o.amount || 0), 0);
  const pendingUsersCount = allUsers.filter((u) => u.status === 'pending').length;
  const completedOrdersCount = orders.filter((o) => o.status === 'completed').length;

  const filteredUsers = allUsers.filter((u) => {
    if (userFilter === 'store_owner') {
      const hasOwnedStore = stores.some(
        (s) =>
          s.ownerUid === u.uid ||
          (u.email && s.ownerEmail?.toLowerCase() === u.email.toLowerCase())
      );
      if (u.role !== 'store_owner' && u.accountIntent !== 'store_owner' && !hasOwnedStore) {
        return false;
      }
    } else if (userFilter === 'admin') {
      if (u.role !== 'admin' && u.role !== 'super_admin' && u.role !== 'manager' && !u.customPermissions?.approve_users) {
        return false;
      }
    } else if (userFilter !== 'all' && u.status !== userFilter) {
      return false;
    }
    if (userSearch) {
      const q = userSearch.toLowerCase();
      return (
        u.email?.toLowerCase().includes(q) ||
        u.phone?.toLowerCase().includes(q) ||
        u.displayName?.toLowerCase().includes(q) ||
        u.uid?.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const adminOfferPool = allBundles.length > 0 ? allBundles : bundles;
  const filteredAdminBundles = adminOfferPool.filter((b) => {
    if (bundleScopeFilter === 'main' && !isMainStoreOffer(b)) return false;
    if (bundleScopeFilter === 'stores' && isMainStoreOffer(b)) return false;
    if (bundleCategoryFilter !== 'all' && b.category !== bundleCategoryFilter) return false;
    if (bundleSearch.trim()) {
      const q = bundleSearch.toLowerCase();
      return (
        b.name?.toLowerCase().includes(q) ||
        b.networkName?.toLowerCase().includes(q) ||
        b.tag?.toLowerCase().includes(q) ||
        b.validity?.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const filteredOrders = orders.filter((o) => {
    if (orderStatusFilter !== 'all' && o.status !== orderStatusFilter) return false;
    if (orderSearch) {
      const q = orderSearch.toLowerCase();
      return (
        o.recipientPhone?.includes(q) ||
        o.payerPhone?.includes(q) ||
        o.bundleName?.toLowerCase().includes(q) ||
        o.mpesaRef?.toLowerCase().includes(q) ||
        o.id?.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const filteredReviews = reviews.filter((r) => {
    if (reviewStatusFilter === 'visible' && r.hidden) return false;
    if (reviewStatusFilter === 'hidden' && !r.hidden) return false;
    if (reviewNetworkFilter !== 'all' && r.network !== reviewNetworkFilter) return false;
    if (reviewStarFilter !== 'all' && r.rating !== Number(reviewStarFilter)) return false;
    if (reviewSearch.trim()) {
      const q = reviewSearch.toLowerCase();
      return (
        r.userName?.toLowerCase().includes(q) ||
        r.userEmail?.toLowerCase().includes(q) ||
        r.bundleName?.toLowerCase().includes(q) ||
        r.comment?.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const hiddenReviewsCount = reviews.filter((r) => r.hidden).length;
  const visibleReviewsCount = reviews.filter((r) => !r.hidden).length;
  const avgRatingOverall = reviews.length > 0
    ? (reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(1)
    : '5.0';

  const handleToggleHideReview = async (reviewId: string, currentHidden: boolean) => {
    try {
      await toggleHideReview(reviewId, !currentHidden);
      onShowToast(currentHidden ? 'Review is now visible to customers.' : 'Review has been hidden from customers.');
    } catch (err: any) {
      onShowToast('Error toggling visibility: ' + err.message);
    }
  };

  const handleDeleteReview = async (reviewId: string) => {
    if (confirm('Permanently delete this customer review? This cannot be undone.')) {
      try {
        await deleteReview(reviewId);
        onShowToast('Review permanently deleted.');
      } catch (err: any) {
        onShowToast('Error deleting review: ' + err.message);
      }
    }
  };

  // === SALES REPORTING & CLEAR SALES HELPERS ===
  const getOrderDate = (o: Order): Date | null => {
    const raw = o.createdAt;
    if (!raw) return null;
    if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
    if (typeof raw?.toDate === 'function') {
      const d = raw.toDate();
      return isNaN(d.getTime()) ? null : d;
    }
    if (typeof raw?.seconds === 'number') {
      return new Date(raw.seconds * 1000);
    }
    if (typeof raw === 'number' || typeof raw === 'string') {
      const d = new Date(raw);
      return isNaN(d.getTime()) ? null : d;
    }
    return null;
  };

  const isMainStoreOrder = (o: Order) => !o.storeId || o.storeId === 'main';

  const getOrdersByScope = (scope: string): Order[] => {
    if (scope === 'all') return orders;
    if (scope === 'main') return orders.filter(isMainStoreOrder);
    return orders.filter((o) => o.storeId === scope);
  };

  const computePeriodStats = (orderList: Order[]) => {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    const startOfWeek = startOfToday - 6 * 86400000; // Last 7 days including today
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime();
    const startOfYear = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0).getTime();

    let daily = 0, weekly = 0, monthly = 0, yearly = 0, totalAllTime = 0;
    let dailyCount = 0, weeklyCount = 0, monthlyCount = 0, yearlyCount = 0, totalAllCount = 0;

    for (const o of orderList) {
      if (o.status !== 'completed') continue;
      const amt = Number(o.amount) || 0;
      totalAllTime += amt;
      totalAllCount += 1;

      const d = getOrderDate(o);
      if (!d) continue;
      const t = d.getTime();
      if (t >= startOfToday) {
        daily += amt;
        dailyCount += 1;
      }
      if (t >= startOfWeek) {
        weekly += amt;
        weeklyCount += 1;
      }
      if (t >= startOfMonth) {
        monthly += amt;
        monthlyCount += 1;
      }
      if (t >= startOfYear) {
        yearly += amt;
        yearlyCount += 1;
      }
    }

    return {
      daily,
      weekly,
      monthly,
      yearly,
      totalAllTime,
      dailyCount,
      weeklyCount,
      monthlyCount,
      yearlyCount,
      totalAllCount,
    };
  };

  const parseLocalDayStart = (dateStr: string): number | null => {
    if (!dateStr) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    if (!y || !m || !d) return null;
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  };

  const parseLocalDayEnd = (dateStr: string): number | null => {
    if (!dateStr) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    if (!y || !m || !d) return null;
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  };

  const applyDatePreset = (preset: 'today' | 'yesterday' | 'week' | 'month' | 'year') => {
    const now = new Date();
    if (preset === 'today') {
      const str = formatLocalDateInput(now);
      setSalesStartDate(str);
      setSalesEndDate(str);
    } else if (preset === 'yesterday') {
      const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      const str = formatLocalDateInput(yest);
      setSalesStartDate(str);
      setSalesEndDate(str);
    } else if (preset === 'week') {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
      setSalesStartDate(formatLocalDateInput(start));
      setSalesEndDate(formatLocalDateInput(now));
    } else if (preset === 'month') {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      setSalesStartDate(formatLocalDateInput(start));
      setSalesEndDate(formatLocalDateInput(now));
    } else if (preset === 'year') {
      const start = new Date(now.getFullYear(), 0, 1);
      setSalesStartDate(formatLocalDateInput(start));
      setSalesEndDate(formatLocalDateInput(now));
    }
  };

  const salesTabScopedOrders = getOrdersByScope(salesStoreFilter);
  const salesTabPeriodStats = computePeriodStats(salesTabScopedOrders);
  const mainStoreStats = computePeriodStats(orders.filter(isMainStoreOrder));

  const customRangeStartMs = parseLocalDayStart(salesStartDate);
  const customRangeEndMs = parseLocalDayEnd(salesEndDate);

  const customRangeOrders = salesTabScopedOrders.filter((o) => {
    if (salesStatusFilter === 'completed' && o.status !== 'completed') return false;
    const d = getOrderDate(o);
    if (!d) return false;
    const ms = d.getTime();
    if (customRangeStartMs !== null && ms < customRangeStartMs) return false;
    if (customRangeEndMs !== null && ms > customRangeEndMs) return false;
    return true;
  });

  const customRangeCompletedOrders = customRangeOrders.filter((o) => o.status === 'completed');
  const customRangeRevenue = customRangeCompletedOrders.reduce((sum, o) => sum + (Number(o.amount) || 0), 0);

  // Build daily sales volume & revenue time-series over [salesStartDate, salesEndDate]
  const dailyTrendData = (() => {
    const bucketMap = new Map<
      string,
      {
        dateKey: string;
        label: string;
        fullDate: string;
        revenue: number;
        mainRevenue: number;
        storesRevenue: number;
        volume: number;
      }
    >();

    const toKey = (d: Date) => formatLocalDateInput(d);
    const toShortLabel = (d: Date) =>
      d.toLocaleDateString('en-KE', { month: 'short', day: 'numeric' });
    const toFullLabel = (d: Date) =>
      d.toLocaleDateString('en-KE', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

    if (customRangeStartMs !== null && customRangeEndMs !== null && customRangeStartMs <= customRangeEndMs) {
      const startD = new Date(customRangeStartMs);
      const endD = new Date(customRangeEndMs);
      const daySpan = Math.floor((customRangeEndMs - customRangeStartMs) / 86400000) + 1;
      if (daySpan <= 366) {
        const cursor = new Date(startD.getFullYear(), startD.getMonth(), startD.getDate());
        const limitDate = new Date(endD.getFullYear(), endD.getMonth(), endD.getDate());
        while (cursor.getTime() <= limitDate.getTime()) {
          const key = toKey(cursor);
          bucketMap.set(key, {
            dateKey: key,
            label: toShortLabel(cursor),
            fullDate: toFullLabel(cursor),
            revenue: 0,
            mainRevenue: 0,
            storesRevenue: 0,
            volume: 0,
          });
          cursor.setDate(cursor.getDate() + 1);
        }
      }
    }

    for (const o of customRangeOrders) {
      const d = getOrderDate(o);
      if (!d) continue;
      const key = toKey(d);
      if (!bucketMap.has(key)) {
        bucketMap.set(key, {
          dateKey: key,
          label: toShortLabel(d),
          fullDate: toFullLabel(d),
          revenue: 0,
          mainRevenue: 0,
          storesRevenue: 0,
          volume: 0,
        });
      }
      const bucket = bucketMap.get(key)!;
      bucket.volume += 1;
      if (o.status === 'completed') {
        const amt = Number(o.amount) || 0;
        bucket.revenue += amt;
        if (isMainStoreOrder(o)) {
          bucket.mainRevenue += amt;
        } else {
          bucket.storesRevenue += amt;
        }
      }
    }

    return Array.from(bucketMap.values()).sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  })();

  const dailyAvgRevenue =
    dailyTrendData.length > 0 ? Math.round(customRangeRevenue / dailyTrendData.length) : 0;

  const peakDayEntry = dailyTrendData.reduce<{
    label: string;
    fullDate: string;
    revenue: number;
    volume: number;
  } | null>((best, cur) => {
    if (!best) return cur;
    if (cur.revenue > best.revenue) return cur;
    if (cur.revenue === best.revenue && cur.volume > best.volume) return cur;
    return best;
  }, null);

  // Store-by-store Revenue & Order Volume comparison across the selected date range
  const storeComparisonData = (() => {
    const rangeAllOrders = orders.filter((o) => {
      if (salesStatusFilter === 'completed' && o.status !== 'completed') return false;
      const d = getOrderDate(o);
      if (!d) return false;
      const ms = d.getTime();
      if (customRangeStartMs !== null && ms < customRangeStartMs) return false;
      if (customRangeEndMs !== null && ms > customRangeEndMs) return false;
      return true;
    });

    const rows: { name: string; fullName: string; revenue: number; volume: number }[] = [];
    const mainOrders = rangeAllOrders.filter(isMainStoreOrder);
    const mainRev = mainOrders
      .filter((o) => o.status === 'completed')
      .reduce((s, o) => s + (Number(o.amount) || 0), 0);
    const mainTitle = siteSettings?.title || 'Main Store';
    rows.push({
      name: mainTitle.length > 16 ? `${mainTitle.slice(0, 15)}…` : mainTitle,
      fullName: `${mainTitle} (Main Store)`,
      revenue: mainRev,
      volume: mainOrders.length,
    });

    for (const st of stores) {
      const stOrders = rangeAllOrders.filter((o) => o.storeId === st.id);
      const stRev = stOrders
        .filter((o) => o.status === 'completed')
        .reduce((s, o) => s + (Number(o.amount) || 0), 0);
      if (stRev > 0 || stOrders.length > 0 || salesStoreFilter === st.id) {
        rows.push({
          name: st.name.length > 16 ? `${st.name.slice(0, 15)}…` : st.name,
          fullName: st.name,
          revenue: stRev,
          volume: stOrders.length,
        });
      }
    }

    return rows.sort((a, b) => b.revenue - a.revenue).slice(0, 10);
  })();

  const getScopeLabel = (scope: string) => {
    if (scope === 'all') return 'All System Stores (Main + Independent)';
    if (scope === 'main') return siteSettings?.title || 'Main Store (Super Admin Hub)';
    const matched = stores.find((s) => s.id === scope);
    return matched ? `${matched.name} (${matched.ownerEmail || matched.slug})` : 'Selected Store';
  };

  const handleGenerateSalesPdf = () => {
    const reportData: SalesReportData = {
      reportTitle: 'VIDZIKO SALES AUDIT REPORT',
      storeScope: getScopeLabel(salesStoreFilter),
      dateRange: `${salesStartDate || 'Beginning'} to ${salesEndDate || 'Today'}`,
      generatedAt: new Date().toLocaleString('en-KE'),
      totalOrders: customRangeOrders.length,
      completedOrders: customRangeCompletedOrders.length,
      totalRevenue: customRangeRevenue,
      orders: customRangeOrders.map((o) => {
        const d = getOrderDate(o);
        const storeObj = o.storeId && o.storeId !== 'main' ? stores.find((st) => st.id === o.storeId) : null;
        return {
          date: d ? d.toLocaleString('en-KE', { dateStyle: 'short', timeStyle: 'short' }) : 'Recent',
          storeName: o.storeName || storeObj?.name || siteSettings?.title || 'Main Store',
          phone: o.recipientPhone || o.payerPhone || 'N/A',
          bundleName: o.bundleName || 'Data Bundle',
          amount: Number(o.amount) || 0,
          status: o.status || 'pending',
          receipt: o.mpesaRef || o.id.slice(0, 10).toUpperCase(),
        };
      }),
    };

    const doc = generateSalesReportPdf(reportData);
    const safeScope =
      salesStoreFilter === 'all'
        ? 'All_System'
        : salesStoreFilter === 'main'
        ? 'Main_Store'
        : (stores.find((s) => s.id === salesStoreFilter)?.slug || 'Store');
    doc.save(`Sales_Report_${safeScope}_${salesStartDate}_to_${salesEndDate}.pdf`);
    onShowToast(`Sales PDF Report generated (${customRangeOrders.length} transactions)!`);
  };

  const openClearSalesPrompt = (target: 'all' | 'main' | string) => {
    const matchedOrders = getOrdersByScope(target);
    const revenueAmount = matchedOrders
      .filter((o) => o.status === 'completed')
      .reduce((sum, o) => sum + (Number(o.amount) || 0), 0);

    if (target === 'all') {
      setClearSalesConfirm({
        target: 'all',
        title: 'Clear ALL System Sales',
        description:
          'This will permanently delete ALL sales and transaction records across the entire platform (Main Store + all Store Owner storefronts) and reset all store ledgers to KSh 0.',
        orderCount: matchedOrders.length,
        revenueAmount,
      });
    } else if (target === 'main') {
      setClearSalesConfirm({
        target: 'main',
        title: 'Clear Main Store Sales',
        description: `This will permanently delete all sales and transaction records belonging to your Main Store (${siteSettings?.title || 'Bingwa Data Solutions'}). Independent store owner sales will remain untouched.`,
        orderCount: matchedOrders.length,
        revenueAmount,
      });
    } else {
      const storeObj = stores.find((s) => s.id === target);
      if (!storeObj) {
        onShowToast('Please select a store first.');
        return;
      }
      setClearSalesConfirm({
        target: storeObj.id,
        title: `Clear Sales for "${storeObj.name}"`,
        description: `This will permanently delete all sales and transaction records for "${storeObj.name}" (Owner: ${storeObj.ownerEmail || storeObj.contactPhone}) and reset its sales ledger to KSh 0.`,
        orderCount: matchedOrders.length,
        revenueAmount,
      });
    }
  };

  const handleConfirmClearSales = async () => {
    if (!clearSalesConfirm) return;
    setIsClearingSales(true);
    try {
      const res = await clearSales(clearSalesConfirm.target);
      onShowToast(
        `Cleared ${res.count} transaction records (KSh ${res.totalAmount.toLocaleString()}) successfully.`
      );
      setClearSalesConfirm(null);
    } catch (err: any) {
      onShowToast('Error clearing sales: ' + (err.message || 'Failed'));
    } finally {
      setIsClearingSales(false);
    }
  };

  return (
    <div className="w-full min-h-[calc(100vh-4rem)] bg-white flex flex-col">
      <div className="w-full flex-1 bg-white flex flex-col">
        {/* Admin Header */}
        <div className="bg-[#151a20] text-white px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-3 border-b border-gray-800">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-colors cursor-pointer"
              title="Back to Store"
            >
              <ArrowLeft className="w-4 h-4" />
              <span className="hidden sm:inline">Back to Store</span>
            </button>
            <div className="h-10 w-10 rounded-xl bg-[#0a9f35] text-white flex items-center justify-center font-black shrink-0">
              <Sliders className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg sm:text-xl font-black tracking-tight text-white">
                  Vidziko Centralized Admin Hub
                </h2>
                <span className="text-[10px] font-extrabold uppercase bg-emerald-500 text-white px-2 py-0.5 rounded-md">
                  Firebase Primary
                </span>
              </div>
              <p className="text-xs text-gray-400">
                Logged in as: <span className="text-emerald-400">{userProfile?.email || user?.email}</span> (
                {userProfile?.role || 'Super Admin'})
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={async () => {
                if (
                  confirm(
                    'Are you sure you want to WIPE all offers from the system? The public store will remain completely blank until you add new products.'
                  )
                ) {
                  try {
                    await wipeAllSystemContents();
                    onShowToast('All offers wiped clean from the database.');
                  } catch (err: any) {
                    onShowToast('Wipe error: ' + err.message);
                  }
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-red-600/90 hover:bg-red-600 text-white text-xs font-black transition-colors cursor-pointer border border-red-500"
              title="Wipe all offers from the system"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Wipe All Offers</span>
              <span className="sm:hidden">Wipe All</span>
            </button>
          </div>
        </div>

        {/* Tab Navigation */}
        <div className="flex bg-gray-900 px-6 overflow-x-auto border-b border-gray-800 space-x-1">
          <button
            onClick={() => {
              setActiveTab('users');
              setSelectedUserDetailUid(null);
            }}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'users'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Users className="w-4 h-4" />
            <span>Users & Approvals</span>
            {pendingUsersCount > 0 && (
              <span className="bg-amber-500 text-white text-[10px] font-black px-1.5 py-0.2 rounded-full">
                {pendingUsersCount}
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('roles')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'roles'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Key className="w-4 h-4" />
            <span>Roles & Permissions (RBAC)</span>
          </button>

          <button
            onClick={() => setActiveTab('bundles')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'bundles'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Package className="w-4 h-4" />
            <span>All Offers ({adminOfferPool.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('stores')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'stores'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <StoreIcon className="w-4 h-4 text-emerald-400" />
            <span>Stores & Ledger ({stores.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('wallets')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'wallets'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Wallet className="w-4 h-4 text-emerald-400" />
            <span>Wallets & Payouts</span>
          </button>

          <button
            onClick={() => setActiveTab('sales')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'sales'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <BarChart3 className="w-4 h-4 text-emerald-400" />
            <span>Sales Reports & Clearing</span>
          </button>

          {(isSuperAdminAccount || isAdmin) && (
            <button
              onClick={() => setActiveTab('broadcast')}
              className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
                activeTab === 'broadcast'
                  ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              <Mail className="w-4 h-4 text-emerald-400" />
              <span>Send Emails</span>
            </button>
          )}

          <button
            onClick={() => setActiveTab('reviews')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'reviews'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Star className="w-4 h-4 text-amber-400" />
            <span>Customer Reviews ({reviews.length})</span>
            {hiddenReviewsCount > 0 && (
              <span className="bg-amber-500 text-white text-[9px] font-black px-1.5 py-0.2 rounded-full">
                {hiddenReviewsCount} hidden
              </span>
            )}
          </button>

          <button
            onClick={() => setActiveTab('orders')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'orders'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <ShoppingBag className="w-4 h-4" />
            <span>Orders & Transactions ({orders.length})</span>
          </button>

          <button
            onClick={() => setActiveTab('content')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'content'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Edit2 className="w-4 h-4" />
            <span>Site Content & Texts</span>
          </button>

          <button
            onClick={() => setActiveTab('settings')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'settings'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Settings className="w-4 h-4 text-emerald-400" />
            <span>My Settings &amp; Logo</span>
          </button>

          <button
            onClick={() => setActiveTab('mpesa')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'mpesa'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <Smartphone className="w-4 h-4" />
            <span>M-Pesa &amp; Hosting Env</span>
          </button>

          <button
            onClick={() => setActiveTab('analytics')}
            className={`py-3 px-3.5 text-xs font-bold whitespace-nowrap flex items-center gap-2 transition-all cursor-pointer ${
              activeTab === 'analytics'
                ? 'text-[#0a9f35] border-b-2 border-[#0a9f35] bg-white/5'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            <TrendingUp className="w-4 h-4" />
            <span>Metrics & Health</span>
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-7 bg-[#f8fafc]">
          {/* TAB 1: USERS & APPROVALS */}
          {activeTab === 'users' && (() => {
            const selectedDetailUser = selectedUserDetailUid
              ? allUsers.find((usr) => usr.uid === selectedUserDetailUid) || null
              : null;

            if (selectedDetailUser) {
              const isDesignatedSuperAdmin = selectedDetailUser.uid === 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2';
              const userStores = stores.filter(
                (s) =>
                  s.ownerUid === selectedDetailUser.uid ||
                  (selectedDetailUser.email &&
                    (s.ownerEmail?.toLowerCase() === selectedDetailUser.email.toLowerCase() ||
                      s.contactEmail?.toLowerCase() === selectedDetailUser.email.toLowerCase()))
              );
              const staffStores = stores.filter(
                (s) =>
                  !userStores.some((us) => us.id === s.id) &&
                  s.staff?.some(
                    (st) =>
                      st.email?.toLowerCase() === selectedDetailUser.email?.toLowerCase() ||
                      st.id === selectedDetailUser.uid
                  )
              );
              const userWallet = adminWallets.find(
                (w) =>
                  w.uid === selectedDetailUser.uid ||
                  (selectedDetailUser.email && w.ownerEmail?.toLowerCase() === selectedDetailUser.email.toLowerCase()) ||
                  userStores.some((us) => us.id === w.storeId)
              );
              const userOrders = orders.filter(
                (o) =>
                  o.userId === selectedDetailUser.uid ||
                  (selectedDetailUser.email && o.userEmail?.toLowerCase() === selectedDetailUser.email.toLowerCase())
              );
              const completedUserOrders = userOrders.filter((o) => o.status === 'completed');
              const totalUserSpend = completedUserOrders.reduce((acc, o) => acc + Number(o.amount || 0), 0);
              const primaryRoleLabel = isDesignatedSuperAdmin
                ? 'super_admin'
                : userStores.length > 0
                ? 'Store Administrator (Store Scoped)'
                : selectedDetailUser.role || 'user';

              return (
                <div className="space-y-6 animate-in fade-in">
                  {/* Top Back & Quick Header */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 sm:p-5 rounded-2xl border border-gray-200 shadow-xs">
                    <div className="flex items-start sm:items-center gap-3">
                      <button
                        type="button"
                        onClick={() => setSelectedUserDetailUid(null)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-300 bg-gray-50 hover:bg-gray-100 text-xs font-extrabold text-gray-800 cursor-pointer shrink-0"
                      >
                        <ArrowLeft className="w-4 h-4" />
                        <span>Back to Users</span>
                      </button>
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-lg sm:text-xl font-black text-gray-900">
                            {selectedDetailUser.displayName || 'Unnamed User'}
                          </h3>
                          {isDesignatedSuperAdmin && (
                            <span className="text-[10px] font-black uppercase bg-[#0a9f35] text-white px-2.5 py-0.5 rounded-full">
                              Primary Super Admin
                            </span>
                          )}
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase ${
                              selectedDetailUser.status === 'approved'
                                ? 'bg-emerald-100 text-emerald-800'
                                : selectedDetailUser.status === 'pending'
                                ? 'bg-amber-100 text-amber-800'
                                : selectedDetailUser.status === 'suspended'
                                ? 'bg-purple-100 text-purple-800'
                                : 'bg-red-100 text-red-800'
                            }`}
                          >
                            {selectedDetailUser.status}
                          </span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-100 text-gray-700">
                            {primaryRoleLabel}
                          </span>
                        </div>
                        <p className="text-xs text-gray-500 font-mono mt-0.5">
                          {selectedDetailUser.email} • UID: {selectedDetailUser.uid}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setFocusedWalletUid(selectedDetailUser.uid);
                          setCreditUid(selectedDetailUser.uid);
                          setActiveTab('wallets');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-xs cursor-pointer"
                      >
                        <Wallet className="w-4 h-4" />
                        <span>Go to Wallet</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setFocusedStoreOwnerUid(selectedDetailUser.uid);
                          setActiveTab('stores');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-extrabold shadow-xs cursor-pointer"
                      >
                        <StoreIcon className="w-4 h-4" />
                        <span>View Stores Tab ({userStores.length})</span>
                      </button>
                    </div>
                  </div>

                  {/* Account Details + Account Management Controls */}
                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
                    {/* Complete Personal & Account Details Card */}
                    <div className="lg:col-span-2 bg-white rounded-2xl border border-gray-200 p-5 shadow-xs space-y-4">
                      <div className="flex items-center justify-between border-b border-gray-100 pb-3">
                        <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
                          <Users className="w-4 h-4 text-[#0a9f35]" />
                          <span>Complete Account &amp; Profile Details</span>
                        </h4>
                        <span className="text-[11px] font-mono text-gray-400">
                          ID: {(selectedDetailUser as { internalId?: string }).internalId || selectedDetailUser.uid.slice(0, 12)}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Full Name</div>
                          <div className="font-extrabold text-gray-900 mt-0.5">
                            {selectedDetailUser.displayName || 'Not set'}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Registered Email</div>
                          <div className="font-extrabold text-gray-900 font-mono mt-0.5 break-all">
                            {selectedDetailUser.email}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Phone Number</div>
                          <div className="font-extrabold text-gray-900 font-mono mt-0.5">
                            {selectedDetailUser.phone ? maskPhoneNumber(selectedDetailUser.phone) : 'Not configured'}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Role &amp; Account Intent</div>
                          <div className="font-extrabold text-gray-900 mt-0.5">
                            {primaryRoleLabel} ({selectedDetailUser.accountIntent || 'customer'})
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Account Verification</div>
                          <div className="font-extrabold text-[#0a9f35] mt-0.5">
                            {selectedDetailUser.emailVerified ? 'Email Verified (OTP Confirmed)' : 'Email Unverified'}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Orders &amp; Spend History</div>
                          <div className="font-extrabold text-gray-900 mt-0.5">
                            {completedUserOrders.length} completed / {userOrders.length} total (KSh {totalUserSpend.toLocaleString()})
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Auth Provider</div>
                          <div className="font-extrabold text-gray-900 mt-0.5 uppercase">
                            {(selectedDetailUser as { authProvider?: string }).authProvider || 'password'}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-100">
                          <div className="text-[10px] font-bold uppercase text-gray-400">Registration / Last Login</div>
                          <div className="font-bold text-gray-700 mt-0.5 text-[11px]">
                            Created:{' '}
                            {selectedDetailUser.createdAt?.seconds
                              ? new Date(selectedDetailUser.createdAt.seconds * 1000).toLocaleDateString('en-KE')
                              : 'Recent'}
                            {' • '}
                            Approved:{' '}
                            {selectedDetailUser.approvedAt?.seconds
                              ? new Date(selectedDetailUser.approvedAt.seconds * 1000).toLocaleDateString('en-KE')
                              : '—'}
                          </div>
                        </div>
                      </div>

                      {selectedDetailUser.rejectionReason && (
                        <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-800 font-semibold">
                          Rejection Note: {selectedDetailUser.rejectionReason}
                        </div>
                      )}
                      {selectedDetailUser.suspensionReason && (
                        <div className="p-3 rounded-xl bg-purple-50 border border-purple-200 text-xs text-purple-800 font-semibold">
                          Suspension Note: {selectedDetailUser.suspensionReason}
                        </div>
                      )}
                    </div>

                    {/* Account Actions & Communication Card */}
                    <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-xs space-y-3">
                      <h4 className="text-sm font-black text-gray-900 flex items-center gap-2 border-b border-gray-100 pb-3">
                        <UserCog className="w-4 h-4 text-indigo-600" />
                        <span>Manage User Account</span>
                      </h4>

                      <div className="space-y-2">
                        <button
                          type="button"
                          onClick={() => handleOpenEditUserContact(selectedDetailUser)}
                          className="w-full px-3.5 py-2.5 rounded-xl border border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-900 font-extrabold text-xs cursor-pointer flex items-center justify-center gap-2"
                        >
                          <Mail className="w-3.5 h-3.5" />
                          <span>Edit Login Email / Phone</span>
                        </button>

                        {selectedDetailUser.status === 'pending' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleOpenApproveModal(selectedDetailUser)}
                              className="w-full px-3.5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold text-xs cursor-pointer flex items-center justify-center gap-2"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>Approve &amp; Assign Role</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOpenRejectModal(selectedDetailUser)}
                              className="w-full px-3.5 py-2.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 font-bold text-xs cursor-pointer"
                            >
                              Reject Account
                            </button>
                          </>
                        )}

                        {selectedDetailUser.status === 'approved' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleOpenApproveModal(selectedDetailUser)}
                              className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-800 font-extrabold text-xs cursor-pointer flex items-center justify-center gap-2"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                              <span>Edit Role &amp; Permissions</span>
                            </button>
                            {!isDesignatedSuperAdmin && (
                              <div className="grid grid-cols-2 gap-2">
                                <button
                                  type="button"
                                  onClick={() => handleOpenSuspendModal(selectedDetailUser)}
                                  className="px-3 py-2 rounded-xl bg-purple-50 hover:bg-purple-100 text-purple-800 font-bold text-xs cursor-pointer flex items-center justify-center gap-1.5"
                                >
                                  <Ban className="w-3.5 h-3.5" />
                                  <span>Suspend</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenRejectModal(selectedDetailUser)}
                                  className="px-3 py-2 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 font-bold text-xs cursor-pointer"
                                >
                                  Reject
                                </button>
                              </div>
                            )}
                          </>
                        )}

                        {selectedDetailUser.status === 'suspended' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleActivateUser(selectedDetailUser)}
                              className="w-full px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs cursor-pointer flex items-center justify-center gap-2"
                            >
                              <Check className="w-3.5 h-3.5" />
                              <span>Activate / Restore Account</span>
                            </button>
                            {!isDesignatedSuperAdmin && (
                              <button
                                type="button"
                                onClick={() => handleOpenRejectModal(selectedDetailUser)}
                                className="w-full px-3.5 py-2 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 font-bold text-xs cursor-pointer"
                              >
                                Reject Account
                              </button>
                            )}
                          </>
                        )}

                        {selectedDetailUser.status === 'rejected' && (
                          <button
                            type="button"
                            onClick={() => handleOpenApproveModal(selectedDetailUser)}
                            className="w-full px-3.5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold text-xs cursor-pointer"
                          >
                            Approve / Restore Account
                          </button>
                        )}

                        <div className="pt-2 border-t border-gray-100 space-y-2">
                          <button
                            type="button"
                            disabled={adminResendingUserEmailUid === selectedDetailUser.uid}
                            onClick={() => handleAdminResendUserAccountEmail(selectedDetailUser)}
                            className="w-full px-3.5 py-2.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 font-extrabold text-xs cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50"
                          >
                            <Send className="w-3.5 h-3.5" />
                            <span>
                              {adminResendingUserEmailUid === selectedDetailUser.uid
                                ? 'Sending PDFs & Details...'
                                : 'Resend Account Details & PDFs'}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={adminSendingUserReportUid === selectedDetailUser.uid}
                            onClick={() => handleAdminSendUserDailyReport(selectedDetailUser)}
                            className="w-full px-3.5 py-2.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800 font-extrabold text-xs cursor-pointer flex items-center justify-center gap-2 disabled:opacity-50"
                          >
                            <BarChart3 className="w-3.5 h-3.5" />
                            <span>
                              {adminSendingUserReportUid === selectedDetailUser.uid
                                ? 'Sending Daily Report...'
                                : 'Send Daily Sales & Commission Report'}
                            </span>
                          </button>
                        </div>

                        {!isDesignatedSuperAdmin && (
                          <button
                            type="button"
                            onClick={() => handleDeleteUser(selectedDetailUser.uid, selectedDetailUser.email)}
                            className="w-full px-3.5 py-2 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 font-extrabold text-xs cursor-pointer flex items-center justify-center gap-1.5 mt-2"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Permanently Delete Account</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* User Wallet Card */}
                  <div className="bg-white rounded-2xl border border-emerald-200 p-5 shadow-xs">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-100">
                      <div>
                        <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
                          <Wallet className="w-4 h-4 text-[#0a9f35]" />
                          <span>Commission Wallet &amp; Payout Summary</span>
                        </h4>
                        <p className="text-[11px] text-gray-500">
                          Inspect balance, credit bonus commissions, or process M-Pesa withdrawal requests for this user.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setFocusedWalletUid(selectedDetailUser.uid);
                          setCreditUid(selectedDetailUser.uid);
                          setActiveTab('wallets');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-extrabold cursor-pointer self-start sm:self-auto"
                      >
                        <Wallet className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Open in Wallets &amp; Payouts</span>
                      </button>
                    </div>

                    {userWallet ? (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 text-xs">
                        <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                          <div className="text-[10px] font-bold text-emerald-700 uppercase">Available Balance</div>
                          <div className="text-lg font-black text-[#0a9f35] tabular-nums">
                            KSh {Number(userWallet.availableBalance || 0).toLocaleString()}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-200">
                          <div className="text-[10px] font-bold text-gray-500 uppercase">Total Credited</div>
                          <div className="text-lg font-black text-gray-900 tabular-nums">
                            KSh {Number(userWallet.totalCredited || 0).toLocaleString()}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200">
                          <div className="text-[10px] font-bold text-amber-700 uppercase">Pending Withdrawal</div>
                          <div className="text-lg font-black text-amber-800 tabular-nums">
                            KSh {Number(userWallet.pendingWithdrawal || 0).toLocaleString()}
                          </div>
                        </div>
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-200">
                          <div className="text-[10px] font-bold text-gray-500 uppercase">Commission Split</div>
                          <div className="text-sm font-black text-gray-900 mt-0.5">
                            {(userWallet.commissionSharePercent ?? 50) === 100
                              ? '100% Full (Paid)'
                              : '50% Half (Free)'}
                          </div>
                          <div className="text-[10px] text-gray-500">
                            Withdrawn: KSh {Number(userWallet.totalWithdrawn || 0).toLocaleString()}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-3 text-xs text-gray-500">
                        No store commission wallet created yet for this user. Opening Wallets &amp; Payouts lets you inspect the full ledger.
                      </div>
                    )}
                  </div>

                  {/* User Storefronts & Full Store Management Actions */}
                  <div className="bg-white rounded-2xl border border-indigo-200 p-5 shadow-xs space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-100">
                      <div>
                        <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
                          <StoreIcon className="w-4 h-4 text-indigo-600" />
                          <span>User Storefronts &amp; Full Store Actions ({userStores.length})</span>
                        </h4>
                        <p className="text-[11px] text-gray-500">
                          Manage activation, verification, suspension, subscription plans, commissions, QR certificates, and document emails directly.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setFocusedStoreOwnerUid(selectedDetailUser.uid);
                          setActiveTab('stores');
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 text-xs font-extrabold cursor-pointer self-start sm:self-auto"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>Open Stores &amp; Ledger Tab</span>
                      </button>
                    </div>

                    {userStores.length === 0 ? (
                      <div className="py-6 text-center text-xs text-gray-500 bg-gray-50 rounded-xl border border-dashed border-gray-200">
                        {staffStores.length > 0
                          ? `This user is assigned as staff on ${staffStores.map((st) => st.name).join(', ')}.`
                          : 'This user has not created an independent store yet.'}
                      </div>
                    ) : (
                      <div className="space-y-4">
                        {userStores.map((s) => {
                          const todaySales = getStoreTodaySales(s.id);
                          const totalSales = getStoreTotalSales(s.id);
                          const storeUrl =
                            typeof window !== 'undefined' ? `${window.location.origin}/?store=${s.slug}` : `/?store=${s.slug}`;
                          const isSuspended = s.subscription?.status === 'suspended' || s.active === false;

                          return (
                            <div key={s.id} className="rounded-2xl border border-gray-200 bg-gray-50/60 p-4 space-y-3">
                              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                                <div>
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-base font-black text-gray-900">{s.name}</span>
                                    <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white border border-gray-200 text-gray-600">
                                      {s.storeNumber || s.slug}
                                    </span>
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                                        isSuspended
                                          ? 'bg-red-100 text-red-800'
                                          : 'bg-emerald-100 text-emerald-800'
                                      }`}
                                    >
                                      {isSuspended ? 'Suspended' : 'Active'}
                                    </span>
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                                        s.verified ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'
                                      }`}
                                    >
                                      {s.verified ? 'Verified' : 'Unverified'}
                                    </span>
                                  </div>
                                  <div className="text-[11px] text-gray-600 mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                                    <span>URL: <strong className="font-mono text-[#0a9f35]">?store={s.slug}</strong></span>
                                    <span>Plan: <strong>{s.subscription?.planName || s.subscription?.plan || 'Free Store Plan'}</strong></span>
                                    {s.subscription?.expiresAt && (
                                      <span>Expires: <strong>{new Date(s.subscription.expiresAt).toLocaleDateString()}</strong></span>
                                    )}
                                    <span>Today: <strong className="text-emerald-700">KSh {todaySales.toLocaleString()}</strong></span>
                                    <span>Total: <strong className="text-gray-900">KSh {totalSales.toLocaleString()}</strong></span>
                                    <span>Orders: <strong>{s.ordersCount || 0}</strong></span>
                                  </div>
                                </div>
                              </div>

                              {/* Full Suite of Store Management Actions */}
                              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-200/80">
                                {(!s.active || s.subscription?.status !== 'active') && (
                                  <button
                                    type="button"
                                    onClick={() => handleAdminActivateStore(s)}
                                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-extrabold cursor-pointer"
                                  >
                                    <Sparkles className="w-3.5 h-3.5 text-yellow-300" />
                                    <span>Activate Store</span>
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() => handleToggleVerifyStore(s)}
                                  className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer border ${
                                    s.verified
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                                      : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                                  }`}
                                >
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  <span>{s.verified ? 'Verified' : 'Verify Store'}</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleToggleSuspendStore(s)}
                                  className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-bold cursor-pointer border ${
                                    isSuspended
                                      ? 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                                      : 'bg-white text-red-700 border-red-200 hover:bg-red-50'
                                  }`}
                                >
                                  <Ban className="w-3.5 h-3.5" />
                                  <span>{isSuspended ? 'Unsuspend' : 'Suspend Store'}</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => setEditingStoreSub(s)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white hover:bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-bold cursor-pointer"
                                >
                                  <Settings className="w-3.5 h-3.5" />
                                  <span>Plan &amp; Expiry</span>
                                </button>

                                {isSuperAdminAccount && (
                                  <button
                                    type="button"
                                    onClick={() => openStoreCommissionModal(s)}
                                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-extrabold cursor-pointer"
                                  >
                                    <Wallet className="w-3.5 h-3.5" />
                                    <span>Commissions</span>
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() => handleOpenResendNotification(s)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-200 text-xs font-bold cursor-pointer"
                                >
                                  <Mail className="w-3.5 h-3.5" />
                                  <span>Email Docs</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleOpenStoreQrModal(s)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 text-xs font-bold cursor-pointer"
                                >
                                  <QrCode className="w-3.5 h-3.5" />
                                  <span>QR &amp; License</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleInspectStore(s)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-extrabold cursor-pointer"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                  <span>Inspect Live</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => {
                                    navigator.clipboard.writeText(storeUrl);
                                    onShowToast('Store link copied!');
                                  }}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white hover:bg-gray-100 text-gray-700 border border-gray-300 text-xs font-bold cursor-pointer"
                                >
                                  <Copy className="w-3.5 h-3.5" />
                                  <span>Copy Link</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleDeleteStore(s.id, s.name)}
                                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-xs font-bold cursor-pointer ml-auto"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>Delete Store</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              );
            }

            return (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">User Administration</h3>
                  <p className="text-xs text-gray-500">
                    All system users fetched from database via backend — click View Details on any user to inspect their full profile, manage their account, open their wallet, or manage their stores.
                  </p>
                </div>

                {/* Filters & Actions */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-gray-400 absolute left-3 top-2.5" />
                    <input
                      type="text"
                      placeholder="Search users..."
                      value={userSearch}
                      onChange={(e) => setUserSearch(e.target.value)}
                      className="pl-8 pr-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>

                  <select
                    value={userFilter}
                    onChange={(e: any) => setUserFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white font-bold"
                  >
                    <option value="all">All Users ({allUsers.length})</option>
                    <option value="pending">Pending Approval ({pendingUsersCount})</option>
                    <option value="approved">Approved</option>
                    <option value="store_owner">Store Owners</option>
                    <option value="admin">Admins & Staff</option>
                    <option value="suspended">Suspended</option>
                    <option value="rejected">Rejected</option>
                  </select>

                  <button
                    type="button"
                    disabled={isRefreshingAdmin || usersLoading}
                    onClick={async () => {
                      setIsRefreshingAdmin(true);
                      await refreshAdminData();
                      setIsRefreshingAdmin(false);
                      onShowToast('Users & system offers synced from backend database.');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-xs font-bold text-gray-800 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${(isRefreshingAdmin || usersLoading) ? 'animate-spin text-[#0a9f35]' : ''}`} />
                    <span>Refresh</span>
                  </button>

                  <button
                    type="button"
                    disabled={syncingFirebaseUsers || usersLoading}
                    onClick={async () => {
                      setSyncingFirebaseUsers(true);
                      try {
                        const res = await apiAdminSyncFirebaseUsers();
                        await refreshAdminData();
                        onShowToast(res.message || 'Firebase Auth users synced with Firestore.');
                      } catch (err: any) {
                        onShowToast(err?.message || 'Could not sync Firebase Auth users with Firestore.');
                      } finally {
                        setSyncingFirebaseUsers(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-xs font-bold text-indigo-800 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <Users className={`w-3.5 h-3.5 ${syncingFirebaseUsers ? 'animate-pulse text-indigo-600' : ''}`} />
                    <span>{syncingFirebaseUsers ? 'Syncing...' : 'Sync Firebase Users'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setNewUserEmail('');
                      setNewUserName('');
                      setNewUserPhone('');
                      setNewUserRole('user');
                      setNewUserStatus('approved');
                      setAddUserModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-extrabold shadow-xs whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>+ Add User</span>
                  </button>
                </div>
              </div>

              {/* Users Summary Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="bg-white rounded-2xl p-3.5 border border-gray-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-gray-500">Total Users Loaded</div>
                  <div className="text-xl font-black text-gray-900 mt-0.5">{allUsers.length}</div>
                </div>
                <div className="bg-amber-50/70 rounded-2xl p-3.5 border border-amber-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-amber-800">Pending Approval</div>
                  <div className="text-xl font-black text-amber-900 mt-0.5">{pendingUsersCount}</div>
                </div>
                <div className="bg-emerald-50/70 rounded-2xl p-3.5 border border-emerald-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-emerald-800">Approved Accounts</div>
                  <div className="text-xl font-black text-emerald-900 mt-0.5">
                    {allUsers.filter((u) => u.status === 'approved').length}
                  </div>
                </div>
                <div className="bg-indigo-50/70 rounded-2xl p-3.5 border border-indigo-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-indigo-800">Store Owners</div>
                  <div className="text-xl font-black text-indigo-900 mt-0.5">
                    {allUsers.filter((u) => u.role === 'store_owner' || u.accountIntent === 'store_owner').length}
                  </div>
                </div>
              </div>

              {usersError && (
                <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs text-red-900">
                  <div className="flex items-center gap-2 font-bold">
                    <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                    <span>Failed to load users from backend: {usersError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => refreshAdminData()}
                    className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold cursor-pointer"
                  >
                    Retry Load
                  </button>
                </div>
              )}

              {usersLoading && allUsers.length === 0 && (
                <div className="bg-white rounded-2xl border border-gray-200 p-6 flex items-center justify-center gap-2 text-xs font-bold text-gray-600">
                  <RefreshCw className="w-4 h-4 animate-spin text-[#0a9f35]" />
                  <span>Loading all system users from backend...</span>
                </div>
              )}

              {/* Organized Quick Status Filter Tabs */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1 scrollbar-none">
                {[
                  { id: 'all', label: 'All Users', count: allUsers.length, color: 'text-gray-700 bg-gray-100 hover:bg-gray-200' },
                  { id: 'pending', label: 'Pending Approval', count: pendingUsersCount, color: 'text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100' },
                  { id: 'approved', label: 'Approved', count: allUsers.filter((u) => u.status === 'approved').length, color: 'text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100' },
                  { id: 'store_owner', label: 'Store Owners', count: allUsers.filter((u) => u.role === 'store_owner' || u.accountIntent === 'store_owner').length, color: 'text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100' },
                  { id: 'admin', label: 'Admins & Staff', count: allUsers.filter((u) => u.role === 'admin' || u.role === 'super_admin' || u.role === 'manager' || u.customPermissions?.approve_users).length, color: 'text-sky-800 bg-sky-50 border border-sky-200 hover:bg-sky-100' },
                  { id: 'suspended', label: 'Suspended', count: allUsers.filter((u) => u.status === 'suspended').length, color: 'text-purple-800 bg-purple-50 border border-purple-200 hover:bg-purple-100' },
                  { id: 'rejected', label: 'Rejected', count: allUsers.filter((u) => u.status === 'rejected').length, color: 'text-red-800 bg-red-50 border border-red-200 hover:bg-red-100' },
                ].map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setUserFilter(pill.id as any)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 ${
                      userFilter === pill.id
                        ? 'bg-gray-900 text-white shadow-2xs'
                        : pill.color
                    }`}
                  >
                    <span>{pill.label}</span>
                    <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-black ${userFilter === pill.id ? 'bg-white/20 text-white' : 'bg-black/10'}`}>
                      {pill.count}
                    </span>
                  </button>
                ))}
              </div>

              {/* Clean 4-Column Users Table: User Email, Status, Assigned Role, Actions (View Details only) */}
              <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold">
                      <tr>
                        <th className="py-3 px-4">User Email</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4">Assigned Role</th>
                        <th className="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {filteredUsers.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="py-8 text-center text-gray-400">
                            No users matching filter criteria.
                          </td>
                        </tr>
                      ) : (
                        filteredUsers.map((u) => {
                          const isDesignatedSuperAdmin = u.uid === 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2';
                          const ownedStore = stores.find(
                            (s) =>
                              s.ownerUid === u.uid ||
                              (u.email &&
                                (s.ownerEmail?.toLowerCase() === u.email.toLowerCase() ||
                                  s.contactEmail?.toLowerCase() === u.email.toLowerCase()))
                          );
                          const staffStore = !ownedStore
                            ? stores.find((s) =>
                                s.staff?.some(
                                  (st) =>
                                    st.email?.toLowerCase() === u.email?.toLowerCase() ||
                                    st.id === u.uid
                                )
                              )
                            : null;
                          const userStaffEntry = staffStore?.staff?.find(
                            (st) =>
                              st.email?.toLowerCase() === u.email?.toLowerCase() ||
                              st.id === u.uid
                          );

                          return (
                            <tr key={u.uid} className={`hover:bg-gray-50/70 transition-colors ${isDesignatedSuperAdmin ? 'bg-emerald-50/30' : ''}`}>
                              <td className="py-3.5 px-4">
                                <div className="font-bold text-gray-900 font-mono text-xs">{u.email}</div>
                                {u.displayName && (
                                  <div className="text-[11px] text-gray-500 mt-0.5">{u.displayName}</div>
                                )}
                              </td>
                              <td className="py-3.5 px-4">
                                <span
                                  className={`inline-block px-2.5 py-1 rounded-full text-[10px] font-extrabold uppercase ${
                                    u.status === 'approved'
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : u.status === 'pending'
                                      ? 'bg-amber-100 text-amber-800 animate-pulse'
                                      : u.status === 'suspended'
                                      ? 'bg-purple-100 text-purple-800'
                                      : 'bg-red-100 text-red-800'
                                  }`}
                                >
                                  {u.status}
                                </span>
                              </td>
                              <td className="py-3.5 px-4">
                                <span
                                  className={`font-bold px-2 py-0.5 rounded text-xs ${
                                    isDesignatedSuperAdmin
                                      ? 'bg-[#0a9f35] text-white'
                                      : ownedStore
                                      ? 'bg-indigo-50 text-indigo-900 border border-indigo-200'
                                      : userStaffEntry
                                      ? 'bg-sky-50 text-sky-900 border border-sky-200'
                                      : 'text-gray-700 bg-gray-100'
                                  }`}
                                >
                                  {isDesignatedSuperAdmin
                                    ? 'super_admin'
                                    : ownedStore
                                    ? 'Store Administrator (Store Scoped)'
                                    : userStaffEntry
                                    ? `${userStaffEntry.roleTitle || 'Store Staff'} (Store Scoped)`
                                    : u.role || 'user'}
                                </span>
                              </td>
                              <td className="py-3.5 px-4 text-right">
                                <button
                                  type="button"
                                  onClick={() => setSelectedUserDetailUid(u.uid)}
                                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-gray-900 hover:bg-black text-white font-extrabold text-[11px] shadow-xs cursor-pointer transition-colors"
                                >
                                  <Eye className="w-3.5 h-3.5 text-emerald-400" />
                                  <span>View Details</span>
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
            );
          })()}

          {/* TAB 2: ROLES & GRANULAR PERMISSIONS (RBAC) */}
          {activeTab === 'roles' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">
                    Granular Access Control & Permissions
                  </h3>
                  <p className="text-xs text-gray-500">
                    Configure custom roles with specific capability switches to enforce least-privilege security.
                  </p>
                </div>

                <button
                  onClick={() => {
                    setEditingRole({
                      id: 'custom_' + Date.now(),
                      roleId: 'new_role_' + Math.floor(Math.random() * 100),
                      name: 'Custom Role',
                      description: 'Customized permission set for specific company department.',
                      permissions: {
                        manage_bundles: false,
                        manage_orders: true,
                        approve_users: false,
                        manage_site_content: false,
                        manage_roles_permissions: false,
                        view_analytics: true,
                      },
                    });
                    setRoleModalOpen(true);
                  }}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#0a9f35] text-white font-bold text-xs hover:bg-[#087e2a] cursor-pointer shadow-xs"
                >
                  <Plus className="w-4 h-4" />
                  <span>Create Custom Role</span>
                </button>
              </div>

              {/* STORE-SCOPED PERMISSIONS & DELEGATION POLICY NOTICE */}
              <div className="bg-gradient-to-r from-indigo-50 via-purple-50 to-emerald-50 border border-indigo-200/80 rounded-2xl p-4 text-xs space-y-1.5 shadow-2xs">
                <div className="font-black text-indigo-950 flex items-center gap-2">
                  <ShieldCheck className="w-5 h-5 text-indigo-600" />
                  <span className="text-sm">Store-Scoped Permissions & Delegation Architecture</span>
                </div>
                <p className="text-gray-700 leading-relaxed text-[11px]">
                  <strong>Store Owners are Store Administrators by default:</strong> Administrative capabilities for store owners are strictly scoped to their own storefront alone. Store owners have full authority to add their own team members (Store Agents, Operation Managers, and Support Staff) and configure granular permissions for their store, without having access to central super admin settings or other stores.
                </p>
              </div>

              {/* Roles Matrix Cards */}
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {roles.map((r) => (
                  <div
                    key={r.roleId}
                    className="bg-white rounded-2xl p-5 border border-gray-200 flex flex-col justify-between shadow-xs hover:shadow-md transition-all"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="font-mono text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded">
                          {r.roleId}
                        </span>
                        {r.isSystem && (
                          <span className="text-[10px] font-extrabold text-gray-400 uppercase">
                            System Default
                          </span>
                        )}
                      </div>

                      <h4 className="text-lg font-black text-gray-900">{r.name}</h4>
                      <p className="text-xs text-gray-500 mt-1 mb-4">{r.description}</p>

                      {/* Permissions List */}
                      <div className="space-y-1.5 border-t border-gray-100 pt-3">
                        <span className="text-[10px] font-extrabold text-gray-400 uppercase tracking-wider block mb-2">
                          Granular Permissions:
                        </span>

                        {Object.entries(r.permissions).map(([permKey, enabled]) => (
                          <div
                            key={permKey}
                            className="flex items-center justify-between text-xs py-1 px-2 rounded-lg bg-gray-50/70"
                          >
                            <span className="font-mono text-gray-600 text-[11px]">{permKey}</span>
                            {enabled ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600">
                                <Check className="w-3.5 h-3.5" /> Granted
                              </span>
                            ) : (
                              <span className="text-[11px] font-semibold text-gray-400">Denied</span>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="mt-5 pt-3 border-t border-gray-100 flex gap-2">
                      <button
                        onClick={() => {
                          setEditingRole(JSON.parse(JSON.stringify(r)));
                          setRoleModalOpen(true);
                        }}
                        className="flex-1 py-2 px-3 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-bold transition-colors cursor-pointer"
                      >
                        Edit Permissions
                      </button>

                      {!r.isSystem && (
                        <button
                          onClick={() => {
                            if (confirm(`Delete custom role ${r.name}?`)) {
                              deleteRole(r.roleId);
                              onShowToast('Role deleted.');
                            }
                          }}
                          className="p-2 rounded-xl text-red-500 hover:bg-red-50 cursor-pointer"
                          title="Delete role"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB 3: DYNAMIC BUNDLES */}
          {activeTab === 'bundles' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">All System Offers & Bundles</h3>
                  <p className="text-xs text-gray-500">
                    Loaded directly from the database via backend ({adminOfferPool.length} total offers across Main Store and vendor storefronts).
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isRefreshingAdmin}
                    onClick={async () => {
                      setIsRefreshingAdmin(true);
                      await refreshAdminData();
                      setIsRefreshingAdmin(false);
                      onShowToast('All offers reloaded from backend database.');
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-800 font-bold text-xs cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingAdmin ? 'animate-spin text-[#0a9f35]' : ''}`} />
                    <span>Refresh Offers</span>
                  </button>

                  {filteredAdminBundles.length > 0 && (
                    <button
                      onClick={async () => {
                        const targetScope = bundleScopeFilter === 'main' ? 'main' : 'all';
                        const scopeText =
                          targetScope === 'main'
                            ? `ALL ${adminOfferPool.filter((b) => !b.storeId || b.storeId === 'main').length} Main Store offers`
                            : `ALL ${adminOfferPool.length} system offers (including store-specific offers)`;
                        if (
                          confirm(
                            `Delete ${scopeText} from the database? Customers will not see them until new offers are added.`
                          )
                        ) {
                          try {
                            await clearAllBundles(targetScope);
                            onShowToast('Offers cleared from database via backend.');
                          } catch (err: any) {
                            onShowToast('Error deleting offers: ' + err.message);
                          }
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black text-xs cursor-pointer transition-colors shadow-xs"
                      title="Permanently remove offers in this scope from the database"
                    >
                      <Trash2 className="w-4 h-4 text-white" />
                      <span>
                        {bundleScopeFilter === 'main'
                          ? `Delete Main Offers (${adminOfferPool.filter((b) => !b.storeId || b.storeId === 'main').length})`
                          : `Delete All Offers (${adminOfferPool.length})`}
                      </span>
                    </button>
                  )}

                  <button
                    onClick={() => {
                      setEditingBundle({
                        name: '5GB',
                        category: 'data',
                        offerCategory: 'bingwa',
                        network: 'saf',
                        networkName: 'Safaricom',
                        validity: '7 days',
                        price: 250,
                        tag: 'Bingwa offers',
                        availabilityType: 'always',
                        active: true,
                        storeId: null,
                        storeOwnerUid: user?.uid || null,
                        order: adminOfferPool.length + 1,
                      });
                      setBundleModalOpen(true);
                    }}
                    className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#0a9f35] text-white font-bold text-xs hover:bg-[#087e2a] cursor-pointer shadow-xs"
                  >
                    <Plus className="w-4 h-4" />
                    <span>+ Add New Offer</span>
                  </button>
                </div>
              </div>

              {/* Filter Toolbar for All Offers */}
              <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3.5 rounded-2xl border border-gray-200 shadow-2xs">
                <div className="flex items-center gap-1.5 overflow-x-auto">
                  {[
                    { id: 'all', label: 'All Offers', count: adminOfferPool.length },
                    { id: 'main', label: 'Main Store', count: adminOfferPool.filter((b) => !b.storeId || b.storeId === 'main').length },
                    { id: 'stores', label: 'Store-Specific', count: adminOfferPool.filter((b) => b.storeId && b.storeId !== 'main').length },
                  ].map((pill) => (
                    <button
                      key={pill.id}
                      type="button"
                      onClick={() => setBundleScopeFilter(pill.id as any)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${
                        bundleScopeFilter === pill.id
                          ? 'bg-gray-900 text-white'
                          : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                      }`}
                    >
                      <span>{pill.label}</span>
                      <span className={`text-[10px] px-1.5 rounded-full font-black ${bundleScopeFilter === pill.id ? 'bg-white/20 text-white' : 'bg-black/10'}`}>
                        {pill.count}
                      </span>
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-gray-400 absolute left-3 top-2.5" />
                    <input
                      type="text"
                      placeholder="Search offers..."
                      value={bundleSearch}
                      onChange={(e) => setBundleSearch(e.target.value)}
                      className="pl-8 pr-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>
                  <select
                    value={bundleCategoryFilter}
                    onChange={(e) => setBundleCategoryFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white font-bold"
                  >
                    <option value="all">All Types</option>
                    <option value="data">Data Bundles</option>
                    <option value="sms">SMS Packages</option>
                    <option value="minutes">Voice Minutes</option>
                    <option value="airtime">Airtime</option>
                  </select>
                </div>
              </div>

              {/* Bundles Grid or Empty State */}
              {filteredAdminBundles.length === 0 ? (
                <div className="bg-white rounded-3xl border-2 border-dashed border-gray-200 p-10 sm:p-14 text-center space-y-4">
                  <div className="w-16 h-16 mx-auto rounded-2xl bg-emerald-50 text-[#0a9f35] flex items-center justify-center border border-emerald-100">
                    <Package className="w-8 h-8" />
                  </div>
                  <div className="max-w-md mx-auto">
                    <h4 className="text-base font-extrabold text-gray-900">
                      {adminOfferPool.length === 0 ? 'No Offers Currently in the System' : 'No Matching Offers'}
                    </h4>
                    <p className="text-xs text-gray-500 mt-1 leading-relaxed">
                      {adminOfferPool.length === 0
                        ? 'Add telecom offers below so the backend immediately publishes them to the frontend marketplace.'
                        : 'Try clearing your search or scope filters to see other offers.'}
                    </p>
                  </div>
                  <button
                    onClick={() => {
                      setEditingBundle({
                        name: '',
                        category: 'data',
                        offerCategory: 'bingwa',
                        network: 'saf',
                        networkName: 'Safaricom',
                        validity: '30 Days',
                        price: 100,
                        tag: 'Bingwa offers',
                        availabilityType: 'always',
                        active: true,
                        storeId: null,
                        storeOwnerUid: user?.uid || null,
                        order: adminOfferPool.length + 1,
                      });
                      setBundleModalOpen(true);
                    }}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0a9f35] text-white font-bold text-xs hover:bg-[#087e2a] cursor-pointer shadow-md transition-all"
                  >
                    <Plus className="w-4 h-4" />
                    <span>+ Add New Offer Manually</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                  {filteredAdminBundles.map((b) => {
                    const catMeta = OFFER_CATEGORIES.find((c) => c.id === b.offerCategory) || OFFER_CATEGORIES[0];
                    const matchedStore = b.storeId && b.storeId !== 'main' ? stores.find((st) => st.id === b.storeId) : null;
                    const carrierLabel = b.network === 'air' ? 'Airtel' : b.network === 'tel' ? 'Telkom' : 'Safaricom';
                    return (
                    <div
                      key={b.id}
                      className={`bg-white rounded-2xl p-4 border transition-all flex flex-col justify-between ${
                        b.active ? 'border-gray-200 shadow-xs' : 'border-gray-200 opacity-60 bg-gray-50'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-2">
                          <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded border ${catMeta.badgeBg} ${catMeta.badgeText} ${catMeta.badgeBorder}`}>
                            {catMeta.label}
                          </span>
                          <span className={`text-[10px] font-black uppercase px-1.5 py-0.5 rounded ${
                            b.network === 'air'
                              ? 'bg-red-50 text-red-700'
                              : b.network === 'tel'
                              ? 'bg-sky-50 text-sky-700'
                              : 'bg-emerald-50 text-emerald-700'
                          }`}>
                            {carrierLabel} • {b.category}
                          </span>
                        </div>

                        <div className="text-base font-black text-gray-900 leading-snug line-clamp-2 min-h-[2.5rem] flex items-center">{b.name}</div>
                        <div className="flex flex-wrap items-center gap-1.5 mt-1.5 mb-2">
                          <span className="text-[11px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded-md">
                            ⏱ {b.validity}
                          </span>
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                            matchedStore
                              ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                              : 'bg-gray-100 text-gray-700'
                          }`}>
                            {matchedStore ? `Store: ${matchedStore.name}` : 'Main Store'}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-2 mt-1">
                          <div className="text-lg font-black text-[#0a9f35] tabular-nums">
                            KSh {b.price.toLocaleString()}
                          </div>
                          {b.storeId && b.storeId !== 'main' && (
                            <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200 tabular-nums">
                              Comm: KSh {Number(b.commission ?? 0).toLocaleString()}
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-1">
                          {(() => {
                            const avail = checkProductAvailability(b);
                            return (
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-full border flex items-center gap-1 ${avail.badgeBg} ${avail.badgeText} ${avail.badgeBorder}`}
                                title={avail.reason || avail.statusLabel}
                              >
                                <Clock className="w-2.5 h-2.5 shrink-0" />
                                <span>{avail.statusLabel}</span>
                              </span>
                            );
                          })()}
                        </div>
                      </div>

                      <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between">
                        <button
                          onClick={() => {
                            setEditingBundle(b);
                            setBundleModalOpen(true);
                          }}
                          className="text-xs font-bold text-gray-700 hover:text-black flex items-center gap-1 cursor-pointer"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                          <span>Edit</span>
                        </button>

                        <div className="flex items-center gap-1">
                          <button
                            onClick={async () => {
                              await saveBundle({ ...b, active: !b.active });
                              onShowToast(`Bundle ${b.active ? 'hidden' : 'activated'} on shop!`);
                            }}
                            className={`text-[10px] font-extrabold px-2 py-1 rounded cursor-pointer ${
                              b.active
                                ? 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                                : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                            }`}
                          >
                            {b.active ? 'Deactivate' : 'Activate'}
                          </button>
                          <button
                            onClick={() => handleDeleteBundle(b.id)}
                            className="p-1 text-gray-400 hover:text-red-600 rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                </div>
              )}
            </div>
          )}

          {/* TAB 4: SUPER ADMIN BROADCAST MAIL COMPOSER */}
          {activeTab === 'broadcast' && (isSuperAdminAccount || isAdmin) && (() => {
            const selectedPalette =
              BROADCAST_COLOR_PRESETS.find((p) => p.id === broadcastCardColor) || BROADCAST_COLOR_PRESETS[0];

            const storeOwnerCount = new Set(
              [
                ...allUsers
                  .filter(
                    (u) =>
                      u.role === 'store_owner' ||
                      u.accountIntent === 'store_owner' ||
                      stores.some((s) => s.ownerUid === u.uid || (u.email && s.ownerEmail?.toLowerCase() === u.email.toLowerCase()))
                  )
                  .map((u) => (u.email || '').toLowerCase())
                  .filter(Boolean),
                ...stores.map((s) => (s.ownerEmail || s.contactEmail || '').toLowerCase()).filter(Boolean),
              ]
            ).size;

            const customerCount = allUsers.filter(
              (u) =>
                u.email &&
                u.role !== 'store_owner' &&
                u.accountIntent !== 'store_owner' &&
                !stores.some((s) => s.ownerUid === u.uid || s.ownerEmail?.toLowerCase() === u.email?.toLowerCase())
            ).length;

            const allRecipientsCount = new Set(
              [
                ...allUsers.map((u) => (u.email || '').toLowerCase()).filter(Boolean),
                ...stores.map((s) => (s.ownerEmail || s.contactEmail || '').toLowerCase()).filter(Boolean),
              ]
            ).size;

            return (
              <div className="space-y-6">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900 flex items-center gap-2">
                    <Mail className="w-5 h-5 text-[#0a9f35]" />
                    <span>Super Admin Mail Composer (Store Owners &amp; Customers)</span>
                  </h3>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Compose and dispatch styled email announcements with a custom colored background card, official Vidziko Data Hub link button (vidzikodatahub.co.ke), and security notice disclaimer.
                  </p>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
                  {/* Left: Mail Composer Form */}
                  <form
                    onSubmit={handleBroadcastEmailSubmit}
                    className="bg-white rounded-2xl border border-gray-200 p-5 sm:p-6 shadow-xs space-y-4 text-xs"
                  >
                    <div>
                      <label className="block font-bold text-gray-700 mb-2">Select Recipients</label>
                      <div className="grid grid-cols-2 gap-2.5">
                        {[
                          { id: 'all', label: 'All Store Owners & Customers', count: `${allRecipientsCount} emails` },
                          { id: 'store_owners', label: 'Store Owners Only', count: `${storeOwnerCount} owners` },
                          { id: 'customers', label: 'Customers Only', count: `${customerCount} customers` },
                          { id: 'custom', label: 'Specific Email(s)', count: 'Manual list' },
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setBroadcastTarget(opt.id as any)}
                            className={`p-3 rounded-xl border-2 text-left transition-all cursor-pointer ${
                              broadcastTarget === opt.id
                                ? 'border-[#0a9f35] bg-emerald-50 text-emerald-950'
                                : 'border-gray-200 bg-white hover:border-gray-300 text-gray-700'
                            }`}
                          >
                            <div className="font-black text-xs">{opt.label}</div>
                            <div className="text-[10px] text-gray-500 mt-0.5">{opt.count}</div>
                          </button>
                        ))}
                      </div>
                    </div>

                    {broadcastTarget === 'custom' && (
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Recipient Email Addresses (comma or newline separated) *
                        </label>
                        <textarea
                          rows={2}
                          value={broadcastCustomEmails}
                          onChange={(e) => setBroadcastCustomEmails(e.target.value)}
                          placeholder="owner1@example.com, customer2@example.com"
                          className="w-full px-3 py-2 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                        />
                      </div>
                    )}

                    <div>
                      <label className="block font-bold text-gray-700 mb-1">Email Subject *</label>
                      <input
                        type="text"
                        required
                        maxLength={140}
                        value={broadcastSubject}
                        onChange={(e) => setBroadcastSubject(e.target.value)}
                        placeholder="e.g. Important Platform Update & New Commission Rates"
                        className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                      />
                    </div>

                    <div>
                      <label className="block font-bold text-gray-700 mb-1.5 flex items-center gap-1.5">
                        <Palette className="w-3.5 h-3.5 text-[#0a9f35]" />
                        <span>Select Background Card Color</span>
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {BROADCAST_COLOR_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            onClick={() => setBroadcastCardColor(preset.id)}
                            className={`flex items-center gap-2 p-2 rounded-xl border text-left cursor-pointer transition-all ${
                              broadcastCardColor === preset.id
                                ? 'border-gray-900 bg-gray-100 ring-2 ring-gray-900/15'
                                : 'border-gray-200 bg-white hover:bg-gray-50'
                            }`}
                          >
                            <span
                              className="w-4 h-4 rounded-full shrink-0 border border-black/15"
                              style={{ backgroundColor: preset.swatchHex }}
                            />
                            <span className="text-[11px] font-bold text-gray-800 truncate">{preset.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <label className="block font-bold text-gray-700 mb-1">Message Body *</label>
                      <textarea
                        rows={6}
                        required
                        maxLength={4000}
                        value={broadcastMessage}
                        onChange={(e) => setBroadcastMessage(e.target.value)}
                        placeholder="Type the announcement or message you want sent to your store owners and customers..."
                        className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 leading-relaxed focus:outline-none focus:border-[#0a9f35]"
                      />
                      <span className="text-[10px] text-gray-400 mt-1 block">
                        Sent from bingwadatasolutions@gmail.com with automatic colored card styling, vidzikodatahub.co.ke button, and Security Notice footer.
                      </span>
                    </div>

                    {broadcastResult && (
                      <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 space-y-1">
                        <div className="font-black flex items-center gap-1.5">
                          <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                          <span>{broadcastResult.message}</span>
                        </div>
                        <div className="text-[11px] text-emerald-800">
                          Delivered: {broadcastResult.sentCount} / {broadcastResult.totalRecipients} recipient(s)
                        </div>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={sendingBroadcast}
                      className="w-full inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-sm cursor-pointer disabled:opacity-60"
                    >
                      <Send className="w-4 h-4" />
                      <span>{sendingBroadcast ? 'Sending Broadcast Emails...' : 'Send Styled Email Now'}</span>
                    </button>
                  </form>

                  {/* Right: Live Email Card Preview */}
                  <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-xs space-y-3">
                    <div className="flex items-center justify-between border-b border-gray-100 pb-2.5">
                      <span className="text-xs font-black uppercase tracking-wider text-gray-500">
                        Live Email Card Preview
                      </span>
                      <span className="text-[11px] font-bold text-gray-600">{selectedPalette.label} Card</span>
                    </div>

                    <div className="bg-[#f1f5f9] rounded-2xl p-4 sm:p-5 border border-slate-200 space-y-4">
                      {/* Header preview */}
                      <div className="bg-slate-900 text-white rounded-xl px-4 py-3 flex items-center justify-between">
                        <div>
                          <div className="text-sm font-black">VIDZIKO DATA HUB</div>
                          <div className="text-[10px] text-slate-300 uppercase tracking-wider">Official Announcement</div>
                        </div>
                        <span className="text-[10px] font-mono text-emerald-300">bingwadatasolutions@gmail.com</span>
                      </div>

                      {/* Styled Card with Admin Selected Background Color */}
                      <div
                        className="rounded-2xl p-5 text-white shadow-md space-y-3"
                        style={{
                          background: selectedPalette.gradientCss,
                          border: `2px solid ${selectedPalette.borderHex}`,
                        }}
                      >
                        <div className="text-[10px] font-black uppercase tracking-widest opacity-85">
                          Official Notice • Vidziko Data Hub
                        </div>
                        <div className="text-base sm:text-lg font-black leading-snug">
                          {broadcastSubject.trim() || 'Your Email Subject Appears Here'}
                        </div>
                        <div className="bg-black/20 rounded-xl p-3.5 text-xs leading-relaxed whitespace-pre-wrap text-white/95">
                          {broadcastMessage.trim() || 'Type your message in the composer on the left. Your text is automatically placed inside this styled card.'}
                        </div>
                      </div>

                      {/* Required Website Link Button */}
                      <div className="text-center pt-1">
                        <a
                          href="https://vidzikodatahub.co.ke"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-block px-6 py-2.5 rounded-xl text-white text-xs font-extrabold shadow-sm"
                          style={{ backgroundColor: selectedPalette.buttonBg }}
                        >
                          Visit Vidziko Data Hub (vidzikodatahub.co.ke)
                        </a>
                      </div>

                      {/* Security Notice / Disclaimer */}
                      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 text-[11px] text-amber-950 space-y-1.5">
                        <div className="font-bold">Security Notice &amp; Disclaimer:</div>
                        <p className="leading-relaxed">
                          This official communication was sent by VIDZIKO DATA HUB via bingwadatasolutions@gmail.com. VIDZIKO DATA HUB support will never call or text you to ask for your password, M-Pesa PIN, or OTP verification code. If you have questions or concerns, contact support on 0114429864.
                        </p>
                        <div className="pt-1 font-semibold text-slate-800">
                          Regards, Edward Omulanya — CEO, Vidziko Techs Solution
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* TAB: STORES & MULTI-VENDOR SALES LEDGER */}
          {activeTab === 'stores' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">Multi-Store & Tenant Sales Ledger</h3>
                  <p className="text-xs text-gray-500">
                    All vendor stores created on the platform. Client orders submit payments to the central gateway, with live sales tracking recorded on each store until deleted.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isRefreshingAdmin || storesLoading}
                  onClick={async () => {
                    setIsRefreshingAdmin(true);
                    await refreshAdminData();
                    setIsRefreshingAdmin(false);
                    onShowToast('Available stores & users synced from backend database.');
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-xs font-bold text-gray-800 cursor-pointer disabled:opacity-50 self-start sm:self-auto"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${(isRefreshingAdmin || storesLoading) ? 'animate-spin text-[#0a9f35]' : ''}`} />
                  <span>Refresh Stores</span>
                </button>
              </div>

              {storesError && (
                <div className="bg-red-50 border border-red-200 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs text-red-900">
                  <div className="flex items-center gap-2 font-bold">
                    <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
                    <span>Failed to load available stores from backend: {storesError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => refreshAdminData()}
                    className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-extrabold cursor-pointer"
                  >
                    Retry Load
                  </button>
                </div>
              )}

              {storesLoading && stores.length === 0 && (
                <div className="bg-white rounded-2xl border border-gray-200 p-6 flex items-center justify-center gap-2 text-xs font-bold text-gray-600">
                  <RefreshCw className="w-4 h-4 animate-spin text-[#0a9f35]" />
                  <span>Loading all available stores from backend...</span>
                </div>
              )}

              {/* MAIN STORE (SUPER ADMIN HUB) — QR CODE, STORE INFO DOCUMENT & QUICK ACTIONS */}
              <div className="bg-linear-to-r from-[#0f172a] via-[#132035] to-[#0b3b24] text-white rounded-2xl p-5 shadow-md border border-emerald-500/30 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] font-black uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/30">
                      MAIN STORE • SUPER ADMIN HUB
                    </span>
                    <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-white/10 text-gray-200">
                      MAIN-HUB-001
                    </span>
                  </div>
                  <h4 className="text-lg font-black tracking-tight text-white">
                    {siteSettings?.title || 'Bingwa Data Solutions (Main Store)'}
                  </h4>
                  <p className="text-xs text-gray-300">
                    Store URL:{' '}
                    <span className="font-mono text-emerald-300">
                      {typeof window !== 'undefined' ? `${window.location.origin}/` : '/'}
                    </span>
                    {' • '}Today: <strong className="text-white">KSh {mainStoreStats.daily.toLocaleString()}</strong>
                    {' • '}All-Time: <strong className="text-emerald-300">KSh {mainStoreStats.totalAllTime.toLocaleString()}</strong>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleOpenMainStoreQrModal}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-500 hover:bg-sky-600 text-white text-xs font-extrabold cursor-pointer shadow-xs transition-colors"
                  >
                    <QrCode className="w-4 h-4" />
                    <span>Main Store QR Code</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadMainStorePdf}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-extrabold cursor-pointer shadow-xs transition-colors"
                  >
                    <FileText className="w-4 h-4" />
                    <span>Store Info Doc (PDF)</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadMainStoreLicensePdf}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-600 text-white text-xs font-extrabold cursor-pointer shadow-xs transition-colors"
                  >
                    <ShieldCheck className="w-4 h-4" />
                    <span>Store License (PDF)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSalesStoreFilter('main');
                      setActiveTab('sales');
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/20 text-xs font-bold cursor-pointer transition-colors"
                  >
                    <BarChart3 className="w-4 h-4 text-emerald-300" />
                    <span>Sales Audit</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openClearSalesPrompt('main')}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-red-500/20 hover:bg-red-500/35 text-red-200 border border-red-400/30 text-xs font-bold cursor-pointer transition-colors"
                    title="Clear sales records for Main Store"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Clear Main Sales</span>
                  </button>
                </div>
              </div>

              {/* Aggregated Store Metrics */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-[11px] font-bold text-gray-400 uppercase">Registered Stores</div>
                  <div className="text-2xl font-black text-gray-900 mt-1">{stores.length}</div>
                  <div className="text-[10px] text-gray-500 mt-0.5">Active independent multi-vendor storefronts</div>
                </div>

                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-[11px] font-bold text-emerald-600 uppercase">Today's Total Store Sales</div>
                  <div className="text-2xl font-black text-[#0a9f35] mt-1">
                    KSh {stores.reduce((acc, s) => acc + getStoreTodaySales(s.id), 0).toLocaleString()}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-0.5">Live store sales recorded today</div>
                </div>

                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-[11px] font-bold text-indigo-600 uppercase">All-Time Total Store Sales</div>
                  <div className="text-2xl font-black text-indigo-950 mt-1">
                    KSh {stores.reduce((acc, s) => acc + getStoreTotalSales(s.id), 0).toLocaleString()}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-0.5">Lifetime sales across all independent stores</div>
                </div>
              </div>

              {/* Focused User Store Filter Banner */}
              {focusedStoreOwnerUid && (() => {
                const ownerUser = allUsers.find((u) => u.uid === focusedStoreOwnerUid);
                return (
                  <div className="bg-indigo-50 border border-indigo-200 rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="font-bold text-indigo-950">
                      Showing stores owned by{' '}
                      <span className="font-mono text-indigo-700">
                        {ownerUser?.email || focusedStoreOwnerUid}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedUserDetailUid(focusedStoreOwnerUid);
                          setActiveTab('users');
                        }}
                        className="px-3 py-1 rounded-lg bg-white border border-indigo-200 text-indigo-800 font-bold hover:bg-indigo-100 cursor-pointer"
                      >
                        Back to User Details
                      </button>
                      <button
                        type="button"
                        onClick={() => setFocusedStoreOwnerUid(null)}
                        className="px-3 py-1 rounded-lg bg-indigo-600 text-white font-extrabold hover:bg-indigo-700 cursor-pointer"
                      >
                        Show All Stores
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Stores Table */}
              <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold">
                      <tr>
                        <th className="py-3 px-4">Store Name & Slug</th>
                        <th className="py-3 px-4">Owner & Contact</th>
                        <th className="py-3 px-4">Payment Config</th>
                        <th className="py-3 px-4">Subscription</th>
                        <th className="py-3 px-4">Today's Sales</th>
                        <th className="py-3 px-4">All-Time Sales</th>
                        <th className="py-3 px-4">Orders</th>
                        <th className="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {(() => {
                        const focusedOwnerUser = focusedStoreOwnerUid
                          ? allUsers.find((u) => u.uid === focusedStoreOwnerUid)
                          : null;
                        const visibleStores = focusedStoreOwnerUid
                          ? stores.filter(
                              (s) =>
                                s.ownerUid === focusedStoreOwnerUid ||
                                (focusedOwnerUser?.email &&
                                  (s.ownerEmail?.toLowerCase() === focusedOwnerUser.email.toLowerCase() ||
                                    s.contactEmail?.toLowerCase() === focusedOwnerUser.email.toLowerCase()))
                            )
                          : stores;
                        if (visibleStores.length === 0) {
                          return (
                            <tr>
                              <td colSpan={8} className="py-8 text-center text-gray-400">
                                {focusedStoreOwnerUid
                                  ? 'No stores found for this user.'
                                  : 'No independent stores created yet. Users can register and create their stores with custom products and prices.'}
                              </td>
                            </tr>
                          );
                        }
                        return visibleStores.map((s) => {
                          const todaySales = getStoreTodaySales(s.id);
                          const totalSales = getStoreTotalSales(s.id);
                          const storeUrl = typeof window !== 'undefined' ? `${window.location.origin}/?store=${s.slug}` : `/?store=${s.slug}`;

                          return (
                            <tr key={s.id} className="hover:bg-gray-50/70 transition-colors">
                              <td className="py-3.5 px-4">
                                <div
                                  onClick={() => handleInspectStore(s)}
                                  className="font-extrabold text-sm text-gray-900 hover:text-indigo-600 cursor-pointer flex items-center gap-1.5 group"
                                  title="Click to inspect this store"
                                >
                                  <span>{s.name}</span>
                                  <Eye className="w-3.5 h-3.5 text-indigo-500 opacity-60 group-hover:opacity-100 transition-opacity" />
                                </div>
                                <div
                                  onClick={() => handleInspectStore(s)}
                                  className="text-[11px] font-mono text-[#0a9f35] hover:text-indigo-700 cursor-pointer flex items-center gap-1.5 mt-0.5"
                                  title="Click to inspect ?store=${s.slug}"
                                >
                                  <span>?store={s.slug}</span>
                                  <span className="text-[9px] uppercase px-1.5 py-0.2 rounded font-sans font-bold bg-gray-100 text-gray-600 border border-gray-200">
                                    {s.theme || 'white'}
                                  </span>
                                </div>
                              </td>
                              <td className="py-3.5 px-4">
                                <div className="font-bold text-gray-800">{s.contactPhone}</div>
                                <div className="text-[11px] text-gray-500">{s.contactEmail || s.ownerEmail}</div>
                              </td>
                              <td className="py-3.5 px-4">
                                {s.paymentConfig?.type === 'both' ? (
                                  <div className="space-y-0.5">
                                    <span className="text-[10px] font-black uppercase bg-purple-100 text-purple-800 px-1.5 py-0.2 rounded inline-block">
                                      Paybill + Till
                                    </span>
                                    <div className="text-[10px] text-gray-700">
                                      PB: <span className="font-mono font-bold">{s.paymentConfig.paybillNumber}</span> ({s.paymentConfig.accountNumber})
                                    </div>
                                    <div className="text-[10px] text-gray-700">
                                      Till: <span className="font-mono font-bold">{s.paymentConfig.tillNumber}</span>
                                    </div>
                                  </div>
                                ) : s.paymentConfig?.type === 'paybill' ? (
                                  <div>
                                    <span className="text-[10px] font-black uppercase bg-emerald-100 text-emerald-800 px-1.5 py-0.2 rounded">
                                      Paybill {s.paymentConfig.paybillNumber}
                                    </span>
                                    <div className="text-[10px] text-gray-600 mt-0.5">
                                      Acc: <span className="font-mono font-bold">{s.paymentConfig.accountNumber}</span>
                                    </div>
                                  </div>
                                ) : (
                                  <div>
                                    <span className="text-[10px] font-black uppercase bg-sky-100 text-sky-800 px-1.5 py-0.2 rounded">
                                      Till Number
                                    </span>
                                    <div className="text-[10px] text-gray-600 font-mono font-bold mt-0.5">
                                      {s.paymentConfig?.tillNumber || 'N/A'}
                                    </div>
                                  </div>
                                )}
                              </td>
                              <td className="py-3.5 px-4">
                                <div className="space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                                        s.subscription?.status === 'suspended' || s.active === false
                                          ? 'bg-red-100 text-red-800'
                                          : s.subscription?.status === 'active' || s.active === true
                                          ? 'bg-emerald-100 text-emerald-800'
                                          : 'bg-amber-100 text-amber-800'
                                      }`}
                                    >
                                      {s.subscription?.status === 'suspended' || s.active === false
                                        ? 'Suspended'
                                        : s.subscription?.status === 'active' || s.active === true
                                        ? 'Active'
                                        : s.subscription?.status || 'Active'}
                                    </span>
                                    {s.verified ? (
                                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-black uppercase bg-emerald-50 text-emerald-700 border border-emerald-200">
                                        <CheckCircle2 className="w-2.5 h-2.5 text-emerald-600" />
                                        <span>Verified</span>
                                      </span>
                                    ) : (
                                      <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[9px] font-bold uppercase bg-amber-50 text-amber-700 border border-amber-200">
                                        <Clock className="w-2.5 h-2.5 text-amber-600" />
                                        <span>Unverified</span>
                                      </span>
                                    )}
                                  </div>
                                  {(() => {
                                    const planObj = subscriptionPlans.find((p) => p.id === s.subscription?.plan);
                                    const planFee = Number(planObj?.price ?? s.subscription?.monthlyFee ?? s.subscription?.price ?? 0);
                                    const isPaidPlan = planFee > 0;
                                    return (
                                      <div className="space-y-0.5">
                                        <div className="text-[10px] text-gray-500">
                                          {planObj?.name || s.subscription?.planName || s.subscription?.plan || 'Free Store Plan'} • <strong className="text-gray-700 tabular-nums">KSh {planFee.toLocaleString()}</strong>
                                        </div>
                                        <span className={`inline-block text-[9px] font-black uppercase px-1.5 py-0.5 rounded ${isPaidPlan ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-amber-50 text-amber-800 border border-amber-200'}`}>
                                          {isPaidPlan ? '100% Full Commission' : '50% Half Commission (Free KSh 0)'}
                                        </span>
                                      </div>
                                    );
                                  })()}
                                  {s.subscription?.expiresAt && (
                                    <div className="text-[9px] text-gray-400">
                                      Exp: {new Date(s.subscription.expiresAt).toLocaleDateString()}
                                    </div>
                                  )}
                                  {(!s.active || s.subscription?.status !== 'active') && (
                                    <button
                                      type="button"
                                      onClick={() => handleAdminActivateStore(s)}
                                      className="inline-flex items-center gap-1 text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-[#0a9f35] hover:bg-[#087e2a] text-white cursor-pointer shadow-xs mt-0.5"
                                      title="Activate store without payment (Make live and accessible to everyone)"
                                    >
                                      <Sparkles className="w-2.5 h-2.5 text-yellow-300" />
                                      <span>Activate Store</span>
                                    </button>
                                  )}
                                </div>
                              </td>
                              <td className="py-3.5 px-4 font-black text-emerald-700 text-sm">
                                KSh {todaySales.toLocaleString()}
                              </td>
                              <td className="py-3.5 px-4 font-black text-gray-900 text-sm">
                                KSh {totalSales.toLocaleString()}
                              </td>
                              <td className="py-3.5 px-4 font-bold text-gray-700">
                                {s.ordersCount || 0}
                              </td>
                              <td className="py-3.5 px-4 text-right">
                                <div className="flex items-center justify-end gap-1.5">
                                  {/* Toggle Verify Button */}
                                  <button
                                    onClick={() => handleToggleVerifyStore(s)}
                                    className={`p-1.5 rounded cursor-pointer transition-colors ${
                                      s.verified
                                        ? 'text-emerald-700 hover:bg-emerald-50'
                                        : 'text-gray-400 hover:text-emerald-600 hover:bg-gray-100'
                                    }`}
                                    title={s.verified ? 'Verified Store (Click to toggle)' : 'Click to Verify & Activate Store'}
                                  >
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                  </button>

                                  {/* Toggle Suspend Button */}
                                  <button
                                    onClick={() => handleToggleSuspendStore(s)}
                                    className={`p-1.5 rounded cursor-pointer transition-colors ${
                                      s.subscription?.status === 'suspended' || s.active === false
                                        ? 'text-amber-600 hover:bg-amber-50'
                                        : 'text-gray-400 hover:text-red-600 hover:bg-gray-100'
                                    }`}
                                    title={
                                      s.subscription?.status === 'suspended' || s.active === false
                                        ? 'Unsuspend / Reactivate Store'
                                        : 'Suspend Store'
                                    }
                                  >
                                    <Ban className="w-3.5 h-3.5" />
                                  </button>

                                  {/* Resend Store Activation Notification Email & Documents */}
                                  <button
                                    onClick={() => handleOpenResendNotification(s)}
                                    className="p-1.5 text-indigo-600 hover:text-indigo-800 rounded hover:bg-indigo-50 cursor-pointer"
                                    title="Resend Store Activation Notification Email & PDF Documents"
                                  >
                                    <Mail className="w-3.5 h-3.5" />
                                  </button>

                                  {/* View & Download Store QR Code */}
                                  <button
                                    onClick={() => handleOpenStoreQrModal(s)}
                                    className="p-1.5 text-sky-600 hover:text-sky-800 rounded hover:bg-sky-50 cursor-pointer"
                                    title="View & Download Store QR Code & Certificate"
                                  >
                                    <QrCode className="w-3.5 h-3.5" />
                                  </button>

                                  <button
                                    onClick={() => setEditingStoreSub(s)}
                                    className="p-1.5 text-emerald-600 hover:text-emerald-800 rounded hover:bg-emerald-50 cursor-pointer"
                                    title="Manage Plan & Expiry"
                                  >
                                    <Settings className="w-3.5 h-3.5" />
                                  </button>

                                  {isSuperAdminAccount && (
                                    <button
                                      type="button"
                                      onClick={() => openStoreCommissionModal(s)}
                                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-extrabold text-xs cursor-pointer shadow-2xs transition-colors"
                                      title={`Set Super Admin per-product commissions for "${s.name}"`}
                                    >
                                      <Wallet className="w-3.5 h-3.5 text-emerald-700" />
                                      <span>Commissions</span>
                                    </button>
                                  )}

                                  {/* Super Admin Store Inspection Button */}
                                  <button
                                    type="button"
                                    onClick={() => handleInspectStore(s)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-extrabold text-xs cursor-pointer shadow-2xs transition-colors"
                                    title={`Open and inspect "${s.name}" storefront`}
                                  >
                                    <Eye className="w-3.5 h-3.5 text-indigo-600" />
                                    <span>Inspect</span>
                                  </button>

                                  <button
                                    onClick={() => {
                                      navigator.clipboard.writeText(storeUrl);
                                      onShowToast('Store link copied!');
                                    }}
                                    className="p-1.5 text-gray-500 hover:text-black rounded hover:bg-gray-100 cursor-pointer"
                                    title="Copy Store Link"
                                  >
                                    <Copy className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    onClick={() => handleDeleteStore(s.id, s.name)}
                                    className="p-1.5 text-red-500 hover:text-red-700 rounded hover:bg-red-50 cursor-pointer"
                                    title="Delete Store and its records"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* SECTION: STORE OWNER SUBSCRIPTION PLANS (PACKAGES) */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 sm:p-6 shadow-xs space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-gray-100">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700">
                        <CreditCard className="w-4 h-4" />
                      </span>
                      <h4 className="text-lg font-black text-gray-900 tracking-tight">
                        Store Owner Subscription Packages
                      </h4>
                    </div>
                    <p className="text-xs text-gray-500 mt-1">
                      Edit package names, prices, durations, features, ordering, or delete/create custom packages. All changes save to the database and apply to store registration and renewals.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
                    <button
                      type="button"
                      disabled={restoringDefaultPlans}
                      onClick={handleRestoreDefaultPlans}
                      className="inline-flex items-center gap-1.5 px-3 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-50"
                      title="Restore preset Free, Starter, Professional & Enterprise packages"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${restoringDefaultPlans ? 'animate-spin' : ''}`} />
                      <span>{restoringDefaultPlans ? 'Restoring...' : 'Restore Defaults'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleOpenAddPlan}
                      className="inline-flex items-center gap-2 px-4 py-2 bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-black rounded-xl shadow-xs transition-colors cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add New Plan</span>
                    </button>
                  </div>
                </div>

                {!subscriptionPlansLoaded && subscriptionPlans.length === 0 ? (
                  <div className="py-10 text-center text-xs font-bold text-gray-400">
                    Loading store subscription packages...
                  </div>
                ) : subscriptionPlans.length === 0 ? (
                  <div className="py-10 px-4 text-center rounded-2xl border border-dashed border-gray-300 bg-gray-50/70 space-y-3">
                    <p className="text-sm font-bold text-gray-700">No subscription packages configured</p>
                    <p className="text-xs text-gray-500 max-w-md mx-auto">
                      You have removed all subscription packages. Create your own custom packages or restore the starter presets.
                    </p>
                    <div className="flex items-center justify-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={handleOpenAddPlan}
                        className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-black rounded-xl cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Create Custom Package</span>
                      </button>
                      <button
                        type="button"
                        disabled={restoringDefaultPlans}
                        onClick={handleRestoreDefaultPlans}
                        className="inline-flex items-center gap-1.5 px-4 py-2 bg-white border border-gray-300 hover:bg-gray-100 text-gray-700 text-xs font-bold rounded-xl cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Restore Default Packages</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {subscriptionPlans.map((plan) => {
                      const planPrice = Number(plan.price ?? 0);
                      const isFree = planPrice <= 0;
                      return (
                        <div
                          key={plan.id}
                          className={`relative rounded-2xl p-4.5 border transition-all flex flex-col justify-between ${
                            plan.active
                              ? plan.popular
                                ? 'bg-linear-to-b from-emerald-50/60 to-white border-emerald-300 ring-2 ring-emerald-500/20'
                                : 'bg-white border-gray-200 shadow-xs'
                              : 'bg-gray-50/80 border-dashed border-gray-300 opacity-75'
                          }`}
                        >
                          {plan.popular && (
                            <div className="absolute -top-2.5 right-4 bg-emerald-600 text-white text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full shadow-xs">
                              Most Popular
                            </div>
                          )}

                          <div>
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <h5 className="font-extrabold text-gray-900 text-base">{plan.name}</h5>
                                <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-gray-400 font-mono">
                                  <span>Key: {plan.id}</span>
                                  <span>•</span>
                                  <span>Order: #{Number.isFinite(Number(plan.order)) ? Number(plan.order) : 1}</span>
                                </div>
                              </div>
                              <span
                                className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full shrink-0 ${
                                  plan.active
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : 'bg-gray-200 text-gray-600'
                                }`}
                              >
                                {plan.active ? 'Active' : 'Disabled'}
                              </span>
                            </div>

                            <div className="mt-2.5 flex items-baseline gap-1">
                              <span className="text-2xl font-black text-gray-900 tabular-nums">
                                {isFree ? 'FREE (KSh 0)' : `KSh ${planPrice.toLocaleString()}`}
                              </span>
                              <span className="text-xs text-gray-500 font-medium">/{plan.period || 'per month'}</span>
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 inline-block px-2 py-0.5 rounded-md">
                                {plan.durationDays || 30} Days Validity
                              </span>
                              <span className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${isFree ? 'bg-amber-50 text-amber-800' : 'bg-blue-50 text-blue-800'}`}>
                                {isFree ? '50% Half Commission' : '100% Full Commission'}
                              </span>
                            </div>

                            <div className="mt-3 pt-3 border-t border-gray-100 space-y-1.5">
                              <div className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">
                                Included Features:
                              </div>
                              {plan.features?.map((f, i) => (
                                <div key={i} className="text-xs text-gray-600 flex items-start gap-1.5">
                                  <span className="text-emerald-500 font-bold shrink-0">✓</span>
                                  <span>{f}</span>
                                </div>
                              ))}
                            </div>
                          </div>

                          <div className="mt-4 pt-3 border-t border-gray-100 flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => toggleSubscriptionPlanActive(plan.id, !plan.active)}
                              className={`text-[11px] font-bold px-2.5 py-1 rounded-lg cursor-pointer transition-colors ${
                                plan.active
                                  ? 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                                  : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                              }`}
                            >
                              {plan.active ? 'Disable' : 'Enable'}
                            </button>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleOpenEditPlan(plan)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-gray-700 hover:text-black bg-gray-100 hover:bg-gray-200 rounded-lg cursor-pointer transition-colors"
                                title="Edit Plan"
                              >
                                <Edit2 className="w-3 h-3" />
                                <span>Edit</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeletePlan(plan.id, plan.name)}
                                className="p-1.5 text-red-500 hover:text-red-700 hover:bg-red-50 rounded-lg cursor-pointer transition-colors"
                                title="Delete Plan"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB: SALES REPORTS (DAILY / WEEKLY / MONTHLY / YEARLY + DATE RANGE PDF + CLEAR SALES) */}
          {activeTab === 'sales' && (
            <div className="space-y-6">
              {/* Header */}
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">
                    Super Admin Sales Audit, Date Reports & Clearing
                  </h3>
                  <p className="text-xs text-gray-500">
                    Inspect Daily, Weekly, Monthly, and Whole-Year sales for every Store Owner and the Main Store, export date-filtered PDF reports, and clear sales ledgers.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleOpenMainStoreQrModal}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 text-xs font-extrabold cursor-pointer"
                  >
                    <QrCode className="w-3.5 h-3.5" />
                    <span>Main Store QR</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownloadMainStorePdf}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-extrabold cursor-pointer"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    <span>Main Store Info PDF</span>
                  </button>
                </div>
              </div>

              {/* Scope Filter Bar & Period KPIs */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-xs space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-100">
                  <div>
                    <h4 className="text-sm font-black text-gray-900 uppercase tracking-wide">
                      1. Sales Overview (Daily • Weekly • Monthly • Whole Year)
                    </h4>
                    <p className="text-[11px] text-gray-500">
                      Showing paid sales metrics for: <strong className="text-gray-800">{getScopeLabel(salesStoreFilter)}</strong>
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <label className="text-xs font-bold text-gray-600 whitespace-nowrap">Filter Scope:</label>
                    <select
                      value={salesStoreFilter}
                      onChange={(e) => setSalesStoreFilter(e.target.value)}
                      className="px-3 py-2 rounded-xl border border-gray-300 text-xs font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                    >
                      <option value="all">All System Stores (Main + All Owners)</option>
                      <option value="main">Main Store ({siteSettings?.title || 'Super Admin Hub'})</option>
                      {stores.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.ownerEmail || s.slug})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200">
                    <div className="text-[11px] font-black text-emerald-700 uppercase">Daily Sales (Today)</div>
                    <div className="text-2xl font-black text-emerald-950 mt-1">
                      KSh {salesTabPeriodStats.daily.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-emerald-700 font-semibold mt-1">
                      {salesTabPeriodStats.dailyCount} completed orders today
                    </div>
                  </div>

                  <div className="p-4 rounded-2xl bg-sky-50/70 border border-sky-200">
                    <div className="text-[11px] font-black text-sky-700 uppercase">Weekly Sales (Last 7 Days)</div>
                    <div className="text-2xl font-black text-sky-950 mt-1">
                      KSh {salesTabPeriodStats.weekly.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-sky-700 font-semibold mt-1">
                      {salesTabPeriodStats.weeklyCount} completed orders (7 days)
                    </div>
                  </div>

                  <div className="p-4 rounded-2xl bg-indigo-50/70 border border-indigo-200">
                    <div className="text-[11px] font-black text-indigo-700 uppercase">Monthly Sales (This Month)</div>
                    <div className="text-2xl font-black text-indigo-950 mt-1">
                      KSh {salesTabPeriodStats.monthly.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-indigo-700 font-semibold mt-1">
                      {salesTabPeriodStats.monthlyCount} completed orders this month
                    </div>
                  </div>

                  <div className="p-4 rounded-2xl bg-amber-50/70 border border-amber-200">
                    <div className="text-[11px] font-black text-amber-800 uppercase">
                      Whole Year ({new Date().getFullYear()})
                    </div>
                    <div className="text-2xl font-black text-amber-950 mt-1">
                      KSh {salesTabPeriodStats.yearly.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-amber-800 font-semibold mt-1">
                      {salesTabPeriodStats.yearlyCount} completed orders this year
                    </div>
                  </div>
                </div>
              </div>

              {/* Store-by-Store Breakdown Table */}
              <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-xs">
                <div className="px-5 py-4 border-b border-gray-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-gray-50/60">
                  <div>
                    <h4 className="text-sm font-black text-gray-900">
                      All Store Owners & Main Store — Period Sales Breakdown
                    </h4>
                    <p className="text-[11px] text-gray-500">
                      Compare Daily, Weekly, Monthly, and Yearly sales across your Main Store and every independent store owner.
                    </p>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold">
                      <tr>
                        <th className="py-3 px-4">Store & Owner</th>
                        <th className="py-3 px-4">Daily (Today)</th>
                        <th className="py-3 px-4">Weekly (7 Days)</th>
                        <th className="py-3 px-4">Monthly</th>
                        <th className="py-3 px-4">Whole Year ({new Date().getFullYear()})</th>
                        <th className="py-3 px-4 text-right">Quick Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {/* Main Store Row */}
                      <tr className="bg-emerald-50/30 hover:bg-emerald-50/60 transition-colors">
                        <td className="py-3.5 px-4">
                          <div className="flex items-center gap-2">
                            <span className="text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-emerald-600 text-white">
                              MAIN STORE
                            </span>
                            <span className="font-extrabold text-gray-900">
                              {siteSettings?.title || 'Bingwa Data Solutions'}
                            </span>
                          </div>
                          <div className="text-[11px] text-gray-500 mt-0.5">
                            Super Admin Hub • {siteSettings?.supportEmail || user?.email}
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-black text-emerald-700">KSh {mainStoreStats.daily.toLocaleString()}</div>
                          <div className="text-[10px] text-gray-500">{mainStoreStats.dailyCount} paid</div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-black text-gray-900">KSh {mainStoreStats.weekly.toLocaleString()}</div>
                          <div className="text-[10px] text-gray-500">{mainStoreStats.weeklyCount} paid</div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-black text-indigo-800">KSh {mainStoreStats.monthly.toLocaleString()}</div>
                          <div className="text-[10px] text-gray-500">{mainStoreStats.monthlyCount} paid</div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-black text-gray-900">KSh {mainStoreStats.yearly.toLocaleString()}</div>
                          <div className="text-[10px] text-gray-500">{mainStoreStats.yearlyCount} paid</div>
                        </td>
                        <td className="py-3.5 px-4 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setSalesStoreFilter('main')}
                              className="px-2.5 py-1 rounded-lg bg-emerald-100 hover:bg-emerald-200 text-emerald-800 font-bold text-[11px] cursor-pointer"
                            >
                              Filter & PDF
                            </button>
                            <button
                              type="button"
                              onClick={handleOpenMainStoreQrModal}
                              className="p-1.5 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-700 cursor-pointer"
                              title="Main Store QR & Info Document"
                            >
                              <QrCode className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => openClearSalesPrompt('main')}
                              className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 cursor-pointer"
                              title="Clear Main Store Sales"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>

                      {/* Independent Store Owner Rows */}
                      {stores.map((s) => {
                        const stats = computePeriodStats(orders.filter((o) => o.storeId === s.id));
                        return (
                          <tr key={s.id} className="hover:bg-gray-50/70 transition-colors">
                            <td className="py-3.5 px-4">
                              <div className="font-extrabold text-gray-900">{s.name}</div>
                              <div className="text-[11px] text-gray-500">
                                {s.ownerEmail || s.contactEmail} • <span className="font-mono text-[#0a9f35]">?store={s.slug}</span>
                              </div>
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="font-black text-emerald-700">KSh {stats.daily.toLocaleString()}</div>
                              <div className="text-[10px] text-gray-500">{stats.dailyCount} paid</div>
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="font-black text-gray-900">KSh {stats.weekly.toLocaleString()}</div>
                              <div className="text-[10px] text-gray-500">{stats.weeklyCount} paid</div>
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="font-black text-indigo-800">KSh {stats.monthly.toLocaleString()}</div>
                              <div className="text-[10px] text-gray-500">{stats.monthlyCount} paid</div>
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="font-black text-gray-900">KSh {stats.yearly.toLocaleString()}</div>
                              <div className="text-[10px] text-gray-500">{stats.yearlyCount} paid</div>
                            </td>
                            <td className="py-3.5 px-4 text-right">
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setSalesStoreFilter(s.id)}
                                  className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold text-[11px] cursor-pointer"
                                >
                                  Filter & PDF
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleOpenStoreQrModal(s)}
                                  className="p-1.5 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-700 cursor-pointer"
                                  title="Store QR & Docs"
                                >
                                  <QrCode className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openClearSalesPrompt(s.id)}
                                  className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 cursor-pointer"
                                  title={`Clear sales for ${s.name}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Section 2: Custom Date Range Lookup (Start Date & End Date) + PDF Generator */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-xs space-y-4">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-gray-100">
                  <div>
                    <h4 className="text-sm font-black text-gray-900 uppercase tracking-wide flex items-center gap-2">
                      <Calendar className="w-4 h-4 text-[#0a9f35]" />
                      <span>2. Custom Date Range Sales Lookup & PDF Generator</span>
                    </h4>
                    <p className="text-[11px] text-gray-500 mt-0.5">
                      Set a Start Date and End Date (or pick the same date for a single day's sales) and download an official PDF sales report.
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleGenerateSalesPdf}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-black shadow-sm cursor-pointer transition-colors"
                  >
                    <Download className="w-4 h-4" />
                    <span>Generate & Download Sales PDF</span>
                  </button>
                </div>

                {/* Quick Presets */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-bold text-gray-500 mr-1">Quick Range:</span>
                  {[
                    { id: 'today', label: 'Today' },
                    { id: 'yesterday', label: 'Yesterday' },
                    { id: 'week', label: 'Last 7 Days' },
                    { id: 'month', label: 'This Month' },
                    { id: 'year', label: 'Whole Year' },
                  ].map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyDatePreset(p.id as any)}
                      className="px-2.5 py-1 rounded-lg bg-gray-100 hover:bg-emerald-100 hover:text-emerald-800 text-gray-700 text-[11px] font-bold cursor-pointer transition-colors"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                {/* Inputs Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Store Scope</label>
                    <select
                      value={salesStoreFilter}
                      onChange={(e) => setSalesStoreFilter(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                    >
                      <option value="all">All System Stores</option>
                      <option value="main">Main Store (Super Admin)</option>
                      {stores.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Start Date</label>
                    <input
                      type="date"
                      value={salesStartDate}
                      onChange={(e) => setSalesStartDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">End Date</label>
                    <input
                      type="date"
                      value={salesEndDate}
                      onChange={(e) => setSalesEndDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Transaction Status</label>
                    <select
                      value={salesStatusFilter}
                      onChange={(e) => setSalesStatusFilter(e.target.value as 'completed' | 'all')}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                    >
                      <option value="completed">Completed Sales Only (Paid)</option>
                      <option value="all">All Transactions (Paid + Pending/Failed)</option>
                    </select>
                  </div>
                </div>

                {/* Live Filtered Range Summary Strip */}
                <div className="bg-emerald-50/70 border border-emerald-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex flex-wrap items-center gap-4 tabular-nums">
                    <div>
                      <span className="text-gray-500 font-medium">Range: </span>
                      <strong className="text-gray-900">
                        {salesStartDate} → {salesEndDate}
                      </strong>
                    </div>
                    <div>
                      <span className="text-gray-500 font-medium">Matching Orders: </span>
                      <strong className="text-gray-900">{customRangeOrders.length}</strong>
                    </div>
                    <div>
                      <span className="text-gray-500 font-medium">Completed Paid: </span>
                      <strong className="text-emerald-700">{customRangeCompletedOrders.length}</strong>
                    </div>
                  </div>
                  <div className="text-sm font-black text-emerald-800 tabular-nums">
                    Range Gross Sales: KSh {customRangeRevenue.toLocaleString()}
                  </div>
                </div>

                {/* Visual Growth Trends (Recharts: Daily Sales Volume & Revenue Comparison) */}
                <div className="border border-gray-200 rounded-2xl bg-slate-50/50 p-4 sm:p-5 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-200">
                    <div>
                      <h5 className="text-sm font-black text-gray-900 flex items-center gap-2">
                        <TrendingUp className="w-4 h-4 text-[#0a9f35]" />
                        <span>Visual Growth Trends — Daily Volume & Revenue</span>
                      </h5>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-500 mt-0.5 tabular-nums">
                        <span>{getScopeLabel(salesStoreFilter)}</span>
                        <span aria-hidden="true">·</span>
                        <span>Daily Avg: <strong className="text-gray-800">KSh {dailyAvgRevenue.toLocaleString()}</strong></span>
                        {peakDayEntry && (peakDayEntry.revenue > 0 || peakDayEntry.volume > 0) && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              Peak Day: <strong className="text-emerald-700">{peakDayEntry.label}</strong> (KSh {peakDayEntry.revenue.toLocaleString()} · {peakDayEntry.volume} orders)
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="inline-flex items-center gap-1 p-1 bg-white border border-gray-200 rounded-xl self-start sm:self-auto">
                      <button
                        type="button"
                        onClick={() => setSalesChartMode('trend')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer transition-colors ${
                          salesChartMode === 'trend'
                            ? 'bg-[#0a9f35] text-white shadow-2xs'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Daily Revenue & Volume
                      </button>
                      <button
                        type="button"
                        onClick={() => setSalesChartMode('stores')}
                        className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer transition-colors ${
                          salesChartMode === 'stores'
                            ? 'bg-[#0a9f35] text-white shadow-2xs'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Store Comparison
                      </button>
                    </div>
                  </div>

                  {salesChartMode === 'trend' ? (
                    dailyTrendData.length === 0 ? (
                      <div className="h-64 flex flex-col items-center justify-center text-center px-4 text-xs text-gray-500 space-y-2">
                        <BarChart3 className="w-8 h-8 text-gray-300" />
                        <p className="font-bold text-gray-700">No date range selected for growth trends.</p>
                        <button
                          type="button"
                          onClick={() => applyDatePreset('month')}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white font-bold cursor-pointer"
                        >
                          Load This Month
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="h-72 w-full">
                          <ResponsiveContainer width="100%" height="100%">
                            <ComposedChart data={dailyTrendData} margin={{ top: 10, right: 12, left: 0, bottom: 5 }}>
                              <defs>
                                <linearGradient id="salesRevenueFill" x1="0" y1="0" x2="0" y2="1">
                                  <stop offset="5%" stopColor="#0a9f35" stopOpacity={0.32} />
                                  <stop offset="95%" stopColor="#0a9f35" stopOpacity={0.02} />
                                </linearGradient>
                              </defs>
                              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                              <XAxis
                                dataKey="label"
                                tick={{ fontSize: 11, fill: '#64748b' }}
                                tickLine={false}
                                axisLine={{ stroke: '#cbd5e1' }}
                                minTickGap={18}
                              />
                              <YAxis
                                yAxisId="rev"
                                tick={{ fontSize: 11, fill: '#0a9f35' }}
                                tickLine={false}
                                axisLine={false}
                                tickFormatter={(v) => `KSh ${Number(v).toLocaleString()}`}
                                width={74}
                              />
                              <YAxis
                                yAxisId="vol"
                                orientation="right"
                                allowDecimals={false}
                                tick={{ fontSize: 11, fill: '#4f46e5' }}
                                tickLine={false}
                                axisLine={false}
                                tickFormatter={(v) => `${v} ord`}
                                width={50}
                              />
                              <Tooltip
                                content={({ active, payload }) => {
                                  if (!active || !payload || payload.length === 0) return null;
                                  const row = payload[0]?.payload;
                                  if (!row) return null;
                                  return (
                                    <div className="bg-slate-900 text-white rounded-xl px-3.5 py-2.5 shadow-lg border border-slate-700 text-xs space-y-1 tabular-nums">
                                      <div className="font-bold text-slate-200 border-b border-slate-700 pb-1">
                                        {row.fullDate}
                                      </div>
                                      <div className="flex items-center justify-between gap-4">
                                        <span className="text-emerald-400 font-semibold">Revenue:</span>
                                        <span className="font-black">KSh {Number(row.revenue || 0).toLocaleString()}</span>
                                      </div>
                                      <div className="flex items-center justify-between gap-4">
                                        <span className="text-indigo-300 font-semibold">Sales Volume:</span>
                                        <span className="font-black">{row.volume} orders</span>
                                      </div>
                                      {salesStoreFilter === 'all' && (
                                        <div className="pt-1 border-t border-slate-800 text-[10px] text-slate-400 space-y-0.5">
                                          <div className="flex justify-between gap-4">
                                            <span>Main Store:</span>
                                            <span>KSh {Number(row.mainRevenue || 0).toLocaleString()}</span>
                                          </div>
                                          <div className="flex justify-between gap-4">
                                            <span>Vendor Stores:</span>
                                            <span>KSh {Number(row.storesRevenue || 0).toLocaleString()}</span>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  );
                                }}
                              />
                              <Legend wrapperStyle={{ fontSize: '12px', paddingTop: '6px' }} />
                              <Bar
                                yAxisId="vol"
                                dataKey="volume"
                                name="Daily Sales Volume (Orders)"
                                fill="#6366f1"
                                radius={[4, 4, 0, 0]}
                                maxBarSize={26}
                                fillOpacity={0.85}
                              />
                              <Area
                                yAxisId="rev"
                                type="monotone"
                                dataKey="revenue"
                                name="Daily Revenue (KSh)"
                                stroke="#0a9f35"
                                strokeWidth={2.5}
                                fillOpacity={1}
                                fill="url(#salesRevenueFill)"
                                activeDot={{ r: 5, fill: '#0a9f35', stroke: '#ffffff', strokeWidth: 2 }}
                              />
                            </ComposedChart>
                          </ResponsiveContainer>
                        </div>
                        {customRangeOrders.length === 0 && (
                          <div className="text-center text-[11px] text-gray-500 pt-1">
                            No transactions recorded between {salesStartDate} and {salesEndDate} yet.{' '}
                            <button
                              type="button"
                              onClick={() => applyDatePreset('year')}
                              className="text-[#0a9f35] font-bold underline cursor-pointer"
                            >
                              Switch to Whole Year
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  ) : storeComparisonData.length === 0 ? (
                    <div className="h-64 flex flex-col items-center justify-center text-center px-4 text-xs text-gray-500 space-y-2">
                      <BarChart3 className="w-8 h-8 text-gray-300" />
                      <p className="font-bold text-gray-700">No store sales data found in {salesStartDate} → {salesEndDate}.</p>
                    </div>
                  ) : (
                    <div className="h-72 w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={storeComparisonData} margin={{ top: 10, right: 12, left: 0, bottom: 5 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                          <XAxis
                            dataKey="name"
                            tick={{ fontSize: 11, fill: '#475569' }}
                            tickLine={false}
                            axisLine={{ stroke: '#cbd5e1' }}
                          />
                          <YAxis
                            yAxisId="rev"
                            tick={{ fontSize: 11, fill: '#0a9f35' }}
                            tickLine={false}
                            axisLine={false}
                            tickFormatter={(v) => `KSh ${Number(v).toLocaleString()}`}
                            width={74}
                          />
                          <YAxis
                            yAxisId="vol"
                            orientation="right"
                            allowDecimals={false}
                            tick={{ fontSize: 11, fill: '#4f46e5' }}
                            tickLine={false}
                            axisLine={false}
                            tickFormatter={(v) => `${v} ord`}
                            width={50}
                          />
                          <Tooltip
                            content={({ active, payload }) => {
                              if (!active || !payload || payload.length === 0) return null;
                              const row = payload[0]?.payload;
                              if (!row) return null;
                              return (
                                <div className="bg-slate-900 text-white rounded-xl px-3.5 py-2.5 shadow-lg border border-slate-700 text-xs space-y-1 tabular-nums">
                                  <div className="font-bold text-slate-200 border-b border-slate-700 pb-1">
                                    {row.fullName}
                                  </div>
                                  <div className="flex items-center justify-between gap-4">
                                    <span className="text-emerald-400 font-semibold">Revenue:</span>
                                    <span className="font-black">KSh {Number(row.revenue || 0).toLocaleString()}</span>
                                  </div>
                                  <div className="flex items-center justify-between gap-4">
                                    <span className="text-indigo-300 font-semibold">Orders Volume:</span>
                                    <span className="font-black">{row.volume} orders</span>
                                  </div>
                                </div>
                              );
                            }}
                          />
                          <Legend wrapperStyle={{ fontSize: '12px', paddingTop: '6px' }} />
                          <Bar
                            yAxisId="rev"
                            dataKey="revenue"
                            name="Store Revenue (KSh)"
                            fill="#0a9f35"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={38}
                          />
                          <Bar
                            yAxisId="vol"
                            dataKey="volume"
                            name="Order Volume"
                            fill="#4f46e5"
                            radius={[6, 6, 0, 0]}
                            maxBarSize={24}
                          />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  )}
                </div>

                {/* Preview Table */}
                <div className="border border-gray-200 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto max-h-96 overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold sticky top-0">
                        <tr>
                          <th className="py-2.5 px-3">Date & Time</th>
                          <th className="py-2.5 px-3">Store</th>
                          <th className="py-2.5 px-3">Customer Phone</th>
                          <th className="py-2.5 px-3">Product / Bundle</th>
                          <th className="py-2.5 px-3">Receipt / Ref</th>
                          <th className="py-2.5 px-3">Status</th>
                          <th className="py-2.5 px-3 text-right">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {customRangeOrders.length === 0 ? (
                          <tr>
                            <td colSpan={7} className="py-8 text-center text-gray-400">
                              No sales found between {salesStartDate} and {salesEndDate} for this filter.
                            </td>
                          </tr>
                        ) : (
                          customRangeOrders.map((o) => {
                            const d = getOrderDate(o);
                            const storeObj =
                              o.storeId && o.storeId !== 'main' ? stores.find((s) => s.id === o.storeId) : null;
                            return (
                              <tr key={o.id} className="hover:bg-gray-50/70">
                                <td className="py-2.5 px-3 text-gray-600 whitespace-nowrap">
                                  {d ? d.toLocaleString('en-KE', { dateStyle: 'short', timeStyle: 'short' }) : 'Recent'}
                                </td>
                                <td className="py-2.5 px-3 font-bold text-gray-800">
                                  {o.storeName || storeObj?.name || siteSettings?.title || 'Main Store'}
                                </td>
                                <td className="py-2.5 px-3 font-mono text-gray-700">
                                  {maskPhoneNumber(o.recipientPhone || o.payerPhone)}
                                </td>
                                <td className="py-2.5 px-3 font-semibold text-gray-900">{o.bundleName}</td>
                                <td className="py-2.5 px-3 font-mono text-gray-500">
                                  {o.mpesaRef || o.id}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                                      o.status === 'completed'
                                        ? 'bg-emerald-100 text-emerald-800'
                                        : o.status === 'failed' || o.status === 'cancelled'
                                        ? 'bg-red-100 text-red-700'
                                        : 'bg-amber-100 text-amber-800'
                                    }`}
                                  >
                                    {o.status}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-right font-black text-gray-900 tabular-nums">
                                  KSh {(Number(o.amount) || 0).toLocaleString()}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* Section 3: Super Admin Clear Sales Management (Single Dropdown + Clear Button) */}
              <div className="bg-white rounded-2xl border border-red-200 p-5 shadow-xs space-y-4">
                <div className="flex items-start gap-3 pb-3 border-b border-red-100">
                  <div className="p-2 rounded-xl bg-red-50 text-red-600 shrink-0">
                    <AlertTriangle className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="text-sm font-black text-red-950 uppercase tracking-wide">
                      3. Super Admin Clear Sales Management
                    </h4>
                    <p className="text-xs text-gray-600 mt-0.5">
                      Use the dropdown menu to choose whether to clear Whole System Sales, Main Store Sales, or a Selected Store&apos;s Sales, then click Clear to execute.
                    </p>
                  </div>
                </div>

                <div className="flex flex-col md:flex-row md:items-end gap-3">
                  <div className="flex-1">
                    <label
                      htmlFor="clear-sales-scope-select"
                      className="block text-xs font-bold text-gray-700 mb-1.5"
                    >
                      Select Orders / Sales Scope to Clear
                    </label>
                    <select
                      id="clear-sales-scope-select"
                      value={clearSalesTarget}
                      onChange={(e) => setClearSalesTarget(e.target.value)}
                      className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 text-xs font-bold bg-white text-gray-900 focus:outline-none focus:border-red-500 cursor-pointer"
                    >
                      <option value="">-- Choose Whole System, Main Store, or Selected Store --</option>
                      <option value="all">
                        Whole System Sales — All Stores + Main Store ({orders.length} orders · KSh {totalRevenue.toLocaleString()})
                      </option>
                      <option value="main">
                        Main Store Sales — {siteSettings?.title || 'Super Admin Store'} ({orders.filter(isMainStoreOrder).length} orders · KSh {mainStoreStats.totalAllTime.toLocaleString()})
                      </option>
                      {stores.length > 0 && (
                        <optgroup label="Selected Store Sales">
                          {stores.map((s) => {
                            const storeOrderCount = orders.filter((o) => o.storeId === s.id).length;
                            return (
                              <option key={s.id} value={s.id}>
                                Selected Store: {s.name} ({storeOrderCount} orders · KSh {getStoreTotalSales(s.id).toLocaleString()})
                              </option>
                            );
                          })}
                        </optgroup>
                      )}
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={!clearSalesTarget}
                    onClick={() => openClearSalesPrompt(clearSalesTarget)}
                    className="px-6 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-45 disabled:cursor-not-allowed text-white text-xs font-black cursor-pointer inline-flex items-center justify-center gap-2 transition-colors shadow-xs shrink-0 whitespace-nowrap"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>Clear</span>
                  </button>
                </div>

                {clearSalesTarget && (() => {
                  const targetOrders = getOrdersByScope(clearSalesTarget);
                  const targetRev = targetOrders
                    .filter((o) => o.status === 'completed')
                    .reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
                  return (
                    <div className="bg-red-50/70 border border-red-200 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-red-900 tabular-nums">
                      <div>
                        <span className="font-semibold">Selected Target: </span>
                        <strong>{getScopeLabel(clearSalesTarget)}</strong>
                      </div>
                      <div className="font-bold">
                        {targetOrders.length} orders · KSh {targetRev.toLocaleString()} will be cleared
                      </div>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {/* TAB 5: ORDERS & TRANSACTIONS */}
          {activeTab === 'orders' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">Orders & STK Push Log</h3>
                  <p className="text-xs text-gray-500">
                    Real-time transaction stream for both guest purchases and registered member orders.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    placeholder="Search phone or M-Pesa..."
                    value={orderSearch}
                    onChange={(e) => setOrderSearch(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none"
                  />

                  <select
                    value={orderStatusFilter}
                    onChange={(e) => setOrderStatusFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white font-bold"
                  >
                    <option value="all">All Statuses ({orders.length})</option>
                    <option value="completed">Completed</option>
                    <option value="processing">Processing</option>
                    <option value="pending">Pending STK</option>
                    <option value="failed">Failed</option>
                  </select>

                  <button
                    type="button"
                    onClick={handleExportOrdersCsv}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold transition-all shadow-xs cursor-pointer"
                    title="Export filtered orders to CSV spreadsheet"
                  >
                    <Download className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Export CSV</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-gray-300 hover:bg-gray-100 text-gray-700 text-xs font-bold transition-all cursor-pointer"
                    title="Print Orders Summary"
                  >
                    <Printer className="w-3.5 h-3.5 text-gray-600" />
                    <span>Print</span>
                  </button>
                </div>
              </div>

              {/* Organized Order Metrics Summary */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3.5">
                <div className="bg-white p-3.5 sm:p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-gray-400 uppercase">Total Orders</div>
                  <div className="text-xl sm:text-2xl font-black text-gray-900 mt-0.5">{orders.length}</div>
                  <div className="text-[10px] text-gray-500 mt-0.5">All customer transactions</div>
                </div>

                <div className="bg-white p-3.5 sm:p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-emerald-600 uppercase">Total Revenue</div>
                  <div className="text-xl sm:text-2xl font-black text-[#0a9f35] mt-0.5">
                    KSh {orders.filter((o) => o.status === 'completed').reduce((sum, o) => sum + o.amount, 0).toLocaleString()}
                  </div>
                  <div className="text-[10px] text-emerald-600 mt-0.5">Verified completed sales</div>
                </div>

                <div className="bg-white p-3.5 sm:p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-blue-600 uppercase">Completed</div>
                  <div className="text-xl sm:text-2xl font-black text-blue-900 mt-0.5">
                    {orders.filter((o) => o.status === 'completed').length}
                  </div>
                  <div className="text-[10px] text-blue-600 mt-0.5">Successfully activated</div>
                </div>

                <div className="bg-white p-3.5 sm:p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-[11px] font-bold text-amber-600 uppercase">Pending STK</div>
                  <div className="text-xl sm:text-2xl font-black text-amber-800 mt-0.5">
                    {orders.filter((o) => o.status === 'pending' || o.status === 'processing').length}
                  </div>
                  <div className="text-[10px] text-amber-600 mt-0.5">Awaiting PIN or in flight</div>
                </div>
              </div>

              {/* Orders Table */}
              <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold">
                      <tr>
                        <th className="py-3 px-4">Order ID & Date</th>
                        <th className="py-3 px-4">Customer</th>
                        <th className="py-3 px-4">Recipient Phone</th>
                        <th className="py-3 px-4">Payment Phone</th>
                        <th className="py-3 px-4">Bundle Item</th>
                        <th className="py-3 px-4">Amount</th>
                        <th className="py-3 px-4">Transaction Status</th>
                        <th className="py-3 px-4 text-right">Gateway Mode</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {filteredOrders.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="py-8 text-center text-gray-400">
                            No orders found.
                          </td>
                        </tr>
                      ) : (
                        filteredOrders.map((o) => (
                          <tr key={o.id} className="hover:bg-gray-50/70 transition-colors">
                            <td className="py-3 px-4">
                              <span className="font-mono text-[11px] font-bold text-gray-800">
                                {o.id}
                              </span>
                              {o.mpesaRef && o.mpesaRef !== o.id && (
                                <div className="text-[10px] text-emerald-700 font-mono font-bold">
                                  Ref: {o.mpesaRef}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-4">
                              <span
                                className={`text-[10px] font-extrabold uppercase px-2 py-0.5 rounded ${
                                  o.customerType === 'registered'
                                    ? 'bg-blue-50 text-blue-700'
                                    : 'bg-gray-100 text-gray-600'
                                }`}
                              >
                                {o.customerType}
                              </span>
                            </td>
                            <td className="py-3 px-4 font-mono font-bold text-gray-800">
                              {maskPhoneNumber(o.recipientPhone)}
                            </td>
                            <td className="py-3 px-4 font-mono text-gray-600">{maskPhoneNumber(o.payerPhone)}</td>
                            <td className="py-3 px-4">
                              <div className="font-bold text-gray-900">{o.bundleName}</div>
                              <div className="text-[10px] text-gray-400">
                                {o.network} • {o.category}
                              </div>
                              {o.category === 'airtime' && o.airtimeStatus && (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`text-[10px] font-black uppercase px-1.5 py-0.5 rounded ${
                                      o.airtimeStatus === 'dispatched'
                                        ? 'bg-emerald-100 text-emerald-800'
                                        : o.airtimeStatus === 'failed'
                                        ? 'bg-red-100 text-red-800'
                                        : 'bg-amber-100 text-amber-800'
                                    }`}
                                    title={o.airtimeDispatchMessage || ''}
                                  >
                                    Instalipa: {o.airtimeStatus}
                                  </span>
                                  {isSuperAdminAccount &&
                                    o.status === 'completed' &&
                                    o.airtimeStatus !== 'dispatched' && (
                                      <button
                                        type="button"
                                        onClick={() => handleRetryAirtimeDispatch(o.id)}
                                        disabled={retryingAirtimeOrderId === o.id}
                                        className="text-[10px] font-black px-2 py-0.5 rounded bg-gray-900 hover:bg-black text-white cursor-pointer disabled:opacity-50"
                                      >
                                        {retryingAirtimeOrderId === o.id ? 'Sending...' : 'Trigger Instalipa'}
                                      </button>
                                    )}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-4 font-black text-gray-900">
                              KSh {o.amount.toLocaleString()}
                            </td>
                            <td className="py-3 px-4">
                              <span
                                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[10px] font-black uppercase ${
                                  o.status === 'completed'
                                    ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                    : o.status === 'processing'
                                    ? 'bg-blue-100 text-blue-800 border border-blue-200'
                                    : o.status === 'failed'
                                    ? 'bg-red-100 text-red-800 border border-red-200'
                                    : o.status === 'cancelled'
                                    ? 'bg-gray-100 text-gray-700 border border-gray-300'
                                    : o.status === 'insufficient_funds'
                                    ? 'bg-amber-100 text-amber-900 border border-amber-300'
                                    : 'bg-amber-100 text-amber-800 border border-amber-200'
                                }`}
                              >
                                {o.status === 'completed' && <CheckCircle2 className="w-3 h-3 text-emerald-600" />}
                                {o.status === 'pending' && <Clock className="w-3 h-3 text-amber-600 animate-spin" />}
                                {o.status === 'cancelled' && <XCircle className="w-3 h-3 text-gray-500" />}
                                {o.status === 'failed' && <AlertCircle className="w-3 h-3 text-red-600" />}
                                <span>
                                  {o.status === 'completed'
                                    ? 'Completed (Paid)'
                                    : o.status === 'cancelled'
                                    ? 'Cancelled by User'
                                    : o.status === 'failed'
                                    ? 'Failed / Timed Out'
                                    : o.status === 'insufficient_funds'
                                    ? 'Insufficient Balance'
                                    : 'Pending (Waiting PIN)'}
                                </span>
                              </span>
                            </td>
                            <td className="py-3 px-4 text-right">
                              <span
                                className="inline-flex items-center gap-1 text-[11px] font-mono font-bold text-gray-500 bg-gray-50 px-2.5 py-1 rounded-lg border border-gray-200"
                                title="Transaction status is automatically updated by payment servers (Completed, Cancelled, Pending, Failed after 3 mins)"
                              >
                                <Lock className="w-3 h-3 text-gray-400" />
                                <span>Auto M-Pesa</span>
                              </span>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* TAB 6: SITE CONTENT & DYNAMIC TEXTS */}
          {activeTab === 'content' && (
            <div className="w-full space-y-6">
              <div>
                <h3 className="text-xl font-extrabold text-gray-900">
                  Dynamic Content, Checkout Guide & Terms
                </h3>
                <p className="text-xs text-gray-500">
                  Instantly configure the 4-step checkout guide, wholesale reliability benefits, legal terms & conditions, and support contacts.
                </p>
              </div>

              <form onSubmit={handleSaveContent} className="space-y-6">
                {/* CARD 1: CHECKOUT GUIDE EDITOR (Image 2) */}
                <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-xs space-y-5">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-gray-100 gap-2">
                    <div>
                      <h4 className="text-sm font-extrabold text-gray-900 flex items-center gap-2">
                        <ListOrdered className="w-4 h-4 text-[#0a9f35]" />
                        <span>Simple 4-Step Checkout Configuration (Checkout Guide Page)</span>
                      </h4>
                      <p className="text-xs text-gray-500">
                        Admin controls for the dedicated step-by-step checkout guide page and benefit cards.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setContentForm({
                          ...contentForm,
                          checkoutGuide: DEFAULT_CHECKOUT_GUIDE,
                        });
                        onShowToast('Reset checkout guide to standard defaults.');
                      }}
                      className="text-xs font-bold text-gray-500 hover:text-gray-900 flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reset Guide to Defaults</span>
                    </button>
                  </div>

                  {/* Header Title & Badge */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        Guide Page Headline
                      </label>
                      <input
                        type="text"
                        value={contentForm.checkoutGuide?.headline || ''}
                        onChange={(e) =>
                          setContentForm({
                            ...contentForm,
                            checkoutGuide: {
                              ...(contentForm.checkoutGuide || DEFAULT_CHECKOUT_GUIDE),
                              headline: e.target.value,
                            },
                          })
                        }
                        placeholder="Simple 4-Step Checkout"
                        className="w-full px-4 py-2 rounded-xl border border-gray-200 text-xs font-bold"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        Guide Page Badge
                      </label>
                      <input
                        type="text"
                        value={contentForm.checkoutGuide?.badge || ''}
                        onChange={(e) =>
                          setContentForm({
                            ...contentForm,
                            checkoutGuide: {
                              ...(contentForm.checkoutGuide || DEFAULT_CHECKOUT_GUIDE),
                              badge: e.target.value,
                            },
                          })
                        }
                        placeholder="No Account Required"
                        className="w-full px-4 py-2 rounded-xl border border-gray-200 text-xs font-bold"
                      />
                    </div>
                  </div>

                  {/* 4 Checkout Steps */}
                  <div>
                    <label className="block text-xs font-black uppercase text-gray-600 mb-3 tracking-wider">
                      The 4 Step-by-Step Checkout Cards
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {(contentForm.checkoutGuide?.steps || DEFAULT_CHECKOUT_GUIDE.steps).map((step, idx) => (
                        <div key={idx} className="p-3.5 rounded-xl border border-gray-200 bg-gray-50/70 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded bg-emerald-100 text-emerald-800">
                              Step {step.num || `0${idx + 1}`}
                            </span>
                            <span className="text-[11px] font-bold text-gray-400">Card #{idx + 1}</span>
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-gray-600 mb-0.5">
                              Step Title
                            </label>
                            <input
                              type="text"
                              value={step.title}
                              onChange={(e) => {
                                const guide = contentForm.checkoutGuide || DEFAULT_CHECKOUT_GUIDE;
                                const newSteps = [...guide.steps];
                                newSteps[idx] = { ...newSteps[idx], title: e.target.value };
                                setContentForm({
                                  ...contentForm,
                                  checkoutGuide: { ...guide, steps: newSteps },
                                });
                              }}
                              className="w-full px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-bold bg-white"
                            />
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-gray-600 mb-0.5">
                              Step Description
                            </label>
                            <textarea
                              rows={2}
                              value={step.desc}
                              onChange={(e) => {
                                const guide = contentForm.checkoutGuide || DEFAULT_CHECKOUT_GUIDE;
                                const newSteps = [...guide.steps];
                                newSteps[idx] = { ...newSteps[idx], desc: e.target.value };
                                setContentForm({
                                  ...contentForm,
                                  checkoutGuide: { ...guide, steps: newSteps },
                                });
                              }}
                              className="w-full px-3 py-1.5 rounded-lg border border-gray-200 text-xs bg-white"
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* 4 Benefit Cards */}
                  <div className="pt-3 border-t border-gray-100">
                    <label className="block text-xs font-black uppercase text-gray-600 mb-3 tracking-wider">
                      The 4 Trust & Wholesale Benefit Cards
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {(contentForm.checkoutGuide?.benefits || DEFAULT_CHECKOUT_GUIDE.benefits).map((b, idx) => (
                        <div key={idx} className="p-3.5 rounded-xl border border-gray-200 bg-gray-50/70 space-y-2">
                          <div className="text-[10px] font-black uppercase text-gray-500">
                            Benefit #{idx + 1}
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-gray-600 mb-0.5">
                              Benefit Title
                            </label>
                            <input
                              type="text"
                              value={b.title}
                              onChange={(e) => {
                                const guide = contentForm.checkoutGuide || DEFAULT_CHECKOUT_GUIDE;
                                const newBenefits = [...guide.benefits];
                                newBenefits[idx] = { ...newBenefits[idx], title: e.target.value };
                                setContentForm({
                                  ...contentForm,
                                  checkoutGuide: { ...guide, benefits: newBenefits },
                                });
                              }}
                              className="w-full px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-bold bg-white"
                            />
                          </div>

                          <div>
                            <label className="block text-[11px] font-bold text-gray-600 mb-0.5">
                              Benefit Description
                            </label>
                            <input
                              type="text"
                              value={b.desc}
                              onChange={(e) => {
                                const guide = contentForm.checkoutGuide || DEFAULT_CHECKOUT_GUIDE;
                                const newBenefits = [...guide.benefits];
                                newBenefits[idx] = { ...newBenefits[idx], desc: e.target.value };
                                setContentForm({
                                  ...contentForm,
                                  checkoutGuide: { ...guide, benefits: newBenefits },
                                });
                              }}
                              className="w-full px-3 py-1.5 rounded-lg border border-gray-200 text-xs bg-white"
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* CARD 2: TERMS AND CONDITIONS EDITOR */}
                <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-xs space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-gray-100 gap-2">
                    <div>
                      <h4 className="text-sm font-extrabold text-gray-900 flex items-center gap-2">
                        <FileText className="w-4 h-4 text-[#0a9f35]" />
                        <span>Terms & Conditions Page Content</span>
                      </h4>
                      <p className="text-xs text-gray-500">
                        Accessible via the "Terms and Conditions" button on the checkout guide page.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setContentForm({
                          ...contentForm,
                          termsAndConditions: DEFAULT_TERMS_AND_CONDITIONS,
                        });
                        onShowToast('Reset terms and conditions to standard legal defaults.');
                      }}
                      className="text-xs font-bold text-gray-500 hover:text-gray-900 flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Reset Terms to Defaults</span>
                    </button>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-gray-700 mb-1">
                      Terms and Conditions Text (Supports Markdown Headings `###` and bullet points)
                    </label>
                    <textarea
                      rows={12}
                      value={contentForm.termsAndConditions || ''}
                      onChange={(e) =>
                        setContentForm({ ...contentForm, termsAndConditions: e.target.value })
                      }
                      placeholder="Enter legal terms and conditions..."
                      className="w-full p-4 rounded-xl border border-gray-200 text-xs font-mono leading-relaxed bg-gray-50/50"
                    />
                  </div>
                </div>

                {/* CARD 3: HUB LOGO, CONTACTS & PAYBILL */}
                <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-xs space-y-4">
                  <h4 className="text-sm font-extrabold text-gray-900 pb-2 border-b border-gray-100">
                    Hub Store Logo, Contacts &amp; Payment Coordinates
                  </h4>

                  <div className="p-3.5 rounded-xl border border-gray-200 bg-gray-50/70 space-y-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-gray-800">Main Hub Store Logo (Optional)</span>
                      <span className="text-[10px] text-gray-500">PNG, JPG, WEBP, GIF • Max 2MB</span>
                    </div>
                    <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                      {sanitizeSafeCatalogOrImageUrl(contentForm.storeLogoUrl) ? (
                        <img
                          src={sanitizeSafeCatalogOrImageUrl(contentForm.storeLogoUrl)}
                          alt={contentForm.title || 'Main Store Logo'}
                          className="w-14 h-14 rounded-2xl object-cover border border-gray-200 bg-white shrink-0 shadow-xs"
                        />
                      ) : (
                        <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 text-[#0a9f35] flex items-center justify-center shrink-0">
                          <StoreIcon className="w-6 h-6" />
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-emerald-50 border border-gray-300 text-gray-800 font-bold text-xs cursor-pointer">
                          <Upload className="w-3.5 h-3.5 text-[#0a9f35]" />
                          <span>{uploadingHubLogo ? 'Loading...' : contentForm.storeLogoUrl ? 'Change Hub Logo' : 'Upload Hub Logo'}</span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp,image/gif"
                            onChange={handleHubLogoUpload}
                            className="hidden"
                          />
                        </label>
                        {contentForm.storeLogoUrl && (
                          <button
                            type="button"
                            onClick={() => setContentForm((prev) => ({ ...prev, storeLogoUrl: null }))}
                            className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 font-bold text-xs cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Remove Logo</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        Customer Support Phone
                      </label>
                      <input
                        type="text"
                        value={contentForm.supportPhone}
                        onChange={(e) => setContentForm({ ...contentForm, supportPhone: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        Support Email
                      </label>
                      <input
                        type="text"
                        value={contentForm.supportEmail}
                        onChange={(e) => setContentForm({ ...contentForm, supportEmail: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        M-Pesa Business / Paybill Number
                      </label>
                      <input
                        type="text"
                        value={contentForm.paybillNumber}
                        onChange={(e) => setContentForm({ ...contentForm, paybillNumber: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs font-mono font-bold"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-gray-700 mb-1">
                        Account Name
                      </label>
                      <input
                        type="text"
                        value={contentForm.accountName}
                        onChange={(e) => setContentForm({ ...contentForm, accountName: e.target.value })}
                        className="w-full px-3 py-2 rounded-xl border border-gray-200 text-xs font-bold"
                      />
                    </div>
                  </div>

                  <div className="pt-2 border-t border-gray-100 space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-bold text-gray-700">Top Announcement Banner</label>
                      <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-gray-600">
                        <input
                          type="checkbox"
                          checked={contentForm.showAnnouncement}
                          onChange={(e) =>
                            setContentForm({ ...contentForm, showAnnouncement: e.target.checked })
                          }
                          className="rounded text-[#0a9f35]"
                        />
                        <span>Show Banner</span>
                      </label>
                    </div>
                    <input
                      type="text"
                      value={contentForm.announcement}
                      onChange={(e) => setContentForm({ ...contentForm, announcement: e.target.value })}
                      className="w-full px-4 py-2 rounded-xl border border-gray-200 text-xs font-semibold"
                    />
                  </div>
                </div>

                <div className="pt-2 flex justify-end">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold text-xs transition-all shadow-md cursor-pointer"
                  >
                    <Save className="w-4 h-4" />
                    <span>Save All Changes to Live Frontend</span>
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* TAB: ADMIN ACCOUNT & HUB SETTINGS */}
          {activeTab === 'settings' && (
            <div className="w-full space-y-5">
              <div>
                <h3 className="text-xl font-extrabold text-gray-900 flex items-center gap-2">
                  <Settings className="w-5 h-5 text-[#0a9f35]" />
                  <span>Admin Account, Logo &amp; OTP Contact Settings</span>
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  Manage your main store logo, public support phone &amp; email, change your login email via OTP sent to the new address, or change your phone number via email OTP confirmation.
                </p>
              </div>
              <UnifiedAccountSettingsPanel onShowToast={onShowToast} />
            </div>
          )}

          {/* TAB 7: M-PESA DUAL PAYMENT GATEWAY (VERCEL ENVIRONMENT CREDENTIALS) */}
          {activeTab === 'mpesa' && (
            <div className="space-y-8">
              {/* M-PESA DUAL PAYMENT GATEWAY (TILL & PAYBILL) & VERCEL ENVIRONMENT KEYS */}
              <div className="bg-white rounded-2xl border border-gray-200 shadow-xs overflow-hidden">
                <div className="p-5 sm:p-6 border-b border-gray-100 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-gradient-to-r from-emerald-50 via-white to-sky-50">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Smartphone className="w-5 h-5 text-[#0a9f35]" />
                      <h4 className="text-base sm:text-lg font-extrabold text-gray-900">
                        M-Pesa Dual Payment Gateway &amp; Hosting Environment Keys
                      </h4>
                      <span className="text-[10px] font-black uppercase bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-md">
                        {vercelMpesaStatus?.environment ? vercelMpesaStatus.environment.toUpperCase() : 'PRODUCTION'}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 mt-1 max-w-3xl">
                      The server reads Safaricom Daraja Till/Paybill credentials and Firebase configuration from Hosting Environment Variables (<code className="font-mono bg-gray-100 px-1 rounded">process.env</code> across Vercel, Cloudflare, Render, Railway, Fly, or VPS) to dispatch STK Push prompts via <code className="font-mono bg-gray-100 px-1 rounded">/api/v1/payments/stk-push</code>.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={handleCopyAllVercelEnvKeys}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-gray-900 hover:bg-black text-white font-bold text-xs cursor-pointer transition-colors"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy All Env Keys</span>
                    </button>
                    <button
                      type="button"
                      onClick={fetchVercelMpesaConfig}
                      disabled={loadingVercelMpesa}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-gray-50 border border-gray-200 text-gray-700 font-bold text-xs cursor-pointer transition-colors"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${loadingVercelMpesa ? 'animate-spin' : ''}`} />
                      <span>Refresh Env Status</span>
                    </button>
                  </div>
                </div>

                {/* Routing Architecture Summary: Buy Now (Till 4979027) vs Gift a Friend (Paybill 1446558) */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 p-5 sm:p-6 bg-gray-50/70 border-b border-gray-100">
                  <div className="bg-white rounded-xl border border-emerald-200 p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black uppercase tracking-wide text-emerald-800 bg-emerald-100 px-2.5 py-0.5 rounded-full">
                        1. Buy Now (Pay for Self) &rarr; Till {vercelMpesaStatus?.tillNumber || '4979027'}
                      </span>
                      <span
                        className={`text-[10px] font-black px-2 py-0.5 rounded-full ${
                          vercelMpesaStatus?.tillConfigured
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {vercelMpesaStatus?.tillConfigured ? 'Till Live Ready' : 'Missing Till Keys'}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 leading-relaxed">
                      Triggers <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">CustomerBuyGoodsOnline</code> for Till <strong className="font-mono text-gray-900">{vercelMpesaStatus?.tillNumber || '4979027'}</strong> (Store Number: <strong className="font-mono text-gray-900">{vercelMpesaStatus?.tillStoreNumber || vercelMpesaStatus?.tillNumber || '4979027'}</strong>) using{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">till_consumer_key</code>,{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">till_consumer_secret_key</code>,{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">till_pass_key</code>,{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">till_short_code</code> (and optional <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">till_store_number</code>). <strong>No Account Number is used</strong>; the entered phone number receives the STK Push directly.
                    </p>
                  </div>

                  <div className="bg-white rounded-xl border border-sky-200 p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black uppercase tracking-wide text-sky-800 bg-sky-100 px-2.5 py-0.5 rounded-full">
                        2. Gift a Friend &rarr; Paybill {vercelMpesaStatus?.paybillNumber || '1446558'}
                      </span>
                      <span
                        className={`text-[10px] font-black px-2 py-0.5 rounded-full ${
                          vercelMpesaStatus?.paybillConfigured
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {vercelMpesaStatus?.paybillConfigured ? 'Paybill Live Ready' : 'Missing Paybill Keys'}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 leading-relaxed">
                      Triggers <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">CustomerPayBillOnline</code> for Paybill <strong className="font-mono text-gray-900">{vercelMpesaStatus?.paybillNumber || '1446558'}</strong> using{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">consumer_key</code>,{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">consumer_secret_key</code>,{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">pass_key</code>,{' '}
                      <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">short_code</code>. Covers Gift a Friend (Account = recipient), Store Owner Subscriptions &amp; Renewals, and Buy Airtime (Account = <code className="font-mono text-[11px] bg-gray-100 px-1 rounded">Airtime</code>).
                    </p>
                  </div>
                </div>

                {/* Exact Vercel Environment Variable Key Names Table */}
                <div className="p-5 sm:p-6 space-y-4">
                  <div className="overflow-x-auto border border-gray-200 rounded-xl">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-200 text-[11px] font-extrabold text-gray-500 uppercase tracking-wider">
                          <th className="py-2.5 px-3.5">Hosting Environment Key</th>
                          <th className="py-2.5 px-3.5">Payment Channel</th>
                          <th className="py-2.5 px-3.5">Server Env Status</th>
                          <th className="py-2.5 px-3.5">Purpose</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 text-xs">
                        {(vercelMpesaStatus?.vercelEnvKeys || []).map((item) => (
                          <tr key={item.key} className="hover:bg-gray-50/70">
                            <td className="py-2.5 px-3.5 align-middle whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <code className="font-mono font-bold text-gray-900 bg-gray-100 px-2 py-0.5 rounded">
                                  {item.key}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => {
                                    navigator.clipboard.writeText(item.key);
                                    onShowToast(`Copied key name: ${item.key}`);
                                  }}
                                  className="p-1 text-gray-400 hover:text-gray-700 rounded cursor-pointer"
                                  title={`Copy ${item.key}`}
                                >
                                  <Copy className="w-3 h-3" />
                                </button>
                              </div>
                            </td>
                            <td className="py-2.5 px-3.5 align-middle whitespace-nowrap">
                              <span
                                className={`text-[10px] font-black px-2 py-0.5 rounded-full ${
                                  item.group === 'till'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : item.group === 'paybill'
                                    ? 'bg-sky-100 text-sky-800'
                                    : item.group === 'instalipa'
                                    ? 'bg-indigo-100 text-indigo-800'
                                    : 'bg-gray-100 text-gray-700'
                                }`}
                              >
                                {item.group === 'till'
                                  ? 'till (buy now)'
                                  : item.group === 'paybill'
                                  ? 'paybill (gift/sub/airtime)'
                                  : item.group === 'instalipa'
                                  ? 'instalipa airtime'
                                  : 'shared / firebase'}
                              </span>
                            </td>
                            <td className="py-2.5 px-3.5 align-middle whitespace-nowrap">
                              {item.configured ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full">
                                  <CheckCircle2 className="w-3 h-3" />
                                  <span>Loaded {item.preview ? `(${item.preview})` : ''}</span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-gray-500 bg-gray-100 px-2 py-0.5 rounded-full">
                                  <span>{item.required ? 'Not Set' : 'Optional'}</span>
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3.5 align-middle text-gray-600">
                              {item.description}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Live Gateway Test Toolbar */}
                  <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h5 className="text-xs font-extrabold text-gray-900 uppercase tracking-wide">
                          Test Server-Side Hosting Keys (OAuth &amp; STK Push)
                        </h5>
                        <p className="text-[11px] text-gray-500">
                          Verify Daraja authentication or trigger a live test STK push using either Till (Buy Now) or Paybill (Gift, Subscriptions &amp; Airtime) server environment variables.
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 bg-white p-1 rounded-lg border border-gray-200 self-start">
                        <button
                          type="button"
                          onClick={() => setMpesaTestMode('till')}
                          className={`px-2.5 py-1 rounded text-xs font-bold cursor-pointer ${
                            mpesaTestMode === 'till' ? 'bg-emerald-600 text-white' : 'text-gray-600 hover:bg-gray-100'
                          }`}
                        >
                          Till (Buy Now)
                        </button>
                        <button
                          type="button"
                          onClick={() => setMpesaTestMode('paybill')}
                          className={`px-2.5 py-1 rounded text-xs font-bold cursor-pointer ${
                            mpesaTestMode === 'paybill' ? 'bg-sky-600 text-white' : 'text-gray-600 hover:bg-gray-100'
                          }`}
                        >
                          Paybill (Gift/Sub/Airtime)
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                      <input
                        type="tel"
                        value={mpesaTestPhone}
                        onChange={(e) => setMpesaTestPhone(e.target.value)}
                        placeholder="Payer Phone (e.g. 07******78)"
                        className="px-3 py-2 rounded-lg border border-gray-300 bg-white text-xs font-medium"
                      />
                      {mpesaTestMode === 'paybill' && (
                        <input
                          type="tel"
                          value={mpesaTestRecipientPhone}
                          onChange={(e) => setMpesaTestRecipientPhone(e.target.value)}
                          placeholder="Friend Account No. (07...)"
                          className="px-3 py-2 rounded-lg border border-gray-300 bg-white text-xs font-medium"
                        />
                      )}
                      <input
                        type="number"
                        min={1}
                        value={mpesaTestAmount}
                        onChange={(e) => setMpesaTestAmount(Number(e.target.value) || 1)}
                        placeholder="Amount KES"
                        className="px-3 py-2 rounded-lg border border-gray-300 bg-white text-xs font-bold"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleTestMpesaOAuth}
                          disabled={mpesaTesting}
                          className="flex-1 py-2 px-3 rounded-lg bg-gray-800 hover:bg-black text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                        >
                          Test OAuth
                        </button>
                        <button
                          type="button"
                          onClick={handleTestMpesaStkPush}
                          disabled={mpesaTesting}
                          className="flex-1 py-2 px-3 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                        >
                          Test STK
                        </button>
                      </div>
                    </div>

                    {mpesaTestFeedback && (
                      <div
                        className={`p-3 rounded-lg border text-xs font-semibold ${
                          mpesaTestFeedback.success
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                            : 'bg-amber-50 border-amber-200 text-amber-900'
                        }`}
                      >
                        {mpesaTestFeedback.message}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* LIVE PAYBILL SIM TOOLKIT READER & AUTO AIRTIME MONITOR */}
              <div className="bg-white rounded-2xl border border-sky-200 shadow-xs overflow-hidden">
                <div className="p-5 sm:p-6 border-b border-sky-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-gradient-to-r from-sky-50 via-white to-emerald-50">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Smartphone className="w-5 h-5 text-sky-700" />
                      <h4 className="text-base sm:text-lg font-extrabold text-gray-900">
                        Live Paybill Reader &amp; SIM Toolkit Auto-Airtime Monitor
                      </h4>
                      <span
                        className={`text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full ${
                          (paybillMonitor?.configuredTargetsCount || 0) > 0
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {(paybillMonitor?.configuredTargetsCount || 0) > 0 ? 'Live Background Active' : 'Awaiting Paybill Keys'}
                      </span>
                    </div>
                    <p className="text-xs text-gray-600 mt-1 max-w-3xl">
                      Always listening live every{' '}
                      <strong className="font-mono">{Math.round((paybillMonitor?.pollIntervalMs || 10000) / 1000)}s</strong>{' '}
                      across Daraja Paybill Pull, C2B, B2C webhooks &amp; manual payments. Account{' '}
                      <code className="font-mono bg-gray-100 px-1 rounded">Airtime</code> or{' '}
                      <code className="font-mono bg-gray-100 px-1 rounded">airtime</code> awards airtime to the paying phone, while{' '}
                      <code className="font-mono bg-gray-100 px-1 rounded">A0114429864</code> or{' '}
                      <code className="font-mono bg-gray-100 px-1 rounded">a0114429864</code> (<code className="font-mono">A</code> + number) awards airtime directly to that entered number instead of the payer.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={fetchPaybillMonitor}
                      disabled={loadingPaybillMonitor}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-gray-50 border border-gray-200 text-gray-700 font-bold text-xs cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${loadingPaybillMonitor ? 'animate-spin' : ''}`} />
                      <span>Refresh</span>
                    </button>
                    <button
                      type="button"
                      onClick={handlePollPaybillNow}
                      disabled={pollingPaybillNow}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-700 hover:bg-sky-800 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${pollingPaybillNow ? 'animate-spin' : ''}`} />
                      <span>{pollingPaybillNow ? 'Scanning...' : 'Scan Paybill Now'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleRegisterC2BUrls}
                      disabled={registeringC2B}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-gray-900 hover:bg-black text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      <span>{registeringC2B ? 'Registering...' : 'Register C2B Webhooks'}</span>
                    </button>
                  </div>
                </div>

                <div className="p-5 sm:p-6 space-y-4">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                      <div className="text-gray-500 font-semibold">Live Paybill Targets</div>
                      <div className="font-mono font-bold text-gray-900 mt-0.5">
                        {paybillMonitor?.targets?.length
                          ? paybillMonitor.targets.map((t) => `${t.shortCode} (${t.environment})`).join(', ')
                          : 'None configured'}
                      </div>
                    </div>
                    <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                      <div className="text-gray-500 font-semibold">Background Polls / Scanned</div>
                      <div className="font-mono font-bold text-gray-900 mt-0.5">
                        {paybillMonitor?.pollCount ?? 0} polls · {paybillMonitor?.totalScannedTx ?? 0} tx
                      </div>
                    </div>
                    <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                      <div className="text-gray-500 font-semibold">SIM Toolkit Airtime Awarded</div>
                      <div className="font-mono font-bold text-emerald-700 mt-0.5">
                        {paybillMonitor?.totalAirtimeAwarded ?? 0} order(s)
                      </div>
                    </div>
                    <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                      <div className="text-gray-500 font-semibold">Last Background Scan</div>
                      <div className="font-mono font-bold text-gray-900 mt-0.5 truncate">
                        {paybillMonitor?.lastPollAt
                          ? new Date(paybillMonitor.lastPollAt).toLocaleTimeString()
                          : 'Pending first scan'}
                      </div>
                    </div>
                  </div>

                  {paybillMonitor?.pullApiMessage && (
                    <div className="text-xs bg-sky-50 border border-sky-200 rounded-xl px-3.5 py-2.5 text-sky-950 font-medium space-y-1">
                      <div>{paybillMonitor.pullApiMessage}</div>
                      {paybillMonitor?.b2cLiveStatus && (
                        <div className="text-[11px] text-emerald-800 font-semibold">
                          B2C &amp; Manual Reconciliation: {paybillMonitor.b2cLiveStatus}
                        </div>
                      )}
                    </div>
                  )}

                  {paybillMonitor && paybillMonitor.recentEvents.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-[11px] font-extrabold uppercase text-gray-500">
                        Recent SIM Toolkit Paybill Airtime Events ({paybillMonitor.recentEvents.length})
                      </div>
                      <div className="divide-y divide-gray-100 border border-gray-200 rounded-xl overflow-hidden text-xs">
                        {paybillMonitor.recentEvents.slice(0, 8).map((ev) => (
                          <div key={ev.txId} className="p-3 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                            <div>
                              <div className="font-mono font-bold text-gray-900">
                                {ev.txId} · Paybill {ev.shortCode} · Acc: {ev.accountReference} · {ev.maskedPhone}
                              </div>
                              <div className="text-[11px] text-gray-600">{ev.message}</div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-black text-gray-900 tabular-nums">KSh {ev.amount.toLocaleString()}</span>
                              <span
                                className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full ${
                                  ev.airtimeStatus === 'dispatched' || ev.status === 'awarded'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : ev.status === 'unmatched_phone' || ev.airtimeStatus === 'failed'
                                    ? 'bg-red-100 text-red-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {ev.airtimeStatus || ev.status}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* SUPER ADMIN ONLY: INSTALIPA / INSTAPAY AIRTIME API KEYS */}
              {isSuperAdminAccount && (
                <div className="bg-white rounded-2xl border border-indigo-200 shadow-xs overflow-hidden">
                  <div className="p-5 sm:p-6 border-b border-indigo-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-gradient-to-r from-indigo-50 via-white to-emerald-50">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Key className="w-5 h-5 text-indigo-700" />
                        <h4 className="text-base sm:text-lg font-extrabold text-gray-900">
                          Super Admin Only: Instalipa / Instapay Airtime API Keys
                        </h4>
                        <span
                          className={`text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full ${
                            instalipaSummary?.configured && instalipaSummary?.enabled
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {instalipaSummary?.configured
                            ? instalipaSummary.enabled
                              ? 'Live Active'
                              : 'Paused'
                            : 'Not Configured'}
                        </span>
                      </div>
                      <p className="text-xs text-gray-600 mt-1 max-w-3xl">
                        Restricted strictly to the main Super Admin account. Automatically triggered when a customer completes an M-Pesa Paybill (<code className="font-mono bg-gray-100 px-1 rounded">Account: Airtime</code>) purchase, instructing Instalipa/Instapay to deliver airtime of the exact paid amount to the entered receiving phone number.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={fetchInstalipaConfig}
                      disabled={instalipaLoading}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-gray-50 border border-gray-200 text-gray-700 font-bold text-xs cursor-pointer shrink-0"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${instalipaLoading ? 'animate-spin' : ''}`} />
                      <span>Refresh Keys Status</span>
                    </button>
                  </div>

                  <form onSubmit={handleSaveInstalipaConfig} className="p-5 sm:p-6 space-y-4">
                    {/* Hardcoded Instalipa Gateway Requirements */}
                    <div className="bg-indigo-50/70 border border-indigo-200 rounded-xl p-3.5 text-xs space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-extrabold text-indigo-950">
                          System Default Instalipa Requirements (Hardcoded &amp; Pre-configured)
                        </span>
                        <span className="font-mono text-[11px] font-bold text-indigo-800 bg-white px-2 py-0.5 rounded border border-indigo-200">
                          {instalipaDefaults?.httpMethod || 'POST'} · {instalipaDefaults?.currency || 'KES'} · KSh {instalipaDefaults?.minAmountKes ?? 5}–{(instalipaDefaults?.maxAmountKes ?? 50000).toLocaleString()}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] text-indigo-900">
                        <div>
                          <span className="font-bold">Paybill Account Ref:</span>{' '}
                          <span className="font-mono">{instalipaDefaults?.paybillAccountReference || 'Airtime'}</span>
                        </div>
                        <div>
                          <span className="font-bold">Networks:</span>{' '}
                          {(instalipaDefaults?.supportedNetworks || ['Safaricom', 'Airtel', 'Telkom', 'Equitel', 'Faiba (JTL)']).join(', ')}
                        </div>
                        <div className="truncate">
                          <span className="font-bold">Timeout:</span> {((instalipaDefaults?.timeoutMs ?? 12000) / 1000).toFixed(0)}s · Signed HMAC-SHA256
                        </div>
                      </div>
                    </div>

                    {instalipaSummary && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                        <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                          <div className="text-gray-500 font-semibold">Saved API Key</div>
                          <div className="font-mono font-bold text-gray-900 mt-0.5">
                            {instalipaSummary.hasApiKey ? instalipaSummary.apiKeyPreview : 'Not entered'}
                          </div>
                        </div>
                        <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                          <div className="text-gray-500 font-semibold">Saved Secret / Token</div>
                          <div className="font-mono font-bold text-gray-900 mt-0.5">
                            {instalipaSummary.hasSecretKey ? instalipaSummary.secretKeyPreview : 'Not entered'}
                          </div>
                        </div>
                        <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                          <div className="text-gray-500 font-semibold">Last Updated By</div>
                          <div className="font-mono font-bold text-gray-900 mt-0.5 truncate">
                            {instalipaSummary.updatedBy || '—'}
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Instalipa API Key / Consumer Key
                        </label>
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={instalipaApiKeyInput}
                          onChange={(e) => setInstalipaApiKeyInput(e.target.value)}
                          placeholder={
                            instalipaSummary?.hasApiKey
                              ? `Leave blank to keep (${instalipaSummary.apiKeyPreview})`
                              : 'Enter Instalipa API Key'
                          }
                          className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Instalipa Secret Key / Bearer Token
                        </label>
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={instalipaSecretKeyInput}
                          onChange={(e) => setInstalipaSecretKeyInput(e.target.value)}
                          placeholder={
                            instalipaSummary?.hasSecretKey
                              ? `Leave blank to keep (${instalipaSummary.secretKeyPreview})`
                              : 'Enter Instalipa Secret / Bearer Token'
                          }
                          className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Instalipa Account / Merchant ID (Optional)
                        </label>
                        <input
                          type="text"
                          value={instalipaAccountIdInput}
                          onChange={(e) => setInstalipaAccountIdInput(e.target.value)}
                          placeholder="e.g. INST-MERCHANT-01"
                          className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                      </div>

                      <div>
                        <label className="block font-bold text-gray-700 mb-1">
                          Instalipa Airtime API Endpoint URL
                        </label>
                        <input
                          type="url"
                          required
                          value={instalipaApiUrlInput}
                          onChange={(e) => setInstalipaApiUrlInput(e.target.value)}
                          placeholder="https://api.instalipa.co.ke/api/v1/airtime/purchase"
                          className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-gray-100">
                      <div className="flex flex-wrap items-center gap-4 text-xs">
                        <label className="inline-flex items-center gap-2 font-bold text-gray-800 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={instalipaEnabledInput}
                            onChange={(e) => setInstalipaEnabledInput(e.target.checked)}
                            className="w-4 h-4 accent-[#0a9f35]"
                          />
                          <span>Enable Auto Airtime Dispatch via Instalipa</span>
                        </label>

                        <select
                          value={instalipaEnvInput}
                          onChange={(e) =>
                            setInstalipaEnvInput(e.target.value === 'sandbox' ? 'sandbox' : 'production')
                          }
                          className="px-3 py-1.5 rounded-lg border border-gray-300 font-bold text-xs bg-white"
                        >
                          <option value="production">Production Mode</option>
                          <option value="sandbox">Sandbox Mode</option>
                        </select>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleRetryAllPendingAirtime}
                          disabled={retryingPendingAirtime || !instalipaSummary?.configured || !instalipaSummary?.enabled}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-800 font-bold text-xs cursor-pointer disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${retryingPendingAirtime ? 'animate-spin' : ''}`} />
                          <span>{retryingPendingAirtime ? 'Dispatching...' : 'Dispatch Waiting Paid Airtime'}</span>
                        </button>

                        <button
                          type="submit"
                          disabled={instalipaSaving}
                          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white font-black text-xs cursor-pointer disabled:opacity-60"
                        >
                          <Save className="w-3.5 h-3.5 text-emerald-400" />
                          <span>{instalipaSaving ? 'Saving Credentials...' : 'Save Instalipa API Keys'}</span>
                        </button>
                      </div>
                    </div>
                  </form>
                </div>
              )}

              {/* FIRESTORE PAYMENT LEDGER & MANUAL RECONCILIATION */}
              <div className="bg-white rounded-2xl border border-gray-200 shadow-xs overflow-hidden">
                <div className="p-5 border-b border-gray-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-gray-50/60">
                  <div>
                    <h4 className="text-sm sm:text-base font-extrabold text-gray-900">
                      Firestore Payment Transactions &amp; Callback Ledger ({adminPayments.length})
                    </h4>
                    <p className="text-xs text-gray-500">
                      Authoritative payment records persisted in Firebase Firestore. Manual Paybill/Till references remain pending until Safaricom callback or verified reconciliation.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={paymentSearchInput}
                      onChange={(e) => setPaymentSearchInput(e.target.value)}
                      placeholder="Search code, order, phone..."
                      className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white"
                    />
                    <select
                      value={paymentStatusFilter}
                      onChange={(e) => setPaymentStatusFilter(e.target.value)}
                      className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs font-bold bg-white"
                    >
                      <option value="all">All Statuses</option>
                      <option value="SUCCESSFUL">Successful</option>
                      <option value="PENDING">Pending</option>
                      <option value="FAILED">Failed</option>
                      <option value="CANCELLED">Cancelled</option>
                    </select>
                    <button
                      type="button"
                      onClick={fetchAdminPaymentsLedger}
                      disabled={loadingAdminPayments}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gray-900 hover:bg-black text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${loadingAdminPayments ? 'animate-spin' : ''}`} />
                      <span>Filter / Refresh</span>
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold">
                      <tr>
                        <th className="py-2.5 px-3.5">Payment / Order</th>
                        <th className="py-2.5 px-3.5">Method &amp; Ref</th>
                        <th className="py-2.5 px-3.5">Phone</th>
                        <th className="py-2.5 px-3.5">Amount</th>
                        <th className="py-2.5 px-3.5">Status</th>
                        <th className="py-2.5 px-3.5 text-right">Reconcile</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {adminPayments.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-6 text-center text-gray-400">
                            No payment transactions recorded in Firestore yet.
                          </td>
                        </tr>
                      ) : (
                        adminPayments.slice(0, 50).map((pay) => (
                          <tr key={pay.id} className="hover:bg-gray-50/70">
                            <td className="py-2.5 px-3.5 font-mono">
                              <div className="font-bold text-gray-900">{pay.id}</div>
                              <div className="text-[10px] text-gray-500">Order: {pay.orderId}</div>
                            </td>
                            <td className="py-2.5 px-3.5">
                              <div className="font-bold text-gray-800 uppercase">{pay.paymentMethod || 'mpesa'}</div>
                              <div className="text-[10px] font-mono text-gray-500">
                                {pay.mpesaCode || pay.accountReference || pay.checkoutRequestId || '—'}
                              </div>
                            </td>
                            <td className="py-2.5 px-3.5 font-mono text-gray-700">
                              {pay.payerPhone ? maskPhoneNumber(String(pay.payerPhone)) : '—'}
                            </td>
                            <td className="py-2.5 px-3.5 font-black text-gray-900 tabular-nums">
                              KSh {Number(pay.amount || 0).toLocaleString()}
                            </td>
                            <td className="py-2.5 px-3.5">
                              <span
                                className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full ${
                                  pay.status === 'SUCCESSFUL'
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : pay.status === 'FAILED' || pay.status === 'CANCELLED'
                                    ? 'bg-red-100 text-red-800'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {pay.status || 'PENDING'}
                              </span>
                            </td>
                            <td className="py-2.5 px-3.5 text-right">
                              {pay.status === 'PENDING' ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <input
                                    type="text"
                                    value={reconcileCodeInputs[pay.id] || ''}
                                    onChange={(e) =>
                                      setReconcileCodeInputs((prev) => ({ ...prev, [pay.id]: e.target.value }))
                                    }
                                    placeholder="M-Pesa Code"
                                    className="w-28 px-2 py-1 rounded border border-gray-300 font-mono text-[11px] uppercase"
                                  />
                                  <button
                                    type="button"
                                    disabled={reconcilingPaymentId === pay.id}
                                    onClick={() => handleReconcileManualPayment(pay.id)}
                                    className="px-2.5 py-1 rounded bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-[11px] cursor-pointer disabled:opacity-50"
                                  >
                                    {reconcilingPaymentId === pay.id ? '...' : 'Verify'}
                                  </button>
                                </div>
                              ) : (
                                <span className="text-[10px] font-mono text-gray-400">
                                  {pay.mpesaCode || 'Settled'}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {adminCallbacks.length > 0 && (
                  <div className="p-4 border-t border-gray-100 bg-gray-50/50 space-y-2">
                    <div className="text-[11px] font-extrabold uppercase text-gray-500">
                      Recent Daraja Callback Logs ({adminCallbacks.length})
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
                      {adminCallbacks.slice(0, 6).map((cb) => (
                        <div key={cb.id} className="bg-white border border-gray-200 rounded-lg p-2.5 flex items-center justify-between">
                          <div>
                            <div className="font-mono font-bold text-gray-900">{cb.mpesaRef || cb.checkoutRequestId || cb.id}</div>
                            <div className="text-gray-500">{cb.resultDesc || cb.status}</div>
                          </div>
                          <span className="font-bold uppercase text-[10px] px-2 py-0.5 rounded bg-gray-100 text-gray-700">
                            {cb.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB: CUSTOMER REVIEWS & RATINGS MODERATION */}
          {activeTab === 'reviews' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900 flex items-center gap-2">
                    <Star className="w-5 h-5 fill-amber-400 text-amber-400" />
                    Customer Reviews & Ratings Moderation
                  </h3>
                  <p className="text-xs text-gray-500">
                    Review incoming customer feedback. Hide inappropriate comments from public view or permanently delete them.
                  </p>
                </div>

                {/* Filter and Search Bar */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-gray-400 absolute left-3 top-2.5" />
                    <input
                      type="text"
                      placeholder="Search reviews, comments, bundles..."
                      value={reviewSearch}
                      onChange={(e) => setReviewSearch(e.target.value)}
                      className="pl-8 pr-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>

                  <select
                    value={reviewStatusFilter}
                    onChange={(e: any) => setReviewStatusFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white font-bold"
                  >
                    <option value="all">All Statuses ({reviews.length})</option>
                    <option value="visible">Visible / Public ({visibleReviewsCount})</option>
                    <option value="hidden">Hidden from Customers ({hiddenReviewsCount})</option>
                  </select>

                  <select
                    value={reviewNetworkFilter}
                    onChange={(e: any) => setReviewNetworkFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white font-bold"
                  >
                    <option value="all">All Networks</option>
                    <option value="saf">Safaricom</option>
                    <option value="air">Airtel</option>
                    <option value="tel">Telkom</option>
                  </select>

                  <select
                    value={reviewStarFilter}
                    onChange={(e: any) => setReviewStarFilter(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-gray-300 text-xs bg-white font-bold"
                  >
                    <option value="all">All Ratings</option>
                    <option value="5">5 Stars ★</option>
                    <option value="4">4 Stars ★</option>
                    <option value="3">3 Stars ★</option>
                    <option value="2">2 Stars ★</option>
                    <option value="1">1 Star ★</option>
                  </select>
                </div>
              </div>

              {/* Metrics Summary Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-xs font-semibold text-gray-500">Average Rating</div>
                  <div className="text-2xl font-black text-amber-500 mt-1 flex items-center gap-1">
                    <Star className="w-5 h-5 fill-amber-400 text-amber-400" />
                    <span>{avgRatingOverall}</span>
                    <span className="text-xs text-gray-400 font-semibold">/ 5.0</span>
                  </div>
                  <div className="text-[10px] text-gray-400 mt-1">Across all bundle packages</div>
                </div>

                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-xs font-semibold text-gray-500">Total Customer Reviews</div>
                  <div className="text-2xl font-black text-gray-900 mt-1">{reviews.length}</div>
                  <div className="text-[10px] text-gray-400 mt-1">Submitted by buyers</div>
                </div>

                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-xs font-semibold text-gray-500">Public & Visible</div>
                  <div className="text-2xl font-black text-emerald-600 mt-1">{visibleReviewsCount}</div>
                  <div className="text-[10px] text-emerald-600 mt-1">Visible to all shoppers</div>
                </div>

                <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs">
                  <div className="text-xs font-semibold text-gray-500">Hidden from Public</div>
                  <div className="text-2xl font-black text-amber-600 mt-1">{hiddenReviewsCount}</div>
                  <div className="text-[10px] text-amber-600 mt-1">Moderated / hidden by admin</div>
                </div>
              </div>

              {/* Reviews Moderation Table */}
              <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold">
                      <tr>
                        <th className="py-3 px-4">Reviewer</th>
                        <th className="py-3 px-4">Bundle Offer</th>
                        <th className="py-3 px-4">Rating</th>
                        <th className="py-3 px-4 w-1/3">Comment & Feedback</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4 text-right">Moderation Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {filteredReviews.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-12 text-center text-gray-400">
                            <MessageSquare className="w-8 h-8 text-gray-300 mx-auto mb-2" />
                            <p className="font-bold text-gray-500">No reviews found matching the selected filters.</p>
                          </td>
                        </tr>
                      ) : (
                        filteredReviews.map((rev) => {
                          const dateStr = rev.createdAt?.seconds
                            ? new Date(rev.createdAt.seconds * 1000).toLocaleDateString('en-KE', {
                                month: 'short',
                                day: 'numeric',
                                year: 'numeric',
                              })
                            : 'Recently';

                          const networkBadge =
                            rev.network === 'saf'
                              ? 'bg-emerald-100 text-emerald-800'
                              : rev.network === 'air'
                              ? 'bg-red-100 text-red-700'
                              : 'bg-sky-100 text-sky-800';

                          return (
                            <tr
                              key={rev.id}
                              className={`hover:bg-gray-50/70 transition-colors ${
                                rev.hidden ? 'bg-amber-50/30' : ''
                              }`}
                            >
                              <td className="py-3.5 px-4">
                                <div className="font-bold text-gray-900 flex items-center gap-1.5">
                                  <span>{rev.userName || 'Anonymous'}</span>
                                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                                </div>
                                {rev.userEmail && (
                                  <div className="text-[11px] text-gray-400 font-mono">
                                    {rev.userEmail}
                                  </div>
                                )}
                                <div className="text-[10px] text-gray-400 mt-0.5">{dateStr}</div>
                              </td>

                              <td className="py-3.5 px-4">
                                <div className="font-extrabold text-gray-900">
                                  {rev.bundleName || rev.bundleId}
                                </div>
                                {rev.network && (
                                  <span
                                    className={`inline-block text-[9px] font-black uppercase px-1.5 py-0.5 rounded mt-0.5 ${networkBadge}`}
                                  >
                                    {rev.network === 'saf'
                                      ? 'Safaricom'
                                      : rev.network === 'air'
                                      ? 'Airtel'
                                      : 'Telkom'}
                                  </span>
                                )}
                              </td>

                              <td className="py-3.5 px-4">
                                <div className="flex items-center gap-0.5 text-amber-400">
                                  {[1, 2, 3, 4, 5].map((s) => (
                                    <Star
                                      key={s}
                                      className={`w-3.5 h-3.5 ${
                                        s <= rev.rating
                                          ? 'fill-amber-400 text-amber-400'
                                          : 'fill-gray-200 text-gray-200'
                                      }`}
                                    />
                                  ))}
                                </div>
                                <span className="text-[10px] font-extrabold text-gray-600 mt-0.5 block">
                                  {rev.rating} of 5 Stars
                                </span>
                              </td>

                              <td className="py-3.5 px-4">
                                <p className="text-gray-700 leading-relaxed font-normal line-clamp-3">
                                  "{rev.comment}"
                                </p>
                              </td>

                              <td className="py-3.5 px-4">
                                {rev.hidden ? (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-800 border border-amber-200">
                                    <EyeOff className="w-3 h-3" />
                                    Hidden from Public
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                                    <Eye className="w-3 h-3" />
                                    Visible to Public
                                  </span>
                                )}
                              </td>

                              <td className="py-3.5 px-4 text-right">
                                <div className="flex items-center justify-end gap-1.5">
                                  {/* Toggle Hide / Unhide */}
                                  <button
                                    type="button"
                                    onClick={() => handleToggleHideReview(rev.id, rev.hidden)}
                                    className={`px-2.5 py-1.5 rounded-xl font-bold text-xs flex items-center gap-1.5 transition-all cursor-pointer ${
                                      rev.hidden
                                        ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200'
                                        : 'bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200'
                                    }`}
                                    title={rev.hidden ? 'Show to all customers' : 'Hide from public customers'}
                                  >
                                    {rev.hidden ? (
                                      <>
                                        <Eye className="w-3.5 h-3.5 text-emerald-600" />
                                        <span>Unhide</span>
                                      </>
                                    ) : (
                                      <>
                                        <EyeOff className="w-3.5 h-3.5 text-amber-600" />
                                        <span>Hide</span>
                                      </>
                                    )}
                                  </button>

                                  {/* Delete permanently */}
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteReview(rev.id)}
                                    className="p-1.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-600 transition-colors cursor-pointer"
                                    title="Permanently delete review"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* TAB 8: ANALYTICS & HEALTH */}
          {activeTab === 'analytics' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">Analytics Overview & Backend Health</h3>
                  <p className="text-xs text-gray-500">Live operational data, three-tier API status, and system diagnostics.</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setLoadingHealth(true);
                    Promise.allSettled([apiGetHealthDetails().then((r) => setHealthStatus(r)), refreshAdminData()])
                      .finally(() => setLoadingHealth(false));
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-xs font-bold text-gray-800 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingHealth ? 'animate-spin text-[#0a9f35]' : ''}`} />
                  <span>Check Health & Sync</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Gross Sales Volume</div>
                  <div className="text-2xl font-black text-[#0a9f35] mt-1">
                    KSh {totalRevenue.toLocaleString()}
                  </div>
                  <div className="text-[10px] text-gray-400 mt-1">From verified transactions</div>
                </div>

                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Total Offers Loaded</div>
                  <div className="text-2xl font-black text-gray-900 mt-1">{adminOfferPool.length}</div>
                  <div className="text-[10px] text-emerald-600 mt-1">
                    {adminOfferPool.filter((b) => b.active).length} active on storefront
                  </div>
                </div>

                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Registered System Users</div>
                  <div className="text-2xl font-black text-gray-900 mt-1">{allUsers.length}</div>
                  <div className="text-[10px] text-amber-600 mt-1">{pendingUsersCount} pending approval</div>
                </div>

                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Total Orders & Stores</div>
                  <div className="text-2xl font-black text-gray-900 mt-1">{orders.length}</div>
                  <div className="text-[10px] text-gray-500 mt-1">
                    {completedOrdersCount} completed • {stores.length} stores
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* Live Backend & Database Health Card */}
                <div className="bg-white p-6 rounded-2xl border border-gray-200 space-y-3 shadow-xs">
                  <div className="flex items-center justify-between">
                    <h4 className="font-bold text-gray-900 text-sm flex items-center gap-2">
                      <ShieldCheck className="w-4 h-4 text-[#0a9f35]" />
                      <span>Backend Gateway &amp; Firebase Firestore Health</span>
                    </h4>
                    <span className={`text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full ${
                      healthStatus?.databaseConnected
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}>
                      {healthStatus ? (healthStatus.databaseConnected ? 'Firestore Connected' : 'Gateway Partial') : (loadingHealth ? 'Checking...' : 'Standby')}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2.5 rounded-xl bg-gray-50 border border-gray-200">
                      <div className="text-[10px] text-gray-500 font-bold">Buy Now (Till STK)</div>
                      <div className={`font-black mt-0.5 ${healthStatus?.paymentModes?.buyNow?.configured ? 'text-emerald-700' : 'text-amber-700'}`}>
                        {healthStatus?.paymentModes?.buyNow?.configured ? 'Configured' : 'Server Env / Fallback'}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-gray-50 border border-gray-200">
                      <div className="text-[10px] text-gray-500 font-bold">Gift a Friend (Paybill STK)</div>
                      <div className={`font-black mt-0.5 ${healthStatus?.paymentModes?.giftAFriend?.configured ? 'text-emerald-700' : 'text-amber-700'}`}>
                        {healthStatus?.paymentModes?.giftAFriend?.configured ? 'Configured' : 'Server Env / Fallback'}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Maintenance & Reset */}
                <div className="bg-white p-6 rounded-2xl border border-gray-200 space-y-3 shadow-xs">
                  <h4 className="font-bold text-gray-900 text-sm flex items-center gap-2">
                    <RotateCcw className="w-4 h-4 text-emerald-600" />
                    <span>Firestore Seeding &amp; Recovery</span>
                  </h4>
                  <p className="text-xs text-gray-500">
                    Ensure roles, site settings, promo codes, and starter telecom bundles exist in Firestore (skips bundle creation if offers already exist).
                  </p>
                  <button
                    type="button"
                    onClick={async () => {
                      await seedDefaultData();
                      onShowToast('Firestore database synced with starter offers, roles, and settings!');
                    }}
                    className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-black text-white font-bold text-xs cursor-pointer"
                  >
                    Seed / Restore Telecom Bundles & Settings
                  </button>
                </div>
              </div>

              {/* Recent Admin Activity Logs from Firestore */}
              <div className="bg-white p-6 rounded-2xl border border-gray-200 space-y-3 shadow-xs">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-gray-900 text-sm">
                    Recent Admin Activity Logs (Firestore Audit Trail)
                  </h4>
                  <span className="text-[11px] font-bold text-gray-400">{adminActivities.length} events</span>
                </div>
                {adminActivities.length === 0 ? (
                  <p className="text-xs text-gray-400">No administrative audit events logged yet.</p>
                ) : (
                  <div className="divide-y divide-gray-100 text-xs max-h-64 overflow-y-auto">
                    {adminActivities.slice(0, 20).map((act, idx) => (
                      <div key={act.id || idx} className="py-2 flex items-center justify-between gap-3">
                        <div>
                          <span className="font-bold text-gray-900">{act.action}</span>
                          <span className="text-gray-500 ml-2">
                            {act.targetType}{act.targetId ? ` (${act.targetId})` : ''}
                          </span>
                        </div>
                        <div className="text-right font-mono text-[11px] text-gray-500">
                          {act.actorEmail || act.actorUid || 'System'}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB: STORE WALLETS, COMMISSIONS & PAYOUTS */}
          {activeTab === 'wallets' && (
            <div className="space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-xl font-extrabold text-gray-900">Store Wallets, Auto-Commissions &amp; Payouts</h3>
                  <p className="text-xs text-gray-500">
                    Paid stores automatically receive 100% of each product&apos;s Super Admin commission upon completed sale; Free (KSh 0) stores automatically receive 50% (half).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={fetchAdminWalletsLedger}
                  disabled={loadingWallets}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white border border-gray-300 hover:bg-gray-50 text-xs font-bold text-gray-800 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingWallets ? 'animate-spin text-[#0a9f35]' : ''}`} />
                  <span>Refresh Wallets</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Total Available Balances</div>
                  <div className="text-2xl font-black text-[#0a9f35] mt-1 tabular-nums">
                    KSh {adminWallets.reduce((sum, w) => sum + Number(w.availableBalance || 0), 0).toLocaleString()}
                  </div>
                  <div className="text-[10px] text-gray-400 mt-1">{adminWallets.length} store wallets tracked</div>
                </div>
                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Total Commissions Credited</div>
                  <div className="text-2xl font-black text-gray-900 mt-1 tabular-nums">
                    KSh {adminWallets.reduce((sum, w) => sum + Number(w.totalCredited || 0), 0).toLocaleString()}
                  </div>
                  <div className="text-[10px] text-emerald-600 mt-1">Auto-settled on completed sales</div>
                </div>
                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Pending Withdrawals</div>
                  <div className="text-2xl font-black text-amber-600 mt-1 tabular-nums">
                    KSh {adminWallets.reduce((sum, w) => sum + Number(w.pendingWithdrawal || 0), 0).toLocaleString()}
                  </div>
                  <div className="text-[10px] text-amber-700 mt-1">
                    {adminWalletTxs.filter((t) => t.type === 'withdrawal_request' && t.status === 'pending').length} request(s) awaiting payout
                  </div>
                </div>
                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-xs">
                  <div className="text-xs font-semibold text-gray-500">Subscription Commission Split</div>
                  <div className="text-base font-black text-gray-900 mt-1 tabular-nums">
                    {adminWallets.filter((w) => (w.commissionSharePercent ?? 50) === 100).length} Paid (100%) / {adminWallets.filter((w) => (w.commissionSharePercent ?? 50) === 50).length} Free (50%)
                  </div>
                  <div className="text-[10px] text-gray-400 mt-1">Based on active store plan</div>
                </div>
              </div>

              {focusedWalletUid && (() => {
                const walletUser = allUsers.find((u) => u.uid === focusedWalletUid);
                return (
                  <div className="bg-emerald-50 border border-emerald-200 rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="font-bold text-emerald-950">
                      Focused on wallet for{' '}
                      <span className="font-mono text-emerald-700">
                        {walletUser?.email || focusedWalletUid}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedUserDetailUid(focusedWalletUid);
                          setActiveTab('users');
                        }}
                        className="px-3 py-1 rounded-lg bg-white border border-emerald-200 text-emerald-800 font-bold hover:bg-emerald-100 cursor-pointer"
                      >
                        Back to User Details
                      </button>
                      <button
                        type="button"
                        onClick={() => setFocusedWalletUid(null)}
                        className="px-3 py-1 rounded-lg bg-emerald-600 text-white font-extrabold hover:bg-emerald-700 cursor-pointer"
                      >
                        Show All Wallets
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Store Owner Wallets Table */}
              <div className="bg-white rounded-2xl border border-gray-200 shadow-xs overflow-hidden">
                <div className="px-5 py-3.5 border-b border-gray-100 flex items-center justify-between">
                  <h4 className="font-bold text-sm text-gray-900">Store Owner Commission Wallets</h4>
                  <span className="text-[11px] font-bold text-gray-500">{adminWallets.length} stores</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider text-[10px]">
                        <th className="py-3 px-4">Store &amp; Owner</th>
                        <th className="py-3 px-4">Subscription &amp; Share</th>
                        <th className="py-3 px-4">Available</th>
                        <th className="py-3 px-4">Total Credited</th>
                        <th className="py-3 px-4">Withdrawn</th>
                        <th className="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {(() => {
                        const visibleWallets = focusedWalletUid
                          ? adminWallets.filter((w) => w.uid === focusedWalletUid)
                          : adminWallets;
                        if (visibleWallets.length === 0) {
                          return (
                            <tr>
                              <td colSpan={6} className="py-8 text-center text-gray-400">
                                {focusedWalletUid ? 'No store commission wallet found for this user yet.' : 'No store wallets found yet.'}
                              </td>
                            </tr>
                          );
                        }
                        return visibleWallets.map((w) => {
                          const linkedStore = stores.find((s) => s.id === w.storeId || s.ownerUid === w.uid);
                          const isFull = (w.commissionSharePercent ?? 50) === 100;
                          return (
                            <tr key={w.uid} className={`hover:bg-gray-50/70 ${focusedWalletUid === w.uid ? 'bg-emerald-50/40' : ''}`}>
                              <td className="py-3 px-4">
                                <div className="font-extrabold text-gray-900">{w.storeName || 'Unlinked Store'}</div>
                                <div className="text-[11px] text-gray-500">{w.ownerEmail || w.uid}</div>
                              </td>
                              <td className="py-3 px-4">
                                <div className="font-bold text-gray-800">{w.subscriptionPlanName || (isFull ? 'Paid Plan' : 'Free Store Plan')}</div>
                                <span
                                  className={`inline-block mt-0.5 text-[10px] font-black px-2 py-0.5 rounded-md ${
                                    isFull
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : 'bg-amber-100 text-amber-800'
                                  }`}
                                >
                                  {isFull ? '100% Full Commission' : '50% Half Commission (Free KSh 0)'}
                                </span>
                              </td>
                              <td className="py-3 px-4 font-black text-[#0a9f35] tabular-nums">
                                KSh {Number(w.availableBalance || 0).toLocaleString()}
                              </td>
                              <td className="py-3 px-4 font-bold text-gray-800 tabular-nums">
                                KSh {Number(w.totalCredited || 0).toLocaleString()}
                              </td>
                              <td className="py-3 px-4 font-bold text-gray-600 tabular-nums">
                                KSh {Number(w.totalWithdrawn || 0).toLocaleString()}
                              </td>
                              <td className="py-3 px-4 text-right">
                                <div className="flex items-center justify-end gap-1.5">
                                  {isSuperAdminAccount && linkedStore && (
                                    <button
                                      type="button"
                                      onClick={() => openStoreCommissionModal(linkedStore)}
                                      className="px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-[11px] cursor-pointer"
                                    >
                                      Set Product Commissions
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => setCreditUid(w.uid)}
                                    className="px-2.5 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold text-[11px] cursor-pointer"
                                  >
                                    Select for Credit
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Pending Withdrawals & Manual Bonus Credit */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-3 shadow-xs">
                  <h4 className="font-bold text-sm text-gray-900">Pending Store Withdrawal Requests</h4>
                  {adminWalletTxs.filter((t) => t.type === 'withdrawal_request' && t.status === 'pending').length === 0 ? (
                    <p className="text-xs text-gray-400">No pending M-Pesa withdrawal requests.</p>
                  ) : (
                    <div className="space-y-3">
                      {adminWalletTxs
                        .filter((t) => t.type === 'withdrawal_request' && t.status === 'pending')
                        .map((tx) => (
                          <div key={tx.id} className="p-3 rounded-xl border border-amber-200 bg-amber-50/40 space-y-2 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <div>
                                <div className="font-extrabold text-gray-900">{tx.storeName || tx.ownerEmail || tx.uid}</div>
                                <div className="text-[11px] text-gray-600 font-mono">M-Pesa: {maskPhoneNumber(tx.phone)}</div>
                              </div>
                              <div className="text-base font-black text-gray-900 tabular-nums">
                                KSh {Number(tx.amount || 0).toLocaleString()}
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="text"
                                placeholder="M-Pesa Receipt (optional)"
                                value={withdrawalReceiptMap[tx.id] || ''}
                                onChange={(e) => setWithdrawalReceiptMap((p) => ({ ...p, [tx.id]: e.target.value }))}
                                className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white font-mono text-[11px]"
                              />
                              <button
                                type="button"
                                disabled={processingWithdrawalId === tx.id}
                                onClick={() => handleAdminProcessWithdrawal(tx.id, 'approve')}
                                className="px-3 py-1.5 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-[11px] cursor-pointer disabled:opacity-50"
                              >
                                Approve Paid
                              </button>
                              <button
                                type="button"
                                disabled={processingWithdrawalId === tx.id}
                                onClick={() => handleAdminProcessWithdrawal(tx.id, 'reject')}
                                className="px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700 font-bold text-[11px] cursor-pointer disabled:opacity-50"
                              >
                                Reject
                              </button>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>

                <form onSubmit={handleAdminCreditWallet} className="bg-white rounded-2xl border border-gray-200 p-5 space-y-3 shadow-xs text-xs">
                  <h4 className="font-bold text-sm text-gray-900">Manual Wallet Adjustment / Bonus Credit</h4>
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Store Owner Wallet</label>
                    <select
                      value={creditUid}
                      onChange={(e) => setCreditUid(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 bg-white font-bold"
                    >
                      {adminWallets.map((w) => (
                        <option key={w.uid} value={w.uid}>
                          {w.storeName || w.ownerEmail || w.uid} ({w.commissionSharePercent ?? 50}% tier)
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block font-bold text-gray-700 mb-1">Amount (KSh)</label>
                      <input
                        type="number"
                        min={1}
                        required
                        value={creditAmount}
                        onChange={(e) => setCreditAmount(e.target.value)}
                        placeholder="e.g. 250"
                        className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700 mb-1">Note</label>
                      <input
                        type="text"
                        value={creditNote}
                        onChange={(e) => setCreditNote(e.target.value)}
                        placeholder="Bonus / reconciliation note"
                        className="w-full px-3 py-2 rounded-xl border border-gray-300"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={creditingWallet || !creditUid}
                    className="w-full py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white font-extrabold text-xs cursor-pointer disabled:opacity-50"
                  >
                    {creditingWallet ? 'Crediting Wallet...' : 'Credit Store Wallet'}
                  </button>
                </form>
              </div>

              {/* Recent Wallet Ledger */}
              <div className="bg-white rounded-2xl border border-gray-200 p-5 space-y-3 shadow-xs">
                <h4 className="font-bold text-sm text-gray-900">Commission &amp; Withdrawal Ledger</h4>
                {adminWalletTxs.length === 0 ? (
                  <p className="text-xs text-gray-400">No commission credits or withdrawals recorded yet.</p>
                ) : (
                  <div className="divide-y divide-gray-100 max-h-80 overflow-y-auto text-xs">
                    {adminWalletTxs.slice(0, 50).map((tx) => (
                      <div key={tx.id} className="py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-bold text-gray-900 flex flex-wrap items-center gap-1.5">
                            <span>{tx.storeName || tx.ownerEmail || tx.uid}</span>
                            {tx.commissionSharePercent && (
                              <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                                {tx.commissionSharePercent}% of KSh {Number(tx.baseCommission ?? 0).toLocaleString()}
                              </span>
                            )}
                            <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-gray-100 text-gray-700">
                              {tx.status}
                            </span>
                          </div>
                          <div className="text-[11px] text-gray-500 truncate">{tx.note || tx.type}</div>
                        </div>
                        <div className={`font-black tabular-nums shrink-0 ${tx.type === 'commission_credit' ? 'text-[#0a9f35]' : 'text-gray-900'}`}>
                          {tx.type === 'commission_credit' ? '+' : '-'}KSh {Number(tx.amount || 0).toLocaleString()}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* MODAL: USER APPROVAL & ROLE ASSIGNMENT */}
        {approvingUser && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-xl font-black text-gray-900">
                    Approve Member &amp; Assign Role
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    User: <strong className="text-gray-900">{approvingUser.email}</strong>
                  </p>
                </div>
                <button
                  onClick={() => setApprovingUser(null)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-lg cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="space-y-4">
                {/* Store-Scoped Permissions Notice */}
                {(() => {
                  const targetStore = stores.find(
                    (s) =>
                      s.ownerUid === approvingUser.uid ||
                      (approvingUser.email &&
                        (s.ownerEmail?.toLowerCase() === approvingUser.email.toLowerCase() ||
                          s.contactEmail?.toLowerCase() === approvingUser.email.toLowerCase()))
                  );
                  const targetStaffStore = !targetStore
                    ? stores.find((s) =>
                        s.staff?.some(
                          (st) =>
                            st.email?.toLowerCase() === approvingUser.email?.toLowerCase() ||
                            st.id === approvingUser.uid
                        )
                      )
                    : null;

                  if (targetStore) {
                    return (
                      <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-3 text-xs text-indigo-950 space-y-1">
                        <div className="font-black flex items-center gap-1.5 text-indigo-900">
                          <ShieldCheck className="w-4 h-4 text-indigo-600" />
                          <span>Store Administrator (Store-Scoped Isolation)</span>
                        </div>
                        <p className="text-[11px] text-indigo-800 leading-snug">
                          This user owns store <strong>{targetStore.name}</strong>. Their administrative permissions apply exclusively to their store alone. Store owners can delegate access to their own store agents and operation managers.
                        </p>
                      </div>
                    );
                  }

                  if (targetStaffStore) {
                    return (
                      <div className="bg-sky-50 border border-sky-200 rounded-2xl p-3 text-xs text-sky-950 space-y-1">
                        <div className="font-black flex items-center gap-1.5 text-sky-900">
                          <ShieldCheck className="w-4 h-4 text-sky-600" />
                          <span>Store-Scoped Staff Member</span>
                        </div>
                        <p className="text-[11px] text-sky-800 leading-snug">
                          This user is assigned to store <strong>{targetStaffStore.name}</strong>. Their access is strictly confined to managing this store only.
                        </p>
                      </div>
                    );
                  }

                  return null;
                })()}

                {/* Role selection */}
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">Assign User Role</label>
                  <select
                    value={approvalRole}
                    onChange={(e) => setApprovalRole(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-300 text-xs font-bold"
                  >
                    {roles.map((r) => (
                      <option key={r.roleId} value={r.roleId}>
                        {r.name} ({r.roleId})
                      </option>
                    ))}
                  </select>
                </div>

                {/* Granular Permission Overrides */}
                <div className="border border-gray-200 rounded-2xl p-3.5 bg-gray-50/50 space-y-2">
                  <span className="text-[11px] font-black uppercase text-gray-500 block">
                    Granular Permission Overrides (Optional):
                  </span>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    {(
                      [
                        'manage_bundles',
                        'manage_orders',
                        'approve_users',
                        'manage_site_content',
                        'view_analytics',
                      ] as (keyof PermissionMap)[]
                    ).map((permKey) => (
                      <label key={permKey} className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={!!customPermissions[permKey]}
                          onChange={(e) =>
                            setCustomPermissions({
                              ...customPermissions,
                              [permKey]: e.target.checked,
                            })
                          }
                          className="rounded text-[#0a9f35]"
                        />
                        <span className="text-[11px] text-gray-700 font-mono">{permKey}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setApprovingUser(null)}
                  className="flex-1 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmApproval}
                  className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-extrabold shadow-sm cursor-pointer"
                >
                  Confirm & Approve User
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: ADMIN DIRECT UPDATE USER EMAIL & PHONE */}
        {editingUserContact && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-lg font-black text-gray-900 flex items-center gap-2">
                    <UserCog className="w-5 h-5 text-[#0a9f35]" />
                    <span>Update User Login Email & Phone</span>
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Account: <strong className="text-gray-900">{editingUserContact.displayName || editingUserContact.email}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingUserContact(null)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-lg cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSaveUserContact} className="space-y-4 text-xs">
                {editUserContactError && (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 font-semibold">
                    {editUserContactError}
                  </div>
                )}

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    Login Email Address *
                  </label>
                  <input
                    type="email"
                    required
                    value={editUserEmailInput}
                    onChange={(e) => {
                      setEditUserEmailInput(e.target.value);
                      if (editUserContactError) setEditUserContactError(null);
                    }}
                    placeholder="user@domain.com"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    Phone Number
                  </label>
                  <input
                    type="tel"
                    value={editUserPhoneInput}
                    onChange={(e) => {
                      setEditUserPhoneInput(e.target.value);
                      if (editUserContactError) setEditUserContactError(null);
                    }}
                    placeholder="e.g. 07******78"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>

                <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 text-[11px] text-emerald-900">
                  Saving will verify uniqueness, overwrite the old email/phone in the user database, sync linked store records, and allow immediate login with the new email.
                </div>

                <div className="flex gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setEditingUserContact(null)}
                    className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingUserContact}
                    className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
                  >
                    {savingUserContact ? 'Saving & Syncing...' : 'Save & Sync Database'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: USER REJECTION WITH REASON */}
        {rejectingUser && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-lg font-black text-gray-900">
                    Reject User Registration
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    User: <strong className="text-gray-900">{rejectingUser.email}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setRejectingUser(null)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-lg cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="space-y-3">
                <div className="bg-red-50 text-red-800 border border-red-200 rounded-xl p-3 text-xs">
                  Rejecting this account will revoke approval and prevent access to approval-only features.
                </div>

                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">
                    Rejection Reason (Optional):
                  </label>
                  <textarea
                    rows={3}
                    placeholder="e.g. Unverified mobile contact or duplicate application."
                    value={rejectionReasonInput}
                    onChange={(e) => setRejectionReasonInput(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs text-gray-800 focus:outline-none focus:border-red-500"
                  />
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRejectingUser(null)}
                  className="flex-1 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmReject}
                  className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-extrabold shadow-sm cursor-pointer"
                >
                  Confirm Rejection
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: USER SUSPENSION WITH REASON */}
        {suspendingUser && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-lg font-black text-gray-900">
                    Suspend User Account
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    User: <strong className="text-gray-900">{suspendingUser.email}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSuspendingUser(null)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-lg cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="space-y-3">
                <div className="bg-purple-50 text-purple-900 border border-purple-200 rounded-xl p-3 text-xs">
                  Suspended accounts are locked from initiating actions. The account can be restored at any time by clicking "Activate / Restore".
                </div>

                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">
                    Suspension Reason:
                  </label>
                  <textarea
                    rows={3}
                    placeholder="e.g. Temporary investigation, payment dispute, or requested freeze."
                    value={suspensionReasonInput}
                    onChange={(e) => setSuspensionReasonInput(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs text-gray-800 focus:outline-none focus:border-purple-500"
                  />
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSuspendingUser(null)}
                  className="flex-1 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmSuspend}
                  className="flex-1 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white text-xs font-extrabold shadow-sm cursor-pointer"
                >
                  Confirm Suspension
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: ADD NEW USER DIRECTLY (ADMIN) */}
        {addUserModalOpen && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-start justify-between">
                <div>
                  <h4 className="text-lg font-black text-gray-900 flex items-center gap-2">
                    <Users className="w-5 h-5 text-[#0a9f35]" />
                    <span>Add New System User</span>
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Creates a managed user profile in Firestore via the backend API.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setAddUserModalOpen(false)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-lg cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setSavingNewUser(true);
                  try {
                    await adminCreateUser({
                      email: newUserEmail.trim(),
                      displayName: newUserName.trim(),
                      phone: newUserPhone.trim(),
                      role: newUserRole,
                      status: newUserStatus,
                    });
                    onShowToast(`User ${newUserEmail.trim()} added to the system!`);
                    setAddUserModalOpen(false);
                  } catch (err: any) {
                    onShowToast(err?.message || 'Failed to add user.');
                  } finally {
                    setSavingNewUser(false);
                  }
                }}
                className="space-y-3 text-xs"
              >
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Full Name</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Jane Wanjiku"
                    value={newUserName}
                    onChange={(e) => setNewUserName(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Email Address *</label>
                  <input
                    type="email"
                    required
                    placeholder="user@domain.com"
                    value={newUserEmail}
                    onChange={(e) => setNewUserEmail(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-mono"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Phone Number (Optional)</label>
                  <input
                    type="tel"
                    placeholder="e.g. 0712345678"
                    value={newUserPhone}
                    onChange={(e) => setNewUserPhone(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-mono"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Assign Role</label>
                    <select
                      value={newUserRole}
                      onChange={(e) => setNewUserRole(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white"
                    >
                      <option value="user">Standard User (user)</option>
                      {roles.map((r) => (
                        <option key={r.roleId} value={r.roleId}>
                          {r.name} ({r.roleId})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Account Status</label>
                    <select
                      value={newUserStatus}
                      onChange={(e) => setNewUserStatus(e.target.value as 'approved' | 'pending')}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white"
                    >
                      <option value="approved">Approved</option>
                      <option value="pending">Pending Approval</option>
                    </select>
                  </div>
                </div>

                <div className="flex gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setAddUserModalOpen(false)}
                    className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold text-gray-600 hover:bg-gray-100 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingNewUser}
                    className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
                  >
                    {savingNewUser ? 'Adding User...' : 'Create User'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: BUNDLE EDIT / CREATE */}
        {bundleModalOpen && editingBundle && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 flex flex-col overflow-hidden">
              <div className="flex items-center justify-between flex-shrink-0 pb-2 border-b border-gray-100">
                <h4 className="text-lg font-black text-gray-900">
                  {editingBundle.id ? 'Edit Offer' : 'Add New Offer'}
                </h4>
                <button
                  onClick={() => setBundleModalOpen(false)}
                  className="p-1 text-gray-400 hover:text-black cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSaveBundleSubmit} className="space-y-3 text-xs overflow-y-auto pr-1 flex-1">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Package Name</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. 10GB or 500 SMS"
                    value={editingBundle.name || ''}
                    onChange={(e) => setEditingBundle({ ...editingBundle, name: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Network Carrier</label>
                    <select
                      value={editingBundle.network || 'saf'}
                      onChange={(e) => {
                        const netKey = e.target.value as NetworkKey;
                        const netLabel = netKey === 'air' ? 'Airtel' : netKey === 'tel' ? 'Telkom' : 'Safaricom';
                        setEditingBundle({
                          ...editingBundle,
                          network: netKey,
                          networkName: netLabel,
                        });
                      }}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white"
                    >
                      <option value="saf">Safaricom</option>
                      <option value="air">Airtel</option>
                      <option value="tel">Telkom</option>
                    </select>
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Target Store</label>
                    <select
                      value={editingBundle.storeId && editingBundle.storeId !== 'main' ? editingBundle.storeId : 'main'}
                      onChange={(e) => {
                        const val = e.target.value;
                        const st = stores.find((s) => s.id === val);
                        setEditingBundle({
                          ...editingBundle,
                          storeId: val === 'main' ? null : val,
                          storeOwnerUid: st ? st.ownerUid : (user?.uid || null),
                        });
                      }}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white"
                    >
                      <option value="main">Main Store (Public Marketplace)</option>
                      {stores.map((s) => (
                        <option key={s.id} value={s.id}>
                          Store: {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Offer Category</label>
                    <select
                      value={editingBundle.offerCategory || 'bingwa'}
                      onChange={(e) => {
                        const catId = e.target.value as OfferCategory;
                        const oc = OFFER_CATEGORIES.find((c) => c.id === catId);
                        setEditingBundle({
                          ...editingBundle,
                          offerCategory: catId,
                          tag: oc ? oc.label : editingBundle.tag,
                        });
                      }}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white"
                    >
                      {OFFER_CATEGORIES.map((oc) => (
                        <option key={oc.id} value={oc.id}>
                          {oc.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Package Type</label>
                    <select
                      value={editingBundle.category || 'data'}
                      onChange={(e) =>
                        setEditingBundle({
                          ...editingBundle,
                          category: e.target.value as BundleCategory,
                        })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white"
                    >
                      <option value="data">Data Bundle</option>
                      <option value="sms">SMS Package</option>
                      <option value="minutes">Voice Minutes</option>
                      <option value="airtime">Airtime</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Price (KSh)</label>
                    <input
                      type="number"
                      required
                      min={1}
                      value={editingBundle.price || ''}
                      onChange={(e) =>
                        setEditingBundle({ ...editingBundle, price: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">
                      Store Commission (KSh)
                    </label>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      disabled={!isSuperAdminAccount}
                      value={editingBundle.commission ?? 0}
                      onChange={(e) =>
                        setEditingBundle({
                          ...editingBundle,
                          commission: Math.max(0, Number(e.target.value) || 0),
                        })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-emerald-300 bg-emerald-50/40 font-black text-emerald-900 disabled:opacity-60 tabular-nums"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Validity</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. 24 hours, 7 days, 30 days"
                      value={editingBundle.validity || ''}
                      onChange={(e) =>
                        setEditingBundle({ ...editingBundle, validity: e.target.value })
                      }
                      className="w-full px-3 py-2 rounded-xl border border-gray-300"
                    />
                  </div>
                </div>
                <p className="text-[10px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                  Super Admin sets product commission per product. On completed sale: <strong>Paid stores earn 100%</strong> ({Number(editingBundle.commission || 0).toLocaleString()} KSh) • <strong>Free KSh 0 stores earn 50%</strong> ({(Number(editingBundle.commission || 0) * 0.5).toLocaleString()} KSh).
                </p>

                {/* Offer Category Preset Badges */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block font-bold text-gray-700">Select Offer Category</label>
                    <span className="text-[10px] text-gray-500">Pick to auto-tag</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {OFFER_CATEGORIES.map((cat) => {
                      const isActive = (editingBundle.offerCategory || 'bingwa') === cat.id;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() =>
                            setEditingBundle({
                              ...editingBundle,
                              offerCategory: cat.id,
                              tag: cat.label,
                            })
                          }
                          className={`text-[11px] font-black px-2.5 py-1 rounded-xl border transition-all cursor-pointer ${
                            isActive
                              ? `bg-linear-to-r ${cat.colorGrad} text-white shadow-xs ring-2 ring-black scale-105`
                              : `${cat.badgeBg} ${cat.badgeText} border ${cat.badgeBorder} hover:opacity-90`
                          }`}
                        >
                          {cat.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* PRODUCT AVAILABILITY TIME SECTION */}
                <div className="bg-gray-50 border border-gray-200 rounded-2xl p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label className="block font-bold text-gray-800 flex items-center gap-1.5">
                      <Clock className="w-4 h-4 text-[#0a9f35]" />
                      <span>Product Availability Schedule</span>
                    </label>
                    <span className="text-[10px] text-gray-500 font-semibold">
                      Daily or custom window
                    </span>
                  </div>

                  {/* 3 Availability Modes */}
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setEditingBundle({
                          ...editingBundle,
                          availabilityType: 'always',
                        })
                      }
                      className={`py-2 px-2 rounded-xl border text-[11px] font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-all ${
                        (!editingBundle.availabilityType || editingBundle.availabilityType === 'always')
                          ? 'bg-[#0a9f35] text-white border-[#0a9f35] shadow-xs'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                      }`}
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Always Available</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        setEditingBundle({
                          ...editingBundle,
                          availabilityType: 'daily_window',
                          dailyUnavailableStart: editingBundle.dailyUnavailableStart || '11:00',
                          dailyUnavailableEnd: editingBundle.dailyUnavailableEnd || '15:00',
                        })
                      }
                      className={`py-2 px-2 rounded-xl border text-[11px] font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-all ${
                        editingBundle.availabilityType === 'daily_window'
                          ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                      }`}
                    >
                      <Clock className="w-3.5 h-3.5" />
                      <span>Daily Unavailable</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        const now = new Date();
                        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
                        const formatDT = (d: Date) => d.toISOString().slice(0, 16);
                        setEditingBundle({
                          ...editingBundle,
                          availabilityType: 'custom',
                          availableFrom: editingBundle.availableFrom || formatDT(now),
                          availableUntil: editingBundle.availableUntil || formatDT(tomorrow),
                        });
                      }}
                      className={`py-2 px-2 rounded-xl border text-[11px] font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-all ${
                        editingBundle.availabilityType === 'custom'
                          ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                      }`}
                    >
                      <Clock className="w-3.5 h-3.5" />
                      <span>Custom Dates</span>
                    </button>
                  </div>

                  {/* Mode 1: Daily Unavailable Window (e.g. 11.00am to 3.00pm) */}
                  {editingBundle.availabilityType === 'daily_window' && (
                    <div className="space-y-2 pt-2 border-t border-gray-200 animate-in fade-in">
                      <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 text-[11px] text-amber-900 leading-snug">
                        <strong>Daily Repeating Schedule:</strong> Product becomes unavailable each day starting at the start time, shows the remaining unavailability countdown, and automatically becomes available again when the end time arrives.
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[11px] font-bold text-gray-700 mb-1">
                            Unavailable From (Start Time)
                          </label>
                          <input
                            type="time"
                            required
                            value={editingBundle.dailyUnavailableStart || '11:00'}
                            onChange={(e) =>
                              setEditingBundle({
                                ...editingBundle,
                                dailyUnavailableStart: e.target.value,
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white font-mono text-xs font-bold"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-gray-700 mb-1">
                            Unavailable To (End Time)
                          </label>
                          <input
                            type="time"
                            required
                            value={editingBundle.dailyUnavailableEnd || '15:00'}
                            onChange={(e) =>
                              setEditingBundle({
                                ...editingBundle,
                                dailyUnavailableEnd: e.target.value,
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white font-mono text-xs font-bold"
                          />
                        </div>
                      </div>

                      {/* Quick window presets */}
                      <div>
                        <span className="text-[10px] text-gray-500 font-semibold block mb-1">
                          Quick Presets:
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {[
                            { label: '11:00 AM - 3:00 PM', start: '11:00', end: '15:00' },
                            { label: '12:00 PM - 2:00 PM', start: '12:00', end: '14:00' },
                            { label: '1:00 PM - 4:00 PM', start: '13:00', end: '16:00' },
                            { label: '10:00 PM - 6:00 AM (Overnight)', start: '22:00', end: '06:00' },
                          ].map((pre) => (
                            <button
                              key={pre.label}
                              type="button"
                              onClick={() =>
                                setEditingBundle({
                                  ...editingBundle,
                                  dailyUnavailableStart: pre.start,
                                  dailyUnavailableEnd: pre.end,
                                })
                              }
                              className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-white border border-gray-300 hover:bg-amber-50 hover:border-amber-300 cursor-pointer"
                            >
                              {pre.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Mode 2: Custom Time Window Inputs */}
                  {editingBundle.availabilityType === 'custom' && (
                    <div className="space-y-2.5 pt-2 border-t border-gray-200 animate-in fade-in">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                          <label className="block text-[11px] font-bold text-gray-600 mb-1">
                            Available From (Start Date & Time)
                          </label>
                          <input
                            type="datetime-local"
                            value={editingBundle.availableFrom || ''}
                            onChange={(e) =>
                              setEditingBundle({
                                ...editingBundle,
                                availableFrom: e.target.value,
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white font-mono text-[11px] font-bold"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-bold text-gray-600 mb-1">
                            Available Until (Expiry Date & Time) *
                          </label>
                          <input
                            type="datetime-local"
                            required
                            value={editingBundle.availableUntil || ''}
                            onChange={(e) =>
                              setEditingBundle({
                                ...editingBundle,
                                availableUntil: e.target.value,
                              })
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg border border-gray-300 bg-white font-mono text-[11px] font-bold"
                          />
                        </div>
                      </div>

                      {/* Quick duration presets */}
                      <div>
                        <span className="text-[10px] text-gray-500 font-semibold block mb-1">
                          Quick Expiry Presets (from now):
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {[
                            { label: '+1 Hour', ms: 1 * 60 * 60 * 1000 },
                            { label: '+6 Hours', ms: 6 * 60 * 60 * 1000 },
                            { label: '+24 Hours', ms: 24 * 60 * 60 * 1000 },
                            { label: '+3 Days', ms: 3 * 24 * 60 * 60 * 1000 },
                            { label: '+7 Days', ms: 7 * 24 * 60 * 60 * 1000 },
                          ].map((p) => (
                            <button
                              key={p.label}
                              type="button"
                              onClick={() => {
                                const now = new Date();
                                const target = new Date(Date.now() + p.ms);
                                const formatDT = (d: Date) => d.toISOString().slice(0, 16);
                                setEditingBundle({
                                  ...editingBundle,
                                  availableFrom: formatDT(now),
                                  availableUntil: formatDT(target),
                                });
                              }}
                              className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-50 text-blue-800 border border-blue-200 hover:bg-blue-100 cursor-pointer"
                            >
                              {p.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <p className="text-[10px] text-red-600 font-medium">
                        ⚠️ When this available time is over, the product will automatically be expired and cannot be purchased.
                      </p>
                    </div>
                  )}
                </div>

                <label className="flex items-center gap-2 cursor-pointer pt-1 font-bold text-gray-700">
                  <input
                    type="checkbox"
                    checked={editingBundle.active ?? true}
                    onChange={(e) =>
                      setEditingBundle({ ...editingBundle, active: e.target.checked })
                    }
                    className="rounded text-[#0a9f35]"
                  />
                  <span>Active & Visible in Shop</span>
                </label>

                <div className="flex gap-2 pt-3">
                  <button
                    type="button"
                    onClick={() => setBundleModalOpen(false)}
                    className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] text-white font-black hover:bg-[#087e2a]"
                  >
                    Save Bundle
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: ROLE & GRANULAR PERMISSIONS */}
        {roleModalOpen && editingRole && (
          <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between">
                <h4 className="text-lg font-black text-gray-900">Configure Role & Permissions</h4>
                <button
                  onClick={() => setRoleModalOpen(false)}
                  className="p-1 text-gray-400 hover:text-black cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSaveRoleSubmit} className="space-y-4 text-xs">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Role Identifier Key</label>
                    <input
                      type="text"
                      required
                      disabled={editingRole.isSystem}
                      value={editingRole.roleId}
                      onChange={(e) => setEditingRole({ ...editingRole, roleId: e.target.value.toLowerCase().replace(/\s+/g, '_') })}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-mono disabled:bg-gray-100"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Role Display Name</label>
                    <input
                      type="text"
                      required
                      value={editingRole.name}
                      onChange={(e) => setEditingRole({ ...editingRole, name: e.target.value })}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Description</label>
                  <input
                    type="text"
                    value={editingRole.description}
                    onChange={(e) => setEditingRole({ ...editingRole, description: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300"
                  />
                </div>

                {/* Granular switches */}
                <div className="border border-gray-200 rounded-2xl p-4 bg-gray-50/70 space-y-2">
                  <span className="text-[11px] font-black uppercase text-gray-600 block mb-2">
                    Granular Permission Capabilities:
                  </span>

                  {(
                    [
                      ['manage_bundles', 'Manage Bundles (Create, Edit pricing, delete)'],
                      ['manage_orders', 'Manage Orders (Update status, verify STK/M-Pesa)'],
                      ['approve_users', 'Approve Users (Review signups and assign roles)'],
                      ['manage_site_content', 'Manage Site Content (Hero, texts, support)'],
                      ['manage_roles_permissions', 'Manage Roles & RBAC (Define custom permissions)'],
                      ['view_analytics', 'View Analytics (Sales volume, order counts)'],
                    ] as [keyof PermissionMap, string][]
                  ).map(([permKey, label]) => (
                    <label
                      key={permKey}
                      className="flex items-center justify-between p-2 rounded-lg bg-white border border-gray-200/80 cursor-pointer hover:bg-gray-50"
                    >
                      <div>
                        <span className="font-mono text-[11px] font-bold text-gray-900 block">{permKey}</span>
                        <span className="text-[10px] text-gray-500">{label}</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={!!editingRole.permissions[permKey]}
                        onChange={(e) =>
                          setEditingRole({
                            ...editingRole,
                            permissions: {
                              ...editingRole.permissions,
                              [permKey]: e.target.checked,
                            },
                          })
                        }
                        className="rounded text-[#0a9f35] h-4 w-4"
                      />
                    </label>
                  ))}
                </div>

                <div className="flex gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setRoleModalOpen(false)}
                    className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] text-white font-black hover:bg-[#087e2a]"
                  >
                    Save Role & Permissions
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: RESEND STORE ACTIVATION NOTIFICATION EMAIL & PDF DOCUMENTS */}
        {resendingStoreNotification && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div className="flex items-center gap-2.5">
                  <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-center text-indigo-600">
                    <Mail className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="text-xl font-black text-gray-900 tracking-tight">Resend Activation Notification</h4>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Resend official store credentials, URL link & PDF documents for {resendingStoreNotification.name}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setResendingStoreNotification(null)}
                  className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Target Recipient Input */}
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">
                  Recipient Store Owner Email Address
                </label>
                <div className="relative">
                  <input
                    type="email"
                    value={resendEmailTarget}
                    onChange={(e) => setResendEmailTarget(e.target.value)}
                    placeholder="store.owner@example.com"
                    className="w-full text-xs py-2.5 px-3 rounded-xl border border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 font-medium"
                    required
                  />
                </div>
                <p className="text-[11px] text-gray-400 mt-1">
                  The notification email will be dispatched to this address.
                </p>
              </div>

              {/* Email Content Preview */}
              <div className="bg-slate-900 text-white rounded-2xl p-4 border border-slate-800 text-xs space-y-2.5 shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <div className="flex items-center gap-1.5 font-bold text-sky-400">
                    <Mail className="w-3.5 h-3.5" />
                    <span>EMAIL NOTIFICATION PREVIEW</span>
                  </div>
                  <span className="text-[11px] text-emerald-400 font-bold bg-emerald-950/60 border border-emerald-800/80 px-2 py-0.5 rounded-full">
                    {resendingStoreNotification.storeNumber || ('STORE-' + resendingStoreNotification.id.slice(0, 6).toUpperCase())}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-[11px]">
                  <div>
                    <span className="text-gray-400 block">Store Name</span>
                    <strong className="text-white text-xs">{resendingStoreNotification.name}</strong>
                  </div>
                  <div>
                    <span className="text-gray-400 block">Store Link / URL</span>
                    <span className="text-sky-300 font-mono font-bold text-xs truncate block">
                      /?store={resendingStoreNotification.slug}
                    </span>
                  </div>
                  <div>
                    <span className="text-gray-400 block">Contact Phone</span>
                    <strong className="text-white">{resendingStoreNotification.contactPhone || 'N/A'}</strong>
                  </div>
                  <div>
                    <span className="text-gray-400 block">Registered Email</span>
                    <strong className="text-white">{resendingStoreNotification.ownerEmail || resendingStoreNotification.contactEmail}</strong>
                  </div>
                  <div>
                    <span className="text-gray-400 block">Activation Date</span>
                    <strong className="text-white">
                      {resendingStoreNotification.subscription?.paidAt ||
                        (typeof resendingStoreNotification.createdAt?.toDate === 'function'
                          ? resendingStoreNotification.createdAt.toDate().toLocaleDateString('en-KE')
                          : new Date().toLocaleDateString('en-KE'))}
                    </strong>
                  </div>
                  <div>
                    <span className="text-gray-400 block">Date of Expiry</span>
                    <strong className="text-white">
                      {resendingStoreNotification.subscription?.expiresAt
                        ? new Date(resendingStoreNotification.subscription.expiresAt).toLocaleDateString('en-KE')
                        : 'Active / 30 Days'}
                    </strong>
                  </div>
                </div>

                {/* Unique Store QR Code Preview */}
                {resendQrDataUrl && (
                  <div className="flex items-center gap-3 p-2.5 bg-slate-950/90 rounded-xl border border-slate-700/80 mt-2">
                    <img src={resendQrDataUrl} alt="Store QR Code" className="w-12 h-12 bg-white rounded p-0.5 shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <QrCode className="w-3 h-3 text-sky-400" />
                        <span className="text-[11px] font-bold text-sky-300">Direct Storefront QR Code</span>
                      </div>
                      <span className="text-[10px] text-gray-400 block truncate">Scanning opens /?store={resendingStoreNotification.slug}</span>
                    </div>
                    <a
                      href={resendQrDataUrl}
                      download={`${resendingStoreNotification.storeNumber || 'STORE'}_QR_Code.png`}
                      className="px-2.5 py-1 bg-sky-600 hover:bg-sky-500 text-white rounded-lg text-[10px] font-bold shrink-0 inline-flex items-center gap-1 shadow-xs cursor-pointer"
                    >
                      <Download className="w-3 h-3" />
                      <span>PNG</span>
                    </a>
                  </div>
                )}
              </div>

              {/* Attachments & Instant Downloads */}
              <div className="bg-gray-50 border border-dashed border-gray-300 rounded-2xl p-3.5 space-y-2">
                <div className="text-[11px] font-black uppercase text-gray-500 tracking-wider flex items-center gap-1.5">
                  <FileText className="w-3.5 h-3.5 text-indigo-600" />
                  <span>Email Attachments & Direct Admin Downloads</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {/* Download Payment Receipt */}
                  <button
                    type="button"
                    onClick={async () => {
                      const storeNum = resendingStoreNotification.storeNumber || ('STORE-' + resendingStoreNotification.id.slice(0, 6).toUpperCase());
                      const paidDate = resendingStoreNotification.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
                      const expDate = resendingStoreNotification.subscription?.expiresAt
                        ? new Date(resendingStoreNotification.subscription.expiresAt).toLocaleDateString('en-KE')
                        : 'Active (30 Days)';

                      const receiptData: PaymentReceiptData = {
                        receiptNo: resendingStoreNotification.subscription?.mpesaReceipt || `SUB-${resendingStoreNotification.id.slice(0, 7).toUpperCase()}`,
                        storeName: resendingStoreNotification.name,
                        storeNumber: storeNum,
                        ownerName: resendingStoreNotification.ownerEmail?.split('@')[0] || resendingStoreNotification.name,
                        ownerEmail: resendingStoreNotification.ownerEmail || resendingStoreNotification.contactEmail,
                        payerPhone: resendingStoreNotification.contactPhone || '0700000000',
                        planName: resendingStoreNotification.subscription?.planName || resendingStoreNotification.subscription?.plan || 'Starter Store',
                        amount: Number(resendingStoreNotification.subscription?.monthlyFee || resendingStoreNotification.subscription?.price || 1000),
                        paidAt: paidDate,
                        expiresAt: expDate,
                        storeUrl: `${window.location.origin}/?store=${resendingStoreNotification.slug}`,
                        qrCodeDataUrl: resendQrDataUrl || undefined,
                      };

                      const pdf = await generatePaymentReceiptPdfWithQr(receiptData);
                      pdf.save(`${storeNum}_Payment_Receipt.pdf`);
                      onShowToast('Payment receipt PDF downloaded!');
                    }}
                    className="p-2.5 bg-white border border-emerald-200 hover:border-emerald-300 rounded-xl text-left hover:bg-emerald-50/50 transition-colors cursor-pointer group flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[11px] font-bold text-emerald-800">1. Payment Receipt</span>
                      <Download className="w-3.5 h-3.5 text-emerald-600 group-hover:scale-110 transition-transform" />
                    </div>
                    <span className="text-[10px] text-gray-500 block">PDF with QR code</span>
                  </button>

                  {/* Download Store Details Certificate */}
                  <button
                    type="button"
                    onClick={async () => {
                      const storeNum = resendingStoreNotification.storeNumber || ('STORE-' + resendingStoreNotification.id.slice(0, 6).toUpperCase());
                      const paidDate = resendingStoreNotification.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
                      const expDate = resendingStoreNotification.subscription?.expiresAt
                        ? new Date(resendingStoreNotification.subscription.expiresAt).toLocaleDateString('en-KE')
                        : 'Active (30 Days)';

                      const certData: StoreDetailsData = {
                        storeNumber: storeNum,
                        storeName: resendingStoreNotification.name,
                        ownerName: resendingStoreNotification.ownerEmail?.split('@')[0] || resendingStoreNotification.name,
                        storeUrl: `${window.location.origin}/?store=${resendingStoreNotification.slug}`,
                        storeEmail: resendingStoreNotification.ownerEmail || resendingStoreNotification.contactEmail,
                        contactPhone: resendingStoreNotification.contactPhone || '',
                        contactEmail: resendingStoreNotification.contactEmail || resendingStoreNotification.ownerEmail,
                        activationDate: paidDate,
                        expiryDate: expDate,
                        planName: resendingStoreNotification.subscription?.planName || resendingStoreNotification.subscription?.plan || 'Starter Store',
                        qrCodeDataUrl: resendQrDataUrl || undefined,
                      };

                      const pdf = await generateStoreDetailsPdfWithQr(certData);
                      pdf.save(`${storeNum}_Store_Details.pdf`);
                      onShowToast('Store details certificate PDF downloaded!');
                    }}
                    className="p-2.5 bg-white border border-indigo-200 hover:border-indigo-300 rounded-xl text-left hover:bg-indigo-50/50 transition-colors cursor-pointer group flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[11px] font-bold text-indigo-800">2. Store Certificate</span>
                      <Download className="w-3.5 h-3.5 text-indigo-600 group-hover:scale-110 transition-transform" />
                    </div>
                    <span className="text-[10px] text-gray-500 block">PDF with QR code</span>
                  </button>

                  {/* Download Store QR Code PNG */}
                  {resendQrDataUrl && (
                    <a
                      href={resendQrDataUrl}
                      download={`${resendingStoreNotification.storeNumber || 'STORE'}_QR_Code.png`}
                      className="p-2.5 bg-white border border-sky-200 hover:border-sky-300 rounded-xl text-left hover:bg-sky-50/50 transition-colors cursor-pointer group flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[11px] font-bold text-sky-800">3. Store QR (PNG)</span>
                        <Download className="w-3.5 h-3.5 text-sky-600 group-hover:scale-110 transition-transform" />
                      </div>
                      <span className="text-[10px] text-gray-500 block">High-res QR image</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center gap-2 pt-2 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => setResendingStoreNotification(null)}
                  className="flex-1 py-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:bg-gray-50 cursor-pointer transition-colors"
                >
                  Cancel
                </button>

                <button
                  type="button"
                  disabled={isResendingEmail || !resendEmailTarget.trim()}
                  onClick={async () => {
                    if (!resendEmailTarget.trim()) {
                      onShowToast('Please provide a valid recipient email address.');
                      return;
                    }
                    setIsResendingEmail(true);
                    try {
                      const targetStore = resendingStoreNotification;
                      const storeNum = targetStore.storeNumber || ('STORE-' + targetStore.id.slice(0, 6).toUpperCase());
                      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke';
                      const directStoreUrl = `${origin}/?store=${targetStore.slug}`;
                      const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(targetStore.slug)}`;
                      const paidDate = targetStore.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
                      const expDate = targetStore.subscription?.expiresAt
                        ? new Date(targetStore.subscription.expiresAt).toLocaleDateString('en-KE')
                        : 'Active (30 Days)';
                      const planAmount = Number(targetStore.subscription?.monthlyFee || targetStore.subscription?.price || 0);
                      const planLabel = targetStore.subscription?.planName || targetStore.subscription?.plan || 'Starter Store';
                      const qrImg = resendQrDataUrl || (await generateQrCodeDataUrl(directStoreUrl).catch(() => ''));
                      const licQr = await generateQrCodeDataUrl(licenseVerifyUrl).catch(() => qrImg);

                      const detailsPdf = await generateStoreDetailsPdfWithQr({
                        storeNumber: storeNum,
                        storeName: targetStore.name,
                        ownerName: targetStore.ownerEmail?.split('@')[0] || targetStore.name,
                        storeUrl: directStoreUrl,
                        storeEmail: targetStore.ownerEmail || targetStore.contactEmail,
                        contactPhone: targetStore.contactPhone || '',
                        contactEmail: targetStore.contactEmail || targetStore.ownerEmail,
                        activationDate: paidDate,
                        expiryDate: expDate,
                        planName: planLabel,
                        qrCodeDataUrl: qrImg || undefined,
                      });
                      const licenseData = getStoreLicenseData(targetStore, origin, licQr || qrImg || undefined);
                      const licensePdf = await generateStoreLicensePdfWithQr(licenseData);

                      const attachments: Array<{ filename: string; dataUrl: string }> = [
                        {
                          filename: `${storeNum}_Store_Details.pdf`,
                          dataUrl: detailsPdf.output('datauristring'),
                        },
                        {
                          filename: `${licenseData.licenseNumber}_Store_License.pdf`,
                          dataUrl: licensePdf.output('datauristring'),
                        },
                      ];

                      const receiptPdf = await generatePaymentReceiptPdfWithQr({
                        receiptNo: targetStore.subscription?.mpesaReceipt || `SUB-${targetStore.id.slice(0, 7).toUpperCase()}`,
                        storeName: targetStore.name,
                        storeNumber: storeNum,
                        ownerName: targetStore.ownerEmail?.split('@')[0] || targetStore.name,
                        ownerEmail: targetStore.ownerEmail || targetStore.contactEmail,
                        payerPhone: targetStore.contactPhone || '0700000000',
                        planName: planLabel,
                        amount: planAmount,
                        paidAt: paidDate,
                        expiresAt: expDate,
                        storeUrl: directStoreUrl,
                        qrCodeDataUrl: qrImg || undefined,
                      });
                      attachments.push({
                        filename: `${storeNum}_Payment_Receipt.pdf`,
                        dataUrl: receiptPdf.output('datauristring'),
                      });

                      if (qrImg) {
                        attachments.push({
                          filename: `${storeNum}_QR_Code.png`,
                          dataUrl: qrImg,
                        });
                      }

                      const emailRes = await apiSendStoreDocumentsEmail(targetStore.id, {
                        recipientEmail: resendEmailTarget.trim(),
                        storeUrl: directStoreUrl,
                        licenseUrl: licenseVerifyUrl,
                        attachments,
                      });

                      await updateStore(targetStore.id, {
                        lastNotificationEmailResentAt: new Date().toISOString(),
                      });
                      onShowToast(emailRes?.message || `Store documents & PDFs emailed from bingwadatasolutions@gmail.com to ${resendEmailTarget.trim()}!`);
                      setResendingStoreNotification(null);
                    } catch (err: any) {
                      onShowToast('Error sending store documents email: ' + (err.message || 'Failed'));
                    } finally {
                      setIsResendingEmail(false);
                    }
                  }}
                  className="flex-2 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-md shadow-indigo-600/20 cursor-pointer transition-all disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isResendingEmail ? 'Sending Email & Attachments...' : 'Resend Notification Email Now'}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: SUPER ADMIN STORE QR CODE & CERTIFICATE INSPECTION */}
        {viewingStoreQr && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div className="flex items-center gap-2.5">
                  <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-center text-sky-600">
                    <QrCode className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="text-xl font-black text-gray-900 tracking-tight">Store QR Code</h4>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Direct scan QR code & official documents for {viewingStoreQr.name}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setViewingStoreQr(null)}
                  className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* QR Code Card */}
              <div className="bg-gradient-to-b from-sky-50/50 to-white rounded-2xl p-5 border border-sky-100 flex flex-col items-center text-center space-y-3">
                <div className="p-3 bg-white rounded-2xl shadow-md border border-gray-200 inline-block">
                  {generatingQr ? (
                    <div className="w-44 h-44 flex items-center justify-center text-gray-400 text-xs font-bold animate-pulse">
                      Generating QR Code...
                    </div>
                  ) : activeStoreQrDataUrl ? (
                    <img
                      src={activeStoreQrDataUrl}
                      alt={`QR Code for ${viewingStoreQr.name}`}
                      className="w-44 h-44 rounded-xl object-contain"
                    />
                  ) : (
                    <div className="w-44 h-44 flex items-center justify-center text-red-500 text-xs">
                      Failed to load QR
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700 bg-emerald-100 border border-emerald-300 px-2.5 py-0.5 rounded-full inline-block">
                    {viewingStoreQr.storeNumber || ('STORE-' + viewingStoreQr.id.slice(0, 6).toUpperCase())}
                  </span>
                  <h5 className="font-black text-base text-gray-900">{viewingStoreQr.name}</h5>
                  <p className="text-xs text-gray-500 font-mono break-all max-w-sm">
                    {window.location.origin}/?store={viewingStoreQr.slug}
                  </p>
                </div>

                <div className="text-[11px] text-gray-600 bg-white/80 border border-gray-200 rounded-xl px-3 py-2 max-w-sm">
                  Scanning this QR code with any mobile camera immediately opens the direct storefront of <strong>{viewingStoreQr.name}</strong>.
                </div>
              </div>

              {/* Instant Document & QR Downloads */}
              <div className="space-y-2">
                <span className="text-[11px] font-black uppercase text-gray-500 tracking-wider block">
                  Download Official Documents & QR Asset
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {/* Download QR PNG */}
                  {activeStoreQrDataUrl && (
                    <a
                      href={activeStoreQrDataUrl}
                      download={`${viewingStoreQr.storeNumber || viewingStoreQr.slug}_QR_Code.png`}
                      className="p-2.5 bg-sky-50 border border-sky-200 hover:border-sky-300 rounded-xl text-left hover:bg-sky-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[11px] font-bold text-sky-900">QR Code (PNG)</span>
                        <Download className="w-3.5 h-3.5 text-sky-600 group-hover:scale-110 transition-transform" />
                      </div>
                      <span className="text-[10px] text-gray-500 block">High-res image</span>
                    </a>
                  )}

                  {/* Download Official Store License PDF */}
                  <button
                    type="button"
                    onClick={async () => {
                      const origin = typeof window !== 'undefined' ? window.location.origin : '';
                      const licenseData = getStoreLicenseData(viewingStoreQr, origin);
                      const pdf = await generateStoreLicensePdfWithQr(licenseData);
                      pdf.save(`${licenseData.licenseNumber}_Store_License.pdf`);
                      onShowToast('Official Store License PDF downloaded!');
                    }}
                    className="p-2.5 bg-teal-50 border border-teal-200 hover:border-teal-300 rounded-xl text-left hover:bg-teal-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[11px] font-bold text-teal-900">Store License (PDF)</span>
                      <ShieldCheck className="w-3.5 h-3.5 text-teal-600 group-hover:scale-110 transition-transform" />
                    </div>
                    <span className="text-[10px] text-gray-500 block">Includes License QR</span>
                  </button>

                  {/* Download Store Details Certificate */}
                  <button
                    type="button"
                    onClick={async () => {
                      const storeNum = viewingStoreQr.storeNumber || ('STORE-' + viewingStoreQr.id.slice(0, 6).toUpperCase());
                      const paidDate = viewingStoreQr.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
                      const expDate = viewingStoreQr.subscription?.expiresAt
                        ? new Date(viewingStoreQr.subscription.expiresAt).toLocaleDateString('en-KE')
                        : 'Active (30 Days)';

                      const certData: StoreDetailsData = {
                        storeNumber: storeNum,
                        storeName: viewingStoreQr.name,
                        ownerName: viewingStoreQr.ownerEmail?.split('@')[0] || viewingStoreQr.name,
                        storeUrl: `${window.location.origin}/?store=${viewingStoreQr.slug}`,
                        storeEmail: viewingStoreQr.ownerEmail || viewingStoreQr.contactEmail,
                        contactPhone: viewingStoreQr.contactPhone || '',
                        contactEmail: viewingStoreQr.contactEmail || viewingStoreQr.ownerEmail,
                        activationDate: paidDate,
                        expiryDate: expDate,
                        planName: viewingStoreQr.subscription?.planName || viewingStoreQr.subscription?.plan || 'Starter Store',
                        qrCodeDataUrl: activeStoreQrDataUrl || undefined,
                      };

                      const pdf = await generateStoreDetailsPdfWithQr(certData);
                      pdf.save(`${storeNum}_Store_Details.pdf`);
                      onShowToast('Store details certificate PDF downloaded!');
                    }}
                    className="p-2.5 bg-indigo-50 border border-indigo-200 hover:border-indigo-300 rounded-xl text-left hover:bg-indigo-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[11px] font-bold text-indigo-900">Store Certificate</span>
                      <Download className="w-3.5 h-3.5 text-indigo-600 group-hover:scale-110 transition-transform" />
                    </div>
                    <span className="text-[10px] text-gray-500 block">Admin/Owner record</span>
                  </button>

                  {/* Download Payment Receipt */}
                  <button
                    type="button"
                    onClick={async () => {
                      const storeNum = viewingStoreQr.storeNumber || ('STORE-' + viewingStoreQr.id.slice(0, 6).toUpperCase());
                      const paidDate = viewingStoreQr.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
                      const expDate = viewingStoreQr.subscription?.expiresAt
                        ? new Date(viewingStoreQr.subscription.expiresAt).toLocaleDateString('en-KE')
                        : 'Active (30 Days)';

                      const receiptData: PaymentReceiptData = {
                        receiptNo: viewingStoreQr.subscription?.mpesaReceipt || `SUB-${viewingStoreQr.id.slice(0, 7).toUpperCase()}`,
                        storeName: viewingStoreQr.name,
                        storeNumber: storeNum,
                        ownerName: viewingStoreQr.ownerEmail?.split('@')[0] || viewingStoreQr.name,
                        ownerEmail: viewingStoreQr.ownerEmail || viewingStoreQr.contactEmail,
                        payerPhone: viewingStoreQr.contactPhone || '0700000000',
                        planName: viewingStoreQr.subscription?.planName || viewingStoreQr.subscription?.plan || 'Starter Store',
                        amount: Number(viewingStoreQr.subscription?.monthlyFee ?? viewingStoreQr.subscription?.price ?? 0),
                        paidAt: paidDate,
                        expiresAt: expDate,
                        storeUrl: `${window.location.origin}/?store=${viewingStoreQr.slug}`,
                        qrCodeDataUrl: activeStoreQrDataUrl || undefined,
                      };

                      const pdf = await generatePaymentReceiptPdfWithQr(receiptData);
                      pdf.save(`${storeNum}_Payment_Receipt.pdf`);
                      onShowToast('Payment receipt PDF downloaded!');
                    }}
                    className="p-2.5 bg-emerald-50 border border-emerald-200 hover:border-emerald-300 rounded-xl text-left hover:bg-emerald-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[11px] font-bold text-emerald-900">Payment Receipt</span>
                      <Download className="w-3.5 h-3.5 text-emerald-600 group-hover:scale-110 transition-transform" />
                    </div>
                    <span className="text-[10px] text-gray-500 block">PDF with QR code</span>
                  </button>
                </div>
              </div>

              {/* Quick Actions Footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-gray-100">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(`${window.location.origin}/?store=${viewingStoreQr.slug}`);
                      onShowToast('Store link copied to clipboard!');
                    }}
                    className="px-3 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:bg-gray-50 cursor-pointer flex items-center gap-1.5"
                  >
                    <Copy className="w-3.5 h-3.5 text-gray-500" />
                    <span>Copy Link</span>
                  </button>
                  {onOpenLicenseCard && (
                    <button
                      type="button"
                      onClick={() => {
                        const slug = viewingStoreQr.slug;
                        setViewingStoreQr(null);
                        onOpenLicenseCard(slug);
                      }}
                      className="px-3 py-2 rounded-xl bg-teal-50 hover:bg-teal-100 text-teal-800 text-xs font-bold border border-teal-200 cursor-pointer flex items-center gap-1.5"
                    >
                      <ShieldCheck className="w-3.5 h-3.5 text-teal-600" />
                      <span>View License Card</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      const s = viewingStoreQr;
                      setViewingStoreQr(null);
                      handleOpenResendNotification(s);
                    }}
                    className="px-3 py-2 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-bold border border-indigo-200 cursor-pointer flex items-center gap-1.5"
                  >
                    <Mail className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Resend to Email</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setViewingStoreQr(null)}
                  className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: EDIT STORE SUBSCRIPTION PLAN & STATUS */}
        {editingStoreSub && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div>
                  <h4 className="text-xl font-black text-gray-900 tracking-tight">Manage Store Subscription</h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Update subscription plan, status, and expiry for {editingStoreSub.name}
                  </p>
                </div>
                <button
                  onClick={() => setEditingStoreSub(null)}
                  className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="bg-gray-50 rounded-2xl p-3 border border-gray-200 text-xs space-y-1">
                <div className="flex justify-between">
                  <span className="text-gray-500 font-medium">Store URL:</span>
                  <span className="font-mono font-bold text-gray-800">/?store={editingStoreSub.slug}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500 font-medium">Owner:</span>
                  <span className="font-bold text-gray-800">{editingStoreSub.ownerEmail}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500 font-medium">Contact:</span>
                  <span className="font-bold text-gray-800">{editingStoreSub.contactPhone}</span>
                </div>
              </div>

              {/* ONE-CLICK INSTANT ACTIVATION (NO PAYMENT NEEDED) */}
              <div className="bg-gradient-to-r from-emerald-50 to-emerald-100/70 border border-emerald-300 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs">
                <div>
                  <div className="font-extrabold text-emerald-950 text-xs flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4 text-emerald-600" />
                    <span>Instant Activation (No Payment Needed)</span>
                  </div>
                  <div className="text-[11px] text-emerald-800 mt-0.5">
                    Waive payment and activate this store immediately so it is live and accessible to all visitors at <strong>/?store={editingStoreSub.slug}</strong>.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const res = await adminActivateStore(editingStoreSub.id);
                    onShowToast(res.message);
                    setEditingStoreSub(null);
                  }}
                  className="px-4 py-2 bg-[#0a9f35] hover:bg-[#087e2a] text-white font-black rounded-xl text-xs shadow-xs cursor-pointer shrink-0 transition-transform hover:scale-105"
                >
                  Activate Now
                </button>
              </div>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const plan = (form.elements.namedItem('plan') as HTMLSelectElement).value;
                  const status = (form.elements.namedItem('status') as HTMLSelectElement).value as 'active' | 'expired' | 'suspended';
                  const expiryDays = parseInt((form.elements.namedItem('expiryDays') as HTMLInputElement).value || '30');
                  
                  const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000).toISOString();
                  const selectedPlanObj = subscriptionPlans.find((p) => p.id === plan) || subscriptionPlans[0];
                  const price = Number(selectedPlanObj?.price ?? editingStoreSub.subscription?.monthlyFee ?? 0);

                  try {
                    await updateStore(editingStoreSub.id, {
                      active: status === 'active',
                      verified: status === 'active' ? true : editingStoreSub.verified,
                      subscription: {
                        plan: plan as any,
                        planName: selectedPlanObj?.name || plan,
                        status,
                        price,
                        monthlyFee: price,
                        billingCycle: 'monthly',
                        durationDays: selectedPlanObj?.durationDays || expiryDays,
                        activatedAt: editingStoreSub.subscription?.activatedAt || new Date().toISOString(),
                        expiresAt: status === 'expired' ? new Date().toISOString() : expiresAt,
                      },
                    });
                    onShowToast(`Store "${editingStoreSub.name}" updated to ${selectedPlanObj?.name || plan} (${status.toUpperCase()})`);
                    setEditingStoreSub(null);
                  } catch (err: any) {
                    onShowToast(`Failed to update store: ${err.message || 'Error'}`);
                  }
                }}
                className="space-y-4 text-xs"
              >
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Subscription Plan</label>
                  <select
                    name="plan"
                    defaultValue={editingStoreSub.subscription?.plan || subscriptionPlans[0]?.id || ''}
                    onChange={(e) => {
                      const picked = subscriptionPlans.find((pl) => pl.id === e.target.value);
                      const expiryInput = e.currentTarget.form?.elements.namedItem('expiryDays') as HTMLInputElement | null;
                      if (picked && expiryInput) {
                        expiryInput.value = String(picked.durationDays || 30);
                      }
                    }}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                  >
                    {subscriptionPlans.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} — KSh {Number(p.price ?? 0).toLocaleString()} / {p.period || 'month'} ({p.durationDays || 30} days)
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Store Status</label>
                  <select
                    name="status"
                    defaultValue={editingStoreSub.subscription?.status || 'active'}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none focus:border-[#0a9f35]"
                  >
                    <option value="active">Active (Store open, products visible)</option>
                    <option value="expired">Expired (Temporarily unavailable screen shown)</option>
                    <option value="suspended">Suspended (Temporarily unavailable screen shown)</option>
                  </select>
                  <p className="text-[10px] text-gray-500 mt-1">
                    When expired or suspended, customers will see "This store is currently unavailable" and products will be hidden.
                  </p>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Extend Validity (Days from today)</label>
                  <input
                    type="number"
                    name="expiryDays"
                    defaultValue={30}
                    min={1}
                    max={365}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                  />
                  <div className="flex gap-1.5 mt-2">
                    {[7, 14, 30, 60, 90].map((days) => (
                      <button
                        key={days}
                        type="button"
                        onClick={(e) => {
                          const input = (e.currentTarget.form?.elements.namedItem('expiryDays') as HTMLInputElement);
                          if (input) input.value = days.toString();
                        }}
                        className="px-2.5 py-1 bg-gray-100 hover:bg-gray-200 rounded-lg font-bold text-[11px] text-gray-700 cursor-pointer"
                      >
                        +{days}d
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap sm:flex-nowrap gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      handleInspectStore(editingStoreSub);
                      setEditingStoreSub(null);
                    }}
                    className="w-full sm:w-auto px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-extrabold text-xs flex items-center justify-center gap-1.5 cursor-pointer shadow-xs transition-colors shrink-0"
                    title="Open this store and inspect its storefront"
                  >
                    <Eye className="w-4 h-4" />
                    <span>Inspect Store</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingStoreSub(null)}
                    className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold text-xs cursor-pointer hover:bg-gray-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] text-white font-black hover:bg-[#087e2a] text-xs cursor-pointer shadow-sm transition-colors"
                  >
                    Save Subscription
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: SUBSCRIPTION PLAN EDIT / CREATE */}
        {planModalOpen && editingPlan && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto max-w-3xl mx-auto">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div>
                  <h4 className="text-xl font-black text-gray-900 tracking-tight">
                    {editingPlanOriginalId ? 'Edit Subscription Package' : 'Create New Subscription Package'}
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Configure every package detail including name, price, billing cycle, validity duration, order, and features.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPlanModalOpen(false);
                    setEditingPlan(null);
                    setEditingPlanOriginalId(null);
                  }}
                  className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSavePlanSubmit} className="space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Package Name *</label>
                    <input
                      type="text"
                      required
                      value={editingPlan.name ?? ''}
                      onChange={(e) => setEditingPlan({ ...editingPlan, name: e.target.value })}
                      placeholder="e.g. Starter Store, Pro Vendor"
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Plan Identifier (Key)</label>
                    <input
                      type="text"
                      value={editingPlan.id ?? ''}
                      onChange={(e) =>
                        setEditingPlan({
                          ...editingPlan,
                          id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
                        })
                      }
                      placeholder="Auto-generated from name if blank (e.g. starter)"
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-[#0a9f35]"
                    />
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      Unique key in Firestore; renaming safely updates existing stores on this plan
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Price (KSh) *</label>
                    <input
                      type="number"
                      required
                      min={0}
                      step="any"
                      value={planPriceInput}
                      onChange={(e) => setPlanPriceInput(e.target.value)}
                      placeholder="0 for Free"
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold text-emerald-700 focus:outline-none focus:border-[#0a9f35]"
                    />
                    <p className="text-[10px] text-gray-500 mt-1">
                      {(Number(planPriceInput) || 0) <= 0 ? 'Free tier: 50% commission' : 'Paid tier: 100% commission'}
                    </p>
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Billing Period *</label>
                    <input
                      type="text"
                      required
                      value={editingPlan.period ?? ''}
                      onChange={(e) => setEditingPlan({ ...editingPlan, period: e.target.value })}
                      placeholder="e.g. per month, per week"
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-medium focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Duration (Days) *</label>
                    <input
                      type="number"
                      required
                      min={1}
                      max={3650}
                      value={planDurationInput}
                      onChange={(e) => setPlanDurationInput(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                    />
                    <div className="flex flex-wrap gap-1 mt-1">
                      {[7, 14, 30, 90, 365].map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setPlanDurationInput(String(d))}
                          className="px-1.5 py-0.5 rounded bg-gray-100 hover:bg-gray-200 text-[10px] font-bold text-gray-700 cursor-pointer"
                        >
                          {d}d
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Display Order</label>
                    <input
                      type="number"
                      step={1}
                      value={planOrderInput}
                      onChange={(e) => setPlanOrderInput(e.target.value)}
                      placeholder="0, 1, 2..."
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                    />
                    <p className="text-[10px] text-gray-400 mt-1">Lower shows first</p>
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    Features List (One feature per line)
                  </label>
                  <textarea
                    rows={4}
                    value={featuresInput}
                    onChange={(e) => setFeaturesInput(e.target.value)}
                    placeholder="Custom Store URL&#10;Unlimited custom products&#10;Central M-Pesa processing&#10;Store Sales Ledger"
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-normal focus:outline-none focus:border-[#0a9f35] leading-relaxed"
                  />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    Write each feature on a separate line. They will be displayed as checkmarked bullets.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-4 p-3 bg-gray-50 rounded-xl border border-gray-200">
                  <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-gray-800">
                    <input
                      type="checkbox"
                      checked={editingPlan.popular || false}
                      onChange={(e) => setEditingPlan({ ...editingPlan, popular: e.target.checked })}
                      className="w-4 h-4 text-[#0a9f35] rounded focus:ring-0 cursor-pointer"
                    />
                    <span>Highlight as &quot;Most Popular&quot;</span>
                  </label>

                  <label className="flex items-center gap-2 cursor-pointer text-xs font-bold text-gray-800">
                    <input
                      type="checkbox"
                      checked={editingPlan.active !== false}
                      onChange={(e) => setEditingPlan({ ...editingPlan, active: e.target.checked })}
                      className="w-4 h-4 text-[#0a9f35] rounded focus:ring-0 cursor-pointer"
                    />
                    <span>Active &amp; Available for Store Owners</span>
                  </label>
                </div>

                <div className="flex gap-2 pt-2">
                  <button
                    type="button"
                    disabled={savingPlan}
                    onClick={() => {
                      setPlanModalOpen(false);
                      setEditingPlan(null);
                      setEditingPlanOriginalId(null);
                    }}
                    className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold cursor-pointer hover:bg-gray-50 transition-colors disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingPlan}
                    className="flex-1 py-2.5 rounded-xl bg-[#0a9f35] text-white font-black hover:bg-[#087e2a] cursor-pointer shadow-sm transition-colors disabled:opacity-60"
                  >
                    {savingPlan ? 'Saving Package...' : editingPlanOriginalId ? 'Save Package Changes' : 'Create Package'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* MODAL: MAIN STORE QR CODE & STORE INFORMATION DOCUMENT */}
        {mainStoreQrModalOpen && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div>
                  <h4 className="text-xl font-black text-gray-900 tracking-tight flex items-center gap-2">
                    <QrCode className="w-5 h-5 text-sky-600" />
                    <span>Main Store QR Code & Info Doc</span>
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Official Super Admin Main Store QR code & downloadable Store Information Document
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setMainStoreQrModalOpen(false)}
                  className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="bg-linear-to-b from-slate-50 to-emerald-50/40 border border-gray-200 rounded-2xl p-6 flex flex-col items-center text-center space-y-4">
                <div className="bg-white p-3.5 rounded-2xl border-2 border-emerald-500/30 shadow-md">
                  {generatingMainQr ? (
                    <div className="w-44 h-44 flex items-center justify-center text-gray-400 text-xs">
                      <RefreshCw className="w-6 h-6 animate-spin text-emerald-500" />
                    </div>
                  ) : mainStoreQrDataUrl ? (
                    <img
                      src={mainStoreQrDataUrl}
                      alt="Main Store QR Code"
                      className="w-44 h-44 rounded-xl object-contain"
                    />
                  ) : (
                    <div className="w-44 h-44 flex items-center justify-center text-red-500 text-xs">
                      Failed to load QR
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700 bg-emerald-100 border border-emerald-300 px-2.5 py-0.5 rounded-full inline-block">
                    MAIN-HUB-001
                  </span>
                  <h5 className="font-black text-base text-gray-900">
                    {siteSettings?.title || 'Bingwa Data Solutions (Main Store)'}
                  </h5>
                  <p className="text-xs text-gray-500 font-mono break-all max-w-sm">
                    {typeof window !== 'undefined' ? `${window.location.origin}/` : '/'}
                  </p>
                </div>

                <div className="text-[11px] text-gray-600 bg-white/80 border border-gray-200 rounded-xl px-3 py-2 max-w-sm">
                  Scanning this QR code immediately opens your Main Store marketplace so customers can browse and purchase bundles directly.
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {mainStoreQrDataUrl && (
                  <a
                    href={mainStoreQrDataUrl}
                    download="MAIN-HUB-001_QR_Code.png"
                    className="p-3 bg-sky-50 border border-sky-200 hover:border-sky-300 rounded-xl text-left hover:bg-sky-100/70 transition-colors cursor-pointer group flex items-center justify-between gap-2"
                  >
                    <div>
                      <span className="text-xs font-bold text-sky-900 block">QR Code (PNG)</span>
                      <span className="text-[10px] text-gray-500">Printable image</span>
                    </div>
                    <Download className="w-4 h-4 text-sky-600 group-hover:scale-110 transition-transform shrink-0" />
                  </a>
                )}

                <button
                  type="button"
                  onClick={handleDownloadMainStoreLicensePdf}
                  className="p-3 bg-teal-50 border border-teal-200 hover:border-teal-300 rounded-xl text-left hover:bg-teal-100/70 transition-colors cursor-pointer group flex items-center justify-between gap-2"
                >
                  <div>
                    <span className="text-xs font-bold text-teal-900 block">Store License</span>
                    <span className="text-[10px] text-gray-500">Customer license PDF</span>
                  </div>
                  <ShieldCheck className="w-4 h-4 text-teal-600 group-hover:scale-110 transition-transform shrink-0" />
                </button>

                <button
                  type="button"
                  onClick={handleDownloadMainStorePdf}
                  className="p-3 bg-emerald-50 border border-emerald-200 hover:border-emerald-300 rounded-xl text-left hover:bg-emerald-100/70 transition-colors cursor-pointer group flex items-center justify-between gap-2"
                >
                  <div>
                    <span className="text-xs font-bold text-emerald-900 block">Store Info Doc</span>
                    <span className="text-[10px] text-gray-500">Admin PDF record</span>
                  </div>
                  <FileText className="w-4 h-4 text-emerald-600 group-hover:scale-110 transition-transform shrink-0" />
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-gray-100">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(`${window.location.origin}/`);
                      onShowToast('Main Store link copied to clipboard!');
                    }}
                    className="px-3.5 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:bg-gray-50 cursor-pointer flex items-center gap-1.5"
                  >
                    <Copy className="w-3.5 h-3.5 text-gray-500" />
                    <span>Copy Main Store Link</span>
                  </button>
                  {onOpenLicenseCard && (
                    <button
                      type="button"
                      onClick={() => {
                        setMainStoreQrModalOpen(false);
                        onOpenLicenseCard('main');
                      }}
                      className="px-3.5 py-2 rounded-xl bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 text-xs font-bold cursor-pointer flex items-center gap-1.5"
                    >
                      <ShieldCheck className="w-3.5 h-3.5 text-teal-600" />
                      <span>View License Card</span>
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setMainStoreQrModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: CONFIRM CLEAR SALES */}
        {clearSalesConfirm && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <div className="p-2.5 rounded-xl bg-red-100 text-red-600">
                    <AlertTriangle className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="text-lg font-black text-gray-900">{clearSalesConfirm.title}</h4>
                    <p className="text-[11px] font-bold text-red-600 uppercase">Permanent Action</p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isClearingSales}
                  onClick={() => setClearSalesConfirm(null)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-full cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <p className="text-xs text-gray-600 leading-relaxed">{clearSalesConfirm.description}</p>

              <div className="bg-red-50 border border-red-200 rounded-2xl p-3.5 text-xs space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-red-700 font-medium">Transactions to Clear:</span>
                  <span className="font-black text-red-950">{clearSalesConfirm.orderCount} orders</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-red-700 font-medium">Recorded Sales to Reset:</span>
                  <span className="font-black text-red-950">
                    KSh {clearSalesConfirm.revenueAmount.toLocaleString()}
                  </span>
                </div>
              </div>

              <div className="flex gap-2.5 pt-2">
                <button
                  type="button"
                  disabled={isClearingSales}
                  onClick={() => setClearSalesConfirm(null)}
                  className="flex-1 py-2.5 rounded-xl border border-gray-200 font-bold text-xs text-gray-700 hover:bg-gray-50 cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isClearingSales}
                  onClick={handleConfirmClearSales}
                  className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black text-xs cursor-pointer shadow-sm disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  {isClearingSales ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>Clearing...</span>
                    </>
                  ) : (
                    <>
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Confirm Clear Sales</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: SUPER ADMIN PER-PRODUCT COMMISSION ASSIGNMENT FOR A STORE */}
        {commissionModalStore && (
          <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 flex flex-col overflow-hidden">
              <div className="flex items-start justify-between gap-3 pb-3 border-b border-gray-100">
                <div>
                  <h4 className="text-lg font-black text-gray-900">
                    Set Product Commissions — {commissionModalStore.name}
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    Only Super Admin sets product commissions. Store owners see these commissions in their dashboard and automatically earn based on their subscription tier.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setCommissionModalStore(null)}
                  className="p-1.5 text-gray-400 hover:text-black rounded-lg cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {(() => {
                const planObj = subscriptionPlans.find((p) => p.id === commissionModalStore.subscription?.plan);
                const fee = Number(planObj?.price ?? commissionModalStore.subscription?.monthlyFee ?? commissionModalStore.subscription?.price ?? 0);
                const isPaid = fee > 0;
                const sharePct = isPaid ? 100 : 50;
                const storeProducts = allBundles.filter((b) => doesOfferBelongToStore(b, commissionModalStore));

                return (
                  <>
                    <div className={`rounded-2xl px-4 py-3 text-xs border flex flex-wrap items-center justify-between gap-2 ${isPaid ? 'bg-emerald-50 border-emerald-200 text-emerald-950' : 'bg-amber-50 border-amber-200 text-amber-950'}`}>
                      <div>
                        <span className="font-black">
                          {planObj?.name || commissionModalStore.subscription?.planName || (isPaid ? 'Paid Plan' : 'Free Store Plan (KSh 0)')}
                        </span>
                        <span className="ml-2 text-[11px] opacity-80">
                          Subscription Fee: KSh {fee.toLocaleString()}
                        </span>
                      </div>
                      <span className="font-black px-2.5 py-1 rounded-lg bg-white border border-black/10">
                        Store Auto-Earns {sharePct}% per Sale
                      </span>
                    </div>

                    <div className="flex-1 overflow-y-auto divide-y divide-gray-100 border border-gray-200 rounded-2xl">
                      {storeProducts.length === 0 ? (
                        <div className="p-8 text-center text-xs text-gray-400">
                          This store has not added any products yet.
                        </div>
                      ) : (
                        storeProducts.map((item) => {
                          const draftVal = Number(commissionDraftMap[item.id] ?? item.commission ?? 0);
                          const ownerShare = Math.round(Math.max(0, draftVal) * (sharePct / 100) * 100) / 100;
                          return (
                            <div key={item.id} className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                              <div className="min-w-0 flex-1">
                                <div className="font-extrabold text-gray-900">{item.name}</div>
                                <div className="text-[11px] text-gray-500 mt-0.5 tabular-nums">
                                  Price: KSh {item.price.toLocaleString()} • {item.networkName} • {item.validity}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <div className="text-right mr-1">
                                  <div className="text-[10px] text-gray-500">Store earns ({sharePct}%)</div>
                                  <div className="font-black text-[#0a9f35] tabular-nums">KSh {ownerShare.toLocaleString()}</div>
                                </div>
                                <div className="relative w-28">
                                  <span className="absolute left-2.5 top-2 text-[10px] font-bold text-gray-400">KSh</span>
                                  <input
                                    type="number"
                                    min={0}
                                    step="any"
                                    value={commissionDraftMap[item.id] ?? String(item.commission ?? 0)}
                                    onChange={(e) =>
                                      setCommissionDraftMap((prev) => ({ ...prev, [item.id]: e.target.value }))
                                    }
                                    className="w-full pl-9 pr-2 py-1.5 rounded-xl border border-gray-300 font-black text-gray-900 tabular-nums"
                                  />
                                </div>
                                <button
                                  type="button"
                                  disabled={savingOfferCommissionId === item.id}
                                  onClick={() => handleSaveOfferCommission(item.id)}
                                  className="px-3 py-1.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                                >
                                  {savingOfferCommissionId === item.id ? 'Saving...' : 'Save'}
                                </button>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </>
                );
              })()}

              <div className="flex justify-end pt-2 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => setCommissionModalStore(null)}
                  className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-black text-white font-bold text-xs cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
