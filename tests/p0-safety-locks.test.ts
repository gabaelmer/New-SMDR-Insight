import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import zlib from 'zlib';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDataDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-p0-safety-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { hashPassword, signToken } from '../src/server/auth.ts';
import { ARCHIVES_DIR, db, initSchema } from '../src/server/db.ts';
import {
  DEFAULT_DATA_RETENTION_POLICY,
  previewDataRetention,
  runDataRetention,
  saveDataRetentionPolicy,
} from '../src/server/retention.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
import { ingestRawSmdrLine } from '../src/server/smdr/collector.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';

afterAll(() => {
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

describe('P0 #1 — Preserve legitimate branch sites and PBXs during startup initSchema', () => {
  it('preserves sites CEB-BR/DVO-RG and PBXs MiVB-Cebu/MiVB-Davao (Legacy 90) across repeated initSchema runs even without marker', () => {
    initSchema();
    seedInitialData();

    const ent = db.prepare('SELECT id FROM enterprises ORDER BY id LIMIT 1').get() as { id: number };
    const suf = `${Date.now()}`;

    // Simulate an existing customer installation that happens to name its sites CEB-BR / DVO-RG and PBXs MiVB-Cebu / MiVB-Davao (Legacy 90)
    // WITHOUT the single_hq_topology_migrated marker.
    db.prepare("DELETE FROM system_settings WHERE key = 'single_hq_topology_migrated'").run();

    const cebSiteId = Number(
      db
        .prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code, timezone) VALUES (?, 'Cebu Regional Office', 'CEB-BR', '032', 'Asia/Manila')")
        .run(ent.id).lastInsertRowid
    );
    const dvoSiteId = Number(
      db
        .prepare("INSERT INTO sites (enterprise_id, name, site_code, home_area_code, timezone) VALUES (?, 'Davao Branch Office', 'DVO-RG', '082', 'Asia/Manila')")
        .run(ent.id).lastInsertRowid
    );

    const cebPbxId = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, home_area_code, collection_enabled) VALUES (?, 'MiVB-Cebu', '10.20.1.10', 1752, ?, 'level2_207', '032', 0)")
        .run(cebSiteId, `C${suf.slice(-2)}`).lastInsertRowid
    );
    const dvoPbxId = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, home_area_code, collection_enabled) VALUES (?, 'MiVB-Davao (Legacy 90)', '10.30.1.10', 1752, ?, 'standard_90', '082', 0)")
        .run(dvoSiteId, `D${suf.slice(-2)}`).lastInsertRowid
    );

    const rawId = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', 'SAMPLE-RAW', 10, ?, 'parsed')")
        .run(cebPbxId, `p0-1-${suf}`).lastInsertRowid
    );
    const callId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, calling_party, called_party, base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, '2026-12-01T10:00:00Z', '2026-12-01T10:01:00Z', 60, 60, 'OUTBOUND', 'NDD', 'ANSWERED', 'RATED', '4001', '0281112222', 500, 600, 72)`
        )
        .run(`p0-1-call-${suf}`, cebPbxId, cebSiteId).lastInsertRowid
    );

    const beforeCounts = {
      pbxCount: (db.prepare('SELECT COUNT(*) as c FROM pbx_systems').get() as { c: number }).c,
      siteCount: (db.prepare('SELECT COUNT(*) as c FROM sites').get() as { c: number }).c,
      callCount: (db.prepare('SELECT COUNT(*) as c FROM logical_calls').get() as { c: number }).c,
      rawCount: (db.prepare('SELECT COUNT(*) as c FROM raw_smdr_records').get() as { c: number }).c,
    };

    try {
      // Run initSchema twice cleanly
      initSchema();
      initSchema();

      expect(db.prepare('SELECT id FROM sites WHERE id = ?').get(cebSiteId)).toBeDefined();
      expect(db.prepare('SELECT id FROM sites WHERE id = ?').get(dvoSiteId)).toBeDefined();
      expect(db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(cebPbxId)).toBeDefined();
      expect(db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(dvoPbxId)).toBeDefined();
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(rawId)).toBeDefined();
      expect(db.prepare('SELECT id FROM logical_calls WHERE id = ?').get(callId)).toBeDefined();

      const afterCounts = {
        pbxCount: (db.prepare('SELECT COUNT(*) as c FROM pbx_systems').get() as { c: number }).c,
        siteCount: (db.prepare('SELECT COUNT(*) as c FROM sites').get() as { c: number }).c,
        callCount: (db.prepare('SELECT COUNT(*) as c FROM logical_calls').get() as { c: number }).c,
        rawCount: (db.prepare('SELECT COUNT(*) as c FROM raw_smdr_records').get() as { c: number }).c,
      };
      expect(afterCounts).toEqual(beforeCounts);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('quick_check', { simple: true })).toBe('ok');
    } finally {
      db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(callId);
      db.prepare('DELETE FROM call_legs WHERE logical_call_id = ?').run(callId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawId);
      db.prepare('DELETE FROM pbx_systems WHERE id IN (?, ?)').run(cebPbxId, dvoPbxId);
      db.prepare('DELETE FROM sites WHERE id IN (?, ?)').run(cebSiteId, dvoSiteId);
    }
  });
});

describe('P0 #2 — Retention safety: protect unresolved errors, open/unperiodized calls, and reconcile preview/archive', () => {
  it('defaults to enabled: false and protects pending, quarantined, open-period, and unperiodized records while accurately reporting preview cascades', () => {
    initSchema();
    seedInitialData();

    expect(DEFAULT_DATA_RETENTION_POLICY.enabled).toBe(false);

    const pbx = db.prepare('SELECT id, site_id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number; site_id: number };
    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

    const openPeriodId = Number(
      db
        .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, '2020-02-01', '2020-02-29', 'open')")
        .run(`2020-02-${suf.slice(-4)}`).lastInsertRowid
    );
    const closedPeriodId = Number(
      db
        .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES (?, '2020-01-01', '2020-01-31', 'locked', '2020-02-01 00:00:00', 'test')")
        .run(`2020-01-${suf.slice(-4)}`).lastInsertRowid
    );

    // 1. Aged raw quarantined record with unresolved smdr_parse_errors -> MUST BE PROTECTED
    const quarantinedRawId = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, received_at, parse_status) VALUES (?, 'tcp', 'QUARANTINE_ERR', 14, '2020-01-05 08:00:00', 'quarantined')")
        .run(pbx.id).lastInsertRowid
    );
    const parseErrId = Number(
      db
        .prepare("INSERT INTO smdr_parse_errors (raw_record_id, pbx_id, error_code, error_message, raw_text, record_length, resolved) VALUES (?, ?, 'ERR', 'Unresolved error', 'QUARANTINE_ERR', 14, 0)")
        .run(quarantinedRawId, pbx.id).lastInsertRowid
    );

    // 2. Aged raw pending record -> MUST BE PROTECTED
    const pendingRawId = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, received_at, parse_status) VALUES (?, 'tcp', 'PENDING_RAW', 11, '2020-01-05 08:00:00', 'pending')")
        .run(pbx.id).lastInsertRowid
    );

    // 3. Aged raw parsed record linked to an OPEN-period call -> MUST BE PROTECTED (don't orphan open call evidence!)
    const openRawId = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, received_at, parse_status) VALUES (?, 'import', 'OPEN_CALL_RAW', 13, '2020-02-10 08:00:00', 'parsed')")
        .run(pbx.id).lastInsertRowid
    );
    const openCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party
          ) VALUES (?, ?, ?, '2020-02-10T08:00:00Z', '2020-02-10T08:01:00Z', 60, 60, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', ?, '2001', '982441111')`
        )
        .run(`ret-open-${suf}`, pbx.id, pbx.site_id, openPeriodId).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO call_legs (raw_record_id, logical_call_id, pbx_id, parser_profile, record_type, started_at, duration_sec, calling_party, called_party, completion_status, parsed_fields_json) VALUES (?, ?, ?, 'level2_207', 'call', '2020-02-10T08:00:00Z', 60, '2001', '982441111', 'A', '{}')"
    ).run(openRawId, openCallId, pbx.id);

    // 4. Aged unperiodized call (billing_period_id IS NULL) + its raw/leg -> MUST BE PROTECTED
    const unperiodizedRawId = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, received_at, parse_status) VALUES (?, 'import', 'UNPER_RAW', 9, '2019-12-10 08:00:00', 'parsed')")
        .run(pbx.id).lastInsertRowid
    );
    const unperiodizedCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party
          ) VALUES (?, ?, ?, '2019-12-10T08:00:00Z', '2019-12-10T08:01:00Z', 60, 60, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', NULL, '2002', '982442222')`
        )
        .run(`ret-unper-${suf}`, pbx.id, pbx.site_id).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO call_legs (raw_record_id, logical_call_id, pbx_id, parser_profile, record_type, started_at, duration_sec, calling_party, called_party, completion_status, parsed_fields_json) VALUES (?, ?, ?, 'level2_207', 'call', '2019-12-10T08:00:00Z', 60, '2002', '982442222', 'A', '{}')"
    ).run(unperiodizedRawId, unperiodizedCallId, pbx.id);

    // 5. Aged closed/locked period call + resolved raw record -> ELIGIBLE
    const closedRawId = Number(
      db
        .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, received_at, parse_status) VALUES (?, 'import', 'CLOSED_CALL_RAW', 15, '2020-01-10 08:00:00', 'parsed')")
        .run(pbx.id).lastInsertRowid
    );
    const closedCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, billing_period_id, calling_party, called_party
          ) VALUES (?, ?, ?, '2020-01-10T08:00:00Z', '2020-01-10T08:01:00Z', 60, 60, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'FREE', ?, '2003', '982443333')`
        )
        .run(`ret-closed-${suf}`, pbx.id, pbx.site_id, closedPeriodId).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO call_legs (raw_record_id, logical_call_id, pbx_id, parser_profile, record_type, started_at, duration_sec, calling_party, called_party, completion_status, parsed_fields_json) VALUES (?, ?, ?, 'level2_207', 'call', '2020-01-10T08:00:00Z', 60, '2003', '982443333', 'A', '{}')"
    ).run(closedRawId, closedCallId, pbx.id);

    let archiveFile: string | null = null;
    try {
      saveDataRetentionPolicy({
        enabled: true,
        rawRecordsDays: 30,
        callRecordsDays: 30,
        eventsAndAlertsDays: 30,
        auditLogsDays: 0,
        backupRetentionCount: 14,
        archiveBeforePurge: true,
      });

      const preview = previewDataRetention();
      // Open-period call AND unperiodized call must not be eligible
      const runRes = runDataRetention({ triggeredBy: 'test-runner' });
      archiveFile = runRes.archiveFileName;

      // Exact preview === actual purge (including cascaded callLegs & parseErrors)
      expect(runRes.purged.rawRecords).toBe(preview.counts.rawRecords);
      expect(runRes.purged.callLegs).toBe(preview.counts.callLegs);
      expect(runRes.purged.callRecords).toBe(preview.counts.callRecords);
      expect(runRes.purged.parseErrors).toBe(preview.counts.parseErrors);

      // Verify protected records STILL EXIST in live DB
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(quarantinedRawId)).toBeDefined();
      expect(db.prepare('SELECT id FROM smdr_parse_errors WHERE id = ? AND resolved = 0').get(parseErrId)).toBeDefined();
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(pendingRawId)).toBeDefined();
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(openRawId)).toBeDefined();
      expect(db.prepare('SELECT id FROM logical_calls WHERE id = ?').get(openCallId)).toBeDefined();
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(unperiodizedRawId)).toBeDefined();
      expect(db.prepare('SELECT id FROM logical_calls WHERE id = ?').get(unperiodizedCallId)).toBeDefined();

      // Verify eligible closed-period records WERE purged
      expect(db.prepare('SELECT id FROM raw_smdr_records WHERE id = ?').get(closedRawId)).toBeUndefined();
      expect(db.prepare('SELECT id FROM logical_calls WHERE id = ?').get(closedCallId)).toBeUndefined();
      expect(archiveFile).toBeTruthy();

      // Verify gzip archive actually unpacks & reconciles exported closed call/raw keys
      const unpacked = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ARCHIVES_DIR, archiveFile!))).toString('utf8')) as {
        tables: {
          raw_smdr_records: Array<{ id: number }>;
          logical_calls: Array<{ id: number }>;
        };
      };
      expect(unpacked.tables.raw_smdr_records.some((r) => r.id === closedRawId)).toBe(true);
      expect(unpacked.tables.logical_calls.some((c) => c.id === closedCallId)).toBe(true);
      expect(unpacked.tables.logical_calls.some((c) => c.id === openCallId)).toBe(false);
      expect(unpacked.tables.logical_calls.some((c) => c.id === unperiodizedCallId)).toBe(false);
    } finally {
      if (archiveFile) fs.rmSync(path.join(ARCHIVES_DIR, archiveFile), { force: true });
      db.prepare('DELETE FROM call_legs WHERE logical_call_id IN (?, ?, ?) OR raw_record_id IN (?, ?, ?, ?, ?)').run(
        openCallId,
        unperiodizedCallId,
        closedCallId,
        quarantinedRawId,
        pendingRawId,
        openRawId,
        unperiodizedRawId,
        closedRawId
      );
      db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (?, ?, ?)').run(openCallId, unperiodizedCallId, closedCallId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?, ?)').run(openCallId, unperiodizedCallId, closedCallId);
      db.prepare('DELETE FROM smdr_parse_errors WHERE id = ?').run(parseErrId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id IN (?, ?, ?, ?, ?)').run(
        quarantinedRawId,
        pendingRawId,
        openRawId,
        unperiodizedRawId,
        closedRawId
      );
      db.prepare('DELETE FROM billing_periods WHERE id IN (?, ?)').run(openPeriodId, closedPeriodId);
      db.prepare("DELETE FROM system_settings WHERE key = 'data_retention_policy'").run();
    }
  });
});

describe('P0 #3 — Locked billing periods reject new charges, late transfer merges, master-record deletions, and tariff overwrites', () => {
  it('holds late SMDR & transfers for locked periods in review queue and blocks department/tariff/account mutations affecting locked calls', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const site = db.prepare('SELECT id, enterprise_id FROM sites ORDER BY id LIMIT 1').get() as { id: number; enterprise_id: number };
    const pbx = db.prepare('SELECT id, default_tariff_plan_id FROM pbx_systems ORDER BY id LIMIT 1').get() as {
      id: number;
      default_tariff_plan_id: number | null;
    };
    const plan = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 LIMIT 1').get() as { id: number };
    const planId = pbx.default_tariff_plan_id ?? plan.id;

    const adminId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'P03 Admin', ?, 'Super Administrator', NULL, ?, 1)")
        .run(`p03_admin_${suf}`, `p03_${suf}@example.com`, hashPassword('LockTest123!')).lastInsertRowid
    );
    const token = signToken({
      id: adminId,
      username: `p03_admin_${suf}`,
      fullName: 'P03 Admin',
      email: `p03_${suf}@example.com`,
      role: 'Super Administrator',
      departmentId: null,
    });

    // Dedicated department & cost center linked to locked period call
    const deptId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Finance')").run(site.id, `LockedDept-${suf}`).lastInsertRowid
    );
    const ccId = Number(
      db.prepare('INSERT INTO cost_centers (code, name, department_id) VALUES (?, ?, ?)').run(`CC-LOCK-${suf}`, 'Locked CC', deptId).lastInsertRowid
    );
    const tgId = Number(
      db.prepare("INSERT INTO trunk_groups (pbx_id, group_code, name, trunk_type) VALUES (?, ?, 'Locked TG', 'public')").run(pbx.id, `LKG${suf.slice(-4)}`).lastInsertRowid
    );

    // Dedicated locked month: 2097-06
    db.prepare("DELETE FROM billing_periods WHERE period_code = '2097-06'").run();
    const lockedPeriodId = Number(
      db
        .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES ('2097-06', '2097-06-01', '2097-06-30', 'locked', '2097-07-01 00:00:00', 'admin')")
        .run().lastInsertRowid
    );

    // Rate version effective 2097-06-01 referenced by a locked call_charge
    const rvId = Number(
      db
        .prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, is_active, note, created_by) VALUES (?, ?, '2097-06-01', 1, 'Locked Jun 2097', 'admin')")
        .run(planId, `V-LOCK-${suf}`).lastInsertRowid
    );
    const dpId = Number(
      db
        .prepare(
          `INSERT INTO digit_patterns (rate_version_id, rate_name, call_type, pattern, priority, initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec, subscriber_markup_pct, tax_percent, enabled)
           VALUES (?, 'Locked Mobile', 'MOBILE', '^09', 10, 650, 60, 650, 60, 15, 12, 1)`
        )
        .run(rvId).lastInsertRowid
    );

    const lockedCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
            department_id, cost_center_id, trunk_group_id, account_code, call_identifier, leg_count,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, billing_period_id
          ) VALUES (?, ?, ?, '2097-06-15T10:00:00Z', '2097-06-15T10:02:00Z', 120, 120, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '2001', '09175550199', '09175550199', '09175550199', ?, ?, ?, 'AC_LOCK', 'LK000001', 1, 1300, 1495, 179, ?)`
        )
        .run(`lock-p03-${suf}`, pbx.id, site.id, deptId, ccId, tgId, lockedPeriodId).lastInsertRowid
    );
    db.prepare(
      "INSERT INTO call_charges (logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id, base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json) VALUES (?, ?, ?, ?, 1300, 1495, 179, '{}')"
    ).run(lockedCallId, planId, rvId, dpId);

    const insertedRawIds: number[] = [];

    try {
      const snapshotBefore = db
        .prepare(
          `SELECT COUNT(*) as callCount,
                  COALESCE(SUM(base_cost_centavos), 0) as baseSum,
                  COALESCE(SUM(subscriber_charge_centavos), 0) as subSum,
                  COALESCE(SUM(tax_centavos), 0) as taxSum,
                  COALESCE(SUM(leg_count), 0) as legSum
           FROM logical_calls WHERE billing_period_id = ?`
        )
        .get(lockedPeriodId);

      // 1. New call arriving inside locked period date (2097-06-16) MUST NOT enter billing_period_id or mutate totals
      const newCallRaw = encodeFixedWidthRecord('level2_207', {
        date: '06/16',
        start_time: '11:00:00',
        duration: '00:05:00',
        calling_party: '2001',
        time_to_answer: '002',
        called_party: 'T001',
        dialed_digits: '09175550888',
        completion_status: 'A',
        call_identifier: 'LK000002',
      });
      const rawNewId = Number(
        db
          .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')")
          .run(pbx.id, newCallRaw, newCallRaw.length, `p03-new-${suf}`).lastInsertRowid
      );
      insertedRawIds.push(rawNewId);
      const parsedNew = parseSmdrRecord(newCallRaw, 'level2_207', new Date('2097-06-16T12:00:00Z'));
      const resNew = processAndCorrelateParsedLeg({
        rawRecordId: rawNewId,
        pbxId: pbx.id,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parsedNew,
      });
      expect(resNew.logicalCallId).toBeNull();

      // 2. Late transfer leg targeting locked call LK000001 MUST NOT mutate lockedCallId's leg_count or charges
      const lateTransferRaw = encodeFixedWidthRecord('level2_207', {
        date: '06/15',
        start_time: '10:02:00',
        duration: '00:03:00',
        calling_party: '2002',
        called_party: 'T001',
        dialed_digits: '0012125550199',
        completion_status: 'A',
        transfer_flag: 'T',
        call_identifier: 'LK000003',
        associated_call_id: 'LK000001',
      });
      const rawXferId = Number(
        db
          .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')")
          .run(pbx.id, lateTransferRaw, lateTransferRaw.length, `p03-xfer-${suf}`).lastInsertRowid
      );
      insertedRawIds.push(rawXferId);
      const parsedXfer = parseSmdrRecord(lateTransferRaw, 'level2_207', new Date('2097-06-15T12:00:00Z'));
      const resXfer = processAndCorrelateParsedLeg({
        rawRecordId: rawXferId,
        pbxId: pbx.id,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parsedXfer,
      });
      expect(resXfer.logicalCallId).toBeNull();

      const lockedCallAfterSmdr = db
        .prepare('SELECT leg_count, base_cost_centavos, subscriber_charge_centavos FROM logical_calls WHERE id = ?')
        .get(lockedCallId) as { leg_count: number; base_cost_centavos: number; subscriber_charge_centavos: number };
      expect(lockedCallAfterSmdr.leg_count).toBe(1);
      expect(lockedCallAfterSmdr.base_cost_centavos).toBe(1300);
      expect(lockedCallAfterSmdr.subscriber_charge_centavos).toBe(1495);

      // 3. Department / Cost-center / Trunk group deletion referenced by locked calls returns 409 Conflict and preserves allocations
      const delDeptRes = await fetch(`${baseUrl}/organization/departments/${deptId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(delDeptRes.status).toBe(409);

      const delCcRes = await fetch(`${baseUrl}/organization/cost-centers/${ccId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(delCcRes.status).toBe(409);

      const delTgRes = await fetch(`${baseUrl}/organization/trunk-groups/${tgId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(delTgRes.status).toBe(409);

      const lockedAlloc = db
        .prepare('SELECT department_id, cost_center_id, trunk_group_id FROM logical_calls WHERE id = ?')
        .get(lockedCallId) as { department_id: number | null; cost_center_id: number | null; trunk_group_id: number | null };
      expect(lockedAlloc.department_id).toBe(deptId);
      expect(lockedAlloc.cost_center_id).toBe(ccId);
      expect(lockedAlloc.trunk_group_id).toBe(tgId);

      // 4. Same-date tariff replacement on '2097-06-01' (or locked period dates) must NOT delete/overwrite historical digit_patterns referenced by locked call_charges
      const saveSameDateTariff = await fetch(`${baseUrl}/tariffs/versions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tariffPlanId: planId,
          effectiveFrom: '2097-06-01',
          note: 'Attempt overwrite locked date tariff',
          patterns: [
            {
              rateName: 'Overwritten Mobile',
              callType: 'MOBILE',
              pattern: '^09',
              priority: 10,
              initialChargeCentavos: 9999,
              initialIntervalSec: 60,
              subsequentChargeCentavos: 9999,
              subsequentIntervalSec: 60,
              connectionFeeCentavos: 0,
              minimumChargeCentavos: 0,
              minDurationSec: 0,
              subscriberMarkupPct: 50,
              fixedFeeCentavos: 0,
              roundingMode: 'ceil',
              taxPercent: 12,
              enabled: true,
            },
          ],
        }),
      });
      expect([400, 409]).toContain(saveSameDateTariff.status);
      // Historical digit_pattern row is still intact
      expect(db.prepare('SELECT id FROM digit_patterns WHERE id = ?').get(dpId)).toBeDefined();

      // 5. Account code creation for 'AC_LOCK' even if an unperiodized call has started_at in locked period date must NOT mutate it
      db.prepare('UPDATE logical_calls SET billing_period_id = NULL WHERE id = ?').run(lockedCallId);
      const createAcRes = await fetch(`${baseUrl}/organization/account-codes`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: 'AC_LOCK',
          description: 'Should Not Touch Locked Date',
          costCenterId: null,
          billable: true,
        }),
      });
      expect(createAcRes.status).toBe(201);
      const afterAcCall = db.prepare('SELECT cost_center_id FROM logical_calls WHERE id = ?').get(lockedCallId) as {
        cost_center_id: number | null;
      };
      expect(afterAcCall.cost_center_id).toBe(ccId);
      db.prepare('UPDATE logical_calls SET billing_period_id = ? WHERE id = ?').run(lockedPeriodId, lockedCallId);

      // Final locked snapshot equals exact initial snapshot
      const snapshotAfter = db
        .prepare(
          `SELECT COUNT(*) as callCount,
                  COALESCE(SUM(base_cost_centavos), 0) as baseSum,
                  COALESCE(SUM(subscriber_charge_centavos), 0) as subSum,
                  COALESCE(SUM(tax_centavos), 0) as taxSum,
                  COALESCE(SUM(leg_count), 0) as legSum
           FROM logical_calls WHERE billing_period_id = ?`
        )
        .get(lockedPeriodId);
      expect(snapshotAfter).toEqual(snapshotBefore);
    } finally {
      db.prepare("DELETE FROM account_codes WHERE code = 'AC_LOCK'").run();
      db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(lockedCallId);
      db.prepare('DELETE FROM call_legs WHERE raw_record_id IN (' + (insertedRawIds.length ? insertedRawIds.map(() => '?').join(',') : 'NULL') + ')').run(
        ...insertedRawIds
      );
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(lockedCallId);
      db.prepare('DELETE FROM digit_patterns WHERE rate_version_id = ?').run(rvId);
      db.prepare('DELETE FROM rate_versions WHERE id = ?').run(rvId);
      if (insertedRawIds.length) {
        db.prepare(`DELETE FROM raw_smdr_records WHERE id IN (${insertedRawIds.map(() => '?').join(',')})`).run(...insertedRawIds);
      }
      db.prepare('DELETE FROM billing_periods WHERE id = ?').run(lockedPeriodId);
      db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(tgId);
      db.prepare('DELETE FROM cost_centers WHERE id = ?').run(ccId);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
