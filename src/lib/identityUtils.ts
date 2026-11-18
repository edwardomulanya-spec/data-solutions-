import { cleanFirestoreData } from './firebase';
import {
  apiDeleteDoc,
  apiGetDoc,
  apiSetDoc,
  SERVER_TIMESTAMP_SENTINEL,
} from './backendApi';

export const normalizeEmail = (email?: string | null): string => {
  return (email || '').trim().toLowerCase();
};

export const isValidEmailFormat = (email: string): boolean => {
  const clean = normalizeEmail(email);
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean) && clean.length <= 128;
};

/**
 * Normalizes phone numbers into a canonical digit representation so
 * 0712345678, +254712345678, 254712345678, and 712345678 all match consistently.
 */
export const normalizePhone = (phone?: string | null): string => {
  const raw = (phone || '').trim();
  if (!raw) return '';
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';

  // Kenyan mobile number canonicalization -> 2547xxxxxxxx / 2541xxxxxxxx
  if (digits.startsWith('0') && (digits.length === 10 || digits.length === 9)) {
    digits = '254' + digits.slice(1);
  } else if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length === 9) {
    digits = '254' + digits;
  } else if (digits.startsWith('2540') && digits.length === 13) {
    digits = '254' + digits.slice(4);
  }
  return digits;
};

export const isValidPhoneFormat = (phone: string): boolean => {
  const digits = (phone || '').replace(/\D/g, '');
  return digits.length >= 9 && digits.length <= 15;
};

const sha256Hex = async (input: string): Promise<string> => {
  if (typeof window !== 'undefined' && window.crypto?.subtle) {
    const encoded = new TextEncoder().encode(input);
    const digest = await window.crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Fallback deterministic hex hash if WebCrypto is unavailable
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
};

export const getLookupDocId = async (
  type: 'email' | 'phone',
  value: string
): Promise<string> => {
  const normalized = type === 'email' ? normalizeEmail(value) : normalizePhone(value);
  const hash = await sha256Hex(`${type}:${normalized}`);
  return `${type}_${hash}`;
};

export interface AccountLookupRecord {
  type: 'email' | 'phone';
  uid: string;
  authEmail?: string | null;
  active: boolean;
  updatedAt?: any;
}

export const getAccountLookup = async (
  type: 'email' | 'phone',
  value: string
): Promise<AccountLookupRecord | null> => {
  const normalized = type === 'email' ? normalizeEmail(value) : normalizePhone(value);
  if (!normalized) return null;
  try {
    const docId = await getLookupDocId(type, normalized);
    const snap = await apiGetDoc<AccountLookupRecord>('account_lookups', docId);
    if (snap.exists && snap.data) {
      return snap.data;
    }
  } catch (err) {
    console.warn('Account lookup read notice:', err);
  }
  return null;
};

export const upsertAccountLookup = async (params: {
  uid: string;
  email?: string | null;
  authEmail?: string | null;
  phone?: string | null;
}): Promise<void> => {
  const { uid, email, authEmail, phone } = params;
  if (!uid) return;

  const cleanEmail = normalizeEmail(email);
  const cleanAuthEmail = normalizeEmail(authEmail || email);
  const cleanPhone = normalizePhone(phone);

  if (cleanEmail) {
    try {
      const emailDocId = await getLookupDocId('email', cleanEmail);
      await apiSetDoc(
        'account_lookups',
        emailDocId,
        cleanFirestoreData({
          type: 'email',
          uid,
          authEmail: cleanAuthEmail || cleanEmail,
          active: true,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        }),
        true
      );
    } catch (err) {
      console.warn('Email lookup sync notice:', err);
    }
  }

  if (cleanPhone) {
    try {
      const phoneDocId = await getLookupDocId('phone', cleanPhone);
      await apiSetDoc(
        'account_lookups',
        phoneDocId,
        cleanFirestoreData({
          type: 'phone',
          uid,
          active: true,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        }),
        true
      );
    } catch (err) {
      console.warn('Phone lookup sync notice:', err);
    }
  }
};

export const removeAccountLookup = async (
  type: 'email' | 'phone',
  value?: string | null
): Promise<void> => {
  const normalized = type === 'email' ? normalizeEmail(value) : normalizePhone(value);
  if (!normalized) return;
  try {
    const docId = await getLookupDocId(type, normalized);
    await apiDeleteDoc('account_lookups', docId);
  } catch (err) {
    console.warn('Lookup delete notice:', err);
  }
};

/**
 * Marks a previously active email or phone lookup as inactive/replaced so the old credential
 * is explicitly rejected on future sign-in, Google sign-in, sign-up, or password reset attempts.
 */
export const revokeAccountLookup = async (
  type: 'email' | 'phone',
  value?: string | null,
  uid?: string | null
): Promise<void> => {
  const normalized = type === 'email' ? normalizeEmail(value) : normalizePhone(value);
  if (!normalized) return;
  try {
    const docId = await getLookupDocId(type, normalized);
    await apiSetDoc(
      'account_lookups',
      docId,
      cleanFirestoreData({
        type,
        uid: uid || 'revoked',
        authEmail: null,
        active: false,
        updatedAt: SERVER_TIMESTAMP_SENTINEL,
      }),
      false
    );
  } catch (err) {
    console.warn('Lookup revoke notice:', err);
  }
};

export const resolveLoginEmailLookup = async (
  enteredEmail: string
): Promise<{ authEmail: string; uid?: string; active?: boolean; replaced?: boolean }> => {
  const clean = normalizeEmail(enteredEmail);
  if (!clean) return { authEmail: enteredEmail.trim(), replaced: false };
  const record = await getAccountLookup('email', clean);
  if (record) {
    if (record.active === false) {
      return {
        authEmail: clean,
        uid: record.uid,
        active: false,
        replaced: true,
      };
    }
    if (record.authEmail) {
      return {
        authEmail: record.authEmail,
        uid: record.uid,
        active: true,
        replaced: false,
      };
    }
  }
  return { authEmail: clean, replaced: false };
};
