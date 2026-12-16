import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDataDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-p2-sp-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { hashPassword, signToken } from '../src/server/auth.ts';
import { db, initSchema, REPORTS_DIR } from '../src/server/db.ts';
import {
  computeDueWindow,
  computeNextRunAfter,
  getReportDeliveryStatus,
  parseScheduleFrequency,
  processDueReportSchedules,
  type ReportDeliveryContext,
  type ReportDeliveryTransport,
} from '../src/server/reportScheduler.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { runRepoHygieneCheck } from '../scripts/check-repo-hygiene.mjs';

afterAll(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

describe('P1 #10 — Clean packaging, hygiene checks & non-destructive production startup/upgrade', () => {
  it('passes repository & package hygiene checks (no tracked or packaged SQLite DBs/backups/sidecars/exports)', () => {
    const res = runRepoHygieneCheck();
    expect(res.ok).toBe(true);
  });

  it('produces an uncommissioned zero-call installation on clean production startup, and preserves existing records on upgrade', async () => {
    // Fresh clean-production initialization on isolated temp directory
    const freshDir = `/tmp/smdr-fresh-prod-${process.pid}-${Date.now()}`;
    fs.mkdirSync(freshDir, { recursive: true });
    try {
      // Simulate clean startup using an independent BetterSqlite3 check via initSchema + seedInitialData({ cleanProduction: true })
      initSchema();
      seedInitialData({ cleanProduction: true });

      const ent = db.prepare('SELECT commissioned, name FROM enterprises ORDER BY id LIMIT 1').get() as {
        commissioned: number;
        name: string;
      };
      const callsCount = (db.prepare('SELECT COUNT(*) as c FROM logical_calls').get() as { c: number }).c;
      const rawCount = (db.prepare('SELECT COUNT(*) as c FROM raw_smdr_records').get() as { c: number }).c;
      const empCount = (db.prepare('SELECT COUNT(*) as c FROM employees').get() as { c: number }).c;
      const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;

      expect(ent.commissioned).toBe(0);
      expect(callsCount).toBe(0);
      expect(rawCount).toBe(0);
      expect(empCount).toBe(0);
      expect(userCount).toBe(0);

      // Populate records like an operating customer database
      const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
      const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };
      db.prepare("UPDATE enterprises SET name = 'Customer Corp', commissioned = 1").run();
      const deptId = Number(
        db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, 'Ops', 'Core')").run(site.id).lastInsertRowid
      );
      const empId = Number(
        db.prepare("INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES ('CUST-1', 'Customer Employee', ?, ?)").run(deptId, site.id).lastInsertRowid
      );
      const callId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
              direction, destination_type, outcome, billing_status, calling_party, called_party, employee_id, department_id
            ) VALUES ('CUST-CALL-1', ?, ?, '2026-12-01T08:00:00Z', '2026-12-01T08:02:00Z', 120, 120, 'OUTBOUND', 'NDD', 'ANSWERED', 'RATED', '2001', '0321234567', ?, ?)`
          )
          .run(pbx.id, site.id, empId, deptId).lastInsertRowid
      );

      // Re-run upgrade path twice (even with cleanProduction: true) -> must preserve 100% of existing data!
      initSchema();
      seedInitialData({ cleanProduction: true });
      initSchema();
      seedInitialData({ cleanProduction: false });

      const afterEnt = db.prepare('SELECT commissioned, name FROM enterprises ORDER BY id LIMIT 1').get() as {
        commissioned: number;
        name: string;
      };
      const afterCall = db.prepare('SELECT id, correlation_key FROM logical_calls WHERE id = ?').get(callId) as {
        id: number;
        correlation_key: string;
      };
      const afterEmp = db.prepare('SELECT id, full_name FROM employees WHERE id = ?').get(empId) as {
        id: number;
        full_name: string;
      };
      expect(afterEnt.commissioned).toBe(1);
      expect(afterEnt.name).toBe('Customer Corp');
      expect(afterCall.correlation_key).toBe('CUST-CALL-1');
      expect(afterEmp.full_name).toBe('Customer Employee');
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  });
});

describe('P2 #11 — Timezone-aware report scheduler worker, idempotent claims, retries & honest delivery status', () => {
  it('advances fake clock across daily/weekly/monthly runs, keeps disabled idle, prevents duplicate concurrent claims, recovers restarts & surfaces failures', async () => {
    initSchema();
    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const deptId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Billing')").run(site.id, `SchedDept-${suf}`).lastInsertRowid
    );

    const createdFiles: string[] = [];
    const scheduleIds: number[] = [];

    try {
      // Unconfigured default transport must honestly report saved_only
      const defaultStatus = getReportDeliveryStatus();
      expect(defaultStatus.deliveryConfigured).toBe(false);
      expect(defaultStatus.mode).toBe('saved_only');

      const deliveredLog: ReportDeliveryContext[] = [];
      let failDelivery = false;

      const fakeTransport: ReportDeliveryTransport = {
        name: 'test-fake-smtp',
        isConfigured: true,
        async deliver(ctx) {
          if (failDelivery) {
            throw new Error('SMTP 554 relay connection refused');
          }
          deliveredLog.push(ctx);
          return {
            delivered: true,
            mode: 'delivered',
            message: `Fake SMTP delivered ${ctx.fileName} to ${ctx.recipients.join(', ')}`,
          };
        },
      };

      // T0 = 2026-12-01 00:00:00Z (= 2026-12-01 08:00 Asia/Manila)
      const insSched = db.prepare(
        `INSERT INTO report_schedules (name, report_type, frequency, format, recipients, timezone, filters_json, enabled, next_run_at, delivery_status)
         VALUES (?, 'department_summary', ?, 'csv', 'ops@example.com', ?, ?, ?, ?, 'saved_only')`
      );

      // Daily 06:00 Asia/Manila -> Dec 2 06:00 Manila = 2026-12-01T22:00:00.000Z
      const dailyNext1 = computeNextRunAfter(
        parseScheduleFrequency('daily 06:00'),
        'Asia/Manila',
        new Date('2026-12-01T00:00:00Z')
      ).toISOString();
      expect(dailyNext1).toBe('2026-12-01T22:00:00.000Z');

      const dailyId = Number(
        insSched.run(`Daily-${suf}`, 'daily 06:00', 'Asia/Manila', JSON.stringify({ departmentId: deptId }), 1, dailyNext1).lastInsertRowid
      );
      scheduleIds.push(dailyId);

      // Weekly Monday 06:00 UTC -> next Monday after Tue 2026-12-01 is Mon 2026-12-07T06:00:00.000Z
      const weeklyNext1 = computeNextRunAfter(
        parseScheduleFrequency('weekly mon 06:00'),
        'UTC',
        new Date('2026-12-01T00:00:00Z')
      ).toISOString();
      expect(weeklyNext1).toBe('2026-12-07T06:00:00.000Z');
      const weeklyId = Number(
        insSched.run(`Weekly-${suf}`, 'weekly mon 06:00', 'UTC', '{}', 1, weeklyNext1).lastInsertRowid
      );
      scheduleIds.push(weeklyId);

      // Monthly 1st 06:00 UTC -> next after 2026-12-01T10:00:00Z is 2027-01-01T06:00:00.000Z
      const monthlyNext1 = computeNextRunAfter(
        parseScheduleFrequency('1st of month, 06:00'),
        'UTC',
        new Date('2026-12-01T10:00:00Z')
      ).toISOString();
      expect(monthlyNext1).toBe('2027-01-01T06:00:00.000Z');
      const monthlyId = Number(
        insSched.run(`Monthly-${suf}`, '1st of month, 06:00', 'UTC', '{}', 1, monthlyNext1).lastInsertRowid
      );
      scheduleIds.push(monthlyId);

      // Disabled schedule whose next_run_at is already in the past MUST stay idle
      const disabledId = Number(
        insSched.run(`Disabled-${suf}`, 'daily 06:00', 'UTC', '{}', 0, '2026-11-01T06:00:00.000Z').lastInsertRowid
      );
      scheduleIds.push(disabledId);

      // 1. Advance clock to 2026-12-01T22:05:00Z -> ONLY Daily fires (with saved_only default transport!)
      const tDaily1 = new Date('2026-12-01T22:05:00Z');
      const rDaily1 = await processDueReportSchedules({ now: tDaily1 });
      expect(rDaily1.runs.some((r) => r.scheduleId === dailyId && r.status === 'completed' && r.deliveryStatus === 'saved_only')).toBe(true);
      expect(rDaily1.runs.some((r) => r.scheduleId === disabledId)).toBe(false);
      rDaily1.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));

      const disabledRuns = (db.prepare('SELECT COUNT(*) as c FROM report_schedule_runs WHERE schedule_id = ?').get(disabledId) as { c: number }).c;
      expect(disabledRuns).toBe(0);

      // 2. Concurrent execution test: Advance clock to 2026-12-07T06:05:00Z (Weekly + Daily due!)
      // Run two concurrent workers against the same clock instant -> Weekly must execute ONCE, not twice
      const tWeekly = new Date('2026-12-07T06:05:00Z');
      const [w1, w2] = await Promise.all([
        processDueReportSchedules({ now: tWeekly, transport: fakeTransport }),
        processDueReportSchedules({ now: tWeekly, transport: fakeTransport }),
      ]);
      const allWeeklyRuns = [...w1.runs, ...w2.runs].filter((r) => r.scheduleId === weeklyId);
      expect(allWeeklyRuns.length).toBe(1);
      expect(allWeeklyRuns[0].deliveryStatus).toBe('delivered');
      [...w1.runs, ...w2.runs].forEach((r) => r.fileName && createdFiles.push(r.fileName));

      // Verify monthly window calculation covers previous calendar month cleanly
      const monthWin = computeDueWindow(parseScheduleFrequency('1st of month, 06:00'), 'UTC', new Date('2027-01-01T06:00:00Z'));
      expect(monthWin).toEqual({
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        idempotencyKey: 'monthly:2027-01',
      });

      // 3. Advance clock to 2027-01-01T06:05:00Z with FAILING delivery transport -> visible error + retry_pending!
      failDelivery = true;
      const tMonthly = new Date('2027-01-01T06:05:00Z');
      const rFail = await processDueReportSchedules({
        now: tMonthly,
        transport: fakeTransport,
        retryDelayMs: 30_000,
        maxAttempts: 3,
      });
      const monthlyFailRun = rFail.runs.find((r) => r.scheduleId === monthlyId);
      expect(monthlyFailRun?.status).toBe('retry_pending');
      expect(monthlyFailRun?.error).toContain('SMTP 554');

      const monthlyRowAfterFail = db
        .prepare('SELECT last_run_status, delivery_status, last_error FROM report_schedules WHERE id = ?')
        .get(monthlyId) as { last_run_status: string; delivery_status: string; last_error: string };
      expect(monthlyRowAfterFail.last_run_status).toBe('retry_pending');
      expect(monthlyRowAfterFail.delivery_status).toBe('failed');
      expect(monthlyRowAfterFail.last_error).toContain('SMTP 554');

      // Recover transport and advance clock 60s -> retry succeeds!
      failDelivery = false;
      const tMonthlyRetry = new Date('2027-01-01T06:06:30Z');
      const rRecover = await processDueReportSchedules({
        now: tMonthlyRetry,
        transport: fakeTransport,
        retryDelayMs: 30_000,
      });
      const monthlyOk = rRecover.runs.find((r) => r.scheduleId === monthlyId);
      expect(monthlyOk?.status).toBe('completed');
      expect(monthlyOk?.deliveryStatus).toBe('delivered');
      rRecover.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));

      // 4. Restart recovery test: simulate crash leaving a stale 'running' lock on weeklyId for next occurrence
      const staleRunId = Number(
        db
          .prepare(
            `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status)
             VALUES (?, 'weekly:2027-01-11', '2027-01-11T06:00:00.000Z', '2027-01-11T06:00:00.000Z', 'running', 1, 'pending')`
          )
          .run(weeklyId).lastInsertRowid
      );
      const rStaleRecover = await processDueReportSchedules({
        now: new Date('2027-01-11T06:10:00Z'),
        transport: fakeTransport,
        staleLockMs: 60_000,
      });
      const recovered = rStaleRecover.runs.find((r) => r.runId === staleRunId);
      expect(recovered?.status).toBe('completed');
      rStaleRecover.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));

      // Verify HTTP routes reject invalid frequency/timezone & return run history
      const adminId = Number(
        db
          .prepare(
            "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Sched Admin', ?, 'Super Administrator', NULL, ?, 1)"
          )
          .run(`sched_admin_${suf}`, `sa_${suf}@example.com`, hashPassword('SchedPass123!')).lastInsertRowid
      );
      const token = signToken({
        id: adminId,
        username: `sched_admin_${suf}`,
        fullName: 'Sched Admin',
        email: `sa_${suf}@example.com`,
        role: 'Super Administrator',
        departmentId: null,
      });
      const app = express();
      app.use(express.json());
      app.use('/api/v1', apiRouter);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}/api/v1`;

      try {
        const badFreqRes = await fetch(`${baseUrl}/reports/schedules`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Invalid Cron',
            reportType: 'department_summary',
            frequency: 'whenever i feel like it',
            format: 'pdf',
            recipients: 'a@b.com',
          }),
        });
        expect(badFreqRes.status).toBe(400);

        const badTzRes = await fetch(`${baseUrl}/reports/schedules`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Bad TZ',
            reportType: 'department_summary',
            frequency: 'daily 06:00',
            timezone: 'Mars/Olympus',
            format: 'pdf',
            recipients: 'a@b.com',
          }),
        });
        expect(badTzRes.status).toBe(400);

        const runsRes = await fetch(`${baseUrl}/reports/schedules/${monthlyId}/runs`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(runsRes.status).toBe(200);
        const runsJson = (await runsRes.json()) as { runs: Array<{ idempotency_key: string; attempt_count: number }> };
        expect(runsJson.runs.length).toBe(1);
        expect(runsJson.runs[0].idempotency_key).toBe('monthly:2027-01');
        expect(runsJson.runs[0].attempt_count).toBe(2);
      } finally {
        db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      for (const f of createdFiles) fs.rmSync(path.join(REPORTS_DIR, f), { force: true });
      if (scheduleIds.length) {
        const ph = scheduleIds.map(() => '?').join(',');
        db.prepare(`DELETE FROM report_schedule_runs WHERE schedule_id IN (${ph})`).run(...scheduleIds);
        db.prepare(`DELETE FROM report_schedules WHERE id IN (${ph})`).run(...scheduleIds);
      }
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
    }
  });
});
