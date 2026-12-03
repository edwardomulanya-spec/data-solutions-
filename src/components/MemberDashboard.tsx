import React, { useEffect, useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { emitTopNotification } from '../context/NotificationContext';
import {
  X,
  Clock,
  CheckCircle2,
  Gift,
  Copy,
  Share2,
  ShoppingBag,
  Sliders,
  AlertCircle,
  Mail,
  Phone,
  ShieldCheck,
  UserCog,
  Send,
  XCircle,
  Store as StoreIcon,
  Lock,
  Eye,
  EyeOff,
  KeyRound,
  FileText,
  BarChart3,
} from 'lucide-react';
import { isValidEmailFormat, isValidPhoneFormat, normalizeEmail, normalizePhone } from '../lib/identityUtils';
import { maskPhoneNumber } from '../lib/maskUtils';
import { validateHarshPassword } from '../lib/passwordPolicy';
import {
  apiGetMyPayments,
  apiGetMyWallet,
  apiResendAccountDetailsEmail,
  apiSendDailySalesReport,
  apiUpdateCurrentUser,
} from '../lib/backendApi';
import {
  generateAccountDetailsPdfWithQr,
  generatePaymentReceiptPdfWithQr,
  generateQrCodeDataUrl,
  generateStoreDetailsPdfWithQr,
  generateStoreLicensePdfWithQr,
  getStoreLicenseData,
} from '../lib/pdfGenerator';

interface MemberDashboardProps {
  isOpen: boolean;
  initialTab?: 'overview' | 'orders' | 'account';
  onClose: () => void;
  onOpenAdmin: () => void;
  onOpenCreateStore?: () => void;
  onShowToast: (msg: string) => void;
}

export const MemberDashboard: React.FC<MemberDashboardProps> = ({
  isOpen,
  initialTab = 'overview',
  onClose,
  onOpenAdmin,
  onOpenCreateStore,
  onShowToast,
}) => {
  const { user, userProfile, isPending, isApproved, isRejected, isSuspended, logout, changeUserPassword } = useAuth();
  const {
    orders,
    stores,
    referralCodes,
    accountChangeRequests,
    checkIdentityAvailability,
    submitAccountChangeRequest,
    applyImmediateAccountChange,
  } = useData();

  const [activeTab, setActiveTab] = useState<'overview' | 'orders' | 'account'>(initialTab);

  // Account Email / Phone Change Form State
  const [newEmailInput, setNewEmailInput] = useState('');
  const [newPhoneInput, setNewPhoneInput] = useState('');
  const [currentPasswordInput, setCurrentPasswordInput] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [checkingAvailability, setCheckingAvailability] = useState(false);
  const [submittingChange, setSubmittingChange] = useState(false);
  const [applyingImmediate, setApplyingImmediate] = useState(false);
  const [availabilityStatus, setAvailabilityStatus] = useState<{
    checked: boolean;
    available: boolean;
    message: string;
  } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Harsh Password Change Form State
  const [pwdCurrent, setPwdCurrent] = useState('');
  const [pwdNew, setPwdNew] = useState('');
  const [pwdConfirm, setPwdConfirm] = useState('');
  const [showPwdNew, setShowPwdNew] = useState(false);
  const [updatingPassword, setUpdatingPassword] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setFormError(null);
      setAvailabilityStatus(null);
      setCurrentPasswordInput('');
      setPwdCurrent('');
      setPwdNew('');
      setPwdConfirm('');
      setPwdError(null);
    }
  }, [isOpen, initialTab]);

  const [myPayments, setMyPayments] = useState<Array<Record<string, any>>>([]);
  const [loadingPayments, setLoadingPayments] = useState(false);
  const [profileNameInput, setProfileNameInput] = useState('');
  const [savingProfileName, setSavingProfileName] = useState(false);
  const [resendingAccountDocs, setResendingAccountDocs] = useState(false);
  const [sendingDailyReport, setSendingDailyReport] = useState(false);

  useEffect(() => {
    if (isOpen && user) {
      setProfileNameInput(userProfile?.displayName || user.displayName || '');
      setLoadingPayments(true);
      apiGetMyPayments()
        .then((rows) => setMyPayments(rows))
        .catch(() => setMyPayments([]))
        .finally(() => setLoadingPayments(false));
    }
  }, [isOpen, user?.uid, userProfile?.displayName]);

  useEffect(() => {
    if (!formError) return;
    emitTopNotification(formError, 'error');
    const timer = setTimeout(() => {
      setFormError(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [formError]);

  if (!isOpen || !user) return null;

  const activeEmail = userProfile?.email || user.email || '';
  const activePhone = userProfile?.phone || '';

  // Find referral code stats
  const assignedCode = userProfile?.referralCode;
  const referralStats = assignedCode ? referralCodes.find((r) => r.code === assignedCode) : null;

  const myRequests = accountChangeRequests.filter((r) => r.uid === user.uid);
  const hasPendingChangeRequest = myRequests.some((r) => r.status === 'pending');
  const myOwnedStore = stores.find(
    (s) =>
      s.ownerUid === user.uid ||
      (activeEmail && normalizeEmail(s.ownerEmail) === normalizeEmail(activeEmail))
  );

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    onShowToast('Copied to clipboard!');
  };

  const shareReferralLink = () => {
    if (!assignedCode) return;
    const url = `${window.location.origin}/?ref=${assignedCode}`;
    if (navigator.share) {
      navigator.share({
        title: 'Vidziko Bundles Solutions',
        text: `Get instant discounts on Safaricom, Airtel and Telkom data bundles with code ${assignedCode}!`,
        url,
      }).catch(() => copyToClipboard(url));
    } else {
      copyToClipboard(url);
    }
  };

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
        referralCode: assignedCode || undefined,
        referralUsageCount: referralStats?.usageCount || 0,
        referralCommissionPercent: referralStats?.commissionPercent || 3,
        referralEarnings: referralStats?.totalEarnings || 0,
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

  const validateInputs = (): string | null => {
    const cleanEmail = normalizeEmail(newEmailInput);
    const rawPhone = newPhoneInput.trim();

    if (!cleanEmail && !rawPhone) {
      return 'Please enter a new login email, a new phone number, or both.';
    }
    if (cleanEmail && !isValidEmailFormat(cleanEmail)) {
      return 'Please enter a valid email address.';
    }
    if (rawPhone && !isValidPhoneFormat(rawPhone)) {
      return 'Please enter a valid phone number (9 to 15 digits).';
    }
    if (cleanEmail && cleanEmail === normalizeEmail(activeEmail) && !rawPhone) {
      return 'The entered email matches your current login email.';
    }
    if (rawPhone && normalizePhone(rawPhone) === normalizePhone(activePhone) && !cleanEmail) {
      return 'The entered phone number matches your current phone number.';
    }
    if (
      cleanEmail &&
      rawPhone &&
      cleanEmail === normalizeEmail(activeEmail) &&
      normalizePhone(rawPhone) === normalizePhone(activePhone)
    ) {
      return 'Both values match your current account details. Enter at least one new value.';
    }
    return null;
  };

  const handleCheckAvailability = async () => {
    setFormError(null);
    setAvailabilityStatus(null);
    const validationErr = validateInputs();
    if (validationErr) {
      setFormError(validationErr);
      return;
    }

    setCheckingAvailability(true);
    try {
      const res = await checkIdentityAvailability(
        newEmailInput.trim() || undefined,
        newPhoneInput.trim() || undefined,
        user.uid
      );
      if (!res.available) {
        const msg = res.message || 'Entered email or phone is already registered to another account. Submission denied.';
        setAvailabilityStatus({ checked: true, available: false, message: msg });
        setFormError(msg);
      } else {
        setAvailabilityStatus({
          checked: true,
          available: true,
          message: 'Verified available! Neither credential is used by any other account. You may now submit for admin approval.',
        });
      }
    } catch (err: any) {
      setFormError(err?.message || 'Unable to verify availability right now.');
    } finally {
      setCheckingAvailability(false);
    }
  };

  const handleApplyImmediateChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const validationErr = validateInputs();
    if (validationErr) {
      setFormError(validationErr);
      return;
    }

    setApplyingImmediate(true);
    try {
      const result = await applyImmediateAccountChange({
        newEmail: newEmailInput.trim() || undefined,
        newPhone: newPhoneInput.trim() || undefined,
        currentPassword: currentPasswordInput || undefined,
        reason: changeReason.trim() || undefined,
      });
      setNewEmailInput('');
      setNewPhoneInput('');
      setCurrentPasswordInput('');
      setChangeReason('');
      setAvailabilityStatus(null);
      onShowToast(result.message);
      emitTopNotification(result.message, 'success');
    } catch (err: any) {
      const errMsg = err?.message || 'Unable to update email or phone number.';
      setFormError(errMsg);
      setAvailabilityStatus({
        checked: true,
        available: false,
        message: errMsg,
      });
      onShowToast(errMsg);
    } finally {
      setApplyingImmediate(false);
    }
  };

  const handleSubmitAccountChange = async () => {
    setFormError(null);

    const validationErr = validateInputs();
    if (validationErr) {
      setFormError(validationErr);
      return;
    }

    setSubmittingChange(true);
    try {
      const result = await submitAccountChangeRequest({
        newEmail: newEmailInput.trim() || undefined,
        newPhone: newPhoneInput.trim() || undefined,
        reason: changeReason.trim() || undefined,
      });
      setNewEmailInput('');
      setNewPhoneInput('');
      setCurrentPasswordInput('');
      setChangeReason('');
      setAvailabilityStatus(null);
      onShowToast(result.message);
      emitTopNotification(result.message, 'success');
    } catch (err: any) {
      const errMsg = err?.message || 'Submission denied.';
      setFormError(errMsg);
      setAvailabilityStatus({
        checked: true,
        available: false,
        message: errMsg,
      });
      onShowToast(errMsg);
    } finally {
      setSubmittingChange(false);
    }
  };

  const handlePasswordUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    const pwdEval = validateHarshPassword(pwdNew);
    if (!pwdEval.valid) {
      const msg = pwdEval.error || 'New password does not meet harsh password security requirements.';
      setPwdError(msg);
      emitTopNotification(msg, 'error');
      return;
    }
    if (pwdNew !== pwdConfirm) {
      const msg = 'New password and confirmation do not match.';
      setPwdError(msg);
      emitTopNotification(msg, 'error');
      return;
    }

    setUpdatingPassword(true);
    try {
      await changeUserPassword(pwdCurrent, pwdNew);
      setPwdCurrent('');
      setPwdNew('');
      setPwdConfirm('');
      const okMsg = 'Password updated successfully under harsh security requirements!';
      onShowToast(okMsg);
      emitTopNotification(okMsg, 'success');
    } catch (err: any) {
      const msg = err?.message || 'Unable to update password right now.';
      setPwdError(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setUpdatingPassword(false);
    }
  };

  const renderAccountChangeSection = () => (
    <div className="space-y-5">
      {/* Current Account Identity Summary */}
      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        <div className="bg-white rounded-xl p-3 border border-slate-200/80">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Mail className="w-3.5 h-3.5 text-[#0a9f35]" />
            <span>Current Login Email</span>
          </div>
          <div className="font-mono font-bold text-slate-900 mt-1 break-all">
            {activeEmail || 'Not set'}
          </div>
        </div>

        <div className="bg-white rounded-xl p-3 border border-slate-200/80">
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
            <Phone className="w-3.5 h-3.5 text-[#0a9f35]" />
            <span>Current Phone Number</span>
          </div>
          <div className="font-mono font-bold text-slate-900 mt-1">
            {activePhone ? maskPhoneNumber(activePhone) : 'Not set'}
          </div>
        </div>
      </div>

      {/* Change Request Form */}
      <form onSubmit={handleApplyImmediateChange} className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4">
        <div>
          <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
            <UserCog className="w-4 h-4 text-[#0a9f35]" />
            <span>Update Login Email or Phone Number</span>
          </h4>
          <p className="text-xs text-gray-500 mt-1">
            Enter a new login email, a new phone number, or both. When you update your login email, it replaces your registered email in the system so only the new email works for login and your previous email is no longer accepted.
          </p>
        </div>

        {formError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs font-semibold flex items-start gap-2">
            <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{formError}</span>
          </div>
        )}

        {availabilityStatus && availabilityStatus.available && !formError && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-semibold flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <span>{availabilityStatus.message}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div>
            <label className="block font-bold text-gray-700 mb-1">
              New Login Email (Optional)
            </label>
            <input
              type="email"
              value={newEmailInput}
              onChange={(e) => {
                setNewEmailInput(e.target.value);
                setAvailabilityStatus(null);
                if (formError) setFormError(null);
              }}
              placeholder="e.g. newemail@domain.com"
              className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-[#0a9f35]"
            />
          </div>

          <div>
            <label className="block font-bold text-gray-700 mb-1">
              New Phone Number (Optional)
            </label>
            <input
              type="tel"
              value={newPhoneInput}
              onChange={(e) => {
                setNewPhoneInput(e.target.value);
                setAvailabilityStatus(null);
                if (formError) setFormError(null);
              }}
              placeholder="e.g. 07******78"
              className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono text-xs focus:outline-none focus:border-[#0a9f35]"
            />
          </div>
        </div>

        {newEmailInput.trim().length > 0 && user.providerData?.some((p) => p.providerId === 'password') && (
          <div className="text-xs">
            <label className="block font-bold text-gray-700 mb-1">
              Current Password (Recommended for Immediate Auth Email Update)
            </label>
            <input
              type="password"
              value={currentPasswordInput}
              onChange={(e) => {
                setCurrentPasswordInput(e.target.value);
                if (formError) setFormError(null);
              }}
              placeholder="Enter your current password to verify email change"
              className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs focus:outline-none focus:border-[#0a9f35]"
            />
          </div>
        )}

        <div className="text-xs">
          <label className="block font-bold text-gray-700 mb-1">
            Reason for Change (Optional)
          </label>
          <input
            type="text"
            maxLength={250}
            value={changeReason}
            onChange={(e) => setChangeReason(e.target.value)}
            placeholder="e.g. Switched primary business email / lost SIM card"
            className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs focus:outline-none focus:border-[#0a9f35]"
          />
        </div>

        <div className="flex flex-col sm:flex-row flex-wrap gap-2.5 pt-1">
          <button
            type="button"
            onClick={handleCheckAvailability}
            disabled={checkingAvailability || submittingChange || applyingImmediate}
            className="px-4 py-2.5 rounded-xl border border-gray-300 bg-gray-50 hover:bg-gray-100 text-gray-800 text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {checkingAvailability ? 'Checking Database...' : 'Check Availability'}
          </button>

          <button
            type="submit"
            disabled={
              applyingImmediate ||
              submittingChange ||
              checkingAvailability ||
              (availabilityStatus?.checked === true && !availabilityStatus.available)
            }
            className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-extrabold shadow-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>{applyingImmediate ? 'Updating Account...' : 'Update Email / Phone Now'}</span>
          </button>

          <button
            type="button"
            onClick={handleSubmitAccountChange}
            disabled={
              submittingChange ||
              applyingImmediate ||
              checkingAvailability ||
              (availabilityStatus?.checked === true && !availabilityStatus.available)
            }
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-extrabold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{submittingChange ? 'Submitting...' : 'Submit for Admin Approval'}</span>
          </button>
        </div>

        <div className="bg-amber-50 border border-amber-200/80 rounded-xl p-3 text-[11px] text-amber-900 flex items-start gap-2">
          <ShieldCheck className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>
            Clicking <strong>Update Email / Phone Now</strong> immediately changes your registered login email and/or phone number across your account and linked store, blocking future logins with the previous email. You can also submit for administrator approval if preferred.
          </span>
        </div>
      </form>

      {/* Harsh Password Security Card */}
      <form onSubmit={handlePasswordUpdate} className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4">
        <div>
          <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#0a9f35]" />
            <span>Account Password Security</span>
          </h4>
          <p className="text-xs text-gray-500 mt-1">
            Requires at least 8 characters combining uppercase &amp; lowercase letters, numbers, and special characters.
          </p>
        </div>

        {pwdError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs font-semibold flex items-start gap-2">
            <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{pwdError}</span>
          </div>
        )}

        {user.providerData?.some((p) => p.providerId === 'password') && (
          <div className="text-xs">
            <label className="block font-bold text-gray-700 mb-1">
              Current Password *
            </label>
            <input
              type="password"
              required
              value={pwdCurrent}
              onChange={(e) => {
                setPwdCurrent(e.target.value);
                if (pwdError) setPwdError(null);
              }}
              placeholder="Enter current password"
              className="w-full px-3 py-2.5 rounded-xl border border-gray-300 text-xs focus:outline-none focus:border-[#0a9f35]"
            />
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div>
            <label className="block font-bold text-gray-700 mb-1">
              New Strong Password *
            </label>
            <div className="relative">
              <input
                type={showPwdNew ? 'text' : 'password'}
                required
                value={pwdNew}
                onChange={(e) => {
                  setPwdNew(e.target.value);
                  if (pwdError) setPwdError(null);
                }}
                placeholder="Mix of A-Z, a-z, 0-9 & !@#$"
                className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 text-xs focus:outline-none focus:border-[#0a9f35]"
              />
              <button
                type="button"
                onClick={() => setShowPwdNew((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                aria-label={showPwdNew ? 'Hide password' : 'Show password'}
              >
                {showPwdNew ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div>
            <label className="block font-bold text-gray-700 mb-1">
              Confirm New Password *
            </label>
            <input
              type={showPwdNew ? 'text' : 'password'}
              required
              value={pwdConfirm}
              onChange={(e) => {
                setPwdConfirm(e.target.value);
                if (pwdError) setPwdError(null);
              }}
              placeholder="Re-enter strong password"
              className="w-full px-3 py-2.5 rounded-xl border border-gray-300 text-xs focus:outline-none focus:border-[#0a9f35]"
            />
          </div>
        </div>

        {(() => {
          const evalRes = validateHarshPassword(pwdNew);
          return (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-700 flex items-center gap-1.5">
                  <Lock className="w-3.5 h-3.5 text-[#0a9f35]" />
                  <span>Password Strength</span>
                </span>
                <span
                  className={`font-extrabold ${
                    !pwdNew
                      ? 'text-slate-400'
                      : evalRes.score >= 85
                      ? 'text-emerald-700'
                      : evalRes.score >= 60
                      ? 'text-amber-700'
                      : 'text-red-700'
                  }`}
                >
                  {evalRes.label}
                </span>
              </div>
              <div className="h-1.5 w-full bg-slate-200 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-200 ${
                    evalRes.score >= 85
                      ? 'bg-emerald-600'
                      : evalRes.score >= 60
                      ? 'bg-amber-500'
                      : 'bg-red-500'
                  }`}
                  style={{ width: `${evalRes.score}%` }}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                {evalRes.checks.map((c) => (
                  <div
                    key={c.id}
                    className={`flex items-center gap-1.5 ${
                      c.passed ? 'text-emerald-700 font-bold' : 'text-slate-500'
                    }`}
                  >
                    <span>{c.passed ? '✓' : '○'}</span>
                    <span>{c.label}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })()}

        <button
          type="submit"
          disabled={updatingPassword}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
        >
          <Lock className="w-3.5 h-3.5" />
          <span>{updatingPassword ? 'Updating Password...' : 'Update Password'}</span>
        </button>
      </form>

      {/* Request History */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h5 className="text-xs font-extrabold uppercase tracking-wider text-gray-500">
            My Change Request History ({myRequests.length})
          </h5>
          {hasPendingChangeRequest && (
            <span className="text-[10px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded">
              Pending Admin Review
            </span>
          )}
        </div>

        {myRequests.length === 0 ? (
          <div className="p-5 text-center rounded-2xl border border-dashed border-gray-200 text-xs text-gray-400">
            No email or phone change requests submitted yet.
          </div>
        ) : (
          <div className="space-y-2">
            {myRequests.map((req) => (
              <div
                key={req.id}
                className="p-3.5 rounded-2xl border border-gray-200 bg-gray-50/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {req.newEmail && (
                      <span className="font-mono font-bold text-gray-900">
                        Email: {req.newEmail}
                      </span>
                    )}
                    {req.newPhone && (
                      <span className="font-mono font-bold text-gray-900">
                        Phone: {maskPhoneNumber(req.newPhone)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-gray-500">
                    Previous: {req.currentEmail}
                    {req.currentPhone ? ` • ${maskPhoneNumber(req.currentPhone)}` : ''}
                  </div>
                  {req.status === 'rejected' && req.rejectionReason && (
                    <div className="text-[11px] text-red-700 font-semibold">
                      Admin Note: {req.rejectionReason}
                    </div>
                  )}
                </div>

                <span
                  className={`self-start sm:self-center text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-md shrink-0 ${
                    req.status === 'approved'
                      ? 'bg-emerald-100 text-emerald-800'
                      : req.status === 'rejected'
                      ? 'bg-red-100 text-red-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {req.status === 'approved'
                    ? 'Approved & Synced'
                    : req.status === 'rejected'
                    ? 'Rejected'
                    : 'Pending Approval'}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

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

        {/* Pending Approval Screen State (Still allows submitting email/phone update request) */}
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
                  All registered accounts require verification by an administrator. If you need to update your login email or phone number while waiting, you can submit a request below.
                </p>
              </div>
            </div>

            {renderAccountChangeSection()}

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
              This account registration was not approved. You can still purchase data bundles as a
              guest anytime.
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
                <Gift className="w-4 h-4" />
                <span>Referral Code & Earnings</span>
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
                <UserCog className="w-4 h-4" />
                <span>Login Email & Phone</span>
                {hasPendingChangeRequest && (
                  <span className="ml-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-black">
                    Pending
                  </span>
                )}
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

                  {/* Referral Code Showcase */}
                  <div className="bg-gradient-to-br from-[#eaf8ee] to-white border-2 border-[#8bd59e] rounded-3xl p-6 shadow-sm">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div>
                        <span className="text-[10px] font-black uppercase tracking-wider text-[#087b2a] bg-white px-2.5 py-1 rounded-md border border-green-200 shadow-2xs">
                          Official Admin Assigned Code
                        </span>
                        <div className="mt-2 flex items-baseline gap-2">
                          <span className="text-3xl sm:text-4xl font-mono font-black text-[#0a9f35] tracking-tight">
                            {assignedCode || 'PENDING-CODE'}
                          </span>
                          {assignedCode && (
                            <button
                              onClick={() => copyToClipboard(assignedCode)}
                              className="p-1.5 text-gray-500 hover:text-[#0a9f35] bg-white rounded-lg border border-gray-200 shadow-2xs cursor-pointer"
                              title="Copy Referral Code"
                            >
                              <Copy className="w-4 h-4" />
                            </button>
                          )}
                        </div>
                        <p className="text-xs text-gray-600 mt-1">
                          Share this code with clients and friends to offer them 5% discount and earn
                          commission on every completed bundle transaction.
                        </p>
                      </div>

                      {assignedCode && (
                        <div className="flex flex-col sm:flex-row gap-2">
                          <button
                            onClick={shareReferralLink}
                            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-extrabold transition-all shadow-xs cursor-pointer"
                          >
                            <Share2 className="w-3.5 h-3.5" />
                            <span>Share Link</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Referral Stats Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200">
                      <div className="text-xs text-gray-500 font-semibold">Total Uses</div>
                      <div className="text-2xl font-black text-gray-900 mt-1 tabular-nums">
                        {referralStats?.usageCount || 0}
                      </div>
                      <div className="text-[10px] text-gray-400 mt-0.5">Purchases with code</div>
                    </div>

                    <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200">
                      <div className="text-xs text-gray-500 font-semibold">Commission Rate</div>
                      <div className="text-2xl font-black text-[#0a9f35] mt-1 tabular-nums">
                        {referralStats?.commissionPercent || 3}%
                      </div>
                      <div className="text-[10px] text-gray-400 mt-0.5">Per verified sale</div>
                    </div>

                    <div className="bg-gray-50 rounded-2xl p-4 border border-gray-200">
                      <div className="text-xs text-gray-500 font-semibold">Total Commission</div>
                      <div className="text-2xl font-black text-gray-900 mt-1 tabular-nums">
                        KSh {(referralStats?.totalEarnings || 0).toLocaleString()}
                      </div>
                      <div className="text-[10px] text-emerald-600 mt-0.5">Paid via M-Pesa</div>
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
                  {/* SQLite Order Metrics Summary */}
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
                              To: {maskPhoneNumber(ord.recipientPhone)} • M-Pesa: {ord.mpesaRef || 'Pending STK'}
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

                  {/* SQLite Payment History */}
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
                  <div className="bg-white border border-gray-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-end gap-3 text-xs">
                    <div className="flex-1">
                      <label className="block font-bold text-gray-700 mb-1">Display Name (SQLite Profile)</label>
                      <input
                        type="text"
                        value={profileNameInput}
                        onChange={(e) => setProfileNameInput(e.target.value)}
                        placeholder="Your full or display name"
                        className="w-full px-3 py-2 rounded-xl border border-gray-300 text-xs focus:outline-none focus:border-[#0a9f35]"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={savingProfileName || !profileNameInput.trim()}
                      onClick={async () => {
                        setSavingProfileName(true);
                        try {
                          await apiUpdateCurrentUser({ displayName: profileNameInput.trim() });
                          onShowToast('Profile name updated in database!');
                        } catch (err: any) {
                          onShowToast(err?.message || 'Unable to update display name.');
                        } finally {
                          setSavingProfileName(false);
                        }
                      }}
                      className="px-4 py-2 rounded-xl bg-gray-900 hover:bg-black text-white font-bold text-xs cursor-pointer disabled:opacity-50"
                    >
                      {savingProfileName ? 'Saving...' : 'Save Name'}
                    </button>
                  </div>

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
                  {renderAccountChangeSection()}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
