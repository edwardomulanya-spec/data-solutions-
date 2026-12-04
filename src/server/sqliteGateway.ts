import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { getSqliteDb } from './sqliteDb.js';
import {
  verifyFirebaseIdToken,
  isSuperAdminTokenUser,
  buildSqliteLookupDocId,
  normalizeSqlitePhone,
  deleteAccountLookupFromSqlite,
  deleteAllAccountLookupsForUid,
  removeUserCredentialFromSqlite,
  type VerifiedFirebaseUser,
} from './authVerifier.js';
import {
  sanitizeIncomingPayload,
  validateSafePlainText,
} from './inputSanitizer.js';

export { verifyFirebaseIdToken, type VerifiedFirebaseUser };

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
  'test',
]);

export type WhereFilterOp =
  | '<'
  | '<='
  | '=='
  | '!='
  | '>='
  | '>'
  | 'array-contains'
  | 'in'
  | 'array-contains-any'
  | 'not-in';

export interface DbFilterSpec {
  field: string;
  op: WhereFilterOp;
  value: any;
}

export interface DbQueryOptions {
  filters?: DbFilterSpec[];
  orderByField?: string;
  orderByDir?: 'asc' | 'desc';
  limitCount?: number;
}

export interface DbCallOptions {
  system?: boolean;
}

export interface CallerContext {
  signedIn: boolean;
  uid: string | null;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
  signInProvider: string | null;
  verifiedViaFirebase: boolean;
  isSuperAdmin: boolean;
  isAdmin: boolean;
  isDeleted: boolean;
  userProfile: Record<string, any> | null;
  permissions: Record<string, boolean>;
  hasPermission: (perm: string) => boolean;
}

const ADMIN_ROLES = new Set(['admin', 'super_admin', 'manager']);

function createGatewayError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export function assertValidCollectionName(name: string): void {
  if (!ALLOWED_COLLECTIONS.has(name)) {
    throw createGatewayError(`Access to collection "${name}" is not permitted.`, 'permission-denied');
  }
}

export function assertValidDocId(id: string): void {
  if (!id || typeof id !== 'string' || id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw createGatewayError('Invalid document identifier.', 'invalid-argument');
  }
}

function generateDocId(prefix = ''): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = prefix;
  for (let i = 0; i < 20; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

export function generateInternalUserId(uid: string): string {
  const hash = crypto.createHash('sha1').update(uid).digest('hex').slice(0, 10).toUpperCase();
  return `USR-${hash}`;
}

export function isoToTimestampObj(iso?: string | null): { seconds: number; nanoseconds: number } {
  const ms = iso ? Date.parse(iso) : Date.now();
  const safeMs = Number.isNaN(ms) ? Date.now() : ms;
  return {
    seconds: Math.floor(safeMs / 1000),
    nanoseconds: (safeMs % 1000) * 1_000_000,
  };
}

function hydrateServerTimestamps(val: any, tsObj: { seconds: number; nanoseconds: number }): any {
  if (val === null || val === undefined) return val;
  if (typeof val !== 'object') return val;
  if (val instanceof Date) return isoToTimestampObj(val.toISOString());
  if (Array.isArray(val)) {
    return val
      .filter((item) => item !== undefined)
      .map((item) => hydrateServerTimestamps(item, tsObj));
  }
  if (val.__serverTimestamp === true) {
    return tsObj;
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) {
      out[k] = hydrateServerTimestamps(v, tsObj);
    }
  }
  return out;
}

function isPlainObject(val: any): val is Record<string, any> {
  if (!val || typeof val !== 'object') return false;
  if (Array.isArray(val) || val instanceof Date) return false;
  return Object.getPrototypeOf(val) === Object.prototype || Object.getPrototypeOf(val) === null;
}

function deepMergeWithDotPaths(
  existing: Record<string, any>,
  incoming: Record<string, any>,
  tsObj: { seconds: number; nanoseconds: number }
): Record<string, any> {
  const result: Record<string, any> = { ...existing };
  for (const [rawKey, rawVal] of Object.entries(incoming || {})) {
    if (rawVal === undefined) continue;
    const hydrated = hydrateServerTimestamps(rawVal, tsObj);
    if (rawKey.includes('.')) {
      const segments = rawKey.split('.').filter(Boolean);
      if (segments.length === 0) continue;
      let cursor: Record<string, any> = result;
      for (let i = 0; i < segments.length - 1; i++) {
        const seg = segments[i];
        cursor[seg] = isPlainObject(cursor[seg]) ? { ...cursor[seg] } : {};
        cursor = cursor[seg];
      }
      cursor[segments[segments.length - 1]] = hydrated;
    } else if (isPlainObject(hydrated) && isPlainObject(result[rawKey]) && !(hydrated as any).seconds) {
      result[rawKey] = { ...result[rawKey], ...hydrated };
    } else {
      result[rawKey] = hydrated;
    }
  }
  return result;
}

function getNestedFieldValue(obj: Record<string, any>, fieldPath: string): any {
  const parts = String(fieldPath || '').split('.');
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function comparableValue(v: any): any {
  if (v === null || v === undefined) return v;
  if (typeof v === 'object' && typeof v.seconds === 'number') {
    return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1_000_000);
  }
  if (v instanceof Date) return v.getTime();
  return v;
}

function matchesFilter(doc: Record<string, any>, f: DbFilterSpec): boolean {
  if (!f || !f.field || !f.op) return true;
  const rawVal = getNestedFieldValue(doc, f.field);
  const val = comparableValue(rawVal);
  const target = comparableValue(f.value);

  switch (f.op) {
    case '==':
      return val === target;
    case '!=':
      return val !== target;
    case '<':
      return val !== undefined && val !== null && val < target;
    case '<=':
      return val !== undefined && val !== null && val <= target;
    case '>':
      return val !== undefined && val !== null && val > target;
    case '>=':
      return val !== undefined && val !== null && val >= target;
    case 'in':
      return Array.isArray(f.value) && f.value.some((x) => comparableValue(x) === val);
    case 'not-in':
      return Array.isArray(f.value) && !f.value.some((x) => comparableValue(x) === val);
    case 'array-contains':
      return Array.isArray(rawVal) && rawVal.some((x) => comparableValue(x) === target);
    case 'array-contains-any':
      return (
        Array.isArray(rawVal) &&
        Array.isArray(f.value) &&
        rawVal.some((x: any) => f.value.some((y: any) => comparableValue(x) === comparableValue(y)))
      );
    default:
      return false;
  }
}

function parseJsonSafe(raw: string | null | undefined): Record<string, any> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeCollection(name: string): string {
  return name === 'offers' ? 'bundles' : name;
}

function readAllRawDocs(db: Database.Database, collectionName: string): Array<{ id: string; data: Record<string, any> }> {
  const norm = normalizeCollection(collectionName);
  switch (norm) {
    case 'bundles':
      return (db.prepare('SELECT id, data_json FROM offers').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'stores':
      return (db.prepare('SELECT id, data_json FROM stores').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'site_settings':
      return (db.prepare('SELECT id, data_json FROM site_settings').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'roles':
      return (db.prepare('SELECT id, data_json FROM roles').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'orders':
      return (db.prepare('SELECT id, data_json FROM orders').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'payments':
      return (db.prepare('SELECT id, data_json FROM payments').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'payment_callbacks':
      return (db.prepare('SELECT checkout_request_id AS id, data_json FROM payment_callbacks').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'referral_codes':
      return (db.prepare('SELECT id, data_json FROM referral_codes').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'users':
      return (db.prepare('SELECT uid AS id, data_json FROM users').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'admins':
      return (db.prepare('SELECT uid AS id, data_json FROM admins').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'deleted_accounts':
      return (db.prepare('SELECT uid AS id, data_json FROM deleted_accounts').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'account_lookups':
      return (db.prepare('SELECT id, data_json FROM account_lookups').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'account_change_requests':
      return (db.prepare('SELECT id, data_json FROM account_change_requests').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'reviews':
      return (db.prepare('SELECT id, data_json FROM reviews').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'subscription_plans':
      return (db.prepare('SELECT id, data_json FROM subscription_plans').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'api_keys':
      return (db.prepare('SELECT id, data_json FROM api_keys').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'notifications':
      return (db.prepare('SELECT id, data_json FROM notifications').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'voucher_codes':
      return (db.prepare('SELECT id, data_json FROM voucher_codes').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'store_wallets':
      return (db.prepare('SELECT uid AS id, data_json FROM store_wallets').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'wallet_transactions':
      return (db.prepare('SELECT id, data_json FROM wallet_transactions').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'store_subscriptions':
      return (db.prepare('SELECT id, data_json FROM store_subscriptions ORDER BY created_at DESC').all() as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
    case 'admin_activity_logs':
      return (db.prepare('SELECT id, actor_uid, actor_email, action, target_type, target_id, details_json, created_at FROM admin_activity_logs ORDER BY id DESC LIMIT 500').all() as Array<any>).map((r) => ({
        id: String(r.id),
        data: {
          id: r.id,
          actorUid: r.actor_uid,
          actorEmail: r.actor_email,
          action: r.action,
          targetType: r.target_type,
          targetId: r.target_id,
          details: parseJsonSafe(r.details_json),
          createdAt: isoToTimestampObj(r.created_at),
        },
      }));
    case 'order_status_history':
      return (db.prepare('SELECT id, order_id, previous_status, new_status, payment_status, fulfilment_status, note, actor_uid, created_at FROM order_status_history ORDER BY id DESC LIMIT 500').all() as Array<any>).map((r) => ({
        id: String(r.id),
        data: {
          id: r.id,
          orderId: r.order_id,
          previousStatus: r.previous_status,
          newStatus: r.new_status,
          paymentStatus: r.payment_status,
          fulfilmentStatus: r.fulfilment_status,
          note: r.note,
          actorUid: r.actor_uid,
          createdAt: isoToTimestampObj(r.created_at),
        },
      }));
    default:
      return (db.prepare('SELECT doc_id AS id, data_json FROM kv_docs WHERE collection_name = ?').all(norm) as Array<{ id: string; data_json: string }>).map((r) => ({
        id: r.id,
        data: parseJsonSafe(r.data_json),
      }));
  }
}

function readSingleRawDoc(
  db: Database.Database,
  collectionName: string,
  docId: string
): { exists: boolean; id: string; createdAt?: string; data: Record<string, any> | null } {
  const norm = normalizeCollection(collectionName);
  let row: { created_at?: string; data_json?: string } | undefined;
  switch (norm) {
    case 'bundles':
      row = db.prepare('SELECT created_at, data_json FROM offers WHERE id = ?').get(docId) as any;
      break;
    case 'stores':
      row = db.prepare('SELECT created_at, data_json FROM stores WHERE id = ?').get(docId) as any;
      break;
    case 'site_settings':
      row = db.prepare('SELECT created_at, data_json FROM site_settings WHERE id = ?').get(docId) as any;
      break;
    case 'roles':
      row = db.prepare('SELECT created_at, data_json FROM roles WHERE id = ?').get(docId) as any;
      break;
    case 'orders':
      row = db.prepare('SELECT created_at, data_json FROM orders WHERE id = ?').get(docId) as any;
      break;
    case 'payments':
      row = db.prepare('SELECT created_at, data_json FROM payments WHERE id = ?').get(docId) as any;
      break;
    case 'payment_callbacks':
      row = db.prepare('SELECT created_at, data_json FROM payment_callbacks WHERE checkout_request_id = ?').get(docId) as any;
      break;
    case 'referral_codes':
      row = db.prepare('SELECT created_at, data_json FROM referral_codes WHERE id = ?').get(docId) as any;
      break;
    case 'users':
      row = db.prepare('SELECT created_at, data_json FROM users WHERE uid = ?').get(docId) as any;
      break;
    case 'admins':
      row = db.prepare('SELECT created_at, data_json FROM admins WHERE uid = ?').get(docId) as any;
      break;
    case 'deleted_accounts':
      row = db.prepare('SELECT deleted_at AS created_at, data_json FROM deleted_accounts WHERE uid = ?').get(docId) as any;
      break;
    case 'account_lookups':
      row = db.prepare('SELECT updated_at AS created_at, data_json FROM account_lookups WHERE id = ?').get(docId) as any;
      break;
    case 'account_change_requests':
      row = db.prepare('SELECT created_at, data_json FROM account_change_requests WHERE id = ?').get(docId) as any;
      break;
    case 'reviews':
      row = db.prepare('SELECT created_at, data_json FROM reviews WHERE id = ?').get(docId) as any;
      break;
    case 'subscription_plans':
      row = db.prepare('SELECT created_at, data_json FROM subscription_plans WHERE id = ?').get(docId) as any;
      break;
    case 'api_keys':
      row = db.prepare('SELECT created_at, data_json FROM api_keys WHERE id = ?').get(docId) as any;
      break;
    case 'notifications':
      row = db.prepare('SELECT created_at, data_json FROM notifications WHERE id = ?').get(docId) as any;
      break;
    case 'voucher_codes':
      row = db.prepare('SELECT created_at, data_json FROM voucher_codes WHERE id = ?').get(docId) as any;
      break;
    case 'store_wallets':
      row = db.prepare('SELECT created_at, data_json FROM store_wallets WHERE uid = ?').get(docId) as any;
      break;
    case 'wallet_transactions':
      row = db.prepare('SELECT created_at, data_json FROM wallet_transactions WHERE id = ?').get(docId) as any;
      break;
    case 'store_subscriptions':
      row = db.prepare('SELECT created_at, data_json FROM store_subscriptions WHERE id = ?').get(docId) as any;
      break;
    default:
      row = db.prepare('SELECT created_at, data_json FROM kv_docs WHERE collection_name = ? AND doc_id = ?').get(norm, docId) as any;
      break;
  }

  if (!row) {
    return { exists: false, id: docId, data: null };
  }
  return {
    exists: true,
    id: docId,
    createdAt: row.created_at,
    data: parseJsonSafe(row.data_json),
  };
}

function tsObjToIso(ts: any, fallbackIso: string): string {
  if (!ts) return fallbackIso;
  if (typeof ts === 'string') {
    const ms = Date.parse(ts);
    return Number.isNaN(ms) ? fallbackIso : new Date(ms).toISOString();
  }
  if (typeof ts === 'object' && typeof ts.seconds === 'number') {
    return new Date(ts.seconds * 1000).toISOString();
  }
  return fallbackIso;
}

function writeRawDoc(
  db: Database.Database,
  collectionName: string,
  docId: string,
  doc: Record<string, any>,
  existingCreatedAt?: string
): void {
  const norm = normalizeCollection(collectionName);
  const nowIso = new Date().toISOString();
  const createdAtIso = existingCreatedAt || tsObjToIso(doc.createdAt, nowIso);
  const json = JSON.stringify(doc);

  switch (norm) {
    case 'bundles': {
      const comm = Math.max(0, Math.round((Number(doc.commission ?? 0) || 0) * 100) / 100);
      db.prepare(`
        INSERT OR REPLACE INTO offers
        (id, name, description, network, network_name, category, offer_category, data_quantity, validity, price, original_price, commission, image_url, tag, active, featured, sort_order, store_id, store_owner_uid, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.name || 'Telecom Offer').slice(0, 100),
        doc.description ? String(doc.description) : null,
        String(doc.network || 'saf').slice(0, 50),
        String(doc.networkName || 'Safaricom').slice(0, 50),
        String(doc.category || 'data').slice(0, 50),
        doc.offerCategory ? String(doc.offerCategory).slice(0, 50) : 'bingwa',
        doc.dataQuantity ? String(doc.dataQuantity).slice(0, 50) : null,
        String(doc.validity || '24 hours').slice(0, 50),
        Number(doc.price ?? 0),
        doc.originalPrice !== undefined && doc.originalPrice !== null ? Number(doc.originalPrice) : null,
        comm,
        doc.imageUrl ? String(doc.imageUrl) : null,
        doc.tag !== undefined ? String(doc.tag).slice(0, 100) : '',
        doc.active !== false ? 1 : 0,
        doc.featured ? 1 : 0,
        typeof doc.order === 'number' ? doc.order : 99,
        doc.storeId || null,
        doc.storeOwnerUid || null,
        createdAtIso,
        nowIso,
        JSON.stringify({ ...doc, commission: comm })
      );
      break;
    }

    case 'stores': {
      const sub = doc.subscription && typeof doc.subscription === 'object' ? doc.subscription : {};
      const subPlan = sub.plan ? String(sub.plan) : null;
      const subStatus = sub.status ? String(sub.status) : doc.active ? 'active' : 'pending_payment';
      const subDuration = Number(sub.durationDays ?? 30);
      const subActivatedAt =
        typeof sub.activatedAt === 'string'
          ? sub.activatedAt
          : typeof sub.paidAt === 'string'
          ? sub.paidAt
          : tsObjToIso(sub.activatedAt || sub.paidAt, createdAtIso);
      const subExpiresAt = typeof sub.expiresAt === 'string' ? sub.expiresAt : null;

      db.prepare(`
        INSERT OR REPLACE INTO stores
        (id, slug, name, store_number, owner_uid, owner_email, contact_email, contact_phone, active, verified, total_sales, today_sales, orders_count, subscription_plan, subscription_status, subscription_duration_days, subscription_activated_at, subscription_expires_at, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.slug || docId).toLowerCase().trim(),
        String(doc.name || 'Store').slice(0, 128),
        doc.storeNumber || null,
        String(doc.ownerUid || ''),
        String(doc.ownerEmail || '').toLowerCase().trim(),
        doc.contactEmail ? String(doc.contactEmail).toLowerCase().trim() : null,
        doc.contactPhone ? String(doc.contactPhone) : null,
        doc.active !== false ? 1 : 0,
        doc.verified ? 1 : 0,
        Number(doc.totalSales || 0),
        Number(doc.todaySales || 0),
        Number(doc.ordersCount || 0),
        subPlan,
        subStatus,
        subDuration,
        subActivatedAt,
        subExpiresAt,
        createdAtIso,
        nowIso,
        json
      );
      break;
    }

    case 'site_settings':
      db.prepare(`
        INSERT OR REPLACE INTO site_settings (id, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?)
      `).run(docId, createdAtIso, nowIso, json);
      break;

    case 'roles':
      db.prepare(`
        INSERT OR REPLACE INTO roles (id, role_id, name, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(docId, String(doc.roleId || docId), String(doc.name || docId), createdAtIso, nowIso, json);
      break;

    case 'orders': {
      const paymentStatus =
        doc.paymentStatus ||
        (doc.status === 'completed'
          ? 'PAID'
          : doc.status === 'failed' || doc.status === 'insufficient_funds'
          ? 'FAILED'
          : doc.status === 'cancelled'
          ? 'CANCELLED'
          : 'PENDING_PAYMENT');
      const fulfilmentStatus =
        doc.fulfilmentStatus ||
        (doc.airtimeStatus === 'dispatched'
          ? 'FULFILLED'
          : doc.status === 'completed'
          ? 'COMPLETED'
          : doc.status === 'processing'
          ? 'PROCESSING'
          : doc.status === 'failed' || doc.status === 'cancelled'
          ? 'FAILED'
          : 'PENDING');
      const enriched: Record<string, any> = {
        ...doc,
        paymentStatus,
        fulfilmentStatus,
      };
      db.prepare(`
        INSERT OR REPLACE INTO orders
        (id, customer_type, user_id, user_email, offer_id, bundle_name, network, category, quantity, unit_price, amount, discount_amount, referral_code, purchase_type, recipient_phone, payer_phone, payment_method_type, shortcode_used, account_reference, checkout_request_id, mpesa_ref, callback_confirmed, status, payment_status, fulfilment_status, store_id, store_name, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        enriched.customerType === 'registered' || enriched.userId ? 'registered' : 'guest',
        enriched.userId || null,
        enriched.userEmail || null,
        enriched.bundleId || enriched.offerId || null,
        String(enriched.bundleName || 'Telecom Bundle').slice(0, 100),
        String(enriched.network || 'Safaricom').slice(0, 50),
        String(enriched.category || 'data').slice(0, 50),
        Number(enriched.quantity || 1),
        Number(enriched.unitPrice ?? enriched.amount ?? 0),
        Number(enriched.amount ?? 0),
        Number(enriched.discountAmount ?? 0),
        enriched.referralCode || null,
        enriched.purchaseType === 'other' ? 'other' : 'self',
        String(enriched.recipientPhone || ''),
        String(enriched.payerPhone || ''),
        enriched.paymentMethodType || 'till',
        enriched.shortcodeUsed || null,
        enriched.accountReference || null,
        enriched.checkoutRequestId || null,
        enriched.mpesaRef || null,
        enriched.callbackConfirmed ? 1 : 0,
        String(enriched.status || 'pending'),
        String(paymentStatus),
        String(fulfilmentStatus),
        enriched.storeId || null,
        enriched.storeName || null,
        createdAtIso,
        nowIso,
        JSON.stringify(enriched)
      );
      break;
    }

    case 'payments':
      db.prepare(`
        INSERT OR REPLACE INTO payments
        (id, order_id, user_id, payment_method, amount, mpesa_code, checkout_request_id, merchant_request_id, receipt_number, payer_phone, paybill_or_till, account_reference, status, callback_response, transaction_date, verified_at, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        doc.orderId || null,
        doc.userId || null,
        String(doc.paymentMethod || doc.paymentMethodType || 'till'),
        Number(doc.amount || 0),
        doc.mpesaCode || doc.mpesaRef || null,
        doc.checkoutRequestId || null,
        doc.merchantRequestId || null,
        doc.receiptNumber || doc.mpesaRef || null,
        doc.payerPhone || null,
        doc.paybillOrTill || doc.shortcodeUsed || null,
        doc.accountReference || null,
        String(doc.status || 'PENDING'),
        doc.callbackResponse ? (typeof doc.callbackResponse === 'string' ? doc.callbackResponse : JSON.stringify(doc.callbackResponse)) : null,
        doc.transactionDate || null,
        doc.verifiedAt || null,
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'payment_callbacks':
      db.prepare(`
        INSERT OR REPLACE INTO payment_callbacks
        (checkout_request_id, merchant_request_id, order_id, original_order_id, status, callback_confirmed, result_code, result_desc, mpesa_ref, paid_amount, callback_phone, transaction_date, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        doc.merchantRequestId || null,
        doc.orderId || null,
        doc.originalOrderId || null,
        String(doc.status || 'pending'),
        doc.callbackConfirmed ? 1 : 0,
        typeof doc.resultCode === 'number' ? doc.resultCode : null,
        doc.resultDesc || null,
        doc.mpesaRef || null,
        typeof doc.paidAmount === 'number' ? doc.paidAmount : null,
        doc.callbackPhone || null,
        doc.transactionDate || null,
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'referral_codes':
      db.prepare(`
        INSERT OR REPLACE INTO referral_codes
        (id, code, assigned_user_id, discount_amount, discount_percent, commission_percent, usage_count, total_earnings, active, expires_at, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.code || docId).toUpperCase(),
        doc.assignedUserId || null,
        Number(doc.discountAmount ?? 0),
        Number(doc.discountPercent ?? 0),
        Number(doc.commissionPercent ?? 0),
        Number(doc.usageCount ?? 0),
        Number(doc.totalEarnings ?? 0),
        doc.active !== false ? 1 : 0,
        doc.expiresAt || null,
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'users': {
      const internalId = doc.internalId || generateInternalUserId(docId);
      const enriched: Record<string, any> = {
        ...doc,
        uid: docId,
        internalId,
      };
      db.prepare(`
        INSERT OR REPLACE INTO users
        (uid, internal_id, email, auth_email, display_name, phone, photo_url, auth_provider, status, role, account_intent, referral_code, store_id, store_slug, store_number, email_verified, last_login_at, approved_at, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        internalId,
        String(enriched.email || '').toLowerCase().trim(),
        enriched.authEmail ? String(enriched.authEmail).toLowerCase().trim() : null,
        String(enriched.displayName || 'User').slice(0, 128),
        enriched.phone || null,
        enriched.photoURL || null,
        String(enriched.authProvider || 'password'),
        String(enriched.status || 'approved'),
        String(enriched.role || 'user'),
        String(enriched.accountIntent || 'customer'),
        enriched.referralCode || null,
        enriched.storeId || null,
        enriched.storeSlug || null,
        enriched.storeNumber || null,
        enriched.emailVerified ? 1 : 0,
        enriched.lastLoginAt ? tsObjToIso(enriched.lastLoginAt, nowIso) : null,
        enriched.approvedAt ? tsObjToIso(enriched.approvedAt, nowIso) : null,
        createdAtIso,
        nowIso,
        JSON.stringify(enriched)
      );
      break;
    }

    case 'admins':
      db.prepare(`
        INSERT OR REPLACE INTO admins (uid, email, role, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        doc.email ? String(doc.email).toLowerCase().trim() : null,
        String(doc.role || 'admin'),
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'deleted_accounts':
      db.prepare(`
        INSERT OR REPLACE INTO deleted_accounts (uid, deleted_at, data_json)
        VALUES (?, ?, ?)
      `).run(docId, nowIso, json);
      break;

    case 'account_lookups':
      db.prepare(`
        INSERT OR REPLACE INTO account_lookups (id, type, uid, auth_email, active, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.type || 'email'),
        String(doc.uid || ''),
        doc.authEmail || null,
        doc.active !== false ? 1 : 0,
        nowIso,
        json
      );
      break;

    case 'account_change_requests':
      db.prepare(`
        INSERT OR REPLACE INTO account_change_requests (id, uid, status, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(docId, String(doc.uid || ''), String(doc.status || 'pending'), createdAtIso, nowIso, json);
      break;

    case 'reviews':
      db.prepare(`
        INSERT OR REPLACE INTO reviews (id, bundle_id, user_id, rating, hidden, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.bundleId || ''),
        doc.userId || null,
        Number(doc.rating || 5),
        doc.hidden ? 1 : 0,
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'subscription_plans':
      db.prepare(`
        INSERT OR REPLACE INTO subscription_plans (id, name, price, duration_days, active, sort_order, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.name || 'Store Plan'),
        Number(doc.price ?? 1000),
        Number(doc.durationDays ?? 30),
        doc.active !== false ? 1 : 0,
        Number(doc.order ?? 1),
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'api_keys':
      db.prepare(`
        INSERT OR REPLACE INTO api_keys (id, updated_by, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(docId, doc.updatedBy || null, createdAtIso, nowIso, json);
      break;

    case 'notifications':
      db.prepare(`
        INSERT OR REPLACE INTO notifications (id, user_id, title, message, type, is_read, created_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        doc.userId || null,
        String(doc.title || 'Notification'),
        String(doc.message || ''),
        String(doc.type || 'info'),
        doc.isRead ? 1 : 0,
        createdAtIso,
        json
      );
      break;

    case 'voucher_codes':
      db.prepare(`
        INSERT OR REPLACE INTO voucher_codes (id, code, discount_amount, active, expires_at, created_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.code || docId).toUpperCase(),
        Number(doc.discountAmount ?? 0),
        doc.active !== false ? 1 : 0,
        doc.expiresAt || null,
        createdAtIso,
        json
      );
      break;

    case 'store_wallets': {
      const bal = Number(doc.balance ?? 0);
      const pend = Number(doc.pendingWithdrawal ?? 0);
      const avail =
        doc.availableBalance !== undefined && doc.availableBalance !== null
          ? Number(doc.availableBalance)
          : Math.max(0, bal - pend);
      db.prepare(`
        INSERT OR REPLACE INTO store_wallets
        (uid, store_id, store_name, store_slug, owner_email, owner_name, phone, balance, total_credited, total_withdrawn, pending_withdrawal, available_balance, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        doc.storeId || null,
        doc.storeName || null,
        doc.storeSlug || null,
        doc.ownerEmail ? String(doc.ownerEmail).toLowerCase().trim() : null,
        doc.ownerName || null,
        doc.phone || null,
        bal,
        Number(doc.totalCredited ?? 0),
        Number(doc.totalWithdrawn ?? 0),
        pend,
        avail,
        createdAtIso,
        nowIso,
        json
      );
      break;
    }

    case 'wallet_transactions':
      db.prepare(`
        INSERT OR REPLACE INTO wallet_transactions
        (id, uid, store_id, type, amount, status, phone, mpesa_receipt, week_label, note, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.uid || ''),
        doc.storeId || null,
        String(doc.type || 'commission_credit'),
        Number(doc.amount ?? 0),
        String(doc.status || 'pending'),
        doc.phone || null,
        doc.mpesaReceipt || null,
        doc.weekLabel || null,
        doc.note || null,
        createdAtIso,
        nowIso,
        json
      );
      break;

    case 'store_subscriptions':
      db.prepare(`
        INSERT OR REPLACE INTO store_subscriptions
        (id, store_id, store_name, store_slug, owner_uid, owner_email, plan_id, plan_name, amount, duration_days, status, mpesa_receipt, order_id, activated_at, expires_at, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        docId,
        String(doc.storeId || ''),
        doc.storeName || null,
        doc.storeSlug || null,
        String(doc.ownerUid || ''),
        doc.ownerEmail ? String(doc.ownerEmail).toLowerCase().trim() : null,
        String(doc.planId || doc.plan || 'starter'),
        String(doc.planName || doc.planId || 'Starter Store'),
        Number(doc.amount ?? doc.monthlyFee ?? 0),
        Number(doc.durationDays ?? 30),
        String(doc.status || 'active'),
        doc.mpesaReceipt || null,
        doc.orderId || null,
        String(doc.activatedAt || createdAtIso),
        String(doc.expiresAt || nowIso),
        createdAtIso,
        nowIso,
        json
      );
      break;

    default:
      db.prepare(`
        INSERT OR REPLACE INTO kv_docs (collection_name, doc_id, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(norm, docId, createdAtIso, nowIso, json);
      break;
  }
}

function deleteRawDoc(db: Database.Database, collectionName: string, docId: string): number {
  const norm = normalizeCollection(collectionName);
  switch (norm) {
    case 'bundles':
      return db.prepare('DELETE FROM offers WHERE id = ?').run(docId).changes;
    case 'stores':
      return db.prepare('DELETE FROM stores WHERE id = ?').run(docId).changes;
    case 'site_settings':
      return db.prepare('DELETE FROM site_settings WHERE id = ?').run(docId).changes;
    case 'roles':
      return db.prepare('DELETE FROM roles WHERE id = ?').run(docId).changes;
    case 'orders':
      return db.prepare('DELETE FROM orders WHERE id = ?').run(docId).changes;
    case 'payments':
      return db.prepare('DELETE FROM payments WHERE id = ?').run(docId).changes;
    case 'payment_callbacks':
      return db.prepare('DELETE FROM payment_callbacks WHERE checkout_request_id = ?').run(docId).changes;
    case 'referral_codes':
      return db.prepare('DELETE FROM referral_codes WHERE id = ?').run(docId).changes;
    case 'users':
      return db.prepare('DELETE FROM users WHERE uid = ?').run(docId).changes;
    case 'admins':
      return db.prepare('DELETE FROM admins WHERE uid = ?').run(docId).changes;
    case 'deleted_accounts':
      return db.prepare('DELETE FROM deleted_accounts WHERE uid = ?').run(docId).changes;
    case 'account_lookups':
      return db.prepare('DELETE FROM account_lookups WHERE id = ?').run(docId).changes;
    case 'account_change_requests':
      return db.prepare('DELETE FROM account_change_requests WHERE id = ?').run(docId).changes;
    case 'reviews':
      return db.prepare('DELETE FROM reviews WHERE id = ?').run(docId).changes;
    case 'subscription_plans':
      return db.prepare('DELETE FROM subscription_plans WHERE id = ?').run(docId).changes;
    case 'api_keys':
      return db.prepare('DELETE FROM api_keys WHERE id = ?').run(docId).changes;
    case 'notifications':
      return db.prepare('DELETE FROM notifications WHERE id = ?').run(docId).changes;
    case 'voucher_codes':
      return db.prepare('DELETE FROM voucher_codes WHERE id = ?').run(docId).changes;
    case 'store_wallets':
      return db.prepare('DELETE FROM store_wallets WHERE uid = ?').run(docId).changes;
    case 'wallet_transactions':
      return db.prepare('DELETE FROM wallet_transactions WHERE id = ?').run(docId).changes;
    case 'store_subscriptions':
      return db.prepare('DELETE FROM store_subscriptions WHERE id = ?').run(docId).changes;
    default:
      return db.prepare('DELETE FROM kv_docs WHERE collection_name = ? AND doc_id = ?').run(norm, docId).changes;
  }
}

export async function resolveCallerContext(idToken?: string | null): Promise<CallerContext> {
  const clean = (idToken || '').trim();
  const emptyCtx: CallerContext = {
    signedIn: false,
    uid: null,
    email: null,
    emailVerified: false,
    name: null,
    picture: null,
    signInProvider: null,
    verifiedViaFirebase: false,
    isSuperAdmin: false,
    isAdmin: false,
    isDeleted: false,
    userProfile: null,
    permissions: {},
    hasPermission: () => false,
  };

  if (!clean) return emptyCtx;

  const verified = await verifyFirebaseIdToken(clean);
  const db = getSqliteDb();

  const userSnap = readSingleRawDoc(db, 'users', verified.uid);
  const adminSnap = readSingleRawDoc(db, 'admins', verified.uid);
  const delSnap = readSingleRawDoc(db, 'deleted_accounts', verified.uid);

  const uData = userSnap.exists && userSnap.data ? userSnap.data : null;
  const aData = adminSnap.exists && adminSnap.data ? adminSnap.data : null;

  const isSuper =
    isSuperAdminTokenUser(verified) ||
    uData?.role === 'super_admin' ||
    aData?.role === 'super_admin';

  const roleName = String(uData?.role || aData?.role || 'user');
  const roleSnap = readSingleRawDoc(db, 'roles', roleName);
  const rolePerms: Record<string, boolean> =
    (roleSnap.exists && roleSnap.data?.permissions && typeof roleSnap.data.permissions === 'object'
      ? roleSnap.data.permissions
      : {}) || {};
  const customPerms: Record<string, boolean> =
    (uData?.customPermissions && typeof uData.customPermissions === 'object' ? uData.customPermissions : {}) || {};

  const mergedPermissions: Record<string, boolean> = {
    ...rolePerms,
    ...customPerms,
  };

  const userHasAdminPerm =
    Boolean(uData) &&
    uData?.status === 'approved' &&
    (ADMIN_ROLES.has(roleName) ||
      mergedPermissions.approve_users === true ||
      mergedPermissions.manage_bundles === true ||
      mergedPermissions.manage_orders === true ||
      mergedPermissions.manage_site_content === true ||
      mergedPermissions.manage_roles_permissions === true);

  const isAdmin = isSuper || Boolean(aData) || userHasAdminPerm;

  return {
    signedIn: true,
    uid: verified.uid,
    email: (uData?.email || verified.email || '').toLowerCase() || null,
    emailVerified: Boolean(verified.emailVerified),
    name: verified.name || uData?.displayName || null,
    picture: verified.picture || uData?.photoURL || null,
    signInProvider: verified.signInProvider || null,
    verifiedViaFirebase: Boolean(verified.verifiedViaFirebase),
    isSuperAdmin: isSuper,
    isAdmin,
    isDeleted: Boolean(delSnap.exists) && !isSuper,
    userProfile: uData,
    permissions: mergedPermissions,
    hasPermission: (perm: string) => isSuper || Boolean(mergedPermissions[perm]),
  };
}

function isStoreOwnerOrManager(db: Database.Database, storeId: string, caller: CallerContext): boolean {
  if (!caller.signedIn || !caller.uid || !storeId) return false;
  const st = readSingleRawDoc(db, 'stores', storeId);
  if (!st.exists || !st.data) return false;
  if (st.data.ownerUid === caller.uid) return true;
  if (caller.email && String(st.data.ownerEmail || '').toLowerCase().trim() === caller.email) return true;
  if (Array.isArray(st.data.staff)) {
    return st.data.staff.some(
      (member: any) =>
        member &&
        ((member.id && member.id === caller.uid) ||
          (caller.email && member.email && String(member.email).toLowerCase().trim() === caller.email))
    );
  }
  return false;
}

function enforceReadAccess(
  db: Database.Database,
  collectionName: string,
  docId: string,
  existingData: Record<string, any> | null,
  caller: CallerContext
): void {
  const norm = normalizeCollection(collectionName);
  switch (norm) {
    case 'bundles':
    case 'stores':
    case 'site_settings':
    case 'roles':
    case 'referral_codes':
    case 'subscription_plans':
    case 'deleted_accounts':
    case 'account_lookups':
    case 'payment_callbacks':
    case 'orders':
      return;
    case 'reviews':
      if (!existingData || existingData.hidden === false || caller.isAdmin || caller.hasPermission('manage_bundles')) return;
      throw createGatewayError('Not authorized to access this review.', 'permission-denied');
    case 'users':
      if (caller.isAdmin || caller.hasPermission('approve_users') || (caller.signedIn && caller.uid === docId)) return;
      throw createGatewayError('Not authorized to read user profile.', 'permission-denied');
    case 'admins':
      if (caller.signedIn) return;
      throw createGatewayError('Authentication required.', 'unauthenticated');
    case 'account_change_requests':
      if (caller.isAdmin || caller.hasPermission('approve_users') || (caller.signedIn && existingData?.uid === caller.uid)) return;
      throw createGatewayError('Not authorized to access account change request.', 'permission-denied');
    case 'api_keys':
      if (docId === 'instalipa_config') {
        if (caller.isSuperAdmin) return;
      } else if (caller.isAdmin) {
        return;
      }
      throw createGatewayError('Forbidden: Insufficient privileges for API key record.', 'permission-denied');
    case 'payments':
    case 'notifications':
      if (caller.isAdmin || (caller.signedIn && existingData?.userId === caller.uid)) return;
      throw createGatewayError('Not authorized to access record.', 'permission-denied');
    case 'store_wallets':
      if (caller.isAdmin || (caller.signedIn && caller.uid === docId)) return;
      throw createGatewayError('Not authorized to read store wallet.', 'permission-denied');
    case 'wallet_transactions':
      if (caller.isAdmin || (caller.signedIn && existingData?.uid === caller.uid)) return;
      throw createGatewayError('Not authorized to access wallet transaction.', 'permission-denied');
    case 'store_subscriptions':
      if (
        caller.isAdmin ||
        (caller.signedIn &&
          (existingData?.ownerUid === caller.uid ||
            (existingData?.storeId && isStoreOwnerOrManager(db, String(existingData.storeId), caller))))
      ) {
        return;
      }
      throw createGatewayError('Not authorized to access store subscription record.', 'permission-denied');
    default:
      if (caller.isAdmin) return;
      throw createGatewayError('Access denied.', 'permission-denied');
  }
}

function enforceQueryAccess(
  db: Database.Database,
  collectionName: string,
  options: DbQueryOptions,
  caller: CallerContext
): DbQueryOptions {
  const norm = normalizeCollection(collectionName);
  const filters = Array.isArray(options.filters) ? [...options.filters] : [];

  switch (norm) {
    case 'bundles':
    case 'stores':
    case 'site_settings':
    case 'roles':
    case 'referral_codes':
    case 'subscription_plans':
      return options;

    case 'account_lookups':
      throw createGatewayError('Listing account_lookups is disabled to protect identity privacy.', 'permission-denied');

    case 'users':
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        throw createGatewayError('Administrator privileges required to list users.', 'permission-denied');
      }
      return options;

    case 'admins':
    case 'deleted_accounts':
    case 'payment_callbacks':
    case 'admin_activity_logs':
    case 'order_status_history':
      if (!caller.isAdmin) {
        throw createGatewayError('Administrator privileges required.', 'permission-denied');
      }
      return options;

    case 'api_keys':
      if (!caller.isSuperAdmin) {
        throw createGatewayError('Super Admin privileges required.', 'permission-denied');
      }
      return options;

    case 'reviews':
      if (!caller.isAdmin && !caller.hasPermission('manage_bundles')) {
        filters.push({ field: 'hidden', op: '==', value: false });
      }
      return { ...options, filters };

    case 'orders': {
      if (!caller.signedIn || !caller.uid) {
        throw createGatewayError('Sign in required to list orders.', 'unauthenticated');
      }
      if (caller.isAdmin || caller.hasPermission('manage_orders') || caller.hasPermission('view_analytics')) {
        return options;
      }
      const storeFilter = filters.find((f) => f.field === 'storeId' && f.op === '==');
      if (storeFilter && isStoreOwnerOrManager(db, String(storeFilter.value || ''), caller)) {
        return options;
      }
      const hasUserFilter = filters.some((f) => f.field === 'userId' && f.op === '==' && f.value === caller.uid);
      if (!hasUserFilter) {
        filters.push({ field: 'userId', op: '==', value: caller.uid });
      }
      return { ...options, filters };
    }

    case 'payments':
    case 'notifications': {
      if (!caller.signedIn || !caller.uid) {
        throw createGatewayError('Sign in required.', 'unauthenticated');
      }
      if (caller.isAdmin) return options;
      filters.push({ field: 'userId', op: '==', value: caller.uid });
      return { ...options, filters };
    }

    case 'account_change_requests': {
      if (!caller.signedIn || !caller.uid) {
        throw createGatewayError('Sign in required.', 'unauthenticated');
      }
      if (caller.isAdmin || caller.hasPermission('approve_users')) return options;
      filters.push({ field: 'uid', op: '==', value: caller.uid });
      return { ...options, filters };
    }

    case 'store_wallets': {
      if (!caller.signedIn || !caller.uid) {
        throw createGatewayError('Sign in required.', 'unauthenticated');
      }
      if (caller.isAdmin) return options;
      filters.push({ field: 'uid', op: '==', value: caller.uid });
      return { ...options, filters };
    }

    case 'wallet_transactions': {
      if (!caller.signedIn || !caller.uid) {
        throw createGatewayError('Sign in required.', 'unauthenticated');
      }
      if (caller.isAdmin) return options;
      filters.push({ field: 'uid', op: '==', value: caller.uid });
      return { ...options, filters };
    }

    case 'store_subscriptions': {
      if (!caller.signedIn || !caller.uid) {
        throw createGatewayError('Sign in required.', 'unauthenticated');
      }
      if (caller.isAdmin) return options;
      const stFilter = filters.find((f) => f.field === 'storeId' && f.op === '==');
      if (stFilter && isStoreOwnerOrManager(db, String(stFilter.value || ''), caller)) {
        return options;
      }
      filters.push({ field: 'ownerUid', op: '==', value: caller.uid });
      return { ...options, filters };
    }

    default:
      if (!caller.isAdmin) {
        throw createGatewayError('Administrator privileges required.', 'permission-denied');
      }
      return options;
  }
}

function enforceWriteAccess(
  db: Database.Database,
  collectionName: string,
  docId: string,
  incoming: Record<string, any>,
  existing: Record<string, any> | null,
  caller: CallerContext
): void {
  const norm = normalizeCollection(collectionName);

  switch (norm) {
    case 'bundles': {
      const storeId = incoming.storeId ?? existing?.storeId;
      const storeOwnerUid = incoming.storeOwnerUid ?? existing?.storeOwnerUid;
      const canManage =
        caller.isAdmin ||
        caller.hasPermission('manage_bundles') ||
        (caller.signedIn &&
          ((storeOwnerUid && storeOwnerUid === caller.uid) ||
            (storeId && isStoreOwnerOrManager(db, String(storeId), caller))));
      if (!canManage) {
        throw createGatewayError('Not authorized to modify offers.', 'permission-denied');
      }
      return;
    }

    case 'stores': {
      const hasPaidOrFreeSubscriptionGrant = (subObj: any): boolean => {
        const expReceipt = subObj?.mpesaReceipt ? String(subObj.mpesaReceipt).trim() : '';
        if (expReceipt) {
          const paidOrderRow = db
            .prepare("SELECT id FROM orders WHERE (id = ? OR mpesa_ref = ?) AND category = 'subscription' AND status = 'completed' LIMIT 1")
            .get(expReceipt, expReceipt);
          if (paidOrderRow) return true;
        }
        const planId = subObj?.planId || subObj?.plan;
        if (planId) {
          const planRow = db
            .prepare('SELECT price, active FROM subscription_plans WHERE id = ? LIMIT 1')
            .get(String(planId)) as { price?: number; active?: number } | undefined;
          if (planRow && planRow.active !== 0 && Number(planRow.price ?? 1) <= 0) {
            return true;
          }
        }
        return false;
      };

      if (!existing) {
        if (!caller.signedIn) throw createGatewayError('Authentication required to create a store.', 'unauthenticated');
        if (!caller.isAdmin && incoming.ownerUid && incoming.ownerUid !== caller.uid) {
          throw createGatewayError('Cannot create a store for another user.', 'permission-denied');
        }
        const incomingOwnerEmail = String(incoming.ownerEmail || caller.email || '').trim().toLowerCase();
        if (incomingOwnerEmail) {
          const emailConflict = checkGlobalEmailConflict(db, incomingOwnerEmail, {
            excludeUid: caller.isAdmin && incoming.ownerUid ? String(incoming.ownerUid) : caller.uid,
          });
          if (emailConflict.conflict) {
            throw createGatewayError(
              emailConflict.reason || 'This email address is already in use by another active store or account.',
              'already-exists'
            );
          }
        }
        const incomingContactEmail = String(incoming.contactEmail || '').trim().toLowerCase();
        if (incomingContactEmail && incomingContactEmail !== incomingOwnerEmail) {
          const contactConflict = checkGlobalEmailConflict(db, incomingContactEmail, {
            excludeUid: caller.isAdmin && incoming.ownerUid ? String(incoming.ownerUid) : caller.uid,
          });
          if (contactConflict.conflict) {
            throw createGatewayError(
              contactConflict.reason || 'This support email address is already in use by another active store or account.',
              'already-exists'
            );
          }
        }
        if (
          !caller.isAdmin &&
          (incoming.active === true || incoming.subscription?.status === 'active') &&
          !hasPaidOrFreeSubscriptionGrant(incoming.subscription)
        ) {
          throw createGatewayError(
            'Creating an active store requires a confirmed M-Pesa subscription payment or Admin approval.',
            'permission-denied'
          );
        }
        return;
      }
      const isOwner = caller.signedIn && isStoreOwnerOrManager(db, docId, caller);
      const isVerificationLink =
        Boolean(existing.verificationToken) && incoming.verificationToken === existing.verificationToken;
      if (!caller.isAdmin && !isOwner && !isVerificationLink) {
        throw createGatewayError('Not authorized to modify this store.', 'permission-denied');
      }
      if (!caller.isAdmin && incoming.name !== undefined) {
        const requestedName = validateSafePlainText(incoming.name, 'Store name', { maxLength: 120 }).trim();
        const currentName = String(existing.name || '').trim();
        if (requestedName && currentName && requestedName !== currentName) {
          throw createGatewayError(
            'Changing your store name requires 6-digit email OTP verification in Store Settings.',
            'permission-denied'
          );
        }
      }
      for (const fieldEmail of [incoming.ownerEmail, incoming.contactEmail]) {
        const cleanCand = String(fieldEmail || '').trim().toLowerCase();
        if (cleanCand && cleanCand.includes('@')) {
          const conflict = checkGlobalEmailConflict(db, cleanCand, {
            excludeUid: existing.ownerUid || caller.uid,
            excludeStoreId: docId,
          });
          if (conflict.conflict) {
            throw createGatewayError(
              conflict.reason || 'This email address is already linked to another active store or account.',
              'already-exists'
            );
          }
        }
      }
      // Prevent non-admins from self-extending or bypassing expired subscription unless backed by a confirmed subscription payment receipt or free plan
      if (!caller.isAdmin) {
        const incSub = incoming.subscription;
        const attemptingSelfActivation =
          (incoming.active === true && existing.active === false) ||
          (incSub?.status === 'active' && existing.subscription?.status !== 'active') ||
          (incSub?.expiresAt && incSub.expiresAt !== existing.subscription?.expiresAt);

        if (attemptingSelfActivation && !isVerificationLink && !hasPaidOrFreeSubscriptionGrant(incSub)) {
          throw createGatewayError(
            'Store subscription activation or extension requires a confirmed M-Pesa subscription payment or Admin approval.',
            'permission-denied'
          );
        }
      }
      return;
    }

    case 'orders': {
      if (!existing) {
        // Creating an order is allowed, but payment completion status can never be declared by clients
        if (incoming.status === 'completed' && !caller.isAdmin) {
          throw createGatewayError('Cannot create an already-completed order directly.', 'permission-denied');
        }
        return;
      }
      if (caller.isAdmin || caller.hasPermission('manage_orders')) return;
      if (incoming.status === 'completed' || incoming.paymentStatus === 'PAID') {
        throw createGatewayError('Order completion requires verified payment confirmation.', 'permission-denied');
      }
      return;
    }

    case 'users': {
      if (incoming.email !== undefined) {
        const cleanIncomingEmail = String(incoming.email || '').trim().toLowerCase();
        if (cleanIncomingEmail && cleanIncomingEmail.includes('@')) {
          const emailConflict = checkGlobalEmailConflict(db, cleanIncomingEmail, {
            excludeUid: docId,
            excludeOwnStoresForUid: docId,
          });
          if (emailConflict.conflict) {
            throw createGatewayError(
              emailConflict.reason || 'This email address is already registered to another active account or store.',
              'already-exists'
            );
          }
        }
      }
      if (caller.isAdmin || caller.hasPermission('approve_users')) return;
      if (!caller.signedIn || caller.uid !== docId) {
        throw createGatewayError('Not authorized to modify another user account.', 'permission-denied');
      }
      // Prevent privilege escalation or self-un-suspending
      if (existing && !['pending', 'approved', 'pending_activation'].includes(String(existing.status || 'approved'))) {
        throw createGatewayError('Account status cannot be modified by user.', 'permission-denied');
      }
      const requestedRole = incoming.role;
      if (requestedRole !== undefined && !['user', 'store_owner', 'agent'].includes(String(requestedRole))) {
        throw createGatewayError('Cannot assign privileged role.', 'permission-denied');
      }
      const requestedStatus = incoming.status;
      if (requestedStatus !== undefined && !['pending', 'approved', 'pending_activation'].includes(String(requestedStatus))) {
        throw createGatewayError('Invalid user status update.', 'permission-denied');
      }
      if (incoming.customPermissions !== undefined) {
        throw createGatewayError('Cannot self-assign custom permissions.', 'permission-denied');
      }
      return;
    }

    case 'admins':
      if (!caller.isSuperAdmin) {
        throw createGatewayError('Only Super Admin can modify admin access records.', 'permission-denied');
      }
      return;

    case 'deleted_accounts':
      if (!existing && !caller.isAdmin) {
        throw createGatewayError('Administrator privileges required.', 'permission-denied');
      }
      if (caller.isAdmin || (caller.signedIn && caller.uid === docId)) return;
      throw createGatewayError('Not authorized to modify deleted account registry.', 'permission-denied');

    case 'account_lookups':
      if (caller.isAdmin) return;
      if (caller.signedIn && (incoming.uid === caller.uid || (!existing || existing.uid === caller.uid || existing.active === false))) {
        return;
      }
      throw createGatewayError('Not authorized to modify account lookup.', 'permission-denied');

    case 'account_change_requests':
      if (caller.isAdmin || caller.hasPermission('approve_users')) return;
      if (!caller.signedIn) throw createGatewayError('Sign in required.', 'unauthenticated');
      if ((!existing && incoming.uid === caller.uid) || (existing && existing.uid === caller.uid)) {
        return;
      }
      throw createGatewayError('Not authorized to modify account change request.', 'permission-denied');

    case 'reviews':
      if (!existing) {
        if (incoming.hidden === true && !caller.isAdmin) {
          throw createGatewayError('Cannot create pre-hidden review.', 'permission-denied');
        }
        return;
      }
      if (caller.isAdmin || (caller.signedIn && existing.userId === caller.uid)) return;
      throw createGatewayError('Not authorized to modify review.', 'permission-denied');

    case 'referral_codes':
      if (!caller.isAdmin) {
        throw createGatewayError('Administrator privileges required.', 'permission-denied');
      }
      return;

    case 'site_settings':
      if (!caller.isAdmin && !caller.hasPermission('manage_site_content')) {
        throw createGatewayError('Administrator privileges required to update site settings.', 'permission-denied');
      }
      return;

    case 'roles':
      if (!caller.isAdmin && !caller.hasPermission('manage_roles_permissions')) {
        throw createGatewayError('Administrator privileges required to manage roles.', 'permission-denied');
      }
      return;

    case 'subscription_plans':
      if (!caller.isAdmin) {
        throw createGatewayError('Administrator privileges required to manage subscription plans.', 'permission-denied');
      }
      return;

    case 'api_keys':
      if (docId === 'instalipa_config') {
        if (!caller.isSuperAdmin) throw createGatewayError('Super Admin privileges required.', 'permission-denied');
        return;
      }
      if (!caller.isAdmin) throw createGatewayError('Administrator privileges required.', 'permission-denied');
      return;

    case 'payment_callbacks':
      if (!caller.isAdmin) {
        throw createGatewayError('Payment callbacks can only be managed by backend/admin.', 'permission-denied');
      }
      return;

    case 'store_wallets':
      if (!caller.isAdmin) {
        throw createGatewayError('Administrator privileges required to modify store wallets.', 'permission-denied');
      }
      return;

    case 'wallet_transactions':
      if (caller.isAdmin) return;
      if (
        !existing &&
        caller.signedIn &&
        incoming.uid === caller.uid &&
        incoming.type === 'withdrawal_request' &&
        Number(incoming.amount || 0) >= 10
      ) {
        return;
      }
      throw createGatewayError('Invalid or unauthorized wallet transaction.', 'permission-denied');

    case 'store_subscriptions':
      if (!caller.isAdmin) {
        throw createGatewayError('Store subscription ledger records can only be created or modified by the server or admin.', 'permission-denied');
      }
      return;

    default:
      if (!caller.isAdmin) {
        throw createGatewayError('Administrator privileges required.', 'permission-denied');
      }
  }
}

function sanitizeIncomingDocForCaller(
  collectionName: string,
  incoming: Record<string, any>,
  existing: Record<string, any> | null,
  caller: CallerContext | null
): Record<string, any> {
  const norm = normalizeCollection(collectionName);
  const copy = sanitizeIncomingPayload(incoming || {}) as Record<string, any>;

  if (norm === 'reviews') {
    if (!existing || copy.comment !== undefined) {
      copy.comment = validateSafePlainText(copy.comment, 'Review comment', {
        required: !existing,
        minLength: existing ? 0 : 3,
        maxLength: 1000,
      });
    }
    if (copy.userName !== undefined) {
      copy.userName = validateSafePlainText(copy.userName, 'Reviewer name', {
        maxLength: 80,
      });
    }
    if (copy.bundleName !== undefined) {
      copy.bundleName = validateSafePlainText(copy.bundleName, 'Bundle name', {
        maxLength: 120,
      });
    }
  }

  if (norm === 'stores') {
    if (!existing || copy.name !== undefined) {
      copy.name = validateSafePlainText(copy.name, 'Store name', {
        required: !existing,
        maxLength: 120,
      });
    }
  }

  if (norm === 'users') {
    if (copy.displayName !== undefined) {
      copy.displayName = validateSafePlainText(copy.displayName, 'Display name', {
        maxLength: 128,
      });
    }
  }

  if (norm === 'bundles') {
    if (!existing || copy.name !== undefined) {
      copy.name = validateSafePlainText(copy.name, 'Offer name', {
        required: !existing,
        maxLength: 100,
      });
    }
    if (caller && !caller.isSuperAdmin) {
      // Only Super Admin may set or change a product's commission; store owners/staff preserve existing commission (or 0 on create)
      delete copy.commission;
      if (!existing) {
        copy.commission = 0;
      }
    } else if (copy.commission !== undefined && copy.commission !== null) {
      copy.commission = Math.max(0, Math.round((Number(copy.commission) || 0) * 100) / 100);
    } else if (!existing && copy.commission === undefined) {
      copy.commission = 0;
    }
  }

  return copy;
}

function sanitizeOutgoingDocForCaller(
  db: Database.Database,
  collectionName: string,
  doc: Record<string, any> | null,
  caller: CallerContext | null
): Record<string, any> | null {
  if (!doc) return doc;
  const norm = normalizeCollection(collectionName);
  if (norm !== 'bundles') return doc;

  const canSeeCommission = Boolean(
    caller &&
      (caller.isSuperAdmin ||
        caller.isAdmin ||
        (caller.signedIn &&
          ((doc.storeOwnerUid && doc.storeOwnerUid === caller.uid) ||
            (doc.storeId && isStoreOwnerOrManager(db, String(doc.storeId), caller)))))
  );
  if (canSeeCommission) return doc;

  if (!('commission' in doc)) return doc;
  const { commission: _hiddenCommission, ...publicDoc } = doc;
  return publicDoc;
}

function enforceDeleteAccess(
  db: Database.Database,
  collectionName: string,
  docId: string,
  existing: Record<string, any> | null,
  caller: CallerContext
): void {
  const norm = normalizeCollection(collectionName);
  switch (norm) {
    case 'bundles':
      if (
        caller.isAdmin ||
        caller.hasPermission('manage_bundles') ||
        (caller.signedIn &&
          existing &&
          (existing.storeOwnerUid === caller.uid ||
            (existing.storeId && isStoreOwnerOrManager(db, String(existing.storeId), caller))))
      ) {
        return;
      }
      throw createGatewayError('Not authorized to delete offer.', 'permission-denied');

    case 'account_lookups':
      if (caller.isAdmin || !existing || (caller.signedIn && (existing.uid === caller.uid || existing.active === false))) {
        return;
      }
      throw createGatewayError('Not authorized to delete account lookup.', 'permission-denied');

    case 'deleted_accounts':
      if (caller.isAdmin || (caller.signedIn && caller.uid === docId)) return;
      throw createGatewayError('Not authorized.', 'permission-denied');

    case 'reviews':
      if (caller.isAdmin || (caller.signedIn && existing?.userId === caller.uid)) return;
      throw createGatewayError('Not authorized to delete review.', 'permission-denied');

    case 'account_change_requests':
      if (caller.isAdmin || (caller.signedIn && existing?.uid === caller.uid && existing?.status === 'pending')) return;
      throw createGatewayError('Not authorized to delete change request.', 'permission-denied');

    case 'admins':
      if (caller.isSuperAdmin) return;
      throw createGatewayError('Super Admin required.', 'permission-denied');

    default:
      if (caller.isAdmin) return;
      throw createGatewayError('Administrator privileges required to delete this record.', 'permission-denied');
  }
}

function readIndexedCandidates(
  db: Database.Database,
  collectionName: string,
  filters?: DbFilterSpec[]
): Array<{ id: string; data: Record<string, any> }> | null {
  if (!Array.isArray(filters) || filters.length === 0) return null;
  const norm = normalizeCollection(collectionName);
  const whereClauses: string[] = [];
  const params: any[] = [];

  const eqMap: Record<string, Record<string, string>> = {
    orders: { userId: 'user_id', storeId: 'store_id', status: 'status', paymentStatus: 'payment_status', checkoutRequestId: 'checkout_request_id' },
    bundles: { storeId: 'store_id', storeOwnerUid: 'store_owner_uid', network: 'network', category: 'category' },
    users: { uid: 'uid', email: 'email', role: 'role', status: 'status', storeId: 'store_id' },
    payments: { userId: 'user_id', orderId: 'order_id', status: 'status', checkoutRequestId: 'checkout_request_id' },
    stores: { ownerUid: 'owner_uid', ownerEmail: 'owner_email', slug: 'slug' },
    store_subscriptions: { storeId: 'store_id', ownerUid: 'owner_uid', status: 'status', planId: 'plan_id' },
    wallet_transactions: { uid: 'uid', storeId: 'store_id', status: 'status' },
  };

  const colMap = eqMap[norm];
  if (!colMap) return null;

  for (const f of filters) {
    if (f?.op === '==' && f.field && colMap[f.field] && (typeof f.value === 'string' || typeof f.value === 'number')) {
      whereClauses.push(`${colMap[f.field]} = ?`);
      params.push(f.field === 'email' || f.field === 'ownerEmail' || f.field === 'slug' ? String(f.value).toLowerCase().trim() : f.value);
    } else if (norm === 'bundles' && f?.field === 'active' && f.op === '==' && typeof f.value === 'boolean') {
      whereClauses.push('active = ?');
      params.push(f.value ? 1 : 0);
    }
  }

  if (whereClauses.length === 0) return null;

  const tableName =
    norm === 'bundles'
      ? 'offers'
      : norm === 'users'
      ? 'users'
      : norm === 'stores'
      ? 'stores'
      : norm === 'orders'
      ? 'orders'
      : norm === 'payments'
      ? 'payments'
      : norm === 'store_subscriptions'
      ? 'store_subscriptions'
      : norm === 'wallet_transactions'
      ? 'wallet_transactions'
      : null;

  if (!tableName) return null;
  const idCol = norm === 'users' ? 'uid' : 'id';
  const sql = `SELECT ${idCol} AS id, data_json FROM ${tableName} WHERE ${whereClauses.join(' AND ')}`;
  return (db.prepare(sql).all(...params) as Array<{ id: string; data_json: string }>).map((r) => ({
    id: r.id,
    data: parseJsonSafe(r.data_json),
  }));
}

export async function dbGetDoc(
  collectionName: string,
  docId: string,
  idToken?: string | null,
  options: DbCallOptions = {}
): Promise<{ exists: boolean; id: string; data: Record<string, any> | null }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);

  const db = getSqliteDb();
  if (normalizeCollection(collectionName) === 'stores') {
    enforceExpiredStoreSubscriptions(db);
  }
  const res = readSingleRawDoc(db, collectionName, docId);

  let caller: CallerContext | null = null;
  if (!options.system) {
    caller = await resolveCallerContext(idToken);
    enforceReadAccess(db, collectionName, docId, res.data, caller);
  }

  return {
    exists: res.exists,
    id: res.id,
    data: options.system ? res.data : sanitizeOutgoingDocForCaller(db, collectionName, res.data, caller),
  };
}

export async function dbQueryCollection(
  collectionName: string,
  options: DbQueryOptions = {},
  idToken?: string | null,
  callOptions: DbCallOptions = {}
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  assertValidCollectionName(collectionName);
  const db = getSqliteDb();
  const norm = normalizeCollection(collectionName);

  if (norm === 'stores' || norm === 'bundles' || norm === 'store_subscriptions') {
    enforceExpiredStoreSubscriptions(db);
  }

  let effectiveOptions = options;
  if (Array.isArray(options.filters)) {
    const safeFilters: DbFilterSpec[] = [];
    for (const f of options.filters.slice(0, 20)) {
      if (!f || typeof f.field !== 'string' || typeof f.op !== 'string') continue;
      if (f.field.length > 64 || /(__proto__|constructor|prototype)/i.test(f.field)) {
        throw createGatewayError('Invalid query filter field name.', 'invalid-argument');
      }
      safeFilters.push(f);
    }
    effectiveOptions = { ...effectiveOptions, filters: safeFilters };
  }
  if (
    typeof effectiveOptions.orderByField === 'string' &&
    /(__proto__|constructor|prototype)/i.test(effectiveOptions.orderByField)
  ) {
    throw createGatewayError('Invalid orderBy field name.', 'invalid-argument');
  }

  let caller: CallerContext | null = null;
  if (!callOptions.system) {
    caller = await resolveCallerContext(idToken);
    effectiveOptions = enforceQueryAccess(db, collectionName, effectiveOptions, caller);
  }

  let rows =
    readIndexedCandidates(db, collectionName, effectiveOptions.filters) ||
    readAllRawDocs(db, collectionName);

  if (Array.isArray(effectiveOptions.filters) && effectiveOptions.filters.length > 0) {
    rows = rows.filter((row) =>
      effectiveOptions.filters!.every((f) => matchesFilter(row.data, f))
    );
  }

  // Enforce active store subscriptions on public offer listings:
  // If a store's subscription is expired or suspended, hide its offers from public marketplace visitors (store owner & admins can still view them).
  if (norm === 'bundles' && !callOptions.system && !caller?.isAdmin) {
    const expiredOrInactiveStoreIds = new Set(
      (db.prepare("SELECT id, owner_uid FROM stores WHERE active = 0 OR subscription_status IN ('expired', 'suspended')").all() as Array<{ id: string; owner_uid: string }>)
        .filter((st) => !caller?.uid || st.owner_uid !== caller.uid)
        .map((st) => st.id)
    );
    if (expiredOrInactiveStoreIds.size > 0) {
      rows = rows.filter((row) => !row.data?.storeId || !expiredOrInactiveStoreIds.has(String(row.data.storeId)));
    }
  }

  if (effectiveOptions.orderByField) {
    const field = effectiveOptions.orderByField;
    const dir = effectiveOptions.orderByDir === 'desc' ? -1 : 1;
    rows.sort((a, b) => {
      const av = comparableValue(getNestedFieldValue(a.data, field));
      const bv = comparableValue(getNestedFieldValue(b.data, field));
      if (av === bv) return 0;
      if (av === undefined || av === null) return 1;
      if (bv === undefined || bv === null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }

  if (typeof effectiveOptions.limitCount === 'number' && effectiveOptions.limitCount > 0) {
    rows = rows.slice(0, Math.min(effectiveOptions.limitCount, 5000));
  }

  if (!callOptions.system) {
    rows = rows.map((row) => ({
      id: row.id,
      data: sanitizeOutgoingDocForCaller(db, collectionName, row.data, caller) || row.data,
    }));
  }

  return rows;
}

export async function dbSetDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  merge = false,
  idToken?: string | null,
  options: DbCallOptions = {}
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);

  const db = getSqliteDb();
  const existing = readSingleRawDoc(db, collectionName, docId);

  let caller: CallerContext | null = null;
  if (!options.system) {
    caller = await resolveCallerContext(idToken);
    enforceWriteAccess(db, collectionName, docId, data || {}, existing.data, caller);
  }
  const safeData = options.system ? (data || {}) : sanitizeIncomingDocForCaller(collectionName, data || {}, existing.data, caller);

  const nowTs = isoToTimestampObj(new Date().toISOString());
  const nextDoc =
    merge && existing.exists && existing.data
      ? deepMergeWithDotPaths(existing.data, safeData, nowTs)
      : deepMergeWithDotPaths({}, safeData, nowTs);

  writeRawDoc(db, collectionName, docId, nextDoc, existing.createdAt);
  return { id: docId };
}

export async function dbAddDoc(
  collectionName: string,
  data: Record<string, any>,
  idToken?: string | null,
  options: DbCallOptions = {}
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  const docId = generateDocId();
  const db = getSqliteDb();

  let caller: CallerContext | null = null;
  if (!options.system) {
    caller = await resolveCallerContext(idToken);
    enforceWriteAccess(db, collectionName, docId, data || {}, null, caller);
  }
  const safeData = options.system ? (data || {}) : sanitizeIncomingDocForCaller(collectionName, data || {}, null, caller);

  const nowTs = isoToTimestampObj(new Date().toISOString());
  const nextDoc = deepMergeWithDotPaths({}, safeData, nowTs);
  writeRawDoc(db, collectionName, docId, nextDoc);
  return { id: docId };
}

export async function dbUpdateDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  idToken?: string | null,
  options: DbCallOptions = {}
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);

  const db = getSqliteDb();
  const existing = readSingleRawDoc(db, collectionName, docId);
  if (!existing.exists || !existing.data) {
    throw createGatewayError(`Document ${collectionName}/${docId} not found.`, 'not-found');
  }

  let caller: CallerContext | null = null;
  if (!options.system) {
    caller = await resolveCallerContext(idToken);
    enforceWriteAccess(db, collectionName, docId, data || {}, existing.data, caller);
  }
  const safeData = options.system ? (data || {}) : sanitizeIncomingDocForCaller(collectionName, data || {}, existing.data, caller);

  const nowTs = isoToTimestampObj(new Date().toISOString());
  const nextDoc = deepMergeWithDotPaths(existing.data, safeData, nowTs);
  writeRawDoc(db, collectionName, docId, nextDoc, existing.createdAt);
  return { id: docId };
}

export async function dbDeleteDoc(
  collectionName: string,
  docId: string,
  idToken?: string | null,
  options: DbCallOptions = {}
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);

  const db = getSqliteDb();
  const existing = readSingleRawDoc(db, collectionName, docId);

  if (!options.system) {
    const caller = await resolveCallerContext(idToken);
    enforceDeleteAccess(db, collectionName, docId, existing.data, caller);
  }

  deleteRawDoc(db, collectionName, docId);

  const norm = normalizeCollection(collectionName);
  if (norm === 'users') {
    deleteAllAccountLookupsForUid(docId);
    removeUserCredentialFromSqlite(docId);
    if (existing.data?.email) {
      const cleanEmail = String(existing.data.email).trim().toLowerCase();
      deleteAccountLookupFromSqlite({ type: 'email', value: cleanEmail, uid: docId });
      db.prepare('DELETE FROM email_otps WHERE LOWER(email) = ? OR uid = ?').run(cleanEmail, docId);
    } else {
      db.prepare('DELETE FROM email_otps WHERE uid = ?').run(docId);
    }
    if (existing.data?.authEmail) {
      deleteAccountLookupFromSqlite({ type: 'email', value: String(existing.data.authEmail), uid: docId });
    }
    if (existing.data?.phone) {
      deleteAccountLookupFromSqlite({ type: 'phone', value: String(existing.data.phone), uid: docId });
    }
  } else if (norm === 'stores' && existing.data) {
    const ownerUid = String(existing.data.ownerUid || '').trim();
    const ownerExists =
      ownerUid &&
      (readSingleRawDoc(db, 'users', ownerUid).exists || readSingleRawDoc(db, 'admins', ownerUid).exists);
    if (ownerUid && !ownerExists) {
      deleteAllAccountLookupsForUid(ownerUid);
      if (existing.data.ownerEmail) {
        deleteAccountLookupFromSqlite({ type: 'email', value: String(existing.data.ownerEmail), uid: ownerUid });
      }
      if (existing.data.contactEmail) {
        deleteAccountLookupFromSqlite({ type: 'email', value: String(existing.data.contactEmail), uid: ownerUid });
      }
    }
  }

  return { id: docId };
}

export interface GlobalIdentityConflictResult {
  conflict: boolean;
  reason?: string;
  source?: 'users' | 'admins' | 'stores' | 'account_lookups';
  holderUid?: string | null;
  holderStoreId?: string | null;
}

export function checkGlobalEmailConflict(
  dbParam: Database.Database | null | undefined,
  emailInput: string,
  options: {
    excludeUid?: string | null;
    excludeStoreId?: string | null;
    excludeOwnStoresForUid?: string | null;
  } = {}
): GlobalIdentityConflictResult {
  const db = dbParam || getSqliteDb();
  const cleanEmail = String(emailInput || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    return { conflict: false };
  }

  const deletedUids = new Set(
    (db.prepare('SELECT uid FROM deleted_accounts').all() as Array<{ uid: string }>).map((r) => String(r.uid))
  );

  // 1. Active users table
  const userRows = db
    .prepare('SELECT uid FROM users WHERE LOWER(email) = ? OR LOWER(auth_email) = ?')
    .all(cleanEmail, cleanEmail) as Array<{ uid: string }>;
  for (const row of userRows) {
    if (options.excludeUid && row.uid === options.excludeUid) continue;
    if (deletedUids.has(row.uid)) continue;
    return {
      conflict: true,
      source: 'users',
      holderUid: row.uid,
      reason: 'This email address is already registered to another active account.',
    };
  }

  // 2. Admins table
  const adminRows = db
    .prepare('SELECT uid FROM admins WHERE LOWER(email) = ?')
    .all(cleanEmail) as Array<{ uid: string }>;
  for (const row of adminRows) {
    if (options.excludeUid && row.uid === options.excludeUid) continue;
    if (deletedUids.has(row.uid)) continue;
    return {
      conflict: true,
      source: 'admins',
      holderUid: row.uid,
      reason: 'This email address is already registered to an administrator account.',
    };
  }

  // 3. Active stores table (ownerEmail, contactEmail, staff[])
  const storeRows = db
    .prepare('SELECT id, owner_uid, owner_email, data_json FROM stores')
    .all() as Array<{ id: string; owner_uid: string | null; owner_email: string | null; data_json: string }>;
  for (const row of storeRows) {
    if (options.excludeStoreId && row.id === options.excludeStoreId) continue;
    const sData = parseJsonSafe(row.data_json);
    const ownerUid = String(row.owner_uid || sData.ownerUid || '').trim();
    if (options.excludeOwnStoresForUid && ownerUid && ownerUid === options.excludeOwnStoresForUid) {
      continue;
    }
    const ownerEmail = String(sData.ownerEmail || row.owner_email || '').trim().toLowerCase();
    const contactEmail = String(sData.contactEmail || '').trim().toLowerCase();
    const staffMatch =
      Array.isArray(sData.staff) &&
      sData.staff.some((m: any) => m && String(m.email || '').trim().toLowerCase() === cleanEmail);
    if (ownerEmail === cleanEmail || contactEmail === cleanEmail || staffMatch) {
      return {
        conflict: true,
        source: 'stores',
        holderUid: ownerUid || null,
        holderStoreId: row.id,
        reason:
          'This email address is already linked to an active store. Each active store requires its own unique email unless the store is deleted or changes its email.',
      };
    }
  }

  // 4. account_lookups (self-healing if orphaned or inactive tombstone)
  const lookupId = buildSqliteLookupDocId('email', cleanEmail);
  const lookupRow = db
    .prepare('SELECT uid, active FROM account_lookups WHERE id = ?')
    .get(lookupId) as { uid?: string; active?: number } | undefined;
  if (lookupRow) {
    if (lookupRow.active === 0) {
      db.prepare('DELETE FROM account_lookups WHERE id = ?').run(lookupId);
    } else if (lookupRow.uid && lookupRow.uid !== options.excludeUid) {
      const holderUid = String(lookupRow.uid);
      const hasActiveUser =
        !deletedUids.has(holderUid) &&
        Boolean(db.prepare('SELECT uid FROM users WHERE uid = ? LIMIT 1').get(holderUid));
      const hasActiveAdmin =
        !deletedUids.has(holderUid) &&
        Boolean(db.prepare('SELECT uid FROM admins WHERE uid = ? LIMIT 1').get(holderUid));
      const hasActiveStore = Boolean(
        db.prepare('SELECT id FROM stores WHERE owner_uid = ? LIMIT 1').get(holderUid)
      );
      if (!hasActiveUser && !hasActiveAdmin && !hasActiveStore) {
        db.prepare('DELETE FROM account_lookups WHERE id = ?').run(lookupId);
      } else {
        return {
          conflict: true,
          source: 'account_lookups',
          holderUid,
          reason: 'This email address is already in use by another active account or store.',
        };
      }
    }
  }

  return { conflict: false };
}

export function checkGlobalPhoneConflict(
  dbParam: Database.Database | null | undefined,
  phoneInput: string,
  options: {
    excludeUid?: string | null;
    excludeStoreId?: string | null;
    excludeOwnStoresForUid?: string | null;
  } = {}
): GlobalIdentityConflictResult {
  const db = dbParam || getSqliteDb();
  const cleanPhone = normalizeSqlitePhone(phoneInput);
  if (!cleanPhone) {
    return { conflict: false };
  }

  const deletedUids = new Set(
    (db.prepare('SELECT uid FROM deleted_accounts').all() as Array<{ uid: string }>).map((r) => String(r.uid))
  );

  const userRows = db.prepare('SELECT uid, phone, data_json FROM users').all() as Array<{
    uid: string;
    phone: string | null;
    data_json: string;
  }>;
  for (const row of userRows) {
    if (options.excludeUid && row.uid === options.excludeUid) continue;
    if (deletedUids.has(row.uid)) continue;
    const uData = parseJsonSafe(row.data_json);
    const uPhone = normalizeSqlitePhone(uData.phone || row.phone || '');
    if (uPhone && uPhone === cleanPhone) {
      return {
        conflict: true,
        source: 'users',
        holderUid: row.uid,
        reason: 'This phone number is already registered to another active account.',
      };
    }
  }

  const storeRows = db
    .prepare('SELECT id, owner_uid, contact_phone, data_json FROM stores')
    .all() as Array<{ id: string; owner_uid: string | null; contact_phone: string | null; data_json: string }>;
  for (const row of storeRows) {
    if (options.excludeStoreId && row.id === options.excludeStoreId) continue;
    const sData = parseJsonSafe(row.data_json);
    const ownerUid = String(row.owner_uid || sData.ownerUid || '').trim();
    if (options.excludeOwnStoresForUid && ownerUid && ownerUid === options.excludeOwnStoresForUid) {
      continue;
    }
    const cPhone = normalizeSqlitePhone(sData.contactPhone || row.contact_phone || '');
    const waPhone = normalizeSqlitePhone(sData.whatsappNumber || '');
    if ((cPhone && cPhone === cleanPhone) || (waPhone && waPhone === cleanPhone)) {
      return {
        conflict: true,
        source: 'stores',
        holderUid: ownerUid || null,
        holderStoreId: row.id,
        reason: 'This phone number is already registered to another active store.',
      };
    }
  }

  const lookupId = buildSqliteLookupDocId('phone', cleanPhone);
  const lookupRow = db
    .prepare('SELECT uid, active FROM account_lookups WHERE id = ?')
    .get(lookupId) as { uid?: string; active?: number } | undefined;
  if (lookupRow) {
    if (lookupRow.active === 0) {
      db.prepare('DELETE FROM account_lookups WHERE id = ?').run(lookupId);
    } else if (lookupRow.uid && lookupRow.uid !== options.excludeUid) {
      const holderUid = String(lookupRow.uid);
      const hasActiveUser =
        !deletedUids.has(holderUid) &&
        Boolean(db.prepare('SELECT uid FROM users WHERE uid = ? LIMIT 1').get(holderUid));
      const hasActiveStore = Boolean(
        db.prepare('SELECT id FROM stores WHERE owner_uid = ? LIMIT 1').get(holderUid)
      );
      if (!hasActiveUser && !hasActiveStore) {
        db.prepare('DELETE FROM account_lookups WHERE id = ?').run(lookupId);
      } else {
        return {
          conflict: true,
          source: 'account_lookups',
          holderUid,
          reason: 'This phone number is already registered to another active account or store.',
        };
      }
    }
  }

  return { conflict: false };
}

export function withDbTransaction<T>(fn: (db: Database.Database) => T): T {
  const db = getSqliteDb();
  const tx = db.transaction(() => fn(db));
  return tx();
}

export function logAdminActivity(params: {
  actorUid?: string | null;
  actorEmail?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  details?: Record<string, any> | null;
}): void {
  try {
    const db = getSqliteDb();
    db.prepare(`
      INSERT INTO admin_activity_logs (actor_uid, actor_email, action, target_type, target_id, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      params.actorUid || null,
      params.actorEmail || null,
      params.action,
      params.targetType || null,
      params.targetId || null,
      params.details ? JSON.stringify(params.details) : null,
      new Date().toISOString()
    );
  } catch {
    // Non-blocking audit trail
  }
}

export function recordOrderStatusHistory(params: {
  orderId: string;
  previousStatus?: string | null;
  newStatus: string;
  paymentStatus?: string | null;
  fulfilmentStatus?: string | null;
  note?: string | null;
  actorUid?: string | null;
}): void {
  try {
    const db = getSqliteDb();
    db.prepare(`
      INSERT INTO order_status_history
      (order_id, previous_status, new_status, payment_status, fulfilment_status, note, actor_uid, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      params.orderId,
      params.previousStatus || null,
      params.newStatus,
      params.paymentStatus || null,
      params.fulfilmentStatus || null,
      params.note ? String(params.note).slice(0, 256) : null,
      params.actorUid || null,
      new Date().toISOString()
    );
  } catch {
    // Non-blocking history entry
  }
}

export const PAYMENT_EXPIRY_WINDOW_MS = 2 * 60 * 60 * 1000;

export function parsePaymentTimestampMs(val: any, fallbackIso?: string | null): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object' && typeof val.seconds === 'number') {
    return val.seconds * 1000;
  }
  if (typeof val === 'string' && val.trim()) {
    const parsed = Date.parse(val.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof fallbackIso === 'string' && fallbackIso.trim()) {
    const parsedFallback = Date.parse(fallbackIso.trim());
    if (Number.isFinite(parsedFallback)) return parsedFallback;
  }
  return NaN;
}

export function isPaymentRequestExpired(
  createdAtVal: any,
  fallbackIso?: string | null,
  nowMs = Date.now()
): boolean {
  const createdMs = parsePaymentTimestampMs(createdAtVal, fallbackIso);
  if (!Number.isFinite(createdMs)) return false;
  return nowMs - createdMs >= PAYMENT_EXPIRY_WINDOW_MS;
}

export function upsertPaymentRecord(params: {
  id?: string;
  orderId?: string | null;
  userId?: string | null;
  paymentMethod: string;
  amount: number;
  mpesaCode?: string | null;
  checkoutRequestId?: string | null;
  merchantRequestId?: string | null;
  receiptNumber?: string | null;
  payerPhone?: string | null;
  paybillOrTill?: string | null;
  accountReference?: string | null;
  status: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'CANCELLED' | 'INSUFFICIENT_FUNDS';
  callbackResponse?: any;
  transactionDate?: string | null;
  verifiedAt?: string | null;
  failureReason?: string | null;
  failureMessage?: string | null;
  expiredAfter2Hours?: boolean;
}): string {
  const db = getSqliteDb();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowTs = isoToTimestampObj(nowIso);

  let existingId = params.id || '';
  let existingRow: { id: string; created_at: string; data_json: string } | undefined;

  if (existingId) {
    existingRow = db.prepare('SELECT id, created_at, data_json FROM payments WHERE id = ?').get(existingId) as any;
  }
  if (!existingRow && params.checkoutRequestId) {
    existingRow = db.prepare('SELECT id, created_at, data_json FROM payments WHERE checkout_request_id = ?').get(params.checkoutRequestId) as any;
    if (existingRow) existingId = existingRow.id;
  }
  if (!existingRow && params.orderId) {
    existingRow = db.prepare('SELECT id, created_at, data_json FROM payments WHERE order_id = ? ORDER BY created_at DESC LIMIT 1').get(params.orderId) as any;
    if (existingRow) existingId = existingRow.id;
  }

  const finalId = existingId || `PAY-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const prevData = existingRow ? parseJsonSafe(existingRow.data_json) : {};
  const prevStatusUpper = String(prevData.status || '').toUpperCase();
  const wasExpired =
    Boolean(prevData.expiredAfter2Hours) ||
    (prevStatusUpper !== 'SUCCESSFUL' && isPaymentRequestExpired(prevData.createdAt, existingRow?.created_at, nowMs));

  let resolvedStatus = params.status || prevData.status || 'PENDING';
  let resolvedFailureReason = params.failureReason ?? params.failureMessage ?? prevData.failureReason ?? prevData.failureMessage ?? null;
  let resolvedExpiredFlag = Boolean(params.expiredAfter2Hours || prevData.expiredAfter2Hours);

  if (prevStatusUpper === 'SUCCESSFUL' && resolvedStatus === 'PENDING') {
    resolvedStatus = 'SUCCESSFUL';
  } else if (wasExpired && prevStatusUpper !== 'SUCCESSFUL') {
    resolvedStatus = 'FAILED';
    resolvedExpiredFlag = true;
    resolvedFailureReason =
      resolvedFailureReason ||
      'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
  }

  const merged = {
    ...prevData,
    id: finalId,
    orderId: params.orderId ?? prevData.orderId ?? null,
    userId: params.userId ?? prevData.userId ?? null,
    paymentMethod: params.paymentMethod || prevData.paymentMethod || 'till',
    amount: Number(params.amount ?? prevData.amount ?? 0),
    mpesaCode: params.mpesaCode ?? prevData.mpesaCode ?? null,
    checkoutRequestId: params.checkoutRequestId ?? prevData.checkoutRequestId ?? null,
    merchantRequestId: params.merchantRequestId ?? prevData.merchantRequestId ?? null,
    receiptNumber: params.receiptNumber ?? params.mpesaCode ?? prevData.receiptNumber ?? null,
    payerPhone: params.payerPhone ?? prevData.payerPhone ?? null,
    paybillOrTill: params.paybillOrTill ?? prevData.paybillOrTill ?? null,
    accountReference: params.accountReference ?? prevData.accountReference ?? null,
    status: resolvedStatus,
    ...(resolvedFailureReason ? { failureReason: resolvedFailureReason } : {}),
    ...(resolvedExpiredFlag ? { expiredAfter2Hours: true, expiredAt: prevData.expiredAt || nowIso } : {}),
    callbackResponse: params.callbackResponse ?? prevData.callbackResponse ?? null,
    transactionDate: params.transactionDate ?? prevData.transactionDate ?? null,
    verifiedAt: resolvedStatus === 'SUCCESSFUL' ? params.verifiedAt ?? prevData.verifiedAt ?? null : null,
    createdAt: prevData.createdAt || nowTs,
    updatedAt: nowTs,
  };

  writeRawDoc(db, 'payments', finalId, merged, existingRow?.created_at);
  return finalId;
}

export function expireStalePendingPayments(dbParam?: Database.Database): number {
  const db = dbParam || getSqliteDb();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowTs = isoToTimestampObj(nowIso);
  const expiryReason = 'Payment was not completed within 2 hours and has been marked as failed.';

  let expiredCount = 0;

  const tx = db.transaction(() => {
    const expiredOrderIds = new Set<string>();
    const expiredCheckoutIds = new Set<string>();

    // 1. Mark all PENDING rows in `payments` older than 2 hours as FAILED
    const pendingPayments = db
      .prepare("SELECT id, order_id, checkout_request_id, created_at, data_json FROM payments WHERE UPPER(status) = 'PENDING'")
      .all() as Array<{
      id: string;
      order_id: string | null;
      checkout_request_id: string | null;
      created_at: string;
      data_json: string;
    }>;

    for (const row of pendingPayments) {
      const data = parseJsonSafe(row.data_json);
      if (!isPaymentRequestExpired(data.createdAt, row.created_at, nowMs)) {
        continue;
      }
      const updated = {
        ...data,
        status: 'FAILED',
        failureReason: expiryReason,
        expiredAfter2Hours: true,
        expiredAt: nowIso,
        updatedAt: nowTs,
      };
      writeRawDoc(db, 'payments', row.id, updated, row.created_at);
      expiredCount += 1;
      if (row.order_id) expiredOrderIds.add(String(row.order_id));
      if (row.checkout_request_id) expiredCheckoutIds.add(String(row.checkout_request_id));
      if (data.orderId) expiredOrderIds.add(String(data.orderId));
      if (data.checkoutRequestId) expiredCheckoutIds.add(String(data.checkoutRequestId));
    }

    // 2. Mark all pending unconfirmed `orders` older than 2 hours (or linked to an expired payment) as failed
    const pendingOrders = db
      .prepare("SELECT id, checkout_request_id, callback_confirmed, created_at, data_json FROM orders WHERE LOWER(status) = 'pending'")
      .all() as Array<{
      id: string;
      checkout_request_id: string | null;
      callback_confirmed: number;
      created_at: string;
      data_json: string;
    }>;

    for (const row of pendingOrders) {
      if (row.callback_confirmed) continue;
      const data = parseJsonSafe(row.data_json);
      if (data.callbackConfirmed) continue;
      const isLinkedExpired =
        expiredOrderIds.has(row.id) ||
        Boolean(row.checkout_request_id && expiredCheckoutIds.has(String(row.checkout_request_id)));
      if (!isLinkedExpired && !isPaymentRequestExpired(data.createdAt, row.created_at, nowMs)) {
        continue;
      }
      const updated = {
        ...data,
        status: 'failed',
        paymentStatus: 'FAILED',
        fulfilmentStatus: 'FAILED',
        failureMessage: data.failureMessage || expiryReason,
        expiredAfter2Hours: true,
        expiredAt: nowIso,
        updatedAt: nowTs,
      };
      writeRawDoc(db, 'orders', row.id, updated, row.created_at);
      expiredOrderIds.add(row.id);
      if (row.checkout_request_id) expiredCheckoutIds.add(String(row.checkout_request_id));
      if (data.checkoutRequestId) expiredCheckoutIds.add(String(data.checkoutRequestId));
      expiredCount += 1;

      try {
        db.prepare(`
          INSERT INTO order_status_history (order_id, previous_status, new_status, payment_status, fulfilment_status, note, actor_uid, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(row.id, 'pending', 'failed', 'FAILED', 'FAILED', expiryReason, 'system_2h_expiry', nowIso);
      } catch {
        // Ignore history log errors
      }
    }

    // 3. Mark any remaining pending unconfirmed `payment_callbacks` older than 2 hours as failed
    const pendingCallbacks = db
      .prepare("SELECT checkout_request_id, order_id, callback_confirmed, created_at, data_json FROM payment_callbacks WHERE LOWER(status) = 'pending'")
      .all() as Array<{
      checkout_request_id: string;
      order_id: string | null;
      callback_confirmed: number;
      created_at: string;
      data_json: string;
    }>;

    for (const row of pendingCallbacks) {
      if (row.callback_confirmed) continue;
      const data = parseJsonSafe(row.data_json);
      if (data.callbackConfirmed) continue;
      const isLinkedExpired =
        expiredCheckoutIds.has(row.checkout_request_id) ||
        Boolean(row.order_id && expiredOrderIds.has(String(row.order_id)));
      if (!isLinkedExpired && !isPaymentRequestExpired(data.createdAt, row.created_at, nowMs)) {
        continue;
      }
      const updated = {
        ...data,
        status: 'failed',
        failureMessage: data.failureMessage || expiryReason,
        expiredAfter2Hours: true,
        expiredAt: nowIso,
        updatedAt: nowTs,
      };
      writeRawDoc(db, 'payment_callbacks', row.checkout_request_id, updated, row.created_at);
      expiredCount += 1;
      if (row.order_id) expiredOrderIds.add(String(row.order_id));
      expiredCheckoutIds.add(row.checkout_request_id);
    }

    // 4. Catch any remaining PENDING payment whose order or checkout was marked expired in steps 2-3
    if (expiredOrderIds.size > 0 || expiredCheckoutIds.size > 0) {
      const remainingPendingPayments = db
        .prepare("SELECT id, order_id, checkout_request_id, created_at, data_json FROM payments WHERE UPPER(status) = 'PENDING'")
        .all() as Array<{
        id: string;
        order_id: string | null;
        checkout_request_id: string | null;
        created_at: string;
        data_json: string;
      }>;
      for (const pRow of remainingPendingPayments) {
        const matchesOrder = pRow.order_id && expiredOrderIds.has(String(pRow.order_id));
        const matchesCheckout = pRow.checkout_request_id && expiredCheckoutIds.has(String(pRow.checkout_request_id));
        if (!matchesOrder && !matchesCheckout) continue;
        const pData = parseJsonSafe(pRow.data_json);
        const updated = {
          ...pData,
          status: 'FAILED',
          failureReason: expiryReason,
          expiredAfter2Hours: true,
          expiredAt: nowIso,
          updatedAt: nowTs,
        };
        writeRawDoc(db, 'payments', pRow.id, updated, pRow.created_at);
        expiredCount += 1;
      }
    }
  });

  tx();
  return expiredCount;
}

export function computeStrictSubscriptionWindow(
  durationDays: number,
  startDate: Date = new Date()
): { activatedAt: string; expiresAt: string; durationDays: number } {
  const requestedDays = Math.max(1, Math.round(Number(durationDays) || 30));
  const start = new Date(startDate.getTime());

  let end: Date;
  if (requestedDays === 30) {
    // Strictly 1 calendar month from subscription start (clamping month-end e.g. Jan 31 -> Feb 28/29)
    end = new Date(start.getTime());
    const startDay = end.getUTCDate();
    end.setUTCDate(1);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const daysInTargetMonth = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
    end.setUTCDate(Math.min(startDay, daysInTargetMonth));
  } else {
    end = new Date(start.getTime() + requestedDays * 24 * 60 * 60 * 1000);
  }

  return {
    activatedAt: start.toISOString(),
    expiresAt: end.toISOString(),
    durationDays: requestedDays,
  };
}

export function isStoreSubscriptionActiveNow(storeData: Record<string, any> | null | undefined, nowMs = Date.now()): boolean {
  if (!storeData) return false;
  if (storeData.active === false) return false;
  const sub = storeData.subscription || {};
  const status = String(sub.status || '').toLowerCase();
  if (status === 'suspended' || status === 'expired' || status === 'cancelled' || status === 'pending_payment') {
    return false;
  }
  if (sub.expiresAt) {
    const expMs = Date.parse(String(sub.expiresAt));
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      return false;
    }
  }
  return true;
}

let lastExpiryAlertSweepAt = 0;

function dispatchStoreSubscriptionAlertAsync(params: {
  storeId: string;
  storeName: string;
  storeSlug?: string | null;
  storeNumber?: string | null;
  ownerUid?: string | null;
  ownerEmail?: string | null;
  contactEmail?: string | null;
  planName?: string | null;
  expiresAt: string;
  kind: 'two_days_left' | 'expired';
}) {
  const recipients = Array.from(
    new Set(
      [params.ownerEmail, params.contactEmail]
        .map((e) => String(e || '').trim().toLowerCase())
        .filter((e) => e && e.includes('@'))
    )
  );
  if (recipients.length === 0 && !params.ownerUid) return;

  const formattedExpiry = (() => {
    try {
      return new Date(params.expiresAt).toLocaleString('en-KE', {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
    } catch {
      return params.expiresAt;
    }
  })();

  const storeUrl = params.storeSlug ? 'https://vidzikodatahub.co.ke' : null;

  import('./emailAndNotifyService.js')
    .then(({ dispatchUserNotificationAndEmail }) => {
      const isExpiredKind = params.kind === 'expired';
      const title = isExpiredKind
        ? `Store Subscription Expired: ${params.storeName}`
        : `Subscription Expiring in 2 Days: ${params.storeName}`;
      const message = isExpiredKind
        ? `Your store "${params.storeName}" subscription expired on ${formattedExpiry}. Customer purchases are paused until you renew your subscription plan.`
        : `Your store "${params.storeName}" subscription has 2 days or less remaining (expires ${formattedExpiry}). Renew now to avoid storefront downtime.`;
      const details = [
        { label: 'Store Name', value: params.storeName },
        ...(params.storeNumber ? [{ label: 'Store Number', value: params.storeNumber }] : []),
        { label: 'Plan', value: String(params.planName || 'Store Subscription') },
        { label: 'Expiry Date', value: formattedExpiry },
        { label: 'Status', value: isExpiredKind ? 'Expired (Renewal Required)' : 'Expiring Soon (<= 48 Hours)' },
      ];

      const primaryRecipient = recipients[0] || null;
      dispatchUserNotificationAndEmail({
        uid: params.ownerUid || null,
        recipientEmail: primaryRecipient,
        title,
        message,
        type: isExpiredKind ? 'error' : 'warning',
        category: isExpiredKind ? 'subscription_expired' : 'subscription_2day_warning',
        badge: isExpiredKind ? 'SUBSCRIPTION EXPIRED' : '2-DAY EXPIRY ALERT',
        cardTheme: isExpiredKind ? 'crimson' : 'amber',
        details,
        ctaLabel: 'Renew Store Subscription',
        ctaUrl: storeUrl,
        sendEmail: Boolean(primaryRecipient),
        metadata: {
          storeId: params.storeId,
          storeSlug: params.storeSlug || null,
          expiresAt: params.expiresAt,
        },
      }).catch(() => {});

      for (const extraEmail of recipients.slice(1)) {
        dispatchUserNotificationAndEmail({
          uid: null,
          recipientEmail: extraEmail,
          title,
          message,
          type: isExpiredKind ? 'error' : 'warning',
          category: isExpiredKind ? 'subscription_expired' : 'subscription_2day_warning',
          badge: isExpiredKind ? 'SUBSCRIPTION EXPIRED' : '2-DAY EXPIRY ALERT',
          cardTheme: isExpiredKind ? 'crimson' : 'amber',
          details,
          ctaLabel: 'Renew Store Subscription',
          ctaUrl: storeUrl,
          sendEmail: true,
        }).catch(() => {});
      }
    })
    .catch(() => {});
}

export function enforceExpiredStoreSubscriptions(dbParam?: Database.Database): number {
  const db = dbParam || getSqliteDb();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const twoDaysFromNowIso = new Date(nowMs + 2 * 24 * 60 * 60 * 1000).toISOString();

  const expiredCandidates = db
    .prepare(`
      SELECT id, created_at, data_json
      FROM stores
      WHERE subscription_expires_at IS NOT NULL
        AND subscription_expires_at <= ?
        AND (active = 1 OR subscription_status = 'active')
    `)
    .all(nowIso) as Array<{ id: string; created_at: string; data_json: string }>;

  const newlyExpiredAlerts: Array<{
    storeId: string;
    storeName: string;
    storeSlug?: string | null;
    storeNumber?: string | null;
    ownerUid?: string | null;
    ownerEmail?: string | null;
    contactEmail?: string | null;
    planName?: string | null;
    expiresAt: string;
  }> = [];

  if (expiredCandidates.length > 0) {
    const tx = db.transaction(() => {
      for (const row of expiredCandidates) {
        const data = parseJsonSafe(row.data_json);
        const expAt = String(data.subscription?.expiresAt || nowIso);
        const alreadyNotifiedExpired = data.subscription?.expiredNotifiedFor === expAt;
        const nextSub = {
          ...(data.subscription || {}),
          status: 'expired',
          expiredNotifiedFor: expAt,
        };
        const updated = {
          ...data,
          active: false,
          subscription: nextSub,
          updatedAt: isoToTimestampObj(nowIso),
        };
        writeRawDoc(db, 'stores', row.id, updated, row.created_at);

        if (!alreadyNotifiedExpired) {
          newlyExpiredAlerts.push({
            storeId: row.id,
            storeName: String(data.name || row.id),
            storeSlug: data.slug || null,
            storeNumber: data.storeNumber || null,
            ownerUid: data.ownerUid || null,
            ownerEmail: data.ownerEmail || null,
            contactEmail: data.contactEmail || null,
            planName: data.subscription?.planName || data.subscription?.plan || null,
            expiresAt: expAt,
          });
        }

        const subRows = db
          .prepare("SELECT id, created_at, data_json FROM store_subscriptions WHERE store_id = ? AND status = 'active'")
          .all(row.id) as Array<{ id: string; created_at: string; data_json: string }>;
        for (const sRow of subRows) {
          const sData = parseJsonSafe(sRow.data_json);
          const sUpdated = {
            ...sData,
            status: 'expired',
            updatedAt: nowIso,
          };
          writeRawDoc(db, 'store_subscriptions', sRow.id, sUpdated, sRow.created_at);
        }
      }
    });
    tx();

    for (const item of newlyExpiredAlerts) {
      dispatchStoreSubscriptionAlertAsync({ ...item, kind: 'expired' });
    }
  }

  // Sweep active stores with <= 2 days (48 hours) remaining before expiration (throttled to every 30s)
  if (nowMs - lastExpiryAlertSweepAt >= 30_000) {
    lastExpiryAlertSweepAt = nowMs;
    const expiringSoonRows = db
      .prepare(`
        SELECT id, created_at, data_json, subscription_expires_at
        FROM stores
        WHERE active = 1
          AND subscription_status = 'active'
          AND subscription_expires_at IS NOT NULL
          AND subscription_expires_at > ?
          AND subscription_expires_at <= ?
      `)
      .all(nowIso, twoDaysFromNowIso) as Array<{
      id: string;
      created_at: string;
      data_json: string;
      subscription_expires_at: string;
    }>;

    const twoDayAlertsToSend: Array<{
      storeId: string;
      storeName: string;
      storeSlug?: string | null;
      storeNumber?: string | null;
      ownerUid?: string | null;
      ownerEmail?: string | null;
      contactEmail?: string | null;
      planName?: string | null;
      expiresAt: string;
    }> = [];

    if (expiringSoonRows.length > 0) {
      const warnTx = db.transaction(() => {
        for (const row of expiringSoonRows) {
          const data = parseJsonSafe(row.data_json);
          const expAt = String(data.subscription?.expiresAt || row.subscription_expires_at || '');
          if (!expAt || data.subscription?.expiry2DayNotifiedFor === expAt) {
            continue;
          }
          const updated = {
            ...data,
            subscription: {
              ...(data.subscription || {}),
              expiry2DayNotifiedFor: expAt,
              expiry2DayNotifiedAt: nowIso,
            },
            updatedAt: isoToTimestampObj(nowIso),
          };
          writeRawDoc(db, 'stores', row.id, updated, row.created_at);
          twoDayAlertsToSend.push({
            storeId: row.id,
            storeName: String(data.name || row.id),
            storeSlug: data.slug || null,
            storeNumber: data.storeNumber || null,
            ownerUid: data.ownerUid || null,
            ownerEmail: data.ownerEmail || null,
            contactEmail: data.contactEmail || null,
            planName: data.subscription?.planName || data.subscription?.plan || null,
            expiresAt: expAt,
          });
        }
      });
      warnTx();

      for (const alertItem of twoDayAlertsToSend) {
        dispatchStoreSubscriptionAlertAsync({ ...alertItem, kind: 'two_days_left' });
      }
    }
  }

  return expiredCandidates.length;
}

export function recordStoreSubscriptionActivation(params: {
  storeId: string;
  planId: string;
  planName?: string | null;
  amount: number;
  durationDays: number;
  mpesaReceipt?: string | null;
  orderId?: string | null;
  activatedAt?: string | null;
  expiresAt?: string | null;
  actorUid?: string | null;
}): { store: Record<string, any>; subscriptionRecord: Record<string, any> } {
  const db = getSqliteDb();
  const storeRow = readSingleRawDoc(db, 'stores', params.storeId);
  if (!storeRow.exists || !storeRow.data) {
    throw createGatewayError('Store not found for subscription activation.', 'not-found');
  }

  const startDate = params.activatedAt ? new Date(params.activatedAt) : new Date();
  const safeStart = Number.isNaN(startDate.getTime()) ? new Date() : startDate;
  const strictWindow = computeStrictSubscriptionWindow(params.durationDays, safeStart);

  // Enforce strict window: use caller-provided expiresAt ONLY if it does not exceed the strict duration window
  let finalExpiresAt = strictWindow.expiresAt;
  if (params.expiresAt) {
    const candMs = Date.parse(params.expiresAt);
    const strictEndMs = Date.parse(strictWindow.expiresAt);
    if (Number.isFinite(candMs) && candMs > safeStart.getTime() && candMs <= strictEndMs) {
      finalExpiresAt = new Date(candMs).toISOString();
    }
  }

  const nowIso = new Date().toISOString();
  const nowTs = isoToTimestampObj(nowIso);
  const subId = `SUB-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

  const result = db.transaction(() => {
    const prevStore = storeRow.data!;
    const subPayload = {
      ...(prevStore.subscription || {}),
      plan: params.planId,
      planName: params.planName || prevStore.subscription?.planName || params.planId,
      status: 'active',
      monthlyFee: Number(params.amount),
      price: Number(params.amount),
      billingCycle: 'monthly',
      durationDays: strictWindow.durationDays,
      activatedAt: strictWindow.activatedAt,
      paidAt: strictWindow.activatedAt,
      expiresAt: finalExpiresAt,
      mpesaReceipt: params.mpesaReceipt || prevStore.subscription?.mpesaReceipt || null,
    };

    const updatedStore: Record<string, any> = {
      ...prevStore,
      active: true,
      verified: true,
      verifiedAt: prevStore.verifiedAt || nowTs,
      subscription: subPayload,
      updatedAt: nowTs,
    };
    writeRawDoc(db, 'stores', params.storeId, updatedStore, storeRow.createdAt);

    // Supersede any previously active ledger rows for this store
    const activeSubRows = db
      .prepare("SELECT id, created_at, data_json FROM store_subscriptions WHERE store_id = ? AND status = 'active'")
      .all(params.storeId) as Array<{ id: string; created_at: string; data_json: string }>;
    for (const prevRow of activeSubRows) {
      const prevSubData = parseJsonSafe(prevRow.data_json);
      writeRawDoc(
        db,
        'store_subscriptions',
        prevRow.id,
        { ...prevSubData, status: 'superseded', updatedAt: nowIso },
        prevRow.created_at
      );
    }

    const subRecord = {
      id: subId,
      storeId: params.storeId,
      storeName: updatedStore.name || null,
      storeSlug: updatedStore.slug || null,
      ownerUid: updatedStore.ownerUid || '',
      ownerEmail: updatedStore.ownerEmail || null,
      planId: params.planId,
      planName: subPayload.planName,
      amount: Number(params.amount),
      durationDays: strictWindow.durationDays,
      status: 'active',
      mpesaReceipt: params.mpesaReceipt || null,
      orderId: params.orderId || null,
      activatedAt: strictWindow.activatedAt,
      expiresAt: finalExpiresAt,
      createdBy: params.actorUid || updatedStore.ownerUid || null,
      createdAt: nowTs,
      updatedAt: nowTs,
    };
    writeRawDoc(db, 'store_subscriptions', subId, subRecord, nowIso);

    if (updatedStore.ownerUid) {
      const ownerRow = readSingleRawDoc(db, 'users', String(updatedStore.ownerUid));
      if (ownerRow.exists && ownerRow.data) {
        writeRawDoc(
          db,
          'users',
          String(updatedStore.ownerUid),
          {
            ...ownerRow.data,
            status: 'approved',
            storeId: params.storeId,
            storeSlug: updatedStore.slug || ownerRow.data.storeSlug || null,
            updatedAt: nowTs,
          },
          ownerRow.createdAt
        );
      }
    }

    return { store: { id: params.storeId, ...updatedStore }, subscriptionRecord: subRecord };
  })();

  return result;
}

export function getAdminDashboardStats(): Record<string, any> {
  const db = getSqliteDb();
  enforceExpiredStoreSubscriptions(db);
  expireStalePendingPayments(db);
  const totalUsers = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
  const totalOffers = (db.prepare('SELECT COUNT(*) AS c FROM offers').get() as { c: number }).c;
  const activeOffers = (db.prepare('SELECT COUNT(*) AS c FROM offers WHERE active = 1').get() as { c: number }).c;
  const totalStores = (db.prepare('SELECT COUNT(*) AS c FROM stores').get() as { c: number }).c;
  const activeStores = (db.prepare("SELECT COUNT(*) AS c FROM stores WHERE active = 1 AND subscription_status = 'active'").get() as { c: number }).c;
  const expiredStores = (db.prepare("SELECT COUNT(*) AS c FROM stores WHERE subscription_status = 'expired'").get() as { c: number }).c;
  const totalSubscriptions = (db.prepare('SELECT COUNT(*) AS c FROM store_subscriptions').get() as { c: number }).c;
  const totalOrders = (db.prepare('SELECT COUNT(*) AS c FROM orders').get() as { c: number }).c;
  const completedOrders = (db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'completed'").get() as { c: number }).c;
  const pendingOrders = (db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'pending'").get() as { c: number }).c;
  const failedOrders = (db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status IN ('failed', 'cancelled', 'insufficient_funds')").get() as { c: number }).c;
  const totalRevenue = (db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM orders WHERE status = 'completed'").get() as { s: number }).s;
  const totalPayments = (db.prepare('SELECT COUNT(*) AS c FROM payments').get() as { c: number }).c;
  const successfulPayments = (db.prepare("SELECT COUNT(*) AS c FROM payments WHERE status = 'SUCCESSFUL'").get() as { c: number }).c;
  const recentActivities = (db.prepare('SELECT id, actor_uid, actor_email, action, target_type, target_id, details_json, created_at FROM admin_activity_logs ORDER BY id DESC LIMIT 50').all() as any[]).map((r) => ({
    id: r.id,
    actorUid: r.actor_uid,
    actorEmail: r.actor_email,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    details: parseJsonSafe(r.details_json),
    createdAt: r.created_at,
  }));

  return {
    totalUsers,
    totalOffers,
    activeOffers,
    totalStores,
    activeStores,
    expiredStores,
    totalSubscriptions,
    totalOrders,
    completedOrders,
    pendingOrders,
    failedOrders,
    totalRevenue,
    totalPayments,
    successfulPayments,
    recentActivities,
  };
}
