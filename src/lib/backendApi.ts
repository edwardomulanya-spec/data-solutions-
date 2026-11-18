import { auth } from './firebase';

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

export async function getBackendAuthHeaders(includeToken = true): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (includeToken && auth.currentUser) {
    try {
      const token = await auth.currentUser.getIdToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    } catch {
      // Ignore if session is transitioning
    }
  }
  return headers;
}

const getAuthHeaders = getBackendAuthHeaders;

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  includeAuthToken = true
): Promise<T> {
  const authHeaders = await getAuthHeaders(includeAuthToken);
  const res = await fetch(url, {
    ...init,
    headers: {
      ...authHeaders,
      ...(init.headers || {}),
    },
  });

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
  return requestJson<{ exists: boolean; id: string; data: T | null }>(
    `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
    { method: 'GET' },
    includeAuthToken
  );
}

export async function apiQueryCollection<T = Record<string, any>>(
  collectionName: string,
  options: BackendQueryOptions = {},
  includeAuthToken = true
): Promise<Array<{ id: string; data: T }>> {
  const res = await requestJson<{ docs: Array<{ id: string; data: T }> }>(
    '/api/v1/db/query',
    {
      method: 'POST',
      body: JSON.stringify({
        collection: collectionName,
        ...options,
      }),
    },
    includeAuthToken
  );
  return Array.isArray(res.docs) ? res.docs : [];
}

export async function apiSetDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  merge = false,
  includeAuthToken = true
): Promise<{ id: string }> {
  return requestJson<{ id: string }>(
    `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ data, merge }),
    },
    includeAuthToken
  );
}

export async function apiAddDoc(
  collectionName: string,
  data: Record<string, any>,
  includeAuthToken = true
): Promise<{ id: string }> {
  return requestJson<{ id: string }>(
    `/api/v1/db/doc/${encodeURIComponent(collectionName)}`,
    {
      method: 'POST',
      body: JSON.stringify({ data }),
    },
    includeAuthToken
  );
}

export async function apiUpdateDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  includeAuthToken = true
): Promise<{ id: string }> {
  return requestJson<{ id: string }>(
    `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ data }),
    },
    includeAuthToken
  );
}

export async function apiDeleteDoc(
  collectionName: string,
  docId: string,
  includeAuthToken = true
): Promise<{ id: string }> {
  return requestJson<{ id: string }>(
    `/api/v1/db/doc/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`,
    {
      method: 'DELETE',
    },
    includeAuthToken
  );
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
  orderId: string
): Promise<{ exists: boolean; order: (T & { id: string }) | null }> {
  return requestJson<{ exists: boolean; order: (T & { id: string }) | null }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}`,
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
    Boolean(auth.currentUser)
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

export async function apiGetHealthDetails(): Promise<{
  status: string;
  databaseConnected: boolean;
  architecture?: string;
  paymentModes?: Record<string, any>;
  endpoints?: string[];
  timestamp?: string;
} | null> {
  try {
    const res = await fetch('/api/v1/health');
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function apiCheckHealth(): Promise<boolean> {
  try {
    const res = await fetch('/api/v1/health');
    if (!res.ok) return false;
    const data = await res.json();
    return data?.status === 'operational';
  } catch {
    return false;
  }
}

