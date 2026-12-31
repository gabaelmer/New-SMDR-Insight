import { db } from './db.ts';
import { getControllerTimeZone, isValidCalendarIsoDate, utcIsoToLocalDate } from './smdr/timezone.ts';

export interface BillingPeriodSummary {
  id: number;
  period_code: string;
  start_date: string;
  end_date: string;
  status: string;
}

export class LockedPeriodConflictError extends Error {
  statusCode = 409;
  periodCode?: string;
  constructor(message: string, periodCode?: string) {
    super(message);
    this.name = 'LockedPeriodConflictError';
    this.periodCode = periodCode;
  }
}

export const OPEN_PERIOD_CALL_PREDICATE = `
  COALESCE(bp.status, 'open') = 'open'
  AND NOT EXISTS (
    SELECT 1 FROM billing_periods bp_lock
    WHERE bp_lock.status = 'locked'
      AND COALESCE(
        NULLIF(TRIM(lc.local_business_date), ''),
        local_date_tz(
          lc.started_at,
          (SELECT COALESCE(NULLIF(TRIM(p_lbd.timezone), ''), NULLIF(TRIM(s_lbd.timezone), ''), NULLIF(TRIM(e_lbd.timezone), ''), 'Asia/Manila')
           FROM pbx_systems p_lbd
           LEFT JOIN sites s_lbd ON s_lbd.id = COALESCE(lc.site_id, p_lbd.site_id)
           LEFT JOIN enterprises e_lbd ON e_lbd.id = s_lbd.enterprise_id
           WHERE p_lbd.id = lc.pbx_id)
        )
      ) >= bp_lock.start_date
      AND COALESCE(
        NULLIF(TRIM(lc.local_business_date), ''),
        local_date_tz(
          lc.started_at,
          (SELECT COALESCE(NULLIF(TRIM(p_lbd.timezone), ''), NULLIF(TRIM(s_lbd.timezone), ''), NULLIF(TRIM(e_lbd.timezone), ''), 'Asia/Manila')
           FROM pbx_systems p_lbd
           LEFT JOIN sites s_lbd ON s_lbd.id = COALESCE(lc.site_id, p_lbd.site_id)
           LEFT JOIN enterprises e_lbd ON e_lbd.id = s_lbd.enterprise_id
           WHERE p_lbd.id = lc.pbx_id)
        )
      ) <= bp_lock.end_date
  )
`;

export function deriveCallLocalBusinessDate(pbxId: number, startedAtIso: string, storedLocalDate?: string | null): string {
  const trimmed = storedLocalDate?.trim();
  if (trimmed && isValidCalendarIsoDate(trimmed)) {
    return trimmed;
  }
  const tz = getControllerTimeZone(pbxId);
  return utcIsoToLocalDate(startedAtIso, tz);
}

export function getLockedPeriodForDate(localDateIso: string): BillingPeriodSummary | null {
  const datePart = localDateIso.slice(0, 10);
  const row = db
    .prepare(
      `SELECT id, period_code, start_date, end_date, status
       FROM billing_periods
       WHERE status = 'locked' AND start_date <= ? AND end_date >= ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(datePart, datePart) as BillingPeriodSummary | undefined;
  return row ?? null;
}

export function getBillingPeriodForDate(localDateIso: string): BillingPeriodSummary | null {
  const datePart = localDateIso.slice(0, 10);
  const row = db
    .prepare(
      `SELECT id, period_code, start_date, end_date, status
       FROM billing_periods
       WHERE start_date <= ? AND end_date >= ?
       ORDER BY CASE WHEN status = 'locked' THEN 0 ELSE 1 END, id DESC
       LIMIT 1`
    )
    .get(datePart, datePart) as BillingPeriodSummary | undefined;
  return row ?? null;
}

export function isLogicalCallLocked(callId: number): {
  locked: boolean;
  periodId?: number;
  periodCode?: string;
} {
  const row = db
    .prepare(
      `SELECT lc.id, lc.pbx_id, lc.started_at, lc.local_business_date, lc.billing_period_id,
              bp.status as linked_status, bp.period_code as linked_code
       FROM logical_calls lc
       LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
       WHERE lc.id = ?`
    )
    .get(callId) as
    | {
        id: number;
        pbx_id: number;
        started_at: string;
        local_business_date: string | null;
        billing_period_id: number | null;
        linked_status: string | null;
        linked_code: string | null;
      }
    | undefined;

  if (!row) return { locked: false };
  if (row.linked_status === 'locked') {
    return {
      locked: true,
      periodId: row.billing_period_id ?? undefined,
      periodCode: row.linked_code ?? undefined,
    };
  }
  const localDate = deriveCallLocalBusinessDate(row.pbx_id, row.started_at, row.local_business_date);
  const lockedByDate = getLockedPeriodForDate(localDate);
  if (lockedByDate) {
    return {
      locked: true,
      periodId: lockedByDate.id,
      periodCode: lockedByDate.period_code,
    };
  }
  return { locked: false };
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function getLockedDateBounds(): { minStart: string; maxEnd: string } | null {
  const row = db
    .prepare("SELECT MIN(start_date) as minStart, MAX(end_date) as maxEnd FROM billing_periods WHERE status = 'locked'")
    .get() as { minStart: string | null; maxEnd: string | null } | undefined;
  if (!row?.minStart || !row?.maxEnd) return null;
  return { minStart: row.minStart, maxEnd: row.maxEnd };
}

export function hasLockedReferencesForEntity(
  entityType: 'site_id' | 'pbx_id' | 'department_id' | 'cost_center_id' | 'trunk_group_id',
  entityId: number
): { locked: boolean; periodCode?: string; count: number } {
  const lockedJoin = `
    LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
    WHERE (
      bp.status = 'locked'
      OR (
        NULLIF(TRIM(lc.local_business_date), '') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM billing_periods bp_lock
          WHERE bp_lock.status = 'locked'
            AND TRIM(lc.local_business_date) >= bp_lock.start_date
            AND TRIM(lc.local_business_date) <= bp_lock.end_date
        )
      )
    )
  `;

  const periodCodeExpr = `COALESCE(bp.period_code, (
    SELECT bp_lock.period_code FROM billing_periods bp_lock
    WHERE bp_lock.status = 'locked'
      AND TRIM(lc.local_business_date) >= bp_lock.start_date
      AND TRIM(lc.local_business_date) <= bp_lock.end_date
    ORDER BY bp_lock.id DESC LIMIT 1
  ))`;

  let entityCond = '';
  let params: unknown[] = [];

  if (entityType === 'site_id') {
    entityCond = `(
      lc.site_id = ?
      OR lc.department_id IN (SELECT id FROM departments WHERE site_id = ?)
      OR lc.employee_id IN (
        SELECT id FROM employees
        WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?)
      )
      OR lc.cost_center_id IN (SELECT id FROM cost_centers WHERE department_id IN (SELECT id FROM departments WHERE site_id = ?))
    )`;
    params = [entityId, entityId, entityId, entityId, entityId];
  } else if (entityType === 'department_id') {
    entityCond = 'lc.department_id = ?';
    params = [entityId];
  } else if (entityType === 'cost_center_id') {
    entityCond = 'lc.cost_center_id = ?';
    params = [entityId];
  } else if (entityType === 'trunk_group_id') {
    entityCond = 'lc.trunk_group_id = ?';
    params = [entityId];
  } else {
    entityCond = 'lc.pbx_id = ?';
    params = [entityId];
  }

  const row = db
    .prepare(
      `SELECT COUNT(*) as cnt, MIN(${periodCodeExpr}) as period_code
       FROM logical_calls lc
       ${lockedJoin}
         AND ${entityCond}`
    )
    .get(...params) as { cnt: number; period_code: string | null } | undefined;
  if ((row?.cnt ?? 0) > 0) {
    return { locked: true, count: row!.cnt, periodCode: row?.period_code ?? undefined };
  }

  const bounds = getLockedDateBounds();
  if (bounds) {
    const legacyCandidates = db
      .prepare(
        `SELECT lc.pbx_id, lc.started_at
         FROM logical_calls lc
         WHERE NULLIF(TRIM(lc.local_business_date), '') IS NULL
           AND substr(lc.started_at, 1, 10) BETWEEN ? AND ?
           AND ${entityCond}`
      )
      .all(shiftIsoDate(bounds.minStart, -1), shiftIsoDate(bounds.maxEnd, 1), ...params) as Array<{
      pbx_id: number;
      started_at: string;
    }>;

    let legacyLockedCount = 0;
    let firstPeriodCode: string | undefined;
    for (const c of legacyCandidates) {
      const localDate = deriveCallLocalBusinessDate(c.pbx_id, c.started_at, null);
      const lockedByDate = getLockedPeriodForDate(localDate);
      if (lockedByDate) {
        legacyLockedCount += 1;
        if (!firstPeriodCode || lockedByDate.period_code < firstPeriodCode) {
          firstPeriodCode = lockedByDate.period_code;
        }
      }
    }
    if (legacyLockedCount > 0) {
      return { locked: true, count: legacyLockedCount, periodCode: firstPeriodCode };
    }
  }

  if (entityType === 'department_id' || entityType === 'site_id') {
    const adjSql =
      entityType === 'department_id'
        ? `SELECT COUNT(*) as cnt, MIN(bp.period_code) as period_code
           FROM billing_adjustments ba
           JOIN billing_periods bp ON bp.id = ba.billing_period_id
           WHERE bp.status = 'locked' AND ba.department_id = ?`
        : `SELECT COUNT(*) as cnt, MIN(bp.period_code) as period_code
           FROM billing_adjustments ba
           JOIN billing_periods bp ON bp.id = ba.billing_period_id
           WHERE bp.status = 'locked'
             AND (ba.department_id IN (SELECT id FROM departments WHERE site_id = ?)
                  OR ba.employee_id IN (
                    SELECT id FROM employees
                    WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?)
                  ))`;
    const adjParams = entityType === 'department_id' ? [entityId] : [entityId, entityId, entityId];
    const adjRow = db.prepare(adjSql).get(...adjParams) as { cnt: number; period_code: string | null } | undefined;
    if ((adjRow?.cnt ?? 0) > 0) {
      return { locked: true, count: adjRow!.cnt, periodCode: adjRow?.period_code ?? undefined };
    }
  }

  return { locked: false, count: 0 };
}

export function isRateEntityLocked(
  kind: 'plan' | 'version' | 'pattern',
  id: number
): { locked: boolean; periodCode?: string } {
  const whereClause =
    kind === 'pattern'
      ? 'cc.digit_pattern_id = ?'
      : kind === 'version'
      ? '(cc.rate_version_id = ? OR cc.digit_pattern_id IN (SELECT id FROM digit_patterns WHERE rate_version_id = ?))'
      : `(cc.tariff_plan_id = ?
          OR cc.rate_version_id IN (SELECT id FROM rate_versions WHERE tariff_plan_id = ?)
          OR cc.digit_pattern_id IN (
            SELECT dp.id FROM digit_patterns dp JOIN rate_versions rv ON rv.id = dp.rate_version_id WHERE rv.tariff_plan_id = ?
          ))`;
  const params = kind === 'pattern' ? [id] : kind === 'version' ? [id, id] : [id, id, id];

  const row = db
    .prepare(
      `SELECT COUNT(*) as cnt, MIN(COALESCE(bp.period_code, (
                SELECT bp_lock.period_code FROM billing_periods bp_lock
                WHERE bp_lock.status = 'locked'
                  AND TRIM(lc.local_business_date) >= bp_lock.start_date
                  AND TRIM(lc.local_business_date) <= bp_lock.end_date
                ORDER BY bp_lock.id DESC LIMIT 1
              ))) as period_code
       FROM call_charges cc
       JOIN logical_calls lc ON lc.id = cc.logical_call_id
       LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
       WHERE (${whereClause})
         AND (
           bp.status = 'locked'
           OR (
             NULLIF(TRIM(lc.local_business_date), '') IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM billing_periods bp_lock
               WHERE bp_lock.status = 'locked'
                 AND TRIM(lc.local_business_date) >= bp_lock.start_date
                 AND TRIM(lc.local_business_date) <= bp_lock.end_date
             )
           )
         )`
    )
    .get(...params) as { cnt: number; period_code: string | null } | undefined;

  if ((row?.cnt ?? 0) > 0) {
    return { locked: true, periodCode: row?.period_code ?? undefined };
  }

  const bounds = getLockedDateBounds();
  if (bounds) {
    const legacyCandidates = db
      .prepare(
        `SELECT lc.pbx_id, lc.started_at
         FROM call_charges cc
         JOIN logical_calls lc ON lc.id = cc.logical_call_id
         WHERE (${whereClause})
           AND NULLIF(TRIM(lc.local_business_date), '') IS NULL
           AND substr(lc.started_at, 1, 10) BETWEEN ? AND ?`
      )
      .all(...params, shiftIsoDate(bounds.minStart, -1), shiftIsoDate(bounds.maxEnd, 1)) as Array<{
      pbx_id: number;
      started_at: string;
    }>;

    let firstPeriodCode: string | undefined;
    for (const c of legacyCandidates) {
      const localDate = deriveCallLocalBusinessDate(c.pbx_id, c.started_at, null);
      const lockedByDate = getLockedPeriodForDate(localDate);
      if (lockedByDate && (!firstPeriodCode || lockedByDate.period_code < firstPeriodCode)) {
        firstPeriodCode = lockedByDate.period_code;
      }
    }
    if (firstPeriodCode) {
      return { locked: true, periodCode: firstPeriodCode };
    }
  }

  return { locked: false };
}
