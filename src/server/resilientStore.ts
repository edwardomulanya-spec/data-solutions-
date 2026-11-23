import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DEFAULT_ROLES,
  DEFAULT_SITE_SETTINGS,
  STATIC_MAIN_OFFERS,
} from '../lib/initialData.js';
import { DEFAULT_SUBSCRIPTION_PLANS } from '../types/index.js';

export type MirrorFilterOp =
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

export interface MirrorFilterSpec {
  field: string;
  op: MirrorFilterOp;
  value: any;
}

export interface MirrorQueryOptions {
  filters?: MirrorFilterSpec[];
  orderByField?: string;
  orderByDir?: 'asc' | 'desc';
  limitCount?: number;
}

interface PersistedSnapshot {
  version: number;
  updatedAt: string;
  collections: Record<string, Record<string, Record<string, any>>>;
}

const DATA_FILENAME = 'vidziko-resilient-store.json';
const PRIMARY_DATA_DIR = path.join(process.cwd(), '.data');
const PRIMARY_DATA_PATH = path.join(PRIMARY_DATA_DIR, DATA_FILENAME);
const FALLBACK_TMP_PATH = path.join('/tmp', DATA_FILENAME);

let activePersistPath: string | null = null;
let loadedFromDisk = false;
let collectionsMap: Record<string, Record<string, Record<string, any>>> = {};
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let quotaCooldownUntil = 0;
let lastQuotaErrorReason = '';
let lastQuotaHitAt: string | null = null;

function nowTimestamp(): { seconds: number; nanoseconds: number } {
  const ms = Date.now();
  return {
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1_000_000,
  };
}

function resolveSentinels(val: any): any {
  if (val === null || val === undefined) return val;
  if (typeof val !== 'object') return val;
  if (val instanceof Date) {
    const ms = val.getTime();
    return {
      seconds: Math.floor(ms / 1000),
      nanoseconds: (ms % 1000) * 1_000_000,
    };
  }
  if (val.__serverTimestamp === true) {
    return nowTimestamp();
  }
  if (Array.isArray(val)) {
    return val.map(resolveSentinels);
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) {
      out[k] = resolveSentinels(v);
    }
  }
  return out;
}

function deepClone<T>(val: T): T {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  return JSON.parse(JSON.stringify(val));
}

function ensureBaselineDefaults() {
  if (!collectionsMap.bundles) collectionsMap.bundles = {};
  if (Object.keys(collectionsMap.bundles).length === 0) {
    for (const offer of STATIC_MAIN_OFFERS) {
      collectionsMap.bundles[offer.id] = {
        ...offer,
        createdAt: nowTimestamp(),
        updatedAt: nowTimestamp(),
      };
    }
  }

  if (!collectionsMap.site_settings) collectionsMap.site_settings = {};
  if (!collectionsMap.site_settings.general) {
    collectionsMap.site_settings.general = { ...DEFAULT_SITE_SETTINGS };
  }
  if (!collectionsMap.site_settings.roles_map) {
    const rMap: Record<string, any> = {};
    for (const r of DEFAULT_ROLES) rMap[r.roleId] = r;
    collectionsMap.site_settings.roles_map = rMap;
  }

  if (!collectionsMap.roles) collectionsMap.roles = {};
  if (Object.keys(collectionsMap.roles).length === 0) {
    for (const r of DEFAULT_ROLES) {
      collectionsMap.roles[r.roleId] = { ...r };
    }
  }

  if (!collectionsMap.subscription_plans) collectionsMap.subscription_plans = {};
  if (Object.keys(collectionsMap.subscription_plans).length === 0) {
    for (const p of DEFAULT_SUBSCRIPTION_PLANS) {
      collectionsMap.subscription_plans[p.id] = { ...p };
    }
  }

  if (!collectionsMap.admins) collectionsMap.admins = {};
  if (!collectionsMap.admins['fgCRw7s42WVIbOQ7p2GnJTbrVHe2']) {
    collectionsMap.admins['fgCRw7s42WVIbOQ7p2GnJTbrVHe2'] = {
      uid: 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2',
      email: 'omulanyaedward@gmail.com',
      role: 'super_admin',
      updatedAt: nowTimestamp(),
    };
  }
}

function ensureLoaded() {
  if (loadedFromDisk) return;
  loadedFromDisk = true;

  for (const candidate of [PRIMARY_DATA_PATH, FALLBACK_TMP_PATH]) {
    try {
      if (fs.existsSync(candidate)) {
        const raw = fs.readFileSync(candidate, 'utf8');
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PersistedSnapshot>;
          if (parsed && parsed.collections && typeof parsed.collections === 'object') {
            collectionsMap = parsed.collections;
            activePersistPath = candidate;
            break;
          }
        }
      }
    } catch {
      // Ignore corrupt/unreadable snapshot candidate
    }
  }

  ensureBaselineDefaults();
}

function flushToDiskNow() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  ensureLoaded();
  const payload: PersistedSnapshot = {
    version: 1,
    updatedAt: new Date().toISOString(),
    collections: collectionsMap,
  };
  const serialized = JSON.stringify(payload);

  const candidates = activePersistPath
    ? [activePersistPath, ...(activePersistPath === PRIMARY_DATA_PATH ? [FALLBACK_TMP_PATH] : [])]
    : [PRIMARY_DATA_PATH, FALLBACK_TMP_PATH];

  for (const targetPath of candidates) {
    try {
      const dir = path.dirname(targetPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpFile = `${targetPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, serialized, 'utf8');
      fs.renameSync(tmpFile, targetPath);
      activePersistPath = targetPath;
      return;
    } catch {
      // Fall back to next writable path (e.g. /tmp on serverless read-only filesystem)
    }
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushToDiskNow();
  }, 150);
  if (typeof flushTimer.unref === 'function') {
    flushTimer.unref();
  }
}

export function markFirestoreQuotaExceeded(reason?: string, cooldownMs = 90_000): void {
  quotaCooldownUntil = Date.now() + cooldownMs;
  lastQuotaHitAt = new Date().toISOString();
  lastQuotaErrorReason = reason || 'Cloud Firestore quota limit reached; serving from durable local mirror.';
}

export function isFirestoreQuotaCooldownActive(): boolean {
  return Date.now() < quotaCooldownUntil;
}

export function clearFirestoreQuotaCooldown(): void {
  quotaCooldownUntil = 0;
}

export function getFirestoreQuotaStatus() {
  return {
    quotaFallbackActive: isFirestoreQuotaCooldownActive(),
    cooldownRemainingSeconds: Math.max(0, Math.ceil((quotaCooldownUntil - Date.now()) / 1000)),
    lastQuotaHitAt,
    lastQuotaErrorReason: lastQuotaErrorReason || null,
  };
}

function getFieldValue(obj: Record<string, any> | null | undefined, dotPath: string): any {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = String(dotPath || '').split('.');
  let cur: any = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

function toComparableValue(val: any): any {
  if (val && typeof val === 'object' && typeof val.seconds === 'number') {
    return val.seconds * 1000 + Math.floor((val.nanoseconds || 0) / 1_000_000);
  }
  return val;
}

function matchesFilter(docData: Record<string, any>, filter: MirrorFilterSpec): boolean {
  const rawVal = getFieldValue(docData, filter.field);
  const left = toComparableValue(rawVal);
  const right = toComparableValue(filter.value);

  switch (filter.op) {
    case '==':
      if (right === null) return left === null || left === undefined;
      return left === right;
    case '!=':
      if (right === null) return left !== null && left !== undefined;
      return left !== right;
    case '<':
      return left !== undefined && left !== null && left < right;
    case '<=':
      return left !== undefined && left !== null && left <= right;
    case '>':
      return left !== undefined && left !== null && left > right;
    case '>=':
      return left !== undefined && left !== null && left >= right;
    case 'in':
      return Array.isArray(filter.value) && filter.value.includes(rawVal);
    case 'not-in':
      return Array.isArray(filter.value) && !filter.value.includes(rawVal);
    case 'array-contains':
      return Array.isArray(rawVal) && rawVal.includes(filter.value);
    case 'array-contains-any':
      return (
        Array.isArray(rawVal) &&
        Array.isArray(filter.value) &&
        filter.value.some((v) => rawVal.includes(v))
      );
    default:
      return true;
  }
}

export function generateMirrorDocId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(20);
  let id = '';
  for (let i = 0; i < 20; i++) {
    id += chars[bytes[i] % chars.length];
  }
  return id;
}

export function mirrorSyncDoc(collectionName: string, docId: string, data: Record<string, any> | null): void {
  ensureLoaded();
  if (!collectionsMap[collectionName]) {
    collectionsMap[collectionName] = {};
  }
  if (data === null) {
    delete collectionsMap[collectionName][docId];
  } else {
    collectionsMap[collectionName][docId] = deepClone(resolveSentinels(data));
  }
  scheduleFlush();
}

export function mirrorSyncQueryResults(
  collectionName: string,
  docs: Array<{ id: string; data: Record<string, any> }>,
  replaceUnfiltered = false
): void {
  ensureLoaded();
  if (!collectionsMap[collectionName]) {
    collectionsMap[collectionName] = {};
  }
  if (replaceUnfiltered && docs.length > 0) {
    const fresh: Record<string, Record<string, any>> = {};
    for (const d of docs) {
      fresh[d.id] = deepClone(d.data);
    }
    // Keep baseline static main offers merged into bundles collection
    if (collectionName === 'bundles') {
      for (const staticOffer of STATIC_MAIN_OFFERS) {
        if (!fresh[staticOffer.id]) {
          fresh[staticOffer.id] = { ...staticOffer };
        }
      }
    }
    collectionsMap[collectionName] = fresh;
  } else {
    for (const d of docs) {
      collectionsMap[collectionName][d.id] = deepClone(d.data);
    }
  }
  scheduleFlush();
}

export function resilientGetDoc(
  collectionName: string,
  docId: string
): { exists: boolean; id: string; data: Record<string, any> | null } {
  ensureLoaded();
  const col = collectionsMap[collectionName] || {};
  const found = col[docId];
  if (!found) {
    return { exists: false, id: docId, data: null };
  }
  return { exists: true, id: docId, data: deepClone(found) };
}

export function resilientQueryCollection(
  collectionName: string,
  options: MirrorQueryOptions = {}
): Array<{ id: string; data: Record<string, any> }> {
  ensureLoaded();
  const col = collectionsMap[collectionName] || {};
  let rows = Object.entries(col).map(([id, data]) => ({
    id,
    data: deepClone(data),
  }));

  if (Array.isArray(options.filters) && options.filters.length > 0) {
    rows = rows.filter((row) =>
      options.filters!.every((f) => (!f || !f.field || !f.op || f.value === undefined ? true : matchesFilter(row.data, f)))
    );
  }

  if (options.orderByField) {
    const dir = options.orderByDir === 'desc' ? -1 : 1;
    const field = options.orderByField;
    rows.sort((a, b) => {
      const av = toComparableValue(getFieldValue(a.data, field));
      const bv = toComparableValue(getFieldValue(b.data, field));
      if (av === bv) return 0;
      if (av === undefined || av === null) return 1;
      if (bv === undefined || bv === null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }

  if (typeof options.limitCount === 'number' && options.limitCount > 0) {
    rows = rows.slice(0, Math.min(options.limitCount, 5000));
  }

  return rows;
}

export function resilientSetDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>,
  merge = false
): { id: string } {
  ensureLoaded();
  if (!collectionsMap[collectionName]) {
    collectionsMap[collectionName] = {};
  }
  const cleanPayload = deepClone(resolveSentinels(data || {}));
  if (merge && collectionsMap[collectionName][docId]) {
    collectionsMap[collectionName][docId] = {
      ...collectionsMap[collectionName][docId],
      ...cleanPayload,
    };
  } else {
    collectionsMap[collectionName][docId] = cleanPayload;
  }
  flushToDiskNow();
  return { id: docId };
}

export function resilientAddDoc(
  collectionName: string,
  data: Record<string, any>
): { id: string } {
  const docId = generateMirrorDocId();
  return resilientSetDoc(collectionName, docId, data, false);
}

export function resilientUpdateDoc(
  collectionName: string,
  docId: string,
  data: Record<string, any>
): { id: string } {
  ensureLoaded();
  if (!collectionsMap[collectionName]) {
    collectionsMap[collectionName] = {};
  }
  const existing = collectionsMap[collectionName][docId] || {};
  collectionsMap[collectionName][docId] = {
    ...existing,
    ...deepClone(resolveSentinels(data || {})),
  };
  flushToDiskNow();
  return { id: docId };
}

export function resilientDeleteDoc(
  collectionName: string,
  docId: string
): { id: string } {
  ensureLoaded();
  if (collectionsMap[collectionName]) {
    delete collectionsMap[collectionName][docId];
    flushToDiskNow();
  }
  return { id: docId };
}
