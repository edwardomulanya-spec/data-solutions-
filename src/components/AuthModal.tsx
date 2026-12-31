import React, { useEffect, useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { emitTopNotification } from '../context/NotificationContext';
import {
  X,
  Store as StoreIcon,
  Phone,
  CreditCard,
  CheckCircle2,
  ChevronRight,
  ArrowLeft,
  Copy,
  ExternalLink,
  Sparkles,
  AlertCircle,
  Mail,
  Lock,
  FileText,
  Download,
  QrCode,
  Eye,
  EyeOff
} from 'lucide-react';
import { ManualPaymentType, StoreSubscriptionPlan, SubscriptionPlanItem } from '../types';
import { apiDeleteDoc, apiGetOrder, apiQueryCollection, apiSendEmailOtp, apiSendStoreDocumentsEmail, apiSetDoc, getBackendAuthHeaders, resolveApiUrl, SERVER_TIMESTAMP_SENTINEL } from '../lib/backendApi';
import { validateHarshPassword, getBrokenPasswordStrength } from '../lib/passwordPolicy';
import { cleanFirestoreData } from '../lib/firebase';
import { getAccountLookup, normalizeEmail, upsertAccountLookup } from '../lib/identityUtils';
import {
  generatePaymentReceiptPdf,
  generateStoreDetailsPdf,
  generatePaymentReceiptPdfWithQr,
  generateStoreDetailsPdfWithQr,
  generateStoreLicensePdfWithQr,
  getStoreLicenseData,
  generateQrCodeDataUrl,
  PaymentReceiptData,
  StoreDetailsData
} from '../lib/pdfGenerator';
import { OtpCodeCard } from './OtpCodeCard';
import { maskPhoneNumber } from '../lib/maskUtils';
import {
  trackPendingStkCheckout,
  resolvePendingStkCheckout,
  apiReconcilePayment,
} from '../lib/pendingReconciliation';

interface AuthModalProps {
  isOpen: boolean;
  initialMode?: 'signin' | 'signup';
  prefillEmail?: string | null;
  onClose: () => void;
  onShowToast: (msg: string) => void;
}

export const sanitizeDisplayError = (msg: string | null): string => {
  if (!msg) return '';
  const lower = String(msg).toLowerCase();
  if (lower.includes('existing_store_wrong_password:')) {
    const parts = msg.split(':');
    return parts.slice(2).join(':').trim() || 'Please enter your store password or sign in with Google to access your store.';
  }
  if (lower.includes('existing_auth_password_mismatch')) {
    return 'This email previously had an account with a different password. Enter your previous password, reset your password below, or sign in with Google to continue.';
  }
  if (lower.includes('unauthorized-domain') || lower.includes('unauthorized_domain')) {
    return msg.replace(/^UNAUTHORIZED_DOMAIN:\s*/i, '').trim() ||
      'This live domain is not authorized for sign-in yet. Add it to your Authentication Authorized domains list.';
  }
  if (
    lower.includes('invalid-credential') ||
    lower.includes('invalid credential') ||
    lower.includes('invalid login credentials') ||
    lower.includes('invalid_credentials') ||
    lower.includes('wrong-password') ||
    lower.includes('auth/invalid-credential') ||
    lower.includes('auth/wrong-password') ||
    lower.includes('error (auth/')
  ) {
    return 'Invalid credentials entered. Please check your email and password and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Please confirm your email address via the activation link sent to your inbox before signing in.';
  }
  if (lower.includes('already registered') || lower.includes('already exists')) {
    return 'This email address is already registered. Please sign in or reset your password.';
  }
  if (lower.includes('email_overwritten') || lower.includes('replaced on your account')) {
    return 'This email address has been replaced on your account. Please log in using your updated email address.';
  }
  if (lower.includes('account_not_found_or_deleted') || lower.includes('user-not-found') || lower.includes('auth/user-not-found')) {
    return 'No account exists for this email yet. Please fill in the form below to create your account and store.';
  }
  if (lower.includes('pending_activation')) {
    return 'Access Denied: Your store account is awaiting email confirmation. Please click the activation link sent to your email before logging in.';
  }
  if (lower.includes('email-already-in-use')) {
    return 'Please sign in with your password or Google to access the account linked to this email.';
  }
  if (lower.includes('weak-password')) {
    return 'Password is too weak. Use at least 8 characters combining uppercase, lowercase, numbers, and special characters.';
  }
  if (lower.includes('invalid-email')) {
    return 'Please enter a valid email address.';
  }
  if (lower.includes('user-disabled')) {
    return 'This account has been disabled. Please contact customer support.';
  }
  if (lower.includes('too-many-requests')) {
    return 'Too many login attempts. Please wait a moment and try again.';
  }
  if (lower.includes('network-request-failed')) {
    return 'Network connection issue. Please check your internet connection.';
  }
  if (lower.includes('popup-closed-by-user') || lower.includes('cancelled-popup-request')) {
    return '';
  }

  let clean = msg;
  clean = clean.replace(/FirebaseError:\s*/gi, '');
  clean = clean.replace(/Firebase:\s*/gi, '');
  clean = clean.replace(/Error\s*\(auth\/[a-zA-Z0-9-]+\)\.?/gi, 'Invalid credentials.');
  clean = clean.replace(/\(auth\/[a-zA-Z0-9-]+\)/gi, '');
  clean = clean.replace(/auth\/[a-zA-Z0-9-]+/gi, '');
  clean = clean.replace(/firebase/gi, 'system');
  clean = clean.replace(/firestore/gi, 'database');
  return clean.trim() || 'Invalid credentials entered. Please check your email and password and try again.';
};

const formatAuthError = (err: any): string => {
  if (!err) return 'Authentication failed. Please verify your credentials.';
  const raw = String(err?.code || err?.message || err);
  return sanitizeDisplayError(raw);
};

export const AuthModal: React.FC<AuthModalProps> = ({ isOpen, initialMode = 'signin', prefillEmail = null, onClose, onShowToast }) => {
  const {
    user,
    userProfile,
    signInWithEmail,
    initiateEmailLogin,
    initiateGoogleLoginOtp,
    verifyLoginOtp,
    cancelLoginOtp,
    sendAuthOtp,
    verifySignupOtp,
    resetPasswordWithOtp,
    signUpWithEmail,
  } = useAuth();
  const { stores, createStore, activateStoreSubscription, setActiveStoreSlug, subscriptionPlans, subscriptionPlansLoaded, checkIdentityAvailability, createOrder, updateOrderStatus, promoteOrderId } = useData();

  // Active plans configured dynamically by admin
  const activePlans: SubscriptionPlanItem[] = (subscriptionPlans || []).filter((p) => p.active !== false);

  // Mode: 'signin' | 'signup' | 'forgot_password'
  const [mode, setMode] = useState<'signin' | 'signup' | 'forgot_password'>(initialMode);

  // Signin fields + 6-digit Login OTP Challenge
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showSignInPassword, setShowSignInPassword] = useState(false);
  const [loginOtpState, setLoginOtpState] = useState<{
    challengeToken: string;
    maskedEmail: string;
    expiresInSeconds: number;
    senderEmail: string;
    email: string;
    method: 'password' | 'google';
  } | null>(null);
  const [loginOtpCode, setLoginOtpCode] = useState('');
  const [loginOtpResending, setLoginOtpResending] = useState(false);

  // Forgot password via 6-digit OTP
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotStep, setForgotStep] = useState<'email' | 'otp_reset' | 'done'>('email');
  const [forgotOtpMeta, setForgotOtpMeta] = useState<{
    maskedEmail: string;
    expiresInSeconds: number;
    senderEmail: string;
  } | null>(null);
  const [forgotOtpCode, setForgotOtpCode] = useState('');
  const [forgotNewPassword, setForgotNewPassword] = useState('');
  const [forgotConfirmPassword, setForgotConfirmPassword] = useState('');
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [forgotResending, setForgotResending] = useState(false);

  // Store Owner Signup fields + 6-Digit Email Verification OTP
  const [name, setName] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showRegPassword, setShowRegPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [storeName, setStoreName] = useState('');
  const [storeContactEmail, setStoreContactEmail] = useState('');
  const [storePhone, setStorePhone] = useState('');
  const [paymentType, setPaymentType] = useState<ManualPaymentType>('paybill');
  const [paybillNumber, setPaybillNumber] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [tillNumber, setTillNumber] = useState('');

  // Subscription & Email OTP Verification steps
  const [signupStep, setSignupStep] = useState<'details' | 'email_otp' | 'subscription' | 'created'>('details');
  const [signupOtpCode, setSignupOtpCode] = useState('');
  const [signupOtpMeta, setSignupOtpMeta] = useState<{
    maskedEmail: string;
    expiresInSeconds: number;
    senderEmail: string;
  } | null>(null);
  const [signupOtpVerifiedEmail, setSignupOtpVerifiedEmail] = useState<string>('');
  const [signupVerificationToken, setSignupVerificationToken] = useState<string | null>(null);
  const [signupOtpResending, setSignupOtpResending] = useState(false);
  const [createdStoreDocId, setCreatedStoreDocId] = useState<string>('');
  const [sendingStoreDocsEmail, setSendingStoreDocsEmail] = useState(false);
  const [storeDocsEmailedTo, setStoreDocsEmailedTo] = useState<string>('');

  const [selectedPlan, setSelectedPlan] = useState<StoreSubscriptionPlan>('');
  const [subPhone, setSubPhone] = useState('');
  const [subPaymentStatus, setSubPaymentStatus] = useState<'idle' | 'initiating' | 'waiting' | 'success'>('idle');
  const [subTimer, setSubTimer] = useState(180);
  const [subOrderId, setSubOrderId] = useState<string | null>(null);
  const [subCheckoutRequestId, setSubCheckoutRequestId] = useState('');
  const [subLiveGateway, setSubLiveGateway] = useState(false);
  const [paybillDisplayNumber, setPaybillDisplayNumber] = useState('1446558');

  useEffect(() => {
    if (activePlans.length === 0) return;
    if (!selectedPlan || !activePlans.some((p) => p.id === selectedPlan)) {
      const preferred = activePlans.find((p) => p.popular) || activePlans[0];
      if (preferred?.id) setSelectedPlan(preferred.id);
    }
  }, [activePlans, selectedPlan]);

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
  const pendingSubProvisionRef = React.useRef<{
    ownerUid: string;
    createdUser: any;
    cleanEmail: string;
    payerPhone: string;
    planInfo: SubscriptionPlanItem;
    planFee: number;
    planDuration: number;
  } | null>(null);
  const [createdStoreSlug, setCreatedStoreSlug] = useState('');

  // Created Store Notification & PDF attachments
  const [paymentReceiptDoc, setPaymentReceiptDoc] = useState<PaymentReceiptData | null>(null);
  const [storeDetailsDoc, setStoreDetailsDoc] = useState<StoreDetailsData | null>(null);
  const [storeQrCodeUrl, setStoreQrCodeUrl] = useState<string | null>(null);
  const [generatedStoreNumber, setGeneratedStoreNumber] = useState<string>('');
  const [activationDateDisplay, setActivationDateDisplay] = useState<string>('');
  const [expiryDateDisplay, setExpiryDateDisplay] = useState<string>('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [needsPasswordRecovery, setNeedsPasswordRecovery] = useState(false);
  const [recoveryResetSent, setRecoveryResetSent] = useState(false);

  const clearAllSensitiveFormFields = React.useCallback(() => {
    setEmail('');
    setPassword('');
    setShowSignInPassword(false);
    setLoginOtpState(null);
    setLoginOtpCode('');
    setForgotEmail('');
    setForgotStep('email');
    setForgotOtpMeta(null);
    setForgotOtpCode('');
    setForgotNewPassword('');
    setForgotConfirmPassword('');
    setShowForgotPassword(false);
    setName('');
    setRegPassword('');
    setConfirmPassword('');
    setShowRegPassword(false);
    setShowConfirmPassword(false);
    setStoreName('');
    setStoreContactEmail('');
    setStorePhone('');
    setPaymentType('paybill');
    setPaybillNumber('');
    setAccountNumber('');
    setTillNumber('');
    setSignupStep('details');
    setSignupOtpCode('');
    setSignupOtpMeta(null);
    setSignupOtpVerifiedEmail('');
    setSignupVerificationToken(null);
    setSubPhone('');
    setSubPaymentStatus('idle');
    setSubOrderId(null);
    setSubCheckoutRequestId('');
    setSubLiveGateway(false);
    pendingSubProvisionRef.current = null;
    setError(null);
    setLoginNotice(null);
    setNeedsPasswordRecovery(false);
    setRecoveryResetSent(false);
  }, []);

  const switchFormMode = React.useCallback(
    (nextMode: 'signin' | 'signup' | 'forgot_password') => {
      if (loginOtpState) {
        cancelLoginOtp().catch(() => {});
      }
      clearAllSensitiveFormFields();
      setMode(nextMode);
    },
    [clearAllSensitiveFormFields, cancelLoginOtp, loginOtpState]
  );

  const handleCloseAndClear = React.useCallback(() => {
    if (loginOtpState) {
      cancelLoginOtp().catch(() => {});
    }
    clearAllSensitiveFormFields();
    onClose();
  }, [clearAllSensitiveFormFields, cancelLoginOtp, loginOtpState, onClose]);

  // Reset all sensitive form fields whenever modal opens, closes, or unmounts
  useEffect(() => {
    if (isOpen) {
      clearAllSensitiveFormFields();
      setMode(initialMode);
      setStoreDocsEmailedTo('');
      setCreatedStoreDocId('');
      if (initialMode === 'signin' && prefillEmail) {
        const cleanPrefill = prefillEmail.trim().toLowerCase();
        if (cleanPrefill) {
          setEmail(cleanPrefill);
          setLoginNotice(`Ready to sign in with your updated email (${cleanPrefill}). Enter your password below.`);
        }
      } else if (user && initialMode === 'signup') {
        const signedInEmail = userProfile?.email || user.email || '';
        const signedInName = userProfile?.displayName || user.displayName || '';
        if (signedInEmail) setEmail(signedInEmail);
        if (signedInName) setName(signedInName);
      }
    } else {
      clearAllSensitiveFormFields();
    }
  }, [isOpen, initialMode, prefillEmail]);

  useEffect(() => {
    return () => {
      clearAllSensitiveFormFields();
    };
  }, [clearAllSensitiveFormFields]);

  // Surface any AuthModal error at the top of the system & auto-clear after 5 seconds
  useEffect(() => {
    if (!error) return;
    emitTopNotification(sanitizeDisplayError(error), 'error');
    const timer = setTimeout(() => {
      setError(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [error]);

  useEffect(() => {
    if (!loginNotice) return;
    emitTopNotification(loginNotice, 'info');
    const timer = setTimeout(() => {
      setLoginNotice(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [loginNotice]);

  const [subOffline, setSubOffline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );
  const [subCheckingSafaricom, setSubCheckingSafaricom] = useState(false);

  // Countdown & real-time M-Pesa STK polling for paid store subscription
  useEffect(() => {
    if (subPaymentStatus !== 'waiting' || !subOrderId) return;

    let isMounted = true;
    let pollCount = 0;
    let settled = false;
    setSubOffline(typeof navigator !== 'undefined' ? navigator.onLine === false : false);

    const timerInterval = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      setSubTimer((prev) => {
        if (prev <= 1) {
          clearInterval(timerInterval);
          if (!settled && isMounted) {
            apiReconcilePayment({
              orderId: subOrderId,
              checkoutRequestId: subCheckoutRequestId || undefined,
              mode: 'paybill',
              markDefinitiveFailure: true,
            })
              .then(async (rec) => {
                if (!isMounted || settled) return;
                if (rec.normalizedStatus === 'completed' && rec.callbackConfirmed && rec.mpesaRef) {
                  await completePaidProvisioning(rec.mpesaRef, rec.orderId);
                  return;
                }
                settled = true;
                resolvePendingStkCheckout(subOrderId, subCheckoutRequestId);
                updateOrderStatus(subOrderId, 'cancelled', undefined, rec.failureMessage || 'Subscription STK push timed out after 3 minutes').catch(() => {});
                setError(rec.failureMessage || 'M-Pesa subscription payment timed out after 3 minutes. If money was deducted, click Check Safaricom or wait for reconnection.');
                setSubPaymentStatus('idle');
                setSubOrderId(null);
              })
              .catch(() => {
                if (!isMounted || settled) return;
                settled = true;
                setError('Could not confirm payment status before timeout. Reconnect internet and try again or verify from your orders.');
                setSubPaymentStatus('idle');
                setSubOrderId(null);
              });
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    const completePaidProvisioning = async (confirmedReceipt: string, resolvedOrderId?: string) => {
      if (settled) return;
      settled = true;
      resolvePendingStkCheckout(subOrderId, subCheckoutRequestId);
      if (subOrderId && (resolvedOrderId || confirmedReceipt)) {
        promoteOrderId(subOrderId, resolvedOrderId || confirmedReceipt, {
          mpesaRef: confirmedReceipt,
          status: 'completed',
          callbackConfirmed: true,
        });
      }
      const ctx = pendingSubProvisionRef.current;
      if (!ctx) return;

      try {
        const baseSlug = storeName
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9]/g, '-')
          .replace(/-+/g, '-');
        const uniqueSlug = `${baseSlug}-${Math.floor(1000 + Math.random() * 9000)}`;
        const storeNumber = 'STORE-' + Math.floor(100000 + Math.random() * 900000);
        const now = new Date();
        const planExpires = new Date(Date.now() + ctx.planDuration * 24 * 60 * 60 * 1000).toISOString();
        const activationDateStr = now.toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const expiryDateStr = new Date(planExpires).toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric' });
        const fullStoreUrl = `${window.location.origin}/?store=${encodeURIComponent(uniqueSlug)}`;

        const storeDocId = await createStore({
          storeNumber,
          slug: uniqueSlug,
          name: storeName.trim(),
          ownerUid: ctx.ownerUid,
          ownerEmail: ctx.cleanEmail,
          contactEmail: storeContactEmail.trim() || ctx.cleanEmail,
          contactPhone: storePhone.trim(),
          verified: true,
          active: true,
          theme: 'white',
          paymentConfig: {
            type: paymentType,
            paybillNumber: paymentType === 'paybill' || paymentType === 'both' ? paybillNumber.trim() : undefined,
            accountNumber: paymentType === 'paybill' || paymentType === 'both' ? accountNumber.trim() : undefined,
            tillNumber: paymentType === 'till' || paymentType === 'both' ? tillNumber.trim() : undefined,
          },
          subscription: {
            plan: ctx.planInfo.id,
            planName: ctx.planInfo.name,
            status: 'active',
            expiresAt: planExpires,
            monthlyFee: ctx.planFee,
            durationDays: ctx.planDuration,
            paidAt: now.toISOString(),
            mpesaReceipt: confirmedReceipt,
          },
        });

        if (ctx.createdUser && !isSuperAdminIdentity(ctx.createdUser)) {
          try {
            await apiSetDoc(
              'users',
              ctx.ownerUid,
              cleanFirestoreData({
                uid: ctx.ownerUid,
                email: ctx.cleanEmail,
                authEmail: normalizeEmail(ctx.createdUser.email || ctx.cleanEmail),
                displayName: (name || storeName).trim(),
                status: 'approved',
                role: 'store_owner',
                accountIntent: 'store_owner',
                storeId: storeDocId,
                storeSlug: uniqueSlug,
                storeNumber,
                phone: storePhone.trim(),
                emailVerified: true,
                approvedAt: SERVER_TIMESTAMP_SENTINEL,
                updatedAt: SERVER_TIMESTAMP_SENTINEL,
              }),
              true
            );
            await upsertAccountLookup({
              uid: ctx.ownerUid,
              email: ctx.cleanEmail,
              authEmail: normalizeEmail(ctx.createdUser.email || ctx.cleanEmail),
              phone: storePhone.trim(),
            });
          } catch (usrErr) {
            console.warn('Store owner sync notice:', usrErr);
          }
        }

        await activateStoreSubscription(storeDocId, {
          plan: ctx.planInfo.id,
          planName: ctx.planInfo.name,
          status: 'active',
          monthlyFee: ctx.planFee,
          durationDays: ctx.planDuration,
          paidAt: now.toISOString(),
          expiresAt: planExpires,
          mpesaReceipt: confirmedReceipt,
        });

        setCreatedStoreSlug(uniqueSlug);
        setCreatedStoreDocId(storeDocId);
        setGeneratedStoreNumber(storeNumber);
        setActivationDateDisplay(activationDateStr);
        setExpiryDateDisplay(expiryDateStr);

        let storeQrDataUrl = '';
        try {
          storeQrDataUrl = await generateQrCodeDataUrl(fullStoreUrl);
          setStoreQrCodeUrl(storeQrDataUrl);
        } catch (qrErr) {
          console.warn('QR code generation notice:', qrErr);
        }

        const receiptDocPayload: PaymentReceiptData = {
          receiptNo: confirmedReceipt,
          storeName: storeName.trim(),
          storeNumber,
          ownerName: name || storeName.trim(),
          ownerEmail: ctx.cleanEmail,
          payerPhone: ctx.payerPhone,
          planName: ctx.planInfo.name,
          amount: ctx.planFee,
          paidAt: activationDateStr,
          expiresAt: expiryDateStr,
          storeUrl: fullStoreUrl,
          qrCodeDataUrl: storeQrDataUrl || undefined,
        };
        const detailsDocPayload: StoreDetailsData = {
          storeNumber,
          storeName: storeName.trim(),
          ownerName: name || storeName.trim(),
          storeUrl: fullStoreUrl,
          storeEmail: ctx.cleanEmail,
          contactPhone: storePhone.trim(),
          contactEmail: storeContactEmail.trim() || ctx.cleanEmail,
          activationDate: activationDateStr,
          expiryDate: expiryDateStr,
          planName: ctx.planInfo.name,
          qrCodeDataUrl: storeQrDataUrl || undefined,
        };

        setPaymentReceiptDoc(receiptDocPayload);
        setStoreDetailsDoc(detailsDocPayload);

        // Automatically generate and email Store Details PDF, License PDF, Receipt PDF & QR PNG
        dispatchCreatedStoreDocumentsEmail({
          storeId: storeDocId,
          storeSlug: uniqueSlug,
          storeNumber,
          storeName: storeName.trim(),
          ownerUid: ctx.ownerUid,
          ownerEmail: ctx.cleanEmail,
          contactEmail: storeContactEmail.trim() || ctx.cleanEmail,
          contactPhone: storePhone.trim(),
          planId: ctx.planInfo.id,
          planName: ctx.planInfo.name,
          planFee: ctx.planFee,
          planDuration: ctx.planDuration,
          paidAtIso: now.toISOString(),
          expiresAtIso: planExpires,
          receiptDoc: receiptDocPayload,
          detailsDoc: detailsDocPayload,
          qrDataUrl: storeQrDataUrl,
        }).catch(() => {});

        setActiveStoreSlug(uniqueSlug);
        const url = new URL(window.location.href);
        url.searchParams.set('store', uniqueSlug);
        window.history.pushState({}, '', url.toString());

        if (isMounted) {
          setSubPaymentStatus('success');
          setSignupStep('created');
          setSubOrderId(null);
          onShowToast(`Store ${storeNumber} is now ACTIVE! Documents emailed to ${ctx.cleanEmail}.`);
          setTimeout(() => {
            onClose();
          }, 2600);
        }
      } catch (err: any) {
        if (isMounted) {
          setError(err?.message || 'Payment confirmed, but store activation failed. Please contact support.');
          setSubPaymentStatus('idle');
        }
      }
    };

    const pollSubscriptionStatus = async () => {
      if (settled) return;
      pollCount += 1;
      try {
        const orderSnap = await apiGetOrder<{
          status?: string;
          mpesaRef?: string;
          failureMessage?: string;
          callbackConfirmed?: boolean;
        }>(subOrderId, subCheckoutRequestId || undefined).catch(() => null);
        if (orderSnap?.exists && orderSnap.order && isMounted && !settled) {
          const st = orderSnap.order.status;
          if (st === 'completed' && orderSnap.order.mpesaRef) {
            await completePaidProvisioning(orderSnap.order.mpesaRef, orderSnap.order.id);
            return;
          } else if (st === 'insufficient_funds') {
            settled = true;
            setError(`‼️ Insufficient funds on ${maskPhoneNumber(subPhone)} please top up to continue`);
            setSubPaymentStatus('idle');
            setSubOrderId(null);
            return;
          } else if (st === 'cancelled' || st === 'failed') {
            settled = true;
            const cancelMsg = orderSnap.order.failureMessage || `❌ Payment has been cancelled on ${maskPhoneNumber(subPhone)}.`;
            setError(cancelMsg);
            onShowToast(cancelMsg);
            setSubPaymentStatus('idle');
            setSubOrderId(null);
            return;
          }
        }

        const authHdrs = await getBackendAuthHeaders();
        const statusUrl = subCheckoutRequestId
          ? `/api/v1/payments/status/${subOrderId}?checkoutRequestId=${encodeURIComponent(subCheckoutRequestId)}`
          : `/api/v1/payments/status/${subOrderId}`;
        const res = await fetch(statusUrl, { headers: authHdrs });
        if (res.ok && isMounted && !settled) {
          const data = await res.json().catch(() => ({}));
          if (data.status === 'completed' && data.callbackConfirmed && data.mpesaRef) {
            await completePaidProvisioning(data.mpesaRef, data.orderId);
            return;
          } else if (data.status === 'insufficient_funds') {
            settled = true;
            await updateOrderStatus(subOrderId, 'insufficient_funds', undefined, 'Insufficient funds in M-Pesa account').catch(() => {});
            setError(`‼️ Insufficient funds on ${maskPhoneNumber(subPhone)} please top up to continue`);
            setSubPaymentStatus('idle');
            setSubOrderId(null);
            return;
          } else if (data.status === 'cancelled' || data.status === 'failed') {
            settled = true;
            const isCancel = data.status === 'cancelled';
            const failMsg =
              data.failureMessage ||
              (isCancel ? `❌ Payment has been cancelled on ${maskPhoneNumber(subPhone)}.` : `Payment could not be completed on ${maskPhoneNumber(subPhone)}.`);
            if (isCancel) {
              await updateOrderStatus(subOrderId, 'cancelled', undefined, failMsg).catch(() => {});
            }
            setError(failMsg);
            onShowToast(failMsg);
            setSubPaymentStatus('idle');
            setSubOrderId(null);
            return;
          }
        }

        if (subLiveGateway && subCheckoutRequestId && pollCount >= 12 && pollCount % 6 === 0) {
          const qRes = await fetch(
            `/api/v1/payments/query-stk/${encodeURIComponent(subCheckoutRequestId)}?mode=paybill&orderId=${encodeURIComponent(subOrderId)}`,
            { headers: authHdrs }
          );
          if (qRes.ok && isMounted && !settled) {
            const qData = await qRes.json().catch(() => ({}));
            if (qData.liveQuery) {
              if (qData.normalizedStatus === 'completed' && qData.callbackConfirmed && qData.mpesaRef) {
                await completePaidProvisioning(qData.mpesaRef, qData.orderId);
              } else if (qData.normalizedStatus === 'insufficient_funds') {
                settled = true;
                await updateOrderStatus(subOrderId, 'insufficient_funds', undefined, qData.failureMessage).catch(() => {});
                setError(`‼️ Insufficient funds on ${maskPhoneNumber(subPhone)} please top up to continue`);
                setSubPaymentStatus('idle');
                setSubOrderId(null);
              } else if (qData.normalizedStatus === 'cancelled' || qData.normalizedStatus === 'failed') {
                settled = true;
                const failMsg =
                  qData.failureMessage ||
                  (qData.normalizedStatus === 'failed'
                    ? `Payment failed on ${maskPhoneNumber(subPhone)}.`
                    : `❌ Payment has been cancelled on ${maskPhoneNumber(subPhone)}.`);
                await updateOrderStatus(
                  subOrderId,
                  qData.normalizedStatus === 'failed' ? 'failed' : 'cancelled',
                  undefined,
                  failMsg
                ).catch(() => {});
                setError(failMsg);
                onShowToast(failMsg);
                setSubPaymentStatus('idle');
                setSubOrderId(null);
              }
            }
          }
        }
      } catch {
        // Polling network tolerance
      }
    };

    const handleSubOnline = () => {
      if (!isMounted || settled) return;
      setSubOffline(false);
      apiReconcilePayment({
        orderId: subOrderId,
        checkoutRequestId: subCheckoutRequestId || undefined,
        mode: 'paybill',
      })
        .then(async (rec) => {
          if (!isMounted || settled) return;
          if (rec.normalizedStatus === 'completed' && rec.callbackConfirmed && rec.mpesaRef) {
            await completePaidProvisioning(rec.mpesaRef, rec.orderId);
          } else {
            pollSubscriptionStatus();
          }
        })
        .catch(() => {
          pollSubscriptionStatus();
        });
    };
    const handleSubOffline = () => {
      if (isMounted) setSubOffline(true);
    };

    window.addEventListener('online', handleSubOnline);
    window.addEventListener('offline', handleSubOffline);

    pollSubscriptionStatus();
    const pollInterval = setInterval(pollSubscriptionStatus, 2000);

    return () => {
      isMounted = false;
      clearInterval(timerInterval);
      clearInterval(pollInterval);
      window.removeEventListener('online', handleSubOnline);
      window.removeEventListener('offline', handleSubOffline);
    };
  }, [subPaymentStatus, subOrderId, subLiveGateway, subCheckoutRequestId]);

  const handleManualVerifySubSafaricom = async () => {
    if (!subOrderId || subCheckingSafaricom) return;
    setSubCheckingSafaricom(true);
    try {
      const rec = await apiReconcilePayment({
        orderId: subOrderId,
        checkoutRequestId: subCheckoutRequestId || undefined,
        mode: 'paybill',
      });
      if (rec.normalizedStatus === 'completed' && rec.callbackConfirmed && rec.mpesaRef) {
        onShowToast(`Payment confirmed by Safaricom (${rec.mpesaRef})! Activating store...`);
        // Immediate poll/getOrder will pick up completed status via API/Firestore, or reload page data
        const hdrs = await getBackendAuthHeaders();
        await fetch(resolveApiUrl(`/api/v1/payments/status/${encodeURIComponent(rec.orderId || subOrderId)}`), { headers: hdrs }).catch(() => {});
      } else if (rec.normalizedStatus === 'insufficient_funds') {
        resolvePendingStkCheckout(subOrderId, subCheckoutRequestId);
        setError(`Insufficient balance on ${maskPhoneNumber(subPhone)}. Top up and try again.`);
        setSubPaymentStatus('idle');
        setSubOrderId(null);
      } else if (rec.normalizedStatus === 'cancelled' || rec.normalizedStatus === 'failed') {
        resolvePendingStkCheckout(subOrderId, subCheckoutRequestId);
        setError(rec.failureMessage || 'Payment was not completed on M-Pesa.');
        setSubPaymentStatus('idle');
        setSubOrderId(null);
      } else {
        onShowToast('Safaricom still shows payment awaiting PIN entry. Keep waiting or finish entering PIN.');
      }
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to reach Safaricom right now. Check internet connection.');
    } finally {
      setSubCheckingSafaricom(false);
    }
  };

  if (!isOpen) return null;

  const isUsingSignedInAccount = Boolean(
    user &&
      normalizeEmail(email) &&
      normalizeEmail(userProfile?.email || user.email) === normalizeEmail(email)
  );

  const cleanTypedSignupEmail = email.trim().toLowerCase();
  const matchedExistingStoreInForm =
    mode === 'signup' && signupStep === 'details' && cleanTypedSignupEmail
      ? stores.find(
          (s) =>
            (s.ownerEmail && s.ownerEmail.toLowerCase().trim() === cleanTypedSignupEmail) ||
            (s.contactEmail && s.contactEmail.toLowerCase().trim() === cleanTypedSignupEmail)
        )
      : undefined;

  const selectedPlanObj =
    activePlans.find((p) => p.id === selectedPlan) ||
    activePlans[0] ||
    null;
  const isSelectedPlanFree = Boolean(selectedPlanObj && Number(selectedPlanObj.price ?? 0) <= 0);

  // Helper to find store strictly registered to a specific user email or UID
  const findRegisteredStore = async (userUid?: string, userEmail?: string | null) => {
    const cleanEmail = userEmail?.trim().toLowerCase();
    
    // 1. In-memory check
    let matchingStore = stores.find(
      (s) =>
        (userUid && s.ownerUid === userUid) ||
        (cleanEmail && s.ownerEmail && s.ownerEmail.toLowerCase() === cleanEmail) ||
        (cleanEmail && s.contactEmail && s.contactEmail.toLowerCase() === cleanEmail)
    );

    // 2. Direct database query fallback (including updated login email lookup -> ownerUid)
    if (!matchingStore && (userUid || cleanEmail)) {
      try {
        let resolvedOwnerUid = userUid;
        if (!resolvedOwnerUid && cleanEmail) {
          const lookup = await getAccountLookup('email', cleanEmail);
          if (lookup && lookup.active !== false && lookup.uid) {
            resolvedOwnerUid = lookup.uid;
            matchingStore = stores.find((s) => s.ownerUid === resolvedOwnerUid);
          }
        }

        if (!matchingStore) {
          const queries = [];
          if (resolvedOwnerUid) {
            queries.push(
              apiQueryCollection('stores', {
                filters: [{ field: 'ownerUid', op: '==', value: resolvedOwnerUid }],
                limitCount: 1,
              })
            );
          }
          if (cleanEmail) {
            queries.push(
              apiQueryCollection('stores', {
                filters: [{ field: 'ownerEmail', op: '==', value: cleanEmail }],
                limitCount: 1,
              })
            );
            queries.push(
              apiQueryCollection('stores', {
                filters: [{ field: 'contactEmail', op: '==', value: cleanEmail }],
                limitCount: 1,
              })
            );
          }
          const results = await Promise.all(queries);
          for (const docs of results) {
            if (docs && docs.length > 0) {
              matchingStore = { id: docs[0].id, ...(docs[0].data as any) } as any;
              break;
            }
          }
        }
      } catch (err) {
        console.warn('Store query notice:', err);
      }
    }

    return matchingStore;
  };

  // Helper to direct an authenticated owner straight into their store
  const redirectToStore = (targetStore: { slug: string; name: string }, toastMessage?: string) => {
    setActiveStoreSlug(targetStore.slug);
    const url = new URL(window.location.href);
    url.searchParams.set('store', targetStore.slug);
    window.history.pushState({}, '', url.toString());
    onShowToast(toastMessage || `Welcome back! Opening your store "${targetStore.name}"...`);
    onClose();
  };

  const switchToStoreLoginScreen = (storeObj: { name?: string }, targetEmail: string, customNotice?: string) => {
    const notice =
      customNotice ||
      `Store "${storeObj.name || targetEmail}" is registered to ${targetEmail}. Enter your password or sign in with Google below to open it.`;
    setError(null);
    setNeedsPasswordRecovery(false);
    setRecoveryResetSent(false);
    setEmail(targetEmail);
    setForgotEmail(targetEmail);
    setPassword('');
    setRegPassword('');
    setConfirmPassword('');
    setSignupStep('details');
    setMode('signin');
    setLoginNotice(notice);
    onShowToast(`Sign in below to open "${storeObj.name || targetEmail}".`);
  };

  // Allow login to an email's existing active store instead of throwing a duplicate-store error
  const handleExistingStoreAccess = async (existingStore: any, cleanEmail: string) => {
    const activeSignedInEmail = normalizeEmail(userProfile?.email || user?.email);
    const currentMatchesStore =
      user &&
      (user.uid === existingStore.ownerUid ||
        activeSignedInEmail === cleanEmail);

    if (currentMatchesStore) {
      redirectToStore(existingStore, `Welcome back! Directing you to your store "${existingStore.name}"...`);
      return;
    }

    if (regPassword.trim().length >= 6) {
      setLoading(true);
      try {
        const loggedUser = await signInWithEmail(cleanEmail, regPassword);
        if (loggedUser) {
          if (isSuperAdminIdentity(loggedUser)) {
            setActiveStoreSlug(null);
            const url = new URL(window.location.href);
            url.searchParams.delete('store');
            window.history.pushState({}, '', url.pathname + (url.search ? url.search : ''));
            onShowToast('Welcome Super Admin! Directing you to the main store...');
            onClose();
            return;
          }
          const resolvedStore = (await findRegisteredStore(loggedUser.uid, cleanEmail)) || existingStore;
          redirectToStore(resolvedStore, `Signed in! Opening your store "${resolvedStore.name}"...`);
          return;
        }
      } catch (loginErr: any) {
        const raw = String(loginErr?.message || loginErr?.code || loginErr);
        if (raw.includes('EMAIL_OVERWRITTEN')) {
          const msg = 'This email address has been replaced on your account. Please log in using your updated email address.';
          setError(msg);
          onShowToast(msg);
          return;
        }
        console.warn('Direct existing-store login notice:', loginErr?.code || loginErr);
      } finally {
        setLoading(false);
      }
    }

    switchToStoreLoginScreen(existingStore, cleanEmail);
  };

  const dispatchCreatedStoreDocumentsEmail = async (opts: {
    storeId: string;
    storeSlug: string;
    storeNumber: string;
    storeName: string;
    ownerUid: string;
    ownerEmail: string;
    contactEmail: string;
    contactPhone: string;
    planId: string;
    planName: string;
    planFee: number;
    planDuration: number;
    paidAtIso: string;
    expiresAtIso: string;
    receiptDoc: PaymentReceiptData;
    detailsDoc: StoreDetailsData;
    qrDataUrl?: string;
  }) => {
    setSendingStoreDocsEmail(true);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://bingwadatasolutions.com';
      const licenseVerifyUrl = `${origin}/?license=${encodeURIComponent(opts.storeSlug)}`;
      const qrImg = opts.qrDataUrl || (await generateQrCodeDataUrl(opts.detailsDoc.storeUrl).catch(() => ''));
      const licQr = await generateQrCodeDataUrl(licenseVerifyUrl).catch(() => qrImg);

      const [detailsPdf, receiptPdf] = await Promise.all([
        generateStoreDetailsPdfWithQr({ ...opts.detailsDoc, qrCodeDataUrl: qrImg || undefined }),
        generatePaymentReceiptPdfWithQr({ ...opts.receiptDoc, qrCodeDataUrl: qrImg || undefined }),
      ]);

      const licenseData = getStoreLicenseData(
        {
          id: opts.storeId,
          storeNumber: opts.storeNumber,
          slug: opts.storeSlug,
          name: opts.storeName,
          ownerUid: opts.ownerUid,
          ownerEmail: opts.ownerEmail,
          contactEmail: opts.contactEmail,
          contactPhone: opts.contactPhone,
          active: true,
          subscription: {
            plan: opts.planId,
            planName: opts.planName,
            status: 'active',
            paidAt: opts.paidAtIso,
            expiresAt: opts.expiresAtIso,
            mpesaReceipt: opts.receiptDoc.receiptNo,
          },
        },
        origin,
        licQr || qrImg || undefined
      );
      const licensePdf = await generateStoreLicensePdfWithQr(licenseData);

      const attachments: Array<{ filename: string; dataUrl: string }> = [
        { filename: `${opts.storeNumber}_Store_Details.pdf`, dataUrl: detailsPdf.output('datauristring') },
        { filename: `${licenseData.licenseNumber}_Store_License.pdf`, dataUrl: licensePdf.output('datauristring') },
        { filename: `${opts.storeNumber}_Payment_Receipt.pdf`, dataUrl: receiptPdf.output('datauristring') },
      ];
      if (qrImg) {
        attachments.push({ filename: `${opts.storeNumber}_QR_Code.png`, dataUrl: qrImg });
      }

      const res = await apiSendStoreDocumentsEmail(opts.storeId, {
        recipientEmail: opts.ownerEmail,
        storeUrl: opts.detailsDoc.storeUrl,
        licenseUrl: licenseVerifyUrl,
        attachments,
      });
      if (res?.emailSent) {
        setStoreDocsEmailedTo(opts.ownerEmail);
      }
    } catch (docErr) {
      console.warn('Auto store documents email notice:', docErr);
    } finally {
      setSendingStoreDocsEmail(false);
    }
  };

  const completeLoginRedirection = async (loggedUser: { uid: string; email?: string | null }) => {
    setLoginNotice(null);
    const cleanEmail = String(loggedUser?.email || email).trim().toLowerCase();
    const userUid = loggedUser?.uid;

    const isSuper =
      isSuperAdminIdentity(loggedUser) ||
      userUid === 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2';

    if (isSuper) {
      setActiveStoreSlug(null);
      const url = new URL(window.location.href);
      url.searchParams.delete('store');
      window.history.pushState({}, '', url.pathname + (url.search ? url.search : ''));
      onShowToast('Welcome Super Admin! Directing you to the main store...');
    } else {
      const matchingStore = await findRegisteredStore(userUid, cleanEmail);
      if (matchingStore) {
        setActiveStoreSlug(matchingStore.slug);
        const url = new URL(window.location.href);
        url.searchParams.set('store', matchingStore.slug);
        window.history.pushState({}, '', url.toString());
        onShowToast(`Welcome back! Directing you to your store "${matchingStore.name}"...`);
      } else {
        setActiveStoreSlug(null);
        const url = new URL(window.location.href);
        url.searchParams.delete('store');
        window.history.pushState({}, '', url.pathname + (url.search ? url.search : ''));
        onShowToast('Signed in successfully after 6-digit OTP verification!');
      }
    }
    setLoginOtpState(null);
    setLoginOtpCode('');
    onClose();
  };

  // 1. Google Sign-In (With 6-Digit Email OTP Notification Gate)
  const handleGoogleLogin = async () => {
    setError(null);
    setLoading(true);
    try {
      const challenge = await initiateGoogleLoginOtp();
      if (challenge) {
        setLoginOtpState({
          challengeToken: challenge.challengeToken,
          maskedEmail: challenge.maskedEmail,
          expiresInSeconds: challenge.expiresInSeconds,
          senderEmail: challenge.senderEmail,
          email: challenge.email,
          method: 'google',
        });
        setLoginOtpCode('');
        onShowToast(challenge.message);
      }
    } catch (err: any) {
      if (
        err?.code === 'auth/popup-closed-by-user' ||
        err?.code === 'auth/cancelled-popup-request'
      ) {
        return;
      }
      const friendlyMsg = formatAuthError(err);
      setError(friendlyMsg);
      onShowToast(friendlyMsg);
    } finally {
      setLoading(false);
    }
  };

  // 2. Email & Password Sign-In (Step A: Verify Password & Send 6-Digit Login OTP Card)
  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const challenge = await initiateEmailLogin(email, password);
      setLoginOtpState({
        challengeToken: challenge.challengeToken,
        maskedEmail: challenge.maskedEmail,
        expiresInSeconds: challenge.expiresInSeconds,
        senderEmail: challenge.senderEmail,
        email: email.trim().toLowerCase(),
        method: 'password',
      });
      setLoginOtpCode('');
      onShowToast(challenge.message);
    } catch (err: any) {
      console.warn('Authentication notice:', err?.code || err);
      const raw = String(err?.message || err?.code || err);
      const typedEmail = email.trim();

      if (raw.includes('EMAIL_OVERWRITTEN')) {
        setEmail('');
        setPassword('');
        const msg = 'This email address has been replaced on your account. Please log in using your updated email address.';
        setError(msg);
        onShowToast(msg);
        return;
      }

      if (
        raw.includes('ACCOUNT_NOT_FOUND_OR_DELETED') ||
        err?.code === 'auth/user-not-found' ||
        raw.includes('user-not-found')
      ) {
        switchFormMode('signup');
        const msg = 'No account exists for this email yet. You can create a new account and store below.';
        setError(msg);
        onShowToast(msg);
        return;
      }

      if (!loginNotice) {
        setEmail('');
      }
      setPassword('');

      if (raw.includes('PENDING_ACTIVATION')) {
        const msg = 'Access Denied: Your store account is awaiting email verification.';
        setError(msg);
        onShowToast(msg);
        return;
      }

      const friendlyMsg = formatAuthError(err);
      setError(friendlyMsg);
      onShowToast(friendlyMsg);
    } finally {
      setLoading(false);
    }
  };

  // 2B. Complete Login via 6-Digit OTP Card
  const handleVerifyLoginOtpSubmit = async (submittedCode?: string) => {
    if (!loginOtpState) return;
    const cleanCode = (submittedCode ?? loginOtpCode).replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      setError('Please enter the 6-digit verification code sent to your email.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const profile = await verifyLoginOtp(loginOtpState.challengeToken, cleanCode);
      await completeLoginRedirection(profile);
    } catch (err: any) {
      const friendlyMsg = formatAuthError(err);
      setError(friendlyMsg);
      onShowToast(friendlyMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleResendLoginOtp = async () => {
    if (!loginOtpState) return;
    setLoginOtpResending(true);
    setError(null);
    try {
      if (loginOtpState.method === 'password' && password) {
        const challenge = await initiateEmailLogin(loginOtpState.email, password);
        setLoginOtpState({
          challengeToken: challenge.challengeToken,
          maskedEmail: challenge.maskedEmail,
          expiresInSeconds: challenge.expiresInSeconds,
          senderEmail: challenge.senderEmail,
          email: loginOtpState.email,
          method: 'password',
        });
        onShowToast(challenge.message);
      } else {
        const res = await apiSendEmailOtp({ email: loginOtpState.email, purpose: 'login_verify' });
        setLoginOtpState((prev) =>
          prev
            ? {
                ...prev,
                maskedEmail: res.maskedEmail,
                expiresInSeconds: res.expiresInSeconds,
                senderEmail: res.senderEmail,
              }
            : prev
        );
        onShowToast(res.message);
      }
    } catch (err: any) {
      const msg = formatAuthError(err);
      setError(msg);
      onShowToast(msg);
    } finally {
      setLoginOtpResending(false);
    }
  };

  // 3. Password Reset Request (Step 1: Enter Strong Password & Click Verify -> Step 2: Enter OTP & Click Save -> Login)
  const handleSendForgotOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const target = forgotEmail.trim().toLowerCase();
    if (!target) {
      setError('Please enter your registered email address.');
      return;
    }
    const pwdEval = validateHarshPassword(forgotNewPassword);
    if (!pwdEval.valid) {
      setError(pwdEval.error || 'Password must be at least 8 characters and combine uppercase letters, lowercase letters, numbers, and special characters.');
      return;
    }
    if (forgotNewPassword !== forgotConfirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const otpRes = await sendAuthOtp(target, 'password_reset');
      setForgotOtpMeta({
        maskedEmail: otpRes.maskedEmail,
        expiresInSeconds: otpRes.expiresInSeconds,
        senderEmail: otpRes.senderEmail,
      });
      setForgotOtpCode('');
      setForgotStep('otp_reset');
      onShowToast(`Check your email (${target}) for a verification code.`);
    } catch (err: any) {
      console.warn('Password reset OTP notice:', err?.code || err);
      const friendlyMsg = formatAuthError(err);
      setError(friendlyMsg);
      onShowToast(friendlyMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleCompleteForgotPasswordOtp = async (submittedCode?: string) => {
    const target = forgotEmail.trim().toLowerCase();
    const cleanCode = (submittedCode ?? forgotOtpCode).replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      setError('Please enter the 6-digit verification code sent to your email.');
      return;
    }
    const pwdEval = validateHarshPassword(forgotNewPassword);
    if (!pwdEval.valid) {
      setError(pwdEval.error || 'Password must be at least 8 characters and combine uppercase letters, lowercase letters, numbers, and special characters.');
      return;
    }
    if (forgotNewPassword !== forgotConfirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      await resetPasswordWithOtp(target, cleanCode, forgotNewPassword);
      clearAllSensitiveFormFields();
      setMode('signin');
      setLoginNotice('Password updated successfully! Please log in below with your new credentials.');
      onShowToast('Password updated! You can now log in with your new credentials.');
    } catch (err: any) {
      const friendlyMsg = formatAuthError(err);
      setError(friendlyMsg);
      onShowToast(friendlyMsg);
    } finally {
      setLoading(false);
    }
  };

  // 4. Store Owner Registration Step 1 (Validates details & Dispatches 6-Digit Email Verification OTP)
  const handleSignUpStep1 = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoginNotice(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) {
      setError('Please provide your email address.');
      return;
    }

    const typedLookup = await getAccountLookup('email', cleanEmail);
    if (typedLookup && typedLookup.active === false) {
      const msg = 'This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.';
      setError(msg);
      onShowToast(msg);
      return;
    }

    const existingStore = await findRegisteredStore(undefined, cleanEmail);
    if (existingStore) {
      const msg = `This email (${cleanEmail}) is already linked to active store "${existingStore.name}". Each active store requires a unique email unless deleted or updated.`;
      setError(msg);
      onShowToast(msg);
      return;
    }

    if (!isUsingSignedInAccount) {
      if (regPassword !== confirmPassword) {
        setError('Passwords do not match. Please re-enter.');
        return;
      }
      const pwdCheck = validateHarshPassword(regPassword);
      if (!pwdCheck.valid) {
        setError(pwdCheck.error || 'Password must be at least 8 characters and combine uppercase letters, lowercase letters, numbers, and special characters.');
        return;
      }
    }
    if (!storeName.trim()) {
      setError('Please provide your Store Name.');
      return;
    }
    if (!storePhone.trim()) {
      setError('Please provide your Store Contact Phone number.');
      return;
    }

    const identityCheck = await checkIdentityAvailability(cleanEmail, storePhone.trim(), isUsingSignedInAccount ? user?.uid : undefined);
    if (identityCheck.phoneTaken) {
      const msg = identityCheck.message || 'This phone number is already registered to another account.';
      setError(msg);
      onShowToast(msg);
      return;
    }
    if (identityCheck.emailTaken) {
      const msg = identityCheck.message || 'This email address is already registered to another account or active store.';
      setError(msg);
      onShowToast(msg);
      return;
    }

    const cleanContactEmail = storeContactEmail.trim().toLowerCase();
    if (cleanContactEmail && cleanContactEmail !== cleanEmail) {
      const contactCheck = await checkIdentityAvailability(cleanContactEmail, undefined, isUsingSignedInAccount ? user?.uid : undefined);
      if (contactCheck.emailTaken) {
        const msg = contactCheck.message || 'Store contact email is already in use by another active account or store.';
        setError(msg);
        onShowToast(msg);
        return;
      }
    }

    if (paymentType === 'paybill') {
      if (!paybillNumber.trim() || !accountNumber.trim()) {
        setError('Please enter both Paybill Number and Account Number.');
        return;
      }
    } else if (paymentType === 'till') {
      if (!tillNumber.trim()) {
        setError('Please enter your Till Number.');
        return;
      }
    } else if (paymentType === 'both') {
      if (!paybillNumber.trim() || !accountNumber.trim() || !tillNumber.trim()) {
        setError('Please provide Paybill Number, Account Number, and Till Number.');
        return;
      }
    }

    setNeedsPasswordRecovery(false);
    setRecoveryResetSent(false);
    setSubPhone(storePhone.trim());

    if (isUsingSignedInAccount || signupOtpVerifiedEmail === cleanEmail) {
      setSignupStep('subscription');
      return;
    }

    setLoading(true);
    try {
      const otpRes = await sendAuthOtp(cleanEmail, 'signup_verify', name.trim() || storeName.trim());
      setSignupOtpMeta({
        maskedEmail: otpRes.maskedEmail,
        expiresInSeconds: otpRes.expiresInSeconds,
        senderEmail: otpRes.senderEmail,
      });
      setSignupOtpCode('');
      setSignupStep('email_otp');
      onShowToast(otpRes.message);
    } catch (otpErr: any) {
      const msg = formatAuthError(otpErr);
      setError(msg);
      onShowToast(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleVerifySignupOtpSubmit = async (submittedCode?: string) => {
    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = (submittedCode ?? signupOtpCode).replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      setError('Please enter the 6-digit email verification code.');
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const res = await verifySignupOtp(cleanEmail, cleanCode);
      setSignupOtpVerifiedEmail(cleanEmail);
      setSignupVerificationToken(res.verificationToken || null);
      onShowToast(res.message || 'Email verified! Select your store plan below.');
      setSignupStep('subscription');
    } catch (err: any) {
      const msg = formatAuthError(err);
      setError(msg);
      onShowToast(msg);
    } finally {
      setLoading(false);
    }
  };

  const handleResendSignupOtp = async () => {
    const cleanEmail = email.trim().toLowerCase();
    setSignupOtpResending(true);
    setError(null);
    try {
      const otpRes = await sendAuthOtp(cleanEmail, 'signup_verify', name.trim() || storeName.trim());
      setSignupOtpMeta({
        maskedEmail: otpRes.maskedEmail,
        expiresInSeconds: otpRes.expiresInSeconds,
        senderEmail: otpRes.senderEmail,
      });
      onShowToast(otpRes.message);
    } catch (err: any) {
      const msg = formatAuthError(err);
      setError(msg);
      onShowToast(msg);
    } finally {
      setSignupOtpResending(false);
    }
  };

  // 5. Store Owner Subscription Payment & Provisioning
  const handleInitiateSubscriptionPayment = async () => {
    const planInfo = activePlans.find((p) => p.id === selectedPlan) || activePlans[0];
    if (!planInfo) {
      setError('No active store subscription package is available. Please contact the administrator.');
      return;
    }
    const planFee = Number(planInfo.price ?? 0);
    const isFreePlan = planFee <= 0;

    const cleanSubPhone = subPhone.replace(/\s+/g, '').replace(/-/g, '').replace(/\+/g, '').replace(/^254/, '0');
    if (!isFreePlan && !/^(07|01)[0-9]{8}$/.test(cleanSubPhone)) {
      setError('Please enter a valid Kenyan M-Pesa phone number (e.g. 07******78 or 01******45) for subscription payment.');
      return;
    }

    const cleanEmail = email.trim().toLowerCase();

    const typedLookup = await getAccountLookup('email', cleanEmail);
    if (typedLookup && typedLookup.active === false) {
      const msg = 'This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.';
      setError(msg);
      onShowToast(msg);
      return;
    }

    // Strictly disallow creating another active store with an email already belonging to an active store
    const existingStore = await findRegisteredStore(undefined, cleanEmail);
    if (existingStore) {
      const msg = `This email (${cleanEmail}) is already linked to active store "${existingStore.name}". Each active store requires a unique email unless deleted or updated.`;
      setError(msg);
      onShowToast(msg);
      return;
    }

    const finalIdentityCheck = await checkIdentityAvailability(cleanEmail, storePhone.trim(), isUsingSignedInAccount ? user?.uid : undefined);
    if (finalIdentityCheck.emailTaken || finalIdentityCheck.phoneTaken) {
      const msg = finalIdentityCheck.message || 'This email or phone number is already in use by an active account or store.';
      setError(msg);
      onShowToast(msg);
      return;
    }

    setError(null);
    setNeedsPasswordRecovery(false);
    setSubPaymentStatus('initiating');

    try {
      // 1. Reuse signed-in user if email matches active profile email, or run unified signUpWithEmail
      let createdUser: any = null;
      const currentAuthMatches =
        user &&
        normalizeEmail(userProfile?.email || user.email) === cleanEmail;

      if (currentAuthMatches && user) {
        createdUser = user;
        try {
          await apiDeleteDoc('deleted_accounts', createdUser.uid);
        } catch (_) {}
      } else {
        createdUser = await signUpWithEmail(
          email,
          regPassword,
          name || storeName,
          'store_owner',
          null,
          storePhone.trim(),
          signupVerificationToken
        );
      }

      const ownerUid = createdUser?.uid || 'pending_owner';
      const planDuration = planInfo.durationDays || 30;

      // 2A. Free Plan (price === 0): create store immediately without payment or STK push
      if (isFreePlan) {
        const baseSlug = storeName
          .toLowerCase()
          .trim()
          .replace(/[^a-z0-9]/g, '-')
          .replace(/-+/g, '-');
        const uniqueSlug = `${baseSlug}-${Math.floor(1000 + Math.random() * 9000)}`;
        const storeNumber = 'STORE-' + Math.floor(100000 + Math.random() * 900000);
        const planExpires = new Date(Date.now() + planDuration * 24 * 60 * 60 * 1000).toISOString();
        const mpesaReceiptCode = `FREE-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
        const now = new Date();
        const activationDateStr = now.toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
        const expiryDateStr = new Date(planExpires).toLocaleDateString('en-KE', { year: 'numeric', month: 'short', day: 'numeric' });
        const fullStoreUrl = `${window.location.origin}/?store=${encodeURIComponent(uniqueSlug)}`;

        const storeDocId = await createStore({
          storeNumber,
          slug: uniqueSlug,
          name: storeName.trim(),
          ownerUid,
          ownerEmail: cleanEmail,
          contactEmail: storeContactEmail.trim() || cleanEmail,
          contactPhone: storePhone.trim(),
          verified: true,
          active: true,
          theme: 'white',
          paymentConfig: {
            type: paymentType,
            paybillNumber: paymentType === 'paybill' || paymentType === 'both' ? paybillNumber.trim() : undefined,
            accountNumber: paymentType === 'paybill' || paymentType === 'both' ? accountNumber.trim() : undefined,
            tillNumber: paymentType === 'till' || paymentType === 'both' ? tillNumber.trim() : undefined,
          },
          subscription: {
            plan: planInfo.id,
            planName: planInfo.name,
            status: 'active',
            expiresAt: planExpires,
            monthlyFee: 0,
            durationDays: planDuration,
            paidAt: now.toISOString(),
            mpesaReceipt: mpesaReceiptCode,
          },
        });

        if (createdUser && !isSuperAdminIdentity(createdUser)) {
          try {
            await apiSetDoc(
              'users',
              ownerUid,
              cleanFirestoreData({
                uid: ownerUid,
                email: cleanEmail,
                authEmail: normalizeEmail(createdUser.email || cleanEmail),
                displayName: (name || storeName).trim(),
                status: 'approved',
                role: 'store_owner',
                accountIntent: 'store_owner',
                storeId: storeDocId,
                storeSlug: uniqueSlug,
                storeNumber,
                phone: storePhone.trim(),
                emailVerified: true,
                approvedAt: SERVER_TIMESTAMP_SENTINEL,
                updatedAt: SERVER_TIMESTAMP_SENTINEL,
              }),
              true
            );
            await upsertAccountLookup({
              uid: ownerUid,
              email: cleanEmail,
              authEmail: normalizeEmail(createdUser.email || cleanEmail),
              phone: storePhone.trim(),
            });
          } catch (usrErr) {
            console.warn('Store owner sync notice:', usrErr);
          }
        }

        await activateStoreSubscription(storeDocId, {
          plan: planInfo.id,
          planName: planInfo.name,
          status: 'active',
          monthlyFee: 0,
          durationDays: planDuration,
          paidAt: now.toISOString(),
          expiresAt: planExpires,
          mpesaReceipt: mpesaReceiptCode,
        });

        setCreatedStoreSlug(uniqueSlug);
        setCreatedStoreDocId(storeDocId);
        setGeneratedStoreNumber(storeNumber);
        setActivationDateDisplay(activationDateStr);
        setExpiryDateDisplay(expiryDateStr);

        let storeQrDataUrl = '';
        try {
          storeQrDataUrl = await generateQrCodeDataUrl(fullStoreUrl);
          setStoreQrCodeUrl(storeQrDataUrl);
        } catch (qrErr) {
          console.warn('QR code generation notice:', qrErr);
        }

        const freeReceiptDoc: PaymentReceiptData = {
          receiptNo: mpesaReceiptCode,
          storeName: storeName.trim(),
          storeNumber,
          ownerName: name || storeName.trim(),
          ownerEmail: cleanEmail,
          payerPhone: storePhone.trim(),
          planName: planInfo.name,
          amount: 0,
          paidAt: activationDateStr,
          expiresAt: expiryDateStr,
          storeUrl: fullStoreUrl,
          qrCodeDataUrl: storeQrDataUrl || undefined,
        };
        const freeDetailsDoc: StoreDetailsData = {
          storeNumber,
          storeName: storeName.trim(),
          ownerName: name || storeName.trim(),
          storeUrl: fullStoreUrl,
          storeEmail: cleanEmail,
          contactPhone: storePhone.trim(),
          contactEmail: storeContactEmail.trim() || cleanEmail,
          activationDate: activationDateStr,
          expiryDate: expiryDateStr,
          planName: planInfo.name,
          qrCodeDataUrl: storeQrDataUrl || undefined,
        };

        setPaymentReceiptDoc(freeReceiptDoc);
        setStoreDetailsDoc(freeDetailsDoc);

        // Automatically generate and email Store Details PDF, License PDF, Receipt PDF & QR PNG
        dispatchCreatedStoreDocumentsEmail({
          storeId: storeDocId,
          storeSlug: uniqueSlug,
          storeNumber,
          storeName: storeName.trim(),
          ownerUid,
          ownerEmail: cleanEmail,
          contactEmail: storeContactEmail.trim() || cleanEmail,
          contactPhone: storePhone.trim(),
          planId: planInfo.id,
          planName: planInfo.name,
          planFee: 0,
          planDuration,
          paidAtIso: now.toISOString(),
          expiresAtIso: planExpires,
          receiptDoc: freeReceiptDoc,
          detailsDoc: freeDetailsDoc,
          qrDataUrl: storeQrDataUrl,
        }).catch(() => {});

        setActiveStoreSlug(uniqueSlug);
        const url = new URL(window.location.href);
        url.searchParams.set('store', uniqueSlug);
        window.history.pushState({}, '', url.toString());

        setSubPaymentStatus('success');
        setSignupStep('created');

        onShowToast(`Store ${storeNumber} created & documents emailed to ${cleanEmail}! Opening ${storeName.trim()}...`);
        setTimeout(() => {
          onClose();
        }, 2600);
        return;
      }

      // 2B. Paid Plan (price > 0): Create Backend Order & Request Live M-Pesa Paybill STK Push
      const subAccountRef = 'Subscription';
      const orderId = await createOrder({
        customerType: 'registered',
        userId: ownerUid,
        userEmail: cleanEmail,
        purchaseType: 'self',
        recipientPhone: cleanSubPhone,
        payerPhone: cleanSubPhone,
        paymentMethodType: 'paybill',
        accountReference: subAccountRef,
        bundleId: `sub-${planInfo.id}`,
        bundleName: `${planInfo.name} Store Subscription`,
        network: 'M-Pesa',
        category: 'subscription',
        amount: planFee,
        discountAmount: 0,
        storeId: null,
        storeName: storeName.trim(),
      });

      const stkHeaders = await getBackendAuthHeaders();
      const stkRes = await fetch(resolveApiUrl('/api/v1/payments/stk-push'), {
        method: 'POST',
        headers: stkHeaders,
        body: JSON.stringify({
          orderId,
          amount: planFee,
          payerPhone: cleanSubPhone,
          recipientPhone: cleanSubPhone,
          bundleName: `${planInfo.name} Store Plan`,
          network: 'M-Pesa',
          category: 'subscription',
          purchaseType: 'self',
          paymentMethodType: 'paybill',
          accountReference: subAccountRef,
        }),
      });
      const stkData = await stkRes.json().catch(() => ({}));

      if (!stkRes.ok || stkData.success === false) {
        const errMsg = stkData.message || 'Unable to send subscription M-Pesa STK Push. Please check your number or M-Pesa keys.';
        await updateOrderStatus(orderId, 'cancelled', undefined, errMsg).catch(() => {});
        setError(errMsg);
        onShowToast(errMsg);
        setSubPaymentStatus('idle');
        return;
      }

      pendingSubProvisionRef.current = {
        ownerUid,
        createdUser,
        cleanEmail,
        payerPhone: cleanSubPhone,
        planInfo,
        planFee,
        planDuration,
      };
      setSubOrderId(orderId);
      setSubCheckoutRequestId(stkData.checkoutRequestId || '');
      setSubLiveGateway(Boolean(stkData.liveGateway));
      if (stkData.checkoutRequestId) {
        trackPendingStkCheckout({
          orderId,
          checkoutRequestId: stkData.checkoutRequestId,
          mode: 'paybill',
          category: 'subscription',
          label: `${planInfo.name} Store Plan`,
          amount: planFee,
        });
      }
      setSubTimer(180);
      setSubPaymentStatus('waiting');
      onShowToast(stkData.customerMessage || `STK push prompt sent to ${maskPhoneNumber(cleanSubPhone)} for KSh ${planFee.toLocaleString()}.`);
    } catch (err: any) {
      console.warn('Subscription error:', err);
      const rawMsg = String(err?.message || err);
      if (rawMsg.includes('EXISTING_STORE_WRONG_PASSWORD:')) {
        const parts = rawMsg.split(':');
        const storeLabel = parts[1] || cleanEmail;
        const noticeText = parts.slice(2).join(':').trim();
        setSubPaymentStatus('idle');
        switchToStoreLoginScreen({ name: storeLabel }, cleanEmail, noticeText);
        return;
      }
      if (rawMsg.includes('EXISTING_AUTH_PASSWORD_MISMATCH')) {
        setNeedsPasswordRecovery(true);
      }
      const friendlyMsg = formatAuthError(err);
      setError(friendlyMsg);
      setSubPaymentStatus('idle');
    }
  };

  const handleSendInlineRecoveryReset = async () => {
    switchFormMode('forgot_password');
  };

  const handleContinueWithGoogleInSignup = async () => {
    setError(null);
    await handleGoogleLogin();
    setMode('signin');
  };

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget && signupStep !== 'subscription') {
          handleCloseAndClear();
        }
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(2, 6, 23, 0.5)',
        backdropFilter: 'blur(2px)',
        margin: 0,
        padding: '16px',
        overflowY: 'auto',
        fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        style={{
          background: '#ffffff',
          padding: '24px',
          width: '100%',
          maxWidth: '500px',
          maxHeight: '90dvh',
          overflowY: 'auto',
          borderRadius: '16px',
          border: '1px solid #e5e7eb',
          boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
          position: 'relative',
          boxSizing: 'border-box',
        }}
      >
        {/* Close Button */}
        <button
          type="button"
          onClick={handleCloseAndClear}
          style={{
            position: 'absolute',
            top: '16px',
            right: '16px',
            background: 'none',
            border: 'none',
            fontSize: '18px',
            cursor: 'pointer',
            color: '#888',
          }}
          title="Close"
        >
          <X style={{ width: '20px', height: '20px' }} />
        </button>

        {/* Vidziko Data Hub Brand Logo */}
        <div style={{ textAlign: 'center', marginBottom: '14px' }}>
          <img
            src="/assets/aistudio/file_00000000b48481faaf45b379097d9030_b59b22ac.png"
            alt="Vidziko Data Hub"
            style={{
              height: '58px',
              width: 'auto',
              margin: '0 auto',
              objectFit: 'contain',
              display: 'block',
            }}
          />
        </div>

        {/* Store login guidance notice */}
        {loginNotice && (
          <div
            role="status"
            style={{
              padding: '10px 12px',
              backgroundColor: '#eff6ff',
              border: '1px solid #93c5fd',
              borderRadius: '6px',
              color: '#1e40af',
              fontSize: '13px',
              marginBottom: '15px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <StoreIcon style={{ width: '16px', height: '16px', flexShrink: 0 }} />
              <span style={{ fontWeight: 500 }}>{loginNotice}</span>
            </div>
            <button
              type="button"
              onClick={() => setLoginNotice(null)}
              style={{
                background: 'none',
                border: 'none',
                color: '#1e40af',
                cursor: 'pointer',
                padding: '2px',
                fontSize: '14px',
                lineHeight: 1,
              }}
              title="Dismiss notice"
            >
              ✕
            </button>
          </div>
        )}

        {/* Error notification */}
        {error && (
          <div
            role="alert"
            style={{
              padding: '10px 12px',
              backgroundColor: '#fee2e2',
              border: '1px solid #f87171',
              borderRadius: '6px',
              color: '#991b1b',
              fontSize: '13px',
              marginBottom: '15px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <AlertCircle style={{ width: '16px', height: '16px', flexShrink: 0 }} />
              <span style={{ fontWeight: 500 }}>{sanitizeDisplayError(error)}</span>
            </div>
            <button
              type="button"
              onClick={() => setError(null)}
              style={{
                background: 'none',
                border: 'none',
                color: '#991b1b',
                cursor: 'pointer',
                padding: '2px',
                fontSize: '14px',
                lineHeight: 1,
              }}
              title="Dismiss error"
            >
              ✕
            </button>
          </div>
        )}

        {/* ================= MODE 1: LOGIN (WITH 6-DIGIT EMAIL OTP CARD) ================= */}
        {mode === 'signin' && (
          <div>
            {loginOtpState ? (
              <div className="space-y-3">
                <OtpCodeCard
                  accent="indigo"
                  badgeText="LOGIN SECURITY NOTIFICATION"
                  title="Verify Login Code"
                  subtitle="We sent a 6-digit login verification card to your email so only you can access this account."
                  maskedEmail={loginOtpState.maskedEmail}
                  senderEmail={loginOtpState.senderEmail}
                  code={loginOtpCode}
                  onCodeChange={setLoginOtpCode}
                  onVerify={handleVerifyLoginOtpSubmit}
                  onResend={handleResendLoginOtp}
                  onBack={async () => {
                    await cancelLoginOtp();
                    setLoginOtpState(null);
                    setLoginOtpCode('');
                    setError(null);
                  }}
                  verifying={loading}
                  resending={loginOtpResending}
                  expiresInSeconds={loginOtpState.expiresInSeconds}
                  verifyButtonLabel="Confirm 6-Digit Code & Sign In"
                  backLabel="Cancel Login"
                />
              </div>
            ) : (
              <div>
                <h2
                  style={{
                    marginBottom: '20px',
                    textAlign: 'center',
                    color: '#333',
                    fontSize: '22px',
                    fontWeight: 'bold',
                  }}
                >
                  Log In
                </h2>

                <form onSubmit={handleSignIn} id="loginForm" autoComplete="off">
                  <div style={{ marginBottom: '15px' }}>
                    <label
                      htmlFor="email"
                      style={{
                        display: 'block',
                        marginTop: '5px',
                        marginBottom: '5px',
                        fontSize: '14px',
                        color: '#555',
                        fontWeight: 500,
                      }}
                    >
                      Email
                    </label>
                    <input
                      type="email"
                      id="email"
                      name="email"
                      required
                      placeholder="Enter your email"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        if (error) setError(null);
                      }}
                      style={{
                        width: '100%',
                        padding: '10px',
                        border: '1px solid #ccc',
                        borderRadius: '4px',
                        boxSizing: 'border-box',
                        fontSize: '15px',
                      }}
                    />
                  </div>

                  <div style={{ marginBottom: '15px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <label
                        htmlFor="password"
                        style={{
                          display: 'block',
                          marginTop: '5px',
                          marginBottom: '5px',
                          fontSize: '14px',
                          color: '#555',
                          fontWeight: 500,
                        }}
                      >
                        Password
                      </label>
                      <button
                        type="button"
                        onClick={() => switchFormMode('forgot_password')}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: '#007bff',
                          fontSize: '13px',
                          cursor: 'pointer',
                          padding: 0,
                        }}
                      >
                        Forgot Password?
                      </button>
                    </div>
                    <div style={{ position: 'relative' }}>
                      <input
                        type={showSignInPassword ? 'text' : 'password'}
                        id="password"
                        name="password"
                        required
                        placeholder="Enter your password"
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (error) setError(null);
                        }}
                        style={{
                          width: '100%',
                          padding: '10px 38px 10px 10px',
                          border: '1px solid #ccc',
                          borderRadius: '4px',
                          boxSizing: 'border-box',
                          fontSize: '15px',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowSignInPassword((v) => !v)}
                        aria-label={showSignInPassword ? 'Hide password' : 'Show password'}
                        style={{
                          position: 'absolute',
                          right: '8px',
                          top: '50%',
                          transform: 'translateY(-50%)',
                          background: 'none',
                          border: 'none',
                          color: '#64748b',
                          cursor: 'pointer',
                          padding: '4px',
                          display: 'flex',
                          alignItems: 'center',
                        }}
                      >
                        {showSignInPassword ? <EyeOff style={{ width: '16px', height: '16px' }} /> : <Eye style={{ width: '16px', height: '16px' }} />}
                      </button>
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    style={{
                      width: '100%',
                      padding: '10px',
                      backgroundColor: '#007bff',
                      border: 'none',
                      color: 'white',
                      fontSize: '16px',
                      fontWeight: 'bold',
                      borderRadius: '4px',
                      cursor: loading ? 'not-allowed' : 'pointer',
                      marginTop: '10px',
                    }}
                  >
                    {loading ? 'Verifying & Sending OTP...' : 'Login with 6-Digit OTP'}
                  </button>
                </form>

                <div
                  style={{
                    textAlign: 'center',
                    margin: '15px 0',
                    position: 'relative',
                    color: '#777',
                    fontSize: '14px',
                  }}
                >
                  <span style={{ background: '#fff', padding: '0 10px', position: 'relative', zIndex: 1 }}>OR</span>
                  <div
                    style={{
                      position: 'absolute',
                      top: '50%',
                      left: 0,
                      right: 0,
                      height: '1px',
                      background: '#ddd',
                      zIndex: 0,
                    }}
                  />
                </div>

                <button
                  type="button"
                  onClick={handleGoogleLogin}
                  disabled={loading}
                  id="googleSignInBtn"
                  style={{
                    width: '100%',
                    padding: '10px',
                    backgroundColor: '#ffffff',
                    border: '1px solid #ccc',
                    color: '#333',
                    fontSize: '15px',
                    fontWeight: 500,
                    borderRadius: '4px',
                    cursor: 'pointer',
                    display: 'flex',
                    justifyContent: 'center',
                    alignItems: 'center',
                    gap: '10px',
                  }}
                >
                  <svg width="18" height="18" viewBox="0 0 48 48">
                    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                    <path fill="#34A835" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
                  </svg>
                  <span>Sign in with Google (OTP Verified)</span>
                </button>

                {/* Switch to Create Store */}
                <div style={{ marginTop: '20px', textAlign: 'center', fontSize: '13px', color: '#666' }}>
                  <span>Don't have a store account? </span>
                  <button
                    type="button"
                    onClick={() => switchFormMode('signup')}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: '#007bff',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      padding: 0,
                    }}
                  >
                    Create Store / Register
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ================= MODE 2: FORGOT PASSWORD (STEP 1: PASSWORD + VERIFY -> STEP 2: OTP + SAVE -> LOGIN) ================= */}
        {mode === 'forgot_password' && (
          <div>
            {forgotStep === 'otp_reset' && forgotOtpMeta ? (
              <OtpCodeCard
                accent="sky"
                badgeText="PASSWORD RESET VERIFICATION"
                title="Verify & Save Password"
                subtitle={`Check your email (${forgotEmail.trim()}) for a verification code, then click Save.`}
                maskedEmail={forgotOtpMeta.maskedEmail}
                hideSenderEmail={true}
                recipientNotice={
                  <span>
                    Check your email (<strong className="text-white font-bold">{forgotEmail.trim()}</strong>) for a verification code
                  </span>
                }
                code={forgotOtpCode}
                onCodeChange={setForgotOtpCode}
                onVerify={handleCompleteForgotPasswordOtp}
                onResend={async () => {
                  setForgotResending(true);
                  try {
                    const targetEmail = forgotEmail.trim().toLowerCase();
                    const otpRes = await sendAuthOtp(targetEmail, 'password_reset');
                    setForgotOtpMeta({
                      maskedEmail: otpRes.maskedEmail,
                      expiresInSeconds: otpRes.expiresInSeconds,
                      senderEmail: otpRes.senderEmail,
                    });
                    onShowToast(`Check your email (${targetEmail}) for a verification code.`);
                  } catch (err: any) {
                    setError(formatAuthError(err));
                  } finally {
                    setForgotResending(false);
                  }
                }}
                onBack={() => {
                  setForgotStep('email');
                  setForgotOtpCode('');
                  setError(null);
                }}
                verifying={loading}
                resending={forgotResending}
                expiresInSeconds={forgotOtpMeta.expiresInSeconds}
                verifyButtonLabel="Save"
                verifyingLabel="Saving..."
                backLabel="Back"
              />
            ) : (
              <div>
                <h2
                  style={{
                    marginBottom: '12px',
                    textAlign: 'center',
                    color: '#333',
                    fontSize: '22px',
                    fontWeight: 'bold',
                  }}
                >
                  Reset Password
                </h2>
                <p style={{ textAlign: 'center', fontSize: '13px', color: '#666', marginBottom: '18px' }}>
                  Enter your email and new password below, then click Verify to get your verification code.
                </p>

                <form onSubmit={handleSendForgotOtp} autoComplete="off">
                  <div style={{ marginBottom: '14px' }}>
                    <label
                      htmlFor="forgotEmail"
                      style={{
                        display: 'block',
                        marginBottom: '5px',
                        fontSize: '13px',
                        color: '#444',
                        fontWeight: 600,
                      }}
                    >
                      Registered Email Address *
                    </label>
                    <input
                      type="email"
                      id="forgotEmail"
                      required
                      autoComplete="off"
                      placeholder="Enter your email"
                      value={forgotEmail}
                      onChange={(e) => {
                        setForgotEmail(e.target.value);
                        if (error) setError(null);
                      }}
                      style={{
                        width: '100%',
                        padding: '10px',
                        border: '1px solid #ccc',
                        borderRadius: '4px',
                        boxSizing: 'border-box',
                        fontSize: '14px',
                      }}
                    />
                  </div>

                  <div style={{ marginBottom: '14px' }}>
                    <label
                      htmlFor="forgotNewPassword"
                      style={{
                        display: 'block',
                        marginBottom: '5px',
                        fontSize: '13px',
                        color: '#444',
                        fontWeight: 600,
                      }}
                    >
                      New Password *
                    </label>
                    <div style={{ position: 'relative' }}>
                      <input
                        type={showForgotPassword ? 'text' : 'password'}
                        id="forgotNewPassword"
                        required
                        autoComplete="new-password"
                        value={forgotNewPassword}
                        onChange={(e) => {
                          setForgotNewPassword(e.target.value);
                          if (error) setError(null);
                        }}
                        placeholder="8+ chars, letters, numbers & symbol"
                        style={{
                          width: '100%',
                          padding: '10px 36px 10px 10px',
                          border: '1px solid #ccc',
                          borderRadius: '4px',
                          boxSizing: 'border-box',
                          fontSize: '14px',
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowForgotPassword((v) => !v)}
                        aria-label={showForgotPassword ? 'Hide password' : 'Show password'}
                        style={{
                          position: 'absolute',
                          right: '8px',
                          top: '50%',
                          transform: 'translateY(-50%)',
                          background: 'none',
                          border: 'none',
                          color: '#64748b',
                          cursor: 'pointer',
                          padding: '2px',
                          display: 'flex',
                          alignItems: 'center',
                        }}
                      >
                        {showForgotPassword ? <EyeOff style={{ width: '16px', height: '16px' }} /> : <Eye style={{ width: '16px', height: '16px' }} />}
                      </button>
                    </div>
                    {(() => {
                      const pwdStrength = getBrokenPasswordStrength(forgotNewPassword);
                      return (
                        <div style={{ marginTop: '6px' }}>
                          <div
                            style={{ display: 'flex', gap: '6px' }}
                            role="progressbar"
                            aria-label="Password strength"
                            aria-valuemin={0}
                            aria-valuemax={3}
                            aria-valuenow={pwdStrength.tier}
                          >
                            {pwdStrength.segments.map((segColor, idx) => (
                              <div
                                key={idx}
                                style={{
                                  flex: 1,
                                  height: '6px',
                                  borderRadius: '999px',
                                  backgroundColor: segColor,
                                  transition: 'background-color 0.2s ease',
                                }}
                              />
                            ))}
                          </div>
                          {pwdStrength.label && (
                            <div
                              style={{
                                fontSize: '11px',
                                fontWeight: 700,
                                color: pwdStrength.textColor,
                                marginTop: '3px',
                              }}
                            >
                              {pwdStrength.label}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>

                  <div style={{ marginBottom: '14px' }}>
                    <label
                      htmlFor="forgotConfirmPassword"
                      style={{
                        display: 'block',
                        marginBottom: '5px',
                        fontSize: '13px',
                        color: '#444',
                        fontWeight: 600,
                      }}
                    >
                      Confirm New Password *
                    </label>
                    <input
                      type={showForgotPassword ? 'text' : 'password'}
                      id="forgotConfirmPassword"
                      required
                      autoComplete="new-password"
                      value={forgotConfirmPassword}
                      onChange={(e) => {
                        setForgotConfirmPassword(e.target.value);
                        if (error) setError(null);
                      }}
                      placeholder="Re-enter new password"
                      style={{
                        width: '100%',
                        padding: '10px',
                        border: '1px solid #ccc',
                        borderRadius: '4px',
                        boxSizing: 'border-box',
                        fontSize: '14px',
                      }}
                    />
                    {forgotConfirmPassword.length > 0 && forgotNewPassword !== forgotConfirmPassword && (
                      <div style={{ fontSize: '11px', fontWeight: 600, color: '#dc2626', marginTop: '4px' }}>
                        Passwords do not match.
                      </div>
                    )}
                  </div>

                  {(() => {
                    const isForgotPwdStrong = validateHarshPassword(forgotNewPassword).valid;
                    const canVerify = !loading && isForgotPwdStrong;
                    return (
                      <button
                        type="submit"
                        disabled={!canVerify}
                        style={{
                          width: '100%',
                          padding: '10px',
                          backgroundColor: canVerify ? '#007bff' : '#93c5fd',
                          border: 'none',
                          color: 'white',
                          fontSize: '16px',
                          fontWeight: 'bold',
                          borderRadius: '4px',
                          cursor: canVerify ? 'pointer' : 'not-allowed',
                          marginTop: '6px',
                        }}
                      >
                        {loading ? 'Sending Verification Code...' : 'Verify'}
                      </button>
                    );
                  })()}

                  <div style={{ marginTop: '15px', textAlign: 'center' }}>
                    <button
                      type="button"
                      onClick={() => switchFormMode('signin')}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: '#555',
                        fontSize: '13px',
                        cursor: 'pointer',
                      }}
                    >
                      ← Back to Login
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        )}

        {/* ================= MODE 3: CREATE STORE OWNER ACCOUNT & SUBSCRIBE ================= */}
        {mode === 'signup' && (
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '15px' }}>
              <h2
                style={{
                  margin: 0,
                  color: '#333',
                  fontSize: '20px',
                  fontWeight: 'bold',
                }}
              >
                {signupStep === 'details' && 'Create Your Store'}
                {signupStep === 'email_otp' && 'Verify Your Email (6-Digit OTP)'}
                {signupStep === 'subscription' && 'Select Store Plan'}
                {signupStep === 'created' && 'Store Ready!'}
              </h2>
              <button
                type="button"
                onClick={() => switchFormMode('signin')}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#007bff',
                  fontSize: '13px',
                  cursor: 'pointer',
                }}
              >
                Back to Login
              </button>
            </div>

            {signupStep === 'details' && (
              <form onSubmit={handleSignUpStep1} autoComplete="off" style={{ fontSize: '13px' }}>
                <p style={{ color: '#666', fontSize: '12px', marginBottom: '15px' }}>
                  Your store will be provisioned 100% blank so you can add products, set custom prices, and receive direct M-Pesa orders.
                </p>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                  <div>
                    <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Your Full Name *</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. John Doe"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      style={{ width: '100%', padding: '8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Email Address *</label>
                    <input
                      type="email"
                      required
                      placeholder="owner@domain.co.ke"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
                        setSignupOtpVerifiedEmail('');
                        setSignupVerificationToken(null);
                      }}
                      style={{ width: '100%', padding: '8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                    />
                  </div>
                </div>

                {matchedExistingStoreInForm && (
                  <div
                    style={{
                      backgroundColor: '#fef2f2',
                      border: '1px solid #fca5a5',
                      borderRadius: '8px',
                      padding: '10px 12px',
                      marginBottom: '10px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      fontSize: '12px',
                      color: '#991b1b',
                    }}
                  >
                    <div style={{ lineHeight: 1.4 }}>
                      <strong>Email already in use:</strong> <strong>{cleanTypedSignupEmail}</strong> is already linked to active store &quot;{matchedExistingStoreInForm.name}&quot;. Each active store requires a unique email unless deleted or updated.
                    </div>
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => switchFormMode('signin')}
                      style={{
                        backgroundColor: '#dc2626',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '6px',
                        padding: '7px 11px',
                        fontSize: '12px',
                        fontWeight: 700,
                        cursor: loading ? 'not-allowed' : 'pointer',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      Go to Login →
                    </button>
                  </div>
                )}

                {isUsingSignedInAccount ? (
                  <div
                    style={{
                      backgroundColor: '#ecfdf5',
                      border: '1px solid #a7f3d0',
                      borderRadius: '6px',
                      padding: '8px 10px',
                      marginBottom: '10px',
                      fontSize: '12px',
                      color: '#065f46',
                      fontWeight: 600,
                    }}
                  >
                    Signed in as <strong>{email}</strong> — your store will be linked directly to this account without needing a new password.
                  </div>
                ) : (
                  <div style={{ marginBottom: '10px' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', alignItems: 'start' }}>
                      <div>
                        <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Password *</label>
                        <div style={{ position: 'relative' }}>
                          <input
                            type={showRegPassword ? 'text' : 'password'}
                            required
                            autoComplete="new-password"
                            placeholder="8+ chars, letters, numbers & symbol"
                            value={regPassword}
                            onChange={(e) => setRegPassword(e.target.value)}
                            style={{ width: '100%', padding: '8px 32px 8px 8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                          />
                          <button
                            type="button"
                            onClick={() => setShowRegPassword((v) => !v)}
                            aria-label={showRegPassword ? 'Hide password' : 'Show password'}
                            style={{
                              position: 'absolute',
                              right: '6px',
                              top: '50%',
                              transform: 'translateY(-50%)',
                              background: 'none',
                              border: 'none',
                              color: '#64748b',
                              cursor: 'pointer',
                              padding: '2px',
                              display: 'flex',
                              alignItems: 'center',
                            }}
                          >
                            {showRegPassword ? <EyeOff style={{ width: '14px', height: '14px' }} /> : <Eye style={{ width: '14px', height: '14px' }} />}
                          </button>
                        </div>

                        {/* 3-Piece Broken Password Strength Progress Bar */}
                        {(() => {
                          const pwdStrength = getBrokenPasswordStrength(regPassword);
                          return (
                            <div style={{ marginTop: '6px' }}>
                              <div
                                style={{ display: 'flex', gap: '6px' }}
                                role="progressbar"
                                aria-label="Password strength"
                                aria-valuemin={0}
                                aria-valuemax={3}
                                aria-valuenow={pwdStrength.tier}
                              >
                                {pwdStrength.segments.map((segColor, idx) => (
                                  <div
                                    key={idx}
                                    style={{
                                      flex: 1,
                                      height: '6px',
                                      borderRadius: '999px',
                                      backgroundColor: segColor,
                                      transition: 'background-color 0.2s ease',
                                    }}
                                  />
                                ))}
                              </div>
                              {pwdStrength.label && (
                                <div
                                  style={{
                                    fontSize: '11px',
                                    fontWeight: 700,
                                    color: pwdStrength.textColor,
                                    marginTop: '3px',
                                  }}
                                >
                                  {pwdStrength.label}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                      <div>
                        <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Confirm Password *</label>
                        <div style={{ position: 'relative' }}>
                          <input
                            type={showConfirmPassword ? 'text' : 'password'}
                            required
                            autoComplete="new-password"
                            placeholder="Re-enter password"
                            value={confirmPassword}
                            onChange={(e) => setConfirmPassword(e.target.value)}
                            style={{ width: '100%', padding: '8px 32px 8px 8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                          />
                          <button
                            type="button"
                            onClick={() => setShowConfirmPassword((v) => !v)}
                            aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                            style={{
                              position: 'absolute',
                              right: '6px',
                              top: '50%',
                              transform: 'translateY(-50%)',
                              background: 'none',
                              border: 'none',
                              color: '#64748b',
                              cursor: 'pointer',
                              padding: '2px',
                              display: 'flex',
                              alignItems: 'center',
                            }}
                          >
                            {showConfirmPassword ? <EyeOff style={{ width: '14px', height: '14px' }} /> : <Eye style={{ width: '14px', height: '14px' }} />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                <div style={{ marginBottom: '10px' }}>
                  <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Visible Store Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Nairobi Data Hub"
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    style={{ width: '100%', padding: '8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                  <div>
                    <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Store Contact Phone *</label>
                    <input
                      type="tel"
                      required
                      placeholder="e.g. 07******78"
                      value={storePhone}
                      onChange={(e) => setStorePhone(e.target.value)}
                      style={{ width: '100%', padding: '8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', marginBottom: '3px', fontWeight: 600, color: '#444' }}>Store Contact Email</label>
                    <input
                      type="email"
                      placeholder="Optional"
                      value={storeContactEmail}
                      onChange={(e) => setStoreContactEmail(e.target.value)}
                      style={{ width: '100%', padding: '8px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box' }}
                    />
                  </div>
                </div>

                {/* Manual Payment Option Selector */}
                <div style={{ marginBottom: '15px' }}>
                  <label style={{ display: 'block', marginBottom: '5px', fontWeight: 600, color: '#444' }}>
                    Manual Payment Option Displayed on Store:
                  </label>
                  <div style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
                    {(['paybill', 'till', 'both'] as ManualPaymentType[]).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setPaymentType(t)}
                        style={{
                          flex: 1,
                          padding: '6px 8px',
                          border: paymentType === t ? '2px solid #007bff' : '1px solid #ccc',
                          background: paymentType === t ? '#e7f1ff' : '#f9f9f9',
                          fontWeight: paymentType === t ? 'bold' : 'normal',
                          borderRadius: '4px',
                          cursor: 'pointer',
                          fontSize: '12px',
                          textTransform: 'capitalize',
                        }}
                      >
                        {t === 'both' ? 'Both (Paybill & Till)' : t}
                      </button>
                    ))}
                  </div>

                  {(paymentType === 'paybill' || paymentType === 'both') && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '6px' }}>
                      <input
                        type="text"
                        placeholder="Paybill No (e.g. 1446558)"
                        value={paybillNumber}
                        onChange={(e) => setPaybillNumber(e.target.value)}
                        style={{ padding: '8px', border: '1px solid #ccc', borderRadius: '4px', fontSize: '12px' }}
                      />
                      <input
                        type="text"
                        placeholder="Account No / Name"
                        value={accountNumber}
                        onChange={(e) => setAccountNumber(e.target.value)}
                        style={{ padding: '8px', border: '1px solid #ccc', borderRadius: '4px', fontSize: '12px' }}
                      />
                    </div>
                  )}

                  {(paymentType === 'till' || paymentType === 'both') && (
                    <div>
                      <input
                        type="text"
                        placeholder="Buy Goods / Till No (e.g. 9876543)"
                        value={tillNumber}
                        onChange={(e) => setTillNumber(e.target.value)}
                        style={{ width: '100%', padding: '8px', border: '1px solid #ccc', borderRadius: '4px', fontSize: '12px', boxSizing: 'border-box' }}
                      />
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  style={{
                    width: '100%',
                    padding: '10px',
                    backgroundColor: '#007bff',
                    border: 'none',
                    color: 'white',
                    fontSize: '15px',
                    fontWeight: 'bold',
                    borderRadius: '4px',
                    cursor: loading ? 'not-allowed' : 'pointer',
                  }}
                >
                  {loading ? 'Sending 6-Digit Email OTP...' : 'Send Verification Code & Continue →'}
                </button>
              </form>
            )}

            {signupStep === 'email_otp' && signupOtpMeta && (
              <div style={{ marginBottom: '8px' }}>
                <OtpCodeCard
                  accent="emerald"
                  badgeText="ACCOUNT EMAIL VERIFICATION"
                  title="Confirm Your Email Address"
                  subtitle="Enter the 6-digit verification code dispatched to verify your account before choosing your store subscription."
                  maskedEmail={signupOtpMeta.maskedEmail}
                  senderEmail={signupOtpMeta.senderEmail}
                  code={signupOtpCode}
                  onCodeChange={setSignupOtpCode}
                  onVerify={handleVerifySignupOtpSubmit}
                  onResend={handleResendSignupOtp}
                  onBack={() => {
                    setSignupStep('details');
                    setError(null);
                  }}
                  verifying={loading}
                  resending={signupOtpResending}
                  expiresInSeconds={signupOtpMeta.expiresInSeconds}
                  verifyButtonLabel="Verify 6-Digit Code & Choose Plan"
                  backLabel="Edit Details"
                />
              </div>
            )}

            {signupStep === 'subscription' && (
              <div>
                <p style={{ fontSize: '12px', color: '#666', marginBottom: '12px' }}>
                  {!selectedPlanObj
                    ? 'Select an available store subscription package:'
                    : isSelectedPlanFree
                      ? 'Free plan selected — no payment is required. Click Create Store below to launch your store.'
                      : 'Choose your subscription package to activate your store:'}
                </p>

                {!subscriptionPlansLoaded && activePlans.length === 0 ? (
                  <div style={{ padding: '16px', textAlign: 'center', fontSize: '12px', color: '#6b7280', border: '1px solid #e5e7eb', borderRadius: '8px', marginBottom: '15px' }}>
                    Loading available subscription packages...
                  </div>
                ) : activePlans.length === 0 ? (
                  <div style={{ padding: '14px', textAlign: 'center', fontSize: '12px', color: '#991b1b', backgroundColor: '#fef2f2', border: '1px solid #fecaca', borderRadius: '8px', marginBottom: '15px', fontWeight: 600 }}>
                    No active store subscription packages are currently offered. Please contact the administrator.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '15px' }}>
                    {activePlans.map((plan) => {
                      const isSelected = selectedPlanObj?.id === plan.id;
                      const planIsFree = Number(plan.price) <= 0;
                      return (
                        <div
                          key={plan.id}
                          onClick={() => {
                            setSelectedPlan(plan.id);
                            setError(null);
                          }}
                          style={{
                            padding: '12px',
                            borderRadius: '8px',
                            border: isSelected ? '2px solid #0a9f35' : '1px solid #ddd',
                            backgroundColor: isSelected ? '#f0fdf4' : '#fff',
                            cursor: 'pointer',
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            position: 'relative',
                          }}
                        >
                          <div style={{ paddingRight: '10px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 'bold', fontSize: '14px', color: '#111' }}>{plan.name}</span>
                              {plan.popular && (
                                <span style={{ fontSize: '10px', fontWeight: 'bold', backgroundColor: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: '4px' }}>
                                  Popular
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: '11px', color: '#666', marginTop: '3px', lineHeight: 1.4 }}>
                              {plan.features?.join(' • ')}
                            </div>
                          </div>
                          <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <div style={{ fontWeight: 900, fontSize: '15px', color: '#0a9f35' }}>
                              {planIsFree ? 'FREE (KSh 0)' : `KSh ${Number(plan.price ?? 0).toLocaleString()}`}
                            </div>
                            <div style={{ fontSize: '10px', color: '#777' }}>
                              {plan.period} ({plan.durationDays || 30} days)
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {selectedPlanObj && !isSelectedPlanFree && (
                  <div style={{ marginBottom: '15px' }}>
                    <div
                      style={{
                        padding: '8px 10px',
                        marginBottom: '10px',
                        borderRadius: '6px',
                        backgroundColor: '#f0f9ff',
                        border: '1px solid #bae6fd',
                        fontSize: '12px',
                        color: '#075985',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                      }}
                    >
                      <span>M-Pesa Paybill Payment</span>
                      <strong style={{ fontFamily: 'monospace' }}>Paybill: {paybillDisplayNumber}</strong>
                    </div>
                    <label style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#444', marginBottom: '4px' }}>
                      M-Pesa Number for Subscription Payment:
                    </label>
                    <input
                      type="tel"
                      value={subPhone}
                      onChange={(e) => setSubPhone(e.target.value)}
                      placeholder="e.g. 07******78"
                      style={{ width: '100%', padding: '9px', border: '1px solid #ccc', borderRadius: '4px', boxSizing: 'border-box', fontSize: '14px' }}
                    />
                  </div>
                )}

                {subPaymentStatus === 'waiting' && (
                  <div style={{ padding: '12px', background: subOffline ? '#fffbeb' : '#ecfdf5', border: `1px solid ${subOffline ? '#fcd34d' : '#6ee7b7'}`, borderRadius: '8px', textAlign: 'center', marginBottom: '12px', fontSize: '12px', color: subOffline ? '#92400e' : '#065f46' }}>
                    <div style={{ fontWeight: 'bold' }}>M-Pesa Paybill STK Push Sent to {maskPhoneNumber(subPhone)}</div>
                    <div style={{ marginTop: '3px' }}>Paybill Number: <strong style={{ fontFamily: 'monospace' }}>{paybillDisplayNumber}</strong> • Account: <strong style={{ fontFamily: 'monospace' }}>Subscription</strong></div>
                    {subOffline ? (
                      <div style={{ marginTop: '4px', fontWeight: 700 }}>Internet paused — waiting to reconnect &amp; verify with Safaricom automatically.</div>
                    ) : (
                      <div style={{ marginTop: '3px' }}>Please enter your M-Pesa PIN on your phone to complete activation ({subTimer}s)</div>
                    )}
                    <div style={{ display: 'flex', justifyContent: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={handleManualVerifySubSafaricom}
                        disabled={subCheckingSafaricom}
                        style={{ padding: '5px 12px', borderRadius: '6px', background: '#059669', border: 'none', color: '#ffffff', fontSize: '11px', fontWeight: 700, cursor: 'pointer', opacity: subCheckingSafaricom ? 0.6 : 1 }}
                      >
                        {subCheckingSafaricom ? 'Checking Safaricom...' : 'I Have Paid — Verify'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (subOrderId) {
                            resolvePendingStkCheckout(subOrderId, subCheckoutRequestId);
                            updateOrderStatus(subOrderId, 'cancelled', undefined, 'Subscription STK push cancelled by user').catch(() => {});
                          }
                          setSubPaymentStatus('idle');
                          setSubOrderId(null);
                        }}
                        style={{ padding: '5px 12px', borderRadius: '6px', background: '#fff', border: '1px solid #d1d5db', color: '#374151', fontSize: '11px', fontWeight: 700, cursor: 'pointer' }}
                      >
                        Cancel Payment Request
                      </button>
                    </div>
                  </div>
                )}

                {needsPasswordRecovery && (
                  <div style={{ padding: '12px', background: '#fffbeb', border: '1px solid #fcd34d', borderRadius: '8px', marginBottom: '12px', fontSize: '12px', color: '#78350f' }}>
                    <div style={{ fontWeight: 800, marginBottom: '6px' }}>Verify Ownership for Previously Used Email</div>
                    <p style={{ margin: '0 0 10px', lineHeight: 1.45 }}>
                      This email has an existing login credential from an earlier session. Choose one of the quick options below to continue with <strong>{email}</strong>:
                    </p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <button
                        type="button"
                        onClick={handleSendInlineRecoveryReset}
                        disabled={loading || recoveryResetSent}
                        style={{
                          padding: '8px 10px',
                          backgroundColor: recoveryResetSent ? '#d1fae5' : '#0284c7',
                          color: recoveryResetSent ? '#065f46' : '#ffffff',
                          border: 'none',
                          borderRadius: '6px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {recoveryResetSent ? '✓ Password Reset Email Sent — Check Inbox' : `Send Password Reset Link to ${email}`}
                      </button>
                      <button
                        type="button"
                        onClick={handleContinueWithGoogleInSignup}
                        disabled={loading}
                        style={{
                          padding: '8px 10px',
                          backgroundColor: '#ffffff',
                          color: '#1e293b',
                          border: '1px solid #cbd5e1',
                          borderRadius: '6px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        Continue with Google Sign-In
                      </button>
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      if (subOrderId && subPaymentStatus === 'waiting') {
                        updateOrderStatus(subOrderId, 'cancelled', undefined, 'Subscription payment cancelled').catch(() => {});
                      }
                      setSubPaymentStatus('idle');
                      setSubOrderId(null);
                      setNeedsPasswordRecovery(false);
                      setError(null);
                      setSignupStep('details');
                    }}
                    style={{
                      flex: 1,
                      padding: '10px',
                      background: '#eee',
                      border: 'none',
                      borderRadius: '4px',
                      cursor: 'pointer',
                      fontSize: '13px',
                      fontWeight: 600,
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    onClick={handleInitiateSubscriptionPayment}
                    disabled={!selectedPlanObj || loading || subPaymentStatus === 'initiating' || subPaymentStatus === 'waiting'}
                    style={{
                      flex: 2,
                      padding: '10px',
                      backgroundColor: !selectedPlanObj ? '#9ca3af' : '#0a9f35',
                      border: 'none',
                      color: 'white',
                      fontSize: '14px',
                      fontWeight: 'bold',
                      borderRadius: '4px',
                      cursor: !selectedPlanObj || loading || subPaymentStatus === 'initiating' || subPaymentStatus === 'waiting' ? 'not-allowed' : 'pointer',
                    }}
                  >
                    {!selectedPlanObj
                      ? 'Unavailable'
                      : isSelectedPlanFree
                        ? subPaymentStatus === 'initiating'
                          ? 'Creating Store...'
                          : 'Create Store'
                        : subPaymentStatus === 'waiting'
                          ? 'Verifying Payment...'
                          : subPaymentStatus === 'initiating'
                            ? 'Initiating Payment...'
                            : `Pay KSh ${Number(selectedPlanObj?.price ?? 0).toLocaleString()} & Activate Store`}
                  </button>
                </div>
              </div>
            )}

            {signupStep === 'created' && (
              <div style={{ textAlign: 'left', padding: '4px 0' }}>
                {/* Header Badge */}
                <div style={{ textAlign: 'center', marginBottom: '14px' }}>
                  <div
                    style={{
                      width: '52px',
                      height: '52px',
                      borderRadius: '16px',
                      backgroundColor: '#ecfdf5',
                      border: '1px solid #a7f3d0',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      margin: '0 auto 10px',
                      color: '#059669',
                      boxShadow: '0 4px 12px rgba(16, 185, 129, 0.15)',
                    }}
                  >
                    <CheckCircle2 style={{ width: '30px', height: '30px' }} />
                  </div>
                  <h3 style={{ fontSize: '19px', fontWeight: 800, color: '#0f172a', marginBottom: '4px', letterSpacing: '-0.02em' }}>
                    Store Created & Activated!
                  </h3>
                  <p style={{ fontSize: '13px', color: '#059669', fontWeight: 700, margin: 0 }}>
                    {paymentReceiptDoc && paymentReceiptDoc.amount <= 0
                      ? 'Free plan activated • Your store is live and ready'
                      : 'Subscription payment received • Your store is live and ready'}
                  </p>
                </div>

                {/* Official Notification Email Preview Card */}
                <div
                  style={{
                    backgroundColor: '#ffffff',
                    border: '1px solid #cbd5e1',
                    borderRadius: '14px',
                    overflow: 'hidden',
                    boxShadow: '0 4px 14px rgba(15, 23, 42, 0.05)',
                    marginBottom: '14px',
                  }}
                >
                  <div
                    style={{
                      backgroundColor: '#0f172a',
                      color: '#ffffff',
                      padding: '10px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: '12px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 700 }}>
                      <Mail style={{ width: '15px', height: '15px', color: '#38bdf8' }} />
                      <span>STORE ACTIVATION NOTIFICATION EMAIL</span>
                    </div>
                    <span style={{ fontSize: '11px', color: '#94a3b8' }}>
                      {sendingStoreDocsEmail
                        ? `Dispatching from bingwadatasolutions@gmail.com...`
                        : storeDocsEmailedTo
                        ? `Emailed from bingwadatasolutions@gmail.com to ${storeDocsEmailedTo}`
                        : `Target: ${email.trim()}`}
                    </span>
                  </div>

                  <div style={{ padding: '12px 14px' }}>
                    <div
                      style={{
                        fontSize: '11px',
                        textTransform: 'uppercase',
                        fontWeight: 800,
                        color: '#64748b',
                        marginBottom: '8px',
                        letterSpacing: '0.04em',
                      }}
                    >
                      Store Credentials & Specifications
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                        gap: '8px',
                        fontSize: '12px',
                      }}
                    >
                      <div style={{ background: '#f8fafc', padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#64748b', display: 'block', fontSize: '11px', fontWeight: 600 }}>Store Number</span>
                        <strong style={{ color: '#0a9f35', fontSize: '13px' }}>{generatedStoreNumber || 'STORE-849201'}</strong>
                      </div>

                      <div style={{ background: '#f8fafc', padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#64748b', display: 'block', fontSize: '11px', fontWeight: 600 }}>Store Owner Name</span>
                        <strong style={{ color: '#0f172a' }}>{name || storeName.trim()}</strong>
                      </div>

                      <div style={{ background: '#f8fafc', padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#64748b', display: 'block', fontSize: '11px', fontWeight: 600 }}>Store Registered Email</span>
                        <strong style={{ color: '#0f172a' }}>{email.trim()}</strong>
                      </div>

                      <div style={{ background: '#f8fafc', padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#64748b', display: 'block', fontSize: '11px', fontWeight: 600 }}>Contact Phone & Email</span>
                        <strong style={{ color: '#0f172a' }}>{storePhone.trim()} • {storeContactEmail.trim() || email.trim()}</strong>
                      </div>

                      <div style={{ background: '#f8fafc', padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#64748b', display: 'block', fontSize: '11px', fontWeight: 600 }}>Date of Activation</span>
                        <strong style={{ color: '#0f172a' }}>{activationDateDisplay || new Date().toLocaleDateString('en-KE')}</strong>
                      </div>

                      <div style={{ background: '#f8fafc', padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                        <span style={{ color: '#64748b', display: 'block', fontSize: '11px', fontWeight: 600 }}>Date of Expiry</span>
                        <strong style={{ color: '#0f172a' }}>{expiryDateDisplay || 'In 30 Days'}</strong>
                      </div>
                    </div>

                    {/* Store URL */}
                    <div
                      style={{
                        marginTop: '10px',
                        background: '#eff6ff',
                        padding: '9px 11px',
                        borderRadius: '8px',
                        border: '1px solid #bfdbfe',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                      }}
                    >
                      <div style={{ overflow: 'hidden' }}>
                        <span style={{ color: '#1e40af', display: 'block', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase' }}>
                          Store Link / URL
                        </span>
                        <span style={{ fontSize: '12px', fontWeight: 700, color: '#1d4ed8', wordBreak: 'break-all' }}>
                          {window.location.origin}/?store={createdStoreSlug}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const link = `${window.location.origin}/?store=${encodeURIComponent(createdStoreSlug)}`;
                          navigator.clipboard.writeText(link);
                          onShowToast('Store URL copied to clipboard!');
                        }}
                        style={{
                          backgroundColor: '#ffffff',
                          border: '1px solid #93c5fd',
                          borderRadius: '6px',
                          padding: '6px 10px',
                          fontSize: '11px',
                          fontWeight: 700,
                          color: '#1e40af',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <Copy style={{ width: '13px', height: '13px' }} />
                        <span>Copy</span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* Email PDF Attachments Section */}
                <div
                  style={{
                    backgroundColor: '#f8fafc',
                    border: '1px dashed #94a3b8',
                    borderRadius: '12px',
                    padding: '12px 14px',
                    marginBottom: '16px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      fontSize: '12px',
                      fontWeight: 800,
                      color: '#1e293b',
                      marginBottom: '10px',
                    }}
                  >
                    <FileText style={{ width: '15px', height: '15px', color: '#0a9f35' }} />
                    <span>EMAIL ATTACHMENTS (DOWNLOAD OFFICIAL PDF DOCUMENTS)</span>
                  </div>

                  {/* Live Store QR Code Preview Banner */}
                  {storeQrCodeUrl && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '12px', backgroundColor: '#f8fafc', border: '1px solid #cbd5e1', borderRadius: '12px', marginBottom: '12px' }}>
                      <img src={storeQrCodeUrl} alt="Store QR Code" style={{ width: '64px', height: '64px', borderRadius: '8px', border: '1px solid #94a3b8', backgroundColor: '#ffffff', padding: '2px', flexShrink: 0 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', color: '#0a9f35', fontWeight: 800, fontSize: '12px' }}>
                          <QrCode style={{ width: '14px', height: '14px' }} />
                          <span>OFFICIAL STORE QR CODE</span>
                        </div>
                        <p style={{ fontSize: '11px', color: '#475569', margin: '2px 0 0', lineHeight: 1.35 }}>
                          Scan with your phone camera to visit your store directly. Also embedded on both PDF certificates below.
                        </p>
                      </div>
                      <a
                        href={storeQrCodeUrl}
                        download={`${generatedStoreNumber || 'Store'}_QR_Code.png`}
                        style={{
                          padding: '7px 11px',
                          backgroundColor: '#0a9f35',
                          color: '#ffffff',
                          borderRadius: '6px',
                          fontSize: '11px',
                          fontWeight: 700,
                          textDecoration: 'none',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          flexShrink: 0,
                          boxShadow: '0 2px 4px rgba(10, 159, 53, 0.2)',
                        }}
                      >
                        <Download style={{ width: '13px', height: '13px' }} />
                        <span>Save QR</span>
                      </a>
                    </div>
                  )}

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px' }}>
                    {/* Attachment 1: Payment Receipt PDF (only shown for paid plans) */}
                    {(!paymentReceiptDoc || paymentReceiptDoc.amount > 0) && (
                      <div
                        style={{
                          backgroundColor: '#ffffff',
                          border: '1px solid #e2e8f0',
                          borderRadius: '10px',
                          padding: '10px 12px',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          boxShadow: '0 2px 4px rgba(0,0,0,0.03)',
                        }}
                      >
                        <div style={{ marginBottom: '8px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px', color: '#0a9f35', fontWeight: 800, fontSize: '12px', marginBottom: '3px' }}>
                            <CheckCircle2 style={{ width: '14px', height: '14px' }} />
                            <span>Payment Receipt</span>
                          </div>
                          <p style={{ fontSize: '11px', color: '#64748b', margin: 0, lineHeight: 1.3 }}>
                            Official M-Pesa receipt with QR code & status
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (paymentReceiptDoc) {
                              const pdf = generatePaymentReceiptPdf(paymentReceiptDoc);
                              pdf.save(`${generatedStoreNumber || 'STORE'}_Payment_Receipt.pdf`);
                              onShowToast('Payment receipt PDF downloaded!');
                            }
                          }}
                          style={{
                            backgroundColor: '#f0fdf4',
                            border: '1px solid #86efac',
                            color: '#166534',
                            padding: '7px 10px',
                            borderRadius: '6px',
                            fontSize: '12px',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '6px',
                          }}
                        >
                          <Download style={{ width: '13px', height: '13px' }} />
                          <span>Receipt (PDF)</span>
                        </button>
                      </div>
                    )}

                    {/* Attachment 2: Store Details PDF */}
                    <div
                      style={{
                        backgroundColor: '#ffffff',
                        border: '1px solid #e2e8f0',
                        borderRadius: '10px',
                        padding: '10px 12px',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                        boxShadow: '0 2px 4px rgba(0,0,0,0.03)',
                      }}
                    >
                      <div style={{ marginBottom: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', color: '#2563eb', fontWeight: 800, fontSize: '12px', marginBottom: '3px' }}>
                          <StoreIcon style={{ width: '14px', height: '14px' }} />
                          <span>Store Details</span>
                        </div>
                        <p style={{ fontSize: '11px', color: '#64748b', margin: 0, lineHeight: 1.3 }}>
                          Official activation certificate with QR code
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (storeDetailsDoc) {
                            const pdf = generateStoreDetailsPdf(storeDetailsDoc);
                            pdf.save(`${generatedStoreNumber || 'STORE'}_Store_Details.pdf`);
                            onShowToast('Store details certificate PDF downloaded!');
                          }
                        }}
                        style={{
                          backgroundColor: '#eff6ff',
                          border: '1px solid #93c5fd',
                          color: '#1e40af',
                          padding: '7px 10px',
                          borderRadius: '6px',
                          fontSize: '12px',
                          fontWeight: 700,
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px',
                        }}
                      >
                        <Download style={{ width: '13px', height: '13px' }} />
                        <span>Details (PDF)</span>
                      </button>
                    </div>

                    {/* Attachment 3: Store QR Code PNG */}
                    {storeQrCodeUrl && (
                      <div
                        style={{
                          backgroundColor: '#ffffff',
                          border: '1px solid #e2e8f0',
                          borderRadius: '10px',
                          padding: '10px 12px',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          boxShadow: '0 2px 4px rgba(0,0,0,0.03)',
                        }}
                      >
                        <div style={{ marginBottom: '8px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px', color: '#4f46e5', fontWeight: 800, fontSize: '12px', marginBottom: '3px' }}>
                            <QrCode style={{ width: '14px', height: '14px' }} />
                            <span>Store QR Code</span>
                          </div>
                          <p style={{ fontSize: '11px', color: '#64748b', margin: 0, lineHeight: 1.3 }}>
                            High-res PNG image for printing & sharing
                          </p>
                        </div>
                        <a
                          href={storeQrCodeUrl}
                          download={`${generatedStoreNumber || 'STORE'}_QR_Code.png`}
                          style={{
                            backgroundColor: '#eef2ff',
                            border: '1px solid #c7d2fe',
                            color: '#3730a3',
                            padding: '7px 10px',
                            borderRadius: '6px',
                            fontSize: '12px',
                            fontWeight: 700,
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '6px',
                            textDecoration: 'none',
                          }}
                        >
                          <Download style={{ width: '13px', height: '13px' }} />
                          <span>QR Code (PNG)</span>
                        </a>
                      </div>
                    )}
                  </div>
                </div>

                {/* Primary Action Buttons */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      const targetSlug = createdStoreSlug;
                      const createdName = storeName;
                      handleCloseAndClear();
                      setActiveStoreSlug(targetSlug);
                      const url = new URL(window.location.href);
                      url.searchParams.set('store', targetSlug);
                      window.history.pushState({}, '', url.toString());
                      onShowToast(`Welcome to ${createdName}! Your store is active and ready.`);
                    }}
                    style={{
                      width: '100%',
                      padding: '12px',
                      backgroundColor: '#0a9f35',
                      border: 'none',
                      color: 'white',
                      borderRadius: '10px',
                      fontSize: '14px',
                      fontWeight: 800,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px',
                      boxShadow: '0 4px 14px rgba(10, 159, 53, 0.3)',
                    }}
                  >
                    <StoreIcon style={{ width: '18px', height: '18px' }} />
                    <span>Open & Manage My Store Now</span>
                  </button>

                  {createdStoreDocId && storeDetailsDoc && paymentReceiptDoc && (
                    <button
                      type="button"
                      disabled={sendingStoreDocsEmail}
                      onClick={() => {
                        const matched = activePlans.find((p) => p.id === selectedPlan) || activePlans[0] || {
                          id: selectedPlan || 'custom',
                          name: storeDetailsDoc?.planName || 'Store Subscription',
                          durationDays: 30,
                        };
                        dispatchCreatedStoreDocumentsEmail({
                          storeId: createdStoreDocId,
                          storeSlug: createdStoreSlug,
                          storeNumber: generatedStoreNumber || 'STORE-NEW',
                          storeName: storeName.trim(),
                          ownerUid: user?.uid || 'owner',
                          ownerEmail: email.trim().toLowerCase(),
                          contactEmail: storeContactEmail.trim() || email.trim().toLowerCase(),
                          contactPhone: storePhone.trim(),
                          planId: matched.id,
                          planName: matched.name,
                          planFee: Number(paymentReceiptDoc.amount || 0),
                          planDuration: matched.durationDays || 30,
                          paidAtIso: new Date().toISOString(),
                          expiresAtIso: new Date(Date.now() + (matched.durationDays || 30) * 86400000).toISOString(),
                          receiptDoc: paymentReceiptDoc,
                          detailsDoc: storeDetailsDoc,
                          qrDataUrl: storeQrCodeUrl || undefined,
                        }).then(() => {
                          onShowToast(`Store documents & PDFs emailed from bingwadatasolutions@gmail.com to ${email.trim()}!`);
                        });
                      }}
                      style={{
                        width: '100%',
                        padding: '10px',
                        backgroundColor: '#eff6ff',
                        border: '1px solid #93c5fd',
                        borderRadius: '8px',
                        fontSize: '12px',
                        fontWeight: 700,
                        color: '#1e40af',
                        cursor: sendingStoreDocsEmail ? 'not-allowed' : 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '6px',
                      }}
                    >
                      <Mail style={{ width: '14px', height: '14px' }} />
                      <span>{sendingStoreDocsEmail ? 'Sending Documents to Email...' : 'Email Store Documents & PDFs Again'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      const link = `${window.location.origin}/?store=${encodeURIComponent(createdStoreSlug)}`;
                      navigator.clipboard.writeText(link);
                      onShowToast('Store link copied! You can share it directly on WhatsApp, Facebook, or SMS.');
                    }}
                    style={{
                      width: '100%',
                      padding: '10px',
                      backgroundColor: '#f1f5f9',
                      border: '1px solid #cbd5e1',
                      borderRadius: '8px',
                      fontSize: '12px',
                      fontWeight: 700,
                      color: '#334155',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '6px',
                    }}
                  >
                    <Copy style={{ width: '14px', height: '14px' }} />
                    <span>Copy Store Link to Share</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
