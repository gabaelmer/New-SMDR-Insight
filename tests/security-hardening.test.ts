import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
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
  recordLoginFailure,
  signToken,
  verifyPassword,
} from '../src/server/auth.ts';
import { db, initSchema, openVerifiedDatabase } from '../src/server/db.ts';
import { buildReportDataset, escapeCsvCell } from '../src/server/reports.ts';
import { apiRouter, isSafeRegexPattern, isValidIsoDate, parsePositiveInt } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
import { smdrCollector } from '../src/server/smdr/collector.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';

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

  it('properly quotes commas, quotes, and newlines while leaving plain values intact', () => {
    expect(escapeCsvCell('Manila "HQ", PH')).toBe('"Manila ""HQ"", PH"');
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(escapeCsvCell(1250)).toBe('1250');
    expect(escapeCsvCell('09175550199')).toBe('09175550199');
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

    expect(isSafeRegexPattern('').ok).toBe(false);
    expect(isSafeRegexPattern('^' + '9'.repeat(65)).ok).toBe(false);
    expect(isSafeRegexPattern('[').ok).toBe(false);
    expect(isSafeRegexPattern('(a+)+').ok).toBe(false);
    expect(isSafeRegexPattern('([0-9]*)*').ok).toBe(false);
    expect(isSafeRegexPattern('a++').ok).toBe(false);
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
          parserProfile: 'level2_207',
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
          initial_reconnect_sec: number;
          max_reconnect_sec: number;
          collection_enabled: number;
        }>;
        coverage: Record<number, Array<{ date: string; hours: Array<{ hour: number; count: number; state: string }> }>>;
      };
      const updatedController = pbxListJson.controllers.find((c) => c.id === createdPbxSite.pbxId);
      expect(updatedController?.name).toBe('MiVB-CEB-Updated');
      expect(updatedController?.site_name).toBe('Cebu South Branch');
      expect(updatedController?.site_timezone).toBe('Asia/Manila');
      expect(updatedController?.initial_reconnect_sec).toBe(8);
      expect(updatedController?.max_reconnect_sec).toBe(120);
      expect(updatedController?.collection_enabled).toBe(0);
      expect(pbxListJson.coverage[createdPbxSite.pbxId]?.length).toBe(7);
      expect(pbxListJson.coverage[createdPbxSite.pbxId]?.[0]?.hours.length).toBe(24);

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
      expect(validRestoreJson.preRestoreFileName.endsWith('.db')).toBe(true);
      expect(validRestoreJson.counts.pbxSystems).toBeGreaterThanOrEqual(1);
      expect(validRestoreJson.counts.users).toBeGreaterThanOrEqual(1);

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
});

