const DANGEROUS_HTML_OR_SCRIPT_RE =
  /<\s*\/?\s*(?:script|iframe|object|embed|svg|style|link|meta|base|form)\b|\bon[a-z]{2,20}\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html|<\s*[a-z!/]/i;

const SAFE_DATA_IMAGE_OR_PDF_RE =
  /^data:(?:application\/pdf|image\/(?:png|jpeg|jpg|webp|gif));base64,[a-zA-Z0-9+/=]+$/i;

/**
 * Escapes HTML special characters so untrusted strings render strictly as plain text
 * if ever placed inside an HTML string context.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Checks whether a plain-text user input contains HTML tags, script payloads,
 * inline event handlers, or dangerous URI schemes.
 */
export function hasDangerousHtmlOrScript(value: unknown): boolean {
  const str = String(value ?? '');
  if (!str) return false;
  return DANGEROUS_HTML_OR_SCRIPT_RE.test(str);
}

/**
 * Strips angle brackets, null bytes, and control characters from plain text inputs
 * while preserving ordinary punctuation and whitespace.
 */
export function sanitizePlainText(value: unknown, maxLength = 1000): string {
  return String(value ?? '')
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Validates external http/https links (such as WhatsApp channel/group URLs)
 * and blocks javascript:, data:, vbscript:, or other unsafe schemes.
 */
export function sanitizeSafeExternalUrl(rawUrl?: string | null): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '';
  if (/^(?:javascript|vbscript|data|file):/i.test(raw)) {
    return '';
  }
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, '')}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * Validates catalog or logo URLs: allows http/https URLs or strictly allowlisted
 * raster-image / PDF base64 data URLs (blocks SVG/HTML/script data URLs and javascript:).
 */
export function sanitizeSafeCatalogOrImageUrl(rawUrl?: string | null): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '';
  if (SAFE_DATA_IMAGE_OR_PDF_RE.test(raw)) {
    return raw;
  }
  if (/^data:/i.test(raw) || /^(?:javascript|vbscript|file):/i.test(raw)) {
    return '';
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}
