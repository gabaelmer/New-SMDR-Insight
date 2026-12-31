import { db } from '../db.ts';
import type { RatingPatternRule } from './rating.ts';
import { getControllerTimeZone, isValidCalendarIsoDate, utcIsoToLocalDate } from './timezone.ts';

export interface EffectiveRateVersionRow {
  id: number;
  tariff_plan_id: number;
  version_name: string;
  effective_from: string;
  effective_to: string | null;
  is_active: number;
}

export interface ResolvedTariffContext {
  tariffPlanId: number | null;
  localCallsFree: boolean;
  rateVersionId: number | null;
  rateVersionName: string | null;
  patterns: RatingPatternRule[];
  isPrivateTieTrunk: boolean;
  trunkGroupId: number | null;
  callLocalDate: string;
  missingRateReason: string | null;
}

/**
 * Resolves the latest published tariff version (`is_active = 1`) whose effective window
 * `[effective_from, effective_to]` covers `callLocalDate` (`YYYY-MM-DD`).
 * NEVER falls back to future (`effective_from > callLocalDate`) or expired versions.
 */
export function resolveEffectiveRateVersion(
  tariffPlanId: number,
  callLocalDate: string
): EffectiveRateVersionRow | null {
  const datePart = callLocalDate.slice(0, 10);
  const rv = db
    .prepare(
      `SELECT id, tariff_plan_id, version_name, effective_from, effective_to, is_active
       FROM rate_versions
       WHERE tariff_plan_id = ?
         AND is_active = 1
         AND effective_from <= ?
         AND (effective_to IS NULL OR effective_to >= ?)
       ORDER BY effective_from DESC, id DESC
       LIMIT 1`
    )
    .get(tariffPlanId, datePart, datePart) as EffectiveRateVersionRow | undefined;

  return rv ?? null;
}

export function loadPatternsForRateVersion(rateVersionId: number): RatingPatternRule[] {
  const rawPatterns = db
    .prepare(
      `SELECT id, rate_name as rateName, call_type as callType, pattern, priority,
              initial_charge_centavos as initialChargeCentavos,
              initial_interval_sec as initialIntervalSec,
              subsequent_charge_centavos as subsequentChargeCentavos,
              subsequent_interval_sec as subsequentIntervalSec,
              subscriber_markup_pct as subscriberMarkupPct,
              min_duration_sec as minDurationSec,
              connection_fee_centavos as connectionFeeCentavos,
              minimum_charge_centavos as minimumChargeCentavos,
              fixed_fee_centavos as fixedFeeCentavos,
              rounding_mode as roundingMode,
              time_band as timeBand,
              tax_percent as taxPercent,
              enabled
       FROM digit_patterns
       WHERE rate_version_id = ?`
    )
    .all(rateVersionId) as Array<Omit<RatingPatternRule, 'enabled'> & { enabled: number }>;

  return rawPatterns.map((p) => ({ ...p, enabled: Boolean(p.enabled) }));
}

export function resolveTrunkAndPlanForCall(params: {
  pbxId: number;
  trunkNumber?: string | null;
  trunkGroupId?: number | null;
}): {
  tariffPlanId: number | null;
  isPrivateTieTrunk: boolean;
  trunkGroupId: number | null;
} {
  let tariffPlanId: number | null = null;
  let isPrivateTieTrunk = false;
  let trunkGroupId: number | null = params.trunkGroupId ?? null;

  if (params.trunkNumber && params.trunkNumber.trim()) {
    const trunkRow = db
      .prepare(
        `SELECT tg.id as trunk_group_id, tg.trunk_type, tg.tariff_plan_id
         FROM trunks t
         JOIN trunk_groups tg ON tg.id = t.trunk_group_id
         WHERE t.pbx_id = ? AND UPPER(TRIM(t.trunk_identifier)) = UPPER(TRIM(?))`
      )
      .get(params.pbxId, params.trunkNumber) as
      | { trunk_group_id: number; trunk_type: string; tariff_plan_id: number | null }
      | undefined;

    if (trunkRow) {
      trunkGroupId = trunkRow.trunk_group_id;
      isPrivateTieTrunk = trunkRow.trunk_type === 'private';
      tariffPlanId = trunkRow.tariff_plan_id;
    } else {
      trunkGroupId = null;
    }
  } else if (trunkGroupId) {
    const tg = db
      .prepare('SELECT trunk_type, tariff_plan_id FROM trunk_groups WHERE id = ? AND pbx_id = ?')
      .get(trunkGroupId, params.pbxId) as { trunk_type: string; tariff_plan_id: number | null } | undefined;
    if (tg) {
      isPrivateTieTrunk = tg.trunk_type === 'private';
      tariffPlanId = tg.tariff_plan_id ?? null;
    } else {
      trunkGroupId = null;
    }
  }

  if (isPrivateTieTrunk) {
    return { tariffPlanId: null, isPrivateTieTrunk: true, trunkGroupId };
  }

  if (!tariffPlanId) {
    const pbxRow = db
      .prepare('SELECT default_tariff_plan_id FROM pbx_systems WHERE id = ?')
      .get(params.pbxId) as { default_tariff_plan_id: number | null } | undefined;
    tariffPlanId = pbxRow?.default_tariff_plan_id ?? null;
  }

  if (!tariffPlanId) {
    const defPlan = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 LIMIT 1').get() as
      | { id: number }
      | undefined;
    tariffPlanId = defPlan?.id ?? null;
  }

  return { tariffPlanId, isPrivateTieTrunk: false, trunkGroupId };
}

export function resolveTariffContextForCall(params: {
  pbxId: number;
  trunkNumber?: string | null;
  trunkGroupId?: number | null;
  callStartedAtIso: string;
  callLocalDate?: string | null;
}): ResolvedTariffContext {
  const tz = getControllerTimeZone(params.pbxId);
  const trimmedLocalDate = params.callLocalDate?.trim();
  const callLocalDate =
    trimmedLocalDate && isValidCalendarIsoDate(trimmedLocalDate)
      ? trimmedLocalDate
      : utcIsoToLocalDate(params.callStartedAtIso, tz);

  const trunkCtx = resolveTrunkAndPlanForCall({
    pbxId: params.pbxId,
    trunkNumber: params.trunkNumber,
    trunkGroupId: params.trunkGroupId,
  });

  if (trunkCtx.isPrivateTieTrunk) {
    return {
      tariffPlanId: null,
      localCallsFree: true,
      rateVersionId: null,
      rateVersionName: null,
      patterns: [],
      isPrivateTieTrunk: true,
      trunkGroupId: trunkCtx.trunkGroupId,
      callLocalDate,
      missingRateReason: null,
    };
  }

  if (!trunkCtx.tariffPlanId) {
    return {
      tariffPlanId: null,
      localCallsFree: true,
      rateVersionId: null,
      rateVersionName: null,
      patterns: [],
      isPrivateTieTrunk: false,
      trunkGroupId: trunkCtx.trunkGroupId,
      callLocalDate,
      missingRateReason: 'No tariff plan configured for controller or trunk group.',
    };
  }

  const planRow = db
    .prepare('SELECT local_calls_free FROM tariff_plans WHERE id = ?')
    .get(trunkCtx.tariffPlanId) as { local_calls_free: number } | undefined;
  const localCallsFree = planRow ? Boolean(planRow.local_calls_free) : true;

  const rv = resolveEffectiveRateVersion(trunkCtx.tariffPlanId, callLocalDate);
  if (!rv) {
    return {
      tariffPlanId: trunkCtx.tariffPlanId,
      localCallsFree,
      rateVersionId: null,
      rateVersionName: null,
      patterns: [],
      isPrivateTieTrunk: false,
      trunkGroupId: trunkCtx.trunkGroupId,
      callLocalDate,
      missingRateReason: `No published tariff version effective on ${callLocalDate} for tariff plan #${trunkCtx.tariffPlanId}.`,
    };
  }

  return {
    tariffPlanId: trunkCtx.tariffPlanId,
    localCallsFree,
    rateVersionId: rv.id,
    rateVersionName: rv.version_name,
    patterns: loadPatternsForRateVersion(rv.id),
    isPrivateTieTrunk: false,
    trunkGroupId: trunkCtx.trunkGroupId,
    callLocalDate,
    missingRateReason: null,
  };
}
