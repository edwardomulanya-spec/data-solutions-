import React, { useState, useEffect } from 'react';
import { Bundle, OrderStatus, StoreMpesaCapabilities } from '../types';
import { useAuth } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import {
  apiCreateManualPayment,
  apiGetOrder,
  apiGetPublicMpesaConfig,
  getBackendAuthHeaders,
  resolveApiUrl,
} from '../lib/backendApi';
import {
  X,
  Smartphone,
  Check,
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
  const [airtimeDeliveryInfo, setAirtimeDeliveryInfo] = useState<{
    airtimeStatus?: string | null;
    airtimeDispatchRef?: string | null;
    airtimeDispatchMessage?: string | null;
    airtimeDispatchedAmount?: number | null;
  } | null>(null);
  const [tillDisplayNumber, setTillDisplayNumber] = useState<string>('4979027');
  const [paybillDisplayNumber, setPaybillDisplayNumber] = useState<string>('1446558');
  const [storeCapabilities, setStoreCapabilities] = useState<StoreMpesaCapabilities | null>(null);
  const [manualPaymentInfo, setManualPaymentInfo] = useState<{
    paymentId: string;
    paymentMethod: string;
    paybillNumber: string | null;
    tillNumber: string | null;
    accountReference: string | null;
    exactAmount: number;
    instructions: string[];
  } | null>(null);
  const [manualMpesaCode, setManualMpesaCode] = useState<string>('');
  const [isCheckingManual, setIsCheckingManual] = useState<boolean>(false);

  // 3 Minutes (180 seconds) countdown timer
  const TOTAL_WAIT_SECONDS = 180;
  const [stkCountdown, setStkCountdown] = useState<number>(TOTAL_WAIT_SECONDS);
  const [activePayerPhone, setActivePayerPhone] = useState<string>('');

  const effectiveStoreId = bundle?.storeId || currentStore?.id || null;

  // Fetch Till & Paybill numbers + store payment capabilities
  useEffect(() => {
    let active = true;
    apiGetPublicMpesaConfig(effectiveStoreId)
      .then((cfg) => {
        if (!active || !cfg) return;
        if (cfg.tillNumber) setTillDisplayNumber(String(cfg.tillNumber));
        if (cfg.paybillNumber) setPaybillDisplayNumber(String(cfg.paybillNumber));
        if (cfg.storeCapabilities) {
          setStoreCapabilities(cfg.storeCapabilities);
          if (!cfg.storeCapabilities.allowsOtherPurchase) {
            setPurchaseType('self');
          }
        } else {
          setStoreCapabilities(null);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveStoreId, bundle?.id]);

  // Sync mode whenever initialMode or bundle changes, and reload remembered phone state cleanly
  useEffect(() => {
    if (initialMode) {
      if (storeCapabilities && !storeCapabilities.allowsOtherPurchase && initialMode === 'other') {
        setPurchaseType('self');
      } else {
        setPurchaseType(initialMode);
      }
    }
    setOrderStage('input');
    setCreatedOrderId(null);
    setFailureDetail('');
    setMpesaReceiptNo('');
    setActiveCheckoutRequestId('');
    setAirtimeDeliveryInfo(null);

    const savedSelf = readRememberedPhone(REMEMBER_SELF_ENABLED_KEY, REMEMBER_SELF_PHONE_KEY);
    setRememberSelfPhone(savedSelf.enabled);
    setSelfPhone(savedSelf.phone);

    const savedPayer = readRememberedPhone(REMEMBER_PAYER_ENABLED_KEY, REMEMBER_PAYER_PHONE_KEY);
    setRememberPayerPhone(savedPayer.enabled);
    setPayerPhone(savedPayer.phone);
  }, [initialMode, bundle?.id, storeCapabilities?.allowsOtherPurchase]);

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

  // Real-time Payment Status Polling (Callback-Authoritative: Backend/Firestore -> Frontend)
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
          airtimeStatus?: string | null;
          airtimeDispatchRef?: string | null;
          airtimeDispatchMessage?: string | null;
          airtimeDispatchedAmount?: number | null;
        }>(createdOrderId, activeCheckoutRequestId || undefined).catch(() => null);

        if (isMounted && orderSnap?.exists && orderSnap.order) {
          const ordStatus = orderSnap.order.status;
          if (orderSnap.order.airtimeStatus) {
            setAirtimeDeliveryInfo({
              airtimeStatus: orderSnap.order.airtimeStatus,
              airtimeDispatchRef: orderSnap.order.airtimeDispatchRef || null,
              airtimeDispatchMessage: orderSnap.order.airtimeDispatchMessage || null,
              airtimeDispatchedAmount: orderSnap.order.airtimeDispatchedAmount ?? null,
            });
          }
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
              if (data.airtimeStatus) {
                setAirtimeDeliveryInfo({
                  airtimeStatus: data.airtimeStatus,
                  airtimeDispatchRef: data.airtimeDispatchRef || null,
                  airtimeDispatchMessage: data.airtimeDispatchMessage || null,
                  airtimeDispatchedAmount: data.airtimeDispatchedAmount ?? null,
                });
              }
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
            resolveApiUrl(
              `/api/v1/payments/query-stk/${encodeURIComponent(activeCheckoutRequestId)}?mode=${activePaymentMethodType}&orderId=${encodeURIComponent(createdOrderId)}${effectiveStoreId ? `&storeId=${encodeURIComponent(effectiveStoreId)}` : ''}`
            ),
            { headers: authHdrs }
          );
          if (qRes.ok) {
            const qData = await qRes.json().catch(() => ({}));
            if (qData.liveQuery && isMounted) {
              if (qData.normalizedStatus === 'completed' && qData.callbackConfirmed && qData.mpesaRef) {
                const realOrderId = qData.orderId || qData.mpesaRef;
                setMpesaReceiptNo(qData.mpesaRef);
                setCreatedOrderId(realOrderId);
                if (qData.airtimeStatus || qData.airtimeDispatchRef || qData.airtimeDispatchMessage) {
                  setAirtimeDeliveryInfo({
                    airtimeStatus: qData.airtimeStatus || null,
                    airtimeDispatchRef: qData.airtimeDispatchRef || null,
                    airtimeDispatchMessage: qData.airtimeDispatchMessage || null,
                    airtimeDispatchedAmount: typeof qData.airtimeDispatchedAmount === 'number' ? qData.airtimeDispatchedAmount : null,
                  });
                }
                promoteOrderId(createdOrderId, realOrderId, {
                  mpesaRef: qData.mpesaRef,
                  status: 'completed',
                  callbackConfirmed: true,
                  airtimeStatus: qData.airtimeStatus,
                  airtimeDispatchRef: qData.airtimeDispatchRef,
                  airtimeDispatchMessage: qData.airtimeDispatchMessage,
                  airtimeDispatchedAmount: qData.airtimeDispatchedAmount,
                });
                setOrderStage('completed');
                onShowToast(`Payment confirmed via M-Pesa callback (${qData.mpesaRef})! ${bundle?.name || 'Package'} activated.`);
              } else if (qData.normalizedStatus === 'insufficient_funds') {
                const insMsg = maskPhoneNumbersInText(qData.failureMessage || 'Insufficient funds in M-Pesa account.');
                setFailureDetail(insMsg);
                updateOrderStatus(createdOrderId, 'insufficient_funds', undefined, insMsg).catch(() => {});
                setOrderStage('insufficient_funds');
              } else if (qData.normalizedStatus === 'cancelled' || qData.normalizedStatus === 'failed') {
                const failMsg = maskPhoneNumbersInText(
                  qData.failureMessage ||
                    (qData.normalizedStatus === 'failed'
                      ? 'Payment failed or expired.'
                      : 'Payment has been cancelled.')
                );
                setFailureDetail(failMsg);
                updateOrderStatus(
                  createdOrderId,
                  qData.normalizedStatus === 'failed' ? 'failed' : 'cancelled',
                  undefined,
                  failMsg
                ).catch(() => {});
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

    if (purchaseType === 'other' && storeCapabilities && !storeCapabilities.allowsOtherPurchase) {
      onShowToast('This store uses Till-only credentials and only accepts Buy for Self purchases.');
      setPurchaseType('self');
      return;
    }

    const resolveEffectiveMethod = (pType: 'self' | 'other'): 'till' | 'paybill' => {
      if (storeCapabilities?.customCredentialsEnabled) {
        if (storeCapabilities.credentialMode === 'paybill') return 'paybill';
        if (storeCapabilities.credentialMode === 'till') return 'till';
        return pType === 'other' ? 'paybill' : 'till';
      }
      return pType === 'other' ? 'paybill' : 'till';
    };

    const isAirtimeBundle = String(bundle.category || '').toLowerCase() === 'airtime';
    if (isAirtimeBundle && (finalPrice < 5 || finalPrice > 50000)) {
      onShowToast('Airtime amount must be between KSh 5 and KSh 50,000.');
      return;
    }
    const paymentMethodType: 'till' | 'paybill' = resolveEffectiveMethod(purchaseType);
    const accountRefToSend: string | null =
      paymentMethodType === 'paybill'
        ? isAirtimeBundle
          ? purchaseType === 'other' && targetRecipient
            ? `A${targetRecipient}`
            : 'Airtime'
          : targetRecipient
        : null;

    setActivePayerPhone(targetPayer);
    setActivePaymentMethodType(paymentMethodType);
    setActiveAccountReference(accountRefToSend || '');
    setFailureDetail('');
    setMpesaReceiptNo('');
    setAirtimeDeliveryInfo(null);
    setIsSubmitting(true);

    try {
      // 1. Create order in Firebase Firestore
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
        discountAmount: 0,
        storeId: effectiveStoreId,
        storeName: effectiveStoreId ? (currentStore?.name || null) : null,
      });

      setCreatedOrderId(orderId);

      // 2. Dispatch real STK push to backend server
      const stkHeaders = await getBackendAuthHeaders();
      const stkRes = await fetch(resolveApiUrl('/api/v1/payments/stk-push'), {
        method: 'POST',
        headers: stkHeaders,
        body: JSON.stringify({
          orderId,
          amount: finalPrice,
          payerPhone: targetPayer,
          recipientPhone: targetRecipient,
          bundleName: bundle.name,
          network: bundle.networkName,
          category: bundle.category,
          purchaseType,
          paymentMethodType,
          accountReference: accountRefToSend,
          storeId: effectiveStoreId,
        }),
      });
      const stkData = await stkRes.json().catch(() => ({}));

      if (!stkRes.ok || stkData.success === false) {
        const errMsg = stkData.message || 'Unable to dispatch real M-Pesa STK push prompt. Check server M-Pesa environment keys and try again.';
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

      const retryMode: 'till' | 'paybill' =
        storeCapabilities?.customCredentialsEnabled && storeCapabilities.credentialMode === 'paybill'
          ? 'paybill'
          : storeCapabilities?.customCredentialsEnabled && storeCapabilities.credentialMode === 'till'
          ? 'till'
          : purchaseType === 'other'
          ? 'paybill'
          : 'till';
      const retryRecipient = purchaseType === 'self' ? activePayerPhone : cleanKenyanPhone(recipientPhone);
      const isAirtimeBundle = String(bundle?.category || '').toLowerCase() === 'airtime';
      const retryAccountRef: string | null =
        retryMode === 'paybill'
          ? isAirtimeBundle
            ? purchaseType === 'other' && retryRecipient
              ? `A${retryRecipient}`
              : 'Airtime'
            : retryRecipient
          : null;

      const retryHeaders = await getBackendAuthHeaders();
      const retryRes = await fetch(resolveApiUrl('/api/v1/payments/stk-push'), {
        method: 'POST',
        headers: retryHeaders,
        body: JSON.stringify({
          orderId: createdOrderId,
          amount: finalPrice,
          payerPhone: activePayerPhone,
          recipientPhone: retryRecipient,
          bundleName: bundle.name,
          network: bundle.networkName,
          category: bundle.category,
          purchaseType,
          paymentMethodType: retryMode,
          accountReference: retryAccountRef,
          storeId: effectiveStoreId,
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

    const isAirtimeBundle = String(bundle.category || '').toLowerCase() === 'airtime';
    if (isAirtimeBundle && (finalPrice < 5 || finalPrice > 50000)) {
      onShowToast('Airtime amount must be between KSh 5 and KSh 50,000.');
      return;
    }

    setIsSubmitting(true);
    try {
      const mode: 'till' | 'paybill' =
        storeCapabilities?.customCredentialsEnabled && storeCapabilities.credentialMode === 'paybill'
          ? 'paybill'
          : storeCapabilities?.customCredentialsEnabled && storeCapabilities.credentialMode === 'till'
          ? 'till'
          : isAirtimeBundle || purchaseType === 'other'
          ? 'paybill'
          : 'till';
      const accRef =
        mode === 'paybill'
          ? isAirtimeBundle
            ? purchaseType === 'other' && targetRecipient
              ? `A${targetRecipient}`
              : 'Airtime'
            : targetRecipient
          : null;
      // Always create a fresh order from the input stage so changed recipient/mode never reuses a stale order
      let ordId = orderStage === 'manual_pending' ? createdOrderId : null;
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
          discountAmount: 0,
          storeId: effectiveStoreId,
          storeName: effectiveStoreId ? (currentStore?.name || null) : null,
        });
        setCreatedOrderId(ordId);
      }
      setActivePayerPhone(targetPayer);
      setActivePaymentMethodType(mode);

      const manualRes = await apiCreateManualPayment({
        orderId: ordId,
        paymentMethod: mode,
        payerPhone: targetPayer,
        accountReference: accRef,
      });
      setManualPaymentInfo(manualRes);
      setActiveAccountReference(manualRes.accountReference || accRef || '');
      setManualMpesaCode('');
      setOrderStage('manual_pending');
      onShowToast('Manual payment instructions generated. Order remains pending until Safaricom verification.');
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to generate manual payment reference.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyManualPayment = async () => {
    if (!createdOrderId || !manualPaymentInfo) return;
    setIsCheckingManual(true);
    try {
      const cleanedCode = manualMpesaCode.trim().toUpperCase();
      if (cleanedCode) {
        await apiCreateManualPayment({
          orderId: createdOrderId,
          paymentMethod: manualPaymentInfo.paymentMethod === 'manual_till' ? 'till' : 'paybill',
          payerPhone: activePayerPhone || undefined,
          mpesaCode: cleanedCode,
          accountReference: manualPaymentInfo.accountReference || activeAccountReference || null,
        });
      }
      const orderSnap = await apiGetOrder<any>(createdOrderId);
      if (orderSnap?.exists && orderSnap.order && String(orderSnap.order.status || '').toLowerCase() === 'completed') {
        const ord = orderSnap.order;
        const receipt = ord.mpesaRef || orderSnap.order.id || createdOrderId;
        setMpesaReceiptNo(receipt);
        setCreatedOrderId(ord.id || receipt);
        if (ord.airtimeStatus || ord.airtimeDispatchRef || ord.airtimeDispatchMessage) {
          setAirtimeDeliveryInfo({
            airtimeStatus: ord.airtimeStatus || null,
            airtimeDispatchRef: ord.airtimeDispatchRef || null,
            airtimeDispatchMessage: ord.airtimeDispatchMessage || null,
            airtimeDispatchedAmount: typeof ord.airtimeDispatchedAmount === 'number' ? ord.airtimeDispatchedAmount : null,
          });
        }
        promoteOrderId(createdOrderId, ord.id || receipt, {
          mpesaRef: receipt,
          status: 'completed',
          callbackConfirmed: true,
        });
        setOrderStage('completed');
        onShowToast(`Payment confirmed (${receipt})!`);
      } else {
        onShowToast(
          cleanedCode
            ? 'Code recorded for verification. We will confirm automatically as soon as Safaricom posts the payment.'
            : 'Still awaiting Safaricom confirmation. We check automatically every 10 seconds.'
        );
      }
    } catch (err: any) {
      onShowToast(err?.message || 'Unable to verify payment status right now.');
    } finally {
      setIsCheckingManual(false);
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
    <div
      className="fixed inset-0 z-50 bg-slate-950/50 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4 animate-in fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget && orderStage !== 'stk_waiting') {
          handleModalClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Purchase ${bundle.name}`}
        className="relative w-full max-w-[420px] bg-white rounded-2xl border border-gray-200 shadow-2xl p-4 sm:p-5 flex flex-col"
      >
        {/* Compact Form Header */}
        <div className="flex items-start justify-between gap-3 pb-2.5 mb-2.5 border-b border-gray-100">
          <div className="min-w-0">
            <h3 className="text-sm sm:text-base font-bold text-gray-900 leading-snug truncate">
              {orderStage === 'input' ? bundle.name : 'M-Pesa Express'}
            </h3>
            <div className="flex items-center gap-1.5 text-xs text-gray-500 mt-0.5 tabular-nums">
              {orderStage === 'input' ? (
                <>
                  <span>{bundle.networkName || bundle.offerCategory || 'Offer'}</span>
                  {bundle.validity && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{bundle.validity}</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-[#0a9f35]">KES {finalPrice.toLocaleString()}</span>
                </>
              ) : (
                <span>{bundle.name} · KES {finalPrice.toLocaleString()}</span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={handleModalClose}
            className="shrink-0 p-1 text-gray-500 hover:text-gray-900 hover:bg-gray-100 rounded-lg transition-colors cursor-pointer"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* STAGE 1: COMPACT NON-SCROLLABLE PAYMENT FORM */}
        {orderStage === 'input' && (
          <div>
            {/* 1. Buy for Self / Gift a Friend Switch Buttons */}
            <div className="grid grid-cols-2 gap-1 bg-gray-100 p-1 rounded-lg mb-2.5">
              <button
                type="button"
                id="btn-self"
                onClick={() => setPurchaseType('self')}
                className={`min-h-[34px] px-2 font-bold text-xs rounded-md transition-colors cursor-pointer ${
                  purchaseType === 'self'
                    ? 'bg-[#0a9f35] text-white shadow-2xs'
                    : 'bg-transparent text-gray-700 hover:text-black'
                }`}
              >
                Buy for Self
              </button>
              <button
                type="button"
                id="btn-gift"
                disabled={Boolean(storeCapabilities && !storeCapabilities.allowsOtherPurchase)}
                title={
                  storeCapabilities && !storeCapabilities.allowsOtherPurchase
                    ? 'This store uses Till-only credentials (Buy for Self only)'
                    : 'Gift a Friend'
                }
                onClick={() => {
                  if (storeCapabilities && !storeCapabilities.allowsOtherPurchase) {
                    onShowToast('This store uses Till-only credentials and only accepts Buy for Self purchases.');
                    return;
                  }
                  setPurchaseType('other');
                }}
                className={`min-h-[34px] px-2 font-bold text-xs rounded-md transition-colors ${
                  storeCapabilities && !storeCapabilities.allowsOtherPurchase
                    ? 'bg-gray-200 text-gray-400 cursor-not-allowed'
                    : purchaseType === 'other'
                    ? 'bg-[#0a9f35] text-white shadow-2xs cursor-pointer'
                    : 'bg-transparent text-gray-700 hover:text-black cursor-pointer'
                }`}
              >
                {storeCapabilities && !storeCapabilities.allowsOtherPurchase ? 'Gift Disabled (Till Only)' : 'Gift a Friend'}
              </button>
            </div>

            <form id="paymentForm" onSubmit={handleSubmit} className="space-y-2">
              {/* 2. Read-only Amount */}
              <div>
                <label htmlFor="amount" className="block text-[11px] font-semibold text-gray-600 mb-0.5">
                  Amount (KES)
                </label>
                <input
                  type="text"
                  id="amount"
                  readOnly
                  value={`KES ${finalPrice.toLocaleString()}`}
                  className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-sm font-bold tabular-nums bg-gray-50 text-gray-900 cursor-not-allowed select-none focus:outline-none"
                />
              </div>

              {/* 3. Phone Number Input(s) & 4. Small Remember This Number Checklist Button */}
              {purchaseType === 'self' ? (
                <div id="self-fields" className="space-y-1.5">
                  <div>
                    <label htmlFor="phone-self" className="block text-[11px] font-semibold text-gray-600 mb-0.5">
                      Your Phone Number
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
                      placeholder="0712345678"
                      className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-sm text-gray-900 focus:border-[#0a9f35] focus:outline-none"
                    />
                  </div>

                  <div className="flex items-center">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={rememberSelfPhone}
                      id="remember-self-phone"
                      onClick={() => {
                        const next = !rememberSelfPhone;
                        setRememberSelfPhone(next);
                        writeRememberedPhone(
                          REMEMBER_SELF_ENABLED_KEY,
                          REMEMBER_SELF_PHONE_KEY,
                          next,
                          selfPhone.trim()
                        );
                      }}
                      className="inline-flex items-center gap-1.5 py-0.5 px-1 rounded text-[11px] font-medium transition-colors cursor-pointer select-none hover:bg-gray-50"
                    >
                      <span
                        className={`w-3.5 h-3.5 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors ${
                          rememberSelfPhone
                            ? 'bg-[#0a9f35] border-[#0a9f35] text-white'
                            : 'bg-white border-gray-300 text-transparent'
                        }`}
                      >
                        <Check className="w-2.5 h-2.5 stroke-[3]" />
                      </span>
                      <span className={rememberSelfPhone ? 'text-emerald-800 font-semibold' : 'text-gray-600'}>
                        {rememberSelfPhone ? 'Remember this number (Saved)' : 'Remember this number'}
                      </span>
                    </button>
                  </div>

                  {/* 5. Active Self Checkout Shortcode Card (Store Paybill if Paybill-only, otherwise Till) */}
                  {storeCapabilities?.customCredentialsEnabled && storeCapabilities.selfMethod === 'paybill' ? (
                    <div className="bg-sky-50 border border-sky-200 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-sky-800">M-Pesa Paybill Number</span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-bold tabular-nums text-xs text-sky-950 bg-white border border-sky-200 px-2 py-0.5 rounded">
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
                  ) : (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-emerald-800">M-Pesa Till Number</span>
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono font-bold tabular-nums text-xs text-emerald-950 bg-white border border-emerald-200 px-2 py-0.5 rounded">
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
                  )}
                </div>
              ) : (
                <div id="gift-fields" className="space-y-1.5">
                  <div>
                    <label htmlFor="phone-recipient" className="block text-[11px] font-semibold text-gray-600 mb-0.5">
                      Number to be Gifted
                    </label>
                    <input
                      type="tel"
                      id="phone-recipient"
                      required
                      value={recipientPhone}
                      onChange={(e) => setRecipientPhone(e.target.value)}
                      placeholder="0712345678"
                      className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-sm text-gray-900 focus:border-[#0a9f35] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label htmlFor="phone-payer" className="block text-[11px] font-semibold text-gray-600 mb-0.5">
                      Your M-Pesa Number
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
                      placeholder="0712345678"
                      className="w-full px-2.5 py-1.5 border border-gray-300 rounded-lg text-sm text-gray-900 focus:border-[#0a9f35] focus:outline-none"
                    />
                  </div>

                  <div className="flex items-center">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={rememberPayerPhone}
                      id="remember-payer-phone"
                      onClick={() => {
                        const next = !rememberPayerPhone;
                        setRememberPayerPhone(next);
                        writeRememberedPhone(
                          REMEMBER_PAYER_ENABLED_KEY,
                          REMEMBER_PAYER_PHONE_KEY,
                          next,
                          payerPhone.trim()
                        );
                      }}
                      className="inline-flex items-center gap-1.5 py-0.5 px-1 rounded text-[11px] font-medium transition-colors cursor-pointer select-none hover:bg-gray-50"
                    >
                      <span
                        className={`w-3.5 h-3.5 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors ${
                          rememberPayerPhone
                            ? 'bg-[#0a9f35] border-[#0a9f35] text-white'
                            : 'bg-white border-gray-300 text-transparent'
                        }`}
                      >
                        <Check className="w-2.5 h-2.5 stroke-[3]" />
                      </span>
                      <span className={rememberPayerPhone ? 'text-emerald-800 font-semibold' : 'text-gray-600'}>
                        {rememberPayerPhone ? 'Remember this number (Saved)' : 'Remember this number'}
                      </span>
                    </button>
                  </div>

                  {/* 5. M-Pesa Paybill Number Card */}
                  <div className="bg-sky-50 border border-sky-200 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-sky-800">M-Pesa Paybill Number</span>
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-bold tabular-nums text-xs text-sky-950 bg-white border border-sky-200 px-2 py-0.5 rounded">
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
                </div>
              )}

              {/* 6. Pay Button & SIM Toolkit Airtime Option */}
              <button
                type="submit"
                disabled={
                  isSubmitting ||
                  (!!bundle && !checkProductAvailability(bundle).isAvailable)
                }
                className="w-full min-h-[40px] bg-[#0a9f35] hover:bg-[#087e2a] text-white text-sm font-bold rounded-lg cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSubmitting ? 'Processing...' : 'Pay'}
              </button>

              {String(bundle.category || '').toLowerCase() === 'airtime' &&
                storeCapabilities?.credentialMode !== 'till' && (
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={handleManualPaybill}
                    className="w-full py-2 px-3 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-900 text-xs font-bold cursor-pointer transition-colors disabled:opacity-50"
                  >
                    {purchaseType === 'other'
                      ? `Or Pay via SIM Toolkit: Paybill ${paybillDisplayNumber} · Account: A${cleanKenyanPhone(recipientPhone) || '07xxxxxxxx'}`
                      : `Or Pay via SIM Toolkit: Paybill ${paybillDisplayNumber} · Account: Airtime`}
                  </button>
                )}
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
                  onClick={handleVerifyManualPayment}
                  disabled={isCheckingManual}
                  className="px-3 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold cursor-pointer disabled:opacity-60 flex items-center gap-1"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isCheckingManual ? 'animate-spin' : ''}`} />
                  <span>{isCheckingManual ? 'Checking' : 'Verify'}</span>
                </button>
              </div>
              <p className="text-[10px] text-gray-500">
                Payments are verified strictly against Safaricom records every 10 seconds.
              </p>
            </div>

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
                    {String(bundle.category || '').toLowerCase() === 'airtime'
                      ? activeAccountReference || 'Airtime'
                      : maskedAccountReference || maskPhoneNumber(cleanKenyanPhone(recipientPhone))}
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
              {String(bundle.category || '').toLowerCase() === 'airtime' && airtimeDeliveryInfo && (
                <div className="pt-1.5 mt-1.5 border-t border-gray-200 space-y-1">
                  <div className="flex justify-between items-center">
                    <span className="text-gray-500 font-medium">Instalipa Airtime:</span>
                    <span
                      className={`font-bold uppercase text-[10px] px-2 py-0.5 rounded-full ${
                        airtimeDeliveryInfo.airtimeStatus === 'dispatched'
                          ? 'bg-emerald-100 text-emerald-800'
                          : airtimeDeliveryInfo.airtimeStatus === 'failed'
                          ? 'bg-red-100 text-red-800'
                          : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {airtimeDeliveryInfo.airtimeStatus || 'processing'}
                    </span>
                  </div>
                  {airtimeDeliveryInfo.airtimeDispatchRef && (
                    <div className="flex justify-between">
                      <span className="text-gray-500 font-medium">Instalipa Ref:</span>
                      <span className="font-mono font-bold text-gray-900">
                        {airtimeDeliveryInfo.airtimeDispatchRef}
                      </span>
                    </div>
                  )}
                  {airtimeDeliveryInfo.airtimeDispatchMessage && (
                    <p className="text-[11px] text-gray-600 leading-snug pt-0.5">
                      {airtimeDeliveryInfo.airtimeDispatchMessage}
                    </p>
                  )}
                </div>
              )}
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
