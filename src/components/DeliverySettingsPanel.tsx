import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Mail,
  RefreshCw,
  RotateCcw,
  Send,
  Webhook,
} from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, formatTimestamp } from '../lib/api.ts';
import type { UserRole } from '../types/smdr.ts';
import { Notice } from './Notice.tsx';

interface PublicNotificationSettings {
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: 'starttls' | 'tls' | 'none';
  smtpUsername: string;
  hasSmtpPassword: boolean;
  smtpFrom: string;
  smtpRejectUnauthorized: boolean;
  webhookEnabled: boolean;
  webhookFormat: 'json' | 'slack' | 'teams';
  webhookUrl: string;
  hasWebhookSecret: boolean;
  webhookAllowHttp: boolean;
  alertsEmailEnabled: boolean;
  alertsWebhookEnabled: boolean;
  alertsMinSeverity: 'info' | 'warning' | 'critical';
  alertsRecipients: string;
  alertsCooldownSec: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

interface DeliverySummary {
  smtpConfigured: boolean;
  webhookConfigured: boolean;
  pendingCount: number;
  failedCount: number;
  sent24hCount: number;
}

interface DeliveryHistoryRow {
  id: number;
  event_kind: 'alert' | 'report' | 'test';
  channel: 'email' | 'webhook';
  target: string;
  subject: string;
  attachment_name: string | null;
  status: 'pending' | 'retry_pending' | 'sent' | 'failed';
  attempt_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  response_code: number | null;
  created_at: string;
  sent_at: string | null;
}

interface DeliverySettingsPanelProps {
  userRole?: UserRole;
  section?: 'all' | 'config' | 'history';
  compact?: boolean;
}

const DEFAULT_SETTINGS: PublicNotificationSettings = {
  smtpEnabled: false,
  smtpHost: '',
  smtpPort: 587,
  smtpSecure: 'starttls',
  smtpUsername: '',
  hasSmtpPassword: false,
  smtpFrom: '',
  smtpRejectUnauthorized: true,
  webhookEnabled: false,
  webhookFormat: 'json',
  webhookUrl: '',
  hasWebhookSecret: false,
  webhookAllowHttp: false,
  alertsEmailEnabled: false,
  alertsWebhookEnabled: false,
  alertsMinSeverity: 'warning',
  alertsRecipients: '',
  alertsCooldownSec: 300,
  updatedBy: null,
  updatedAt: null,
};

export function DeliverySettingsPanel({
  userRole,
  section = 'all',
  compact = false,
}: DeliverySettingsPanelProps) {
  const showConfig = section === 'all' || section === 'config';
  const showHistory = section === 'all' || section === 'history';
  const canView =
    !userRole ||
    ['Super Administrator', 'System Administrator', 'Billing Administrator', 'Auditor'].includes(userRole);
  const canEdit = !userRole || ['Super Administrator', 'System Administrator'].includes(userRole);
  const canRetry =
    !userRole || ['Super Administrator', 'System Administrator', 'Billing Administrator'].includes(userRole);

  const [settings, setSettings] = useState<PublicNotificationSettings>(DEFAULT_SETTINGS);
  const [summary, setSummary] = useState<DeliverySummary>({
    smtpConfigured: false,
    webhookConfigured: false,
    pendingCount: 0,
    failedCount: 0,
    sent24hCount: 0,
  });
  const [deliveries, setDeliveries] = useState<DeliveryHistoryRow[]>([]);
  const [statusFilter, setStatusFilter] = useState<'all' | 'sent' | 'pending' | 'retry_pending' | 'failed'>('all');
  const [channelFilter, setChannelFilter] = useState<'all' | 'email' | 'webhook'>('all');

  const [smtpPortDraft, setSmtpPortDraft] = useState(String(DEFAULT_SETTINGS.smtpPort));
  const [cooldownDraft, setCooldownDraft] = useState(String(DEFAULT_SETTINGS.alertsCooldownSec));
  const [smtpPassword, setSmtpPassword] = useState('');
  const [clearSmtpPassword, setClearSmtpPassword] = useState(false);
  const [webhookSecret, setWebhookSecret] = useState('');
  const [clearWebhookSecret, setClearWebhookSecret] = useState(false);
  const [testEmailTo, setTestEmailTo] = useState('');

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingChannel, setTestingChannel] = useState<'email' | 'webhook' | null>(null);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [historyError, setHistoryError] = useState('');

  const mountedRef = useRef(true);
  const settingsSeqRef = useRef(0);
  const deliveriesSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSettings = useCallback(async (options?: { summaryOnly?: boolean; preserveError?: boolean }) => {
    if (!canView) return;
    const seq = ++settingsSeqRef.current;
    try {
      const settingsRes = await apiFetch<{ settings: PublicNotificationSettings; summary: DeliverySummary }>(
        '/api/v1/notifications/settings'
      );
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      if (!options?.summaryOnly) {
        setSettings(settingsRes.settings);
        setSmtpPortDraft(String(settingsRes.settings.smtpPort));
        setCooldownDraft(String(settingsRes.settings.alertsCooldownSec));
      }
      setSummary(settingsRes.summary);
      if (!options?.preserveError) {
        setErrorMsg('');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== settingsSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load delivery settings.');
    }
  }, [canView]);

  const loadDeliveries = useCallback(async (options?: { preserveError?: boolean }) => {
    if (!canView) return;
    const seq = ++deliveriesSeqRef.current;
    setLoading(true);
    setHistoryError('');
    try {
      const qs = new URLSearchParams();
      if (statusFilter !== 'all') qs.set('status', statusFilter);
      if (channelFilter !== 'all') qs.set('channel', channelFilter);
      qs.set('limit', '50');
      const deliveriesRes = await apiFetch<{ deliveries: DeliveryHistoryRow[]; summary: DeliverySummary }>(
        `/api/v1/notifications/deliveries?${qs.toString()}`
      );
      if (!mountedRef.current || seq !== deliveriesSeqRef.current) return;
      setSummary(deliveriesRes.summary);
      setDeliveries(deliveriesRes.deliveries || []);
    } catch (err) {
      if (!mountedRef.current || seq !== deliveriesSeqRef.current) return;
      const msg = err instanceof Error ? err.message : 'Unable to load delivery history.';
      setHistoryError(msg);
      if (!options?.preserveError) {
        setErrorMsg(msg);
      }
    } finally {
      if (mountedRef.current && seq === deliveriesSeqRef.current) {
        setLoading(false);
      }
    }
  }, [canView, statusFilter, channelFilter]);

  useEffect(() => {
    if (showConfig || showHistory) {
      void loadSettings();
    }
  }, [loadSettings, showConfig, showHistory]);

  useEffect(() => {
    if (showHistory) {
      void loadDeliveries();
    }
  }, [loadDeliveries, showHistory]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!canEdit || saving || testingChannel !== null) return;
    setSaving(true);
    setNotice('');
    setErrorMsg('');
    const trimmedPort = smtpPortDraft.trim();
    const parsedPort = Number(trimmedPort);
    if (!trimmedPort || !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg('SMTP port must be a whole number between 1 and 65535.');
      setSaving(false);
      return;
    }
    const trimmedCooldown = cooldownDraft.trim();
    const parsedCooldown = Number(trimmedCooldown);
    if (!trimmedCooldown || !Number.isInteger(parsedCooldown) || parsedCooldown < 0 || parsedCooldown > 86400) {
      setErrorMsg('Alert cooldown must be a whole number between 0 and 86400 seconds.');
      setSaving(false);
      return;
    }
    try {
      const payload: Record<string, unknown> = {
        smtpEnabled: settings.smtpEnabled,
        smtpHost: settings.smtpHost.trim(),
        smtpPort: parsedPort,
        smtpSecure: settings.smtpSecure,
        smtpUsername: settings.smtpUsername.trim(),
        smtpFrom: settings.smtpFrom.trim(),
        smtpRejectUnauthorized: settings.smtpRejectUnauthorized,
        webhookEnabled: settings.webhookEnabled,
        webhookFormat: settings.webhookFormat,
        webhookUrl: settings.webhookUrl.trim(),
        webhookAllowHttp: settings.webhookAllowHttp,
        alertsEmailEnabled: settings.alertsEmailEnabled,
        alertsWebhookEnabled: settings.alertsWebhookEnabled,
        alertsMinSeverity: settings.alertsMinSeverity,
        alertsRecipients: settings.alertsRecipients.trim(),
        alertsCooldownSec: parsedCooldown,
      };
      if (clearSmtpPassword) payload.clearSmtpPassword = true;
      else if (smtpPassword.length > 0) payload.smtpPassword = smtpPassword;
      if (clearWebhookSecret) payload.clearWebhookSecret = true;
      else if (webhookSecret.length > 0) payload.webhookSecret = webhookSecret;

      const res = await apiFetch<{ settings: PublicNotificationSettings; summary: DeliverySummary }>(
        '/api/v1/notifications/settings',
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        }
      );
      if (!mountedRef.current) return;
      setSettings(res.settings);
      setSmtpPortDraft(String(res.settings.smtpPort));
      setCooldownDraft(String(res.settings.alertsCooldownSec));
      setSummary(res.summary);
      setSmtpPassword('');
      setClearSmtpPassword(false);
      setWebhookSecret('');
      setClearWebhookSecret(false);
      setNotice('Outbound delivery settings saved.');
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save delivery settings.');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  async function handleTest(channel: 'email' | 'webhook') {
    if (!canEdit || saving || testingChannel !== null) return;
    setTestingChannel(channel);
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/v1/notifications/test', {
        method: 'POST',
        body: JSON.stringify({
          channel,
          toEmail: channel === 'email' ? testEmailTo.trim() || undefined : undefined,
        }),
      });
      if (!mountedRef.current) return;
      if (res.ok) {
        setNotice(res.message);
      } else {
        setErrorMsg(res.message);
      }
      if (showHistory) {
        await loadDeliveries({ preserveError: !res.ok });
      } else {
        await loadSettings({ summaryOnly: true, preserveError: !res.ok });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : `Test ${channel} failed.`);
      if (showHistory) {
        await loadDeliveries({ preserveError: true });
      } else {
        await loadSettings({ summaryOnly: true, preserveError: true });
      }
    } finally {
      if (mountedRef.current) setTestingChannel(null);
    }
  }

  async function handleRetry(id: number) {
    if (!canRetry || retryingId !== null) return;
    setRetryingId(id);
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{
        ok: boolean;
        result: { sent: number; retried?: number; failed: number };
        delivery?: { status?: string; last_error?: string | null };
      }>(`/api/v1/notifications/deliveries/${id}/retry`, { method: 'POST' });
      if (!mountedRef.current) return;
      if (res.ok) {
        setNotice(`Delivery #${id} sent successfully.`);
      } else {
        const detailErr = res.delivery?.last_error?.trim();
        const statusLabel =
          res.delivery?.status === 'retry_pending'
            ? 'queued for automatic retry'
            : 'failed';
        setErrorMsg(
          detailErr
            ? `Delivery #${id} ${statusLabel}: ${detailErr}`
            : `Delivery #${id} ${statusLabel}. Check the delivery status below.`
        );
      }
      await loadDeliveries({ preserveError: !res.ok });
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to retry delivery.');
      await loadDeliveries({ preserveError: true });
    } finally {
      if (mountedRef.current) setRetryingId(null);
    }
  }

  if (!canView) {
    return (
      <div className="glass-panel rounded-[18px] p-6 text-xs text-slate-600 dark:text-slate-300">
        Outbound SMTP and webhook delivery settings are restricted to System Administrators, Billing Administrators, and Auditors.
      </div>
    );
  }

  return (
    <div className="space-y-4 ui-view-enter">
      {/* Status overview */}
      <div className={`grid gap-3 ${compact ? 'grid-cols-2' : 'grid-cols-2 lg:grid-cols-4'}`}>
        <div className="glass-panel rounded-[16px] px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">SMTP Email</div>
          <div
            className={`text-sm font-semibold mt-1 ${
              summary.smtpConfigured
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-slate-700 dark:text-slate-300'
            }`}
          >
            {summary.smtpConfigured ? 'Configured' : 'Off'}
          </div>
        </div>
        <div className="glass-panel rounded-[16px] px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Webhook</div>
          <div
            className={`text-sm font-semibold mt-1 ${
              summary.webhookConfigured
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-slate-700 dark:text-slate-300'
            }`}
          >
            {summary.webhookConfigured ? 'Configured' : 'Off'}
          </div>
        </div>
        <div className="glass-panel rounded-[16px] px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Sent (24h)</div>
          <div className="text-sm font-semibold mt-1 tabular-nums text-slate-900 dark:text-slate-100">
            {summary.sent24hCount}
          </div>
        </div>
        <div className="glass-panel rounded-[16px] px-4 py-3">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Pending / Failed</div>
          <div className="text-sm font-semibold mt-1 tabular-nums text-slate-900 dark:text-slate-100">
            {summary.pendingCount}{' '}
            <span className={summary.failedCount > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500 dark:text-slate-400'}>
              / {summary.failedCount}
            </span>
          </div>
        </div>
      </div>

      {notice && (
        <Notice variant="success" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      )}
      {errorMsg && (
        <Notice variant="error" onDismiss={() => setErrorMsg('')}>
          {errorMsg}
        </Notice>
      )}

      {!canEdit && (
        <div className="glass-subsurface border border-[var(--glass-line)] px-4 py-2.5 rounded-[14px] text-xs text-slate-600 dark:text-slate-300">
          Read-only view: only System Administrators and Super Administrators can edit SMTP or webhook credentials and send tests.
        </div>
      )}

      {showConfig && (
      <form onSubmit={handleSave} className="space-y-4">
        <fieldset disabled={!canEdit || saving || testingChannel !== null} className="space-y-4 min-w-0 border-0 p-0 m-0">
        <div className={`grid grid-cols-1 gap-4 ${compact ? '' : 'xl:grid-cols-2'}`}>
          {/* SMTP Card */}
          <section className="glass-panel rounded-[18px] p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Mail className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">SMTP Email Delivery</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    Send alert notifications and scheduled CSV/Excel/PDF report attachments via SMTP.
                  </p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.smtpEnabled}
                aria-label="Enable SMTP email delivery"
                disabled={!canEdit}
                onClick={() => setSettings((s) => ({ ...s, smtpEnabled: !s.smtpEnabled }))}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 mt-0.5 ${
                  settings.smtpEnabled ? 'bg-[var(--accent-primary)]' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform mt-0.5 ${
                    settings.smtpEnabled ? 'translate-x-4.5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">SMTP host</span>
                <input
                  type="text"
                  disabled={!canEdit}
                  placeholder="smtp.office365.com"
                  value={settings.smtpHost}
                  onChange={(e) => setSettings((s) => ({ ...s, smtpHost: e.target.value }))}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">Port</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  disabled={!canEdit}
                  value={smtpPortDraft}
                  onChange={(e) => setSmtpPortDraft(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">Security</span>
                <select
                  disabled={!canEdit}
                  value={settings.smtpSecure}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, smtpSecure: e.target.value as 'starttls' | 'tls' | 'none' }))
                  }
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                >
                  <option value="starttls">STARTTLS (587)</option>
                  <option value="tls">SSL / TLS (465)</option>
                  <option value="none">Plain relay (25)</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">From address</span>
                <input
                  type="email"
                  disabled={!canEdit}
                  placeholder="smdr-alerts@company.com"
                  value={settings.smtpFrom}
                  onChange={(e) => setSettings((s) => ({ ...s, smtpFrom: e.target.value }))}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">Username (optional)</span>
                <input
                  type="text"
                  autoComplete="off"
                  disabled={!canEdit}
                  placeholder="smtp-user"
                  value={settings.smtpUsername}
                  onChange={(e) => setSettings((s) => ({ ...s, smtpUsername: e.target.value }))}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
              </label>
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">
                  Password {settings.hasSmtpPassword ? '(saved encrypted)' : '(optional)'}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  disabled={!canEdit || clearSmtpPassword}
                  placeholder={settings.hasSmtpPassword ? 'Leave blank to keep saved password' : 'Enter SMTP password'}
                  value={smtpPassword}
                  onChange={(e) => setSmtpPassword(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={settings.smtpRejectUnauthorized}
                  onChange={(e) => setSettings((s) => ({ ...s, smtpRejectUnauthorized: e.target.checked }))}
                />
                <span>Verify TLS certificate</span>
              </label>
              {canEdit && settings.hasSmtpPassword && (
                <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={clearSmtpPassword}
                    onChange={(e) => {
                      setClearSmtpPassword(e.target.checked);
                      if (e.target.checked) setSmtpPassword('');
                    }}
                  />
                  <span>Clear saved password</span>
                </label>
              )}
            </div>

            {canEdit && (
              <div className="pt-3 border-t border-[var(--glass-line)] flex flex-wrap items-center gap-2">
                <input
                  type="email"
                  aria-label="Test email recipient"
                  disabled={saving || testingChannel !== null}
                  placeholder="Test recipient (defaults to alert list)"
                  value={testEmailTo}
                  onChange={(e) => setTestEmailTo(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] text-xs flex-1 min-w-[200px] disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={saving || testingChannel !== null}
                  onClick={() => void handleTest('email')}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-medium disabled:opacity-60"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{testingChannel === 'email' ? 'Sending...' : 'Send test email'}</span>
                </button>
              </div>
            )}
          </section>

          {/* Webhook Card */}
          <section className="glass-panel rounded-[18px] p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Webhook className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Webhook Delivery</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    Post alerts and report notices to Slack, Microsoft Teams, or any signed HTTPS endpoint.
                  </p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={settings.webhookEnabled}
                aria-label="Enable webhook delivery"
                disabled={!canEdit}
                onClick={() => setSettings((s) => ({ ...s, webhookEnabled: !s.webhookEnabled }))}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 mt-0.5 ${
                  settings.webhookEnabled ? 'bg-[var(--accent-primary)]' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform mt-0.5 ${
                    settings.webhookEnabled ? 'translate-x-4.5' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">Format</span>
                <select
                  disabled={!canEdit}
                  value={settings.webhookFormat}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, webhookFormat: e.target.value as 'json' | 'slack' | 'teams' }))
                  }
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                >
                  <option value="json">Generic JSON</option>
                  <option value="slack">Slack Incoming</option>
                  <option value="teams">Microsoft Teams</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">Webhook URL</span>
                <input
                  type="url"
                  disabled={!canEdit}
                  placeholder="https://hooks.slack.com/services/..."
                  value={settings.webhookUrl}
                  onChange={(e) => setSettings((s) => ({ ...s, webhookUrl: e.target.value }))}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono disabled:opacity-60"
                />
              </label>
              <label className="flex flex-col gap-1 sm:col-span-3">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">
                  HMAC-SHA256 signing secret {settings.hasWebhookSecret ? '(saved encrypted)' : '(optional)'}
                </span>
                <input
                  type="password"
                  autoComplete="new-password"
                  disabled={!canEdit || clearWebhookSecret}
                  placeholder={
                    settings.hasWebhookSecret
                      ? 'Leave blank to keep saved signing secret'
                      : 'Adds X-SMDR-Signature header on every request'
                  }
                  value={webhookSecret}
                  onChange={(e) => setWebhookSecret(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={settings.webhookAllowHttp}
                  onChange={(e) => setSettings((s) => ({ ...s, webhookAllowHttp: e.target.checked }))}
                />
                <span>Allow internal HTTP URLs (LAN receivers)</span>
              </label>
              {canEdit && settings.hasWebhookSecret && (
                <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={clearWebhookSecret}
                    onChange={(e) => {
                      setClearWebhookSecret(e.target.checked);
                      if (e.target.checked) setWebhookSecret('');
                    }}
                  />
                  <span>Clear saved secret</span>
                </label>
              )}
            </div>

            {canEdit && (
              <div className="pt-3 border-t border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Save URL changes before running a live test.
                </span>
                <button
                  type="button"
                  disabled={saving || testingChannel !== null}
                  onClick={() => void handleTest('webhook')}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-medium disabled:opacity-60"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{testingChannel === 'webhook' ? 'Sending...' : 'Send test webhook'}</span>
                </button>
              </div>
            )}
          </section>
        </div>

        {/* Alert Routing Card */}
        <section className="glass-panel rounded-[18px] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Alert Routing &amp; Cooldown</h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Choose which alert severities trigger outbound messages and suppress burst repeats.
              </p>
            </div>
            {canEdit && (
              <button
                type="submit"
                disabled={saving || testingChannel !== null}
                className="glass-btn-primary px-4 py-2 rounded-[11px] text-xs font-semibold disabled:opacity-60"
              >
                {saving ? 'Saving...' : 'Save delivery settings'}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs items-end">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-600 dark:text-slate-400">Minimum severity</span>
              <select
                disabled={!canEdit}
                value={settings.alertsMinSeverity}
                onChange={(e) =>
                  setSettings((s) => ({
                    ...s,
                    alertsMinSeverity: e.target.value as 'info' | 'warning' | 'critical',
                  }))
                }
                className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
              >
                <option value="info">All alerts (Info+)</option>
                <option value="warning">Warning &amp; Critical</option>
                <option value="critical">Critical only</option>
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-600 dark:text-slate-400">Cooldown per alert + PBX (sec)</span>
              <input
                type="number"
                min={0}
                max={86400}
                disabled={!canEdit}
                value={cooldownDraft}
                onChange={(e) => setCooldownDraft(e.target.value)}
                className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
              />
            </label>
            <label className="flex flex-col gap-1 sm:col-span-2">
              <span className="text-[11px] text-slate-600 dark:text-slate-400">Alert email recipients (comma-separated)</span>
              <input
                type="text"
                disabled={!canEdit}
                placeholder="telecom-ops@company.com, finance@company.com"
                value={settings.alertsRecipients}
                onChange={(e) => setSettings((s) => ({ ...s, alertsRecipients: e.target.value }))}
                className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-5 text-xs">
            <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-200">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={settings.alertsEmailEnabled}
                onChange={(e) => setSettings((s) => ({ ...s, alertsEmailEnabled: e.target.checked }))}
              />
              <span>Send new alerts via SMTP email</span>
            </label>
            <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-200">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={settings.alertsWebhookEnabled}
                onChange={(e) => setSettings((s) => ({ ...s, alertsWebhookEnabled: e.target.checked }))}
              />
              <span>Send new alerts via webhook</span>
            </label>
          </div>
        </section>
        </fieldset>
      </form>
      )}

      {/* Delivery History */}
      {showHistory && (
      <section className="glass-panel rounded-[18px] overflow-hidden">
        <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Delivery History</h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Recent alert, scheduled report, and test deliveries (auto-retries transient failures up to 3 times).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              aria-label="Filter delivery history by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
              className="glass-input px-2.5 py-1.5 rounded-[10px]"
            >
              <option value="all">All statuses</option>
              <option value="sent">Sent</option>
              <option value="pending">Pending</option>
              <option value="retry_pending">Retrying</option>
              <option value="failed">Failed</option>
            </select>
            <select
              aria-label="Filter delivery history by channel"
              value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value as typeof channelFilter)}
              className="glass-input px-2.5 py-1.5 rounded-[10px]"
            >
              <option value="all">All channels</option>
              <option value="email">Email</option>
              <option value="webhook">Webhook</option>
            </select>
            <button
              type="button"
              onClick={() => void loadDeliveries()}
              disabled={loading}
              aria-label="Refresh delivery history"
              className="glass-btn-secondary p-2 rounded-[10px] disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <div
          className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
          tabIndex={0}
          role="region"
          aria-label="Delivery history table"
        >
          <table className="w-full text-xs">
            <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b border-[var(--glass-line)]">
              <tr>
                <th className="text-left px-4 py-2 font-medium">Time</th>
                <th className="text-left px-4 py-2 font-medium">Type</th>
                <th className="text-left px-4 py-2 font-medium">Channel</th>
                <th className="text-left px-4 py-2 font-medium">Target &amp; Subject</th>
                <th className="text-left px-4 py-2 font-medium">Status</th>
                <th className="text-right px-4 py-2 font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--glass-line)]">
              {deliveries.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                    {loading
                      ? 'Loading delivery history...'
                      : historyError
                        ? 'Unable to load delivery history. Retry or refresh.'
                        : 'No outbound deliveries recorded yet.'}
                  </td>
                </tr>
              ) : (
                deliveries.map((row) => (
                  <tr key={row.id} className="hover:bg-[var(--glass-hover)]">
                    <td className="px-4 py-2.5 whitespace-nowrap text-slate-600 dark:text-slate-300 tabular-nums">
                      {formatTimestamp(row.sent_at || row.created_at)}
                    </td>
                    <td className="px-4 py-2.5 uppercase font-mono text-[11px] text-slate-700 dark:text-slate-300">
                      {row.event_kind}
                    </td>
                    <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300 capitalize">
                      {row.channel}
                    </td>
                    <td className="px-4 py-2.5 max-w-[340px]">
                      <div className="truncate font-medium text-slate-900 dark:text-slate-100" title={row.subject}>
                        {row.subject}
                      </div>
                      <div className="truncate text-[11px] text-slate-500 dark:text-slate-400" title={row.target}>
                        {row.target}
                        {row.attachment_name ? ` · ${row.attachment_name}` : ''}
                      </div>
                      {row.last_error && (
                        <div className="text-[11px] text-rose-600 dark:text-rose-400 mt-0.5 break-words">
                          {row.last_error}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      {row.status === 'sent' ? (
                        <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Sent
                        </span>
                      ) : row.status === 'failed' ? (
                        <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-medium">
                          <AlertCircle className="w-3.5 h-3.5" /> Failed ({row.attempt_count})
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 font-medium">
                          <Clock className="w-3.5 h-3.5" /> {row.status === 'retry_pending' ? 'Retrying' : 'Pending'} ({row.attempt_count})
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      {canRetry && (row.status === 'failed' || row.status === 'retry_pending') ? (
                        <button
                          type="button"
                          disabled={retryingId !== null}
                          onClick={() => void handleRetry(row.id)}
                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[28px] rounded-[9px] text-[11px] font-medium disabled:opacity-60"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>{retryingId === row.id ? 'Retrying...' : 'Retry'}</span>
                        </button>
                      ) : (
                        <span className="text-[11px] text-slate-400 dark:text-slate-500">
                          {row.response_code ? `HTTP ${row.response_code}` : '—'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
      )}
    </div>
  );
}
