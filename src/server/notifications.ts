import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import nodemailer from 'nodemailer';
import { DATA_DIR, db, initSchema, isDatabaseRestoreInProgress, REPORTS_DIR } from './db.ts';
import type { ReportDeliveryContext, ReportDeliveryResult, ReportDeliveryTransport } from './reportScheduler.ts';

export type SmtpSecurityMode = 'starttls' | 'tls' | 'none';
export type WebhookFormat = 'json' | 'slack' | 'teams';
export type AlertMinSeverity = 'info' | 'warning' | 'critical';
export type ReportDeliveryChannel = 'email' | 'webhook' | 'both' | 'archive_only';

export interface NotificationSettingsRow {
  id: number;
  smtp_enabled: number;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: SmtpSecurityMode;
  smtp_username: string;
  smtp_password_enc: string | null;
  smtp_from: string;
  smtp_reject_unauthorized: number;
  webhook_enabled: number;
  webhook_format: WebhookFormat;
  webhook_url: string;
  webhook_secret_enc: string | null;
  webhook_allow_http: number;
  alerts_email_enabled: number;
  alerts_webhook_enabled: number;
  alerts_min_severity: AlertMinSeverity;
  alerts_recipients: string;
  alerts_cooldown_sec: number;
  updated_by: string | null;
  updated_at: string;
}

export interface PublicNotificationSettings {
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: SmtpSecurityMode;
  smtpUsername: string;
  hasSmtpPassword: boolean;
  smtpFrom: string;
  smtpRejectUnauthorized: boolean;
  webhookEnabled: boolean;
  webhookFormat: WebhookFormat;
  webhookUrl: string;
  hasWebhookSecret: boolean;
  webhookAllowHttp: boolean;
  alertsEmailEnabled: boolean;
  alertsWebhookEnabled: boolean;
  alertsMinSeverity: AlertMinSeverity;
  alertsRecipients: string;
  alertsCooldownSec: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface UpdateNotificationSettingsInput {
  smtpEnabled?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: SmtpSecurityMode;
  smtpUsername?: string;
  smtpPassword?: string;
  clearSmtpPassword?: boolean;
  smtpFrom?: string;
  smtpRejectUnauthorized?: boolean;
  webhookEnabled?: boolean;
  webhookFormat?: WebhookFormat;
  webhookUrl?: string;
  webhookSecret?: string;
  clearWebhookSecret?: boolean;
  webhookAllowHttp?: boolean;
  alertsEmailEnabled?: boolean;
  alertsWebhookEnabled?: boolean;
  alertsMinSeverity?: AlertMinSeverity;
  alertsRecipients?: string;
  alertsCooldownSec?: number;
}

export interface DeliveryRecord {
  id: number;
  event_kind: 'alert' | 'report' | 'test';
  channel: 'email' | 'webhook';
  target: string;
  subject: string;
  payload_json: string;
  attachment_path: string | null;
  attachment_name: string | null;
  alert_event_id: number | null;
  schedule_id: number | null;
  status: 'pending' | 'retry_pending' | 'sent' | 'failed';
  attempt_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  response_code: number | null;
  created_at: string;
  sent_at: string | null;
}

const SEVERITY_RANK: Record<string, number> = {
  info: 1,
  warning: 2,
  critical: 3,
};

const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 15_000;
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  '100.100.100.200',
  '0.0.0.0',
  '::',
]);
const EMAIL_REGEX = /^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/;

let cachedKey: Buffer | null = null;
let cachedKeySource: string | null = null;

function getEncryptionKey(): Buffer {
  const envSecret = process.env.SMDR_DELIVERY_SECRET?.trim() || process.env.SMDR_SESSION_SECRET?.trim() || '';
  const sourceKey = envSecret ? `env:${envSecret}` : `file:${DATA_DIR}`;
  if (cachedKey && cachedKeySource === sourceKey) {
    return cachedKey;
  }

  if (envSecret) {
    cachedKey = crypto.scryptSync(envSecret, 'smdr-insight-delivery-v1', 32);
    cachedKeySource = sourceKey;
    return cachedKey;
  }

  const keyFile = path.join(DATA_DIR, '.delivery-key');
  try {
    let keyStat: fs.Stats | null = null;
    try {
      keyStat = fs.lstatSync(keyFile);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw statErr;
      }
    }
    if (keyStat) {
      if (keyStat.isSymbolicLink() || !keyStat.isFile()) {
        throw new Error('Delivery encryption key path must be a regular file.');
      }
      const raw = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(raw)) {
        cachedKey = Buffer.from(raw, 'hex');
        cachedKeySource = sourceKey;
        return cachedKey;
      }
      throw new Error('Existing delivery encryption key file is invalid.');
    }
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600, flag: 'wx' });
    try {
      fs.chmodSync(keyFile, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX chmod
    }
    cachedKey = generated;
    cachedKeySource = sourceKey;
    return cachedKey;
  } catch (err) {
    console.warn(
      '[notifications] Unable to persist delivery encryption key; falling back to an ephemeral in-memory key. Encrypted credentials will need to be re-entered after restart.',
      err instanceof Error ? err.message : String(err)
    );
    cachedKey = crypto.randomBytes(32);
    cachedKeySource = sourceKey;
    return cachedKey;
  }
}

export function encryptSecret(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(encoded: string | null | undefined): string {
  if (!encoded) return '';
  if (!encoded.startsWith('v1:')) return '';
  const parts = encoded.split(':');
  if (parts.length !== 4) return '';
  try {
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const ciphertext = Buffer.from(parts[3], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function stripHeaderInjection(value: string): string {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

export function parseEmailList(raw: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(raw).split(/[,;\n]+/)) {
    const cleaned = part.replace(/[\r\n]/g, '').trim();
    if (!cleaned) continue;
    if (!EMAIL_REGEX.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

export function validateEmailListStrict(raw: string): { valid: boolean; emails: string[]; invalid: string[] } {
  const seen = new Set<string>();
  const emails: string[] = [];
  const invalid: string[] = [];
  for (const part of String(raw ?? '').split(/[,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/[\r\n]/.test(trimmed) || !EMAIL_REGEX.test(trimmed)) {
      invalid.push(trimmed);
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      emails.push(trimmed);
    }
  }
  return { valid: invalid.length === 0, emails, invalid };
}

export function validateWebhookUrl(
  rawUrl: string,
  options?: { allowHttp?: boolean }
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Webhook URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL must be a valid absolute URL.' };
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && proto !== 'http:') {
    return { ok: false, error: 'Webhook URL must use https:// (or http:// when internal HTTP is allowed).' };
  }
  if (proto === 'http:' && !options?.allowHttp) {
    return { ok: false, error: 'HTTP webhook URLs are blocked by default. Use HTTPS or enable "Allow internal HTTP".' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  let normalizedV4 = host.startsWith('::ffff:') ? host.slice(7) : host;
  const mappedHex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalizedV4);
  if (mappedHex && host.startsWith('::ffff:')) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    normalizedV4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  if (
    !host ||
    BLOCKED_METADATA_HOSTS.has(host) ||
    BLOCKED_METADATA_HOSTS.has(normalizedV4) ||
    /^169\.254\.\d{1,3}\.\d{1,3}$/.test(normalizedV4) ||
    /^fe[89ab][0-9a-f]{0,2}:/i.test(host) ||
    /^fd00:ec2:/i.test(host)
  ) {
    return { ok: false, error: 'Webhook URL targets a blocked link-local or metadata endpoint.' };
  }
  return { ok: true, url: parsed };
}

export function signWebhookPayload(bodyJson: string, secret: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(bodyJson, 'utf8').digest('hex');
}

function ensureNotificationTables(): void {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notification_settings'")
    .get();
  if (!row) {
    initSchema();
  }
}

function ensureSettingsRow(): void {
  ensureNotificationTables();
  db.prepare('INSERT OR IGNORE INTO notification_settings (id) VALUES (1)').run();
}

export function getRawNotificationSettings(): NotificationSettingsRow {
  ensureSettingsRow();
  return db.prepare('SELECT * FROM notification_settings WHERE id = 1').get() as NotificationSettingsRow;
}

export function getPublicNotificationSettings(): PublicNotificationSettings {
  const row = getRawNotificationSettings();
  return {
    smtpEnabled: Boolean(row.smtp_enabled),
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    smtpSecure: row.smtp_secure,
    smtpUsername: row.smtp_username,
    hasSmtpPassword: Boolean(row.smtp_password_enc),
    smtpFrom: row.smtp_from,
    smtpRejectUnauthorized: Boolean(row.smtp_reject_unauthorized),
    webhookEnabled: Boolean(row.webhook_enabled),
    webhookFormat: row.webhook_format,
    webhookUrl: row.webhook_url,
    hasWebhookSecret: Boolean(row.webhook_secret_enc),
    webhookAllowHttp: Boolean(row.webhook_allow_http),
    alertsEmailEnabled: Boolean(row.alerts_email_enabled),
    alertsWebhookEnabled: Boolean(row.alerts_webhook_enabled),
    alertsMinSeverity: row.alerts_min_severity,
    alertsRecipients: row.alerts_recipients,
    alertsCooldownSec: row.alerts_cooldown_sec,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

export function isSmtpConfigured(row?: NotificationSettingsRow): boolean {
  const s = row ?? getRawNotificationSettings();
  return Boolean(s.smtp_enabled && s.smtp_host.trim() && s.smtp_from.trim() && s.smtp_port > 0);
}

export function isWebhookConfigured(row?: NotificationSettingsRow): boolean {
  const s = row ?? getRawNotificationSettings();
  if (!s.webhook_enabled || !s.webhook_url.trim()) return false;
  return validateWebhookUrl(s.webhook_url, { allowHttp: Boolean(s.webhook_allow_http) }).ok;
}

export function updateNotificationSettings(
  input: UpdateNotificationSettingsInput,
  updatedBy: string
): PublicNotificationSettings {
  const current = getRawNotificationSettings();

  const nextSmtpEnabled = input.smtpEnabled !== undefined ? (input.smtpEnabled ? 1 : 0) : current.smtp_enabled;
  const nextSmtpHost = input.smtpHost !== undefined ? stripHeaderInjection(input.smtpHost) : current.smtp_host;
  const nextSmtpPort =
    input.smtpPort !== undefined
      ? typeof input.smtpPort === 'number' && Number.isFinite(input.smtpPort)
        ? Math.min(65535, Math.max(1, Math.round(input.smtpPort)))
        : (() => {
            throw new Error('SMTP port must be a number between 1 and 65535.');
          })()
      : current.smtp_port;
  const validSmtpSecure = new Set<SmtpSecurityMode>(['starttls', 'tls', 'none']);
  if (input.smtpSecure !== undefined && !validSmtpSecure.has(input.smtpSecure)) {
    throw new Error('Invalid SMTP security mode. Expected starttls, tls, or none.');
  }
  const nextSmtpSecure = input.smtpSecure !== undefined ? input.smtpSecure : current.smtp_secure;
  const nextSmtpUsername = input.smtpUsername !== undefined ? stripHeaderInjection(input.smtpUsername) : current.smtp_username;
  const nextSmtpFrom = input.smtpFrom !== undefined ? stripHeaderInjection(input.smtpFrom) : current.smtp_from;
  const nextSmtpRejectUnauth =
    input.smtpRejectUnauthorized !== undefined
      ? input.smtpRejectUnauthorized
        ? 1
        : 0
      : current.smtp_reject_unauthorized;

  let nextSmtpPasswordEnc = current.smtp_password_enc;
  if (input.clearSmtpPassword) {
    nextSmtpPasswordEnc = null;
  } else if (typeof input.smtpPassword === 'string' && input.smtpPassword.length > 0) {
    nextSmtpPasswordEnc = encryptSecret(input.smtpPassword);
  }

  const nextWebhookEnabled = input.webhookEnabled !== undefined ? (input.webhookEnabled ? 1 : 0) : current.webhook_enabled;
  const validWebhookFormats = new Set<WebhookFormat>(['json', 'slack', 'teams']);
  if (input.webhookFormat !== undefined && !validWebhookFormats.has(input.webhookFormat)) {
    throw new Error('Invalid webhook format. Expected json, slack, or teams.');
  }
  const nextWebhookFormat = input.webhookFormat !== undefined ? input.webhookFormat : current.webhook_format;
  const nextWebhookUrl = input.webhookUrl !== undefined ? input.webhookUrl.trim() : current.webhook_url;
  const nextWebhookAllowHttp =
    input.webhookAllowHttp !== undefined ? (input.webhookAllowHttp ? 1 : 0) : current.webhook_allow_http;

  let nextWebhookSecretEnc = current.webhook_secret_enc;
  if (input.clearWebhookSecret) {
    nextWebhookSecretEnc = null;
  } else if (typeof input.webhookSecret === 'string' && input.webhookSecret.length > 0) {
    nextWebhookSecretEnc = encryptSecret(input.webhookSecret);
  }

  const nextAlertsEmailEnabled =
    input.alertsEmailEnabled !== undefined ? (input.alertsEmailEnabled ? 1 : 0) : current.alerts_email_enabled;
  const nextAlertsWebhookEnabled =
    input.alertsWebhookEnabled !== undefined ? (input.alertsWebhookEnabled ? 1 : 0) : current.alerts_webhook_enabled;
  const validSeverities = new Set<AlertMinSeverity>(['info', 'warning', 'critical']);
  if (input.alertsMinSeverity !== undefined && !validSeverities.has(input.alertsMinSeverity)) {
    throw new Error('Invalid alert minimum severity. Expected info, warning, or critical.');
  }
  const nextAlertsMinSeverity =
    input.alertsMinSeverity !== undefined ? input.alertsMinSeverity : current.alerts_min_severity;
  const nextAlertsRecipients =
    input.alertsRecipients !== undefined ? input.alertsRecipients.trim() : current.alerts_recipients;
  const nextAlertsCooldownSec =
    input.alertsCooldownSec !== undefined
      ? typeof input.alertsCooldownSec === 'number' && Number.isFinite(input.alertsCooldownSec)
        ? Math.min(86400, Math.max(0, Math.round(input.alertsCooldownSec)))
        : (() => {
            throw new Error('Alert cooldown must be a number between 0 and 86400 seconds.');
          })()
      : current.alerts_cooldown_sec;

  if (nextSmtpFrom && !EMAIL_REGEX.test(nextSmtpFrom)) {
    throw new Error('Invalid SMTP "From" email address.');
  }
  if (nextSmtpEnabled && (!nextSmtpHost || !nextSmtpFrom)) {
    throw new Error('SMTP host and From address are required when SMTP is enabled.');
  }
  if (nextWebhookUrl) {
    const check = validateWebhookUrl(nextWebhookUrl, { allowHttp: Boolean(nextWebhookAllowHttp) });
    if (!check.ok) throw new Error(check.error);
  }
  if (nextWebhookEnabled && !nextWebhookUrl) {
    throw new Error('Webhook URL is required when Webhook delivery is enabled.');
  }
  if (nextAlertsRecipients) {
    const check = validateEmailListStrict(nextAlertsRecipients);
    if (!check.valid) {
      throw new Error(`Invalid alert recipient email address: ${check.invalid[0]}`);
    }
  }

  db.prepare(
    `UPDATE notification_settings
     SET smtp_enabled = ?,
         smtp_host = ?,
         smtp_port = ?,
         smtp_secure = ?,
         smtp_username = ?,
         smtp_password_enc = ?,
         smtp_from = ?,
         smtp_reject_unauthorized = ?,
         webhook_enabled = ?,
         webhook_format = ?,
         webhook_url = ?,
         webhook_secret_enc = ?,
         webhook_allow_http = ?,
         alerts_email_enabled = ?,
         alerts_webhook_enabled = ?,
         alerts_min_severity = ?,
         alerts_recipients = ?,
         alerts_cooldown_sec = ?,
         updated_by = ?,
         updated_at = datetime('now')
     WHERE id = 1`
  ).run(
    nextSmtpEnabled,
    nextSmtpHost,
    nextSmtpPort,
    nextSmtpSecure,
    nextSmtpUsername,
    nextSmtpPasswordEnc,
    nextSmtpFrom,
    nextSmtpRejectUnauth,
    nextWebhookEnabled,
    nextWebhookFormat,
    nextWebhookUrl,
    nextWebhookSecretEnc,
    nextWebhookAllowHttp,
    nextAlertsEmailEnabled,
    nextAlertsWebhookEnabled,
    nextAlertsMinSeverity,
    nextAlertsRecipients,
    nextAlertsCooldownSec,
    updatedBy
  );

  return getPublicNotificationSettings();
}

export interface EmailSendPayload {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  attachmentPath?: string | null;
  attachmentName?: string | null;
}

export interface WebhookSendPayload {
  event: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  timestamp: string;
  details?: Record<string, unknown>;
}

export interface SendResult {
  ok: boolean;
  responseCode?: number;
  error?: string;
}

export interface NotificationTestHooks {
  sendEmail?: (settings: NotificationSettingsRow, mail: EmailSendPayload) => Promise<SendResult>;
  sendWebhook?: (
    settings: NotificationSettingsRow,
    url: string,
    bodyJson: string,
    headers: Record<string, string>
  ) => Promise<SendResult>;
}

let testHooks: NotificationTestHooks | null = null;

export function setNotificationTestHooks(hooks: NotificationTestHooks | null): void {
  testHooks = hooks;
}

export function normalizeIsoTimestamp(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return new Date().toISOString();
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00.000Z`;
  const withT = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const hasZone = /Z$|[+-]\d{2}:?\d{2}$/i.test(withT);
  const candidate = hasZone
    ? withT
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(withT)
      ? `${withT}Z`
      : withT;
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

export function buildWebhookBody(
  format: WebhookFormat,
  payload: WebhookSendPayload
): Record<string, unknown> {
  const sevLabel = payload.severity.toUpperCase();
  if (format === 'slack') {
    const color =
      payload.severity === 'critical' ? '#dc2626' : payload.severity === 'warning' ? '#d97706' : '#0f766e';
    const fields = payload.details
      ? Object.entries(payload.details)
          .slice(0, 10)
          .map(([k, v]) => ({
            title: k,
            value: String(v ?? '—'),
            short: true,
          }))
      : [];
    const parsedTsMs = new Date(payload.timestamp).getTime();
    return {
      text: `[SMDR Insight · ${sevLabel}] ${payload.title} — ${payload.message}`,
      attachments: [
        {
          color,
          title: payload.title,
          text: payload.message,
          fields,
          footer: 'SMDR Insight',
          ts: Number.isFinite(parsedTsMs) ? Math.floor(parsedTsMs / 1000) : Math.floor(Date.now() / 1000),
        },
      ],
    };
  }
  if (format === 'teams') {
    const themeColor =
      payload.severity === 'critical' ? 'DC2626' : payload.severity === 'warning' ? 'D97706' : '0F766E';
    const facts = payload.details
      ? Object.entries(payload.details)
          .slice(0, 10)
          .map(([name, value]) => ({ name, value: String(value ?? '—') }))
      : [];
    return {
      '@type': 'MessageCard',
      '@context': 'http://schema.org/extensions',
      themeColor,
      summary: `[SMDR Insight] ${payload.title}`,
      sections: [
        {
          activityTitle: `SMDR Insight · ${sevLabel}: ${payload.title}`,
          activitySubtitle: payload.timestamp,
          text: payload.message,
          facts,
          markdown: true,
        },
      ],
    };
  }
  return {
    source: 'smdr-insight',
    ...payload,
  };
}

export async function dispatchSmtpEmail(
  settings: NotificationSettingsRow,
  mail: EmailSendPayload
): Promise<SendResult> {
  const safeTo = mail.to.map((e) => stripHeaderInjection(e)).filter((e) => EMAIL_REGEX.test(e));
  if (safeTo.length === 0) {
    return { ok: false, error: 'No valid email recipients provided.' };
  }
  if (!settings.smtp_host.trim() || !settings.smtp_from.trim()) {
    return { ok: false, error: 'SMTP host and From address are not configured.' };
  }

  if (testHooks?.sendEmail) {
    return testHooks.sendEmail(settings, {
      ...mail,
      to: safeTo,
      subject: stripHeaderInjection(mail.subject),
    });
  }

  let transporter: ReturnType<typeof nodemailer.createTransport> | null = null;
  try {
    const password = decryptSecret(settings.smtp_password_enc);
    const hasAuth = Boolean(settings.smtp_username.trim());
    const secure = settings.smtp_secure === 'tls';
    const requireTLS = settings.smtp_secure === 'starttls';
    transporter = nodemailer.createTransport({
      host: settings.smtp_host.trim(),
      port: settings.smtp_port || (secure ? 465 : 587),
      secure,
      requireTLS,
      ignoreTLS: settings.smtp_secure === 'none',
      auth: hasAuth
        ? {
            user: settings.smtp_username.trim(),
            pass: password,
          }
        : undefined,
      tls: {
        rejectUnauthorized: Boolean(settings.smtp_reject_unauthorized),
      },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });

    const attachments: Array<{ filename: string; path: string }> = [];
    if (mail.attachmentPath) {
      const resolvedReportsDir = path.resolve(REPORTS_DIR);
      const resolvedAttachment = path.resolve(mail.attachmentPath);
      let realReportsDir = resolvedReportsDir;
      let realAttachment = resolvedAttachment;
      let isValidAttachment = false;
      try {
        if (resolvedAttachment.startsWith(resolvedReportsDir + path.sep)) {
          const lst = fs.lstatSync(resolvedAttachment);
          if (!lst.isSymbolicLink() && lst.isFile()) {
            realReportsDir = fs.realpathSync(resolvedReportsDir);
            realAttachment = fs.realpathSync(resolvedAttachment);
            isValidAttachment =
              realAttachment.startsWith(realReportsDir + path.sep) &&
              fs.statSync(realAttachment).isFile();
          }
        }
      } catch {
        isValidAttachment = false;
      }
      if (!isValidAttachment) {
        return {
          ok: false,
          error: 'Scheduled report attachment is missing or unavailable.',
        };
      }
      attachments.push({
        filename: stripHeaderInjection(mail.attachmentName || path.basename(realAttachment)),
        path: realAttachment,
      });
    }

    await transporter.sendMail({
      from: stripHeaderInjection(settings.smtp_from),
      to: safeTo.join(', '),
      subject: stripHeaderInjection(mail.subject),
      text: mail.text,
      html: mail.html,
      attachments,
    });
    return { ok: true, responseCode: 250 };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      transporter?.close();
    } catch {
      // Ignore transporter close errors
    }
  }
}

export async function dispatchWebhook(
  settings: NotificationSettingsRow,
  payload: WebhookSendPayload
): Promise<SendResult> {
  const urlCheck = validateWebhookUrl(settings.webhook_url, {
    allowHttp: Boolean(settings.webhook_allow_http),
  });
  if (!urlCheck.ok) {
    return { ok: false, error: urlCheck.error };
  }
  const bodyObj = buildWebhookBody(settings.webhook_format, payload);
  const bodyJson = JSON.stringify(bodyObj);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'SMDR-Insight-Webhook/1.0',
    'X-SMDR-Event': stripHeaderInjection(payload.event),
  };
  const secret = decryptSecret(settings.webhook_secret_enc);
  if (secret) {
    headers['X-SMDR-Signature'] = signWebhookPayload(bodyJson, secret);
  }

  if (testHooks?.sendWebhook) {
    return testHooks.sendWebhook(settings, urlCheck.url.toString(), bodyJson, headers);
  }

  try {
    const res = await fetch(urlCheck.url.toString(), {
      method: 'POST',
      headers,
      body: bodyJson,
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (!res.ok) {
      let bodyText = '';
      try {
        bodyText = (await res.text()).slice(0, 200);
      } catch {
        // Ignore read error
      }
      return {
        ok: false,
        responseCode: res.status,
        error: `Webhook returned HTTP ${res.status}${bodyText ? `: ${bodyText}` : ''}`,
      };
    }
    void res.body?.cancel().catch(() => {});
    return { ok: true, responseCode: res.status };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function enqueueAlertNotification(alertEventId: number): number {
  try {
    const settings = getRawNotificationSettings();
    const emailReady = Boolean(settings.alerts_email_enabled && isSmtpConfigured(settings));
    const webhookReady = Boolean(settings.alerts_webhook_enabled && isWebhookConfigured(settings));
    if (!emailReady && !webhookReady) return 0;

    const ev = db
      .prepare(
        `SELECT ae.id, ae.pbx_id, ae.logical_call_id, ae.severity, ae.title, ae.details, ae.created_at,
                p.name as pbx_name
         FROM alert_events ae
         LEFT JOIN pbx_systems p ON p.id = ae.pbx_id
         WHERE ae.id = ?`
      )
      .get(alertEventId) as
      | {
          id: number;
          pbx_id: number | null;
          logical_call_id: number | null;
          severity: string;
          title: string;
          details: string;
          created_at: string;
          pbx_name: string | null;
        }
      | undefined;
    if (!ev) return 0;

    const evRank = SEVERITY_RANK[ev.severity.toLowerCase()] ?? 1;
    const minRank = SEVERITY_RANK[settings.alerts_min_severity] ?? 2;
    if (evRank < minRank) return 0;

    const pbxLabel = ev.pbx_name || 'System';
    const subject = `[SMDR Insight · ${ev.severity.toUpperCase()}] ${ev.title} (${pbxLabel})`;

    // Cooldown check per alert title + PBX
    const cooldownSec = Math.max(0, Number(settings.alerts_cooldown_sec) || 0);
    if (cooldownSec > 0) {
      const recent = db
        .prepare(
          `SELECT id FROM notification_deliveries
           WHERE event_kind = 'alert'
             AND subject = ?
             AND status IN ('pending', 'retry_pending', 'sent')
             AND created_at >= datetime('now', ?)
           LIMIT 1`
        )
        .get(subject, `-${cooldownSec} seconds`) as { id: number } | undefined;
      if (recent) return 0;
    }

    const payload: WebhookSendPayload = {
      event: 'alert.created',
      severity:
        ev.severity === 'critical' || ev.severity === 'warning' || ev.severity === 'info'
          ? ev.severity
          : 'warning',
      title: ev.title,
      message: ev.details,
      timestamp: normalizeIsoTimestamp(ev.created_at),
      details: {
        PBX: pbxLabel,
        Severity: ev.severity.toUpperCase(),
        ...(ev.logical_call_id ? { 'Call ID': `#${ev.logical_call_id}` } : {}),
        'Alert ID': `#${ev.id}`,
      },
    };
    const payloadJson = JSON.stringify(payload);
    const ins = db.prepare(
      `INSERT INTO notification_deliveries
       (event_kind, channel, target, subject, payload_json, alert_event_id, status, attempt_count)
       VALUES ('alert', ?, ?, ?, ?, ?, 'pending', 0)`
    );

    let queued = 0;
    if (emailReady) {
      const recipients = parseEmailList(settings.alerts_recipients);
      if (recipients.length > 0) {
        ins.run('email', recipients.join(', '), subject, payloadJson, ev.id);
        queued += 1;
      }
    }
    if (webhookReady) {
      ins.run('webhook', settings.webhook_url.trim(), subject, payloadJson, ev.id);
      queued += 1;
    }
    return queued;
  } catch {
    // Outbound notification enqueueing must never interrupt SMDR ingestion
    return 0;
  }
}

export function getDeliverySummaryCounts(): {
  smtpConfigured: boolean;
  webhookConfigured: boolean;
  pendingCount: number;
  failedCount: number;
  sent24hCount: number;
} {
  const settings = getRawNotificationSettings();
  const row = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status IN ('pending', 'retry_pending') THEN 1 ELSE 0 END) as pending_cnt,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed_cnt,
         SUM(CASE WHEN status = 'sent' AND COALESCE(replace(substr(sent_at, 1, 19), 'T', ' '), created_at) >= datetime('now', '-24 hours') THEN 1 ELSE 0 END) as sent_24h_cnt
       FROM notification_deliveries`
    )
    .get() as { pending_cnt: number | null; failed_cnt: number | null; sent_24h_cnt: number | null };
  return {
    smtpConfigured: isSmtpConfigured(settings),
    webhookConfigured: isWebhookConfigured(settings),
    pendingCount: Number(row?.pending_cnt ?? 0),
    failedCount: Number(row?.failed_cnt ?? 0),
    sent24hCount: Number(row?.sent_24h_cnt ?? 0),
  };
}

const inFlightDeliveryIds = new Set<number>();

export function isDeliveryInFlight(id: number): boolean {
  return inFlightDeliveryIds.has(id);
}

export async function processNotificationOutbox(options?: {
  limit?: number;
  now?: Date;
  onlyId?: number;
}): Promise<{ processed: number; sent: number; retried: number; failed: number }> {
  if (isDatabaseRestoreInProgress()) {
    return { processed: 0, sent: 0, retried: 0, failed: 0 };
  }
  ensureNotificationTables();
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const limit = Math.min(Math.max(options?.limit ?? 20, 1), 100);
  const settings = getRawNotificationSettings();

  const dueRows = options?.onlyId
    ? (db
        .prepare(
          `SELECT * FROM notification_deliveries
           WHERE id = ? LIMIT 1`
        )
        .all(options.onlyId) as DeliveryRecord[])
    : (db
        .prepare(
          `SELECT * FROM notification_deliveries
           WHERE status = 'pending'
              OR (status = 'retry_pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
           ORDER BY id ASC
           LIMIT ?`
        )
        .all(nowIso, limit) as DeliveryRecord[]);

  let processed = 0;
  let sent = 0;
  let retried = 0;
  let failed = 0;

  for (const row of dueRows) {
    if (isDatabaseRestoreInProgress()) {
      break;
    }
    if (inFlightDeliveryIds.has(row.id)) {
      continue;
    }
    if (row.attempt_count >= MAX_DELIVERY_ATTEMPTS) {
      const capErr = row.last_error || 'Exceeded maximum delivery attempts after interrupted worker run';
      const capped = db
        .prepare(
          `UPDATE notification_deliveries
           SET status = 'failed',
               next_retry_at = NULL,
               last_error = ?
           WHERE id = ? AND attempt_count = ? AND status IN ('pending', 'retry_pending')`
        )
        .run(capErr, row.id, row.attempt_count);
      if (capped.changes > 0) {
        processed += 1;
        failed += 1;
      }
      continue;
    }
    const nextAttempt = row.attempt_count + 1;
    const claim = db
      .prepare(
        `UPDATE notification_deliveries
         SET attempt_count = ?
         WHERE id = ? AND attempt_count = ? AND status IN ('pending', 'retry_pending')`
      )
      .run(nextAttempt, row.id, row.attempt_count);
    if (claim.changes === 0) {
      continue;
    }
    inFlightDeliveryIds.add(row.id);
    processed += 1;

    try {
      let payload: WebhookSendPayload;
      try {
        payload = JSON.parse(row.payload_json) as WebhookSendPayload;
      } catch {
        payload = {
          event: `${row.event_kind}.notification`,
          severity: 'info',
          title: row.subject,
          message: row.subject,
          timestamp: nowIso,
        };
      }

      let result: SendResult;
      if (row.channel === 'email') {
        const recipients = parseEmailList(row.target);
        const detailLines = payload.details
          ? Object.entries(payload.details).map(([k, v]) => `${k}: ${String(v ?? '—')}`)
          : [];
        const textBody = [payload.title, '', payload.message, '', ...detailLines, '', `Timestamp: ${payload.timestamp}`].join('\n');
        result = await dispatchSmtpEmail(settings, {
          to: recipients,
          subject: row.subject,
          text: textBody,
          attachmentPath: row.attachment_path,
          attachmentName: row.attachment_name,
        });
      } else {
        result = await dispatchWebhook(settings, payload);
      }

      if (result.ok) {
        db.prepare(
          `UPDATE notification_deliveries
           SET status = 'sent',
               attempt_count = ?,
               next_retry_at = NULL,
               last_error = NULL,
               response_code = ?,
               sent_at = ?
           WHERE id = ?`
        ).run(nextAttempt, result.responseCode ?? 200, nowIso, row.id);
        sent += 1;
      } else if (nextAttempt < MAX_DELIVERY_ATTEMPTS) {
        const retryAt = new Date(now.getTime() + RETRY_BASE_DELAY_MS * Math.pow(2, nextAttempt - 1)).toISOString();
        db.prepare(
          `UPDATE notification_deliveries
           SET status = 'retry_pending',
               attempt_count = ?,
               next_retry_at = ?,
               last_error = ?,
               response_code = ?
           WHERE id = ?`
        ).run(nextAttempt, retryAt, result.error ?? 'Delivery failed', result.responseCode ?? null, row.id);
        retried += 1;
      } else {
        db.prepare(
          `UPDATE notification_deliveries
           SET status = 'failed',
               attempt_count = ?,
               next_retry_at = NULL,
               last_error = ?,
               response_code = ?
           WHERE id = ?`
        ).run(nextAttempt, result.error ?? 'Delivery failed', result.responseCode ?? null, row.id);
        failed += 1;
      }
    } finally {
      inFlightDeliveryIds.delete(row.id);
    }
  }

  return { processed, sent, retried, failed };
}

export async function sendTestNotification(params: {
  channel: 'email' | 'webhook';
  toEmail?: string;
  requestedBy: string;
}): Promise<{ ok: boolean; deliveryId: number; message: string; error?: string; responseCode?: number }> {
  const settings = getRawNotificationSettings();
  const nowIso = new Date().toISOString();
  const payload: WebhookSendPayload = {
    event: 'delivery.test',
    severity: 'info',
    title: 'SMDR Insight Test Notification',
    message: `Outbound ${params.channel === 'email' ? 'SMTP email' : 'webhook'} delivery test triggered by ${params.requestedBy}.`,
    timestamp: nowIso,
    details: {
      'Triggered By': params.requestedBy,
      Channel: params.channel === 'email' ? 'SMTP Email' : `Webhook (${settings.webhook_format.toUpperCase()})`,
      Timestamp: nowIso,
    },
  };
  const subject = '[SMDR Insight] Delivery Channel Test';

  let target = '';
  let result: SendResult;
  if (params.channel === 'email') {
    const emailCandidate = params.toEmail?.trim() || parseEmailList(settings.alerts_recipients)[0] || settings.smtp_from;
    const valid = validateEmailListStrict(emailCandidate);
    if (!valid.valid || valid.emails.length === 0) {
      throw new Error('Provide a valid recipient email address for the SMTP test.');
    }
    target = valid.emails.join(', ');
    result = await dispatchSmtpEmail(settings, {
      to: valid.emails,
      subject,
      text: `${payload.title}\n\n${payload.message}\n\nTimestamp: ${nowIso}`,
    });
  } else {
    if (!settings.webhook_url.trim()) {
      throw new Error('Save a Webhook URL before sending a test webhook.');
    }
    target = settings.webhook_url.trim();
    result = await dispatchWebhook(settings, payload);
  }

  const ins = db
    .prepare(
      `INSERT INTO notification_deliveries
       (event_kind, channel, target, subject, payload_json, status, attempt_count, last_error, response_code, sent_at)
       VALUES ('test', ?, ?, ?, ?, ?, 1, ?, ?, ?)`
    )
    .run(
      params.channel,
      target,
      subject,
      JSON.stringify(payload),
      result.ok ? 'sent' : 'failed',
      result.ok ? null : result.error ?? 'Test failed',
      result.responseCode ?? null,
      result.ok ? nowIso : null
    );

  return {
    ok: result.ok,
    deliveryId: Number(ins.lastInsertRowid),
    responseCode: result.responseCode,
    message: result.ok
      ? `Test ${params.channel === 'email' ? 'email' : 'webhook'} sent to ${target}.`
      : result.error || `Test ${params.channel} failed.`,
    error: result.ok ? undefined : result.error,
  };
}

export function createOutboundReportDeliveryTransport(): ReportDeliveryTransport {
  return {
    get name(): string {
      const s = getRawNotificationSettings();
      const smtpOk = isSmtpConfigured(s);
      const whOk = isWebhookConfigured(s);
      if (smtpOk && whOk) return 'SMTP + Webhook';
      if (smtpOk) return `SMTP (${s.smtp_host})`;
      if (whOk) return `Webhook (${s.webhook_format.toUpperCase()})`;
      return 'archive_only';
    },
    get isConfigured(): boolean {
      const s = getRawNotificationSettings();
      return isSmtpConfigured(s) || isWebhookConfigured(s);
    },
    async deliver(ctx: ReportDeliveryContext): Promise<ReportDeliveryResult> {
      const s = getRawNotificationSettings();
      const schedRow = db
        .prepare('SELECT delivery_channel FROM report_schedules WHERE id = ?')
        .get(ctx.scheduleId) as { delivery_channel?: string } | undefined;
      const requestedChannel = (schedRow?.delivery_channel || 'email') as ReportDeliveryChannel;

      if (requestedChannel === 'archive_only') {
        return {
          delivered: false,
          mode: 'saved_only',
          message: `Generated ${ctx.fileName} (${ctx.rowCount} rows) and saved to Export Archive only.`,
        };
      }

      const wantEmail = requestedChannel === 'email' || requestedChannel === 'both';
      const wantWebhook = requestedChannel === 'webhook' || requestedChannel === 'both';
      const smtpReady = isSmtpConfigured(s);
      const webhookReady = isWebhookConfigured(s);

      if ((!wantEmail || !smtpReady) && (!wantWebhook || !webhookReady)) {
        return {
          delivered: false,
          mode: 'saved_only',
          message: `Generated ${ctx.fileName} (${ctx.rowCount} rows) and saved to archive only; no matching outbound delivery channel is enabled.`,
        };
      }

      const nowIso = new Date().toISOString();
      const subject = `[SMDR Insight] Scheduled Report: ${ctx.scheduleName} (${ctx.format.toUpperCase()})`;
      const payload: WebhookSendPayload = {
        event: 'report.generated',
        severity: 'info',
        title: `Scheduled Report Ready: ${ctx.scheduleName}`,
        message: `Generated ${ctx.fileName} (${ctx.rowCount} rows) for ${ctx.reportType}.`,
        timestamp: nowIso,
        details: {
          Schedule: ctx.scheduleName,
          Report: ctx.reportType,
          Format: ctx.format.toUpperCase(),
          Rows: ctx.rowCount,
          File: ctx.fileName,
          'Scheduled For': ctx.scheduledForUtc,
        },
      };
      const payloadJson = JSON.stringify(payload);
      const deliveredParts: string[] = [];
      const errors: string[] = [];

      if (wantEmail && smtpReady) {
        const recipients = ctx.recipients.length > 0 ? ctx.recipients : parseEmailList(s.alerts_recipients);
        const validRecipients = recipients
          .map((e) => stripHeaderInjection(e))
          .filter((e) => EMAIL_REGEX.test(e));
        if (validRecipients.length > 0) {
          const emailRes = await dispatchSmtpEmail(s, {
            to: validRecipients,
            subject,
            text: `${payload.title}\n\n${payload.message}\n\nScheduled for: ${ctx.scheduledForUtc}`,
            attachmentPath: ctx.filePath,
            attachmentName: ctx.fileName,
          });
          db.prepare(
            `INSERT INTO notification_deliveries
             (event_kind, channel, target, subject, payload_json, attachment_path, attachment_name, schedule_id, status, attempt_count, last_error, response_code, sent_at)
             VALUES ('report', 'email', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
          ).run(
            validRecipients.join(', '),
            subject,
            payloadJson,
            ctx.filePath,
            ctx.fileName,
            ctx.scheduleId,
            emailRes.ok ? 'sent' : 'failed',
            emailRes.ok ? null : emailRes.error ?? 'SMTP send failed',
            emailRes.responseCode ?? null,
            emailRes.ok ? nowIso : null
          );
          if (emailRes.ok) {
            deliveredParts.push(`email (${validRecipients.length} recipient${validRecipients.length === 1 ? '' : 's'})`);
          } else {
            errors.push(`SMTP: ${emailRes.error ?? 'failed'}`);
          }
        } else {
          errors.push('SMTP: no valid recipients');
        }
      }

      if (wantWebhook && webhookReady) {
        const whRes = await dispatchWebhook(s, payload);
        db.prepare(
          `INSERT INTO notification_deliveries
           (event_kind, channel, target, subject, payload_json, attachment_name, schedule_id, status, attempt_count, last_error, response_code, sent_at)
           VALUES ('report', 'webhook', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        ).run(
          s.webhook_url.trim(),
          subject,
          payloadJson,
          ctx.fileName,
          ctx.scheduleId,
          whRes.ok ? 'sent' : 'failed',
          whRes.ok ? null : whRes.error ?? 'Webhook send failed',
          whRes.responseCode ?? null,
          whRes.ok ? nowIso : null
        );
        if (whRes.ok) {
          deliveredParts.push(`webhook (${s.webhook_format})`);
        } else {
          errors.push(`Webhook: ${whRes.error ?? 'failed'}`);
        }
      }

      if (deliveredParts.length === 0 && errors.length > 0) {
        throw new Error(`Report delivery failed: ${errors.join('; ')}`);
      }

      return {
        delivered: deliveredParts.length > 0,
        mode: deliveredParts.length > 0 ? 'delivered' : 'saved_only',
        message:
          errors.length > 0
            ? `Delivered ${ctx.fileName} via ${deliveredParts.join(', ')} (partial warnings: ${errors.join('; ')}).`
            : `Delivered ${ctx.fileName} (${ctx.rowCount} rows) via ${deliveredParts.join(' and ')}.`,
      };
    },
  };
}

let workerTimer: ReturnType<typeof setInterval> | null = null;
let workerRunning = false;

export function startNotificationWorker(intervalMs = 15_000): void {
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    if (workerRunning || isDatabaseRestoreInProgress()) return;
    workerRunning = true;
    processNotificationOutbox()
      .catch((err) => {
        console.error('[Notifications] Worker tick error:', err);
      })
      .finally(() => {
        workerRunning = false;
      });
  }, intervalMs);
  workerTimer.unref();
}

export function stopNotificationWorker(): void {
  if (!workerTimer) return;
  clearInterval(workerTimer);
  workerTimer = null;
}
