import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

interface FirebaseAppletConfig {
  apiKey: string;
  authDomain?: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId: string;
}

function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  const envProjectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '';
  const envApiKey = process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '';
  const envDbId =
    process.env.FIREBASE_DATABASE_ID ||
    process.env.FIRESTORE_DATABASE_ID ||
    process.env.VITE_FIREBASE_DATABASE_ID ||
    '';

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
    // Ignore if import.meta.url is unavailable in CJS bundle
  }

  for (const filePath of new Set(candidates)) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<FirebaseAppletConfig>;
        if (parsed.projectId && parsed.apiKey) {
          return {
            apiKey: parsed.apiKey,
            authDomain: parsed.authDomain,
            projectId: parsed.projectId,
            storageBucket: parsed.storageBucket,
            messagingSenderId: parsed.messagingSenderId,
            appId: parsed.appId,
            firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
          };
        }
      }
    } catch {
      // Continue trying next candidate
    }
  }

  if (envProjectId && envApiKey) {
    return {
      apiKey: envApiKey,
      projectId: envProjectId,
      firestoreDatabaseId: envDbId || '(default)',
    };
  }

  throw new Error('firebase-applet-config.json not found for backend Firestore gateway.');
}

let cachedConfig: FirebaseAppletConfig | null = null;
function getConfig(): FirebaseAppletConfig {
  if (!cachedConfig) {
    cachedConfig = loadFirebaseAppletConfig();
  }
  return cachedConfig;
}

function getFirestoreDocumentsBaseUrl(): string {
  const cfg = getConfig();
  const dbId = encodeURIComponent(cfg.firestoreDatabaseId || '(default)');
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${dbId}/documents`;
}

function getDocumentResourceName(collectionName: string, docId: string): string {
  const cfg = getConfig();
  const dbId = cfg.firestoreDatabaseId || '(default)';
  return `projects/${cfg.projectId}/databases/${dbId}/documents/${collectionName}/${docId}`;
}

export const ALLOWED_COLLECTIONS = new Set([
  'bundles',
  'stores',
  'site_settings',
  'roles',
  'orders',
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
  'test',
]);

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  emailVerified?: boolean;
}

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

const TOKEN_CACHE = new Map<string, { user: VerifiedFirebaseUser; expiresAt: number }>();

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 24);
}

function createGatewayError(message: string, code: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseUser> {
  const clean = (idToken || '').trim();
  if (!clean || clean.split('.').length !== 3) {
    throw createGatewayError('Invalid authentication token.', 'unauthenticated');
  }

  const key = hashToken(clean);
  const cached = TOKEN_CACHE.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const cfg = getConfig();
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: clean }),
    }
  );

  if (!res.ok) {
    TOKEN_CACHE.delete(key);
    throw createGatewayError(
      'Authentication session expired or invalid. Please sign in again.',
      'unauthenticated'
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
  };
  const firstUser = data?.users?.[0];
  if (!firstUser?.localId) {
    throw createGatewayError('Unable to verify user session.', 'unauthenticated');
  }

  const verified: VerifiedFirebaseUser = {
    uid: firstUser.localId,
    email: firstUser.email,
    emailVerified: firstUser.emailVerified,
  };

  TOKEN_CACHE.set(key, {
    user: verified,
    expiresAt: Date.now() + 60_000,
  });

  if (TOKEN_CACHE.size > 200) {
    const oldestKey = TOKEN_CACHE.keys().next().value;
    if (oldestKey) TOKEN_CACHE.delete(oldestKey);
  }

  return verified;
}

async function resolveRequestAuthToken(idToken?: string | null): Promise<string | null> {
  const cleanToken = (idToken || '').trim();
  if (!cleanToken) {
    return null;
  }
  await verifyFirebaseIdToken(cleanToken);
  return cleanToken;
}

function normalizeFirestoreRestCode(statusStr?: string, httpStatus?: number): string {
  const upper = String(statusStr || '').toUpperCase();
  if (upper === 'PERMISSION_DENIED' || httpStatus === 403) return 'permission-denied';
  if (upper === 'UNAUTHENTICATED' || httpStatus === 401) return 'unauthenticated';
  if (upper === 'NOT_FOUND' || httpStatus === 404) return 'not-found';
  if (upper === 'ALREADY_EXISTS' || httpStatus === 409) return 'already-exists';
  if (upper === 'FAILED_PRECONDITION') return 'failed-precondition';
  if (upper === 'INVALID_ARGUMENT' || httpStatus === 400) return 'invalid-argument';
  return upper ? upper.toLowerCase().replace(/_/g, '-') : 'unknown';
}

async function parseFirestoreError(res: Response, fallbackMessage: string, cleanToken?: string | null): Promise<Error & { code: string }> {
  let rawText = '';
  let parsed: any = null;
  try {
    rawText = await res.text();
    parsed = rawText ? JSON.parse(rawText) : null;
  } catch {
    // non-JSON response
  }

  const errObj = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
  const statusStr = errObj?.status;
  const code = normalizeFirestoreRestCode(statusStr, res.status);
  const message = errObj?.message || rawText || fallbackMessage;

  if (code === 'unauthenticated' && cleanToken) {
    TOKEN_CACHE.delete(hashToken(cleanToken));
  }

  return createGatewayError(message, code);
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

function generateFirestoreId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = '';
  for (let i = 0; i < 20; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

function escapeFieldPathSegment(segment: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(segment)) {
    return segment;
  }
  return `\`${segment.replace(/`/g, '\\`')}\``;
}

function joinFieldPath(segments: string[]): string {
  return segments.map(escapeFieldPathSegment).join('.');
}

function isPlainObject(val: any): val is Record<string, any> {
  if (!val || typeof val !== 'object') return false;
  if (Array.isArray(val) || val instanceof Date) return false;
  return Object.getPrototypeOf(val) === Object.prototype || Object.getPrototypeOf(val) === null;
}

function containsServerTimestamp(val: any): boolean {
  if (!val || typeof val !== 'object') return false;
  if (val.__serverTimestamp === true) return true;
  if (Array.isArray(val)) return val.some(containsServerTimestamp);
  return Object.values(val).some(containsServerTimestamp);
}

export function encodeFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      return { doubleValue: val };
    }
    if (Number.isInteger(val) && Number.isSafeInteger(val)) {
      return { integerValue: String(val) };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (val instanceof Date) {
    return { timestampValue: val.toISOString() };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.filter((item) => item !== undefined).map((item) => encodeFirestoreValue(item)),
      },
    };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined && !(isPlainObject(v) && v.__serverTimestamp === true)) {
        fields[k] = encodeFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function decodeFirestoreValue(raw: any): any {
  if (!raw || typeof raw !== 'object') return null;
  if ('nullValue' in raw) return null;
  if ('booleanValue' in raw) return Boolean(raw.booleanValue);
  if ('integerValue' in raw) return Number(raw.integerValue);
  if ('doubleValue' in raw) return Number(raw.doubleValue);
  if ('stringValue' in raw) return raw.stringValue;
  if ('timestampValue' in raw) {
    const ms = Date.parse(raw.timestampValue);
    if (!Number.isNaN(ms)) {
      return {
        seconds: Math.floor(ms / 1000),
        nanoseconds: (ms % 1000) * 1_000_000,
      };
    }
    return raw.timestampValue;
  }
  if ('bytesValue' in raw) return raw.bytesValue;
  if ('referenceValue' in raw) return raw.referenceValue;
  if ('geoPointValue' in raw) return raw.geoPointValue;
  if ('arrayValue' in raw) {
    const vals = raw.arrayValue?.values;
    return Array.isArray(vals) ? vals.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in raw) {
    return decodeFirestoreFields(raw.mapValue?.fields || {});
  }
  return null;
}

function decodeFirestoreFields(fields?: Record<string, any>): Record<string, any> {
  if (!fields || typeof fields !== 'object') return {};
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

export function serializeFirestoreValue(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val !== 'object') return val;
  if (typeof val.toMillis === 'function' && typeof val.seconds === 'number') {
    return { seconds: val.seconds, nanoseconds: val.nanoseconds || 0 };
  }
  if (val instanceof Date) {
    return {
      seconds: Math.floor(val.getTime() / 1000),
      nanoseconds: (val.getTime() % 1000) * 1_000_000,
    };
  }
  if (Array.isArray(val)) return val.map(serializeFirestoreValue);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) out[k] = serializeFirestoreValue(v);
  }
  return out;
}

export function deserializeFirestorePayload(val: any): any {
  return val;
}

function prepareWritePayload(
  input: Record<string, any>,
  useUpdateMask: boolean
): {
  fields: Record<string, any>;
  updateMaskPaths: string[];
  updateTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }>;
} {
  const updateMaskPaths: string[] = [];
  const updateTransforms: Array<{ fieldPath: string; setToServerValue: 'REQUEST_TIME' }> = [];

  function extractObject(
    obj: Record<string, any>,
    prefix: string[],
    collectMaskPaths: boolean
  ): Record<string, any> {
    const outFields: Record<string, any> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (val === undefined) continue;
      const pathSegs = [...prefix, key];
      const fieldPath = joinFieldPath(pathSegs);

      if (isPlainObject(val) && val.__serverTimestamp === true) {
        updateTransforms.push({ fieldPath, setToServerValue: 'REQUEST_TIME' });
        continue;
      }

      if (isPlainObject(val) && containsServerTimestamp(val)) {
        const nestedFields = extractObject(val, pathSegs, collectMaskPaths);
        if (Object.keys(nestedFields).length > 0) {
          outFields[key] = { mapValue: { fields: nestedFields } };
        }
        continue;
      }

      outFields[key] = encodeFirestoreValue(val);
      if (collectMaskPaths) {
        updateMaskPaths.push(fieldPath);
      }
    }
    return outFields;
  }

  const fields = extractObject(input || {}, [], useUpdateMask);
  return { fields, updateMaskPaths, updateTransforms };
}

function buildFilterNode(f: DbFilterSpec): Record<string, any> | null {
  if (!f || !f.field || !f.op || f.value === undefined) return null;
  const fieldPath = joinFieldPath(String(f.field).split('.'));

  if (f.value === null) {
    if (f.op === '==') {
      return { unaryFilter: { op: 'IS_NULL', field: { fieldPath } } };
    }
    if (f.op === '!=') {
      return { unaryFilter: { op: 'IS_NOT_NULL', field: { fieldPath } } };
    }
  }

  if (typeof f.value === 'number' && Number.isNaN(f.value)) {
    if (f.op === '==') {
      return { unaryFilter: { op: 'IS_NAN', field: { fieldPath } } };
    }
    if (f.op === '!=') {
      return { unaryFilter: { op: 'IS_NOT_NAN', field: { fieldPath } } };
    }
  }

  const opMap: Record<WhereFilterOp, string> = {
    '==': 'EQUAL',
    '!=': 'NOT_EQUAL',
    '<': 'LESS_THAN',
    '<=': 'LESS_THAN_OR_EQUAL',
    '>': 'GREATER_THAN',
    '>=': 'GREATER_THAN_OR_EQUAL',
    in: 'IN',
    'not-in': 'NOT_IN',
    'array-contains': 'ARRAY_CONTAINS',
    'array-contains-any': 'ARRAY_CONTAINS_ANY',
  };

  const restOp = opMap[f.op];
  if (!restOp) {
    throw createGatewayError(`Unsupported filter operator: ${f.op}`, 'invalid-argument');
  }

  return {
    fieldFilter: {
      field: { fieldPath },
      op: restOp,
      value: encodeFirestoreValue(f.value),
    },
  };
}

export async function dbGetDoc(
  collectionName: string,
  docId: string,
  idToken?: string | null
): Promise<{ exists: boolean; id: string; data: Record<string, any> | null }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);

  const authToken = await resolveRequestAuthToken(idToken);
  const url = `${getFirestoreDocumentsBaseUrl()}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const headers: Record<string, string> = {};
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  const res = await fetch(url, { method: 'GET', headers });
  if (res.status === 404) {
    return { exists: false, id: docId, data: null };
  }
  if (!res.ok) {
    throw await parseFirestoreError(res, `Failed to get document ${collectionName}/${docId}`, authToken);
  }

  const docJson = (await res.json()) as { name?: string; fields?: Record<string, any> };
  return {
    exists: true,
    id: docJson.name?.split('/').pop() || docId,
    data: decodeFirestoreFields(docJson.fields),
  };
}

export async function dbQueryCollection(
  collectionName: string,
  options: DbQueryOptions = {},
  idToken?: string | null
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  assertValidCollectionName(collectionName);

  const authToken = await resolveRequestAuthToken(idToken);
  const structuredQuery: Record<string, any> = {
    from: [{ collectionId: collectionName }],
  };

  if (Array.isArray(options.filters) && options.filters.length > 0) {
    const builtFilters = options.filters
      .map(buildFilterNode)
      .filter((n): n is Record<string, any> => Boolean(n));
    if (builtFilters.length === 1) {
      structuredQuery.where = builtFilters[0];
    } else if (builtFilters.length > 1) {
      structuredQuery.where = {
        compositeFilter: {
          op: 'AND',
          filters: builtFilters,
        },
      };
    }
  }

  if (options.orderByField) {
    structuredQuery.orderBy = [
      {
        field: { fieldPath: joinFieldPath(String(options.orderByField).split('.')) },
        direction: options.orderByDir === 'desc' ? 'DESCENDING' : 'ASCENDING',
      },
    ];
  }

  if (typeof options.limitCount === 'number' && options.limitCount > 0) {
    structuredQuery.limit = Math.min(options.limitCount, 5000);
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  const res = await fetch(`${getFirestoreDocumentsBaseUrl()}:runQuery`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ structuredQuery }),
  });

  if (!res.ok) {
    throw await parseFirestoreError(res, `Failed to query collection ${collectionName}`, authToken);
  }

  const rows = (await res.json()) as Array<{ document?: { name?: string; fields?: Record<string, any> } }>;
  if (!Array.isArray(rows)) return [];

  const results: Array<{ id: string; data: Record<string, any> }> = [];
  for (const row of rows) {
    if (row?.document?.name) {
      const id = row.document.name.split('/').pop() || '';
      results.push({
        id,
        data: decodeFirestoreFields(row.document.fields),
      });
    }
  }
  return results;
}

async function commitSingleWrite(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  options: { merge: boolean; requireExists?: boolean },
  idToken?: string | null
): Promise<{ id: string }> {
  const authToken = await resolveRequestAuthToken(idToken);
  const { fields, updateMaskPaths, updateTransforms } = prepareWritePayload(data || {}, options.merge);
  const docName = getDocumentResourceName(collectionName, docId);

  const writeObj: Record<string, any> = {
    update: {
      name: docName,
      fields,
    },
  };

  if (options.merge) {
    writeObj.updateMask = { fieldPaths: updateMaskPaths };
  }

  if (updateTransforms.length > 0) {
    writeObj.updateTransforms = updateTransforms;
  }

  if (options.requireExists === true) {
    writeObj.currentDocument = { exists: true };
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  const res = await fetch(`${getFirestoreDocumentsBaseUrl()}:commit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ writes: [writeObj] }),
  });

  if (!res.ok) {
    throw await parseFirestoreError(res, `Failed to write document ${collectionName}/${docId}`, authToken);
  }

  return { id: docId };
}

export async function dbSetDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  merge = false,
  idToken?: string | null
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);
  return commitSingleWrite(collectionName, docId, data, { merge }, idToken);
}

export async function dbAddDoc(
  collectionName: string,
  data: Record<string, any>,
  idToken?: string | null
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  const docId = generateFirestoreId();
  return commitSingleWrite(collectionName, docId, data, { merge: false }, idToken);
}

export async function dbUpdateDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  idToken?: string | null
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);
  return commitSingleWrite(collectionName, docId, data, { merge: true, requireExists: true }, idToken);
}

export async function dbDeleteDoc(
  collectionName: string,
  docId: string,
  idToken?: string | null
): Promise<{ id: string }> {
  assertValidCollectionName(collectionName);
  assertValidDocId(docId);

  const authToken = await resolveRequestAuthToken(idToken);
  const url = `${getFirestoreDocumentsBaseUrl()}/${encodeURIComponent(collectionName)}/${encodeURIComponent(docId)}`;
  const headers: Record<string, string> = {};
  if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

  const res = await fetch(url, { method: 'DELETE', headers });
  if (!res.ok) {
    throw await parseFirestoreError(res, `Failed to delete document ${collectionName}/${docId}`, authToken);
  }
  return { id: docId };
}
