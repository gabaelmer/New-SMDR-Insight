import { db } from '../db.ts';

export const DEFAULT_CONTROLLER_TIMEZONE = 'Asia/Manila';

export function isValidIanaTimeZone(tz: string | null | undefined): tz is string {
  if (!tz || typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function isValidCalendarIsoDate(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const dt = new Date(`${trimmed}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === trimmed;
}

export function getControllerTimeZone(pbxId: number): string {
  try {
    const row = db
      .prepare(
        `SELECT p.timezone as pbx_tz, s.timezone as site_tz, e.timezone as ent_tz
         FROM pbx_systems p
         LEFT JOIN sites s ON s.id = p.site_id
         LEFT JOIN enterprises e ON e.id = s.enterprise_id
         WHERE p.id = ?`
      )
      .get(pbxId) as
      | { pbx_tz?: string | null; site_tz?: string | null; ent_tz?: string | null }
      | undefined;
    const candidates = [row?.pbx_tz, row?.site_tz, row?.ent_tz];
    for (const c of candidates) {
      if (isValidIanaTimeZone(c)) return c.trim();
    }
  } catch {
    // Fallback cleanly if queried before tables are initialized
  }
  return DEFAULT_CONTROLLER_TIMEZONE;
}

export function getEnterpriseDefaultTimeZone(): string {
  try {
    const row = db.prepare('SELECT timezone FROM enterprises ORDER BY id LIMIT 1').get() as
      | { timezone?: string | null }
      | undefined;
    if (isValidIanaTimeZone(row?.timezone)) return row.timezone.trim();
  } catch {
    // Fallback cleanly
  }
  return DEFAULT_CONTROLLER_TIMEZONE;
}

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sun ... 6 = Sat
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
const MAX_DTF_CACHE_SIZE = 32;

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const tz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : DEFAULT_CONTROLLER_TIMEZONE;
  let fmt = dtfCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (dtfCache.size >= MAX_DTF_CACHE_SIZE) {
      const oldest = dtfCache.keys().next().value;
      if (oldest) dtfCache.delete(oldest);
    }
    dtfCache.set(tz, fmt);
  }
  return fmt;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedParts(date: Date, timeZone: string): ZonedDateParts {
  const parts = getFormatter(timeZone).formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;

  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
    else if (p.type === 'weekday') weekday = WEEKDAY_MAP[p.value] ?? 0;
  }

  return { year, month, day, hour, minute, second, weekday };
}

/**
 * Converts a wall-clock timestamp `(year, month, day, hour, minute, second)` in `timeZone`
 * into an exact UTC Date (iterative offset refinement handles DST transitions accurately).
 */
export function zonedWallClockToUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
): Date | null {
  // Validate real calendar date first
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day ||
    probe.getUTCHours() !== hour ||
    probe.getUTCMinutes() !== minute ||
    probe.getUTCSeconds() !== second
  ) {
    return null;
  }

  const tz = isValidIanaTimeZone(timeZone) ? timeZone.trim() : DEFAULT_CONTROLLER_TIMEZONE;
  if (tz === 'UTC' || tz === 'Etc/UTC' || tz === 'GMT') {
    return probe;
  }

  const targetWallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  let guessMs = targetWallUtcMs;

  // Two-pass fixed-point iteration resolves IANA offset including DST shifts
  for (let i = 0; i < 3; i++) {
    const zp = getZonedParts(new Date(guessMs), tz);
    const actualWallUtcMs = Date.UTC(zp.year, zp.month - 1, zp.day, zp.hour, zp.minute, zp.second);
    const diffMs = targetWallUtcMs - actualWallUtcMs;
    if (diffMs === 0) break;
    guessMs += diffMs;
  }

  return new Date(guessMs);
}

/**
 * Extracts `YYYY-MM-DD` in `timeZone` for any UTC ISO string or Date.
 */
export function utcIsoToLocalDate(utcIsoOrDate: string | Date, timeZone: string): string {
  const dt = utcIsoOrDate instanceof Date ? utcIsoOrDate : new Date(utcIsoOrDate);
  if (Number.isNaN(dt.getTime())) {
    return typeof utcIsoOrDate === 'string' ? utcIsoOrDate.slice(0, 10) : new Date().toISOString().slice(0, 10);
  }
  const zp = getZonedParts(dt, timeZone);
  return `${String(zp.year).padStart(4, '0')}-${String(zp.month).padStart(2, '0')}-${String(zp.day).padStart(2, '0')}`;
}

/**
 * Extracts `YYYY-MM-DD HH:00` in `timeZone` for any UTC ISO string or Date.
 */
export function utcIsoToLocalDateHour(utcIsoOrDate: string | Date, timeZone: string): {
  localDate: string;
  hour: number;
  dateHourKey: string;
} {
  const dt = utcIsoOrDate instanceof Date ? utcIsoOrDate : new Date(utcIsoOrDate);
  if (Number.isNaN(dt.getTime())) {
    const d = typeof utcIsoOrDate === 'string' ? utcIsoOrDate.slice(0, 10) : '1970-01-01';
    return { localDate: d, hour: 0, dateHourKey: `${d} 00:00` };
  }
  const zp = getZonedParts(dt, timeZone);
  const localDate = `${String(zp.year).padStart(4, '0')}-${String(zp.month).padStart(2, '0')}-${String(zp.day).padStart(2, '0')}`;
  return {
    localDate,
    hour: zp.hour,
    dateHourKey: `${localDate} ${String(zp.hour).padStart(2, '0')}:00`,
  };
}

export function getLocalHourFromIso(utcIsoOrDate: string | Date, timeZone: string): string {
  const dt = utcIsoOrDate instanceof Date ? utcIsoOrDate : new Date(utcIsoOrDate);
  if (Number.isNaN(dt.getTime())) {
    return typeof utcIsoOrDate === 'string' && utcIsoOrDate.length >= 13
      ? utcIsoOrDate.slice(11, 13)
      : '00';
  }
  const zp = getZonedParts(dt, timeZone);
  return String(zp.hour).padStart(2, '0');
}

export function isAfterHoursIso(startedAtIso: string, timeZone: string): boolean {
  const dt = new Date(startedAtIso);
  if (Number.isNaN(dt.getTime())) return false;
  const zp = getZonedParts(dt, timeZone);
  return zp.weekday === 0 || zp.weekday === 6 || zp.hour < 7 || zp.hour >= 20;
}

