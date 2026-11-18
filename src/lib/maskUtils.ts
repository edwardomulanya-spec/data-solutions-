/**
 * Masks sensitive merchant/store details using the strict format:
 * First 3 characters + '********' (8 asterisks) + last 3 characters (or last 2 for 5-character inputs).
 */
export function maskSensitiveValue(raw?: string | number | null): string {
  if (raw === null || raw === undefined) return 'Not Set';
  const value = String(raw).trim();
  if (!value) return 'Not Set';

  const mask = '********';

  if (value.length >= 6) {
    return `${value.slice(0, 3)}${mask}${value.slice(-3)}`;
  }
  if (value.length === 5) {
    return `${value.slice(0, 3)}${mask}${value.slice(-2)}`;
  }
  if (value.length === 4) {
    return `${value.slice(0, 2)}${mask}${value.slice(-2)}`;
  }
  if (value.length >= 2) {
    return `${value.slice(0, 1)}${mask}${value.slice(-1)}`;
  }
  return `${value}${mask}`;
}

/**
 * Masks phone numbers for display and notifications while keeping prefix/suffix hints:
 * Examples:
 * - 011234578       -> 01*****78
 * - 0114429845      -> 01******45
 * - 25413000000055  -> 25413*******55
 * - +2547812365     -> +25478***65
 */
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
    prefixLen = 6; // '+254' + 2 digits
  } else if (cleaned.startsWith('254') && cleaned.length >= 8) {
    prefixLen = 5; // '254' + 2 digits
  } else if (cleaned.startsWith('+') && cleaned.length >= 7) {
    prefixLen = Math.min(4, cleaned.length - 3);
  } else {
    prefixLen = 2; // local formats like 01..., 07...
  }

  const suffixLen = 2;
  const starCount = Math.max(3, cleaned.length - prefixLen - suffixLen);
  return `${cleaned.slice(0, prefixLen)}${'*'.repeat(starCount)}${cleaned.slice(-suffixLen)}`;
}

/**
 * Scans free-form text (notifications, API responses, receipts) and masks any embedded phone numbers.
 */
export function maskPhoneNumbersInText(text: string): string {
  if (!text) return '';
  const phoneRegex =
    /(?<![A-Za-z0-9_.])(?:\+?254[\s-]?\d{2,3}[\s-]?\d{3}[\s-]?\d{3,4}|\+?254\d{6,11}|0[17]\d{7,9})(?![A-Za-z0-9_])/g;
  return text.replace(phoneRegex, (match) => maskPhoneNumber(match));
}

