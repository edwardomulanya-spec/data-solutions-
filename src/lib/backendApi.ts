import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type QueryConstraint,
} from 'firebase/firestore';
import {
  auth,
  cleanFirestoreData,
  db,
  handleFirestoreError,
  isTransientNetworkFailure,
  OperationType,
} from './firebase';

export const SERVER_TIMESTAMP_SENTINEL = { __serverTimestamp: true } as const;

export interface BackendFilter {
  field: string;
  op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains';
  value: any;
}

export interface BackendQueryOptions {
  filters?: BackendFilter[];
  orderByField?: string;
  orderByDir?: 'asc' | 'desc';
  limitCount?: number;
}

const CONFIGURED_API_BASE = (() => {
  try {
    const envObj = (import.meta as any)?.env || {};
    const raw = envObj.vite_api_base_url || envObj.VITE_API_BASE_URL;
    return typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
})();

export function resolveApiUrl(pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const cleanPath = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
  return CONFIGURED_API_BASE ? `${CONFIGURED_API_BASE}${cleanPath}` : cleanPath;
}

// Keep no-op stubs solely so any caller expecting session helpers stays strictly on Firebase Auth
export function getBackendSessionToken(): string | null {
  return null;
}

export function setBackendSessionToken(_token: string | null | undefined): void {
  // Firebase Auth manages session persistence natively
}

export function clearBackendSessionToken(): void {
  // Firebase Auth manages signOut natively
}

export async function getBackendAuthHeaders(
  includeToken = true,
  forceRefresh = false
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (!includeToken) return headers;

  if (!auth.currentUser && typeof (auth as any).authStateReady === 'function') {
    await Promise.race([
      (auth as any).authStateReady().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }

  if (auth.currentUser) {
    try {
      const token = await auth.currentUser.getIdToken(forceRefresh);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    } catch {
      // Let caller/server respond with 401 if auth token cannot be refreshed
    }
  }
  return headers;
}

const getAuthHeaders = getBackendAuthHeaders;

function materializeTimestamps(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(materializeTimestamps);
  if (typeof obj === 'object') {
    if (obj.__serverTimestamp === true) return serverTimestamp();
    if (typeof obj._methodName === 'string') return obj;
    if (obj instanceof Date || typeof obj.toMillis === 'function') return obj;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) out[k] = materializeTimestamps(v);
    }
    return out;
  }
  return obj;
}

function isTransientNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    err instanceof TypeError ||
    /failed to fetch|networkerror|load failed|network request failed/i.test(msg)
  );
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  includeAuthToken = true
): Promise<T> {
  const resolvedUrl = resolveApiUrl(url);
  const canKeepAlive =
    typeof init.body === 'string' &&
    init.body.length < 60_000 &&
    (url.includes('/orders/') || url.includes('/status'));

  const executeFetch = async (forceRefreshToken: boolean): Promise<Response> => {
    const authHeaders = await getAuthHeaders(includeAuthToken, forceRefreshToken);
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetch(resolvedUrl, {
          ...init,
          ...(canKeepAlive && init.keepalive === undefined ? { keepalive: true } : {}),
          headers: {
            ...authHeaders,
            ...(init.headers || {}),
          },
        });
      } catch (fetchErr) {
        lastErr = fetchErr;
        if (attempt < 2 && isTransientNetworkError(fetchErr)) {
          await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
          continue;
        }
        throw fetchErr;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to reach backend service');
  };

  let res = await executeFetch(false);
  if (res.status === 401 && includeAuthToken && auth.currentUser) {
    res = await executeFetch(true);
  }

  const rawText = await res.text().catch(() => '');
  let payload: any = {};
  if (rawText) {
    try {
      payload = JSON.parse(rawText);
    } catch {
      payload = {};
    }
  }
  if (!res.ok || payload?.success === false) {
    const cleanTextFallback =
      rawText && !rawText.trim().startsWith('<') ? rawText.trim().slice(0, 180) : '';
    const errMsg =
      payload?.message ||
      payload?.error ||
      cleanTextFallback ||
      `Backend request failed (${res.status})`;
    const err = new Error(errMsg) as Error & { status?: number; code?: string };
    err.status = res.status;
    if (payload?.code) err.code = payload.code;
    throw err;
  }

  return payload as T;
}

export async function apiGetDoc<T = Record<string, any>>(
  collectionName: string,
  docId: string,
  includeAuthToken = true
): Promise<{ exists: boolean; id: string; data: T | null }> {
  try {
    const snap = await getDoc(doc(db, collectionName, docId));
    if (!snap.exists()) {
      return { exists: false, id: docId, data: null };
    }
    return { exists: true, id: snap.id, data: snap.data() as T };
  } catch (error) {
    if (isTransientNetworkFailure(error)) {
      try {
        const res = await requestJson<{ exists?: boolean; id?: string; data?: T | null }>(
          `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
          { method: 'GET' },
          includeAuthToken && Boolean(auth.currentUser)
        );
        return {
          exists: Boolean(res?.exists),
          id: res?.id || docId,
          data: (res?.data ?? null) as T | null,
        };
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.GET, `${collectionName}/${docId}`);
        return { exists: false, id: docId, data: null };
      }
    }
    handleFirestoreError(error, OperationType.GET, `${collectionName}/${docId}`);
    return { exists: false, id: docId, data: null };
  }
}

export async function apiQueryCollection<T = Record<string, any>>(
  collectionName: string,
  options: BackendQueryOptions = {},
  includeAuthToken = true
): Promise<Array<{ id: string; data: T }>> {
  try {
    const constraints: QueryConstraint[] = [];
    if (Array.isArray(options.filters)) {
      for (const f of options.filters) {
        constraints.push(where(f.field, f.op, f.value));
      }
    }
    if (options.orderByField) {
      constraints.push(orderBy(options.orderByField, options.orderByDir || 'asc'));
    }
    constraints.push(limit(Math.max(1, Math.min(300, Number(options.limitCount || 200)))));
    const q = query(collection(db, collectionName), ...constraints);
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, data: d.data() as T }));
  } catch (error) {
    if (isTransientNetworkFailure(error)) {
      try {
        const res = await requestJson<{ docs?: Array<{ id: string; data: T }> }>(
          '/api/v1/db/query',
          {
            method: 'POST',
            body: JSON.stringify({
              collection: collectionName,
              filters: options.filters,
              orderByField: options.orderByField,
              orderByDir: options.orderByDir,
              limitCount: options.limitCount,
            }),
          },
          includeAuthToken && Boolean(auth.currentUser)
        );
        return Array.isArray(res?.docs) ? res.docs : [];
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.LIST, collectionName);
        return [];
      }
    }
    handleFirestoreError(error, OperationType.LIST, collectionName);
    return [];
  }
}

export async function apiSetDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  merge = false,
  includeAuthToken = true
): Promise<{ id: string }> {
  const cleanData = cleanFirestoreData(data);
  try {
    const cleaned = materializeTimestamps(cleanData);
    await setDoc(doc(db, collectionName, docId), cleaned, merge ? { merge: true } : {});
    return { id: docId };
  } catch (error) {
    if (isTransientNetworkFailure(error)) {
      try {
        const res = await requestJson<{ id?: string }>(
          `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
          {
            method: 'PUT',
            body: JSON.stringify({ data: cleanData, merge }),
          },
          includeAuthToken && Boolean(auth.currentUser)
        );
        return { id: res?.id || docId };
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.WRITE, `${collectionName}/${docId}`);
        return { id: docId };
      }
    }
    handleFirestoreError(error, OperationType.WRITE, `${collectionName}/${docId}`);
    return { id: docId };
  }
}

export async function apiAddDoc(
  collectionName: string,
  data: Record<string, any>,
  includeAuthToken = true
): Promise<{ id: string }> {
  const cleanData = cleanFirestoreData(data);
  try {
    const cleaned = materializeTimestamps(cleanData);
    const ref = await addDoc(collection(db, collectionName), cleaned);
    return { id: ref.id };
  } catch (error) {
    if (isTransientNetworkFailure(error)) {
      try {
        const res = await requestJson<{ id?: string }>(
          `/api/v1/db/doc/${encodeURIComponent(collectionName)}`,
          {
            method: 'POST',
            body: JSON.stringify({ data: cleanData }),
          },
          includeAuthToken && Boolean(auth.currentUser)
        );
        return { id: res?.id || '' };
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.CREATE, collectionName);
        return { id: '' };
      }
    }
    handleFirestoreError(error, OperationType.CREATE, collectionName);
    return { id: '' };
  }
}

export async function apiUpdateDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  includeAuthToken = true
): Promise<{ id: string }> {
  const cleanData = cleanFirestoreData(data);
  try {
    const cleaned = materializeTimestamps(cleanData);
    await updateDoc(doc(db, collectionName, docId), cleaned);
    return { id: docId };
  } catch (error) {
    if (isTransientNetworkFailure(error)) {
      try {
        const res = await requestJson<{ id?: string }>(
          `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({ data: cleanData }),
          },
          includeAuthToken && Boolean(auth.currentUser)
        );
        return { id: res?.id || docId };
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.UPDATE, `${collectionName}/${docId}`);
        return { id: docId };
      }
    }
    handleFirestoreError(error, OperationType.UPDATE, `${collectionName}/${docId}`);
    return { id: docId };
  }
}

export async function apiDeleteDoc(
  collectionName: string,
  docId: string,
  includeAuthToken = true
): Promise<{ id: string }> {
  try {
    await deleteDoc(doc(db, collectionName, docId));
    return { id: docId };
  } catch (error) {
    if (isTransientNetworkFailure(error)) {
      try {
        const res = await requestJson<{ id?: string }>(
          `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
          { method: 'DELETE' },
          includeAuthToken && Boolean(auth.currentUser)
        );
        return { id: res?.id || docId };
      } catch (fallbackErr) {
        handleFirestoreError(fallbackErr, OperationType.DELETE, `${collectionName}/${docId}`);
        return { id: docId };
      }
    }
    handleFirestoreError(error, OperationType.DELETE, `${collectionName}/${docId}`);
    return { id: docId };
  }
}

export async function apiCreateOrder(orderData: Record<string, any>): Promise<string> {
  const res = await requestJson<{ orderId: string }>(
    '/api/v1/orders',
    {
      method: 'POST',
      body: JSON.stringify(orderData),
    },
    true
  );
  return res.orderId;
}

export async function apiGetOrder<T = Record<string, any>>(
  orderId: string,
  checkoutRequestId?: string
): Promise<{ exists: boolean; migratedFrom?: string; order: (T & { id: string }) | null }> {
  const query = checkoutRequestId
    ? `?checkoutRequestId=${encodeURIComponent(checkoutRequestId)}`
    : '';
  return requestJson<{ exists: boolean; migratedFrom?: string; order: (T & { id: string }) | null }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}${query}`,
    { method: 'GET' },
    true
  );
}

export async function apiUpdateOrderStatus(
  orderId: string,
  status: string,
  mpesaRef?: string,
  failureMessage?: string
): Promise<void> {
  await requestJson(
    `/api/v1/orders/${encodeURIComponent(orderId)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status, mpesaRef, failureMessage }),
    },
    true
  );
}

export async function apiValidatePasswordServer(
  password: string
): Promise<{ valid: boolean; score: number; label: string; error?: string }> {
  return requestJson<{ valid: boolean; score: number; label: string; error?: string }>(
    '/api/v1/security/validate-password',
    {
      method: 'POST',
      body: JSON.stringify({ password }),
    },
    false
  );
}

export async function apiGetOffers<T = Record<string, any>>(
  options: { includeInactive?: boolean; storeId?: string; network?: string; category?: string } = {}
): Promise<Array<T & { id: string }>> {
  const params = new URLSearchParams();
  if (options.includeInactive !== undefined) {
    params.set('includeInactive', String(options.includeInactive));
  } else {
    params.set('includeInactive', 'true');
  }
  if (options.storeId) params.set('storeId', options.storeId);
  if (options.network) params.set('network', options.network);
  if (options.category) params.set('category', options.category);

  const qs = params.toString();
  const res = await requestJson<{ offers?: Array<T & { id: string }>; bundles?: Array<T & { id: string }> }>(
    `/api/v1/offers${qs ? `?${qs}` : ''}`,
    { method: 'GET' },
    Boolean(auth.currentUser || getBackendSessionToken())
  );
  if (Array.isArray(res.offers)) return res.offers;
  if (Array.isArray(res.bundles)) return res.bundles;
  return [];
}

export async function apiCreateOffer<T = Record<string, any>>(
  offerData: Record<string, any>
): Promise<{ id: string; offer?: T & { id: string } }> {
  return requestJson<{ id: string; offer?: T & { id: string } }>(
    '/api/v1/offers',
    {
      method: 'POST',
      body: JSON.stringify(offerData),
    },
    true
  );
}

export async function apiUpdateOffer(offerId: string, offerData: Record<string, any>): Promise<{ id: string }> {
  return requestJson<{ id: string }>(
    `/api/v1/offers/${encodeURIComponent(offerId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(offerData),
    },
    true
  );
}

export async function apiDeleteOffer(offerId: string): Promise<{ id: string }> {
  return requestJson<{ id: string }>(
    `/api/v1/offers/${encodeURIComponent(offerId)}`,
    {
      method: 'DELETE',
    },
    true
  );
}

export async function apiBulkDeleteOffers(
  scope: 'all' | 'main' | string = 'main'
): Promise<{ deletedCount: number; scope: string }> {
  return requestJson<{ deletedCount: number; scope: string }>(
    '/api/v1/offers/bulk-delete',
    {
      method: 'POST',
      body: JSON.stringify({ scope }),
    },
    true
  );
}

export async function apiAdminGetUsers<T = Record<string, any>>(): Promise<T[]> {
  const res = await requestJson<{ users?: T[] }>(
    '/api/v1/admin/users',
    { method: 'GET' },
    true
  );
  return Array.isArray(res.users) ? res.users : [];
}

export async function apiAdminGetStores<T = Record<string, any>>(): Promise<T[]> {
  const res = await requestJson<{ stores?: T[] }>(
    '/api/v1/admin/stores',
    { method: 'GET' },
    true
  );
  return Array.isArray(res.stores) ? res.stores : [];
}

export async function apiAdminCreateUser<T = Record<string, any>>(
  userData: Record<string, any>
): Promise<{ uid: string; user?: T }> {
  return requestJson<{ uid: string; user?: T }>(
    '/api/v1/admin/users',
    {
      method: 'POST',
      body: JSON.stringify(userData),
    },
    true
  );
}

export async function apiAdminUpdateUser(uid: string, updates: Record<string, any>): Promise<{ uid: string }> {
  return requestJson<{ uid: string }>(
    `/api/v1/admin/users/${encodeURIComponent(uid)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(updates),
    },
    true
  );
}

export async function apiAdminDeleteUser(uid: string): Promise<{ uid: string }> {
  return requestJson<{ uid: string }>(
    `/api/v1/admin/users/${encodeURIComponent(uid)}`,
    {
      method: 'DELETE',
    },
    true
  );
}

export async function apiAdminSyncFirebaseUsers(): Promise<{
  success: boolean;
  configured: boolean;
  imported: number;
  updated: number;
  skippedDeleted: number;
  totalFirebaseUsers: number;
  message: string;
}> {
  return requestJson(
    '/api/v1/admin/users/sync-firebase',
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
    true
  );
}

export async function apiGetHealthDetails(): Promise<{
  status: string;
  databaseConnected: boolean;
  architecture?: string;
  paymentModes?: Record<string, any>;
  endpoints?: string[];
  timestamp?: string;
} | null> {
  try {
    const res = await fetch(resolveApiUrl('/api/v1/health'));
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function apiCheckHealth(): Promise<boolean> {
  try {
    const res = await fetch(resolveApiUrl('/api/v1/health'));
    if (!res.ok) return false;
    const data = await res.json();
    return data?.status === 'operational';
  } catch {
    return false;
  }
}

export async function apiGetInstalipaDefaults(): Promise<{
  success: boolean;
  defaults: import('../types').InstalipaDefaults;
  gatewayReady: boolean;
}> {
  return requestJson('/api/v1/instalipa/defaults', { method: 'GET' }, false);
}

export async function apiGetInstalipaConfig(): Promise<import('../types').InstalipaConfigSummary> {
  const res = await requestJson<{
    config: import('../types').InstalipaConfigSummary;
    defaults?: import('../types').InstalipaDefaults;
  }>(
    '/api/v1/admin/instalipa-config',
    { method: 'GET' },
    true
  );
  return { ...res.config, ...(res.defaults ? { defaults: res.defaults } : {}) };
}

export async function apiSaveInstalipaConfig(payload: {
  enabled: boolean;
  environment: 'sandbox' | 'production';
  apiUrl: string;
  apiKey?: string;
  secretKey?: string;
  accountId?: string;
}): Promise<{
  config: import('../types').InstalipaConfigSummary;
  defaults?: import('../types').InstalipaDefaults;
  retrySummary?: { attempted: number; dispatched: number; failed: number; skipped: boolean } | null;
  message?: string;
}> {
  return requestJson(
    '/api/v1/admin/instalipa-config',
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiRetryPendingAirtime(): Promise<{
  success: boolean;
  attempted: number;
  dispatched: number;
  failed: number;
  skipped: boolean;
  message?: string;
}> {
  return requestJson(
    '/api/v1/admin/airtime/retry-pending',
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
    true
  );
}

export async function apiDispatchAirtime(orderId: string): Promise<{
  success: boolean;
  airtimeStatus: string;
  airtimeDispatchRef?: string | null;
  airtimeDispatchMessage?: string;
  airtimeDispatchedAmount?: number;
}> {
  return requestJson(
    '/api/v1/admin/airtime/dispatch',
    {
      method: 'POST',
      body: JSON.stringify({ orderId }),
    },
    true
  );
}

export interface PaybillMonitorEventItem {
  txId: string;
  shortCode: string;
  accountReference: string;
  msisdn: string;
  maskedPhone: string;
  amount: number;
  network: string;
  source: 'c2b_webhook' | 'pull_api_background' | 'manual_poll' | 'b2c_webhook' | 'b2c_reconcile';
  status: string;
  airtimeStatus?: string;
  airtimeDispatchRef?: string | null;
  detectedAt: string;
  message: string;
}

export interface PaybillMonitorSnapshot {
  active: boolean;
  pollIntervalMs: number;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastB2cCheckAt?: string | null;
  lastError: string | null;
  pollCount: number;
  pullApiSupported: boolean | null;
  pullApiMessage: string;
  b2cLiveStatus?: string;
  pendingPaymentsChecked?: number;
  c2bRegisteredShortcodes: string[];
  totalScannedTx: number;
  totalAirtimeAwarded: number;
  pendingAirtimeQueueSize: number;
  configuredTargetsCount: number;
  targets: Array<{
    source: 'system' | 'store';
    storeId: string | null;
    shortCode: string;
    environment: 'sandbox' | 'production';
    hasValidCallbackUrl: boolean;
  }>;
  recentEvents: PaybillMonitorEventItem[];
}

export async function apiAdminGetPaybillMonitor(): Promise<{
  success: boolean;
  monitor: PaybillMonitorSnapshot;
}> {
  return requestJson('/api/v1/admin/mpesa/paybill-monitor', { method: 'GET' }, true);
}

export async function apiAdminPollPaybillNow(): Promise<{
  success: boolean;
  scannedTransactions: number;
  awardedCount: number;
  errors: string[];
  monitor: PaybillMonitorSnapshot;
  message: string;
}> {
  return requestJson(
    '/api/v1/admin/mpesa/paybill-monitor/poll',
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
    true
  );
}

export async function apiAdminRegisterC2BUrls(): Promise<{
  success: boolean;
  environment?: string;
  shortCode?: string;
  confirmationUrl?: string;
  validationUrl?: string;
  message: string;
}> {
  return requestJson(
    '/api/v1/admin/mpesa/c2b-register',
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
    true
  );
}

export async function apiSyncCurrentUser(payload: {
  email?: string | null;
  displayName?: string | null;
  phone?: string | null;
  accountIntent?: 'store_owner' | 'agent' | 'customer';
  storeId?: string | null;
  storeSlug?: string | null;
  storeNumber?: string | null;
  statusOverride?: string;
} = {}): Promise<{ success: boolean; created: boolean; user: import('../types').UserProfile; sessionToken?: string }> {
  return requestJson<{
    success: boolean;
    created: boolean;
    user: import('../types').UserProfile;
    sessionToken?: string;
  }>(
    '/api/v1/users/me',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiFetchMySession(): Promise<{
  success: boolean;
  created: boolean;
  user: import('../types').UserProfile;
  sessionToken?: string;
}> {
  return requestJson<{
    success: boolean;
    created: boolean;
    user: import('../types').UserProfile;
    sessionToken?: string;
  }>('/api/v1/users/me', { method: 'GET' }, true);
}

export async function apiUpdateCurrentUser(updates: {
  displayName?: string;
  phone?: string | null;
  photoURL?: string | null;
  password?: string;
}): Promise<{ success: boolean; user: import('../types').UserProfile }> {
  return requestJson(
    '/api/v1/users/me',
    {
      method: 'PUT',
      body: JSON.stringify(updates),
    },
    true
  );
}

export async function apiGetMyOrders<T = Record<string, any>>(): Promise<Array<T & { id: string }>> {
  const res = await requestJson<{ orders?: Array<T & { id: string }> }>(
    '/api/v1/users/me/orders',
    { method: 'GET' },
    true
  );
  return Array.isArray(res.orders) ? res.orders : [];
}

export async function apiGetMyPayments<T = Record<string, any>>(): Promise<Array<T & { id: string }>> {
  const res = await requestJson<{ payments?: Array<T & { id: string }> }>(
    '/api/v1/users/me/payments',
    { method: 'GET' },
    true
  );
  return Array.isArray(res.payments) ? res.payments : [];
}

export async function apiCreateManualPayment(payload: {
  orderId: string;
  paymentMethod?: 'paybill' | 'till';
  payerPhone?: string;
  mpesaCode?: string;
  accountReference?: string | null;
}): Promise<{
  success: boolean;
  paymentId: string;
  orderId: string;
  status: string;
  verified: boolean;
  paymentMethod: string;
  paybillNumber: string | null;
  tillNumber: string | null;
  accountReference: string | null;
  exactAmount: number;
  instructions: string[];
}> {
  return requestJson(
    '/api/v1/payments/manual',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    Boolean(auth.currentUser || getBackendSessionToken())
  );
}

export async function apiGetPayment<T = Record<string, any>>(paymentId: string): Promise<{
  success: boolean;
  payment: (T & { id: string }) | null;
}> {
  return requestJson(
    `/api/v1/payments/${encodeURIComponent(paymentId)}`,
    { method: 'GET' },
    true
  );
}

export async function apiVerifyStore(
  storeSlugOrId: string,
  token?: string
): Promise<{ success: boolean; store?: import('../types').Store; message: string }> {
  return requestJson(
    '/api/v1/stores/verify',
    {
      method: 'POST',
      body: JSON.stringify({ storeSlugOrId, token }),
    },
    Boolean(auth.currentUser || getBackendSessionToken())
  );
}

export async function apiAdminGetDashboardStats(): Promise<{
  totalUsers: number;
  totalOffers: number;
  activeOffers: number;
  totalStores: number;
  totalOrders: number;
  completedOrders: number;
  pendingOrders: number;
  failedOrders: number;
  totalRevenue: number;
  successfulPayments: number;
  pendingPayments: number;
  failedPayments: number;
}> {
  const res = await requestJson<{ stats: any }>(
    '/api/v1/admin/dashboard',
    { method: 'GET' },
    true
  );
  return res.stats;
}

export async function apiAdminGetPayments(params?: { status?: string; search?: string }): Promise<{
  payments: Array<Record<string, any>>;
  callbacks: Array<Record<string, any>>;
}> {
  const qs = new URLSearchParams();
  if (params?.status) qs.set('status', params.status);
  if (params?.search) qs.set('search', params.search);
  const query = qs.toString() ? `?${qs.toString()}` : '';
  const res = await requestJson<{ payments?: any[]; callbacks?: any[] }>(
    `/api/v1/admin/payments${query}`,
    { method: 'GET' },
    true
  );
  return {
    payments: Array.isArray(res.payments) ? res.payments : [],
    callbacks: Array.isArray(res.callbacks) ? res.callbacks : [],
  };
}

export async function apiAdminReconcilePayment(
  paymentId: string,
  payload: { mpesaCode: string; paidAmount?: number }
): Promise<{ success: boolean; paymentId: string; orderId: string; mpesaCode: string; message: string }> {
  return requestJson(
    `/api/v1/admin/payments/${encodeURIComponent(paymentId)}/reconcile`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiAdminGetActivities(): Promise<Array<Record<string, any>>> {
  const res = await requestJson<{ activities?: any[] }>(
    '/api/v1/admin/activities',
    { method: 'GET' },
    true
  );
  return Array.isArray(res.activities) ? res.activities : [];
}

export async function apiGetMyWallet(): Promise<{
  wallet: import('../types').StoreWallet;
  transactions: import('../types').WalletTransaction[];
}> {
  const res = await requestJson<{
    wallet: import('../types').StoreWallet;
    transactions?: import('../types').WalletTransaction[];
  }>('/api/v1/wallets/me', { method: 'GET' }, true);
  return {
    wallet: res.wallet,
    transactions: Array.isArray(res.transactions) ? res.transactions : [],
  };
}

export async function apiRequestWalletWithdrawal(payload: {
  amount: number;
  phone: string;
  note?: string;
}): Promise<{
  success: boolean;
  transaction: import('../types').WalletTransaction;
  wallet: import('../types').StoreWallet;
  message?: string;
}> {
  return requestJson(
    '/api/v1/wallets/withdraw',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiGetStoreSubscriptions(storeId: string): Promise<{
  success: boolean;
  store: import('../types').Store;
  activeSubscription: Record<string, any> | null;
  isActiveWithinPeriod: boolean;
  remainingMs: number;
  remainingDays: number;
  subscriptions: Array<Record<string, any>>;
}> {
  return requestJson(
    `/api/v1/stores/${encodeURIComponent(storeId)}/subscriptions`,
    { method: 'GET' },
    true
  );
}

export async function apiActivateStoreSubscription(
  storeId: string,
  payload: {
    planId?: string;
    plan?: string;
    planName?: string;
    monthlyFee?: number;
    amount?: number;
    durationDays?: number;
    mpesaReceipt?: string;
    orderId?: string;
  }
): Promise<{
  success: boolean;
  store: import('../types').Store;
  subscriptionRecord: Record<string, any>;
  message?: string;
}> {
  return requestJson(
    `/api/v1/stores/${encodeURIComponent(storeId)}/subscriptions/activate`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiAdminGetSubscriptions(): Promise<{
  success: boolean;
  summary: { total: number; active: number; expired: number; superseded: number };
  subscriptions: Array<Record<string, any>>;
}> {
  return requestJson('/api/v1/admin/subscriptions', { method: 'GET' }, true);
}

export async function apiAdminSetOfferCommission(
  offerId: string,
  commission: number
): Promise<{ success: boolean; offerId: string; commission: number; message: string }> {
  return requestJson(
    `/api/v1/admin/offers/${encodeURIComponent(offerId)}/commission`,
    {
      method: 'POST',
      body: JSON.stringify({ commission }),
    },
    true
  );
}

export async function apiAdminGetWallets(): Promise<{
  success: boolean;
  wallets: import('../types').StoreWallet[];
  transactions: import('../types').WalletTransaction[];
}> {
  const res = await requestJson<{
    success: boolean;
    wallets?: import('../types').StoreWallet[];
    transactions?: import('../types').WalletTransaction[];
  }>('/api/v1/admin/wallets', { method: 'GET' }, true);
  return {
    success: Boolean(res.success),
    wallets: Array.isArray(res.wallets) ? res.wallets : [],
    transactions: Array.isArray(res.transactions) ? res.transactions : [],
  };
}

export async function apiAdminCreditStoreWallet(payload: {
  uid: string;
  amount: number;
  storeId?: string | null;
  storeName?: string | null;
  storeSlug?: string | null;
  ownerEmail?: string | null;
  ownerName?: string | null;
  phone?: string | null;
  weekLabel?: string | null;
  note?: string | null;
}): Promise<{
  success: boolean;
  wallet: import('../types').StoreWallet;
  transaction: import('../types').WalletTransaction;
}> {
  return requestJson(
    '/api/v1/admin/wallets/credit',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiAdminProcessWalletWithdrawal(
  txId: string,
  payload: { action: 'approve' | 'reject'; mpesaReceipt?: string | null }
): Promise<{
  success: boolean;
  wallet: import('../types').StoreWallet;
  transaction: import('../types').WalletTransaction;
}> {
  return requestJson(
    `/api/v1/admin/wallets/withdrawals/${encodeURIComponent(txId)}`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export type OtpPurposeClient =
  | 'signup_verify'
  | 'login_verify'
  | 'password_reset'
  | 'email_change_verify'
  | 'phone_change_verify';

export type AdminBroadcastColor =
  | 'emerald'
  | 'indigo'
  | 'amber'
  | 'crimson'
  | 'sky'
  | 'purple'
  | 'slate';

export async function apiSendEmailOtp(payload: {
  email: string;
  purpose: OtpPurposeClient;
  name?: string;
}): Promise<{
  success: boolean;
  otpId: string;
  maskedEmail: string;
  expiresInSeconds: number;
  senderEmail: string;
  message: string;
}> {
  return requestJson(
    '/api/v1/auth/otp/send',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    payload.purpose === 'login_verify'
  );
}

export async function apiVerifyEmailOtp(payload: {
  email: string;
  purpose: OtpPurposeClient;
  code: string;
}): Promise<{
  success: boolean;
  email: string;
  verificationToken: string;
  message: string;
}> {
  return requestJson(
    '/api/v1/auth/otp/verify',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    false
  );
}

export async function apiInitiateLoginOtp(payload: {
  email?: string;
  password?: string;
  firebaseIdToken?: string;
}): Promise<{
  success: boolean;
  otpRequired: boolean;
  challengeToken: string;
  maskedEmail: string;
  expiresInSeconds: number;
  senderEmail: string;
  message: string;
}> {
  return requestJson(
    '/api/v1/auth/login-initiate',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    false
  );
}

export async function apiVerifyLoginOtp(payload: {
  challengeToken: string;
  code: string;
}): Promise<{
  success: boolean;
  user: import('../types').UserProfile;
  sessionToken: string;
}> {
  const res = await requestJson<{
    success: boolean;
    user: import('../types').UserProfile;
    sessionToken: string;
  }>(
    '/api/v1/auth/login-verify',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
  if (res?.sessionToken) {
    setBackendSessionToken(res.sessionToken);
  }
  return res;
}

export async function apiResetPasswordWithOtp(payload: {
  email: string;
  code: string;
  newPassword: string;
}): Promise<{
  success: boolean;
  firebaseSynced?: boolean;
  message: string;
}> {
  return requestJson(
    '/api/v1/auth/forgot-password/reset',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    false
  );
}

export async function apiSendStoreDocumentsEmail(
  storeIdOrSlug: string,
  payload: {
    recipientEmail?: string;
    storeUrl?: string;
    licenseUrl?: string;
    attachments: Array<{ filename: string; dataUrl: string }>;
  }
): Promise<{
  success: boolean;
  emailSent: boolean;
  recipients: string[];
  attachmentsCount: number;
  message: string;
}> {
  return requestJson(
    `/api/v1/stores/${encodeURIComponent(storeIdOrSlug)}/send-documents-email`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiResendAccountDetailsEmail(payload?: {
  targetUid?: string;
  recipientEmail?: string;
  attachments?: Array<{ filename: string; dataUrl: string }>;
}): Promise<{
  success: boolean;
  emailSent: boolean;
  recipient: string;
  attachmentsCount: number;
  message: string;
}> {
  return requestJson(
    '/api/v1/account/resend-details-email',
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    },
    true
  );
}

export async function apiSendDailySalesReport(payload?: {
  targetUid?: string;
  date?: string;
  allStores?: boolean;
}): Promise<{
  success: boolean;
  emailSent: boolean;
  reportDate: string;
  sentCount?: number;
  message: string;
  summary?: {
    totalOrders: number;
    totalSalesAmount: number;
    totalCommissionEarned: number;
    walletAvailable: number;
  };
}> {
  return requestJson(
    '/api/v1/reports/daily-sales/send',
    {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    },
    true
  );
}

export async function apiGetMyNotifications(): Promise<{
  success: boolean;
  unreadCount: number;
  notifications: import('../types').SystemNotificationRecord[];
}> {
  return requestJson('/api/v1/notifications', { method: 'GET' }, true);
}

export async function apiMarkNotificationRead(notificationId: string): Promise<{ success: boolean }> {
  return requestJson(
    `/api/v1/notifications/${encodeURIComponent(notificationId)}/read`,
    { method: 'POST', body: JSON.stringify({}) },
    true
  );
}

export async function apiMarkAllNotificationsRead(): Promise<{ success: boolean; updated: number }> {
  return requestJson('/api/v1/notifications/read-all', { method: 'POST', body: JSON.stringify({}) }, true);
}

export async function apiDeleteNotification(notificationId: string): Promise<{ success: boolean; deletedId: string }> {
  return requestJson(
    `/api/v1/notifications/${encodeURIComponent(notificationId)}`,
    { method: 'DELETE' },
    true
  );
}

export async function apiClearAllNotifications(): Promise<{ success: boolean; deleted: number }> {
  return requestJson('/api/v1/notifications', { method: 'DELETE' }, true);
}

export async function apiAdminGetEmailConfig(): Promise<import('../types').SmtpConfigSummary> {
  const res = await requestJson<{ config: import('../types').SmtpConfigSummary }>(
    '/api/v1/admin/email-config',
    { method: 'GET' },
    true
  );
  return res.config;
}

export async function apiAdminSaveEmailConfig(payload: {
  enabled: boolean;
  app_password?: string;
  pass?: string;
}): Promise<{ success: boolean; message: string; config: import('../types').SmtpConfigSummary }> {
  return requestJson(
    '/api/v1/admin/email-config',
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiAdminSendTestEmail(to?: string): Promise<{ success: boolean; message: string }> {
  return requestJson(
    '/api/v1/admin/email-test',
    {
      method: 'POST',
      body: JSON.stringify({ ...(to ? { to } : {}) }),
    },
    true
  );
}

export async function apiCheckIdentityAvailability(payload: {
  email?: string;
  phone?: string;
  excludeUid?: string | null;
  excludeStoreId?: string | null;
  allowCallerOwnAccount?: boolean;
}): Promise<{
  success: boolean;
  emailAvailable: boolean;
  emailTaken: boolean;
  emailReason?: string | null;
  phoneAvailable: boolean;
  phoneTaken: boolean;
  phoneReason?: string | null;
}> {
  return requestJson(
    '/api/v1/identity/check-availability',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    Boolean(auth.currentUser)
  );
}

export async function apiRequestContactChangeOtp(
  payload:
    | { type: 'email'; newEmail: string; confirmEmail: string }
    | { type: 'phone'; newPhone: string }
    | { type: 'store_name'; storeId: string; newStoreName: string }
): Promise<{
  success: boolean;
  type: 'email' | 'phone' | 'store_name';
  targetEmail: string;
  maskedEmail: string;
  newPhone?: string;
  storeId?: string;
  newStoreName?: string;
  expiresInSeconds: number;
  message: string;
}> {
  return requestJson(
    '/api/v1/account/change-contact/send-otp',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiVerifyContactChangeOtp(
  payload:
    | { type: 'email'; newEmail: string; code: string }
    | { type: 'phone'; newPhone: string; code: string }
    | { type: 'store_name'; storeId: string; newStoreName: string; code: string }
): Promise<{
  success: boolean;
  type: 'email' | 'phone' | 'store_name';
  user: import('../types').UserProfile;
  sessionToken?: string;
  updatedStoresCount?: number;
  loginLink?: string;
  oldEmailDeleted?: boolean;
  storeId?: string;
  newStoreName?: string;
  siteTitle?: string;
  store?: import('../types').Store;
  message: string;
}> {
  const res = await requestJson<{
    success: boolean;
    type: 'email' | 'phone' | 'store_name';
    user: import('../types').UserProfile;
    sessionToken?: string;
    updatedStoresCount?: number;
    loginLink?: string;
    oldEmailDeleted?: boolean;
    storeId?: string;
    newStoreName?: string;
    siteTitle?: string;
    store?: import('../types').Store;
    message: string;
  }>(
    '/api/v1/account/change-contact/verify',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
  if (res?.sessionToken) {
    setBackendSessionToken(res.sessionToken);
  }
  return res;
}

export async function apiAdminBroadcastEmail(payload: {
  subject: string;
  message: string;
  cardColor: AdminBroadcastColor;
  audience: 'all' | 'store_owners' | 'customers' | 'custom';
  customEmails?: string[] | string;
}): Promise<{
  success: boolean;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  failedEmails?: string[];
  cardColor: AdminBroadcastColor;
  audience: string;
  message: string;
}> {
  return requestJson(
    '/api/v1/admin/broadcast-email',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiGetPublicMpesaConfig(storeId?: string | null): Promise<{
  tillNumber?: string;
  tillStoreNumber?: string;
  paybillNumber?: string;
  storeCapabilities?: import('../types').StoreMpesaCapabilities;
  instalipaDefaults?: import('../types').InstalipaDefaults;
}> {
  const qs = storeId && storeId !== 'main' ? `?storeId=${encodeURIComponent(storeId)}` : '';
  const res = await requestJson<{
    success: boolean;
    config?: {
      tillNumber?: string;
      tillStoreNumber?: string;
      paybillNumber?: string;
      storeCapabilities?: import('../types').StoreMpesaCapabilities;
      instalipaDefaults?: import('../types').InstalipaDefaults;
    };
  }>(`/api/v1/mpesa/config${qs}`, { method: 'GET' }, false);
  return res.config || {};
}

export async function apiGetStoreCredentials(storeId?: string | null): Promise<{
  success: boolean;
  credentials: import('../types').StoreMpesaCredentialsSummary;
}> {
  const qs = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
  return requestJson(`/api/v1/store/credentials${qs}`, { method: 'GET' }, true);
}

export async function apiSaveStoreCredentials(payload: {
  storeId: string;
  enabled: boolean;
  credentialMode: import('../types').StoreCredentialMode;
  environment?: 'production' | 'sandbox';
  clearKeys?: boolean;
  paybill?: {
    consumerKey?: string;
    consumerSecret?: string;
    passkey?: string;
    shortCode?: string;
  };
  till?: {
    consumerKey?: string;
    consumerSecret?: string;
    passkey?: string;
    storeNumber?: string;
    tillNumber?: string;
  };
}): Promise<{
  success: boolean;
  credentials: import('../types').StoreMpesaCredentialsSummary;
  message: string;
}> {
  return requestJson(
    '/api/v1/store/credentials',
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiDeleteStoreCredentials(storeId: string): Promise<{
  success: boolean;
  credentials: import('../types').StoreMpesaCredentialsSummary;
  message: string;
}> {
  return requestJson(
    `/api/v1/store/credentials?storeId=${encodeURIComponent(storeId)}`,
    { method: 'DELETE' },
    true
  );
}

export async function apiTestStoreCredentials(payload: {
  storeId: string;
  mode: 'paybill' | 'till';
  environment?: 'production' | 'sandbox';
  paybill?: { consumerKey?: string; consumerSecret?: string };
  till?: { consumerKey?: string; consumerSecret?: string };
}): Promise<{
  success: boolean;
  mode: 'paybill' | 'till';
  environment: 'production' | 'sandbox';
  message: string;
  tokenPreview?: string;
}> {
  return requestJson(
    '/api/v1/store/credentials/test',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    true
  );
}

export async function apiGetSubscriptionPlans(activeOnly = false): Promise<import('../types').SubscriptionPlanItem[]> {
  const qs = activeOnly ? '?activeOnly=true' : '';
  const res = await requestJson<{
    success: boolean;
    plans?: import('../types').SubscriptionPlanItem[];
  }>(`/api/v1/subscription-plans${qs}`, { method: 'GET' }, false);
  return Array.isArray(res?.plans) ? res.plans : [];
}

export async function apiSaveSubscriptionPlan(
  plan: import('../types').SubscriptionPlanItem & { originalId?: string }
): Promise<{
  success: boolean;
  plan: import('../types').SubscriptionPlanItem;
  plans: import('../types').SubscriptionPlanItem[];
  updatedStoresCount?: number;
  message?: string;
}> {
  const targetId = plan.originalId || plan.id;
  if (targetId) {
    return requestJson(
      `/api/v1/admin/subscription-plans/${encodeURIComponent(targetId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(plan),
      },
      true
    );
  }
  return requestJson(
    '/api/v1/admin/subscription-plans',
    {
      method: 'POST',
      body: JSON.stringify(plan),
    },
    true
  );
}

export async function apiPatchSubscriptionPlan(
  planId: string,
  updates: Partial<import('../types').SubscriptionPlanItem>
): Promise<{
  success: boolean;
  plan: import('../types').SubscriptionPlanItem;
  plans: import('../types').SubscriptionPlanItem[];
  message?: string;
}> {
  return requestJson(
    `/api/v1/admin/subscription-plans/${encodeURIComponent(planId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(updates),
    },
    true
  );
}

export async function apiDeleteSubscriptionPlan(planId: string): Promise<{
  success: boolean;
  id: string;
  plans: import('../types').SubscriptionPlanItem[];
  message?: string;
}> {
  return requestJson(
    `/api/v1/admin/subscription-plans/${encodeURIComponent(planId)}`,
    { method: 'DELETE' },
    true
  );
}

export async function apiRestoreDefaultSubscriptionPlans(): Promise<{
  success: boolean;
  plans: import('../types').SubscriptionPlanItem[];
  message?: string;
}> {
  return requestJson(
    '/api/v1/admin/subscription-plans/restore-defaults',
    { method: 'POST', body: JSON.stringify({}) },
    true
  );
}

