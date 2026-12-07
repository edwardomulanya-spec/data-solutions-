import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { App } from 'firebase-admin/app';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { getSqliteDb } from './sqliteDb.js';

export interface FirebasePublicConfig {
  apiKey: string;
  authDomain?: string;
  projectId: string;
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
let lastFirebaseSyncAt = 0;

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
    // Ignore if import.meta.url is unavailable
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
    };
    return cachedConfig;
  }

  throw new Error('firebase-applet-config.json not found for Firebase Authentication verification.');
}

function parseServiceAccountFromEnv(): Record<string, any> | null {
  let raw = readEnvAnyCase(['firebase_service_account_json', 'google_application_credentials_json']);
  if (!raw) return null;
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"))
  ) {
    raw = raw.slice(1, -1).trim();
  }
  try {
    const candidate = raw.trim().startsWith('{')
      ? raw.trim()
      : Buffer.from(raw.trim(), 'base64').toString('utf8');
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && parsed.client_email && parsed.private_key) {
      if (typeof parsed.private_key === 'string') {
        parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      }
      return parsed;
    }
  } catch {
    // Ignore invalid service account JSON
  }
  return null;
}

export function hasFirebaseAdminServiceAccount(): boolean {
  if (parseServiceAccountFromEnv()) return true;
  const gacPath = readEnvAnyCase(['google_application_credentials']);
  return Boolean(gacPath && fs.existsSync(gacPath));
}

async function getFirebaseAdminApp(): Promise<App> {
  if (cachedAdminApp) return cachedAdminApp;
  const cfg = loadFirebasePublicConfig();
  const { getApp, getApps, initializeApp, cert } = await import('firebase-admin/app');
  if (getApps().length > 0) {
    cachedAdminApp = getApp();
    return cachedAdminApp;
  }
  const sa = parseServiceAccountFromEnv();
  cachedAdminApp = sa
    ? initializeApp({ credential: cert(sa as any), projectId: sa.project_id || cfg.projectId })
    : initializeApp({ projectId: cfg.projectId });
  return cachedAdminApp;
}

function getLocalSessionSecret(): string {
  const envSecret = readEnvAnyCase(['session_secret']);
  if (envSecret && envSecret.length >= 16) {
    return envSecret;
  }
  if (cachedSessionSecret) return cachedSessionSecret;

  try {
    const db = getSqliteDb();
    const row = db
      .prepare("SELECT data_json FROM api_keys WHERE id = '_sqlite_session_secret'")
      .get() as { data_json?: string } | undefined;
    if (row?.data_json) {
      const parsed = JSON.parse(row.data_json);
      if (typeof parsed?.secret === 'string' && parsed.secret.length >= 32) {
        const loadedSecret: string = parsed.secret;
        cachedSessionSecret = loadedSecret;
        return loadedSecret;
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
    cachedSessionSecret = generated;
    return generated;
  } catch {
    if (!cachedSessionSecret) {
      cachedSessionSecret = crypto.randomBytes(48).toString('hex');
    }
    return cachedSessionSecret;
  }
}

export function issueLocalSessionToken(
  user: {
    uid: string;
    email?: string | null;
    emailVerified?: boolean;
    name?: string | null;
    picture?: string | null;
    signInProvider?: string | null;
  },
  ttlSeconds = 14 * 24 * 60 * 60
): string {
  const secret = getLocalSessionSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    uid: String(user.uid),
    email: user.email ? String(user.email).toLowerCase().trim() : undefined,
    emailVerified: Boolean(user.emailVerified ?? true),
    name: user.name ? String(user.name) : undefined,
    picture: user.picture ? String(user.picture) : undefined,
    signInProvider: user.signInProvider || 'sqlite-session',
    iat: nowSec,
    exp: nowSec + Math.max(300, ttlSeconds),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`vzk1.${encoded}`).digest('base64url');
  return `vzk1.${encoded}.${sig}`;
}

export function issueSignedActionToken(
  purpose: string,
  claims: Record<string, any>,
  ttlSeconds = 600
): string {
  const secret = getLocalSessionSecret();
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
    const secret = getLocalSessionSecret();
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

export async function updateFirebasePasswordIfConfigured(params: {
  uid?: string | null;
  email?: string | null;
  newPassword: string;
}): Promise<{ updated: boolean; reason?: string }> {
  if (!hasFirebaseAdminServiceAccount()) {
    return { updated: false, reason: 'no_service_account' };
  }
  try {
    const [app, { getAuth }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/auth'),
    ]);
    const authClient = getAuth(app);
    let targetUid = params.uid ? String(params.uid).trim() : '';
    if (!targetUid && params.email) {
      const rec = await authClient.getUserByEmail(String(params.email).trim().toLowerCase());
      targetUid = rec.uid;
    }
    if (!targetUid) {
      return { updated: false, reason: 'user_not_found' };
    }
    await authClient.updateUser(targetUid, { password: params.newPassword });
    return { updated: true };
  } catch (err: any) {
    return { updated: false, reason: String(err?.message || 'update_failed') };
  }
}

export async function updateFirebaseEmailIfConfigured(params: {
  uid: string;
  newEmail: string;
}): Promise<{ updated: boolean; reason?: string }> {
  if (!hasFirebaseAdminServiceAccount()) {
    return { updated: false, reason: 'no_service_account' };
  }
  try {
    const cleanUid = String(params.uid || '').trim();
    const cleanEmail = String(params.newEmail || '').trim().toLowerCase();
    if (!cleanUid || !cleanEmail) {
      return { updated: false, reason: 'missing_params' };
    }
    const [app, { getAuth }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/auth'),
    ]);
    await getAuth(app).updateUser(cleanUid, { email: cleanEmail, emailVerified: true });
    return { updated: true };
  } catch (err: any) {
    return { updated: false, reason: String(err?.message || 'email_update_failed') };
  }
}

export async function deleteFirebaseUserIfConfigured(uid: string): Promise<{ deleted: boolean; reason?: string }> {
  if (!hasFirebaseAdminServiceAccount()) {
    return { deleted: false, reason: 'no_service_account' };
  }
  try {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) {
      return { deleted: false, reason: 'missing_uid' };
    }
    const [app, { getAuth }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/auth'),
    ]);
    await getAuth(app).deleteUser(cleanUid);
    return { deleted: true };
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'auth/user-not-found') {
      return { deleted: true };
    }
    return { deleted: false, reason: String(err?.message || 'firebase_delete_failed') };
  }
}

export function verifyLocalSessionToken(token: string): VerifiedFirebaseUser {
  const clean = (token || '').trim();
  const parts = clean.split('.');
  if (parts.length !== 3 || parts[0] !== 'vzk1') {
    throw createAuthError('Invalid SQLite session token.', 'unauthenticated');
  }
  const [, encoded, sig] = parts;
  const secret = getLocalSessionSecret();
  const expectedSig = crypto.createHmac('sha256', secret).update(`vzk1.${encoded}`).digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw createAuthError('Invalid session signature. Please sign in again.', 'unauthenticated');
  }

  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw createAuthError('Malformed session payload.', 'unauthenticated');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload?.uid || typeof payload?.exp !== 'number' || payload.exp <= nowSec) {
    throw createAuthError('Session expired. Please sign in again.', 'unauthenticated');
  }

  // Verify user account status in SQLite without calling Firebase
  try {
    const db = getSqliteDb();
    const deletedRow = db.prepare('SELECT uid FROM deleted_accounts WHERE uid = ?').get(payload.uid);
    if (deletedRow && !SUPER_ADMIN_UIDS.has(payload.uid)) {
      throw createAuthError('This account has been deactivated.', 'permission-denied');
    }
    const userRow = db
      .prepare('SELECT uid, email, display_name, status FROM users WHERE uid = ?')
      .get(payload.uid) as { uid: string; email?: string; display_name?: string; status?: string } | undefined;

    return {
      uid: String(payload.uid),
      email: userRow?.email || payload.email,
      emailVerified: Boolean(payload.emailVerified ?? true),
      name: userRow?.display_name || payload.name,
      picture: payload.picture,
      signInProvider: payload.signInProvider || 'sqlite-session',
      verifiedViaFirebase: false,
    };
  } catch (err: any) {
    if (err?.code === 'permission-denied' || err?.code === 'unauthenticated') {
      throw err;
    }
    return {
      uid: String(payload.uid),
      email: payload.email,
      emailVerified: Boolean(payload.emailVerified ?? true),
      name: payload.name,
      picture: payload.picture,
      signInProvider: payload.signInProvider || 'sqlite-session',
      verifiedViaFirebase: false,
    };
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

/**
 * Verifies either:
 *  1) A SQLite-signed local session token (`vzk1.*`) with zero external Firebase calls, OR
 *  2) A Firebase Auth ID token (`verifyIdToken`) with local caching so Firebase Auth quota is protected.
 */
export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  const clean = (idToken || '').trim();
  if (!clean) {
    throw createAuthError('Invalid authentication token.', 'unauthenticated');
  }

  if (clean.startsWith('vzk1.')) {
    return verifyLocalSessionToken(clean);
  }

  if (clean.split('.').length !== 3) {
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
    const code = String(err?.code || '');
    if (code === 'auth/id-token-expired') {
      throw createAuthError('Authentication session expired. Please sign in again.', 'unauthenticated');
    }
    throw createAuthError('Authentication session expired or invalid. Please sign in again.', 'unauthenticated');
  }
}

export function normalizeSqlitePhone(phone?: string | null): string {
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

export function buildSqliteLookupDocId(type: 'email' | 'phone', value: string): string {
  const normalized = type === 'email' ? String(value || '').trim().toLowerCase() : normalizeSqlitePhone(value);
  const hash = crypto.createHash('sha256').update(`${type}:${normalized}`).digest('hex');
  return `${type}_${hash}`;
}

export function upsertAccountLookupInSqlite(params: {
  uid: string;
  email?: string | null;
  authEmail?: string | null;
  phone?: string | null;
}): void {
  const uid = String(params.uid || '').trim();
  if (!uid) return;
  const db = getSqliteDb();
  const nowIso = new Date().toISOString();
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  const cleanAuthEmail = String(params.authEmail || cleanEmail).trim().toLowerCase();
  const cleanPhone = normalizeSqlitePhone(params.phone);
  const tsSeconds = Math.floor(Date.now() / 1000);
  const tsObj = { seconds: tsSeconds, nanoseconds: 0 };

  if (cleanEmail && cleanEmail.includes('@')) {
    const emailDocId = buildSqliteLookupDocId('email', cleanEmail);
    const payload = {
      type: 'email',
      uid,
      authEmail: cleanAuthEmail || cleanEmail,
      active: true,
      updatedAt: tsObj,
    };
    db.prepare(`
      INSERT OR REPLACE INTO account_lookups (id, type, uid, auth_email, active, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(emailDocId, 'email', uid, cleanAuthEmail || cleanEmail, 1, nowIso, JSON.stringify(payload));
  }

  if (cleanPhone) {
    const phoneDocId = buildSqliteLookupDocId('phone', cleanPhone);
    const payload = {
      type: 'phone',
      uid,
      active: true,
      updatedAt: tsObj,
    };
    db.prepare(`
      INSERT OR REPLACE INTO account_lookups (id, type, uid, auth_email, active, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(phoneDocId, 'phone', uid, null, 1, nowIso, JSON.stringify(payload));
  }
}

export function deleteAccountLookupFromSqlite(params: {
  type: 'email' | 'phone';
  value: string;
  uid?: string | null;
}): void {
  const cleanVal =
    params.type === 'email'
      ? String(params.value || '').trim().toLowerCase()
      : normalizeSqlitePhone(params.value);
  if (!cleanVal) return;
  const db = getSqliteDb();
  const docId = buildSqliteLookupDocId(params.type, cleanVal);
  if (params.uid) {
    db.prepare('DELETE FROM account_lookups WHERE id = ? AND (uid = ? OR active = 0)').run(docId, String(params.uid));
  } else {
    db.prepare('DELETE FROM account_lookups WHERE id = ?').run(docId);
  }
}

export function deleteAllAccountLookupsForUid(uid: string): void {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return;
  try {
    getSqliteDb().prepare('DELETE FROM account_lookups WHERE uid = ?').run(cleanUid);
  } catch {
    // Ignore delete errors
  }
}

export function revokeAccountLookupInSqlite(params: {
  type: 'email' | 'phone';
  value: string;
  uid: string;
  replacedBy?: string | null;
}): void {
  deleteAccountLookupFromSqlite({
    type: params.type,
    value: params.value,
    uid: params.uid,
  });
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

export function upsertUserCredentialInSqlite(params: {
  uid: string;
  email: string;
  authEmail?: string | null;
  password: string;
}): void {
  const uid = String(params.uid || '').trim();
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  const cleanAuthEmail = params.authEmail ? String(params.authEmail).trim().toLowerCase() : cleanEmail;
  if (!uid || !cleanEmail || typeof params.password !== 'string' || params.password.length < 6) {
    return;
  }
  const db = getSqliteDb();
  const nowIso = new Date().toISOString();
  const passwordHash = hashPasswordScrypt(params.password);
  db.prepare(`
    INSERT OR REPLACE INTO user_credentials (uid, email, auth_email, password_hash, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(uid, cleanEmail, cleanAuthEmail || cleanEmail, passwordHash, nowIso);
}

export function updateUserCredentialEmailInSqlite(params: {
  uid: string;
  email?: string | null;
  authEmail?: string | null;
}): void {
  const uid = String(params.uid || '').trim();
  if (!uid) return;
  const db = getSqliteDb();
  const existing = db
    .prepare('SELECT uid, email, auth_email FROM user_credentials WHERE uid = ?')
    .get(uid) as { uid: string; email: string; auth_email: string | null } | undefined;
  if (!existing) return;
  const nextEmail = params.email ? String(params.email).trim().toLowerCase() : existing.email;
  const nextAuthEmail = params.authEmail ? String(params.authEmail).trim().toLowerCase() : existing.auth_email;
  db.prepare(`
    UPDATE user_credentials
    SET email = ?, auth_email = ?, updated_at = ?
    WHERE uid = ?
  `).run(nextEmail, nextAuthEmail, new Date().toISOString(), uid);
}

export function removeUserCredentialFromSqlite(uid: string): void {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) return;
  try {
    getSqliteDb().prepare('DELETE FROM user_credentials WHERE uid = ?').run(cleanUid);
  } catch {
    // Ignore delete failure
  }
}

export type SqliteLoginResult =
  | {
      ok: true;
      uid: string;
      email: string;
      authEmail: string;
      credUpdatedAt: string;
    }
  | {
      ok: false;
      code:
        | 'EMAIL_OVERWRITTEN'
        | 'ACCOUNT_DELETED'
        | 'ACCOUNT_SUSPENDED'
        | 'ACCOUNT_REJECTED'
        | 'NO_CREDENTIAL'
        | 'INVALID_PASSWORD';
      uid?: string | null;
      authEmail?: string;
      credUpdatedAt?: string | null;
    };

export function verifySqliteLoginCredentials(emailInput: string, password: string): SqliteLoginResult {
  const cleanEmail = String(emailInput || '').trim().toLowerCase();
  const db = getSqliteDb();

  const lookupId = buildSqliteLookupDocId('email', cleanEmail);
  let lookupRow = db
    .prepare('SELECT uid, auth_email, active FROM account_lookups WHERE id = ?')
    .get(lookupId) as { uid?: string; auth_email?: string; active?: number } | undefined;

  // Clean up any legacy inactive tombstone so deleted/changed emails remain immediately reusable
  if (lookupRow && lookupRow.active === 0) {
    db.prepare('DELETE FROM account_lookups WHERE id = ?').run(lookupId);
    lookupRow = undefined;
  }

  let credRow:
    | { uid: string; email: string; auth_email: string | null; password_hash: string; updated_at: string }
    | undefined;

  if (lookupRow?.uid) {
    credRow = db
      .prepare('SELECT uid, email, auth_email, password_hash, updated_at FROM user_credentials WHERE uid = ?')
      .get(lookupRow.uid) as any;
  }
  if (!credRow) {
    credRow = db
      .prepare(
        'SELECT uid, email, auth_email, password_hash, updated_at FROM user_credentials WHERE LOWER(email) = ? OR LOWER(auth_email) = ? LIMIT 1'
      )
      .get(cleanEmail, cleanEmail) as any;
  }

  const targetUid = credRow?.uid || lookupRow?.uid || null;
  let userRow:
    | { uid: string; email: string; auth_email: string | null; status: string }
    | undefined;

  if (targetUid) {
    userRow = db
      .prepare('SELECT uid, email, auth_email, status FROM users WHERE uid = ? LIMIT 1')
      .get(targetUid) as any;
  } else {
    userRow = db
      .prepare('SELECT uid, email, auth_email, status FROM users WHERE LOWER(email) = ? OR LOWER(auth_email) = ? LIMIT 1')
      .get(cleanEmail, cleanEmail) as any;
  }

  const resolvedUid = targetUid || userRow?.uid || null;
  const resolvedAuthEmail = String(
    credRow?.auth_email || userRow?.auth_email || lookupRow?.auth_email || cleanEmail
  )
    .trim()
    .toLowerCase();

  if (resolvedUid) {
    const deletedRow = db.prepare('SELECT uid FROM deleted_accounts WHERE uid = ?').get(resolvedUid);
    if (deletedRow && !SUPER_ADMIN_UIDS.has(resolvedUid)) {
      return { ok: false, code: 'ACCOUNT_DELETED', uid: resolvedUid };
    }
  }

  if (userRow?.email) {
    const activeDbEmail = String(userRow.email).trim().toLowerCase();
    if (activeDbEmail && activeDbEmail !== cleanEmail && String(userRow.auth_email || '').trim().toLowerCase() !== cleanEmail) {
      return { ok: false, code: 'EMAIL_OVERWRITTEN', uid: userRow.uid };
    }
  }

  if (userRow?.status === 'suspended' && !SUPER_ADMIN_UIDS.has(userRow.uid)) {
    return { ok: false, code: 'ACCOUNT_SUSPENDED', uid: userRow.uid };
  }
  if (userRow?.status === 'rejected' && !SUPER_ADMIN_UIDS.has(userRow.uid)) {
    return { ok: false, code: 'ACCOUNT_REJECTED', uid: userRow.uid };
  }

  if (!credRow) {
    return {
      ok: false,
      code: 'NO_CREDENTIAL',
      uid: resolvedUid,
      authEmail: resolvedAuthEmail,
      credUpdatedAt: null,
    };
  }

  const matched = verifyPasswordScrypt(password, credRow.password_hash);
  if (!matched) {
    return {
      ok: false,
      code: 'INVALID_PASSWORD',
      uid: credRow.uid,
      authEmail: resolvedAuthEmail,
      credUpdatedAt: credRow.updated_at,
    };
  }

  return {
    ok: true,
    uid: credRow.uid,
    email: userRow?.email || credRow.email || cleanEmail,
    authEmail: resolvedAuthEmail,
    credUpdatedAt: credRow.updated_at,
  };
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

export async function checkFirebaseUserByEmailIfConfigured(email: string): Promise<{
  exists: boolean;
  uid?: string;
  tokensValidAfterMs?: number;
} | null> {
  if (!hasFirebaseAdminServiceAccount()) {
    return null;
  }
  try {
    const [app, { getAuth }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/auth'),
    ]);
    const record = await getAuth(app).getUserByEmail(String(email || '').trim().toLowerCase());
    const validAfterMs = record.tokensValidAfterTime ? Date.parse(record.tokensValidAfterTime) : 0;
    return {
      exists: true,
      uid: record.uid,
      tokensValidAfterMs: Number.isNaN(validAfterMs) ? 0 : validAfterMs,
    };
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'auth/user-not-found') {
      return { exists: false };
    }
    return null;
  }
}

export interface FirebaseUserSyncResult {
  ok: boolean;
  configured: boolean;
  skippedThrottle?: boolean;
  imported: number;
  updated: number;
  skippedDeleted: number;
  totalFirebaseUsers: number;
  message: string;
}

export async function syncFirebaseAuthUsersToSqlite(
  options: { force?: boolean; maxUsers?: number } = {}
): Promise<FirebaseUserSyncResult> {
  const force = Boolean(options.force);
  const maxUsers = Math.max(100, Math.min(5000, Number(options.maxUsers || 3000)));

  if (!hasFirebaseAdminServiceAccount()) {
    return {
      ok: false,
      configured: false,
      imported: 0,
      updated: 0,
      skippedDeleted: 0,
      totalFirebaseUsers: 0,
      message:
        'Firebase Admin service credentials are not configured on this server yet. Add firebase_service_account_json in environment variables for bulk import, or users are saved automatically to SQLite on sign-up and sign-in.',
    };
  }

  if (!force && Date.now() - lastFirebaseSyncAt < 60_000) {
    return {
      ok: true,
      configured: true,
      skippedThrottle: true,
      imported: 0,
      updated: 0,
      skippedDeleted: 0,
      totalFirebaseUsers: 0,
      message: 'Recent Firebase Auth sync cached.',
    };
  }

  try {
    const [app, { getAuth }] = await Promise.all([
      getFirebaseAdminApp(),
      import('firebase-admin/auth'),
    ]);
    const authClient = getAuth(app);
    const fbUsers: Array<{
      uid: string;
      email?: string;
      displayName?: string;
      phoneNumber?: string;
      photoURL?: string;
      emailVerified: boolean;
      disabled: boolean;
      providerId: string;
      creationTime?: string;
      lastSignInTime?: string;
    }> = [];

    let nextPageToken: string | undefined;
    do {
      const page = await authClient.listUsers(1000, nextPageToken);
      for (const u of page.users) {
        fbUsers.push({
          uid: u.uid,
          email: u.email,
          displayName: u.displayName,
          phoneNumber: u.phoneNumber,
          photoURL: u.photoURL,
          emailVerified: Boolean(u.emailVerified),
          disabled: Boolean(u.disabled),
          providerId: u.providerData?.[0]?.providerId || 'password',
          creationTime: u.metadata?.creationTime,
          lastSignInTime: u.metadata?.lastSignInTime,
        });
        if (fbUsers.length >= maxUsers) break;
      }
      nextPageToken = fbUsers.length >= maxUsers ? undefined : page.pageToken;
    } while (nextPageToken);

    const db = getSqliteDb();
    const nowIso = new Date().toISOString();
    const toTs = (iso?: string) => {
      const ms = iso ? Date.parse(iso) : Date.now();
      const safe = Number.isNaN(ms) ? Date.now() : ms;
      return { seconds: Math.floor(safe / 1000), nanoseconds: (safe % 1000) * 1_000_000 };
    };

    const existingUsers = new Map<string, Record<string, any>>();
    for (const r of db.prepare('SELECT uid, data_json FROM users').all() as Array<{ uid: string; data_json: string }>) {
      try {
        existingUsers.set(r.uid, JSON.parse(r.data_json || '{}'));
      } catch {
        existingUsers.set(r.uid, { uid: r.uid });
      }
    }

    const deletedSet = new Set<string>(
      (db.prepare('SELECT uid FROM deleted_accounts').all() as Array<{ uid: string }>).map((d) => d.uid)
    );

    const storesByUid = new Map<string, { id: string; slug?: string; storeNumber?: string; phone?: string }>();
    const storesByEmail = new Map<string, { id: string; slug?: string; storeNumber?: string; phone?: string }>();
    for (const s of db
      .prepare('SELECT id, slug, store_number, owner_uid, owner_email, contact_phone FROM stores')
      .all() as Array<{
      id: string;
      slug?: string;
      store_number?: string;
      owner_uid?: string;
      owner_email?: string;
      contact_phone?: string;
    }>) {
      const entry = {
        id: s.id,
        slug: s.slug || undefined,
        storeNumber: s.store_number || undefined,
        phone: s.contact_phone || undefined,
      };
      if (s.owner_uid) storesByUid.set(s.owner_uid, entry);
      if (s.owner_email) storesByEmail.set(s.owner_email.toLowerCase().trim(), entry);
    }

    let imported = 0;
    let updated = 0;
    let skippedDeleted = 0;

    const tx = db.transaction(() => {
      const upsertUserStmt = db.prepare(`
        INSERT OR REPLACE INTO users
        (uid, internal_id, email, auth_email, display_name, phone, photo_url, auth_provider, status, role, account_intent, referral_code, store_id, store_slug, store_number, email_verified, last_login_at, approved_at, created_at, updated_at, data_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const fb of fbUsers) {
        const cleanEmail = String(fb.email || '').trim().toLowerCase();
        const isSuper = isSuperAdminTokenUser({
          uid: fb.uid,
          email: cleanEmail,
          emailVerified: fb.emailVerified || Boolean(cleanEmail),
        });

        if (deletedSet.has(fb.uid) && !isSuper) {
          skippedDeleted += 1;
          continue;
        }

        const matchedStore =
          storesByUid.get(fb.uid) || (cleanEmail ? storesByEmail.get(cleanEmail) : undefined);

        const existing = existingUsers.get(fb.uid);
        if (!existing) {
          const internalId = `USR-${crypto.createHash('sha1').update(fb.uid).digest('hex').slice(0, 10).toUpperCase()}`;
          const createdIso = fb.creationTime && !Number.isNaN(Date.parse(fb.creationTime))
            ? new Date(fb.creationTime).toISOString()
            : nowIso;
          const lastLoginIso = fb.lastSignInTime && !Number.isNaN(Date.parse(fb.lastSignInTime))
            ? new Date(fb.lastSignInTime).toISOString()
            : createdIso;
          const isStoreOwner = !isSuper && Boolean(matchedStore);
          const resolvedEmail = cleanEmail || `${fb.uid}@user.local`;
          const doc = {
            uid: fb.uid,
            internalId,
            email: resolvedEmail,
            authEmail: resolvedEmail,
            displayName: String(
              fb.displayName || resolvedEmail.split('@')[0] || (isSuper ? 'Vidziko Super Admin' : 'User')
            )
              .trim()
              .slice(0, 128),
            phone: fb.phoneNumber || matchedStore?.phone || null,
            photoURL: fb.photoURL || null,
            authProvider: fb.providerId,
            status: fb.disabled && !isSuper ? 'suspended' : 'approved',
            role: isSuper ? 'super_admin' : isStoreOwner ? 'store_owner' : 'user',
            accountIntent: isStoreOwner ? 'store_owner' : 'customer',
            referralCode: isSuper ? 'VIDZ-SUPER-01' : null,
            storeId: matchedStore?.id || null,
            storeSlug: matchedStore?.slug || null,
            storeNumber: matchedStore?.storeNumber || null,
            emailVerified: fb.emailVerified,
            lastLoginAt: toTs(lastLoginIso),
            approvedAt: toTs(createdIso),
            createdAt: toTs(createdIso),
            updatedAt: toTs(nowIso),
            syncedFromFirebaseAuth: true,
          };
          upsertUserStmt.run(
            fb.uid,
            internalId,
            doc.email,
            doc.authEmail,
            doc.displayName,
            doc.phone,
            doc.photoURL,
            doc.authProvider,
            doc.status,
            doc.role,
            doc.accountIntent,
            doc.referralCode,
            doc.storeId,
            doc.storeSlug,
            doc.storeNumber,
            doc.emailVerified ? 1 : 0,
            lastLoginIso,
            createdIso,
            createdIso,
            nowIso,
            JSON.stringify(doc)
          );
          if (isSuper) {
            db.prepare(`
              INSERT OR IGNORE INTO admins (uid, email, role, created_at, updated_at, data_json)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(
              fb.uid,
              doc.email,
              'super_admin',
              createdIso,
              nowIso,
              JSON.stringify({ uid: fb.uid, email: doc.email, role: 'super_admin', updatedAt: toTs(nowIso) })
            );
          }
          if (cleanEmail) {
            upsertAccountLookupInSqlite({
              uid: fb.uid,
              email: doc.email,
              authEmail: doc.authEmail,
              phone: doc.phone,
            });
          }
          imported += 1;
        } else {
          const internalId =
            existing.internalId ||
            `USR-${crypto.createHash('sha1').update(fb.uid).digest('hex').slice(0, 10).toUpperCase()}`;
          const nextAuthEmail = cleanEmail || existing.authEmail || existing.email || `${fb.uid}@user.local`;
          const needsStoreLink =
            Boolean(matchedStore) && !isSuper && (!existing.storeId || !existing.storeSlug);
          const merged: Record<string, any> = {
            ...existing,
            uid: fb.uid,
            internalId,
            authEmail: existing.authEmail || nextAuthEmail,
            emailVerified: Boolean(existing.emailVerified || fb.emailVerified),
            photoURL: existing.photoURL || fb.photoURL || null,
            phone: existing.phone || fb.phoneNumber || matchedStore?.phone || null,
            authProvider: existing.authProvider || fb.providerId,
            ...(isSuper ? { role: 'super_admin', status: 'approved' } : {}),
            ...(needsStoreLink && matchedStore
              ? {
                  role: 'store_owner',
                  accountIntent: 'store_owner',
                  storeId: matchedStore.id,
                  storeSlug: matchedStore.slug || null,
                  storeNumber: matchedStore.storeNumber || null,
                }
              : {}),
            updatedAt: toTs(nowIso),
          };
          const createdIso = existing.createdAt?.seconds
            ? new Date(existing.createdAt.seconds * 1000).toISOString()
            : nowIso;
          upsertUserStmt.run(
            fb.uid,
            internalId,
            String(merged.email || nextAuthEmail).toLowerCase().trim(),
            String(merged.authEmail || nextAuthEmail).toLowerCase().trim(),
            String(merged.displayName || fb.displayName || 'User').slice(0, 128),
            merged.phone || null,
            merged.photoURL || null,
            String(merged.authProvider || fb.providerId),
            String(merged.status || 'approved'),
            String(merged.role || 'user'),
            String(merged.accountIntent || 'customer'),
            merged.referralCode || null,
            merged.storeId || null,
            merged.storeSlug || null,
            merged.storeNumber || null,
            merged.emailVerified ? 1 : 0,
            merged.lastLoginAt?.seconds
              ? new Date(merged.lastLoginAt.seconds * 1000).toISOString()
              : nowIso,
            merged.approvedAt?.seconds
              ? new Date(merged.approvedAt.seconds * 1000).toISOString()
              : createdIso,
            createdIso,
            nowIso,
            JSON.stringify(merged)
          );
          if (merged.email && String(merged.email).includes('@')) {
            upsertAccountLookupInSqlite({
              uid: fb.uid,
              email: merged.email,
              authEmail: merged.authEmail,
              phone: merged.phone,
            });
          }
          updated += 1;
        }
      }
    });

    tx();
    lastFirebaseSyncAt = Date.now();
    return {
      ok: true,
      configured: true,
      imported,
      updated,
      skippedDeleted,
      totalFirebaseUsers: fbUsers.length,
      message: `Synced ${fbUsers.length} Firebase Auth account(s) into SQLite (${imported} new, ${updated} updated).`,
    };
  } catch (err: any) {
    const rawMsg = err instanceof Error ? err.message : String(err || '');
    const missingCreds =
      /default credentials|could not load|credential|unauthorized|permission/i.test(rawMsg);
    return {
      ok: false,
      configured: !missingCreds,
      imported: 0,
      updated: 0,
      skippedDeleted: 0,
      totalFirebaseUsers: 0,
      message: missingCreds
        ? 'Firebase Admin service credentials are not configured on this server yet. Add firebase_service_account_json in environment variables for bulk import, or users are saved automatically to SQLite on sign-up and sign-in.'
        : rawMsg || 'Could not sync Firebase Auth users into SQLite.',
    };
  }
}
