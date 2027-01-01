import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const tempRoot = vi.hoisted(() => {
  const root = process.getBuiltinModule('fs').mkdtempSync('/tmp/smdr-live-transport-');
  process.env.SMDR_DATA_DIR = root;
  process.env.SMDR_DELIVERY_SECRET = 'live-transport-loopback-secret-key';
  return root;
});

import { db, initSchema, REPORTS_DIR } from '../src/server/db.ts';
import {
  dispatchSmtpEmail,
  dispatchWebhook,
  getRawNotificationSettings,
  setNotificationTestHooks,
  signWebhookPayload,
  updateNotificationSettings,
} from '../src/server/notifications.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { smdrCollector } from '../src/server/smdr/collector.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function startLoopbackSmtpServer() {
  const received = {
    mailFrom: '',
    rcptTo: [] as string[],
    authPayloads: [] as string[],
    data: '',
  };

  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let expectingAuthPlain = false;
    let authLoginStep: 0 | 1 | 2 = 0;
    let dataLines: string[] = [];

    socket.write('220 loopback.local ESMTP ready\r\n');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\n')) {
        const idx = buffer.indexOf('\n');
        const rawLine = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);

        if (inData) {
          if (rawLine === '.') {
            inData = false;
            received.data = dataLines.join('\r\n');
            dataLines = [];
            socket.write('250 2.0.0 OK queued\r\n');
          } else {
            dataLines.push(rawLine.startsWith('..') ? rawLine.slice(1) : rawLine);
          }
          continue;
        }

        if (expectingAuthPlain) {
          expectingAuthPlain = false;
          received.authPayloads.push(Buffer.from(rawLine, 'base64').toString('utf8'));
          socket.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }

        if (authLoginStep === 1) {
          authLoginStep = 2;
          received.authPayloads.push(Buffer.from(rawLine, 'base64').toString('utf8'));
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }

        if (authLoginStep === 2) {
          authLoginStep = 0;
          received.authPayloads.push(Buffer.from(rawLine, 'base64').toString('utf8'));
          socket.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }

        const upper = rawLine.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-loopback.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          const rest = rawLine.slice('AUTH PLAIN'.length).trim();
          if (rest) {
            received.authPayloads.push(Buffer.from(rest, 'base64').toString('utf8'));
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else {
            expectingAuthPlain = true;
            socket.write('334 \r\n');
          }
        } else if (upper.startsWith('AUTH LOGIN')) {
          authLoginStep = 1;
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          received.mailFrom = rawLine.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          received.rcptTo.push(rawLine.slice(8).trim());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  return { server, received };
}

beforeAll(() => {
  initSchema();
  seedInitialData({ cleanProduction: true });
  setNotificationTestHooks(null);
});

afterAll(() => {
  try {
    smdrCollector.stopAll();
  } catch {
    // ignore
  }
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('Real loopback wire-protocol transports (SMTP, Webhook HTTP, MiVB TCP SMDR)', () => {
  it('delivers authenticated email with CSV attachment over a real loopback SMTP socket and rejects outside paths', async () => {
    const { server, received } = startLoopbackSmtpServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      fs.mkdirSync(REPORTS_DIR, { recursive: true });
      const reportFile = path.join(REPORTS_DIR, 'loopback-report.csv');
      fs.writeFileSync(reportFile, 'Department,Calls,Total PHP\nSales,12,450.00\n', 'utf8');

      updateNotificationSettings(
        {
          smtpEnabled: true,
          smtpHost: '127.0.0.1',
          smtpPort: port,
          smtpSecure: 'none',
          smtpUsername: 'smdr-mailer',
          smtpPassword: 'loopback-smtp-password',
          smtpFrom: 'noreply@smdr.local',
          smtpRejectUnauthorized: true,
        },
        'loopback_test'
      );

      const settings = getRawNotificationSettings();
      const result = await dispatchSmtpEmail(settings, {
        to: ['finance@smdr.local'],
        subject: 'Daily Chargeback\r\nBcc: injected@evil.test',
        text: 'Attached is the daily summary report.',
        attachmentPath: reportFile,
        attachmentName: 'loopback-report.csv',
      });

      expect(result.ok).toBe(true);
      expect(result.responseCode).toBe(250);
      expect(received.mailFrom).toContain('noreply@smdr.local');
      expect(received.rcptTo.join(',')).toContain('finance@smdr.local');
      expect(received.authPayloads.join(' ')).toContain('smdr-mailer');
      expect(received.authPayloads.join(' ')).toContain('loopback-smtp-password');
      expect(received.data).toContain('Subject: Daily Chargeback Bcc: injected@evil.test');
      expect(received.data).not.toContain('\r\nBcc:');
      expect(received.data).toContain('loopback-report.csv');
      expect(received.data).toContain('Attached is the daily summary report.');

      // Attachment outside REPORTS_DIR must be refused before opening SMTP
      const outsidePath = path.join(tempRoot, 'outside-secret.csv');
      fs.writeFileSync(outsidePath, 'secret', 'utf8');
      const blocked = await dispatchSmtpEmail(settings, {
        to: ['finance@smdr.local'],
        subject: 'Blocked test',
        text: 'Should not send',
        attachmentPath: outsidePath,
        attachmentName: 'outside-secret.csv',
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toContain('missing or unavailable');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('delivers signed JSON payloads over real loopback HTTP and reports non-2xx errors', async () => {
    let statusToReturn = 202;
    let receivedMethod = '';
    let receivedEvent = '';
    let receivedSig = '';
    let receivedBody = '';

    const server = http.createServer((req, res) => {
      receivedMethod = req.method || '';
      receivedEvent = String(req.headers['x-smdr-event'] || '');
      receivedSig = String(req.headers['x-smdr-signature'] || '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        receivedBody = Buffer.concat(chunks).toString('utf8');
        res.statusCode = statusToReturn;
        res.setHeader('Content-Type', 'application/json');
        res.end(statusToReturn >= 400 ? '{"error":"busy"}' : '{"ok":true}');
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const secret = 'loopback-webhook-hmac-key';
      updateNotificationSettings(
        {
          webhookEnabled: true,
          webhookFormat: 'json',
          webhookUrl: `http://127.0.0.1:${port}/hooks/smdr`,
          webhookSecret: secret,
          webhookAllowHttp: true,
        },
        'loopback_test'
      );

      const settings = getRawNotificationSettings();
      const okRes = await dispatchWebhook(settings, {
        event: 'alert.created',
        severity: 'warning',
        title: 'Loopback Cost Spike',
        message: 'Test alert delivered over real HTTP socket',
        timestamp: '2026-12-31T12:00:00.000Z',
        details: { Extension: '2001' },
      });

      expect(okRes.ok).toBe(true);
      expect(okRes.responseCode).toBe(202);
      expect(receivedMethod).toBe('POST');
      expect(receivedEvent).toBe('alert.created');
      expect(receivedSig).toBe(signWebhookPayload(receivedBody, secret));
      expect(JSON.parse(receivedBody)).toMatchObject({
        source: 'smdr-insight',
        event: 'alert.created',
        title: 'Loopback Cost Spike',
      });

      statusToReturn = 503;
      const errRes = await dispatchWebhook(settings, {
        event: 'alert.created',
        severity: 'critical',
        title: 'Retryable Error',
        message: 'Expect 503 propagation',
        timestamp: '2026-12-31T12:01:00.000Z',
      });
      expect(errRes.ok).toBe(false);
      expect(errRes.responseCode).toBe(503);
      expect(errRes.error).toContain('HTTP 503');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('streams chunked Telnet-wrapped MiVB SMDR records over a real loopback TCP socket and correlates them', async () => {
    const sockets = new Set<net.Socket>();
    const sampleDate = new Date();
    const mm = String(sampleDate.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(sampleDate.getUTCDate()).padStart(2, '0');
    const rawLine = encodeFixedWidthRecord('level2_207', {
      long_call_flag: ' ',
      date: `${mm}/${dd}`,
      start_time: '09:15:30',
      duration: '00:02:15',
      calling_party: '4101',
      time_to_answer: '004',
      called_party: '4102',
      completion_status: 'A',
      system_id: '001',
      call_identifier: `L${crypto.randomInt(100000, 999999)}`,
    });
    const wireFrame = Buffer.from(`\xff\xfb\x01${rawLine}\r\n`, 'latin1');

    const tcpServer = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      // Send the frame across 3 arbitrary chunks to verify streaming reassembly
      const cut1 = 18;
      const cut2 = 97;
      socket.write(wireFrame.subarray(0, cut1));
      setTimeout(() => socket.write(wireFrame.subarray(cut1, cut2)), 20);
      setTimeout(() => socket.write(wireFrame.subarray(cut2)), 40);
    });

    await new Promise<void>((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
    const port = (tcpServer.address() as net.AddressInfo).port;

    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (
            site_id, name, ip_address, smdr_port, system_id, parser_profile, collection_enabled,
            home_area_code, trunk_access_code, digit_input_mode, initial_reconnect_sec, max_reconnect_sec
          ) VALUES (?, 'Loopback MiVB', '127.0.0.1', ?, '001', 'level2_207', 1, '02', '9', 'user', 60, 60)`
        )
        .run(siteRow.id, port).lastInsertRowid
    );

    try {
      smdrCollector.connectController(pbxId);

      const rawRow = await waitFor(() =>
        db
          .prepare('SELECT id, parse_status, correlation_status FROM raw_smdr_records WHERE pbx_id = ? LIMIT 1')
          .get(pbxId) as { id: number; parse_status: string; correlation_status: string } | undefined
      );
      expect(rawRow.parse_status).toBe('parsed');
      expect(rawRow.correlation_status).toBe('correlated');

      const pbxRow = db.prepare('SELECT status FROM pbx_systems WHERE id = ?').get(pbxId) as { status: string };
      expect(pbxRow.status).toBe('connected');

      const callRow = await waitFor(() =>
        db
          .prepare('SELECT calling_party, called_party, total_duration_sec, outcome FROM logical_calls WHERE pbx_id = ? LIMIT 1')
          .get(pbxId) as
          | { calling_party: string; called_party: string; total_duration_sec: number; outcome: string }
          | undefined
      );
      expect(callRow.calling_party).toBe('4101');
      expect(callRow.called_party).toBe('4102');
      expect(callRow.total_duration_sec).toBe(135);
      expect(callRow.outcome).toBe('ANSWERED');

      // Remote socket close marks controller disconnected and logs event
      for (const s of sockets) s.end();
      const disconnectEv = await waitFor(() =>
        db
          .prepare(
            "SELECT event_type FROM pbx_connection_events WHERE pbx_id = ? AND event_type = 'disconnected' LIMIT 1"
          )
          .get(pbxId) as { event_type: string } | undefined
      );
      expect(disconnectEv.event_type).toBe('disconnected');
    } finally {
      smdrCollector.disconnectController(pbxId);
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    }
  });
});
