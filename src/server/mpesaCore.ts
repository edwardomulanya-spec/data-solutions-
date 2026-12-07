import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  dbGetDoc,
  dbQueryCollection,
  dbSetDoc,
  dbAddDoc,
  dbUpdateDoc,
  dbDeleteDoc,
  verifyFirebaseIdToken,
  resolveCallerContext,
  withDbTransaction,
  logAdminActivity,
  recordOrderStatusHistory,
  upsertPaymentRecord,
  getAdminDashboardStats,
  generateInternalUserId,
  isoToTimestampObj,
  computeStrictSubscriptionWindow,
  isStoreSubscriptionActiveNow,
  enforceExpiredStoreSubscriptions,
  recordStoreSubscriptionActivation,
  PAYMENT_EXPIRY_WINDOW_MS,
  parsePaymentTimestampMs,
  isPaymentRequestExpired,
  expireStalePendingPayments,
  checkGlobalEmailConflict,
  checkGlobalPhoneConflict,
  type CallerContext,
} from './sqliteGateway.js';
import {
  DEFAULT_SQLITE_DATA_KEY,
  SQLITE_DATA_ENV_KEY,
  ensureSqliteReady,
  getActiveSqliteDriverName,
  getLastSqliteInitError,
  getSqliteDataKey,
  getSqliteDb,
  getSqliteDbPath,
  isSqliteConnected,
} from './sqliteDb.js';
import {
  isSuperAdminTokenUser,
  issueLocalSessionToken,
  upsertUserCredentialInSqlite,
  upsertAccountLookupInSqlite,
  verifySqliteLoginCredentials,
  verifyWithFirebaseIdentityToolkit,
  checkFirebaseUserByEmailIfConfigured,
  syncFirebaseAuthUsersToSqlite,
  removeUserCredentialFromSqlite,
  updateUserCredentialEmailInSqlite,
  revokeAccountLookupInSqlite,
  deleteAccountLookupFromSqlite,
  deleteAllAccountLookupsForUid,
  updateFirebaseEmailIfConfigured,
  deleteFirebaseUserIfConfigured,
  normalizeSqlitePhone,
  issueSignedActionToken,
  verifySignedActionToken,
  updateFirebasePasswordIfConfigured,
} from './authVerifier.js';
import {
  SYSTEM_SENDER_EMAIL,
  SYSTEM_SMTP_HOST,
  SYSTEM_SMTP_PORT,
  SYSTEM_SMTP_SECURE,
  SYSTEM_FROM_NAME,
  SMTP_CONFIG_DOC_ID,
  OFFICIAL_EMAIL_BUTTON_URL,
  resolveSmtpConfig,
  buildMaskedSmtpSummary,
  encryptGmailAppPassword,
  normalizeGmailAppPassword,
  sendSystemEmail,
  dispatchUserNotificationAndEmail,
  createAndSendEmailOtp,
  verifyEmailOtpCode,
  buildStoreDocumentsEmailHtml,
  buildAccountDetailsEmailHtml,
  buildDailySalesReportEmailHtml,
  buildAdminBroadcastEmailHtml,
  maskEmailAddress,
  type EmailAttachmentPayload,
  type OtpPurpose,
  type NotificationCardTheme,
  type DailySalesReportLineItem,
} from './emailAndNotifyService.js';
import { validateHarshPassword } from '../lib/passwordPolicy.js';
import {
  buildSecurityHeaders,
  sanitizeUrlForStorage,
  validateSafePlainText,
} from './inputSanitizer.js';

export type PaymentMode = 'till' | 'paybill';

export const DEFAULT_TILL_NUMBER = '4979027';
export const DEFAULT_PAYBILL_NUMBER = '1446558';
export const DEFAULT_INSTALIPA_API_URL = 'https://api.instalipa.co.ke/api/v1/airtime/purchase';
export const INSTALIPA_CONFIG_DOC_ID = 'instalipa_config';

function resolveWritableRuntimeFile(filename: string): string {
  const localPath = path.join(process.cwd(), filename);
  try {
    fs.accessSync(process.cwd(), fs.constants.W_OK);
    return localPath;
  } catch {
    return path.join(os.tmpdir(), filename);
  }
}

const INSTALIPA_RUNTIME_FILE = resolveWritableRuntimeFile('.instalipa-runtime.json');

export interface VercelEnvKeyDescriptor {
  key: string;
  group: 'shared' | 'till' | 'paybill' | 'instalipa';
  required: boolean;
  isSecret: boolean;
  description: string;
  configured: boolean;
  preview: string;
}

const PAYMENT_SESSIONS = new Map<string, any>();
const MIGRATED_ORDER_IDS = new Map<string, string>();
const AIRTIME_DISPATCH_LOCKS = new Map<string, Promise<any>>();
const LOGIN_FAILURE_WINDOWS = new Map<string, { count: number; resetAt: number }>();

function cleanupExpiredInMemoryPaymentSessions(nowMs = Date.now()): void {
  const nowIso = new Date(nowMs).toISOString();
  const expiryReason = 'Payment was not completed within 2 hours and has been marked as failed.';
  for (const [key, sess] of PAYMENT_SESSIONS.entries()) {
    if (!sess || sess.status !== 'pending') continue;
    if (isPaymentRequestExpired(sess.createdAt, sess.updatedAt, nowMs)) {
      sess.status = 'failed';
      sess.failureMessage = sess.failureMessage || expiryReason;
      sess.expiredAfter2Hours = true;
      sess.updatedAt = nowIso;
      PAYMENT_SESSIONS.set(key, sess);
    }
  }
}

export function runPendingPaymentExpirySweep(): number {
  const count = expireStalePendingPayments();
  cleanupExpiredInMemoryPaymentSessions();
  return count;
}

function checkPaymentWindowExpiredAfter2Hours(params: {
  orderId?: string | null;
  checkoutRequestId?: string | null;
  paymentId?: string | null;
}): { expired: boolean; alreadyCompleted: boolean; createdAtMs: number | null } {
  const nowMs = Date.now();
  const db = getSqliteDb();
  const cleanOrderId = String(params.orderId || '').trim();
  const cleanCheckoutId = String(params.checkoutRequestId || '').trim();
  const cleanPaymentId = String(params.paymentId || '').trim();

  let alreadyCompleted = false;
  let alreadyExpiredFlag = false;
  let earliestCreatedMs: number | null = null;

  const trackCreated = (val: any, fallbackIso?: string | null) => {
    const ms = parsePaymentTimestampMs(val, fallbackIso);
    if (Number.isFinite(ms) && (earliestCreatedMs === null || ms < earliestCreatedMs)) {
      earliestCreatedMs = ms;
    }
  };

  try {
    if (cleanPaymentId) {
      const pRow = db
        .prepare('SELECT status, created_at, data_json FROM payments WHERE id = ? LIMIT 1')
        .get(cleanPaymentId) as { status?: string; created_at?: string; data_json?: string } | undefined;
      if (pRow) {
        const pData = pRow.data_json ? JSON.parse(pRow.data_json) : {};
        if (String(pRow.status || pData.status || '').toUpperCase() === 'SUCCESSFUL') alreadyCompleted = true;
        if (pData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(pData.createdAt, pRow.created_at);
      }
    }
    if (cleanCheckoutId) {
      const pByCk = db
        .prepare('SELECT status, created_at, data_json FROM payments WHERE checkout_request_id = ? LIMIT 1')
        .get(cleanCheckoutId) as { status?: string; created_at?: string; data_json?: string } | undefined;
      if (pByCk) {
        const pData = pByCk.data_json ? JSON.parse(pByCk.data_json) : {};
        if (String(pByCk.status || pData.status || '').toUpperCase() === 'SUCCESSFUL') alreadyCompleted = true;
        if (pData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(pData.createdAt, pByCk.created_at);
      }
      const cbRow = db
        .prepare('SELECT status, callback_confirmed, created_at, data_json FROM payment_callbacks WHERE checkout_request_id = ? LIMIT 1')
        .get(cleanCheckoutId) as { status?: string; callback_confirmed?: number; created_at?: string; data_json?: string } | undefined;
      if (cbRow) {
        const cbData = cbRow.data_json ? JSON.parse(cbRow.data_json) : {};
        if (cbRow.callback_confirmed && String(cbRow.status || cbData.status || '').toLowerCase() === 'completed') {
          alreadyCompleted = true;
        }
        if (cbData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(cbData.createdAt, cbRow.created_at);
      }
    }
    if (cleanOrderId) {
      const pByOrd = db
        .prepare('SELECT status, created_at, data_json FROM payments WHERE order_id = ? ORDER BY created_at ASC LIMIT 1')
        .get(cleanOrderId) as { status?: string; created_at?: string; data_json?: string } | undefined;
      if (pByOrd) {
        const pData = pByOrd.data_json ? JSON.parse(pByOrd.data_json) : {};
        if (String(pByOrd.status || pData.status || '').toUpperCase() === 'SUCCESSFUL') alreadyCompleted = true;
        if (pData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(pData.createdAt, pByOrd.created_at);
      }
      const ordRow = db
        .prepare('SELECT status, callback_confirmed, created_at, data_json FROM orders WHERE id = ? LIMIT 1')
        .get(cleanOrderId) as { status?: string; callback_confirmed?: number; created_at?: string; data_json?: string } | undefined;
      if (ordRow) {
        const oData = ordRow.data_json ? JSON.parse(ordRow.data_json) : {};
        if (ordRow.callback_confirmed && String(ordRow.status || oData.status || '').toLowerCase() === 'completed') {
          alreadyCompleted = true;
        }
        if (oData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(oData.createdAt, ordRow.created_at);
      }
    }
  } catch {
    // Ignore parse errors
  }

  if (cleanOrderId && PAYMENT_SESSIONS.has(cleanOrderId)) {
    const sess = PAYMENT_SESSIONS.get(cleanOrderId);
    if (sess?.status === 'completed' && sess?.callbackConfirmed) alreadyCompleted = true;
    if (sess?.expiredAfter2Hours) alreadyExpiredFlag = true;
    trackCreated(sess?.createdAt);
  }

  if (alreadyCompleted) {
    return { expired: false, alreadyCompleted: true, createdAtMs: earliestCreatedMs };
  }

  const expiredByAge = earliestCreatedMs !== null && nowMs - earliestCreatedMs >= PAYMENT_EXPIRY_WINDOW_MS;
  return {
    expired: alreadyExpiredFlag || expiredByAge,
    alreadyCompleted: false,
    createdAtMs: earliestCreatedMs,
  };
}

function getClientIpAddress(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  const raw = Array.isArray(fwd) ? fwd[0] : typeof fwd === 'string' ? fwd.split(',')[0] : '';
  return (raw || req.socket?.remoteAddress || 'unknown').trim().slice(0, 64);
}

function isLoginRateLimited(key: string): boolean {
  const rec = LOGIN_FAILURE_WINDOWS.get(key);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    LOGIN_FAILURE_WINDOWS.delete(key);
    return false;
  }
  return rec.count >= 12;
}

function recordLoginFailure(key: string): void {
  const now = Date.now();
  const existing = LOGIN_FAILURE_WINDOWS.get(key);
  if (!existing || now > existing.resetAt) {
    LOGIN_FAILURE_WINDOWS.set(key, { count: 1, resetAt: now + 10 * 60 * 1000 });
    if (LOGIN_FAILURE_WINDOWS.size > 5000) {
      const oldest = LOGIN_FAILURE_WINDOWS.keys().next().value;
      if (oldest) LOGIN_FAILURE_WINDOWS.delete(oldest);
    }
    return;
  }
  existing.count += 1;
}

function clearLoginFailures(key: string): void {
  LOGIN_FAILURE_WINDOWS.delete(key);
}

function parseEmailAttachmentsFromBody(rawList: unknown): EmailAttachmentPayload[] {
  if (!Array.isArray(rawList)) return [];
  const out: EmailAttachmentPayload[] = [];
  for (const item of rawList.slice(0, 6)) {
    if (!item || typeof item !== 'object') continue;
    const rawName = String((item as any).filename || 'document').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const dataUrl = String((item as any).dataUrl || '').trim();
    const match = /^data:(application\/pdf|image\/png|image\/jpeg);base64,([a-zA-Z0-9+/=\r\n]+)$/i.exec(dataUrl);
    if (!match) continue;
    const mimeType = match[1].toLowerCase();
    const base64Body = match[2].replace(/[\r\n\s]/g, '');
    const buf = Buffer.from(base64Body, 'base64');
    if (buf.length === 0 || buf.length > 4 * 1024 * 1024) continue;
    out.push({
      filename: rawName || (mimeType === 'application/pdf' ? 'document.pdf' : 'qr.png'),
      content: buf,
      contentType: mimeType,
    });
  }
  return out;
}

async function ensureUserProfileForAuth(params: {
  uid: string;
  email: string;
  authEmail?: string;
  displayName?: string;
  authProvider?: string;
  photoURL?: string | null;
}): Promise<Record<string, any>> {
  const nowTs = isoToTimestampObj(new Date().toISOString());
  const existingSnap = await dbGetDoc('users', params.uid, null, { system: true });
  let matchedStore: { id: string; data: Record<string, any> } | null = null;
  const byUidStores = await dbQueryCollection(
    'stores',
    { filters: [{ field: 'ownerUid', op: '==', value: params.uid }], limitCount: 1 },
    null,
    { system: true }
  );
  if (byUidStores.length > 0) {
    matchedStore = byUidStores[0];
  } else {
    const byEmailStores = await dbQueryCollection(
      'stores',
      { filters: [{ field: 'ownerEmail', op: '==', value: params.email }], limitCount: 1 },
      null,
      { system: true }
    );
    if (byEmailStores.length > 0) {
      matchedStore = byEmailStores[0];
    }
  }

  const isSuper = isSuperAdminTokenUser({
    uid: params.uid,
    email: params.email,
    emailVerified: true,
  });

  if (!existingSnap.exists || !existingSnap.data) {
    const isStoreOwner = !isSuper && Boolean(matchedStore);
    const createdProfile: Record<string, any> = {
      uid: params.uid,
      internalId: generateInternalUserId(params.uid),
      email: params.email,
      authEmail: params.authEmail || params.email,
      displayName: String(
        params.displayName || params.email.split('@')[0] || (isSuper ? 'Vidziko Super Admin' : 'Customer')
      )
        .trim()
        .slice(0, 128),
      phone: matchedStore?.data?.contactPhone || null,
      photoURL: params.photoURL || null,
      authProvider: params.authProvider || 'password',
      status: 'approved',
      role: isSuper ? 'super_admin' : isStoreOwner ? 'store_owner' : 'user',
      accountIntent: isStoreOwner ? 'store_owner' : 'customer',
      storeId: matchedStore?.id || null,
      storeSlug: matchedStore?.data?.slug || null,
      storeNumber: matchedStore?.data?.storeNumber || null,
      emailVerified: true,
      lastLoginAt: nowTs,
      approvedAt: nowTs,
      createdAt: nowTs,
      updatedAt: nowTs,
    };
    await dbSetDoc('users', params.uid, createdProfile, false, null, { system: true });
    if (isSuper) {
      await dbSetDoc(
        'admins',
        params.uid,
        { uid: params.uid, email: createdProfile.email, role: 'super_admin', updatedAt: nowTs },
        true,
        null,
        { system: true }
      ).catch(() => {});
    }
    upsertAccountLookupInSqlite({
      uid: params.uid,
      email: createdProfile.email,
      authEmail: createdProfile.authEmail,
      phone: createdProfile.phone,
    });
    return createdProfile;
  }

  const existing = existingSnap.data;
  const updates: Record<string, any> = {
    lastLoginAt: nowTs,
    updatedAt: nowTs,
  };
  if (params.photoURL && !existing.photoURL) updates.photoURL = params.photoURL;
  if (isSuper && existing.role !== 'super_admin') {
    updates.role = 'super_admin';
    updates.status = 'approved';
  }
  if (matchedStore && !isSuper && (!existing.storeId || !existing.storeSlug)) {
    updates.role = 'store_owner';
    updates.accountIntent = 'store_owner';
    updates.storeId = matchedStore.id;
    updates.storeSlug = matchedStore.data?.slug || null;
    updates.storeNumber = matchedStore.data?.storeNumber || null;
  }
  await dbSetDoc('users', params.uid, updates, true, null, { system: true });
  const refreshed = await dbGetDoc('users', params.uid, null, { system: true });
  const finalProfile = refreshed.data || { ...existing, ...updates };
  upsertAccountLookupInSqlite({
    uid: params.uid,
    email: finalProfile.email || params.email,
    authEmail: finalProfile.authEmail || params.authEmail || params.email,
    phone: finalProfile.phone || null,
  });
  return finalProfile;
}

interface InstalipaRuntimeConfig {
  keyId: string;
  name: string;
  enabled: boolean;
  environment: 'sandbox' | 'production';
  apiUrl: string;
  apiKey: string;
  secretKey: string;
  accountId: string;
  updatedBy?: string | null;
  updatedAt?: any;
}

let INSTALIPA_RUNTIME_CONFIG: InstalipaRuntimeConfig | null = null;

let LAST_MPESA_TEST = {
  lastTestedAt: '',
  lastTestStatus: 'idle' as 'success' | 'failed' | 'idle',
  lastTestMessage: '',
};

function envStr(key: string): string {
  const direct = process.env[key];
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct.trim();
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return '';
}

function envStrAny(keys: string[]): string {
  for (const key of keys) {
    const val = envStr(key);
    if (val) return val;
  }
  return '';
}

function maskSecret(val: string): string {
  if (!val) return '';
  if (val.length <= 6) return '••••••';
  return `${val.slice(0, 3)}••••${val.slice(-4)}`;
}

export function getResolvedEnvironment(): 'sandbox' | 'production' {
  const raw = envStrAny(['mpesa_env', 'mpesa_environment']).toLowerCase();
  if (raw === 'production' || raw === 'live') return 'production';
  if (raw === 'sandbox' || raw === 'test') return 'sandbox';
  const configuredShortcode = envStr('till_short_code') || envStr('short_code');
  if (configuredShortcode && configuredShortcode !== '174379' && !configuredShortcode.startsWith('600')) {
    return 'production';
  }
  return 'production';
}

function hasExplicitMpesaEnv(): boolean {
  const raw = envStrAny(['mpesa_env', 'mpesa_environment']).toLowerCase();
  return raw === 'production' || raw === 'live' || raw === 'sandbox' || raw === 'test';
}

function isSandboxShortcode(shortcode: string): boolean {
  const clean = String(shortcode || '').trim();
  return clean === '174379' || /^600\d{3}$/.test(clean);
}

function resolveHostingPlatformOrigin(): string {
  const explicitOrigin = envStrAny(['app_url', 'public_site_url', 'cf_pages_url', 'render_external_url']);
  if (explicitOrigin && /^https?:\/\//i.test(explicitOrigin)) {
    return explicitOrigin.replace(/\/+$/, '');
  }
  const hostCandidate = envStrAny(['vercel_url', 'railway_public_domain', 'vercel_project_production_url']);
  if (hostCandidate) {
    return `https://${hostCandidate.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`;
  }
  const flyApp = envStr('fly_app_name');
  if (flyApp) {
    return `https://${flyApp}.fly.dev`;
  }
  return '';
}

function resolveCallbackUrl(hostHeader?: string): string {
  const explicit = envStrAny(['mpesa_callback_url', 'callback_url']);
  if (explicit) return explicit;
  const cleanHost = String(hostHeader || '').trim();
  if (cleanHost && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(cleanHost)) {
    return `https://${cleanHost}/api/v1/payments/callback`;
  }
  const platformOrigin = resolveHostingPlatformOrigin();
  if (platformOrigin && /^https:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0)/i.test(platformOrigin)) {
    return `${platformOrigin}/api/v1/payments/callback`;
  }
  return '';
}

function isPublicHttpsCallbackUrl(url: string): boolean {
  if (!url) return false;
  return /^https:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0)(?:[^\s/$.?#].[^\s]*)$/i.test(url.trim());
}

export function resolveMpesaCredentials(mode: PaymentMode, hostHeader?: string) {
  const explicitEnv = hasExplicitMpesaEnv();
  const callbackUrl = resolveCallbackUrl(hostHeader);
  const hasValidCallbackUrl = isPublicHttpsCallbackUrl(callbackUrl);

  if (mode === 'till') {
    const consumerKey = envStr('till_consumer_key');
    const consumerSecret = envStrAny(['till_consumer_secret_key', 'till_cosumer_secret_key']);
    const passkey = envStr('till_pass_key');
    const envShortcode = envStr('till_short_code');
    const explicitTillNumber = envStrAny(['till_number', 'till_agent_number']);
    const explicitStoreNumber = envStrAny([
      'till_store_number',
      'till_store_code',
      'till_ho_number',
      'store_number',
      'head_office_short_code',
    ]);

    let tillStoreNumber: string;
    let tillNumber: string;

    if (explicitStoreNumber) {
      tillStoreNumber = explicitStoreNumber;
      tillNumber =
        explicitTillNumber ||
        (envShortcode && envShortcode !== explicitStoreNumber ? envShortcode : DEFAULT_TILL_NUMBER);
    } else if (envShortcode) {
      if (envShortcode === DEFAULT_TILL_NUMBER) {
        tillStoreNumber = envShortcode;
        tillNumber = explicitTillNumber || DEFAULT_TILL_NUMBER;
      } else if (isSandboxShortcode(envShortcode)) {
        tillStoreNumber = envShortcode;
        tillNumber = explicitTillNumber || envShortcode;
      } else {
        tillStoreNumber = envShortcode;
        tillNumber = explicitTillNumber || DEFAULT_TILL_NUMBER;
      }
    } else {
      tillStoreNumber = DEFAULT_TILL_NUMBER;
      tillNumber = explicitTillNumber || DEFAULT_TILL_NUMBER;
    }

    const environment: 'sandbox' | 'production' = explicitEnv
      ? getResolvedEnvironment()
      : isSandboxShortcode(tillStoreNumber)
      ? 'sandbox'
      : 'production';
    const missingEnvKeys: string[] = [];
    if (!consumerKey || consumerKey.trim().length < 8 || /your_|demo|placeholder/i.test(consumerKey)) {
      missingEnvKeys.push('till_consumer_key');
    }
    if (!consumerSecret || consumerSecret.trim().length < 8 || /your_|demo|placeholder/i.test(consumerSecret)) {
      missingEnvKeys.push('till_consumer_secret_key');
    }
    if (!passkey || passkey.length < 10) missingEnvKeys.push('till_pass_key');

    return {
      mode: 'till' as PaymentMode,
      environment,
      explicitEnv,
      transactionType: 'CustomerBuyGoodsOnline' as const,
      consumerKey,
      consumerSecret,
      passkey,
      businessShortCode: tillStoreNumber,
      partyB: tillNumber,
      tillNumber,
      tillStoreNumber,
      envShortcode,
      hasExplicitStoreNumber: Boolean(explicitStoreNumber),
      callbackUrl,
      hasValidCallbackUrl,
      missingEnvKeys,
      hasLiveCredentials:
        isValidDarajaCredential(consumerKey, consumerSecret) &&
        Boolean(passkey && passkey.length >= 10 && tillNumber && tillStoreNumber),
    };
  }

  const consumerKey = envStr('consumer_key');
  const consumerSecret = envStrAny(['consumer_secret_key', 'cosumer_secret_key']);
  const passkey = envStr('pass_key');
  const envShortcode = envStr('short_code');
  const paybillNumber = envShortcode || DEFAULT_PAYBILL_NUMBER;
  const environment: 'sandbox' | 'production' = explicitEnv
    ? getResolvedEnvironment()
    : isSandboxShortcode(paybillNumber)
    ? 'sandbox'
    : 'production';
  const missingEnvKeys: string[] = [];
  if (!consumerKey || consumerKey.trim().length < 8 || /your_|demo|placeholder/i.test(consumerKey)) {
    missingEnvKeys.push('consumer_key');
  }
  if (!consumerSecret || consumerSecret.trim().length < 8 || /your_|demo|placeholder/i.test(consumerSecret)) {
    missingEnvKeys.push('consumer_secret_key');
  }
  if (!passkey || passkey.length < 10) missingEnvKeys.push('pass_key');

  return {
    mode: 'paybill' as PaymentMode,
    environment,
    explicitEnv,
    transactionType: 'CustomerPayBillOnline' as const,
    consumerKey,
    consumerSecret,
    passkey,
    businessShortCode: paybillNumber,
    partyB: paybillNumber,
    paybillNumber,
    callbackUrl,
    hasValidCallbackUrl,
    missingEnvKeys,
    hasLiveCredentials:
      isValidDarajaCredential(consumerKey, consumerSecret) &&
      Boolean(passkey && passkey.length >= 10 && paybillNumber),
  };
}

export type StoreCredentialMode = 'paybill' | 'till' | 'both';
const STORE_MPESA_CONFIG_DOC_PREFIX = 'store_mpesa_';

interface DecryptedStoreMpesaConfig {
  storeId: string;
  enabled: boolean;
  effectiveEnabled: boolean;
  credentialMode: StoreCredentialMode;
  environment: 'production' | 'sandbox';
  paybill: {
    consumerKey: string;
    consumerSecret: string;
    passkey: string;
    shortCode: string;
  };
  till: {
    consumerKey: string;
    consumerSecret: string;
    passkey: string;
    storeNumber: string;
    tillNumber: string;
  };
  paybillConfigured: boolean;
  tillConfigured: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

function getStoreMpesaCipherKey(): Buffer {
  const envSecret = envStrAny(['session_secret', 'smtp_encryption_secret']);
  if (envSecret && envSecret.length >= 16) {
    return crypto.createHash('sha256').update(`vidziko-store-mpesa-key:${envSecret}`).digest();
  }
  try {
    const db = getSqliteDb();
    const row = db
      .prepare("SELECT data_json FROM api_keys WHERE id = '_sqlite_session_secret' LIMIT 1")
      .get() as { data_json?: string } | undefined;
    if (row?.data_json) {
      const parsed = JSON.parse(row.data_json);
      if (typeof parsed?.secret === 'string' && parsed.secret.length >= 32) {
        return crypto.createHash('sha256').update(`vidziko-store-mpesa-key:${parsed.secret}`).digest();
      }
    }
    const generated = crypto.randomBytes(48).toString('hex');
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO api_keys (id, updated_by, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      '_sqlite_session_secret',
      'system',
      nowIso,
      nowIso,
      JSON.stringify({ keyId: '_sqlite_session_secret', secret: generated, updatedAt: nowIso })
    );
    return crypto.createHash('sha256').update(`vidziko-store-mpesa-key:${generated}`).digest();
  } catch {
    return crypto.createHash('sha256').update(`vidziko-store-mpesa-key:${getSqliteDataKey()}`).digest();
  }
}

function encryptStoreCredentialSecret(plaintext: string): string {
  const clean = String(plaintext || '').trim();
  if (!clean) return '';
  const key = getStoreMpesaCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `vzkenc:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptStoreCredentialSecret(stored?: string | null): string {
  const clean = String(stored || '').trim();
  if (!clean) return '';
  if (!clean.startsWith('vzkenc:')) {
    return clean;
  }
  const parts = clean.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const encrypted = Buffer.from(parts[3], 'base64');
    const key = getStoreMpesaCipherKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8').trim();
  } catch {
    return '';
  }
}

function normalizeStoreShortcode(raw: unknown): string {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[^0-9]/g, '')
    .slice(0, 12);
}

function isValidShortcodeDigits(code: string): boolean {
  return /^\d{4,12}$/.test(String(code || '').trim());
}

function getRawStoreMpesaConfig(storeId: string): DecryptedStoreMpesaConfig {
  const cleanStoreId = String(storeId || '').trim();
  const empty: DecryptedStoreMpesaConfig = {
    storeId: cleanStoreId,
    enabled: false,
    effectiveEnabled: false,
    credentialMode: 'paybill',
    environment: 'production',
    paybill: { consumerKey: '', consumerSecret: '', passkey: '', shortCode: '' },
    till: { consumerKey: '', consumerSecret: '', passkey: '', storeNumber: '', tillNumber: '' },
    paybillConfigured: false,
    tillConfigured: false,
    updatedAt: null,
    updatedBy: null,
  };
  if (!cleanStoreId || cleanStoreId === 'main') return empty;

  try {
    const db = getSqliteDb();
    const docId = `${STORE_MPESA_CONFIG_DOC_PREFIX}${cleanStoreId}`;
    const row = db
      .prepare('SELECT updated_by, updated_at, data_json FROM api_keys WHERE id = ? LIMIT 1')
      .get(docId) as { updated_by?: string; updated_at?: string; data_json?: string } | undefined;
    if (!row?.data_json) return empty;
    const parsed = JSON.parse(row.data_json);
    const credentialMode: StoreCredentialMode =
      parsed.credentialMode === 'till'
        ? 'till'
        : parsed.credentialMode === 'both'
        ? 'both'
        : 'paybill';
    const environment: 'production' | 'sandbox' = parsed.environment === 'sandbox' ? 'sandbox' : 'production';

    const pb = {
      consumerKey: decryptStoreCredentialSecret(parsed.paybill?.consumerKey),
      consumerSecret: decryptStoreCredentialSecret(parsed.paybill?.consumerSecret),
      passkey: decryptStoreCredentialSecret(parsed.paybill?.passkey),
      shortCode: normalizeStoreShortcode(parsed.paybill?.shortCode),
    };
    const tillStoreNum = normalizeStoreShortcode(parsed.till?.storeNumber);
    const tillDisplayNum = normalizeStoreShortcode(parsed.till?.tillNumber) || tillStoreNum;
    const tl = {
      consumerKey: decryptStoreCredentialSecret(parsed.till?.consumerKey),
      consumerSecret: decryptStoreCredentialSecret(parsed.till?.consumerSecret),
      passkey: decryptStoreCredentialSecret(parsed.till?.passkey),
      storeNumber: tillStoreNum,
      tillNumber: tillDisplayNum,
    };

    const paybillConfigured =
      isValidDarajaCredential(pb.consumerKey, pb.consumerSecret) &&
      pb.passkey.length >= 10 &&
      isValidShortcodeDigits(pb.shortCode);
    const tillConfigured =
      isValidDarajaCredential(tl.consumerKey, tl.consumerSecret) &&
      tl.passkey.length >= 10 &&
      isValidShortcodeDigits(tl.storeNumber);

    const rawEnabled = parsed.enabled === true;
    const effectiveEnabled =
      rawEnabled &&
      ((credentialMode === 'paybill' && paybillConfigured) ||
        (credentialMode === 'till' && tillConfigured) ||
        (credentialMode === 'both' && paybillConfigured && tillConfigured));

    return {
      storeId: cleanStoreId,
      enabled: effectiveEnabled,
      effectiveEnabled,
      credentialMode,
      environment,
      paybill: pb,
      till: tl,
      paybillConfigured,
      tillConfigured,
      updatedAt: parsed.updatedAt || row.updated_at || null,
      updatedBy: parsed.updatedBy || row.updated_by || null,
    };
  } catch {
    return empty;
  }
}

function buildSafeStoreCredentialsSummary(storeId: string, storeName?: string) {
  const cfg = getRawStoreMpesaConfig(storeId);
  const usingSystemKeys = !cfg.effectiveEnabled;
  const selfMethod: PaymentMode =
    cfg.effectiveEnabled && cfg.credentialMode === 'paybill' ? 'paybill' : 'till';
  const allowsOtherPurchase = !cfg.effectiveEnabled || cfg.credentialMode !== 'till';
  const otherMethod: PaymentMode | null = allowsOtherPurchase ? 'paybill' : null;

  return {
    storeId: cfg.storeId,
    ...(storeName ? { storeName } : {}),
    enabled: cfg.effectiveEnabled,
    credentialMode: cfg.credentialMode,
    environment: cfg.environment,
    paybill: {
      shortCode: cfg.paybill.shortCode,
      hasConsumerKey: Boolean(cfg.paybill.consumerKey),
      hasConsumerSecret: Boolean(cfg.paybill.consumerSecret),
      hasPasskey: Boolean(cfg.paybill.passkey),
      consumerKeyPreview: cfg.paybill.consumerKey ? maskSecret(cfg.paybill.consumerKey) : '',
      consumerSecretPreview: cfg.paybill.consumerSecret ? maskSecret(cfg.paybill.consumerSecret) : '',
      passkeyPreview: cfg.paybill.passkey ? maskSecret(cfg.paybill.passkey) : '',
    },
    till: {
      storeNumber: cfg.till.storeNumber,
      tillNumber: cfg.till.tillNumber && cfg.till.tillNumber !== cfg.till.storeNumber ? cfg.till.tillNumber : '',
      hasConsumerKey: Boolean(cfg.till.consumerKey),
      hasConsumerSecret: Boolean(cfg.till.consumerSecret),
      hasPasskey: Boolean(cfg.till.passkey),
      consumerKeyPreview: cfg.till.consumerKey ? maskSecret(cfg.till.consumerKey) : '',
      consumerSecretPreview: cfg.till.consumerSecret ? maskSecret(cfg.till.consumerSecret) : '',
      passkeyPreview: cfg.till.passkey ? maskSecret(cfg.till.passkey) : '',
    },
    paybillConfigured: cfg.paybillConfigured,
    tillConfigured: cfg.tillConfigured,
    usingSystemKeys,
    allowsSelfPurchase: true,
    allowsOtherPurchase,
    selfMethod,
    otherMethod,
    updatedAt: cfg.updatedAt,
    updatedBy: cfg.updatedBy,
  };
}

function getPublicStoreMpesaCapabilities(storeId?: string | null, hostHeader?: string) {
  const cleanStoreId = String(storeId || '').trim();
  const sysTill = resolveMpesaCredentials('till', hostHeader);
  const sysPaybill = resolveMpesaCredentials('paybill', hostHeader);
  if (!cleanStoreId || cleanStoreId === 'main') {
    return {
      storeId: null,
      customCredentialsEnabled: false,
      credentialMode: null as StoreCredentialMode | null,
      usingSystemKeys: true,
      allowsSelfPurchase: true,
      allowsOtherPurchase: true,
      selfMethod: 'till' as PaymentMode,
      otherMethod: 'paybill' as PaymentMode | null,
      tillNumber: sysTill.tillNumber || DEFAULT_TILL_NUMBER,
      tillStoreNumber: sysTill.tillStoreNumber || DEFAULT_TILL_NUMBER,
      paybillNumber: sysPaybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    };
  }

  const cfg = getRawStoreMpesaConfig(cleanStoreId);
  if (!cfg.effectiveEnabled) {
    return {
      storeId: cleanStoreId,
      customCredentialsEnabled: false,
      credentialMode: null as StoreCredentialMode | null,
      usingSystemKeys: true,
      allowsSelfPurchase: true,
      allowsOtherPurchase: true,
      selfMethod: 'till' as PaymentMode,
      otherMethod: 'paybill' as PaymentMode | null,
      tillNumber: sysTill.tillNumber || DEFAULT_TILL_NUMBER,
      tillStoreNumber: sysTill.tillStoreNumber || DEFAULT_TILL_NUMBER,
      paybillNumber: sysPaybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    };
  }

  if (cfg.credentialMode === 'paybill') {
    return {
      storeId: cleanStoreId,
      customCredentialsEnabled: true,
      credentialMode: 'paybill' as StoreCredentialMode,
      usingSystemKeys: false,
      allowsSelfPurchase: true,
      allowsOtherPurchase: true,
      selfMethod: 'paybill' as PaymentMode,
      otherMethod: 'paybill' as PaymentMode | null,
      tillNumber: sysTill.tillNumber || DEFAULT_TILL_NUMBER,
      tillStoreNumber: sysTill.tillStoreNumber || DEFAULT_TILL_NUMBER,
      paybillNumber: cfg.paybill.shortCode,
    };
  }

  if (cfg.credentialMode === 'till') {
    return {
      storeId: cleanStoreId,
      customCredentialsEnabled: true,
      credentialMode: 'till' as StoreCredentialMode,
      usingSystemKeys: false,
      allowsSelfPurchase: true,
      allowsOtherPurchase: false,
      selfMethod: 'till' as PaymentMode,
      otherMethod: null,
      tillNumber: cfg.till.tillNumber || cfg.till.storeNumber,
      tillStoreNumber: cfg.till.storeNumber,
      paybillNumber: sysPaybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    };
  }

  return {
    storeId: cleanStoreId,
    customCredentialsEnabled: true,
    credentialMode: 'both' as StoreCredentialMode,
    usingSystemKeys: false,
    allowsSelfPurchase: true,
    allowsOtherPurchase: true,
    selfMethod: 'till' as PaymentMode,
    otherMethod: 'paybill' as PaymentMode | null,
    tillNumber: cfg.till.tillNumber || cfg.till.storeNumber,
    tillStoreNumber: cfg.till.storeNumber,
    paybillNumber: cfg.paybill.shortCode,
  };
}

function resolveMpesaCredentialsForStore(params: {
  storeId?: string | null;
  purchaseType: 'self' | 'other';
  requestedMode?: PaymentMode;
  category?: string | null;
  hostHeader?: string;
}) {
  const cleanStoreId = String(params.storeId || '').trim();
  const isSubscription = String(params.category || '').trim().toLowerCase() === 'subscription';
  const callbackUrl = resolveCallbackUrl(params.hostHeader);
  const hasValidCallbackUrl = isPublicHttpsCallbackUrl(callbackUrl);

  if (!isSubscription && cleanStoreId && cleanStoreId !== 'main') {
    const cfg = getRawStoreMpesaConfig(cleanStoreId);
    if (cfg.effectiveEnabled) {
      if (cfg.credentialMode === 'paybill') {
        const envResolved: 'sandbox' | 'production' = isSandboxShortcode(cfg.paybill.shortCode)
          ? 'sandbox'
          : cfg.environment;
        return {
          blocked: false as const,
          credentialSource: 'store' as const,
          storeId: cleanStoreId,
          credentialMode: 'paybill' as StoreCredentialMode,
          mode: 'paybill' as PaymentMode,
          environment: envResolved,
          explicitEnv: true,
          transactionType: 'CustomerPayBillOnline' as const,
          consumerKey: cfg.paybill.consumerKey,
          consumerSecret: cfg.paybill.consumerSecret,
          passkey: cfg.paybill.passkey,
          businessShortCode: cfg.paybill.shortCode,
          partyB: cfg.paybill.shortCode,
          paybillNumber: cfg.paybill.shortCode,
          callbackUrl,
          hasValidCallbackUrl,
          missingEnvKeys: [] as string[],
          hasLiveCredentials: cfg.paybillConfigured,
        };
      }

      if (cfg.credentialMode === 'till') {
        if (params.purchaseType === 'other') {
          return {
            blocked: true as const,
            code: 'STORE_TILL_SELF_ONLY',
            message:
              'This store uses Till-only M-Pesa credentials and only supports Buy for Self purchases for your own Safaricom number.',
          };
        }
        const envResolved: 'sandbox' | 'production' = isSandboxShortcode(cfg.till.storeNumber)
          ? 'sandbox'
          : cfg.environment;
        const partyB = cfg.till.tillNumber || cfg.till.storeNumber;
        return {
          blocked: false as const,
          credentialSource: 'store' as const,
          storeId: cleanStoreId,
          credentialMode: 'till' as StoreCredentialMode,
          mode: 'till' as PaymentMode,
          environment: envResolved,
          explicitEnv: true,
          transactionType: 'CustomerBuyGoodsOnline' as const,
          consumerKey: cfg.till.consumerKey,
          consumerSecret: cfg.till.consumerSecret,
          passkey: cfg.till.passkey,
          businessShortCode: cfg.till.storeNumber,
          partyB,
          tillNumber: partyB,
          tillStoreNumber: cfg.till.storeNumber,
          callbackUrl,
          hasValidCallbackUrl,
          missingEnvKeys: [] as string[],
          hasLiveCredentials: cfg.tillConfigured,
        };
      }

      if (cfg.credentialMode === 'both') {
        if (params.purchaseType === 'other') {
          const envResolved: 'sandbox' | 'production' = isSandboxShortcode(cfg.paybill.shortCode)
            ? 'sandbox'
            : cfg.environment;
          return {
            blocked: false as const,
            credentialSource: 'store' as const,
            storeId: cleanStoreId,
            credentialMode: 'both' as StoreCredentialMode,
            mode: 'paybill' as PaymentMode,
            environment: envResolved,
            explicitEnv: true,
            transactionType: 'CustomerPayBillOnline' as const,
            consumerKey: cfg.paybill.consumerKey,
            consumerSecret: cfg.paybill.consumerSecret,
            passkey: cfg.paybill.passkey,
            businessShortCode: cfg.paybill.shortCode,
            partyB: cfg.paybill.shortCode,
            paybillNumber: cfg.paybill.shortCode,
            callbackUrl,
            hasValidCallbackUrl,
            missingEnvKeys: [] as string[],
            hasLiveCredentials: cfg.paybillConfigured,
          };
        }
        const envResolved: 'sandbox' | 'production' = isSandboxShortcode(cfg.till.storeNumber)
          ? 'sandbox'
          : cfg.environment;
        const partyB = cfg.till.tillNumber || cfg.till.storeNumber;
        return {
          blocked: false as const,
          credentialSource: 'store' as const,
          storeId: cleanStoreId,
          credentialMode: 'both' as StoreCredentialMode,
          mode: 'till' as PaymentMode,
          environment: envResolved,
          explicitEnv: true,
          transactionType: 'CustomerBuyGoodsOnline' as const,
          consumerKey: cfg.till.consumerKey,
          consumerSecret: cfg.till.consumerSecret,
          passkey: cfg.till.passkey,
          businessShortCode: cfg.till.storeNumber,
          partyB,
          tillNumber: partyB,
          tillStoreNumber: cfg.till.storeNumber,
          callbackUrl,
          hasValidCallbackUrl,
          missingEnvKeys: [] as string[],
          hasLiveCredentials: cfg.tillConfigured,
        };
      }
    }
  }

  const fallbackMode: PaymentMode =
    params.requestedMode || (params.purchaseType === 'other' ? 'paybill' : 'till');
  const sysCreds = resolveMpesaCredentials(fallbackMode, params.hostHeader);
  return {
    ...sysCreds,
    blocked: false as const,
    credentialSource: 'system' as const,
    storeId: cleanStoreId || null,
    credentialMode: null as StoreCredentialMode | null,
  };
}

async function resolveAuthorizedStoreForCredentials(caller: CallerContext, rawStoreId?: string | null) {
  const cleanStoreId = String(rawStoreId || '').trim();
  if (cleanStoreId === 'main') {
    const err = new Error('Custom M-Pesa credentials are only available for store owner storefronts.') as Error & { code: string };
    err.code = 'permission-denied';
    throw err;
  }

  let matchedStore: { id: string; data: Record<string, any> } | null = null;
  if (cleanStoreId) {
    const snap = await dbGetDoc('stores', cleanStoreId, null, { system: true });
    if (!snap.exists || !snap.data) {
      const err = new Error('Store not found.') as Error & { code: string };
      err.code = 'not-found';
      throw err;
    }
    matchedStore = { id: snap.id, data: snap.data };
  } else {
    const byUid = await dbQueryCollection(
      'stores',
      { filters: [{ field: 'ownerUid', op: '==', value: caller.uid }], limitCount: 1 },
      null,
      { system: true }
    );
    if (byUid.length > 0) {
      matchedStore = byUid[0];
    } else if (caller.email) {
      const byEmail = await dbQueryCollection(
        'stores',
        { filters: [{ field: 'ownerEmail', op: '==', value: caller.email.toLowerCase() }], limitCount: 1 },
        null,
        { system: true }
      );
      if (byEmail.length > 0) {
        matchedStore = byEmail[0];
      }
    }
  }

  if (!matchedStore) {
    const err = new Error('Payment API credentials are only available to store owners.') as Error & { code: string };
    err.code = 'permission-denied';
    throw err;
  }

  const ownerUid = String(matchedStore.data.ownerUid || '').trim();
  const ownerEmail = String(matchedStore.data.ownerEmail || '').trim().toLowerCase();
  const callerEmail = String(caller.email || '').trim().toLowerCase();
  const isOwner =
    (ownerUid && ownerUid === caller.uid) || (ownerEmail && callerEmail && ownerEmail === callerEmail);

  if (!isOwner && !caller.isAdmin) {
    const err = new Error('Only the store owner can view or edit this store payment credentials.') as Error & { code: string };
    err.code = 'permission-denied';
    throw err;
  }

  return matchedStore;
}

export function getVercelEnvKeyDescriptors(): VercelEnvKeyDescriptor[] {
  const defs: Array<Omit<VercelEnvKeyDescriptor, 'configured' | 'preview'> & { aliases: string[] }> = [
    {
      key: 'till_consumer_key',
      aliases: ['till_consumer_key'],
      group: 'till',
      required: true,
      isSecret: true,
      description: 'Till Daraja Consumer Key for Buy Now (Pay for Self).',
    },
    {
      key: 'till_consumer_secret_key',
      aliases: ['till_consumer_secret_key', 'till_cosumer_secret_key'],
      group: 'till',
      required: true,
      isSecret: true,
      description: 'Till Daraja Consumer Secret for Buy Now (Pay for Self).',
    },
    {
      key: 'till_pass_key',
      aliases: ['till_pass_key'],
      group: 'till',
      required: true,
      isSecret: true,
      description: 'Till Lipa Na M-Pesa Online Passkey for Buy Now.',
    },
    {
      key: 'till_short_code',
      aliases: ['till_short_code'],
      group: 'till',
      required: true,
      isSecret: false,
      description: `Buy Goods Store/HO Shortcode for BusinessShortCode (PartyB uses Till ${DEFAULT_TILL_NUMBER}).`,
    },
    {
      key: 'till_store_number',
      aliases: ['till_store_number', 'till_store_code', 'till_ho_number', 'store_number', 'head_office_short_code'],
      group: 'till',
      required: false,
      isSecret: false,
      description: `Optional M-Pesa Store / Head Office Shortcode linked to Till ${DEFAULT_TILL_NUMBER}.`,
    },
    {
      key: 'consumer_key',
      aliases: ['consumer_key'],
      group: 'paybill',
      required: true,
      isSecret: true,
      description: 'Paybill Daraja Consumer Key for Gift a Friend.',
    },
    {
      key: 'consumer_secret_key',
      aliases: ['consumer_secret_key', 'cosumer_secret_key'],
      group: 'paybill',
      required: true,
      isSecret: true,
      description: 'Paybill Daraja Consumer Secret for Gift a Friend.',
    },
    {
      key: 'pass_key',
      aliases: ['pass_key'],
      group: 'paybill',
      required: true,
      isSecret: true,
      description: 'Paybill Lipa Na M-Pesa Online Passkey for Gift a Friend.',
    },
    {
      key: 'short_code',
      aliases: ['short_code'],
      group: 'paybill',
      required: true,
      isSecret: false,
      description: `Paybill Number for Gift a Friend (defaults to ${DEFAULT_PAYBILL_NUMBER}).`,
    },
    {
      key: 'mpesa_env',
      aliases: ['mpesa_env', 'mpesa_environment'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Daraja API mode: "sandbox" or "production".',
    },
    {
      key: 'mpesa_callback_url',
      aliases: ['mpesa_callback_url', 'callback_url'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Public HTTPS callback URL, e.g. https://your-domain.com/api/v1/payments/callback.',
    },
    {
      key: 'instalipa_api_key',
      aliases: ['instalipa_api_key', 'instalipa_consumer_key'],
      group: 'instalipa',
      required: false,
      isSecret: true,
      description: 'Instalipa / Instapay API key for automated airtime delivery.',
    },
    {
      key: 'instalipa_secret_key',
      aliases: ['instalipa_secret_key', 'instalipa_api_secret', 'instalipa_token'],
      group: 'instalipa',
      required: false,
      isSecret: true,
      description: 'Instalipa / Instapay secret key / bearer token.',
    },
    {
      key: 'instalipa_account_id',
      aliases: ['instalipa_account_id', 'instalipa_merchant_id'],
      group: 'instalipa',
      required: false,
      isSecret: false,
      description: 'Optional Instalipa merchant or account ID.',
    },
    {
      key: 'instalipa_airtime_url',
      aliases: ['instalipa_airtime_url', 'instalipa_api_url'],
      group: 'instalipa',
      required: false,
      isSecret: false,
      description: `Instalipa airtime purchase endpoint (defaults to ${DEFAULT_INSTALIPA_API_URL}).`,
    },
    {
      key: 'instalipa_env',
      aliases: ['instalipa_env'],
      group: 'instalipa',
      required: false,
      isSecret: false,
      description: 'Instalipa environment: "sandbox" or "production".',
    },
    {
      key: SQLITE_DATA_ENV_KEY,
      aliases: [SQLITE_DATA_ENV_KEY, 'sqlite_db_path'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: `Primary SQLite database storage key (set value to ${DEFAULT_SQLITE_DATA_KEY}).`,
    },
    {
      key: 'firebase_project_id',
      aliases: ['firebase_project_id', 'vite_firebase_project_id'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Firebase Authentication project ID (auth-only verification).',
    },
    {
      key: 'firebase_api_key',
      aliases: ['firebase_api_key', 'vite_firebase_api_key'],
      group: 'shared',
      required: false,
      isSecret: true,
      description: 'Firebase Web API Key (optional override for IdentityToolkit server fallback).',
    },
    {
      key: 'firebase_service_account_json',
      aliases: ['firebase_service_account_json', 'google_application_credentials_json'],
      group: 'shared',
      required: false,
      isSecret: true,
      description: 'Optional Firebase Admin SDK service account JSON/base64 for user sync & auth updates.',
    },
    {
      key: 'session_secret',
      aliases: ['session_secret', 'smtp_encryption_secret'],
      group: 'shared',
      required: false,
      isSecret: true,
      description: 'HMAC signing & AES-256-GCM encryption secret for SQLite sessions, OTPs, and stored credentials.',
    },
    {
      key: 'smtp_pass',
      aliases: ['smtp_pass', 'smtp_password', 'gmail_app_password', 'app_password', 'mail_pass'],
      group: 'shared',
      required: false,
      isSecret: true,
      description: 'Gmail App Password for transactional emails, OTP codes, and PDF receipt delivery.',
    },
    {
      key: 'app_url',
      aliases: ['app_url', 'public_site_url'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Public Vercel/custom domain origin (e.g. https://vidzikodatahub.co.ke).',
    },
    {
      key: 'vite_api_base_url',
      aliases: ['vite_api_base_url'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Optional frontend API origin when hosting SPA separately from backend.',
    },
    {
      key: 'api_origin',
      aliases: ['api_origin', 'backend_api_url'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Upstream Node/SQLite backend URL for Cloudflare Pages proxy.',
    },
    {
      key: 'cors_allowed_origins',
      aliases: ['cors_allowed_origins'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Comma-separated allowed browser origins for cross-origin API calls.',
    },
  ];

  return defs.map(({ aliases, ...def }) => {
    const raw = envStrAny(aliases);
    const effectiveRaw =
      def.key === SQLITE_DATA_ENV_KEY
        ? (raw || DEFAULT_SQLITE_DATA_KEY).toLowerCase()
        : def.key === 'short_code'
        ? raw || DEFAULT_PAYBILL_NUMBER
        : def.key === 'till_short_code'
        ? raw || DEFAULT_TILL_NUMBER
        : raw;
    return {
      ...def,
      configured: Boolean(effectiveRaw),
      preview: effectiveRaw ? (def.isSecret ? maskSecret(effectiveRaw) : effectiveRaw) : '',
    };
  });
}

function getSafePublicConfig(hostHeader?: string, storeId?: string | null) {
  const till = resolveMpesaCredentials('till', hostHeader);
  const paybill = resolveMpesaCredentials('paybill', hostHeader);
  const storeCapabilities = getPublicStoreMpesaCapabilities(storeId, hostHeader);
  return {
    environment: till.environment,
    enabled: true,
    callbackUrl: till.callbackUrl,
    hasValidCallbackUrl: till.hasValidCallbackUrl,
    tillNumber: storeCapabilities.tillNumber || till.tillNumber || DEFAULT_TILL_NUMBER,
    tillStoreNumber: storeCapabilities.tillStoreNumber || till.tillStoreNumber || DEFAULT_TILL_NUMBER,
    tillConfigured: storeCapabilities.customCredentialsEnabled ? storeCapabilities.allowsSelfPurchase && storeCapabilities.selfMethod === 'till' : till.hasLiveCredentials,
    paybillNumber: storeCapabilities.paybillNumber || paybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    paybillConfigured: storeCapabilities.customCredentialsEnabled ? storeCapabilities.allowsOtherPurchase || storeCapabilities.selfMethod === 'paybill' : paybill.hasLiveCredentials,
    shortcode: storeCapabilities.paybillNumber || paybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    storeCapabilities,
    lastTestedAt: LAST_MPESA_TEST.lastTestedAt,
    lastTestStatus: LAST_MPESA_TEST.lastTestStatus,
    lastTestMessage: LAST_MPESA_TEST.lastTestMessage,
    vercelEnvKeys: getVercelEnvKeyDescriptors(),
  };
}

function extractFirebaseBearerToken(req: IncomingMessage): string | null {
  const rawAuth = req.headers['authorization'];
  if (typeof rawAuth === 'string') {
    const trimmed = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : rawAuth.trim();
    if (trimmed && trimmed.split('.').length === 3) {
      return trimmed;
    }
  }
  return extractSessionTokenHeader(req);
}

function extractSessionTokenHeader(req: IncomingMessage): string | null {
  const raw = req.headers['x-session-token'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('vzk1.') && trimmed.split('.').length === 3) {
    return trimmed;
  }
  return null;
}

async function resolveWorkingAuthToken(req: IncomingMessage): Promise<string | null> {
  const primary = extractFirebaseBearerToken(req);
  const fallback = extractSessionTokenHeader(req);
  if (!primary) return fallback;
  if (primary.startsWith('vzk1.') || !fallback || fallback === primary) {
    return primary;
  }
  try {
    await verifyFirebaseIdToken(primary);
    return primary;
  } catch {
    return fallback;
  }
}

async function verifySuperAdminRequest(firebaseToken: string | null) {
  if (!firebaseToken) {
    return {
      ok: false as const,
      status: 401,
      message: 'Super Admin authentication token is required.',
    };
  }
  try {
    const verified = await verifyFirebaseIdToken(firebaseToken);
    if (!isSuperAdminTokenUser(verified)) {
      return {
        ok: false as const,
        status: 403,
        message: 'Forbidden: Only the Super Admin can access this resource.',
      };
    }
    return { ok: true as const, user: verified };
  } catch (err: any) {
    return {
      ok: false as const,
      status: 401,
      message: err?.message || 'Invalid or expired authentication session.',
    };
  }
}

async function requireCaller(firebaseToken: string | null): Promise<CallerContext> {
  if (!firebaseToken) {
    const err = new Error('Authentication required. Please sign in.') as Error & { code: string };
    err.code = 'unauthenticated';
    throw err;
  }
  const caller = await resolveCallerContext(firebaseToken);
  if (!caller.signedIn || !caller.uid) {
    const err = new Error('Invalid or expired session.') as Error & { code: string };
    err.code = 'unauthenticated';
    throw err;
  }
  return caller;
}

function getEnvInstalipaConfig(): InstalipaRuntimeConfig {
  const apiKey = envStrAny(['instalipa_api_key', 'instalipa_consumer_key']);
  const secretKey = envStrAny([
    'instalipa_secret_key',
    'instalipa_api_secret',
    'instalipa_token',
  ]);
  const accountId = envStrAny([
    'instalipa_account_id',
    'instalipa_merchant_id',
  ]);
  const apiUrl =
    envStrAny(['instalipa_airtime_url', 'instalipa_api_url']) ||
    DEFAULT_INSTALIPA_API_URL;
  const envRaw = envStrAny(['instalipa_env']).toLowerCase();
  const environment: 'sandbox' | 'production' = envRaw === 'sandbox' ? 'sandbox' : 'production';
  const enabledRaw = envStrAny(['instalipa_enabled']).toLowerCase();
  const enabled = enabledRaw === 'false' ? false : true;
  return {
    keyId: INSTALIPA_CONFIG_DOC_ID,
    name: 'Instalipa Airtime Gateway',
    enabled,
    environment,
    apiUrl,
    apiKey,
    secretKey,
    accountId,
    updatedBy: 'env',
    updatedAt: null,
  };
}

function saveInstalipaRuntimeCache(cfg: InstalipaRuntimeConfig): void {
  INSTALIPA_RUNTIME_CONFIG = cfg;
  try {
    fs.writeFileSync(INSTALIPA_RUNTIME_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  } catch {
    // Ignore on read-only serverless filesystems
  }
}

function loadInstalipaDiskCache(): InstalipaRuntimeConfig | null {
  try {
    if (!fs.existsSync(INSTALIPA_RUNTIME_FILE)) return null;
    const raw = fs.readFileSync(INSTALIPA_RUNTIME_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.keyId === INSTALIPA_CONFIG_DOC_ID) {
      return parsed as InstalipaRuntimeConfig;
    }
  } catch {
    // Ignore
  }
  return null;
}

async function resolveInstalipaConfig(_firebaseToken?: string | null): Promise<InstalipaRuntimeConfig> {
  try {
    const snap = await dbGetDoc('api_keys', INSTALIPA_CONFIG_DOC_ID, null, { system: true }).catch(() => null);
    if (snap?.exists && snap.data) {
      const d = snap.data;
      const loaded: InstalipaRuntimeConfig = {
        keyId: INSTALIPA_CONFIG_DOC_ID,
        name: String(d.name || 'Instalipa Airtime Gateway'),
        enabled: d.enabled !== false,
        environment: d.environment === 'sandbox' ? 'sandbox' : 'production',
        apiUrl: String(d.apiUrl || DEFAULT_INSTALIPA_API_URL),
        apiKey: String(d.apiKey || ''),
        secretKey: String(d.secretKey || ''),
        accountId: String(d.accountId || ''),
        updatedBy: d.updatedBy || null,
        updatedAt: d.updatedAt || null,
      };
      if (loaded.apiKey || loaded.secretKey) {
        INSTALIPA_RUNTIME_CONFIG = loaded;
        return loaded;
      }
    }
  } catch {
    // Fall through
  }

  if (INSTALIPA_RUNTIME_CONFIG && (INSTALIPA_RUNTIME_CONFIG.apiKey || INSTALIPA_RUNTIME_CONFIG.secretKey)) {
    return INSTALIPA_RUNTIME_CONFIG;
  }

  const disk = loadInstalipaDiskCache();
  if (disk && (disk.apiKey || disk.secretKey)) {
    INSTALIPA_RUNTIME_CONFIG = disk;
    return disk;
  }

  return getEnvInstalipaConfig();
}

function buildMaskedInstalipaSummary(cfg: InstalipaRuntimeConfig) {
  return {
    configured: Boolean(cfg.apiKey && (cfg.secretKey || cfg.apiUrl)),
    enabled: Boolean(cfg.enabled),
    environment: cfg.environment || 'production',
    apiUrl: cfg.apiUrl || DEFAULT_INSTALIPA_API_URL,
    accountId: cfg.accountId || '',
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyPreview: cfg.apiKey ? maskSecret(cfg.apiKey) : '',
    hasSecretKey: Boolean(cfg.secretKey),
    secretKeyPreview: cfg.secretKey ? maskSecret(cfg.secretKey) : '',
    updatedBy: cfg.updatedBy || null,
    updatedAt: cfg.updatedAt || null,
  };
}

function normalizeAirtimeNetwork(raw?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean.includes('airtel')) return 'Airtel';
  if (clean.includes('telkom')) return 'Telkom';
  if (clean.includes('equitel')) return 'Equitel';
  if (clean.includes('jtl') || clean.includes('faiba')) return 'JTL';
  return 'Safaricom';
}

function resolveAllowedCorsOrigin(req?: IncomingMessage): string | null {
  if (!req) return null;
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!originHeader) return null;

  try {
    const parsedOrigin = new URL(originHeader);
    const forwardedHost =
      typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : '';
    const reqHost = (forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host : '')).trim();
    if (reqHost && parsedOrigin.host.toLowerCase() === reqHost.toLowerCase()) {
      return originHeader;
    }

    const extraOrigins = envStr('cors_allowed_origins')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (extraOrigins.includes('*')) {
      return originHeader;
    }

    const candidateOrigins = [
      ...extraOrigins,
      envStr('app_url'),
      envStr('frontend_url'),
      envStr('cf_pages_url'),
      envStr('render_external_url'),
      resolveHostingPlatformOrigin(),
    ].filter(Boolean);

    for (const candidate of candidateOrigins) {
      try {
        const normalized = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
        const parsedCandidate = new URL(normalized);
        if (parsedOrigin.host.toLowerCase() === parsedCandidate.host.toLowerCase()) {
          return originHeader;
        }
      } catch {
        // Ignore malformed host candidate
      }
    }

    if (
      process.env.NODE_ENV !== 'production' &&
      /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(parsedOrigin.host)
    ) {
      return originHeader;
    }
  } catch {
    return null;
  }
  return null;
}

function sendJson(res: ServerResponse, statusCode: number, data: any, req?: IncomingMessage) {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    const allowedOrigin = resolveAllowedCorsOrigin(req);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Session-Token, X-API-Key',
      'Cache-Control': 'no-store',
      ...buildSecurityHeaders({ isApi: true, req }),
    };
    if (allowedOrigin) {
      headers['Access-Control-Allow-Origin'] = allowedOrigin;
      headers['Vary'] = 'Origin';
    }
    res.writeHead(statusCode, headers);
  }
  res.end(JSON.stringify(data, null, 2));
}

function parseBody(req: IncomingMessage): Promise<any> {
  const preParsed = (req as any).body ?? (req as any).rawBody;
  if (preParsed !== undefined && preParsed !== null) {
    if (Buffer.isBuffer(preParsed)) {
      const str = preParsed.toString('utf8').trim();
      try {
        return Promise.resolve(str ? JSON.parse(str) : {});
      } catch {
        return Promise.resolve({});
      }
    }
    if (typeof preParsed === 'object') {
      return Promise.resolve(preParsed);
    }
    if (typeof preParsed === 'string') {
      try {
        return Promise.resolve(preParsed.trim() ? JSON.parse(preParsed) : {});
      } catch {
        return Promise.resolve({});
      }
    }
  }

  // Avoid hanging indefinitely on Vercel/serverless if the request stream already ended
  if (req.readableEnded || (req as any).complete) {
    return Promise.resolve({});
  }

  return new Promise((resolve) => {
    let settled = false;
    let body = '';
    const finish = (raw: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    };
    const timeoutId = setTimeout(() => {
      finish(body);
    }, 5000);
    req.on('data', (chunk) => {
      body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    });
    req.on('error', () => {
      finish('');
    });
    req.on('aborted', () => {
      finish(body);
    });
    req.on('end', () => {
      finish(body);
    });
  });
}

function mapDbErrorStatus(err: any): number {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || '').toLowerCase();
  if (
    code === 'unauthenticated' ||
    msg.includes('expired') ||
    msg.includes('invalid authentication') ||
    msg.includes('unable to verify') ||
    msg.includes('authentication required')
  ) {
    return 401;
  }
  if (
    code === 'permission-denied' ||
    msg.includes('permission') ||
    msg.includes('permission_denied') ||
    msg.includes('not permitted') ||
    msg.includes('forbidden') ||
    msg.includes('not authorized')
  ) {
    return 403;
  }
  if (code === 'not-found' || msg.includes('not found')) {
    return 404;
  }
  return 400;
}

async function safeUpdateOrderInDb(
  orderId: string,
  payload: Record<string, any>
) {
  await dbUpdateDoc('orders', orderId, payload, null, { system: true });
}

function findOrderIdByCheckoutRequestId(checkoutRequestId: string): string | null {
  const clean = String(checkoutRequestId || '').trim();
  if (!clean) return null;
  try {
    const db = getSqliteDb();
    const orderRow = db
      .prepare('SELECT id FROM orders WHERE checkout_request_id = ? LIMIT 1')
      .get(clean) as { id?: string } | undefined;
    if (orderRow?.id) return String(orderRow.id);

    const paymentRow = db
      .prepare('SELECT order_id FROM payments WHERE checkout_request_id = ? AND order_id IS NOT NULL ORDER BY created_at DESC LIMIT 1')
      .get(clean) as { order_id?: string } | undefined;
    if (paymentRow?.order_id) return String(paymentRow.order_id);
  } catch {
    // Ignore DB lookup fallback failure
  }
  return null;
}

export function formatMpesaPhone(phone: string): string {
  let p = String(phone || '').replace(/\s+/g, '').replace(/-/g, '').replace(/\+/g, '');
  if (p.startsWith('0')) {
    p = '254' + p.slice(1);
  } else if (!p.startsWith('254') && p.length > 0) {
    p = '254' + p;
  }
  return p;
}

export function isSafaricomMsisdn(phone: string): boolean {
  const msisdn = formatMpesaPhone(phone);
  return /^254(?:7(?:0\d|1\d|2\d|4[0-3568]|5[7-9]|6[89]|9\d)|11\d)\d{6}$/.test(msisdn);
}

export function formatAccountReferencePhone(phone: string, fallback = 'VIDZIKO'): string {
  const digits = String(phone || '').replace(/[^0-9A-Za-z]/g, '');
  if (!digits) return fallback.slice(0, 12);
  if (digits.startsWith('254') && digits.length === 12) return digits;
  if (digits.startsWith('0') && digits.length === 10) return digits;
  return digits.slice(0, 12);
}

export function maskPhoneNumber(raw?: string | number | null): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  if (trimmed.includes('**')) return trimmed;

  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length < 5) return trimmed;

  const cleaned = hasPlus ? `+${digits}` : digits;

  let prefixLen = 2;
  if (cleaned.startsWith('+254') && cleaned.length >= 9) {
    prefixLen = 6;
  } else if (cleaned.startsWith('254') && cleaned.length >= 8) {
    prefixLen = 5;
  } else if (cleaned.startsWith('+') && cleaned.length >= 7) {
    prefixLen = Math.min(4, cleaned.length - 3);
  } else {
    prefixLen = 2;
  }

  const suffixLen = 2;
  const starCount = Math.max(3, cleaned.length - prefixLen - suffixLen);
  return `${cleaned.slice(0, prefixLen)}${'*'.repeat(starCount)}${cleaned.slice(-suffixLen)}`;
}

export function maskPhoneNumbersInText(text: string): string {
  if (!text) return '';
  const phoneRegex =
    /(?<![A-Za-z0-9_.])(?:\+?254[\s-]?\d{2,3}[\s-]?\d{3}[\s-]?\d{3,4}|\+?254\d{6,11}|0[17]\d{7,9})(?![A-Za-z0-9_])/g;
  return text.replace(phoneRegex, (match) => maskPhoneNumber(match));
}

function getDarajaDomain(env: 'sandbox' | 'production'): string {
  return env === 'production' ? 'api.safaricom.co.ke' : 'sandbox.safaricom.co.ke';
}

function isValidDarajaCredential(key?: string, secret?: string): boolean {
  if (!key || !secret) return false;
  const k = key.trim();
  const s = secret.trim();
  if (k.length < 8 || s.length < 8) return false;
  const lowerK = k.toLowerCase();
  const lowerS = s.toLowerCase();
  if (
    lowerK.includes('your_') ||
    lowerS.includes('your_') ||
    lowerK.includes('demo') ||
    lowerS.includes('demo') ||
    lowerK.includes('placeholder')
  ) {
    return false;
  }
  return true;
}

async function getDarajaAccessToken(env: 'sandbox' | 'production', key: string, secret: string): Promise<string> {
  const domain = getDarajaDomain(env);
  const cleanKey = key.trim();
  const cleanSecret = secret.trim();
  if (!cleanKey || !cleanSecret) {
    throw new Error('Consumer Key and Consumer Secret are required to obtain an M-Pesa access token.');
  }
  const authString = Buffer.from(`${cleanKey}:${cleanSecret}`).toString('base64');
  const res = await fetch(`https://${domain}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: {
      Authorization: `Basic ${authString}`,
      Accept: 'application/json',
      'Cache-Control': 'no-cache',
    },
  });
  if (!res.ok) {
    let cleanMessage = `HTTP ${res.status}`;
    try {
      const errorJson = await res.json();
      cleanMessage = errorJson.errorMessage || errorJson.error_description || errorJson.error || JSON.stringify(errorJson);
    } catch {
      try {
        const errorText = await res.text();
        if (errorText) cleanMessage = errorText;
      } catch {}
    }
    throw new Error(`Safaricom OAuth error: ${cleanMessage}`);
  }
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(data.errorMessage || 'Invalid Daraja OAuth token response from Safaricom');
  }
  return data.access_token;
}

async function getDarajaAccessTokenWithAutoEnv(creds: {
  environment: 'sandbox' | 'production';
  explicitEnv?: boolean;
  consumerKey: string;
  consumerSecret: string;
}): Promise<{ accessToken: string; environment: 'sandbox' | 'production' }> {
  try {
    const accessToken = await getDarajaAccessToken(
      creds.environment,
      creds.consumerKey,
      creds.consumerSecret
    );
    return { accessToken, environment: creds.environment };
  } catch (primaryErr: any) {
    if (creds.explicitEnv) {
      throw primaryErr;
    }
    const alternateEnv: 'sandbox' | 'production' =
      creds.environment === 'production' ? 'sandbox' : 'production';
    try {
      const accessToken = await getDarajaAccessToken(
        alternateEnv,
        creds.consumerKey,
        creds.consumerSecret
      );
      return { accessToken, environment: alternateEnv };
    } catch {
      throw primaryErr;
    }
  }
}

function sanitizeMpesaOrderId(raw?: string | null): string {
  const clean = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);
  return clean.length >= 4 ? clean : '';
}

async function performInstalipaAirtimeDispatch(params: {
  orderId: string;
  checkoutRequestId?: string | null;
  recipientPhone: string;
  payerPhone?: string | null;
  amount: number;
  paidAmount?: number | null;
  network: string;
  mpesaRef: string;
  firebaseToken?: string | null;
  forceRetry?: boolean;
}) {
  const existingOrder = await dbGetDoc('orders', params.orderId, null, { system: true }).catch(() => null);
  if (
    !params.forceRetry &&
    existingOrder?.exists &&
    existingOrder.data?.airtimeStatus === 'dispatched'
  ) {
    return {
      airtimeStatus: 'dispatched' as const,
      airtimeProvider: 'instalipa',
      airtimeDispatchRef: existingOrder.data.airtimeDispatchRef || params.mpesaRef,
      airtimeDispatchMessage:
        existingOrder.data.airtimeDispatchMessage || 'Instalipa airtime already dispatched.',
      airtimeDispatchedAmount: Number(existingOrder.data.airtimeDispatchedAmount || params.amount),
    };
  }

  const exactAmount = Math.max(1, Math.round(Number(params.paidAmount || params.amount || 0)));
  const recipientMsisdn = formatMpesaPhone(params.recipientPhone);
  const payerMsisdn = params.payerPhone ? formatMpesaPhone(params.payerPhone) : recipientMsisdn;
  const normalizedNetwork = normalizeAirtimeNetwork(params.network);
  const cfg = await resolveInstalipaConfig(params.firebaseToken);

  const persistStatus = async (outcome: {
    airtimeStatus: 'pending' | 'dispatched' | 'failed' | 'awaiting_credentials';
    airtimeDispatchRef?: string | null;
    airtimeDispatchMessage: string;
    airtimeDispatchedAmount: number;
  }) => {
    const cleanMsg = String(outcome.airtimeDispatchMessage || '').slice(0, 256);
    const cleanRef = outcome.airtimeDispatchRef ? String(outcome.airtimeDispatchRef).slice(0, 128) : null;

    await safeUpdateOrderInDb(params.orderId, {
      airtimeStatus: outcome.airtimeStatus,
      airtimeProvider: 'instalipa',
      airtimeDispatchRef: cleanRef,
      airtimeDispatchMessage: cleanMsg,
      airtimeDispatchedAmount: outcome.airtimeDispatchedAmount,
      fulfilmentStatus: outcome.airtimeStatus === 'dispatched' ? 'FULFILLED' : 'PROCESSING',
      updatedAt: { __serverTimestamp: true },
    }).catch(() => {});

    if (params.checkoutRequestId) {
      await dbSetDoc(
        'payment_callbacks',
        params.checkoutRequestId,
        {
          checkoutRequestId: params.checkoutRequestId,
          airtimeStatus: outcome.airtimeStatus,
          airtimeDispatchRef: cleanRef,
          airtimeDispatchMessage: cleanMsg,
          airtimeDispatchedAmount: outcome.airtimeDispatchedAmount,
          updatedAt: { __serverTimestamp: true },
        },
        true,
        null,
        { system: true }
      ).catch(() => {});
    }

    const mem = PAYMENT_SESSIONS.get(params.orderId);
    if (mem) {
      mem.airtimeStatus = outcome.airtimeStatus;
      mem.airtimeProvider = 'instalipa';
      mem.airtimeDispatchRef = cleanRef;
      mem.airtimeDispatchMessage = cleanMsg;
      mem.airtimeDispatchedAmount = outcome.airtimeDispatchedAmount;
      mem.updatedAt = new Date().toISOString();
      PAYMENT_SESSIONS.set(params.orderId, mem);
    }

    return {
      airtimeProvider: 'instalipa',
      airtimeStatus: outcome.airtimeStatus,
      airtimeDispatchRef: cleanRef,
      airtimeDispatchMessage: cleanMsg,
      airtimeDispatchedAmount: outcome.airtimeDispatchedAmount,
    };
  };

  if (!cfg.enabled || !cfg.apiKey) {
    const msg =
      cfg.enabled === false
        ? `M-Pesa ${params.mpesaRef} confirmed. Instalipa dispatch paused in Super Admin settings.`
        : `M-Pesa ${params.mpesaRef} confirmed (KSh ${exactAmount} to ${maskPhoneNumber(recipientMsisdn)}). Configure Super Admin Instalipa API keys to auto-dispatch airtime.`;
    return persistStatus({
      airtimeStatus: 'awaiting_credentials',
      airtimeDispatchRef: null,
      airtimeDispatchMessage: msg,
      airtimeDispatchedAmount: exactAmount,
    });
  }

  const instructionsText = `INSTAPAY AIRTIME DISBURSEMENT INSTRUCTION: Issue exactly KSh ${exactAmount} ${normalizedNetwork} airtime to recipient ${recipientMsisdn} matching confirmed M-Pesa transaction ${params.mpesaRef} (Paybill Account: Airtime).`;

  const dispatchPayload = {
    provider: 'instalipa',
    action: 'send_airtime',
    environment: cfg.environment,
    account_id: cfg.accountId || undefined,
    phone_number: recipientMsisdn,
    recipient: recipientMsisdn,
    msisdn: recipientMsisdn,
    amount: exactAmount,
    currency: 'KES',
    network: normalizedNetwork,
    carrier: normalizedNetwork,
    reference: params.mpesaRef,
    mpesa_receipt: params.mpesaRef,
    paid_amount: exactAmount,
    instruction: instructionsText,
    disbursement_instructions: {
      type: 'INSTANT_AIRTIME',
      recipient_phone: recipientMsisdn,
      payer_phone: payerMsisdn,
      amount_kes: exactAmount,
      equal_to_paid_amount: true,
      network: normalizedNetwork,
      mpesa_transaction_code: params.mpesaRef,
      payment_account_number: 'Airtime',
    },
  };

  const rawBody = JSON.stringify(dispatchPayload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-API-Key': cfg.apiKey.trim(),
    'Api-Key': cfg.apiKey.trim(),
  };
  if (cfg.secretKey) {
    const cleanSecret = cfg.secretKey.trim();
    headers['Authorization'] = `Bearer ${cleanSecret}`;
    headers['X-Secret-Key'] = cleanSecret;
    headers['X-Instalipa-Signature'] = crypto.createHmac('sha256', cleanSecret).update(rawBody).digest('hex');
  }

  const targetUrl = (cfg.apiUrl || DEFAULT_INSTALIPA_API_URL).trim();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;

    const explicitFalse = data?.success === false || String(data?.status || '').toLowerCase() === 'failed';
    if (res.ok && !explicitFalse) {
      const dispatchRef =
        String(
          data?.transactionId ||
            data?.reference ||
            data?.requestId ||
            data?.data?.transactionId ||
            data?.data?.reference ||
            params.mpesaRef
        ).trim() || params.mpesaRef;
      const msg =
        String(
          data?.message ||
            `Instalipa/Instapay instructed: KSh ${exactAmount} ${normalizedNetwork} airtime sent to ${maskPhoneNumber(recipientMsisdn)}.`
        ).trim();
      return persistStatus({
        airtimeStatus: 'dispatched',
        airtimeDispatchRef: dispatchRef,
        airtimeDispatchMessage: msg,
        airtimeDispatchedAmount: exactAmount,
      });
    }

    const errMsg =
      data?.message ||
      data?.error ||
      data?.errorMessage ||
      `Instalipa gateway declined airtime instruction (HTTP ${res.status}).`;
    return persistStatus({
      airtimeStatus: 'failed',
      airtimeDispatchRef: null,
      airtimeDispatchMessage: String(errMsg),
      airtimeDispatchedAmount: exactAmount,
    });
  } catch (err: any) {
    clearTimeout(timeout);
    const errMsg =
      err?.name === 'AbortError'
        ? 'Instalipa airtime request timed out after 12s.'
        : err?.message || 'Unable to reach Instalipa API.';
    return persistStatus({
      airtimeStatus: 'failed',
      airtimeDispatchRef: null,
      airtimeDispatchMessage: errMsg,
      airtimeDispatchedAmount: exactAmount,
    });
  }
}

async function dispatchInstalipaAirtimeForOrder(params: {
  orderId: string;
  checkoutRequestId?: string | null;
  recipientPhone: string;
  payerPhone?: string | null;
  amount: number;
  paidAmount?: number | null;
  network: string;
  mpesaRef: string;
  firebaseToken?: string | null;
  forceRetry?: boolean;
}) {
  const lockKey = params.orderId;
  const inflight = AIRTIME_DISPATCH_LOCKS.get(lockKey);
  if (inflight) {
    return inflight;
  }
  const job = performInstalipaAirtimeDispatch(params).finally(() => {
    AIRTIME_DISPATCH_LOCKS.delete(lockKey);
  });
  AIRTIME_DISPATCH_LOCKS.set(lockKey, job);
  return job;
}

export function resolveStoreCommissionTier(
  db: ReturnType<typeof getSqliteDb>,
  storeId: string | null | undefined,
  storeData?: Record<string, any> | null
): {
  subscriptionPlan: string;
  subscriptionPlanName: string;
  subscriptionFee: number;
  isPaidSubscription: boolean;
  subscriptionTier: 'free' | 'paid';
  commissionSharePercent: 50 | 100;
} {
  let effectiveStore = storeData || null;
  if (!effectiveStore && storeId) {
    const row = db.prepare('SELECT data_json FROM stores WHERE id = ? LIMIT 1').get(String(storeId)) as
      | { data_json?: string }
      | undefined;
    if (row?.data_json) {
      try {
        effectiveStore = JSON.parse(row.data_json);
      } catch {
        effectiveStore = null;
      }
    }
  }

  const sub = effectiveStore?.subscription || {};
  let planId = String(sub.plan || sub.planId || '').trim();
  let planName = String(sub.planName || '').trim();

  // Check active or latest store_subscriptions ledger row as authoritative registration/renewal record
  let ledgerRow: { plan_id?: string; plan_name?: string; amount?: number } | undefined;
  if (storeId) {
    ledgerRow = db
      .prepare("SELECT plan_id, plan_name, amount FROM store_subscriptions WHERE store_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get(String(storeId)) as any;
    if (!ledgerRow) {
      ledgerRow = db
        .prepare('SELECT plan_id, plan_name, amount FROM store_subscriptions WHERE store_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(String(storeId)) as any;
    }
  }

  if (!planId && ledgerRow?.plan_id) planId = String(ledgerRow.plan_id);
  if (!planName && ledgerRow?.plan_name) planName = String(ledgerRow.plan_name);

  let rawFee: unknown =
    sub.monthlyFee ??
    sub.amount ??
    sub.price ??
    (ledgerRow && ledgerRow.amount !== undefined && ledgerRow.amount !== null ? ledgerRow.amount : undefined);

  if (rawFee === undefined || rawFee === null || Number.isNaN(Number(rawFee))) {
    if (planId) {
      const planRow = db
        .prepare('SELECT price, name FROM subscription_plans WHERE id = ? LIMIT 1')
        .get(planId) as { price?: number; name?: string } | undefined;
      if (planRow && planRow.price !== undefined && planRow.price !== null) {
        rawFee = Number(planRow.price);
        if (!planName && planRow.name) planName = String(planRow.name);
      }
    }
  }

  const subscriptionFee = Math.max(0, Number(rawFee ?? 0) || 0);
  const isPaidSubscription = subscriptionFee > 0;
  const resolvedPlan = planId || (isPaidSubscription ? 'starter' : 'free');
  const resolvedPlanName = planName || (isPaidSubscription ? 'Paid Store Plan' : 'Free Store Plan');

  return {
    subscriptionPlan: resolvedPlan,
    subscriptionPlanName: resolvedPlanName,
    subscriptionFee,
    isPaidSubscription,
    subscriptionTier: isPaidSubscription ? 'paid' : 'free',
    commissionSharePercent: isPaidSubscription ? 100 : 50,
  };
}

export function creditStoreSaleCommissionOnce(orderData: Record<string, any>, orderId: string): {
  credited: boolean;
  amount: number;
  baseCommission: number;
  sharePercent: 50 | 100;
  tier: 'free' | 'paid';
} | null {
  const status = String(orderData?.status || '').toLowerCase();
  const category = String(orderData?.category || '').toLowerCase();
  const storeId = orderData?.storeId ? String(orderData.storeId).trim() : '';

  if (status !== 'completed' || category === 'subscription' || !storeId || storeId === 'main') {
    return null;
  }

  return withDbTransaction(() => {
    const db = getSqliteDb();
    const orderRow = db
      .prepare('SELECT data_json, bundle_name, offer_id, store_id, quantity FROM orders WHERE id = ? LIMIT 1')
      .get(orderId) as
      | { data_json?: string; bundle_name?: string; offer_id?: string; store_id?: string; quantity?: number }
      | undefined;
    if (!orderRow?.data_json) return null;

    let currentOrder: Record<string, any> = {};
    try {
      currentOrder = JSON.parse(orderRow.data_json);
    } catch {
      currentOrder = { ...orderData };
    }

    if (currentOrder.commissionCredited === true) {
      return null;
    }

    const txId = `WCR-ORD-${crypto.createHash('sha1').update(String(orderId)).digest('hex').slice(0, 12).toUpperCase()}`;
    const existingTx = db.prepare('SELECT id FROM wallet_transactions WHERE id = ? LIMIT 1').get(txId) as { id?: string } | undefined;
    if (existingTx?.id) {
      return null;
    }

    const effectiveStoreId = String(currentOrder.storeId || orderRow.store_id || storeId);
    const storeRow = db
      .prepare('SELECT id, data_json, owner_uid FROM stores WHERE id = ? LIMIT 1')
      .get(effectiveStoreId) as { id?: string; data_json?: string; owner_uid?: string } | undefined;
    if (!storeRow?.data_json) return null;

    let storeData: Record<string, any> = {};
    try {
      storeData = JSON.parse(storeRow.data_json);
    } catch {
      return null;
    }

    const ownerUid = String(storeData.ownerUid || storeRow.owner_uid || '').trim();
    if (!ownerUid) return null;

    const tier = resolveStoreCommissionTier(db, effectiveStoreId, storeData);

    const offerId = String(currentOrder.bundleId || orderRow.offer_id || '').trim();
    const bundleName = String(currentOrder.bundleName || orderRow.bundle_name || '').trim();
    let offerRow: { id?: string; commission?: number; data_json?: string } | undefined;
    if (offerId) {
      offerRow = db.prepare('SELECT id, commission, data_json FROM offers WHERE id = ? LIMIT 1').get(offerId) as any;
    }
    if (!offerRow && bundleName) {
      offerRow = db
        .prepare('SELECT id, commission, data_json FROM offers WHERE store_id = ? AND LOWER(name) = LOWER(?) LIMIT 1')
        .get(effectiveStoreId, bundleName) as any;
    }

    let offerCommission = Number(offerRow?.commission ?? 0);
    if ((!Number.isFinite(offerCommission) || offerCommission === 0) && offerRow?.data_json) {
      try {
        const oData = JSON.parse(offerRow.data_json);
        offerCommission = Number(oData?.commission ?? 0);
      } catch {}
    }

    const qty = Math.max(1, Math.round(Number(currentOrder.quantity || orderRow.quantity || 1) || 1));
    const unitCommission = Math.max(0, Math.round((Number(offerCommission) || 0) * 100) / 100);
    const totalBaseCommission = Math.round(unitCommission * qty * 100) / 100;
    const earnedCommission = Math.round(totalBaseCommission * (tier.commissionSharePercent / 100) * 100) / 100;

    const nowIso = new Date().toISOString();
    const nowTs = isoToTimestampObj(nowIso);

    if (earnedCommission > 0) {
      const existingWalletRow = db
        .prepare('SELECT data_json, created_at FROM store_wallets WHERE uid = ?')
        .get(ownerUid) as { data_json?: string; created_at?: string } | undefined;
      const prevWallet = existingWalletRow?.data_json ? JSON.parse(existingWalletRow.data_json) : {};
      const pendingRows = db
        .prepare("SELECT amount FROM wallet_transactions WHERE uid = ? AND type = 'withdrawal_request' AND status = 'pending'")
        .all(ownerUid) as Array<{ amount: number }>;
      const pendingWithdrawal = pendingRows.reduce((s, r) => s + Number(r.amount || 0), 0);

      const nextBalance = Math.round((Number(prevWallet.balance || 0) + earnedCommission) * 100) / 100;
      const nextTotalCredited = Math.round((Number(prevWallet.totalCredited || 0) + earnedCommission) * 100) / 100;
      const nextAvailable = Math.max(0, Math.round((nextBalance - pendingWithdrawal) * 100) / 100);

      const note =
        tier.subscriptionTier === 'paid'
          ? `100% full commission for ${bundleName || 'product'} (${orderId}) — ${tier.subscriptionPlanName}`
          : `50% commission (Free 0 KSh plan) for ${bundleName || 'product'} (${orderId}) — base KSh ${totalBaseCommission}`;

      const txDoc = {
        id: txId,
        uid: ownerUid,
        storeId: effectiveStoreId,
        storeName: storeData.name || currentOrder.storeName || prevWallet.storeName || null,
        ownerEmail: storeData.ownerEmail || prevWallet.ownerEmail || null,
        type: 'commission_credit',
        amount: earnedCommission,
        status: 'completed',
        orderId,
        offerId: offerRow?.id || offerId || null,
        offerName: bundleName || null,
        baseCommission: totalBaseCommission,
        commissionSharePercent: tier.commissionSharePercent,
        subscriptionTier: tier.subscriptionTier,
        note,
        createdBy: 'system',
        createdAt: nowTs,
        updatedAt: nowTs,
      };

      db.prepare(`
        INSERT INTO wallet_transactions
        (id, uid, store_id, type, amount, status, phone, mpesa_receipt, week_label, note, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        txId,
        ownerUid,
        effectiveStoreId,
        'commission_credit',
        earnedCommission,
        'completed',
        null,
        currentOrder.mpesaRef || orderId,
        null,
        note,
        nowIso,
        nowIso,
        JSON.stringify(txDoc)
      );

      const nextWallet = {
        ...prevWallet,
        uid: ownerUid,
        storeId: effectiveStoreId,
        storeName: storeData.name || prevWallet.storeName || null,
        storeSlug: storeData.slug || prevWallet.storeSlug || null,
        ownerEmail: storeData.ownerEmail || prevWallet.ownerEmail || null,
        ownerName: storeData.ownerName || prevWallet.ownerName || null,
        phone: storeData.contactPhone || prevWallet.phone || null,
        balance: nextBalance,
        totalCredited: nextTotalCredited,
        totalWithdrawn: Number(prevWallet.totalWithdrawn || 0),
        pendingWithdrawal,
        availableBalance: nextAvailable,
        subscriptionPlan: tier.subscriptionPlan,
        subscriptionPlanName: tier.subscriptionPlanName,
        subscriptionFee: tier.subscriptionFee,
        subscriptionTier: tier.subscriptionTier,
        commissionSharePercent: tier.commissionSharePercent,
        lastCreditedAt: nowTs,
        createdAt: prevWallet.createdAt || nowTs,
        updatedAt: nowTs,
      };

      db.prepare(`
        INSERT OR REPLACE INTO store_wallets
        (uid, store_id, store_name, store_slug, owner_email, owner_name, phone, balance, total_credited, total_withdrawn, pending_withdrawal, available_balance, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        ownerUid,
        nextWallet.storeId,
        nextWallet.storeName,
        nextWallet.storeSlug,
        nextWallet.ownerEmail,
        nextWallet.ownerName,
        nextWallet.phone,
        nextBalance,
        nextTotalCredited,
        nextWallet.totalWithdrawn,
        pendingWithdrawal,
        nextAvailable,
        existingWalletRow?.created_at || nowIso,
        nowIso,
        JSON.stringify(nextWallet)
      );
    }

    const updatedOrder = {
      ...currentOrder,
      commissionBaseAmount: totalBaseCommission,
      commissionSharePercent: tier.commissionSharePercent,
      commissionAmount: earnedCommission,
      commissionTier: tier.subscriptionTier,
      commissionCredited: earnedCommission > 0,
      commissionCreditedAt: earnedCommission > 0 ? nowIso : null,
      updatedAt: nowTs,
    };
    db.prepare('UPDATE orders SET data_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(updatedOrder),
      nowIso,
      orderId
    );

    return {
      credited: earnedCommission > 0,
      amount: earnedCommission,
      baseCommission: totalBaseCommission,
      sharePercent: tier.commissionSharePercent,
      tier: tier.subscriptionTier,
    };
  });
}

async function applyConfirmedOrderMetricsOnce(orderData: Record<string, any>, orderId: string): Promise<void> {
  let commissionOutcome: ReturnType<typeof creditStoreSaleCommissionOnce> = null;
  if (orderData.commissionCredited !== true) {
    try {
      commissionOutcome = creditStoreSaleCommissionOnce(orderData, orderId);
    } catch {
      // Non-fatal fallback; order completion remains durable
    }
  }
  if (orderData.metricsCounted === true) return;
  const amount = Number(orderData.amount || 0);

  if (orderData.storeId) {
    const storeSnap = await dbGetDoc('stores', String(orderData.storeId), null, { system: true }).catch(() => null);
    if (storeSnap?.exists && storeSnap.data) {
      await dbUpdateDoc(
        'stores',
        String(orderData.storeId),
        {
          totalSales: (Number(storeSnap.data.totalSales) || 0) + amount,
          todaySales: (Number(storeSnap.data.todaySales) || 0) + amount,
          ordersCount: (Number(storeSnap.data.ordersCount) || 0) + 1,
          updatedAt: { __serverTimestamp: true },
        },
        null,
        { system: true }
      ).catch(() => {});

      const ownerEmail = String(storeSnap.data.ownerEmail || storeSnap.data.contactEmail || '').trim().toLowerCase();
      if (storeSnap.data.ownerUid || ownerEmail) {
        const commText =
          commissionOutcome && commissionOutcome.amount > 0
            ? ` +KSh ${commissionOutcome.amount.toLocaleString()} commission credited to your wallet.`
            : '';
        await dispatchUserNotificationAndEmail({
          uid: storeSnap.data.ownerUid ? String(storeSnap.data.ownerUid) : null,
          recipientEmail: ownerEmail || null,
          title: `New Confirmed Order (${orderId})`,
          message: `Your store "${storeSnap.data.name}" received a confirmed payment of KSh ${amount.toLocaleString()} for ${orderData.bundleName || 'Bundle'}.${commText}`,
          type: 'success',
          category: 'store_order_paid',
          badge: 'STORE SALE PAID',
          cardTheme: 'emerald',
          details: [
            { label: 'M-Pesa Receipt', value: String(orderData.mpesaRef || orderId) },
            { label: 'Product', value: String(orderData.bundleName || 'Telecom Bundle') },
            { label: 'Amount Paid', value: `KSh ${amount.toLocaleString()}` },
            ...(commissionOutcome && commissionOutcome.amount > 0
              ? [{ label: 'Wallet Commission', value: `+KSh ${commissionOutcome.amount.toLocaleString()} (${commissionOutcome.sharePercent}%)` }]
              : []),
          ],
        }).catch(() => {});
      }
    }
  }

  if (orderData.userId || orderData.userEmail) {
    await dispatchUserNotificationAndEmail({
      uid: orderData.userId ? String(orderData.userId) : null,
      recipientEmail: orderData.userEmail ? String(orderData.userEmail) : null,
      title: `Payment Confirmed (${orderData.mpesaRef || orderId})`,
      message: `Your payment of KSh ${amount.toLocaleString()} for ${orderData.bundleName || 'Telecom Bundle'} has been confirmed.`,
      type: 'success',
      category: 'customer_order_paid',
      badge: 'PAYMENT RECEIPT',
      cardTheme: 'sky',
      details: [
        { label: 'Receipt No', value: String(orderData.mpesaRef || orderId) },
        { label: 'Package', value: String(orderData.bundleName || 'Telecom Bundle') },
        { label: 'Amount', value: `KSh ${amount.toLocaleString()}` },
      ],
    }).catch(() => {});
  }

  await dbUpdateDoc(
    'orders',
    orderId,
    { metricsCounted: true },
    null,
    { system: true }
  ).catch(() => {});
}

async function promoteOrderToMpesaReceipt(
  sourceOrderId: string | null | undefined,
  checkoutRequestId: string | null | undefined,
  mpesaRef: string,
  extras: {
    resultCode?: number | null;
    resultDesc?: string | null;
    paidAmount?: number | null;
    callbackPhone?: string | null;
    transactionDate?: string | null;
    rawCallback?: any;
  } = {},
  firebaseToken?: string | null
): Promise<string> {
  const canonicalId = sanitizeMpesaOrderId(mpesaRef);
  if (!canonicalId) {
    return String(sourceOrderId || '').trim();
  }

  const cleanSourceId = String(sourceOrderId || '').trim();
  const cleanCheckoutId = String(checkoutRequestId || '').trim();
  const memSourceSess = cleanSourceId ? PAYMENT_SESSIONS.get(cleanSourceId) : null;

  let existingSourceDoc: Record<string, any> | null = null;
  if (cleanSourceId && cleanSourceId !== canonicalId) {
    const srcSnap = await dbGetDoc('orders', cleanSourceId, null, { system: true }).catch(() => null);
    if (srcSnap?.exists && srcSnap.data) {
      existingSourceDoc = srcSnap.data;
    }
  }

  const targetSnap = await dbGetDoc('orders', canonicalId, null, { system: true }).catch(() => null);
  const existingTargetDoc = targetSnap?.exists && targetSnap.data ? targetSnap.data : null;

  let cbData: Record<string, any> | null = null;
  if (cleanCheckoutId) {
    const cbSnap = await dbGetDoc('payment_callbacks', cleanCheckoutId, null, { system: true }).catch(() => null);
    if (cbSnap?.exists && cbSnap.data) {
      cbData = cbSnap.data;
    }
  }

  // Idempotency: if already completed & promoted, return canonicalId immediately without repeating side effects
  if (existingTargetDoc?.status === 'completed' && existingTargetDoc?.callbackConfirmed && existingTargetDoc?.metricsCounted) {
    if (cleanSourceId && cleanSourceId !== canonicalId) {
      MIGRATED_ORDER_IDS.set(cleanSourceId, canonicalId);
    }
    return canonicalId;
  }

  const baseDoc = existingSourceDoc || existingTargetDoc || {};
  const resolvedAmount = Number(
    baseDoc.amount || memSourceSess?.amount || extras.paidAmount || cbData?.paidAmount || cbData?.amount || 1
  );
  const resolvedCategory = String(baseDoc.category || memSourceSess?.category || 'data').slice(0, 50);
  const resolvedAccRef = baseDoc.accountReference ?? cbData?.accountReference ?? memSourceSess?.accountReference ?? null;
  const isAirtimeOrder =
    resolvedCategory.toLowerCase() === 'airtime' ||
    String(resolvedAccRef || '').toLowerCase() === 'airtime';

  const existingAirtimeStatus = existingTargetDoc?.airtimeStatus ?? baseDoc.airtimeStatus ?? cbData?.airtimeStatus ?? null;
  const existingAirtimeDispatchRef = existingTargetDoc?.airtimeDispatchRef ?? baseDoc.airtimeDispatchRef ?? cbData?.airtimeDispatchRef ?? null;
  const existingAirtimeDispatchMessage = existingTargetDoc?.airtimeDispatchMessage ?? baseDoc.airtimeDispatchMessage ?? cbData?.airtimeDispatchMessage ?? null;
  const existingAirtimeDispatchedAmount = existingTargetDoc?.airtimeDispatchedAmount ?? baseDoc.airtimeDispatchedAmount ?? cbData?.airtimeDispatchedAmount ?? null;

  const promotedPayload: Record<string, any> = {
    customerType: baseDoc.customerType === 'registered' || baseDoc.userId ? 'registered' : 'guest',
    userId: baseDoc.userId ?? null,
    userEmail: baseDoc.userEmail ?? null,
    purchaseType: baseDoc.purchaseType === 'other' ? 'other' : 'self',
    recipientPhone: String(
      baseDoc.recipientPhone || memSourceSess?.recipientPhone || cbData?.recipientPhone || extras.callbackPhone || '0700000000'
    ).slice(0, 25),
    payerPhone: String(
      baseDoc.payerPhone || memSourceSess?.payerPhone || cbData?.payerPhone || extras.callbackPhone || '0700000000'
    ).slice(0, 25),
    bundleId: baseDoc.bundleId ?? null,
    bundleName: String(baseDoc.bundleName || memSourceSess?.bundleName || 'Telecom Bundle').slice(0, 100),
    network: String(baseDoc.network || memSourceSess?.network || 'Safaricom').slice(0, 50),
    category: resolvedCategory,
    quantity: Number(baseDoc.quantity || 1),
    unitPrice: Number(baseDoc.unitPrice ?? resolvedAmount),
    amount: resolvedAmount > 0 ? resolvedAmount : 1,
    discountAmount: typeof baseDoc.discountAmount === 'number' ? baseDoc.discountAmount : 0,
    paymentMethodType:
      baseDoc.paymentMethodType === 'paybill' || cbData?.paymentMethodType === 'paybill' ? 'paybill' : 'till',
    shortcodeUsed: baseDoc.shortcodeUsed ?? cbData?.shortcodeUsed ?? null,
    accountReference: resolvedAccRef,
    checkoutRequestId: cleanCheckoutId || baseDoc.checkoutRequestId || null,
    storeId: baseDoc.storeId ?? null,
    storeName: baseDoc.storeName ?? null,
    status: 'completed',
    paymentStatus: 'PAID',
    fulfilmentStatus: isAirtimeOrder ? 'PROCESSING' : 'COMPLETED',
    mpesaRef: canonicalId,
    callbackConfirmed: true,
    failureMessage: null,
    metricsCounted: Boolean(existingTargetDoc?.metricsCounted || baseDoc.metricsCounted),
    ...(isAirtimeOrder
      ? {
          airtimeStatus: existingAirtimeStatus || 'pending',
          airtimeProvider: 'instalipa',
          ...(existingAirtimeDispatchRef ? { airtimeDispatchRef: existingAirtimeDispatchRef } : {}),
          ...(existingAirtimeDispatchMessage ? { airtimeDispatchMessage: existingAirtimeDispatchMessage } : {}),
          ...(typeof existingAirtimeDispatchedAmount === 'number'
            ? { airtimeDispatchedAmount: existingAirtimeDispatchedAmount }
            : {}),
        }
      : {}),
    ...(typeof (extras.resultCode ?? cbData?.resultCode) === 'number'
      ? { resultCode: extras.resultCode ?? cbData?.resultCode }
      : {}),
    ...(extras.resultDesc || cbData?.resultDesc
      ? { resultDesc: String(extras.resultDesc || cbData?.resultDesc).slice(0, 256) }
      : {}),
    createdAt: baseDoc.createdAt || { __serverTimestamp: true },
    updatedAt: { __serverTimestamp: true },
  };

  // Atomically persist order promotion, payment ledger, callback mapping, and history inside a SQLite transaction
  withDbTransaction(() => {
    const db = getSqliteDb();
    if (cleanSourceId && cleanSourceId !== canonicalId) {
      db.prepare('DELETE FROM orders WHERE id = ?').run(cleanSourceId);
      db.prepare('UPDATE payments SET order_id = ? WHERE order_id = ?').run(canonicalId, cleanSourceId);
      db.prepare('UPDATE order_status_history SET order_id = ? WHERE order_id = ?').run(canonicalId, cleanSourceId);
    }
  });

  await dbSetDoc('orders', canonicalId, promotedPayload, true, null, { system: true });

  upsertPaymentRecord({
    orderId: canonicalId,
    userId: promotedPayload.userId,
    paymentMethod: promotedPayload.paymentMethodType === 'paybill' ? 'mpesa_paybill_stk' : 'mpesa_till_stk',
    amount: Number(extras.paidAmount ?? promotedPayload.amount),
    mpesaCode: canonicalId,
    checkoutRequestId: cleanCheckoutId || null,
    receiptNumber: canonicalId,
    payerPhone: promotedPayload.payerPhone,
    paybillOrTill: promotedPayload.shortcodeUsed,
    accountReference: promotedPayload.accountReference,
    status: 'SUCCESSFUL',
    callbackResponse: extras.rawCallback || cbData || null,
    transactionDate: extras.transactionDate || cbData?.transactionDate || new Date().toISOString(),
    verifiedAt: new Date().toISOString(),
  });

  recordOrderStatusHistory({
    orderId: canonicalId,
    previousStatus: baseDoc.status || 'pending',
    newStatus: 'completed',
    paymentStatus: 'PAID',
    fulfilmentStatus: promotedPayload.fulfilmentStatus,
    note: `M-Pesa receipt ${canonicalId} verified via callback`,
  });

  await applyConfirmedOrderMetricsOnce(promotedPayload, canonicalId);

  // Automatically record & activate store subscription if this completed payment is for a store subscription
  if (resolvedCategory.toLowerCase() === 'subscription') {
    try {
      const db = getSqliteDb();
      let targetStoreId = promotedPayload.storeId ? String(promotedPayload.storeId).trim() : '';
      if (!targetStoreId && promotedPayload.userId) {
        const ownedRow = db
          .prepare('SELECT id FROM stores WHERE owner_uid = ? ORDER BY created_at DESC LIMIT 1')
          .get(String(promotedPayload.userId)) as { id?: string } | undefined;
        if (ownedRow?.id) targetStoreId = ownedRow.id;
      }
      if (targetStoreId) {
        let planId = 'starter';
        let planName = promotedPayload.bundleName || 'Store Subscription';
        let durationDays = Number(baseDoc.durationDays || 30);
        const planRow = promotedPayload.bundleId
          ? (db.prepare('SELECT id, name, duration_days FROM subscription_plans WHERE id = ?').get(String(promotedPayload.bundleId)) as any)
          : (db.prepare('SELECT id, name, duration_days FROM subscription_plans WHERE price = ? AND active = 1 LIMIT 1').get(Number(promotedPayload.amount)) as any);
        if (planRow) {
          planId = String(planRow.id);
          planName = String(planRow.name || planName);
          durationDays = Number(planRow.duration_days || durationDays || 30);
        }
        const activated = recordStoreSubscriptionActivation({
          storeId: targetStoreId,
          planId,
          planName,
          amount: Number(extras.paidAmount ?? promotedPayload.amount ?? 0),
          durationDays,
          mpesaReceipt: canonicalId,
          orderId: canonicalId,
          actorUid: promotedPayload.userId || null,
        });
        const ownerEmail = String(activated.store?.ownerEmail || activated.store?.contactEmail || '').trim().toLowerCase();
        await dispatchUserNotificationAndEmail({
          uid: activated.store?.ownerUid ? String(activated.store.ownerUid) : promotedPayload.userId || null,
          recipientEmail: ownerEmail || null,
          title: `Store Subscription Activated: ${activated.store?.name || 'Your Store'}`,
          message: `Your ${planName} subscription is now active until ${new Date(activated.subscriptionRecord.expiresAt).toLocaleDateString('en-KE')}.`,
          type: 'success',
          category: 'store_subscription_activated',
          badge: 'SUBSCRIPTION ACTIVE',
          cardTheme: 'emerald',
          details: [
            { label: 'Store', value: `${activated.store?.name || targetStoreId} (${activated.store?.storeNumber || targetStoreId})` },
            { label: 'Plan', value: planName },
            { label: 'Amount Paid', value: `KSh ${Number(extras.paidAmount ?? promotedPayload.amount ?? 0).toLocaleString()}` },
            { label: 'M-Pesa Receipt', value: canonicalId },
            { label: 'Valid Until', value: new Date(activated.subscriptionRecord.expiresAt).toLocaleDateString('en-KE') },
          ],
        }).catch(() => {});
      }
    } catch {
      // Initial store signup may create the store immediately after payment confirmation via /activate
    }
  }

  if (cleanCheckoutId) {
    await dbSetDoc(
      'payment_callbacks',
      cleanCheckoutId,
      {
        checkoutRequestId: cleanCheckoutId,
        orderId: canonicalId,
        ...(cleanSourceId && cleanSourceId !== canonicalId ? { originalOrderId: cleanSourceId } : {}),
        status: 'completed',
        callbackConfirmed: true,
        mpesaRef: canonicalId,
        updatedAt: { __serverTimestamp: true },
      },
      true,
      null,
      { system: true }
    ).catch(() => {});
  }

  if (cleanSourceId && cleanSourceId !== canonicalId) {
    MIGRATED_ORDER_IDS.set(cleanSourceId, canonicalId);
    const updatedSession = {
      ...(memSourceSess || {}),
      orderId: canonicalId,
      previousOrderId: cleanSourceId,
      checkoutRequestId: cleanCheckoutId || memSourceSess?.checkoutRequestId || null,
      status: 'completed',
      callbackConfirmed: true,
      mpesaRef: canonicalId,
      category: resolvedCategory,
      updatedAt: new Date().toISOString(),
    };
    PAYMENT_SESSIONS.set(cleanSourceId, updatedSession);
    PAYMENT_SESSIONS.set(canonicalId, updatedSession);
  } else {
    const updatedSession = {
      ...(memSourceSess || {}),
      orderId: canonicalId,
      checkoutRequestId: cleanCheckoutId || memSourceSess?.checkoutRequestId || null,
      status: 'completed',
      callbackConfirmed: true,
      mpesaRef: canonicalId,
      category: resolvedCategory,
      updatedAt: new Date().toISOString(),
    };
    PAYMENT_SESSIONS.set(canonicalId, updatedSession);
  }

  if (isAirtimeOrder && (!existingAirtimeStatus || existingAirtimeStatus === 'pending')) {
    await dispatchInstalipaAirtimeForOrder({
      orderId: canonicalId,
      checkoutRequestId: cleanCheckoutId || null,
      recipientPhone: promotedPayload.recipientPhone,
      payerPhone: promotedPayload.payerPhone,
      amount: promotedPayload.amount,
      paidAmount: extras.paidAmount ?? cbData?.paidAmount ?? promotedPayload.amount,
      network: promotedPayload.network,
      mpesaRef: canonicalId,
      firebaseToken,
    }).catch(() => {});
  }

  return canonicalId;
}

async function syncOrderFromCallbackRecord(
  orderId: string,
  checkoutRequestId?: string | null,
  firebaseToken?: string | null
): Promise<{
  status: string;
  promotedOrderId?: string;
  mpesaRef?: string;
  failureMessage?: string;
  callbackConfirmed?: boolean;
  resultCode?: number | null;
  resultDesc?: string | null;
} | null> {
  const cleanCheckoutId = String(checkoutRequestId || '').trim();
  if (!cleanCheckoutId) return null;
  try {
    const cbDoc = await dbGetDoc('payment_callbacks', cleanCheckoutId, null, { system: true });
    if (!cbDoc.exists || !cbDoc.data) return null;
    const cb = cbDoc.data;
    const cbStatus = String(cb.status || 'pending');
    if (cbStatus === 'pending') return null;

    if (cbStatus === 'completed' && cb.callbackConfirmed && cb.mpesaRef) {
      const canonicalId = await promoteOrderToMpesaReceipt(
        orderId || cb.originalOrderId || cb.orderId,
        cleanCheckoutId,
        String(cb.mpesaRef),
        {
          resultCode: typeof cb.resultCode === 'number' ? cb.resultCode : null,
          resultDesc: cb.resultDesc ? String(cb.resultDesc) : null,
          paidAmount: typeof cb.paidAmount === 'number' ? cb.paidAmount : null,
          callbackPhone: cb.callbackPhone ? String(cb.callbackPhone) : null,
          transactionDate: cb.transactionDate ? String(cb.transactionDate) : null,
        },
        firebaseToken
      );
      return {
        status: 'completed',
        promotedOrderId: canonicalId || String(cb.mpesaRef),
        mpesaRef: String(cb.mpesaRef),
        callbackConfirmed: true,
        resultCode: typeof cb.resultCode === 'number' ? cb.resultCode : null,
        resultDesc: cb.resultDesc ? String(cb.resultDesc) : null,
      };
    }

    const updatePayload: Record<string, any> = {
      status: cbStatus,
      paymentStatus: cbStatus === 'cancelled' ? 'CANCELLED' : 'FAILED',
      fulfilmentStatus: 'FAILED',
      callbackConfirmed: Boolean(cb.callbackConfirmed),
      updatedAt: { __serverTimestamp: true },
    };
    if (cb.mpesaRef) updatePayload.mpesaRef = String(cb.mpesaRef).slice(0, 64);
    if (cb.failureMessage) updatePayload.failureMessage = String(cb.failureMessage).slice(0, 256);
    if (typeof cb.resultCode === 'number') updatePayload.resultCode = cb.resultCode;
    if (cb.resultDesc) updatePayload.resultDesc = String(cb.resultDesc).slice(0, 256);

    if (orderId) {
      await safeUpdateOrderInDb(orderId, updatePayload).catch(() => {});
    }

    return {
      status: cbStatus,
      mpesaRef: cb.mpesaRef ? String(cb.mpesaRef) : undefined,
      failureMessage: cb.failureMessage ? String(cb.failureMessage) : undefined,
      callbackConfirmed: Boolean(cb.callbackConfirmed),
      resultCode: typeof cb.resultCode === 'number' ? cb.resultCode : null,
      resultDesc: cb.resultDesc ? String(cb.resultDesc) : null,
    };
  } catch {
    return null;
  }
}

function getDarajaTimestampAndPassword(shortcode: string, passkey: string) {
  const nairobi = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const timestamp =
    nairobi.getUTCFullYear().toString() +
    ('0' + (nairobi.getUTCMonth() + 1)).slice(-2) +
    ('0' + nairobi.getUTCDate()).slice(-2) +
    ('0' + nairobi.getUTCHours()).slice(-2) +
    ('0' + nairobi.getUTCMinutes()).slice(-2) +
    ('0' + nairobi.getUTCSeconds()).slice(-2);
  const cleanShortcode = shortcode.trim();
  const cleanPasskey = passkey.trim();
  const password = Buffer.from(`${cleanShortcode}${cleanPasskey}${timestamp}`).toString('base64');
  return { timestamp, password };
}

function formatDarajaErrorMessage(
  mode: PaymentMode,
  rawMsg: string,
  creds: { businessShortCode: string; partyB: string }
): string {
  const clean = String(rawMsg || '').trim();
  if (
    mode === 'till' &&
    (/agent.*store.*match/i.test(clean) || /store.*agent.*match/i.test(clean))
  ) {
    return (
      `Safaricom rejected Till STK Push: "${clean}". ` +
      `Current Store Number (BusinessShortCode)=${creds.businessShortCode}, Till/Agent Number (PartyB)=${creds.partyB}. ` +
      `Set 'till_store_number' (or 'till_short_code') to your exact M-Pesa Store / Head Office Shortcode linked to Till ${creds.partyB}.`
    );
  }
  return clean;
}

async function computeAuthoritativeOrderPricing(params: {
  bundleId?: string | null;
  category?: string | null;
  submittedAmount?: number;
  quantity?: number;
}): Promise<{
  unitPrice: number;
  quantity: number;
  discountAmount: number;
  finalAmount: number;
  bundleName?: string;
  network?: string;
  category?: string;
  storeId?: string | null;
}> {
  const qty = Math.max(1, Math.min(20, Math.round(Number(params.quantity || 1))));
  let unitPrice = Number(params.submittedAmount || 0);
  let resolvedBundleName: string | undefined;
  let resolvedNetwork: string | undefined;
  let resolvedStoreId: string | null = null;
  let resolvedCategory: string | undefined = params.category ? String(params.category).slice(0, 50) : undefined;
  const cleanBundleId = params.bundleId ? String(params.bundleId).trim() : '';

  if (cleanBundleId) {
    // Check active offer in SQLite offers table
    const offerSnap = await dbGetDoc('bundles', cleanBundleId, null, { system: true }).catch(() => null);
    if (offerSnap?.exists && offerSnap.data) {
      if (offerSnap.data.active === false) {
        const err = new Error('Selected offer is currently unavailable or inactive.') as Error & { code: string };
        err.code = 'invalid-argument';
        throw err;
      }
      unitPrice = Number(offerSnap.data.price);
      resolvedBundleName = String(offerSnap.data.name || '');
      resolvedNetwork = String(offerSnap.data.networkName || offerSnap.data.network || '');
      resolvedCategory = String(offerSnap.data.category || resolvedCategory || 'data');
      resolvedStoreId = offerSnap.data.storeId ? String(offerSnap.data.storeId) : null;
    } else if (resolvedCategory?.toLowerCase() === 'subscription') {
      const planSnap = await dbGetDoc('subscription_plans', cleanBundleId, null, { system: true }).catch(() => null);
      if (planSnap?.exists && planSnap.data) {
        unitPrice = Number(planSnap.data.price);
        resolvedBundleName = String(planSnap.data.name || '');
      }
    } else {
      const err = new Error('Selected offer could not be found in the database.') as Error & { code: string };
      err.code = 'not-found';
      throw err;
    }
  } else if (resolvedCategory?.toLowerCase() === 'subscription') {
    const planMatches = await dbQueryCollection(
      'subscription_plans',
      { filters: [{ field: 'active', op: '==', value: true }] },
      null,
      { system: true }
    ).catch(() => []);
    const matchedPlan = planMatches.find((p) => Number(p.data?.price) === unitPrice);
    if (matchedPlan) {
      unitPrice = Number(matchedPlan.data.price);
    }
  } else if (resolvedCategory?.toLowerCase() === 'airtime') {
    if (!Number.isFinite(unitPrice) || unitPrice < 5 || unitPrice > 50000) {
      const err = new Error('Airtime amount must be between KSh 5 and KSh 50,000.') as Error & { code: string };
      err.code = 'invalid-argument';
      throw err;
    }
    unitPrice = Math.round(unitPrice);
  }

  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    const err = new Error('Valid positive price could not be verified.') as Error & { code: string };
    err.code = 'invalid-argument';
    throw err;
  }

  const grossAmount = Math.round(unitPrice * qty);
  const discountAmount = 0;
  const finalAmount = Math.max(1, grossAmount);
  return {
    unitPrice,
    quantity: qty,
    discountAmount,
    finalAmount,
    bundleName: resolvedBundleName,
    network: resolvedNetwork,
    category: resolvedCategory,
    storeId: resolvedStoreId,
  };
}

function getNairobiDateStr(nowMs = Date.now()): string {
  return new Date(nowMs + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function getNairobiHour(nowMs = Date.now()): number {
  return new Date(nowMs + 3 * 60 * 60 * 1000).getUTCHours();
}

function getNairobiDayUtcBounds(dateStr: string): { dateStr: string; startIso: string; endIso: string } {
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : getNairobiDateStr();
  const midnightUtcMs = Date.parse(`${cleanDate}T00:00:00.000Z`) - 3 * 60 * 60 * 1000;
  const startMs = Number.isFinite(midnightUtcMs) ? midnightUtcMs : Date.now() - 24 * 60 * 60 * 1000;
  return {
    dateStr: cleanDate,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(startMs + 24 * 60 * 60 * 1000).toISOString(),
  };
}

async function sendDailySalesAndCommissionReportForUser(params: {
  targetUid: string;
  dateStr?: string;
  siteOrigin?: string;
  force?: boolean;
  sendInAppNotification?: boolean;
}): Promise<{
  emailSent: boolean;
  skipped?: boolean;
  recipient: string;
  reportDate: string;
  message: string;
  summary: {
    totalOrders: number;
    totalSalesAmount: number;
    totalCommissionEarned: number;
    walletAvailable: number;
  };
}> {
  await ensureSqliteReady();
  const db = getSqliteDb();
  const { dateStr, startIso, endIso } = getNairobiDayUtcBounds(params.dateStr || getNairobiDateStr());

  const userRow = db
    .prepare('SELECT uid, email, display_name, data_json FROM users WHERE uid = ? LIMIT 1')
    .get(params.targetUid) as
    | { uid: string; email: string; display_name: string; data_json: string }
    | undefined;

  let userData: Record<string, any> = {};
  if (userRow?.data_json) {
    try {
      userData = JSON.parse(userRow.data_json);
    } catch {}
  }

  const storeRows = db
    .prepare(
      'SELECT id, slug, name, owner_uid, owner_email, contact_email, data_json FROM stores WHERE owner_uid = ? OR LOWER(owner_email) = LOWER(?)'
    )
    .all(params.targetUid, userRow?.email || '') as Array<{
    id: string;
    slug: string;
    name: string;
    owner_uid: string;
    owner_email: string;
    contact_email: string | null;
    data_json: string;
  }>;

  const recipientEmail = String(
    userRow?.email || storeRows[0]?.owner_email || storeRows[0]?.contact_email || ''
  )
    .trim()
    .toLowerCase();

  if (!recipientEmail || !recipientEmail.includes('@')) {
    return {
      emailSent: false,
      skipped: true,
      recipient: '',
      reportDate: dateStr,
      message: 'No valid email address found on this account.',
      summary: { totalOrders: 0, totalSalesAmount: 0, totalCommissionEarned: 0, walletAvailable: 0 },
    };
  }

  if (!params.force) {
    const alreadySent = db
      .prepare(
        "SELECT id FROM email_logs WHERE category = 'daily_sales_report' AND LOWER(recipient_email) = LOWER(?) AND status = 'sent' AND subject LIKE ? LIMIT 1"
      )
      .get(recipientEmail, `%(${dateStr})%`) as { id?: string } | undefined;
    if (alreadySent?.id) {
      return {
        emailSent: false,
        skipped: true,
        recipient: recipientEmail,
        reportDate: dateStr,
        message: `Daily sales report for ${dateStr} already sent to ${maskEmailAddress(recipientEmail)}.`,
        summary: { totalOrders: 0, totalSalesAmount: 0, totalCommissionEarned: 0, walletAvailable: 0 },
      };
    }
  }

  const walletRow = db
    .prepare('SELECT available_balance, data_json FROM store_wallets WHERE uid = ? LIMIT 1')
    .get(params.targetUid) as { available_balance?: number; data_json?: string } | undefined;
  let walletData: Record<string, any> = {};
  if (walletRow?.data_json) {
    try {
      walletData = JSON.parse(walletRow.data_json);
    } catch {}
  }
  const walletAvailable = Number(walletData.availableBalance ?? walletRow?.available_balance ?? 0);

  // Build map of credited commission transactions for this user in the target day
  const txRows = db
    .prepare(
      "SELECT id, amount, data_json FROM wallet_transactions WHERE uid = ? AND type = 'commission_credit' AND created_at >= ? AND created_at < ?"
    )
    .all(params.targetUid, startIso, endIso) as Array<{ id: string; amount: number; data_json: string }>;

  const txCommissionByOrderId = new Map<string, number>();
  let fallbackTxCommissionTotal = 0;
  for (const tx of txRows) {
    try {
      const parsed = JSON.parse(tx.data_json || '{}');
      const ordId = parsed?.orderId ? String(parsed.orderId) : '';
      const amt = Number(tx.amount ?? parsed?.amount ?? 0);
      if (ordId) {
        txCommissionByOrderId.set(ordId, (txCommissionByOrderId.get(ordId) || 0) + amt);
      } else {
        fallbackTxCommissionTotal += amt;
      }
    } catch {
      fallbackTxCommissionTotal += Number(tx.amount || 0);
    }
  }

  const storeMap = new Map<string, { name: string; sharePercent: number }>();
  for (const sr of storeRows) {
    let stData: Record<string, any> = {};
    try {
      stData = JSON.parse(sr.data_json || '{}');
    } catch {}
    const tier = resolveStoreCommissionTier(db, sr.id, stData);
    storeMap.set(sr.id, { name: sr.name || stData.name || 'Storefront', sharePercent: tier.commissionSharePercent });
  }

  const orderRows: Array<{
    id: string;
    store_id: string | null;
    offer_id: string | null;
    bundle_name: string;
    quantity: number;
    amount: number;
    recipient_phone: string;
    mpesa_ref: string | null;
    created_at: string;
    data_json: string;
  }> = [];

  if (storeRows.length > 0) {
    const placeholders = storeRows.map(() => '?').join(',');
    const fetched = db
      .prepare(
        `SELECT id, store_id, offer_id, bundle_name, quantity, amount, recipient_phone, mpesa_ref, created_at, data_json
         FROM orders
         WHERE store_id IN (${placeholders})
           AND LOWER(status) = 'completed'
           AND LOWER(category) != 'subscription'
           AND created_at >= ?
           AND created_at < ?
         ORDER BY created_at DESC`
      )
      .all(...storeRows.map((s) => s.id), startIso, endIso) as typeof orderRows;
    orderRows.push(...fetched);
  } else {
    const fetched = db
      .prepare(
        `SELECT id, store_id, offer_id, bundle_name, quantity, amount, recipient_phone, mpesa_ref, created_at, data_json
         FROM orders
         WHERE user_id = ?
           AND LOWER(status) = 'completed'
           AND LOWER(category) != 'subscription'
           AND created_at >= ?
           AND created_at < ?
         ORDER BY created_at DESC`
      )
      .all(params.targetUid, startIso, endIso) as typeof orderRows;
    orderRows.push(...fetched);
  }

  let totalSalesAmount = 0;
  let totalCommissionEarned = 0;
  const lineItems: DailySalesReportLineItem[] = [];

  for (const ord of orderRows) {
    let ordData: Record<string, any> = {};
    try {
      ordData = JSON.parse(ord.data_json || '{}');
    } catch {}
    const sid = String(ord.store_id || ordData.storeId || '');
    const storeMeta = storeMap.get(sid);
    const sharePercent = storeMeta?.sharePercent ?? Number(walletData.commissionSharePercent ?? 50);

    let comm = txCommissionByOrderId.get(ord.id);
    if (comm === undefined) {
      let offerComm = 0;
      if (ord.offer_id) {
        const oRow = db.prepare('SELECT commission FROM offers WHERE id = ? LIMIT 1').get(ord.offer_id) as
          | { commission?: number }
          | undefined;
        offerComm = Number(oRow?.commission ?? 0);
      }
      if (!offerComm && ord.bundle_name && sid) {
        const oRow = db
          .prepare('SELECT commission FROM offers WHERE store_id = ? AND LOWER(name) = LOWER(?) LIMIT 1')
          .get(sid, ord.bundle_name) as { commission?: number } | undefined;
        offerComm = Number(oRow?.commission ?? 0);
      }
      const qty = Math.max(1, Number(ord.quantity || ordData.quantity || 1));
      comm = Math.round(offerComm * qty * (sharePercent / 100) * 100) / 100;
    }

    const saleAmt = Number(ord.amount || ordData.amount || 0);
    totalSalesAmount += saleAmt;
    totalCommissionEarned += comm;

    const eatDate = new Date(new Date(ord.created_at).getTime() + 3 * 60 * 60 * 1000);
    const timeLabel = `${String(eatDate.getUTCHours()).padStart(2, '0')}:${String(eatDate.getUTCMinutes()).padStart(2, '0')} EAT`;

    lineItems.push({
      orderId: ord.id,
      timeLabel,
      storeName: storeMeta?.name || String(ordData.storeName || 'Main Store'),
      bundleName: ord.bundle_name || String(ordData.bundleName || 'Bundle'),
      buyerPhoneMasked: maskPhoneNumber(ord.recipient_phone || ordData.recipientPhone || '') || 'N/A',
      saleAmount: saleAmt,
      commissionAmount: comm,
      mpesaRef: String(ord.mpesa_ref || ordData.mpesaRef || ord.id.slice(0, 10)),
    });
  }

  if (fallbackTxCommissionTotal > 0 && orderRows.length === 0) {
    totalCommissionEarned += fallbackTxCommissionTotal;
  }

  const primarySharePercent =
    storeRows.length > 0
      ? storeMap.get(storeRows[0].id)?.sharePercent ?? 50
      : Number(walletData.commissionSharePercent ?? 50);

  const portalUrl = 'https://vidzikodatahub.co.ke';
  const recipientName = String(
    userRow?.display_name || userData?.displayName || storeRows[0]?.name || recipientEmail.split('@')[0]
  );

  const rendered = buildDailySalesReportEmailHtml({
    recipientName,
    recipientEmail,
    reportDate: dateStr,
    storeNames: storeRows.map((s) => s.name),
    totalOrders: orderRows.length,
    totalSalesAmount: Math.round(totalSalesAmount * 100) / 100,
    totalCommissionEarned: Math.round(totalCommissionEarned * 100) / 100,
    walletAvailable: Math.round(walletAvailable * 100) / 100,
    commissionSharePercent: primarySharePercent,
    lineItems,
    portalUrl,
  });

  const emailRes = await sendSystemEmail({
    to: recipientEmail,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    category: 'daily_sales_report',
  });

  if (params.sendInAppNotification !== false) {
    await dispatchUserNotificationAndEmail({
      uid: params.targetUid,
      recipientEmail: null,
      sendEmail: false,
      title: `Daily Sales & Commission Report (${dateStr})`,
      message: emailRes.ok
        ? `Your daily report (${orderRows.length} sales, KSh ${totalSalesAmount.toLocaleString()} gross, +KSh ${totalCommissionEarned.toLocaleString()} commission) was emailed from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(recipientEmail)}.`
        : `Daily summary prepared (${orderRows.length} sales, +KSh ${totalCommissionEarned.toLocaleString()} commission). Email note: ${emailRes.error || 'SMTP disabled'}.`,
      type: emailRes.ok ? 'success' : 'warning',
      category: 'daily_sales_report',
      badge: 'DAILY SALES REPORT',
      cardTheme: emailRes.ok ? 'emerald' : 'amber',
      details: [
        { label: 'Report Date', value: dateStr },
        { label: 'Completed Sales', value: `${orderRows.length} order(s) (KSh ${totalSalesAmount.toLocaleString()})` },
        { label: 'Commission Earned', value: `+KSh ${totalCommissionEarned.toLocaleString()}` },
        { label: 'Wallet Available', value: `KSh ${walletAvailable.toLocaleString()}` },
      ],
    }).catch(() => {});
  }

  return {
    emailSent: emailRes.ok,
    recipient: maskEmailAddress(recipientEmail),
    reportDate: dateStr,
    message: emailRes.ok
      ? `Daily sales & commission report for ${dateStr} emailed from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(recipientEmail)}.`
      : emailRes.error || `Could not send daily report from ${SYSTEM_SENDER_EMAIL}.`,
    summary: {
      totalOrders: orderRows.length,
      totalSalesAmount: Math.round(totalSalesAmount * 100) / 100,
      totalCommissionEarned: Math.round(totalCommissionEarned * 100) / 100,
      walletAvailable: Math.round(walletAvailable * 100) / 100,
    },
  };
}

export async function runDailySalesReportSweepIfDue(force = false): Promise<{
  triggered: boolean;
  reason?: string;
  reportDate: string;
  sentCount: number;
  skippedCount: number;
}> {
  const reportDate = getNairobiDateStr();
  if (!force && getNairobiHour() < 20) {
    return { triggered: false, reason: 'before_20_eat', reportDate, sentCount: 0, skippedCount: 0 };
  }

  await ensureSqliteReady();
  const smtpCfg = resolveSmtpConfig();
  if (!smtpCfg.enabled || !smtpCfg.pass) {
    return { triggered: false, reason: 'smtp_not_configured', reportDate, sentCount: 0, skippedCount: 0 };
  }

  const db = getSqliteDb();
  const ownerRows = db
    .prepare('SELECT DISTINCT owner_uid FROM stores WHERE active = 1 AND owner_uid IS NOT NULL')
    .all() as Array<{ owner_uid: string }>;

  let sentCount = 0;
  let skippedCount = 0;

  for (const row of ownerRows) {
    if (!row.owner_uid) continue;
    try {
      const res = await sendDailySalesAndCommissionReportForUser({
        targetUid: row.owner_uid,
        dateStr: reportDate,
        force,
        sendInAppNotification: true,
      });
      if (res.emailSent) sentCount += 1;
      else skippedCount += 1;
    } catch {
      skippedCount += 1;
    }
  }

  return { triggered: true, reportDate, sentCount, skippedCount };
}

let lastServerlessSweepAt = 0;

function runThrottledServerlessMaintenance(): void {
  const now = Date.now();
  if (now - lastServerlessSweepAt < 60_000) return;
  lastServerlessSweepAt = now;
  try {
    runPendingPaymentExpirySweep();
    enforceExpiredStoreSubscriptions();
  } catch {
    // Non-blocking background maintenance
  }
}

export async function handleApiV1Request(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  queryString = ''
) {
  if (req.method === 'OPTIONS') {
    const allowedOrigin = resolveAllowedCorsOrigin(req);
    const headers: Record<string, string> = {
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Session-Token',
      ...buildSecurityHeaders({ isApi: true, req }),
    };
    if (allowedOrigin) {
      headers['Access-Control-Allow-Origin'] = allowedOrigin;
      headers['Vary'] = 'Origin';
    }
    res.writeHead(204, headers);
    res.end();
    return;
  }

  // Normalize /api/... to /api/v1/... so both REST styles work seamlessly
  let cleanRaw = (rawPathname || '/api/v1/health').replace(/\/+$/, '') || '/';
  if (cleanRaw.startsWith('/api/') && !cleanRaw.startsWith('/api/v1/')) {
    cleanRaw = `/api/v1/${cleanRaw.slice('/api/'.length)}`;
  }
  const pathname = cleanRaw;
  const searchParams = new URLSearchParams(queryString || '');
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : undefined;
  const hostHeader = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host : undefined);

  const send = (statusCode: number, data: any) => sendJson(res, statusCode, data, req);

  try {
    const sqliteReady = await ensureSqliteReady();
    if (sqliteReady) {
      runThrottledServerlessMaintenance();
    }
    const firebaseToken = await resolveWorkingAuthToken(req);

    // 1. Health check & System Status (verifies SQLite + Firebase Auth Only setup)
    if (pathname === '/api/v1/health' || pathname === '/api/health') {
      const safeCfg = getSafePublicConfig(hostHeader);
      const dbConnected = sqliteReady && isSqliteConnected();
      const dbDriver = getActiveSqliteDriverName();
      const sqliteError = dbConnected ? null : getLastSqliteInitError() || 'SQLite connection check failed.';
      const hostingRuntime = process.env.VERCEL
        ? 'vercel'
        : process.env.CF_PAGES
        ? 'cloudflare-pages'
        : process.env.RENDER
        ? 'render'
        : process.env.RAILWAY_ENVIRONMENT
        ? 'railway'
        : process.env.FLY_APP_NAME
        ? 'fly'
        : 'node-server';
      if (!dbConnected) {
        console.error('[API /health] Database connectivity failed:', sqliteError);
      }
      return send(dbConnected ? 200 : 503, {
        ok: dbConnected,
        success: dbConnected,
        status: dbConnected ? 'operational' : 'degraded',
        system: 'Vidziko Bundles Solutions API',
        version: '2.0.0',
        architecture: 'express-sqlite-firebase-auth',
        nodeVersion: process.version,
        hostingRuntime,
        vercelRegion: process.env.VERCEL_REGION || null,
        databaseEngine: 'sqlite',
        databaseDriver: dbDriver,
        databaseEnvKey: SQLITE_DATA_ENV_KEY,
        databaseKeyValue: getSqliteDataKey(),
        databaseFile: path.basename(getSqliteDbPath()),
        databaseConnected: dbConnected,
        ...(sqliteError ? { error: 'DatabaseConnectionError', message: sqliteError } : {}),
        authenticationProvider: 'firebase-auth-only',
        localSessionSupported: true,
        strictSubscriptionsEnabled: true,
        timestamp: new Date().toISOString(),
        supportedNetworks: ['Safaricom', 'Airtel', 'Telkom', 'Equitel', 'JTL'],
        paymentModes: {
          buyNow: { mode: 'till', tillNumber: safeCfg.tillNumber, transactionType: 'CustomerBuyGoodsOnline', configured: safeCfg.tillConfigured },
          giftAFriend: { mode: 'paybill', paybillNumber: safeCfg.paybillNumber, transactionType: 'CustomerPayBillOnline', configured: safeCfg.paybillConfigured },
          storeSubscription: { mode: 'paybill', paybillNumber: safeCfg.paybillNumber, transactionType: 'CustomerPayBillOnline', configured: safeCfg.paybillConfigured },
          buyAirtime: { mode: 'paybill', paybillNumber: safeCfg.paybillNumber, accountReference: 'Airtime', transactionType: 'CustomerPayBillOnline', configured: safeCfg.paybillConfigured },
        },
        authMethods: ['Bearer Firebase ID Token (Authorization)', 'SQLite Session Token (X-Session-Token / Bearer vzk1.*)'],
        endpoints: [
          'GET /api/health',
          'GET /api/v1/health',
          'GET /api/stores',
          'GET /api/v1/stores',
          'POST /api/v1/auth/login',
          'GET /api/v1/users/me',
          'POST /api/v1/users/me',
          'PUT /api/v1/users/me',
          'GET /api/v1/users/me/orders',
          'GET /api/v1/users/me/payments',
          'GET /api/v1/stores/:id/subscriptions',
          'POST /api/v1/stores/:id/subscriptions/activate',
          'GET /api/v1/admin/subscriptions',
          'GET /api/v1/offers',
          'GET /api/v1/offers/:id',
          'POST /api/v1/admin/offers',
          'PUT /api/v1/admin/offers/:id',
          'DELETE /api/v1/admin/offers/:id',
          'POST /api/v1/orders',
          'GET /api/v1/orders',
          'GET /api/v1/orders/:id',
          'GET /api/v1/admin/orders',
          'POST /api/v1/payments/stk-push',
          'POST /api/v1/payments/manual',
          'POST /api/v1/payments/callback',
          'GET /api/v1/payments/:id',
          'GET /api/v1/admin/payments',
          'GET /api/v1/admin/dashboard',
          'GET /api/v1/admin/users',
          'POST /api/v1/admin/users/sync-firebase',
          'GET /api/v1/admin/stores',
          'GET /api/v1/admin/activities',
          'POST /api/v1/auth/otp/send',
          'POST /api/v1/auth/otp/verify',
          'POST /api/v1/identity/check-availability',
          'POST /api/v1/auth/register-sqlite',
          'POST /api/v1/auth/login-initiate',
          'POST /api/v1/auth/login-verify',
          'POST /api/v1/auth/forgot-password/reset',
          'POST /api/v1/stores/:id/send-documents-email',
          'GET /api/v1/notifications',
          'POST /api/v1/notifications/:id/read',
          'POST /api/v1/notifications/read-all',
          'POST /api/v1/account/change-contact/send-otp',
          'POST /api/v1/account/change-contact/verify',
          'POST /api/v1/admin/broadcast-email',
          'GET /api/v1/admin/email-config',
          'PUT /api/v1/admin/email-config',
          'POST /api/v1/admin/email-test',
        ],
      });
    }

    // 1-identity-check. Check Global Email & Phone Uniqueness Across Active Accounts and Stores
    if (pathname === '/api/v1/identity/check-availability' && req.method === 'POST') {
      const body = await parseBody(req);
      const caller = firebaseToken ? await resolveCallerContext(firebaseToken).catch(() => null) : null;
      const email = String(body?.email || '').trim().toLowerCase();
      const phone = String(body?.phone || '').trim();
      const excludeUid =
        body?.excludeUid && caller?.signedIn && (caller.isAdmin || caller.uid === String(body.excludeUid))
          ? String(body.excludeUid).trim()
          : caller?.signedIn && body?.allowCallerOwnAccount
          ? caller.uid
          : null;
      const excludeStoreId =
        body?.excludeStoreId && caller?.signedIn ? String(body.excludeStoreId).trim() : null;

      const db = getSqliteDb();
      const emailRes = email
        ? checkGlobalEmailConflict(db, email, { excludeUid, excludeStoreId })
        : { conflict: false };
      const phoneRes = phone
        ? checkGlobalPhoneConflict(db, phone, { excludeUid, excludeStoreId })
        : { conflict: false };

      return send(200, {
        success: true,
        emailAvailable: !emailRes.conflict,
        emailTaken: Boolean(emailRes.conflict),
        emailReason: emailRes.reason || null,
        phoneAvailable: !phoneRes.conflict,
        phoneTaken: Boolean(phoneRes.conflict),
        phoneReason: phoneRes.reason || null,
      });
    }

    // 1-register-sqlite. Complete OTP-Verified Signup Directly in SQLite (Supports Reusable Freed Emails)
    if (pathname === '/api/v1/auth/register-sqlite' && req.method === 'POST') {
      const body = await parseBody(req);
      const cleanEmail = String(body?.email || '').trim().toLowerCase();
      const password = typeof body?.password === 'string' ? body.password : '';
      const verificationToken = String(body?.verificationToken || '').trim();
      const displayNameRaw = String(body?.displayName || '').trim();
      const phoneRaw = String(body?.phone || '').trim();
      const accountIntent = body?.accountIntent === 'store_owner' ? 'store_owner' : 'customer';

      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return send(400, { success: false, code: 'INVALID_EMAIL', message: 'Please provide a valid email address.' });
      }
      const claims = verifySignedActionToken(verificationToken, 'signup_verify');
      if (!claims || String(claims.email || '').trim().toLowerCase() !== cleanEmail) {
        return send(401, {
          success: false,
          code: 'OTP_VERIFICATION_REQUIRED',
          message: 'Please verify your 6-digit email OTP code before completing registration.',
        });
      }
      const pwdCheck = validateHarshPassword(password);
      if (!pwdCheck.valid) {
        return send(400, {
          success: false,
          code: 'WEAK_PASSWORD',
          message: pwdCheck.error || 'Password does not meet security requirements.',
        });
      }

      const db = getSqliteDb();
      const emailConflict = checkGlobalEmailConflict(db, cleanEmail);
      if (emailConflict.conflict) {
        return send(409, {
          success: false,
          code: 'EMAIL_IN_USE',
          message:
            emailConflict.reason ||
            'This email address is already registered to an active account or store.',
        });
      }
      if (phoneRaw) {
        const phoneConflict = checkGlobalPhoneConflict(db, phoneRaw);
        if (phoneConflict.conflict) {
          return send(409, {
            success: false,
            code: 'PHONE_IN_USE',
            message:
              phoneConflict.reason ||
              'This phone number is already registered to another active account or store.',
          });
        }
      }

      const uid = `usr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const nowTs = isoToTimestampObj(new Date().toISOString());
      const safeDisplayName = validateSafePlainText(
        displayNameRaw || cleanEmail.split('@')[0] || 'Member',
        'Display name',
        { required: true, maxLength: 128 }
      );
      const safePhone = phoneRaw
        ? validateSafePlainText(phoneRaw, 'Phone number', { maxLength: 30 })
        : null;

      const isSuper = isSuperAdminTokenUser({ uid, email: cleanEmail, emailVerified: true });
      const newProfile: Record<string, any> = {
        uid,
        internalId: generateInternalUserId(uid),
        email: cleanEmail,
        authEmail: cleanEmail,
        displayName: safeDisplayName,
        phone: safePhone,
        photoURL: null,
        authProvider: 'sqlite',
        status: 'approved',
        role: isSuper ? 'super_admin' : accountIntent === 'store_owner' ? 'store_owner' : 'user',
        accountIntent,
        storeId: null,
        storeSlug: null,
        storeNumber: null,
        emailVerified: true,
        lastLoginAt: nowTs,
        approvedAt: nowTs,
        createdAt: nowTs,
        updatedAt: nowTs,
      };

      await dbSetDoc('users', uid, newProfile, false, null, { system: true });
      upsertUserCredentialInSqlite({
        uid,
        email: cleanEmail,
        authEmail: cleanEmail,
        password,
      });
      upsertAccountLookupInSqlite({
        uid,
        email: cleanEmail,
        authEmail: cleanEmail,
        phone: safePhone,
      });

      const sessionToken = issueLocalSessionToken({
        uid,
        email: cleanEmail,
        emailVerified: true,
        name: safeDisplayName,
        picture: null,
        signInProvider: 'sqlite',
      });

      await dispatchUserNotificationAndEmail({
        uid,
        recipientEmail: cleanEmail,
        title: 'Welcome to Bingwa Data Solutions!',
        message: `Your account (${safeDisplayName}) has been created and verified successfully.`,
        type: 'success',
        category: 'account_created',
        badge: 'ACCOUNT READY',
        cardTheme: 'emerald',
        details: [
          { label: 'Account ID', value: newProfile.internalId },
          { label: 'Login Email', value: cleanEmail },
          { label: 'Account Type', value: accountIntent === 'store_owner' ? 'Store Owner' : 'Customer' },
        ],
        ctaLabel: 'Open Account',
        ctaUrl: OFFICIAL_EMAIL_BUTTON_URL,
      }).catch(() => {});

      return send(201, {
        success: true,
        uid,
        user: newProfile,
        sessionToken,
      });
    }

    // 1-otp. Send 6-Digit Email OTP (Account Verification, Login Verification, Forgot Password)
    if (pathname === '/api/v1/auth/otp/send' && req.method === 'POST') {
      const body = await parseBody(req);
      const rawPurpose = String(body?.purpose || '').trim() as OtpPurpose;
      if (!['signup_verify', 'login_verify', 'password_reset'].includes(rawPurpose)) {
        return send(400, { success: false, message: 'Invalid OTP purpose specified.' });
      }
      const cleanEmail = String(body?.email || '').trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return send(400, { success: false, code: 'INVALID_EMAIL', message: 'Please enter a valid email address.' });
      }

      let resolvedUid: string | null = null;
      let recipientName: string | null = body?.name ? String(body.name).trim().slice(0, 80) : null;

      if (rawPurpose === 'signup_verify') {
        const emailConflict = checkGlobalEmailConflict(getSqliteDb(), cleanEmail);
        if (emailConflict.conflict) {
          return send(409, {
            success: false,
            code: 'EMAIL_IN_USE',
            message:
              emailConflict.reason ||
              'This email address is already linked to an active account or store. Please use a different email.',
          });
        }
      }

      if (rawPurpose === 'password_reset') {
        const db = getSqliteDb();
        const userRow = db
          .prepare('SELECT uid, email, display_name, status FROM users WHERE LOWER(email) = ? OR LOWER(auth_email) = ? LIMIT 1')
          .get(cleanEmail, cleanEmail) as { uid?: string; display_name?: string; status?: string } | undefined;
        if (userRow?.uid) {
          resolvedUid = userRow.uid;
          if (!recipientName && userRow.display_name) recipientName = userRow.display_name;
        } else {
          const fbCheck = await checkFirebaseUserByEmailIfConfigured(cleanEmail).catch(() => null);
          if (fbCheck?.exists && fbCheck.uid) {
            resolvedUid = fbCheck.uid;
          } else {
            return send(404, {
              success: false,
              code: 'ACCOUNT_NOT_FOUND',
              message: 'No registered account was found with this email address.',
            });
          }
        }
      } else if (rawPurpose === 'login_verify') {
        if (!firebaseToken) {
          return send(401, { success: false, message: 'Authentication required to dispatch login OTP.' });
        }
        const caller = await requireCaller(firebaseToken);
        resolvedUid = caller.uid;
        if (!recipientName) recipientName = caller.name || null;
      }

      const otpRes = await createAndSendEmailOtp({
        email: cleanEmail,
        purpose: rawPurpose,
        uid: resolvedUid,
        recipientName,
        ttlMinutes: 10,
      });
      if (!otpRes.ok) {
        return send(otpRes.status, {
          success: false,
          code: otpRes.code,
          message: otpRes.message,
        });
      }
      return send(200, {
        success: true,
        otpId: otpRes.otpId,
        maskedEmail: otpRes.maskedEmail,
        expiresInSeconds: otpRes.expiresInSeconds,
        senderEmail: rawPurpose === 'password_reset' ? undefined : SYSTEM_SENDER_EMAIL,
        message:
          rawPurpose === 'password_reset'
            ? `Check your email (${cleanEmail}) for a verification code.`
            : `A 6-digit verification code has been sent from ${SYSTEM_SENDER_EMAIL} to ${otpRes.maskedEmail}.`,
      });
    }

    // 1-otp-verify. Verify 6-Digit Email OTP
    if (pathname === '/api/v1/auth/otp/verify' && req.method === 'POST') {
      const body = await parseBody(req);
      const rawPurpose = String(body?.purpose || '').trim() as OtpPurpose;
      if (!['signup_verify', 'password_reset', 'login_verify'].includes(rawPurpose)) {
        return send(400, { success: false, message: 'Invalid OTP purpose specified.' });
      }
      const cleanEmail = String(body?.email || '').trim().toLowerCase();
      const code = String(body?.code || '').trim();
      const verified = verifyEmailOtpCode({
        email: cleanEmail,
        purpose: rawPurpose,
        code,
        consume: rawPurpose !== 'password_reset',
      });
      if (!verified.ok) {
        return send(verified.status, {
          success: false,
          code: verified.code,
          message: verified.message,
        });
      }
      const verificationToken = issueSignedActionToken(
        rawPurpose === 'signup_verify' ? 'signup_verify' : 'otp_verified',
        { email: verified.email, uid: verified.uid || null },
        1800
      );
      return send(200, {
        success: true,
        email: verified.email,
        verificationToken,
        message: '6-digit email verification code confirmed successfully!',
      });
    }

    // 1-login-initiate. Verify Login Credentials (Password or Firebase Token) and Dispatch 6-Digit Login OTP Card
    if (pathname === '/api/v1/auth/login-initiate' && req.method === 'POST') {
      const body = await parseBody(req);
      const firebaseIdTokenBody = typeof body?.firebaseIdToken === 'string' ? body.firebaseIdToken.trim() : '';
      let resolvedUid = '';
      let resolvedEmail = '';
      let resolvedAuthEmail = '';
      let resolvedDisplayName: string | undefined;
      let resolvedPhotoUrl: string | null = null;
      let resolvedProvider = 'password';

      if (firebaseIdTokenBody) {
        try {
          const verifiedFb = await verifyFirebaseIdToken(firebaseIdTokenBody);
          resolvedUid = verifiedFb.uid;
          resolvedEmail = String(verifiedFb.email || '').trim().toLowerCase();
          resolvedAuthEmail = resolvedEmail;
          resolvedDisplayName = verifiedFb.name;
          resolvedPhotoUrl = verifiedFb.picture || null;
          resolvedProvider = verifiedFb.signInProvider || 'google.com';
          if (!resolvedEmail) {
            return send(400, { success: false, message: 'Signed-in account does not have an email address.' });
          }
          const delSnap = await dbGetDoc('deleted_accounts', resolvedUid, null, { system: true });
          if (delSnap.exists && !isSuperAdminTokenUser({ uid: resolvedUid, email: resolvedEmail, emailVerified: true })) {
            return send(403, { success: false, code: 'ACCOUNT_DELETED', message: 'This account has been deactivated or deleted.' });
          }
          const existingSnap = await dbGetDoc('users', resolvedUid, null, { system: true });
          if (existingSnap.exists && existingSnap.data) {
            if (existingSnap.data.status === 'suspended' && !isSuperAdminTokenUser({ uid: resolvedUid, email: resolvedEmail, emailVerified: true })) {
              return send(403, { success: false, code: 'ACCOUNT_SUSPENDED', message: 'This account has been suspended.' });
            }
            if (existingSnap.data.status === 'rejected' && !isSuperAdminTokenUser({ uid: resolvedUid, email: resolvedEmail, emailVerified: true })) {
              return send(403, { success: false, code: 'ACCOUNT_REJECTED', message: 'Access to this account has been declined.' });
            }
            if (existingSnap.data.email) {
              resolvedEmail = String(existingSnap.data.email).trim().toLowerCase();
            }
          }
        } catch (err: any) {
          return send(401, { success: false, message: err?.message || 'Unable to verify Google/Firebase credentials.' });
        }
      } else {
        const cleanEmail = String(body?.email || '').trim().toLowerCase();
        const password = typeof body?.password === 'string' ? body.password : '';
        if (!cleanEmail || !cleanEmail.includes('@') || cleanEmail.length > 128) {
          return send(400, { success: false, code: 'INVALID_EMAIL', message: 'Please enter a valid email address.' });
        }
        if (!password || password.length > 256) {
          return send(400, { success: false, code: 'INVALID_PASSWORD', message: 'Please enter your password.' });
        }

        const rateKey = `${getClientIpAddress(req)}|${cleanEmail}`;
        if (isLoginRateLimited(rateKey)) {
          return send(429, {
            success: false,
            code: 'TOO_MANY_ATTEMPTS',
            message: 'Too many login attempts. Please wait a few minutes and try again.',
          });
        }

        const sqliteCheck = verifySqliteLoginCredentials(cleanEmail, password);
        if (sqliteCheck.ok) {
          resolvedUid = sqliteCheck.uid;
          resolvedEmail = sqliteCheck.email;
          resolvedAuthEmail = sqliteCheck.authEmail;
          clearLoginFailures(rateKey);
        } else {
          if (sqliteCheck.code === 'EMAIL_OVERWRITTEN') {
            return send(403, {
              success: false,
              code: 'EMAIL_OVERWRITTEN',
              message: 'EMAIL_OVERWRITTEN: This email address has been replaced on your account. Please log in with your updated email.',
            });
          }
          if (sqliteCheck.code === 'ACCOUNT_DELETED') {
            return send(403, { success: false, code: 'ACCOUNT_DELETED', message: 'This account has been deactivated or deleted.' });
          }
          if (sqliteCheck.code === 'ACCOUNT_SUSPENDED') {
            return send(403, { success: false, code: 'ACCOUNT_SUSPENDED', message: 'This account has been suspended.' });
          }
          if (sqliteCheck.code === 'ACCOUNT_REJECTED') {
            return send(403, { success: false, code: 'ACCOUNT_REJECTED', message: 'Access to this account has been declined.' });
          }

          const targetEmailForFb = sqliteCheck.authEmail || cleanEmail;
          const fbRest = await verifyWithFirebaseIdentityToolkit(targetEmailForFb, password);
          if (!fbRest.ok) {
            recordLoginFailure(rateKey);
            if (fbRest.code === 'USER_NOT_FOUND' && !sqliteCheck.uid) {
              return send(404, {
                success: false,
                code: 'ACCOUNT_NOT_FOUND_OR_DELETED',
                message: 'ACCOUNT_NOT_FOUND_OR_DELETED: No account exists for this email yet. Please create a new account.',
              });
            }
            if (fbRest.code === 'USER_DISABLED') {
              return send(403, { success: false, code: 'USER_DISABLED', message: 'This account has been disabled.' });
            }
            return send(401, {
              success: false,
              code: 'INVALID_CREDENTIALS',
              message: 'Invalid email or password. Please verify your credentials and try again.',
            });
          }

          const delCheck = await dbGetDoc('deleted_accounts', fbRest.uid, null, { system: true });
          if (delCheck.exists && !isSuperAdminTokenUser({ uid: fbRest.uid, email: fbRest.email, emailVerified: true })) {
            return send(403, { success: false, code: 'ACCOUNT_DELETED', message: 'This account has been deactivated or deleted.' });
          }

          resolvedUid = fbRest.uid;
          const existingSnap = await dbGetDoc('users', resolvedUid, null, { system: true });
          const dbEmail = existingSnap.data?.email ? String(existingSnap.data.email).trim().toLowerCase() : '';
          resolvedEmail = dbEmail || cleanEmail;
          resolvedAuthEmail = fbRest.email || targetEmailForFb;
          resolvedDisplayName = fbRest.displayName;
          upsertUserCredentialInSqlite({
            uid: resolvedUid,
            email: resolvedEmail,
            authEmail: resolvedAuthEmail,
            password,
          });
          clearLoginFailures(rateKey);
        }
      }

      const profile = await ensureUserProfileForAuth({
        uid: resolvedUid,
        email: resolvedEmail,
        authEmail: resolvedAuthEmail,
        displayName: resolvedDisplayName,
        authProvider: resolvedProvider,
        photoURL: resolvedPhotoUrl,
      });

      const otpTargetEmail = String(profile.email || resolvedEmail).trim().toLowerCase();
      const otpDispatch = await createAndSendEmailOtp({
        email: otpTargetEmail,
        purpose: 'login_verify',
        uid: resolvedUid,
        recipientName: profile.displayName || resolvedDisplayName || null,
        ttlMinutes: 10,
      });

      if (!otpDispatch.ok) {
        return send(otpDispatch.status, {
          success: false,
          code: otpDispatch.code,
          message: otpDispatch.message,
        });
      }

      const challengeToken = issueSignedActionToken(
        'login_challenge',
        { uid: resolvedUid, email: otpTargetEmail },
        600
      );

      return send(200, {
        success: true,
        otpRequired: true,
        challengeToken,
        maskedEmail: otpDispatch.maskedEmail,
        expiresInSeconds: otpDispatch.expiresInSeconds,
        senderEmail: SYSTEM_SENDER_EMAIL,
        message: `A 6-digit login verification code was sent from ${SYSTEM_SENDER_EMAIL} to ${otpDispatch.maskedEmail}.`,
      });
    }

    // 1-login-verify. Verify 6-Digit Login OTP and Issue Full Session Token
    if (pathname === '/api/v1/auth/login-verify' && req.method === 'POST') {
      const body = await parseBody(req);
      const challengeToken = String(body?.challengeToken || '').trim();
      const code = String(body?.code || '').trim();
      const claims = verifySignedActionToken(challengeToken, 'login_challenge');
      if (!claims || !claims.uid || !claims.email) {
        return send(401, {
          success: false,
          code: 'CHALLENGE_EXPIRED',
          message: 'Your login verification session expired. Please sign in again.',
        });
      }

      const otpRes = verifyEmailOtpCode({
        email: String(claims.email),
        purpose: 'login_verify',
        code,
        consume: true,
      });
      if (!otpRes.ok) {
        return send(otpRes.status, {
          success: false,
          code: otpRes.code,
          message: otpRes.message,
        });
      }

      const finalProfile = await ensureUserProfileForAuth({
        uid: String(claims.uid),
        email: String(claims.email),
      });

      const sessionToken = issueLocalSessionToken({
        uid: String(claims.uid),
        email: String(finalProfile.email || claims.email),
        emailVerified: true,
        name: finalProfile.displayName,
        picture: finalProfile.photoURL,
        signInProvider: finalProfile.authProvider || 'password',
      });

      await dispatchUserNotificationAndEmail({
        uid: String(claims.uid),
        recipientEmail: String(finalProfile.email || claims.email),
        title: 'New Sign-In Confirmed',
        message: `Your account was signed in successfully after 6-digit email OTP verification on ${new Date().toLocaleString('en-KE')}.`,
        type: 'info',
        category: 'login_confirmed',
        badge: 'LOGIN APPROVED',
        cardTheme: 'indigo',
        details: [
          { label: 'Account Email', value: maskEmailAddress(String(finalProfile.email || claims.email)) },
          { label: 'Verification', value: '6-Digit Email OTP Verified' },
        ],
      }).catch(() => {});

      return send(200, {
        success: true,
        user: finalProfile,
        sessionToken,
      });
    }

    // 1-forgot-password. Reset Password via Verified 6-Digit Email OTP
    if (pathname === '/api/v1/auth/forgot-password/reset' && req.method === 'POST') {
      const body = await parseBody(req);
      const cleanEmail = String(body?.email || '').trim().toLowerCase();
      const code = String(body?.code || '').trim();
      const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : '';

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return send(400, { success: false, message: 'Please enter a valid email address.' });
      }
      const pwdCheck = validateHarshPassword(newPassword);
      if (!pwdCheck.valid) {
        return send(400, { success: false, message: pwdCheck.error || 'Password does not meet security policy requirements.' });
      }

      const otpCheck = verifyEmailOtpCode({
        email: cleanEmail,
        purpose: 'password_reset',
        code,
        consume: true,
      });
      if (!otpCheck.ok) {
        return send(otpCheck.status, {
          success: false,
          code: otpCheck.code,
          message: otpCheck.message,
        });
      }

      const db = getSqliteDb();
      const userRow = db
        .prepare('SELECT uid, email, auth_email, display_name FROM users WHERE LOWER(email) = ? OR LOWER(auth_email) = ? LIMIT 1')
        .get(cleanEmail, cleanEmail) as { uid?: string; email?: string; auth_email?: string; display_name?: string } | undefined;

      let targetUid = userRow?.uid || otpCheck.uid || '';
      let targetAuthEmail = userRow?.auth_email || userRow?.email || cleanEmail;

      if (!targetUid) {
        const fbCheck = await checkFirebaseUserByEmailIfConfigured(cleanEmail).catch(() => null);
        if (fbCheck?.exists && fbCheck.uid) {
          targetUid = fbCheck.uid;
        }
      }

      if (!targetUid) {
        return send(404, { success: false, message: 'Account not found for password reset.' });
      }

      upsertUserCredentialInSqlite({
        uid: targetUid,
        email: userRow?.email || cleanEmail,
        authEmail: targetAuthEmail,
        password: newPassword,
      });

      const fbPwdUpdate = await updateFirebasePasswordIfConfigured({
        uid: targetUid,
        email: targetAuthEmail,
        newPassword,
      });

      await dispatchUserNotificationAndEmail({
        uid: targetUid,
        recipientEmail: userRow?.email || cleanEmail,
        title: 'Password Successfully Updated',
        message: 'Your Bingwa Data Solutions account password was reset using your 6-digit OTP security verification code.',
        type: 'success',
        category: 'password_reset_complete',
        badge: 'SECURITY UPDATE',
        cardTheme: 'sky',
        details: [
          { label: 'Account', value: maskEmailAddress(cleanEmail) },
          { label: 'Time', value: new Date().toLocaleString('en-KE') },
        ],
      }).catch(() => {});

      return send(200, {
        success: true,
        firebaseSynced: fbPwdUpdate.updated,
        message: 'Your password has been reset successfully! You can now sign in with your new password.',
      });
    }

    // 1-notifications. User Notification Center & Read Status API
    if (pathname === '/api/v1/notifications' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      enforceExpiredStoreSubscriptions();
      const db = getSqliteDb();
      const allRows = db
        .prepare('SELECT id, user_id, is_read, created_at, data_json FROM notifications ORDER BY created_at DESC LIMIT 120')
        .all() as Array<{ id: string; user_id: string | null; is_read: number; created_at: string; data_json: string }>;

      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const filtered: Array<Record<string, any>> = [];
      for (const row of allRows) {
        try {
          const parsed = JSON.parse(row.data_json || '{}');
          const rowEmail = parsed?.recipientEmail ? String(parsed.recipientEmail).trim().toLowerCase() : '';
          const belongsToCaller =
            (row.user_id && row.user_id === caller.uid) ||
            (callerEmail && rowEmail && rowEmail === callerEmail);
          if (belongsToCaller) {
            filtered.push({
              ...parsed,
              id: row.id,
              isRead: Boolean(row.is_read || parsed.isRead),
              createdAt: parsed.createdAt || row.created_at,
            });
          }
        } catch {}
      }

      const unreadCount = filtered.filter((n) => !n.isRead).length;
      return send(200, {
        success: true,
        unreadCount,
        notifications: filtered.slice(0, 60),
      });
    }

    if (pathname === '/api/v1/notifications/read-all' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const db = getSqliteDb();
      const allRows = db
        .prepare('SELECT id, user_id, data_json FROM notifications WHERE is_read = 0')
        .all() as Array<{ id: string; user_id: string | null; data_json: string }>;
      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const updateStmt = db.prepare('UPDATE notifications SET is_read = 1, data_json = ? WHERE id = ?');
      let updated = 0;
      for (const row of allRows) {
        try {
          const parsed = JSON.parse(row.data_json || '{}');
          const rowEmail = parsed?.recipientEmail ? String(parsed.recipientEmail).trim().toLowerCase() : '';
          if ((row.user_id && row.user_id === caller.uid) || (callerEmail && rowEmail === callerEmail)) {
            parsed.isRead = true;
            updateStmt.run(JSON.stringify(parsed), row.id);
            updated += 1;
          }
        } catch {}
      }
      return send(200, { success: true, updated });
    }

    if (pathname.startsWith('/api/v1/notifications/') && pathname.endsWith('/read') && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const notifId = decodeURIComponent(
        pathname.replace('/api/v1/notifications/', '').replace(/\/read$/, '').trim()
      );
      const db = getSqliteDb();
      const row = db
        .prepare('SELECT id, user_id, data_json FROM notifications WHERE id = ? LIMIT 1')
        .get(notifId) as { id: string; user_id: string | null; data_json: string } | undefined;
      if (!row) {
        return send(404, { success: false, message: 'Notification not found.' });
      }
      const parsed = JSON.parse(row.data_json || '{}');
      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const rowEmail = parsed?.recipientEmail ? String(parsed.recipientEmail).trim().toLowerCase() : '';
      if (row.user_id !== caller.uid && !(callerEmail && rowEmail === callerEmail) && !caller.isAdmin) {
        return send(403, { success: false, message: 'Not authorized to update this notification.' });
      }
      parsed.isRead = true;
      db.prepare('UPDATE notifications SET is_read = 1, data_json = ? WHERE id = ?').run(JSON.stringify(parsed), notifId);
      return send(200, { success: true, id: notifId });
    }

    if (pathname === '/api/v1/notifications' && req.method === 'DELETE') {
      const caller = await requireCaller(firebaseToken);
      const db = getSqliteDb();
      const allRows = db
        .prepare('SELECT id, user_id, data_json FROM notifications')
        .all() as Array<{ id: string; user_id: string | null; data_json: string }>;
      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const delStmt = db.prepare('DELETE FROM notifications WHERE id = ?');
      let deleted = 0;
      for (const row of allRows) {
        try {
          const parsed = JSON.parse(row.data_json || '{}');
          const rowEmail = parsed?.recipientEmail ? String(parsed.recipientEmail).trim().toLowerCase() : '';
          if ((row.user_id && row.user_id === caller.uid) || (callerEmail && rowEmail && rowEmail === callerEmail)) {
            delStmt.run(row.id);
            deleted += 1;
          }
        } catch {}
      }
      return send(200, { success: true, deleted });
    }

    if (pathname.startsWith('/api/v1/notifications/') && req.method === 'DELETE') {
      const caller = await requireCaller(firebaseToken);
      const notifId = decodeURIComponent(pathname.replace('/api/v1/notifications/', '').trim());
      if (!notifId || notifId.includes('/')) {
        return send(400, { success: false, message: 'Invalid notification ID.' });
      }
      const db = getSqliteDb();
      const row = db
        .prepare('SELECT id, user_id, data_json FROM notifications WHERE id = ? LIMIT 1')
        .get(notifId) as { id: string; user_id: string | null; data_json: string } | undefined;
      if (!row) {
        return send(404, { success: false, message: 'Notification not found.' });
      }
      let parsed: Record<string, any> = {};
      try {
        parsed = JSON.parse(row.data_json || '{}');
      } catch {}
      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const rowEmail = parsed?.recipientEmail ? String(parsed.recipientEmail).trim().toLowerCase() : '';
      if (row.user_id !== caller.uid && !(callerEmail && rowEmail === callerEmail) && !caller.isAdmin) {
        return send(403, { success: false, message: 'Not authorized to delete this notification.' });
      }
      db.prepare('DELETE FROM notifications WHERE id = ?').run(notifId);
      return send(200, { success: true, deletedId: notifId });
    }

    // 1-store-docs-email. Send Official Store Details, License PDF, Receipt PDF & QR PNG to Owner Email
    if (pathname.startsWith('/api/v1/stores/') && pathname.endsWith('/send-documents-email') && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const storeIdOrSlug = decodeURIComponent(
        pathname.replace('/api/v1/stores/', '').replace(/\/send-documents-email$/, '').trim()
      );
      let storeSnap = await dbGetDoc('stores', storeIdOrSlug, null, { system: true });
      if (!storeSnap.exists) {
        const bySlug = await dbQueryCollection(
          'stores',
          { filters: [{ field: 'slug', op: '==', value: storeIdOrSlug.toLowerCase() }], limitCount: 1 },
          null,
          { system: true }
        );
        if (bySlug.length > 0) {
          storeSnap = { exists: true, id: bySlug[0].id, data: bySlug[0].data };
        }
      }
      if (!storeSnap.exists || !storeSnap.data) {
        return send(404, { success: false, message: 'Store not found.' });
      }
      const st = storeSnap.data;
      if (!caller.isAdmin && st.ownerUid !== caller.uid && String(st.ownerEmail || '').toLowerCase() !== (caller.email || '')) {
        return send(403, { success: false, message: 'Not authorized to send store documents for this store.' });
      }

      const body = await parseBody(req);
      const targetOverride = body?.recipientEmail ? String(body.recipientEmail).trim().toLowerCase() : '';
      const primaryRecipient = targetOverride || String(st.ownerEmail || st.contactEmail || caller.email || '').trim().toLowerCase();
      if (!primaryRecipient || !primaryRecipient.includes('@')) {
        return send(400, { success: false, message: 'No valid recipient email address found for this store.' });
      }

      const attachments = parseEmailAttachmentsFromBody(body?.attachments);
      const sub = st.subscription || {};
      const actDate = sub.activatedAt ? new Date(sub.activatedAt).toLocaleDateString('en-KE') : new Date().toLocaleDateString('en-KE');
      const expDate = sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString('en-KE') : 'Active';
      const storeUrl = 'https://vidzikodatahub.co.ke';
      const licenseUrl = 'https://vidzikodatahub.co.ke';

      const rendered = buildStoreDocumentsEmailHtml({
        storeName: String(st.name || 'My Store'),
        storeNumber: String(st.storeNumber || `STORE-${storeSnap.id.slice(0, 6).toUpperCase()}`),
        ownerName: String(st.ownerName || caller.name || st.name || 'Store Owner'),
        ownerEmail: String(st.ownerEmail || primaryRecipient),
        contactPhone: String(st.contactPhone || 'N/A'),
        contactEmail: String(st.contactEmail || st.ownerEmail || primaryRecipient),
        planName: String(sub.planName || sub.plan || 'Store Plan'),
        amount: Number(sub.monthlyFee ?? sub.amount ?? sub.price ?? 0),
        activationDate: actDate,
        expiryDate: expDate,
        storeUrl,
        licenseUrl,
        attachmentNames: attachments.map((a) => a.filename),
      });

      const recipients = Array.from(
        new Set(
          [
            primaryRecipient,
            !targetOverride && st.contactEmail ? String(st.contactEmail).trim().toLowerCase() : '',
          ].filter((e) => e && e.includes('@'))
        )
      );

      let anySent = false;
      let lastError: string | undefined;
      for (const toEmail of recipients) {
        const resEmail = await sendSystemEmail({
          to: toEmail,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          category: 'store_documents',
          attachments,
        });
        if (resEmail.ok) anySent = true;
        else if (resEmail.error) lastError = resEmail.error;
      }

      await dbUpdateDoc(
        'stores',
        storeSnap.id,
        {
          lastNotificationEmailResentAt: new Date().toISOString(),
          updatedAt: { __serverTimestamp: true },
        },
        null,
        { system: true }
      ).catch(() => {});

      await dispatchUserNotificationAndEmail({
        uid: st.ownerUid ? String(st.ownerUid) : caller.uid,
        recipientEmail: null,
        sendEmail: false,
        title: `Store Documents Delivered: ${st.name}`,
        message: anySent
          ? `Your official Store Details PDF, License Certificate, Payment Receipt & QR Code were emailed from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(primaryRecipient)}.`
          : `Store documents recorded. Email delivery note: ${lastError || 'Check SMTP configuration in Admin Hub'}.`,
        type: anySent ? 'success' : 'warning',
        category: 'store_documents_emailed',
        badge: 'STORE DOCUMENTS',
        cardTheme: anySent ? 'emerald' : 'amber',
        details: [
          { label: 'Store ID', value: String(st.storeNumber || storeSnap.id) },
          { label: 'Attachments', value: `${attachments.length} Official File(s)` },
          { label: 'Sent To', value: maskEmailAddress(primaryRecipient) },
        ],
      }).catch(() => {});

      return send(anySent ? 200 : 200, {
        success: anySent,
        emailSent: anySent,
        recipients: recipients.map(maskEmailAddress),
        attachmentsCount: attachments.length,
        message: anySent
          ? `Official store details & ${attachments.length} document attachment(s) sent from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(primaryRecipient)}!`
          : lastError || `Could not send email from ${SYSTEM_SENDER_EMAIL}. Check SMTP password settings.`,
      });
    }

    // 1-account-resend-email. Resend Full Account Details & Attached PDFs to User Email
    if (pathname === '/api/v1/account/resend-details-email' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const targetUid =
        caller.isAdmin && body?.targetUid ? String(body.targetUid).trim() : String(caller.uid || '').trim();
      if (!targetUid) {
        return send(401, { success: false, message: 'Authenticated user ID required.' });
      }

      const db = getSqliteDb();
      const userSnap = await dbGetDoc('users', targetUid, null, { system: true });
      const uData = userSnap.data || {};
      const targetEmail = String(
        (caller.isAdmin && body?.recipientEmail ? body.recipientEmail : '') ||
          body?.recipientEmail ||
          uData.email ||
          (targetUid === caller.uid ? caller.email : '') ||
          ''
      )
        .trim()
        .toLowerCase();

      if (!targetEmail || !targetEmail.includes('@')) {
        return send(400, { success: false, message: 'No valid email address found on this account.' });
      }

      const attachments = parseEmailAttachmentsFromBody(body?.attachments);

      const ordCountRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM orders WHERE user_id = ? AND LOWER(status) = 'completed'")
        .get(targetUid) as { cnt?: number } | undefined;
      const totalOrders = Number(ordCountRow?.cnt || 0);

      const walletRow = db
        .prepare('SELECT available_balance, total_credited, total_withdrawn, data_json FROM store_wallets WHERE uid = ? LIMIT 1')
        .get(targetUid) as
        | { available_balance?: number; total_credited?: number; total_withdrawn?: number; data_json?: string }
        | undefined;
      let wData: Record<string, any> = {};
      if (walletRow?.data_json) {
        try {
          wData = JSON.parse(walletRow.data_json);
        } catch {}
      }
      const walletAvailable = Number(wData.availableBalance ?? walletRow?.available_balance ?? 0);
      const walletCredited = Number(wData.totalCredited ?? walletRow?.total_credited ?? 0);
      const walletWithdrawn = Number(wData.totalWithdrawn ?? walletRow?.total_withdrawn ?? 0);

      const storeRow = db
        .prepare('SELECT id, slug, name, store_number, data_json FROM stores WHERE owner_uid = ? OR LOWER(owner_email) = LOWER(?) LIMIT 1')
        .get(targetUid, targetEmail) as
        | { id: string; slug: string; name: string; store_number: string | null; data_json: string }
        | undefined;
      const siteOrigin = OFFICIAL_EMAIL_BUTTON_URL;

      let storeInfo: Parameters<typeof buildAccountDetailsEmailHtml>[0]['storeInfo'] = null;
      if (storeRow) {
        let sData: Record<string, any> = {};
        try {
          sData = JSON.parse(storeRow.data_json || '{}');
        } catch {}
        const sub = sData.subscription || {};
        storeInfo = {
          storeName: String(storeRow.name || sData.name || 'My Store'),
          storeNumber: String(storeRow.store_number || sData.storeNumber || `STORE-${storeRow.id.slice(0, 6).toUpperCase()}`),
          storeUrl: OFFICIAL_EMAIL_BUTTON_URL,
          planName: String(sub.planName || sub.plan || 'Store Plan'),
          status: String(sub.status || (sData.active === false ? 'suspended' : 'active')).toUpperCase(),
          expiresAt: sub.expiresAt ? new Date(sub.expiresAt).toLocaleDateString('en-KE') : 'Active',
        };
      }

      const fullName = String(
        uData.displayName || (targetUid === caller.uid ? caller.name : '') || targetEmail.split('@')[0]
      );
      const rendered = buildAccountDetailsEmailHtml({
        fullName,
        email: targetEmail,
        phone: String(uData.phone || 'Not set'),
        uid: targetUid,
        role: String(uData.role || 'user'),
        status: String(uData.status || 'approved'),
        totalOrders,
        walletAvailable,
        walletCredited,
        walletWithdrawn,
        storeInfo,
        portalUrl: siteOrigin,
        attachmentNames: attachments.map((a) => a.filename),
      });

      const emailRes = await sendSystemEmail({
        to: targetEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        category: 'account_details_resend',
        attachments,
      });

      await dispatchUserNotificationAndEmail({
        uid: targetUid,
        recipientEmail: null,
        sendEmail: false,
        title: 'Account Details & PDFs Sent',
        message: emailRes.ok
          ? `Your account summary & ${attachments.length} PDF attachment(s) were sent from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(targetEmail)}.`
          : `Account resend attempted. Email note: ${emailRes.error || 'SMTP configuration issue'}.`,
        type: emailRes.ok ? 'success' : 'warning',
        category: 'account_details_resend',
        badge: 'ACCOUNT SUMMARY',
        cardTheme: emailRes.ok ? 'emerald' : 'amber',
        details: [
          { label: 'Recipient', value: maskEmailAddress(targetEmail) },
          { label: 'Attachments', value: `${attachments.length} File(s)` },
        ],
      }).catch(() => {});

      return send(200, {
        success: emailRes.ok,
        emailSent: emailRes.ok,
        recipient: maskEmailAddress(targetEmail),
        attachmentsCount: attachments.length,
        message: emailRes.ok
          ? `Account details & ${attachments.length} PDF file(s) sent from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(targetEmail)}!`
          : emailRes.error || `Could not send email from ${SYSTEM_SENDER_EMAIL}.`,
      });
    }

    // 1-self-change-otp. Send OTP for Self-Service Email, Phone, or Store Name Change (Zero Admin Approval Needed)
    if (pathname === '/api/v1/account/change-contact/send-otp' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.uid) {
        return send(401, { success: false, message: 'Sign in required.' });
      }
      const body = await parseBody(req);
      const changeType = String(body?.type || '').trim().toLowerCase();
      if (changeType !== 'email' && changeType !== 'phone' && changeType !== 'store_name') {
        return send(400, { success: false, message: 'Change type must be email, phone, or store_name.' });
      }

      const db = getSqliteDb();
      const userSnap = await dbGetDoc('users', caller.uid, null, { system: true });
      const uData = userSnap.data || {};
      const currentEmail = String(uData.email || caller.email || '').trim().toLowerCase();
      const currentPhone = String(uData.phone || '').trim();
      const recipientName = String(uData.displayName || caller.name || currentEmail.split('@')[0] || 'Account Holder');

      if (changeType === 'email') {
        const newEmail = String(body?.newEmail || '').trim().toLowerCase();
        const confirmEmail = String(body?.confirmEmail || '').trim().toLowerCase();
        if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
          return send(400, { success: false, code: 'INVALID_EMAIL', message: 'Please enter a valid new email address.' });
        }
        if (confirmEmail && newEmail !== confirmEmail) {
          return send(400, { success: false, code: 'EMAIL_MISMATCH', message: 'New email and confirm email do not match.' });
        }
        if (currentEmail && newEmail === currentEmail) {
          return send(400, { success: false, code: 'SAME_EMAIL', message: 'The new email matches your current login email.' });
        }

        const emailConflict = checkGlobalEmailConflict(db, newEmail, {
          excludeUid: caller.uid,
          excludeOwnStoresForUid: caller.uid,
        });
        if (emailConflict.conflict) {
          return send(409, {
            success: false,
            code: 'EMAIL_IN_USE',
            message: emailConflict.reason || 'This email address is already registered to another active account or store.',
          });
        }

        const fbExisting = await checkFirebaseUserByEmailIfConfigured(newEmail).catch(() => null);
        if (fbExisting?.exists && fbExisting.uid && fbExisting.uid !== caller.uid) {
          const isDeletedHolder = Boolean(
            db.prepare('SELECT uid FROM deleted_accounts WHERE uid = ? LIMIT 1').get(fbExisting.uid)
          );
          const hasSqliteUser = Boolean(
            db.prepare('SELECT uid FROM users WHERE uid = ? LIMIT 1').get(fbExisting.uid)
          );
          if (!isDeletedHolder && hasSqliteUser) {
            return send(409, { success: false, code: 'EMAIL_IN_USE', message: 'This email address is already used by another account.' });
          }
        }

        const otpRes = await createAndSendEmailOtp({
          email: newEmail,
          purpose: 'email_change_verify',
          uid: caller.uid,
          recipientName,
          ttlMinutes: 10,
        });
        if (!otpRes.ok) {
          return send(otpRes.status, { success: false, code: otpRes.code, message: otpRes.message });
        }

        return send(200, {
          success: true,
          type: 'email',
          targetEmail: newEmail,
          maskedEmail: otpRes.maskedEmail,
          expiresInSeconds: otpRes.expiresInSeconds,
          message: `A 6-digit verification code has been sent to ${newEmail}. Enter it below to confirm and replace your login email.`,
        });
      }

      if (changeType === 'store_name') {
        const storeId = String(body?.storeId || '').trim();
        const newStoreName = validateSafePlainText(body?.newStoreName, 'New store name', {
          required: true,
          minLength: 2,
          maxLength: 120,
        }).trim();

        if (!storeId) {
          return send(400, { success: false, message: 'Store ID is required to change store name.' });
        }

        let currentName = '';
        let otpTargetEmail = currentEmail;

        if (storeId === 'main_hub') {
          if (!caller.isSuperAdmin && !caller.hasPermission('manage_site_content')) {
            return send(403, { success: false, message: 'Only Super Admin or authorized hub managers can rename the main platform.' });
          }
          const siteSnap = await dbGetDoc('site_settings', 'main', null, { system: true });
          currentName = String(siteSnap.data?.title || 'Bingwa Data Solutions').trim();
        } else {
          const storeSnap = await dbGetDoc('stores', storeId, null, { system: true });
          if (!storeSnap.exists || !storeSnap.data) {
            return send(404, { success: false, message: 'Store not found.' });
          }
          const st = storeSnap.data;
          const isStaffEditor =
            Array.isArray(st.staff) &&
            st.staff.some(
              (m: any) =>
                m &&
                ((m.id && m.id === caller.uid) ||
                  (caller.email && m.email && String(m.email).toLowerCase() === caller.email))
            );
          const canManageStore =
            caller.isAdmin ||
            st.ownerUid === caller.uid ||
            (caller.email && String(st.ownerEmail || '').toLowerCase() === caller.email) ||
            isStaffEditor;

          if (!canManageStore) {
            return send(403, { success: false, message: 'Not authorized to change this store name.' });
          }
          currentName = String(st.name || '').trim();
          if (!otpTargetEmail || !otpTargetEmail.includes('@')) {
            otpTargetEmail = String(st.ownerEmail || st.contactEmail || '').trim().toLowerCase();
          }
        }

        if (currentName && newStoreName.toLowerCase() === currentName.toLowerCase()) {
          return send(400, {
            success: false,
            code: 'SAME_STORE_NAME',
            message: 'The new store name matches your current store name.',
          });
        }

        if (!otpTargetEmail || !otpTargetEmail.includes('@')) {
          return send(400, {
            success: false,
            code: 'NO_EMAIL_FOR_OTP',
            message: 'A valid registered email address is required to receive the verification OTP.',
          });
        }

        const otpRes = await createAndSendEmailOtp({
          email: otpTargetEmail,
          purpose: 'store_name_change_verify',
          uid: caller.uid,
          recipientName,
          ttlMinutes: 10,
        });
        if (!otpRes.ok) {
          return send(otpRes.status, { success: false, code: otpRes.code, message: otpRes.message });
        }

        return send(200, {
          success: true,
          type: 'store_name',
          storeId,
          newStoreName,
          targetEmail: otpTargetEmail,
          maskedEmail: otpRes.maskedEmail,
          expiresInSeconds: otpRes.expiresInSeconds,
          message: `A 6-digit verification code has been sent to ${otpTargetEmail}. Enter it below to update your store name to "${newStoreName}".`,
        });
      }

      // changeType === 'phone'
      const rawNewPhone = validateSafePlainText(body?.newPhone, 'New phone number', {
        required: true,
        maxLength: 25,
      });
      const normNewPhone = normalizeSqlitePhone(rawNewPhone);
      const normCurrentPhone = normalizeSqlitePhone(currentPhone);
      if (!normNewPhone || normNewPhone.length < 9 || normNewPhone.length > 15) {
        return send(400, {
          success: false,
          code: 'INVALID_PHONE',
          message: 'Please enter a valid phone number (e.g. 0712345678 or 254712345678).',
        });
      }
      if (normCurrentPhone && normNewPhone === normCurrentPhone) {
        return send(400, { success: false, code: 'SAME_PHONE', message: 'The new phone number matches your current phone number.' });
      }

      const phoneConflict = checkGlobalPhoneConflict(db, rawNewPhone, {
        excludeUid: caller.uid,
        excludeOwnStoresForUid: caller.uid,
      });
      if (phoneConflict.conflict) {
        return send(409, {
          success: false,
          code: 'PHONE_IN_USE',
          message: phoneConflict.reason || 'This phone number is already registered to another user or store.',
        });
      }

      if (!currentEmail || !currentEmail.includes('@')) {
        return send(400, {
          success: false,
          code: 'NO_EMAIL_FOR_OTP',
          message: 'Your account needs a valid registered email address to receive the confirmation OTP.',
        });
      }

      const otpRes = await createAndSendEmailOtp({
        email: currentEmail,
        purpose: 'phone_change_verify',
        uid: caller.uid,
        recipientName,
        ttlMinutes: 10,
      });
      if (!otpRes.ok) {
        return send(otpRes.status, { success: false, code: otpRes.code, message: otpRes.message });
      }

      return send(200, {
        success: true,
        type: 'phone',
        newPhone: rawNewPhone,
        targetEmail: currentEmail,
        maskedEmail: otpRes.maskedEmail,
        expiresInSeconds: otpRes.expiresInSeconds,
        message: `A 6-digit confirmation code has been sent to ${currentEmail}. Enter it below to save your new phone number.`,
      });
    }

    // 1-self-change-verify. Verify OTP & Immediately Apply Email, Phone, or Store Name Change System-Wide
    if (pathname === '/api/v1/account/change-contact/verify' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.uid) {
        return send(401, { success: false, message: 'Sign in required.' });
      }
      const body = await parseBody(req);
      const changeType = String(body?.type || '').trim().toLowerCase();
      const code = String(body?.code || '').trim();
      if (changeType !== 'email' && changeType !== 'phone' && changeType !== 'store_name') {
        return send(400, { success: false, message: 'Change type must be email, phone, or store_name.' });
      }

      const db = getSqliteDb();
      const userSnap = await dbGetDoc('users', caller.uid, null, { system: true });
      const uData = userSnap.data || {};
      const oldEmail = String(uData.email || caller.email || '').trim().toLowerCase();
      const oldAuthEmail = String(uData.authEmail || '').trim().toLowerCase();
      const oldPhone = String(uData.phone || '').trim();
      const nowTs = isoToTimestampObj(new Date().toISOString());

      if (changeType === 'email') {
        const newEmail = String(body?.newEmail || '').trim().toLowerCase();
        if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
          return send(400, { success: false, message: 'Valid new email address is required.' });
        }

        const verified = verifyEmailOtpCode({
          email: newEmail,
          purpose: 'email_change_verify',
          code,
          consume: true,
        });
        if (!verified.ok) {
          return send(verified.status, { success: false, code: verified.code, message: verified.message });
        }

        const emailConflict = checkGlobalEmailConflict(db, newEmail, {
          excludeUid: caller.uid,
          excludeOwnStoresForUid: caller.uid,
        });
        if (emailConflict.conflict) {
          return send(409, {
            success: false,
            code: 'EMAIL_IN_USE',
            message: emailConflict.reason || 'This email address was just claimed by another active account or store.',
          });
        }

        await dbSetDoc(
          'users',
          caller.uid,
          {
            uid: caller.uid,
            email: newEmail,
            authEmail: newEmail,
            emailVerified: true,
            updatedAt: nowTs,
          },
          true,
          null,
          { system: true }
        );

        updateUserCredentialEmailInSqlite({
          uid: caller.uid,
          email: newEmail,
          authEmail: newEmail,
        });

        // Completely delete previous email references from lookups & OTP logs so old email can never sign into this account and can be reused elsewhere
        if (oldEmail && oldEmail !== newEmail) {
          deleteAccountLookupFromSqlite({ type: 'email', value: oldEmail, uid: caller.uid });
          db.prepare('DELETE FROM email_otps WHERE LOWER(email) = ?').run(oldEmail);
        }
        if (oldAuthEmail && oldAuthEmail !== oldEmail && oldAuthEmail !== newEmail) {
          deleteAccountLookupFromSqlite({ type: 'email', value: oldAuthEmail, uid: caller.uid });
          db.prepare('DELETE FROM email_otps WHERE LOWER(email) = ?').run(oldAuthEmail);
        }
        upsertAccountLookupInSqlite({
          uid: caller.uid,
          email: newEmail,
          authEmail: newEmail,
          phone: uData.phone || null,
        });

        const adminSnap = await dbGetDoc('admins', caller.uid, null, { system: true }).catch(() => null);
        if (adminSnap?.exists) {
          await dbSetDoc('admins', caller.uid, { uid: caller.uid, email: newEmail, updatedAt: nowTs }, true, null, { system: true }).catch(() => {});
        }

        // Replace ownerEmail + matching contactEmail + staff rows across all linked stores
        const storeRows = db
          .prepare('SELECT id, data_json FROM stores WHERE owner_uid = ? OR (LOWER(owner_email) = ? AND ? != \'\')')
          .all(caller.uid, oldEmail, oldEmail) as Array<{ id: string; data_json: string }>;
        let updatedStoresCount = 0;
        for (const row of storeRows) {
          try {
            const sData = JSON.parse(row.data_json || '{}');
            const prevContact = String(sData.contactEmail || '').trim().toLowerCase();
            const updatedStaff = Array.isArray(sData.staff)
              ? sData.staff.map((m: any) =>
                  m && (m.id === caller.uid || (oldEmail && String(m.email || '').toLowerCase() === oldEmail))
                    ? { ...m, email: newEmail }
                    : m
                )
              : sData.staff;
            await dbUpdateDoc(
              'stores',
              row.id,
              {
                ownerEmail: newEmail,
                ...(!prevContact || prevContact === oldEmail ? { contactEmail: newEmail } : {}),
                ...(Array.isArray(updatedStaff) ? { staff: updatedStaff } : {}),
                updatedAt: nowTs,
              },
              null,
              { system: true }
            );
            updatedStoresCount += 1;
          } catch {}
        }

        // Update store_wallets and store_subscriptions ownerEmail if present
        const walletSnap = await dbGetDoc('store_wallets', caller.uid, null, { system: true }).catch(() => null);
        if (walletSnap?.exists) {
          await dbUpdateDoc('store_wallets', caller.uid, { ownerEmail: newEmail, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }
        const subRows = db
          .prepare('SELECT id FROM store_subscriptions WHERE owner_uid = ? OR (LOWER(owner_email) = ? AND ? != \'\')')
          .all(caller.uid, oldEmail, oldEmail) as Array<{ id: string }>;
        for (const sr of subRows) {
          await dbUpdateDoc('store_subscriptions', sr.id, { ownerEmail: newEmail, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }

        await updateFirebaseEmailIfConfigured({ uid: caller.uid, newEmail }).catch(() => {});

        const updatedSnap = await dbGetDoc('users', caller.uid, null, { system: true });
        const updatedProfile = updatedSnap.data || { ...uData, uid: caller.uid, email: newEmail, authEmail: newEmail };
        const freshSessionToken = issueLocalSessionToken({
          uid: caller.uid,
          email: newEmail,
          emailVerified: true,
          name: updatedProfile.displayName || caller.name,
          picture: updatedProfile.photoURL || caller.picture,
          signInProvider: updatedProfile.authProvider || caller.signInProvider || 'password',
        });

        const loginLinkUrl = `${OFFICIAL_EMAIL_BUTTON_URL}/?action=login&email=${encodeURIComponent(newEmail)}`;

        await dispatchUserNotificationAndEmail({
          uid: caller.uid,
          recipientEmail: newEmail,
          title: 'Login Email Updated — Use Your New Email Link',
          message: `Your login & store email has been verified and replaced with ${newEmail}. Your previous email${oldEmail ? ` (${oldEmail})` : ''} has been deleted from your account. Use your new email and click the sign-in button below to log in.`,
          type: 'success',
          category: 'account_email_updated',
          badge: 'EMAIL REPLACED • LOGIN LINK',
          cardTheme: 'emerald',
          details: [
            ...(oldEmail ? [{ label: 'Deleted Old Email', value: oldEmail }] : []),
            { label: 'New Active Login Email', value: newEmail },
            { label: 'Direct Login Link', value: loginLinkUrl },
            ...(updatedStoresCount > 0 ? [{ label: 'Linked Stores Synced', value: `${updatedStoresCount} Store(s)` }] : []),
          ],
          ctaLabel: 'Sign In With New Email',
          ctaUrl: loginLinkUrl,
        }).catch(() => {});

        return send(200, {
          success: true,
          type: 'email',
          user: updatedProfile,
          sessionToken: freshSessionToken,
          updatedStoresCount,
          loginLink: loginLinkUrl,
          oldEmailDeleted: true,
          message: `Email replaced with ${newEmail} and previous email removed! A direct login link has been sent to ${newEmail}.`,
        });
      }

      if (changeType === 'store_name') {
        const storeId = String(body?.storeId || '').trim();
        const newStoreName = validateSafePlainText(body?.newStoreName, 'New store name', {
          required: true,
          minLength: 2,
          maxLength: 120,
        }).trim();
        if (!storeId) {
          return send(400, { success: false, message: 'Store ID is required.' });
        }

        let otpTargetEmail = oldEmail;
        let currentStoreData: Record<string, any> | null = null;
        if (storeId === 'main_hub') {
          if (!caller.isSuperAdmin && !caller.hasPermission('manage_site_content')) {
            return send(403, { success: false, message: 'Not authorized to rename the main platform.' });
          }
        } else {
          const storeSnap = await dbGetDoc('stores', storeId, null, { system: true });
          if (!storeSnap.exists || !storeSnap.data) {
            return send(404, { success: false, message: 'Store not found.' });
          }
          currentStoreData = storeSnap.data;
          const isStaffEditor =
            Array.isArray(currentStoreData.staff) &&
            currentStoreData.staff.some(
              (m: any) =>
                m &&
                ((m.id && m.id === caller.uid) ||
                  (caller.email && m.email && String(m.email).toLowerCase() === caller.email))
            );
          const canManageStore =
            caller.isAdmin ||
            currentStoreData.ownerUid === caller.uid ||
            (caller.email && String(currentStoreData.ownerEmail || '').toLowerCase() === caller.email) ||
            isStaffEditor;
          if (!canManageStore) {
            return send(403, { success: false, message: 'Not authorized to rename this store.' });
          }
          if (!otpTargetEmail || !otpTargetEmail.includes('@')) {
            otpTargetEmail = String(currentStoreData.ownerEmail || currentStoreData.contactEmail || '').trim().toLowerCase();
          }
        }

        if (!otpTargetEmail || !otpTargetEmail.includes('@')) {
          return send(400, { success: false, message: 'Valid registered email required for OTP verification.' });
        }

        const verified = verifyEmailOtpCode({
          email: otpTargetEmail,
          purpose: 'store_name_change_verify',
          code,
          consume: true,
        });
        if (!verified.ok) {
          return send(verified.status, { success: false, code: verified.code, message: verified.message });
        }

        if (storeId === 'main_hub') {
          const existingSite = await dbGetDoc('site_settings', 'main', null, { system: true });
          const oldName = String(existingSite.data?.title || 'Bingwa Data Solutions').trim();
          await dbSetDoc('site_settings', 'main', { title: newStoreName, updatedAt: nowTs }, true, null, { system: true });
          await dispatchUserNotificationAndEmail({
            uid: caller.uid,
            recipientEmail: otpTargetEmail,
            title: 'Platform Hub Name Updated',
            message: `Your main platform hub name has been verified via OTP and updated to "${newStoreName}".`,
            type: 'success',
            category: 'store_name_updated',
            badge: 'STORE NAME UPDATED',
            cardTheme: 'purple',
            details: [
              { label: 'Previous Name', value: oldName },
              { label: 'New Store Name', value: newStoreName },
            ],
            ctaLabel: 'Open Dashboard',
            ctaUrl: OFFICIAL_EMAIL_BUTTON_URL,
          }).catch(() => {});

          return send(200, {
            success: true,
            type: 'store_name',
            storeId: 'main_hub',
            newStoreName,
            siteTitle: newStoreName,
            message: `Platform name updated to "${newStoreName}"!`,
          });
        }

        const oldName = String(currentStoreData?.name || '').trim();
        await dbUpdateDoc(
          'stores',
          storeId,
          { name: newStoreName, updatedAt: nowTs },
          null,
          { system: true }
        );

        const offerRows = db
          .prepare('SELECT id FROM offers WHERE store_id = ?')
          .all(storeId) as Array<{ id: string }>;
        for (const orow of offerRows) {
          await dbUpdateDoc('bundles', orow.id, { storeName: newStoreName, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }
        const walletRows = db
          .prepare('SELECT uid FROM store_wallets WHERE store_id = ?')
          .all(storeId) as Array<{ uid: string }>;
        for (const wrow of walletRows) {
          await dbUpdateDoc('store_wallets', wrow.uid, { storeName: newStoreName, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }
        const subRows = db
          .prepare('SELECT id FROM store_subscriptions WHERE store_id = ?')
          .all(storeId) as Array<{ id: string }>;
        for (const sr of subRows) {
          await dbUpdateDoc('store_subscriptions', sr.id, { storeName: newStoreName, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }

        const updatedStoreSnap = await dbGetDoc('stores', storeId, null, { system: true });
        await dispatchUserNotificationAndEmail({
          uid: currentStoreData?.ownerUid || caller.uid,
          recipientEmail: otpTargetEmail,
          title: 'Store Name Updated Successfully',
          message: `Your store name was verified via 6-digit OTP and updated from "${oldName || 'Store'}" to "${newStoreName}".`,
          type: 'success',
          category: 'store_name_updated',
          badge: 'STORE NAME UPDATED',
          cardTheme: 'purple',
          details: [
            ...(oldName ? [{ label: 'Previous Name', value: oldName }] : []),
            { label: 'New Store Name', value: newStoreName },
          ],
          ctaLabel: 'Open My Storefront',
          ctaUrl: OFFICIAL_EMAIL_BUTTON_URL,
        }).catch(() => {});

        return send(200, {
          success: true,
          type: 'store_name',
          storeId,
          newStoreName,
          store: updatedStoreSnap.exists ? { id: storeId, ...updatedStoreSnap.data } : { id: storeId, ...currentStoreData, name: newStoreName },
          message: `Store name verified and updated to "${newStoreName}"!`,
        });
      }

      // changeType === 'phone'
      const rawNewPhone = validateSafePlainText(body?.newPhone, 'New phone number', {
        required: true,
        maxLength: 25,
      });
      const normNewPhone = normalizeSqlitePhone(rawNewPhone);
      if (!normNewPhone || normNewPhone.length < 9 || normNewPhone.length > 15) {
        return send(400, { success: false, message: 'Valid new phone number is required.' });
      }
      if (!oldEmail || !oldEmail.includes('@')) {
        return send(400, { success: false, message: 'Valid account email required for OTP verification.' });
      }

      const verified = verifyEmailOtpCode({
        email: oldEmail,
        purpose: 'phone_change_verify',
        code,
        consume: true,
      });
      if (!verified.ok) {
        return send(verified.status, { success: false, code: verified.code, message: verified.message });
      }

      const phoneConflict = checkGlobalPhoneConflict(db, rawNewPhone, {
        excludeUid: caller.uid,
        excludeOwnStoresForUid: caller.uid,
      });
      if (phoneConflict.conflict) {
        return send(409, {
          success: false,
          code: 'PHONE_IN_USE',
          message: phoneConflict.reason || 'This phone number is already registered to another account or store.',
        });
      }

      await dbSetDoc(
        'users',
        caller.uid,
        {
          uid: caller.uid,
          phone: rawNewPhone,
          updatedAt: nowTs,
        },
        true,
        null,
        { system: true }
      );

      if (oldPhone && normalizeSqlitePhone(oldPhone) !== normNewPhone) {
        deleteAccountLookupFromSqlite({ type: 'phone', value: oldPhone, uid: caller.uid });
      }
      upsertAccountLookupInSqlite({
        uid: caller.uid,
        email: oldEmail,
        authEmail: oldAuthEmail || oldEmail,
        phone: rawNewPhone,
      });

      const storeRows = db
        .prepare('SELECT id, data_json FROM stores WHERE owner_uid = ? OR (LOWER(owner_email) = ? AND ? != \'\')')
        .all(caller.uid, oldEmail, oldEmail) as Array<{ id: string; data_json: string }>;
      let updatedStoresCount = 0;
      const normOldPhone = normalizeSqlitePhone(oldPhone);
      for (const row of storeRows) {
        try {
          const sData = JSON.parse(row.data_json || '{}');
          const normStorePhone = normalizeSqlitePhone(sData.contactPhone || '');
          const normWaPhone = normalizeSqlitePhone(sData.whatsappNumber || '');
          const storePatch: Record<string, any> = { updatedAt: nowTs };
          if (!normStorePhone || (normOldPhone && normStorePhone === normOldPhone)) {
            storePatch.contactPhone = rawNewPhone;
          }
          if (normOldPhone && normWaPhone === normOldPhone) {
            storePatch.whatsappNumber = rawNewPhone;
          }
          if (Object.keys(storePatch).length > 1) {
            await dbUpdateDoc('stores', row.id, storePatch, null, { system: true });
            updatedStoresCount += 1;
          }
        } catch {}
      }

      const updatedSnap = await dbGetDoc('users', caller.uid, null, { system: true });
      const updatedProfile = updatedSnap.data || { ...uData, uid: caller.uid, phone: rawNewPhone };
      const freshSessionToken = issueLocalSessionToken({
        uid: caller.uid,
        email: oldEmail,
        emailVerified: true,
        name: updatedProfile.displayName || caller.name,
        picture: updatedProfile.photoURL || caller.picture,
        signInProvider: updatedProfile.authProvider || caller.signInProvider || 'password',
      });

      await dispatchUserNotificationAndEmail({
        uid: caller.uid,
        recipientEmail: oldEmail,
        title: 'Phone Number Updated Successfully',
        message: `Your account phone number has been verified via OTP and updated to ${rawNewPhone}.`,
        type: 'success',
        category: 'account_phone_updated',
        badge: 'PHONE UPDATED',
        cardTheme: 'amber',
        details: [
          ...(oldPhone ? [{ label: 'Previous Phone', value: oldPhone }] : []),
          { label: 'New Active Phone', value: rawNewPhone },
        ],
        ctaLabel: 'Open Account',
        ctaUrl: OFFICIAL_EMAIL_BUTTON_URL,
      }).catch(() => {});

      return send(200, {
        success: true,
        type: 'phone',
        user: updatedProfile,
        sessionToken: freshSessionToken,
        updatedStoresCount,
        message: `Phone number verified and updated to ${rawNewPhone}!`,
      });
    }

    // 1-admin-broadcast. Admin Colored-Card Broadcast Email to Store Owners & Customers
    if (pathname === '/api/v1/admin/broadcast-email' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.isSuperAdmin) {
        return send(403, {
          success: false,
          message: 'Only an Administrator can send broadcast communications.',
        });
      }

      const body = await parseBody(req);
      const subject = String(body?.subject ?? '')
        .replace(/\u0000/g, '')
        .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim()
        .slice(0, 160);
      const messageText = String(body?.message ?? '')
        .replace(/\u0000/g, '')
        .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim()
        .slice(0, 5000);

      if (!subject || !messageText) {
        return send(400, {
          success: false,
          message: 'Please provide both an email subject and a message.',
        });
      }

      const rawColor = String(body?.cardColor || 'emerald').trim().toLowerCase();
      const allowedColors: NotificationCardTheme[] = ['emerald', 'indigo', 'amber', 'crimson', 'sky', 'purple', 'slate'];
      const cardColor: NotificationCardTheme = (allowedColors.includes(rawColor as NotificationCardTheme)
        ? rawColor
        : 'emerald') as NotificationCardTheme;

      const rawAudience = String(body?.audience || 'all').trim().toLowerCase();
      if (!['all', 'store_owners', 'customers', 'custom'].includes(rawAudience)) {
        return send(400, { success: false, message: 'Invalid recipient audience selected.' });
      }

      const db = getSqliteDb();
      const deletedRows = db.prepare('SELECT uid FROM deleted_accounts').all() as Array<{ uid: string }>;
      const deletedUids = new Set(deletedRows.map((d) => String(d.uid)));

      const userRows = db.prepare('SELECT uid, email, display_name, role, data_json FROM users').all() as Array<{
        uid: string;
        email: string | null;
        display_name: string | null;
        role: string | null;
        data_json: string;
      }>;
      const storeRows = db.prepare('SELECT id, name, owner_uid, owner_email, data_json FROM stores').all() as Array<{
        id: string;
        name: string;
        owner_uid: string | null;
        owner_email: string | null;
        data_json: string;
      }>;
      const orderRows = db
        .prepare("SELECT user_id, user_email, data_json FROM orders WHERE user_email IS NOT NULL AND TRIM(user_email) != '' LIMIT 1000")
        .all() as Array<{
          user_id: string | null;
          user_email: string | null;
          data_json: string;
        }>;

      type TargetRecipient = { email: string; name: string; uid: string | null };
      const recipientMap = new Map<string, TargetRecipient>();
      const usersByEmail = new Map<string, { uid: string; name: string; role: string; storeId?: string | null }>();

      for (const u of userRows) {
        if (deletedUids.has(u.uid)) continue;
        let parsed: Record<string, any> = {};
        try {
          parsed = JSON.parse(u.data_json || '{}');
        } catch {}
        const email = String(parsed.email || u.email || '').trim().toLowerCase();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
        if (email.endsWith('@user.local')) continue;
        const name = String(parsed.displayName || u.display_name || email.split('@')[0] || 'Member');
        const role = String(parsed.role || u.role || 'user').toLowerCase();
        usersByEmail.set(email, { uid: u.uid, name, role, storeId: parsed.storeId || null });
      }

      const addRecipient = (emailRaw: string | null | undefined, fallbackName: string, fallbackUid: string | null) => {
        const clean = String(emailRaw || '').trim().toLowerCase();
        if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean) || clean.endsWith('@user.local')) return;
        const matchedUser = usersByEmail.get(clean);
        if (!recipientMap.has(clean)) {
          recipientMap.set(clean, {
            email: clean,
            name: matchedUser?.name || fallbackName || clean.split('@')[0],
            uid: matchedUser?.uid || fallbackUid || null,
          });
        }
      };

      if (rawAudience === 'custom') {
        const combinedRaw = Array.isArray(body?.customEmails)
          ? body.customEmails.map((v: any) => String(v)).join(' ')
          : String(body?.customEmails || '');
        const extracted = combinedRaw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
        for (const item of extracted) {
          addRecipient(item, 'Valued Member', null);
        }
      } else {
        const storeOwnerEmails = new Set<string>();
        for (const s of storeRows) {
          let sData: Record<string, any> = {};
          try {
            sData = JSON.parse(s.data_json || '{}');
          } catch {}
          const ownerEmail = String(sData.ownerEmail || s.owner_email || '').trim().toLowerCase();
          const contactEmail = String(sData.contactEmail || '').trim().toLowerCase();
          if (ownerEmail) storeOwnerEmails.add(ownerEmail);
          if (contactEmail) storeOwnerEmails.add(contactEmail);
          if (rawAudience === 'all' || rawAudience === 'store_owners') {
            addRecipient(ownerEmail, String(sData.name || s.name || 'Store Owner'), sData.ownerUid || s.owner_uid || null);
            if (contactEmail && contactEmail !== ownerEmail && rawAudience === 'store_owners') {
              addRecipient(contactEmail, String(sData.name || s.name || 'Store Owner'), sData.ownerUid || s.owner_uid || null);
            }
          }
        }

        for (const [email, info] of usersByEmail.entries()) {
          const isOwner = info.role === 'store_owner' || Boolean(info.storeId) || storeOwnerEmails.has(email);
          const isAdminRole = info.role === 'admin' || info.role === 'super_admin' || info.role === 'manager';
          if (rawAudience === 'all') {
            addRecipient(email, info.name, info.uid);
          } else if (rawAudience === 'store_owners' && isOwner) {
            addRecipient(email, info.name, info.uid);
          } else if (rawAudience === 'customers' && !isOwner && !isAdminRole) {
            addRecipient(email, info.name, info.uid);
          }
        }

        if (rawAudience === 'all' || rawAudience === 'customers') {
          for (const ord of orderRows) {
            let oData: Record<string, any> = {};
            try {
              oData = JSON.parse(ord.data_json || '{}');
            } catch {}
            const custEmail = String(ord.user_email || oData.userEmail || '').trim().toLowerCase();
            if (!custEmail || storeOwnerEmails.has(custEmail)) continue;
            const knownUser = usersByEmail.get(custEmail);
            if (knownUser && (knownUser.role === 'admin' || knownUser.role === 'super_admin' || knownUser.role === 'manager')) {
              continue;
            }
            addRecipient(custEmail, 'Valued Customer', ord.user_id || oData.userId || null);
          }
        }
      }

      const targets = Array.from(recipientMap.values()).slice(0, 500);
      if (targets.length === 0) {
        return send(400, {
          success: false,
          message: 'No valid recipient email addresses found for the selected audience.',
        });
      }

      let sentCount = 0;
      const failedEmails: string[] = [];
      let lastSmtpError: string | null = null;
      const batchSize = 5;

      for (let i = 0; i < targets.length; i += batchSize) {
        const slice = targets.slice(i, i + batchSize);
        await Promise.all(
          slice.map(async (target) => {
            const rendered = buildAdminBroadcastEmailHtml({
              subject,
              message: messageText,
              recipientName: target.name,
              cardColor,
            });
            const res = await sendSystemEmail({
              to: target.email,
              subject: rendered.subject,
              html: rendered.html,
              text: rendered.text,
              category: 'admin_broadcast',
            });
            if (res.ok) {
              sentCount += 1;
            } else {
              failedEmails.push(target.email);
              if (res.error && !lastSmtpError) {
                lastSmtpError = res.error;
              }
            }

            if (target.uid) {
              await dispatchUserNotificationAndEmail({
                uid: target.uid,
                recipientEmail: null,
                sendEmail: false,
                title: subject,
                message: messageText,
                type: 'info',
                category: 'admin_broadcast',
                badge: 'OFFICIAL NOTICE',
                cardTheme: cardColor,
                ctaLabel: 'Visit Vidziko Data Hub',
                ctaUrl: OFFICIAL_EMAIL_BUTTON_URL,
              }).catch(() => {});
            }
          })
        );
      }

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'ADMIN_BROADCAST_EMAIL',
        targetType: 'broadcast',
        targetId: rawAudience,
        details: {
          subject,
          cardColor,
          audience: rawAudience,
          totalRecipients: targets.length,
          sentCount,
          failedCount: failedEmails.length,
        },
      });

      return send(200, {
        success: sentCount > 0,
        totalRecipients: targets.length,
        sentCount,
        failedCount: failedEmails.length,
        failedEmails: failedEmails.slice(0, 20),
        cardColor,
        audience: rawAudience,
        message:
          sentCount > 0
            ? `Email delivered to ${sentCount} of ${targets.length} recipient(s)${
                failedEmails.length > 0 ? ` (${failedEmails.length} failed)` : ''
              }.`
            : lastSmtpError || `Unable to deliver email to the ${targets.length} recipient(s).`,
      });
    }

    // 1-daily-sales-report. Trigger Daily Sales & Commission Report Email On-Demand
    if (pathname === '/api/v1/reports/daily-sales/send' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const siteOrigin = 'https://vidzikodatahub.co.ke';
      const requestedDate = typeof body?.date === 'string' ? body.date.trim() : getNairobiDateStr();

      if (body?.allStores && caller.isAdmin) {
        const sweepRes = await runDailySalesReportSweepIfDue(true);
        return send(200, {
          success: sweepRes.sentCount > 0,
          emailSent: sweepRes.sentCount > 0,
          reportDate: sweepRes.reportDate,
          sentCount: sweepRes.sentCount,
          message: `Daily sales & commission reports dispatched to ${sweepRes.sentCount} store owner(s) for ${sweepRes.reportDate}.`,
        });
      }

      const targetUid =
        caller.isAdmin && body?.targetUid ? String(body.targetUid).trim() : String(caller.uid || '').trim();
      if (!targetUid) {
        return send(401, { success: false, message: 'Authenticated user ID required.' });
      }

      const reportOutcome = await sendDailySalesAndCommissionReportForUser({
        targetUid,
        dateStr: requestedDate,
        siteOrigin,
        force: true,
        sendInAppNotification: true,
      });

      return send(200, {
        success: reportOutcome.emailSent,
        emailSent: reportOutcome.emailSent,
        reportDate: reportOutcome.reportDate,
        message: reportOutcome.message,
        summary: reportOutcome.summary,
      });
    }

    // 1-admin-email-config. Super-Admin-Only Official Mailer (bingwadatasolutions@gmail.com) Settings
    if (pathname === '/api/v1/admin/email-config') {
      const authCheck = await verifySuperAdminRequest(firebaseToken);
      if (!authCheck.ok) {
        return send(authCheck.status, {
          success: false,
          error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
          message: authCheck.message,
        });
      }

      if (req.method === 'GET') {
        const cfg = resolveSmtpConfig();
        return send(200, {
          success: true,
          config: buildMaskedSmtpSummary(cfg),
        });
      }

      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await parseBody(req);
        const current = resolveSmtpConfig();
        const rawIncoming =
          typeof body?.app_password === 'string'
            ? body.app_password
            : typeof body?.appPassword === 'string'
            ? body.appPassword
            : typeof body?.pass === 'string'
            ? body.pass
            : '';
        const cleanedIncoming = normalizeGmailAppPassword(rawIncoming);

        if (rawIncoming.trim().length > 0 && !/^[a-zA-Z0-9]{16}$/.test(cleanedIncoming)) {
          return send(400, {
            success: false,
            message: 'Gmail App Password must be exactly 16 unique alphanumeric characters (spaces are stripped automatically).',
          });
        }

        const effectivePlainPass = cleanedIncoming || current.pass;
        if (!effectivePlainPass) {
          return send(400, {
            success: false,
            message: 'Please enter your 16-character Gmail App Password.',
          });
        }

        const encryptedAppPass = encryptGmailAppPassword(effectivePlainPass);
        const nextEnabled = typeof body?.enabled === 'boolean' ? body.enabled : true;

        const nowIso = new Date().toISOString();
        const docPayload = {
          keyId: SMTP_CONFIG_DOC_ID,
          host: SYSTEM_SMTP_HOST,
          port: SYSTEM_SMTP_PORT,
          secure: SYSTEM_SMTP_SECURE,
          user: SYSTEM_SENDER_EMAIL,
          fromEmail: SYSTEM_SENDER_EMAIL,
          fromName: SYSTEM_FROM_NAME,
          appPasswordEnc: encryptedAppPass,
          enabled: nextEnabled,
          updatedBy: authCheck.user.email || authCheck.user.uid,
          updatedAt: nowIso,
        };
        await dbSetDoc('api_keys', SMTP_CONFIG_DOC_ID, docPayload, false, firebaseToken);
        logAdminActivity({
          actorUid: authCheck.user.uid,
          actorEmail: authCheck.user.email,
          action: 'UPDATE_SMTP_CONFIG',
          targetType: 'api_keys',
          targetId: SMTP_CONFIG_DOC_ID,
          details: { host: SYSTEM_SMTP_HOST, port: SYSTEM_SMTP_PORT, fromEmail: SYSTEM_SENDER_EMAIL, appPasswordConfigured: true },
        });
        return send(200, {
          success: true,
          message: `Gmail App Password saved & encrypted for ${SYSTEM_SENDER_EMAIL} (${SYSTEM_SMTP_HOST}:${SYSTEM_SMTP_PORT}).`,
          config: buildMaskedSmtpSummary(resolveSmtpConfig()),
        });
      }

      return send(405, { success: false, message: 'Method not allowed.' });
    }

    if (pathname === '/api/v1/admin/email-test' && req.method === 'POST') {
      const authCheck = await verifySuperAdminRequest(firebaseToken);
      if (!authCheck.ok) {
        return send(authCheck.status, {
          success: false,
          error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
          message: authCheck.message,
        });
      }
      const body = await parseBody(req);
      const targetEmail = String(body?.to || authCheck.user.email || SYSTEM_SENDER_EMAIL).trim().toLowerCase();
      const testOutcome = await dispatchUserNotificationAndEmail({
        uid: authCheck.user.uid,
        recipientEmail: targetEmail,
        title: 'SMTP Notification Test — Bingwa Data Solutions',
        message: `This test confirms rich notification card delivery and email dispatch from ${SYSTEM_SENDER_EMAIL}.`,
        type: 'success',
        category: 'smtp_test',
        badge: 'TEST EMAIL CARD',
        cardTheme: 'emerald',
        details: [
          { label: 'Official Sender', value: SYSTEM_SENDER_EMAIL },
          { label: 'Tested By', value: authCheck.user.email || authCheck.user.uid },
          { label: 'Timestamp', value: new Date().toLocaleString('en-KE') },
        ],
      });
      return send(testOutcome.emailSent ? 200 : 502, {
        success: testOutcome.emailSent,
        message: testOutcome.emailSent
          ? `Rich card test email sent successfully from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(targetEmail)}!`
          : testOutcome.emailError || 'SMTP email delivery failed.',
      });
    }

    // 1. SQLite + Firebase Auth Login Endpoint (verifies SQLite credentials or Firebase Identity Toolkit and persists user + scrypt verifier in SQLite)
    if (pathname === '/api/v1/auth/login' && req.method === 'POST') {
      const body = await parseBody(req);
      const cleanEmail = String(body?.email || '').trim().toLowerCase();
      const password = typeof body?.password === 'string' ? body.password : '';
      const clientFirebaseCode = typeof body?.clientFirebaseCode === 'string' ? body.clientFirebaseCode.trim() : '';

      if (!cleanEmail || !cleanEmail.includes('@') || cleanEmail.length > 128) {
        return send(400, { success: false, code: 'INVALID_EMAIL', message: 'Please enter a valid email address.' });
      }
      if (!password || password.length > 256) {
        return send(400, { success: false, code: 'INVALID_PASSWORD', message: 'Please enter your password.' });
      }

      const rateKey = `${getClientIpAddress(req)}|${cleanEmail}`;
      if (isLoginRateLimited(rateKey)) {
        return send(429, {
          success: false,
          code: 'TOO_MANY_ATTEMPTS',
          message: 'Too many login attempts. Please wait a few minutes and try again.',
        });
      }

      const ensureUserProfileInSqlite = async (params: {
        uid: string;
        email: string;
        authEmail?: string;
        displayName?: string;
        authProvider?: string;
      }): Promise<Record<string, any>> => {
        const nowTs = isoToTimestampObj(new Date().toISOString());
        const existingSnap = await dbGetDoc('users', params.uid, null, { system: true });
        let matchedStore: { id: string; data: Record<string, any> } | null = null;
        const byUidStores = await dbQueryCollection(
          'stores',
          { filters: [{ field: 'ownerUid', op: '==', value: params.uid }], limitCount: 1 },
          null,
          { system: true }
        );
        if (byUidStores.length > 0) {
          matchedStore = byUidStores[0];
        } else {
          const byEmailStores = await dbQueryCollection(
            'stores',
            { filters: [{ field: 'ownerEmail', op: '==', value: params.email }], limitCount: 1 },
            null,
            { system: true }
          );
          if (byEmailStores.length > 0) {
            matchedStore = byEmailStores[0];
          }
        }

        const isSuper = isSuperAdminTokenUser({
          uid: params.uid,
          email: params.email,
          emailVerified: true,
        });

        if (!existingSnap.exists || !existingSnap.data) {
          const isStoreOwner = !isSuper && Boolean(matchedStore);
          const createdProfile: Record<string, any> = {
            uid: params.uid,
            internalId: generateInternalUserId(params.uid),
            email: params.email,
            authEmail: params.authEmail || params.email,
            displayName: String(
              params.displayName || params.email.split('@')[0] || (isSuper ? 'Vidziko Super Admin' : 'Customer')
            )
              .trim()
              .slice(0, 128),
            phone: matchedStore?.data?.contactPhone || null,
            photoURL: null,
            authProvider: params.authProvider || 'password',
            status: 'approved',
            role: isSuper ? 'super_admin' : isStoreOwner ? 'store_owner' : 'user',
            accountIntent: isStoreOwner ? 'store_owner' : 'customer',
            storeId: matchedStore?.id || null,
            storeSlug: matchedStore?.data?.slug || null,
            storeNumber: matchedStore?.data?.storeNumber || null,
            emailVerified: true,
            lastLoginAt: nowTs,
            approvedAt: nowTs,
            createdAt: nowTs,
            updatedAt: nowTs,
          };
          await dbSetDoc('users', params.uid, createdProfile, false, null, { system: true });
          if (isSuper) {
            await dbSetDoc(
              'admins',
              params.uid,
              { uid: params.uid, email: createdProfile.email, role: 'super_admin', updatedAt: nowTs },
              true,
              null,
              { system: true }
            ).catch(() => {});
          }
          upsertAccountLookupInSqlite({
            uid: params.uid,
            email: createdProfile.email,
            authEmail: createdProfile.authEmail,
            phone: createdProfile.phone,
          });
          return createdProfile;
        }

        const existing = existingSnap.data;
        const updates: Record<string, any> = {
          lastLoginAt: nowTs,
          updatedAt: nowTs,
        };
        if (isSuper && existing.role !== 'super_admin') {
          updates.role = 'super_admin';
          updates.status = 'approved';
        }
        if (matchedStore && !isSuper && (!existing.storeId || !existing.storeSlug)) {
          updates.role = 'store_owner';
          updates.accountIntent = 'store_owner';
          updates.storeId = matchedStore.id;
          updates.storeSlug = matchedStore.data?.slug || null;
          updates.storeNumber = matchedStore.data?.storeNumber || null;
        }
        await dbSetDoc('users', params.uid, updates, true, null, { system: true });
        const refreshed = await dbGetDoc('users', params.uid, null, { system: true });
        const finalProfile = refreshed.data || { ...existing, ...updates };
        upsertAccountLookupInSqlite({
          uid: params.uid,
          email: finalProfile.email || params.email,
          authEmail: finalProfile.authEmail || params.authEmail || params.email,
          phone: finalProfile.phone || null,
        });
        return finalProfile;
      };

      const sqliteCheck = verifySqliteLoginCredentials(cleanEmail, password);

      if (sqliteCheck.ok) {
        // Guard against accepting an old SQLite password if Firebase Auth recently invalidated tokens (e.g. password reset email)
        if (clientFirebaseCode === 'auth/wrong-password' || clientFirebaseCode === 'auth/invalid-credential') {
          const fbStatus = await checkFirebaseUserByEmailIfConfigured(sqliteCheck.authEmail);
          const credMs = Date.parse(sqliteCheck.credUpdatedAt || '');
          if (
            fbStatus?.exists &&
            fbStatus.tokensValidAfterMs &&
            !Number.isNaN(credMs) &&
            fbStatus.tokensValidAfterMs > credMs + 5000
          ) {
            recordLoginFailure(rateKey);
            return send(401, {
              success: false,
              code: 'INVALID_CREDENTIALS',
              message: 'Your password appears to have been updated. Please sign in with your new password or reset it.',
            });
          }
        }

        const finalProfile = await ensureUserProfileInSqlite({
          uid: sqliteCheck.uid,
          email: sqliteCheck.email,
          authEmail: sqliteCheck.authEmail,
        });
        const sessionToken = issueLocalSessionToken({
          uid: sqliteCheck.uid,
          email: finalProfile.email || sqliteCheck.email,
          emailVerified: Boolean(finalProfile.emailVerified ?? true),
          name: finalProfile.displayName,
          picture: finalProfile.photoURL,
          signInProvider: finalProfile.authProvider || 'password',
        });
        clearLoginFailures(rateKey);
        return send(200, {
          success: true,
          authSource: 'sqlite',
          user: finalProfile,
          sessionToken,
        });
      }

      if (sqliteCheck.code === 'EMAIL_OVERWRITTEN') {
        return send(403, {
          success: false,
          code: 'EMAIL_OVERWRITTEN',
          message:
            'EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.',
        });
      }
      if (sqliteCheck.code === 'ACCOUNT_DELETED') {
        return send(403, {
          success: false,
          code: 'ACCOUNT_DELETED',
          message: 'This account has been deactivated or deleted.',
        });
      }
      if (sqliteCheck.code === 'ACCOUNT_SUSPENDED') {
        return send(403, {
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          message: 'This account has been suspended. Please contact customer support.',
        });
      }
      if (sqliteCheck.code === 'ACCOUNT_REJECTED') {
        return send(403, {
          success: false,
          code: 'ACCOUNT_REJECTED',
          message: 'Access to this account has been declined.',
        });
      }

      // If not found in SQLite credentials (or SQLite password stale), verify against Firebase Identity Toolkit and save into SQLite on success
      const targetEmailForFirebase = sqliteCheck.authEmail || cleanEmail;
      const fbRest = await verifyWithFirebaseIdentityToolkit(targetEmailForFirebase, password);
      if (fbRest.ok) {
        const delCheck = await dbGetDoc('deleted_accounts', fbRest.uid, null, { system: true });
        if (delCheck.exists && !isSuperAdminTokenUser({ uid: fbRest.uid, email: fbRest.email, emailVerified: true })) {
          return send(403, {
            success: false,
            code: 'ACCOUNT_DELETED',
            message: 'This account has been deactivated or deleted.',
          });
        }

        const existingProfileSnap = await dbGetDoc('users', fbRest.uid, null, { system: true });
        const dbEmail = existingProfileSnap.data?.email
          ? String(existingProfileSnap.data.email).trim().toLowerCase()
          : '';
        if (dbEmail && dbEmail !== cleanEmail && String(existingProfileSnap.data?.authEmail || '').trim().toLowerCase() !== cleanEmail) {
          return send(403, {
            success: false,
            code: 'EMAIL_OVERWRITTEN',
            message:
              'EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.',
          });
        }

        const finalProfile = await ensureUserProfileInSqlite({
          uid: fbRest.uid,
          email: dbEmail || cleanEmail,
          authEmail: fbRest.email || targetEmailForFirebase,
          displayName: fbRest.displayName,
          authProvider: 'password',
        });

        upsertUserCredentialInSqlite({
          uid: fbRest.uid,
          email: finalProfile.email || cleanEmail,
          authEmail: fbRest.email || targetEmailForFirebase,
          password,
        });

        const sessionToken = issueLocalSessionToken({
          uid: fbRest.uid,
          email: finalProfile.email || cleanEmail,
          emailVerified: Boolean(finalProfile.emailVerified ?? true),
          name: finalProfile.displayName,
          picture: finalProfile.photoURL,
          signInProvider: finalProfile.authProvider || 'password',
        });
        clearLoginFailures(rateKey);
        return send(200, {
          success: true,
          authSource: 'firebase_synced_sqlite',
          user: finalProfile,
          sessionToken,
        });
      }

      recordLoginFailure(rateKey);
      if (fbRest.code === 'USER_NOT_FOUND' && !sqliteCheck.uid) {
        return send(404, {
          success: false,
          code: 'ACCOUNT_NOT_FOUND_OR_DELETED',
          message: 'ACCOUNT_NOT_FOUND_OR_DELETED: No account exists for this email yet. Please create a new account.',
        });
      }
      if (fbRest.code === 'USER_DISABLED') {
        return send(403, {
          success: false,
          code: 'USER_DISABLED',
          message: 'This account has been disabled. Please contact customer support.',
        });
      }
      if (sqliteCheck.code === 'INVALID_PASSWORD' || fbRest.code === 'INVALID_CREDENTIALS') {
        return send(401, {
          success: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password. Please verify your credentials and try again.',
        });
      }
      return send(401, {
        success: false,
        code: sqliteCheck.code === 'NO_CREDENTIAL' ? 'NO_SQLITE_CREDENTIAL' : 'AUTH_UNAVAILABLE',
        message:
          sqliteCheck.code === 'NO_CREDENTIAL'
            ? 'Your SQLite offline password has not been saved for this account yet. Sign in once while authentication service is online or reset your password.'
            : fbRest.message || 'Authentication failed. Please verify your credentials and try again.',
      });
    }

    // 1a. Current Authenticated User Endpoints (/api/v1/users/me*)
    if (pathname === '/api/v1/users/me' && (req.method === 'GET' || req.method === 'POST')) {
      const caller = await requireCaller(firebaseToken);
      if (caller.isDeleted && !caller.isSuperAdmin) {
        return send(403, {
          success: false,
          code: 'ACCOUNT_DELETED',
          message: 'This account has been deactivated or deleted.',
        });
      }

      const body = req.method === 'POST' ? await parseBody(req) : {};
      const existingSnap = await dbGetDoc('users', caller.uid!, null, { system: true });
      const nowTs = isoToTimestampObj(new Date().toISOString());
      const cleanEmail = String(body?.email || caller.email || existingSnap.data?.email || '').trim().toLowerCase();
      const rawPassword = typeof body?.password === 'string' ? body.password : '';

      // Indexed lookup for stores owned by this user so store owners remain seamlessly linked at scale
      let matchedStore: { id: string; data: Record<string, any> } | null = null;
      const byUidStores = await dbQueryCollection(
        'stores',
        { filters: [{ field: 'ownerUid', op: '==', value: caller.uid }], limitCount: 1 },
        null,
        { system: true }
      );
      if (byUidStores.length > 0) {
        matchedStore = byUidStores[0];
      } else if (cleanEmail) {
        const byEmailStores = await dbQueryCollection(
          'stores',
          { filters: [{ field: 'ownerEmail', op: '==', value: cleanEmail }], limitCount: 1 },
          null,
          { system: true }
        );
        if (byEmailStores.length > 0) {
          matchedStore = byEmailStores[0];
        }
      }

      if (!existingSnap.exists || !existingSnap.data) {
        const isSuper = caller.isSuperAdmin;
        const isStoreOwner = Boolean(matchedStore) || body?.accountIntent === 'store_owner';
        const safeDisplayName = body?.displayName
          ? validateSafePlainText(body.displayName, 'Display name', { maxLength: 128 })
          : '';
        const safePhone = body?.phone
          ? validateSafePlainText(body.phone, 'Phone number', { maxLength: 30 })
          : '';
        const newProfile: Record<string, any> = {
          uid: caller.uid!,
          internalId: generateInternalUserId(caller.uid!),
          email: cleanEmail || `${caller.uid}@user.local`,
          authEmail: cleanEmail || `${caller.uid}@user.local`,
          displayName: String(
            safeDisplayName || caller.name || cleanEmail.split('@')[0] || (isSuper ? 'Vidziko Super Admin' : 'Customer')
          ).trim().slice(0, 128),
          phone: safePhone || matchedStore?.data?.contactPhone || null,
          photoURL: caller.picture || null,
          authProvider: caller.signInProvider || 'password',
          status: isSuper || isStoreOwner || caller.signInProvider === 'google.com' ? 'approved' : (body?.statusOverride || 'approved'),
          role: isSuper ? 'super_admin' : isStoreOwner ? 'store_owner' : 'user',
          accountIntent: isStoreOwner ? 'store_owner' : (body?.accountIntent || 'customer'),
          storeId: body?.storeId || matchedStore?.id || null,
          storeSlug: body?.storeSlug || matchedStore?.data?.slug || null,
          storeNumber: body?.storeNumber || matchedStore?.data?.storeNumber || null,
          emailVerified: Boolean(caller.emailVerified),
          lastLoginAt: nowTs,
          approvedAt: nowTs,
          createdAt: nowTs,
          updatedAt: nowTs,
        };
        await dbSetDoc('users', caller.uid!, newProfile, false, null, { system: true });
        if (isSuper) {
          await dbSetDoc('admins', caller.uid!, {
            uid: caller.uid!,
            email: newProfile.email,
            role: 'super_admin',
            updatedAt: nowTs,
          }, true, null, { system: true });
        }
        upsertAccountLookupInSqlite({
          uid: caller.uid!,
          email: newProfile.email,
          authEmail: newProfile.authEmail,
          phone: newProfile.phone,
        });
        if (caller.verifiedViaFirebase && rawPassword.length >= 6 && newProfile.email.includes('@')) {
          upsertUserCredentialInSqlite({
            uid: caller.uid!,
            email: newProfile.email,
            authEmail: newProfile.authEmail,
            password: rawPassword,
          });
        }
        const sessionToken = issueLocalSessionToken({
          uid: caller.uid!,
          email: newProfile.email,
          emailVerified: newProfile.emailVerified,
          name: newProfile.displayName,
          picture: newProfile.photoURL,
          signInProvider: newProfile.authProvider,
        });
        if (newProfile.email && newProfile.email.includes('@')) {
          await dispatchUserNotificationAndEmail({
            uid: caller.uid!,
            recipientEmail: newProfile.email,
            title: 'Welcome to Bingwa Data Solutions!',
            message: `Your account (${newProfile.displayName}) has been created and synced securely with our platform.`,
            type: 'success',
            category: 'account_created',
            badge: 'ACCOUNT READY',
            cardTheme: 'emerald',
            details: [
              { label: 'Account ID', value: newProfile.internalId },
              { label: 'Account Type', value: newProfile.accountIntent === 'store_owner' ? 'Store Owner' : 'Customer' },
            ],
          }).catch(() => {});
        }
        return send(200, { success: true, created: true, user: newProfile, sessionToken });
      }

      const existing = existingSnap.data;
      const syncUpdates: Record<string, any> = {
        lastLoginAt: nowTs,
        emailVerified: Boolean(caller.emailVerified || existing.emailVerified),
        authProvider: caller.signInProvider || existing.authProvider || 'password',
        updatedAt: nowTs,
      };
      if (caller.picture && !existing.photoURL) syncUpdates.photoURL = caller.picture;
      if (caller.isSuperAdmin && existing.role !== 'super_admin') {
        syncUpdates.role = 'super_admin';
        syncUpdates.status = 'approved';
      }
      if (matchedStore && existing.role !== 'super_admin' && (!existing.storeId || !existing.storeSlug)) {
        syncUpdates.role = 'store_owner';
        syncUpdates.accountIntent = 'store_owner';
        syncUpdates.storeId = matchedStore.id;
        syncUpdates.storeSlug = matchedStore.data?.slug || null;
        syncUpdates.storeNumber = matchedStore.data?.storeNumber || null;
      }

      await dbSetDoc('users', caller.uid!, syncUpdates, true, null, { system: true });
      const refreshed = await dbGetDoc('users', caller.uid!, null, { system: true });
      const finalUser = refreshed.data || existing;
      upsertAccountLookupInSqlite({
        uid: caller.uid!,
        email: finalUser.email || cleanEmail,
        authEmail: finalUser.authEmail || caller.email || cleanEmail,
        phone: finalUser.phone || null,
      });
      if (caller.verifiedViaFirebase && rawPassword.length >= 6) {
        const credEmail = String(finalUser.email || cleanEmail || '').trim().toLowerCase();
        if (credEmail.includes('@')) {
          upsertUserCredentialInSqlite({
            uid: caller.uid!,
            email: credEmail,
            authEmail: finalUser.authEmail || caller.email || credEmail,
            password: rawPassword,
          });
        }
      }
      const sessionToken = issueLocalSessionToken({
        uid: caller.uid!,
        email: finalUser.email || cleanEmail,
        emailVerified: Boolean(finalUser.emailVerified),
        name: finalUser.displayName,
        picture: finalUser.photoURL,
        signInProvider: finalUser.authProvider || caller.signInProvider,
      });
      return send(200, { success: true, created: false, user: finalUser, sessionToken });
    }

    if (pathname === '/api/v1/users/me' && (req.method === 'PUT' || req.method === 'PATCH')) {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const allowedUpdates: Record<string, any> = {
        updatedAt: { __serverTimestamp: true },
      };
      if (typeof body?.displayName === 'string' && body.displayName.trim()) {
        allowedUpdates.displayName = validateSafePlainText(body.displayName, 'Display name', {
          required: true,
          maxLength: 128,
        });
      }
      if (body?.phone !== undefined) {
        allowedUpdates.phone = body.phone
          ? validateSafePlainText(body.phone, 'Phone number', { maxLength: 30 })
          : null;
      }
      if (body?.photoURL !== undefined) {
        allowedUpdates.photoURL = body.photoURL
          ? sanitizeUrlForStorage('photoURL', body.photoURL)
          : null;
      }
      await dbSetDoc('users', caller.uid!, allowedUpdates, true, null, { system: true });
      const refreshed = await dbGetDoc('users', caller.uid!, null, { system: true });
      const finalUser = refreshed.data;
      if (finalUser) {
        upsertAccountLookupInSqlite({
          uid: caller.uid!,
          email: finalUser.email,
          authEmail: finalUser.authEmail,
          phone: finalUser.phone,
        });
        if (caller.verifiedViaFirebase && typeof body?.password === 'string' && body.password.length >= 6 && finalUser.email) {
          upsertUserCredentialInSqlite({
            uid: caller.uid!,
            email: finalUser.email,
            authEmail: finalUser.authEmail || finalUser.email,
            password: body.password,
          });
        }
      }
      return send(200, { success: true, user: finalUser });
    }

    if (pathname === '/api/v1/users/me/orders' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      runPendingPaymentExpirySweep();
      const allOrders = await dbQueryCollection('orders', { orderByField: 'createdAt', orderByDir: 'desc' }, null, { system: true });
      const stores = await dbQueryCollection('stores', {}, null, { system: true });
      const ownedStoreIds = new Set(
        stores
          .filter(
            (s) =>
              s.data?.ownerUid === caller.uid ||
              (caller.email && String(s.data?.ownerEmail || '').toLowerCase() === caller.email)
          )
          .map((s) => s.id)
      );

      const userOrders = allOrders
        .filter((d) => d.data?.userId === caller.uid || (d.data?.storeId && ownedStoreIds.has(String(d.data.storeId))))
        .map((d) => ({ id: d.id, ...d.data }));

      return send(200, { success: true, count: userOrders.length, orders: userOrders });
    }

    if (pathname === '/api/v1/users/me/payments' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      runPendingPaymentExpirySweep();
      const paymentDocs = await dbQueryCollection(
        'payments',
        { filters: [{ field: 'userId', op: '==', value: caller.uid }], orderByField: 'createdAt', orderByDir: 'desc' },
        null,
        { system: true }
      );
      return send(200, {
        success: true,
        count: paymentDocs.length,
        payments: paymentDocs.map((d) => ({ id: d.id, ...d.data })),
      });
    }

    // 1a-wallet. Store Owner Commission Wallet & M-Pesa Withdrawal Endpoints (SQLite)
    if (pathname === '/api/v1/wallets/me' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      const stores = await dbQueryCollection('stores', {}, null, { system: true });
      const ownedStore = stores.find(
        (s) =>
          s.data?.ownerUid === caller.uid ||
          (caller.email && String(s.data?.ownerEmail || '').toLowerCase() === caller.email)
      );

      const walletSnap = await dbGetDoc('store_wallets', caller.uid!, null, { system: true }).catch(() => null);
      const txDocs = await dbQueryCollection(
        'wallet_transactions',
        { filters: [{ field: 'uid', op: '==', value: caller.uid }], orderByField: 'createdAt', orderByDir: 'desc' },
        null,
        { system: true }
      );

      const transactions = txDocs.map((d) => ({ id: d.id, ...d.data }));
      const pendingWithdrawal = transactions
        .filter((tx: any) => tx.type === 'withdrawal_request' && tx.status === 'pending')
        .reduce((sum: number, tx: any) => sum + Number(tx.amount || 0), 0);

      const rawWallet = walletSnap?.exists && walletSnap.data ? walletSnap.data : {};
      const balance = Number(rawWallet.balance || 0);
      const availableBalance = Math.max(0, balance - pendingWithdrawal);
      const storeTier = ownedStore
        ? resolveStoreCommissionTier(getSqliteDb(), ownedStore.id, ownedStore.data)
        : null;

      const wallet = {
        uid: caller.uid!,
        storeId: rawWallet.storeId ?? ownedStore?.id ?? caller.userProfile?.storeId ?? null,
        storeName: rawWallet.storeName ?? ownedStore?.data?.name ?? null,
        storeSlug: rawWallet.storeSlug ?? ownedStore?.data?.slug ?? caller.userProfile?.storeSlug ?? null,
        ownerEmail: rawWallet.ownerEmail ?? ownedStore?.data?.ownerEmail ?? caller.email ?? null,
        ownerName: rawWallet.ownerName ?? caller.name ?? caller.userProfile?.displayName ?? null,
        phone: rawWallet.phone ?? ownedStore?.data?.contactPhone ?? caller.userProfile?.phone ?? null,
        balance,
        totalCredited: Number(rawWallet.totalCredited || 0),
        totalWithdrawn: Number(rawWallet.totalWithdrawn || 0),
        pendingWithdrawal,
        availableBalance,
        subscriptionPlan: storeTier?.subscriptionPlan ?? rawWallet.subscriptionPlan ?? 'free',
        subscriptionPlanName: storeTier?.subscriptionPlanName ?? rawWallet.subscriptionPlanName ?? 'Free Store Plan',
        subscriptionFee: storeTier?.subscriptionFee ?? rawWallet.subscriptionFee ?? 0,
        subscriptionTier: storeTier?.subscriptionTier ?? rawWallet.subscriptionTier ?? 'free',
        commissionSharePercent: storeTier?.commissionSharePercent ?? rawWallet.commissionSharePercent ?? 50,
        lastWeekLabel: rawWallet.lastWeekLabel ?? null,
        lastCreditedAt: rawWallet.lastCreditedAt ?? null,
        createdAt: rawWallet.createdAt ?? null,
        updatedAt: rawWallet.updatedAt ?? null,
      };

      return send(200, {
        success: true,
        wallet,
        transactions,
      });
    }

    if (pathname === '/api/v1/wallets/withdraw' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const amount = Number(body?.amount);
      const rawPhone = String(body?.phone || '').trim();
      const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 200) : null;

      if (!Number.isFinite(amount) || amount < 10) {
        return send(400, {
          success: false,
          message: 'Minimum withdrawal amount is KSh 10.',
        });
      }
      const msisdn = formatMpesaPhone(rawPhone);
      if (!/^254(?:7|1)\d{8}$/.test(msisdn)) {
        return send(400, {
          success: false,
          message: 'Please enter a valid Safaricom/Kenyan M-Pesa phone number (e.g. 0712345678).',
        });
      }

      const result = withDbTransaction(() => {
        const db = getSqliteDb();
        const walletRow = db
          .prepare('SELECT data_json, created_at FROM store_wallets WHERE uid = ?')
          .get(caller.uid!) as { data_json?: string; created_at?: string } | undefined;
        const rawWallet = walletRow?.data_json ? JSON.parse(walletRow.data_json) : {};
        const pendingRows = db
          .prepare("SELECT amount FROM wallet_transactions WHERE uid = ? AND type = 'withdrawal_request' AND status = 'pending'")
          .all(caller.uid!) as Array<{ amount: number }>;
        const pendingWithdrawal = pendingRows.reduce((s, r) => s + Number(r.amount || 0), 0);
        const balance = Number(rawWallet.balance || 0);
        const availableBalance = Math.max(0, balance - pendingWithdrawal);

        if (amount > availableBalance) {
          return {
            ok: false as const,
            status: 400,
            message: `Requested amount (KSh ${amount.toLocaleString()}) exceeds your available balance (KSh ${availableBalance.toLocaleString()}).`,
          };
        }

        const stores = db.prepare('SELECT id, data_json FROM stores').all() as Array<{ id: string; data_json: string }>;
        let ownedStoreId: string | null = rawWallet.storeId ?? null;
        let ownedStoreName: string | null = rawWallet.storeName ?? null;
        let ownedStoreSlug: string | null = rawWallet.storeSlug ?? null;
        if (!ownedStoreId) {
          for (const st of stores) {
            try {
              const sData = JSON.parse(st.data_json);
              if (
                sData?.ownerUid === caller.uid ||
                (caller.email && String(sData?.ownerEmail || '').toLowerCase() === caller.email)
              ) {
                ownedStoreId = st.id;
                ownedStoreName = sData?.name || null;
                ownedStoreSlug = sData?.slug || null;
                break;
              }
            } catch {}
          }
        }

        const nowIso = new Date().toISOString();
        const nowTs = isoToTimestampObj(nowIso);
        const txId = `WDR-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const txDoc = {
          id: txId,
          uid: caller.uid!,
          storeId: ownedStoreId,
          storeName: ownedStoreName,
          ownerEmail: caller.email || rawWallet.ownerEmail || null,
          type: 'withdrawal_request',
          amount,
          status: 'pending',
          phone: msisdn,
          mpesaReceipt: null,
          note,
          createdAt: nowTs,
          updatedAt: nowTs,
        };

        db.prepare(`
          INSERT INTO wallet_transactions
          (id, uid, store_id, type, amount, status, phone, mpesa_receipt, week_label, note, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          txId,
          caller.uid!,
          ownedStoreId,
          'withdrawal_request',
          amount,
          'pending',
          msisdn,
          null,
          null,
          note,
          nowIso,
          nowIso,
          JSON.stringify(txDoc)
        );

        const nextPending = pendingWithdrawal + amount;
        const nextAvailable = Math.max(0, balance - nextPending);
        const updatedWallet = {
          ...rawWallet,
          uid: caller.uid!,
          storeId: ownedStoreId,
          storeName: ownedStoreName,
          storeSlug: ownedStoreSlug,
          ownerEmail: rawWallet.ownerEmail ?? caller.email ?? null,
          ownerName: rawWallet.ownerName ?? caller.name ?? null,
          phone: msisdn,
          balance,
          totalCredited: Number(rawWallet.totalCredited || 0),
          totalWithdrawn: Number(rawWallet.totalWithdrawn || 0),
          pendingWithdrawal: nextPending,
          availableBalance: nextAvailable,
          createdAt: rawWallet.createdAt || nowTs,
          updatedAt: nowTs,
        };

        db.prepare(`
          INSERT OR REPLACE INTO store_wallets
          (uid, store_id, store_name, store_slug, owner_email, owner_name, phone, balance, total_credited, total_withdrawn, pending_withdrawal, available_balance, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          caller.uid!,
          ownedStoreId,
          ownedStoreName,
          ownedStoreSlug,
          updatedWallet.ownerEmail,
          updatedWallet.ownerName,
          msisdn,
          balance,
          updatedWallet.totalCredited,
          updatedWallet.totalWithdrawn,
          nextPending,
          nextAvailable,
          walletRow?.created_at || nowIso,
          nowIso,
          JSON.stringify(updatedWallet)
        );

        return {
          ok: true as const,
          transaction: txDoc,
          wallet: updatedWallet,
        };
      });

      if (!result.ok) {
        return send(result.status, { success: false, message: result.message });
      }

      await dispatchUserNotificationAndEmail({
        uid: caller.uid!,
        recipientEmail: result.wallet.ownerEmail || caller.email || null,
        title: 'Wallet Withdrawal Request Submitted',
        message: `Your withdrawal request of KSh ${amount.toLocaleString()} to M-Pesa ${maskPhoneNumber(msisdn)} has been queued for payout.`,
        type: 'info',
        category: 'wallet_withdrawal_requested',
        badge: 'PAYOUT PENDING',
        cardTheme: 'amber',
        details: [
          { label: 'Reference', value: result.transaction.id },
          { label: 'Amount', value: `KSh ${amount.toLocaleString()}` },
          { label: 'M-Pesa Number', value: maskPhoneNumber(msisdn) },
        ],
      }).catch(() => {});

      return send(201, {
        success: true,
        transaction: result.transaction,
        wallet: result.wallet,
        message: `Withdrawal request for KSh ${amount.toLocaleString()} to ${maskPhoneNumber(msisdn)} submitted successfully.`,
      });
    }

    if (pathname === '/api/v1/admin/wallets' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders') && !caller.hasPermission('view_analytics')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      const [wallets, stores, txs] = await Promise.all([
        dbQueryCollection('store_wallets', {}, firebaseToken),
        dbQueryCollection('stores', {}, null, { system: true }),
        dbQueryCollection('wallet_transactions', { orderByField: 'createdAt', orderByDir: 'desc' }, firebaseToken),
      ]);
      const db = getSqliteDb();
      const storeByOwnerUid = new Map<string, { id: string; data: Record<string, any> }>();
      const storeById = new Map<string, { id: string; data: Record<string, any> }>();
      for (const s of stores) {
        storeById.set(s.id, s);
        if (s.data?.ownerUid) {
          storeByOwnerUid.set(String(s.data.ownerUid), s);
        }
      }

      const walletMap = new Map<string, any>();
      for (const w of wallets) {
        const linkedStore =
          (w.data?.storeId && storeById.get(String(w.data.storeId))) || storeByOwnerUid.get(w.id) || null;
        const tier = linkedStore
          ? resolveStoreCommissionTier(db, linkedStore.id, linkedStore.data)
          : null;
        walletMap.set(w.id, {
          uid: w.id,
          ...w.data,
          storeId: w.data?.storeId ?? linkedStore?.id ?? null,
          storeName: w.data?.storeName ?? linkedStore?.data?.name ?? null,
          storeSlug: w.data?.storeSlug ?? linkedStore?.data?.slug ?? null,
          subscriptionPlan: tier?.subscriptionPlan ?? w.data?.subscriptionPlan ?? 'free',
          subscriptionPlanName: tier?.subscriptionPlanName ?? w.data?.subscriptionPlanName ?? 'Free Store Plan',
          subscriptionFee: tier?.subscriptionFee ?? w.data?.subscriptionFee ?? 0,
          subscriptionTier: tier?.subscriptionTier ?? w.data?.subscriptionTier ?? 'free',
          commissionSharePercent: tier?.commissionSharePercent ?? w.data?.commissionSharePercent ?? 50,
        });
      }

      for (const s of stores) {
        const ownerUid = String(s.data?.ownerUid || '').trim();
        if (!ownerUid || walletMap.has(ownerUid)) continue;
        const tier = resolveStoreCommissionTier(db, s.id, s.data);
        walletMap.set(ownerUid, {
          uid: ownerUid,
          storeId: s.id,
          storeName: s.data?.name || null,
          storeSlug: s.data?.slug || null,
          ownerEmail: s.data?.ownerEmail || null,
          ownerName: s.data?.ownerName || null,
          phone: s.data?.contactPhone || null,
          balance: 0,
          totalCredited: 0,
          totalWithdrawn: 0,
          pendingWithdrawal: 0,
          availableBalance: 0,
          subscriptionPlan: tier.subscriptionPlan,
          subscriptionPlanName: tier.subscriptionPlanName,
          subscriptionFee: tier.subscriptionFee,
          subscriptionTier: tier.subscriptionTier,
          commissionSharePercent: tier.commissionSharePercent,
        });
      }

      return send(200, {
        success: true,
        wallets: Array.from(walletMap.values()),
        transactions: txs.map((t) => ({ id: t.id, ...t.data })),
      });
    }

    if (pathname === '/api/v1/admin/wallets/credit' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders')) {
        return send(403, { success: false, message: 'Administrator privileges required to credit wallets.' });
      }
      const body = await parseBody(req);
      const targetUid = String(body?.uid || '').trim();
      const amount = Number(body?.amount);
      const weekLabel = typeof body?.weekLabel === 'string' && body.weekLabel.trim() ? body.weekLabel.trim().slice(0, 64) : null;
      const note = typeof body?.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 200) : null;
      if (!targetUid || !Number.isFinite(amount) || amount <= 0) {
        return send(400, { success: false, message: 'Valid target uid and positive amount are required.' });
      }

      const creditResult = withDbTransaction(() => {
        const db = getSqliteDb();
        const existingRow = db
          .prepare('SELECT data_json, created_at FROM store_wallets WHERE uid = ?')
          .get(targetUid) as { data_json?: string; created_at?: string } | undefined;
        const prev = existingRow?.data_json ? JSON.parse(existingRow.data_json) : {};
        const pendingRows = db
          .prepare("SELECT amount FROM wallet_transactions WHERE uid = ? AND type = 'withdrawal_request' AND status = 'pending'")
          .all(targetUid) as Array<{ amount: number }>;
        const pendingWithdrawal = pendingRows.reduce((s, r) => s + Number(r.amount || 0), 0);

        const nowIso = new Date().toISOString();
        const nowTs = isoToTimestampObj(nowIso);
        const nextBalance = Number(prev.balance || 0) + amount;
        const nextTotalCredited = Number(prev.totalCredited || 0) + amount;
        const nextAvailable = Math.max(0, nextBalance - pendingWithdrawal);

        const txId = `WCR-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const txDoc = {
          id: txId,
          uid: targetUid,
          storeId: body?.storeId ?? prev.storeId ?? null,
          storeName: body?.storeName ?? prev.storeName ?? null,
          ownerEmail: body?.ownerEmail ?? prev.ownerEmail ?? null,
          type: 'commission_credit',
          amount,
          status: 'completed',
          weekLabel,
          note,
          createdBy: caller.email || caller.uid,
          createdAt: nowTs,
          updatedAt: nowTs,
        };

        db.prepare(`
          INSERT INTO wallet_transactions
          (id, uid, store_id, type, amount, status, phone, mpesa_receipt, week_label, note, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          txId,
          targetUid,
          txDoc.storeId,
          'commission_credit',
          amount,
          'completed',
          null,
          null,
          weekLabel,
          note,
          nowIso,
          nowIso,
          JSON.stringify(txDoc)
        );

        const nextWallet = {
          ...prev,
          uid: targetUid,
          storeId: txDoc.storeId,
          storeName: txDoc.storeName,
          storeSlug: body?.storeSlug ?? prev.storeSlug ?? null,
          ownerEmail: txDoc.ownerEmail,
          ownerName: body?.ownerName ?? prev.ownerName ?? null,
          phone: body?.phone ?? prev.phone ?? null,
          balance: nextBalance,
          totalCredited: nextTotalCredited,
          totalWithdrawn: Number(prev.totalWithdrawn || 0),
          pendingWithdrawal,
          availableBalance: nextAvailable,
          lastWeekLabel: weekLabel || prev.lastWeekLabel || null,
          lastCreditedAt: nowTs,
          createdAt: prev.createdAt || nowTs,
          updatedAt: nowTs,
        };

        db.prepare(`
          INSERT OR REPLACE INTO store_wallets
          (uid, store_id, store_name, store_slug, owner_email, owner_name, phone, balance, total_credited, total_withdrawn, pending_withdrawal, available_balance, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          targetUid,
          nextWallet.storeId,
          nextWallet.storeName,
          nextWallet.storeSlug,
          nextWallet.ownerEmail,
          nextWallet.ownerName,
          nextWallet.phone,
          nextBalance,
          nextTotalCredited,
          nextWallet.totalWithdrawn,
          pendingWithdrawal,
          nextAvailable,
          existingRow?.created_at || nowIso,
          nowIso,
          JSON.stringify(nextWallet)
        );

        return { wallet: nextWallet, transaction: txDoc };
      });

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'CREDIT_STORE_WALLET',
        targetType: 'store_wallets',
        targetId: targetUid,
        details: { amount, weekLabel },
      });

      await dispatchUserNotificationAndEmail({
        uid: targetUid,
        recipientEmail: creditResult.wallet.ownerEmail || null,
        title: 'Store Wallet Credited!',
        message: `Your store wallet was credited with KSh ${amount.toLocaleString()}${weekLabel ? ` (${weekLabel})` : ''}.`,
        type: 'success',
        category: 'wallet_credited',
        badge: 'WALLET CREDIT',
        cardTheme: 'emerald',
        details: [
          { label: 'Credited Amount', value: `+KSh ${amount.toLocaleString()}` },
          { label: 'Available Balance', value: `KSh ${Number(creditResult.wallet.availableBalance || 0).toLocaleString()}` },
        ],
      }).catch(() => {});

      return send(201, { success: true, ...creditResult });
    }

    if (pathname.startsWith('/api/v1/admin/wallets/withdrawals/') && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders')) {
        return send(403, { success: false, message: 'Administrator privileges required to process withdrawals.' });
      }
      const txId = decodeURIComponent(pathname.replace('/api/v1/admin/wallets/withdrawals/', '').trim());
      const body = await parseBody(req);
      const action = body?.action === 'reject' ? 'reject' : 'approve';
      const mpesaReceipt = typeof body?.mpesaReceipt === 'string' ? body.mpesaReceipt.trim().slice(0, 64) : null;

      const out = withDbTransaction(() => {
        const db = getSqliteDb();
        const txRow = db
          .prepare('SELECT data_json, created_at FROM wallet_transactions WHERE id = ?')
          .get(txId) as { data_json?: string; created_at?: string } | undefined;
        if (!txRow?.data_json) {
          return { ok: false as const, status: 404, message: 'Withdrawal request not found.' };
        }
        const tx = JSON.parse(txRow.data_json);
        if (tx.type !== 'withdrawal_request' || tx.status !== 'pending') {
          return { ok: false as const, status: 400, message: 'Only pending withdrawal requests can be processed.' };
        }

        const nowIso = new Date().toISOString();
        const nowTs = isoToTimestampObj(nowIso);
        const walletRow = db
          .prepare('SELECT data_json, created_at FROM store_wallets WHERE uid = ?')
          .get(tx.uid) as { data_json?: string; created_at?: string } | undefined;
        const prevWallet = walletRow?.data_json ? JSON.parse(walletRow.data_json) : { uid: tx.uid, balance: 0, totalCredited: 0, totalWithdrawn: 0 };

        const amt = Number(tx.amount || 0);
        const nextStatus = action === 'approve' ? 'paid' : 'rejected';
        const nextTx = {
          ...tx,
          status: nextStatus,
          mpesaReceipt: action === 'approve' ? (mpesaReceipt || tx.mpesaReceipt || null) : null,
          processedBy: caller.email || caller.uid,
          processedAt: nowTs,
          updatedAt: nowTs,
        };

        db.prepare(`
          INSERT OR REPLACE INTO wallet_transactions
          (id, uid, store_id, type, amount, status, phone, mpesa_receipt, week_label, note, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          txId,
          nextTx.uid,
          nextTx.storeId || null,
          'withdrawal_request',
          amt,
          nextStatus,
          nextTx.phone || null,
          nextTx.mpesaReceipt || null,
          nextTx.weekLabel || null,
          nextTx.note || null,
          txRow.created_at || nowIso,
          nowIso,
          JSON.stringify(nextTx)
        );

        const pendingRows = db
          .prepare("SELECT amount FROM wallet_transactions WHERE uid = ? AND type = 'withdrawal_request' AND status = 'pending'")
          .all(tx.uid) as Array<{ amount: number }>;
        const pendingWithdrawal = pendingRows.reduce((s, r) => s + Number(r.amount || 0), 0);

        const nextBalance =
          action === 'approve' ? Math.max(0, Number(prevWallet.balance || 0) - amt) : Number(prevWallet.balance || 0);
        const nextTotalWithdrawn =
          action === 'approve' ? Number(prevWallet.totalWithdrawn || 0) + amt : Number(prevWallet.totalWithdrawn || 0);
        const nextAvailable = Math.max(0, nextBalance - pendingWithdrawal);

        const updatedWallet = {
          ...prevWallet,
          uid: tx.uid,
          balance: nextBalance,
          totalWithdrawn: nextTotalWithdrawn,
          pendingWithdrawal,
          availableBalance: nextAvailable,
          updatedAt: nowTs,
        };

        db.prepare(`
          INSERT OR REPLACE INTO store_wallets
          (uid, store_id, store_name, store_slug, owner_email, owner_name, phone, balance, total_credited, total_withdrawn, pending_withdrawal, available_balance, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          tx.uid,
          updatedWallet.storeId || null,
          updatedWallet.storeName || null,
          updatedWallet.storeSlug || null,
          updatedWallet.ownerEmail || null,
          updatedWallet.ownerName || null,
          updatedWallet.phone || null,
          nextBalance,
          Number(updatedWallet.totalCredited || 0),
          nextTotalWithdrawn,
          pendingWithdrawal,
          nextAvailable,
          walletRow?.created_at || nowIso,
          nowIso,
          JSON.stringify(updatedWallet)
        );

        return { ok: true as const, transaction: nextTx, wallet: updatedWallet };
      });

      if (!out.ok) {
        return send(out.status, { success: false, message: out.message });
      }

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: action === 'approve' ? 'APPROVE_WALLET_WITHDRAWAL' : 'REJECT_WALLET_WITHDRAWAL',
        targetType: 'wallet_transactions',
        targetId: txId,
        details: { mpesaReceipt },
      });

      await dispatchUserNotificationAndEmail({
        uid: out.transaction.uid,
        recipientEmail: out.transaction.ownerEmail || out.wallet.ownerEmail || null,
        title: action === 'approve' ? 'Wallet Payout Completed' : 'Wallet Withdrawal Declined',
        message:
          action === 'approve'
            ? `Your M-Pesa payout of KSh ${Number(out.transaction.amount || 0).toLocaleString()} has been approved and sent.${mpesaReceipt ? ` Receipt: ${mpesaReceipt}` : ''}`
            : `Your withdrawal request of KSh ${Number(out.transaction.amount || 0).toLocaleString()} was declined and funds returned to your available balance.`,
        type: action === 'approve' ? 'success' : 'error',
        category: action === 'approve' ? 'wallet_withdrawal_approved' : 'wallet_withdrawal_rejected',
        badge: action === 'approve' ? 'PAYOUT SENT' : 'PAYOUT DECLINED',
        cardTheme: action === 'approve' ? 'emerald' : 'crimson',
        details: [
          { label: 'Amount', value: `KSh ${Number(out.transaction.amount || 0).toLocaleString()}` },
          ...(mpesaReceipt ? [{ label: 'M-Pesa Receipt', value: mpesaReceipt }] : []),
        ],
      }).catch(() => {});

      return send(200, { success: true, transaction: out.transaction, wallet: out.wallet });
    }

    // 1a-sub. Strict Store Owner Subscription Endpoints (SQLite Ledger + Strict Period Enforcement)
    if (pathname.startsWith('/api/v1/stores/') && pathname.endsWith('/subscriptions') && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      const storeIdOrSlug = decodeURIComponent(
        pathname.replace('/api/v1/stores/', '').replace(/\/subscriptions$/, '').trim()
      );
      if (!storeIdOrSlug) {
        return send(400, { success: false, message: 'Store identifier is required.' });
      }
      enforceExpiredStoreSubscriptions();
      let storeSnap = await dbGetDoc('stores', storeIdOrSlug, null, { system: true });
      if (!storeSnap.exists) {
        const bySlug = await dbQueryCollection(
          'stores',
          { filters: [{ field: 'slug', op: '==', value: storeIdOrSlug.toLowerCase() }], limitCount: 1 },
          null,
          { system: true }
        );
        if (bySlug.length > 0) {
          storeSnap = { exists: true, id: bySlug[0].id, data: bySlug[0].data };
        }
      }
      if (!storeSnap.exists || !storeSnap.data) {
        return send(404, { success: false, message: 'Store not found.' });
      }
      const stData = storeSnap.data;
      const isStaff =
        Array.isArray(stData.staff) &&
        stData.staff.some((m: any) => caller.email && String(m?.email || '').toLowerCase() === caller.email);
      if (!caller.isAdmin && stData.ownerUid !== caller.uid && !isStaff) {
        return send(403, { success: false, message: 'Not authorized to inspect subscriptions for this store.' });
      }

      const subDocs = await dbQueryCollection(
        'store_subscriptions',
        { filters: [{ field: 'storeId', op: '==', value: storeSnap.id }], orderByField: 'createdAt', orderByDir: 'desc' },
        null,
        { system: true }
      );
      const subscriptions = subDocs.map((d) => ({ id: d.id, ...d.data }));
      const activeSub = subscriptions.find((s: any) => s.status === 'active') || null;
      const isActiveWithinPeriod = isStoreSubscriptionActiveNow(stData);
      const expiresAtMs = stData.subscription?.expiresAt ? Date.parse(String(stData.subscription.expiresAt)) : 0;
      const remainingMs = isActiveWithinPeriod && Number.isFinite(expiresAtMs) && expiresAtMs > Date.now() ? expiresAtMs - Date.now() : 0;
      const remainingDays = remainingMs > 0 ? Math.ceil(remainingMs / (24 * 60 * 60 * 1000)) : 0;

      return send(200, {
        success: true,
        store: { id: storeSnap.id, ...stData },
        activeSubscription: activeSub,
        isActiveWithinPeriod,
        remainingMs,
        remainingDays,
        subscriptions,
      });
    }

    if (pathname.startsWith('/api/v1/stores/') && pathname.endsWith('/subscriptions/activate') && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const storeIdOrSlug = decodeURIComponent(
        pathname.replace('/api/v1/stores/', '').replace(/\/subscriptions\/activate$/, '').trim()
      );
      if (!storeIdOrSlug) {
        return send(400, { success: false, message: 'Store identifier is required.' });
      }
      enforceExpiredStoreSubscriptions();

      let storeSnap = await dbGetDoc('stores', storeIdOrSlug, null, { system: true });
      if (!storeSnap.exists) {
        const bySlug = await dbQueryCollection(
          'stores',
          { filters: [{ field: 'slug', op: '==', value: storeIdOrSlug.toLowerCase() }], limitCount: 1 },
          null,
          { system: true }
        );
        if (bySlug.length > 0) {
          storeSnap = { exists: true, id: bySlug[0].id, data: bySlug[0].data };
        }
      }
      if (!storeSnap.exists || !storeSnap.data) {
        return send(404, { success: false, message: 'Store not found.' });
      }
      const stData = storeSnap.data;
      if (!caller.isAdmin && stData.ownerUid !== caller.uid) {
        return send(403, { success: false, message: 'Only the store owner or an administrator can activate this subscription.' });
      }

      const body = await parseBody(req);
      const requestedPlanId = String(body?.planId || body?.plan || stData.subscription?.plan || 'starter').trim();
      const planSnap = await dbGetDoc('subscription_plans', requestedPlanId, null, { system: true }).catch(() => null);
      const planDoc = planSnap?.exists && planSnap.data ? planSnap.data : null;

      const receiptInput = String(body?.mpesaReceipt || body?.orderId || '').trim();
      const db = getSqliteDb();

      let paidOrder: { id: string; amount: number; mpesa_ref?: string } | null = null;
      if (receiptInput) {
        const row = db
          .prepare("SELECT id, amount, mpesa_ref FROM orders WHERE (id = ? OR mpesa_ref = ?) AND category = 'subscription' AND status = 'completed' LIMIT 1")
          .get(receiptInput, receiptInput) as { id: string; amount: number; mpesa_ref?: string } | undefined;
        if (row) paidOrder = row;
      }

      const isFreePlan = Boolean(planDoc && planDoc.active !== false && Number(planDoc.price ?? 1) <= 0);
      if (!caller.isAdmin && !paidOrder && !isFreePlan) {
        return send(403, {
          success: false,
          code: 'PAYMENT_REQUIRED',
          message: 'Store subscription activation requires a confirmed M-Pesa subscription payment or administrator approval.',
        });
      }

      const authoritativeDurationDays = caller.isAdmin
        ? Math.max(1, Math.round(Number(body?.durationDays ?? planDoc?.durationDays ?? 30)))
        : Math.max(1, Math.round(Number(planDoc?.durationDays ?? stData.subscription?.durationDays ?? 30)));
      const authoritativeAmount = paidOrder
        ? Number(paidOrder.amount)
        : caller.isAdmin
        ? Number(body?.amount ?? body?.monthlyFee ?? planDoc?.price ?? 1000)
        : 0;
      const planName = String(planDoc?.name || body?.planName || stData.subscription?.planName || 'Store Subscription');

      // Compute strict period window (1 month = 30 days -> strictly 1 calendar month)
      const strictWindow = computeStrictSubscriptionWindow(authoritativeDurationDays, new Date());
      const activated = recordStoreSubscriptionActivation({
        storeId: storeSnap.id,
        planId: requestedPlanId,
        planName,
        amount: authoritativeAmount,
        durationDays: strictWindow.durationDays,
        mpesaReceipt: paidOrder?.mpesa_ref || receiptInput || (caller.isAdmin ? `ADMIN-ACTIVATED-${Date.now()}` : null),
        orderId: paidOrder?.id || (body?.orderId ? String(body.orderId) : null),
        activatedAt: strictWindow.activatedAt,
        expiresAt: strictWindow.expiresAt,
        actorUid: caller.uid,
      });

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'ACTIVATE_STORE_SUBSCRIPTION',
        targetType: 'store_subscriptions',
        targetId: storeSnap.id,
        details: {
          planId: requestedPlanId,
          durationDays: strictWindow.durationDays,
          expiresAt: activated.subscriptionRecord.expiresAt,
          mpesaReceipt: activated.subscriptionRecord.mpesaReceipt,
        },
      });

      const subOwnerEmail = String(stData.ownerEmail || stData.contactEmail || '').trim().toLowerCase();
      await dispatchUserNotificationAndEmail({
        uid: stData.ownerUid ? String(stData.ownerUid) : caller.uid,
        recipientEmail: subOwnerEmail || null,
        title: `Store Subscription Active: ${stData.name || storeSnap.id}`,
        message: `Your ${planName} subscription is active until ${new Date(activated.subscriptionRecord.expiresAt).toLocaleDateString('en-KE')}.`,
        type: 'success',
        category: 'store_subscription_activated',
        badge: 'SUBSCRIPTION ACTIVE',
        cardTheme: 'emerald',
        details: [
          { label: 'Store', value: `${stData.name || storeSnap.id} (${stData.storeNumber || storeSnap.id})` },
          { label: 'Plan', value: planName },
          { label: 'Amount', value: authoritativeAmount > 0 ? `KSh ${authoritativeAmount.toLocaleString()}` : 'Free Plan' },
          { label: 'Expires On', value: new Date(activated.subscriptionRecord.expiresAt).toLocaleDateString('en-KE') },
        ],
      }).catch(() => {});

      return send(200, {
        success: true,
        store: activated.store,
        subscriptionRecord: activated.subscriptionRecord,
        message: `Store subscription active strictly for ${strictWindow.durationDays === 30 ? '1 month' : `${strictWindow.durationDays} days`} until ${activated.subscriptionRecord.expiresAt}.`,
      });
    }

    if (pathname === '/api/v1/admin/subscriptions' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users') && !caller.hasPermission('view_analytics')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      enforceExpiredStoreSubscriptions();
      const subDocs = await dbQueryCollection(
        'store_subscriptions',
        { orderByField: 'createdAt', orderByDir: 'desc' },
        null,
        { system: true }
      );
      const subscriptions = subDocs.map((d) => ({ id: d.id, ...d.data }));
      const summary = {
        total: subscriptions.length,
        active: subscriptions.filter((s: any) => s.status === 'active').length,
        expired: subscriptions.filter((s: any) => s.status === 'expired').length,
        superseded: subscriptions.filter((s: any) => s.status === 'superseded').length,
      };
      return send(200, { success: true, summary, subscriptions });
    }

    // 1a-ext. Super-Admin-Only Instalipa API Keys Management & Airtime Retry Routes
    if (pathname === '/api/v1/admin/instalipa-config') {
      const authCheck = await verifySuperAdminRequest(firebaseToken);
      if (!authCheck.ok) {
        return send(authCheck.status, {
          success: false,
          error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
          message: authCheck.message,
        });
      }

      if (req.method === 'GET') {
        const cfg = await resolveInstalipaConfig(firebaseToken);
        return send(200, {
          success: true,
          config: buildMaskedInstalipaSummary(cfg),
        });
      }

      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await parseBody(req);
        const current = await resolveInstalipaConfig(firebaseToken);
        const nextApiKey =
          typeof body.apiKey === 'string' && body.apiKey.trim()
            ? body.apiKey.trim()
            : current.apiKey;
        const nextSecretKey =
          typeof body.secretKey === 'string' && body.secretKey.trim()
            ? body.secretKey.trim()
            : current.secretKey;
        const nextAccountId =
          typeof body.accountId === 'string'
            ? body.accountId.trim()
            : current.accountId;
        const nextApiUrl =
          typeof body.apiUrl === 'string' && body.apiUrl.trim()
            ? body.apiUrl.trim()
            : current.apiUrl || DEFAULT_INSTALIPA_API_URL;
        const nextEnvironment: 'sandbox' | 'production' =
          body.environment === 'sandbox' ? 'sandbox' : body.environment === 'production' ? 'production' : current.environment || 'production';
        const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : current.enabled;

        const updatedDoc: InstalipaRuntimeConfig = {
          keyId: INSTALIPA_CONFIG_DOC_ID,
          name: 'Instalipa Airtime Gateway',
          enabled: nextEnabled,
          environment: nextEnvironment,
          apiUrl: nextApiUrl.slice(0, 256),
          apiKey: nextApiKey.slice(0, 512),
          secretKey: nextSecretKey.slice(0, 512),
          accountId: nextAccountId.slice(0, 128),
          updatedBy: (authCheck.user.email || authCheck.user.uid).slice(0, 128),
          updatedAt: { __serverTimestamp: true },
        };

        await dbSetDoc('api_keys', INSTALIPA_CONFIG_DOC_ID, updatedDoc, false, firebaseToken);
        logAdminActivity({
          actorUid: authCheck.user.uid,
          actorEmail: authCheck.user.email,
          action: 'UPDATE_INSTALIPA_CONFIG',
          targetType: 'api_keys',
          targetId: INSTALIPA_CONFIG_DOC_ID,
          details: { enabled: nextEnabled, environment: nextEnvironment },
        });
        const cachedCfg: InstalipaRuntimeConfig = {
          ...updatedDoc,
          updatedAt: new Date().toISOString(),
        };
        saveInstalipaRuntimeCache(cachedCfg);
        return send(200, {
          success: true,
          message: 'Instalipa API configuration saved securely in SQLite (Super Admin only).',
          config: buildMaskedInstalipaSummary(cachedCfg),
        });
      }

      return send(405, { success: false, message: 'Method not allowed.' });
    }

    if (pathname === '/api/v1/admin/airtime/dispatch' && req.method === 'POST') {
      const authCheck = await verifySuperAdminRequest(firebaseToken);
      if (!authCheck.ok) {
        return send(authCheck.status, {
          success: false,
          error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
          message: authCheck.message,
        });
      }

      const body = await parseBody(req);
      const targetOrderId = String(body?.orderId || '').trim();
      if (!targetOrderId) {
        return send(400, { success: false, message: 'orderId is required.' });
      }

      const orderSnap = await dbGetDoc('orders', targetOrderId, firebaseToken).catch(() => null);
      if (!orderSnap?.exists || !orderSnap.data) {
        return send(404, { success: false, message: 'Order not found.' });
      }
      const ord = orderSnap.data;
      if (ord.status !== 'completed') {
        return send(400, {
          success: false,
          message: 'Airtime can only be dispatched after M-Pesa payment completion is confirmed.',
        });
      }

      const result = await dispatchInstalipaAirtimeForOrder({
        orderId: targetOrderId,
        checkoutRequestId: ord.checkoutRequestId || null,
        recipientPhone: String(ord.recipientPhone || ''),
        payerPhone: String(ord.payerPhone || ''),
        amount: Number(ord.amount || 0),
        paidAmount: Number(ord.amount || 0),
        network: String(ord.network || 'Safaricom'),
        mpesaRef: String(ord.mpesaRef || targetOrderId),
        firebaseToken,
        forceRetry: true,
      });

      logAdminActivity({
        actorUid: authCheck.user.uid,
        actorEmail: authCheck.user.email,
        action: 'MANUAL_AIRTIME_DISPATCH',
        targetType: 'orders',
        targetId: targetOrderId,
        details: { airtimeStatus: result.airtimeStatus },
      });

      return send(200, {
        success: result.airtimeStatus === 'dispatched',
        orderId: targetOrderId,
        ...result,
      });
    }

    // Admin Dashboard Summary & Monitoring Endpoints
    if (pathname === '/api/v1/admin/dashboard' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('view_analytics')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      return send(200, { success: true, stats: getAdminDashboardStats() });
    }

    if (pathname === '/api/v1/admin/activities' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('view_analytics')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      const logs = await dbQueryCollection('admin_activity_logs', {}, firebaseToken);
      return send(200, {
        success: true,
        count: logs.length,
        activities: logs.map((d) => d.data),
      });
    }

    if (pathname === '/api/v1/admin/orders' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders') && !caller.hasPermission('view_analytics')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      let rows = await dbQueryCollection('orders', { orderByField: 'createdAt', orderByDir: 'desc' }, firebaseToken);
      const statusFilter = searchParams.get('status');
      const searchFilter = (searchParams.get('search') || '').trim().toLowerCase();
      if (statusFilter && statusFilter !== 'all') {
        rows = rows.filter((r) => r.data?.status === statusFilter);
      }
      if (searchFilter) {
        rows = rows.filter((r) =>
          [r.id, r.data?.bundleName, r.data?.recipientPhone, r.data?.payerPhone, r.data?.mpesaRef, r.data?.userEmail]
            .some((v) => String(v || '').toLowerCase().includes(searchFilter))
        );
      }
      return send(200, {
        success: true,
        count: rows.length,
        orders: rows.map((r) => ({ id: r.id, ...r.data })),
      });
    }

    if (pathname === '/api/v1/admin/payments' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders') && !caller.hasPermission('view_analytics')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      runPendingPaymentExpirySweep();
      let payments = await dbQueryCollection('payments', { orderByField: 'createdAt', orderByDir: 'desc' }, firebaseToken);
      const callbacks = await dbQueryCollection('payment_callbacks', { orderByField: 'updatedAt', orderByDir: 'desc' }, firebaseToken);
      const statusFilter = searchParams.get('status');
      const searchFilter = (searchParams.get('search') || '').trim().toLowerCase();
      if (statusFilter && statusFilter !== 'all') {
        payments = payments.filter((p) => String(p.data?.status || '').toUpperCase() === statusFilter.toUpperCase());
      }
      if (searchFilter) {
        payments = payments.filter((p) =>
          [p.id, p.data?.orderId, p.data?.mpesaCode, p.data?.checkoutRequestId, p.data?.payerPhone, p.data?.accountReference]
            .some((v) => String(v || '').toLowerCase().includes(searchFilter))
        );
      }
      return send(200, {
        success: true,
        count: payments.length,
        payments: payments.map((p) => ({ id: p.id, ...p.data })),
        callbacks: callbacks.map((c) => ({ id: c.id, ...c.data })),
      });
    }

    if (pathname.startsWith('/api/v1/admin/payments/') && pathname.endsWith('/reconcile') && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders')) {
        return send(403, { success: false, message: 'Administrator privileges required to reconcile payments.' });
      }
      runPendingPaymentExpirySweep();
      const paymentId = decodeURIComponent(
        pathname.replace('/api/v1/admin/payments/', '').replace(/\/reconcile$/, '').trim()
      );
      const body = await parseBody(req);
      const mpesaCode = sanitizeMpesaOrderId(body?.mpesaCode);
      if (!mpesaCode) {
        return send(400, { success: false, message: 'Valid M-Pesa transaction code is required for reconciliation.' });
      }
      const paySnap = await dbGetDoc('payments', paymentId, null, { system: true });
      if (!paySnap.exists || !paySnap.data) {
        return send(404, { success: false, message: 'Payment record not found.' });
      }
      const pay = paySnap.data;
      const expiryCheck = checkPaymentWindowExpiredAfter2Hours({
        paymentId,
        orderId: pay.orderId || null,
        checkoutRequestId: pay.checkoutRequestId || null,
      });
      if (expiryCheck.expired && !expiryCheck.alreadyCompleted) {
        const expMsg = 'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as FAILED).';
        upsertPaymentRecord({
          id: paymentId,
          orderId: pay.orderId || null,
          paymentMethod: pay.paymentMethod || 'till',
          amount: Number(pay.amount || 0),
          checkoutRequestId: pay.checkoutRequestId || null,
          status: 'FAILED',
          failureReason: expMsg,
          expiredAfter2Hours: true,
        });
        if (pay.orderId) {
          await safeUpdateOrderInDb(String(pay.orderId), {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: expMsg,
            expiredAfter2Hours: true,
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(400, {
          success: false,
          status: 'FAILED',
          message: expMsg,
        });
      }
      const promotedId = await promoteOrderToMpesaReceipt(
        pay.orderId,
        pay.checkoutRequestId,
        mpesaCode,
        {
          paidAmount: Number(body?.paidAmount || pay.amount || 0),
          callbackPhone: pay.payerPhone || null,
          resultDesc: 'Admin-verified reconciliation',
        },
        firebaseToken
      );

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'RECONCILE_MANUAL_PAYMENT',
        targetType: 'payments',
        targetId: paymentId,
        details: { mpesaCode, promotedOrderId: promotedId },
      });

      return send(200, {
        success: true,
        paymentId,
        orderId: promotedId,
        mpesaCode,
        message: `Payment ${paymentId} reconciled with M-Pesa receipt ${mpesaCode}.`,
      });
    }

    // 1b. Server-Side Harsh Password Security Validation
    if (pathname === '/api/v1/security/validate-password' && req.method === 'POST') {
      const body = await parseBody(req);
      const pwd = typeof body?.password === 'string' ? body.password : '';
      const check = validateHarshPassword(pwd);
      return send(body?.enforce && !check.valid ? 400 : 200, {
        success: check.valid,
        ...check,
      });
    }

    // 1b. Direct Public Stores List Endpoint (GET /api/stores or /api/v1/stores)
    if (pathname === '/api/v1/stores' && req.method === 'GET') {
      try {
        const storeDocs = await dbQueryCollection('stores', {}, firebaseToken);
        const stores = storeDocs
          .map((d) => ({ ...d.data, id: d.id }))
          .sort((a: any, b: any) => {
            const aSec = typeof a?.createdAt?.seconds === 'number' ? a.createdAt.seconds : 0;
            const bSec = typeof b?.createdAt?.seconds === 'number' ? b.createdAt.seconds : 0;
            if (bSec !== aSec) return bSec - aSec;
            return String(a?.name || '').localeCompare(String(b?.name || ''));
          });
        return send(200, {
          success: true,
          count: stores.length,
          stores,
        });
      } catch (err: any) {
        const status = mapDbErrorStatus(err);
        console.error('[GET /api/v1/stores Error]:', err);
        return send(status >= 400 && status < 500 ? status : 500, {
          success: false,
          error: 'StoresLoadError',
          message: err?.message || 'Failed to load stores from database.',
        });
      }
    }

    // 1c. Strict Three-Tier Backend <-> SQLite Gateway Routes
    if (pathname === '/api/v1/db/query' && req.method === 'POST') {
      try {
        const body = await parseBody(req);
        const collectionName = String(body?.collection || '').trim();
        if (!collectionName) {
          return send(400, {
            success: false,
            error: 'InvalidQueryRequest',
            message: 'Collection name is required.',
          });
        }
        if (['orders', 'payments', 'payment_callbacks'].includes(collectionName.toLowerCase())) {
          runPendingPaymentExpirySweep();
        }
        const docs = await dbQueryCollection(
          collectionName,
          {
            filters: Array.isArray(body?.filters) ? body.filters : undefined,
            orderByField: typeof body?.orderByField === 'string' ? body.orderByField : undefined,
            orderByDir: body?.orderByDir === 'desc' ? 'desc' : 'asc',
            limitCount: typeof body?.limitCount === 'number' ? body.limitCount : undefined,
          },
          firebaseToken
        );
        return send(200, { success: true, docs });
      } catch (err: any) {
        const status = mapDbErrorStatus(err);
        console.error('[POST /api/v1/db/query Error]:', err);
        return send(status >= 400 && status < 500 ? status : 500, {
          success: false,
          error: status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'DatabaseQueryError',
          message: err?.message || 'Failed to execute database query.',
        });
      }
    }

    if (pathname.startsWith('/api/v1/db/doc/')) {
      const rest = pathname.replace('/api/v1/db/doc/', '').replace(/^\/+|\/+$/g, '');
      const parts = rest.split('/').filter(Boolean);
      const collectionName = decodeURIComponent(parts[0] || '');
      const docId = parts[1] ? decodeURIComponent(parts[1]) : '';

      if (req.method === 'GET' && docId) {
        if (['orders', 'payments', 'payment_callbacks'].includes(collectionName.toLowerCase())) {
          runPendingPaymentExpirySweep();
        }
        const result = await dbGetDoc(collectionName, docId, firebaseToken);
        return send(200, { success: true, ...result });
      }
      if (req.method === 'POST' && !docId) {
        const body = await parseBody(req);
        const docPayload =
          body && typeof body.data === 'object' && body.data !== null
            ? body.data
            : body && typeof body === 'object'
            ? body
            : {};
        const created = await dbAddDoc(collectionName, docPayload, firebaseToken);
        return send(201, { success: true, ...created });
      }
      if (req.method === 'PUT' && docId) {
        const body = await parseBody(req);
        const docPayload =
          body && typeof body.data === 'object' && body.data !== null
            ? body.data
            : body && typeof body === 'object'
            ? body
            : {};
        const saved = await dbSetDoc(collectionName, docId, docPayload, Boolean(body?.merge), firebaseToken);
        return send(200, { success: true, ...saved });
      }
      if (req.method === 'PATCH' && docId) {
        const body = await parseBody(req);
        const docPayload =
          body && typeof body.data === 'object' && body.data !== null
            ? body.data
            : body && typeof body === 'object'
            ? body
            : {};
        const updated = await dbUpdateDoc(collectionName, docId, docPayload, firebaseToken);
        return send(200, { success: true, ...updated });
      }
      if (req.method === 'DELETE' && docId) {
        const removed = await dbDeleteDoc(collectionName, docId, firebaseToken);
        return send(200, { success: true, ...removed });
      }
      return send(405, { success: false, message: 'Method or document path not allowed.' });
    }

    // Offers & Packages endpoints (SQLite -> Backend -> Frontend / Admin)
    if (
      (pathname === '/api/v1/offers' || pathname === '/api/v1/packages' || pathname === '/api/v1/bundles') &&
      req.method === 'GET'
    ) {
      const isOffersPublicEndpoint = pathname === '/api/v1/offers';
      const includeInactive =
        searchParams.get('includeInactive') === 'true' ||
        (isOffersPublicEndpoint && searchParams.get('includeInactive') !== 'false');
      const network = searchParams.get('network');
      const category = searchParams.get('category');
      const storeIdFilter = searchParams.get('storeId');
      const search = (searchParams.get('search') || '').trim().toLowerCase();

      const dbDocs = await dbQueryCollection('bundles', {}, firebaseToken);
      let filtered = dbDocs.map((d) => ({ id: d.id, ...d.data }));
      filtered.sort((a: any, b: any) => (a.order ?? 99) - (b.order ?? 99));

      if (!includeInactive) {
        filtered = filtered.filter((b: any) => b.active !== false);
      }
      if (storeIdFilter && storeIdFilter !== 'all') {
        if (storeIdFilter === 'main') {
          filtered = filtered.filter((b: any) => !b.storeId || b.storeId === 'main');
        } else {
          filtered = filtered.filter((b: any) => b.storeId === storeIdFilter);
        }
      }
      if (network && network !== 'all') {
        filtered = filtered.filter((b: any) => b.network === network || String(b.networkName || '').toLowerCase() === network.toLowerCase());
      }
      if (category && category !== 'all') {
        filtered = filtered.filter((b: any) => b.category === category);
      }
      if (search) {
        filtered = filtered.filter((b: any) =>
          [b.name, b.description, b.networkName, b.category, b.tag, b.validity]
            .some((v) => String(v || '').toLowerCase().includes(search))
        );
      }

      return send(200, {
        success: true,
        count: filtered.length,
        offers: filtered,
        packages: filtered,
        bundles: filtered,
        message: `Successfully loaded ${filtered.length} telecom offers from SQLite database.`,
      });
    }

    // GET /api/v1/offers/:id
    if (
      (pathname.startsWith('/api/v1/offers/') || pathname.startsWith('/api/v1/bundles/')) &&
      req.method === 'GET'
    ) {
      const offerId = decodeURIComponent(
        pathname.replace('/api/v1/offers/', '').replace('/api/v1/bundles/', '').trim()
      );
      if (!offerId || offerId.includes('/')) {
        return send(400, { success: false, message: 'Invalid offer ID.' });
      }
      const docSnap = await dbGetDoc('bundles', offerId, firebaseToken);
      if (!docSnap.exists || !docSnap.data) {
        return send(404, { success: false, message: 'Offer not found.' });
      }
      return send(200, { success: true, offer: { id: docSnap.id, ...docSnap.data } });
    }

    // POST /api/v1/offers or /api/v1/admin/offers - Create Offer
    if (
      (pathname === '/api/v1/offers' || pathname === '/api/v1/bundles' || pathname === '/api/v1/admin/offers') &&
      req.method === 'POST'
    ) {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const name = String(body?.name || '').trim();
      const price = Number(body?.price);
      const validity = String(body?.validity || '').trim();
      if (!name || isNaN(price) || price < 0 || !validity) {
        return send(400, {
          success: false,
          error: 'BadRequest',
          message: 'Valid offer name, non-negative price, and validity period are required.',
        });
      }
      const netKey = ['saf', 'air', 'tel'].includes(body?.network) ? body.network : 'saf';
      const defaultNetName = netKey === 'air' ? 'Airtel' : netKey === 'tel' ? 'Telkom' : 'Safaricom';
      const offerPayload: Record<string, any> = {
        name: name.slice(0, 100),
        description: body?.description ? String(body.description).slice(0, 500) : '',
        category: ['data', 'sms', 'minutes', 'airtime'].includes(body?.category) ? body.category : 'data',
        offerCategory: String(body?.offerCategory || 'bingwa').slice(0, 50),
        network: netKey,
        networkName: String(body?.networkName || defaultNetName).slice(0, 50),
        dataQuantity: body?.dataQuantity ? String(body.dataQuantity).slice(0, 50) : null,
        validity: validity.slice(0, 50),
        price,
        originalPrice: body?.originalPrice !== undefined && body?.originalPrice !== null ? Number(body.originalPrice) : null,
        imageUrl: body?.imageUrl ? String(body.imageUrl).slice(0, 512) : null,
        tag: body?.tag !== undefined ? String(body.tag).slice(0, 100) : '',
        active: body?.active !== false,
        featured: Boolean(body?.featured),
        order: typeof body?.order === 'number' ? body.order : 99,
        storeId: body?.storeId && body.storeId !== 'main' ? String(body.storeId).slice(0, 128) : null,
        storeOwnerUid: body?.storeOwnerUid ? String(body.storeOwnerUid).slice(0, 128) : caller.uid,
        commission:
          caller.isSuperAdmin && body?.commission !== undefined && body?.commission !== null
            ? Math.max(0, Math.round((Number(body.commission) || 0) * 100) / 100)
            : 0,
        availabilityType: ['always', 'custom', 'daily_window'].includes(body?.availabilityType) ? body.availabilityType : 'always',
        ...(body?.availableFrom ? { availableFrom: String(body.availableFrom).slice(0, 64) } : {}),
        ...(body?.availableUntil ? { availableUntil: String(body.availableUntil).slice(0, 64) } : {}),
        ...(body?.dailyUnavailableStart ? { dailyUnavailableStart: String(body.dailyUnavailableStart).slice(0, 16) } : {}),
        ...(body?.dailyUnavailableEnd ? { dailyUnavailableEnd: String(body.dailyUnavailableEnd).slice(0, 16) } : {}),
        createdAt: { __serverTimestamp: true },
        updatedAt: { __serverTimestamp: true },
      };

      const created = await dbAddDoc('bundles', offerPayload, firebaseToken);
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'CREATE_OFFER',
        targetType: 'offers',
        targetId: created.id,
        details: { name: offerPayload.name, price: offerPayload.price },
      });
      return send(201, {
        success: true,
        id: created.id,
        offer: { id: created.id, ...offerPayload },
        message: `Offer "${offerPayload.name}" created in SQLite database.`,
      });
    }

    // POST /api/v1/offers/bulk-delete - Clear scoped offers
    if (
      (pathname === '/api/v1/offers/bulk-delete' || pathname === '/api/v1/bundles/bulk-delete') &&
      req.method === 'POST'
    ) {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const scope = String(body?.scope || 'main').trim();
      const docs = await dbQueryCollection('bundles', {}, firebaseToken);
      const targets = docs.filter((d) => {
        if (scope === 'all') return true;
        if (scope === 'main') return !d.data?.storeId || d.data?.storeId === 'main';
        return d.data?.storeId === scope;
      });
      await Promise.all(targets.map((d) => dbDeleteDoc('bundles', d.id, firebaseToken)));
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'BULK_DELETE_OFFERS',
        targetType: 'offers',
        targetId: scope,
        details: { deletedCount: targets.length },
      });
      return send(200, {
        success: true,
        deletedCount: targets.length,
        scope,
        message: `Deleted ${targets.length} offer(s) from SQLite database.`,
      });
    }

    // Super-Admin-only per-product commission setter endpoint
    if (pathname.startsWith('/api/v1/admin/offers/') && pathname.endsWith('/commission') && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')) {
      const superCheck = await verifySuperAdminRequest(firebaseToken);
      if (!superCheck.ok) {
        return send(superCheck.status, { success: false, message: superCheck.message });
      }
      const targetOfferId = decodeURIComponent(
        pathname.replace('/api/v1/admin/offers/', '').replace(/\/commission$/, '').trim()
      );
      if (!targetOfferId) {
        return send(400, { success: false, message: 'Offer ID is required.' });
      }
      const body = await parseBody(req);
      const rawCommission = Number(body?.commission);
      if (!Number.isFinite(rawCommission) || rawCommission < 0) {
        return send(400, { success: false, message: 'Commission must be a non-negative number (KSh).' });
      }
      const cleanCommission = Math.round(rawCommission * 100) / 100;
      const existingOffer = await dbGetDoc('bundles', targetOfferId, null, { system: true });
      if (!existingOffer.exists) {
        return send(404, { success: false, message: 'Product offer not found.' });
      }
      await dbUpdateDoc(
        'bundles',
        targetOfferId,
        { commission: cleanCommission, updatedAt: { __serverTimestamp: true } },
        null,
        { system: true }
      );
      logAdminActivity({
        actorUid: superCheck.user.uid,
        actorEmail: superCheck.user.email,
        action: 'SET_OFFER_COMMISSION',
        targetType: 'offers',
        targetId: targetOfferId,
        details: { commission: cleanCommission, storeId: existingOffer.data?.storeId || 'main' },
      });
      return send(200, {
        success: true,
        offerId: targetOfferId,
        commission: cleanCommission,
        message: `Product commission set to KSh ${cleanCommission}.`,
      });
    }

    // PUT / PATCH / DELETE /api/v1/offers/:id (and /api/v1/admin/offers/:id)
    if (
      (pathname.startsWith('/api/v1/offers/') ||
        pathname.startsWith('/api/v1/bundles/') ||
        pathname.startsWith('/api/v1/admin/offers/')) &&
      (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')
    ) {
      const caller = await requireCaller(firebaseToken);
      const offerId = decodeURIComponent(
        pathname
          .replace('/api/v1/offers/', '')
          .replace('/api/v1/bundles/', '')
          .replace('/api/v1/admin/offers/', '')
          .trim()
      );
      if (!offerId || offerId.includes('/')) {
        return send(400, { success: false, message: 'Invalid offer ID.' });
      }

      if (req.method === 'DELETE') {
        await dbDeleteDoc('bundles', offerId, firebaseToken);
        logAdminActivity({
          actorUid: caller.uid,
          actorEmail: caller.email,
          action: 'DELETE_OFFER',
          targetType: 'offers',
          targetId: offerId,
        });
        return send(200, { success: true, id: offerId, message: 'Offer permanently deleted.' });
      }

      const body = await parseBody(req);
      const { id: _ignoredId, createdAt: _ignoredCreated, ...rest } = body || {};
      const updatePayload: Record<string, any> = {
        ...rest,
        updatedAt: { __serverTimestamp: true },
      };
      if (!caller.isSuperAdmin) {
        delete updatePayload.commission;
      } else if (updatePayload.commission !== undefined && updatePayload.commission !== null) {
        updatePayload.commission = Math.max(0, Math.round((Number(updatePayload.commission) || 0) * 100) / 100);
      }
      if (updatePayload.price !== undefined) {
        updatePayload.price = Number(updatePayload.price);
      }
      await dbUpdateDoc('bundles', offerId, updatePayload, firebaseToken);
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'UPDATE_OFFER',
        targetType: 'offers',
        targetId: offerId,
        details: { fields: Object.keys(rest) },
      });
      return send(200, { success: true, id: offerId, message: 'Offer updated in SQLite database.' });
    }

    // Admin Users Management Endpoints
    if (pathname === '/api/v1/admin/users/sync-firebase' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        return send(403, { success: false, message: 'Administrator privileges required to sync Firebase Auth users.' });
      }
      const syncResult = await syncFirebaseAuthUsersToSqlite({ force: true });
      if (syncResult.ok) {
        logAdminActivity({
          actorUid: caller.uid,
          actorEmail: caller.email,
          action: 'SYNC_FIREBASE_USERS',
          targetType: 'users',
          targetId: 'firebase_auth',
          details: {
            imported: syncResult.imported,
            updated: syncResult.updated,
            totalFirebaseUsers: syncResult.totalFirebaseUsers,
          },
        });
      }
      return send(200, {
        success: syncResult.ok,
        ...syncResult,
      });
    }

    if (pathname === '/api/v1/admin/users' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        return send(403, { success: false, message: 'Administrator privileges required to load system users.' });
      }
      // Best-effort non-fatal sync from Firebase Auth -> SQLite so existing Firebase users are imported automatically
      const firebaseSync = await Promise.race([
        syncFirebaseAuthUsersToSqlite({ force: false }).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
      const [userDocs, storeDocs] = await Promise.all([
        dbQueryCollection('users', {}, firebaseToken),
        dbQueryCollection('stores', {}, firebaseToken).catch(() => [] as Array<{ id: string; data: any }>),
      ]);

      const usersMap = new Map<string, any>();
      for (const d of userDocs) {
        usersMap.set(d.id, { ...d.data, uid: d.id });
      }

      for (const stDoc of storeDocs) {
        const st = stDoc.data || {};
        const ownerUid = String(st.ownerUid || '').trim();
        const ownerEmail = String(st.ownerEmail || st.contactEmail || '').trim().toLowerCase();
        const alreadyListed =
          (ownerUid && usersMap.has(ownerUid)) ||
          (ownerEmail &&
            Array.from(usersMap.values()).some(
              (u) => String(u.email || '').trim().toLowerCase() === ownerEmail
            ));
        if (!alreadyListed && ownerUid) {
          usersMap.set(ownerUid, {
            uid: ownerUid,
            email: ownerEmail || `${ownerUid}@store.local`,
            phone: st.contactPhone || null,
            displayName: st.name ? `${st.name} (Owner)` : 'Store Owner',
            status: st.active !== false ? 'approved' : 'pending_activation',
            role: 'store_owner',
            accountIntent: 'store_owner',
            storeId: stDoc.id,
            storeSlug: st.slug || null,
            storeNumber: st.storeNumber || null,
            createdAt: st.createdAt || null,
            _reconciledFromStore: true,
          });
        }
      }

      const roleWeight = (u: any) => {
        if (u.uid === 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2' || u.role === 'super_admin') return 0;
        if (u.status === 'pending') return 1;
        if (u.role === 'admin' || u.role === 'manager') return 2;
        if (u.role === 'store_owner' || u.accountIntent === 'store_owner') return 3;
        return 4;
      };

      const users = Array.from(usersMap.values()).sort((a, b) => roleWeight(a) - roleWeight(b));

      return send(200, {
        success: true,
        count: users.length,
        users,
        firebaseSync: firebaseSync || undefined,
      });
    }

    if (pathname === '/api/v1/admin/stores' && req.method === 'GET') {
      try {
        const caller = await requireCaller(firebaseToken);
        if (!caller.isAdmin && !caller.hasPermission('approve_users') && !caller.hasPermission('manage_orders')) {
          return send(403, { success: false, error: 'Forbidden', message: 'Administrator privileges required.' });
        }
        const storeDocs = await dbQueryCollection('stores', {}, firebaseToken);
        const stores = storeDocs
          .map((d) => ({ ...d.data, id: d.id }))
          .sort((a: any, b: any) => {
            const aSec = typeof a?.createdAt?.seconds === 'number' ? a.createdAt.seconds : 0;
            const bSec = typeof b?.createdAt?.seconds === 'number' ? b.createdAt.seconds : 0;
            if (bSec !== aSec) return bSec - aSec;
            return String(a?.name || '').localeCompare(String(b?.name || ''));
          });

        return send(200, {
          success: true,
          count: stores.length,
          stores,
        });
      } catch (err: any) {
        const status = mapDbErrorStatus(err);
        console.error('[GET /api/v1/admin/stores Error]:', err);
        return send(status >= 400 && status < 500 ? status : 500, {
          success: false,
          error: status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'AdminStoresLoadError',
          message: err?.message || 'Failed to load available stores from database.',
        });
      }
    }

    if (pathname === '/api/v1/stores/verify' && req.method === 'POST') {
      const body = await parseBody(req);
      const slugOrId = String(body?.storeSlugOrId || '').trim().toLowerCase();
      const token = String(body?.token || '').trim();
      if (!slugOrId && !token) {
        return send(400, { success: false, message: 'storeSlugOrId or token is required.' });
      }
      const allStores = await dbQueryCollection('stores', {}, null, { system: true });
      const matched = allStores.find(
        (s) =>
          (slugOrId && (String(s.data?.slug || '').toLowerCase() === slugOrId || s.id.toLowerCase() === slugOrId)) ||
          (token && s.id === token)
      );
      if (!matched) {
        return send(404, { success: false, message: 'Store not found or has been removed.' });
      }

      const caller = firebaseToken ? await resolveCallerContext(firebaseToken).catch(() => null) : null;
      const isAuthorized =
        Boolean(caller?.isAdmin) ||
        Boolean(caller?.uid && matched.data?.ownerUid === caller.uid) ||
        (Boolean(token) &&
          (token === matched.data?.verificationToken ||
            (token === matched.id && !matched.data?.verified)));

      if (!isAuthorized) {
        return send(403, {
          success: false,
          message: 'Valid verification token or store owner credentials required to verify store.',
        });
      }

      const nextSub = {
        ...(matched.data?.subscription || {}),
        status: 'active',
      };
      await dbUpdateDoc(
        'stores',
        matched.id,
        {
          verified: true,
          active: true,
          subscription: nextSub,
          verifiedAt: { __serverTimestamp: true },
          updatedAt: { __serverTimestamp: true },
        },
        null,
        { system: true }
      );
      if (matched.data?.ownerUid) {
        await dbUpdateDoc(
          'users',
          String(matched.data.ownerUid),
          { status: 'approved', emailVerified: true, updatedAt: { __serverTimestamp: true } },
          null,
          { system: true }
        ).catch(() => {});
      }
      const updatedSnap = await dbGetDoc('stores', matched.id, null, { system: true });
      return send(200, {
        success: true,
        store: { id: matched.id, ...(updatedSnap.data || matched.data), verified: true, active: true, subscription: nextSub },
        message: `Store "${matched.data?.name}" is now verified & active!`,
      });
    }

    if (pathname === '/api/v1/admin/users' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        return send(403, { success: false, message: 'Administrator privileges required to add users.' });
      }
      const body = await parseBody(req);
      const email = String(body?.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        return send(400, { success: false, message: 'A valid user email address is required.' });
      }
      const uid =
        String(body?.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') ||
        `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const emailConflict = checkGlobalEmailConflict(getSqliteDb(), email, {
        excludeUid: uid,
        excludeOwnStoresForUid: uid,
      });
      if (emailConflict.conflict) {
        return send(409, {
          success: false,
          code: 'EMAIL_IN_USE',
          message: emailConflict.reason || 'This email address is already registered to another active account or store.',
        });
      }
      const role = String(body?.role || 'user').trim();
      const status = String(body?.status || 'approved').trim();

      const userPayload: Record<string, any> = {
        uid,
        internalId: generateInternalUserId(uid),
        email,
        authEmail: email,
        displayName: String(body?.displayName || email.split('@')[0]).trim().slice(0, 100),
        phone: body?.phone ? String(body.phone).trim().slice(0, 30) : null,
        status,
        role,
        accountIntent: role === 'store_owner' ? 'store_owner' : role === 'agent' ? 'agent' : 'customer',
        approvedAt: status === 'approved' ? { __serverTimestamp: true } : null,
        createdAt: { __serverTimestamp: true },
        updatedAt: { __serverTimestamp: true },
      };
      if (body?.customPermissions && typeof body.customPermissions === 'object') {
        userPayload.customPermissions = body.customPermissions;
      }

      await dbSetDoc('users', uid, userPayload, true, firebaseToken);
      upsertAccountLookupInSqlite({
        uid,
        email,
        authEmail: email,
        phone: userPayload.phone,
      });
      if (role === 'admin' || role === 'super_admin' || body?.customPermissions?.approve_users) {
        await dbSetDoc(
          'admins',
          uid,
          { uid, email, role, updatedAt: { __serverTimestamp: true } },
          true,
          null,
          { system: true }
        ).catch(() => {});
      }
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'CREATE_USER',
        targetType: 'users',
        targetId: uid,
        details: { email, role, status },
      });
      return send(201, {
        success: true,
        uid,
        user: userPayload,
        message: `User "${email}" added to SQLite database.`,
      });
    }

    if (pathname.startsWith('/api/v1/admin/users/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        return send(403, { success: false, message: 'Administrator authentication is required.' });
      }
      const uid = decodeURIComponent(pathname.replace('/api/v1/admin/users/', '').trim());
      if (!uid || uid.includes('/')) {
        return send(400, { success: false, message: 'Invalid user ID.' });
      }

      if (req.method === 'DELETE') {
        await dbDeleteDoc('users', uid, firebaseToken);
        deleteAllAccountLookupsForUid(uid);
        removeUserCredentialFromSqlite(uid);
        await dbDeleteDoc('admins', uid, null, { system: true }).catch(() => {});
        await dbSetDoc('deleted_accounts', uid, { uid, deletedAt: { __serverTimestamp: true } }, false, null, { system: true }).catch(() => {});
        await deleteFirebaseUserIfConfigured(uid).catch(() => {});
        const reqDocs = await dbQueryCollection(
          'account_change_requests',
          { filters: [{ field: 'uid', op: '==', value: uid }] },
          firebaseToken
        ).catch(() => []);
        await Promise.allSettled(reqDocs.map((d) => dbDeleteDoc('account_change_requests', d.id, firebaseToken)));
        logAdminActivity({
          actorUid: caller.uid,
          actorEmail: caller.email,
          action: 'DELETE_USER',
          targetType: 'users',
          targetId: uid,
        });
        return send(200, { success: true, uid, message: 'User removed from database and email released.' });
      }

      const body = await parseBody(req);
      const { uid: _ignoredUid, createdAt: _ignoredCreated, _reconciledFromStore: _ignoredSynth, ...updates } = body || {};
      const db = getSqliteDb();
      const prevUserSnap = await dbGetDoc('users', uid, null, { system: true }).catch(() => null);
      const prevEmail = String(prevUserSnap?.data?.email || '').trim().toLowerCase();
      const prevAuthEmail = String(prevUserSnap?.data?.authEmail || '').trim().toLowerCase();
      const nextEmail = updates.email !== undefined ? String(updates.email || '').trim().toLowerCase() : '';

      if (nextEmail && nextEmail.includes('@')) {
        const emailConflict = checkGlobalEmailConflict(db, nextEmail, {
          excludeUid: uid,
          excludeOwnStoresForUid: uid,
        });
        if (emailConflict.conflict) {
          return send(409, {
            success: false,
            code: 'EMAIL_IN_USE',
            message: emailConflict.reason || 'This email address is already registered to another active account or store.',
          });
        }
      }

      const patchData: Record<string, any> = {
        ...updates,
        ...(nextEmail ? { email: nextEmail, authEmail: updates.authEmail ? String(updates.authEmail).trim().toLowerCase() : nextEmail } : {}),
        updatedAt: { __serverTimestamp: true },
      };
      await dbSetDoc('users', uid, { uid, ...patchData }, true, firebaseToken);
      if (updates.email !== undefined || updates.authEmail !== undefined) {
        if (prevEmail && nextEmail && prevEmail !== nextEmail) {
          deleteAccountLookupFromSqlite({ type: 'email', value: prevEmail, uid });
          db.prepare('DELETE FROM email_otps WHERE LOWER(email) = ?').run(prevEmail);
        }
        if (prevAuthEmail && nextEmail && prevAuthEmail !== prevEmail && prevAuthEmail !== nextEmail) {
          deleteAccountLookupFromSqlite({ type: 'email', value: prevAuthEmail, uid });
        }
        updateUserCredentialEmailInSqlite({
          uid,
          email: nextEmail || updates.email,
          authEmail: updates.authEmail || nextEmail || updates.email,
        });
        upsertAccountLookupInSqlite({
          uid,
          email: nextEmail || updates.email,
          authEmail: updates.authEmail || nextEmail || updates.email,
          phone: updates.phone,
        });
        if (nextEmail && prevEmail !== nextEmail) {
          const storeRows = db
            .prepare('SELECT id, data_json FROM stores WHERE owner_uid = ? OR (LOWER(owner_email) = ? AND ? != \'\')')
            .all(uid, prevEmail, prevEmail) as Array<{ id: string; data_json: string }>;
          for (const row of storeRows) {
            try {
              const sData = JSON.parse(row.data_json || '{}');
              const prevContact = String(sData.contactEmail || '').trim().toLowerCase();
              await dbUpdateDoc(
                'stores',
                row.id,
                {
                  ownerEmail: nextEmail,
                  ...(!prevContact || prevContact === prevEmail ? { contactEmail: nextEmail } : {}),
                  updatedAt: { __serverTimestamp: true },
                },
                null,
                { system: true }
              );
            } catch {}
          }
          await updateFirebaseEmailIfConfigured({ uid, newEmail: nextEmail }).catch(() => {});
        }
      }
      if (updates.role !== undefined || updates.customPermissions !== undefined) {
        const shouldHaveAdminDoc =
          updates.role === 'admin' ||
          updates.role === 'super_admin' ||
          updates.role === 'manager' ||
          Boolean(updates.customPermissions?.approve_users);
        if (shouldHaveAdminDoc) {
          await dbSetDoc(
            'admins',
            uid,
            {
              uid,
              ...(updates.email ? { email: updates.email } : {}),
              role: updates.role || 'admin',
              updatedAt: { __serverTimestamp: true },
            },
            true,
            null,
            { system: true }
          ).catch(() => {});
        } else if (updates.role && uid !== 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2') {
          await dbDeleteDoc('admins', uid, null, { system: true }).catch(() => {});
        }
      }
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'UPDATE_USER',
        targetType: 'users',
        targetId: uid,
        details: { updates: Object.keys(updates) },
      });
      return send(200, { success: true, uid, message: 'User updated in SQLite database.' });
    }

    // GET /api/v1/orders (Customer's own orders or Admin's all orders)
    if (pathname === '/api/v1/orders' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      const rows = await dbQueryCollection('orders', { orderByField: 'createdAt', orderByDir: 'desc' }, firebaseToken);
      return send(200, {
        success: true,
        count: rows.length,
        orders: rows.map((r) => ({ id: r.id, ...r.data })),
      });
    }

    // POST /api/v1/orders - Server calculates authoritative price from SQLite
    if (pathname === '/api/v1/orders' && req.method === 'POST') {
      const body = await parseBody(req);
      const {
        customerType,
        userId,
        userEmail,
        purchaseType,
        recipientPhone,
        payerPhone,
        paymentMethodType,
        accountReference,
        bundleId,
        bundleName,
        network,
        category,
        amount,
        quantity,
        storeId,
        storeName,
      } = body;

      if (!recipientPhone) {
        return send(400, {
          success: false,
          error: 'Bad Request',
          message: 'recipientPhone is a required field.',
        });
      }

      const safeRecipientPhone = validateSafePlainText(recipientPhone, 'Recipient phone', {
        required: true,
        maxLength: 25,
      });
      const safePayerPhone = payerPhone
        ? validateSafePlainText(payerPhone, 'Payer phone', { maxLength: 25 })
        : '';
      const safeBundleName = bundleName
        ? validateSafePlainText(bundleName, 'Bundle name', { maxLength: 100 })
        : '';
      const safeNetwork = network
        ? validateSafePlainText(network, 'Network', { maxLength: 50 })
        : '';
      const safeCategory = category
        ? validateSafePlainText(category, 'Category', { maxLength: 50 })
        : 'data';
      const safeAccountReference = accountReference
        ? validateSafePlainText(accountReference, 'Account reference', { maxLength: 64 })
        : undefined;
      const safeStoreNameInput = storeName
        ? validateSafePlainText(storeName, 'Store name', { maxLength: 120 })
        : null;

      // If bearer token is present, use verified UID/email instead of trusting spoofed body userId
      let verifiedUid: string | null = userId || null;
      let verifiedEmail: string | null = userEmail || null;
      if (firebaseToken) {
        try {
          const verified = await verifyFirebaseIdToken(firebaseToken);
          verifiedUid = verified.uid;
          verifiedEmail = verified.email || verifiedEmail;
        } catch {
          // Allow guest checkout if token expired
        }
      }

      const pricing = await computeAuthoritativeOrderPricing({
        bundleId,
        category: safeCategory,
        submittedAmount: Number(amount),
        quantity,
      });

      const resolvedCategory = String(pricing.category || safeCategory || 'data').slice(0, 50);
      const effectiveStoreId =
        storeId && storeId !== 'main'
          ? String(storeId).trim()
          : pricing.storeId && pricing.storeId !== 'main'
          ? String(pricing.storeId).trim()
          : null;

      // Enforce strict store subscription window before allowing customer checkout on any sub-store
      enforceExpiredStoreSubscriptions();
      let resolvedStoreName = safeStoreNameInput || null;
      if (effectiveStoreId && resolvedCategory.toLowerCase() !== 'subscription') {
        const storeSnap = await dbGetDoc('stores', effectiveStoreId, null, { system: true }).catch(() => null);
        if (!storeSnap?.exists || !storeSnap.data || !isStoreSubscriptionActiveNow(storeSnap.data)) {
          return send(403, {
            success: false,
            code: 'STORE_SUBSCRIPTION_EXPIRED',
            message:
              'This store subscription has expired or is currently inactive. Orders cannot be placed until the store owner renews their plan.',
          });
        }
        if (!resolvedStoreName && storeSnap.data.name) {
          resolvedStoreName = String(storeSnap.data.name);
        }
      }
      const resolvedPurchaseType: 'self' | 'other' = purchaseType === 'other' ? 'other' : 'self';
      const requestedPaymentType: PaymentMode | undefined =
        paymentMethodType === 'paybill'
          ? 'paybill'
          : paymentMethodType === 'till'
          ? 'till'
          : undefined;
      const effectivePayer = safePayerPhone || safeRecipientPhone;
      const credsForOrder = resolveMpesaCredentialsForStore({
        storeId: effectiveStoreId,
        purchaseType: resolvedPurchaseType,
        requestedMode: requestedPaymentType,
        category: resolvedCategory,
        hostHeader,
      });
      if (credsForOrder.blocked) {
        return send(403, {
          success: false,
          code: credsForOrder.code,
          message: credsForOrder.message,
        });
      }
      const resolvedPaymentType: PaymentMode = credsForOrder.mode;

      const storedAccountReference =
        resolvedPaymentType === 'paybill'
          ? String(safeAccountReference || safeRecipientPhone).slice(0, 32)
          : null;

      const isAirtime = resolvedCategory.toLowerCase() === 'airtime';

      const orderPayload: Record<string, any> = {
        customerType: customerType === 'registered' || verifiedUid ? 'registered' : 'guest',
        userId: verifiedUid,
        userEmail: verifiedEmail,
        purchaseType: resolvedPurchaseType,
        recipientPhone: safeRecipientPhone.slice(0, 25),
        payerPhone: effectivePayer.slice(0, 25),
        paymentMethodType: resolvedPaymentType,
        shortcodeUsed: credsForOrder.partyB || null,
        credentialSource: credsForOrder.credentialSource,
        accountReference: storedAccountReference,
        bundleId: bundleId || null,
        bundleName: String(pricing.bundleName || safeBundleName || 'Custom Telecom Bundle').slice(0, 100),
        network: String(pricing.network || safeNetwork || 'Safaricom').slice(0, 50),
        category: resolvedCategory,
        quantity: pricing.quantity,
        unitPrice: pricing.unitPrice,
        amount: pricing.finalAmount,
        discountAmount: 0,
        storeId: effectiveStoreId,
        storeName: resolvedStoreName,
        status: 'pending',
        paymentStatus: 'PENDING_PAYMENT',
        fulfilmentStatus: 'PENDING',
        metricsCounted: false,
        ...(isAirtime ? { airtimeStatus: 'pending', airtimeProvider: 'instalipa' } : {}),
        createdAt: { __serverTimestamp: true },
        updatedAt: { __serverTimestamp: true },
      };

      const { id: createdOrderId } = await dbAddDoc('orders', orderPayload, null, { system: true });

      recordOrderStatusHistory({
        orderId: createdOrderId,
        previousStatus: null,
        newStatus: 'pending',
        paymentStatus: 'PENDING_PAYMENT',
        fulfilmentStatus: 'PENDING',
        note: `Order created (${orderPayload.bundleName} • KES ${pricing.finalAmount})`,
        actorUid: verifiedUid,
      });

      return send(201, {
        success: true,
        orderId: createdOrderId,
        status: 'pending',
        paymentStatus: 'PENDING_PAYMENT',
        paymentMethodType: resolvedPaymentType,
        recipientPhone,
        payerPhone: effectivePayer,
        bundleName: orderPayload.bundleName,
        network: orderPayload.network,
        unitPrice: pricing.unitPrice,
        quantity: pricing.quantity,
        discountAmount: pricing.discountAmount,
        amount: pricing.finalAmount,
        currency: 'KES',
        message: 'Order persisted in SQLite with server-verified pricing.',
        createdAt: new Date().toISOString(),
      });
    }

    // GET /api/v1/orders/:orderId
    if (pathname.startsWith('/api/v1/orders/') && req.method === 'GET' && !pathname.endsWith('/status')) {
      runPendingPaymentExpirySweep();
      const orderId = decodeURIComponent(pathname.replace('/api/v1/orders/', '').trim());
      if (!orderId || orderId.includes('/')) {
        return send(400, { success: false, message: 'Invalid order ID.' });
      }
      const queryCheckoutId = (searchParams.get('checkoutRequestId') || '').trim();
      const memSession = PAYMENT_SESSIONS.get(orderId);
      let migratedTargetId = MIGRATED_ORDER_IDS.get(orderId) || memSession?.orderId;
      if (migratedTargetId === orderId) migratedTargetId = undefined;

      let result = await dbGetDoc('orders', orderId, firebaseToken);
      const checkoutIdToCheck =
        queryCheckoutId ||
        (result.exists && typeof result.data?.checkoutRequestId === 'string' && result.data.checkoutRequestId) ||
        memSession?.checkoutRequestId ||
        '';

      if (!result.exists && !migratedTargetId && checkoutIdToCheck) {
        const cbSnap = await dbGetDoc('payment_callbacks', checkoutIdToCheck, null, { system: true }).catch(() => null);
        if (cbSnap?.exists && cbSnap.data?.status === 'completed' && cbSnap.data?.mpesaRef) {
          migratedTargetId = sanitizeMpesaOrderId(String(cbSnap.data.mpesaRef));
        }
      }

      if (!result.exists && migratedTargetId) {
        const migratedRes = await dbGetDoc('orders', migratedTargetId, null, { system: true }).catch(() => null);
        if (migratedRes?.exists && migratedRes.data) {
          result = migratedRes;
        }
      }

      let mergedOrder: Record<string, any> | null = result.exists && result.data
        ? {
            id: result.id,
            ...result.data,
            ...(memSession && memSession.status && memSession.status !== 'pending' && result.data.status === 'pending'
              ? {
                  id: memSession.orderId || result.id,
                  status: memSession.status,
                  mpesaRef: memSession.mpesaRef || result.data.mpesaRef,
                  failureMessage: memSession.failureMessage || result.data.failureMessage,
                  callbackConfirmed: Boolean(memSession.callbackConfirmed ?? result.data.callbackConfirmed),
                }
              : {}),
          }
        : null;

      if ((mergedOrder && mergedOrder.status === 'pending') || (!mergedOrder && checkoutIdToCheck)) {
        const cbUpdate = await syncOrderFromCallbackRecord(result.exists ? result.id : orderId, checkoutIdToCheck, firebaseToken);
        if (cbUpdate) {
          if (cbUpdate.promotedOrderId) {
            const promotedSnap = await dbGetDoc('orders', cbUpdate.promotedOrderId, null, { system: true }).catch(() => null);
            if (promotedSnap?.exists && promotedSnap.data) {
              result = promotedSnap;
              mergedOrder = {
                id: promotedSnap.id,
                ...promotedSnap.data,
                ...cbUpdate,
              };
            } else if (mergedOrder) {
              mergedOrder = {
                ...mergedOrder,
                id: cbUpdate.promotedOrderId,
                ...cbUpdate,
              };
            }
          } else if (mergedOrder) {
            mergedOrder = {
              ...mergedOrder,
              ...cbUpdate,
            };
          }
        }
      }

      return send(200, {
        success: true,
        exists: Boolean(result.exists || mergedOrder),
        migratedFrom: mergedOrder && mergedOrder.id !== orderId ? orderId : undefined,
        order: mergedOrder,
      });
    }

    // PATCH / POST /api/v1/orders/:orderId/status
    if (
      pathname.startsWith('/api/v1/orders/') &&
      pathname.endsWith('/status') &&
      (req.method === 'PATCH' || req.method === 'POST')
    ) {
      const rawOrderId = decodeURIComponent(
        pathname.replace('/api/v1/orders/', '').replace(/\/status$/, '').trim()
      );
      const orderId = MIGRATED_ORDER_IDS.get(rawOrderId) || rawOrderId;
      const body = await parseBody(req);
      const { status, mpesaRef, failureMessage } = body;
      if (!orderId || !status) {
        return send(400, { success: false, message: 'orderId and status are required.' });
      }
      const existingOrder = await dbGetDoc('orders', orderId, null, { system: true }).catch(() => null);

      if (status === 'completed') {
        const checkoutId =
          existingOrder?.data?.checkoutRequestId ||
          PAYMENT_SESSIONS.get(orderId)?.checkoutRequestId ||
          PAYMENT_SESSIONS.get(rawOrderId)?.checkoutRequestId;
        const expiryCheck = checkPaymentWindowExpiredAfter2Hours({
          orderId,
          checkoutRequestId: checkoutId ? String(checkoutId) : null,
        });
        if (expiryCheck.expired && !expiryCheck.alreadyCompleted) {
          const expMsg = 'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
          await safeUpdateOrderInDb(orderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: expMsg,
            expiredAfter2Hours: true,
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
          upsertPaymentRecord({
            orderId,
            checkoutRequestId: checkoutId ? String(checkoutId) : null,
            paymentMethod: existingOrder?.data?.paymentMethodType || 'till',
            amount: Number(existingOrder?.data?.amount || 0),
            status: 'FAILED',
            failureReason: expMsg,
            expiredAfter2Hours: true,
          });
          return send(400, {
            success: false,
            status: 'failed',
            message: expMsg,
          });
        }
        const cbSnap = checkoutId
          ? await dbGetDoc('payment_callbacks', String(checkoutId), null, { system: true }).catch(() => null)
          : null;
        const hasConfirmedCallback =
          Boolean(existingOrder?.data?.callbackConfirmed && existingOrder?.data?.mpesaRef) ||
          Boolean(cbSnap?.exists && cbSnap.data?.callbackConfirmed && cbSnap.data?.status === 'completed' && cbSnap.data?.mpesaRef);
        if (!hasConfirmedCallback) {
          return send(403, {
            success: false,
            message: 'Payment completion requires a confirmed Safaricom M-Pesa callback.',
          });
        }
      } else if (existingOrder && !existingOrder.exists) {
        return send(200, { success: true, orderId, status, ignoredMissing: true });
      }

      const prevStatus = existingOrder?.data?.status || null;
      const updateData: Record<string, any> = {
        status,
        paymentStatus:
          status === 'completed'
            ? 'PAID'
            : status === 'cancelled'
            ? 'CANCELLED'
            : status === 'failed' || status === 'insufficient_funds'
            ? 'FAILED'
            : 'PENDING_PAYMENT',
        fulfilmentStatus:
          status === 'completed'
            ? 'COMPLETED'
            : status === 'processing'
            ? 'PROCESSING'
            : status === 'failed' || status === 'cancelled'
            ? 'FAILED'
            : 'PENDING',
        updatedAt: { __serverTimestamp: true },
      };
      if (mpesaRef !== undefined) updateData.mpesaRef = mpesaRef;
      if (failureMessage !== undefined) updateData.failureMessage = failureMessage;

      await safeUpdateOrderInDb(orderId, updateData);
      if (status === 'failed' || status === 'insufficient_funds') {
        upsertPaymentRecord({
          orderId,
          checkoutRequestId: existingOrder?.data?.checkoutRequestId || null,
          paymentMethod: existingOrder?.data?.paymentMethodType || 'till',
          amount: Number(existingOrder?.data?.amount || 0),
          status: status === 'insufficient_funds' ? 'INSUFFICIENT_FUNDS' : 'FAILED',
          failureReason: failureMessage || null,
        });
      }
      recordOrderStatusHistory({
        orderId,
        previousStatus: prevStatus,
        newStatus: status,
        paymentStatus: updateData.paymentStatus,
        fulfilmentStatus: updateData.fulfilmentStatus,
        note: failureMessage || null,
      });

      const existingSess = PAYMENT_SESSIONS.get(orderId) || PAYMENT_SESSIONS.get(rawOrderId);
      if (existingSess) {
        existingSess.status = status;
        if (mpesaRef !== undefined) existingSess.mpesaRef = mpesaRef;
        if (failureMessage !== undefined) existingSess.failureMessage = failureMessage;
        existingSess.updatedAt = new Date().toISOString();
        PAYMENT_SESSIONS.set(existingSess.orderId || orderId, existingSess);
      }

      if (status === 'completed') {
        const refreshedOrder = await dbGetDoc('orders', orderId, null, { system: true }).catch(() => null);
        if (refreshedOrder?.exists && refreshedOrder.data) {
          await applyConfirmedOrderMetricsOnce(refreshedOrder.data, orderId).catch(() => {});
        }
      }

      return send(200, { success: true, orderId, status });
    }

    // GET /api/v1/mpesa/config
    if (pathname === '/api/v1/mpesa/config' && req.method === 'GET') {
      const storeIdParam = (searchParams.get('storeId') || '').trim() || null;
      return send(200, {
        success: true,
        config: getSafePublicConfig(hostHeader, storeIdParam),
      });
    }

    // Store Owner M-Pesa STK Credentials Page API (exclusive to Store Owners)
    if (pathname === '/api/v1/store/credentials' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      const requestedStoreId = (searchParams.get('storeId') || '').trim() || null;
      const store = await resolveAuthorizedStoreForCredentials(caller, requestedStoreId);
      return send(200, {
        success: true,
        credentials: buildSafeStoreCredentialsSummary(store.id, String(store.data?.name || '')),
      });
    }

    if (pathname === '/api/v1/store/credentials' && req.method === 'PUT') {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const store = await resolveAuthorizedStoreForCredentials(caller, body?.storeId);
      const existing = getRawStoreMpesaConfig(store.id);

      const clearKeys = Boolean(body?.clearKeys);
      const requestedMode: StoreCredentialMode =
        body?.credentialMode === 'till'
          ? 'till'
          : body?.credentialMode === 'both'
          ? 'both'
          : 'paybill';
      const environment: 'production' | 'sandbox' =
        body?.environment === 'sandbox' ? 'sandbox' : 'production';
      const db = getSqliteDb();
      const docId = `${STORE_MPESA_CONFIG_DOC_PREFIX}${store.id}`;
      const nowIso = new Date().toISOString();

      if (clearKeys) {
        db.prepare('DELETE FROM api_keys WHERE id = ?').run(docId);
        logAdminActivity({
          actorUid: caller.uid,
          actorEmail: caller.email,
          action: 'CLEAR_STORE_MPESA_CREDENTIALS',
          targetType: 'stores',
          targetId: store.id,
          details: { enabled: false },
        });
        return send(200, {
          success: true,
          credentials: buildSafeStoreCredentialsSummary(store.id, String(store.data?.name || '')),
          message: 'Store API keys cleared. Custom credentials turned OFF — using main system payment API keys.',
        });
      }

      const incomingPb = body?.paybill && typeof body.paybill === 'object' ? body.paybill : {};
      const incomingTl = body?.till && typeof body.till === 'object' ? body.till : {};

      const pbConsumerKey =
        typeof incomingPb.consumerKey === 'string' && incomingPb.consumerKey.trim()
          ? incomingPb.consumerKey.trim()
          : existing.paybill.consumerKey;
      const pbConsumerSecret =
        typeof incomingPb.consumerSecret === 'string' && incomingPb.consumerSecret.trim()
          ? incomingPb.consumerSecret.trim()
          : existing.paybill.consumerSecret;
      const pbPasskey =
        typeof incomingPb.passkey === 'string' && incomingPb.passkey.trim()
          ? incomingPb.passkey.trim()
          : existing.paybill.passkey;
      const pbShortCode =
        incomingPb.shortCode !== undefined
          ? normalizeStoreShortcode(incomingPb.shortCode)
          : existing.paybill.shortCode;

      const tlConsumerKey =
        typeof incomingTl.consumerKey === 'string' && incomingTl.consumerKey.trim()
          ? incomingTl.consumerKey.trim()
          : existing.till.consumerKey;
      const tlConsumerSecret =
        typeof incomingTl.consumerSecret === 'string' && incomingTl.consumerSecret.trim()
          ? incomingTl.consumerSecret.trim()
          : existing.till.consumerSecret;
      const tlPasskey =
        typeof incomingTl.passkey === 'string' && incomingTl.passkey.trim()
          ? incomingTl.passkey.trim()
          : existing.till.passkey;
      const tlStoreNumber =
        incomingTl.storeNumber !== undefined
          ? normalizeStoreShortcode(incomingTl.storeNumber)
          : existing.till.storeNumber;
      const tlTillNumber =
        incomingTl.tillNumber !== undefined
          ? normalizeStoreShortcode(incomingTl.tillNumber)
          : existing.till.tillNumber && existing.till.tillNumber !== existing.till.storeNumber
          ? existing.till.tillNumber
          : '';

      const paybillReady =
        isValidDarajaCredential(pbConsumerKey, pbConsumerSecret) &&
        pbPasskey.length >= 10 &&
        isValidShortcodeDigits(pbShortCode);
      const tillReady =
        isValidDarajaCredential(tlConsumerKey, tlConsumerSecret) &&
        tlPasskey.length >= 10 &&
        isValidShortcodeDigits(tlStoreNumber);

      const wantsEnabled = body?.enabled === true;
      if (wantsEnabled) {
        if ((requestedMode === 'paybill' || requestedMode === 'both') && !paybillReady) {
          return send(400, {
            success: false,
            message:
              'Complete Paybill credentials (consumer_key, consumer_secret_key, pass_key min 10 chars, and numeric short_code) are required before turning custom credentials ON.',
          });
        }
        if ((requestedMode === 'till' || requestedMode === 'both') && !tillReady) {
          return send(400, {
            success: false,
            message:
              'Complete Till credentials (consumer_key, consumer_secret_key, pass_key min 10 chars, and numeric store_number) are required before turning custom credentials ON.',
          });
        }
      }

      const modeKeysComplete =
        (requestedMode === 'paybill' && paybillReady) ||
        (requestedMode === 'till' && tillReady) ||
        (requestedMode === 'both' && paybillReady && tillReady);
      const finalEnabled = wantsEnabled && modeKeysComplete;

      const recordPayload = {
        keyId: docId,
        storeId: store.id,
        enabled: finalEnabled,
        credentialMode: requestedMode,
        environment,
        paybill: {
          consumerKey: encryptStoreCredentialSecret(pbConsumerKey),
          consumerSecret: encryptStoreCredentialSecret(pbConsumerSecret),
          passkey: encryptStoreCredentialSecret(pbPasskey),
          shortCode: pbShortCode,
        },
        till: {
          consumerKey: encryptStoreCredentialSecret(tlConsumerKey),
          consumerSecret: encryptStoreCredentialSecret(tlConsumerSecret),
          passkey: encryptStoreCredentialSecret(tlPasskey),
          storeNumber: tlStoreNumber,
          tillNumber: tlTillNumber,
        },
        updatedBy: caller.email || caller.uid,
        updatedAt: nowIso,
      };

      const existingRow = db.prepare('SELECT created_at FROM api_keys WHERE id = ? LIMIT 1').get(docId) as
        | { created_at?: string }
        | undefined;
      db.prepare(`
        INSERT OR REPLACE INTO api_keys (id, updated_by, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        docId,
        caller.email || caller.uid,
        existingRow?.created_at || nowIso,
        nowIso,
        JSON.stringify(recordPayload)
      );

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: finalEnabled ? 'ENABLE_STORE_MPESA_CREDENTIALS' : 'SAVE_STORE_MPESA_CREDENTIALS_OFF',
        targetType: 'stores',
        targetId: store.id,
        details: { enabled: finalEnabled, credentialMode: requestedMode, environment },
      });

      return send(200, {
        success: true,
        credentials: buildSafeStoreCredentialsSummary(store.id, String(store.data?.name || '')),
        message: finalEnabled
          ? `Store payment credentials activated (${requestedMode.toUpperCase()}). STK Push requests for this store now use your keys.`
          : 'Credentials saved in OFF state. This store continues using the main system payment API keys.',
      });
    }

    if (pathname === '/api/v1/store/credentials' && req.method === 'DELETE') {
      const caller = await requireCaller(firebaseToken);
      const requestedStoreId = (searchParams.get('storeId') || '').trim() || null;
      const store = await resolveAuthorizedStoreForCredentials(caller, requestedStoreId);
      const db = getSqliteDb();
      db.prepare('DELETE FROM api_keys WHERE id = ?').run(`${STORE_MPESA_CONFIG_DOC_PREFIX}${store.id}`);
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'DELETE_STORE_MPESA_CREDENTIALS',
        targetType: 'stores',
        targetId: store.id,
      });
      return send(200, {
        success: true,
        credentials: buildSafeStoreCredentialsSummary(store.id, String(store.data?.name || '')),
        message: 'Custom credentials removed and turned OFF. Using main system payment API keys.',
      });
    }

    if (pathname === '/api/v1/store/credentials/test' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const store = await resolveAuthorizedStoreForCredentials(caller, body?.storeId);
      const existing = getRawStoreMpesaConfig(store.id);
      const modeToTest: PaymentMode = body?.mode === 'till' ? 'till' : 'paybill';
      const environment: 'production' | 'sandbox' =
        body?.environment === 'sandbox' ? 'sandbox' : existing.environment || 'production';

      const src = modeToTest === 'till' ? body?.till : body?.paybill;
      const saved = modeToTest === 'till' ? existing.till : existing.paybill;
      const consumerKey =
        typeof src?.consumerKey === 'string' && src.consumerKey.trim()
          ? src.consumerKey.trim()
          : saved.consumerKey;
      const consumerSecret =
        typeof src?.consumerSecret === 'string' && src.consumerSecret.trim()
          ? src.consumerSecret.trim()
          : saved.consumerSecret;

      if (!isValidDarajaCredential(consumerKey, consumerSecret)) {
        return send(400, {
          success: false,
          mode: modeToTest,
          message: `Enter valid ${modeToTest === 'till' ? 'Till' : 'Paybill'} consumer_key and consumer_secret_key to test Daraja authentication.`,
        });
      }

      try {
        const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv({
          environment,
          explicitEnv: Boolean(body?.environment),
          consumerKey,
          consumerSecret,
        });
        return send(200, {
          success: true,
          mode: modeToTest,
          environment: resolvedEnv,
          message: `Daraja OAuth verified for store ${modeToTest.toUpperCase()} (${resolvedEnv.toUpperCase()}).`,
          tokenPreview: `${accessToken.slice(0, 6)}...${accessToken.slice(-4)}`,
        });
      } catch (err: any) {
        return send(200, {
          success: false,
          mode: modeToTest,
          environment,
          message: `Safaricom verification failed: ${err?.message || 'Invalid credentials'}`,
        });
      }
    }

    // POST /api/v1/mpesa/test-connection
    if (pathname === '/api/v1/mpesa/test-connection' && req.method === 'POST') {
      const body = await parseBody(req);
      const mode: PaymentMode = body.mode === 'till' ? 'till' : 'paybill';
      const creds = resolveMpesaCredentials(mode, hostHeader);

      if (!isValidDarajaCredential(creds.consumerKey, creds.consumerSecret)) {
        return send(200, {
          success: false,
          mode,
          environment: creds.environment,
          message:
            mode === 'till'
              ? 'Environment keys till_consumer_key and till_consumer_secret_key are not set or invalid.'
              : 'Environment keys consumer_key and consumer_secret_key are not set or invalid.',
        });
      }

      try {
        const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
        LAST_MPESA_TEST = {
          lastTestedAt: new Date().toISOString(),
          lastTestStatus: 'success',
          lastTestMessage: `Daraja OAuth verified (${resolvedEnv.toUpperCase()} • ${mode.toUpperCase()}).`,
        };

        return send(200, {
          success: true,
          mode,
          environment: resolvedEnv,
          domain: getDarajaDomain(resolvedEnv),
          message: `Successfully connected to Safaricom Daraja API (${resolvedEnv}, ${mode.toUpperCase()} keys)! Live access token obtained.`,
          tokenPreview: accessToken.substring(0, 8) + '...' + accessToken.substring(accessToken.length - 4),
        });
      } catch (err: any) {
        LAST_MPESA_TEST = {
          lastTestedAt: new Date().toISOString(),
          lastTestStatus: 'failed',
          lastTestMessage: err.message,
        };

        return send(200, {
          success: false,
          mode,
          environment: creds.environment,
          message: `M-Pesa connection test failed: ${err.message}. Check your environment variables.`,
        });
      }
    }

    // GET /api/v1/mpesa/test-status/:checkoutRequestId
    if (pathname.startsWith('/api/v1/mpesa/test-status/') && req.method === 'GET') {
      runPendingPaymentExpirySweep();
      const checkoutRequestId = decodeURIComponent(pathname.replace('/api/v1/mpesa/test-status/', '').trim());
      if (!checkoutRequestId) {
        return send(400, { success: false, message: 'checkoutRequestId is required.' });
      }
      const cbDoc = await dbGetDoc('payment_callbacks', checkoutRequestId, null, { system: true });
      if (cbDoc.exists && cbDoc.data) {
        return send(200, {
          success: true,
          checkoutRequestId,
          status: cbDoc.data.status || 'pending',
          callbackConfirmed: Boolean(cbDoc.data.callbackConfirmed),
          mpesaRef: cbDoc.data.mpesaRef || null,
          failureMessage: cbDoc.data.failureMessage || null,
          resultCode: typeof cbDoc.data.resultCode === 'number' ? cbDoc.data.resultCode : null,
          resultDesc: cbDoc.data.resultDesc || null,
        });
      }
      return send(200, {
        success: true,
        checkoutRequestId,
        status: 'pending',
        callbackConfirmed: false,
      });
    }

    // POST /api/v1/mpesa/test-stk
    if (pathname === '/api/v1/mpesa/test-stk' && req.method === 'POST') {
      const body = await parseBody(req);
      const { phone, recipientPhone, amount = 1, mode: rawMode } = body;
      const mode: PaymentMode = rawMode === 'till' ? 'till' : 'paybill';

      if (!phone) {
        return send(400, {
          success: false,
          message: 'Phone number is required for test STK push.',
        });
      }

      const creds = resolveMpesaCredentials(mode, hostHeader);
      const formattedPhone = formatMpesaPhone(phone);
      const publicAccRef =
        mode === 'paybill'
          ? formatAccountReferencePhone(recipientPhone || phone, 'TESTGIFT')
          : null;
      const darajaAccRef = publicAccRef || 'BuyGoods';

      if (!creds.hasLiveCredentials) {
        return send(503, {
          success: false,
          mode,
          missingKeys: creds.missingEnvKeys,
          message:
            mode === 'till'
              ? `Cannot send real STK push: Missing key(s): ${creds.missingEnvKeys.join(', ') || 'till_consumer_key, till_consumer_secret_key, till_pass_key, till_short_code'}.`
              : `Cannot send real STK push: Missing key(s): ${creds.missingEnvKeys.join(', ') || 'consumer_key, consumer_secret_key, pass_key, short_code'}.`,
        });
      }

      if (!creds.hasValidCallbackUrl) {
        return send(400, {
          success: false,
          mode,
          message:
            'Cannot send real STK push: A public HTTPS callback URL is required. Set mpesa_callback_url.',
        });
      }

      try {
        const { accessToken: token, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
        const domain = getDarajaDomain(resolvedEnv);
        const { timestamp, password } = getDarajaTimestampAndPassword(creds.businessShortCode, creds.passkey);

        const stkPayload = {
          BusinessShortCode: creds.businessShortCode,
          Password: password,
          Timestamp: timestamp,
          TransactionType: creds.transactionType,
          Amount: Math.max(1, Math.round(Number(amount))),
          PartyA: formattedPhone,
          PartyB: creds.partyB,
          PhoneNumber: formattedPhone,
          CallBackURL: creds.callbackUrl,
          AccountReference: darajaAccRef,
          TransactionDesc: mode === 'paybill' ? 'Test Paybill STK' : 'Test Till STK',
        };

        const stkRes = await fetch(`https://${domain}/mpesa/stkpush/v1/processrequest`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(stkPayload),
        });

        const stkData = await stkRes.json().catch(() => ({}));

        if (stkRes.ok && stkData.ResponseCode === '0' && stkData.CheckoutRequestID) {
          const liveCheckoutId = String(stkData.CheckoutRequestID).trim();
          const liveMerchantId = String(stkData.MerchantRequestID || '').trim();
          await dbSetDoc(
            'payment_callbacks',
            liveCheckoutId,
            {
              checkoutRequestId: liveCheckoutId,
              merchantRequestId: liveMerchantId || null,
              orderId: null,
              status: 'pending',
              callbackConfirmed: false,
              paymentMethodType: mode,
              shortcodeUsed: creds.partyB,
              accountReference: publicAccRef,
              payerPhone: formattedPhone,
              recipientPhone: recipientPhone ? formatMpesaPhone(recipientPhone) : formattedPhone,
              amount: Math.max(1, Math.round(Number(amount))),
              resultCode: null,
              resultDesc: null,
              mpesaRef: null,
              failureMessage: null,
              createdAt: { __serverTimestamp: true },
              updatedAt: { __serverTimestamp: true },
            },
            true,
            null,
            { system: true }
          ).catch(() => {});

          return send(200, {
            success: true,
            mode,
            environment: resolvedEnv,
            transactionType: creds.transactionType,
            shortcodeUsed: creds.partyB,
            businessShortCode: creds.businessShortCode,
            accountReference: publicAccRef,
            checkoutRequestId: liveCheckoutId,
            merchantRequestId: liveMerchantId,
            message: maskPhoneNumbersInText(
              stkData.CustomerMessage ||
                (mode === 'paybill'
                  ? `Real Paybill (${creds.partyB}) STK push sent to ${maskPhoneNumber(formattedPhone)} (Account: ${maskPhoneNumber(publicAccRef || '')}). Waiting for M-Pesa PIN & callback.`
                  : `Real Till (${creds.partyB}) STK push sent to ${maskPhoneNumber(formattedPhone)}. Waiting for M-Pesa PIN & callback.`)
            ),
          });
        }

        const rawTestErr =
          stkData.ResponseDescription ||
          stkData.errorMessage ||
          `Safaricom declined test STK request (HTTP ${stkRes.status})`;
        return send(400, {
          success: false,
          mode,
          environment: resolvedEnv,
          responseCode: stkData.ResponseCode || stkData.errorCode,
          message: formatDarajaErrorMessage(mode, rawTestErr, creds),
        });
      } catch (err: any) {
        return send(502, {
          success: false,
          mode,
          message: `Test STK Push error: ${err.message}`,
        });
      }
    }

    // POST /api/v1/payments/manual - Initiate/record a pending manual Paybill or Till payment reference
    // CRITICAL: Never marks payment as confirmed merely because a customer enters an M-Pesa code.
    if (pathname === '/api/v1/payments/manual' && req.method === 'POST') {
      runPendingPaymentExpirySweep();
      const body = await parseBody(req);
      const orderId = String(body?.orderId || '').trim();
      const paymentMethod = body?.paymentMethod === 'till' ? 'manual_till' : 'manual_paybill';
      const payerPhone = body?.payerPhone ? formatMpesaPhone(body.payerPhone) : null;
      const submittedCode = body?.mpesaCode ? sanitizeMpesaOrderId(body.mpesaCode) : null;

      if (!orderId) {
        return send(400, { success: false, message: 'orderId is required.' });
      }
      const orderSnap = await dbGetDoc('orders', orderId, null, { system: true });
      if (!orderSnap.exists || !orderSnap.data) {
        return send(404, { success: false, message: 'Order not found.' });
      }

      const ord = orderSnap.data;
      const requestedMethod: PaymentMode = paymentMethod === 'manual_till' ? 'till' : 'paybill';
      const ordPurchaseType: 'self' | 'other' = ord.purchaseType === 'other' ? 'other' : 'self';
      const creds = resolveMpesaCredentialsForStore({
        storeId: ord.storeId || null,
        purchaseType: ordPurchaseType,
        requestedMode: requestedMethod,
        category: ord.category || null,
        hostHeader,
      });
      if (creds.blocked) {
        return send(403, {
          success: false,
          code: creds.code,
          message: creds.message,
        });
      }
      const effectiveManualMethod = creds.mode === 'till' ? 'manual_till' : 'manual_paybill';
      const uniqueReference =
        effectiveManualMethod === 'manual_till'
          ? null
          : ord.accountReference || `VZ-${orderId.slice(-8).toUpperCase()}`;

      const manualExpiryCheck = checkPaymentWindowExpiredAfter2Hours({ orderId });
      if (manualExpiryCheck.expired && !manualExpiryCheck.alreadyCompleted) {
        const expiredErr =
          'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
        upsertPaymentRecord({
          orderId,
          userId: ord.userId || null,
          paymentMethod,
          amount: Number(ord.amount),
          mpesaCode: submittedCode,
          payerPhone: payerPhone || ord.payerPhone,
          paybillOrTill: creds.partyB,
          accountReference: uniqueReference,
          status: 'FAILED',
          failureMessage: expiredErr,
          expiredAfter2Hours: true,
        });
        await safeUpdateOrderInDb(orderId, {
          status: 'failed',
          paymentStatus: 'FAILED',
          fulfilmentStatus: 'FAILED',
          failureMessage: expiredErr,
          expiredAfter2Hours: true,
          updatedAt: { __serverTimestamp: true },
        }).catch(() => {});
        return send(400, {
          success: false,
          status: 'FAILED',
          expired: true,
          message: expiredErr,
        });
      }

      const paymentId = upsertPaymentRecord({
        orderId,
        userId: ord.userId || null,
        paymentMethod: effectiveManualMethod,
        amount: Number(ord.amount),
        mpesaCode: submittedCode,
        payerPhone: payerPhone || ord.payerPhone,
        paybillOrTill: creds.partyB,
        accountReference: uniqueReference,
        status: 'PENDING',
      });

      await safeUpdateOrderInDb(orderId, {
        paymentMethodType: creds.mode,
        accountReference: uniqueReference,
        shortcodeUsed: creds.partyB,
        credentialSource: creds.credentialSource,
        status: 'pending',
        paymentStatus: 'PENDING_PAYMENT',
        updatedAt: { __serverTimestamp: true },
      });

      return send(200, {
        success: true,
        paymentId,
        orderId,
        status: 'PENDING',
        verified: false,
        paymentMethod: effectiveManualMethod,
        paybillNumber: effectiveManualMethod === 'manual_paybill' ? creds.partyB : null,
        tillNumber: effectiveManualMethod === 'manual_till' ? creds.partyB : null,
        accountReference: uniqueReference,
        exactAmount: Number(ord.amount),
        instructions:
          effectiveManualMethod === 'manual_till'
            ? [
                'Go to M-Pesa menu -> Lipa na M-Pesa -> Buy Goods and Services.',
                `Enter Till Number: ${creds.partyB}`,
                `Enter Exact Amount: KSh ${Number(ord.amount)}`,
                'Enter your M-Pesa PIN and confirm.',
                'Payment will be verified automatically once Safaricom confirmation arrives.',
              ]
            : [
                'Go to M-Pesa menu -> Lipa na M-Pesa -> Pay Bill.',
                `Enter Business Number: ${creds.partyB}`,
                `Enter Account Number: ${uniqueReference}`,
                `Enter Exact Amount: KSh ${Number(ord.amount)}`,
                'Enter your M-Pesa PIN and confirm.',
                'Payment will be verified automatically once Safaricom C2B confirmation arrives.',
              ],
      });
    }

    // POST /api/v1/payments/stk-push - Authoritative Customer Checkout STK Push
    if (pathname === '/api/v1/payments/stk-push' && req.method === 'POST') {
      runPendingPaymentExpirySweep();
      const body = await parseBody(req);
      const {
        orderId,
        amount,
        payerPhone,
        recipientPhone,
        bundleName,
        network,
        category,
        purchaseType,
        paymentMethodType,
        accountReference,
        storeId,
      } = body;

      if (!payerPhone || (!amount && !orderId)) {
        return send(400, {
          success: false,
          error: 'Bad Request',
          message: 'payerPhone and amount (or orderId) are required to initiate M-Pesa STK push.',
        });
      }

      // Always read authoritative order amount from SQLite if orderId is supplied
      let authoritativeOrder: Record<string, any> | null = null;
      if (orderId) {
        const ordSnap = await dbGetDoc('orders', String(orderId), null, { system: true }).catch(() => null);
        if (ordSnap?.exists && ordSnap.data) {
          authoritativeOrder = ordSnap.data;
        }
        const stkExpiryCheck = checkPaymentWindowExpiredAfter2Hours({ orderId: String(orderId) });
        if (stkExpiryCheck.expired && !stkExpiryCheck.alreadyCompleted) {
          const expiredErr =
            'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
          await safeUpdateOrderInDb(String(orderId), {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: expiredErr,
            expiredAfter2Hours: true,
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
          upsertPaymentRecord({
            orderId: String(orderId),
            userId: authoritativeOrder?.userId || null,
            paymentMethod: paymentMethodType === 'paybill' ? 'mpesa_paybill_stk' : 'mpesa_till_stk',
            amount: Number(authoritativeOrder?.amount || amount || 0),
            payerPhone: String(payerPhone),
            status: 'FAILED',
            failureMessage: expiredErr,
            expiredAfter2Hours: true,
          });
          return send(400, {
            success: false,
            expired: true,
            status: 'FAILED',
            message: expiredErr,
          });
        }
      }
      const effectiveAmount = authoritativeOrder ? Number(authoritativeOrder.amount) : Number(amount);
      if (!Number.isFinite(effectiveAmount) || effectiveAmount <= 0) {
        return send(400, {
          success: false,
          error: 'Bad Request',
          message: 'A valid positive payment amount is required.',
        });
      }

      const resolvedPurchaseType: 'self' | 'other' =
        purchaseType === 'other' || purchaseType === 'gift' ? 'other' : 'self';
      const requestedMode: PaymentMode | undefined =
        paymentMethodType === 'paybill'
          ? 'paybill'
          : paymentMethodType === 'till'
          ? 'till'
          : undefined;
      const effectiveStoreId =
        authoritativeOrder?.storeId && authoritativeOrder.storeId !== 'main'
          ? String(authoritativeOrder.storeId).trim()
          : storeId && String(storeId).trim() !== 'main'
          ? String(storeId).trim()
          : null;
      const resolvedCategoryPre = String(
        authoritativeOrder?.category ||
          category ||
          (typeof accountReference === 'string' && accountReference.trim().toLowerCase() === 'airtime'
            ? 'airtime'
            : 'data')
      ).slice(0, 50);

      const creds = resolveMpesaCredentialsForStore({
        storeId: effectiveStoreId,
        purchaseType: resolvedPurchaseType,
        requestedMode,
        category: resolvedCategoryPre,
        hostHeader,
      });
      if (creds.blocked) {
        if (orderId) {
          await safeUpdateOrderInDb(String(orderId), {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: creds.message.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(403, {
          success: false,
          code: creds.code,
          message: creds.message,
        });
      }
      const resolvedMode: PaymentMode = creds.mode;

      const formattedPayerPhone = formatMpesaPhone(payerPhone);
      const effectiveRecipient =
        recipientPhone && String(recipientPhone).trim()
          ? String(recipientPhone).trim()
          : resolvedPurchaseType === 'self'
          ? payerPhone
          : accountReference || payerPhone;

      const explicitAccRefRaw = typeof accountReference === 'string' ? accountReference.trim() : '';
      const publicAccRef =
        resolvedMode === 'paybill'
          ? explicitAccRefRaw
            ? formatAccountReferencePhone(explicitAccRefRaw, 'PAYBILL')
            : formatAccountReferencePhone(effectiveRecipient, 'GIFT')
          : null;
      const darajaAccRef = publicAccRef || 'BuyGoods';
      const resolvedCategory = String(
        authoritativeOrder?.category || category || (String(publicAccRef || '').toLowerCase() === 'airtime' ? 'airtime' : 'data')
      ).slice(0, 50);
      const resolvedCategoryLower = resolvedCategory.toLowerCase();

      if (!isSafaricomMsisdn(formattedPayerPhone)) {
        const payerErr =
          'The phone number making M-Pesa payment must be a Safaricom number (e.g. 070x, 071x, 072x, 079x, 011x).';
        if (orderId) {
          await safeUpdateOrderInDb(orderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: payerErr.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(400, {
          success: false,
          error: 'Invalid Payer Network',
          message: payerErr,
        });
      }

      if (resolvedPurchaseType === 'self' && resolvedCategoryLower !== 'subscription') {
        const formattedRecipient = formatMpesaPhone(effectiveRecipient);
        const netLower = String(network || authoritativeOrder?.network || '').trim().toLowerCase();
        const isAirtime =
          resolvedCategoryLower === 'airtime' || String(publicAccRef || '').toLowerCase() === 'airtime';

        if (isAirtime) {
          if (normalizeAirtimeNetwork(network || authoritativeOrder?.network) !== 'Safaricom' || !isSafaricomMsisdn(formattedRecipient)) {
            const selfAirtimeErr =
              'Buying airtime for self is only allowed for Safaricom numbers and the Safaricom carrier.';
            if (orderId) {
              await safeUpdateOrderInDb(orderId, {
                status: 'failed',
                paymentStatus: 'FAILED',
                fulfilmentStatus: 'FAILED',
                failureMessage: selfAirtimeErr.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              }).catch(() => {});
            }
            return send(400, {
              success: false,
              error: 'Safaricom Only For Self',
              message: selfAirtimeErr,
            });
          }
        } else {
          const explicitlyNonSafaricomOffer =
            netLower === 'air' ||
            netLower === 'tel' ||
            netLower.includes('airtel') ||
            netLower.includes('telkom') ||
            netLower.includes('equitel') ||
            netLower.includes('jtl') ||
            netLower.includes('faiba');

          if (explicitlyNonSafaricomOffer || !isSafaricomMsisdn(formattedRecipient)) {
            const selfOfferErr =
              'Pay for Self offers are only available for Safaricom offers and Safaricom numbers. Use Gift a Friend with a Safaricom paying number for other networks.';
            if (orderId) {
              await safeUpdateOrderInDb(orderId, {
                status: 'failed',
                paymentStatus: 'FAILED',
                fulfilmentStatus: 'FAILED',
                failureMessage: selfOfferErr.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              }).catch(() => {});
            }
            return send(400, {
              success: false,
              error: 'Safaricom Only For Self',
              message: selfOfferErr,
            });
          }
        }
      }

      if (!creds.hasLiveCredentials) {
        const missingErr =
          resolvedMode === 'till'
            ? `Unable to send real M-Pesa STK Push: Missing environment variable(s) (${creds.missingEnvKeys.join(', ') || 'till_consumer_key, till_consumer_secret_key, till_pass_key, till_short_code'}).`
            : `Unable to send real M-Pesa STK Push: Missing environment variable(s) (${creds.missingEnvKeys.join(', ') || 'consumer_key, consumer_secret_key, pass_key, short_code'}).`;
        if (orderId) {
          await safeUpdateOrderInDb(orderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: missingErr.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(503, {
          success: false,
          liveGateway: false,
          paymentMethodType: resolvedMode,
          missingKeys: creds.missingEnvKeys,
          message: missingErr,
        });
      }

      if (!creds.hasValidCallbackUrl) {
        const cbErr =
          'Unable to send real M-Pesa STK Push: A public HTTPS CallBackURL is required so Safaricom can confirm payment completion or cancellation. Set mpesa_callback_url.';
        if (orderId) {
          await safeUpdateOrderInDb(orderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: cbErr.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(400, {
          success: false,
          liveGateway: false,
          paymentMethodType: resolvedMode,
          message: cbErr,
        });
      }

      const txDesc = (bundleName || authoritativeOrder?.bundleName || 'Telecom Bundle Payment').substring(0, 20);
      const callbackUrlWithOrder = orderId
        ? `${creds.callbackUrl}${creds.callbackUrl.includes('?') ? '&' : '?'}orderId=${encodeURIComponent(orderId)}`
        : creds.callbackUrl;

      try {
        const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
        const domain = getDarajaDomain(resolvedEnv);
        const { timestamp, password } = getDarajaTimestampAndPassword(creds.businessShortCode, creds.passkey);

        const stkRes = await fetch(`https://${domain}/mpesa/stkpush/v1/processrequest`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            BusinessShortCode: creds.businessShortCode,
            Password: password,
            Timestamp: timestamp,
            TransactionType: creds.transactionType,
            Amount: Math.max(1, Math.round(effectiveAmount)),
            PartyA: formattedPayerPhone,
            PartyB: creds.partyB,
            PhoneNumber: formattedPayerPhone,
            CallBackURL: callbackUrlWithOrder,
            AccountReference: darajaAccRef,
            TransactionDesc: txDesc,
          }),
        });

        const stkData = await stkRes.json().catch(() => ({}));

        if (stkRes.ok && stkData.ResponseCode === '0' && stkData.CheckoutRequestID) {
          const liveCheckoutId = String(stkData.CheckoutRequestID).trim();
          const liveMerchantId = String(stkData.MerchantRequestID || '').trim();

          if (orderId) {
            PAYMENT_SESSIONS.set(orderId, {
              orderId,
              checkoutRequestId: liveCheckoutId,
              merchantRequestId: liveMerchantId,
              status: 'pending',
              callbackConfirmed: false,
              liveGateway: true,
              environment: resolvedEnv,
              paymentMethodType: resolvedMode,
              transactionType: creds.transactionType,
              shortcodeUsed: creds.partyB || '',
              businessShortCode: creds.businessShortCode || '',
              storeId: effectiveStoreId,
              credentialSource: creds.credentialSource,
              accountReference: publicAccRef,
              payerPhone,
              formattedPhone: formattedPayerPhone,
              recipientPhone: effectiveRecipient,
              amount: effectiveAmount,
              bundleName: bundleName || authoritativeOrder?.bundleName || 'Telecom Bundle',
              network: network || authoritativeOrder?.network || 'Safaricom',
              category: resolvedCategory,
              purchaseType: resolvedPurchaseType,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            });

            await safeUpdateOrderInDb(orderId, {
              checkoutRequestId: liveCheckoutId,
              shortcodeUsed: creds.partyB || null,
              paymentMethodType: resolvedMode,
              credentialSource: creds.credentialSource,
              accountReference: publicAccRef,
              callbackConfirmed: false,
              updatedAt: { __serverTimestamp: true },
            }).catch(() => {});
          }

          upsertPaymentRecord({
            orderId: orderId || null,
            userId: authoritativeOrder?.userId || null,
            paymentMethod: resolvedMode === 'paybill' ? 'mpesa_paybill_stk' : 'mpesa_till_stk',
            amount: effectiveAmount,
            checkoutRequestId: liveCheckoutId,
            merchantRequestId: liveMerchantId || null,
            payerPhone: formattedPayerPhone,
            paybillOrTill: creds.partyB || null,
            accountReference: publicAccRef,
            status: 'PENDING',
          });

          await dbSetDoc(
            'payment_callbacks',
            liveCheckoutId,
            {
              checkoutRequestId: liveCheckoutId,
              merchantRequestId: liveMerchantId || null,
              orderId: orderId || null,
              storeId: effectiveStoreId,
              credentialSource: creds.credentialSource,
              purchaseType: resolvedPurchaseType,
              status: 'pending',
              callbackConfirmed: false,
              paymentMethodType: resolvedMode,
              shortcodeUsed: creds.partyB || null,
              accountReference: publicAccRef,
              payerPhone: String(formattedPayerPhone).slice(0, 25),
              recipientPhone: String(effectiveRecipient).slice(0, 25),
              amount: effectiveAmount,
              resultCode: null,
              resultDesc: null,
              mpesaRef: null,
              failureMessage: null,
              createdAt: { __serverTimestamp: true },
              updatedAt: { __serverTimestamp: true },
            },
            true,
            null,
            { system: true }
          ).catch(() => {});

          return send(200, {
            success: true,
            liveGateway: true,
            environment: resolvedEnv,
            paymentMethodType: resolvedMode,
            transactionType: creds.transactionType,
            shortcodeUsed: creds.partyB,
            businessShortCode: creds.businessShortCode,
            accountReference: publicAccRef,
            payerPhone: formattedPayerPhone,
            recipientPhone: effectiveRecipient,
            checkoutRequestId: liveCheckoutId,
            merchantRequestId: liveMerchantId,
            responseCode: stkData.ResponseCode,
            responseDescription: stkData.ResponseDescription || 'STK Push sent to subscriber',
            customerMessage: maskPhoneNumbersInText(
              stkData.CustomerMessage ||
                (resolvedMode === 'paybill'
                  ? `Paybill (${creds.partyB}) STK push sent to ${maskPhoneNumber(payerPhone)} (Account: ${maskPhoneNumber(publicAccRef || '')}). Enter your M-Pesa PIN.`
                  : `Till (${creds.partyB}) STK push sent to ${maskPhoneNumber(payerPhone)}. Enter your M-Pesa PIN.`)
            ),
          });
        }

        const rawDarajaErr =
          stkData.errorMessage ||
          stkData.ResponseDescription ||
          `Safaricom Daraja declined the STK push request (HTTP ${stkRes.status}).`;
        const darajaErr = formatDarajaErrorMessage(resolvedMode, rawDarajaErr, creds);
        if (orderId) {
          PAYMENT_SESSIONS.set(orderId, {
            orderId,
            status: 'failed',
            liveGateway: true,
            failureMessage: darajaErr,
            updatedAt: new Date().toISOString(),
          });
          await safeUpdateOrderInDb(orderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: String(darajaErr).slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(400, {
          success: false,
          liveGateway: true,
          paymentMethodType: resolvedMode,
          transactionType: creds.transactionType,
          shortcodeUsed: creds.partyB,
          accountReference: publicAccRef,
          responseCode: stkData.ResponseCode || stkData.errorCode || 'ERR',
          message: darajaErr,
        });
      } catch (darajaEx: any) {
        const errMsg = darajaEx?.message || 'Unable to reach Safaricom M-Pesa gateway.';
        if (orderId) {
          PAYMENT_SESSIONS.set(orderId, {
            orderId,
            status: 'failed',
            liveGateway: true,
            failureMessage: errMsg,
            updatedAt: new Date().toISOString(),
          });
          await safeUpdateOrderInDb(orderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: String(errMsg).slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        return send(502, {
          success: false,
          liveGateway: true,
          paymentMethodType: resolvedMode,
          message: `M-Pesa Daraja Error: ${errMsg}`,
        });
      }
    }

    // GET /api/v1/payments/query-stk/:checkoutRequestId
    if (pathname.startsWith('/api/v1/payments/query-stk/')) {
      runPendingPaymentExpirySweep();
      const checkoutRequestId = decodeURIComponent(pathname.replace('/api/v1/payments/query-stk/', '').trim());
      const queryModeParam = searchParams.get('mode');
      const queryOrderId = searchParams.get('orderId') || '';
      let matchedSession: any = queryOrderId ? PAYMENT_SESSIONS.get(queryOrderId) || null : null;
      if (!matchedSession) {
        for (const sess of PAYMENT_SESSIONS.values()) {
          if (sess.checkoutRequestId === checkoutRequestId) {
            matchedSession = sess;
            break;
          }
        }
      }

      if (checkoutRequestId) {
        const existingCb = await dbGetDoc('payment_callbacks', checkoutRequestId, null, { system: true }).catch(() => null);
        if (existingCb?.exists && existingCb.data?.callbackConfirmed) {
          const cb = existingCb.data;
          const resolvedId = queryOrderId || cb.orderId || matchedSession?.orderId || '';
          let promotedOrderId: string | undefined;
          if (resolvedId && cb.status && cb.status !== 'pending') {
            const syncRes = await syncOrderFromCallbackRecord(resolvedId, checkoutRequestId, firebaseToken).catch(() => null);
            promotedOrderId = syncRes?.promotedOrderId;
          }
          const canonicalOrderId =
            promotedOrderId ||
            (cb.status === 'completed' && cb.mpesaRef ? sanitizeMpesaOrderId(String(cb.mpesaRef)) : undefined) ||
            cb.orderId ||
            resolvedId ||
            undefined;
          return send(200, {
            success: true,
            liveQuery: true,
            callbackConfirmed: true,
            orderId: canonicalOrderId,
            normalizedStatus: cb.status || 'pending',
            mpesaRef: cb.mpesaRef || undefined,
            failureMessage: cb.failureMessage || '',
            ResultCode: cb.resultCode,
            ResultDesc: cb.resultDesc,
          });
        }
      }

      const resolvedOrderId =
        queryOrderId ||
        matchedSession?.orderId ||
        (checkoutRequestId ? findOrderIdByCheckoutRequestId(checkoutRequestId) || '' : '');
      const mode: PaymentMode =
        queryModeParam === 'till'
          ? 'till'
          : queryModeParam === 'paybill'
          ? 'paybill'
          : matchedSession?.paymentMethodType === 'till'
          ? 'till'
          : 'paybill';

      let queryStoreId: string | null = (searchParams.get('storeId') || '').trim() || matchedSession?.storeId || null;
      let queryPurchaseType: 'self' | 'other' =
        matchedSession?.purchaseType === 'other' ? 'other' : mode === 'paybill' ? 'other' : 'self';
      let queryCategory: string | null = matchedSession?.category || null;
      if (!queryStoreId && resolvedOrderId) {
        const ordSnap = await dbGetDoc('orders', resolvedOrderId, null, { system: true }).catch(() => null);
        if (ordSnap?.exists && ordSnap.data) {
          queryStoreId = ordSnap.data.storeId || null;
          if (ordSnap.data.purchaseType === 'other' || ordSnap.data.purchaseType === 'self') {
            queryPurchaseType = ordSnap.data.purchaseType;
          }
          if (ordSnap.data.category) queryCategory = String(ordSnap.data.category);
        }
      }
      if (!queryStoreId && checkoutRequestId) {
        const cbLookup = await dbGetDoc('payment_callbacks', checkoutRequestId, null, { system: true }).catch(() => null);
        if (cbLookup?.exists && cbLookup.data) {
          queryStoreId = cbLookup.data.storeId || null;
          if (cbLookup.data.purchaseType === 'other' || cbLookup.data.purchaseType === 'self') {
            queryPurchaseType = cbLookup.data.purchaseType;
          }
        }
      }
      const queryExpiry = checkPaymentWindowExpiredAfter2Hours({
        orderId: resolvedOrderId || queryOrderId,
        checkoutRequestId,
      });
      if (queryExpiry.expired && !queryExpiry.alreadyCompleted) {
        const expiredMsg =
          'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
        if (checkoutRequestId) {
          await dbSetDoc(
            'payment_callbacks',
            checkoutRequestId,
            {
              checkoutRequestId,
              ...(resolvedOrderId ? { orderId: resolvedOrderId } : {}),
              status: 'failed',
              callbackConfirmed: false,
              failureMessage: expiredMsg,
              expiredAfter2Hours: true,
              updatedAt: { __serverTimestamp: true },
            },
            true,
            null,
            { system: true }
          ).catch(() => {});
        }
        upsertPaymentRecord({
          orderId: resolvedOrderId || null,
          paymentMethod: mode,
          amount: Number(matchedSession?.amount || 0),
          checkoutRequestId: checkoutRequestId || null,
          status: 'FAILED',
          failureMessage: expiredMsg,
          expiredAfter2Hours: true,
        });
        if (resolvedOrderId) {
          await safeUpdateOrderInDb(resolvedOrderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: expiredMsg,
            expiredAfter2Hours: true,
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
        }
        if (matchedSession) {
          matchedSession.status = 'failed';
          matchedSession.failureMessage = expiredMsg;
          matchedSession.expiredAfter2Hours = true;
          matchedSession.updatedAt = new Date().toISOString();
          PAYMENT_SESSIONS.set(matchedSession.orderId, matchedSession);
        }
        return send(200, {
          success: true,
          liveQuery: true,
          callbackConfirmed: false,
          expired: true,
          orderId: resolvedOrderId || undefined,
          normalizedStatus: 'failed',
          failureMessage: expiredMsg,
          mode,
        });
      }

      const resolvedQueryCreds = resolveMpesaCredentialsForStore({
        storeId: queryStoreId,
        purchaseType: queryPurchaseType,
        requestedMode: mode,
        category: queryCategory,
        hostHeader,
      });
      const creds = resolvedQueryCreds.blocked
        ? resolveMpesaCredentials(mode, hostHeader)
        : resolvedQueryCreds;

      if (creds.hasLiveCredentials && checkoutRequestId) {
        try {
          const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
          const domain = getDarajaDomain(resolvedEnv);
          const { timestamp, password } = getDarajaTimestampAndPassword(creds.businessShortCode, creds.passkey);

          const qRes = await fetch(`https://${domain}/mpesa/stkpushquery/v1/query`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              BusinessShortCode: creds.businessShortCode,
              Password: password,
              Timestamp: timestamp,
              CheckoutRequestID: checkoutRequestId,
            }),
          });

          const qData = await qRes.json().catch(() => ({}));
          const rawCode = qData.ResultCode;
          const rawDesc = String(qData.ResultDesc || qData.errorMessage || '').trim();
          const descLower = rawDesc.toLowerCase();

          let normalizedStatus: 'pending' | 'completed' | 'cancelled' | 'insufficient_funds' | 'failed' = 'pending';
          let failureMessage = '';
          let resolvedReceipt = '';
          let callbackConfirmed = false;

          const isStillProcessingResponse =
            !qRes.ok ||
            Boolean(qData.errorCode) ||
            rawCode === undefined ||
            rawCode === null ||
            String(rawCode).trim() === '' ||
            rawCode === '4999' ||
            rawCode === 4999 ||
            descLower.includes('still under processing') ||
            descLower.includes('under processing') ||
            descLower.includes('being processed') ||
            descLower.includes('in progress') ||
            descLower.includes('pending');

          if (isStillProcessingResponse) {
            normalizedStatus = 'pending';
          } else if (rawCode === '0' || rawCode === 0) {
            const latestCb = await dbGetDoc('payment_callbacks', checkoutRequestId, null, { system: true }).catch(() => null);
            if (latestCb?.exists && latestCb.data?.callbackConfirmed && latestCb.data?.status === 'completed' && latestCb.data?.mpesaRef) {
              normalizedStatus = 'completed';
              resolvedReceipt = String(latestCb.data.mpesaRef);
              callbackConfirmed = true;
            } else {
              normalizedStatus = 'pending';
            }
          } else if (rawCode === '1032' || rawCode === 1032) {
            normalizedStatus = 'cancelled';
            failureMessage = rawDesc
              ? `Payment has been cancelled (${rawDesc}).`
              : 'Payment has been cancelled by subscriber.';
          } else if (rawCode === '1' || rawCode === 1 || descLower.includes('insufficient')) {
            normalizedStatus = 'insufficient_funds';
            failureMessage = rawDesc || 'Insufficient funds in M-Pesa account.';
          } else {
            normalizedStatus = 'failed';
            failureMessage = rawDesc || `Payment failed (Safaricom code ${rawCode}).`;
          }

          if (normalizedStatus === 'pending') {
            const postQueryExpiry = checkPaymentWindowExpiredAfter2Hours({
              orderId: resolvedOrderId || queryOrderId,
              checkoutRequestId,
            });
            if (postQueryExpiry.expired && !postQueryExpiry.alreadyCompleted) {
              normalizedStatus = 'failed';
              failureMessage =
                'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
            }
          }

          if (matchedSession && normalizedStatus !== 'pending') {
            matchedSession.status = normalizedStatus;
            if (resolvedReceipt) matchedSession.mpesaRef = resolvedReceipt;
            if (failureMessage) matchedSession.failureMessage = failureMessage;
            matchedSession.callbackConfirmed = callbackConfirmed;
            matchedSession.updatedAt = new Date().toISOString();
            PAYMENT_SESSIONS.set(matchedSession.orderId, matchedSession);
          }

          if (
            normalizedStatus === 'cancelled' ||
            normalizedStatus === 'insufficient_funds' ||
            normalizedStatus === 'failed'
          ) {
            await dbSetDoc(
              'payment_callbacks',
              checkoutRequestId,
              {
                checkoutRequestId,
                ...(resolvedOrderId ? { orderId: resolvedOrderId } : {}),
                status: normalizedStatus,
                callbackConfirmed: false,
                resultCode: Number.isFinite(Number(rawCode)) ? Number(rawCode) : null,
                resultDesc: rawDesc ? rawDesc.slice(0, 256) : null,
                failureMessage: failureMessage.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              },
              true,
              null,
              { system: true }
            ).catch(() => {});

            upsertPaymentRecord({
              orderId: resolvedOrderId || null,
              paymentMethod: mode,
              amount: Number(matchedSession?.amount || 0),
              checkoutRequestId,
              status:
                normalizedStatus === 'cancelled'
                  ? 'CANCELLED'
                  : normalizedStatus === 'insufficient_funds'
                  ? 'INSUFFICIENT_FUNDS'
                  : 'FAILED',
              failureMessage,
              callbackResponse: qData,
            });

            if (resolvedOrderId) {
              await safeUpdateOrderInDb(resolvedOrderId, {
                status: normalizedStatus,
                paymentStatus: normalizedStatus === 'cancelled' ? 'CANCELLED' : 'FAILED',
                fulfilmentStatus: 'FAILED',
                failureMessage: failureMessage.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              }).catch(() => {});
            }
          }
          let canonicalOrderId = resolvedOrderId || undefined;
          if (normalizedStatus === 'completed' && resolvedOrderId) {
            const syncRes = await syncOrderFromCallbackRecord(resolvedOrderId, checkoutRequestId, firebaseToken).catch(() => null);
            canonicalOrderId =
              syncRes?.promotedOrderId ||
              (resolvedReceipt ? sanitizeMpesaOrderId(resolvedReceipt) : undefined) ||
              resolvedOrderId;
          }

          return send(200, {
            success: true,
            liveQuery: true,
            callbackConfirmed,
            orderId: canonicalOrderId,
            stkProcessedAwaitingCallback: (rawCode === '0' || rawCode === 0) && normalizedStatus === 'pending',
            mode,
            normalizedStatus,
            mpesaRef: resolvedReceipt || undefined,
            failureMessage,
            ...qData,
          });
        } catch (err: any) {
          return send(200, {
            success: true,
            liveQuery: false,
            normalizedStatus: 'pending',
            mode,
            message: err.message,
          });
        }
      }

      return send(200, {
        success: true,
        liveQuery: false,
        normalizedStatus: 'pending',
        mode,
        message: 'Query not dispatched; Daraja credentials not configured for this mode.',
      });
    }

    // GET /api/v1/payments/status/:orderId
    if (pathname.startsWith('/api/v1/payments/status/')) {
      runPendingPaymentExpirySweep();
      const targetOrderId = decodeURIComponent(pathname.replace('/api/v1/payments/status/', '').trim());
      const queryCheckoutId = (searchParams.get('checkoutRequestId') || '').trim();
      const session = PAYMENT_SESSIONS.get(targetOrderId);

      if (!session || session.status === 'pending') {
        try {
          let lookupOrderId = MIGRATED_ORDER_IDS.get(targetOrderId) || targetOrderId;
          let dbOrder = await dbGetDoc('orders', lookupOrderId, null, { system: true }).catch(() => ({ exists: false, id: lookupOrderId, data: null as any }));
          const checkoutId = queryCheckoutId || dbOrder.data?.checkoutRequestId || session?.checkoutRequestId;

          if ((!dbOrder.exists || dbOrder.data?.status === 'pending') && checkoutId) {
            const cbSync = await syncOrderFromCallbackRecord(lookupOrderId, checkoutId, firebaseToken);
            if (cbSync) {
              if (cbSync.promotedOrderId) {
                lookupOrderId = cbSync.promotedOrderId;
                const promotedOrder = await dbGetDoc('orders', lookupOrderId, null, { system: true }).catch(() => null);
                if (promotedOrder?.exists && promotedOrder.data) {
                  dbOrder = promotedOrder;
                }
              }
              if (!dbOrder.exists || !dbOrder.data) {
                return send(200, {
                  success: true,
                  orderId: cbSync.promotedOrderId || lookupOrderId,
                  previousOrderId: lookupOrderId !== targetOrderId ? targetOrderId : undefined,
                  status: cbSync.status,
                  callbackConfirmed: Boolean(cbSync.callbackConfirmed),
                  mpesaRef: cbSync.mpesaRef,
                  failureMessage: cbSync.failureMessage,
                  checkoutRequestId: checkoutId,
                });
              }
            }
          }

          if (dbOrder.exists && dbOrder.data) {
            let dbStatus = dbOrder.data.status || 'pending';
            let resolvedMpesaRef = dbOrder.data.mpesaRef;
            let resolvedFailureMsg = dbOrder.data.failureMessage;
            let resolvedCallbackConfirmed = Boolean(dbOrder.data.callbackConfirmed);

            if (dbStatus === 'pending' && checkoutId) {
              const cbSync = await syncOrderFromCallbackRecord(lookupOrderId, checkoutId, firebaseToken);
              if (cbSync) {
                dbStatus = cbSync.status;
                if (cbSync.promotedOrderId) lookupOrderId = cbSync.promotedOrderId;
                if (cbSync.mpesaRef) resolvedMpesaRef = cbSync.mpesaRef;
                if (cbSync.failureMessage) resolvedFailureMsg = cbSync.failureMessage;
                resolvedCallbackConfirmed = Boolean(cbSync.callbackConfirmed);
              }
            }

            const statusExpiry = checkPaymentWindowExpiredAfter2Hours({
              orderId: lookupOrderId,
              checkoutRequestId: checkoutId,
            });
            const createdMs = parsePaymentTimestampMs(dbOrder.data.createdAt || dbOrder.data.updatedAt);
            const elapsedMs = Number.isFinite(createdMs) ? Date.now() - createdMs : 0;

            if (
              dbStatus === 'pending' &&
              ((statusExpiry.expired && !statusExpiry.alreadyCompleted) ||
                (Number.isFinite(createdMs) && elapsedMs >= PAYMENT_EXPIRY_WINDOW_MS))
            ) {
              dbStatus = 'failed';
              resolvedFailureMsg =
                'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
              await safeUpdateOrderInDb(lookupOrderId, {
                status: 'failed',
                paymentStatus: 'FAILED',
                fulfilmentStatus: 'FAILED',
                failureMessage: resolvedFailureMsg.slice(0, 256),
                expiredAfter2Hours: true,
                updatedAt: { __serverTimestamp: true },
              }).catch(() => {});
              upsertPaymentRecord({
                orderId: lookupOrderId,
                userId: dbOrder.data.userId || null,
                paymentMethod: dbOrder.data.paymentMethodType || 'till',
                amount: Number(dbOrder.data.amount || 0),
                checkoutRequestId: checkoutId || null,
                status: 'FAILED',
                failureMessage: resolvedFailureMsg,
                expiredAfter2Hours: true,
              });
              if (checkoutId) {
                await dbSetDoc(
                  'payment_callbacks',
                  checkoutId,
                  {
                    checkoutRequestId: checkoutId,
                    orderId: lookupOrderId,
                    status: 'failed',
                    callbackConfirmed: false,
                    failureMessage: resolvedFailureMsg.slice(0, 256),
                    expiredAfter2Hours: true,
                    updatedAt: { __serverTimestamp: true },
                  },
                  true,
                  null,
                  { system: true }
                ).catch(() => {});
              }
            }

            if (!session) {
              return send(200, {
                success: true,
                orderId: dbOrder.id || lookupOrderId,
                previousOrderId: (dbOrder.id || lookupOrderId) !== targetOrderId ? targetOrderId : undefined,
                status: dbStatus,
                callbackConfirmed: resolvedCallbackConfirmed,
                mpesaRef: resolvedMpesaRef,
                failureMessage: resolvedFailureMsg,
                checkoutRequestId: dbOrder.data.checkoutRequestId || checkoutId,
                paymentMethodType: dbOrder.data.paymentMethodType,
                accountReference: dbOrder.data.accountReference,
                airtimeStatus: dbOrder.data.airtimeStatus,
                airtimeProvider: dbOrder.data.airtimeProvider,
                airtimeDispatchRef: dbOrder.data.airtimeDispatchRef,
                airtimeDispatchMessage: dbOrder.data.airtimeDispatchMessage,
                airtimeDispatchedAmount: dbOrder.data.airtimeDispatchedAmount,
              });
            }
            if (dbStatus !== 'pending') {
              session.orderId = dbOrder.id || lookupOrderId;
              session.status = dbStatus;
              session.callbackConfirmed = resolvedCallbackConfirmed;
              if (resolvedMpesaRef) session.mpesaRef = resolvedMpesaRef;
              if (resolvedFailureMsg) session.failureMessage = resolvedFailureMsg;
              if (dbOrder.data.airtimeStatus) session.airtimeStatus = dbOrder.data.airtimeStatus;
              if (dbOrder.data.airtimeProvider) session.airtimeProvider = dbOrder.data.airtimeProvider;
              if (dbOrder.data.airtimeDispatchRef) session.airtimeDispatchRef = dbOrder.data.airtimeDispatchRef;
              if (dbOrder.data.airtimeDispatchMessage) session.airtimeDispatchMessage = dbOrder.data.airtimeDispatchMessage;
              if (dbOrder.data.airtimeDispatchedAmount !== undefined) session.airtimeDispatchedAmount = dbOrder.data.airtimeDispatchedAmount;
              session.updatedAt = new Date().toISOString();
              PAYMENT_SESSIONS.set(targetOrderId, session);
              if (session.orderId) PAYMENT_SESSIONS.set(session.orderId, session);
              return send(200, {
                success: true,
                ...session,
              });
            }
          }
        } catch {}
      }

      if (!session) {
        return send(200, {
          success: true,
          orderId: targetOrderId,
          status: 'pending',
          callbackConfirmed: false,
          message: 'Waiting for Safaricom M-Pesa callback confirmation...',
        });
      }

      if (session.status === 'pending' && (session.createdAt || session.updatedAt)) {
        const sessCreatedMs = parsePaymentTimestampMs(session.createdAt || session.updatedAt);
        const ageMs = Number.isFinite(sessCreatedMs) ? Date.now() - sessCreatedMs : 0;
        if (Number.isFinite(sessCreatedMs) && ageMs >= PAYMENT_EXPIRY_WINDOW_MS) {
          session.status = 'failed';
          session.failureMessage =
            'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
          session.expiredAfter2Hours = true;
          session.updatedAt = new Date().toISOString();
          PAYMENT_SESSIONS.set(targetOrderId, session);
          await safeUpdateOrderInDb(targetOrderId, {
            status: 'failed',
            paymentStatus: 'FAILED',
            fulfilmentStatus: 'FAILED',
            failureMessage: session.failureMessage.slice(0, 256),
            expiredAfter2Hours: true,
            updatedAt: { __serverTimestamp: true },
          }).catch(() => {});
          upsertPaymentRecord({
            orderId: targetOrderId,
            paymentMethod: session.paymentMethodType || 'till',
            amount: Number(session.amount || 0),
            checkoutRequestId: session.checkoutRequestId || null,
            status: 'FAILED',
            failureMessage: session.failureMessage,
            expiredAfter2Hours: true,
          });
        }
      }

      return send(200, {
        success: true,
        ...session,
      });
    }

    // POST /api/v1/payments/callback - Idempotent Safaricom M-Pesa STK Callback Webhook
    if (pathname === '/api/v1/payments/callback' && req.method === 'POST') {
      runPendingPaymentExpirySweep();
      const callbackData = await parseBody(req);
      console.log('[M-Pesa Webhook Callback received]:', JSON.stringify(callbackData));

      const stkCallback = callbackData?.Body?.stkCallback;
      if (stkCallback) {
        const checkoutId = String(stkCallback.CheckoutRequestID || '').trim();
        const merchantId = String(stkCallback.MerchantRequestID || '').trim();
        const resultCode = Number(stkCallback.ResultCode);
        const resultDesc = String(stkCallback.ResultDesc || '').trim();
        const descLower = resultDesc.toLowerCase();

        // Duplicate callback idempotency check
        if (checkoutId) {
          const priorCb = await dbGetDoc('payment_callbacks', checkoutId, null, { system: true }).catch(() => null);
          if (priorCb?.exists && priorCb.data?.callbackConfirmed && priorCb.data?.status === 'completed' && priorCb.data?.mpesaRef) {
            return send(200, {
              ResultCode: 0,
              ResultDesc: 'Duplicate callback ignored safely (already processed)',
            });
          }
        }

        const metaItems = Array.isArray(stkCallback.CallbackMetadata?.Item)
          ? stkCallback.CallbackMetadata.Item
          : [];
        const findMeta = (name: string) => metaItems.find((i: any) => i?.Name === name)?.Value;
        const receiptRaw = findMeta('MpesaReceiptNumber');
        const paidAmountRaw = findMeta('Amount');
        const callbackPhoneRaw = findMeta('PhoneNumber');
        const txDateRaw = findMeta('TransactionDate');

        let resolvedOrderId: string | null = searchParams.get('orderId') || null;
        let existingCbData: any = null;

        if (checkoutId) {
          const cbSnap = await dbGetDoc('payment_callbacks', checkoutId, null, { system: true }).catch(() => null);
          if (cbSnap?.exists && cbSnap.data) {
            existingCbData = cbSnap.data;
            if (!resolvedOrderId && (existingCbData.originalOrderId || existingCbData.orderId)) {
              resolvedOrderId = String(existingCbData.originalOrderId || existingCbData.orderId);
            }
          }
        }

        if (!resolvedOrderId && checkoutId) {
          for (const [k, sess] of PAYMENT_SESSIONS.entries()) {
            if (sess.checkoutRequestId === checkoutId) {
              resolvedOrderId = k;
              break;
            }
          }
        }

        if (!resolvedOrderId && checkoutId) {
          resolvedOrderId = findOrderIdByCheckoutRequestId(checkoutId);
        }

        const existingOrderSnap = resolvedOrderId
          ? await dbGetDoc('orders', resolvedOrderId, null, { system: true }).catch(() => null)
          : null;
        const expectedAmount = Number(existingOrderSnap?.data?.amount ?? existingCbData?.amount ?? 0);
        const paidAmountNum = paidAmountRaw !== undefined && paidAmountRaw !== null ? Number(paidAmountRaw) : null;

        const cbExpiryCheck = checkPaymentWindowExpiredAfter2Hours({
          orderId: resolvedOrderId,
          checkoutRequestId: checkoutId,
        });
        const expiredPast2Hours = cbExpiryCheck.expired && !cbExpiryCheck.alreadyCompleted;

        let resolvedStatus: 'completed' | 'insufficient_funds' | 'cancelled' | 'failed' = 'failed';
        let mpesaRef: string | null = null;
        let failureMessage: string | null = null;

        if (expiredPast2Hours) {
          resolvedStatus = 'failed';
          mpesaRef = receiptRaw ? String(receiptRaw).trim().slice(0, 64) : null;
          failureMessage =
            'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
        } else if (resultCode === 0) {
          if (receiptRaw) {
            if (expectedAmount > 0 && paidAmountNum !== null && paidAmountNum + 0.01 < expectedAmount) {
              resolvedStatus = 'failed';
              mpesaRef = String(receiptRaw).trim().slice(0, 64);
              failureMessage = `Amount mismatch: paid KSh ${paidAmountNum}, expected KSh ${expectedAmount}.`;
            } else {
              resolvedStatus = 'completed';
              mpesaRef = String(receiptRaw).trim().slice(0, 64);
            }
          } else {
            resolvedStatus = 'failed';
            failureMessage = 'Callback reported ResultCode 0 without MpesaReceiptNumber.';
          }
        } else if (resultCode === 1 || descLower.includes('insufficient') || descLower.includes('balance is insufficient')) {
          resolvedStatus = 'insufficient_funds';
          failureMessage = resultDesc || 'The balance is insufficient for the transaction.';
        } else if (
          resultCode === 1032 ||
          resultCode === 1037 ||
          descLower.includes('cancel') ||
          descLower.includes('timeout') ||
          descLower.includes('timed out')
        ) {
          resolvedStatus = 'cancelled';
          failureMessage = resultDesc
            ? `Payment has been cancelled (${resultDesc}).`
            : 'Payment has been cancelled by subscriber.';
        } else {
          resolvedStatus = 'failed';
          failureMessage = resultDesc || `Payment failed (Safaricom code ${resultCode}).`;
        }

        const canonicalMpesaOrderId =
          !expiredPast2Hours && resolvedStatus === 'completed' && mpesaRef ? sanitizeMpesaOrderId(mpesaRef) : '';

        if (checkoutId) {
          await dbSetDoc(
            'payment_callbacks',
            checkoutId,
            {
              checkoutRequestId: checkoutId,
              merchantRequestId: merchantId || existingCbData?.merchantRequestId || null,
              orderId: canonicalMpesaOrderId || resolvedOrderId || existingCbData?.orderId || null,
              ...(resolvedOrderId && canonicalMpesaOrderId && resolvedOrderId !== canonicalMpesaOrderId
                ? { originalOrderId: resolvedOrderId }
                : existingCbData?.originalOrderId
                ? { originalOrderId: existingCbData.originalOrderId }
                : {}),
              status: resolvedStatus,
              callbackConfirmed: !expiredPast2Hours,
              resultCode: Number.isFinite(resultCode) ? resultCode : null,
              resultDesc: resultDesc ? resultDesc.slice(0, 256) : null,
              mpesaRef,
              failureMessage: failureMessage ? failureMessage.slice(0, 256) : null,
              ...(expiredPast2Hours ? { expiredAfter2Hours: true } : {}),
              paidAmount: paidAmountNum,
              callbackPhone: callbackPhoneRaw !== undefined && callbackPhoneRaw !== null ? String(callbackPhoneRaw).slice(0, 32) : null,
              transactionDate: txDateRaw !== undefined && txDateRaw !== null ? String(txDateRaw).slice(0, 64) : null,
              updatedAt: { __serverTimestamp: true },
            },
            true,
            null,
            { system: true }
          ).catch(() => {});
        }

        if (!expiredPast2Hours && resolvedStatus === 'completed' && canonicalMpesaOrderId) {
          await promoteOrderToMpesaReceipt(
            resolvedOrderId,
            checkoutId,
            canonicalMpesaOrderId,
            {
              resultCode: Number.isFinite(resultCode) ? resultCode : null,
              resultDesc: resultDesc || null,
              paidAmount: paidAmountNum,
              callbackPhone: callbackPhoneRaw !== undefined && callbackPhoneRaw !== null ? String(callbackPhoneRaw) : null,
              transactionDate: txDateRaw !== undefined && txDateRaw !== null ? String(txDateRaw) : null,
              rawCallback: callbackData,
            },
            null
          );
        } else {
          upsertPaymentRecord({
            orderId: resolvedOrderId || null,
            userId: existingOrderSnap?.data?.userId || null,
            paymentMethod: existingOrderSnap?.data?.paymentMethodType || existingCbData?.paymentMethodType || 'till',
            amount: Number(paidAmountNum ?? expectedAmount ?? 0),
            mpesaCode: mpesaRef,
            checkoutRequestId: checkoutId || null,
            merchantRequestId: merchantId || null,
            payerPhone: callbackPhoneRaw ? String(callbackPhoneRaw) : existingOrderSnap?.data?.payerPhone || null,
            status:
              resolvedStatus === 'cancelled'
                ? 'CANCELLED'
                : resolvedStatus === 'insufficient_funds'
                ? 'INSUFFICIENT_FUNDS'
                : 'FAILED',
            failureMessage: failureMessage || undefined,
            expiredAfter2Hours: expiredPast2Hours || undefined,
            callbackResponse: callbackData,
            transactionDate: txDateRaw ? String(txDateRaw) : new Date().toISOString(),
          });

          if (resolvedOrderId) {
            const existingSession = PAYMENT_SESSIONS.get(resolvedOrderId) || {
              orderId: resolvedOrderId,
              checkoutRequestId: checkoutId,
              status: 'pending',
              createdAt: new Date().toISOString(),
            };
            existingSession.status = resolvedStatus;
            existingSession.callbackConfirmed = !expiredPast2Hours;
            existingSession.resultCode = Number.isFinite(resultCode) ? resultCode : null;
            existingSession.resultDesc = resultDesc;
            if (expiredPast2Hours) existingSession.expiredAfter2Hours = true;
            if (mpesaRef) existingSession.mpesaRef = mpesaRef;
            if (failureMessage) existingSession.failureMessage = failureMessage;
            existingSession.updatedAt = new Date().toISOString();
            PAYMENT_SESSIONS.set(resolvedOrderId, existingSession);

            await safeUpdateOrderInDb(resolvedOrderId, {
              status: resolvedStatus,
              paymentStatus: resolvedStatus === 'cancelled' ? 'CANCELLED' : 'FAILED',
              fulfilmentStatus: 'FAILED',
              callbackConfirmed: !expiredPast2Hours,
              ...(expiredPast2Hours ? { expiredAfter2Hours: true } : {}),
              ...(Number.isFinite(resultCode) ? { resultCode } : {}),
              ...(resultDesc ? { resultDesc: resultDesc.slice(0, 256) } : {}),
              ...(mpesaRef ? { mpesaRef } : {}),
              ...(failureMessage ? { failureMessage: failureMessage.slice(0, 256) } : {}),
              updatedAt: { __serverTimestamp: true },
            }).catch(() => {});

            recordOrderStatusHistory({
              orderId: resolvedOrderId,
              previousStatus: existingOrderSnap?.data?.status || 'pending',
              newStatus: resolvedStatus,
              paymentStatus: resolvedStatus === 'cancelled' ? 'CANCELLED' : 'FAILED',
              fulfilmentStatus: 'FAILED',
              note: failureMessage || resultDesc || null,
            });
          }
        }
      }

      return send(200, {
        ResultCode: 0,
        ResultDesc: 'Callback received and processed successfully by Vidziko',
      });
    }

    // GET /api/v1/payments/:id (Single payment record lookup for owner/admin)
    if (pathname.startsWith('/api/v1/payments/') && req.method === 'GET') {
      runPendingPaymentExpirySweep();
      const id = decodeURIComponent(pathname.replace('/api/v1/payments/', '').trim());
      if (!id || id.includes('/')) {
        return send(400, { success: false, message: 'Invalid payment ID.' });
      }
      const caller = await requireCaller(firebaseToken);
      const payDoc = await dbGetDoc('payments', id, firebaseToken);
      if (!payDoc.exists || !payDoc.data) {
        return send(404, { success: false, message: 'Payment record not found.' });
      }
      if (!caller.isAdmin && payDoc.data.userId !== caller.uid) {
        return send(403, { success: false, message: 'Not authorized to view this payment.' });
      }
      return send(200, { success: true, payment: { id: payDoc.id, ...payDoc.data } });
    }

    return send(404, {
      success: false,
      error: 'Endpoint Not Found',
      requestedUrl: pathname,
    });
  } catch (unhandledErr: any) {
    const status = mapDbErrorStatus(unhandledErr);
    if (status >= 500) {
      console.error('[Backend API Unhandled Error]:', unhandledErr);
    }
    return send(status >= 400 && status < 500 ? status : 500, {
      success: false,
      error:
        status === 400
          ? 'BadRequest'
          : status === 401
          ? 'Unauthorized'
          : status === 403
          ? 'Forbidden'
          : status === 404
          ? 'NotFound'
          : 'InternalServerError',
      message: unhandledErr?.message || 'Unexpected backend error processing request.',
    });
  }
}
