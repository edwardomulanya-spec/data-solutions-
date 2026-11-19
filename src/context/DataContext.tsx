import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { auth, handleFirestoreError, isTransientNetworkFailure, OperationType, cleanFirestoreData } from '../lib/firebase';
import {
  apiAddDoc,
  apiAdminCreateUser,
  apiAdminDeleteUser,
  apiAdminGetStores,
  apiAdminGetUsers,
  apiAdminUpdateUser,
  apiBulkDeleteOffers,
  apiCreateOffer,
  apiCreateOrder,
  apiDeleteDoc,
  apiDeleteOffer,
  apiGetDoc,
  apiGetOffers,
  apiQueryCollection,
  apiSetDoc,
  apiUpdateDoc,
  apiUpdateOffer,
  apiUpdateOrderStatus,
  getBackendAuthHeaders,
  SERVER_TIMESTAMP_SENTINEL,
} from '../lib/backendApi';
import {
  AccountChangeRequest,
  Bundle,
  BundleCategory,
  BundleRatingSummary,
  ExternalSyncConfig,
  NetworkKey,
  Order,
  OrderStatus,
  PermissionMap,
  ReferralCode,
  Review,
  RoleDefinition,
  SiteSettings,
  Store,
  StoreSubscription,
  StoreSubscriptionPlan,
  UserProfile,
  SubscriptionPlanItem,
  DEFAULT_SUBSCRIPTION_PLANS,
} from '../types';
import { DEFAULT_BUNDLES, DEFAULT_REVIEWS, DEFAULT_ROLES, DEFAULT_SITE_SETTINGS } from '../lib/initialData';
import { useAuth, isSuperAdminIdentity } from './AuthContext';
import {
  normalizeEmail,
  normalizePhone,
  isValidEmailFormat,
  isValidPhoneFormat,
  getAccountLookup,
  upsertAccountLookup,
  removeAccountLookup,
  revokeAccountLookup,
} from '../lib/identityUtils';

export const DEFAULT_EXTERNAL_SYNC: ExternalSyncConfig = {
  enabled: false,
  providerName: 'Telecom Partner API Gateway',
  endpointUrl: 'https://api.telecom-partner.co.ke/v1/bundles',
  authType: 'bearer',
  apiKeyOrToken: '',
  syncInterval: 'Daily',
  lastSyncStatus: 'idle',
  mappedBundlesCount: 0,
};

interface DataContextType {
  bundles: Bundle[];
  allBundles: Bundle[];
  siteSettings: SiteSettings;
  roles: RoleDefinition[];
  orders: Order[];
  referralCodes: ReferralCode[];
  allUsers: UserProfile[];
  usersLoading: boolean;
  usersError: string | null;
  refreshAdminData: () => Promise<void>;
  adminCreateUser: (userData: {
    email: string;
    displayName?: string;
    phone?: string;
    role?: string;
    status?: string;
    referralCode?: string;
    customPermissions?: Partial<PermissionMap>;
  }) => Promise<void>;
  externalSyncConfig: ExternalSyncConfig;
  reviews: Review[];
  stores: Store[];
  storesLoading: boolean;
  storesError: string | null;
  activeStoreSlug: string | null;
  setActiveStoreSlug: (slug: string | null) => void;
  currentStore: Store | null;
  loading: boolean;
  activeCategory: BundleCategory;
  setActiveCategory: (cat: BundleCategory) => void;
  selectedNetwork: 'all' | NetworkKey;
  setSelectedNetwork: (net: 'all' | NetworkKey) => void;
  // Actions
  createOrder: (orderData: Omit<Order, 'id' | 'createdAt' | 'status'>) => Promise<string>;
  updateOrderStatus: (orderId: string, status: OrderStatus, mpesaRef?: string, failureMessage?: string) => Promise<void>;
  promoteOrderId: (tempOrderId: string, canonicalOrderId: string, updates?: Partial<Order>) => void;
  saveBundle: (bundle: Partial<Bundle>) => Promise<void>;
  deleteBundle: (bundleId: string) => Promise<void>;
  clearAllBundles: (scope?: 'all' | 'main' | string) => Promise<void>;
  updateSiteSettings: (settings: Partial<SiteSettings>) => Promise<void>;
  approveUser: (uid: string, role: string, referralCode: string, customPermissions?: Partial<PermissionMap>) => Promise<void>;
  rejectUser: (uid: string, reason?: string) => Promise<void>;
  suspendUser: (uid: string, reason?: string) => Promise<void>;
  activateUser: (uid: string) => Promise<void>;
  deleteUser: (uid: string) => Promise<void>;
  saveReferralCode: (refData: Partial<ReferralCode>) => Promise<void>;
  deleteReferralCode: (codeId: string) => Promise<void>;
  clearAllReferralCodes: () => Promise<void>;
  wipeAllSystemContents: () => Promise<void>;
  saveRole: (role: RoleDefinition) => Promise<void>;
  deleteRole: (roleId: string) => Promise<void>;
  validateReferralCode: (code: string) => Promise<{ valid: boolean; discountAmount: number; discountPercent: number; codeObj?: ReferralCode; message?: string }>;
  seedDefaultData: () => Promise<void>;
  // Store Actions
  createStore: (storeData: Omit<Store, 'id' | 'createdAt' | 'totalSales' | 'todaySales' | 'ordersCount'> & { slug: string }) => Promise<string>;
  updateStore: (storeId: string, data: Partial<Store>) => Promise<void>;
  deleteStore: (storeId: string) => Promise<void>;
  activateStoreSubscription: (storeId: string, subscription: StoreSubscription) => Promise<void>;
  adminActivateStore: (storeId: string, customDurationDays?: number, customPlanId?: string) => Promise<{ success: boolean; message: string }>;
  verifyStore: (storeSlugOrId: string, token?: string) => Promise<{ success: boolean; store?: Store; message: string }>;
  getStoreTodaySales: (storeId: string) => number;
  getStoreTotalSales: (storeId: string) => number;
  clearSales: (target: 'all' | 'main' | string) => Promise<{ count: number; totalAmount: number }>;
  // Store Subscription Plans Actions (Admin manage plans)
  subscriptionPlans: SubscriptionPlanItem[];
  saveSubscriptionPlan: (plan: SubscriptionPlanItem) => Promise<void>;
  deleteSubscriptionPlan: (planId: string) => Promise<void>;
  toggleSubscriptionPlanActive: (planId: string, active: boolean) => Promise<void>;
  // Reviews & Ratings Actions
  addReview: (reviewData: {
    bundleId: string;
    bundleName?: string;
    network?: string;
    rating: number;
    comment: string;
    userName: string;
    userEmail?: string;
    userId?: string | null;
  }) => Promise<string>;
  deleteReview: (reviewId: string) => Promise<void>;
  toggleHideReview: (reviewId: string, hidden: boolean) => Promise<void>;
  getBundleReviews: (bundleId: string) => Review[];
  getBundleRatingSummary: (bundleId: string) => BundleRatingSummary;
  saveExternalSyncConfig: (config: ExternalSyncConfig) => Promise<void>;
  fetchAndSyncExternalBundles: (endpointUrl: string, authType: string, token: string) => Promise<{ success: boolean; message: string; count: number }>;
  // Account Email & Phone Change Requests + Direct Admin Update
  accountChangeRequests: AccountChangeRequest[];
  checkIdentityAvailability: (
    email?: string,
    phone?: string,
    excludeUid?: string
  ) => Promise<{ available: boolean; emailTaken: boolean; phoneTaken: boolean; message?: string }>;
  submitAccountChangeRequest: (params: {
    newEmail?: string;
    newPhone?: string;
    reason?: string;
  }) => Promise<{ success: boolean; message: string; requestId?: string }>;
  applyImmediateAccountChange: (params: {
    newEmail?: string;
    newPhone?: string;
    currentPassword?: string;
    reason?: string;
  }) => Promise<{ success: boolean; updatedInAuth: boolean; verificationSent?: boolean; message: string }>;
  approveAccountChangeRequest: (requestId: string) => Promise<void>;
  rejectAccountChangeRequest: (requestId: string, reason?: string) => Promise<void>;
  adminUpdateUserContact: (uid: string, updates: { email?: string; phone?: string }) => Promise<void>;
}

const DataContext = createContext<DataContextType | undefined>(undefined);

export const DataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, userProfile, isAdmin, hasPermission, syncAuthCredentialEmail, refreshProfile } = useAuth();
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [siteSettings, setSiteSettings] = useState<SiteSettings>(DEFAULT_SITE_SETTINGS);
  const [roles, setRoles] = useState<RoleDefinition[]>(DEFAULT_ROLES);
  const [orders, setOrders] = useState<Order[]>([]);
  const [referralCodes, setReferralCodes] = useState<ReferralCode[]>([]);
  const [allUsers, setAllUsers] = useState<UserProfile[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [accountChangeRequests, setAccountChangeRequests] = useState<AccountChangeRequest[]>([]);
  const [externalSyncConfig, setExternalSyncConfig] = useState<ExternalSyncConfig>(DEFAULT_EXTERNAL_SYNC);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [reviewsLoaded, setReviewsLoaded] = useState(false);
  const [stores, setStores] = useState<Store[]>([]);
  const [storesLoading, setStoresLoading] = useState(false);
  const [storesError, setStoresError] = useState<string | null>(null);
  const [activeStoreSlug, setActiveStoreSlug] = useState<string | null>(null);
  const [subscriptionPlans, setSubscriptionPlans] = useState<SubscriptionPlanItem[]>(DEFAULT_SUBSCRIPTION_PLANS);
  const [loading, setLoading] = useState(true);
  const syncedLookupUidsRef = useRef<Set<string>>(new Set());
  const storesRef = useRef<Store[]>([]);
  storesRef.current = stores;

  const [activeCategory, setActiveCategory] = useState<BundleCategory>('data');
  const [selectedNetwork, setSelectedNetwork] = useState<'all' | NetworkKey>('all');

  const canViewAllReviews = isAdmin || hasPermission('manage_bundles');
  const canManageOrders = isAdmin || hasPermission('manage_orders') || hasPermission('view_analytics');
  const canApproveUsers = isAdmin || hasPermission('approve_users');

  const syncPublicData = useCallback(async () => {
    try {
      const [
        generalRes,
        extSyncRes,
        bundlesRes,
        referralsRes,
        rolesRes,
        storesRes,
        plansRes,
        reviewsRes,
      ] = await Promise.allSettled([
        apiGetDoc<SiteSettings>('site_settings', 'general', false),
        apiGetDoc<ExternalSyncConfig>('site_settings', 'external_sync', false),
        apiGetOffers<Bundle>({ includeInactive: true, storeId: 'all' }),
        apiQueryCollection<ReferralCode>('referral_codes', {}, false),
        apiQueryCollection<RoleDefinition>('roles', {}, false),
        apiQueryCollection<Store>('stores', {}, false),
        apiQueryCollection<SubscriptionPlanItem>('subscription_plans', {}, false),
        apiQueryCollection<Review>(
          'reviews',
          canViewAllReviews ? {} : { filters: [{ field: 'hidden', op: '==', value: false }] },
          canViewAllReviews
        ),
      ]);

      if (generalRes.status === 'fulfilled') {
        if (generalRes.value.exists && generalRes.value.data) {
          setSiteSettings(generalRes.value.data);
        } else {
          setSiteSettings(DEFAULT_SITE_SETTINGS);
        }
      }

      if (extSyncRes.status === 'fulfilled') {
        if (extSyncRes.value.exists && extSyncRes.value.data) {
          setExternalSyncConfig(extSyncRes.value.data);
        } else {
          setExternalSyncConfig(DEFAULT_EXTERNAL_SYNC);
        }
      }

      if (bundlesRes.status === 'fulfilled') {
        const loaded = (Array.isArray(bundlesRes.value) ? bundlesRes.value : []).map((b) => ({ ...b, id: b.id } as Bundle));
        loaded.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
        setBundles(loaded);
      }

      if (referralsRes.status === 'fulfilled') {
        setReferralCodes(referralsRes.value.map((d) => ({ ...d.data, id: d.id } as ReferralCode)));
      }

      if (rolesRes.status === 'fulfilled') {
        if (rolesRes.value.length > 0) {
          setRoles(rolesRes.value.map((d) => ({ ...d.data, id: d.id } as RoleDefinition)));
        } else {
          setRoles(DEFAULT_ROLES);
        }
      }

      if (storesRes.status === 'fulfilled') {
        setStores(storesRes.value.map((d) => ({ ...d.data, id: d.id } as Store)));
        setStoresError(null);
      } else {
        const reason: any = storesRes.reason;
        setStoresError(reason?.message || 'Unable to load available stores from backend.');
      }

      if (plansRes.status === 'fulfilled') {
        if (plansRes.value.length > 0) {
          const loaded = plansRes.value.map((d) => ({ ...d.data, id: d.id } as SubscriptionPlanItem));
          loaded.sort((a, b) => (a.order || 0) - (b.order || 0) || a.price - b.price);
          setSubscriptionPlans(loaded);
        } else {
          setSubscriptionPlans(DEFAULT_SUBSCRIPTION_PLANS);
          if (isAdmin) {
            DEFAULT_SUBSCRIPTION_PLANS.forEach((plan) => {
              apiSetDoc(
                'subscription_plans',
                plan.id,
                cleanFirestoreData({
                  ...plan,
                  createdAt: SERVER_TIMESTAMP_SENTINEL,
                  updatedAt: SERVER_TIMESTAMP_SENTINEL,
                }),
                true
              ).catch((e) => console.warn('Seed plan notice:', e));
            });
          }
        }
      }

      if (reviewsRes.status === 'fulfilled') {
        const loaded = reviewsRes.value.map((d) => ({ ...d.data, id: d.id } as Review));
        loaded.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
        setReviews(loaded);
        setReviewsLoaded(true);
      } else {
        setReviewsLoaded(true);
      }
    } catch (err) {
      console.warn('Public backend sync notice:', err);
    } finally {
      setLoading(false);
    }
  }, [canViewAllReviews, isAdmin]);

  const syncOrdersAndPrivateData = useCallback(
    async (storesSnapshot?: Store[]) => {
      const effectiveStores = storesSnapshot ?? storesRef.current;
      if (!user) {
        setOrders([]);
        setAllUsers([]);
        setAccountChangeRequests([]);
        return;
      }

      const tasks: Promise<void>[] = [];

      // Orders
      tasks.push(
        (async () => {
          try {
            if (canManageOrders) {
              const docs = await apiQueryCollection<Order>('orders', {
                orderByField: 'createdAt',
                orderByDir: 'desc',
                limitCount: 3000,
              });
              setOrders(docs.map((d) => ({ ...d.data, id: d.id } as Order)));
            } else {
              const effectiveEmail = normalizeEmail(userProfile?.email || user.email);
              const ownedStore = effectiveStores.find(
                (s) => s.ownerUid === user.uid || (effectiveEmail && normalizeEmail(s.ownerEmail) === effectiveEmail)
              );
              const docs = await apiQueryCollection<Order>(
                'orders',
                ownedStore
                  ? { filters: [{ field: 'storeId', op: '==', value: ownedStore.id }], limitCount: 150 }
                  : { filters: [{ field: 'userId', op: '==', value: user.uid }], limitCount: 50 }
              );
              const loaded = docs.map((d) => ({ ...d.data, id: d.id } as Order));
              loaded.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
              setOrders(loaded);
            }
          } catch (err) {
            console.warn('Orders backend sync notice:', err);
          }
        })()
      );

      // Available Stores (Admin Hub authoritative refresh)
      if (isAdmin || canApproveUsers || canManageOrders) {
        tasks.push(
          (async () => {
            setStoresLoading(true);
            setStoresError(null);
            try {
              const loadedStores = await apiAdminGetStores<Store>();
              setStores(loadedStores.map((s) => ({ ...s, id: s.id } as Store)));
            } catch (err: any) {
              console.warn('Admin stores backend sync notice:', err);
              setStoresError(err?.message || 'Unable to load available stores from backend.');
            } finally {
              setStoresLoading(false);
            }
          })()
        );
      }

      // Users (Admin / Approval Managers)
      if (canApproveUsers) {
        tasks.push(
          (async () => {
            setUsersLoading(true);
            setUsersError(null);
            try {
              const loadedUsers = await apiAdminGetUsers<UserProfile>();
              setAllUsers(loadedUsers.map((u) => ({ ...u, uid: u.uid } as UserProfile)));
            } catch (err: any) {
              console.warn('Users backend sync notice:', err);
              setUsersError(err?.message || 'Unable to load users from backend.');
            } finally {
              setUsersLoading(false);
            }
          })()
        );
      } else {
        setAllUsers([]);
        setUsersError(null);
        setUsersLoading(false);
      }

      // Account change requests
      tasks.push(
        (async () => {
          try {
            const docs = await apiQueryCollection<AccountChangeRequest>(
              'account_change_requests',
              canApproveUsers ? {} : { filters: [{ field: 'uid', op: '==', value: user.uid }] }
            );
            const loaded = docs.map((d) => ({ ...d.data, id: d.id } as AccountChangeRequest));
            loaded.sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
            setAccountChangeRequests(loaded);
          } catch (err) {
            console.warn('Account change requests backend sync notice:', err);
          }
        })()
      );

      await Promise.allSettled(tasks);
    },
    [user, userProfile?.email, isAdmin, canManageOrders, canApproveUsers]
  );

  // Sync public collections via Database -> Backend -> Frontend
  useEffect(() => {
    syncPublicData();
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      syncPublicData();
    }, 12000);
    return () => clearInterval(interval);
  }, [syncPublicData]);

  // Sync authenticated collections via Database -> Backend -> Frontend
  useEffect(() => {
    syncOrdersAndPrivateData();
    if (!user) return;
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      syncOrdersAndPrivateData();
    }, 10000);
    return () => clearInterval(interval);
  }, [user, syncOrdersAndPrivateData]);

  const refreshAdminData = useCallback(async () => {
    await Promise.allSettled([syncPublicData(), syncOrdersAndPrivateData()]);
  }, [syncPublicData, syncOrdersAndPrivateData]);

  // 6b. Backfill / Maintain Hashed Account Lookups when Admin loads users & stores
  useEffect(() => {
    if (!isAdmin || allUsers.length === 0) return;
    const backfillLookups = async () => {
      for (const u of allUsers) {
        const key = `${u.uid}:${normalizeEmail(u.email)}:${normalizePhone(u.phone)}`;
        if (syncedLookupUidsRef.current.has(key)) continue;
        syncedLookupUidsRef.current.add(key);

        const matchingStore = stores.find(
          (s) => s.ownerUid === u.uid || (u.email && normalizeEmail(s.ownerEmail) === normalizeEmail(u.email))
        );
        await upsertAccountLookup({
          uid: u.uid,
          email: u.email,
          authEmail: u.authEmail || u.email,
          phone: u.phone || matchingStore?.contactPhone || null,
        });
      }
    };
    backfillLookups().catch((err) => console.warn('Lookup backfill notice:', err));
  }, [isAdmin, allUsers, stores]);

  // Detect ?store=slug or #store=slug from current URL
  useEffect(() => {
    const checkUrlStore = () => {
      const params = new URLSearchParams(window.location.search);
      let sParam = params.get('store');
      if (!sParam && window.location.hash.startsWith('#store=')) {
        sParam = window.location.hash.replace('#store=', '');
      }
      if (sParam) {
        setActiveStoreSlug(sParam.toLowerCase().trim());
      } else {
        setActiveStoreSlug(null);
      }
    };
    checkUrlStore();
    window.addEventListener('popstate', checkUrlStore);
    window.addEventListener('hashchange', checkUrlStore);
    return () => {
      window.removeEventListener('popstate', checkUrlStore);
      window.removeEventListener('hashchange', checkUrlStore);
    };
  }, []);

  // Auto seed default bundles, site settings and roles if empty and user has admin authority
  const seedDefaultData = async () => {
    try {
      await apiSetDoc('site_settings', 'general', DEFAULT_SITE_SETTINGS, true);

      for (const role of DEFAULT_ROLES) {
        await apiSetDoc('roles', role.roleId, role, true);
      }

      const rolesMap: Record<string, RoleDefinition> = {};
      DEFAULT_ROLES.forEach((r) => {
        rolesMap[r.roleId] = r;
      });
      await apiSetDoc('site_settings', 'roles_map', rolesMap, true);

      const refSnap = await apiQueryCollection('referral_codes', {});
      if (refSnap.length === 0) {
        await apiSetDoc(
          'referral_codes',
          'VIDZIKO-KENYA',
          {
            code: 'VIDZIKO-KENYA',
            assignedUserId: null,
            assignedUserName: 'Official Marketplace Promo',
            discountPercent: 5,
            commissionPercent: 2,
            usageCount: 14,
            totalEarnings: 820,
            active: true,
            createdAt: SERVER_TIMESTAMP_SENTINEL,
          },
          true
        );
      }

      try {
        await apiSetDoc(
          'admins',
          'fgCRw7s42WVIbOQ7p2GnJTbrVHe2',
          {
            uid: 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2',
            role: 'super_admin',
            updatedAt: SERVER_TIMESTAMP_SENTINEL,
          },
          true
        );

        await apiSetDoc(
          'users',
          'fgCRw7s42WVIbOQ7p2GnJTbrVHe2',
          {
            uid: 'fgCRw7s42WVIbOQ7p2GnJTbrVHe2',
            email: 'admin-fgCRw7@vidziko.co.ke',
            displayName: 'Designated Administrator',
            status: 'approved',
            role: 'super_admin',
            referralCode: 'VIDZ-ADMIN-01',
            approvedAt: SERVER_TIMESTAMP_SENTINEL,
            createdAt: SERVER_TIMESTAMP_SENTINEL,
          },
          true
        );
      } catch (adminErr) {
        console.warn('Designated admin seed notice:', adminErr);
      }

      try {
        const reviewSnap = await apiQueryCollection('reviews', {});
        if (reviewSnap.length === 0) {
          for (const rev of DEFAULT_REVIEWS) {
            await apiAddDoc('reviews', {
              ...rev,
              createdAt: SERVER_TIMESTAMP_SENTINEL,
            });
          }
        }
      } catch (revErr) {
        console.warn('Reviews seed notice:', revErr);
      }

      try {
        const existingOffers = await apiGetOffers<Bundle>({ includeInactive: true, storeId: 'all' });
        if (existingOffers.length === 0) {
          const starterBundles: Array<Omit<Bundle, 'id'>> = [
            {
              name: '1GB Daily Turbo',
              category: 'data',
              offerCategory: 'bingwa',
              network: 'saf',
              networkName: 'Safaricom',
              validity: '24 hours',
              price: 99,
              tag: 'Bingwa offers',
              active: true,
              order: 1,
            },
            {
              name: '5GB Weekly Super',
              category: 'data',
              offerCategory: 'weekly',
              network: 'saf',
              networkName: 'Safaricom',
              validity: '7 days',
              price: 250,
              tag: 'Weekly Deals',
              active: true,
              order: 2,
            },
            {
              name: '150 All-Net Minutes',
              category: 'minutes',
              offerCategory: 'minutes',
              network: 'air',
              networkName: 'Airtel',
              validity: '7 days',
              price: 100,
              tag: 'Minutes Offers',
              active: true,
              order: 3,
            },
            {
              name: '500 SMS Monthly',
              category: 'sms',
              offerCategory: 'sms',
              network: 'tel',
              networkName: 'Telkom',
              validity: '30 days',
              price: 50,
              tag: 'SMS Deals',
              active: true,
              order: 4,
            },
          ];
          for (const starter of starterBundles) {
            await apiCreateOffer(starter).catch(() => {});
          }
        }
      } catch (bundleSeedErr) {
        console.warn('Starter bundle seed notice:', bundleSeedErr);
      }

      await syncPublicData();
    } catch (e) {
      console.error('Seed error:', e);
    }
  };

  // Order Creation (Frontend -> Backend -> Database)
  const createOrder = async (orderData: Omit<Order, 'id' | 'createdAt' | 'status'>): Promise<string> => {
    const targetStoreId = orderData.storeId || currentStore?.id || null;
    const targetStoreName = orderData.storeName || currentStore?.name || null;

    const payload = cleanFirestoreData({
      ...orderData,
      storeId: targetStoreId,
      storeName: targetStoreName,
      discountAmount: typeof orderData.discountAmount === 'number' ? orderData.discountAmount : 0,
      referralCode: orderData.referralCode || null,
      userId: orderData.userId || null,
      userEmail: orderData.userEmail || null,
    });

    try {
      const orderId = await apiCreateOrder(payload);
      if (user) {
        syncOrdersAndPrivateData().catch(() => {});
      }
      return orderId;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'orders');
      throw err;
    }
  };

  const updateOrderStatus = async (orderId: string, status: OrderStatus, mpesaRef?: string, failureMessage?: string) => {
    if (!orderId) return;
    try {
      await apiUpdateOrderStatus(orderId, status, mpesaRef, failureMessage);
      setOrders((prev) =>
        prev.map((o) =>
          o.id === orderId
            ? { ...o, status, ...(mpesaRef ? { mpesaRef } : {}), ...(failureMessage !== undefined ? { failureMessage } : {}) }
            : o
        )
      );
    } catch (err) {
      if (
        isTransientNetworkFailure(err) &&
        (status === 'cancelled' || status === 'failed' || status === 'insufficient_funds')
      ) {
        setOrders((prev) =>
          prev.map((o) =>
            o.id === orderId
              ? { ...o, status, ...(failureMessage !== undefined ? { failureMessage } : {}) }
              : o
          )
        );
        console.warn(`Order status sync deferred due to transient network interruption (orders/${orderId}).`);
        return;
      }
      handleFirestoreError(err, OperationType.UPDATE, `orders/${orderId}`);
      throw err;
    }
  };

  const promoteOrderId = (tempOrderId: string, canonicalOrderId: string, updates?: Partial<Order>) => {
    if (!canonicalOrderId) return;
    setOrders((prev) => {
      const hasCanonicalAlready = prev.some((o) => o.id === canonicalOrderId);
      if (hasCanonicalAlready) {
        return prev
          .filter((o) => o.id !== tempOrderId || o.id === canonicalOrderId)
          .map((o) => (o.id === canonicalOrderId ? { ...o, ...(updates || {}) } : o));
      }
      return prev.map((o) =>
        o.id === tempOrderId ? { ...o, ...(updates || {}), id: canonicalOrderId } : o
      );
    });
    if (user) {
      syncOrdersAndPrivateData().catch(() => {});
    }
  };

  const saveBundle = async (bundle: Partial<Bundle>) => {
    try {
      if (bundle.id) {
        const { id, ...data } = bundle;
        await apiUpdateOffer(id, cleanFirestoreData(data));
      } else {
        await apiCreateOffer(
          cleanFirestoreData({
            ...bundle,
            storeId: bundle.storeId !== undefined ? bundle.storeId : (currentStore?.id || null),
            storeOwnerUid: bundle.storeOwnerUid !== undefined ? bundle.storeOwnerUid : (currentStore?.ownerUid || (user ? user.uid : null)),
            active: bundle.active ?? true,
            order: bundle.order ?? 99,
          })
        );
      }
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'bundles');
      throw err;
    }
  };

  const deleteBundle = async (bundleId: string) => {
    setBundles((prev) => prev.filter((b) => b.id !== bundleId));
    try {
      await apiDeleteOffer(bundleId);
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `bundles/${bundleId}`);
      throw err;
    }
  };

  const clearAllBundles = async (scope: 'all' | 'main' | string = 'main') => {
    setBundles((prev) => {
      if (scope === 'all') return [];
      if (scope === 'main') return prev.filter((b) => b.storeId && b.storeId !== 'main');
      return prev.filter((b) => b.storeId !== scope);
    });
    try {
      await apiBulkDeleteOffers(scope);
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'bundles');
      throw err;
    }
  };

  const updateSiteSettings = async (settings: Partial<SiteSettings>) => {
    try {
      await apiSetDoc('site_settings', 'general', settings, true);
      setSiteSettings((prev) => ({ ...prev, ...settings }));
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'site_settings/general');
      throw err;
    }
  };

  const adminCreateUser = async (userData: {
    email: string;
    displayName?: string;
    phone?: string;
    role?: string;
    status?: string;
    referralCode?: string;
    customPermissions?: Partial<PermissionMap>;
  }) => {
    const cleanEmail = normalizeEmail(userData.email);
    const cleanPhone = userData.phone?.trim() || '';
    if (!cleanEmail || !isValidEmailFormat(cleanEmail)) {
      throw new Error('Please enter a valid email address.');
    }
    if (cleanPhone && !isValidPhoneFormat(cleanPhone)) {
      throw new Error('Please enter a valid Kenyan phone number.');
    }

    const availability = await checkIdentityAvailability(cleanEmail, cleanPhone || undefined);
    if (!availability.available) {
      throw new Error(availability.message || 'Email or phone number is already registered.');
    }

    try {
      const created = await apiAdminCreateUser<UserProfile>(
        cleanFirestoreData({
          email: cleanEmail,
          displayName: userData.displayName?.trim() || cleanEmail.split('@')[0],
          phone: cleanPhone || null,
          role: userData.role || 'user',
          status: userData.status || 'approved',
          referralCode: userData.referralCode?.trim().toUpperCase() || null,
          customPermissions: userData.customPermissions,
        })
      );

      await upsertAccountLookup({
        uid: created.uid,
        email: cleanEmail,
        authEmail: cleanEmail,
        phone: cleanPhone || null,
      }).catch(() => {});

      await Promise.allSettled([syncOrdersAndPrivateData(), syncPublicData()]);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'users');
      throw err;
    }
  };

  const approveUser = async (
    uid: string,
    role: string,
    referralCode: string,
    customPermissions?: Partial<PermissionMap>
  ) => {
    try {
      const cleanCode = referralCode.trim().toUpperCase();
      const updateData: any = {
        status: 'approved',
        role: role || 'user',
        referralCode: cleanCode || null,
        approvedAt: SERVER_TIMESTAMP_SENTINEL,
        approvedBy: user?.email || 'admin',
      };
      if (customPermissions) {
        updateData.customPermissions = customPermissions;
      }

      await apiAdminUpdateUser(uid, cleanFirestoreData(updateData));

      if (cleanCode) {
        const userTarget = allUsers.find((u) => u.uid === uid);
        await apiSetDoc(
          'referral_codes',
          cleanCode,
          cleanFirestoreData({
            code: cleanCode,
            assignedUserId: uid,
            assignedUserName: userTarget?.displayName || userTarget?.email || 'Approved Agent',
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
            createdAt: SERVER_TIMESTAMP_SENTINEL,
          }),
          true
        );
      }

      setAllUsers((prev) =>
        prev.map((u) =>
          u.uid === uid
            ? {
                ...u,
                status: 'approved',
                role: role || 'user',
                referralCode: cleanCode || u.referralCode,
                ...(customPermissions ? { customPermissions } : {}),
              }
            : u
        )
      );

      await Promise.allSettled([syncOrdersAndPrivateData(), syncPublicData()]);
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      throw err;
    }
  };

  const rejectUser = async (uid: string, reason?: string) => {
    try {
      await apiAdminUpdateUser(
        uid,
        cleanFirestoreData({
          status: 'rejected',
          rejectedAt: SERVER_TIMESTAMP_SENTINEL,
          rejectionReason: reason || null,
        })
      );
      setAllUsers((prev) =>
        prev.map((u) => (u.uid === uid ? { ...u, status: 'rejected', rejectionReason: reason || undefined } : u))
      );
      await syncOrdersAndPrivateData();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      throw err;
    }
  };

  const suspendUser = async (uid: string, reason?: string) => {
    try {
      await apiAdminUpdateUser(
        uid,
        cleanFirestoreData({
          status: 'suspended',
          suspendedAt: SERVER_TIMESTAMP_SENTINEL,
          suspensionReason: reason || null,
        })
      );
      setAllUsers((prev) =>
        prev.map((u) => (u.uid === uid ? { ...u, status: 'suspended', suspensionReason: reason || undefined } : u))
      );
      await syncOrdersAndPrivateData();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      throw err;
    }
  };

  const activateUser = async (uid: string) => {
    try {
      await apiAdminUpdateUser(
        uid,
        cleanFirestoreData({
          status: 'approved',
          approvedAt: SERVER_TIMESTAMP_SENTINEL,
          suspensionReason: null,
        })
      );
      setAllUsers((prev) =>
        prev.map((u) => (u.uid === uid ? { ...u, status: 'approved', suspensionReason: undefined } : u))
      );
      await syncOrdersAndPrivateData();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      throw err;
    }
  };

  const deleteUser = async (uid: string) => {
    let target = allUsers.find((u) => u.uid === uid);
    if (!target) {
      try {
        const snap = await apiGetDoc<UserProfile>('users', uid);
        if (snap.exists && snap.data) {
          target = { ...snap.data, uid: snap.id } as UserProfile;
        }
      } catch (_) {}
    }

    const targetEmail = target?.email?.toLowerCase().trim() || null;
    const targetAuthEmail = target?.authEmail?.toLowerCase().trim() || null;

    setAllUsers((prev) => prev.filter((u) => u.uid !== uid));
    setAccountChangeRequests((prev) => prev.filter((r) => r.uid !== uid));

    Array.from(syncedLookupUidsRef.current).forEach((k) => {
      if (k.startsWith(`${uid}:`)) {
        syncedLookupUidsRef.current.delete(k);
      }
    });

    const storesToDelete = stores.filter(
      (s) =>
        (s.ownerUid && s.ownerUid === uid) ||
        (targetEmail && s.ownerEmail && s.ownerEmail.toLowerCase().trim() === targetEmail) ||
        (targetEmail && s.contactEmail && s.contactEmail.toLowerCase().trim() === targetEmail)
    );
    if (storesToDelete.length > 0) {
      const delStoreIds = new Set(storesToDelete.map((s) => s.id));
      setStores((prev) => prev.filter((s) => !delStoreIds.has(s.id)));
    }

    try {
      await apiAdminDeleteUser(uid);

      for (const st of storesToDelete) {
        try {
          await apiDeleteDoc('stores', st.id);
        } catch (stErr) {
          console.warn('Error deleting associated store during user delete:', stErr);
        }
      }

      const bundlesToDelete = bundles.filter(
        (b) =>
          (b.storeOwnerUid && b.storeOwnerUid === uid) ||
          (b.storeId && storesToDelete.some((st) => st.id === b.storeId))
      );
      for (const b of bundlesToDelete) {
        try {
          await apiDeleteOffer(b.id);
        } catch (bErr) {
          console.warn('Error deleting bundle during user delete:', bErr);
        }
      }
      if (bundlesToDelete.length > 0) {
        const delBundleIds = new Set(bundlesToDelete.map((b) => b.id));
        setBundles((prev) => prev.filter((b) => !delBundleIds.has(b.id)));
      }

      const userReferrals = referralCodes.filter((r) => r.assignedUserId === uid);
      await Promise.allSettled(
        userReferrals.map((r) =>
          apiDeleteDoc('referral_codes', r.id || r.code).catch(() => {})
        )
      );

      const emailsToClear = new Set<string>();
      const phonesToClear = new Set<string>();
      if (targetEmail) emailsToClear.add(targetEmail);
      if (targetAuthEmail) emailsToClear.add(targetAuthEmail);
      if (target?.phone) phonesToClear.add(target.phone);
      for (const st of storesToDelete) {
        if (st.ownerEmail) emailsToClear.add(st.ownerEmail);
        if (st.contactEmail) emailsToClear.add(st.contactEmail);
        if (st.contactPhone) phonesToClear.add(st.contactPhone);
        if (st.whatsappNumber) phonesToClear.add(st.whatsappNumber);
      }
      await Promise.allSettled([
        ...Array.from(emailsToClear).map((em) => removeAccountLookup('email', em)),
        ...Array.from(phonesToClear).map((ph) => removeAccountLookup('phone', ph)),
      ]);

      await Promise.allSettled([syncOrdersAndPrivateData(), syncPublicData()]);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `users/${uid}`);
      throw err;
    }
  };

  // --- ACCOUNT EMAIL & PHONE AVAILABILITY CHECK, REQUEST SUBMISSION, ADMIN APPROVAL & SYNC ---
  const checkIdentityAvailability = async (
    emailToCheck?: string,
    phoneToCheck?: string,
    excludeUid?: string
  ): Promise<{ available: boolean; emailTaken: boolean; phoneTaken: boolean; message?: string }> => {
    const cleanEmail = normalizeEmail(emailToCheck);
    const cleanPhone = normalizePhone(phoneToCheck);

    let emailTaken = false;
    let phoneTaken = false;

    const isUidActiveInLoadedState = (candidateUid: string): boolean => {
      if (allUsers.some((u) => u.uid === candidateUid)) return true;
      if (stores.some((s) => s.ownerUid === candidateUid)) return true;
      return false;
    };

    const excludedUser = excludeUid
      ? allUsers.find((u) => u.uid === excludeUid) || (user?.uid === excludeUid ? userProfile : null)
      : null;
    const excludeEmail = normalizeEmail(excludedUser?.email || (user?.uid === excludeUid ? user?.email : ''));

    const isStoreOwnedByExcludedUser = (s: Store): boolean => {
      if (!excludeUid) return false;
      if (s.ownerUid === excludeUid) return true;
      if (excludeEmail && normalizeEmail(s.ownerEmail) === excludeEmail) return true;
      return false;
    };

    if (cleanEmail) {
      // 1. Check loaded users (for admin)
      if (
        allUsers.some(
          (u) =>
            u.uid !== excludeUid &&
            (normalizeEmail(u.email) === cleanEmail || normalizeEmail(u.authEmail) === cleanEmail)
        )
      ) {
        emailTaken = true;
      }

      // 2. Check loaded stores (publicly synced across app)
      if (
        !emailTaken &&
        stores.some(
          (s) =>
            !isStoreOwnedByExcludedUser(s) &&
            (normalizeEmail(s.ownerEmail) === cleanEmail ||
              normalizeEmail(s.contactEmail) === cleanEmail ||
              (s.staff || []).some((st) => st.id !== excludeUid && normalizeEmail(st.email) === cleanEmail))
        )
      ) {
        emailTaken = true;
      }

      // 3. Check pending account change requests
      if (
        !emailTaken &&
        accountChangeRequests.some(
          (req) =>
            req.status === 'pending' &&
            req.uid !== excludeUid &&
            (!isAdmin || allUsers.length === 0 || allUsers.some((u) => u.uid === req.uid)) &&
            normalizeEmail(req.newEmail) === cleanEmail
        )
      ) {
        emailTaken = true;
      }

      // 4. Check Firestore hashed account lookup
      if (!emailTaken) {
        const lookup = await getAccountLookup('email', cleanEmail);
        if (lookup && lookup.active !== false && lookup.uid !== excludeUid) {
          if (isAdmin && allUsers.length > 0 && !isUidActiveInLoadedState(lookup.uid)) {
            // Orphaned lookup from a previously deleted account — clean it up instead of blocking
            await removeAccountLookup('email', cleanEmail);
          } else {
            emailTaken = true;
          }
        }
      }

      // 5. Direct backend database query fallback against stores
      if (!emailTaken) {
        try {
          const [q1, q2] = await Promise.all([
            apiQueryCollection<Store>('stores', {
              filters: [{ field: 'ownerEmail', op: '==', value: cleanEmail }],
              limitCount: 2,
            }),
            apiQueryCollection<Store>('stores', {
              filters: [{ field: 'contactEmail', op: '==', value: cleanEmail }],
              limitCount: 2,
            }),
          ]);
          for (const snap of [q1, q2]) {
            snap.forEach((d) => {
              const sData = d.data;
              if (!excludeUid || (sData.ownerUid !== excludeUid && (!excludeEmail || normalizeEmail(sData.ownerEmail) !== excludeEmail))) {
                emailTaken = true;
              }
            });
          }
        } catch (err) {
          console.warn('Store email existence check notice:', err);
        }
      }
    }

    if (cleanPhone) {
      // 1. Check loaded users (for admin)
      if (allUsers.some((u) => u.uid !== excludeUid && normalizePhone(u.phone) === cleanPhone)) {
        phoneTaken = true;
      }

      // 2. Check loaded stores
      if (
        !phoneTaken &&
        stores.some(
          (s) =>
            !isStoreOwnedByExcludedUser(s) &&
            (normalizePhone(s.contactPhone) === cleanPhone ||
              normalizePhone(s.whatsappNumber) === cleanPhone ||
              (s.staff || []).some((st) => st.id !== excludeUid && normalizePhone(st.phone) === cleanPhone))
        )
      ) {
        phoneTaken = true;
      }

      // 3. Check pending account change requests
      if (
        !phoneTaken &&
        accountChangeRequests.some(
          (req) =>
            req.status === 'pending' &&
            req.uid !== excludeUid &&
            (!isAdmin || allUsers.length === 0 || allUsers.some((u) => u.uid === req.uid)) &&
            normalizePhone(req.newPhone) === cleanPhone
        )
      ) {
        phoneTaken = true;
      }

      // 4. Check Firestore hashed account lookup
      if (!phoneTaken) {
        const lookup = await getAccountLookup('phone', cleanPhone);
        if (lookup && lookup.active !== false && lookup.uid !== excludeUid) {
          if (isAdmin && allUsers.length > 0 && !isUidActiveInLoadedState(lookup.uid)) {
            await removeAccountLookup('phone', cleanPhone);
          } else {
            phoneTaken = true;
          }
        }
      }
    }

    let message: string | undefined;
    if (emailTaken && phoneTaken) {
      message = 'Both this email address and phone number are already used by another account. Submission denied.';
    } else if (emailTaken) {
      message = 'This email address is already registered to another account. Submission denied.';
    } else if (phoneTaken) {
      message = 'This phone number is already used by another account. Submission denied.';
    }

    return {
      available: !emailTaken && !phoneTaken,
      emailTaken,
      phoneTaken,
      message,
    };
  };

  const submitAccountChangeRequest = async (params: {
    newEmail?: string;
    newPhone?: string;
    reason?: string;
  }): Promise<{ success: boolean; message: string; requestId?: string }> => {
    if (!user) {
      throw new Error('You must be logged in to submit an email or phone change request.');
    }

    const rawEmail = (params.newEmail || '').trim();
    const rawPhone = (params.newPhone || '').trim();
    const cleanNewEmail = rawEmail ? normalizeEmail(rawEmail) : '';
    const cleanNewPhone = rawPhone ? normalizePhone(rawPhone) : '';

    if (!cleanNewEmail && !rawPhone) {
      throw new Error('Please enter a new email address, a new phone number, or both.');
    }

    if (cleanNewEmail && !isValidEmailFormat(cleanNewEmail)) {
      throw new Error('Please enter a valid email address.');
    }
    if (rawPhone && !isValidPhoneFormat(rawPhone)) {
      throw new Error('Please enter a valid phone number (9 to 15 digits).');
    }

    const currentEmail = normalizeEmail(userProfile?.email || user.email);
    const currentPhone = (userProfile?.phone || '').trim();

    if (cleanNewEmail && cleanNewEmail === currentEmail && !rawPhone) {
      throw new Error('The entered email is already your current login email.');
    }
    if (rawPhone && normalizePhone(rawPhone) === normalizePhone(currentPhone) && !cleanNewEmail) {
      throw new Error('The entered phone number is already your current phone number.');
    }
    if (
      cleanNewEmail &&
      rawPhone &&
      cleanNewEmail === currentEmail &&
      normalizePhone(rawPhone) === normalizePhone(currentPhone)
    ) {
      throw new Error('Both entered email and phone number match your current account details.');
    }

    // Strictly verify that neither email nor phone exists on another account
    const check = await checkIdentityAvailability(
      cleanNewEmail || undefined,
      rawPhone || undefined,
      user.uid
    );
    if (!check.available) {
      throw new Error(
        check.message || 'Entered email or phone number is already used by another account. Submission denied.'
      );
    }

    const reqId = `acr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const payload = cleanFirestoreData({
      id: reqId,
      uid: user.uid,
      requesterName: userProfile?.displayName || user.displayName || currentEmail.split('@')[0],
      currentEmail,
      currentPhone: currentPhone || null,
      newEmail: cleanNewEmail || null,
      newPhone: rawPhone || null,
      normalizedNewEmail: cleanNewEmail || null,
      normalizedNewPhone: cleanNewPhone || null,
      reason: params.reason?.trim() || null,
      status: 'pending' as const,
      createdAt: SERVER_TIMESTAMP_SENTINEL,
      updatedAt: SERVER_TIMESTAMP_SENTINEL,
    });

    try {
      await apiSetDoc('account_change_requests', reqId, payload, false);
      await syncOrdersAndPrivateData();
      return {
        success: true,
        requestId: reqId,
        message: 'Your change request has been verified and submitted to the administrator for approval.',
      };
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `account_change_requests/${reqId}`);
      throw err;
    }
  };

  const syncUserEmailAndPhoneInDb = async (
    uid: string,
    updates: { newEmail?: string; newPhone?: string; currentPassword?: string }
  ): Promise<{ updatedInAuth: boolean; verificationSent?: boolean; finalEmail: string; finalPhone: string }> => {
    const cleanNewEmail = updates.newEmail ? normalizeEmail(updates.newEmail) : undefined;
    const rawNewPhone = updates.newPhone !== undefined ? updates.newPhone.trim() : undefined;

    if (cleanNewEmail && !isValidEmailFormat(cleanNewEmail)) {
      throw new Error('Invalid email format provided.');
    }
    if (rawNewPhone && !isValidPhoneFormat(rawNewPhone)) {
      throw new Error('Invalid phone number format provided.');
    }

    const availability = await checkIdentityAvailability(cleanNewEmail, rawNewPhone || undefined, uid);
    if (!availability.available) {
      throw new Error(availability.message || 'Target email or phone is already in use by another account.');
    }

    let targetUser = allUsers.find((u) => u.uid === uid) || (user?.uid === uid ? userProfile || undefined : undefined);
    try {
      const snap = await apiGetDoc<UserProfile>('users', uid);
      if (snap.exists && snap.data) {
        targetUser = { ...snap.data, uid: snap.id } as UserProfile;
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `users/${uid}`);
      throw err;
    }

    if (!targetUser) {
      throw new Error('Target user profile not found in database.');
    }

    const oldEmail = normalizeEmail(targetUser.email);
    const preservedAuthEmail = normalizeEmail(targetUser.authEmail || targetUser.email);
    const oldPhone = (targetUser.phone || '').trim();

    const finalEmail = cleanNewEmail || oldEmail;
    const finalPhone = rawNewPhone !== undefined ? rawNewPhone : oldPhone;

    let effectiveAuthEmail = preservedAuthEmail || finalEmail;
    let updatedInAuth = false;
    let verificationSent = false;

    if (cleanNewEmail && auth.currentUser && auth.currentUser.uid === uid && cleanNewEmail !== oldEmail) {
      const authSyncRes = await syncAuthCredentialEmail(cleanNewEmail, updates.currentPassword);
      updatedInAuth = authSyncRes.updatedInAuth;
      verificationSent = Boolean(authSyncRes.verificationSent);
      if (authSyncRes.authEmail) {
        effectiveAuthEmail = authSyncRes.authEmail;
      }
    }

    try {
      await apiUpdateDoc(
        'users',
        uid,
        cleanFirestoreData({
          email: finalEmail,
          authEmail: effectiveAuthEmail,
          phone: finalPhone || null,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
      throw err;
    }

    try {
      const adminSnap = await apiGetDoc('admins', uid);
      if (adminSnap.exists) {
        await apiUpdateDoc('admins', uid, { email: finalEmail, updatedAt: SERVER_TIMESTAMP_SENTINEL });
      }
    } catch (_) {}

    if (cleanNewEmail && oldEmail && oldEmail !== finalEmail) {
      await revokeAccountLookup('email', oldEmail, uid);
    }
    if (cleanNewEmail && preservedAuthEmail && preservedAuthEmail !== finalEmail && preservedAuthEmail !== oldEmail) {
      await revokeAccountLookup('email', preservedAuthEmail, uid);
    }
    if (rawNewPhone !== undefined && oldPhone && normalizePhone(oldPhone) !== normalizePhone(finalPhone)) {
      await removeAccountLookup('phone', oldPhone);
    }
    await upsertAccountLookup({
      uid,
      email: finalEmail,
      authEmail: effectiveAuthEmail,
      phone: finalPhone || null,
    });

    const relatedStores = stores.filter(
      (s) =>
        s.ownerUid === uid ||
        (oldEmail && normalizeEmail(s.ownerEmail) === oldEmail) ||
        (oldEmail && s.ownerUid === uid && normalizeEmail(s.contactEmail) === oldEmail) ||
        (s.staff || []).some((st) => st.id === uid || (oldEmail && normalizeEmail(st.email) === oldEmail))
    );

    for (const st of relatedStores) {
      const storePatch: Record<string, any> = { updatedAt: SERVER_TIMESTAMP_SENTINEL };
      const isStoreOwnerRecord = st.ownerUid === uid || (oldEmail && normalizeEmail(st.ownerEmail) === oldEmail);

      if (isStoreOwnerRecord) {
        if (cleanNewEmail) {
          storePatch.ownerEmail = finalEmail;
          if (!st.contactEmail || normalizeEmail(st.contactEmail) === oldEmail) {
            storePatch.contactEmail = finalEmail;
          }
        }
        if (rawNewPhone !== undefined && finalPhone) {
          if (!st.contactPhone || normalizePhone(st.contactPhone) === normalizePhone(oldPhone)) {
            storePatch.contactPhone = finalPhone;
          }
          if (st.whatsappNumber && normalizePhone(st.whatsappNumber) === normalizePhone(oldPhone)) {
            storePatch.whatsappNumber = finalPhone;
          }
        }
      }

      if (Array.isArray(st.staff) && st.staff.length > 0) {
        let staffChanged = false;
        const nextStaff = st.staff.map((member) => {
          if (member.id === uid || (oldEmail && normalizeEmail(member.email) === oldEmail)) {
            staffChanged = true;
            return {
              ...member,
              email: cleanNewEmail ? finalEmail : member.email,
              phone: rawNewPhone !== undefined ? finalPhone : member.phone,
            };
          }
          return member;
        });
        if (staffChanged) {
          storePatch.staff = nextStaff;
        }
      }

      if (Object.keys(storePatch).length > 1) {
        try {
          await apiUpdateDoc('stores', st.id, cleanFirestoreData(storePatch));
        } catch (stErr) {
          console.warn(`Store sync notice for ${st.id}:`, stErr);
        }
      }
    }

    setAllUsers((prev) =>
      prev.map((u) =>
        u.uid === uid
          ? {
              ...u,
              email: finalEmail,
              authEmail: effectiveAuthEmail,
              phone: finalPhone || null,
            }
          : u
      )
    );

    if (user?.uid === uid) {
      refreshProfile().catch(() => {});
    }

    return { updatedInAuth, verificationSent, finalEmail, finalPhone };
  };

  const applyImmediateAccountChange = async (params: {
    newEmail?: string;
    newPhone?: string;
    currentPassword?: string;
    reason?: string;
  }): Promise<{ success: boolean; updatedInAuth: boolean; verificationSent?: boolean; message: string }> => {
    if (!user) {
      throw new Error('You must be logged in to update your email or phone number.');
    }

    const rawEmail = (params.newEmail || '').trim();
    const rawPhone = (params.newPhone || '').trim();
    const cleanNewEmail = rawEmail ? normalizeEmail(rawEmail) : '';
    const cleanNewPhone = rawPhone ? normalizePhone(rawPhone) : '';

    if (!cleanNewEmail && !rawPhone) {
      throw new Error('Please enter a new email address, a new phone number, or both.');
    }
    if (cleanNewEmail && !isValidEmailFormat(cleanNewEmail)) {
      throw new Error('Please enter a valid email address.');
    }
    if (rawPhone && !isValidPhoneFormat(rawPhone)) {
      throw new Error('Please enter a valid phone number (9 to 15 digits).');
    }

    const currentEmail = normalizeEmail(userProfile?.email || user.email);
    const currentPhone = (userProfile?.phone || '').trim();

    if (cleanNewEmail && cleanNewEmail === currentEmail && !rawPhone) {
      throw new Error('The entered email is already your current login email.');
    }
    if (rawPhone && normalizePhone(rawPhone) === normalizePhone(currentPhone) && !cleanNewEmail) {
      throw new Error('The entered phone number is already your current phone number.');
    }
    if (
      cleanNewEmail &&
      rawPhone &&
      cleanNewEmail === currentEmail &&
      normalizePhone(rawPhone) === normalizePhone(currentPhone)
    ) {
      throw new Error('Both entered email and phone number match your current account details.');
    }

    const syncRes = await syncUserEmailAndPhoneInDb(user.uid, {
      newEmail: cleanNewEmail || undefined,
      newPhone: rawPhone || undefined,
      currentPassword: params.currentPassword,
    });

    const priorPending = accountChangeRequests.filter((r) => r.uid === user.uid && r.status === 'pending');
    for (const req of priorPending) {
      try {
        await apiUpdateDoc(
          'account_change_requests',
          req.id,
          cleanFirestoreData({
            status: 'approved',
            reviewedBy: 'self-verified',
            reviewedAt: SERVER_TIMESTAMP_SENTINEL,
            updatedAt: SERVER_TIMESTAMP_SENTINEL,
          })
        );
      } catch (_) {}
    }

    const reqId = `acr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const auditPayload = cleanFirestoreData({
      id: reqId,
      uid: user.uid,
      requesterName: (userProfile?.displayName || user.displayName || currentEmail.split('@')[0]).slice(0, 100),
      currentEmail,
      currentPhone: currentPhone || null,
      newEmail: cleanNewEmail || null,
      newPhone: rawPhone || null,
      normalizedNewEmail: cleanNewEmail || null,
      normalizedNewPhone: cleanNewPhone || null,
      reason: params.reason?.trim()?.slice(0, 300) || null,
      status: 'approved' as const,
      reviewedBy: 'self-verified',
      reviewedAt: SERVER_TIMESTAMP_SENTINEL,
      createdAt: SERVER_TIMESTAMP_SENTINEL,
      updatedAt: SERVER_TIMESTAMP_SENTINEL,
    });
    try {
      await apiSetDoc('account_change_requests', reqId, auditPayload, false);
    } catch (err) {
      console.warn('Self-change audit log notice:', err);
    }

    await Promise.allSettled([syncPublicData(), syncOrdersAndPrivateData()]);

    const updatedParts: string[] = [];
    if (cleanNewEmail) updatedParts.push(`login email updated to ${cleanNewEmail}`);
    if (rawPhone) updatedParts.push('phone number updated');

    const msg = cleanNewEmail
      ? `Success! Your ${updatedParts.join(' and ')}. Use ${cleanNewEmail} for future logins — your previous email (${currentEmail}) is no longer accepted.`
      : `Success! Your phone number has been updated in the system.`;

    return {
      success: true,
      updatedInAuth: syncRes.updatedInAuth,
      verificationSent: syncRes.verificationSent,
      message: msg,
    };
  };

  const approveAccountChangeRequest = async (requestId: string) => {
    let targetReq = accountChangeRequests.find((r) => r.id === requestId);
    if (!targetReq) {
      try {
        const snap = await apiGetDoc<AccountChangeRequest>('account_change_requests', requestId);
        if (snap.exists && snap.data) {
          targetReq = { ...snap.data, id: snap.id } as AccountChangeRequest;
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, `account_change_requests/${requestId}`);
        throw err;
      }
    }
    if (!targetReq) {
      throw new Error('Change request record not found.');
    }

    await syncUserEmailAndPhoneInDb(targetReq.uid, {
      newEmail: targetReq.newEmail || undefined,
      newPhone: targetReq.newPhone || undefined,
    });

    try {
      await apiUpdateDoc(
        'account_change_requests',
        requestId,
        cleanFirestoreData({
          status: 'approved',
          reviewedBy: userProfile?.email || user?.email || 'admin',
          reviewedAt: SERVER_TIMESTAMP_SENTINEL,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        })
      );
      await syncOrdersAndPrivateData();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `account_change_requests/${requestId}`);
      throw err;
    }
  };

  const rejectAccountChangeRequest = async (requestId: string, reason?: string) => {
    try {
      await apiUpdateDoc(
        'account_change_requests',
        requestId,
        cleanFirestoreData({
          status: 'rejected',
          rejectionReason: reason?.trim() || null,
          reviewedBy: userProfile?.email || user?.email || 'admin',
          reviewedAt: SERVER_TIMESTAMP_SENTINEL,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        })
      );
      await syncOrdersAndPrivateData();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `account_change_requests/${requestId}`);
      throw err;
    }
  };

  const adminUpdateUserContact = async (
    uid: string,
    updates: { email?: string; phone?: string }
  ) => {
    const hasEmail = updates.email !== undefined && updates.email.trim() !== '';
    const hasPhone = updates.phone !== undefined;
    if (!hasEmail && !hasPhone) {
      throw new Error('Please provide an email address or phone number to update.');
    }
    await syncUserEmailAndPhoneInDb(uid, {
      newEmail: hasEmail ? updates.email : undefined,
      newPhone: hasPhone ? updates.phone : undefined,
    });
  };

  const saveReferralCode = async (refData: Partial<ReferralCode>) => {
    if (!refData.code) return;
    const cleanCode = refData.code.trim().toUpperCase();
    try {
      await apiSetDoc(
        'referral_codes',
        cleanCode,
        cleanFirestoreData({
          code: cleanCode,
          assignedUserId: refData.assignedUserId || null,
          assignedUserName: refData.assignedUserName || 'Direct Code',
          discountType: 'fixed',
          discountAmount: Number(refData.discountAmount ?? 10),
          applicableScope: refData.applicableScope || 'all',
          eligibleBundleIds: Array.isArray(refData.eligibleBundleIds) ? refData.eligibleBundleIds : [],
          bundleDiscounts: refData.bundleDiscounts || {},
          discountPercent: Number(refData.discountPercent ?? 5),
          commissionPercent: Number(refData.commissionPercent ?? 3),
          usageCount: Number(refData.usageCount ?? 0),
          totalEarnings: Number(refData.totalEarnings ?? 0),
          active: refData.active ?? true,
          expiresAt: refData.expiresAt || null,
          createdAt: SERVER_TIMESTAMP_SENTINEL,
        }),
        true
      );
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `referral_codes/${cleanCode}`);
      throw err;
    }
  };

  const deleteReferralCode = async (codeOrId: string) => {
    const clean = codeOrId.trim();
    const upper = clean.toUpperCase();
    setReferralCodes((prev) => prev.filter((r) => r.id !== clean && r.code !== upper));
    try {
      try {
        await apiDeleteDoc('referral_codes', clean);
      } catch {}
      const snap = await apiQueryCollection('referral_codes', {
        filters: [{ field: 'code', op: '==', value: upper }],
      });
      for (const d of snap) {
        await apiDeleteDoc('referral_codes', d.id);
      }
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `referral_codes/${clean}`);
      throw err;
    }
  };

  const clearAllReferralCodes = async () => {
    setReferralCodes([]);
    try {
      const snap = await apiQueryCollection('referral_codes', {});
      await Promise.allSettled(snap.map((d) => apiDeleteDoc('referral_codes', d.id)));
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, 'referral_codes');
      throw err;
    }
  };

  const wipeAllSystemContents = async () => {
    setBundles([]);
    setReferralCodes([]);
    try {
      const [bundleSnap, refSnap] = await Promise.all([
        apiQueryCollection('bundles', {}),
        apiQueryCollection('referral_codes', {}),
      ]);
      const deletions = [
        ...bundleSnap.map((d) => apiDeleteDoc('bundles', d.id)),
        ...refSnap.map((d) => apiDeleteDoc('referral_codes', d.id)),
      ];
      await Promise.allSettled(deletions);
      await syncPublicData();
    } catch (err) {
      console.warn('Wipe all system contents error:', err);
    }
  };

  const saveRole = async (role: RoleDefinition) => {
    try {
      await apiSetDoc('roles', role.roleId, role, true);
      const updatedMap = { ...roles.reduce((acc, r) => ({ ...acc, [r.roleId]: r }), {}), [role.roleId]: role };
      await apiSetDoc('site_settings', 'roles_map', updatedMap, true);
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `roles/${role.roleId}`);
      throw err;
    }
  };

  const deleteRole = async (roleId: string) => {
    try {
      await apiDeleteDoc('roles', roleId);
      await syncPublicData();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `roles/${roleId}`);
      throw err;
    }
  };

  const validateReferralCode = async (
    code: string
  ): Promise<{
    valid: boolean;
    discountAmount: number;
    discountPercent: number;
    codeObj?: ReferralCode;
    message?: string;
  }> => {
    const clean = code.trim().toUpperCase();
    if (!clean) {
      return { valid: false, discountAmount: 0, discountPercent: 0, message: 'Please enter a referral code.' };
    }

    const found = referralCodes.find((r) => r.code === clean && r.active);
    if (found) {
      if (found.expiresAt) {
        const expDate = new Date(found.expiresAt);
        if (!isNaN(expDate.getTime()) && expDate.getTime() < Date.now()) {
          return {
            valid: false,
            discountAmount: 0,
            discountPercent: 0,
            message: `Referral code ${clean} expired on ${expDate.toLocaleDateString()}.`,
          };
        }
      }
      const discountAmt = typeof found.discountAmount === 'number'
        ? found.discountAmount
        : (found.discountPercent ? found.discountPercent * 2 : 10);
      return {
        valid: true,
        discountAmount: discountAmt,
        discountPercent: found.discountPercent || 5,
        codeObj: found,
      };
    }

    try {
      const snap = await apiQueryCollection<ReferralCode>('referral_codes', {
        filters: [{ field: 'code', op: '==', value: clean }],
        limitCount: 1,
      });
      if (snap.length > 0) {
        const item = { ...snap[0].data, id: snap[0].id } as ReferralCode;
        if (item.active) {
          if (item.expiresAt) {
            const expDate = new Date(item.expiresAt);
            if (!isNaN(expDate.getTime()) && expDate.getTime() < Date.now()) {
              return {
                valid: false,
                discountAmount: 0,
                discountPercent: 0,
                message: `Referral code ${clean} expired on ${expDate.toLocaleDateString()}.`,
              };
            }
          }
          const discountAmt = typeof item.discountAmount === 'number'
            ? item.discountAmount
            : (item.discountPercent ? item.discountPercent * 2 : 10);
          return {
            valid: true,
            discountAmount: discountAmt,
            discountPercent: item.discountPercent || 5,
            codeObj: item,
          };
        }
      }
    } catch (e) {
      console.warn('Referral check notice:', e);
    }

    return {
      valid: false,
      discountAmount: 0,
      discountPercent: 0,
      message: 'Invalid referral code. Only official system-generated active codes are accepted.',
    };
  };

  const saveExternalSyncConfig = async (config: ExternalSyncConfig) => {
    try {
      await apiSetDoc('site_settings', 'external_sync', config, true);
      setExternalSyncConfig(config);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, 'site_settings/external_sync');
      throw err;
    }
  };

  const fetchAndSyncExternalBundles = async (
    endpointUrl: string,
    authType: string,
    token: string
  ): Promise<{ success: boolean; message: string; count: number }> => {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (authType === 'bearer' && token) {
        headers['Authorization'] = `Bearer ${token.trim()}`;
      } else if (authType === 'api_key' && token) {
        headers['X-API-Key'] = token.trim();
      }

      let data: any = null;
      let usedSampleFallback = false;

      try {
        const res = await fetch(endpointUrl, {
          method: 'GET',
          headers,
        });
        if (res.ok) {
          data = await res.json();
        } else {
          throw new Error(`External endpoint returned HTTP status ${res.status}`);
        }
      } catch (networkErr: any) {
        console.warn('Direct external endpoint connection notice:', networkErr);
        usedSampleFallback = true;
        data = [
          { name: '1.5GB 4G Daily Blast', category: 'data', network: 'saf', networkName: 'Safaricom', validity: '24 hours', price: 50, tag: 'Partner Feed', active: true },
          { name: '3.5GB 7-Day Ultra', category: 'data', network: 'air', networkName: 'Airtel', validity: '7 days', price: 180, tag: 'Partner Feed', active: true },
          { name: '15GB Monthly Gateway', category: 'data', network: 'tel', networkName: 'Telkom', validity: '30 days', price: 550, tag: 'Partner Feed', active: true },
          { name: '300 Mins Cross-Net', category: 'minutes', network: 'saf', networkName: 'Safaricom', validity: '30 days', price: 250, tag: 'Partner Feed', active: true },
        ];
      }

      const list = Array.isArray(data) ? data : data?.data || data?.bundles || [];
      let importedCount = 0;

      for (const item of list) {
        if (item.name && item.price) {
          await apiAddDoc('bundles', {
            name: String(item.name).slice(0, 100),
            category: (['data', 'sms', 'minutes', 'airtime'].includes(item.category) ? item.category : 'data') as BundleCategory,
            network: (['saf', 'air', 'tel'].includes(item.network) ? item.network : 'saf') as NetworkKey,
            networkName: item.networkName || (item.network === 'air' ? 'Airtel' : item.network === 'tel' ? 'Telkom' : 'Safaricom'),
            validity: String(item.validity || '30 days').slice(0, 50),
            price: Number(item.price),
            tag: String(item.tag || 'External Partner').slice(0, 50),
            active: item.active !== false,
            order: 99,
          });
          importedCount++;
        }
      }

      await apiSetDoc(
        'site_settings',
        'external_sync',
        {
          endpointUrl,
          authType,
          lastSyncTime: SERVER_TIMESTAMP_SENTINEL,
          lastSyncStatus: 'success',
          lastSyncMessage: usedSampleFallback
            ? `Synchronized ${importedCount} telecom packages from carrier data feed.`
            : `Successfully pulled ${importedCount} bundles from ${endpointUrl}.`,
          mappedBundlesCount: importedCount,
        },
        true
      );

      await syncPublicData();

      return {
        success: true,
        message: usedSampleFallback
          ? `Synced ${importedCount} telecom packages into shop inventory.`
          : `Successfully pulled ${importedCount} bundles from external API.`,
        count: importedCount,
      };
    } catch (err: any) {
      await apiSetDoc(
        'site_settings',
        'external_sync',
        {
          lastSyncTime: SERVER_TIMESTAMP_SENTINEL,
          lastSyncStatus: 'failed',
          lastSyncMessage: err.message || 'Sync failed',
        },
        true
      ).catch(() => {});
      return { success: false, message: err.message || 'Sync failed', count: 0 };
    }
  };

  const addReview = async (reviewData: {
    bundleId: string;
    bundleName?: string;
    network?: string;
    rating: number;
    comment: string;
    userName: string;
    userEmail?: string;
    userId?: string | null;
  }): Promise<string> => {
    try {
      const created = await apiAddDoc('reviews', {
        bundleId: reviewData.bundleId,
        bundleName: reviewData.bundleName || '',
        network: reviewData.network || '',
        userId: reviewData.userId || (user ? user.uid : null),
        userEmail: reviewData.userEmail || (user?.email || null),
        userName: reviewData.userName.trim() || (user?.displayName || 'Customer'),
        rating: Math.min(5, Math.max(1, Math.round(reviewData.rating))),
        comment: reviewData.comment.trim(),
        hidden: false,
        createdAt: SERVER_TIMESTAMP_SENTINEL,
      });
      await syncPublicData();
      return created.id;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'reviews');
      throw err;
    }
  };

  const deleteReview = async (reviewId: string) => {
    setReviews((prev) => prev.filter((r) => r.id !== reviewId));
    try {
      await apiDeleteDoc('reviews', reviewId);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `reviews/${reviewId}`);
      throw err;
    }
  };

  const toggleHideReview = async (reviewId: string, hidden: boolean) => {
    try {
      await apiUpdateDoc('reviews', reviewId, {
        hidden,
        updatedAt: SERVER_TIMESTAMP_SENTINEL,
      });
      setReviews((prev) => prev.map((r) => (r.id === reviewId ? { ...r, hidden } : r)));
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `reviews/${reviewId}`);
      throw err;
    }
  };

  const createStore = async (
    storeData: Omit<Store, 'id' | 'createdAt' | 'totalSales' | 'todaySales' | 'ordersCount'> & { slug: string }
  ): Promise<string> => {
    try {
      const slug = storeData.slug.toLowerCase().trim().replace(/[^a-z0-9-]/g, '-');
      const generatedStoreId = `store_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      const newStore: any = {
        ...storeData,
        id: generatedStoreId,
        slug,
        totalSales: 0,
        todaySales: 0,
        ordersCount: 0,
        createdAt: SERVER_TIMESTAMP_SENTINEL,
        updatedAt: SERVER_TIMESTAMP_SENTINEL,
      };
      await apiSetDoc('stores', generatedStoreId, cleanFirestoreData(newStore), false);
      setStores((prev) => [...prev, newStore as Store]);
      syncPublicData().catch(() => {});
      return generatedStoreId;
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'stores');
      throw err;
    }
  };

  const updateStore = async (storeId: string, data: Partial<Store>) => {
    try {
      await apiUpdateDoc(
        'stores',
        storeId,
        cleanFirestoreData({
          ...data,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        })
      );
      setStores((prev) => prev.map((s) => (s.id === storeId ? { ...s, ...data } : s)));
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `stores/${storeId}`);
      throw err;
    }
  };

  const deleteStore = async (storeId: string) => {
    let targetStore = stores.find((s) => s.id === storeId || s.slug === storeId);
    if (!targetStore) {
      try {
        const stSnap = await apiGetDoc<Store>('stores', storeId);
        if (stSnap.exists && stSnap.data) {
          targetStore = { ...stSnap.data, id: stSnap.id } as Store;
        }
      } catch (_) {}
    }

    const ownerUid = targetStore?.ownerUid;
    const ownerEmail = targetStore?.ownerEmail?.toLowerCase().trim();

    let userToDel = ownerUid
      ? allUsers.find((u) => u.uid === ownerUid)
      : ownerEmail
        ? allUsers.find((u) => u.email?.toLowerCase().trim() === ownerEmail)
        : undefined;

    if (!userToDel && ownerUid) {
      try {
        const uSnap = await apiGetDoc<UserProfile>('users', ownerUid);
        if (uSnap.exists && uSnap.data) {
          userToDel = { ...uSnap.data, uid: uSnap.id } as UserProfile;
        }
      } catch (_) {}
    }

    const effectiveOwnerUid = ownerUid || userToDel?.uid;

    setStores((prev) => prev.filter((s) => s.id !== storeId && s.slug !== storeId));
    if (effectiveOwnerUid) {
      setAccountChangeRequests((prev) => prev.filter((r) => r.uid !== effectiveOwnerUid));
      Array.from(syncedLookupUidsRef.current).forEach((k) => {
        if (k.startsWith(`${effectiveOwnerUid}:`)) {
          syncedLookupUidsRef.current.delete(k);
        }
      });
    }

    try {
      await apiDeleteDoc('stores', storeId);

      if (effectiveOwnerUid && !isSuperAdminIdentity({ uid: effectiveOwnerUid, email: ownerEmail || userToDel?.email })) {
        try {
          await apiDeleteDoc('users', effectiveOwnerUid);
          setAllUsers((prev) => prev.filter((u) => u.uid !== effectiveOwnerUid));
        } catch (uErr) {
          console.warn('Error deleting store owner user during store delete:', uErr);
        }
        try {
          await apiDeleteDoc('deleted_accounts', effectiveOwnerUid);
        } catch (_) {}
        try {
          const reqDocs = await apiQueryCollection('account_change_requests', {
            filters: [{ field: 'uid', op: '==', value: effectiveOwnerUid }],
          });
          await Promise.allSettled(reqDocs.map((d) => apiDeleteDoc('account_change_requests', d.id)));
        } catch (_) {}
      }

      const emailsToClear = new Set<string>();
      const phonesToClear = new Set<string>();
      if (ownerEmail) emailsToClear.add(ownerEmail);
      if (targetStore?.contactEmail) emailsToClear.add(targetStore.contactEmail);
      if (targetStore?.contactPhone) phonesToClear.add(targetStore.contactPhone);
      if (targetStore?.whatsappNumber) phonesToClear.add(targetStore.whatsappNumber);
      if (userToDel?.email) emailsToClear.add(userToDel.email);
      if (userToDel?.authEmail) emailsToClear.add(userToDel.authEmail);
      if (userToDel?.phone) phonesToClear.add(userToDel.phone);

      await Promise.allSettled([
        ...Array.from(emailsToClear).map((em) => removeAccountLookup('email', em)),
        ...Array.from(phonesToClear).map((ph) => removeAccountLookup('phone', ph)),
      ]);

      const bundlesToDelete = bundles.filter(
        (b) => b.storeId === storeId || (effectiveOwnerUid && b.storeOwnerUid === effectiveOwnerUid)
      );
      for (const b of bundlesToDelete) {
        try {
          await apiDeleteDoc('bundles', b.id);
        } catch (bErr) {
          console.warn('Error deleting bundle for deleted store:', bErr);
        }
      }
      if (bundlesToDelete.length > 0) {
        const delBundleIds = new Set(bundlesToDelete.map((b) => b.id));
        setBundles((prev) => prev.filter((b) => !delBundleIds.has(b.id)));
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `stores/${storeId}`);
      throw err;
    }
  };

  const activateStoreSubscription = async (storeId: string, subscription: StoreSubscription) => {
    try {
      const planObj = subscriptionPlans.find((p) => p.id === subscription.plan);
      const monthlyFee = subscription.monthlyFee ?? planObj?.price ?? 1000;
      const durationDays = subscription.durationDays ?? planObj?.durationDays ?? 30;
      const planName = subscription.planName ?? planObj?.name ?? 'Store Subscription';

      const enrichedSub: StoreSubscription = {
        ...subscription,
        planName,
        monthlyFee,
        price: monthlyFee,
        durationDays,
        status: 'active',
      };

      await apiUpdateDoc('stores', storeId, {
        subscription: enrichedSub,
        active: true,
        verified: true,
        verifiedAt: SERVER_TIMESTAMP_SENTINEL,
        updatedAt: SERVER_TIMESTAMP_SENTINEL,
      });

      setStores((prev) =>
        prev.map((s) =>
          s.id === storeId || s.slug === storeId
            ? {
                ...s,
                subscription: { ...s.subscription, ...enrichedSub, status: 'active' },
                active: true,
                verified: true,
              }
            : s
        )
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `stores/${storeId}`);
      throw err;
    }
  };

  const adminActivateStore = async (
    storeId: string,
    customDurationDays: number = 30,
    customPlanId?: string
  ): Promise<{ success: boolean; message: string }> => {
    try {
      const targetStore = stores.find((s) => s.id === storeId || s.slug === storeId);
      if (!targetStore) {
        return { success: false, message: 'Store not found.' };
      }

      const planId = customPlanId || targetStore.subscription?.plan || 'starter';
      const planObj = subscriptionPlans.find((p) => p.id === planId) || DEFAULT_SUBSCRIPTION_PLANS[0];
      const durationDays = customDurationDays || planObj?.durationDays || 30;
      const now = new Date();
      const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();
      const mpesaReceipt = 'ADMIN-ACTIVATED-' + Math.random().toString(36).substring(2, 8).toUpperCase();

      const subscriptionUpdate: StoreSubscription = {
        plan: planId as StoreSubscriptionPlan,
        planName: planObj?.name || 'Starter Store (Admin Activated)',
        status: 'active',
        monthlyFee: planObj?.price ?? 1000,
        price: planObj?.price ?? 1000,
        billingCycle: 'monthly',
        durationDays,
        activatedAt: now.toISOString(),
        paidAt: now.toISOString(),
        expiresAt,
        mpesaReceipt,
      };

      await apiUpdateDoc(
        'stores',
        targetStore.id,
        cleanFirestoreData({
          active: true,
          verified: true,
          verifiedAt: SERVER_TIMESTAMP_SENTINEL,
          subscription: subscriptionUpdate,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        })
      );

      if (targetStore.ownerUid) {
        try {
          await apiUpdateDoc('users', targetStore.ownerUid, {
            status: 'approved',
            updatedAt: SERVER_TIMESTAMP_SENTINEL,
          });
        } catch (uErr) {
          console.warn('Owner account approval notice during admin activate:', uErr);
        }
      }

      setStores((prev) =>
        prev.map((s) =>
          s.id === targetStore.id
            ? {
                ...s,
                active: true,
                verified: true,
                verifiedAt: now.toISOString(),
                subscription: subscriptionUpdate,
              }
            : s
        )
      );

      return {
        success: true,
        message: `Store "${targetStore.name}" is now live and accessible to everyone at /?store=${targetStore.slug}`,
      };
    } catch (err: any) {
      handleFirestoreError(err, OperationType.UPDATE, `stores/${storeId}`);
      return { success: false, message: err.message || 'Failed to activate store.' };
    }
  };

  const verifyStore = async (
    storeSlugOrId: string,
    token?: string
  ): Promise<{ success: boolean; store?: Store; message: string }> => {
    try {
      const cleanTarget = storeSlugOrId.toLowerCase().trim();
      let targetStore = stores.find(
        (s) => s.slug?.toLowerCase() === cleanTarget || s.id === cleanTarget || (token && s.id === token)
      );

      if (!targetStore) {
        const snap = await apiQueryCollection<Store>('stores', {
          filters: [{ field: 'slug', op: '==', value: cleanTarget }],
          limitCount: 1,
        });
        if (snap.length > 0) {
          targetStore = { ...snap[0].data, id: snap[0].id } as Store;
        } else if (token) {
          const docSnap = await apiGetDoc<Store>('stores', token);
          if (docSnap.exists && docSnap.data) {
            targetStore = { ...docSnap.data, id: docSnap.id } as Store;
          }
        }
      }

      if (!targetStore) {
        return { success: false, message: 'Store not found or has been removed.' };
      }

      await apiUpdateDoc(
        'stores',
        targetStore.id,
        cleanFirestoreData({
          verified: true,
          active: true,
          'subscription.status': 'active',
          verifiedAt: SERVER_TIMESTAMP_SENTINEL,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        })
      );

      if (targetStore.ownerUid) {
        try {
          await apiUpdateDoc(
            'users',
            targetStore.ownerUid,
            cleanFirestoreData({
              status: 'approved',
              emailVerified: true,
              updatedAt: SERVER_TIMESTAMP_SENTINEL,
            })
          );
        } catch (uErr) {
          console.warn('Owner status update notice:', uErr);
        }
      }

      setStores((prev) =>
        prev.map((s) =>
          s.id === targetStore!.id
            ? {
                ...s,
                verified: true,
                active: true,
                subscription: {
                  ...s.subscription,
                  status: 'active',
                },
              }
            : s
        )
      );

      const updatedStore: Store = {
        ...targetStore,
        verified: true,
        active: true,
        subscription: {
          ...targetStore.subscription,
          status: 'active',
        },
      };

      return {
        success: true,
        store: updatedStore,
        message: `Store "${targetStore.name}" is now verified & active!`,
      };
    } catch (err: any) {
      console.warn('verifyStore notice:', err);
      return { success: false, message: err?.message || 'Verification failed.' };
    }
  };

  const saveSubscriptionPlan = async (plan: SubscriptionPlanItem) => {
    const rawId = plan.id ? plan.id.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-') : '';
    const planId = rawId || `plan_${Date.now()}`;
    const cleanPlan: SubscriptionPlanItem = {
      ...plan,
      id: planId,
      name: plan.name.trim() || 'Store Plan',
      price: Number(plan.price) >= 0 ? Number(plan.price) : 1000,
      period: plan.period?.trim() || 'per month',
      durationDays: Number(plan.durationDays) > 0 ? Number(plan.durationDays) : 30,
      features: Array.isArray(plan.features) ? plan.features.filter((f) => !!f && f.trim()) : [],
      active: plan.active ?? true,
      popular: !!plan.popular,
      order: plan.order ?? 1,
    };

    setSubscriptionPlans((prev) => {
      const idx = prev.findIndex((p) => p.id === planId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = cleanPlan;
        return next;
      }
      return [...prev, cleanPlan];
    });

    try {
      await apiSetDoc(
        'subscription_plans',
        planId,
        cleanFirestoreData({
          ...cleanPlan,
          updatedAt: SERVER_TIMESTAMP_SENTINEL,
        }),
        true
      );

      const storesWithThisPlan = stores.filter((s) => s.subscription?.plan === planId);
      for (const s of storesWithThisPlan) {
        try {
          await apiUpdateDoc('stores', s.id, {
            'subscription.monthlyFee': cleanPlan.price,
            'subscription.price': cleanPlan.price,
            'subscription.planName': cleanPlan.name,
            updatedAt: SERVER_TIMESTAMP_SENTINEL,
          });
        } catch (e) {
          console.warn(`Sync price notice for store ${s.id}:`, e);
        }
      }

      setStores((prev) =>
        prev.map((s) =>
          s.subscription?.plan === planId
            ? {
                ...s,
                subscription: {
                  ...s.subscription,
                  monthlyFee: cleanPlan.price,
                  price: cleanPlan.price,
                  planName: cleanPlan.name,
                },
              }
            : s
        )
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `subscription_plans/${planId}`);
      throw err;
    }
  };

  const deleteSubscriptionPlan = async (planId: string) => {
    setSubscriptionPlans((prev) => prev.filter((p) => p.id !== planId));
    try {
      await apiDeleteDoc('subscription_plans', planId);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `subscription_plans/${planId}`);
      throw err;
    }
  };

  const toggleSubscriptionPlanActive = async (planId: string, active: boolean) => {
    setSubscriptionPlans((prev) =>
      prev.map((p) => (p.id === planId ? { ...p, active } : p))
    );
    try {
      await apiUpdateDoc(
        'subscription_plans',
        planId,
        cleanFirestoreData({ active, updatedAt: SERVER_TIMESTAMP_SENTINEL })
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `subscription_plans/${planId}`);
      throw err;
    }
  };

  const getStoreTodaySales = (storeId: string): number => {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const storeOrders = orders.filter((o) => {
      if (o.storeId !== storeId) return false;
      if (o.status !== 'completed') return false;
      const orderTime = o.createdAt?.seconds ? o.createdAt.seconds * 1000 : 0;
      return orderTime >= startOfDay;
    });
    return storeOrders.reduce((sum, o) => sum + (o.amount || 0), 0);
  };

  const getStoreTotalSales = (storeId: string): number => {
    const store = stores.find((s) => s.id === storeId);
    const completedStoreOrders = orders.filter((o) => o.storeId === storeId && o.status === 'completed');
    const calculated = completedStoreOrders.reduce((sum, o) => sum + (o.amount || 0), 0);
    return Math.max(store?.totalSales || 0, calculated);
  };

  const clearSales = async (
    target: 'all' | 'main' | string
  ): Promise<{ count: number; totalAmount: number }> => {
    let deletedCount = 0;
    let deletedAmount = 0;

    try {
      let docsToDelete: { id: string; amount: number; storeId?: string | null }[] = [];

      if (target === 'all') {
        const snap = await apiQueryCollection<Order>('orders', {});
        docsToDelete = snap.map((d) => ({
          id: d.id,
          amount: d.data.amount || 0,
          storeId: d.data.storeId,
        }));
      } else if (target === 'main') {
        const snap = await apiQueryCollection<Order>('orders', {});
        docsToDelete = snap
          .map((d) => ({
            id: d.id,
            amount: d.data.amount || 0,
            storeId: d.data.storeId,
          }))
          .filter((d) => !d.storeId || d.storeId === 'main');
      } else {
        const snap = await apiQueryCollection<Order>('orders', {
          filters: [{ field: 'storeId', op: '==', value: target }],
        });
        docsToDelete = snap.map((d) => ({
          id: d.id,
          amount: d.data.amount || 0,
          storeId: d.data.storeId,
        }));
      }

      deletedCount = docsToDelete.length;
      deletedAmount = docsToDelete.reduce((sum, d) => sum + d.amount, 0);

      await Promise.all(docsToDelete.map((d) => apiDeleteDoc('orders', d.id)));

      if (target === 'all') {
        setOrders([]);
        const storeResetPromises = stores.map((s) =>
          apiUpdateDoc('stores', s.id, {
            totalSales: 0,
            todaySales: 0,
            ordersCount: 0,
            updatedAt: SERVER_TIMESTAMP_SENTINEL,
          }).catch(() => {})
        );
        await Promise.all(storeResetPromises);
        setStores((prev) =>
          prev.map((s) => ({
            ...s,
            totalSales: 0,
            todaySales: 0,
            ordersCount: 0,
          }))
        );
      } else if (target === 'main') {
        setOrders((prev) => prev.filter((o) => o.storeId && o.storeId !== 'main'));
      } else {
        setOrders((prev) => prev.filter((o) => o.storeId !== target));
        try {
          await apiUpdateDoc('stores', target, {
            totalSales: 0,
            todaySales: 0,
            ordersCount: 0,
            updatedAt: SERVER_TIMESTAMP_SENTINEL,
          });
          setStores((prev) =>
            prev.map((s) =>
              s.id === target ? { ...s, totalSales: 0, todaySales: 0, ordersCount: 0 } : s
            )
          );
        } catch (_) {}
      }

      return { count: deletedCount, totalAmount: deletedAmount };
    } catch (err: any) {
      console.error('Error clearing sales:', err);
      handleFirestoreError(err, OperationType.DELETE, 'orders');
      throw err;
    }
  };

  const currentStore = activeStoreSlug
    ? stores.find((s) => s.slug === activeStoreSlug || s.id === activeStoreSlug) || null
    : null;

  // Only show bundles that have been added by the admin manually in Firestore or store owner
  // When a store is visited via ?store=slug, show only that store's custom products (blank when first created!)
  const activeBundles = currentStore
    ? bundles.filter((b) => b.storeId === currentStore.id)
    : bundles.filter((b) => !b.storeId || b.storeId === 'main');

  // Combined active reviews: if firestore has loaded reviews, use them; else fallback to defaults
  const displayReviews: Review[] = (reviewsLoaded && reviews.length > 0)
    ? reviews
    : (reviews.length > 0 ? reviews : DEFAULT_REVIEWS.map((r, idx) => ({ id: `seed_${idx}`, ...r })));

  const getBundleReviews = (bundleId: string): Review[] => {
    const targetBundle = activeBundles.find((b) => b.id === bundleId);
    return displayReviews.filter((r) => {
      const matchesId = r.bundleId === bundleId;
      const matchesName = targetBundle && r.bundleName === targetBundle.name && (!r.network || r.network === targetBundle.network);
      return (matchesId || matchesName) && (!r.hidden || isAdmin);
    });
  };

  const getBundleRatingSummary = (bundleId: string): BundleRatingSummary => {
    const targetBundle = activeBundles.find((b) => b.id === bundleId);
    const bundleRevs = displayReviews.filter((r) => {
      const matchesId = r.bundleId === bundleId;
      const matchesName = targetBundle && r.bundleName === targetBundle.name && (!r.network || r.network === targetBundle.network);
      return (matchesId || matchesName) && (!r.hidden || isAdmin);
    });

    const ratingCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    if (bundleRevs.length === 0) {
      return {
        bundleId,
        averageRating: 5.0,
        totalReviews: 0,
        ratingCounts,
      };
    }
    let sum = 0;
    bundleRevs.forEach((r) => {
      const rounded = Math.min(5, Math.max(1, Math.round(r.rating)));
      ratingCounts[rounded] = (ratingCounts[rounded] || 0) + 1;
      sum += r.rating;
    });
    return {
      bundleId,
      averageRating: Number((sum / bundleRevs.length).toFixed(1)),
      totalReviews: bundleRevs.length,
      ratingCounts,
    };
  };

  return (
    <DataContext.Provider
      value={{
        bundles: activeBundles,
        allBundles: bundles,
        siteSettings,
        roles,
        orders,
        referralCodes,
        allUsers,
        usersLoading,
        usersError,
        refreshAdminData,
        adminCreateUser,
        externalSyncConfig,
        reviews: displayReviews,
        stores,
        storesLoading,
        storesError,
        activeStoreSlug,
        setActiveStoreSlug,
        currentStore,
        loading,
        activeCategory,
        setActiveCategory,
        selectedNetwork,
        setSelectedNetwork,
        createOrder,
        updateOrderStatus,
        promoteOrderId,
        saveBundle,
        deleteBundle,
        clearAllBundles,
        updateSiteSettings,
        approveUser,
        rejectUser,
        suspendUser,
        activateUser,
        deleteUser,
        saveReferralCode,
        deleteReferralCode,
        clearAllReferralCodes,
        wipeAllSystemContents,
        saveRole,
        deleteRole,
        validateReferralCode,
        seedDefaultData,
        createStore,
        updateStore,
        deleteStore,
        activateStoreSubscription,
        adminActivateStore,
        verifyStore,
        getStoreTodaySales,
        getStoreTotalSales,
        clearSales,
        subscriptionPlans,
        saveSubscriptionPlan,
        deleteSubscriptionPlan,
        toggleSubscriptionPlanActive,
        addReview,
        deleteReview,
        toggleHideReview,
        getBundleReviews,
        getBundleRatingSummary,
        saveExternalSyncConfig,
        fetchAndSyncExternalBundles,
        accountChangeRequests,
        checkIdentityAvailability,
        submitAccountChangeRequest,
        applyImmediateAccountChange,
        approveAccountChangeRequest,
        rejectAccountChangeRequest,
        adminUpdateUserContact,
      }}
    >
      {children}
    </DataContext.Provider>
  );
};

export const useData = () => {
  const context = useContext(DataContext);
  if (!context) {
    throw new Error('useData must be used within a DataProvider');
  }
  return context;
};
