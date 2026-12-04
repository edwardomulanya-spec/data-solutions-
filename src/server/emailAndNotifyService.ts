import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { getSqliteDb } from './sqliteDb.js';
import { escapeHtml } from '../lib/securityUtils.js';

export const SYSTEM_SENDER_EMAIL = 'bingwadatasolutions@gmail.com';
export const SYSTEM_SMTP_HOST = 'smtp.gmail.com';
export const SYSTEM_SMTP_PORT = 465;
export const SYSTEM_SMTP_SECURE = true;
export const SYSTEM_FROM_NAME = 'Bingwa Data Solutions';
export const OFFICIAL_EMAIL_BUTTON_URL = 'https://vidzikodatahub.co.ke';
const DEFAULT_SYSTEM_GMAIL_APP_PASSWORD = normalizeGmailAppPassword('ovvy sror ggse ozwz');
export const SMTP_CONFIG_DOC_ID = '_smtp_mail_config';

export type OtpPurpose =
  | 'signup_verify'
  | 'login_verify'
  | 'password_reset'
  | 'email_change_verify'
  | 'phone_change_verify'
  | 'store_name_change_verify';
export type NotificationCardTheme =
  | 'emerald'
  | 'indigo'
  | 'amber'
  | 'crimson'
  | 'sky'
  | 'purple'
  | 'slate';

export interface SmtpRuntimeConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromEmail: string;
  fromName: string;
  enabled: boolean;
  source: 'database' | 'env' | 'none';
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export interface EmailAttachmentPayload {
  filename: string;
  content: Buffer;
  contentType: string;
}

function readEnvAnyCase(keys: string[]): string {
  for (const key of keys) {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v.trim() !== '') {
        return v.trim();
      }
    }
  }
  return '';
}

export function maskEmailAddress(email: string): string {
  const clean = String(email || '').trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 1) return clean;
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const vis = local.slice(0, Math.min(2, local.length));
  return `${vis}${'*'.repeat(Math.max(2, local.length - vis.length))}@${domain}`;
}

function sanitizeHttpUrlForEmail(raw?: string | null): string | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // Ignore malformed URLs
  }
  return null;
}

export function normalizeGmailAppPassword(raw: string): string {
  return String(raw || '').replace(/[\s-]+/g, '').trim();
}

function getSmtpCipherKey(): Buffer {
  const envSecret = readEnvAnyCase(['session_secret', 'smtp_encryption_secret']);
  if (envSecret && envSecret.length >= 16) {
    return crypto.createHash('sha256').update(`vidziko-smtp-key:${envSecret}`).digest();
  }
  try {
    const db = getSqliteDb();
    const row = db
      .prepare("SELECT data_json FROM api_keys WHERE id = '_sqlite_session_secret'")
      .get() as { data_json?: string } | undefined;
    if (row?.data_json) {
      const parsed = JSON.parse(row.data_json);
      if (typeof parsed?.secret === 'string' && parsed.secret.length >= 32) {
        return crypto.createHash('sha256').update(`vidziko-smtp-key:${parsed.secret}`).digest();
      }
    }
    const generated = crypto.randomBytes(48).toString('hex');
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT OR REPLACE INTO api_keys (id, updated_by, created_at, updated_at, data_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      '_sqlite_session_secret',
      'system',
      nowIso,
      nowIso,
      JSON.stringify({ keyId: '_sqlite_session_secret', secret: generated, updatedAt: nowIso })
    );
    return crypto.createHash('sha256').update(`vidziko-smtp-key:${generated}`).digest();
  } catch {
    return crypto.createHash('sha256').update('vidziko-smtp-fallback-local-key').digest();
  }
}

export function encryptGmailAppPassword(plainAppPassword: string): string {
  const normalized = normalizeGmailAppPassword(plainAppPassword);
  const key = getSmtpCipherKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptGmailAppPassword(payload: string): string {
  const raw = String(payload || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('v1:')) {
    return normalizeGmailAppPassword(raw);
  }
  const parts = raw.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const encrypted = Buffer.from(parts[3], 'hex');
    const key = getSmtpCipherKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    return normalizeGmailAppPassword(decrypted);
  } catch {
    return '';
  }
}

export function resolveSmtpConfig(): SmtpRuntimeConfig {
  const envPass = normalizeGmailAppPassword(
    readEnvAnyCase(['smtp_pass', 'smtp_password', 'gmail_app_password', 'app_password', 'mail_pass'])
  );
  const resolvedPass = envPass || DEFAULT_SYSTEM_GMAIL_APP_PASSWORD;

  return {
    host: SYSTEM_SMTP_HOST,
    port: SYSTEM_SMTP_PORT,
    secure: SYSTEM_SMTP_SECURE,
    user: SYSTEM_SENDER_EMAIL,
    pass: resolvedPass,
    fromEmail: SYSTEM_SENDER_EMAIL,
    fromName: SYSTEM_FROM_NAME,
    enabled: Boolean(resolvedPass),
    source: envPass ? 'env' : 'database',
    updatedBy: 'system',
    updatedAt: null,
  };
}

export function buildMaskedSmtpSummary(cfg: SmtpRuntimeConfig) {
  return {
    configured: Boolean(cfg.pass),
    enabled: cfg.enabled,
    host: SYSTEM_SMTP_HOST,
    port: SYSTEM_SMTP_PORT,
    user: SYSTEM_SENDER_EMAIL,
    fromEmail: SYSTEM_SENDER_EMAIL,
    fromName: SYSTEM_FROM_NAME,
    hasPassword: Boolean(cfg.pass),
    passwordPreview: cfg.pass ? `${'•'.repeat(12)}${cfg.pass.slice(-4)}` : 'Not configured',
    source: cfg.source,
    updatedBy: cfg.updatedBy || null,
    updatedAt: cfg.updatedAt || null,
  };
}

function logEmailAttempt(params: {
  recipientEmail: string;
  subject: string;
  category: string;
  status: 'sent' | 'failed' | 'unconfigured';
  messageId?: string | null;
  errorMessage?: string | null;
}) {
  try {
    const db = getSqliteDb();
    const id = `EML-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const nowIso = new Date().toISOString();
    const payload = {
      id,
      recipientEmail: params.recipientEmail,
      subject: params.subject,
      category: params.category,
      status: params.status,
      messageId: params.messageId || null,
      errorMessage: params.errorMessage || null,
      createdAt: nowIso,
    };
    db.prepare(`
      INSERT INTO email_logs (id, recipient_email, subject, category, status, message_id, error_message, created_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.recipientEmail,
      params.subject,
      params.category,
      params.status,
      params.messageId || null,
      params.errorMessage || null,
      nowIso,
      JSON.stringify(payload)
    );
  } catch (err) {
    console.warn('[Email Log Warning]:', err);
  }
}

export async function sendSystemEmail(params: {
  to: string;
  subject: string;
  html: string;
  text: string;
  category: string;
  attachments?: EmailAttachmentPayload[];
}): Promise<{ ok: boolean; messageId?: string; unconfigured?: boolean; error?: string }> {
  const cleanTo = String(params.to || '').trim().toLowerCase();
  if (!cleanTo || !cleanTo.includes('@')) {
    return { ok: false, error: 'Invalid recipient email address.' };
  }

  const cfg = resolveSmtpConfig();
  if (!cfg.pass) {
    const errMsg =
      `Email SMTP password is not configured yet for ${SYSTEM_SENDER_EMAIL}. ` +
      'Configure smtp_pass (Gmail App Password) in environment variables or Super Admin Hub.';
    logEmailAttempt({
      recipientEmail: cleanTo,
      subject: params.subject,
      category: params.category,
      status: 'unconfigured',
      errorMessage: errMsg,
    });
    return { ok: false, unconfigured: true, error: errMsg };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: {
        user: cfg.user || SYSTEM_SENDER_EMAIL,
        pass: cfg.pass,
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });

    const senderAddress = SYSTEM_SENDER_EMAIL;
    const info = await transporter.sendMail({
      from: `"${cfg.fromName || 'Bingwa Data Solutions'}" <${senderAddress}>`,
      replyTo: senderAddress,
      to: cleanTo,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: (params.attachments || []).map((att) => ({
        filename: att.filename,
        content: att.content,
        contentType: att.contentType,
      })),
    });

    logEmailAttempt({
      recipientEmail: cleanTo,
      subject: params.subject,
      category: params.category,
      status: 'sent',
      messageId: info?.messageId || null,
    });
    return { ok: true, messageId: info?.messageId };
  } catch (err: any) {
    const msg = String(err?.message || 'Failed to deliver email via SMTP.');
    logEmailAttempt({
      recipientEmail: cleanTo,
      subject: params.subject,
      category: params.category,
      status: 'failed',
      errorMessage: msg.slice(0, 300),
    });
    console.error(`[SMTP Send Failed -> ${maskEmailAddress(cleanTo)}]:`, msg);
    return { ok: false, error: msg };
  }
}

const THEME_PALETTES: Record<
  NotificationCardTheme,
  {
    headerGrad: string;
    cardBg: string;
    accentColor: string;
    badgeBg: string;
    badgeText: string;
    borderColor: string;
  }
> = {
  emerald: {
    headerGrad: 'linear-gradient(135deg, #064e3b 0%, #047857 52%, #0a9f35 100%)',
    cardBg: 'linear-gradient(145deg, #ecfdf5 0%, #ffffff 55%, #f0fdf4 100%)',
    accentColor: '#059669',
    badgeBg: '#d1fae5',
    badgeText: '#065f46',
    borderColor: '#a7f3d0',
  },
  indigo: {
    headerGrad: 'linear-gradient(135deg, #0f172a 0%, #1e1b4b 55%, #312e81 100%)',
    cardBg: 'linear-gradient(145deg, #eef2ff 0%, #ffffff 58%, #f8fafc 100%)',
    accentColor: '#4f46e5',
    badgeBg: '#e0e7ff',
    badgeText: '#312e81',
    borderColor: '#c7d2fe',
  },
  amber: {
    headerGrad: 'linear-gradient(135deg, #78350f 0%, #b45309 55%, #d97706 100%)',
    cardBg: 'linear-gradient(145deg, #fffbeb 0%, #ffffff 58%, #fef3c7 100%)',
    accentColor: '#d97706',
    badgeBg: '#fef3c7',
    badgeText: '#92400e',
    borderColor: '#fcd34d',
  },
  crimson: {
    headerGrad: 'linear-gradient(135deg, #7f1d1d 0%, #991b1b 55%, #dc2626 100%)',
    cardBg: 'linear-gradient(145deg, #fef2f2 0%, #ffffff 58%, #fff1f2 100%)',
    accentColor: '#dc2626',
    badgeBg: '#fee2e2',
    badgeText: '#991b1b',
    borderColor: '#fecaca',
  },
  sky: {
    headerGrad: 'linear-gradient(135deg, #0c4a6e 0%, #0369a1 55%, #0284c7 100%)',
    cardBg: 'linear-gradient(145deg, #f0f9ff 0%, #ffffff 58%, #f8fafc 100%)',
    accentColor: '#0284c7',
    badgeBg: '#e0f2fe',
    badgeText: '#075985',
    borderColor: '#bae6fd',
  },
  purple: {
    headerGrad: 'linear-gradient(135deg, #4c1d95 0%, #6d28d9 55%, #7c3aed 100%)',
    cardBg: 'linear-gradient(145deg, #f5f3ff 0%, #ffffff 58%, #faf5ff 100%)',
    accentColor: '#7c3aed',
    badgeBg: '#ede9fe',
    badgeText: '#5b21b6',
    borderColor: '#ddd6fe',
  },
  slate: {
    headerGrad: 'linear-gradient(135deg, #0f172a 0%, #1e293b 55%, #334155 100%)',
    cardBg: 'linear-gradient(145deg, #f1f5f9 0%, #ffffff 58%, #f8fafc 100%)',
    accentColor: '#334155',
    badgeBg: '#e2e8f0',
    badgeText: '#0f172a',
    borderColor: '#cbd5e1',
  },
};

export function buildOtpEmailHtml(params: {
  code: string;
  purpose: OtpPurpose;
  recipientEmail: string;
  recipientName?: string | null;
  expiresMinutes?: number;
}): { subject: string; html: string; text: string } {
  const digits = String(params.code || '').replace(/\D/g, '').slice(0, 6).padEnd(6, '0').split('');
  const expiryMins = params.expiresMinutes || 10;
  const safeName = escapeHtml(params.recipientName || params.recipientEmail.split('@')[0] || 'Valued User');

  const meta =
    params.purpose === 'signup_verify'
      ? {
          subject: 'Verify Your Account — 6-Digit Security Code | Bingwa Data Solutions',
          badge: 'ACCOUNT EMAIL VERIFICATION',
          heading: 'Confirm Your Email Address',
          subtitle: 'Enter these 6 digits to verify your email and unlock your account & store setup.',
          theme: THEME_PALETTES.emerald,
        }
      : params.purpose === 'login_verify'
      ? {
          subject: 'Login Verification Code (6 Digits) | Bingwa Data Solutions',
          badge: 'SECURE LOGIN VERIFICATION',
          heading: 'Approve Your Sign-In Request',
          subtitle: 'A login attempt was initiated on your account. Enter the 6-digit verification card below to continue.',
          theme: THEME_PALETTES.indigo,
        }
      : params.purpose === 'email_change_verify'
      ? {
          subject: 'Confirm Your New Login Email (6-Digit OTP) | Bingwa Data Solutions',
          badge: 'NEW EMAIL CHANGE VERIFICATION',
          heading: 'Verify Your New Login Email',
          subtitle: 'Enter these 6 digits to confirm your new email address and replace your previous login email across your account and store.',
          theme: THEME_PALETTES.emerald,
        }
      : params.purpose === 'phone_change_verify'
      ? {
          subject: 'Confirm Phone Number Update (6-Digit OTP) | Bingwa Data Solutions',
          badge: 'PHONE NUMBER CHANGE VERIFICATION',
          heading: 'Confirm Your Phone Number Change',
          subtitle: 'Enter these 6 digits to approve updating your registered support & account phone number.',
          theme: THEME_PALETTES.amber,
        }
      : params.purpose === 'store_name_change_verify'
      ? {
          subject: 'Confirm Store Name Change (6-Digit OTP) | Bingwa Data Solutions',
          badge: 'STORE NAME CHANGE VERIFICATION',
          heading: 'Confirm Your Store Name Update',
          subtitle: 'Enter these 6 digits to verify and save your new store name across your storefront.',
          theme: THEME_PALETTES.purple,
        }
      : {
          subject: 'Password Reset Code (6 Digits) | Bingwa Data Solutions',
          badge: 'PASSWORD RESET CODE',
          heading: 'Reset Your Account Password',
          subtitle: 'Use this 6-digit verification code to confirm your identity and set a new strong password.',
          theme: THEME_PALETTES.sky,
        };

  const digitCardsHtml = digits
    .map(
      (d) => `
      <td style="padding:0 4px;">
        <div style="width:44px;height:56px;line-height:56px;text-align:center;background:linear-gradient(180deg,#ffffff 0%,#f1f5f9 100%);border:2px solid ${meta.theme.borderColor};border-radius:12px;font-family:'Courier New',Courier,monospace;font-size:28px;font-weight:900;color:#0f172a;box-shadow:0 6px 14px rgba(15,23,42,0.14);">
          ${escapeHtml(d)}
        </div>
      </td>`
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background-color:#eef2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:22px;overflow:hidden;border:1px solid #cbd5e1;box-shadow:0 18px 40px rgba(15,23,42,0.10);">
    <tr>
      <td style="background:${meta.theme.headerGrad};padding:28px 26px;color:#ffffff;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.16);border:1px solid rgba(255,255,255,0.28);font-size:10px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;">
          ${meta.badge}
        </div>
        <h1 style="margin:12px 0 6px;font-size:22px;font-weight:900;letter-spacing:-0.02em;color:#ffffff;">
          ${meta.heading}
        </h1>
        <p style="margin:0;font-size:13px;line-height:1.5;color:rgba(255,255,255,0.88);">
          Hello ${safeName}, ${meta.subtitle}
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:26px 24px;background:${meta.theme.cardBg};">
        <div style="background:#0f172a;border-radius:18px;padding:22px 16px;text-align:center;border:1px solid #1e293b;box-shadow:0 12px 26px rgba(15,23,42,0.18);">
          <div style="font-size:11px;font-weight:800;letter-spacing:0.16em;text-transform:uppercase;color:#94a3b8;margin-bottom:14px;">
            6-DIGIT VERIFICATION CODE
          </div>
          <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto;">
            <tr>${digitCardsHtml}</tr>
          </table>
          <div style="margin-top:14px;font-size:12px;font-weight:700;color:#cbd5e1;">
            Expires automatically in <span style="color:#34d399;">${expiryMins} minutes</span> &bull; Single-use only
          </div>
        </div>

        <div style="margin-top:18px;padding:16px;border-radius:12px;background:#ffffff;border:1px solid ${meta.theme.borderColor};font-size:12px;line-height:1.6;color:#475569;">
          <p style="margin:0 0 10px 0;">
            <strong style="color:#0f172a;">Security Notice:</strong> Never share this 6-digit code with anyone. VIDZIKO DATA HUB support will never call or text you to ask for your verification code. If you did not request this code, please ignore this email or update your password immediately.
          </p>
          <p style="margin:0 0 12px 0;">
            For any questions or concerns, contact our support team on <strong style="color:#0f172a;">0114429864</strong>.
          </p>
          <div style="margin:0;padding-top:10px;border-top:1px solid #e2e8f0;color:#334155;">
            Regards,<br />
            <strong style="color:#0f172a;">Edward Omulanya</strong><br />
            CEO — Vidziko Techs Solution
          </div>
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
        Sent officially by <strong>Bingwa Data Solutions</strong> (<a href="mailto:${SYSTEM_SENDER_EMAIL}" style="color:#059669;text-decoration:none;font-weight:700;">${SYSTEM_SENDER_EMAIL}</a>)
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `${meta.heading}\n\nHello ${params.recipientName || 'Customer'},\n${meta.subtitle}\n\nYour 6-digit verification code is: ${digits.join('')}\nThis code expires in ${expiryMins} minutes.\n\nSecurity Notice: Never share this 6-digit code with anyone. VIDZIKO DATA HUB support will never call or text you to ask for your verification code. If you did not request this code, please ignore this email or update your password immediately.\n\nFor any questions or concerns, contact our support team on 0114429864.\n\nRegards,\nEdward Omulanya\nCEO — Vidziko Techs Solution\n\nSent by Bingwa Data Solutions (${SYSTEM_SENDER_EMAIL}).`;

  return { subject: meta.subject, html, text };
}

export function buildNotificationCardEmailHtml(params: {
  title: string;
  message: string;
  badge: string;
  theme: NotificationCardTheme;
  details?: Array<{ label: string; value: string }>;
  ctaLabel?: string | null;
  ctaUrl?: string | null;
}): { html: string; text: string } {
  const palette = THEME_PALETTES[params.theme] || THEME_PALETTES.emerald;
  const safeTitle = escapeHtml(params.title);
  const safeMessage = escapeHtml(params.message);
  const safeBadge = escapeHtml(params.badge.toUpperCase());
  const sanitizedCtaUrl = sanitizeHttpUrlForEmail(params.ctaUrl);
  const validCtaUrl =
    sanitizedCtaUrl && sanitizedCtaUrl.toLowerCase().startsWith(OFFICIAL_EMAIL_BUTTON_URL.toLowerCase())
      ? sanitizedCtaUrl
      : params.ctaUrl || params.ctaLabel
      ? OFFICIAL_EMAIL_BUTTON_URL
      : null;

  const detailRows = (params.details || [])
    .filter((d) => d.label && d.value)
    .map(
      (d) => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:700;color:#64748b;width:40%;">${escapeHtml(d.label)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:800;color:#0f172a;text-align:right;word-break:break-word;">${escapeHtml(d.value)}</td>
      </tr>`
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background-color:#eef2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:22px;overflow:hidden;border:1px solid #cbd5e1;box-shadow:0 18px 40px rgba(15,23,42,0.10);">
    <tr>
      <td style="background:${palette.headerGrad};padding:26px;color:#ffffff;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.28);font-size:10px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;">
          ${safeBadge}
        </div>
        <h1 style="margin:12px 0 4px;font-size:21px;font-weight:900;letter-spacing:-0.02em;color:#ffffff;">
          ${safeTitle}
        </h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;background:${palette.cardBg};">
        <div style="background:#ffffff;border:1px solid ${palette.borderColor};border-radius:16px;padding:18px;box-shadow:0 6px 18px rgba(15,23,42,0.05);">
          <p style="margin:0;font-size:14px;line-height:1.6;color:#1e293b;font-weight:600;">
            ${safeMessage}
          </p>
          ${
            detailRows
              ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:16px;border-collapse:collapse;background:#f8fafc;border-radius:10px;overflow:hidden;border:1px solid #e2e8f0;">${detailRows}</table>`
              : ''
          }
          ${
            validCtaUrl && params.ctaLabel
              ? `<div style="margin-top:18px;text-align:center;">
                  <a href="${escapeHtml(validCtaUrl)}" style="display:inline-block;padding:12px 24px;border-radius:12px;background:${palette.accentColor};color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;">
                    ${escapeHtml(params.ctaLabel)}
                  </a>
                </div>`
              : ''
          }
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
        Bingwa Data Solutions Notification Center &bull; Official Mail: <a href="mailto:${SYSTEM_SENDER_EMAIL}" style="color:${palette.accentColor};text-decoration:none;font-weight:700;">${SYSTEM_SENDER_EMAIL}</a>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const detailsText = (params.details || [])
    .filter((d) => d.label && d.value)
    .map((d) => `- ${d.label}: ${d.value}`)
    .join('\n');

  const text = `[${params.badge.toUpperCase()}] ${params.title}\n\n${params.message}${
    detailsText ? `\n\n${detailsText}` : ''
  }${validCtaUrl ? `\n\nOpen: ${validCtaUrl}` : ''}\n\nBingwa Data Solutions (${SYSTEM_SENDER_EMAIL})`;

  return { html, text };
}

export async function dispatchUserNotificationAndEmail(params: {
  uid?: string | null;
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
  sendEmail?: boolean;
  attachments?: EmailAttachmentPayload[];
  metadata?: Record<string, any>;
}): Promise<{ notificationId: string; emailSent: boolean; emailError?: string }> {
  const db = getSqliteDb();
  const notifId = `NTF-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const theme: NotificationCardTheme =
    params.cardTheme ||
    (params.type === 'error'
      ? 'crimson'
      : params.type === 'warning'
      ? 'amber'
      : params.type === 'info'
      ? 'indigo'
      : 'emerald');
  const badge = params.badge || params.category.replace(/_/g, ' ').toUpperCase();

  let emailSent = false;
  let emailError: string | undefined;

  if (params.sendEmail !== false && params.recipientEmail && params.recipientEmail.includes('@')) {
    const built = buildNotificationCardEmailHtml({
      title: params.title,
      message: params.message,
      badge,
      theme,
      details: params.details,
      ctaLabel: params.ctaLabel,
      ctaUrl: params.ctaUrl,
    });
    const emailRes = await sendSystemEmail({
      to: params.recipientEmail,
      subject: `${params.title} — Bingwa Data Solutions`,
      html: built.html,
      text: built.text,
      category: params.category,
      attachments: params.attachments,
    });
    emailSent = emailRes.ok;
    emailError = emailRes.error;
  }

  const doc = {
    id: notifId,
    userId: params.uid || null,
    recipientEmail: params.recipientEmail ? String(params.recipientEmail).trim().toLowerCase() : null,
    title: params.title,
    message: params.message,
    type: params.type,
    category: params.category,
    badge,
    cardTheme: theme,
    details: params.details || [],
    ctaLabel: params.ctaLabel || null,
    ctaUrl: sanitizeHttpUrlForEmail(params.ctaUrl),
    emailSent,
    isRead: false,
    metadata: params.metadata || null,
    createdAt: nowIso,
  };

  try {
    db.prepare(`
      INSERT INTO notifications (id, user_id, title, message, type, is_read, created_at, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(notifId, params.uid || null, params.title, params.message, params.type, 0, nowIso, JSON.stringify(doc));
  } catch (err) {
    console.warn('[Notification Persist Warning]:', err);
  }

  return { notificationId: notifId, emailSent, emailError };
}

function hashOtpCode(code: string, saltHex: string): string {
  return crypto.scryptSync(code, saltHex, 32).toString('hex');
}

export async function createAndSendEmailOtp(params: {
  email: string;
  purpose: OtpPurpose;
  uid?: string | null;
  recipientName?: string | null;
  ttlMinutes?: number;
}): Promise<
  | { ok: true; otpId: string; maskedEmail: string; expiresInSeconds: number }
  | { ok: false; status: number; code: string; message: string }
> {
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, status: 400, code: 'INVALID_EMAIL', message: 'Please provide a valid email address.' };
  }

  const db = getSqliteDb();
  const tenMinsAgoIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recentCountRow = db
    .prepare(
      'SELECT COUNT(*) AS c FROM email_otps WHERE LOWER(email) = ? AND purpose = ? AND created_at >= ?'
    )
    .get(cleanEmail, params.purpose, tenMinsAgoIso) as { c: number };

  if ((recentCountRow?.c || 0) >= 5) {
    return {
      ok: false,
      status: 429,
      code: 'OTP_RATE_LIMIT',
      message: 'Too many OTP requests. Please wait a few minutes before requesting another code.',
    };
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(16).toString('hex');
  const codeHash = hashOtpCode(code, salt);
  const ttlMins = Math.max(5, Math.min(30, Number(params.ttlMinutes || 10)));
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + ttlMins * 60 * 1000).toISOString();
  const otpId = `OTP-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  // Send OTP email first via bingwadatasolutions@gmail.com
  const rendered = buildOtpEmailHtml({
    code,
    purpose: params.purpose,
    recipientEmail: cleanEmail,
    recipientName: params.recipientName,
    expiresMinutes: ttlMins,
  });

  const emailRes = await sendSystemEmail({
    to: cleanEmail,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    category: `otp_${params.purpose}`,
  });

  if (!emailRes.ok) {
    return {
      ok: false,
      status: emailRes.unconfigured ? 503 : 502,
      code: emailRes.unconfigured ? 'SMTP_NOT_CONFIGURED' : 'OTP_EMAIL_FAILED',
      message:
        emailRes.error ||
        `Unable to send verification OTP from ${SYSTEM_SENDER_EMAIL}. Check SMTP settings.`,
    };
  }

  // Invalidate older unconsumed OTPs for same email + purpose
  db.prepare(
    'UPDATE email_otps SET consumed_at = ? WHERE LOWER(email) = ? AND purpose = ? AND consumed_at IS NULL'
  ).run(nowIso, cleanEmail, params.purpose);

  db.prepare(`
    INSERT INTO email_otps (id, email, purpose, uid, code_hash, salt, attempts, max_attempts, expires_at, verified_at, consumed_at, created_at, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    otpId,
    cleanEmail,
    params.purpose,
    params.uid || null,
    codeHash,
    salt,
    0,
    5,
    expiresAtIso,
    null,
    null,
    nowIso,
    JSON.stringify({ id: otpId, email: cleanEmail, purpose: params.purpose, uid: params.uid || null, createdAt: nowIso })
  );

  // Also record a sanitized notification card (never include the 6-digit code in DB notifications)
  if (params.uid) {
    await dispatchUserNotificationAndEmail({
      uid: params.uid,
      recipientEmail: null,
      sendEmail: false,
      title:
        params.purpose === 'login_verify'
          ? 'Login Verification Code Dispatched'
          : params.purpose === 'password_reset'
          ? 'Password Reset OTP Requested'
          : params.purpose === 'email_change_verify'
          ? 'New Email Verification OTP Sent'
          : params.purpose === 'phone_change_verify'
          ? 'Phone Change Verification OTP Sent'
          : params.purpose === 'store_name_change_verify'
          ? 'Store Name Change Verification OTP Sent'
          : 'Account Email Verification Sent',
      message: `A 6-digit security verification code was emailed to ${maskEmailAddress(cleanEmail)} from ${SYSTEM_SENDER_EMAIL}.`,
      type: 'info',
      category: `otp_${params.purpose}`,
      badge: 'SECURITY OTP',
      cardTheme: 'indigo',
    }).catch(() => {});
  }

  return {
    ok: true,
    otpId,
    maskedEmail: maskEmailAddress(cleanEmail),
    expiresInSeconds: ttlMins * 60,
  };
}

export function verifyEmailOtpCode(params: {
  email: string;
  purpose: OtpPurpose;
  code: string;
  consume?: boolean;
}):
  | { ok: true; otpId: string; uid?: string | null; email: string }
  | { ok: false; status: number; code: string; message: string } {
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  const cleanCode = String(params.code || '').replace(/\D/g, '').trim();

  if (!cleanEmail || !/^\d{6}$/.test(cleanCode)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OTP_FORMAT',
      message: 'Please enter the exact 6-digit verification code sent to your email.',
    };
  }

  const db = getSqliteDb();
  const row = db
    .prepare(`
      SELECT id, email, uid, code_hash, salt, attempts, max_attempts, expires_at, consumed_at
      FROM email_otps
      WHERE LOWER(email) = ? AND purpose = ? AND consumed_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
    `)
    .get(cleanEmail, params.purpose) as
    | {
        id: string;
        email: string;
        uid: string | null;
        code_hash: string;
        salt: string;
        attempts: number;
        max_attempts: number;
        expires_at: string;
        consumed_at: string | null;
      }
    | undefined;

  if (!row) {
    return {
      ok: false,
      status: 400,
      code: 'OTP_NOT_FOUND',
      message: 'No active verification code found. Please request a new 6-digit OTP code.',
    };
  }

  const nowMs = Date.now();
  const expMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    db.prepare('UPDATE email_otps SET consumed_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    return {
      ok: false,
      status: 400,
      code: 'OTP_EXPIRED',
      message: 'This 6-digit code has expired. Please request a fresh verification code.',
    };
  }

  if (row.attempts >= row.max_attempts) {
    return {
      ok: false,
      status: 429,
      code: 'OTP_MAX_ATTEMPTS',
      message: 'Too many incorrect attempts. Please request a new 6-digit code.',
    };
  }

  const expectedBuf = Buffer.from(row.code_hash, 'hex');
  const candidateBuf = Buffer.from(hashOtpCode(cleanCode, row.salt), 'hex');
  const isMatch =
    expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf);

  if (!isMatch) {
    const nextAttempts = row.attempts + 1;
    db.prepare('UPDATE email_otps SET attempts = ? WHERE id = ?').run(nextAttempts, row.id);
    const remaining = Math.max(0, row.max_attempts - nextAttempts);
    return {
      ok: false,
      status: 400,
      code: 'OTP_MISMATCH',
      message:
        remaining > 0
          ? `Incorrect 6-digit verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
          : 'Maximum verification attempts exceeded. Please request a new 6-digit code.',
    };
  }

  const nowIso = new Date().toISOString();
  if (params.consume !== false) {
    db.prepare('UPDATE email_otps SET verified_at = ?, consumed_at = ? WHERE id = ?').run(nowIso, nowIso, row.id);
  } else {
    db.prepare('UPDATE email_otps SET verified_at = ? WHERE id = ?').run(nowIso, row.id);
  }

  return {
    ok: true,
    otpId: row.id,
    uid: row.uid,
    email: row.email,
  };
}

export function buildStoreDocumentsEmailHtml(params: {
  storeName: string;
  storeNumber: string;
  ownerName: string;
  ownerEmail: string;
  contactPhone: string;
  contactEmail: string;
  planName: string;
  amount: number;
  activationDate: string;
  expiryDate: string;
  storeUrl: string;
  licenseUrl?: string;
  attachmentNames: string[];
}): { subject: string; html: string; text: string } {
  const safeStoreUrl = OFFICIAL_EMAIL_BUTTON_URL;
  const safeLicUrl = params.licenseUrl ? OFFICIAL_EMAIL_BUTTON_URL : null;
  const attachListHtml = params.attachmentNames
    .map(
      (n) =>
        `<li style="margin:4px 0;font-size:12px;font-weight:700;color:#065f46;">&#10003; ${escapeHtml(n)}</li>`
    )
    .join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background-color:#eef2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:22px;overflow:hidden;border:1px solid #cbd5e1;box-shadow:0 20px 44px rgba(15,23,42,0.12);">
    <tr>
      <td style="background:linear-gradient(135deg,#064e3b 0%,#047857 50%,#0a9f35 100%);padding:28px 26px;color:#ffffff;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.3);font-size:10px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;">
          STORE CREATED &amp; SUBSCRIPTION ACTIVE
        </div>
        <h1 style="margin:12px 0 4px;font-size:23px;font-weight:900;color:#ffffff;">
          Welcome to ${escapeHtml(params.storeName)}!
        </h1>
        <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.9);">
          Store ID <strong>${escapeHtml(params.storeNumber)}</strong> is live and verified. Your official store documents and certificates are attached below.
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;background:linear-gradient(155deg,#ecfdf5 0%,#ffffff 50%,#f8fafc 100%);">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#ffffff;border:1px solid #d1fae5;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Store Number</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:13px;color:#059669;font-weight:900;text-align:right;">${escapeHtml(params.storeNumber)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Store Owner</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.ownerName)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Owner &amp; Contact Email</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.ownerEmail)}${params.contactEmail && params.contactEmail !== params.ownerEmail ? ` / ${escapeHtml(params.contactEmail)}` : ''}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Contact Phone</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.contactPhone)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Subscription Plan</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.planName)} (${params.amount > 0 ? `KSh ${Number(params.amount).toLocaleString()}` : 'Free Plan'})</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Activated / Expires</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.activationDate)} &rarr; ${escapeHtml(params.expiryDate)}</td>
          </tr>
        </table>

        ${
          attachListHtml
            ? `<div style="margin-top:16px;padding:14px 16px;border-radius:14px;background:#ecfdf5;border:1px solid #a7f3d0;">
                <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#065f46;margin-bottom:6px;">
                  Attached Official Documents
                </div>
                <ul style="margin:0;padding-left:16px;list-style:none;">${attachListHtml}</ul>
              </div>`
            : ''
        }

        <div style="margin-top:18px;text-align:center;">
          <a href="${escapeHtml(safeStoreUrl)}" style="display:inline-block;padding:12px 24px;border-radius:12px;background:#0a9f35;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;margin-right:8px;">
            Open My Storefront
          </a>
          ${
            safeLicUrl
              ? `<a href="${escapeHtml(safeLicUrl)}" style="display:inline-block;padding:12px 20px;border-radius:12px;background:#0f172a;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;">
                  Verify Store License
                </a>`
              : ''
          }
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
        Official Store Documents issued by <strong>Bingwa Data Solutions</strong> &bull; <a href="mailto:${SYSTEM_SENDER_EMAIL}" style="color:#059669;text-decoration:none;font-weight:700;">${SYSTEM_SENDER_EMAIL}</a>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `Store Activated: ${params.storeName} (${params.storeNumber})\nOwner: ${params.ownerName}\nPlan: ${params.planName}\nActivated: ${params.activationDate}\nExpires: ${params.expiryDate}\nStore URL: ${OFFICIAL_EMAIL_BUTTON_URL}\nAttachments: ${params.attachmentNames.join(', ')}\n\nSent by Bingwa Data Solutions (${SYSTEM_SENDER_EMAIL}).`;

  return {
    subject: `Store Documents & Activation Details: ${params.storeName} (${params.storeNumber})`,
    html,
    text,
  };
}

export interface DailySalesReportLineItem {
  orderId: string;
  timeLabel: string;
  storeName: string;
  bundleName: string;
  buyerPhoneMasked: string;
  saleAmount: number;
  commissionAmount: number;
  mpesaRef: string;
}

export function buildAccountDetailsEmailHtml(params: {
  fullName: string;
  email: string;
  phone: string;
  uid: string;
  role: string;
  status: string;
  totalOrders: number;
  walletAvailable: number;
  walletCredited: number;
  walletWithdrawn: number;
  storeInfo?: {
    storeName: string;
    storeNumber: string;
    storeUrl: string;
    planName: string;
    status: string;
    expiresAt: string;
  } | null;
  portalUrl: string;
  attachmentNames: string[];
}): { subject: string; html: string; text: string } {
  const safePortalUrl = OFFICIAL_EMAIL_BUTTON_URL;
  const safeStoreUrl = params.storeInfo ? OFFICIAL_EMAIL_BUTTON_URL : null;
  const attachListHtml = params.attachmentNames
    .map(
      (name) =>
        `<li style="margin:4px 0;font-size:12px;color:#065f46;font-weight:700;">&#128206; ${escapeHtml(name)}</li>`
    )
    .join('');

  const storeBlockHtml = params.storeInfo
    ? `<div style="margin-top:16px;padding:14px 16px;border-radius:14px;background:#eff6ff;border:1px solid #bfdbfe;">
        <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#1e40af;margin-bottom:8px;">
          Linked Storefront Summary
        </div>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
          <tr>
            <td style="padding:5px 0;font-size:12px;color:#475569;font-weight:700;">Store &amp; ID</td>
            <td style="padding:5px 0;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.storeInfo.storeName)} (${escapeHtml(params.storeInfo.storeNumber)})</td>
          </tr>
          <tr>
            <td style="padding:5px 0;font-size:12px;color:#475569;font-weight:700;">Plan &amp; Status</td>
            <td style="padding:5px 0;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.storeInfo.planName)} &bull; ${escapeHtml(params.storeInfo.status)}</td>
          </tr>
          <tr>
            <td style="padding:5px 0;font-size:12px;color:#475569;font-weight:700;">Expires</td>
            <td style="padding:5px 0;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.storeInfo.expiresAt)}</td>
          </tr>
        </table>
      </div>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background-color:#eef2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:22px;overflow:hidden;border:1px solid #cbd5e1;box-shadow:0 20px 44px rgba(15,23,42,0.12);">
    <tr>
      <td style="background:linear-gradient(135deg,#0f172a 0%,#064e3b 55%,#0a9f35 100%);padding:28px 26px;color:#ffffff;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.3);font-size:10px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;">
          OFFICIAL ACCOUNT DETAILS &amp; PDF STATEMENT
        </div>
        <h1 style="margin:12px 0 4px;font-size:23px;font-weight:900;color:#ffffff;">
          Hello ${escapeHtml(params.fullName)}!
        </h1>
        <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.9);">
          Here is your requested copy of your Bingwa Data Solutions account details, wallet balances, and official PDFs.
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;background:linear-gradient(155deg,#ecfdf5 0%,#ffffff 50%,#f8fafc 100%);">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:#ffffff;border:1px solid #d1fae5;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Account Name</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.fullName)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Registered Email</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.email)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Phone Number</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#0f172a;font-weight:800;text-align:right;">${escapeHtml(params.phone)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Account UID</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:11px;font-family:monospace;color:#334155;font-weight:700;text-align:right;">${escapeHtml(params.uid)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#64748b;font-weight:700;">Role &amp; Status</td>
            <td style="padding:10px 14px;border-bottom:1px solid #f1f5f9;font-size:12px;color:#059669;font-weight:900;text-align:right;">${escapeHtml(params.role.toUpperCase())} &bull; ${escapeHtml(params.status.toUpperCase())}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;font-size:12px;color:#64748b;font-weight:700;">Commission Wallet</td>
            <td style="padding:10px 14px;font-size:12px;color:#059669;font-weight:900;text-align:right;">Available: KSh ${Number(params.walletAvailable).toLocaleString()} (Credited: KSh ${Number(params.walletCredited).toLocaleString()})</td>
          </tr>
        </table>

        ${storeBlockHtml}

        ${
          attachListHtml
            ? `<div style="margin-top:16px;padding:14px 16px;border-radius:14px;background:#ecfdf5;border:1px solid #a7f3d0;">
                <div style="font-size:11px;font-weight:900;text-transform:uppercase;letter-spacing:0.06em;color:#065f46;margin-bottom:6px;">
                  Attached Official PDFs &amp; QR Files
                </div>
                <ul style="margin:0;padding-left:16px;list-style:none;">${attachListHtml}</ul>
              </div>`
            : ''
        }

        <div style="margin-top:18px;text-align:center;">
          <a href="${escapeHtml(safePortalUrl)}" style="display:inline-block;padding:12px 24px;border-radius:12px;background:#0a9f35;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;margin-right:8px;">
            Open Account Portal
          </a>
          ${
            safeStoreUrl
              ? `<a href="${escapeHtml(safeStoreUrl)}" style="display:inline-block;padding:12px 20px;border-radius:12px;background:#0f172a;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;">
                  Open Storefront
                </a>`
              : ''
          }
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
        Official Account Record issued by <strong>Bingwa Data Solutions</strong> &bull; <a href="mailto:${SYSTEM_SENDER_EMAIL}" style="color:#059669;text-decoration:none;font-weight:700;">${SYSTEM_SENDER_EMAIL}</a>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `Bingwa Data Solutions — Account Details\nName: ${params.fullName}\nEmail: ${params.email}\nPhone: ${params.phone}\nUID: ${params.uid}\nRole/Status: ${params.role} / ${params.status}\nOrders Completed: ${params.totalOrders}\nWallet Available: KSh ${Number(params.walletAvailable).toLocaleString()}\nAttachments: ${params.attachmentNames.join(', ')}\n\nSent by Bingwa Data Solutions (${SYSTEM_SENDER_EMAIL}).`;

  return {
    subject: `Your Account Details & Official PDFs — ${params.fullName}`,
    html,
    text,
  };
}

export function buildAdminBroadcastEmailHtml(params: {
  subject: string;
  message: string;
  recipientName?: string | null;
  cardColor: NotificationCardTheme;
}): { subject: string; html: string; text: string } {
  const palette = THEME_PALETTES[params.cardColor] || THEME_PALETTES.emerald;
  const safeSubject = escapeHtml(params.subject.trim() || 'Official Announcement');
  const safeName = escapeHtml(params.recipientName || 'Valued Member');
  const safeMessageHtml = escapeHtml(params.message.trim()).replace(/\r?\n/g, '<br />');
  const buttonUrl = OFFICIAL_EMAIL_BUTTON_URL;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background-color:#eef2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:22px;overflow:hidden;border:1px solid ${palette.borderColor};box-shadow:0 20px 44px rgba(15,23,42,0.12);">
    <tr>
      <td style="background:${palette.headerGrad};padding:28px 26px;color:#ffffff;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.3);font-size:10px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;">
          VIDZIKO DATA HUB &bull; OFFICIAL COMMUNICATION
        </div>
        <h1 style="margin:12px 0 4px;font-size:22px;font-weight:900;letter-spacing:-0.02em;color:#ffffff;">
          ${safeSubject}
        </h1>
        <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.9);">
          Dear ${safeName},
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:26px 24px;background:${palette.cardBg};">
        <div style="background:${palette.headerGrad};border-radius:18px;padding:2px;box-shadow:0 10px 26px rgba(15,23,42,0.10);">
          <div style="background:${palette.cardBg};border-radius:16px;padding:22px 20px;">
            <div style="font-size:14px;line-height:1.7;color:#0f172a;font-weight:600;">
              ${safeMessageHtml}
            </div>
            <div style="margin-top:22px;text-align:center;">
              <a href="${escapeHtml(buttonUrl)}" style="display:inline-block;padding:13px 28px;border-radius:12px;background:${palette.accentColor};color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;box-shadow:0 6px 16px rgba(15,23,42,0.14);">
                Visit Vidziko Data Hub (vidzikodatahub.co.ke)
              </a>
            </div>
          </div>
        </div>

        <div style="margin-top:18px;padding:16px;border-radius:12px;background:#ffffff;border:1px solid ${palette.borderColor};font-size:12px;line-height:1.6;color:#475569;">
          <p style="margin:0 0 8px 0;">
            <strong style="color:#0f172a;">Security Notice / Disclaimer:</strong> This official communication was sent by VIDZIKO DATA HUB. Never share your 6-digit OTP verification codes, account password, or M-Pesa PIN with anyone. Our support team will never call or text you to ask for your secret verification codes or PIN.
          </p>
          <p style="margin:0 0 10px 0;">
            For any questions or concerns, contact our support team on <strong style="color:#0f172a;">0114429864</strong> or visit <a href="${escapeHtml(buttonUrl)}" style="color:${palette.accentColor};font-weight:700;text-decoration:none;">vidzikodatahub.co.ke</a>.
          </p>
          <div style="margin:0;padding-top:10px;border-top:1px solid #e2e8f0;color:#334155;">
            Regards,<br />
            <strong style="color:#0f172a;">Edward Omulanya</strong><br />
            CEO — Vidziko Techs Solution
          </div>
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
        Official Broadcast from <strong>Bingwa Data Solutions</strong> &bull; <a href="mailto:${SYSTEM_SENDER_EMAIL}" style="color:${palette.accentColor};text-decoration:none;font-weight:700;">${SYSTEM_SENDER_EMAIL}</a>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `${params.subject}\n\nDear ${params.recipientName || 'Valued Member'},\n\n${params.message.trim()}\n\nVisit: ${buttonUrl}\n\nSecurity Notice / Disclaimer: Never share your 6-digit verification codes, account password, or M-Pesa PIN with anyone. Contact our support team on 0114429864.\n\nRegards,\nEdward Omulanya\nCEO — Vidziko Techs Solution\n(${SYSTEM_SENDER_EMAIL})`;

  return {
    subject: params.subject.trim(),
    html,
    text,
  };
}

export function buildDailySalesReportEmailHtml(params: {
  recipientName: string;
  recipientEmail: string;
  reportDate: string;
  storeNames: string[];
  totalOrders: number;
  totalSalesAmount: number;
  totalCommissionEarned: number;
  walletAvailable: number;
  commissionSharePercent: number;
  lineItems: DailySalesReportLineItem[];
  portalUrl: string;
}): { subject: string; html: string; text: string } {
  const safePortalUrl = OFFICIAL_EMAIL_BUTTON_URL;
  const rowsHtml =
    params.lineItems.length > 0
      ? params.lineItems
          .slice(0, 60)
          .map(
            (item, idx) => `
          <tr style="background:${idx % 2 === 0 ? '#ffffff' : '#f8fafc'};">
            <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#475569;">${escapeHtml(item.timeLabel)}</td>
            <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#0f172a;font-weight:700;">
              ${escapeHtml(item.bundleName)}
              <div style="font-size:10px;color:#64748b;font-weight:600;">${escapeHtml(item.storeName)} &bull; ${escapeHtml(item.buyerPhoneMasked)}</div>
            </td>
            <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;font-size:11px;font-family:monospace;color:#334155;">${escapeHtml(item.mpesaRef)}</td>
            <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#0f172a;font-weight:800;text-align:right;">KSh ${Number(item.saleAmount).toLocaleString()}</td>
            <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;font-size:11px;color:#059669;font-weight:900;text-align:right;">+KSh ${Number(item.commissionAmount).toLocaleString()}</td>
          </tr>`
          )
          .join('')
      : `<tr><td colspan="5" style="padding:18px;text-align:center;font-size:12px;color:#64748b;">No completed sales were recorded on ${escapeHtml(params.reportDate)}.</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background-color:#eef2f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:22px;overflow:hidden;border:1px solid #cbd5e1;box-shadow:0 20px 44px rgba(15,23,42,0.12);">
    <tr>
      <td style="background:linear-gradient(135deg,#0f172a 0%,#064e3b 52%,#0a9f35 100%);padding:28px 26px;color:#ffffff;">
        <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.18);border:1px solid rgba(255,255,255,0.3);font-size:10px;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#ffffff;">
          DAILY SALES &amp; COMMISSION REPORT (${escapeHtml(params.reportDate)})
        </div>
        <h1 style="margin:12px 0 4px;font-size:23px;font-weight:900;color:#ffffff;">
          Daily Performance Summary
        </h1>
        <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.9);">
          Prepared for <strong>${escapeHtml(params.recipientName)}</strong> &bull; Stores: ${escapeHtml(params.storeNames.join(', ') || 'Storefront')}
        </p>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;background:linear-gradient(155deg,#f0fdf4 0%,#ffffff 55%,#f8fafc 100%);">
        <table role="presentation" width="100%" cellspacing="8" cellpadding="0" style="margin:0 -8px 16px;">
          <tr>
            <td width="33%" style="background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:12px 14px;">
              <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#64748b;">Sales Count</div>
              <div style="font-size:20px;font-weight:900;color:#0f172a;margin-top:4px;">${params.totalOrders}</div>
            </td>
            <td width="33%" style="background:#ffffff;border:1px solid #bae6fd;border-radius:14px;padding:12px 14px;">
              <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#0369a1;">Gross Sales</div>
              <div style="font-size:20px;font-weight:900;color:#0f172a;margin-top:4px;">KSh ${Number(params.totalSalesAmount).toLocaleString()}</div>
            </td>
            <td width="34%" style="background:#ecfdf5;border:1px solid #6ee7b7;border-radius:14px;padding:12px 14px;">
              <div style="font-size:10px;font-weight:800;text-transform:uppercase;color:#047857;">Commission (${params.commissionSharePercent}%)</div>
              <div style="font-size:20px;font-weight:900;color:#059669;margin-top:4px;">+KSh ${Number(params.totalCommissionEarned).toLocaleString()}</div>
            </td>
          </tr>
        </table>

        <div style="margin-bottom:16px;padding:12px 16px;border-radius:14px;background:#0f172a;color:#ffffff;font-size:12px;">
          <span style="color:#cbd5e1;">Available Commission Wallet Balance:</span>
          <strong style="color:#4ade80;font-size:14px;margin-left:6px;">KSh ${Number(params.walletAvailable).toLocaleString()}</strong>
        </div>

        <div style="border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;background:#ffffff;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
            <thead>
              <tr style="background:#f1f5f9;">
                <th style="padding:9px 10px;font-size:10px;font-weight:800;text-transform:uppercase;color:#475569;text-align:left;">Time</th>
                <th style="padding:9px 10px;font-size:10px;font-weight:800;text-transform:uppercase;color:#475569;text-align:left;">Offer &amp; Store</th>
                <th style="padding:9px 10px;font-size:10px;font-weight:800;text-transform:uppercase;color:#475569;text-align:left;">M-Pesa Ref</th>
                <th style="padding:9px 10px;font-size:10px;font-weight:800;text-transform:uppercase;color:#475569;text-align:right;">Sale</th>
                <th style="padding:9px 10px;font-size:10px;font-weight:800;text-transform:uppercase;color:#475569;text-align:right;">Comm</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>

        <div style="margin-top:18px;text-align:center;">
          <a href="${escapeHtml(safePortalUrl)}" style="display:inline-block;padding:12px 26px;border-radius:12px;background:#0a9f35;color:#ffffff;font-size:13px;font-weight:800;text-decoration:none;">
            Open Store Wallet &amp; Dashboard
          </a>
        </div>
      </td>
    </tr>
    <tr>
      <td style="padding:16px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#64748b;text-align:center;">
        Automated Daily Sales &amp; Commission Report from <strong>Bingwa Data Solutions</strong> &bull; <a href="mailto:${SYSTEM_SENDER_EMAIL}" style="color:#059669;text-decoration:none;font-weight:700;">${SYSTEM_SENDER_EMAIL}</a>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = `Daily Sales & Commission Report (${params.reportDate})\nRecipient: ${params.recipientName}\nStores: ${params.storeNames.join(', ')}\nSales Count: ${params.totalOrders}\nGross Sales: KSh ${Number(params.totalSalesAmount).toLocaleString()}\nCommission Earned (${params.commissionSharePercent}%): KSh ${Number(params.totalCommissionEarned).toLocaleString()}\nAvailable Wallet Balance: KSh ${Number(params.walletAvailable).toLocaleString()}\n\nSent by Bingwa Data Solutions (${SYSTEM_SENDER_EMAIL}).`;

  return {
    subject: `Daily Sales & Commission Report (${params.reportDate}) — KSh ${Number(params.totalCommissionEarned).toLocaleString()} Earned`,
    html,
    text,
  };
}

