import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { logAudit } from './auth.ts';
import { ARCHIVES_DIR, BACKUPS_DIR, db, isDatabaseRestoreInProgress } from './db.ts';
import { deriveCallLocalBusinessDate } from './periodLocks.ts';

export interface DataRetentionPolicy {
  enabled: boolean;
  rawRecordsDays: number;
  callRecordsDays: number;
  eventsAndAlertsDays: number;
  auditLogsDays: number;
  backupRetentionCount: number;
  archiveBeforePurge: boolean;
  lastRunAt: string | null;
  lastRunSummary: string | null;
}

export interface DataRetentionPreview {
  checkedAt: string;
  policy: DataRetentionPolicy;
  counts: {
    rawRecords: number;
    callLegs: number;
    callRecords: number;
    callCharges: number;
    skippedOpenPeriodCalls: number;
    protectedUnperiodizedCalls: number;
    protectedPendingOrQuarantinedRaw: number;
    protectedOpenOrUnperiodizedRaw: number;
    parseErrors: number;
    pbxEvents: number;
    acknowledgedAlerts: number;
    auditLogs: number;
    backupsToPrune: number;
  };
  totalDatabaseRows: number;
}

export interface DataRetentionRunResult {
  executedAt: string;
  archiveFileName: string | null;
  archiveSizeBytes: number;
  purged: {
    rawRecords: number;
    callLegs: number;
    callRecords: number;
    callCharges: number;
    parseErrors: number;
    pbxEvents: number;
    acknowledgedAlerts: number;
    auditLogs: number;
    backupsPruned: number;
  };
  skippedOpenPeriodCalls: number;
  protectedUnperiodizedCalls: number;
  summary: string;
}

const SETTINGS_KEY = 'data_retention_policy';

export const DEFAULT_DATA_RETENTION_POLICY: DataRetentionPolicy = {
  enabled: false,
  rawRecordsDays: 90,
  callRecordsDays: 0,
  eventsAndAlertsDays: 180,
  auditLogsDays: 0,
  backupRetentionCount: 14,
  archiveBeforePurge: true,
  lastRunAt: null,
  lastRunSummary: null,
};

function clampDays(value: unknown, fallback: number, minNonZero: number, max = 3650): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.trunc(num);
  if (rounded <= 0) return 0;
  return Math.max(minNonZero, Math.min(max, rounded));
}

function clampBackupCount(value: unknown, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.trunc(num);
  if (rounded <= 0) return 0;
  return Math.max(3, Math.min(365, rounded));
}

export function normalizeRetentionPolicy(
  input: Partial<DataRetentionPolicy> | null | undefined,
  base: DataRetentionPolicy = DEFAULT_DATA_RETENTION_POLICY
): DataRetentionPolicy {
  const src = input ?? {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    rawRecordsDays: clampDays(src.rawRecordsDays, base.rawRecordsDays, 7),
    callRecordsDays: clampDays(src.callRecordsDays, base.callRecordsDays, 30),
    eventsAndAlertsDays: clampDays(src.eventsAndAlertsDays, base.eventsAndAlertsDays, 7),
    auditLogsDays: clampDays(src.auditLogsDays, base.auditLogsDays, 90),
    backupRetentionCount: clampBackupCount(src.backupRetentionCount, base.backupRetentionCount),
    archiveBeforePurge:
      typeof src.archiveBeforePurge === 'boolean' ? src.archiveBeforePurge : base.archiveBeforePurge,
    lastRunAt: typeof src.lastRunAt === 'string' || src.lastRunAt === null ? src.lastRunAt : base.lastRunAt,
    lastRunSummary:
      typeof src.lastRunSummary === 'string' || src.lastRunSummary === null
        ? src.lastRunSummary
        : base.lastRunSummary,
  };
}

export function getDataRetentionPolicy(): DataRetentionPolicy {
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(SETTINGS_KEY) as
      | { value: string }
      | undefined;
    if (!row?.value) return { ...DEFAULT_DATA_RETENTION_POLICY };
    const parsed = JSON.parse(row.value) as Partial<DataRetentionPolicy>;
    return normalizeRetentionPolicy(parsed, DEFAULT_DATA_RETENTION_POLICY);
  } catch {
    return { ...DEFAULT_DATA_RETENTION_POLICY };
  }
}

export function saveDataRetentionPolicy(patch: Partial<DataRetentionPolicy>): DataRetentionPolicy {
  const current = getDataRetentionPolicy();
  const next = normalizeRetentionPolicy(patch, current);
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(
    SETTINGS_KEY,
    JSON.stringify(next)
  );
  return next;
}

export function listArchiveFiles(): Array<{ fileName: string; sizeBytes: number; createdAt: string }> {
  if (!fs.existsSync(ARCHIVES_DIR)) return [];
  let realArchivesDir: string;
  try {
    realArchivesDir = fs.realpathSync(ARCHIVES_DIR);
  } catch {
    return [];
  }
  return fs
    .readdirSync(ARCHIVES_DIR)
    .filter((f) => f.endsWith('.json.gz') || f.endsWith('.json'))
    .map((fileName) => {
      const fullPath = path.resolve(ARCHIVES_DIR, fileName);
      if (!fullPath.startsWith(ARCHIVES_DIR + path.sep)) return null;
      try {
        const lst = fs.lstatSync(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return null;
        const realPath = fs.realpathSync(fullPath);
        if (!realPath.startsWith(realArchivesDir + path.sep)) return null;
        return {
          fileName,
          sizeBytes: lst.size,
          createdAt: lst.mtime.toISOString(),
        };
      } catch {
        return null;
      }
    })
    .filter((x): x is { fileName: string; sizeBytes: number; createdAt: string } => x !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function listBackupsToPrune(retainCount: number): string[] {
  if (retainCount <= 0 || !fs.existsSync(BACKUPS_DIR)) return [];
  let realBackupsDir: string;
  try {
    realBackupsDir = fs.realpathSync(BACKUPS_DIR);
  } catch {
    return [];
  }
  const files = fs
    .readdirSync(BACKUPS_DIR)
    .filter((f) => f.endsWith('.db'))
    .map((fileName) => {
      const fullPath = path.resolve(BACKUPS_DIR, fileName);
      if (!fullPath.startsWith(BACKUPS_DIR + path.sep)) return null;
      try {
        const lst = fs.lstatSync(fullPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return null;
        const realPath = fs.realpathSync(fullPath);
        if (!realPath.startsWith(realBackupsDir + path.sep)) return null;
        return { fileName, fullPath: realPath, mtimeMs: lst.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { fileName: string; fullPath: string; mtimeMs: number } => x !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.fileName.localeCompare(a.fileName));

  if (files.length <= retainCount) return [];
  return files.slice(retainCount).map((f) => f.fullPath);
}

function cutoffSqlTimestamp(days: number, now = Date.now()): string {
  const dt = new Date(now - days * 86_400_000);
  return dt.toISOString().replace('T', ' ').slice(0, 19);
}

const SQLITE_CHUNK_SIZE = 400;

function countByForeignColumn(table: string, column: string, fkIds: number[]): number {
  if (fkIds.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < fkIds.length; i += SQLITE_CHUNK_SIZE) {
    const chunk = fkIds.slice(i, i + SQLITE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const row = db
      .prepare(`SELECT COUNT(*) as c FROM ${table} WHERE ${column} IN (${placeholders})`)
      .get(...chunk) as { c: number };
    count += row.c;
  }
  return count;
}

function selectByForeignColumnIds(
  table: string,
  column: string,
  fkIds: number[],
  extraWhere = ''
): number[] {
  if (fkIds.length === 0) return [];
  const ids: number[] = [];
  for (let i = 0; i < fkIds.length; i += SQLITE_CHUNK_SIZE) {
    const chunk = fkIds.slice(i, i + SQLITE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const sql = `SELECT id FROM ${table} WHERE ${column} IN (${placeholders})${extraWhere ? ` AND ${extraWhere}` : ''}`;
    const rows = db.prepare(sql).all(...chunk) as Array<{ id: number }>;
    for (const r of rows) ids.push(r.id);
  }
  return ids;
}

interface EligibleRetentionIds {
  rawRecordIds: number[];
  callLegCount: number;
  logicalCallIds: number[];
  callChargeCount: number;
  skippedOpenPeriodCalls: number;
  protectedUnperiodizedCalls: number;
  protectedPendingOrQuarantinedRaw: number;
  protectedOpenOrUnperiodizedRaw: number;
  parseErrorIds: number[];
  pbxEventIds: number[];
  acknowledgedAlertIds: number[];
  auditLogIds: number[];
  backupsToPrune: string[];
}

function getEffectiveLocalDate(pbxId: number, startedAt: string, storedLocalDate: string | null): string {
  return deriveCallLocalBusinessDate(pbxId, startedAt, storedLocalDate?.trim() || null);
}

function isDateInPeriods(localDate: string, periods: Array<{ start_date: string; end_date: string }>): boolean {
  for (const period of periods) {
    if (localDate >= period.start_date && localDate <= period.end_date) {
      return true;
    }
  }
  return false;
}

function collectEligibleIds(policy: DataRetentionPolicy, now = Date.now()): EligibleRetentionIds {
  let logicalCallIds: number[] = [];
  let callChargeCount = 0;
  let skippedOpenPeriodCalls = 0;
  let protectedUnperiodizedCalls = 0;

  const openPeriods =
    policy.callRecordsDays > 0 || policy.rawRecordsDays > 0
      ? (db
          .prepare("SELECT id, start_date, end_date FROM billing_periods WHERE status = 'open'")
          .all() as Array<{ id: number; start_date: string; end_date: string }>)
      : [];
  const openPeriodIds = new Set(openPeriods.map((p) => p.id));

  if (policy.callRecordsDays > 0) {
    const cutoff = cutoffSqlTimestamp(policy.callRecordsDays, now);
    // Positive closed-period eligibility: call MUST belong to a closed/locked billing period
    // and MUST NOT belong to or overlap any open billing period in the controller's local timezone.
    const agedCallStmt = db.prepare(
      `SELECT lc.id,
              lc.pbx_id,
              lc.started_at,
              lc.local_business_date,
              lc.billing_period_id,
              bp.status as period_status
       FROM logical_calls lc
       LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
       WHERE substr(replace(lc.started_at, 'T', ' '), 1, 19) < ?`
    );

    for (const row of agedCallStmt.iterate(cutoff) as IterableIterator<{
      id: number;
      pbx_id: number;
      started_at: string;
      local_business_date: string | null;
      billing_period_id: number | null;
      period_status: string | null;
    }>) {
      const linkedOpen = row.billing_period_id !== null && openPeriodIds.has(row.billing_period_id);
      const overlapsOpenByDate =
        !linkedOpen &&
        openPeriods.length > 0 &&
        isDateInPeriods(getEffectiveLocalDate(row.pbx_id, row.started_at, row.local_business_date), openPeriods);

      if (linkedOpen || overlapsOpenByDate) {
        skippedOpenPeriodCalls++;
        continue;
      }

      if (row.billing_period_id === null) {
        protectedUnperiodizedCalls++;
        continue;
      }

      if (row.period_status === 'closed' || row.period_status === 'locked') {
        logicalCallIds.push(row.id);
      }
    }

    callChargeCount = countByForeignColumn('call_charges', 'logical_call_id', logicalCallIds);
  }

  const eligibleCallIdSet = new Set(logicalCallIds);

  let rawRecordIds: number[] = [];
  let callLegCount = 0;
  let protectedPendingOrQuarantinedRaw = 0;
  let protectedOpenOrUnperiodizedRaw = 0;

  if (policy.rawRecordsDays > 0) {
    const cutoff = cutoffSqlTimestamp(policy.rawRecordsDays, now);
    const agedRaw = db
      .prepare(
        `SELECT r.id,
                r.parse_status,
                COALESCE(r.correlation_status, 'correlated') as correlation_status,
                EXISTS (
                  SELECT 1 FROM smdr_parse_errors spe
                  WHERE spe.raw_record_id = r.id AND spe.resolved = 0
                ) as has_unresolved_error
         FROM raw_smdr_records r
         WHERE substr(replace(r.received_at, 'T', ' '), 1, 19) < ?`
      )
      .all(cutoff) as Array<{
      id: number;
      parse_status: string;
      correlation_status: string;
      has_unresolved_error: number;
    }>;

    // Fetch legs linked to aged raw rows in one batch map for call-period protection
    const agedRawIds = agedRaw.map((r) => r.id);
    const legsByRawId = new Map<
      number,
      Array<{ logical_call_id: number | null; billing_period_id: number | null; period_status: string | null; overlaps_open: number }>
    >();

    for (let i = 0; i < agedRawIds.length; i += SQLITE_CHUNK_SIZE) {
      const chunk = agedRawIds.slice(i, i + SQLITE_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const legRows = db
        .prepare(
          `SELECT cl.raw_record_id,
                  cl.logical_call_id,
                  lc.pbx_id,
                  lc.started_at,
                  lc.local_business_date,
                  lc.billing_period_id,
                  bp.status as period_status
           FROM call_legs cl
           LEFT JOIN logical_calls lc ON lc.id = cl.logical_call_id
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE cl.raw_record_id IN (${placeholders})`
        )
        .all(...chunk) as Array<{
        raw_record_id: number;
        logical_call_id: number | null;
        pbx_id: number | null;
        started_at: string | null;
        local_business_date: string | null;
        billing_period_id: number | null;
        period_status: string | null;
      }>;
      for (const leg of legRows) {
        const overlapsOpen =
          leg.logical_call_id !== null &&
          leg.pbx_id !== null &&
          leg.started_at !== null &&
          openPeriods.length > 0 &&
          isDateInPeriods(getEffectiveLocalDate(leg.pbx_id, leg.started_at, leg.local_business_date), openPeriods)
            ? 1
            : 0;
        const list = legsByRawId.get(leg.raw_record_id) ?? [];
        list.push({
          logical_call_id: leg.logical_call_id,
          billing_period_id: leg.billing_period_id,
          period_status: leg.period_status,
          overlaps_open: overlapsOpen,
        });
        legsByRawId.set(leg.raw_record_id, list);
      }
    }

    for (const r of agedRaw) {
      if (
        r.parse_status !== 'parsed' ||
        r.correlation_status !== 'correlated' ||
        r.has_unresolved_error === 1
      ) {
        protectedPendingOrQuarantinedRaw++;
        continue;
      }

      const linkedLegs = legsByRawId.get(r.id) ?? [];
      let requiresSurvivingCall = false;
      for (const leg of linkedLegs) {
        if (leg.logical_call_id === null) continue;
        if (policy.callRecordsDays > 0) {
          // If call purging is enabled, protect raw evidence for ANY call that is NOT itself eligible for purge
          if (!eligibleCallIdSet.has(leg.logical_call_id)) {
            requiresSurvivingCall = true;
            break;
          }
        } else {
          // If call purging is disabled, protect raw evidence needed by open or unperiodized calls
          if (
            leg.billing_period_id === null ||
            leg.period_status === 'open' ||
            leg.overlaps_open === 1
          ) {
            requiresSurvivingCall = true;
            break;
          }
        }
      }

      if (requiresSurvivingCall) {
        protectedOpenOrUnperiodizedRaw++;
        continue;
      }

      rawRecordIds.push(r.id);
    }

    callLegCount = countByForeignColumn('call_legs', 'raw_record_id', rawRecordIds);
  }

  const parseErrorIdSet = new Set<number>();
  if (rawRecordIds.length > 0) {
    // Deleting raw_smdr_records cascades ON DELETE CASCADE to resolved smdr_parse_errors;
    // include them explicitly so preview === archive === actual purge count.
    const cascadedErrIds = selectByForeignColumnIds(
      'smdr_parse_errors',
      'raw_record_id',
      rawRecordIds,
      'resolved = 1'
    );
    for (const id of cascadedErrIds) parseErrorIdSet.add(id);
  }

  let pbxEventIds: number[] = [];
  let acknowledgedAlertIds: number[] = [];
  if (policy.eventsAndAlertsDays > 0) {
    const cutoff = cutoffSqlTimestamp(policy.eventsAndAlertsDays, now);
    const agedResolvedErrIds = (
      db
        .prepare(
          "SELECT id FROM smdr_parse_errors WHERE resolved = 1 AND substr(replace(COALESCE(resolved_at, created_at), 'T', ' '), 1, 19) < ?"
        )
        .all(cutoff) as Array<{ id: number }>
    ).map((r) => r.id);
    for (const id of agedResolvedErrIds) parseErrorIdSet.add(id);

    pbxEventIds = (
      db
        .prepare("SELECT id FROM pbx_connection_events WHERE substr(replace(occurred_at, 'T', ' '), 1, 19) < ?")
        .all(cutoff) as Array<{ id: number }>
    ).map((r) => r.id);

    acknowledgedAlertIds = (
      db
        .prepare(
          "SELECT id FROM alert_events WHERE acknowledged = 1 AND substr(replace(COALESCE(acknowledged_at, created_at), 'T', ' '), 1, 19) < ?"
        )
        .all(cutoff) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  let auditLogIds: number[] = [];
  if (policy.auditLogsDays > 0) {
    const cutoff = cutoffSqlTimestamp(policy.auditLogsDays, now);
    auditLogIds = (
      db
        .prepare("SELECT id FROM audit_logs WHERE substr(replace(created_at, 'T', ' '), 1, 19) < ?")
        .all(cutoff) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  const parseErrorIds = Array.from(parseErrorIdSet).sort((a, b) => a - b);
  const backupsToPrune = listBackupsToPrune(policy.backupRetentionCount);

  return {
    rawRecordIds,
    callLegCount,
    logicalCallIds,
    callChargeCount,
    skippedOpenPeriodCalls,
    protectedUnperiodizedCalls,
    protectedPendingOrQuarantinedRaw,
    protectedOpenOrUnperiodizedRaw,
    parseErrorIds,
    pbxEventIds,
    acknowledgedAlertIds,
    auditLogIds,
    backupsToPrune,
  };
}

export function previewDataRetention(
  policyOverride?: Partial<DataRetentionPolicy>,
  now = Date.now()
): DataRetentionPreview {
  const base = getDataRetentionPolicy();
  const policy = policyOverride ? normalizeRetentionPolicy(policyOverride, base) : base;
  const eligible = collectEligibleIds(policy, now);
  const totalDatabaseRows =
    eligible.rawRecordIds.length +
    eligible.callLegCount +
    eligible.logicalCallIds.length +
    eligible.callChargeCount +
    eligible.parseErrorIds.length +
    eligible.pbxEventIds.length +
    eligible.acknowledgedAlertIds.length +
    eligible.auditLogIds.length;

  return {
    checkedAt: new Date(now).toISOString(),
    policy,
    counts: {
      rawRecords: eligible.rawRecordIds.length,
      callLegs: eligible.callLegCount,
      callRecords: eligible.logicalCallIds.length,
      callCharges: eligible.callChargeCount,
      skippedOpenPeriodCalls: eligible.skippedOpenPeriodCalls,
      protectedUnperiodizedCalls: eligible.protectedUnperiodizedCalls,
      protectedPendingOrQuarantinedRaw: eligible.protectedPendingOrQuarantinedRaw,
      protectedOpenOrUnperiodizedRaw: eligible.protectedOpenOrUnperiodizedRaw,
      parseErrors: eligible.parseErrorIds.length,
      pbxEvents: eligible.pbxEventIds.length,
      acknowledgedAlerts: eligible.acknowledgedAlertIds.length,
      auditLogs: eligible.auditLogIds.length,
      backupsToPrune: eligible.backupsToPrune.length,
    },
    totalDatabaseRows,
  };
}

function selectRowsByIds(table: string, ids: number[]): unknown[] {
  if (ids.length === 0) return [];
  const rows: unknown[] = [];
  for (let i = 0; i < ids.length; i += SQLITE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQLITE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    rows.push(...db.prepare(`SELECT * FROM ${table} WHERE id IN (${placeholders})`).all(...chunk));
  }
  return rows;
}

function selectByForeignColumn(table: string, column: string, fkIds: number[]): unknown[] {
  if (fkIds.length === 0) return [];
  const rows: unknown[] = [];
  for (let i = 0; i < fkIds.length; i += SQLITE_CHUNK_SIZE) {
    const chunk = fkIds.slice(i, i + SQLITE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    rows.push(...db.prepare(`SELECT * FROM ${table} WHERE ${column} IN (${placeholders})`).all(...chunk));
  }
  return rows;
}

function deleteRowsByIds(table: string, ids: number[]): number {
  if (ids.length === 0) return 0;
  let totalChanges = 0;
  for (let i = 0; i < ids.length; i += SQLITE_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + SQLITE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const res = db.prepare(`DELETE FROM ${table} WHERE id IN (${placeholders})`).run(...chunk);
    totalChanges += res.changes;
  }
  return totalChanges;
}

function verifySameIdSet(expectedIds: number[], actualRows: Array<{ id?: number }> | undefined, label: string): void {
  const rows = actualRows ?? [];
  if (rows.length !== expectedIds.length) {
    throw new Error(`Archive verification failed for ${label}: expected ${expectedIds.length} rows, found ${rows.length}.`);
  }
  const actualSet = new Set(rows.map((r) => Number(r.id)));
  for (const id of expectedIds) {
    if (!actualSet.has(id)) {
      throw new Error(`Archive verification failed for ${label}: missing ID ${id}.`);
    }
  }
}

let retentionRunInProgress = false;

export function isRetentionInProgress(): boolean {
  return retentionRunInProgress;
}

export function runDataRetention(options?: {
  triggeredBy?: string;
  policyOverride?: Partial<DataRetentionPolicy>;
  now?: number;
}): DataRetentionRunResult {
  if (isDatabaseRestoreInProgress()) {
    throw new Error('A database restore is in progress. Please wait before running data retention.');
  }
  if (retentionRunInProgress) {
    throw new Error('A data retention and archival job is already running.');
  }
  retentionRunInProgress = true;
  try {
    const now = options?.now ?? Date.now();
    const executedAt = new Date(now).toISOString();
    const actor = options?.triggeredBy || 'scheduler';
    const currentPolicy = getDataRetentionPolicy();
    const policy = options?.policyOverride
      ? normalizeRetentionPolicy(options.policyOverride, currentPolicy)
      : currentPolicy;

    const eligible = collectEligibleIds(policy, now);
    const totalRows =
      eligible.rawRecordIds.length +
      eligible.logicalCallIds.length +
      eligible.parseErrorIds.length +
      eligible.pbxEventIds.length +
      eligible.acknowledgedAlertIds.length +
      eligible.auditLogIds.length;

    let archiveFileName: string | null = null;
    let archiveDestPath: string | null = null;
    let archiveSizeBytes = 0;

    if (policy.archiveBeforePurge && totalRows > 0) {
      fs.mkdirSync(ARCHIVES_DIR, { recursive: true });
      const stamp = executedAt.replace(/[:.]/g, '-');
      const uniqueSuffix = crypto.randomBytes(3).toString('hex');
      archiveFileName = `smdr-archive-${stamp}-${uniqueSuffix}.json.gz`;
      const destPath = path.resolve(ARCHIVES_DIR, archiveFileName);
      if (!destPath.startsWith(ARCHIVES_DIR + path.sep)) {
        throw new Error('Invalid archive destination path');
      }

      const callLegs = selectByForeignColumn('call_legs', 'raw_record_id', eligible.rawRecordIds);
      const callCharges = selectByForeignColumn('call_charges', 'logical_call_id', eligible.logicalCallIds);

      const archiveDoc = {
        format: 'smdr-insight-archive-v1',
        archivedAt: executedAt,
        triggeredBy: actor,
        policy,
        counts: {
          rawRecords: eligible.rawRecordIds.length,
          callLegs: callLegs.length,
          callRecords: eligible.logicalCallIds.length,
          callCharges: callCharges.length,
          parseErrors: eligible.parseErrorIds.length,
          pbxEvents: eligible.pbxEventIds.length,
          acknowledgedAlerts: eligible.acknowledgedAlertIds.length,
          auditLogs: eligible.auditLogIds.length,
        },
        tables: {
          raw_smdr_records: selectRowsByIds('raw_smdr_records', eligible.rawRecordIds),
          call_legs: callLegs,
          logical_calls: selectRowsByIds('logical_calls', eligible.logicalCallIds),
          call_charges: callCharges,
          smdr_parse_errors: selectRowsByIds('smdr_parse_errors', eligible.parseErrorIds),
          pbx_connection_events: selectRowsByIds('pbx_connection_events', eligible.pbxEventIds),
          alert_events: selectRowsByIds('alert_events', eligible.acknowledgedAlertIds),
          audit_logs: selectRowsByIds('audit_logs', eligible.auditLogIds),
        },
      };

      const gzBuffer = zlib.gzipSync(Buffer.from(JSON.stringify(archiveDoc), 'utf8'));
      const tmpPath = `${destPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      let published = false;
      try {
        fs.writeFileSync(tmpPath, gzBuffer, { flag: 'wx' });
        // Decompress and reconcile keys BEFORE publishing and BEFORE deleting database rows
        const verifiedDoc = JSON.parse(zlib.gunzipSync(fs.readFileSync(tmpPath)).toString('utf8')) as {
          format?: string;
          tables?: {
            raw_smdr_records?: Array<{ id?: number }>;
            logical_calls?: Array<{ id?: number }>;
            smdr_parse_errors?: Array<{ id?: number }>;
            pbx_connection_events?: Array<{ id?: number }>;
            alert_events?: Array<{ id?: number }>;
            audit_logs?: Array<{ id?: number }>;
          };
        };
        if (verifiedDoc.format !== 'smdr-insight-archive-v1') {
          throw new Error('Archive verification failed: unexpected archive format.');
        }
        verifySameIdSet(eligible.rawRecordIds, verifiedDoc.tables?.raw_smdr_records, 'raw_smdr_records');
        verifySameIdSet(eligible.logicalCallIds, verifiedDoc.tables?.logical_calls, 'logical_calls');
        verifySameIdSet(eligible.parseErrorIds, verifiedDoc.tables?.smdr_parse_errors, 'smdr_parse_errors');
        verifySameIdSet(eligible.pbxEventIds, verifiedDoc.tables?.pbx_connection_events, 'pbx_connection_events');
        verifySameIdSet(eligible.acknowledgedAlertIds, verifiedDoc.tables?.alert_events, 'alert_events');
        verifySameIdSet(eligible.auditLogIds, verifiedDoc.tables?.audit_logs, 'audit_logs');

        fs.linkSync(tmpPath, destPath);
        published = true;
        archiveDestPath = destPath;
        archiveSizeBytes = fs.statSync(destPath).size;
        if (archiveSizeBytes === 0) {
          throw new Error('Archive file verification failed (empty output).');
        }
      } catch (err) {
        if (published) {
          try {
            fs.rmSync(destPath, { force: true });
          } catch {
            // Ignore dest cleanup error
          }
          archiveDestPath = null;
        }
        throw err;
      } finally {
        try {
          if (fs.existsSync(tmpPath)) {
            fs.rmSync(tmpPath, { force: true });
          }
        } catch {
          // Ignore temp cleanup error
        }
      }
    }

    let purgedRaw = 0;
    let purgedCalls = 0;
    let purgedErrors = 0;
    let purgedPbxEvents = 0;
    let purgedAlerts = 0;
    let purgedAudits = 0;

    if (totalRows > 0) {
      try {
        db.transaction(() => {
          // Re-check eligibility inside the deletion transaction so concurrent state changes never cause unsafe deletion
          const rechecked = collectEligibleIds(policy, now);
          const reRaw = new Set(rechecked.rawRecordIds);
          const reCalls = new Set(rechecked.logicalCallIds);
          const reErr = new Set(rechecked.parseErrorIds);
          const rePbxEvents = new Set(rechecked.pbxEventIds);
          const reAlerts = new Set(rechecked.acknowledgedAlertIds);
          const reAudits = new Set(rechecked.auditLogIds);

          for (const id of eligible.rawRecordIds) {
            if (!reRaw.has(id)) {
              throw new Error(`Retention eligibility changed before deletion for raw_smdr_records#${id}; aborting purge.`);
            }
          }
          for (const id of eligible.logicalCallIds) {
            if (!reCalls.has(id)) {
              throw new Error(`Retention eligibility changed before deletion for logical_calls#${id}; aborting purge.`);
            }
          }
          for (const id of eligible.parseErrorIds) {
            if (!reErr.has(id)) {
              throw new Error(`Retention eligibility changed before deletion for smdr_parse_errors#${id}; aborting purge.`);
            }
          }
          for (const id of eligible.pbxEventIds) {
            if (!rePbxEvents.has(id)) {
              throw new Error(`Retention eligibility changed before deletion for pbx_connection_events#${id}; aborting purge.`);
            }
          }
          for (const id of eligible.acknowledgedAlertIds) {
            if (!reAlerts.has(id)) {
              throw new Error(`Retention eligibility changed before deletion for alert_events#${id}; aborting purge.`);
            }
          }
          for (const id of eligible.auditLogIds) {
            if (!reAudits.has(id)) {
              throw new Error(`Retention eligibility changed before deletion for audit_logs#${id}; aborting purge.`);
            }
          }

          purgedErrors = deleteRowsByIds('smdr_parse_errors', eligible.parseErrorIds);
          purgedPbxEvents = deleteRowsByIds('pbx_connection_events', eligible.pbxEventIds);
          purgedAlerts = deleteRowsByIds('alert_events', eligible.acknowledgedAlertIds);
          purgedRaw = deleteRowsByIds('raw_smdr_records', eligible.rawRecordIds);
          purgedCalls = deleteRowsByIds('logical_calls', eligible.logicalCallIds);
          purgedAudits = deleteRowsByIds('audit_logs', eligible.auditLogIds);
        })();
      } catch (err) {
        if (archiveDestPath) {
          try {
            fs.rmSync(archiveDestPath, { force: true });
          } catch {
            // Ignore archive cleanup error
          }
        }
        throw err;
      }
    }

    let backupsPruned = 0;
    let realBackupsDir: string | null = null;
    try {
      realBackupsDir = fs.realpathSync(BACKUPS_DIR);
    } catch {
      realBackupsDir = null;
    }
    for (const backupPath of eligible.backupsToPrune) {
      if (!realBackupsDir) break;
      const resolved = path.resolve(backupPath);
      if (!resolved.startsWith(realBackupsDir + path.sep) && !resolved.startsWith(BACKUPS_DIR + path.sep)) continue;
      try {
        const lst = fs.lstatSync(resolved);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const realTarget = fs.realpathSync(resolved);
        if (!realTarget.startsWith(realBackupsDir + path.sep)) continue;
        fs.rmSync(realTarget, { force: true });
        backupsPruned++;
      } catch {
        // Skip unreadable or concurrently removed backup file
      }
    }

    const summary =
      totalRows === 0 && backupsPruned === 0
        ? 'No eligible records or excess backups met the retention cutoff.'
        : `Purged ${purgedRaw} raw SMDR, ${eligible.callLegCount} legs, ${purgedCalls} calls, ${eligible.callChargeCount} charges, ${purgedErrors} errors, ${purgedPbxEvents} events, ${purgedAlerts} alerts, ${purgedAudits} audit rows; pruned ${backupsPruned} backup(s)${
            archiveFileName ? ` (archived to ${archiveFileName})` : ''
          }.`;

    db.transaction(() => {
      saveDataRetentionPolicy({
        lastRunAt: executedAt,
        lastRunSummary: summary,
      });

      logAudit(actor, 'RUN_DATA_RETENTION', 'system_settings', 'data_retention_policy', summary);
    })();

    return {
      executedAt,
      archiveFileName,
      archiveSizeBytes,
      purged: {
        rawRecords: purgedRaw,
        callLegs: eligible.callLegCount,
        callRecords: purgedCalls,
        callCharges: eligible.callChargeCount,
        parseErrors: purgedErrors,
        pbxEvents: purgedPbxEvents,
        acknowledgedAlerts: purgedAlerts,
        auditLogs: purgedAudits,
        backupsPruned,
      },
      skippedOpenPeriodCalls: eligible.skippedOpenPeriodCalls,
      protectedUnperiodizedCalls: eligible.protectedUnperiodizedCalls,
      summary,
    };
  } finally {
    retentionRunInProgress = false;
  }
}

let retentionTimer: ReturnType<typeof setInterval> | null = null;
let retentionInitialTimer: ReturnType<typeof setTimeout> | null = null;

export function startRetentionScheduler(): void {
  if (retentionTimer) return;
  const checkAndRun = () => {
    try {
      if (isDatabaseRestoreInProgress()) return;
      const policy = getDataRetentionPolicy();
      if (!policy.enabled) return;
      if (policy.lastRunAt) {
        const lastMs = Date.parse(policy.lastRunAt);
        if (Number.isFinite(lastMs) && Date.now() - lastMs < 24 * 60 * 60 * 1000) {
          return;
        }
      }
      runDataRetention({ triggeredBy: 'scheduler' });
    } catch (err) {
      console.error('[Retention] Scheduled archival run failed:', err instanceof Error ? err.message : String(err));
    }
  };

  // Run initial check 60s after boot, then hourly
  retentionInitialTimer = setTimeout(checkAndRun, 60_000);
  retentionInitialTimer.unref();
  retentionTimer = setInterval(checkAndRun, 60 * 60 * 1000);
  retentionTimer.unref();
}

export function stopRetentionScheduler(): void {
  if (retentionInitialTimer) {
    clearTimeout(retentionInitialTimer);
    retentionInitialTimer = null;
  }
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}
