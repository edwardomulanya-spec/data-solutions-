import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'url';

export interface FirestoreRestConfig {
  projectId: string;
  databaseId: string;
  apiKey: string;
}

export interface RequestAuthContext {
  bearerToken?: string | null;
  uid?: string | null;
  isAdmin?: boolean;
}

export type FsWhereOp =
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

export interface FsFilterSpec {
  field: string;
  op: FsWhereOp;
  value: any;
}

export interface FsQueryOptions {
  filters?: FsFilterSpec[];
  orderByField?: string;
  orderByDir?: 'asc' | 'desc';
  limitCount?: number;
  fetchAll?: boolean;
}

const requestAuthStorage = new AsyncLocalStorage<RequestAuthContext>();

let cachedFsConfig: FirestoreRestConfig | null = null;
let cachedAdminAppPromise: Promise<any> | null = null;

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

export function getFirestoreRestConfig(): FirestoreRestConfig {
  if (cachedFsConfig) return cachedFsConfig;

  const envProjectId = readEnvAnyCase(['firebase_project_id', 'vite_firebase_project_id']);
  const envDatabaseId = readEnvAnyCase(['firebase_database_id', 'firestore_database_id', 'vite_firestore_database_id']);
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
    // Ignore when import.meta.url is unavailable
  }

  for (const filePath of new Set(candidates)) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed?.projectId && parsed.projectId !== 'remixed-project-id') {
          cachedFsConfig = {
            projectId: envProjectId || String(parsed.projectId),
            databaseId: envDatabaseId || String(parsed.firestoreDatabaseId || '(default)'),
            apiKey: envApiKey || String(parsed.apiKey || ''),
          };
          return cachedFsConfig;
        }
      }
    } catch {
      // Continue searching
    }
  }

  cachedFsConfig = {
    projectId: envProjectId || 'gen-lang-client-0570892458',
    databaseId: envDatabaseId || '(default)',
    apiKey: envApiKey || '',
  };
  return cachedFsConfig;
}

export function runWithRequestAuth<T>(ctx: RequestAuthContext, fn: () => T): T {
  return requestAuthStorage.run(ctx, fn);
}

export function getCurrentRequestAuth(): RequestAuthContext {
  return requestAuthStorage.getStore() || {};
}

export function getCurrentRequestBearerToken(): string | null {
  const token = requestAuthStorage.getStore()?.bearerToken;
  return token && token.split('.').length === 3 ? token : null;
}

export function isValidCollectionName(name: string): boolean {
  return typeof name === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(name);
}

export function isValidDocId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && /^[a-zA-Z0-9_\-:.]+$/.test(id) && !id.includes('..');
}

export function generateInternalUserId(uid: string): string {
  const hash = crypto.createHash('sha1').update(String(uid || '')).digest('hex').slice(0, 10).toUpperCase();
  return `USR-${hash}`;
}

export function isoToTimestampObj(iso?: string | null): { seconds: number; nanoseconds: number } {
  const parsed = iso ? Date.parse(iso) : Date.now();
  const safeMs = Number.isNaN(parsed) ? Date.now() : parsed;
  return {
    seconds: Math.floor(safeMs / 1000),
    nanoseconds: (safeMs % 1000) * 1_000_000,
  };
}

function getBaseDocumentsUrl(): string {
  const cfg = getFirestoreRestConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}/documents`;
}

function getBaseDatabaseUrl(): string {
  const cfg = getFirestoreRestConfig();
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${encodeURIComponent(cfg.databaseId)}`;
}

function encodeDocPath(collection: string, docId: string): string {
  return `${getBaseDocumentsUrl()}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
}

export function toFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { nullValue: null };
    if (Number.isInteger(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER) {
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
        values: val.filter((v) => v !== undefined).map((v) => toFirestoreValue(v)),
      },
    };
  }
  if (typeof val === 'object') {
    if (val.__serverTimestamp === true || typeof val._methodName === 'string') {
      return { timestampValue: new Date().toISOString() };
    }
    if (typeof val.seconds === 'number' && typeof val.nanoseconds === 'number' && Object.keys(val).length <= 3) {
      const ms = val.seconds * 1000 + Math.floor(val.nanoseconds / 1_000_000);
      return { timestampValue: new Date(ms).toISOString() };
    }
    if (typeof val.toMillis === 'function') {
      return { timestampValue: new Date(val.toMillis()).toISOString() };
    }
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function toFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

export function fromFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) {
    return isoToTimestampObj(String(val.timestampValue));
  }
  if ('arrayValue' in val) {
    const arr = val.arrayValue?.values;
    return Array.isArray(arr) ? arr.map((item) => fromFirestoreValue(item)) : [];
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  if ('referenceValue' in val) return String(val.referenceValue);
  if ('geoPointValue' in val) return val.geoPointValue;
  return null;
}

export function fromFirestoreDocument(docJson: any): { id: string; data: Record<string, any> } {
  const name = String(docJson?.name || '');
  const id = name.split('/').pop() || '';
  const data: Record<string, any> = {};
  const fields = docJson?.fields || {};
  for (const [k, v] of Object.entries(fields)) {
    data[k] = fromFirestoreValue(v);
  }
  return { id, data };
}

function resolveBearer(explicit?: string | null): string | null {
  if (explicit && explicit.split('.').length === 3) return explicit;
  return getCurrentRequestBearerToken();
}

function buildRestHeaders(bearerToken?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const token = resolveBearer(bearerToken);
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

function appendApiKey(url: string): string {
  const cfg = getFirestoreRestConfig();
  if (!cfg.apiKey) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}key=${encodeURIComponent(cfg.apiKey)}`;
}

function createFsError(message: string, status: number, code: string): Error & { status: number; code: string } {
  const err = new Error(message) as Error & { status: number; code: string };
  err.status = status;
  err.code = code;
  return err;
}

async function parseFsResponseError(res: Response, fallback: string): Promise<Error & { status: number; code: string }> {
  const body = await res.json().catch(() => ({}));
  const msg = body?.error?.message || fallback;
  const statusStr = String(body?.error?.status || '');
  let code = 'firestore-error';
  if (res.status === 403 || statusStr === 'PERMISSION_DENIED') code = 'permission-denied';
  else if (res.status === 401 || statusStr === 'UNAUTHENTICATED') code = 'unauthenticated';
  else if (res.status === 404 || statusStr === 'NOT_FOUND') code = 'not-found';
  else if (res.status === 409 || statusStr === 'ALREADY_EXISTS') code = 'already-exists';
  else if (res.status === 429 || statusStr === 'RESOURCE_EXHAUSTED') code = 'resource-exhausted';
  return createFsError(msg, res.status, code);
}

function toComparable(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val === 'object') {
    if (typeof val.seconds === 'number') {
      return val.seconds * 1000 + Math.floor((val.nanoseconds || 0) / 1_000_000);
    }
    if (typeof val.toMillis === 'function') return val.toMillis();
  }
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(val)) {
    const ms = Date.parse(val);
    if (!Number.isNaN(ms)) return ms;
  }
  return val;
}

function getFieldValue(obj: Record<string, any>, fieldPath: string): any {
  const parts = String(fieldPath || '').split('.');
  let curr: any = obj;
  for (const part of parts) {
    if (curr === null || curr === undefined || typeof curr !== 'object') return undefined;
    curr = curr[part];
  }
  return curr;
}

function matchesFilter(docData: Record<string, any>, filter: FsFilterSpec): boolean {
  const actual = getFieldValue(docData, filter.field);
  const expected = filter.value;
  switch (filter.op) {
    case '==':
      return actual === expected || (actual !== undefined && toComparable(actual) === toComparable(expected));
    case '!=':
      return actual !== expected && toComparable(actual) !== toComparable(expected);
    case '<':
      return actual !== undefined && actual !== null && toComparable(actual) < toComparable(expected);
    case '<=':
      return actual !== undefined && actual !== null && toComparable(actual) <= toComparable(expected);
    case '>':
      return actual !== undefined && actual !== null && toComparable(actual) > toComparable(expected);
    case '>=':
      return actual !== undefined && actual !== null && toComparable(actual) >= toComparable(expected);
    case 'in':
      return Array.isArray(expected) && expected.some((v) => v === actual || toComparable(v) === toComparable(actual));
    case 'not-in':
      return Array.isArray(expected) && !expected.some((v) => v === actual || toComparable(v) === toComparable(actual));
    case 'array-contains':
      return Array.isArray(actual) && actual.includes(expected);
    case 'array-contains-any':
      return Array.isArray(actual) && Array.isArray(expected) && expected.some((v) => actual.includes(v));
    default:
      return false;
  }
}

function mapOpToRest(op: FsWhereOp): string | null {
  switch (op) {
    case '<':
      return 'LESS_THAN';
    case '<=':
      return 'LESS_THAN_OR_EQUAL';
    case '==':
      return 'EQUAL';
    case '!=':
      return 'NOT_EQUAL';
    case '>=':
      return 'GREATER_THAN_OR_EQUAL';
    case '>':
      return 'GREATER_THAN';
    case 'array-contains':
      return 'ARRAY_CONTAINS';
    case 'in':
      return 'IN';
    case 'array-contains-any':
      return 'ARRAY_CONTAINS_ANY';
    case 'not-in':
      return 'NOT_IN';
    default:
      return null;
  }
}

export async function fsGetDoc(
  collection: string,
  docId: string,
  bearerToken?: string | null
): Promise<{ exists: boolean; id: string; data: Record<string, any> | null }> {
  const url = appendApiKey(encodeDocPath(collection, docId));
  const res = await fetch(url, {
    method: 'GET',
    headers: buildRestHeaders(bearerToken),
  });
  if (res.status === 404) {
    return { exists: false, id: docId, data: null };
  }
  if (!res.ok) {
    throw await parseFsResponseError(res, `Failed to read ${collection}/${docId}`);
  }
  const json = await res.json();
  const parsed = fromFirestoreDocument(json);
  return { exists: true, id: parsed.id || docId, data: parsed.data };
}

export async function fsListDocs(
  collection: string,
  options: { pageSize?: number; orderBy?: string; fetchAll?: boolean } = {},
  bearerToken?: string | null
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const structuredQuery: Record<string, any> = {
    from: [{ collectionId: collection }],
  };
  if (!options.fetchAll) {
    structuredQuery.limit = Math.max(1, Math.min(5000, Number(options.pageSize || 500)));
  }

  if (options.orderBy && typeof options.orderBy === 'string') {
    const parts = options.orderBy.trim().split(/\s+/);
    const fieldPath = parts[0];
    const dir = String(parts[1] || '').toLowerCase() === 'desc' ? 'DESCENDING' : 'ASCENDING';
    if (fieldPath) {
      structuredQuery.orderBy = [
        {
          field: { fieldPath },
          direction: dir,
        },
      ];
    }
  }

  // Use :runQuery instead of GET /documents/{collection} (ListDocuments), because Firestore REST
  // ListDocuments rejects public security-rule reads with 403 PERMISSION_DENIED while :runQuery
  // evaluates collection list rules properly.
  const queryUrl = appendApiKey(`${getBaseDocumentsUrl()}:runQuery`);
  const res = await fetch(queryUrl, {
    method: 'POST',
    headers: buildRestHeaders(bearerToken),
    body: JSON.stringify({ structuredQuery }),
  });
  if (res.status === 404) {
    return [];
  }
  if (!res.ok) {
    throw await parseFsResponseError(res, `Failed to list ${collection}`);
  }
  const json: any = await res.json().catch(() => []);
  if (!Array.isArray(json)) {
    return [];
  }
  return json
    .filter((entry: any) => entry?.document)
    .map((entry: any) => fromFirestoreDocument(entry.document));
}

export async function fsRunQuery(
  collection: string,
  options: FsQueryOptions = {},
  bearerToken?: string | null
): Promise<Array<{ id: string; data: Record<string, any> }>> {
  const filters = Array.isArray(options.filters) ? options.filters : [];
  const limitCount = options.limitCount ? Math.max(1, Math.min(5000, Number(options.limitCount))) : 500;

  if (filters.length === 0 && !options.orderByField) {
    return fsListDocs(collection, { pageSize: limitCount, fetchAll: options.fetchAll }, bearerToken);
  }

  const structuredQuery: Record<string, any> = {
    from: [{ collectionId: collection }],
    ...(options.fetchAll ? {} : { limit: limitCount }),
  };

  const restFilters = filters
    .map((f) => {
      const op = mapOpToRest(f.op);
      if (!op) return null;
      return {
        fieldFilter: {
          field: { fieldPath: f.field },
          op,
          value: toFirestoreValue(f.value),
        },
      };
    })
    .filter(Boolean);

  if (restFilters.length === 1) {
    structuredQuery.where = restFilters[0];
  } else if (restFilters.length > 1) {
    structuredQuery.where = {
      compositeFilter: {
        op: 'AND',
        filters: restFilters,
      },
    };
  }

  if (options.orderByField) {
    structuredQuery.orderBy = [
      {
        field: { fieldPath: options.orderByField },
        direction: options.orderByDir === 'desc' ? 'DESCENDING' : 'ASCENDING',
      },
    ];
  }

  const queryUrl = appendApiKey(`${getBaseDocumentsUrl()}:runQuery`);
  const res = await fetch(queryUrl, {
    method: 'POST',
    headers: buildRestHeaders(bearerToken),
    body: JSON.stringify({ structuredQuery }),
  });

  if (res.ok) {
    const json: any = await res.json().catch(() => []);
    if (!Array.isArray(json)) return [];
    const results = json
      .filter((entry: any) => entry?.document)
      .map((entry: any) => fromFirestoreDocument(entry.document));
    return results;
  }

  // Fallback for missing composite index (FAILED_PRECONDITION): list docs and filter/sort in-memory
  if (res.status === 400) {
    const body = await res.json().catch(() => ({}));
    const statusStr = String(body?.error?.status || '');
    if (statusStr === 'FAILED_PRECONDITION') {
      const allDocs = await fsListDocs(collection, { pageSize: Math.max(limitCount, 250) }, bearerToken);
      let filtered = allDocs.filter((d) => filters.every((f) => matchesFilter(d.data, f)));
      if (options.orderByField) {
        const field = options.orderByField;
        const dir = options.orderByDir === 'desc' ? -1 : 1;
        filtered = filtered.sort((a, b) => {
          const av = toComparable(getFieldValue(a.data, field));
          const bv = toComparable(getFieldValue(b.data, field));
          if (av === bv) return 0;
          if (av === undefined || av === null) return 1;
          if (bv === undefined || bv === null) return -1;
          return av < bv ? -dir : dir;
        });
      }
      return filtered.slice(0, limitCount);
    }
    throw createFsError(body?.error?.message || `Query failed on ${collection}`, res.status, 'invalid-argument');
  }

  throw await parseFsResponseError(res, `Failed to query ${collection}`);
}

export async function fsSetDoc(
  collection: string,
  docId: string,
  data: Record<string, any>,
  merge = false,
  bearerToken?: string | null
): Promise<{ id: string }> {
  const cleanFields = toFirestoreFields(data);
  const keys = Object.keys(data || {}).filter((k) => data[k] !== undefined);
  let url = encodeDocPath(collection, docId);
  if (merge && keys.length > 0) {
    const qs = new URLSearchParams();
    for (const key of keys) {
      qs.append('updateMask.fieldPaths', key);
    }
    url = `${url}?${qs.toString()}`;
  }
  const res = await fetch(appendApiKey(url), {
    method: 'PATCH',
    headers: buildRestHeaders(bearerToken),
    body: JSON.stringify({ fields: cleanFields }),
  });
  if (!res.ok) {
    throw await parseFsResponseError(res, `Failed to write ${collection}/${docId}`);
  }
  return { id: docId };
}

function generateFirestoreAutoId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = '';
  for (let i = 0; i < 20; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

export async function fsAddDoc(
  collection: string,
  data: Record<string, any>,
  bearerToken?: string | null
): Promise<{ id: string }> {
  const cleanFields = toFirestoreFields(data);
  const autoId = generateFirestoreAutoId();
  const url = appendApiKey(
    `${getBaseDocumentsUrl()}/${encodeURIComponent(collection)}?documentId=${encodeURIComponent(autoId)}`
  );
  const res = await fetch(url, {
    method: 'POST',
    headers: buildRestHeaders(bearerToken),
    body: JSON.stringify({ fields: cleanFields }),
  });
  if (!res.ok) {
    throw await parseFsResponseError(res, `Failed to create document in ${collection}`);
  }
  const json: any = await res.json().catch(() => ({}));
  const name = String(json?.name || '');
  const id = name.split('/').pop() || autoId;
  return { id };
}

function expandDottedUpdates(updates: Record<string, any>): Record<string, any> {
  const expanded: Record<string, any> = {};
  for (const [k, v] of Object.entries(updates || {})) {
    if (v === undefined) continue;
    if (!k.includes('.')) {
      expanded[k] = v;
      continue;
    }
    const parts = k.split('.').filter(Boolean);
    let cursor = expanded;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cursor[part] || typeof cursor[part] !== 'object' || Array.isArray(cursor[part])) {
        cursor[part] = {};
      }
      cursor = cursor[part];
    }
    cursor[parts[parts.length - 1]] = v;
  }
  return expanded;
}

export async function fsPatchDoc(
  collection: string,
  docId: string,
  updates: Record<string, any>,
  bearerToken?: string | null
): Promise<{ id: string }> {
  const keys = Object.keys(updates || {}).filter((k) => updates[k] !== undefined);
  if (keys.length === 0) return { id: docId };
  const qs = new URLSearchParams();
  for (const key of keys) {
    qs.append('updateMask.fieldPaths', key);
  }
  const expandedUpdates = expandDottedUpdates(updates);
  const url = appendApiKey(`${encodeDocPath(collection, docId)}?${qs.toString()}`);
  const res = await fetch(url, {
    method: 'PATCH',
    headers: buildRestHeaders(bearerToken),
    body: JSON.stringify({ fields: toFirestoreFields(expandedUpdates) }),
  });
  if (!res.ok) {
    throw await parseFsResponseError(res, `Failed to update ${collection}/${docId}`);
  }
  return { id: docId };
}

export async function fsDeleteDoc(
  collection: string,
  docId: string,
  bearerToken?: string | null
): Promise<{ id: string }> {
  const url = appendApiKey(encodeDocPath(collection, docId));
  const res = await fetch(url, {
    method: 'DELETE',
    headers: buildRestHeaders(bearerToken),
  });
  if (res.status === 404) {
    return { id: docId };
  }
  if (!res.ok) {
    throw await parseFsResponseError(res, `Failed to delete ${collection}/${docId}`);
  }
  return { id: docId };
}

export async function fsTestConnection(): Promise<boolean> {
  try {
    const res = await fsGetDoc('test', 'connection');
    return res.exists || true;
  } catch (err: any) {
    if (err?.code === 'permission-denied') return false;
    // Check base database reachability using :runQuery (not ListDocuments GET)
    try {
      const url = appendApiKey(`${getBaseDocumentsUrl()}:runQuery`);
      const probe = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'site_settings' }],
            limit: 1,
          },
        }),
      });
      return probe.ok || probe.status === 404;
    } catch {
      return false;
    }
  }
}

export { cachedAdminAppPromise };
