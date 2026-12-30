import type { IncomingMessage } from 'http';

const DISALLOWED_INJECTION_PATTERNS: RegExp[] = [
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|style|link|meta|base|form)\b/i,
  /\bon[a-z]{2,20}\s*=/i,
  /(?:javascript|vbscript)\s*:/i,
  /data\s*:\s*text\/html/i,
  /<\s*[a-z!/][^>]*>/i,
];

const SAFE_CATALOG_OR_IMAGE_DATA_RE =
  /^data:(?:application\/pdf|image\/(?:png|jpeg|jpg|webp|gif));base64,[a-zA-Z0-9+/=]+$/i;

const URL_FIELD_KEYS = new Set([
  'catalogUrl',
  'whatsappGroupLink',
  'whatsappChannelLink',
  'storeLogoUrl',
  'imageUrl',
  'photoURL',
]);

const SKIP_DEEP_SANITIZE_KEYS = new Set([
  'password',
  'passKey',
  'consumerSecret',
  'secretKey',
  'apiKey',
  'private_key',
  '__serverTimestamp',
]);

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function createValidationError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'invalid-argument';
  return err;
}

export function containsDangerousMarkup(value: unknown): boolean {
  const str = String(value ?? '');
  if (!str) return false;
  return DISALLOWED_INJECTION_PATTERNS.some((re) => re.test(str));
}

export function stripDangerousCharacters(value: string, maxLength = 2000): string {
  return value
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Validates and cleans a plain-text user field on the server.
 * Rejects script tags, HTML elements, event handlers (onerror=, onload=), and javascript: URIs.
 */
export function validateSafePlainText(
  rawValue: unknown,
  fieldLabel: string,
  options: { required?: boolean; minLength?: number; maxLength?: number } = {}
): string {
  const { required = false, minLength = 0, maxLength = 500 } = options;
  const raw = rawValue === undefined || rawValue === null ? '' : String(rawValue);

  if (containsDangerousMarkup(raw)) {
    throw createValidationError(`${fieldLabel} contains disallowed HTML, script, or event-handler characters.`);
  }

  const cleaned = stripDangerousCharacters(raw, maxLength);
  if (required && !cleaned) {
    throw createValidationError(`${fieldLabel} is required.`);
  }
  if (minLength > 0 && cleaned.length > 0 && cleaned.length < minLength) {
    throw createValidationError(`${fieldLabel} must be at least ${minLength} characters.`);
  }
  return cleaned;
}

export function sanitizeUrlForStorage(fieldKey: string, rawValue: unknown): string | null {
  if (rawValue === null || rawValue === undefined) return null;
  const raw = String(rawValue).trim();
  if (!raw) return null;

  if (fieldKey === 'catalogUrl' || fieldKey === 'storeLogoUrl' || fieldKey === 'imageUrl') {
    if (SAFE_CATALOG_OR_IMAGE_DATA_RE.test(raw)) {
      return raw;
    }
    if (/^data:/i.test(raw) || /^(?:javascript|vbscript|file):/i.test(raw)) {
      throw createValidationError(`${fieldKey} uses an unsafe URL scheme.`);
    }
  } else if (/^(?:javascript|vbscript|data|file):/i.test(raw)) {
    throw createValidationError(`${fieldKey} uses an unsafe URL scheme.`);
  }

  const candidate =
    /^https?:\/\//i.test(raw) || raw.startsWith('/')
      ? raw
      : `https://${raw.replace(/^\/+/, '')}`;

  if (candidate.startsWith('/')) {
    if (candidate.startsWith('//') || containsDangerousMarkup(candidate)) {
      throw createValidationError(`${fieldKey} contains an invalid path.`);
    }
    return candidate.slice(0, 2048);
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw createValidationError(`${fieldKey} must use http or https.`);
    }
    return parsed.toString().slice(0, 2048);
  } catch {
    throw createValidationError(`${fieldKey} is not a valid URL.`);
  }
}

export function sanitizeIncomingPayload(value: unknown, keyHint = '', depth = 0): any {
  if (depth > 8) {
    throw createValidationError('Request payload nesting depth exceeded.');
  }
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 0;
    return value;
  }
  if (typeof value === 'string') {
    if (URL_FIELD_KEYS.has(keyHint)) {
      return sanitizeUrlForStorage(keyHint, value);
    }
    if (SKIP_DEEP_SANITIZE_KEYS.has(keyHint)) {
      return value;
    }
    if (containsDangerousMarkup(value)) {
      throw createValidationError(
        `Field "${keyHint || 'input'}" contains disallowed HTML, script tags, or event handlers.`
      );
    }
    return stripDangerousCharacters(value, keyHint === 'comment' ? 1000 : 4000);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => sanitizeIncomingPayload(item, keyHint, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      if (v === undefined) continue;
      out[k] = sanitizeIncomingPayload(v, k, depth + 1);
    }
    return out;
  }
  return value;
}

export function isPreviewIframeHost(req?: IncomingMessage): boolean {
  if (!req) return process.env.NODE_ENV !== 'production';
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : '';
  const host = (forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host : '')).toLowerCase();
  const referer = String(req.headers.referer || '').toLowerCase();
  if (
    process.env.NODE_ENV !== 'production' ||
    host.includes('run.app') ||
    host.includes('localhost') ||
    host.includes('127.0.0.1') ||
    referer.includes('aistudio.google.com')
  ) {
    return true;
  }
  return false;
}

export function buildSecurityHeaders(options: {
  isApi?: boolean;
  req?: IncomingMessage;
} = {}): Record<string, string> {
  const isApi = Boolean(options.isApi);
  const allowPreviewIframe = !isApi && isPreviewIframeHost(options.req);

  const frameAncestors = allowPreviewIframe
    ? "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com"
    : isApi
    ? "frame-ancestors 'none'"
    : "frame-ancestors 'self'";

  const isDevRuntime = process.env.NODE_ENV !== 'production';
  const scriptSrc = isDevRuntime
    ? "script-src 'self' 'unsafe-inline' https://apis.google.com https://www.gstatic.com https://accounts.google.com"
    : "script-src 'self' https://apis.google.com https://www.gstatic.com https://accounts.google.com";

  const csp = isApi
    ? `default-src 'none'; ${frameAncestors}; base-uri 'none'; form-action 'none'`
    : [
        "default-src 'self'",
        scriptSrc,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com https://www.googleapis.com https://firebase.googleapis.com https://firebaseinstallations.googleapis.com https://apis.google.com https://accounts.google.com https://oauth2.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com https://api.safaricom.co.ke https://sandbox.safaricom.co.ke https://api.instalipa.co.ke",
        "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://apis.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        frameAncestors,
      ].join('; ');

  const headers: Record<string, string> = {
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  };

  if (!allowPreviewIframe) {
    headers['X-Frame-Options'] = isApi ? 'DENY' : 'SAMEORIGIN';
  }

  return headers;
}
