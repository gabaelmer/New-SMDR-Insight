import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const tempDir = vi.hoisted(() => {
  const root = process.getBuiltinModule('fs').mkdtempSync('/tmp/smdr-audit-fixes-');
  process.env.SMDR_DATA_DIR = root;
  return root;
});

import { hashPassword, signToken } from '../src/server/auth.ts';
import { db, DB_PATH, initSchema } from '../src/server/db.ts';
import { buildReportDataset } from '../src/server/reports.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { buildSampleCallSet } from '../src/server/smdr/simulator.ts';

let server: http.Server;
let baseUrl = '';
let adminToken = '';
let primarySiteId = 1;
let primaryPbxId = 1;

beforeAll(async () => {
  expect(DB_PATH).toBe(`${tempDir}/smdr-insight.db`);
  initSchema();
  seedInitialData({ cleanProduction: true });

  const adminId = Number(
    db
      .prepare(
        "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES ('audit_admin', 'Audit Admin', 'audit@example.com', 'Super Administrator', NULL, ?, 1)"
      )
      .run(hashPassword('AuditAdmin!2026')).lastInsertRowid
  );
  adminToken = signToken({
    id: adminId,
    username: 'audit_admin',
    fullName: 'Audit Admin',
    email: 'audit@example.com',
    role: 'Super Administrator',
    departmentId: null,
  });

  const pbxRow = db.prepare('SELECT id, site_id FROM pbx_systems ORDER BY id LIMIT 1').get() as {
    id: number;
    site_id: number;
  };
  primaryPbxId = pbxRow.id;
  primarySiteId = pbxRow.site_id;

  const app = express();
  app.use(express.json());
  app.use('/api/v1', apiRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  baseUrl = `http://127.0.0.1:${port}/api/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Application audit regression fixes', () => {
  it('evaluates after_hours in the PBX local timezone (Asia/Manila) for /calls and /alerts', async () => {
    const phtBusinessCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, '2026-12-10T02:00:00Z', '2026-12-10T02:02:00Z', '2026-12-10',
                    120, 120, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '2001', '88102000', 0, 0, 0)`
        )
        .run('tz-biz-hours-10am-pht', primaryPbxId, primarySiteId).lastInsertRowid
    );

    const phtEveningCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, '2026-12-10T13:00:00Z', '2026-12-10T13:02:00Z', '2026-12-10',
                    120, 120, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '2002', '88102001', 0, 0, 0)`
        )
        .run('tz-after-hours-9pm-pht', primaryPbxId, primarySiteId).lastInsertRowid
    );

    try {
      const callsRes = await fetch(`${baseUrl}/calls?afterHours=1&startDate=2026-12-10&endDate=2026-12-10`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(callsRes.status).toBe(200);
      const callsJson = (await callsRes.json()) as { items: Array<{ id: number }> };
      expect(callsJson.items.map((c) => c.id)).toEqual([phtEveningCallId]);

      const alertsRes = await fetch(`${baseUrl}/alerts?siteId=${primarySiteId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(alertsRes.status).toBe(200);
      const alertsJson = (await alertsRes.json()) as {
        rules: Array<{ rule_type: string; matchingCount: number }>;
      };
      const afterHoursRule = alertsJson.rules.find((r) => r.rule_type === 'after_hours');
      expect(afterHoursRule?.matchingCount).toBe(1);
    } finally {
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(phtBusinessCallId, phtEveningCallId);
    }
  });

  it('uses local_business_date and PBX local hour consistently across dashboard, calls, reports, and markup-preview', async () => {
    // 2026-12-31T22:00:00Z == 2027-01-01 06:00:00 Asia/Manila (year + day boundary)
    const earlyMorningPhtId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, '2026-12-31T22:00:00Z', '2026-12-31T22:01:00Z', '2027-01-01',
                    60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2003', '09171234567', 500, 575, 69)`
        )
        .run('local-date-boundary-pht', primaryPbxId, primarySiteId).lastInsertRowid
    );

    const periodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2027-01', '2027-01-01', '2027-01-31', 'open')"
        )
        .run().lastInsertRowid
    );

    try {
      const dashJan01 = (await (
        await fetch(`${baseUrl}/dashboard/summary?startDate=2027-01-01&endDate=2027-01-01`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json()) as {
        kpis: { totalCalls: number };
        byHour: Array<{ hour: string; totalCalls: number }>;
        byDay: Array<{ date: string; totalCalls: number }>;
      };
      expect(dashJan01.kpis.totalCalls).toBe(1);
      expect(dashJan01.byDay.map((d) => d.date)).toEqual(['2027-01-01']);
      expect(dashJan01.byHour.map((h) => h.hour)).toEqual(['06']);

      const dashDec31 = (await (
        await fetch(`${baseUrl}/dashboard/summary?startDate=2026-12-31&endDate=2026-12-31`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json()) as { kpis: { totalCalls: number } };
      expect(dashDec31.kpis.totalCalls).toBe(0);

      const callsJan01 = (await (
        await fetch(`${baseUrl}/calls?startDate=2027-01-01&endDate=2027-01-01`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json()) as { total: number; items: Array<{ id: number }> };
      expect(callsJan01.total).toBe(1);
      expect(callsJan01.items[0].id).toBe(earlyMorningPhtId);

      const hourReport = buildReportDataset('department_summary', {
        groupBy: 'hour',
        startDate: '2027-01-01',
        endDate: '2027-01-01',
      });
      expect(hourReport.rows[0]?.[0]).toBe('06:00');

      const previewRes = await fetch(`${baseUrl}/accounting/markup-preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodId, callType: 'MOBILE', newMarkupPct: 20 }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as { callCount: number };
      expect(previewJson.callCount).toBe(1);
    } finally {
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(earlyMorningPhtId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
    }
  });

  it('formats SMDR simulator timestamps in the controller timezone instead of UTC', () => {
    const sample = buildSampleCallSet(new Date('2026-12-10T02:15:30Z'), 'Asia/Manila');
    expect(sample.length).toBeGreaterThan(0);
    // level2_207 starts with flag(1) + date(5) + start_time(8)
    expect(sample[0].raw.slice(1, 15)).toBe('12/10 10:15:30');
  });

  it('omits internal pbxIpAddress and pbxSmdrPort from /auth/status after commissioning', async () => {
    const res = await fetch(`${baseUrl}/auth/status`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.needsBootstrap).toBe(false);
    expect(json.pbxIpAddress).toBeUndefined();
    expect(json.pbxSmdrPort).toBeUndefined();
  });

  it('scopes unknown_extensions registry and zero_usage site gaps by department RBAC', async () => {
    const site2Id = Number(
      db.prepare("INSERT INTO sites (enterprise_id, name, site_code) VALUES (1, 'Cebu Branch', 'CEB')").run()
        .lastInsertRowid
    );
    const pbx2Id = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, status) VALUES (?, 'Cebu MiVB', '10.20.0.10', 1752, '002', 'error')"
        )
        .run(site2Id).lastInsertRowid
    );
    const dept1Id = Number(
      db.prepare("INSERT INTO departments (site_id, name) VALUES (?, 'HQ Ops')").run(primarySiteId).lastInsertRowid
    );
    const mgrId = Number(
      db
        .prepare(
          "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES ('audit_mgr', 'HQ Manager', 'mgr@example.com', 'Department Manager', ?, ?, 1)"
        )
        .run(dept1Id, hashPassword('MgrPass!2026')).lastInsertRowid
    );
    const mgrToken = signToken({
      id: mgrId,
      username: 'audit_mgr',
      fullName: 'HQ Manager',
      email: 'mgr@example.com',
      role: 'Department Manager',
      departmentId: dept1Id,
    });
    const unkId = Number(
      db
        .prepare(
          "INSERT INTO unknown_extensions (pbx_id, extension_number, first_seen_at, last_seen_at, total_call_count, assignment_status) VALUES (?, '8899', '2026-12-10T10:00:00Z', '2026-12-10T10:00:00Z', 5, 'unassigned')"
        )
        .run(pbx2Id).lastInsertRowid
    );

    try {
      const unkRes = await fetch(`${baseUrl}/calls/exceptions?view=unknown_extensions&statusFilter=active`, {
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      expect(unkRes.status).toBe(200);
      const unkJson = (await unkRes.json()) as {
        registry: Array<{ extensionNumber: string }>;
        registrySummary: { unassignedCount: number };
      };
      expect(unkJson.registry.some((r) => r.extensionNumber === '8899')).toBe(false);
      expect(unkJson.registrySummary.unassignedCount).toBe(0);

      const zeroRes = await fetch(`${baseUrl}/calls/exceptions?view=zero_usage&startDate=2026-12-01&endDate=2026-12-31`, {
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      expect(zeroRes.status).toBe(200);
      const zeroJson = (await zeroRes.json()) as {
        siteGaps: Array<{ siteId: number }>;
      };
      expect(zeroJson.siteGaps.some((s) => s.siteId === site2Id)).toBe(false);
    } finally {
      db.prepare('DELETE FROM unknown_extensions WHERE id = ?').run(unkId);
      db.prepare('DELETE FROM users WHERE id = ?').run(mgrId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(dept1Id);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbx2Id);
      db.prepare('DELETE FROM sites WHERE id = ?').run(site2Id);
    }
  });
});
