export type BundleCategory = 'data' | 'sms' | 'minutes' | 'airtime';
export type NetworkKey = 'saf' | 'air' | 'tel';

export type OfferCategory =
  | 'bingwa'
  | 'tunukiwa'
  | 'sms'
  | 'minutes'
  | 'monthly'
  | 'weekly'
  | 'special';

export const OFFER_CATEGORIES: {
  id: OfferCategory;
  label: string;
  tag: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
  colorGrad: string;
}[] = [
  {
    id: 'bingwa',
    label: 'Bingwa offers',
    tag: 'Bingwa offers',
    badgeBg: 'bg-amber-100',
    badgeText: 'text-amber-900',
    badgeBorder: 'border-amber-300',
    colorGrad: 'from-amber-500 to-orange-500',
  },
  {
    id: 'tunukiwa',
    label: 'Tunukiwa offers',
    tag: 'Tunukiwa offers',
    badgeBg: 'bg-yellow-100',
    badgeText: 'text-yellow-900',
    badgeBorder: 'border-yellow-300',
    colorGrad: 'from-yellow-400 to-amber-500',
  },
  {
    id: 'sms',
    label: 'SMS offers',
    tag: 'SMS offers',
    badgeBg: 'bg-sky-100',
    badgeText: 'text-sky-900',
    badgeBorder: 'border-sky-300',
    colorGrad: 'from-sky-500 to-blue-600',
  },
  {
    id: 'minutes',
    label: 'Minutes offers',
    tag: 'Minutes offers',
    badgeBg: 'bg-emerald-100',
    badgeText: 'text-emerald-900',
    badgeBorder: 'border-emerald-300',
    colorGrad: 'from-emerald-500 to-teal-600',
  },
  {
    id: 'monthly',
    label: 'Monthly offers',
    tag: 'Monthly offers',
    badgeBg: 'bg-purple-100',
    badgeText: 'text-purple-900',
    badgeBorder: 'border-purple-300',
    colorGrad: 'from-purple-500 to-indigo-600',
  },
  {
    id: 'weekly',
    label: 'Weekly offers',
    tag: 'Weekly offers',
    badgeBg: 'bg-blue-100',
    badgeText: 'text-blue-900',
    badgeBorder: 'border-blue-300',
    colorGrad: 'from-blue-500 to-cyan-600',
  },
  {
    id: 'special',
    label: 'Special offers',
    tag: 'Special offers',
    badgeBg: 'bg-rose-100',
    badgeText: 'text-rose-900',
    badgeBorder: 'border-rose-300',
    colorGrad: 'from-rose-500 to-red-600',
  },
];

export type AvailabilityType = 'always' | 'daily_window' | 'custom';

export interface Bundle {
  id: string;
  name: string;
  category: BundleCategory;
  network?: NetworkKey | string;
  networkName?: string;
  offerCategory?: OfferCategory | string;
  validity: string;
  price: number;
  commission?: number; // Product commission (KSh) configured by Super Admin per product per store
  tag: string;
  active: boolean;
  order?: number;
  storeId?: string | null;
  storeSlug?: string | null;
  storeOwnerUid?: string | null;
  // Availability Time Feature
  availabilityType?: AvailabilityType; // 'always' | 'daily_window' | 'custom'
  availableFrom?: string | null; // e.g. "2026-11-03T08:00"
  availableUntil?: string | null; // e.g. "2026-11-03T22:00"
  // Daily Recurring Schedule Feature
  dailySchedule?: boolean;
  dailyUnavailableStart?: string | null; // e.g. "11:00" (unavailable from 11.00am)
  dailyUnavailableEnd?: string | null; // e.g. "15:00" (unavailable to 3.00pm)
  dailyStartTime?: string | null; // legacy
  dailyEndTime?: string | null; // legacy
}

export type OrderStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'insufficient_funds' | 'cancelled';

export interface Order {
  id: string;
  customerType: 'guest' | 'registered';
  userId?: string | null;
  userEmail?: string | null;
  purchaseType: 'self' | 'other';
  recipientPhone: string;
  payerPhone: string;
  bundleId?: string;
  bundleName: string;
  network: string;
  category: string;
  amount: number;
  discountAmount?: number;
  status: OrderStatus;
  failureMessage?: string | null;
  mpesaRef?: string | null;
  paymentMethodType?: 'till' | 'paybill';
  shortcodeUsed?: string | null;
  accountReference?: string | null;
  checkoutRequestId?: string | null;
  callbackConfirmed?: boolean;
  resultCode?: number | null;
  resultDesc?: string | null;
  airtimeStatus?: 'pending' | 'dispatched' | 'failed' | 'awaiting_credentials' | null;
  airtimeProvider?: string | null;
  airtimeDispatchRef?: string | null;
  airtimeDispatchMessage?: string | null;
  airtimeDispatchedAmount?: number | null;
  storeId?: string | null;
  storeName?: string | null;
  commissionBaseAmount?: number;
  commissionSharePercent?: number;
  commissionAmount?: number;
  commissionTier?: 'free' | 'paid';
  commissionCredited?: boolean;
  commissionCreditedAt?: string | null;
  createdAt: any;
  updatedAt?: any;
}

export interface InstalipaDefaults {
  provider: 'instalipa';
  displayName: string;
  environment: 'sandbox' | 'production';
  apiUrl: string;
  httpMethod: 'POST';
  timeoutMs: number;
  currency: 'KES';
  minAmountKes: number;
  maxAmountKes: number;
  paybillAccountReference: string;
  supportedNetworks: string[];
  requiredHeaders: string[];
  requiredSecretFields: Array<{
    key: 'apiKey' | 'secretKey' | 'accountId';
    label: string;
    required: boolean;
  }>;
}

export interface InstalipaConfigSummary {
  configured?: boolean;
  enabled: boolean;
  environment: 'sandbox' | 'production';
  apiUrl: string;
  apiKey?: string;
  secretKey?: string;
  accountId?: string;
  hasApiKey: boolean;
  hasSecretKey: boolean;
  apiKeyPreview?: string;
  secretKeyPreview?: string;
  source?: 'database' | 'env' | 'none';
  updatedBy?: string | null;
  updatedAt?: any;
  defaults?: InstalipaDefaults;
}

export type ManualPaymentType = 'paybill' | 'till' | 'both';

export interface StorePaymentConfig {
  type: ManualPaymentType;
  paybillNumber?: string;
  accountNumber?: string; // Text or number
  tillNumber?: string;
}

export type StoreCredentialMode = 'paybill' | 'till' | 'both';

export interface StorePaybillCredentialFields {
  shortCode: string;
  hasConsumerKey?: boolean;
  hasConsumerSecret?: boolean;
  hasPasskey?: boolean;
  consumerKeyPreview?: string;
  consumerSecretPreview?: string;
  passkeyPreview?: string;
}

export interface StoreTillCredentialFields {
  storeNumber: string;
  tillNumber?: string;
  hasConsumerKey?: boolean;
  hasConsumerSecret?: boolean;
  hasPasskey?: boolean;
  consumerKeyPreview?: string;
  consumerSecretPreview?: string;
  passkeyPreview?: string;
}

export interface StoreMpesaCredentialsSummary {
  storeId: string;
  storeName?: string;
  enabled: boolean;
  credentialMode: StoreCredentialMode;
  environment: 'production' | 'sandbox';
  paybill: StorePaybillCredentialFields;
  till: StoreTillCredentialFields;
  paybillConfigured: boolean;
  tillConfigured: boolean;
  usingSystemKeys: boolean;
  allowsSelfPurchase: boolean;
  allowsOtherPurchase: boolean;
  selfMethod: 'till' | 'paybill';
  otherMethod: 'till' | 'paybill' | null;
  updatedAt?: string | null;
  updatedBy?: string | null;
}

export interface StoreMpesaCapabilities {
  storeId: string | null;
  customCredentialsEnabled: boolean;
  credentialMode: StoreCredentialMode | null;
  usingSystemKeys: boolean;
  allowsSelfPurchase: boolean;
  allowsOtherPurchase: boolean;
  selfMethod: 'till' | 'paybill';
  otherMethod: 'till' | 'paybill' | null;
  tillNumber: string;
  tillStoreNumber: string;
  paybillNumber: string;
}

export type StoreSubscriptionPlan = 'starter' | 'pro' | 'enterprise' | string;

export interface SubscriptionPlanItem {
  id: string;
  name: string;
  price: number;
  period: string;
  durationDays: number;
  features: string[];
  active: boolean;
  order?: number;
  popular?: boolean;
  createdAt?: any;
  updatedAt?: any;
}

export const DEFAULT_SUBSCRIPTION_PLANS: SubscriptionPlanItem[] = [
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
  },
];

export interface StoreSubscription {
  planId?: StoreSubscriptionPlan;
  plan?: StoreSubscriptionPlan;
  planName?: string;
  amount?: number;
  monthlyFee?: number;
  price?: number;
  billingCycle?: 'monthly' | 'yearly';
  durationDays?: number;
  status: 'active' | 'pending' | 'expired' | 'suspended';
  paidAt?: any;
  activatedAt?: any;
  expiresAt?: any;
  mpesaRef?: string;
  mpesaReceipt?: string;
}

export type StoreThemeId =
  | 'white'        // Clean White (Default)
  | 'emerald'      // Safaricom Green
  | 'sapphire'     // Ocean / Royal Sapphire Blue
  | 'crimson'      // Airtel Red / Sunset Crimson
  | 'obsidian'     // Cyber Dark / Midnight Obsidian
  | 'amber'        // Sunset Gold / Warm Amber
  | 'amethyst'     // Modern Purple / Royal Amethyst
  | 'slate';       // Titanium Slate Minimal

export interface StoreStaffPermissions {
  manage_bundles: boolean;
  manage_orders: boolean;
  view_transactions: boolean;
  manage_catalog: boolean;
  edit_store_settings: boolean;
  manage_roles_permissions: boolean;
}

export type StoreStaffRole = 'store_admin' | 'operation_manager' | 'agent' | 'support';

export interface StoreStaffMember {
  id: string;
  name: string;
  email: string;
  phone?: string;
  role: StoreStaffRole;
  roleTitle?: string;
  permissions: StoreStaffPermissions;
  addedAt: any;
}

export interface Store {
  id: string; // unique slug e.g. 'nairobi-bundles'
  name: string;
  slug: string;
  storeNumber?: string;
  contactEmail: string;
  contactPhone: string;
  ownerUid: string;
  ownerEmail: string;
  storeLogoUrl?: string | null;
  theme?: StoreThemeId;
  paymentConfig: StorePaymentConfig;
  subscription: StoreSubscription;
  active?: boolean;
  verified?: boolean;
  verifiedAt?: any;
  verificationToken?: string;
  // Store Staff & Delegated Permissions (Scoped strictly to this store)
  staff?: StoreStaffMember[];
  // Catalog & Social Support extensions
  catalogUrl?: string | null;
  catalogFileName?: string | null;
  catalogFileType?: 'pdf' | 'jpeg' | 'jpg' | 'png' | string | null;
  whatsappNumber?: string | null;
  whatsappGroupLink?: string | null;
  lastNotificationEmailResentAt?: any;
  totalSales?: number;
  todaySales?: number;
  ordersCount?: number;
  createdAt: any;
  updatedAt?: any;
}

export type UserApprovalStatus = 'pending' | 'approved' | 'rejected' | 'suspended' | 'pending_activation';

export interface PermissionMap {
  manage_bundles: boolean;
  manage_orders: boolean;
  approve_users: boolean;
  manage_site_content: boolean;
  manage_roles_permissions: boolean;
  view_analytics: boolean;
}

export interface UserProfile {
  uid: string;
  internalId?: string;
  email: string;
  authEmail?: string | null;
  authProvider?: string | null;
  displayName: string;
  photoURL?: string | null;
  status: UserApprovalStatus;
  role: string;
  customPermissions?: Partial<PermissionMap>;
  accountIntent?: 'store_owner' | 'agent' | 'customer';
  storeId?: string | null;
  storeSlug?: string | null;
  storeNumber?: string | null;
  lastLoginAt?: any;
  approvedAt?: any;
  approvedBy?: string | null;
  rejectedAt?: any;
  rejectionReason?: string | null;
  suspendedAt?: any;
  suspensionReason?: string | null;
  createdAt?: any;
  updatedAt?: any;
  phone?: string | null;
  emailVerified?: boolean;
}


export interface ExternalSyncConfig {
  enabled: boolean;
  providerName: string;
  endpointUrl: string;
  authType: 'bearer' | 'api_key' | 'none';
  apiKeyOrToken: string;
  syncInterval: string;
  lastSyncTime?: any;
  lastSyncStatus?: 'success' | 'failed' | 'idle';
  lastSyncMessage?: string;
  mappedBundlesCount?: number;
}

export interface CheckoutStep {
  num: string;
  title: string;
  desc: string;
}

export interface CheckoutBenefit {
  title: string;
  desc: string;
}

export interface CheckoutGuideConfig {
  headline: string;
  badge: string;
  steps: CheckoutStep[];
  benefits: CheckoutBenefit[];
}

export interface TermsSection {
  title: string;
  content: string;
}

export interface SiteSettings {
  id?: string;
  title: string;
  subtitle: string;
  badge: string;
  storeLogoUrl?: string | null;
  whatsappChannelLink?: string | null;
  supportPhone: string;
  supportWhatsApp: string;
  supportEmail: string;
  paybillNumber: string;
  accountName: string;
  announcement: string;
  showAnnouncement: boolean;
  allowGuestPurchases: boolean;
  externalSync?: ExternalSyncConfig;
  checkoutGuide?: CheckoutGuideConfig;
  termsAndConditions?: string;
}

export interface StoreWallet {
  uid: string;
  storeId?: string | null;
  storeName?: string | null;
  storeSlug?: string | null;
  ownerEmail?: string | null;
  ownerName?: string | null;
  phone?: string | null;
  balance: number;
  totalCredited: number;
  totalWithdrawn: number;
  pendingWithdrawal?: number;
  availableBalance?: number;
  subscriptionPlan?: string | null;
  subscriptionPlanName?: string | null;
  subscriptionFee?: number;
  subscriptionTier?: 'free' | 'paid';
  commissionSharePercent?: 50 | 100;
  lastWeekLabel?: string | null;
  lastCreditedAt?: any;
  createdAt?: any;
  updatedAt?: any;
}

export type WalletTransactionType = 'commission_credit' | 'withdrawal_request';
export type WalletTransactionStatus = 'completed' | 'pending' | 'paid' | 'rejected';

export interface WalletTransaction {
  id: string;
  uid: string;
  storeId?: string | null;
  storeName?: string | null;
  ownerEmail?: string | null;
  type: WalletTransactionType;
  amount: number;
  status: WalletTransactionStatus;
  orderId?: string | null;
  offerId?: string | null;
  offerName?: string | null;
  baseCommission?: number | null;
  commissionSharePercent?: number | null;
  subscriptionTier?: 'free' | 'paid' | null;
  weekLabel?: string | null;
  phone?: string | null;
  mpesaReceipt?: string | null;
  note?: string | null;
  createdBy?: string | null;
  processedBy?: string | null;
  processedAt?: any;
  createdAt?: any;
  updatedAt?: any;
}

export interface RoleDefinition {
  id: string;
  roleId: string;
  name: string;
  description: string;
  permissions: PermissionMap;
  isSystem?: boolean;
}

export interface Review {
  id: string;
  bundleId: string;
  bundleName?: string;
  network?: string;
  userId?: string | null;
  userName: string;
  userEmail?: string | null;
  rating: number; // 1 to 5
  comment: string;
  hidden: boolean;
  createdAt?: any;
  updatedAt?: any;
}

export interface BundleRatingSummary {
  bundleId: string;
  averageRating: number;
  totalReviews: number;
  ratingCounts: { [star: number]: number };
}

export interface MpesaConfig {
  environment: 'sandbox' | 'production';
  consumerKey: string;
  consumerSecret: string;
  passkey: string;
  shortcode: string;
  shortcodeType: 'paybill' | 'till';
  tillNumber?: string;
  tillStoreNumber?: string;
  tillPasskey?: string;
  paybillNumber?: string;
  paybillPasskey?: string;
  accountReference: string;
  transactionDesc: string;
  callbackUrl?: string;
  enabled: boolean;
  lastTestedAt?: any;
  lastTestStatus?: 'success' | 'failed' | 'idle';
  lastTestMessage?: string;
  updatedAt?: any;
  updatedBy?: string;
}

export type NotificationCardTheme = 'emerald' | 'indigo' | 'amber' | 'crimson' | 'sky';

export interface SystemNotificationRecord {
  id: string;
  userId?: string | null;
  recipientEmail?: string | null;
  title: string;
  message: string;
  type: 'success' | 'info' | 'warning' | 'error';
  category: string;
  badge?: string;
  cardTheme?: NotificationCardTheme;
  details?: Array<{ label: string; value: string }>;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
  emailSent?: boolean;
  isRead: boolean;
  metadata?: Record<string, any> | null;
  createdAt: string;
}

export interface SmtpConfigSummary {
  configured: boolean;
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  fromEmail: string;
  fromName: string;
  hasPassword: boolean;
  passwordPreview: string;
  source: 'database' | 'env' | 'none';
  updatedBy?: string | null;
  updatedAt?: string | null;
}
