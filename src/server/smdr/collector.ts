import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { db, isDatabaseRestoreInProgress, SPOOL_DIR } from '../db.ts';
import { processAndCorrelateParsedLeg } from './correlator.ts';
import { cleanTelnetAndLineEndings, parseSmdrRecord, type ParsedSmdrResult } from './parser.ts';
import { getControllerTimeZone } from './timezone.ts';

interface PbxRow {
  id: number;
  site_id: number;
  name: string;
  ip_address: string;
  smdr_port: number;
  parser_profile: string;
  collection_enabled: number;
  home_area_code: string;
  trunk_access_code: string;
  digit_input_mode: 'user' | 'smdr';
  initial_reconnect_sec: number;
  max_reconnect_sec: number;
}

export const MAX_SPOOL_BYTES = 25 * 1024 * 1024;
export const MAX_FRAME_BUFFER_BYTES = 64 * 1024;

export function appendToDiskSpool(
  pbxId: number,
  rawLine: string,
  maxBytes: number = MAX_SPOOL_BYTES
): void {
  const safeId = Math.trunc(Number(pbxId));
  if (!Number.isFinite(safeId) || safeId <= 0) return;
  const safeFile = path.join(SPOOL_DIR, `pbx_${safeId}.spool`);
  const entry = JSON.stringify({ ts: new Date().toISOString(), raw: rawLine }) + '\n';
  const entryBytes = Buffer.byteLength(entry, 'utf8');
  fs.mkdirSync(SPOOL_DIR, { recursive: true });
  const st = fs.lstatSync(safeFile, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new Error(`Refusing to append SMDR spool: ${safeFile} is not a regular file.`);
  }
  if (st && st.isFile() && st.size > 0 && st.size + entryBytes > maxBytes) {
    const rotated = `${safeFile}.1`;
    try {
      if (process.platform === 'win32' && fs.existsSync(rotated)) fs.unlinkSync(rotated);
      fs.renameSync(safeFile, rotated);
    } catch {
      // Fallback: continue appending if rotation fails under contention
    }
  }
  fs.appendFileSync(safeFile, entry, 'utf8');
}

function parseReceivedDate(raw: string | null | undefined): Date {
  if (!raw || !raw.trim()) return new Date();
  const trimmed = raw.trim();
  const withT = trimmed.includes(' ') ? trimmed.replace(' ', 'T') : trimmed;
  const iso = /(Z|[+-]\d{2}:?\d{2})$/i.test(withT)
    ? withT
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(withT)
      ? `${withT}Z`
      : withT;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function quarantineRawRecord(params: {
  rawRecordId: number;
  pbxId: number;
  profileCode: string | null;
  errorCode: string;
  errorMessage: string;
  cleanedLine: string;
  receivedIso: string;
}): void {
  db.transaction(() => {
    db.prepare(
      "UPDATE raw_smdr_records SET parse_status = 'quarantined', detected_profile = ? WHERE id = ?"
    ).run(params.profileCode, params.rawRecordId);

    const existingErr = db
      .prepare('SELECT id FROM smdr_parse_errors WHERE raw_record_id = ? AND resolved = 0 LIMIT 1')
      .get(params.rawRecordId) as { id: number } | undefined;

    if (!existingErr) {
      db.prepare(
        `INSERT INTO smdr_parse_errors (
          raw_record_id, pbx_id, error_code, error_message, raw_text, record_length
        ) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        params.rawRecordId,
        params.pbxId,
        params.errorCode,
        params.errorMessage,
        params.cleanedLine,
        params.cleanedLine.length
      );
      db.prepare(
        'UPDATE pbx_systems SET error_count = error_count + 1, last_record_at = ? WHERE id = ?'
      ).run(params.receivedIso, params.pbxId);
    }
  })();
}

function correlateAndMarkRawRecord(params: {
  rawRecordId: number;
  pbx: Pick<PbxRow, 'id' | 'site_id' | 'home_area_code' | 'trunk_access_code' | 'digit_input_mode'>;
  parsed: ParsedSmdrResult;
  receivedIso: string;
  resolveErrorId?: number;
}): {
  ok: boolean;
  logicalCallId: number | null;
  heldForLockedPeriod: boolean;
  errorMessage?: string;
} {
  try {
    let logicalCallId: number | null = null;
    let heldForLockedPeriod = false;

    db.transaction(() => {
      const existingLeg = db
        .prepare('SELECT id, logical_call_id FROM call_legs WHERE raw_record_id = ? LIMIT 1')
        .get(params.rawRecordId) as { id: number; logical_call_id: number | null } | undefined;

      if (existingLeg) {
        logicalCallId = existingLeg.logical_call_id;
        db.prepare(
          "UPDATE raw_smdr_records SET correlation_status = 'correlated', correlation_error = NULL, locked_period_id = NULL WHERE id = ?"
        ).run(params.rawRecordId);
        if (params.resolveErrorId) {
          const upd = db
            .prepare("UPDATE smdr_parse_errors SET resolved = 1, resolved_at = datetime('now') WHERE id = ? AND resolved = 0")
            .run(params.resolveErrorId);
          if (upd.changes > 0) {
            db.prepare('UPDATE pbx_systems SET error_count = MAX(0, error_count - 1) WHERE id = ?').run(params.pbx.id);
          }
        }
        return;
      }

      const corr = processAndCorrelateParsedLeg({
        rawRecordId: params.rawRecordId,
        pbxId: params.pbx.id,
        siteId: params.pbx.site_id,
        homeAreaCode: params.pbx.home_area_code,
        trunkAccessCode: params.pbx.trunk_access_code,
        digitInputMode: params.pbx.digit_input_mode,
        parsed: params.parsed,
      });

      logicalCallId = corr.logicalCallId;
      heldForLockedPeriod = corr.heldReason === 'locked_period';

      if (heldForLockedPeriod) {
        const holdMsg = corr.lockedPeriodCode
          ? `Billing period ${corr.lockedPeriodCode} is locked`
          : 'Billing period is locked';
        db.prepare(
          `UPDATE raw_smdr_records
           SET correlation_status = 'locked_period_held',
               correlation_attempts = correlation_attempts + 1,
               correlation_error = ?,
               locked_period_id = ?
           WHERE id = ?`
        ).run(holdMsg, corr.lockedPeriodId ?? null, params.rawRecordId);
      } else {
        db.prepare(
          `UPDATE raw_smdr_records
           SET correlation_status = 'correlated',
               correlation_attempts = correlation_attempts + 1,
               correlation_error = NULL,
               locked_period_id = NULL
           WHERE id = ?`
        ).run(params.rawRecordId);

        if (params.resolveErrorId) {
          const upd = db
            .prepare("UPDATE smdr_parse_errors SET resolved = 1, resolved_at = datetime('now') WHERE id = ? AND resolved = 0")
            .run(params.resolveErrorId);
          if (upd.changes > 0) {
            db.prepare(
              'UPDATE pbx_systems SET records_received = records_received + 1, error_count = MAX(0, error_count - 1) WHERE id = ?'
            ).run(params.pbx.id);
          } else {
            db.prepare('UPDATE pbx_systems SET records_received = records_received + 1 WHERE id = ?').run(params.pbx.id);
          }
        } else {
          db.prepare(
            'UPDATE pbx_systems SET records_received = records_received + 1, last_record_at = ? WHERE id = ?'
          ).run(params.receivedIso, params.pbx.id);
        }
      }
    })();

    return { ok: true, logicalCallId, heldForLockedPeriod };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare(
      `UPDATE raw_smdr_records
       SET correlation_status = 'failed',
           correlation_attempts = correlation_attempts + 1,
           correlation_error = ?
       WHERE id = ?`
    ).run(msg, params.rawRecordId);
    return {
      ok: false,
      logicalCallId: null,
      heldForLockedPeriod: false,
      errorMessage: msg,
    };
  }
}

export function ingestRawSmdrLine(
  pbxId: number,
  rawLineInput: string,
  sourceType: 'tcp' | 'import' | 'simulator' = 'tcp',
  sourceMeta?: { sourceFile?: string; sourceChecksum?: string; sourceLine?: number }
): {
  rawRecordId: number;
  parseStatus: 'parsed' | 'quarantined';
  correlationStatus?: 'correlated' | 'failed' | 'locked_period_held' | 'pending';
  logicalCallId: number | null;
  errorMessage?: string;
} {
  const cleanedLine = cleanTelnetAndLineEndings(rawLineInput);

  const pbx = db
    .prepare(
      `SELECT id, site_id, parser_profile, home_area_code, trunk_access_code, digit_input_mode
       FROM pbx_systems WHERE id = ?`
    )
    .get(pbxId) as PbxRow | undefined;

  if (!pbx) {
    throw new Error(`PBX controller #${pbxId} not found`);
  }

  // Persist to durable local spool immediately upon accepting a known controller's record
  appendToDiskSpool(pbxId, cleanedLine);

  const receivedAt = new Date();
  const receivedIso = receivedAt.toISOString();
  const tz = getControllerTimeZone(pbxId);

  // Save immutable original SMDR record BEFORE parsing
  const rawInsert = db
    .prepare(
      `INSERT INTO raw_smdr_records (
        pbx_id, received_at, source_type, source_file, source_checksum, source_line,
        raw_text, record_length, parse_status, correlation_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending')`
    )
    .run(
      pbxId,
      receivedIso,
      sourceType,
      sourceMeta?.sourceFile ?? null,
      sourceMeta?.sourceChecksum ?? null,
      sourceMeta?.sourceLine ?? null,
      cleanedLine,
      cleanedLine.length
    );

  const rawRecordId = Number(rawInsert.lastInsertRowid);
  const parsed = parseSmdrRecord(cleanedLine, pbx.parser_profile, receivedAt, tz);

  if (!parsed.ok) {
    quarantineRawRecord({
      rawRecordId,
      pbxId,
      profileCode: parsed.profileCode,
      errorCode: parsed.errorCode ?? 'PARSE_ERROR',
      errorMessage: parsed.errorMessage ?? 'Unable to parse SMDR record.',
      cleanedLine,
      receivedIso,
    });

    return {
      rawRecordId,
      parseStatus: 'quarantined',
      correlationStatus: 'pending',
      logicalCallId: null,
      errorMessage: parsed.errorMessage,
    };
  }

  // Persist parse_status='parsed' durably before correlation so correlation faults remain replayable
  db.prepare("UPDATE raw_smdr_records SET parse_status = 'parsed', detected_profile = ? WHERE id = ?").run(
    parsed.profileCode,
    rawRecordId
  );

  const corrRes = correlateAndMarkRawRecord({
    rawRecordId,
    pbx,
    parsed,
    receivedIso,
  });

  if (!corrRes.ok) {
    return {
      rawRecordId,
      parseStatus: 'parsed',
      correlationStatus: 'failed',
      logicalCallId: null,
      errorMessage: corrRes.errorMessage,
    };
  }

  return {
    rawRecordId,
    parseStatus: 'parsed',
    correlationStatus: corrRes.heldForLockedPeriod ? 'locked_period_held' : 'correlated',
    logicalCallId: corrRes.logicalCallId,
  };
}

export function replayPendingRawRecordById(rawRecordId: number): {
  status: 'correlated' | 'quarantined' | 'held' | 'failed' | 'skipped';
  logicalCallId: number | null;
  errorMessage?: string;
} {
  const row = db
    .prepare(
      `SELECT r.id, r.pbx_id, r.received_at, r.raw_text, r.parse_status, r.correlation_status,
              p.site_id, p.parser_profile, p.home_area_code, p.trunk_access_code, p.digit_input_mode
       FROM raw_smdr_records r
       JOIN pbx_systems p ON p.id = r.pbx_id
       WHERE r.id = ?`
    )
    .get(rawRecordId) as
    | {
        id: number;
        pbx_id: number;
        received_at: string;
        raw_text: string;
        parse_status: string;
        correlation_status: string | null;
        site_id: number;
        parser_profile: string;
        home_area_code: string;
        trunk_access_code: string;
        digit_input_mode: 'user' | 'smdr';
      }
    | undefined;

  if (!row) {
    return { status: 'skipped', logicalCallId: null };
  }

  if (row.parse_status === 'quarantined') {
    return { status: 'skipped', logicalCallId: null };
  }

  if (row.parse_status === 'parsed' && row.correlation_status === 'correlated') {
    return { status: 'skipped', logicalCallId: null };
  }

  const validReceived = parseReceivedDate(row.received_at);
  const receivedIso = validReceived.toISOString();
  const tz = getControllerTimeZone(row.pbx_id);
  const parsed = parseSmdrRecord(row.raw_text, row.parser_profile, validReceived, tz);

  if (!parsed.ok) {
    quarantineRawRecord({
      rawRecordId: row.id,
      pbxId: row.pbx_id,
      profileCode: parsed.profileCode,
      errorCode: parsed.errorCode ?? 'PARSE_ERROR',
      errorMessage: parsed.errorMessage ?? 'Unable to parse SMDR record during replay.',
      cleanedLine: row.raw_text,
      receivedIso,
    });
    return {
      status: 'quarantined',
      logicalCallId: null,
      errorMessage: parsed.errorMessage,
    };
  }

  db.prepare("UPDATE raw_smdr_records SET parse_status = 'parsed', detected_profile = ? WHERE id = ?").run(
    parsed.profileCode,
    row.id
  );

  const corrRes = correlateAndMarkRawRecord({
    rawRecordId: row.id,
    pbx: {
      id: row.pbx_id,
      site_id: row.site_id,
      home_area_code: row.home_area_code,
      trunk_access_code: row.trunk_access_code,
      digit_input_mode: row.digit_input_mode,
    },
    parsed,
    receivedIso,
  });

  if (!corrRes.ok) {
    return {
      status: 'failed',
      logicalCallId: null,
      errorMessage: corrRes.errorMessage,
    };
  }

  return {
    status: corrRes.heldForLockedPeriod ? 'held' : 'correlated',
    logicalCallId: corrRes.logicalCallId,
  };
}

export function replayPendingRawRecords(pbxId?: number): {
  scanned: number;
  replayed: number;
  quarantined: number;
  held: number;
  failed: number;
} {
  const rows = (
    pbxId !== undefined
      ? db
          .prepare(
            `SELECT r.id
             FROM raw_smdr_records r
             WHERE r.pbx_id = ?
               AND (r.parse_status = 'pending' OR (r.parse_status = 'parsed' AND r.correlation_status IN ('pending', 'failed')))
               AND NOT EXISTS (SELECT 1 FROM smdr_parse_errors e WHERE e.raw_record_id = r.id AND e.resolved = 0)
             ORDER BY r.id ASC`
          )
          .all(pbxId)
      : db
          .prepare(
            `SELECT r.id
             FROM raw_smdr_records r
             WHERE (r.parse_status = 'pending' OR (r.parse_status = 'parsed' AND r.correlation_status IN ('pending', 'failed')))
               AND NOT EXISTS (SELECT 1 FROM smdr_parse_errors e WHERE e.raw_record_id = r.id AND e.resolved = 0)
             ORDER BY r.id ASC`
          )
          .all()
  ) as Array<{ id: number }>;

  let replayed = 0;
  let quarantined = 0;
  let held = 0;
  let failed = 0;

  for (const row of rows) {
    const res = replayPendingRawRecordById(row.id);
    if (res.status === 'correlated') replayed++;
    else if (res.status === 'quarantined') quarantined++;
    else if (res.status === 'held') held++;
    else if (res.status === 'failed') failed++;
  }

  return {
    scanned: rows.length,
    replayed,
    quarantined,
    held,
    failed,
  };
}

export function importHistoricalSmdrContent(
  pbxId: number,
  fileName: string,
  content: string
): {
  imported: number;
  quarantined: number;
  failed: number;
  skippedDuplicateFile: boolean;
} {
  const checksum = crypto.createHash('sha256').update(content).digest('hex');

  const existingBatch = db
    .prepare('SELECT id, status FROM smdr_import_batches WHERE pbx_id = ? AND checksum = ?')
    .get(pbxId, checksum) as { id: number; status: string } | undefined;

  if (existingBatch?.status === 'completed') {
    return { imported: 0, quarantined: 0, failed: 0, skippedDuplicateFile: true };
  }

  const lines = content.split(/\r?\n/);
  const nonEmptyEntries: Array<{ lineNum: number; line: string }> = [];
  lines.forEach((line, idx) => {
    if (line.length > 0 && cleanTelnetAndLineEndings(line).length > 0) {
      nonEmptyEntries.push({ lineNum: idx + 1, line });
    }
  });

  // Load any previously inserted rows for this (pbx_id, checksum) so partial/failed batches resume without duplication
  const existingRows = db
    .prepare(
      `SELECT id, source_line, parse_status, correlation_status
       FROM raw_smdr_records
       WHERE pbx_id = ? AND source_checksum = ?`
    )
    .all(pbxId, checksum) as Array<{
    id: number;
    source_line: number | null;
    parse_status: string;
    correlation_status: string | null;
  }>;

  const existingByLine = new Map<number, (typeof existingRows)[number]>();
  for (const r of existingRows) {
    if (r.source_line !== null) existingByLine.set(r.source_line, r);
  }

  const computeBatchCounts = () => {
    const row = db
      .prepare(
        `SELECT
           COUNT(DISTINCT CASE
             WHEN parse_status = 'quarantined'
               OR (parse_status = 'parsed' AND correlation_status IN ('correlated', 'locked_period_held'))
             THEN source_line
           END) AS processed_count,
           COUNT(DISTINCT CASE
             WHEN parse_status = 'parsed' AND correlation_status IN ('correlated', 'locked_period_held')
             THEN source_line
           END) AS imported_count,
           COUNT(DISTINCT CASE
             WHEN parse_status = 'quarantined'
             THEN source_line
           END) AS quarantined_count
         FROM raw_smdr_records
         WHERE pbx_id = ? AND source_checksum = ? AND source_line IS NOT NULL`
      )
      .get(pbxId, checksum) as
      | {
          processed_count: number;
          imported_count: number;
          quarantined_count: number;
        }
      | undefined;
    return {
      processed: Number(row?.processed_count ?? 0),
      imported: Number(row?.imported_count ?? 0),
      quarantined: Number(row?.quarantined_count ?? 0),
    };
  };

  if (!existingBatch && existingRows.length > 0) {
    const allCompleted = nonEmptyEntries.every((entry) => {
      const row = existingByLine.get(entry.lineNum);
      if (!row) return false;
      return (
        row.parse_status === 'quarantined' ||
        (row.parse_status === 'parsed' &&
          (row.correlation_status === 'correlated' || row.correlation_status === 'locked_period_held'))
      );
    });
    if (allCompleted) {
      const counts = computeBatchCounts();
      db.prepare(
        `INSERT OR IGNORE INTO smdr_import_batches (
           pbx_id, file_name, checksum, total_lines, processed_lines, imported_count, quarantined_count, status, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', datetime('now'))`
      ).run(pbxId, fileName, checksum, nonEmptyEntries.length, counts.processed, counts.imported, counts.quarantined);
      return { imported: 0, quarantined: 0, failed: 0, skippedDuplicateFile: true };
    }
  }

  db.prepare(
    `INSERT INTO smdr_import_batches (pbx_id, file_name, checksum, total_lines, status, last_error, updated_at)
     VALUES (?, ?, ?, ?, 'in_progress', NULL, datetime('now'))
     ON CONFLICT(pbx_id, checksum) DO UPDATE SET
       file_name = excluded.file_name,
       total_lines = excluded.total_lines,
       status = 'in_progress',
       last_error = NULL,
       updated_at = datetime('now')`
  ).run(pbxId, fileName, checksum, nonEmptyEntries.length);

  let imported = 0;
  let quarantined = 0;
  let failed = 0;

  try {
    for (const entry of nonEmptyEntries) {
      const existingRow = existingByLine.get(entry.lineNum);
      if (existingRow) {
        const needsReplay =
          existingRow.parse_status === 'pending' ||
          (existingRow.parse_status === 'parsed' &&
            (existingRow.correlation_status === 'pending' ||
              existingRow.correlation_status === 'failed' ||
              existingRow.correlation_status === null));

        if (!needsReplay) continue;

        const replayRes = replayPendingRawRecordById(existingRow.id);
        if (replayRes.status === 'correlated' || replayRes.status === 'held') imported++;
        else if (replayRes.status === 'quarantined') quarantined++;
        else if (replayRes.status === 'failed') failed++;
        continue;
      }

      const res = ingestRawSmdrLine(pbxId, entry.line, 'import', {
        sourceFile: fileName,
        sourceChecksum: checksum,
        sourceLine: entry.lineNum,
      });
      if (res.parseStatus === 'parsed') {
        if (res.correlationStatus === 'failed') failed++;
        else imported++;
      } else {
        quarantined++;
      }
    }

    const counts = computeBatchCounts();
    if (failed === 0) {
      db.prepare(
        `UPDATE smdr_import_batches
         SET status = 'completed',
             processed_lines = ?,
             imported_count = ?,
             quarantined_count = ?,
             updated_at = datetime('now')
         WHERE pbx_id = ? AND checksum = ?`
      ).run(counts.processed, counts.imported, counts.quarantined, pbxId, checksum);
    } else {
      db.prepare(
        `UPDATE smdr_import_batches
         SET status = 'failed',
             processed_lines = ?,
             imported_count = ?,
             quarantined_count = ?,
             last_error = ?,
             updated_at = datetime('now')
         WHERE pbx_id = ? AND checksum = ?`
      ).run(counts.processed, counts.imported, counts.quarantined, `${failed} record(s) failed correlation`, pbxId, checksum);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const counts = computeBatchCounts();
    db.prepare(
      `UPDATE smdr_import_batches
       SET status = 'failed',
           processed_lines = ?,
           imported_count = ?,
           quarantined_count = ?,
           last_error = ?,
           updated_at = datetime('now')
       WHERE pbx_id = ? AND checksum = ?`
    ).run(counts.processed, counts.imported, counts.quarantined, msg, pbxId, checksum);
    throw err;
  }

  return { imported, quarantined, failed, skippedDuplicateFile: false };
}

export function reprocessQuarantinedRecords(
  errorIds: number[],
  overrideProfileCode?: string
): { resolved: number; held: number; stillFailing: number } {
  let resolved = 0;
  let held = 0;
  let stillFailing = 0;

  for (const errId of errorIds) {
    const errRow = db
      .prepare(
        `SELECT e.id, e.raw_record_id, e.pbx_id, e.raw_text, r.received_at,
                p.site_id, p.parser_profile, p.home_area_code, p.trunk_access_code, p.digit_input_mode
         FROM smdr_parse_errors e
         JOIN raw_smdr_records r ON r.id = e.raw_record_id
         JOIN pbx_systems p ON p.id = e.pbx_id
         WHERE e.id = ? AND e.resolved = 0`
      )
      .get(errId) as
      | {
          id: number;
          raw_record_id: number;
          pbx_id: number;
          raw_text: string;
          received_at: string;
          site_id: number;
          parser_profile: string;
          home_area_code: string;
          trunk_access_code: string;
          digit_input_mode: 'user' | 'smdr';
        }
      | undefined;

    if (!errRow) continue;
    const profileToUse = overrideProfileCode || errRow.parser_profile;
    const tz = getControllerTimeZone(errRow.pbx_id);
    const validReceived = parseReceivedDate(errRow.received_at);
    const parsed = parseSmdrRecord(errRow.raw_text, profileToUse, validReceived, tz);
    if (parsed.ok) {
      db.prepare("UPDATE raw_smdr_records SET parse_status = 'parsed', detected_profile = ? WHERE id = ?").run(
        parsed.profileCode,
        errRow.raw_record_id
      );
      const corr = correlateAndMarkRawRecord({
        rawRecordId: errRow.raw_record_id,
        pbx: {
          id: errRow.pbx_id,
          site_id: errRow.site_id,
          home_area_code: errRow.home_area_code,
          trunk_access_code: errRow.trunk_access_code,
          digit_input_mode: errRow.digit_input_mode,
        },
        parsed,
        receivedIso: errRow.received_at || new Date().toISOString(),
        resolveErrorId: errRow.id,
      });
      if (corr.ok) {
        if (corr.heldForLockedPeriod) {
          held++;
        } else {
          resolved++;
        }
      } else {
        stillFailing++;
      }
    } else {
      stillFailing++;
    }
  }

  return { resolved, held, stillFailing };
}

export async function testTcpConnectivity(
  host: string,
  port: number,
  timeoutMs = 2500
): Promise<{ reachable: boolean; latencyMs: number; message: string }> {
  const start = Date.now();
  const safeHost = typeof host === 'string' ? host.trim() : '';
  const safePort = Math.trunc(Number(port));
  if (!safeHost || !Number.isFinite(safePort) || safePort < 1 || safePort > 65535) {
    return {
      reachable: false,
      latencyMs: 0,
      message: `Invalid TCP target ${safeHost || '(empty)'}:${String(port)}.`,
    };
  }
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (reachable: boolean, message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ reachable, latencyMs: Date.now() - start, message });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, `TCP connection to ${safeHost}:${safePort} succeeded.`));
    socket.once('timeout', () => finish(false, `Timed out after ${timeoutMs}ms connecting to ${safeHost}:${safePort}.`));
    socket.once('error', (err) => finish(false, err.message));
    try {
      socket.connect(safePort, safeHost);
    } catch (err) {
      finish(false, err instanceof Error ? err.message : String(err));
    }
  });
}

export function splitSmdrStreamChunk(
  prevBuffer: string,
  prevPendingTrailingCr: boolean,
  chunkText: string
): { lines: string[]; buffer: string; pendingTrailingCr: boolean } {
  let text = (prevPendingTrailingCr ? '\r' : '') + chunkText;
  let pendingTrailingCr = false;
  if (text.endsWith('\r')) {
    pendingTrailingCr = true;
    text = text.slice(0, -1);
  }
  const parts = (prevBuffer + text).split(/\r\n|\n|\r/);
  const buffer = parts.pop() ?? '';
  return { lines: parts, buffer, pendingTrailingCr };
}

interface ActiveConnection {
  socket: net.Socket | null;
  buffer: string;
  pendingTrailingCr: boolean;
  attempt: number;
  timer: NodeJS.Timeout | null;
  stopped: boolean;
}

class SmdrCollectorManager {
  private connections = new Map<number, ActiveConnection>();

  private recordFrameDiagnosticAndClear(pbxId: number, state: ActiveConnection, errorCode: 'INCOMPLETE_FRAME_ON_DISCONNECT' | 'FRAME_OVERFLOW', reason: string): void {
    const combined = state.buffer + (state.pendingTrailingCr ? '\r' : '');
    state.buffer = '';
    state.pendingTrailingCr = false;

    const cleaned = cleanTelnetAndLineEndings(combined);
    if (!db.open || isDatabaseRestoreInProgress() || cleaned.trim().length === 0) return;

    const truncated = cleaned.slice(0, 512);
    const nowIso = new Date().toISOString();
    const msg =
      errorCode === 'FRAME_OVERFLOW'
        ? `SMDR TCP frame exceeded ${MAX_FRAME_BUFFER_BYTES} bytes (${cleaned.length} bytes) during ${reason}. Buffer discarded safely.`
        : `Socket ${reason} with incomplete frame (${cleaned.length} bytes): ${truncated.slice(0, 80)}`;

    try {
      db.transaction(() => {
        const exists = db.prepare('SELECT 1 FROM pbx_systems WHERE id = ?').get(pbxId);
        if (!exists) return;
        const rawInsert = db
          .prepare(
            `INSERT INTO raw_smdr_records (
              pbx_id, received_at, source_type, raw_text, record_length, parse_status, correlation_status
            ) VALUES (?, ?, 'tcp', ?, ?, 'quarantined', 'pending')`
          )
          .run(pbxId, nowIso, truncated, cleaned.length);
        const rawId = Number(rawInsert.lastInsertRowid);

        db.prepare(
          `INSERT INTO smdr_parse_errors (
            raw_record_id, pbx_id, error_code, error_message, raw_text, record_length
          ) VALUES (?, ?, ?, ?, ?, ?)`
        ).run(rawId, pbxId, errorCode, msg, truncated, cleaned.length);

        db.prepare(
          'INSERT INTO pbx_connection_events (pbx_id, event_type, message) VALUES (?, ?, ?)'
        ).run(pbxId, errorCode === 'FRAME_OVERFLOW' ? 'frame_overflow' : 'incomplete_frame', msg);

        db.prepare('UPDATE pbx_systems SET error_count = error_count + 1 WHERE id = ?').run(pbxId);
      })();
    } catch (err) {
      console.error(`[SMDR Collector PBX #${pbxId}] Failed to record frame diagnostic:`, err);
    }
  }

  startAll(): void {
    if (!db.open || isDatabaseRestoreInProgress()) return;
    // Recover any interrupted pending/failed raw SMDR records cleanly on boot
    try {
      replayPendingRawRecords();
    } catch (err) {
      console.error('[SMDR Collector] Pending raw replay failed on boot:', err);
    }

    const controllers = db
      .prepare('SELECT id, name, ip_address, smdr_port, collection_enabled, initial_reconnect_sec, max_reconnect_sec FROM pbx_systems')
      .all() as PbxRow[];

    for (const pbx of controllers) {
      if (pbx.collection_enabled) {
        this.connectController(pbx.id);
      } else {
        db.prepare("UPDATE pbx_systems SET status = 'disabled' WHERE id = ?").run(pbx.id);
      }
    }
  }

  stopAll(): void {
    for (const [pbxId] of this.connections) {
      this.disconnectController(pbxId);
    }
  }

  disconnectController(pbxId: number): void {
    const conn = this.connections.get(pbxId);
    if (!conn) return;
    conn.stopped = true;
    this.recordFrameDiagnosticAndClear(pbxId, conn, 'INCOMPLETE_FRAME_ON_DISCONNECT', 'stopped by collector');
    if (conn.timer) {
      clearTimeout(conn.timer);
      conn.timer = null;
    }
    if (conn.socket) {
      conn.socket.removeAllListeners();
      conn.socket.on('error', () => {});
      conn.socket.destroy();
      conn.socket = null;
    }
    this.connections.delete(pbxId);
    if (db.open && !isDatabaseRestoreInProgress()) {
      try {
        db.prepare("UPDATE pbx_systems SET status = 'disconnected' WHERE id = ?").run(pbxId);
      } catch {
        // Ignore if controller row was deleted concurrently
      }
    }
  }

  connectController(pbxId: number): void {
    this.disconnectController(pbxId);
    if (!db.open || isDatabaseRestoreInProgress()) return;
    const pbx = db
      .prepare(
        'SELECT id, name, ip_address, smdr_port, collection_enabled, initial_reconnect_sec, max_reconnect_sec FROM pbx_systems WHERE id = ?'
      )
      .get(pbxId) as PbxRow | undefined;
    if (!pbx || !pbx.collection_enabled) return;

    const state: ActiveConnection = {
      socket: null,
      buffer: '',
      pendingTrailingCr: false,
      attempt: 0,
      timer: null,
      stopped: false,
    };
    this.connections.set(pbxId, state);

    const openSocket = () => {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (state.stopped || !db.open || isDatabaseRestoreInProgress()) return;
      const latest = db
        .prepare('SELECT ip_address, smdr_port, collection_enabled, initial_reconnect_sec, max_reconnect_sec FROM pbx_systems WHERE id = ?')
        .get(pbxId) as PbxRow | undefined;
      if (!latest || !latest.collection_enabled) {
        this.disconnectController(pbxId);
        return;
      }

      if (state.socket) {
        state.socket.removeAllListeners();
        state.socket.on('error', () => {});
        state.socket.destroy();
        state.socket = null;
      }

      const socket = new net.Socket();
      socket.setKeepAlive(true, 30000);
      state.socket = socket;
      state.buffer = '';
      state.pendingTrailingCr = false;
      let reconnectScheduled = false;

      socket.on('connect', () => {
        if (state.stopped || !db.open || isDatabaseRestoreInProgress()) {
          socket.destroy();
          return;
        }
        state.attempt = 0;
        const now = new Date().toISOString();
        try {
          const exists = db.prepare('SELECT 1 FROM pbx_systems WHERE id = ?').get(pbxId);
          if (!exists) {
            socket.destroy();
            return;
          }
          db.prepare("UPDATE pbx_systems SET status = 'connected', last_connected_at = ? WHERE id = ?").run(
            now,
            pbxId
          );
          db.prepare(
            'INSERT INTO pbx_connection_events (pbx_id, event_type, message) VALUES (?, ?, ?)'
          ).run(pbxId, 'connected', `TCP stream established to ${latest.ip_address}:${latest.smdr_port}`);
        } catch (err) {
          console.error(`[SMDR Collector PBX #${pbxId}] Failed to record connect event:`, err);
        }
      });

      socket.on('data', (chunk: Buffer) => {
        if (state.stopped || !db.open || isDatabaseRestoreInProgress()) return;
        const framed = splitSmdrStreamChunk(
          state.buffer,
          state.pendingTrailingCr,
          chunk.toString('latin1')
        );
        state.buffer = framed.buffer;
        state.pendingTrailingCr = framed.pendingTrailingCr;
        const lines = framed.lines;

        for (const line of lines) {
          if (Buffer.byteLength(line, 'latin1') > MAX_FRAME_BUFFER_BYTES) {
            const overflowState: ActiveConnection = { ...state, buffer: line, pendingTrailingCr: false };
            this.recordFrameDiagnosticAndClear(pbxId, overflowState, 'FRAME_OVERFLOW', 'streaming line');
            continue;
          }
          if (line.length === 0 || cleanTelnetAndLineEndings(line).length === 0) continue;
          try {
            ingestRawSmdrLine(pbxId, line, 'tcp');
          } catch (err) {
            console.error(`[SMDR Collector PBX #${pbxId}] Ingest error:`, err);
          }
        }

        if (Buffer.byteLength(state.buffer, 'latin1') > MAX_FRAME_BUFFER_BYTES) {
          this.recordFrameDiagnosticAndClear(pbxId, state, 'FRAME_OVERFLOW', 'unterminated TCP frame');
          socket.destroy();
        }
      });

      const scheduleReconnect = (reason: string) => {
        this.recordFrameDiagnosticAndClear(pbxId, state, 'INCOMPLETE_FRAME_ON_DISCONNECT', reason);
        if (reconnectScheduled || state.stopped || !db.open || isDatabaseRestoreInProgress()) return;
        reconnectScheduled = true;
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        try {
          const exists = db.prepare('SELECT 1 FROM pbx_systems WHERE id = ?').get(pbxId);
          if (!exists) {
            state.stopped = true;
            this.connections.delete(pbxId);
            return;
          }
          db.prepare("UPDATE pbx_systems SET status = 'disconnected' WHERE id = ?").run(pbxId);
          db.prepare(
            'INSERT INTO pbx_connection_events (pbx_id, event_type, message) VALUES (?, ?, ?)'
          ).run(pbxId, 'disconnected', reason);
        } catch (err) {
          console.error(`[SMDR Collector PBX #${pbxId}] Failed to record disconnect event:`, err);
        }

        const initialSec = Math.max(
          1,
          Number.isFinite(latest.initial_reconnect_sec) ? latest.initial_reconnect_sec : 5
        );
        const maxSec = Math.max(
          initialSec,
          Number.isFinite(latest.max_reconnect_sec) ? latest.max_reconnect_sec : 60
        );
        const baseDelay = Math.min(maxSec, initialSec * Math.pow(2, state.attempt));
        const jitter = Math.random() * 1.5;
        state.attempt = Math.min(state.attempt + 1, 6);
        state.timer = setTimeout(openSocket, (baseDelay + jitter) * 1000);
        state.timer.unref?.();
      };

      socket.on('error', (err) => {
        socket.destroy();
        scheduleReconnect(`Socket error: ${err.message}`);
      });

      socket.on('close', () => {
        scheduleReconnect('Remote MiVB SMDR TCP socket closed.');
      });

      try {
        socket.connect(latest.smdr_port, latest.ip_address);
      } catch (err) {
        socket.destroy();
        scheduleReconnect(`Connect failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    openSocket();
  }
}

export const smdrCollector = new SmdrCollectorManager();
