export interface RatingPatternRule {
  id: number;
  rateName: string;
  callType: string;
  pattern: string;
  priority: number;
  initialChargeCentavos: number;
  initialIntervalSec: number;
  subsequentChargeCentavos: number;
  subsequentIntervalSec: number;
  subscriberMarkupPct: number;
  minDurationSec: number;
  connectionFeeCentavos: number;
  roundingMode: 'ceil' | 'proportional';
  timeBand: string;
  taxPercent: number;
  enabled: boolean;
}

export interface RatingTrace {
  status: 'RATED' | 'FREE' | 'UNRATED' | 'EXCLUDED';
  reason: string;
  matchedPatternId: number | null;
  matchedRateName: string | null;
  durationSec: number;
  initialChargeCentavos: number;
  subsequentUnits: string;
  subsequentChargeCentavos: number;
  connectionFeeCentavos: number;
  baseSubtotalCentavos: number;
  subscriberChargeCentavos: number;
  taxPercent: number;
  taxCentavos: number;
  totalBaseWithTaxCentavos: number;
  totalSubscriberWithTaxCentavos: number;
}

export function calculateChargeFromRule(params: {
  durationSec: number;
  initialChargeCentavos: number;
  initialIntervalSec: number;
  subsequentChargeCentavos: number;
  subsequentIntervalSec: number;
  connectionFeeCentavos: number;
  subscriberMarkupPct: number;
  roundingMode: 'ceil' | 'proportional';
  taxPercent: number;
  minDurationSec?: number;
}): {
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
  subsequentUnitsDisplay: string;
  subsequentCostCentavos: number;
} {
  if (params.durationSec <= 0 || (params.minDurationSec && params.durationSec < params.minDurationSec)) {
    return {
      baseCostCentavos: 0,
      subscriberChargeCentavos: 0,
      taxCentavos: 0,
      subsequentUnitsDisplay: '0',
      subsequentCostCentavos: 0,
    };
  }

  const remainingSec = Math.max(0, params.durationSec - params.initialIntervalSec);
  let subsequentCostCentavos = 0;
  let subsequentUnitsDisplay = '0';

  if (remainingSec > 0 && params.subsequentIntervalSec > 0) {
    if (params.roundingMode === 'ceil') {
      const units = Math.ceil(remainingSec / params.subsequentIntervalSec);
      subsequentUnitsDisplay = String(units);
      subsequentCostCentavos = units * params.subsequentChargeCentavos;
    } else {
      // Integer rational multiplication before rounding to centavos
      const exactUnits = remainingSec / params.subsequentIntervalSec;
      subsequentUnitsDisplay = exactUnits.toFixed(2);
      subsequentCostCentavos = Math.round(
        (remainingSec * params.subsequentChargeCentavos) / params.subsequentIntervalSec
      );
    }
  }

  const baseCostCentavos =
    params.connectionFeeCentavos + params.initialChargeCentavos + subsequentCostCentavos;

  const subscriberChargeCentavos = Math.round(
    (baseCostCentavos * (100 + params.subscriberMarkupPct)) / 100
  );

  const taxCentavos = Math.round((subscriberChargeCentavos * params.taxPercent) / 100);

  return {
    baseCostCentavos,
    subscriberChargeCentavos,
    taxCentavos,
    subsequentUnitsDisplay,
    subsequentCostCentavos,
  };
}

export function rateClassifiedCall(params: {
  direction: string;
  destinationType: string;
  outcome: string;
  durationSec: number;
  normalizedDigits: string;
  patterns: RatingPatternRule[];
  localCallsFree?: boolean;
}): RatingTrace {
  if (params.outcome !== 'ANSWERED' || params.durationSec <= 0) {
    return {
      status: 'FREE',
      reason: `Unanswered or zero-duration call (${params.outcome}) carries zero charge by default.`,
      matchedPatternId: null,
      matchedRateName: null,
      durationSec: params.durationSec,
      initialChargeCentavos: 0,
      subsequentUnits: '0',
      subsequentChargeCentavos: 0,
      connectionFeeCentavos: 0,
      baseSubtotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxPercent: 0,
      taxCentavos: 0,
      totalBaseWithTaxCentavos: 0,
      totalSubscriberWithTaxCentavos: 0,
    };
  }

  if (params.direction === 'INTERNAL' || params.direction === 'TRANSIT') {
    return {
      status: 'FREE',
      reason: `${params.direction} call has no external trunk charge.`,
      matchedPatternId: null,
      matchedRateName: null,
      durationSec: params.durationSec,
      initialChargeCentavos: 0,
      subsequentUnits: '0',
      subsequentChargeCentavos: 0,
      connectionFeeCentavos: 0,
      baseSubtotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxPercent: 0,
      taxCentavos: 0,
      totalBaseWithTaxCentavos: 0,
      totalSubscriberWithTaxCentavos: 0,
    };
  }

  if (params.direction === 'INBOUND' && params.destinationType !== 'TOLL_FREE') {
    return {
      status: 'FREE',
      reason: 'Standard inbound call is zero-rated unless toll-free DNIS rate is configured.',
      matchedPatternId: null,
      matchedRateName: null,
      durationSec: params.durationSec,
      initialChargeCentavos: 0,
      subsequentUnits: '0',
      subsequentChargeCentavos: 0,
      connectionFeeCentavos: 0,
      baseSubtotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxPercent: 0,
      taxCentavos: 0,
      totalBaseWithTaxCentavos: 0,
      totalSubscriberWithTaxCentavos: 0,
    };
  }

  if (params.destinationType === 'SPECIAL_SERVICE' || params.destinationType === 'TOLL_FREE') {
    return {
      status: 'FREE',
      reason: `${params.destinationType} destination is zero-rated.`,
      matchedPatternId: null,
      matchedRateName: null,
      durationSec: params.durationSec,
      initialChargeCentavos: 0,
      subsequentUnits: '0',
      subsequentChargeCentavos: 0,
      connectionFeeCentavos: 0,
      baseSubtotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxPercent: 0,
      taxCentavos: 0,
      totalBaseWithTaxCentavos: 0,
      totalSubscriberWithTaxCentavos: 0,
    };
  }

  if (params.destinationType === 'LOCAL' && params.localCallsFree) {
    return {
      status: 'FREE',
      reason: 'Local outbound call is included free in the assigned tariff plan.',
      matchedPatternId: null,
      matchedRateName: 'Included Local Allowance',
      durationSec: params.durationSec,
      initialChargeCentavos: 0,
      subsequentUnits: '0',
      subsequentChargeCentavos: 0,
      connectionFeeCentavos: 0,
      baseSubtotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxPercent: 0,
      taxCentavos: 0,
      totalBaseWithTaxCentavos: 0,
      totalSubscriberWithTaxCentavos: 0,
    };
  }

  // Match active digit patterns by specificity/priority — NEVER fall back to arbitrary local rate for unknown destinations!
  const enabledPatterns = params.patterns
    .filter((p) => p.enabled)
    .sort((a, b) => b.priority - a.priority || b.pattern.length - a.pattern.length);

  const matched = enabledPatterns.find((p) => {
    if (p.callType !== params.destinationType) return false;
    if (p.pattern === '*') return true;
    try {
      const re = new RegExp(p.pattern);
      return re.test(params.normalizedDigits);
    } catch {
      return params.normalizedDigits.startsWith(p.pattern);
    }
  });

  if (!matched) {
    return {
      status: 'UNRATED',
      reason: `No active tariff rule matched destination type '${params.destinationType}' (${params.normalizedDigits || 'no digits'}). Marked Unrated to avoid silent mispricing.`,
      matchedPatternId: null,
      matchedRateName: null,
      durationSec: params.durationSec,
      initialChargeCentavos: 0,
      subsequentUnits: '0',
      subsequentChargeCentavos: 0,
      connectionFeeCentavos: 0,
      baseSubtotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxPercent: 0,
      taxCentavos: 0,
      totalBaseWithTaxCentavos: 0,
      totalSubscriberWithTaxCentavos: 0,
    };
  }

  const calc = calculateChargeFromRule({
    durationSec: params.durationSec,
    initialChargeCentavos: matched.initialChargeCentavos,
    initialIntervalSec: matched.initialIntervalSec,
    subsequentChargeCentavos: matched.subsequentChargeCentavos,
    subsequentIntervalSec: matched.subsequentIntervalSec,
    connectionFeeCentavos: matched.connectionFeeCentavos,
    subscriberMarkupPct: matched.subscriberMarkupPct,
    roundingMode: matched.roundingMode,
    taxPercent: matched.taxPercent,
    minDurationSec: matched.minDurationSec,
  });

  const baseTax = Math.round((calc.baseCostCentavos * matched.taxPercent) / 100);

  return {
    status: 'RATED',
    reason: `Matched '${matched.rateName}' (${matched.callType})`,
    matchedPatternId: matched.id,
    matchedRateName: matched.rateName,
    durationSec: params.durationSec,
    initialChargeCentavos: matched.initialChargeCentavos,
    subsequentUnits: calc.subsequentUnitsDisplay,
    subsequentChargeCentavos: calc.subsequentCostCentavos,
    connectionFeeCentavos: matched.connectionFeeCentavos,
    baseSubtotalCentavos: calc.baseCostCentavos,
    subscriberChargeCentavos: calc.subscriberChargeCentavos,
    taxPercent: matched.taxPercent,
    taxCentavos: calc.taxCentavos,
    totalBaseWithTaxCentavos: calc.baseCostCentavos + baseTax,
    totalSubscriberWithTaxCentavos: calc.subscriberChargeCentavos + calc.taxCentavos,
  };
}
