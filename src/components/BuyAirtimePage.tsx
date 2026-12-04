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
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { apiGetOrder, getBackendAuthHeaders, resolveApiUrl } from '../lib/backendApi';
import { maskPhoneNumber, maskPhoneNumbersInText } from '../lib/maskUtils';
import { cleanKenyanPhone, isValidKenyanPhone, isSafaricomPhone } from '../lib/phoneUtils';
import {
  apiReconcilePayment,
  resolvePendingStkCheckout,
  trackPendingStkCheckout,
} from '../lib/pendingReconciliation';
import { OrderStatus } from '../types';

export interface AirtimeCarrierOption {
  id: 'safaricom' | 'airtel' | 'telkom' | 'equitel' | 'jtl';
  name: string;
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
    tagline: 'Instant Kenya M-Pesa & GSM top-up',
    prefixes: '070x • 071x • 072x • 079x • 011x',
    accentBg: 'bg-emerald-600',
    accentText: 'text-emerald-700',
    accentBorder: 'border-emerald-300',
    badgeBg: 'bg-emerald-50',
  },
  {
    id: 'airtel',
    name: 'Airtel',
    tagline: 'Fast prepaid & postpaid recharge',
    prefixes: '073x • 075x • 078x • 010x',
    accentBg: 'bg-red-600',
    accentText: 'text-red-700',
    accentBorder: 'border-red-300',
    badgeBg: 'bg-red-50',
  },
  {
    id: 'telkom',
    name: 'Telkom',
    tagline: 'Reliable voice & data line credit',
    prefixes: '077x',
    accentBg: 'bg-sky-600',
    accentText: 'text-sky-700',
    accentBorder: 'border-sky-300',
    badgeBg: 'bg-sky-50',
  },
  {
    id: 'equitel',
    name: 'Equitel',
    tagline: 'Equity MVNO instant airtime credit',
    prefixes: '0763 • 0764 • 0765 • 0766',
    accentBg: 'bg-amber-700',
    accentText: 'text-amber-800',
    accentBorder: 'border-amber-300',
    badgeBg: 'bg-amber-50',
  },
  {
    id: 'jtl',
    name: 'JTL',
    tagline: 'Jamii Telecom (Faiba 4G) airtime',
    prefixes: '0747 (Faiba 4G)',
    accentBg: 'bg-indigo-600',
    accentText: 'text-indigo-700',
    accentBorder: 'border-indigo-300',
    badgeBg: 'bg-indigo-50',
  },
];

const PRESET_AMOUNTS = [20, 50, 100, 200, 500, 1000];
const TOTAL_WAIT_SECONDS = 180;

type AirtimePageStage =
  | 'carriers'
  | 'form'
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
  const [amount, setAmount] = useState<string>('50');
  const [recipientPhone, setRecipientPhone] = useState<string>('');
  const [payerPhone, setPayerPhone] = useState<string>('');
  const [singlePhone, setSinglePhone] = useState<string>('');

  const [paybillNumber, setPaybillNumber] = useState<string>('1446558');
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

  // Instalipa / Instapay disbursement tracking
  const [airtimeStatus, setAirtimeStatus] = useState<string>('pending');
  const [airtimeDispatchRef, setAirtimeDispatchRef] = useState<string | null>(null);
  const [airtimeDispatchMessage, setAirtimeDispatchMessage] = useState<string>('');
  const [airtimeDispatchedAmount, setAirtimeDispatchedAmount] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    fetch(resolveApiUrl('/api/v1/mpesa/config'))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data?.config?.paybillNumber) {
          setPaybillNumber(String(data.config.paybillNumber));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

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
    setSelectedCarrier(carrier);
    if (carrier.id !== 'safaricom') {
      setSameNumberMode(false);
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
        mode: 'paybill',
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
    if (!orderId || stageRef.current !== 'stk_waiting') return false;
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

      if (stageRef.current !== 'stk_waiting') return false;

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
      const statusUrl = checkoutRequestId
        ? `/api/v1/payments/status/${encodeURIComponent(orderId)}?checkoutRequestId=${encodeURIComponent(checkoutRequestId)}`
        : `/api/v1/payments/status/${encodeURIComponent(orderId)}`;
      const stRes = await fetch(statusUrl, { headers: authHdrs });
      if (stageRef.current !== 'stk_waiting') return false;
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
          `/api/v1/payments/query-stk/${encodeURIComponent(checkoutRequestId)}?mode=paybill&orderId=${encodeURIComponent(orderId)}`,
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

  // Real-time M-Pesa + Instalipa callback polling while on circular spinner page
  useEffect(() => {
    if (stage !== 'stk_waiting' || !orderId) return;
    let isMounted = true;
    let pollCount = 0;

    const tick = async () => {
      if (!isMounted) return;
      pollCount += 1;
      const shouldQueryDaraja = pollCount >= 6 && pollCount % 5 === 0;
      await pollOnce(shouldQueryDaraja);
    };

    tick();
    const pollTimer = setInterval(tick, 2000);
    return () => {
      isMounted = false;
      clearInterval(pollTimer);
    };
  }, [stage, orderId, checkoutRequestId, liveGateway, activePaidAmount]);

  const formatCountdown = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const progressPercent = Math.min(
    100,
    Math.max(0, ((TOTAL_WAIT_SECONDS - countdown) / TOTAL_WAIT_SECONDS) * 100)
  );

  const isSafaricomCarrier = selectedCarrier?.id === 'safaricom';
  const effectiveSameNumberMode = isSafaricomCarrier && sameNumberMode;

  const handlePaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCarrier) {
      onShowToast('Please select a mobile network card first.');
      return;
    }

    if (sameNumberMode && !isSafaricomCarrier) {
      onShowToast('Buying airtime for self is only allowed for Safaricom. Please switch to Safaricom or enter a separate Safaricom paying number.');
      setSameNumberMode(false);
      return;
    }

    const numericAmount = Math.round(Number(amount));
    if (!Number.isFinite(numericAmount) || numericAmount < 1) {
      onShowToast('Please enter a valid airtime amount (minimum KSh 1).');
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

    setIsSubmitting(true);
    setFailureDetail('');
    setMpesaRef('');
    setAirtimeStatus('pending');
    setAirtimeDispatchRef(null);
    setAirtimeDispatchMessage('');
    setAirtimeDispatchedAmount(numericAmount);

    try {
      const createdId = await createOrder({
        customerType: user ? 'registered' : 'guest',
        userId: user?.uid || null,
        userEmail: user?.email || null,
        purchaseType: effectiveSameNumberMode ? 'self' : 'other',
        recipientPhone: cleanRec,
        payerPhone: cleanPay,
        paymentMethodType: 'paybill',
        accountReference: 'Airtime',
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
          paymentMethodType: 'paybill',
          accountReference: 'Airtime',
        }),
      });
      const stkData = await stkRes.json().catch(() => ({}));

      if (!stkRes.ok || stkData.success === false) {
        const errMsg = stkData.message || 'Unable to send M-Pesa Paybill STK Push for airtime.';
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
          mode: 'paybill',
          category: 'airtime',
          label: `${selectedCarrier.name} Airtime`,
          amount: numericAmount,
        });
      }
      setLiveGateway(Boolean(stkData.liveGateway));
      setActivePayerDisplay(cleanPay);
      setActiveRecipientDisplay(cleanRec);
      setActivePaidAmount(numericAmount);
      navigateToConfirmationPage(selectedCarrier);
      onShowToast(
        stkData.customerMessage ||
          `Paybill (${paybillNumber}) STK push sent to ${maskPhoneNumber(cleanPay)} • Account: Airtime.`
      );
    } catch (err: any) {
      onShowToast(err?.message || 'Failed to initiate airtime checkout.');
    } finally {
      setIsSubmitting(false);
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
  // PAGE 1: MOBILE NETWORK CARDS PAGE (Safaricom, Airtel, Telkom, Equitel, JTL)
  // ============================================================================
  if (stage === 'carriers' || !selectedCarrier) {
    return (
      <section className="py-6 sm:py-8 max-w-5xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div className="space-y-1">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white border border-gray-200 hover:bg-gray-50 text-xs font-bold text-gray-800 cursor-pointer transition-colors mb-2 min-h-[40px]"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Data Bundles</span>
            </button>
            <h1 className="text-2xl sm:text-3xl font-black text-gray-900 tracking-tight">
              Buy Instant Airtime
            </h1>
            <p className="text-sm text-gray-600 max-w-2xl">
              Choose your mobile network card below to open the airtime payment page. Payments settle via real M-Pesa Paybill{' '}
              <strong className="font-mono text-gray-900">{paybillNumber}</strong> (Account:{' '}
              <strong className="font-mono text-gray-900">Airtime</strong>).
            </p>
          </div>

          <div className="bg-white border border-gray-200 rounded-2xl px-4 py-3 shadow-2xs shrink-0 space-y-0.5 text-xs">
            <div className="text-gray-500 font-semibold">M-Pesa Paybill Channel</div>
            <div className="font-mono font-black text-gray-900 text-sm">
              Paybill: {paybillNumber} • Acc: Airtime
            </div>
          </div>
        </div>

        <div className="text-xs font-extrabold uppercase tracking-wider text-gray-500 mb-3">
          Select Mobile Network Card
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {AIRTIME_CARRIERS.map((carrier) => (
            <button
              key={carrier.id}
              type="button"
              onClick={() => navigateToCarrierForm(carrier)}
              className={`group text-left p-5 rounded-3xl bg-white border ${carrier.accentBorder} hover:ring-2 hover:ring-[#0a9f35] shadow-2xs hover:shadow-md transition-all cursor-pointer flex flex-col justify-between min-h-[164px]`}
            >
              <div className="flex items-center justify-between gap-3">
                <div
                  className={`w-12 h-12 rounded-2xl ${carrier.accentBg} text-white font-black text-base flex items-center justify-center shadow-xs`}
                >
                  {carrier.name.slice(0, 2).toUpperCase()}
                </div>
                <span className="inline-flex items-center gap-1 text-xs font-extrabold text-[#0a9f35] bg-emerald-50 border border-emerald-200 px-3 py-1 rounded-xl group-hover:bg-[#0a9f35] group-hover:text-white transition-colors">
                  <span>Open Page</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </span>
              </div>

              <div className="mt-4">
                <div className="font-black text-lg text-gray-900 leading-tight">
                  {carrier.name}
                </div>
                <div className="text-xs text-gray-600 mt-1 leading-snug">
                  {carrier.tagline}
                </div>
                <div className={`text-[11px] font-mono font-bold mt-2 ${carrier.accentText}`}>
                  {carrier.prefixes}
                </div>
              </div>
            </button>
          ))}
        </div>
      </section>
    );
  }

  // ============================================================================
  // PAGE 2: DEDICATED CARRIER AIRTIME FORM PAGE (Phone Number & Amount)
  // ============================================================================
  if (stage === 'form') {
    return (
      <section className="py-6 sm:py-8 max-w-3xl mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
          <button
            type="button"
            onClick={navigateToCarrierGrid}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white border border-gray-200 hover:bg-gray-50 text-xs font-bold text-gray-800 cursor-pointer transition-colors min-h-[40px]"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to Network Cards</span>
          </button>

          <div className="text-xs font-mono bg-white border border-gray-200 rounded-xl px-3.5 py-2 text-gray-800 font-bold">
            Paybill: <span className="text-[#0a9f35]">{paybillNumber}</span> • Account:{' '}
            <span className="text-[#0a9f35]">Airtime</span>
          </div>
        </div>

        <form
          onSubmit={handlePaySubmit}
          className="bg-white rounded-3xl border border-gray-200 shadow-sm overflow-hidden"
        >
          {/* Carrier Header */}
          <div className="px-5 sm:px-7 py-5 border-b border-gray-100 bg-gray-50/80 flex items-center gap-3.5">
            <div
              className={`w-12 h-12 rounded-2xl ${selectedCarrier.accentBg} text-white font-black text-base flex items-center justify-center shrink-0`}
            >
              {selectedCarrier.name.slice(0, 2).toUpperCase()}
            </div>
            <div>
              <h1 className="text-lg sm:text-xl font-black text-gray-900">
                {selectedCarrier.name} Airtime Top-Up
              </h1>
              <p className="text-xs text-gray-600">
                Enter your phone number and amount below, then click Request Payment to trigger your M-Pesa PIN prompt.
              </p>
            </div>
          </div>

          <div className="p-5 sm:p-7 space-y-6">
            {/* Radio Setup */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-extrabold uppercase tracking-wider text-gray-500">
                  1. Phone Number Setup
                </div>
                {!isSafaricomCarrier && (
                  <button
                    type="button"
                    onClick={() => navigateToCarrierForm(AIRTIME_CARRIERS[0])}
                    className="text-[11px] font-extrabold text-[#0a9f35] hover:underline cursor-pointer"
                  >
                    Switch to Safaricom for Self Purchase →
                  </button>
                )}
              </div>
              <div className="grid grid-cols-1 gap-2.5" role="radiogroup" aria-label="Airtime Phone Setup">
                <label
                  className={`flex items-center gap-3 p-3.5 rounded-2xl border cursor-pointer transition-all min-h-[52px] ${
                    !effectiveSameNumberMode
                      ? 'bg-emerald-50/70 border-[#0a9f35] text-gray-900'
                      : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  <input
                    type="radio"
                    name="airtimePhoneMode"
                    checked={!effectiveSameNumberMode}
                    onChange={() => setSameNumberMode(false)}
                    className="w-4 h-4 accent-[#0a9f35] shrink-0"
                  />
                  <span className="text-xs sm:text-sm font-bold leading-snug">
                    Enter different receiving &amp; paying phone numbers (Pay with Safaricom number)
                  </span>
                </label>

                <label
                  className={`flex items-center justify-between gap-3 p-3.5 rounded-2xl border transition-all min-h-[52px] ${
                    !isSafaricomCarrier
                      ? 'bg-gray-50 border-gray-200 text-gray-400 cursor-not-allowed opacity-75'
                      : effectiveSameNumberMode
                      ? 'bg-emerald-50/70 border-[#0a9f35] text-gray-900 cursor-pointer'
                      : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50 cursor-pointer'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <input
                      type="radio"
                      name="airtimePhoneMode"
                      disabled={!isSafaricomCarrier}
                      checked={effectiveSameNumberMode}
                      onChange={() => {
                        if (!isSafaricomCarrier) return;
                        setSameNumberMode(true);
                        if (!singlePhone && (recipientPhone || payerPhone)) {
                          setSinglePhone(payerPhone || recipientPhone);
                        }
                      }}
                      className="w-4 h-4 accent-[#0a9f35] shrink-0"
                    />
                    <span className="text-xs sm:text-sm font-bold leading-snug">
                      Phone number that makes payments is the phone number that receives airtime (For Self)
                    </span>
                  </div>
                  <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 shrink-0">
                    Safaricom Only
                  </span>
                </label>
              </div>
              {!isSafaricomCarrier && (
                <p className="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                  Buying airtime for self is only available on <strong>Safaricom</strong>. For {selectedCarrier.name}, enter the {selectedCarrier.name} receiving number and a <strong>Safaricom M-Pesa number</strong> to make payment.
                </p>
              )}
            </div>

            {/* Amount */}
            <div className="space-y-2.5">
              <label htmlFor="airtime-amount" className="block text-xs font-extrabold uppercase tracking-wider text-gray-500">
                2. Amount (KSh)
              </label>
              <div className="flex flex-wrap gap-2">
                {PRESET_AMOUNTS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setAmount(String(preset))}
                    className={`px-3.5 py-2 rounded-xl text-xs font-extrabold border transition-colors cursor-pointer min-h-[40px] ${
                      Number(amount) === preset
                        ? 'bg-gray-900 text-white border-gray-900'
                        : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100'
                    }`}
                  >
                    KSh {preset.toLocaleString()}
                  </button>
                ))}
              </div>
              <input
                id="airtime-amount"
                type="number"
                min={1}
                step={1}
                required
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="Enter airtime amount in KSh (e.g. 100)"
                className="w-full px-4 py-3 rounded-2xl border border-gray-300 text-base font-black text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
              />
            </div>

            {/* Phone Inputs: 1 Safaricom field when buying for self, 2 fields (recipient + Safaricom payer) otherwise */}
            {effectiveSameNumberMode ? (
              <div className="space-y-1.5">
                <label htmlFor="airtime-single-phone" className="block text-xs font-extrabold uppercase tracking-wider text-gray-500">
                  3. Safaricom Phone Number (Receives Airtime &amp; M-Pesa STK Push)
                </label>
                <div className="relative">
                  <PhoneCall className="w-4 h-4 text-gray-400 absolute left-3.5 top-3.5" />
                  <input
                    id="airtime-single-phone"
                    type="tel"
                    required
                    value={singlePhone}
                    onChange={(e) => setSinglePhone(e.target.value)}
                    placeholder="Safaricom number e.g. 0712345678 or 0112345678"
                    className="w-full pl-10 pr-4 py-3 rounded-2xl border border-gray-300 text-sm font-bold text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                  />
                </div>
                {isValidKenyanPhone(singlePhone) && !isSafaricomPhone(singlePhone) && (
                  <p className="text-[11px] font-bold text-red-600">
                    Only Safaricom numbers are allowed when buying airtime for self (e.g. 070x, 071x, 072x, 079x, 011x).
                  </p>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="airtime-recipient-phone" className="block text-xs font-extrabold uppercase tracking-wider text-gray-500">
                    3. Phone Number to Receive Airtime ({selectedCarrier.name})
                  </label>
                  <div className="relative">
                    <Send className="w-4 h-4 text-emerald-600 absolute left-3.5 top-3.5" />
                    <input
                      id="airtime-recipient-phone"
                      type="tel"
                      required
                      value={recipientPhone}
                      onChange={(e) => setRecipientPhone(e.target.value)}
                      placeholder={`${selectedCarrier.name} line (e.g. 07...)`}
                      className="w-full pl-10 pr-4 py-3 rounded-2xl border border-gray-300 text-sm font-bold text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="airtime-payer-phone" className="block text-xs font-extrabold uppercase tracking-wider text-gray-500">
                    4. Safaricom Number to Make Payment (M-Pesa STK)
                  </label>
                  <div className="relative">
                    <Smartphone className="w-4 h-4 text-sky-600 absolute left-3.5 top-3.5" />
                    <input
                      id="airtime-payer-phone"
                      type="tel"
                      required
                      value={payerPhone}
                      onChange={(e) => setPayerPhone(e.target.value)}
                      placeholder="Safaricom number e.g. 0712345678"
                      className="w-full pl-10 pr-4 py-3 rounded-2xl border border-gray-300 text-sm font-bold text-gray-900 focus:outline-none focus:border-[#0a9f35] focus:ring-2 focus:ring-emerald-100"
                    />
                  </div>
                  {isValidKenyanPhone(payerPhone) && !isSafaricomPhone(payerPhone) && (
                    <p className="text-[11px] font-bold text-red-600">
                      Number making payments must be a Safaricom M-Pesa number (e.g. 070x, 071x, 072x, 079x, 011x).
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Paybill Summary + Request Payment Button */}
            <div className="pt-3 border-t border-gray-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="text-xs text-gray-600 space-y-0.5">
                <div>
                  Paybill <strong className="font-mono text-gray-900">{paybillNumber}</strong> • Account Number{' '}
                  <strong className="font-mono text-gray-900">Airtime</strong>
                </div>
                <div>
                  You will be directed to the live M-Pesa confirmation page after requesting payment.
                </div>
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full sm:w-auto px-7 py-3.5 rounded-2xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-black text-sm shadow-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60 min-h-[48px]"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Requesting M-Pesa STK...</span>
                  </>
                ) : (
                  <>
                    <Radio className="w-4 h-4" />
                    <span>
                      Request Payment • KSh {Math.max(0, Math.round(Number(amount) || 0)).toLocaleString()}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </form>
      </section>
    );
  }

  // ============================================================================
  // PAGE 3: DEDICATED CIRCULAR SPINNER CONFIRMATION PAGE (Backend Verification)
  // ============================================================================
  if (stage === 'stk_waiting') {
    return (
      <section className="py-8 sm:py-12 max-w-xl mx-auto">
        <div className="bg-white rounded-3xl border border-gray-200 shadow-lg p-6 sm:p-9 text-center space-y-6">
          {/* True Circular Spinner */}
          <div className="flex flex-col items-center justify-center gap-3 pt-2">
            <div className="relative w-24 h-24 flex items-center justify-center">
              <div
                className="w-24 h-24 rounded-full border-[5px] border-emerald-100 border-t-[#0a9f35] border-r-[#0a9f35] animate-spin"
                role="progressbar"
                aria-label="Confirming real M-Pesa payment with backend"
              />
              <div className="absolute inset-0 flex items-center justify-center">
                <span className="font-mono text-xs font-black text-[#0a9f35]">
                  {formatCountdown(countdown)}
                </span>
              </div>
            </div>

            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-[#0a9f35] text-[11px] font-black uppercase tracking-wider">
              <span className="w-2 h-2 rounded-full bg-[#0a9f35] animate-pulse" />
              Confirming Real Payment from Backend
            </span>
          </div>

          <div className="space-y-1.5">
            <h1 className="text-xl sm:text-2xl font-black text-gray-900">
              Enter Your M-Pesa PIN on Phone
            </h1>
            <p className="text-sm text-gray-600 leading-relaxed">
              An M-Pesa Paybill prompt was sent to{' '}
              <strong className="font-mono text-gray-900">{maskPhoneNumber(activePayerDisplay)}</strong> for{' '}
              <strong className="text-gray-900">KSh {activePaidAmount.toLocaleString()}</strong> (
              {selectedCarrier.name} Airtime to{' '}
              <strong className="font-mono text-gray-900">{maskPhoneNumber(activeRecipientDisplay)}</strong>).
            </p>
            <p className="text-xs text-gray-500">
              Waiting for Safaricom M-Pesa callback confirmation before issuing Instalipa airtime.
            </p>
          </div>

          {isOffline && (
            <div className="bg-amber-50 border border-amber-300 rounded-2xl px-4 py-3 text-xs font-semibold text-amber-900">
              Internet connection interrupted. As soon as your connection returns, we will automatically check Safaricom servers and complete your airtime if paid.
            </div>
          )}

          {/* Real-Time Progress Bar */}
          <div className="w-full bg-gray-100 h-2 rounded-full overflow-hidden">
            <div
              className="h-full bg-[#0a9f35] transition-all duration-700"
              style={{ width: `${Math.max(4, 100 - progressPercent)}%` }}
            />
          </div>

          <div className="bg-gray-50 rounded-2xl border border-gray-200 p-4 text-xs space-y-2 text-left">
            <div className="flex justify-between">
              <span className="text-gray-500">Network</span>
              <span className="font-black text-gray-900">{selectedCarrier.name} Airtime</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Paybill Number</span>
              <span className="font-mono font-black text-gray-900">{paybillNumber}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Account Number</span>
              <span className="font-mono font-black text-[#0a9f35]">Airtime</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Amount</span>
              <span className="font-black text-gray-900">KSh {activePaidAmount.toLocaleString()}</span>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5 justify-center pt-1">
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
              className="inline-flex items-center justify-center gap-1.5 px-5 py-2.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-xs font-extrabold text-[#0a9f35] cursor-pointer min-h-[44px] disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isCheckingNow ? 'animate-spin' : ''}`} />
              <span>{isCheckingNow ? 'Checking Backend...' : 'I Have Entered PIN — Check Status'}</span>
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
              className="px-5 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-xs font-bold text-gray-700 cursor-pointer min-h-[44px]"
            >
              Cancel Payment Request
            </button>
          </div>
        </div>
      </section>
    );
  }

  // ============================================================================
  // PAGE 4A: COMPLETED RECEIPT PAGE
  // ============================================================================
  if (stage === 'completed') {
    return (
      <section className="py-8 sm:py-10 max-w-xl mx-auto">
        <div className="bg-white rounded-3xl border border-emerald-200 shadow-sm p-6 sm:p-8 space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-emerald-100 text-[#0a9f35] flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-7 h-7" />
            </div>
            <div>
              <h2 className="text-xl font-black text-gray-900">Airtime Payment Confirmed</h2>
              <p className="text-xs text-gray-600">
                M-Pesa Paybill payment verified and Instalipa airtime instructions triggered.
              </p>
            </div>
          </div>

          <div className="bg-gray-50 rounded-2xl border border-gray-200 p-4 space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-gray-500">Order ID (M-Pesa Code)</span>
              <div className="flex items-center gap-1.5">
                <span className="font-mono font-black text-gray-900 text-sm">{orderId || mpesaRef}</span>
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
              <span className="font-bold text-gray-900">{selectedCarrier.name} Airtime</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Amount Paid &amp; Instructed</span>
              <span className="font-black text-[#0a9f35]">
                KSh {(airtimeDispatchedAmount || activePaidAmount).toLocaleString()}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Recipient Phone</span>
              <span className="font-mono font-bold text-gray-900">{maskPhoneNumber(activeRecipientDisplay)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Payment Channel</span>
              <span className="font-mono font-bold text-gray-800">Paybill {paybillNumber} • Acc: Airtime</span>
            </div>
            <div className="pt-2 border-t border-gray-200 flex items-center justify-between">
              <span className="text-gray-500 flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-[#0a9f35]" />
                <span>Instalipa / Instapay Status</span>
              </span>
              <span
                className={`font-black uppercase px-2 py-0.5 rounded text-[10px] ${
                  airtimeStatus === 'dispatched'
                    ? 'bg-emerald-100 text-emerald-800'
                    : airtimeStatus === 'failed'
                    ? 'bg-red-100 text-red-800'
                    : 'bg-amber-100 text-amber-800'
                }`}
              >
                {airtimeStatus}
              </span>
            </div>
            {airtimeDispatchRef && (
              <div className="flex justify-between">
                <span className="text-gray-500">Instalipa Dispatch Ref</span>
                <span className="font-mono font-bold text-gray-900">{airtimeDispatchRef}</span>
              </div>
            )}
            {airtimeDispatchMessage && (
              <div className="text-[11px] text-gray-700 bg-white border border-gray-200 rounded-xl p-2.5 mt-1">
                {airtimeDispatchMessage}
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <button
              type="button"
              onClick={navigateToCarrierGrid}
              className="flex-1 py-3 px-4 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white font-black text-xs cursor-pointer min-h-[44px]"
            >
              Buy More Airtime
            </button>
            <button
              type="button"
              onClick={onBack}
              className="flex-1 py-3 px-4 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold text-xs cursor-pointer min-h-[44px]"
            >
              Back to Bundles
            </button>
          </div>
        </div>
      </section>
    );
  }

  // ============================================================================
  // PAGE 4B: CANCELLED / INSUFFICIENT FUNDS / TIMEOUT PAGE
  // ============================================================================
  return (
    <section className="py-8 sm:py-10 max-w-xl mx-auto">
      <div className="bg-white rounded-3xl border border-amber-200 shadow-sm p-6 sm:p-8 text-center space-y-4">
        <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-50 text-amber-700 border border-amber-200 flex items-center justify-center">
          <AlertTriangle className="w-6 h-6" />
        </div>
        <h2 className="text-lg font-black text-gray-900">
          {stage === 'insufficient_funds'
            ? 'Insufficient M-Pesa Balance'
            : stage === 'timeout'
            ? 'Confirmation Timed Out'
            : 'Payment Cancelled'}
        </h2>
        <p className="text-xs text-gray-600 leading-relaxed">
          {failureDetail || 'Payment was not completed. No airtime was deducted or sent.'}
        </p>
        {isOffline && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-[11px] font-semibold text-amber-900">
            Waiting for internet reconnection to re-verify your payment with Safaricom servers.
          </div>
        )}
        <div className="flex flex-wrap gap-2.5 justify-center pt-1">
          {checkoutRequestId && (
            <button
              type="button"
              disabled={isCheckingNow}
              onClick={() => reconcileAirtimeWithSafaricomNow(false)}
              className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-[#0a9f35] hover:bg-[#087e2a] text-white text-xs font-black cursor-pointer min-h-[44px] disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isCheckingNow ? 'animate-spin' : ''}`} />
              <span>{isCheckingNow ? 'Checking Safaricom...' : 'Already Paid? Check Safaricom Status'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={resetToForm}
            className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-black cursor-pointer min-h-[44px]"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Try Again</span>
          </button>
          <button
            type="button"
            onClick={navigateToCarrierGrid}
            className="px-5 py-2.5 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-800 text-xs font-bold cursor-pointer min-h-[44px]"
          >
            Choose Another Network
          </button>
        </div>
      </div>
    </section>
  );
};
