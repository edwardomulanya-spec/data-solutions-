import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  User,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  sendEmailVerification,
  updateEmail,
  updatePassword,
  verifyBeforeUpdateEmail,
  EmailAuthProvider,
  reauthenticateWithCredential,
  reauthenticateWithPopup
} from 'firebase/auth';
import { auth, googleProvider, handleFirestoreError, OperationType, cleanFirestoreData } from '../lib/firebase';
import {
  apiDeleteDoc,
  apiFetchMySession,
  apiGetDoc,
  apiLoginWithSqliteFallback,
  apiQueryCollection,
  apiSetDoc,
  apiSyncCurrentUser,
  apiValidatePasswordServer,
  apiSendEmailOtp,
  apiVerifyEmailOtp,
  apiInitiateLoginOtp,
  apiVerifyLoginOtp,
  apiResetPasswordWithOtp,
  apiCheckIdentityAvailability,
  apiRegisterSqliteUser,
  clearBackendSessionToken,
  getBackendSessionToken,
  setBackendSessionToken,
  SERVER_TIMESTAMP_SENTINEL,
} from '../lib/backendApi';
import { validateHarshPassword } from '../lib/passwordPolicy';
import { UserProfile, PermissionMap, RoleDefinition, UserApprovalStatus } from '../types';
import { DEFAULT_ROLES } from '../lib/initialData';
import { getAccountLookup, normalizeEmail, removeAccountLookup, resolveLoginEmailLookup, upsertAccountLookup } from '../lib/identityUtils';

const SUPER_ADMIN_EMAILS = ['omulanyaedward@gmail.com', 'edwardomulanya@gmail.com'];
const SUPER_ADMIN_UIDS = ['fgCRw7s42WVIbOQ7p2GnJTbrVHe2'];

export const isSuperAdminIdentity = (u: { uid?: string; email?: string | null } | null | undefined): boolean => {
  if (!u) return false;
  if (u.uid && SUPER_ADMIN_UIDS.includes(u.uid)) return true;
  if (u.email && SUPER_ADMIN_EMAILS.some((em) => em.toLowerCase() === u.email?.toLowerCase())) return true;
  return false;
};

interface AuthContextType {
  user: User | null;
  userProfile: UserProfile | null;
  loading: boolean;
  isAdmin: boolean;
  isApproved: boolean;
  isPending: boolean;
  isRejected: boolean;
  isSuspended: boolean;
  userPermissions: PermissionMap;
  hasPermission: (perm: keyof PermissionMap) => boolean;
  signInWithGoogle: () => Promise<User | null>;
  signInWithEmail: (email: string, pass: string) => Promise<User | undefined>;
  initiateEmailLogin: (
    email: string,
    pass: string
  ) => Promise<{
    challengeToken: string;
    maskedEmail: string;
    expiresInSeconds: number;
    senderEmail: string;
    message: string;
  }>;
  initiateGoogleLoginOtp: () => Promise<{
    challengeToken: string;
    maskedEmail: string;
    expiresInSeconds: number;
    senderEmail: string;
    message: string;
    email: string;
  } | null>;
  verifyLoginOtp: (challengeToken: string, code: string) => Promise<UserProfile>;
  cancelLoginOtp: () => Promise<void>;
  sendAuthOtp: (
    email: string,
    purpose: 'signup_verify' | 'password_reset',
    name?: string
  ) => Promise<{
    maskedEmail: string;
    expiresInSeconds: number;
    senderEmail: string;
    message: string;
  }>;
  verifySignupOtp: (email: string, code: string) => Promise<{ verificationToken: string; message: string }>;
  resetPasswordWithOtp: (
    email: string,
    code: string,
    newPassword: string
  ) => Promise<{ message: string }>;
  signUpWithEmail: (
    email: string,
    pass: string,
    name: string,
    accountIntent?: 'store_owner' | 'agent' | 'customer',
    storeId?: string | null,
    phone?: string | null,
    verificationToken?: string | null
  ) => Promise<User | undefined>;
  resetPassword: (email: string) => Promise<void>;
  resendConfirmationEmail: (email: string, pass?: string) => Promise<void>;
  activateStoreAccount: (uid: string) => Promise<void>;
  syncAuthCredentialEmail: (
    newEmail: string,
    currentPassword?: string
  ) => Promise<{ updatedInAuth: boolean; verificationSent?: boolean; authEmail: string }>;
  changeUserPassword: (
    currentPassword: string,
    newPassword: string
  ) => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const DEFAULT_PERMISSIONS: PermissionMap = {
  manage_bundles: false,
  manage_orders: false,
  approve_users: false,
  manage_site_content: false,
  manage_roles_permissions: false,
  view_analytics: false,
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [rolesMap, setRolesMap] = useState<Record<string, RoleDefinition>>({});
  const pendingProvisionPromiseRef = useRef<Promise<void> | null>(null);
  const pendingOtpGateRef = useRef<boolean>(false);
  const pendingLoginPasswordRef = useRef<string | null>(null);
  const activeUidRef = useRef<string | null>(null);

  const notifyAuthChanged = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('vidziko:auth-changed'));
    }
  };

  const runWithAuthProvisionLock = async <T,>(fn: () => Promise<T>): Promise<T> => {
    let releaseLock: () => void = () => {};
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    pendingProvisionPromiseRef.current = lockPromise;
    try {
      return await fn();
    } finally {
      releaseLock();
      if (pendingProvisionPromiseRef.current === lockPromise) {
        pendingProvisionPromiseRef.current = null;
      }
    }
  };

  const findStoreForIdentity = async (uid: string, cleanEmail: string): Promise<{ id: string; slug?: string; storeNumber?: string; name?: string } | null> => {
    try {
      const queries = [];
      if (uid) {
        queries.push(
          apiQueryCollection('stores', {
            filters: [{ field: 'ownerUid', op: '==', value: uid }],
            limitCount: 1,
          })
        );
      }
      if (cleanEmail) {
        queries.push(
          apiQueryCollection('stores', {
            filters: [{ field: 'ownerEmail', op: '==', value: cleanEmail }],
            limitCount: 1,
          })
        );
        queries.push(
          apiQueryCollection('stores', {
            filters: [{ field: 'contactEmail', op: '==', value: cleanEmail }],
            limitCount: 1,
          })
        );
      }
      if (queries.length === 0) return null;
      const snaps = await Promise.all(queries);
      for (const docs of snaps) {
        if (docs.length > 0) {
          return { id: docs[0].id, ...(docs[0].data as any) };
        }
      }
    } catch (_) {}
    return null;
  };

  const buildLocalSessionUser = (p: UserProfile, token: string): User => {
    return {
      uid: p.uid,
      email: p.email,
      displayName: p.displayName,
      photoURL: p.photoURL || null,
      emailVerified: true,
      providerData: [{ providerId: (p as any).authProvider || 'password' }],
      getIdToken: async () => getBackendSessionToken() || token,
    } as unknown as User;
  };

  const provisionFreshUserProfile = async (
    fbUser: User,
    opts: {
      email?: string | null;
      displayName?: string | null;
      accountIntent?: 'store_owner' | 'agent' | 'customer';
      storeId?: string | null;
      storeSlug?: string | null;
      storeNumber?: string | null;
      phone?: string | null;
      statusOverride?: UserApprovalStatus;
      password?: string;
    }
  ): Promise<UserProfile> => {
    const cleanEmail = normalizeEmail(opts.email || fbUser.email);
    const cleanAuthEmail = normalizeEmail(fbUser.email || cleanEmail);
    const isSuper = isSuperAdminIdentity({ uid: fbUser.uid, email: cleanEmail });
    const matchedStore = opts.storeId ? null : await findStoreForIdentity(fbUser.uid, cleanEmail);
    const resolvedStoreId = opts.storeId || matchedStore?.id || null;
    const isStoreOwner = opts.accountIntent === 'store_owner' || Boolean(resolvedStoreId);

    try {
      await apiDeleteDoc('deleted_accounts', fbUser.uid);
    } catch (_) {}

    const initialStatus: UserApprovalStatus =
      opts.statusOverride || (isSuper || isStoreOwner ? 'approved' : 'approved');

    const resolvedDisplayName = (opts.displayName || fbUser.displayName || cleanEmail.split('@')[0] || 'User').trim();
    const profilePayload = cleanFirestoreData({
      uid: fbUser.uid,
      email: cleanEmail,
      authEmail: cleanAuthEmail || cleanEmail,
      phone: opts.phone?.trim() || null,
      displayName: resolvedDisplayName,
      photoURL: fbUser.photoURL || null,
      status: initialStatus,
      role: isSuper ? 'super_admin' : isStoreOwner ? 'store_owner' : 'user',
      accountIntent: isStoreOwner ? 'store_owner' : (opts.accountIntent || 'customer'),
      storeId: resolvedStoreId,
      storeSlug: opts.storeSlug || matchedStore?.slug || null,
      storeNumber: opts.storeNumber || matchedStore?.storeNumber || null,
      emailVerified: true,
      approvedAt: SERVER_TIMESTAMP_SENTINEL,
      createdAt: SERVER_TIMESTAMP_SENTINEL,
      updatedAt: SERVER_TIMESTAMP_SENTINEL,
      activationEmailSent: false,
    });

    try {
      await apiSetDoc('users', fbUser.uid, profilePayload, false);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `users/${fbUser.uid}`);
      throw err;
    }

    await upsertAccountLookup({
      uid: fbUser.uid,
      email: cleanEmail,
      authEmail: cleanAuthEmail || cleanEmail,
      phone: opts.phone?.trim() || null,
    });

    let resolvedProfile = profilePayload as UserProfile;
    try {
      const syncRes = await apiSyncCurrentUser({
        email: cleanEmail,
        displayName: resolvedDisplayName,
        phone: opts.phone?.trim() || null,
        accountIntent: isStoreOwner ? 'store_owner' : (opts.accountIntent || 'customer'),
        storeId: resolvedStoreId,
        storeSlug: opts.storeSlug || matchedStore?.slug || null,
        storeNumber: opts.storeNumber || matchedStore?.storeNumber || null,
        statusOverride: initialStatus,
        password: opts.password,
      });
      if (syncRes?.user) {
        resolvedProfile = syncRes.user;
      }
    } catch (syncErr) {
      console.warn('Immediate SQLite user & credential sync notice:', syncErr);
    }

    setUserProfile(resolvedProfile);
    return resolvedProfile;
  };

  // Sync roles map for permission evaluation via Backend -> Database
  useEffect(() => {
    let active = true;
    const loadRolesMap = async () => {
      try {
        const snap = await apiGetDoc<Record<string, RoleDefinition>>('site_settings', 'roles_map', false);
        if (!active) return;
        if (snap.exists && snap.data) {
          setRolesMap(snap.data);
        } else {
          const map: Record<string, RoleDefinition> = {};
          DEFAULT_ROLES.forEach((r) => {
            map[r.roleId] = r;
          });
          setRolesMap(map);
        }
      } catch {
        if (!active) return;
        const map: Record<string, RoleDefinition> = {};
        DEFAULT_ROLES.forEach((r) => {
          map[r.roleId] = r;
        });
        setRolesMap(map);
      }
    };
    loadRolesMap();
    const interval = setInterval(loadRolesMap, 30000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let profileTimer: ReturnType<typeof setInterval> | null = null;
    let isDisposed = false;

    const clearProfileTimer = () => {
      if (profileTimer) {
        clearInterval(profileTimer);
        profileTimer = null;
      }
    };

    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      clearProfileTimer();

      // While user is completing 6-digit Login OTP card verification, do not release dashboard session yet
      if (pendingOtpGateRef.current) {
        return;
      }

      if (pendingProvisionPromiseRef.current) {
        try {
          await pendingProvisionPromiseRef.current;
        } catch (_) {}
        if (!currentUser || !auth.currentUser || auth.currentUser.uid !== currentUser.uid) {
          if (!auth.currentUser && !getBackendSessionToken()) {
            activeUidRef.current = null;
            setUser(null);
            setUserProfile(null);
            setLoading(false);
          }
          return;
        }
      }

      // If Firebase Auth emits null due to quota limits/token failure, fall back to verified SQLite session token
      if (!currentUser) {
        const storedToken = getBackendSessionToken();
        if (storedToken) {
          try {
            const sessionRes = await apiFetchMySession();
            if (isDisposed) return;
            if (sessionRes?.user) {
              const p = sessionRes.user;
              activeUidRef.current = p.uid;
              setUser(buildLocalSessionUser(p, storedToken));
              setUserProfile(p);
              setLoading(false);
              notifyAuthChanged();
              profileTimer = setInterval(async () => {
                if (isDisposed || auth.currentUser || !getBackendSessionToken()) return;
                try {
                  const snap = await apiGetDoc<UserProfile>('users', p.uid);
                  if (!isDisposed && snap.exists && snap.data) setUserProfile(snap.data);
                } catch {}
              }, 20000);
              return;
            }
          } catch (sessErr: any) {
            if (sessErr?.status === 401 || sessErr?.status === 403 || sessErr?.code === 'ACCOUNT_DELETED') {
              clearBackendSessionToken();
            }
          }
        }
        activeUidRef.current = null;
        setUser(null);
        setUserProfile(null);
        setLoading(false);
        return;
      }

      activeUidRef.current = currentUser.uid;
      setUser(currentUser);
      notifyAuthChanged();

      try {
        const isSuperAdmin = isSuperAdminIdentity(currentUser);

        if (isSuperAdmin) {
          let existingProfileEmail = '';
          try {
            const adminSnap = await apiGetDoc<UserProfile>('users', currentUser.uid);
            if (adminSnap.exists && adminSnap.data) {
              existingProfileEmail = normalizeEmail(adminSnap.data.email);
            }
            if (!adminSnap.exists || adminSnap.data?.status !== 'approved' || adminSnap.data?.role !== 'super_admin') {
              await apiSetDoc(
                'users',
                currentUser.uid,
                {
                  uid: currentUser.uid,
                  email: existingProfileEmail || currentUser.email || 'omulanyaedward@gmail.com',
                  authEmail: adminSnap.data?.authEmail || currentUser.email || 'omulanyaedward@gmail.com',
                  displayName: currentUser.displayName || 'Vidziko Super Admin',
                  photoURL: currentUser.photoURL || null,
                  status: 'approved',
                  role: 'super_admin',
                  approvedAt: SERVER_TIMESTAMP_SENTINEL,
                  createdAt: SERVER_TIMESTAMP_SENTINEL,
                },
                true
              );
            }
          } catch (adminUserErr) {
            console.warn('Super admin user doc sync notice:', adminUserErr);
          }

          try {
            const admDocSnap = await apiGetDoc<{ email?: string }>('admins', currentUser.uid);
            const resolvedAdminEmail = existingProfileEmail || normalizeEmail(admDocSnap.data?.email) || currentUser.email || 'omulanyaedward@gmail.com';
            await apiSetDoc(
              'admins',
              currentUser.uid,
              {
                uid: currentUser.uid,
                email: resolvedAdminEmail,
                role: 'super_admin',
                updatedAt: SERVER_TIMESTAMP_SENTINEL,
              },
              true
            );
          } catch (e) {
            console.warn('Admin doc creation notice:', e);
          }

          try {
            await apiSyncCurrentUser({
              email: currentUser.email,
              displayName: currentUser.displayName,
            });
          } catch (_) {}
        } else {
          try {
            const syncRes = await apiSyncCurrentUser({
              email: currentUser.email,
              displayName: currentUser.displayName,
            });
            if (syncRes?.user && !isDisposed && activeUidRef.current === currentUser.uid) {
              setUserProfile(syncRes.user);
              upsertAccountLookup({
                uid: syncRes.user.uid || currentUser.uid,
                email: syncRes.user.email,
                authEmail: syncRes.user.authEmail || currentUser.email,
                phone: syncRes.user.phone || null,
              }).catch(() => {});
            }
          } catch (regUserErr: any) {
            if (regUserErr?.status === 403 || regUserErr?.code === 'ACCOUNT_DELETED') {
              clearBackendSessionToken();
              await signOut(auth);
              activeUidRef.current = null;
              setUser(null);
              setUserProfile(null);
              setLoading(false);
              return;
            }
            console.warn('Regular user SQLite sync notice:', regUserErr);
          }
        }

        const syncProfileFromBackend = async () => {
          if (isDisposed || activeUidRef.current !== currentUser.uid) return;
          try {
            const docSnap = await apiGetDoc<UserProfile>('users', currentUser.uid);
            if (isDisposed || activeUidRef.current !== currentUser.uid) return;
            if (docSnap.exists && docSnap.data) {
              const prof = docSnap.data;
              setUserProfile(prof);
              upsertAccountLookup({
                uid: prof.uid || currentUser.uid,
                email: prof.email,
                authEmail: prof.authEmail || currentUser.email,
                phone: prof.phone || null,
              }).catch(() => {});
            } else if (!isSuperAdmin) {
              const resync = await apiSyncCurrentUser({
                email: currentUser.email,
                displayName: currentUser.displayName,
              }).catch((err: any) => {
                if (err?.status === 403 || err?.code === 'ACCOUNT_DELETED') {
                  clearBackendSessionToken();
                  setUserProfile(null);
                  signOut(auth).catch(() => {});
                }
                return null;
              });
              if (resync?.user && !isDisposed) {
                setUserProfile(resync.user);
              }
            }
          } catch (err) {
            if (activeUidRef.current !== currentUser.uid) return;
            console.warn('Profile sync notice:', err);
          } finally {
            if (!isDisposed) setLoading(false);
          }
        };

        await syncProfileFromBackend();
        profileTimer = setInterval(syncProfileFromBackend, 15000);
      } catch (err) {
        console.error('Error synchronizing user session:', err);
        setLoading(false);
      }
    });

    return () => {
      isDisposed = true;
      clearProfileTimer();
      unsubscribe();
    };
  }, []);

  const refreshProfile = async () => {
    const activeUser = auth.currentUser || user;
    if (!activeUser) return;
    try {
      const snap = await apiGetDoc<UserProfile>('users', activeUser.uid);
      if (snap.exists && snap.data) {
        setUserProfile(snap.data);
        if (snap.data.email && (!user || user.email !== snap.data.email)) {
          setUser((prev) =>
            prev ? ({ ...prev, email: snap.data!.email, displayName: snap.data!.displayName || prev.displayName } as User) : prev
          );
        }
      }
    } catch (e) {
      handleFirestoreError(e, OperationType.GET, `users/${activeUser.uid}`);
    }
  };

  const signInWithGoogle = async () => {
    try {
      return await runWithAuthProvisionLock(async () => {
        const result = await signInWithPopup(auth, googleProvider);
        if (result.user) {
          const cleanGoogleEmail = normalizeEmail(result.user.email);
          const lookup = cleanGoogleEmail ? await getAccountLookup('email', cleanGoogleEmail) : null;
          if (lookup && lookup.active === false) {
            await signOut(auth);
            throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
          }

          const isSuper = isSuperAdminIdentity(result.user);
          const [userSnap, delSnap] = await Promise.all([
            apiGetDoc<UserProfile>('users', result.user.uid),
            apiGetDoc('deleted_accounts', result.user.uid),
          ]);

          if (userSnap.exists && userSnap.data && !delSnap.exists) {
            const uData = userSnap.data;
            const dbActiveEmail = normalizeEmail(uData.email);
            if (dbActiveEmail && cleanGoogleEmail && dbActiveEmail !== cleanGoogleEmail) {
              await removeAccountLookup('email', cleanGoogleEmail);
              await signOut(auth);
              throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
            }
          }

          if (!isSuper) {
            if (!userSnap.exists || delSnap.exists) {
              if (cleanGoogleEmail && lookup && lookup.active !== false && lookup.uid !== result.user.uid) {
                await signOut(auth);
                throw new Error('This email address is already registered to another active account.');
              }
              await provisionFreshUserProfile(result.user, {
                email: cleanGoogleEmail,
                displayName: result.user.displayName,
                accountIntent: 'customer',
              });
            } else if (userSnap.data) {
              const uData = userSnap.data;
              const matchedStore =
                uData.role !== 'super_admin' && (!uData.storeId || !uData.storeSlug)
                  ? await findStoreForIdentity(result.user.uid, uData.email || cleanGoogleEmail)
                  : null;
              if (uData.status === 'pending_activation' || matchedStore) {
                await apiSetDoc(
                  'users',
                  result.user.uid,
                  cleanFirestoreData({
                    status: 'approved',
                    ...(matchedStore
                      ? {
                          role: 'store_owner',
                          accountIntent: 'store_owner',
                          storeId: matchedStore.id,
                          storeSlug: matchedStore.slug || null,
                          storeNumber: matchedStore.storeNumber || null,
                        }
                      : {}),
                    approvedAt: SERVER_TIMESTAMP_SENTINEL,
                    updatedAt: SERVER_TIMESTAMP_SENTINEL,
                  }),
                  true
                );
              }
              await upsertAccountLookup({
                uid: result.user.uid,
                email: uData.email || cleanGoogleEmail,
                authEmail: uData.authEmail || cleanGoogleEmail,
                phone: uData.phone || null,
              });
            }
          }
          await apiSyncCurrentUser({
            email: cleanGoogleEmail,
            displayName: result.user.displayName,
          }).catch(() => {});
        }
        return result.user;
      });
    } catch (err: any) {
      if (
        err?.code === 'auth/popup-closed-by-user' ||
        err?.code === 'auth/cancelled-popup-request'
      ) {
        return null;
      }
      if (err?.code === 'auth/popup-blocked') {
        throw new Error('The Google sign-in popup was blocked by your browser. Please allow popups and try again.');
      }
      if (
        err?.code === 'auth/unauthorized-domain' ||
        String(err?.message || '').toLowerCase().includes('unauthorized-domain')
      ) {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        throw new Error(
          `UNAUTHORIZED_DOMAIN: "${host}" is not authorized for sign-in yet. Add "${host}" under Authentication → Settings → Authorized domains, or sign in with email and password.`
        );
      }
      throw err;
    }
  };

  const signInWithEmail = async (email: string, pass: string): Promise<User | undefined> => {
    const cleanInput = normalizeEmail(email);
    try {
      return await runWithAuthProvisionLock(async () => {
        // Resolve updated login email (if changed) & immediately reject previous replaced emails
        const resolved = await resolveLoginEmailLookup(cleanInput);
        if (resolved.active === false || resolved.replaced) {
          throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
        }

        const authTargetEmail = resolved.authEmail || cleanInput;
        let cred;
        try {
          cred = await signInWithEmailAndPassword(auth, authTargetEmail, pass);
        } catch (fbErr: any) {
          const fbCode = String(fbErr?.code || '');
          const canUseSqliteFallback =
            fbCode === 'auth/quota-exceeded' ||
            fbCode === 'auth/too-many-requests' ||
            fbCode === 'auth/network-request-failed' ||
            fbCode === 'auth/internal-error' ||
            fbCode === 'auth/unauthorized-domain' ||
            fbCode === 'auth/operation-not-allowed' ||
            fbCode === 'auth/user-not-found' ||
            fbCode === 'auth/invalid-credential' ||
            fbCode === 'auth/wrong-password';

          if (!canUseSqliteFallback) {
            throw fbErr;
          }

          try {
            const sqliteLogin = await apiLoginWithSqliteFallback(cleanInput, pass, fbCode);
            if (sqliteLogin?.user && sqliteLogin?.sessionToken) {
              const localUser = buildLocalSessionUser(sqliteLogin.user, sqliteLogin.sessionToken);
              activeUidRef.current = sqliteLogin.user.uid;
              setUser(localUser);
              setUserProfile(sqliteLogin.user);
              setLoading(false);
              return localUser;
            }
          } catch (sqliteErr: any) {
            const sCode = String(sqliteErr?.code || '');
            const sMsg = String(sqliteErr?.message || '');
            if (
              sCode === 'EMAIL_OVERWRITTEN' ||
              sMsg.includes('EMAIL_OVERWRITTEN') ||
              sCode === 'ACCOUNT_DELETED' ||
              sCode === 'ACCOUNT_SUSPENDED' ||
              sCode === 'ACCOUNT_REJECTED' ||
              sCode === 'USER_DISABLED' ||
              sCode === 'TOO_MANY_ATTEMPTS'
            ) {
              throw sqliteErr;
            }
            if (sCode === 'ACCOUNT_NOT_FOUND_OR_DELETED') {
              throw new Error('ACCOUNT_NOT_FOUND_OR_DELETED: No account exists for this email yet. Please create a new account.');
            }
            if (sCode === 'NO_SQLITE_CREDENTIAL' && fbCode === 'auth/unauthorized-domain') {
              throw fbErr;
            }
            if (sCode === 'INVALID_CREDENTIALS') {
              throw new Error('Invalid email or password. Please verify your credentials and try again.');
            }
          }
          throw fbErr;
        }

        const isSuper = isSuperAdminIdentity(cred.user);

        const [userSnap, delSnap] = await Promise.all([
          apiGetDoc<UserProfile>('users', cred.user.uid),
          apiGetDoc('deleted_accounts', cred.user.uid),
        ]);

        if (!userSnap.exists || delSnap.exists) {
          if (!isSuper) {
            const existingLookup = await getAccountLookup('email', cleanInput);
            if (existingLookup && existingLookup.active !== false && existingLookup.uid !== cred.user.uid) {
              await signOut(auth);
              throw new Error('This email address is currently in use by another active account.');
            }
            await provisionFreshUserProfile(cred.user, {
              email: cleanInput,
              displayName: cred.user.displayName,
              accountIntent: 'customer',
              password: pass,
            });
          } else {
            await apiSyncCurrentUser({
              email: cleanInput,
              displayName: cred.user.displayName,
              password: pass,
            }).catch(() => {});
          }
        } else if (userSnap.data) {
          const uData = userSnap.data;

          const dbActiveEmail = normalizeEmail(uData.email);
          if (dbActiveEmail && dbActiveEmail !== cleanInput) {
            await removeAccountLookup('email', cleanInput);
            await signOut(auth);
            throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
          }

          let finalAuthEmail = normalizeEmail(uData.authEmail || cred.user.email || authTargetEmail);
          if (dbActiveEmail && dbActiveEmail === cleanInput && normalizeEmail(cred.user.email) !== cleanInput) {
            try {
              const previousFbEmail = normalizeEmail(cred.user.email);
              await updateEmail(cred.user, cleanInput);
              finalAuthEmail = cleanInput;
              await apiSetDoc(
                'users',
                cred.user.uid,
                cleanFirestoreData({
                  authEmail: cleanInput,
                  updatedAt: SERVER_TIMESTAMP_SENTINEL,
                }),
                true
              );
              if (previousFbEmail && previousFbEmail !== cleanInput) {
                await removeAccountLookup('email', previousFbEmail);
              }
            } catch (authUpgradeErr) {
              console.warn('Auth credential email sync notice:', authUpgradeErr);
            }
          }

          if (!isSuper) {
            const matchedStore =
              uData.role !== 'super_admin' && (!uData.storeId || !uData.storeSlug)
                ? await findStoreForIdentity(cred.user.uid, cleanInput)
                : null;
            if (uData.status === 'pending_activation' || matchedStore) {
              await apiSetDoc(
                'users',
                cred.user.uid,
                cleanFirestoreData({
                  status: 'approved',
                  ...(matchedStore
                    ? {
                        role: 'store_owner',
                        accountIntent: 'store_owner',
                        storeId: matchedStore.id,
                        storeSlug: matchedStore.slug || null,
                        storeNumber: matchedStore.storeNumber || null,
                      }
                    : {}),
                  approvedAt: SERVER_TIMESTAMP_SENTINEL,
                  updatedAt: SERVER_TIMESTAMP_SENTINEL,
                }),
                true
              );
            }
          }

          await upsertAccountLookup({
            uid: cred.user.uid,
            email: uData.email || cleanInput,
            authEmail: finalAuthEmail,
            phone: uData.phone || null,
          });

          // Immediately save user profile + salted password verifier into SQLite so future logins work even if Firebase quota/network fails
          const syncRes = await apiSyncCurrentUser({
            email: uData.email || cleanInput,
            displayName: uData.displayName || cred.user.displayName,
            phone: uData.phone || null,
            password: pass,
          }).catch(() => null);
          if (syncRes?.user) {
            setUserProfile(syncRes.user);
          }
        }

        return cred.user;
      });
    } catch (err: any) {
      const code = err?.code || '';
      const msg = String(err?.message || err);

      if (msg.includes('EMAIL_OVERWRITTEN')) {
        throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account. Please log in using your updated email address.');
      }
      if (msg.includes('currently in use by another active account')) {
        throw err;
      }

      if (
        code === 'auth/user-not-found' ||
        msg.includes('user-not-found')
      ) {
        throw new Error('ACCOUNT_NOT_FOUND_OR_DELETED: No account exists for this email yet. Please create a new account.');
      }
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        msg.includes('invalid-credential') ||
        msg.includes('invalid credential')
      ) {
        throw new Error('Invalid email or password. Please verify your credentials and try again.');
      }
      if (code === 'auth/invalid-email' || msg.includes('invalid-email')) {
        throw new Error('Please enter a valid email address.');
      }
      if (code === 'auth/user-disabled' || msg.includes('user-disabled')) {
        throw new Error('This account has been disabled. Please contact customer support.');
      }
      if (code === 'auth/too-many-requests' || msg.includes('too-many-requests')) {
        throw new Error('Too many login attempts. Please wait a moment and try again.');
      }
      if (code === 'auth/unauthorized-domain' || msg.includes('unauthorized-domain')) {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        throw new Error(
          `UNAUTHORIZED_DOMAIN: "${host}" is not authorized for sign-in yet. Add "${host}" under Authentication → Settings → Authorized domains.`
        );
      }
      const sanitized = msg
        .replace(/FirebaseError:\s*/gi, '')
        .replace(/Firebase:\s*/gi, '')
        .replace(/Error\s*\(auth\/[a-zA-Z0-9-]+\)\.?/gi, '')
        .replace(/firebase/gi, 'system')
        .replace(/firestore/gi, 'database')
        .trim();
      throw new Error(sanitized || 'Invalid credentials. Please verify your email and password.');
    }
  };

  const signUpWithEmail = async (
    email: string,
    pass: string,
    name: string,
    accountIntent?: 'store_owner' | 'agent' | 'customer',
    storeId?: string | null,
    phone?: string | null,
    verificationToken?: string | null
  ) => {
    const cleanEmail = normalizeEmail(email);
    const cleanPhone = phone?.trim() || null;

    try {
      return await runWithAuthProvisionLock(async () => {
        const preResolved = await resolveLoginEmailLookup(cleanEmail);
        if (preResolved.active === false || preResolved.replaced) {
          throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
        }

        const signInExistingWithTarget = async (authTargetEmail: string) => {
          const matchedStore = await findStoreForIdentity('', cleanEmail);

          let signInCred;
          try {
            signInCred = await signInWithEmailAndPassword(auth, authTargetEmail, pass);
          } catch (signInErr: any) {
            const sCode = signInErr?.code || '';
            const sMsg = String(signInErr?.message || signInErr);
            if (
              sCode === 'auth/invalid-credential' ||
              sCode === 'auth/wrong-password' ||
              sMsg.includes('invalid-credential') ||
              sMsg.includes('wrong-password')
            ) {
              if (matchedStore) {
                throw new Error(
                  `EXISTING_STORE_WRONG_PASSWORD:${matchedStore.name || ''}:Store "${matchedStore.name || cleanEmail}" is registered to this email. Enter your store password, reset your password below, or sign in with Google to open your store.`
                );
              }
              throw new Error(
                'EXISTING_AUTH_PASSWORD_MISMATCH: This email already has an authentication credential with a different password. Enter your password, reset your password below, or sign in with Google to access your store.'
              );
            }
            throw signInErr;
          }

          const [existingUserSnap, delSnap] = await Promise.all([
            apiGetDoc<UserProfile>('users', signInCred.user.uid),
            apiGetDoc('deleted_accounts', signInCred.user.uid),
          ]);
          const existingData = existingUserSnap.exists && existingUserSnap.data ? existingUserSnap.data : null;

          const activeEmailMatches = !existingData || normalizeEmail(existingData.email) === cleanEmail;
          if (!activeEmailMatches) {
            await removeAccountLookup('email', cleanEmail);
            await signOut(auth);
            throw new Error('EMAIL_OVERWRITTEN: This login email was previously updated on your account. Please sign in using your updated email address.');
          }
          return { signInCred, existingUserSnap, delSnap, existingData, matchedStore, authTargetEmail };
        };

        if (preResolved.uid && preResolved.authEmail && preResolved.authEmail !== cleanEmail) {
          const { signInCred, existingData, matchedStore, authTargetEmail } = await signInExistingWithTarget(preResolved.authEmail);
          const resolvedStore = matchedStore || (await findStoreForIdentity(signInCred.user.uid, cleanEmail));
          await upsertAccountLookup({
            uid: signInCred.user.uid,
            email: existingData?.email || cleanEmail,
            authEmail: existingData?.authEmail || signInCred.user.email || authTargetEmail,
            phone: existingData?.phone || cleanPhone || null,
          });
            if (resolvedStore && existingData?.role !== 'super_admin' && (!existingData?.storeId || !existingData?.storeSlug)) {
            await apiSetDoc(
              'users',
              signInCred.user.uid,
              cleanFirestoreData({
                status: 'approved',
                role: 'store_owner',
                accountIntent: 'store_owner',
                storeId: resolvedStore.id,
                storeSlug: resolvedStore.slug || null,
                storeNumber: resolvedStore.storeNumber || null,
                approvedAt: SERVER_TIMESTAMP_SENTINEL,
                updatedAt: SERVER_TIMESTAMP_SENTINEL,
              }),
              true
            );
          }
          await apiSyncCurrentUser({
            email: existingData?.email || cleanEmail,
            displayName: existingData?.displayName || name,
            phone: existingData?.phone || cleanPhone || null,
            password: pass,
          }).catch(() => {});
          return signInCred.user;
        }

        // Enforce Harsh Password Security Policy (Client + Backend verification) for new account creation
        const localPassCheck = validateHarshPassword(pass);
        if (!localPassCheck.valid) {
          throw new Error(localPassCheck.error || 'Password does not meet harsh security requirements.');
        }
        try {
          const srvCheck = await apiValidatePasswordServer(pass);
          if (!srvCheck.valid) {
            throw new Error(srvCheck.error || 'Password failed server security validation.');
          }
        } catch (srvErr: any) {
          if (srvErr?.message && (srvErr.message.includes('Password') || srvErr.message.includes('security'))) {
            throw srvErr;
          }
        }

        try {
          const cred = await createUserWithEmailAndPassword(auth, cleanEmail, pass);
          if (cred.user) {
            sendEmailVerification(cred.user).catch(() => {});
            await provisionFreshUserProfile(cred.user, {
              email: cleanEmail,
              displayName: name || cleanEmail.split('@')[0],
              accountIntent: accountIntent || 'agent',
              storeId: storeId || null,
              phone: cleanPhone,
              password: pass,
              statusOverride:
                SUPER_ADMIN_EMAILS.some((em) => em.toLowerCase() === cleanEmail) || accountIntent === 'store_owner'
                  ? 'approved'
                  : 'pending',
            });
            return cred.user;
          }
          return undefined;
        } catch (createErr: any) {
          const cCode = createErr?.code || '';
          const cMsg = String(createErr?.message || createErr);
          if (cCode !== 'auth/email-already-in-use' && !cMsg.includes('email-already-in-use')) {
            throw createErr;
          }

          // If this email was deleted or replaced in SQLite (available in backend), register cleanly via OTP-verified SQLite signup
          if (verificationToken) {
            const availRes = await apiCheckIdentityAvailability({ email: cleanEmail }).catch(() => null);
            if (availRes?.emailAvailable) {
              const regRes = await apiRegisterSqliteUser({
                email: cleanEmail,
                password: pass,
                displayName: name || cleanEmail.split('@')[0],
                phone: cleanPhone,
                accountIntent: accountIntent || 'customer',
                verificationToken,
              });
              const localUser = buildLocalSessionUser(regRes.user, regRes.sessionToken);
              activeUidRef.current = regRes.user.uid;
              setUser(localUser);
              setUserProfile(regRes.user);
              setLoading(false);
              notifyAuthChanged();
              return localUser;
            }
          }

          const resolved = await resolveLoginEmailLookup(cleanEmail);
          if (resolved.active === false || resolved.replaced) {
            throw new Error('EMAIL_OVERWRITTEN: This login email was previously updated on your account. Please sign in using your updated email address.');
          }
          const { signInCred, existingUserSnap, delSnap, existingData, matchedStore, authTargetEmail } = await signInExistingWithTarget(
            resolved.authEmail || cleanEmail
          );

          if (!existingUserSnap.exists || delSnap.exists) {
            await provisionFreshUserProfile(signInCred.user, {
              email: cleanEmail,
              displayName: name || cleanEmail.split('@')[0],
              accountIntent: accountIntent || 'store_owner',
              storeId: storeId || matchedStore?.id || null,
              storeSlug: matchedStore?.slug || null,
              storeNumber: matchedStore?.storeNumber || null,
              phone: cleanPhone || null,
              password: pass,
              statusOverride: 'approved',
            });
            return signInCred.user;
          }

          const resolvedStore = matchedStore || (await findStoreForIdentity(signInCred.user.uid, cleanEmail));
          if (
            existingData?.status === 'pending_activation' ||
            (resolvedStore && existingData?.role !== 'super_admin' && (!existingData?.storeId || !existingData?.storeSlug))
          ) {
            await apiSetDoc(
              'users',
              signInCred.user.uid,
              cleanFirestoreData({
                status: 'approved',
                ...(resolvedStore && existingData?.role !== 'super_admin'
                  ? {
                      role: 'store_owner',
                      accountIntent: 'store_owner',
                      storeId: resolvedStore.id,
                      storeSlug: resolvedStore.slug || null,
                      storeNumber: resolvedStore.storeNumber || null,
                    }
                  : {}),
                approvedAt: SERVER_TIMESTAMP_SENTINEL,
                updatedAt: SERVER_TIMESTAMP_SENTINEL,
              }),
              true
            );
          }

          await upsertAccountLookup({
            uid: signInCred.user.uid,
            email: existingData?.email || cleanEmail,
            authEmail: existingData?.authEmail || signInCred.user.email || authTargetEmail,
            phone: existingData?.phone || cleanPhone || null,
          });
          await apiSyncCurrentUser({
            email: existingData?.email || cleanEmail,
            displayName: existingData?.displayName || name,
            phone: existingData?.phone || cleanPhone || null,
            password: pass,
          }).catch(() => {});
          return signInCred.user;
        }
      });
    } catch (err: any) {
      const code = err?.code || '';
      const msg = String(err?.message || err);
      if (
        msg.includes('EXISTING_AUTH_PASSWORD_MISMATCH') ||
        msg.includes('EXISTING_STORE_WRONG_PASSWORD') ||
        msg.includes('EMAIL_OVERWRITTEN')
      ) {
        throw err;
      }
      if (code === 'auth/email-already-in-use' || msg.includes('email-already-in-use')) {
        throw new Error('This email address is already registered. Please login or reset your password.');
      }
      if (code === 'auth/weak-password' || msg.includes('weak-password')) {
        throw new Error('Password is too weak. Please use at least 6 characters.');
      }
      if (code === 'auth/invalid-email' || msg.includes('invalid-email')) {
        throw new Error('Please enter a valid email address.');
      }
      if (code === 'auth/unauthorized-domain' || msg.includes('unauthorized-domain')) {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        throw new Error(
          `UNAUTHORIZED_DOMAIN: "${host}" is not authorized for sign-up yet. Add "${host}" under Authentication → Settings → Authorized domains.`
        );
      }
      const sanitized = msg
        .replace(/FirebaseError:\s*/gi, '')
        .replace(/Firebase:\s*/gi, '')
        .replace(/Error\s*\(auth\/[a-zA-Z0-9-]+\)\.?/gi, '')
        .replace(/firebase/gi, 'system')
        .replace(/firestore/gi, 'database')
        .trim();
      throw new Error(sanitized || 'Registration failed. Please check your details and try again.');
    }
  };

  const resendConfirmationEmail = async (targetEmail: string, targetPass?: string) => {
    const clean = targetEmail.trim();
    if (!clean) throw new Error('Please provide your registered email address.');
    try {
      if (auth.currentUser && auth.currentUser.email?.toLowerCase() === clean.toLowerCase()) {
        await sendEmailVerification(auth.currentUser);
        return;
      }
      if (targetPass) {
        await runWithAuthProvisionLock(async () => {
          const cred = await signInWithEmailAndPassword(auth, clean, targetPass);
          await sendEmailVerification(cred.user);
          await signOut(auth);
        });
      }
    } catch (err: any) {
      console.warn('Resend verification notice:', err);
      throw new Error('Could not resend confirmation email. Please check your credentials or try again later.');
    }
  };

  const activateStoreAccount = async (uid: string) => {
    try {
      await apiSetDoc(
        'users',
        uid,
        { status: 'approved', approvedAt: SERVER_TIMESTAMP_SENTINEL },
        true
      );
    } catch (err) {
      console.warn('Direct store account activation notice:', err);
    }
  };

  const syncAuthCredentialEmail = async (
    newEmail: string,
    currentPassword?: string
  ): Promise<{ updatedInAuth: boolean; verificationSent?: boolean; authEmail: string }> => {
    const currentUser = auth.currentUser;
    const cleanNewEmail = normalizeEmail(newEmail);
    if (!currentUser) {
      throw new Error('You must be signed in to update your authentication email.');
    }

    const currentFbEmail = normalizeEmail(currentUser.email);
    if (!cleanNewEmail || currentFbEmail === cleanNewEmail) {
      return { updatedInAuth: true, authEmail: cleanNewEmail || currentFbEmail };
    }

    const hasPasswordProvider = currentUser.providerData.some((p) => p.providerId === 'password');

    if (currentPassword && hasPasswordProvider && currentUser.email) {
      try {
        const cred = EmailAuthProvider.credential(currentUser.email, currentPassword);
        await reauthenticateWithCredential(currentUser, cred);
      } catch (reauthErr: any) {
        const rCode = reauthErr?.code || '';
        if (
          rCode === 'auth/wrong-password' ||
          rCode === 'auth/invalid-credential' ||
          String(reauthErr?.message || '').toLowerCase().includes('invalid-credential')
        ) {
          throw new Error('Incorrect current password. Please enter your current password to verify your email change.');
        }
        throw reauthErr;
      }
    }

    try {
      await updateEmail(currentUser, cleanNewEmail);
      return { updatedInAuth: true, authEmail: cleanNewEmail };
    } catch (updErr: any) {
      const code = updErr?.code || '';
      const msg = String(updErr?.message || updErr);

      if (code === 'auth/email-already-in-use' || msg.includes('email-already-in-use')) {
        throw new Error('This email address is already registered to another authentication account.');
      }

      if (code === 'auth/requires-recent-login' || msg.includes('requires-recent-login')) {
        if (!hasPasswordProvider) {
          try {
            await reauthenticateWithPopup(currentUser, googleProvider);
            await updateEmail(currentUser, cleanNewEmail);
            return { updatedInAuth: true, authEmail: cleanNewEmail };
          } catch (popErr: any) {
            if (popErr?.code === 'auth/operation-not-allowed') {
              try {
                await verifyBeforeUpdateEmail(currentUser, cleanNewEmail);
                return { updatedInAuth: false, verificationSent: true, authEmail: currentFbEmail };
              } catch (_) {}
            }
            console.warn('Google reauth notice:', popErr);
          }
        }
        return { updatedInAuth: false, authEmail: currentFbEmail };
      }

      if (code === 'auth/operation-not-allowed' || msg.includes('operation-not-allowed')) {
        let verificationSent = false;
        try {
          await verifyBeforeUpdateEmail(currentUser, cleanNewEmail);
          verificationSent = true;
        } catch (_) {}
        return { updatedInAuth: false, verificationSent, authEmail: currentFbEmail };
      }

      throw updErr;
    }
  };

  const resetPassword = async (targetEmail: string) => {
    const cleanEmail = normalizeEmail(targetEmail);
    if (!cleanEmail) throw new Error('Please enter a valid email address.');
    try {
      const resolved = await resolveLoginEmailLookup(cleanEmail);
      if (resolved.active === false || resolved.replaced) {
        throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please reset password using your updated email address.');
      }
      await sendPasswordResetEmail(auth, resolved.authEmail || cleanEmail);
    } catch (err: any) {
      const code = err?.code || '';
      const msg = String(err?.message || err);
      if (msg.includes('EMAIL_OVERWRITTEN')) {
        throw err;
      }
      if (code === 'auth/user-not-found' || msg.includes('user-not-found')) {
        throw new Error('No registered account was found with this email address.');
      }
      if (code === 'auth/invalid-email' || msg.includes('invalid-email')) {
        throw new Error('Please enter a valid email address.');
      }
      const sanitized = msg
        .replace(/FirebaseError:\s*/gi, '')
        .replace(/Firebase:\s*/gi, '')
        .replace(/Error\s*\(auth\/[a-zA-Z0-9-]+\)\.?/gi, '')
        .replace(/firebase/gi, 'system')
        .replace(/firestore/gi, 'database')
        .trim();
      throw new Error(sanitized || 'Unable to send password reset link. Please try again.');
    }
  };

  const changeUserPassword = async (currentPassword: string, newPassword: string) => {
    const activeUser = auth.currentUser;
    if (!activeUser) {
      throw new Error('You must be signed in to update your password.');
    }

    const localCheck = validateHarshPassword(newPassword);
    if (!localCheck.valid) {
      throw new Error(localCheck.error || 'New password does not meet security requirements.');
    }

    const srvCheck = await apiValidatePasswordServer(newPassword);
    if (!srvCheck.valid) {
      throw new Error(srvCheck.error || 'New password failed server security validation.');
    }

    const hasPasswordProvider = activeUser.providerData.some((p) => p.providerId === 'password');
    if (hasPasswordProvider && activeUser.email) {
      if (!currentPassword) {
        throw new Error('Please enter your current password to verify this security change.');
      }
      try {
        const cred = EmailAuthProvider.credential(activeUser.email, currentPassword);
        await reauthenticateWithCredential(activeUser, cred);
      } catch (reauthErr: any) {
        const rCode = reauthErr?.code || '';
        if (
          rCode === 'auth/wrong-password' ||
          rCode === 'auth/invalid-credential' ||
          String(reauthErr?.message || '').toLowerCase().includes('invalid-credential')
        ) {
          throw new Error('Current password is incorrect. Please check and try again.');
        }
        throw reauthErr;
      }
    }

    try {
      await updatePassword(activeUser, newPassword);
      await apiSyncCurrentUser({ password: newPassword }).catch(() => {});
    } catch (updErr: any) {
      if (updErr?.code === 'auth/requires-recent-login') {
        if (!hasPasswordProvider) {
          await reauthenticateWithPopup(activeUser, googleProvider);
          await updatePassword(activeUser, newPassword);
          await apiSyncCurrentUser({ password: newPassword }).catch(() => {});
          return;
        }
        throw new Error('Please verify your current password and try again.');
      }
      throw updErr;
    }
  };

  const initiateEmailLogin = async (email: string, pass: string) => {
    const cleanInput = normalizeEmail(email);
    if (!cleanInput || !pass) {
      throw new Error('Please enter both your email address and password.');
    }
    const resolved = await resolveLoginEmailLookup(cleanInput);
    if (resolved.active === false || resolved.replaced) {
      throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
    }

    pendingOtpGateRef.current = true;
    pendingLoginPasswordRef.current = pass;
    try {
      try {
        const initRes = await apiInitiateLoginOtp({ email: cleanInput, password: pass });
        return {
          challengeToken: initRes.challengeToken,
          maskedEmail: initRes.maskedEmail,
          expiresInSeconds: initRes.expiresInSeconds,
          senderEmail: initRes.senderEmail,
          message: initRes.message,
        };
      } catch (backendErr: any) {
        const code = String(backendErr?.code || '');
        const msg = String(backendErr?.message || '');
        if (
          code === 'EMAIL_OVERWRITTEN' ||
          code === 'ACCOUNT_DELETED' ||
          code === 'ACCOUNT_SUSPENDED' ||
          code === 'ACCOUNT_REJECTED' ||
          code === 'USER_DISABLED' ||
          code === 'TOO_MANY_ATTEMPTS' ||
          code === 'SMTP_NOT_CONFIGURED' ||
          msg.includes('EMAIL_OVERWRITTEN')
        ) {
          throw backendErr;
        }
        // Fallback: verify directly with Firebase Client SDK while pendingOtpGateRef blocks session release
        const authTargetEmail = resolved.authEmail || cleanInput;
        const cred = await signInWithEmailAndPassword(auth, authTargetEmail, pass);
        const fbToken = await cred.user.getIdToken();
        const initRes = await apiInitiateLoginOtp({ firebaseIdToken: fbToken });
        return {
          challengeToken: initRes.challengeToken,
          maskedEmail: initRes.maskedEmail,
          expiresInSeconds: initRes.expiresInSeconds,
          senderEmail: initRes.senderEmail,
          message: initRes.message,
        };
      }
    } catch (err: any) {
      pendingOtpGateRef.current = false;
      pendingLoginPasswordRef.current = null;
      await signOut(auth).catch(() => {});
      throw err;
    }
  };

  const initiateGoogleLoginOtp = async () => {
    pendingOtpGateRef.current = true;
    pendingLoginPasswordRef.current = null;
    try {
      const result = await signInWithPopup(auth, googleProvider);
      if (!result?.user) {
        pendingOtpGateRef.current = false;
        return null;
      }
      const cleanGoogleEmail = normalizeEmail(result.user.email);
      const lookup = cleanGoogleEmail ? await getAccountLookup('email', cleanGoogleEmail) : null;
      if (lookup && lookup.active === false) {
        await signOut(auth).catch(() => {});
        pendingOtpGateRef.current = false;
        throw new Error('EMAIL_OVERWRITTEN: This email address has been replaced on your account and is no longer accepted. Please log in using your updated email address.');
      }

      const fbToken = await result.user.getIdToken();
      const initRes = await apiInitiateLoginOtp({ firebaseIdToken: fbToken });
      return {
        challengeToken: initRes.challengeToken,
        maskedEmail: initRes.maskedEmail,
        expiresInSeconds: initRes.expiresInSeconds,
        senderEmail: initRes.senderEmail,
        message: initRes.message,
        email: cleanGoogleEmail,
      };
    } catch (err: any) {
      pendingOtpGateRef.current = false;
      await signOut(auth).catch(() => {});
      if (
        err?.code === 'auth/popup-closed-by-user' ||
        err?.code === 'auth/cancelled-popup-request'
      ) {
        return null;
      }
      if (err?.code === 'auth/popup-blocked') {
        throw new Error('The Google sign-in popup was blocked by your browser. Please allow popups and try again.');
      }
      if (
        err?.code === 'auth/unauthorized-domain' ||
        String(err?.message || '').toLowerCase().includes('unauthorized-domain')
      ) {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
        throw new Error(
          `UNAUTHORIZED_DOMAIN: "${host}" is not authorized for sign-in yet. Add "${host}" under Authentication → Settings → Authorized domains, or sign in with email and password.`
        );
      }
      throw err;
    }
  };

  const verifyLoginOtp = async (challengeToken: string, code: string): Promise<UserProfile> => {
    const res = await apiVerifyLoginOtp({ challengeToken, code });
    if (res?.sessionToken) {
      setBackendSessionToken(res.sessionToken);
    }
    const profile = res.user;
    const savedPass = pendingLoginPasswordRef.current;
    pendingLoginPasswordRef.current = null;
    pendingOtpGateRef.current = false;

    if (savedPass) {
      await apiSyncCurrentUser({
        email: profile.email,
        displayName: profile.displayName,
        phone: profile.phone || null,
        password: savedPass,
      }).catch(() => {});
    }

    activeUidRef.current = profile.uid;
    if (auth.currentUser && auth.currentUser.uid === profile.uid) {
      setUser(auth.currentUser);
    } else {
      setUser(buildLocalSessionUser(profile, res.sessionToken));
    }
    setUserProfile(profile);
    setLoading(false);
    notifyAuthChanged();
    return profile;
  };

  const cancelLoginOtp = async () => {
    pendingOtpGateRef.current = false;
    pendingLoginPasswordRef.current = null;
    await signOut(auth).catch(() => {});
  };

  const sendAuthOtp = async (
    targetEmail: string,
    purpose: 'signup_verify' | 'password_reset',
    displayName?: string
  ) => {
    const res = await apiSendEmailOtp({
      email: normalizeEmail(targetEmail),
      purpose,
      ...(displayName ? { name: displayName } : {}),
    });
    return {
      maskedEmail: res.maskedEmail,
      expiresInSeconds: res.expiresInSeconds,
      senderEmail: res.senderEmail,
      message: res.message,
    };
  };

  const verifySignupOtp = async (targetEmail: string, code: string) => {
    const res = await apiVerifyEmailOtp({
      email: normalizeEmail(targetEmail),
      purpose: 'signup_verify',
      code,
    });
    return {
      verificationToken: res.verificationToken,
      message: res.message,
    };
  };

  const resetPasswordWithOtp = async (targetEmail: string, code: string, newPassword: string) => {
    const res = await apiResetPasswordWithOtp({
      email: normalizeEmail(targetEmail),
      code,
      newPassword,
    });
    return { message: res.message };
  };

  const logout = async () => {
    pendingOtpGateRef.current = false;
    pendingLoginPasswordRef.current = null;
    clearBackendSessionToken();
    activeUidRef.current = null;
    await signOut(auth).catch(() => {});
    setUser(null);
    setUserProfile(null);
    notifyAuthChanged();
  };

  // Determine computed permissions
  const roleName = userProfile?.role || 'user';
  const roleDef = rolesMap[roleName] || DEFAULT_ROLES.find((r) => r.roleId === roleName);
  const basePermissions = roleDef?.permissions || DEFAULT_PERMISSIONS;

  const isSuperAdmin =
    isSuperAdminIdentity(user) ||
    (userProfile?.uid ? SUPER_ADMIN_UIDS.includes(userProfile.uid) : false) ||
    userProfile?.role === 'super_admin';
  const isStoreOwner =
    !isSuperAdmin &&
    (userProfile?.role === 'store_owner' || userProfile?.accountIntent === 'store_owner');
  const isApproved = userProfile?.status === 'approved' || isSuperAdmin || isStoreOwner;
  const isPending = userProfile?.status === 'pending' && !isSuperAdmin && !isStoreOwner;
  const isRejected = userProfile?.status === 'rejected' && !isSuperAdmin;
  const isSuspended = userProfile?.status === 'suspended' && !isSuperAdmin;

  const userPermissions: PermissionMap = isSuperAdmin
    ? {
        manage_bundles: true,
        manage_orders: true,
        approve_users: true,
        manage_site_content: true,
        manage_roles_permissions: true,
        view_analytics: true,
      }
    : {
        ...basePermissions,
        ...(userProfile?.customPermissions || {}),
      };

  const isAdmin =
    isSuperAdmin ||
    (!isStoreOwner &&
      (userProfile?.role === 'admin' ||
        (userProfile?.status === 'approved' &&
          Boolean(
            userPermissions.approve_users ||
              userPermissions.manage_bundles ||
              userPermissions.manage_orders ||
              userPermissions.manage_roles_permissions
          ))));

  const hasPermission = (perm: keyof PermissionMap): boolean => {
    if (isSuperAdmin) return true;
    if (!isApproved) return false;
    return !!userPermissions[perm];
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userProfile,
        loading,
        isAdmin,
        isApproved,
        isPending,
        isRejected,
        isSuspended,
        userPermissions,
        hasPermission,
        signInWithGoogle,
        signInWithEmail,
        initiateEmailLogin,
        initiateGoogleLoginOtp,
        verifyLoginOtp,
        cancelLoginOtp,
        sendAuthOtp,
        verifySignupOtp,
        resetPasswordWithOtp,
        signUpWithEmail,
        resetPassword,
        resendConfirmationEmail,
        activateStoreAccount,
        syncAuthCredentialEmail,
        changeUserPassword,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
