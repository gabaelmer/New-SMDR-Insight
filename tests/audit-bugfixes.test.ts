import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const tempDir = vi.hoisted(() => {
  const root = process.getBuiltinModule('fs').mkdtempSync('/tmp/smdr-audit-fixes-');
  process.env.SMDR_DATA_DIR = root;
  return root;
});

import { formatDuration, formatPhp } from '../src/lib/api.ts';
import { parseDelimitedRow } from '../src/lib/csv.ts';
import { hashPassword, signToken } from '../src/server/auth.ts';
import { db, DB_PATH, escapeLikePattern, initSchema } from '../src/server/db.ts';
import { batchResolveCallParties, resolveLegParties } from '../src/server/extensionResolver.ts';
import { buildWebhookBody, normalizeIsoTimestamp, validateWebhookUrl } from '../src/server/notifications.ts';
import { buildReportDataset } from '../src/server/reports.ts';
import { getReconciliationBatchDetail, parseDurationSeconds } from '../src/server/reconciliation.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { calculateChargeFromRule } from '../src/server/smdr/rating.ts';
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

    const existingPeriod = db
      .prepare("SELECT id FROM billing_periods WHERE period_code = '2027-01'")
      .get() as { id: number } | undefined;
    const createdPeriod = !existingPeriod;
    const periodId = existingPeriod
      ? existingPeriod.id
      : Number(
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
      if (createdPeriod) {
        db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      }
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

  it('uses local_business_date in /accounting/chargeback and /tariffs/impact-preview across UTC midnight', async () => {
    const deptId = Number(
      db.prepare("INSERT INTO departments (site_id, name) VALUES (?, 'Finance Audit')").run(primarySiteId).lastInsertRowid
    );
    const planRow = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 ORDER BY id LIMIT 1').get() as {
      id: number;
    };
    const openPeriodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2028-01', '2028-01-01', '2028-01-31', 'open')"
        )
        .run().lastInsertRowid
    );
    const lockedPeriodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2027-12', '2027-12-01', '2027-12-31', 'locked')"
        )
        .run().lastInsertRowid
    );
    // 2027-12-31T22:00:00Z == 2028-01-01 06:00:00 Asia/Manila (billing_period_id IS NULL)
    const callJan01Id = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, department_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, normalized_number,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, ?, '2027-12-31T22:00:00Z', '2027-12-31T22:01:00Z', '2028-01-01',
                    60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2010', '09171230000', '09171230000', 500, 575, 69)`
        )
        .run('chargeback-pht-midnight', primaryPbxId, primarySiteId, deptId).lastInsertRowid
    );
    const lockedCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, department_id, billing_period_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, normalized_number,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, ?, ?, '2027-12-15T04:00:00Z', '2027-12-15T04:01:00Z', '2027-12-15',
                    60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2010', '09171230001', '09171230001', 500, 575, 69)`
        )
        .run('chargeback-locked-call', primaryPbxId, primarySiteId, deptId, lockedPeriodId).lastInsertRowid
    );

    try {
      const cbRes = await fetch(`${baseUrl}/accounting/chargeback?periodId=${openPeriodId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(cbRes.status).toBe(200);
      const cbJson = (await cbRes.json()) as {
        rows: Array<{ departmentId: number; totalCalls: number; subscriberChargeCentavos: number }>;
      };
      const row = cbJson.rows.find((r) => r.departmentId === deptId);
      expect(row?.totalCalls).toBe(1);
      expect(row?.subscriberChargeCentavos).toBe(575);

      const impactRes = await fetch(`${baseUrl}/tariffs/impact-preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: planRow.id,
          effectiveFrom: '2028-01-01',
          patterns: [
            {
              rateName: 'Mobile Updated',
              callType: 'MOBILE',
              pattern: '^09',
              priority: 20,
              initialChargeCentavos: 600,
              initialIntervalSec: 60,
              subsequentChargeCentavos: 600,
              subsequentIntervalSec: 60,
              connectionFeeCentavos: 0,
              minimumChargeCentavos: 0,
              minDurationSec: 0,
              subscriberMarkupPct: 20,
              fixedFeeCentavos: 0,
              roundingMode: 'ceil',
              taxPercent: 12,
              enabled: true,
            },
          ],
        }),
      });
      expect(impactRes.status).toBe(200);
      const impactJson = (await impactRes.json()) as { changedCalls: number };
      expect(impactJson.changedCalls).toBe(1);
    } finally {
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(callJan01Id, lockedCallId);
      db.prepare('DELETE FROM billing_periods WHERE id IN (?, ?)').run(openPeriodId, lockedPeriodId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
    }
  });

  it('matches rating engine half-up rounding and fixed_fee_centavos in /accounting/markup-preview', async () => {
    const planRow = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 ORDER BY id LIMIT 1').get() as {
      id: number;
    };
    const rvRow = db
      .prepare('SELECT id FROM rate_versions WHERE tariff_plan_id = ? AND is_active = 1 ORDER BY id DESC LIMIT 1')
      .get(planRow.id) as { id: number };
    const patId = Number(
      db
        .prepare(
          `INSERT INTO digit_patterns (
            rate_version_id, rate_name, call_type, pattern, priority,
            initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec,
            subscriber_markup_pct, fixed_fee_centavos, rounding_mode, tax_percent, enabled
          ) VALUES (?, 'Fixed Fee Mobile Audit', 'MOBILE', '^09', 99, 625, 60, 625, 60, 2.32, 50, 'ceil', 12, 1)`
        )
        .run(rvRow.id).lastInsertRowid
    );
    const periodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2028-02', '2028-02-01', '2028-02-29', 'open')"
        )
        .run().lastInsertRowid
    );
    const callId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, billing_period_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES ('markup-halfup-fixed', ?, ?, ?, '2028-02-10T04:00:00Z', '2028-02-10T04:01:00Z', '2028-02-10',
                    60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2011', '09171239999', 625, 690, 83)`
        )
        .run(primaryPbxId, primarySiteId, periodId).lastInsertRowid
    );
    const chargeId = Number(
      db
        .prepare(
          `INSERT INTO call_charges (
            logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json
          ) VALUES (?, ?, ?, ?, 625, 690, 83, '{}')`
        )
        .run(callId, planRow.id, rvRow.id, patId).lastInsertRowid
    );

    try {
      const expected = calculateChargeFromRule({
        durationSec: 60,
        initialChargeCentavos: 625,
        initialIntervalSec: 60,
        subsequentChargeCentavos: 625,
        subsequentIntervalSec: 60,
        connectionFeeCentavos: 0,
        subscriberMarkupPct: 2.32,
        fixedFeeCentavos: 50,
        roundingMode: 'ceil',
        taxPercent: 12,
      });

      const res = await fetch(`${baseUrl}/accounting/markup-preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodId, callType: 'MOBILE', newMarkupPct: 2.32 }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        projectedSubtotalCentavos: number;
        projectedTaxCentavos: number;
      };
      expect(json.projectedSubtotalCentavos).toBe(expected.subscriberChargeCentavos);
      expect(json.projectedTaxCentavos).toBe(expected.taxCentavos);
    } finally {
      db.prepare('DELETE FROM call_charges WHERE id = ?').run(chargeId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      db.prepare('DELETE FROM digit_patterns WHERE id = ?').run(patId);
    }
  });

  it('resolves historical party ownership by PBX local date across UTC midnight in batchResolveCallParties and resolveLegParties', () => {
    const empOldId = Number(
      db
        .prepare("INSERT INTO employees (employee_code, full_name, site_id) VALUES ('TZ-OLD', 'Old Year Owner', ?)")
        .run(primarySiteId).lastInsertRowid
    );
    const empNewId = Number(
      db
        .prepare("INSERT INTO employees (employee_code, full_name, site_id) VALUES ('TZ-NEW', 'New Year Owner', ?)")
        .run(primarySiteId).lastInsertRowid
    );
    const extId = Number(
      db
        .prepare("INSERT INTO extensions (pbx_id, extension_number, label, extension_type) VALUES (?, '2991', 'Handover Ext', 'user')")
        .run(primaryPbxId).lastInsertRowid
    );
    const a1Id = Number(
      db
        .prepare(
          "INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, '2026-01-01', '2026-12-31')"
        )
        .run(extId, empOldId).lastInsertRowid
    );
    const a2Id = Number(
      db
        .prepare(
          "INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, '2027-01-01', NULL)"
        )
        .run(extId, empNewId).lastInsertRowid
    );

    try {
      // 2026-12-31T22:00:00Z == 2027-01-01 06:00:00 Asia/Manila
      const resolvedCalls = batchResolveCallParties(
        [
          {
            id: 999001,
            pbx_id: primaryPbxId,
            started_at: '2026-12-31T22:00:00Z',
            direction: 'OUTBOUND',
            destination_type: 'LOCAL',
            calling_party: '2991',
            called_party: '88101234',
            extension_number: '2991',
          },
        ],
        new Map()
      );
      expect(resolvedCalls[0].employee_name).toBe('New Year Owner');
      expect(resolvedCalls[0].calling_party_employee).toBe('New Year Owner');

      const resolvedLegs = resolveLegParties([
        {
          pbx_id: primaryPbxId,
          started_at: '2026-12-31T22:00:00Z',
          calling_party: '2991',
          called_party: '88101234',
          third_party: null,
        },
      ]);
      expect(resolvedLegs[0].calling_party_employee).toBe('New Year Owner');
    } finally {
      db.prepare('DELETE FROM extension_assignments WHERE id IN (?, ?)').run(a1Id, a2Id);
      db.prepare('DELETE FROM extensions WHERE id = ?').run(extId);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(empOldId, empNewId);
    }
  });

  it('rejects invalid IANA timezones on enterprise/site endpoints and handles employee import/update safely', async () => {
    const badEntRes = await fetch(`${baseUrl}/organization/enterprise`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Audit Enterprise', timezone: 'Mars/Olympus_Mons' }),
    });
    expect(badEntRes.status).toBe(400);

    const badSiteRes = await fetch(`${baseUrl}/organization/sites`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad TZ Branch',
        siteCode: 'BTZ',
        homeAreaCode: '02',
        timezone: 'Invalid/Timezone',
      }),
    });
    expect(badSiteRes.status).toBe(400);

    const importRes = await fetch(`${baseUrl}/organization/employees/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        siteId: primarySiteId,
        pbxId: primaryPbxId,
        rowsText: [
          'employeeCode,fullName,email,deptName,extNum',
          'IMP-OK,Imported Employee,ok@example.com,Audit Import Dept,2992',
          'IMP-BADEXT,Bad Extension Emp,badext@example.com,Audit Import Dept,X',
          'IMP-BADEMAIL,Bad Email Emp,not-an-email,Audit Import Dept,2993',
        ].join('\n'),
      }),
    });
    expect(importRes.status).toBe(201);
    const importJson = (await importRes.json()) as { imported: number; skipped: number; errors: string[] };
    expect(importJson.imported).toBe(1);
    expect(importJson.skipped).toBe(2);
    expect(importJson.errors.length).toBe(2);

    const importedEmp = db
      .prepare("SELECT id, department_id FROM employees WHERE employee_code = 'IMP-OK'")
      .get() as { id: number; department_id: number | null };
    expect(importedEmp).toBeTruthy();

    try {
      // Update employee extension WITHOUT supplying pbxId explicitly
      const updRes = await fetch(`${baseUrl}/organization/employees/${importedEmp.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeCode: 'IMP-OK',
          fullName: 'Imported Employee Updated',
          departmentId: importedEmp.department_id,
          siteId: primarySiteId,
          extensionNumber: '2994',
        }),
      });
      expect(updRes.status).toBe(200);
      const activeExt = db
        .prepare(
          `SELECT ext.extension_number
           FROM extension_assignments ea
           JOIN extensions ext ON ext.id = ea.extension_id
           WHERE ea.employee_id = ? AND ea.effective_to IS NULL`
        )
        .get(importedEmp.id) as { extension_number: string } | undefined;
      expect(activeExt?.extension_number).toBe('2994');
    } finally {
      const extIds = (
        db
          .prepare("SELECT id FROM extensions WHERE extension_number IN ('2992', '2994') AND pbx_id = ?")
          .all(primaryPbxId) as Array<{ id: number }>
      ).map((r) => r.id);
      if (extIds.length > 0) {
        const ph = extIds.map(() => '?').join(',');
        db.prepare(`DELETE FROM extension_assignments WHERE extension_id IN (${ph})`).run(...extIds);
        db.prepare(`DELETE FROM extensions WHERE id IN (${ph})`).run(...extIds);
      }
      db.prepare("DELETE FROM employees WHERE employee_code IN ('IMP-OK')").run();
      db.prepare("DELETE FROM departments WHERE name = 'Audit Import Dept'").run();
    }
  });

  it('normalizes usernames case-insensitively across login and user creation', async () => {
    const createRes = await fetch(`${baseUrl}/admin/users`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'CaseUser',
        fullName: 'Case Test User',
        email: 'caseuser@example.com',
        role: 'Auditor',
        password: 'CasePassword!2026',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: number };
    try {
      const dupRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'caseuser',
          fullName: 'Duplicate Case User',
          email: 'dupcase@example.com',
          role: 'Auditor',
          password: 'CasePassword!2026',
        }),
      });
      expect(dupRes.status).toBe(409);

      const loginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: '  CASEUSER  ',
          password: 'CasePassword!2026',
        }),
      });
      expect(loginRes.status).toBe(200);
      const loginJson = (await loginRes.json()) as { user: { id: number; username: string } };
      expect(loginJson.user.id).toBe(created.id);
    } finally {
      db.prepare('DELETE FROM users WHERE id = ?').run(created.id);
    }
  });

  it('rejects unsafe integer minDur and guards float/unsafe durations in rating and reconciliation', async () => {
    const badMinDur = await fetch(`${baseUrl}/calls?minDur=99999999999999999999`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(badMinDur.status).toBe(400);

    expect(parseDurationSeconds('99999999999999999999')).toBeNull();
    expect(parseDurationSeconds('99999999999999999:00')).toBeNull();

    const charge = calculateChargeFromRule({
      durationSec: 90.4,
      initialChargeCentavos: 100,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 50,
      subsequentIntervalSec: 30.2,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 0,
      taxPercent: 12,
      roundingMode: 'proportional',
    });
    expect(Number.isFinite(charge.baseCostCentavos)).toBe(true);
    expect(charge.baseCostCentavos).toBeGreaterThanOrEqual(100);
  });

  it('normalizes alert timestamps without double Z, guards Slack ts, and blocks IPv6 fe80::/10 link-local URLs', () => {
    expect(normalizeIsoTimestamp('2026-12-19 08:15:30')).toBe('2026-12-19T08:15:30.000Z');
    expect(normalizeIsoTimestamp('2026-12-19T08:15:30Z')).toBe('2026-12-19T08:15:30.000Z');
    expect(normalizeIsoTimestamp('2026-12-19T16:15:30+08:00')).toBe('2026-12-19T08:15:30.000Z');
    const fallback = normalizeIsoTimestamp('not-a-timestamp');
    expect(Number.isNaN(Date.parse(fallback))).toBe(false);

    const slackBody = buildWebhookBody('slack', {
      event: 'alert.created',
      severity: 'warning',
      title: 'Test Alert',
      message: 'Body',
      timestamp: 'invalid-date',
    }) as { attachments: Array<{ ts: number }> };
    expect(Number.isFinite(slackBody.attachments[0].ts)).toBe(true);

    expect(validateWebhookUrl('https://[fe80::1]/hook').ok).toBe(false);
    expect(validateWebhookUrl('https://[fe90::1]/hook').ok).toBe(false);
    expect(validateWebhookUrl('https://[febf::1]/hook').ok).toBe(false);
    expect(validateWebhookUrl('https://hooks.example.com/smdr').ok).toBe(true);
  });

  it('validates schedule emails strictly on create/update, blocks patterns on locked rate versions, and escapes audit LIKE wildcards', async () => {
    // 1. Strict email validation on POST /reports/schedules
    const badCreateRes = await fetch(`${baseUrl}/reports/schedules`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Bad Email Schedule',
        reportType: 'department_summary',
        frequency: 'Daily 08:00',
        format: 'pdf',
        deliveryChannel: 'email',
        recipients: 'not-an-email',
      }),
    });
    expect(badCreateRes.status).toBe(400);

    const goodCreateRes = await fetch(`${baseUrl}/reports/schedules`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Valid Webhook Schedule',
        reportType: 'department_summary',
        frequency: 'Daily 08:00',
        format: 'pdf',
        deliveryChannel: 'webhook',
        recipients: '',
      }),
    });
    expect(goodCreateRes.status).toBe(201);
    const createdSched = (await goodCreateRes.json()) as { id: number };

    // 2. Locked rate version blocks POST /tariffs/patterns
    const planRow = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 ORDER BY id LIMIT 1').get() as {
      id: number;
    };
    const rvId = Number(
      db
        .prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, is_active) VALUES (?, 'Locked Audit v1', '2029-01-01', 0)")
        .run(planRow.id).lastInsertRowid
    );
    const lockedPeriodId = Number(
      db
        .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2029-01', '2029-01-01', '2029-01-31', 'locked')")
        .run().lastInsertRowid
    );
    const lockedCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, billing_period_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES ('locked-rv-pattern-guard', ?, ?, ?, '2029-01-10T04:00:00Z', '2029-01-10T04:01:00Z', '2029-01-10',
                    60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2099', '09170001111', 500, 575, 69)`
        )
        .run(primaryPbxId, primarySiteId, lockedPeriodId).lastInsertRowid
    );
    const lockedChargeId = Number(
      db
        .prepare(
          `INSERT INTO call_charges (
            logical_call_id, tariff_plan_id, rate_version_id,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json
          ) VALUES (?, ?, ?, 500, 575, 69, '{}')`
        )
        .run(lockedCallId, planRow.id, rvId).lastInsertRowid
    );

    // 3. Literal LIKE escaping in audit logs search
    const auditLogId = Number(
      db
        .prepare(
          "INSERT INTO audit_logs (username, action, entity_type, entity_id, details) VALUES ('audit_admin', 'LITERAL_TEST', 'system', NULL, 'Discount 100%_exact')"
        )
        .run().lastInsertRowid
    );

    try {
      const badSwitchRes = await fetch(`${baseUrl}/reports/schedules/${createdSched.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ deliveryChannel: 'email' }),
      });
      expect(badSwitchRes.status).toBe(400);

      const badUpdEmailRes = await fetch(`${baseUrl}/reports/schedules/${createdSched.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipients: 'bad-email-value' }),
      });
      expect(badUpdEmailRes.status).toBe(400);

      const blockedPatternRes = await fetch(`${baseUrl}/tariffs/patterns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rateVersionId: rvId,
          rateName: 'Sneak Rule',
          callType: 'MOBILE',
          pattern: '^09',
          priority: 50,
          initialChargePhp: 5,
          initialIntervalSec: 60,
          subsequentChargePhp: 5,
          subsequentIntervalSec: 60,
        }),
      });
      expect(blockedPatternRes.status).toBe(409);

      const wildcardAuditRes = await fetch(`${baseUrl}/audit-logs?search=${encodeURIComponent('100%_exact')}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(wildcardAuditRes.status).toBe(200);
      const wildcardJson = (await wildcardAuditRes.json()) as { items: Array<{ id: number }> };
      expect(wildcardJson.items.map((r) => r.id)).toEqual([auditLogId]);

      const nonMatchWildcardRes = await fetch(`${baseUrl}/audit-logs?search=${encodeURIComponent('100X_exact')}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(nonMatchWildcardRes.status).toBe(200);
      const nonMatchJson = (await nonMatchWildcardRes.json()) as { items: Array<{ id: number }> };
      expect(nonMatchJson.items.length).toBe(0);
    } finally {
      db.prepare('DELETE FROM audit_logs WHERE id = ?').run(auditLogId);
      db.prepare('DELETE FROM call_charges WHERE id = ?').run(lockedChargeId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(lockedCallId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(lockedPeriodId);
      db.prepare('DELETE FROM rate_versions WHERE id = ?').run(rvId);
      db.prepare('DELETE FROM report_schedules WHERE id = ?').run(createdSched.id);
    }
  });

  it('escapes SQLite LIKE wildcards in /calls and reconciliation search, supports quoted CSV employee imports, and guards formatters and special SMDR records', async () => {
    // 1. Helpers
    expect(escapeLikePattern('100%_a\\b')).toBe('100\\%\\_a\\\\b');
    expect(parseDelimitedRow('"EMP-Q1","Dela Cruz, Juan","juan@example.com","Sales, North","2998"')).toEqual([
      'EMP-Q1',
      'Dela Cruz, Juan',
      'juan@example.com',
      'Sales, North',
      '2998',
    ]);
    expect(formatDuration(123.45)).toBe('00:02:03');
    expect(formatDuration(-5)).toBe('00:00:00');
    expect(formatDuration(Number.NaN)).toBe('00:00:00');
    expect(formatPhp(Number.NaN)).toBe('₱0.00');
    expect(formatPhp(Number.POSITIVE_INFINITY)).toBe('₱0.00');

    // 2. Special SMDR records with invalid receivedAt Date
    const timeChange = parseSmdrRecord('*TIME CHANGE 12/19 08:00', 'auto', new Date('invalid'));
    expect(timeChange.ok).toBe(true);
    expect(timeChange.recordType).toBe('time_change');
    expect(Number.isNaN(Date.parse(timeChange.startedAtIso!))).toBe(false);

    const clockErr = parseSmdrRecord('?CLOCK MALFUNCTION', 'auto', new Date('invalid'));
    expect(clockErr.ok).toBe(true);
    expect(clockErr.recordType).toBe('clock_malfunction');
    expect(Number.isNaN(Date.parse(clockErr.startedAtIso!))).toBe(false);

    // 3. Literal LIKE escaping on /calls
    const callIdA = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, account_code,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES ('like-esc-a', ?, ?, '2026-12-12T04:00:00Z', '2026-12-12T04:01:00Z', '2026-12-12',
                    60, 60, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '2050', '88101000', 'ACCT_100%', 0, 0, 0)`
        )
        .run(primaryPbxId, primarySiteId).lastInsertRowid
    );
    const callIdB = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
            total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
            billing_status, calling_party, called_party, account_code,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES ('like-esc-b', ?, ?, '2026-12-12T04:05:00Z', '2026-12-12T04:06:00Z', '2026-12-12',
                    60, 60, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '2051', '88101001', 'ACCTX1000', 0, 0, 0)`
        )
        .run(primaryPbxId, primarySiteId).lastInsertRowid
    );

    // 4. Literal LIKE escaping on reconciliation search
    const batchId = Number(
      db
        .prepare(
          `INSERT INTO carrier_reconciliation_batches (
            name, carrier_name, file_name, column_map_json, period_start, period_end, created_by
          ) VALUES ('Like Escape Batch', 'Carrier', 'inv.csv', '{}', '2026-12-01', '2026-12-31', 'audit_admin')`
        )
        .run().lastInsertRowid
    );
    db.prepare(
      `INSERT INTO carrier_reconciliation_items (batch_id, row_number, status, invoice_number, match_note)
       VALUES (?, 1, 'variance', 'INV_100%', 'exact percent note'), (?, 2, 'variance', 'INVX1000', 'decoy note')`
    ).run(batchId, batchId);

    try {
      const exactCallsRes = await fetch(
        `${baseUrl}/calls?searchField=acct&search=${encodeURIComponent('ACCT_100%')}`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      );
      expect(exactCallsRes.status).toBe(200);
      const exactCallsJson = (await exactCallsRes.json()) as { items: Array<{ id: number }> };
      expect(exactCallsJson.items.map((c) => c.id)).toEqual([callIdA]);

      const reconDetail = getReconciliationBatchDetail(batchId, { search: '100%' });
      expect(reconDetail?.totalItems).toBe(1);
      expect(reconDetail?.items[0]?.invoice_number).toBe('INV_100%');

      // 5. Quoted CSV fields in employee import
      const quotedImportRes = await fetch(`${baseUrl}/organization/employees/import`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: primarySiteId,
          rowsText: [
            'employeeCode,fullName,email,deptName,extNum',
            '"IMP-QUOTED","Dela Cruz, Juan","juan.quoted@example.com","Sales, North",""',
          ].join('\n'),
        }),
      });
      expect(quotedImportRes.status).toBe(201);
      const quotedJson = (await quotedImportRes.json()) as { imported: number; skipped: number };
      expect(quotedJson.imported).toBe(1);
      expect(quotedJson.skipped).toBe(0);

      const importedRow = db
        .prepare(
          `SELECT e.full_name, d.name as dept_name
           FROM employees e
           LEFT JOIN departments d ON d.id = e.department_id
           WHERE e.employee_code = 'IMP-QUOTED'`
        )
        .get() as { full_name: string; dept_name: string } | undefined;
      expect(importedRow).toEqual({ full_name: 'Dela Cruz, Juan', dept_name: 'Sales, North' });
    } finally {
      db.prepare("DELETE FROM employees WHERE employee_code = 'IMP-QUOTED'").run();
      db.prepare("DELETE FROM departments WHERE name = 'Sales, North'").run();
      db.prepare('DELETE FROM carrier_reconciliation_items WHERE batch_id = ?').run(batchId);
      db.prepare('DELETE FROM carrier_reconciliation_batches WHERE id = ?').run(batchId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(callIdA, callIdB);
    }
  });
});

