import React, { useEffect, useState } from 'react';
import { useAuth, isSuperAdminIdentity } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { emitTopNotification } from '../context/NotificationContext';
import {
  Mail,
  Phone,
  ShieldCheck,
  UserCog,
  CheckCircle2,
  XCircle,
  Lock,
  Eye,
  EyeOff,
  KeyRound,
  Store as StoreIcon,
  Upload,
  Trash2,
  ArrowLeft,
  RefreshCw,
} from 'lucide-react';
import {
  isValidEmailFormat,
  isValidPhoneFormat,
  normalizeEmail,
  normalizePhone,
} from '../lib/identityUtils';
import { sanitizeSafeCatalogOrImageUrl } from '../lib/securityUtils';
import { getBrokenPasswordStrength, validateHarshPassword } from '../lib/passwordPolicy';
import { apiUpdateCurrentUser } from '../lib/backendApi';

interface UnifiedAccountSettingsPanelProps {
  onShowToast: (msg: string) => void;
}

export const UnifiedAccountSettingsPanel: React.FC<UnifiedAccountSettingsPanelProps> = ({
  onShowToast,
}) => {
  const { user, userProfile, isAdmin, changeUserPassword, syncAuthCredentialEmail } = useAuth();
  const {
    stores,
    siteSettings,
    updateStore,
    updateSiteSettings,
    requestContactChangeOtp,
    verifyContactChangeOtp,
  } = useData();

  const activeEmail = userProfile?.email || user?.email || '';
  const activePhone = userProfile?.phone || '';
  const isSuperOrAdmin =
    Boolean(isAdmin) ||
    isSuperAdminIdentity(user) ||
    userProfile?.role === 'super_admin' ||
    userProfile?.role === 'admin';

  const myOwnedStore = stores.find(
    (s) =>
      (user?.uid && s.ownerUid === user.uid) ||
      (activeEmail && normalizeEmail(s.ownerEmail) === normalizeEmail(activeEmail))
  );

  // 1. Display Name State
  const [profileNameInput, setProfileNameInput] = useState(
    userProfile?.displayName || user?.displayName || ''
  );
  const [savingProfileName, setSavingProfileName] = useState(false);

  // 2. Store Logo & Support Branding State (for Store Owners OR Super Admin / Admin Hub)
  const [brandSupportEmail, setBrandSupportEmail] = useState('');
  const [brandSupportPhone, setBrandSupportPhone] = useState('');
  const [brandLogoUrl, setBrandLogoUrl] = useState<string | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [savingBranding, setSavingBranding] = useState(false);

  // 2B. Two-Step OTP Store Name Change State
  const [storeNameStep, setStoreNameStep] = useState<'input' | 'otp'>('input');
  const [newStoreNameInput, setNewStoreNameInput] = useState('');
  const [pendingNewStoreName, setPendingNewStoreName] = useState('');
  const [storeNameOtpInput, setStoreNameOtpInput] = useState('');
  const [storeNameOtpEmail, setStoreNameOtpEmail] = useState('');
  const [sendingStoreNameOtp, setSendingStoreNameOtp] = useState(false);
  const [verifyingStoreNameOtp, setVerifyingStoreNameOtp] = useState(false);
  const [storeNameError, setStoreNameError] = useState<string | null>(null);

  // 3. Two-Step OTP Login Email Change State
  const [emailStep, setEmailStep] = useState<'input' | 'otp'>('input');
  const [newEmailInput, setNewEmailInput] = useState('');
  const [confirmEmailInput, setConfirmEmailInput] = useState('');
  const [pendingNewEmail, setPendingNewEmail] = useState('');
  const [emailOtpInput, setEmailOtpInput] = useState('');
  const [sendingEmailOtp, setSendingEmailOtp] = useState(false);
  const [verifyingEmailOtp, setVerifyingEmailOtp] = useState(false);
  const [emailChangeError, setEmailChangeError] = useState<string | null>(null);
  const [emailChangedLoginLink, setEmailChangedLoginLink] = useState<string | null>(null);

  // 4. Two-Step OTP Phone Change State
  const [phoneStep, setPhoneStep] = useState<'input' | 'otp'>('input');
  const [newPhoneInput, setNewPhoneInput] = useState('');
  const [pendingNewPhone, setPendingNewPhone] = useState('');
  const [phoneOtpInput, setPhoneOtpInput] = useState('');
  const [sendingPhoneOtp, setSendingPhoneOtp] = useState(false);
  const [verifyingPhoneOtp, setVerifyingPhoneOtp] = useState(false);
  const [phoneChangeError, setPhoneChangeError] = useState<string | null>(null);

  // 5. Password Update State
  const [pwdCurrent, setPwdCurrent] = useState('');
  const [pwdNew, setPwdNew] = useState('');
  const [pwdConfirm, setPwdConfirm] = useState('');
  const [showPwdNew, setShowPwdNew] = useState(false);
  const [updatingPassword, setUpdatingPassword] = useState(false);
  const [pwdError, setPwdError] = useState<string | null>(null);

  useEffect(() => {
    setProfileNameInput(userProfile?.displayName || user?.displayName || '');
  }, [userProfile?.displayName, user?.displayName]);

  useEffect(() => {
    if (myOwnedStore) {
      setNewStoreNameInput(myOwnedStore.name || '');
      setBrandSupportEmail(myOwnedStore.contactEmail || myOwnedStore.ownerEmail || activeEmail);
      setBrandSupportPhone(myOwnedStore.contactPhone || activePhone || '');
      setBrandLogoUrl(myOwnedStore.storeLogoUrl || null);
    } else if (isSuperOrAdmin) {
      setNewStoreNameInput(siteSettings.title || 'Bingwa Data Solutions');
      setBrandSupportEmail(siteSettings.supportEmail || activeEmail || 'bingwadatasolutions@gmail.com');
      setBrandSupportPhone(siteSettings.supportPhone || '0114429864');
      setBrandLogoUrl(siteSettings.storeLogoUrl || null);
    }
  }, [
    myOwnedStore?.id,
    myOwnedStore?.name,
    myOwnedStore?.contactEmail,
    myOwnedStore?.contactPhone,
    myOwnedStore?.storeLogoUrl,
    isSuperOrAdmin,
    siteSettings.title,
    siteSettings.supportEmail,
    siteSettings.supportPhone,
    siteSettings.storeLogoUrl,
  ]);

  if (!user) return null;

  const currentStoreName = myOwnedStore
    ? myOwnedStore.name || ''
    : siteSettings.title || 'Bingwa Data Solutions';
  const targetStoreIdForRename = myOwnedStore ? myOwnedStore.id : 'main_hub';

  const handleLogoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      onShowToast('Logo image must be under 2MB.');
      return;
    }
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext || '')) {
      onShowToast('Please choose a PNG, JPG, JPEG, WEBP, or GIF logo image.');
      return;
    }
    setUploadingLogo(true);
    const reader = new FileReader();
    reader.onload = () => {
      setBrandLogoUrl(reader.result as string);
      setUploadingLogo(false);
      onShowToast('Logo loaded! Click "Save Store Details" to publish.');
    };
    reader.onerror = () => {
      setUploadingLogo(false);
      onShowToast('Failed to read selected image file.');
    };
    reader.readAsDataURL(file);
  };

  const handleSaveBranding = async (e: React.FormEvent) => {
    e.preventDefault();
    if (brandSupportEmail.trim() && !isValidEmailFormat(brandSupportEmail.trim())) {
      onShowToast('Please enter a valid support email address.');
      return;
    }
    if (brandSupportPhone.trim() && !isValidPhoneFormat(brandSupportPhone.trim())) {
      onShowToast('Please enter a valid support phone number.');
      return;
    }

    setSavingBranding(true);
    try {
      if (myOwnedStore) {
        await updateStore(myOwnedStore.id, {
          contactEmail: brandSupportEmail.trim() || undefined,
          contactPhone: brandSupportPhone.trim() || undefined,
          storeLogoUrl: brandLogoUrl || null,
        });
        const msg = 'Store logo and support details saved!';
        onShowToast(msg);
        emitTopNotification(msg, 'success');
      } else if (isSuperOrAdmin) {
        await updateSiteSettings({
          ...siteSettings,
          supportEmail: brandSupportEmail.trim() || siteSettings.supportEmail,
          supportPhone: brandSupportPhone.trim() || siteSettings.supportPhone,
          storeLogoUrl: brandLogoUrl || null,
        });
        const msg = 'Main store logo and support details updated live!';
        onShowToast(msg);
        emitTopNotification(msg, 'success');
      }
    } catch (err: any) {
      const msg = err?.message || 'Unable to save store settings.';
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setSavingBranding(false);
    }
  };

  const handleRequestStoreNameOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setStoreNameError(null);

    const targetName =
      storeNameStep === 'otp' && pendingNewStoreName
        ? pendingNewStoreName
        : newStoreNameInput.trim();
    if (!targetName || targetName.length < 2) {
      setStoreNameError('Store name must be at least 2 characters long.');
      return;
    }
    if (targetName.toLowerCase() === currentStoreName.trim().toLowerCase()) {
      setStoreNameError('Entered store name matches your current store name.');
      return;
    }

    setSendingStoreNameOtp(true);
    try {
      const res = await requestContactChangeOtp({
        type: 'store_name',
        storeId: targetStoreIdForRename,
        newStoreName: targetName,
      });
      setPendingNewStoreName(targetName);
      setStoreNameOtpEmail(res.targetEmail || activeEmail);
      setStoreNameStep('otp');
      setStoreNameOtpInput('');
      onShowToast(res.message);
      emitTopNotification(res.message, 'info');
    } catch (err: any) {
      const msg = err?.message || 'Unable to send OTP verification code for store rename.';
      setStoreNameError(msg);
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setSendingStoreNameOtp(false);
    }
  };

  const handleVerifyStoreNameOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setStoreNameError(null);
    const cleanCode = storeNameOtpInput.replace(/\D/g, '').trim();
    if (cleanCode.length !== 6) {
      setStoreNameError('Enter the 6-digit OTP code sent to your email.');
      return;
    }

    setVerifyingStoreNameOtp(true);
    try {
      const res = await verifyContactChangeOtp({
        type: 'store_name',
        storeId: targetStoreIdForRename,
        newStoreName: pendingNewStoreName,
        code: cleanCode,
      });
      setStoreNameStep('input');
      setPendingNewStoreName('');
      setStoreNameOtpInput('');
      setNewStoreNameInput(res.newStoreName || pendingNewStoreName);
      onShowToast(res.message);
      emitTopNotification(res.message, 'success');
    } catch (err: any) {
      const msg = err?.message || 'Invalid or expired OTP code.';
      setStoreNameError(msg);
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setVerifyingStoreNameOtp(false);
    }
  };

  const handleRequestEmailOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setEmailChangeError(null);
    setEmailChangedLoginLink(null);

    const targetEmail = emailStep === 'otp' && pendingNewEmail ? pendingNewEmail : normalizeEmail(newEmailInput);
    const confirmEmail = emailStep === 'otp' && pendingNewEmail ? pendingNewEmail : normalizeEmail(confirmEmailInput);

    if (!targetEmail || !isValidEmailFormat(targetEmail)) {
      setEmailChangeError('Please enter a valid new email address.');
      return;
    }
    if (targetEmail !== confirmEmail) {
      setEmailChangeError('New email and confirmation email do not match.');
      return;
    }
    if (targetEmail === normalizeEmail(activeEmail)) {
      setEmailChangeError('Entered email is already your current login email.');
      return;
    }

    setSendingEmailOtp(true);
    try {
      const res = await requestContactChangeOtp({
        type: 'email',
        newEmail: targetEmail,
        confirmEmail,
      });
      setPendingNewEmail(targetEmail);
      setEmailStep('otp');
      setEmailOtpInput('');
      onShowToast(res.message);
      emitTopNotification(res.message, 'info');
    } catch (err: any) {
      const msg = err?.message || 'Unable to send OTP to the new email address.';
      setEmailChangeError(msg);
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setSendingEmailOtp(false);
    }
  };

  const handleVerifyEmailOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setEmailChangeError(null);
    const cleanCode = emailOtpInput.replace(/\D/g, '').trim();
    if (cleanCode.length !== 6) {
      setEmailChangeError('Enter the 6-digit OTP code sent to your new email.');
      return;
    }

    setVerifyingEmailOtp(true);
    try {
      const res = await verifyContactChangeOtp({
        type: 'email',
        newEmail: pendingNewEmail,
        code: cleanCode,
      });
      await syncAuthCredentialEmail(pendingNewEmail).catch(() => {});
      setEmailStep('input');
      setNewEmailInput('');
      setConfirmEmailInput('');
      setPendingNewEmail('');
      setEmailOtpInput('');
      if (res.loginLink) {
        setEmailChangedLoginLink(res.loginLink);
      }
      onShowToast(res.message);
      emitTopNotification(res.message, 'success');
    } catch (err: any) {
      const msg = err?.message || 'Invalid or expired OTP code.';
      setEmailChangeError(msg);
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setVerifyingEmailOtp(false);
    }
  };

  const handleRequestPhoneOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setPhoneChangeError(null);

    const targetPhone = phoneStep === 'otp' && pendingNewPhone ? pendingNewPhone : newPhoneInput.trim();
    if (!targetPhone || !isValidPhoneFormat(targetPhone)) {
      setPhoneChangeError('Please enter a valid phone number (9 to 15 digits).');
      return;
    }
    if (normalizePhone(targetPhone) === normalizePhone(activePhone)) {
      setPhoneChangeError('Entered phone number matches your current number.');
      return;
    }

    setSendingPhoneOtp(true);
    try {
      const res = await requestContactChangeOtp({
        type: 'phone',
        newPhone: targetPhone,
      });
      setPendingNewPhone(targetPhone);
      setPhoneStep('otp');
      setPhoneOtpInput('');
      onShowToast(res.message);
      emitTopNotification(res.message, 'info');
    } catch (err: any) {
      const msg = err?.message || 'Unable to send confirmation OTP to your email.';
      setPhoneChangeError(msg);
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setSendingPhoneOtp(false);
    }
  };

  const handleVerifyPhoneOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setPhoneChangeError(null);
    const cleanCode = phoneOtpInput.replace(/\D/g, '').trim();
    if (cleanCode.length !== 6) {
      setPhoneChangeError('Enter the 6-digit OTP code sent to your email.');
      return;
    }

    setVerifyingPhoneOtp(true);
    try {
      const res = await verifyContactChangeOtp({
        type: 'phone',
        newPhone: pendingNewPhone,
        code: cleanCode,
      });
      setPhoneStep('input');
      setNewPhoneInput('');
      setPendingNewPhone('');
      setPhoneOtpInput('');
      onShowToast(res.message);
      emitTopNotification(res.message, 'success');
    } catch (err: any) {
      const msg = err?.message || 'Invalid or expired OTP code.';
      setPhoneChangeError(msg);
      onShowToast(msg);
      emitTopNotification(msg, 'error');
    } finally {
      setVerifyingPhoneOtp(false);
    }
  };

  const handlePasswordUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdError(null);
    const pwdEval = validateHarshPassword(pwdNew);
    if (!pwdEval.valid) {
      const msg = pwdEval.error || 'New password must be 8+ characters combining all character types.';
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
      const okMsg = 'Password updated successfully!';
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

  const brokenStrength = getBrokenPasswordStrength(pwdNew);
  const pwdChecks = validateHarshPassword(pwdNew);

  return (
    <div className="space-y-5">
      {/* Current Account Summary & Display Name */}
      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
              {activePhone || 'Not set'}
            </div>
          </div>
        </div>

        <div className="bg-white border border-slate-200/80 rounded-xl p-3 flex flex-col sm:flex-row sm:items-end gap-2.5">
          <div className="flex-1">
            <label className="block font-bold text-gray-700 mb-1">Full / Display Name</label>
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
                onShowToast('Profile display name updated!');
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
      </div>

      {/* Store Logo & Support Contact Details Card (Store Owners AND Admin / Super Admin Hub) */}
      {(myOwnedStore || isSuperOrAdmin) && (
        <div className="space-y-5">
          <form onSubmit={handleSaveBranding} className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4 text-xs">
            <div>
              <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
                <StoreIcon className="w-4 h-4 text-[#0a9f35]" />
                <span>
                  {myOwnedStore ? 'Store Logo & Public Support Details' : 'Main Hub Store Logo & Support Details'}
                </span>
              </h4>
              <p className="text-xs text-gray-500 mt-1">
                Upload your official logo and update visible support phone &amp; email shown to customers.
              </p>
            </div>

            <div className="p-3.5 rounded-xl border border-gray-200 bg-gray-50/70 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="font-bold text-gray-800">Store Logo</span>
                <span className="text-[10px] text-gray-500">PNG, JPG, WEBP, GIF • Max 2MB</span>
              </div>
              <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                {sanitizeSafeCatalogOrImageUrl(brandLogoUrl) ? (
                  <img
                    src={sanitizeSafeCatalogOrImageUrl(brandLogoUrl)}
                    alt={currentStoreName || 'Store Logo'}
                    className="w-16 h-16 rounded-2xl object-cover border border-gray-200 bg-white shadow-xs shrink-0"
                  />
                ) : (
                  <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-200 text-[#0a9f35] flex items-center justify-center shrink-0">
                    <StoreIcon className="w-7 h-7" />
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white hover:bg-emerald-50 border border-gray-300 text-gray-800 font-bold cursor-pointer transition-colors">
                    <Upload className="w-3.5 h-3.5 text-[#0a9f35]" />
                    <span>{uploadingLogo ? 'Uploading...' : brandLogoUrl ? 'Change Logo' : 'Add Store Logo'}</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      onChange={handleLogoFileChange}
                      className="hidden"
                    />
                  </label>
                  {brandLogoUrl && (
                    <button
                      type="button"
                      onClick={() => setBrandLogoUrl(null)}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 font-bold cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Remove Logo</span>
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-bold text-gray-700 mb-1">Store Support Email</label>
                <input
                  type="email"
                  value={brandSupportEmail}
                  onChange={(e) => setBrandSupportEmail(e.target.value)}
                  placeholder="support@store.co.ke"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                />
              </div>

              <div>
                <label className="block font-bold text-gray-700 mb-1">Support Phone Number</label>
                <input
                  type="tel"
                  value={brandSupportPhone}
                  onChange={(e) => setBrandSupportPhone(e.target.value)}
                  placeholder="e.g. 0712345678"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={savingBranding}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>{savingBranding ? 'Saving Details...' : 'Save Logo & Support Details'}</span>
              </button>
            </div>
          </form>

          {/* Self-Service 2-Step OTP Store Name Change */}
          <div className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4 text-xs">
            <div>
              <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
                <StoreIcon className="w-4 h-4 text-purple-600" />
                <span>{myOwnedStore ? 'Change Store Name (OTP Verified)' : 'Change Hub Store Name (OTP Verified)'}</span>
              </h4>
              <p className="text-xs text-gray-500 mt-1">
                Current Name: <strong className="text-gray-900">{currentStoreName}</strong>. Enter a new store name and confirm via a 6-digit OTP sent to your registered email.
              </p>
            </div>

            {storeNameError && (
              <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 font-semibold flex items-start gap-2">
                <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span>{storeNameError}</span>
              </div>
            )}

            {storeNameStep === 'input' ? (
              <form onSubmit={handleRequestStoreNameOtp} className="flex flex-col sm:flex-row sm:items-end gap-3">
                <div className="flex-1">
                  <label className="block font-bold text-gray-700 mb-1">
                    {myOwnedStore ? 'New Store Name *' : 'New Hub Store Title *'}
                  </label>
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={120}
                    value={newStoreNameInput}
                    onChange={(e) => {
                      setNewStoreNameInput(e.target.value);
                      if (storeNameError) setStoreNameError(null);
                    }}
                    placeholder="Enter new store name"
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-bold focus:outline-none focus:border-purple-600"
                  />
                </div>
                <button
                  type="submit"
                  disabled={sendingStoreNameOtp || newStoreNameInput.trim().toLowerCase() === currentStoreName.trim().toLowerCase()}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{sendingStoreNameOtp ? 'Sending OTP...' : 'Verify & Change Store Name'}</span>
                </button>
              </form>
            ) : (
              <form onSubmit={handleVerifyStoreNameOtp} className="space-y-4 bg-purple-50/70 border border-purple-200 rounded-xl p-4">
                <div className="space-y-1">
                  <div className="font-black text-purple-950 text-sm">
                    Confirm Store Name Update to "{pendingNewStoreName}"
                  </div>
                  <p className="text-xs text-purple-900">
                    Enter the 6-digit OTP code emailed to <strong className="font-mono">{storeNameOtpEmail || activeEmail}</strong> to apply the new store name across your storefront.
                  </p>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">6-Digit OTP Code *</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={storeNameOtpInput}
                    onChange={(e) => {
                      setStoreNameOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                      if (storeNameError) setStoreNameError(null);
                    }}
                    placeholder="123456"
                    className="w-full sm:w-56 px-4 py-3 rounded-xl border-2 border-purple-400 bg-white font-mono font-black text-lg tracking-[0.35em] text-center focus:outline-none focus:border-purple-600"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="submit"
                    disabled={verifyingStoreNameOtp || storeNameOtpInput.length !== 6}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-purple-700 hover:bg-purple-800 text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>{verifyingStoreNameOtp ? 'Verifying...' : 'Verify OTP & Save Store Name'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={sendingStoreNameOtp || verifyingStoreNameOtp}
                    onClick={() => handleRequestStoreNameOtp()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-purple-300 bg-white hover:bg-purple-50 text-purple-900 font-bold cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${sendingStoreNameOtp ? 'animate-spin' : ''}`} />
                    <span>Resend OTP</span>
                  </button>

                  <button
                    type="button"
                    disabled={verifyingStoreNameOtp}
                    onClick={() => {
                      setStoreNameStep('input');
                      setStoreNameOtpInput('');
                      setStoreNameError(null);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 font-bold cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Back</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Self-Service 2-Step OTP Login Email Change */}
      <div className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4 text-xs">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
              <Mail className="w-4 h-4 text-[#0a9f35]" />
              <span>Change Login Email (OTP Verification)</span>
            </h4>
            <p className="text-xs text-gray-500 mt-1">
              Enter and confirm your new login email. An OTP code is sent to the new email—once verified, your previous email is permanently deleted from this account, replaced system-wide, and a direct login link is emailed to the new address.
            </p>
          </div>
        </div>

        {emailChangedLoginLink && (
          <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 space-y-1">
            <div className="font-black flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-[#0a9f35]" />
              <span>Login email replaced! Previous email deleted and direct login link sent to {activeEmail}.</span>
            </div>
            <div className="text-[11px] font-mono break-all text-emerald-800">
              Login Link: {emailChangedLoginLink}
            </div>
          </div>
        )}

        {emailChangeError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 font-semibold flex items-start gap-2">
            <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{emailChangeError}</span>
          </div>
        )}

        {emailStep === 'input' ? (
          <form onSubmit={handleRequestEmailOtp} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-bold text-gray-700 mb-1">New Login Email *</label>
                <input
                  type="email"
                  required
                  value={newEmailInput}
                  onChange={(e) => {
                    setNewEmailInput(e.target.value);
                    if (emailChangeError) setEmailChangeError(null);
                  }}
                  placeholder="new-email@domain.com"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                />
              </div>

              <div>
                <label className="block font-bold text-gray-700 mb-1">Confirm New Login Email *</label>
                <input
                  type="email"
                  required
                  value={confirmEmailInput}
                  onChange={(e) => {
                    setConfirmEmailInput(e.target.value);
                    if (emailChangeError) setEmailChangeError(null);
                  }}
                  placeholder="Re-enter new-email@domain.com"
                  className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="text-[11px] text-emerald-800 flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[#0a9f35] shrink-0" />
                <span>Previous email is deleted and a login link is dispatched to the new email.</span>
              </div>
              <button
                type="submit"
                disabled={sendingEmailOtp}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>{sendingEmailOtp ? 'Sending OTP...' : 'Save & Verify Email'}</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleVerifyEmailOtp} className="space-y-4 bg-emerald-50/70 border border-emerald-200 rounded-xl p-4">
            <div className="space-y-1">
              <div className="font-black text-emerald-950 text-sm">
                Enter Verification OTP Sent to Your New Email
              </div>
              <p className="text-xs text-emerald-800">
                Check <strong className="font-mono">{pendingNewEmail}</strong> for a 6-digit verification code. Entering this code replaces <strong>{activeEmail}</strong> system-wide.
              </p>
            </div>

            <div>
              <label className="block font-bold text-gray-700 mb-1">6-Digit OTP Code *</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                required
                value={emailOtpInput}
                onChange={(e) => {
                  setEmailOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                  if (emailChangeError) setEmailChangeError(null);
                }}
                placeholder="123456"
                className="w-full sm:w-56 px-4 py-3 rounded-xl border-2 border-emerald-400 bg-white font-mono font-black text-lg tracking-[0.35em] text-center focus:outline-none focus:border-[#0a9f35]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={verifyingEmailOtp || emailOtpInput.length !== 6}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>{verifyingEmailOtp ? 'Verifying & Updating...' : 'Verify OTP & Save New Email'}</span>
              </button>

              <button
                type="button"
                disabled={sendingEmailOtp || verifyingEmailOtp}
                onClick={() => handleRequestEmailOtp()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-emerald-300 bg-white hover:bg-emerald-50 text-emerald-900 font-bold cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${sendingEmailOtp ? 'animate-spin' : ''}`} />
                <span>Resend OTP</span>
              </button>

              <button
                type="button"
                disabled={verifyingEmailOtp}
                onClick={() => {
                  setEmailStep('input');
                  setEmailOtpInput('');
                  setEmailChangeError(null);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 font-bold cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Change Entered Email</span>
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Self-Service 2-Step OTP Phone Number Change */}
      <div className="bg-white border border-gray-200 rounded-2xl p-5 space-y-4 text-xs">
        <div>
          <h4 className="text-sm font-black text-gray-900 flex items-center gap-2">
            <Phone className="w-4 h-4 text-[#0a9f35]" />
            <span>Change Phone Number (Email OTP Confirmation)</span>
          </h4>
          <p className="text-xs text-gray-500 mt-1">
            When you change your phone number, a 6-digit confirmation OTP is sent to your registered email (<span className="font-mono font-bold text-gray-700">{activeEmail}</span>).
          </p>
        </div>

        {phoneChangeError && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 font-semibold flex items-start gap-2">
            <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{phoneChangeError}</span>
          </div>
        )}

        {phoneStep === 'input' ? (
          <form onSubmit={handleRequestPhoneOtp} className="flex flex-col sm:flex-row sm:items-end gap-3">
            <div className="flex-1">
              <label className="block font-bold text-gray-700 mb-1">New Phone Number *</label>
              <input
                type="tel"
                required
                value={newPhoneInput}
                onChange={(e) => {
                  setNewPhoneInput(e.target.value);
                  if (phoneChangeError) setPhoneChangeError(null);
                }}
                placeholder="e.g. 0712345678"
                className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
              />
            </div>
            <button
              type="submit"
              disabled={sendingPhoneOtp}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-black text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50 whitespace-nowrap"
            >
              <UserCog className="w-3.5 h-3.5" />
              <span>{sendingPhoneOtp ? 'Sending OTP...' : 'Save & Confirm via Email OTP'}</span>
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyPhoneOtp} className="space-y-4 bg-sky-50/70 border border-sky-200 rounded-xl p-4">
            <div className="space-y-1">
              <div className="font-black text-sky-950 text-sm">
                Confirm New Phone Number ({pendingNewPhone})
              </div>
              <p className="text-xs text-sky-900">
                Enter the 6-digit OTP code sent to <strong className="font-mono">{activeEmail}</strong> to save this phone number.
              </p>
            </div>

            <div>
              <label className="block font-bold text-gray-700 mb-1">6-Digit OTP Code *</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                required
                value={phoneOtpInput}
                onChange={(e) => {
                  setPhoneOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6));
                  if (phoneChangeError) setPhoneChangeError(null);
                }}
                placeholder="123456"
                className="w-full sm:w-56 px-4 py-3 rounded-xl border-2 border-sky-400 bg-white font-mono font-black text-lg tracking-[0.35em] text-center focus:outline-none focus:border-sky-600"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={verifyingPhoneOtp || phoneOtpInput.length !== 6}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>{verifyingPhoneOtp ? 'Verifying...' : 'Verify OTP & Save Phone'}</span>
              </button>

              <button
                type="button"
                disabled={sendingPhoneOtp || verifyingPhoneOtp}
                onClick={() => handleRequestPhoneOtp()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-sky-300 bg-white hover:bg-sky-50 text-sky-900 font-bold cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${sendingPhoneOtp ? 'animate-spin' : ''}`} />
                <span>Resend OTP</span>
              </button>

              <button
                type="button"
                disabled={verifyingPhoneOtp}
                onClick={() => {
                  setPhoneStep('input');
                  setPhoneOtpInput('');
                  setPhoneChangeError(null);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-gray-300 bg-white hover:bg-gray-50 text-gray-700 font-bold cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back</span>
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Password Security Card */}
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
            <label className="block font-bold text-gray-700 mb-1">Current Password *</label>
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
            <label className="block font-bold text-gray-700 mb-1">New Strong Password *</label>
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
            <label className="block font-bold text-gray-700 mb-1">Confirm New Password *</label>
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

        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2 text-[11px]">
          <div className="flex items-center justify-between">
            <span className="font-bold text-slate-700 flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-[#0a9f35]" />
              <span>Password Strength</span>
            </span>
            {brokenStrength.label && (
              <span className="font-extrabold" style={{ color: brokenStrength.textColor }}>
                {brokenStrength.label}
              </span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1.5 h-2">
            {brokenStrength.segments.map((segColor, idx) => (
              <div
                key={idx}
                className="rounded-full transition-colors duration-200"
                style={{ backgroundColor: segColor }}
              />
            ))}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 pt-0.5">
            {pwdChecks.checks.map((c) => (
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

        <button
          type="submit"
          disabled={updatingPassword}
          className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
        >
          <Lock className="w-3.5 h-3.5" />
          <span>{updatingPassword ? 'Updating Password...' : 'Update Password'}</span>
        </button>
      </form>
    </div>
  );
};
