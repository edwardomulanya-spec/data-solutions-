import React, { useEffect, useRef, useState } from 'react';
import { Lock, Mail, RefreshCw, ShieldCheck, CheckCircle2, ArrowLeft } from 'lucide-react';

export interface OtpCodeCardProps {
  title: string;
  subtitle: string;
  maskedEmail: string;
  senderEmail?: string;
  hideSenderEmail?: boolean;
  recipientNotice?: React.ReactNode;
  badgeText?: string;
  accent?: 'emerald' | 'indigo' | 'sky' | 'amber';
  code: string;
  onCodeChange: (nextCode: string) => void;
  onVerify: (submittedCode?: string) => void | Promise<void>;
  onResend?: () => void | Promise<void>;
  onBack?: () => void;
  verifying?: boolean;
  resending?: boolean;
  expiresInSeconds?: number;
  verifyButtonLabel?: string;
  verifyingLabel?: string;
  backLabel?: string;
  children?: React.ReactNode;
}

const ACCENT_PALETTES = {
  emerald: {
    cardBg: 'from-slate-950 via-emerald-950 to-teal-950',
    border: 'border-emerald-400/35',
    orb1: 'bg-emerald-400/20',
    orb2: 'bg-teal-400/20',
    badge: 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200',
    digitFocus: 'border-emerald-400 ring-2 ring-emerald-400/30 bg-slate-900/95 text-emerald-300',
    digitFilled: 'border-emerald-500/60 bg-slate-900/90 text-white',
    button: 'bg-emerald-500 hover:bg-emerald-400 text-slate-950',
  },
  indigo: {
    cardBg: 'from-slate-950 via-indigo-950 to-violet-950',
    border: 'border-indigo-400/35',
    orb1: 'bg-indigo-400/25',
    orb2: 'bg-violet-400/20',
    badge: 'bg-indigo-500/20 border-indigo-400/40 text-indigo-200',
    digitFocus: 'border-indigo-400 ring-2 ring-indigo-400/35 bg-slate-900/95 text-indigo-200',
    digitFilled: 'border-indigo-400/60 bg-slate-900/90 text-white',
    button: 'bg-indigo-500 hover:bg-indigo-400 text-white',
  },
  sky: {
    cardBg: 'from-slate-950 via-sky-950 to-blue-950',
    border: 'border-sky-400/35',
    orb1: 'bg-sky-400/25',
    orb2: 'bg-cyan-400/20',
    badge: 'bg-sky-500/20 border-sky-400/40 text-sky-200',
    digitFocus: 'border-sky-400 ring-2 ring-sky-400/35 bg-slate-900/95 text-sky-200',
    digitFilled: 'border-sky-400/60 bg-slate-900/90 text-white',
    button: 'bg-sky-500 hover:bg-sky-400 text-slate-950',
  },
  amber: {
    cardBg: 'from-slate-950 via-amber-950 to-orange-950',
    border: 'border-amber-400/35',
    orb1: 'bg-amber-400/20',
    orb2: 'bg-orange-400/20',
    badge: 'bg-amber-500/20 border-amber-400/40 text-amber-200',
    digitFocus: 'border-amber-400 ring-2 ring-amber-400/35 bg-slate-900/95 text-amber-200',
    digitFilled: 'border-amber-400/60 bg-slate-900/90 text-white',
    button: 'bg-amber-400 hover:bg-amber-300 text-slate-950',
  },
};

export const OtpCodeCard: React.FC<OtpCodeCardProps> = ({
  title,
  subtitle,
  maskedEmail,
  senderEmail = 'bingwadatasolutions@gmail.com',
  hideSenderEmail = false,
  recipientNotice,
  badgeText = '6-DIGIT SECURITY VERIFICATION',
  accent = 'indigo',
  code,
  onCodeChange,
  onVerify,
  onResend,
  onBack,
  verifying = false,
  resending = false,
  expiresInSeconds = 600,
  verifyButtonLabel = 'Verify 6-Digit Code',
  verifyingLabel = 'Verifying 6-Digit Code...',
  backLabel = 'Back',
  children,
}) => {
  const palette = ACCENT_PALETTES[accent];
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const [focusedIndex, setFocusedIndex] = useState<number>(0);
  const [secondsLeft, setSecondsLeft] = useState<number>(expiresInSeconds);
  const [resendCooldown, setResendCooldown] = useState<number>(30);

  useEffect(() => {
    setSecondsLeft(expiresInSeconds);
    setResendCooldown(30);
    const t = setTimeout(() => {
      inputRefs.current[0]?.focus();
    }, 60);
    return () => clearTimeout(t);
  }, [expiresInSeconds, maskedEmail]);

  useEffect(() => {
    const timer = setInterval(() => {
      setSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const digits = Array.from({ length: 6 }, (_, idx) => code[idx] || '');

  const setDigitAt = (index: number, nextDigit: string) => {
    const arr = Array.from({ length: 6 }, (_, i) => code[i] || '');
    arr[index] = nextDigit;
    const joined = arr.join('').slice(0, 6);
    onCodeChange(joined);
    return joined;
  };

  const handleInputChange = (index: number, raw: string) => {
    const clean = raw.replace(/\D/g, '');
    if (!clean) {
      setDigitAt(index, '');
      return;
    }

    if (clean.length > 1) {
      const sliced = clean.slice(0, 6);
      onCodeChange(sliced);
      const nextFocus = Math.min(sliced.length, 5);
      inputRefs.current[nextFocus]?.focus();
      return;
    }

    setDigitAt(index, clean);
    if (index < 5) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      if (digits[index]) {
        e.preventDefault();
        setDigitAt(index, '');
      } else if (index > 0) {
        e.preventDefault();
        setDigitAt(index - 1, '');
        inputRefs.current[index - 1]?.focus();
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      e.preventDefault();
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < 5) {
      e.preventDefault();
      inputRefs.current[index + 1]?.focus();
    } else if (e.key === 'Enter' && code.replace(/\D/g, '').length === 6) {
      e.preventDefault();
      onVerify(code.replace(/\D/g, ''));
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    if (!pasted) return;
    e.preventDefault();
    onCodeChange(pasted);
    const focusIdx = Math.min(pasted.length, 5);
    inputRefs.current[focusIdx]?.focus();
  };

  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;
  const formattedTimer = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  const isComplete = code.replace(/\D/g, '').length === 6;

  return (
    <div
      className={`relative overflow-hidden rounded-2xl bg-linear-to-br ${palette.cardBg} border ${palette.border} text-white shadow-2xl p-5`}
    >
      {/* Decorative Background Layer (Glowing Orbs + Geometric Grid Pattern) */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute -top-12 -right-12 w-40 h-40 rounded-full blur-2xl ${palette.orb1}`}
      />
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute -bottom-14 -left-10 w-44 h-44 rounded-full blur-2xl ${palette.orb2}`}
      />
      <svg
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 w-full h-full opacity-[0.07]"
      >
        <defs>
          <pattern id="otp-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <path d="M 24 0 L 0 0 0 24" fill="none" stroke="white" strokeWidth="1" />
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#otp-grid)" />
      </svg>

      <div className="relative z-10 space-y-4">
        {/* Card Header */}
        <div className="flex items-start justify-between gap-3">
          <div>
            <div
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[10px] font-black uppercase tracking-wider ${palette.badge}`}
            >
              <ShieldCheck className="w-3 h-3" />
              <span>{badgeText}</span>
            </div>
            <h3 className="text-lg font-black tracking-tight text-white mt-2">{title}</h3>
            <p className="text-xs text-slate-300 mt-0.5 leading-relaxed">{subtitle}</p>
          </div>
          <div className="w-10 h-10 rounded-xl bg-white/10 border border-white/15 flex items-center justify-center shrink-0">
            <Lock className="w-5 h-5 text-white" />
          </div>
        </div>

        {/* Mail Origin & Recipient Strip */}
        <div className="rounded-xl bg-white/8 border border-white/15 px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-[11px]">
          <div className="flex items-center gap-2 text-slate-200">
            <Mail className="w-3.5 h-3.5 text-sky-300 shrink-0" />
            {recipientNotice ? (
              recipientNotice
            ) : (
              <span>
                Sent to <strong className="text-white font-bold">{maskedEmail}</strong>
              </span>
            )}
          </div>
          {!hideSenderEmail && senderEmail && (
            <span className="text-[10px] text-slate-300 font-mono">
              From: {senderEmail}
            </span>
          )}
        </div>

        {/* 6-Digit Verification Boxes */}
        <div>
          <div className="flex items-center justify-between text-[11px] font-bold text-slate-300 mb-2">
            <span>Enter 6-Digit Verification Code</span>
            <span className={secondsLeft > 0 ? 'text-emerald-300 font-mono' : 'text-red-300 font-mono'}>
              {secondsLeft > 0 ? `Expires in ${formattedTimer}` : 'Code expired'}
            </span>
          </div>

          <div className="grid grid-cols-6 gap-2">
            {digits.map((digit, index) => (
              <input
                key={index}
                ref={(el) => {
                  inputRefs.current[index] = el;
                }}
                type="text"
                inputMode="numeric"
                autoComplete={index === 0 ? 'one-time-code' : 'off'}
                maxLength={6}
                aria-label={`Verification digit ${index + 1}`}
                value={digit}
                onFocus={() => setFocusedIndex(index)}
                onChange={(e) => handleInputChange(index, e.target.value)}
                onKeyDown={(e) => handleKeyDown(index, e)}
                onPaste={handlePaste}
                className={`h-12 sm:h-13 w-full rounded-xl border-2 text-center text-xl font-black font-mono outline-none transition-all ${
                  focusedIndex === index
                    ? palette.digitFocus
                    : digit
                    ? palette.digitFilled
                    : 'border-white/20 bg-slate-900/60 text-white'
                }`}
              />
            ))}
          </div>
        </div>

        {/* Optional Extra Fields (e.g., New Password for Forgot Password) */}
        {children}

        {/* Actions */}
        <div className="space-y-2 pt-1">
          <button
            type="button"
            disabled={verifying || !isComplete}
            onClick={() => onVerify(code.replace(/\D/g, ''))}
            className={`w-full py-2.5 px-4 rounded-xl font-black text-xs sm:text-sm flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shadow-lg ${palette.button}`}
          >
            <CheckCircle2 className="w-4 h-4" />
            <span>{verifying ? verifyingLabel : verifyButtonLabel}</span>
          </button>

          <div className="flex items-center justify-between gap-2 pt-1 text-[11px]">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex items-center gap-1 text-slate-300 hover:text-white font-semibold cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>{backLabel}</span>
              </button>
            ) : (
              <span />
            )}

            {onResend && (
              <button
                type="button"
                disabled={resending || resendCooldown > 0}
                onClick={async () => {
                  setResendCooldown(30);
                  await onResend();
                }}
                className="inline-flex items-center gap-1.5 text-sky-300 hover:text-white font-bold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <RefreshCw className={`w-3 h-3 ${resending ? 'animate-spin' : ''}`} />
                <span>
                  {resending
                    ? 'Sending...'
                    : resendCooldown > 0
                    ? `Resend in ${resendCooldown}s`
                    : 'Resend 6-Digit Code'}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
