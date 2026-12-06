import express from 'express';
import fs from 'fs';
import http from 'http';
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
import { db, initSchema } from '../src/server/db.ts';
import { escapeCsvCell } from '../src/server/reports.ts';
import { apiRouter, isSafeRegexPattern, isValidIsoDate, parsePositiveInt } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';

afterAll(() => {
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
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

