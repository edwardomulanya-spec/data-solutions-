import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { App } from 'firebase-admin/app';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { fsDeleteDoc, fsGetDoc, fsRunQuery, fsSetDoc } from './firestoreRest.js';

export interface FirebasePublicConfig {
  apiKey: string;
  authDomain?: string;
  projectId: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
}

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  picture?: string;
  signInProvider?: string;
  verifiedViaFirebase?: boolean;
}

export const SUPER_ADMIN_UIDS = new Set(['fgCRw7s42WVIbOQ7p2GnJTbrVHe2']);
export const SUPER_ADMIN_EMAILS = new Set(['omulanyaedward@gmail.com', 'edwardomulanya@gmail.com']);

let cachedConfig: FirebasePublicConfig | null = null;
let cachedAdminApp: App | null = null;
let cachedSessionSecret: string | null = null;

const TOKEN_CACHE = new Map<string, { user: VerifiedFirebaseUser; expiresAt: number }>();

function readEnvAnyCase(keys: string[]): string {
  for (const key of keys) {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v.trim() !== '') {
        return v.trim();
      }
    }
  }
  return '';
}

export function loadFirebasePublicConfig(): FirebasePublicConfig {
  if (cachedConfig) return cachedConfig;

  const envProjectId = readEnvAnyCase(['firebase_project_id', 'vite_firebase_project_id']);
  const envApiKey = readEnvAnyCase(['firebase_api_key', 'vite_firebase_api_key']);
  const envDatabaseId = readEnvAnyCase(['firebase_database_id', 'firestore_database_id', 'vite_firestore_database_id']);

  const candidates: string[] = [];
  const addParentChain = (startDir: string) => {
    let dir = path.resolve(startDir);
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(dir, 'firebase-applet-config.json'));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };

  addParentChain(process.cwd());
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    addParentChain(currentDir);
  } catch {
    // Ignore when import.meta.url is unavailable
  }

  for (const filePath of new Set(candidates)) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<FirebasePublicConfig>;
        if (parsed.projectId && parsed.projectId !== 'remixed-project-id') {
          cachedConfig = {
            apiKey: envApiKey || parsed.apiKey || '',
            authDomain: parsed.authDomain,
            projectId: envProjectId || parsed.projectId,
            firestoreDatabaseId: envDatabaseId || parsed.firestoreDatabaseId,
            storageBucket: parsed.storageBucket,
            messagingSenderId: parsed.messagingSenderId,
            appId: parsed.appId,
          };
          return cachedConfig;
        }
      }
    } catch {
      // Continue to next candidate
    }
  }

  if (envProjectId) {
    cachedConfig = {
      apiKey: envApiKey,
      projectId: envProjectId,
      firestoreDatabaseId: envDatabaseId,
    };
    return cachedConfig;
  }

  throw new Error('firebase-applet-config.json not found for Firebase Authentication verification.');
}

async function getFirebaseAdminApp(): Promise<App> {
  if (cachedAdminApp) return cachedAdminApp;
  const cfg = loadFirebasePublicConfig();
  const { getApp, getApps, initializeApp } = await import('firebase-admin/app');
  if (getApps().length > 0) {
    cachedAdminApp = getApp();
    return cachedAdminApp;
  }
  // Initialize with projectId only so verifyIdToken works without IAM credentials on Starter Tier
  cachedAdminApp = initializeApp({ projectId: cfg.projectId });
  return cachedAdminApp;
}

function getActionTokenSecret(): string {
  const envSecret = readEnvAnyCase(['session_secret']);
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  if (!cachedSessionSecret) {
    cachedSessionSecret = crypto.randomBytes(48).toString('hex');
  }
  return cachedSessionSecret;
}

export function issueSignedActionToken(
  purpose: string,
  claims: Record<string, any>,
  ttlSeconds = 600
): string {
  const secret = getActionTokenSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    p: String(purpose),
    ...claims,
    iat: nowSec,
    exp: nowSec + Math.max(60, ttlSeconds),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`vzka1.${encoded}`).digest('base64url');
  return `vzka1.${encoded}.${sig}`;
}

export function verifySignedActionToken(
  token: string,
  expectedPurpose: string
): Record<string, any> | null {
  const clean = String(token || '').trim();
  const parts = clean.split('.');
  if (parts.length !== 3 || parts[0] !== 'vzka1') return null;
  const [, encoded, sig] = parts;
  try {
    const secret = getActionTokenSecret();
    const expectedSig = crypto.createHmac('sha256', secret).update(`vzka1.${encoded}`).digest('base64url');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload || payload.p !== expectedPurpose || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 24);
}

function createAuthError(message: string, code = 'unauthenticated'): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export function isSuperAdminTokenUser(user: { uid?: string; email?: string; emailVerified?: boolean } | null | undefined): boolean {
  if (!user) return false;
  if (user.uid && SUPER_ADMIN_UIDS.has(user.uid)) return true;
  const cleanEmail = String(user.email || '').trim().toLowerCase();
  if (!cleanEmail) return false;
  return Boolean(SUPER_ADMIN_EMAILS.has(cleanEmail) && user.emailVerified !== false);
}

async function verifyIdTokenViaIdentityToolkit(idToken: string): Promise<VerifiedFirebaseUser | null> {
  let apiKey = '';
  try {
    apiKey = loadFirebasePublicConfig().apiKey;
  } catch {
    apiKey = readEnvAnyCase(['firebase_api_key', 'vite_firebase_api_key']);
  }
  if (!apiKey) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data: any = await res.json().catch(() => null);
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    if (!user?.localId || user.disabled === true) return null;

    let providerId: string | undefined;
    try {
      const payloadSegment = idToken.split('.')[1];
      if (payloadSegment) {
        const claims = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
        providerId = claims?.firebase?.sign_in_provider;
      }
    } catch {
      // Ignore payload decode issues
    }

    return {
      uid: String(user.localId),
      email: typeof user.email === 'string' ? user.email : undefined,
      emailVerified: Boolean(user.emailVerified),
      name: typeof user.displayName === 'string' ? user.displayName : undefined,
      picture: typeof user.photoUrl === 'string' ? user.photoUrl : undefined,
      signInProvider:
        providerId ||
        (Array.isArray(user.providerUserInfo) && user.providerUserInfo[0]?.providerId) ||
        undefined,
      verifiedViaFirebase: true,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies a Firebase Auth ID token using firebase-admin/auth verifyIdToken (requires no IAM),
 * with authoritative Identity Toolkit accounts:lookup fallback for cert-rotation or clock-skew edge cases.
 */
export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  const clean = (idToken || '').trim();
  if (!clean || clean.split('.').length !== 3) {
    throw createAuthError('Invalid authentication token.', 'unauthenticated');
  }

  const key = hashToken(clean);
  const cached = TOKEN_CACHE.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  try {
    const [app, { getAuth }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/auth'),
    ]);
    const decoded: DecodedIdToken = await getAuth(app).verifyIdToken(clean);
    const verified: VerifiedFirebaseUser = {
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: Boolean(decoded.email_verified),
      name: typeof decoded.name === 'string' ? decoded.name : undefined,
      picture: typeof decoded.picture === 'string' ? decoded.picture : undefined,
      signInProvider: decoded.firebase?.sign_in_provider,
      verifiedViaFirebase: true,
    };

    const tokenExpMs = typeof decoded.exp === 'number' ? decoded.exp * 1000 : Date.now() + 60_000;
    const cacheUntil = Math.min(tokenExpMs - 5_000, Date.now() + 180_000);
    if (cacheUntil > Date.now()) {
      TOKEN_CACHE.set(key, { user: verified, expiresAt: cacheUntil });
      if (TOKEN_CACHE.size > 5000) {
        const oldestKey = TOKEN_CACHE.keys().next().value;
        if (oldestKey) TOKEN_CACHE.delete(oldestKey);
      }
    }

    return verified;
  } catch (err: any) {
    TOKEN_CACHE.delete(key);
    const fallbackUser = await verifyIdTokenViaIdentityToolkit(clean);
    if (fallbackUser) {
      TOKEN_CACHE.set(key, { user: fallbackUser, expiresAt: Date.now() + 60_000 });
      return fallbackUser;
    }

    const code = String(err?.code || '');
    console.warn('[AuthVerifier] verifyIdToken failed:', code || 'unknown', err?.message || '');
    if (code === 'auth/id-token-expired') {
      throw createAuthError('Authentication session expired. Please sign in again.', 'unauthenticated');
    }
    throw createAuthError('Authentication session expired or invalid. Please sign in again.', 'unauthenticated');
  }
}

export function normalizePhoneNumber(phone?: string | null): string {
  const raw = String(phone || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && (digits.length === 10 || digits.length === 9)) {
    digits = '254' + digits.slice(1);
  } else if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length === 9) {
    digits = '254' + digits;
  } else if (digits.startsWith('2540') && digits.length === 13) {
    digits = '254' + digits.slice(4);
  }
  return digits;
}

export function buildLookupDocId(type: 'email' | 'phone', value: string): string {
  const normalized = type === 'email' ? String(value || '').trim().toLowerCase() : normalizePhoneNumber(value);
  const hash = crypto.createHash('sha256').update(`${type}:${normalized}`).digest('hex');
  return `${type}_${hash}`;
}

export async function upsertAccountLookup(params: {
  uid: string;
  email?: string | null;
  authEmail?: string | null;
  phone?: string | null;
  bearerToken?: string | null;
}): Promise<void> {
  const uid = String(params.uid || '').trim();
  if (!uid) return;
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  const cleanAuthEmail = String(params.authEmail || cleanEmail).trim().toLowerCase();
  const cleanPhone = normalizePhoneNumber(params.phone);
  const tsObj = { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 };

  if (cleanEmail && cleanEmail.includes('@')) {
    const emailDocId = buildLookupDocId('email', cleanEmail);
    await fsSetDoc(
      'account_lookups',
      emailDocId,
      {
        type: 'email',
        uid,
        authEmail: cleanAuthEmail || cleanEmail,
        active: true,
        updatedAt: tsObj,
      },
      true,
      params.bearerToken
    ).catch(() => {});
  }

  if (cleanPhone) {
    const phoneDocId = buildLookupDocId('phone', cleanPhone);
    await fsSetDoc(
      'account_lookups',
      phoneDocId,
      {
        type: 'phone',
        uid,
        active: true,
        updatedAt: tsObj,
      },
      true,
      params.bearerToken
    ).catch(() => {});
  }
}

export async function deleteAccountLookup(params: {
  type: 'email' | 'phone';
  value: string;
  uid?: string | null;
  bearerToken?: string | null;
}): Promise<void> {
  const cleanVal =
    params.type === 'email'
      ? String(params.value || '').trim().toLowerCase()
      : normalizePhoneNumber(params.value);
  if (!cleanVal) return;
  const docId = buildLookupDocId(params.type, cleanVal);
  try {
    if (params.uid) {
      const existing = await fsGetDoc('account_lookups', docId, params.bearerToken);
      if (existing.exists && existing.data?.uid !== params.uid && existing.data?.active !== false) {
        return;
      }
    }
    await fsDeleteDoc('account_lookups', docId, params.bearerToken);
  } catch {
    // Ignore delete errors
  }
}

export async function deleteAllAccountLookupsForUid(
  uid: string,
  bearerToken?: string | null
): Promise<void> {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return;
  try {
    const rows = await fsRunQuery(
      'account_lookups',
      {
        filters: [{ field: 'uid', op: '==', value: cleanUid }],
        limitCount: 20,
      },
      bearerToken
    );
    for (const r of rows) {
      await fsDeleteDoc('account_lookups', r.id, bearerToken).catch(() => {});
    }
  } catch {
    // Ignore delete errors
  }
}

export async function verifyWithFirebaseIdentityToolkit(
  email: string,
  password: string
): Promise<
  | { ok: true; uid: string; email: string; displayName?: string; idToken: string }
  | {
      ok: false;
      code: 'NO_API_KEY' | 'INVALID_CREDENTIALS' | 'USER_NOT_FOUND' | 'USER_DISABLED' | 'QUOTA_OR_RATE_LIMIT' | 'UNAVAILABLE';
      message: string;
    }
> {
  let apiKey = '';
  try {
    apiKey = loadFirebasePublicConfig().apiKey;
  } catch {
    apiKey = readEnvAnyCase(['firebase_api_key', 'vite_firebase_api_key']);
  }
  if (!apiKey) {
    return { ok: false, code: 'NO_API_KEY', message: 'Firebase API key not configured on server.' };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: String(email || '').trim().toLowerCase(),
          password,
          returnSecureToken: true,
        }),
        signal: controller.signal,
      }
    );
    clearTimeout(timer);

    const payload: any = await res.json().catch(() => ({}));
    if (res.ok && payload?.localId) {
      return {
        ok: true,
        uid: String(payload.localId),
        email: String(payload.email || email).trim().toLowerCase(),
        displayName: typeof payload.displayName === 'string' ? payload.displayName : undefined,
        idToken: String(payload.idToken || ''),
      };
    }

    const fbMsg = String(payload?.error?.message || '').toUpperCase();
    if (fbMsg.includes('INVALID_PASSWORD') || fbMsg.includes('INVALID_LOGIN_CREDENTIALS')) {
      return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' };
    }
    if (fbMsg.includes('EMAIL_NOT_FOUND')) {
      return { ok: false, code: 'USER_NOT_FOUND', message: 'Account not found in Firebase Auth.' };
    }
    if (fbMsg.includes('USER_DISABLED')) {
      return { ok: false, code: 'USER_DISABLED', message: 'Account is disabled in Firebase Auth.' };
    }
    if (fbMsg.includes('TOO_MANY_ATTEMPTS') || fbMsg.includes('QUOTA_EXCEEDED') || res.status === 429) {
      return { ok: false, code: 'QUOTA_OR_RATE_LIMIT', message: 'Firebase Authentication quota/rate limit reached.' };
    }
    return { ok: false, code: 'UNAVAILABLE', message: fbMsg || 'Firebase Authentication service unavailable.' };
  } catch {
    return { ok: false, code: 'UNAVAILABLE', message: 'Could not reach Firebase Authentication service.' };
  }
}

export function hashPasswordScrypt(password: string): string {
  const saltHex = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, saltHex, 64).toString('hex');
  return `scrypt$${saltHex}$${derived}`;
}

export function verifyPasswordScrypt(password: string, stored: string): boolean {
  if (!password || !stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, saltHex, hashHex] = parts;
  if (!saltHex || !hashHex) return false;
  try {
    const expectedBuf = Buffer.from(hashHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, saltHex, expectedBuf.length);
    return expectedBuf.length === derivedBuf.length && crypto.timingSafeEqual(expectedBuf, derivedBuf);
  } catch {
    return false;
  }
}

export function hasFirebaseAdminServiceAccount(): boolean {
  return false;
}

export async function updateFirebasePasswordViaIdToken(
  idToken: string,
  newPassword: string
): Promise<{ updated: boolean; reason?: string }> {
  const apiKey = loadFirebasePublicConfig().apiKey;
  if (!apiKey || !idToken) return { updated: false, reason: 'missing_token_or_key' };
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken, password: newPassword, returnSecureToken: true }),
      }
    );
    if (res.ok) return { updated: true };
    const data: any = await res.json().catch(() => ({}));
    return { updated: false, reason: data?.error?.message || 'update_failed' };
  } catch (err: any) {
    return { updated: false, reason: String(err?.message || 'network_error') };
  }
}
