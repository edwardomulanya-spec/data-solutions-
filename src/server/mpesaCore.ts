import crypto from 'crypto';
import fs from 'fs';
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
} from './firestoreGateway.js';
import { validateHarshPassword } from '../lib/passwordPolicy.js';

export type PaymentMode = 'till' | 'paybill';

export const DEFAULT_TILL_NUMBER = '4979027';
export const DEFAULT_PAYBILL_NUMBER = '1446558';
export const DEFAULT_INSTALIPA_API_URL = 'https://api.instalipa.co.ke/api/v1/airtime/purchase';
export const INSTALIPA_CONFIG_DOC_ID = 'instalipa_config';

const SUPER_ADMIN_UIDS = new Set(['fgCRw7s42WVIbOQ7p2GnJTbrVHe2']);
const SUPER_ADMIN_EMAILS = new Set(['omulanyaedward@gmail.com', 'edwardomulanya@gmail.com']);
const INSTALIPA_RUNTIME_FILE = path.join(process.cwd(), '.instalipa-runtime.json');

export interface VercelEnvKeyDescriptor {
  key: string;
  group: 'shared' | 'till' | 'paybill';
  required: boolean;
  isSecret: boolean;
  description: string;
  configured: boolean;
  preview: string;
}

const PAYMENT_SESSIONS = new Map<string, any>();
const MIGRATED_ORDER_IDS = new Map<string, string>();
const AIRTIME_DISPATCH_LOCKS = new Map<string, Promise<any>>();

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
  const raw = envStrAny(['MPESA_ENV', 'mpesa_env', 'MPESA_ENVIRONMENT', 'mpesa_environment']).toLowerCase();
  if (raw === 'production' || raw === 'live') return 'production';
  if (raw === 'sandbox' || raw === 'test') return 'sandbox';
  const configuredShortcode = envStr('till_short_code') || envStr('short_code');
  if (configuredShortcode && configuredShortcode !== '174379' && !configuredShortcode.startsWith('600')) {
    return 'production';
  }
  return 'production';
}

function hasExplicitMpesaEnv(): boolean {
  const raw = envStrAny(['MPESA_ENV', 'mpesa_env', 'MPESA_ENVIRONMENT', 'mpesa_environment']).toLowerCase();
  return raw === 'production' || raw === 'live' || raw === 'sandbox' || raw === 'test';
}

function isSandboxShortcode(shortcode: string): boolean {
  const clean = String(shortcode || '').trim();
  return clean === '174379' || /^600\d{3}$/.test(clean);
}

function resolveCallbackUrl(hostHeader?: string): string {
  const explicit = envStrAny(['MPESA_CALLBACK_URL', 'callback_url', 'mpesa_callback_url']);
  if (explicit) return explicit;
  const cleanHost = String(hostHeader || '').trim();
  if (cleanHost && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(cleanHost)) {
    return `https://${cleanHost}/api/v1/payments/callback`;
  }
  const appUrl = envStr('APP_URL');
  if (appUrl && /^https:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0)/i.test(appUrl)) {
    return `${appUrl.replace(/\/+$/, '')}/api/v1/payments/callback`;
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
    // Buy Now -> M-Pesa Till Number credentials strictly from Vercel process.env:
    // till_consumer_key, till_consumer_secret_key, till_pass_key, till_short_code (+ optional till_store_number / till_number)
    // In Safaricom Daraja Buy Goods (CustomerBuyGoodsOnline):
    //   - BusinessShortCode = Store Number / Head Office Shortcode (matches till_pass_key)
    //   - PartyB            = Till Number (4979027)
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
        // till_short_code differs from 4979027 -> use till_short_code as the Daraja Store Number (BusinessShortCode)
        // while keeping PartyB = 4979027 (or explicit till_number override)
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

  // Gift a Friend -> M-Pesa Paybill credentials strictly from Vercel process.env:
  // consumer_key, consumer_secret_key, pass_key, short_code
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

export function getVercelEnvKeyDescriptors(): VercelEnvKeyDescriptor[] {
  const defs: Array<Omit<VercelEnvKeyDescriptor, 'configured' | 'preview'> & { aliases: string[] }> = [
    {
      key: 'till_consumer_key',
      aliases: ['till_consumer_key'],
      group: 'till',
      required: true,
      isSecret: true,
      description: 'Till Daraja Consumer Key fetched from Vercel for Buy Now (Pay for Self).',
    },
    {
      key: 'till_consumer_secret_key',
      aliases: ['till_consumer_secret_key', 'till_cosumer_secret_key'],
      group: 'till',
      required: true,
      isSecret: true,
      description: 'Till Daraja Consumer Secret fetched from Vercel for Buy Now (Pay for Self).',
    },
    {
      key: 'till_pass_key',
      aliases: ['till_pass_key'],
      group: 'till',
      required: true,
      isSecret: true,
      description: 'Till Lipa Na M-Pesa Online Passkey fetched from Vercel for Buy Now.',
    },
    {
      key: 'till_short_code',
      aliases: ['till_short_code'],
      group: 'till',
      required: true,
      isSecret: false,
      description: `Buy Goods Store/HO Shortcode for BusinessShortCode (if set to ${DEFAULT_TILL_NUMBER}, also set till_store_number to your M-Pesa Store Number; PartyB uses Till ${DEFAULT_TILL_NUMBER}).`,
    },
    {
      key: 'till_store_number',
      aliases: ['till_store_number', 'till_store_code', 'till_ho_number', 'store_number', 'head_office_short_code'],
      group: 'till',
      required: false,
      isSecret: false,
      description: `Optional M-Pesa Store / Head Office Shortcode linked to Till ${DEFAULT_TILL_NUMBER} (used as BusinessShortCode if till_short_code is ${DEFAULT_TILL_NUMBER}).`,
    },
    {
      key: 'consumer_key',
      aliases: ['consumer_key'],
      group: 'paybill',
      required: true,
      isSecret: true,
      description: 'Paybill Daraja Consumer Key fetched from Vercel for Gift a Friend.',
    },
    {
      key: 'consumer_secret_key',
      aliases: ['consumer_secret_key', 'cosumer_secret_key'],
      group: 'paybill',
      required: true,
      isSecret: true,
      description: 'Paybill Daraja Consumer Secret fetched from Vercel for Gift a Friend.',
    },
    {
      key: 'pass_key',
      aliases: ['pass_key'],
      group: 'paybill',
      required: true,
      isSecret: true,
      description: 'Paybill Lipa Na M-Pesa Online Passkey fetched from Vercel for Gift a Friend.',
    },
    {
      key: 'short_code',
      aliases: ['short_code'],
      group: 'paybill',
      required: true,
      isSecret: false,
      description: `Paybill Number for Gift a Friend (defaults to ${DEFAULT_PAYBILL_NUMBER}; Account Number = offer recipient, STK Push = payer).`,
    },
    {
      key: 'MPESA_ENV',
      aliases: ['MPESA_ENV', 'mpesa_env', 'MPESA_ENVIRONMENT'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Daraja API mode: "sandbox" (default) or "production".',
    },
    {
      key: 'MPESA_CALLBACK_URL',
      aliases: ['MPESA_CALLBACK_URL', 'callback_url'],
      group: 'shared',
      required: false,
      isSecret: false,
      description: 'Public HTTPS callback URL, e.g. https://your-domain.vercel.app/api/v1/payments/callback.',
    },
  ];

  return defs.map(({ aliases, ...def }) => {
    const raw = envStrAny(aliases);
    return {
      ...def,
      configured: Boolean(raw),
      preview: raw ? (def.isSecret ? maskSecret(raw) : raw) : '',
    };
  });
}

function getSafePublicConfig(hostHeader?: string) {
  const till = resolveMpesaCredentials('till', hostHeader);
  const paybill = resolveMpesaCredentials('paybill', hostHeader);
  return {
    environment: till.environment,
    enabled: true,
    callbackUrl: till.callbackUrl,
    hasValidCallbackUrl: till.hasValidCallbackUrl,
    tillNumber: till.tillNumber || DEFAULT_TILL_NUMBER,
    tillStoreNumber: till.tillStoreNumber || DEFAULT_TILL_NUMBER,
    tillConfigured: till.hasLiveCredentials,
    paybillNumber: paybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    paybillConfigured: paybill.hasLiveCredentials,
    shortcode: paybill.paybillNumber || DEFAULT_PAYBILL_NUMBER,
    lastTestedAt: LAST_MPESA_TEST.lastTestedAt,
    lastTestStatus: LAST_MPESA_TEST.lastTestStatus,
    lastTestMessage: LAST_MPESA_TEST.lastTestMessage,
    vercelEnvKeys: getVercelEnvKeyDescriptors(),
  };
}

function extractFirebaseBearerToken(req: IncomingMessage): string | null {
  const rawAuth = req.headers['authorization'];
  if (typeof rawAuth !== 'string') return null;
  const trimmed = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : rawAuth.trim();
  // Firebase Auth ID tokens are 3-part JWTs
  if (!trimmed || trimmed.split('.').length !== 3) {
    return null;
  }
  return trimmed;
}

function isSuperAdminTokenUser(user: { uid: string; email?: string; emailVerified?: boolean }): boolean {
  if (SUPER_ADMIN_UIDS.has(user.uid)) return true;
  const cleanEmail = String(user.email || '').trim().toLowerCase();
  return Boolean(user.emailVerified && SUPER_ADMIN_EMAILS.has(cleanEmail));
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
        message: 'Forbidden: Only the Super Admin / main store administrator can access Instalipa API keys.',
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

function getEnvInstalipaConfig(): InstalipaRuntimeConfig {
  const apiKey = envStrAny(['INSTALIPA_API_KEY', 'INSTALIPA_CONSUMER_KEY', 'instalipa_api_key']);
  const secretKey = envStrAny([
    'INSTALIPA_SECRET_KEY',
    'INSTALIPA_API_SECRET',
    'INSTALIPA_TOKEN',
    'instalipa_secret_key',
  ]);
  const accountId = envStrAny([
    'INSTALIPA_ACCOUNT_ID',
    'INSTALIPA_MERCHANT_ID',
    'instalipa_account_id',
  ]);
  const apiUrl =
    envStrAny(['INSTALIPA_AIRTIME_URL', 'INSTALIPA_API_URL', 'instalipa_api_url']) ||
    DEFAULT_INSTALIPA_API_URL;
  const envRaw = envStrAny(['INSTALIPA_ENV', 'instalipa_env']).toLowerCase();
  const environment: 'sandbox' | 'production' = envRaw === 'sandbox' ? 'sandbox' : 'production';
  const enabledRaw = envStrAny(['INSTALIPA_ENABLED', 'instalipa_enabled']).toLowerCase();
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
    // Ignore on read-only serverless filesystems (in-memory cache remains active)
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
    // Ignore corrupt or unavailable cache file
  }
  return null;
}

async function resolveInstalipaConfig(firebaseToken?: string | null): Promise<InstalipaRuntimeConfig> {
  if (firebaseToken) {
    try {
      const check = await verifySuperAdminRequest(firebaseToken);
      if (check.ok) {
        const snap = await dbGetDoc('api_keys', INSTALIPA_CONFIG_DOC_ID, firebaseToken).catch(() => null);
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
          saveInstalipaRuntimeCache(loaded);
          return loaded;
        }
      }
    } catch {
      // Fall back to runtime / env
    }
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

function sendJson(res: ServerResponse, statusCode: number, data: any) {
  if (res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': 'no-store',
    });
  }
  res.end(JSON.stringify(data, null, 2));
}

function parseBody(req: IncomingMessage): Promise<any> {
  const preParsed = (req as any).body;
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
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('error', () => {
      resolve({});
    });
    req.on('end', () => {
      try {
        resolve(body.trim() ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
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
    msg.includes('unable to verify')
  ) {
    return 401;
  }
  if (
    code === 'permission-denied' ||
    msg.includes('permission') ||
    msg.includes('permission_denied') ||
    msg.includes('not permitted')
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
  payload: Record<string, any>,
  firebaseToken?: string | null
) {
  try {
    await dbUpdateDoc('orders', orderId, payload, firebaseToken);
  } catch (err: any) {
    // Fallback if rules reject 'failed' status before deployment
    if (payload.status === 'failed') {
      await dbUpdateDoc(
        'orders',
        orderId,
        {
          ...payload,
          status: 'cancelled',
        },
        firebaseToken
      ).catch(() => {});
      return;
    }
    throw err;
  }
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

/**
 * Formats a phone number (or fallback ref) to satisfy Safaricom Daraja's
 * 12-character alphanumeric AccountReference constraint.
 * e.g. "0712345678" (10 chars) or "254712345678" (12 chars).
 */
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
  const existingOrder = await dbGetDoc('orders', params.orderId, params.firebaseToken || null).catch(() => null);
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

    await safeUpdateOrderInDb(
      params.orderId,
      {
        airtimeStatus: outcome.airtimeStatus,
        airtimeProvider: 'instalipa',
        airtimeDispatchRef: cleanRef,
        airtimeDispatchMessage: cleanMsg,
        airtimeDispatchedAmount: outcome.airtimeDispatchedAmount,
        updatedAt: { __serverTimestamp: true },
      },
      params.firebaseToken
    ).catch(() => {});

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
        null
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

async function promoteOrderToMpesaReceipt(
  sourceOrderId: string | null | undefined,
  checkoutRequestId: string | null | undefined,
  mpesaRef: string,
  extras: {
    resultCode?: number | null;
    resultDesc?: string | null;
    paidAmount?: number | null;
    callbackPhone?: string | null;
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
    const srcSnap = await dbGetDoc('orders', cleanSourceId, firebaseToken).catch(() =>
      dbGetDoc('orders', cleanSourceId, null).catch(() => null)
    );
    if (srcSnap?.exists && srcSnap.data) {
      existingSourceDoc = srcSnap.data;
    }
  }

  const targetSnap = await dbGetDoc('orders', canonicalId, firebaseToken).catch(() =>
    dbGetDoc('orders', canonicalId, null).catch(() => null)
  );
  const existingTargetDoc = targetSnap?.exists && targetSnap.data ? targetSnap.data : null;

  let cbData: Record<string, any> | null = null;
  if (cleanCheckoutId) {
    const cbSnap = await dbGetDoc('payment_callbacks', cleanCheckoutId, null).catch(() => null);
    if (cbSnap?.exists && cbSnap.data) {
      cbData = cbSnap.data;
    }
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
    amount: resolvedAmount > 0 ? resolvedAmount : 1,
    referralCode: baseDoc.referralCode ?? null,
    discountAmount: typeof baseDoc.discountAmount === 'number' ? baseDoc.discountAmount : 0,
    paymentMethodType:
      baseDoc.paymentMethodType === 'paybill' || cbData?.paymentMethodType === 'paybill' ? 'paybill' : 'till',
    shortcodeUsed: baseDoc.shortcodeUsed ?? cbData?.shortcodeUsed ?? null,
    accountReference: resolvedAccRef,
    checkoutRequestId: cleanCheckoutId || baseDoc.checkoutRequestId || null,
    storeId: baseDoc.storeId ?? null,
    storeName: baseDoc.storeName ?? null,
    status: 'completed',
    mpesaRef: canonicalId,
    callbackConfirmed: true,
    failureMessage: null,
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

  try {
    await dbSetDoc('orders', canonicalId, promotedPayload, true, null);
  } catch {
    if (firebaseToken) {
      await dbSetDoc('orders', canonicalId, promotedPayload, true, firebaseToken).catch(() => {});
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
      null
    ).catch(() => {});
  }

  if (cleanSourceId && cleanSourceId !== canonicalId) {
    MIGRATED_ORDER_IDS.set(cleanSourceId, canonicalId);
    // Remove temporary pending order document so the real M-Pesa transaction code IS the sole order ID in Firestore
    try {
      await dbDeleteDoc('orders', cleanSourceId, null);
    } catch {
      if (firebaseToken) {
        await dbDeleteDoc('orders', cleanSourceId, firebaseToken).catch(() => {});
      }
    }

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
    const cbDoc = await dbGetDoc('payment_callbacks', cleanCheckoutId, null);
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
      callbackConfirmed: Boolean(cb.callbackConfirmed),
      updatedAt: { __serverTimestamp: true },
    };
    if (cb.mpesaRef) updatePayload.mpesaRef = String(cb.mpesaRef).slice(0, 64);
    if (cb.failureMessage) updatePayload.failureMessage = String(cb.failureMessage).slice(0, 256);
    if (typeof cb.resultCode === 'number') updatePayload.resultCode = cb.resultCode;
    if (cb.resultDesc) updatePayload.resultDesc = String(cb.resultDesc).slice(0, 256);

    if (orderId) {
      await safeUpdateOrderInDb(orderId, updatePayload, firebaseToken).catch(() => {});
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
  // Safaricom Daraja expects East Africa Time (Africa/Nairobi, UTC+3) regardless of cloud server TZ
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
      `Set Vercel 'till_store_number' (or 'till_short_code') to your exact M-Pesa Store / Head Office Shortcode linked to Till ${creds.partyB} in your Safaricom M-Pesa Org Portal.`
    );
  }
  return clean;
}

export async function handleApiV1Request(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  queryString = ''
) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end();
    return;
  }

  const pathname = (rawPathname || '/api/v1/health').replace(/\/+$/, '') || '/';
  const searchParams = new URLSearchParams(queryString || '');
  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : undefined;
  const hostHeader = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host : undefined);
  const firebaseToken = extractFirebaseBearerToken(req);

  try {
  // 1. Health check & API System Status (also verifies Backend <-> Firestore connectivity)
  if (pathname === '/api/v1/health') {
    const safeCfg = getSafePublicConfig(hostHeader);
    let dbConnected = false;
    try {
      await dbQueryCollection('bundles', { limitCount: 1 }, null);
      dbConnected = true;
    } catch {
      dbConnected = false;
    }
    return sendJson(res, 200, {
      status: 'operational',
      system: 'Vidziko Bundles Solutions Cross-App API',
      version: '1.2.0',
      architecture: 'three-tier-backend-gateway',
      databaseConnected: dbConnected,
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
        'GET /api/v1/offers',
        'POST /api/v1/offers',
        'PATCH /api/v1/offers/:id',
        'DELETE /api/v1/offers/:id',
        'GET /api/v1/bundles',
        'GET /api/v1/admin/users',
        'POST /api/v1/admin/users',
        'PATCH /api/v1/admin/users/:uid',
        'DELETE /api/v1/admin/users/:uid',
        'GET /api/v1/admin/stores',
        'GET /api/v1/admin/instalipa-config',
        'PUT /api/v1/admin/instalipa-config',
        'POST /api/v1/admin/airtime/dispatch',
        'POST /api/v1/orders',
        'GET /api/v1/orders/:id',
        'PATCH /api/v1/orders/:id/status',
        'POST /api/v1/security/validate-password',
        'GET/PUT/PATCH/DELETE /api/v1/db/doc/:collection/:id',
        'POST /api/v1/db/query',
        'GET /api/v1/referrals/:code',
        'GET /api/v1/mpesa/config',
        'POST /api/v1/payments/stk-push',
        'GET /api/v1/payments/query-stk/:checkoutRequestId',
        'GET /api/v1/payments/status/:orderId',
        'POST /api/v1/payments/callback',
        'GET /api/v1/mpesa/test-status/:checkoutRequestId',
      ],
    });
  }

  // 1a-ext. Super-Admin-Only Instalipa API Keys Management & Airtime Retry Routes
  if (pathname === '/api/v1/admin/instalipa-config') {
    const authCheck = await verifySuperAdminRequest(firebaseToken);
    if (!authCheck.ok) {
      return sendJson(res, authCheck.status, {
        success: false,
        error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
        message: authCheck.message,
      });
    }

    if (req.method === 'GET') {
      const cfg = await resolveInstalipaConfig(firebaseToken);
      return sendJson(res, 200, {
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

      try {
        await dbSetDoc('api_keys', INSTALIPA_CONFIG_DOC_ID, updatedDoc, false, firebaseToken);
        const cachedCfg: InstalipaRuntimeConfig = {
          ...updatedDoc,
          updatedAt: new Date().toISOString(),
        };
        saveInstalipaRuntimeCache(cachedCfg);
        return sendJson(res, 200, {
          success: true,
          message: 'Instalipa API configuration saved securely (Super Admin only).',
          config: buildMaskedInstalipaSummary(cachedCfg),
        });
      } catch (err: any) {
        return sendJson(res, mapDbErrorStatus(err), {
          success: false,
          error: 'InstalipaConfigSaveFailed',
          message: err?.message || 'Unable to save Instalipa API keys.',
        });
      }
    }

    return sendJson(res, 405, { success: false, message: 'Method not allowed.' });
  }

  if (pathname === '/api/v1/admin/airtime/dispatch' && req.method === 'POST') {
    const authCheck = await verifySuperAdminRequest(firebaseToken);
    if (!authCheck.ok) {
      return sendJson(res, authCheck.status, {
        success: false,
        error: authCheck.status === 401 ? 'Unauthorized' : 'Forbidden',
        message: authCheck.message,
      });
    }

    const body = await parseBody(req);
    const targetOrderId = String(body?.orderId || '').trim();
    if (!targetOrderId) {
      return sendJson(res, 400, { success: false, message: 'orderId is required.' });
    }

    const orderSnap = await dbGetDoc('orders', targetOrderId, firebaseToken).catch(() => null);
    if (!orderSnap?.exists || !orderSnap.data) {
      return sendJson(res, 404, { success: false, message: 'Order not found.' });
    }
    const ord = orderSnap.data;
    if (ord.status !== 'completed') {
      return sendJson(res, 400, {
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

    return sendJson(res, 200, {
      success: result.airtimeStatus === 'dispatched',
      orderId: targetOrderId,
      ...result,
    });
  }

  // 1b. Server-Side Harsh Password Security Validation
  if (pathname === '/api/v1/security/validate-password' && req.method === 'POST') {
    const body = await parseBody(req);
    const pwd = typeof body?.password === 'string' ? body.password : '';
    const check = validateHarshPassword(pwd);
    return sendJson(res, body?.enforce && !check.valid ? 400 : 200, {
      success: check.valid,
      ...check,
    });
  }

  // 1c. Strict Three-Tier Backend <-> Firestore Gateway Routes
  if (pathname === '/api/v1/db/query' && req.method === 'POST') {
    try {
      const body = await parseBody(req);
      const collectionName = String(body?.collection || '').trim();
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
      return sendJson(res, 200, { success: true, docs });
    } catch (err: any) {
      const msg = String(err?.message || 'Database query failed');
      return sendJson(res, mapDbErrorStatus(err), { success: false, message: msg });
    }
  }

  if (pathname.startsWith('/api/v1/db/doc/')) {
    const rest = pathname.replace('/api/v1/db/doc/', '').replace(/^\/+|\/+$/g, '');
    const parts = rest.split('/').filter(Boolean);
    const collectionName = decodeURIComponent(parts[0] || '');
    const docId = parts[1] ? decodeURIComponent(parts[1]) : '';

    try {
      if (req.method === 'GET' && docId) {
        const result = await dbGetDoc(collectionName, docId, firebaseToken);
        return sendJson(res, 200, { success: true, ...result });
      }
      if (req.method === 'POST' && !docId) {
        const body = await parseBody(req);
        const created = await dbAddDoc(collectionName, body?.data || {}, firebaseToken);
        return sendJson(res, 201, { success: true, ...created });
      }
      if (req.method === 'PUT' && docId) {
        const body = await parseBody(req);
        const saved = await dbSetDoc(collectionName, docId, body?.data || {}, Boolean(body?.merge), firebaseToken);
        return sendJson(res, 200, { success: true, ...saved });
      }
      if (req.method === 'PATCH' && docId) {
        const body = await parseBody(req);
        const updated = await dbUpdateDoc(collectionName, docId, body?.data || {}, firebaseToken);
        return sendJson(res, 200, { success: true, ...updated });
      }
      if (req.method === 'DELETE' && docId) {
        const removed = await dbDeleteDoc(collectionName, docId, firebaseToken);
        return sendJson(res, 200, { success: true, ...removed });
      }
      return sendJson(res, 405, { success: false, message: 'Method or document path not allowed.' });
    } catch (err: any) {
      const msg = String(err?.message || 'Database operation failed');
      return sendJson(res, mapDbErrorStatus(err), { success: false, message: msg });
    }
  }

  // Offers & Packages endpoints (Database -> Backend -> Frontend / Admin)
  if ((pathname === '/api/v1/offers' || pathname === '/api/v1/packages' || pathname === '/api/v1/bundles') && req.method === 'GET') {
    const isOffersPublicEndpoint = pathname === '/api/v1/offers';
    const includeInactive = searchParams.get('includeInactive') === 'true' || (isOffersPublicEndpoint && searchParams.get('includeInactive') !== 'false');
    const network = searchParams.get('network');
    const category = searchParams.get('category');
    const storeIdFilter = searchParams.get('storeId');

    let filtered: any[] = [];
    try {
      const dbDocs = await dbQueryCollection('bundles', {}, firebaseToken);
      filtered = dbDocs.map((d) => ({ id: d.id, ...d.data }));
      filtered.sort((a: any, b: any) => (a.order ?? 99) - (b.order ?? 99));
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'OffersLoadFailed',
        message: err?.message || 'Unable to load offers from database.',
      });
    }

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
      filtered = filtered.filter((b) => b.network === network);
    }
    if (category && category !== 'all') {
      filtered = filtered.filter((b) => b.category === category);
    }

    return sendJson(res, 200, {
      success: true,
      count: filtered.length,
      offers: filtered,
      packages: filtered,
      bundles: filtered,
      message: `Successfully loaded ${filtered.length} telecom offers from database via backend.`,
    });
  }

  // POST /api/v1/offers or /api/v1/bundles - Create Offer (Frontend -> Backend -> Database)
  if ((pathname === '/api/v1/offers' || pathname === '/api/v1/bundles') && req.method === 'POST') {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Authentication required to create offers.',
      });
    }
    const body = await parseBody(req);
    const name = String(body?.name || '').trim();
    const price = Number(body?.price);
    const validity = String(body?.validity || '').trim();
    if (!name || isNaN(price) || price < 0 || !validity) {
      return sendJson(res, 400, {
        success: false,
        error: 'BadRequest',
        message: 'Valid offer name, non-negative price, and validity period are required.',
      });
    }
    const netKey = ['saf', 'air', 'tel'].includes(body?.network) ? body.network : 'saf';
    const defaultNetName = netKey === 'air' ? 'Airtel' : netKey === 'tel' ? 'Telkom' : 'Safaricom';
    const offerPayload: Record<string, any> = {
      name: name.slice(0, 100),
      category: ['data', 'sms', 'minutes', 'airtime'].includes(body?.category) ? body.category : 'data',
      offerCategory: String(body?.offerCategory || 'bingwa').slice(0, 50),
      network: netKey,
      networkName: String(body?.networkName || defaultNetName).slice(0, 50),
      validity: validity.slice(0, 50),
      price,
      tag: body?.tag !== undefined ? String(body.tag).slice(0, 100) : '',
      active: body?.active !== false,
      order: typeof body?.order === 'number' ? body.order : 99,
      storeId: body?.storeId && body.storeId !== 'main' ? String(body.storeId).slice(0, 128) : null,
      storeOwnerUid: body?.storeOwnerUid ? String(body.storeOwnerUid).slice(0, 128) : null,
      availabilityType: ['always', 'custom', 'daily_window'].includes(body?.availabilityType) ? body.availabilityType : 'always',
      ...(body?.availableFrom ? { availableFrom: String(body.availableFrom).slice(0, 64) } : {}),
      ...(body?.availableUntil ? { availableUntil: String(body.availableUntil).slice(0, 64) } : {}),
      ...(body?.dailyUnavailableStart ? { dailyUnavailableStart: String(body.dailyUnavailableStart).slice(0, 16) } : {}),
      ...(body?.dailyUnavailableEnd ? { dailyUnavailableEnd: String(body.dailyUnavailableEnd).slice(0, 16) } : {}),
      createdAt: { __serverTimestamp: true },
      updatedAt: { __serverTimestamp: true },
    };

    try {
      const created = await dbAddDoc('bundles', offerPayload, firebaseToken);
      return sendJson(res, 201, {
        success: true,
        id: created.id,
        offer: { id: created.id, ...offerPayload },
        message: `Offer "${offerPayload.name}" created in database.`,
      });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'OfferCreateFailed',
        message: err?.message || 'Failed to create offer in database.',
      });
    }
  }

  // POST /api/v1/offers/bulk-delete - Clear scoped offers from Database via Backend
  if ((pathname === '/api/v1/offers/bulk-delete' || pathname === '/api/v1/bundles/bulk-delete') && req.method === 'POST') {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Authentication required to clear offers.',
      });
    }
    const body = await parseBody(req);
    const scope = String(body?.scope || 'main').trim();
    try {
      const docs = await dbQueryCollection('bundles', {}, firebaseToken);
      const targets = docs.filter((d) => {
        if (scope === 'all') return true;
        if (scope === 'main') return !d.data?.storeId || d.data?.storeId === 'main';
        return d.data?.storeId === scope;
      });
      await Promise.all(targets.map((d) => dbDeleteDoc('bundles', d.id, firebaseToken)));
      return sendJson(res, 200, {
        success: true,
        deletedCount: targets.length,
        scope,
        message: `Deleted ${targets.length} offer(s) from database.`,
      });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'OfferBulkDeleteFailed',
        message: err?.message || 'Failed to delete offers.',
      });
    }
  }

  // PUT / PATCH / DELETE /api/v1/offers/:id (and /api/v1/bundles/:id)
  if (
    (pathname.startsWith('/api/v1/offers/') || pathname.startsWith('/api/v1/bundles/')) &&
    (req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE')
  ) {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Authentication required to modify or delete offers.',
      });
    }
    const offerId = decodeURIComponent(
      pathname.replace('/api/v1/offers/', '').replace('/api/v1/bundles/', '').trim()
    );
    if (!offerId || offerId.includes('/')) {
      return sendJson(res, 400, { success: false, message: 'Invalid offer ID.' });
    }

    if (req.method === 'DELETE') {
      try {
        await dbDeleteDoc('bundles', offerId, firebaseToken);
        return sendJson(res, 200, { success: true, id: offerId, message: 'Offer permanently deleted.' });
      } catch (err: any) {
        return sendJson(res, mapDbErrorStatus(err), {
          success: false,
          error: 'OfferDeleteFailed',
          message: err?.message || 'Failed to delete offer.',
        });
      }
    }

    const body = await parseBody(req);
    const { id: _ignoredId, createdAt: _ignoredCreated, ...rest } = body || {};
    const updatePayload: Record<string, any> = {
      ...rest,
      updatedAt: { __serverTimestamp: true },
    };
    if (updatePayload.price !== undefined) {
      updatePayload.price = Number(updatePayload.price);
    }
    try {
      await dbUpdateDoc('bundles', offerId, updatePayload, firebaseToken);
      return sendJson(res, 200, { success: true, id: offerId, message: 'Offer updated in database.' });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'OfferUpdateFailed',
        message: err?.message || 'Failed to update offer.',
      });
    }
  }

  // Admin Users Management Endpoints (Database <-> Backend <-> Admin Hub)
  if (pathname === '/api/v1/admin/users' && req.method === 'GET') {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Administrator authentication token is required to load system users.',
      });
    }
    try {
      const [userDocs, storeDocs] = await Promise.all([
        dbQueryCollection('users', {}, firebaseToken),
        dbQueryCollection('stores', {}, firebaseToken).catch(() => [] as Array<{ id: string; data: any }>),
      ]);

      const usersMap = new Map<string, any>();
      for (const d of userDocs) {
        usersMap.set(d.id, { ...d.data, uid: d.id });
      }

      // Reconcile any store owner missing a user profile doc so Admin sees every store owner in Users tab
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

      return sendJson(res, 200, {
        success: true,
        count: users.length,
        users,
      });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'UsersFetchFailed',
        message: err?.message || 'Unable to load users from database.',
      });
    }
  }

  // Admin Stores Management Endpoint (Database <-> Backend <-> Admin Hub)
  if (pathname === '/api/v1/admin/stores' && req.method === 'GET') {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Administrator authentication token is required to load available stores.',
      });
    }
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

      return sendJson(res, 200, {
        success: true,
        count: stores.length,
        stores,
      });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'StoresFetchFailed',
        message: err?.message || 'Unable to load available stores from database.',
      });
    }
  }

  if (pathname === '/api/v1/admin/users' && req.method === 'POST') {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Administrator authentication is required to add users.',
      });
    }
    const body = await parseBody(req);
    const email = String(body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return sendJson(res, 400, { success: false, message: 'A valid user email address is required.' });
    }
    const uid =
      String(body?.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') ||
      `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const role = String(body?.role || 'user').trim();
    const status = String(body?.status || 'approved').trim();
    const referralCode = body?.referralCode ? String(body.referralCode).trim().toUpperCase() : null;

    const userPayload: Record<string, any> = {
      uid,
      email,
      authEmail: email,
      displayName: String(body?.displayName || email.split('@')[0]).trim().slice(0, 100),
      phone: body?.phone ? String(body.phone).trim().slice(0, 30) : null,
      status,
      role,
      referralCode,
      accountIntent: role === 'store_owner' ? 'store_owner' : role === 'agent' ? 'agent' : 'customer',
      approvedAt: status === 'approved' ? { __serverTimestamp: true } : null,
      createdAt: { __serverTimestamp: true },
      updatedAt: { __serverTimestamp: true },
    };
    if (body?.customPermissions && typeof body.customPermissions === 'object') {
      userPayload.customPermissions = body.customPermissions;
    }

    try {
      await dbSetDoc('users', uid, userPayload, true, firebaseToken);
      if (role === 'admin' || role === 'super_admin' || body?.customPermissions?.approve_users) {
        await dbSetDoc(
          'admins',
          uid,
          { uid, email, role, updatedAt: { __serverTimestamp: true } },
          true,
          firebaseToken
        ).catch(() => {});
      }
      if (referralCode) {
        await dbSetDoc(
          'referral_codes',
          referralCode,
          {
            code: referralCode,
            assignedUserId: uid,
            assignedUserName: userPayload.displayName,
            discountType: 'fixed',
            discountAmount: 15,
            applicableScope: 'all',
            eligibleBundleIds: [],
            bundleDiscounts: {},
            discountPercent: 5,
            commissionPercent: 3,
            usageCount: 0,
            totalEarnings: 0,
            active: true,
            createdAt: { __serverTimestamp: true },
          },
          true,
          firebaseToken
        ).catch(() => {});
      }
      return sendJson(res, 201, {
        success: true,
        uid,
        user: userPayload,
        message: `User "${email}" added to database.`,
      });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'UserCreateFailed',
        message: err?.message || 'Failed to create user profile.',
      });
    }
  }

  if (pathname.startsWith('/api/v1/admin/users/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
    if (!firebaseToken) {
      return sendJson(res, 401, {
        success: false,
        error: 'Unauthorized',
        message: 'Administrator authentication is required.',
      });
    }
    const uid = decodeURIComponent(pathname.replace('/api/v1/admin/users/', '').trim());
    if (!uid || uid.includes('/')) {
      return sendJson(res, 400, { success: false, message: 'Invalid user ID.' });
    }

    if (req.method === 'DELETE') {
      try {
        await dbDeleteDoc('users', uid, firebaseToken);
        await dbDeleteDoc('admins', uid, firebaseToken).catch(() => {});
        await dbDeleteDoc('deleted_accounts', uid, firebaseToken).catch(() => {});
        const reqDocs = await dbQueryCollection(
          'account_change_requests',
          { filters: [{ field: 'uid', op: '==', value: uid }] },
          firebaseToken
        ).catch(() => []);
        await Promise.allSettled(reqDocs.map((d) => dbDeleteDoc('account_change_requests', d.id, firebaseToken)));
        return sendJson(res, 200, { success: true, uid, message: 'User removed from database.' });
      } catch (err: any) {
        return sendJson(res, mapDbErrorStatus(err), {
          success: false,
          error: 'UserDeleteFailed',
          message: err?.message || 'Failed to delete user.',
        });
      }
    }

    const body = await parseBody(req);
    const { uid: _ignoredUid, createdAt: _ignoredCreated, _reconciledFromStore: _ignoredSynth, ...updates } = body || {};
    const patchData: Record<string, any> = {
      ...updates,
      updatedAt: { __serverTimestamp: true },
    };
    try {
      await dbSetDoc('users', uid, { uid, ...patchData }, true, firebaseToken);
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
            firebaseToken
          ).catch(() => {});
        } else if (updates.role && uid !== 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2') {
          await dbDeleteDoc('admins', uid, firebaseToken).catch(() => {});
        }
      }
      return sendJson(res, 200, { success: true, uid, message: 'User updated in database.' });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), {
        success: false,
        error: 'UserUpdateFailed',
        message: err?.message || 'Failed to update user.',
      });
    }
  }

  // POST /api/v1/orders (Frontend -> Backend -> Database)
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
      referralCode,
      discountAmount,
      storeId,
      storeName,
    } = body;

    if (!recipientPhone || amount === undefined || Number(amount) <= 0) {
      return sendJson(res, 400, {
        success: false,
        error: 'Bad Request',
        message: 'recipientPhone and positive amount are required fields.',
      });
    }

    const resolvedPurchaseType: 'self' | 'other' = purchaseType === 'other' ? 'other' : 'self';
    const resolvedPaymentType: PaymentMode =
      paymentMethodType === 'paybill'
        ? 'paybill'
        : paymentMethodType === 'till'
        ? 'till'
        : resolvedPurchaseType === 'other'
        ? 'paybill'
        : 'till';
    const effectivePayer = payerPhone || recipientPhone;
    const credsForOrder = resolveMpesaCredentials(resolvedPaymentType, hostHeader);

    // Account Number rule:
    // - Buy Now / Till (self): NO account number is used (null)
    // - Gift a Friend / Paybill (other): account number is the number receiving the offer
    const storedAccountReference =
      resolvedPaymentType === 'paybill'
        ? String(accountReference || recipientPhone).slice(0, 32)
        : null;

    const resolvedCategory = String(category || 'data').slice(0, 50);
    const isAirtime = resolvedCategory.toLowerCase() === 'airtime';

    try {
      const orderPayload: Record<string, any> = {
        customerType: customerType === 'registered' || userId ? 'registered' : 'guest',
        userId: userId || null,
        userEmail: userEmail || null,
        purchaseType: resolvedPurchaseType,
        recipientPhone: String(recipientPhone).slice(0, 25),
        payerPhone: String(effectivePayer).slice(0, 25),
        paymentMethodType: resolvedPaymentType,
        shortcodeUsed: credsForOrder.partyB || null,
        accountReference: storedAccountReference,
        bundleId: bundleId || null,
        bundleName: String(bundleName || 'Custom Telecom Bundle').slice(0, 100),
        network: String(network || 'Safaricom').slice(0, 50),
        category: resolvedCategory,
        amount: Number(amount),
        referralCode: referralCode || null,
        discountAmount: typeof discountAmount === 'number' ? discountAmount : 0,
        storeId: storeId || null,
        storeName: storeName || null,
        status: 'pending',
        ...(isAirtime ? { airtimeStatus: 'pending', airtimeProvider: 'instalipa' } : {}),
        createdAt: { __serverTimestamp: true },
        updatedAt: { __serverTimestamp: true },
      };

      const { id: createdOrderId } = await dbAddDoc('orders', orderPayload, firebaseToken);

      // Update store metrics via backend -> database when permitted
      if (storeId) {
        try {
          const storeSnap = await dbGetDoc('stores', String(storeId), firebaseToken);
          if (storeSnap.exists && storeSnap.data) {
            await dbUpdateDoc(
              'stores',
              String(storeId),
              {
                totalSales: (Number(storeSnap.data.totalSales) || 0) + Number(amount),
                ordersCount: (Number(storeSnap.data.ordersCount) || 0) + 1,
                updatedAt: { __serverTimestamp: true },
              },
              firebaseToken
            );
          }
        } catch {
          // Store totals update requires store owner/admin privileges per firestore.rules
        }
      }

      // Increment referral code usage when permitted
      if (referralCode) {
        try {
          const upperCode = String(referralCode).trim().toUpperCase();
          const matchedRefs = await dbQueryCollection(
            'referral_codes',
            { filters: [{ field: 'code', op: '==', value: upperCode }], limitCount: 1 },
            firebaseToken
          );
          if (matchedRefs.length > 0) {
            const target = matchedRefs[0];
            const commPct = Number(target.data?.commissionPercent || 0);
            const commAmt = Math.round((Number(amount) * commPct) / 100);
            await dbUpdateDoc(
              'referral_codes',
              target.id,
              {
                usageCount: (Number(target.data?.usageCount) || 0) + 1,
                totalEarnings: (Number(target.data?.totalEarnings) || 0) + commAmt,
              },
              firebaseToken
            );
          }
        } catch {
          // Guest checkouts may not have write access to referral_codes
        }
      }

      return sendJson(res, 201, {
        success: true,
        orderId: createdOrderId,
        status: 'pending',
        paymentMethodType: resolvedPaymentType,
        recipientPhone,
        payerPhone: effectivePayer,
        bundleName: orderPayload.bundleName,
        network: orderPayload.network,
        amount: Number(amount),
        currency: 'KES',
        message: 'Order persisted via Backend Gateway.',
        createdAt: new Date().toISOString(),
      });
    } catch (err: any) {
      return sendJson(res, 400, {
        success: false,
        error: 'OrderCreationFailed',
        message: err?.message || 'Failed to save order to database.',
      });
    }
  }

  // GET /api/v1/orders/:orderId (Database -> Backend -> Frontend)
  if (pathname.startsWith('/api/v1/orders/') && req.method === 'GET') {
    const orderId = decodeURIComponent(pathname.replace('/api/v1/orders/', '').trim());
    if (!orderId || orderId.includes('/')) {
      return sendJson(res, 400, { success: false, message: 'Invalid order ID.' });
    }
    const queryCheckoutId = (searchParams.get('checkoutRequestId') || '').trim();
    try {
      const memSession = PAYMENT_SESSIONS.get(orderId);
      let migratedTargetId = MIGRATED_ORDER_IDS.get(orderId) || memSession?.orderId;
      if (migratedTargetId === orderId) migratedTargetId = undefined;

      let result = await dbGetDoc('orders', orderId, firebaseToken);
      const checkoutIdToCheck =
        queryCheckoutId ||
        (result.exists && typeof result.data?.checkoutRequestId === 'string' && result.data.checkoutRequestId) ||
        memSession?.checkoutRequestId ||
        '';

      // If order was already promoted to its real M-Pesa transaction code, resolve via callback record
      if (!result.exists && !migratedTargetId && checkoutIdToCheck) {
        const cbSnap = await dbGetDoc('payment_callbacks', checkoutIdToCheck, null).catch(() => null);
        if (cbSnap?.exists && cbSnap.data?.status === 'completed' && cbSnap.data?.mpesaRef) {
          migratedTargetId = sanitizeMpesaOrderId(String(cbSnap.data.mpesaRef));
        }
      }

      if (!result.exists && migratedTargetId) {
        const migratedRes = await dbGetDoc('orders', migratedTargetId, firebaseToken).catch(() =>
          dbGetDoc('orders', migratedTargetId!, null)
        );
        if (migratedRes.exists && migratedRes.data) {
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
            const promotedSnap = await dbGetDoc('orders', cbUpdate.promotedOrderId, firebaseToken).catch(() =>
              dbGetDoc('orders', cbUpdate.promotedOrderId!, null).catch(() => null)
            );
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

      return sendJson(res, 200, {
        success: true,
        exists: Boolean(result.exists || mergedOrder),
        migratedFrom: mergedOrder && mergedOrder.id !== orderId ? orderId : undefined,
        order: mergedOrder,
      });
    } catch (err: any) {
      return sendJson(res, 400, { success: false, message: err?.message || 'Unable to fetch order.' });
    }
  }

  // PATCH / POST /api/v1/orders/:orderId/status (Frontend -> Backend -> Database)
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
      return sendJson(res, 400, { success: false, message: 'orderId and status are required.' });
    }
    try {
      const existingOrder = await dbGetDoc('orders', orderId, firebaseToken).catch(() => null);

      if (status === 'completed') {
        const checkoutId =
          existingOrder?.data?.checkoutRequestId ||
          PAYMENT_SESSIONS.get(orderId)?.checkoutRequestId ||
          PAYMENT_SESSIONS.get(rawOrderId)?.checkoutRequestId;
        const cbSnap = checkoutId
          ? await dbGetDoc('payment_callbacks', String(checkoutId), null).catch(() => null)
          : null;
        const hasConfirmedCallback =
          Boolean(existingOrder?.data?.callbackConfirmed && existingOrder?.data?.mpesaRef) ||
          Boolean(cbSnap?.exists && cbSnap.data?.callbackConfirmed && cbSnap.data?.status === 'completed' && cbSnap.data?.mpesaRef);
        if (!hasConfirmedCallback) {
          return sendJson(res, 403, {
            success: false,
            message: 'Payment completion requires a confirmed Safaricom M-Pesa callback.',
          });
        }
      } else if (existingOrder && !existingOrder.exists) {
        return sendJson(res, 200, { success: true, orderId, status, ignoredMissing: true });
      }

      const updateData: Record<string, any> = {
        status,
        updatedAt: { __serverTimestamp: true },
      };
      if (mpesaRef !== undefined) updateData.mpesaRef = mpesaRef;
      if (failureMessage !== undefined) updateData.failureMessage = failureMessage;
      try {
        await safeUpdateOrderInDb(orderId, updateData, firebaseToken);
      } catch (updateErr: any) {
        if (updateErr?.code === 'not-found' && status !== 'completed') {
          return sendJson(res, 200, { success: true, orderId, status, ignoredMissing: true });
        }
        throw updateErr;
      }

      const existingSess = PAYMENT_SESSIONS.get(orderId) || PAYMENT_SESSIONS.get(rawOrderId);
      if (existingSess) {
        existingSess.status = status;
        if (mpesaRef !== undefined) existingSess.mpesaRef = mpesaRef;
        if (failureMessage !== undefined) existingSess.failureMessage = failureMessage;
        existingSess.updatedAt = new Date().toISOString();
        PAYMENT_SESSIONS.set(existingSess.orderId || orderId, existingSess);
      }

      return sendJson(res, 200, { success: true, orderId, status });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), { success: false, message: err?.message || 'Unable to update order status.' });
    }
  }

  // GET /api/v1/referrals/:code (Database -> Backend -> Frontend)
  if (pathname.startsWith('/api/v1/referrals/')) {
    const code = decodeURIComponent(pathname.replace('/api/v1/referrals/', '').trim()).toUpperCase();
    if (!code) {
      return sendJson(res, 400, { success: false, valid: false, message: 'Referral code is required.' });
    }
    try {
      const matched = await dbQueryCollection(
        'referral_codes',
        { filters: [{ field: 'code', op: '==', value: code }], limitCount: 1 },
        firebaseToken
      );
      if (matched.length > 0) {
        const refData = matched[0].data || {};
        const isExpired = refData.expiresAt ? new Date(refData.expiresAt).getTime() < Date.now() : false;
        const isValid = refData.active !== false && !isExpired;
        return sendJson(res, 200, {
          success: true,
          code,
          valid: isValid,
          discountAmount: refData.discountAmount ?? 0,
          discountPercent: refData.discountPercent ?? 0,
          commissionPercent: refData.commissionPercent ?? 0,
          applicableScope: refData.applicableScope || 'all',
          status: isValid ? 'active' : isExpired ? 'expired' : 'inactive',
        });
      }
      return sendJson(res, 200, {
        success: true,
        code,
        valid: false,
        discountAmount: 0,
        discountPercent: 0,
        commissionPercent: 0,
        status: 'not_found',
      });
    } catch (err: any) {
      return sendJson(res, mapDbErrorStatus(err), { success: false, message: err?.message || 'Unable to check referral code.' });
    }
  }

  // GET /api/v1/mpesa/config - Returns safe masked Vercel env key status & Till/Paybill routing status
  if (pathname === '/api/v1/mpesa/config' && req.method === 'GET') {
    return sendJson(res, 200, {
      success: true,
      config: getSafePublicConfig(hostHeader),
    });
  }

  // POST /api/v1/mpesa/test-connection - Test Safaricom OAuth token generation from Vercel env keys
  if (pathname === '/api/v1/mpesa/test-connection' && req.method === 'POST') {
    const body = await parseBody(req);
    const mode: PaymentMode = body.mode === 'till' ? 'till' : 'paybill';
    const creds = resolveMpesaCredentials(mode, hostHeader);

    if (!isValidDarajaCredential(creds.consumerKey, creds.consumerSecret)) {
      return sendJson(res, 200, {
        success: false,
        mode,
        environment: creds.environment,
        message:
          mode === 'till'
            ? 'Vercel environment keys till_consumer_key and till_consumer_secret_key are not set or invalid.'
            : 'Vercel environment keys consumer_key and consumer_secret_key are not set or invalid.',
      });
    }

    try {
      const { accessToken, environment: resolvedEnv } = await getDarajaAccessTokenWithAutoEnv(creds);
      LAST_MPESA_TEST = {
        lastTestedAt: new Date().toISOString(),
        lastTestStatus: 'success',
        lastTestMessage: `Daraja OAuth verified (${resolvedEnv.toUpperCase()} • ${mode.toUpperCase()}).`,
      };

      return sendJson(res, 200, {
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

      return sendJson(res, 200, {
        success: false,
        mode,
        environment: creds.environment,
        message: `M-Pesa connection test failed: ${err.message}. Check your Vercel environment variables.`,
      });
    }
  }

  // GET /api/v1/mpesa/test-status/:checkoutRequestId - Poll callback outcome for Admin test STK push
  if (pathname.startsWith('/api/v1/mpesa/test-status/') && req.method === 'GET') {
    const checkoutRequestId = decodeURIComponent(pathname.replace('/api/v1/mpesa/test-status/', '').trim());
    if (!checkoutRequestId) {
      return sendJson(res, 400, { success: false, message: 'checkoutRequestId is required.' });
    }
    try {
      const cbDoc = await dbGetDoc('payment_callbacks', checkoutRequestId, null);
      if (cbDoc.exists && cbDoc.data) {
        return sendJson(res, 200, {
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
      return sendJson(res, 200, {
        success: true,
        checkoutRequestId,
        status: 'pending',
        callbackConfirmed: false,
      });
    } catch (err: any) {
      return sendJson(res, 500, { success: false, message: err?.message || 'Unable to check test callback status.' });
    }
  }

  // POST /api/v1/mpesa/test-stk - Send live test STK Push using Till (Buy Now) or Paybill (Gift a Friend) Vercel keys
  if (pathname === '/api/v1/mpesa/test-stk' && req.method === 'POST') {
    const body = await parseBody(req);
    const { phone, recipientPhone, amount = 1, mode: rawMode } = body;
    const mode: PaymentMode = rawMode === 'till' ? 'till' : 'paybill';

    if (!phone) {
      return sendJson(res, 400, {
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
      return sendJson(res, 503, {
        success: false,
        mode,
        missingKeys: creds.missingEnvKeys,
        message:
          mode === 'till'
            ? `Cannot send real STK push: Missing Vercel key(s): ${creds.missingEnvKeys.join(', ') || 'till_consumer_key, till_consumer_secret_key, till_pass_key, till_short_code'}.`
            : `Cannot send real STK push: Missing Vercel key(s): ${creds.missingEnvKeys.join(', ') || 'consumer_key, consumer_secret_key, pass_key, short_code'}.`,
      });
    }

    if (!creds.hasValidCallbackUrl) {
      return sendJson(res, 400, {
        success: false,
        mode,
        message:
          'Cannot send real STK push: A public HTTPS callback URL is required. Set MPESA_CALLBACK_URL in Vercel (e.g. https://your-domain.vercel.app/api/v1/payments/callback).',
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
          null
        ).catch(() => {});

        return sendJson(res, 200, {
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
      return sendJson(res, 400, {
        success: false,
        mode,
        environment: resolvedEnv,
        responseCode: stkData.ResponseCode || stkData.errorCode,
        message: formatDarajaErrorMessage(mode, rawTestErr, creds),
      });
    } catch (err: any) {
      return sendJson(res, 502, {
        success: false,
        mode,
        message: `Test STK Push error: ${err.message}`,
      });
    }
  }

  // POST /api/v1/payments/stk-push - Customer Checkout Real STK Push Only
  // - purchaseType === 'other' (Gift a Friend) -> PAYBILL 1446558 (CustomerPayBillOnline), AccountReference = recipientPhone, STK -> payerPhone
  // - purchaseType === 'self'  (Buy Now)       -> TILL 4979027 (CustomerBuyGoodsOnline), NO Account Number, STK -> payerPhone
  // - Buy Airtime                              -> PAYBILL 1446558 (CustomerPayBillOnline), AccountReference = 'Airtime', STK -> payerPhone
  // - Store Owner Subscription / Renewal       -> PAYBILL 1446558 (CustomerPayBillOnline), AccountReference = store/subscription tag, STK -> payerPhone
  if (pathname === '/api/v1/payments/stk-push' && req.method === 'POST') {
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
    } = body;

    if (!payerPhone || !amount) {
      return sendJson(res, 400, {
        success: false,
        error: 'Bad Request',
        message: 'payerPhone and amount are required to initiate M-Pesa STK push.',
      });
    }

    const resolvedPurchaseType: 'self' | 'other' =
      purchaseType === 'other' || purchaseType === 'gift' ? 'other' : 'self';
    const resolvedMode: PaymentMode =
      paymentMethodType === 'paybill'
        ? 'paybill'
        : paymentMethodType === 'till'
        ? 'till'
        : resolvedPurchaseType === 'other'
        ? 'paybill'
        : 'till';

    const creds = resolveMpesaCredentials(resolvedMode, hostHeader);
    const formattedPayerPhone = formatMpesaPhone(payerPhone);
    const effectiveRecipient =
      recipientPhone && String(recipientPhone).trim()
        ? String(recipientPhone).trim()
        : resolvedPurchaseType === 'self'
        ? payerPhone
        : accountReference || payerPhone;

    // AccountReference Rule:
    // - Buy Now (Till / self): NO account number is used (null returned to frontend & stored on order); Daraja BuyGoods API receives static tag 'BuyGoods'
    // - Buy Airtime (Paybill): 'Airtime'
    // - Store Subscription (Paybill): provided accountReference (e.g. 'Subscription' / store slug)
    // - Gift a Friend (Paybill / other): recipient's phone number receiving the offer
    const explicitAccRefRaw = typeof accountReference === 'string' ? accountReference.trim() : '';
    const publicAccRef =
      resolvedMode === 'paybill'
        ? explicitAccRefRaw
          ? formatAccountReferencePhone(explicitAccRefRaw, 'PAYBILL')
          : formatAccountReferencePhone(effectiveRecipient, 'GIFT')
        : null;
    const darajaAccRef = publicAccRef || 'BuyGoods';
    const resolvedCategory = String(
      category || (String(publicAccRef || '').toLowerCase() === 'airtime' ? 'airtime' : 'data')
    ).slice(0, 50);
    const resolvedCategoryLower = resolvedCategory.toLowerCase();

    // Enforce Safaricom rules:
    // 1. Payer phone receiving M-Pesa STK Push must ALWAYS be a Safaricom M-Pesa number.
    if (!isSafaricomMsisdn(formattedPayerPhone)) {
      const payerErr =
        'The phone number making M-Pesa payment must be a Safaricom number (e.g. 070x, 071x, 072x, 079x, 011x).';
      if (orderId) {
        await safeUpdateOrderInDb(
          orderId,
          {
            status: 'failed',
            failureMessage: payerErr.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          },
          firebaseToken
        ).catch(() => {});
      }
      return sendJson(res, 400, {
        success: false,
        error: 'Invalid Payer Network',
        message: payerErr,
      });
    }

    // 2. When buying airtime or offers for self, only Safaricom carrier/offers & Safaricom numbers are allowed.
    if (resolvedPurchaseType === 'self' && resolvedCategoryLower !== 'subscription') {
      const formattedRecipient = formatMpesaPhone(effectiveRecipient);
      const netLower = String(network || '').trim().toLowerCase();
      const isAirtime =
        resolvedCategoryLower === 'airtime' || String(publicAccRef || '').toLowerCase() === 'airtime';

      if (isAirtime) {
        if (normalizeAirtimeNetwork(network) !== 'Safaricom' || !isSafaricomMsisdn(formattedRecipient)) {
          const selfAirtimeErr =
            'Buying airtime for self is only allowed for Safaricom numbers and the Safaricom carrier.';
          if (orderId) {
            await safeUpdateOrderInDb(
              orderId,
              {
                status: 'failed',
                failureMessage: selfAirtimeErr.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              },
              firebaseToken
            ).catch(() => {});
          }
          return sendJson(res, 400, {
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
            await safeUpdateOrderInDb(
              orderId,
              {
                status: 'failed',
                failureMessage: selfOfferErr.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              },
              firebaseToken
            ).catch(() => {});
          }
          return sendJson(res, 400, {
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
          ? `Unable to send real M-Pesa STK Push: Missing Vercel environment variable(s) (${creds.missingEnvKeys.join(', ') || 'till_consumer_key, till_consumer_secret_key, till_pass_key, till_short_code'}).`
          : `Unable to send real M-Pesa STK Push: Missing Vercel environment variable(s) (${creds.missingEnvKeys.join(', ') || 'consumer_key, consumer_secret_key, pass_key, short_code'}).`;
      if (orderId) {
        await safeUpdateOrderInDb(
          orderId,
          {
            status: 'failed',
            failureMessage: missingErr.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          },
          firebaseToken
        ).catch(() => {});
      }
      return sendJson(res, 503, {
        success: false,
        liveGateway: false,
        paymentMethodType: resolvedMode,
        missingKeys: creds.missingEnvKeys,
        message: missingErr,
      });
    }

    if (!creds.hasValidCallbackUrl) {
      const cbErr =
        'Unable to send real M-Pesa STK Push: A public HTTPS CallBackURL is required so Safaricom can confirm payment completion or cancellation. Set MPESA_CALLBACK_URL in Vercel.';
      if (orderId) {
        await safeUpdateOrderInDb(
          orderId,
          {
            status: 'failed',
            failureMessage: cbErr.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          },
          firebaseToken
        ).catch(() => {});
      }
      return sendJson(res, 400, {
        success: false,
        liveGateway: false,
        paymentMethodType: resolvedMode,
        message: cbErr,
      });
    }

    const txDesc = (bundleName || 'Telecom Bundle Payment').substring(0, 20);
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
          Amount: Math.max(1, Math.round(Number(amount))),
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
            accountReference: publicAccRef,
            payerPhone,
            formattedPhone: formattedPayerPhone,
            recipientPhone: effectiveRecipient,
            amount: Number(amount),
            bundleName: bundleName || 'Telecom Bundle',
            network: network || 'Safaricom',
            category: resolvedCategory,
            purchaseType: resolvedPurchaseType,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });

          await safeUpdateOrderInDb(
            orderId,
            {
              checkoutRequestId: liveCheckoutId,
              shortcodeUsed: creds.partyB || null,
              paymentMethodType: resolvedMode,
              accountReference: publicAccRef,
              callbackConfirmed: false,
              updatedAt: { __serverTimestamp: true },
            },
            firebaseToken
          ).catch(() => {});
        }

        await dbSetDoc(
          'payment_callbacks',
          liveCheckoutId,
          {
            checkoutRequestId: liveCheckoutId,
            merchantRequestId: liveMerchantId || null,
            orderId: orderId || null,
            status: 'pending',
            callbackConfirmed: false,
            paymentMethodType: resolvedMode,
            shortcodeUsed: creds.partyB || null,
            accountReference: publicAccRef,
            payerPhone: String(formattedPayerPhone).slice(0, 25),
            recipientPhone: String(effectiveRecipient).slice(0, 25),
            amount: Number(amount),
            resultCode: null,
            resultDesc: null,
            mpesaRef: null,
            failureMessage: null,
            createdAt: { __serverTimestamp: true },
            updatedAt: { __serverTimestamp: true },
          },
          true,
          null
        ).catch(() => {});

        return sendJson(res, 200, {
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
        await safeUpdateOrderInDb(
          orderId,
          {
            status: 'failed',
            failureMessage: String(darajaErr).slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          },
          firebaseToken
        ).catch(() => {});
      }
      return sendJson(res, 400, {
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
        await safeUpdateOrderInDb(
          orderId,
          {
            status: 'failed',
            failureMessage: String(errMsg).slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          },
          firebaseToken
        ).catch(() => {});
      }
      return sendJson(res, 502, {
        success: false,
        liveGateway: true,
        paymentMethodType: resolvedMode,
        message: `M-Pesa Daraja Error: ${errMsg}`,
      });
    }
  }

  // GET /api/v1/payments/query-stk/:checkoutRequestId
  // Note: Authoritative completion ONLY comes from Daraja Callback.
  // STK Query may surface immediate cancellation / insufficient funds / errors, or confirm from stored callback record.
  if (pathname.startsWith('/api/v1/payments/query-stk/')) {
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

    // 1. Check authoritative callback record in Firestore first
    if (checkoutRequestId) {
      const existingCb = await dbGetDoc('payment_callbacks', checkoutRequestId, null).catch(() => null);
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
        return sendJson(res, 200, {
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

    const resolvedOrderId = queryOrderId || matchedSession?.orderId || '';
    const mode: PaymentMode =
      queryModeParam === 'till'
        ? 'till'
        : queryModeParam === 'paybill'
        ? 'paybill'
        : matchedSession?.paymentMethodType === 'till'
        ? 'till'
        : 'paybill';

    const creds = resolveMpesaCredentials(mode, hostHeader);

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
          // Do NOT complete without callback confirmation! Check Firestore callback doc in case callback just arrived.
          const latestCb = await dbGetDoc('payment_callbacks', checkoutRequestId, null).catch(() => null);
          if (latestCb?.exists && latestCb.data?.callbackConfirmed && latestCb.data?.status === 'completed' && latestCb.data?.mpesaRef) {
            normalizedStatus = 'completed';
            resolvedReceipt = String(latestCb.data.mpesaRef);
            callbackConfirmed = true;
          } else {
            normalizedStatus = 'pending';
          }
        } else if (rawCode === '1032' || rawCode === 1032) {
          // Only immediate cancellation when Daraja explicitly confirms subscriber pressed Cancel (1032)
          normalizedStatus = 'cancelled';
          failureMessage = rawDesc
            ? `Payment has been cancelled (${rawDesc}).`
            : 'Payment has been cancelled by subscriber.';
        } else if (rawCode === '1' || rawCode === 1 || descLower.includes('insufficient')) {
          normalizedStatus = 'insufficient_funds';
          failureMessage = rawDesc || 'Insufficient funds in M-Pesa account.';
        } else {
          // Non-terminal / delayed query results (e.g. 1037 / 2001 from stkpushquery) must NOT cancel the prompt prematurely;
          // let the user enter PIN and wait for Safaricom's authoritative callback.
          normalizedStatus = 'pending';
        }

        if (matchedSession && normalizedStatus !== 'pending') {
          matchedSession.status = normalizedStatus;
          if (resolvedReceipt) matchedSession.mpesaRef = resolvedReceipt;
          if (failureMessage) matchedSession.failureMessage = failureMessage;
          matchedSession.callbackConfirmed = callbackConfirmed;
          matchedSession.updatedAt = new Date().toISOString();
          PAYMENT_SESSIONS.set(matchedSession.orderId, matchedSession);
        }

        if (normalizedStatus === 'cancelled' || normalizedStatus === 'insufficient_funds') {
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
            null
          ).catch(() => {});

          if (resolvedOrderId) {
            await safeUpdateOrderInDb(
              resolvedOrderId,
              {
                status: normalizedStatus,
                failureMessage: failureMessage.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              },
              firebaseToken
            ).catch(() => {});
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

        return sendJson(res, 200, {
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
        return sendJson(res, 200, {
          success: true,
          liveQuery: false,
          normalizedStatus: 'pending',
          mode,
          message: err.message,
        });
      }
    }

    return sendJson(res, 200, {
      success: true,
      liveQuery: false,
      normalizedStatus: 'pending',
      mode,
      message: 'Query not dispatched; Vercel Daraja credentials not configured for this mode.',
    });
  }

  // GET /api/v1/payments/status/:orderId
  // Strictly reads persisted Firestore order & callback state; never auto-completes without a confirmed Daraja callback.
  if (pathname.startsWith('/api/v1/payments/status/')) {
    const targetOrderId = decodeURIComponent(pathname.replace('/api/v1/payments/status/', '').trim());
    const queryCheckoutId = (searchParams.get('checkoutRequestId') || '').trim();
    const session = PAYMENT_SESSIONS.get(targetOrderId);

    if (!session || session.status === 'pending') {
      try {
        let lookupOrderId = MIGRATED_ORDER_IDS.get(targetOrderId) || targetOrderId;
        let dbOrder = await dbGetDoc('orders', lookupOrderId, firebaseToken).catch(() => ({ exists: false, id: lookupOrderId, data: null as any }));
        const checkoutId = queryCheckoutId || dbOrder.data?.checkoutRequestId || session?.checkoutRequestId;

        if ((!dbOrder.exists || dbOrder.data?.status === 'pending') && checkoutId) {
          const cbSync = await syncOrderFromCallbackRecord(lookupOrderId, checkoutId, firebaseToken);
          if (cbSync) {
            if (cbSync.promotedOrderId) {
              lookupOrderId = cbSync.promotedOrderId;
              const promotedOrder = await dbGetDoc('orders', lookupOrderId, firebaseToken).catch(() =>
                dbGetDoc('orders', lookupOrderId, null).catch(() => null)
              );
              if (promotedOrder?.exists && promotedOrder.data) {
                dbOrder = promotedOrder;
              }
            }
            if (!dbOrder.exists || !dbOrder.data) {
              return sendJson(res, 200, {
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

          const parseTsMs = (tsVal: any): number =>
            typeof tsVal?.seconds === 'number'
              ? tsVal.seconds * 1000
              : typeof tsVal === 'string'
              ? Date.parse(tsVal)
              : NaN;
          const updatedMs = parseTsMs(dbOrder.data.updatedAt);
          const createdMs = parseTsMs(dbOrder.data.createdAt);
          const referenceMs = Number.isFinite(updatedMs) ? updatedMs : createdMs;
          const elapsedMs = Number.isFinite(referenceMs) ? Date.now() - referenceMs : 0;

          if (dbStatus === 'pending' && Number.isFinite(referenceMs) && elapsedMs >= 210000) {
            dbStatus = 'cancelled';
            resolvedFailureMsg = 'Payment has been cancelled (timed out after 3 minutes without M-Pesa callback).';
            await safeUpdateOrderInDb(
              lookupOrderId,
              {
                status: 'cancelled',
                failureMessage: resolvedFailureMsg.slice(0, 256),
                updatedAt: { __serverTimestamp: true },
              },
              firebaseToken
            ).catch(() => {});
          }

          if (!session) {
            return sendJson(res, 200, {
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
            return sendJson(res, 200, {
              success: true,
              ...session,
            });
          }
        }
      } catch {}
    }

    if (!session) {
      return sendJson(res, 200, {
        success: true,
        orderId: targetOrderId,
        status: 'pending',
        callbackConfirmed: false,
        message: 'Waiting for Safaricom M-Pesa callback confirmation...',
      });
    }

    if (session.status === 'pending' && (session.updatedAt || session.createdAt)) {
      const ageMs = Date.now() - new Date(session.updatedAt || session.createdAt).getTime();
      if (ageMs >= 210000) {
        session.status = 'cancelled';
        session.failureMessage = 'Payment has been cancelled (timed out after 3 minutes without M-Pesa callback).';
        session.updatedAt = new Date().toISOString();
        PAYMENT_SESSIONS.set(targetOrderId, session);
        await safeUpdateOrderInDb(
          targetOrderId,
          {
            status: 'cancelled',
            failureMessage: session.failureMessage.slice(0, 256),
            updatedAt: { __serverTimestamp: true },
          },
          firebaseToken
        ).catch(() => {});
      }
    }

    return sendJson(res, 200, {
      success: true,
      ...session,
    });
  }

  // POST /api/v1/payments/callback - Authoritative Safaricom M-Pesa STK Callback Webhook
  if (pathname === '/api/v1/payments/callback' && req.method === 'POST') {
    const callbackData = await parseBody(req);
    console.log('[M-Pesa Webhook Callback received]:', JSON.stringify(callbackData));

    const stkCallback = callbackData?.Body?.stkCallback;
    if (stkCallback) {
      const checkoutId = String(stkCallback.CheckoutRequestID || '').trim();
      const merchantId = String(stkCallback.MerchantRequestID || '').trim();
      const resultCode = Number(stkCallback.ResultCode);
      const resultDesc = String(stkCallback.ResultDesc || '').trim();
      const descLower = resultDesc.toLowerCase();

      const metaItems = Array.isArray(stkCallback.CallbackMetadata?.Item)
        ? stkCallback.CallbackMetadata.Item
        : [];
      const findMeta = (name: string) => metaItems.find((i: any) => i?.Name === name)?.Value;
      const receiptRaw = findMeta('MpesaReceiptNumber');
      const paidAmountRaw = findMeta('Amount');
      const callbackPhoneRaw = findMeta('PhoneNumber');
      const txDateRaw = findMeta('TransactionDate');

      let resolvedStatus: 'completed' | 'insufficient_funds' | 'cancelled' | 'failed' = 'failed';
      let mpesaRef: string | null = null;
      let failureMessage: string | null = null;

      if (resultCode === 0) {
        if (receiptRaw) {
          resolvedStatus = 'completed';
          mpesaRef = String(receiptRaw).trim().slice(0, 64);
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

      let resolvedOrderId: string | null = searchParams.get('orderId') || null;
      let existingCbData: any = null;

      if (checkoutId) {
        const cbSnap = await dbGetDoc('payment_callbacks', checkoutId, null).catch(() => null);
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

      const canonicalMpesaOrderId =
        resolvedStatus === 'completed' && mpesaRef ? sanitizeMpesaOrderId(mpesaRef) : '';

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
            callbackConfirmed: true,
            resultCode: Number.isFinite(resultCode) ? resultCode : null,
            resultDesc: resultDesc ? resultDesc.slice(0, 256) : null,
            mpesaRef,
            failureMessage: failureMessage ? failureMessage.slice(0, 256) : null,
            paidAmount: paidAmountRaw !== undefined && paidAmountRaw !== null ? Number(paidAmountRaw) : null,
            callbackPhone: callbackPhoneRaw !== undefined && callbackPhoneRaw !== null ? String(callbackPhoneRaw).slice(0, 32) : null,
            transactionDate: txDateRaw !== undefined && txDateRaw !== null ? String(txDateRaw).slice(0, 64) : null,
            updatedAt: { __serverTimestamp: true },
          },
          true,
          null
        ).catch(() => {});
      }

      if (resolvedStatus === 'completed' && canonicalMpesaOrderId) {
        await promoteOrderToMpesaReceipt(
          resolvedOrderId,
          checkoutId,
          canonicalMpesaOrderId,
          {
            resultCode: Number.isFinite(resultCode) ? resultCode : null,
            resultDesc: resultDesc || null,
            paidAmount: paidAmountRaw !== undefined && paidAmountRaw !== null ? Number(paidAmountRaw) : null,
            callbackPhone: callbackPhoneRaw !== undefined && callbackPhoneRaw !== null ? String(callbackPhoneRaw) : null,
          },
          null
        );
      } else if (resolvedOrderId) {
        const existingSession = PAYMENT_SESSIONS.get(resolvedOrderId) || {
          orderId: resolvedOrderId,
          checkoutRequestId: checkoutId,
          status: 'pending',
          createdAt: new Date().toISOString(),
        };
        existingSession.status = resolvedStatus;
        existingSession.callbackConfirmed = true;
        existingSession.resultCode = Number.isFinite(resultCode) ? resultCode : null;
        existingSession.resultDesc = resultDesc;
        if (mpesaRef) existingSession.mpesaRef = mpesaRef;
        if (failureMessage) existingSession.failureMessage = failureMessage;
        existingSession.updatedAt = new Date().toISOString();
        PAYMENT_SESSIONS.set(resolvedOrderId, existingSession);

        await safeUpdateOrderInDb(
          resolvedOrderId,
          {
            status: resolvedStatus,
            callbackConfirmed: true,
            ...(Number.isFinite(resultCode) ? { resultCode } : {}),
            ...(resultDesc ? { resultDesc: resultDesc.slice(0, 256) } : {}),
            ...(mpesaRef ? { mpesaRef } : {}),
            ...(failureMessage ? { failureMessage: failureMessage.slice(0, 256) } : {}),
            updatedAt: { __serverTimestamp: true },
          },
          null
        ).catch(() => {});
      }
    }

    return sendJson(res, 200, {
      ResultCode: 0,
      ResultDesc: 'Callback received and processed successfully by Vidziko',
    });
  }

  return sendJson(res, 404, {
    success: false,
    error: 'Endpoint Not Found',
    requestedUrl: pathname,
  });
  } catch (unhandledErr: any) {
    console.error('[Backend API Unhandled Error]:', unhandledErr);
    return sendJson(res, 500, {
      success: false,
      error: 'InternalServerError',
      message: unhandledErr?.message || 'Unexpected backend error processing request.',
    });
  }
}
