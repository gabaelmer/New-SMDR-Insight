import { db } from './db.ts';
import { deriveCallLocalBusinessDate, getLockedPeriodForDate } from './periodLocks.ts';
import { isTrunkIdentifier } from './smdr/classifier.ts';
import { getControllerTimeZone, isValidCalendarIsoDate, utcIsoToLocalDate } from './smdr/timezone.ts';

export { isValidCalendarIsoDate };

export function getPbxTodayIso(pbxId: number, referenceNow: Date = new Date()): string {
  return utcIsoToLocalDate(referenceNow, getControllerTimeZone(pbxId));
}

export interface ExtensionOwnerMatch {
  extensionId: number;
  employeeId: number;
  employeeName: string;
  departmentId: number | null;
  departmentName: string | null;
  costCenterId: number | null;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export interface UnknownExtensionRegistryRow {
  id: number;
  pbxId: number;
  pbxName: string;
  siteId: number;
  siteName: string;
  extensionNumber: string;
  firstSeenAt: string;
  lastSeenAt: string;
  totalCallCount: number;
  assignmentStatus: 'unassigned' | 'resolved';
  exceptionCode: 'missing_directory' | 'unassigned';
  exceptionReason: string;
  directoryLabel: string | null;
  resolvedExtensionId: number | null;
  resolvedEmployeeId: number | null;
  resolvedEmployeeName: string | null;
  resolvedAt: string | null;
}

const SYSTEM_TOKENS = new Set(['SYSTEM', 'UNKNOWN', 'EVENT', 'NONE', '-', '—']);

/**
 * Determines whether a party token represents an internal PBX extension rather
 * than a trunk identifier (T001, X010, CO12, C1), system label, or external PSTN/mobile number.
 */
export function isInternalExtensionToken(
  rawValue: string | null | undefined,
  knownExtensionSet?: Set<string>,
  destinationType?: string | null
): boolean {
  const val = (rawValue ?? '').trim();
  if (!val) return false;
  const upper = val.toUpperCase();
  if (SYSTEM_TOKENS.has(upper)) return false;
  if (isTrunkIdentifier(val)) return false;
  if (val.includes('@') || /^sip:/i.test(val)) return false;
  if (knownExtensionSet?.has(val)) return true;
  if (/^\+/.test(val) || /^00\d+/.test(val)) return false;
  if (destinationType === 'SPECIAL_SERVICE' && /^(911|117|143|122|166)$/.test(val)) {
    return false;
  }
  return /^\d{2,6}$/.test(val);
}

/**
 * Formats an internal extension as `Employee Name (Extension Number)` when assigned,
 * or leaves unassigned internal extensions, external phone numbers, and trunks as-is.
 */
export function formatPartyDisplay(rawValue: string | null | undefined, employeeName: string | null | undefined): string {
  const raw = (rawValue ?? '').trim();
  if (!raw) return '';
  const name = (employeeName ?? '').trim();
  if (!name) return raw;
  return `${name} (${raw})`;
}

export function subtractOneIsoDay(isoDate: string): string {
  const dt = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDate.slice(0, 10);
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

/**
 * Resolves the date-effective owner of `(pbxId, extensionNumber)` on `callDateIso`.
 * Does NOT register unknown extensions; pure read lookup.
 */
export function resolveExtensionOwner(
  pbxId: number,
  extensionNumber: string | null | undefined,
  callDateIso: string
): ExtensionOwnerMatch | null {
  const extNum = (extensionNumber ?? '').trim();
  if (!extNum || isTrunkIdentifier(extNum) || SYSTEM_TOKENS.has(extNum.toUpperCase())) {
    return null;
  }
  const trimmedDate = callDateIso.trim();
  let datePart: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
    datePart = trimmedDate;
  } else {
    const parsedDt = new Date(trimmedDate);
    datePart = Number.isNaN(parsedDt.getTime())
      ? trimmedDate.slice(0, 10)
      : utcIsoToLocalDate(trimmedDate, getControllerTimeZone(pbxId));
  }
  const row = db
    .prepare(
      `SELECT ext.id as extension_id,
              emp.id as employee_id,
              emp.full_name as employee_name,
              emp.department_id,
              d.name as department_name,
              emp.cost_center_id,
              ea.effective_from,
              ea.effective_to
       FROM extensions ext
       JOIN extension_assignments ea ON ea.extension_id = ext.id
       JOIN employees emp ON emp.id = ea.employee_id
       LEFT JOIN departments d ON d.id = emp.department_id
       WHERE ext.pbx_id = ? AND TRIM(ext.extension_number) = ?
         AND ea.effective_from <= ?
         AND (ea.effective_to IS NULL OR ea.effective_to >= ?)
         AND (ea.effective_to IS NULL OR ea.effective_to >= ea.effective_from)
       ORDER BY ea.effective_from DESC, ea.id DESC
       LIMIT 1`
    )
    .get(pbxId, extNum, datePart, datePart) as
    | {
        extension_id: number;
        employee_id: number;
        employee_name: string;
        department_id: number | null;
        department_name: string | null;
        cost_center_id: number | null;
        effective_from: string;
        effective_to: string | null;
      }
    | undefined;

  if (!row) return null;
  return {
    extensionId: row.extension_id,
    employeeId: row.employee_id,
    employeeName: row.employee_name,
    departmentId: row.department_id ?? null,
    departmentName: row.department_name ?? null,
    costCenterId: row.cost_center_id ?? null,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to ?? null,
  };
}

/**
 * Checks whether `(pbxId, extensionNumber)` has an active assignment effective on `asOfDateIso`
 * (defaults to controller-local today). Future-dated assignments are excluded until their start date.
 */
export function getActiveExtensionAssignment(
  pbxId: number,
  extensionNumber: string,
  asOfDateIso?: string
): { extensionId: number; employeeId: number; employeeName: string; effectiveFrom: string; effectiveTo: string | null } | null {
  const trimmedAsOf = asOfDateIso?.trim();
  const asOf = trimmedAsOf && isValidCalendarIsoDate(trimmedAsOf) ? trimmedAsOf : getPbxTodayIso(pbxId);
  const row = db
    .prepare(
      `SELECT ext.id as extension_id, ea.employee_id, emp.full_name as employee_name, ea.effective_from, ea.effective_to
       FROM extensions ext
       JOIN extension_assignments ea ON ea.extension_id = ext.id
       JOIN employees emp ON emp.id = ea.employee_id
       WHERE ext.pbx_id = ? AND TRIM(ext.extension_number) = ?
         AND ea.effective_from <= ?
         AND (ea.effective_to IS NULL OR ea.effective_to >= ?)
         AND (ea.effective_to IS NULL OR ea.effective_to >= ea.effective_from)
       ORDER BY ea.effective_from DESC, ea.id DESC
       LIMIT 1`
    )
    .get(pbxId, extensionNumber.trim(), asOf, asOf) as
    | { extension_id: number; employee_id: number; employee_name: string; effective_from: string; effective_to: string | null }
    | undefined;

  if (!row) return null;
  return {
    extensionId: row.extension_id,
    employeeId: row.employee_id,
    employeeName: row.employee_name,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to ?? null,
  };
}

/**
 * Registers or updates unknown/unassigned internal extensions detected during SMDR ingestion.
 * Deduplicates by `(pbx_id, extension_number)` and avoids double-counting multi-leg calls
 * on the same `logical_call_id`.
 */
export function recordUnknownExtensionsForCall(params: {
  pbxId: number;
  logicalCallId: number;
  isNewLogicalCall: boolean;
  startedAtIso: string;
  destinationType?: string | null;
  candidateExtensions: Array<string | null | undefined>;
}): void {
  const knownExtRows = db
    .prepare('SELECT TRIM(extension_number) as ext FROM extensions WHERE pbx_id = ?')
    .all(params.pbxId) as Array<{ ext: string }>;
  const knownExtSet = new Set(knownExtRows.map((r) => r.ext));

  const seenTokens = new Set<string>();
  for (const raw of params.candidateExtensions) {
    const ext = (raw ?? '').trim();
    if (!ext || seenTokens.has(ext)) continue;
    if (!isInternalExtensionToken(ext, knownExtSet, params.destinationType)) continue;
    seenTokens.add(ext);

    const ownerOnDate = resolveExtensionOwner(params.pbxId, ext, params.startedAtIso);
    if (ownerOnDate) continue;

    // If the extension currently has an active holder today (even if historical call pre-dates it),
    // track historical call exception via unassigned_on_date without re-opening active unknown registry
    const activeToday = getActiveExtensionAssignment(params.pbxId, ext);
    if (activeToday) continue;

    let alreadyCountedOnCall = false;
    if (!params.isNewLogicalCall) {
      const priorLeg = db
        .prepare(
          `SELECT 1 FROM call_legs
           WHERE logical_call_id = ?
             AND (TRIM(calling_party) = ? OR TRIM(called_party) = ? OR TRIM(COALESCE(third_party, '')) = ?)
           LIMIT 1`
        )
        .get(params.logicalCallId, ext, ext, ext);
      alreadyCountedOnCall = Boolean(priorLeg);
    }

    const inc = alreadyCountedOnCall ? 0 : 1;
    db.prepare(
      `INSERT INTO unknown_extensions (
         pbx_id, extension_number, first_seen_at, last_seen_at, total_call_count,
         assignment_status, resolved_extension_id, resolved_employee_id, resolved_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'unassigned', NULL, NULL, NULL, datetime('now'))
       ON CONFLICT(pbx_id, extension_number) DO UPDATE SET
         first_seen_at = CASE WHEN excluded.first_seen_at < unknown_extensions.first_seen_at THEN excluded.first_seen_at ELSE unknown_extensions.first_seen_at END,
         last_seen_at = CASE WHEN excluded.last_seen_at > unknown_extensions.last_seen_at THEN excluded.last_seen_at ELSE unknown_extensions.last_seen_at END,
         total_call_count = unknown_extensions.total_call_count + ?,
         assignment_status = 'unassigned',
         resolved_employee_id = NULL,
         resolved_at = NULL,
         updated_at = datetime('now')`
    ).run(params.pbxId, ext, params.startedAtIso, params.startedAtIso, Math.max(1, inc), inc);
  }
}

/**
 * Re-synchronizes the `unknown_extensions` status for a specific `(pbxId, extensionNumber)`
 * after extension creation, assignment, unassignment, or deletion.
 */
export function syncUnknownExtensionRegistryState(pbxId: number, extensionNumber: string): void {
  const ext = extensionNumber.trim();
  if (!ext) return;

  const active = getActiveExtensionAssignment(pbxId, ext);
  const existing = db
    .prepare('SELECT id FROM unknown_extensions WHERE pbx_id = ? AND TRIM(extension_number) = ?')
    .get(pbxId, ext) as { id: number } | undefined;

  if (active) {
    if (existing) {
      db.prepare(
        `UPDATE unknown_extensions
         SET assignment_status = 'resolved',
             resolved_extension_id = ?,
             resolved_employee_id = ?,
             resolved_at = COALESCE(resolved_at, datetime('now')),
             updated_at = datetime('now')
         WHERE id = ?`
      ).run(active.extensionId, active.employeeId, existing.id);
    }
    return;
  }

  // No current active assignment: check if any historical calls exist for this extension
  const extRow = db
    .prepare('SELECT id FROM extensions WHERE pbx_id = ? AND TRIM(extension_number) = ?')
    .get(pbxId, ext) as { id: number } | undefined;

  const stats = db
    .prepare(
      `SELECT COUNT(DISTINCT lc.id) as cnt,
              MIN(COALESCE(NULLIF(TRIM(lc.local_business_date), ''), local_date_tz(lc.started_at, (SELECT COALESCE(NULLIF(TRIM(p_lbd.timezone), ''), NULLIF(TRIM(s_lbd.timezone), ''), NULLIF(TRIM(e_lbd.timezone), ''), 'Asia/Manila') FROM pbx_systems p_lbd LEFT JOIN sites s_lbd ON s_lbd.id = COALESCE(lc.site_id, p_lbd.site_id) LEFT JOIN enterprises e_lbd ON e_lbd.id = s_lbd.enterprise_id WHERE p_lbd.id = lc.pbx_id)))) as first_seen,
              MAX(COALESCE(NULLIF(TRIM(lc.local_business_date), ''), local_date_tz(lc.started_at, (SELECT COALESCE(NULLIF(TRIM(p_lbd.timezone), ''), NULLIF(TRIM(s_lbd.timezone), ''), NULLIF(TRIM(e_lbd.timezone), ''), 'Asia/Manila') FROM pbx_systems p_lbd LEFT JOIN sites s_lbd ON s_lbd.id = COALESCE(lc.site_id, p_lbd.site_id) LEFT JOIN enterprises e_lbd ON e_lbd.id = s_lbd.enterprise_id WHERE p_lbd.id = lc.pbx_id)))) as last_seen
       FROM logical_calls lc
       LEFT JOIN call_legs cl ON cl.logical_call_id = lc.id
       WHERE lc.pbx_id = ?
         AND lc.employee_id IS NULL
         AND (
           TRIM(COALESCE(lc.extension_number, '')) = ?
           OR TRIM(lc.calling_party) = ?
           OR TRIM(lc.called_party) = ?
           OR TRIM(COALESCE(cl.third_party, '')) = ?
         )`
    )
    .get(pbxId, ext, ext, ext, ext) as
    | { cnt: number; first_seen: string | null; last_seen: string | null }
    | undefined;

  if (existing) {
    db.prepare(
      `UPDATE unknown_extensions
       SET assignment_status = 'unassigned',
           resolved_extension_id = ?,
           resolved_employee_id = NULL,
           resolved_at = NULL,
           total_call_count = CASE WHEN ? > total_call_count THEN ? ELSE total_call_count END,
           first_seen_at = COALESCE(?, first_seen_at),
           last_seen_at = COALESCE(?, last_seen_at),
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      extRow?.id ?? null,
      stats?.cnt ?? 0,
      stats?.cnt ?? 0,
      stats?.first_seen ?? null,
      stats?.last_seen ?? null,
      existing.id
    );
  } else if (stats && stats.cnt > 0 && stats.first_seen && stats.last_seen) {
    const knownExtSet = extRow ? new Set([ext]) : undefined;
    if (isInternalExtensionToken(ext, knownExtSet)) {
      db.prepare(
        `INSERT OR IGNORE INTO unknown_extensions (
           pbx_id, extension_number, first_seen_at, last_seen_at, total_call_count,
           assignment_status, resolved_extension_id, resolved_employee_id, resolved_at
         ) VALUES (?, ?, ?, ?, ?, 'unassigned', ?, NULL, NULL)`
      ).run(pbxId, ext, stats.first_seen, stats.last_seen, stats.cnt, extRow?.id ?? null);
    }
  }
}

export class ExtensionAssignmentConflictError extends Error {
  statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ExtensionAssignmentConflictError';
  }
}

export class ExtensionValidationError extends Error {
  statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ExtensionValidationError';
  }
}

/**
 * Centralized workflow for assigning (or reassigning) an extension to an employee:
 * - Creates the `extensions` row if missing
 * - Validates against conflicting active assignments unless `allowReassign` is true
 * - Archives prior open assignment without overlapping dates
 * - Resolves matching `unknown_extensions` entries
 * - Automatically resolves applicable unassigned historical `logical_calls` without
 *   modifying raw SMDR text, `call_charges`, or finalized/locked billing period finances
 */
export function assignExtensionToEmployee(params: {
  pbxId: number;
  extensionId?: number;
  extensionNumber?: string;
  employeeId: number;
  effectiveFrom?: string;
  label?: string;
  extensionType?: 'station' | 'hunt' | 'fax' | 'conference' | 'hotdesk';
  applyToHistoricalUnassigned?: boolean;
  allowReassign?: boolean;
}): {
  extensionId: number;
  extensionNumber: string;
  effectiveFrom: string;
  resolvedCallCount: number;
  archivedPreviousHolder: boolean;
} {
  const todayIso = getPbxTodayIso(
    params.extensionId
      ? ((db.prepare('SELECT pbx_id FROM extensions WHERE id = ?').get(params.extensionId) as { pbx_id: number } | undefined)?.pbx_id ?? params.pbxId)
      : params.pbxId
  );

  const emp = db
    .prepare('SELECT id, full_name, department_id, cost_center_id FROM employees WHERE id = ?')
    .get(params.employeeId) as
    | { id: number; full_name: string; department_id: number | null; cost_center_id: number | null }
    | undefined;
  if (!emp) {
    throw new ExtensionValidationError('Selected employee not found.');
  }

  let extRow: { id: number; pbx_id: number; extension_number: string } | undefined;
  if (params.extensionId) {
    extRow = db
      .prepare('SELECT id, pbx_id, extension_number FROM extensions WHERE id = ?')
      .get(params.extensionId) as typeof extRow;
  } else if (params.extensionNumber) {
    extRow = db
      .prepare('SELECT id, pbx_id, extension_number FROM extensions WHERE pbx_id = ? AND TRIM(extension_number) = ?')
      .get(params.pbxId, params.extensionNumber.trim()) as typeof extRow;
  }

  const targetPbxId = extRow?.pbx_id ?? params.pbxId;
  const targetExtNum = (extRow?.extension_number ?? params.extensionNumber ?? '').trim();
  if (!targetExtNum) {
    throw new ExtensionValidationError('Extension number is required.');
  }

  return db.transaction(() => {
    let extId = extRow?.id;
    if (!extId) {
      const ins = db
        .prepare('INSERT INTO extensions (pbx_id, extension_number, label, extension_type) VALUES (?, ?, ?, ?)')
        .run(targetPbxId, targetExtNum, params.label?.trim() || emp.full_name, params.extensionType ?? 'station');
      extId = Number(ins.lastInsertRowid);
    }

    let effectiveFrom = params.effectiveFrom?.trim() || '';
    if (effectiveFrom && !isValidCalendarIsoDate(effectiveFrom)) {
      throw new ExtensionValidationError(`Invalid calendar date "${effectiveFrom}". Expected valid YYYY-MM-DD.`);
    }

    const historyCount = (
      db
        .prepare(
          'SELECT COUNT(*) as c FROM extension_assignments WHERE extension_id = ? AND (effective_to IS NULL OR effective_to >= effective_from)'
        )
        .get(extId) as { c: number }
    ).c;

    if (!effectiveFrom) {
      if (historyCount === 0 && params.applyToHistoricalUnassigned !== false) {
        const earliest = db
          .prepare(
            `SELECT MIN(COALESCE(NULLIF(TRIM(lc.local_business_date), ''), local_date_tz(lc.started_at, (SELECT COALESCE(NULLIF(TRIM(p_lbd.timezone), ''), NULLIF(TRIM(s_lbd.timezone), ''), NULLIF(TRIM(e_lbd.timezone), ''), 'Asia/Manila') FROM pbx_systems p_lbd LEFT JOIN sites s_lbd ON s_lbd.id = COALESCE(lc.site_id, p_lbd.site_id) LEFT JOIN enterprises e_lbd ON e_lbd.id = s_lbd.enterprise_id WHERE p_lbd.id = lc.pbx_id)))) as min_date
             FROM logical_calls lc
             WHERE lc.pbx_id = ?
               AND lc.employee_id IS NULL
               AND (
                 TRIM(COALESCE(lc.extension_number, '')) = ?
                 OR (lc.direction = 'INBOUND' AND TRIM(lc.called_party) = ?)
                 OR (lc.direction != 'INBOUND' AND TRIM(lc.calling_party) = ?)
               )`
          )
          .get(targetPbxId, targetExtNum, targetExtNum, targetExtNum) as { min_date: string | null } | undefined;
        effectiveFrom =
          earliest?.min_date && /^\d{4}-\d{2}-\d{2}$/.test(earliest.min_date) && earliest.min_date < '2000-01-01'
            ? earliest.min_date
            : '2000-01-01';
      } else {
        effectiveFrom = todayIso;
      }
    }

    const activeCovering = db
      .prepare(
        `SELECT ea.id, ea.employee_id, ea.effective_from, ea.effective_to, emp.full_name as employee_name
         FROM extension_assignments ea
         JOIN employees emp ON emp.id = ea.employee_id
         WHERE ea.extension_id = ?
           AND ea.effective_from <= ?
           AND (ea.effective_to IS NULL OR ea.effective_to >= ?)
           AND (ea.effective_to IS NULL OR ea.effective_to >= ea.effective_from)
         ORDER BY ea.effective_from DESC, ea.id DESC
         LIMIT 1`
      )
      .get(extId, effectiveFrom, effectiveFrom) as
      | { id: number; employee_id: number; effective_from: string; effective_to: string | null; employee_name: string }
      | undefined;

    if (activeCovering && activeCovering.employee_id !== params.employeeId && params.allowReassign === false) {
      throw new ExtensionAssignmentConflictError(
        `Extension ${targetExtNum} is already actively assigned to ${activeCovering.employee_name} on ${effectiveFrom}.`
      );
    }

    const nextFuture = db
      .prepare(
        `SELECT ea.id, ea.employee_id, ea.effective_from
         FROM extension_assignments ea
         WHERE ea.extension_id = ?
           AND ea.effective_from > ?
           AND (ea.effective_to IS NULL OR ea.effective_to >= ea.effective_from)
         ORDER BY ea.effective_from ASC, ea.id ASC
         LIMIT 1`
      )
      .get(extId, effectiveFrom) as { id: number; employee_id: number; effective_from: string } | undefined;

    let archivedPreviousHolder = false;
    if (!activeCovering || activeCovering.employee_id !== params.employeeId) {
      if (activeCovering) {
        if (effectiveFrom < activeCovering.effective_from) {
          throw new ExtensionAssignmentConflictError(
            `Effective date ${effectiveFrom} cannot be earlier than the current holder's start date (${activeCovering.effective_from}).`
          );
        }
        // Always close prior holder at effectiveFrom - 1 so there is zero overlap on effectiveFrom (including same-day replacements)
        const closeDate = subtractOneIsoDay(effectiveFrom);
        db.prepare('UPDATE extension_assignments SET effective_to = ? WHERE id = ?').run(closeDate, activeCovering.id);
        archivedPreviousHolder = true;
      }

      const boundedEffectiveTo = nextFuture ? subtractOneIsoDay(nextFuture.effective_from) : null;
      db.prepare(
        'INSERT INTO extension_assignments (extension_id, employee_id, effective_from, effective_to) VALUES (?, ?, ?, ?)'
      ).run(extId, params.employeeId, effectiveFrom, boundedEffectiveTo);
    }

    // Only resolve unknown_extensions immediately when this assignment is actually effective today
    syncUnknownExtensionRegistryState(targetPbxId, targetExtNum);

    // Automatically resolve applicable unassigned historical logical_calls
    let resolvedCallCount = 0;
    if (params.applyToHistoricalUnassigned !== false) {
      const newRowEndBound = nextFuture ? subtractOneIsoDay(nextFuture.effective_from) : null;
      const shiftIsoDate = (iso: string, deltaDays: number): string => {
        const dt = new Date(`${iso}T00:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() + deltaDays);
        return dt.toISOString().slice(0, 10);
      };
      const wideStart = shiftIsoDate(effectiveFrom, -1);
      const wideEnd = newRowEndBound ? shiftIsoDate(newRowEndBound, 1) : null;

      const otherAssignments = db
        .prepare(
          `SELECT effective_from, effective_to
           FROM extension_assignments
           WHERE extension_id = ?
             AND employee_id != ?
             AND (effective_to IS NULL OR effective_to >= effective_from)`
        )
        .all(extId, params.employeeId) as Array<{ effective_from: string; effective_to: string | null }>;

      const candidateCalls = db
        .prepare(
          `SELECT lc.id, lc.started_at, lc.local_business_date, lc.department_id, lc.cost_center_id, lc.billing_period_id,
                  COALESCE(bp.status, 'open') as period_status,
                  EXISTS (
                    SELECT 1 FROM billing_periods bp_lock
                    WHERE bp_lock.status = 'locked'
                      AND NULLIF(TRIM(lc.local_business_date), '') IS NOT NULL
                      AND TRIM(lc.local_business_date) >= bp_lock.start_date
                      AND TRIM(lc.local_business_date) <= bp_lock.end_date
                  ) as is_date_locked
           FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE lc.pbx_id = ?
             AND lc.employee_id IS NULL
             AND (
               (
                 NULLIF(TRIM(lc.local_business_date), '') IS NOT NULL
                 AND TRIM(lc.local_business_date) >= ?
                 AND (? IS NULL OR TRIM(lc.local_business_date) <= ?)
                 AND NOT EXISTS (
                   SELECT 1 FROM extension_assignments ea_other
                   WHERE ea_other.extension_id = ?
                     AND ea_other.employee_id != ?
                     AND ea_other.effective_from <= TRIM(lc.local_business_date)
                     AND (ea_other.effective_to IS NULL OR ea_other.effective_to >= TRIM(lc.local_business_date))
                     AND (ea_other.effective_to IS NULL OR ea_other.effective_to >= ea_other.effective_from)
                 )
               )
               OR (
                 NULLIF(TRIM(lc.local_business_date), '') IS NULL
                 AND substr(lc.started_at, 1, 10) >= ?
                 AND (? IS NULL OR substr(lc.started_at, 1, 10) <= ?)
               )
             )
             AND (
               TRIM(COALESCE(lc.extension_number, '')) = ?
               OR (lc.direction = 'INBOUND' AND TRIM(lc.called_party) = ?)
               OR (lc.direction != 'INBOUND' AND TRIM(lc.calling_party) = ?)
             )`
        )
        .all(
          targetPbxId,
          effectiveFrom,
          newRowEndBound,
          newRowEndBound,
          extId,
          params.employeeId,
          wideStart,
          wideEnd,
          wideEnd,
          targetExtNum,
          targetExtNum,
          targetExtNum
        ) as Array<{
        id: number;
        started_at: string;
        local_business_date: string | null;
        department_id: number | null;
        cost_center_id: number | null;
        billing_period_id: number | null;
        period_status: string;
        is_date_locked: number;
      }>;

      const updateUnlockedStmt = db.prepare(
        `UPDATE logical_calls
         SET employee_id = ?,
             extension_number = COALESCE(NULLIF(TRIM(extension_number), ''), ?),
             department_id = COALESCE(department_id, ?),
             cost_center_id = COALESCE(cost_center_id, ?)
         WHERE id = ?`
      );
      const updateLockedStmt = db.prepare(
        `UPDATE logical_calls
         SET employee_id = ?,
             extension_number = COALESCE(NULLIF(TRIM(extension_number), ''), ?)
         WHERE id = ?`
      );

      for (const c of candidateCalls) {
        const trimmedLocalDate = c.local_business_date?.trim() || null;
        const missingLocalDate = !trimmedLocalDate;
        const localDate = missingLocalDate
          ? deriveCallLocalBusinessDate(targetPbxId, c.started_at, null)
          : trimmedLocalDate;

        if (missingLocalDate) {
          if (localDate < effectiveFrom || (newRowEndBound && localDate > newRowEndBound)) {
            continue;
          }
          const conflictsWithOther = otherAssignments.some(
            (oa) => oa.effective_from <= localDate && (oa.effective_to === null || oa.effective_to >= localDate)
          );
          if (conflictsWithOther) {
            continue;
          }
        }

        const isLocked =
          c.period_status === 'locked' ||
          Boolean(c.is_date_locked) ||
          (missingLocalDate && Boolean(getLockedPeriodForDate(localDate)));
        if (isLocked) {
          updateLockedStmt.run(params.employeeId, targetExtNum, c.id);
        } else {
          updateUnlockedStmt.run(params.employeeId, targetExtNum, emp.department_id, emp.cost_center_id, c.id);
        }
        resolvedCallCount++;
      }
    }

    return {
      extensionId: extId,
      extensionNumber: targetExtNum,
      effectiveFrom,
      resolvedCallCount,
      archivedPreviousHolder,
    };
  })();
}

export function unassignExtension(params: {
  extensionId: number;
  effectiveTo?: string;
}): { closedCount: number; effectiveTo: string } {
  const ext = db
    .prepare('SELECT id, pbx_id, extension_number FROM extensions WHERE id = ?')
    .get(params.extensionId) as { id: number; pbx_id: number; extension_number: string } | undefined;
  if (!ext) {
    throw new ExtensionValidationError('Extension not found.');
  }

  const trimmedEffectiveTo = params.effectiveTo !== undefined ? params.effectiveTo.trim() : undefined;
  if (trimmedEffectiveTo !== undefined && !isValidCalendarIsoDate(trimmedEffectiveTo)) {
    throw new ExtensionValidationError(`Invalid calendar date "${params.effectiveTo}". Expected valid YYYY-MM-DD.`);
  }

  const pbxToday = getPbxTodayIso(ext.pbx_id);
  // If explicit last active day given, close at effectiveTo; if unassigned immediately, close as of yesterday (pbxToday - 1)
  const closeDate = trimmedEffectiveTo ?? subtractOneIsoDay(pbxToday);

  return db.transaction(() => {
    const activeRows = db
      .prepare(
        `SELECT id, effective_from
         FROM extension_assignments
         WHERE extension_id = ?
           AND effective_from <= ?
           AND (effective_to IS NULL OR effective_to >= ?)
           AND (effective_to IS NULL OR effective_to >= effective_from)`
      )
      .all(ext.id, pbxToday, pbxToday) as Array<{ id: number; effective_from: string }>;

    if (trimmedEffectiveTo !== undefined) {
      for (const row of activeRows) {
        if (trimmedEffectiveTo < row.effective_from) {
          throw new ExtensionAssignmentConflictError(
            `Unassignment date ${trimmedEffectiveTo} cannot be earlier than assignment start date (${row.effective_from}).`
          );
        }
      }
    }

    let closedCount = 0;
    for (const row of activeRows) {
      db.prepare('UPDATE extension_assignments SET effective_to = ? WHERE id = ?').run(closeDate, row.id);
      closedCount++;
    }

    syncUnknownExtensionRegistryState(ext.pbx_id, ext.extension_number);
    return { closedCount, effectiveTo: closeDate };
  })();
}

interface BatchAssignmentEntry {
  extensionNumber: string;
  employeeId: number;
  employeeName: string;
  departmentId: number | null;
  departmentName: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export interface ResolvableCallInput {
  id: number;
  pbx_id: number;
  started_at: string;
  local_business_date?: string | null;
  direction?: string | null;
  destination_type?: string | null;
  calling_party: string;
  called_party: string;
  extension_number?: string | null;
  employee_id?: number | null;
  employee_name?: string | null;
  department_name?: string | null;
  has_transfer?: number | null;
  [key: string]: unknown;
}

export interface ResolvedPartyFields {
  employee_name: string | null;
  extension_display: string | null;
  calling_party_employee: string | null;
  calling_party_display: string;
  called_party_employee: string | null;
  called_party_display: string;
  third_party: string | null;
  third_party_employee: string | null;
  third_party_display: string | null;
  transferred_party: string | null;
  transferred_party_employee: string | null;
  transferred_party_display: string | null;
}

interface PbxDirectoryIndex {
  tzByPbx: Map<number, string>;
  extEntriesByPbx: Map<number, Map<string, BatchAssignmentEntry[]>>;
  knownExtSetByPbx: Map<number, Set<string>>;
  empNameById: Map<number, string>;
}

function loadPbxDirectoryIndex(pbxIds: number[]): PbxDirectoryIndex {
  const tzByPbx = new Map<number, string>();
  for (const id of pbxIds) {
    tzByPbx.set(id, getControllerTimeZone(id));
  }
  const extEntriesByPbx = new Map<number, Map<string, BatchAssignmentEntry[]>>();
  const knownExtSetByPbx = new Map<number, Set<string>>();
  const empNameById = new Map<number, string>();

  if (pbxIds.length > 0) {
    const pPh = pbxIds.map(() => '?').join(',');
    const dirRows = db
      .prepare(
        `SELECT ext.pbx_id,
                TRIM(ext.extension_number) as extension_number,
                ea.employee_id,
                emp.full_name as employee_name,
                emp.department_id,
                d.name as department_name,
                ea.effective_from,
                ea.effective_to
         FROM extensions ext
         LEFT JOIN extension_assignments ea ON ea.extension_id = ext.id
         LEFT JOIN employees emp ON emp.id = ea.employee_id
         LEFT JOIN departments d ON d.id = emp.department_id
         WHERE ext.pbx_id IN (${pPh})
         ORDER BY ea.effective_from DESC, ea.id DESC`
      )
      .all(...pbxIds) as Array<{
      pbx_id: number;
      extension_number: string;
      employee_id: number | null;
      employee_name: string | null;
      department_id: number | null;
      department_name: string | null;
      effective_from: string | null;
      effective_to: string | null;
    }>;

    for (const dr of dirRows) {
      let extSet = knownExtSetByPbx.get(dr.pbx_id);
      if (!extSet) {
        extSet = new Set<string>();
        knownExtSetByPbx.set(dr.pbx_id, extSet);
      }
      extSet.add(dr.extension_number);

      if (dr.employee_id && dr.employee_name && dr.effective_from) {
        empNameById.set(dr.employee_id, dr.employee_name);
        let pbxMap = extEntriesByPbx.get(dr.pbx_id);
        if (!pbxMap) {
          pbxMap = new Map<string, BatchAssignmentEntry[]>();
          extEntriesByPbx.set(dr.pbx_id, pbxMap);
        }
        const list = pbxMap.get(dr.extension_number) ?? [];
        list.push({
          extensionNumber: dr.extension_number,
          employeeId: dr.employee_id,
          employeeName: dr.employee_name,
          departmentId: dr.department_id ?? null,
          departmentName: dr.department_name ?? null,
          effectiveFrom: dr.effective_from,
          effectiveTo: dr.effective_to ?? null,
        });
        pbxMap.set(dr.extension_number, list);
      }
    }
  }

  return { tzByPbx, extEntriesByPbx, knownExtSetByPbx, empNameById };
}

function lookupDateOwnerFromIndex(
  extEntriesByPbx: Map<number, Map<string, BatchAssignmentEntry[]>>,
  pbxId: number,
  token: string,
  callDate: string
): string | null {
  const pbxMap = extEntriesByPbx.get(pbxId);
  if (!pbxMap) return null;
  const entries = pbxMap.get(token);
  if (!entries || entries.length === 0) return null;
  const datePart = callDate.slice(0, 10);
  for (const entry of entries) {
    if (
      entry.effectiveFrom <= datePart &&
      (!entry.effectiveTo || (entry.effectiveTo >= entry.effectiveFrom && entry.effectiveTo >= datePart))
    ) {
      return entry.employeeName;
    }
  }
  return null;
}

/**
 * High-performance batched party resolver (O(1) lookup after 2 indexed queries).
 * Resolves `Employee Name (Extension Number)` for Calling Party, Called Party,
 * Transferred Party, Third Party, and Primary Extension across any page of call records,
 * while keeping external numbers and trunks untouched.
 */
export function batchResolveCallParties<T extends ResolvableCallInput>(
  rows: T[],
  providedLegsByCallId?: Map<
    number,
    Array<{
      calling_party: string;
      called_party: string;
      third_party: string | null;
      transfer_flag?: string | null;
    }>
  >
): Array<T & ResolvedPartyFields> {
  if (rows.length === 0) return [];

  const pbxIds = Array.from(new Set(rows.map((r) => r.pbx_id).filter((id) => Number.isFinite(id))));
  const { tzByPbx, extEntriesByPbx, knownExtSetByPbx, empNameById } = loadPbxDirectoryIndex(pbxIds);

  // Ensure all explicitly stored employee_ids on rows have live employee full_name
  const missingEmpIds = new Set<number>();
  for (const r of rows) {
    if (r.employee_id && !empNameById.has(r.employee_id)) {
      if (typeof r.employee_name === 'string' && r.employee_name.trim()) {
        empNameById.set(r.employee_id, r.employee_name.trim());
      } else {
        missingEmpIds.add(r.employee_id);
      }
    }
  }
  if (missingEmpIds.size > 0) {
    const ids = Array.from(missingEmpIds);
    const ePh = ids.map(() => '?').join(',');
    const empRows = db
      .prepare(`SELECT id, full_name FROM employees WHERE id IN (${ePh})`)
      .all(...ids) as Array<{ id: number; full_name: string }>;
    for (const er of empRows) {
      empNameById.set(er.id, er.full_name);
    }
  }

  // Batch fetch legs for third_party / transferred_party if not provided
  const legsByCallId =
    providedLegsByCallId ??
    new Map<
      number,
      Array<{ calling_party: string; called_party: string; third_party: string | null; transfer_flag?: string | null }>
    >();
  if (!providedLegsByCallId) {
    const callIds = Array.from(new Set(rows.map((r) => r.id).filter((id) => Number.isFinite(id) && id > 0)));
    for (let i = 0; i < callIds.length; i += 250) {
      const chunk = callIds.slice(i, i + 250);
      const cPh = chunk.map(() => '?').join(',');
      const legRows = db
        .prepare(
          `SELECT logical_call_id, calling_party, called_party, third_party, transfer_flag
           FROM call_legs
           WHERE logical_call_id IN (${cPh})
           ORDER BY started_at ASC, id ASC`
        )
        .all(...chunk) as Array<{
        logical_call_id: number;
        calling_party: string;
        called_party: string;
        third_party: string | null;
        transfer_flag: string | null;
      }>;
      for (const lr of legRows) {
        const list = legsByCallId.get(lr.logical_call_id) ?? [];
        list.push(lr);
        legsByCallId.set(lr.logical_call_id, list);
      }
    }
  }

  const lookupDateOwner = (pbxId: number, token: string, callDate: string): string | null =>
    lookupDateOwnerFromIndex(extEntriesByPbx, pbxId, token, callDate);

  return rows.map((row) => {
    const callDate =
      typeof row.local_business_date === 'string' && isValidCalendarIsoDate(row.local_business_date)
        ? row.local_business_date.trim()
        : row.started_at
          ? utcIsoToLocalDate(row.started_at, tzByPbx.get(row.pbx_id) ?? 'Asia/Manila')
          : '';
    const knownExtSet = knownExtSetByPbx.get(row.pbx_id);
    const primaryExt = (row.extension_number ?? '').trim();

    // Live employee name for primary owner: prefer explicit historical employee_id, fallback to date-effective lookup
    let livePrimaryEmpName: string | null = row.employee_id ? (empNameById.get(row.employee_id) ?? null) : null;
    if (!livePrimaryEmpName && row.employee_name) {
      livePrimaryEmpName = String(row.employee_name).trim() || null;
    }
    if (!livePrimaryEmpName && primaryExt && isInternalExtensionToken(primaryExt, knownExtSet, row.destination_type)) {
      livePrimaryEmpName = lookupDateOwner(row.pbx_id, primaryExt, callDate);
    }

    const resolveParty = (rawToken: string | null | undefined, isPrimaryPartyCandidate: boolean): string | null => {
      const tok = (rawToken ?? '').trim();
      if (!tok || !isInternalExtensionToken(tok, knownExtSet, row.destination_type)) return null;
      if (isPrimaryPartyCandidate && livePrimaryEmpName && (!primaryExt || tok === primaryExt)) {
        return livePrimaryEmpName;
      }
      return lookupDateOwner(row.pbx_id, tok, callDate);
    };

    const callingToken = (row.calling_party ?? '').trim();
    const calledToken = (row.called_party ?? '').trim();
    const isInbound = String(row.direction ?? '').toUpperCase() === 'INBOUND';

    const callingEmp = resolveParty(callingToken, !isInbound);
    const calledEmp = resolveParty(calledToken, isInbound);

    // Determine Third Party & Transferred Party from correlated legs
    const callLegs = legsByCallId.get(row.id) ?? [];
    let thirdPartyRaw: string | null = null;
    let transferredPartyRaw: string | null = null;

    for (const lg of callLegs) {
      const tp = (lg.third_party ?? '').trim();
      if (tp) {
        if (!thirdPartyRaw) thirdPartyRaw = tp;
        if (isInternalExtensionToken(tp, knownExtSet, row.destination_type)) {
          if (!transferredPartyRaw) transferredPartyRaw = tp;
        }
      }
    }
    if (!transferredPartyRaw && (row.has_transfer || callLegs.some((l) => l.transfer_flag === 'T' || l.transfer_flag === 'X'))) {
      if (thirdPartyRaw) {
        transferredPartyRaw = thirdPartyRaw;
      } else if (callLegs.length > 1) {
        const lastLeg = callLegs[callLegs.length - 1];
        const lastCalled = (lastLeg.called_party ?? '').trim();
        if (lastCalled && lastCalled !== calledToken && isInternalExtensionToken(lastCalled, knownExtSet, row.destination_type)) {
          transferredPartyRaw = lastCalled;
        }
      }
    }

    const thirdEmp = resolveParty(thirdPartyRaw, false);
    const transferredEmp = resolveParty(transferredPartyRaw, false);

    return {
      ...row,
      employee_name: livePrimaryEmpName,
      extension_display: primaryExt
        ? formatPartyDisplay(primaryExt, livePrimaryEmpName)
        : null,
      calling_party_employee: callingEmp,
      calling_party_display: formatPartyDisplay(row.calling_party, callingEmp),
      called_party_employee: calledEmp,
      called_party_display: formatPartyDisplay(row.called_party, calledEmp),
      third_party: thirdPartyRaw,
      third_party_employee: thirdEmp,
      third_party_display: thirdPartyRaw ? formatPartyDisplay(thirdPartyRaw, thirdEmp) : null,
      transferred_party: transferredPartyRaw,
      transferred_party_employee: transferredEmp,
      transferred_party_display: transferredPartyRaw
        ? formatPartyDisplay(transferredPartyRaw, transferredEmp)
        : null,
    };
  });
}

/**
 * Formats an individual `call_legs` array with `calling_party_display`,
 * `called_party_display`, and `third_party_display` using the same date-effective resolver.
 */
export function resolveLegParties<
  L extends {
    pbx_id: number;
    started_at: string;
    calling_party: string;
    called_party: string;
    third_party: string | null;
  },
>(legs: L[], fallbackEmployee?: { extensionNumber: string | null; employeeName: string | null }): Array<
  L & {
    calling_party_employee: string | null;
    calling_party_display: string;
    called_party_employee: string | null;
    called_party_display: string;
    third_party_employee: string | null;
    third_party_display: string | null;
  }
> {
  if (legs.length === 0) return [];
  const legPbxIds = Array.from(new Set(legs.map((l) => l.pbx_id).filter((id) => Number.isFinite(id))));
  const { tzByPbx, extEntriesByPbx, knownExtSetByPbx } = loadPbxDirectoryIndex(legPbxIds);

  return legs.map((leg) => {
    const knownExtSet = knownExtSetByPbx.get(leg.pbx_id) ?? new Set<string>();
    const legLocalDate = utcIsoToLocalDate(leg.started_at, tzByPbx.get(leg.pbx_id) ?? getControllerTimeZone(leg.pbx_id));
    const resolveTok = (tok: string | null | undefined): string | null => {
      const clean = (tok ?? '').trim();
      if (!clean || !isInternalExtensionToken(clean, knownExtSet)) return null;
      const ownerName = lookupDateOwnerFromIndex(extEntriesByPbx, leg.pbx_id, clean, legLocalDate);
      if (ownerName) return ownerName;
      if (fallbackEmployee?.extensionNumber && fallbackEmployee.extensionNumber.trim() === clean) {
        return fallbackEmployee.employeeName;
      }
      return null;
    };

    const callingEmp = resolveTok(leg.calling_party);
    const calledEmp = resolveTok(leg.called_party);
    const thirdEmp = resolveTok(leg.third_party);

    return {
      ...leg,
      calling_party_employee: callingEmp,
      calling_party_display: formatPartyDisplay(leg.calling_party, callingEmp),
      called_party_employee: calledEmp,
      called_party_display: formatPartyDisplay(leg.called_party, calledEmp),
      third_party_employee: thirdEmp,
      third_party_display: leg.third_party ? formatPartyDisplay(leg.third_party, thirdEmp) : null,
    };
  });
}
