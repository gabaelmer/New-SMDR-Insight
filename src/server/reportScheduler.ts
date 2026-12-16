import path from 'path';
import { db, REPORTS_DIR } from './db.ts';
import { type ReportFilterInput, writeReportExportFile } from './reports.ts';
import {
  getEnterpriseDefaultTimeZone,
  getZonedParts,
  isValidIanaTimeZone,
  zonedWallClockToUtcDate,
} from './smdr/timezone.ts';

export type ParsedFrequency =
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekly'; weekday: number; hour: number; minute: number }
  | { kind: 'monthly'; dayOfMonth: number; hour: number; minute: number };

export interface ReportDeliveryContext {
  scheduleId: number;
  scheduleName: string;
  reportType: string;
  format: 'csv' | 'xlsx' | 'pdf';
  recipients: string[];
  fileName: string;
  filePath: string;
  rowCount: number;
  scheduledForUtc: string;
}

export interface ReportDeliveryResult {
  delivered: boolean;
  mode: 'delivered' | 'saved_only';
  message: string;
}

export interface ReportDeliveryTransport {
  readonly name: string;
  readonly isConfigured: boolean;
  deliver(ctx: ReportDeliveryContext): Promise<ReportDeliveryResult>;
}

export class SavedOnlyReportTransport implements ReportDeliveryTransport {
  readonly name = 'archive_only';
  readonly isConfigured = false;

  async deliver(ctx: ReportDeliveryContext): Promise<ReportDeliveryResult> {
    return {
      delivered: false,
      mode: 'saved_only',
      message: `Generated ${ctx.fileName} (${ctx.rowCount} rows) and saved to archive only; no external mail delivery adapter is configured.`,
    };
  }
}

let activeDeliveryTransport: ReportDeliveryTransport = new SavedOnlyReportTransport();

export function setReportDeliveryTransport(transport: ReportDeliveryTransport | null): void {
  activeDeliveryTransport = transport ?? new SavedOnlyReportTransport();
}

export function getReportDeliveryStatus(): {
  workerEnabled: boolean;
  transportName: string;
  deliveryConfigured: boolean;
  mode: 'configured' | 'saved_only';
  reason: string;
} {
  const configured = activeDeliveryTransport.isConfigured;
  return {
    workerEnabled: schedulerTimer !== null || process.env.NODE_ENV !== 'test',
    transportName: activeDeliveryTransport.name,
    deliveryConfigured: configured,
    mode: configured ? 'configured' : 'saved_only',
    reason: configured
      ? `Scheduled reports execute on worker and deliver via ${activeDeliveryTransport.name}.`
      : 'Scheduled reports execute on worker and save files to Export Archive only; no external email transport is configured.',
  };
}

const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

export function parseScheduleFrequency(rawFrequency: string): ParsedFrequency {
  const text = String(rawFrequency ?? '').trim().toLowerCase();
  if (!text) {
    throw new Error('Schedule cadence is required (e.g., "daily", "weekly", or "1st of month, 06:00").');
  }

  let hour = 6;
  let minute = 0;
  const timeMatch = text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (timeMatch) {
    hour = Number(timeMatch[1]);
    minute = Number(timeMatch[2]);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new Error(`Invalid time in schedule cadence "${rawFrequency}". Use HH:MM (00:00–23:59).`);
    }
  }

  if (/\bdaily\b|\bevery\s*day\b/.test(text)) {
    return { kind: 'daily', hour, minute };
  }

  if (/\bweekly\b|\bevery\s*(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(day|nesday|sday|day)?\b/.test(text)) {
    let weekday = 1; // Default Monday
    for (const [token, wd] of Object.entries(WEEKDAY_NAMES)) {
      if (new RegExp(`\\b${token}\\b`).test(text)) {
        weekday = wd;
        break;
      }
    }
    return { kind: 'weekly', weekday, hour, minute };
  }

  if (/\bmonthly\b|\bof\s+month\b|\bevery\s+month\b/.test(text)) {
    let dayOfMonth = 1;
    const strippedTime = text.replace(/\b\d{1,2}:\d{2}\b/, ' ');
    const domMatch = strippedTime.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
    if (domMatch) {
      dayOfMonth = Number(domMatch[1]);
      if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
        throw new Error(`Invalid day of month in schedule cadence "${rawFrequency}".`);
      }
    }
    return { kind: 'monthly', dayOfMonth, hour, minute };
  }

  throw new Error(
    `Unsupported schedule cadence "${rawFrequency}". Use "daily", "weekly [Mon..Sun] [HH:MM]", or "monthly [1..31] [HH:MM]".`
  );
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addLocalDays(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function computeNextRunAfter(
  parsed: ParsedFrequency,
  timeZone: string,
  afterDate: Date,
  inclusive = false
): Date {
  const tz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : getEnterpriseDefaultTimeZone();
  const baseParts = getZonedParts(afterDate, tz);
  const thresholdMs = inclusive ? afterDate.getTime() - 1 : afterDate.getTime();

  if (parsed.kind === 'daily') {
    for (let offset = 0; offset <= 3; offset++) {
      const d = addLocalDays(baseParts.year, baseParts.month, baseParts.day, offset);
      const candidate = zonedWallClockToUtcDate(d.year, d.month, d.day, parsed.hour, parsed.minute, 0, tz);
      if (candidate && candidate.getTime() > thresholdMs) {
        return candidate;
      }
    }
  } else if (parsed.kind === 'weekly') {
    for (let offset = 0; offset <= 14; offset++) {
      const d = addLocalDays(baseParts.year, baseParts.month, baseParts.day, offset);
      const probeUtc = new Date(Date.UTC(d.year, d.month - 1, d.day));
      if (probeUtc.getUTCDay() !== parsed.weekday) continue;
      const candidate = zonedWallClockToUtcDate(d.year, d.month, d.day, parsed.hour, parsed.minute, 0, tz);
      if (candidate && candidate.getTime() > thresholdMs) {
        return candidate;
      }
    }
  } else {
    for (let monthOffset = 0; monthOffset <= 3; monthOffset++) {
      const zeroMonth = baseParts.month - 1 + monthOffset;
      const targetYear = baseParts.year + Math.floor(zeroMonth / 12);
      const targetMonth = (zeroMonth % 12) + 1;
      const clampedDay = Math.min(parsed.dayOfMonth, daysInCalendarMonth(targetYear, targetMonth));
      const candidate = zonedWallClockToUtcDate(
        targetYear,
        targetMonth,
        clampedDay,
        parsed.hour,
        parsed.minute,
        0,
        tz
      );
      if (candidate && candidate.getTime() > thresholdMs) {
        return candidate;
      }
    }
  }

  return new Date(afterDate.getTime() + 24 * 60 * 60 * 1000);
}

export function computeDueWindow(
  parsed: ParsedFrequency,
  timeZone: string,
  dueUtcDate: Date
): { startDate: string; endDate: string; idempotencyKey: string } {
  const tz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : getEnterpriseDefaultTimeZone();
  const p = getZonedParts(dueUtcDate, tz);
  const dueLocalIso = formatIsoDate(p.year, p.month, p.day);

  if (parsed.kind === 'daily') {
    const prev = addLocalDays(p.year, p.month, p.day, -1);
    const prevIso = formatIsoDate(prev.year, prev.month, prev.day);
    return {
      startDate: prevIso,
      endDate: prevIso,
      idempotencyKey: `daily:${dueLocalIso}`,
    };
  }

  if (parsed.kind === 'weekly') {
    const start = addLocalDays(p.year, p.month, p.day, -7);
    const end = addLocalDays(p.year, p.month, p.day, -1);
    return {
      startDate: formatIsoDate(start.year, start.month, start.day),
      endDate: formatIsoDate(end.year, end.month, end.day),
      idempotencyKey: `weekly:${dueLocalIso}`,
    };
  }

  // Monthly covers the previous calendar month
  const prevMonthZero = p.month - 2;
  const prevYear = prevMonthZero < 0 ? p.year - 1 : p.year;
  const prevMonth = prevMonthZero < 0 ? 12 : prevMonthZero + 1;
  const lastDay = daysInCalendarMonth(prevYear, prevMonth);
  return {
    startDate: formatIsoDate(prevYear, prevMonth, 1),
    endDate: formatIsoDate(prevYear, prevMonth, lastDay),
    idempotencyKey: `monthly:${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}`,
  };
}

interface ScheduleRow {
  id: number;
  name: string;
  report_type: string;
  frequency: string;
  format: 'csv' | 'xlsx' | 'pdf';
  recipients: string;
  timezone: string | null;
  filters_json: string | null;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
}

interface PendingRunRow {
  id: number;
  schedule_id: number;
  idempotency_key: string;
  scheduled_for_utc: string;
  attempt_count: number;
}

function normalizeSqlTimestampToDate(ts: string | null | undefined, fallback: Date): Date {
  if (!ts) return fallback;
  const trimmed = ts.trim();
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
  const parsed = new Date(isoCandidate);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function parseRecipients(raw: string): string[] {
  return String(raw ?? '')
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseScopedFilters(rawJson: string | null | undefined): ReportFilterInput {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson) as ReportFilterInput;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export interface ProcessDueSchedulesResult {
  processed: number;
  succeeded: number;
  retried: number;
  failed: number;
  skipped: number;
  runs: Array<{
    scheduleId: number;
    runId: number;
    idempotencyKey: string;
    status: 'completed' | 'retry_pending' | 'failed';
    deliveryStatus: string;
    fileName?: string;
    error?: string;
  }>;
}

async function executeClaimedRun(params: {
  runId: number;
  attemptCount: number;
  idempotencyKey: string;
  scheduledForUtc: string;
  schedule: ScheduleRow;
  parsedFrequency: ParsedFrequency;
  timeZone: string;
  now: Date;
  transport: ReportDeliveryTransport;
  maxAttempts: number;
  retryDelayMs: number;
}): Promise<{
  status: 'completed' | 'retry_pending' | 'failed';
  deliveryStatus: string;
  fileName?: string;
  error?: string;
}> {
  const { schedule, runId, attemptCount, idempotencyKey, scheduledForUtc, parsedFrequency, timeZone, now, transport } = params;
  const nowIso = now.toISOString();
  const dueDate = new Date(scheduledForUtc);
  const windowDates = computeDueWindow(parsedFrequency, timeZone, Number.isNaN(dueDate.getTime()) ? now : dueDate);
  const savedFilters = parseScopedFilters(schedule.filters_json);

  try {
    const mergedFilters: ReportFilterInput = {
      ...savedFilters,
      startDate: savedFilters.startDate || windowDates.startDate,
      endDate: savedFilters.endDate || windowDates.endDate,
    };

    const exported = await writeReportExportFile({
      reportType: schedule.report_type,
      format: (schedule.format === 'csv' || schedule.format === 'xlsx' || schedule.format === 'pdf'
        ? schedule.format
        : 'pdf') as 'csv' | 'xlsx' | 'pdf',
      filters: mergedFilters,
      generatedBy: `scheduler:${schedule.name}`,
    });

    const delivery = await transport.deliver({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      reportType: schedule.report_type,
      format: schedule.format,
      recipients: parseRecipients(schedule.recipients),
      fileName: exported.fileName,
      filePath: path.join(REPORTS_DIR, exported.fileName),
      rowCount: exported.rowCount,
      scheduledForUtc,
    });

    const nextCycle = computeNextRunAfter(
      parsedFrequency,
      timeZone,
      dueDate.getTime() > now.getTime() ? dueDate : now,
      false
    ).toISOString();

    db.transaction(() => {
      db.prepare(
        `UPDATE report_schedule_runs
         SET status = 'completed',
             completed_at = ?,
             report_job_id = ?,
             delivery_status = ?,
             delivery_message = ?,
             error_message = NULL,
             next_retry_at = NULL
         WHERE id = ?`
      ).run(nowIso, exported.jobId, delivery.mode, delivery.message, runId);

      db.prepare(
        `UPDATE report_schedules
         SET last_run_at = ?,
             last_run_status = 'completed',
             delivery_status = ?,
             last_error = NULL,
             next_run_at = ?
         WHERE id = ?`
      ).run(nowIso, delivery.mode, nextCycle, schedule.id);

      db.prepare(
        "INSERT INTO audit_logs (username, action, entity_type, entity_id, details) VALUES ('scheduler', 'RUN_REPORT_SCHEDULE', 'report_schedules', ?, ?)"
      ).run(
        String(schedule.id),
        `Schedule "${schedule.name}" (${idempotencyKey}) generated ${exported.fileName} (${exported.rowCount} rows) — ${delivery.mode}`
      );
    })();

    return {
      status: 'completed',
      deliveryStatus: delivery.mode,
      fileName: exported.fileName,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const hasMoreRetries = attemptCount < params.maxAttempts;
    const nextStatus = hasMoreRetries ? 'retry_pending' : 'failed';
    const nextRetryIso = hasMoreRetries
      ? new Date(now.getTime() + params.retryDelayMs * attemptCount).toISOString()
      : null;
    const nextCycle = !hasMoreRetries
      ? computeNextRunAfter(parsedFrequency, timeZone, dueDate.getTime() > now.getTime() ? dueDate : now, false).toISOString()
      : schedule.next_run_at;

    db.transaction(() => {
      db.prepare(
        `UPDATE report_schedule_runs
         SET status = ?,
             completed_at = ?,
             delivery_status = 'failed',
             error_message = ?,
             next_retry_at = ?
         WHERE id = ?`
      ).run(nextStatus, hasMoreRetries ? null : nowIso, errMsg, nextRetryIso, runId);

      db.prepare(
        `UPDATE report_schedules
         SET last_run_at = ?,
             last_run_status = ?,
             delivery_status = 'failed',
             last_error = ?,
             next_run_at = COALESCE(?, next_run_at)
         WHERE id = ?`
      ).run(nowIso, nextStatus, errMsg, nextCycle ?? null, schedule.id);

      db.prepare(
        "INSERT INTO audit_logs (username, action, entity_type, entity_id, details) VALUES ('scheduler', 'REPORT_SCHEDULE_FAILED', 'report_schedules', ?, ?)"
      ).run(String(schedule.id), `Schedule "${schedule.name}" (${idempotencyKey}) attempt ${attemptCount}: ${errMsg}`);
    })();

    return {
      status: nextStatus,
      deliveryStatus: 'failed',
      error: errMsg,
    };
  }
}

export async function processDueReportSchedules(options?: {
  now?: Date;
  transport?: ReportDeliveryTransport;
  staleLockMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}): Promise<ProcessDueSchedulesResult> {
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const transport = options?.transport ?? activeDeliveryTransport;
  const staleLockMs = options?.staleLockMs ?? 5 * 60_000;
  const maxAttempts = options?.maxAttempts ?? 3;
  const retryDelayMs = options?.retryDelayMs ?? 60_000;

  const result: ProcessDueSchedulesResult = {
    processed: 0,
    succeeded: 0,
    retried: 0,
    failed: 0,
    skipped: 0,
    runs: [],
  };

  // 1. Recover interrupted 'running' locks from process crashes/restarts
  const staleCutoffIso = new Date(now.getTime() - staleLockMs).toISOString();
  const staleRuns = db
    .prepare(
      `SELECT r.id, r.schedule_id, r.attempt_count, r.idempotency_key
       FROM report_schedule_runs r
       WHERE r.status = 'running' AND COALESCE(r.started_at, r.created_at) <= ?`
    )
    .all(staleCutoffIso) as Array<{ id: number; schedule_id: number; attempt_count: number; idempotency_key: string }>;

  for (const stale of staleRuns) {
    const canRetry = stale.attempt_count < maxAttempts;
    const recoveredStatus = canRetry ? 'retry_pending' : 'failed';
    db.prepare(
      `UPDATE report_schedule_runs
       SET status = ?,
           next_retry_at = ?,
           delivery_status = 'failed',
           error_message = COALESCE(error_message, 'Recovered stale run lock after worker restart')
       WHERE id = ? AND status = 'running'`
    ).run(recoveredStatus, canRetry ? nowIso : null, stale.id);

    db.prepare(
      `UPDATE report_schedules
       SET last_run_status = ?,
           delivery_status = 'failed',
           last_error = COALESCE(last_error, 'Recovered stale run lock after worker restart')
       WHERE id = ?`
    ).run(recoveredStatus, stale.schedule_id);
  }

  // 2. Retry eligible failed runs (retry_pending whose next_retry_at <= now)
  const retryCandidates = db
    .prepare(
      `SELECT r.id, r.schedule_id, r.idempotency_key, r.scheduled_for_utc, r.attempt_count
       FROM report_schedule_runs r
       JOIN report_schedules s ON s.id = r.schedule_id
       WHERE s.enabled = 1
         AND r.status = 'retry_pending'
         AND (r.next_retry_at IS NULL OR r.next_retry_at <= ?)
       ORDER BY r.id ASC`
    )
    .all(nowIso) as PendingRunRow[];

  for (const retryRow of retryCandidates) {
    const schedule = db.prepare('SELECT * FROM report_schedules WHERE id = ? AND enabled = 1').get(retryRow.schedule_id) as
      | ScheduleRow
      | undefined;
    if (!schedule) {
      result.skipped++;
      continue;
    }

    const claim = db
      .prepare(
        `UPDATE report_schedule_runs
         SET status = 'running',
             attempt_count = attempt_count + 1,
             started_at = ?
         WHERE id = ? AND status = 'retry_pending'`
      )
      .run(nowIso, retryRow.id);
    if (claim.changes === 0) {
      result.skipped++;
      continue;
    }

    let parsedFreq: ParsedFrequency;
    try {
      parsedFreq = parseScheduleFrequency(schedule.frequency);
    } catch {
      parsedFreq = { kind: 'daily', hour: 6, minute: 0 };
    }
    const tz = isValidIanaTimeZone(schedule.timezone) ? schedule.timezone.trim() : getEnterpriseDefaultTimeZone();

    const outcome = await executeClaimedRun({
      runId: retryRow.id,
      attemptCount: retryRow.attempt_count + 1,
      idempotencyKey: retryRow.idempotency_key,
      scheduledForUtc: retryRow.scheduled_for_utc,
      schedule,
      parsedFrequency: parsedFreq,
      timeZone: tz,
      now,
      transport,
      maxAttempts,
      retryDelayMs,
    });

    result.processed++;
    if (outcome.status === 'completed') result.succeeded++;
    else if (outcome.status === 'retry_pending') result.retried++;
    else result.failed++;

    result.runs.push({
      scheduleId: schedule.id,
      runId: retryRow.id,
      idempotencyKey: retryRow.idempotency_key,
      ...outcome,
    });
  }

  // 3. Evaluate due enabled schedules
  const schedules = db.prepare('SELECT * FROM report_schedules WHERE enabled = 1 ORDER BY id ASC').all() as ScheduleRow[];
  for (const schedule of schedules) {
    let parsedFreq: ParsedFrequency;
    try {
      parsedFreq = parseScheduleFrequency(schedule.frequency);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      db.prepare("UPDATE report_schedules SET last_run_status = 'failed', last_error = ? WHERE id = ?").run(msg, schedule.id);
      result.failed++;
      continue;
    }

    const tz = isValidIanaTimeZone(schedule.timezone) ? schedule.timezone.trim() : getEnterpriseDefaultTimeZone();
    let dueUtc: Date;
    if (schedule.next_run_at) {
      const parsedNext = new Date(schedule.next_run_at);
      if (!Number.isNaN(parsedNext.getTime())) {
        dueUtc = parsedNext;
      } else {
        const anchor = normalizeSqlTimestampToDate(schedule.last_run_at || schedule.created_at, now);
        dueUtc = computeNextRunAfter(parsedFreq, tz, anchor, false);
        db.prepare('UPDATE report_schedules SET next_run_at = ? WHERE id = ?').run(dueUtc.toISOString(), schedule.id);
      }
    } else {
      const anchor = normalizeSqlTimestampToDate(schedule.last_run_at || schedule.created_at, now);
      dueUtc = computeNextRunAfter(parsedFreq, tz, anchor, false);
      db.prepare('UPDATE report_schedules SET next_run_at = ? WHERE id = ?').run(dueUtc.toISOString(), schedule.id);
    }

    if (dueUtc.getTime() > now.getTime()) {
      continue;
    }

    const { idempotencyKey } = computeDueWindow(parsedFreq, tz, dueUtc);
    const dueUtcIso = dueUtc.toISOString();

    // Atomic claim: UNIQUE(schedule_id, idempotency_key) prevents duplicate execution across concurrent workers
    const insertClaim = db
      .prepare(
        `INSERT OR IGNORE INTO report_schedule_runs (
          schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status
        ) VALUES (?, ?, ?, ?, 'running', 1, 'pending')`
      )
      .run(schedule.id, idempotencyKey, dueUtcIso, nowIso);

    if (insertClaim.changes === 0) {
      result.skipped++;
      continue;
    }

    const runId = Number(insertClaim.lastInsertRowid);
    const outcome = await executeClaimedRun({
      runId,
      attemptCount: 1,
      idempotencyKey,
      scheduledForUtc: dueUtcIso,
      schedule,
      parsedFrequency: parsedFreq,
      timeZone: tz,
      now,
      transport,
      maxAttempts,
      retryDelayMs,
    });

    result.processed++;
    if (outcome.status === 'completed') result.succeeded++;
    else if (outcome.status === 'retry_pending') result.retried++;
    else result.failed++;

    result.runs.push({
      scheduleId: schedule.id,
      runId,
      idempotencyKey,
      ...outcome,
    });
  }

  return result;
}

let schedulerTimer: NodeJS.Timeout | null = null;
let tickInFlight = false;

export function startReportScheduler(intervalMs = 30_000): void {
  if (schedulerTimer) return;
  const runTick = async () => {
    if (tickInFlight) return;
    tickInFlight = true;
    try {
      await processDueReportSchedules();
    } catch (err) {
      console.error('[ReportScheduler] Tick error:', err);
    } finally {
      tickInFlight = false;
    }
  };

  // Run one initial tick on startup for restart recovery, then poll periodically
  void runTick();
  schedulerTimer = setInterval(() => {
    void runTick();
  }, intervalMs);
  schedulerTimer.unref();
}

export function stopReportScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}
