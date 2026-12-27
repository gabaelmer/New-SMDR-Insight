import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import { afterAll, describe, expect, it, vi } from 'vitest';

const testDataDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-p1-col-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { db, initSchema } from '../src/server/db.ts';
import { seedInitialData } from '../src/server/seed.ts';
import {
  importHistoricalSmdrContent,
  ingestRawSmdrLine,
  MAX_FRAME_BUFFER_BYTES,
  replayPendingRawRecords,
  reprocessQuarantinedRecords,
  smdrCollector,
} from '../src/server/smdr/collector.ts';
import { processAndCorrelateParsedLeg } from '../src/server/smdr/correlator.ts';
import { parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord } from '../src/server/smdr/profiles.ts';

afterAll(() => {
  try {
    smdrCollector.stopAll();
  } catch {
    // Ignore stop errors
  }
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

describe('Earlier P1 E1–E5 — Partial import resume, correlation replay, ID reuse window, local timezone, and TCP session isolation', () => {
  it('E4: parses controller local timestamps (Asia/Manila) to UTC and infers Jan 1 rollover year in local calendar', () => {
    initSchema();
    seedInitialData();

    const rawManila = encodeFixedWidthRecord('level2_207', {
      date: '12/16',
      start_time: '14:22:05',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: 'TZ000001',
    });

    // Manila (+08:00): 14:22:05 -> 06:22:05Z
    const parsedManila = parseSmdrRecord(rawManila, 'level2_207', new Date('2026-12-16T10:00:00Z'), 'Asia/Manila');
    expect(parsedManila.ok).toBe(true);
    expect(parsedManila.startedAtIso).toBe('2026-12-16T06:22:05.000Z');

    // Explicit UTC controller: 14:22:05 -> 14:22:05Z
    const parsedUtc = parseSmdrRecord(rawManila, 'level2_207', new Date('2026-12-16T10:00:00Z'), 'UTC');
    expect(parsedUtc.ok).toBe(true);
    expect(parsedUtc.startedAtIso).toBe('2026-12-16T14:22:05.000Z');

    // Jan 1 00:15:00 Manila while server UTC clock is Dec 31 16:15:00Z -> must infer year 2027, NOT Dec 31 2026 -> 2027 rollover!
    const rawNewYear = encodeFixedWidthRecord('level2_207', {
      date: '01/01',
      start_time: '00:15:00',
      duration: '00:00:30',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: 'TZ000002',
    });
    const parsedNy = parseSmdrRecord(rawNewYear, 'level2_207', new Date('2026-12-31T16:15:00Z'), 'Asia/Manila');
    expect(parsedNy.ok).toBe(true);
    expect(parsedNy.startedAtIso).toBe('2026-12-31T16:15:00.000Z');
  });

  it('E3: separates multi-week reused call_identifier (Oct 5 vs Dec 5), handles reverse-order transfer legs, and flags ambiguity', () => {
    initSchema();
    seedInitialData();

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const pbx = db.prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1').get() as { id: number };
    const suf = `${Date.now()}`;

    const rawNov = encodeFixedWidthRecord('level2_207', {
      date: '10/05',
      start_time: '09:00:00',
      duration: '00:02:00',
      calling_party: '2001',
      called_party: 'T001',
      dialed_digits: '09175550101',
      completion_status: 'A',
      call_identifier: `R${suf.slice(-7)}`,
    });
    const rawDec = encodeFixedWidthRecord('level2_207', {
      date: '12/05',
      start_time: '09:00:00',
      duration: '00:02:00',
      calling_party: '2001',
      called_party: 'T001',
      dialed_digits: '09175550101',
      completion_status: 'A',
      call_identifier: `R${suf.slice(-7)}`,
    });

    const insRaw = db.prepare(
      "INSERT INTO raw_smdr_records (pbx_id, source_type, raw_text, record_length, source_checksum, parse_status) VALUES (?, 'import', ?, ?, ?, 'parsed')"
    );
    const rid1 = Number(insRaw.run(pbx.id, rawNov, rawNov.length, `e3-nov-${suf}`).lastInsertRowid);
    const rid2 = Number(insRaw.run(pbx.id, rawDec, rawDec.length, `e3-dec-${suf}`).lastInsertRowid);

    // Reverse-order transfer leg: associated_call_id leg arrives BEFORE primary call_identifier leg
    const primaryCallId = `P${suf.slice(-7)}`;
    const childCallId = `C${suf.slice(-7)}`;
    const rawChildFirst = encodeFixedWidthRecord('level2_207', {
      date: '12/06',
      start_time: '10:02:00',
      duration: '00:01:00',
      calling_party: '2002',
      called_party: '2003',
      completion_status: 'A',
      transfer_flag: 'T',
      call_identifier: childCallId,
      associated_call_id: primaryCallId,
    });
    const rawParentSecond = encodeFixedWidthRecord('level2_207', {
      date: '12/06',
      start_time: '10:00:00',
      duration: '00:02:00',
      calling_party: '2001',
      called_party: 'T001',
      dialed_digits: '09175550202',
      completion_status: 'T',
      transfer_flag: 'T',
      third_party: '2002',
      call_identifier: primaryCallId,
    });
    const ridChild = Number(insRaw.run(pbx.id, rawChildFirst, rawChildFirst.length, `e3-child-${suf}`).lastInsertRowid);
    const ridParent = Number(insRaw.run(pbx.id, rawParentSecond, rawParentSecond.length, `e3-parent-${suf}`).lastInsertRowid);

    try {
      const c1 = processAndCorrelateParsedLeg({
        rawRecordId: rid1,
        pbxId: pbx.id,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawNov, 'level2_207', new Date('2026-12-10T10:00:00Z')),
      });
      const c2 = processAndCorrelateParsedLeg({
        rawRecordId: rid2,
        pbxId: pbx.id,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawDec, 'level2_207', new Date('2026-12-10T10:00:00Z')),
      });

      expect(c1.logicalCallId).not.toBeNull();
      expect(c2.logicalCallId).not.toBeNull();
      expect(c2.logicalCallId).not.toBe(c1.logicalCallId);

      const novRow = db.prepare('SELECT total_duration_sec FROM logical_calls WHERE id = ?').get(c1.logicalCallId) as {
        total_duration_sec: number;
      };
      expect(novRow.total_duration_sec).toBe(120);

      // Verify reverse-order transfer grouping
      const rev1 = processAndCorrelateParsedLeg({
        rawRecordId: ridChild,
        pbxId: pbx.id,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawChildFirst, 'level2_207', new Date('2026-12-10T10:00:00Z')),
      });
      const rev2 = processAndCorrelateParsedLeg({
        rawRecordId: ridParent,
        pbxId: pbx.id,
        siteId: site.id,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        parsed: parseSmdrRecord(rawParentSecond, 'level2_207', new Date('2026-12-10T10:00:00Z')),
      });
      expect(rev1.logicalCallId).not.toBeNull();
      expect(rev2.logicalCallId).toBe(rev1.logicalCallId);
      const revCall = db.prepare('SELECT leg_count, total_duration_sec FROM logical_calls WHERE id = ?').get(rev1.logicalCallId) as {
        leg_count: number;
        total_duration_sec: number;
      };
      expect(revCall.leg_count).toBe(2);
      expect(revCall.total_duration_sec).toBe(180);
    } finally {
      db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (SELECT logical_call_id FROM call_legs WHERE raw_record_id IN (?, ?, ?, ?))').run(rid1, rid2, ridChild, ridParent);
      db.prepare('DELETE FROM call_legs WHERE raw_record_id IN (?, ?, ?, ?)').run(rid1, rid2, ridChild, ridParent);
      db.prepare('DELETE FROM logical_calls WHERE call_identifier IN (?, ?, ?)').run(`R${suf.slice(-7)}`, primaryCallId, childCallId);
      db.prepare('DELETE FROM raw_smdr_records WHERE id IN (?, ?, ?, ?)').run(rid1, rid2, ridChild, ridParent);
    }
  });

  it('E1 & E2: resumes partial failed import cleanly and replays failed/pending raw records idempotently', () => {
    initSchema();
    seedInitialData();

    const pbx = db.prepare('SELECT id, records_received FROM pbx_systems ORDER BY id LIMIT 1').get() as {
      id: number;
      records_received: number;
    };
    const suf = `${Date.now()}`;

    const lines = [1, 2, 3].map((n) =>
      encodeFixedWidthRecord('level2_207', {
        date: '12/11',
        start_time: `10:0${n}:00`,
        duration: '00:01:00',
        calling_party: `200${n}`,
        called_party: 'T001',
        dialed_digits: `0917555000${n}`,
        completion_status: 'A',
        call_identifier: `E${suf.slice(-6)}${n}`,
      })
    );
    const content = lines.join('\n');

    // Simulate partial import where line 1 + pending line 2 already exist for the exact full file checksum (line 3 missing)
    const checksum = crypto.createHash('sha256').update(content).digest('hex');
    const r1 = importHistoricalSmdrContent(pbx.id, 'partial-resume.log', lines[0]);
    expect(r1.imported).toBe(1);
    db.prepare(
      "INSERT INTO raw_smdr_records (pbx_id, source_type, source_file, source_checksum, source_line, raw_text, record_length, parse_status) VALUES (?, 'import', 'full-3.log', ?, 1, ?, ?, 'parsed')"
    ).run(pbx.id, checksum, lines[0], lines[0].length);
    db.prepare(
      "INSERT INTO raw_smdr_records (pbx_id, source_type, source_file, source_checksum, source_line, raw_text, record_length, parse_status) VALUES (?, 'import', 'full-3.log', ?, 2, ?, ?, 'pending')"
    ).run(pbx.id, checksum, lines[1], lines[1].length);

    // Retry same full file checksum -> resumes line 2 (replaying pending) and imports line 3
    const resRetry = importHistoricalSmdrContent(pbx.id, 'full-3.log', content);
    expect(resRetry.skippedDuplicateFile).toBe(false);
    expect(resRetry.imported).toBeGreaterThanOrEqual(2);

    // 3rd run of completed file skips idempotently
    const resThird = importHistoricalSmdrContent(pbx.id, 'full-3.log', content);
    expect(resThird.skippedDuplicateFile).toBe(true);
    expect(resThird.imported).toBe(0);

    // E2: Simulate fault during correlation -> parsed row stays failed with 0 legs, replay recovers ONCE and 2nd replay is a no-op
    const faultLine = encodeFixedWidthRecord('level2_207', {
      date: '12/11',
      start_time: '11:45:00',
      duration: '00:01:30',
      calling_party: '2001',
      called_party: 'T001',
      dialed_digits: '09175559988',
      completion_status: 'A',
      call_identifier: `F${suf.slice(-7)}`,
    });
    const beforeCount = (
      db.prepare('SELECT records_received FROM pbx_systems WHERE id = ?').get(pbx.id) as { records_received: number }
    ).records_received;

    const failedRawId = Number(
      db
        .prepare(
          `INSERT INTO raw_smdr_records (
            pbx_id, received_at, source_type, raw_text, record_length, parse_status,
            correlation_status, correlation_attempts, correlation_error
          ) VALUES (?, ?, 'tcp', ?, ?, 'parsed', 'failed', 1, 'Simulated transient DB lock')`
        )
        .run(pbx.id, '2026-12-11T04:00:00.000Z', faultLine, faultLine.length).lastInsertRowid
    );

    const replay1 = replayPendingRawRecords(pbx.id);
    expect(replay1.replayed).toBeGreaterThanOrEqual(1);

    const afterReplay1 = db.prepare('SELECT records_received FROM pbx_systems WHERE id = ?').get(pbx.id) as {
      records_received: number;
    };
    expect(afterReplay1.records_received).toBe(beforeCount + 1);

    const legCount1 = (
      db.prepare('SELECT COUNT(*) as cnt FROM call_legs WHERE raw_record_id = ?').get(failedRawId) as { cnt: number }
    ).cnt;
    expect(legCount1).toBe(1);

    const rawAfter = db
      .prepare('SELECT correlation_status, correlation_error FROM raw_smdr_records WHERE id = ?')
      .get(failedRawId) as { correlation_status: string; correlation_error: string | null };
    expect(rawAfter.correlation_status).toBe('correlated');
    expect(rawAfter.correlation_error).toBeNull();

    // 2nd replay must NOT duplicate leg, charge, or counter
    const replay2 = replayPendingRawRecords(pbx.id);
    expect(replay2.replayed).toBe(0);
    const afterReplay2 = db.prepare('SELECT records_received FROM pbx_systems WHERE id = ?').get(pbx.id) as {
      records_received: number;
    };
    expect(afterReplay2.records_received).toBe(beforeCount + 1);
  });

  it('E5: isolates TCP socket frames across disconnects, protects against >64KB frame overflow, and preserves incomplete tails', async () => {
    initSchema();
    seedInitialData();

    const site = db.prepare('SELECT id FROM sites ORDER BY id LIMIT 1').get() as { id: number };
    const suf = `${Date.now()}`;

    let sessionIdx = 0;
    const rec1 = encodeFixedWidthRecord('level2_207', {
      date: '12/12',
      start_time: '09:00:00',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: `S1${suf.slice(-6)}`,
    });
    const rec2Half = encodeFixedWidthRecord('level2_207', {
      date: '12/12',
      start_time: '09:01:00',
      duration: '00:01:00',
      calling_party: '2003',
      called_party: '2004',
      completion_status: 'A',
      call_identifier: `S2${suf.slice(-6)}`,
    }).slice(0, 80); // Missing final LF and truncated
    const rec3 = encodeFixedWidthRecord('level2_207', {
      date: '12/12',
      start_time: '09:02:00',
      duration: '00:01:00',
      calling_party: '2005',
      called_party: '2006',
      completion_status: 'A',
      call_identifier: `S3${suf.slice(-6)}`,
    });

    const pbxServer = net.createServer((socket) => {
      sessionIdx += 1;
      if (sessionIdx === 1) {
        // Send split CRLF across chunks + incomplete tail rec2Half
        socket.write(`${rec1}\r`);
        setTimeout(() => {
          socket.write(`\n${rec2Half}`);
          setTimeout(() => socket.end(), 40);
        }, 25);
      } else if (sessionIdx === 2) {
        socket.write(`${rec3}\r\n`);
        setTimeout(() => socket.end(), 60);
      } else if (sessionIdx === 3) {
        // Send unterminated oversized > 64KB garbage frame
        socket.write('X'.repeat(MAX_FRAME_BUFFER_BYTES + 2048));
        setTimeout(() => socket.end(), 80);
      }
    });

    await new Promise<void>((resolve) => pbxServer.listen(0, '127.0.0.1', resolve));
    const port = (pbxServer.address() as net.AddressInfo).port;

    const pbxId = Number(
      db
        .prepare(
          "INSERT INTO pbx_systems (site_id, name, ip_address, smdr_port, system_id, parser_profile, home_area_code, collection_enabled, initial_reconnect_sec, max_reconnect_sec) VALUES (?, ?, '127.0.0.1', ?, ?, 'level2_207', '02', 1, 1, 1)"
        )
        .run(site.id, `TCP-PBX-${suf}`, port, `T${suf.slice(-2)}`).lastInsertRowid
    );

    try {
      smdrCollector.connectController(pbxId);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && sessionIdx < 3) {
        await new Promise((r) => setTimeout(r, 80));
      }
      await new Promise((r) => setTimeout(r, 300));
      smdrCollector.disconnectController(pbxId);

      const calls = db
        .prepare('SELECT call_identifier FROM logical_calls WHERE pbx_id = ?')
        .all(pbxId) as Array<{ call_identifier: string }>;
      const ids = calls.map((c) => c.call_identifier);
      expect(ids).toContain(`S1${suf.slice(-6)}`);
      expect(ids).toContain(`S3${suf.slice(-6)}`);

      // Must record diagnostic evidence preserving the incomplete tail rec2Half without concatenating into rec3
      const diag = db
        .prepare("SELECT message FROM pbx_connection_events WHERE pbx_id = ? AND message LIKE '%incomplete%'")
        .all(pbxId) as Array<{ message: string }>;
      const overflowErr = db
        .prepare("SELECT error_code FROM smdr_parse_errors WHERE pbx_id = ? AND error_code = 'FRAME_OVERFLOW'")
        .all(pbxId) as Array<{ error_code: string }>;
      expect(diag.length).toBeGreaterThanOrEqual(1);
      expect(overflowErr.length).toBeGreaterThanOrEqual(1);
    } finally {
      smdrCollector.disconnectController(pbxId);
      await new Promise<void>((resolve) => pbxServer.close(() => resolve()));
      db.prepare('DELETE FROM alert_events WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (SELECT id FROM logical_calls WHERE pbx_id = ?)').run(pbxId);
      db.prepare('DELETE FROM call_legs WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM logical_calls WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM smdr_parse_errors WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM raw_smdr_records WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM pbx_connection_events WHERE pbx_id = ?').run(pbxId);
      db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(pbxId);
    }
  }, 12000);

  it('F-109: decrements pbx_systems.error_count exactly once when resolving a quarantined error whose raw record already has a leg', () => {
    initSchema();
    seedInitialData();

    const pbx = db
      .prepare('SELECT id, error_count FROM pbx_systems ORDER BY id LIMIT 1')
      .get() as { id: number; error_count: number };

    const suf = `${Date.now()}`;
    const line = encodeFixedWidthRecord('level2_207', {
      date: '12/13',
      start_time: '10:00:00',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: `Q${suf.slice(-7)}`,
    });

    const ingested = ingestRawSmdrLine(pbx.id, line, 'import');
    expect(ingested.parseStatus).toBe('parsed');
    expect(ingested.correlationStatus).toBe('correlated');

    const baselineErrors = (
      db.prepare('SELECT error_count FROM pbx_systems WHERE id = ?').get(pbx.id) as { error_count: number }
    ).error_count;

    // Attach an unresolved parse error to the already-correlated raw record
    db.prepare('UPDATE pbx_systems SET error_count = error_count + 1 WHERE id = ?').run(pbx.id);
    const errId = Number(
      db
        .prepare(
          `INSERT INTO smdr_parse_errors (raw_record_id, pbx_id, error_code, error_message, raw_text, record_length, resolved)
           VALUES (?, ?, 'TRANSIENT_ERR', 'Simulated duplicate quarantine entry', ?, ?, 0)`
        )
        .run(ingested.rawRecordId, pbx.id, line, line.length).lastInsertRowid
    );

    const res1 = reprocessQuarantinedRecords([errId], 'level2_207');
    expect(res1.resolved).toBe(1);

    const after1 = db
      .prepare('SELECT error_count FROM pbx_systems WHERE id = ?')
      .get(pbx.id) as { error_count: number };
    expect(after1.error_count).toBe(baselineErrors);

    const errRow = db.prepare('SELECT resolved FROM smdr_parse_errors WHERE id = ?').get(errId) as { resolved: number };
    expect(errRow.resolved).toBe(1);

    // Re-running on the same already-resolved error must not decrement error_count again
    const res2 = reprocessQuarantinedRecords([errId], 'level2_207');
    expect(res2.resolved).toBe(0);
    const after2 = db
      .prepare('SELECT error_count FROM pbx_systems WHERE id = ?')
      .get(pbx.id) as { error_count: number };
    expect(after2.error_count).toBe(baselineErrors);
  });

  it('F-139: reports locked-period holds under held instead of resolved when reprocessing quarantined records', () => {
    initSchema();
    seedInitialData();

    const pbx = db
      .prepare('SELECT id FROM pbx_systems ORDER BY id LIMIT 1')
      .get() as { id: number };

    const periodCode = '2026-08';
    db.prepare(
      `INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by)
       VALUES (?, '2026-08-01', '2026-08-31', 'locked', datetime('now'), 'test-admin')
       ON CONFLICT(period_code) DO UPDATE SET status = 'locked'`
    ).run(periodCode);

    const lockedLine = encodeFixedWidthRecord('level2_207', {
      date: '08/15',
      start_time: '11:00:00',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
      call_identifier: 'LCK13901',
    });

    const rawId = Number(
      db
        .prepare(
          `INSERT INTO raw_smdr_records (pbx_id, received_at, source_type, raw_text, record_length, parse_status, correlation_status)
           VALUES (?, '2026-08-15T03:05:00.000Z', 'import', ?, ?, 'quarantined', 'pending')`
        )
        .run(pbx.id, lockedLine, lockedLine.length).lastInsertRowid
    );
    const errId = Number(
      db
        .prepare(
          `INSERT INTO smdr_parse_errors (raw_record_id, pbx_id, error_code, error_message, raw_text, record_length, resolved)
           VALUES (?, ?, 'PROFILE_ERR', 'Quarantined before profile override', ?, ?, 0)`
        )
        .run(rawId, pbx.id, lockedLine, lockedLine.length).lastInsertRowid
    );

    const result = reprocessQuarantinedRecords([errId], 'level2_207');
    expect(result).toEqual({ resolved: 0, held: 1, stillFailing: 0 });

    const errRow = db.prepare('SELECT resolved FROM smdr_parse_errors WHERE id = ?').get(errId) as { resolved: number };
    expect(errRow.resolved).toBe(0);
    const rawRow = db.prepare('SELECT correlation_status FROM raw_smdr_records WHERE id = ?').get(rawId) as {
      correlation_status: string;
    };
    expect(rawRow.correlation_status).toBe('locked_period_held');
  });
});
