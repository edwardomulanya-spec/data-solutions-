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
            apiKey: parsed.apiKey || envApiKey || '',
            authDomain: parsed.authDomain,
            projectId: parsed.projectId,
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

async function getFirebaseAdminApp(): Promise<App> {
  if (cachedAdminApp) return cachedAdminApp;
  const cfg = loadFirebasePublicConfig();
  const { getApp, getApps, initializeApp } = await import('firebase-admin/app');
  cachedAdminApp = getApps().length ? getApp() : initializeApp({ projectId: cfg.projectId });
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
