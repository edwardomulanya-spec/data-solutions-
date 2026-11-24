import { getBackendAuthHeaders, resolveApiUrl } from './backendApi';

const STORAGE_KEY = 'vidziko_pending_safaricom_reconcile';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface PendingStkCheckoutItem {
  orderId: string;
  checkoutRequestId: string;
  mode: 'till' | 'paybill';
  category?: string;
  label?: string;
  amount?: number;
  createdAt: number;
}

export interface ReconcileResult {
  success: boolean;
  reconciled?: boolean;
  source?: string;
  liveQuery?: boolean;
  callbackConfirmed?: boolean;
  orderId?: string;
  previousOrderId?: string;
  normalizedStatus?: string;
  status?: string;
  mpesaRef?: string;
  checkoutRequestId?: string;
  failureMessage?: string;
  airtimeStatus?: string;
  airtimeProvider?: string;
  airtimeDispatchRef?: string | null;
  airtimeDispatchMessage?: string;
  airtimeDispatchedAmount?: number;
  message?: string;
}

export function getPendingStkCheckouts(): PendingStkCheckoutItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    const valid = parsed.filter(
      (item): item is PendingStkCheckoutItem =>
        Boolean(item?.orderId && item?.checkoutRequestId && now - Number(item.createdAt || 0) < MAX_AGE_MS)
    );
    if (valid.length !== parsed.length) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(valid));
    }
    return valid;
  } catch {
    return [];
  }
}

export function trackPendingStkCheckout(item: Omit<PendingStkCheckoutItem, 'createdAt'>) {
  if (!item.orderId || !item.checkoutRequestId) return;
  try {
    const current = getPendingStkCheckouts().filter(
      (x) => x.orderId !== item.orderId && x.checkoutRequestId !== item.checkoutRequestId
    );
    current.unshift({
      ...item,
      createdAt: Date.now(),
    });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current.slice(0, 15)));
  } catch {
    // Ignore storage quota restrictions
  }
}

export function resolvePendingStkCheckout(orderId?: string | null, checkoutRequestId?: string | null) {
  try {
    const current = getPendingStkCheckouts();
    const next = current.filter(
      (x) =>
        (!orderId || x.orderId !== orderId) &&
        (!checkoutRequestId || x.checkoutRequestId !== checkoutRequestId)
    );
    if (next.length !== current.length) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage quota restrictions
  }
}

export async function apiReconcilePayment(params: {
  orderId?: string;
  checkoutRequestId?: string;
  mode?: 'till' | 'paybill';
  markDefinitiveFailure?: boolean;
}): Promise<ReconcileResult> {
  const headers = await getBackendAuthHeaders();
  const res = await fetch(resolveApiUrl('/api/v1/payments/reconcile'), {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  const data = (await res.json().catch(() => ({}))) as ReconcileResult;
  if (!res.ok) {
    throw new Error(data.message || `Safaricom verification failed (${res.status})`);
  }
  return data;
}

export async function apiReconcileBatch(
  items: Array<{ orderId?: string; checkoutRequestId?: string; mode?: 'till' | 'paybill' }>
): Promise<ReconcileResult[]> {
  if (!items.length) return [];
  const headers = await getBackendAuthHeaders();
  const res = await fetch(resolveApiUrl('/api/v1/payments/reconcile'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ items: items.slice(0, 10) }),
  });
  const data = (await res.json().catch(() => ({}))) as { results?: ReconcileResult[] };
  if (!res.ok) return [];
  return Array.isArray(data.results) ? data.results : [];
}
