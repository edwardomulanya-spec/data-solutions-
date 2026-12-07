import React, { useEffect, useState } from 'react';
import {
  KeyRound,
  ShieldCheck,
  Eye,
  EyeOff,
  CheckCircle2,
  AlertTriangle,
  Power,
  Trash2,
  RefreshCw,
  CreditCard,
  Smartphone,
  Layers,
  Lock,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { StoreCredentialMode, StoreMpesaCredentialsSummary } from '../types';
import {
  apiGetStoreCredentials,
  apiSaveStoreCredentials,
  apiDeleteStoreCredentials,
  apiTestStoreCredentials,
} from '../lib/backendApi';

interface StoreCredentialsSettingsPageProps {
  onShowToast: (msg: string) => void;
}

export const StoreCredentialsSettingsPage: React.FC<StoreCredentialsSettingsPageProps> = ({
  onShowToast,
}) => {
  const { user, userProfile } = useAuth();
  const { stores } = useData();

  const myEmail = (userProfile?.email || user?.email || '').trim().toLowerCase();
  const myOwnedStore = user
    ? stores.find(
        (s) =>
          s.id !== 'main' &&
          (s.ownerUid === user.uid ||
            (myEmail && s.ownerEmail?.toLowerCase() === myEmail))
      ) || null
    : null;

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [testingMode, setTestingMode] = useState<'paybill' | 'till' | null>(null);
  const [summary, setSummary] = useState<StoreMpesaCredentialsSummary | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  // Editable form state (OFF by default unless server summary reports enabled === true)
  const [enabled, setEnabled] = useState<boolean>(false);
  const [credentialMode, setCredentialMode] = useState<StoreCredentialMode>('paybill');
  const [environment, setEnvironment] = useState<'production' | 'sandbox'>('production');

  // Paybill inputs
  const [pbConsumerKey, setPbConsumerKey] = useState('');
  const [pbConsumerSecret, setPbConsumerSecret] = useState('');
  const [pbPasskey, setPbPasskey] = useState('');
  const [pbShortCode, setPbShortCode] = useState('');

  // Till inputs
  const [tlConsumerKey, setTlConsumerKey] = useState('');
  const [tlConsumerSecret, setTlConsumerSecret] = useState('');
  const [tlPasskey, setTlPasskey] = useState('');
  const [tlStoreNumber, setTlStoreNumber] = useState('');
  const [tlTillNumber, setTlTillNumber] = useState('');

  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const toggleReveal = (field: string) =>
    setRevealed((prev) => ({ ...prev, [field]: !prev[field] }));

  const applySummary = (cred: StoreMpesaCredentialsSummary) => {
    setSummary(cred);
    setEnabled(Boolean(cred.enabled));
    setCredentialMode(cred.credentialMode || 'paybill');
    setEnvironment(cred.environment === 'sandbox' ? 'sandbox' : 'production');
    setPbShortCode(cred.paybill?.shortCode || '');
    setTlStoreNumber(cred.till?.storeNumber || '');
    setTlTillNumber(cred.till?.tillNumber || '');
    // Clear volatile raw inputs after save/reload while keeping saved previews visible
    setPbConsumerKey('');
    setPbConsumerSecret('');
    setPbPasskey('');
    setTlConsumerKey('');
    setTlConsumerSecret('');
    setTlPasskey('');
  };

  const loadCredentials = async () => {
    if (!myOwnedStore?.id) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiGetStoreCredentials(myOwnedStore.id);
      if (res?.credentials) {
        applySummary(res.credentials);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load store payment credentials.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadCredentials();
  }, [myOwnedStore?.id]);

  if (!myOwnedStore) {
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5 text-xs space-y-2">
        <div className="flex items-center gap-2 font-black text-amber-950 text-sm">
          <Lock className="w-4 h-4 text-amber-700" />
          <span>Store Owners Only</span>
        </div>
        <p className="text-amber-900 leading-relaxed">
          The payment API Credentials page is only available and functional for Store Owners. Regular accounts checkout using the main system payment gateway automatically.
        </p>
      </div>
    );
  }

  const paybillInputsSatisfied =
    (pbConsumerKey.trim().length >= 8 || Boolean(summary?.paybill?.hasConsumerKey)) &&
    (pbConsumerSecret.trim().length >= 8 || Boolean(summary?.paybill?.hasConsumerSecret)) &&
    (pbPasskey.trim().length >= 10 || Boolean(summary?.paybill?.hasPasskey)) &&
    /^\d{4,12}$/.test(pbShortCode.trim());

  const tillInputsSatisfied =
    (tlConsumerKey.trim().length >= 8 || Boolean(summary?.till?.hasConsumerKey)) &&
    (tlConsumerSecret.trim().length >= 8 || Boolean(summary?.till?.hasConsumerSecret)) &&
    (tlPasskey.trim().length >= 10 || Boolean(summary?.till?.hasPasskey)) &&
    /^\d{4,12}$/.test(tlStoreNumber.trim());

  const selectedModeReady =
    (credentialMode === 'paybill' && paybillInputsSatisfied) ||
    (credentialMode === 'till' && tillInputsSatisfied) ||
    (credentialMode === 'both' && paybillInputsSatisfied && tillInputsSatisfied);

  const handleToggleEnabled = async () => {
    const nextEnabled = !enabled;
    setErrorMsg(null);
    setStatusMsg(null);

    if (nextEnabled && !selectedModeReady) {
      setEnabled(true);
      setStatusMsg(
        `Enter your ${
          credentialMode === 'both' ? 'Paybill and Till' : credentialMode.toUpperCase()
        } API keys below and click Save Credentials to activate.`
      );
      return;
    }

    // If turning OFF or turning ON when keys are already complete/saved, persist right away
    setSaving(true);
    try {
      const res = await apiSaveStoreCredentials({
        storeId: myOwnedStore.id,
        enabled: nextEnabled,
        credentialMode,
        environment,
        paybill: {
          ...(pbConsumerKey.trim() ? { consumerKey: pbConsumerKey.trim() } : {}),
          ...(pbConsumerSecret.trim() ? { consumerSecret: pbConsumerSecret.trim() } : {}),
          ...(pbPasskey.trim() ? { passkey: pbPasskey.trim() } : {}),
          shortCode: pbShortCode.trim(),
        },
        till: {
          ...(tlConsumerKey.trim() ? { consumerKey: tlConsumerKey.trim() } : {}),
          ...(tlConsumerSecret.trim() ? { consumerSecret: tlConsumerSecret.trim() } : {}),
          ...(tlPasskey.trim() ? { passkey: tlPasskey.trim() } : {}),
          storeNumber: tlStoreNumber.trim(),
          tillNumber: tlTillNumber.trim(),
        },
      });
      applySummary(res.credentials);
      setStatusMsg(res.message);
      onShowToast(res.message);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to update credential status.');
      onShowToast(err?.message || 'Unable to update credential status.');
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);

    // If store owner has no keys entered/saved when saving, ensure it stays OFF and uses system keys
    const effectiveEnableAttempt = enabled && selectedModeReady;
    if (enabled && !selectedModeReady) {
      setErrorMsg(
        `All required ${
          credentialMode === 'both' ? 'Paybill and Till' : credentialMode.toUpperCase()
        } API fields must be filled before custom credentials can be turned ON. Add your keys or switch OFF to use main system keys.`
      );
      return;
    }

    setSaving(true);
    try {
      const res = await apiSaveStoreCredentials({
        storeId: myOwnedStore.id,
        enabled: effectiveEnableAttempt,
        credentialMode,
        environment,
        paybill: {
          ...(pbConsumerKey.trim() ? { consumerKey: pbConsumerKey.trim() } : {}),
          ...(pbConsumerSecret.trim() ? { consumerSecret: pbConsumerSecret.trim() } : {}),
          ...(pbPasskey.trim() ? { passkey: pbPasskey.trim() } : {}),
          shortCode: pbShortCode.trim(),
        },
        till: {
          ...(tlConsumerKey.trim() ? { consumerKey: tlConsumerKey.trim() } : {}),
          ...(tlConsumerSecret.trim() ? { consumerSecret: tlConsumerSecret.trim() } : {}),
          ...(tlPasskey.trim() ? { passkey: tlPasskey.trim() } : {}),
          storeNumber: tlStoreNumber.trim(),
          tillNumber: tlTillNumber.trim(),
        },
      });
      applySummary(res.credentials);
      setStatusMsg(res.message);
      onShowToast(res.message);
    } catch (err: any) {
      const msg = err?.message || 'Failed to save store credentials.';
      setErrorMsg(msg);
      onShowToast(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleClearKeys = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setClearing(true);
    try {
      const res = await apiDeleteStoreCredentials(myOwnedStore.id);
      applySummary(res.credentials);
      setStatusMsg(res.message);
      onShowToast(res.message);
    } catch (err: any) {
      const msg = err?.message || 'Unable to clear store credentials.';
      setErrorMsg(msg);
      onShowToast(msg);
    } finally {
      setClearing(false);
    }
  };

  const handleTest = async (mode: 'paybill' | 'till') => {
    setErrorMsg(null);
    setStatusMsg(null);
    setTestingMode(mode);
    try {
      const res = await apiTestStoreCredentials({
        storeId: myOwnedStore.id,
        mode,
        environment,
        ...(mode === 'paybill'
          ? {
              paybill: {
                ...(pbConsumerKey.trim() ? { consumerKey: pbConsumerKey.trim() } : {}),
                ...(pbConsumerSecret.trim() ? { consumerSecret: pbConsumerSecret.trim() } : {}),
              },
            }
          : {
              till: {
                ...(tlConsumerKey.trim() ? { consumerKey: tlConsumerKey.trim() } : {}),
                ...(tlConsumerSecret.trim() ? { consumerSecret: tlConsumerSecret.trim() } : {}),
              },
            }),
      });
      if (res.success) {
        setStatusMsg(res.message);
        onShowToast(res.message);
      } else {
        setErrorMsg(res.message);
        onShowToast(res.message);
      }
    } catch (err: any) {
      const msg = err?.message || 'Safaricom test connection failed.';
      setErrorMsg(msg);
      onShowToast(msg);
    } finally {
      setTestingMode(null);
    }
  };

  const showPaybillSection = credentialMode === 'paybill' || credentialMode === 'both';
  const showTillSection = credentialMode === 'till' || credentialMode === 'both';

  return (
    <div className="space-y-5 text-xs">
      {/* Header + Master Toggle */}
      <div
        className={`rounded-2xl border p-4 sm:p-5 transition-colors ${
          summary?.enabled
            ? 'bg-emerald-50/80 border-emerald-300'
            : 'bg-slate-50 border-slate-200'
        }`}
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <KeyRound
                className={`w-4 h-4 ${
                  summary?.enabled ? 'text-[#0a9f35]' : 'text-slate-700'
                }`}
              />
              <h4 className="text-sm font-black text-gray-900">
                Store M-Pesa STK Credentials ({myOwnedStore.name})
              </h4>
            </div>
            <p className="text-[11px] text-gray-600 leading-relaxed max-w-xl">
              {summary?.enabled ? (
                <>
                  <strong className="text-emerald-800">ACTIVE (Custom Store Keys):</strong> STK Push requests for your store use your configured Safaricom Daraja{' '}
                  <strong className="uppercase">{summary.credentialMode}</strong> credentials.
                </>
              ) : (
                <>
                  <strong className="text-slate-900">OFF (Default — Main System Keys):</strong> Your store has custom credentials turned off and fetches all STK Push payments using the main system API keys.
                </>
              )}
            </p>
          </div>

          <button
            type="button"
            disabled={loading || saving}
            onClick={handleToggleEnabled}
            className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl font-extrabold text-xs cursor-pointer transition-all shrink-0 shadow-xs ${
              enabled
                ? 'bg-[#0a9f35] hover:bg-[#087e2a] text-white'
                : 'bg-white hover:bg-gray-100 text-gray-800 border border-gray-300'
            }`}
          >
            <Power className="w-4 h-4" />
            <span>{enabled ? 'Custom Keys: ON' : 'Custom Keys: OFF'}</span>
          </button>
        </div>

        {/* Active Routing Behavior Pills */}
        <div className="mt-3 pt-3 border-t border-black/10 grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
          <div className="bg-white/90 rounded-xl px-3 py-2 border border-gray-200 flex items-center justify-between">
            <span className="text-gray-600 font-semibold">Buy for Self (Customer Own No.):</span>
            <span className="font-extrabold text-emerald-700 uppercase">
              {summary?.enabled
                ? summary.credentialMode === 'paybill'
                  ? `Store Paybill (${summary.paybill?.shortCode || 'Paybill'})`
                  : `Store Till (${summary.till?.storeNumber || 'Till'})`
                : 'System Till (Default)'}
            </span>
          </div>
          <div className="bg-white/90 rounded-xl px-3 py-2 border border-gray-200 flex items-center justify-between">
            <span className="text-gray-600 font-semibold">Buy for Another Number:</span>
            <span
              className={`font-extrabold uppercase ${
                summary?.enabled && summary.credentialMode === 'till'
                  ? 'text-red-600'
                  : 'text-sky-700'
              }`}
            >
              {summary?.enabled
                ? summary.credentialMode === 'till'
                  ? 'Disabled (Till Only)'
                  : `Store Paybill (${summary.paybill?.shortCode || 'Paybill'})`
                : 'System Paybill (Default)'}
            </span>
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-800 font-semibold flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {statusMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 font-semibold flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
          <span>{statusMsg}</span>
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-gray-500 bg-white border border-gray-200 rounded-2xl">
          Loading store credentials settings...
        </div>
      ) : (
        <form onSubmit={handleSave} className="space-y-5">
          {/* Step 1: Select Credential Type */}
          <div className="bg-white border border-gray-200 rounded-2xl p-4 sm:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h5 className="text-xs font-black uppercase tracking-wider text-gray-800">
                  1. Select Credential Setup
                </h5>
                <p className="text-[11px] text-gray-500 mt-0.5">
                  Choose whether you have Paybill credentials, Till credentials, or both.
                </p>
              </div>
              <select
                value={environment}
                onChange={(e) =>
                  setEnvironment(e.target.value === 'sandbox' ? 'sandbox' : 'production')
                }
                aria-label="Daraja Environment"
                className="px-3 py-1.5 rounded-xl border border-gray-300 bg-white text-xs font-bold text-gray-800 focus:outline-none focus:border-[#0a9f35]"
              >
                <option value="production">Production (Live M-Pesa)</option>
                <option value="sandbox">Sandbox (Testing)</option>
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button
                type="button"
                onClick={() => setCredentialMode('paybill')}
                className={`text-left p-3.5 rounded-2xl border-2 transition-all cursor-pointer ${
                  credentialMode === 'paybill'
                    ? 'border-[#0a9f35] bg-emerald-50/70'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center gap-2 font-black text-gray-900">
                  <CreditCard className="w-4 h-4 text-sky-600" />
                  <span>Paybill Only</span>
                </div>
                <p className="text-[11px] text-gray-600 mt-1 leading-snug">
                  Uses Paybill for <strong>both</strong> Buy for Self and Buy for Another Number.
                </p>
              </button>

              <button
                type="button"
                onClick={() => setCredentialMode('till')}
                className={`text-left p-3.5 rounded-2xl border-2 transition-all cursor-pointer ${
                  credentialMode === 'till'
                    ? 'border-[#0a9f35] bg-emerald-50/70'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center gap-2 font-black text-gray-900">
                  <Smartphone className="w-4 h-4 text-emerald-600" />
                  <span>Till Only</span>
                </div>
                <p className="text-[11px] text-gray-600 mt-1 leading-snug">
                  Customers can <strong>only</strong> Buy for Their Own Number (Buy for Self).
                </p>
              </button>

              <button
                type="button"
                onClick={() => setCredentialMode('both')}
                className={`text-left p-3.5 rounded-2xl border-2 transition-all cursor-pointer ${
                  credentialMode === 'both'
                    ? 'border-[#0a9f35] bg-emerald-50/70'
                    : 'border-gray-200 bg-white hover:border-gray-300'
                }`}
              >
                <div className="flex items-center gap-2 font-black text-gray-900">
                  <Layers className="w-4 h-4 text-indigo-600" />
                  <span>Both Paybill &amp; Till</span>
                </div>
                <p className="text-[11px] text-gray-600 mt-1 leading-snug">
                  Uses <strong>Till</strong> for Buy for Self and <strong>Paybill</strong> for Another Number.
                </p>
              </button>
            </div>
          </div>

          {/* Step 2A: Paybill Fields */}
          {showPaybillSection && (
            <div className="bg-white border border-sky-200 rounded-2xl p-4 sm:p-5 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h5 className="text-sm font-black text-sky-950 flex items-center gap-2">
                    <CreditCard className="w-4 h-4 text-sky-600" />
                    <span>Paybill Daraja API Credentials</span>
                  </h5>
                  <p className="text-[11px] text-gray-500">
                    Required fields: <code>consumer_key</code>, <code>consumer_secret_key</code>,{' '}
                    <code>pass_key</code>, and <code>short_code</code>.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={testingMode !== null}
                  onClick={() => handleTest('paybill')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 font-bold text-[11px] cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${testingMode === 'paybill' ? 'animate-spin' : ''}`} />
                  <span>{testingMode === 'paybill' ? 'Testing...' : 'Test Paybill Keys'}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    short_code (Paybill Business Number) *
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={pbShortCode}
                    onChange={(e) => setPbShortCode(e.target.value)}
                    placeholder="e.g. 1446558"
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    consumer_key *
                  </label>
                  <div className="relative">
                    <input
                      type={revealed.pb_key ? 'text' : 'password'}
                      value={pbConsumerKey}
                      onChange={(e) => setPbConsumerKey(e.target.value)}
                      placeholder={
                        summary?.paybill?.consumerKeyPreview
                          ? `Saved (${summary.paybill.consumerKeyPreview}) — leave blank to keep`
                          : 'Enter Paybill Consumer Key'
                      }
                      className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleReveal('pb_key')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                      aria-label="Toggle visibility"
                    >
                      {revealed.pb_key ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    consumer_secret_key *
                  </label>
                  <div className="relative">
                    <input
                      type={revealed.pb_secret ? 'text' : 'password'}
                      value={pbConsumerSecret}
                      onChange={(e) => setPbConsumerSecret(e.target.value)}
                      placeholder={
                        summary?.paybill?.consumerSecretPreview
                          ? `Saved (${summary.paybill.consumerSecretPreview}) — leave blank to keep`
                          : 'Enter Paybill Consumer Secret Key'
                      }
                      className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleReveal('pb_secret')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                      aria-label="Toggle visibility"
                    >
                      {revealed.pb_secret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    pass_key (Lipa Na M-Pesa Online Passkey) *
                  </label>
                  <div className="relative">
                    <input
                      type={revealed.pb_pass ? 'text' : 'password'}
                      value={pbPasskey}
                      onChange={(e) => setPbPasskey(e.target.value)}
                      placeholder={
                        summary?.paybill?.passkeyPreview
                          ? `Saved (${summary.paybill.passkeyPreview}) — leave blank to keep`
                          : 'Enter Paybill Pass Key'
                      }
                      className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleReveal('pb_pass')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                      aria-label="Toggle visibility"
                    >
                      {revealed.pb_pass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Step 2B: Till Fields */}
          {showTillSection && (
            <div className="bg-white border border-emerald-200 rounded-2xl p-4 sm:p-5 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h5 className="text-sm font-black text-emerald-950 flex items-center gap-2">
                    <Smartphone className="w-4 h-4 text-emerald-600" />
                    <span>Till Number Daraja API Credentials</span>
                  </h5>
                  <p className="text-[11px] text-gray-500">
                    Required fields: <code>consumer_key</code>, <code>consumer_secret_key</code>,{' '}
                    <code>pass_key</code>, and <code>store_number</code>.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={testingMode !== null}
                  onClick={() => handleTest('till')}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 font-bold text-[11px] cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${testingMode === 'till' ? 'animate-spin' : ''}`} />
                  <span>{testingMode === 'till' ? 'Testing...' : 'Test Till Keys'}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    store_number (Till Store / HO Number) *
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={tlStoreNumber}
                    onChange={(e) => setTlStoreNumber(e.target.value)}
                    placeholder="e.g. 4979027"
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    Till Number (optional, if different from Store Number)
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={tlTillNumber}
                    onChange={(e) => setTlTillNumber(e.target.value)}
                    placeholder="Optional — defaults to store_number"
                    className="w-full px-3 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                  />
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    consumer_key *
                  </label>
                  <div className="relative">
                    <input
                      type={revealed.tl_key ? 'text' : 'password'}
                      value={tlConsumerKey}
                      onChange={(e) => setTlConsumerKey(e.target.value)}
                      placeholder={
                        summary?.till?.consumerKeyPreview
                          ? `Saved (${summary.till.consumerKeyPreview}) — leave blank to keep`
                          : 'Enter Till Consumer Key'
                      }
                      className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleReveal('tl_key')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                      aria-label="Toggle visibility"
                    >
                      {revealed.tl_key ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-gray-700 mb-1">
                    consumer_secret_key *
                  </label>
                  <div className="relative">
                    <input
                      type={revealed.tl_secret ? 'text' : 'password'}
                      value={tlConsumerSecret}
                      onChange={(e) => setTlConsumerSecret(e.target.value)}
                      placeholder={
                        summary?.till?.consumerSecretPreview
                          ? `Saved (${summary.till.consumerSecretPreview}) — leave blank to keep`
                          : 'Enter Till Consumer Secret Key'
                      }
                      className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleReveal('tl_secret')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                      aria-label="Toggle visibility"
                    >
                      {revealed.tl_secret ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div className="sm:col-span-2">
                  <label className="block font-bold text-gray-700 mb-1">
                    pass_key (Till Online Passkey) *
                  </label>
                  <div className="relative">
                    <input
                      type={revealed.tl_pass ? 'text' : 'password'}
                      value={tlPasskey}
                      onChange={(e) => setTlPasskey(e.target.value)}
                      placeholder={
                        summary?.till?.passkeyPreview
                          ? `Saved (${summary.till.passkeyPreview}) — leave blank to keep`
                          : 'Enter Till Pass Key'
                      }
                      className="w-full pl-3 pr-9 py-2.5 rounded-xl border border-gray-300 font-mono focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={() => toggleReveal('tl_pass')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 cursor-pointer"
                      aria-label="Toggle visibility"
                    >
                      {revealed.tl_pass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Save & Activation Controls */}
          <div className="bg-white border border-gray-200 rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="w-4 h-4 accent-[#0a9f35]"
              />
              <span className="font-bold text-gray-800">
                Turn ON custom store credentials (uncheck to keep OFF and use main system keys)
              </span>
            </label>

            <div className="flex flex-wrap items-center gap-2 justify-end">
              {(summary?.paybillConfigured || summary?.tillConfigured || summary?.enabled) && (
                <button
                  type="button"
                  onClick={handleClearKeys}
                  disabled={clearing || saving}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 font-extrabold cursor-pointer disabled:opacity-50"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{clearing ? 'Clearing...' : 'Clear Keys & Turn OFF'}</span>
                </button>
              )}

              <button
                type="submit"
                disabled={saving || clearing}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-extrabold shadow-xs cursor-pointer disabled:opacity-50"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>
                  {saving
                    ? 'Saving...'
                    : enabled
                    ? 'Save & Activate Credentials'
                    : 'Save (Keep OFF / Use System Keys)'}
                </span>
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
};
