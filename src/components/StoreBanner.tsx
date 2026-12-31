import React, { useState, useEffect } from 'react';
import { useData } from '../context/DataContext';
import { useAuth } from '../context/AuthContext';
import { sanitizeSafeCatalogOrImageUrl } from '../lib/securityUtils';
import {
  Store as StoreIcon,
  Phone,
  Mail,
  CreditCard,
  Copy,
  Plus,
  Package,
  X,
  TrendingUp,
  Receipt,
  Trash2,
  AlertTriangle,
  RotateCcw,
  Sparkles,
  ShoppingBag,
  Settings,
  CheckCircle2,
  FileText,
  FileDown,
  MessageCircle,
  Users,
  Upload,
  Download,
  Palette,
  FileCheck2,
  ExternalLink,
  Clock,
  ShieldCheck,
  UserCheck,
  UserPlus,
  Edit2,
  Check,
  QrCode,
  Wallet,
  RefreshCw,
  ArrowUpRight,
  ArrowDownCircle,
  Percent,
  History,
  Search,
} from 'lucide-react';
import {
  Bundle,
  BundleCategory,
  NetworkKey,
  OfferCategory,
  OFFER_CATEGORIES,
  ManualPaymentType,
  StoreThemeId,
  StoreStaffMember,
  StoreStaffRole,
  StoreStaffPermissions,
  AvailabilityType,
  StoreWallet,
  WalletTransaction,
} from '../types';
import { getStoreTheme, STORE_THEME_LIST } from '../lib/storeThemes';
import { doesOfferBelongToStore } from '../lib/storeOfferScope';
import {
  generatePaymentReceiptPdf,
  generateStoreDetailsPdf,
  generatePaymentReceiptPdfWithQr,
  generateStoreDetailsPdfWithQr,
  generateStoreLicensePdfWithQr,
  generateAccountDetailsPdfWithQr,
  getStoreLicenseData,
  generateQrCodeDataUrl,
  PaymentReceiptData,
  StoreDetailsData,
} from '../lib/pdfGenerator';
import { maskPhoneNumber } from '../lib/maskUtils';
import {
  apiGetOrder,
  getBackendAuthHeaders,
  apiGetMyWallet,
  apiRequestWalletWithdrawal,
  apiSendStoreDocumentsEmail,
  apiResendAccountDetailsEmail,
  apiSendDailySalesReport,
  resolveApiUrl,
} from '../lib/backendApi';
import {
  trackPendingStkCheckout,
  resolvePendingStkCheckout,
  apiReconcilePayment,
} from '../lib/pendingReconciliation';

interface StoreBannerProps {
  onShowToast: (msg: string) => void;
  onOpenLicenseCard?: (target: string) => void;
  onOpenAccountSettings?: () => void;
  onOpenCredentialsSettings?: () => void;
}

const DEFAULT_STAFF_PERMISSIONS: Record<StoreStaffRole, StoreStaffPermissions> = {
  store_admin: {
    manage_bundles: true,
    manage_orders: true,
    view_transactions: true,
    manage_catalog: true,
    edit_store_settings: true,
    manage_roles_permissions: true,
  },
  operation_manager: {
    manage_bundles: true,
    manage_orders: true,
    view_transactions: true,
    manage_catalog: true,
    edit_store_settings: true,
    manage_roles_permissions: false,
  },
  agent: {
    manage_bundles: true,
    manage_orders: true,
    view_transactions: false,
    manage_catalog: false,
    edit_store_settings: false,
    manage_roles_permissions: false,
  },
  support: {
    manage_bundles: false,
    manage_orders: true,
    view_transactions: false,
    manage_catalog: false,
    edit_store_settings: false,
    manage_roles_permissions: false,
  },
};

export const StoreBanner: React.FC<StoreBannerProps> = ({
  onShowToast,
  onOpenLicenseCard,
  onOpenAccountSettings,
  onOpenCredentialsSettings,
}) => {
  const {
    currentStore,
    setActiveStoreSlug,
    bundles,
    saveBundle,
    deleteBundle,
    orders,
    getStoreTodaySales,
    getStoreTotalSales,
    activateStoreSubscription,
    updateStore,
    subscriptionPlans,
    createOrder,
    updateOrderStatus,
    promoteOrderId,
    requestContactChangeOtp,
    verifyContactChangeOtp,
  } = useData();
  const { user, userProfile, isAdmin } = useAuth();

  const [addProductOpen, setAddProductOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Partial<Bundle> | null>(null);
  const [ordersModalOpen, setOrdersModalOpen] = useState(false);
  const [manageStoreOpen, setManageStoreOpen] = useState(false);
  const [storeSettingsOpen, setStoreSettingsOpen] = useState(false);
  const [teamModalOpen, setTeamModalOpen] = useState(false);
  const [addStaffModalOpen, setAddStaffModalOpen] = useState(false);

  // Store Staff Editing State
  const [editingStaff, setEditingStaff] = useState<StoreStaffMember | null>(null);
  const [staffName, setStaffName] = useState('');
  const [staffEmail, setStaffEmail] = useState('');
  const [staffPhone, setStaffPhone] = useState('');
  const [staffRole, setStaffRole] = useState<StoreStaffRole>('agent');
  const [staffPermissions, setStaffPermissions] = useState<StoreStaffPermissions>(DEFAULT_STAFF_PERMISSIONS.agent);
  const [savingStaff, setSavingStaff] = useState(false);

  // Store Settings Editing State
  const [editStoreName, setEditStoreName] = useState('');
  const [editContactPhone, setEditContactPhone] = useState('');
  const [editContactEmail, setEditContactEmail] = useState('');
  const [editPaymentType, setEditPaymentType] = useState<ManualPaymentType>('paybill');
  const [editPaybill, setEditPaybill] = useState('');
  const [editAccount, setEditAccount] = useState('');
  const [editTill, setEditTill] = useState('');
  const [editCatalogUrl, setEditCatalogUrl] = useState<string | null>(null);
  const [editCatalogFileName, setEditCatalogFileName] = useState<string | null>(null);
  const [editCatalogFileType, setEditCatalogFileType] = useState<string | null>(null);
  const [editWhatsappNumber, setEditWhatsappNumber] = useState('');
  const [editWhatsappGroupLink, setEditWhatsappGroupLink] = useState('');
  const [editTheme, setEditTheme] = useState<StoreThemeId>('white');
  const [editStoreLogoUrl, setEditStoreLogoUrl] = useState<string | null>(null);
  const [uploadingStoreLogo, setUploadingStoreLogo] = useState(false);
  const [uploadingCatalog, setUploadingCatalog] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [storeNameOtpStep, setStoreNameOtpStep] = useState<'input' | 'otp'>('input');
  const [pendingRenameValue, setPendingRenameValue] = useState('');
  const [storeNameOtpCode, setStoreNameOtpCode] = useState('');
  const [storeNameOtpEmail, setStoreNameOtpEmail] = useState('');
  const [sendingStoreNameOtp, setSendingStoreNameOtp] = useState(false);
  const [verifyingStoreNameOtp, setVerifyingStoreNameOtp] = useState(false);
  const [storeNameOtpError, setStoreNameOtpError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Renewal State (with real M-Pesa STK Push for paid plans)
  const [renewing, setRenewing] = useState(false);
  const [renewModalOpen, setRenewModalOpen] = useState(false);
  const [renewPlanId, setRenewPlanId] = useState<string>('');
  const [renewPhone, setRenewPhone] = useState('');
  const [renewStatus, setRenewStatus] = useState<'input' | 'waiting'>('input');
  const [renewTimer, setRenewTimer] = useState(180);
  const [renewOrderId, setRenewOrderId] = useState<string | null>(null);
  const [renewCheckoutId, setRenewCheckoutId] = useState('');
  const [renewLiveGateway, setRenewLiveGateway] = useState(false);
  const [renewNotice, setRenewNotice] = useState<string | null>(null);
  const [paybillDisplayNumber, setPaybillDisplayNumber] = useState('1446558');
  const [renewOffline, setRenewOffline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );
  const [renewCheckingSafaricom, setRenewCheckingSafaricom] = useState(false);

  // Store QR Code Modal State
  const [qrModalOpen, setQrModalOpen] = useState(false);
  const [qrModalTab, setQrModalTab] = useState<'store' | 'license'>('store');
  const [storeQrDataUrl, setStoreQrDataUrl] = useState<string | null>(null);
  const [licenseQrDataUrl, setLicenseQrDataUrl] = useState<string | null>(null);
  const [generatingStoreQr, setGeneratingStoreQr] = useState(false);
  const [downloadingLicense, setDownloadingLicense] = useState(false);

  // Store Owner Commission Wallet & Withdrawal State (min KSh 10)
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [walletView, setWalletView] = useState<'overview' | 'withdraw' | 'commissions' | 'history'>('overview');
  const [walletHistoryFilter, setWalletHistoryFilter] = useState<'all' | 'commission_credit' | 'withdrawal_request'>('all');
  const [walletCommissionSearch, setWalletCommissionSearch] = useState('');
  const [myWallet, setMyWallet] = useState<StoreWallet | null>(null);
  const [walletTxs, setWalletTxs] = useState<WalletTransaction[]>([]);
  const [loadingWallet, setLoadingWallet] = useState(false);
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawPhone, setWithdrawPhone] = useState('');
  const [withdrawNote, setWithdrawNote] = useState('');
  const [submittingWithdraw, setSubmittingWithdraw] = useState(false);
  const [withdrawNotice, setWithdrawNotice] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const [resendingAccountAndStoreDocs, setResendingAccountAndStoreDocs] = useState(false);
  const [sendingDailySalesEmail, setSendingDailySalesEmail] = useState(false);

  const loadMyWallet = async () => {
    if (!user) return;
    setLoadingWallet(true);
    setWithdrawNotice(null);
    try {
      const data = await apiGetMyWallet();
      setMyWallet(data.wallet);
      setWalletTxs(Array.isArray(data.transactions) ? data.transactions : []);
      if (!withdrawPhone) {
        const defaultNum = data.wallet?.phone || currentStore?.contactPhone || userProfile?.phone || '';
        if (defaultNum) setWithdrawPhone(defaultNum);
      }
    } catch (err: any) {
      setWithdrawNotice({
        type: 'error',
        text: err?.message || 'Unable to load store wallet right now.',
      });
    } finally {
      setLoadingWallet(false);
    }
  };

  useEffect(() => {
    setStoreQrDataUrl(null);
    setLicenseQrDataUrl(null);
  }, [currentStore?.id]);

  useEffect(() => {
    if (!user || !currentStore) return;
    const lowerEmail = (userProfile?.email || user?.email || '').trim().toLowerCase();
    const ownsStore =
      user.uid === currentStore.ownerUid ||
      (lowerEmail && lowerEmail === currentStore.ownerEmail?.toLowerCase());
    if (ownsStore) {
      loadMyWallet();
    }
  }, [user?.uid, currentStore?.id]);

  useEffect(() => {
    let active = true;
    fetch(resolveApiUrl('/api/v1/mpesa/config'))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data?.config?.paybillNumber) return;
        setPaybillDisplayNumber(String(data.config.paybillNumber));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Real-time STK polling for Store Subscription Renewal
  useEffect(() => {
    if (!renewModalOpen || renewStatus !== 'waiting' || !renewOrderId || !currentStore) return;

    let isMounted = true;
    let pollCount = 0;
    let settled = false;

    const targetPlanId = renewPlanId || currentStore.subscription?.plan;
    const matchedPlan = subscriptionPlans.find((p) => p.id === targetPlanId);
    const planFee = Number(matchedPlan?.price ?? currentStore.subscription?.monthlyFee ?? currentStore.subscription?.price ?? 0);
    const planDays = Number(matchedPlan?.durationDays ?? currentStore.subscription?.durationDays ?? 30);
    const planName = matchedPlan?.name || currentStore.subscription?.planName || 'Store Plan';

    setRenewOffline(typeof navigator !== 'undefined' ? navigator.onLine === false : false);

    const timerInterval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      setRenewTimer((prev) => {
        if (prev <= 1) {
          clearInterval(timerInterval);
          if (!settled && isMounted) {
            apiReconcilePayment({
              orderId: renewOrderId,
              checkoutRequestId: renewCheckoutId || undefined,
              mode: 'paybill',
              markDefinitiveFailure: true,
            })
              .then(async (rec) => {
                if (!isMounted || settled) return;
                if (rec.normalizedStatus === 'completed' && rec.callbackConfirmed && rec.mpesaRef) {
                  await finalizeRenewal(rec.mpesaRef, rec.orderId);
                  return;
                }
                settled = true;
                resolvePendingStkCheckout(renewOrderId, renewCheckoutId);
                updateOrderStatus(renewOrderId, 'cancelled', undefined, rec.failureMessage || 'Store renewal STK timed out after 3 minutes').catch(() => {});
                onShowToast(rec.failureMessage || 'Renewal STK push timed out after 3 minutes. Please retry.');
                setRenewStatus('input');
                setRenewOrderId(null);
              })
              .catch(() => {
                if (!isMounted || settled) return;
                settled = true;
                onShowToast('Could not reach Safaricom before timeout. Verify from orders once online.');
                setRenewStatus('input');
                setRenewOrderId(null);
              });
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    const finalizeRenewal = async (confirmedReceipt: string, resolvedOrderId?: string) => {
      if (settled) return;
      settled = true;
      resolvePendingStkCheckout(renewOrderId, renewCheckoutId);
      if (renewOrderId && (resolvedOrderId || confirmedReceipt)) {
        promoteOrderId(renewOrderId, resolvedOrderId || confirmedReceipt, {
          mpesaRef: confirmedReceipt,
          status: 'completed',
          callbackConfirmed: true,
        });
      }
      try {
        const nowIso = new Date().toISOString();
        const expiresIso = new Date(Date.now() + planDays * 24 * 60 * 60 * 1000).toISOString();
        await activateStoreSubscription(currentStore.id, {
          plan: (matchedPlan?.id || currentStore.subscription?.plan || 'starter') as any,
          planName,
          status: 'active',
          monthlyFee: planFee,
          price: planFee,
          durationDays: planDays,
          paidAt: nowIso,
          expiresAt: expiresIso,
          mpesaReceipt: confirmedReceipt,
        });
        dispatchRenewalDocumentsEmail({
          planName,
          planFee,
          receiptNo: confirmedReceipt,
          paidAtIso: nowIso,
          expiresAtIso: expiresIso,
          payerPhone: renewPhone || currentStore.contactPhone || '',
        }).catch(() => {});
        if (isMounted) {
          onShowToast(`Subscription renewed (${confirmedReceipt})! ${currentStore.name} is active & updated documents emailed.`);
          setRenewModalOpen(false);
          setRenewStatus('input');
          setRenewOrderId(null);
        }
      } catch (err: any) {
        if (isMounted) {
          onShowToast('Renewal activation error: ' + err.message);
          setRenewStatus('input');
        }
      }
    };

    const pollRenewalStatus = async () => {
      if (settled) return;
      pollCount += 1;
      try {
        const orderSnap = await apiGetOrder<{
          status?: string;
          mpesaRef?: string;
          failureMessage?: string;
          callbackConfirmed?: boolean;
        }>(renewOrderId, renewCheckoutId || undefined).catch(() => null);
        if (orderSnap?.exists && orderSnap.order && isMounted && !settled) {
          const st = orderSnap.order.status;
          if (st === 'completed' && orderSnap.order.mpesaRef) {
            await finalizeRenewal(orderSnap.order.mpesaRef, orderSnap.order.id);
            return;
          } else if (st === 'insufficient_funds') {
            settled = true;
            const insMsg = `‼️ Insufficient funds on ${maskPhoneNumber(renewPhone)} please top up to continue`;
            setRenewNotice(insMsg);
            onShowToast(insMsg);
            setRenewStatus('input');
            setRenewOrderId(null);
            return;
          } else if (st === 'cancelled' || st === 'failed') {
            settled = true;
            const cancelMsg = orderSnap.order.failureMessage || `❌ Renewal payment has been cancelled on ${maskPhoneNumber(renewPhone)}.`;
            setRenewNotice(cancelMsg);
            onShowToast(cancelMsg);
            setRenewStatus('input');
            setRenewOrderId(null);
            return;
          }
        }

        const authHdrs = await getBackendAuthHeaders();
        const statusUrl = renewCheckoutId
          ? `/api/v1/payments/status/${renewOrderId}?checkoutRequestId=${encodeURIComponent(renewCheckoutId)}`
          : `/api/v1/payments/status/${renewOrderId}`;
        const res = await fetch(statusUrl, { headers: authHdrs });
        if (res.ok && isMounted && !settled) {
          const data = await res.json().catch(() => ({}));
          if (data.status === 'completed' && data.callbackConfirmed && data.mpesaRef) {
            await finalizeRenewal(data.mpesaRef, data.orderId);
            return;
          } else if (data.status === 'insufficient_funds') {
            settled = true;
            const insMsg = `‼️ Insufficient funds on ${maskPhoneNumber(renewPhone)} please top up to continue`;
            await updateOrderStatus(renewOrderId, 'insufficient_funds', undefined, insMsg).catch(() => {});
            setRenewNotice(insMsg);
            onShowToast(insMsg);
            setRenewStatus('input');
            setRenewOrderId(null);
            return;
          } else if (data.status === 'cancelled' || data.status === 'failed') {
            settled = true;
            const isCancel = data.status === 'cancelled';
            const failMsg =
              data.failureMessage ||
              (isCancel ? `❌ Renewal payment has been cancelled on ${maskPhoneNumber(renewPhone)}.` : `Renewal payment could not be completed on ${maskPhoneNumber(renewPhone)}.`);
            if (isCancel) {
              await updateOrderStatus(renewOrderId, 'cancelled', undefined, failMsg).catch(() => {});
            }
            setRenewNotice(failMsg);
            onShowToast(failMsg);
            setRenewStatus('input');
            setRenewOrderId(null);
            return;
          }
        }

        if (renewLiveGateway && renewCheckoutId && pollCount >= 12 && pollCount % 6 === 0) {
          const qRes = await fetch(
            `/api/v1/payments/query-stk/${encodeURIComponent(renewCheckoutId)}?mode=paybill&orderId=${encodeURIComponent(renewOrderId)}`,
            { headers: authHdrs }
          );
          if (qRes.ok && isMounted && !settled) {
            const qData = await qRes.json().catch(() => ({}));
            if (qData.liveQuery) {
              if (qData.normalizedStatus === 'completed' && qData.callbackConfirmed && qData.mpesaRef) {
                await finalizeRenewal(qData.mpesaRef, qData.orderId);
              } else if (qData.normalizedStatus === 'insufficient_funds') {
                settled = true;
                const insMsg = `‼️ Insufficient funds on ${maskPhoneNumber(renewPhone)} please top up to continue`;
                await updateOrderStatus(renewOrderId, 'insufficient_funds', undefined, qData.failureMessage).catch(() => {});
                setRenewNotice(insMsg);
                onShowToast(insMsg);
                setRenewStatus('input');
                setRenewOrderId(null);
              } else if (qData.normalizedStatus === 'cancelled' || qData.normalizedStatus === 'failed') {
                settled = true;
                const failMsg =
                  qData.failureMessage ||
                  (qData.normalizedStatus === 'failed'
                    ? 'Renewal payment failed or expired.'
                    : `❌ Renewal payment has been cancelled on ${maskPhoneNumber(renewPhone)}.`);
                await updateOrderStatus(
                  renewOrderId,
                  qData.normalizedStatus === 'failed' ? 'failed' : 'cancelled',
                  undefined,
                  failMsg
                ).catch(() => {});
                setRenewNotice(failMsg);
                onShowToast(failMsg);
                setRenewStatus('input');
                setRenewOrderId(null);
              }
            }
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    };

    const handleRenewOnline = () => {
      if (!isMounted || settled) return;
      setRenewOffline(false);
      apiReconcilePayment({
        orderId: renewOrderId,
        checkoutRequestId: renewCheckoutId || undefined,
        mode: 'paybill',
      })
        .then(async (rec) => {
          if (!isMounted || settled) return;
          if (rec.normalizedStatus === 'completed' && rec.callbackConfirmed && rec.mpesaRef) {
            await finalizeRenewal(rec.mpesaRef, rec.orderId);
          } else {
            pollRenewalStatus();
          }
        })
        .catch(() => {
          pollRenewalStatus();
        });
    };
    const handleRenewOffline = () => {
      if (isMounted) setRenewOffline(true);
    };

    window.addEventListener('online', handleRenewOnline);
    window.addEventListener('offline', handleRenewOffline);

    pollRenewalStatus();
    const pollInterval = setInterval(pollRenewalStatus, 2000);

    return () => {
      isMounted = false;
      clearInterval(timerInterval);
      clearInterval(pollInterval);
      window.removeEventListener('online', handleRenewOnline);
      window.removeEventListener('offline', handleRenewOffline);
    };
  }, [renewModalOpen, renewStatus, renewOrderId, renewLiveGateway, renewCheckoutId, renewPlanId, currentStore?.id]);

  if (!currentStore) return null;

  const storeTheme = getStoreTheme(currentStore.theme);
  const isWhite = storeTheme.id === 'white';

  const handleOpenStoreQrModal = async (tab: 'store' | 'license' = 'store') => {
    setQrModalTab(tab);
    setQrModalOpen(true);
    if ((!storeQrDataUrl || !licenseQrDataUrl) && currentStore) {
      setGeneratingStoreQr(true);
      try {
        const directUrl = `${window.location.origin}/?store=${currentStore.slug}`;
        const licenseVerifyUrl = `${window.location.origin}/?license=${encodeURIComponent(currentStore.slug)}`;
        const [storeUrlQr, licUrlQr] = await Promise.all([
          storeQrDataUrl ? Promise.resolve(storeQrDataUrl) : generateQrCodeDataUrl(directUrl),
          licenseQrDataUrl ? Promise.resolve(licenseQrDataUrl) : generateQrCodeDataUrl(licenseVerifyUrl),
        ]);
        setStoreQrDataUrl(storeUrlQr);
        setLicenseQrDataUrl(licUrlQr);
      } catch (e) {
        console.error('Failed to generate store QR:', e);
      } finally {
        setGeneratingStoreQr(false);
      }
    }
  };

  const handleDownloadPaymentReceipt = async () => {
    if (!currentStore) return;
    const storeNum = currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase());
    const paidDate = currentStore.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
    const expDate = currentStore.subscription?.expiresAt
      ? new Date(currentStore.subscription.expiresAt).toLocaleDateString('en-KE')
      : 'Active (30 Days)';

    const matchedPlan = subscriptionPlans.find((p) => p.id === currentStore.subscription?.plan);
    const planFee = Number(matchedPlan?.price ?? currentStore.subscription?.monthlyFee ?? currentStore.subscription?.price ?? 0);

    const storeUrl = typeof window !== 'undefined' ? `${window.location.origin}/?store=${currentStore.slug}` : `/?store=${currentStore.slug}`;
    let qrUrl = storeQrDataUrl;
    if (!qrUrl) {
      try {
        qrUrl = await generateQrCodeDataUrl(storeUrl);
        setStoreQrDataUrl(qrUrl);
      } catch (_) {}
    }

    const receiptData: PaymentReceiptData = {
      receiptNo: currentStore.subscription?.mpesaReceipt || currentStore.subscription?.mpesaRef || `SUB-${currentStore.id.slice(0, 7).toUpperCase()}`,
      storeName: currentStore.name,
      storeNumber: storeNum,
      ownerName: currentStore.ownerEmail?.split('@')[0] || currentStore.name,
      ownerEmail: currentStore.ownerEmail || currentStore.contactEmail,
      payerPhone: currentStore.contactPhone || '0700000000',
      planName: matchedPlan?.name || currentStore.subscription?.planName || currentStore.subscription?.plan || 'Starter Store',
      amount: planFee,
      paidAt: paidDate,
      expiresAt: expDate,
      storeUrl,
      qrCodeDataUrl: qrUrl || undefined,
    };

    const pdf = await generatePaymentReceiptPdfWithQr(receiptData);
    pdf.save(`${storeNum}_Payment_Receipt.pdf`);
    onShowToast('Payment receipt PDF downloaded!');
  };

  const handleDownloadStoreDetails = async () => {
    if (!currentStore) return;
    const storeNum = currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase());
    const paidDate = currentStore.subscription?.paidAt || new Date().toLocaleDateString('en-KE');
    const expDate = currentStore.subscription?.expiresAt
      ? new Date(currentStore.subscription.expiresAt).toLocaleDateString('en-KE')
      : 'Active (30 Days)';

    const storeUrl = typeof window !== 'undefined' ? `${window.location.origin}/?store=${currentStore.slug}` : `/?store=${currentStore.slug}`;
    let qrUrl = storeQrDataUrl;
    if (!qrUrl) {
      try {
        qrUrl = await generateQrCodeDataUrl(storeUrl);
        setStoreQrDataUrl(qrUrl);
      } catch (_) {}
    }

    const certData: StoreDetailsData = {
      storeNumber: storeNum,
      storeName: currentStore.name,
      ownerName: currentStore.ownerEmail?.split('@')[0] || currentStore.name,
      storeUrl,
      storeEmail: currentStore.ownerEmail || currentStore.contactEmail,
      contactPhone: currentStore.contactPhone || '',
      contactEmail: currentStore.contactEmail || currentStore.ownerEmail,
      activationDate: paidDate,
      expiryDate: expDate,
      planName: currentStore.subscription?.planName || currentStore.subscription?.plan || 'Starter Store',
      qrCodeDataUrl: qrUrl || undefined,
    };

    const pdf = await generateStoreDetailsPdfWithQr(certData);
    pdf.save(`${storeNum}_Store_Details.pdf`);
    onShowToast('Store details certificate PDF downloaded!');
  };

  const handleDownloadStoreLicense = async () => {
    if (!currentStore) return;
    setDownloadingLicense(true);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://vidziko.co.ke';
      const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(currentStore.slug)}`;
      let licQr = licenseQrDataUrl;
      if (!licQr) {
        try {
          licQr = await generateQrCodeDataUrl(licenseVerifyUrl);
          setLicenseQrDataUrl(licQr);
        } catch (_) {}
      }

      const licenseData = getStoreLicenseData(currentStore, origin, licQr || undefined);
      const pdf = await generateStoreLicensePdfWithQr(licenseData);
      pdf.save(`${licenseData.licenseNumber}_Store_License.pdf`);
      onShowToast('Official Store License PDF downloaded!');
    } catch (err: any) {
      onShowToast('Failed to download store license: ' + (err?.message || 'Error'));
    } finally {
      setDownloadingLicense(false);
    }
  };

  const dispatchRenewalDocumentsEmail = async (opts: {
    planName: string;
    planFee: number;
    receiptNo: string;
    paidAtIso: string;
    expiresAtIso: string;
    payerPhone?: string;
  }) => {
    if (!currentStore) return;
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://bingwadatasolutions.com';
      const storeNum = currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase());
      const directStoreUrl = `${origin}/?store=${currentStore.slug}`;
      const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(currentStore.slug)}`;
      const paidDisplay = new Date(opts.paidAtIso).toLocaleDateString('en-KE');
      const expDisplay = new Date(opts.expiresAtIso).toLocaleDateString('en-KE');

      const qrImg = storeQrDataUrl || (await generateQrCodeDataUrl(directStoreUrl).catch(() => ''));
      const licQr = licenseQrDataUrl || (await generateQrCodeDataUrl(licenseVerifyUrl).catch(() => qrImg));

      const [detailsPdf, receiptPdf] = await Promise.all([
        generateStoreDetailsPdfWithQr({
          storeNumber: storeNum,
          storeName: currentStore.name,
          ownerName: currentStore.ownerEmail?.split('@')[0] || currentStore.name,
          storeUrl: directStoreUrl,
          storeEmail: currentStore.ownerEmail || currentStore.contactEmail,
          contactPhone: currentStore.contactPhone || '',
          contactEmail: currentStore.contactEmail || currentStore.ownerEmail,
          activationDate: paidDisplay,
          expiryDate: expDisplay,
          planName: opts.planName,
          qrCodeDataUrl: qrImg || undefined,
        }),
        generatePaymentReceiptPdfWithQr({
          receiptNo: opts.receiptNo,
          storeName: currentStore.name,
          storeNumber: storeNum,
          ownerName: currentStore.ownerEmail?.split('@')[0] || currentStore.name,
          ownerEmail: currentStore.ownerEmail || currentStore.contactEmail,
          payerPhone: opts.payerPhone || currentStore.contactPhone || '0700000000',
          planName: opts.planName,
          amount: opts.planFee,
          paidAt: paidDisplay,
          expiresAt: expDisplay,
          storeUrl: directStoreUrl,
          qrCodeDataUrl: qrImg || undefined,
        }),
      ]);

      const licenseData = getStoreLicenseData(
        {
          ...currentStore,
          subscription: {
            ...(currentStore.subscription || {}),
            planName: opts.planName,
            status: 'active',
            monthlyFee: opts.planFee,
            paidAt: opts.paidAtIso,
            expiresAt: opts.expiresAtIso,
            mpesaReceipt: opts.receiptNo,
          } as any,
        },
        origin,
        licQr || qrImg || undefined
      );
      const licensePdf = await generateStoreLicensePdfWithQr(licenseData);

      const attachments: Array<{ filename: string; dataUrl: string }> = [
        { filename: `${storeNum}_Store_Details.pdf`, dataUrl: detailsPdf.output('datauristring') },
        { filename: `${licenseData.licenseNumber}_Store_License.pdf`, dataUrl: licensePdf.output('datauristring') },
        { filename: `${storeNum}_Payment_Receipt.pdf`, dataUrl: receiptPdf.output('datauristring') },
      ];
      if (qrImg) {
        attachments.push({ filename: `${storeNum}_QR_Code.png`, dataUrl: qrImg });
      }

      await apiSendStoreDocumentsEmail(currentStore.id, {
        recipientEmail: currentStore.ownerEmail || currentStore.contactEmail || undefined,
        storeUrl: directStoreUrl,
        licenseUrl: licenseVerifyUrl,
        attachments,
      });
    } catch (err) {
      console.warn('Store renewal documents email notice:', err);
    }
  };

  const handleResendAllAccountAndStoreDocsEmail = async () => {
    if (!currentStore || resendingAccountAndStoreDocs) return;
    setResendingAccountAndStoreDocs(true);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://bingwadatasolutions.com';
      const storeNum = currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase());
      const directStoreUrl = `${origin}/?store=${currentStore.slug}`;
      const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(currentStore.slug)}`;
      const sub = currentStore.subscription || {};
      const actDate = sub.activatedAt ? new Date(sub.activatedAt).toLocaleDateString('en-KE') : new Date().toLocaleDateString('en-KE');
      const expDate = sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString('en-KE') : 'Active';

      const qrImg = storeQrDataUrl || (await generateQrCodeDataUrl(directStoreUrl).catch(() => ''));
      const licQr = licenseQrDataUrl || (await generateQrCodeDataUrl(licenseVerifyUrl).catch(() => qrImg));

      const [accountPdf, detailsPdf, receiptPdf] = await Promise.all([
        generateAccountDetailsPdfWithQr({
          uid: user?.uid || currentStore.ownerUid,
          fullName: userProfile?.displayName || currentStore.ownerEmail?.split('@')[0] || currentStore.name,
          email: userProfile?.email || currentStore.ownerEmail || currentStore.contactEmail || '',
          phone: userProfile?.phone || currentStore.contactPhone || undefined,
          role: userProfile?.role || 'store_owner',
          status: userProfile?.status || 'approved',
          walletBalance: Number(myWallet?.balance ?? 0),
          walletAvailable: Number(myWallet?.availableBalance ?? myWallet?.balance ?? 0),
          walletCredited: Number(myWallet?.totalCredited ?? 0),
          walletWithdrawn: Number(myWallet?.totalWithdrawn ?? 0),
          ownedStore: {
            storeNumber: storeNum,
            storeName: currentStore.name,
            storeUrl: directStoreUrl,
            planName: sub.planName || sub.plan || 'Store Plan',
            status: sub.status || (currentStore.active ? 'active' : 'pending'),
            expiresAt: expDate,
          },
          portalUrl: origin,
          qrCodeDataUrl: qrImg || undefined,
        }),
        generateStoreDetailsPdfWithQr({
          storeNumber: storeNum,
          storeName: currentStore.name,
          ownerName: currentStore.ownerEmail?.split('@')[0] || currentStore.name,
          storeUrl: directStoreUrl,
          storeEmail: currentStore.ownerEmail || currentStore.contactEmail,
          contactPhone: currentStore.contactPhone || '',
          contactEmail: currentStore.contactEmail || currentStore.ownerEmail,
          activationDate: actDate,
          expiryDate: expDate,
          planName: sub.planName || sub.plan || 'Store Plan',
          qrCodeDataUrl: qrImg || undefined,
        }),
        generatePaymentReceiptPdfWithQr({
          receiptNo: sub.mpesaReceipt || storeNum,
          storeName: currentStore.name,
          storeNumber: storeNum,
          ownerName: currentStore.ownerEmail?.split('@')[0] || currentStore.name,
          ownerEmail: currentStore.ownerEmail || currentStore.contactEmail,
          payerPhone: currentStore.contactPhone || '0700000000',
          planName: sub.planName || sub.plan || 'Store Plan',
          amount: Number(sub.monthlyFee ?? 0),
          paidAt: actDate,
          expiresAt: expDate,
          storeUrl: directStoreUrl,
          qrCodeDataUrl: qrImg || undefined,
        }),
      ]);

      const licenseData = getStoreLicenseData(currentStore, origin, licQr || qrImg || undefined);
      const licensePdf = await generateStoreLicensePdfWithQr(licenseData);

      const attachments: Array<{ filename: string; dataUrl: string }> = [
        { filename: `${storeNum}_Account_Details.pdf`, dataUrl: accountPdf.output('datauristring') },
        { filename: `${storeNum}_Store_Details.pdf`, dataUrl: detailsPdf.output('datauristring') },
        { filename: `${licenseData.licenseNumber}_Store_License.pdf`, dataUrl: licensePdf.output('datauristring') },
        { filename: `${storeNum}_Payment_Receipt.pdf`, dataUrl: receiptPdf.output('datauristring') },
      ];
      if (qrImg) {
        attachments.push({ filename: `${storeNum}_QR_Code.png`, dataUrl: qrImg });
      }

      const res = await apiResendAccountDetailsEmail({
        recipientEmail: currentStore.ownerEmail || currentStore.contactEmail || undefined,
        attachments,
      });
      onShowToast(res.message);
    } catch (err: any) {
      onShowToast(err?.message || 'Could not resend account & store PDFs to email.');
    } finally {
      setResendingAccountAndStoreDocs(false);
    }
  };

  const handleSendDailySalesEmailNow = async () => {
    if (sendingDailySalesEmail) return;
    setSendingDailySalesEmail(true);
    try {
      const res = await apiSendDailySalesReport();
      onShowToast(res.message);
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to send daily sales & commission report.');
    } finally {
      setSendingDailySalesEmail(false);
    }
  };

  const effectiveUserEmail = (userProfile?.email || user?.email)?.trim().toLowerCase();

  const isOwner = !!(
    user &&
    (user.uid === currentStore.ownerUid ||
      (effectiveUserEmail && effectiveUserEmail === currentStore.ownerEmail?.toLowerCase()) ||
      (effectiveUserEmail && effectiveUserEmail === currentStore.contactEmail?.toLowerCase()))
  );

  const storeStaff: StoreStaffMember[] = currentStore.staff || [];
  const currentStaffMember = user
    ? storeStaff.find(
        (s) =>
          (effectiveUserEmail && s.email?.toLowerCase() === effectiveUserEmail) ||
          s.id === user.uid
      )
    : null;
  const isStoreStaff = !!currentStaffMember;

  // Granular store-scoped permissions (Store owner is Store Administrator by default with all permissions)
  const isStoreAdmin = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.role === 'store_admin');
  const canManageBundles = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.permissions.manage_bundles);
  const canManageOrders = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.permissions.manage_orders);
  const canViewTransactions = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.permissions.view_transactions);
  const canManageCatalog = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.permissions.manage_catalog);
  const canEditStoreSettings = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.permissions.edit_store_settings);
  const canManageStaff = isOwner || isAdmin || (isStoreStaff && currentStaffMember?.permissions.manage_roles_permissions);
  const canManageAny = isOwner || isAdmin || isStoreStaff;

  // Check store subscription status
  const isExpired =
    currentStore.subscription?.status === 'expired' ||
    currentStore.subscription?.status === 'suspended' ||
    currentStore.active === false ||
    (currentStore.subscription?.expiresAt && new Date(currentStore.subscription.expiresAt).getTime() < Date.now());

  const matchedStoreSubPlan = subscriptionPlans.find((p) => p.id === currentStore.subscription?.plan);
  const currentPlanFee = Number(
    matchedStoreSubPlan?.price ?? currentStore.subscription?.monthlyFee ?? currentStore.subscription?.price ?? 0
  );
  const isPaidSubscriptionPlan = currentPlanFee > 0;
  const commissionSharePercent = isPaidSubscriptionPlan ? 100 : 50;
  const currentPlanName = matchedStoreSubPlan?.name || currentStore.subscription?.planName || (isPaidSubscriptionPlan ? 'Paid Plan' : 'Free Plan');

  const storeUrl = typeof window !== 'undefined'
    ? `${window.location.origin}/?store=${currentStore.slug}`
    : `/?store=${currentStore.slug}`;

  const todaySales = getStoreTodaySales(currentStore.id);
  const totalSales = getStoreTotalSales(currentStore.id);

  // Filter orders for this specific store
  const storeOrders = orders.filter((o) => o.storeId === currentStore.id);

  // Filter bundles owned strictly by this specific store
  const storeBundles = bundles.filter((b) => doesOfferBelongToStore(b, currentStore));

  // --- PRODUCT PACKAGE FORM HANDLERS (Identical to Main Store) ---
  const handleOpenAddProduct = () => {
    setEditingProduct({
      name: '',
      network: 'saf',
      networkName: 'Safaricom',
      category: 'data',
      offerCategory: 'bingwa',
      price: '' as any,
      validity: '30 days',
      tag: 'Bingwa offers',
      availabilityType: 'always',
      active: true,
    });
    setAddProductOpen(true);
  };

  const handleOpenEditProduct = (b: Bundle) => {
    setEditingProduct({ ...b });
    setAddProductOpen(true);
  };

  const handleSaveProductSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduct?.name?.trim() || !editingProduct?.price || Number(editingProduct.price) <= 0) {
      onShowToast('Please provide a valid package name and price in KSh.');
      return;
    }

    const selectedCatId = (editingProduct.offerCategory || 'bingwa') as OfferCategory;
    const matchedCat = OFFER_CATEGORIES.find((c) => c.id === selectedCatId) || OFFER_CATEGORIES[0];
    const selectedNetwork = (editingProduct.network || 'saf') as NetworkKey;
    const netName = selectedNetwork === 'saf' ? 'Safaricom' : selectedNetwork === 'air' ? 'Airtel' : 'Telkom';

    setSaving(true);
    try {
      const { commission: _strippedCommission, ...safeEditingProduct } = editingProduct;
      await saveBundle({
        ...safeEditingProduct,
        id: editingProduct.id,
        name: editingProduct.name.trim(),
        price: Number(editingProduct.price),
        network: selectedNetwork,
        networkName: netName,
        category: (editingProduct.category || 'data') as BundleCategory,
        offerCategory: selectedCatId,
        validity: editingProduct.validity?.trim() || '30 days',
        tag: editingProduct.tag || matchedCat.label,
        // Product availability schedule
        availabilityType: editingProduct.availabilityType || 'always',
        availableFrom: editingProduct.availabilityType === 'custom' ? (editingProduct.availableFrom || null) : null,
        availableUntil: editingProduct.availabilityType === 'custom' ? (editingProduct.availableUntil || null) : null,
        dailySchedule: editingProduct.availabilityType === 'daily_window',
        dailyUnavailableStart: editingProduct.availabilityType === 'daily_window' ? (editingProduct.dailyUnavailableStart || '11:00') : null,
        dailyUnavailableEnd: editingProduct.availabilityType === 'daily_window' ? (editingProduct.dailyUnavailableEnd || '15:00') : null,
        active: editingProduct.active ?? true,
        storeId: currentStore.id,
        storeSlug: currentStore.slug,
        storeOwnerUid: currentStore.ownerUid,
      });

      onShowToast(`Package "${editingProduct.name}" saved to ${currentStore.name}!`);
      setAddProductOpen(false);
      setEditingProduct(null);
    } catch (err: any) {
      console.error(err);
      onShowToast('Failed to save product: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  // --- STORE STAFF & DELEGATED PERMISSIONS HANDLERS ---
  const handleOpenAddStaff = () => {
    setEditingStaff(null);
    setStaffName('');
    setStaffEmail('');
    setStaffPhone('');
    setStaffRole('agent');
    setStaffPermissions(DEFAULT_STAFF_PERMISSIONS.agent);
    setAddStaffModalOpen(true);
  };

  const handleOpenEditStaff = (staff: StoreStaffMember) => {
    setEditingStaff(staff);
    setStaffName(staff.name || '');
    setStaffEmail(staff.email || '');
    setStaffPhone(staff.phone || '');
    setStaffRole(staff.role || 'agent');
    setStaffPermissions(staff.permissions || DEFAULT_STAFF_PERMISSIONS.agent);
    setAddStaffModalOpen(true);
  };

  const handleSaveStaffMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!staffName.trim() || !staffEmail.trim()) {
      onShowToast('Please provide staff name and valid email address.');
      return;
    }

    setSavingStaff(true);
    try {
      const currentStaffList = currentStore.staff || [];
      let updatedList: StoreStaffMember[];

      if (editingStaff) {
        updatedList = currentStaffList.map((s) =>
          s.id === editingStaff.id
            ? {
                ...s,
                name: staffName.trim(),
                email: staffEmail.trim().toLowerCase(),
                phone: staffPhone.trim(),
                role: staffRole,
                roleTitle:
                  staffRole === 'store_admin'
                    ? 'Store Administrator'
                    : staffRole === 'operation_manager'
                    ? 'Store Operation Manager'
                    : staffRole === 'agent'
                    ? 'Store Agent'
                    : 'Customer Support',
                permissions: staffPermissions,
              }
            : s
        );
      } else {
        const newMember: StoreStaffMember = {
          id: 'staff_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
          name: staffName.trim(),
          email: staffEmail.trim().toLowerCase(),
          phone: staffPhone.trim(),
          role: staffRole,
          roleTitle:
            staffRole === 'store_admin'
              ? 'Store Administrator'
              : staffRole === 'operation_manager'
              ? 'Store Operation Manager'
              : staffRole === 'agent'
              ? 'Store Agent'
              : 'Customer Support',
          permissions: staffPermissions,
          addedAt: new Date().toISOString(),
        };
        updatedList = [...currentStaffList, newMember];
      }

      await updateStore(currentStore.id, { staff: updatedList });
      onShowToast(`Team member "${staffName}" saved for ${currentStore.name}!`);
      setAddStaffModalOpen(false);
      setEditingStaff(null);
    } catch (err: any) {
      console.error(err);
      onShowToast('Failed to save staff member: ' + err.message);
    } finally {
      setSavingStaff(false);
    }
  };

  const handleDeleteStaffMember = async (staffId: string, memberName: string) => {
    if (confirm(`Remove "${memberName}" from ${currentStore.name}'s team? Their store access will be revoked immediately.`)) {
      try {
        const updatedList = (currentStore.staff || []).filter((s) => s.id !== staffId);
        await updateStore(currentStore.id, { staff: updatedList });
        onShowToast(`Removed "${memberName}" from store team.`);
      } catch (err: any) {
        onShowToast('Error removing staff member: ' + err.message);
      }
    }
  };

  const handleCopyText = (text: string, key: string, label: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    onShowToast(`${label} copied: ${text}`);
    setTimeout(() => setCopiedKey(null), 2500);
  };

  const openUpgradeOrRenewModal = (targetPlanId?: string) => {
    const defaultPlanId =
      targetPlanId ||
      currentStore.subscription?.plan ||
      subscriptionPlans.find((p) => Number(p.price) > 0)?.id ||
      'starter';
    setRenewPlanId(defaultPlanId);
    setRenewPhone(currentStore.contactPhone || '');
    setRenewNotice(null);
    setRenewStatus('input');
    setRenewOrderId(null);
    setRenewModalOpen(true);
  };

  const handleRenewSubscription = async () => {
    const matchedPlan = subscriptionPlans.find((p) => p.id === currentStore.subscription?.plan);
    const planFee = Number(matchedPlan?.price ?? currentStore.subscription?.monthlyFee ?? currentStore.subscription?.price ?? 0);
    const planDays = Number(matchedPlan?.durationDays ?? currentStore.subscription?.durationDays ?? 30);
    const planName = matchedPlan?.name || currentStore.subscription?.planName || 'Store Plan';

    if (planFee <= 0) {
      setRenewing(true);
      try {
        const nowIso = new Date().toISOString();
        const expiresIso = new Date(Date.now() + planDays * 24 * 60 * 60 * 1000).toISOString();
        const freeReceipt = `FREE-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
        await activateStoreSubscription(currentStore.id, {
          plan: (matchedPlan?.id || currentStore.subscription?.plan || 'free') as any,
          planName,
          status: 'active',
          monthlyFee: 0,
          price: 0,
          durationDays: planDays,
          paidAt: nowIso,
          expiresAt: expiresIso,
          mpesaReceipt: freeReceipt,
        });
        dispatchRenewalDocumentsEmail({
          planName,
          planFee: 0,
          receiptNo: freeReceipt,
          paidAtIso: nowIso,
          expiresAtIso: expiresIso,
        }).catch(() => {});
        onShowToast(`Free subscription renewed! ${currentStore.name} is active & updated documents emailed.`);
      } catch (err: any) {
        onShowToast('Renewal failed: ' + err.message);
      } finally {
        setRenewing(false);
      }
      return;
    }

    openUpgradeOrRenewModal(matchedPlan?.id || currentStore.subscription?.plan);
  };

  const handleDispatchRenewalStk = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetPlanId = renewPlanId || currentStore.subscription?.plan;
    const matchedPlan = subscriptionPlans.find((p) => p.id === targetPlanId);
    const planFee = Number(matchedPlan?.price ?? currentStore.subscription?.monthlyFee ?? currentStore.subscription?.price ?? 0);
    const planDays = Number(matchedPlan?.durationDays ?? currentStore.subscription?.durationDays ?? 30);
    const planName = matchedPlan?.name || currentStore.subscription?.planName || 'Store Plan';

    if (planFee <= 0) {
      setRenewing(true);
      try {
        const nowIso = new Date().toISOString();
        const expiresIso = new Date(Date.now() + planDays * 24 * 60 * 60 * 1000).toISOString();
        const freeReceipt = `FREE-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
        await activateStoreSubscription(currentStore.id, {
          plan: (matchedPlan?.id || targetPlanId || 'free') as any,
          planName,
          status: 'active',
          monthlyFee: 0,
          price: 0,
          durationDays: planDays,
          paidAt: nowIso,
          expiresAt: expiresIso,
          mpesaReceipt: freeReceipt,
        });
        dispatchRenewalDocumentsEmail({
          planName,
          planFee: 0,
          receiptNo: freeReceipt,
          paidAtIso: nowIso,
          expiresAtIso: expiresIso,
        }).catch(() => {});
        onShowToast(`Free plan activated for ${currentStore.name} & documents emailed.`);
        setRenewModalOpen(false);
      } catch (err: any) {
        setRenewNotice('Activation failed: ' + (err?.message || 'Error'));
      } finally {
        setRenewing(false);
      }
      return;
    }

    const cleanPhone = renewPhone.replace(/\s+/g, '').replace(/-/g, '').replace(/\+/g, '').replace(/^254/, '0');
    if (!/^(07|01)[0-9]{8}$/.test(cleanPhone)) {
      onShowToast('Please enter a valid Kenyan M-Pesa phone number (e.g. 07******78 or 01******45).');
      return;
    }

    setRenewNotice(null);
    setRenewing(true);
    try {
      const renewAccountRef = (currentStore.storeNumber || currentStore.slug || 'Subscription').replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'Subscription';
      const orderId = await createOrder({
        customerType: user ? 'registered' : 'guest',
        userId: user?.uid || null,
        userEmail: user?.email || currentStore.ownerEmail || null,
        purchaseType: 'self',
        recipientPhone: cleanPhone,
        payerPhone: cleanPhone,
        paymentMethodType: 'paybill',
        accountReference: renewAccountRef,
        bundleId: matchedPlan?.id || targetPlanId || `renew-${currentStore.id}`,
        bundleName: `${planName} Renewal (${currentStore.name})`,
        network: 'M-Pesa',
        category: 'subscription',
        amount: planFee,
        discountAmount: 0,
        storeId: currentStore.id,
        storeName: currentStore.name,
      });

      const stkHeaders = await getBackendAuthHeaders();
      const stkRes = await fetch(resolveApiUrl('/api/v1/payments/stk-push'), {
        method: 'POST',
        headers: stkHeaders,
        body: JSON.stringify({
          orderId,
          amount: planFee,
          payerPhone: cleanPhone,
          recipientPhone: cleanPhone,
          bundleName: `${planName} Renewal`,
          network: 'M-Pesa',
          category: 'subscription',
          purchaseType: 'self',
          paymentMethodType: 'paybill',
          accountReference: renewAccountRef,
        }),
      });
      const stkData = await stkRes.json().catch(() => ({}));
      if (!stkRes.ok || stkData.success === false) {
        const errMsg = stkData.message || 'Unable to request real M-Pesa STK push for store renewal.';
        await updateOrderStatus(orderId, 'failed', undefined, errMsg).catch(() => {});
        setRenewNotice(errMsg);
        onShowToast(errMsg);
        return;
      }

      setRenewOrderId(orderId);
      setRenewCheckoutId(stkData.checkoutRequestId || '');
      setRenewLiveGateway(Boolean(stkData.liveGateway));
      if (stkData.checkoutRequestId) {
        trackPendingStkCheckout({
          orderId,
          checkoutRequestId: stkData.checkoutRequestId,
          mode: 'paybill',
          category: 'subscription',
          label: `${planName} Renewal (${currentStore.name})`,
          amount: planFee,
        });
      }
      setRenewTimer(180);
      setRenewStatus('waiting');
      onShowToast(stkData.customerMessage || `STK Push sent to ${maskPhoneNumber(cleanPhone)}.`);
    } catch (err: any) {
      setRenewNotice(err.message);
      onShowToast('Renewal STK push failed: ' + err.message);
    } finally {
      setRenewing(false);
    }
  };

  const handleOpenStoreSettings = () => {
    setEditStoreName(currentStore.name || '');
    setEditContactPhone(currentStore.contactPhone || '');
    setEditContactEmail(currentStore.contactEmail || '');
    setEditPaymentType(currentStore.paymentConfig?.type || 'paybill');
    setEditPaybill(currentStore.paymentConfig?.paybillNumber || '');
    setEditAccount(currentStore.paymentConfig?.accountNumber || '');
    setEditTill(currentStore.paymentConfig?.tillNumber || '');
    setEditCatalogUrl(currentStore.catalogUrl || null);
    setEditCatalogFileName(currentStore.catalogFileName || null);
    setEditCatalogFileType(currentStore.catalogFileType || null);
    setEditWhatsappNumber(currentStore.whatsappNumber || '');
    setEditWhatsappGroupLink(currentStore.whatsappGroupLink || '');
    setEditTheme(currentStore.theme || 'white');
    setEditStoreLogoUrl(currentStore.storeLogoUrl || null);
    setStoreNameOtpStep('input');
    setPendingRenameValue('');
    setStoreNameOtpCode('');
    setStoreNameOtpEmail('');
    setStoreNameOtpError(null);
    setStoreSettingsOpen(true);
  };

  const handleStoreLogoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      onShowToast('Store logo size must be under 2MB.');
      return;
    }
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext || '')) {
      onShowToast('Only PNG, JPG, JPEG, WEBP, and GIF images are allowed for store logos.');
      return;
    }
    setUploadingStoreLogo(true);
    const reader = new FileReader();
    reader.onload = () => {
      setEditStoreLogoUrl(reader.result as string);
      setUploadingStoreLogo(false);
      onShowToast('Store logo loaded! Click "Save Store Details" to apply.');
    };
    reader.onerror = () => {
      setUploadingStoreLogo(false);
      onShowToast('Failed to read logo file.');
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveStoreLogo = () => {
    setEditStoreLogoUrl(null);
    onShowToast('Store logo cleared. Click "Save Store Details" to apply.');
  };

  const handleCatalogUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      onShowToast('Catalog file size must be under 10MB.');
      return;
    }

    const ext = file.name.split('.').pop()?.toLowerCase();
    if (!['pdf', 'jpg', 'jpeg', 'png'].includes(ext || '')) {
      onShowToast('Only PDF, JPEG, JPG, and PNG files are supported for catalog.');
      return;
    }

    setUploadingCatalog(true);
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      setEditCatalogUrl(result);
      setEditCatalogFileName(file.name);
      setEditCatalogFileType(ext || 'pdf');
      setUploadingCatalog(false);
      onShowToast(`Catalog "${file.name}" loaded! Click "Save Store Details" to apply.`);
    };
    reader.onerror = () => {
      setUploadingCatalog(false);
      onShowToast('Failed to read catalog file.');
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveCatalog = () => {
    setEditCatalogUrl(null);
    setEditCatalogFileName(null);
    setEditCatalogFileType(null);
    onShowToast('Catalog removed. Click "Save Store Details" to apply.');
  };

  const handleRequestStoreNameOtp = async (overrideName?: string) => {
    const desiredName = (overrideName ?? editStoreName).trim();
    if (!desiredName) {
      setStoreNameOtpError('Please enter a valid Store Name.');
      return;
    }
    if (desiredName === (currentStore.name || '').trim()) {
      setStoreNameOtpError('New Store Name matches the current name.');
      return;
    }
    setStoreNameOtpError(null);
    setSendingStoreNameOtp(true);
    try {
      const res = await requestContactChangeOtp({
        type: 'store_name',
        storeId: currentStore.id,
        newStoreName: desiredName,
      });
      setPendingRenameValue(desiredName);
      setStoreNameOtpEmail(res.maskedEmail || res.targetEmail || currentStore.ownerEmail || '');
      setStoreNameOtpCode('');
      setStoreNameOtpStep('otp');
      onShowToast(res.message || 'Verification code sent to your account email to confirm the store rename.');
    } catch (err: any) {
      const msg = err?.message || 'Failed to send store name verification OTP.';
      setStoreNameOtpError(msg);
      onShowToast(msg);
    } finally {
      setSendingStoreNameOtp(false);
    }
  };

  const handleVerifyStoreNameOtp = async () => {
    const cleanOtp = storeNameOtpCode.replace(/\D/g, '');
    if (cleanOtp.length !== 6) {
      setStoreNameOtpError('Please enter the 6-digit verification code sent to your email.');
      return;
    }
    const desiredName = (pendingRenameValue || editStoreName).trim();
    setStoreNameOtpError(null);
    setVerifyingStoreNameOtp(true);
    try {
      const res = await verifyContactChangeOtp({
        type: 'store_name',
        storeId: currentStore.id,
        newStoreName: desiredName,
        code: cleanOtp,
      });
      const updatedName = res.newStoreName || desiredName;
      setEditStoreName(updatedName);
      setStoreNameOtpStep('input');
      setPendingRenameValue('');
      setStoreNameOtpCode('');
      onShowToast(res.message || `Store name updated to "${updatedName}".`);
    } catch (err: any) {
      const msg = err?.message || 'Invalid or expired OTP code.';
      setStoreNameOtpError(msg);
      onShowToast(msg);
    } finally {
      setVerifyingStoreNameOtp(false);
    }
  };

  const handleSaveStoreSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editStoreName.trim() || !editContactPhone.trim()) {
      onShowToast('Please provide your Store Name and Contact Phone Number.');
      return;
    }
    const desiredName = editStoreName.trim();
    const isNameChanged = desiredName !== (currentStore.name || '').trim();
    setSavingSettings(true);
    try {
      await updateStore(currentStore.id, {
        contactPhone: editContactPhone.trim(),
        contactEmail: editContactEmail.trim() || undefined,
        paymentConfig: {
          type: editPaymentType,
          paybillNumber: editPaymentType === 'paybill' || editPaymentType === 'both' ? editPaybill.trim() : undefined,
          accountNumber: editPaymentType === 'paybill' || editPaymentType === 'both' ? editAccount.trim() : undefined,
          tillNumber: editPaymentType === 'till' || editPaymentType === 'both' ? editTill.trim() : undefined,
        },
        catalogUrl: editCatalogUrl || null,
        catalogFileName: editCatalogFileName || null,
        catalogFileType: editCatalogFileType || null,
        whatsappNumber: editWhatsappNumber.trim() || null,
        whatsappGroupLink: editWhatsappGroupLink.trim() || null,
        theme: editTheme,
        storeLogoUrl: editStoreLogoUrl || null,
      });

      if (isNameChanged) {
        onShowToast('Store details saved! Sending OTP to verify your new Store Name...');
        await handleRequestStoreNameOtp(desiredName);
        return;
      }

      onShowToast(`Store details & ${getStoreTheme(editTheme).name} theme saved! Theme is now visible to customers.`);
      setStoreSettingsOpen(false);
    } catch (err: any) {
      onShowToast('Update failed: ' + err.message);
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <div className={`${isWhite ? 'bg-white text-gray-900 border-b border-gray-200 shadow-xs' : `${storeTheme.bannerGradient} text-white border-b ${storeTheme.bannerBorder} shadow-lg`} transition-colors duration-300`}>
      {/* Expired / Unavailable Alert Banner */}
      {isExpired && (
        <div className="bg-red-600/95 text-white px-4 py-2.5 text-center text-xs font-bold flex items-center justify-center gap-2">
          <AlertTriangle className="w-4 h-4 text-white" />
          <span>
            This store is currently unavailable. The subscription plan has expired or is pending renewal.
          </span>
          {(isStoreAdmin || isOwner) && (
            <button
              onClick={handleRenewSubscription}
              disabled={renewing}
              className="ml-2 px-2.5 py-1 rounded bg-black/40 hover:bg-black text-white text-[11px] font-black cursor-pointer uppercase transition-colors"
            >
              {renewing ? 'Renewing...' : 'Renew Subscription Now'}
            </button>
          )}
        </div>
      )}

      <div className="w-full px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          {/* Store Info & Branding */}
          <div className="flex items-start sm:items-center gap-3">
            {sanitizeSafeCatalogOrImageUrl(currentStore.storeLogoUrl) ? (
              <img
                src={sanitizeSafeCatalogOrImageUrl(currentStore.storeLogoUrl)}
                alt={currentStore.name}
                className={`w-12 h-12 rounded-2xl object-cover border ${isWhite ? 'border-gray-200 bg-gray-50' : 'border-white/25 bg-white'} shadow-xs shrink-0`}
              />
            ) : (
              <div className={`w-12 h-12 rounded-2xl border flex items-center justify-center shrink-0 ${isWhite ? 'bg-gray-100 border-gray-200 text-gray-800' : `${storeTheme.iconBoxBg} ${storeTheme.iconBoxBorder} ${storeTheme.iconBoxColor}`}`}>
                <StoreIcon className="w-6 h-6" />
              </div>
            )}

            <div>
              <div className="flex flex-wrap items-center gap-2">
                {currentStore.verified ? (
                  <span className={`text-[10px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full inline-flex items-center gap-1 shadow-2xs ${isWhite ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : 'bg-emerald-500/30 text-emerald-300 border border-emerald-400/40'}`}>
                    <CheckCircle2 className={`w-3 h-3 ${isWhite ? 'text-emerald-600' : 'text-emerald-400'}`} />
                    Verified Store
                  </span>
                ) : (
                  <span className={`text-[10px] font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full ${isWhite ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-amber-500/20 text-amber-300 border border-amber-400/20'}`}>
                    Pending Verification
                  </span>
                )}
                <span className={`text-xs px-2.5 py-0.5 rounded-full border ${isWhite ? 'text-gray-600 bg-gray-100 border-gray-200' : 'text-gray-300 bg-black/20 border-white/10'}`}>
                  Offers: <strong className={isWhite ? 'text-gray-900' : 'text-white'}>{storeBundles.length} listed</strong>
                </span>
                {isExpired && (
                  <span className="text-[10px] font-black uppercase bg-red-500 text-white px-2 py-0.5 rounded-full">
                    Subscription Inactive
                  </span>
                )}
              </div>

              {/* Visible Store Name */}
              <h2 className={`text-xl sm:text-2xl font-black tracking-tight mt-0.5 ${isWhite ? 'text-gray-900' : 'text-white'}`}>
                {currentStore.name}
              </h2>

              {/* Store Contact Phone & Email */}
              <div className={`flex flex-wrap items-center gap-3 text-xs mt-1 ${isWhite ? 'text-gray-600' : 'text-gray-300'}`}>
                <a
                  href={`tel:${currentStore.contactPhone}`}
                  className={`flex items-center gap-1 transition-colors ${isWhite ? 'hover:text-gray-900 text-gray-700' : 'hover:text-white'}`}
                >
                  <Phone className={`w-3.5 h-3.5 ${isWhite ? 'text-emerald-600' : 'text-emerald-400'}`} />
                  <span>{currentStore.contactPhone}</span>
                </a>
                {currentStore.contactEmail && (
                  <a
                    href={`mailto:${currentStore.contactEmail}`}
                    className={`flex items-center gap-1 transition-colors ${isWhite ? 'hover:text-gray-900 text-gray-700' : 'hover:text-white'}`}
                  >
                    <Mail className={`w-3.5 h-3.5 ${isWhite ? 'text-emerald-600' : 'text-emerald-400'}`} />
                    <span>{currentStore.contactEmail}</span>
                  </a>
                )}
                {sanitizeSafeCatalogOrImageUrl(currentStore.catalogUrl) && (
                  <a
                    href={sanitizeSafeCatalogOrImageUrl(currentStore.catalogUrl)}
                    download={currentStore.catalogFileName || `${currentStore.name.replace(/[^a-zA-Z0-9]/g, '_')}_catalog`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md transition-colors ${isWhite ? 'text-emerald-800 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100' : 'text-emerald-300 hover:text-white bg-emerald-900/40 border border-emerald-500/30'}`}
                    title="Download Store Catalog"
                  >
                    <FileDown className={`w-3 h-3 ${isWhite ? 'text-emerald-600' : 'text-emerald-400'}`} />
                    <span>Catalog</span>
                  </a>
                )}
                {currentStore.whatsappNumber && (
                  <span
                    className={`inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-md ${isWhite ? 'text-emerald-800 bg-emerald-50 border border-emerald-200' : 'text-emerald-300 bg-emerald-900/40 border border-emerald-500/30'}`}
                  >
                    <MessageCircle className="w-3 h-3 text-[#25D366]" />
                    <span>WhatsApp Ready</span>
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Store Actions */}
          <div className="flex flex-wrap items-center gap-2">

            {/* Copy Store URL Link Button */}
            <button
              onClick={() => {
                navigator.clipboard.writeText(storeUrl);
                onShowToast(`Store URL link copied: ${storeUrl}`);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer shadow-2xs ${
                isWhite
                  ? 'bg-gray-100 hover:bg-gray-200 border border-gray-200 text-gray-800'
                  : 'bg-white/10 hover:bg-white/20 border border-white/10 text-white'
              }`}
              title="Copy Store Link"
            >
              <Copy className={`w-3.5 h-3.5 ${isWhite ? 'text-gray-600' : 'text-emerald-400'}`} />
              <span>Copy Link</span>
            </button>

            {/* Store Action: Add Product */}
            {canManageBundles && (
              <button
                onClick={handleOpenAddProduct}
                style={{ backgroundColor: storeTheme.buttonHex }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-extrabold text-white transition-all shadow-md cursor-pointer hover:brightness-110"
              >
                <Plus className="w-4 h-4" />
                <span>Add Product</span>
              </button>
            )}

            {/* Store Action: View Orders */}
            {canManageOrders && (
              <button
                onClick={() => setOrdersModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-xs font-extrabold text-white transition-all shadow-md cursor-pointer"
              >
                <Receipt className="w-4 h-4" />
                <span>Orders ({storeOrders.length})</span>
              </button>
            )}

            {/* Store Action: Manage Inventory */}
            {canManageBundles && (
              <button
                onClick={() => setManageStoreOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700 text-xs font-bold text-white border border-gray-700 transition-all cursor-pointer"
              >
                <ShoppingBag className="w-3.5 h-3.5" />
                <span>Inventory ({storeBundles.length})</span>
              </button>
            )}

            {/* Store Action: Team & Permissions (Scoped strictly to this store) */}
            {(isStoreAdmin || canManageStaff) && (
              <button
                onClick={() => setTeamModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-xs font-extrabold text-white transition-all shadow-md cursor-pointer"
                title="Manage Store Team (Agents, Operation Manager, Support Staff)"
              >
                <Users className="w-4 h-4" />
                <span>Team ({storeStaff.length})</span>
              </button>
            )}

            {/* Store Action: Commission Wallet & Withdraw */}
            {(isOwner || isStoreAdmin) && (
              <button
                type="button"
                onClick={() => {
                  setWalletView('overview');
                  setWithdrawNotice(null);
                  setWalletModalOpen(true);
                  loadMyWallet();
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-xs font-extrabold text-white transition-all shadow-md cursor-pointer"
                title="View store wallet, withdraw to M-Pesa, check product commission rates, and view wallet history"
              >
                <Wallet className="w-4 h-4" />
                <span>
                  {myWallet
                    ? `Wallet: KSh ${Number(myWallet.availableBalance ?? myWallet.balance ?? 0).toLocaleString()}`
                    : 'Wallet & Withdraw'}
                </span>
              </button>
            )}

            {/* Store Action: Edit Store Settings, Documents & Theme */}
            {canEditStoreSettings && (
              <button
                onClick={handleOpenStoreSettings}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer shadow-2xs ${
                  isWhite
                    ? 'bg-gray-100 hover:bg-gray-200 border border-gray-200 text-gray-800'
                    : 'bg-white/10 hover:bg-white/20 border border-white/20 text-white'
                }`}
                title="View Store Details, Redownload Payment Receipt & Certificate, and Set Customer Theme"
              >
                <Settings className={`w-3.5 h-3.5 ${isWhite ? 'text-gray-600' : 'text-emerald-300'}`} />
                <span>Details &amp; Theme</span>
              </button>
            )}

            {/* Public Customer & Owner Action: View & Download Store QR Code */}
            <button
              type="button"
              onClick={() => handleOpenStoreQrModal('store')}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer shadow-2xs ${
                isWhite
                  ? 'bg-gray-100 hover:bg-gray-200 border border-gray-200 text-gray-800'
                  : 'bg-white/10 hover:bg-white/20 border border-white/20 text-white'
              }`}
              title="View and Download Store & License QR Codes"
            >
              <QrCode className={`w-3.5 h-3.5 ${isWhite ? 'text-gray-600' : 'text-sky-300'}`} />
              <span>QR Code</span>
            </button>

            {/* Public Customer Action: View Store & License Verification Card */}
            {onOpenLicenseCard && (
              <button
                type="button"
                onClick={() => onOpenLicenseCard(currentStore.slug)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer shadow-2xs ${
                  isWhite
                    ? 'bg-gray-100 hover:bg-gray-200 border border-gray-200 text-gray-800'
                    : 'bg-white/10 hover:bg-white/20 border border-white/20 text-white'
                }`}
                title="Inspect Store & License Card with Protected Details"
              >
                <ExternalLink className={`w-3.5 h-3.5 ${isWhite ? 'text-amber-600' : 'text-amber-300'}`} />
                <span>License Card</span>
              </button>
            )}

            {/* Public Customer & Owner Action: Download Official Store License */}
            <button
              type="button"
              onClick={handleDownloadStoreLicense}
              disabled={downloadingLicense}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer shadow-2xs disabled:opacity-60 ${
                isWhite
                  ? 'bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-800'
                  : 'bg-emerald-500/25 hover:bg-emerald-500/40 border border-emerald-400/40 text-emerald-100'
              }`}
              title="Download Official Store Operating License (PDF)"
            >
              <ShieldCheck className={`w-3.5 h-3.5 ${isWhite ? 'text-emerald-700' : 'text-emerald-300'}`} />
              <span>{downloadingLicense ? 'Preparing...' : 'Store License'}</span>
            </button>
          </div>
        </div>

        {/* ================= STREAMLINED STORE PAYMENT DETAILS SECTION ================= */}
        <div
          className={`mt-3.5 rounded-xl p-3.5 sm:p-4 border transition-colors ${
            isWhite
              ? 'bg-gray-50/90 border-gray-200 shadow-2xs'
              : 'bg-black/35 border-white/15 shadow-md'
          }`}
        >
          <div
            className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b pb-2.5 mb-3 ${
              isWhite ? 'border-gray-200' : 'border-white/10'
            }`}
          >
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <h3
                className={`text-xs sm:text-sm font-bold tracking-wide uppercase ${
                  isWhite ? 'text-gray-900' : 'text-white'
                }`}
              >
                Official Store Payment Instructions
              </h3>
            </div>
            <span
              className={`text-[10px] font-bold px-2.5 py-0.5 rounded-full self-start sm:self-auto ${
                isWhite
                  ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                  : 'bg-emerald-950/60 text-emerald-300 border border-emerald-400/30'
              }`}
            >
              Lipa na M-Pesa Authorized
            </span>
          </div>

          <div
            className={`grid gap-2.5 ${
              currentStore.paymentConfig?.type === 'both' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'
            }`}
          >
            {/* OPTION 1: BUY GOODS TILL NUMBER */}
            {(currentStore.paymentConfig?.type === 'till' || currentStore.paymentConfig?.type === 'both') && (
              <div
                className={`rounded-lg p-3 border transition-colors ${
                  isWhite
                    ? 'bg-white border-gray-200 shadow-2xs'
                    : 'bg-black/40 border-white/10'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span
                    className={`text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 ${
                      isWhite ? 'text-emerald-800' : 'text-emerald-300'
                    }`}
                  >
                    <CreditCard className={`w-3.5 h-3.5 ${isWhite ? 'text-emerald-600' : 'text-emerald-400'}`} />
                    <span>Buy Goods Till Number</span>
                  </span>
                  <span
                    className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded ${
                      isWhite
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        : 'bg-emerald-500/20 text-emerald-300'
                    }`}
                  >
                    Zero Customer Fee
                  </span>
                </div>

                <div
                  className={`flex items-center justify-between rounded-lg px-3 py-2 mb-2 ${
                    isWhite
                      ? 'bg-gray-50 border border-gray-200'
                      : 'bg-black/50 border border-emerald-400/25'
                  }`}
                >
                  <div>
                    <span className="text-[10px] uppercase font-bold text-gray-500 block">Buy Goods Till No:</span>
                    <span
                      className={`font-mono text-xl sm:text-2xl font-black tracking-wider ${
                        isWhite ? 'text-gray-900' : 'text-emerald-300'
                      }`}
                    >
                      {currentStore.paymentConfig?.tillNumber || 'NOT SET'}
                    </span>
                  </div>

                  {currentStore.paymentConfig?.tillNumber && (
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyText(
                          currentStore.paymentConfig?.tillNumber || '',
                          'till',
                          'Till Number'
                        )
                      }
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-xs cursor-pointer transition-colors"
                    >
                      {copiedKey === 'till' ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy Till</span>
                        </>
                      )}
                    </button>
                  )}
                </div>

                <div className={`text-[11px] ${isWhite ? 'text-gray-600' : 'text-gray-300'}`}>
                  <strong>How to pay:</strong> M-Pesa &gt; Lipa na M-Pesa &gt; Buy Goods &gt; Till: <strong className={`font-mono ${isWhite ? 'text-gray-900' : 'text-emerald-300'}`}>{currentStore.paymentConfig?.tillNumber || 'N/A'}</strong>
                </div>
              </div>
            )}

            {/* OPTION 2: M-PESA PAYBILL NUMBER */}
            {(currentStore.paymentConfig?.type === 'paybill' || currentStore.paymentConfig?.type === 'both') && (
              <div
                className={`rounded-lg p-3 border transition-colors ${
                  isWhite
                    ? 'bg-white border-gray-200 shadow-2xs'
                    : 'bg-black/40 border-white/10'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span
                    className={`text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 ${
                      isWhite ? 'text-sky-800' : 'text-sky-300'
                    }`}
                  >
                    <CreditCard className={`w-3.5 h-3.5 ${isWhite ? 'text-sky-600' : 'text-sky-400'}`} />
                    <span>Paybill Service</span>
                  </span>
                  <span
                    className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded ${
                      isWhite
                        ? 'bg-sky-50 text-sky-700 border border-sky-200'
                        : 'bg-sky-500/20 text-sky-300'
                    }`}
                  >
                    Business &amp; Account
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-2">
                  <div
                    className={`flex items-center justify-between rounded-lg px-3 py-1.5 ${
                      isWhite
                        ? 'bg-gray-50 border border-gray-200'
                        : 'bg-black/50 border border-sky-400/25'
                    }`}
                  >
                    <div>
                      <span className="text-[9px] uppercase font-bold text-gray-500 block">Business No:</span>
                      <span
                        className={`font-mono text-lg font-black tracking-wider ${
                          isWhite ? 'text-gray-900' : 'text-sky-300'
                        }`}
                      >
                        {currentStore.paymentConfig?.paybillNumber || 'NOT SET'}
                      </span>
                    </div>
                    {currentStore.paymentConfig?.paybillNumber && (
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            currentStore.paymentConfig?.paybillNumber || '',
                            'paybill',
                            'Paybill'
                          )
                        }
                        className="p-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs cursor-pointer"
                        title="Copy Paybill"
                      >
                        {copiedKey === 'paybill' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    )}
                  </div>

                  <div
                    className={`flex items-center justify-between rounded-lg px-3 py-1.5 ${
                      isWhite
                        ? 'bg-gray-50 border border-gray-200'
                        : 'bg-black/50 border border-sky-400/25'
                    }`}
                  >
                    <div className="min-w-0 pr-1">
                      <span className="text-[9px] uppercase font-bold text-gray-500 block">Account No:</span>
                      <span
                        className={`font-mono text-sm sm:text-base font-black tracking-wide truncate block ${
                          isWhite ? 'text-gray-900' : 'text-white'
                        }`}
                      >
                        {currentStore.paymentConfig?.accountNumber || 'NOT SET'}
                      </span>
                    </div>
                    {currentStore.paymentConfig?.accountNumber && (
                      <button
                        type="button"
                        onClick={() =>
                          handleCopyText(
                            currentStore.paymentConfig?.accountNumber || '',
                            'account',
                            'Account'
                          )
                        }
                        className="p-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs cursor-pointer shrink-0"
                        title="Copy Account Number"
                      >
                        {copiedKey === 'account' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>
                    )}
                  </div>
                </div>

                <div className={`text-[11px] ${isWhite ? 'text-gray-600' : 'text-gray-300'}`}>
                  <strong>How to pay:</strong> M-Pesa &gt; Paybill &gt; Business: <strong className={`font-mono ${isWhite ? 'text-gray-900' : 'text-sky-300'}`}>{currentStore.paymentConfig?.paybillNumber || 'N/A'}</strong> &gt; Account: <strong className={`font-mono ${isWhite ? 'text-gray-900' : 'text-white'}`}>{currentStore.paymentConfig?.accountNumber || 'N/A'}</strong>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Store Owner Quick Sales Stats */}
        {(canViewTransactions || isStoreAdmin) && (
          <div
            className={`mt-3 pt-3 border-t flex flex-wrap items-center justify-between gap-3 text-xs tabular-nums ${
              isWhite ? 'border-gray-200 text-gray-600' : 'border-white/10 text-emerald-200'
            }`}
          >
            <div className="flex flex-wrap items-center gap-4">
              <span className={`flex items-center gap-1 font-bold ${isWhite ? 'text-emerald-700' : 'text-emerald-300'}`}>
                <TrendingUp className="w-3.5 h-3.5" />
                <span>Store Administrator Dashboard:</span>
              </span>
              <span>
                Today's Sales: <strong className={isWhite ? 'text-gray-900' : 'text-white'}>KSh {todaySales.toLocaleString()}</strong>
              </span>
              <span>
                Total Sales: <strong className={isWhite ? 'text-gray-900' : 'text-white'}>KSh {totalSales.toLocaleString()}</strong>
              </span>
              <span>
                Orders: <strong className={isWhite ? 'text-gray-900' : 'text-white'}>{storeOrders.length}</strong>
              </span>
              <span>
                Commission Tier:{' '}
                <strong className={isPaidSubscriptionPlan ? (isWhite ? 'text-emerald-700 font-extrabold' : 'text-emerald-300') : 'text-amber-500'}>
                  {commissionSharePercent}% ({isPaidSubscriptionPlan ? 'Full · Paid Plan' : 'Half · Free KSh 0'})
                </strong>
              </span>
            </div>

            <div className={`text-[11px] ${isWhite ? 'text-gray-500' : 'text-gray-300'}`}>
              Completed sales automatically credit {commissionSharePercent}% of Super Admin product commission to your wallet.
            </div>
          </div>
        )}
      </div>

      {/* Notice when Store starts completely blank */}
      {storeBundles.length === 0 && !isExpired && (
        <div className={`${isWhite ? 'bg-gray-50 border-t border-gray-200 text-gray-700' : 'bg-emerald-950/90 border-t border-emerald-900/60 text-emerald-200'} py-2.5 px-4 text-center text-xs flex items-center justify-center gap-2`}>
          <Package className={`w-4 h-4 ${isWhite ? 'text-gray-600' : 'text-emerald-400'}`} />
          <span>
            {currentStore.name} is currently blank with zero active offers.
            {canManageBundles ? ' Click "Add Product" above to add your own packages and set your own prices!' : ' Please check back soon as the store owner adds offers!'}
          </span>
        </div>
      )}

      {/* ================= MODAL 1: ADD / EDIT PRODUCT (IDENTICAL TO MAIN STORE) ================= */}
      {addProductOpen && editingProduct && (
        <div className="fixed inset-0 z-50 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900 animate-in fade-in">
          <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-lg font-black text-gray-900">
                  {editingProduct.id ? 'Edit Offer — ' + editingProduct.name : 'Add New Offer to ' + currentStore.name}
                </h4>
                <p className="text-xs text-gray-500">
                  Configure package details, telecom network, availability schedule, and price.
                </p>
              </div>
              <button
                onClick={() => {
                  setAddProductOpen(false);
                  setEditingProduct(null);
                }}
                className="p-1 text-gray-400 hover:text-black cursor-pointer rounded-lg hover:bg-gray-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveProductSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-bold text-gray-700 mb-1">Package Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. 10GB 30-Day Turbo or 500 SMS"
                  value={editingProduct.name || ''}
                  onChange={(e) => setEditingProduct({ ...editingProduct, name: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                />
              </div>

              {/* Network Selection with Logos/Pills */}
              <div>
                <label className="block font-bold text-gray-700 mb-1.5">Telecom Network *</label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'saf' as NetworkKey, name: 'Safaricom', color: 'bg-emerald-600', activeBorder: 'border-emerald-600 bg-emerald-50 text-emerald-950 ring-2 ring-emerald-500' },
                    { id: 'air' as NetworkKey, name: 'Airtel', color: 'bg-red-600', activeBorder: 'border-red-600 bg-red-50 text-red-950 ring-2 ring-red-500' },
                    { id: 'tel' as NetworkKey, name: 'Telkom', color: 'bg-sky-600', activeBorder: 'border-sky-600 bg-sky-50 text-sky-950 ring-2 ring-sky-500' },
                  ].map((net) => {
                    const isSelected = (editingProduct.network || 'saf') === net.id;
                    return (
                      <button
                        key={net.id}
                        type="button"
                        onClick={() =>
                          setEditingProduct({
                            ...editingProduct,
                            network: net.id,
                            networkName: net.name,
                          })
                        }
                        className={`p-2.5 rounded-xl border font-bold flex items-center justify-center gap-2 transition-all cursor-pointer ${
                          isSelected ? net.activeBorder : 'border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100'
                        }`}
                      >
                        <span className={`w-3 h-3 rounded-full ${net.color}`} />
                        <span>{net.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Offer Category</label>
                  <select
                    value={editingProduct.offerCategory || 'bingwa'}
                    onChange={(e) => {
                      const catId = e.target.value as OfferCategory;
                      const oc = OFFER_CATEGORIES.find((c) => c.id === catId);
                      setEditingProduct({
                        ...editingProduct,
                        offerCategory: catId,
                        tag: oc ? oc.label : editingProduct.tag,
                      });
                    }}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none"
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
                    value={editingProduct.category || 'data'}
                    onChange={(e) =>
                      setEditingProduct({
                        ...editingProduct,
                        category: e.target.value as BundleCategory,
                      })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold bg-white focus:outline-none"
                  >
                    <option value="data">Data Bundle</option>
                    <option value="sms">SMS Package</option>
                    <option value="minutes">Voice Minutes</option>
                    <option value="airtime">Airtime</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Price (KSh) *</label>
                  <div className="relative">
                    <span className="absolute left-3 top-2 font-bold text-gray-500">KSh</span>
                    <input
                      type="number"
                      required
                      min={1}
                      placeholder="e.g. 250"
                      value={editingProduct.price ?? ''}
                      onChange={(e) =>
                        setEditingProduct({
                          ...editingProduct,
                          price: e.target.value === '' ? ('' as any) : Number(e.target.value),
                        })
                      }
                      className="w-full pl-12 pr-3 py-2 rounded-xl border border-gray-300 font-black text-sm focus:outline-none focus:border-[#0a9f35]"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Validity Period *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. 24 hours, 7 days, 30 days"
                    value={editingProduct.validity || ''}
                    onChange={(e) =>
                      setEditingProduct({ ...editingProduct, validity: e.target.value })
                    }
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-[#0a9f35]"
                  />
                  {/* Validity quick presets */}
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    {['24 Hours', '3 Days', '7 Days', '30 Days'].map((vp) => (
                      <button
                        key={vp}
                        type="button"
                        onClick={() => setEditingProduct({ ...editingProduct, validity: vp })}
                        className="text-[10px] font-bold px-2 py-0.5 rounded bg-gray-100 hover:bg-gray-200 text-gray-700 cursor-pointer"
                      >
                        {vp}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Read-only Commission Rate Set by Super Admin */}
              {editingProduct.id && (
                <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3.5 space-y-1 tabular-nums">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-800">Product Commission (Set by Super Admin)</span>
                    <span className="font-black text-slate-900">
                      KSh {Number(editingProduct.commission ?? 0).toLocaleString()}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-slate-600">
                      Your Store Payout ({commissionSharePercent}% · {isPaidSubscriptionPlan ? 'Paid Plan' : 'Free KSh 0 Plan'})
                    </span>
                    <span className={`font-extrabold ${isPaidSubscriptionPlan ? 'text-emerald-700' : 'text-amber-700'}`}>
                      KSh {(Math.round(((Number(editingProduct.commission ?? 0) * commissionSharePercent) / 100) * 100) / 100).toLocaleString()} per sale
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-500">
                    Only the Super Admin can configure or update product commissions.
                  </p>
                </div>
              )}

              {/* Offer Category Preset Badges */}
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block font-bold text-gray-700">Select Offer Category Badge</label>
                  <span className="text-[10px] text-gray-500">Auto-sets deal badge</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {OFFER_CATEGORIES.map((cat) => {
                    const isActive = (editingProduct.offerCategory || 'bingwa') === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() =>
                          setEditingProduct({
                            ...editingProduct,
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

              {/* PRODUCT AVAILABILITY TIME SECTION (Identical to Main Store) */}
              <div className="bg-gray-50 border border-gray-200 rounded-2xl p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="block font-bold text-gray-800 flex items-center gap-1.5">
                    <Clock className="w-4 h-4 text-[#0a9f35]" />
                    <span>Product Availability Schedule</span>
                  </label>
                  <span className="text-[10px] text-gray-500 font-semibold">
                    Always, daily window or custom range
                  </span>
                </div>

                {/* 3 Availability Modes */}
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setEditingProduct({
                        ...editingProduct,
                        availabilityType: 'always',
                      })
                    }
                    className={`py-2 px-2 rounded-xl border text-[11px] font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-all ${
                      !editingProduct.availabilityType || editingProduct.availabilityType === 'always'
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
                      setEditingProduct({
                        ...editingProduct,
                        availabilityType: 'daily_window',
                        dailyUnavailableStart: editingProduct.dailyUnavailableStart || '11:00',
                        dailyUnavailableEnd: editingProduct.dailyUnavailableEnd || '15:00',
                      })
                    }
                    className={`py-2 px-2 rounded-xl border text-[11px] font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-all ${
                      editingProduct.availabilityType === 'daily_window'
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
                      setEditingProduct({
                        ...editingProduct,
                        availabilityType: 'custom',
                        availableFrom: editingProduct.availableFrom || formatDT(now),
                        availableUntil: editingProduct.availableUntil || formatDT(tomorrow),
                      });
                    }}
                    className={`py-2 px-2 rounded-xl border text-[11px] font-bold flex flex-col items-center justify-center gap-1 cursor-pointer transition-all ${
                      editingProduct.availabilityType === 'custom'
                        ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                        : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                    }`}
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>Custom Dates</span>
                  </button>
                </div>

                {/* Mode 1: Daily Unavailable Window (e.g. 11.00am to 3.00pm) */}
                {editingProduct.availabilityType === 'daily_window' && (
                  <div className="space-y-2 pt-2 border-t border-gray-200 animate-in fade-in">
                    <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 text-[11px] text-amber-900 leading-snug">
                      <strong>Daily Repeating Schedule:</strong> Package becomes unavailable each day at the start time, displays a live countdown, and automatically becomes available again when the end time arrives.
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-bold text-gray-700 mb-1">
                          Unavailable From (Start Time)
                        </label>
                        <input
                          type="time"
                          required
                          value={editingProduct.dailyUnavailableStart || '11:00'}
                          onChange={(e) =>
                            setEditingProduct({
                              ...editingProduct,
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
                          value={editingProduct.dailyUnavailableEnd || '15:00'}
                          onChange={(e) =>
                            setEditingProduct({
                              ...editingProduct,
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
                              setEditingProduct({
                                ...editingProduct,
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
                {editingProduct.availabilityType === 'custom' && (
                  <div className="space-y-2.5 pt-2 border-t border-gray-200 animate-in fade-in">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[11px] font-bold text-gray-600 mb-1">
                          Available From (Start Date & Time)
                        </label>
                        <input
                          type="datetime-local"
                          value={editingProduct.availableFrom || ''}
                          onChange={(e) =>
                            setEditingProduct({
                              ...editingProduct,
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
                          value={editingProduct.availableUntil || ''}
                          onChange={(e) =>
                            setEditingProduct({
                              ...editingProduct,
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
                              setEditingProduct({
                                ...editingProduct,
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
                      ⚠️ When this available time is over, the package will automatically be expired and cannot be purchased.
                    </p>
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2 cursor-pointer pt-1 font-bold text-gray-700">
                <input
                  type="checkbox"
                  checked={editingProduct.active ?? true}
                  onChange={(e) =>
                    setEditingProduct({ ...editingProduct, active: e.target.checked })
                  }
                  className="rounded text-[#0a9f35] w-4 h-4"
                />
                <span>Active & Visible in Store</span>
              </label>

              <div className="pt-3 flex justify-end gap-2 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => {
                    setAddProductOpen(false);
                    setEditingProduct(null);
                  }}
                  className="px-4 py-2 border border-gray-200 rounded-xl text-gray-700 font-bold hover:bg-gray-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-black cursor-pointer shadow-sm"
                >
                  {saving ? 'Saving...' : editingProduct.id ? 'Save Changes' : 'Add to Store'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================= MODAL 2: STORE ORDERS & CUSTOMER PHONE LOGS ================= */}
      {ordersModalOpen && (
        <div className="fixed inset-0 z-50 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900">
          <div className="w-full h-full bg-white p-5 sm:p-8 flex flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-gray-200 pb-3">
              <div>
                <h4 className="text-lg font-black text-gray-900">Store Orders — {currentStore.name}</h4>
                <p className="text-xs text-gray-500">
                  Customer phone numbers used to buy, products purchased, and payment status.
                </p>
              </div>
              <button
                onClick={() => setOrdersModalOpen(false)}
                className="p-1 text-gray-400 hover:text-black cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1 my-3">
              {storeOrders.length === 0 ? (
                <div className="text-center py-12 text-gray-400 text-xs">
                  No orders placed in this store yet. When customers buy packages from this store, transactions will appear here in real-time.
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="bg-gray-50 border-b border-gray-200 text-gray-500 uppercase tracking-wider font-extrabold sticky top-0">
                    <tr>
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Product Bought</th>
                      <th className="py-2.5 px-3">Recipient Phone</th>
                      <th className="py-2.5 px-3">Payer Phone</th>
                      <th className="py-2.5 px-3">Amount</th>
                      <th className="py-2.5 px-3">Payment Status</th>
                      <th className="py-2.5 px-3">M-Pesa Ref</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 font-medium">
                    {storeOrders.map((ord) => {
                      const isComplete = ord.status === 'completed';
                      return (
                        <tr key={ord.id} className="hover:bg-gray-50/80">
                          <td className="py-2.5 px-3 whitespace-nowrap text-gray-500">
                            {ord.createdAt?.seconds
                              ? new Date(ord.createdAt.seconds * 1000).toLocaleDateString()
                              : 'Recent'}
                          </td>
                          <td className="py-2.5 px-3 font-bold text-gray-900">{ord.bundleName}</td>
                          <td className="py-2.5 px-3 font-mono text-emerald-800 font-bold">{maskPhoneNumber(ord.recipientPhone)}</td>
                          <td className="py-2.5 px-3 font-mono text-gray-700">{maskPhoneNumber(ord.payerPhone)}</td>
                          <td className="py-2.5 px-3 font-black text-gray-900">KSh {ord.amount}</td>
                          <td className="py-2.5 px-3">
                            <span
                              className={`px-2 py-0.5 rounded-full font-bold text-[10px] uppercase ${
                                isComplete
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : ord.status === 'pending'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-red-100 text-red-800'
                              }`}
                            >
                              {ord.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-mono text-gray-800 font-bold">{ord.mpesaRef || (ord.status === 'completed' ? ord.id : 'Pending')}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            <div className="border-t border-gray-100 pt-3 flex justify-end">
              <button
                onClick={() => setOrdersModalOpen(false)}
                className="px-4 py-1.5 bg-gray-900 text-white rounded-lg text-xs font-bold hover:bg-black cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 3: STORE INVENTORY & DELETE PRODUCTS ================= */}
      {manageStoreOpen && (
        <div className="fixed inset-0 z-50 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900">
          <div className="w-full h-full bg-white p-5 sm:p-8 flex flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-gray-200 pb-3">
              <div>
                <h4 className="text-lg font-black text-gray-900">Store Inventory — {currentStore.name}</h4>
                <p className="text-xs text-gray-500">Manage and delete products listed exclusively on this store.</p>
              </div>
              <button
                onClick={() => setManageStoreOpen(false)}
                className="p-1 text-gray-400 hover:text-black cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1 my-3">
              {storeBundles.length === 0 ? (
                <div className="text-center py-12 text-gray-400 text-xs">
                  Zero products in this store. Click "Add Product" to create your first package.
                </div>
              ) : (
                <div className="space-y-2">
                  {storeBundles.map((b) => {
                    const baseCommission = Number(b.commission ?? 0);
                    const ownerEarning = Math.round(((baseCommission * commissionSharePercent) / 100) * 100) / 100;
                    return (
                    <div
                      key={b.id}
                      className="flex items-center justify-between p-3 rounded-xl border border-gray-200 bg-gray-50/70"
                    >
                      <div>
                        <div className="font-extrabold text-sm text-gray-900">{b.name}</div>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 mt-0.5 tabular-nums">
                          <span>{b.networkName}</span>
                          <span>•</span>
                          <span>{b.validity}</span>
                          <span>•</span>
                          <span className="font-bold text-gray-800">KSh {b.price.toLocaleString()}</span>
                          <span>•</span>
                          <span className="text-slate-700 font-semibold">
                            Admin Comm: KSh {baseCommission.toLocaleString()}
                          </span>
                          <span>•</span>
                          <span className={isPaidSubscriptionPlan ? 'font-bold text-emerald-700' : 'font-bold text-amber-700'}>
                            You Earn: KSh {ownerEarning.toLocaleString()} ({commissionSharePercent}%)
                          </span>
                          {b.tag && (
                            <span className="text-emerald-700 text-[11px] font-semibold">
                              · {b.tag}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setManageStoreOpen(false);
                            handleOpenEditProduct(b);
                          }}
                          className="p-2 text-gray-700 hover:text-emerald-700 hover:bg-emerald-50 rounded-lg cursor-pointer transition-colors"
                          title="Edit product package details"
                        >
                          <Edit2 className="w-4 h-4" />
                        </button>
                        <button
                          onClick={async () => {
                            if (confirm(`Delete "${b.name}" from ${currentStore.name}?`)) {
                              try {
                                await deleteBundle(b.id);
                                onShowToast(`Deleted "${b.name}" from store.`);
                              } catch (err: any) {
                                onShowToast('Delete error: ' + err.message);
                              }
                            }
                          }}
                          className="p-2 text-red-600 hover:bg-red-50 rounded-lg cursor-pointer transition-colors"
                          title="Delete product from store"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="border-t border-gray-100 pt-3 flex justify-between items-center">
              <button
                onClick={() => {
                  setManageStoreOpen(false);
                  handleOpenAddProduct();
                }}
                className="px-3 py-1.5 bg-[#0a9f35] text-white rounded-lg text-xs font-bold hover:bg-[#087e2a] cursor-pointer"
              >
                + Add Another Product
              </button>
              <button
                onClick={() => setManageStoreOpen(false)}
                className="px-4 py-1.5 bg-gray-900 text-white rounded-lg text-xs font-bold hover:bg-black cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 4: STORE SETTINGS, DOCUMENTS & THEME ================= */}
      {storeSettingsOpen && (
        <div className="fixed inset-0 z-50 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900 animate-in fade-in">
          <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-lg font-black text-gray-900 flex items-center gap-2">
                  <Settings className="w-5 h-5 text-[#0a9f35]" />
                  <span>Store Details, Documents & Theme</span>
                </h4>
                <p className="text-xs text-gray-500">
                  Redownload your official store payment receipt & registration documents, choose your customer theme, and update store settings.
                </p>
              </div>
              <button
                onClick={() => setStoreSettingsOpen(false)}
                className="p-1.5 text-gray-400 hover:text-black rounded-lg hover:bg-gray-100 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* SECTION 1: OFFICIAL STORE DOCUMENTS & INVOICES (REDOWNLOAD) */}
            <div className="bg-gradient-to-r from-emerald-50 via-teal-50 to-indigo-50 border border-emerald-200/90 rounded-2xl p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-emerald-200/60 pb-2.5">
                <div>
                  <div className="font-black text-gray-900 text-sm flex items-center gap-2">
                    <FileCheck2 className="w-4 h-4 text-emerald-700" />
                    <span>Official Store Documents & Invoices</span>
                  </div>
                  <div className="text-[11px] text-gray-600 mt-0.5 flex flex-wrap items-center gap-2">
                    <span>Store No: <strong className="font-mono text-emerald-950 font-black">{currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase())}</strong></span>
                    <span>•</span>
                    <span>Plan: <strong className="text-gray-800">{currentStore.subscription?.planName || currentStore.subscription?.plan || 'Starter Store'}</strong></span>
                    <span>•</span>
                    <span>Link: <strong className="font-mono text-emerald-800 font-bold">?store={currentStore.slug}</strong></span>
                  </div>
                </div>
                <span className="text-[10px] font-black uppercase tracking-wider bg-emerald-600 text-white px-2.5 py-0.5 rounded-full self-start sm:self-auto shadow-2xs">
                  {currentStore.subscription?.status === 'active' || currentStore.active ? 'Active & Verified' : 'Registered'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-0.5">
                {/* 1. Redownload Payment Receipt PDF */}
                <button
                  type="button"
                  onClick={handleDownloadPaymentReceipt}
                  className="p-3 bg-white border border-emerald-300 hover:border-emerald-500 rounded-xl text-left hover:bg-emerald-50/70 transition-all cursor-pointer shadow-2xs group flex items-start justify-between gap-2"
                >
                  <div className="space-y-0.5">
                    <div className="font-extrabold text-xs text-emerald-950 flex items-center gap-1.5">
                      <Receipt className="w-3.5 h-3.5 text-emerald-600" />
                      <span>1. Payment Receipt</span>
                    </div>
                    <p className="text-[10px] text-gray-500 leading-tight">
                      Official M-Pesa receipt with QR code & status
                    </p>
                  </div>
                  <Download className="w-4 h-4 text-emerald-600 group-hover:scale-110 transition-transform shrink-0 mt-0.5" />
                </button>

                {/* 2. Redownload Store Details PDF */}
                <button
                  type="button"
                  onClick={handleDownloadStoreDetails}
                  className="p-3 bg-white border border-indigo-300 hover:border-indigo-500 rounded-xl text-left hover:bg-indigo-50/70 transition-all cursor-pointer shadow-2xs group flex items-start justify-between gap-2"
                >
                  <div className="space-y-0.5">
                    <div className="font-extrabold text-xs text-indigo-950 flex items-center gap-1.5">
                      <FileText className="w-3.5 h-3.5 text-indigo-600" />
                      <span>2. Store Certificate</span>
                    </div>
                    <p className="text-[10px] text-gray-500 leading-tight">
                      Official registration certificate with QR code
                    </p>
                  </div>
                  <Download className="w-4 h-4 text-indigo-600 group-hover:scale-110 transition-transform shrink-0 mt-0.5" />
                </button>

                {/* 3. View & Download Store QR Code */}
                <button
                  type="button"
                  onClick={() => handleOpenStoreQrModal('store')}
                  className="p-3 bg-white border border-sky-300 hover:border-sky-500 rounded-xl text-left hover:bg-sky-50/70 transition-all cursor-pointer shadow-2xs group flex items-start justify-between gap-2"
                >
                  <div className="space-y-0.5">
                    <div className="font-extrabold text-xs text-sky-950 flex items-center gap-1.5">
                      <QrCode className="w-3.5 h-3.5 text-sky-600" />
                      <span>3. Store QR Code</span>
                    </div>
                    <p className="text-[10px] text-gray-500 leading-tight">
                      High-res PNG image & scan preview
                    </p>
                  </div>
                  <Download className="w-4 h-4 text-sky-600 group-hover:scale-110 transition-transform shrink-0 mt-0.5" />
                </button>
              </div>

              <div className="pt-2 border-t border-emerald-200/70 flex flex-col sm:flex-row gap-2">
                <button
                  type="button"
                  onClick={handleResendAllAccountAndStoreDocsEmail}
                  disabled={resendingAccountAndStoreDocs}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-extrabold cursor-pointer disabled:opacity-60 shadow-2xs"
                >
                  <Mail className="w-3.5 h-3.5" />
                  <span>
                    {resendingAccountAndStoreDocs
                      ? 'Generating PDFs & Sending...'
                      : 'Resend All Account & Store PDFs to Email'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={handleSendDailySalesEmailNow}
                  disabled={sendingDailySalesEmail}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-extrabold cursor-pointer disabled:opacity-60 shadow-2xs"
                >
                  <TrendingUp className="w-3.5 h-3.5 text-emerald-400" />
                  <span>
                    {sendingDailySalesEmail ? 'Sending Report...' : "Email Today's Sales & Commission Report"}
                  </span>
                </button>
              </div>
            </div>

            {/* SECTION 2: STORE THEME PICKER (VISIBLE TO ALL CUSTOMERS) */}
            <div className="bg-gray-50 border border-gray-200 rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="font-black text-gray-900 text-sm flex items-center gap-2">
                  <Palette className="w-4 h-4 text-purple-600" />
                  <span>Storefront Theme (Visible to All Customers)</span>
                </div>
                <span className="text-[10px] font-bold text-gray-500">
                  Select your store's style
                </span>
              </div>
              <p className="text-[11px] text-gray-600">
                Choose the color palette for your store. The theme you select here will be immediately active and visible to all customers visiting your store.
              </p>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 pt-1">
                {STORE_THEME_LIST.map((th) => {
                  const isSelected = editTheme === th.id;
                  return (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() => setEditTheme(th.id)}
                      className={`p-2.5 rounded-xl text-left border transition-all cursor-pointer flex flex-col justify-between ${
                        isSelected
                          ? 'bg-white border-2 shadow-sm ring-2 ring-emerald-500/25'
                          : 'bg-white/80 border-gray-200 hover:border-gray-300 hover:bg-white'
                      }`}
                      style={{ borderColor: isSelected ? th.primaryColor : undefined }}
                    >
                      <div
                        className="w-full h-3 rounded-md mb-2 shadow-2xs border border-gray-300"
                        style={{ background: th.gradientPreview }}
                      />
                      <div>
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-extrabold text-[11px] text-gray-900 truncate">{th.name}</span>
                          {isSelected && (
                            <span
                              className="w-3.5 h-3.5 rounded-full flex items-center justify-center text-white text-[9px] font-black shrink-0"
                              style={{ backgroundColor: th.primaryColor }}
                            >
                              ✓
                            </span>
                          )}
                        </div>
                        <div className="text-[9px] text-gray-400 font-semibold truncate">{th.badge}</div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Theme Preview & Action Bar */}
              <div className="pt-2 border-t border-gray-200/70 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="text-gray-500 font-bold text-[11px]">Selected Store Theme:</span>
                  <span
                    className={`px-2.5 py-1 rounded-md font-black text-[11px] shadow-2xs ${
                      editTheme === 'white'
                        ? 'bg-white text-gray-900 border border-gray-300'
                        : 'text-white'
                    }`}
                    style={editTheme === 'white' ? undefined : { backgroundColor: getStoreTheme(editTheme).primaryColor }}
                  >
                    {getStoreTheme(editTheme).name}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      if (!currentStore) return;
                      setSavingSettings(true);
                      try {
                        await updateStore(currentStore.id, { theme: editTheme });
                        onShowToast(`Store theme successfully updated to ${getStoreTheme(editTheme).name}!`);
                      } catch (err: any) {
                        onShowToast('Theme update failed: ' + err.message);
                      } finally {
                        setSavingSettings(false);
                      }
                    }}
                    disabled={savingSettings}
                    className="px-3.5 py-1.5 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white font-black text-xs shadow-xs cursor-pointer disabled:opacity-50 transition-colors"
                  >
                    {savingSettings ? 'Saving...' : `Apply ${getStoreTheme(editTheme).name} Theme`}
                  </button>
                </div>
              </div>
            </div>

            <form onSubmit={handleSaveStoreSettings} className="space-y-4 text-xs">
              {/* Store Logo Uploader */}
              <div className="p-3.5 rounded-xl border border-gray-200 bg-gray-50/70 space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="font-bold text-gray-800">Store Logo (Optional)</label>
                  <span className="text-[10px] text-gray-500">PNG, JPG, WEBP • Max 2MB</span>
                </div>
                <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                  {sanitizeSafeCatalogOrImageUrl(editStoreLogoUrl) ? (
                    <img
                      src={sanitizeSafeCatalogOrImageUrl(editStoreLogoUrl)}
                      alt={editStoreName || 'Store Logo'}
                      className="w-14 h-14 rounded-2xl object-cover border border-gray-200 bg-white shrink-0 shadow-xs"
                    />
                  ) : (
                    <div className={`w-14 h-14 rounded-2xl ${storeTheme.iconBoxBg} border ${storeTheme.iconBoxBorder} flex items-center justify-center ${storeTheme.iconBoxColor} shrink-0`}>
                      <StoreIcon className="w-6 h-6" />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white hover:bg-emerald-50 border border-gray-300 text-gray-800 font-bold text-xs cursor-pointer transition-colors">
                      <Upload className="w-3.5 h-3.5 text-[#0a9f35]" />
                      <span>{uploadingStoreLogo ? 'Loading...' : editStoreLogoUrl ? 'Change Logo' : 'Upload Logo'}</span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        onChange={handleStoreLogoUpload}
                        className="hidden"
                      />
                    </label>
                    {editStoreLogoUrl && (
                      <button
                        type="button"
                        onClick={handleRemoveStoreLogo}
                        className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 font-bold text-xs cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="block font-bold text-gray-700">Store Visible Name *</label>
                  <span className="text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full">
                    OTP Required to Rename
                  </span>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    required
                    value={editStoreName}
                    onChange={(e) => {
                      setEditStoreName(e.target.value);
                      if (storeNameOtpStep === 'otp') {
                        setStoreNameOtpStep('input');
                        setStoreNameOtpCode('');
                      }
                      setStoreNameOtpError(null);
                    }}
                    className="flex-1 px-3 py-2 border border-gray-300 rounded-xl font-bold focus:outline-none focus:border-[#0a9f35]"
                  />
                  {editStoreName.trim() !== (currentStore.name || '').trim() && storeNameOtpStep === 'input' && (
                    <button
                      type="button"
                      disabled={sendingStoreNameOtp || !editStoreName.trim()}
                      onClick={() => handleRequestStoreNameOtp(editStoreName)}
                      className="px-3 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:bg-gray-300 text-white font-black text-[11px] whitespace-nowrap cursor-pointer"
                    >
                      {sendingStoreNameOtp ? 'Sending OTP...' : 'Send Rename OTP'}
                    </button>
                  )}
                </div>

                {storeNameOtpError && (
                  <div className="text-[11px] font-bold text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-1.5">
                    {storeNameOtpError}
                  </div>
                )}

                {storeNameOtpStep === 'otp' && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 space-y-2">
                    <div className="text-[11px] text-amber-900 font-bold">
                      Enter the 6-digit OTP sent to {storeNameOtpEmail || 'your email'} to confirm renaming store to &quot;{pendingRenameValue}&quot;:
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        value={storeNameOtpCode}
                        onChange={(e) => setStoreNameOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="6-digit OTP"
                        className="w-36 px-3 py-1.5 border border-amber-300 bg-white rounded-lg font-mono font-black text-sm tracking-widest text-center focus:outline-none focus:border-amber-600"
                      />
                      <button
                        type="button"
                        disabled={verifyingStoreNameOtp || storeNameOtpCode.replace(/\D/g, '').length !== 6}
                        onClick={handleVerifyStoreNameOtp}
                        className="px-3 py-1.5 rounded-lg bg-[#0a9f35] hover:bg-[#088a2d] disabled:bg-gray-300 text-white font-black text-[11px] cursor-pointer"
                      >
                        {verifyingStoreNameOtp ? 'Verifying...' : 'Verify OTP & Update Name'}
                      </button>
                      <button
                        type="button"
                        disabled={sendingStoreNameOtp}
                        onClick={() => handleRequestStoreNameOtp(pendingRenameValue)}
                        className="px-2.5 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 font-bold text-[11px] cursor-pointer"
                      >
                        {sendingStoreNameOtp ? 'Sending...' : 'Resend'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setStoreNameOtpStep('input');
                          setStoreNameOtpCode('');
                          setEditStoreName(currentStore.name || '');
                        }}
                        className="px-2.5 py-1.5 rounded-lg text-gray-600 hover:text-gray-900 font-bold text-[11px] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Store Contact Phone *</label>
                  <input
                    type="text"
                    required
                    value={editContactPhone}
                    onChange={(e) => setEditContactPhone(e.target.value)}
                    placeholder="e.g. 07******78"
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl font-bold focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Store Contact Email</label>
                  <input
                    type="email"
                    value={editContactEmail}
                    onChange={(e) => setEditContactEmail(e.target.value)}
                    placeholder="e.g. store@example.com"
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl font-bold focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>
              </div>

              {isOwner && onOpenAccountSettings && (
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div>
                    <div className="font-extrabold text-slate-900 text-xs">
                      Account Login Email & Phone Number
                    </div>
                    <div className="text-[11px] text-slate-600 mt-0.5 font-mono">
                      Login: <strong>{userProfile?.email || currentStore.ownerEmail}</strong>
                      {userProfile?.phone ? ` • Phone: ${maskPhoneNumber(userProfile.phone)}` : ''}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setStoreSettingsOpen(false);
                        onOpenAccountSettings();
                      }}
                      className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-black text-white font-bold text-[11px] shrink-0 cursor-pointer transition-colors"
                    >
                      Change Login Email / Phone
                    </button>
                    {onOpenCredentialsSettings && (
                      <button
                        type="button"
                        onClick={() => {
                          setStoreSettingsOpen(false);
                          onOpenCredentialsSettings();
                        }}
                        className="px-3 py-1.5 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-[11px] shrink-0 cursor-pointer transition-colors"
                      >
                        STK Credentials
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Payment Methods Section */}
              <div className="border border-emerald-100 bg-emerald-50/50 rounded-xl p-3.5 space-y-3">
                <div className="font-extrabold text-emerald-950 flex items-center gap-1.5">
                  <CreditCard className="w-4 h-4 text-[#0a9f35]" />
                  <span>Manual Payment Options</span>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Payment Method Type</label>
                  <select
                    value={editPaymentType}
                    onChange={(e) => setEditPaymentType(e.target.value as ManualPaymentType)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl bg-white font-bold"
                  >
                    <option value="paybill">Paybill Only (Business Number & Account)</option>
                    <option value="till">Buy Goods Till Number Only</option>
                    <option value="both">Both Paybill and Till Number</option>
                  </select>
                </div>

                {(editPaymentType === 'paybill' || editPaymentType === 'both') && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <div>
                      <label className="block font-bold text-gray-700 mb-1">Paybill Business Number *</label>
                      <input
                        type="text"
                        required={editPaymentType === 'paybill' || editPaymentType === 'both'}
                        value={editPaybill}
                        onChange={(e) => setEditPaybill(e.target.value)}
                        placeholder="e.g. 1446558"
                        className="w-full px-3 py-2 border border-gray-300 rounded-xl bg-white font-bold"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-gray-700 mb-1">Account Number *</label>
                      <input
                        type="text"
                        required={editPaymentType === 'paybill' || editPaymentType === 'both'}
                        value={editAccount}
                        onChange={(e) => setEditAccount(e.target.value)}
                        placeholder="e.g. 12345678"
                        className="w-full px-3 py-2 border border-gray-300 rounded-xl bg-white font-bold"
                      />
                    </div>
                  </div>
                )}

                {(editPaymentType === 'till' || editPaymentType === 'both') && (
                  <div className="pt-1">
                    <label className="block font-bold text-gray-700 mb-1">Till Number (Buy Goods) *</label>
                    <input
                      type="text"
                      required={editPaymentType === 'till' || editPaymentType === 'both'}
                      value={editTill}
                      onChange={(e) => setEditTill(e.target.value)}
                      placeholder="e.g. 987654"
                      className="w-full px-3 py-2 border border-gray-300 rounded-xl bg-white font-bold"
                    />
                  </div>
                )}
              </div>

              {/* SECTION: Catalog & WhatsApp Community Buttons */}
              <div className="border border-blue-100 bg-blue-50/40 rounded-xl p-3.5 space-y-3">
                <div className="font-extrabold text-gray-900 flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <FileText className="w-4 h-4 text-emerald-600" />
                    <span>Store Catalog & WhatsApp (Footer Buttons)</span>
                  </div>
                  <span className="text-[10px] text-gray-500 font-normal">Optional</span>
                </div>
                <p className="text-[11px] text-gray-600 leading-relaxed">
                  Upload a store catalog and add WhatsApp support links. These buttons will appear at the footer of your store for customers to download and contact you.
                </p>

                {/* 1. Catalog Upload */}
                <div className="bg-white p-3 rounded-xl border border-gray-200 space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="font-bold text-gray-800 flex items-center gap-1.5">
                      <FileDown className="w-3.5 h-3.5 text-[#0a9f35]" />
                      <span>Upload Store Catalog (PDF, JPEG, PNG)</span>
                    </label>
                    {editCatalogUrl && (
                      <span className="text-[10px] font-black uppercase text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
                        Catalog Active
                      </span>
                    )}
                  </div>

                  {editCatalogUrl ? (
                    <div className="flex items-center justify-between p-2 rounded-lg bg-gray-50 border border-gray-200">
                      <div className="flex items-center gap-2 overflow-hidden">
                        <FileText className="w-4 h-4 text-[#0a9f35] flex-shrink-0" />
                        <span className="font-bold text-gray-900 truncate max-w-[200px]" title={editCatalogFileName || 'catalog'}>
                          {editCatalogFileName || 'Store Catalog'}
                        </span>
                        <span className="text-[10px] uppercase font-bold text-gray-400">
                          {editCatalogFileType || 'FILE'}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        {sanitizeSafeCatalogOrImageUrl(editCatalogUrl) && (
                          <a
                            href={sanitizeSafeCatalogOrImageUrl(editCatalogUrl)}
                            download={editCatalogFileName || `${editStoreName || 'store'}-catalog`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 rounded bg-[#0a9f35] text-white font-bold text-[11px] hover:bg-[#087e2a] transition-colors"
                          >
                            Preview
                          </a>
                        )}
                        <button
                          type="button"
                          onClick={handleRemoveCatalog}
                          className="p-1 text-red-600 hover:bg-red-50 rounded cursor-pointer"
                          title="Remove catalog"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <label className="flex flex-col items-center justify-center p-4 border-2 border-dashed border-gray-300 rounded-xl hover:border-[#0a9f35] hover:bg-emerald-50/30 transition-all cursor-pointer">
                        <Upload className="w-6 h-6 text-gray-400 mb-1" />
                        <span className="font-bold text-gray-700 text-xs">
                          {uploadingCatalog ? 'Reading catalog file...' : 'Choose PDF, JPEG, or PNG catalog file'}
                        </span>
                        <span className="text-[10px] text-gray-400 mt-0.5">Maximum size: 10MB</span>
                        <input
                          type="file"
                          accept=".pdf,.png,.jpg,.jpeg"
                          onChange={handleCatalogUpload}
                          disabled={uploadingCatalog}
                          className="hidden"
                        />
                      </label>
                    </div>
                  )}
                  <p className="text-[10px] text-gray-500">
                    Customers visiting your store will see a <strong>"Catalog"</strong> download button at the footer.
                  </p>
                </div>

                {/* 2. WhatsApp Support Number */}
                <div className="bg-white p-3 rounded-xl border border-gray-200 space-y-1.5">
                  <label className="font-bold text-gray-800 flex items-center gap-1.5">
                    <MessageCircle className="w-3.5 h-3.5 text-[#25D366]" />
                    <span>WhatsApp Support Number</span>
                  </label>
                  <input
                    type="tel"
                    value={editWhatsappNumber}
                    onChange={(e) => setEditWhatsappNumber(e.target.value)}
                    placeholder="e.g. 07******78 or 25471*****78"
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl font-bold focus:outline-none focus:border-[#25D366]"
                  />
                  <p className="text-[10px] text-gray-500">
                    Enables a <strong>"Chat on WhatsApp"</strong> direct chat button at the footer of your store.
                  </p>
                </div>

                {/* 3. WhatsApp Channel or Group Link */}
                <div className="bg-white p-3 rounded-xl border border-gray-200 space-y-1.5">
                  <label className="font-bold text-gray-800 flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-emerald-700" />
                    <span>WhatsApp Channel or Group Invite Link</span>
                  </label>
                  <input
                    type="url"
                    value={editWhatsappGroupLink}
                    onChange={(e) => setEditWhatsappGroupLink(e.target.value)}
                    placeholder="e.g. https://chat.whatsapp.com/... or https://whatsapp.com/channel/..."
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl font-bold focus:outline-none focus:border-[#0a9f35]"
                  />
                  <p className="text-[10px] text-gray-500">
                    Enables a <strong>"Join our chanel or group and stay updated"</strong> button at the footer of your store.
                  </p>
                </div>
              </div>

              <div className="pt-2 flex justify-end gap-2 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => setStoreSettingsOpen(false)}
                  className="px-4 py-2 border border-gray-200 rounded-xl text-gray-700 font-bold hover:bg-gray-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="px-5 py-2 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-black cursor-pointer shadow-xs disabled:opacity-50"
                >
                  {savingSettings ? 'Saving Settings...' : 'Save Store Details & Theme'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================= MODAL 5: STORE TEAM & DELEGATED PERMISSIONS ================= */}
      {teamModalOpen && (
        <div className="fixed inset-0 z-50 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900 animate-in fade-in">
          <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 flex flex-col overflow-hidden">
            <div className="flex items-start justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-xl font-black text-gray-900 flex items-center gap-2">
                  <ShieldCheck className="w-6 h-6 text-indigo-600" />
                  <span>Store Team & Delegated Permissions</span>
                </h4>
                <p className="text-xs text-gray-500 mt-0.5">
                  Store Owner is the <strong>Store Administrator</strong> by default. Add and manage store-scoped team members (Agents, Operation Managers, and Support Staff).
                </p>
              </div>
              <button
                onClick={() => setTeamModalOpen(false)}
                className="p-1.5 text-gray-400 hover:text-black rounded-lg hover:bg-gray-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-indigo-50/70 border border-indigo-200/80 rounded-2xl p-3.5">
              <div>
                <span className="text-xs font-black text-indigo-950 block">Store Access Scope: {currentStore.name}</span>
                <span className="text-[11px] text-indigo-700">
                  All team members added here are strictly limited to managing this store alone with zero access to platform super admin settings.
                </span>
              </div>
              <button
                type="button"
                onClick={handleOpenAddStaff}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-extrabold text-xs shadow-sm cursor-pointer shrink-0"
              >
                <UserPlus className="w-4 h-4" />
                <span>+ Add Team Member</span>
              </button>
            </div>

            <div className="overflow-y-auto flex-1 space-y-3 pr-1">
              {/* PRIMARY STORE OWNER (STORE ADMINISTRATOR BY DEFAULT) */}
              <div className="p-4 rounded-2xl border-2 border-emerald-500/40 bg-emerald-50/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-black text-sm text-gray-900">
                      {currentStore.ownerEmail.split('@')[0] || currentStore.name}
                    </span>
                    <span className="text-[9px] font-black uppercase tracking-wider bg-emerald-600 text-white px-2 py-0.5 rounded-full shadow-2xs">
                      Store Administrator (Owner)
                    </span>
                    <span className="text-[9px] font-extrabold uppercase bg-emerald-100 text-emerald-800 px-2 py-0.5 rounded-full border border-emerald-300">
                      Default Primary Admin
                    </span>
                  </div>
                  <div className="text-xs text-gray-600 font-mono mt-1">
                    {currentStore.ownerEmail} • Phone: {currentStore.contactPhone}
                  </div>
                  <div className="text-[10px] text-emerald-800 font-semibold mt-1.5 flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                    <span>Full Store Administration Access: Products, Orders, Ledger, and Staff Delegation.</span>
                  </div>
                </div>

                <div className="text-[11px] font-mono font-bold text-emerald-700 bg-white px-3 py-1.5 rounded-xl border border-emerald-200 self-start sm:self-auto">
                  Owner Account
                </div>
              </div>

              {/* DELEGATED STORE STAFF LIST */}
              {storeStaff.length === 0 ? (
                <div className="text-center py-10 bg-gray-50 border border-dashed border-gray-200 rounded-2xl text-xs text-gray-500 space-y-2">
                  <Users className="w-8 h-8 text-gray-400 mx-auto" />
                  <div className="font-bold text-gray-700">No delegated team members yet.</div>
                  <p className="max-w-md mx-auto text-[11px] text-gray-400">
                    You can add your store agents, operation managers, or customer support staff to help manage this store.
                  </p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <span className="text-[11px] font-black uppercase text-gray-400 tracking-wider block">
                    Delegated Store Staff ({storeStaff.length}):
                  </span>

                  {storeStaff.map((staff) => (
                    <div
                      key={staff.id}
                      className="p-3.5 rounded-2xl border border-gray-200 bg-white hover:border-gray-300 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-2xs"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="font-black text-sm text-gray-900">{staff.name}</span>
                          <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-indigo-100 text-indigo-800 border border-indigo-200">
                            {staff.roleTitle || staff.role}
                          </span>
                        </div>
                        <div className="text-xs text-gray-500 font-mono">
                          {staff.email} {staff.phone ? `• ${maskPhoneNumber(staff.phone)}` : ''}
                        </div>

                        {/* Granular Active Permissions Badges */}
                        <div className="flex flex-wrap gap-1 pt-1">
                          {staff.permissions.manage_bundles && (
                            <span className="text-[9px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 px-1.5 py-0.2 rounded">
                              ✓ Bundles
                            </span>
                          )}
                          {staff.permissions.manage_orders && (
                            <span className="text-[9px] font-bold bg-blue-50 text-blue-800 border border-blue-200 px-1.5 py-0.2 rounded">
                              ✓ Orders
                            </span>
                          )}
                          {staff.permissions.view_transactions && (
                            <span className="text-[9px] font-bold bg-purple-50 text-purple-800 border border-purple-200 px-1.5 py-0.2 rounded">
                              ✓ Ledger
                            </span>
                          )}
                          {staff.permissions.manage_catalog && (
                            <span className="text-[9px] font-bold bg-sky-50 text-sky-800 border border-sky-200 px-1.5 py-0.2 rounded">
                              ✓ Catalog
                            </span>
                          )}
                          {staff.permissions.edit_store_settings && (
                            <span className="text-[9px] font-bold bg-amber-50 text-amber-800 border border-amber-200 px-1.5 py-0.2 rounded">
                              ✓ Settings
                            </span>
                          )}
                          {staff.permissions.manage_roles_permissions && (
                            <span className="text-[9px] font-bold bg-rose-50 text-rose-800 border border-rose-200 px-1.5 py-0.2 rounded">
                              ✓ Staff Delegation
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 self-end sm:self-auto">
                        <button
                          type="button"
                          onClick={() => handleOpenEditStaff(staff)}
                          className="px-2.5 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-100 text-gray-700 font-bold text-xs flex items-center gap-1 cursor-pointer"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteStaffMember(staff.id, staff.name)}
                          className="p-1.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-600 cursor-pointer"
                          title="Remove team member"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="border-t border-gray-100 pt-3 flex justify-between items-center text-xs">
              <span className="text-gray-400">
                Staff members added can log in with their email and manage {currentStore.name}.
              </span>
              <button
                type="button"
                onClick={() => setTeamModalOpen(false)}
                className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-black text-white font-bold cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL 6: ADD / EDIT STORE STAFF MEMBER ================= */}
      {addStaffModalOpen && (
        <div className="fixed inset-0 z-60 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900 animate-in fade-in">
          <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div>
                <h4 className="text-lg font-black text-gray-900">
                  {editingStaff ? `Edit Team Member — ${editingStaff.name}` : `Add Team Member to ${currentStore.name}`}
                </h4>
                <p className="text-xs text-gray-500">
                  Assign a store role and customize granular store-scoped permissions.
                </p>
              </div>
              <button
                onClick={() => {
                  setAddStaffModalOpen(false);
                  setEditingStaff(null);
                }}
                className="p-1 text-gray-400 hover:text-black cursor-pointer rounded-lg hover:bg-gray-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveStaffMember} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-bold text-gray-700 mb-1">Full Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. John Kamau"
                  value={staffName}
                  onChange={(e) => setStaffName(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl font-bold focus:outline-none focus:border-indigo-600"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">Email Address *</label>
                  <input
                    type="email"
                    required
                    placeholder="e.g. agent@example.com"
                    value={staffEmail}
                    onChange={(e) => setStaffEmail(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl font-mono focus:outline-none focus:border-indigo-600"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">Phone Number</label>
                  <input
                    type="tel"
                    placeholder="e.g. 07******78"
                    value={staffPhone}
                    onChange={(e) => setStaffPhone(e.target.value)}
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl font-mono focus:outline-none focus:border-indigo-600"
                  />
                </div>
              </div>

              {/* Role Selection */}
              <div>
                <label className="block font-bold text-gray-700 mb-1">Store Role Preset</label>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: 'operation_manager' as StoreStaffRole, label: 'Operation Manager', desc: 'Manages products, orders, sales stats & catalog' },
                    { id: 'agent' as StoreStaffRole, label: 'Store Agent', desc: 'Fulfills orders & manages store packages' },
                    { id: 'support' as StoreStaffRole, label: 'Customer Support', desc: 'Fulfills customer orders & views phone logs' },
                    { id: 'store_admin' as StoreStaffRole, label: 'Co-Administrator', desc: 'Full co-admin rights for this store' },
                  ].map((r) => {
                    const isSelected = staffRole === r.id;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => {
                          setStaffRole(r.id);
                          setStaffPermissions(DEFAULT_STAFF_PERMISSIONS[r.id]);
                        }}
                        className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                          isSelected
                            ? 'border-indigo-600 bg-indigo-50 text-indigo-950 ring-2 ring-indigo-500'
                            : 'border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100'
                        }`}
                      >
                        <div className="font-bold text-xs">{r.label}</div>
                        <div className="text-[10px] text-gray-500 mt-0.5 leading-tight">{r.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Granular Permissions Checkboxes */}
              <div className="bg-gray-50 border border-gray-200 rounded-2xl p-3.5 space-y-2">
                <span className="text-[11px] font-black uppercase text-gray-600 block">
                  Granular Permissions (Scoped Exclusively to {currentStore.name}):
                </span>

                <div className="space-y-1.5">
                  {[
                    { key: 'manage_bundles', label: 'Manage Bundles', desc: 'Create, edit pricing, schedule availability & delete packages' },
                    { key: 'manage_orders', label: 'Manage Orders', desc: 'View customer phone numbers, verify payments & fulfill orders' },
                    { key: 'view_transactions', label: 'View Ledger & Sales Stats', desc: 'Access today sales, total revenue, and transaction volume' },
                    { key: 'manage_catalog', label: 'Manage Store Catalog & WhatsApp', desc: 'Upload catalog flyer/PDF and manage WhatsApp links' },
                    { key: 'edit_store_settings', label: 'Edit Store Payment Info & Theme', desc: 'Update Till/Paybill numbers and customer theme' },
                    { key: 'manage_roles_permissions', label: 'Manage Store Staff & Team', desc: 'Add, edit, or remove other team members for this store' },
                  ].map((perm) => {
                    const pKey = perm.key as keyof StoreStaffPermissions;
                    return (
                      <label
                        key={perm.key}
                        className="flex items-center justify-between p-2 rounded-xl bg-white border border-gray-200/80 cursor-pointer hover:bg-indigo-50/40"
                      >
                        <div className="pr-2">
                          <div className="font-bold text-gray-900 text-xs">{perm.label}</div>
                          <div className="text-[10px] text-gray-500">{perm.desc}</div>
                        </div>
                        <input
                          type="checkbox"
                          checked={staffPermissions[pKey]}
                          onChange={(e) =>
                            setStaffPermissions({
                              ...staffPermissions,
                              [pKey]: e.target.checked,
                            })
                          }
                          className="w-4 h-4 rounded text-indigo-600 cursor-pointer"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="bg-amber-50 border border-amber-200 rounded-xl p-2.5 text-[10px] text-amber-900 leading-tight">
                <strong>Strict Isolation Notice:</strong> Permissions are strictly scoped to {currentStore.name}. Team members will never have access to platform super admin settings or other independent storefronts.
              </div>

              <div className="pt-2 flex justify-end gap-2 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => {
                    setAddStaffModalOpen(false);
                    setEditingStaff(null);
                  }}
                  className="px-4 py-2 border border-gray-200 rounded-xl text-gray-700 font-bold hover:bg-gray-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingStaff}
                  className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-black cursor-pointer shadow-sm"
                >
                  {savingStaff ? 'Saving...' : editingStaff ? 'Save Changes' : 'Add Team Member'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: STORE QR CODE & OFFICIAL STORE LICENSE MODAL */}
      {qrModalOpen && (
        <div className="fixed inset-0 z-70 w-full h-[100dvh] bg-white flex flex-col overflow-hidden text-gray-900 animate-in fade-in">
          <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-center text-sky-600">
                  <QrCode className="w-5 h-5" />
                </div>
                <div>
                  <h4 className="text-xl font-black text-gray-900 tracking-tight">
                    {qrModalTab === 'license' ? 'License Verification QR' : 'Storefront QR Code'}
                  </h4>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {qrModalTab === 'license'
                      ? `Scan to open ${currentStore.name} License Card`
                      : `Scan with any camera to open ${currentStore.name}`}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setQrModalOpen(false)}
                className="p-1.5 text-gray-400 hover:text-black hover:bg-gray-100 rounded-full cursor-pointer transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Segmented QR Type Switcher */}
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
              <button
                type="button"
                onClick={() => setQrModalTab('store')}
                className={`py-2 px-3 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  qrModalTab === 'store'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Storefront QR
              </button>
              <button
                type="button"
                onClick={() => setQrModalTab('license')}
                className={`py-2 px-3 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                  qrModalTab === 'license'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                License Verification QR
              </button>
            </div>

            {/* QR Card */}
            <div className="bg-gradient-to-b from-sky-50/50 to-white rounded-2xl p-5 border border-sky-100 flex flex-col items-center text-center space-y-3">
              <div className="p-3 bg-white rounded-2xl shadow-md border border-gray-200 inline-block">
                {generatingStoreQr ? (
                  <div className="w-44 h-44 flex items-center justify-center text-gray-400 text-xs font-bold animate-pulse">
                    Generating QR Code...
                  </div>
                ) : (qrModalTab === 'license' ? licenseQrDataUrl : storeQrDataUrl) ? (
                  <img
                    src={(qrModalTab === 'license' ? licenseQrDataUrl : storeQrDataUrl) || ''}
                    alt={`QR Code for ${currentStore.name}`}
                    className="w-44 h-44 rounded-xl object-contain"
                  />
                ) : (
                  <div className="w-44 h-44 flex items-center justify-center text-red-500 text-xs">
                    Failed to generate QR
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <div className="text-[11px] font-bold text-emerald-800">
                  {currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase())} · LIC-{currentStore.storeNumber || ('STORE-' + currentStore.id.slice(0, 6).toUpperCase())}
                </div>
                <h5 className="font-black text-base text-gray-900">{currentStore.name}</h5>
                <p className="text-xs text-gray-500 font-mono break-all max-w-sm">
                  {qrModalTab === 'license'
                    ? `${window.location.origin}/?license=${encodeURIComponent(currentStore.slug)}`
                    : `${window.location.origin}/?store=${currentStore.slug}`}
                </p>
              </div>

              <div className="text-[11px] text-gray-600 bg-white/80 border border-gray-200 rounded-xl px-3 py-2 max-w-sm">
                {qrModalTab === 'license'
                  ? `Scanning this License QR opens the Store & License Card showing ${currentStore.name}'s license details and masked sensitive credentials.`
                  : `Customers scanning this QR code are taken directly to ${currentStore.name} to browse and shop.`}
              </div>
            </div>

            {/* Public Customer Downloads: QR Code (PNG) & Official Store License (PDF) */}
            <div className="space-y-2">
              <span className="text-[11px] font-black uppercase text-gray-500 tracking-wider block">
                Download QR Code &amp; Official License
              </span>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {/* Download QR Image PNG */}
                {(qrModalTab === 'license' ? licenseQrDataUrl : storeQrDataUrl) && (
                  <a
                    href={(qrModalTab === 'license' ? licenseQrDataUrl : storeQrDataUrl) || ''}
                    download={
                      qrModalTab === 'license'
                        ? `LIC-${currentStore.storeNumber || currentStore.slug}_QR_Code.png`
                        : `${currentStore.storeNumber || currentStore.slug}_QR_Code.png`
                    }
                    className="p-3 bg-sky-50 border border-sky-200 hover:border-sky-300 rounded-xl text-left hover:bg-sky-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs font-bold text-sky-900">
                        {qrModalTab === 'license' ? 'License QR (PNG)' : 'Store QR (PNG)'}
                      </span>
                      <Download className="w-4 h-4 text-sky-600 group-hover:scale-110 transition-transform" />
                    </div>
                    <span className="text-[10px] text-gray-500 block">High-res scannable QR</span>
                  </a>
                )}

                {/* Download Official Store License PDF */}
                <button
                  type="button"
                  onClick={handleDownloadStoreLicense}
                  disabled={downloadingLicense}
                  className="p-3 bg-emerald-50 border border-emerald-200 hover:border-emerald-300 rounded-xl text-left hover:bg-emerald-100/70 transition-colors cursor-pointer group flex flex-col justify-between disabled:opacity-60"
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-xs font-bold text-emerald-900">Store License (PDF)</span>
                    <ShieldCheck className="w-4 h-4 text-emerald-600 group-hover:scale-110 transition-transform" />
                  </div>
                  <span className="text-[10px] text-gray-500 block">
                    {downloadingLicense ? 'Preparing PDF...' : 'Includes License QR'}
                  </span>
                </button>
              </div>

              {onOpenLicenseCard && (
                <button
                  type="button"
                  onClick={() => {
                    setQrModalOpen(false);
                    onOpenLicenseCard(currentStore.slug);
                  }}
                  className="w-full py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open Store &amp; License Verification Card</span>
                </button>
              )}

              {/* Owner / Staff / Admin Only Private Store Documents */}
              {(canEditStoreSettings || isAdmin) && (
                <div className="pt-2 border-t border-gray-100 space-y-1.5">
                  <span className="text-[10px] font-black uppercase text-gray-400 tracking-wider block">
                    Owner / Admin Only Documents
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={handleDownloadStoreDetails}
                      className="p-2.5 bg-indigo-50 border border-indigo-200 hover:border-indigo-300 rounded-xl text-left hover:bg-indigo-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[11px] font-bold text-indigo-900">Store Details (PDF)</span>
                        <Download className="w-3.5 h-3.5 text-indigo-600 group-hover:scale-110 transition-transform" />
                      </div>
                      <span className="text-[10px] text-gray-500 block">Owner registration record</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleDownloadPaymentReceipt}
                      className="p-2.5 bg-slate-50 border border-slate-200 hover:border-slate-300 rounded-xl text-left hover:bg-slate-100/70 transition-colors cursor-pointer group flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-[11px] font-bold text-slate-900">Payment Receipt</span>
                        <Download className="w-3.5 h-3.5 text-slate-600 group-hover:scale-110 transition-transform" />
                      </div>
                      <span className="text-[10px] text-gray-500 block">Subscription receipt</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Quick Actions Footer */}
            <div className="flex items-center justify-between gap-2 pt-3 border-t border-gray-100">
              <button
                type="button"
                onClick={() => {
                  const targetCopyUrl =
                    qrModalTab === 'license'
                      ? `${window.location.origin}/?license=${encodeURIComponent(currentStore.slug)}`
                      : `${window.location.origin}/?store=${currentStore.slug}`;
                  navigator.clipboard.writeText(targetCopyUrl);
                  onShowToast(
                    qrModalTab === 'license'
                      ? 'License verification link copied!'
                      : 'Store link copied to clipboard!'
                  );
                }}
                className="px-3.5 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:bg-gray-50 cursor-pointer flex items-center gap-1.5"
              >
                <Copy className="w-3.5 h-3.5 text-gray-500" />
                <span>{qrModalTab === 'license' ? 'Copy License Link' : 'Copy Store Link'}</span>
              </button>

              <button
                type="button"
                onClick={() => setQrModalOpen(false)}
                className="px-5 py-2 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL: RENEW SUBSCRIPTION VIA M-PESA STK PUSH ================= */}
      {renewModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4 text-gray-900 animate-in fade-in"
          onClick={(e) => {
            if (e.target === e.currentTarget && renewStatus !== 'waiting') {
              setRenewModalOpen(false);
              setRenewStatus('input');
              setRenewOrderId(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Renew or Upgrade Store Plan"
            className="relative w-full max-w-[440px] bg-white rounded-2xl border border-gray-200 shadow-2xl p-4 sm:p-5 space-y-3"
          >
            <div className="flex items-center justify-between border-b border-gray-100 pb-2.5">
              <div>
                <h4 className="text-base font-bold text-gray-900">Renew or Upgrade Store Plan</h4>
                <p className="text-xs text-gray-500">{currentStore.name} · M-Pesa Paybill STK Push</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (renewStatus === 'waiting' && renewOrderId) {
                    updateOrderStatus(renewOrderId, 'cancelled', undefined, 'Renewal cancelled by store owner').catch(() => {});
                  }
                  setRenewModalOpen(false);
                  setRenewStatus('input');
                  setRenewOrderId(null);
                }}
                className="p-1 text-gray-400 hover:text-black cursor-pointer rounded-lg hover:bg-gray-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {renewStatus === 'input' ? (
              <form onSubmit={handleDispatchRenewalStk} className="space-y-2.5 text-xs">
                {renewNotice && (
                  <div className="bg-red-50 border border-red-200 text-red-800 rounded-xl p-2 font-bold">
                    {renewNotice}
                  </div>
                )}
                {subscriptionPlans.length > 0 && (
                  <div>
                    <label className="block font-bold text-gray-700 mb-1">Select Subscription Package</label>
                    <select
                      value={renewPlanId || currentStore.subscription?.plan || subscriptionPlans.find((p) => p.active !== false)?.id || subscriptionPlans[0]?.id}
                      onChange={(e) => setRenewPlanId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-gray-300 bg-white font-bold text-xs focus:outline-none focus:border-[#0a9f35]"
                    >
                      {subscriptionPlans
                        .filter((pl) => pl.active !== false || pl.id === currentStore.subscription?.plan)
                        .map((pl) => {
                          const fee = Number(pl.price ?? 0);
                          return (
                            <option key={pl.id} value={pl.id}>
                              {pl.name} — {fee <= 0 ? 'FREE (KSh 0)' : `KSh ${fee.toLocaleString()}`} / {pl.period || 'month'} ({pl.durationDays || 30}d • {fee > 0 ? '100% Full Commission' : '50% Half Commission'})
                            </option>
                          );
                        })}
                    </select>
                  </div>
                )}

                {(() => {
                  const chosenId = renewPlanId || currentStore.subscription?.plan;
                  const chosenPlan = subscriptionPlans.find((p) => p.id === chosenId);
                  const chosenFee = Number(chosenPlan?.price ?? currentStore.subscription?.monthlyFee ?? currentStore.subscription?.price ?? 0);
                  return (
                    <>
                      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-2.5 flex items-center justify-between tabular-nums">
                        <span className="font-bold text-emerald-900">
                          {chosenFee > 0 ? `Plan Fee (Paybill ${paybillDisplayNumber}):` : 'Free Plan Renewal:'}
                        </span>
                        <span className="font-black text-base text-emerald-700">
                          KSh {chosenFee.toLocaleString()}
                        </span>
                      </div>

                      {chosenFee > 0 && (
                        <div>
                          <label className="block font-bold text-gray-700 mb-1">
                            M-Pesa Phone Number (Receives Paybill {paybillDisplayNumber} STK Push)
                          </label>
                          <input
                            type="tel"
                            required
                            value={renewPhone}
                            onChange={(e) => setRenewPhone(e.target.value)}
                            placeholder="e.g. 07******78 or 01******45"
                            className="w-full px-3 py-2 rounded-xl border border-gray-300 font-semibold text-sm focus:outline-none focus:border-[#0a9f35]"
                          />
                        </div>
                      )}

                      <div className="flex gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setRenewModalOpen(false)}
                          className="flex-1 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={renewing}
                          className="flex-2 py-2 px-4 rounded-xl bg-[#0a9f35] hover:bg-emerald-700 text-white font-black cursor-pointer disabled:opacity-60"
                        >
                          {renewing
                            ? 'Processing...'
                            : chosenFee > 0
                            ? 'Request STK Push & Activate'
                            : 'Activate Free Plan'}
                        </button>
                      </div>
                    </>
                  );
                })()}
              </form>
            ) : (
              <div className="text-center py-3 space-y-3">
                <div className="mx-auto w-12 h-12 rounded-full border-4 border-emerald-200 border-t-[#0a9f35] animate-spin" />
                <div className="space-y-1">
                  <div className="text-sm font-black text-gray-900">
                    STK Push Sent to {maskPhoneNumber(renewPhone)}
                  </div>
                  <div className="text-xs text-gray-600">
                    Paybill Number: <strong className="font-mono">{paybillDisplayNumber}</strong> (Waiting for M-Pesa callback confirmation)
                  </div>
                  {renewOffline ? (
                    <p className="text-xs text-amber-700 font-bold bg-amber-50 border border-amber-200 rounded-lg px-2 py-1">
                      Internet offline — will automatically verify with Safaricom when reconnected.
                    </p>
                  ) : (
                    <p className="text-xs text-emerald-700 font-bold">
                      Enter your M-Pesa PIN on your phone ({renewTimer}s remaining)
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    disabled={renewCheckingSafaricom || !renewOrderId}
                    onClick={async () => {
                      if (!renewOrderId) return;
                      setRenewCheckingSafaricom(true);
                      try {
                        const rec = await apiReconcilePayment({
                          orderId: renewOrderId,
                          checkoutRequestId: renewCheckoutId || undefined,
                          mode: 'paybill',
                        });
                        if (rec.normalizedStatus === 'completed' && rec.callbackConfirmed && rec.mpesaRef) {
                          onShowToast(`Payment confirmed by Safaricom (${rec.mpesaRef})!`);
                        } else if (rec.normalizedStatus === 'insufficient_funds' || rec.normalizedStatus === 'cancelled' || rec.normalizedStatus === 'failed') {
                          resolvePendingStkCheckout(renewOrderId, renewCheckoutId);
                          setRenewNotice(rec.failureMessage || 'Payment was not completed on M-Pesa.');
                          setRenewStatus('input');
                          setRenewOrderId(null);
                        } else {
                          onShowToast('Safaricom still waiting for PIN confirmation.');
                        }
                      } catch (err: any) {
                        onShowToast(err?.message || 'Unable to verify with Safaricom right now.');
                      } finally {
                        setRenewCheckingSafaricom(false);
                      }
                    }}
                    className="px-4 py-2 rounded-xl bg-[#0a9f35] hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                  >
                    {renewCheckingSafaricom ? 'Checking Safaricom...' : 'I Have Paid — Verify'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (renewOrderId) {
                        resolvePendingStkCheckout(renewOrderId, renewCheckoutId);
                        updateOrderStatus(renewOrderId, 'cancelled', undefined, 'Renewal STK cancelled by user').catch(() => {});
                      }
                      setRenewNotice('❌ Renewal payment has been cancelled by user.');
                      setRenewStatus('input');
                      setRenewOrderId(null);
                    }}
                    className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-700 cursor-pointer"
                  >
                    Cancel &amp; Change Number
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ================= STORE OWNER WALLET & M-PESA WITHDRAWAL MODAL ================= */}
      {walletModalOpen && (isOwner || isStoreAdmin) && (() => {
        const availableBalance = Number(myWallet?.availableBalance ?? myWallet?.balance ?? 0);
        const totalCredited = Number(myWallet?.totalCredited ?? 0);
        const pendingPayout = Number(myWallet?.pendingWithdrawal ?? 0);
        const totalWithdrawn = Number(myWallet?.totalWithdrawn ?? 0);
        const effectiveShare = Number(myWallet?.commissionSharePercent ?? commissionSharePercent);
        const effectiveFee = Number(myWallet?.subscriptionFee ?? currentPlanFee);
        const effectivePlanName = myWallet?.subscriptionPlanName || currentPlanName;
        const isPaidTier = effectiveShare >= 100 || effectiveFee > 0;
        const firstPaidPlan = subscriptionPlans.find((p) => Number(p.price) > 0);
        const filteredProducts = storeBundles.filter((b) => {
          const q = walletCommissionSearch.trim().toLowerCase();
          if (!q) return true;
          return (
            String(b.name || '').toLowerCase().includes(q) ||
            String(b.networkName || '').toLowerCase().includes(q) ||
            String(b.validity || '').toLowerCase().includes(q)
          );
        });
        const filteredTxs = walletTxs.filter((tx) => {
          if (walletHistoryFilter === 'all') return true;
          return tx.type === walletHistoryFilter;
        });

        return (
          <div className="fixed inset-0 z-75 w-full h-[100dvh] bg-white flex flex-col overflow-hidden animate-in fade-in">
            <div className="w-full h-full bg-white p-5 sm:p-8 space-y-5 overflow-y-auto text-slate-900">
              {/* Header */}
              <div className="flex items-start justify-between gap-3 pb-3.5 border-b border-slate-200">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-[#0a9f35] shrink-0">
                    <Wallet className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight truncate">
                      Store Commission Wallet
                    </h3>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 tabular-nums mt-0.5">
                      <span>{currentStore.name}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-medium text-slate-700">
                        {effectivePlanName} ({effectiveShare}% payout)
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Min withdrawal KSh 10</span>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleSendDailySalesEmailNow}
                    disabled={sendingDailySalesEmail}
                    className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-bold cursor-pointer disabled:opacity-60 transition-colors"
                    title="Email Today's Sales & Commission Report"
                  >
                    <Mail className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="hidden sm:inline">
                      {sendingDailySalesEmail ? 'Sending...' : 'Email Daily Report'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={loadMyWallet}
                    disabled={loadingWallet}
                    className="p-2 min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 cursor-pointer transition-colors"
                    title="Refresh wallet balance"
                    aria-label="Refresh wallet balance"
                  >
                    <RefreshCw className={`w-4 h-4 ${loadingWallet ? 'animate-spin text-[#0a9f35]' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setWalletModalOpen(false)}
                    className="p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-xl cursor-pointer transition-colors"
                    aria-label="Close wallet"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              {/* 4 Core Wallet Balance Metrics (Always Visible on Open) */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
                <div className="p-3.5 rounded-xl bg-emerald-50/80 border border-emerald-200">
                  <div className="text-xs font-semibold text-emerald-800">Available to Withdraw</div>
                  <div className="text-lg sm:text-xl font-black text-[#0a9f35] mt-1">
                    {loadingWallet && !myWallet ? '...' : `KSh ${availableBalance.toLocaleString()}`}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-xs font-semibold text-slate-600">Total Credit</div>
                  <div className="text-lg sm:text-xl font-black text-slate-900 mt-1">
                    {loadingWallet && !myWallet ? '...' : `KSh ${totalCredited.toLocaleString()}`}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200">
                  <div className="text-xs font-semibold text-amber-800">Pending Payout</div>
                  <div className="text-lg sm:text-xl font-black text-amber-700 mt-1">
                    {loadingWallet && !myWallet ? '...' : `KSh ${pendingPayout.toLocaleString()}`}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="text-xs font-semibold text-slate-600">Total Withdrawn</div>
                  <div className="text-lg sm:text-xl font-black text-slate-900 mt-1">
                    {loadingWallet && !myWallet ? '...' : `KSh ${totalWithdrawn.toLocaleString()}`}
                  </div>
                </div>
              </div>

              {/* 3 Primary Wallet Action Buttons */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setWithdrawNotice(null);
                    setWalletView((prev) => (prev === 'withdraw' ? 'overview' : 'withdraw'));
                  }}
                  className={`min-h-[44px] px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 border transition-colors cursor-pointer whitespace-nowrap ${
                    walletView === 'withdraw'
                      ? 'bg-[#087e2a] text-white border-[#087e2a] ring-2 ring-emerald-500/30'
                      : 'bg-[#0a9f35] hover:bg-[#087e2a] text-white border-[#0a9f35]'
                  }`}
                >
                  <ArrowUpRight className="w-4 h-4 shrink-0" />
                  <span>Withdraw</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setWalletView((prev) => (prev === 'commissions' ? 'overview' : 'commissions'))
                  }
                  className={`min-h-[44px] px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 border transition-colors cursor-pointer whitespace-nowrap ${
                    walletView === 'commissions'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white hover:bg-slate-50 text-slate-800 border-slate-300'
                  }`}
                >
                  <Percent className="w-4 h-4 shrink-0" />
                  <span>Products Commission Rate</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setWalletView((prev) => (prev === 'history' ? 'overview' : 'history'))
                  }
                  className={`min-h-[44px] px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 border transition-colors cursor-pointer whitespace-nowrap ${
                    walletView === 'history'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white hover:bg-slate-50 text-slate-800 border-slate-300'
                  }`}
                >
                  <History className="w-4 h-4 shrink-0" />
                  <span>Wallet History</span>
                </button>
              </div>

              {withdrawNotice && (
                <div
                  className={`p-3 rounded-xl border text-xs font-semibold ${
                    withdrawNotice.type === 'success'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-800'
                  }`}
                >
                  {withdrawNotice.text}
                </div>
              )}

              {/* VIEW 0: CLEAN OVERVIEW WHEN WALLET FIRST OPENS */}
              {walletView === 'overview' && (
                <div className="pt-1 space-y-3">
                  <div
                    className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 tabular-nums ${
                      isPaidTier
                        ? 'bg-emerald-50/60 border-emerald-200 text-slate-800'
                        : 'bg-amber-50/60 border-amber-200 text-slate-800'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="text-xs font-bold text-slate-900">
                        {isPaidTier
                          ? `${effectivePlanName} · 100% Full Commission Active`
                          : `${effectivePlanName} (KSh 0) · 50% Commission Rate`}
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        {isPaidTier
                          ? 'Every completed order in your store automatically credits 100% of the product commission into Available to Withdraw.'
                          : 'Free stores earn 50% of each product’s Super Admin commission per completed sale. Upgrade to any paid plan to receive 100%.'}
                      </p>
                    </div>
                    {!isPaidTier && firstPaidPlan && (
                      <button
                        type="button"
                        onClick={() => {
                          setWalletModalOpen(false);
                          openUpgradeOrRenewModal(firstPaidPlan.id);
                        }}
                        className="min-h-[40px] px-4 py-2 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-bold whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Upgrade for 100%
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* VIEW 1: WITHDRAW FORM (MOBILE NUMBER + AMOUNT + WITHDRAW BUTTON) */}
              {walletView === 'withdraw' && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setWithdrawNotice(null);
                    const amt = Number(withdrawAmount);
                    if (!Number.isFinite(amt) || amt < 10) {
                      setWithdrawNotice({
                        type: 'error',
                        text: 'Minimum withdrawal amount is KSh 10.',
                      });
                      return;
                    }
                    if (amt > availableBalance) {
                      setWithdrawNotice({
                        type: 'error',
                        text: `Amount exceeds your available balance (KSh ${availableBalance.toLocaleString()}).`,
                      });
                      return;
                    }
                    if (!withdrawPhone.trim()) {
                      setWithdrawNotice({
                        type: 'error',
                        text: 'Enter a valid M-Pesa mobile number to receive the payout.',
                      });
                      return;
                    }
                    setSubmittingWithdraw(true);
                    try {
                      const res = await apiRequestWalletWithdrawal({
                        amount: amt,
                        phone: withdrawPhone.trim(),
                        note: withdrawNote.trim() || undefined,
                      });
                      const okMsg =
                        res.message ||
                        `Withdrawal of KSh ${amt.toLocaleString()} initiated to ${withdrawPhone.trim()}.`;
                      onShowToast(okMsg);
                      setWithdrawNotice({ type: 'success', text: okMsg });
                      setWithdrawAmount('');
                      setWithdrawNote('');
                      await loadMyWallet();
                    } catch (err: any) {
                      setWithdrawNotice({
                        type: 'error',
                        text: err?.message || 'Withdrawal request could not be submitted.',
                      });
                    } finally {
                      setSubmittingWithdraw(false);
                    }
                  }}
                  className="p-4 sm:p-5 rounded-xl bg-slate-50 border border-slate-200 space-y-4"
                >
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200">
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">Withdraw to M-Pesa</h4>
                      <p className="text-xs text-slate-500 tabular-nums">
                        Available: KSh {availableBalance.toLocaleString()} · Minimum KSh 10
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setWalletView('overview')}
                      className="text-xs font-semibold text-slate-500 hover:text-slate-900 cursor-pointer"
                    >
                      Close
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-bold text-slate-700 mb-1.5">
                        Mobile Number
                      </label>
                      <input
                        type="tel"
                        required
                        value={withdrawPhone}
                        onChange={(e) => setWithdrawPhone(e.target.value)}
                        placeholder="0712345678 or 254712345678"
                        className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-sm font-mono font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-[#0a9f35]"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="block text-xs font-bold text-slate-700">
                          Amount to Withdraw (KSh)
                        </label>
                        {availableBalance >= 10 && (
                          <button
                            type="button"
                            onClick={() => setWithdrawAmount(String(availableBalance))}
                            className="text-[11px] font-bold text-[#0a9f35] hover:underline cursor-pointer tabular-nums"
                          >
                            Use Max (KSh {availableBalance.toLocaleString()})
                          </button>
                        )}
                      </div>
                      <input
                        type="number"
                        min={10}
                        step="any"
                        required
                        value={withdrawAmount}
                        onChange={(e) => setWithdrawAmount(e.target.value)}
                        placeholder="Minimum 10"
                        className="w-full min-h-[44px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-sm font-bold tabular-nums text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-[#0a9f35]"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                      Note (Optional)
                    </label>
                    <input
                      type="text"
                      value={withdrawNote}
                      onChange={(e) => setWithdrawNote(e.target.value)}
                      placeholder="e.g. Store payout"
                      className="w-full min-h-[42px] px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-[#0a9f35]"
                    />
                  </div>

                  {availableBalance < 10 && (
                    <p className="text-xs text-amber-800 font-medium tabular-nums">
                      You need at least KSh 10 in Available to Withdraw to initiate a payout.
                    </p>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setWalletView('overview')}
                      className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={submittingWithdraw || availableBalance < 10}
                      className="min-h-[44px] px-6 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-sm font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      {submittingWithdraw ? 'Initiating Withdrawal...' : 'Withdraw'}
                    </button>
                  </div>
                </form>
              )}

              {/* VIEW 2: PRODUCTS COMMISSION RATE */}
              {walletView === 'commissions' && (
                <div className="space-y-3 pt-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-bold text-slate-900">Products Commission Rate</h4>
                      <p className="text-xs text-slate-500 tabular-nums">
                        Commission set by Super Admin · Your store receives {effectiveShare}% ({isPaidTier ? 'Paid Plan' : 'Free KSh 0 Plan'})
                      </p>
                    </div>
                    <div className="relative w-full sm:w-56">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={walletCommissionSearch}
                        onChange={(e) => setWalletCommissionSearch(e.target.value)}
                        placeholder="Search products..."
                        className="w-full min-h-[38px] pl-8 pr-3 py-1.5 rounded-xl border border-slate-300 bg-white text-xs text-slate-900 focus:outline-none focus:border-[#0a9f35]"
                      />
                    </div>
                  </div>

                  {storeBundles.length === 0 ? (
                    <div className="p-6 rounded-xl border border-dashed border-slate-300 text-center space-y-2">
                      <p className="text-xs text-slate-500">No products are listed in this store yet.</p>
                      <button
                        type="button"
                        onClick={() => {
                          setWalletModalOpen(false);
                          handleOpenAddProduct();
                        }}
                        className="px-4 py-2 rounded-xl bg-[#0a9f35] text-white text-xs font-bold cursor-pointer"
                      >
                        Add First Product
                      </button>
                    </div>
                  ) : filteredProducts.length === 0 ? (
                    <div className="p-5 rounded-xl border border-dashed border-slate-300 text-center text-xs text-slate-500">
                      No products matched "{walletCommissionSearch}".
                    </div>
                  ) : (
                    <div className="border border-slate-200 rounded-xl overflow-x-auto">
                      <table className="w-full text-left text-xs tabular-nums">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                          <tr>
                            <th className="py-2.5 px-3">Product</th>
                            <th className="py-2.5 px-3 text-right">Price</th>
                            <th className="py-2.5 px-3 text-right">Product Commission</th>
                            <th className="py-2.5 px-3 text-right">Your Store Earns</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {filteredProducts.map((b) => {
                            const baseComm = Number(b.commission ?? 0);
                            const storeEarns = Math.round(((baseComm * effectiveShare) / 100) * 100) / 100;
                            return (
                              <tr key={b.id} className="bg-white hover:bg-slate-50/70">
                                <td className="py-2.5 px-3">
                                  <div className="font-semibold text-slate-900 truncate max-w-[190px]">
                                    {b.name}
                                  </div>
                                  <div className="text-[11px] text-slate-500">
                                    {b.networkName} · {b.validity}
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-right text-slate-700 font-medium">
                                  KSh {Number(b.price || 0).toLocaleString()}
                                </td>
                                <td className="py-2.5 px-3 text-right font-semibold text-slate-800">
                                  KSh {baseComm.toLocaleString()}
                                </td>
                                <td
                                  className={`py-2.5 px-3 text-right font-bold ${
                                    effectiveShare >= 100 ? 'text-[#0a9f35]' : 'text-amber-700'
                                  }`}
                                >
                                  KSh {storeEarns.toLocaleString()} ({effectiveShare}%)
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* VIEW 3: WALLET HISTORY */}
              {walletView === 'history' && (
                <div className="space-y-3 pt-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <h4 className="text-sm font-bold text-slate-900">Wallet History</h4>
                    <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl self-start sm:self-auto">
                      {[
                        { id: 'all' as const, label: 'All' },
                        { id: 'commission_credit' as const, label: 'Credits' },
                        { id: 'withdrawal_request' as const, label: 'Withdrawals' },
                      ].map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setWalletHistoryFilter(tab.id)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                            walletHistoryFilter === tab.id
                              ? 'bg-white text-slate-900 shadow-2xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {loadingWallet && walletTxs.length === 0 ? (
                    <div className="space-y-2">
                      {[1, 2, 3].map((idx) => (
                        <div key={idx} className="h-14 rounded-xl bg-slate-100 animate-pulse" />
                      ))}
                    </div>
                  ) : filteredTxs.length === 0 ? (
                    <div className="p-6 rounded-xl border border-dashed border-slate-300 text-center space-y-2">
                      <p className="text-xs text-slate-500">
                        {walletTxs.length === 0
                          ? 'No commission credits or withdrawal requests yet. Completed product sales automatically credit your wallet here.'
                          : 'No transactions in this filter.'}
                      </p>
                      {walletTxs.length > 0 && walletHistoryFilter !== 'all' && (
                        <button
                          type="button"
                          onClick={() => setWalletHistoryFilter('all')}
                          className="text-xs font-bold text-[#0a9f35] hover:underline cursor-pointer"
                        >
                          Show all transactions
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden tabular-nums">
                      {filteredTxs.map((tx) => {
                        const createdDate = tx.createdAt?.seconds
                          ? new Date(tx.createdAt.seconds * 1000).toLocaleString()
                          : 'Recent';
                        const isCredit = tx.type === 'commission_credit';
                        const statusText =
                          tx.status === 'paid'
                            ? 'Paid'
                            : tx.status === 'completed'
                            ? 'Completed'
                            : tx.status === 'pending'
                            ? 'Pending'
                            : 'Rejected';
                        const statusColor =
                          tx.status === 'paid' || tx.status === 'completed'
                            ? 'text-emerald-700'
                            : tx.status === 'pending'
                            ? 'text-amber-700'
                            : 'text-red-700';

                        return (
                          <div key={tx.id} className="p-3.5 bg-white flex items-center justify-between gap-3 text-xs">
                            <div className="flex items-start gap-2.5 min-w-0">
                              <div
                                className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                                  isCredit
                                    ? 'bg-emerald-50 text-[#0a9f35]'
                                    : 'bg-slate-100 text-slate-700'
                                }`}
                              >
                                {isCredit ? (
                                  <ArrowDownCircle className="w-4 h-4" />
                                ) : (
                                  <ArrowUpRight className="w-4 h-4" />
                                )}
                              </div>
                              <div className="min-w-0 space-y-0.5">
                                <div className="font-bold text-slate-900 truncate">
                                  {isCredit
                                    ? tx.offerName
                                      ? `Sale Commission · ${tx.offerName}`
                                      : `Commission Credit${tx.weekLabel ? ` · ${tx.weekLabel}` : ''}`
                                    : `M-Pesa Withdrawal · ${tx.phone || 'Phone'}`}
                                </div>
                                <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-1.5">
                                  <span>{createdDate}</span>
                                  {isCredit && tx.baseCommission != null && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span>
                                        Comm KSh {Number(tx.baseCommission).toLocaleString()} ({tx.commissionSharePercent ?? effectiveShare}%)
                                      </span>
                                    </>
                                  )}
                                  {tx.orderId && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="font-mono">Order #{String(tx.orderId).slice(-6)}</span>
                                    </>
                                  )}
                                  {tx.mpesaReceipt && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="font-mono text-emerald-700 font-semibold">
                                        {tx.mpesaReceipt}
                                      </span>
                                    </>
                                  )}
                                </div>
                                {tx.note && (
                                  <div className="text-[11px] text-slate-500 truncate">{tx.note}</div>
                                )}
                              </div>
                            </div>

                            <div className="text-right shrink-0">
                              <div
                                className={`font-extrabold text-sm ${
                                  isCredit ? 'text-[#0a9f35]' : 'text-slate-900'
                                }`}
                              >
                                {isCredit ? '+' : '-'}KSh {Number(tx.amount || 0).toLocaleString()}
                              </div>
                              <div className={`text-[11px] font-semibold mt-0.5 ${statusColor}`}>
                                {statusText}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
};
