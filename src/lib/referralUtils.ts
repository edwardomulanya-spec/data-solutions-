import { Bundle, ReferralCode } from '../types';

/**
 * Calculates the exact price discount in KSh for a bundle given an applied referral code.
 * Supports:
 * - Scope: 'all' (all products discounted) or 'selected' (only eligibleBundleIds discounted)
 * - Custom product price discount (referralCode.bundleDiscounts[bundleId]) or general discountAmount in KSh.
 */
export interface BundleDiscountResult {
  hasDiscount: boolean;
  discountAmount: number; // in KSh
  finalPrice: number; // in KSh
  isEligibleForCode: boolean;
}

export function calculateBundleDiscount(
  bundle: Bundle,
  referralCode: ReferralCode | null | undefined
): BundleDiscountResult {
  if (!referralCode || referralCode.active === false) {
    return {
      hasDiscount: false,
      discountAmount: 0,
      finalPrice: bundle.price,
      isEligibleForCode: false,
    };
  }

  // 1. Check applicable scope
  if (referralCode.applicableScope === 'selected') {
    const isEligible = Array.isArray(referralCode.eligibleBundleIds) &&
      referralCode.eligibleBundleIds.includes(bundle.id);
    
    if (!isEligible) {
      return {
        hasDiscount: false,
        discountAmount: 0,
        finalPrice: bundle.price,
        isEligibleForCode: false,
      };
    }
  }

  // 2. Determine price discount in KSh
  let discountInKsh = 0;

  // Check product-specific price discount set by admin
  if (
    referralCode.bundleDiscounts &&
    typeof referralCode.bundleDiscounts[bundle.id] === 'number' &&
    referralCode.bundleDiscounts[bundle.id] > 0
  ) {
    discountInKsh = Number(referralCode.bundleDiscounts[bundle.id]);
  } else if (typeof referralCode.discountAmount === 'number' && referralCode.discountAmount > 0) {
    discountInKsh = Number(referralCode.discountAmount);
  } else if (referralCode.discountPercent && referralCode.discountPercent > 0) {
    // Backwards compatibility for percentage
    discountInKsh = Math.round((bundle.price * referralCode.discountPercent) / 100);
  }

  // Ensure discount does not exceed bundle price
  const validDiscount = Math.max(0, Math.min(discountInKsh, bundle.price));
  const finalPrice = Math.max(0, bundle.price - validDiscount);

  return {
    hasDiscount: validDiscount > 0,
    discountAmount: validDiscount,
    finalPrice,
    isEligibleForCode: true,
  };
}
