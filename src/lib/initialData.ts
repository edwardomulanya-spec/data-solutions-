import { Bundle, RoleDefinition, SiteSettings, Review, CheckoutGuideConfig, MpesaConfig } from '../types/index.js';

export const DEFAULT_CHECKOUT_GUIDE: CheckoutGuideConfig = {
  headline: 'Simple 4-Step Checkout',
  badge: 'No Account Required',
  steps: [
    {
      num: '01',
      title: 'Choose Offer',
      desc: 'Pick your preferred data, SMS or airtime package.',
    },
    {
      num: '02',
      title: 'Enter Phone',
      desc: 'Self or recipient number. No registration needed.',
    },
    {
      num: '03',
      title: 'M-Pesa PIN',
      desc: 'Instant STK prompt arrives on your phone.',
    },
    {
      num: '04',
      title: 'Instant Delivery',
      desc: 'Bundle activated in seconds via carrier APIs.',
    },
  ],
  benefits: [
    {
      title: 'Secure Payments',
      desc: 'Direct M-Pesa STK verification.',
    },
    {
      title: 'Auto Delivery',
      desc: 'Active 24/7 with zero waiting time.',
    },
    {
      title: 'Direct Support',
      desc: 'Phone: +25470****56.',
    },
    {
      title: 'Wholesale Rates',
      desc: 'Affordable store & bundle pricing every day.',
    },
  ],
};

export const DEFAULT_TERMS_AND_CONDITIONS: string = `
### 1. Acceptance of Terms & Service Scope
Welcome to Vidziko Bundles Solutions. By accessing our platform, selecting offers, or submitting payments for any Safaricom, Airtel, or Telkom packages, you acknowledge that you have read, understood, and agree to be bound by these Terms and Conditions.

### 2. Telecom Services & Automated Delivery
- All mobile data, SMS, talk time, and airtime offers listed on this website are distributed to valid Kenyan mobile subscriber numbers.
- Delivery is executed programmatically through direct telecom infrastructure upon real-time confirmation of the customer payment.
- Delivery typically takes 5 to 60 seconds. In rare cases of carrier network downtime or maintenance, dispatch will be completed immediately once carrier gateway connectivity is restored.

### 3. Payment Processing & M-Pesa STK Security
- Payments are processed through automated M-Pesa STK Push prompts.
- Customers must only input their private M-Pesa PIN into their phone's official SIM Toolkit prompt.
- Vidziko will NEVER ask for your M-Pesa PIN via phone call, SMS, or email.

### 4. Recipient Accuracy, Failed Transactions & Refunds
- Customers are responsible for verifying that the recipient mobile number entered is correct before confirming checkout.
- Once a bundle is successfully credited to a valid phone number by the network provider, the transaction is irreversible.
- If payment is deducted but bundle delivery fails due to technical gateway timeouts, our automated system re-attempts fulfillment or issues a prompt resolution.

### 5. Privacy & Data Protection
- We comply with the Kenya Data Protection Act. Phone numbers and order metadata are encrypted and utilized solely for order delivery, receipt issuance, and customer support.

### 6. Support & Inquiries
For questions, assistance, or transaction inquiries, contact our customer care team via Phone, WhatsApp, or Email through the verified contact channels displayed on this platform.
`;

export const DEFAULT_SITE_SETTINGS: SiteSettings = {
  title: "Bingwa Data Solutions",
  subtitle: "Safaricom, Airtel & Telkom data bundles with instant automated M-Pesa STK delivery.",
  badge: "BINGWA DATA SOLUTIONS",
  storeLogoUrl: null,
  whatsappChannelLink: "",
  supportPhone: "0114429864",
  supportWhatsApp: "0114429864",
  supportEmail: "bingwadatasolutions@gmail.com",
  paybillNumber: "1446558",
  accountName: "BINGWA DATA",
  announcement: "",
  showAnnouncement: false,
  allowGuestPurchases: true,
  checkoutGuide: DEFAULT_CHECKOUT_GUIDE,
  termsAndConditions: DEFAULT_TERMS_AND_CONDITIONS,
};

export const DEFAULT_ROLES: RoleDefinition[] = [
  {
    id: 'super_admin',
    roleId: 'super_admin',
    name: 'Super Administrator',
    description: 'Full uninhibited access across all modules, settings, RBAC, and financials.',
    permissions: {
      manage_bundles: true,
      manage_orders: true,
      approve_users: true,
      manage_site_content: true,
      manage_roles_permissions: true,
      view_analytics: true
    },
    isSystem: true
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
      manage_site_content: true,
      manage_roles_permissions: false,
      view_analytics: true
    },
    isSystem: true
  },
  {
    id: 'manager',
    roleId: 'manager',
    name: 'Operations Manager',
    description: 'Review orders, approve pending members, and manage store operations.',
    permissions: {
      manage_bundles: true,
      manage_orders: true,
      approve_users: true,
      manage_site_content: false,
      manage_roles_permissions: false,
      view_analytics: true
    }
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
      manage_site_content: false,
      manage_roles_permissions: false,
      view_analytics: false
    }
  },
  {
    id: 'store_owner',
    roleId: 'store_owner',
    name: 'Store Owner',
    description: 'Independent storefront owner managing store offers, orders, and commissions.',
    permissions: {
      manage_bundles: false,
      manage_orders: false,
      approve_users: false,
      manage_site_content: false,
      manage_roles_permissions: false,
      view_analytics: true
    }
  }
];

export const STATIC_MAIN_OFFERS: Bundle[] = [
  {
    id: 'main_offer_bingwa_250mb_24h',
    name: '250MB Bingwa Daily',
    category: 'data',
    offerCategory: 'bingwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '24 hours',
    price: 20,
    tag: 'Bingwa offers',
    active: true,
    order: 1,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_bingwa_1gb_1h',
    name: '1GB Express 1 Hour',
    category: 'data',
    offerCategory: 'bingwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '1 hour',
    price: 19,
    tag: 'Bingwa offers',
    active: true,
    order: 2,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_bingwa_1_25gb_till_midnight',
    name: '1.25GB Till Midnight',
    category: 'data',
    offerCategory: 'bingwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: 'Till midnight',
    price: 55,
    tag: 'Bingwa offers',
    active: true,
    order: 3,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_bingwa_1gb_24h',
    name: '1GB Bingwa 24 Hours',
    category: 'data',
    offerCategory: 'bingwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '24 hours',
    price: 99,
    tag: 'Popular',
    active: true,
    order: 4,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_bingwa_2gb_24h',
    name: '2GB Bingwa 24 Hours',
    category: 'data',
    offerCategory: 'bingwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '24 hours',
    price: 110,
    tag: 'Best Value',
    active: true,
    order: 5,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_tunukiwa_1_5gb_3h',
    name: '1.5GB Tunukiwa 3 Hours',
    category: 'data',
    offerCategory: 'tunukiwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '3 hours',
    price: 50,
    tag: 'Tunukiwa offers',
    active: true,
    order: 6,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_tunukiwa_3gb_24h',
    name: '3GB Tunukiwa Daily',
    category: 'data',
    offerCategory: 'tunukiwa',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '24 hours',
    price: 150,
    tag: 'Tunukiwa offers',
    active: true,
    order: 7,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_weekly_350mb_7d',
    name: '350MB Weekly Data',
    category: 'data',
    offerCategory: 'weekly',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '7 days',
    price: 47,
    tag: 'Weekly offers',
    active: true,
    order: 8,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_weekly_6gb_7d',
    name: '6GB Weekly Super',
    category: 'data',
    offerCategory: 'weekly',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '7 days',
    price: 300,
    tag: 'Weekly offers',
    active: true,
    order: 9,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_monthly_2_5gb_30d',
    name: '2.5GB Monthly Starter',
    category: 'data',
    offerCategory: 'monthly',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '30 days',
    price: 250,
    tag: 'Monthly offers',
    active: true,
    order: 10,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_monthly_10gb_30d',
    name: '10GB Monthly Value',
    category: 'data',
    offerCategory: 'monthly',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '30 days',
    price: 550,
    tag: 'Monthly offers',
    active: true,
    order: 11,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_sms_200_7d',
    name: '200 SMS Weekly Bundle',
    category: 'sms',
    offerCategory: 'sms',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '7 days',
    price: 18,
    tag: 'SMS offers',
    active: true,
    order: 12,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_sms_1000_30d',
    name: '1000 SMS Monthly Pack',
    category: 'sms',
    offerCategory: 'sms',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '30 days',
    price: 45,
    tag: 'SMS offers',
    active: true,
    order: 13,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_minutes_50_24h',
    name: '50 All-Net Minutes Daily',
    category: 'minutes',
    offerCategory: 'minutes',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '24 hours',
    price: 51,
    tag: 'Minutes offers',
    active: true,
    order: 14,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_minutes_300_30d',
    name: '300 All-Net Minutes Monthly',
    category: 'minutes',
    offerCategory: 'minutes',
    network: 'saf',
    networkName: 'Safaricom',
    validity: '30 days',
    price: 299,
    tag: 'Minutes offers',
    active: true,
    order: 15,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_special_airtel_2gb_7d',
    name: '2GB Airtel Weekly Gift',
    category: 'data',
    offerCategory: 'special',
    network: 'air',
    networkName: 'Airtel',
    validity: '7 days',
    price: 100,
    tag: 'Gift Friend Only',
    active: true,
    order: 16,
    storeId: null,
    availabilityType: 'always',
  },
  {
    id: 'main_offer_special_telkom_5gb_7d',
    name: '5GB Telkom Weekly Gift',
    category: 'data',
    offerCategory: 'special',
    network: 'tel',
    networkName: 'Telkom',
    validity: '7 days',
    price: 150,
    tag: 'Gift Friend Only',
    active: true,
    order: 17,
    storeId: null,
    availabilityType: 'always',
  },
];

export const DEFAULT_BUNDLES: Omit<Bundle, 'id'>[] = STATIC_MAIN_OFFERS.map(({ id: _id, ...rest }) => rest);

export function mergeStaticAndDynamicOffers(dynamicOffers: Bundle[]): Bundle[] {
  const byId = new Map<string, Bundle>();
  for (const staticItem of STATIC_MAIN_OFFERS) {
    byId.set(staticItem.id, staticItem);
  }
  for (const dyn of Array.isArray(dynamicOffers) ? dynamicOffers : []) {
    if (!dyn || !dyn.id) continue;
    byId.set(dyn.id, dyn);
  }
  return Array.from(byId.values()).sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
}

export const DEFAULT_REVIEWS: Omit<Review, 'id'>[] = [];

export const DEFAULT_MPESA_CONFIG: MpesaConfig = {
  environment: 'sandbox',
  consumerKey: '',
  consumerSecret: '',
  passkey: '',
  shortcode: '1446558',
  shortcodeType: 'paybill',
  tillNumber: '4979027',
  tillStoreNumber: '4979027',
  tillPasskey: '',
  paybillNumber: '1446558',
  paybillPasskey: '',
  accountReference: 'Vidziko Bundles',
  transactionDesc: 'Telecom Bundle Payment',
  callbackUrl: '',
  enabled: true,
  lastTestStatus: 'idle',
};

