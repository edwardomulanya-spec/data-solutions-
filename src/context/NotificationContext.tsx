import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { CheckCircle2, AlertCircle, AlertTriangle, Info, X } from 'lucide-react';
import { maskPhoneNumbersInText } from '../lib/maskUtils';
import { auth } from '../lib/firebase';
import {
  apiClearAllNotifications,
  apiDeleteNotification,
  apiGetMyNotifications,
  apiMarkAllNotificationsRead,
  apiMarkNotificationRead,
  getBackendSessionToken,
} from '../lib/backendApi';
import type { NotificationCardTheme, SystemNotificationRecord } from '../types';

export type NotificationType = 'success' | 'error' | 'warning' | 'info';

export interface AppNotification {
  id: string;
  title?: string;
  badge?: string;
  message: string;
  type: NotificationType;
  createdAt: number;
}

const NOTIFICATION_DURATION_MS = 5000;
const MAX_VISIBLE_NOTIFICATIONS = 4;
const SEEN_PUSH_STORAGE_KEY = 'vidziko_seen_push_ids_v1';

export function sanitizeNotificationMessage(msg: string): string {
  if (!msg) return '';
  const lower = msg.toLowerCase();
  if (
    lower.includes('invalid-credential') ||
    lower.includes('invalid credential') ||
    lower.includes('invalid login credentials') ||
    lower.includes('invalid_credentials') ||
    lower.includes('auth/invalid-credential') ||
    lower.includes('auth/wrong-password') ||
    lower.includes('error (auth/')
  ) {
    return 'Invalid credentials entered. Please check your email and password and try again.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Please confirm your email address via the link sent to your inbox before signing in.';
  }
  if (lower.includes('firebase') || lower.includes('auth/') || lower.includes('authapierror')) {
    const clean = msg
      .replace(/FirebaseError:\s*/gi, '')
      .replace(/Firebase:\s*/gi, '')
      .replace(/AuthApiError:\s*/gi, '')
      .replace(/Error\s*\(auth\/[a-zA-Z0-9-]+\)\.?/gi, '')
      .replace(/\(auth\/[a-zA-Z0-9-]+\)/gi, '')
      .replace(/auth\/[a-zA-Z0-9-]+/gi, '')
      .replace(/firebase/gi, 'system')
      .replace(/firestore/gi, 'database')
      .trim();
    return maskPhoneNumbersInText(clean || 'Invalid credentials. Please verify your details.');
  }
  return maskPhoneNumbersInText(msg.trim());
}

export function classifyNotificationType(msg: string, explicitType?: NotificationType): NotificationType {
  if (explicitType) return explicitType;
  const lower = msg.toLowerCase();
  if (
    lower.includes('error') ||
    lower.includes('failed') ||
    lower.includes('fail') ||
    lower.includes('invalid') ||
    lower.includes('denied') ||
    lower.includes('unable') ||
    lower.includes('cannot') ||
    lower.includes("can't") ||
    lower.includes('restricted') ||
    lower.includes('must be') ||
    lower.includes('do not match') ||
    lower.includes('insufficient') ||
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('timed out') ||
    lower.includes('expired') ||
    lower.includes('not found') ||
    lower.includes('does not exist') ||
    lower.includes('already exists') ||
    lower.includes('already registered') ||
    lower.includes('missing') ||
    lower.startsWith('please ') ||
    lower.includes('please enter') ||
    lower.includes('please provide') ||
    lower.includes('please select') ||
    lower.includes('please write')
  ) {
    return 'error';
  }
  if (
    lower.includes('warning') ||
    lower.includes('caution') ||
    lower.includes('awaiting') ||
    lower.includes('pending') ||
    lower.includes('unavailable') ||
    lower.includes('remaining') ||
    lower.includes('expires')
  ) {
    return 'warning';
  }
  if (
    lower.startsWith('welcome') ||
    lower.includes('successfully') ||
    lower.includes('copied') ||
    lower.includes('verified') ||
    lower.includes('activated') ||
    lower.includes('saved') ||
    lower.includes('updated') ||
    lower.includes('created') ||
    lower.includes('downloaded') ||
    lower.includes('sent') ||
    lower.includes('published') ||
    lower.includes('complete')
  ) {
    return 'success';
  }
  return 'info';
}

type NotifyHandler = (message: string, type?: NotificationType) => void;
let globalNotifyListener: NotifyHandler | null = null;

export function emitTopNotification(message: string, type?: NotificationType) {
  if (!message) return;
  if (globalNotifyListener) {
    globalNotifyListener(message, type);
  }
}

export const CARD_THEME_STYLES: Record<
  NotificationCardTheme,
  {
    bgGradient: string;
    border: string;
    orbPrimary: string;
    orbSecondary: string;
    badgeBg: string;
    badgeText: string;
    iconBg: string;
    iconText: string;
    titleText: string;
    bodyText: string;
  }
> = {
  emerald: {
    bgGradient: 'bg-gradient-to-br from-emerald-950 via-[#0b2e21] to-[#062016]',
    border: 'border-emerald-500/40',
    orbPrimary: 'bg-emerald-400/20',
    orbSecondary: 'bg-teal-300/15',
    badgeBg: 'bg-emerald-400/15 border-emerald-400/35',
    badgeText: 'text-emerald-200',
    iconBg: 'bg-emerald-500/20 border-emerald-400/35',
    iconText: 'text-emerald-300',
    titleText: 'text-white',
    bodyText: 'text-emerald-100/90',
  },
  indigo: {
    bgGradient: 'bg-gradient-to-br from-slate-950 via-[#1b1c48] to-[#0f172a]',
    border: 'border-indigo-400/40',
    orbPrimary: 'bg-indigo-400/25',
    orbSecondary: 'bg-violet-400/15',
    badgeBg: 'bg-indigo-400/15 border-indigo-400/35',
    badgeText: 'text-indigo-200',
    iconBg: 'bg-indigo-500/20 border-indigo-400/35',
    iconText: 'text-indigo-300',
    titleText: 'text-white',
    bodyText: 'text-indigo-100/90',
  },
  amber: {
    bgGradient: 'bg-gradient-to-br from-[#2d1805] via-[#3a2007] to-[#1d1003]',
    border: 'border-amber-400/45',
    orbPrimary: 'bg-amber-400/25',
    orbSecondary: 'bg-orange-400/15',
    badgeBg: 'bg-amber-400/15 border-amber-400/40',
    badgeText: 'text-amber-200',
    iconBg: 'bg-amber-500/20 border-amber-400/35',
    iconText: 'text-amber-300',
    titleText: 'text-white',
    bodyText: 'text-amber-100/90',
  },
  crimson: {
    bgGradient: 'bg-gradient-to-br from-[#2d0911] via-[#3b0d17] to-[#1a050a]',
    border: 'border-rose-500/45',
    orbPrimary: 'bg-rose-500/25',
    orbSecondary: 'bg-red-400/15',
    badgeBg: 'bg-rose-500/20 border-rose-400/35',
    badgeText: 'text-rose-200',
    iconBg: 'bg-rose-500/20 border-rose-400/35',
    iconText: 'text-rose-300',
    titleText: 'text-white',
    bodyText: 'text-rose-100/90',
  },
  sky: {
    bgGradient: 'bg-gradient-to-br from-[#082038] via-[#0b2b4a] to-[#06182c]',
    border: 'border-sky-400/40',
    orbPrimary: 'bg-sky-400/25',
    orbSecondary: 'bg-cyan-400/15',
    badgeBg: 'bg-sky-400/15 border-sky-400/35',
    badgeText: 'text-sky-200',
    iconBg: 'bg-sky-500/20 border-sky-400/35',
    iconText: 'text-sky-300',
    titleText: 'text-white',
    bodyText: 'text-sky-100/90',
  },
};

function loadSeenPushIds(): Set<string> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return new Set();
    const raw = window.localStorage.getItem(SEEN_PUSH_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? new Set(parsed.slice(-200)) : new Set();
  } catch {
    return new Set();
  }
}

function saveSeenPushIds(ids: Set<string>) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SEEN_PUSH_STORAGE_KEY, JSON.stringify(Array.from(ids).slice(-200)));
  } catch {
    // Ignore storage errors
  }
}

interface NotificationContextValue {
  notifications: AppNotification[];
  inboxNotifications: SystemNotificationRecord[];
  unreadCount: number;
  inboxLoading: boolean;
  pushPermission: NotificationPermission | 'unsupported';
  showNotification: (message: string, type?: NotificationType) => void;
  dismissNotification: (id: string) => void;
  clearNotifications: () => void;
  refreshInbox: () => Promise<void>;
  markNotificationRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  deleteNotification: (id: string) => Promise<void>;
  clearInboxNotifications: () => Promise<void>;
  enablePushNotifications: () => Promise<boolean>;
}

const NotificationContext = createContext<NotificationContextValue | undefined>(undefined);

export const NotificationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [inboxNotifications, setInboxNotifications] = useState<SystemNotificationRecord[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission | 'unsupported'>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return window.Notification.permission;
  });

  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastFiredRef = useRef<{ msg: string; ts: number }>({ msg: '', ts: 0 });
  const seenPushIdsRef = useRef<Set<string>>(loadSeenPushIds());

  const dismissNotification = useCallback((id: string) => {
    const existingTimer = timersRef.current.get(id);
    if (existingTimer) {
      clearTimeout(existingTimer);
      timersRef.current.delete(id);
    }
    setNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const clearNotifications = useCallback(() => {
    timersRef.current.forEach((timer) => clearTimeout(timer));
    timersRef.current.clear();
    setNotifications([]);
  }, []);

  const showRichToast = useCallback(
    (rawMessage: string, explicitType?: NotificationType, meta?: { title?: string; badge?: string }) => {
      const clean = sanitizeNotificationMessage(rawMessage);
      if (!clean) return;

      const now = Date.now();
      if (lastFiredRef.current.msg === clean && now - lastFiredRef.current.ts < 500) {
        return;
      }
      lastFiredRef.current = { msg: clean, ts: now };

      const resolvedType = classifyNotificationType(clean, explicitType);
      const id = `notif_${now}_${Math.random().toString(36).slice(2, 8)}`;

      setNotifications((prev) => {
        const next = [
          ...prev,
          { id, title: meta?.title, badge: meta?.badge, message: clean, type: resolvedType, createdAt: now },
        ];
        if (next.length > MAX_VISIBLE_NOTIFICATIONS) {
          const dropped = next.slice(0, next.length - MAX_VISIBLE_NOTIFICATIONS);
          dropped.forEach((d) => {
            const t = timersRef.current.get(d.id);
            if (t) {
              clearTimeout(t);
              timersRef.current.delete(d.id);
            }
          });
          return next.slice(next.length - MAX_VISIBLE_NOTIFICATIONS);
        }
        return next;
      });

      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setNotifications((prev) => prev.filter((n) => n.id !== id));
      }, NOTIFICATION_DURATION_MS);

      timersRef.current.set(id, timer);
    },
    []
  );

  const showNotification = useCallback(
    (rawMessage: string, explicitType?: NotificationType) => {
      showRichToast(rawMessage, explicitType);
    },
    [showRichToast]
  );

  const refreshInbox = useCallback(async () => {
    const hasSession = Boolean(getBackendSessionToken() || auth.currentUser);
    if (!hasSession) {
      setInboxNotifications([]);
      setUnreadCount(0);
      return;
    }
    setInboxLoading(true);
    try {
      const res = await apiGetMyNotifications();
      const list = Array.isArray(res.notifications) ? res.notifications : [];
      setInboxNotifications(list);
      setUnreadCount(Number(res.unreadCount || list.filter((n) => !n.isRead).length));

      // Trigger browser Web Push + toast card for newly arrived unread notifications (especially 2-day expiry alerts)
      let addedSeen = false;
      for (const item of list.slice(0, 6)) {
        if (!item.isRead && item.id && !seenPushIdsRef.current.has(item.id)) {
          seenPushIdsRef.current.add(item.id);
          addedSeen = true;

          if (
            typeof window !== 'undefined' &&
            'Notification' in window &&
            window.Notification.permission === 'granted'
          ) {
            try {
              new window.Notification(item.title, {
                body: item.message,
                tag: item.id,
              });
            } catch {
              // Ignore browser notification restrictions inside sandboxed iframes
            }
          }

          if (item.category === 'subscription_expiring_2days' || item.category === 'subscription_expired') {
            showRichToast(item.message, item.type === 'error' ? 'error' : 'warning', {
              title: item.title,
              badge: item.badge || 'SUBSCRIPTION NOTICE',
            });
          }
        }
      }
      if (addedSeen) {
        saveSeenPushIds(seenPushIdsRef.current);
      }
    } catch {
      // Non-fatal while unauthenticated or offline
    } finally {
      setInboxLoading(false);
    }
  }, [showRichToast]);

  const markNotificationRead = useCallback(async (id: string) => {
    setInboxNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, isRead: true } : n))
    );
    setUnreadCount((c) => Math.max(0, c - 1));
    try {
      await apiMarkNotificationRead(id);
    } catch {
      // Ignore transient error
    }
  }, []);

  const markAllRead = useCallback(async () => {
    setInboxNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    setUnreadCount(0);
    try {
      await apiMarkAllNotificationsRead();
    } catch {
      // Ignore transient error
    }
  }, []);

  const deleteNotification = useCallback(
    async (id: string) => {
      let wasUnread = false;
      setInboxNotifications((prev) => {
        const target = prev.find((n) => n.id === id);
        if (target && !target.isRead) wasUnread = true;
        return prev.filter((n) => n.id !== id);
      });
      if (wasUnread) {
        setUnreadCount((c) => Math.max(0, c - 1));
      }
      try {
        await apiDeleteNotification(id);
      } catch {
        showNotification('Failed to delete notification. Please try again.', 'error');
        refreshInbox();
      }
    },
    [refreshInbox, showNotification]
  );

  const clearInboxNotifications = useCallback(async () => {
    setInboxNotifications([]);
    setUnreadCount(0);
    try {
      await apiClearAllNotifications();
      showNotification('All notifications cleared.', 'success');
    } catch {
      showNotification('Failed to clear notifications. Please try again.', 'error');
      refreshInbox();
    }
  }, [refreshInbox, showNotification]);

  const enablePushNotifications = useCallback(async (): Promise<boolean> => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      showNotification('Browser push notifications are not supported on this device.', 'warning');
      return false;
    }
    try {
      const perm = await window.Notification.requestPermission();
      setPushPermission(perm);
      if (perm === 'granted') {
        try {
          new window.Notification('Push Alerts Enabled — Bingwa Data Solutions', {
            body: 'You will receive real-time push alerts & emails for OTPs, sales, wallet credits, and 2-day expiry reminders.',
          });
        } catch {}
        showNotification('Browser push notifications enabled!', 'success');
        return true;
      }
      showNotification('Browser notification permission was not granted.', 'warning');
      return false;
    } catch {
      return false;
    }
  }, [showNotification]);

  useEffect(() => {
    globalNotifyListener = showNotification;
    return () => {
      if (globalNotifyListener === showNotification) {
        globalNotifyListener = null;
      }
    };
  }, [showNotification]);

  useEffect(() => {
    refreshInbox();
    const handleAuthChanged = () => {
      refreshInbox();
    };
    window.addEventListener('vidziko:auth-changed', handleAuthChanged);
    const interval = setInterval(() => {
      if (getBackendSessionToken() || auth.currentUser) {
        refreshInbox();
      }
    }, 45000);
    return () => {
      window.removeEventListener('vidziko:auth-changed', handleAuthChanged);
      clearInterval(interval);
    };
  }, [refreshInbox]);

  useEffect(() => {
    return () => {
      timersRef.current.forEach((timer) => clearTimeout(timer));
      timersRef.current.clear();
    };
  }, []);

  return (
    <NotificationContext.Provider
      value={{
        notifications,
        inboxNotifications,
        unreadCount,
        inboxLoading,
        pushPermission,
        showNotification,
        dismissNotification,
        clearNotifications,
        refreshInbox,
        markNotificationRead,
        markAllRead,
        deleteNotification,
        clearInboxNotifications,
        enablePushNotifications,
      }}
    >
      {children}
    </NotificationContext.Provider>
  );
};

export function useNotification() {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotification must be used within NotificationProvider');
  }
  return ctx;
}

const STYLE_MAP: Record<
  NotificationType,
  {
    cardTheme: NotificationCardTheme;
    badgeLabel: string;
    progressTrack: string;
    progressFill: string;
    Icon: React.ComponentType<{ className?: string }>;
  }
> = {
  error: {
    cardTheme: 'crimson',
    badgeLabel: 'ALERT',
    progressTrack: 'bg-rose-950/90',
    progressFill: 'bg-gradient-to-r from-rose-500 via-red-400 to-rose-500',
    Icon: AlertCircle,
  },
  warning: {
    cardTheme: 'amber',
    badgeLabel: 'NOTICE',
    progressTrack: 'bg-amber-950/90',
    progressFill: 'bg-gradient-to-r from-amber-400 via-yellow-300 to-amber-500',
    Icon: AlertTriangle,
  },
  info: {
    cardTheme: 'indigo',
    badgeLabel: 'UPDATE',
    progressTrack: 'bg-indigo-950/90',
    progressFill: 'bg-gradient-to-r from-indigo-400 via-sky-300 to-indigo-500',
    Icon: Info,
  },
  success: {
    cardTheme: 'emerald',
    badgeLabel: 'SUCCESS',
    progressTrack: 'bg-emerald-950/90',
    progressFill: 'bg-gradient-to-r from-emerald-400 via-green-300 to-emerald-500',
    Icon: CheckCircle2,
  },
};

export const TopNotificationContainer: React.FC = () => {
  const { notifications, dismissNotification } = useNotification();

  if (notifications.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed top-3 left-1/2 -translate-x-1/2 z-[99999] w-[calc(100%-1.5rem)] max-w-md pointer-events-none flex flex-col gap-2.5"
    >
      {notifications.map((notif) => {
        const meta = STYLE_MAP[notif.type];
        const cardStyle = CARD_THEME_STYLES[meta.cardTheme];
        const Icon = meta.Icon;

        return (
          <div
            key={notif.id}
            role={notif.type === 'error' ? 'alert' : 'status'}
            className={`pointer-events-auto relative rounded-2xl border shadow-2xl backdrop-blur-md overflow-hidden animate-in slide-in-from-top-3 fade-in duration-200 ${cardStyle.bgGradient} ${cardStyle.border}`}
          >
            {/* Rich Layered Card Background Graphics */}
            <div className={`pointer-events-none absolute -top-10 -right-10 w-32 h-32 rounded-full blur-2xl ${cardStyle.orbPrimary}`} />
            <div className={`pointer-events-none absolute -bottom-12 -left-8 w-28 h-28 rounded-full blur-2xl ${cardStyle.orbSecondary}`} />
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 w-full h-full opacity-[0.07]"
              xmlns="http://www.w3.org/2000/svg"
            >
              <defs>
                <pattern id={`grid-${notif.id}`} width="22" height="22" patternUnits="userSpaceOnUse">
                  <path d="M 22 0 L 0 0 0 22" fill="none" stroke="white" strokeWidth="0.7" />
                </pattern>
              </defs>
              <rect width="100%" height="100%" fill={`url(#grid-${notif.id})`} />
            </svg>

            {/* Card Body */}
            <div className="relative px-4 py-3.5 flex items-start gap-3 text-xs">
              <div className={`w-9 h-9 rounded-xl border flex items-center justify-center shrink-0 ${cardStyle.iconBg}`}>
                <Icon className={`w-4.5 h-4.5 ${cardStyle.iconText}`} />
              </div>
              <div className="flex-1 min-w-0 space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className={`inline-block text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md border ${cardStyle.badgeBg} ${cardStyle.badgeText}`}
                  >
                    {notif.badge || meta.badgeLabel}
                  </span>
                  {notif.title && (
                    <span className="font-extrabold text-white text-[11px] truncate">{notif.title}</span>
                  )}
                </div>
                <p className={`font-semibold leading-snug break-words ${cardStyle.bodyText}`}>{notif.message}</p>
              </div>
              <button
                type="button"
                onClick={() => dismissNotification(notif.id)}
                className="text-white/60 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors cursor-pointer shrink-0"
                aria-label="Dismiss notification"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Attached 5-second countdown progress bar */}
            <div className={`relative w-full h-1 overflow-hidden ${meta.progressTrack}`}>
              <div className={`h-full w-full animate-notification-progress-5s ${meta.progressFill}`} />
            </div>
          </div>
        );
      })}
    </div>
  );
};
