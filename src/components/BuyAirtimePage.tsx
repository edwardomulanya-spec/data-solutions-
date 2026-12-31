import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Smartphone,
  Radio,
  CheckCircle2,
  AlertTriangle,
  Copy,
  RefreshCw,
  Send,
  ShieldCheck,
  Loader2,
  PhoneCall,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import {
  apiCreateManualPayment,
  apiGetInstalipaDefaults,
  apiGetOrder,
  apiGetPublicMpesaConfig,
  getBackendAuthHeaders,
  resolveApiUrl,
} from '../lib/backendApi';
import { maskPhoneNumber, maskPhoneNumbersInText } from '../lib/maskUtils';
import { cleanKenyanPhone, isValidKenyanPhone, isSafaricomPhone } from '../lib/phoneUtils';
import {
  apiReconcilePayment,
  resolvePendingStkCheckout,
  trackPendingStkCheckout,
} from '../lib/pendingReconciliation';
import { InstalipaDefaults, OrderStatus, StoreMpesaCapabilities } from '../types';

export interface AirtimeCarrierOption {
  id: 'safaricom' | 'airtel' | 'telkom' | 'equitel' | 'jtl';
  name: string;
  monogram: string;
  tagline: string;
  prefixes: string;
  accentBg: string;
  accentText: string;
  accentBorder: string;
  badgeBg: string;
}

export const AIRTIME_CARRIERS: AirtimeCarrierOption[] = [
  {
    id: 'safaricom',
    name: 'Safaricom',
    monogram: 'S',
    tagline: 'Instant M-Pesa & GSM top-up',
    prefixes: '070x · 071x · 072x · 079x · 011x',
    accentBg: 'bg-emerald-600',
    accentText: 'text-emerald-700',
    accentBorder: 'border-emerald-200 hover:border-emerald-500',
    badgeBg: 'bg-emerald-50',
  },
  {
    id: 'airtel',
    name: 'Airtel',
    monogram: 'A',
    tagline: 'Fast prepaid & postpaid credit',
    prefixes: '073x · 075x · 078x · 010x',
    accentBg: 'bg-red-600',
    accentText: 'text-red-700',
    accentBorder: 'border-red-200 hover:border-red-500',
    badgeBg: 'bg-red-50',
  },
  {
    id: 'telkom',
    name: 'Telkom',
    monogram: 'T',
    tagline: 'Voice & data line airtime',
    prefixes: '077x',
    accentBg: 'bg-sky-600',
    accentText: 'text-sky-700',
    accentBorder: 'border-sky-200 hover:border-sky-500',
    badgeBg: 'bg-sky-50',
  },
  {
    id: 'equitel',
    name: 'Equitel',
    monogram: 'E',
    tagline: 'Equity MVNO instant airtime',
    prefixes: '0763 · 0764 · 0765 · 0766',
    accentBg: 'bg-amber-700',
    accentText: 'text-amber-800',
    accentBorder: 'border-amber-200 hover:border-amber-500',
    badgeBg: 'bg-amber-50',
  },
  {
    id: 'jtl',
    name: 'Faiba (JTL)',
    monogram: 'F',
    tagline: 'Jamii Telecom 4G airtime',
    prefixes: '0747 (Faiba 4G)',
    accentBg: 'bg-indigo-600',
    accentText: 'text-indigo-700',
    accentBorder: 'border-indigo-200 hover:border-indigo-500',
    badgeBg: 'bg-indigo-50',
  },
];

const TOTAL_WAIT_SECONDS = 180;

type AirtimePageStage =
  | 'carriers'
  | 'form'
  | 'manual_pending'
  | 'stk_waiting'
  | 'completed'
  | 'cancelled'
  | 'insufficient_funds'
  | 'timeout';

interface BuyAirtimePageProps {
  onBack: () => void;
  onShowToast: (msg: string) => void;
}

function getCarrierFromUrl(): AirtimeCarrierOption | null {
  if (typeof window === 'undefined') return null;
  const carrierParam = new URLSearchParams(window.location.search).get('carrier');
  if (!carrierParam) return null;
  return AIRTIME_CARRIERS.find((c) => c.id === carrierParam.toLowerCase().trim()) || null;
}

export const BuyAirtimePage: React.FC<BuyAirtimePageProps> = ({ onBack, onShowToast }) => {
  const { user } = useAuth();
  const { createOrder, updateOrderStatus, promoteOrderId, currentStore } = useData();

  const [selectedCarrier, setSelectedCarrier] = useState<AirtimeCarrierOption | null>(() =>
    getCarrierFromUrl()
  );
  const [stage, setStage] = useState<AirtimePageStage>(() =>
    getCarrierFromUrl() ? 'form' : 'carriers'
  );
  const stageRef = React.useRef<AirtimePageStage>(stage);
  stageRef.current = stage;

  const [sameNumberMode, setSameNumberMode] = useState<boolean>(false);
  const [amount, setAmount] = useState<string>('');
  const [recipientPhone, setRecipientPhone] = useState<string>('');
  const [payerPhone, setPayerPhone] = useState<string>('');
  const [singlePhone, setSinglePhone] = useState<string>('');

  const [paybillNumber, setPaybillNumber] = useState<string>('1446558');
  const [tillNumber, setTillNumber] = useState<string>('4979027');
  const [storeCapabilities, setStoreCapabilities] = useState<StoreMpesaCapabilities | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isCheckingNow, setIsCheckingNow] = useState<boolean>(false);
  const [countdown, setCountdown] = useState<number>(TOTAL_WAIT_SECONDS);
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );

  const [orderId, setOrderId] = useState<string | null>(null);
  const [checkoutRequestId, setCheckoutRequestId] = useState<string>('');
  const [liveGateway, setLiveGateway] = useState<boolean>(false);
  const [mpesaRef, setMpesaRef] = useState<string>('');
  const [failureDetail, setFailureDetail] = useState<string>('');
  const [activePayerDisplay, setActivePayerDisplay] = useState<string>('');
  const [activeRecipientDisplay, setActiveRecipientDisplay] = useState<string>('');
  const [activePaidAmount, setActivePaidAmount] = useState<number>(0);

  // Instalipa / Instapay disbursement tracking + hardcoded defaults
  const [instalipaDefaults, setInstalipaDefaults] = useState<Pick<
    InstalipaDefaults,
    'minAmountKes' | 'maxAmountKes' | 'paybillAccountReference'
  >>({
    minAmountKes: 5,
    maxAmountKes: 50000,
    paybillAccountReference: 'Airtime',
  });
  const [airtimeStatus, setAirtimeStatus] = useState<string>('pending');
  const [airtimeDispatchRef, setAirtimeDispatchRef] = useState<string | null>(null);
  const [airtimeDispatchMessage, setAirtimeDispatchMessage] = useState<string>('');
  const [airtimeDispatchedAmount, setAirtimeDispatchedAmount] = useState<number | null>(null);
  const [activeAccountRefDisplay, setActiveAccountRefDisplay] = useState<string>('Airtime');
  const [manualMpesaCode, setManualMpesaCode] = useState<string>('');
  const [manualPaymentInfo, setManualPaymentInfo] = useState<{
    paymentId: string;
    paymentMethod: string;
    paybillNumber: string | null;
    tillNumber: string | null;
    accountReference: string | null;
    exactAmount: number;
    instructions: string[];
  } | null>(null);

  const isCustomTillOnly = Boolean(
    storeCapabilities?.customCredentialsEnabled && storeCapabilities.credentialMode === 'till'
  );
  const isSafaricomCarrier = selectedCarrier?.id === 'safaricom';
  const effectiveSameNumberMode = isSafaricomCarrier && (sameNumberMode || isCustomTillOnly);
  const resolvedAirtimePaymentMethod: 'till' | 'paybill' =
    effectiveSameNumberMode &&
    storeCapabilities?.customCredentialsEnabled &&
    (storeCapabilities.credentialMode === 'till' || storeCapabilities.credentialMode === 'both')
      ? 'till'
      : 'paybill';

  useEffect(() => {
    let active = true;
    apiGetPublicMpesaConfig(currentStore?.id || null)
      .then((cfg) => {
        if (!active || !cfg) return;
        if (cfg.paybillNumber) setPaybillNumber(String(cfg.paybillNumber));
        if (cfg.tillNumber) setTillNumber(String(cfg.tillNumber));
        if (cfg.instalipaDefaults) {
          setInstalipaDefaults({
            minAmountKes: cfg.instalipaDefaults.minAmountKes || 5,
            maxAmountKes: cfg.instalipaDefaults.maxAmountKes || 50000,
            paybillAccountReference: cfg.instalipaDefaults.paybillAccountReference || 'Airtime',
          });
        }
        if (cfg.storeCapabilities) {
          setStoreCapabilities(cfg.storeCapabilities);
          if (
            cfg.storeCapabilities.customCredentialsEnabled &&
            cfg.storeCapabilities.credentialMode === 'till'
          ) {
            setSameNumberMode(true);
          }
        } else {
          setStoreCapabilities(null);
        }
      })
      .catch(() => {});

    apiGetInstalipaDefaults()
      .then((res) => {
        if (!active || !res?.defaults) return;
        setInstalipaDefaults({
          minAmountKes: res.defaults.minAmountKes || 5,
          maxAmountKes: res.defaults.maxAmountKes || 50000,
          paybillAccountReference: res.defaults.paybillAccountReference || 'Airtime',
        });
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [currentStore?.id]);

  // Sync browser back/forward navigation between carrier list page & carrier form page
  useEffect(() => {
    const handlePopState = () => {
      const carrier = getCarrierFromUrl();
      const params = new URLSearchParams(window.location.search);
      const view = params.get('view');
      if (!carrier) {
        setSelectedCarrier(null);
        setStage('carriers');
      } else {
        setSelectedCarrier(carrier);
        if (view === 'confirming' && orderId) {
          setStage('stk_waiting');
        } else {
          setStage('form');
        }
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [orderId]);

  const navigateToCarrierForm = (carrier: AirtimeCarrierOption) => {
    if (isCustomTillOnly && carrier.id !== 'safaricom') {
      onShowToast('This store uses Till-only credentials and only accepts Buy for Self (Safaricom) airtime.');
      return;
    }
    setSelectedCarrier(carrier);
    if (carrier.id !== 'safaricom') {
      setSameNumberMode(false);
    } else if (isCustomTillOnly) {
      setSameNumberMode(true);
    }
    setStage('form');
    setFailureDetail('');
    const url = new URL(window.location.href);
    url.searchParams.set('page', 'airtime');
    url.searchParams.set('carrier', carrier.id);
    url.searchParams.delete('view');
    window.history.pushState({}, '', url.pathname + '?' + url.searchParams.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const navigateToCarrierGrid = () => {
    setSelectedCarrier(null);
    setStage('carriers');
    setOrderId(null);
    setCheckoutRequestId('');
    setMpesaRef('');
    setFailureDetail('');
    setAirtimeStatus('pending');
    setAirtimeDispatchRef(null);
    setAirtimeDispatchMessage('');
    const url = new URL(window.location.href);
    url.searchParams.set('page', 'airtime');
    url.searchParams.delete('carrier');
    url.searchParams.delete('view');
    window.history.pushState({}, '', url.pathname + '?' + url.searchParams.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const navigateToConfirmationPage = (carrier: AirtimeCarrierOption) => {
    setStage('stk_waiting');
    const url = new URL(window.location.href);
    url.searchParams.set('page', 'airtime');
    url.searchParams.set('carrier', carrier.id);
    url.searchParams.set('view', 'confirming');
    window.history.pushState({}, '', url.pathname + '?' + url.searchParams.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const reconcileAirtimeWithSafaricomNow = async (silentIfPending = false): Promise<boolean> => {
    if (!orderId && !checkoutRequestId) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setIsOffline(true);
      if (!silentIfPending) {
        onShowToast('You are offline. We will verify with Safaricom automatically once internet returns.');
      }
      return false;
    }
    setIsCheckingNow(true);
    try {
      const rec = await apiReconcilePayment({
        orderId: orderId || undefined,
        checkoutRequestId: checkoutRequestId || undefined,
        mode: resolvedAirtimePaymentMethod,
        markDefinitiveFailure: true,
      });
      if (rec.normalizedStatus === 'completed' && rec.mpesaRef) {
        completeAirtimePayment(orderId || rec.mpesaRef, rec.orderId || rec.mpesaRef, rec.mpesaRef, rec);
        return true;
      }
      if (rec.liveQuery && rec.normalizedStatus === 'insufficient_funds') {
        const msg = maskPhoneNumbersInText(rec.failureMessage || 'Insufficient funds in M-Pesa account.');
        resolvePendingStkCheckout(orderId, checkoutRequestId);
        setFailureDetail(msg);
        if (orderId) updateOrderStatus(orderId, 'insufficient_funds', undefined, msg).catch(() => {});
        setStage('insufficient_funds');
        if (!silentIfPending) onShowToast(msg);
        return true;
      }
      if (rec.liveQuery && (rec.normalizedStatus === 'cancelled' || rec.normalizedStatus === 'failed')) {
        const msg = maskPhoneNumbersInText(rec.failureMessage || 'Safaricom confirmed payment was not completed.');
        resolvePendingStkCheckout(orderId, checkoutRequestId);
        setFailureDetail(msg);
        if (orderId) updateOrderStatus(orderId, 'cancelled', undefined, msg).catch(() => {});
        setStage('cancelled');
        if (!silentIfPending) onShowToast(msg);
        return true;
      }
      if (!silentIfPending) {
        onShowToast('Safaricom reports this airtime payment has not been completed yet.');
      }
      return false;
    } catch {
      if (!silentIfPending) {
        onShowToast('Unable to reach Safaricom servers right now. Will re-check once internet stabilizes.');
      }
      return false;
    } finally {
      setIsCheckingNow(false);
    }
  };

  // Watch offline/online connection transitions and auto-verify with Safaricom once back online
  useEffect(() => {
    const onOffline = () => setIsOffline(true);
    const onOnline = () => {
      setIsOffline(false);
      if (
        (stageRef.current === 'stk_waiting' || stageRef.current === 'timeout' || stageRef.current === 'cancelled') &&
        (orderId || checkoutRequestId)
      ) {
        reconcileAirtimeWithSafaricomNow(true).catch(() => {});
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [orderId, checkoutRequestId]);

  // 180s STK countdown on confirmation spinner page
  useEffect(() => {
    if (stage !== 'stk_waiting') return;
    let timedOut = false;
    const deadlineMs = Date.now() + TOTAL_WAIT_SECONDS * 1000;
    setCountdown(TOTAL_WAIT_SECONDS);

    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
      setCountdown(remaining);
      if (remaining <= 0 && !timedOut) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          setIsOffline(true);
          return;
        }
        timedOut = true;
        clearInterval(interval);
        (async () => {
          const settledBySafaricom = await reconcileAirtimeWithSafaricomNow(true);
          if (!settledBySafaricom && stageRef.current === 'stk_waiting') {
            setFailureDetail('Payment has been cancelled (3-minute M-Pesa confirmation window expired).');
            setStage('timeout');
            if (orderId) {
              updateOrderStatus(
                orderId,
                'cancelled',
                undefined,
                'Airtime payment timed out after 3 minutes without M-Pesa callback.'
              ).catch(() => {});
            }
          }
        })();
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [stage, orderId]);

  const applyAirtimeFields = (src: any) => {
    if (!src) return;
    if (src.airtimeStatus) setAirtimeStatus(String(src.airtimeStatus));
    if (src.airtimeDispatchRef !== undefined) setAirtimeDispatchRef(src.airtimeDispatchRef || null);
    if (src.airtimeDispatchMessage) setAirtimeDispatchMessage(String(src.airtimeDispatchMessage));
    if (typeof src.airtimeDispatchedAmount === 'number') setAirtimeDispatchedAmount(src.airtimeDispatchedAmount);
  };

  const completeAirtimePayment = (sourceOrderId: string, realId: string, receipt: string, payload: any) => {
    resolvePendingStkCheckout(sourceOrderId, checkoutRequestId);
    resolvePendingStkCheckout(realId, checkoutRequestId);
    setMpesaRef(receipt);
    setOrderId(realId);
    applyAirtimeFields(payload);
    promoteOrderId(sourceOrderId, realId, {
      mpesaRef: receipt,
      status: 'completed',
      callbackConfirmed: true,
      airtimeStatus: payload?.airtimeStatus,
      airtimeProvider: payload?.airtimeProvider || 'instalipa',
      airtimeDispatchRef: payload?.airtimeDispatchRef,
      airtimeDispatchMessage: payload?.airtimeDispatchMessage,
      airtimeDispatchedAmount: payload?.airtimeDispatchedAmount,
    });
    const url = new URL(window.location.href);
    url.searchParams.delete('view');
    window.history.replaceState({}, '', url.pathname + '?' + url.searchParams.toString());
    setStage('completed');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    onShowToast(
      `Payment confirmed (${receipt})! KSh ${activePaidAmount} airtime order processed.`
    );
  };

  const pollOnce = async (forceDarajaQuery = false): Promise<boolean> => {
    if (!orderId || (stageRef.current !== 'stk_waiting' && stageRef.current !== 'manual_pending')) return false;
    try {
      const orderSnap = await apiGetOrder<{
        status?: OrderStatus;
        mpesaRef?: string;
        failureMessage?: string;
        callbackConfirmed?: boolean;
        airtimeStatus?: string;
        airtimeProvider?: string;
        airtimeDispatchRef?: string | null;
        airtimeDispatchMessage?: string;
        airtimeDispatchedAmount?: number;
      }>(orderId, checkoutRequestId || undefined).catch(() => null);

      if (stageRef.current !== 'stk_waiting' && stageRef.current !== 'manual_pending') return false;

      if (orderSnap?.exists && orderSnap.order) {
        const ord = orderSnap.order;
        if (ord.status === 'completed' && ord.mpesaRef) {
          completeAirtimePayment(orderId, ord.id || ord.mpesaRef, ord.mpesaRef, ord);
          return true;
        }
        if (ord.status === 'insufficient_funds') {
          setFailureDetail(maskPhoneNumbersInText(ord.failureMessage || 'Insufficient funds in M-Pesa account.'));
          setStage('insufficient_funds');
          return true;
        }
        if (ord.status === 'cancelled' || ord.status === 'failed') {
          const msg = maskPhoneNumbersInText(ord.failureMessage || 'Payment has been cancelled.');
          setFailureDetail(msg);
          onShowToast(msg);
          setStage('cancelled');
          return true;
        }
      }

      const authHdrs = await getBackendAuthHeaders();
      const statusUrl = resolveApiUrl(
        checkoutRequestId
          ? `/api/v1/payments/status/${encodeURIComponent(orderId)}?checkoutRequestId=${encodeURIComponent(checkoutRequestId)}`
          : `/api/v1/payments/status/${encodeURIComponent(orderId)}`
      );
      const stRes = await fetch(statusUrl, { headers: authHdrs });
      if (stageRef.current !== 'stk_waiting' && stageRef.current !== 'manual_pending') return false;
      if (stRes.ok) {
        const stData = await stRes.json().catch(() => ({}));
        if (stData.status === 'completed' && stData.callbackConfirmed && stData.mpesaRef) {
          completeAirtimePayment(orderId, stData.orderId || stData.mpesaRef, stData.mpesaRef, stData);
          return true;
        }
        if (stData.status === 'insufficient_funds') {
          const msg = maskPhoneNumbersInText(stData.failureMessage || 'Insufficient funds in M-Pesa account.');
          setFailureDetail(msg);
          updateOrderStatus(orderId, 'insufficient_funds', undefined, msg).catch(() => {});
          setStage('insufficient_funds');
          return true;
        }
        if (stData.status === 'cancelled' || stData.status === 'failed') {
          const msg = maskPhoneNumbersInText(stData.failureMessage || 'Payment has been cancelled.');
          setFailureDetail(msg);
          if (stData.status === 'cancelled') {
            updateOrderStatus(orderId, 'cancelled', undefined, msg).catch(() => {});
          }
          onShowToast(msg);
          setStage('cancelled');
          return true;
        }
      }

      if (forceDarajaQuery && liveGateway && checkoutRequestId) {
        const qRes = await fetch(
          resolveApiUrl(
            `/api/v1/payments/query-stk/${encodeURIComponent(checkoutRequestId)}?mode=${resolvedAirtimePaymentMethod}&orderId=${encodeURIComponent(orderId)}${currentStore?.id ? `&storeId=${encodeURIComponent(currentStore.id)}` : ''}`
          ),
          { headers: authHdrs }
        );
        if (stageRef.current !== 'stk_waiting') return false;
        if (qRes.ok) {
          const qData = await qRes.json().catch(() => ({}));
          if (qData.liveQuery) {
            if (qData.normalizedStatus === 'completed' && qData.callbackConfirmed && qData.mpesaRef) {
              completeAirtimePayment(orderId, qData.orderId || qData.mpesaRef, qData.mpesaRef, qData);
              return true;
            }
            if (qData.normalizedStatus === 'insufficient_funds') {
              const msg = maskPhoneNumbersInText(qData.failureMessage || 'Insufficient funds in M-Pesa account.');
              setFailureDetail(msg);
              updateOrderStatus(orderId, 'insufficient_funds', undefined, msg).catch(() => {});
              setStage('insufficient_funds');
              return true;
            }
            if (qData.normalizedStatus === 'cancelled' || qData.normalizedStatus === 'failed') {
              const msg = maskPhoneNumbersInText(
                qData.failureMessage ||
                  (qData.normalizedStatus === 'failed'
                    ? 'Payment failed or expired.'
                    : 'Payment has been cancelled.')
              );
              setFailureDetail(msg);
              updateOrderStatus(
                orderId,
                qData.normalizedStatus === 'failed' ? 'failed' : 'cancelled',
                undefined,
                msg
              ).catch(() => {});
              onShowToast(msg);
              setStage('cancelled');
              return true;
            }
          }
        }
      }
    } catch {
      // Tolerate transient poll errors
    }
    return false;
  };

  // Real-time M-Pesa + Instalipa callback polling while waiting for STK or SIM Toolkit payment
  useEffect(() => {
    if ((stage !== 'stk_waiting' && stage !== 'manual_pending') || !orderId) return;
    let isMounted = true;
    let pollCount = 0;

    const tick = async () => {
      if (!isMounted) return;
      pollCount += 1;
      const shouldQueryDaraja = stage === 'stk_waiting' && pollCount >= 6 && pollCount % 5 === 0;
      await pollOnce(shouldQueryDaraja);
    };

    tick();
    const pollTimer = setInterval(tick, stage === 'manual_pending' ? 3500 : 2000);
    return () => {
      isMounted = false;
      clearInterval(pollTimer);
    };
  }, [stage, orderId, checkoutRequestId, liveGateway, activePaidAmount, resolvedAirtimePaymentMethod]);

  const formatCountdown = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const progressPercent = Math.min(
    100,
    Math.max(0, ((TOTAL_WAIT_SECONDS - countdown) / TOTAL_WAIT_SECONDS) * 100)
  );



  const handlePaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCarrier) {
      onShowToast('Please select a mobile network card first.');
      return;
    }

    if (isCustomTillOnly && (!isSafaricomCarrier || !effectiveSameNumberMode)) {
      onShowToast('This store uses Till-only credentials and only accepts Buy for Self (Safaricom) airtime.');
      return;
    }

    if (sameNumberMode && !isSafaricomCarrier) {
      onShowToast('Buying airtime for self is only allowed for Safaricom. Please switch to Safaricom or enter a separate Safaricom paying number.');
      setSameNumberMode(false);
      return;
    }

    const numericAmount = Math.round(Number(amount));
    if (
      !Number.isFinite(numericAmount) ||
      numericAmount < instalipaDefaults.minAmountKes ||
      numericAmount > instalipaDefaults.maxAmountKes
    ) {
      onShowToast(
        `Airtime amount must be between KSh ${instalipaDefaults.minAmountKes} and KSh ${instalipaDefaults.maxAmountKes.toLocaleString()}.`
      );
      return;
    }

    const finalRecipientRaw = effectiveSameNumberMode ? singlePhone : recipientPhone;
    const finalPayerRaw = effectiveSameNumberMode ? singlePhone : payerPhone;

    if (effectiveSameNumberMode) {
      if (!isSafaricomPhone(finalRecipientRaw)) {
        onShowToast('Buying airtime for self only supports Safaricom numbers (e.g. 070x, 071x, 072x, 079x, 011x).');
        return;
      }
    } else {
      if (!isValidKenyanPhone(finalRecipientRaw)) {
        onShowToast('Enter a valid Kenyan phone number to receive airtime (e.g. 0712345678).');
        return;
      }
      if (!isSafaricomPhone(finalPayerRaw)) {
        onShowToast('The phone number making payments must be a Safaricom M-Pesa number (e.g. 070x, 071x, 072x, 079x, 011x).');
        return;
      }
    }

    const cleanRec = cleanKenyanPhone(finalRecipientRaw);
    const cleanPay = cleanKenyanPhone(finalPayerRaw);
    const computedAccountRef =
      resolvedAirtimePaymentMethod === 'paybill'
        ? effectiveSameNumberMode
          ? 'Airtime'
          : `A${cleanRec}`
        : null;

    setIsSubmitting(true);
    setFailureDetail('');
    setMpesaRef('');
    setAirtimeStatus('pending');
    setAirtimeDispatchRef(null);
    setAirtimeDispatchMessage('');
    setAirtimeDispatchedAmount(numericAmount);
    setActiveAccountRefDisplay(computedAccountRef || 'Airtime');

    try {
      const createdId = await createOrder({
        customerType: user ? 'registered' : 'guest',
        userId: user?.uid || null,
        userEmail: user?.email || null,
        purchaseType: effectiveSameNumberMode ? 'self' : 'other',
        recipientPhone: cleanRec,
        payerPhone: cleanPay,
        paymentMethodType: resolvedAirtimePaymentMethod,
        accountReference: computedAccountRef,
        bundleId: `airtime-${selectedCarrier.id}`,
        bundleName: `${selectedCarrier.name} Airtime (KES ${numericAmount})`,
        network: selectedCarrier.name,
        category: 'airtime',
        amount: numericAmount,
        discountAmount: 0,
        storeId: currentStore?.id || null,
        storeName: currentStore?.name || null,
      });

      const stkHeaders = await getBackendAuthHeaders();
      const stkRes = await fetch(resolveApiUrl('/api/v1/payments/stk-push'), {
        method: 'POST',
        headers: stkHeaders,
        body: JSON.stringify({
          orderId: createdId,
          amount: numericAmount,
          payerPhone: cleanPay,
          recipientPhone: cleanRec,
          bundleName: `${selectedCarrier.name} Airtime`,
          network: selectedCarrier.name,
          category: 'airtime',
          purchaseType: effectiveSameNumberMode ? 'self' : 'other',
          paymentMethodType: resolvedAirtimePaymentMethod,
          accountReference: computedAccountRef,
          storeId: currentStore?.id || null,
        }),
      });
      const stkData = await stkRes.json().catch(() => ({}));

      if (!stkRes.ok || stkData.success === false) {
        const errMsg = stkData.message || 'Unable to send M-Pesa STK Push for airtime.';
        await updateOrderStatus(createdId, 'failed', undefined, errMsg).catch(() => {});
        onShowToast(errMsg);
        setIsSubmitting(false);
        return;
      }

      setOrderId(createdId);
      setCheckoutRequestId(stkData.checkoutRequestId || '');
      if (stkData.checkoutRequestId) {
        trackPendingStkCheckout({
          orderId: createdId,
          checkoutRequestId: stkData.checkoutRequestId,
          mode: resolvedAirtimePaymentMethod,
          category: 'airtime',
          label: `${selectedCarrier.name} Airtime`,
          amount: numericAmount,
        });
      }
      setLiveGateway(Boolean(stkData.liveGateway));
      setActivePayerDisplay(cleanPay);
      setActiveRecipientDisplay(cleanRec);
      setActivePaidAmount(numericAmount);
      setActiveAccountRefDisplay(stkData.accountReference || computedAccountRef || 'Airtime');
      navigateToConfirmationPage(selectedCarrier);
      onShowToast(
        stkData.customerMessage ||
          (resolvedAirtimePaymentMethod === 'till'
            ? `Till (${tillNumber}) STK push sent to ${maskPhoneNumber(cleanPay)}.`
            : `Paybill (${paybillNumber}) STK push sent to ${maskPhoneNumber(cleanPay)} • Account: ${stkData.accountReference || computedAccountRef || 'Airtime'}.`)
      );
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to initiate airtime checkout.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleManualPaybillAirtime = async () => {
    if (!selectedCarrier) {
      onShowToast('Please select a mobile network card first.');
      return;
    }
    const numericAmount = Math.round(Number(amount));
    if (
      !Number.isFinite(numericAmount) ||
      numericAmount < instalipaDefaults.minAmountKes ||
      numericAmount > instalipaDefaults.maxAmountKes
    ) {
      onShowToast(
        `Airtime amount must be between KSh ${instalipaDefaults.minAmountKes} and KSh ${instalipaDefaults.maxAmountKes.toLocaleString()}.`
      );
      return;
    }

    const finalRecipientRaw = effectiveSameNumberMode ? singlePhone : recipientPhone;
    const finalPayerRaw = effectiveSameNumberMode ? singlePhone : payerPhone;

    if (effectiveSameNumberMode) {
      if (!isSafaricomPhone(finalRecipientRaw)) {
        onShowToast('Enter a valid Safaricom number first (e.g. 0712345678).');
        return;
      }
    } else {
      if (!isValidKenyanPhone(finalRecipientRaw)) {
        onShowToast('Enter a valid recipient phone number to receive airtime.');
        return;
      }
      if (!isSafaricomPhone(finalPayerRaw)) {
        onShowToast('Enter a valid Safaricom M-Pesa paying number.');
        return;
      }
    }

    const cleanRec = cleanKenyanPhone(finalRecipientRaw);
    const cleanPay = cleanKenyanPhone(finalPayerRaw);
    const computedAccountRef = effectiveSameNumberMode ? 'Airtime' : `A${cleanRec}`;

    setIsSubmitting(true);
    setFailureDetail('');
    setMpesaRef('');
    setAirtimeStatus('pending');
    setAirtimeDispatchRef(null);
    setAirtimeDispatchMessage('');
    setAirtimeDispatchedAmount(numericAmount);
    setManualMpesaCode('');

    try {
      const createdId = await createOrder({
        customerType: user ? 'registered' : 'guest',
        userId: user?.uid || null,
        userEmail: user?.email || null,
        purchaseType: effectiveSameNumberMode ? 'self' : 'other',
        recipientPhone: cleanRec,
        payerPhone: cleanPay,
        paymentMethodType: resolvedAirtimePaymentMethod,
        accountReference: resolvedAirtimePaymentMethod === 'paybill' ? computedAccountRef : null,
        bundleId: `airtime-${selectedCarrier.id}`,
        bundleName: `${selectedCarrier.name} Airtime (KES ${numericAmount})`,
        network: selectedCarrier.name,
        category: 'airtime',
        amount: numericAmount,
        discountAmount: 0,
        storeId: currentStore?.id || null,
        storeName: currentStore?.name || null,
      });

      const manualRes = await apiCreateManualPayment({
        orderId: createdId,
        paymentMethod: resolvedAirtimePaymentMethod,
        payerPhone: cleanPay,
        accountReference: resolvedAirtimePaymentMethod === 'paybill' ? computedAccountRef : null,
      });

      setOrderId(createdId);
      setCheckoutRequestId('');
      setManualPaymentInfo(manualRes);
      setActivePayerDisplay(cleanPay);
      setActiveRecipientDisplay(cleanRec);
      setActivePaidAmount(numericAmount);
      setActiveAccountRefDisplay(manualRes.accountReference || computedAccountRef);
      setStage('manual_pending');
      onShowToast('Manual Paybill instructions ready. Payment will be verified automatically every 10 seconds.');
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to generate manual Paybill instructions.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyManualAirtime = async () => {
    if (!orderId || !manualPaymentInfo) return;
    setIsCheckingNow(true);
    try {
      const cleanedCode = manualMpesaCode.trim().toUpperCase();
      if (cleanedCode) {
        await apiCreateManualPayment({
          orderId,
          paymentMethod: manualPaymentInfo.paymentMethod === 'manual_till' ? 'till' : 'paybill',
          payerPhone: activePayerDisplay || undefined,
          mpesaCode: cleanedCode,
          accountReference: manualPaymentInfo.accountReference || activeAccountRefDisplay || null,
        });
      }
      const done = await pollOnce(false);
      if (!done) {
        const rec = await apiReconcilePayment({
          orderId,
          mode: resolvedAirtimePaymentMethod,
        }).catch(() => null);
        if (rec?.normalizedStatus === 'completed' && rec.mpesaRef) {
          completeAirtimePayment(orderId, rec.orderId || rec.mpesaRef, rec.mpesaRef, rec);
        } else {
          onShowToast(
            cleanedCode
              ? 'Code recorded for verification. We will confirm automatically once Safaricom posts the payment.'
              : 'Still awaiting Safaricom confirmation. We check automatically every 10 seconds.'
          );
        }
      }
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to verify payment right now.');
    } finally {
      setIsCheckingNow(false);
    }
  };

  const resetToForm = () => {
    setOrderId(null);
    setCheckoutRequestId('');
    setMpesaRef('');
    setFailureDetail('');
    setAirtimeStatus('pending');
    setAirtimeDispatchRef(null);
    setAirtimeDispatchMessage('');
    if (selectedCarrier) {
      navigateToCarrierForm(selectedCarrier);
    } else {
      navigateToCarrierGrid();
    }
  };

  // ============================================================================
  // NETWORK CARDS GRID + COMPACT CENTERED AIRTIME PAYMENT FORM MODAL
  // ============================================================================
  const closeAirtimeModal = () => {
    if (stage === 'stk_waiting' && orderId) {
      updateOrderStatus(orderId, 'cancelled', undefined, 'Airtime STK push cancelled by customer').catch(() => {});
    }
    navigateToCarrierGrid();
  };

  return (
    <section className="py-3 sm:py-5 w-full">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div className="space-y-1">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-gray-200 hover:bg-gray-50 text-xs font-bold text-gray-800 cursor-pointer transition-colors mb-1 min-h-[36px] whitespace-nowrap"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Data Bundles</span>
          </button>
          <h1 className="text-xl sm:text-2xl font-black text-gray-900 tracking-tight leading-tight">
            Buy Instant Airtime
          </h1>
          <p className="text-xs sm:text-sm text-gray-600">
            {isCustomTillOnly ? (
              <>
                Safaricom Buy for Self via M-Pesa Till{' '}
                <strong className="font-mono tabular-nums text-gray-900">{tillNumber}</strong>.
              </>
            ) : (
              <>
                Select a network to open the payment form. Paybill{' '}
                <strong className="font-mono tabular-nums text-gray-900">{paybillNumber}</strong> · Account:{' '}
                <strong className="font-mono text-gray-900">Airtime</strong>.
              </>
            )}
          </p>
        </div>

        <div className="bg-white border border-gray-200 rounded-xl px-3.5 py-2.5 shadow-2xs shrink-0 space-y-0.5 text-xs">
          <div className="text-gray-500 font-semibold">
            {isCustomTillOnly ? 'M-Pesa Till (Self Only)' : 'M-Pesa Paybill Channel'}
          </div>
          <div className="font-mono font-black tabular-nums text-gray-900">
            {isCustomTillOnly ? `Till: ${tillNumber}` : `Paybill: ${paybillNumber} · Acc: Airtime`}
          </div>
        </div>
      </div>

      <div className="text-xs font-semibold text-gray-500 mb-2.5">
        Select a mobile network
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {AIRTIME_CARRIERS.map((carrier, index) => {
          const disabledForTillOnly = isCustomTillOnly && carrier.id !== 'safaricom';
          return (
            <button
              key={carrier.id}
              type="button"
              disabled={disabledForTillOnly}
              onClick={() => navigateToCarrierForm(carrier)}
              className={`group text-left rounded-xl bg-white border ${carrier.accentBorder} p-3.5 shadow-2xs transition-all flex flex-col justify-between min-h-[136px] sm:min-h-[152px] ${
                index === AIRTIME_CARRIERS.length - 1 ? 'col-span-2 sm:col-span-1' : ''
              } ${
                disabledForTillOnly
                  ? 'opacity-50 cursor-not-allowed'
                  : 'hover:ring-2 hover:ring-[#0a9f35]/30 hover:shadow-sm cursor-pointer'
              }`}
            >
              <div>
                <div className="flex items-center gap-2.5 mb-2">
                  <span
                    className={`w-8 h-8 rounded-lg ${carrier.accentBg} text-white font-black text-sm flex items-center justify-center shrink-0`}
                    aria-hidden="true"
                  >
                    {carrier.monogram}
                  </span>
                  <div className="font-bold text-sm text-gray-900 leading-tight truncate">
                    {carrier.name}
                  </div>
                </div>
                <div className="text-[11px] text-gray-600 leading-snug line-clamp-2">
                  {carrier.tagline}
                </div>
                <div className={`text-[10px] font-mono font-semibold mt-1.5 tabular-nums ${carrier.accentText}`}>
                  {carrier.prefixes}
                </div>
              </div>

              <div className="pt-2.5 mt-2.5 border-t border-gray-100 flex items-center justify-between gap-2 text-xs font-bold text-[#0a9f35]">
                <span className="whitespace-nowrap">
                  {disabledForTillOnly ? 'Till Self Only' : 'Buy Airtime'}
                </span>
                <ArrowRight className="w-3.5 h-3.5 shrink-0 transition-transform group-hover:translate-x-0.5" />
              </div>
            </button>
          );
        })}
      </div>

      {/* COMPACT NON-SCROLLABLE AIRTIME PAYMENT FORM MODAL */}
      {selectedCarrier && stage !== 'carriers' && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4 animate-in fade-in"
          onClick={(e) => {
            if (e.target === e.currentTarget && stage !== 'stk_waiting') {
              closeAirtimeModal();
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`${selectedCarrier.name} Airtime Payment Form`}
            className="relative w-full max-w-[440px] bg-white rounded-2xl border border-gray-200 shadow-2xl"
          >
            {/* Shared Compact Form Header */}
            <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={`w-8 h-8 rounded-lg ${selectedCarrier.accentBg} text-white font-black text-xs flex items-center justify-center shrink-0`}
                  aria-hidden="true"
                >
                  {selectedCarrier.monogram}
                </span>
                <div className="min-w-0">
                  <h2 className="text-sm sm:text-base font-bold text-gray-900 truncate">
                    {selectedCarrier.name} Airtime
                  </h2>
                  <p className="text-[11px] text-gray-500 font-mono tabular-nums truncate">
                    {resolvedAirtimePaymentMethod === 'till'
                      ? `Till ${tillNumber} · Buy for Self`
                      : `Paybill ${paybillNumber} · Acc: Airtime`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeAirtimeModal}
                aria-label="Close"
                className="shrink-0 p-1 text-gray-500 hover:text-gray-900 hover:bg-gray-100 rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* STAGE: AIRTIME PAYMENT FORM */}
            {stage === 'form' && (
              <form onSubmit={handlePaySubmit} className="p-4 space-y-2.5">
                {/* Phone Setup */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-gray-700">Phone Setup</span>
                    {!isSafaricomCarrier && (
                      <button
                        type="button"
                        onClick={() => navigateToCarrierForm(AIRTIME_CARRIERS[0])}
                        className="text-[11px] font-semibold text-[#0a9f35] hover:underline cursor-pointer whitespace-nowrap"
                      >
                        Switch to Safaricom →
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-1 bg-gray-100 p-1 rounded-lg" role="radiogroup" aria-label="Airtime Phone Setup">
                    <button
                      type="button"
                      disabled={isCustomTillOnly}
                      onClick={() => {
                        if (isCustomTillOnly) return;
                        setSameNumberMode(false);
                      }}
                      className={`min-h-[34px] px-2 text-xs font-bold rounded-md transition-colors whitespace-nowrap ${
                        isCustomTillOnly
                          ? 'text-gray-400 cursor-not-allowed'
                          : !effectiveSameNumberMode
                          ? 'bg-[#0a9f35] text-white shadow-2xs cursor-pointer'
                          : 'text-gray-700 hover:text-black cursor-pointer'
                      }`}
                    >
                      Other Number
                    </button>
                    <button
                      type="button"
                      disabled={!isSafaricomCarrier}
                      onClick={() => {
                        if (!isSafaricomCarrier) return;
                        setSameNumberMode(true);
                        if (!singlePhone && (recipientPhone || payerPhone)) {
                          setSinglePhone(payerPhone || recipientPhone);
                        }
                      }}
                      className={`min-h-[34px] px-2 text-xs font-bold rounded-md transition-colors whitespace-nowrap ${
                        !isSafaricomCarrier
                          ? 'text-gray-400 cursor-not-allowed'
                          : effectiveSameNumberMode
                          ? 'bg-[#0a9f35] text-white shadow-2xs cursor-pointer'
                          : 'text-gray-700 hover:text-black cursor-pointer'
                      }`}
                    >
                      {isSafaricomCarrier ? 'Buy for Self' : 'Self (Safaricom)'}
                    </button>
                  </div>
                  {!isSafaricomCarrier && (
                    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1 leading-snug">
                      Buy for Self is Safaricom-only. Enter the {selectedCarrier.name} line and a Safaricom M-Pesa paying number.
                    </p>
                  )}
                </div>

                {/* Amount */}
                <div className="space-y-0.5">
                  <label htmlFor="airtime-amount" className="block text-[11px] font-semibold text-gray-700">
                    Amount (KSh {instalipaDefaults.minAmountKes} – {instalipaDefaults.maxAmountKes.toLocaleString()})
                  </label>
                  <input
                    id="airtime-amount"
                    type="number"
                    min={instalipaDefaults.minAmountKes}
                    max={instalipaDefaults.maxAmountKes}
                    step={1}
                    required
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder={`Enter amount in KSh (min ${instalipaDefaults.minAmountKes}, e.g. 100)`}
                    className="w-full px-3 py-2 rounded-lg border border-gray-300 text-sm font-bold tabular-nums text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                  />
                </div>

                {/* Phone Inputs */}
                {effectiveSameNumberMode ? (
                  <div className="space-y-0.5">
                    <label htmlFor="airtime-single-phone" className="block text-[11px] font-semibold text-gray-700">
                      Safaricom Phone Number
                    </label>
                    <div className="relative">
                      <PhoneCall className="w-4 h-4 text-gray-400 absolute left-3 top-2.5" />
                      <input
                        id="airtime-single-phone"
                        type="tel"
                        required
                        value={singlePhone}
                        onChange={(e) => setSinglePhone(e.target.value)}
                        placeholder="0712345678 or 0112345678"
                        className="w-full pl-9 pr-3 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                      />
                    </div>
                    {isValidKenyanPhone(singlePhone) && !isSafaricomPhone(singlePhone) && (
                      <p className="text-[11px] font-semibold text-red-600">
                        Only Safaricom numbers are allowed when buying airtime for self.
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="space-y-0.5">
                      <label htmlFor="airtime-recipient-phone" className="block text-[11px] font-semibold text-gray-700">
                        Phone Number to Receive ({selectedCarrier.name})
                      </label>
                      <div className="relative">
                        <Send className="w-4 h-4 text-emerald-600 absolute left-3 top-2.5" />
                        <input
                          id="airtime-recipient-phone"
                          type="tel"
                          required
                          value={recipientPhone}
                          onChange={(e) => setRecipientPhone(e.target.value)}
                          placeholder={`${selectedCarrier.name} line (e.g. 07...)`}
                          className="w-full pl-9 pr-3 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                        />
                      </div>
                    </div>

                    <div className="space-y-0.5">
                      <label htmlFor="airtime-payer-phone" className="block text-[11px] font-semibold text-gray-700">
                        Safaricom M-Pesa Paying Number
                      </label>
                      <div className="relative">
                        <Smartphone className="w-4 h-4 text-sky-600 absolute left-3 top-2.5" />
                        <input
                          id="airtime-payer-phone"
                          type="tel"
                          required
                          value={payerPhone}
                          onChange={(e) => setPayerPhone(e.target.value)}
                          placeholder="0712345678"
                          className="w-full pl-9 pr-3 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                        />
                      </div>
                      {isValidKenyanPhone(payerPhone) && !isSafaricomPhone(payerPhone) && (
                        <p className="text-[11px] font-semibold text-red-600">
                          Number making payments must be a Safaricom M-Pesa number.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                <div className="pt-2 border-t border-gray-100 space-y-1.5">
                  <p className="text-[11px] text-gray-500 text-center">
                    You will receive a live M-Pesa confirmation prompt after submitting.
                  </p>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="w-full min-h-[40px] px-4 py-2 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Requesting M-Pesa STK...</span>
                      </>
                    ) : (
                      <>
                        <Radio className="w-4 h-4" />
                        <span className="tabular-nums">
                          {Number(amount) > 0
                            ? `Pay KSh ${Math.round(Number(amount)).toLocaleString()}`
                            : 'Pay Airtime'}
                        </span>
                      </>
                    )}
                  </button>
                  {resolvedAirtimePaymentMethod === 'paybill' && (
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={handleManualPaybillAirtime}
                      className="w-full py-2 px-3 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900 text-xs font-bold cursor-pointer transition-colors disabled:opacity-50"
                    >
                      {effectiveSameNumberMode
                        ? `Or Pay via SIM Toolkit: Paybill ${paybillNumber} · Account: Airtime`
                        : `Or Pay via SIM Toolkit: Paybill ${paybillNumber} · Account: A${cleanKenyanPhone(recipientPhone) || '07xxxxxxxx'}`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={navigateToCarrierGrid}
                    className="w-full py-1 text-xs font-semibold text-gray-500 hover:text-gray-900 cursor-pointer"
                  >
                    Change Network
                  </button>
                </div>
              </form>
            )}

            {/* STAGE: MANUAL SIM TOOLKIT PAYBILL INSTRUCTIONS */}
            {stage === 'manual_pending' && manualPaymentInfo && (
              <div className="p-4 sm:p-5 space-y-3">
                <div className="text-center space-y-1">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800">
                    Pending Safaricom Verification
                  </span>
                  <h3 className="text-base font-bold text-gray-900">
                    Pay via M-Pesa SIM Toolkit
                  </h3>
                  <p className="text-xs text-gray-600">
                    Airtime goes to <strong className="font-mono text-gray-900">{maskPhoneNumber(activeRecipientDisplay)}</strong> immediately once confirmed.
                  </p>
                </div>

                <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 text-xs space-y-2">
                  {manualPaymentInfo.paybillNumber && (
                    <div className="flex items-center justify-between">
                      <span className="text-gray-600 font-medium">Paybill Business No</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(manualPaymentInfo.paybillNumber!);
                          onShowToast('Paybill copied!');
                        }}
                        className="font-mono font-bold text-gray-900 bg-white border border-gray-200 px-2 py-0.5 rounded flex items-center gap-1 cursor-pointer"
                      >
                        <span>{manualPaymentInfo.paybillNumber}</span>
                        <Copy className="w-3 h-3 text-gray-400" />
                      </button>
                    </div>
                  )}
                  {manualPaymentInfo.accountReference && (
                    <div className="flex items-center justify-between">
                      <span className="text-gray-600 font-medium">Account Number</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(manualPaymentInfo.accountReference!);
                          onShowToast('Account number copied!');
                        }}
                        className="font-mono font-bold text-sky-900 bg-sky-50 border border-sky-200 px-2 py-0.5 rounded flex items-center gap-1 cursor-pointer"
                      >
                        <span>{manualPaymentInfo.accountReference}</span>
                        <Copy className="w-3 h-3 text-sky-600" />
                      </button>
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-1 border-t border-gray-200">
                    <span className="text-gray-600 font-medium">Exact Amount</span>
                    <span className="font-bold text-[#0a9f35]">KSh {manualPaymentInfo.exactAmount.toLocaleString()}</span>
                  </div>
                </div>

                <ol className="text-[11px] text-gray-700 space-y-1 bg-emerald-50/70 border border-emerald-200 rounded-xl p-3 list-decimal list-inside">
                  {manualPaymentInfo.instructions.map((step, idx) => (
                    <li key={idx}>{step}</li>
                  ))}
                </ol>

                <div className="space-y-1.5">
                  <label className="block text-[11px] font-semibold text-gray-700">
                    Optional: Enter M-Pesa Code for faster check
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={manualMpesaCode}
                      onChange={(e) => setManualMpesaCode(e.target.value.toUpperCase())}
                      placeholder="e.g. UA12BC34DE"
                      maxLength={16}
                      className="flex-1 px-2.5 py-2 rounded-lg border border-gray-300 text-xs font-mono font-bold uppercase text-gray-900 focus:outline-none focus:border-[#0a9f35]"
                    />
                    <button
                      type="button"
                      onClick={handleVerifyManualAirtime}
                      disabled={isCheckingNow}
                      className="px-3 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60 flex items-center gap-1"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isCheckingNow ? 'animate-spin' : ''}`} />
                      <span>{isCheckingNow ? 'Checking' : 'Check'}</span>
                    </button>
                  </div>
                  <p className="text-[10px] text-gray-500">
                    Auto-checking Safaricom records every 10 seconds. No refresh needed.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={resetToForm}
                  className="w-full py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-xs font-semibold text-gray-700 cursor-pointer"
                >
                  Back to Airtime Form
                </button>
              </div>
            )}

            {/* STAGE: CONFIRMATION SPINNER */}
            {stage === 'stk_waiting' && (
              <div className="p-4 sm:p-5 text-center space-y-3">
                <div className="flex flex-col items-center justify-center gap-2">
                  <div className="relative w-16 h-16 flex items-center justify-center">
                    <div
                      className="w-16 h-16 rounded-full border-4 border-emerald-100 border-t-[#0a9f35] border-r-[#0a9f35] animate-spin"
                      role="progressbar"
                      aria-label="Confirming real M-Pesa payment with backend"
                    />
                    <div className="absolute inset-0 flex items-center justify-center">
                      <span className="font-mono tabular-nums text-xs font-bold text-[#0a9f35]">
                        {formatCountdown(countdown)}
                      </span>
                    </div>
                  </div>
                  <p className="text-xs font-semibold text-[#0a9f35]">
                    Confirming payment with Safaricom
                  </p>
                </div>

                <div className="space-y-1">
                  <h3 className="text-base font-bold text-gray-900">
                    Enter Your M-Pesa PIN on Phone
                  </h3>
                  <p className="text-xs text-gray-600 leading-relaxed">
                    Prompt sent to{' '}
                    <strong className="font-mono text-gray-900">{maskPhoneNumber(activePayerDisplay)}</strong> for{' '}
                    <strong className="tabular-nums text-gray-900">KSh {activePaidAmount.toLocaleString()}</strong> ({selectedCarrier.name} Airtime to{' '}
                    <strong className="font-mono text-gray-900">{maskPhoneNumber(activeRecipientDisplay)}</strong>).
                  </p>
                </div>

                {isOffline && (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 text-xs font-semibold text-amber-900">
                    Connection interrupted. We will re-check Safaricom automatically once back online.
                  </div>
                )}

                <div className="w-full bg-gray-100 h-1.5 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#0a9f35] transition-all duration-700"
                    style={{ width: `${Math.max(4, 100 - progressPercent)}%` }}
                  />
                </div>

                <div className="bg-gray-50 rounded-xl border border-gray-200 p-2.5 text-xs space-y-1 text-left tabular-nums">
                  <div className="flex justify-between">
                    <span className="text-gray-500">Network</span>
                    <span className="font-semibold text-gray-900">{selectedCarrier.name} Airtime</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Channel</span>
                    <span className="font-mono font-semibold text-gray-900">
                      {resolvedAirtimePaymentMethod === 'till'
                        ? `Till ${tillNumber}`
                        : `Paybill ${paybillNumber} · ${activeAccountRefDisplay || 'Airtime'}`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Amount</span>
                    <span className="font-bold text-gray-900">KSh {activePaidAmount.toLocaleString()}</span>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <button
                    type="button"
                    disabled={isCheckingNow}
                    onClick={async () => {
                      setIsCheckingNow(true);
                      const finished = await pollOnce(true);
                      setIsCheckingNow(false);
                      if (!finished) {
                        onShowToast('Still awaiting Safaricom M-Pesa callback confirmation.');
                      }
                    }}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-xs font-bold text-[#0a9f35] cursor-pointer min-h-[38px] disabled:opacity-60"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isCheckingNow ? 'animate-spin' : ''}`} />
                    <span>{isCheckingNow ? 'Checking...' : 'I Have Entered PIN — Check Status'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (orderId) {
                        updateOrderStatus(orderId, 'cancelled', undefined, 'Airtime STK push cancelled by customer').catch(() => {});
                      }
                      setFailureDetail('Payment request cancelled.');
                      setStage('cancelled');
                    }}
                    className="w-full px-4 py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-xs font-semibold text-gray-700 cursor-pointer min-h-[36px]"
                  >
                    Cancel Payment Request
                  </button>
                </div>
              </div>
            )}

            {/* STAGE: COMPLETED RECEIPT */}
            {stage === 'completed' && (
              <div className="p-4 sm:p-5 space-y-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-emerald-100 text-[#0a9f35] flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-gray-900">Airtime Payment Confirmed</h3>
                    <p className="text-xs text-gray-600">
                      Payment verified and airtime dispatch triggered.
                    </p>
                  </div>
                </div>

                <div className="bg-gray-50 rounded-xl border border-gray-200 p-3 space-y-1.5 text-xs tabular-nums">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-gray-500">Order ID</span>
                    <div className="flex items-center gap-1">
                      <span className="font-mono font-bold text-gray-900">{orderId || mpesaRef}</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(orderId || mpesaRef);
                          onShowToast('Order ID copied!');
                        }}
                        className="p-1 text-gray-500 hover:text-gray-900 cursor-pointer"
                        title="Copy Order ID"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Network</span>
                    <span className="font-semibold text-gray-900">{selectedCarrier.name} Airtime</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Amount</span>
                    <span className="font-bold text-[#0a9f35]">
                      KSh {(airtimeDispatchedAmount || activePaidAmount).toLocaleString()}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Recipient</span>
                    <span className="font-mono font-semibold text-gray-900">{maskPhoneNumber(activeRecipientDisplay)}</span>
                  </div>
                  <div className="pt-1.5 border-t border-gray-200 flex items-center justify-between">
                    <span className="text-gray-500 flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-[#0a9f35]" />
                      <span>Dispatch Status</span>
                    </span>
                    <span
                      className={`font-bold capitalize ${
                        airtimeStatus === 'dispatched'
                          ? 'text-emerald-700'
                          : airtimeStatus === 'failed'
                          ? 'text-red-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {airtimeStatus}
                    </span>
                  </div>
                  {airtimeDispatchRef && (
                    <div className="flex justify-between">
                      <span className="text-gray-500">Dispatch Ref</span>
                      <span className="font-mono font-semibold text-gray-900">{airtimeDispatchRef}</span>
                    </div>
                  )}
                  {airtimeDispatchMessage && (
                    <p className="text-[11px] text-gray-600 pt-1">{airtimeDispatchMessage}</p>
                  )}
                </div>

                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={navigateToCarrierGrid}
                    className="flex-1 py-2 px-3 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white font-bold text-xs cursor-pointer min-h-[38px]"
                  >
                    Buy More
                  </button>
                  <button
                    type="button"
                    onClick={onBack}
                    className="flex-1 py-2 px-3 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 font-semibold text-xs cursor-pointer min-h-[38px]"
                  >
                    Back to Bundles
                  </button>
                </div>
              </div>
            )}

            {/* STAGE: CANCELLED / INSUFFICIENT FUNDS / TIMEOUT */}
            {(stage === 'cancelled' || stage === 'insufficient_funds' || stage === 'timeout') && (
              <div className="p-4 sm:p-5 text-center space-y-3">
                <div className="mx-auto w-10 h-10 rounded-xl bg-amber-50 text-amber-700 border border-amber-200 flex items-center justify-center">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-base font-bold text-gray-900">
                    {stage === 'insufficient_funds'
                      ? 'Insufficient M-Pesa Balance'
                      : stage === 'timeout'
                      ? 'Confirmation Timed Out'
                      : 'Payment Cancelled'}
                  </h3>
                  <p className="text-xs text-gray-600 leading-relaxed">
                    {failureDetail || 'Payment was not completed. No airtime was deducted or sent.'}
                  </p>
                </div>
                {isOffline && (
                  <div className="bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 text-[11px] font-semibold text-amber-900">
                    Waiting for internet reconnection to re-verify your payment with Safaricom.
                  </div>
                )}
                <div className="space-y-1.5 pt-1">
                  {checkoutRequestId && (
                    <button
                      type="button"
                      disabled={isCheckingNow}
                      onClick={() => reconcileAirtimeWithSafaricomNow(false)}
                      className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-bold cursor-pointer min-h-[38px] disabled:opacity-60"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isCheckingNow ? 'animate-spin' : ''}`} />
                      <span>{isCheckingNow ? 'Checking Safaricom...' : 'Already Paid? Check Status'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={resetToForm}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-gray-900 hover:bg-black text-white text-xs font-bold cursor-pointer min-h-[38px]"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Try Again</span>
                  </button>
                  <button
                    type="button"
                    onClick={navigateToCarrierGrid}
                    className="w-full py-2 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-semibold cursor-pointer min-h-[36px]"
                  >
                    Choose Another Network
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
