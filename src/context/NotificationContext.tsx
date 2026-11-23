import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { CheckCircle2, AlertCircle, AlertTriangle, Info, X } from 'lucide-react';
import { maskPhoneNumbersInText } from '../lib/maskUtils';

export type NotificationType = 'success' | 'error' | 'warning' | 'info';

export interface AppNotification {
  id: string;
  message: string;
  type: NotificationType;
  createdAt: number;
}

const NOTIFICATION_DURATION_MS = 5000;
const MAX_VISIBLE_NOTIFICATIONS = 4;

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
    lower.includes('unavailable')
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

interface NotificationContextValue {
  notifications: AppNotification[];
  showNotification: (message: string, type?: NotificationType) => void;
  dismissNotification: (id: string) => void;
  clearNotifications: () => void;
}

const NotificationContext = createContext<NotificationContextValue | undefined>(undefined);

export const NotificationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastFiredRef = useRef<{ msg: string; ts: number }>({ msg: '', ts: 0 });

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

  const showNotification = useCallback((rawMessage: string, explicitType?: NotificationType) => {
    const clean = sanitizeNotificationMessage(rawMessage);
    if (!clean) return;

    const now = Date.now();
    // Deduplicate identical messages fired back-to-back within 500ms (e.g. setError + onShowToast)
    if (lastFiredRef.current.msg === clean && now - lastFiredRef.current.ts < 500) {
      return;
    }
    lastFiredRef.current = { msg: clean, ts: now };

    const resolvedType = classifyNotificationType(clean, explicitType);
    const id = `notif_${now}_${Math.random().toString(36).slice(2, 8)}`;

    setNotifications((prev) => {
      const next = [...prev, { id, message: clean, type: resolvedType, createdAt: now }];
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
  }, []);

  useEffect(() => {
    globalNotifyListener = showNotification;
    return () => {
      if (globalNotifyListener === showNotification) {
        globalNotifyListener = null;
      }
    };
  }, [showNotification]);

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
        showNotification,
        dismissNotification,
        clearNotifications,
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
    container: string;
    iconColor: string;
    badgeBg: string;
    badgeLabel: string;
    progressTrack: string;
    progressFill: string;
    Icon: React.ComponentType<{ className?: string }>;
  }
> = {
  error: {
    container: 'bg-[#2a0e13]/95 border-red-500/50 text-white shadow-red-950/40',
    iconColor: 'text-red-400',
    badgeBg: 'bg-red-500/20 text-red-200 border-red-400/30',
    badgeLabel: 'Error',
    progressTrack: 'bg-red-950/90',
    progressFill: 'bg-gradient-to-r from-red-500 via-rose-400 to-red-500',
    Icon: AlertCircle,
  },
  warning: {
    container: 'bg-[#2a1d08]/95 border-amber-500/50 text-white shadow-amber-950/40',
    iconColor: 'text-amber-400',
    badgeBg: 'bg-amber-500/20 text-amber-200 border-amber-400/30',
    badgeLabel: 'Notice',
    progressTrack: 'bg-amber-950/90',
    progressFill: 'bg-gradient-to-r from-amber-400 via-yellow-300 to-amber-500',
    Icon: AlertTriangle,
  },
  info: {
    container: 'bg-[#0f1d32]/95 border-sky-500/50 text-white shadow-sky-950/40',
    iconColor: 'text-sky-400',
    badgeBg: 'bg-sky-500/20 text-sky-200 border-sky-400/30',
    badgeLabel: 'Update',
    progressTrack: 'bg-sky-950/90',
    progressFill: 'bg-gradient-to-r from-sky-400 via-cyan-300 to-sky-500',
    Icon: Info,
  },
  success: {
    container: 'bg-[#102419]/95 border-emerald-500/50 text-white shadow-emerald-950/40',
    iconColor: 'text-emerald-400',
    badgeBg: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/30',
    badgeLabel: 'Success',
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
      className="fixed top-3 left-1/2 -translate-x-1/2 z-[99999] w-[calc(100%-1.5rem)] max-w-md pointer-events-none flex flex-col gap-2"
    >
      {notifications.map((notif) => {
        const theme = STYLE_MAP[notif.type];
        const Icon = theme.Icon;

        return (
          <div
            key={notif.id}
            role={notif.type === 'error' ? 'alert' : 'status'}
            className={`pointer-events-auto relative rounded-2xl border shadow-2xl backdrop-blur-md overflow-hidden animate-in slide-in-from-top-3 fade-in duration-200 ${theme.container}`}
          >
            {/* Card Body */}
            <div className="px-4 py-3 flex items-start gap-3 text-xs">
              <Icon className={`w-4.5 h-4.5 shrink-0 mt-0.5 ${theme.iconColor}`} />
              <div className="flex-1 min-w-0 space-y-0.5">
                <span
                  className={`inline-block text-[10px] font-black uppercase tracking-wider px-1.5 py-0.2 rounded border ${theme.badgeBg}`}
                >
                  {theme.badgeLabel}
                </span>
                <p className="font-semibold leading-snug text-white break-words">{notif.message}</p>
              </div>
              <button
                type="button"
                onClick={() => dismissNotification(notif.id)}
                className="text-gray-400 hover:text-white p-1 rounded-lg hover:bg-white/10 transition-colors cursor-pointer shrink-0"
                aria-label="Dismiss notification"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Attached 5-second countdown progress bar built directly into the notification card */}
            <div className={`w-full h-1 overflow-hidden ${theme.progressTrack}`}>
              <div
                className={`h-full w-full animate-notification-progress-5s ${theme.progressFill}`}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
};
