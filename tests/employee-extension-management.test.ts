import express from 'express';
import fs from 'fs';
import http from 'http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const testDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-insight-emp-ext-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { db, initSchema } from '../src/server/db.ts';
import { buildReportDataset, queryReportDrilldownCalls } from '../src/server/reports.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { smdrCollector } from '../src/server/smdr/collector.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';

let server: http.Server;
let baseUrl = '';
let adminToken = '';
let pbx1Id = 0;
let pbx2Id = 0;
let site1Id = 0;
let site2Id = 0;
let deptOpsId = 0;
let deptFinId = 0;
let ccOpsId = 0;
let ccFinId = 0;

function ingestFixedRecord(
  pbxId: number,
  fields: Record<string, string>,
  referenceNow: Date
): { rawId: number; logicalCallId: number | null } {
  const pbx = db
    .prepare('SELECT site_id, home_area_code, trunk_access_code, digit_input_mode FROM pbx_systems WHERE id = ?')
    .get(pbxId) as {
    site_id: number;
    home_area_code: string;
    trunk_access_code: string;
    digit_input_mode: 'user' | 'smdr';
  };
  const rawLine = encodeFixedWidthRecord('level2_207', fields);
  const parsed = parseSmdrRecord(rawLine, 'level2_207', referenceNow);
  if (!parsed.ok) {
    throw new Error(`Unexpected parse failure: ${parsed.errorCode} ${parsed.errorMessage}`);
  }
  const rawId = Number(
    db
      .prepare(
        `INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, detected_profile, parse_status)
         VALUES (?, 'tcp', ?, ?, ?, 'parsed')`
      )
      .run(pbxId, rawLine, rawLine.length, parsed.profileCode).lastInsertRowid
  );
  const corr = processAndCorrelateParsedLeg({
    rawRecordId: rawId,
    pbxId,
    siteId: pbx.site_id,
    homeAreaCode: pbx.home_area_code || '02',
    trunkAccessCode: pbx.trunk_access_code || '9',
    digitInputMode: pbx.digit_input_mode || 'smdr',
    parsed,
  });
  return { rawId, logicalCallId: corr.logicalCallId };
}

async function apiJson<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

beforeAll(async () => {
  initSchema();
  seedInitialData({ cleanProduction: true });

  const app = express();
  app.use(express.json());
  app.use('/api/v1', apiRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  baseUrl = `http://127.0.0.1:${port}/api/v1`;

  const boot = await fetch(`${baseUrl}/auth/bootstrap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'sysadmin',
      fullName: 'System Admin',
      email: 'sysadmin@company.ph',
      password: 'StrongPassword!2026',
      enterpriseName: 'Test Enterprise',
      pbxLocation: 'Manila HQ',
      pbxHomeAreaCode: '02',
      pbxIpAddress: '10.10.10.10',
      pbxSmdrPort: 1752,
      clearSampleCalls: true,
    }),
  });
  if (boot.status !== 201) {
    throw new Error(`Bootstrap failed with status ${boot.status}`);
  }
  const bootJson = (await boot.json()) as { token: string };
  adminToken = bootJson.token;

  const site1 = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
  site1Id = site1.id;
  const pbx1 = db.prepare('SELECT id FROM pbx_systems WHERE site_id = ? LIMIT 1').get(site1Id) as { id: number };
  pbx1Id = pbx1.id;

  // Create second site & second PBX controller for multi-PBX isolation tests
  const site2Res = await apiJson<{ siteId: number; pbxId: number }>('POST', '/pbx/sites', {
    siteName: 'Cebu Branch',
    siteCode: 'CEB',
    pbxName: 'Cebu MiVB',
    ipAddress: '10.20.20.20',
    smdrPort: 1752,
    systemId: '002',
    softwareVersion: '10.6',
    parserProfile: 'level2_207',
    timezone: 'Asia/Manila',
    homeAreaCode: '032',
    trunkAccessCode: '9',
    digitInputMode: 'smdr',
  });
  site2Id = site2Res.data.siteId;
  pbx2Id = site2Res.data.pbxId;

  const d1 = await apiJson<{ id: number }>('POST', '/organization/departments', {
    siteId: site1Id,
    name: 'Operations',
    division: 'Operations',
    costCenterCode: 'CC-OPS',
  });
  deptOpsId = d1.data.id;

  const d2 = await apiJson<{ id: number }>('POST', '/organization/departments', {
    siteId: site1Id,
    name: 'Finance',
    division: 'Corporate',
    costCenterCode: 'CC-FIN',
  });
  deptFinId = d2.data.id;

  const orgRes = await apiJson<{ costCenters: Array<{ id: number; code: string }> }>('GET', '/organization');
  ccOpsId = orgRes.data.costCenters.find((c) => c.code === 'CC-OPS')!.id;
  ccFinId = orgRes.data.costCenters.find((c) => c.code === 'CC-FIN')!.id;
});

afterAll(() => {
  try {
    smdrCollector.stopAll();
  } catch {
    // Ignore teardown errors
  }
  try {
    server.close();
  } catch {
    // Ignore close errors
  }
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('Employee and Extension Management Enhancements', () => {
  it('supports editing employees and extensions with duplicate/conflict validation and reflects changes across all modules', async () => {
    // Create employees and extensions 3400, 3401, 3402
    const empRecRes = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-3400',
      fullName: 'Receptionist',
      email: 'reception@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site1Id,
      pbxId: pbx1Id,
      extensionNumber: '3400',
    });
    expect(empRecRes.status).toBe(201);

    const empJohnRes = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-3401',
      fullName: 'John Smith',
      email: 'john@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site1Id,
      pbxId: pbx1Id,
      extensionNumber: '3401',
    });
    expect(empJohnRes.status).toBe(201);
    const johnId = empJohnRes.data.id;

    const empAcctRes = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-3402',
      fullName: 'Accounting Dept',
      email: 'acct@company.ph',
      departmentId: deptFinId,
      costCenterId: ccFinId,
      siteId: site1Id,
      pbxId: pbx1Id,
      extensionNumber: '3402',
    });
    expect(empAcctRes.status).toBe(201);

    // Duplicate employee code rejected (409)
    const dupEmp = await apiJson<{ error: string }>('PUT', `/organization/employees/${johnId}`, {
      employeeCode: 'emp-3400',
      fullName: 'John Smith',
      email: 'john@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site1Id,
    });
    expect(dupEmp.status).toBe(409);

    // Conflicting active extension rejected (409)
    const conflictEmp = await apiJson<{ error: string }>('PUT', `/organization/employees/${johnId}`, {
      employeeCode: 'EMP-3401',
      fullName: 'John Smith',
      email: 'john@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site1Id,
      pbxId: pbx1Id,
      extensionNumber: '3400',
    });
    expect(conflictEmp.status).toBe(409);

    // Duplicate extension on same PBX rejected when editing another extension
    const extNew = await apiJson<{ id: number }>('POST', '/organization/extensions', {
      pbxId: pbx1Id,
      extensionNumber: '3499',
      label: 'Spare',
      extensionType: 'station',
    });
    expect(extNew.status).toBe(201);

    const dupExtPut = await apiJson<{ error: string }>('PUT', `/organization/extensions/${extNew.data.id}`, {
      pbxId: pbx1Id,
      extensionNumber: '3401',
      label: 'Conflict Ext',
      extensionType: 'station',
    });
    expect(dupExtPut.status).toBe(409);

    // Ingest internal (3400 -> 3401), inbound external (09151058860 -> 3402), outbound (3401 -> T1 09175550199),
    // and transfer call (3400 -> 3401, third_party = 3402)
    const refDate = new Date('2026-12-10T12:00:00Z');
    const cInternal = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/10',
        start_time: '09:10:00',
        duration: '00:02:15',
        calling_party: '3400',
        time_to_answer: '0002',
        called_party: '3401',
        completion_status: 'I',
        dialed_digits: '3401',
        system_id: '001',
        call_identifier: 'INT1001',
      },
      refDate
    );

    const cInbound = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/10',
        start_time: '09:20:00',
        duration: '00:03:00',
        calling_party: 'T1',
        time_to_answer: '0001',
        called_party: '3402',
        completion_status: 'A',
        dialed_digits: '',
        system_id: '001',
        ani: '09151058860',
        dnis: '3402',
        call_identifier: 'INB1002',
      },
      refDate
    );

    const pbx1Meta = db
      .prepare('SELECT site_id, home_area_code, trunk_access_code, digit_input_mode FROM pbx_systems WHERE id = ?')
      .get(pbx1Id) as {
      site_id: number;
      home_area_code: string;
      trunk_access_code: string;
      digit_input_mode: 'user' | 'smdr';
    };
    const extLine = encodeFixedWidthRecord('level2_207', {
      date: '12/10',
      start_time: '09:25:00',
      duration: '00:01:10',
      calling_party: 'T1',
      time_to_answer: '0001',
      called_party: '3402',
      completion_status: 'A',
      dialed_digits: '',
      system_id: '001',
      call_identifier: 'INB1005',
    });
    const extParsed = parseSmdrRecord(extLine, 'level2_207', refDate);
    if (!extParsed.ok) throw new Error('Unexpected parse error');
    const extRawId = Number(
      db
        .prepare(
          `INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, detected_profile, parse_status)
           VALUES (?, 'tcp', ?, ?, ?, 'parsed')`
        )
        .run(pbx1Id, extLine, extLine.length, extParsed.profileCode).lastInsertRowid
    );
    const cInboundExtNum = processAndCorrelateParsedLeg({
      rawRecordId: extRawId,
      pbxId: pbx1Id,
      siteId: pbx1Meta.site_id,
      homeAreaCode: pbx1Meta.home_area_code || '02',
      trunkAccessCode: pbx1Meta.trunk_access_code || '9',
      digitInputMode: pbx1Meta.digit_input_mode || 'smdr',
      parsed: {
        ...extParsed,
        callingParty: '09151058860',
        calledParty: '3402',
      },
    });

    const cOutbound = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/10',
        start_time: '09:30:00',
        duration: '00:01:45',
        calling_party: '3401',
        time_to_answer: '0004',
        called_party: 'T1',
        completion_status: 'A',
        dialed_digits: '09175550199',
        system_id: '001',
        call_identifier: 'OUT1003',
      },
      refDate
    );

    const cTransfer = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/10',
        start_time: '09:40:00',
        duration: '00:01:30',
        calling_party: '3400',
        time_to_answer: '0002',
        called_party: '3401',
        completion_status: 'T',
        transfer_flag: 'T',
        third_party: '3402',
        dialed_digits: '3401',
        system_id: '001',
        call_identifier: 'XFR1004',
      },
      refDate
    );

    // Check Call Records formatting + external numbers/trunks unchanged
    const callsRes = await apiJson<{ items: Array<Record<string, unknown>> }>('GET', '/calls?limit=50');
    expect(callsRes.status).toBe(200);
    const byId = new Map(callsRes.data.items.map((r) => [Number(r.id), r]));

    const internalRow = byId.get(cInternal.logicalCallId!)!;
    expect(internalRow.calling_party_display).toBe('Receptionist (3400)');
    expect(internalRow.called_party_display).toBe('John Smith (3401)');

    const inboundRow = byId.get(cInbound.logicalCallId!)!;
    expect(inboundRow.calling_party_display).toBe('T1');
    expect(inboundRow.called_party_display).toBe('Accounting Dept (3402)');

    const inboundExtNumRow = byId.get(cInboundExtNum.logicalCallId!)!;
    expect(inboundExtNumRow.calling_party_display).toBe('09151058860');
    expect(inboundExtNumRow.called_party_display).toBe('Accounting Dept (3402)');

    const outboundRow = byId.get(cOutbound.logicalCallId!)!;
    expect(outboundRow.calling_party_display).toBe('John Smith (3401)');
    expect(outboundRow.called_party_display).toBe('T1');
    const preEditCharge = Number(outboundRow.subscriber_charge_centavos);

    const transferRow = byId.get(cTransfer.logicalCallId!)!;
    expect(transferRow.calling_party_display).toBe('Receptionist (3400)');
    expect(transferRow.called_party_display).toBe('John Smith (3401)');
    expect(transferRow.third_party_display).toBe('Accounting Dept (3402)');
    expect(transferRow.transferred_party_display).toBe('Accounting Dept (3402)');

    // Check Call Detail Drawer endpoint
    const detailRes = await apiJson<{ call: Record<string, unknown>; legs: Array<Record<string, unknown>> }>(
      'GET',
      `/calls/${cTransfer.logicalCallId}`
    );
    expect(detailRes.data.call.transferred_party_display).toBe('Accounting Dept (3402)');
    expect(detailRes.data.legs[0].third_party_display).toBe('Accounting Dept (3402)');

    // Search by employee name matches Calling, Called, and Third party
    const searchAccounting = await apiJson<{ items: Array<{ id: number }> }>(
      'GET',
      '/calls?search=Accounting%20Dept&searchField=any'
    );
    const matchedIds = searchAccounting.data.items.map((i) => i.id);
    expect(matchedIds).toContain(cInbound.logicalCallId);
    expect(matchedIds).toContain(cTransfer.logicalCallId);

    // Edit John Smith -> Jonathan Smith and Accounting Dept -> Accounting Department
    const editJohn = await apiJson<{ ok: boolean }>('PUT', `/organization/employees/${johnId}`, {
      employeeCode: 'EMP-3401',
      fullName: 'Jonathan Smith',
      email: 'jonathan@company.ph',
      departmentId: deptFinId,
      costCenterId: ccFinId,
      siteId: site1Id,
      pbxId: pbx1Id,
      extensionNumber: '3401',
    });
    expect(editJohn.status).toBe(200);

    const editAcct = await apiJson<{ ok: boolean }>('PUT', `/organization/employees/${empAcctRes.data.id}`, {
      employeeCode: 'EMP-3402',
      fullName: 'Accounting Department',
      email: 'acct@company.ph',
      departmentId: deptFinId,
      costCenterId: ccFinId,
      siteId: site1Id,
    });
    expect(editAcct.status).toBe(200);

    // Verify all modules immediately show updated names without reprocessing, while charges remain intact
    const updatedCalls = await apiJson<{ items: Array<Record<string, unknown>> }>('GET', '/calls?limit=50');
    const updatedMap = new Map(updatedCalls.data.items.map((r) => [Number(r.id), r]));
    expect(updatedMap.get(cInternal.logicalCallId!)!.called_party_display).toBe('Jonathan Smith (3401)');
    expect(updatedMap.get(cOutbound.logicalCallId!)!.calling_party_display).toBe('Jonathan Smith (3401)');
    expect(updatedMap.get(cOutbound.logicalCallId!)!.subscriber_charge_centavos).toBe(preEditCharge);
    expect(updatedMap.get(cTransfer.logicalCallId!)!.third_party_display).toBe('Accounting Department (3402)');

    const dashRes = await apiJson<{
      topExtensions: Array<{ extension: string; extensionDisplay?: string }>;
      recentFeed: Array<{ id: number; callingPartyDisplay?: string; calledPartyDisplay?: string }>;
    }>('GET', '/dashboard/summary');
    const top3401 = dashRes.data.topExtensions.find((t) => t.extension === '3401');
    expect(top3401?.extensionDisplay).toBe('Jonathan Smith (3401)');
    const dashTransfer = dashRes.data.recentFeed.find((f) => f.id === cTransfer.logicalCallId);
    expect(dashTransfer?.calledPartyDisplay).toBe('Jonathan Smith (3401)');

    const reportCallDataset = buildReportDataset('custom_call_detail', { viewMode: 'standard', groupBy: 'call' });
    const callIdx = reportCallDataset.columns.indexOf('Calling / Extension');
    const calledIdx = reportCallDataset.columns.indexOf('Called / Other party');
    expect(callIdx).toBeGreaterThanOrEqual(0);
    expect(calledIdx).toBeGreaterThanOrEqual(0);
    const hasJonathanOutbound = reportCallDataset.rows.some(
      (row) => row[callIdx] === 'Jonathan Smith (3401)' && row[calledIdx] === '09175550199'
    );
    const hasJonathanInternal = reportCallDataset.rows.some(
      (row) => row[callIdx] === 'Receptionist (3400)' && row[calledIdx] === 'Jonathan Smith (3401)'
    );
    expect(hasJonathanOutbound).toBe(true);
    expect(hasJonathanInternal).toBe(true);

    const reportExtDataset = buildReportDataset('extension_summary', { viewMode: 'standard', groupBy: 'ext' });
    expect(reportExtDataset.rows.some((r) => r[0] === 'Jonathan Smith (3401)')).toBe(true);

    const drill = queryReportDrilldownCalls({ reportType: 'extension_summary', filters: {} });
    expect(
      (drill.items as Array<{ calling_party_display?: string }>).some(
        (c) => c.calling_party_display === 'Jonathan Smith (3401)'
      )
    ).toBe(true);
  });

  it('automatically registers unknown internal extensions without duplicates and resolves historical calls upon assignment', async () => {
    const refDate = new Date('2026-12-11T12:00:00Z');
    // Two calls from unassigned internal extension 3403 on PBX 1
    const u1 = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/11',
        start_time: '10:00:00',
        duration: '00:01:20',
        calling_party: '3403',
        time_to_answer: '0002',
        called_party: '3400',
        completion_status: 'I',
        dialed_digits: '3400',
        system_id: '001',
        call_identifier: 'UNK2001',
      },
      refDate
    );
    const u2 = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/11',
        start_time: '10:15:00',
        duration: '00:02:10',
        calling_party: '3403',
        time_to_answer: '0003',
        called_party: 'T1',
        completion_status: 'A',
        dialed_digits: '09185550122',
        system_id: '001',
        call_identifier: 'UNK2002',
      },
      refDate
    );

    // Call records must show only '3403' while unassigned
    const beforeCalls = await apiJson<{ items: Array<Record<string, unknown>> }>('GET', '/calls?search=3403');
    const u1Before = beforeCalls.data.items.find((r) => r.id === u1.logicalCallId);
    expect(u1Before?.calling_party_display).toBe('3403');

    // Unknown extensions registry must contain exactly 1 deduplicated row for (pbx1Id, 3403)
    const unkBefore = await apiJson<{
      registry: Array<{
        pbxId: number;
        extensionNumber: string;
        totalCallCount: number;
        assignmentStatus: string;
        firstSeenAt: string;
        lastSeenAt: string;
      }>;
    }>('GET', '/calls/exceptions?view=unknown_extensions&statusFilter=active');
    const matches3403 = unkBefore.data.registry.filter((r) => r.pbxId === pbx1Id && r.extensionNumber === '3403');
    expect(matches3403).toHaveLength(1);
    expect(matches3403[0].totalCallCount).toBe(2);
    expect(matches3403[0].assignmentStatus).toBe('unassigned');
    expect(matches3403[0].firstSeenAt <= matches3403[0].lastSeenAt).toBe(true);

    // Create employee and quick-assign unknown extension 3403
    const newEmp = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-3403',
      fullName: 'Clara Mendoza',
      email: 'clara@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site1Id,
    });
    expect(newEmp.status).toBe(201);

    const assignUnk = await apiJson<{ assigned: boolean; resolvedCallCount: number }>(
      'POST',
      '/organization/unknown-extensions/assign',
      {
        pbxId: pbx1Id,
        extensionNumber: '3403',
        employeeId: newEmp.data.id,
      }
    );
    expect(assignUnk.status).toBe(200);
    expect(assignUnk.data.assigned).toBe(true);
    expect(assignUnk.data.resolvedCallCount).toBe(2);

    // Active unknown extensions list must no longer show 3403; resolved view marks it resolved
    const unkActiveAfter = await apiJson<{ registry: Array<{ extensionNumber: string }> }>(
      'GET',
      '/calls/exceptions?view=unknown_extensions&statusFilter=active'
    );
    expect(unkActiveAfter.data.registry.some((r) => r.extensionNumber === '3403')).toBe(false);

    const unkResolvedAfter = await apiJson<{
      registry: Array<{ extensionNumber: string; assignmentStatus: string; resolvedEmployeeName: string | null }>;
    }>('GET', '/calls/exceptions?view=unknown_extensions&statusFilter=resolved');
    const resolved3403 = unkResolvedAfter.data.registry.find((r) => r.extensionNumber === '3403');
    expect(resolved3403?.assignmentStatus).toBe('resolved');
    expect(resolved3403?.resolvedEmployeeName).toBe('Clara Mendoza');

    // Historical calls u1 & u2 now automatically resolve to 'Clara Mendoza (3403)'
    const afterCalls = await apiJson<{ items: Array<Record<string, unknown>> }>('GET', '/calls?search=3403');
    expect(afterCalls.data.items.find((r) => r.id === u1.logicalCallId)?.calling_party_display).toBe('Clara Mendoza (3403)');
    expect(afterCalls.data.items.find((r) => r.id === u2.logicalCallId)?.calling_party_display).toBe('Clara Mendoza (3403)');
  });

  it('preserves historical call ownership on reassignment, isolates overlapping multi-PBX extensions, and protects locked periods and raw SMDR/charges', async () => {
    // Employee Alice & Bob
    const aliceRes = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-ALICE',
      fullName: 'Alice Reyes',
      email: 'alice@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site1Id,
    });
    const bobRes = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-BOB',
      fullName: 'Bob Cruz',
      email: 'bob@company.ph',
      departmentId: deptFinId,
      costCenterId: ccFinId,
      siteId: site1Id,
    });

    // Create extension 3500 on PBX 1 assigned to Alice effective 2026-12-01
    const ext3500 = await apiJson<{ id: number }>('POST', '/organization/extensions', {
      pbxId: pbx1Id,
      extensionNumber: '3500',
      label: 'Desk 3500',
      extensionType: 'station',
      employeeId: aliceRes.data.id,
      effectiveFrom: '2026-12-01',
    });
    expect(ext3500.status).toBe(201);

    // Historical call on 2026-12-05 for Alice
    const histCall = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/05',
        start_time: '11:00:00',
        duration: '00:02:00',
        calling_party: '3500',
        time_to_answer: '0002',
        called_party: 'T1',
        completion_status: 'A',
        dialed_digits: '09175550188',
        system_id: '001',
        call_identifier: 'HIS3001',
      },
      new Date('2026-12-06T12:00:00Z')
    );

    // Reassign 3500 to Bob effective 2026-12-10 using PUT /organization/extensions/:id
    const reassignRes = await apiJson<{ ok: boolean }>('PUT', `/organization/extensions/${ext3500.data.id}`, {
      pbxId: pbx1Id,
      extensionNumber: '3500',
      label: 'Desk 3500 Reassigned',
      extensionType: 'station',
      employeeId: bobRes.data.id,
      effectiveFrom: '2026-12-10',
    });
    expect(reassignRes.status).toBe(200);

    // New call on 2026-12-12 belongs to Bob
    const newCall = ingestFixedRecord(
      pbx1Id,
      {
        date: '12/12',
        start_time: '14:00:00',
        duration: '00:01:30',
        calling_party: '3500',
        time_to_answer: '0002',
        called_party: 'T1',
        completion_status: 'A',
        dialed_digits: '09175550199',
        system_id: '001',
        call_identifier: 'NEW3002',
      },
      new Date('2026-12-13T12:00:00Z')
    );

    // Multi-PBX isolation: same extension number 3500 on PBX 2 assigned to Cebu Agent
    const cebuEmp = await apiJson<{ id: number }>('POST', '/organization/employees', {
      employeeCode: 'EMP-CEB',
      fullName: 'Cebu Agent',
      email: 'cebu@company.ph',
      departmentId: deptOpsId,
      costCenterId: ccOpsId,
      siteId: site2Id,
      pbxId: pbx2Id,
      extensionNumber: '3500',
    });
    expect(cebuEmp.status).toBe(201);

    const cebuCall = ingestFixedRecord(
      pbx2Id,
      {
        date: '12/12',
        start_time: '15:00:00',
        duration: '00:01:00',
        calling_party: '3500',
        time_to_answer: '0002',
        called_party: '3500',
        completion_status: 'I',
        dialed_digits: '3500',
        system_id: '002',
        call_identifier: 'CEB3003',
      },
      new Date('2026-12-13T12:00:00Z')
    );

    const callsCheck = await apiJson<{ items: Array<Record<string, unknown>> }>('GET', '/calls?search=3500&limit=50');
    const byId = new Map(callsCheck.data.items.map((r) => [Number(r.id), r]));
    expect(byId.get(histCall.logicalCallId!)!.calling_party_display).toBe('Alice Reyes (3500)');
    expect(byId.get(newCall.logicalCallId!)!.calling_party_display).toBe('Bob Cruz (3500)');
    expect(byId.get(cebuCall.logicalCallId!)!.calling_party_display).toBe('Cebu Agent (3500)');

    // Locked period protection: lock a period covering 2026-12-01..2026-12-08, then edit Alice's department & name
    const rawBefore = db
      .prepare('SELECT raw_text FROM raw_smdr_records WHERE id = ?')
      .get(histCall.rawId) as { raw_text: string };
    const chargeBefore = db
      .prepare('SELECT base_cost_centavos, subscriber_charge_centavos, tax_centavos FROM call_charges WHERE logical_call_id = ?')
      .get(histCall.logicalCallId!) as { base_cost_centavos: number; subscriber_charge_centavos: number; tax_centavos: number };
    const callBefore = db
      .prepare('SELECT calling_party, called_party, department_id FROM logical_calls WHERE id = ?')
      .get(histCall.logicalCallId!) as { calling_party: string; called_party: string; department_id: number | null };

    db.prepare(
      `INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_by, locked_at)
       VALUES ('2026-12-W1-LOCKED', '2026-12-01', '2026-12-08', 'locked', 'sysadmin', datetime('now'))`
    ).run();

    const editAlice = await apiJson<{ ok: boolean }>('PUT', `/organization/employees/${aliceRes.data.id}`, {
      employeeCode: 'EMP-ALICE',
      fullName: 'Alice Reyes-Santos',
      email: 'alice@company.ph',
      departmentId: deptFinId,
      costCenterId: ccFinId,
      siteId: site1Id,
    });
    expect(editAlice.status).toBe(200);

    const rawAfter = db
      .prepare('SELECT raw_text FROM raw_smdr_records WHERE id = ?')
      .get(histCall.rawId) as { raw_text: string };
    const chargeAfter = db
      .prepare('SELECT base_cost_centavos, subscriber_charge_centavos, tax_centavos FROM call_charges WHERE logical_call_id = ?')
      .get(histCall.logicalCallId!) as { base_cost_centavos: number; subscriber_charge_centavos: number; tax_centavos: number };
    const callAfter = db
      .prepare('SELECT calling_party, called_party, department_id FROM logical_calls WHERE id = ?')
      .get(histCall.logicalCallId!) as { calling_party: string; called_party: string; department_id: number | null };

    // Raw SMDR, parsed calling/called tokens, billing charges, and locked-period department snapshot stay intact
    expect(rawAfter.raw_text).toBe(rawBefore.raw_text);
    expect(callAfter.calling_party).toBe(callBefore.calling_party);
    expect(callAfter.called_party).toBe(callBefore.called_party);
    expect(callAfter.department_id).toBe(callBefore.department_id);
    expect(chargeAfter).toEqual(chargeBefore);

    // While the display name updates live to reflect Alice's corrected name!
    const afterAliceCall = await apiJson<{ call: Record<string, unknown> }>('GET', `/calls/${histCall.logicalCallId}`);
    expect(afterAliceCall.data.call.calling_party_display).toBe('Alice Reyes-Santos (3500)');
  });
});
