import { db } from '../db.ts';
import { recordUnknownExtensionsForCall, resolveExtensionOwner } from '../extensionResolver.ts';
import { enqueueAlertNotification } from '../notifications.ts';
import {
  getBillingPeriodForDate,
  getLockedPeriodForDate,
  isLogicalCallLocked,
} from '../periodLocks.ts';
import { classifyCallLeg, extractInboundDnisFromDialedDigits, isTrunkIdentifier, type AreaCodeRule } from './classifier.ts';
import type { ParsedSmdrResult } from './parser.ts';
import { fmtPhpCentavos, rateClassifiedCall } from './rating.ts';
import { resolveTariffContextForCall } from './tariffResolver.ts';
import { getControllerTimeZone, getZonedParts, isAfterHoursIso, utcIsoToLocalDate } from './timezone.ts';

const CORRELATION_PROXIMITY_MS = 4 * 60 * 60 * 1000;

function getActiveAreaCodes(): AreaCodeRule[] {
  return db
    .prepare(
      'SELECT country_code as countryCode, area_code as areaCode, area_name as areaName, subscriber_length as subscriberLength, status FROM area_codes'
    )
    .all() as AreaCodeRule[];
}

function resolveEmployeeForExtension(
  pbxId: number,
  extensionNumber: string,
  callLocalDate: string
): { employeeId: number | null; departmentId: number | null; costCenterId: number | null } {
  const match = resolveExtensionOwner(pbxId, extensionNumber, callLocalDate);
  return {
    employeeId: match?.employeeId ?? null,
    departmentId: match?.departmentId ?? null,
    costCenterId: match?.costCenterId ?? null,
  };
}

function resolveAccountCodeCostCenter(accountCode: string | null): number | null {
  if (!accountCode || !accountCode.trim()) return null;
  const row = db
    .prepare('SELECT cost_center_id FROM account_codes WHERE LOWER(TRIM(code)) = LOWER(TRIM(?)) LIMIT 1')
    .get(accountCode) as { cost_center_id: number | null } | undefined;
  return row?.cost_center_id ?? null;
}

interface CandidateLogicalCall {
  id: number;
  total_duration_sec: number;
  billable_duration_sec: number;
  leg_count: number;
  has_transfer: number;
  has_conference: number;
  started_at: string;
  ended_at: string;
  direction: string;
  destination_type: string;
  base_cost_centavos: number;
  billing_period_id: number | null;
  local_business_date: string | null;
  call_identifier: string | null;
  associated_call_id: string | null;
}

function findTemporallyCompatibleCall(
  pbxId: number,
  callIdentifier: string | null | undefined,
  associatedCallId: string | null | undefined,
  startedAtIso: string,
  endedAtIso: string
): { match?: CandidateLogicalCall; ambiguous: boolean; candidateCount: number } {
  const linkTokens = Array.from(
    new Set(
      [callIdentifier, associatedCallId]
        .map((v) => (v ?? '').trim())
        .filter((v) => v.length > 0)
    )
  );
  if (linkTokens.length === 0) {
    return { ambiguous: false, candidateCount: 0 };
  }

  const placeholders = linkTokens.map(() => '?').join(',');
  const candidates = db
    .prepare(
      `SELECT id, total_duration_sec, billable_duration_sec, leg_count, has_transfer, has_conference,
              started_at, ended_at, direction, destination_type, base_cost_centavos, billing_period_id,
              local_business_date, call_identifier, associated_call_id
       FROM logical_calls
       WHERE pbx_id = ?
         AND (
           TRIM(COALESCE(call_identifier, '')) IN (${placeholders})
           OR TRIM(COALESCE(associated_call_id, '')) IN (${placeholders})
         )
       ORDER BY started_at DESC, id DESC`
    )
    .all(pbxId, ...linkTokens, ...linkTokens) as CandidateLogicalCall[];

  if (candidates.length === 0) {
    return { ambiguous: false, candidateCount: 0 };
  }

  const legStartMs = Date.parse(startedAtIso);
  const legEndMs = Date.parse(endedAtIso);

  const compatible = candidates
    .map((c) => {
      const candStartMs = Date.parse(c.started_at);
      const candEndMs = Date.parse(c.ended_at);
      if (!Number.isFinite(legStartMs) || !Number.isFinite(candStartMs)) {
        return { cand: c, gapMs: Number.POSITIVE_INFINITY };
      }
      const gapMs =
        legStartMs <= candEndMs && candStartMs <= legEndMs
          ? 0
          : Math.max(legStartMs - candEndMs, candStartMs - legEndMs);
      return { cand: c, gapMs };
    })
    .filter((entry) => entry.gapMs <= CORRELATION_PROXIMITY_MS)
    .sort((a, b) => a.gapMs - b.gapMs || b.cand.id - a.cand.id);

  if (compatible.length === 0) {
    return { ambiguous: false, candidateCount: 0 };
  }

  return {
    match: compatible[0].cand,
    ambiguous: compatible.length > 1,
    candidateCount: compatible.length,
  };
}

export function processAndCorrelateParsedLeg(params: {
  rawRecordId: number;
  pbxId: number;
  siteId: number;
  homeAreaCode: string;
  trunkAccessCode: string;
  digitInputMode: 'user' | 'smdr';
  parsed: ParsedSmdrResult;
}): {
  logicalCallId: number | null;
  legId: number | null;
  heldReason?: 'locked_period';
  lockedPeriodId?: number | null;
  lockedPeriodCode?: string | null;
} {
  const { parsed } = params;
  if (!parsed.ok) return { logicalCallId: null, legId: null };

  // Check if call_leg already exists for idempotency
  const existingLeg = db
    .prepare('SELECT id, logical_call_id FROM call_legs WHERE raw_record_id = ?')
    .get(params.rawRecordId) as { id: number; logical_call_id: number | null } | undefined;
  if (existingLeg) {
    db.prepare(
      "UPDATE raw_smdr_records SET correlation_status = 'correlated', correlation_error = NULL, locked_period_id = NULL WHERE id = ?"
    ).run(params.rawRecordId);
    return { logicalCallId: existingLeg.logical_call_id, legId: existingLeg.id };
  }

  // Handle special system records without inflating logical call counts
  if (parsed.recordType === 'time_change' || parsed.recordType === 'clock_malfunction') {
    const specialResult = db.transaction(() => {
      const legRes = db
        .prepare(
          `INSERT OR IGNORE INTO call_legs (
            raw_record_id, logical_call_id, pbx_id, parser_profile, record_type, started_at,
            year_inferred, duration_sec, calling_party, called_party, completion_status,
            parsed_fields_json, diagnostics_json
          ) VALUES (?, NULL, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?)`
        )
        .run(
          params.rawRecordId,
          params.pbxId,
          parsed.profileCode ?? 'special',
          parsed.recordType,
          parsed.startedAtIso ?? new Date().toISOString(),
          parsed.callingParty ?? 'SYSTEM',
          parsed.calledParty ?? 'EVENT',
          parsed.completionStatus ?? 'S',
          JSON.stringify(parsed.fields ?? []),
          JSON.stringify(parsed.diagnostics)
        );

      let alertEventId: number | null = null;
      if (legRes.changes > 0) {
        const evInfo = db.prepare('INSERT INTO alert_events (pbx_id, severity, title, details) VALUES (?, ?, ?, ?)').run(
          params.pbxId,
          parsed.recordType === 'clock_malfunction' ? 'critical' : 'info',
          parsed.recordType === 'clock_malfunction'
            ? 'MiVB Clock Malfunction SMDR Record'
            : 'MiVB Time Change SMDR Record',
          parsed.diagnostics.join(' ')
        );
        alertEventId = Number(evInfo.lastInsertRowid);
      }

      db.prepare(
        "UPDATE raw_smdr_records SET parse_status = 'parsed', detected_profile = ?, correlation_status = 'correlated', correlation_error = NULL, locked_period_id = NULL WHERE id = ?"
      ).run(parsed.profileCode ?? 'special', params.rawRecordId);

      return { legId: Number(legRes.lastInsertRowid), alertEventId };
    })();

    if (specialResult.alertEventId !== null) {
      enqueueAlertNotification(specialResult.alertEventId);
    }

    return { logicalCallId: null, legId: specialResult.legId };
  }

  const startedAtIso = parsed.startedAtIso!;
  const durationSec = parsed.durationSec ?? 0;
  const parsedStartMs = Date.parse(startedAtIso);
  const endedAtIso = Number.isFinite(parsedStartMs)
    ? new Date(parsedStartMs + durationSec * 1000).toISOString()
    : startedAtIso;
  const controllerTz = getControllerTimeZone(params.pbxId);
  const callLocalDate = utcIsoToLocalDate(startedAtIso, controllerTz);

  // Enforce Call-ID temporal proximity (prevents merging recycled IDs weeks/months apart)
  const correlationLookup = findTemporallyCompatibleCall(
    params.pbxId,
    parsed.callIdentifier,
    parsed.associatedCallId,
    startedAtIso,
    endedAtIso
  );
  const logicalCall = correlationLookup.match;

  // Centralized Locked Billing Period Guard (incoming local business date + existing correlated call)
  const lockedByDate = getLockedPeriodForDate(callLocalDate);
  const periodInfo = getBillingPeriodForDate(callLocalDate);
  const existingCallLock = logicalCall ? isLogicalCallLocked(logicalCall.id) : { locked: false };

  if (lockedByDate || periodInfo?.status === 'locked' || existingCallLock.locked) {
    const lockedPeriodId = lockedByDate?.id ?? existingCallLock.periodId ?? periodInfo?.id ?? null;
    const lockedPeriodCode =
      lockedByDate?.period_code ?? existingCallLock.periodCode ?? periodInfo?.period_code ?? callLocalDate;
    const holdMsg = `Held raw SMDR #${params.rawRecordId} (${callLocalDate}): billing period ${lockedPeriodCode} is locked.`;

    const holdAlertEventId = db.transaction(() => {
      db.prepare(
        `UPDATE raw_smdr_records
         SET parse_status = 'parsed',
             detected_profile = COALESCE(detected_profile, ?),
             correlation_status = 'locked_period_held',
             correlation_error = ?,
             locked_period_id = ?
         WHERE id = ?`
      ).run(parsed.profileCode, holdMsg, lockedPeriodId, params.rawRecordId);

      const existingHoldAlert = db
        .prepare(
          `SELECT id
           FROM alert_events
           WHERE pbx_id = ?
             AND title = 'SMDR Record Held — Locked Billing Period'
             AND details LIKE ?
           LIMIT 1`
        )
        .get(params.pbxId, `Held raw SMDR #${params.rawRecordId} (%`) as { id: number } | undefined;
      if (existingHoldAlert) {
        return null;
      }

      const holdEvInfo = db.prepare('INSERT INTO alert_events (pbx_id, severity, title, details) VALUES (?, ?, ?, ?)').run(
        params.pbxId,
        'warning',
        'SMDR Record Held — Locked Billing Period',
        holdMsg
      );
      return Number(holdEvInfo.lastInsertRowid);
    })();
    if (holdAlertEventId !== null) {
      enqueueAlertNotification(holdAlertEventId);
    }

    return {
      logicalCallId: null,
      legId: null,
      heldReason: 'locked_period',
      lockedPeriodId,
      lockedPeriodCode,
    };
  }

  const areaCodes = getActiveAreaCodes();
  const ratingCtx = resolveTariffContextForCall({
    pbxId: params.pbxId,
    trunkNumber: parsed.trunkNumber ?? null,
    callStartedAtIso: startedAtIso,
    callLocalDate,
  });

  const effectiveDnis =
    parsed.dnis || extractInboundDnisFromDialedDigits(parsed.dialedDigits ?? null, parsed.ani ?? null);

  const classification = classifyCallLeg({
    callingParty: parsed.callingParty ?? 'UNKNOWN',
    calledParty: parsed.calledParty ?? 'UNKNOWN',
    dialedDigits: parsed.dialedDigits ?? null,
    ani: parsed.ani ?? null,
    dnis: effectiveDnis,
    completionStatus: parsed.completionStatus ?? 'A',
    durationSec,
    homeAreaCode: params.homeAreaCode,
    trunkAccessCode: params.trunkAccessCode,
    digitInputMode: params.digitInputMode,
    areaCodes,
    isPrivateTieTrunk: ratingCtx.isPrivateTieTrunk,
  });

  const primaryExt =
    classification.direction === 'INBOUND'
      ? (!isTrunkIdentifier(parsed.calledParty) ? parsed.calledParty : effectiveDnis) ?? ''
      : isTrunkIdentifier(parsed.callingParty)
      ? parsed.thirdParty || parsed.calledParty || ''
      : parsed.callingParty ?? '';

  const owner = resolveEmployeeForExtension(params.pbxId, primaryExt, callLocalDate);
  const accountCodeCostCenterId = resolveAccountCodeCostCenter(parsed.accountCode ?? null);
  const resolvedCostCenterId = accountCodeCostCenterId ?? owner.costCenterId;

  const rateResult = rateClassifiedCall({
    direction: classification.direction,
    destinationType: classification.destinationType,
    outcome: classification.outcome,
    durationSec,
    normalizedDigits: classification.normalizedDigits,
    patterns: ratingCtx.patterns,
    localCallsFree: ratingCtx.localCallsFree,
    missingRateReason: ratingCtx.missingRateReason,
  });

  const isTransfer = parsed.transferFlag === 'T' || parsed.transferFlag === 'X' || Boolean(parsed.associatedCallId);
  const isConference = parsed.transferFlag === 'C';
  const diagnostics = [...parsed.diagnostics];
  if (correlationLookup.ambiguous) {
    diagnostics.push(
      `Ambiguous Call ID correlation: ${correlationLookup.candidateCount} matching call candidates found within proximity window.`
    );
  }

  const pendingAlertEventIds: number[] = [];
  const correlateResult = db.transaction(() => {
    let logicalCallId: number;

    if (logicalCall) {
      logicalCallId = logicalCall.id;
    const newLegCount = logicalCall.leg_count + 1;
    const minStart = logicalCall.started_at < startedAtIso ? logicalCall.started_at : startedAtIso;
    const maxEnd = logicalCall.ended_at > endedAtIso ? logicalCall.ended_at : endedAtIso;
    const newTotalDuration = logicalCall.total_duration_sec + durationSec;
    const minStartLocalDate = utcIsoToLocalDate(minStart, controllerTz);
    const updatedBillingPeriodId =
      minStartLocalDate !== logicalCall.local_business_date
        ? getBillingPeriodForDate(minStartLocalDate)?.id ?? null
        : logicalCall.billing_period_id;

    // Avoid double-charging internal transfer segments: prefer external trunk leg metadata & charges even when FREE
    const shouldUpgradeFromTransferLeg =
      (logicalCall.base_cost_centavos === 0 && rateResult.baseSubtotalCentavos > 0) ||
      (logicalCall.direction === 'INTERNAL' && classification.direction !== 'INTERNAL');

    if (shouldUpgradeFromTransferLeg) {
      db.prepare(
        `UPDATE logical_calls
         SET started_at = ?, ended_at = ?, local_business_date = ?, billing_period_id = ?, total_duration_sec = ?, billable_duration_sec = ?,
             leg_count = ?, has_transfer = ?, has_conference = ?,
             correlation_ambiguous = CASE WHEN ? = 1 THEN 1 ELSE correlation_ambiguous END,
             direction = ?, destination_type = ?, outcome = ?, billing_status = ?,
             base_cost_centavos = ?, subscriber_charge_centavos = ?, tax_centavos = ?,
             dialed_digits = COALESCE(dialed_digits, ?),
             normalized_number = ?, classification_reason = ?, trunk_identifier = COALESCE(trunk_identifier, ?),
             trunk_group_id = COALESCE(trunk_group_id, ?),
             account_code = COALESCE(account_code, ?),
             extension_number = COALESCE(extension_number, ?),
             employee_id = COALESCE(employee_id, ?),
             department_id = COALESCE(department_id, ?),
             cost_center_id = COALESCE(?, cost_center_id, ?),
             associated_call_id = COALESCE(associated_call_id, ?)
         WHERE id = ?`
      ).run(
        minStart,
        maxEnd,
        minStartLocalDate,
        updatedBillingPeriodId,
        newTotalDuration,
        durationSec,
        newLegCount,
        logicalCall.has_transfer || (isTransfer ? 1 : 0),
        logicalCall.has_conference || (isConference ? 1 : 0),
        correlationLookup.ambiguous ? 1 : 0,
        classification.direction,
        classification.destinationType,
        classification.outcome,
        rateResult.status,
        rateResult.baseSubtotalCentavos,
        rateResult.subscriberChargeCentavos,
        rateResult.taxCentavos,
        parsed.dialedDigits ?? null,
        classification.normalizedDigits || null,
        classification.reason,
        parsed.trunkNumber ?? null,
        ratingCtx.trunkGroupId,
        parsed.accountCode ?? null,
        primaryExt || null,
        owner.employeeId,
        owner.departmentId,
        accountCodeCostCenterId,
        resolvedCostCenterId,
        parsed.associatedCallId ?? null,
        logicalCallId
      );

      db.prepare(
        `INSERT INTO call_charges (
          logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
          base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        logicalCallId,
        ratingCtx.tariffPlanId,
        ratingCtx.rateVersionId,
        rateResult.matchedPatternId,
        rateResult.baseSubtotalCentavos,
        rateResult.subscriberChargeCentavos,
        rateResult.taxCentavos,
        JSON.stringify(rateResult)
      );

      evaluateAlertsForCall(
        logicalCallId,
        params.pbxId,
        classification.destinationType,
        newTotalDuration,
        rateResult.subscriberChargeCentavos,
        {
          direction: classification.direction,
          startedAtIso: minStart,
          timeZone: controllerTz,
          targetNumber: classification.normalizedDigits || parsed.dialedDigits || parsed.calledParty,
        },
        pendingAlertEventIds
      );
    } else {
      db.prepare(
        `UPDATE logical_calls
         SET started_at = ?, ended_at = ?, local_business_date = ?, billing_period_id = ?, total_duration_sec = ?,
             leg_count = ?, has_transfer = ?, has_conference = ?,
             correlation_ambiguous = CASE WHEN ? = 1 THEN 1 ELSE correlation_ambiguous END,
             dialed_digits = COALESCE(dialed_digits, ?),
             trunk_identifier = COALESCE(trunk_identifier, ?),
             trunk_group_id = COALESCE(trunk_group_id, ?),
             account_code = COALESCE(account_code, ?),
             extension_number = COALESCE(extension_number, ?),
             employee_id = COALESCE(employee_id, ?),
             department_id = COALESCE(department_id, ?),
             cost_center_id = COALESCE(?, cost_center_id, ?),
             associated_call_id = COALESCE(associated_call_id, ?)
         WHERE id = ?`
      ).run(
        minStart,
        maxEnd,
        minStartLocalDate,
        updatedBillingPeriodId,
        newTotalDuration,
        newLegCount,
        logicalCall.has_transfer || (isTransfer ? 1 : 0),
        logicalCall.has_conference || (isConference ? 1 : 0),
        correlationLookup.ambiguous ? 1 : 0,
        parsed.dialedDigits ?? null,
        parsed.trunkNumber ?? null,
        ratingCtx.trunkGroupId,
        parsed.accountCode ?? null,
        primaryExt || null,
        owner.employeeId,
        owner.departmentId,
        accountCodeCostCenterId,
        resolvedCostCenterId,
        parsed.associatedCallId ?? null,
        logicalCallId
      );
    }
  } else {
    const corrKey = parsed.callIdentifier
      ? `${params.pbxId}:${parsed.callIdentifier}:${params.rawRecordId}`
      : `RAW:${params.pbxId}:${params.rawRecordId}`;

    const lcRes = db
      .prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
          total_duration_sec, billable_duration_sec,
          time_to_answer_sec, direction, destination_type, outcome, billing_status,
          calling_party, called_party, dialed_digits, normalized_number, classification_reason,
          extension_number, employee_id, department_id, cost_center_id,
          trunk_identifier, trunk_group_id, account_code, ani, dnis,
          call_identifier, associated_call_id, leg_count, has_transfer, has_conference,
          correlation_ambiguous,
          base_cost_centavos, subscriber_charge_centavos, tax_centavos, billing_period_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        corrKey,
        params.pbxId,
        params.siteId,
        startedAtIso,
        endedAtIso,
        callLocalDate,
        durationSec,
        durationSec,
        parsed.timeToAnswerSec ?? null,
        classification.direction,
        classification.destinationType,
        classification.outcome,
        rateResult.status,
        parsed.callingParty ?? 'UNKNOWN',
        parsed.calledParty ?? 'UNKNOWN',
        parsed.dialedDigits ?? null,
        classification.normalizedDigits || null,
        classification.reason,
        primaryExt || null,
        owner.employeeId,
        owner.departmentId,
        resolvedCostCenterId,
        parsed.trunkNumber ?? null,
        ratingCtx.trunkGroupId,
        parsed.accountCode ?? null,
        parsed.ani ?? null,
        effectiveDnis ?? null,
        parsed.callIdentifier ?? null,
        parsed.associatedCallId ?? null,
        isTransfer ? 1 : 0,
        isConference ? 1 : 0,
        correlationLookup.ambiguous ? 1 : 0,
        rateResult.baseSubtotalCentavos,
        rateResult.subscriberChargeCentavos,
        rateResult.taxCentavos,
        periodInfo?.id ?? null
      );

    logicalCallId = Number(lcRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO call_charges (
        logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
        base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      logicalCallId,
      ratingCtx.tariffPlanId,
      ratingCtx.rateVersionId,
      rateResult.matchedPatternId,
      rateResult.baseSubtotalCentavos,
      rateResult.subscriberChargeCentavos,
      rateResult.taxCentavos,
      JSON.stringify(rateResult)
    );

    // Evaluate Alert Rules (High Cost, Long Duration, IDD Calls, After Hours, Repeated Destination)
    evaluateAlertsForCall(
      logicalCallId,
      params.pbxId,
      classification.destinationType,
      durationSec,
      rateResult.subscriberChargeCentavos,
      {
        direction: classification.direction,
        startedAtIso,
        timeZone: controllerTz,
        targetNumber: classification.normalizedDigits || parsed.dialedDigits || parsed.calledParty,
      },
      pendingAlertEventIds
    );
  }

  // Register any unassigned internal extensions from this SMDR leg in unknown_extensions
  recordUnknownExtensionsForCall({
    pbxId: params.pbxId,
    logicalCallId,
    isNewLogicalCall: !logicalCall,
    startedAtIso: callLocalDate,
    destinationType: classification.destinationType,
    candidateExtensions: [primaryExt, parsed.callingParty, parsed.calledParty, parsed.thirdParty],
  });

  const legInsert = db
    .prepare(
      `INSERT INTO call_legs (
        raw_record_id, logical_call_id, pbx_id, parser_profile, record_type, started_at,
        year_inferred, duration_sec, time_to_answer_sec, long_call_flag,
        calling_party, called_party, dialed_digits, trunk_number, completion_status,
        transfer_flag, third_party, account_code, system_id, ani, dnis,
        call_identifier, call_sequence_id, associated_call_id, network_oli,
        calling_location, called_location, parsed_fields_json, diagnostics_json
      ) VALUES (?, ?, ?, ?, 'call', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.rawRecordId,
      logicalCallId,
      params.pbxId,
      parsed.profileCode ?? 'level2_207',
      startedAtIso,
      parsed.yearInferred ? 1 : 0,
      durationSec,
      parsed.timeToAnswerSec ?? null,
      parsed.longCallFlag ? 1 : 0,
      parsed.callingParty ?? 'UNKNOWN',
      parsed.calledParty ?? 'UNKNOWN',
      parsed.dialedDigits ?? null,
      parsed.trunkNumber ?? null,
      parsed.completionStatus ?? 'A',
      parsed.transferFlag ?? null,
      parsed.thirdParty ?? null,
      parsed.accountCode ?? null,
      parsed.systemId ?? null,
      parsed.ani ?? null,
      effectiveDnis ?? null,
      parsed.callIdentifier ?? null,
      parsed.callSequenceId ?? null,
      parsed.associatedCallId ?? null,
      parsed.networkOli ?? null,
      parsed.callingLocation ?? null,
      parsed.calledLocation ?? null,
      JSON.stringify(parsed.fields ?? []),
      JSON.stringify(diagnostics)
    );

  db.prepare(
    "UPDATE raw_smdr_records SET parse_status = 'parsed', detected_profile = ?, correlation_status = 'correlated', correlation_error = NULL, locked_period_id = NULL WHERE id = ?"
  ).run(parsed.profileCode ?? null, params.rawRecordId);

    return { logicalCallId, legId: Number(legInsert.lastInsertRowid) };
  })();

  for (const alertEventId of pendingAlertEventIds) {
    enqueueAlertNotification(alertEventId);
  }

  return correlateResult;
}

function evaluateAlertsForCall(
  logicalCallId: number,
  pbxId: number,
  destinationType: string,
  durationSec: number,
  chargeCentavos: number,
  context?: {
    direction?: string;
    startedAtIso?: string;
    timeZone?: string;
    targetNumber?: string | null;
  },
  alertIdsOut?: number[]
): void {
  const queueAlert = (alertEventId: number) => {
    if (alertIdsOut) {
      alertIdsOut.push(alertEventId);
    } else {
      enqueueAlertNotification(alertEventId);
    }
  };
  const rules = db.prepare('SELECT id, name, rule_type, threshold_value, severity FROM alert_rules WHERE enabled = 1').all() as Array<{
    id: number;
    name: string;
    rule_type: string;
    threshold_value: number;
    severity: string;
  }>;

  const isOutbound = context?.direction === 'OUTBOUND';
  const targetNum = context?.targetNumber?.trim() || '';
  const tz = context?.timeZone || getControllerTimeZone(pbxId);

  for (const r of rules) {
    const existingAlert = db
      .prepare('SELECT id FROM alert_events WHERE alert_rule_id = ? AND logical_call_id = ? LIMIT 1')
      .get(r.id, logicalCallId);
    if (existingAlert) continue;

    if (r.rule_type === 'high_cost_centavos' && chargeCentavos >= r.threshold_value) {
      const evInfo = db.prepare(
        'INSERT INTO alert_events (alert_rule_id, pbx_id, logical_call_id, severity, title, details) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        r.id,
        pbxId,
        logicalCallId,
        r.severity,
        r.name,
        `Call #${logicalCallId} subscriber charge ${fmtPhpCentavos(chargeCentavos)} exceeded threshold ${fmtPhpCentavos(r.threshold_value)}.`
      );
      queueAlert(Number(evInfo.lastInsertRowid));
    } else if (r.rule_type === 'long_duration_sec' && durationSec >= r.threshold_value) {
      const evInfo = db.prepare(
        'INSERT INTO alert_events (alert_rule_id, pbx_id, logical_call_id, severity, title, details) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        r.id,
        pbxId,
        logicalCallId,
        r.severity,
        r.name,
        `Call #${logicalCallId} duration ${durationSec}s exceeded threshold ${r.threshold_value}s.`
      );
      queueAlert(Number(evInfo.lastInsertRowid));
    } else if (r.rule_type === 'idd_call' && destinationType === 'IDD') {
      const evInfo = db.prepare(
        'INSERT INTO alert_events (alert_rule_id, pbx_id, logical_call_id, severity, title, details) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        r.id,
        pbxId,
        logicalCallId,
        r.severity,
        r.name,
        `International IDD call #${logicalCallId} detected (${durationSec}s).`
      );
      queueAlert(Number(evInfo.lastInsertRowid));
    } else if (
      r.rule_type === 'after_hours' &&
      isOutbound &&
      context?.startedAtIso &&
      isAfterHoursIso(context.startedAtIso, tz)
    ) {
      const dt = new Date(context.startedAtIso);
      const localStamp = Number.isNaN(dt.getTime())
        ? context.startedAtIso.replace('T', ' ').slice(0, 16)
        : (() => {
            const zp = getZonedParts(dt, tz);
            return `${String(zp.year).padStart(4, '0')}-${String(zp.month).padStart(2, '0')}-${String(zp.day).padStart(2, '0')} ${String(zp.hour).padStart(2, '0')}:${String(zp.minute).padStart(2, '0')}`;
          })();
      const evInfo = db.prepare(
        'INSERT INTO alert_events (alert_rule_id, pbx_id, logical_call_id, severity, title, details) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        r.id,
        pbxId,
        logicalCallId,
        r.severity,
        r.name,
        `Outside business hours outbound call #${logicalCallId} at ${localStamp} (${tz}).`
      );
      queueAlert(Number(evInfo.lastInsertRowid));
    } else if (r.rule_type === 'repeated_destination' && isOutbound && targetNum && r.threshold_value >= 2) {
      const cntRow = db
        .prepare(
          `SELECT COUNT(*) as cnt FROM logical_calls
           WHERE pbx_id = ? AND direction = 'OUTBOUND'
             AND COALESCE(NULLIF(TRIM(normalized_number), ''), NULLIF(TRIM(dialed_digits), ''), called_party) = ?`
        )
        .get(pbxId, targetNum) as { cnt: number };
      if ((cntRow?.cnt ?? 0) >= r.threshold_value) {
        const evInfo = db.prepare(
          'INSERT INTO alert_events (alert_rule_id, pbx_id, logical_call_id, severity, title, details) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(
          r.id,
          pbxId,
          logicalCallId,
          r.severity,
          r.name,
          `Destination ${targetNum} called ${cntRow.cnt} times (threshold ${r.threshold_value}).`
        );
        queueAlert(Number(evInfo.lastInsertRowid));
      }
    }
  }
}
