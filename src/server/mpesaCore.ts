import crypto from 'crypto';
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
  runWithRequestAuth,
  fsTestConnection,
  getFirestoreRestConfig,
  type CallerContext,
} from './firestoreGateway.js';
import {
  buildLookupDocId,
  isSuperAdminTokenUser,
  upsertAccountLookup,
  deleteAccountLookup,
  deleteAllAccountLookupsForUid,
  verifyWithFirebaseIdentityToolkit,
  normalizePhoneNumber,
  issueSignedActionToken,
  verifySignedActionToken,
  updateFirebasePasswordViaIdToken,
} from './authVerifier.js';
import {
  doesOfferBelongToStore,
  isMainStoreOffer,
} from '../lib/storeOfferScope.js';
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
  setRuntimeSmtpPasswordOverride,
  hydrateSmtpConfigFromFirestore,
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

export const DEFAULT_INSTALIPA_REQUIREMENTS = {
  provider: 'instalipa' as const,
  displayName: 'Instalipa / Instapay Instant Airtime Gateway',
  environment: 'production' as const,
  apiUrl: DEFAULT_INSTALIPA_API_URL,
  httpMethod: 'POST' as const,
  timeoutMs: 12000,
  currency: 'KES' as const,
  minAmountKes: 5,
  maxAmountKes: 50000,
  paybillAccountReference: 'Airtime',
  supportedNetworks: ['Safaricom', 'Airtel', 'Telkom', 'Equitel', 'Faiba (JTL)'],
  requiredHeaders: [
    'Content-Type: application/json',
    'Accept: application/json',
    'X-API-Key',
    'Api-Key',
    'Authorization: Bearer <secretKey>',
    'X-Secret-Key',
    'X-Instalipa-Signature (HMAC-SHA256)',
  ],
  requiredSecretFields: [
    { key: 'apiKey', label: 'Instalipa API Key / Consumer Key', required: true },
    { key: 'secretKey', label: 'Instalipa Secret Key / Bearer Token', required: true },
    { key: 'accountId', label: 'Instalipa Account / Merchant ID', required: false },
  ],
};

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
const PENDING_AIRTIME_ORDER_IDS = new Set<string>();
const C2B_TX_LOCKS = new Map<string, Promise<any>>();
const PROCESSED_C2B_TX_IDS = new Set<string>();
const DARAJA_OAUTH_CACHE = new Map<string, { accessToken: string; environment: 'sandbox' | 'production'; expiresAt: number }>();
const PAYBILL_POLL_MIN_INTERVAL_MS = Math.max(
  5_000,
  Number(process.env.mpesa_paybill_poll_interval_ms || process.env.MPESA_PAYBILL_POLL_INTERVAL_MS || 10_000) || 10_000
);
let paybillPollInFlight: Promise<any> | null = null;
const STK_BG_QUERY_LAST_AT = new Map<string, number>();
const B2C_TX_STATUS_LAST_AT = new Map<string, number>();

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

interface PaybillMonitorEvent {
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

const PAYBILL_LIVE_MONITOR_STATE = {
  active: true,
  pollIntervalMs: PAYBILL_POLL_MIN_INTERVAL_MS,
  lastPollAt: null as string | null,
  lastSuccessAt: null as string | null,
  lastB2cCheckAt: null as string | null,
  lastError: null as string | null,
  pollCount: 0,
  pullApiSupported: null as boolean | null,
  pullApiMessage: 'Live listener active every 10s (Paybill Pull + C2B + B2C + Manual Payments).',
  b2cLiveStatus: 'Listening live every 10s (C2B + B2C + Pending Manual Payments).',
  pendingPaymentsChecked: 0,
  c2bRegisteredShortcodes: [] as string[],
  pullRegisteredShortcodes: [] as string[],
  totalScannedTx: 0,
  totalAirtimeAwarded: 0,
  recentEvents: [] as PaybillMonitorEvent[],
};

function recordPaybillMonitorEvent(ev: PaybillMonitorEvent) {
  PAYBILL_LIVE_MONITOR_STATE.recentEvents = [
    ev,
    ...PAYBILL_LIVE_MONITOR_STATE.recentEvents.filter((item) => item.txId !== ev.txId),
  ].slice(0, 50);
}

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

export async function runPendingPaymentExpirySweep(): Promise<number> {
  const count = await expireStalePendingPayments().catch(() => 0);
  cleanupExpiredInMemoryPaymentSessions();
  return count;
}

async function checkPaymentWindowExpiredAfter2Hours(params: {
  orderId?: string | null;
  checkoutRequestId?: string | null;
  paymentId?: string | null;
}): Promise<{ expired: boolean; alreadyCompleted: boolean; createdAtMs: number | null }> {
  const nowMs = Date.now();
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
      const pSnap = await dbGetDoc('payments', cleanPaymentId, null, { system: true }).catch(() => null);
      if (pSnap?.exists && pSnap.data) {
        const pData = pSnap.data;
        if (String(pData.status || '').toUpperCase() === 'SUCCESSFUL') alreadyCompleted = true;
        if (pData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(pData.createdAt);
      }
    }
    if (cleanCheckoutId) {
      const pByCk = await dbQueryCollection(
        'payments',
        { filters: [{ field: 'checkoutRequestId', op: '==', value: cleanCheckoutId }], limitCount: 1 },
        null,
        { system: true }
      ).catch(() => []);
      if (pByCk.length > 0) {
        const pData = pByCk[0].data || {};
        if (String(pData.status || '').toUpperCase() === 'SUCCESSFUL') alreadyCompleted = true;
        if (pData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(pData.createdAt);
      }
      const cbSnap = await dbGetDoc('payment_callbacks', cleanCheckoutId, null, { system: true }).catch(() => null);
      if (cbSnap?.exists && cbSnap.data) {
        const cbData = cbSnap.data;
        if (cbData.callbackConfirmed && String(cbData.status || '').toLowerCase() === 'completed') {
          alreadyCompleted = true;
        }
        if (cbData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(cbData.createdAt);
      }
    }
    if (cleanOrderId) {
      const pByOrd = await dbQueryCollection(
        'payments',
        { filters: [{ field: 'orderId', op: '==', value: cleanOrderId }], limitCount: 5 },
        null,
        { system: true }
      ).catch(() => []);
      for (const row of pByOrd) {
        const pData = row.data || {};
        if (String(pData.status || '').toUpperCase() === 'SUCCESSFUL') alreadyCompleted = true;
        if (pData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(pData.createdAt);
      }
      const ordSnap = await dbGetDoc('orders', cleanOrderId, null, { system: true }).catch(() => null);
      if (ordSnap?.exists && ordSnap.data) {
        const oData = ordSnap.data;
        if (oData.callbackConfirmed && String(oData.status || '').toLowerCase() === 'completed') {
          alreadyCompleted = true;
        }
        if (oData.expiredAfter2Hours) alreadyExpiredFlag = true;
        trackCreated(oData.createdAt);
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

const LOGIN_FAILURE_WINDOWS = new Map<string, { count: number; resetAt: number }>();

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
    await upsertAccountLookup({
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
  await upsertAccountLookup({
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

let cachedStoreMpesaCipherSecret: string | null = null;
const STORE_MPESA_CONFIG_CACHE = new Map<string, { data: Record<string, any> | null; updatedAt?: string | null; updatedBy?: string | null }>();

function getStoreMpesaCipherKey(): Buffer {
  const envSecret = envStrAny(['session_secret', 'smtp_encryption_secret']);
  if (envSecret && envSecret.length >= 16) {
    return crypto.createHash('sha256').update(`vidziko-store-mpesa-key:${envSecret}`).digest();
  }
  if (!cachedStoreMpesaCipherSecret) {
    cachedStoreMpesaCipherSecret = crypto.randomBytes(48).toString('hex');
  }
  return crypto.createHash('sha256').update(`vidziko-store-mpesa-key:${cachedStoreMpesaCipherSecret}`).digest();
}

async function hydrateStoreMpesaConfig(storeId?: string | null, firebaseToken?: string | null): Promise<void> {
  const cleanStoreId = String(storeId || '').trim();
  if (!cleanStoreId || cleanStoreId === 'main') return;
  try {
    const docId = `${STORE_MPESA_CONFIG_DOC_PREFIX}${cleanStoreId}`;
    const snap = await dbGetDoc('api_keys', docId, firebaseToken || null, { system: true }).catch(() => null);
    if (snap?.exists && snap.data) {
      STORE_MPESA_CONFIG_CACHE.set(cleanStoreId, {
        data: snap.data,
        updatedAt: snap.data.updatedAt || null,
        updatedBy: snap.data.updatedBy || null,
      });
    } else {
      STORE_MPESA_CONFIG_CACHE.set(cleanStoreId, { data: null });
    }
  } catch {
    // Keep existing cache entry on transient read error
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
    const cached = STORE_MPESA_CONFIG_CACHE.get(cleanStoreId);
    const parsed = cached?.data;
    if (!parsed) return empty;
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
      updatedAt: parsed.updatedAt || cached?.updatedAt || null,
      updatedBy: parsed.updatedBy || cached?.updatedBy || null,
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
      key: 'firebase_database_id',
      aliases: ['firebase_database_id', 'firestore_database_id', 'vite_firestore_database_id'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Cloud Firestore Database ID (defaults to firebase-applet-config.json firestoreDatabaseId).',
    },
    {
      key: 'firebase_project_id',
      aliases: ['firebase_project_id', 'vite_firebase_project_id'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Firebase project ID for Authentication and Cloud Firestore.',
    },
    {
      key: 'firebase_api_key',
      aliases: ['firebase_api_key', 'vite_firebase_api_key'],
      group: 'shared',
      required: false,
      isSecret: true,
      description: 'Firebase Web API Key (defaults to firebase-applet-config.json apiKey).',
    },
    {
      key: 'session_secret',
      aliases: ['session_secret', 'smtp_encryption_secret'],
      group: 'shared',
      required: false,
      isSecret: true,
      description: 'HMAC signing & AES-256-GCM encryption secret for OTP action tokens and stored credentials.',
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
      description: 'Upstream Node/Firebase backend URL for Cloudflare Pages proxy.',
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

  const fsCfg = getFirestoreRestConfig();
  return defs.map(({ aliases, ...def }) => {
    const raw = envStrAny(aliases);
    const effectiveRaw =
      def.key === 'firebase_database_id'
        ? raw || fsCfg.databaseId || ''
        : def.key === 'firebase_project_id'
        ? raw || fsCfg.projectId || ''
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
    instalipaDefaults: DEFAULT_INSTALIPA_REQUIREMENTS,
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
  return null;
}

async function resolveWorkingAuthToken(req: IncomingMessage): Promise<string | null> {
  return extractFirebaseBearerToken(req);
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

function assertSafeInstalipaApiUrl(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return DEFAULT_INSTALIPA_API_URL;
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error('Instalipa API URL must be a valid URL.');
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (parsed.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && isLocal && parsed.protocol === 'http:')) {
    throw new Error('Instalipa API URL must use HTTPS.');
  }
  if (
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.endsWith('.internal') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error('Instalipa API URL cannot target private or internal network addresses.');
  }
  return parsed.toString();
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
  const rawApiUrl =
    envStrAny(['instalipa_airtime_url', 'instalipa_api_url']) ||
    DEFAULT_INSTALIPA_API_URL;
  let apiUrl = DEFAULT_INSTALIPA_API_URL;
  try {
    apiUrl = assertSafeInstalipaApiUrl(rawApiUrl);
  } catch {
    apiUrl = DEFAULT_INSTALIPA_API_URL;
  }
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

function setInstalipaMemoryCache(cfg: InstalipaRuntimeConfig): void {
  INSTALIPA_RUNTIME_CONFIG = cfg;
}

async function resolveInstalipaConfig(firebaseToken?: string | null): Promise<InstalipaRuntimeConfig> {
  try {
    const snap = await dbGetDoc('api_keys', INSTALIPA_CONFIG_DOC_ID, firebaseToken || null, { system: true }).catch(() => null);
    if (snap?.exists && snap.data) {
      const d = snap.data;
      const plainApiKey = decryptStoreCredentialSecret(String(d.apiKey || ''));
      const plainSecretKey = decryptStoreCredentialSecret(String(d.secretKey || ''));
      const envFallback = getEnvInstalipaConfig();
      const loaded: InstalipaRuntimeConfig = {
        keyId: INSTALIPA_CONFIG_DOC_ID,
        name: String(d.name || DEFAULT_INSTALIPA_REQUIREMENTS.displayName),
        enabled: d.enabled !== false,
        environment: d.environment === 'sandbox' ? 'sandbox' : DEFAULT_INSTALIPA_REQUIREMENTS.environment,
        apiUrl: String(d.apiUrl || envFallback.apiUrl || DEFAULT_INSTALIPA_REQUIREMENTS.apiUrl),
        apiKey: plainApiKey || envFallback.apiKey,
        secretKey: plainSecretKey || envFallback.secretKey,
        accountId: String(d.accountId || envFallback.accountId || ''),
        updatedBy: d.updatedBy || null,
        updatedAt: d.updatedAt || null,
      };
      if (loaded.apiKey || loaded.secretKey) {
        INSTALIPA_RUNTIME_CONFIG = loaded;
        return loaded;
      }
    }
  } catch {
    // Fall through to in-memory cache or env
  }

  if (INSTALIPA_RUNTIME_CONFIG && (INSTALIPA_RUNTIME_CONFIG.apiKey || INSTALIPA_RUNTIME_CONFIG.secretKey)) {
    return INSTALIPA_RUNTIME_CONFIG;
  }

  const envCfg = getEnvInstalipaConfig();
  if (envCfg.apiKey || envCfg.secretKey) {
    INSTALIPA_RUNTIME_CONFIG = envCfg;
  }
  return envCfg;
}

function buildMaskedInstalipaSummary(cfg: InstalipaRuntimeConfig) {
  return {
    configured: Boolean(cfg.apiKey && (cfg.secretKey || cfg.apiUrl)),
    enabled: Boolean(cfg.enabled),
    environment: cfg.environment || DEFAULT_INSTALIPA_REQUIREMENTS.environment,
    apiUrl: cfg.apiUrl || DEFAULT_INSTALIPA_REQUIREMENTS.apiUrl,
    accountId: cfg.accountId || '',
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyPreview: cfg.apiKey ? maskSecret(cfg.apiKey) : '',
    hasSecretKey: Boolean(cfg.secretKey),
    secretKeyPreview: cfg.secretKey ? maskSecret(cfg.secretKey) : '',
    updatedBy: cfg.updatedBy || null,
    updatedAt: cfg.updatedAt || null,
    defaults: DEFAULT_INSTALIPA_REQUIREMENTS,
  };
}

export function detectKenyanNetworkFromPhone(phone?: string | null): 'Safaricom' | 'Airtel' | 'Telkom' | 'Equitel' | 'JTL' {
  const msisdn = formatMpesaPhone(String(phone || ''));
  if (/^254(?:7(?:3\d|5[0-6]|8\d)|10\d)\d{6}$/.test(msisdn)) return 'Airtel';
  if (/^25477\d{7}$/.test(msisdn)) return 'Telkom';
  if (/^25476[3-6]\d{6}$/.test(msisdn)) return 'Equitel';
  if (/^254747\d{6}$/.test(msisdn)) return 'JTL';
  return 'Safaricom';
}

function normalizeAirtimeNetwork(raw?: string | null, recipientPhone?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean.includes('airtel') || clean === 'air') return 'Airtel';
  if (clean.includes('telkom') || clean === 'tel') return 'Telkom';
  if (clean.includes('equitel')) return 'Equitel';
  if (clean.includes('jtl') || clean.includes('faiba')) return 'JTL';
  if (clean.includes('safaricom') || clean === 'saf') return 'Safaricom';
  if (recipientPhone) {
    return detectKenyanNetworkFromPhone(recipientPhone);
  }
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

async function findOrderIdByCheckoutRequestId(checkoutRequestId: string): Promise<string | null> {
  const clean = String(checkoutRequestId || '').trim();
  if (!clean) return null;
  try {
    const orderMatches = await dbQueryCollection(
      'orders',
      { filters: [{ field: 'checkoutRequestId', op: '==', value: clean }], limitCount: 1 },
      null,
      { system: true }
    );
    if (orderMatches.length > 0) return orderMatches[0].id;

    const paymentMatches = await dbQueryCollection(
      'payments',
      { filters: [{ field: 'checkoutRequestId', op: '==', value: clean }], limitCount: 5 },
      null,
      { system: true }
    );
    const withOrder = paymentMatches.find((p) => p.data?.orderId);
    if (withOrder?.data?.orderId) return String(withOrder.data.orderId);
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
  // Preserve "Airtime" keyword cleanly
  if (digits.toLowerCase() === 'airtime') return 'Airtime';
  // Normalize A<phone> / a<phone> strictly to local 10-digit A0XXXXXXXXX (11 chars <= Daraja 12-char limit)
  if (/^a(?:0|254)?[17]\d{8}$/i.test(digits)) {
    const rawSuffix = digits.slice(1);
    const localSuffix = rawSuffix.startsWith('254')
      ? `0${rawSuffix.slice(3)}`
      : rawSuffix.startsWith('0')
      ? rawSuffix
      : `0${rawSuffix}`;
    return `A${localSuffix}`.slice(0, 12);
  }
  if (digits.startsWith('254') && digits.length === 12) return `0${digits.slice(3)}`;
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
  const cacheKey = `${env}:${crypto.createHash('sha256').update(`${cleanKey}:${cleanSecret}`).digest('hex').slice(0, 16)}`;
  const cached = DARAJA_OAUTH_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 30_000) {
    return cached.accessToken;
  }

  const authString = Buffer.from(`${cleanKey}:${cleanSecret}`).toString('base64');
  const res = await fetchWithTimeout(
    `https://${domain}/oauth/v1/generate?grant_type=client_credentials`,
    {
      headers: {
        Authorization: `Basic ${authString}`,
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
    },
    8000
  );
  if (!res.ok) {
    DARAJA_OAUTH_CACHE.delete(cacheKey);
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
    DARAJA_OAUTH_CACHE.delete(cacheKey);
    throw new Error(data.errorMessage || 'Invalid Daraja OAuth token response from Safaricom');
  }
  const expiresSec = Math.max(120, Number(data.expires_in || 3599) || 3599);
  DARAJA_OAUTH_CACHE.set(cacheKey, {
    accessToken: data.access_token,
    environment: env,
    expiresAt: Date.now() + (expiresSec - 90) * 1000,
  });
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

interface LivePaybillTarget {
  source: 'system' | 'store';
  storeId: string | null;
  shortCode: string;
  environment: 'sandbox' | 'production';
  explicitEnv: boolean;
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  callbackUrl: string;
  hasValidCallbackUrl: boolean;
}

function resolveAllLivePaybillTargets(hostHeader?: string): LivePaybillTarget[] {
  const targets: LivePaybillTarget[] = [];
  const seenKeys = new Set<string>();

  const sysPaybill = resolveMpesaCredentials('paybill', hostHeader);
  if (sysPaybill.hasLiveCredentials && sysPaybill.paybillNumber) {
    const dedupe = `${sysPaybill.paybillNumber}:${sysPaybill.consumerKey.slice(-6)}`;
    seenKeys.add(dedupe);
    targets.push({
      source: 'system',
      storeId: null,
      shortCode: sysPaybill.paybillNumber,
      environment: sysPaybill.environment,
      explicitEnv: sysPaybill.explicitEnv,
      consumerKey: sysPaybill.consumerKey,
      consumerSecret: sysPaybill.consumerSecret,
      passkey: sysPaybill.passkey,
      callbackUrl: sysPaybill.callbackUrl,
      hasValidCallbackUrl: sysPaybill.hasValidCallbackUrl,
    });
  }

  for (const storeId of STORE_MPESA_CONFIG_CACHE.keys()) {
    const cfg = getRawStoreMpesaConfig(storeId);
    if (!cfg.effectiveEnabled) continue;
    if (cfg.credentialMode !== 'paybill' && cfg.credentialMode !== 'both') continue;
    if (!cfg.paybillConfigured || !cfg.paybill.shortCode) continue;
    const dedupe = `${cfg.paybill.shortCode}:${cfg.paybill.consumerKey.slice(-6)}`;
    if (seenKeys.has(dedupe)) continue;
    seenKeys.add(dedupe);
    const cbUrl = resolveCallbackUrl(hostHeader);
    targets.push({
      source: 'store',
      storeId,
      shortCode: cfg.paybill.shortCode,
      environment: isSandboxShortcode(cfg.paybill.shortCode) ? 'sandbox' : cfg.environment,
      explicitEnv: true,
      consumerKey: cfg.paybill.consumerKey,
      consumerSecret: cfg.paybill.consumerSecret,
      passkey: cfg.paybill.passkey,
      callbackUrl: cbUrl,
      hasValidCallbackUrl: isPublicHttpsCallbackUrl(cbUrl),
    });
  }

  return targets;
}

function formatNairobiDarajaDateTime(ms: number): string {
  const nairobi = new Date(ms + 3 * 60 * 60 * 1000);
  const yyyy = nairobi.getUTCFullYear();
  const mm = String(nairobi.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(nairobi.getUTCDate()).padStart(2, '0');
  const hh = String(nairobi.getUTCHours()).padStart(2, '0');
  const mi = String(nairobi.getUTCMinutes()).padStart(2, '0');
  const ss = String(nairobi.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function parseAirtimeAccountMatch(accountRaw?: string | null): {
  isAirtimeAccount: boolean;
  matchMode: 'none' | 'sender' | 'account_phone';
  explicitRecipientPhone: string | null;
  cleanAccount: string;
} {
  const cleanAccount = String(accountRaw || '').trim().slice(0, 64);
  if (!cleanAccount) {
    return { isAirtimeAccount: false, matchMode: 'none', explicitRecipientPhone: null, cleanAccount: '' };
  }
  const lower = cleanAccount.toLowerCase();

  // Rule 1: "airtime" or "Airtime" -> award airtime to the paying MSISDN
  if (lower === 'airtime') {
    return { isAirtimeAccount: true, matchMode: 'sender', explicitRecipientPhone: null, cleanAccount };
  }

  // Rule 2: "a0114429864" or "A0114429864" (constant A/a prefix + Kenyan phone number)
  // Awards airtime strictly to the extracted phone number, NOT the payer.
  const normalizeExtractedPhone = (rawPhoneToken: string): string | null => {
    let candidate = String(rawPhoneToken || '').replace(/[\s\-./#*:]/g, '');
    if (/^[17]\d{8}$/.test(candidate)) {
      candidate = `0${candidate}`;
    }
    const formatted = formatMpesaPhone(candidate);
    return /^254(?:7|1)\d{8}$/.test(formatted) ? formatted : null;
  };

  const prefixedAMatch = cleanAccount.match(/^a[\s:\-./#*]*((?:0|\+?254)?[17][\d\s-]{8,13})$/i);
  if (prefixedAMatch && prefixedAMatch[1]) {
    const recipient = normalizeExtractedPhone(prefixedAMatch[1]);
    if (recipient) {
      return {
        isAirtimeAccount: true,
        matchMode: 'account_phone',
        explicitRecipientPhone: recipient,
        cleanAccount,
      };
    }
  }

  // Also support "airtime <phone>" (e.g. "airtime 0114429864")
  const explicitMatch = cleanAccount.match(/^airtime[\s:\-./#*]*((?:0|\+?254)?[17][\d\s-]{8,13})$/i);
  if (explicitMatch && explicitMatch[1]) {
    const recipient = normalizeExtractedPhone(explicitMatch[1]);
    if (recipient) {
      return {
        isAirtimeAccount: true,
        matchMode: 'account_phone',
        explicitRecipientPhone: recipient,
        cleanAccount,
      };
    }
  }

  return { isAirtimeAccount: false, matchMode: 'none', explicitRecipientPhone: null, cleanAccount };
}

async function resolveMsisdnFromPendingPayments(rawMsisdn: string, cleanAccount: string, paidAmount: number): Promise<string | null> {
  const clean = String(rawMsisdn || '').trim();
  const formatted = formatMpesaPhone(clean);
  if (/^254(?:7|1)\d{8}$/.test(formatted)) {
    return formatted;
  }

  const pendingPayments = await dbQueryCollection(
    'payments',
    { filters: [{ field: 'status', op: 'in', value: ['PENDING', 'PROCESSING', 'pending', 'processing'] }], limitCount: 100 },
    null,
    { system: true }
  ).catch(() => []);

  const isSha256Hex = /^[a-f0-9]{64}$/i.test(clean);
  const cleanLowerHash = clean.toLowerCase();
  const cleanAccountNorm = cleanAccount.replace(/\s+/g, '').toLowerCase();

  for (const row of pendingPayments) {
    const d = row.data || {};
    const candidatePhone = formatMpesaPhone(String(d.payerPhone || d.recipientPhone || ''));
    if (!/^254(?:7|1)\d{8}$/.test(candidatePhone)) continue;
    if (isSha256Hex) {
      const hash254 = crypto.createHash('sha256').update(candidatePhone).digest('hex').toLowerCase();
      if (hash254 === cleanLowerHash) {
        return candidatePhone;
      }
    }
    const rowAcc = String(d.accountReference || '').trim().replace(/\s+/g, '').toLowerCase();
    const rowAmt = Number(d.amount || 0);
    if (cleanAccountNorm && rowAcc && rowAcc === cleanAccountNorm && paidAmount > 0 && Math.abs(rowAmt - paidAmount) < 0.01) {
      return candidatePhone;
    }
  }

  return null;
}

async function processIncomingPaybillC2BPayment(
  rawTx: Record<string, any>,
  opts: {
    source: 'c2b_webhook' | 'pull_api_background' | 'manual_poll' | 'b2c_webhook' | 'b2c_reconcile';
    storeId?: string | null;
    expectedShortCode?: string | null;
  }
): Promise<{
  handled: boolean;
  isAirtime: boolean;
  duplicate: boolean;
  txId: string;
  orderId?: string | null;
  airtimeStatus?: string;
  airtimeDispatchRef?: string | null;
  recipientPhone?: string | null;
  matchMode?: 'none' | 'sender' | 'account_phone';
  message: string;
}> {
  const rawTransId = String(
    rawTx?.TransID ||
      rawTx?.transId ||
      rawTx?.transactionId ||
      rawTx?.TransactionID ||
      rawTx?.MpesaReceiptNumber ||
      rawTx?.ReceiptNo ||
      rawTx?.receiptNumber ||
      ''
  ).trim();
  const canonicalId = sanitizeMpesaOrderId(rawTransId);
  if (!canonicalId) {
    return { handled: false, isAirtime: false, duplicate: false, txId: '', message: 'Missing valid M-Pesa TransID.' };
  }

  const existingLock = C2B_TX_LOCKS.get(canonicalId);
  if (existingLock) {
    return existingLock;
  }

  const job = (async () => {
    const paidAmount = Number(
      rawTx?.TransAmount ?? rawTx?.amount ?? rawTx?.trxAmount ?? rawTx?.TransactionAmount ?? rawTx?.Amount ?? 0
    );
    const shortCode = normalizeStoreShortcode(
      rawTx?.BusinessShortCode || rawTx?.ShortCode || rawTx?.shortCode || opts.expectedShortCode || ''
    );
    const billRefRaw = String(
      rawTx?.BillRefNumber ||
        rawTx?.billreference ||
        rawTx?.billReference ||
        rawTx?.BillRef ||
        rawTx?.AccountReference ||
        rawTx?.accountReference ||
        rawTx?.accountNumber ||
        ''
    ).trim();
    const rawMsisdn = String(
      rawTx?.MSISDN ||
        rawTx?.msisdn ||
        rawTx?.PhoneNumber ||
        rawTx?.phoneNumber ||
        rawTx?.payerPhone ||
        rawTx?.ReceiverPartyPublicName ||
        ''
    ).trim();
    const txTime = String(
      rawTx?.TransTime || rawTx?.trxDate || rawTx?.TransactionDate || rawTx?.TransactionCompletedDateTime || new Date().toISOString()
    ).slice(0, 64);

    if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
      return {
        handled: false,
        isAirtime: false,
        duplicate: false,
        txId: canonicalId,
        message: `Ignored transaction ${canonicalId} with non-positive amount.`,
      };
    }

    const { isAirtimeAccount, matchMode, explicitRecipientPhone, cleanAccount } = parseAirtimeAccountMatch(billRefRaw);

    if (PROCESSED_C2B_TX_IDS.has(canonicalId)) {
      return {
        handled: true,
        isAirtime: isAirtimeAccount,
        duplicate: true,
        txId: canonicalId,
        orderId: canonicalId,
        recipientPhone: explicitRecipientPhone || null,
        matchMode,
        message: `Transaction ${canonicalId} already processed.`,
      };
    }

    const existingOrderSnap = await dbGetDoc('orders', canonicalId, null, { system: true }).catch(() => null);
    if (existingOrderSnap?.exists && existingOrderSnap.data?.status === 'completed') {
      PROCESSED_C2B_TX_IDS.add(canonicalId);
      const existingOrd = existingOrderSnap.data;
      const existingParsedAcc = parseAirtimeAccountMatch(cleanAccount || existingOrd.accountReference);
      const existingIsAirtime =
        isAirtimeAccount ||
        existingParsedAcc.isAirtimeAccount ||
        String(existingOrd.category || '').toLowerCase() === 'airtime';
      const resolvedExistingRecipient =
        explicitRecipientPhone ||
        existingParsedAcc.explicitRecipientPhone ||
        String(existingOrd.recipientPhone || '');
      if (existingIsAirtime && existingOrd.airtimeStatus !== 'dispatched') {
        const dispatchOutcome = await dispatchInstalipaAirtimeForOrder({
          orderId: canonicalId,
          checkoutRequestId: existingOrd.checkoutRequestId || null,
          recipientPhone: resolvedExistingRecipient,
          payerPhone: String(existingOrd.payerPhone || ''),
          amount: Number(existingOrd.amount || paidAmount),
          paidAmount,
          network: String(existingOrd.network || ''),
          mpesaRef: canonicalId,
          accountReference: cleanAccount || existingOrd.accountReference || 'Airtime',
          sourceChannel: opts.source,
          forceRetry: true,
        }).catch(() => null);
        return {
          handled: true,
          isAirtime: true,
          duplicate: true,
          txId: canonicalId,
          orderId: canonicalId,
          airtimeStatus: dispatchOutcome?.airtimeStatus || existingOrd.airtimeStatus,
          airtimeDispatchRef: dispatchOutcome?.airtimeDispatchRef || existingOrd.airtimeDispatchRef || null,
          recipientPhone: resolvedExistingRecipient || null,
          matchMode,
          message: dispatchOutcome?.airtimeDispatchMessage || `Airtime order ${canonicalId} retried.`,
        };
      }
      return {
        handled: true,
        isAirtime: existingIsAirtime,
        duplicate: true,
        txId: canonicalId,
        orderId: canonicalId,
        airtimeStatus: existingOrd.airtimeStatus,
        airtimeDispatchRef: existingOrd.airtimeDispatchRef || null,
        recipientPhone: resolvedExistingRecipient || null,
        matchMode,
        message: `Transaction ${canonicalId} already completed.`,
      };
    }

    // 1. Direct SIM Toolkit / Paybill / B2C Airtime flow:
    //    - Account "A<phone>" or "a<phone>" (e.g. A0114429864) -> awards airtime ONLY to <phone> (NOT payer)
    //    - Account "Airtime" or "airtime" -> awards airtime to paying MSISDN
    if (isAirtimeAccount) {
      const resolvedSenderMsisdn = await resolveMsisdnFromPendingPayments(rawMsisdn, cleanAccount, paidAmount);
      const recipientMsisdn =
        matchMode === 'account_phone' && explicitRecipientPhone
          ? explicitRecipientPhone
          : resolvedSenderMsisdn || '';
      const rawFormattedMsisdn = formatMpesaPhone(rawMsisdn);
      const safePayerFallback =
        resolvedSenderMsisdn ||
        (/^254(?:7|1)\d{8}$/.test(rawFormattedMsisdn) ? rawFormattedMsisdn : '') ||
        (rawMsisdn && rawMsisdn.length <= 25 ? rawMsisdn : '') ||
        recipientMsisdn;
      const payerMsisdn = safePayerFallback.slice(0, 25);

      if (!/^254(?:7|1)\d{8}$/.test(recipientMsisdn)) {
        recordPaybillMonitorEvent({
          txId: canonicalId,
          shortCode,
          accountReference: cleanAccount || 'Airtime',
          msisdn: rawMsisdn || 'unknown',
          maskedPhone: maskPhoneNumber(rawMsisdn || 'unknown'),
          amount: paidAmount,
          network: 'Unknown',
          source: opts.source,
          status: 'unmatched_phone',
          detectedAt: new Date().toISOString(),
          message: `Detected Paybill Airtime payment ${canonicalId} (KSh ${paidAmount}, Acc: ${cleanAccount || 'Airtime'}), but Safaricom masked/hashed MSISDN could not be matched to a phone number yet.`,
        });
        return {
          handled: false,
          isAirtime: true,
          duplicate: false,
          txId: canonicalId,
          matchMode,
          message: `Detected Airtime payment ${canonicalId}, awaiting unmasked phone number.`,
        };
      }

      const detectedNetwork = detectKenyanNetworkFromPhone(recipientMsisdn);
      const exactAmount = Math.round(paidAmount * 100) / 100;
      const cleanAccountNorm = cleanAccount.replace(/\s+/g, '').toLowerCase();

      // Also link any matching pending airtime payment/order if customer started checkout in modal first
      let matchedOrderId: string | null = null;
      let matchedUserId: string | null = null;
      let matchedUserEmail: string | null = null;
      let matchedStoreId: string | null = opts.storeId || null;
      let matchedStoreName: string | null = null;
      let matchedBundleId: string | null = null;
      let matchedBundleName: string | null = null;

      const pendingPayments = await dbQueryCollection(
        'payments',
        { filters: [{ field: 'status', op: 'in', value: ['PENDING', 'PROCESSING', 'pending', 'processing'] }], limitCount: 100 },
        null,
        { system: true }
      ).catch(() => []);

      for (const pRow of pendingPayments) {
        const pd = pRow.data || {};
        const pdAccNorm = String(pd.accountReference || '').trim().replace(/\s+/g, '').toLowerCase();
        const pdPayerPhone = formatMpesaPhone(String(pd.payerPhone || ''));
        const pdCode = pd.mpesaCode ? sanitizeMpesaOrderId(String(pd.mpesaCode)) : '';
        const pdAmt = Number(pd.amount || 0);
        if (Math.abs(pdAmt - exactAmount) >= 0.01 || !pd.orderId) continue;

        const matchesSubmittedCode = Boolean(pdCode && pdCode === canonicalId);
        const matchesSenderAirtime =
          matchMode === 'sender' && pdAccNorm === 'airtime' && pdPayerPhone === payerMsisdn;
        const matchesAccountPhone =
          matchMode === 'account_phone' &&
          Boolean(explicitRecipientPhone) &&
          (pdAccNorm === cleanAccountNorm || formatMpesaPhone(pdAccNorm.replace(/^a/i, '')) === explicitRecipientPhone);

        if (matchesSubmittedCode || matchesSenderAirtime || matchesAccountPhone) {
          const ordSnap = await dbGetDoc('orders', String(pd.orderId), null, { system: true }).catch(() => null);
          if (ordSnap?.exists && ordSnap.data && ordSnap.data.status === 'pending') {
            matchedOrderId = String(pd.orderId);
            matchedUserId = ordSnap.data.userId || null;
            matchedUserEmail = ordSnap.data.userEmail || null;
            matchedStoreId = ordSnap.data.storeId || matchedStoreId;
            matchedStoreName = ordSnap.data.storeName || null;
            matchedBundleId = ordSnap.data.bundleId || null;
            matchedBundleName = ordSnap.data.bundleName || null;
            break;
          }
        }
      }

      if (matchedOrderId) {
        // Ensure recipientPhone on pending order honours A<phone> before promoting
        if (matchMode === 'account_phone' && explicitRecipientPhone) {
          await safeUpdateOrderInDb(matchedOrderId, {
            recipientPhone: explicitRecipientPhone.slice(0, 25),
            purchaseType: explicitRecipientPhone !== payerMsisdn ? 'other' : 'self',
            accountReference: cleanAccount.slice(0, 32),
            category: 'airtime',
          }).catch(() => {});
        }
        const promotedId = await promoteOrderToMpesaReceipt(
          matchedOrderId,
          null,
          canonicalId,
          {
            paidAmount: exactAmount,
            callbackPhone: payerMsisdn,
            transactionDate: txTime,
            resultDesc:
              matchMode === 'account_phone'
                ? `Paybill SIM Toolkit Airtime for ${maskPhoneNumber(recipientMsisdn)} (Acc: ${cleanAccount})`
                : `Paybill SIM Toolkit Airtime (${opts.source})`,
            rawCallback: rawTx,
          },
          null
        );
        PROCESSED_C2B_TX_IDS.add(canonicalId);
        const finalOrderSnap = await dbGetDoc('orders', promotedId, null, { system: true }).catch(() => null);
        const finalOrderData = finalOrderSnap?.data || {};
        PAYBILL_LIVE_MONITOR_STATE.totalAirtimeAwarded += 1;
        recordPaybillMonitorEvent({
          txId: canonicalId,
          shortCode,
          accountReference: cleanAccount || 'Airtime',
          msisdn: recipientMsisdn,
          maskedPhone: maskPhoneNumber(recipientMsisdn),
          amount: exactAmount,
          network: detectedNetwork,
          source: opts.source,
          status: 'awarded',
          airtimeStatus: finalOrderData.airtimeStatus || 'pending',
          airtimeDispatchRef: finalOrderData.airtimeDispatchRef || null,
          detectedAt: new Date().toISOString(),
          message:
            finalOrderData.airtimeDispatchMessage ||
            (matchMode === 'account_phone'
              ? `Account ${cleanAccount}: Awarded KSh ${exactAmount} ${detectedNetwork} airtime to ${maskPhoneNumber(recipientMsisdn)} (not payer).`
              : `Account ${cleanAccount || 'Airtime'}: Awarded KSh ${exactAmount} ${detectedNetwork} airtime to paying number ${maskPhoneNumber(recipientMsisdn)}.`),
        });
        return {
          handled: true,
          isAirtime: true,
          duplicate: false,
          txId: canonicalId,
          orderId: promotedId,
          airtimeStatus: finalOrderData.airtimeStatus,
          airtimeDispatchRef: finalOrderData.airtimeDispatchRef || null,
          recipientPhone: recipientMsisdn,
          matchMode,
          message: finalOrderData.airtimeDispatchMessage || `Matched & awarded airtime for ${canonicalId}.`,
        };
      }

      // Create authoritative completed airtime order directly for manual SIM Toolkit Paybill payment
      const directOrderPayload: Record<string, any> = {
        customerType: matchedUserId ? 'registered' : 'guest',
        userId: matchedUserId,
        userEmail: matchedUserEmail,
        purchaseType: matchMode === 'account_phone' && recipientMsisdn !== payerMsisdn ? 'other' : 'self',
        recipientPhone: recipientMsisdn.slice(0, 25),
        payerPhone: payerMsisdn.slice(0, 25),
        bundleId: matchedBundleId,
        bundleName: (
          matchedBundleName ||
          (matchMode === 'account_phone'
            ? `Paybill Airtime (${cleanAccount} · KSh ${exactAmount})`
            : `SIM Toolkit Airtime (KSh ${exactAmount})`)
        ).slice(0, 100),
        network: detectedNetwork.slice(0, 50),
        category: 'airtime',
        quantity: 1,
        unitPrice: exactAmount,
        amount: exactAmount,
        discountAmount: 0,
        paymentMethodType: 'paybill',
        shortcodeUsed: shortCode || DEFAULT_PAYBILL_NUMBER,
        accountReference: (cleanAccount || 'Airtime').slice(0, 32),
        checkoutRequestId: null,
        storeId: matchedStoreId,
        storeName: matchedStoreName,
        status: 'completed',
        paymentStatus: 'PAID',
        fulfilmentStatus: 'PROCESSING',
        mpesaRef: canonicalId,
        callbackConfirmed: true,
        failureMessage: null,
        metricsCounted: false,
        airtimeStatus: 'pending',
        airtimeProvider: 'instalipa',
        createdAt: { __serverTimestamp: true },
        updatedAt: { __serverTimestamp: true },
      };

      await dbSetDoc('orders', canonicalId, directOrderPayload, true, null, { system: true });

      await upsertPaymentRecord({
        id: canonicalId,
        orderId: canonicalId,
        userId: matchedUserId,
        paymentMethod: 'mpesa_paybill_c2b',
        amount: exactAmount,
        mpesaCode: canonicalId,
        receiptNumber: canonicalId,
        payerPhone: payerMsisdn,
        paybillOrTill: shortCode || DEFAULT_PAYBILL_NUMBER,
        accountReference: cleanAccount || 'Airtime',
        status: 'SUCCESSFUL',
        callbackResponse: rawTx,
        transactionDate: txTime,
        verifiedAt: new Date().toISOString(),
      });

      await recordOrderStatusHistory({
        orderId: canonicalId,
        previousStatus: null,
        newStatus: 'completed',
        paymentStatus: 'PAID',
        fulfilmentStatus: 'PROCESSING',
        note: `Paybill payment (${shortCode || DEFAULT_PAYBILL_NUMBER} • Account: ${cleanAccount || 'Airtime'}) verified -> awarding ${maskPhoneNumber(recipientMsisdn)} (${opts.source})`,
      });

      await applyConfirmedOrderMetricsOnce(directOrderPayload, canonicalId).catch(() => {});

      const dispatchOutcome = await dispatchInstalipaAirtimeForOrder({
        orderId: canonicalId,
        checkoutRequestId: null,
        recipientPhone: recipientMsisdn,
        payerPhone: payerMsisdn,
        amount: exactAmount,
        paidAmount: exactAmount,
        network: detectedNetwork,
        mpesaRef: canonicalId,
        accountReference: cleanAccount || 'Airtime',
        sourceChannel: opts.source,
        forceRetry: false,
      });

      PROCESSED_C2B_TX_IDS.add(canonicalId);
      PAYBILL_LIVE_MONITOR_STATE.totalAirtimeAwarded += 1;
      recordPaybillMonitorEvent({
        txId: canonicalId,
        shortCode: shortCode || DEFAULT_PAYBILL_NUMBER,
        accountReference: cleanAccount || 'Airtime',
        msisdn: recipientMsisdn,
        maskedPhone: maskPhoneNumber(recipientMsisdn),
        amount: exactAmount,
        network: detectedNetwork,
        source: opts.source,
        status: dispatchOutcome.airtimeStatus === 'dispatched' ? 'awarded' : dispatchOutcome.airtimeStatus,
        airtimeStatus: dispatchOutcome.airtimeStatus,
        airtimeDispatchRef: dispatchOutcome.airtimeDispatchRef || null,
        detectedAt: new Date().toISOString(),
        message: dispatchOutcome.airtimeDispatchMessage,
      });

      return {
        handled: true,
        isAirtime: true,
        duplicate: false,
        txId: canonicalId,
        orderId: canonicalId,
        airtimeStatus: dispatchOutcome.airtimeStatus,
        airtimeDispatchRef: dispatchOutcome.airtimeDispatchRef || null,
        recipientPhone: recipientMsisdn,
        matchMode,
        message: dispatchOutcome.airtimeDispatchMessage,
      };
    }

    // 2. Also match pending manual Paybill orders (non-airtime) if BillRefNumber matches order accountReference
    if (cleanAccount) {
      const pendingPayments = await dbQueryCollection(
        'payments',
        { filters: [{ field: 'status', op: 'in', value: ['PENDING', 'PROCESSING', 'pending', 'processing'] }], limitCount: 100 },
        null,
        { system: true }
      ).catch(() => []);

      const accNorm = cleanAccount.replace(/\s+/g, '').toLowerCase();
      const accPhoneNorm = formatMpesaPhone(cleanAccount);

      for (const pRow of pendingPayments) {
        const pd = pRow.data || {};
        const pdAccRaw = String(pd.accountReference || '').trim();
        if (!pdAccRaw) continue;
        const pdAccNorm = pdAccRaw.replace(/\s+/g, '').toLowerCase();
        const pdAccPhoneNorm = formatMpesaPhone(pdAccRaw);
        const pdAmt = Number(pd.amount || 0);
        const matchesAccount =
          pdAccNorm === accNorm ||
          (/^254\d{9}$/.test(accPhoneNorm) && accPhoneNorm === pdAccPhoneNorm);
        if (matchesAccount && pd.orderId && paidAmount + 0.01 >= pdAmt) {
          const promotedId = await promoteOrderToMpesaReceipt(
            String(pd.orderId),
            pd.checkoutRequestId || null,
            canonicalId,
            {
              paidAmount,
              callbackPhone: rawMsisdn || pd.payerPhone || null,
              transactionDate: txTime,
              resultDesc: `Paybill C2B settlement (${opts.source})`,
              rawCallback: rawTx,
            },
            null
          );
          PROCESSED_C2B_TX_IDS.add(canonicalId);
          return {
            handled: true,
            isAirtime: false,
            duplicate: false,
            txId: canonicalId,
            orderId: promotedId,
            message: `Reconciled pending Paybill order ${promotedId} from C2B payment ${canonicalId}.`,
          };
        }
      }
    }

    PROCESSED_C2B_TX_IDS.add(canonicalId);
    return {
      handled: false,
      isAirtime: false,
      duplicate: false,
      txId: canonicalId,
      message: `Paybill transaction ${canonicalId} (Account: ${cleanAccount || 'none'}) skipped (not an Airtime account payment or matching pending order).`,
    };
  })().finally(() => {
    C2B_TX_LOCKS.delete(canonicalId);
  });

  C2B_TX_LOCKS.set(canonicalId, job);
  return job;
}

function resolveB2CEnvCredentials(hostHeader?: string) {
  const b2cShortCode = normalizeStoreShortcode(
    envStrAny(['mpesa_b2c_short_code', 'b2c_short_code', 'short_code']) || DEFAULT_PAYBILL_NUMBER
  );
  const initiatorName = envStrAny(['mpesa_initiator_name', 'initiator_name', 'b2c_initiator_name']);
  const securityCredential = envStrAny(['mpesa_security_credential', 'security_credential', 'b2c_security_credential']);
  const paybillCreds = resolveMpesaCredentials('paybill', hostHeader);
  const consumerKey = envStrAny(['b2c_consumer_key']) || paybillCreds.consumerKey;
  const consumerSecret = envStrAny(['b2c_consumer_secret_key']) || paybillCreds.consumerSecret;
  const callbackOrigin = resolveHostingPlatformOrigin();
  const baseCallbackUrl =
    (paybillCreds.callbackUrl && paybillCreds.callbackUrl.replace(/\/api\/v1\/payments\/callback.*$/i, '')) ||
    (callbackOrigin && isPublicHttpsCallbackUrl(callbackOrigin) ? callbackOrigin : '');

  return {
    shortCode: b2cShortCode,
    initiatorName,
    securityCredential,
    consumerKey,
    consumerSecret,
    environment: paybillCreds.environment,
    explicitEnv: paybillCreds.explicitEnv,
    hasOAuthCreds: isValidDarajaCredential(consumerKey, consumerSecret),
    hasTransactionStatusCreds:
      isValidDarajaCredential(consumerKey, consumerSecret) &&
      Boolean(initiatorName && securityCredential && b2cShortCode && baseCallbackUrl),
    b2cResultUrl: baseCallbackUrl ? `${baseCallbackUrl}/api/v1/payments/b2c/result` : '',
    b2cTimeoutUrl: baseCallbackUrl ? `${baseCallbackUrl}/api/v1/payments/b2c/timeout` : '',
  };
}

async function processIncomingB2CResultWebhook(rawPayload: Record<string, any>): Promise<{
  handled: boolean;
  resultCode: number;
  txId: string;
  orderId?: string | null;
  airtimeStatus?: string;
  message: string;
}> {
  const result = rawPayload?.Result && typeof rawPayload.Result === 'object' ? rawPayload.Result : rawPayload;
  const resultCode = Number(result?.ResultCode ?? -1);
  const resultDesc = String(result?.ResultDesc || 'B2C callback received').trim();
  const conversationId = String(result?.ConversationID || '').trim();
  const originatorConversationId = String(result?.OriginatorConversationID || '').trim();
  const rawParams = Array.isArray(result?.ResultParameters?.ResultParameter)
    ? result.ResultParameters.ResultParameter
    : Array.isArray(result?.ResultParameter)
    ? result.ResultParameter
    : [];

  const paramMap = new Map<string, string>();
  for (const item of rawParams) {
    const k = String(item?.Key || '').trim();
    const v = item?.Value !== undefined && item?.Value !== null ? String(item.Value).trim() : '';
    if (k) paramMap.set(k, v);
  }

  const txId = sanitizeMpesaOrderId(
    result?.TransactionID ||
      paramMap.get('ReceiptNo') ||
      paramMap.get('TransactionID') ||
      paramMap.get('MpesaReceiptNumber') ||
      ''
  );
  const amount = Number(
    paramMap.get('Amount') ||
      paramMap.get('TransactionAmount') ||
      result?.Amount ||
      0
  );
  const billRef = String(
    paramMap.get('BillRefNumber') ||
      paramMap.get('AccountReference') ||
      result?.AccountReference ||
      result?.Occasion ||
      ''
  ).trim();
  const partyRaw = String(
    paramMap.get('OriginatorConversationID') ||
      paramMap.get('DebitPartyName') ||
      paramMap.get('CreditPartyName') ||
      paramMap.get('ReceiverPartyPublicName') ||
      ''
  ).trim();
  const phoneMatch = partyRaw.match(/((?:254|\+?254|0)[17]\d{8})/);
  const extractedPhone = phoneMatch ? phoneMatch[1] : '';
  const txTime = String(
    paramMap.get('FinalisedTime') ||
      paramMap.get('TransactionCompletedDateTime') ||
      paramMap.get('InitiatedTime') ||
      new Date().toISOString()
  );

  // Store callback record safely
  const cbDocId = sanitizeMpesaOrderId(conversationId || originatorConversationId || txId);
  if (cbDocId) {
    await dbSetDoc(
      'payment_callbacks',
      `b2c_${cbDocId}`,
      {
        checkoutRequestId: `b2c_${cbDocId}`,
        conversationId: conversationId || null,
        originatorConversationId: originatorConversationId || null,
        resultCode,
        resultDesc: resultDesc.slice(0, 256),
        mpesaRef: txId || null,
        paidAmount: Number.isFinite(amount) && amount > 0 ? amount : 0,
        accountReference: billRef || null,
        callbackConfirmed: resultCode === 0,
        status: resultCode === 0 ? 'completed' : 'failed',
        updatedAt: { __serverTimestamp: true },
      },
      true,
      null,
      { system: true }
    ).catch(() => {});
  }

  if (resultCode !== 0 || !txId || !Number.isFinite(amount) || amount <= 0) {
    return {
      handled: false,
      resultCode,
      txId,
      message: resultDesc || 'B2C callback acknowledged.',
    };
  }

  const parsedAcc = parseAirtimeAccountMatch(billRef);
  if (parsedAcc.isAirtimeAccount) {
    const outcome = await processIncomingPaybillC2BPayment(
      {
        TransID: txId,
        TransAmount: amount,
        BillRefNumber: billRef,
        MSISDN: extractedPhone,
        BusinessShortCode: paramMap.get('DebitPartyPublicName') || DEFAULT_PAYBILL_NUMBER,
        TransTime: txTime,
      },
      { source: 'b2c_webhook' }
    );
    return {
      handled: outcome.handled,
      resultCode: 0,
      txId,
      orderId: outcome.orderId,
      airtimeStatus: outcome.airtimeStatus,
      message: outcome.message,
    };
  }

  // Also check if an existing pending manual payment matches txId (mpesaCode) or occasion/originator orderId
  const pendingPayments = await dbQueryCollection(
    'payments',
    { filters: [{ field: 'status', op: 'in', value: ['PENDING', 'PROCESSING', 'pending', 'processing'] }], limitCount: 50 },
    null,
    { system: true }
  ).catch(() => []);

  for (const row of pendingPayments) {
    const d = row.data || {};
    const rowCode = sanitizeMpesaOrderId(d.mpesaCode || d.receiptNumber || '');
    const matchesRef =
      (rowCode && rowCode === txId) ||
      (originatorConversationId && String(d.orderId || '') === originatorConversationId);
    if (matchesRef && d.orderId) {
      const promotedId = await promoteOrderToMpesaReceipt(
        String(d.orderId),
        d.checkoutRequestId || null,
        txId,
        {
          paidAmount: amount,
          callbackPhone: extractedPhone || d.payerPhone || null,
          transactionDate: txTime,
          resultCode: 0,
          resultDesc: `Verified via Safaricom B2C/TransactionStatus (${resultDesc})`,
          rawCallback: rawPayload,
        },
        null
      );
      return {
        handled: true,
        resultCode: 0,
        txId,
        orderId: promotedId,
        message: `Reconciled order ${promotedId} from B2C/TransactionStatus ${txId}.`,
      };
    }
  }

  return {
    handled: true,
    resultCode: 0,
    txId,
    message: `B2C transaction ${txId} recorded (${resultDesc}).`,
  };
}

async function reconcilePendingPaymentsAndB2C(targets: LivePaybillTarget[]): Promise<{
  checked: number;
  reconciled: number;
}> {
  let checked = 0;
  let reconciled = 0;

  try {
    const pendingPayments = await dbQueryCollection(
      'payments',
      { filters: [{ field: 'status', op: 'in', value: ['PENDING', 'PROCESSING', 'pending', 'processing'] }], limitCount: 30 },
      null,
      { system: true }
    ).catch(() => []);

    const b2cCfg = resolveB2CEnvCredentials();
    const nowMs = Date.now();

    for (const row of pendingPayments) {
      checked += 1;
      const d = row.data || {};
      const orderId = String(d.orderId || '').trim();
      const checkoutRequestId = String(d.checkoutRequestId || '').trim();
      const manualMpesaCode = sanitizeMpesaOrderId(d.mpesaCode || d.receiptNumber || '');

      if (!orderId) continue;

      // 1. Check if callback already confirmed this checkoutRequestId
      if (checkoutRequestId) {
        try {
          const synced = await syncOrderFromCallbackRecord(orderId, checkoutRequestId, null);
          if (synced?.status === 'completed') {
            reconciled += 1;
            continue;
          }
        } catch {
          // Non-fatal
        }

        // Rate-limit active Daraja STK Push query to once every 20s per checkoutRequestId
        const lastStkCheck = STK_BG_QUERY_LAST_AT.get(checkoutRequestId) || 0;
        if (nowMs - lastStkCheck >= 20_000) {
          STK_BG_QUERY_LAST_AT.set(checkoutRequestId, nowMs);
          try {
            const ordSnap = await dbGetDoc('orders', orderId, null, { system: true }).catch(() => null);
            const ord = ordSnap?.data || {};
            const mode: PaymentMode =
              d.paymentMethod === 'mpesa_paybill_stk' || ord.paymentMethodType === 'paybill' ? 'paybill' : 'till';
            const creds = resolveMpesaCredentials(mode);
            if (creds.hasLiveCredentials) {
              const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
              const domain = getDarajaDomain(resolvedEnv);
              const { timestamp, password } = getDarajaTimestampAndPassword(creds.businessShortCode, creds.passkey);
              const qRes = await fetchWithTimeout(
                `https://${domain}/mpesa/stkpushquery/v1/query`,
                {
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
                },
                8000
              );
              const qData = (await qRes.json().catch(() => ({}))) as Record<string, any>;
              const rawCode = qData?.ResultCode;
              if (rawCode === '0' || rawCode === 0) {
                const syncedAfter = await syncOrderFromCallbackRecord(orderId, checkoutRequestId, null);
                if (syncedAfter?.status === 'completed') {
                  reconciled += 1;
                }
              }
            }
          } catch {
            // Never allow transient STK query failure to interrupt 10s live loop
          }
        }
      }

      // 2. For manual payments where customer entered an M-Pesa code or Paybill account reference:
      //    Check if TransactionStatus / B2C callback exists or issue Safaricom TransactionStatus query if B2C initiator credentials exist
      if (manualMpesaCode) {
        try {
          const b2cCb = await dbGetDoc('payment_callbacks', `b2c_${manualMpesaCode}`, null, { system: true }).catch(() => null);
          if (b2cCb?.exists && b2cCb.data?.callbackConfirmed && b2cCb.data?.status === 'completed') {
            await promoteOrderToMpesaReceipt(
              orderId,
              checkoutRequestId || null,
              manualMpesaCode,
              {
                paidAmount: Number(b2cCb.data.paidAmount || d.amount || 0),
                callbackPhone: d.payerPhone || null,
                resultCode: 0,
                resultDesc: 'Verified from B2C/TransactionStatus callback',
                rawCallback: b2cCb.data,
              },
              null
            );
            reconciled += 1;
            continue;
          }

          if (b2cCfg.hasTransactionStatusCreds && b2cCfg.b2cResultUrl && b2cCfg.b2cTimeoutUrl) {
            const lastB2cQ = B2C_TX_STATUS_LAST_AT.get(manualMpesaCode) || 0;
            if (nowMs - lastB2cQ >= 30_000) {
              B2C_TX_STATUS_LAST_AT.set(manualMpesaCode, nowMs);
              const primaryTarget = targets[0];
              const authSource = primaryTarget
                ? {
                    environment: primaryTarget.environment,
                    explicitEnv: primaryTarget.explicitEnv,
                    consumerKey: b2cCfg.consumerKey || primaryTarget.consumerKey,
                    consumerSecret: b2cCfg.consumerSecret || primaryTarget.consumerSecret,
                  }
                : {
                    environment: b2cCfg.environment,
                    explicitEnv: b2cCfg.explicitEnv,
                    consumerKey: b2cCfg.consumerKey,
                    consumerSecret: b2cCfg.consumerSecret,
                  };
              const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(authSource);
              const domain = getDarajaDomain(resolvedEnv);
              await fetchWithTimeout(
                `https://${domain}/mpesa/transactionstatus/v1/query`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    Initiator: b2cCfg.initiatorName,
                    SecurityCredential: b2cCfg.securityCredential,
                    CommandID: 'TransactionStatusQuery',
                    TransactionID: manualMpesaCode,
                    OriginatorConversationID: orderId,
                    PartyA: primaryTarget?.shortCode || b2cCfg.shortCode,
                    IdentifierType: '4',
                    ResultURL: b2cCfg.b2cResultUrl,
                    QueueTimeOutURL: b2cCfg.b2cTimeoutUrl,
                    Remarks: `Manual payment check for ${orderId}`,
                    Occasion: orderId,
                  }),
                },
                8000
              ).catch(() => {});
            }
          }
        } catch {
          // Never interrupt 10s live loop
        }
      }
    }

    PAYBILL_LIVE_MONITOR_STATE.pendingPaymentsChecked = checked;
    PAYBILL_LIVE_MONITOR_STATE.lastB2cCheckAt = new Date().toISOString();
    PAYBILL_LIVE_MONITOR_STATE.b2cLiveStatus = b2cCfg.hasTransactionStatusCreds
      ? `Live 10s C2B + B2C TransactionStatus active (${checked} pending checked, ${reconciled} confirmed)`
      : `Live 10s C2B Pull + B2C Webhooks + Manual Order Monitor active (${checked} pending checked)`;
  } catch {
    PAYBILL_LIVE_MONITOR_STATE.lastB2cCheckAt = new Date().toISOString();
  }

  return { checked, reconciled };
}

export function getLivePaybillMonitorSnapshot(hostHeader?: string) {
  const targets = resolveAllLivePaybillTargets(hostHeader);
  return {
    ...PAYBILL_LIVE_MONITOR_STATE,
    configuredTargetsCount: targets.length,
    targets: targets.map((t) => ({
      source: t.source,
      storeId: t.storeId,
      shortCode: t.shortCode,
      environment: t.environment,
      hasValidCallbackUrl: t.hasValidCallbackUrl,
    })),
    pendingAirtimeQueueSize: PENDING_AIRTIME_ORDER_IDS.size,
  };
}

export async function runLivePaybillMonitorCycle(force = false): Promise<{
  ran: boolean;
  reason?: string;
  scannedTransactions: number;
  awardedCount: number;
  errors: string[];
  snapshot: ReturnType<typeof getLivePaybillMonitorSnapshot>;
}> {
  if (paybillPollInFlight) {
    return paybillPollInFlight;
  }

  const lastMs = PAYBILL_LIVE_MONITOR_STATE.lastPollAt
    ? Date.parse(PAYBILL_LIVE_MONITOR_STATE.lastPollAt)
    : 0;
  if (!force && lastMs > 0 && Date.now() - lastMs < PAYBILL_POLL_MIN_INTERVAL_MS - 1500) {
    return {
      ran: false,
      reason: 'throttled',
      scannedTransactions: 0,
      awardedCount: 0,
      errors: [],
      snapshot: getLivePaybillMonitorSnapshot(),
    };
  }

  const job = (async () => {
    const nowIso = new Date().toISOString();
    PAYBILL_LIVE_MONITOR_STATE.lastPollAt = nowIso;
    PAYBILL_LIVE_MONITOR_STATE.pollCount += 1;

    let scannedTransactions = 0;
    let awardedCount = 0;
    const errors: string[] = [];

    try {
      const targets = resolveAllLivePaybillTargets();

      if (targets.length === 0) {
        PAYBILL_LIVE_MONITOR_STATE.pullApiMessage =
          'Live 10s listener active (B2C/C2B webhooks & pending order checks ready). Configure consumer_key, consumer_secret_key, pass_key, short_code for direct Daraja Pull API.';
      } else {
        const endMs = Date.now();
        const startMs = endMs - 2 * 60 * 60 * 1000;
        const startDateStr = formatNairobiDarajaDateTime(startMs);
        const endDateStr = formatNairobiDarajaDateTime(endMs);

        for (const target of targets) {
          try {
            const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(target);
            const domain = getDarajaDomain(resolvedEnv);

            const pullRes = await fetchWithTimeout(
              `https://${domain}/pulltransactions/v1/query`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  ShortCode: target.shortCode,
                  StartDate: startDateStr,
                  EndDate: endDateStr,
                  OffSetValue: '0',
                }),
              },
              8000
            );

            const pullData = (await pullRes.json().catch(() => ({}))) as Record<string, any>;
            const errMsg = String(pullData?.errorMessage || pullData?.ResponseDescription || '').trim();
            const errLower = errMsg.toLowerCase();

            if (!pullRes.ok || pullData?.errorCode) {
              if (
                errLower.includes('not registered') &&
                !PAYBILL_LIVE_MONITOR_STATE.pullRegisteredShortcodes.includes(target.shortCode) &&
                target.hasValidCallbackUrl
              ) {
                PAYBILL_LIVE_MONITOR_STATE.pullRegisteredShortcodes.push(target.shortCode);
                const c2bConfirmUrl = target.callbackUrl.replace(
                  /\/api\/v1\/payments\/callback.*$/i,
                  '/api/v1/payments/c2b/confirmation'
                );
                await fetchWithTimeout(
                  `https://${domain}/pulltransactions/v1/register`,
                  {
                    method: 'POST',
                    headers: {
                      Authorization: `Bearer ${accessToken}`,
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                      ShortCode: target.shortCode,
                      RequestType: 'Pull',
                      NominatedNumber: '254700000000',
                      CallBackURL: c2bConfirmUrl,
                    }),
                  },
                  8000
                ).catch(() => {});
              }
              if (errMsg && !errLower.includes('no transactions')) {
                PAYBILL_LIVE_MONITOR_STATE.pullApiSupported = false;
                PAYBILL_LIVE_MONITOR_STATE.pullApiMessage = `Live 10s listener active · Pull API (${target.shortCode}): ${errMsg}`;
                errors.push(`${target.shortCode}: ${errMsg}`);
              } else {
                PAYBILL_LIVE_MONITOR_STATE.lastSuccessAt = new Date().toISOString();
                PAYBILL_LIVE_MONITOR_STATE.pullApiSupported = true;
                PAYBILL_LIVE_MONITOR_STATE.pullApiMessage = `Live reading Paybill ${target.shortCode} (${resolvedEnv}) every 10s — awaiting SIM Toolkit & C2B/B2C transactions.`;
              }
              continue;
            }

            PAYBILL_LIVE_MONITOR_STATE.pullApiSupported = true;
            PAYBILL_LIVE_MONITOR_STATE.lastSuccessAt = new Date().toISOString();
            PAYBILL_LIVE_MONITOR_STATE.lastError = null;

            const rawBuckets = Array.isArray(pullData?.Response)
              ? pullData.Response
              : Array.isArray(pullData?.transactions)
              ? pullData.transactions
              : Array.isArray(pullData?.Transactions)
              ? pullData.Transactions
              : [];
            const txItems: Array<Record<string, any>> = [];
            for (const item of rawBuckets) {
              if (Array.isArray(item)) {
                for (const nested of item) {
                  if (nested && typeof nested === 'object') txItems.push(nested);
                }
              } else if (item && typeof item === 'object') {
                txItems.push(item);
              }
            }

            PAYBILL_LIVE_MONITOR_STATE.pullApiMessage = `Live reading Paybill ${target.shortCode} (${resolvedEnv}) every 10s — ${txItems.length} recent transaction(s) scanned.`;

            for (const tx of txItems) {
              scannedTransactions += 1;
              PAYBILL_LIVE_MONITOR_STATE.totalScannedTx += 1;
              try {
                const outcome = await processIncomingPaybillC2BPayment(tx, {
                  source: force ? 'manual_poll' : 'pull_api_background',
                  storeId: target.storeId,
                  expectedShortCode: target.shortCode,
                });
                if (outcome.handled && outcome.isAirtime && !outcome.duplicate) {
                  awardedCount += 1;
                }
              } catch (txErr: any) {
                errors.push(`tx: ${txErr?.message || 'processing skipped'}`);
              }
            }
          } catch (err: any) {
            const msg = err?.name === 'AbortError'
              ? `Safaricom request timeout for ${target.shortCode} (retrying in 10s)`
              : err?.message || 'Unable to poll Paybill transactions.';
            errors.push(`${target.shortCode}: ${msg}`);
            PAYBILL_LIVE_MONITOR_STATE.lastError = msg;
          }
        }
      }

      // Always reconcile pending STK / manual Paybill / B2C transactions every 10s without failing
      const b2cOutcome = await reconcilePendingPaymentsAndB2C(targets).catch(() => ({
        checked: 0,
        reconciled: 0,
      }));
      awardedCount += b2cOutcome.reconciled;

      // Retry any paid airtime orders waiting for Instalipa credentials/retry
      if (PENDING_AIRTIME_ORDER_IDS.size > 0) {
        await retryPendingAirtimeOrders(null).catch(() => {});
      }
    } catch (cycleErr: any) {
      PAYBILL_LIVE_MONITOR_STATE.lastError = cycleErr?.message || 'Transient monitor cycle error (auto-recovering in 10s).';
    }

    return {
      ran: true,
      scannedTransactions,
      awardedCount,
      errors,
      snapshot: getLivePaybillMonitorSnapshot(),
    };
  })().finally(() => {
    paybillPollInFlight = null;
  });

  paybillPollInFlight = job;
  return job;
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
  network?: string | null;
  mpesaRef: string;
  accountReference?: string | null;
  sourceChannel?: string | null;
  firebaseToken?: string | null;
  forceRetry?: boolean;
}) {
  const existingOrder = await dbGetDoc('orders', params.orderId, null, { system: true }).catch(() => null);
  if (
    !params.forceRetry &&
    existingOrder?.exists &&
    existingOrder.data?.airtimeStatus === 'dispatched'
  ) {
    PENDING_AIRTIME_ORDER_IDS.delete(params.orderId);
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
  const localRecipientPhone = recipientMsisdn.startsWith('254') ? `0${recipientMsisdn.slice(3)}` : recipientMsisdn;
  const payerMsisdn = params.payerPhone ? formatMpesaPhone(params.payerPhone) : recipientMsisdn;
  const normalizedNetwork = normalizeAirtimeNetwork(params.network, recipientMsisdn);
  const cfg = await resolveInstalipaConfig(params.firebaseToken);

  const persistStatus = async (outcome: {
    airtimeStatus: 'pending' | 'dispatched' | 'failed' | 'awaiting_credentials';
    airtimeDispatchRef?: string | null;
    airtimeDispatchMessage: string;
    airtimeDispatchedAmount: number;
  }) => {
    const cleanMsg = String(outcome.airtimeDispatchMessage || '').slice(0, 256);
    const cleanRef = outcome.airtimeDispatchRef ? String(outcome.airtimeDispatchRef).slice(0, 128) : null;

    if (outcome.airtimeStatus === 'dispatched') {
      PENDING_AIRTIME_ORDER_IDS.delete(params.orderId);
    } else {
      PENDING_AIRTIME_ORDER_IDS.add(params.orderId);
    }

    await safeUpdateOrderInDb(params.orderId, {
      airtimeStatus: outcome.airtimeStatus,
      airtimeProvider: 'instalipa',
      airtimeDispatchRef: cleanRef,
      airtimeDispatchMessage: cleanMsg,
      airtimeDispatchedAmount: outcome.airtimeDispatchedAmount,
      fulfilmentStatus:
        outcome.airtimeStatus === 'dispatched'
          ? 'FULFILLED'
          : outcome.airtimeStatus === 'failed'
          ? 'FAILED'
          : 'PROCESSING',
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

    if (outcome.airtimeStatus === 'dispatched' && existingOrder?.data && (existingOrder.data.userId || existingOrder.data.userEmail)) {
      await dispatchUserNotificationAndEmail({
        uid: existingOrder.data.userId ? String(existingOrder.data.userId) : null,
        recipientEmail: existingOrder.data.userEmail ? String(existingOrder.data.userEmail) : null,
        title: `Airtime Dispatched (KSh ${exactAmount})`,
        message: `KSh ${exactAmount} ${normalizedNetwork} airtime has been sent to ${maskPhoneNumber(recipientMsisdn)} (M-Pesa: ${params.mpesaRef}).`,
        type: 'success',
        category: 'customer_order_paid',
        badge: 'AIRTIME SENT',
        cardTheme: 'emerald',
        details: [
          { label: 'M-Pesa Receipt', value: params.mpesaRef },
          { label: 'Instalipa Ref', value: cleanRef || params.mpesaRef },
          { label: 'Recipient', value: maskPhoneNumber(recipientMsisdn) },
          { label: 'Network', value: normalizedNetwork },
          { label: 'Airtime Amount', value: `KSh ${exactAmount}` },
        ],
      }).catch(() => {});
    }

    return {
      airtimeProvider: 'instalipa',
      airtimeStatus: outcome.airtimeStatus,
      airtimeDispatchRef: cleanRef,
      airtimeDispatchMessage: cleanMsg,
      airtimeDispatchedAmount: outcome.airtimeDispatchedAmount,
    };
  };

  if (!/^254(?:7|1)\d{8}$/.test(recipientMsisdn)) {
    return persistStatus({
      airtimeStatus: 'failed',
      airtimeDispatchRef: null,
      airtimeDispatchMessage: `Invalid Kenyan recipient phone number (${maskPhoneNumber(params.recipientPhone) || 'missing'}) for Instalipa airtime.`,
      airtimeDispatchedAmount: exactAmount,
    });
  }

  if (exactAmount < DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes || exactAmount > DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes) {
    return persistStatus({
      airtimeStatus: 'failed',
      airtimeDispatchRef: null,
      airtimeDispatchMessage: `Airtime amount KSh ${exactAmount} is outside Instalipa limits (KSh ${DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes}–${DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes}).`,
      airtimeDispatchedAmount: exactAmount,
    });
  }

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

  const platformOrigin = resolveHostingPlatformOrigin();
  const instalipaCallbackUrl =
    platformOrigin && isPublicHttpsCallbackUrl(platformOrigin)
      ? `${platformOrigin}/api/v1/instalipa/callback`
      : undefined;

  const instructionsText = `INSTAPAY AIRTIME DISBURSEMENT INSTRUCTION: Issue exactly KSh ${exactAmount} ${normalizedNetwork} airtime to recipient ${recipientMsisdn} matching confirmed M-Pesa transaction ${params.mpesaRef} (Paybill Account: ${params.accountReference || 'Airtime'}).`;

  const dispatchPayload = {
    provider: 'instalipa',
    action: 'send_airtime',
    environment: cfg.environment,
    account_id: cfg.accountId || undefined,
    merchant_id: cfg.accountId || undefined,
    phone_number: recipientMsisdn,
    phoneNumber: recipientMsisdn,
    recipient: recipientMsisdn,
    recipient_phone: recipientMsisdn,
    recipientNumber: recipientMsisdn,
    msisdn: recipientMsisdn,
    local_phone: localRecipientPhone,
    amount: exactAmount,
    currency: 'KES',
    network: normalizedNetwork,
    carrier: normalizedNetwork,
    reference: params.mpesaRef,
    transaction_ref: params.mpesaRef,
    external_reference: params.orderId,
    mpesa_receipt: params.mpesaRef,
    paid_amount: exactAmount,
    callback_url: instalipaCallbackUrl,
    metadata: {
      orderId: params.orderId,
      mpesaRef: params.mpesaRef,
      payerPhone: payerMsisdn,
      recipientPhone: recipientMsisdn,
      accountReference: params.accountReference || 'Airtime',
      sourceChannel: params.sourceChannel || 'mpesa_checkout',
    },
    instruction: instructionsText,
    disbursement_instructions: {
      type: 'INSTANT_AIRTIME',
      recipient_phone: recipientMsisdn,
      payer_phone: payerMsisdn,
      amount_kes: exactAmount,
      equal_to_paid_amount: true,
      network: normalizedNetwork,
      mpesa_transaction_code: params.mpesaRef,
      payment_account_number: params.accountReference || 'Airtime',
      source: params.sourceChannel || 'mpesa_checkout',
    },
  };

  const rawBody = JSON.stringify(dispatchPayload);
  const bearerToken = (cfg.secretKey || cfg.apiKey).trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-API-Key': cfg.apiKey.trim(),
    'Api-Key': cfg.apiKey.trim(),
    Authorization: `Bearer ${bearerToken}`,
  };
  if (cfg.secretKey) {
    const cleanSecret = cfg.secretKey.trim();
    headers['X-Secret-Key'] = cleanSecret;
    headers['X-Instalipa-Signature'] = crypto.createHmac('sha256', cleanSecret).update(rawBody).digest('hex');
  }
  if (cfg.accountId) {
    headers['X-Account-ID'] = cfg.accountId.trim();
  }

  let targetUrl: string;
  try {
    targetUrl = assertSafeInstalipaApiUrl(cfg.apiUrl || DEFAULT_INSTALIPA_API_URL);
  } catch (urlErr: any) {
    return persistStatus({
      airtimeStatus: 'failed',
      airtimeDispatchRef: null,
      airtimeDispatchMessage: urlErr?.message || 'Invalid Instalipa API URL.',
      airtimeDispatchedAmount: exactAmount,
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEFAULT_INSTALIPA_REQUIREMENTS.timeoutMs);

  try {
    const res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;

    const statusLower = String(data?.status || data?.state || '').trim().toLowerCase();
    const explicitFailure =
      data?.success === false ||
      Boolean(data?.error) ||
      ['failed', 'fail', 'error', 'declined', 'rejected', 'cancelled'].includes(statusLower);

    if (res.ok && !explicitFailure) {
      const dispatchRef =
        String(
          data?.transactionId ||
            data?.transaction_id ||
            data?.reference ||
            data?.requestId ||
            data?.request_id ||
            data?.data?.transactionId ||
            data?.data?.transaction_id ||
            data?.data?.reference ||
            params.mpesaRef
        ).trim() || params.mpesaRef;
      const msg =
        String(
          data?.message ||
            data?.responseDescription ||
            `Instalipa/Instapay dispatched KSh ${exactAmount} ${normalizedNetwork} airtime to ${maskPhoneNumber(recipientMsisdn)}.`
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
      data?.responseDescription ||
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
  network?: string | null;
  mpesaRef: string;
  accountReference?: string | null;
  sourceChannel?: string | null;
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

async function retryPendingAirtimeOrders(firebaseToken?: string | null): Promise<{
  attempted: number;
  dispatched: number;
  failed: number;
  skipped: boolean;
  reason?: string;
}> {
  const cfg = await resolveInstalipaConfig(firebaseToken);
  if (!cfg.enabled || !cfg.apiKey) {
    return {
      attempted: 0,
      dispatched: 0,
      failed: 0,
      skipped: true,
      reason: cfg.enabled === false ? 'Instalipa gateway is disabled.' : 'Instalipa API keys are not configured yet.',
    };
  }

  const candidateRows = new Map<string, Record<string, any>>();

  if (firebaseToken) {
    const completedOrders = await dbQueryCollection(
      'orders',
      { filters: [{ field: 'status', op: '==', value: 'completed' }], limitCount: 100 },
      firebaseToken,
      { system: true }
    ).catch(() => []);
    for (const row of completedOrders) {
      if (row?.id && row?.data) {
        candidateRows.set(row.id, row.data);
      }
    }
  }

  // Also check any waiting airtime order IDs tracked in memory (works even in background without user bearer token)
  for (const trackedId of Array.from(PENDING_AIRTIME_ORDER_IDS)) {
    if (candidateRows.has(trackedId)) continue;
    const snap = await dbGetDoc('orders', trackedId, null, { system: true }).catch(() => null);
    if (snap?.exists && snap.data) {
      candidateRows.set(trackedId, snap.data);
    } else {
      PENDING_AIRTIME_ORDER_IDS.delete(trackedId);
    }
  }

  const candidates = Array.from(candidateRows.entries())
    .map(([id, data]) => ({ id, data }))
    .filter((row) => {
      const d = row.data || {};
      if (String(d.status || '').toLowerCase() !== 'completed') return false;
      const parsedOrdAcc = parseAirtimeAccountMatch(String(d.accountReference || ''));
      const isAirtime =
        String(d.category || '').toLowerCase() === 'airtime' ||
        parsedOrdAcc.isAirtimeAccount;
      if (!isAirtime) return false;
      const airtimeSt = String(d.airtimeStatus || 'awaiting_credentials').toLowerCase();
      if (airtimeSt === 'dispatched') {
        PENDING_AIRTIME_ORDER_IDS.delete(row.id);
        return false;
      }
      return airtimeSt === 'awaiting_credentials' || airtimeSt === 'pending' || airtimeSt === 'failed';
    })
    .slice(0, 50);

  let dispatched = 0;
  let failed = 0;
  for (const row of candidates) {
    const d = row.data || {};
    const outcome = await dispatchInstalipaAirtimeForOrder({
      orderId: row.id,
      checkoutRequestId: d.checkoutRequestId || null,
      recipientPhone: String(d.recipientPhone || ''),
      payerPhone: String(d.payerPhone || ''),
      amount: Number(d.amount || 0),
      paidAmount: Number(d.amount || 0),
      network: String(d.network || ''),
      mpesaRef: String(d.mpesaRef || row.id),
      accountReference: d.accountReference ? String(d.accountReference) : null,
      firebaseToken,
      forceRetry: true,
    }).catch(() => ({ airtimeStatus: 'failed' }));
    if (outcome?.airtimeStatus === 'dispatched') {
      dispatched += 1;
    } else {
      failed += 1;
    }
  }

  return {
    attempted: candidates.length,
    dispatched,
    failed,
    skipped: false,
  };
}

export async function resolveStoreCommissionTier(
  storeId: string | null | undefined,
  storeData?: Record<string, any> | null
): Promise<{
  subscriptionPlan: string;
  subscriptionPlanName: string;
  subscriptionFee: number;
  isPaidSubscription: boolean;
  subscriptionTier: 'free' | 'paid';
  commissionSharePercent: 50 | 100;
}> {
  let effectiveStore = storeData || null;
  if (!effectiveStore && storeId) {
    const snap = await dbGetDoc('stores', String(storeId), null, { system: true }).catch(() => null);
    if (snap?.exists && snap.data) effectiveStore = snap.data;
  }

  const sub = effectiveStore?.subscription || {};
  let planId = String(sub.plan || sub.planId || '').trim();
  let planName = String(sub.planName || '').trim();

  let ledgerRow: Record<string, any> | null = null;
  if (storeId) {
    const subs = await dbQueryCollection(
      'store_subscriptions',
      { filters: [{ field: 'storeId', op: '==', value: String(storeId) }], limitCount: 10 },
      null,
      { system: true }
    ).catch(() => []);
    subs.sort((a, b) => parsePaymentTimestampMs(b.data?.createdAt) - parsePaymentTimestampMs(a.data?.createdAt));
    ledgerRow = subs.find((s) => s.data?.status === 'active')?.data || subs[0]?.data || null;
  }

  if (!planId && ledgerRow?.planId) planId = String(ledgerRow.planId);
  if (!planName && ledgerRow?.planName) planName = String(ledgerRow.planName);

  let rawFee: unknown =
    sub.monthlyFee ??
    sub.amount ??
    sub.price ??
    (ledgerRow && ledgerRow.amount !== undefined && ledgerRow.amount !== null ? ledgerRow.amount : undefined);

  if (rawFee === undefined || rawFee === null || Number.isNaN(Number(rawFee))) {
    if (planId) {
      const planSnap = await dbGetDoc('subscription_plans', planId, null, { system: true }).catch(() => null);
      if (planSnap?.exists && planSnap.data?.price !== undefined && planSnap.data?.price !== null) {
        rawFee = Number(planSnap.data.price);
        if (!planName && planSnap.data.name) planName = String(planSnap.data.name);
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

export async function creditStoreSaleCommissionOnce(orderData: Record<string, any>, orderId: string): Promise<{
  credited: boolean;
  amount: number;
  baseCommission: number;
  sharePercent: 50 | 100;
  tier: 'free' | 'paid';
} | null> {
  const status = String(orderData?.status || '').toLowerCase();
  const category = String(orderData?.category || '').toLowerCase();
  const storeId = orderData?.storeId ? String(orderData.storeId).trim() : '';

  if (status !== 'completed' || category === 'subscription' || !storeId || storeId === 'main') {
    return null;
  }

  return withDbTransaction(async () => {
    const orderSnap = await dbGetDoc('orders', orderId, null, { system: true }).catch(() => null);
    if (!orderSnap?.exists || !orderSnap.data) return null;
    const currentOrder = orderSnap.data;

    if (currentOrder.commissionCredited === true) {
      return null;
    }

    const txId = `WCR-ORD-${crypto.createHash('sha1').update(String(orderId)).digest('hex').slice(0, 12).toUpperCase()}`;
    const existingTx = await dbGetDoc('wallet_transactions', txId, null, { system: true }).catch(() => null);
    if (existingTx?.exists) {
      return null;
    }

    const effectiveStoreId = String(currentOrder.storeId || storeId);
    const storeSnap = await dbGetDoc('stores', effectiveStoreId, null, { system: true }).catch(() => null);
    if (!storeSnap?.exists || !storeSnap.data) return null;
    const storeData = storeSnap.data;

    const ownerUid = String(storeData.ownerUid || '').trim();
    if (!ownerUid) return null;

    const tier = await resolveStoreCommissionTier(effectiveStoreId, storeData);

    const offerId = String(currentOrder.bundleId || '').trim();
    const bundleName = String(currentOrder.bundleName || '').trim();
    let offerData: Record<string, any> | null = null;
    let resolvedOfferId = offerId || null;

    if (offerId) {
      const oSnap = await dbGetDoc('bundles', offerId, null, { system: true }).catch(() => null);
      if (oSnap?.exists && oSnap.data) offerData = oSnap.data;
    }
    if (!offerData && bundleName) {
      const storeOffers = await dbQueryCollection(
        'bundles',
        { filters: [{ field: 'storeId', op: '==', value: effectiveStoreId }], limitCount: 100 },
        null,
        { system: true }
      ).catch(() => []);
      const match = storeOffers.find((o) => String(o.data?.name || '').toLowerCase() === bundleName.toLowerCase());
      if (match) {
        offerData = match.data;
        resolvedOfferId = match.id;
      }
    }

    const offerCommission = Number(offerData?.commission ?? 0);
    const qty = Math.max(1, Math.round(Number(currentOrder.quantity || 1) || 1));
    const unitCommission = Math.max(0, Math.round((Number(offerCommission) || 0) * 100) / 100);
    const totalBaseCommission = Math.round(unitCommission * qty * 100) / 100;
    const earnedCommission = Math.round(totalBaseCommission * (tier.commissionSharePercent / 100) * 100) / 100;

    const nowIso = new Date().toISOString();
    const nowTs = isoToTimestampObj(nowIso);

    if (earnedCommission > 0) {
      const walletSnap = await dbGetDoc('store_wallets', ownerUid, null, { system: true }).catch(() => null);
      const prevWallet = walletSnap?.exists && walletSnap.data ? walletSnap.data : {};
      const userTxs = await dbQueryCollection(
        'wallet_transactions',
        { filters: [{ field: 'uid', op: '==', value: ownerUid }], limitCount: 200 },
        null,
        { system: true }
      ).catch(() => []);
      const pendingWithdrawal = userTxs
        .filter((t) => t.data?.type === 'withdrawal_request' && t.data?.status === 'pending')
        .reduce((s, r) => s + Number(r.data?.amount || 0), 0);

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
        offerId: resolvedOfferId,
        offerName: bundleName || null,
        mpesaReceipt: currentOrder.mpesaRef || orderId,
        baseCommission: totalBaseCommission,
        commissionSharePercent: tier.commissionSharePercent,
        subscriptionTier: tier.subscriptionTier,
        note,
        createdBy: 'system',
        createdAt: nowTs,
        updatedAt: nowTs,
      };
      await dbSetDoc('wallet_transactions', txId, txDoc, false, null, { system: true });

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
      await dbSetDoc('store_wallets', ownerUid, nextWallet, true, null, { system: true });
    }

    await dbUpdateDoc(
      'orders',
      orderId,
      {
        commissionBaseAmount: totalBaseCommission,
        commissionSharePercent: tier.commissionSharePercent,
        commissionAmount: earnedCommission,
        commissionTier: tier.subscriptionTier,
        commissionCredited: earnedCommission > 0,
        commissionCreditedAt: earnedCommission > 0 ? nowIso : null,
        updatedAt: nowTs,
      },
      null,
      { system: true }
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
  let commissionOutcome: Awaited<ReturnType<typeof creditStoreSaleCommissionOnce>> = null;
  if (orderData.commissionCredited !== true) {
    try {
      commissionOutcome = await creditStoreSaleCommissionOnce(orderData, orderId);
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
  const parsedAccRef = parseAirtimeAccountMatch(resolvedAccRef ? String(resolvedAccRef) : '');
  const isAirtimeOrder =
    resolvedCategory.toLowerCase() === 'airtime' ||
    parsedAccRef.isAirtimeAccount;

  const existingAirtimeStatus = existingTargetDoc?.airtimeStatus ?? baseDoc.airtimeStatus ?? cbData?.airtimeStatus ?? null;
  const existingAirtimeDispatchRef = existingTargetDoc?.airtimeDispatchRef ?? baseDoc.airtimeDispatchRef ?? cbData?.airtimeDispatchRef ?? null;
  const existingAirtimeDispatchMessage = existingTargetDoc?.airtimeDispatchMessage ?? baseDoc.airtimeDispatchMessage ?? cbData?.airtimeDispatchMessage ?? null;
  const existingAirtimeDispatchedAmount = existingTargetDoc?.airtimeDispatchedAmount ?? baseDoc.airtimeDispatchedAmount ?? cbData?.airtimeDispatchedAmount ?? null;

  const resolvedPayerPhone = String(
    baseDoc.payerPhone || memSourceSess?.payerPhone || cbData?.payerPhone || extras.callbackPhone || '0700000000'
  ).slice(0, 25);
  const resolvedRecipientPhone = String(
    (parsedAccRef.matchMode === 'account_phone' && parsedAccRef.explicitRecipientPhone)
      ? parsedAccRef.explicitRecipientPhone
      : baseDoc.recipientPhone || memSourceSess?.recipientPhone || cbData?.recipientPhone || extras.callbackPhone || '0700000000'
  ).slice(0, 25);

  const promotedPayload: Record<string, any> = {
    customerType: baseDoc.customerType === 'registered' || baseDoc.userId ? 'registered' : 'guest',
    userId: baseDoc.userId ?? null,
    userEmail: baseDoc.userEmail ?? null,
    purchaseType:
      parsedAccRef.matchMode === 'account_phone' && resolvedRecipientPhone !== resolvedPayerPhone
        ? 'other'
        : baseDoc.purchaseType === 'other'
        ? 'other'
        : 'self',
    recipientPhone: resolvedRecipientPhone,
    payerPhone: resolvedPayerPhone,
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

  // Persist canonical order document FIRST so a transient write error can never lose a paid order
  await dbSetDoc('orders', canonicalId, promotedPayload, true, null, { system: true });

  // Then migrate payment ledger/history references and clean up the temporary pending order doc
  if (cleanSourceId && cleanSourceId !== canonicalId) {
    const oldPayments = await dbQueryCollection(
      'payments',
      { filters: [{ field: 'orderId', op: '==', value: cleanSourceId }], limitCount: 10 },
      null,
      { system: true }
    ).catch(() => []);
    for (const p of oldPayments) {
      await dbUpdateDoc('payments', p.id, { orderId: canonicalId }, null, { system: true }).catch(() => {});
    }
    const oldHist = await dbQueryCollection(
      'order_status_history',
      { filters: [{ field: 'orderId', op: '==', value: cleanSourceId }], limitCount: 20 },
      null,
      { system: true }
    ).catch(() => []);
    for (const h of oldHist) {
      await dbUpdateDoc('order_status_history', h.id, { orderId: canonicalId }, null, { system: true }).catch(() => {});
    }
    await dbDeleteDoc('orders', cleanSourceId, null, { system: true }).catch(() => {});
  }

  await upsertPaymentRecord({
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

  await recordOrderStatusHistory({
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
      let targetStoreId = promotedPayload.storeId ? String(promotedPayload.storeId).trim() : '';
      if (!targetStoreId && promotedPayload.userId) {
        const ownedStores = await dbQueryCollection(
          'stores',
          { filters: [{ field: 'ownerUid', op: '==', value: String(promotedPayload.userId) }], limitCount: 1 },
          null,
          { system: true }
        ).catch(() => []);
        if (ownedStores.length > 0) targetStoreId = ownedStores[0].id;
      }
      if (targetStoreId) {
        let planId = 'starter';
        let planName = promotedPayload.bundleName || 'Store Subscription';
        let durationDays = Number(baseDoc.durationDays || 30);
        if (promotedPayload.bundleId) {
          const planSnap = await dbGetDoc('subscription_plans', String(promotedPayload.bundleId), null, { system: true }).catch(() => null);
          if (planSnap?.exists && planSnap.data) {
            planId = planSnap.id;
            planName = String(planSnap.data.name || planName);
            durationDays = Number(planSnap.data.durationDays || durationDays || 30);
          }
        } else {
          const plans = await dbQueryCollection('subscription_plans', {}, null, { system: true }).catch(() => []);
          const matchedPlan = plans.find(
            (p) => p.data?.active !== false && Number(p.data?.price) === Number(promotedPayload.amount)
          );
          if (matchedPlan) {
            planId = matchedPlan.id;
            planName = String(matchedPlan.data.name || planName);
            durationDays = Number(matchedPlan.data.durationDays || durationDays || 30);
          }
        }
        const activated = await recordStoreSubscriptionActivation({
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

  if (isAirtimeOrder && existingAirtimeStatus !== 'dispatched') {
    await dispatchInstalipaAirtimeForOrder({
      orderId: canonicalId,
      checkoutRequestId: cleanCheckoutId || null,
      recipientPhone: promotedPayload.recipientPhone,
      payerPhone: promotedPayload.payerPhone,
      amount: promotedPayload.amount,
      paidAmount: extras.paidAmount ?? cbData?.paidAmount ?? promotedPayload.amount,
      network: promotedPayload.network,
      mpesaRef: canonicalId,
      accountReference: resolvedAccRef ? String(resolvedAccRef) : 'Airtime',
      sourceChannel: promotedPayload.paymentMethodType === 'paybill' ? 'mpesa_paybill_stk' : 'mpesa_till_stk',
      firebaseToken,
      forceRetry: existingAirtimeStatus === 'awaiting_credentials' || existingAirtimeStatus === 'failed',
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
  bundleName?: string | null;
  network?: string | null;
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
  let resolvedNetwork: string | undefined = params.network ? String(params.network).trim().slice(0, 50) : undefined;
  let resolvedStoreId: string | null = null;
  let resolvedCategory: string | undefined = params.category ? String(params.category).slice(0, 50) : undefined;
  const cleanBundleId = params.bundleId ? String(params.bundleId).trim() : '';
  const isSyntheticAirtimeId = /^airtime([_-]|$)|[_-]airtime$/i.test(cleanBundleId);
  const isAirtimeCategory =
    String(resolvedCategory || '').trim().toLowerCase() === 'airtime' ||
    isSyntheticAirtimeId;

  const validateAndFormatAirtime = () => {
    const minKes = DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes;
    const maxKes = DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes;
    if (!Number.isFinite(unitPrice) || unitPrice < minKes || unitPrice > maxKes) {
      const err = new Error(`Airtime amount must be between KSh ${minKes} and KSh ${maxKes.toLocaleString()}.`) as Error & { code: string };
      err.code = 'invalid-argument';
      throw err;
    }
    unitPrice = Math.round(unitPrice);
    const carrierSlug = cleanBundleId
      .replace(/^airtime[_-]?/i, '')
      .replace(/[_-]?airtime$/i, '')
      .toLowerCase();
    const carrierMap: Record<string, string> = {
      safaricom: 'Safaricom',
      airtel: 'Airtel',
      telkom: 'Telkom',
      equitel: 'Equitel',
      jtl: 'JTL',
      faiba: 'JTL',
    };
    resolvedCategory = 'airtime';
    resolvedNetwork = carrierMap[carrierSlug] || resolvedNetwork || 'Safaricom';
    resolvedBundleName = String(params.bundleName || '').trim().slice(0, 100) || `${resolvedNetwork} Airtime (KES ${unitPrice})`;
  };

  if (cleanBundleId) {
    // Skip Firestore bundle lookup for known synthetic airtime-* IDs to save a round-trip and avoid false not-found errors
    const offerSnap = isSyntheticAirtimeId
      ? null
      : await dbGetDoc('bundles', cleanBundleId, null, { system: true }).catch(() => null);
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
    } else if (isAirtimeCategory) {
      validateAndFormatAirtime();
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
    const minKes = DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes;
    const maxKes = DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes;
    if (!Number.isFinite(unitPrice) || unitPrice < minKes || unitPrice > maxKes) {
      const err = new Error(`Airtime amount must be between KSh ${minKes} and KSh ${maxKes.toLocaleString()}.`) as Error & { code: string };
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
  const { dateStr, startIso, endIso } = getNairobiDayUtcBounds(params.dateStr || getNairobiDateStr());
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);

  const [userSnap, allStores] = await Promise.all([
    dbGetDoc('users', params.targetUid, null, { system: true }).catch(() => null),
    dbQueryCollection('stores', {}, null, { system: true }).catch(() => []),
  ]);
  const userData = userSnap?.data || {};
  const userEmailLower = String(userData.email || '').trim().toLowerCase();
  const storeRows = allStores.filter(
    (s) =>
      s.data?.ownerUid === params.targetUid ||
      (userEmailLower && String(s.data?.ownerEmail || '').trim().toLowerCase() === userEmailLower)
  );

  const recipientEmail = String(
    userData.email || storeRows[0]?.data?.ownerEmail || storeRows[0]?.data?.contactEmail || ''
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
    const logs = await dbQueryCollection(
      'email_logs',
      { filters: [{ field: 'recipientEmail', op: '==', value: recipientEmail }], limitCount: 30 },
      null,
      { system: true }
    ).catch(() => []);
    const alreadySent = logs.find(
      (l) =>
        l.data?.category === 'daily_sales_report' &&
        l.data?.status === 'sent' &&
        String(l.data?.subject || '').includes(`(${dateStr})`)
    );
    if (alreadySent) {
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

  const walletSnap = await dbGetDoc('store_wallets', params.targetUid, null, { system: true }).catch(() => null);
  const walletData = walletSnap?.data || {};
  const walletAvailable = Number(walletData.availableBalance ?? 0);

  const userTxs = await dbQueryCollection(
    'wallet_transactions',
    { filters: [{ field: 'uid', op: '==', value: params.targetUid }], limitCount: 200 },
    null,
    { system: true }
  ).catch(() => []);

  const txCommissionByOrderId = new Map<string, number>();
  let fallbackTxCommissionTotal = 0;
  for (const tx of userTxs) {
    if (tx.data?.type !== 'commission_credit') continue;
    const ms = parsePaymentTimestampMs(tx.data?.createdAt);
    if (ms < startMs || ms >= endMs) continue;
    const ordId = tx.data?.orderId ? String(tx.data.orderId) : '';
    const amt = Number(tx.data?.amount ?? 0);
    if (ordId) {
      txCommissionByOrderId.set(ordId, (txCommissionByOrderId.get(ordId) || 0) + amt);
    } else {
      fallbackTxCommissionTotal += amt;
    }
  }

  const storeMap = new Map<string, { name: string; sharePercent: number }>();
  for (const sr of storeRows) {
    const tier = await resolveStoreCommissionTier(sr.id, sr.data);
    storeMap.set(sr.id, { name: String(sr.data?.name || 'Storefront'), sharePercent: tier.commissionSharePercent });
  }

  const storeIdSet = new Set(storeRows.map((s) => s.id));
  const allOrders = await dbQueryCollection('orders', { limitCount: 500 }, null, { system: true }).catch(() => []);
  const matchingOrders = allOrders
    .filter((ord) => {
      const d = ord.data || {};
      if (String(d.status || '').toLowerCase() !== 'completed') return false;
      if (String(d.category || '').toLowerCase() === 'subscription') return false;
      const ms = parsePaymentTimestampMs(d.createdAt);
      if (ms < startMs || ms >= endMs) return false;
      return storeIdSet.size > 0 ? storeIdSet.has(String(d.storeId || '')) : d.userId === params.targetUid;
    })
    .sort((a, b) => parsePaymentTimestampMs(b.data?.createdAt) - parsePaymentTimestampMs(a.data?.createdAt));

  let totalSalesAmount = 0;
  let totalCommissionEarned = 0;
  const lineItems: DailySalesReportLineItem[] = [];

  for (const ord of matchingOrders) {
    const ordData = ord.data || {};
    const sid = String(ordData.storeId || '');
    const storeMeta = storeMap.get(sid);
    const sharePercent = storeMeta?.sharePercent ?? Number(walletData.commissionSharePercent ?? 50);

    let comm = txCommissionByOrderId.get(ord.id);
    if (comm === undefined) {
      let offerComm = 0;
      if (ordData.bundleId) {
        const oSnap = await dbGetDoc('bundles', String(ordData.bundleId), null, { system: true }).catch(() => null);
        offerComm = Number(oSnap?.data?.commission ?? 0);
      }
      const qty = Math.max(1, Number(ordData.quantity || 1));
      comm = Math.round(offerComm * qty * (sharePercent / 100) * 100) / 100;
    }

    const saleAmt = Number(ordData.amount || 0);
    totalSalesAmount += saleAmt;
    totalCommissionEarned += comm;

    const eatDate = new Date(parsePaymentTimestampMs(ordData.createdAt) + 3 * 60 * 60 * 1000);
    const timeLabel = `${String(eatDate.getUTCHours()).padStart(2, '0')}:${String(eatDate.getUTCMinutes()).padStart(2, '0')} EAT`;

    lineItems.push({
      orderId: ord.id,
      timeLabel,
      storeName: storeMeta?.name || String(ordData.storeName || 'Main Store'),
      bundleName: String(ordData.bundleName || 'Bundle'),
      buyerPhoneMasked: maskPhoneNumber(ordData.recipientPhone || '') || 'N/A',
      saleAmount: saleAmt,
      commissionAmount: comm,
      mpesaRef: String(ordData.mpesaRef || ord.id.slice(0, 10)),
    });
  }

  if (fallbackTxCommissionTotal > 0 && matchingOrders.length === 0) {
    totalCommissionEarned += fallbackTxCommissionTotal;
  }

  const primarySharePercent =
    storeRows.length > 0
      ? storeMap.get(storeRows[0].id)?.sharePercent ?? 50
      : Number(walletData.commissionSharePercent ?? 50);

  const portalUrl = 'https://vidzikodatahub.co.ke';
  const recipientName = String(
    userData.displayName || storeRows[0]?.data?.name || recipientEmail.split('@')[0]
  );

  const rendered = buildDailySalesReportEmailHtml({
    recipientName,
    recipientEmail,
    reportDate: dateStr,
    storeNames: storeRows.map((s) => String(s.data?.name || 'Storefront')),
    totalOrders: matchingOrders.length,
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
        ? `Your daily report (${matchingOrders.length} sales, KSh ${totalSalesAmount.toLocaleString()} gross, +KSh ${totalCommissionEarned.toLocaleString()} commission) was emailed from ${SYSTEM_SENDER_EMAIL} to ${maskEmailAddress(recipientEmail)}.`
        : `Daily summary prepared (${matchingOrders.length} sales, +KSh ${totalCommissionEarned.toLocaleString()} commission). Email note: ${emailRes.error || 'SMTP disabled'}.`,
      type: emailRes.ok ? 'success' : 'warning',
      category: 'daily_sales_report',
      badge: 'DAILY SALES REPORT',
      cardTheme: emailRes.ok ? 'emerald' : 'amber',
      details: [
        { label: 'Report Date', value: dateStr },
        { label: 'Completed Sales', value: `${matchingOrders.length} order(s) (KSh ${totalSalesAmount.toLocaleString()})` },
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
      totalOrders: matchingOrders.length,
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

  const smtpCfg = resolveSmtpConfig();
  if (!smtpCfg.enabled || !smtpCfg.pass) {
    return { triggered: false, reason: 'smtp_not_configured', reportDate, sentCount: 0, skippedCount: 0 };
  }

  const activeStores = await dbQueryCollection(
    'stores',
    { filters: [{ field: 'active', op: '==', value: true }], limitCount: 200 },
    null,
    { system: true }
  ).catch(() => []);
  const ownerUids = Array.from(
    new Set(activeStores.map((s) => String(s.data?.ownerUid || '').trim()).filter(Boolean))
  );

  let sentCount = 0;
  let skippedCount = 0;

  for (const ownerUid of ownerUids) {
    try {
      const res = await sendDailySalesAndCommissionReportForUser({
        targetUid: ownerUid,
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
let lastServerlessPaybillSweepAt = 0;

function runThrottledServerlessMaintenance(): void {
  const now = Date.now();
  if (now - lastServerlessPaybillSweepAt >= PAYBILL_POLL_MIN_INTERVAL_MS - 1500) {
    lastServerlessPaybillSweepAt = now;
    try {
      void runLivePaybillMonitorCycle(false).catch(() => {});
    } catch {
      // Non-blocking 10s live Paybill / B2C monitor
    }
  }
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
    const firebaseToken = await resolveWorkingAuthToken(req);
    return await runWithRequestAuth({ bearerToken: firebaseToken }, async () => {
    runThrottledServerlessMaintenance();
    if (firebaseToken && (!INSTALIPA_RUNTIME_CONFIG || !INSTALIPA_RUNTIME_CONFIG.apiKey)) {
      void verifyFirebaseIdToken(firebaseToken)
        .then((verified) => {
          if (isSuperAdminTokenUser(verified)) {
            return resolveInstalipaConfig(firebaseToken);
          }
          return null;
        })
        .catch(() => {});
    }

    // 1. Health check & System Status (verifies Cloud Firestore + Firebase Auth setup)
    if (pathname === '/api/v1/health' || pathname === '/api/health') {
      const safeCfg = getSafePublicConfig(hostHeader);
      const fsCheck = await fsTestConnection();
      const fsCfg = getFirestoreRestConfig();
      const dbConnected = Boolean(fsCheck);
      const dbError = dbConnected ? null : 'Cloud Firestore connection check failed.';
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
        console.error('[API /health] Firestore connectivity failed:', dbError);
      }
      return send(dbConnected ? 200 : 503, {
        ok: dbConnected,
        success: dbConnected,
        status: dbConnected ? 'operational' : 'degraded',
        system: 'Vidziko Bundles Solutions API',
        version: '3.0.0',
        architecture: 'express-firebase-firestore',
        nodeVersion: process.version,
        hostingRuntime,
        vercelRegion: process.env.VERCEL_REGION || null,
        databaseEngine: 'firebase-firestore',
        firebaseProjectId: fsCfg.projectId,
        firestoreDatabaseId: fsCfg.databaseId,
        databaseConnected: dbConnected,
        ...(dbError ? { error: 'DatabaseConnectionError', message: dbError } : {}),
        authenticationProvider: 'firebase-auth-only',
        strictSubscriptionsEnabled: true,
        timestamp: new Date().toISOString(),
        supportedNetworks: ['Safaricom', 'Airtel', 'Telkom', 'Equitel', 'JTL'],
        paymentModes: {
          buyNow: { mode: 'till', tillNumber: safeCfg.tillNumber, transactionType: 'CustomerBuyGoodsOnline', configured: safeCfg.tillConfigured },
          giftAFriend: { mode: 'paybill', paybillNumber: safeCfg.paybillNumber, transactionType: 'CustomerPayBillOnline', configured: safeCfg.paybillConfigured },
          storeSubscription: { mode: 'paybill', paybillNumber: safeCfg.paybillNumber, transactionType: 'CustomerPayBillOnline', configured: safeCfg.paybillConfigured },
          buyAirtime: { mode: 'paybill', paybillNumber: safeCfg.paybillNumber, accountReference: 'Airtime', transactionType: 'CustomerPayBillOnline', configured: safeCfg.paybillConfigured },
        },
        authMethods: ['Bearer Firebase ID Token (Authorization)'],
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
          'POST /api/v1/payments/c2b/validation',
          'POST /api/v1/payments/c2b/confirmation',
          'POST /api/v1/payments/b2c/result',
          'POST /api/v1/payments/b2c/timeout',
          'POST /api/v1/instalipa/callback',
          'GET /api/v1/admin/mpesa/paybill-monitor',
          'POST /api/v1/admin/mpesa/paybill-monitor/poll',
          'POST /api/v1/admin/mpesa/c2b-register',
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

      const [emailRes, phoneRes] = await Promise.all([
        email ? checkGlobalEmailConflict(email, { excludeUid, excludeStoreId }) : Promise.resolve({ conflict: false, reason: null }),
        phone ? checkGlobalPhoneConflict(phone, { excludeUid, excludeStoreId }) : Promise.resolve({ conflict: false, reason: null }),
      ]);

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

    // Account registration is handled exclusively by Firebase Authentication + Firestore profiles.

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
        const emailConflict = await checkGlobalEmailConflict(cleanEmail);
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
        const lookupSnap = await dbGetDoc('account_lookups', buildLookupDocId('email', cleanEmail)).catch(() => null);
        if (lookupSnap?.exists && lookupSnap.data && lookupSnap.data.active !== false && lookupSnap.data.uid) {
          resolvedUid = String(lookupSnap.data.uid);
        } else {
          const usersByEmail = await dbQueryCollection(
            'users',
            { filters: [{ field: 'email', op: '==', value: cleanEmail }], limitCount: 1 },
            firebaseToken
          ).catch(() => []);
          const usersByAuth =
            usersByEmail.length > 0
              ? usersByEmail
              : await dbQueryCollection(
                  'users',
                  { filters: [{ field: 'authEmail', op: '==', value: cleanEmail }], limitCount: 1 },
                  firebaseToken
                ).catch(() => []);
          if (usersByAuth.length > 0) {
            resolvedUid = usersByAuth[0].id;
            if (!recipientName && usersByAuth[0].data?.displayName) {
              recipientName = String(usersByAuth[0].data.displayName);
            }
          }
        }
        if (!resolvedUid) {
          return send(404, {
            success: false,
            code: 'ACCOUNT_NOT_FOUND',
            message: 'No registered account was found with this email address.',
          });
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
      let verifiedBearerToken: string | null = null;

      if (firebaseIdTokenBody) {
        try {
          const verifiedFb = await verifyFirebaseIdToken(firebaseIdTokenBody);
          resolvedUid = verifiedFb.uid;
          resolvedEmail = String(verifiedFb.email || '').trim().toLowerCase();
          resolvedAuthEmail = resolvedEmail;
          resolvedDisplayName = verifiedFb.name;
          resolvedPhotoUrl = verifiedFb.picture || null;
          resolvedProvider = verifiedFb.signInProvider || 'google.com';
          verifiedBearerToken = firebaseIdTokenBody;
          if (!resolvedEmail) {
            return send(400, { success: false, message: 'Signed-in account does not have an email address.' });
          }
          const preCheck = await runWithRequestAuth({ bearerToken: verifiedBearerToken, uid: resolvedUid }, async () => {
            const delSnap = await dbGetDoc('deleted_accounts', resolvedUid, verifiedBearerToken);
            if (delSnap.exists && !isSuperAdminTokenUser({ uid: resolvedUid, email: resolvedEmail, emailVerified: true })) {
              return { status: 403, code: 'ACCOUNT_DELETED', message: 'This account has been deactivated or deleted.' };
            }
            const existingSnap = await dbGetDoc('users', resolvedUid, verifiedBearerToken);
            if (existingSnap.exists && existingSnap.data) {
              if (existingSnap.data.status === 'suspended' && !isSuperAdminTokenUser({ uid: resolvedUid, email: resolvedEmail, emailVerified: true })) {
                return { status: 403, code: 'ACCOUNT_SUSPENDED', message: 'This account has been suspended.' };
              }
              if (existingSnap.data.status === 'rejected' && !isSuperAdminTokenUser({ uid: resolvedUid, email: resolvedEmail, emailVerified: true })) {
                return { status: 403, code: 'ACCOUNT_REJECTED', message: 'Access to this account has been declined.' };
              }
              if (existingSnap.data.email) {
                resolvedEmail = String(existingSnap.data.email).trim().toLowerCase();
              }
            }
            return null;
          });
          if (preCheck) {
            return send(preCheck.status, { success: false, code: preCheck.code, message: preCheck.message });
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

        const fbRest = await verifyWithFirebaseIdentityToolkit(cleanEmail, password);
        if (!fbRest.ok) {
          recordLoginFailure(rateKey);
          if (fbRest.code === 'USER_NOT_FOUND') {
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

        verifiedBearerToken = fbRest.idToken;
        resolvedUid = fbRest.uid;
        const preCheck = await runWithRequestAuth({ bearerToken: verifiedBearerToken, uid: resolvedUid }, async () => {
          const delCheck = await dbGetDoc('deleted_accounts', fbRest.uid, verifiedBearerToken);
          if (delCheck.exists && !isSuperAdminTokenUser({ uid: fbRest.uid, email: fbRest.email, emailVerified: true })) {
            return { status: 403, code: 'ACCOUNT_DELETED', message: 'This account has been deactivated or deleted.' };
          }
          const existingSnap = await dbGetDoc('users', resolvedUid, verifiedBearerToken);
          const dbEmail = existingSnap.data?.email ? String(existingSnap.data.email).trim().toLowerCase() : '';
          resolvedEmail = dbEmail || cleanEmail;
          return null;
        });
        if (preCheck) {
          return send(preCheck.status, { success: false, code: preCheck.code, message: preCheck.message });
        }
        resolvedAuthEmail = fbRest.email || cleanEmail;
        resolvedDisplayName = fbRest.displayName;
        clearLoginFailures(rateKey);
      }

      const profile = await runWithRequestAuth({ bearerToken: verifiedBearerToken, uid: resolvedUid }, async () =>
        ensureUserProfileForAuth({
          uid: resolvedUid,
          email: resolvedEmail,
          authEmail: resolvedAuthEmail,
          displayName: resolvedDisplayName,
          authProvider: resolvedProvider,
          photoURL: resolvedPhotoUrl,
        })
      );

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

      const finalProfile = await (firebaseToken
        ? runWithRequestAuth({ bearerToken: firebaseToken, uid: String(claims.uid) }, () =>
            ensureUserProfileForAuth({
              uid: String(claims.uid),
              email: String(claims.email),
            })
          )
        : ensureUserProfileForAuth({
            uid: String(claims.uid),
            email: String(claims.email),
          }));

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

      const usersByEmail = await dbQueryCollection(
        'users',
        { filters: [{ field: 'email', op: '==', value: cleanEmail }], limitCount: 1 },
        null,
        { system: true }
      ).catch(() => []);
      const targetUser = usersByEmail[0] || null;
      const targetUid = targetUser?.id || otpCheck.uid || '';
      const targetEmail = String(targetUser?.data?.email || cleanEmail).trim().toLowerCase();

      if (!targetUid) {
        return send(404, { success: false, message: 'Account not found for password reset.' });
      }

      const fbPwdUpdate = firebaseToken
        ? await updateFirebasePasswordViaIdToken(firebaseToken, newPassword)
        : { updated: false, reason: 'use_firebase_password_reset_email' };

      await dispatchUserNotificationAndEmail({
        uid: targetUid,
        recipientEmail: targetEmail,
        title: 'Password Reset Request Verified',
        message: fbPwdUpdate.updated
          ? 'Your Bingwa Data Solutions account password has been updated successfully.'
          : 'Your 6-digit OTP security verification code was confirmed. Please complete your password change via the Firebase Authentication reset email link.',
        type: 'success',
        category: 'password_reset_complete',
        badge: 'SECURITY UPDATE',
        cardTheme: 'sky',
        details: [
          { label: 'Account', value: maskEmailAddress(targetEmail) },
          { label: 'Time', value: new Date().toLocaleString('en-KE') },
        ],
      }).catch(() => {});

      return send(200, {
        success: true,
        firebaseSynced: fbPwdUpdate.updated,
        message: fbPwdUpdate.updated
          ? 'Your password has been reset successfully! You can now sign in with your new password.'
          : 'OTP verified. Please use the Firebase password reset email link to set your new password.',
      });
    }

    // 1-notifications. User Notification Center & Read Status API (Cloud Firestore)
    const fetchCallerNotificationRows = async (
      caller: CallerContext,
      limitCount = 120
    ): Promise<Array<{ id: string; data: Record<string, any> }>> => {
      const queries: Array<Promise<Array<{ id: string; data: Record<string, any> }>>> = [
        dbQueryCollection(
          'notifications',
          { filters: [{ field: 'uid', op: '==', value: caller.uid }], limitCount },
          firebaseToken
        ).catch(() => []),
        dbQueryCollection(
          'notifications',
          { filters: [{ field: 'userId', op: '==', value: caller.uid }], limitCount },
          firebaseToken
        ).catch(() => []),
      ];
      if (caller.isAdmin && caller.email) {
        queries.push(
          dbQueryCollection(
            'notifications',
            {
              filters: [{ field: 'recipientEmail', op: '==', value: String(caller.email).trim().toLowerCase() }],
              limitCount,
            },
            firebaseToken
          ).catch(() => [])
        );
      }
      const batches = await Promise.all(queries);
      const dedup = new Map<string, { id: string; data: Record<string, any> }>();
      for (const batch of batches) {
        for (const row of batch) {
          if (row?.id && !dedup.has(row.id)) {
            dedup.set(row.id, row);
          }
        }
      }
      const rows = Array.from(dedup.values());
      rows.sort((a, b) => parsePaymentTimestampMs(b.data?.createdAt) - parsePaymentTimestampMs(a.data?.createdAt));
      return rows;
    };

    if (pathname === '/api/v1/notifications' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      void enforceExpiredStoreSubscriptions().catch(() => {});
      const rows = await fetchCallerNotificationRows(caller, 120);
      const filtered = rows.map((row) => {
        const d = row.data || {};
        const isReadVal = Boolean(d.isRead || d.read);
        return {
          ...d,
          id: row.id,
          read: isReadVal,
          isRead: isReadVal,
          createdAt: d.createdAt,
        };
      });

      const unreadCount = filtered.filter((n) => !n.isRead).length;
      return send(200, {
        success: true,
        unreadCount,
        notifications: filtered.slice(0, 60),
      });
    }

    if (pathname === '/api/v1/notifications/read-all' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const rows = await fetchCallerNotificationRows(caller, 200);
      const nowTs = isoToTimestampObj(new Date().toISOString());
      let updated = 0;
      for (const row of rows) {
        const d = row.data || {};
        if (d.isRead || d.read) continue;
        await dbUpdateDoc(
          'notifications',
          row.id,
          { read: true, isRead: true, readAt: nowTs, updatedAt: nowTs },
          firebaseToken
        ).catch(() => {});
        updated += 1;
      }
      return send(200, { success: true, updated });
    }

    if (pathname.startsWith('/api/v1/notifications/') && pathname.endsWith('/read') && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      const notifId = decodeURIComponent(
        pathname.replace('/api/v1/notifications/', '').replace(/\/read$/, '').trim()
      );
      const snap = await dbGetDoc('notifications', notifId, firebaseToken).catch(() => null);
      if (!snap?.exists || !snap.data) {
        return send(404, { success: false, message: 'Notification not found.' });
      }
      const d = snap.data;
      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const rowEmail = d.recipientEmail ? String(d.recipientEmail).trim().toLowerCase() : '';
      if (d.userId !== caller.uid && d.uid !== caller.uid && !(callerEmail && rowEmail === callerEmail) && !caller.isAdmin) {
        return send(403, { success: false, message: 'Not authorized to update this notification.' });
      }
      const nowTs = isoToTimestampObj(new Date().toISOString());
      await dbUpdateDoc(
        'notifications',
        notifId,
        { read: true, isRead: true, readAt: nowTs, updatedAt: nowTs },
        firebaseToken
      );
      return send(200, { success: true, id: notifId });
    }

    if (pathname === '/api/v1/notifications' && req.method === 'DELETE') {
      const caller = await requireCaller(firebaseToken);
      const rows = await fetchCallerNotificationRows(caller, 200);
      let deleted = 0;
      for (const row of rows) {
        await dbDeleteDoc('notifications', row.id, firebaseToken).catch(() => {});
        deleted += 1;
      }
      return send(200, { success: true, deleted });
    }

    if (pathname.startsWith('/api/v1/notifications/') && req.method === 'DELETE') {
      const caller = await requireCaller(firebaseToken);
      const notifId = decodeURIComponent(pathname.replace('/api/v1/notifications/', '').trim());
      if (!notifId || notifId.includes('/')) {
        return send(400, { success: false, message: 'Invalid notification ID.' });
      }
      const snap = await dbGetDoc('notifications', notifId, firebaseToken).catch(() => null);
      if (!snap?.exists || !snap.data) {
        return send(404, { success: false, message: 'Notification not found.' });
      }
      const d = snap.data;
      const callerEmail = caller.email ? String(caller.email).trim().toLowerCase() : '';
      const rowEmail = d.recipientEmail ? String(d.recipientEmail).trim().toLowerCase() : '';
      if (d.userId !== caller.uid && d.uid !== caller.uid && !(callerEmail && rowEmail === callerEmail) && !caller.isAdmin) {
        return send(403, { success: false, message: 'Not authorized to delete this notification.' });
      }
      await dbDeleteDoc('notifications', notifId, firebaseToken);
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

      const [userOrders, walletSnap, allStores] = await Promise.all([
        dbQueryCollection('orders', { filters: [{ field: 'userId', op: '==', value: targetUid }], limitCount: 300 }, null, { system: true }).catch(() => []),
        dbGetDoc('store_wallets', targetUid, null, { system: true }).catch(() => null),
        dbQueryCollection('stores', {}, null, { system: true }).catch(() => []),
      ]);
      const totalOrders = userOrders.filter((o) => String(o.data?.status || '').toLowerCase() === 'completed').length;

      const wData = walletSnap?.data || {};
      const walletAvailable = Number(wData.availableBalance ?? 0);
      const walletCredited = Number(wData.totalCredited ?? 0);
      const walletWithdrawn = Number(wData.totalWithdrawn ?? 0);

      const storeMatch = allStores.find(
        (s) =>
          s.data?.ownerUid === targetUid ||
          String(s.data?.ownerEmail || '').trim().toLowerCase() === targetEmail
      );
      const siteOrigin = OFFICIAL_EMAIL_BUTTON_URL;

      let storeInfo: Parameters<typeof buildAccountDetailsEmailHtml>[0]['storeInfo'] = null;
      if (storeMatch) {
        const sData = storeMatch.data || {};
        const sub = sData.subscription || {};
        storeInfo = {
          storeName: String(sData.name || 'My Store'),
          storeNumber: String(sData.storeNumber || `STORE-${storeMatch.id.slice(0, 6).toUpperCase()}`),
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

        const emailConflict = await checkGlobalEmailConflict(newEmail, {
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
      const normNewPhone = normalizePhoneNumber(rawNewPhone);
      const normCurrentPhone = normalizePhoneNumber(currentPhone);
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

      const phoneConflict = await checkGlobalPhoneConflict(rawNewPhone, {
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

        const emailConflict = await checkGlobalEmailConflict(newEmail, {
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

        if (oldEmail && oldEmail !== newEmail) {
          await deleteAccountLookup({ type: 'email', value: oldEmail, uid: caller.uid });
        }
        if (oldAuthEmail && oldAuthEmail !== oldEmail && oldAuthEmail !== newEmail) {
          await deleteAccountLookup({ type: 'email', value: oldAuthEmail, uid: caller.uid });
        }
        await upsertAccountLookup({
          uid: caller.uid,
          email: newEmail,
          authEmail: newEmail,
          phone: uData.phone || null,
        });

        const adminSnap = await dbGetDoc('admins', caller.uid, null, { system: true }).catch(() => null);
        if (adminSnap?.exists) {
          await dbSetDoc('admins', caller.uid, { uid: caller.uid, email: newEmail, updatedAt: nowTs }, true, null, { system: true }).catch(() => {});
        }

        const allStores = await dbQueryCollection('stores', {}, null, { system: true }).catch(() => []);
        const storeRows = allStores.filter(
          (s) =>
            s.data?.ownerUid === caller.uid ||
            (oldEmail && String(s.data?.ownerEmail || '').trim().toLowerCase() === oldEmail)
        );
        let updatedStoresCount = 0;
        for (const row of storeRows) {
          try {
            const sData = row.data || {};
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

        const walletSnap = await dbGetDoc('store_wallets', caller.uid, null, { system: true }).catch(() => null);
        if (walletSnap?.exists) {
          await dbUpdateDoc('store_wallets', caller.uid, { ownerEmail: newEmail, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }
        const subRows = await dbQueryCollection(
          'store_subscriptions',
          { filters: [{ field: 'ownerUid', op: '==', value: caller.uid }], limitCount: 50 },
          null,
          { system: true }
        ).catch(() => []);
        for (const sr of subRows) {
          await dbUpdateDoc('store_subscriptions', sr.id, { ownerEmail: newEmail, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }

        const updatedSnap = await dbGetDoc('users', caller.uid, null, { system: true });
        const updatedProfile = updatedSnap.data || { ...uData, uid: caller.uid, email: newEmail, authEmail: newEmail };

        const loginLinkUrl = `${OFFICIAL_EMAIL_BUTTON_URL}/?action=login&email=${encodeURIComponent(newEmail)}`;

        await dispatchUserNotificationAndEmail({
          uid: caller.uid,
          recipientEmail: newEmail,
          title: 'Login Email Updated — Use Your New Email Link',
          message: `Your account & store email has been verified and updated to ${newEmail}. Your previous email${oldEmail ? ` (${oldEmail})` : ''} has been unlinked from your profile.`,
          type: 'success',
          category: 'account_email_updated',
          badge: 'EMAIL REPLACED • LOGIN LINK',
          cardTheme: 'emerald',
          details: [
            ...(oldEmail ? [{ label: 'Previous Email', value: oldEmail }] : []),
            { label: 'New Active Email', value: newEmail },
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
          updatedStoresCount,
          loginLink: loginLinkUrl,
          oldEmailDeleted: true,
          message: `Email updated to ${newEmail}! A direct login link has been sent to ${newEmail}.`,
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

        const [offerRows, walletRows, subRows] = await Promise.all([
          dbQueryCollection('bundles', { filters: [{ field: 'storeId', op: '==', value: storeId }], limitCount: 200 }, null, { system: true }).catch(() => []),
          dbQueryCollection('store_wallets', { filters: [{ field: 'storeId', op: '==', value: storeId }], limitCount: 20 }, null, { system: true }).catch(() => []),
          dbQueryCollection('store_subscriptions', { filters: [{ field: 'storeId', op: '==', value: storeId }], limitCount: 50 }, null, { system: true }).catch(() => []),
        ]);
        for (const orow of offerRows) {
          await dbUpdateDoc('bundles', orow.id, { storeName: newStoreName, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }
        for (const wrow of walletRows) {
          await dbUpdateDoc('store_wallets', wrow.id, { storeName: newStoreName, updatedAt: nowTs }, null, { system: true }).catch(() => {});
        }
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
      const normNewPhone = normalizePhoneNumber(rawNewPhone);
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

      const phoneConflict = await checkGlobalPhoneConflict(rawNewPhone, {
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

      if (oldPhone && normalizePhoneNumber(oldPhone) !== normNewPhone) {
        await deleteAccountLookup({ type: 'phone', value: oldPhone, uid: caller.uid });
      }
      await upsertAccountLookup({
        uid: caller.uid,
        email: oldEmail,
        authEmail: oldAuthEmail || oldEmail,
        phone: rawNewPhone,
      });

      const allStores = await dbQueryCollection('stores', {}, null, { system: true }).catch(() => []);
      const storeRows = allStores.filter(
        (s) =>
          s.data?.ownerUid === caller.uid ||
          (oldEmail && String(s.data?.ownerEmail || '').trim().toLowerCase() === oldEmail)
      );
      let updatedStoresCount = 0;
      const normOldPhone = normalizePhoneNumber(oldPhone);
      for (const row of storeRows) {
        try {
          const sData = row.data || {};
          const normStorePhone = normalizePhoneNumber(sData.contactPhone || '');
          const normWaPhone = normalizePhoneNumber(sData.whatsappNumber || '');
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

      const [deletedDocs, userDocs, storeDocs, orderDocs] = await Promise.all([
        dbQueryCollection('deleted_accounts', { limitCount: 500 }, null, { system: true }).catch(() => []),
        dbQueryCollection('users', { limitCount: 500 }, null, { system: true }).catch(() => []),
        dbQueryCollection('stores', { limitCount: 500 }, null, { system: true }).catch(() => []),
        dbQueryCollection('orders', { limitCount: 500 }, null, { system: true }).catch(() => []),
      ]);
      const deletedUids = new Set(deletedDocs.map((d) => d.id));
      const userRows = userDocs.map((d) => ({
        uid: d.id,
        email: d.data?.email || null,
        display_name: d.data?.displayName || null,
        role: d.data?.role || 'user',
        data_json: JSON.stringify(d.data || {}),
      }));
      const storeRows = storeDocs.map((d) => ({
        id: d.id,
        name: d.data?.name || '',
        owner_uid: d.data?.ownerUid || null,
        owner_email: d.data?.ownerEmail || null,
        data_json: JSON.stringify(d.data || {}),
      }));
      const orderRows = orderDocs
        .filter((d) => d.data?.userEmail && String(d.data.userEmail).trim() !== '')
        .map((d) => ({
          user_id: d.data?.userId || null,
          user_email: String(d.data.userEmail),
          data_json: JSON.stringify(d.data || {}),
        }));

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
        await hydrateSmtpConfigFromFirestore(firebaseToken);
        const cfg = resolveSmtpConfig();
        return send(200, {
          success: true,
          config: buildMaskedSmtpSummary(cfg),
        });
      }

      if (req.method === 'PUT' || req.method === 'POST') {
        await hydrateSmtpConfigFromFirestore(firebaseToken);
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
        setRuntimeSmtpPasswordOverride(nextEnabled ? effectivePlainPass : null);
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
      await hydrateSmtpConfigFromFirestore(firebaseToken);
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

    // 1. Firebase Auth Login Endpoint (verifies via Firebase Identity Toolkit and ensures Firestore profile)
    if (pathname === '/api/v1/auth/login' && req.method === 'POST') {
      const body = await parseBody(req);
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

      const ensureUserProfileInFirestore = async (params: {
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
          await upsertAccountLookup({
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
        await upsertAccountLookup({
          uid: params.uid,
          email: finalProfile.email || params.email,
          authEmail: finalProfile.authEmail || params.authEmail || params.email,
          phone: finalProfile.phone || null,
        });
        return finalProfile;
      };

      const fbRest = await verifyWithFirebaseIdentityToolkit(cleanEmail, password);
      if (fbRest.ok) {
        const loginOutcome = await runWithRequestAuth(
          { bearerToken: fbRest.idToken, uid: fbRest.uid },
          async () => {
            const delCheck = await dbGetDoc('deleted_accounts', fbRest.uid, fbRest.idToken);
            if (delCheck.exists && !isSuperAdminTokenUser({ uid: fbRest.uid, email: fbRest.email, emailVerified: true })) {
              return {
                status: 403,
                payload: {
                  success: false,
                  code: 'ACCOUNT_DELETED',
                  message: 'This account has been deactivated or deleted.',
                },
              };
            }

            const existingProfileSnap = await dbGetDoc('users', fbRest.uid, fbRest.idToken);
            const dbEmail = existingProfileSnap.data?.email
              ? String(existingProfileSnap.data.email).trim().toLowerCase()
              : '';
            if (
              dbEmail &&
              dbEmail !== cleanEmail &&
              String(existingProfileSnap.data?.authEmail || '').trim().toLowerCase() !== cleanEmail
            ) {
              return {
                status: 403,
                payload: {
                  success: false,
                  code: 'EMAIL_OVERWRITTEN',
                  message:
                    'EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.',
                },
              };
            }

            if (existingProfileSnap.data?.status === 'suspended') {
              return {
                status: 403,
                payload: {
                  success: false,
                  code: 'ACCOUNT_SUSPENDED',
                  message: 'This account has been suspended. Please contact customer support.',
                },
              };
            }
            if (existingProfileSnap.data?.status === 'rejected') {
              return {
                status: 403,
                payload: {
                  success: false,
                  code: 'ACCOUNT_REJECTED',
                  message: 'Access to this account has been declined.',
                },
              };
            }

            const finalProfile = await ensureUserProfileInFirestore({
              uid: fbRest.uid,
              email: dbEmail || cleanEmail,
              authEmail: fbRest.email || cleanEmail,
              displayName: fbRest.displayName,
              authProvider: 'password',
            });

            clearLoginFailures(rateKey);
            return {
              status: 200,
              payload: {
                success: true,
                authSource: 'firebase_auth',
                user: finalProfile,
              },
            };
          }
        );
        return send(loginOutcome.status, loginOutcome.payload);
      }

      recordLoginFailure(rateKey);
      if (fbRest.code === 'USER_NOT_FOUND') {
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
      if (fbRest.code === 'INVALID_CREDENTIALS') {
        return send(401, {
          success: false,
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password. Please verify your credentials and try again.',
        });
      }
      return send(401, {
        success: false,
        code: 'AUTH_UNAVAILABLE',
        message: fbRest.message || 'Authentication failed. Please verify your credentials and try again.',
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
      if (caller.isSuperAdmin) {
        void hydrateSmtpConfigFromFirestore(firebaseToken);
        void resolveInstalipaConfig(firebaseToken)
          .then((cfg) => {
            if (cfg.enabled && cfg.apiKey) {
              return retryPendingAirtimeOrders(firebaseToken);
            }
            return null;
          })
          .catch(() => {});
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
        await upsertAccountLookup({
          uid: caller.uid!,
          email: newProfile.email,
          authEmail: newProfile.authEmail,
          phone: newProfile.phone,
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
        return send(200, { success: true, created: true, user: newProfile });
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
      await upsertAccountLookup({
        uid: caller.uid!,
        email: finalUser.email || cleanEmail,
        authEmail: finalUser.authEmail || caller.email || cleanEmail,
        phone: finalUser.phone || null,
      });
      return send(200, { success: true, created: false, user: finalUser });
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
        await upsertAccountLookup({
          uid: caller.uid!,
          email: finalUser.email,
          authEmail: finalUser.authEmail,
          phone: finalUser.phone,
        });
      }
      return send(200, { success: true, user: finalUser });
    }

    if (pathname === '/api/v1/users/me/orders' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      await runPendingPaymentExpirySweep();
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
      await runPendingPaymentExpirySweep();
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

    // 1a-wallet. Store Owner Commission Wallet & M-Pesa Withdrawal Endpoints (Firestore)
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
        ? await resolveStoreCommissionTier(ownedStore.id, ownedStore.data)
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

      const result = await withDbTransaction(async () => {
        const walletSnap = await dbGetDoc('store_wallets', caller.uid!, null, { system: true });
        const rawWallet = walletSnap.exists && walletSnap.data ? walletSnap.data : {};
        const pendingDocs = await dbQueryCollection(
          'wallet_transactions',
          { filters: [{ field: 'uid', op: '==', value: caller.uid! }] },
          null,
          { system: true }
        );
        const pendingWithdrawal = pendingDocs
          .filter((d) => d.data?.type === 'withdrawal_request' && d.data?.status === 'pending')
          .reduce((s, d) => s + Number(d.data?.amount || 0), 0);
        const balance = Number(rawWallet.balance || 0);
        const availableBalance = Math.max(0, balance - pendingWithdrawal);

        if (amount > availableBalance) {
          return {
            ok: false as const,
            status: 400,
            message: `Requested amount (KSh ${amount.toLocaleString()}) exceeds your available balance (KSh ${availableBalance.toLocaleString()}).`,
          };
        }

        let ownedStoreId: string | null = rawWallet.storeId ?? null;
        let ownedStoreName: string | null = rawWallet.storeName ?? null;
        let ownedStoreSlug: string | null = rawWallet.storeSlug ?? null;
        if (!ownedStoreId) {
          const stores = await dbQueryCollection('stores', {}, null, { system: true });
          const owned = stores.find(
            (st) =>
              st.data?.ownerUid === caller.uid ||
              (caller.email && String(st.data?.ownerEmail || '').toLowerCase() === caller.email)
          );
          if (owned) {
            ownedStoreId = owned.id;
            ownedStoreName = owned.data?.name || null;
            ownedStoreSlug = owned.data?.slug || null;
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

        await dbSetDoc('wallet_transactions', txId, txDoc, false, null, { system: true });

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

        await dbSetDoc('store_wallets', caller.uid!, updatedWallet, true, null, { system: true });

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
          ? await resolveStoreCommissionTier(linkedStore.id, linkedStore.data)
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
        const tier = await resolveStoreCommissionTier(s.id, s.data);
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

      const creditResult = await withDbTransaction(async () => {
        const existingSnap = await dbGetDoc('store_wallets', targetUid, null, { system: true });
        const prev = existingSnap.exists && existingSnap.data ? existingSnap.data : {};
        const pendingDocs = await dbQueryCollection(
          'wallet_transactions',
          { filters: [{ field: 'uid', op: '==', value: targetUid }] },
          null,
          { system: true }
        );
        const pendingWithdrawal = pendingDocs
          .filter((d) => d.data?.type === 'withdrawal_request' && d.data?.status === 'pending')
          .reduce((s, d) => s + Number(d.data?.amount || 0), 0);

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

        await dbSetDoc('wallet_transactions', txId, txDoc, false, null, { system: true });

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

        await dbSetDoc('store_wallets', targetUid, nextWallet, true, null, { system: true });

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

      const out = await withDbTransaction(async () => {
        const txSnap = await dbGetDoc('wallet_transactions', txId, null, { system: true });
        if (!txSnap.exists || !txSnap.data) {
          return { ok: false as const, status: 404, message: 'Withdrawal request not found.' };
        }
        const tx = txSnap.data;
        if (tx.type !== 'withdrawal_request' || tx.status !== 'pending') {
          return { ok: false as const, status: 400, message: 'Only pending withdrawal requests can be processed.' };
        }

        const nowIso = new Date().toISOString();
        const nowTs = isoToTimestampObj(nowIso);
        const walletSnap = await dbGetDoc('store_wallets', String(tx.uid), null, { system: true });
        const prevWallet =
          walletSnap.exists && walletSnap.data
            ? walletSnap.data
            : { uid: tx.uid, balance: 0, totalCredited: 0, totalWithdrawn: 0 };

        const amt = Number(tx.amount || 0);
        const nextStatus = action === 'approve' ? 'paid' : 'rejected';
        const nextTx: Record<string, any> = {
          ...tx,
          status: nextStatus,
          mpesaReceipt: action === 'approve' ? (mpesaReceipt || tx.mpesaReceipt || null) : null,
          processedBy: caller.email || caller.uid,
          processedAt: nowTs,
          updatedAt: nowTs,
        };

        await dbSetDoc('wallet_transactions', txId, nextTx, true, null, { system: true });

        const pendingDocs = await dbQueryCollection(
          'wallet_transactions',
          { filters: [{ field: 'uid', op: '==', value: tx.uid }] },
          null,
          { system: true }
        );
        const pendingWithdrawal = pendingDocs
          .filter((d) => d.id !== txId && d.data?.type === 'withdrawal_request' && d.data?.status === 'pending')
          .reduce((s, d) => s + Number(d.data?.amount || 0), 0);

        const nextBalance =
          action === 'approve' ? Math.max(0, Number(prevWallet.balance || 0) - amt) : Number(prevWallet.balance || 0);
        const nextTotalWithdrawn =
          action === 'approve' ? Number(prevWallet.totalWithdrawn || 0) + amt : Number(prevWallet.totalWithdrawn || 0);
        const nextAvailable = Math.max(0, nextBalance - pendingWithdrawal);

        const updatedWallet: Record<string, any> = {
          ...prevWallet,
          uid: tx.uid,
          balance: nextBalance,
          totalWithdrawn: nextTotalWithdrawn,
          pendingWithdrawal,
          availableBalance: nextAvailable,
          updatedAt: nowTs,
        };

        await dbSetDoc('store_wallets', String(tx.uid), updatedWallet, true, null, { system: true });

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

    // 1a-sub. Strict Store Owner Subscription Endpoints (Firestore Ledger + Strict Period Enforcement)
    if (pathname.startsWith('/api/v1/stores/') && pathname.endsWith('/subscriptions') && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      const storeIdOrSlug = decodeURIComponent(
        pathname.replace('/api/v1/stores/', '').replace(/\/subscriptions$/, '').trim()
      );
      if (!storeIdOrSlug) {
        return send(400, { success: false, message: 'Store identifier is required.' });
      }
      await enforceExpiredStoreSubscriptions();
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
      await enforceExpiredStoreSubscriptions();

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

      let paidOrder: { id: string; amount: number; mpesa_ref?: string } | null = null;
      if (receiptInput) {
        const directOrder = await dbGetDoc('orders', receiptInput, null, { system: true }).catch(() => null);
        if (
          directOrder?.exists &&
          directOrder.data?.category === 'subscription' &&
          directOrder.data?.status === 'completed'
        ) {
          paidOrder = {
            id: directOrder.id,
            amount: Number(directOrder.data.amount || 0),
            mpesa_ref: directOrder.data.mpesaRef || undefined,
          };
        } else {
          const byRef = await dbQueryCollection(
            'orders',
            { filters: [{ field: 'mpesaRef', op: '==', value: receiptInput }], limitCount: 5 },
            null,
            { system: true }
          ).catch(() => []);
          const matchedOrder = byRef.find(
            (o) => o.data?.category === 'subscription' && o.data?.status === 'completed'
          );
          if (matchedOrder) {
            paidOrder = {
              id: matchedOrder.id,
              amount: Number(matchedOrder.data.amount || 0),
              mpesa_ref: matchedOrder.data.mpesaRef || undefined,
            };
          }
        }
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
      const activated = await recordStoreSubscriptionActivation({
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
      await enforceExpiredStoreSubscriptions();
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

    // Store Owner Subscription Packages (Admin-Editable & Dynamically Persisted in Firestore)
    const DEFAULT_SEED_PLANS = [
      {
        id: 'free',
        name: 'Free Store Plan',
        price: 0,
        period: 'per month',
        durationDays: 30,
        features: [
          'Free KSh 0 store activation',
          'Earns 50% (half) of product commission',
          'Custom Store URL link',
          'Direct M-Pesa STK processing',
        ],
        active: true,
        order: 0,
        popular: false,
      },
      {
        id: 'starter',
        name: 'Starter Store',
        price: 1000,
        period: 'per month',
        durationDays: 30,
        features: [
          'Earns 100% full product commission',
          'Custom Store URL link',
          'Up to 25 custom products',
          'Central M-Pesa processing',
        ],
        active: true,
        order: 1,
        popular: false,
      },
      {
        id: 'pro',
        name: 'Professional Store',
        price: 2500,
        period: 'per month',
        durationDays: 30,
        features: [
          'Earns 100% full product commission',
          'Unlimited custom products',
          'Custom Paybill / Till badge',
          'Live daily ledger & sales stats',
        ],
        active: true,
        order: 2,
        popular: true,
      },
      {
        id: 'enterprise',
        name: 'Enterprise Franchise',
        price: 5000,
        period: 'per month',
        durationDays: 30,
        features: [
          'Earns 100% full product commission',
          'Multi-agent team linking',
          'Dedicated carrier routing',
          '24/7 VIP technical account manager',
        ],
        active: true,
        order: 3,
        popular: false,
      },
    ];

    const sortPlansList = (list: any[]) =>
      [...list].sort(
        (a, b) =>
          (Number.isFinite(Number(a?.order)) ? Number(a.order) : 99) -
            (Number.isFinite(Number(b?.order)) ? Number(b.order) : 99) ||
          Number(a?.price ?? 0) - Number(b?.price ?? 0)
      );

    const loadPlansFromDb = async (forceRestoreDefaults = false, authToken: string | null = null) => {
      const existingDocs = await dbQueryCollection(
        'subscription_plans',
        { fetchAll: true },
        authToken
      ).catch(() => [] as Array<{ id: string; data: any }>);

      const seedMeta = await dbGetDoc('site_settings', 'plans_seed_state', authToken).catch(
        () => ({ exists: false, id: 'plans_seed_state', data: null })
      );

      if (forceRestoreDefaults || (existingDocs.length === 0 && !seedMeta.exists && authToken)) {
        for (const plan of DEFAULT_SEED_PLANS) {
          await dbSetDoc(
            'subscription_plans',
            plan.id,
            {
              ...plan,
              createdAt: { __serverTimestamp: true },
              updatedAt: { __serverTimestamp: true },
            },
            true,
            authToken
          );
        }
        await dbSetDoc(
          'site_settings',
          'plans_seed_state',
          { initialized: true, updatedAt: { __serverTimestamp: true } },
          true,
          authToken
        ).catch(() => {});
        const seededDocs = await dbQueryCollection(
          'subscription_plans',
          { fetchAll: true },
          authToken
        ).catch(() => []);
        return sortPlansList(seededDocs.map((d) => ({ ...d.data, id: d.id })));
      }

      if (existingDocs.length > 0 && !seedMeta.exists && authToken) {
        await dbSetDoc(
          'site_settings',
          'plans_seed_state',
          { initialized: true, updatedAt: { __serverTimestamp: true } },
          true,
          authToken
        ).catch(() => {});
      }

      return sortPlansList(existingDocs.map((d) => ({ ...d.data, id: d.id })));
    };

    const syncStoresForUpdatedPlan = async (
      planObj: { id: string; name: string; price: number; durationDays: number },
      previousId: string | null,
      authToken: string | null
    ): Promise<number> => {
      const targetIds = new Set<string>([planObj.id]);
      if (previousId && previousId !== planObj.id) targetIds.add(previousId);

      const allStores = await dbQueryCollection('stores', { fetchAll: true }, authToken).catch(
        () => [] as Array<{ id: string; data: any }>
      );
      let updatedCount = 0;
      for (const st of allStores) {
        const subPlanId = String(st.data?.subscription?.plan || st.data?.subscription?.planId || '').trim();
        if (!subPlanId || !targetIds.has(subPlanId)) continue;
        const nextSub = {
          ...(st.data?.subscription || {}),
          plan: planObj.id,
          planId: planObj.id,
          planName: planObj.name,
          monthlyFee: planObj.price,
          price: planObj.price,
          durationDays: planObj.durationDays,
        };
        await dbUpdateDoc(
          'stores',
          st.id,
          {
            subscription: nextSub,
            updatedAt: { __serverTimestamp: true },
          },
          authToken
        ).catch(() => {});
        updatedCount++;

        const ownerUid = String(st.data?.ownerUid || '').trim();
        if (ownerUid) {
          const isPaid = planObj.price > 0;
          await dbUpdateDoc(
            'store_wallets',
            ownerUid,
            {
              subscriptionPlan: planObj.id,
              subscriptionPlanName: planObj.name,
              subscriptionFee: planObj.price,
              subscriptionTier: isPaid ? 'paid' : 'free',
              commissionSharePercent: isPaid ? 100 : 50,
              updatedAt: { __serverTimestamp: true },
            },
            authToken
          ).catch(() => {});
        }
      }
      return updatedCount;
    };

    if (pathname === '/api/v1/subscription-plans' && req.method === 'GET') {
      const activeOnly = searchParams.get('activeOnly') === 'true';
      let plans = await loadPlansFromDb(false, firebaseToken);
      if (activeOnly) {
        plans = plans.filter((p) => p.active !== false);
      }
      return send(200, {
        success: true,
        count: plans.length,
        plans,
      });
    }

    if (pathname === '/api/v1/admin/subscription-plans/restore-defaults' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users') && !caller.hasPermission('manage_bundles')) {
        return send(403, { success: false, message: 'Administrator privileges required to restore subscription plans.' });
      }
      const plans = await loadPlansFromDb(true, firebaseToken);
      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: 'RESTORE_DEFAULT_SUBSCRIPTION_PLANS',
        targetType: 'subscription_plans',
        targetId: 'defaults',
      });
      return send(200, {
        success: true,
        plans,
        message: 'Default store subscription packages restored.',
      });
    }

    if (
      (pathname === '/api/v1/admin/subscription-plans' ||
        pathname.startsWith('/api/v1/admin/subscription-plans/')) &&
      (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')
    ) {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users') && !caller.hasPermission('manage_bundles')) {
        return send(403, { success: false, message: 'Administrator privileges required to manage subscription plans.' });
      }

      const pathPlanId = pathname.startsWith('/api/v1/admin/subscription-plans/')
        ? decodeURIComponent(pathname.replace('/api/v1/admin/subscription-plans/', '').trim())
        : '';

      if (req.method === 'DELETE') {
        if (!pathPlanId || pathPlanId.includes('/')) {
          return send(400, { success: false, message: 'Valid subscription plan ID is required.' });
        }
        await dbSetDoc(
          'site_settings',
          'plans_seed_state',
          { initialized: true, updatedAt: { __serverTimestamp: true } },
          true,
          firebaseToken
        ).catch(() => {});
        await dbDeleteDoc('subscription_plans', pathPlanId, firebaseToken);
        logAdminActivity({
          actorUid: caller.uid,
          actorEmail: caller.email,
          action: 'DELETE_SUBSCRIPTION_PLAN',
          targetType: 'subscription_plans',
          targetId: pathPlanId,
        });
        const remainingDocs = await dbQueryCollection(
          'subscription_plans',
          { fetchAll: true },
          firebaseToken
        ).catch(() => []);
        const plans = sortPlansList(remainingDocs.map((d) => ({ ...d.data, id: d.id })));
        return send(200, {
          success: true,
          id: pathPlanId,
          plans,
          message: `Subscription plan "${pathPlanId}" permanently deleted.`,
        });
      }

      const body = await parseBody(req);

      if (req.method === 'PATCH') {
        if (!pathPlanId || pathPlanId.includes('/')) {
          return send(400, { success: false, message: 'Valid subscription plan ID is required.' });
        }
        const existingSnap = await dbGetDoc('subscription_plans', pathPlanId, firebaseToken).catch(() => ({
          exists: false,
          id: pathPlanId,
          data: null,
        }));
        if (!existingSnap.exists || !existingSnap.data) {
          return send(404, { success: false, message: 'Subscription plan not found.' });
        }
        const current = existingSnap.data;
        const nextPlan = {
          id: pathPlanId,
          name:
            body?.name !== undefined
              ? validateSafePlainText(body.name, 'Plan Name', { required: true, maxLength: 100 })
              : String(current.name || 'Store Plan'),
          price:
            body?.price !== undefined
              ? Math.max(0, Math.round((Number(body.price) || 0) * 100) / 100)
              : Math.max(0, Number(current.price ?? 0) || 0),
          period:
            body?.period !== undefined
              ? validateSafePlainText(body.period, 'Billing Period', { required: true, maxLength: 60 })
              : String(current.period || 'per month'),
          durationDays:
            body?.durationDays !== undefined
              ? Math.max(1, Math.min(3650, Math.round(Number(body.durationDays) || 30)))
              : Math.max(1, Number(current.durationDays ?? 30) || 30),
          features: Array.isArray(body?.features)
            ? body.features.map((f: any) => String(f || '').trim()).filter(Boolean).slice(0, 20)
            : Array.isArray(current.features)
            ? current.features
            : [],
          active: body?.active !== undefined ? Boolean(body.active) : current.active !== false,
          popular: body?.popular !== undefined ? Boolean(body.popular) : Boolean(current.popular),
          order:
            body?.order !== undefined && Number.isFinite(Number(body.order))
              ? Number(body.order)
              : Number.isFinite(Number(current.order))
              ? Number(current.order)
              : 1,
          updatedAt: { __serverTimestamp: true },
        };
        await dbSetDoc('subscription_plans', pathPlanId, nextPlan, true, firebaseToken);
        await syncStoresForUpdatedPlan(nextPlan, null, firebaseToken).catch(() => 0);
        const allDocs = await dbQueryCollection('subscription_plans', { fetchAll: true }, firebaseToken).catch(
          () => []
        );
        const plans = sortPlansList(allDocs.map((d) => ({ ...d.data, id: d.id })));
        return send(200, {
          success: true,
          plan: nextPlan,
          plans,
          message: `Subscription plan "${nextPlan.name}" updated.`,
        });
      }

      // POST or PUT (Create, Edit, or Rename Plan)
      const originalIdRaw = body?.originalId ? String(body.originalId).trim() : '';
      const rawIdInput = String(body?.id || pathPlanId || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '-')
        .replace(/^-+|-+$/g, '');
      const safeName = validateSafePlainText(body?.name, 'Plan Name', { required: true, maxLength: 100 });
      const fallbackSlug = safeName
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '-')
        .replace(/^-+|-+$/g, '');
      const finalPlanId = rawIdInput || fallbackSlug || `plan_${Date.now()}`;
      const rawPrice = Number(body?.price);
      const safePrice = Number.isFinite(rawPrice) && rawPrice >= 0 ? Math.round(rawPrice * 100) / 100 : 0;
      const safePeriod =
        validateSafePlainText(body?.period || 'per month', 'Billing Period', { required: true, maxLength: 60 }) ||
        'per month';
      const rawDays = Number(body?.durationDays);
      const safeDurationDays = Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(3650, Math.round(rawDays)) : 30;
      const safeFeatures = Array.isArray(body?.features)
        ? body.features.map((f: any) => String(f || '').trim()).filter(Boolean).slice(0, 20)
        : [];
      const safeOrder = Number.isFinite(Number(body?.order)) ? Number(body.order) : 1;

      const cleanPlan = {
        id: finalPlanId,
        name: safeName,
        price: safePrice,
        period: safePeriod,
        durationDays: safeDurationDays,
        features: safeFeatures.length > 0 ? safeFeatures : ['Custom store access'],
        active: body?.active !== false,
        popular: Boolean(body?.popular),
        order: safeOrder,
        updatedAt: { __serverTimestamp: true },
      };

      const existingTarget = await dbGetDoc('subscription_plans', finalPlanId, firebaseToken).catch(() => ({
        exists: false,
      }));
      await dbSetDoc(
        'subscription_plans',
        finalPlanId,
        {
          ...cleanPlan,
          ...(!existingTarget.exists ? { createdAt: { __serverTimestamp: true } } : {}),
        },
        true,
        firebaseToken
      );
      await dbSetDoc(
        'site_settings',
        'plans_seed_state',
        { initialized: true, updatedAt: { __serverTimestamp: true } },
        true,
        firebaseToken
      ).catch(() => {});

      if (originalIdRaw && originalIdRaw !== finalPlanId) {
        await dbDeleteDoc('subscription_plans', originalIdRaw, firebaseToken).catch(() => {});
      }

      const updatedStoresCount = await syncStoresForUpdatedPlan(
        cleanPlan,
        originalIdRaw || null,
        firebaseToken
      ).catch(() => 0);

      logAdminActivity({
        actorUid: caller.uid,
        actorEmail: caller.email,
        action: originalIdRaw ? 'UPDATE_SUBSCRIPTION_PLAN' : 'CREATE_SUBSCRIPTION_PLAN',
        targetType: 'subscription_plans',
        targetId: finalPlanId,
        details: {
          originalId: originalIdRaw || null,
          name: cleanPlan.name,
          price: cleanPlan.price,
          durationDays: cleanPlan.durationDays,
          updatedStoresCount,
        },
      });

      const allDocs = await dbQueryCollection('subscription_plans', { fetchAll: true }, firebaseToken).catch(
        () => []
      );
      const plans = sortPlansList(allDocs.map((d) => ({ ...d.data, id: d.id })));

      return send(200, {
        success: true,
        plan: cleanPlan,
        plans,
        updatedStoresCount,
        message: `Subscription plan "${cleanPlan.name}" saved in Firestore database.`,
      });
    }

    // Public Hardcoded Instalipa Airtime Requirements Endpoint
    if (pathname === '/api/v1/instalipa/defaults' && req.method === 'GET') {
      const cfg = await resolveInstalipaConfig(firebaseToken).catch(() => getEnvInstalipaConfig());
      return send(200, {
        success: true,
        defaults: DEFAULT_INSTALIPA_REQUIREMENTS,
        gatewayReady: Boolean(cfg.enabled && cfg.apiKey),
      });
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
          defaults: DEFAULT_INSTALIPA_REQUIREMENTS,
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
        const rawApiUrl =
          typeof body.apiUrl === 'string' && body.apiUrl.trim()
            ? body.apiUrl.trim()
            : current.apiUrl || DEFAULT_INSTALIPA_REQUIREMENTS.apiUrl;
        const nextApiUrl = assertSafeInstalipaApiUrl(rawApiUrl);
        const nextEnvironment: 'sandbox' | 'production' =
          body.environment === 'sandbox'
            ? 'sandbox'
            : body.environment === 'production'
            ? 'production'
            : current.environment || DEFAULT_INSTALIPA_REQUIREMENTS.environment;
        const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : current.enabled;

        const cleanApiKey = nextApiKey.slice(0, 512);
        const cleanSecretKey = nextSecretKey.slice(0, 512);
        const encryptedDoc = {
          keyId: INSTALIPA_CONFIG_DOC_ID,
          name: DEFAULT_INSTALIPA_REQUIREMENTS.displayName,
          enabled: nextEnabled,
          environment: nextEnvironment,
          apiUrl: nextApiUrl.slice(0, 256),
          apiKey: cleanApiKey ? encryptStoreCredentialSecret(cleanApiKey) : '',
          secretKey: cleanSecretKey ? encryptStoreCredentialSecret(cleanSecretKey) : '',
          accountId: nextAccountId.slice(0, 128),
          updatedBy: (authCheck.user.email || authCheck.user.uid).slice(0, 128),
          updatedAt: { __serverTimestamp: true },
        };

        await dbSetDoc('api_keys', INSTALIPA_CONFIG_DOC_ID, encryptedDoc, false, firebaseToken);
        logAdminActivity({
          actorUid: authCheck.user.uid,
          actorEmail: authCheck.user.email,
          action: 'UPDATE_INSTALIPA_CONFIG',
          targetType: 'api_keys',
          targetId: INSTALIPA_CONFIG_DOC_ID,
          details: { enabled: nextEnabled, environment: nextEnvironment, encrypted: true },
        });
        const cachedCfg: InstalipaRuntimeConfig = {
          keyId: INSTALIPA_CONFIG_DOC_ID,
          name: DEFAULT_INSTALIPA_REQUIREMENTS.displayName,
          enabled: nextEnabled,
          environment: nextEnvironment,
          apiUrl: nextApiUrl.slice(0, 256),
          apiKey: cleanApiKey,
          secretKey: cleanSecretKey,
          accountId: nextAccountId.slice(0, 128),
          updatedBy: encryptedDoc.updatedBy,
          updatedAt: new Date().toISOString(),
        };
        setInstalipaMemoryCache(cachedCfg);

        const retrySummary =
          cachedCfg.enabled && cachedCfg.apiKey
            ? await retryPendingAirtimeOrders(firebaseToken).catch(() => null)
            : null;

        return send(200, {
          success: true,
          message:
            retrySummary && retrySummary.dispatched > 0
              ? `Instalipa secret keys encrypted & saved in Firestore. Auto-dispatched ${retrySummary.dispatched} waiting airtime order(s).`
              : 'Instalipa secret keys encrypted & saved securely in Firestore (Super Admin only).',
          config: buildMaskedInstalipaSummary(cachedCfg),
          defaults: DEFAULT_INSTALIPA_REQUIREMENTS,
          retrySummary,
        });
      }

      return send(405, { success: false, message: 'Method not allowed.' });
    }

    if (pathname === '/api/v1/admin/airtime/retry-pending' && req.method === 'POST') {
      const authCheck = await verifySuperAdminRequest(firebaseToken);
      if (!authCheck.ok) {
        return send(authCheck.status, {
          success: false,
          error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
          message: authCheck.message,
        });
      }
      const retrySummary = await retryPendingAirtimeOrders(firebaseToken);
      logAdminActivity({
        actorUid: authCheck.user.uid,
        actorEmail: authCheck.user.email,
        action: 'RETRY_PENDING_AIRTIME',
        targetType: 'orders',
        targetId: 'airtime_batch',
        details: retrySummary,
      });
      return send(retrySummary.skipped ? 400 : 200, {
        success: !retrySummary.skipped,
        ...retrySummary,
        message: retrySummary.skipped
          ? retrySummary.reason || 'Instalipa gateway keys are not active yet.'
          : retrySummary.attempted === 0
          ? 'No paid airtime orders waiting for dispatch.'
          : `Processed ${retrySummary.attempted} paid airtime order(s): ${retrySummary.dispatched} dispatched, ${retrySummary.failed} failed.`,
      });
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
      return send(200, { success: true, stats: await getAdminDashboardStats() });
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
      await runPendingPaymentExpirySweep();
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
      const body = await parseBody(req);
      await runPendingPaymentExpirySweep();
      const paymentId = decodeURIComponent(
        pathname.replace('/api/v1/admin/payments/', '').replace(/\/reconcile$/, '').trim()
      );
      const mpesaCode = sanitizeMpesaOrderId(body?.mpesaCode);
      if (!mpesaCode) {
        return send(400, { success: false, message: 'Valid M-Pesa transaction code is required for reconciliation.' });
      }
      const paySnap = await dbGetDoc('payments', paymentId, null, { system: true });
      if (!paySnap.exists || !paySnap.data) {
        return send(404, { success: false, message: 'Payment record not found.' });
      }
      const pay = paySnap.data;
      const expiryCheck = await checkPaymentWindowExpiredAfter2Hours({
        paymentId,
        orderId: pay.orderId || null,
        checkoutRequestId: pay.checkoutRequestId || null,
      });
      if (expiryCheck.expired && !expiryCheck.alreadyCompleted) {
        const expMsg = 'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as FAILED).';
        await upsertPaymentRecord({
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
        let storeDocs: Array<{ id: string; data: any }> = [];
        try {
          storeDocs = await dbQueryCollection('stores', { fetchAll: true }, firebaseToken);
        } catch {
          storeDocs = await dbQueryCollection('stores', { fetchAll: true });
        }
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

    // 1c. Strict Three-Tier Backend <-> Firestore Gateway Routes
    const RESTRICTED_DB_AUTH_COLLECTIONS = new Set([
      'admins',
      'deleted_accounts',
      'store_wallets',
      'wallet_transactions',
      'admin_activity_logs',
      'email_logs',
      'store_subscriptions',
      'account_change_requests',
      'notifications',
    ]);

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
        const colLower = collectionName.toLowerCase();
        if (colLower === 'api_keys') {
          return send(403, {
            success: false,
            error: 'Forbidden',
            message: 'Direct database access to api_keys is disabled; use the dedicated credential endpoints.',
          });
        }
        if (RESTRICTED_DB_AUTH_COLLECTIONS.has(colLower)) {
          await requireCaller(firebaseToken);
        }
        if (['orders', 'payments', 'payment_callbacks'].includes(colLower)) {
          await runPendingPaymentExpirySweep();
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
      const colLower = collectionName.toLowerCase();

      if (colLower === 'api_keys') {
        return send(403, {
          success: false,
          error: 'Forbidden',
          message: 'Direct database access to api_keys is disabled; use the dedicated credential endpoints.',
        });
      }
      if (RESTRICTED_DB_AUTH_COLLECTIONS.has(colLower)) {
        await requireCaller(firebaseToken);
      }

      if (req.method === 'GET' && docId) {
        if (['orders', 'payments', 'payment_callbacks'].includes(colLower)) {
          await runPendingPaymentExpirySweep();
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

    // Offers & Packages endpoints (Firestore -> Backend -> Frontend / Admin)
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

      let dbDocs: Array<{ id: string; data: any }> = [];
      try {
        dbDocs = await dbQueryCollection('bundles', { fetchAll: true }, firebaseToken);
      } catch {
        dbDocs = await dbQueryCollection('bundles', { fetchAll: true });
      }
      let filtered = dbDocs.map((d) => ({ id: d.id, ...d.data }));
      filtered.sort((a: any, b: any) => (a.order ?? 99) - (b.order ?? 99));

      if (!includeInactive) {
        filtered = filtered.filter((b: any) => b.active !== false);
      }
      if (storeIdFilter && storeIdFilter !== 'all') {
        if (storeIdFilter.toLowerCase() === 'main') {
          filtered = filtered.filter((b: any) => isMainStoreOffer(b));
        } else {
          let targetStore: { id: string; slug?: string | null } = { id: storeIdFilter, slug: storeIdFilter };
          try {
            const storeSnap = await dbGetDoc('stores', storeIdFilter, firebaseToken).catch(() => ({ exists: false, id: storeIdFilter, data: null }));
            if (storeSnap.exists && storeSnap.data) {
              targetStore = { id: storeSnap.id, slug: storeSnap.data.slug || null };
            } else {
              const allStores = await dbQueryCollection('stores', { fetchAll: true }).catch(() => [] as Array<{ id: string; data: any }>);
              const bySlug = allStores.find(
                (st) =>
                  st.id === storeIdFilter ||
                  String(st.data?.slug || '').toLowerCase() === storeIdFilter.toLowerCase()
              );
              if (bySlug) {
                targetStore = { id: bySlug.id, slug: bySlug.data?.slug || null };
              }
            }
          } catch {}
          filtered = filtered.filter((b: any) => doesOfferBelongToStore(b, targetStore));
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
        message: `Successfully loaded ${filtered.length} telecom offers from Firestore database.`,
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
        storeSlug: body?.storeSlug && body.storeId && body.storeId !== 'main' ? String(body.storeSlug).slice(0, 128) : null,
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
        message: `Offer "${offerPayload.name}" created in Firestore database.`,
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
      const docs = await dbQueryCollection('bundles', { fetchAll: true }, firebaseToken);
      const targets = docs.filter((d) => {
        if (scope === 'all') return true;
        if (scope === 'main') return isMainStoreOffer(d.data);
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
        message: `Deleted ${targets.length} offer(s) from Firestore database.`,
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
      return send(200, { success: true, id: offerId, message: 'Offer updated in Firestore database.' });
    }

    // Admin Users Management Endpoints
    if (pathname === '/api/v1/admin/users/sync-firebase' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        return send(403, { success: false, message: 'Administrator privileges required to sync Firebase Auth users.' });
      }
      const users = await dbQueryCollection('users', {}, firebaseToken).catch(() => []);
      return send(200, {
        success: true,
        ok: true,
        imported: 0,
        updated: 0,
        totalFirebaseUsers: users.length,
        message: 'Firebase users sync automatically to Firestore on sign-in and sign-up.',
      });
    }

    if (pathname === '/api/v1/admin/users' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('approve_users')) {
        return send(403, { success: false, message: 'Administrator privileges required to load system users.' });
      }
      const firebaseSync = null;
      let userDocs: Array<{ id: string; data: any }> = [];
      try {
        userDocs = await dbQueryCollection('users', { limitCount: 2000 }, firebaseToken);
      } catch (err: any) {
        console.warn('[admin/users] Token query on users collection failed, trying fallback read:', err?.message || err);
        try {
          userDocs = await dbQueryCollection('users', { limitCount: 2000 });
        } catch (innerErr) {
          console.error('[admin/users] Fallback read on users collection also failed:', innerErr);
          userDocs = [];
        }
      }

      let storeDocs: Array<{ id: string; data: any }> = [];
      try {
        storeDocs = await dbQueryCollection('stores', {}, firebaseToken);
      } catch {
        try {
          storeDocs = await dbQueryCollection('stores', {});
        } catch {
          storeDocs = [];
        }
      }

      const usersMap = new Map<string, any>();
      for (const d of userDocs) {
        usersMap.set(d.id, { ...d.data, uid: d.id });
      }

      if (caller.uid && !usersMap.has(caller.uid)) {
        usersMap.set(caller.uid, {
          uid: caller.uid,
          email: caller.email || 'omulanyaedward@gmail.com',
          displayName: caller.name || 'Super Admin',
          role: caller.isSuperAdmin ? 'super_admin' : 'admin',
          status: 'approved',
          approvedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
        });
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
      const emailConflict = await checkGlobalEmailConflict(email, {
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
      await upsertAccountLookup({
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
        message: `User "${email}" added to Firestore database.`,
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
        await deleteAllAccountLookupsForUid(uid);
        await dbDeleteDoc('admins', uid, null, { system: true }).catch(() => {});
        await dbSetDoc('deleted_accounts', uid, { uid, deletedAt: { __serverTimestamp: true } }, false, null, { system: true }).catch(() => {});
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
      const prevUserSnap = await dbGetDoc('users', uid, null, { system: true }).catch(() => null);
      const prevEmail = String(prevUserSnap?.data?.email || '').trim().toLowerCase();
      const prevAuthEmail = String(prevUserSnap?.data?.authEmail || '').trim().toLowerCase();
      const nextEmail = updates.email !== undefined ? String(updates.email || '').trim().toLowerCase() : '';

      if (nextEmail && nextEmail.includes('@')) {
        const emailConflict = await checkGlobalEmailConflict(nextEmail, {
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
          await deleteAccountLookup({ type: 'email', value: prevEmail, uid });
        }
        if (prevAuthEmail && nextEmail && prevAuthEmail !== prevEmail && prevAuthEmail !== nextEmail) {
          await deleteAccountLookup({ type: 'email', value: prevAuthEmail, uid });
        }
        await upsertAccountLookup({
          uid,
          email: nextEmail || updates.email,
          authEmail: updates.authEmail || nextEmail || updates.email,
          phone: updates.phone,
        });
        if (nextEmail && prevEmail !== nextEmail) {
          const allStores = await dbQueryCollection('stores', {}, null, { system: true }).catch(() => []);
          const matchedStores = allStores.filter(
            (s) =>
              s.data?.ownerUid === uid ||
              (prevEmail && String(s.data?.ownerEmail || '').trim().toLowerCase() === prevEmail)
          );
          for (const st of matchedStores) {
            const prevContact = String(st.data?.contactEmail || '').trim().toLowerCase();
            await dbUpdateDoc(
              'stores',
              st.id,
              {
                ownerEmail: nextEmail,
                ...(!prevContact || prevContact === prevEmail ? { contactEmail: nextEmail } : {}),
                updatedAt: { __serverTimestamp: true },
              },
              null,
              { system: true }
            ).catch(() => {});
          }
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
      return send(200, { success: true, uid, message: 'User updated in Firestore database.' });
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

    // POST /api/v1/orders - Server calculates authoritative price from Firestore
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
        bundleName: safeBundleName,
        network: safeNetwork,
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
      await enforceExpiredStoreSubscriptions();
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
      await hydrateStoreMpesaConfig(effectiveStoreId);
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

      const isAirtime = resolvedCategory.toLowerCase() === 'airtime';
      const storedAccountReference =
        resolvedPaymentType === 'paybill'
          ? String(safeAccountReference || (isAirtime ? 'Airtime' : safeRecipientPhone)).slice(0, 32)
          : null;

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

      await recordOrderStatusHistory({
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
        message: 'Order persisted in Firestore with server-verified pricing.',
        createdAt: new Date().toISOString(),
      });
    }

    // GET /api/v1/orders/:orderId
    if (pathname.startsWith('/api/v1/orders/') && req.method === 'GET' && !pathname.endsWith('/status')) {
      await runPendingPaymentExpirySweep();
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
        const expiryCheck = await checkPaymentWindowExpiredAfter2Hours({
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
          await upsertPaymentRecord({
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
      if (String(prevStatus || '').toLowerCase() === 'completed' && status !== 'completed') {
        return send(200, {
          success: true,
          orderId,
          status: 'completed',
          ignoredDowngrade: true,
          mpesaRef: existingOrder?.data?.mpesaRef || undefined,
          message: 'Order is already completed and cannot be downgraded.',
        });
      }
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
        await upsertPaymentRecord({
          orderId,
          checkoutRequestId: existingOrder?.data?.checkoutRequestId || null,
          paymentMethod: existingOrder?.data?.paymentMethodType || 'till',
          amount: Number(existingOrder?.data?.amount || 0),
          status: status === 'insufficient_funds' ? 'INSUFFICIENT_FUNDS' : 'FAILED',
          failureReason: failureMessage || null,
        });
      }
      await recordOrderStatusHistory({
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
          const ordData = refreshedOrder.data;
          await applyConfirmedOrderMetricsOnce(ordData, orderId).catch(() => {});
          const isAirtimeOrd =
            String(ordData.category || '').toLowerCase() === 'airtime' ||
            String(ordData.accountReference || '').toLowerCase() === 'airtime';
          if (isAirtimeOrd && ordData.airtimeStatus !== 'dispatched') {
            await dispatchInstalipaAirtimeForOrder({
              orderId,
              checkoutRequestId: ordData.checkoutRequestId || null,
              recipientPhone: String(ordData.recipientPhone || ''),
              payerPhone: String(ordData.payerPhone || ''),
              amount: Number(ordData.amount || 0),
              paidAmount: Number(ordData.amount || 0),
              network: String(ordData.network || ''),
              mpesaRef: String(ordData.mpesaRef || mpesaRef || orderId),
              accountReference: ordData.accountReference ? String(ordData.accountReference) : 'Airtime',
              sourceChannel: 'admin_order_completed',
              firebaseToken,
              forceRetry: ordData.airtimeStatus === 'failed' || ordData.airtimeStatus === 'awaiting_credentials',
            }).catch(() => {});
          }
        }
      }

      return send(200, { success: true, orderId, status });
    }

    // GET /api/v1/mpesa/config
    if (pathname === '/api/v1/mpesa/config' && req.method === 'GET') {
      const storeIdParam = (searchParams.get('storeId') || '').trim() || null;
      await hydrateStoreMpesaConfig(storeIdParam);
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
      await hydrateStoreMpesaConfig(store.id, firebaseToken);
      return send(200, {
        success: true,
        credentials: buildSafeStoreCredentialsSummary(store.id, String(store.data?.name || '')),
      });
    }

    if (pathname === '/api/v1/store/credentials' && req.method === 'PUT') {
      const caller = await requireCaller(firebaseToken);
      const body = await parseBody(req);
      const store = await resolveAuthorizedStoreForCredentials(caller, body?.storeId);
      await hydrateStoreMpesaConfig(store.id, firebaseToken);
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
      const docId = `${STORE_MPESA_CONFIG_DOC_PREFIX}${store.id}`;
      const nowIso = new Date().toISOString();

      if (clearKeys) {
        await dbDeleteDoc('api_keys', docId, firebaseToken, { system: true }).catch(() => {});
        STORE_MPESA_CONFIG_CACHE.set(store.id, { data: null });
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

      await dbSetDoc('api_keys', docId, recordPayload, true, firebaseToken, { system: true });
      STORE_MPESA_CONFIG_CACHE.set(store.id, {
        data: recordPayload,
        updatedAt: nowIso,
        updatedBy: caller.email || caller.uid,
      });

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
      await dbDeleteDoc('api_keys', `${STORE_MPESA_CONFIG_DOC_PREFIX}${store.id}`, firebaseToken, { system: true }).catch(() => {});
      STORE_MPESA_CONFIG_CACHE.set(store.id, { data: null });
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
      await hydrateStoreMpesaConfig(store.id);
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
      await runPendingPaymentExpirySweep();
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
      const body = await parseBody(req);
      await runPendingPaymentExpirySweep();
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
      if (String(ord.status || '').toLowerCase() === 'completed') {
        return send(200, {
          success: true,
          orderId,
          status: 'COMPLETED',
          verified: Boolean(ord.callbackConfirmed),
          mpesaRef: ord.mpesaRef || orderId,
          paymentMethod: ord.paymentMethodType === 'till' ? 'manual_till' : 'manual_paybill',
          paybillNumber: null,
          tillNumber: null,
          accountReference: ord.accountReference || null,
          exactAmount: Number(ord.amount || 0),
          airtimeStatus: ord.airtimeStatus || undefined,
          airtimeDispatchRef: ord.airtimeDispatchRef || undefined,
          airtimeDispatchMessage: ord.airtimeDispatchMessage || undefined,
          instructions: ['Payment for this order is already confirmed.'],
        });
      }
      const requestedMethod: PaymentMode = paymentMethod === 'manual_till' ? 'till' : 'paybill';
      const ordPurchaseType: 'self' | 'other' = ord.purchaseType === 'other' ? 'other' : 'self';
      await hydrateStoreMpesaConfig(ord.storeId);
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
      const isAirtimeOrd = String(ord.category || '').toLowerCase() === 'airtime';
      const requestedAccRef =
        typeof body?.accountReference === 'string' && body.accountReference.trim()
          ? formatAccountReferencePhone(body.accountReference.trim(), isAirtimeOrd ? 'Airtime' : 'PAYBILL')
          : null;
      const defaultAirtimeRef = isAirtimeOrd
        ? ordPurchaseType === 'other' && ord.recipientPhone
          ? formatAccountReferencePhone(`A${String(ord.recipientPhone).replace(/^\+?254/, '0')}`, 'Airtime')
          : 'Airtime'
        : null;
      const uniqueReference =
        effectiveManualMethod === 'manual_till'
          ? null
          : requestedAccRef ||
            (ord.accountReference ? formatAccountReferencePhone(String(ord.accountReference), isAirtimeOrd ? 'Airtime' : 'PAYBILL') : null) ||
            defaultAirtimeRef ||
            `VZ-${orderId.slice(-8).toUpperCase()}`;

      const manualExpiryCheck = await checkPaymentWindowExpiredAfter2Hours({ orderId });
      if (manualExpiryCheck.expired && !manualExpiryCheck.alreadyCompleted) {
        const expiredErr =
          'Payment was not completed within 2 hours and cannot be completed after 2 hours (marked as failed).';
        await upsertPaymentRecord({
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

      const paymentId = await upsertPaymentRecord({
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
        ...(isAirtimeOrd ? { airtimeStatus: ord.airtimeStatus || 'pending', airtimeProvider: 'instalipa' } : {}),
        updatedAt: { __serverTimestamp: true },
      });

      // If the customer supplied their M-Pesa confirmation code, kick off a non-blocking
      // live Paybill/B2C verification cycle (never auto-completes without Safaricom confirmation).
      if (submittedCode) {
        runLivePaybillMonitorCycle(true).catch(() => {});
      }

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
      const body = await parseBody(req);
      await runPendingPaymentExpirySweep();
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

      // Always read authoritative order amount from Firestore if orderId is supplied
      let authoritativeOrder: Record<string, any> | null = null;
      if (orderId) {
        const ordSnap = await dbGetDoc('orders', String(orderId), null, { system: true }).catch(() => null);
        if (ordSnap?.exists && ordSnap.data) {
          authoritativeOrder = ordSnap.data;
        }
        const stkExpiryCheck = await checkPaymentWindowExpiredAfter2Hours({ orderId: String(orderId) });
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
          await upsertPaymentRecord({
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
      const accMatchPre = parseAirtimeAccountMatch(typeof accountReference === 'string' ? accountReference : '');
      const resolvedCategoryPre = String(
        authoritativeOrder?.category ||
          category ||
          (accMatchPre.isAirtimeAccount ? 'airtime' : 'data')
      ).slice(0, 50);

      await hydrateStoreMpesaConfig(effectiveStoreId);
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
        accMatchPre.matchMode === 'account_phone' && accMatchPre.explicitRecipientPhone
          ? accMatchPre.explicitRecipientPhone
          : recipientPhone && String(recipientPhone).trim()
          ? String(recipientPhone).trim()
          : resolvedPurchaseType === 'self'
          ? payerPhone
          : accountReference || payerPhone;

      const explicitAccRefRaw =
        typeof accountReference === 'string' && accountReference.trim()
          ? accountReference.trim()
          : typeof authoritativeOrder?.accountReference === 'string'
          ? authoritativeOrder.accountReference.trim()
          : '';
      const isAirtimePre = resolvedCategoryPre.toLowerCase() === 'airtime';
      if (isAirtimePre) {
        const minKes = DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes;
        const maxKes = DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes;
        if (effectiveAmount < minKes || effectiveAmount > maxKes) {
          const amtErr = `Airtime amount must be between KSh ${minKes} and KSh ${maxKes.toLocaleString()}.`;
          if (orderId) {
            await safeUpdateOrderInDb(String(orderId), {
              status: 'failed',
              paymentStatus: 'FAILED',
              fulfilmentStatus: 'FAILED',
              failureMessage: amtErr.slice(0, 256),
              updatedAt: { __serverTimestamp: true },
            }).catch(() => {});
          }
          return send(400, {
            success: false,
            error: 'Invalid Airtime Amount',
            message: amtErr,
          });
        }
      }
      const publicAccRef =
        resolvedMode === 'paybill'
          ? explicitAccRefRaw
            ? formatAccountReferencePhone(explicitAccRefRaw, isAirtimePre ? 'Airtime' : 'PAYBILL')
            : isAirtimePre
            ? resolvedPurchaseType === 'other' && effectiveRecipient
              ? formatAccountReferencePhone(`A${effectiveRecipient.replace(/^\+?254/, '0')}`, 'Airtime')
              : 'Airtime'
            : formatAccountReferencePhone(effectiveRecipient, 'GIFT')
          : null;
      const darajaAccRef = publicAccRef || 'BuyGoods';
      const accMatchFinal = parseAirtimeAccountMatch(publicAccRef || '');
      const resolvedCategory = String(
        authoritativeOrder?.category || category || (accMatchFinal.isAirtimeAccount ? 'airtime' : 'data')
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

      const txDesc = (bundleName || authoritativeOrder?.bundleName || 'Bundle Pay').substring(0, 13);
      const callbackUrlWithOrder = orderId
        ? `${creds.callbackUrl}${creds.callbackUrl.includes('?') ? '&' : '?'}orderId=${encodeURIComponent(orderId)}`
        : creds.callbackUrl;

      try {
        const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
        const domain = getDarajaDomain(resolvedEnv);
        const { timestamp, password } = getDarajaTimestampAndPassword(creds.businessShortCode, creds.passkey);

        const stkRes = await fetchWithTimeout(
          `https://${domain}/mpesa/stkpush/v1/processrequest`,
          {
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
          },
          15000
        );

        const stkData = await stkRes.json().catch(() => ({}));

        if (stkRes.ok && String(stkData.ResponseCode) === '0' && stkData.CheckoutRequestID) {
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

          await upsertPaymentRecord({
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
      await runPendingPaymentExpirySweep();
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
          const promotedSnap =
            cb.status === 'completed' && canonicalOrderId
              ? await dbGetDoc('orders', canonicalOrderId, null, { system: true }).catch(() => null)
              : null;
          const pd = promotedSnap?.exists ? promotedSnap.data : null;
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
            airtimeStatus: pd?.airtimeStatus ?? cb.airtimeStatus ?? undefined,
            airtimeProvider: pd?.airtimeProvider ?? cb.airtimeProvider ?? undefined,
            airtimeDispatchRef: pd?.airtimeDispatchRef ?? cb.airtimeDispatchRef ?? undefined,
            airtimeDispatchMessage: pd?.airtimeDispatchMessage ?? cb.airtimeDispatchMessage ?? undefined,
            airtimeDispatchedAmount: pd?.airtimeDispatchedAmount ?? cb.airtimeDispatchedAmount ?? undefined,
          });
        }
      }

      const resolvedOrderId =
        queryOrderId ||
        matchedSession?.orderId ||
        (checkoutRequestId ? (await findOrderIdByCheckoutRequestId(checkoutRequestId)) || '' : '');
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
      const queryExpiry = await checkPaymentWindowExpiredAfter2Hours({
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
        await upsertPaymentRecord({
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

      await hydrateStoreMpesaConfig(queryStoreId);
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

          const qRes = await fetchWithTimeout(
            `https://${domain}/mpesa/stkpushquery/v1/query`,
            {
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
            },
            10000
          );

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
            const postQueryExpiry = await checkPaymentWindowExpiredAfter2Hours({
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

            await upsertPaymentRecord({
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

    // POST /api/v1/payments/reconcile - Reconcile pending STK / manual Paybill payments cleanly
    if (pathname === '/api/v1/payments/reconcile' && req.method === 'POST') {
      await runPendingPaymentExpirySweep();
      const body = await parseBody(req);

      const reconcileSingleItem = async (item: {
        orderId?: string;
        checkoutRequestId?: string;
        mode?: 'till' | 'paybill';
        storeId?: string | null;
      }) => {
        const inputOrderId = String(item?.orderId || '').trim();
        const inputCheckoutId = String(item?.checkoutRequestId || '').trim();
        const lookupOrderId = (inputOrderId && MIGRATED_ORDER_IDS.get(inputOrderId)) || inputOrderId;

        if (!lookupOrderId && !inputCheckoutId) {
          return {
            success: false,
            reconciled: false,
            normalizedStatus: 'pending',
            message: 'orderId or checkoutRequestId is required.',
          };
        }

        // 1. Check payment_callbacks first (fastest authoritative confirmation)
        if (inputCheckoutId) {
          const cbSnap = await dbGetDoc('payment_callbacks', inputCheckoutId, null, { system: true }).catch(() => null);
          if (cbSnap?.exists && cbSnap.data?.callbackConfirmed && cbSnap.data?.status && cbSnap.data.status !== 'pending') {
            const cb = cbSnap.data;
            let canonicalOrderId = lookupOrderId || cb.orderId || '';
            if (cb.status === 'completed' && cb.mpesaRef) {
              const syncRes = await syncOrderFromCallbackRecord(canonicalOrderId, inputCheckoutId, firebaseToken).catch(() => null);
              canonicalOrderId = syncRes?.promotedOrderId || sanitizeMpesaOrderId(String(cb.mpesaRef)) || canonicalOrderId;
            }
            const ordSnap = canonicalOrderId
              ? await dbGetDoc('orders', canonicalOrderId, null, { system: true }).catch(() => null)
              : null;
            const od = ordSnap?.exists ? ordSnap.data : null;
            return {
              success: true,
              reconciled: true,
              source: 'callback',
              liveQuery: true,
              callbackConfirmed: true,
              orderId: canonicalOrderId || undefined,
              previousOrderId: inputOrderId || undefined,
              normalizedStatus: String(cb.status),
              status: String(cb.status),
              mpesaRef: cb.mpesaRef || od?.mpesaRef || undefined,
              checkoutRequestId: inputCheckoutId,
              failureMessage: cb.failureMessage || undefined,
              airtimeStatus: od?.airtimeStatus ?? cb.airtimeStatus ?? undefined,
              airtimeProvider: od?.airtimeProvider ?? cb.airtimeProvider ?? undefined,
              airtimeDispatchRef: od?.airtimeDispatchRef ?? cb.airtimeDispatchRef ?? undefined,
              airtimeDispatchMessage: od?.airtimeDispatchMessage ?? cb.airtimeDispatchMessage ?? undefined,
              airtimeDispatchedAmount: od?.airtimeDispatchedAmount ?? cb.airtimeDispatchedAmount ?? undefined,
            };
          }
        }

        // 2. Check existing order document (catches C2B/B2C/manual Paybill confirmations immediately)
        if (lookupOrderId) {
          const ordSnap = await dbGetDoc('orders', lookupOrderId, null, { system: true }).catch(() => null);
          if (ordSnap?.exists && ordSnap.data) {
            const od = ordSnap.data;
            const st = String(od.status || 'pending').toLowerCase();
            if (st === 'completed' || st === 'failed' || st === 'cancelled' || st === 'insufficient_funds') {
              return {
                success: true,
                reconciled: true,
                source: 'order',
                liveQuery: true,
                callbackConfirmed: Boolean(od.callbackConfirmed),
                orderId: ordSnap.id,
                previousOrderId: inputOrderId !== ordSnap.id ? inputOrderId : undefined,
                normalizedStatus: st,
                status: st,
                mpesaRef: od.mpesaRef || undefined,
                checkoutRequestId: od.checkoutRequestId || inputCheckoutId || undefined,
                failureMessage: od.failureMessage || undefined,
                airtimeStatus: od.airtimeStatus ?? undefined,
                airtimeProvider: od.airtimeProvider ?? undefined,
                airtimeDispatchRef: od.airtimeDispatchRef ?? undefined,
                airtimeDispatchMessage: od.airtimeDispatchMessage ?? undefined,
                airtimeDispatchedAmount: od.airtimeDispatchedAmount ?? undefined,
              };
            }
          }
        }

        // 3. No checkoutRequestId -> manual Paybill/Till: trigger live C2B/B2C check
        if (!inputCheckoutId) {
          await runLivePaybillMonitorCycle(true).catch(() => {});
          const refreshedId = (inputOrderId && MIGRATED_ORDER_IDS.get(inputOrderId)) || lookupOrderId;
          const afterSnap = refreshedId
            ? await dbGetDoc('orders', refreshedId, null, { system: true }).catch(() => null)
            : null;
          if (afterSnap?.exists && afterSnap.data) {
            const od = afterSnap.data;
            const st = String(od.status || 'pending').toLowerCase();
            return {
              success: true,
              reconciled: st === 'completed',
              source: 'paybill_monitor',
              liveQuery: true,
              callbackConfirmed: Boolean(od.callbackConfirmed),
              orderId: afterSnap.id,
              normalizedStatus: st,
              status: st,
              mpesaRef: od.mpesaRef || undefined,
              failureMessage: od.failureMessage || undefined,
              airtimeStatus: od.airtimeStatus ?? undefined,
              airtimeProvider: od.airtimeProvider ?? undefined,
              airtimeDispatchRef: od.airtimeDispatchRef ?? undefined,
              airtimeDispatchMessage: od.airtimeDispatchMessage ?? undefined,
              airtimeDispatchedAmount: od.airtimeDispatchedAmount ?? undefined,
              message: st === 'completed' ? 'Payment confirmed.' : 'Still awaiting Safaricom confirmation.',
            };
          }
          return {
            success: true,
            reconciled: false,
            source: 'paybill_monitor',
            liveQuery: true,
            normalizedStatus: 'pending',
            message: 'Still awaiting Safaricom confirmation.',
          };
        }

        // 4. Query Daraja STK Push status directly if we have a checkoutRequestId
        let ordStoreId: string | null = item?.storeId || null;
        let ordPurchaseType: 'self' | 'other' = item?.mode === 'paybill' ? 'other' : 'self';
        let ordCategory: string | null = null;
        if (lookupOrderId) {
          const ordSnap = await dbGetDoc('orders', lookupOrderId, null, { system: true }).catch(() => null);
          if (ordSnap?.exists && ordSnap.data) {
            ordStoreId = ordStoreId || ordSnap.data.storeId || null;
            if (ordSnap.data.purchaseType === 'other' || ordSnap.data.purchaseType === 'self') {
              ordPurchaseType = ordSnap.data.purchaseType;
            }
            if (ordSnap.data.category) ordCategory = String(ordSnap.data.category);
          }
        }
        const mode: PaymentMode = item?.mode === 'till' ? 'till' : 'paybill';
        await hydrateStoreMpesaConfig(ordStoreId);
        const resolvedCreds = resolveMpesaCredentialsForStore({
          storeId: ordStoreId,
          purchaseType: ordPurchaseType,
          requestedMode: mode,
          category: ordCategory,
          hostHeader,
        });
        const creds = resolvedCreds.blocked ? resolveMpesaCredentials(mode, hostHeader) : resolvedCreds;
        if (!creds.hasLiveCredentials) {
          return {
            success: true,
            reconciled: false,
            liveQuery: false,
            normalizedStatus: 'pending',
            checkoutRequestId: inputCheckoutId,
            orderId: lookupOrderId || undefined,
            message: 'Daraja credentials not configured for live query.',
          };
        }

        try {
          const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
          const domain = getDarajaDomain(resolvedEnv);
          const { timestamp, password } = getDarajaTimestampAndPassword(creds.businessShortCode, creds.passkey);
          const qRes = await fetchWithTimeout(
            `https://${domain}/mpesa/stkpushquery/v1/query`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                BusinessShortCode: creds.businessShortCode,
                Password: password,
                Timestamp: timestamp,
                CheckoutRequestID: inputCheckoutId,
              }),
            },
            10000
          );
          const qData = await qRes.json().catch(() => ({}));
          const rawCode = qData.ResultCode;
          const rawDesc = String(qData.ResultDesc || qData.errorMessage || '').trim();
          const descLower = rawDesc.toLowerCase();

          let normalizedStatus: 'pending' | 'completed' | 'cancelled' | 'insufficient_funds' | 'failed' = 'pending';
          let failureMessage = '';
          let callbackConfirmed = false;
          let mpesaRef = '';

          if (
            !qRes.ok ||
            Boolean(qData.errorCode) ||
            rawCode === undefined ||
            rawCode === null ||
            String(rawCode).trim() === '' ||
            rawCode === '4999' ||
            rawCode === 4999 ||
            descLower.includes('processing') ||
            descLower.includes('pending')
          ) {
            normalizedStatus = 'pending';
          } else if (rawCode === '0' || rawCode === 0) {
            const latestCb = await dbGetDoc('payment_callbacks', inputCheckoutId, null, { system: true }).catch(() => null);
            if (latestCb?.exists && latestCb.data?.callbackConfirmed && latestCb.data?.status === 'completed' && latestCb.data?.mpesaRef) {
              normalizedStatus = 'completed';
              callbackConfirmed = true;
              mpesaRef = String(latestCb.data.mpesaRef);
            } else {
              normalizedStatus = 'pending';
            }
          } else if (rawCode === '1032' || rawCode === 1032) {
            normalizedStatus = 'cancelled';
            failureMessage = rawDesc || 'Payment has been cancelled by subscriber.';
          } else if (rawCode === '1' || rawCode === 1 || descLower.includes('insufficient')) {
            normalizedStatus = 'insufficient_funds';
            failureMessage = rawDesc || 'Insufficient funds in M-Pesa account.';
          } else {
            normalizedStatus = 'failed';
            failureMessage = rawDesc || `Payment failed (Safaricom code ${rawCode}).`;
          }

          if (normalizedStatus === 'cancelled' || normalizedStatus === 'insufficient_funds' || normalizedStatus === 'failed') {
            await dbSetDoc(
              'payment_callbacks',
              inputCheckoutId,
              {
                checkoutRequestId: inputCheckoutId,
                ...(lookupOrderId ? { orderId: lookupOrderId } : {}),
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
            if (lookupOrderId) {
              await safeUpdateOrderInDb(lookupOrderId, {
                status: normalizedStatus,
                paymentStatus: normalizedStatus === 'cancelled' ? 'CANCELLED' : 'FAILED',
                fulfilmentStatus: 'FAILED',
                failureMessage: failureMessage.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              }).catch(() => {});
            }
          }

          let finalOrderId = lookupOrderId || undefined;
          let pd: Record<string, any> | null = null;
          if (normalizedStatus === 'completed' && lookupOrderId) {
            const syncRes = await syncOrderFromCallbackRecord(lookupOrderId, inputCheckoutId, firebaseToken).catch(() => null);
            finalOrderId = syncRes?.promotedOrderId || (mpesaRef ? sanitizeMpesaOrderId(mpesaRef) : undefined) || lookupOrderId;
            const promotedSnap = finalOrderId
              ? await dbGetDoc('orders', finalOrderId, null, { system: true }).catch(() => null)
              : null;
            pd = promotedSnap?.exists ? promotedSnap.data : null;
          }

          return {
            success: true,
            reconciled: normalizedStatus !== 'pending',
            source: 'daraja_query',
            liveQuery: true,
            callbackConfirmed,
            orderId: finalOrderId,
            normalizedStatus,
            status: normalizedStatus,
            mpesaRef: mpesaRef || undefined,
            checkoutRequestId: inputCheckoutId,
            failureMessage: failureMessage || undefined,
            airtimeStatus: pd?.airtimeStatus ?? undefined,
            airtimeProvider: pd?.airtimeProvider ?? undefined,
            airtimeDispatchRef: pd?.airtimeDispatchRef ?? undefined,
            airtimeDispatchMessage: pd?.airtimeDispatchMessage ?? undefined,
            airtimeDispatchedAmount: pd?.airtimeDispatchedAmount ?? undefined,
          };
        } catch (err: any) {
          return {
            success: true,
            reconciled: false,
            liveQuery: false,
            normalizedStatus: 'pending',
            orderId: lookupOrderId || undefined,
            checkoutRequestId: inputCheckoutId,
            message: err?.message || 'Unable to query Safaricom right now.',
          };
        }
      };

      if (Array.isArray(body?.items)) {
        const items = body.items.slice(0, 10);
        const results = await Promise.all(items.map((it: any) => reconcileSingleItem(it)));
        return send(200, { success: true, results });
      }

      const single = await reconcileSingleItem({
        orderId: body?.orderId,
        checkoutRequestId: body?.checkoutRequestId,
        mode: body?.mode === 'till' ? 'till' : 'paybill',
        storeId: body?.storeId || null,
      });
      return send(200, single);
    }

    // GET /api/v1/payments/status/:orderId
    if (pathname.startsWith('/api/v1/payments/status/')) {
      await runPendingPaymentExpirySweep();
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

            const statusExpiry = await checkPaymentWindowExpiredAfter2Hours({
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
              await upsertPaymentRecord({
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
          await upsertPaymentRecord({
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
      const callbackData = await parseBody(req);
      await runPendingPaymentExpirySweep();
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
          resolvedOrderId = await findOrderIdByCheckoutRequestId(checkoutId);
        }

        const existingOrderSnap = resolvedOrderId
          ? await dbGetDoc('orders', resolvedOrderId, null, { system: true }).catch(() => null)
          : null;
        const expectedAmount = Number(existingOrderSnap?.data?.amount ?? existingCbData?.amount ?? 0);
        const paidAmountNum = paidAmountRaw !== undefined && paidAmountRaw !== null ? Number(paidAmountRaw) : null;

        const cbExpiryCheck = await checkPaymentWindowExpiredAfter2Hours({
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
          await upsertPaymentRecord({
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

            await recordOrderStatusHistory({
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

      if (!stkCallback && (callbackData?.TransID || callbackData?.transId) && (callbackData?.BillRefNumber || callbackData?.billreference || callbackData?.BusinessShortCode)) {
        const c2bOutcome = await processIncomingPaybillC2BPayment(callbackData, {
          source: 'c2b_webhook',
        });
        return send(200, {
          ResultCode: 0,
          ResultDesc: c2bOutcome.message || 'C2B confirmation processed successfully.',
        });
      }

      return send(200, {
        ResultCode: 0,
        ResultDesc: 'Callback received and processed successfully by Vidziko',
      });
    }

    // POST /api/v1/payments/c2b/validation - Safaricom Daraja C2B Paybill Validation URL
    if (pathname === '/api/v1/payments/c2b/validation' && req.method === 'POST') {
      const c2bData = await parseBody(req);
      const transAmount = Number(c2bData?.TransAmount ?? c2bData?.amount ?? 0);
      const parsedAcc = parseAirtimeAccountMatch(
        c2bData?.BillRefNumber || c2bData?.billreference || c2bData?.AccountReference || ''
      );
      if (!Number.isFinite(transAmount) || transAmount <= 0) {
        return send(200, {
          ResultCode: 'C2B00013',
          ResultDesc: 'Rejected: Invalid payment amount.',
        });
      }
      if (
        parsedAcc.isAirtimeAccount &&
        (transAmount < DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes ||
          transAmount > DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes)
      ) {
        return send(200, {
          ResultCode: 'C2B00013',
          ResultDesc: `Rejected: Airtime amount must be between KSh ${DEFAULT_INSTALIPA_REQUIREMENTS.minAmountKes} and KSh ${DEFAULT_INSTALIPA_REQUIREMENTS.maxAmountKes}.`,
        });
      }
      if (searchParams.get('preview') === '1') {
        const payerPreview = formatMpesaPhone(String(c2bData?.MSISDN || c2bData?.msisdn || ''));
        return send(200, {
          ResultCode: '0',
          ResultDesc: 'Accepted',
          airtimeMatched: parsedAcc.isAirtimeAccount,
          matchMode: parsedAcc.matchMode,
          awardRecipientPhone:
            parsedAcc.matchMode === 'account_phone' && parsedAcc.explicitRecipientPhone
              ? parsedAcc.explicitRecipientPhone
              : /^254(?:7|1)\d{8}$/.test(payerPreview)
              ? payerPreview
              : null,
        });
      }
      return send(200, {
        ResultCode: '0',
        ResultDesc: 'Accepted',
      });
    }

    // POST /api/v1/payments/c2b/confirmation - Safaricom Daraja C2B Paybill Confirmation Webhook (SIM Toolkit)
    if (pathname === '/api/v1/payments/c2b/confirmation' && req.method === 'POST') {
      const c2bData = await parseBody(req);
      const outcome = await processIncomingPaybillC2BPayment(c2bData, {
        source: 'c2b_webhook',
      });
      return send(200, {
        ResultCode: 0,
        ResultDesc: outcome.message || 'C2B confirmation accepted.',
        txId: outcome.txId || undefined,
        orderId: outcome.orderId || undefined,
        recipientPhone: outcome.recipientPhone || undefined,
        matchMode: outcome.matchMode || undefined,
        airtimeStatus: outcome.airtimeStatus || undefined,
      });
    }

    // POST /api/v1/payments/b2c/result - Safaricom Daraja B2C & TransactionStatus ResultURL Webhook
    if (pathname === '/api/v1/payments/b2c/result' && req.method === 'POST') {
      const b2cData = await parseBody(req);
      const outcome = await processIncomingB2CResultWebhook(b2cData);
      return send(200, {
        ResultCode: 0,
        ResultDesc: outcome.message || 'B2C result accepted.',
        txId: outcome.txId || undefined,
        orderId: outcome.orderId || undefined,
        airtimeStatus: outcome.airtimeStatus || undefined,
      });
    }

    // POST /api/v1/payments/b2c/timeout - Safaricom Daraja B2C QueueTimeOutURL Webhook
    if (pathname === '/api/v1/payments/b2c/timeout' && req.method === 'POST') {
      const timeoutBody = await parseBody(req).catch(() => ({}));
      PAYBILL_LIVE_MONITOR_STATE.lastB2cCheckAt = new Date().toISOString();
      PAYBILL_LIVE_MONITOR_STATE.b2cLiveStatus =
        String(timeoutBody?.Result?.ResultDesc || 'B2C timeout callback acknowledged (auto-retrying on next 10s cycle).').slice(0, 180);
      return send(200, {
        ResultCode: 0,
        ResultDesc: 'B2C timeout acknowledged.',
      });
    }

    // POST /api/v1/instalipa/callback - Optional async Instalipa airtime delivery webhook
    if (pathname === '/api/v1/instalipa/callback' && req.method === 'POST') {
      const cb = await parseBody(req);
      const candidateOrderId = sanitizeMpesaOrderId(
        cb?.external_reference || cb?.metadata?.orderId || cb?.reference || cb?.mpesa_receipt || cb?.transaction_ref || ''
      );
      if (candidateOrderId) {
        const ordSnap = await dbGetDoc('orders', candidateOrderId, null, { system: true }).catch(() => null);
        if (ordSnap?.exists && ordSnap.data) {
          const stLower = String(cb?.status || cb?.state || '').trim().toLowerCase();
          const isFailed =
            cb?.success === false ||
            ['failed', 'fail', 'error', 'declined', 'rejected', 'cancelled'].includes(stLower);
          const isSuccess =
            cb?.success === true ||
            ['success', 'successful', 'completed', 'delivered', 'dispatched', 'sent'].includes(stLower);
          if (isSuccess || isFailed) {
            const nextStatus = isSuccess ? 'dispatched' : 'failed';
            const dispatchRef = String(
              cb?.transactionId || cb?.transaction_id || cb?.reference || ordSnap.data.airtimeDispatchRef || candidateOrderId
            ).slice(0, 128);
            const msg = String(
              cb?.message || cb?.responseDescription || (isSuccess ? 'Instalipa confirmed airtime delivery.' : 'Instalipa reported airtime delivery failure.')
            ).slice(0, 256);
            if (nextStatus === 'dispatched') {
              PENDING_AIRTIME_ORDER_IDS.delete(candidateOrderId);
            }
            await safeUpdateOrderInDb(candidateOrderId, {
              airtimeStatus: nextStatus,
              airtimeDispatchRef: dispatchRef || null,
              airtimeDispatchMessage: msg,
              fulfilmentStatus: nextStatus === 'dispatched' ? 'FULFILLED' : 'FAILED',
              updatedAt: { __serverTimestamp: true },
            }).catch(() => {});
          }
        }
      }
      return send(200, { success: true, received: true });
    }

    // GET /api/v1/admin/mpesa/paybill-monitor - Live Paybill Key Reader & SIM Toolkit Monitor Status
    if (pathname === '/api/v1/admin/mpesa/paybill-monitor' && req.method === 'GET') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('view_analytics') && !caller.hasPermission('manage_orders')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      return send(200, {
        success: true,
        monitor: getLivePaybillMonitorSnapshot(hostHeader),
      });
    }

    // POST /api/v1/admin/mpesa/paybill-monitor/poll - Trigger immediate live Paybill scan
    if (pathname === '/api/v1/admin/mpesa/paybill-monitor/poll' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      const resPoll = await runLivePaybillMonitorCycle(true);
      return send(200, {
        success: true,
        scannedTransactions: resPoll.scannedTransactions,
        awardedCount: resPoll.awardedCount,
        errors: resPoll.errors,
        monitor: resPoll.snapshot,
        message:
          resPoll.awardedCount > 0
            ? `Scanned ${resPoll.scannedTransactions} Paybill transaction(s) and awarded airtime to ${resPoll.awardedCount} SIM Toolkit payment(s).`
            : `Scanned ${resPoll.scannedTransactions} Paybill transaction(s). ${resPoll.snapshot.pullApiMessage}`,
      });
    }

    // POST /api/v1/admin/mpesa/c2b-register - Register C2B Validation & Confirmation URLs on live Paybill keys
    if (pathname === '/api/v1/admin/mpesa/c2b-register' && req.method === 'POST') {
      const caller = await requireCaller(firebaseToken);
      if (!caller.isAdmin && !caller.hasPermission('manage_orders')) {
        return send(403, { success: false, message: 'Administrator privileges required.' });
      }
      const paybillCreds = resolveMpesaCredentials('paybill', hostHeader);
      if (!paybillCreds.hasLiveCredentials) {
        return send(503, {
          success: false,
          message: `Paybill credentials missing (${paybillCreds.missingEnvKeys.join(', ') || 'consumer_key, consumer_secret_key, short_code'}).`,
        });
      }
      if (!paybillCreds.hasValidCallbackUrl) {
        return send(400, {
          success: false,
          message: 'A public HTTPS mpesa_callback_url (or hosted HTTPS origin) is required to register Safaricom C2B webhooks.',
        });
      }
      const originBase = paybillCreds.callbackUrl.replace(/\/api\/v1\/payments\/callback.*$/i, '');
      const confirmationUrl = `${originBase}/api/v1/payments/c2b/confirmation`;
      const validationUrl = `${originBase}/api/v1/payments/c2b/validation`;

      const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(paybillCreds);
      const domain = getDarajaDomain(resolvedEnv);
      const regBody = JSON.stringify({
        ShortCode: paybillCreds.paybillNumber,
        ResponseType: 'Completed',
        ConfirmationURL: confirmationUrl,
        ValidationURL: validationUrl,
      });

      let regRes = await fetch(`https://${domain}/mpesa/c2b/v2/registerurl`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: regBody,
      });
      let regData = (await regRes.json().catch(() => ({}))) as Record<string, any>;
      if (!regRes.ok) {
        regRes = await fetch(`https://${domain}/mpesa/c2b/v1/registerurl`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: regBody,
        });
        regData = (await regRes.json().catch(() => ({}))) as Record<string, any>;
      }

      if (!regRes.ok || (regData?.ResponseCode && regData.ResponseCode !== '0' && regData.ResponseCode !== '00000000')) {
        return send(400, {
          success: false,
          environment: resolvedEnv,
          shortCode: paybillCreds.paybillNumber,
          confirmationUrl,
          validationUrl,
          message: regData?.ResponseDescription || regData?.errorMessage || `Safaricom rejected C2B URL registration (HTTP ${regRes.status}).`,
        });
      }

      const activePaybillShortcode = String(paybillCreds.paybillNumber || paybillCreds.businessShortCode || DEFAULT_PAYBILL_NUMBER);
      if (!PAYBILL_LIVE_MONITOR_STATE.c2bRegisteredShortcodes.includes(activePaybillShortcode)) {
        PAYBILL_LIVE_MONITOR_STATE.c2bRegisteredShortcodes.push(activePaybillShortcode);
      }
      return send(200, {
        success: true,
        environment: resolvedEnv,
        shortCode: activePaybillShortcode,
        confirmationUrl,
        validationUrl,
        message: regData?.ResponseDescription || `C2B Validation & Confirmation URLs registered for Paybill ${paybillCreds.paybillNumber} (${resolvedEnv}).`,
      });
    }

    // GET /api/v1/payments/:id (Single payment record lookup for owner/admin)
    if (pathname.startsWith('/api/v1/payments/') && req.method === 'GET') {
      await runPendingPaymentExpirySweep();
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
