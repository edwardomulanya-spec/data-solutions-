/**
 * Kenyan Telecom Phone Normalization & Carrier Detection Helpers
 */

export function cleanKenyanPhone(val: string): string {
  let p = String(val || '').replace(/\s+/g, '').replace(/-/g, '').replace(/\+/g, '');
  if (p.startsWith('254') && p.length >= 12) {
    p = '0' + p.slice(3);
  }
  return p;
}

export function isValidKenyanPhone(val: string): boolean {
  const p = cleanKenyanPhone(val);
  return /^(07|01)[0-9]{8}$/.test(p);
}

/**
 * Validates whether a Kenyan phone number belongs to Safaricom M-Pesa prefixes:
 * 070x, 071x, 072x, 0740-0743, 0745-0746, 0748, 0757-0759, 0768-0769, 079x, 011x.
 * Explicitly excludes Airtel (073x, 0750-0756, 078x, 010x), Telkom (077x),
 * Equitel (0763-0766), and JTL/Faiba (0747).
 */
export function isSafaricomPhone(val: string): boolean {
  const p = cleanKenyanPhone(val);
  return /^0(?:7(?:0\d|1\d|2\d|4[0-3568]|5[7-9]|6[89]|9\d)|11\d)\d{6}$/.test(p);
}

export function isSafaricomBundle(bundle?: { network?: string | null; networkName?: string | null } | null): boolean {
  if (!bundle) return true;
  const net = String(bundle.network || '').trim().toLowerCase();
  const netName = String(bundle.networkName || '').trim().toLowerCase();
  if (!net && !netName) return true;
  if (net === 'saf' || net === 'safaricom' || netName.includes('safaricom')) return true;
  if (net === 'air' || net === 'tel' || netName.includes('airtel') || netName.includes('telkom') || netName.includes('equitel') || netName.includes('jtl')) {
    return false;
  }
  return true;
}
