import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDataDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-p1-bro-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { hashPassword, signToken } from '../src/server/auth.ts';
import { db, initSchema, REPORTS_DIR } from '../src/server/db.ts';
import {
  assignExtensionToEmployee,
  batchResolveCallParties,
  getActiveExtensionAssignment,
  resolveExtensionOwner,
  unassignExtension,
} from '../src/server/extensionResolver.ts';
import { buildReportDataset, writeReportExportFile } from '../src/server/reports.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { readFirstSheetInfo } from './helpers/xlsxReader.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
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

function setupAuth() {
  initSchema();
  seedInitialData();
  const suf = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const adminId = Number(
    db
      .prepare(
        "INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'P1 Admin', ?, 'Super Administrator', NULL, ?, 1)"
      )
      .run(`p1_admin_${suf}`, `p1_${suf}@example.com`, hashPassword('P1TestPass123!')).lastInsertRowid
  );
  const token = signToken({
    id: adminId,
    username: `p1_admin_${suf}`,
    fullName: 'P1 Admin',
    email: `p1_${suf}@example.com`,
    role: 'Super Administrator',
    departmentId: null,
  });
  return { adminId, token, suf };
}

describe('P1 #4 — Effective-date tariff resolution (no future/expired fallback, gap => UNRATED)', () => {
  it('marks Dec 2026 call UNRATED when only future 2035 or expired versions exist, and activates scheduled versions automatically on rollover date', async () => {
    const { adminId, suf } = setupAuth();
    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };

    // Create dedicated non-free tariff plan & PBX override
    const planId = Number(
      db
        .prepare("INSERT INTO tariff_plans (name, description, is_default, local_calls_free, tax_percent) VALUES (?, 'P1-4 Future Plan', 0, 1, 12)")
        .run(`P1-4-Plan-${suf}`).lastInsertRowid
    );
    const customPbxId = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, home_area_code, default_tariff_plan_id, collection_enabled) VALUES (?, ?, '10.91.1.1', 1752, ?, 'level2_207', '02', ?, 0)")
        .run(site.id, `PBX-P14-${suf}`, `4${suf.slice(-2)}`, planId).lastInsertRowid
    );

    // Expired version (2026-01-01 .. 2026-11-30) AND Future-only version (effective_from = 2035-01-01)
    const expiredRvId = Number(
      db
        .prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, effective_to, is_active) VALUES (?, 'v-expired', '2026-01-01', '2026-11-30', 1)")
        .run(planId).lastInsertRowid
    );
    const futureRvId = Number(
      db
        .prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, effective_to, is_active) VALUES (?, 'v-future-2035', '2035-01-01', NULL, 1)")
        .run(planId).lastInsertRowid
    );

    for (const [rvId, charge] of [[expiredRvId, 500], [futureRvId, 3250]] as const) {
      db.prepare(
        `INSERT INTO digit_patterns (rate_version_id, rate_name, call_type, pattern, priority, initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec, subscriber_markup_pct, tax_percent, enabled)
         VALUES (?, 'Mobile Rate', 'MOBILE', '^09', 10, ?, 60, ?, 60, 0, 12, 1)`
      ).run(rvId, charge, charge);
    }

    const insertRaw = (tag: string, raw: string) =>
      Number(
        db
          .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')")
          .run(customPbxId, raw, raw.length, `${tag}-${suf}`).lastInsertRowid
      );

    try {
      // Call in gap (2026-12-10) between expired (2026-11-30) and future (2035-01-01) -> MUST BE UNRATED (0 centavos), NOT rated at 2035's 3250 centavos!
      const rawGap = encodeFixedWidthRecord('level2_207', {
        date: '12/10',
        start_time: '10:00:00',
        duration: '00:01:00',
        calling_party: '2001',
        called_party: 'T001',
        dialed_digits: '09175550111',
        completion_status: 'A',
        call_identifier: `G${suf.slice(-7)}`,
      });
      const gapCallRes = processAndCorrelateParsedLeg({
        rawRecordId: insertRaw('gap', rawGap),
        pbxId: customPbxId,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawGap, 'level2_207', new Date('2026-12-10T10:00:00Z')),
      });
      const gapCall = db
        .prepare('SELECT billing_status, base_cost_centavos, subscriber_charge_centavos FROM logical_calls WHERE id = ?')
        .get(gapCallRes.logicalCallId) as { billing_status: string; base_cost_centavos: number; subscriber_charge_centavos: number };
      expect(gapCall.billing_status).toBe('UNRATED');
      expect(gapCall.base_cost_centavos).toBe(0);
      expect(gapCall.subscriber_charge_centavos).toBe(0);

      // Call on 2035-01-05 MUST automatically match v-future-2035 WITHOUT requiring any admin re-save
      const rawFuture = encodeFixedWidthRecord('level2_207', {
        date: '01/05',
        start_time: '10:00:00',
        duration: '00:01:00',
        calling_party: '2001',
        called_party: 'T001',
        dialed_digits: '09175550222',
        completion_status: 'A',
        call_identifier: `F${suf.slice(-7)}`,
      });
      const futureCallRes = processAndCorrelateParsedLeg({
        rawRecordId: insertRaw('future', rawFuture),
        pbxId: customPbxId,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawFuture, 'level2_207', new Date('2035-01-05T10:00:00Z')),
      });
      const futureCall = db
        .prepare('SELECT billing_status, base_cost_centavos FROM logical_calls WHERE id = ?')
        .get(futureCallRes.logicalCallId) as { billing_status: string; base_cost_centavos: number };
      expect(futureCall.billing_status).toBe('RATED');
      expect(futureCall.base_cost_centavos).toBe(3250);

      const chargeRow = db
        .prepare('SELECT rate_version_id FROM call_charges WHERE logical_call_id = ?')
        .get(futureCallRes.logicalCallId) as { rate_version_id: number | null };
      expect(chargeRow.rate_version_id).toBe(futureRvId);

      // Clean up test calls
      db.prepare('DELETE FROM alert_events WHERE logical_call_id IN (?, ?)').run(gapCallRes.logicalCallId, futureCallRes.logicalCallId);
      db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (?, ?)').run(gapCallRes.logicalCallId, futureCallRes.logicalCallId);
      db.prepare('DELETE FROM call_legs WHERE logical_call_id IN (?, ?)').run(gapCallRes.logicalCallId, futureCallRes.logicalCallId);
      db.prepare('DELETE FROM logical_calls WHERE id IN (?, ?)').run(gapCallRes.logicalCallId, futureCallRes.logicalCallId);
      db.prepare('DELETE FROM raw_smdr_records WHERE pbx_id = ?').run(customPbxId);
    } finally {
      db.prepare('DELETE FROM digit_patterns WHERE rate_version_id IN (?, ?)').run(expiredRvId, futureRvId);
      db.prepare('DELETE FROM rate_versions WHERE id IN (?, ?)').run(expiredRvId, futureRvId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(customPbxId);
      db.prepare('DELETE FROM tariff_plans WHERE id = ?').run(planId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
    }
  });
});

describe('P1 #5 — Explicit scope & empty selection safety on /api/v1/rating/rerate', () => {
  it('rejects empty callIds [] and contradictory payloads with 400 while supporting explicit selected/unrated/all_open scopes', async () => {
    const { adminId, token, suf } = setupAuth();
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };
    const openCallId = Number(
      db
        .prepare(
          `INSERT INTO logical_calls (
            correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
            direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos
          ) VALUES (?, ?, ?, '2026-12-10T10:00:00Z', '2026-12-10T10:01:00Z', 60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'UNRATED', '2001', '09175550999', '09175550999', '09175550999', 0, 0, 0)`
        )
        .run(`p15-open-${suf}`, pbx.id, site.id).lastInsertRowid
    );

    try {
      const beforeTraces = (db.prepare('SELECT COUNT(*) as c FROM call_charges').get() as { c: number }).c;

      // Empty callIds MUST reject with 400 and touch 0 calls / 0 traces
      const emptyArrRes = await fetch(`${baseUrl}/rating/rerate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ callIds: [] }),
      });
      expect(emptyArrRes.status).toBe(400);

      // scope: 'selected' with empty callIds -> 400
      const emptySelectedRes = await fetch(`${baseUrl}/rating/rerate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'selected', callIds: [] }),
      });
      expect(emptySelectedRes.status).toBe(400);

      // Contradictory payload: scope: 'unrated' with callIds -> 400
      const contraRes = await fetch(`${baseUrl}/rating/rerate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'unrated', callIds: [openCallId] }),
      });
      expect(contraRes.status).toBe(400);

      const afterRejectTraces = (db.prepare('SELECT COUNT(*) as c FROM call_charges').get() as { c: number }).c;
      expect(afterRejectTraces).toBe(beforeTraces);

      // Explicit selected with duplicates deduplicates and rates 1 call
      const selRes = await fetch(`${baseUrl}/rating/rerate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'selected', callIds: [openCallId, openCallId] }),
      });
      expect(selRes.status).toBe(200);
      const selJson = (await selRes.json()) as { rerated: number; requestedCount?: number; skippedLockedCount?: number };
      expect(selJson.rerated).toBe(1);
    } finally {
      db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(openCallId);
      db.prepare('DELETE FROM logical_calls WHERE id = ?').run(openCallId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('P1 #6, #7, #9 — Reports: uncapped full exports, unique employee/PBX-ext grouping, real sweep-line trunk concurrency', () => {
  it('exports all 501+ call-detail rows across CSV/XLSX/PDF, keeps same-named employees & multi-PBX extensions separate, and calculates peak simultaneous trunk concurrency', async () => {
    const { adminId, suf } = setupAuth();
    const ent = db.prepare('SELECT id FROM enterprises ORDER BY id LIMIT 1').get() as { id: number };
    const site1Id = (db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number }).id;
    const pbx1Id = (db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number }).id;
    const pbx2Id = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, home_area_code, collection_enabled) VALUES (?, ?, '10.77.1.2', 1752, ?, 'level2_207', '02', 0)")
        .run(site1Id, `PBX-P17-${suf}`, `7${suf.slice(-2)}`).lastInsertRowid
    );

    const deptId = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Sales')").run(site1Id, `P17Dept-${suf}`).lastInsertRowid
    );
    const alex1Id = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`ALEX-A-${suf}`, 'Alex Reyes', deptId, site1Id).lastInsertRowid
    );
    const alex2Id = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)')
        .run(`ALEX-B-${suf}`, 'Alex Reyes', deptId, site1Id).lastInsertRowid
    );

    const insertedCallIds: number[] = [];
    const insertedRawIds: number[] = [];
    const createdFiles: string[] = [];

    try {
      // Insert 501 outbound calls with tied timestamps across Alex1 (1 call) and Alex2 (500 calls) on a unique search tag
      const tag = `EXPORT501_${suf}`;
      const insertCall = db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
          extension_number, employee_id, department_id, trunk_identifier, base_cost_centavos, subscriber_charge_centavos, tax_centavos, account_code
        ) VALUES (?, ?, ?, '2026-12-08T09:00:00Z', '2026-12-08T09:01:00Z', 60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', ?, '09175551234', '09175551234', '09175551234', ?, ?, ?, 'T001', 100, 120, 14, ?)`
      );

      for (let i = 0; i < 499; i++) {
        const isFirst = i === 0;
        const empId = isFirst ? alex1Id : alex2Id;
        const ext = '3400';
        const targetPbx = isFirst ? pbx1Id : pbx2Id;
        const res = insertCall.run(`${tag}-${i}`, targetPbx, site1Id, ext, ext, empId, deptId, tag);
        insertedCallIds.push(Number(res.lastInsertRowid));
      }

      // 1a. P1 #6 boundary 499 rows
      const csv499 = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'csv',
        filters: { search: tag, groupBy: 'call' },
        generatedBy: `p1_admin_${suf}`,
      });
      createdFiles.push(csv499.fileName);
      expect(csv499.rowCount).toBe(499);

      // 1b. P1 #6 boundary 500 rows
      insertedCallIds.push(Number(insertCall.run(`${tag}-499`, pbx2Id, site1Id, '3400', '3400', alex2Id, deptId, tag).lastInsertRowid));
      const csv500 = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'csv',
        filters: { search: tag, groupBy: 'call' },
        generatedBy: `p1_admin_${suf}`,
      });
      createdFiles.push(csv500.fileName);
      expect(csv500.rowCount).toBe(500);

      // 1c. P1 #6 boundary 501 rows across CSV, XLSX, and PDF + paginated preview
      insertedCallIds.push(Number(insertCall.run(`${tag}-500`, pbx2Id, site1Id, '3400', '3400', alex2Id, deptId, tag).lastInsertRowid));
      const previewPage1 = buildReportDataset(
        'detailed_calls',
        { search: tag, groupBy: 'call', startDate: '2026-12-08', endDate: '2026-12-08' },
        { maxRows: 200, offset: 0 }
      );
      expect(previewPage1.totalCalls).toBe(501);
      expect(previewPage1.rows.length).toBe(200);
      expect(previewPage1.truncated).toBe(true);

      const previewPage3 = buildReportDataset(
        'detailed_calls',
        { search: tag, groupBy: 'call', startDate: '2026-12-08', endDate: '2026-12-08' },
        { maxRows: 200, offset: 400 }
      );
      expect(previewPage3.rows.length).toBe(101);
      expect(previewPage3.truncated).toBe(false);

      const fullDataset = buildReportDataset(
        'detailed_calls',
        { search: tag, groupBy: 'call', startDate: '2026-12-08', endDate: '2026-12-08' },
        { maxRows: undefined }
      );
      expect(fullDataset.totalCalls).toBe(501);
      expect(fullDataset.rows.length).toBe(501);

      const csvOut = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'csv',
        filters: { search: tag, groupBy: 'call' },
        generatedBy: `p1_admin_${suf}`,
      });
      createdFiles.push(csvOut.fileName);
      expect(csvOut.rowCount).toBe(501);
      const csvLines = fs.readFileSync(path.join(REPORTS_DIR, csvOut.fileName), 'utf8').trim().split(/\r?\n/);
      expect(csvLines.length).toBe(502); // 1 header + 501 rows

      const xlsxOut = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'xlsx',
        filters: { search: tag, groupBy: 'call' },
        generatedBy: `p1_admin_${suf}`,
      });
      createdFiles.push(xlsxOut.fileName);
      expect(xlsxOut.rowCount).toBe(501);
      const xlsxBuf = fs.readFileSync(path.join(REPORTS_DIR, xlsxOut.fileName));
      const sheetInfo = readFirstSheetInfo(xlsxBuf);
      expect(sheetInfo.rowCount).toBeGreaterThanOrEqual(505);

      const pdfOut = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'pdf',
        filters: { search: tag, groupBy: 'call' },
        generatedBy: `p1_admin_${suf}`,
      });
      createdFiles.push(pdfOut.fileName);
      expect(pdfOut.rowCount).toBe(501);
      expect(fs.statSync(path.join(REPORTS_DIR, pdfOut.fileName)).size).toBeGreaterThan(2000);

      // Verify 1,501 rows scale cleanly with tied timestamps & department filter
      for (let i = 501; i < 1501; i++) {
        const res = insertCall.run(`${tag}-${i}`, pbx2Id, site1Id, '3400', '3400', alex2Id, deptId, tag);
        insertedCallIds.push(Number(res.lastInsertRowid));
      }
      const csv1501 = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'csv',
        filters: { search: tag, groupBy: 'call', departmentId: deptId },
        generatedBy: `p1_admin_${suf}`,
      });
      createdFiles.push(csv1501.fileName);
      expect(csv1501.rowCount).toBe(1501);
      const csv1501Lines = fs.readFileSync(path.join(REPORTS_DIR, csv1501.fileName), 'utf8').trim().split(/\r?\n/);
      expect(csv1501Lines.length).toBe(1502);

      // Clean up extra 1000 rows so employee summary keeps 1 vs 500 check clean (or test [1, 1500])
      // 2. P1 #7: Group by employee keeps Alex #1 (1 call) and Alex #2 (1500 calls) separate with employee codes;
      //           Group by ext keeps pbx1:3400 and pbx2:3400 separate with PBX names
      const empDs = buildReportDataset('employee_summary', { search: tag, groupBy: 'emp' });
      expect(empDs.rows.length).toBe(2);
      const empCalls = empDs.rows.map((r) => Number(r[1])).sort((a, b) => a - b);
      expect(empCalls).toEqual([1, 1500]);
      expect(empDs.rows.some((r) => String(r[0]).includes(`ALEX-A-${suf}`))).toBe(true);
      expect(empDs.rows.some((r) => String(r[0]).includes(`ALEX-B-${suf}`))).toBe(true);

      const extDs = buildReportDataset('extension_summary', { search: tag, groupBy: 'ext' });
      expect(extDs.rows.length).toBe(2);
      const extCalls = extDs.rows.map((r) => Number(r[1])).sort((a, b) => a - b);
      expect(extCalls).toEqual([1, 1500]);
      expect(extDs.rows.some((r) => String(r[0]).includes(`PBX-P17-${suf}`))).toBe(true);

      // 3. P1 #9: Real trunk_concurrency sweep-line on call_legs
      const concTag = `CONC_${suf}`;
      const insConcCall = db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, trunk_identifier, account_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ANSWERED', 'FREE', '2001', '0322311111', ?, ?)`
      );
      const insLeg = db.prepare(
        `INSERT INTO call_legs (raw_record_id, logical_call_id, pbx_id, parser_profile, record_type, started_at, duration_sec, calling_party, called_party, trunk_number, completion_status, parsed_fields_json)
         VALUES (?, ?, ?, 'level2_207', 'call', ?, ?, '2001', '0322311111', ?, ?, '{}')`
      );
      const insRaw = db.prepare(
        "INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', 'CONC', 4, ?, 'parsed')"
      );

      // - Two overlapping calls on 2026-12-09 09:00..09:05 & 09:02..09:07 UTC (= 17:00 Asia/Manila) -> peak = 2
      // - Two sequential calls on 2026-12-09 10:00..10:05 & 10:05..10:10 UTC (= 18:00 Asia/Manila, [start, end) touch!) -> peak = 1
      // - Midnight / cross-hour carryover in Asia/Manila (UTC+8):
      //   2026-12-09T15:50:00Z = 2026-12-09 23:50 Asia/Manila, 20 min (1200s) -> ends 2026-12-10 00:10 Asia/Manila
      //   PLUS another call on Dec 10 00:02..00:08 Asia/Manila (16:02..16:08Z) -> peak in 2026-12-10 00:00 = 2!
      // - Internal call at 09:01..09:04Z -> MUST BE EXCLUDED (peak stays 2, not 3)
      // - Failed ('F') and Toll Denied ('O') legs with non-zero duration at 09:01..09:04Z -> NOT connected (peak stays 2, connectedCalls stays 2)
      // - Missing trunk leg at 11:00Z -> increments Missing Trunk Calls without inventing channel occupancy
      const legSlots = [
        { k: 'ov1', start: '2026-12-09T09:00:00Z', end: '2026-12-09T09:05:00Z', dur: 300, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'A' },
        { k: 'ov2', start: '2026-12-09T09:02:00Z', end: '2026-12-09T09:07:00Z', dur: 300, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'A' },
        { k: 'failF', start: '2026-12-09T09:01:00Z', end: '2026-12-09T09:04:00Z', dur: 180, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'F' },
        { k: 'denyO', start: '2026-12-09T09:01:00Z', end: '2026-12-09T09:04:00Z', dur: 180, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'O' },
        { k: 'int1', start: '2026-12-09T09:01:00Z', end: '2026-12-09T09:04:00Z', dur: 180, dir: 'INTERNAL', dest: 'PRIVATE_NETWORK', trunk: 'T077', status: 'I' },
        { k: 'sq1', start: '2026-12-09T10:00:00Z', end: '2026-12-09T10:05:00Z', dur: 300, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'A' },
        { k: 'sq2', start: '2026-12-09T10:05:00Z', end: '2026-12-09T10:10:00Z', dur: 300, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'A' },
        { k: 'mid1', start: '2026-12-09T15:50:00Z', end: '2026-12-09T16:10:00Z', dur: 1200, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'A' },
        { k: 'mid2', start: '2026-12-09T16:02:00Z', end: '2026-12-09T16:08:00Z', dur: 360, dir: 'OUTBOUND', dest: 'NDD', trunk: 'T077', status: 'A' },
        { k: 'miss1', start: '2026-12-09T11:00:00Z', end: '2026-12-09T11:02:00Z', dur: 120, dir: 'OUTBOUND', dest: 'NDD', trunk: null as string | null, status: 'A' },
      ];
      for (const slot of legSlots) {
        const cid = Number(
          insConcCall.run(`${concTag}-${slot.k}`, pbx1Id, site1Id, slot.start, slot.end, slot.dur, slot.dur, slot.dir, slot.dest, slot.trunk, concTag).lastInsertRowid
        );
        insertedCallIds.push(cid);
        const rid = Number(insRaw.run(pbx1Id, `${concTag}-${slot.k}`).lastInsertRowid);
        insertedRawIds.push(rid);
        insLeg.run(rid, cid, pbx1Id, slot.start, slot.dur, slot.trunk, slot.status);
      }

      const concDs = buildReportDataset('trunk_concurrency', { search: concTag, startDate: '2026-12-09', endDate: '2026-12-10' });
      expect(concDs.columns).toContain('Peak Concurrent Channels');
      expect(concDs.columns).toContain('Missing Trunk Calls');
      const hourColIdx = concDs.columns.indexOf('Date / Hour (Local)');
      const peakColIdx = concDs.columns.indexOf('Peak Concurrent Channels');
      const offeredColIdx = concDs.columns.indexOf('Offered Calls');
      const connectedColIdx = concDs.columns.indexOf('Connected Calls');
      const missingColIdx = concDs.columns.indexOf('Missing Trunk Calls');

      const row17 = concDs.rows.find((r) => String(r[hourColIdx]) === '2026-12-09 17:00');
      const row18 = concDs.rows.find((r) => String(r[hourColIdx]) === '2026-12-09 18:00');
      const rowMidnightCarry = concDs.rows.find((r) => String(r[hourColIdx]) === '2026-12-10 00:00');
      const rowMissing = concDs.rows.find((r) => String(r[hourColIdx]) === '2026-12-09 19:00');

      expect(Number(row17?.[peakColIdx])).toBe(2); // Internal, F, and O excluded from connected occupancy
      expect(Number(row17?.[offeredColIdx])).toBe(4); // ov1 + ov2 + failF + denyO offered
      expect(Number(row17?.[connectedColIdx])).toBe(2); // Only ov1 + ov2 connected
      expect(Number(row18?.[peakColIdx])).toBe(1); // Sequential [10:00,10:05) + [10:05,10:10) = 1
      expect(Number(rowMidnightCarry?.[peakColIdx])).toBe(2); // 23:50..00:10 carries over midnight + 00:02..00:08 = 2
      expect(Number(rowMissing?.[missingColIdx])).toBe(1); // Missing trunk leg flagged without inventing channel occupancy

      // Date-filtered Dec 10 ONLY must STILL include Dec 9 23:50..00:10 carryover -> peak 2!
      const dec10Only = buildReportDataset('trunk_concurrency', { search: concTag, startDate: '2026-12-10', endDate: '2026-12-10' });
      const dec10Row00 = dec10Only.rows.find((r) => String(r[hourColIdx]) === '2026-12-10 00:00');
      expect(Number(dec10Row00?.[peakColIdx])).toBe(2);
    } finally {
      for (const f of createdFiles) fs.rmSync(path.join(REPORTS_DIR, f), { force: true });
      if (insertedCallIds.length) {
        const ph = insertedCallIds.map(() => '?').join(',');
        db.prepare(`DELETE FROM call_legs WHERE logical_call_id IN (${ph})`).run(...insertedCallIds);
        db.prepare(`DELETE FROM logical_calls WHERE id IN (${ph})`).run(...insertedCallIds);
      }
      if (insertedRawIds.length) {
        db.prepare(`DELETE FROM raw_smdr_records WHERE id IN (${insertedRawIds.map(() => '?').join(',')})`).run(...insertedRawIds);
      }
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(alex1Id, alex2Id);
      db.prepare('DELETE FROM departments WHERE id = ?').run(deptId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbx2Id);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
    }
  }, 15_000);
});

describe('P1 #8 — Extension ownership temporal consistency & date validation', () => {
  it('excludes future assignments from current active ownership, rejects 2026-02-30, and keeps party attribution consistent', () => {
    const { adminId, suf } = setupAuth();
    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };
    const dept = db.prepare('SELECT id FROM departments ORDER BY id LIMIT 1').get() as { id: number };

    const aliceId = Number(
      db.prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)').run(`ALICE-${suf}`, 'Alice Current', dept.id, site.id).lastInsertRowid
    );
    const bobId = Number(
      db.prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)').run(`BOB-${suf}`, 'Bob Future', dept.id, site.id).lastInsertRowid
    );

    const extNum = `8${String(Math.floor(Math.random() * 900) + 100)}`;
    const futureOnlyExtNum = `8${String(Math.floor(Math.random() * 900) + 100)}`;

    try {
      // Reject impossible calendar date
      expect(() =>
        assignExtensionToEmployee({
          pbxId: pbx.id,
          extensionNumber: extNum,
          employeeId: aliceId,
          effectiveFrom: '2026-02-30',
        })
      ).toThrow();

      // Valid leap day accepted + Alice owns from 2020-01-01
      assignExtensionToEmployee({
        pbxId: pbx.id,
        extensionNumber: extNum,
        employeeId: aliceId,
        effectiveFrom: '2020-01-01',
      });

      // Schedule Bob for future 2030-01-01
      assignExtensionToEmployee({
        pbxId: pbx.id,
        extensionNumber: extNum,
        employeeId: bobId,
        effectiveFrom: '2030-01-01',
      });

      // In Dec 2026, active owner MUST be Alice (NOT Bob!)
      const activeToday = getActiveExtensionAssignment(pbx.id, extNum);
      expect(activeToday?.employeeId).toBe(aliceId);
      expect(activeToday?.employeeName).toBe('Alice Current');

      const resolved2026 = resolveExtensionOwner(pbx.id, extNum, '2026-12-16');
      expect(resolved2026?.employeeId).toBe(aliceId);

      // Future-only extension scheduled for 2030 MUST NOT appear active today
      assignExtensionToEmployee({
        pbxId: pbx.id,
        extensionNumber: futureOnlyExtNum,
        employeeId: bobId,
        effectiveFrom: '2030-05-01',
      });
      expect(getActiveExtensionAssignment(pbx.id, futureOnlyExtNum)).toBeNull();

      const resolvedCallToday = batchResolveCallParties([
        {
          id: 999001,
          pbx_id: pbx.id,
          started_at: '2026-12-16T10:00:00Z',
          direction: 'OUTBOUND',
          destination_type: 'LOCAL',
          calling_party: futureOnlyExtNum,
          called_party: '982441234',
          extension_number: futureOnlyExtNum,
          employee_id: null,
          employee_name: null,
        },
      ]);
      expect(resolvedCallToday[0]?.calling_party_display).toBe(futureOnlyExtNum);

      // Same-day replacement produces non-overlapping closed interval (2026-06-01 -> 2026-05-31)
      const sameDayExt = `7${String(Math.floor(Math.random() * 900) + 100)}`;
      assignExtensionToEmployee({
        pbxId: pbx.id,
        extensionNumber: sameDayExt,
        employeeId: aliceId,
        effectiveFrom: '2026-06-01',
      });
      assignExtensionToEmployee({
        pbxId: pbx.id,
        extensionNumber: sameDayExt,
        employeeId: bobId,
        effectiveFrom: '2026-06-01',
        allowReassign: true,
      });
      const sameDayRows = db
        .prepare(
          `SELECT ea.employee_id, ea.effective_from, ea.effective_to
           FROM extension_assignments ea
           JOIN extensions ext ON ext.id = ea.extension_id
           WHERE ext.pbx_id = ? AND TRIM(ext.extension_number) = ?
           ORDER BY ea.id ASC`
        )
        .all(pbx.id, sameDayExt) as Array<{ employee_id: number; effective_from: string; effective_to: string | null }>;
      expect(sameDayRows[0].effective_to).toBe('2026-05-31');
      expect(resolveExtensionOwner(pbx.id, sameDayExt, '2026-06-01')?.employeeId).toBe(bobId);

      // Unassign closes without inclusive today overlap
      const sameDayExtRow = db
        .prepare('SELECT id FROM extensions WHERE pbx_id = ? AND TRIM(extension_number) = ?')
        .get(pbx.id, sameDayExt) as { id: number };
      const unRes = unassignExtension({ extensionId: sameDayExtRow.id });
      expect(unRes.closedCount).toBeGreaterThanOrEqual(1);
      expect(getActiveExtensionAssignment(pbx.id, sameDayExt)).toBeNull();
    } finally {
      db.prepare('DELETE FROM extensions WHERE pbx_id = ?').run(pbx.id);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(aliceId, bobId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
    }
  });

  it('validates impossible dates via HTTP routes and keeps current vs scheduled owners consistent in /organization', async () => {
    const { adminId, token, suf } = setupAuth();
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };
    const dept = db.prepare('SELECT id FROM departments ORDER BY id LIMIT 1').get() as { id: number };
    const emp1 = Number(
      db.prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)').run(`H1-${suf}`, 'Hannah Current', dept.id, site.id).lastInsertRowid
    );
    const emp2 = Number(
      db.prepare('INSERT INTO employees (employee_code, full_name, department_id, site_id) VALUES (?, ?, ?, ?)').run(`H2-${suf}`, 'Henry Scheduled', dept.id, site.id).lastInsertRowid
    );
    const extNum = `6${String(Math.floor(Math.random() * 900) + 100)}`;

    try {
      // HTTP rejects non-leap Feb 29 and Feb 30 with 400
      const badFeb30 = await fetch(`${baseUrl}/organization/extensions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: pbx.id, extensionNumber: extNum, employeeId: emp1, effectiveFrom: '2026-02-30' }),
      });
      expect(badFeb30.status).toBe(400);

      const badNonLeap = await fetch(`${baseUrl}/organization/employees`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employeeCode: `NL-${suf}`,
          fullName: 'Non Leap',
          departmentId: dept.id,
          siteId: site.id,
          pbxId: pbx.id,
          extensionNumber: extNum,
          effectiveFrom: '2025-02-29',
        }),
      });
      expect(badNonLeap.status).toBe(400);

      // Valid leap day 2024-02-29 succeeds
      const okLeap = await fetch(`${baseUrl}/organization/extensions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pbxId: pbx.id, extensionNumber: extNum, employeeId: emp1, effectiveFrom: '2024-02-29' }),
      });
      expect(okLeap.status).toBe(201);
      const createdExt = (await okLeap.json()) as { id: number };

      // Schedule emp2 for 2030-01-01
      const schedRes = await fetch(`${baseUrl}/organization/extensions/${createdExt.id}/assign`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ employeeId: emp2, effectiveFrom: '2030-01-01' }),
      });
      expect(schedRes.status).toBe(200);

      // GET /organization MUST report Hannah Current as assigned_employee and Henry Scheduled as scheduled_employee
      const orgRes = await fetch(`${baseUrl}/organization`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(orgRes.status).toBe(200);
      const orgJson = (await orgRes.json()) as {
        extensions: Array<{
          id: number;
          assigned_employee: string | null;
          scheduled_employee: string | null;
          scheduled_effective_from: string | null;
        }>;
      };
      const row = orgJson.extensions.find((e) => e.id === createdExt.id);
      expect(row?.assigned_employee).toBe('Hannah Current');
      expect(row?.scheduled_employee).toBe('Henry Scheduled');
      expect(row?.scheduled_effective_from).toBe('2030-01-01');
    } finally {
      db.prepare('DELETE FROM extensions WHERE pbx_id = ? AND extension_number = ?').run(pbx.id, extNum);
      db.prepare('DELETE FROM employees WHERE id IN (?, ?)').run(emp1, emp2);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

import { calculateChargeFromRule, phpToCentavos, roundPercentHalfUp } from '../src/server/smdr/rating.ts';
import { processDueReportSchedules } from '../src/server/reportScheduler.ts';

describe('P1-01 — Exact decimal half-up markup, VAT, PHP-to-centavos, and simulator vs live call parity', () => {
  it('handles exact half, below-half, above-half, zero markup, and 12% VAT consistently without float drift', () => {
    // Exact half: 625 * 2.32% = 14.5 -> 15 markup, 640 subscriber charge
    const exactHalf = calculateChargeFromRule({
      durationSec: 60,
      initialChargeCentavos: 625,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 0,
      subsequentIntervalSec: 60,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 2.32,
      roundingMode: 'ceil',
      taxPercent: 0,
    });
    expect(exactHalf.baseCostCentavos).toBe(625);
    expect(exactHalf.markupAmountCentavos).toBe(15);
    expect(exactHalf.subscriberChargeCentavos).toBe(640);

    // Just below half: 625 * 2.31% = 14.4375 -> 14 markup, 639 subscriber charge
    const belowHalf = calculateChargeFromRule({
      durationSec: 60,
      initialChargeCentavos: 625,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 0,
      subsequentIntervalSec: 60,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 2.31,
      roundingMode: 'ceil',
      taxPercent: 0,
    });
    expect(belowHalf.markupAmountCentavos).toBe(14);
    expect(belowHalf.subscriberChargeCentavos).toBe(639);

    // Just above half: 625 * 2.33% = 14.5625 -> 15 markup, 640 subscriber charge
    const aboveHalf = calculateChargeFromRule({
      durationSec: 60,
      initialChargeCentavos: 625,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 0,
      subsequentIntervalSec: 60,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 2.33,
      roundingMode: 'ceil',
      taxPercent: 0,
    });
    expect(aboveHalf.markupAmountCentavos).toBe(15);
    expect(aboveHalf.subscriberChargeCentavos).toBe(640);

    // Zero markup + 12% VAT: 625 * 12% = 75 VAT exact
    const zeroMarkupVat = calculateChargeFromRule({
      durationSec: 60,
      initialChargeCentavos: 625,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 0,
      subsequentIntervalSec: 60,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 0,
      roundingMode: 'ceil',
      taxPercent: 12,
    });
    expect(zeroMarkupVat.markupAmountCentavos).toBe(0);
    expect(zeroMarkupVat.subscriberChargeCentavos).toBe(625);
    expect(zeroMarkupVat.taxCentavos).toBe(75);

    // Exact half + 12% VAT: 640 * 12% = 76.8 -> 77 VAT
    const halfPlusVat = calculateChargeFromRule({
      durationSec: 60,
      initialChargeCentavos: 625,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 0,
      subsequentIntervalSec: 60,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 2.32,
      roundingMode: 'ceil',
      taxPercent: 12,
    });
    expect(halfPlusVat.subscriberChargeCentavos).toBe(640);
    expect(halfPlusVat.taxCentavos).toBe(77);

    // Exact half VAT check: 125 * 12% = 15, 100 * 0.5% = 1, 100 * 0.49% = 0, PHP 1.005 -> 101 centavos
    expect(roundPercentHalfUp(100, 0.49)).toBe(0);
    expect(roundPercentHalfUp(100, 0.5)).toBe(1);
    expect(roundPercentHalfUp(100, 0.51)).toBe(1);
    expect(phpToCentavos(1.005)).toBe(101);
    expect(phpToCentavos(6.25)).toBe(625);
  });

  it('matches /api/v1/rating/preview simulator against persisted new-call charges', async () => {
    const { adminId, token, suf } = setupAuth();
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const planId = Number(
      db
        .prepare("INSERT INTO tariff_plans (name, description, is_default, local_calls_free, tax_percent) VALUES (?, 'P1-01 Parity', 0, 1, 12)")
        .run(`P101-Plan-${suf}`).lastInsertRowid
    );
    const customPbxId = Number(
      db
        .prepare("INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, home_area_code, default_tariff_plan_id, collection_enabled) VALUES (?, ?, '10.99.1.1', 1752, ?, 'level2_207', '02', ?, 0)")
        .run(site.id, `PBX-P101-${suf}`, `1${suf.slice(-2)}`, planId).lastInsertRowid
    );
    const rvId = Number(
      db
        .prepare("INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, effective_to, is_active) VALUES (?, 'v-p101', '2026-01-01', NULL, 1)")
        .run(planId).lastInsertRowid
    );

    let callId: number | null = null;
    let rawId: number | null = null;
    try {
      const simRes = await fetch(`${baseUrl}/rating/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          durationSec: 60,
          initialChargePhp: 6.25,
          initialIntervalSec: 60,
          subsequentChargePhp: 0,
          subsequentIntervalSec: 60,
          connectionFeePhp: 0,
          minimumChargePhp: 0,
          minDurationSec: 0,
          subscriberMarkupPct: 2.32,
          fixedFeePhp: 0,
          roundingMode: 'ceil',
          taxPercent: 12,
        }),
      });
      expect(simRes.status).toBe(200);
      const simJson = (await simRes.json()) as {
        baseCostCentavos: number;
        markupAmountCentavos: number;
        subscriberChargeCentavos: number;
        taxCentavos: number;
      };
      expect(simJson.baseCostCentavos).toBe(625);
      expect(simJson.markupAmountCentavos).toBe(15);
      expect(simJson.subscriberChargeCentavos).toBe(640);
      expect(simJson.taxCentavos).toBe(77);

      const patRes = await fetch(`${baseUrl}/tariffs/patterns`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rateVersionId: rvId,
          rateName: 'Exact Half Mobile',
          callType: 'MOBILE',
          pattern: '^0917',
          priority: 99,
          initialChargePhp: 6.25,
          initialIntervalSec: 60,
          subsequentChargePhp: 0,
          subsequentIntervalSec: 60,
          subscriberMarkupPct: 2.32,
          taxPercent: 12,
          roundingMode: 'ceil',
          enabled: true,
        }),
      });
      expect(patRes.status).toBe(201);

      const rawText = encodeFixedWidthRecord('level2_207', {
        date: '12/15',
        start_time: '10:00:00',
        duration: '00:01:00',
        calling_party: '2001',
        called_party: 'T001',
        dialed_digits: '09178880001',
        completion_status: 'A',
        call_identifier: `M${suf.slice(-7)}`,
      });
      rawId = Number(
        db
          .prepare("INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')")
          .run(customPbxId, rawText, rawText.length, `p101-${suf}`).lastInsertRowid
      );
      const correlated = processAndCorrelateParsedLeg({
        rawRecordId: rawId,
        pbxId: customPbxId,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawText, 'level2_207', new Date('2026-12-15T10:00:00Z')),
      });
      callId = correlated.logicalCallId;

      const persisted = db
        .prepare('SELECT base_cost_centavos, subscriber_charge_centavos, tax_centavos FROM logical_calls WHERE id = ?')
        .get(callId) as { base_cost_centavos: number; subscriber_charge_centavos: number; tax_centavos: number };
      expect(persisted.base_cost_centavos).toBe(simJson.baseCostCentavos);
      expect(persisted.subscriber_charge_centavos).toBe(simJson.subscriberChargeCentavos);
      expect(persisted.tax_centavos).toBe(simJson.taxCentavos);
    } finally {
      if (callId) {
        db.prepare('DELETE FROM alert_events WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM call_charges WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM call_legs WHERE logical_call_id = ?').run(callId);
        db.prepare('DELETE FROM logical_calls WHERE id = ?').run(callId);
      }
      if (rawId) db.prepare('DELETE FROM raw_smdr_records WHERE id = ?').run(rawId);
      db.prepare('DELETE FROM digit_patterns WHERE rate_version_id = ?').run(rvId);
      db.prepare('DELETE FROM rate_versions WHERE id = ?').run(rvId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(customPbxId);
      db.prepare('DELETE FROM tariff_plans WHERE id = ?').run(planId);
      db.prepare('DELETE FROM users WHERE id = ?').run(adminId);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('P1-02 — Scheduled report filter parity (unassigned, direction, destination, search), dept-scope enforcement & legacy review', () => {
  it('produces identical CSV rows between scheduled execution and manual export, enforces dept scope, and flags legacy schedules', async () => {
    const { adminId, token, suf } = setupAuth();
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };
    const deptA = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Sales')").run(site.id, `DeptA-${suf}`).lastInsertRowid
    );
    const deptB = Number(
      db.prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Finance')").run(site.id, `DeptB-${suf}`).lastInsertRowid
    );
    const mgrUserId = Number(
      db
        .prepare("INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, 'Dept Billing', ?, 'Billing Administrator', ?, ?, 1)")
        .run(`dept_bill_${suf}`, `db_${suf}@example.com`, deptA, hashPassword('DeptPass123!')).lastInsertRowid
    );
    const deptToken = signToken({
      id: mgrUserId,
      username: `dept_bill_${suf}`,
      fullName: 'Dept Billing',
      email: `db_${suf}@example.com`,
      role: 'Billing Administrator',
      departmentId: deptA,
    });

    const callIds: number[] = [];
    const createdFiles: string[] = [];
    const scheduleIds: number[] = [];

    try {
      const insCall = db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, total_duration_sec, billable_duration_sec,
          direction, destination_type, outcome, billing_status, calling_party, called_party, dialed_digits, normalized_number,
          extension_number, department_id, base_cost_centavos, subscriber_charge_centavos, tax_centavos
        ) VALUES (?, ?, ?, '2026-12-01T10:00:00Z', '2026-12-01T10:02:00Z', 120, 120, ?, ?, 'ANSWERED', 'RATED', ?, ?, ?, ?, ?, ?, 300, 350, 42)`
      );

      const tagExt = `2004`;
      // 1. Target match: Unassigned, OUTBOUND, MOBILE, 2004
      callIds.push(Number(insCall.run(`p102-target-${suf}`, pbx.id, site.id, 'OUTBOUND', 'MOBILE', tagExt, '09175551111', '09175551111', '09175551111', tagExt, null).lastInsertRowid));
      // 2. Non-match: Assigned to DeptA, OUTBOUND, MOBILE, 2004
      callIds.push(Number(insCall.run(`p102-depta-${suf}`, pbx.id, site.id, 'OUTBOUND', 'MOBILE', tagExt, '09175552222', '09175552222', '09175552222', tagExt, deptA).lastInsertRowid));
      // 3. Non-match: Unassigned, OUTBOUND, LOCAL, 2004
      callIds.push(Number(insCall.run(`p102-local-${suf}`, pbx.id, site.id, 'OUTBOUND', 'LOCAL', tagExt, '0285553333', '0285553333', '0285553333', tagExt, null).lastInsertRowid));
      // 4. Non-match: Unassigned, INBOUND, MOBILE, 2004
      callIds.push(Number(insCall.run(`p102-inb-${suf}`, pbx.id, site.id, 'INBOUND', 'MOBILE', '09175554444', tagExt, tagExt, tagExt, tagExt, null).lastInsertRowid));
      // 5. Non-match: Assigned to DeptB, OUTBOUND, NDD, 2005
      callIds.push(Number(insCall.run(`p102-deptb-${suf}`, pbx.id, site.id, 'OUTBOUND', 'NDD', '2005', '0325555555', '0325555555', '0325555555', '2005', deptB).lastInsertRowid));

      // Conflicting unassigned + specific departmentId -> 400
      const conflictRes = await fetch(`${baseUrl}/reports/schedules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Conflicting Scope',
          reportType: 'detailed_calls',
          frequency: 'daily 06:00',
          format: 'csv',
          recipients: 'ops@example.com',
          filters: { departmentId: deptA, departmentUnassigned: true },
        }),
      });
      expect(conflictRes.status).toBe(400);

      // Department-restricted user asking for unassigned -> 403
      const unauthUnassignedRes = await fetch(`${baseUrl}/reports/schedules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deptToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Dept Forbidden Unassigned',
          reportType: 'detailed_calls',
          frequency: 'daily 06:00',
          format: 'csv',
          recipients: 'dept@example.com',
          filters: { departmentUnassigned: true },
        }),
      });
      expect(unauthUnassignedRes.status).toBe(403);

      // Department-restricted user creating scoped schedule -> forced departmentId = deptA
      const deptSchedRes = await fetch(`${baseUrl}/reports/schedules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deptToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `DeptA Mobile ${suf}`,
          reportType: 'detailed_calls',
          frequency: 'daily 06:00',
          format: 'csv',
          recipients: 'depta@example.com',
          timezone: 'UTC',
          filters: { direction: 'OUTBOUND', destinationType: 'MOBILE', search: '2004' },
        }),
      });
      expect(deptSchedRes.status).toBe(201);
      const deptSchedJson = (await deptSchedRes.json()) as { id: number; filters: { departmentId?: number } };
      scheduleIds.push(deptSchedJson.id);
      expect(deptSchedJson.filters.departmentId).toBe(deptA);

      // Unrestricted admin creates unassigned OUTBOUND MOBILE search='2004' schedule
      const unassignedSchedRes = await fetch(`${baseUrl}/reports/schedules`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Unassigned Mobile ${suf}`,
          reportType: 'detailed_calls',
          frequency: 'daily 06:00',
          format: 'csv',
          recipients: 'ops@example.com',
          timezone: 'UTC',
          filters: { departmentUnassigned: true, direction: 'OUTBOUND', destinationType: 'MOBILE', search: '2004' },
        }),
      });
      expect(unassignedSchedRes.status).toBe(201);
      const unassignedSchedId = ((await unassignedSchedRes.json()) as { id: number }).id;
      scheduleIds.push(unassignedSchedId);

      // Force both schedules due on 2026-12-02T06:00:00Z (window: 2026-12-01..2026-12-01)
      db.prepare("UPDATE report_schedules SET next_run_at = '2026-12-02T06:00:00.000Z' WHERE id IN (?, ?)").run(
        unassignedSchedId,
        deptSchedJson.id
      );

      // Also insert a legacy schedule with filters_verified = 0 and confirm catalog surfaces needsFilterReview
      const legacySchedId = Number(
        db
          .prepare(
            `INSERT INTO report_schedules (name, report_type, frequency, format, recipients, timezone, filters_json, filters_verified, enabled, next_run_at)
             VALUES (?, 'department_summary', 'daily 06:00', 'csv', 'ops@example.com', 'UTC', '{}', 0, 0, '2026-12-10T06:00:00.000Z')`
          )
          .run(`Legacy-${suf}`).lastInsertRowid
      );
      scheduleIds.push(legacySchedId);

      const catAdminRes = await fetch(`${baseUrl}/reports/catalog`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(catAdminRes.status).toBe(200);
      const catAdmin = (await catAdminRes.json()) as {
        schedules: Array<{ id: number; needsFilterReview?: boolean; filters_verified?: number }>;
      };
      expect(catAdmin.schedules.find((s) => s.id === legacySchedId)?.needsFilterReview).toBe(true);
      expect(catAdmin.schedules.find((s) => s.id === unassignedSchedId)?.needsFilterReview).toBe(false);

      // Department-scoped user sees ONLY deptA's schedule, NOT unassignedSchedId
      const catDeptRes = await fetch(`${baseUrl}/reports/catalog`, {
        headers: { Authorization: `Bearer ${deptToken}` },
      });
      const catDept = (await catDeptRes.json()) as { schedules: Array<{ id: number }> };
      expect(catDept.schedules.some((s) => s.id === deptSchedJson.id)).toBe(true);
      expect(catDept.schedules.some((s) => s.id === unassignedSchedId)).toBe(false);

      // Tick scheduler on 2026-12-02T06:05:00Z
      const tickRes = await processDueReportSchedules({ now: new Date('2026-12-02T06:05:00Z') });
      const unassignedRun = tickRes.runs.find((r) => r.scheduleId === unassignedSchedId);
      const deptRun = tickRes.runs.find((r) => r.scheduleId === deptSchedJson.id);
      expect(unassignedRun?.status).toBe('completed');
      expect(deptRun?.status).toBe('completed');
      if (unassignedRun?.fileName) createdFiles.push(unassignedRun.fileName);
      if (deptRun?.fileName) createdFiles.push(deptRun.fileName);

      // Compare scheduled CSV rows row-for-row against manual writeReportExportFile for same date window
      const manualUnassigned = await writeReportExportFile({
        reportType: 'detailed_calls',
        format: 'csv',
        filters: {
          startDate: '2026-12-01',
          endDate: '2026-12-01',
          departmentUnassigned: true,
          direction: 'OUTBOUND',
          destinationType: 'MOBILE',
          search: '2004',
        },
        generatedBy: 'manual-check',
      });
      createdFiles.push(manualUnassigned.fileName);

      const schedCsv = fs.readFileSync(path.join(REPORTS_DIR, unassignedRun!.fileName!), 'utf8').trim();
      const manualCsv = fs.readFileSync(path.join(REPORTS_DIR, manualUnassigned.fileName), 'utf8').trim();
      expect(schedCsv).toBe(manualCsv);
      expect(schedCsv).toContain('09175551111');
      expect(schedCsv).not.toContain('09175552222');
      expect(schedCsv).not.toContain('0285553333');
      expect(schedCsv).not.toContain('09175554444');
      expect(schedCsv).not.toContain('0325555555');

      const deptCsv = fs.readFileSync(path.join(REPORTS_DIR, deptRun!.fileName!), 'utf8').trim();
      expect(deptCsv).toContain('09175552222');
      expect(deptCsv).not.toContain('09175551111');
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
        if (jobIds.length) {
          db.prepare(`DELETE FROM report_jobs WHERE id IN (${jobIds.map(() => '?').join(',')})`).run(...jobIds);
        }
      }
      if (createdFiles.length) {
        db.prepare(`DELETE FROM report_jobs WHERE file_name IN (${createdFiles.map(() => '?').join(',')})`).run(...createdFiles);
      }
      if (callIds.length) {
        const ph = callIds.map(() => '?').join(',');
        db.prepare(`DELETE FROM logical_calls WHERE id IN (${ph})`).run(...callIds);
      }
      db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(adminId, mgrUserId);
      db.prepare('DELETE FROM departments WHERE id IN (?, ?)').run(deptA, deptB);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

