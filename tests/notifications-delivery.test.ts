import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const tempRoot = vi.hoisted(() => {
  const root = process.getBuiltinModule('fs').mkdtempSync('/tmp/smdr-notif-');
  process.env.SMDR_DATA_DIR = root;
  process.env.SMDR_DELIVERY_SECRET = 'test-delivery-secret-value-12345';
  return root;
});

import { hashPassword, signToken } from '../src/server/auth.ts';
import { db, DB_PATH, initSchema } from '../src/server/db.ts';
import {
  buildWebhookBody,
  createOutboundReportDeliveryTransport,
  decryptSecret,
  encryptSecret,
  enqueueAlertNotification,
  getRawNotificationSettings,
  processNotificationOutbox,
  setNotificationTestHooks,
  signWebhookPayload,
  stripHeaderInjection,
  updateNotificationSettings,
  validateEmailListStrict,
  validateWebhookUrl,
} from '../src/server/notifications.ts';
import { setReportDeliveryTransport } from '../src/server/reportScheduler.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';

let server: http.Server;
let baseUrl = '';
let superAdminToken = '';
let billingToken = '';
let viewerToken = '';

beforeAll(async () => {
  expect(DB_PATH).toBe(`${tempRoot}/smdr-insight.db`);
  initSchema();
  seedInitialData({ cleanProduction: true });

  const pwHash = hashPassword('ValidPass123!');
  const insertUser = db.prepare(
    'INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, ?, ?, ?, ?, 1)'
  );
  const superId = Number(
    insertUser.run('notif_super', 'Notif Super', 'super@example.com', 'Super Administrator', pwHash).lastInsertRowid
  );
  const billingId = Number(
    insertUser.run('notif_billing', 'Notif Billing', 'billing@example.com', 'Billing Administrator', pwHash)
      .lastInsertRowid
  );
  const viewerId = Number(
    insertUser.run('notif_viewer', 'Notif Viewer', 'viewer@example.com', 'Report Viewer', pwHash).lastInsertRowid
  );

  superAdminToken = signToken({
    id: superId,
    username: 'notif_super',
    fullName: 'Notif Super',
    email: 'super@example.com',
    role: 'Super Administrator',
    departmentId: null,
    tokenVersion: 1,
  });
  billingToken = signToken({
    id: billingId,
    username: 'notif_billing',
    fullName: 'Notif Billing',
    email: 'billing@example.com',
    role: 'Billing Administrator',
    departmentId: null,
    tokenVersion: 1,
  });
  viewerToken = signToken({
    id: viewerId,
    username: 'notif_viewer',
    fullName: 'Notif Viewer',
    email: 'viewer@example.com',
    role: 'Report Viewer',
    departmentId: null,
    tokenVersion: 1,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1', apiRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
});

afterEach(() => {
  setNotificationTestHooks(null);
  setReportDeliveryTransport(null);
  db.exec(`
    DELETE FROM notification_deliveries;
    DELETE FROM notification_settings;
    DELETE FROM alert_events;
    DELETE FROM report_schedule_runs;
    DELETE FROM report_schedules;
    DELETE FROM report_jobs;
  `);
});

afterAll(async () => {
  setNotificationTestHooks(null);
  setReportDeliveryTransport(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('Outbound Alert & Report Delivery (SMTP & Webhooks)', () => {
  it('encrypts secrets at rest and never exposes plaintext passwords or signing secrets via API', async () => {
    const enc = encryptSecret('super-secret-smtp-pass');
    expect(enc).toMatch(/^v1:/);
    expect(enc).not.toContain('super-secret-smtp-pass');
    expect(decryptSecret(enc)).toBe('super-secret-smtp-pass');

    const putRes = await fetch(`${baseUrl}/notifications/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({
        smtpEnabled: true,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpSecure: 'starttls',
        smtpUsername: 'alerts',
        smtpPassword: 'my-smtp-password',
        smtpFrom: 'noreply@example.com',
        webhookEnabled: true,
        webhookFormat: 'slack',
        webhookUrl: 'https://hooks.slack.com/services/T00/B00/XXX',
        webhookSecret: 'whsec_test_secret',
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as { settings: Record<string, unknown> };
    expect(putJson.settings.hasSmtpPassword).toBe(true);
    expect(putJson.settings.hasWebhookSecret).toBe(true);
    expect(JSON.stringify(putJson)).not.toContain('my-smtp-password');
    expect(JSON.stringify(putJson)).not.toContain('whsec_test_secret');

    const raw = getRawNotificationSettings();
    expect(raw.smtp_password_enc).not.toContain('my-smtp-password');
    expect(raw.webhook_secret_enc).not.toContain('whsec_test_secret');
    expect(decryptSecret(raw.smtp_password_enc)).toBe('my-smtp-password');
    expect(decryptSecret(raw.webhook_secret_enc)).toBe('whsec_test_secret');

    // Updating another field keeps existing encrypted secrets intact
    const keepRes = await fetch(`${baseUrl}/notifications/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ alertsCooldownSec: 600 }),
    });
    expect(keepRes.status).toBe(200);
    expect(decryptSecret(getRawNotificationSettings().smtp_password_enc)).toBe('my-smtp-password');

    // Clearing removes secret
    const clearRes = await fetch(`${baseUrl}/notifications/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ clearSmtpPassword: true, clearWebhookSecret: true }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as { settings: { hasSmtpPassword: boolean; hasWebhookSecret: boolean } };
    expect(cleared.settings.hasSmtpPassword).toBe(false);
    expect(cleared.settings.hasWebhookSecret).toBe(false);
  });

  it('validates webhook URLs against unsafe schemes, unapproved HTTP, and cloud metadata SSRF', () => {
    expect(validateWebhookUrl('https://hooks.example.com/smdr').ok).toBe(true);
    expect(validateWebhookUrl('http://10.0.0.5:8080/hook').ok).toBe(false);
    expect(validateWebhookUrl('http://10.0.0.5:8080/hook', { allowHttp: true }).ok).toBe(true);
    expect(validateWebhookUrl('http://169.254.169.254/latest/meta-data', { allowHttp: true }).ok).toBe(false);
    expect(validateWebhookUrl('http://[fd00:ec2::254]/latest/meta-data', { allowHttp: true }).ok).toBe(false);
    expect(validateWebhookUrl('https://metadata.google.internal/computeMetadata/v1').ok).toBe(false);
    expect(validateWebhookUrl('file:///etc/passwd', { allowHttp: true }).ok).toBe(false);
  });

  it('guards against email header injection and validates recipient lists', () => {
    expect(stripHeaderInjection('Report\r\nBcc: evil@attacker.test')).toBe('Report Bcc: evil@attacker.test');
    const bad = validateEmailListStrict('ok@example.com, bad-email, evil@x.com\r\nBcc:a@b.com');
    expect(bad.valid).toBe(false);
    expect(bad.invalid.length).toBeGreaterThanOrEqual(2);
    const good = validateEmailListStrict('finance@example.com; ops@example.com, finance@example.com');
    expect(good.valid).toBe(true);
    expect(good.emails).toEqual(['finance@example.com', 'ops@example.com']);
  });

  it('formats Slack, Teams, and signed Generic JSON webhook payloads', async () => {
    const sample = {
      event: 'alert.created',
      severity: 'critical' as const,
      title: 'High Cost Call',
      message: 'Call exceeded threshold',
      timestamp: '2026-12-18T12:00:00.000Z',
      details: { PBX: 'HQ', Severity: 'CRITICAL' },
    };

    const slack = buildWebhookBody('slack', sample);
    expect(slack).toHaveProperty('attachments');
    const teams = buildWebhookBody('teams', sample);
    expect(teams).toMatchObject({ '@type': 'MessageCard', themeColor: 'DC2626' });
    const generic = buildWebhookBody('json', sample);
    expect(generic).toMatchObject({ source: 'smdr-insight', event: 'alert.created' });

    const bodyJson = JSON.stringify(generic);
    const sig = signWebhookPayload(bodyJson, 'my-hmac-key');
    const expected = 'sha256=' + crypto.createHmac('sha256', 'my-hmac-key').update(bodyJson, 'utf8').digest('hex');
    expect(sig).toBe(expected);
  });

  it('enforces minimum severity, cooldown deduplication, and retries transient failures', async () => {
    updateNotificationSettings(
      {
        smtpEnabled: true,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpSecure: 'starttls',
        smtpFrom: 'smdr@example.com',
        webhookEnabled: true,
        webhookFormat: 'json',
        webhookUrl: 'https://hooks.example.com/alerts',
        webhookSecret: 'secret-123',
        alertsEmailEnabled: true,
        alertsWebhookEnabled: true,
        alertsMinSeverity: 'warning',
        alertsRecipients: 'ops@example.com',
        alertsCooldownSec: 300,
      },
      'notif_super'
    );

    const insAlert = db.prepare(
      'INSERT INTO alert_events (severity, title, details) VALUES (?, ?, ?)'
    );
    const infoId = Number(insAlert.run('info', 'Time Change', 'Clock adjusted').lastInsertRowid);
    const warn1Id = Number(insAlert.run('warning', 'High Cost Call', 'Call #1 PHP 900').lastInsertRowid);
    const warn2Id = Number(insAlert.run('warning', 'High Cost Call', 'Call #2 PHP 950').lastInsertRowid);

    // Info filtered out
    expect(enqueueAlertNotification(infoId)).toBe(0);
    // First warning queues both email + webhook
    expect(enqueueAlertNotification(warn1Id)).toBe(2);
    // Second identical warning suppressed by cooldown
    expect(enqueueAlertNotification(warn2Id)).toBe(0);

    let webhookCalls = 0;
    let emailCalls = 0;
    let receivedSig = '';
    setNotificationTestHooks({
      async sendEmail() {
        emailCalls += 1;
        return { ok: true, responseCode: 250 };
      },
      async sendWebhook(_settings, _url, _body, headers) {
        webhookCalls += 1;
        receivedSig = headers['X-SMDR-Signature'] || '';
        if (webhookCalls === 1) {
          return { ok: false, responseCode: 503, error: 'HTTP 503 Service Unavailable' };
        }
        return { ok: true, responseCode: 200 };
      },
    });

    const firstPass = await processNotificationOutbox({ now: new Date('2026-12-18T12:00:00Z') });
    expect(firstPass.sent).toBe(1);
    expect(firstPass.retried).toBe(1);
    expect(emailCalls).toBe(1);
    expect(webhookCalls).toBe(1);
    expect(receivedSig).toMatch(/^sha256=[0-9a-f]{64}$/);

    // Second pass after backoff succeeds
    const secondPass = await processNotificationOutbox({ now: new Date('2026-12-18T12:01:00Z') });
    expect(secondPass.sent).toBe(1);
    expect(secondPass.failed).toBe(0);
  });

  it('delivers scheduled reports via configured email/webhook channels and supports manual Run now', async () => {
    setReportDeliveryTransport(createOutboundReportDeliveryTransport());

    updateNotificationSettings(
      {
        smtpEnabled: true,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpSecure: 'starttls',
        smtpFrom: 'reports@example.com',
        webhookEnabled: true,
        webhookFormat: 'slack',
        webhookUrl: 'https://hooks.slack.com/services/T1/B1/KEY',
      },
      'notif_super'
    );

    const sentEmails: Array<{ to: string[]; attachmentName?: string | null }> = [];
    const sentWebhooks: string[] = [];
    setNotificationTestHooks({
      async sendEmail(_s, mail) {
        sentEmails.push({ to: mail.to, attachmentName: mail.attachmentName });
        return { ok: true, responseCode: 250 };
      },
      async sendWebhook(_s, _url, bodyJson) {
        sentWebhooks.push(bodyJson);
        return { ok: true, responseCode: 200 };
      },
    });

    const createRes = await fetch(`${baseUrl}/reports/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${billingToken}` },
      body: JSON.stringify({
        name: 'Daily Finance Test',
        reportType: 'department_summary',
        frequency: 'daily 06:00',
        format: 'csv',
        deliveryChannel: 'both',
        recipients: 'finance@example.com',
        timezone: 'UTC',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: number; delivery_channel: string };
    expect(created.delivery_channel).toBe('both');

    const runRes = await fetch(`${baseUrl}/reports/schedules/${created.id}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${billingToken}` },
    });
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as { status: string; deliveryStatus: string; fileName: string };
    expect(runJson.status).toBe('completed');
    expect(runJson.deliveryStatus).toBe('delivered');
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].to).toEqual(['finance@example.com']);
    expect(sentEmails[0].attachmentName).toBe(runJson.fileName);
    expect(sentWebhooks).toHaveLength(1);
    expect(sentWebhooks[0]).toContain('Daily Finance Test');

    // Archive-only schedule never calls SMTP or webhook
    const archiveRes = await fetch(`${baseUrl}/reports/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${billingToken}` },
      body: JSON.stringify({
        name: 'Archive Only Test',
        reportType: 'department_summary',
        frequency: 'daily 07:00',
        format: 'csv',
        deliveryChannel: 'archive_only',
        recipients: '',
        timezone: 'UTC',
      }),
    });
    expect(archiveRes.status).toBe(201);
    const archiveCreated = (await archiveRes.json()) as { id: number };
    const archiveRun = (await (
      await fetch(`${baseUrl}/reports/schedules/${archiveCreated.id}/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${billingToken}` },
      })
    ).json()) as { status: string; deliveryStatus: string };
    expect(archiveRun.status).toBe('completed');
    expect(archiveRun.deliveryStatus).toBe('saved_only');
    expect(sentEmails).toHaveLength(1);
    expect(sentWebhooks).toHaveLength(1);
  });

  it('enforces RBAC on delivery settings, test sends, and history retry', async () => {
    // Report Viewer denied everywhere
    expect((await fetch(`${baseUrl}/notifications/settings`, { headers: { Authorization: `Bearer ${viewerToken}` } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/notifications/deliveries`, { headers: { Authorization: `Bearer ${viewerToken}` } })).status).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/notifications/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
          body: JSON.stringify({ smtpEnabled: true }),
        })
      ).status
    ).toBe(403);

    // Billing Admin can read settings/history and retry, but cannot edit SMTP/webhook creds or send test probes
    expect((await fetch(`${baseUrl}/notifications/settings`, { headers: { Authorization: `Bearer ${billingToken}` } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/notifications/deliveries`, { headers: { Authorization: `Bearer ${billingToken}` } })).status).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/notifications/settings`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${billingToken}` },
          body: JSON.stringify({ smtpEnabled: true }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/notifications/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${billingToken}` },
          body: JSON.stringify({ channel: 'webhook' }),
        })
      ).status
    ).toBe(403);

    // Super Admin can send live test webhook and Billing Admin can retry a failed record
    updateNotificationSettings(
      {
        webhookEnabled: true,
        webhookUrl: 'https://hooks.example.com/test',
      },
      'notif_super'
    );
    let attempts = 0;
    setNotificationTestHooks({
      async sendWebhook() {
        attempts += 1;
        return attempts === 1 ? { ok: false, responseCode: 500, error: 'boom' } : { ok: true, responseCode: 200 };
      },
    });
    const testFailRes = await fetch(`${baseUrl}/notifications/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superAdminToken}` },
      body: JSON.stringify({ channel: 'webhook' }),
    });
    expect(testFailRes.status).toBe(502);
    const failedJson = (await testFailRes.json()) as { deliveryId: number; ok: boolean };
    expect(failedJson.ok).toBe(false);

    const retryRes = await fetch(`${baseUrl}/notifications/deliveries/${failedJson.deliveryId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${billingToken}` },
    });
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as { ok: boolean; delivery: { status: string } };
    expect(retryJson.ok).toBe(true);
    expect(retryJson.delivery.status).toBe('sent');

    // Retrying an already-sent delivery must return 409 Conflict and not resend
    const doubleRetryRes = await fetch(`${baseUrl}/notifications/deliveries/${failedJson.deliveryId}/retry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${billingToken}` },
    });
    expect(doubleRetryRes.status).toBe(409);
    expect(attempts).toBe(2);
  });

  it('prevents duplicate sends when concurrent outbox workers run simultaneously', async () => {
    updateNotificationSettings(
      {
        webhookEnabled: true,
        webhookUrl: 'https://hooks.example.com/race',
        alertsWebhookEnabled: true,
        alertsMinSeverity: 'warning',
        alertsCooldownSec: 0,
      },
      'notif_super'
    );
    const alertId = Number(
      db.prepare('INSERT INTO alert_events (severity, title, details) VALUES (?, ?, ?)').run('critical', 'Race Test', 'Details').lastInsertRowid
    );
    expect(enqueueAlertNotification(alertId)).toBe(1);

    let sendCount = 0;
    let releaseSend!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    setNotificationTestHooks({
      async sendWebhook() {
        sendCount += 1;
        await gate;
        return { ok: true, responseCode: 200 };
      },
    });

    const p1 = processNotificationOutbox({ now: new Date('2026-12-18T12:00:00Z') });
    const p2 = processNotificationOutbox({ now: new Date('2026-12-18T12:00:00Z') });
    await Promise.resolve();
    releaseSend();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(sendCount).toBe(1);
    expect(r1.sent + r2.sent).toBe(1);
    expect(r1.processed + r2.processed).toBe(1);
  });

  it('marks rows stuck at max attempts as failed instead of executing an extra attempt', async () => {
    updateNotificationSettings(
      {
        webhookEnabled: true,
        webhookUrl: 'https://hooks.example.com/cap',
        alertsWebhookEnabled: true,
        alertsMinSeverity: 'warning',
        alertsCooldownSec: 0,
      },
      'notif_super'
    );
    const id = Number(
      db
        .prepare(
          `INSERT INTO notification_deliveries
           (event_kind, channel, target, subject, payload_json, status, attempt_count, last_error)
           VALUES ('alert', 'webhook', 'https://hooks.example.com/cap', 'Cap Test', '{}', 'pending', 3, 'Worker stopped mid-send')`
        )
        .run().lastInsertRowid
    );

    let sendCalls = 0;
    setNotificationTestHooks({
      async sendWebhook() {
        sendCalls += 1;
        return { ok: true, responseCode: 200 };
      },
    });

    const pass = await processNotificationOutbox({ now: new Date('2026-12-18T12:00:00Z') });
    expect(sendCalls).toBe(0);
    expect(pass.processed).toBe(1);
    expect(pass.failed).toBe(1);
    const row = db.prepare('SELECT status, attempt_count FROM notification_deliveries WHERE id = ?').get(id) as {
      status: string;
      attempt_count: number;
    };
    expect(row.status).toBe('failed');
    expect(row.attempt_count).toBe(3);
  });
});
