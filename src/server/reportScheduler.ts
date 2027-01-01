import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { db, initSchema, isDatabaseRestoreInProgress, REPORTS_DIR } from './db.ts';
import { normalizeReportFilters, type ReportFilterInput, writeReportExportFile } from './reports.ts';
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
  deliveryKey?: string;
  attemptCount?: number;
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

export function resolveSafeReportPath(fileName: string): string {
  const safeBase = path.basename(String(fileName || ''));
  if (!safeBase || safeBase === '.' || safeBase === '..') {
    throw new Error(`Invalid report file name: ${fileName}`);
  }
  const baseDir = path.resolve(REPORTS_DIR);
  const resolved = path.resolve(baseDir, safeBase);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`Report path escapes reports directory: ${fileName}`);
  }
  let lst: fs.Stats | null = null;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  if (lst) {
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Report path must be a regular file inside reports directory: ${fileName}`);
    }
    const realBaseDir = fs.realpathSync(baseDir);
    const realResolved = fs.realpathSync(resolved);
    if (!realResolved.startsWith(realBaseDir + path.sep)) {
      throw new Error(`Report path escapes reports directory: ${fileName}`);
    }
    return realResolved;
  }
  return resolved;
}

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

function parseTimeToken(token: string, rawFrequency: string): { hour: number; minute: number } {
  const m = token.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) {
    throw new Error(`Invalid time "${token}" in schedule cadence "${rawFrequency}". Use HH:MM (00:00–23:59).`);
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`Invalid time "${token}" in schedule cadence "${rawFrequency}". Use HH:MM (00:00–23:59).`);
  }
  return { hour, minute };
}

function parseDayOfMonthToken(token: string, rawFrequency: string): number {
  const m = token.match(/^(\d+)(?:st|nd|rd|th)?$/);
  if (!m) {
    throw new Error(`Invalid day of month "${token}" in schedule cadence "${rawFrequency}". Expected 1–31.`);
  }
  const day = Number(m[1]);
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    throw new Error(`Invalid day of month in schedule cadence "${rawFrequency}".`);
  }
  return day;
}

export function parseScheduleFrequency(rawFrequency: string): ParsedFrequency {
  const text = String(rawFrequency ?? '')
    .trim()
    .toLowerCase()
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ');
  if (!text) {
    throw new Error('Schedule cadence is required (e.g., "daily", "weekly", or "1st of month, 06:00").');
  }

  // 1. Daily expressions: "daily", "daily 06:00", "daily at 06:00", "every day", "every day at 08:30"
  const dailyMatch = text.match(/^(?:daily|every day|everyday)(?:\s+(?:at\s+)?(\S+))?$/);
  if (dailyMatch) {
    const time = dailyMatch[1] ? parseTimeToken(dailyMatch[1], rawFrequency) : { hour: 6, minute: 0 };
    return { kind: 'daily', hour: time.hour, minute: time.minute };
  }

  // 2. Weekly expressions: "weekly", "weekly mon", "weekly mon 06:00", "weekly on monday at 08:30", "every monday 06:00"
  const weeklyPrefixMatch = text.match(/^(?:weekly|every week)(?:\s+(.*))?$/);
  if (weeklyPrefixMatch) {
    const tail = weeklyPrefixMatch[1]?.trim();
    if (!tail) {
      return { kind: 'weekly', weekday: 1, hour: 6, minute: 0 };
    }
    const tokens = tail.split(' ');
    let weekday = 1;
    let time = { hour: 6, minute: 0 };

    if (tokens.length === 1) {
      if (Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, tokens[0])) {
        weekday = WEEKDAY_NAMES[tokens[0]];
      } else if (/^\d{1,2}:/.test(tokens[0])) {
        time = parseTimeToken(tokens[0], rawFrequency);
      } else {
        throw new Error(`Invalid weekday or time "${tokens[0]}" in schedule cadence "${rawFrequency}".`);
      }
    } else if (tokens.length === 2) {
      if (tokens[0] === 'at') {
        time = parseTimeToken(tokens[1], rawFrequency);
      } else if (tokens[0] === 'on') {
        if (!Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, tokens[1])) {
          throw new Error(`Invalid weekday "${tokens[1]}" in schedule cadence "${rawFrequency}".`);
        }
        weekday = WEEKDAY_NAMES[tokens[1]];
      } else {
        if (!Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, tokens[0])) {
          throw new Error(`Invalid weekday "${tokens[0]}" in schedule cadence "${rawFrequency}".`);
        }
        weekday = WEEKDAY_NAMES[tokens[0]];
        time = parseTimeToken(tokens[1], rawFrequency);
      }
    } else if (tokens.length === 3 && tokens[1] === 'at') {
      if (!Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, tokens[0])) {
        throw new Error(`Invalid weekday "${tokens[0]}" in schedule cadence "${rawFrequency}".`);
      }
      weekday = WEEKDAY_NAMES[tokens[0]];
      time = parseTimeToken(tokens[2], rawFrequency);
    } else if (tokens.length === 3 && tokens[0] === 'on') {
      if (!Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, tokens[1])) {
        throw new Error(`Invalid weekday "${tokens[1]}" in schedule cadence "${rawFrequency}".`);
      }
      weekday = WEEKDAY_NAMES[tokens[1]];
      time = parseTimeToken(tokens[2], rawFrequency);
    } else if (tokens.length === 4 && tokens[0] === 'on' && tokens[2] === 'at') {
      if (!Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, tokens[1])) {
        throw new Error(`Invalid weekday "${tokens[1]}" in schedule cadence "${rawFrequency}".`);
      }
      weekday = WEEKDAY_NAMES[tokens[1]];
      time = parseTimeToken(tokens[3], rawFrequency);
    } else {
      throw new Error(`Unsupported weekly cadence "${rawFrequency}". Use "weekly [Mon..Sun] [HH:MM]".`);
    }
    return { kind: 'weekly', weekday, hour: time.hour, minute: time.minute };
  }

  const everyWeekdayMatch = text.match(/^every\s+(\S+)(?:\s+(?:at\s+)?(\S+))?$/);
  if (everyWeekdayMatch && everyWeekdayMatch[1] !== 'month') {
    if (!Object.prototype.hasOwnProperty.call(WEEKDAY_NAMES, everyWeekdayMatch[1])) {
      throw new Error(`Invalid weekday "${everyWeekdayMatch[1]}" in schedule cadence "${rawFrequency}".`);
    }
    const weekday = WEEKDAY_NAMES[everyWeekdayMatch[1]];
    const time = everyWeekdayMatch[2] ? parseTimeToken(everyWeekdayMatch[2], rawFrequency) : { hour: 6, minute: 0 };
    return { kind: 'weekly', weekday, hour: time.hour, minute: time.minute };
  }

  // 3. Monthly expressions: "monthly", "monthly 15", "monthly 31 06:00", "1st of month, 06:00", "every month on 15th at 08:30"
  const ordinalMonthlyMatch = text.match(/^(?:day\s+)?(\S+)\s+of\s+(?:the\s+)?month(?:\s+(?:at\s+)?(\S+))?$/);
  if (ordinalMonthlyMatch) {
    const dayOfMonth = parseDayOfMonthToken(ordinalMonthlyMatch[1], rawFrequency);
    const time = ordinalMonthlyMatch[2]
      ? parseTimeToken(ordinalMonthlyMatch[2], rawFrequency)
      : { hour: 6, minute: 0 };
    return { kind: 'monthly', dayOfMonth, hour: time.hour, minute: time.minute };
  }

  const monthlyPrefixMatch = text.match(/^(?:monthly|every month)(?:\s+(.*))?$/);
  if (monthlyPrefixMatch) {
    const tail = monthlyPrefixMatch[1]?.trim();
    if (!tail) {
      return { kind: 'monthly', dayOfMonth: 1, hour: 6, minute: 0 };
    }
    const tokens = tail.split(' ');
    let dayOfMonth = 1;
    let time = { hour: 6, minute: 0 };

    if (tokens.length === 1) {
      if (/^\d{1,2}:/.test(tokens[0])) {
        time = parseTimeToken(tokens[0], rawFrequency);
      } else {
        dayOfMonth = parseDayOfMonthToken(tokens[0], rawFrequency);
      }
    } else if (tokens.length === 2) {
      if (tokens[0] === 'at') {
        time = parseTimeToken(tokens[1], rawFrequency);
      } else if (tokens[0] === 'on') {
        dayOfMonth = parseDayOfMonthToken(tokens[1], rawFrequency);
      } else {
        dayOfMonth = parseDayOfMonthToken(tokens[0], rawFrequency);
        time = parseTimeToken(tokens[1], rawFrequency);
      }
    } else if (tokens.length === 3 && tokens[1] === 'at') {
      dayOfMonth = parseDayOfMonthToken(tokens[0], rawFrequency);
      time = parseTimeToken(tokens[2], rawFrequency);
    } else if (tokens.length === 3 && tokens[0] === 'on') {
      dayOfMonth = parseDayOfMonthToken(tokens[1], rawFrequency);
      time = parseTimeToken(tokens[2], rawFrequency);
    } else if (tokens.length === 4 && tokens[0] === 'on' && tokens[2] === 'at') {
      dayOfMonth = parseDayOfMonthToken(tokens[1], rawFrequency);
      time = parseTimeToken(tokens[3], rawFrequency);
    } else {
      throw new Error(`Unsupported monthly cadence "${rawFrequency}". Use "monthly [1..31] [HH:MM]" or "1st of month, HH:MM".`);
    }
    return { kind: 'monthly', dayOfMonth, hour: time.hour, minute: time.minute };
  }

  throw new Error(
    `Unsupported schedule cadence "${rawFrequency}". Use "daily [HH:MM]", "weekly [Mon..Sun] [HH:MM]", or "monthly [1..31] [HH:MM]".`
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
  report_job_id: number | null;
}

function normalizeSqlTimestampToDate(ts: string | null | undefined, fallback: Date): Date {
  if (!ts) return fallback;
  const trimmed = ts.trim();
  if (!trimmed) return fallback;
  const withT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? trimmed.replace(' ', 'T')
    : trimmed;
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(withT);
  const isoCandidate = /^\d{4}-\d{2}-\d{2}$/.test(withT)
    ? `${withT}T00:00:00Z`
    : hasZone
      ? withT
      : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(withT)
        ? `${withT}Z`
        : withT;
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
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return normalizeReportFilters(parsed, { includeDates: false });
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
  existingReportJobId?: number | null;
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
  const {
    schedule,
    runId,
    attemptCount,
    idempotencyKey,
    scheduledForUtc,
    existingReportJobId,
    parsedFrequency,
    timeZone,
    now,
    transport,
  } = params;
  const nowIso = now.toISOString();
  const dueDate = new Date(scheduledForUtc);
  const windowDates = computeDueWindow(parsedFrequency, timeZone, Number.isNaN(dueDate.getTime()) ? now : dueDate);
  const savedFilters = parseScopedFilters(schedule.filters_json);

  try {
    const mergedFilters: ReportFilterInput = {
      ...savedFilters,
      startDate: windowDates.startDate,
      endDate: windowDates.endDate,
    };

    const exportFormat = (
      schedule.format === 'csv' || schedule.format === 'xlsx' || schedule.format === 'pdf'
        ? schedule.format
        : 'pdf'
    ) as 'csv' | 'xlsx' | 'pdf';

    let exported: { jobId: number; fileName: string; rowCount: number } | null = null;
    let regenerationReason: string | null = null;

    if (existingReportJobId) {
      const existingJob = db
        .prepare('SELECT id, file_name, row_count FROM report_jobs WHERE id = ?')
        .get(existingReportJobId) as { id: number; file_name: string; row_count: number } | undefined;
      if (existingJob?.file_name) {
        const existingPath = (() => {
          try {
            return resolveSafeReportPath(existingJob.file_name);
          } catch {
            return null;
          }
        })();
        if (existingPath && fs.existsSync(existingPath)) {
          exported = {
            jobId: existingJob.id,
            fileName: existingJob.file_name,
            rowCount: existingJob.row_count,
          };
        } else {
          regenerationReason = `Existing archive file "${existingJob.file_name}" (job #${existingJob.id}) was missing on disk; regenerated export for retry attempt ${attemptCount}.`;
        }
      } else {
        regenerationReason = `Referenced report job #${existingReportJobId} was missing; regenerated export for retry attempt ${attemptCount}.`;
      }
    }

    if (!exported) {
      exported = await writeReportExportFile({
        reportType: schedule.report_type,
        format: exportFormat,
        filters: mergedFilters,
        generatedBy: `scheduler:${schedule.name}`,
      });

      // Persist report_job_id immediately before delivery so any delivery failure/retry reuses this exact artifact
      db.prepare('UPDATE report_schedule_runs SET report_job_id = ? WHERE id = ?').run(exported.jobId, runId);

      if (regenerationReason) {
        db.prepare(
          "INSERT INTO audit_logs (username, action, entity_type, entity_id, details) VALUES ('scheduler', 'REGENERATE_REPORT_ARTIFACT', 'report_schedules', ?, ?)"
        ).run(String(schedule.id), `Schedule "${schedule.name}" (${idempotencyKey}): ${regenerationReason}`);
      }
    }

    const delivery = await transport.deliver({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      reportType: schedule.report_type,
      format: exportFormat,
      recipients: parseRecipients(schedule.recipients),
      fileName: exported.fileName,
      filePath: resolveSafeReportPath(exported.fileName),
      rowCount: exported.rowCount,
      scheduledForUtc,
      deliveryKey: `${schedule.id}:${idempotencyKey}`,
      attemptCount,
    });

    const finalDeliveryMessage = regenerationReason
      ? `${delivery.message} (${regenerationReason})`
      : delivery.message;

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
      ).run(nowIso, exported.jobId, delivery.mode, finalDeliveryMessage, runId);

      const isManualRun = idempotencyKey.startsWith('manual:');
      if (isManualRun) {
        db.prepare(
          `UPDATE report_schedules
           SET last_run_at = ?,
               last_run_status = 'completed',
               delivery_status = ?,
               last_error = NULL
           WHERE id = ?`
        ).run(nowIso, delivery.mode, schedule.id);
      } else {
        db.prepare(
          `UPDATE report_schedules
           SET last_run_at = ?,
               last_run_status = 'completed',
               delivery_status = ?,
               last_error = NULL,
               next_run_at = CASE
                 WHEN next_run_at IS NULL OR next_run_at = ?
                 THEN ?
                 ELSE next_run_at
               END
           WHERE id = ?`
        ).run(nowIso, delivery.mode, schedule.next_run_at, nextCycle, schedule.id);
      }

      db.prepare(
        "INSERT INTO audit_logs (username, action, entity_type, entity_id, details) VALUES ('scheduler', 'RUN_REPORT_SCHEDULE', 'report_schedules', ?, ?)"
      ).run(
        String(schedule.id),
        `Schedule "${schedule.name}" (${idempotencyKey}) delivered ${exported.fileName} (${exported.rowCount} rows) — ${delivery.mode}`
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

      if (hasMoreRetries || idempotencyKey.startsWith('manual:')) {
        db.prepare(
          `UPDATE report_schedules
           SET last_run_at = ?,
               last_run_status = ?,
               delivery_status = 'failed',
               last_error = ?
           WHERE id = ?`
        ).run(nowIso, nextStatus, errMsg, schedule.id);
      } else {
        db.prepare(
          `UPDATE report_schedules
           SET last_run_at = ?,
               last_run_status = ?,
               delivery_status = 'failed',
               last_error = ?,
               next_run_at = CASE
                 WHEN next_run_at IS NULL OR next_run_at = ?
                 THEN ?
                 ELSE next_run_at
               END
           WHERE id = ?`
        ).run(nowIso, nextStatus, errMsg, schedule.next_run_at, nextCycle ?? null, schedule.id);
      }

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

function ensureReportSchedulerSchema(): void {
  const existing = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('report_schedules', 'report_schedule_runs', 'report_jobs', 'audit_logs')"
    )
    .all() as Array<{ name: string }>;
  if (existing.length < 4) {
    initSchema();
  }
}

export async function processDueReportSchedules(options?: {
  now?: Date;
  transport?: ReportDeliveryTransport;
  staleLockMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
}): Promise<ProcessDueSchedulesResult> {
  ensureReportSchedulerSchema();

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

  if (isDatabaseRestoreInProgress()) {
    return result;
  }

  // 1. Recover interrupted 'running' locks from process crashes/restarts atomically
  const staleCutoffIso = new Date(now.getTime() - staleLockMs).toISOString();
  const staleRuns = db
    .prepare(
      `SELECT r.id, r.schedule_id, r.attempt_count, r.idempotency_key, r.scheduled_for_utc,
              s.frequency, s.timezone, s.next_run_at
       FROM report_schedule_runs r
       JOIN report_schedules s ON s.id = r.schedule_id
       WHERE r.status = 'running' AND replace(COALESCE(r.started_at, r.created_at), ' ', 'T') <= ?`
    )
    .all(staleCutoffIso) as Array<{
    id: number;
    schedule_id: number;
    attempt_count: number;
    idempotency_key: string;
    scheduled_for_utc: string;
    frequency: string;
    timezone: string | null;
    next_run_at: string | null;
  }>;

  for (const stale of staleRuns) {
    db.transaction(() => {
      const canRetry = stale.attempt_count < maxAttempts;
      const recoveredStatus = canRetry ? 'retry_pending' : 'failed';
      const errMsg = 'Recovered stale run lock after worker restart';

      const claim = db
        .prepare(
          `UPDATE report_schedule_runs
           SET status = ?,
               completed_at = CASE WHEN ? = 'failed' THEN COALESCE(completed_at, ?) ELSE completed_at END,
               next_retry_at = ?,
               delivery_status = 'failed',
               error_message = COALESCE(error_message, ?)
           WHERE id = ? AND status = 'running'`
        )
        .run(recoveredStatus, recoveredStatus, nowIso, canRetry ? nowIso : null, errMsg, stale.id);

      if (claim.changes === 0) {
        return;
      }

      if (canRetry) {
        db.prepare(
          `UPDATE report_schedules
           SET last_run_status = 'retry_pending',
               delivery_status = 'failed',
               last_error = COALESCE(last_error, ?)
           WHERE id = ?`
        ).run(errMsg, stale.schedule_id);
        return;
      }

      // Final attempt crashed: finalize failure. Only advance next_run_at for scheduled runs, never manual ones.
      if (stale.idempotency_key.startsWith('manual:')) {
        db.prepare(
          `UPDATE report_schedules
           SET last_run_at = COALESCE(last_run_at, ?),
               last_run_status = 'failed',
               delivery_status = 'failed',
               last_error = COALESCE(last_error, ?)
           WHERE id = ?`
        ).run(nowIso, errMsg, stale.schedule_id);
        return;
      }

      let parsedFreq: ParsedFrequency;
      try {
        parsedFreq = parseScheduleFrequency(stale.frequency);
      } catch {
        parsedFreq = { kind: 'daily', hour: 6, minute: 0 };
      }
      const tz = isValidIanaTimeZone(stale.timezone) ? stale.timezone.trim() : getEnterpriseDefaultTimeZone();
      const staleDue = new Date(stale.scheduled_for_utc);
      const anchor = Number.isNaN(staleDue.getTime()) ? now : staleDue;
      const nextCycle = computeNextRunAfter(parsedFreq, tz, anchor, false).toISOString();

      db.prepare(
        `UPDATE report_schedules
         SET last_run_at = COALESCE(last_run_at, ?),
             last_run_status = 'failed',
             delivery_status = 'failed',
             last_error = COALESCE(last_error, ?),
             next_run_at = CASE
               WHEN next_run_at IS NULL OR next_run_at = ? OR next_run_at = ? OR next_run_at = ?
               THEN ?
               ELSE next_run_at
             END
         WHERE id = ?`
      ).run(
        nowIso,
        errMsg,
        stale.scheduled_for_utc,
        Number.isNaN(staleDue.getTime()) ? stale.scheduled_for_utc : staleDue.toISOString(),
        stale.next_run_at ?? stale.scheduled_for_utc,
        nextCycle,
        stale.schedule_id
      );
    })();
  }

  // 2. Retry eligible failed runs (retry_pending whose next_retry_at <= now)
  const retryCandidates = db
    .prepare(
      `SELECT r.id, r.schedule_id, r.idempotency_key, r.scheduled_for_utc, r.attempt_count, r.report_job_id
       FROM report_schedule_runs r
       JOIN report_schedules s ON s.id = r.schedule_id
       WHERE s.enabled = 1
         AND r.status = 'retry_pending'
         AND (r.next_retry_at IS NULL OR r.next_retry_at <= ?)
       ORDER BY r.id ASC`
    )
    .all(nowIso) as PendingRunRow[];

  for (const retryRow of retryCandidates) {
    if (isDatabaseRestoreInProgress()) {
      break;
    }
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
      existingReportJobId: retryRow.report_job_id,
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
  const schedules = db.prepare('SELECT id FROM report_schedules WHERE enabled = 1 ORDER BY id ASC').all() as Array<{ id: number }>;
  for (const candidateRow of schedules) {
    if (isDatabaseRestoreInProgress()) {
      break;
    }
    const schedule = db.prepare('SELECT * FROM report_schedules WHERE id = ? AND enabled = 1').get(candidateRow.id) as
      | ScheduleRow
      | undefined;
    if (!schedule) {
      result.skipped++;
      continue;
    }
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
        const dueIso = dueUtc.toISOString();
        db.prepare('UPDATE report_schedules SET next_run_at = ? WHERE id = ?').run(dueIso, schedule.id);
        schedule.next_run_at = dueIso;
      }
    } else {
      const anchor = normalizeSqlTimestampToDate(schedule.last_run_at || schedule.created_at, now);
      dueUtc = computeNextRunAfter(parsedFreq, tz, anchor, false);
      const dueIso = dueUtc.toISOString();
      db.prepare('UPDATE report_schedules SET next_run_at = ? WHERE id = ?').run(dueIso, schedule.id);
      schedule.next_run_at = dueIso;
    }

    if (dueUtc.getTime() > now.getTime()) {
      continue;
    }

    let activeDueUtc = dueUtc;
    let activeDueIso = activeDueUtc.toISOString();
    let { idempotencyKey } = computeDueWindow(parsedFreq, tz, activeDueUtc);

    const claimStmt = db.prepare(
      `INSERT OR IGNORE INTO report_schedule_runs (
        schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status
      ) VALUES (?, ?, ?, ?, 'running', 1, 'pending')`
    );

    // Atomic claim: UNIQUE(schedule_id, idempotency_key) prevents duplicate execution across concurrent workers
    let insertClaim = claimStmt.run(schedule.id, idempotencyKey, activeDueIso, nowIso);

    if (insertClaim.changes === 0) {
      const existingRun = db
        .prepare('SELECT id, status, scheduled_for_utc FROM report_schedule_runs WHERE schedule_id = ? AND idempotency_key = ?')
        .get(schedule.id, idempotencyKey) as { id: number; status: string; scheduled_for_utc: string } | undefined;

      if (existingRun && (existingRun.status === 'completed' || existingRun.status === 'failed')) {
        // Reconcile previously stranded terminal occurrence while preserving active/retry_pending claims elsewhere
        let candidate = computeNextRunAfter(parsedFreq, tz, activeDueUtc, false);
        if (candidate.getTime() <= now.getTime()) {
          let guard = 0;
          while (guard < 400) {
            const following = computeNextRunAfter(parsedFreq, tz, candidate, false);
            if (following.getTime() > now.getTime()) break;
            candidate = following;
            guard++;
          }
          if (guard >= 400 && candidate.getTime() <= now.getTime()) {
            candidate = computeNextRunAfter(parsedFreq, tz, now, false);
          }
        }
        const reconciledNextIso = candidate.toISOString();
        const adv = db
          .prepare(
            `UPDATE report_schedules
             SET next_run_at = ?
             WHERE id = ? AND (next_run_at IS NULL OR next_run_at = ? OR next_run_at = ?)`
          )
          .run(reconciledNextIso, schedule.id, activeDueIso, schedule.next_run_at ?? activeDueIso);

        if (adv.changes > 0 && candidate.getTime() <= now.getTime()) {
          activeDueUtc = candidate;
          activeDueIso = reconciledNextIso;
          schedule.next_run_at = reconciledNextIso;
          idempotencyKey = computeDueWindow(parsedFreq, tz, activeDueUtc).idempotencyKey;
          insertClaim = claimStmt.run(schedule.id, idempotencyKey, activeDueIso, nowIso);
        }
      }

      if (insertClaim.changes === 0) {
        result.skipped++;
        continue;
      }
    }

    const runId = Number(insertClaim.lastInsertRowid);
    const outcome = await executeClaimedRun({
      runId,
      attemptCount: 1,
      idempotencyKey,
      scheduledForUtc: activeDueIso,
      existingReportJobId: null,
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

export async function runReportScheduleNow(
  scheduleId: number,
  options?: { transport?: ReportDeliveryTransport; triggeredBy?: string }
): Promise<{
  runId: number;
  status: 'completed' | 'failed';
  deliveryStatus: string;
  fileName?: string;
  rowCount?: number;
  message: string;
}> {
  if (isDatabaseRestoreInProgress()) {
    throw new Error('Database restore in progress. Retry manual report run once restore completes.');
  }
  ensureReportSchedulerSchema();
  const schedule = db
    .prepare('SELECT * FROM report_schedules WHERE id = ?')
    .get(scheduleId) as ScheduleRow | undefined;
  if (!schedule) {
    throw new Error('Report schedule not found.');
  }
  const parsedFreq = parseScheduleFrequency(schedule.frequency);
  const trimmedTz = schedule.timezone?.trim();
  const tz = trimmedTz && isValidIanaTimeZone(trimmedTz) ? trimmedTz : getEnterpriseDefaultTimeZone();
  const now = new Date();
  const nowIso = now.toISOString();
  const windowDates = computeDueWindow(parsedFreq, tz, now);
  const savedFilters = parseScopedFilters(schedule.filters_json);
  const mergedFilters: ReportFilterInput = {
    ...savedFilters,
    startDate: windowDates.startDate,
    endDate: windowDates.endDate,
  };
  const exportFormat = (
    schedule.format === 'csv' || schedule.format === 'xlsx' || schedule.format === 'pdf'
      ? schedule.format
      : 'pdf'
  ) as 'csv' | 'xlsx' | 'pdf';
  const idempotencyKey = `manual:${now.getTime()}:${crypto.randomUUID().slice(0, 8)}`;
  const insRun = db
    .prepare(
      `INSERT INTO report_schedule_runs (
        schedule_id, idempotency_key, scheduled_for_utc, started_at, status, attempt_count, delivery_status
      ) VALUES (?, ?, ?, ?, 'running', 1, 'pending')`
    )
    .run(schedule.id, idempotencyKey, nowIso, nowIso);
  const runId = Number(insRun.lastInsertRowid);
  const transport = options?.transport ?? activeDeliveryTransport;

  try {
    const exported = await writeReportExportFile({
      reportType: schedule.report_type,
      format: exportFormat,
      filters: mergedFilters,
      generatedBy: `manual:${options?.triggeredBy || schedule.name}`,
    });
    db.prepare('UPDATE report_schedule_runs SET report_job_id = ? WHERE id = ?').run(exported.jobId, runId);

    const delivery = await transport.deliver({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      reportType: schedule.report_type,
      format: exportFormat,
      recipients: parseRecipients(schedule.recipients),
      fileName: exported.fileName,
      filePath: resolveSafeReportPath(exported.fileName),
      rowCount: exported.rowCount,
      scheduledForUtc: nowIso,
      deliveryKey: `${schedule.id}:${idempotencyKey}`,
      attemptCount: 1,
    });

    const completedIso = new Date().toISOString();
    const markCompleted = db.transaction(() => {
      db.prepare(
        `UPDATE report_schedule_runs
         SET status = 'completed',
             completed_at = ?,
             delivery_status = ?,
             delivery_message = ?,
             error_message = NULL
         WHERE id = ?`
      ).run(completedIso, delivery.mode, delivery.message, runId);
      db.prepare(
        `UPDATE report_schedules
         SET last_run_at = ?,
             last_run_status = 'completed',
             delivery_status = ?,
             last_error = NULL
         WHERE id = ?`
      ).run(completedIso, delivery.mode, schedule.id);
    });
    markCompleted();

    return {
      runId,
      status: 'completed',
      deliveryStatus: delivery.mode,
      fileName: exported.fileName,
      rowCount: exported.rowCount,
      message: delivery.message,
    };
  } catch (err) {
    const completedIso = new Date().toISOString();
    const errMsg = err instanceof Error ? err.message : String(err);
    const markFailed = db.transaction(() => {
      db.prepare(
        `UPDATE report_schedule_runs
         SET status = 'failed',
             completed_at = ?,
             delivery_status = 'failed',
             error_message = ?
         WHERE id = ?`
      ).run(completedIso, errMsg, runId);
      db.prepare(
        `UPDATE report_schedules
         SET last_run_at = ?,
             last_run_status = 'failed',
             delivery_status = 'failed',
             last_error = ?
         WHERE id = ?`
      ).run(completedIso, errMsg, schedule.id);
    });
    markFailed();
    return {
      runId,
      status: 'failed',
      deliveryStatus: 'failed',
      message: errMsg,
    };
  }
}

let schedulerTimer: NodeJS.Timeout | null = null;
let tickInFlight = false;

export function startReportScheduler(intervalMs = 30_000): void {
  if (schedulerTimer) return;
  const runTick = async () => {
    if (tickInFlight || isDatabaseRestoreInProgress()) return;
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
