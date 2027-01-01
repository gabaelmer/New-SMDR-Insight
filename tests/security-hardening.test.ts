import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDataDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-insight-vitest-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import {
  checkLoginRateLimit,
  clearLoginFailures,
  hashPassword,
  isHttpsRequest,
  recordLoginFailure,
  signToken,
  verifyCookieCsrf,
  verifyPassword,
} from '../src/server/auth.ts';
import {
  ARCHIVES_DIR,
  BackupRestoreInProgressError,
  BACKUPS_DIR,
  db,
  IMPORTS_DIR,
  initSchema,
  isDatabaseRestoreInProgress,
  openVerifiedDatabase,
  REPORTS_DIR,
  restoreDatabaseFromBackupFile,
  SPOOL_DIR,
  validateBackupDatabaseFile,
} from '../src/server/db.ts';
import { formatPhp, formatTimestamp } from '../src/lib/api.ts';
import { escapeTsvCell, parseDelimitedRow } from '../src/lib/csv.ts';
import { handleTabListKeyDown } from '../src/lib/tabNav.ts';
import {
  dispatchSmtpEmail,
  getRawNotificationSettings,
  normalizeIsoTimestamp,
  updateNotificationSettings,
  validateWebhookUrl,
} from '../src/server/notifications.ts';
import { deriveCallLocalBusinessDate, hasLockedReferencesForEntity, isLogicalCallLocked, isRateEntityLocked, OPEN_PERIOD_CALL_PREDICATE } from '../src/server/periodLocks.ts';
import { assignExtensionToEmployee, ExtensionAssignmentConflictError, getActiveExtensionAssignment, isInternalExtensionToken, resolveExtensionOwner, unassignExtension } from '../src/server/extensionResolver.ts';
import { parseCsvTable, parseInvoiceDate, runCarrierReconciliation } from '../src/server/reconciliation.ts';
import { buildReportDataset, escapeCsvCell, normalizeReportFilters, queryReportDrilldownCalls, writeReportExportFile } from '../src/server/reports.ts';
import { processDueReportSchedules, resolveSafeReportPath } from '../src/server/reportScheduler.ts';
import { isRetentionInProgress, listArchiveFiles, previewDataRetention, runDataRetention } from '../src/server/retention.ts';
import { apiRouter, isSafeRegexPattern, isValidIsoDate, parsePositiveInt, resolveExistingContainedFile, resolveUploadedImportFile } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { classifyCallLeg, isTrunkIdentifier } from '../src/server/smdr/classifier.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
import { appendToDiskSpool, smdrCollector, splitSmdrStreamChunk } from '../src/server/smdr/collector.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';
import { fmtPhpCentavos } from '../src/server/smdr/rating.ts';
import { resolveTariffContextForCall, resolveTrunkAndPlanForCall } from '../src/server/smdr/tariffResolver.ts';
import { getControllerTimeZone, isValidCalendarIsoDate } from '../src/server/smdr/timezone.ts';
import { getUiThemeSettings, saveUiThemeSettings } from '../src/server/theme.ts';

afterAll(() => {
  try {
    smdrCollector.stopAll();
  } catch {
    // Ignore stop errors during teardown
  }
  try {
    db.close();
  } catch {
    // Ignore close errors during teardown
  }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

describe('CSV Formula Neutralization', () => {
  it('prefixes formula-triggering leading characters with a single quote', () => {
    expect(escapeCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeCsvCell('+cmd|calc')).toBe("'+cmd|calc");
    expect(escapeCsvCell('-1+1')).toBe("'-1+1");
    expect(escapeCsvCell('@SUM(1,2)')).toBe('"\'@SUM(1,2)"');
    expect(escapeCsvCell('\tcmd')).toBe("'\tcmd");
    expect(escapeCsvCell('\rcmd')).toBe('"\'\rcmd"');
  });

  it('properly quotes commas, quotes, and newlines while leaving plain values and numeric negatives intact', () => {
    expect(escapeCsvCell('Manila "HQ", PH')).toBe('"Manila ""HQ"", PH"');
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeCsvCell(1250)).toBe('1250');
    expect(escapeCsvCell(-5)).toBe('-5');
    expect(escapeCsvCell('-12.5')).toBe('-12.5');
    expect(escapeCsvCell('-')).toBe('-');
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('@cmd')).toBe("'@cmd");
    expect(escapeCsvCell('09175550199')).toBe('09175550199');
  });

  it('sanitizes TSV clipboard cells by flattening tabs/newlines and neutralizing formula triggers', () => {
    expect(escapeTsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeTsvCell('+09175556666')).toBe("'+09175556666");
    expect(escapeTsvCell('\t=1+1')).toBe("' =1+1");
    expect(escapeTsvCell('@cmd')).toBe("'@cmd");
    expect(escapeTsvCell('line1\tline2\r\nline3')).toBe('line1 line2 line3');
    expect(escapeTsvCell('-12.5')).toBe('-12.5');
    expect(escapeTsvCell('-')).toBe('-');
    expect(escapeTsvCell(1250)).toBe('1250');
    expect(escapeTsvCell(Number.NaN)).toBe('');
    expect(escapeTsvCell('09175550199')).toBe('09175550199');
  });
});

describe('Input & Regex Safety Helpers', () => {
  it('validates positive integers strictly', () => {
    expect(parsePositiveInt(1)).toBe(1);
    expect(parsePositiveInt('42')).toBe(42);
    expect(parsePositiveInt(' 7 ')).toBe(7);

    expect(parsePositiveInt(0)).toBeNull();
    expect(parsePositiveInt(-5)).toBeNull();
    expect(parsePositiveInt('0')).toBeNull();
    expect(parsePositiveInt('-1')).toBeNull();
    expect(parsePositiveInt('1.5')).toBeNull();
    expect(parsePositiveInt('12abc')).toBeNull();
    expect(parsePositiveInt('')).toBeNull();
    expect(parsePositiveInt(null)).toBeNull();
    expect(parsePositiveInt(undefined)).toBeNull();
  });

  it('allows valid tariff regexes and rejects malformed or nested-quantifier patterns', () => {
    expect(isSafeRegexPattern('*').ok).toBe(true);
    expect(isSafeRegexPattern('^09').ok).toBe(true);
    expect(isSafeRegexPattern('^0[2-8]').ok).toBe(true);
    expect(isSafeRegexPattern('^00(1|44|65)').ok).toBe(true);

    expect(isSafeRegexPattern('').ok).toBe(false);
    expect(isSafeRegexPattern('^' + '9'.repeat(65)).ok).toBe(false);
    expect(isSafeRegexPattern('[').ok).toBe(false);
    expect(isSafeRegexPattern('(a+)+').ok).toBe(false);
    expect(isSafeRegexPattern('([0-9]*)*').ok).toBe(false);
    expect(isSafeRegexPattern('a++').ok).toBe(false);
    expect(isSafeRegexPattern('(a|aa)+').ok).toBe(false);
    expect(isSafeRegexPattern('(0|09)*').ok).toBe(false);
    expect(isSafeRegexPattern('(a)\\1+').ok).toBe(false);
    expect(isSafeRegexPattern('(?=09)09').ok).toBe(false);
  });

  it('rejects invalid siteId values and inverted ISO date ranges in normalizeReportFilters', () => {
    expect(normalizeReportFilters({ siteId: 2 }).siteId).toBe(2);
    expect(normalizeReportFilters({ siteId: 'all' }).siteId).toBeUndefined();
    expect(normalizeReportFilters({ siteId: '' }).siteId).toBeUndefined();
    expect(() => normalizeReportFilters({ siteId: 'abc' })).toThrow(/Invalid siteId filter/i);
    expect(() => normalizeReportFilters({ siteId: -3 })).toThrow(/Invalid siteId filter/i);
    expect(() => normalizeReportFilters({ siteId: 1.5 })).toThrow(/Invalid siteId filter/i);

    expect(
      normalizeReportFilters({ startDate: '2026-12-01', endDate: '2026-12-24' })
    ).toMatchObject({ startDate: '2026-12-01', endDate: '2026-12-24' });
    expect(() =>
      normalizeReportFilters({ startDate: '2026-12-25', endDate: '2026-12-01' })
    ).toThrow(/startDate cannot be after endDate/i);
  });
});

describe('Password Hashing & Login Rate Limiting', () => {
  it('verifies valid scrypt hashes and safely rejects malformed hashes', () => {
    const hashed = hashPassword('Smdr!Pass2026');
    expect(verifyPassword('Smdr!Pass2026', hashed)).toBe(true);
    expect(verifyPassword('wrong-password', hashed)).toBe(false);
    expect(verifyPassword('anything', '')).toBe(false);
    expect(verifyPassword('anything', 'invalid-no-colon')).toBe(false);
    expect(verifyPassword('anything', 'salt:not-hex-zzz')).toBe(false);
    expect(verifyPassword('anything', 'salt:0011')).toBe(false);
  });

  it('blocks login attempts after 10 failures within 15 minutes and resets on success or expiry', () => {
    const ip = '10.10.20.5';
    const baseTime = 1_700_000_000_000;
    clearLoginFailures(ip, 'admin');

    for (let i = 0; i < 9; i++) {
      recordLoginFailure(ip, 'admin', baseTime + i * 1000);
      expect(checkLoginRateLimit(ip, 'admin', baseTime + i * 1000).allowed).toBe(true);
    }

    recordLoginFailure(ip, 'ADMIN', baseTime + 10_000);
    const blocked = checkLoginRateLimit(ip, 'admin', baseTime + 11_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);

    // Expired outside 15-minute window
    const afterWindow = checkLoginRateLimit(ip, 'admin', baseTime + 16 * 60 * 1000);
    expect(afterWindow.allowed).toBe(true);

    // Immediate reset via clearLoginFailures
    for (let i = 0; i < 10; i++) {
      recordLoginFailure(ip, 'operator', baseTime + i * 100);
    }
    expect(checkLoginRateLimit(ip, 'operator', baseTime + 2000).allowed).toBe(false);
    clearLoginFailures(ip, 'operator');
    expect(checkLoginRateLimit(ip, 'operator', baseTime + 2000).allowed).toBe(true);
  });
});

describe('ISO Date Validation, Correlation Isolation & Route Alignment', () => {
  it('validates YYYY-MM-DD dates strictly', () => {
    expect(isValidIsoDate('2026-12-06')).toBe(true);
    expect(isValidIsoDate('2024-02-29')).toBe(true);
    expect(isValidIsoDate('2026-02-30')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('12/06/2026')).toBe(false);
    expect(isValidIsoDate('not-a-date')).toBe(false);
  });

  it('isolates SMDR call correlation per PBX controller and triggers alerts on transfer-leg promotion', () => {
    initSchema();
    seedInitialData();

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx2Id = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, software_version, parser_profile, home_area_code, collection_enabled, status)
           VALUES (?, 'Branch-2 MiVB', '192.168.50.10', 1752, '002', '10.6', 'level2_207', '032', 0, 'disabled')`
        )
        .run(site.id).lastInsertRowid
    );

    const insertRaw = (pbxId: number, raw: string) =>
      Number(
        db
          .prepare(
            "INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')"
          )
          .run(pbxId, raw, raw.length, `${pbxId}:${Date.now()}:${Math.random()}`).lastInsertRowid
      );

    // Same Call ID 'X9900001' on PBX #1 vs PBX #2 must remain separate logical calls
    const raw1 = encodeFixedWidthRecord('level2_207', {
      date: '12/06',
      start_time: '09:00:00',
      duration: '00:00:30',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: 'X9900001',
    });
    const raw2 = encodeFixedWidthRecord('level2_207', {
      date: '12/06',
      start_time: '09:00:05',
      duration: '00:01:00',
      calling_party: '3001',
      called_party: '3002',
      completion_status: 'A',
      call_identifier: 'X9900001',
    });

    const corr1 = processAndCorrelateParsedLeg({
      rawRecordId: insertRaw(1, raw1),
      pbxId: 1,
      siteId: site.id,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      parsed: parseSmdrRecord(raw1, 'level2_207', new Date('2026-12-06T10:00:00Z')),
    });
    const corr2 = processAndCorrelateParsedLeg({
      rawRecordId: insertRaw(pbx2Id, raw2),
      pbxId: pbx2Id,
      siteId: site.id,
      homeAreaCode: '032',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      parsed: parseSmdrRecord(raw2, 'level2_207', new Date('2026-12-06T10:00:00Z')),
    });

    expect(corr1.logicalCallId).not.toBeNull();
    expect(corr2.logicalCallId).not.toBeNull();
    expect(corr2.logicalCallId).not.toBe(corr1.logicalCallId);

    // Transfer leg on PBX #1 replacing zero-cost internal leg with IDD leg should evaluate IDD alert idempotently
    const rawIddLeg = encodeFixedWidthRecord('level2_207', {
      date: '12/06',
      start_time: '09:00:30',
      duration: '00:02:00',
      calling_party: '2002',
      called_party: 'T001',
      dialed_digits: '0012125550199',
      completion_status: 'A',
      transfer_flag: 'T',
      call_identifier: 'X9900002',
      associated_call_id: 'X9900001',
    });
    const corrTransfer = processAndCorrelateParsedLeg({
      rawRecordId: insertRaw(1, rawIddLeg),
      pbxId: 1,
      siteId: site.id,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      parsed: parseSmdrRecord(rawIddLeg, 'level2_207', new Date('2026-12-06T10:00:00Z')),
    });

    expect(corrTransfer.logicalCallId).toBe(corr1.logicalCallId);
    const updatedCall = db
      .prepare('SELECT destination_type, billing_status, leg_count FROM logical_calls WHERE id = ?')
      .get(corr1.logicalCallId) as { destination_type: string; billing_status: string; leg_count: number };
    expect(updatedCall.destination_type).toBe('IDD');
    expect(updatedCall.billing_status).toBe('RATED');
    expect(updatedCall.leg_count).toBe(2);

    const iddAlerts = db
      .prepare("SELECT ae.id FROM alert_events ae JOIN alert_rules ar ON ar.id = ae.alert_rule_id WHERE ae.logical_call_id = ? AND ar.rule_type = 'idd_call'")
      .all(corr1.logicalCallId);
    expect(iddAlerts.length).toBe(1);
  });

  it('enforces fail-closed RBAC scoping, pagination validation, and 0% VAT tariff operations over HTTP', async () => {
    initSchema();
    seedInitialData();
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    try {
      const adminId = Number(
        db
          .prepare(
            "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES ('sec_admin', 'Security Admin', 'admin@example.com', 'Super Administrator', NULL, ?, 1)"
          )
          .run(hashPassword('AdminPass123!')).lastInsertRowid
      );
      const mgrId = Number(
        db
          .prepare(
            "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES ('unassigned_mgr', 'Unassigned Mgr', 'mgr@example.com', 'Department Manager', NULL, ?, 1)"
          )
          .run(hashPassword('MgrPass123!')).lastInsertRowid
      );

      const adminToken = signToken({
        id: adminId,
        username: 'sec_admin',
        fullName: 'Security Admin',
        email: 'admin@example.com',
        role: 'Super Administrator',
        departmentId: null,
      });
      const unassignedMgrToken = signToken({
        id: mgrId,
        username: 'unassigned_mgr',
        fullName: 'Unassigned Mgr',
        email: 'mgr@example.com',
        role: 'Department Manager',
        departmentId: null,
      });

      // NaN pagination returns 400 rather than passing NaN to SQL LIMIT
      const badPage = await fetch(`${baseUrl}/calls?page=abc`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(badPage.status).toBe(400);

      // Invalid dashboard date returns 400
      const badDate = await fetch(`${baseUrl}/dashboard/summary?startDate=2026-02-30`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(badDate.status).toBe(400);

      // Inverted date ranges return 400 on calls and audit log query/export endpoints
      for (const path of [
        '/calls?startDate=2026-12-31&endDate=2026-01-01',
        '/calls/export?startDate=2026-12-31&endDate=2026-01-01',
        '/audit-logs?startDate=2026-12-31&endDate=2026-01-01',
        '/audit-logs/export?startDate=2026-12-31&endDate=2026-01-01',
      ]) {
        const res = await fetch(`${baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        expect(res.status).toBe(400);
      }

      // Unassigned Department Manager fails closed with 0 calls / 0 KPI calls and 403 on single call read
      const mgrCallsRes = await fetch(`${baseUrl}/calls`, {
        headers: { Authorization: `Bearer ${unassignedMgrToken}` },
      });
      expect(mgrCallsRes.status).toBe(200);
      const mgrCallsJson = (await mgrCallsRes.json()) as { total: number; items: unknown[] };
      expect(mgrCallsJson.total).toBe(0);
      expect(mgrCallsJson.items).toHaveLength(0);

      const firstCall = db.prepare('SELECT id FROM logical_calls ORDER BY id LIMIT 1').get() as { id: number } | undefined;
      if (firstCall) {
        const singleRes = await fetch(`${baseUrl}/calls/${firstCall.id}`, {
          headers: { Authorization: `Bearer ${unassignedMgrToken}` },
        });
        expect(singleRes.status).toBe(403);
      }

      // Creating a Department Manager without departmentId is rejected with 400
      const badMgrUser = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          username: 'mgr_missing_dept',
          fullName: 'Missing Dept',
          email: 'missing@example.com',
          role: 'Department Manager',
          departmentId: null,
          password: 'ValidPassword123',
        }),
      });
      expect(badMgrUser.status).toBe(400);

      // Creating a 0% VAT tariff plan preserves 0% and renaming to duplicate yields 409 (not 500)
      const createPlan = await fetch(`${baseUrl}/tariffs/plans`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Tax Exempt Diplomatic Plan',
          description: 'Zero VAT test plan',
          taxPercent: 0,
          localCallsFree: true,
          isDefault: false,
          seedDefaultRules: false,
        }),
      });
      expect(createPlan.status).toBe(201);
      const createdPlanJson = (await createPlan.json()) as { id: number };
      const storedPlan = db.prepare('SELECT tax_percent FROM tariff_plans WHERE id = ?').get(createdPlanJson.id) as {
        tax_percent: number;
      };
      expect(storedPlan.tax_percent).toBe(0);

      const dupPlanUpdate = await fetch(`${baseUrl}/tariffs/plans/${createdPlanJson.id}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Standard Corporate Outbound Plan',
        }),
      });
      expect(dupPlanUpdate.status).toBe(409);

      // Tariff Plans unified payload, batch classifier (16/16), simulator trace, impact preview & versioning
      const tariffDataRes = await fetch(`${baseUrl}/tariffs`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(tariffDataRes.status).toBe(200);
      const tariffData = (await tariffDataRes.json()) as {
        plans: Array<{ id: number }>;
        versions: Array<{ id: number; tariff_plan_id: number; is_active: number }>;
        patterns: Array<{
          rate_version_id: number;
          rate_name: string;
          call_type: 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD' | 'TOLL_FREE';
          pattern: string;
          priority: number;
          initial_charge_centavos: number;
          initial_interval_sec: number;
          subsequent_charge_centavos: number;
          subsequent_interval_sec: number;
          connection_fee_centavos: number;
          minimum_charge_centavos?: number;
          min_duration_sec: number;
          subscriber_markup_pct: number;
          fixed_fee_centavos?: number;
          rounding_mode: 'ceil' | 'proportional';
          tax_percent: number;
          enabled: number;
        }>;
        areaCodes: Array<{ area_code: string }>;
        pbxDefaults: { home_area_code: string };
        ratedCallCounts: Record<string, number>;
      };
      expect(tariffData.areaCodes.length).toBeGreaterThanOrEqual(37);
      expect(tariffData.pbxDefaults.home_area_code).toBe('02');

      const batchClsRes = await fetch(`${baseUrl}/classification/batch-test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(batchClsRes.status).toBe(200);
      const batchClsJson = (await batchClsRes.json()) as { passed: number; total: number };
      expect(batchClsJson.total).toBe(16);
      expect(batchClsJson.passed).toBe(16);

      const simPreviewRes = await fetch(`${baseUrl}/rating/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          durationSec: 135,
          initialChargePhp: 6.5,
          initialIntervalSec: 60,
          subsequentChargePhp: 6.5,
          subsequentIntervalSec: 60,
          connectionFeePhp: 0,
          minimumChargePhp: 0,
          minDurationSec: 0,
          roundingMode: 'ceil',
          subscriberMarkupPct: 20,
          fixedFeePhp: 1,
          taxPercent: 12,
        }),
      });
      expect(simPreviewRes.status).toBe(200);
      const simPreviewJson = (await simPreviewRes.json()) as {
        baseCostCentavos: number;
        subscriberChargeCentavos: number;
        taxCentavos: number;
        traceSteps: Array<[string, string]>;
      };
      expect(simPreviewJson.baseCostCentavos).toBe(1950);
      expect(simPreviewJson.subscriberChargeCentavos).toBe(2440); // 19.50 * 1.2 + 1.00 = 24.40
      expect(simPreviewJson.traceSteps.length).toBeGreaterThanOrEqual(4);

      const targetPlanId = tariffData.plans[0].id;
      const activeVer = tariffData.versions.find((v) => v.tariff_plan_id === targetPlanId && v.is_active)!;
      const basePats = tariffData.patterns.filter((p) => p.rate_version_id === activeVer.id);
      const todayIso = new Date().toISOString().slice(0, 10);

      const impactRes = await fetch(`${baseUrl}/tariffs/impact-preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: targetPlanId,
          effectiveFrom: todayIso,
          patterns: basePats.map((p) => ({
            rateName: p.rate_name,
            callType: p.call_type,
            pattern: p.pattern,
            priority: p.priority,
            initialChargeCentavos: p.initial_charge_centavos,
            initialIntervalSec: p.initial_interval_sec,
            subsequentChargeCentavos: p.subsequent_charge_centavos,
            subsequentIntervalSec: p.subsequent_interval_sec,
            connectionFeeCentavos: p.connection_fee_centavos,
            minimumChargeCentavos: p.minimum_charge_centavos ?? 0,
            minDurationSec: p.min_duration_sec,
            subscriberMarkupPct: p.subscriber_markup_pct + 5,
            fixedFeeCentavos: 100,
            roundingMode: p.rounding_mode,
            taxPercent: p.tax_percent,
            enabled: Boolean(p.enabled),
          })),
        }),
      });
      expect(impactRes.status).toBe(200);

      const saveVerRes = await fetch(`${baseUrl}/tariffs/versions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: targetPlanId,
          effectiveFrom: todayIso,
          note: 'Vitest version persistence test',
          patterns: basePats.map((p) => ({
            rateName: p.rate_name,
            callType: p.call_type,
            pattern: p.pattern,
            priority: p.priority,
            initialChargeCentavos: p.initial_charge_centavos,
            initialIntervalSec: p.initial_interval_sec,
            subsequentChargeCentavos: p.subsequent_charge_centavos,
            subsequentIntervalSec: p.subsequent_interval_sec,
            connectionFeeCentavos: p.connection_fee_centavos,
            minimumChargeCentavos: 250,
            minDurationSec: p.min_duration_sec,
            subscriberMarkupPct: p.subscriber_markup_pct + 5,
            fixedFeeCentavos: 100,
            roundingMode: p.rounding_mode,
            taxPercent: p.tax_percent,
            enabled: Boolean(p.enabled),
          })),
        }),
      });
      expect(saveVerRes.status).toBe(201);
      const saveVerJson = (await saveVerRes.json()) as { ok: boolean; versionId: number; versionName: string };
      expect(saveVerJson.ok).toBe(true);
      const savedPats = db
        .prepare('SELECT minimum_charge_centavos, fixed_fee_centavos FROM digit_patterns WHERE rate_version_id = ?')
        .all(saveVerJson.versionId) as Array<{ minimum_charge_centavos: number; fixed_fee_centavos: number }>;
      expect(savedPats.length).toBe(basePats.length);
      expect(savedPats[0].minimum_charge_centavos).toBe(250);
      expect(savedPats[0].fixed_fee_centavos).toBe(100);

      // PBX Systems endpoints: GET /pbx (site_timezone & 3-state coverage), POST /pbx/sites, PUT /pbx/:id
      const createPbxSiteRes = await fetch(`${baseUrl}/pbx/sites`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          siteName: 'Cebu Branch',
          siteCode: 'CEB',
          pbxName: 'MiVB-CEB',
          ipAddress: '192.168.20.10',
          smdrPort: 1752,
          systemId: '003',
          softwareVersion: '10.6',
          parserProfile: 'level2_207',
          timezone: 'Asia/Manila',
          homeAreaCode: '032',
          trunkAccessCode: '9',
          digitInputMode: 'smdr',
        }),
      });
      expect(createPbxSiteRes.status).toBe(201);
      const createdPbxSite = (await createPbxSiteRes.json()) as { siteId: number; pbxId: number };
      expect(createdPbxSite.siteId).toBeGreaterThan(0);
      expect(createdPbxSite.pbxId).toBeGreaterThan(0);

      const updatePbxRes = await fetch(`${baseUrl}/pbx/${createdPbxSite.pbxId}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'MiVB-CEB-Updated',
          siteName: 'Cebu South Branch',
          ipAddress: '192.168.20.11',
          smdrPort: 1753,
          systemId: '003',
          softwareVersion: '10.7',
          parserProfile: 'auto',
          timezone: 'Asia/Manila',
          homeAreaCode: '032',
          trunkAccessCode: '9',
          digitInputMode: 'user',
          initialReconnectSec: 8,
          maxReconnectSec: 120,
          collectionEnabled: false,
        }),
      });
      expect(updatePbxRes.status).toBe(200);

      const pbxListRes = await fetch(`${baseUrl}/pbx`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(pbxListRes.status).toBe(200);
      const pbxListJson = (await pbxListRes.json()) as {
        controllers: Array<{
          id: number;
          name: string;
          site_name: string;
          site_timezone: string;
          parser_profile: string;
          initial_reconnect_sec: number;
          max_reconnect_sec: number;
          collection_enabled: number;
        }>;
        profiles: Array<{ code: string; name: string; recordLength: number }>;
        coverage: Record<number, Array<{ date: string; hours: Array<{ hour: number; count: number; state: string }> }>>;
      };
      expect(pbxListJson.profiles[0]?.code).toBe('auto');
      const updatedController = pbxListJson.controllers.find((c) => c.id === createdPbxSite.pbxId);
      expect(updatedController?.name).toBe('MiVB-CEB-Updated');
      expect(updatedController?.site_name).toBe('Cebu South Branch');
      expect(updatedController?.site_timezone).toBe('Asia/Manila');
      expect(updatedController?.parser_profile).toBe('auto');
      expect(updatedController?.initial_reconnect_sec).toBe(8);
      expect(updatedController?.max_reconnect_sec).toBe(120);
      expect(updatedController?.collection_enabled).toBe(0);
      expect(pbxListJson.coverage[createdPbxSite.pbxId]?.length).toBe(7);
      expect(pbxListJson.coverage[createdPbxSite.pbxId]?.[0]?.hours.length).toBe(24);

      // Updating only timezone on a controller must not overwrite a different shared site home_area_code
      db.prepare('UPDATE sites SET home_area_code = ? WHERE id = ?').run('02', createdPbxSite.siteId);
      const tzOnlyRes = await fetch(`${baseUrl}/pbx/${createdPbxSite.pbxId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone: 'Asia/Singapore' }),
      });
      expect(tzOnlyRes.status).toBe(200);
      const siteAfterTz = db.prepare('SELECT home_area_code, timezone FROM sites WHERE id = ?').get(createdPbxSite.siteId) as {
        home_area_code: string;
        timezone: string;
      };
      expect(siteAfterTz.home_area_code).toBe('02');
      expect(siteAfterTz.timezone).toBe('Asia/Singapore');
      db.prepare('UPDATE sites SET home_area_code = ?, timezone = ? WHERE id = ?').run('032', 'Asia/Manila', createdPbxSite.siteId);
      db.prepare('UPDATE pbx_systems SET timezone = ? WHERE id = ?').run('Asia/Manila', createdPbxSite.pbxId);

      // Verify auto-detection on mixed 90, 101, 169, and 207-char SMDR import lines
      const mixedLines = [
        encodeFixedWidthRecord('standard_90', {
          date: '12/06', start_time: '08:10', duration: '00:01:30', calling_party: '3001',
          time_to_answer: '002', called_party: 'T001', completion_status: 'A', dialed_digits: '09175551001',
          system_id: '003',
        }),
        encodeFixedWidthRecord('extended_101', {
          date: '12/06', start_time: '08:12', duration: '00:02:00', calling_party: '3002',
          time_to_answer: '0003', called_party: 'T001', completion_status: 'A', dialed_digits: '09175551002',
          system_id: '003',
        }),
        encodeFixedWidthRecord('level1_169', {
          date: '12/06', start_time: '08:15', duration: '00:01:45', calling_party: '3003',
          time_to_answer: '0004', called_party: 'T001', completion_status: 'A', dialed_digits: '09175551003',
          system_id: '003', call_identifier: 'CEB10001',
        }),
        encodeFixedWidthRecord('level2_207', {
          date: '12/06', start_time: '08:18:20', duration: '00:03:00', calling_party: '3004',
          time_to_answer: '0002', called_party: 'T001', completion_status: 'A', dialed_digits: '09175551004',
          system_id: '003', call_identifier: 'CEB10002', calling_location: 'CEB-FL1',
        }),
      ].join('\n');

      const mixedImportRes = await fetch(`${baseUrl}/smdr/import`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: createdPbxSite.pbxId, content: mixedLines }),
      });
      expect(mixedImportRes.status).toBe(200);
      const mixedImportJson = (await mixedImportRes.json()) as { imported: number; quarantined: number };
      expect(mixedImportJson.imported).toBe(4);
      expect(mixedImportJson.quarantined).toBe(0);
      const detectedProfiles = (
        db
          .prepare('SELECT detected_profile FROM raw_smdr_records WHERE pbx_id = ? ORDER BY id ASC')
          .all(createdPbxSite.pbxId) as Array<{ detected_profile: string }>
      ).map((r) => r.detected_profile);
      expect(detectedProfiles).toEqual(['standard_90', 'extended_101', 'level1_169', 'level2_207']);

      // Reports endpoints: 25-report catalog, dynamic groupBy preview/export, and report schedule persistence
      const repCatalogRes = await fetch(`${baseUrl}/reports/catalog`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(repCatalogRes.status).toBe(200);
      const repCatalogJson = (await repCatalogRes.json()) as {
        catalog: Array<{ id: string; tierLabel: string }>;
        groupOptions: Array<{ id: string; label: string }>;
        schedules: Array<{ id: number; enabled: number }>;
      };
      expect(repCatalogJson.catalog.length).toBe(25);
      expect(repCatalogJson.groupOptions.length).toBe(12);

      const repPreviewGrouped = await fetch(`${baseUrl}/reports/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType: 'department_summary',
          groupBy: 'dest',
        }),
      });
      expect(repPreviewGrouped.status).toBe(200);
      const repGroupedJson = (await repPreviewGrouped.json()) as {
        groupBy: string;
        columns: string[];
        footer: Array<string | number> | null;
      };
      expect(repGroupedJson.groupBy).toBe('dest');
      expect(repGroupedJson.columns).toContain('Margin');
      expect(repGroupedJson.footer?.[0]).toBe('Total');

      const badGroupPreview = await fetch(`${baseUrl}/reports/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportType: 'department_summary', groupBy: 'DROP_TABLE' }),
      });
      expect(badGroupPreview.status).toBe(400);

      const repExportRes = await fetch(`${baseUrl}/reports/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType: 'cost_by_destination',
          format: 'csv',
          groupBy: 'dept',
        }),
      });
      expect(repExportRes.status).toBe(200);
      const repExportJson = (await repExportRes.json()) as { jobId: number; fileName: string };
      expect(repExportJson.fileName.endsWith('.csv')).toBe(true);

      const addSchedRes = await fetch(`${baseUrl}/reports/schedules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Monthly Billing Rollup',
          reportType: 'monthly_accounting',
          frequency: '1st of month, 06:00',
          format: 'pdf',
          recipients: 'billing@example.com',
        }),
      });
      expect(addSchedRes.status).toBe(201);
      const addSchedJson = (await addSchedRes.json()) as { id: number };

      const toggleSchedRes = await fetch(`${baseUrl}/reports/schedules/${addSchedJson.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(toggleSchedRes.status).toBe(200);
      const toggleSchedJson = (await toggleSchedRes.json()) as { ok: boolean; enabled: boolean };
      expect(toggleSchedJson.enabled).toBe(false);

      // Alerts endpoints: unified rules (incl. after_hours, repeated_destination, dept_spend_limit), siteId scoping, threshold edit, acknowledge-all, & afterHours call filter
      const alertsRes = await fetch(`${baseUrl}/alerts?siteId=${createdPbxSite.siteId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(alertsRes.status).toBe(200);
      const alertsJson = (await alertsRes.json()) as {
        rules: Array<{ id: number; rule_type: string; threshold_value: number; matchingCount: number }>;
        events: Array<{ id: number; acknowledged: number }>;
        departmentSpend: Array<{ departmentId: number }>;
      };
      const ruleTypes = alertsJson.rules.map((r) => r.rule_type);
      expect(ruleTypes).toContain('high_cost_centavos');
      expect(ruleTypes).toContain('long_duration_sec');
      expect(ruleTypes).toContain('idd_call');
      expect(ruleTypes).toContain('after_hours');
      expect(ruleTypes).toContain('repeated_destination');
      expect(ruleTypes).toContain('dept_spend_limit');

      const deptRule = alertsJson.rules.find((r) => r.rule_type === 'dept_spend_limit')!;
      const updateRuleRes = await fetch(`${baseUrl}/alerts/rules/${deptRule.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, thresholdValue: 5000000 }),
      });
      expect(updateRuleRes.status).toBe(200);
      const updateRuleJson = (await updateRuleRes.json()) as { ok: boolean; thresholdValue: number };
      expect(updateRuleJson.thresholdValue).toBe(5000000);

      const afterHoursCallsRes = await fetch(`${baseUrl}/calls?afterHours=1`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(afterHoursCallsRes.status).toBe(200);

      const ackAllRes = await fetch(`${baseUrl}/alerts/acknowledge-all`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: createdPbxSite.siteId }),
      });
      expect(ackAllRes.status).toBe(200);
      const ackAllJson = (await ackAllRes.json()) as { ok: boolean; updated: number };
      expect(ackAllJson.ok).toBe(true);

      // SMDR Collector Stream endpoint
      const streamRes = await fetch(`${baseUrl}/smdr/stream?limit=25`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(streamRes.status).toBe(200);
      const streamJson = (await streamRes.json()) as {
        lines: Array<{ id: number; pbx_name: string; raw_text: string }>;
        latestId: number;
        collectorSummary: { total: number; enabled: number; connected: number };
      };
      expect(Array.isArray(streamJson.lines)).toBe(true);
      expect(streamJson.lines.length).toBeGreaterThan(0);
      expect(streamJson.latestId).toBeGreaterThan(0);

      // Admin overview services + backup download & restore upload
      const adminOverviewRes = await fetch(`${baseUrl}/admin/overview`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(adminOverviewRes.status).toBe(200);
      const overviewJson = (await adminOverviewRes.json()) as {
        services: Array<{ unit: string; fn: string; state: string; detail: string }>;
      };
      expect(overviewJson.services.length).toBeGreaterThanOrEqual(5);
      expect(overviewJson.services.some((s) => s.unit === 'smdr-insight-collector')).toBe(true);

      const dlBackupRes = await fetch(`${baseUrl}/admin/backup/download`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(dlBackupRes.status).toBe(200);
      const dlBuffer = Buffer.from(await dlBackupRes.arrayBuffer());
      expect(dlBuffer.subarray(0, 16).toString('utf8')).toBe('SQLite format 3\0');

      const badRestoreFd = new FormData();
      badRestoreFd.append('backup', new Blob(['NOT_A_DB_FILE'], { type: 'application/octet-stream' }), 'bad-backup.db');
      const badRestoreRes = await fetch(`${baseUrl}/admin/backups/restore`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: badRestoreFd,
      });
      expect(badRestoreRes.status).toBe(400);

      const validRestoreFd = new FormData();
      validRestoreFd.append(
        'backup',
        new Blob([dlBuffer], { type: 'application/octet-stream' }),
        'downloaded-snapshot.db'
      );
      const validRestoreRes = await fetch(`${baseUrl}/admin/backups/restore`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: validRestoreFd,
      });
      expect(validRestoreRes.status).toBe(200);
      const validRestoreJson = (await validRestoreRes.json()) as {
        ok: boolean;
        preRestoreFileName: string;
        counts: { calls: number; pbxSystems: number; users: number };
      };
      expect(validRestoreJson.ok).toBe(true);
      expect(validRestoreJson.preRestoreFileName).toMatch(/^smdr-insight-pre-restore-.*-[0-9a-f]{6}\.db$/);
      expect(validRestoreJson.counts.pbxSystems).toBeGreaterThanOrEqual(1);
      expect(validRestoreJson.counts.users).toBeGreaterThanOrEqual(1);

      const [backupA, backupB] = await Promise.all([
        fetch(`${baseUrl}/admin/backup`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        fetch(`${baseUrl}/admin/backup`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
      ]);
      expect(backupA.status).toBe(200);
      expect(backupB.status).toBe(200);
      const backupAJson = (await backupA.json()) as { fileName: string };
      const backupBJson = (await backupB.json()) as { fileName: string };
      expect(backupAJson.fileName).toMatch(/^smdr-insight-backup-.*-[0-9a-f]{6}\.db$/);
      expect(backupBJson.fileName).toMatch(/^smdr-insight-backup-.*-[0-9a-f]{6}\.db$/);
      expect(backupAJson.fileName).not.toBe(backupBJson.fileName);

      // Call outcome filter supports TOLL_DENIED and DND without 400 rejection
      for (const outcome of ['TOLL_DENIED', 'DND']) {
        const res = await fetch(`${baseUrl}/calls?outcome=${outcome}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        expect(res.status).toBe(200);
      }

      // Report destinationType filter supports PRIVATE_NETWORK (and maps INTERNAL -> PRIVATE_NETWORK)
      const privReport = buildReportDataset('detailed_calls', { destinationType: 'PRIVATE_NETWORK' });
      const internalAliasReport = buildReportDataset('detailed_calls', { destinationType: 'INTERNAL' });
      expect(privReport.totalCalls).toBe(internalAliasReport.totalCalls);
      expect(privReport.totalCalls).toBeGreaterThanOrEqual(1);

      // Accounting markup-preview & apply-markup both scope to the same open billing period
      const openPeriod = db
        .prepare("SELECT id FROM billing_periods WHERE status = 'open' ORDER BY period_code DESC LIMIT 1")
        .get() as { id: number } | undefined;
      if (openPeriod) {
        const previewRes = await fetch(`${baseUrl}/accounting/markup-preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ periodId: openPeriod.id, callType: 'MOBILE', newMarkupPct: 22 }),
        });
        expect(previewRes.status).toBe(200);
        const previewJson = (await previewRes.json()) as { callCount: number };

        const applyRes = await fetch(`${baseUrl}/accounting/apply-markup`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ periodId: openPeriod.id, callType: 'MOBILE', newMarkupPct: 22 }),
        });
        expect(applyRes.status).toBe(200);
        const applyJson = (await applyRes.json()) as { ok: boolean; rerated: number };
        expect(applyJson.ok).toBe(true);
        expect(applyJson.rerated).toBe(previewJson.callCount);
      }

      // Billing Administrator can assign PBX default tariff plan via PUT /pbx/:id/tariff-plan
      const billingId = Number(
        db
          .prepare(
            "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES ('bill_admin', 'Billing Admin', 'billing@example.com', 'Billing Administrator', NULL, ?, 1)"
          )
          .run(hashPassword('BillingPass123!')).lastInsertRowid
      );
      const billingToken = signToken({
        id: billingId,
        username: 'bill_admin',
        fullName: 'Billing Admin',
        email: 'billing@example.com',
        role: 'Billing Administrator',
        departmentId: null,
      });
      const assignPlanRes = await fetch(`${baseUrl}/pbx/${createdPbxSite.pbxId}/tariff-plan`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tariffPlanId: targetPlanId }),
      });
      expect(assignPlanRes.status).toBe(200);

      // Foreign-key-safe deletion of PBX controller (with trunk group, trunk, extension) and Site (with department, cost center, employee, user reference)
      const tgId = Number(
        db
          .prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type) VALUES (?, '99', 'Cebu SIP', 'public')")
          .run(createdPbxSite.pbxId).lastInsertRowid
      );
      db.prepare("INSERT INTO trunks (pbx_id, trunk_group_id, trunk_identifier, description) VALUES (?, ?, 'T99', 'Channel 99')").run(
        createdPbxSite.pbxId,
        tgId
      );
      const deptId = Number(
        db
          .prepare("INSERT INTO departments (site_id, name, division) VALUES (?, 'Cebu Support', 'Operations')")
          .run(createdPbxSite.siteId).lastInsertRowid
      );
      const ccId = Number(
        db.prepare("INSERT INTO cost_centers (code, name, department_id) VALUES ('CC-CEB-99', 'Cebu CC', ?)").run(deptId)
          .lastInsertRowid
      );
      db.prepare(
        "INSERT INTO employees (employee_code, full_name, email, department_id, cost_center_id, site_id) VALUES ('EMP-CEB-99', 'Cebu Staff', 'ceb@example.com', ?, ?, ?)"
      ).run(deptId, ccId, createdPbxSite.siteId);

      const delPbxRes = await fetch(`${baseUrl}/pbx/${createdPbxSite.pbxId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delPbxRes.status).toBe(200);

      const delSiteRes = await fetch(`${baseUrl}/organization/sites/${createdPbxSite.siteId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delSiteRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('auto-quarantines malformed SQLite database files and opens a healthy replacement', () => {
    const corruptDir = path.join(testDataDir, 'corrupt-recovery-test');
    const corruptDbPath = path.join(corruptDir, 'test.db');
    const backupRoot = path.join(corruptDir, 'backups');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(corruptDbPath, 'NOT_A_VALID_SQLITE_DATABASE_HEADER');
    fs.writeFileSync(`${corruptDbPath}-wal`, 'STALE_WAL_BYTES');

    const recovered = openVerifiedDatabase(corruptDbPath, backupRoot);
    try {
      expect(recovered.pragma('quick_check', { simple: true })).toBe('ok');
      const quarantineFolders = fs.readdirSync(backupRoot).filter((d) => d.startsWith('corrupted-'));
      expect(quarantineFolders.length).toBe(1);
      expect(fs.existsSync(path.join(backupRoot, quarantineFolders[0], 'test.db'))).toBe(true);
      recovered.exec('CREATE TABLE IF NOT EXISTS health_check (id INTEGER PRIMARY KEY)');
      recovered.prepare('INSERT INTO health_check (id) VALUES (1)').run();
      expect((recovered.prepare('SELECT id FROM health_check').get() as { id: number }).id).toBe(1);
    } finally {
      recovered.close();
    }
  });

  it('configures SIP trunk groups, SMDR trunk mappings, and account codes with RBAC and open-call synchronization', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP port');
      const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

      const getOrCreateTestUser = (
        username: string,
        fullName: string,
        email: string,
        role: 'System Administrator' | 'Billing Administrator' | 'Report Viewer'
      ) => {
        const existing = db
          .prepare(
            'SELECT id, username, full_name as fullName, email, role, department_id as departmentId FROM users WHERE role = ? AND active = 1 LIMIT 1'
          )
          .get(role) as
          | {
              id: number;
              username: string;
              fullName: string;
              email: string;
              role: 'System Administrator' | 'Billing Administrator' | 'Report Viewer';
              departmentId: number | null;
            }
          | undefined;
        if (existing) return existing;
        const id = Number(
          db
            .prepare(
              'INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, ?, ?, ?, NULL, ?, 1)'
            )
            .run(username, fullName, email, role, hashPassword('TestPass123!')).lastInsertRowid
        );
        return { id, username, fullName, email, role, departmentId: null };
      };

      const adminToken = signToken(
        getOrCreateTestUser('sys_admin_test', 'System Admin Test', 'sysadmin@example.com', 'System Administrator')
      );
      const billingToken = signToken(
        getOrCreateTestUser('bill_admin_test', 'Billing Admin Test', 'billing@example.com', 'Billing Administrator')
      );
      const viewerToken = signToken(
        getOrCreateTestUser('viewer_ro_test', 'Viewer User', 'viewer@example.com', 'Report Viewer')
      );

      const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
      const planRow = db.prepare('SELECT id FROM tariff_plans ORDER BY id ASC LIMIT 1').get() as { id: number };
      const ccRow = db.prepare('SELECT id FROM cost_centers ORDER BY id ASC LIMIT 1').get() as { id: number };

      // 1. RBAC checks: viewer cannot create trunk groups, trunks, or account codes; billing cannot mutate trunk topology
      const viewerTgRes = await fetch(`${baseUrl}/organization/trunk-groups`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: pbxRow.id, groupCode: 'TG50', name: 'Blocked SIP', trunkType: 'public' }),
      });
      expect(viewerTgRes.status).toBe(403);

      const billingTgRes = await fetch(`${baseUrl}/organization/trunk-groups`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: pbxRow.id, groupCode: 'TG50', name: 'Blocked SIP', trunkType: 'public' }),
      });
      expect(billingTgRes.status).toBe(403);

      // 2. Create & Update SIP Trunk Group with carrier SBC metadata
      const createTgRes = await fetch(`${baseUrl}/organization/trunk-groups`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pbxId: pbxRow.id,
          groupCode: 'tg88',
          name: 'Carrier SIP Primary Route',
          trunkType: 'public',
          tariffPlanId: planRow.id,
          sipHost: '10.88.1.5:5061',
          pilotDid: '0288881000',
          channelCount: 60,
          transport: 'TLS',
          notes: 'Primary TLS SIP Trunk',
        }),
      });
      expect(createTgRes.status).toBe(201);
      const createdTg = (await createTgRes.json()) as { id: number };

      // Duplicate group code returns 409
      const dupTgRes = await fetch(`${baseUrl}/organization/trunk-groups`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pbxId: pbxRow.id,
          groupCode: 'TG88',
          name: 'Duplicate SIP',
          trunkType: 'public',
        }),
      });
      expect(dupTgRes.status).toBe(409);

      // 3. Detect unmapped SMDR trunk identifier in open-period call and map it cleanly
      const openCallId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
              direction, destination_type, outcome, billing_status, calling_party, called_party,
              dialed_digits, normalized_number, trunk_identifier, trunk_group_id, account_code
            ) VALUES ('TEST-SIP-SYNC-1', ?, 1, '2026-12-10T10:00:00Z', '2026-12-10T10:02:00Z', 120, 120,
              'OUTBOUND', 'NDD', 'ANSWERED', 'RATED', '2001', 'T088', '0325551234', '0325551234', 'T088', NULL, 'AC-900')`
          )
          .run(pbxRow.id).lastInsertRowid
      );

      const orgBeforeMap = await fetch(`${baseUrl}/organization`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(orgBeforeMap.status).toBe(200);
      const orgBeforeJson = (await orgBeforeMap.json()) as {
        unmappedTrunks: Array<{ trunk_identifier: string; call_count: number }>;
      };
      expect(orgBeforeJson.unmappedTrunks.some((u) => u.trunk_identifier === 'T088')).toBe(true);

      const createTrunkRes = await fetch(`${baseUrl}/organization/trunks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pbxId: pbxRow.id,
          trunkGroupId: createdTg.id,
          trunkIdentifier: 't088',
          description: 'SIP SBC Channel 88',
        }),
      });
      expect(createTrunkRes.status).toBe(201);
      const createdTrunk = (await createTrunkRes.json()) as { id: number; syncedCalls: number };
      expect(createdTrunk.syncedCalls).toBe(1);

      const linkedCall = db.prepare('SELECT trunk_group_id FROM logical_calls WHERE id = ?').get(openCallId) as {
        trunk_group_id: number | null;
      };
      expect(linkedCall.trunk_group_id).toBe(createdTg.id);

      // Verify update to trunk group (SIP host / transport) persists and updates org listing
      const updateTgRes = await fetch(`${baseUrl}/organization/trunk-groups/${createdTg.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pbxId: pbxRow.id,
          groupCode: 'TG88',
          name: 'Carrier SIP Primary Updated',
          trunkType: 'public',
          tariffPlanId: planRow.id,
          sipHost: '10.88.1.99:5060',
          pilotDid: '0288881999',
          channelCount: 120,
          transport: 'UDP',
          notes: 'Updated SIP trunk config',
        }),
      });
      expect(updateTgRes.status).toBe(200);

      // 4. Billing Administrator can create/edit/delete Project & Account Codes
      const createAcRes = await fetch(`${baseUrl}/organization/account-codes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'AC-900',
          description: 'SIP Migration Rollout',
          costCenterId: ccRow.id,
          billable: true,
        }),
      });
      expect(createAcRes.status).toBe(201);
      const createdAc = (await createAcRes.json()) as { id: number };

      const updateAcRes = await fetch(`${baseUrl}/organization/account-codes/${createdAc.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${billingToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'AC-900',
          description: 'SIP Migration Rollout Phase 2',
          costCenterId: ccRow.id,
          billable: false,
        }),
      });
      expect(updateAcRes.status).toBe(200);

      const orgAfterRes = await fetch(`${baseUrl}/organization`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const orgAfterJson = (await orgAfterRes.json()) as {
        trunkGroups: Array<{ id: number; group_code: string; sip_host: string; channel_count: number; trunk_count: number }>;
        trunks: Array<{ id: number; trunk_identifier: string; trunk_group_id: number | null }>;
        unmappedTrunks: Array<{ trunk_identifier: string }>;
        accountCodes: Array<{ id: number; code: string; description: string; billable: number }>;
      };

      const tgItem = orgAfterJson.trunkGroups.find((g) => g.id === createdTg.id);
      expect(tgItem?.sip_host).toBe('10.88.1.99:5060');
      expect(tgItem?.channel_count).toBe(120);
      expect(tgItem?.trunk_count).toBe(1);
      expect(orgAfterJson.trunks.some((t) => t.id === createdTrunk.id && t.trunk_identifier === 'T088')).toBe(true);
      expect(orgAfterJson.unmappedTrunks.some((u) => u.trunk_identifier === 'T088')).toBe(false);
      const acItem = orgAfterJson.accountCodes.find((a) => a.id === createdAc.id);
      expect(acItem?.description).toBe('SIP Migration Rollout Phase 2');
      expect(acItem?.billable).toBe(0);

      // 5. Clean up / verify foreign-key-safe deletions
      const delAcRes = await fetch(`${baseUrl}/organization/account-codes/${createdAc.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${billingToken}` },
      });
      expect(delAcRes.status).toBe(200);

      const delTrunkRes = await fetch(`${baseUrl}/organization/trunks/${createdTrunk.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delTrunkRes.status).toBe(200);

      const delTgRes = await fetch(`${baseUrl}/organization/trunk-groups/${createdTg.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(delTgRes.status).toBe(200);

      const callAfterDel = db.prepare('SELECT trunk_group_id FROM logical_calls WHERE id = ?').get(openCallId) as {
        trunk_group_id: number | null;
      };
      expect(callAfterDel.trunk_group_id).toBeNull();
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(openCallId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('detects unmapped SMDR account codes from captured calls, syncs cost center assignments, and supports Super Admin + Dept/Cost Center/Ext CRUD', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    try {
      const getOrCreateRoleUser = (
        username: string,
        fullName: string,
        email: string,
        role: 'Super Administrator' | 'System Administrator'
      ) => {
        const existing = db
          .prepare('SELECT id, username, full_name as fullName, email, role, department_id as departmentId FROM users WHERE username = ?')
          .get(username) as
          | {
              id: number;
              username: string;
              fullName: string;
              email: string;
              role: 'Super Administrator' | 'System Administrator';
              departmentId: number | null;
            }
          | undefined;
        if (existing) return existing;
        const id = Number(
          db
            .prepare(
              'INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, ?, ?, ?, NULL, ?, 1)'
            )
            .run(username, fullName, email, role, hashPassword('TestPass123!')).lastInsertRowid
        );
        return { id, username, fullName, email, role, departmentId: null };
      };

      const superUser = getOrCreateRoleUser('sec_superadmin', 'Primary Super Admin', 'super1@smdr.local', 'Super Administrator');
      const sysUser = getOrCreateRoleUser('sec_sysadmin', 'System Admin Operator', 'sys@smdr.local', 'System Administrator');
      const superToken = signToken(superUser);
      const sysToken = signToken(sysUser);

      // 1. Super Administrator can create another Super Administrator; System Administrator cannot
      const nonSuperCreate = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'blocked_super',
          fullName: 'Blocked Super',
          email: 'blocked@smdr.local',
          role: 'Super Administrator',
          password: 'SuperUser!123',
        }),
      });
      expect(nonSuperCreate.status).toBe(403);

      const uniqueSuffix = Date.now().toString().slice(-6);
      const createdSuperRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: `co_super_${uniqueSuffix}`,
          fullName: 'Co Super Administrator',
          email: `cosuper_${uniqueSuffix}@smdr.local`,
          role: 'Super Administrator',
          password: 'CoSuperAdmin!123',
        }),
      });
      expect(createdSuperRes.status).toBe(201);
      const createdSuper = (await createdSuperRes.json()) as { id: number };
      const createdRow = db.prepare('SELECT role, active FROM users WHERE id = ?').get(createdSuper.id) as {
        role: string;
        active: number;
      };
      expect(createdRow.role).toBe('Super Administrator');
      expect(createdRow.active).toBe(1);

      // Self-deactivation and last active Super Admin deactivation protection
      const selfToggleRes = await fetch(`${baseUrl}/admin/users/${superUser.id}/toggle`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${superToken}` },
      });
      expect(selfToggleRes.status).toBe(409);

      // 2. Department & Cost Center full CRUD + Extension assignment history
      const siteRow = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
      const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };

      const createDeptRes = await fetch(`${baseUrl}/organization/departments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: siteRow.id,
          name: `Legal Ops ${uniqueSuffix}`,
          division: 'Corporate',
          costCenterCode: `CC-${uniqueSuffix}`,
        }),
      });
      expect(createDeptRes.status).toBe(201);
      const { id: deptId } = (await createDeptRes.json()) as { id: number };

      const updateDeptRes = await fetch(`${baseUrl}/organization/departments/${deptId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: siteRow.id,
          name: `Legal & Compliance ${uniqueSuffix}`,
          division: 'Governance',
          costCenterCode: `CC-${uniqueSuffix}`,
        }),
      });
      expect(updateDeptRes.status).toBe(200);

      const createCcRes = await fetch(`${baseUrl}/organization/cost-centers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: `CC-PROJ-${uniqueSuffix}`,
          name: 'Special Project Center',
          departmentId: deptId,
        }),
      });
      expect(createCcRes.status).toBe(201);
      const { id: customCcId } = (await createCcRes.json()) as { id: number };

      const empRes = await fetch(`${baseUrl}/organization/employees`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeCode: `EMP-${uniqueSuffix}`,
          fullName: 'Rafael Mendoza',
          email: `rafael_${uniqueSuffix}@company.ph`,
          departmentId: deptId,
          siteId: siteRow.id,
        }),
      });
      expect(empRes.status).toBe(201);
      const { id: empId } = (await empRes.json()) as { id: number };

      const extRes = await fetch(`${baseUrl}/organization/extensions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pbxId: pbxRow.id,
          extensionNumber: `8${uniqueSuffix.slice(-3)}`,
          label: 'Legal Desk',
          extensionType: 'station',
        }),
      });
      expect(extRes.status).toBe(201);
      const { id: extId } = (await extRes.json()) as { id: number };

      const assignExtRes = await fetch(`${baseUrl}/organization/extensions/${extId}/assign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ employeeId: empId }),
      });
      expect(assignExtRes.status).toBe(200);

      const unassignExtRes = await fetch(`${baseUrl}/organization/extensions/${extId}/unassign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      expect(unassignExtRes.status).toBe(200);

      // 3. Unmapped Account Code detection from open-period call -> configure -> syncs cost_center_id
      const detectedAc = `AC-DET-${uniqueSuffix}`;
      const callId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
              direction, destination_type, outcome, billing_status, calling_party, called_party,
              dialed_digits, normalized_number, account_code, cost_center_id
            ) VALUES (?, ?, ?, '2026-12-10T11:00:00Z', '2026-12-10T11:01:00Z', 60, 60,
              'OUTBOUND', 'LOCAL', 'ANSWERED', 'RATED', '2001', '988881111', '88881111', '88881111', ?, NULL)`
          )
          .run(`DET-AC-${uniqueSuffix}`, pbxRow.id, siteRow.id, detectedAc).lastInsertRowid
      );

      const orgBefore = (await (
        await fetch(`${baseUrl}/organization`, { headers: { Authorization: `Bearer ${sysToken}` } })
      ).json()) as {
        unmappedAccountCodes: Array<{ code: string; call_count: number }>;
      };
      expect(orgBefore.unmappedAccountCodes.some((u) => u.code === detectedAc && u.call_count >= 1)).toBe(true);

      const mapAcRes = await fetch(`${baseUrl}/organization/account-codes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: detectedAc,
          description: 'Detected Client Code',
          costCenterId: customCcId,
          billable: true,
        }),
      });
      expect(mapAcRes.status).toBe(201);
      const mapAcJson = (await mapAcRes.json()) as { id: number; syncedCalls: number };
      expect(mapAcJson.syncedCalls).toBe(1);

      const updatedCall = db.prepare('SELECT cost_center_id FROM logical_calls WHERE id = ?').get(callId) as {
        cost_center_id: number | null;
      };
      expect(updatedCall.cost_center_id).toBe(customCcId);

      const orgAfter = (await (
        await fetch(`${baseUrl}/organization`, { headers: { Authorization: `Bearer ${sysToken}` } })
      ).json()) as {
        unmappedAccountCodes: Array<{ code: string }>;
      };
      expect(orgAfter.unmappedAccountCodes.some((u) => u.code === detectedAc)).toBe(false);

      // Clearing cost center back to null syncs open calls back to NULL
      const unassignAcRes = await fetch(`${baseUrl}/organization/account-codes/${mapAcJson.id}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: detectedAc,
          description: 'Detected Client Code',
          costCenterId: null,
          billable: true,
        }),
      });
      expect(unassignAcRes.status).toBe(200);
      const unassignAcJson = (await unassignAcRes.json()) as { ok: boolean; syncedCalls: number };
      expect(unassignAcJson.syncedCalls).toBe(1);
      const clearedCall = db.prepare('SELECT cost_center_id FROM logical_calls WHERE id = ?').get(callId) as {
        cost_center_id: number | null;
      };
      expect(clearedCall.cost_center_id).toBeNull();

      // Linking an unlinked standalone cost center during department edit succeeds
      const standaloneCcRes = await fetch(`${baseUrl}/organization/cost-centers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: `CC-UNL-${uniqueSuffix}`,
          name: 'Unlinked Pool',
          departmentId: null,
        }),
      });
      expect(standaloneCcRes.status).toBe(201);
      const { id: standaloneCcId } = (await standaloneCcRes.json()) as { id: number };

      const relinkDeptRes = await fetch(`${baseUrl}/organization/departments/${deptId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: siteRow.id,
          name: `Legal & Compliance ${uniqueSuffix}`,
          division: 'Governance',
          costCenterCode: `CC-UNL-${uniqueSuffix}`,
        }),
      });
      expect(relinkDeptRes.status).toBe(200);
      const linkedCcRow = db.prepare('SELECT department_id FROM cost_centers WHERE id = ?').get(standaloneCcId) as {
        department_id: number | null;
      };
      expect(linkedCcRow.department_id).toBe(deptId);

      // Cleanup temporary test rows
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      await fetch(`${baseUrl}/organization/account-codes/${mapAcJson.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      await fetch(`${baseUrl}/organization/cost-centers/${customCcId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      await fetch(`${baseUrl}/organization/cost-centers/${standaloneCcId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      await fetch(`${baseUrl}/organization/departments/${deptId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(extId);
      db.prepare('DELETE FROM extensions WHERE id = ?').run(extId);
      db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
      db.prepare('DELETE FROM users WHERE id = ?').run(createdSuper.id);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('preserves dialed_digits, account_code, and cost_center on transfer upgrade, unlinks cleared dept cost centers, and exports WinAnsi-safe PDFs', async () => {
    initSchema();
    seedInitialData();

    const uniqueSuffix = String(Date.now()).slice(-6);
    const existingSys = db
      .prepare('SELECT id, username, full_name as fullName, email, role, department_id as departmentId FROM users WHERE username = ?')
      .get('sec_sysadmin') as
      | { id: number; username: string; fullName: string; email: string; role: 'System Administrator'; departmentId: number | null }
      | undefined;
    const sysUser =
      existingSys ??
      (() => {
        const id = Number(
          db
            .prepare(
              "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES ('sec_sysadmin', 'System Tester', 'sys2@smdr.local', 'System Administrator', NULL, ?, 1)"
            )
            .run(hashPassword('TestPass123!')).lastInsertRowid
        );
        return {
          id,
          username: 'sec_sysadmin',
          fullName: 'System Tester',
          email: 'sys2@smdr.local',
          role: 'System Administrator' as const,
          departmentId: null,
        };
      })();
    const sysToken = signToken(sysUser);

    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };

    const ccRes = db
      .prepare('INSERT INTO cost_centers (code, name, department_id) VALUES (?, ?, NULL)')
      .run(`CC-XFER-${uniqueSuffix}`, 'Transfer Cost Center');
    const acCostCenterId = Number(ccRes.lastInsertRowid);
    const acCodeUpper = `ACX${uniqueSuffix}`;
    const acRes = db
      .prepare('INSERT INTO account_codes (code, description, cost_center_id, billable) VALUES (?, ?, ?, 1)')
      .run(acCodeUpper, 'Transfer Client Matter', acCostCenterId);
    const acId = Number(acRes.lastInsertRowid);

    const insertRaw = (raw: string) =>
      Number(
        db
          .prepare(
            "INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')"
          )
          .run(pbxRow.id, raw, raw.length, `xfer:${Date.now()}:${Math.random()}`).lastInsertRowid
      );

    // Leg 1: zero-cost internal transfer setup leg (no dialed_digits, no account_code)
    const leg1Raw = encodeFixedWidthRecord('level2_207', {
      date: '12/11',
      start_time: '10:00:00',
      duration: '00:00:20',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: `X${uniqueSuffix}01`,
    });
    const leg1Res = processAndCorrelateParsedLeg({
      rawRecordId: insertRaw(leg1Raw),
      pbxId: pbxRow.id,
      siteId: siteRow.id,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      parsed: parseSmdrRecord(leg1Raw, 'level2_207', new Date('2026-12-11T10:00:00Z')),
    });

    // Leg 2: rated NDD transfer leg carrying lowercase account_code and dialed_digits
    const leg2Raw = encodeFixedWidthRecord('level2_207', {
      date: '12/11',
      start_time: '10:00:20',
      duration: '00:02:00',
      calling_party: '2002',
      called_party: 'T001',
      dialed_digits: '0321234567',
      account_code: acCodeUpper.toLowerCase(),
      completion_status: 'A',
      transfer_flag: 'T',
      call_identifier: `X${uniqueSuffix}02`,
      associated_call_id: `X${uniqueSuffix}01`,
    });
    const leg2Res = processAndCorrelateParsedLeg({
      rawRecordId: insertRaw(leg2Raw),
      pbxId: pbxRow.id,
      siteId: siteRow.id,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      parsed: parseSmdrRecord(leg2Raw, 'level2_207', new Date('2026-12-11T10:00:20Z')),
    });

    expect(leg2Res.logicalCallId).toBe(leg1Res.logicalCallId);
    const promoted = db
      .prepare('SELECT dialed_digits, account_code, cost_center_id FROM logical_calls WHERE id = ?')
      .get(leg1Res.logicalCallId) as {
      dialed_digits: string | null;
      account_code: string | null;
      cost_center_id: number | null;
    };
    expect(promoted.dialed_digits).toBe('0321234567');
    expect(promoted.account_code).toBe(acCodeUpper.toLowerCase());
    expect(promoted.cost_center_id).toBe(acCostCenterId);

    // Case-insensitive account code join works in report datasets and PDF generation substitutes PHP for U+20B1
    const acctReport = buildReportDataset('account_code_accounting', {});
    const matchingRow = acctReport.rows.find((r) => String(r[0]).includes('Transfer Client Matter'));
    expect(matchingRow).toBeDefined();

    const pdfExport = await writeReportExportFile({
      reportType: 'account_code_accounting',
      format: 'pdf',
      filters: {},
      generatedBy: 'sys_reg_test',
    });
    const pdfBuffer = fs.readFileSync(path.join(REPORTS_DIR, pdfExport.fileName));
    expect(pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    try {
      // Verify /calls also resolves case-insensitive account_code_description
      const callRes = await fetch(`${baseUrl}/calls/${leg1Res.logicalCallId}`, {
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      expect(callRes.status).toBe(200);
      const callJson = (await callRes.json()) as { call: { account_code_description: string | null } };
      expect(callJson.call.account_code_description).toBe('Transfer Client Matter');

      // Clearing costCenterCode during department edit unlinks existing primary cost center
      const deptCreateRes = await fetch(`${baseUrl}/organization/departments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: siteRow.id,
          name: `Temp Dept ${uniqueSuffix}`,
          division: 'Ops',
          costCenterCode: `CC-TMP-${uniqueSuffix}`,
        }),
      });
      expect(deptCreateRes.status).toBe(201);
      const { id: tmpDeptId } = (await deptCreateRes.json()) as { id: number };

      const deptClearRes = await fetch(`${baseUrl}/organization/departments/${tmpDeptId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteId: siteRow.id,
          name: `Temp Dept ${uniqueSuffix}`,
          division: 'Ops',
          costCenterCode: '',
        }),
      });
      expect(deptClearRes.status).toBe(200);
      const linkedCcs = db.prepare('SELECT id FROM cost_centers WHERE department_id = ?').all(tmpDeptId);
      expect(linkedCcs).toHaveLength(0);

      // Cleanup temporary test rows
      db.prepare('DELETE FROM cost_centers WHERE code = ?').run(`CC-TMP-${uniqueSuffix}`);
      db.prepare('DELETE FROM departments WHERE id = ?').run(tmpDeptId);
      db.prepare('DELETE FROM alert_events WHERE logical_call_id = ?').run(leg1Res.logicalCallId);
      db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(leg1Res.logicalCallId);
      db.prepare('DELETE FROM call_legs WHERE logical_call_id = ?').run(leg1Res.logicalCallId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(leg1Res.logicalCallId);
      db.prepare('DELETE FROM account_codes WHERE id = ?').run(acId);
      db.prepare('DELETE FROM cost_centers WHERE id = ?').run(acCostCenterId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps private tie-trunk calls FREE across tariff previews, version publishes, and markup updates', async () => {
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbxRow = db.prepare('SELECT id, default_tariff_plan_id FROM pbx_systems ORDER BY id LIMIT 1').get() as {
      id: number;
      default_tariff_plan_id: number | null;
    };
    const defaultPlan = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 LIMIT 1').get() as { id: number };
    const planId = pbxRow.default_tariff_plan_id ?? defaultPlan.id;

    const privGroupId = Number(
      db
        .prepare(
          "INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type, tariff_plan_id, notes) VALUES (?, 'TIE-REG', 'Private Tie Regression', 'private', NULL, 'Private tie regression')"
        )
        .run(pbxRow.id).lastInsertRowid
    );
    const privTrunkId = Number(
      db
        .prepare(
          "INSERT INTO trunks (pbx_id, trunk_group_id, trunk_identifier, description) VALUES (?, ?, 'T099', 'Inter-Office Tie')"
        )
        .run(pbxRow.id, privGroupId).lastInsertRowid
    );

    const todayUtc = new Date();
    const todayIso = todayUtc.toISOString().slice(0, 10);
    const todayMmDd = `${todayIso.slice(5, 7)}/${todayIso.slice(8, 10)}`;

    const rawTie = encodeFixedWidthRecord('level2_207', {
      date: todayMmDd,
      start_time: '00:05:00',
      duration: '00:05:00',
      calling_party: '2001',
      time_to_answer: '002',
      called_party: 'T099',
      completion_status: 'A',
      dialed_digits: '09175550999',
      system_id: '001',
      call_identifier: 'T0990001',
    });
    const rawRecordId = Number(
      db
        .prepare(
          "INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')"
        )
        .run(pbxRow.id, rawTie, rawTie.length, `tie:${Date.now()}:${Math.random()}`).lastInsertRowid
    );

    const parsedTie = parseSmdrRecord(rawTie, 'level2_207', todayUtc);
    expect(parsedTie.ok).toBe(true);
    const correlatedTie = processAndCorrelateParsedLeg({
      rawRecordId,
      pbxId: pbxRow.id,
      siteId: siteRow.id,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      parsed: parsedTie,
    });
    expect(correlatedTie.logicalCallId).toBeGreaterThan(0);

    // Ensure initial rating marks private tie-trunk as FREE with 0 cost
    const initialCall = db
      .prepare('SELECT billing_status, base_cost_centavos, subscriber_charge_centavos, tax_centavos FROM logical_calls WHERE id = ?')
      .get(correlatedTie.logicalCallId) as {
      billing_status: string;
      base_cost_centavos: number;
      subscriber_charge_centavos: number;
      tax_centavos: number;
    };
    expect(initialCall.billing_status).toBe('FREE');
    expect(initialCall.subscriber_charge_centavos).toBe(0);

    const sysUser = db.prepare("SELECT id FROM users WHERE username = 'sec_admin' LIMIT 1").get() as { id: number } | undefined;
    const token = signToken({
      id: sysUser?.id ?? 1,
      username: 'sec_admin',
      fullName: 'Security Admin',
      email: 'admin@example.com',
      role: 'Super Administrator',
      departmentId: null,
    });

    const prevPasscode = process.env.ADMIN_PASSCODE;
    process.env.ADMIN_PASSCODE = 'Passcode!Check#2026';

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    let rawLegacyId: number | null = null;
    let legacyLogicalCallId: number | null = null;
    let legacyTrunkId: number | null = null;

    try {
      // Constant-time ADMIN_PASSCODE check accepts exact passcode and rejects mismatch
      const goodLogin = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Passcode!Check#2026' }),
      });
      expect(goodLogin.status).toBe(200);

      const badLogin = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Passcode!Check#2027' }),
      });
      expect(badLogin.status).toBe(401);

      const patternsPayload = [
        {
          rateName: 'Mobile Rate',
          callType: 'MOBILE',
          pattern: '^09',
          priority: 10,
          initialChargeCentavos: 650,
          initialIntervalSec: 60,
          subsequentChargeCentavos: 650,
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
      ];

      const baselineRes = await fetch(`${baseUrl}/tariffs/impact-preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: planId,
          effectiveFrom: todayIso,
          patterns: patternsPayload,
        }),
      });
      expect(baselineRes.status).toBe(200);
      const baselineJson = (await baselineRes.json()) as { changedCalls: number };

      // 1. Ingest a second call on unmapped trunk 'T098' first (rated as RATED MOBILE), then map 'T098' to the private tie-trunk group
      const rawLegacyTie = encodeFixedWidthRecord('level2_207', {
        date: todayMmDd,
        start_time: '00:10:00',
        duration: '00:05:00',
        calling_party: '2001',
        time_to_answer: '002',
        called_party: 'T098',
        completion_status: 'A',
        dialed_digits: '09175550998',
        system_id: '001',
        call_identifier: 'T0980001',
      });
      rawLegacyId = Number(
        db
          .prepare(
            "INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')"
          )
          .run(pbxRow.id, rawLegacyTie, rawLegacyTie.length, `tie98:${Date.now()}:${Math.random()}`).lastInsertRowid
      );
      const parsedLegacyTie = parseSmdrRecord(rawLegacyTie, 'level2_207', todayUtc);
      expect(parsedLegacyTie.ok).toBe(true);
      const correlatedLegacyTie = processAndCorrelateParsedLeg({
        rawRecordId: rawLegacyId,
        pbxId: pbxRow.id,
        siteId: siteRow.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parsedLegacyTie,
      });
      expect(correlatedLegacyTie.logicalCallId).toBeGreaterThan(0);
      legacyLogicalCallId = correlatedLegacyTie.logicalCallId;

      // Map T098 to private tie-trunk group after ingestion
      legacyTrunkId = Number(
        db
          .prepare(
            "INSERT INTO trunks (pbx_id, trunk_group_id, trunk_identifier, description) VALUES (?, ?, 'T098', 'Inter-Office Tie 98')"
          )
          .run(pbxRow.id, privGroupId).lastInsertRowid
      );

      // impact-preview must exclude both T099 and newly-mapped private T098 even though T098 still has billing_status = 'RATED'
      const previewRes = await fetch(`${baseUrl}/tariffs/impact-preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: planId,
          effectiveFrom: todayIso,
          patterns: patternsPayload,
        }),
      });
      expect(previewRes.status).toBe(200);
      const previewJson = (await previewRes.json()) as { changedCalls: number };
      expect(previewJson.changedCalls).toBe(baselineJson.changedCalls);

      // 2. Applying markup resets newly-mapped RATED MOBILE private tie-trunk T098 to FREE (0) and keeps T099 FREE (0)
      const markupRes = await fetch(`${baseUrl}/accounting/apply-markup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callType: 'MOBILE',
          newMarkupPct: 25,
        }),
      });
      expect(markupRes.status).toBe(200);

      for (const callId of [correlatedTie.logicalCallId!, legacyLogicalCallId!]) {
        const afterMarkupCall = db
          .prepare('SELECT billing_status, base_cost_centavos, subscriber_charge_centavos, tax_centavos FROM logical_calls WHERE id = ?')
          .get(callId) as {
          billing_status: string;
          base_cost_centavos: number;
          subscriber_charge_centavos: number;
          tax_centavos: number;
        };
        expect(afterMarkupCall.billing_status).toBe('FREE');
        expect(afterMarkupCall.base_cost_centavos).toBe(0);
        expect(afterMarkupCall.subscriber_charge_centavos).toBe(0);
        expect(afterMarkupCall.tax_centavos).toBe(0);
      }

      // 3. Re-mark T098 as RATED and verify publishing an in-force tariff version also enforces FREE (0) on private tie-trunks
      db.prepare(
        "UPDATE logical_calls SET billing_status = 'RATED', base_cost_centavos = 500, subscriber_charge_centavos = 550, tax_centavos = 66 WHERE id = ?"
      ).run(legacyLogicalCallId);

      const versionRes = await fetch(`${baseUrl}/tariffs/versions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: planId,
          effectiveFrom: todayIso,
          note: 'Private tie-trunk exclusion regression',
          patterns: patternsPayload,
        }),
      });
      expect(versionRes.status).toBe(201);

      for (const callId of [correlatedTie.logicalCallId!, legacyLogicalCallId!]) {
        const afterVersionCall = db
          .prepare('SELECT billing_status, base_cost_centavos, subscriber_charge_centavos, tax_centavos FROM logical_calls WHERE id = ?')
          .get(callId) as {
          billing_status: string;
          base_cost_centavos: number;
          subscriber_charge_centavos: number;
          tax_centavos: number;
        };
        expect(afterVersionCall.billing_status).toBe('FREE');
        expect(afterVersionCall.base_cost_centavos).toBe(0);
        expect(afterVersionCall.subscriber_charge_centavos).toBe(0);
        expect(afterVersionCall.tax_centavos).toBe(0);
      }
    } finally {
      if (prevPasscode === undefined) {
        delete process.env.ADMIN_PASSCODE;
      } else {
        process.env.ADMIN_PASSCODE = prevPasscode;
      }
      for (const callId of [correlatedTie.logicalCallId, legacyLogicalCallId]) {
        if (!callId) continue;
        db.prepare('DELETE FROM alert_events WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM call_legs WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      }
      if (rawLegacyId !== null) db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawLegacyId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawRecordId);
      if (legacyTrunkId !== null) db.prepare('DELETE FROM trunks WHERE id = ?').run(legacyTrunkId);
      db.prepare('DELETE FROM trunks WHERE id = ?').run(privTrunkId);
      db.prepare('UPDATE logical_calls SET trunk_group_id = NULL WHERE trunk_group_id = ?').run(privGroupId);
      db.prepare('DELETE FROM trunks WHERE trunk_group_id = ?').run(privGroupId);
      db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(privGroupId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns Inbound/Outbound/Internal directionSummary in /calls and enforces Audit Logs RBAC, other-user filtering, and CSV export', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const suffix = Date.now();
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };

    const insertTestUser = (username: string, fullName: string, role: 'Super Administrator' | 'Auditor' | 'Billing Administrator') => {
      const id = Number(
        db
          .prepare(
            'INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, ?, ?, ?, NULL, ?, 1)'
          )
          .run(username, fullName, `${username}@example.com`, role, hashPassword('AuditPass123!')).lastInsertRowid
      );
      return {
        id,
        token: signToken({
          id,
          username,
          fullName,
          email: `${username}@example.com`,
          role,
          departmentId: null,
        }),
      };
    };

    const superAdmin = insertTestUser(`audit_admin_${suffix}`, 'Primary Audit Admin', 'Super Administrator');
    const peerAdmin = insertTestUser(`audit_peer_${suffix}`, 'Peer Operator', 'Super Administrator');
    const auditor = insertTestUser(`audit_auditor_${suffix}`, 'External Auditor', 'Auditor');
    const billingUser = insertTestUser(`audit_billing_${suffix}`, 'Billing User', 'Billing Administrator');

    const insertedCallIds: number[] = [];
    const insertedAuditIds: number[] = [];

    try {
      // Insert controlled INBOUND, OUTBOUND, and INTERNAL calls with a unique search marker
      const tag = `DIRTAG${suffix}`;
      const callRows = [
        {
          dir: 'INBOUND',
          dest: 'LOCAL',
          outcome: 'ANSWERED',
          dur: 90,
          base: 0,
          charge: 0,
          calling: '09171112222',
          called: '2101',
        },
        {
          dir: 'OUTBOUND',
          dest: 'MOBILE',
          outcome: 'ANSWERED',
          dur: 120,
          base: 650,
          charge: 780,
          calling: '2101',
          called: '09173334444',
        },
        {
          dir: 'INTERNAL',
          dest: 'PRIVATE_NETWORK',
          outcome: 'UNANSWERED',
          dur: 15,
          base: 0,
          charge: 0,
          calling: '2101',
          called: '2102',
        },
      ];

      for (let i = 0; i < callRows.length; i++) {
        const r = callRows[i];
        const ins = db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, started_at, ended_at,
              total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
              billing_status, calling_party, called_party, dialed_digits, normalized_number,
              base_cost_centavos, subscriber_charge_centavos, tax_centavos, call_identifier
            ) VALUES (?, ?, ?, '2026-12-10T10:00:00Z', '2026-12-10T10:02:00Z', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
          )
          .run(
            `dir-test-${suffix}-${i}`,
            pbxRow.id,
            siteRow.id,
            r.dur,
            r.dur,
            r.dir,
            r.dest,
            r.outcome,
            r.charge > 0 ? 'RATED' : 'FREE',
            r.calling,
            r.called,
            r.called,
            r.called,
            r.base,
            r.charge,
            `${tag}-${i}`
          );
        insertedCallIds.push(Number(ins.lastInsertRowid));
      }

      // 1. Call Records directionSummary aggregates INBOUND, OUTBOUND, INTERNAL across active filters
      const callsRes = await fetch(`${baseUrl}/calls?search=${encodeURIComponent(tag)}&direction=OUTBOUND`, {
        headers: { Authorization: `Bearer ${superAdmin.token}` },
      });
      expect(callsRes.status).toBe(200);
      const callsJson = (await callsRes.json()) as {
        total: number;
        items: Array<{ direction: string }>;
        directionCounts: { ALL: number; OUTBOUND: number; INBOUND: number; INTERNAL: number };
        directionSummary: {
          ALL: { count: number; answeredCount: number; durationSec: number; subscriberChargeCentavos: number };
          INBOUND: { count: number; answeredCount: number; durationSec: number; subscriberChargeCentavos: number };
          OUTBOUND: { count: number; answeredCount: number; durationSec: number; baseCostCentavos: number; subscriberChargeCentavos: number };
          INTERNAL: { count: number; answeredCount: number; durationSec: number; subscriberChargeCentavos: number };
        };
      };
      expect(callsJson.total).toBe(1);
      expect(callsJson.items.every((c) => c.direction === 'OUTBOUND')).toBe(true);
      expect(callsJson.directionSummary.ALL.count).toBe(3);
      expect(callsJson.directionSummary.ALL.answeredCount).toBe(2);
      expect(callsJson.directionSummary.ALL.durationSec).toBe(225);
      expect(callsJson.directionSummary.INBOUND.count).toBe(1);
      expect(callsJson.directionSummary.INBOUND.durationSec).toBe(90);
      expect(callsJson.directionSummary.OUTBOUND.count).toBe(1);
      expect(callsJson.directionSummary.OUTBOUND.baseCostCentavos).toBe(650);
      expect(callsJson.directionSummary.OUTBOUND.subscriberChargeCentavos).toBe(780);
      expect(callsJson.directionSummary.INTERNAL.count).toBe(1);
      expect(callsJson.directionSummary.INTERNAL.answeredCount).toBe(0);
      expect(callsJson.directionSummary.INTERNAL.durationSec).toBe(15);

      const badDirRes = await fetch(`${baseUrl}/calls?direction=INVALID_DIR`, {
        headers: { Authorization: `Bearer ${superAdmin.token}` },
      });
      expect(badDirRes.status).toBe(400);

      // 2. Audit Logs RBAC enforcement
      const billingAuditRes = await fetch(`${baseUrl}/audit-logs`, {
        headers: { Authorization: `Bearer ${billingUser.token}` },
      });
      expect(billingAuditRes.status).toBe(403);

      const auditorRes = await fetch(`${baseUrl}/audit-logs`, {
        headers: { Authorization: `Bearer ${auditor.token}` },
      });
      expect(auditorRes.status).toBe(200);

      // 3. Seed audit entries from superAdmin & peerAdmin (including LOGIN and formula-prefixed detail for export test)
      const insAudit = db.prepare(
        "INSERT INTO audit_logs (username, action, entity_type, entity_id, details, created_at) VALUES (?, ?, ?, ?, ?, '2026-12-10 08:15:00')"
      );
      insertedAuditIds.push(
        Number(insAudit.run(`audit_admin_${suffix}`, 'LOGIN', 'session', String(superAdmin.id), `Self sign-in ${suffix}`).lastInsertRowid),
        Number(insAudit.run(`audit_admin_${suffix}`, 'UPDATE_ENTERPRISE', 'enterprises', '1', `Self config change ${suffix}`).lastInsertRowid),
        Number(insAudit.run(`audit_peer_${suffix}`, 'LOGIN', 'session', String(peerAdmin.id), `Peer sign-in ${suffix}`).lastInsertRowid),
        Number(insAudit.run(`audit_peer_${suffix}`, 'CREATE_TARIFF_PLAN', 'tariff_plans', '99', `=SUM(1,2) Peer tariff change ${suffix}`).lastInsertRowid)
      );

      // scope=others returns only peerAdmin rows (none from superAdmin)
      const othersRes = await fetch(
        `${baseUrl}/audit-logs?scope=others&search=${encodeURIComponent(String(suffix))}&startDate=2026-12-10&endDate=2026-12-10`,
        { headers: { Authorization: `Bearer ${superAdmin.token}` } }
      );
      expect(othersRes.status).toBe(200);
      const othersJson = (await othersRes.json()) as {
        total: number;
        currentUsername: string;
        items: Array<{ username: string; actor_full_name: string | null; is_other_user: boolean; action: string }>;
        summary: { totalEvents: number; otherUsersEvents: number; changeEvents: number; otherUsersChangeEvents: number };
      };
      expect(othersJson.currentUsername).toBe(`audit_admin_${suffix}`);
      expect(othersJson.total).toBe(2);
      expect(othersJson.items.every((item) => item.username === `audit_peer_${suffix}` && item.is_other_user)).toBe(true);
      expect(othersJson.items[0].actor_full_name).toBe('Peer Operator');
      expect(othersJson.summary.totalEvents).toBe(4);
      expect(othersJson.summary.otherUsersEvents).toBe(2);
      expect(othersJson.summary.changeEvents).toBe(2);
      expect(othersJson.summary.otherUsersChangeEvents).toBe(1);

      // excludeLogins + category=tariffs isolates only the tariff change by peerAdmin
      const changesOnlyRes = await fetch(
        `${baseUrl}/audit-logs?scope=others&excludeLogins=1&category=tariffs&search=${encodeURIComponent(String(suffix))}`,
        { headers: { Authorization: `Bearer ${superAdmin.token}` } }
      );
      expect(changesOnlyRes.status).toBe(200);
      const changesOnlyJson = (await changesOnlyRes.json()) as {
        total: number;
        items: Array<{ action: string }>;
      };
      expect(changesOnlyJson.total).toBe(1);
      expect(changesOnlyJson.items[0].action).toBe('CREATE_TARIFF_PLAN');

      // Invalid audit filter values reject with 400
      const badScopeRes = await fetch(`${baseUrl}/audit-logs?scope=unknown`, {
        headers: { Authorization: `Bearer ${superAdmin.token}` },
      });
      expect(badScopeRes.status).toBe(400);

      const badDateAuditRes = await fetch(`${baseUrl}/audit-logs?startDate=2026-02-30`, {
        headers: { Authorization: `Bearer ${superAdmin.token}` },
      });
      expect(badDateAuditRes.status).toBe(400);

      // Export CSV neutralizes leading '=' formulas and writes an EXPORT_AUDIT_LOGS entry
      const exportRes = await fetch(
        `${baseUrl}/audit-logs/export?scope=others&excludeLogins=1&search=${encodeURIComponent(String(suffix))}`,
        { headers: { Authorization: `Bearer ${superAdmin.token}` } }
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('content-type')).toContain('text/csv');
      const csvText = await exportRes.text();
      expect(csvText).toContain('CREATE_TARIFF_PLAN');
      expect(csvText).toContain(`'=SUM(1,2) Peer tariff change ${suffix}`);

      const exportLogged = db
        .prepare("SELECT id FROM audit_logs WHERE username = ? AND action = 'EXPORT_AUDIT_LOGS' ORDER BY id DESC LIMIT 1")
        .get(`audit_admin_${suffix}`) as { id: number } | undefined;
      expect(exportLogged?.id).toBeGreaterThan(0);
      if (exportLogged) insertedAuditIds.push(exportLogged.id);
    } finally {
      for (const id of insertedAuditIds) {
        db.prepare('DELETE FROM audit_logs WHERE id = ?').run(id);
      }
      for (const id of insertedCallIds) {
        db.prepare('DELETE FROM logical_calls WHERE id = ?').run(id);
      }
      for (const u of [superAdmin.id, peerAdmin.id, auditor.id, billingUser.id]) {
        db.prepare('DELETE FROM users WHERE id = ?').run(u);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Production Hardening Regressions (Dashboard Scoping, Locked Periods, Free Transfer Correlation)', () => {
  it('scopes dashboard summary controllers, quarantine, and alerts by siteId and department RBAC', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const primarySite = db.prepare('SELECT id, enterprise_id FROM sites ORDER BY id ASC LIMIT 1').get() as {
      id: number;
      enterprise_id: number;
    };
    const primaryPbx = db.prepare('SELECT id FROM pbx_systems WHERE site_id = ? ORDER BY id ASC LIMIT 1').get(primarySite.id) as {
      id: number;
    };

    const site2Id = Number(
      db
        .prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code) VALUES (?, ?, ?, '032')")
        .run(primarySite.enterprise_id, `Branch ${suffix}`, `BR-${suffix}`).lastInsertRowid
    );
    const pbx2Id = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, status) VALUES (?, ?, '10.99.0.10', 1752, '099', 'auto', 'idle')")
        .run(site2Id, `MiVB-Branch-${suffix}`).lastInsertRowid
    );
    const deptAId = Number(
      db
        .prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Operations')")
        .run(primarySite.id, `Sales-${suffix}`).lastInsertRowid
    );
    const deptBId = Number(
      db
        .prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Finance')")
        .run(primarySite.id, `Finance-${suffix}`).lastInsertRowid
    );

    const adminId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Dash Admin', ?, 'Super Administrator', NULL, ?, 1)")
        .run(`dash_admin_${suffix}`, `dash_admin_${suffix}@example.com`, hashPassword('DashPass123!')).lastInsertRowid
    );
    const mgrId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Sales Manager', ?, 'Department Manager', ?, ?, 1)")
        .run(`dash_mgr_${suffix}`, `dash_mgr_${suffix}@example.com`, deptAId, hashPassword('DashPass123!')).lastInsertRowid
    );
    const orphanEmpId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Unlinked Employee', ?, 'Employee', NULL, ?, 1)")
        .run(`dash_emp_${suffix}`, `dash_emp_${suffix}@example.com`, hashPassword('DashPass123!')).lastInsertRowid
    );

    const adminToken = signToken({
      id: adminId,
      username: `dash_admin_${suffix}`,
      fullName: 'Dash Admin',
      email: `dash_admin_${suffix}@example.com`,
      role: 'Super Administrator',
      departmentId: null,
    });
    const mgrToken = signToken({
      id: mgrId,
      username: `dash_mgr_${suffix}`,
      fullName: 'Sales Manager',
      email: `dash_mgr_${suffix}@example.com`,
      role: 'Department Manager',
      departmentId: deptAId,
    });
    const orphanEmpToken = signToken({
      id: orphanEmpId,
      username: `dash_emp_${suffix}`,
      fullName: 'Unlinked Employee',
      email: `dash_emp_${suffix}@example.com`,
      role: 'Employee',
      departmentId: null,
    });

    const createdRawIds: number[] = [];
    const createdErrIds: number[] = [];
    const createdCallIds: number[] = [];
    const createdAlertIds: number[] = [];

    try {
      const rawSite2Id = Number(
        db
          .prepare("INSERT INTO raw_smdr_records (pbx_id, raw_text, record_length, parse_status) VALUES (?, 'BAD_LINE', 8, 'error')")
          .run(pbx2Id).lastInsertRowid
      );
      createdRawIds.push(rawSite2Id);
      createdErrIds.push(
        Number(
          db
            .prepare("INSERT INTO smdr_parse_errors (raw_record_id, pbx_id, error_code, error_message, raw_text, record_length, resolved) VALUES (?, ?, 'UNKNOWN_FORMAT_LENGTH', 'bad', 'BAD_LINE', 8, 0)")
            .run(rawSite2Id, pbx2Id).lastInsertRowid
        )
      );

      const callAId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, department_id, started_at, ended_at,
              total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
              billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
            ) VALUES (?, ?, ?, ?, '2026-12-10T11:00:00Z', '2026-12-10T11:01:00Z', 60, 60, 'OUTBOUND', 'IDD', 'ANSWERED', 'RATED', '2101', '0012125550100', 2000, 2300, 276)`
          )
          .run(`dash-call-a-${suffix}`, primaryPbx.id, primarySite.id, deptAId).lastInsertRowid
      );
      const callBId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, department_id, started_at, ended_at,
              total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
              billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
            ) VALUES (?, ?, ?, ?, '2026-12-10T11:05:00Z', '2026-12-10T11:06:00Z', 60, 60, 'OUTBOUND', 'IDD', 'ANSWERED', 'RATED', '2102', '0012125550101', 2000, 2300, 276)`
          )
          .run(`dash-call-b-${suffix}`, primaryPbx.id, primarySite.id, deptBId).lastInsertRowid
      );
      const callSite2Id = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, started_at, ended_at,
              total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
              billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
            ) VALUES (?, ?, ?, '2026-12-10T11:10:00Z', '2026-12-10T11:11:00Z', 60, 60, 'OUTBOUND', 'IDD', 'ANSWERED', 'RATED', '3101', '0012125550102', 2000, 2300, 276)`
          )
          .run(`dash-call-s2-${suffix}`, pbx2Id, site2Id).lastInsertRowid
      );
      createdCallIds.push(callAId, callBId, callSite2Id);

      createdAlertIds.push(
        Number(
          db
            .prepare("INSERT INTO alert_events (pbx_id, logical_call_id, severity, title, details, acknowledged) VALUES (?, ?, 'warning', 'Alert A', 'Dept A alert', 0)")
            .run(primaryPbx.id, callAId).lastInsertRowid
        ),
        Number(
          db
            .prepare("INSERT INTO alert_events (pbx_id, logical_call_id, severity, title, details, acknowledged) VALUES (?, ?, 'warning', 'Alert B', 'Dept B alert', 0)")
            .run(primaryPbx.id, callBId).lastInsertRowid
        ),
        Number(
          db
            .prepare("INSERT INTO alert_events (pbx_id, logical_call_id, severity, title, details, acknowledged) VALUES (?, ?, 'critical', 'Alert S2', 'Site 2 alert', 0)")
            .run(pbx2Id, callSite2Id).lastInsertRowid
        )
      );

      // Admin filtering to site2 sees only site2 controller, 1 site2 quarantine item, 1 site2 alert
      const s2Res = await fetch(`${baseUrl}/dashboard/summary?siteId=${site2Id}&startDate=2026-12-10&endDate=2026-12-10`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(s2Res.status).toBe(200);
      const s2Json = (await s2Res.json()) as {
        controllers: Array<{ id: number }>;
        openQuarantine: number;
        openAlerts: number;
        kpis: { totalCalls: number; answeredCalls: number; asrPct: number; avgCallCostCentavos: number };
        byDay: Array<{ date: string; baselineCentavos?: number }>;
        keyMetrics: {
          answeredCalls: number;
          asrPct: number;
          avgCallCostCentavos: number;
          sparklines: { labels: string[]; calls: number[]; answered: number[]; asr: number[]; avgCostCentavos: number[]; chargeCentavos: number[] };
        };
        health: { scorePct: number; statusLabel: string; connectedCount: number; enabledCount: number };
        monthlyTrend: Array<{ month: string; label: string; activeExtensions: number; calls: number }>;
        recentFeed: Array<{ id: number; direction: string }>;
      };
      expect(s2Json.controllers.map((c) => c.id)).toEqual([pbx2Id]);
      expect(s2Json.openQuarantine).toBe(1);
      expect(s2Json.openAlerts).toBe(1);
      expect(s2Json.kpis.totalCalls).toBe(1);
      expect(typeof s2Json.kpis.answeredCalls).toBe('number');
      expect(typeof s2Json.kpis.asrPct).toBe('number');
      expect(Array.isArray(s2Json.byDay)).toBe(true);
      expect(s2Json.byDay.length).toBeGreaterThanOrEqual(1);
      expect(typeof s2Json.byDay[0].baselineCentavos).toBe('number');
      expect(Array.isArray(s2Json.keyMetrics.sparklines.calls)).toBe(true);
      expect(typeof s2Json.health.scorePct).toBe('number');
      expect(['Normal', 'Attention', 'Degraded']).toContain(s2Json.health.statusLabel);
      expect(Array.isArray(s2Json.monthlyTrend)).toBe(true);
      expect(Array.isArray(s2Json.recentFeed)).toBe(true);
      expect(s2Json.recentFeed.length).toBe(1);

      // Department Manager (Dept A) only sees alerts matching Dept A calls (neither Dept B nor Site 2)
      const mgrDashRes = await fetch(`${baseUrl}/dashboard/summary?startDate=2026-12-10&endDate=2026-12-10`, {
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      expect(mgrDashRes.status).toBe(200);
      const mgrDashJson = (await mgrDashRes.json()) as { openAlerts: number };
      expect(mgrDashJson.openAlerts).toBe(1);

      // Unlinked Employee fails closed to 0 alerts
      const empDashRes = await fetch(`${baseUrl}/dashboard/summary?startDate=2026-12-10&endDate=2026-12-10`, {
        headers: { Authorization: `Bearer ${orphanEmpToken}` },
      });
      expect(empDashRes.status).toBe(200);
      const empDashJson = (await empDashRes.json()) as { openAlerts: number };
      expect(empDashJson.openAlerts).toBe(0);
    } finally {
      for (const id of createdAlertIds) db.prepare('DELETE FROM alert_events WHERE id = ?').run(id);
      for (const id of createdCallIds) db.prepare('DELETE FROM logical_calls WHERE id = ?').run(id);
      for (const id of createdErrIds) db.prepare('DELETE FROM smdr_parse_errors WHERE id = ?').run(id);
      for (const id of createdRawIds) db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(id);
      for (const id of [adminId, mgrId, orphanEmpId]) db.prepare('DELETE FROM users WHERE id = ?').run(id);
      for (const id of [deptAId, deptBId]) db.prepare('DELETE FROM departments WHERE id = ?').run(id);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbx2Id);
      db.prepare('DELETE FROM sites WHERE id = ?').run(site2Id);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('links historical calls when creating/locking a billing period and blocks re-rating inside locked dates', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };

    const billingAdminId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Lock Billing Admin', ?, 'Billing Administrator', NULL, ?, 1)")
        .run(`lock_bill_${suffix}`, `lock_bill_${suffix}@example.com`, hashPassword('LockPass123!')).lastInsertRowid
    );
    const token = signToken({
      id: billingAdminId,
      username: `lock_bill_${suffix}`,
      fullName: 'Lock Billing Admin',
      email: `lock_bill_${suffix}@example.com`,
      role: 'Billing Administrator',
      departmentId: null,
    });

    // Use a distant future month unlikely to collide with existing periods
    const periodCode = '2098-07';
    let periodId: number | null = null;
    let callId: number | null = null;

    try {
      db.prepare('DELETE FROM billing_periods WHERE period_code = ?').run(periodCode);

      // Historical/backfilled unlinked call in July 2098 (billing_period_id IS NULL)
      callId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, billing_period_id, started_at, ended_at,
              total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
              billing_status, calling_party, called_party, dialed_digits, normalized_number,
              base_cost_centavos, subscriber_charge_centavos, tax_centavos
            ) VALUES (?, ?, ?, NULL, '2098-07-15T10:00:00Z', '2098-07-15T10:02:00Z', 120, 120, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2001', '09175550199', '09175550199', '09175550199', 1300, 1495, 179)`
          )
          .run(`lock-call-${suffix}`, pbxRow.id, siteRow.id).lastInsertRowid
      );

      const createPeriodRes = await fetch(`${baseUrl}/accounting/periods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ periodCode }),
      });
      expect(createPeriodRes.status).toBe(201);
      const createPeriodJson = (await createPeriodRes.json()) as { id: number };
      periodId = createPeriodJson.id;

      const linkedAfterCreate = db.prepare('SELECT billing_period_id FROM logical_calls WHERE id = ?').get(callId) as {
        billing_period_id: number | null;
      };
      expect(linkedAfterCreate.billing_period_id).toBe(periodId);

      // Even if a second call was inserted with billing_period_id = NULL before lock, lock links it too
      db.prepare('UPDATE logical_calls SET billing_period_id = NULL WHERE id = ?').run(callId);

      const lockRes = await fetch(`${baseUrl}/accounting/periods/${periodId}/lock`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(lockRes.status).toBe(200);

      const linkedAfterLock = db.prepare('SELECT billing_period_id FROM logical_calls WHERE id = ?').get(callId) as {
        billing_period_id: number | null;
      };
      expect(linkedAfterLock.billing_period_id).toBe(periodId);

      // Force billing_period_id back to NULL to verify date-range locked guard inside /rating/rerate
      db.prepare('UPDATE logical_calls SET billing_period_id = NULL WHERE id = ?').run(callId);

      const rerateRes = await fetch(`${baseUrl}/rating/rerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ callIds: [callId] }),
      });
      expect(rerateRes.status).toBe(200);
      const rerateJson = (await rerateRes.json()) as { rerated: number };
      expect(rerateJson.rerated).toBe(0);

      const untouched = db
        .prepare('SELECT base_cost_centavos, subscriber_charge_centavos FROM logical_calls WHERE id = ?')
        .get(callId) as { base_cost_centavos: number; subscriber_charge_centavos: number };
      expect(untouched.base_cost_centavos).toBe(1300);
      expect(untouched.subscriber_charge_centavos).toBe(1495);
    } finally {
      if (callId) {
        db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      }
      if (periodId) db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      db.prepare('DELETE FROM users WHERE id = ?').run(billingAdminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('upgrades INTERNAL setup legs to OUTBOUND FREE/LOCAL metadata when bridged onto a free external leg', () => {
    initSchema();
    seedInitialData();

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxRow = db.prepare('SELECT id FROM pbx_systems WHERE site_id = ? ORDER BY id ASC LIMIT 1').get(siteRow.id) as { id: number };
    const callIdTag1 = `F${String(suffix).slice(-7)}`;
    const callIdTag2 = `G${String(suffix).slice(-7)}`;

    const rawLeg1 = encodeFixedWidthRecord('level2_207', {
      long_call_flag: ' ',
      date: '12/10',
      start_time: '09:10:00',
      duration: '00:00:12',
      calling_party: '2001',
      time_to_answer: '002',
      called_party: '2002',
      completion_status: 'A',
      dialed_digits: '2002',
      call_identifier: callIdTag1,
      associated_call_id: '',
    });
    const rawLeg2 = encodeFixedWidthRecord('level2_207', {
      long_call_flag: ' ',
      date: '12/10',
      start_time: '09:10:12',
      duration: '00:03:00',
      calling_party: '2002',
      time_to_answer: '004',
      called_party: 'T001',
      completion_status: 'A',
      transfer_flag: 'T',
      dialed_digits: '0282446888',
      call_identifier: callIdTag2,
      associated_call_id: callIdTag1,
    });

    const parsed1 = parseSmdrRecord(rawLeg1, 'level2_207', new Date('2026-12-10T12:00:00Z'));
    const parsed2 = parseSmdrRecord(rawLeg2, 'level2_207', new Date('2026-12-10T12:00:00Z'));
    expect(parsed1.ok).toBe(true);
    expect(parsed2.ok).toBe(true);

    const rawId1 = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, raw_text, record_length, detected_profile, parse_status) VALUES (?, ?, ?, 'level2_207', 'parsed')")
        .run(pbxRow.id, rawLeg1, rawLeg1.length).lastInsertRowid
    );
    const rawId2 = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, raw_text, record_length, detected_profile, parse_status) VALUES (?, ?, ?, 'level2_207', 'parsed')")
        .run(pbxRow.id, rawLeg2, rawLeg2.length).lastInsertRowid
    );

    let logicalCallId = 0;
    try {
      const res1 = processAndCorrelateParsedLeg({
        pbxId: pbxRow.id,
        siteId: siteRow.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        rawRecordId: rawId1,
        parsed: parsed1,
      });
      expect(res1.logicalCallId).not.toBeNull();
      logicalCallId = res1.logicalCallId!;

      const res2 = processAndCorrelateParsedLeg({
        pbxId: pbxRow.id,
        siteId: siteRow.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        rawRecordId: rawId2,
        parsed: parsed2,
      });
      expect(res2.logicalCallId).toBe(logicalCallId);

      const merged = db
        .prepare(
          'SELECT direction, destination_type, outcome, billing_status, leg_count, total_duration_sec, normalized_number FROM logical_calls WHERE id = ?'
        )
        .get(logicalCallId) as {
        direction: string;
        destination_type: string;
        outcome: string;
        billing_status: string;
        leg_count: number;
        total_duration_sec: number;
        normalized_number: string | null;
      };

      expect(merged.leg_count).toBe(2);
      expect(merged.total_duration_sec).toBe(192);
      expect(merged.direction).toBe('OUTBOUND');
      expect(merged.destination_type).toBe('LOCAL');
      expect(merged.outcome).toBe('ANSWERED');
      expect(merged.billing_status).toBe('FREE');
      expect(merged.normalized_number).toBe('0282446888');
    } finally {
      if (logicalCallId) {
        db.prepare('DELETE FROM alert_events WHERE logical_call_id = ?').run(logicalCallId);
        db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(logicalCallId);
        db.prepare('DELETE FROM call_legs WHERE logical_call_id = ?').run(logicalCallId);
        db.prepare('DELETE FROM logical_calls WHERE id = ?').run(logicalCallId);
      }
      db.prepare('DELETE FROM raw_smdr_records WHERE id IN (?, ?)').run(rawId1, rawId2);
    }
  });

  it('persists authenticated sessions across reloads via HttpOnly cookies with iframe/CSRF safeguards and clears them on logout', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;
    const localOrigin = `http://127.0.0.1:${address.port}`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const username = `cookie_admin_${suffix}`;
    const userId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Cookie Admin', ?, 'Super Administrator', NULL, ?, 1)")
        .run(username, `${username}@example.com`, hashPassword('CookiePass123!')).lastInsertRowid
    );

    try {
      // 1. Standard HTTP LAN login issues HttpOnly; SameSite=Lax cookie
      const loginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'CookiePass123!' }),
      });
      expect(loginRes.status).toBe(200);
      const httpSetCookie = loginRes.headers.get('set-cookie') || '';
      expect(httpSetCookie).toContain('smdr_session=');
      expect(httpSetCookie).toContain('HttpOnly');
      expect(httpSetCookie).toContain('SameSite=Lax');

      const cookiePair = httpSetCookie.split(';')[0];
      expect(cookiePair.startsWith('smdr_session=')).toBe(true);

      // 2. HTTPS / proxied iframe login issues HttpOnly; Secure; SameSite=None; Partitioned
      const httpsLoginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'ais-preview.example.test',
        },
        body: JSON.stringify({ username, password: 'CookiePass123!' }),
      });
      expect(httpsLoginRes.status).toBe(200);
      const httpsSetCookie = httpsLoginRes.headers.get('set-cookie') || '';
      expect(httpsSetCookie).toContain('HttpOnly');
      expect(httpsSetCookie).toContain('Secure');
      expect(httpsSetCookie).toContain('SameSite=None');
      expect(httpsSetCookie).toContain('Partitioned');

      // 3. Reload restore: GET /auth/me succeeds with ONLY the cookie (no Bearer header)
      const meRes = await fetch(`${baseUrl}/auth/me`, {
        headers: { Cookie: cookiePair },
      });
      expect(meRes.status).toBe(200);
      const meJson = (await meRes.json()) as { user: { id: number; username: string } };
      expect(meJson.user.id).toBe(userId);
      expect(meJson.user.username).toBe(username);

      // 4. Cookie-authenticated mutation blocks mismatched cross-site Origin (403) and requires X-Requested-With if Origin absent
      const evilOriginRes = await fetch(`${baseUrl}/system/theme`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: 'https://evil-attacker.example.com',
          'X-Requested-With': 'SMDR-Insight',
        },
        body: JSON.stringify({ designStyle: 'glass' }),
      });
      expect(evilOriginRes.status).toBe(403);

      const missingHeaderRes = await fetch(`${baseUrl}/system/theme`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
        },
        body: JSON.stringify({ designStyle: 'glass' }),
      });
      expect(missingHeaderRes.status).toBe(403);

      const sameOriginRes = await fetch(`${baseUrl}/system/theme`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: localOrigin,
          'X-Requested-With': 'SMDR-Insight',
        },
        body: JSON.stringify({ designStyle: 'glass' }),
      });
      expect(sameOriginRes.status).toBe(200);

      // 5. Logout rejects cross-origin CSRF, and on valid same-origin clears cookie + logs LOGOUT
      const evilLogoutRes = await fetch(`${baseUrl}/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: 'https://evil-attacker.example.com',
        },
      });
      expect(evilLogoutRes.status).toBe(403);

      const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: localOrigin,
          'X-Requested-With': 'SMDR-Insight',
        },
      });
      expect(logoutRes.status).toBe(200);
      const clearedCookie = logoutRes.headers.get('set-cookie') || '';
      expect(clearedCookie).toContain('smdr_session=;');
      expect(clearedCookie).toContain('Max-Age=0');

      const logoutAudit = db
        .prepare("SELECT id FROM audit_logs WHERE username = ? AND action = 'LOGOUT' ORDER BY id DESC LIMIT 1")
        .get(username) as { id: number } | undefined;
      expect(logoutAudit?.id).toBeGreaterThan(0);
    } finally {
      db.prepare('DELETE FROM audit_logs WHERE username = ?').run(username);
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('supports self-service password change and Super Admin password reset with immediate token_version revocation', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const superUsername = `pw_super_${suffix}`;
    const sysUsername = `pw_sys_${suffix}`;
    const viewerUsername = `pw_viewer_${suffix}`;

    const superId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'PW Super', ?, 'Super Administrator', NULL, ?, 1)")
        .run(superUsername, `${superUsername}@example.com`, hashPassword('SuperPass123!')).lastInsertRowid
    );
    const sysId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'PW Sys', ?, 'System Administrator', NULL, ?, 1)")
        .run(sysUsername, `${sysUsername}@example.com`, hashPassword('SysPass123!')).lastInsertRowid
    );
    const viewerId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'PW Viewer', ?, 'Report Viewer', NULL, ?, 1)")
        .run(viewerUsername, `${viewerUsername}@example.com`, hashPassword('ViewerOld123!')).lastInsertRowid
    );

    try {
      // 1. Viewer logs in on two sessions (token A and token B)
      const loginA = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: viewerUsername, password: 'ViewerOld123!' }),
      });
      expect(loginA.status).toBe(200);
      const tokenA = ((await loginA.json()) as { token: string }).token;

      const loginB = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: viewerUsername, password: 'ViewerOld123!' }),
      });
      expect(loginB.status).toBe(200);
      const tokenB = ((await loginB.json()) as { token: string }).token;

      // Reject wrong current password & identical password & short password
      const badCurrentRes = await fetch(`${baseUrl}/auth/password`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'WrongPassword!', newPassword: 'ViewerNew123!' }),
      });
      expect(badCurrentRes.status).toBe(400);

      const samePwRes = await fetch(`${baseUrl}/auth/password`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'ViewerOld123!', newPassword: 'ViewerOld123!' }),
      });
      expect(samePwRes.status).toBe(400);

      const shortPwRes = await fetch(`${baseUrl}/auth/password`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'ViewerOld123!', newPassword: 'short' }),
      });
      expect(shortPwRes.status).toBe(400);

      // Self-service password change succeeds, issues refreshed token + cookie, revokes older token B
      const changeRes = await fetch(`${baseUrl}/auth/password`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: 'ViewerOld123!', newPassword: 'ViewerNew123!' }),
      });
      expect(changeRes.status).toBe(200);
      const changeJson = (await changeRes.json()) as { ok: boolean; token: string };
      expect(changeJson.ok).toBe(true);
      expect(changeJson.token).toBeTruthy();
      expect(changeRes.headers.get('set-cookie') || '').toContain('smdr_session=');

      const oldTokenMeRes = await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(oldTokenMeRes.status).toBe(401);

      const newTokenMeRes = await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: `Bearer ${changeJson.token}` },
      });
      expect(newTokenMeRes.status).toBe(200);

      // Old password rejected, new password accepted
      const oldPwLogin = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: viewerUsername, password: 'ViewerOld123!' }),
      });
      expect(oldPwLogin.status).toBe(401);

      const newPwLogin = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: viewerUsername, password: 'ViewerNew123!' }),
      });
      expect(newPwLogin.status).toBe(200);

      // 2. Admin reset password: non-Super Admin rejected (403); Super Admin succeeds and revokes prior tokens
      const sysToken = signToken({
        id: sysId,
        username: sysUsername,
        fullName: 'PW Sys',
        email: `${sysUsername}@example.com`,
        role: 'System Administrator',
        departmentId: null,
      });
      const forbiddenResetRes = await fetch(`${baseUrl}/admin/users/${viewerId}/reset-password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword: 'AdminReset999!' }),
      });
      expect(forbiddenResetRes.status).toBe(403);

      const superToken = signToken({
        id: superId,
        username: superUsername,
        fullName: 'PW Super',
        email: `${superUsername}@example.com`,
        role: 'Super Administrator',
        departmentId: null,
      });
      const adminResetRes = await fetch(`${baseUrl}/admin/users/${viewerId}/reset-password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword: 'AdminReset999!' }),
      });
      expect(adminResetRes.status).toBe(200);

      // Viewer's previous token from self-service change is now revoked
      const revokedAfterReset = await fetch(`${baseUrl}/auth/me`, {
        headers: { Authorization: `Bearer ${changeJson.token}` },
      });
      expect(revokedAfterReset.status).toBe(401);

      // Viewer can sign in with admin-reset password
      const resetLoginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: viewerUsername, password: 'AdminReset999!' }),
      });
      expect(resetLoginRes.status).toBe(200);

      // Audit logs captured both events
      const ownAudit = db
        .prepare("SELECT id FROM audit_logs WHERE username = ? AND action = 'CHANGE_OWN_PASSWORD' LIMIT 1")
        .get(viewerUsername) as { id: number } | undefined;
      expect(ownAudit?.id).toBeGreaterThan(0);

      const resetAudit = db
        .prepare("SELECT id FROM audit_logs WHERE username = ? AND action = 'RESET_USER_PASSWORD' LIMIT 1")
        .get(superUsername) as { id: number } | undefined;
      expect(resetAudit?.id).toBeGreaterThan(0);
    } finally {
      db.prepare('DELETE FROM audit_logs WHERE username IN (?, ?, ?)').run(superUsername, sysUsername, viewerUsername);
      db.prepare('DELETE FROM users WHERE id IN (?, ?, ?)').run(superId, sysId, viewerId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('previews, executes, and archives automated data retention safely while protecting open billing periods', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const sysUser = `ret_sys_${suffix}`;
    const auditorUser = `ret_aud_${suffix}`;
    const viewerUser = `ret_view_${suffix}`;

    const sysId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Ret Sys', ?, 'System Administrator', NULL, ?, 1)")
        .run(sysUser, `${sysUser}@example.com`, hashPassword('RetPass123!')).lastInsertRowid
    );
    const auditorId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Ret Aud', ?, 'Auditor', NULL, ?, 1)")
        .run(auditorUser, `${auditorUser}@example.com`, hashPassword('RetPass123!')).lastInsertRowid
    );
    const viewerId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Ret View', ?, 'Report Viewer', NULL, ?, 1)")
        .run(viewerUser, `${viewerUser}@example.com`, hashPassword('RetPass123!')).lastInsertRowid
    );

    const sysToken = signToken({
      id: sysId,
      username: sysUser,
      fullName: 'Ret Sys',
      email: `${sysUser}@example.com`,
      role: 'System Administrator',
      departmentId: null,
    });
    const auditorToken = signToken({
      id: auditorId,
      username: auditorUser,
      fullName: 'Ret Aud',
      email: `${auditorUser}@example.com`,
      role: 'Auditor',
      departmentId: null,
    });
    const viewerToken = signToken({
      id: viewerId,
      username: viewerUser,
      fullName: 'Ret View',
      email: `${viewerUser}@example.com`,
      role: 'Report Viewer',
      departmentId: null,
    });

    const pbxRow = db.prepare('SELECT id, site_id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as {
      id: number;
      site_id: number;
    };

    const lockedPeriodCode = `2019-01-${suffix.slice(-4)}`;
    const openPeriodCode = `2019-02-${suffix.slice(-4)}`;
    const lockedPeriodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES (?, '2019-01-01', '2019-01-31', 'locked', '2019-02-01 00:00:00', 'test')"
        )
        .run(lockedPeriodCode).lastInsertRowid
    );
    const openPeriodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, '2019-02-01', '2019-02-28', 'open')"
        )
        .run(openPeriodCode).lastInsertRowid
    );

    const oldRawId = Number(
      db
        .prepare(
          "INSERT INTO raw_smdr_records (pbx_id, source_type, source_checksum, raw_text, record_length, detected_profile, received_at, parse_status) VALUES (?, 'import', ?, 'OLD-SMDR-RETENTION-LINE', 23, 'standard_90', '2019-01-10 08:00:00', 'parsed')"
        )
        .run(pbxRow.id, `ret-raw-${suffix}`).lastInsertRowid
    );
    const closedCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party
          ) VALUES (?, ?, ?, '2019-01-15T10:00:00Z', '2019-01-15T10:02:00Z', 120, 120, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', ?, '2001', '982441111')`
        )
        .run(`ret-closed-${suffix}`, pbxRow.id, pbxRow.site_id, lockedPeriodId).lastInsertRowid
    );
    const openCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party
          ) VALUES (?, ?, ?, '2019-02-15T10:00:00Z', '2019-02-15T10:02:00Z', 120, 120, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', ?, '2002', '982442222')`
        )
        .run(`ret-open-${suffix}`, pbxRow.id, pbxRow.site_id, openPeriodId).lastInsertRowid
    );

    const oldPbxEventId = Number(
      db
        .prepare(
          "INSERT INTO pbx_connection_events (pbx_id, event_type, message, occurred_at) VALUES (?, 'info', 'Old retention event', '2019-01-12 09:00:00')"
        )
        .run(pbxRow.id).lastInsertRowid
    );
    const ackAlertId = Number(
      db
        .prepare(
          "INSERT INTO alert_events (alert_rule_id, pbx_id, severity, title, details, acknowledged, acknowledged_by, acknowledged_at, created_at) VALUES (NULL, ?, 'warning', 'Old acked alert', 'Acked', 1, 'test', '2019-01-13 09:00:00', '2019-01-12 09:00:00')"
        )
        .run(pbxRow.id).lastInsertRowid
    );
    const unackAlertId = Number(
      db
        .prepare(
          "INSERT INTO alert_events (alert_rule_id, pbx_id, severity, title, details, acknowledged, created_at) VALUES (NULL, ?, 'warning', 'Old unacked alert', 'Open', 0, '2019-01-12 09:00:00')"
        )
        .run(pbxRow.id).lastInsertRowid
    );

    const createdBackups: string[] = [];
    for (let i = 0; i < 5; i++) {
      const f = path.join(BACKUPS_DIR, `test-prune-${suffix}-${i}.db`);
      fs.writeFileSync(f, `SQLite test placeholder ${i}`);
      const t = new Date(Date.now() - (i + 1) * 60_000);
      fs.utimesSync(f, t, t);
      createdBackups.push(f);
    }

    let createdArchiveFileName: string | null = null;

    try {
      // 1. RBAC enforcement
      const viewerGet = await fetch(`${baseUrl}/admin/retention`, {
        headers: { Authorization: `Bearer ${viewerToken}` },
      });
      expect(viewerGet.status).toBe(403);

      const audGet = await fetch(`${baseUrl}/admin/retention`, {
        headers: { Authorization: `Bearer ${auditorToken}` },
      });
      expect(audGet.status).toBe(200);

      const audPut = await fetch(`${baseUrl}/admin/retention`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${auditorToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, rawRecordsDays: 30 }),
      });
      expect(audPut.status).toBe(403);

      const audRun = await fetch(`${baseUrl}/admin/retention/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auditorToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(audRun.status).toBe(403);

      // 2. Save policy & dry-run preview
      const saveRes = await fetch(`${baseUrl}/admin/retention`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          rawRecordsDays: 30,
          callRecordsDays: 365,
          eventsAndAlertsDays: 30,
          auditLogsDays: 0,
          backupRetentionCount: 3,
          archiveBeforePurge: true,
        }),
      });
      expect(saveRes.status).toBe(200);
      const saveJson = (await saveRes.json()) as {
        policy: { enabled: boolean; backupRetentionCount: number };
        preview: {
          counts: {
            rawRecords: number;
            callRecords: number;
            skippedOpenPeriodCalls: number;
            pbxEvents: number;
            acknowledgedAlerts: number;
            backupsToPrune: number;
          };
        };
      };
      expect(saveJson.policy.enabled).toBe(true);
      expect(saveJson.preview.counts.rawRecords).toBeGreaterThanOrEqual(1);
      expect(saveJson.preview.counts.callRecords).toBeGreaterThanOrEqual(1);
      expect(saveJson.preview.counts.skippedOpenPeriodCalls).toBeGreaterThanOrEqual(1);
      expect(saveJson.preview.counts.pbxEvents).toBeGreaterThanOrEqual(1);
      expect(saveJson.preview.counts.acknowledgedAlerts).toBeGreaterThanOrEqual(1);
      expect(saveJson.preview.counts.backupsToPrune).toBeGreaterThanOrEqual(2);

      // 3. Execute retention & archival job
      const runRes = await fetch(`${baseUrl}/admin/retention/run`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(runRes.status).toBe(200);
      const runJson = (await runRes.json()) as {
        result: {
          archiveFileName: string | null;
          archiveSizeBytes: number;
          purged: { rawRecords: number; callRecords: number; backupsPruned: number };
          skippedOpenPeriodCalls: number;
        };
        archives: Array<{ fileName: string }>;
      };
      expect(runJson.result.archiveFileName).toMatch(/^smdr-archive-.*-[0-9a-f]{6}\.json\.gz$/);
      createdArchiveFileName = runJson.result.archiveFileName;
      expect(runJson.result.archiveSizeBytes).toBeGreaterThan(0);
      expect(runJson.result.purged.rawRecords).toBeGreaterThanOrEqual(1);
      expect(runJson.result.purged.callRecords).toBeGreaterThanOrEqual(1);
      expect(runJson.result.purged.backupsPruned).toBeGreaterThanOrEqual(2);
      expect(runJson.result.skippedOpenPeriodCalls).toBeGreaterThanOrEqual(1);

      // Closed-period call & old raw/event/acked alert were purged; open-period call & unacked alert remain!
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(oldRawId)).toBeUndefined();
      expect(db.prepare('SELECT id FROM logical_calls WHERE id = ?').get(closedCallId)).toBeUndefined();
      expect(db.prepare('SELECT id FROM logical_calls WHERE id = ?').get(openCallId)).toBeDefined();
      expect(db.prepare('SELECT id FROM pbx_connection_events WHERE id = ?').get(oldPbxEventId)).toBeUndefined();
      expect(db.prepare('SELECT id FROM alert_events WHERE id = ?').get(ackAlertId)).toBeUndefined();
      expect(db.prepare('SELECT id FROM alert_events WHERE id = ?').get(unackAlertId)).toBeDefined();

      // 4. Download archive .json.gz & verify gzip payload + path traversal rejection
      const dlRes = await fetch(`${baseUrl}/admin/archives/${encodeURIComponent(createdArchiveFileName!)}`, {
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      expect(dlRes.status).toBe(200);
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      const unpacked = JSON.parse(zlib.gunzipSync(dlBuf).toString('utf8')) as {
        format: string;
        tables: {
          raw_smdr_records: Array<{ id: number }>;
          logical_calls: Array<{ id: number }>;
        };
      };
      expect(unpacked.format).toBe('smdr-insight-archive-v1');
      expect(unpacked.tables.raw_smdr_records.some((r) => r.id === oldRawId)).toBe(true);
      expect(unpacked.tables.logical_calls.some((c) => c.id === closedCallId)).toBe(true);
      expect(unpacked.tables.logical_calls.some((c) => c.id === openCallId)).toBe(false);

      const badArchiveRes = await fetch(`${baseUrl}/admin/archives/..%2Fdb.sqlite`, {
        headers: { Authorization: `Bearer ${sysToken}` },
      });
      expect(badArchiveRes.status).toBe(400);
    } finally {
      if (createdArchiveFileName) {
        fs.rmSync(path.join(ARCHIVES_DIR, createdArchiveFileName), { force: true });
      }
      for (const f of createdBackups) {
        fs.rmSync(f, { force: true });
      }
      db.prepare('DELETE FROM alert_events WHERE id IN (?, ?)').run(ackAlertId, unackAlertId);
      db.prepare('DELETE FROM pbx_connection_events WHERE id = ?').run(oldPbxEventId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(closedCallId, openCallId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(oldRawId);
      db.prepare('DELETE FROM billing_periods WHERE id IN (?, ?)').run(lockedPeriodId, openPeriodId);
      db.prepare("DELETE FROM system_settings WHERE key = 'data_retention_policy'").run();
      db.prepare('DELETE FROM audit_logs WHERE username IN (?, ?, ?)').run(sysUser, auditorUser, viewerUser);
      db.prepare('DELETE FROM users WHERE id IN (?, ?, ?)').run(sysId, auditorId, viewerId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('supports Unknown Extensions, Zero Usage with collection gaps, independent finance filters, department drill-through, and Usage vs Cost report reconciliation', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const entRow = db.prepare('SELECT id FROM enterprises ORDER BY id ASC LIMIT 1').get() as { id: number };
    const planRow = db.prepare('SELECT id FROM tariff_plans ORDER BY id ASC LIMIT 1').get() as { id: number };
    const rvRow = db
      .prepare('SELECT id, version_name, effective_from FROM rate_versions WHERE tariff_plan_id = ? ORDER BY id DESC LIMIT 1')
      .get(planRow.id) as { id: number; version_name: string; effective_from: string };
    const dpRow = db
      .prepare('SELECT id, rate_name, pattern FROM digit_patterns WHERE rate_version_id = ? ORDER BY id ASC LIMIT 1')
      .get(rvRow.id) as { id: number; rate_name: string; pattern: string };

    // Isolated sites, PBXs, departments, employees, extensions, trunk groups, billing period
    const healthySiteId = Number(
      db
        .prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code) VALUES (?, ?, ?, '02')")
        .run(entRow.id, `Healthy Site ${suffix}`, `HLTH_${suffix}`).lastInsertRowid
    );
    const gapSiteId = Number(
      db
        .prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code) VALUES (?, ?, ?, '032')")
        .run(entRow.id, `Gap Site ${suffix}`, `GAP_${suffix}`).lastInsertRowid
    );

    const healthyPbxId = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, status, last_record_at, records_received, error_count) VALUES (?, ?, '10.99.1.10', 1752, ?, 1, 'connected', '2026-04-15T12:00:00Z', 10, 0)"
        )
        .run(healthySiteId, `PBX Healthy ${suffix}`, `SYS_H_${suffix}`).lastInsertRowid
    );
    const gapPbxId = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, status, last_record_at, records_received, error_count) VALUES (?, ?, '10.99.2.10', 1752, ?, 1, 'disconnected', '2026-04-01T00:00:00Z', 0, 2)"
        )
        .run(gapSiteId, `PBX Gap ${suffix}`, `SYS_G_${suffix}`).lastInsertRowid
    );

    const deptAId = Number(
      db
        .prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Finance Test')")
        .run(healthySiteId, `Dept Alpha ${suffix}`).lastInsertRowid
    );
    const deptBId = Number(
      db
        .prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Ops Test')")
        .run(gapSiteId, `Dept Beta ${suffix}`).lastInsertRowid
    );

    const empActiveId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`EMP_A_${suffix}`, 'Alice Active', deptAId, healthySiteId).lastInsertRowid
    );
    const empZeroId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`EMP_Z_${suffix}`, 'Zack Zero', deptAId, healthySiteId).lastInsertRowid
    );
    const empGapId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`EMP_G_${suffix}`, 'Gina Gap', deptBId, gapSiteId).lastInsertRowid
    );
    const empUnassignedDateId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`EMP_U_${suffix}`, 'Uma UnassignedOnDate', deptAId, healthySiteId).lastInsertRowid
    );

    const extActiveNum = '7101';
    const extZeroNum = '7102';
    const extUnassignedDateNum = '7103';
    const extGapNum = '7201';
    const extMissingNum = '7999';

    const extActiveId = Number(
      db
        .prepare("INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, 'Active Desk')")
        .run(healthyPbxId, extActiveNum).lastInsertRowid
    );
    const extZeroId = Number(
      db
        .prepare("INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, 'Quiet Healthy Desk')")
        .run(healthyPbxId, extZeroNum).lastInsertRowid
    );
    const extUnassignedDateId = Number(
      db
        .prepare("INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, 'Future Assigned Desk')")
        .run(healthyPbxId, extUnassignedDateNum).lastInsertRowid
    );
    const extGapId = Number(
      db
        .prepare("INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, 'Quiet Gap Site Desk')")
        .run(gapPbxId, extGapNum).lastInsertRowid
    );

    // Assignments:
    // extActiveNum & extZeroNum & extGapNum active throughout 2026-04-01..2026-04-30
    // extUnassignedDateNum only effective starting 2026-04-20 (so a call on 2026-04-10 is unassigned_on_date)
    const assignIds: number[] = [];
    assignIds.push(
      Number(
        db
          .prepare('INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, NULL)')
          .run(extActiveId, empActiveId, '2026-01-01').lastInsertRowid
      ),
      Number(
        db
          .prepare('INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, NULL)')
          .run(extZeroId, empZeroId, '2026-01-01').lastInsertRowid
      ),
      Number(
        db
          .prepare('INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, NULL)')
          .run(extGapId, empGapId, '2026-01-01').lastInsertRowid
      ),
      Number(
        db
          .prepare('INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, NULL)')
          .run(extUnassignedDateId, empUnassignedDateId, '2026-04-20').lastInsertRowid
      )
    );

    const trunkGroupId = Number(
      db
        .prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type) VALUES (?, ?, ?, 'public')")
        .run(healthyPbxId, `TG_T_${suffix.slice(-4)}`, `SIP Main ${suffix}`).lastInsertRowid
    );

    const periodId = Number(
      db
        .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, '2026-04-01', '2026-04-30', 'open')")
        .run(`2026-04-${suffix.slice(-4)}`).lastInsertRowid
    );

    // Calls:
    // 1. Assigned extension 7101 (Alice, Dept Alpha): base=1000, sub=1200, tax=144, total=1344, OUTBOUND MOBILE on Trunk T001
    // 2. Missing directory extension 7999: base=500, sub=600, tax=72, total=672, OUTBOUND NDD on Trunk T001
    // 3. Unassigned on date extension 7103 on 2026-04-10 (assigned starting 2026-04-20): base=300, sub=350, tax=42, total=392, OUTBOUND LOCAL
    const callActiveId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits,
            normalized_number, extension_number, employee_id, department_id, trunk_identifier, trunk_group_id,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, billing_period_id
          ) VALUES (?, ?, ?, '2026-04-10T09:00:00Z', '2026-04-10T09:03:00Z', 180, 180, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', ?, '09171234567', '09171234567', '09171234567', ?, ?, ?, 'T001', ?, 1000, 1200, 144, ?)`
        )
        .run(`test-act-${suffix}`, healthyPbxId, healthySiteId, extActiveNum, extActiveNum, empActiveId, deptAId, trunkGroupId, periodId).lastInsertRowid
    );

    const chargeId = Number(
      db
        .prepare(
          `INSERT INTO call_charges (logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id, base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json)
           VALUES (?, ?, ?, ?, 1000, 1200, 144, ?)`
        )
        .run(
          callActiveId,
          planRow.id,
          rvRow.id,
          dpRow.id,
          JSON.stringify({ status: 'RATED', matchedRateName: dpRow.rate_name, matchedPattern: dpRow.pattern })
        ).lastInsertRowid
    );

    const callMissingId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits,
            normalized_number, extension_number, employee_id, department_id, trunk_identifier, trunk_group_id,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, billing_period_id
          ) VALUES (?, ?, ?, '2026-04-11T10:00:00Z', '2026-04-11T10:02:00Z', 120, 120, 'OUTBOUND', 'NDD', 'ANSWERED', 'RATED', ?, '0322311111', '0322311111', '0322311111', ?, NULL, ?, 'T001', ?, 500, 600, 72, ?)`
        )
        .run(`test-miss-${suffix}`, healthyPbxId, healthySiteId, extMissingNum, extMissingNum, deptAId, trunkGroupId, periodId).lastInsertRowid
    );

    const callUnassignedOnDateId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits,
            normalized_number, extension_number, employee_id, department_id, trunk_identifier, trunk_group_id,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, billing_period_id
          ) VALUES (?, ?, ?, '2026-04-10T11:00:00Z', '2026-04-10T11:01:00Z', 60, 60, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'RATED', ?, '8881234', '8881234', '8881234', ?, NULL, NULL, 'T002', NULL, 300, 350, 42, ?)`
        )
        .run(`test-unassign-${suffix}`, healthyPbxId, healthySiteId, extUnassignedDateNum, extUnassignedDateNum, periodId).lastInsertRowid
    );

    // Users: finance/admin + Dept A Manager for RBAC isolation tests
    const finUser = `fin_rec_${suffix}`;
    const mgrUser = `mgr_rec_${suffix}`;
    const finId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Finance Tester', ?, 'Billing Administrator', NULL, ?, 1)")
        .run(finUser, `${finUser}@example.com`, hashPassword('FinPass123!')).lastInsertRowid
    );
    const mgrId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Dept A Manager', ?, 'Department Manager', ?, ?, 1)")
        .run(mgrUser, `${mgrUser}@example.com`, deptAId, hashPassword('MgrPass123!')).lastInsertRowid
    );

    const finToken = signToken({
      id: finId,
      username: finUser,
      fullName: 'Finance Tester',
      email: `${finUser}@example.com`,
      role: 'Billing Administrator',
      departmentId: null,
    });
    const mgrToken = signToken({
      id: mgrId,
      username: mgrUser,
      fullName: 'Dept A Manager',
      email: `${mgrUser}@example.com`,
      role: 'Department Manager',
      departmentId: deptAId,
    });

    try {
      // 1. Unknown Extensions view
      const unkRes = await fetch(
        `${baseUrl}/calls/exceptions?view=unknown_extensions&siteId=${healthySiteId}&startDate=2026-04-01&endDate=2026-04-30`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      );
      expect(unkRes.status).toBe(200);
      const unkJson = (await unkRes.json()) as {
        summary: { totalCalls: number; distinctExtensions: number; missingDirectoryCalls: number; unassignedOnDateCalls: number };
        items: Array<{ id: number; extension_number: string; exception_code: string }>;
      };
      expect(unkJson.summary.totalCalls).toBe(2);
      expect(unkJson.summary.distinctExtensions).toBe(2);
      expect(unkJson.summary.missingDirectoryCalls).toBe(1);
      expect(unkJson.summary.unassignedOnDateCalls).toBe(1);
      expect(unkJson.items.find((i) => i.id === callMissingId)?.exception_code).toBe('missing_directory');
      expect(unkJson.items.find((i) => i.id === callUnassignedOnDateId)?.exception_code).toBe('unassigned_on_date');
      expect(unkJson.items.some((i) => i.id === callActiveId)).toBe(false);

      // 2. Zero Usage view with collection gap flagging vs genuine zero usage
      const zuHealthyRes = await fetch(
        `${baseUrl}/calls/exceptions?view=zero_usage&siteId=${healthySiteId}&startDate=2026-04-01&endDate=2026-04-30`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      );
      expect(zuHealthyRes.status).toBe(200);
      const zuHealthyJson = (await zuHealthyRes.json()) as {
        summary: { totalAssignedInventory: number; zeroUsageCount: number; collectionGapCount: number; genuineZeroUsageCount: number };
        items: Array<{ extensionNumber: string; silenceClassification: string; hasCollectionGap: boolean }>;
      };
      // Active on 2026-04-01..30: 7101 (made a call), 7102 (0 calls, healthy), 7103 (effective 2026-04-20, 1 call on 04-10!)
      expect(zuHealthyJson.summary.totalAssignedInventory).toBe(3);
      expect(zuHealthyJson.summary.zeroUsageCount).toBe(1);
      expect(zuHealthyJson.summary.genuineZeroUsageCount).toBe(1);
      expect(zuHealthyJson.summary.collectionGapCount).toBe(0);
      expect(zuHealthyJson.items[0]?.extensionNumber).toBe(extZeroNum);
      expect(zuHealthyJson.items[0]?.silenceClassification).toBe('genuine_zero_usage');
      expect(zuHealthyJson.items[0]?.hasCollectionGap).toBe(false);

      const zuGapRes = await fetch(
        `${baseUrl}/calls/exceptions?view=zero_usage&siteId=${gapSiteId}&startDate=2026-04-01&endDate=2026-04-30`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      );
      expect(zuGapRes.status).toBe(200);
      const zuGapJson = (await zuGapRes.json()) as {
        summary: { zeroUsageCount: number; collectionGapCount: number; genuineZeroUsageCount: number; sitesWithGapsCount: number };
        siteGaps: Array<{ siteId: number; hasCollectionGap: boolean; gapReasons: string[] }>;
        items: Array<{ extensionNumber: string; silenceClassification: string; hasCollectionGap: boolean }>;
      };
      expect(zuGapJson.summary.zeroUsageCount).toBe(1);
      expect(zuGapJson.summary.collectionGapCount).toBe(1);
      expect(zuGapJson.summary.genuineZeroUsageCount).toBe(0);
      expect(zuGapJson.summary.sitesWithGapsCount).toBe(1);
      expect(zuGapJson.siteGaps[0]?.hasCollectionGap).toBe(true);
      expect(zuGapJson.siteGaps[0]?.gapReasons.length).toBeGreaterThan(0);
      expect(zuGapJson.items[0]?.extensionNumber).toBe(extGapNum);
      expect(zuGapJson.items[0]?.silenceClassification).toBe('collection_gap');
      expect(zuGapJson.items[0]?.hasCollectionGap).toBe(true);

      // Department Manager RBAC scoping on Zero Usage hides gapSiteId (Dept Beta)
      const mgrZuRes = await fetch(
        `${baseUrl}/calls/exceptions?view=zero_usage&startDate=2026-04-01&endDate=2026-04-30`,
        { headers: { Authorization: `Bearer ${mgrToken}` } }
      );
      expect(mgrZuRes.status).toBe(200);
      const mgrZuJson = (await mgrZuRes.json()) as { items: Array<{ extensionNumber: string }> };
      expect(mgrZuJson.items.some((i) => i.extensionNumber === extGapNum)).toBe(false);
      expect(mgrZuJson.items.some((i) => i.extensionNumber === extZeroNum)).toBe(true);

      // 3. Independent finance filters (carrier cost, subscriber subtotal, total with tax)
      const baseFiltered = await fetch(
        `${baseUrl}/calls?siteId=${healthySiteId}&minBaseCost=900&maxBaseCost=1100`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      ).then((r) => r.json() as Promise<{ items: Array<{ id: number }>; total: number }>);
      expect(baseFiltered.total).toBe(1);
      expect(baseFiltered.items[0]?.id).toBe(callActiveId);

      const subFiltered = await fetch(
        `${baseUrl}/calls?siteId=${healthySiteId}&minSubtotal=550&maxSubtotal=650`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      ).then((r) => r.json() as Promise<{ items: Array<{ id: number }>; total: number }>);
      expect(subFiltered.total).toBe(1);
      expect(subFiltered.items[0]?.id).toBe(callMissingId);

      const totalFiltered = await fetch(
        `${baseUrl}/calls?siteId=${healthySiteId}&minTotalWithTax=380&maxTotalWithTax=400`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      ).then((r) => r.json() as Promise<{ items: Array<{ id: number }>; total: number }>);
      expect(totalFiltered.total).toBe(1);
      expect(totalFiltered.items[0]?.id).toBe(callUnassignedOnDateId);

      // 4. Department chargeback <-> Call Records drill-through 1-to-1 + /calls/:id trace
      const cbRes = await fetch(`${baseUrl}/accounting/chargeback?periodId=${periodId}`, {
        headers: { Authorization: `Bearer ${finToken}` },
      }).then(
        (r) =>
          r.json() as Promise<{
            rows: Array<{ departmentId: number; billableCalls: number; baseCostCentavos: number; subscriberChargeCentavos: number; taxCentavos: number }>;
          }>
      );
      const deptARow = cbRes.rows.find((r) => r.departmentId === deptAId);
      expect(deptARow).toBeDefined();
      expect(deptARow!.billableCalls).toBe(2);
      expect(deptARow!.baseCostCentavos).toBe(1500);
      expect(deptARow!.subscriberChargeCentavos).toBe(1800);

      const drillCallsRes = await fetch(
        `${baseUrl}/calls?departmentId=${deptAId}&billingPeriodId=${periodId}&billingStatus=RATED`,
        { headers: { Authorization: `Bearer ${finToken}` } }
      ).then(
        (r) =>
          r.json() as Promise<{
            total: number;
            items: Array<{ id: number; rate_version_name: string | null; matched_rule_name: string | null; matched_pattern: string | null }>;
          }>
      );
      expect(drillCallsRes.total).toBe(deptARow!.billableCalls);
      const activeDrillItem = drillCallsRes.items.find((i) => i.id === callActiveId);
      expect(activeDrillItem?.rate_version_name).toBe(rvRow.version_name);
      expect(activeDrillItem?.matched_rule_name).toBe(dpRow.rate_name);

      const callDetailRes = await fetch(`${baseUrl}/calls/${callActiveId}`, {
        headers: { Authorization: `Bearer ${finToken}` },
      }).then(
        (r) =>
          r.json() as Promise<{
            charges: Array<{ rate_version_name: string; rate_version_effective_from: string; rule_pattern: string; computed_trace?: { traceSteps?: Array<[string, string]> } }>;
          }>
      );
      expect(callDetailRes.charges[0]?.rate_version_name).toBe(rvRow.version_name);
      expect(callDetailRes.charges[0]?.rate_version_effective_from).toBe(rvRow.effective_from);
      expect(callDetailRes.charges[0]?.rule_pattern).toBe(dpRow.pattern);
      expect((callDetailRes.charges[0]?.computed_trace?.traceSteps?.length ?? 0)).toBeGreaterThan(0);

      // 5. Usage View vs Cost View reconciliation & shared drilldown
      const usagePreview = await fetch(`${baseUrl}/reports/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${finToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType: 'outbound_detail',
          viewMode: 'usage',
          siteId: healthySiteId,
          startDate: '2026-04-01',
          endDate: '2026-04-30',
        }),
      }).then(
        (r) =>
          r.json() as Promise<{
            viewMode: string;
            columns: string[];
            reconciliation: {
              totals: { calls: number; durationSec: number; baseCostCentavos: number; subscriberChargeCentavos: number; taxCentavos: number; totalWithTaxCentavos: number };
              bySite: Array<{ calls: number; drillFilter: Record<string, unknown> }>;
              byTrunk: Array<{ calls: number; trunkKey: string; drillFilter: Record<string, unknown> }>;
              byDestination: Array<{ calls: number; destinationType: string; drillFilter: Record<string, unknown> }>;
            };
          }>
      );
      const costPreview = await fetch(`${baseUrl}/reports/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${finToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType: 'outbound_detail',
          viewMode: 'cost',
          siteId: healthySiteId,
          startDate: '2026-04-01',
          endDate: '2026-04-30',
        }),
      }).then((r) => r.json() as Promise<typeof usagePreview>);

      expect(usagePreview.viewMode).toBe('usage');
      expect(costPreview.viewMode).toBe('cost');
      expect(usagePreview.columns).toContain('Talk time');
      expect(costPreview.columns).toContain('Total incl. VAT');
      expect(usagePreview.reconciliation.totals).toEqual(costPreview.reconciliation.totals);
      expect(usagePreview.reconciliation.totals.calls).toBe(3);
      expect(usagePreview.reconciliation.totals.durationSec).toBe(360);
      expect(costPreview.reconciliation.totals.baseCostCentavos).toBe(1800);
      expect(costPreview.reconciliation.totals.subscriberChargeCentavos).toBe(2150);
      expect(costPreview.reconciliation.totals.taxCentavos).toBe(258);
      expect(costPreview.reconciliation.totals.totalWithTaxCentavos).toBe(2408);

      const usageTrunkSlice = usagePreview.reconciliation.byTrunk.find((t) => t.trunkKey === `TG:${trunkGroupId}`);
      const costTrunkSlice = costPreview.reconciliation.byTrunk.find((t) => t.trunkKey === `TG:${trunkGroupId}`);
      expect(usageTrunkSlice?.calls).toBe(2);
      expect(costTrunkSlice?.calls).toBe(2);

      const drillFromUsage = await fetch(`${baseUrl}/reports/drilldown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${finToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(usageTrunkSlice!.drillFilter),
      }).then((r) => r.json() as Promise<{ total: number; items: Array<{ id: number }>; totals: { totalWithTaxCentavos: number } }>);
      const drillFromCost = await fetch(`${baseUrl}/reports/drilldown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${finToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(costTrunkSlice!.drillFilter),
      }).then((r) => r.json() as Promise<typeof drillFromUsage>);

      expect(drillFromUsage.items.map((i) => i.id)).toEqual(drillFromCost.items.map((i) => i.id));
      expect(drillFromUsage.items.map((i) => i.id).sort((a, b) => a - b)).toEqual([callActiveId, callMissingId].sort((a, b) => a - b));
      expect(drillFromUsage.totals.totalWithTaxCentavos).toBe(1344 + 672);

      // Department Manager RBAC scoping on drilldown excludes callUnassignedOnDateId (NULL department_id)
      const mgrDrill = await fetch(`${baseUrl}/reports/drilldown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mgrToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportType: 'outbound_detail', siteId: healthySiteId, startDate: '2026-04-01', endDate: '2026-04-30' }),
      }).then((r) => r.json() as Promise<{ items: Array<{ id: number }> }>);
      expect(mgrDrill.items.some((i) => i.id === callUnassignedOnDateId)).toBe(false);
    } finally {
      db.prepare('DELETE FROM call_charges WHERE id = ?').run(chargeId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?, ?)').run(callActiveId, callMissingId, callUnassignedOnDateId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(trunkGroupId);
      for (const aid of assignIds) {
        db.prepare('DELETE FROM extension_assignments WHERE id = ?').run(aid);
      }
      db.prepare('DELETE FROM extensions WHERE id IN (?, ?, ?, ?)').run(extActiveId, extZeroId, extUnassignedDateId, extGapId);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?, ?, ?)').run(empActiveId, empZeroId, empGapId, empUnassignedDateId);
      db.prepare('DELETE FROM audit_logs WHERE username IN (?, ?)').run(finUser, mgrUser);
      db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(finId, mgrId);
      db.prepare('DELETE FROM departments WHERE id IN (?, ?)').run(deptAId, deptBId);
      db.prepare('DELETE FROM pbx_systems WHERE id IN (?, ?)').run(healthyPbxId, gapPbxId);
      db.prepare('DELETE FROM sites WHERE id IN (?, ?)').run(healthySiteId, gapSiteId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('supports unassigned department export/zero-usage filtering and NOT_ANSWERED call outcome drill-through', async () => {
    initSchema();
    seedInitialData();

    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    const siteId = Number(
      db
        .prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code, timezone) VALUES (1, ?, ?, '02', 'Asia/Manila')")
        .run(`Reg Site ${suffix}`, `RGS${suffix.slice(-5)}`).lastInsertRowid
    );
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, software_version, parser_profile, home_area_code, collection_enabled, status, last_record_at)
           VALUES (?, ?, '127.0.0.1', 1752, ?, '10.6', 'level2_207', '02', 1, 'connected', datetime('now'))`
        )
        .run(siteId, `Reg PBX ${suffix}`, `R${suffix.slice(-5)}`).lastInsertRowid
    );
    const deptId = Number(
      db.prepare('INSERT INTO departments (site_id, name, division) VALUES (?, ?, ?)').run(
        siteId,
        `Reg Dept ${suffix}`,
        'Ops'
      ).lastInsertRowid
    );

    const billingUser = `reg_bill_${suffix}`;
    const mgrUser = `reg_mgr_${suffix}`;
    const billId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Reg Billing', 'rb@example.com', 'Billing Administrator', ?, 1)")
        .run(billingUser, hashPassword('RegBilling!2026')).lastInsertRowid
    );
    const mgrId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Reg Mgr', 'rm@example.com', 'Department Manager', ?, ?, 1)")
        .run(mgrUser, deptId, hashPassword('RegManager!2026')).lastInsertRowid
    );

    const billToken = signToken({ id: billId, username: billingUser, fullName: 'Reg Billing', email: 'rb@example.com', role: 'Billing Administrator', departmentId: null });
    const mgrToken = signToken({ id: mgrId, username: mgrUser, fullName: 'Reg Mgr', email: 'rm@example.com', role: 'Department Manager', departmentId: deptId });

    // One assigned employee WITH department, one assigned employee WITHOUT department
    const empWithDeptId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`RWD${suffix.slice(-4)}`, 'Dept Employee', deptId, siteId).lastInsertRowid
    );
    const empNoDeptId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, NULL, ?)')
        .run(`RND${suffix.slice(-4)}`, 'Float Employee', siteId).lastInsertRowid
    );
    const extWithDeptId = Number(
      db.prepare("INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, 'Dept Ext')").run(pbxId, `81${suffix.slice(-2)}`).lastInsertRowid
    );
    const extNoDeptId = Number(
      db.prepare("INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, 'Float Ext')").run(pbxId, `82${suffix.slice(-2)}`).lastInsertRowid
    );
    const assign1Id = Number(
      db.prepare("INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, '2026-01-01', NULL)").run(extWithDeptId, empWithDeptId).lastInsertRowid
    );
    const assign2Id = Number(
      db.prepare("INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, '2026-01-01', NULL)").run(extNoDeptId, empNoDeptId).lastInsertRowid
    );

    // Calls: 1 ANSWERED in dept, 1 UNANSWERED unassigned, 1 BUSY in dept
    const callIds: number[] = [];
    for (const spec of [
      { key: `rg-ans-${suffix}`, ext: `81${suffix.slice(-2)}`, emp: empWithDeptId, dept: deptId, outcome: 'ANSWERED', dur: 60 },
      { key: `rg-una-${suffix}`, ext: `89${suffix.slice(-2)}`, emp: null, dept: null, outcome: 'UNANSWERED', dur: 0 },
      { key: `rg-bsy-${suffix}`, ext: `81${suffix.slice(-2)}`, emp: empWithDeptId, dept: deptId, outcome: 'BUSY', dur: 0 },
    ]) {
      callIds.push(
        Number(
          db
            .prepare(
              `INSERT INTO logical_calls (
                correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
                direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits,
                normalized_number, extension_number, employee_id, department_id, base_cost_centavos, subscriber_charge_centavos, tax_centavos
              ) VALUES (?, ?, ?, '2026-05-10T09:00:00Z', '2026-05-10T09:01:00Z', ?, ?, 'OUTBOUND', 'LOCAL', ?, 'FREE', ?, '81234567', '981234567', '0281234567', ?, ?, ?, 0, 0, 0)`
            )
            .run(spec.key, pbxId, siteId, spec.dur, spec.dur, spec.outcome, spec.ext, spec.ext, spec.emp, spec.dept).lastInsertRowid
        )
      );
    }

    let generatedJobId = 0;
    let generatedFileName = '';
    try {
      // 1. POST /reports/generate accepts departmentId: 'unassigned' and generates a CSV scoped to unassigned calls
      const genRes = await fetch(`${baseUrl}/reports/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${billToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType: 'department_summary',
          format: 'csv',
          siteId,
          departmentId: 'unassigned',
          startDate: '2026-05-01',
          endDate: '2026-05-31',
        }),
      });
      expect(genRes.status).toBe(200);
      const genJson = (await genRes.json()) as { jobId: number; fileName: string; rowCount: number };
      generatedJobId = genJson.jobId;
      generatedFileName = genJson.fileName;
      expect(genJson.rowCount).toBeGreaterThanOrEqual(1);
      const csvBody = fs.readFileSync(path.join(REPORTS_DIR, generatedFileName), 'utf8');
      expect(csvBody).toContain('Unassigned');
      expect(csvBody).not.toContain(`Reg Dept ${suffix}`);

      // Scoped manager requesting departmentUnassigned: true cannot bypass department scope
      const mgrGenRes = await fetch(`${baseUrl}/reports/generate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mgrToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportType: 'department_summary',
          format: 'csv',
          siteId,
          departmentId: 'unassigned',
          departmentUnassigned: true,
          startDate: '2026-05-01',
          endDate: '2026-05-31',
        }),
      });
      expect(mgrGenRes.status).toBe(200);
      const mgrGenJson = (await mgrGenRes.json()) as { jobId: number; fileName: string };
      const mgrCsv = fs.readFileSync(path.join(REPORTS_DIR, mgrGenJson.fileName), 'utf8');
      expect(mgrCsv).toContain(`Reg Dept ${suffix}`);
      db.prepare('DELETE FROM report_jobs WHERE id = ?').run(mgrGenJson.jobId);
      fs.rmSync(path.join(REPORTS_DIR, mgrGenJson.fileName), { force: true });

      // 2. GET /calls?outcome=NOT_ANSWERED returns both UNANSWERED and BUSY and excludes ANSWERED, matching unanswered_failed report
      const reportUnans = await fetch(`${baseUrl}/reports/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${billToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportType: 'unanswered_failed', siteId, startDate: '2026-05-01', endDate: '2026-05-31' }),
      }).then((r) => r.json() as Promise<{ totalCalls: number }>);
      const callsNotAns = await fetch(`${baseUrl}/calls?siteId=${siteId}&outcome=NOT_ANSWERED&startDate=2026-05-01&endDate=2026-05-31`, {
        headers: { Authorization: `Bearer ${billToken}` },
      }).then((r) => r.json() as Promise<{ total: number; items: Array<{ outcome: string }> }>);
      expect(callsNotAns.total).toBe(2);
      expect(callsNotAns.total).toBe(reportUnans.totalCalls);
      expect(callsNotAns.items.map((c) => c.outcome).sort()).toEqual(['BUSY', 'UNANSWERED']);

      // 3. GET /calls/exceptions?view=zero_usage&departmentId=unassigned returns unassigned zero-usage extensions (not HTTP 400)
      const zeroUnassignedRes = await fetch(
        `${baseUrl}/calls/exceptions?view=zero_usage&siteId=${siteId}&departmentId=unassigned&startDate=2026-05-01&endDate=2026-05-31`,
        { headers: { Authorization: `Bearer ${billToken}` } }
      );
      expect(zeroUnassignedRes.status).toBe(200);
      const zeroUnassignedJson = (await zeroUnassignedRes.json()) as {
        total: number;
        items: Array<{ extensionId: number; departmentName: string }>;
      };
      expect(zeroUnassignedJson.total).toBe(1);
      expect(zeroUnassignedJson.items[0]?.extensionId).toBe(extNoDeptId);
      expect(zeroUnassignedJson.items[0]?.departmentName).toBe('Unassigned');
    } finally {
      if (generatedJobId) db.prepare('DELETE FROM report_jobs WHERE id = ?').run(generatedJobId);
      if (generatedFileName) fs.rmSync(path.join(REPORTS_DIR, generatedFileName), { force: true });
      db.prepare(`DELETE FROM logical_calls WHERE id IN (${callIds.map(() => '?').join(',')})`).run(...callIds);
      db.prepare('DELETE FROM extension_assignments WHERE id IN (?, ?)').run(assign1Id, assign2Id);
      db.prepare('DELETE FROM extensions WHERE id IN (?, ?)').run(extWithDeptId, extNoDeptId);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(empWithDeptId, empNoDeptId);
      db.prepare('DELETE FROM audit_logs WHERE username IN (?, ?)').run(billingUser, mgrUser);
      db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(billId, mgrId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
      db.prepare('DELETE FROM sites WHERE id = ?').run(siteId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('supports FK-safe tariff/pattern deletion, site-scoped dashboard trunkGroups, effective-dated rerating, spool rotation, and allUnresolved SMDR reprocess', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const suffix = `${Date.now()}`;
    const sysUser = `aud_sys_${suffix}`;
    const billUser = `aud_bill_${suffix}`;
    const sysId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Audit Sys', 'as@example.com', 'System Administrator', ?, 1)")
        .run(sysUser, hashPassword('AuditSys!2026')).lastInsertRowid
    );
    const billId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Audit Bill', 'ab@example.com', 'Billing Administrator', ?, 1)")
        .run(billUser, hashPassword('AuditBill!2026')).lastInsertRowid
    );
    const sysToken = signToken({ id: sysId, username: sysUser, fullName: 'Audit Sys', email: 'as@example.com', role: 'System Administrator', departmentId: null });
    const billToken = signToken({ id: billId, username: billUser, fullName: 'Audit Bill', email: 'ab@example.com', role: 'Billing Administrator', departmentId: null });

    const siteAId = Number(
      db.prepare("INSERT INTO sites (enterprise_id, site_code, name, home_area_code, timezone) VALUES (1, ?, ?, '02', 'Asia/Manila')").run(`SA-${suffix.slice(-5)}`, `Site A ${suffix}`).lastInsertRowid
    );
    const siteBId = Number(
      db.prepare("INSERT INTO sites (enterprise_id, site_code, name, home_area_code, timezone) VALUES (1, ?, ?, '032', 'Asia/Manila')").run(`SB-${suffix.slice(-5)}`, `Site B ${suffix}`).lastInsertRowid
    );
    const pbxAId = Number(
      db.prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, collection_enabled) VALUES (?, ?, '10.1.1.10', 1752, ?, 'level2_207', 0)").run(siteAId, `PBX A ${suffix}`, `A${suffix.slice(-4)}`).lastInsertRowid
    );
    const pbxBId = Number(
      db.prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, collection_enabled) VALUES (?, ?, '10.2.2.20', 1752, ?, 'level2_207', 0)").run(siteBId, `PBX B ${suffix}`, `B${suffix.slice(-4)}`).lastInsertRowid
    );
    const tgAId = Number(
      db.prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type) VALUES (?, 'TGA', 'Site A SIP', 'public')").run(pbxAId).lastInsertRowid
    );
    const tgBId = Number(
      db.prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type) VALUES (?, 'TGB', 'Site B SIP', 'public')").run(pbxBId).lastInsertRowid
    );

    const planId = Number(
      db.prepare("INSERT INTO tariff_plans (name, description, currency, is_default, local_calls_free, tax_percent) VALUES (?, 'Temp plan', 'PHP', 0, 1, 12)").run(`Audit Plan ${suffix}`).lastInsertRowid
    );
    db.prepare('UPDATE pbx_systems SET default_tariff_plan_id = ? WHERE id = ?').run(planId, pbxAId);

    const rvOldId = Number(
      db.prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, effective_to, is_active) VALUES (?, 'Jan Rate', '2026-01-01', '2026-05-31', 1)").run(planId).lastInsertRowid
    );
    const rvNewId = Number(
      db.prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, effective_to, is_active) VALUES (?, 'Jun Rate', '2026-06-01', NULL, 1)").run(planId).lastInsertRowid
    );
    const patOldId = Number(
      db.prepare(
        `INSERT INTO digit_patterns (
          rate_version_id, rate_name, call_type, pattern, priority,
          initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec,
          subscriber_markup_pct, min_duration_sec, connection_fee_centavos, rounding_mode, time_band, tax_percent, enabled
        ) VALUES (?, 'Old NDD', 'NDD', '^0[2-8]', 20, 300, 60, 300, 60, 0, 0, 0, 'ceil', 'all', 12, 1)`
      ).run(rvOldId).lastInsertRowid
    );
    const patNewId = Number(
      db.prepare(
        `INSERT INTO digit_patterns (
          rate_version_id, rate_name, call_type, pattern, priority,
          initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec,
          subscriber_markup_pct, min_duration_sec, connection_fee_centavos, rounding_mode, time_band, tax_percent, enabled
        ) VALUES (?, 'New NDD', 'NDD', '^0[2-8]', 20, 800, 60, 800, 60, 0, 0, 0, 'ceil', 'all', 12, 1)`
      ).run(rvNewId).lastInsertRowid
    );

    const callUnratedJanId = Number(
      db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number
        ) VALUES (?, ?, ?, '2026-03-15T10:00:00Z', '2026-03-15T10:01:00Z', 60, 60, 'OUTBOUND', 'NDD', 'ANSWERED', 'UNRATED', '1001', 'T1', '0325551234', '0325551234')`
      ).run(`aud-jan-${suffix}`, pbxAId, siteAId).lastInsertRowid
    );
    const callRatedOtherId = Number(
      db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
          base_cost_centavos, subscriber_charge_centavos, tax_centavos
        ) VALUES (?, ?, ?, '2026-07-15T10:00:00Z', '2026-07-15T10:01:00Z', 60, 60, 'OUTBOUND', 'NDD', 'ANSWERED', 'RATED', '1002', 'T1', '0325559999', '0325559999', 999, 999, 120)`
      ).run(`aud-jul-${suffix}`, pbxAId, siteAId).lastInsertRowid
    );

    const rawErrRes = db
      .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, parse_status) VALUES (?, 'tcp', ?, ?, 'quarantined')")
      .run(pbxAId, encodeFixedWidthRecord('level2_207', {
        date: '03/15', start_time: '11:00:00', duration: '00:00:45', calling_party: '1001',
        time_to_answer: '0002', called_party: '1002', dialed_digits: '1002', completion_status: 'I',
      }), 207);
    const rawErrId = Number(rawErrRes.lastInsertRowid);
    const rawErrText = (db.prepare('SELECT raw_text FROM raw_smdr_records WHERE id = ?').get(rawErrId) as { raw_text: string }).raw_text;
    const parseErrId = Number(
      db.prepare("INSERT INTO smdr_parse_errors (raw_record_id, pbx_id, error_code, error_message, raw_text, record_length, resolved) VALUES (?, ?, 'TEST_ERR', 'Synthetic error', ?, ?, 0)")
        .run(rawErrId, pbxAId, rawErrText, rawErrText.length).lastInsertRowid
    );

    const spoolBase = path.join(SPOOL_DIR, `pbx_${pbxAId}.spool`);
    const spoolRot = `${spoolBase}.1`;

    try {
      // 1. Dashboard trunkGroups is scoped by siteId
      const dashA = await fetch(`${baseUrl}/dashboard/summary?siteId=${siteAId}`, {
        headers: { Authorization: `Bearer ${sysToken}` },
      }).then((r) => r.json() as Promise<{ trunkGroups: Array<{ id: number }> }>);
      expect(dashA.trunkGroups.some((g) => g.id === tgAId)).toBe(true);
      expect(dashA.trunkGroups.some((g) => g.id === tgBId)).toBe(false);

      // 2. /rating/rerate respects BOTH onlyUnrated AND callIds and picks Jan rate version (300 centavos) for March call
      const rerateRes = await fetch(`${baseUrl}/rating/rerate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${billToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ callIds: [callUnratedJanId, callRatedOtherId], onlyUnrated: true }),
      });
      expect(rerateRes.status).toBe(200);
      const rerateJson = (await rerateRes.json()) as { rerated: number };
      expect(rerateJson.rerated).toBe(1);
      const janAfter = db.prepare('SELECT billing_status, base_cost_centavos FROM logical_calls WHERE id = ?').get(callUnratedJanId) as {
        billing_status: string;
        base_cost_centavos: number;
      };
      expect(janAfter.billing_status).toBe('RATED');
      expect(janAfter.base_cost_centavos).toBe(300);
      const julUnchanged = db.prepare('SELECT base_cost_centavos FROM logical_calls WHERE id = ?').get(callRatedOtherId) as {
        base_cost_centavos: number;
      };
      expect(julUnchanged.base_cost_centavos).toBe(999);

      // 3. Delete pattern referenced by call_charges and then delete tariff plan referenced by rate_version/digit_pattern -> succeeds (200)
      const delPatRes = await fetch(`${baseUrl}/tariffs/patterns/${patOldId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${billToken}` },
      });
      expect(delPatRes.status).toBe(200);
      // Create another charge pointing to patNewId and verify deleting the whole tariff plan does not hit FK constraint
      db.prepare("INSERT INTO call_charges (logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id, base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json) VALUES (?, ?, ?, ?, 800, 800, 96, '{}')")
        .run(callRatedOtherId, planId, rvNewId, patNewId);
      const delPlanRes = await fetch(`${baseUrl}/tariffs/plans/${planId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${billToken}` },
      });
      expect(delPlanRes.status).toBe(200);

      // 4. GET /smdr/errors includes totalUnresolved and POST /smdr/reprocess supports { allUnresolved: true }
      const errList = await fetch(`${baseUrl}/smdr/errors`, {
        headers: { Authorization: `Bearer ${sysToken}` },
      }).then((r) => r.json() as Promise<{ totalUnresolved: number }>);
      expect(errList.totalUnresolved).toBeGreaterThanOrEqual(1);

      const reprocessAllRes = await fetch(`${baseUrl}/smdr/reprocess`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sysToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allUnresolved: true, overrideProfileCode: 'auto' }),
      });
      expect(reprocessAllRes.status).toBe(200);
      const reprocessJson = (await reprocessAllRes.json()) as { resolved: number };
      expect(reprocessJson.resolved).toBeGreaterThanOrEqual(1);
      const errRowAfter = db.prepare('SELECT resolved FROM smdr_parse_errors WHERE id = ?').get(parseErrId) as { resolved: number };
      expect(errRowAfter.resolved).toBe(1);

      // 5. appendToDiskSpool rotates spool file cleanly when threshold is exceeded
      fs.rmSync(spoolBase, { force: true });
      fs.rmSync(spoolRot, { force: true });
      appendToDiskSpool(pbxAId, 'FIRST_LINE_1234567890', 120);
      appendToDiskSpool(pbxAId, 'SECOND_LINE_1234567890', 120);
      appendToDiskSpool(pbxAId, 'THIRD_LINE_1234567890', 120);
      expect(fs.existsSync(spoolRot)).toBe(true);
      expect(fs.existsSync(spoolBase)).toBe(true);
    } finally {
      fs.rmSync(spoolBase, { force: true });
      fs.rmSync(spoolRot, { force: true });
      db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (?, ?)').run(callUnratedJanId, callRatedOtherId);
      db.prepare('DELETE FROM call_legs WHERE pbx_id IN (?, ?)').run(pbxAId, pbxBId);
      db.prepare('DELETE FROM logical_calls WHERE pbx_id IN (?, ?)').run(pbxAId, pbxBId);
      db.prepare('DELETE FROM smdr_parse_errors WHERE id = ?').run(parseErrId);
      db.prepare('DELETE FROM raw_smdr_records WHERE pbx_id IN (?, ?)').run(pbxAId, pbxBId);
      db.prepare('DELETE FROM trunk_groups WHERE id IN (?, ?)').run(tgAId, tgBId);
      db.prepare('DELETE FROM tariff_plans WHERE id = ?').run(planId);
      db.prepare('DELETE FROM audit_logs WHERE username IN (?, ?)').run(sysUser, billUser);
      db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(sysId, billId);
      db.prepare('DELETE FROM pbx_systems WHERE id IN (?, ?)').run(pbxAId, pbxBId);
      db.prepare('DELETE FROM sites WHERE id IN (?, ?)').run(siteAId, siteBId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('issues 7-day extended session tokens and cookies when rememberMe is enabled', async () => {
    initSchema();
    seedInitialData();

    const uname = `rem_user_${Date.now()}`;
    const pwd = 'RememberMe!Pass2026';
    const userId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Remember User', 'rem@test.local', 'Report Viewer', ?, 1)")
        .run(uname, hashPassword(pwd)).lastInsertRowid
    );

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    try {
      const stdRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: uname, password: pwd, rememberMe: false }),
      });
      expect(stdRes.status).toBe(200);
      const stdCookie = stdRes.headers.get('set-cookie') || '';
      expect(stdCookie).toContain('Max-Age=43200');
      const stdJson = (await stdRes.json()) as { token: string };
      const stdPayload = JSON.parse(Buffer.from(stdJson.token.split('.')[0], 'base64url').toString('utf8')) as { exp: number };

      const remRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: uname, password: pwd, rememberMe: true }),
      });
      expect(remRes.status).toBe(200);
      const remCookie = remRes.headers.get('set-cookie') || '';
      expect(remCookie).toContain('Max-Age=604800');
      const remJson = (await remRes.json()) as { token: string };
      const remPayload = JSON.parse(Buffer.from(remJson.token.split('.')[0], 'base64url').toString('utf8')) as { exp: number };

      expect(remPayload.exp - stdPayload.exp).toBeGreaterThan(5 * 24 * 60 * 60 * 1000);
    } finally {
      db.prepare('DELETE FROM audit_logs WHERE username = ?').run(uname);
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Security Review Regressions (Findings 1, 3, 5, 6, 10)', () => {
  it('enforces per-IP login failure cap across usernames and does not reset it on a successful login', () => {
    const ip = '198.51.100.77';
    const baseTime = 1_750_000_000_000;

    for (let i = 0; i < 50; i++) {
      expect(checkLoginRateLimit(ip, `user_${i}`, baseTime + i * 10).allowed).toBe(true);
      recordLoginFailure(ip, `user_${i}`, baseTime + i * 10);
    }

    // Successful login for one username clears only that username bucket, NOT the per-IP cap
    clearLoginFailures(ip, 'user_0');
    const blockedAfterClear = checkLoginRateLimit(ip, 'fresh_user', baseTime + 600);
    expect(blockedAfterClear.allowed).toBe(false);
    expect(blockedAfterClear.retryAfterSec).toBeGreaterThan(0);

    // After 15 minutes the per-IP cap expires
    expect(checkLoginRateLimit(ip, 'fresh_user', baseTime + 16 * 60 * 1000).allowed).toBe(true);
  });

  it('ignores spoofed X-Forwarded-For from non-loopback peers with loopback trust proxy and returns 429 with Retry-After', async () => {
    const app = express();
    app.set('trust proxy', 'loopback');
    app.get('/ip', (req, res) => {
      res.json({ ip: req.ip });
    });

    // Simulate non-loopback remoteAddress with spoofed X-Forwarded-For
    const fakeReq = {
      headers: { 'x-forwarded-for': '203.0.113.99' },
      socket: { remoteAddress: '198.51.100.20' },
      connection: { remoteAddress: '198.51.100.20' },
      app,
    } as unknown as express.Request;
    const trustFn = app.get('trust proxy fn') as (addr: string, i: number) => boolean;
    expect(trustFn('198.51.100.20', 0)).toBe(false);
    expect(trustFn('127.0.0.1', 0)).toBe(true);
    expect(trustFn('::1', 0)).toBe(true);
    void fakeReq;

    // Also verify HTTP 429 + Retry-After header after 10 failed logins for same IP + username
    initSchema();
    seedInitialData();
    const loginApp = express();
    loginApp.set('trust proxy', 'loopback');
    loginApp.use(express.json());
    loginApp.use('/api/v1', apiRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = loginApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
    const probeUser = `rl_probe_${Date.now()}`;

    try {
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: probeUser, password: 'wrong-password' }),
        });
        expect(res.status).toBe(401);
      }
      const blockedRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: probeUser, password: 'wrong-password' }),
      });
      expect(blockedRes.status).toBe(429);
      expect(Number(blockedRes.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      clearLoginFailures('127.0.0.1', probeUser);
      clearLoginFailures('::1', probeUser);
      clearLoginFailures('::ffff:127.0.0.1', probeUser);
      db.prepare('DELETE FROM audit_logs WHERE username = ?').run(probeUser);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('performs scrypt password derivation for unknown, inactive, and wrong-password login attempts', async () => {
    initSchema();
    seedInitialData();
    const suf = Date.now();
    const activeUser = `timing_active_${suf}`;
    const inactiveUser = `timing_inactive_${suf}`;
    const unknownUser = `timing_unknown_${suf}`;
    const pwdHash = hashPassword('CorrectHorse!2026');

    const activeId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Active Timing', 'ta@test.local', 'Report Viewer', ?, 1)")
        .run(activeUser, pwdHash).lastInsertRowid
    );
    const inactiveId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Inactive Timing', 'ti@test.local', 'Report Viewer', ?, 0)")
        .run(inactiveUser, pwdHash).lastInsertRowid
    );

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    const scryptSpy = vi.spyOn(crypto, 'scryptSync');
    try {
      for (const username of [unknownUser, inactiveUser, activeUser]) {
        scryptSpy.mockClear();
        const res = await fetch(`${baseUrl}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'WrongPassword!123' }),
        });
        expect(res.status).toBe(401);
        expect(scryptSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      scryptSpy.mockRestore();
      for (const u of [unknownUser, inactiveUser, activeUser]) {
        clearLoginFailures('127.0.0.1', u);
        clearLoginFailures('::1', u);
        clearLoginFailures('::ffff:127.0.0.1', u);
        db.prepare('DELETE FROM audit_logs WHERE username = ?').run(u);
      }
      db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(activeId, inactiveId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('scopes Supervisor users to their assigned department and fails closed when unassigned', async () => {
    initSchema();
    seedInitialData();
    const suf = Date.now();
    const site = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
    const rule = db.prepare('SELECT id FROM alert_rules ORDER BY id ASC LIMIT 1').get() as { id: number };

    const deptAId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Ops')").run(site.id, `SupDeptA_${suf}`).lastInsertRowid
    );
    const deptBId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Ops')").run(site.id, `SupDeptB_${suf}`).lastInsertRowid
    );

    const insertCall = db.prepare(
      `INSERT INTO logical_calls (
        correlation_key, pbx_id, site_id, direction, outcome, started_at, ended_at,
        total_duration_sec, calling_party, called_party, dialed_digits, normalized_number,
        destination_type, department_id, billing_status, base_cost_centavos, subscriber_charge_centavos, leg_count
      ) VALUES (?, ?, ?, 'OUTBOUND', 'ANSWERED', '2026-12-10 09:00:00', '2026-12-10 09:02:00', 120, '2101', 'T001', ?, ?, 'MOBILE', ?, 'RATED', 1000, 1200, 1)`
    );
    const callAId = Number(insertCall.run(`SUPA-${suf}`, pbx.id, site.id, `091700${suf % 100000}`, `091700${suf % 100000}`, deptAId).lastInsertRowid);
    const callBId = Number(insertCall.run(`SUPB-${suf}`, pbx.id, site.id, `091800${suf % 100000}`, `091800${suf % 100000}`, deptBId).lastInsertRowid);

    const alertAId = Number(
      db.prepare("INSERT INTO alert_events (alert_rule_id, logical_call_id, pbx_id, severity, title, details, acknowledged) VALUES (?, ?, ?, 'high', 'Dept A alert', 'Test alert A', 0)")
        .run(rule.id, callAId, pbx.id).lastInsertRowid
    );
    const alertBId = Number(
      db.prepare("INSERT INTO alert_events (alert_rule_id, logical_call_id, pbx_id, severity, title, details, acknowledged) VALUES (?, ?, ?, 'high', 'Dept B alert', 'Test alert B', 0)")
        .run(rule.id, callBId, pbx.id).lastInsertRowid
    );

    const supAUser = `sup_a_${suf}`;
    const supUnUser = `sup_un_${suf}`;
    const supAId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Sup A', 'supa@test.local', 'Supervisor', ?, ?, 1)")
        .run(supAUser, deptAId, hashPassword('SupPass!123')).lastInsertRowid
    );
    const supUnId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Sup Unassigned', 'supu@test.local', 'Supervisor', NULL, ?, 1)")
        .run(supUnUser, hashPassword('SupPass!123')).lastInsertRowid
    );

    const supAToken = signToken({ id: supAId, username: supAUser, fullName: 'Sup A', email: 'supa@test.local', role: 'Supervisor', departmentId: deptAId });
    const supUnToken = signToken({ id: supUnId, username: supUnUser, fullName: 'Sup Unassigned', email: 'supu@test.local', role: 'Supervisor', departmentId: null });

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    try {
      const supACalls = (await (await fetch(`${baseUrl}/calls?limit=100`, { headers: { Authorization: `Bearer ${supAToken}` } })).json()) as {
        items: Array<{ id: number; department_id: number }>;
      };
      expect(supACalls.items.some((c) => c.id === callAId)).toBe(true);
      expect(supACalls.items.some((c) => c.id === callBId)).toBe(false);
      expect(supACalls.items.every((c) => c.department_id === deptAId)).toBe(true);

      const supARep = (await (
        await fetch(`${baseUrl}/reports/preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${supAToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reportType: 'detailed_calls', groupBy: 'call' }),
        })
      ).json()) as { totalCalls: number };
      expect(supARep.totalCalls).toBe(1);

      const supACb = (await (await fetch(`${baseUrl}/accounting/chargeback`, { headers: { Authorization: `Bearer ${supAToken}` } })).json()) as {
        rows: Array<{ departmentId: number }>;
      };
      expect(supACb.rows.every((r) => r.departmentId === deptAId)).toBe(true);

      const supAAlerts = (await (await fetch(`${baseUrl}/alerts`, { headers: { Authorization: `Bearer ${supAToken}` } })).json()) as {
        events: Array<{ id: number }>;
      };
      expect(supAAlerts.events.some((e) => e.id === alertAId)).toBe(true);
      expect(supAAlerts.events.some((e) => e.id === alertBId)).toBe(false);

      const ackOwn = await fetch(`${baseUrl}/alerts/${alertAId}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${supAToken}` },
      });
      expect(ackOwn.status).toBe(200);

      const ackOther = await fetch(`${baseUrl}/alerts/${alertBId}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${supAToken}` },
      });
      expect(ackOther.status).toBe(403);

      // Unassigned Supervisor fails closed with empty results across endpoints
      const unCalls = (await (await fetch(`${baseUrl}/calls`, { headers: { Authorization: `Bearer ${supUnToken}` } })).json()) as {
        total: number;
        items: unknown[];
      };
      expect(unCalls.total).toBe(0);
      expect(unCalls.items).toHaveLength(0);

      const unRep = (await (
        await fetch(`${baseUrl}/reports/preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${supUnToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ reportType: 'detailed_calls', groupBy: 'call' }),
        })
      ).json()) as { totalCalls: number };
      expect(unRep.totalCalls).toBe(0);

      const unCb = (await (await fetch(`${baseUrl}/accounting/chargeback`, { headers: { Authorization: `Bearer ${supUnToken}` } })).json()) as {
        rows: unknown[];
      };
      expect(unCb.rows).toHaveLength(0);

      const unAlerts = (await (await fetch(`${baseUrl}/alerts`, { headers: { Authorization: `Bearer ${supUnToken}` } })).json()) as {
        events: unknown[];
      };
      expect(unAlerts.events).toHaveLength(0);
    } finally {
      db.prepare('DELETE FROM alert_events WHERE id IN (?, ?)').run(alertAId, alertBId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(callAId, callBId);
      db.prepare('DELETE FROM audit_logs WHERE username IN (?, ?)').run(supAUser, supUnUser);
      db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(supAId, supUnId);
      db.prepare('DELETE FROM departments WHERE id IN (?, ?)').run(deptAId, deptBId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps public/assets free of internal md, mp4, and html files and preserves the Mitel PDF manual', () => {
    const publicAssetsDir = path.join(process.cwd(), 'public', 'assets');
    const foundForbidden: string[] = [];
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(md|mp4|html)$/i.test(entry.name)) foundForbidden.push(path.relative(process.cwd(), full));
      }
    };
    walk(publicAssetsDir);
    expect(foundForbidden).toEqual([]);
    expect(fs.existsSync(path.join(publicAssetsDir, 'docs', 'SMDR_Options_MIVB.pdf'))).toBe(true);
  });

  it('does not trust the Origin header when determining HTTPS for cookie security', () => {
    const plainHttpWithHttpsOrigin = {
      secure: false,
      get: (name: string) => {
        if (name.toLowerCase() === 'origin') return 'https://attacker.example';
        return undefined;
      },
    } as unknown as express.Request;
    expect(isHttpsRequest(plainHttpWithHttpsOrigin)).toBe(false);

    const proxiedHttps = {
      secure: false,
      get: (name: string) => (name.toLowerCase() === 'x-forwarded-proto' ? 'https' : undefined),
    } as unknown as express.Request;
    expect(isHttpsRequest(proxiedHttps)).toBe(true);

    const untrustedProtoSpoof = {
      secure: false,
      socket: { remoteAddress: '203.0.113.10' },
      get: (name: string) => (name.toLowerCase() === 'x-forwarded-proto' ? 'https' : undefined),
    } as unknown as express.Request;
    expect(isHttpsRequest(untrustedProtoSpoof)).toBe(false);

    const untrustedHostSpoof = {
      method: 'POST',
      socket: { remoteAddress: '203.0.113.10' },
      get: (name: string) => {
        const key = name.toLowerCase();
        if (key === 'origin') return 'https://attacker.example';
        if (key === 'x-forwarded-host') return 'attacker.example';
        if (key === 'host') return '127.0.0.1:3000';
        return undefined;
      },
    } as unknown as express.Request;
    expect(verifyCookieCsrf(untrustedHostSpoof)).toBe(false);
  });

  it('restricts raw SMDR read endpoints by role and scopes report catalog in SQL beyond 60 global jobs', async () => {
    initSchema();
    seedInitialData();
    const site = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const deptAId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Audit')").run(site.id, `AuditDeptA-${suffix}`).lastInsertRowid
    );
    const deptBId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Audit')").run(site.id, `AuditDeptB-${suffix}`).lastInsertRowid
    );
    const empUser = `smdr-emp-${suffix}`;
    const mgrUser = `smdr-mgr-${suffix}`;
    const audUser = `smdr-aud-${suffix}`;
    const billUser = `smdr-bill-${suffix}`;
    const pwHash = hashPassword('StrongPass!2026');
    const empId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Emp', ?, 'Employee', ?, ?, 1)").run(empUser, `${empUser}@example.test`, pwHash, deptAId).lastInsertRowid
    );
    const mgrId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Mgr', ?, 'Department Manager', ?, ?, 1)").run(mgrUser, `${mgrUser}@example.test`, pwHash, deptAId).lastInsertRowid
    );
    const audId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Aud', ?, 'Auditor', ?, NULL, 1)").run(audUser, `${audUser}@example.test`, pwHash).lastInsertRowid
    );
    const billId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Bill', ?, 'Billing Administrator', ?, NULL, 1)").run(billUser, `${billUser}@example.test`, pwHash).lastInsertRowid
    );
    const insertedJobIds: number[] = [];

    try {
      const empToken = signToken({ id: empId, username: empUser, fullName: 'Emp', email: `${empUser}@example.test`, role: 'Employee', departmentId: deptAId });
      const mgrToken = signToken({ id: mgrId, username: mgrUser, fullName: 'Mgr', email: `${mgrUser}@example.test`, role: 'Department Manager', departmentId: deptAId });
      const audToken = signToken({ id: audId, username: audUser, fullName: 'Aud', email: `${audUser}@example.test`, role: 'Auditor', departmentId: null });
      const billToken = signToken({ id: billId, username: billUser, fullName: 'Bill', email: `${billUser}@example.test`, role: 'Billing Administrator', departmentId: null });

      for (const endpoint of ['/smdr/errors', '/smdr/stream', '/smdr/locked-held']) {
        expect((await fetch(`${baseUrl}${endpoint}`, { headers: { Authorization: `Bearer ${empToken}` } })).status).toBe(403);
        expect((await fetch(`${baseUrl}${endpoint}`, { headers: { Authorization: `Bearer ${mgrToken}` } })).status).toBe(403);
        expect((await fetch(`${baseUrl}${endpoint}`, { headers: { Authorization: `Bearer ${audToken}` } })).status).toBe(200);
        expect((await fetch(`${baseUrl}${endpoint}`, { headers: { Authorization: `Bearer ${billToken}` } })).status).toBe(200);
      }

      // Insert 1 Dept A job followed by 65 Dept B jobs and 1 malformed JSON job
      const deptAJobId = Number(
        db
          .prepare(
            "INSERT INTO report_jobs (report_type, format, status, filters_json, file_name, row_count, generated_by) VALUES ('detailed_calls', 'csv', 'completed', ?, ?, 1, ?)"
          )
          .run(JSON.stringify({ departmentId: deptAId }), `dept-a-${suffix}.csv`, mgrUser).lastInsertRowid
      );
      insertedJobIds.push(deptAJobId);

      const badJsonJobId = Number(
        db
          .prepare(
            "INSERT INTO report_jobs (report_type, format, status, filters_json, file_name, row_count, generated_by) VALUES ('detailed_calls', 'csv', 'completed', '{not-json', ?, 0, 'admin')"
          )
          .run(`bad-${suffix}.csv`).lastInsertRowid
      );
      insertedJobIds.push(badJsonJobId);

      const insertDeptBJob = db.prepare(
        "INSERT INTO report_jobs (report_type, format, status, filters_json, file_name, row_count, generated_by) VALUES ('detailed_calls', 'csv', 'completed', ?, ?, 1, 'admin')"
      );
      for (let i = 0; i < 65; i++) {
        const id = Number(
          insertDeptBJob.run(JSON.stringify({ departmentId: deptBId }), `dept-b-${suffix}-${i}.csv`).lastInsertRowid
        );
        insertedJobIds.push(id);
      }

      const mgrCatalogRes = await fetch(`${baseUrl}/reports/catalog`, {
        headers: { Authorization: `Bearer ${mgrToken}` },
      });
      expect(mgrCatalogRes.status).toBe(200);
      const mgrCatalog = (await mgrCatalogRes.json()) as { jobs: Array<{ id: number; filters_json: string }> };
      expect(mgrCatalog.jobs.some((j) => j.id === deptAJobId)).toBe(true);
      expect(mgrCatalog.jobs.every((j) => JSON.parse(j.filters_json).departmentId === deptAId)).toBe(true);
    } finally {
      if (insertedJobIds.length > 0) {
        const placeholders = insertedJobIds.map(() => '?').join(',');
        db.prepare(`DELETE FROM report_jobs WHERE id IN (${placeholders})`).run(...insertedJobIds);
      }
      db.prepare('DELETE FROM users WHERE id IN (?, ?, ?, ?)').run(empId, mgrId, audId, billId);
      db.prepare('DELETE FROM departments WHERE id IN (?, ?)').run(deptAId, deptBId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('requires department for Supervisor creation, restricts tariff impact preview, and enforces .db on backup downloads', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const primarySite = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const deptId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Ops')").run(primarySite.id, `SupDept-${suffix}`).lastInsertRowid
    );
    const pwHash = hashPassword('Str0ngPass!123');
    const superAdminUser = `supadm-${suffix}`;
    const empUser = `emp-ip-${suffix}`;
    const mgrUser = `mgr-ip-${suffix}`;
    const billUser = `bill-ip-${suffix}`;
    const audUser = `aud-ip-${suffix}`;
    const newSupUser = `newsup-${suffix}`;
    const newSupNoDeptUser = `newsupnd-${suffix}`;

    const superAdminId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Super', ?, 'Super Administrator', ?, NULL, 1)").run(superAdminUser, `${superAdminUser}@example.test`, pwHash).lastInsertRowid
    );
    const empId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Emp', ?, 'Employee', ?, ?, 1)").run(empUser, `${empUser}@example.test`, pwHash, deptId).lastInsertRowid
    );
    const mgrId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Mgr', ?, 'Department Manager', ?, ?, 1)").run(mgrUser, `${mgrUser}@example.test`, pwHash, deptId).lastInsertRowid
    );
    const billId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Bill', ?, 'Billing Administrator', ?, NULL, 1)").run(billUser, `${billUser}@example.test`, pwHash).lastInsertRowid
    );
    const audId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Aud', ?, 'Auditor', ?, NULL, 1)").run(audUser, `${audUser}@example.test`, pwHash).lastInsertRowid
    );

    const createdUserIds: number[] = [];
    try {
      const superToken = signToken({ id: superAdminId, username: superAdminUser, fullName: 'Super', email: `${superAdminUser}@example.test`, role: 'Super Administrator', departmentId: null });
      const empToken = signToken({ id: empId, username: empUser, fullName: 'Emp', email: `${empUser}@example.test`, role: 'Employee', departmentId: deptId });
      const mgrToken = signToken({ id: mgrId, username: mgrUser, fullName: 'Mgr', email: `${mgrUser}@example.test`, role: 'Department Manager', departmentId: deptId });
      const billToken = signToken({ id: billId, username: billUser, fullName: 'Bill', email: `${billUser}@example.test`, role: 'Billing Administrator', departmentId: null });
      const audToken = signToken({ id: audId, username: audUser, fullName: 'Aud', email: `${audUser}@example.test`, role: 'Auditor', departmentId: null });

      // N1: Supervisor requires departmentId on POST /admin/users
      const supNoDeptRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newSupNoDeptUser,
          fullName: 'Sup No Dept',
          email: `${newSupNoDeptUser}@example.test`,
          role: 'Supervisor',
          departmentId: null,
          password: 'ValidPassword123!',
        }),
      });
      expect(supNoDeptRes.status).toBe(400);

      const supWithDeptRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newSupUser,
          fullName: 'Sup With Dept',
          email: `${newSupUser}@example.test`,
          role: 'Supervisor',
          departmentId: deptId,
          password: 'ValidPassword123!',
        }),
      });
      expect(supWithDeptRes.status).toBe(201);
      const supCreated = (await supWithDeptRes.json()) as { id: number };
      createdUserIds.push(supCreated.id);

      // N2: POST /tariffs/impact-preview restricted to billing/audit/admin roles
      const plan = db.prepare('SELECT id FROM tariff_plans ORDER BY id ASC LIMIT 1').get() as { id: number };
      const previewBody = JSON.stringify({
        tariffPlanId: plan.id,
        effectiveFrom: '2099-01-01',
        patterns: [
          {
            rateName: 'Mobile Check',
            callType: 'MOBILE',
            pattern: '^09',
            priority: 10,
            initialChargeCentavos: 650,
            initialIntervalSec: 60,
            subsequentChargeCentavos: 650,
            subsequentIntervalSec: 60,
            subscriberMarkupPct: 0,
            minDurationSec: 0,
            connectionFeeCentavos: 0,
            minimumChargeCentavos: 0,
            fixedFeeCentavos: 0,
            roundingMode: 'ceil',
            taxPercent: 12,
            enabled: true,
          },
        ],
      });
      expect(
        (await fetch(`${baseUrl}/tariffs/impact-preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${empToken}`, 'Content-Type': 'application/json' },
          body: previewBody,
        })).status
      ).toBe(403);
      expect(
        (await fetch(`${baseUrl}/tariffs/impact-preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${mgrToken}`, 'Content-Type': 'application/json' },
          body: previewBody,
        })).status
      ).toBe(403);
      expect(
        (await fetch(`${baseUrl}/tariffs/impact-preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${billToken}`, 'Content-Type': 'application/json' },
          body: previewBody,
        })).status
      ).toBe(200);
      expect(
        (await fetch(`${baseUrl}/tariffs/impact-preview`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${audToken}`, 'Content-Type': 'application/json' },
          body: previewBody,
        })).status
      ).toBe(200);

      // N3: GET /admin/backups/:fileName rejects non-.db filenames
      const badBackupRes = await fetch(`${baseUrl}/admin/backups/not-a-db.txt`, {
        headers: { Authorization: `Bearer ${superToken}` },
      });
      expect(badBackupRes.status).toBe(400);
    } finally {
      for (const id of createdUserIds) {
        db.prepare('DELETE FROM users WHERE id = ?').run(id);
      }
      db.prepare('DELETE FROM users WHERE id IN (?, ?, ?, ?, ?)').run(superAdminId, empId, mgrId, billId, audId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('scopes GET /tariffs adjustments and call counts by department and bounds GET /pbx coverage window', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const primarySite = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const primaryPbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
    const openPeriod =
      (db.prepare("SELECT id FROM billing_periods WHERE status = 'open' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined) ??
      (() => {
        const id = Number(
          db.prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, '2098-01-01', '2098-01-31', 'open')").run(`2098-${String(Math.floor(Math.random() * 90) + 10)}`).lastInsertRowid
        );
        return { id };
      })();

    const deptAId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Ops')").run(primarySite.id, `TariffDeptA-${suffix}`).lastInsertRowid
    );
    const deptBId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Ops')").run(primarySite.id, `TariffDeptB-${suffix}`).lastInsertRowid
    );

    const pwHash = hashPassword('Str0ngPass!123');
    const mgrAUser = `mgra-t-${suffix}`;
    const unassignedUser = `unass-t-${suffix}`;
    const billUser = `bill-t-${suffix}`;
    const mgrAId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'MgrA', ?, 'Department Manager', ?, ?, 1)").run(mgrAUser, `${mgrAUser}@example.test`, pwHash, deptAId).lastInsertRowid
    );
    const unassignedId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Unass', ?, 'Supervisor', ?, NULL, 1)").run(unassignedUser, `${unassignedUser}@example.test`, pwHash).lastInsertRowid
    );
    const billId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, department_id, active) VALUES (?, 'Bill', ?, 'Billing Administrator', ?, NULL, 1)").run(billUser, `${billUser}@example.test`, pwHash).lastInsertRowid
    );

    const adjAId = Number(
      db.prepare("INSERT INTO billing_adjustments (billing_period_id, department_id, amount_centavos, reason, created_by) VALUES (?, ?, 500, ?, 'admin')").run(openPeriod.id, deptAId, `DeptA-${suffix}`).lastInsertRowid
    );
    const adjBId = Number(
      db.prepare("INSERT INTO billing_adjustments (billing_period_id, department_id, amount_centavos, reason, created_by) VALUES (?, ?, 9900, ?, 'admin')").run(openPeriod.id, deptBId, `DeptB-${suffix}`).lastInsertRowid
    );

    try {
      const mgrAToken = signToken({ id: mgrAId, username: mgrAUser, fullName: 'MgrA', email: `${mgrAUser}@example.test`, role: 'Department Manager', departmentId: deptAId });
      const unassignedToken = signToken({ id: unassignedId, username: unassignedUser, fullName: 'Unass', email: `${unassignedUser}@example.test`, role: 'Supervisor', departmentId: null });
      const billToken = signToken({ id: billId, username: billUser, fullName: 'Bill', email: `${billUser}@example.test`, role: 'Billing Administrator', departmentId: null });

      const mgrRes = await fetch(`${baseUrl}/tariffs`, { headers: { Authorization: `Bearer ${mgrAToken}` } });
      expect(mgrRes.status).toBe(200);
      const mgrJson = (await mgrRes.json()) as { adjustments: Array<{ id: number; department_id: number | null }> };
      expect(mgrJson.adjustments.some((a) => a.id === adjAId)).toBe(true);
      expect(mgrJson.adjustments.some((a) => a.id === adjBId)).toBe(false);
      expect(mgrJson.adjustments.every((a) => a.department_id === deptAId)).toBe(true);

      const unassRes = await fetch(`${baseUrl}/tariffs`, { headers: { Authorization: `Bearer ${unassignedToken}` } });
      expect(unassRes.status).toBe(200);
      const unassJson = (await unassRes.json()) as { adjustments: unknown[]; ratedCallCounts: Record<string, number> };
      expect(unassJson.adjustments).toEqual([]);
      expect(unassJson.ratedCallCounts).toEqual({});

      const billRes = await fetch(`${baseUrl}/tariffs`, { headers: { Authorization: `Bearer ${billToken}` } });
      expect(billRes.status).toBe(200);
      const billJson = (await billRes.json()) as { adjustments: Array<{ id: number }> };
      expect(billJson.adjustments.some((a) => a.id === adjAId)).toBe(true);
      expect(billJson.adjustments.some((a) => a.id === adjBId)).toBe(true);

      // A2: GET /pbx returns a 7-day coverage array per PBX using bounded query
      const pbxRes = await fetch(`${baseUrl}/pbx`, { headers: { Authorization: `Bearer ${billToken}` } });
      expect(pbxRes.status).toBe(200);
      const pbxJson = (await pbxRes.json()) as { coverage: Record<number, Array<{ date: string; hours: unknown[] }>> };
      expect(pbxJson.coverage[primaryPbx.id]?.length).toBe(7);
      expect(pbxJson.coverage[primaryPbx.id]?.[0]?.hours.length).toBe(24);
    } finally {
      db.prepare('DELETE FROM billing_adjustments WHERE id IN (?, ?)').run(adjAId, adjBId);
      db.prepare('DELETE FROM users WHERE id IN (?, ?, ?)').run(mgrAId, unassignedId, billId);
      db.prepare('DELETE FROM departments WHERE id IN (?, ?)').run(deptAId, deptBId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses COALESCE(lc.site_id, p.site_id) consistently across alert endpoints and returns clear user validation errors', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const primaryPbx = db.prepare('SELECT id, site_id FROM pbx_systems ORDER BY id LIMIT 1').get() as {
      id: number;
      site_id: number;
    };
    const enterpriseId = (db.prepare('SELECT enterprise_id FROM sites WHERE id = ?').get(primaryPbx.site_id) as {
      enterprise_id: number;
    }).enterprise_id;
    const otherSiteId = Number(
      db.prepare("INSERT INTO sites (enterprise_id, name, site_code) VALUES (?, ?, ?)").run(
        enterpriseId,
        `AlertSite-${suffix}`,
        `AS${String(Date.now()).slice(-6)}`
      ).lastInsertRowid
    );
    const callId = Number(
      db.prepare(
        `INSERT INTO logical_calls (correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec, direction, destination_type, outcome, billing_status, calling_party, called_party)
         VALUES (?, ?, ?, datetime('now'), datetime('now', '+60 seconds'), 60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '1001', '09171234567')`
      ).run(`alert-coalesce-${suffix}`, primaryPbx.id, otherSiteId).lastInsertRowid
    );
    const alertId = Number(
      db.prepare(
        `INSERT INTO alert_events (pbx_id, logical_call_id, severity, title, details, acknowledged)
         VALUES (?, ?, 'warning', ?, 'Reassigned site alert', 0)`
      ).run(primaryPbx.id, callId, `Alert-${suffix}`).lastInsertRowid
    );
    const superUser = `super-alert-${suffix}`;
    const superId = Number(
      db.prepare("INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, 'Super', ?, 'Super Administrator', ?, 1)").run(
        superUser,
        `${superUser}@example.test`,
        hashPassword('StrongPass!23')
      ).lastInsertRowid
    );

    try {
      const superToken = signToken({
        id: superId,
        username: superUser,
        fullName: 'Super',
        email: `${superUser}@example.test`,
        role: 'Super Administrator',
        departmentId: null,
      });

      // Alert belongs to otherSiteId (via lc.site_id), NOT primaryPbx.site_id
      const [oldSiteCountRes, newSiteCountRes, oldSiteListRes, newSiteListRes] = await Promise.all([
        fetch(`${baseUrl}/alerts/open-count?siteId=${primaryPbx.site_id}`, { headers: { Authorization: `Bearer ${superToken}` } }),
        fetch(`${baseUrl}/alerts/open-count?siteId=${otherSiteId}`, { headers: { Authorization: `Bearer ${superToken}` } }),
        fetch(`${baseUrl}/alerts?siteId=${primaryPbx.site_id}`, { headers: { Authorization: `Bearer ${superToken}` } }),
        fetch(`${baseUrl}/alerts?siteId=${otherSiteId}`, { headers: { Authorization: `Bearer ${superToken}` } }),
      ]);
      const oldSiteCount = (await oldSiteCountRes.json()) as { openAlerts: number };
      const newSiteCount = (await newSiteCountRes.json()) as { openAlerts: number };
      const oldSiteList = (await oldSiteListRes.json()) as { events: Array<{ id: number }> };
      const newSiteList = (await newSiteListRes.json()) as { events: Array<{ id: number }> };

      expect(newSiteCount.openAlerts).toBe(1);
      expect(oldSiteList.events.some((e) => e.id === alertId)).toBe(false);
      expect(newSiteList.events.some((e) => e.id === alertId)).toBe(true);
      expect(oldSiteList.events.filter((e) => e.id === alertId).length).toBe(0);
      expect(typeof oldSiteCount.openAlerts).toBe('number');

      // Acknowledge-all on primaryPbx.site_id must NOT acknowledge the alert owned by otherSiteId
      const ackOldRes = await fetch(`${baseUrl}/alerts/acknowledge-all`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: primaryPbx.site_id }),
      });
      expect(ackOldRes.status).toBe(200);
      const stillOpen = db.prepare('SELECT acknowledged FROM alert_events WHERE id = ?').get(alertId) as { acknowledged: number };
      expect(stillOpen.acknowledged).toBe(0);

      // Acknowledge-all on otherSiteId MUST acknowledge it
      const ackNewRes = await fetch(`${baseUrl}/alerts/acknowledge-all`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: otherSiteId }),
      });
      expect(ackNewRes.status).toBe(200);
      const nowAcked = db.prepare('SELECT acknowledged FROM alert_events WHERE id = ?').get(alertId) as { acknowledged: number };
      expect(nowAcked.acknowledged).toBe(1);

      // POST /admin/users returns field-specific Zod validation message
      const badUserRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'ab',
          fullName: 'Test User',
          email: 'valid@example.test',
          role: 'Auditor',
          password: 'ValidPassword!1',
        }),
      });
      expect(badUserRes.status).toBe(400);
      const badUserJson = (await badUserRes.json()) as { error: string };
      expect(badUserJson.error).toContain('Username');

      // POST /organization/sites returns field-specific Zod validation message
      const badSiteRes = await fetch(`${baseUrl}/organization/sites`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'A', siteCode: 'BAD', homeAreaCode: '02', timezone: 'Asia/Manila' }),
      });
      expect(badSiteRes.status).toBe(400);
      const badSiteJson = (await badSiteRes.json()) as { error: string };
      expect(badSiteJson.error).toContain('Site name');

      // POST /organization/cost-centers returns field-specific Zod validation message
      const badCcRes = await fetch(`${baseUrl}/organization/cost-centers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'X', name: 'Short Code CC' }),
      });
      expect(badCcRes.status).toBe(400);
      const badCcJson = (await badCcRes.json()) as { error: string };
      expect(badCcJson.error).toContain('Cost center code');

      // POST /organization/extensions returns field-specific Zod validation message
      const badExtRes = await fetch(`${baseUrl}/organization/extensions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: 1, extensionNumber: '1' }),
      });
      expect(badExtRes.status).toBe(400);
      const badExtJson = (await badExtRes.json()) as { error: string };
      expect(badExtJson.error).toContain('Extension number');

      // POST /organization/trunk-groups returns field-specific Zod validation message
      const badTgRes = await fetch(`${baseUrl}/organization/trunk-groups`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: 1, groupCode: 'T1', name: 'A' }),
      });
      expect(badTgRes.status).toBe(400);
      const badTgJson = (await badTgRes.json()) as { error: string };
      expect(badTgJson.error).toContain('Trunk group name');

      // Whitespace-only tariff plan name must be rejected with 400 instead of inserting ""
      const badPlanRes = await fetch(`${baseUrl}/tariffs/plans`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '   ' }),
      });
      expect(badPlanRes.status).toBe(400);
      const badPlanJson = (await badPlanRes.json()) as { error: string };
      expect(badPlanJson.error).toContain('Tariff plan name');

      // Whitespace-only PBX name must be rejected with 400
      const badPbxRes = await fetch(`${baseUrl}/pbx`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteId: otherSiteId, name: '   ', ipAddress: '127.0.0.1', systemId: 'S1' }),
      });
      expect(badPbxRes.status).toBe(400);
      const badPbxJson = (await badPbxRes.json()) as { error: string };
      expect(badPbxJson.error).toContain('PBX controller name');

      // Whitespace-only area code name must be rejected with 400
      const badAreaRes = await fetch(`${baseUrl}/organization/area-codes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ areaCode: '099', areaName: '   ', subscriberLength: 7 }),
      });
      expect(badAreaRes.status).toBe(400);
      const badAreaJson = (await badAreaRes.json()) as { error: string };
      expect(badAreaJson.error).toContain('Area name');

      // PUT /organization/enterprise returns field-specific Zod validation message
      const badEntRes = await fetch(`${baseUrl}/organization/enterprise`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'A' }),
      });
      expect(badEntRes.status).toBe(400);
      const badEntJson = (await badEntRes.json()) as { error: string };
      expect(badEntJson.error).toContain('Enterprise name');

      // POST /organization/account-codes returns field-specific Zod validation message
      const badAcctRes = await fetch(`${baseUrl}/organization/account-codes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'AC1', description: 'X' }),
      });
      expect(badAcctRes.status).toBe(400);
      const badAcctJson = (await badAcctRes.json()) as { error: string };
      expect(badAcctJson.error).toContain('Account code description');

      // POST /smdr/reprocess returns actionable 400 when no target records are specified
      const badReprocRes = await fetch(`${baseUrl}/smdr/reprocess`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(badReprocRes.status).toBe(400);
      const badReprocJson = (await badReprocRes.json()) as { error: string };
      expect(badReprocJson.error).toContain('quarantined record');

      // POST /organization/departments rejects case-insensitive cost center duplicates cleanly with 409
      const mixedCaseCode = `cc-ci-${Date.now()}`;
      const ccId = Number(
        db.prepare('INSERT INTO cost_centers (code, name) VALUES (?, ?)').run(mixedCaseCode, 'Legacy Mixed CC').lastInsertRowid
      );
      try {
        const dupCcRes = await fetch(`${baseUrl}/organization/departments`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${superToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            siteId: otherSiteId,
            name: 'Finance Test',
            division: 'Finance',
            costCenterCode: mixedCaseCode,
          }),
        });
        expect(dupCcRes.status).toBe(409);
      } finally {
        db.prepare('DELETE FROM cost_centers WHERE id = ?').run(ccId);
      }
    } finally {
      db.prepare('DELETE FROM alert_events WHERE id = ?').run(alertId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      db.prepare('DELETE FROM users WHERE id = ?').run(superId);
      db.prepare('DELETE FROM sites WHERE id = ?').run(otherSiteId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('validates HTTP PORT range, guards accounting mutations, and enforces integer retention inputs (Pass 28)', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    expect(serverSrc).toContain('Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 3000');

    const accountingSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(accountingSrc).toContain('if (creatingPeriod) return;');
    expect(accountingSrc).toMatch(/if \(lockingPeriod(\s*\|\|\s*savingAdjustment\s*\|\|\s*applyingMarkup)?\) return;/);
    expect(accountingSrc).toMatch(/if \(!currentPeriod \|\| currentPeriod\.status === 'locked' \|\| savingAdjustment(\s*\|\|\s*lockingPeriod)?\) return;/);
    expect(accountingSrc).toContain('aria-label="Billing period (YYYY-MM)"');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toContain('Math.max(0, Math.min(3650, Math.round(Number(e.target.value) || 0)))');
    expect(adminSrc).toContain('Math.max(0, Math.min(365, Math.round(Number(e.target.value) || 0)))');
  });

  it('invalidates stale audit requests, guards reconciliation unmounts, commits sliders on blur, and labels controls (Pass 29)', () => {
    const auditSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AuditLogsView.tsx'), 'utf8');
    expect(auditSrc).toMatch(/if \(invalidDateRange\) \{\s*loadSeqRef\.current \+= 1;\s*setLoading\(false\);/);
    expect(auditSrc).toContain('aria-label="Search audit logs"');

    const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    const mountedDetailMatches = reconSrc.match(/if \(!mountedRef\.current \|\| seq !== detailSeqRef\.current\) return;/g) ?? [];
    const mountedPreviewMatches = reconSrc.match(/if \(!mountedRef\.current \|\| seq !== previewSeqRef\.current\) return;/g) ?? [];
    expect(mountedDetailMatches.length).toBeGreaterThanOrEqual(2);
    expect(mountedPreviewMatches.length).toBeGreaterThanOrEqual(2);
    expect(reconSrc).toContain('if (mountedRef.current && seq === detailSeqRef.current)');
    expect(reconSrc).toContain('if (mountedRef.current && seq === previewSeqRef.current)');

    const accountingSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(accountingSrc).toContain('htmlFor="new-tariff-plan-name"');
    expect(accountingSrc).toContain('htmlFor="new-tariff-plan-desc"');
    expect(accountingSrc).toContain('htmlFor="new-tariff-plan-vat"');

    const smdrSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(smdrSrc).toContain("aria-label={canManageSmdr ? 'Reprocess profile' : 'Profile specification'}");
    expect(smdrSrc).toContain('aria-label="Paste raw SMDR records"');

    const appearanceSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/WorkspaceAppearancePopover.tsx'), 'utf8');
    const blurCommitMatches = appearanceSrc.match(/onBlur=\{\(e\) => \{\s*if \(!canPersistServer \|\| !sliderDirtyRef\.current\) return;/g) ?? [];
    expect(blurCommitMatches.length).toBe(2);
  });

  it('guards remaining create, delete, threshold, test-connectivity, and assignment mutations against double-submit (Pass 30)', () => {
    const accountingSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(accountingSrc).toMatch(/async function handleDeletePlan\(plan: TariffPlan\) \{\s*if \(deletingPlan \|\| updatingPlanId !== null\) return;/);

    const reportsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(reportsSrc).toMatch(/async function handleSaveRuleThreshold\(rule: AlertRule\) \{\s*if \(savingRuleId !== null\) return;/);

    const callsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/CallRecordsView.tsx'), 'utf8');
    expect(callsSrc).toContain('if (!employeeIdStr || assigningUnknownKey !== null) return;');

    const pbxSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/PbxOrganizationView.tsx'), 'utf8');
    const deleteGuards = pbxSrc.match(/if \(deletingKey !== null\) return;/g) ?? [];
    expect(deleteGuards.length).toBeGreaterThanOrEqual(7);
    expect(pbxSrc).toContain('if (creatingEmployee) return;');
    expect(pbxSrc).toContain('if (creatingExtension) return;');
    expect(pbxSrc).toContain('if (addingAreaCode) return;');
    expect(pbxSrc).toContain('if (testingPbxId !== null) return;');
    expect(pbxSrc).toMatch(/async function handleUnassignExtension\(id: number, extNumber: string\) \{\s*if \(assigningExtId !== null\) return;/);
    expect(pbxSrc).toContain("{testingPbxId === selectedPbx.id ? 'Testing...' : 'Test connection'}");
    expect(pbxSrc).toContain("{creatingEmployee ? 'Adding...' : 'Add Employee'}");
    expect(pbxSrc).toContain("{creatingExtension ? 'Adding...' : 'Add Extension'}");
    expect(pbxSrc).toContain("{addingAreaCode ? 'Adding...' : 'Add Area Code'}");
  });

  it('neutralizes leading-whitespace CSV formula payloads and disables login/bootstrap controls while busy (Pass 31)', () => {
    expect(escapeCsvCell('  =1+1')).toBe("'  =1+1");
    expect(escapeCsvCell(' +cmd|calc')).toBe("' +cmd|calc");
    expect(escapeCsvCell(' -1+1')).toBe("' -1+1");
    expect(escapeCsvCell('  @SUM(1,2)')).toBe('"\'  @SUM(1,2)"');
    expect(escapeCsvCell('\n=1+1')).toBe('"\'\n=1+1"');
    expect(escapeCsvCell('-12.5')).toBe('-12.5');
    expect(escapeCsvCell('-')).toBe('-');

    const loginFormSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/login/LoginForm.tsx'), 'utf8');
    const disabledCount = (loginFormSrc.match(/disabled=\{isBusy\}/g) ?? []).length;
    expect(disabledCount).toBeGreaterThanOrEqual(14);
    expect(loginFormSrc).toMatch(/<button\s+type="button"\s+disabled=\{isBusy\}\s+onClick=\{\(\) => onModeChange/);

    const authGateSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AuthGate.tsx'), 'utf8');
    expect(authGateSrc).toMatch(/function handleSoftkeyClear\(\) \{\s*if \(submittingRef\.current \|\| authPhase === 'success'\) return;/);
    expect(authGateSrc).toMatch(/onModeChange=\{\(nextMode\) => \{\s*if \(submittingRef\.current \|\| authPhase === 'success'\) return;/);
  });

  it('disables modal/form controls during requests, bounds HTTP error status, and fails missing report attachments (Pass 32)', async () => {
    const cpSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ChangePasswordModal.tsx'), 'utf8');
    expect((cpSrc.match(/disabled=\{saving\}/g) ?? []).length).toBeGreaterThanOrEqual(9);

    const deliverySrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DeliverySettingsPanel.tsx'), 'utf8');
    expect(deliverySrc).toContain('if (!canEdit || saving || testingChannel !== null) return;');
    expect(deliverySrc).toContain('<fieldset disabled={!canEdit || saving || testingChannel !== null}');

    const taggingSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/UnknownTaggingModals.tsx'), 'utf8');
    expect((taggingSrc.match(/<fieldset disabled=\{saving\}/g) ?? []).length).toBe(3);

    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    expect(serverSrc).toContain('errObj.status >= 400 && errObj.status <= 599');

    const { dispatchSmtpEmail } = await import('../src/server/notifications.ts');
    const missingAttachRes = await dispatchSmtpEmail(
      {
        id: 1,
        smtp_enabled: 1,
        smtp_host: '127.0.0.1',
        smtp_port: 2525,
        smtp_secure: 'none',
        smtp_username: '',
        smtp_password_enc: null,
        smtp_from: 'alerts@example.com',
        smtp_reject_unauthorized: 1,
        webhook_enabled: 0,
        webhook_format: 'json',
        webhook_url: '',
        webhook_secret_enc: null,
        webhook_allow_http: 0,
        alerts_email_enabled: 0,
        alerts_webhook_enabled: 0,
        alerts_min_severity: 'warning',
        alerts_recipients: '',
        alerts_cooldown_sec: 300,
        updated_by: null,
        updated_at: new Date().toISOString(),
      },
      {
        to: ['ops@example.com'],
        subject: 'Scheduled Report',
        text: 'Attached report',
        attachmentPath: path.join(process.cwd(), 'package.json'),
        attachmentName: 'report.csv',
      }
    );
    expect(missingAttachRes.ok).toBe(false);
    expect(missingAttachRes.error).toMatch(/attachment is missing or unavailable/i);
  });

  it('guards in-flight admin/SMDR/reconciliation controls and audit log Enter search validation (Pass 33)', () => {
    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toContain('if (retentionLoading || retentionSaving || retentionRunning) return false;');
    expect(adminSrc).toContain('if (retentionSaving || retentionRunning) return;');
    expect(adminSrc).toContain('if (retentionRunning || retentionSaving) return;');
    expect((adminSrc.match(/disabled=\{resetSaving\}/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect((adminSrc.match(/disabled=\{creatingUser\}/g) ?? []).length).toBeGreaterThanOrEqual(7);
    expect((adminSrc.match(/disabled=\{restoring\}/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(adminSrc).toContain('<fieldset disabled={isAuditor || retentionSaving || retentionRunning}');
    expect(adminSrc).toMatch(/archiveBeforePurge:\s*e\.target\.checked[\s\S]{0,80}setConfirmRetentionRun\(false\);/);

    const smdrSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(smdrSrc).toContain('if (burstSending) return;');
    expect(smdrSrc).toContain('if (importingPaste || uploadingFile) return;');
    expect(smdrSrc).toContain('if (uploadingFile || importingPaste) return;');
    expect((smdrSrc.match(/disabled=\{reprocessingAll \|\| reprocessingId !== null\}/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((smdrSrc.match(/disabled=\{importingPaste \|\| uploadingFile\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(smdrSrc).toContain('disabled={uploadingFile || importingPaste}');

    const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    expect(reconSrc).toContain('if (importing || previewing) return;');
    expect(reconSrc).toContain('<fieldset disabled={importing}');

    const auditSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AuditLogsView.tsx'), 'utf8');
    expect(auditSrc).toMatch(/onKeyDown=\{\(e\) => \{\s*if \(e\.key === 'Enter'\) \{\s*if \(invalidDateRange\) return;/);
  });

  it('normalizes UTC alert timestamps, guards schedule/rule/tariff/org mutations, and rejects blank markup (Pass 34)', () => {
    const raSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(raSrc).toContain('`${trimmed.replace(\' \', \'T\')}Z`');
    expect(raSrc).toContain('if (updatingScheduleId !== null || runningScheduleId !== null || runningDueSchedules) return;');
    expect(raSrc).toContain('if (runningScheduleId !== null || runningDueSchedules || updatingScheduleId !== null) return;');
    expect(raSrc).toContain('if (runningDueSchedules || runningScheduleId !== null || updatingScheduleId !== null) return;');
    expect(raSrc).toContain('<fieldset disabled={savingSchedule}');
    expect((raSrc.match(/if \(savingRuleId !== null\) return;/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((raSrc.match(/disabled=\{!canManageSchedules \|\| savingRuleId !== null\}/g) ?? []).length).toBeGreaterThanOrEqual(4);

    const accSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(accSrc).toContain('if (rerating || savingVersion) return;');
    expect(accSrc).toContain('if (lockingPeriod || savingAdjustment || applyingMarkup) return;');
    expect(accSrc).toContain('if (!currentPeriod || currentPeriod.status === \'locked\' || savingAdjustment || lockingPeriod) return;');
    expect(accSrc).toContain('if (!currentPeriod || currentPeriod.status === \'locked\' || applyingMarkup || lockingPeriod) return;');
    expect(accSrc).toContain('if (savingVersion || rerating || !selectedPlan || draftPatterns.length === 0) return false;');
    expect(accSrc).toContain('markupPct.trim() === \'\' ||');
    expect(accSrc).toContain('<fieldset disabled={savingPlan}');

    const pbxSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/PbxOrganizationView.tsx'), 'utf8');
    expect(pbxSrc).toContain('const createdSiteName = newSitePbxForm.siteName.trim();');
    expect(pbxSrc).toContain('const createdExtNumber = newExtNumber;');
    expect((pbxSrc.match(/if \(inlineUpdatingKey !== null\) return;/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(pbxSrc).toContain('<fieldset disabled={!canManageInfra || savingEnterprise}');
  });

  it('normalizes date-only/zoned timestamps safely, uses unique ConfirmDialog IDs, guards drawer clipboard copy, and resets route on sign-out (Pass 35)', () => {
    const accSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(accSrc).toContain('if (/^\\d{4}-\\d{2}-\\d{2}$/.test(trimmed))');
    expect(accSrc).toContain('else if (/(Z|[+-]\\d{2}:?\\d{2})$/i.test(trimmed))');

    const pbxSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/PbxOrganizationView.tsx'), 'utf8');
    expect(pbxSrc).toContain('if (/^\\d{4}-\\d{2}-\\d{2}$/.test(trimmed))');
    expect(pbxSrc).toContain('/(Z|[+-]\\d{2}:?\\d{2})$/i.test(trimmed)');

    const schedSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/reportScheduler.ts'), 'utf8');
    expect(schedSrc).toContain('const hasZone = /(Z|[+-]\\d{2}:?\\d{2})$/i.test(withT);');

    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect(routesSrc).toContain('const normalizedLastIso = /(Z|[+-]\\d{2}:?\\d{2})$/i.test(withT) ? withT : `${withT}Z`;');

    const confirmSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ConfirmDialog.tsx'), 'utf8');
    expect(confirmSrc).toContain('useId()');
    expect(confirmSrc).toContain('aria-labelledby={titleId}');
    expect(confirmSrc).toContain('aria-describedby={descId}');
    expect(confirmSrc).not.toContain('id="confirm-dialog-title"');

    const drawerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CallDetailDrawer.tsx'), 'utf8');
    expect(drawerSrc).toContain('const mountedRef = useRef(true);');
    expect((drawerSrc.match(/if \(!mountedRef\.current\) return;/g) ?? []).length).toBeGreaterThanOrEqual(2);

    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSrc).toContain("if (window.location.pathname !== '/' || window.location.search)");
    expect(appSrc).toContain("window.history.replaceState(null, '', '/');");
  });

  it('blocks trailing-dot metadata hosts, parses whitespace-prefixed quoted CSV cells, rotates spool atomically on POSIX, normalizes collector received_at, and guards AuthGate/LoginForm async states (Pass 36)', () => {
    expect(validateWebhookUrl('https://metadata.google.internal./computeMetadata/v1/').ok).toBe(false);
    expect(validateWebhookUrl('https://metadata.goog./').ok).toBe(false);
    expect(validateWebhookUrl('https://hooks.example.com/alerts').ok).toBe(true);

    expect(parseDelimitedRow('a, "Smith, John", b')).toEqual(['a', 'Smith, John', 'b']);
    expect(parseDelimitedRow('1, "Quoted ""val""", 2')).toEqual(['1', 'Quoted "val"', '2']);

    const collectorSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/smdr/collector.ts'), 'utf8');
    expect(collectorSrc).toContain("if (process.platform === 'win32' && fs.existsSync(rotated)) fs.unlinkSync(rotated);");
    expect(collectorSrc).toContain('function parseReceivedDate(raw: string | null | undefined): Date');
    expect((collectorSrc.match(/parseReceivedDate\(/g) ?? []).length).toBeGreaterThanOrEqual(3);

    const authGateSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AuthGate.tsx'), 'utf8');
    expect(authGateSrc).toContain('const mountedRef = useRef(true);');
    expect((authGateSrc.match(/if \(!mountedRef\.current\) return;/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(authGateSrc).toMatch(/if \(mountedRef\.current\) \{\s*setSubmitting\(false\);\s*\}/);

    const loginFormSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/login/LoginForm.tsx'), 'utf8');
    expect((loginFormSrc.match(/disabled=\{isBusy\}/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('normalizes date-only notification timestamps, validates notification enum settings, parses bare ISO timestamps as UTC, and guards CallRecordsView unknown-extension controls (Pass 37)', () => {
    expect(normalizeIsoTimestamp('2026-12-27')).toBe('2026-12-27T00:00:00.000Z');
    expect(normalizeIsoTimestamp('2026-12-27 08:30:00')).toBe('2026-12-27T08:30:00.000Z');
    expect(normalizeIsoTimestamp('2026-12-27T08:30:00+08:00')).toBe('2026-12-27T00:30:00.000Z');

    expect(() =>
      updateNotificationSettings({ smtpSecure: 'invalid' as 'starttls' }, 'test')
    ).toThrow(/SMTP security mode/i);
    expect(() =>
      updateNotificationSettings({ webhookFormat: 'xml' as 'json' }, 'test')
    ).toThrow(/webhook format/i);
    expect(() =>
      updateNotificationSettings({ alertsMinSeverity: 'urgent' as 'warning' }, 'test')
    ).toThrow(/minimum severity/i);

    expect(formatTimestamp('2026-12-04T23:05:14', 'Asia/Manila')).toBe('2026-12-05 07:05:14');
    expect(formatTimestamp('2026-12-04 23:05:14+00:00', 'Asia/Manila')).toBe('2026-12-05 07:05:14');
    expect(formatTimestamp('2026-12-05', 'America/New_York')).toBe('2026-12-05');

    const callsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/CallRecordsView.tsx'), 'utf8');
    expect((callsSrc.match(/disabled=\{assigningUnknownKey !== null\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(callsSrc).toContain('if (mountedRef.current) setAssigningUnknownKey(null);');
  });

  it('catches site-locked billing adjustments via employee department, validates all rows before unassigning, and guards/sizes CallRecordsView pagination bars (Pass 38)', () => {
    const entId = Number(
      db.prepare("INSERT INTO enterprises (name, currency, timezone) VALUES ('Pass38 Ent', 'PHP', 'Asia/Manila')").run().lastInsertRowid
    );
    const siteId = Number(
      db.prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code, timezone) VALUES (?, 'Pass38 Site', 'P38-SITE', '02', 'Asia/Manila')").run(entId).lastInsertRowid
    );
    const deptId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, 'Pass38 Dept', 'Ops')").run(siteId).lastInsertRowid
    );
    const empId = Number(
      db.prepare("INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES ('P38-EMP', 'Pass38 User', ?, NULL)").run(deptId).lastInsertRowid
    );
    const pbxId = Number(
      db.prepare("INSERT INTO pbx_systems (site_id, name, ip_address, system_id, collection_enabled) VALUES (?, 'Pass38 PBX', '10.38.0.1', '380', 0)").run(siteId).lastInsertRowid
    );
    const periodId = Number(
      db.prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES ('P38-2026-01', '2026-01-01', '2026-01-31', 'locked', datetime('now'), 'admin')").run().lastInsertRowid
    );
    db.prepare(
      "INSERT INTO billing_adjustments (billing_period_id, department_id, employee_id, amount_centavos, reason, created_by) VALUES (?, NULL, ?, 500, 'Pass38 adj', 'admin')"
    ).run(periodId, empId);

    const lockCheck = hasLockedReferencesForEntity('site_id', siteId);
    expect(lockCheck.locked).toBe(true);
    expect(lockCheck.periodCode).toBe('P38-2026-01');

    const extId = Number(
      db.prepare("INSERT INTO extensions (pbx_id, extension_number, label, extension_type) VALUES (?, '3899', 'Pass38 Ext', 'station')").run(pbxId).lastInsertRowid
    );
    const row1Id = Number(
      db.prepare("INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, '2025-01-01', NULL)").run(extId, empId).lastInsertRowid
    );
    const row2Id = Number(
      db.prepare("INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, '2026-06-01', NULL)").run(extId, empId).lastInsertRowid
    );
    expect(() => unassignExtension({ extensionId: extId, effectiveTo: '2026-01-15' })).toThrow(
      ExtensionAssignmentConflictError
    );
    const after1 = db.prepare('SELECT effective_to FROM extension_assignments WHERE id = ?').get(row1Id) as { effective_to: string | null };
    const after2 = db.prepare('SELECT effective_to FROM extension_assignments WHERE id = ?').get(row2Id) as { effective_to: string | null };
    expect(after1.effective_to).toBeNull();
    expect(after2.effective_to).toBeNull();

    const callsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/CallRecordsView.tsx'), 'utf8');
    expect((callsSrc.match(/disabled=\{loading \|\| invalidDateRange \|\|/g) ?? []).length).toBeGreaterThanOrEqual(10);
    expect((callsSrc.match(/min-w-\[40px\] min-h-\[40px\] md:min-w-0 md:min-h-0/g) ?? []).length).toBeGreaterThanOrEqual(10);
  });

  it('keeps next_run_at intact for stale manual report runs and enforces Pass 39 UI safety guards', async () => {
    const futureNextRun = '2099-01-15T06:00:00.000Z';
    const schedId = Number(
      db
        .prepare(
          `INSERT INTO report_schedules (
             name, report_type, frequency, format, recipients, timezone, enabled, next_run_at
           ) VALUES ('Pass39 Manual Guard', 'department_summary', 'daily 06:00', 'csv', 'ops@example.com', 'Asia/Manila', 1, ?)`
        )
        .run(futureNextRun).lastInsertRowid
    );
    const runId = Number(
      db
        .prepare(
          `INSERT INTO report_schedule_runs (
             schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status
           ) VALUES (?, 'manual:1700000000000:deadbeef', '2026-12-20T05:00:00.000Z', '2026-12-20T05:00:00.000Z', 'running', 3, 'pending')`
        )
        .run(schedId).lastInsertRowid
    );

    await processDueReportSchedules({
      now: new Date('2026-12-20T06:00:00.000Z'),
      staleLockMs: 5 * 60_000,
      maxAttempts: 3,
    });

    const runRow = db
      .prepare('SELECT status FROM report_schedule_runs WHERE id = ?')
      .get(runId) as { status: string };
    const schedRow = db
      .prepare('SELECT next_run_at, last_run_status FROM report_schedules WHERE id = ?')
      .get(schedId) as { next_run_at: string; last_run_status: string };

    expect(runRow.status).toBe('failed');
    expect(schedRow.last_run_status).toBe('failed');
    expect(schedRow.next_run_at).toBe(futureNextRun);

    const modalsSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/UnknownTaggingModals.tsx'), 'utf8');
    expect((modalsSrc.match(/if \(!mountedRef\.current\) return;/g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect((modalsSrc.match(/if \(mountedRef\.current\) setSaving\(false\);/g) ?? []).length).toBeGreaterThanOrEqual(3);

    const pwModalSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ChangePasswordModal.tsx'), 'utf8');
    expect(pwModalSrc).toContain('if (!mountedRef.current) return;');
    expect(pwModalSrc).toContain('if (mountedRef.current) setSaving(false);');

    const deliverySrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DeliverySettingsPanel.tsx'), 'utf8');
    expect(deliverySrc).toContain('if (!options?.preserveError)');
    expect(deliverySrc).toContain('await loadDeliveries({ preserveError: !res.ok });');
    expect(deliverySrc).toContain('await loadDeliveries({ preserveError: true });');

    const helpSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/HelpView.tsx'), 'utf8');
    expect(helpSrc).toContain('return isNavModuleAllowedForRole(tab, userRole);');
    expect(helpSrc).toContain("{canOpenModule('inspector') && (");

    const auditSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AuditLogsView.tsx'), 'utf8');
    expect(auditSrc).toContain('disabled={loading || invalidDateRange || page <= 1}');
    expect(auditSrc).toContain('disabled={loading || invalidDateRange || page >= totalPages}');
    expect((auditSrc.match(/min-w-\[40px\] min-h-\[40px\] md:min-w-\[28px\] md:min-h-\[28px\]/g) ?? []).length).toBe(2);

    const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    expect(reconSrc).toContain('disabled={loadingDetail || offset === 0}');
    expect(reconSrc).toContain('disabled={loadingDetail || offset + PAGE_SIZE >= detail.totalItems}');
    expect((reconSrc.match(/min-h-\[40px\] md:min-h-0/g) ?? []).length).toBe(2);
  });

  it('Pass 40: rejects nested brace quantifiers in tariff regex patterns and enforces inspector/dashboard/button safety guards', () => {
    expect(isSafeRegexPattern('(\\d{1,5})+').ok).toBe(false);
    expect(isSafeRegexPattern('(?:[0-9]{2,4})+').ok).toBe(false);
    expect(isSafeRegexPattern('(\\d{1,3}){2,5}').ok).toBe(false);
    expect(isSafeRegexPattern('^09').ok).toBe(true);
    expect(isSafeRegexPattern('^0[2-8]').ok).toBe(true);
    expect(isSafeRegexPattern('^00').ok).toBe(true);
    expect(isSafeRegexPattern('*').ok).toBe(true);
    expect(isSafeRegexPattern('^09\\d{9}$').ok).toBe(true);

    const inspectorSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(inspectorSrc).toContain("if (!canManageSmdr && subTab === 'import')");
    expect(inspectorSrc).toContain("setSubTab('raw');");
    expect(inspectorSrc).toContain("if (streamPbxFilter !== 'all' && !pbxRes.controllers.some((c) => String(c.id) === streamPbxFilter))");
    expect(inspectorSrc).toContain("setStreamPbxFilter('all');");
    expect(inspectorSrc).toContain('const streamErrorRef = useRef<boolean>(false);');
    expect(inspectorSrc).toContain('if (streamErrorRef.current) {');
    expect(inspectorSrc).toContain('onClick={() => void loadData()}');
    expect(inspectorSrc).toContain('aria-pressed={selected}');
    expect((inspectorSrc.match(/min-h-\[40px\] sm:min-h-0/g) ?? []).length).toBe(2);

    const dashboardSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/DashboardView.tsx'), 'utf8');
    expect((dashboardSrc.match(/if \(!dashboardMountedRef\.current \|\| seq !== loadSeqRef\.current\) return;/g) ?? []).length).toBe(2);
    expect(dashboardSrc).toContain('if (dashboardMountedRef.current && seq === loadSeqRef.current) {');

    const reportsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(reportsSrc).toContain('onClick={() => void loadAlerts()}');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toContain('onClick={() => void loadOverview()}');
  });

  it('Pass 41: protects default tariff plan from unsetting, enforces positive tariffPlanId, and hardens AccountingTariffsView & CallDetailDrawer', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const adminId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Pass41 Admin', ?, 'Super Administrator', NULL, ?, 1)")
        .run(`p41_admin_${suffix}`, `p41_admin_${suffix}@example.com`, hashPassword('Pass41Secret!')).lastInsertRowid
    );
    const token = signToken({
      id: adminId,
      username: `p41_admin_${suffix}`,
      fullName: 'Pass41 Admin',
      email: `p41_admin_${suffix}@example.com`,
      role: 'Super Administrator',
      departmentId: null,
    });

    try {
      const defaultPlan = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 LIMIT 1').get() as { id: number };
      const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
      const tg = db.prepare('SELECT id FROM trunk_groups ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;

      const unsetDefaultRes = await fetch(`${baseUrl}/tariffs/plans/${defaultPlan.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ isDefault: false }),
      });
      expect(unsetDefaultRes.status).toBe(409);

      const zeroPbxPlanRes = await fetch(`${baseUrl}/pbx/${pbx.id}/tariff-plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tariffPlanId: 0 }),
      });
      expect(zeroPbxPlanRes.status).toBe(400);

      const negPbxPlanRes = await fetch(`${baseUrl}/pbx/${pbx.id}/tariff-plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tariffPlanId: -5 }),
      });
      expect(negPbxPlanRes.status).toBe(400);

      if (tg) {
        const zeroTgPlanRes = await fetch(`${baseUrl}/organization/trunk-groups/${tg.id}/tariff-plan`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ tariffPlanId: 0 }),
        });
        expect(zeroTgPlanRes.status).toBe(400);
      }
    } finally {
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const acctSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(acctSrc).toContain('const mountedRef = useRef(true);');
    expect(acctSrc).toContain('const loadDataSeqRef = useRef(0);');
    expect(acctSrc).toContain('const chargebackSeqRef = useRef(0);');
    expect(acctSrc).toContain('const [updatingPlanId, setUpdatingPlanId] = useState<number | null>(null);');
    expect(acctSrc).toContain('onClick={() => void handleApplyMarkup()}');
    expect(acctSrc).toContain('min-w-[40px] min-h-[40px] md:min-w-[28px] md:min-h-[28px]');

    const drawerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CallDetailDrawer.tsx'), 'utf8');
    expect(drawerSrc).toContain('onMouseDown={(e) => {');
    expect(drawerSrc).toContain('min-h-[40px] sm:min-h-0 text-[11px]');

    const reportsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(reportsSrc).toContain('onClick={() => void handleCopyCsv()}');
    expect(reportsSrc).toContain('onClick={() => void handleRunDueSchedules()}');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toContain('onClick={() => void handleBackup()}');
    expect(adminSrc).toContain('onClick={() => void handleDownloadCurrentBackup()}');
    expect(adminSrc).toContain('onClick={() => void handleRestoreBackupUpload()}');
    expect(adminSrc).toContain('onClick={() => void handleRunRetentionNow()}');
  });

  it('Pass 42: blocks assigning tariff plans to private tie-trunks and guards PbxOrganizationView async lifecycle & stale form IDs', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const adminId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Pass42 Admin', ?, 'Super Administrator', NULL, ?, 1)")
        .run(`p42_admin_${suffix}`, `p42_admin_${suffix}@example.com`, hashPassword('Pass42Secret!')).lastInsertRowid
    );
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
    const defaultPlan = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 LIMIT 1').get() as { id: number };
    const privTgId = Number(
      db
        .prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type, tariff_plan_id) VALUES (?, ?, 'Private Tie', 'private', NULL)")
        .run(pbx.id, `PTG${String(Date.now()).slice(-6)}`).lastInsertRowid
    );
    const token = signToken({
      id: adminId,
      username: `p42_admin_${suffix}`,
      fullName: 'Pass42 Admin',
      email: `p42_admin_${suffix}@example.com`,
      role: 'Super Administrator',
      departmentId: null,
    });

    try {
      const assignRes = await fetch(`${baseUrl}/organization/trunk-groups/${privTgId}/tariff-plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tariffPlanId: defaultPlan.id }),
      });
      expect(assignRes.status).toBe(409);

      const clearRes = await fetch(`${baseUrl}/organization/trunk-groups/${privTgId}/tariff-plan`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tariffPlanId: null }),
      });
      expect(clearRes.status).toBe(200);
    } finally {
      db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(privTgId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const pbxSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/PbxOrganizationView.tsx'), 'utf8');
    expect((pbxSrc.match(/if \(!mountedRef\.current\) return;/g) ?? []).length).toBeGreaterThanOrEqual(62);
    expect(pbxSrc).toContain('if (editingSiteId === id) setEditingSiteId(null);');
    expect(pbxSrc).toContain("if (o.sites.length > 0 && (!empSiteId || !o.sites.some((s) => String(s.id) === empSiteId)))");
    expect(pbxSrc).toContain("if (p.controllers.length > 0 && (!trunkForm.pbxId || !p.controllers.some((c) => String(c.id) === trunkForm.pbxId)))");
  });

  it('Pass 43: derives controller local business date in isLogicalCallLocked and hardens modal backdrops, error states, CSV keys, and toolbar controls', () => {
    initSchema();
    seedInitialData();

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '10.99.0.1', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass43 PBX ${suffix}`, `P43-${suffix.slice(-8)}`).lastInsertRowid
    );
    const periodCode = `P43-LOCK-${suffix}`;
    const periodId = Number(
      db
        .prepare(
          `INSERT INTO billing_periods (period_code, start_date, end_date, status)
           VALUES (?, '2026-12-01', '2026-12-31', 'locked')`
        )
        .run(periodCode).lastInsertRowid
    );
    // 2026-11-30T17:30:00Z is 2026-12-01 01:30:00 in Asia/Manila (+08:00)
    const callId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party,
             dialed_digits, normalized_number, local_business_date, billing_period_id
           ) VALUES (?, ?, ?, '2026-11-30T17:30:00Z', '2026-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'RATED', '2001', '988881111', '88881111', '88881111', NULL, NULL)`
        )
        .run(`P43-CALL-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );

    try {
      const lockStatus = isLogicalCallLocked(callId);
      expect(lockStatus.locked).toBe(true);
      expect(lockStatus.periodCode).toBe(periodCode);
    } finally {
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }

    const taggingSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/UnknownTaggingModals.tsx'), 'utf8');
    expect((taggingSrc.match(/onMouseDown=\{\(e\) => \{\s*if \(e\.target === e\.currentTarget && !saving\) onClose\(\);/g) ?? []).length).toBe(3);

    const changePwSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ChangePasswordModal.tsx'), 'utf8');
    expect(changePwSrc).toMatch(/onMouseDown=\{\(e\) => \{\s*if \(e\.target === e\.currentTarget && !saving\) onClose\(\);/);

    const reportsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(reportsSrc).toMatch(/onMouseDown=\{\(e\) => \{\s*if \(e\.target === e\.currentTarget && selectedDrillCallId === null\)/);

    const acctSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(acctSrc).toMatch(/onMouseDown=\{\(e\) => \{\s*if \(e\.target === e\.currentTarget && !savingVersion\) setShowSaveTariffModal\(false\);/);

    const deliverySrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DeliverySettingsPanel.tsx'), 'utf8');
    expect((deliverySrc.match(/if \(!options\?\.preserveError\) \{\s*setErrorMsg\(''\);\s*\}/g) ?? []).length).toBe(1);
    expect(deliverySrc).toContain('await loadSettings({ summaryOnly: true, preserveError: !res.ok });');
    expect(deliverySrc).toContain('await loadSettings({ summaryOnly: true, preserveError: true });');
    expect((deliverySrc.match(/await loadDeliveries\(\{ preserveError: !res\.ok \}\);/g) ?? []).length).toBe(2);
    expect((deliverySrc.match(/await loadDeliveries\(\{ preserveError: true \}\);/g) ?? []).length).toBe(2);

    const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    expect(reconSrc).toMatch(/if \(!mountedRef\.current \|\| seq !== batchesSeqRef\.current\) return;\s*setErrorMsg\(''\);\s*setBatches\(res\.batches\);/);
    expect(reconSrc).toMatch(/if \(!mountedRef\.current \|\| seq !== detailSeqRef\.current\) return;\s*setErrorMsg\(''\);\s*setDetail\(res\);/);
    expect(reconSrc).toContain('<option key={`${h}-${idx}`} value={h}>');
    expect(reconSrc).toContain('<th key={`${h}-${idx}`} scope="col"');

    const dashboardSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/DashboardView.tsx'), 'utf8');
    expect((dashboardSrc.match(/aria-pressed=\{livePolling\}/g) ?? []).length).toBe(2);
    expect((dashboardSrc.match(/disabled=\{loading\}/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(dashboardSrc).toContain('aria-expanded={feedExpanded}');
  });

  it('Pass 44: reconciles UTC-boundary legacy calls in controller timezone, deduplicates colliding CSV headers, returns active schedule channel, and guards async UI handlers', () => {
    initSchema();
    seedInitialData();

    const parsedDup = parseCsvTable('Date,Number,Duration,Amount,Amount,Amount (2)\n2026-12-01,09171234567,60,1.00,12.50,99.00');
    expect(parsedDup.headers).toEqual(['Date', 'Number', 'Duration', 'Amount', 'Amount (2)', 'Amount (2) (2)']);

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '10.99.0.2', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass44 PBX ${suffix}`, `P44-${suffix.slice(-8)}`).lastInsertRowid
    );
    // 2026-11-30T17:30:00Z is 2026-12-01 01:30:00 in Asia/Manila (+08:00)
    const callId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party,
             dialed_digits, normalized_number, local_business_date, base_cost_centavos, subscriber_charge_centavos
           ) VALUES (?, ?, ?, '2026-11-30T17:30:00Z', '2026-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2001', '09171234567', '09171234567', '09171234567', NULL, 1250, 1438)`
        )
        .run(`P44-CALL-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );

    let batchId: number | null = null;
    try {
      const { batch } = runCarrierReconciliation({
        name: `Pass44 Recon ${suffix}`,
        carrierName: 'Test Carrier',
        fileName: 'pass44.csv',
        rawCsv: 'Date,Number,Duration,Amount,Amount,Amount (2)\n2026-12-01,09171234567,60,1.00,99.00,12.50',
        columnMap: { date: 'Date', number: 'Number', duration: 'Duration', amount: 'Amount (2) (2)' },
        durationToleranceSec: 0,
        amountToleranceCentavos: 0,
        dateToleranceDays: 0,
        createdBy: 'pass44-test',
      });
      batchId = batch.id;
      expect(batch.matched_count).toBe(1);
      expect(batch.unmatched_invoice_count).toBe(0);
      expect(batch.unmatched_smdr_count).toBe(0);
      expect(batch.invoice_total_centavos).toBe(1250);
    } finally {
      if (batchId !== null) {
        db.prepare('DELETE FROM carrier_reconciliation_items WHERE batch_id = ?').run(batchId);
        db.prepare('DELETE FROM carrier_reconciliation_batches WHERE id = ?').run(batchId);
      }
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }

    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    const putScheduleStart = routesSrc.indexOf("apiRouter.put('/reports/schedules/:id'");
    const putScheduleEnd = routesSrc.indexOf("apiRouter.post(\n  '/reports/schedules/:id/run'", putScheduleStart);
    const putScheduleSrc = routesSrc.slice(putScheduleStart, putScheduleEnd);
    expect(putScheduleSrc).toContain('delivery_channel: nextChannel,');
    expect(putScheduleSrc).not.toContain('delivery_channel: d.deliveryChannel,');

    const auditSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AuditLogsView.tsx'), 'utf8');
    expect(auditSrc).toContain('onClick={() => void handleExportCsv()}');
    expect(auditSrc).toContain('void loadAuditLogs(1);');
    expect(auditSrc).toContain('onClick={() => void loadAuditLogs(page - 1)}');
    expect(auditSrc).toContain('onClick={() => void loadAuditLogs(page + 1)}');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toMatch(/if \(!mountedRef\.current \|\| seq !== overviewSeqRef\.current\) return;\s*setErrorMsg\(''\);\s*setData\(res\);/);
    expect((adminSrc.match(/if \(mountedRef\.current\) \{\s*setErrorMsg\(err instanceof Error \? err\.message : '(Backup|Archive) download failed'\);/g) ?? []).length).toBe(2);
  });

  it('Pass 45: detects legacy UTC-boundary locked calls in entity/rate locks and assignExtensionToEmployee, wraps async handlers, and uses server reprocess counts', () => {
    initSchema();
    seedInitialData();

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '10.99.0.3', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass45 PBX ${suffix}`, `P45-${suffix.slice(-8)}`).lastInsertRowid
    );
    const periodCode = `P45-LOCK-${suffix}`;
    const periodId = Number(
      db
        .prepare(
          `INSERT INTO billing_periods (period_code, start_date, end_date, status)
           VALUES (?, '2026-12-01', '2026-12-31', 'locked')`
        )
        .run(periodCode).lastInsertRowid
    );
    const deptId = Number(
      db
        .prepare('INSERT INTO departments (site_id, name) VALUES (?, ?)')
        .run(siteRow.id, `Pass45 Dept ${suffix}`).lastInsertRowid
    );
    const empId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`P45-EMP-${suffix}`, `Pass45 Emp ${suffix}`, deptId, siteRow.id).lastInsertRowid
    );
    const planId = Number(
      db
        .prepare("INSERT INTO tariff_plans (name, currency, description, is_default) VALUES (?, 'PHP', 'Pass45', 0)")
        .run(`Pass45 Plan ${suffix}`).lastInsertRowid
    );
    // 2026-11-30T17:30:00Z is 2026-12-01 01:30:00 in Asia/Manila (+08:00)
    const callId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party,
             dialed_digits, normalized_number, local_business_date, billing_period_id
           ) VALUES (?, ?, ?, '2026-11-30T17:30:00Z', '2026-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '4545', '09175551234', '09175551234', '09175551234', NULL, NULL)`
        )
        .run(`P45-CALL-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO call_charges (logical_call_id, tariff_plan_id, base_cost_centavos, subscriber_charge_centavos, trace_json)
       VALUES (?, ?, 650, 748, '{}')`
    ).run(callId, planId);

    let extId: number | null = null;
    try {
      expect(hasLockedReferencesForEntity('pbx_id', pbxId)).toEqual({
        locked: true,
        count: 1,
        periodCode,
      });
      expect(isRateEntityLocked('plan', planId)).toEqual({
        locked: true,
        periodCode,
      });

      const assigned = assignExtensionToEmployee({
        pbxId,
        extensionNumber: '4545',
        employeeId: empId,
        effectiveFrom: '2026-11-01',
        applyToHistoricalUnassigned: true,
      });
      extId = assigned.extensionId;

      const updatedCall = db
        .prepare('SELECT employee_id, department_id FROM logical_calls WHERE id = ?')
        .get(callId) as { employee_id: number | null; department_id: number | null };
      expect(updatedCall.employee_id).toBe(empId);
      expect(updatedCall.department_id).toBeNull();
    } finally {
      if (extId !== null) {
        db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(extId);
        db.prepare('DELETE FROM extensions WHERE id = ?').run(extId);
      }
      db.prepare('DELETE FROM unknown_extensions WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(callId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      db.prepare('DELETE FROM tariff_plans WHERE id = ?').run(planId);
      db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }

    const inspectorSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(inspectorSrc).toContain('onClick={() => void handleReprocessAll()}');
    expect(inspectorSrc).toContain('onClick={() => void handleEmitBurst()}');
    expect(inspectorSrc).toContain('const processed = res.resolved + (res.held ?? 0) + res.stillFailing;');

    const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    expect(reconSrc).toContain('onClick={() => void handleExportCsv()}');
  });

  it('protects UTC-boundary legacy NULL/blank local_business_date rows during retention preview and resets closed AudioContext (Pass 46)', () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '10.99.0.4', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass46 PBX ${suffix}`, `P46-${suffix.slice(-8)}`).lastInsertRowid
    );
    const closedPeriodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES (?, '2026-11-01', '2026-11-30', 'closed', '2026-12-01 00:00:00', 'test')"
        )
        .run(`2026-11-P46-${suffix}`).lastInsertRowid
    );
    const openPeriodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, '2026-12-01', '2026-12-31', 'open')"
        )
        .run(`2026-12-P46-${suffix}`).lastInsertRowid
    );

    const evalNow = Date.parse('2027-02-01T00:00:00Z');
    const beforeBoth = previewDataRetention(
      { callRecordsDays: 30, rawRecordsDays: 30, eventsAndAlertsDays: 0, auditLogsDays: 0, backupRetentionCount: 0 },
      evalNow
    );
    const beforeRawOnly = previewDataRetention(
      { callRecordsDays: 0, rawRecordsDays: 30, eventsAndAlertsDays: 0, auditLogsDays: 0, backupRetentionCount: 0 },
      evalNow
    );

    const rawAId = Number(
      db
        .prepare(
          `INSERT INTO raw_smdr_records (
             pbx_id, source_type, source_checksum, raw_text, record_length, detected_profile, received_at, parse_status, correlation_status
           ) VALUES (?, 'import', ?, 'P46-RAW-LINE', 12, 'standard_90', '2026-11-30 17:31:00', 'parsed', 'correlated')`
        )
        .run(pbxId, `p46-raw-${suffix}`).lastInsertRowid
    );
    // 2026-11-30T17:30:00Z is 2026-12-01 01:30:00 in Asia/Manila (+08:00), overlapping open period 2026-12
    const callAId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-30T17:30:00Z', '2026-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', ?, '4601', '982441111', NULL)`
        )
        .run(`p46-call-a-${suffix}`, pbxId, siteRow.id, closedPeriodId).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO call_legs (
         raw_record_id, logical_call_id, pbx_id, parser_profile, started_at, calling_party, called_party, completion_status, parsed_fields_json
       ) VALUES (?, ?, ?, 'standard_90', '2026-11-30T17:30:00Z', '4601', '982441111', 'A', '{}')`
    ).run(rawAId, callAId, pbxId);

    // Unperiodized legacy call with blank string local_business_date crossing into open 2026-12
    const callBId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-30T17:45:00Z', '2026-11-30T17:46:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', NULL, '4602', '982442222', '')`
        )
        .run(`p46-call-b-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );

    // Truly closed call strictly inside 2026-11
    const callCId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-15T10:00:00Z', '2026-11-15T10:01:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', ?, '4603', '982443333', '2026-11-15')`
        )
        .run(`p46-call-c-${suffix}`, pbxId, siteRow.id, closedPeriodId).lastInsertRowid
    );

    try {
      const afterBoth = previewDataRetention(
        { callRecordsDays: 30, rawRecordsDays: 30, eventsAndAlertsDays: 0, auditLogsDays: 0, backupRetentionCount: 0 },
        evalNow
      );
      expect(afterBoth.counts.callRecords - beforeBoth.counts.callRecords).toBe(1);
      expect(afterBoth.counts.skippedOpenPeriodCalls - beforeBoth.counts.skippedOpenPeriodCalls).toBe(2);
      expect(afterBoth.counts.protectedUnperiodizedCalls - beforeBoth.counts.protectedUnperiodizedCalls).toBe(0);
      expect(afterBoth.counts.protectedOpenOrUnperiodizedRaw - beforeBoth.counts.protectedOpenOrUnperiodizedRaw).toBe(1);
      expect(afterBoth.counts.rawRecords - beforeBoth.counts.rawRecords).toBe(0);

      const afterRawOnly = previewDataRetention(
        { callRecordsDays: 0, rawRecordsDays: 30, eventsAndAlertsDays: 0, auditLogsDays: 0, backupRetentionCount: 0 },
        evalNow
      );
      expect(afterRawOnly.counts.protectedOpenOrUnperiodizedRaw - beforeRawOnly.counts.protectedOpenOrUnperiodizedRaw).toBe(1);
      expect(afterRawOnly.counts.rawRecords - beforeRawOnly.counts.rawRecords).toBe(0);
    } finally {
      db.prepare('DELETE FROM call_legs WHERE raw_record_id = ?').run(rawAId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawAId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?, ?)').run(callAId, callBId, callCId);
      db.prepare('DELETE FROM billing_periods WHERE id IN (?, ?)').run(closedPeriodId, openPeriodId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }

    const audioSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/phoneAudio.ts'), 'utf8');
    expect(audioSrc).toContain("if (this.ctx && this.ctx.state === 'closed') {");
    const accountingSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(accountingSrc).toContain('onClick={() => void handleLockPeriod(currentPeriod.id)}');
  });

  it('enforces controller-local dates in assignExtensionToEmployee backfill, blocks attachment symlinks, and hardens retry/panel (Pass 47)', async () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '10.99.0.5', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass47 PBX ${suffix}`, `P47-${suffix.slice(-8)}`).lastInsertRowid
    );
    const deptId = Number(
      db.prepare('INSERT INTO departments (site_id, name) VALUES (?, ?)').run(siteRow.id, `Pass47 Dept ${suffix}`).lastInsertRowid
    );
    const empAId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`P47-A-${suffix}`, `Pass47 Emp A ${suffix}`, deptId, siteRow.id).lastInsertRowid
    );
    const empBId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`P47-B-${suffix}`, `Pass47 Emp B ${suffix}`, deptId, siteRow.id).lastInsertRowid
    );

    // 2026-11-30T17:30:00Z is 2026-12-01 01:30:00 in Asia/Manila (+08:00)
    const callAId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-30T17:30:00Z', '2026-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '4701', '982441111', NULL)`
        )
        .run(`p47-call-a-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );
    // Blank-string local_business_date crossing into 2026-12-01 Manila
    const callBId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-30T17:45:00Z', '2026-11-30T17:46:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '4702', '982442222', '')`
        )
        .run(`p47-call-b-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );

    const extIds: number[] = [];
    const outsideFile = path.join(testDataDir, `outside-secret-${suffix}.txt`);
    const symlinkPath = path.join(REPORTS_DIR, `symlink-escape-${suffix}.csv`);
    try {
      // Case 1: Assign Emp A starting 2026-12-01 on ext 4701 -> must claim NULL-date call at 2026-11-30T17:30Z
      const resA = assignExtensionToEmployee({
        pbxId,
        extensionNumber: '4701',
        employeeId: empAId,
        effectiveFrom: '2026-12-01',
        applyToHistoricalUnassigned: true,
      });
      extIds.push(resA.extensionId);
      const updatedA = db.prepare('SELECT employee_id FROM logical_calls WHERE id = ?').get(callAId) as {
        employee_id: number | null;
      };
      expect(updatedA.employee_id).toBe(empAId);

      // Case 2: Assign Emp A starting 2026-12-01 on ext 4702 first (do not backfill yet),
      // then assign Emp B starting 2026-11-01 (auto-bounded to 2026-11-30) -> must NOT claim 2026-12-01 Manila call
      const resB1 = assignExtensionToEmployee({
        pbxId,
        extensionNumber: '4702',
        employeeId: empAId,
        effectiveFrom: '2026-12-01',
        applyToHistoricalUnassigned: false,
      });
      extIds.push(resB1.extensionId);
      assignExtensionToEmployee({
        pbxId,
        extensionNumber: '4702',
        employeeId: empBId,
        effectiveFrom: '2026-11-01',
        applyToHistoricalUnassigned: true,
      });
      const updatedB = db.prepare('SELECT employee_id FROM logical_calls WHERE id = ?').get(callBId) as {
        employee_id: number | null;
      };
      expect(updatedB.employee_id).toBeNull();

      // F-245: Symlink inside REPORTS_DIR pointing outside must be rejected by dispatchSmtpEmail
      fs.mkdirSync(REPORTS_DIR, { recursive: true });
      fs.writeFileSync(outsideFile, 'secret', 'utf8');
      fs.symlinkSync(outsideFile, symlinkPath);
      const baseSettings = getRawNotificationSettings();
      const mailRes = await dispatchSmtpEmail(
        {
          ...baseSettings,
          smtp_host: '127.0.0.1',
          smtp_port: 2525,
          smtp_secure: 'none',
          smtp_from: 'noreply@example.com',
        },
        {
          to: ['ops@example.com'],
          subject: 'Symlink test',
          text: 'Body',
          attachmentPath: symlinkPath,
          attachmentName: 'report.csv',
        }
      );
      expect(mailRes.ok).toBe(false);
      expect(mailRes.error).toContain('missing or unavailable');
    } finally {
      if (fs.existsSync(symlinkPath) || fs.lstatSync(symlinkPath, { throwIfNoEntry: false })) {
        fs.rmSync(symlinkPath, { force: true });
      }
      if (fs.existsSync(outsideFile)) {
        fs.rmSync(outsideFile, { force: true });
      }
      for (const extId of extIds) {
        db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(extId);
        db.prepare('DELETE FROM extensions WHERE id = ?').run(extId);
      }
      db.prepare('DELETE FROM unknown_extensions WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(callAId, callBId);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(empAId, empBId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }

    const schedulerSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/reportScheduler.ts'), 'utf8');
    expect(schedulerSrc).toContain('const realResolved = fs.realpathSync(resolved);');
    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect(routesSrc).toContain("const sentOk = out.sent > 0 || updated?.status === 'sent';");
    const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DeliverySettingsPanel.tsx'), 'utf8');
    expect(panelSrc).toContain("onClick={() => void handleTest('email')}");
    expect(panelSrc).toContain("onClick={() => void handleTest('webhook')}");
    expect(panelSrc).toContain('onClick={() => void handleRetry(row.id)}');
    expect(panelSrc).toMatch(/aria-label="Test email recipient"\s*disabled=\{saving \|\| testingChannel !== null\}/);
  });

  it('contains download paths via realpathSync, trims internal extensions, and voids schedule click handlers (Pass 48)', () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const validFile = path.join(REPORTS_DIR, `valid-${suffix}.csv`);
    const outsideFile = path.join(testDataDir, `outside-${suffix}.csv`);
    const symlinkFile = path.join(REPORTS_DIR, `link-${suffix}.csv`);
    const subDir = path.join(REPORTS_DIR, `dir-${suffix}`);
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    fs.writeFileSync(validFile, 'a,b\n1,2\n', 'utf8');
    fs.writeFileSync(outsideFile, 'secret', 'utf8');
    fs.symlinkSync(outsideFile, symlinkFile);
    fs.mkdirSync(subDir, { recursive: true });

    try {
      expect(resolveExistingContainedFile(REPORTS_DIR, `valid-${suffix}.csv`)).toBe(fs.realpathSync(validFile));
      expect(resolveExistingContainedFile(REPORTS_DIR, `../outside-${suffix}.csv`)).toBeNull();
      expect(resolveExistingContainedFile(REPORTS_DIR, `link-${suffix}.csv`)).toBeNull();
      expect(resolveExistingContainedFile(REPORTS_DIR, `dir-${suffix}`)).toBeNull();
      expect(resolveExistingContainedFile(REPORTS_DIR, '..')).toBeNull();
    } finally {
      fs.rmSync(symlinkFile, { force: true });
      fs.rmSync(validFile, { force: true });
      fs.rmSync(outsideFile, { force: true });
      fs.rmSync(subDir, { recursive: true, force: true });
    }

    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect(routesSrc).toContain('resolveExistingContainedFile(REPORTS_DIR, cleanName)');
    expect(routesSrc).toContain('resolveExistingContainedFile(BACKUPS_DIR, cleanName)');
    expect(routesSrc).toContain('resolveExistingContainedFile(ARCHIVES_DIR, cleanName)');

    const cls = classifyCallLeg({
      callingParty: ' 2001 ',
      calledParty: ' 2002 ',
      dialedDigits: null,
      ani: null,
      completionStatus: 'A',
      durationSec: 45,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      areaCodes: [],
    });
    expect(cls.direction).toBe('INTERNAL');
    expect(cls.destinationType).toBe('PRIVATE_NETWORK');

    const reportsViewSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(reportsViewSrc).toContain('onClick={() => void handleVerifyScheduleFilters(s, false)}');
    expect(reportsViewSrc).toContain('onClick={() => void handleVerifyScheduleFilters(s, true)}');
    expect(reportsViewSrc).toContain('onClick={() => void handleLoadScheduleRuns(s)}');
    expect(reportsViewSrc).toContain('onClick={() => void handleRunScheduleNow(s)}');
    expect(reportsViewSrc).toContain('onClick={() => void handleToggleSchedule(s)}');
  });

  it('removes duplicate socket error diagnostic, cleans up orphaned archive on rollback, and resolves legacy NULL/blank report dates in controller timezone (Pass 49)', () => {
    const collectorSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/smdr/collector.ts'), 'utf8');
    const errorBlockMatch = collectorSrc.match(/socket\.on\('error',\s*\(err\)\s*=>\s*\{([\s\S]*?)\}\);/);
    expect(errorBlockMatch).not.toBeNull();
    expect(errorBlockMatch?.[1] ?? '').not.toContain('recordFrameDiagnosticAndClear');
    expect(errorBlockMatch?.[1] ?? '').toContain('scheduleReconnect(`Socket error: ${err.message}`)');

    const tzRow = db
      .prepare(
        "SELECT local_date_tz('2026-11-30T17:30:00Z', 'Asia/Manila') as mnl, local_date_tz('2026-11-30T17:30:00Z', 'UTC') as utc, local_date_tz('', 'Asia/Manila') as empty_val"
      )
      .get() as { mnl: string; utc: string; empty_val: string };
    expect(tzRow).toEqual({ mnl: '2026-12-01', utc: '2026-11-30', empty_val: '' });

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '127.0.0.1', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass49 PBX ${suffix}`, `P49-${suffix}`).lastInsertRowid
    );
    const deptId = Number(
      db
        .prepare('INSERT INTO departments (site_id, name) VALUES (?, ?)')
        .run(siteRow.id, `Pass49 Dept ${suffix}`).lastInsertRowid
    );
    const empId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`P49E-${suffix}`, `Pass49 Caller ${suffix}`, deptId, siteRow.id).lastInsertRowid
    );
    const extId = Number(
      db
        .prepare('INSERT INTO extensions (pbx_id, extension_number, label) VALUES (?, ?, ?)')
        .run(pbxId, '4901', 'Pass49 Ext').lastInsertRowid
    );
    db.prepare(
      'INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, ?)'
    ).run(extId, empId, '2026-12-01', '2026-12-31');

    const callNullId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-30T17:30:00Z', '2026-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '4901', '982449901', NULL)`
        )
        .run(`p49-call-null-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );
    const callBlankId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2026-11-30T17:45:00Z', '2026-11-30T17:46:00Z', 45, 45,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '4902', '982449902', '   ')`
        )
        .run(`p49-call-blank-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );
    const eventId = Number(
      db
        .prepare(
          `INSERT INTO pbx_connection_events (pbx_id, event_type, message, occurred_at)
           VALUES (?, 'disconnected', ?, '2020-01-01 00:00:00')`
        )
        .run(pbxId, `p49-old-event-${suffix}`).lastInsertRowid
    );

    const triggerName = `trg_p49_fail_del_${suffix.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
    const archivesBefore = new Set(fs.readdirSync(ARCHIVES_DIR));

    try {
      const dec1Detail = buildReportDataset('detailed_calls', {
        siteId: siteRow.id,
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        search: '98244990',
      });
      expect(dec1Detail.totalCalls).toBe(2);

      const nov30Detail = buildReportDataset('detailed_calls', {
        siteId: siteRow.id,
        startDate: '2026-11-30',
        endDate: '2026-11-30',
        search: '98244990',
      });
      expect(nov30Detail.totalCalls).toBe(0);

      const empSearchDec1 = buildReportDataset('detailed_calls', {
        siteId: siteRow.id,
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        search: `Pass49 Caller ${suffix}`,
      });
      expect(empSearchDec1.totalCalls).toBe(1);

      const dailyDec1 = buildReportDataset('daily_usage', {
        siteId: siteRow.id,
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        groupBy: 'day',
        search: '98244990',
      });
      expect(dailyDec1.rows.length).toBe(1);
      expect(dailyDec1.rows[0]?.[0]).toBe('2026-12-01');
      expect(dailyDec1.totalCalls).toBe(2);

      const concurrencyDec1 = buildReportDataset('trunk_concurrency', {
        siteId: siteRow.id,
        startDate: '2026-12-01',
        endDate: '2026-12-01',
        search: '98244990',
      });
      expect(concurrencyDec1.totalCalls).toBe(2);

      db.exec(
        `CREATE TRIGGER ${triggerName} BEFORE DELETE ON pbx_connection_events
         WHEN OLD.id = ${eventId}
         BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;`
      );

      expect(() =>
        runDataRetention({
          triggeredBy: 'pass49-test',
          policyOverride: {
            enabled: true,
            archiveBeforePurge: true,
            rawRecordsDays: 0,
            callRecordsDays: 0,
            eventsAndAlertsDays: 7,
            auditLogsDays: 0,
            backupRetentionCount: 0,
          },
          now: Date.parse('2026-12-29T00:00:00Z'),
        })
      ).toThrow(/simulated delete failure/);

      const eventStillExists = db
        .prepare('SELECT id FROM pbx_connection_events WHERE id = ?')
        .get(eventId) as { id: number } | undefined;
      expect(eventStillExists?.id).toBe(eventId);

      const archivesAfter = fs.readdirSync(ARCHIVES_DIR).filter((name) => !archivesBefore.has(name));
      expect(archivesAfter).toEqual([]);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
      db.prepare('DELETE FROM pbx_connection_events WHERE id = ?').run(eventId);
      db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(extId);
      db.prepare('DELETE FROM extensions WHERE id = ?').run(extId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(callNullId, callBlankId);
      db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
      for (const name of fs.readdirSync(ARCHIVES_DIR)) {
        if (!archivesBefore.has(name)) {
          fs.rmSync(path.join(ARCHIVES_DIR, name), { force: true });
        }
      }
    }
  });

  it('enforces controller-local dates in OPEN_PERIOD_CALL_PREDICATE and effectiveFrom defaults, blocks archive symlinks, uses local audit export stamp, and guards alert ack (Pass 50)', () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const siteRow = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbxId = Number(
      db
        .prepare(
          `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, collection_enabled, timezone)
           VALUES (?, ?, '127.0.0.1', 1752, ?, 0, 'Asia/Manila')`
        )
        .run(siteRow.id, `Pass50 PBX ${suffix}`, `P50-${suffix}`).lastInsertRowid
    );
    const deptId = Number(
      db
        .prepare('INSERT INTO departments (site_id, name) VALUES (?, ?)')
        .run(siteRow.id, `Pass50 Dept ${suffix}`).lastInsertRowid
    );
    const empId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`P50E-${suffix}`, `Pass50 Emp ${suffix}`, deptId, siteRow.id).lastInsertRowid
    );
    const periodId = Number(
      db
        .prepare(
          `INSERT INTO billing_periods (period_code, start_date, end_date, status)
           VALUES (?, '2029-12-01', '2029-12-31', 'locked')`
        )
        .run(`P50-LOCK-${suffix}`).lastInsertRowid
    );
    const callNullLockedId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2029-11-30T17:30:00Z', '2029-11-30T17:31:00Z', 60, 60,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '5001', '982450001', NULL)`
        )
        .run(`p50-null-locked-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );
    const callBlankLockedId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2029-11-30T17:45:00Z', '2029-11-30T17:46:00Z', 45, 45,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '5002', '982450002', '   ')`
        )
        .run(`p50-blank-locked-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );
    const callOpenId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
             correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
             direction, destination_type, outcome, billing_status, calling_party, called_party, local_business_date
           ) VALUES (?, ?, ?, '2029-11-30T15:30:00Z', '2029-11-30T15:31:00Z', 30, 30,
             'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', '5003', '982450003', '   ')`
        )
        .run(`p50-blank-open-${suffix}`, pbxId, siteRow.id).lastInsertRowid
    );

    const outsideArchive = path.join(testDataDir, `p50-outside-${suffix}.json.gz`);
    const symlinkArchive = path.join(ARCHIVES_DIR, `p50-link-${suffix}.json.gz`);
    let createdExtId: number | null = null;
    fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
    fs.writeFileSync(outsideArchive, 'outside-secret', 'utf8');
    fs.symlinkSync(outsideArchive, symlinkArchive);

    try {
      const openIds = db
        .prepare(
          `SELECT lc.id
           FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE lc.id IN (?, ?, ?) AND ${OPEN_PERIOD_CALL_PREDICATE}`
        )
        .all(callNullLockedId, callBlankLockedId, callOpenId) as Array<{ id: number }>;
      expect(openIds.map((r) => r.id)).toEqual([callOpenId]);

      const assigned = assignExtensionToEmployee({
        pbxId,
        extensionNumber: '5002',
        employeeId: empId,
        applyToHistoricalUnassigned: true,
      });
      createdExtId = assigned.extensionId;
      const assignmentRow = db
        .prepare('SELECT effective_from FROM extension_assignments WHERE extension_id = ?')
        .get(createdExtId) as { effective_from: string };
      expect(assignmentRow.effective_from).toBe('2000-01-01');

      const archives = listArchiveFiles();
      expect(archives.some((a) => a.fileName === `p50-link-${suffix}.json.gz`)).toBe(false);
    } finally {
      fs.rmSync(symlinkArchive, { force: true });
      fs.rmSync(outsideArchive, { force: true });
      if (createdExtId !== null) {
        db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(createdExtId);
        db.prepare('DELETE FROM extensions WHERE id = ?').run(createdExtId);
      }
      db.prepare('DELETE FROM unknown_extensions WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?, ?)').run(callNullLockedId, callBlankLockedId, callOpenId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }

    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect(routesSrc).toContain('const stamp = utcIsoToLocalDate(new Date(), getEnterpriseDefaultTimeZone());');

    const reportsViewSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/ReportsAlertsView.tsx'), 'utf8');
    expect(reportsViewSrc).toContain('const [ackingAlertId, setAckingAlertId] = useState<number | null>(null);');
    expect(reportsViewSrc).toContain('disabled={ackingAlertId !== null || ackingSelected}');
    expect(reportsViewSrc).toContain('onClick={() => void handleAckAlert(ev.id)}');
    expect(reportsViewSrc).toContain('onClick={() => void handleExport(\'csv\')}');

    const pbxViewSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/PbxOrganizationView.tsx'), 'utf8');
    expect(pbxViewSrc).toContain('onClick={() => void handleTestConnectivity(selectedPbx.id, selectedPbx.name)}');
    expect(pbxViewSrc).toContain('onClick={() => void handleDeleteDepartment(d.id, d.name)}');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toContain('onClick={() => void handlePreviewRetention()}');
  });

  it('rejects symlinks in upload and download containment helpers, cleans up partial backups, and voids remaining async click handlers (Pass 51)', () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    fs.mkdirSync(IMPORTS_DIR, { recursive: true });
    fs.mkdirSync(REPORTS_DIR, { recursive: true });

    const validImport = path.join(IMPORTS_DIR, `p51-valid-${suffix}.csv`);
    const internalLinkImport = path.join(IMPORTS_DIR, `p51-inlink-${suffix}.csv`);
    const outsideImport = path.join(testDataDir, `p51-outside-${suffix}.csv`);
    const externalLinkImport = path.join(IMPORTS_DIR, `p51-extlink-${suffix}.csv`);
    const importDir = path.join(IMPORTS_DIR, `p51-dir-${suffix}`);
    const validReport = path.join(REPORTS_DIR, `p51-report-${suffix}.csv`);
    const internalLinkReport = path.join(REPORTS_DIR, `p51-report-link-${suffix}.csv`);

    fs.writeFileSync(validImport, 'col\n1\n', 'utf8');
    fs.writeFileSync(outsideImport, 'secret', 'utf8');
    fs.symlinkSync(validImport, internalLinkImport);
    fs.symlinkSync(outsideImport, externalLinkImport);
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(validReport, 'a,b\n1,2\n', 'utf8');
    fs.symlinkSync(validReport, internalLinkReport);

    try {
      expect(resolveUploadedImportFile(validImport)).toBe(fs.realpathSync(validImport));
      expect(resolveUploadedImportFile(internalLinkImport)).toBeNull();
      expect(resolveUploadedImportFile(externalLinkImport)).toBeNull();
      expect(resolveUploadedImportFile(outsideImport)).toBeNull();
      expect(resolveUploadedImportFile(importDir)).toBeNull();
      expect(resolveUploadedImportFile('')).toBeNull();

      expect(resolveExistingContainedFile(REPORTS_DIR, `p51-report-${suffix}.csv`)).toBe(fs.realpathSync(validReport));
      expect(resolveExistingContainedFile(REPORTS_DIR, `p51-report-link-${suffix}.csv`)).toBeNull();
    } finally {
      fs.rmSync(internalLinkImport, { force: true });
      fs.rmSync(externalLinkImport, { force: true });
      fs.rmSync(validImport, { force: true });
      fs.rmSync(outsideImport, { force: true });
      fs.rmSync(importDir, { recursive: true, force: true });
      fs.rmSync(internalLinkReport, { force: true });
      fs.rmSync(validReport, { force: true });
    }

    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect((routesSrc.match(/resolveUploadedImportFile\(/g) || []).length).toBeGreaterThanOrEqual(5);
    expect(routesSrc).toContain('if (err && !res.headersSent)');
    expect(routesSrc).toContain('fs.rmSync(dest, { force: true })');

    const dbSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/db.ts'), 'utf8');
    expect(dbSrc).toContain('fs.rmSync(preRestorePath, { force: true })');

    const dashSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/DashboardView.tsx'), 'utf8');
    expect(dashSrc).toContain('onClick={() => void loadDashboard(false)}');
    const callsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/CallRecordsView.tsx'), 'utf8');
    expect(callsSrc).toContain('onClick={() => void loadCalls(page - 1)}');
    expect(callsSrc).toContain('onClick={() => void loadUnknownAccountCodes(unknownAccountCodesPage + 1)}');
    const acctSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(acctSrc).toContain('onClick={() => void loadData()}');
    const inspSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(inspSrc).toContain('onClick={() => void handleReprocess(err.id)}');
    const drawerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CallDetailDrawer.tsx'), 'utf8');
    expect(drawerSrc).toContain('onClick={() => void handleCopyRaw(leg)}');
    const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    expect(reconSrc).toContain('onClick={() => void handleDeleteBatch(activeBatch.id)}');
  });

  it('rejects symlinks in report scheduler paths and SMTP email attachments, excludes symlinks in spool/backup scans, and passes normalized savedTheme (Pass 52)', async () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    fs.mkdirSync(REPORTS_DIR, { recursive: true });

    const validReportName = `p52-valid-${suffix}.csv`;
    const missingReportName = `p52-missing-${suffix}.csv`;
    const internalLinkName = `p52-inlink-${suffix}.csv`;
    const danglingLinkName = `p52-dangling-${suffix}.csv`;
    const externalLinkName = `p52-extlink-${suffix}.csv`;
    const dirName = `p52-dir-${suffix}`;

    const validReport = path.join(REPORTS_DIR, validReportName);
    const outsideReport = path.join(testDataDir, `p52-outside-${suffix}.csv`);
    const internalLink = path.join(REPORTS_DIR, internalLinkName);
    const danglingLink = path.join(REPORTS_DIR, danglingLinkName);
    const externalLink = path.join(REPORTS_DIR, externalLinkName);
    const reportDir = path.join(REPORTS_DIR, dirName);

    fs.writeFileSync(validReport, 'a,b\n1,2\n', 'utf8');
    fs.writeFileSync(outsideReport, 'secret\n', 'utf8');
    fs.symlinkSync(validReport, internalLink);
    fs.symlinkSync(path.join(REPORTS_DIR, `p52-nope-${suffix}.csv`), danglingLink);
    fs.symlinkSync(outsideReport, externalLink);
    fs.mkdirSync(reportDir, { recursive: true });

    try {
      expect(resolveSafeReportPath(validReportName)).toBe(fs.realpathSync(validReport));
      expect(resolveSafeReportPath(missingReportName)).toBe(path.resolve(REPORTS_DIR, missingReportName));
      expect(() => resolveSafeReportPath(internalLinkName)).toThrow(/regular file/i);
      expect(() => resolveSafeReportPath(danglingLinkName)).toThrow(/regular file/i);
      expect(() => resolveSafeReportPath(externalLinkName)).toThrow(/regular file/i);
      expect(() => resolveSafeReportPath(dirName)).toThrow(/regular file/i);

      const settings = getRawNotificationSettings();
      const smtpRes = await dispatchSmtpEmail(
        {
          ...settings,
          smtp_host: '127.0.0.1',
          smtp_port: 2525,
          smtp_from: 'noreply@example.com',
          smtp_secure: 'none',
          smtp_username: '',
          smtp_password_enc: '',
          smtp_reject_unauthorized: 0,
        },
        {
          to: ['ops@example.com'],
          subject: 'Pass 52 Symlink Test',
          text: 'Should reject symlink attachment.',
          attachmentPath: internalLink,
          attachmentName: internalLinkName,
        }
      );
      expect(smtpRes.ok).toBe(false);
      expect(smtpRes.error).toBe('Scheduled report attachment is missing or unavailable.');
    } finally {
      fs.rmSync(internalLink, { force: true });
      fs.rmSync(danglingLink, { force: true });
      fs.rmSync(externalLink, { force: true });
      fs.rmSync(validReport, { force: true });
      fs.rmSync(outsideReport, { force: true });
      fs.rmSync(reportDir, { recursive: true, force: true });
    }

    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect((routesSrc.match(/fs\.lstatSync\(path\.join\((?:SPOOL_DIR|BACKUPS_DIR), f\), \{ throwIfNoEntry: false \}\)/g) || []).length).toBe(3);

    const popoverSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/WorkspaceAppearancePopover.tsx'), 'utf8');
    expect(popoverSrc).toContain('onThemeChange(savedTheme);');
  });

  it('rejects symlink/directory SMDR spools, preserves explicit offset invoice dates, guards delivery key file creation, and adds modal backdrop roles (Pass 53)', () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const spoolId = 990001;
    fs.mkdirSync(SPOOL_DIR, { recursive: true });
    const spoolPath = path.join(SPOOL_DIR, `pbx_${spoolId}.spool`);
    const targetFile = path.join(testDataDir, `p53-target-${suffix}.txt`);
    fs.writeFileSync(targetFile, 'KEEP_INTACT\n', 'utf8');

    try {
      // Symlink to existing file must be rejected without modifying target
      fs.symlinkSync(targetFile, spoolPath);
      expect(() => appendToDiskSpool(spoolId, 'SHOULD_NOT_WRITE')).toThrow(/not a regular file/i);
      expect(fs.readFileSync(targetFile, 'utf8')).toBe('KEEP_INTACT\n');
      fs.rmSync(spoolPath, { force: true });

      // Dangling symlink must be rejected without creating target
      const danglingTarget = path.join(testDataDir, `p53-dangling-${suffix}.txt`);
      fs.symlinkSync(danglingTarget, spoolPath);
      expect(() => appendToDiskSpool(spoolId, 'SHOULD_NOT_CREATE')).toThrow(/not a regular file/i);
      expect(fs.existsSync(danglingTarget)).toBe(false);
      fs.rmSync(spoolPath, { force: true });

      // Directory at spool path must be rejected
      fs.mkdirSync(spoolPath, { recursive: true });
      expect(() => appendToDiskSpool(spoolId, 'SHOULD_NOT_DIR')).toThrow(/not a regular file/i);
    } finally {
      fs.rmSync(spoolPath, { recursive: true, force: true });
      fs.rmSync(targetFile, { force: true });
    }

    // Explicit timezone offsets keep the invoice's stated calendar date
    expect(parseInvoiceDate('Dec 1, 2026 02:00 +0800')).toBe('2026-12-01');
    expect(parseInvoiceDate('Nov 30, 2026 23:30 -0500')).toBe('2026-11-30');
    expect(parseInvoiceDate('Dec 1, 2026 00:30 Z')).toBe('2026-12-01');

    const notifSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/notifications.ts'), 'utf8');
    expect(notifSrc).toContain('keyStat = fs.lstatSync(keyFile);');
    expect(notifSrc).toContain("if (keyStat.isSymbolicLink() || !keyStat.isFile())");
    expect(notifSrc).toContain("flag: 'wx'");

    const modalsSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/UnknownTaggingModals.tsx'), 'utf8');
    expect((modalsSrc.match(/role="presentation"/g) || []).length).toBe(3);
  });

  it('rejects symlink/directory backup candidates, cleans up orphaned report exports on DB error, and hardens retention publish & login lifecycle (Pass 54)', async () => {
    const suffix = crypto.randomBytes(4).toString('hex');
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    const realBackup = path.join(BACKUPS_DIR, `p54-real-${suffix}.db`);
    const linkBackup = path.join(BACKUPS_DIR, `p54-link-${suffix}.db`);
    const dirBackup = path.join(BACKUPS_DIR, `p54-dir-${suffix}.db`);

    try {
      await db.backup(realBackup);
      validateBackupDatabaseFile(realBackup);

      fs.symlinkSync(realBackup, linkBackup);
      expect(() => validateBackupDatabaseFile(linkBackup)).toThrow(/regular non-symlink file/i);

      fs.mkdirSync(dirBackup, { recursive: true });
      expect(() => validateBackupDatabaseFile(dirBackup)).toThrow(/regular non-symlink file/i);
    } finally {
      fs.rmSync(linkBackup, { force: true });
      fs.rmSync(dirBackup, { recursive: true, force: true });
      fs.rmSync(realBackup, { force: true });
    }

    // writeReportExportFile removes fullPath if INSERT INTO report_jobs throws
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    const beforeFiles = new Set(fs.readdirSync(REPORTS_DIR));
    const triggerName = `p54_fail_report_job_${suffix}`;
    db.exec(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON report_jobs BEGIN SELECT RAISE(ABORT, 'simulated report_jobs failure'); END;`);
    try {
      await expect(
        writeReportExportFile({
          reportType: 'department_summary',
          format: 'csv',
          filters: normalizeReportFilters({}),
          generatedBy: 'pass54-test',
        })
      ).rejects.toThrow(/simulated report_jobs failure/i);
      const afterFiles = fs.readdirSync(REPORTS_DIR);
      expect(afterFiles.filter((f) => !beforeFiles.has(f))).toEqual([]);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${triggerName};`);
    }

    // Verify db.ts closes db before rollback sidecar removal, retention.ts uses wx + linkSync, AuthGate checks mountedRef before setAuthToken, and LoginDashboardTransition uses a ref
    const dbSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/db.ts'), 'utf8');
    expect(dbSrc).toContain('// Close any partially reopened handle before cleaning sidecars and rolling back');
    expect(dbSrc).toContain('db.close();');

    const retentionSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/retention.ts'), 'utf8');
    expect(retentionSrc).toContain("fs.writeFileSync(tmpPath, gzBuffer, { flag: 'wx' });");
    expect(retentionSrc).toContain('fs.linkSync(tmpPath, destPath);');
    expect(retentionSrc).toContain('if (published) {');

    const authGateSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AuthGate.tsx'), 'utf8');
    expect(authGateSrc).toMatch(/if \(!mountedRef\.current\) return;\s*saveRememberedUsername/);
    expect(authGateSrc).toMatch(/if \(!mountedRef\.current\) return;\s*const screenRect[\s\S]{0,100}setAuthToken\(res\.token\);/);

    const loginFormSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/login/LoginForm.tsx'), 'utf8');
    expect(loginFormSrc).toContain('onCapsLockChange(false);');

    const transitionSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/login/LoginDashboardTransition.tsx'), 'utf8');
    expect(transitionSrc).toContain('onCompleteRef.current();');
    expect(transitionSrc).toContain('}, [direction, reducedMotion]);');
  });

  it('rolls back correlator writes atomically, preserves next_run_at on retried manual schedule runs, validates theme inputs, and hardens modal/drawer guards (Pass 55)', async () => {
    const suffix = crypto.randomBytes(4).toString('hex');

    // 1. Atomic rollback in processAndCorrelateParsedLeg when call_legs INSERT fails
    const pbx = db.prepare('SELECT id, site_id, home_area_code, trunk_access_code, digit_input_mode FROM pbx_systems LIMIT 1').get() as {
      id: number;
      site_id: number;
      home_area_code: string;
      trunk_access_code: string;
      digit_input_mode: 'user' | 'smdr';
    };
    const rawLine = encodeFixedWidthRecord('level2_207', {
      date: '12/10',
      start_time: '09:15:00',
      duration: '00:02:00',
      calling_party: '2001',
      time_to_answer: '0003',
      called_party: 'T001',
      completion_status: 'A',
      dialed_digits: '09171239999',
      system_id: '001',
      call_identifier: `P55${suffix.slice(0, 5)}`,
      call_sequence_id: '1',
    });
    const rawInsert = db
      .prepare(
        "INSERT INTO raw_smdr_records (pbx_id, raw_text, record_length, source_type, source_checksum, parse_status, correlation_status) VALUES (?, ?, ?, 'import', ?, 'parsed', 'pending')"
      )
      .run(pbx.id, rawLine, rawLine.length, `p55-hash-${suffix}`);
    const rawRecordId = Number(rawInsert.lastInsertRowid);
    const parsed = parseSmdrRecord(rawLine, 'level2_207', new Date('2026-12-10T09:16:00Z'), 'Asia/Manila');
    expect(parsed.ok).toBe(true);

    const beforeCalls = (db.prepare('SELECT COUNT(*) as c FROM logical_calls').get() as { c: number }).c;
    const beforeCharges = (db.prepare('SELECT COUNT(*) as c FROM call_charges').get() as { c: number }).c;
    const triggerName = `p55_fail_call_leg_${suffix}`;
    db.exec(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON call_legs BEGIN SELECT RAISE(ABORT, 'simulated call_legs failure'); END;`);
    try {
      expect(() =>
        processAndCorrelateParsedLeg({
          rawRecordId,
          pbxId: pbx.id,
          siteId: pbx.site_id,
          homeAreaCode: pbx.home_area_code,
          trunkAccessCode: pbx.trunk_access_code,
          digitInputMode: pbx.digit_input_mode,
          parsed,
        })
      ).toThrow(/simulated call_legs failure/i);

      const afterCalls = (db.prepare('SELECT COUNT(*) as c FROM logical_calls').get() as { c: number }).c;
      const afterCharges = (db.prepare('SELECT COUNT(*) as c FROM call_charges').get() as { c: number }).c;
      const rawStatus = db.prepare('SELECT correlation_status FROM raw_smdr_records WHERE id = ?').get(rawRecordId) as {
        correlation_status: string;
      };
      expect(afterCalls).toBe(beforeCalls);
      expect(afterCharges).toBe(beforeCharges);
      expect(rawStatus.correlation_status).toBe('pending');
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${triggerName};`);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawRecordId);
    }

    // 2. Retried manual report schedule run leaves next_run_at untouched
    const fixedNextRun = '2099-01-15T06:00:00.000Z';
    const schedInsert = db
      .prepare(
        "INSERT INTO report_schedules (name, report_type, frequency, format, recipients, enabled, next_run_at) VALUES (?, 'department_summary', 'daily 06:00', 'csv', 'ops@example.com', 1, ?)"
      )
      .run(`P55 Manual ${suffix}`, fixedNextRun);
    const schedId = Number(schedInsert.lastInsertRowid);
    const manualRunInsert = db
      .prepare(
        "INSERT INTO report_schedule_runs (schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status, next_retry_at) VALUES (?, ?, '2026-12-20T06:00:00.000Z', '2026-12-20T06:00:00.000Z', 'retry_pending', 1, 'failed', '2026-12-20T06:01:00.000Z')"
      )
      .run(schedId, `manual:p55-${suffix}`);
    const manualRunId = Number(manualRunInsert.lastInsertRowid);
    try {
      const outcome = await processDueReportSchedules({
        now: new Date('2026-12-20T06:05:00.000Z'),
        transport: {
          name: 'p55-test-transport',
          isConfigured: true,
          async deliver() {
            return { delivered: true, mode: 'delivered', message: 'ok' };
          },
        },
      });
      expect(outcome.runs.some((r) => r.runId === manualRunId && r.status === 'completed')).toBe(true);
      const updatedSched = db.prepare('SELECT next_run_at FROM report_schedules WHERE id = ?').get(schedId) as {
        next_run_at: string | null;
      };
      expect(updatedSched.next_run_at).toBe(fixedNextRun);
    } finally {
      db.prepare('DELETE FROM report_schedule_runs WHERE id = ?').run(manualRunId);
      db.prepare('DELETE FROM report_schedules WHERE id = ?').run(schedId);
    }

    // 3. saveUiThemeSettings ignores invalid colorMode/accentHue values
    const origTheme = getUiThemeSettings();
    try {
      const safeTheme = saveUiThemeSettings({
        colorMode: 'neon' as 'light',
        accentHue: 'rainbow' as 'teal',
      });
      expect(safeTheme.colorMode).toBe(origTheme.colorMode);
      expect(safeTheme.accentHue).toBe(origTheme.accentHue);
    } finally {
      saveUiThemeSettings({
        colorMode: origTheme.colorMode,
        accentHue: origTheme.accentHue,
        glassBlurPx: origTheme.glassBlurPx,
        glassTintPct: origTheme.glassTintPct,
      });
    }

    // 4. Frontend unmount guard & drawer backdrop semantics
    const cpModalSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ChangePasswordModal.tsx'), 'utf8');
    expect(cpModalSrc).toMatch(/if \(!mountedRef\.current\) return;\s*setAuthToken\(res\.token\);/);

    const drawerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CallDetailDrawer.tsx'), 'utf8');
    expect(drawerSrc).toContain('role="presentation"');
  });

  it('pass 56: fails closed on signToken without valid token_version and keeps @types/nodemailer in devDependencies', () => {
    const missingUserId = 999_999_991;
    expect(() =>
      signToken({
        id: missingUserId,
        username: 'ghost-user',
        fullName: 'Ghost User',
        email: 'ghost@example.com',
        role: 'Report Viewer',
        departmentId: null,
      })
    ).toThrow(/user record not found/i);

    for (const badVersion of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        signToken({
          id: missingUserId,
          username: 'ghost-user',
          fullName: 'Ghost User',
          email: 'ghost@example.com',
          role: 'Report Viewer',
          departmentId: null,
          tokenVersion: badVersion,
        })
      ).toThrow(/invalid token_version/i);
    }

    const tempUsername = `pass56_user_${Date.now()}`;
    const ins = db
      .prepare(
        "INSERT INTO users (username, full_name, email, role, password_hash, token_version, active) VALUES (?, ?, ?, 'Report Viewer', ?, 4, 1)"
      )
      .run(tempUsername, 'Pass 56 User', `${tempUsername}@example.com`, hashPassword('Pass56Test!123'));
    const tempUserId = Number(ins.lastInsertRowid);
    try {
      const token = signToken({
        id: tempUserId,
        username: tempUsername,
        fullName: 'Pass 56 User',
        email: `${tempUsername}@example.com`,
        role: 'Report Viewer',
        departmentId: null,
      });
      const [payloadB64] = token.split('.');
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { tv: number };
      expect(payload.tv).toBe(4);
    } finally {
      db.prepare('DELETE FROM users WHERE id = ?').run(tempUserId);
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@types/nodemailer']).toBeUndefined();
    expect(pkg.devDependencies?.['@types/nodemailer']).toBeDefined();
  });

  it('pass 57: wraps extension assignment mutations atomically, blocks retrying pending deliveries, clears stale reconciliation detail, and marks Save Tariff backdrop presentational', async () => {
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
    const empAId = Number(
      db
        .prepare("INSERT INTO employees (employee_code, full_name, email) VALUES (?, 'Pass57 Emp A', ?)")
        .run(`P57A_${suffix}`, `p57a_${suffix}@example.com`).lastInsertRowid
    );
    const empBId = Number(
      db
        .prepare("INSERT INTO employees (employee_code, full_name, email) VALUES (?, 'Pass57 Emp B', ?)")
        .run(`P57B_${suffix}`, `p57b_${suffix}@example.com`).lastInsertRowid
    );
    const adminId = Number(
      db
        .prepare(
          "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Pass57 Admin', ?, 'System Administrator', NULL, ?, 1)"
        )
        .run(`p57_admin_${suffix}`, `p57_admin_${suffix}@example.com`, hashPassword('Pass57Secret!123')).lastInsertRowid
    );
    const pendingDeliveryId = Number(
      db
        .prepare(
          `INSERT INTO notification_deliveries (
             event_kind, channel, target, subject, payload_json, status, attempt_count
           ) VALUES ('alert', 'email', 'ops@example.com', 'Pass57 Pending', '{}', 'pending', 2)`
        )
        .run().lastInsertRowid
    );

    const extNum = `57${String(Date.now()).slice(-4)}`;
    const extNewNum = `58${String(Date.now()).slice(-4)}`;
    let createdExtId: number | null = null;
    const unknownExtId = Number(
      db
        .prepare(
          `INSERT INTO unknown_extensions (
             pbx_id, extension_number, first_seen_at, last_seen_at, total_call_count, assignment_status
           ) VALUES (?, ?, datetime('now'), datetime('now'), 1, 'unassigned')`
        )
        .run(pbx.id, extNum).lastInsertRowid
    );

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const token = signToken({
      id: adminId,
      username: `p57_admin_${suffix}`,
      fullName: 'Pass57 Admin',
      email: `p57_admin_${suffix}@example.com`,
      role: 'System Administrator',
      departmentId: null,
    });

    try {
      // 1. Seed initial active holder for extNum
      const initial = assignExtensionToEmployee({
        pbxId: pbx.id,
        extensionNumber: extNum,
        employeeId: empAId,
        effectiveFrom: '2026-01-01',
        applyToHistoricalUnassigned: false,
      });
      createdExtId = initial.extensionId;

      const assignBefore = db
        .prepare('SELECT id, effective_to FROM extension_assignments WHERE extension_id = ? AND employee_id = ?')
        .get(createdExtId, empAId) as { id: number; effective_to: string | null };
      expect(assignBefore.effective_to).toBeNull();

      // 2. Abort mid-transaction on INSERT into extension_assignments -> prior holder must remain open & new ext must roll back
      db.exec(`
        CREATE TRIGGER pass57_abort_assign_insert
        BEFORE INSERT ON extension_assignments
        BEGIN
          SELECT RAISE(ABORT, 'pass57_assign_boom');
        END;
      `);
      try {
        expect(() =>
          assignExtensionToEmployee({
            pbxId: pbx.id,
            extensionNumber: extNum,
            employeeId: empBId,
            effectiveFrom: '2026-06-01',
            allowReassign: true,
            applyToHistoricalUnassigned: false,
          })
        ).toThrow(/pass57_assign_boom/i);

        const assignAfter = db
          .prepare('SELECT effective_to FROM extension_assignments WHERE id = ?')
          .get(assignBefore.id) as { effective_to: string | null };
        expect(assignAfter.effective_to).toBeNull();

        expect(() =>
          assignExtensionToEmployee({
            pbxId: pbx.id,
            extensionNumber: extNewNum,
            employeeId: empBId,
            effectiveFrom: '2026-06-01',
            applyToHistoricalUnassigned: false,
          })
        ).toThrow(/pass57_assign_boom/i);
        const orphanExt = db
          .prepare('SELECT id FROM extensions WHERE pbx_id = ? AND extension_number = ?')
          .get(pbx.id, extNewNum);
        expect(orphanExt).toBeUndefined();
      } finally {
        db.exec('DROP TRIGGER IF EXISTS pass57_abort_assign_insert;');
      }

      // 3. Abort mid-transaction inside unassignExtension -> active assignment must remain open
      db.exec(`
        CREATE TRIGGER pass57_abort_unknown_update
        BEFORE UPDATE ON unknown_extensions
        BEGIN
          SELECT RAISE(ABORT, 'pass57_unassign_boom');
        END;
      `);
      try {
        expect(() =>
          unassignExtension({
            extensionId: createdExtId!,
            effectiveTo: '2026-07-01',
          })
        ).toThrow(/pass57_unassign_boom/i);

        const stillOpen = db
          .prepare('SELECT effective_to FROM extension_assignments WHERE id = ?')
          .get(assignBefore.id) as { effective_to: string | null };
        expect(stillOpen.effective_to).toBeNull();
      } finally {
        db.exec('DROP TRIGGER IF EXISTS pass57_abort_unknown_update;');
      }

      // 4. Retry endpoint rejects pending deliveries with 409 and preserves attempt_count
      const retryRes = await fetch(`http://127.0.0.1:${port}/api/v1/notifications/deliveries/${pendingDeliveryId}/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(retryRes.status).toBe(409);
      const deliveryRow = db
        .prepare('SELECT status, attempt_count FROM notification_deliveries WHERE id = ?')
        .get(pendingDeliveryId) as { status: string; attempt_count: number };
      expect(deliveryRow.status).toBe('pending');
      expect(deliveryRow.attempt_count).toBe(2);

      // 5. Frontend guards
      const reconSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CarrierReconciliationPanel.tsx'), 'utf8');
      expect(reconSrc).toContain('prev && prev.batch.id === selectedBatchId ? prev : null');
      expect(reconSrc).toContain('const id = raw ? Number(raw) : NaN;');
      expect(reconSrc).toContain('setSelectedBatchId(Number.isFinite(id) && id > 0 ? id : null);');

      const tariffsSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AccountingTariffsView.tsx'), 'utf8');
      expect(tariffsSrc).toMatch(/showSaveTariffModal && selectedPlan && canManageTariffs && \(\s*<div\s+role="presentation"/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.exec('DROP TRIGGER IF EXISTS pass57_abort_assign_insert;');
      db.exec('DROP TRIGGER IF EXISTS pass57_abort_unknown_update;');
      db.prepare('DELETE FROM notification_deliveries WHERE id = ?').run(pendingDeliveryId);
      db.prepare('DELETE FROM unknown_extensions WHERE id = ?').run(unknownExtId);
      if (createdExtId !== null) {
        db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(createdExtId);
        db.prepare('DELETE FROM extensions WHERE id = ?').run(createdExtId);
      }
      db.prepare('DELETE FROM extensions WHERE pbx_id = ? AND extension_number = ?').run(pbx.id, extNewNum);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(empAId, empBId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
    }
  });

  it('Pass 58: serializes database restores, wraps special/locked-period correlation paths atomically, and checks mounted/keyboard guards', async () => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const pbx = db
      .prepare('SELECT id, site_id, home_area_code, trunk_access_code, digit_input_mode FROM pbx_systems LIMIT 1')
      .get() as {
      id: number;
      site_id: number;
      home_area_code: string;
      trunk_access_code: string;
      digit_input_mode: 'user' | 'smdr';
    };

    // 1. Concurrent restoreDatabaseFromBackupFile calls are serialized with BackupRestoreInProgressError
    const tmpBackupPath = path.join(BACKUPS_DIR, `pass58-restore-src-${suffix}.db`);
    const createdPreRestoreFiles: string[] = [];
    try {
      await db.backup(tmpBackupPath);
      const [r1, r2] = await Promise.allSettled([
        restoreDatabaseFromBackupFile(tmpBackupPath),
        restoreDatabaseFromBackupFile(tmpBackupPath),
      ]);
      const fulfilled = [r1, r2].filter(
        (r): r is PromiseFulfilledResult<{ preRestoreFileName: string; counts: { calls: number; pbxSystems: number; users: number } }> =>
          r.status === 'fulfilled'
      );
      const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(BackupRestoreInProgressError);
      expect(isDatabaseRestoreInProgress()).toBe(false);
      createdPreRestoreFiles.push(path.join(BACKUPS_DIR, fulfilled[0].value.preRestoreFileName));
    } finally {
      fs.rmSync(tmpBackupPath, { force: true });
      for (const f of createdPreRestoreFiles) {
        fs.rmSync(f, { force: true });
      }
    }

    // 2. Special system record (clock_malfunction) rolls back atomically when raw_smdr_records UPDATE fails
    const specialDiag = `p58 clock malfunction diag ${suffix}`;
    const specialRawId = Number(
      db
        .prepare(
          "INSERT INTO raw_smdr_records (pbx_id, raw_text, record_length, source_type, source_checksum, parse_status, correlation_status) VALUES (?, ?, ?, 'import', ?, 'parsed', 'pending')"
        )
        .run(pbx.id, `CLK-${suffix}`, 12, `p58-special-${suffix}`).lastInsertRowid
    );
    const beforeDeliveries = (db.prepare('SELECT COUNT(*) as c FROM notification_deliveries').get() as { c: number }).c;
    const specialTrigger = `pass58_abort_special_${suffix}`;
    db.exec(`
      CREATE TRIGGER ${specialTrigger}
      BEFORE UPDATE ON raw_smdr_records
      WHEN NEW.id = ${specialRawId}
      BEGIN
        SELECT RAISE(ABORT, 'pass58_special_abort');
      END;
    `);
    try {
      expect(() =>
        processAndCorrelateParsedLeg({
          rawRecordId: specialRawId,
          pbxId: pbx.id,
          siteId: pbx.site_id,
          homeAreaCode: pbx.home_area_code,
          trunkAccessCode: pbx.trunk_access_code,
          digitInputMode: pbx.digit_input_mode,
          parsed: {
            ok: true,
            recordType: 'clock_malfunction',
            profileCode: 'special',
            startedAtIso: '2026-12-15T10:00:00.000Z',
            callingParty: 'SYSTEM',
            calledParty: 'EVENT',
            completionStatus: 'S',
            fields: [],
            diagnostics: [specialDiag],
          },
        })
      ).toThrow(/pass58_special_abort/i);

      const legCount = (db.prepare('SELECT COUNT(*) as c FROM call_legs WHERE raw_record_id = ?').get(specialRawId) as { c: number }).c;
      const alertCount = (db.prepare('SELECT COUNT(*) as c FROM alert_events WHERE details LIKE ?').get(`%${specialDiag}%`) as { c: number }).c;
      const afterDeliveries = (db.prepare('SELECT COUNT(*) as c FROM notification_deliveries').get() as { c: number }).c;
      expect(legCount).toBe(0);
      expect(alertCount).toBe(0);
      expect(afterDeliveries).toBe(beforeDeliveries);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${specialTrigger};`);
      db.prepare('DELETE FROM alert_events WHERE details LIKE ?').run(`%${specialDiag}%`);
      db.prepare('DELETE FROM call_legs WHERE raw_record_id = ?').run(specialRawId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(specialRawId);
    }

    // 3. locked_period_held path rolls back atomically when alert_events INSERT fails
    const periodCode = `P58-LOCK-${suffix}`;
    const periodId = Number(
      db
        .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES (?, '2098-03-01', '2098-03-31', 'locked', ?, 'tester')")
        .run(periodCode, new Date().toISOString()).lastInsertRowid
    );
    const holdRawId = Number(
      db
        .prepare(
          "INSERT INTO raw_smdr_records (pbx_id, raw_text, record_length, source_type, source_checksum, parse_status, correlation_status) VALUES (?, ?, ?, 'import', ?, 'parsed', 'pending')"
        )
        .run(pbx.id, `HLD-${suffix}`, 12, `p58-hold-${suffix}`).lastInsertRowid
    );
    const holdTrigger = `pass58_abort_hold_${suffix}`;
    db.exec(`
      CREATE TRIGGER ${holdTrigger}
      BEFORE INSERT ON alert_events
      WHEN NEW.title = 'SMDR Record Held — Locked Billing Period'
      BEGIN
        SELECT RAISE(ABORT, 'pass58_hold_abort');
      END;
    `);
    try {
      expect(() =>
        processAndCorrelateParsedLeg({
          rawRecordId: holdRawId,
          pbxId: pbx.id,
          siteId: pbx.site_id,
          homeAreaCode: pbx.home_area_code,
          trunkAccessCode: pbx.trunk_access_code,
          digitInputMode: pbx.digit_input_mode,
          parsed: {
            ok: true,
            recordType: 'call',
            profileCode: 'level2_207',
            startedAtIso: '2098-03-10T10:00:00.000Z',
            durationSec: 60,
            callingParty: '2001',
            calledParty: 'T001',
            dialedDigits: '09171234567',
            completionStatus: 'A',
            callIdentifier: `H${suffix.slice(0, 6)}`,
            fields: [],
            diagnostics: [],
          },
        })
      ).toThrow(/pass58_hold_abort/i);

      const rawAfter = db
        .prepare('SELECT correlation_status, locked_period_id, correlation_error FROM raw_smdr_records WHERE id = ?')
        .get(holdRawId) as { correlation_status: string; locked_period_id: number | null; correlation_error: string | null };
      const holdAlertCount = (
        db.prepare('SELECT COUNT(*) as c FROM alert_events WHERE details LIKE ?').get(`%#${holdRawId}%`) as { c: number }
      ).c;
      expect(rawAfter.correlation_status).toBe('pending');
      expect(rawAfter.locked_period_id).toBeNull();
      expect(rawAfter.correlation_error).toBeNull();
      expect(holdAlertCount).toBe(0);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS ${holdTrigger};`);
      db.prepare('DELETE FROM alert_events WHERE details LIKE ?').run(`%#${holdRawId}%`);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(holdRawId);
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
    }

    // 4. Route-level concurrency guard and frontend mount/focus-visibility guards
    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
    expect(routesSrc).toContain('if (isDatabaseRestoreInProgress())');
    expect(routesSrc).toContain('if (err instanceof BackupRestoreInProgressError)');
    expect(routesSrc).toContain('if (!isDatabaseRestoreInProgress()) {\n          smdrCollector.startAll();');

    const adminSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toMatch(/if\s*\(!mountedRef\.current\)\s*return;\s*if\s*\(res\.token\)\s*\{\s*setAuthToken\(res\.token\);/);

    const inspectorSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(inspectorSrc).toContain('focus-within:ring-2 focus-within:ring-[var(--accent-primary)]');
    expect(inspectorSrc).toMatch(/accept="\.txt,\.log,\.smdr"[\s\S]{0,120}className="sr-only"/);
  });

  it('Pass 59: recomputes historical import batch counts idempotently on retry, hardens collector socket teardown/backoff, and resets stale CallDetailDrawer state', async () => {
    const { importHistoricalSmdrContent } = await import('../src/server/smdr/collector.ts');
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
    const suffix = crypto.randomBytes(3).toString('hex');

    const line1 = encodeFixedWidthRecord('level2_207', {
      date: '12/20',
      start_time: '09:10:00',
      duration: '00:01:15',
      calling_party: '2001',
      called_party: 'T001',
      dialed_digits: '09175551234',
      completion_status: 'A',
      call_identifier: `P${suffix}1`,
    });
    const line2 = encodeFixedWidthRecord('level2_207', {
      date: '12/20',
      start_time: '09:12:00',
      duration: '00:00:45',
      calling_party: '2002',
      called_party: 'T001',
      dialed_digits: '09175555678',
      completion_status: 'A',
      call_identifier: `P${suffix}2`,
    });
    const badLine = 'CORRUPT_SMDR_LINE_PASS59';
    const content = [line1, line2, badLine].join('\n');
    const checksum = crypto.createHash('sha256').update(content).digest('hex');

    try {
      // Seed a partial/failed batch where counters were previously inflated and line 2 is pending retry
      db.prepare(
        `INSERT INTO smdr_import_batches (pbx_id, file_name, checksum, total_lines, processed_lines, imported_count, quarantined_count, status)
         VALUES (?, 'pass59-retry.log', ?, 3, 2, 1, 1, 'failed')`
      ).run(pbx.id, checksum);

      const line1RawId = Number(
        db
          .prepare(
            `INSERT INTO raw_smdr_records (pbx_id, source_type, source_file, source_checksum, source_line, raw_text, record_length, parse_status, correlation_status)
             VALUES (?, 'import', 'pass59-retry.log', ?, 1, ?, ?, 'parsed', 'correlated')`
          )
          .run(pbx.id, checksum, line1, line1.length).lastInsertRowid
      );
      db.prepare(
        `INSERT INTO raw_smdr_records (pbx_id, source_type, source_file, source_checksum, source_line, raw_text, record_length, parse_status, correlation_status)
         VALUES (?, 'import', 'pass59-retry.log', ?, 2, ?, ?, 'parsed', 'failed')`
      ).run(pbx.id, checksum, line2, line2.length);
      db.prepare(
        `INSERT INTO raw_smdr_records (pbx_id, source_type, source_file, source_checksum, source_line, raw_text, record_length, parse_status)
         VALUES (?, 'import', 'pass59-retry.log', ?, 3, ?, ?, 'quarantined')`
      ).run(pbx.id, checksum, badLine, badLine.length);

      expect(line1RawId).toBeGreaterThan(0);

      // Retry resumes line 2 only; recomputed counters must equal exact distinct row state (3/2/1, never 4)
      const res = importHistoricalSmdrContent(pbx.id, 'pass59-retry.log', content);
      expect(res.skippedDuplicateFile).toBe(false);
      expect(res.imported).toBe(1);
      expect(res.failed).toBe(0);

      const batch = db
        .prepare(
          'SELECT status, total_lines, processed_lines, imported_count, quarantined_count FROM smdr_import_batches WHERE pbx_id = ? AND checksum = ?'
        )
        .get(pbx.id, checksum) as {
        status: string;
        total_lines: number;
        processed_lines: number;
        imported_count: number;
        quarantined_count: number;
      };
      expect(batch.status).toBe('completed');
      expect(batch.total_lines).toBe(3);
      expect(batch.processed_lines).toBe(3);
      expect(batch.imported_count).toBe(2);
      expect(batch.quarantined_count).toBe(1);

      // Backoff floor and safe socket destroy checks
      const collectorSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/smdr/collector.ts'), 'utf8');
      expect(collectorSrc).toContain("conn.socket.removeAllListeners();\n      conn.socket.on('error', () => {});\n      conn.socket.destroy();");
      expect(collectorSrc).toContain("state.socket.removeAllListeners();\n        state.socket.on('error', () => {});\n        state.socket.destroy();");
      expect(collectorSrc).toContain('const initialSec = Math.max(');
      expect(collectorSrc).toContain('const maxSec = Math.max(');

      // CallDetailDrawer clears copyTimerRef and resets stale data when switching callId
      const drawerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CallDetailDrawer.tsx'), 'utf8');
      expect(drawerSrc).toContain('setData((prev) => (prev && prev.call.id === callId ? prev : null));');
      expect(drawerSrc).toMatch(/useEffect\(\(\) => \{\s*if \(copyTimerRef\.current\) \{\s*clearTimeout\(copyTimerRef\.current\);\s*copyTimerRef\.current = null;\s*\}/);
      expect(drawerSrc.indexOf('const copyTimerRef =')).toBeLessThan(drawerSrc.indexOf('if (copyTimerRef.current)'));
    } finally {
      const rawIds = db
        .prepare('SELECT id FROM raw_smdr_records WHERE pbx_id = ? AND source_checksum = ?')
        .all(pbx.id, checksum) as Array<{ id: number }>;
      for (const r of rawIds) {
        const legs = db
          .prepare('SELECT logical_call_id FROM call_legs WHERE raw_record_id = ?')
          .all(r.id) as Array<{ logical_call_id: number }>;
        db.prepare('DELETE FROM call_legs WHERE raw_record_id = ?').run(r.id);
        for (const l of legs) {
          db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(l.logical_call_id);
          db.prepare('DELETE FROM alert_events WHERE logical_call_id = ?').run(l.logical_call_id);
          db.prepare('DELETE FROM logical_calls WHERE id = ?').run(l.logical_call_id);
        }
        db.prepare('DELETE FROM smdr_parse_errors WHERE raw_record_id = ?').run(r.id);
      }
      db.prepare('DELETE FROM raw_smdr_records WHERE pbx_id = ? AND source_checksum = ?').run(pbx.id, checksum);
      db.prepare('DELETE FROM smdr_import_batches WHERE pbx_id = ? AND checksum = ?').run(pbx.id, checksum);
    }
  });

  it('isolates fallback trunk group resolution per PBX, guards restore/retention/backup concurrency, and flushes dirty appearance sliders on close (Pass 60)', () => {
    const site = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
    const suf = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const pbxAId = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, collection_enabled, status) VALUES (?, ?, '127.0.0.1', 11798, ?, 'auto', 0, 'idle')"
        )
        .run(site.id, `Pass60 PBX A ${suf}`, `A${suf.slice(-4)}`).lastInsertRowid
    );
    const pbxBId = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, collection_enabled, status) VALUES (?, ?, '127.0.0.1', 11799, ?, 'auto', 0, 'idle')"
        )
        .run(site.id, `Pass60 PBX B ${suf}`, `B${suf.slice(-4)}`).lastInsertRowid
    );
    let privTgBId = 0;

    try {
      privTgBId = Number(
        db
          .prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type, tariff_plan_id) VALUES (?, ?, 'Pass60 Private Tie B', 'private', NULL)")
          .run(pbxBId, `P60B${suf.slice(-4)}`).lastInsertRowid
      );

      // PBX B's own private trunk group resolves as private tie trunk
      const ownCtx = resolveTrunkAndPlanForCall({
        pbxId: pbxBId,
        trunkNumber: null,
        trunkGroupId: privTgBId,
      });
      expect(ownCtx.isPrivateTieTrunk).toBe(true);
      expect(ownCtx.trunkGroupId).toBe(privTgBId);

      // PBX A must NOT inherit PBX B's private trunk group classification or ID
      const crossPbxCtx = resolveTrunkAndPlanForCall({
        pbxId: pbxAId,
        trunkNumber: null,
        trunkGroupId: privTgBId,
      });
      expect(crossPbxCtx.isPrivateTieTrunk).toBe(false);
      expect(crossPbxCtx.trunkGroupId).toBeNull();

      // Retention concurrency helper defaults to false
      expect(isRetentionInProgress()).toBe(false);

      // Verify retention.ts restore guards and atomic post-purge metadata + audit transaction
      const retentionSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/retention.ts'), 'utf8');
      expect(retentionSrc).toContain('export function isRetentionInProgress(): boolean');
      expect(retentionSrc).toContain("if (isDatabaseRestoreInProgress()) {\n    throw new Error('A database restore is in progress. Please wait before running data retention.');\n  }");
      expect(retentionSrc).toContain('if (isDatabaseRestoreInProgress()) return;');
      expect(retentionSrc).toMatch(/db\.transaction\(\(\) => \{\s*saveDataRetentionPolicy\(/);

      // Verify routes.ts guards backup/restore/retention conflicts and scopes fallback trunk_groups lookup by pbx_id
      const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
      expect(routesSrc).toContain("SELECT trunk_type, tariff_plan_id FROM trunk_groups WHERE id = ? AND pbx_id = ?");
      expect(routesSrc).toContain('if (isRetentionInProgress())');
      expect(routesSrc).toContain("msg.includes('restore is in progress')");
      expect((routesSrc.match(/if \(isDatabaseRestoreInProgress\(\)\)/g) || []).length).toBeGreaterThanOrEqual(4);

      // Verify WorkspaceAppearancePopover flushes pending dirty slider changes on close paths
      const popoverSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/WorkspaceAppearancePopover.tsx'), 'utf8');
      expect(popoverSrc).toContain('function flushPendingSliderSave()');
      expect(popoverSrc).toContain('latestThemeRef.current = next;');
      expect((popoverSrc.match(/flushPendingSliderSave\(\);/g) || []).length).toBeGreaterThanOrEqual(4);
    } finally {
      if (privTgBId) db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(privTgBId);
      db.prepare('DELETE FROM pbx_systems WHERE id IN (?, ?)').run(pbxAId, pbxBId);
    }
  });

  it('keeps drill-down joins consistent, falls back to enterprise timezone for display, preserves trunk group codes on missing legs, and raises reconciliation CSV cap (Pass 61)', () => {
    const ent = db.prepare('SELECT id, timezone FROM enterprises ORDER BY id ASC LIMIT 1').get() as { id: number; timezone: string | null };
    const site = db.prepare('SELECT id, timezone FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number; timezone: string | null };
    const suf = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;

    const pbxId = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, timezone, collection_enabled, status) VALUES (?, ?, '127.0.0.1', 11797, ?, 'auto', '', 0, 'idle')"
        )
        .run(site.id, `Pass61 PBX ${suf}`, `C${suf.slice(-4)}`).lastInsertRowid
    );
    const tgId = Number(
      db
        .prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type, tariff_plan_id) VALUES (?, ?, 'Pass61 SIP Trunk', 'public', NULL)")
        .run(pbxId, `P61TG${suf.slice(-3)}`).lastInsertRowid
    );

    let callId = 0;
    let orphanCallId = 0;
    const prevSiteTz = site.timezone;
    const prevEntTz = ent.timezone;

    try {
      // Blank site timezone and set enterprise timezone to UTC so fallback is observable
      db.prepare("UPDATE sites SET timezone = '' WHERE id = ?").run(site.id);
      db.prepare("UPDATE enterprises SET timezone = 'UTC' WHERE id = ?").run(ent.id);

      // 2026-06-15T20:30:00.000Z is 2026-06-15 20:30 in UTC, but 2026-06-16 04:30 in Asia/Manila
      callId = Number(
        db
          .prepare(
            `INSERT INTO logical_calls (
              correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
              direction, destination_type, outcome, billing_status, calling_party, called_party,
              trunk_group_id, trunk_identifier, local_business_date
            ) VALUES (?, ?, ?, '2026-06-15T20:30:00.000Z', '2026-06-15T20:31:00.000Z', 60, 60,
                      'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '1001', '09171234567', ?, 'T001', '2026-06-15')`
          )
          .run(`p61-call-${suf}`, pbxId, site.id, tgId).lastInsertRowid
      );

      // Enterprise timezone fallback in call-detail report dataset (F-300)
      const detailDs = buildReportDataset('outbound_detail', {
        startDate: '2026-06-15',
        endDate: '2026-06-15',
        trunkGroupId: tgId,
        groupBy: 'call',
      });
      expect(detailDs.rows.length).toBeGreaterThanOrEqual(1);
      const startedCell = String(detailDs.rows[0]?.[0] ?? '');
      expect(startedCell).toContain('2026-06-15');
      expect(startedCell).toContain('20:30');

      // Missing-leg trunk concurrency row preserves trunk group code in label (F-301)
      const tgCode = `P61TG${suf.slice(-3)}`;
      const concDs = buildReportDataset('trunk_concurrency', {
        startDate: '2026-06-15',
        endDate: '2026-06-15',
        trunkGroupId: tgId,
      });
      const serialized = JSON.stringify(concDs.rows);
      expect(serialized).toContain(`Pass61 SIP Trunk (${tgCode})`);

      // Drill-down includes call even if site_id points to a missing site row (F-299)
      db.pragma('foreign_keys = OFF');
      try {
        orphanCallId = Number(
          db
            .prepare(
              `INSERT INTO logical_calls (
                correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
                direction, destination_type, outcome, billing_status, calling_party, called_party,
                trunk_group_id, trunk_identifier, local_business_date
              ) VALUES (?, ?, 99999999, '2026-06-15T20:40:00.000Z', '2026-06-15T20:41:00.000Z', 60, 60,
                        'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '1002', '09171234568', ?, 'T001', '2026-06-15')`
            )
            .run(`p61-orphan-${suf}`, pbxId, tgId).lastInsertRowid
        );
      } finally {
        db.pragma('foreign_keys = ON');
      }

      const drill = queryReportDrilldownCalls({
        reportType: 'outbound_detail',
        filters: { startDate: '2026-06-15', endDate: '2026-06-15', trunkGroupId: tgId },
        page: 1,
        limit: 50,
      });
      expect(drill.total).toBe(2);
      expect(drill.items.length).toBe(2);

      // Verify reconciliation CSV export raised past 50k invoice cap (F-302)
      const recSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/reconciliation.ts'), 'utf8');
      expect(recSrc).toContain('limit: 200_000');
      expect(recSrc).toContain('200_000\n  );');

      // Verify routes.ts aligns LEFT JOINs and enterprise timezone fallback across calls endpoints (F-299, F-300)
      const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
      const tzFallbacks = routesSrc.match(/COALESCE\(NULLIF\(TRIM\(p\.timezone\), ''\), NULLIF\(TRIM\(s\.timezone\), ''\), NULLIF\(TRIM\(e_tz\.timezone\), ''\), 'Asia\/Manila'\) as pbx_timezone/g) || [];
      expect(tzFallbacks.length).toBe(3);
      expect((routesSrc.match(/LEFT JOIN sites s ON s\.id = lc\.site_id/g) || []).length).toBeGreaterThanOrEqual(9);

      // Verify HelpView documents Supervisor fail-closed department scoping (F-303)
      const helpSrc = fs.readFileSync(path.join(process.cwd(), 'src/views/HelpView.tsx'), 'utf8');
      expect(helpSrc).toContain('Supervisor');
      expect(helpSrc).toContain('Fail-Closed Department Scoping:');
    } finally {
      db.prepare('UPDATE sites SET timezone = ? WHERE id = ?').run(prevSiteTz, site.id);
      db.prepare('UPDATE enterprises SET timezone = ? WHERE id = ?').run(prevEntTz, ent.id);
      if (callId) db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      if (orphanCallId) db.prepare('DELETE FROM logical_calls WHERE id = ?').run(orphanCallId);
      if (tgId) db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(tgId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }
  });

  it('Pass 62: guards report scheduler and notification worker against restores, re-checks enabled schedules mid-loop, and preserves PBX timezone fallback', async () => {
    const suf = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    let orphanPbxId: number | null = null;
    let schedAId: number | null = null;
    let schedBId: number | null = null;
    const createdFiles: string[] = [];

    try {
      // 1. getControllerTimeZone keeps p.timezone when site row is missing (F-307)
      db.pragma('foreign_keys = OFF');
      try {
        orphanPbxId = Number(
          db
            .prepare(
              `INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, timezone, parser_profile, status, collection_enabled)
               VALUES (99999998, ?, '127.0.0.1', 5152, ?, 'America/New_York', 'auto', 'idle', 0)`
            )
            .run(`Pass62 Orphan PBX ${suf}`, `P62${suf.slice(-4)}`).lastInsertRowid
        );
      } finally {
        db.pragma('foreign_keys = ON');
      }
      expect(getControllerTimeZone(orphanPbxId)).toBe('America/New_York');

      // 2. processDueReportSchedules re-checks enabled = 1 per schedule inside step 3 loop (F-306)
      const pastDueIso = '2026-06-01T00:00:00.000Z';
      schedAId = Number(
        db
          .prepare(
            `INSERT INTO report_schedules (name, report_type, frequency, recipients, format, timezone, enabled, next_run_at, delivery_channel, filters_verified, filters_json)
             VALUES (?, 'outbound_detail', 'daily 06:00', 'ops@example.com', 'csv', 'UTC', 1, ?, 'email', 1, '{}')`
          )
          .run(`Pass62 Sched A ${suf}`, pastDueIso).lastInsertRowid
      );
      schedBId = Number(
        db
          .prepare(
            `INSERT INTO report_schedules (name, report_type, frequency, recipients, format, timezone, enabled, next_run_at, delivery_channel, filters_verified, filters_json)
             VALUES (?, 'outbound_detail', 'daily 06:00', 'ops@example.com', 'csv', 'UTC', 1, ?, 'email', 1, '{}')`
          )
          .run(`Pass62 Sched B ${suf}`, pastDueIso).lastInsertRowid
      );

      const deliveredIds: number[] = [];
      const res = await processDueReportSchedules({
        now: new Date('2026-06-02T00:00:00.000Z'),
        transport: {
          name: 'pass62_mock',
          isConfigured: true,
          async deliver(ctx) {
            deliveredIds.push(ctx.scheduleId);
            if (ctx.fileName) createdFiles.push(ctx.fileName);
            if (ctx.scheduleId === schedAId && schedBId !== null) {
              db.prepare('UPDATE report_schedules SET enabled = 0 WHERE id = ?').run(schedBId);
            }
            return { delivered: true, mode: 'delivered', message: 'ok' };
          },
        },
      });
      expect(deliveredIds).toContain(schedAId);
      expect(deliveredIds).not.toContain(schedBId);
      expect(res.skipped).toBeGreaterThanOrEqual(1);

      // 3. Verify GET /pbx LEFT JOIN + NULLIF(TRIM(...)) and restore guards (F-304, F-305, F-307)
      const schedulerSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/reportScheduler.ts'), 'utf8');
      expect(schedulerSrc).toContain('if (tickInFlight || isDatabaseRestoreInProgress()) return;');
      expect((schedulerSrc.match(/if \(isDatabaseRestoreInProgress\(\)\)/g) || []).length).toBeGreaterThanOrEqual(3);

      const notificationsSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/notifications.ts'), 'utf8');
      expect(notificationsSrc).toContain('if (workerRunning || isDatabaseRestoreInProgress()) return;');
      expect((notificationsSrc.match(/if \(isDatabaseRestoreInProgress\(\)\)/g) || []).length).toBeGreaterThanOrEqual(2);

      const routesSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/routes.ts'), 'utf8');
      expect(routesSrc).toContain("COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e.timezone), ''), 'Asia/Manila') as effective_timezone");
      expect(routesSrc).toContain('LEFT JOIN sites s ON s.id = p.site_id');
      expect(routesSrc).toContain('LEFT JOIN enterprises e ON e.id = s.enterprise_id');
      expect((routesSrc.match(/if \(isDatabaseRestoreInProgress\(\)\)/g) || []).length).toBeGreaterThanOrEqual(5);
    } finally {
      for (const f of createdFiles) {
        try {
          db.prepare('DELETE FROM report_jobs WHERE file_name = ?').run(f);
        } catch {
          // Ignore temp report_jobs cleanup error
        }
        try {
          fs.rmSync(resolveSafeReportPath(f), { force: true });
        } catch {
          // Ignore temp report cleanup error
        }
      }
      if (schedAId !== null) {
        db.prepare('DELETE FROM report_schedule_runs WHERE schedule_id = ?').run(schedAId);
        db.prepare('DELETE FROM report_schedules WHERE id = ?').run(schedAId);
      }
      if (schedBId !== null) {
        db.prepare('DELETE FROM report_schedule_runs WHERE schedule_id = ?').run(schedBId);
        db.prepare('DELETE FROM report_schedules WHERE id = ?').run(schedBId);
      }
      if (orphanPbxId !== null) {
        db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(orphanPbxId);
      }
    }
  });

  it('Pass 63: enforces tablist keyboard navigation, negative PHP formatting, calendar ISO validation, and correlator billing_period_id sync (F-308..F-311)', () => {
    // 1. formatPhp negative sign placement & finite normalization (F-311)
    expect(formatPhp(-12550)).toBe('-₱125.50');
    expect(formatPhp(-1)).toBe('-₱0.01');
    expect(formatPhp(-0)).toBe('₱0.00');
    expect(formatPhp(0)).toBe('₱0.00');
    expect(formatPhp(Number.NaN)).toBe('₱0.00');
    expect(formatPhp(Number.POSITIVE_INFINITY)).toBe('₱0.00');
    const reportsSrc = fs.readFileSync(path.join(process.cwd(), 'src/server/reports.ts'), 'utf8');
    expect(reportsSrc).toContain("const sign = rounded < 0 ? '-' : '';");
    expect(reportsSrc).toContain('Number.isFinite(centavos)');

    // 2. Shared trim-aware calendar ISO date validation (F-310)
    expect(isValidCalendarIsoDate('2026-04-10')).toBe(true);
    expect(isValidCalendarIsoDate('  2026-04-10  ')).toBe(true);
    expect(isValidCalendarIsoDate('2026-02-31')).toBe(false);
    expect(isValidCalendarIsoDate('2026-13-01')).toBe(false);

    const pbxRow = db.prepare('SELECT id, site_id FROM pbx_systems ORDER BY id LIMIT 1').get() as {
      id: number;
      site_id: number;
    };
    expect(deriveCallLocalBusinessDate(pbxRow.id, '2026-04-10T16:30:00.000Z', ' 2026-04-10 ')).toBe('2026-04-10');
    expect(deriveCallLocalBusinessDate(pbxRow.id, '2026-04-10T16:30:00.000Z', '2026-02-31')).toBe('2026-04-11');

    const validTrimmedCtx = resolveTariffContextForCall({
      pbxId: pbxRow.id,
      callStartedAtIso: '2026-04-10T16:30:00.000Z',
      callLocalDate: ' 2026-04-10 ',
    });
    expect(validTrimmedCtx.callLocalDate).toBe('2026-04-10');

    const invalidDateCtx = resolveTariffContextForCall({
      pbxId: pbxRow.id,
      callStartedAtIso: '2026-04-10T16:30:00.000Z',
      callLocalDate: '2026-02-31',
    });
    expect(invalidDateCtx.callLocalDate).toBe('2026-04-11');

    // 3. handleTabListKeyDown behavior + full tablist audit across src/ (F-308)
    const focused: number[] = [];
    const selected: string[] = [];
    const fakeButtons = [0, 1, 2].map((i) => ({ focus: () => focused.push(i) }));
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { activeElement: fakeButtons[0] };
    try {
      const makeEvent = (key: string) => {
        let prevented = false;
        return {
          key,
          preventDefault: () => {
            prevented = true;
          },
          get prevented() {
            return prevented;
          },
          currentTarget: {
            querySelectorAll: () => fakeButtons,
          },
        } as unknown as Parameters<typeof handleTabListKeyDown<string>>[0];
      };
      const order = ['a', 'b', 'c'] as const;
      handleTabListKeyDown(makeEvent('ArrowRight'), order, 'a', (v) => selected.push(v));
      handleTabListKeyDown(makeEvent('ArrowLeft'), order, 'a', (v) => selected.push(v));
      handleTabListKeyDown(makeEvent('End'), order, 'a', (v) => selected.push(v));
      handleTabListKeyDown(makeEvent('Home'), order, 'c', (v) => selected.push(v));
      handleTabListKeyDown(makeEvent('ArrowRight'), [], undefined, (v) => selected.push(v));
      expect(selected).toEqual(['b', 'c', 'c', 'a']);
      expect(focused).toEqual([1, 2, 2, 0]);
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }

    const tablistFiles = [
      'src/components/CallDetailDrawer.tsx',
      'src/components/CarrierReconciliationPanel.tsx',
      'src/views/SmdrInspectorView.tsx',
      'src/views/AdminLinuxView.tsx',
      'src/views/PbxOrganizationView.tsx',
      'src/views/AccountingTariffsView.tsx',
      'src/views/CallRecordsView.tsx',
      'src/views/ReportsAlertsView.tsx',
    ];
    for (const rel of tablistFiles) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
      const tablistCount = (src.match(/role="tablist"/g) || []).length;
      const keyDownCount = (src.match(/onKeyDown=/g) || []).length;
      expect(tablistCount).toBeGreaterThanOrEqual(1);
      expect(keyDownCount).toBeGreaterThanOrEqual(tablistCount);
      expect(src).toContain('tabIndex=');
    }

    // 4. Correlator refreshes billing_period_id when earlier leg crosses a billing period boundary (F-309)
    let periodMayId: number | null = null;
    let periodJuneId: number | null = null;
    let raw1Id: number | null = null;
    let raw2Id: number | null = null;
    let logicalCallId: number | null = null;
    const callIdent = `P63-${Date.now()}`;
    try {
      periodMayId = Number(
        db
          .prepare(
            "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2029-05', '2029-05-01', '2029-05-31', 'open')"
          )
          .run().lastInsertRowid
      );
      periodJuneId = Number(
        db
          .prepare(
            "INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2029-06', '2029-06-01', '2029-06-30', 'open')"
          )
          .run().lastInsertRowid
      );

      raw1Id = Number(
        db
          .prepare(
            `INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, parse_status)
             VALUES (?, 'tcp', 'P63_LEG1', 8, 'parsed')`
          )
          .run(pbxRow.id).lastInsertRowid
      );
      raw2Id = Number(
        db
          .prepare(
            `INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, parse_status)
             VALUES (?, 'tcp', 'P63_LEG2', 8, 'parsed')`
          )
          .run(pbxRow.id).lastInsertRowid
      );

      // Leg 1 arrives first in 2029-06 (2029-06-01 00:05 Asia/Manila)
      const leg1Res = processAndCorrelateParsedLeg({
        rawRecordId: raw1Id,
        pbxId: pbxRow.id,
        siteId: pbxRow.site_id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: {
          ok: true,
          profileCode: 'mivb_ext',
          recordType: 'call',
          startedAtIso: '2029-05-31T16:05:00.000Z',
          durationSec: 60,
          callingParty: '2001',
          calledParty: '2002',
          completionStatus: 'A',
          callIdentifier: callIdent,
          diagnostics: [],
        },
      });
      logicalCallId = leg1Res.logicalCallId;
      expect(logicalCallId).not.toBeNull();
      const beforeRow = db
        .prepare('SELECT local_business_date, billing_period_id FROM logical_calls WHERE id = ?')
        .get(logicalCallId) as { local_business_date: string; billing_period_id: number | null };
      expect(beforeRow.local_business_date).toBe('2029-06-01');
      expect(beforeRow.billing_period_id).toBe(periodJuneId);

      // Leg 2 arrives later with an earlier start in 2029-05 (2029-05-31 23:55 Asia/Manila)
      const leg2Res = processAndCorrelateParsedLeg({
        rawRecordId: raw2Id,
        pbxId: pbxRow.id,
        siteId: pbxRow.site_id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: {
          ok: true,
          profileCode: 'mivb_ext',
          recordType: 'call',
          startedAtIso: '2029-05-31T15:55:00.000Z',
          durationSec: 120,
          callingParty: '2001',
          calledParty: '2002',
          completionStatus: 'A',
          callIdentifier: callIdent,
          diagnostics: [],
        },
      });
      expect(leg2Res.logicalCallId).toBe(logicalCallId);
      const afterRow = db
        .prepare('SELECT local_business_date, billing_period_id FROM logical_calls WHERE id = ?')
        .get(logicalCallId) as { local_business_date: string; billing_period_id: number | null };
      expect(afterRow.local_business_date).toBe('2029-05-31');
      expect(afterRow.billing_period_id).toBe(periodMayId);
    } finally {
      if (logicalCallId !== null) {
        db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(logicalCallId);
        db.prepare('DELETE FROM call_legs WHERE logical_call_id = ?').run(logicalCallId);
        db.prepare('DELETE FROM logical_calls WHERE id = ?').run(logicalCallId);
      }
      if (raw1Id !== null) db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(raw1Id);
      if (raw2Id !== null) db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(raw2Id);
      if (periodMayId !== null) db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodMayId);
      if (periodJuneId !== null) db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodJuneId);
    }
  });

  it('Pass 64 (F-312..F-315): handles standalone CR framing, guards collector during DB restore, syncs HelpView tab docs, and hardens fmtPhpCentavos', () => {
    // F-312: splitSmdrStreamChunk handles standalone CR, CRLF, LF, and chunked CRLF
    const cr1 = splitSmdrStreamChunk('', false, 'recA\rrecB\r');
    expect(cr1.lines).toEqual(['recA']);
    expect(cr1.buffer).toBe('recB');
    expect(cr1.pendingTrailingCr).toBe(true);

    const cr2 = splitSmdrStreamChunk(cr1.buffer, cr1.pendingTrailingCr, 'recC\r\n');
    expect(cr2.lines).toEqual(['recB', 'recC']);
    expect(cr2.buffer).toBe('');
    expect(cr2.pendingTrailingCr).toBe(false);

    const splitCrlf1 = splitSmdrStreamChunk('', false, 'first\r');
    expect(splitCrlf1).toEqual({ lines: [], buffer: 'first', pendingTrailingCr: true });
    const splitCrlf2 = splitSmdrStreamChunk(
      splitCrlf1.buffer,
      splitCrlf1.pendingTrailingCr,
      '\nsecondHalf'
    );
    expect(splitCrlf2).toEqual({ lines: ['first'], buffer: 'secondHalf', pendingTrailingCr: false });

    const lf = splitSmdrStreamChunk('', false, 'one\ntwo\n');
    expect(lf).toEqual({ lines: ['one', 'two'], buffer: '', pendingTrailingCr: false });

    const doubleCr = splitSmdrStreamChunk('', false, 'a\r\rb\r\n');
    expect(doubleCr).toEqual({ lines: ['a', '', 'b'], buffer: '', pendingTrailingCr: false });

    // F-313: collector guards all DB-touching lifecycle and socket paths during restore
    const collectorSrc = fs.readFileSync(path.resolve('src/server/smdr/collector.ts'), 'utf8');
    expect(collectorSrc).toContain("import { db, isDatabaseRestoreInProgress, SPOOL_DIR } from '../db.ts';");
    expect((collectorSrc.match(/isDatabaseRestoreInProgress\(\)/g) || []).length).toBeGreaterThanOrEqual(8);
    expect(collectorSrc).toContain('splitSmdrStreamChunk(');

    // F-314: HelpView MODULE_GUIDE sub-tabs match actual UI tabs and remove stale wording
    const helpSrc = fs.readFileSync(path.resolve('src/views/HelpView.tsx'), 'utf8');
    expect(helpSrc).toContain("subTabs: ['All Calls', 'Unknown Extensions', 'Unknown Trunks', 'Unknown Codes', 'Zero Usage']");
    expect(helpSrc).toContain("subTabs: ['Chargebacks & Periods', 'Carrier Reconciliation', 'Volume Trends']");
    expect(helpSrc).toContain("subTabs: ['Alert Feed', 'Call Accounting Rules', 'Delivery Log & Retries']");
    expect(helpSrc).toContain("subTabs: ['Raw vs Parsed', 'Quarantine', 'Collector Stream', 'Import Capture', 'Field Offset Map']");
    expect(helpSrc).not.toContain('Quarantine Queue');

    // F-315: fmtPhpCentavos formats negative, -0, rounding, and non-finite inputs cleanly
    expect(fmtPhpCentavos(0)).toBe('₱0.00');
    expect(fmtPhpCentavos(-0)).toBe('₱0.00');
    expect(fmtPhpCentavos(-12550)).toBe('-₱125.50');
    expect(fmtPhpCentavos(12550.4)).toBe('₱125.50');
    expect(fmtPhpCentavos(-0.4)).toBe('₱0.00');
    expect(fmtPhpCentavos(Number.NaN)).toBe('₱0.00');
    expect(fmtPhpCentavos(Number.POSITIVE_INFINITY)).toBe('₱0.00');
  });

  it('Pass 65 (F-316..F-320): normalizes UTC timestamps in extensionResolver, deduplicates locked-period hold alerts, tightens trunk token parsing, fixes slider ref race, and reuses tabNav', () => {
    const pbxRow = db.prepare('SELECT id, site_id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as {
      id: number;
      site_id: number;
    };
    const stamp = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const extNum = `9${Math.floor(1000 + Math.random() * 8999)}`;
    let empId: number | null = null;
    let extId: number | null = null;
    let periodId: number | null = null;
    let rawId1: number | null = null;
    let rawId10: number | null = null;

    try {
      // F-316: resolveExtensionOwner converts UTC ISO timestamps to controller local date (Asia/Manila)
      // and getActiveExtensionAssignment trims whitespace-padded YYYY-MM-DD dates.
      const empInfo = db
        .prepare('INSERT INTO employees (employee_code, full_name) VALUES (?, ?)')
        .run(`EMP-P65-${stamp}`, `Pass65 Owner ${stamp}`);
      empId = Number(empInfo.lastInsertRowid);

      const extInfo = db
        .prepare('INSERT INTO extensions (pbx_id, extension_number) VALUES (?, ?)')
        .run(pbxRow.id, extNum);
      extId = Number(extInfo.lastInsertRowid);

      db.prepare(
        'INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, ?)'
      ).run(extId, empId, '2029-06-01', '2029-06-30');

      // 2029-05-31T22:00:00.000Z is 2029-06-01 06:00 in Asia/Manila
      const resolvedCrossMidnight = resolveExtensionOwner(pbxRow.id, extNum, '2029-05-31T22:00:00.000Z');
      expect(resolvedCrossMidnight?.employeeId).toBe(empId);
      // 2029-05-31T15:59:00.000Z is 2029-05-31 23:59 in Asia/Manila (before effective_from)
      expect(resolveExtensionOwner(pbxRow.id, extNum, '2029-05-31T15:59:00.000Z')).toBeNull();
      // Whitespace-padded YYYY-MM-DD dates are trimmed cleanly
      expect(resolveExtensionOwner(pbxRow.id, extNum, '  2029-06-15  ')?.employeeId).toBe(empId);
      expect(getActiveExtensionAssignment(pbxRow.id, extNum, '  2029-06-15  ')?.employeeId).toBe(empId);

      // F-317: locked_period_held deduplicates alert_events per exact rawRecordId without prefix collisions
      const pCode = `2029-08-${stamp.slice(-4)}`;
      const periodInfo = db
        .prepare(
          `INSERT INTO billing_periods (period_code, start_date, end_date, status)
           VALUES (?, '2029-08-01', '2029-08-31', 'locked')`
        )
        .run(pCode);
      periodId = Number(periodInfo.lastInsertRowid);

      const rawText1 = `PASS65-LOCK-1-${stamp}`;
      const raw1Info = db
        .prepare(
          `INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, parse_status)
           VALUES (?, 'import', ?, ?, 'parsed')`
        )
        .run(pbxRow.id, rawText1, rawText1.length);
      rawId1 = Number(raw1Info.lastInsertRowid);

      const rawText10 = `PASS65-LOCK-10-${stamp}`;
      const raw10Info = db
        .prepare(
          `INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, parse_status)
           VALUES (?, 'import', ?, ?, 'parsed')`
        )
        .run(pbxRow.id, rawText10, rawText10.length);
      rawId10 = Number(raw10Info.lastInsertRowid);

      const runHold = (rawRecordId: number) =>
        processAndCorrelateParsedLeg({
          rawRecordId,
          pbxId: pbxRow.id,
          siteId: pbxRow.site_id,
          homeAreaCode: '02',
          trunkAccessCode: '9',
          digitInputMode: 'smdr',
          parsed: {
            ok: true,
            profileCode: 'mivb_ext',
            recordType: 'call',
            startedAtIso: '2029-08-10T04:00:00.000Z',
            durationSec: 45,
            callingParty: extNum,
            calledParty: '2002',
            completionStatus: 'A',
            callIdentifier: `P65-${stamp}-${rawRecordId}`,
            diagnostics: [],
          },
        });

      expect(runHold(rawId1).heldReason).toBe('locked_period');
      expect(runHold(rawId1).heldReason).toBe('locked_period');
      expect(runHold(rawId10).heldReason).toBe('locked_period');

      const alerts1 = db
        .prepare(
          "SELECT COUNT(*) as cnt FROM alert_events WHERE pbx_id = ? AND title = 'SMDR Record Held — Locked Billing Period' AND details LIKE ?"
        )
        .get(pbxRow.id, `Held raw SMDR #${rawId1} (%`) as { cnt: number };
      const alerts10 = db
        .prepare(
          "SELECT COUNT(*) as cnt FROM alert_events WHERE pbx_id = ? AND title = 'SMDR Record Held — Locked Billing Period' AND details LIKE ?"
        )
        .get(pbxRow.id, `Held raw SMDR #${rawId10} (%`) as { cnt: number };
      expect(alerts1.cnt).toBe(1);
      expect(alerts10.cnt).toBe(1);

      const correlatorSrc = fs.readFileSync(path.resolve('src/server/smdr/correlator.ts'), 'utf8');
      expect(correlatorSrc).toContain('fmtPhpCentavos(chargeCentavos)');
      expect(correlatorSrc).toContain('fmtPhpCentavos(r.threshold_value)');

      // F-318: isTrunkToken does not classify alphabetic labels as trunk identifiers
      const refDate = new Date('2029-06-15T09:00:00Z');
      const confLine = encodeFixedWidthRecord('level2_207', {
        date: '06/15',
        start_time: '09:00:00',
        duration: '00:01:00',
        calling_party: '2001',
        called_party: 'CONF',
        completion_status: 'A',
      });
      const parsedConf = parseSmdrRecord(confLine, 'level2_207', refDate);
      expect(parsedConf.ok).toBe(true);
      expect(parsedConf.trunkNumber).toBeNull();

      const tempLine = encodeFixedWidthRecord('level2_207', {
        date: '06/15',
        start_time: '09:01:00',
        duration: '00:01:00',
        calling_party: '2001',
        called_party: 'TEMP',
        completion_status: 'A',
      });
      const parsedTemp = parseSmdrRecord(tempLine, 'level2_207', refDate);
      expect(parsedTemp.ok).toBe(true);
      expect(parsedTemp.trunkNumber).toBeNull();

      for (const validTrunk of ['T001', 'X010', 'CO12']) {
        const trunkLine = encodeFixedWidthRecord('level2_207', {
          date: '06/15',
          start_time: '09:02:00',
          duration: '00:01:00',
          calling_party: '2001',
          called_party: validTrunk,
          completion_status: 'A',
        });
        const parsedTrunk = parseSmdrRecord(trunkLine, 'level2_207', refDate);
        expect(parsedTrunk.ok).toBe(true);
        expect(parsedTrunk.trunkNumber).toBe(validTrunk);
      }

      // F-319: WorkspaceAppearancePopover slider persist handlers spread latestThemeRef.current
      const popSrc = fs.readFileSync(path.resolve('src/components/WorkspaceAppearancePopover.tsx'), 'utf8');
      expect(popSrc).toContain('persistTheme({ ...latestThemeRef.current, glassBlurPx:');
      expect(popSrc).toContain('persistTheme({ ...latestThemeRef.current, glassTintPct:');
      expect(popSrc).not.toContain('persistTheme({ ...uiTheme, glassBlurPx:');
      expect(popSrc).not.toContain('persistTheme({ ...uiTheme, glassTintPct:');

      // F-320: CallDetailDrawer reuses handleTabListKeyDown; LoginForm uses Users & Access label
      const drawerSrc = fs.readFileSync(path.resolve('src/components/CallDetailDrawer.tsx'), 'utf8');
      expect(drawerSrc).toContain("import { handleTabListKeyDown } from '../lib/tabNav.ts';");
      expect(drawerSrc).toContain('handleTabListKeyDown(e, order, tab, setTab);');

      const loginSrc = fs.readFileSync(path.resolve('src/components/login/LoginForm.tsx'), 'utf8');
      expect(loginSrc).toContain('Administration → Users &amp; Access');
    } finally {
      if (rawId1 !== null) {
        db.prepare('DELETE FROM alert_events WHERE details LIKE ?').run(`Held raw SMDR #${rawId1} (%`);
        db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawId1);
      }
      if (rawId10 !== null) {
        db.prepare('DELETE FROM alert_events WHERE details LIKE ?').run(`Held raw SMDR #${rawId10} (%`);
        db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawId10);
      }
      if (periodId !== null) db.prepare('DELETE FROM billing_periods WHERE id = ?').run(periodId);
      if (extId !== null) {
        db.prepare('DELETE FROM extension_assignments WHERE extension_id = ?').run(extId);
        db.prepare('DELETE FROM extensions WHERE id = ?').run(extId);
      }
      if (empId !== null) db.prepare('DELETE FROM employees WHERE id = ?').run(empId);
    }
  });

  it('enforces canonical trunk identifier matching and advances next_run_at after NULL/invalid backfill (Pass 66 F-321..F-322)', async () => {
    // F-321: canonical isTrunkIdentifier across classifier, parser, correlator, and extensionResolver
    for (const trunk of ['T001', ' t001 ', 'X010', 'CO12', 'co1', 'C1']) {
      expect(isTrunkIdentifier(trunk)).toBe(true);
      expect(isInternalExtensionToken(trunk)).toBe(false);
    }
    for (const nonTrunk of ['CONF', 'TEMP', 'CAFE', 'TOLL', '2001', '', '   ', null, undefined]) {
      expect(isTrunkIdentifier(nonTrunk)).toBe(false);
    }
    expect(isInternalExtensionToken('2001')).toBe(true);
    expect(resolveExtensionOwner(1, 'CO12', '2029-06-15')).toBeNull();

    const confClassification = classifyCallLeg({
      callingParty: '2001',
      calledParty: 'CONF',
      dialedDigits: null,
      ani: null,
      completionStatus: 'A',
      durationSec: 60,
      homeAreaCode: '2',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      areaCodes: [],
    });
    expect(confClassification.direction).toBe('UNKNOWN');

    const correlatorSrc = fs.readFileSync(path.resolve('src/server/smdr/correlator.ts'), 'utf8');
    expect(correlatorSrc).toContain('!isTrunkIdentifier(parsed.calledParty)');
    expect(correlatorSrc).toContain('isTrunkIdentifier(parsed.callingParty)');
    expect(correlatorSrc).not.toMatch(/\^\[TXC\]\/i/);

    const parserSrc = fs.readFileSync(path.resolve('src/server/smdr/parser.ts'), 'utf8');
    expect(parserSrc).toContain('isTrunkIdentifier(fieldMap.called_party)');

    // F-322: processDueReportSchedules advances next_run_at on first run when starting from NULL or invalid string
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date('2029-07-02T07:00:00.000Z');
    const createdAtPast = '2029-07-01T00:00:00.000Z';
    const createdIds: number[] = [];
    const createdFiles: string[] = [];
    const reportJobIds: number[] = [];
    try {
      const insertStmt = db.prepare(
        `INSERT INTO report_schedules (name, report_type, frequency, recipients, format, timezone, enabled, next_run_at, delivery_channel, filters_verified, filters_json, created_at)
         VALUES (?, 'department_summary', 'daily 06:00', 'ops@example.com', 'csv', 'UTC', 1, ?, 'email', 1, '{}', ?)`
      );
      const nullSchedId = Number(insertStmt.run(`P66 Null ${suffix}`, null, createdAtPast).lastInsertRowid);
      const invalidSchedId = Number(insertStmt.run(`P66 Invalid ${suffix}`, 'not-a-valid-date', createdAtPast).lastInsertRowid);
      createdIds.push(nullSchedId, invalidSchedId);

      const outcome = await processDueReportSchedules({
        now,
        transport: {
          name: 'p66-test-transport',
          isConfigured: true,
          deliver: async ({ fileName }) => {
            createdFiles.push(fileName);
            return { delivered: true, mode: 'delivered', message: 'OK' };
          },
        },
      });
      expect(outcome.succeeded).toBeGreaterThanOrEqual(2);

      for (const id of createdIds) {
        const row = db.prepare('SELECT next_run_at, last_run_status FROM report_schedules WHERE id = ?').get(id) as {
          next_run_at: string | null;
          last_run_status: string | null;
        };
        expect(row.last_run_status).toBe('completed');
        expect(row.next_run_at).toBe('2029-07-03T06:00:00.000Z');

        const runs = db.prepare('SELECT report_job_id FROM report_schedule_runs WHERE schedule_id = ?').all(id) as Array<{
          report_job_id: number | null;
        }>;
        for (const r of runs) {
          if (r.report_job_id !== null) reportJobIds.push(r.report_job_id);
        }
      }
    } finally {
      for (const fileName of createdFiles) {
        try {
          const safePath = resolveSafeReportPath(fileName);
          if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
        } catch {
          // Ignore cleanup errors
        }
      }
      for (const id of createdIds) {
        db.prepare('DELETE FROM report_schedule_runs WHERE schedule_id = ?').run(id);
        db.prepare('DELETE FROM report_schedules WHERE id = ?').run(id);
        db.prepare("DELETE FROM audit_logs WHERE entity_type = 'report_schedules' AND entity_id = ?").run(String(id));
      }
      for (const jobId of reportJobIds) {
        db.prepare('DELETE FROM report_jobs WHERE id = ?').run(jobId);
      }
    }
  });

  it('guards flat deltas, menu keyboard navigation, stream scroll position, unmount safety, and stale previews (Pass 67 F-324..F-328)', () => {
    const dashSrc = fs.readFileSync(path.resolve('src/views/DashboardView.tsx'), 'utf8');
    // F-324: flat 0.0% deltas use ArrowRight / neutral tone and normalize -0.0
    expect(dashSrc).toContain('if (rounded === 0) return `0.0${suffix}`;');
    expect(dashSrc).toContain("function getDeltaDirection(formatted: string | null): 'up' | 'down' | 'flat' | undefined");
    expect(dashSrc).toContain('deltaDirection={getDeltaDirection(answeredDelta)}');
    expect(dashSrc).toContain('deltaDirection={getDeltaDirection(asrDelta)}');
    expect(dashSrc).toContain('deltaDirection={getDeltaDirection(avgCostDelta)}');
    expect(dashSrc).toContain('<ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />');

    // F-325: simulator menu supports Arrow/Home/End and Escape restores focus to trigger
    expect(dashSrc).toContain('ref={simTriggerRef}');
    expect(dashSrc).toContain('simTriggerRef.current?.focus();');
    expect(dashSrc).toContain("if (e.key === 'ArrowDown')");
    expect(dashSrc).toContain("else if (e.key === 'Home')");
    expect(dashSrc).toContain("else if (e.key === 'End')");
    expect(dashSrc.indexOf('const dashboardMountedRef = useRef(true);')).toBeLessThan(
      dashSrc.indexOf('const loadDashboard = useCallback(')
    );

    // F-326: SmdrInspectorView only auto-scrolls on incremental polls when near bottom
    const inspectorSrc = fs.readFileSync(path.resolve('src/views/SmdrInspectorView.tsx'), 'utf8');
    expect(inspectorSrc).toContain('const shouldStickToBottom = el');
    expect(inspectorSrc).toContain('el.scrollHeight - el.scrollTop - el.clientHeight < 64');
    expect(inspectorSrc.indexOf('const mountedRef = useRef<boolean>(true);')).toBeLessThan(
      inspectorSrc.indexOf('async function loadData()')
    );

    // F-327: CallRecordsView guards all five loaders on mountedRef and auto-closes export panel when 0 rows
    const callsSrc = fs.readFileSync(path.resolve('src/views/CallRecordsView.tsx'), 'utf8');
    const unguardedMatches = callsSrc.match(/if \(seq !== loadSeqRef\.current\) return;/g) ?? [];
    expect(unguardedMatches.length).toBe(0);
    expect(callsSrc).toContain('if (calls.length === 0 && exportOpen)');
    expect(callsSrc).toContain("viewMode === 'calls' && exportOpen && calls.length > 0");

    // F-328: AccountingTariffsView clears stale live preview states on fetch errors
    const acctSrc = fs.readFileSync(path.resolve('src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(acctSrc).toContain('if (!cancelled) setMarkupPreview(null);');
    expect(acctSrc).toContain('if (!cancelled) setClsResult(null);');
    expect(acctSrc).toContain('if (!cancelled) setSimResult(null);');
  });
});








