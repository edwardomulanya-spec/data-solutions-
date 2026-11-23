import React, { useState, useEffect } from 'react';
import { Bundle, OrderStatus } from '../types';
import { useAuth } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { apiCreateManualPayment, apiGetOrder, getBackendAuthHeaders } from '../lib/backendApi';
import {
  X,
  Smartphone,
  CheckCircle2,
  Clock,
  RefreshCw,
  Copy,
  Loader2,
} from 'lucide-react';
import { checkProductAvailability } from '../lib/productAvailability';
import { maskPhoneNumber, maskPhoneNumbersInText } from '../lib/maskUtils';
import {
  cleanKenyanPhone,
  isValidKenyanPhone,
  isSafaricomPhone,
  isSafaricomBundle,
} from '../lib/phoneUtils';

const REMEMBER_SELF_ENABLED_KEY = 'vidziko_remember_self_enabled';
const REMEMBER_SELF_PHONE_KEY = 'vidziko_remember_self_phone';
const REMEMBER_PAYER_ENABLED_KEY = 'vidziko_remember_payer_enabled';
const REMEMBER_PAYER_PHONE_KEY = 'vidziko_remember_payer_phone';

function readRememberedPhone(enabledKey: string, valueKey: string): { enabled: boolean; phone: string } {
  try {
    const enabled = localStorage.getItem(enabledKey) === 'true';
    const phone = enabled ? localStorage.getItem(valueKey) || '' : '';
    return { enabled, phone };
  } catch {
    return { enabled: false, phone: '' };
  }
}

function writeRememberedPhone(enabledKey: string, valueKey: string, enabled: boolean, phone: string) {
  try {
    if (enabled) {
      localStorage.setItem(enabledKey, 'true');
      localStorage.setItem(valueKey, phone);
    } else {
      localStorage.removeItem(enabledKey);
      localStorage.removeItem(valueKey);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

interface PurchaseModalProps {
  bundle: Bundle | null;
  initialMode?: 'self' | 'other';
  onClose: () => void;
  onShowToast: (msg: string) => void;
}

export const PurchaseModal: React.FC<PurchaseModalProps> = ({
  bundle,
  initialMode = 'self',
  onClose,
  onShowToast,
}) => {
  const { user } = useAuth();
  const { createOrder, updateOrderStatus, promoteOrderId, currentStore } = useData();

  const [purchaseType, setPurchaseType] = useState<'self' | 'other'>(initialMode);
  const [rememberSelfPhone, setRememberSelfPhone] = useState<boolean>(
    () => readRememberedPhone(REMEMBER_SELF_ENABLED_KEY, REMEMBER_SELF_PHONE_KEY).enabled
  );
  const [selfPhone, setSelfPhone] = useState<string>(
    () => readRememberedPhone(REMEMBER_SELF_ENABLED_KEY, REMEMBER_SELF_PHONE_KEY).phone
  );
  const [recipientPhone, setRecipientPhone] = useState('');
  const [rememberPayerPhone, setRememberPayerPhone] = useState<boolean>(
    () => readRememberedPhone(REMEMBER_PAYER_ENABLED_KEY, REMEMBER_PAYER_PHONE_KEY).enabled
  );
  const [payerPhone, setPayerPhone] = useState<string>(
    () => readRememberedPhone(REMEMBER_PAYER_ENABLED_KEY, REMEMBER_PAYER_PHONE_KEY).phone
  );
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Order stages: input, stk_waiting (3 minutes countdown), manual_pending, insufficient_funds, cancelled, completed, timeout
  const [orderStage, setOrderStage] = useState<
    'input' | 'stk_waiting' | 'manual_pending' | 'insufficient_funds' | 'cancelled' | 'completed' | 'timeout'
  >('input');
  const [createdOrderId, setCreatedOrderId] = useState<string | null>(null);
  const [mpesaReceiptNo, setMpesaReceiptNo] = useState<string>('');
  const [failureDetail, setFailureDetail] = useState<string>('');
  const [activeCheckoutRequestId, setActiveCheckoutRequestId] = useState<string>('');
  const [activeLiveGateway, setActiveLiveGateway] = useState<boolean>(false);
  const [activePaymentMethodType, setActivePaymentMethodType] = useState<'till' | 'paybill'>(initialMode === 'other' ? 'paybill' : 'till');
  const [activeAccountReference, setActiveAccountReference] = useState<string>('');
  const [tillDisplayNumber, setTillDisplayNumber] = useState<string>('4979027');
  const [paybillDisplayNumber, setPaybillDisplayNumber] = useState<string>('1446558');
  const [manualPaymentInfo, setManualPaymentInfo] = useState<{
    paymentId: string;
    paymentMethod: string;
    paybillNumber: string | null;
    tillNumber: string | null;
    accountReference: string | null;
    exactAmount: number;
    instructions: string[];
  } | null>(null);

  // 3 Minutes (180 seconds) countdown timer
  const TOTAL_WAIT_SECONDS = 180;
  const [stkCountdown, setStkCountdown] = useState<number>(TOTAL_WAIT_SECONDS);
  const [activePayerPhone, setActivePayerPhone] = useState<string>('');

  // Fetch Till (4979027) & Paybill (1446558) numbers configured via Vercel environment variables
  useEffect(() => {
    let active = true;
    fetch('/api/v1/mpesa/config')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data?.config) return;
        if (data.config.tillNumber) setTillDisplayNumber(String(data.config.tillNumber));
        if (data.config.paybillNumber) setPaybillDisplayNumber(String(data.config.paybillNumber));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Sync mode whenever initialMode or bundle changes, and reload remembered phone state cleanly
  useEffect(() => {
    if (initialMode) {
      setPurchaseType(initialMode);
    }
    setOrderStage('input');
    setCreatedOrderId(null);
    setFailureDetail('');
    setMpesaReceiptNo('');
    setActiveCheckoutRequestId('');

    const savedSelf = readRememberedPhone(REMEMBER_SELF_ENABLED_KEY, REMEMBER_SELF_PHONE_KEY);
    setRememberSelfPhone(savedSelf.enabled);
    setSelfPhone(savedSelf.phone);

    const savedPayer = readRememberedPhone(REMEMBER_PAYER_ENABLED_KEY, REMEMBER_PAYER_PHONE_KEY);
    setRememberPayerPhone(savedPayer.enabled);
    setPayerPhone(savedPayer.phone);
  }, [initialMode, bundle?.id]);

  // Format seconds to MM:SS string
  const formatCountdown = (totalSecs: number) => {
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  // Progress percentage (0% to 100% over 180 seconds)
  const progressPercent = Math.min(
    100,
    Math.max(0, ((TOTAL_WAIT_SECONDS - stkCountdown) / TOTAL_WAIT_SECONDS) * 100)
  );

  // 3-Minute STK Countdown Timer
  useEffect(() => {
    if (orderStage !== 'stk_waiting') return;

    let timedOut = false;
    const deadlineMs = Date.now() + TOTAL_WAIT_SECONDS * 1000;
    setStkCountdown(TOTAL_WAIT_SECONDS);

    const interval = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
      setStkCountdown(remaining);
      if (remaining <= 0 && !timedOut) {
        timedOut = true;
        clearInterval(interval);
        setFailureDetail('Payment has been cancelled (3-minute M-Pesa confirmation window expired).');
        setOrderStage('timeout');
        if (createdOrderId) {
          updateOrderStatus(
            createdOrderId,
            'cancelled',
            undefined,
            'Payment has been cancelled (timed out after 3 minutes without M-Pesa callback)'
          ).catch(() => {});
        }
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [orderStage, createdOrderId]);

  // Real-time Payment Status Polling (Callback-Authoritative: Backend/SQLite -> Frontend)
  useEffect(() => {
    if ((orderStage !== 'stk_waiting' && orderStage !== 'manual_pending') || !createdOrderId) return;

    let isMounted = true;
    let pollCount = 0;

    const checkOrderAndPaymentStatus = async () => {
      pollCount += 1;
      try {
        // 1. Fetch persisted order status from Database via Backend (/api/v1/orders/:id)
        const orderSnap = await apiGetOrder<{
          status?: OrderStatus;
          mpesaRef?: string;
          failureMessage?: string;
          callbackConfirmed?: boolean;
        }>(createdOrderId, activeCheckoutRequestId || undefined).catch(() => null);

        if (isMounted && orderSnap?.exists && orderSnap.order) {
          const ordStatus = orderSnap.order.status;
          if (ordStatus === 'completed' && orderSnap.order.mpesaRef) {
            const realOrderId = orderSnap.order.id || orderSnap.order.mpesaRef;
            setMpesaReceiptNo(orderSnap.order.mpesaRef);
            setCreatedOrderId(realOrderId);
            promoteOrderId(createdOrderId, realOrderId, {
              mpesaRef: orderSnap.order.mpesaRef,
              status: 'completed',
              callbackConfirmed: true,
            });
            setOrderStage('completed');
            return;
          } else if (ordStatus === 'insufficient_funds') {
            setFailureDetail(
              maskPhoneNumbersInText(orderSnap.order.failureMessage || 'Insufficient funds in M-Pesa account.')
            );
            setOrderStage('insufficient_funds');
            return;
          } else if (ordStatus === 'cancelled' || ordStatus === 'failed') {
            const cancelMsg = maskPhoneNumbersInText(
              orderSnap.order.failureMessage || 'Payment has been cancelled.'
            );
            setFailureDetail(cancelMsg);
            onShowToast(cancelMsg);
            setOrderStage('cancelled');
            return;
          }
        }

        // 2. Active Server Payment Status Polling (/api/v1/payments/status/:orderId)
        const authHdrs = await getBackendAuthHeaders();
        const statusUrl = activeCheckoutRequestId
          ? `/api/v1/payments/status/${createdOrderId}?checkoutRequestId=${encodeURIComponent(activeCheckoutRequestId)}`
          : `/api/v1/payments/status/${createdOrderId}`;
        const res = await fetch(statusUrl, {
          headers: authHdrs,
        });
        if (res.ok) {
          const data = await res.json().catch(() => ({}));

          if (data.status === 'completed' && data.callbackConfirmed && data.mpesaRef) {
            if (isMounted) {
              const realOrderId = data.orderId || data.mpesaRef;
              setMpesaReceiptNo(data.mpesaRef);
              setCreatedOrderId(realOrderId);
              promoteOrderId(createdOrderId, realOrderId, {
                mpesaRef: data.mpesaRef,
                status: 'completed',
                callbackConfirmed: true,
              });
              setOrderStage('completed');
              onShowToast(`Payment confirmed via M-Pesa callback (${data.mpesaRef})! ${bundle?.name || 'Package'} activated.`);
              return;
            }
          } else if (data.status === 'insufficient_funds') {
            if (isMounted) {
              const insMsg = maskPhoneNumbersInText(data.failureMessage || 'Insufficient funds in M-Pesa account.');
              setFailureDetail(insMsg);
              updateOrderStatus(createdOrderId, 'insufficient_funds', undefined, insMsg).catch(() => {});
              setOrderStage('insufficient_funds');
              return;
            }
          } else if (data.status === 'cancelled' || data.status === 'failed') {
            if (isMounted) {
              const isExplicitCancel = data.status === 'cancelled';
              const failMsg = maskPhoneNumbersInText(
                data.failureMessage ||
                  (isExplicitCancel ? 'Payment has been cancelled.' : 'Payment could not be completed.')
              );
              setFailureDetail(failMsg);
              if (isExplicitCancel) {
                updateOrderStatus(createdOrderId, 'cancelled', undefined, failMsg).catch(() => {});
              }
              onShowToast(failMsg);
              setOrderStage('cancelled');
              return;
            }
          }
        }

        // 3. Delayed backup Daraja STK Query after 24s (every 12s) — never cancels while user is entering PIN;
        // completion is confirmed exclusively by Daraja Callback.
        if (activeLiveGateway && activeCheckoutRequestId && pollCount >= 12 && pollCount % 6 === 0) {
          const qRes = await fetch(
            `/api/v1/payments/query-stk/${encodeURIComponent(activeCheckoutRequestId)}?mode=${activePaymentMethodType}&orderId=${encodeURIComponent(createdOrderId)}`,
            { headers: authHdrs }
          );
          if (qRes.ok) {
            const qData = await qRes.json().catch(() => ({}));
            if (qData.liveQuery && isMounted) {
              if (qData.normalizedStatus === 'completed' && qData.callbackConfirmed && qData.mpesaRef) {
                const realOrderId = qData.orderId || qData.mpesaRef;
                setMpesaReceiptNo(qData.mpesaRef);
                setCreatedOrderId(realOrderId);
                promoteOrderId(createdOrderId, realOrderId, {
                  mpesaRef: qData.mpesaRef,
                  status: 'completed',
                  callbackConfirmed: true,
                });
                setOrderStage('completed');
                onShowToast(`Payment confirmed via M-Pesa callback (${qData.mpesaRef})! ${bundle?.name || 'Package'} activated.`);
              } else if (qData.normalizedStatus === 'insufficient_funds') {
                const insMsg = maskPhoneNumbersInText(qData.failureMessage || 'Insufficient funds in M-Pesa account.');
                setFailureDetail(insMsg);
                updateOrderStatus(createdOrderId, 'insufficient_funds', undefined, insMsg).catch(() => {});
                setOrderStage('insufficient_funds');
              } else if (qData.normalizedStatus === 'cancelled') {
                const failMsg = maskPhoneNumbersInText(
                  qData.failureMessage || 'Payment has been cancelled.'
                );
                setFailureDetail(failMsg);
                updateOrderStatus(createdOrderId, 'cancelled', undefined, failMsg).catch(() => {});
                onShowToast(failMsg);
                setOrderStage('cancelled');
              }
            }
          }
        }
      } catch {
        // Polling network tolerance
      }
    };

    checkOrderAndPaymentStatus();
    const pollInterval = setInterval(checkOrderAndPaymentStatus, 2000);

    return () => {
      isMounted = false;
      clearInterval(pollInterval);
    };
  }, [orderStage, createdOrderId, activeLiveGateway, activeCheckoutRequestId, activePaymentMethodType]);

  if (!bundle) return null;

  const finalPrice = bundle.price;
  const bundleSupportsSelfSafaricom = isSafaricomBundle(bundle);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!bundle) return;

    // Check product availability time
    const availability = checkProductAvailability(bundle);
    if (!availability.isAvailable) {
      onShowToast(availability.reason || 'This product availability time has ended. It can no longer be purchased.');
      return;
    }

    if (purchaseType === 'self' && !bundleSupportsSelfSafaricom) {
      onShowToast(`Pay for Self is only available for Safaricom offers. Switch to "Gift a Friend" to send ${bundle.networkName || 'this'} offer using a Safaricom M-Pesa number.`);
      return;
    }

    let targetRecipient = '';
    let targetPayer = '';

    if (purchaseType === 'self') {
      targetRecipient = cleanKenyanPhone(selfPhone);
      targetPayer = targetRecipient;
      if (!isSafaricomPhone(targetRecipient)) {
        onShowToast('Pay for Self offers only support Safaricom phone numbers (e.g. 070x, 071x, 072x, 079x, 011x).');
        return;
      }
    } else {
      targetRecipient = cleanKenyanPhone(recipientPhone);
      targetPayer = cleanKenyanPhone(payerPhone);
      if (!isValidKenyanPhone(targetRecipient)) {
        onShowToast('Please enter a valid Kenyan phone number to receive the offer (e.g. 07******78 or 01******45)');
        return;
      }
      if (!isSafaricomPhone(targetPayer)) {
        onShowToast('The number making payment must be a Safaricom M-Pesa number (e.g. 070x, 071x, 072x, 079x, 011x).');
        return;
      }
    }

    if (purchaseType === 'self') {
      writeRememberedPhone(REMEMBER_SELF_ENABLED_KEY, REMEMBER_SELF_PHONE_KEY, rememberSelfPhone, selfPhone.trim());
    } else {
      writeRememberedPhone(REMEMBER_PAYER_ENABLED_KEY, REMEMBER_PAYER_PHONE_KEY, rememberPayerPhone, payerPhone.trim());
    }

    const paymentMethodType: 'till' | 'paybill' = purchaseType === 'other' ? 'paybill' : 'till';
    const accountRefToSend: string | null = paymentMethodType === 'paybill' ? targetRecipient : null;

    setActivePayerPhone(targetPayer);
    setActivePaymentMethodType(paymentMethodType);
    setActiveAccountReference(accountRefToSend || '');
    setFailureDetail('');
    setMpesaReceiptNo('');
    setIsSubmitting(true);

    try {
      // 1. Create order in Firestore
      const orderId = await createOrder({
        customerType: user ? 'registered' : 'guest',
        userId: user?.uid || null,
        userEmail: user?.email || null,
        purchaseType,
        recipientPhone: targetRecipient,
        payerPhone: targetPayer,
        paymentMethodType,
        accountReference: accountRefToSend,
        bundleId: bundle.id,
        bundleName: bundle.name,
        network: bundle.networkName || bundle.offerCategory || 'offer',
        category: bundle.category,
        amount: finalPrice,
        referralCode: null,
        discountAmount: 0,
        storeId: bundle.storeId || currentStore?.id || null,
        storeName: bundle.storeId ? (currentStore?.name || null) : null,
      });

      setCreatedOrderId(orderId);

      // 2. Dispatch real STK push to backend server (Till for Buy Now, Paybill with recipient AccountRef for Gift a Friend)
      const stkHeaders = await getBackendAuthHeaders();
      const stkRes = await fetch('/api/v1/payments/stk-push', {
        method: 'POST',
        headers: stkHeaders,
        body: JSON.stringify({
          orderId,
          amount: finalPrice,
          payerPhone: targetPayer,
          recipientPhone: targetRecipient,
          bundleName: bundle.name,
          network: bundle.networkName,
          purchaseType,
          paymentMethodType,
          accountReference: accountRefToSend,
        }),
      });
      const stkData = await stkRes.json().catch(() => ({}));

      if (!stkRes.ok || stkData.success === false) {
        const errMsg = stkData.message || 'Unable to dispatch real M-Pesa STK push prompt. Check Vercel environment keys and try again.';
        await updateOrderStatus(orderId, 'failed', undefined, errMsg).catch(() => {});
        onShowToast(errMsg);
        return;
      }

      if (stkData.checkoutRequestId) {
        setActiveCheckoutRequestId(stkData.checkoutRequestId);
      }
      setActiveLiveGateway(Boolean(stkData.liveGateway));
      setActiveAccountReference(stkData.accountReference ? String(stkData.accountReference) : '');
      onShowToast(stkData.customerMessage || `STK push prompt sent to ${maskPhoneNumber(targetPayer)}`);
      setOrderStage('stk_waiting');
    } catch (err: any) {
      console.error('Failed to initiate order STK push:', err);
      onShowToast('Error initiating M-Pesa STK Push: ' + (err.message || 'Please try again'));
    } finally {
      setIsSubmitting(false);
    }
  };

  // Re-trigger real STK push
  const handleRetrySTK = async () => {
    if (!createdOrderId) return;
    setIsSubmitting(true);
    setFailureDetail('');
    try {
      await updateOrderStatus(createdOrderId, 'pending');

      const retryMode: 'till' | 'paybill' = purchaseType === 'other' ? 'paybill' : 'till';
      const retryRecipient = purchaseType === 'self' ? activePayerPhone : cleanKenyanPhone(recipientPhone);
      const retryAccountRef: string | null = retryMode === 'paybill' ? retryRecipient : null;

      const retryHeaders = await getBackendAuthHeaders();
      const retryRes = await fetch('/api/v1/payments/stk-push', {
        method: 'POST',
        headers: retryHeaders,
        body: JSON.stringify({
          orderId: createdOrderId,
          amount: finalPrice,
          payerPhone: activePayerPhone,
          recipientPhone: retryRecipient,
          bundleName: bundle.name,
          network: bundle.networkName,
          purchaseType,
          paymentMethodType: retryMode,
          accountReference: retryAccountRef,
        }),
      });
      const retryData = await retryRes.json().catch(() => ({}));
      if (!retryRes.ok || retryData.success === false) {
        const errMsg = retryData.message || 'Unable to resend M-Pesa STK push prompt.';
        onShowToast(errMsg);
        return;
      }

      if (retryData.checkoutRequestId) {
        setActiveCheckoutRequestId(retryData.checkoutRequestId);
      }
      setActiveLiveGateway(Boolean(retryData.liveGateway));
      setActivePaymentMethodType(retryMode);
      setActiveAccountReference(retryData.accountReference ? String(retryData.accountReference) : (retryAccountRef || ''));

      setStkCountdown(TOTAL_WAIT_SECONDS);
      setOrderStage('stk_waiting');
      onShowToast(retryData.customerMessage || `New STK Push prompt sent to ${maskPhoneNumber(activePayerPhone)}!`);
    } catch (err: any) {
      onShowToast('Retry error: ' + err.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleManualPaybill = async () => {
    if (!bundle) return;
    const availability = checkProductAvailability(bundle);
    if (!availability.isAvailable) {
      onShowToast(availability.reason || 'This product is no longer available.');
      return;
    }

    let targetRecipient = '';
    let targetPayer = '';
    if (purchaseType === 'self') {
      targetRecipient = cleanKenyanPhone(selfPhone);
      targetPayer = targetRecipient;
      if (!isSafaricomPhone(targetRecipient)) {
        onShowToast('Enter a valid Safaricom number first (e.g. 0712345678).');
        return;
      }
    } else {
      targetRecipient = cleanKenyanPhone(recipientPhone);
      targetPayer = cleanKenyanPhone(payerPhone);
      if (!isValidKenyanPhone(targetRecipient) || !isSafaricomPhone(targetPayer)) {
        onShowToast('Enter valid recipient and Safaricom payment phone numbers first.');
        return;
      }
    }

    setIsSubmitting(true);
    try {
      let ordId = createdOrderId;
      const mode: 'till' | 'paybill' = purchaseType === 'other' ? 'paybill' : 'till';
      const accRef = mode === 'paybill' ? targetRecipient : null;
      if (!ordId) {
        ordId = await createOrder({
          customerType: user ? 'registered' : 'guest',
          userId: user?.uid || null,
          userEmail: user?.email || null,
          purchaseType,
          recipientPhone: targetRecipient,
          payerPhone: targetPayer,
          paymentMethodType: mode,
          accountReference: accRef,
          bundleId: bundle.id,
          bundleName: bundle.name,
          network: bundle.networkName || bundle.offerCategory || 'offer',
          category: bundle.category,
          amount: finalPrice,
          referralCode: null,
          discountAmount: 0,
          storeId: bundle.storeId || currentStore?.id || null,
          storeName: bundle.storeId ? (currentStore?.name || null) : null,
        });
        setCreatedOrderId(ordId);
      }
      setActivePayerPhone(targetPayer);
      setActivePaymentMethodType(mode);

      const manualRes = await apiCreateManualPayment({
        orderId: ordId,
        paymentMethod: mode,
        payerPhone: targetPayer,
      });
      setManualPaymentInfo(manualRes);
      setActiveAccountReference(manualRes.accountReference || accRef || '');
      setOrderStage('manual_pending');
      onShowToast('Manual payment instructions generated. Order remains pending until Safaricom verification.');
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to generate manual payment reference.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    onShowToast('Copied to clipboard!');
  };

  const displayedPayerNumber = activePayerPhone || (purchaseType === 'self' ? selfPhone : payerPhone);
  const maskedPayerNumber = maskPhoneNumber(displayedPayerNumber);
  const maskedAccountReference = maskPhoneNumber(activeAccountReference);

  const handleModalClose = () => {
    if (orderStage === 'stk_waiting' && createdOrderId) {
      updateOrderStatus(createdOrderId, 'cancelled', undefined, 'Payment has been cancelled by user.').catch(() => {});
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/60 backdrop-blur-xs animate-in fade-in">
      {/* Checkout Card matching the requested style */}
      <div className="relative w-full max-w-[420px] bg-white p-6 sm:p-8 rounded-[12px] shadow-[0_8px_24px_rgba(0,0,0,0.1)] border border-gray-100 flex flex-col font-['Segoe_UI',Tahoma,Geneva,Verdana,sans-serif]">
        {/* Close Button */}
        <button
          onClick={handleModalClose}
          className="absolute top-4 right-4 p-1.5 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-full transition-colors cursor-pointer"
          aria-label="Close"
        >
          <X className="w-5 h-5" />
        </button>

        {/* M-PESA Logo Header */}
        <div className="text-[#4CAF50] text-[24px] font-bold text-center mb-1">
          M-PESA EXPRESS
        </div>
        <div className="text-center text-xs text-gray-500 font-semibold mb-4">
          {bundle.networkName} • {bundle.name} ({bundle.validity})
        </div>

        {/* STAGE 1: ORDER INPUT FORM */}
        {orderStage === 'input' && (
          <div>
            {/* Switch between Self and Gift */}
            <div className="flex bg-[#eeeeee] p-1 rounded-[8px] mb-4">
              <button
                type="button"
                id="btn-self"
                onClick={() => setPurchaseType('self')}
                className={`flex-1 py-2 px-3 border-none font-semibold text-sm rounded-[6px] transition-all cursor-pointer ${
                  purchaseType === 'self'
                    ? 'bg-[#4CAF50] text-white shadow-xs'
                    : 'bg-transparent text-gray-700 hover:text-black'
                }`}
              >
                Pay for Self
              </button>
              <button
                type="button"
                id="btn-gift"
                onClick={() => setPurchaseType('other')}
                className={`flex-1 py-2 px-3 border-none font-semibold text-sm rounded-[6px] transition-all cursor-pointer ${
                  purchaseType === 'other'
                    ? 'bg-[#4CAF50] text-white shadow-xs'
                    : 'bg-transparent text-gray-700 hover:text-black'
                }`}
              >
                Gift a Friend
              </button>
            </div>

            <form id="paymentForm" onSubmit={handleSubmit} className="space-y-3.5">
              {/* Amount (KES) - Non-editable, displaying selected bundle price */}
              <div className="form-group space-y-1">
                <label htmlFor="amount" className="block text-[14px] text-[#333333] font-medium">
                  Amount (KES)
                </label>
                <input
                  type="text"
                  id="amount"
                  readOnly
                  value={`KES ${finalPrice.toLocaleString()}`}
                  className="w-full p-2.5 border border-[#cccccc] rounded-[6px] text-[16px] font-bold bg-[#f9f9f9] text-[#222222] cursor-not-allowed select-none focus:outline-none"
                  title="Price of selected package (Non-editable)"
                />
              </div>

              {/* Section 1: Buy Now / Pay for Self (Safaricom Only — Till Number STK Push) */}
              {purchaseType === 'self' && (
                <div id="self-fields" className="form-group space-y-2.5">
                  {!bundleSupportsSelfSafaricom && (
                    <div className="bg-amber-50 border border-amber-300 rounded-[8px] p-3 text-xs text-amber-950 space-y-2">
                      <p className="font-bold leading-snug">
                        Pay for Self is strictly for Safaricom offers. "{bundle.name}" is for {bundle.networkName}.
                      </p>
                      <button
                        type="button"
                        onClick={() => setPurchaseType('other')}
                        className="px-3 py-1.5 rounded-lg bg-amber-900 hover:bg-black text-white font-bold text-[11px] cursor-pointer"
                      >
                        Switch to Gift a Friend (Pay with Safaricom)
                      </button>
                    </div>
                  )}

                  <label htmlFor="phone-self" className="block text-[14px] text-[#333333] font-medium">
                    Safaricom Phone Number (Receives offer &amp; STK Push to pay)
                  </label>
                  <input
                    type="tel"
                    id="phone-self"
                    required
                    value={selfPhone}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setSelfPhone(nextVal);
                      if (rememberSelfPhone) {
                        writeRememberedPhone(REMEMBER_SELF_ENABLED_KEY, REMEMBER_SELF_PHONE_KEY, true, nextVal);
                      }
                    }}
                    placeholder="Safaricom e.g., 0712345678 or 0112345678"
                    className="w-full p-2.5 border border-[#cccccc] rounded-[6px] text-[16px] text-gray-900 focus:border-[#4CAF50] focus:outline-none"
                  />
                  {isValidKenyanPhone(selfPhone) && !isSafaricomPhone(selfPhone) && (
                    <p className="text-[11px] font-bold text-red-600">
                      Only Safaricom numbers are allowed for Pay for Self offers (use Gift a Friend for other networks).
                    </p>
                  )}
                  <label
                    htmlFor="remember-self-phone"
                    className="inline-flex items-center gap-2 text-xs font-medium text-gray-700 cursor-pointer select-none pt-0.5"
                  >
                    <input
                      id="remember-self-phone"
                      type="checkbox"
                      checked={rememberSelfPhone}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setRememberSelfPhone(checked);
                        writeRememberedPhone(
                          REMEMBER_SELF_ENABLED_KEY,
                          REMEMBER_SELF_PHONE_KEY,
                          checked,
                          selfPhone.trim()
                        );
                      }}
                      className="w-4 h-4 rounded border-gray-300 text-[#4CAF50] accent-[#4CAF50] cursor-pointer"
                    />
                    <span>Remember this number</span>
                  </label>

                  {/* Buy Now Till Number Box */}
                  <div className="bg-emerald-50 border border-emerald-200 rounded-[8px] p-3 text-xs text-emerald-950 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-emerald-800">M-Pesa Till Number (Buy Goods)</span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-black text-sm text-emerald-950 bg-white border border-emerald-200 px-2 py-0.5 rounded">
                          {tillDisplayNumber}
                        </span>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(tillDisplayNumber)}
                          className="p-1 text-emerald-700 hover:bg-emerald-100 rounded cursor-pointer"
                          title="Copy Till Number"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    <p className="text-[11px] text-emerald-800 leading-snug">
                      No Account Number required. An M-Pesa STK Push will be sent directly to the phone number entered above.
                    </p>
                  </div>
                </div>
              )}

              {/* Section 2: Gift a Friend (Paybill STK Push with Recipient as Account Number) */}
              {purchaseType === 'other' && (
                <div id="gift-fields" className="space-y-3">
                  <div className="form-group space-y-1">
                    <label htmlFor="phone-recipient" className="block text-[14px] text-[#333333] font-medium">
                      Number to Receive Offer (Account Number)
                    </label>
                    <input
                      type="tel"
                      id="phone-recipient"
                      required
                      value={recipientPhone}
                      onChange={(e) => setRecipientPhone(e.target.value)}
                      placeholder="e.g., 07******78 or 01******45"
                      className="w-full p-2.5 border border-[#cccccc] rounded-[6px] text-[16px] text-gray-900 focus:border-[#4CAF50] focus:outline-none"
                    />
                  </div>
                  <div className="form-group space-y-1.5">
                    <label htmlFor="phone-payer" className="block text-[14px] text-[#333333] font-medium">
                      Safaricom Number to Make Payment (Receives STK Push)
                    </label>
                    <input
                      type="tel"
                      id="phone-payer"
                      required
                      value={payerPhone}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setPayerPhone(nextVal);
                        if (rememberPayerPhone) {
                          writeRememberedPhone(REMEMBER_PAYER_ENABLED_KEY, REMEMBER_PAYER_PHONE_KEY, true, nextVal);
                        }
                      }}
                      placeholder="Safaricom number e.g., 0712345678"
                      className="w-full p-2.5 border border-[#cccccc] rounded-[6px] text-[16px] text-gray-900 focus:border-[#4CAF50] focus:outline-none"
                    />
                    {isValidKenyanPhone(payerPhone) && !isSafaricomPhone(payerPhone) && (
                      <p className="text-[11px] font-bold text-red-600">
                        The number making payment must be a Safaricom M-Pesa number (e.g. 070x, 071x, 072x, 079x, 011x).
                      </p>
                    )}
                    <label
                      htmlFor="remember-payer-phone"
                      className="inline-flex items-center gap-2 text-xs font-medium text-gray-700 cursor-pointer select-none pt-0.5"
                    >
                      <input
                        id="remember-payer-phone"
                        type="checkbox"
                        checked={rememberPayerPhone}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          setRememberPayerPhone(checked);
                          writeRememberedPhone(
                            REMEMBER_PAYER_ENABLED_KEY,
                            REMEMBER_PAYER_PHONE_KEY,
                            checked,
                            payerPhone.trim()
                          );
                        }}
                        className="w-4 h-4 rounded border-gray-300 text-[#4CAF50] accent-[#4CAF50] cursor-pointer"
                      />
                      <span>Remember this number</span>
                    </label>
                  </div>

                  {/* Gift a Friend Paybill Number & Account Number Box */}
                  <div className="bg-sky-50 border border-sky-200 rounded-[8px] p-3 text-xs text-sky-950 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sky-800">M-Pesa Paybill Number</span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-black text-sm text-sky-950 bg-white border border-sky-200 px-2 py-0.5 rounded">
                          {paybillDisplayNumber}
                        </span>
                        <button
                          type="button"
                          onClick={() => copyToClipboard(paybillDisplayNumber)}
                          className="p-1 text-sky-700 hover:bg-sky-100 rounded cursor-pointer"
                          title="Copy Paybill Number"
                        >
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                <div className="flex items-center justify-between gap-2 pt-1 border-t border-sky-200/70">
                  <span className="font-semibold text-sky-800">Account Number</span>
                  <span className="font-mono font-bold text-sky-950">
                    {recipientPhone.trim() ? maskPhoneNumber(cleanKenyanPhone(recipientPhone)) : 'Number to receive offer'}
                  </span>
                </div>
                <p className="text-[11px] text-sky-800 leading-snug">
                  STK Push will be sent to the Safaricom number making payment above, with the offer number as the Account Number.
                </p>
              </div>
            </div>
          )}

          {/* Product Availability Warning if not available */}
          {bundle && !checkProductAvailability(bundle).isAvailable && (
            <div className="bg-red-50 border border-red-200 rounded-[6px] p-2.5 text-xs text-red-800 space-y-1 mt-2">
              <div className="font-bold flex items-center gap-1 text-red-900">
                <Clock className="w-3.5 h-3.5" />
                <span>Product Availability Ended</span>
              </div>
              <p>{checkProductAvailability(bundle).reason || 'This product can no longer be purchased.'}</p>
            </div>
          )}

          {/* Submit Button */}
          <button
            type="submit"
            disabled={
              isSubmitting ||
              (purchaseType === 'self' && !bundleSupportsSelfSafaricom) ||
              (!!bundle && !checkProductAvailability(bundle).isAvailable)
            }
            className="submit-btn w-full bg-[#4CAF50] hover:bg-[#43a047] text-white border-none p-3 text-[16px] font-bold rounded-[6px] cursor-pointer mt-2.5 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {bundle && !checkProductAvailability(bundle).isAvailable
              ? 'Product Unavailable (Time Expired)'
              : purchaseType === 'self' && !bundleSupportsSelfSafaricom
              ? 'Pay for Self is Safaricom Only'
              : isSubmitting ? 'Requesting STK Push...' : 'Request STK Push'}
          </button>

          <button
            type="button"
            onClick={handleManualPaybill}
            disabled={
              isSubmitting ||
              (purchaseType === 'self' && !bundleSupportsSelfSafaricom) ||
              (!!bundle && !checkProductAvailability(bundle).isAvailable)
            }
            className="w-full py-2 px-3 rounded-[6px] border border-gray-300 bg-gray-50 hover:bg-gray-100 text-gray-700 font-semibold text-xs cursor-pointer transition-colors disabled:opacity-50"
          >
            Or Pay Manually via M-Pesa {purchaseType === 'other' ? 'Paybill' : 'Till'}
          </button>
            </form>
          </div>
        )}

        {/* STAGE 1B: MANUAL PAYBILL / TILL PENDING VERIFICATION */}
        {orderStage === 'manual_pending' && manualPaymentInfo && (
          <div className="space-y-3.5 py-1 animate-in zoom-in-95">
            <div className="text-center">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 mb-1.5">
                <Clock className="w-3.5 h-3.5" />
                <span>Pending Payment Verification</span>
              </div>
              <h4 className="text-base font-bold text-gray-900">Manual M-Pesa Payment Instructions</h4>
              <p className="text-[11px] text-gray-500 mt-0.5">
                Order <span className="font-mono font-bold text-gray-800">{createdOrderId}</span> awaits confirmed M-Pesa settlement.
              </p>
            </div>

            <div className="bg-gray-50 border border-gray-200 rounded-[8px] p-3 text-xs space-y-2">
              {manualPaymentInfo.paybillNumber && (
                <div className="flex items-center justify-between">
                  <span className="text-gray-600 font-medium">Paybill Business No:</span>
                  <button
                    type="button"
                    onClick={() => copyToClipboard(manualPaymentInfo.paybillNumber!)}
                    className="font-mono font-bold text-gray-900 bg-white border border-gray-200 px-2 py-0.5 rounded flex items-center gap-1 cursor-pointer"
                  >
                    <span>{manualPaymentInfo.paybillNumber}</span>
                    <Copy className="w-3 h-3 text-gray-400" />
                  </button>
                </div>
              )}
              {manualPaymentInfo.tillNumber && (
                <div className="flex items-center justify-between">
                  <span className="text-gray-600 font-medium">Buy Goods Till No:</span>
                  <button
                    type="button"
                    onClick={() => copyToClipboard(manualPaymentInfo.tillNumber!)}
                    className="font-mono font-bold text-gray-900 bg-white border border-gray-200 px-2 py-0.5 rounded flex items-center gap-1 cursor-pointer"
                  >
                    <span>{manualPaymentInfo.tillNumber}</span>
                    <Copy className="w-3 h-3 text-gray-400" />
                  </button>
                </div>
              )}
              {manualPaymentInfo.accountReference && (
                <div className="flex items-center justify-between">
                  <span className="text-gray-600 font-medium">Account / Reference:</span>
                  <button
                    type="button"
                    onClick={() => copyToClipboard(manualPaymentInfo.accountReference!)}
                    className="font-mono font-bold text-sky-800 bg-sky-50 border border-sky-200 px-2 py-0.5 rounded flex items-center gap-1 cursor-pointer"
                  >
                    <span>{manualPaymentInfo.accountReference}</span>
                    <Copy className="w-3 h-3 text-sky-600" />
                  </button>
                </div>
              )}
              <div className="flex items-center justify-between pt-1 border-t border-gray-200">
                <span className="text-gray-600 font-medium">Exact Amount:</span>
                <span className="font-black text-[#4CAF50]">KES {manualPaymentInfo.exactAmount.toLocaleString()}</span>
              </div>
            </div>

            <ol className="text-[11px] text-gray-700 space-y-1 bg-emerald-50/70 border border-emerald-200 rounded-[8px] p-3 list-decimal list-inside">
              {manualPaymentInfo.instructions.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ol>

            <div className="space-y-2">
              <button
                type="button"
                onClick={handleRetrySTK}
                disabled={isSubmitting}
                className="w-full py-2.5 px-3 rounded-[6px] bg-[#4CAF50] hover:bg-[#43a047] text-white font-bold text-xs cursor-pointer"
              >
                Send Instant M-Pesa STK Push Instead
              </button>
              <button
                type="button"
                onClick={onClose}
                className="w-full py-2 px-3 rounded-[6px] bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs cursor-pointer"
              >
                Keep Order Pending &amp; Close
              </button>
            </div>
          </div>
        )}

        {/* STAGE 2: ROTATING SPINNER WAITING FOR CALLBACK SCREEN */}
        {orderStage === 'stk_waiting' && (
          <div className="text-center py-2 space-y-4 animate-in zoom-in-95">
            <div className="relative mx-auto w-12 h-12 rounded-2xl bg-emerald-50 text-[#4CAF50] flex items-center justify-center shadow-xs border border-emerald-200">
              <Smartphone className="w-6 h-6 animate-pulse" />
              <span className="absolute -top-1 -right-1 flex h-3 w-3">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-3 w-3 bg-[#4CAF50]"></span>
              </span>
            </div>

            <div>
              <h4 className="text-base font-bold text-gray-900 tracking-tight">
                Enter Your M-Pesa PIN on Handset
              </h4>
              <p className="text-xs text-gray-600 mt-1 leading-relaxed">
                {activePaymentMethodType === 'paybill' ? `Paybill (${paybillDisplayNumber})` : `Till (${tillDisplayNumber})`} STK push of{' '}
                <span className="font-bold text-gray-900">KES {finalPrice.toLocaleString()}</span> sent to{' '}
                <span className="font-bold text-[#4CAF50] font-mono">
                  {maskedPayerNumber}
                </span>
              </p>
              {activePaymentMethodType === 'paybill' && activeAccountReference && (
                <p className="text-[11px] font-semibold mt-0.5 text-sky-700">
                  Account Number (Recipient):{' '}
                  <span className="font-mono font-bold">{maskedAccountReference}</span>
                </p>
              )}
            </div>

            {/* Rotating Spinner Waiting for Callback */}
            <div className="bg-emerald-50/60 border border-emerald-200/90 rounded-2xl p-5 my-1 flex flex-col items-center justify-center space-y-3.5">
              <div className="relative flex items-center justify-center py-1">
                {/* Outer animated rotating spinner ring */}
                <div className="w-12 h-12 rounded-full border-3 border-emerald-200 border-t-[#4CAF50] animate-spin" />
                <div className="absolute inset-0 flex items-center justify-center text-[#4CAF50]">
                  <Loader2 className="w-5 h-5 animate-spin" />
                </div>
              </div>

              <div className="space-y-1 text-center">
                <div className="text-xs font-black text-emerald-950 flex items-center justify-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-[#4CAF50] animate-ping" />
                  <span>Waiting for M-Pesa PIN confirmation...</span>
                </div>
                <p className="text-[11px] text-gray-500 max-w-[270px] mx-auto leading-relaxed">
                  Please enter your M-Pesa PIN on your phone. This screen will update automatically once confirmed.
                </p>
              </div>

              <div className="inline-flex items-center gap-1.5 text-xs font-mono font-bold text-gray-700 bg-white px-3 py-1 rounded-full border border-gray-200 shadow-2xs">
                <Clock className="w-3.5 h-3.5 text-gray-500" />
                <span>Expires in {formatCountdown(stkCountdown)}</span>
              </div>
            </div>

            {/* Cancel / Close Action Only */}
            <div className="pt-1">
              <button
                type="button"
                onClick={handleModalClose}
                className="w-full py-2 text-xs font-bold text-gray-500 hover:text-gray-800 hover:bg-gray-100 rounded-xl transition-colors cursor-pointer"
              >
                Cancel / Close
              </button>
            </div>
          </div>
        )}

        {/* STAGE 3: INSUFFICIENT FUNDS ERROR SCREEN */}
        {orderStage === 'insufficient_funds' && (
          <div className="text-center py-2 space-y-3.5 animate-in zoom-in-95">
            <div className="mx-auto w-12 h-12 rounded-full bg-amber-100 border border-amber-300 text-amber-600 flex items-center justify-center shadow-xs">
              <span className="text-2xl font-black">‼️</span>
            </div>

            <div>
              <h4 className="text-base font-bold text-gray-900 tracking-tight">
                Insufficient Funds
              </h4>
              <div className="inline-block mt-0.5 text-[11px] font-bold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">
                Insufficient on {maskedPayerNumber}
              </div>
            </div>

            {/* Exact Required Message: ‼️ Insufficient funds on (phone number) please top up to continue */}
            <div className="bg-amber-50 border border-amber-300 rounded-[8px] p-3 text-center space-y-1">
              <div className="text-xs sm:text-sm font-bold text-amber-950 leading-snug">
                ‼️ Insufficient funds on {maskedPayerNumber} please top up to continue
              </div>
              <p className="text-[11px] text-amber-800 leading-tight">
                Handset <strong className="font-mono font-bold">{maskedPayerNumber}</strong> has insufficient balance for KES {finalPrice.toLocaleString()}.
              </p>
            </div>

            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={handleRetrySTK}
                disabled={isSubmitting}
                className="w-full py-2.5 px-3 rounded-[6px] bg-[#4CAF50] hover:bg-[#43a047] text-white font-bold text-xs transition-all shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSubmitting ? 'animate-spin' : ''}`} />
                <span>I've Topped Up — Retry Payment</span>
              </button>

              <button
                type="button"
                onClick={() => setOrderStage('input')}
                className="w-full py-2 px-3 rounded-[6px] bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Change Phone Number</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                className="w-full py-1 text-xs font-semibold text-gray-500 hover:text-gray-800 cursor-pointer"
              >
                Cancel / Return to Marketplace
              </button>
            </div>
          </div>
        )}

        {/* STAGE 4: PAYMENT CANCELLED ERROR SCREEN */}
        {orderStage === 'cancelled' && (
          <div className="text-center py-2 space-y-3.5 animate-in zoom-in-95">
            <div className="mx-auto w-12 h-12 rounded-full bg-red-100 border border-red-300 text-red-600 flex items-center justify-center shadow-xs">
              <span className="text-2xl font-black">❌</span>
            </div>

            <div>
              <h4 className="text-base font-bold text-gray-900 tracking-tight">
                Payment Cancelled
              </h4>
              <div className="inline-block mt-0.5 text-[11px] font-bold bg-red-100 text-red-800 px-2 py-0.5 rounded-full">
                Cancelled by {maskedPayerNumber}
              </div>
            </div>

            {/* Exact Required Message: ❌ Payment has been cancelled by (phone number) */}
            <div className="bg-red-50 border border-red-300 rounded-[8px] p-3 text-center space-y-1">
              <div className="text-xs sm:text-sm font-bold text-red-950 leading-snug">
                ❌ Payment has been cancelled by {maskedPayerNumber}
              </div>
              <p className="text-[11px] text-red-800 leading-tight">
                {failureDetail || `The STK prompt was cancelled on handset ${maskedPayerNumber}. No money was deducted.`}
              </p>
            </div>

            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={handleRetrySTK}
                disabled={isSubmitting}
                className="w-full py-2.5 px-3 rounded-[6px] bg-[#4CAF50] hover:bg-[#43a047] text-white font-bold text-xs transition-all shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSubmitting ? 'animate-spin' : ''}`} />
                <span>Retry M-Pesa STK Push</span>
              </button>

              <button
                type="button"
                onClick={() => setOrderStage('input')}
                className="w-full py-2 px-3 rounded-[6px] bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold text-xs transition-all cursor-pointer flex items-center justify-center gap-1.5"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Change Phone Number</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                className="w-full py-1 text-xs font-semibold text-gray-500 hover:text-gray-800 cursor-pointer"
              >
                Cancel / Return to Marketplace
              </button>
            </div>
          </div>
        )}

        {/* STAGE 5: TIMEOUT SCREEN */}
        {orderStage === 'timeout' && (
          <div className="text-center py-2 space-y-3.5 animate-in zoom-in-95">
            <div className="mx-auto w-12 h-12 rounded-full bg-gray-100 text-gray-600 flex items-center justify-center shadow-xs">
              <Clock className="w-6 h-6" />
            </div>

            <div>
              <h4 className="text-base font-bold text-gray-900 tracking-tight">
                Payment Session Timed Out
              </h4>
              <p className="text-xs text-gray-600 mt-1">
                The 3-minute payment window expired without a carrier response.
              </p>
            </div>

            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={handleRetrySTK}
                disabled={isSubmitting}
                className="w-full py-2.5 px-3 rounded-[6px] bg-[#4CAF50] hover:bg-[#43a047] text-white font-bold text-xs transition-all shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Resend STK Push (3 More Minutes)</span>
              </button>

              <button
                type="button"
                onClick={() => setOrderStage('input')}
                className="w-full py-2 px-3 rounded-[6px] bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold text-xs transition-all cursor-pointer"
              >
                Edit Order Details
              </button>

              <button
                type="button"
                onClick={onClose}
                className="w-full py-1 text-xs font-semibold text-gray-500 hover:text-gray-800 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {/* STAGE 6: SUCCESS SCREEN */}
        {orderStage === 'completed' && (
          <div className="text-center py-2 space-y-3.5 animate-in zoom-in-95">
            <div className="mx-auto w-14 h-14 rounded-full bg-emerald-100 text-[#4CAF50] flex items-center justify-center shadow-xs">
              <CheckCircle2 className="w-8 h-8" />
            </div>

            <div>
              <h4 className="text-lg font-bold text-gray-900 tracking-tight">
                Payment Verified & Complete!
              </h4>
              <p className="text-xs text-gray-500 mt-0.5">
                M-Pesa transaction confirmed. Package dispatched to handset.
              </p>
            </div>

            {/* Receipt Card */}
            <div className="bg-gray-50 rounded-[8px] p-3 text-left border border-gray-200 space-y-1.5 text-xs">
              <div className="flex justify-between items-center">
                <span className="text-gray-500 font-medium">Order ID (M-Pesa Code):</span>
                <span className="font-mono font-bold text-[#4CAF50] flex items-center gap-1">
                  <span>{createdOrderId || mpesaReceiptNo}</span>
                  <button
                    onClick={() => copyToClipboard(createdOrderId || mpesaReceiptNo)}
                    className="p-1 hover:bg-gray-200 rounded cursor-pointer"
                    title="Copy Order ID / M-Pesa transaction code"
                  >
                    <Copy className="w-3 h-3 text-gray-500" />
                  </button>
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500 font-medium">Package Item:</span>
                <span className="font-bold text-gray-900">{bundle.networkName} {bundle.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500 font-medium">Paid Amount:</span>
                <span className="font-bold text-gray-900">KES {finalPrice.toLocaleString()}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500 font-medium">Payment Channel:</span>
                <span className="font-bold text-gray-900">
                  {activePaymentMethodType === 'paybill'
                    ? `M-Pesa Paybill ${paybillDisplayNumber} (Gift a Friend)`
                    : `M-Pesa Till ${tillDisplayNumber} (Buy Now)`}
                </span>
              </div>
              {activePaymentMethodType === 'paybill' ? (
                <div className="flex justify-between">
                  <span className="text-gray-500 font-medium">Account Number:</span>
                  <span className="font-mono font-bold text-gray-900">
                    {maskedAccountReference || maskPhoneNumber(cleanKenyanPhone(recipientPhone))}
                  </span>
                </div>
              ) : (
                <div className="flex justify-between">
                  <span className="text-gray-500 font-medium">Till Number:</span>
                  <span className="font-mono font-bold text-gray-900">
                    {tillDisplayNumber}
                  </span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-gray-500 font-medium">Recipient Handset:</span>
                <span className="font-mono font-bold text-gray-900">
                  {purchaseType === 'self' ? maskedPayerNumber : maskPhoneNumber(cleanKenyanPhone(recipientPhone))}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="w-full py-2.5 px-4 rounded-[6px] bg-[#4CAF50] hover:bg-[#43a047] text-white font-bold text-sm transition-all shadow-xs cursor-pointer"
            >
              Done / Return to Marketplace
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
