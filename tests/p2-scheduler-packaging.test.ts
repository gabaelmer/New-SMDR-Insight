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
import { writeReportExportFile } from '../src/server/reports.ts';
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
import { readFirstSheetInfo } from './helpers/xlsxReader.ts';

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

      // 4b. Regression (F-11): final-attempt stale lock with malformed scheduled_for_utc must not throw RangeError
      const badStaleRunId = Number(
        db
          .prepare(
            `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status)
             VALUES (?, 'weekly:bad-ts', 'not-a-valid-date', '2027-01-12T06:00:00.000Z', 'running', 3, 'pending')`
          )
          .run(weeklyId).lastInsertRowid
      );
      await expect(
        processDueReportSchedules({
          now: new Date('2027-01-12T06:10:00Z'),
          transport: fakeTransport,
          staleLockMs: 60_000,
          maxAttempts: 3,
        })
      ).resolves.toBeDefined();
      const badRecoveredRow = db
        .prepare('SELECT status FROM report_schedule_runs WHERE id = ?')
        .get(badStaleRunId) as { status: string };
      expect(badRecoveredRow.status).toBe('failed');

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

describe('P1-03 — Stale-lock final-attempt recovery, sub-limit retry & terminal key reconciliation', () => {
  it('recovers sub-limit vs final-attempt stale locks properly, avoids duplicates on repeat ticks, and reconciles terminal keys while keeping active/retry claims', async () => {
    initSchema();
    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const insSched = db.prepare(
      `INSERT INTO report_schedules (name, report_type, frequency, format, recipients, timezone, filters_json, enabled, next_run_at, delivery_status)
       VALUES (?, 'department_summary', 'daily 06:00', 'csv', 'ops@example.com', 'UTC', '{}', 1, ?, 'saved_only')`
    );

    const scheduleIds: number[] = [];
    const createdFiles: string[] = [];

    try {
      const dueDec1 = '2026-12-01T06:00:00.000Z';

      // 1. Sub-limit stale lock (attempt 1 < maxAttempts 3) -> retries and completes Dec 1 without skipping to Dec 2
      const subLimitId = Number(insSched.run(`P103-Sub-${suf}`, dueDec1).lastInsertRowid);
      scheduleIds.push(subLimitId);
      const subRunId = Number(
        db
          .prepare(
            `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status)
             VALUES (?, 'daily:2026-12-01', ?, ?, 'running', 1, 'pending')`
          )
          .run(subLimitId, dueDec1, dueDec1).lastInsertRowid
      );

      // 2. Final-attempt stale lock (attempt 3 >= maxAttempts 3) -> fails & advances next_run_at to Dec 2
      const finalId = Number(insSched.run(`P103-Final-${suf}`, dueDec1).lastInsertRowid);
      scheduleIds.push(finalId);
      const finalRunId = Number(
        db
          .prepare(
            `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status)
             VALUES (?, 'daily:2026-12-01', ?, ?, 'running', 3, 'pending')`
          )
          .run(finalId, dueDec1, dueDec1).lastInsertRowid
      );

      // Tick 1 at Dec 1 06:10Z
      const tick1 = await processDueReportSchedules({
        now: new Date('2026-12-01T06:10:00Z'),
        staleLockMs: 60_000,
        maxAttempts: 3,
        retryDelayMs: 1_000,
      });
      tick1.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));

      // Sub-limit recovered and completed Dec 1
      const subRow = db.prepare('SELECT status, attempt_count, completed_at FROM report_schedule_runs WHERE id = ?').get(subRunId) as {
        status: string;
        attempt_count: number;
        completed_at: string | null;
      };
      expect(subRow.status).toBe('completed');
      expect(subRow.attempt_count).toBe(2);
      expect(subRow.completed_at).toBeTruthy();
      const subSchedAfter = db.prepare('SELECT next_run_at FROM report_schedules WHERE id = ?').get(subLimitId) as { next_run_at: string };
      expect(subSchedAfter.next_run_at).toBe('2026-12-02T06:00:00.000Z');

      // Final-attempt finalized as failed & advanced to Dec 2
      const finalRow = db.prepare('SELECT status, completed_at FROM report_schedule_runs WHERE id = ?').get(finalRunId) as {
        status: string;
        completed_at: string | null;
      };
      expect(finalRow.status).toBe('failed');
      expect(finalRow.completed_at).toBeTruthy();
      const finalSchedAfter = db.prepare('SELECT next_run_at, last_run_status FROM report_schedules WHERE id = ?').get(finalId) as {
        next_run_at: string;
        last_run_status: string;
      };
      expect(finalSchedAfter.last_run_status).toBe('failed');
      expect(finalSchedAfter.next_run_at).toBe('2026-12-02T06:00:00.000Z');

      // Tick 2 & Tick 3 at Dec 2 06:05Z -> Dec 2 executes ONCE (no duplicates across repeated ticks)
      const tick2 = await processDueReportSchedules({ now: new Date('2026-12-02T06:05:00Z') });
      tick2.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));
      expect(tick2.runs.filter((r) => r.scheduleId === finalId && r.status === 'completed')).toHaveLength(1);

      const tick3 = await processDueReportSchedules({ now: new Date('2026-12-02T06:06:00Z') });
      expect(tick3.runs.filter((r) => r.scheduleId === finalId)).toHaveLength(0);

      // 3. Stranded terminal keys reconcile while active running and future retry_pending claims stay untouched
      const strandedFailedId = Number(insSched.run(`P103-StrandedFail-${suf}`, dueDec1).lastInsertRowid);
      const strandedCompId = Number(insSched.run(`P103-StrandedComp-${suf}`, dueDec1).lastInsertRowid);
      const activeRunSchedId = Number(insSched.run(`P103-ActiveRun-${suf}`, dueDec1).lastInsertRowid);
      const retryHoldSchedId = Number(insSched.run(`P103-RetryHold-${suf}`, dueDec1).lastInsertRowid);
      scheduleIds.push(strandedFailedId, strandedCompId, activeRunSchedId, retryHoldSchedId);

      db.prepare(
        `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, completed_at, status, attempt_count, delivery_status)
         VALUES (?, 'daily:2026-12-01', ?, ?, ?, 'failed', 3, 'failed')`
      ).run(strandedFailedId, dueDec1, dueDec1, dueDec1);
      db.prepare(
        `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, completed_at, status, attempt_count, delivery_status)
         VALUES (?, 'daily:2026-12-01', ?, ?, ?, 'completed', 1, 'saved_only')`
      ).run(strandedCompId, dueDec1, dueDec1, dueDec1);
      // Fresh active running claim (started 1 minute ago)
      db.prepare(
        `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status)
         VALUES (?, 'daily:2026-12-01', ?, '2026-12-02T06:04:00.000Z', 'running', 1, 'pending')`
      ).run(activeRunSchedId, dueDec1);
      // Future retry_pending claim (next_retry_at in future)
      db.prepare(
        `INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status, next_retry_at)
         VALUES (?, 'daily:2026-12-01', ?, ?, 'retry_pending', 1, 'failed', '2026-12-02T06:30:00.000Z')`
      ).run(retryHoldSchedId, dueDec1, dueDec1);

      const tickReconcile = await processDueReportSchedules({
        now: new Date('2026-12-02T06:05:00Z'),
        staleLockMs: 5 * 60_000,
      });
      tickReconcile.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));

      expect(tickReconcile.runs.some((r) => r.scheduleId === strandedFailedId && r.idempotencyKey === 'daily:2026-12-02' && r.status === 'completed')).toBe(true);
      expect(tickReconcile.runs.some((r) => r.scheduleId === strandedCompId && r.idempotencyKey === 'daily:2026-12-02' && r.status === 'completed')).toBe(true);
      expect(tickReconcile.runs.some((r) => r.scheduleId === activeRunSchedId)).toBe(false);
      expect(tickReconcile.runs.some((r) => r.scheduleId === retryHoldSchedId)).toBe(false);

      const activeSchedRow = db.prepare('SELECT next_run_at FROM report_schedules WHERE id = ?').get(activeRunSchedId) as { next_run_at: string };
      const retrySchedRow = db.prepare('SELECT next_run_at FROM report_schedules WHERE id = ?').get(retryHoldSchedId) as { next_run_at: string };
      expect(activeSchedRow.next_run_at).toBe(dueDec1);
      expect(retrySchedRow.next_run_at).toBe(dueDec1);
    } finally {
      for (const f of createdFiles) fs.rmSync(path.join(REPORTS_DIR, f), { force: true });
      if (scheduleIds.length) {
        const ph = scheduleIds.map(() => '?').join(',');
        const jobIds = (
          db.prepare(`SELECT report_job_id FROM report_schedule_runs WHERE schedule_id IN (${ph}) AND report_job_id IS NOT NULL`).all(...scheduleIds) as Array<{
            report_job_id: number;
          }>
        ).map((r) => r.report_job_id);
        db.prepare(`DELETE FROM report_schedule_runs WHERE schedule_id IN (${ph})`).run(...scheduleIds);
        db.prepare(`DELETE FROM report_schedules WHERE id IN (${ph})`).run(...scheduleIds);
        if (jobIds.length) db.prepare(`DELETE FROM report_jobs WHERE id IN (${jobIds.map(() => '?').join(',')})`).run(...jobIds);
      }
    }
  });
});

describe('P2-04 — Artifact reuse across delivery retries, missing-file regeneration audit & pre-export failure', () => {
  it('persists report_job_id before transport, reuses archive bytes when new calls arrive before retry, audits missing-file regeneration, and handles pre-export errors', async () => {
    initSchema();
    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };

    const callIds: number[] = [];
    const scheduleIds: number[] = [];
    const createdFiles: string[] = [];

    try {
      const insCall = db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
          extension_number, base_cost_centavos, subscriber_charge_centavos, tax_centavos
        ) VALUES (?, ?, ?, '2026-12-01T10:00:00Z', '2026-12-01T10:01:00Z', 60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '3001', ?, ?, ?, '3001', 100, 120, 14)`
      );
      callIds.push(Number(insCall.run(`p204-c1-${suf}`, pbx.id, site.id, '09171110001', '09171110001', '09171110001').lastInsertRowid));

      const dueDec2 = '2026-12-02T06:00:00.000Z';
      const insSched = db.prepare(
        `INSERT INTO report_schedules (name, report_type, frequency, format, recipients, timezone, filters_json, enabled, next_run_at, delivery_status)
         VALUES (?, ?, 'daily 06:00', 'csv', 'ops@example.com', 'UTC', ?, 1, ?, 'pending')`
      );
      const schedReuseId = Number(
        insSched.run(`P204-Reuse-${suf}`, 'detailed_calls', JSON.stringify({ search: '3001' }), dueDec2).lastInsertRowid
      );
      const schedMissingId = Number(
        insSched.run(`P204-Missing-${suf}`, 'detailed_calls', JSON.stringify({ search: '3001' }), dueDec2).lastInsertRowid
      );
      scheduleIds.push(schedReuseId, schedMissingId);

      // Attempt 1: transport fails after export generation
      const deliveredContexts: ReportDeliveryContext[] = [];
      const failingTransport: ReportDeliveryTransport = {
        name: 'p204-smtp',
        isConfigured: true,
        async deliver() {
          throw new Error('SMTP 421 temporary failure');
        },
      };

      const attempt1 = await processDueReportSchedules({
        now: new Date('2026-12-02T06:01:00Z'),
        transport: failingTransport,
        retryDelayMs: 30_000,
        maxAttempts: 3,
      });
      expect(attempt1.runs.find((r) => r.scheduleId === schedReuseId)?.status).toBe('retry_pending');
      expect(attempt1.runs.find((r) => r.scheduleId === schedMissingId)?.status).toBe('retry_pending');

      // Pre-export failure test: schedule fails during file write before report_jobs insert -> report_job_id stays NULL
      const schedPreFailId = Number(
        insSched.run(`P204-PreFail-${suf}`, 'detailed_calls', JSON.stringify({ search: '3001' }), dueDec2).lastInsertRowid
      );
      scheduleIds.push(schedPreFailId);
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw new Error('Simulated disk error before export job creation');
      });
      let preFailAttempt1;
      try {
        preFailAttempt1 = await processDueReportSchedules({
          now: new Date('2026-12-02T06:01:00Z'),
          transport: failingTransport,
          retryDelayMs: 30_000,
          maxAttempts: 3,
        });
      } finally {
        writeSpy.mockRestore();
      }
      expect(preFailAttempt1.runs.find((r) => r.scheduleId === schedPreFailId)?.status).toBe('retry_pending');

      const reuseRunBefore = db
        .prepare('SELECT id, report_job_id FROM report_schedule_runs WHERE schedule_id = ?')
        .get(schedReuseId) as { id: number; report_job_id: number | null };
      expect(reuseRunBefore.report_job_id).toBeTruthy();
      const reuseJobBefore = db
        .prepare('SELECT file_name FROM report_jobs WHERE id = ?')
        .get(reuseRunBefore.report_job_id!) as { file_name: string };
      createdFiles.push(reuseJobBefore.file_name);
      const originalBytes = fs.readFileSync(path.join(REPORTS_DIR, reuseJobBefore.file_name), 'utf8');
      expect(originalBytes).toContain('09171110001');

      // Pre-export failure leaves report_job_id NULL
      const preFailRunBefore = db
        .prepare('SELECT report_job_id FROM report_schedule_runs WHERE schedule_id = ?')
        .get(schedPreFailId) as { report_job_id: number | null };
      expect(preFailRunBefore.report_job_id).toBeNull();

      // Missing-file case: delete the generated file on disk before retry
      const missingRunBefore = db
        .prepare('SELECT report_job_id FROM report_schedule_runs WHERE schedule_id = ?')
        .get(schedMissingId) as { report_job_id: number | null };
      const missingJobBefore = db
        .prepare('SELECT file_name FROM report_jobs WHERE id = ?')
        .get(missingRunBefore.report_job_id!) as { file_name: string };
      fs.rmSync(path.join(REPORTS_DIR, missingJobBefore.file_name), { force: true });

      // Insert a NEW matching call between Attempt 1 and Attempt 2
      callIds.push(Number(insCall.run(`p204-c2-${suf}`, pbx.id, site.id, '09172220002', '09172220002', '09172220002').lastInsertRowid));

      // Attempt 2: transport succeeds
      const okTransport: ReportDeliveryTransport = {
        name: 'p204-smtp',
        isConfigured: true,
        async deliver(ctx) {
          deliveredContexts.push(ctx);
          return { delivered: true, mode: 'delivered', message: `Delivered ${ctx.fileName}` };
        },
      };
      const attempt2 = await processDueReportSchedules({
        now: new Date('2026-12-02T06:03:00Z'),
        transport: okTransport,
        retryDelayMs: 30_000,
        maxAttempts: 3,
      });

      const reuseCtx = deliveredContexts.find((c) => c.scheduleId === schedReuseId)!;
      expect(reuseCtx.fileName).toBe(reuseJobBefore.file_name);
      expect(reuseCtx.deliveryKey).toBe(`${schedReuseId}:daily:2026-12-02`);
      expect(reuseCtx.attemptCount).toBe(2);
      const reuseRunAfter = db
        .prepare('SELECT report_job_id FROM report_schedule_runs WHERE schedule_id = ?')
        .get(schedReuseId) as { report_job_id: number };
      expect(reuseRunAfter.report_job_id).toBe(reuseRunBefore.report_job_id);
      // Artifact content was NOT mutated or regenerated with the newly inserted call
      expect(fs.readFileSync(path.join(REPORTS_DIR, reuseCtx.fileName), 'utf8')).toBe(originalBytes);

      // Missing-file case regenerated, logged audit, and recorded regeneration reason in delivery_message
      const missingRunAfter = db
        .prepare('SELECT report_job_id, delivery_message FROM report_schedule_runs WHERE schedule_id = ?')
        .get(schedMissingId) as { report_job_id: number; delivery_message: string };
      expect(missingRunAfter.report_job_id).not.toBe(missingRunBefore.report_job_id);
      expect(missingRunAfter.delivery_message).toContain('missing on disk');
      const regenAudit = db
        .prepare("SELECT action FROM audit_logs WHERE action = 'REGENERATE_REPORT_ARTIFACT' AND entity_id = ?")
        .get(String(schedMissingId)) as { action: string } | undefined;
      expect(regenAudit?.action).toBe('REGENERATE_REPORT_ARTIFACT');

      // Pre-export failure generated a fresh report_job_id cleanly on retry
      const preFailOutcome = attempt2.runs.find((r) => r.scheduleId === schedPreFailId);
      expect(preFailOutcome?.status).toBe('completed');
      attempt2.runs.forEach((r) => r.fileName && createdFiles.push(r.fileName));
    } finally {
      for (const f of createdFiles) fs.rmSync(path.join(REPORTS_DIR, f), { force: true });
      db.prepare("DELETE FROM audit_logs WHERE username = 'scheduler' AND entity_id IN (?, ?, ?)").run(
        ...scheduleIds.map(String)
      );
      if (scheduleIds.length) {
        const ph = scheduleIds.map(() => '?').join(',');
        const jobIds = (
          db.prepare(`SELECT report_job_id FROM report_schedule_runs WHERE schedule_id IN (${ph}) AND report_job_id IS NOT NULL`).all(...scheduleIds) as Array<{
            report_job_id: number;
          }>
        ).map((r) => r.report_job_id);
        db.prepare(`DELETE FROM report_schedule_runs WHERE schedule_id IN (${ph})`).run(...scheduleIds);
        db.prepare(`DELETE FROM report_schedules WHERE id IN (${ph})`).run(...scheduleIds);
        if (jobIds.length) db.prepare(`DELETE FROM report_jobs WHERE id IN (${jobIds.map(() => '?').join(',')})`).run(...jobIds);
      }
      if (callIds.length) {
        db.prepare(`DELETE FROM logical_calls WHERE id IN (${callIds.map(() => '?').join(',')})`).run(...callIds);
      }
    }
  });
});

describe('P2-05 — Collision-free atomic multi-site concurrent exports across CSV, XLSX, and PDF', () => {
  it('generates distinct non-overwriting artifacts for simultaneous same-millisecond multi-site HTTP requests and serves site-accurate downloads', async () => {
    initSchema();
    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const adminId = Number(
      db
        .prepare(
          "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Export Admin', ?, 'Super Administrator', NULL, ?, 1)"
        )
        .run(`exp_admin_${suf}`, `ea_${suf}@example.com`, hashPassword('ExpPass123!')).lastInsertRowid
    );
    const token = signToken({
      id: adminId,
      username: `exp_admin_${suf}`,
      fullName: 'Export Admin',
      email: `ea_${suf}@example.com`,
      role: 'Super Administrator',
      departmentId: null,
    });
    const ent = db.prepare('SELECT id FROM enterprises ORDER BY id LIMIT 1').get() as { id: number };
    const site1Id = Number(
      db.prepare('INSERT INTO sites (enterprise_id, site_code, name) VALUES (?, ?, ?)').run(ent.id, `S1_${suf}`, `SiteOne-${suf}`).lastInsertRowid
    );
    const site2Id = Number(
      db.prepare('INSERT INTO sites (enterprise_id, site_code, name) VALUES (?, ?, ?)').run(ent.id, `S2_${suf}`, `SiteTwo-${suf}`).lastInsertRowid
    );
    const pbx1Id = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id) VALUES (?, ?, '10.1.1.1', 1752, ?)")
        .run(site1Id, `PBX1-${suf}`, `SYS1_${suf}`).lastInsertRowid
    );
    const pbx2Id = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id) VALUES (?, ?, '10.2.2.2', 1752, ?)")
        .run(site2Id, `PBX2-${suf}`, `SYS2_${suf}`).lastInsertRowid
    );

    const callIds: number[] = [];
    const createdFiles: string[] = [];
    const jobIds: number[] = [];

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    try {
      const insCall = db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
          extension_number, base_cost_centavos, subscriber_charge_centavos, tax_centavos
        ) VALUES (?, ?, ?, '2026-12-10T09:00:00Z', '2026-12-10T09:02:00Z', 120, 120, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '4001', ?, ?, ?, '4001', 200, 240, 29)`
      );
      callIds.push(Number(insCall.run(`p205-s1-${suf}`, pbx1Id, site1Id, '09170001111', '09170001111', '09170001111').lastInsertRowid));
      callIds.push(Number(insCall.run(`p205-s2-${suf}`, pbx2Id, site2Id, '09170002222', '09170002222', '09170002222').lastInsertRowid));

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'));

      const formats: Array<'csv' | 'xlsx' | 'pdf'> = ['csv', 'xlsx', 'pdf'];
      const requests = formats.flatMap((format) =>
        [site1Id, site2Id].map(async (siteId) => {
          const res = await fetch(`${baseUrl}/reports/generate`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reportType: 'detailed_calls',
              format,
              siteId,
              startDate: '2026-12-10',
              endDate: '2026-12-10',
            }),
          });
          expect(res.status).toBe(200);
          const json = (await res.json()) as { jobId: number; fileName: string; rowCount: number };
          return { format, siteId, ...json };
        })
      );

      const results = await Promise.all(requests);
      vi.useRealTimers();

      results.forEach((r) => {
        createdFiles.push(r.fileName);
        jobIds.push(r.jobId);
      });

      expect(new Set(results.map((r) => r.jobId)).size).toBe(6);
      expect(new Set(results.map((r) => r.fileName)).size).toBe(6);

      // Verify HTTP downloads return exact site-specific content for CSV, XLSX, and valid PDF
      for (const r of results) {
        const dlRes = await fetch(`${baseUrl}/reports/${r.jobId}/download`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(dlRes.status).toBe(200);
        const buf = Buffer.from(await dlRes.arrayBuffer());
        const expectedNum = r.siteId === site1Id ? '09170001111' : '09170002222';
        const unexpectedNum = r.siteId === site1Id ? '09170002222' : '09170001111';

        if (r.format === 'csv') {
          const text = buf.toString('utf8');
          expect(text).toContain(expectedNum);
          expect(text).not.toContain(unexpectedNum);
        } else if (r.format === 'xlsx') {
          const sheetText = readFirstSheetInfo(buf).text;
          expect(sheetText).toContain(expectedNum);
          expect(sheetText).not.toContain(unexpectedNum);
        } else {
          expect(buf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
          expect(buf.length).toBeGreaterThan(500);
        }
      }
    } finally {
      vi.useRealTimers();
      for (const f of createdFiles) fs.rmSync(path.join(REPORTS_DIR, f), { force: true });
      if (jobIds.length) db.prepare(`DELETE FROM report_jobs WHERE id IN (${jobIds.map(() => '?').join(',')})`).run(...jobIds);
      if (callIds.length) db.prepare(`DELETE FROM logical_calls WHERE id IN (${callIds.map(() => '?').join(',')})`).run(...callIds);
      db.prepare('DELETE FROM audit_logs WHERE username = ?').run(`exp_admin_${suf}`);
      db.prepare('DELETE FROM pbx_systems WHERE id IN (?, ?)').run(pbx1Id, pbx2Id);
      db.prepare('DELETE FROM sites WHERE id IN (?, ?)').run(site1Id, site2Id);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('P2-06 — Strict schedule cadence parser, month-end clamping & HTTP validation', () => {
  it('accepts valid cadences, clamps month-end & leap-year days, and rejects malformed expressions via parser and HTTP POST/PUT', async () => {
    expect(parseScheduleFrequency('daily')).toEqual({ kind: 'daily', hour: 6, minute: 0 });
    expect(parseScheduleFrequency('weekly mon 06:00')).toEqual({ kind: 'weekly', weekday: 1, hour: 6, minute: 0 });
    expect(parseScheduleFrequency('1st of month, 06:00')).toEqual({ kind: 'monthly', dayOfMonth: 1, hour: 6, minute: 0 });
    expect(parseScheduleFrequency('15th of month, 08:30')).toEqual({ kind: 'monthly', dayOfMonth: 15, hour: 8, minute: 30 });
    expect(parseScheduleFrequency('monthly 31 06:00')).toEqual({ kind: 'monthly', dayOfMonth: 31, hour: 6, minute: 0 });

    expect(
      computeNextRunAfter(parseScheduleFrequency('monthly 31 06:00'), 'UTC', new Date('2026-01-31T06:00:00Z')).toISOString()
    ).toBe('2026-02-28T06:00:00.000Z');
    expect(
      computeNextRunAfter(parseScheduleFrequency('monthly 31 06:00'), 'UTC', new Date('2024-01-31T06:00:00Z')).toISOString()
    ).toBe('2024-02-29T06:00:00.000Z');

    for (const invalid of [
      'daily 09:5',
      'weekly Funday 08:00',
      'monthly 100 06:00',
      'daily 06:00 extra',
      'daily 25:00',
      'weekly 06:00 bogus',
      'monthly 0 06:00',
    ]) {
      expect(() => parseScheduleFrequency(invalid)).toThrow();
    }

    initSchema();
    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const adminId = Number(
      db
        .prepare(
          "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Cadence Admin', ?, 'Super Administrator', NULL, ?, 1)"
        )
        .run(`cad_admin_${suf}`, `ca_${suf}@example.com`, hashPassword('CadPass123!')).lastInsertRowid
    );
    const token = signToken({
      id: adminId,
      username: `cad_admin_${suf}`,
      fullName: 'Cadence Admin',
      email: `ca_${suf}@example.com`,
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
    let createdId = 0;

    try {
      for (const badFreq of ['daily 09:5', 'weekly Funday 08:00', 'monthly 100 06:00']) {
        const res = await fetch(`${baseUrl}/reports/schedules`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Malformed',
            reportType: 'department_summary',
            frequency: badFreq,
            format: 'csv',
            recipients: 'ops@example.com',
          }),
        });
        expect(res.status).toBe(400);
      }

      const okCreate = await fetch(`${baseUrl}/reports/schedules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Cadence-${suf}`,
          reportType: 'department_summary',
          frequency: '15th of month, 08:30',
          timezone: 'Asia/Manila',
          format: 'csv',
          recipients: 'ops@example.com',
        }),
      });
      expect(okCreate.status).toBe(201);
      createdId = ((await okCreate.json()) as { id: number }).id;

      const badPut = await fetch(`${baseUrl}/reports/schedules/${createdId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ frequency: 'daily 06:00 trailing' }),
      });
      expect(badPut.status).toBe(400);

      const okPut = await fetch(`${baseUrl}/reports/schedules/${createdId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ frequency: 'monthly 31 06:00' }),
      });
      expect(okPut.status).toBe(200);
    } finally {
      if (createdId) db.prepare('DELETE FROM report_schedules WHERE id = ?').run(createdId);
      db.prepare('DELETE FROM audit_logs WHERE username = ?').run(`cad_admin_${suf}`);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('self-heals missing report_schedule_runs table before processing scheduler ticks', async () => {
    db.exec('DROP TABLE IF EXISTS report_schedule_runs;');
    const missingBefore = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'report_schedule_runs'")
      .get();
    expect(missingBefore).toBeUndefined();

    const summary = await processDueReportSchedules({ now: new Date('2026-12-17T00:00:00Z') });
    expect(summary).toBeDefined();

    const presentAfter = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'report_schedule_runs'")
      .get() as { name: string } | undefined;
    expect(presentAfter?.name).toBe('report_schedule_runs');
  });
});
