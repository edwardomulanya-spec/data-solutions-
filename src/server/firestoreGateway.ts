import crypto from 'crypto';
import {
  fsAddDoc,
  fsDeleteDoc,
  fsGetDoc,
  fsListDocs,
  fsPatchDoc,
  fsRunQuery,
  fsSetDoc,
  fsTestConnection,
  generateInternalUserId,
  getFirestoreRestConfig,
  isoToTimestampObj,
  runWithRequestAuth,
  type FsFilterSpec,
  type FsQueryOptions,
  type FsWhereOp,
} from './firestoreRest.js';
import {
  buildLookupDocId,
  deleteAccountLookup,
  deleteAllAccountLookupsForUid,
  isSuperAdminTokenUser,
  normalizePhoneNumber,
  verifyFirebaseIdToken,
  type VerifiedFirebaseUser,
} from './authVerifier.js';
import { sanitizeIncomingPayload, validateSafePlainText } from './inputSanitizer.js';

export {
  verifyFirebaseIdToken,
  generateInternalUserId,
  isoToTimestampObj,
  runWithRequestAuth,
  getFirestoreRestConfig,
  fsTestConnection,
  type VerifiedFirebaseUser,
};

export const ALLOWED_COLLECTIONS = new Set([
  'bundles',
  'offers',
  'stores',
  'site_settings',
  'roles',
  'orders',
  'payments',
  'referral_codes',
  'users',
  'admins',
  'deleted_accounts',
  'account_lookups',
  'account_change_requests',
  'payment_callbacks',
  'reviews',
  'subscription_plans',
  'api_keys',
  'notifications',
  'voucher_codes',
  'admin_activity_logs',
  'order_status_history',
  'store_wallets',
  'wallet_transactions',
  'store_subscriptions',
  'email_logs',
  'test',
]);

export type WhereFilterOp = FsWhereOp;
export type DbFilterSpec = FsFilterSpec;
export type DbQueryOptions = FsQueryOptions;

export interface DbCallOptions {
  system?: boolean;
  bearerToken?: string | null;
}

export interface CallerContext {
  signedIn: boolean;
  uid: string | null;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
  isSuperAdmin: boolean;
  isAdmin: boolean;
  isDeleted: boolean;
  role: string;
  status: string;
  signInProvider: string;
  verifiedViaFirebase: boolean;
  bearerToken: string | null;
  userDoc: Record<string, any> | null;
  userProfile: Record<string, any> | null;
  hasPermission: (perm: string) => boolean;
}

export const PAYMENT_EXPIRY_WINDOW_MS = 2 * 60 * 60 * 1000;

export function assertValidCollectionName(name: string): void {
  if (!ALLOWED_COLLECTIONS.has(name)) {
    throw createGatewayError(`Collection "${name}" is not allowed.`, 400, 'invalid-argument');
  }
}

export function assertValidDocId(id: string): void {
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 128 ||
    !/^[a-zA-Z0-9_\-:.]+$/.test(id) ||
    id.includes('..')
  ) {
    throw createGatewayError(`Invalid document ID "${id}".`, 400, 'invalid-argument');
  }
}

function createGatewayError(
  message: string,
  status = 400,
  code = 'invalid-argument'
): Error & { status: number; code: string } {
  const err = new Error(message) as Error & { status: number; code: string };
  err.status = status;
  err.code = code;
  return err;
}

function normalizeServerTimestamps(obj: any): any {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(normalizeServerTimestamps);
  if (typeof obj === 'object') {
    if (obj.__serverTimestamp === true) {
      return isoToTimestampObj(new Date().toISOString());
    }
    if (typeof obj.seconds === 'number' && typeof obj.nanoseconds === 'number' && Object.keys(obj).length <= 3) {
      return obj;
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) out[k] = normalizeServerTimestamps(v);
    }
    return out;
  }
  return obj;
}

export async function resolveCallerContext(idToken?: string | null): Promise<CallerContext> {
  const guest: CallerContext = {
    signedIn: false,
    uid: null,
    email: null,
    emailVerified: false,
    name: null,
    picture: null,
    isSuperAdmin: false,
    isAdmin: false,
    isDeleted: false,
    role: 'guest',
    status: 'guest',
    signInProvider: 'anonymous',
    verifiedViaFirebase: false,
    bearerToken: null,
    userDoc: null,
    userProfile: null,
    hasPermission: () => false,
  };

  if (!idToken || !String(idToken).trim()) return guest;

  const cleanToken = String(idToken).trim();
  const decoded = await verifyFirebaseIdToken(cleanToken);
  const isSuper = isSuperAdminTokenUser(decoded);

  let userDoc: Record<string, any> | null = null;
  let hasAdminDoc = false;
  let isDeleted = false;

  try {
    const [uRes, aRes, dRes] = await Promise.all([
      fsGetDoc('users', decoded.uid, cleanToken).catch(() => ({ exists: false, data: null })),
      fsGetDoc('admins', decoded.uid, cleanToken).catch(() => ({ exists: false, data: null })),
      fsGetDoc('deleted_accounts', decoded.uid, cleanToken).catch(() => ({ exists: false, data: null })),
    ]);
    if (uRes.exists && uRes.data) userDoc = uRes.data;
    hasAdminDoc = Boolean(aRes.exists);
    isDeleted = Boolean(dRes.exists);
  } catch {
    // Allow token-level context to proceed
  }

  if (isDeleted && !isSuper) {
    throw createGatewayError('This account has been deactivated.', 403, 'ACCOUNT_DELETED');
  }

  const perms: Record<string, any> = userDoc?.customPermissions || {};
  const hasAdminRole =
    userDoc?.status === 'approved' &&
    (['admin', 'super_admin', 'manager'].includes(String(userDoc?.role || '')) ||
      perms.approve_users === true ||
      perms.manage_bundles === true ||
      perms.manage_orders === true);
  const isAdmin = isSuper || hasAdminDoc || hasAdminRole;

  return {
    signedIn: true,
    uid: decoded.uid,
    email: (userDoc?.email || decoded.email || null)?.toLowerCase() || null,
    emailVerified: Boolean(decoded.emailVerified),
    name: userDoc?.displayName || decoded.name || null,
    picture: userDoc?.photoURL || decoded.picture || null,
    isSuperAdmin: isSuper,
    isAdmin,
    isDeleted,
    role: isSuper ? 'super_admin' : String(userDoc?.role || 'user'),
    status: String(userDoc?.status || 'approved'),
    signInProvider: String(decoded.signInProvider || userDoc?.authProvider || 'password'),
    verifiedViaFirebase: true,
    bearerToken: cleanToken,
    userDoc,
    userProfile: userDoc,
    hasPermission: (perm: string) => {
      if (isSuper) return true;
      if (hasAdminDoc || (userDoc?.status === 'approved' && ['admin', 'super_admin'].includes(String(userDoc?.role || '')))) {
        return true;
      }
      return perms[perm] === true;
    },
  };
}

function extractBearer(caller?: string | CallerContext | null, opts?: DbCallOptions): string | null | undefined {
  if (opts?.bearerToken) return opts.bearerToken;
  if (typeof caller === 'string' && caller.trim()) return caller.trim();
  if (caller && typeof caller === 'object' && caller.bearerToken) return caller.bearerToken;
  return undefined;
}

export async function dbGetDoc(
  collection: string,
  docId: string,
  caller?: string | CallerContext | null,
  opts?: DbCallOptions
): Promise<{ exists: boolean; id: string; data: Record<string, any> | null }> {
  assertValidCollectionName(collection);
  assertValidDocId(docId);
  return fsGetDoc(collection, docId, extractBearer(caller, opts));
}

export async function dbQueryCollection(
  collection: string,
  options: DbQueryOptions = {},
  caller?: string | CallerContext | null,
  opts?: DbCallOptions
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  assertValidCollectionName(collection);
  return fsRunQuery(collection, options, extractBearer(caller, opts));
}

export async function dbSetDoc(
  collection: string,
  docId: string,
  data: Record<string, any>,
  merge = false,
  caller?: string | CallerContext | null,
  opts?: DbCallOptions
): Promise<{ id: string }> {
  assertValidCollectionName(collection);
  assertValidDocId(docId);
  const sanitized = normalizeServerTimestamps(sanitizeIncomingPayload(data || {}));
  return fsSetDoc(collection, docId, sanitized, merge, extractBearer(caller, opts));
}

export async function dbAddDoc(
  collection: string,
  data: Record<string, any>,
  caller?: string | CallerContext | null,
  opts?: DbCallOptions
): Promise<{ id: string }> {
  assertValidCollectionName(collection);
  const sanitized = normalizeServerTimestamps(sanitizeIncomingPayload(data || {}));
  return fsAddDoc(collection, sanitized, extractBearer(caller, opts));
}

export async function dbUpdateDoc(
  collection: string,
  docId: string,
  data: Record<string, any>,
  caller?: string | CallerContext | null,
  opts?: DbCallOptions
): Promise<{ id: string }> {
  assertValidCollectionName(collection);
  assertValidDocId(docId);
  const sanitized = normalizeServerTimestamps(sanitizeIncomingPayload(data || {}));
  return fsPatchDoc(collection, docId, sanitized, extractBearer(caller, opts));
}

export async function dbDeleteDoc(
  collection: string,
  docId: string,
  caller?: string | CallerContext | null,
  opts?: DbCallOptions
): Promise<{ id: string }> {
  assertValidCollectionName(collection);
  assertValidDocId(docId);
  if (collection === 'users') {
    await deleteAllAccountLookupsForUid(docId, extractBearer(caller, opts)).catch(() => {});
  }
  return fsDeleteDoc(collection, docId, extractBearer(caller, opts));
}

export async function withDbTransaction<T>(fn: () => T | Promise<T>): Promise<T> {
  return await fn();
}

export interface GlobalIdentityConflictResult {
  conflict: boolean;
  reason?: string;
  matchedSource?: 'users' | 'stores' | 'account_lookups';
  matchedUid?: string | null;
  matchedStoreId?: string | null;
}

export async function checkGlobalEmailConflict(
  email: string,
  opts: {
    excludeUid?: string | null;
    excludeStoreId?: string | null;
    allowSameOwnerUid?: string | null;
    excludeOwnStoresForUid?: string | null;
  } = {}
): Promise<GlobalIdentityConflictResult> {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) return { conflict: false };

  const emailLookupDocId = buildLookupDocId('email', cleanEmail);
  const [lookupSnap, usersByEmail, usersByAuthEmail, storesByOwner, storesByContact] = await Promise.all([
    fsGetDoc('account_lookups', emailLookupDocId).catch(() => ({ exists: false, id: emailLookupDocId, data: null })),
    fsRunQuery('users', { filters: [{ field: 'email', op: '==', value: cleanEmail }], limitCount: 5 }).catch(() => []),
    fsRunQuery('users', { filters: [{ field: 'authEmail', op: '==', value: cleanEmail }], limitCount: 5 }).catch(() => []),
    fsRunQuery('stores', { filters: [{ field: 'ownerEmail', op: '==', value: cleanEmail }], limitCount: 5 }).catch(() => []),
    fsRunQuery('stores', { filters: [{ field: 'contactEmail', op: '==', value: cleanEmail }], limitCount: 5 }).catch(() => []),
  ]);

  if (lookupSnap.exists && lookupSnap.data && lookupSnap.data.active !== false) {
    const uid = String(lookupSnap.data.uid || '').trim();
    if (
      uid &&
      !(opts.excludeUid && uid === opts.excludeUid) &&
      !(opts.allowSameOwnerUid && uid === opts.allowSameOwnerUid)
    ) {
      const deleted = await fsGetDoc('deleted_accounts', uid).catch(() => ({ exists: false }));
      if (!deleted.exists) {
        return {
          conflict: true,
          reason: 'This email address is already registered to another account.',
          matchedSource: 'account_lookups',
          matchedUid: uid,
        };
      }
    }
  }

  for (const row of [...usersByEmail, ...usersByAuthEmail]) {
    const uid = row.id;
    if (opts.excludeUid && uid === opts.excludeUid) continue;
    if (opts.allowSameOwnerUid && uid === opts.allowSameOwnerUid) continue;
    const deleted = await fsGetDoc('deleted_accounts', uid).catch(() => ({ exists: false }));
    if (deleted.exists) continue;
    return {
      conflict: true,
      reason: 'This email address is already registered to another account.',
      matchedSource: 'users',
      matchedUid: uid,
    };
  }

  for (const row of [...storesByOwner, ...storesByContact]) {
    if (opts.excludeStoreId && row.id === opts.excludeStoreId) continue;
    const ownerUid = row.data?.ownerUid || null;
    if (opts.excludeUid && ownerUid === opts.excludeUid) continue;
    if (opts.excludeOwnStoresForUid && ownerUid === opts.excludeOwnStoresForUid) continue;
    if (opts.allowSameOwnerUid && ownerUid === opts.allowSameOwnerUid) continue;
    return {
      conflict: true,
      reason: 'This email address is already linked to another store.',
      matchedSource: 'stores',
      matchedUid: ownerUid,
      matchedStoreId: row.id,
    };
  }

  return { conflict: false };
}

export async function checkGlobalPhoneConflict(
  phone: string,
  opts: {
    excludeUid?: string | null;
    excludeStoreId?: string | null;
    allowSameOwnerUid?: string | null;
    excludeOwnStoresForUid?: string | null;
  } = {}
): Promise<GlobalIdentityConflictResult> {
  const norm = normalizePhoneNumber(phone);
  if (!norm) return { conflict: false };

  const phoneLookupDocId = buildLookupDocId('phone', norm);
  const [lookupSnap, users, stores] = await Promise.all([
    fsGetDoc('account_lookups', phoneLookupDocId).catch(() => ({ exists: false, id: phoneLookupDocId, data: null })),
    fsListDocs('users', { pageSize: 250 }).catch(() => []),
    fsListDocs('stores', { pageSize: 250 }).catch(() => []),
  ]);

  if (lookupSnap.exists && lookupSnap.data && lookupSnap.data.active !== false) {
    const uid = String(lookupSnap.data.uid || '').trim();
    if (
      uid &&
      !(opts.excludeUid && uid === opts.excludeUid) &&
      !(opts.allowSameOwnerUid && uid === opts.allowSameOwnerUid)
    ) {
      const deleted = await fsGetDoc('deleted_accounts', uid).catch(() => ({ exists: false }));
      if (!deleted.exists) {
        return {
          conflict: true,
          reason: 'This phone number is already registered to another account.',
          matchedSource: 'account_lookups',
          matchedUid: uid,
        };
      }
    }
  }

  for (const row of users) {
    const uid = row.id;
    if (opts.excludeUid && uid === opts.excludeUid) continue;
    if (opts.allowSameOwnerUid && uid === opts.allowSameOwnerUid) continue;
    if (normalizePhoneNumber(row.data?.phone) === norm) {
      const deleted = await fsGetDoc('deleted_accounts', uid).catch(() => ({ exists: false }));
      if (deleted.exists) continue;
      return {
        conflict: true,
        reason: 'This phone number is already registered to another account.',
        matchedSource: 'users',
        matchedUid: uid,
      };
    }
  }

  for (const row of stores) {
    if (opts.excludeStoreId && row.id === opts.excludeStoreId) continue;
    const ownerUid = row.data?.ownerUid || null;
    if (opts.excludeUid && ownerUid === opts.excludeUid) continue;
    if (opts.excludeOwnStoresForUid && ownerUid === opts.excludeOwnStoresForUid) continue;
    if (opts.allowSameOwnerUid && ownerUid === opts.allowSameOwnerUid) continue;
    if (normalizePhoneNumber(row.data?.contactPhone || row.data?.phone) === norm) {
      return {
        conflict: true,
        reason: 'This phone number is already linked to another store.',
        matchedSource: 'stores',
        matchedUid: ownerUid,
        matchedStoreId: row.id,
      };
    }
  }

  return { conflict: false };
}

export async function logAdminActivity(params: {
  actorUid?: string | null;
  actorEmail?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  details?: Record<string, any> | null;
}): Promise<void> {
  try {
    const nowIso = new Date().toISOString();
    const id = `ACT-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    await fsSetDoc('admin_activity_logs', id, {
      id,
      actorUid: params.actorUid || 'system',
      actorEmail: params.actorEmail || null,
      action: validateSafePlainText(params.action || 'action', 'Action', { maxLength: 120 }),
      targetType: params.targetType || null,
      targetId: params.targetId || null,
      details: params.details || null,
      createdAt: isoToTimestampObj(nowIso),
    });
  } catch (err) {
    console.warn('[Admin Activity Log Warning]:', err);
  }
}

export async function recordOrderStatusHistory(params: {
  orderId: string;
  previousStatus?: string | null;
  newStatus: string;
  paymentStatus?: string | null;
  fulfilmentStatus?: string | null;
  source?: string | null;
  note?: string | null;
  actorUid?: string | null;
}): Promise<void> {
  try {
    const nowIso = new Date().toISOString();
    const id = `OSH-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    await fsSetDoc('order_status_history', id, {
      id,
      orderId: params.orderId,
      previousStatus: params.previousStatus || null,
      newStatus: params.newStatus,
      paymentStatus: params.paymentStatus || null,
      fulfilmentStatus: params.fulfilmentStatus || null,
      source: params.source || 'system',
      note: params.note || null,
      actorUid: params.actorUid || null,
      createdAt: isoToTimestampObj(nowIso),
    });
  } catch (err) {
    console.warn('[Order Status History Warning]:', err);
  }
}

export function parsePaymentTimestampMs(val: any, fallbackIso?: string | null): number {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val > 1e12 ? val : val * 1000;
  }
  if (val && typeof val === 'object') {
    if (typeof val.seconds === 'number') {
      return val.seconds * 1000 + Math.floor((val.nanoseconds || 0) / 1_000_000);
    }
    if (typeof val.toMillis === 'function') return val.toMillis();
  }
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (fallbackIso) {
    const parsed = Date.parse(fallbackIso);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

export function isPaymentRequestExpired(
  paymentOrOrderOrCreatedAt: any,
  updatedAtOrNowMs?: any,
  maybeNowMs?: number
): boolean {
  if (!paymentOrOrderOrCreatedAt) return false;
  if (
    typeof paymentOrOrderOrCreatedAt === 'object' &&
    !(paymentOrOrderOrCreatedAt instanceof Date) &&
    typeof paymentOrOrderOrCreatedAt.seconds !== 'number' &&
    typeof paymentOrOrderOrCreatedAt.toMillis !== 'function'
  ) {
    const status = String(paymentOrOrderOrCreatedAt.status || '').toLowerCase();
    if (status && !['pending', 'processing'].includes(status)) return false;
    const nowMs = typeof updatedAtOrNowMs === 'number' ? updatedAtOrNowMs : Date.now();
    const createdMs = parsePaymentTimestampMs(
      paymentOrOrderOrCreatedAt.createdAt || paymentOrOrderOrCreatedAt.created_at
    );
    return nowMs - createdMs >= PAYMENT_EXPIRY_WINDOW_MS;
  }
  const nowMs = typeof maybeNowMs === 'number' ? maybeNowMs : typeof updatedAtOrNowMs === 'number' ? updatedAtOrNowMs : Date.now();
  const createdMs = parsePaymentTimestampMs(
    paymentOrOrderOrCreatedAt,
    typeof updatedAtOrNowMs === 'string' ? updatedAtOrNowMs : null
  );
  return nowMs - createdMs >= PAYMENT_EXPIRY_WINDOW_MS;
}

export async function upsertPaymentRecord(params: {
  id?: string | null;
  orderId?: string | null;
  userId?: string | null;
  storeId?: string | null;
  paymentMethod?: string | null;
  payerPhone?: string | null;
  amount: number;
  status: string;
  checkoutRequestId?: string | null;
  merchantRequestId?: string | null;
  mpesaRef?: string | null;
  mpesaCode?: string | null;
  receiptNumber?: string | null;
  paybillOrTill?: string | null;
  accountReference?: string | null;
  callbackResponse?: any;
  transactionDate?: string | null;
  verifiedAt?: string | null;
  resultCode?: number | null;
  resultDesc?: string | null;
  failureMessage?: string | null;
  failureReason?: string | null;
  expiredAfter2Hours?: boolean;
  callbackConfirmed?: boolean;
  verified?: boolean;
  extra?: Record<string, any>;
}): Promise<string> {
  const docId = String(params.id || params.mpesaCode || params.receiptNumber || params.checkoutRequestId || params.orderId || `PAY-${Date.now()}`)
    .replace(/[^a-zA-Z0-9_\-:.]/g, '_')
    .slice(0, 128);
  try {
    const nowIso = new Date().toISOString();
    const existing = await fsGetDoc('payments', docId).catch(() => ({ exists: false, data: null }));
    const mpesaRefVal =
      params.mpesaRef ?? params.mpesaCode ?? params.receiptNumber ?? existing.data?.mpesaRef ?? null;
    const failureVal = params.failureMessage ?? params.failureReason ?? existing.data?.failureMessage ?? null;
    const payload = {
      ...(existing.data || {}),
      ...(params.extra || {}),
      id: docId,
      orderId: params.orderId ?? existing.data?.orderId ?? null,
      userId: params.userId ?? existing.data?.userId ?? null,
      storeId: params.storeId ?? existing.data?.storeId ?? null,
      paymentMethod: params.paymentMethod ?? existing.data?.paymentMethod ?? 'stk_push',
      payerPhone: params.payerPhone ?? existing.data?.payerPhone ?? null,
      amount: Number(params.amount || existing.data?.amount || 0),
      status: params.status,
      checkoutRequestId: params.checkoutRequestId ?? existing.data?.checkoutRequestId ?? null,
      merchantRequestId: params.merchantRequestId ?? existing.data?.merchantRequestId ?? null,
      mpesaRef: mpesaRefVal,
      mpesaCode: params.mpesaCode ?? mpesaRefVal,
      receiptNumber: params.receiptNumber ?? mpesaRefVal,
      paybillOrTill: params.paybillOrTill ?? existing.data?.paybillOrTill ?? null,
      accountReference: params.accountReference ?? existing.data?.accountReference ?? null,
      callbackResponse: params.callbackResponse ?? existing.data?.callbackResponse ?? null,
      transactionDate: params.transactionDate ?? existing.data?.transactionDate ?? null,
      verifiedAt: params.verifiedAt ?? existing.data?.verifiedAt ?? null,
      resultCode: params.resultCode ?? existing.data?.resultCode ?? null,
      resultDesc: params.resultDesc ?? existing.data?.resultDesc ?? null,
      failureMessage: failureVal,
      failureReason: failureVal,
      expiredAfter2Hours: Boolean(params.expiredAfter2Hours ?? existing.data?.expiredAfter2Hours ?? false),
      callbackConfirmed: Boolean(params.callbackConfirmed ?? existing.data?.callbackConfirmed ?? false),
      verified: Boolean(params.verified ?? existing.data?.verified ?? false),
      createdAt: existing.data?.createdAt || isoToTimestampObj(nowIso),
      updatedAt: isoToTimestampObj(nowIso),
    };
    await fsSetDoc('payments', docId, payload, true);
  } catch (err) {
    console.warn('[Upsert Payment Warning]:', err);
  }
  return docId;
}

export async function expireStalePendingPayments(): Promise<number> {
  let expiredCount = 0;
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const pendingPayments = await fsRunQuery('payments', {
      filters: [{ field: 'status', op: 'in', value: ['pending', 'processing', 'PENDING', 'PROCESSING'] }],
      limitCount: 100,
    }).catch(() => []);

    const expiryMsg = 'Payment request expired after 2 hours without confirmation.';
    for (const p of pendingPayments) {
      if (isPaymentRequestExpired(p.data, nowMs)) {
        await fsPatchDoc('payments', p.id, {
          status: 'FAILED',
          failureReason: expiryMsg,
          failureMessage: expiryMsg,
          expiredAfter2Hours: true,
          updatedAt: isoToTimestampObj(nowIso),
        }).catch(() => {});
        expiredCount += 1;
        if (p.data?.orderId) {
          await fsPatchDoc('orders', String(p.data.orderId), {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: expiryMsg,
            expiredAfter2Hours: true,
            updatedAt: isoToTimestampObj(nowIso),
          }).catch(() => {});
        }
      }
    }
  } catch {
    // Non-fatal background sweep
  }
  return expiredCount;
}

export function computeStrictSubscriptionWindow(
  durationDays = 30,
  startInput: number | Date = Date.now()
): { startIso: string; activatedAt: string; endIso: string; expiresAt: string; startMs: number; endMs: number; durationDays: number } {
  const startMs = startInput instanceof Date ? startInput.getTime() : Number(startInput || Date.now());
  const safeDays = Math.max(1, Math.min(3650, Math.round(Number(durationDays || 30))));
  const endMs = startMs + safeDays * 24 * 60 * 60 * 1000;
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();
  return {
    startIso,
    activatedAt: startIso,
    endIso,
    expiresAt: endIso,
    startMs,
    endMs,
    durationDays: safeDays,
  };
}

export function isStoreSubscriptionActiveNow(
  storeData: Record<string, any> | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!storeData) return false;
  const sub = storeData.subscription || {};
  const status = String(sub.status || storeData.subscriptionStatus || '').toLowerCase();
  if (status !== 'active') return false;
  const expRaw = sub.expiresAt || sub.endDate || storeData.subscriptionExpiresAt || null;
  if (!expRaw) return Boolean(storeData.active);
  const expMs = parsePaymentTimestampMs(expRaw);
  return expMs > nowMs;
}

export async function enforceExpiredStoreSubscriptions(): Promise<number> {
  let expiredCount = 0;
  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const stores = await fsListDocs('stores', { pageSize: 200 }).catch(() => []);
    for (const s of stores) {
      if (s.data?.active && s.data?.subscription?.expiresAt) {
        const expMs = parsePaymentTimestampMs(s.data.subscription.expiresAt);
        if (expMs <= nowMs) {
          await fsPatchDoc('stores', s.id, {
            active: false,
            subscriptionStatus: 'expired',
            subscription: {
              ...(s.data.subscription || {}),
              status: 'expired',
            },
            updatedAt: isoToTimestampObj(nowIso),
          }).catch(() => {});
          expiredCount += 1;
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return expiredCount;
}

export async function recordStoreSubscriptionActivation(params: {
  storeId: string;
  ownerUid?: string | null;
  ownerEmail?: string | null;
  planId?: string | null;
  planName?: string | null;
  amount: number;
  durationDays: number;
  mpesaReceipt?: string | null;
  orderId?: string | null;
  actorUid?: string | null;
  activatedAt?: string | null;
  expiresAt?: string | null;
}): Promise<{ store: Record<string, any> | null; subscriptionRecord: Record<string, any> }> {
  const startMs = params.activatedAt ? Date.parse(params.activatedAt) : Date.now();
  const window = computeStrictSubscriptionWindow(
    params.durationDays,
    Number.isFinite(startMs) ? startMs : Date.now()
  );
  const effectiveExpiresAt = params.expiresAt || window.endIso;
  const existingStore = await fsGetDoc('stores', params.storeId).catch(() => ({ exists: false, data: null }));
  const id = `SUB-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const record = {
    id,
    storeId: params.storeId,
    ownerUid: params.ownerUid || existingStore.data?.ownerUid || null,
    ownerEmail: params.ownerEmail || existingStore.data?.ownerEmail || null,
    planId: params.planId || 'monthly',
    planName: params.planName || 'Store Subscription',
    amount: Number(params.amount || 0),
    durationDays: window.durationDays,
    status: 'active',
    startedAt: window.startIso,
    activatedAt: window.startIso,
    expiresAt: effectiveExpiresAt,
    mpesaReceipt: params.mpesaReceipt || null,
    orderId: params.orderId || null,
    actorUid: params.actorUid || null,
    createdAt: isoToTimestampObj(window.startIso),
    updatedAt: isoToTimestampObj(window.startIso),
  };

  await fsSetDoc('store_subscriptions', id, record, true);
  const storePatch = {
    active: true,
    subscriptionStatus: 'active',
    subscriptionExpiresAt: effectiveExpiresAt,
    subscription: {
      plan: record.planId,
      planId: record.planId,
      planName: record.planName,
      status: 'active',
      monthlyFee: record.amount,
      durationDays: record.durationDays,
      startedAt: window.startIso,
      activatedAt: window.startIso,
      expiresAt: effectiveExpiresAt,
      mpesaReceipt: record.mpesaReceipt,
      orderId: record.orderId,
    },
    updatedAt: isoToTimestampObj(window.startIso),
  };
  await fsPatchDoc('stores', params.storeId, storePatch).catch(() => {});

  return {
    store: { ...(existingStore.data || {}), id: params.storeId, ...storePatch },
    subscriptionRecord: record,
  };
}

export async function getAdminDashboardStats(): Promise<Record<string, any>> {
  const [users, bundles, offers, stores, orders, payments] = await Promise.all([
    fsListDocs('users', { pageSize: 300 }).catch(() => []),
    fsListDocs('bundles', { pageSize: 300 }).catch(() => []),
    fsListDocs('offers', { pageSize: 300 }).catch(() => []),
    fsListDocs('stores', { pageSize: 300 }).catch(() => []),
    fsListDocs('orders', { pageSize: 300 }).catch(() => []),
    fsListDocs('payments', { pageSize: 300 }).catch(() => []),
  ]);

  const allOffers = offers.length > 0 ? offers : bundles;
  const completedOrders = orders.filter((o) => String(o.data?.status || '').toLowerCase() === 'completed');
  const pendingOrders = orders.filter((o) => ['pending', 'processing'].includes(String(o.data?.status || '').toLowerCase()));
  const failedOrders = orders.filter((o) => ['failed', 'cancelled', 'insufficient_funds'].includes(String(o.data?.status || '').toLowerCase()));
  const totalRevenue = completedOrders.reduce((acc, o) => acc + Number(o.data?.amount || 0), 0);

  return {
    totalUsers: users.length,
    totalOffers: allOffers.length,
    activeOffers: allOffers.filter((o) => o.data?.active !== false).length,
    totalStores: stores.length,
    totalOrders: orders.length,
    completedOrders: completedOrders.length,
    pendingOrders: pendingOrders.length,
    failedOrders: failedOrders.length,
    totalRevenue,
    successfulPayments: payments.filter((p) =>
      ['completed', 'successful', 'paid'].includes(String(p.data?.status || '').toLowerCase())
    ).length,
    pendingPayments: payments.filter((p) =>
      ['pending', 'processing', 'pending_payment'].includes(String(p.data?.status || '').toLowerCase())
    ).length,
    failedPayments: payments.filter((p) =>
      ['failed', 'cancelled', 'insufficient_funds'].includes(String(p.data?.status || '').toLowerCase())
    ).length,
  };
}

export { deleteAccountLookup };
