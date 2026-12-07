import type Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

export const SQLITE_DATA_ENV_KEY = 'sqlite_data_path';
export const DEFAULT_SQLITE_DATA_KEY = 'dat_sqlite3';

let dbInstance: Database.Database | null = null;
let schemaInitialized = false;
let activeSqliteDriver: 'better-sqlite3' | 'node:sqlite' | 'sql.js' | 'uninitialized' = 'uninitialized';
let cachedSqlJsFactory: any = null;
let pendingSqlJsLoad: Promise<any> | null = null;
let lastSqliteInitError: string | null = null;

function getSafeRequire(): NodeRequire {
  try {
    const metaUrl =
      typeof import.meta !== 'undefined' && typeof import.meta.url === 'string' && import.meta.url
        ? import.meta.url
        : pathToFileURL(path.join(process.cwd(), 'package.json')).href;
    return createRequire(metaUrl);
  } catch {
    if (typeof require === 'function') {
      return require;
    }
    throw new Error('Module loader require() is unavailable in this runtime.');
  }
}

function findPrebuiltBetterSqliteBinding(): string | null {
  const isMusl = (() => {
    if (process.platform !== 'linux') return false;
    try {
      const maps = fs.readFileSync('/proc/self/maps', 'latin1');
      if (/\/ld-musl-[^/\s]*\.so/.test(maps)) return true;
      if (/\/(?:ld-linux[^/\s]*|libc)\.so\.\d/.test(maps)) return false;
    } catch {
      // Ignore probe error
    }
    return false;
  })();

  const target = `${isMusl ? 'linuxmusl' : process.platform}-${process.arch}`;
  const candidateRelPaths = [
    path.join('node_modules', 'better-sqlite3', 'prebuilds', `${target}.node`),
    path.join('node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'),
  ];

  const baseDirs = new Set<string>([process.cwd()]);
  try {
    if (typeof import.meta !== 'undefined' && typeof import.meta.url === 'string' && import.meta.url) {
      let dir = path.dirname(new URL(import.meta.url).pathname);
      for (let i = 0; i < 6; i++) {
        baseDirs.add(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  } catch {
    // Ignore URL resolution error
  }

  for (const base of baseDirs) {
    for (const rel of candidateRelPaths) {
      const full = path.join(base, rel);
      if (fs.existsSync(full)) {
        return full;
      }
    }
  }
  return null;
}

function normalizeSqliteBindValue(val: unknown): any {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'number' || typeof val === 'string' || typeof val === 'bigint' || Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return val;
  }
  return String(val);
}

function normalizeSqliteBindArgs(args: any[]): any[] {
  if (args.length === 1 && Array.isArray(args[0])) {
    return args[0].map(normalizeSqliteBindValue);
  }
  return args.map(normalizeSqliteBindValue);
}

function openNodeSqliteCompat(dbPath: string, options?: { readonly?: boolean }): Database.Database {
  const req = getSafeRequire();
  const nodeSqlite = req('node:sqlite') as { DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => any };
  const rawDb = options?.readonly
    ? new nodeSqlite.DatabaseSync(dbPath, { readOnly: true })
    : new nodeSqlite.DatabaseSync(dbPath);
  let txDepth = 0;

  const compat: any = {
    open: true,
    readonly: Boolean(options?.readonly),
    name: dbPath,
    inTransaction: false,
    prepare(sql: string) {
      const stmt = rawDb.prepare(sql);
      return {
        run(...args: any[]) {
          const bound = normalizeSqliteBindArgs(args);
          const res = stmt.run(...bound);
          return {
            changes: Number(res?.changes ?? 0),
            lastInsertRowid:
              typeof res?.lastInsertRowid === 'bigint'
                ? Number(res.lastInsertRowid)
                : (res?.lastInsertRowid ?? 0),
          };
        },
        get(...args: any[]) {
          const bound = normalizeSqliteBindArgs(args);
          const row = stmt.get(...bound);
          return row && typeof row === 'object' ? { ...row } : row;
        },
        all(...args: any[]) {
          const bound = normalizeSqliteBindArgs(args);
          const rows = stmt.all(...bound);
          return Array.isArray(rows) ? rows.map((r) => (r && typeof r === 'object' ? { ...r } : r)) : [];
        },
      };
    },
    exec(sql: string) {
      rawDb.exec(sql);
      return compat;
    },
    pragma(pragmaSql: string, pragmaOpts?: { simple?: boolean }) {
      const clean = String(pragmaSql || '').trim();
      if (!clean) return undefined;
      if (clean.includes('=')) {
        rawDb.exec(`PRAGMA ${clean}`);
        return undefined;
      }
      const rows = compat.prepare(`PRAGMA ${clean}`).all();
      if (pragmaOpts?.simple) {
        const first = rows[0];
        if (first && typeof first === 'object') {
          return Object.values(first)[0];
        }
        return first;
      }
      return rows;
    },
    transaction<T extends (...args: any[]) => any>(fn: T) {
      const runTx = (...args: Parameters<T>): ReturnType<T> => {
        const isRoot = txDepth === 0;
        const spName = `vzk_sp_${txDepth}`;
        txDepth += 1;
        compat.inTransaction = true;
        rawDb.exec(isRoot ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`);
        try {
          const result = fn(...args);
          rawDb.exec(isRoot ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
          return result;
        } catch (err) {
          try {
            if (isRoot) {
              rawDb.exec('ROLLBACK');
            } else {
              rawDb.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
            }
          } catch {
            // Ignore rollback error
          }
          throw err;
        } finally {
          txDepth = Math.max(0, txDepth - 1);
          compat.inTransaction = txDepth > 0;
        }
      };
      const wrapped = runTx as any;
      wrapped.default = runTx;
      wrapped.deferred = runTx;
      wrapped.immediate = runTx;
      wrapped.exclusive = runTx;
      return wrapped;
    },
    close() {
      compat.open = false;
      try {
        rawDb.close();
      } catch {
        // Ignore if already closed on Node 24/26 DatabaseSync
      }
      return compat;
    },
  };

  activeSqliteDriver = 'node:sqlite';
  return compat as Database.Database;
}

function openSqlJsCompat(dbPath: string, options?: { readonly?: boolean }): Database.Database {
  if (!cachedSqlJsFactory) {
    throw new Error('sql.js runtime not yet initialized. Call ensureSqliteReady() first.');
  }
  const existingBytes = fs.existsSync(dbPath) ? new Uint8Array(fs.readFileSync(dbPath)) : undefined;
  const rawDb = existingBytes ? new cachedSqlJsFactory.Database(existingBytes) : new cachedSqlJsFactory.Database();
  let txDepth = 0;

  const persistIfWritable = () => {
    if (options?.readonly || txDepth > 0) return;
    try {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const data = rawDb.export();
      fs.writeFileSync(dbPath, Buffer.from(data));
    } catch (persistErr) {
      console.error('[SQLite sql.js] Failed to flush database file:', persistErr);
    }
  };

  const isWriteSql = (sql: string) =>
    /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM|REINDEX)/i.test(sql);

  const compat: any = {
    open: true,
    readonly: Boolean(options?.readonly),
    name: dbPath,
    inTransaction: false,
    prepare(sql: string) {
      return {
        run(...args: any[]) {
          const bound = normalizeSqliteBindArgs(args);
          const stmt = rawDb.prepare(sql);
          try {
            if (bound.length > 0) stmt.bind(bound);
            while (stmt.step()) {
              // drain any returning rows
            }
          } finally {
            stmt.free();
          }
          const changes = Number(rawDb.getRowsModified?.() ?? 0);
          let lastInsertRowid: number | bigint = 0;
          try {
            const idRes = rawDb.exec('SELECT last_insert_rowid() AS id');
            const val = idRes?.[0]?.values?.[0]?.[0];
            if (typeof val === 'number') lastInsertRowid = val;
          } catch {
            // Ignore rowid probe
          }
          if (txDepth === 0) persistIfWritable();
          return { changes, lastInsertRowid };
        },
        get(...args: any[]) {
          const bound = normalizeSqliteBindArgs(args);
          const stmt = rawDb.prepare(sql);
          try {
            if (bound.length > 0) stmt.bind(bound);
            if (!stmt.step()) return undefined;
            return { ...stmt.getAsObject() };
          } finally {
            stmt.free();
          }
        },
        all(...args: any[]) {
          const bound = normalizeSqliteBindArgs(args);
          const stmt = rawDb.prepare(sql);
          const rows: any[] = [];
          try {
            if (bound.length > 0) stmt.bind(bound);
            while (stmt.step()) {
              rows.push({ ...stmt.getAsObject() });
            }
          } finally {
            stmt.free();
          }
          return rows;
        },
      };
    },
    exec(sql: string) {
      rawDb.exec(sql);
      if (txDepth === 0 && isWriteSql(sql)) {
        persistIfWritable();
      }
      return compat;
    },
    pragma(pragmaSql: string, pragmaOpts?: { simple?: boolean }) {
      const clean = String(pragmaSql || '').trim();
      if (!clean) return undefined;
      if (clean.includes('=')) {
        try {
          rawDb.exec(`PRAGMA ${clean}`);
        } catch {
          // Ignore unsupported pragmas in WASM SQLite
        }
        return undefined;
      }
      const rows = compat.prepare(`PRAGMA ${clean}`).all();
      if (pragmaOpts?.simple) {
        const first = rows[0];
        if (first && typeof first === 'object') {
          return Object.values(first)[0];
        }
        return first;
      }
      return rows;
    },
    transaction<T extends (...args: any[]) => any>(fn: T) {
      const runTx = (...args: Parameters<T>): ReturnType<T> => {
        const isRoot = txDepth === 0;
        const spName = `vzk_sp_${txDepth}`;
        txDepth += 1;
        compat.inTransaction = true;
        rawDb.exec(isRoot ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`);
        try {
          const result = fn(...args);
          rawDb.exec(isRoot ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
          return result;
        } catch (err) {
          try {
            if (isRoot) {
              rawDb.exec('ROLLBACK');
            } else {
              rawDb.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
            }
          } catch {
            // Ignore rollback error
          }
          throw err;
        } finally {
          txDepth = Math.max(0, txDepth - 1);
          compat.inTransaction = txDepth > 0;
          if (isRoot) persistIfWritable();
        }
      };
      const wrapped = runTx as any;
      wrapped.default = runTx;
      wrapped.deferred = runTx;
      wrapped.immediate = runTx;
      wrapped.exclusive = runTx;
      return wrapped;
    },
    close() {
      persistIfWritable();
      compat.open = false;
      rawDb.close();
      return compat;
    },
  };

  activeSqliteDriver = 'sql.js';
  return compat as Database.Database;
}

function openSqliteDatabase(dbPath: string, options?: { readonly?: boolean }): Database.Database {
  let betterErr: unknown = null;
  try {
    const req = getSafeRequire();
    const BetterSqlite = req('better-sqlite3') as typeof Database;
    try {
      const instance = new BetterSqlite(dbPath, options as any);
      activeSqliteDriver = 'better-sqlite3';
      lastSqliteInitError = null;
      return instance;
    } catch (firstOpenErr) {
      const nativeBinding = findPrebuiltBetterSqliteBinding();
      if (nativeBinding) {
        const instance = new BetterSqlite(dbPath, { ...(options || {}), nativeBinding } as any);
        activeSqliteDriver = 'better-sqlite3';
        lastSqliteInitError = null;
        return instance;
      }
      throw firstOpenErr;
    }
  } catch (err) {
    betterErr = err;
  }

  let nodeSqliteErr: unknown = null;
  try {
    const instance = openNodeSqliteCompat(dbPath, options);
    lastSqliteInitError = null;
    return instance;
  } catch (err) {
    nodeSqliteErr = err;
  }

  if (cachedSqlJsFactory) {
    try {
      const instance = openSqlJsCompat(dbPath, options);
      lastSqliteInitError = null;
      return instance;
    } catch (sqlJsErr: any) {
      const bMsg = betterErr instanceof Error ? betterErr.message : String(betterErr || '');
      const nMsg = nodeSqliteErr instanceof Error ? nodeSqliteErr.message : String(nodeSqliteErr || '');
      const sMsg = sqlJsErr instanceof Error ? sqlJsErr.message : String(sqlJsErr || '');
      const fullErr = `Unable to initialize SQLite driver (better-sqlite3: ${bMsg}; node:sqlite: ${nMsg}; sql.js: ${sMsg}).`;
      lastSqliteInitError = fullErr;
      throw new Error(fullErr);
    }
  }

  const bMsg = betterErr instanceof Error ? betterErr.message : String(betterErr || '');
  const nMsg = nodeSqliteErr instanceof Error ? nodeSqliteErr.message : String(nodeSqliteErr || '');
  const fullErr = `Unable to initialize SQLite driver (better-sqlite3: ${bMsg}; node:sqlite: ${nMsg}).`;
  lastSqliteInitError = fullErr;
  throw new Error(fullErr);
}

export async function ensureSqliteReady(): Promise<boolean> {
  if (dbInstance && schemaInitialized) {
    return true;
  }
  try {
    getSqliteDb();
    return true;
  } catch (syncErr) {
    if (!cachedSqlJsFactory) {
      if (!pendingSqlJsLoad) {
        pendingSqlJsLoad = import('sql.js/dist/sql-wasm-inline.js')
          .then(async (mod: any) => {
            const init = mod?.default || mod;
            if (typeof init !== 'function') {
              throw new Error('sql-wasm-inline.js loaded without initializer function.');
            }
            cachedSqlJsFactory = await init();
            return cachedSqlJsFactory;
          })
          .catch((err) => {
            pendingSqlJsLoad = null;
            throw err;
          });
      }
      try {
        await pendingSqlJsLoad;
      } catch (wasmErr: any) {
        const sMsg = syncErr instanceof Error ? syncErr.message : String(syncErr || '');
        const wMsg = wasmErr instanceof Error ? wasmErr.message : String(wasmErr || '');
        lastSqliteInitError = `${sMsg}; sql-wasm-inline fallback failed: ${wMsg}`;
        console.error('[SQLite Init Error]:', lastSqliteInitError);
        return false;
      }
    }

    try {
      getSqliteDb();
      return true;
    } catch (finalErr: any) {
      lastSqliteInitError = finalErr instanceof Error ? finalErr.message : String(finalErr || '');
      console.error('[SQLite Init Error]:', lastSqliteInitError);
      return false;
    }
  }
}

export function getLastSqliteInitError(): string | null {
  return lastSqliteInitError;
}

export function getActiveSqliteDriverName(): 'better-sqlite3' | 'node:sqlite' | 'sql.js' | 'uninitialized' {
  return activeSqliteDriver;
}

function isDirWritable(dirPath: string): boolean {
  try {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
    const probeFile = path.join(dirPath, `.write-test-${process.pid}`);
    fs.writeFileSync(probeFile, '1');
    fs.unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

function resolveConfiguredPath(rawValue: string): string {
  const clean = rawValue.trim() || DEFAULT_SQLITE_DATA_KEY;
  const looksLikeFilePath =
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.startsWith('.') ||
    /\.(db|sqlite|sqlite3)$/i.test(clean);

  if (looksLikeFilePath) {
    return path.isAbsolute(clean) ? clean : path.resolve(process.cwd(), clean);
  }

  // Literal storage key such as dat_sqlite3 -> data/dat_sqlite3.db
  return path.resolve(process.cwd(), 'data', `${clean.toLowerCase()}.db`);
}

function migrateLegacyDbIfNeeded(targetDbPath: string): void {
  if (fs.existsSync(targetDbPath)) return;

  const candidates = [
    path.resolve(process.cwd(), 'data', `${DEFAULT_SQLITE_DATA_KEY}.db`),
    path.resolve(process.cwd(), 'data', 'DAT_SQLITE3.db'),
    path.resolve(process.cwd(), 'data', 'vidziko.db'),
  ].filter((p) => path.resolve(p) !== path.resolve(targetDbPath) && fs.existsSync(p));

  if (candidates.length === 0) return;

  const sourcePath = candidates[0];
  try {
    // Checkpoint any WAL frames into the primary file before copying so zero data is lost
    try {
      const legacy = openSqliteDatabase(sourcePath, { readonly: false });
      legacy.pragma('wal_checkpoint(TRUNCATE)');
      legacy.close();
    } catch {
      // Source may live on a read-only filesystem; copy main + sidecar files directly
    }
    fs.copyFileSync(sourcePath, targetDbPath);
    for (const suffix of ['-wal', '-shm']) {
      const srcSidecar = `${sourcePath}${suffix}`;
      if (fs.existsSync(srcSidecar)) {
        fs.copyFileSync(srcSidecar, `${targetDbPath}${suffix}`);
      }
    }
  } catch {
    // Ignore migration copy failure and fall back to fresh initialization
  }
}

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

export function getSqliteDataKey(): string {
  const raw = readEnvAnyCase(['sqlite_data_path', 'sqlite_db_path']) || DEFAULT_SQLITE_DATA_KEY;
  const looksLikeFilePath =
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.startsWith('.') ||
    /\.(db|sqlite|sqlite3)$/i.test(raw);
  return looksLikeFilePath ? raw : raw.toLowerCase();
}

export function getSqliteDbPath(): string {
  const configured = getSqliteDataKey();
  const preferred = resolveConfiguredPath(configured);
  const preferredDir = path.dirname(preferred);

  const isVercelServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
  if (!isVercelServerless && isDirWritable(preferredDir)) {
    return preferred;
  }

  // On Vercel/Lambda, only use configured path directly if user explicitly provided an absolute writable path (e.g. /tmp/...)
  if (path.isAbsolute(configured) && isDirWritable(preferredDir)) {
    return preferred;
  }

  // Serverless / read-only filesystem fallback (e.g., Vercel /var/task -> /tmp/vidziko-sqlite)
  return path.join(os.tmpdir(), 'vidziko-sqlite', path.basename(preferred));
}

export function getSqliteDb(): Database.Database {
  if (dbInstance && schemaInitialized) {
    return dbInstance;
  }

  const dbPath = getSqliteDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  migrateLegacyDbIfNeeded(dbPath);

  const db = openSqliteDatabase(dbPath);
  for (const pragmaSql of [
    'journal_mode = WAL',
    'synchronous = NORMAL',
    'busy_timeout = 10000',
    'cache_size = -64000',
    'temp_store = MEMORY',
    'mmap_size = 268435456',
    'foreign_keys = ON',
  ]) {
    try {
      db.pragma(pragmaSql);
    } catch {
      // Serverless /tmp filesystems may reject mmap_size or WAL; continue safely
    }
  }

  initializeSchema(db);
  runInitialMigrationsAndSeed(db);

  dbInstance = db;
  schemaInitialized = true;
  return db;
}

export function isSqliteConnected(): boolean {
  try {
    const db = getSqliteDb();
    const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
    const ok = row?.ok === 1;
    if (ok) lastSqliteInitError = null;
    return ok;
  } catch (err: any) {
    lastSqliteInitError = err instanceof Error ? err.message : String(err || 'SQLite connection check failed.');
    console.error('[SQLite Connection Check Error]:', lastSqliteInitError);
    return false;
  }
}

export function closeSqliteDb(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // Ignore close error
    }
    dbInstance = null;
    schemaInitialized = false;
  }
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      key TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      uid TEXT PRIMARY KEY,
      internal_id TEXT UNIQUE NOT NULL,
      email TEXT NOT NULL,
      auth_email TEXT,
      display_name TEXT NOT NULL,
      phone TEXT,
      photo_url TEXT,
      auth_provider TEXT NOT NULL DEFAULT 'password',
      status TEXT NOT NULL DEFAULT 'approved',
      role TEXT NOT NULL DEFAULT 'user',
      account_intent TEXT NOT NULL DEFAULT 'customer',
      referral_code TEXT,
      store_id TEXT,
      store_slug TEXT,
      store_number TEXT,
      email_verified INTEGER NOT NULL DEFAULT 0,
      last_login_at TEXT,
      approved_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
    CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
    CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
    CREATE INDEX IF NOT EXISTS idx_users_store_id ON users(store_id);

    CREATE TABLE IF NOT EXISTS user_credentials (
      uid TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      auth_email TEXT,
      password_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_creds_email ON user_credentials(email);
    CREATE INDEX IF NOT EXISTS idx_user_creds_auth_email ON user_credentials(auth_email);

    CREATE TABLE IF NOT EXISTS admins (
      uid TEXT PRIMARY KEY,
      email TEXT,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deleted_accounts (
      uid TEXT PRIMARY KEY,
      deleted_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stores (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      store_number TEXT,
      owner_uid TEXT NOT NULL,
      owner_email TEXT NOT NULL,
      contact_email TEXT,
      contact_phone TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      verified INTEGER NOT NULL DEFAULT 0,
      total_sales REAL NOT NULL DEFAULT 0,
      today_sales REAL NOT NULL DEFAULT 0,
      orders_count INTEGER NOT NULL DEFAULT 0,
      subscription_plan TEXT,
      subscription_status TEXT DEFAULT 'pending_payment',
      subscription_duration_days INTEGER DEFAULT 30,
      subscription_activated_at TEXT,
      subscription_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stores_owner_uid ON stores(owner_uid);
    CREATE INDEX IF NOT EXISTS idx_stores_owner_email ON stores(owner_email);
    CREATE INDEX IF NOT EXISTS idx_stores_slug ON stores(slug);
    CREATE INDEX IF NOT EXISTS idx_stores_active ON stores(active);

    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      network TEXT NOT NULL DEFAULT 'saf',
      network_name TEXT NOT NULL DEFAULT 'Safaricom',
      category TEXT NOT NULL DEFAULT 'data',
      offer_category TEXT DEFAULT 'bingwa',
      data_quantity TEXT,
      validity TEXT NOT NULL,
      price REAL NOT NULL,
      original_price REAL,
      commission REAL NOT NULL DEFAULT 0,
      image_url TEXT,
      tag TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      featured INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 99,
      store_id TEXT,
      store_owner_uid TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_offers_store_id ON offers(store_id);
    CREATE INDEX IF NOT EXISTS idx_offers_network ON offers(network);
    CREATE INDEX IF NOT EXISTS idx_offers_category ON offers(category);
    CREATE INDEX IF NOT EXISTS idx_offers_active ON offers(active);
    CREATE INDEX IF NOT EXISTS idx_offers_store_active ON offers(store_id, active);

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_type TEXT NOT NULL DEFAULT 'guest',
      user_id TEXT,
      user_email TEXT,
      offer_id TEXT,
      bundle_name TEXT NOT NULL,
      network TEXT NOT NULL,
      category TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price REAL NOT NULL DEFAULT 0,
      amount REAL NOT NULL,
      discount_amount REAL NOT NULL DEFAULT 0,
      referral_code TEXT,
      purchase_type TEXT NOT NULL DEFAULT 'self',
      recipient_phone TEXT NOT NULL,
      payer_phone TEXT NOT NULL,
      payment_method_type TEXT DEFAULT 'till',
      shortcode_used TEXT,
      account_reference TEXT,
      checkout_request_id TEXT,
      mpesa_ref TEXT,
      callback_confirmed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      payment_status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
      fulfilment_status TEXT NOT NULL DEFAULT 'PENDING',
      store_id TEXT,
      store_name TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders(user_id);
    CREATE INDEX IF NOT EXISTS idx_orders_store_id ON orders(store_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
    CREATE INDEX IF NOT EXISTS idx_orders_checkout_id ON orders(checkout_request_id);
    CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_store_created ON orders(store_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(user_id, created_at);

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      order_id TEXT,
      user_id TEXT,
      payment_method TEXT NOT NULL,
      amount REAL NOT NULL,
      mpesa_code TEXT,
      checkout_request_id TEXT UNIQUE,
      merchant_request_id TEXT,
      receipt_number TEXT,
      payer_phone TEXT,
      paybill_or_till TEXT,
      account_reference TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      callback_response TEXT,
      transaction_date TEXT,
      verified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(order_id);
    CREATE INDEX IF NOT EXISTS idx_payments_user_id ON payments(user_id);
    CREATE INDEX IF NOT EXISTS idx_payments_mpesa_code ON payments(mpesa_code);
    CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);

    CREATE TABLE IF NOT EXISTS payment_callbacks (
      checkout_request_id TEXT PRIMARY KEY,
      merchant_request_id TEXT,
      order_id TEXT,
      original_order_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      callback_confirmed INTEGER NOT NULL DEFAULT 0,
      result_code INTEGER,
      result_desc TEXT,
      mpesa_ref TEXT,
      paid_amount REAL,
      callback_phone TEXT,
      transaction_date TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_callbacks_order_id ON payment_callbacks(order_id);

    CREATE TABLE IF NOT EXISTS order_status_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL,
      previous_status TEXT,
      new_status TEXT NOT NULL,
      payment_status TEXT,
      fulfilment_status TEXT,
      note TEXT,
      actor_uid TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_order_history_order_id ON order_status_history(order_id);

    CREATE TABLE IF NOT EXISTS referral_codes (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      assigned_user_id TEXT,
      discount_amount REAL NOT NULL DEFAULT 0,
      discount_percent REAL NOT NULL DEFAULT 0,
      commission_percent REAL NOT NULL DEFAULT 0,
      usage_count INTEGER NOT NULL DEFAULT 0,
      total_earnings REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_referrals_code ON referral_codes(code);

    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      bundle_id TEXT NOT NULL,
      user_id TEXT,
      rating INTEGER NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_reviews_bundle_id ON reviews(bundle_id);

    CREATE TABLE IF NOT EXISTS subscription_plans (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price REAL NOT NULL,
      duration_days INTEGER NOT NULL DEFAULT 30,
      active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      role_id TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS site_settings (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS account_lookups (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      uid TEXT NOT NULL,
      auth_email TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lookups_uid ON account_lookups(uid);

    CREATE TABLE IF NOT EXISTS account_change_requests (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_change_req_uid ON account_change_requests(uid);

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      updated_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_uid TEXT,
      actor_email TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_logs_created ON admin_activity_logs(created_at);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'info',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id);

    CREATE TABLE IF NOT EXISTS email_otps (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      purpose TEXT NOT NULL,
      uid TEXT,
      code_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      expires_at TEXT NOT NULL,
      verified_at TEXT,
      consumed_at TEXT,
      created_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_email_otps_lookup ON email_otps(email, purpose, created_at);

    CREATE TABLE IF NOT EXISTS email_logs (
      id TEXT PRIMARY KEY,
      recipient_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL,
      message_id TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_email_logs_recipient ON email_logs(recipient_email, created_at);

    CREATE TABLE IF NOT EXISTS voucher_codes (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      discount_amount REAL NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_wallets (
      uid TEXT PRIMARY KEY,
      store_id TEXT,
      store_name TEXT,
      store_slug TEXT,
      owner_email TEXT,
      owner_name TEXT,
      phone TEXT,
      balance REAL NOT NULL DEFAULT 0,
      total_credited REAL NOT NULL DEFAULT 0,
      total_withdrawn REAL NOT NULL DEFAULT 0,
      pending_withdrawal REAL NOT NULL DEFAULT 0,
      available_balance REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_store_wallets_store_id ON store_wallets(store_id);

    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      store_id TEXT,
      type TEXT NOT NULL DEFAULT 'commission_credit',
      amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      phone TEXT,
      mpesa_receipt TEXT,
      week_label TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_uid ON wallet_transactions(uid);
    CREATE INDEX IF NOT EXISTS idx_wallet_tx_status ON wallet_transactions(status);

    CREATE TABLE IF NOT EXISTS store_subscriptions (
      id TEXT PRIMARY KEY,
      store_id TEXT NOT NULL,
      store_name TEXT,
      store_slug TEXT,
      owner_uid TEXT NOT NULL,
      owner_email TEXT,
      plan_id TEXT NOT NULL,
      plan_name TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      duration_days INTEGER NOT NULL DEFAULT 30,
      status TEXT NOT NULL DEFAULT 'active',
      mpesa_receipt TEXT,
      order_id TEXT,
      activated_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_store_subs_store ON store_subscriptions(store_id, status, expires_at);
    CREATE INDEX IF NOT EXISTS idx_store_subs_owner ON store_subscriptions(owner_uid, created_at);

    CREATE TABLE IF NOT EXISTS kv_docs (
      collection_name TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      data_json TEXT NOT NULL,
      PRIMARY KEY (collection_name, doc_id)
    );
  `);

  // Safe forward-compatible column migrations for existing databases
  const storeCols = new Set(
    (db.prepare('PRAGMA table_info(stores)').all() as Array<{ name: string }>).map((c) => c.name)
  );
  const alterStoreCols: Array<[string, string]> = [
    ['subscription_plan', 'TEXT'],
    ['subscription_status', "TEXT DEFAULT 'pending_payment'"],
    ['subscription_duration_days', 'INTEGER DEFAULT 30'],
    ['subscription_activated_at', 'TEXT'],
    ['subscription_expires_at', 'TEXT'],
  ];
  for (const [colName, colDef] of alterStoreCols) {
    if (!storeCols.has(colName)) {
      db.exec(`ALTER TABLE stores ADD COLUMN ${colName} ${colDef}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stores_sub_status_exp ON stores(subscription_status, subscription_expires_at)`);

  const offerCols = new Set(
    (db.prepare('PRAGMA table_info(offers)').all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!offerCols.has('commission')) {
    db.exec('ALTER TABLE offers ADD COLUMN commission REAL NOT NULL DEFAULT 0');
  }
}

function toTimestampObj(iso: string): { seconds: number; nanoseconds: number } {
  const ms = Date.parse(iso);
  const safeMs = Number.isNaN(ms) ? Date.now() : ms;
  return {
    seconds: Math.floor(safeMs / 1000),
    nanoseconds: (safeMs % 1000) * 1_000_000,
  };
}

function runInitialMigrationsAndSeed(db: Database.Database): void {
  const seedKey = 'v1_initial_seed';
  const existing = db.prepare('SELECT key FROM schema_migrations WHERE key = ?').get(seedKey) as { key?: string } | undefined;

  if (!existing?.key) {
    const nowIso = new Date().toISOString();
    const nowTs = toTimestampObj(nowIso);

    const tx = db.transaction(() => {
    const defaultRoles = [
      {
        id: 'super_admin',
        roleId: 'super_admin',
        name: 'Super Administrator',
        description: 'Full uninhibited access across all modules, settings, RBAC, and financials.',
        permissions: {
          manage_bundles: true,
          manage_orders: true,
          approve_users: true,
          manage_referrals: true,
          manage_site_content: true,
          manage_roles_permissions: true,
          view_analytics: true,
        },
        isSystem: true,
      },
      {
        id: 'admin',
        roleId: 'admin',
        name: 'Store Administrator',
        description: 'Manage products, fulfill orders, review user approvals, and update site content.',
        permissions: {
          manage_bundles: true,
          manage_orders: true,
          approve_users: true,
          manage_referrals: true,
          manage_site_content: true,
          manage_roles_permissions: false,
          view_analytics: true,
        },
        isSystem: true,
      },
      {
        id: 'manager',
        roleId: 'manager',
        name: 'Operations Manager',
        description: 'Review orders, approve pending members, and generate referral codes.',
        permissions: {
          manage_bundles: true,
          manage_orders: true,
          approve_users: true,
          manage_referrals: true,
          manage_site_content: false,
          manage_roles_permissions: false,
          view_analytics: true,
        },
      },
      {
        id: 'support',
        roleId: 'support',
        name: 'Support Agent',
        description: 'Track orders, assist customers, and view bundle inventories.',
        permissions: {
          manage_bundles: false,
          manage_orders: true,
          approve_users: false,
          manage_referrals: false,
          manage_site_content: false,
          manage_roles_permissions: false,
          view_analytics: false,
        },
      },
      {
        id: 'agent',
        roleId: 'agent',
        name: 'Referral Agent',
        description: 'Approved affiliate agent managing personal promo codes and referral statistics.',
        permissions: {
          manage_bundles: false,
          manage_orders: false,
          approve_users: false,
          manage_referrals: false,
          manage_site_content: false,
          manage_roles_permissions: false,
          view_analytics: true,
        },
      },
    ];

    const insertRole = db.prepare(`
      INSERT OR IGNORE INTO roles (id, role_id, name, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const rolesMap: Record<string, any> = {};
    for (const r of defaultRoles) {
      rolesMap[r.roleId] = r;
      insertRole.run(r.roleId, r.roleId, r.name, nowIso, nowIso, JSON.stringify(r));
    }

    const defaultGeneralSettings = {
      title: 'Bingwa Data Solutions',
      subtitle: 'Safaricom, Airtel & Telkom data bundles with instant automated M-Pesa STK delivery.',
      badge: 'BINGWA DATA SOLUTIONS',
      supportPhone: '0114429864',
      supportWhatsApp: '0114429864',
      supportEmail: 'bingwadatasolutions@gmail.com',
      paybillNumber: readEnvAnyCase(['short_code']) || '1446558',
      accountName: 'BINGWA DATA',
      announcement: '',
      showAnnouncement: false,
      allowGuestPurchases: true,
      defaultReferralDiscount: 5,
    };

    const insertSetting = db.prepare(`
      INSERT OR IGNORE INTO site_settings (id, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?)
    `);
    insertSetting.run('general', nowIso, nowIso, JSON.stringify(defaultGeneralSettings));
    insertSetting.run('roles_map', nowIso, nowIso, JSON.stringify(rolesMap));

    const defaultPlans = [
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
        createdAt: nowTs,
        updatedAt: nowTs,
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
        createdAt: nowTs,
        updatedAt: nowTs,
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
        createdAt: nowTs,
        updatedAt: nowTs,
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
        createdAt: nowTs,
        updatedAt: nowTs,
      },
    ];

    const insertPlan = db.prepare(`
      INSERT OR IGNORE INTO subscription_plans (id, name, price, duration_days, active, sort_order, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of defaultPlans) {
      insertPlan.run(p.id, p.name, p.price, p.durationDays, 1, p.order, nowIso, nowIso, JSON.stringify(p));
    }

    const promo = {
      code: 'VIDZIKO-KENYA',
      assignedUserId: null,
      assignedUserName: 'Official Marketplace Promo',
      discountType: 'fixed',
      discountAmount: 10,
      applicableScope: 'all',
      eligibleBundleIds: [],
      bundleDiscounts: {},
      discountPercent: 5,
      commissionPercent: 2,
      usageCount: 0,
      totalEarnings: 0,
      active: true,
      createdAt: nowTs,
    };
    db.prepare(`
      INSERT OR IGNORE INTO referral_codes
      (id, code, assigned_user_id, discount_amount, discount_percent, commission_percent, usage_count, total_earnings, active, expires_at, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      promo.code,
      promo.code,
      null,
      promo.discountAmount,
      promo.discountPercent,
      promo.commissionPercent,
      promo.usageCount,
      promo.totalEarnings,
      1,
      null,
      nowIso,
      nowIso,
      JSON.stringify(promo)
    );

    const superUid = 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2';
    const superAdminUser = {
      uid: superUid,
      internalId: `USR-${crypto.createHash('sha1').update(superUid).digest('hex').slice(0, 10).toUpperCase()}`,
      email: 'omulanyaedward@gmail.com',
      authEmail: 'omulanyaedward@gmail.com',
      displayName: 'Vidziko Super Admin',
      photoURL: null,
      authProvider: 'google.com',
      status: 'approved',
      role: 'super_admin',
      accountIntent: 'customer',
      referralCode: 'VIDZ-SUPER-01',
      emailVerified: true,
      approvedAt: nowTs,
      createdAt: nowTs,
      updatedAt: nowTs,
    };
    db.prepare(`
      INSERT OR IGNORE INTO users
      (uid, internal_id, email, auth_email, display_name, phone, photo_url, auth_provider, status, role, account_intent, referral_code, store_id, store_slug, store_number, email_verified, last_login_at, approved_at, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      superUid,
      superAdminUser.internalId,
      superAdminUser.email,
      superAdminUser.authEmail,
      superAdminUser.displayName,
      null,
      null,
      superAdminUser.authProvider,
      superAdminUser.status,
      superAdminUser.role,
      superAdminUser.accountIntent,
      superAdminUser.referralCode,
      null,
      null,
      null,
      1,
      nowIso,
      nowIso,
      nowIso,
      nowIso,
      JSON.stringify(superAdminUser)
    );
    db.prepare(`
      INSERT OR IGNORE INTO admins (uid, email, role, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(superUid, superAdminUser.email, 'super_admin', nowIso, nowIso, JSON.stringify({
      uid: superUid,
      email: superAdminUser.email,
      role: 'super_admin',
      updatedAt: nowTs,
    }));

    const starterOffers = [
      {
        id: 'offer_saf_1gb_daily',
        name: '1GB Daily Turbo',
        description: 'Fast 4G Safaricom 1GB data bundle valid for 24 hours.',
        category: 'data',
        offerCategory: 'bingwa',
        network: 'saf',
        networkName: 'Safaricom',
        dataQuantity: '1GB',
        validity: '24 hours',
        price: 99,
        originalPrice: 120,
        tag: 'Bingwa offers',
        active: true,
        featured: true,
        order: 1,
        storeId: null,
        storeOwnerUid: null,
        availabilityType: 'always',
        createdAt: nowTs,
        updatedAt: nowTs,
      },
      {
        id: 'offer_saf_5gb_weekly',
        name: '5GB Weekly Super',
        description: 'Reliable 5GB weekly Safaricom bundle valid for 7 days.',
        category: 'data',
        offerCategory: 'weekly',
        network: 'saf',
        networkName: 'Safaricom',
        dataQuantity: '5GB',
        validity: '7 days',
        price: 250,
        originalPrice: 300,
        tag: 'Weekly Deals',
        active: true,
        featured: true,
        order: 2,
        storeId: null,
        storeOwnerUid: null,
        availabilityType: 'always',
        createdAt: nowTs,
        updatedAt: nowTs,
      },
      {
        id: 'offer_air_150_mins',
        name: '150 All-Net Minutes',
        description: '150 cross-network minutes for Airtel Kenya subscribers.',
        category: 'minutes',
        offerCategory: 'minutes',
        network: 'air',
        networkName: 'Airtel',
        dataQuantity: '150 Mins',
        validity: '7 days',
        price: 100,
        originalPrice: 150,
        tag: 'Minutes Offers',
        active: true,
        featured: false,
        order: 3,
        storeId: null,
        storeOwnerUid: null,
        availabilityType: 'always',
        createdAt: nowTs,
        updatedAt: nowTs,
      },
      {
        id: 'offer_tel_500_sms',
        name: '500 SMS Monthly',
        description: '500 local SMS bundle for Telkom subscribers valid 30 days.',
        category: 'sms',
        offerCategory: 'sms',
        network: 'tel',
        networkName: 'Telkom',
        dataQuantity: '500 SMS',
        validity: '30 days',
        price: 50,
        originalPrice: 75,
        tag: 'SMS Deals',
        active: true,
        featured: false,
        order: 4,
        storeId: null,
        storeOwnerUid: null,
        availabilityType: 'always',
        createdAt: nowTs,
        updatedAt: nowTs,
      },
    ];

    const insertOffer = db.prepare(`
      INSERT OR IGNORE INTO offers
      (id, name, description, network, network_name, category, offer_category, data_quantity, validity, price, original_price, image_url, tag, active, featured, sort_order, store_id, store_owner_uid, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const o of starterOffers) {
      insertOffer.run(
        o.id,
        o.name,
        o.description,
        o.network,
        o.networkName,
        o.category,
        o.offerCategory,
        o.dataQuantity,
        o.validity,
        o.price,
        o.originalPrice,
        null,
        o.tag,
        1,
        o.featured ? 1 : 0,
        o.order,
        null,
        null,
        nowIso,
        nowIso,
        JSON.stringify(o)
      );
    }

    db.prepare('INSERT INTO schema_migrations (key, applied_at) VALUES (?, ?)').run(seedKey, nowIso);
    });

    tx();
  }

  // v2 migration: backfill store subscription columns & ledger from existing stores JSON
  const v2Key = 'v2_store_subscriptions_upgrade';
  const v2Done = db.prepare('SELECT key FROM schema_migrations WHERE key = ?').get(v2Key);
  if (!v2Done) {
    const v2Tx = db.transaction(() => {
      const nowIso = new Date().toISOString();
      const rows = db.prepare('SELECT id, owner_uid, owner_email, slug, name, created_at, data_json FROM stores').all() as Array<{
        id: string;
        owner_uid: string;
        owner_email: string;
        slug: string;
        name: string;
        created_at: string;
        data_json: string;
      }>;
      for (const r of rows) {
        try {
          const data = JSON.parse(r.data_json || '{}');
          const sub = data.subscription || {};
          const subPlan = sub.plan || 'starter';
          const subStatus = sub.status || (data.active ? 'active' : 'pending_payment');
          const durDays = Number(sub.durationDays || 30);
          const actAt =
            typeof sub.activatedAt === 'string'
              ? sub.activatedAt
              : typeof sub.paidAt === 'string'
              ? sub.paidAt
              : r.created_at || nowIso;
          const expAt = typeof sub.expiresAt === 'string' ? sub.expiresAt : null;

          db.prepare(`
            UPDATE stores
            SET subscription_plan = ?,
                subscription_status = ?,
                subscription_duration_days = ?,
                subscription_activated_at = ?,
                subscription_expires_at = ?
            WHERE id = ?
          `).run(subPlan, subStatus, durDays, actAt, expAt, r.id);

          if (expAt) {
            const subId = `SUB-MIG-${r.id}`;
            const existsSub = db.prepare('SELECT id FROM store_subscriptions WHERE store_id = ? LIMIT 1').get(r.id);
            if (!existsSub) {
              const subDoc = {
                id: subId,
                storeId: r.id,
                storeName: r.name,
                storeSlug: r.slug,
                ownerUid: r.owner_uid,
                ownerEmail: r.owner_email,
                planId: subPlan,
                planName: sub.planName || subPlan,
                amount: Number(sub.monthlyFee ?? sub.price ?? 1000),
                durationDays: durDays,
                status: subStatus,
                mpesaReceipt: sub.mpesaReceipt || null,
                orderId: null,
                activatedAt: actAt,
                expiresAt: expAt,
                createdAt: r.created_at || nowIso,
                updatedAt: nowIso,
              };
              db.prepare(`
                INSERT OR IGNORE INTO store_subscriptions
                (id, store_id, store_name, store_slug, owner_uid, owner_email, plan_id, plan_name, amount, duration_days, status, mpesa_receipt, order_id, activated_at, expires_at, created_at, updated_at, data_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                subId,
                r.id,
                r.name,
                r.slug,
                r.owner_uid,
                r.owner_email,
                subPlan,
                subDoc.planName,
                subDoc.amount,
                durDays,
                subStatus,
                subDoc.mpesaReceipt,
                null,
                actAt,
                expAt,
                r.created_at || nowIso,
                nowIso,
                JSON.stringify(subDoc)
              );
            }
          }
        } catch {
          // Skip malformed legacy row
        }
      }
      db.prepare('INSERT INTO schema_migrations (key, applied_at) VALUES (?, ?)').run(v2Key, nowIso);
    });
    v2Tx();
  }

  // v3 migration: ensure KSh 0 Free Store Plan exists on existing databases
  const v3Key = 'v3_free_plan_and_offer_commission';
  const v3Done = db.prepare('SELECT key FROM schema_migrations WHERE key = ?').get(v3Key);
  if (!v3Done) {
    const v3Tx = db.transaction(() => {
      const nowIso = new Date().toISOString();
      const nowTs = {
        seconds: Math.floor(Date.now() / 1000),
        nanoseconds: 0,
      };
      const existingFree = db.prepare('SELECT id FROM subscription_plans WHERE price <= 0 LIMIT 1').get();
      if (!existingFree) {
        const freePlan = {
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
          createdAt: nowTs,
          updatedAt: nowTs,
        };
        db.prepare(`
          INSERT OR IGNORE INTO subscription_plans
          (id, name, price, duration_days, active, sort_order, created_at, updated_at, data_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(freePlan.id, freePlan.name, 0, 30, 1, 0, nowIso, nowIso, JSON.stringify(freePlan));
      }
      db.prepare('INSERT INTO schema_migrations (key, applied_at) VALUES (?, ?)').run(v3Key, nowIso);
    });
    v3Tx();
  }
}
