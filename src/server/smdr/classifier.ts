export type CallDirection = 'OUTBOUND' | 'INBOUND' | 'INTERNAL' | 'TRANSIT' | 'UNKNOWN';
export type DestinationType =
  | 'LOCAL'
  | 'NDD'
  | 'MOBILE'
  | 'IDD'
  | 'TOLL_FREE'
  | 'SPECIAL_SERVICE'
  | 'PRIVATE_NETWORK'
  | 'INVALID'
  | 'UNKNOWN';
export type CallOutcome =
  | 'ANSWERED'
  | 'UNANSWERED'
  | 'BUSY'
  | 'FAILED'
  | 'TOLL_DENIED'
  | 'DND'
  | 'UNKNOWN';
export type BillingStatus = 'RATED' | 'FREE' | 'UNRATED' | 'EXCLUDED' | 'REVIEW_REQUIRED';

export interface AreaCodeRule {
  countryCode: string;
  areaCode: string;
  areaName: string;
  subscriberLength: number;
  status: string;
}

export interface DialingClassificationInput {
  homeAreaCode: string;
  trunkAccessCode?: string;
  digitInputMode: 'user' | 'smdr';
  dialedNumber: string;
  areaCodes: AreaCodeRule[];
}

export interface NumberClassificationResult {
  destinationType: DestinationType;
  normalizedDigits: string;
  matchedAreaCode: string | null;
  matchedAreaName: string | null;
  reason: string;
}

export interface FullCallClassification {
  direction: CallDirection;
  destinationType: DestinationType;
  outcome: CallOutcome;
  normalizedDigits: string;
  matchedAreaCode: string | null;
  reason: string;
}

export const DEFAULT_PH_AREA_CODES: AreaCodeRule[] = [
  { countryCode: '63', areaCode: '02', areaName: 'Greater Metro Manila', subscriberLength: 8, status: 'active' },
  { countryCode: '63', areaCode: '032', areaName: 'Cebu', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '036', areaName: 'Capiz / Aklan / Antique', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '033', areaName: 'Iloilo / Guimaras', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '034', areaName: 'Negros Occidental', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '042', areaName: 'Quezon / Aurora / Marinduque', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '045', areaName: 'Pampanga / Tarlac', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '046', areaName: 'Cavite', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '074', areaName: 'Benguet / Baguio', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '082', areaName: 'Davao del Sur / Davao City', subscriberLength: 7, status: 'active' },
  { countryCode: '63', areaCode: '088', areaName: 'Misamis Oriental / Cagayan de Oro', subscriberLength: 7, status: 'active' },
];

export function classifyPhilippineNumber(input: DialingClassificationInput): NumberClassificationResult {
  const accessCode = input.trunkAccessCode ?? '9';
  const rawTrimmed = input.dialedNumber.trim();
  const hasPlus = rawTrimmed.startsWith('+');
  let digits = rawTrimmed.replace(/[^0-9]/g, '');

  const activeAreas = input.areaCodes.filter((a) => a.status === 'active');
  const home = activeAreas.find((a) => a.areaCode === input.homeAreaCode);

  if (!digits) {
    return {
      destinationType: 'INVALID',
      normalizedDigits: '',
      matchedAreaCode: null,
      matchedAreaName: null,
      reason: 'No destination digits supplied.',
    };
  }

  if (input.digitInputMode === 'user') {
    if (!digits.startsWith(accessCode)) {
      return {
        destinationType: 'INVALID',
        normalizedDigits: digits,
        matchedAreaCode: null,
        matchedAreaName: null,
        reason: `Configured trunk access code '${accessCode}' is missing in user-dialed mode.`,
      };
    }
    digits = digits.slice(accessCode.length);
  } else {
    // SMDR trunk-digit mode: handle optional +63 / 0063 internationalized Philippine digits or ARS-stripped access code
    if (hasPlus && digits.startsWith('63')) {
      digits = '0' + digits.slice(2);
    } else if (digits.startsWith('0063')) {
      digits = '0' + digits.slice(4);
    } else if (
      accessCode &&
      digits.startsWith(accessCode) &&
      (digits.length === (home?.subscriberLength ?? 8) + accessCode.length ||
        digits.slice(accessCode.length).startsWith('0'))
    ) {
      digits = digits.slice(accessCode.length);
    }
  }

  if (!digits) {
    return {
      destinationType: 'INVALID',
      normalizedDigits: '',
      matchedAreaCode: null,
      matchedAreaName: null,
      reason: 'No destination digits remain after access code normalization.',
    };
  }

  // Emergency & Special Service short codes (911, 117, 143, etc.)
  if (/^(911|117|143|122|166)$/.test(digits)) {
    return {
      destinationType: 'SPECIAL_SERVICE',
      normalizedDigits: digits,
      matchedAreaCode: null,
      matchedAreaName: null,
      reason: 'Recognized Philippine emergency or special service number.',
    };
  }

  // Toll-free numbers (1800...)
  if (/^1800\d{4,10}$/.test(digits)) {
    return {
      destinationType: 'TOLL_FREE',
      normalizedDigits: digits,
      matchedAreaCode: null,
      matchedAreaName: null,
      reason: 'Matches domestic 1800 toll-free pattern.',
    };
  }

  // International Direct Dialing (00 + country + subscriber)
  if (digits.startsWith('00')) {
    if (digits.length >= 6) {
      return {
        destinationType: 'IDD',
        normalizedDigits: digits,
        matchedAreaCode: null,
        matchedAreaName: 'International',
        reason: 'International access prefix 00 with destination country digits.',
      };
    }
    return {
      destinationType: 'INVALID',
      normalizedDigits: digits,
      matchedAreaCode: null,
      matchedAreaName: null,
      reason: 'Incomplete international IDD digit string.',
    };
  }

  // Philippine Mobile (09XXXXXXXXX — strictly 11 digits starting with 09)
  if (/^09\d{9}$/.test(digits)) {
    return {
      destinationType: 'MOBILE',
      normalizedDigits: digits,
      matchedAreaCode: '09',
      matchedAreaName: 'Philippine Mobile Network',
      reason: 'Matches 11-digit Philippine mobile number pattern (09XXXXXXXXX).',
    };
  }

  // Any other 0-prefixed number must match an active area code and exact subscriber length
  if (digits.startsWith('0')) {
    const sortedAreas = activeAreas.slice().sort((a, b) => b.areaCode.length - a.areaCode.length);
    const matched = sortedAreas.find((a) => digits.startsWith(a.areaCode));
    if (!matched) {
      return {
        destinationType: 'INVALID',
        normalizedDigits: digits,
        matchedAreaCode: null,
        matchedAreaName: null,
        reason: 'No matching area code in active Philippine numbering directory.',
      };
    }
    const subscriberLen = digits.length - matched.areaCode.length;
    if (subscriberLen !== matched.subscriberLength) {
      return {
        destinationType: 'INVALID',
        normalizedDigits: digits,
        matchedAreaCode: matched.areaCode,
        matchedAreaName: matched.areaName,
        reason: `Expected ${matched.subscriberLength} subscriber digits for ${matched.areaName} (${matched.areaCode}), received ${subscriberLen}.`,
      };
    }
    return {
      destinationType: matched.areaCode === input.homeAreaCode ? 'LOCAL' : 'NDD',
      normalizedDigits: digits,
      matchedAreaCode: matched.areaCode,
      matchedAreaName: matched.areaName,
      reason:
        matched.areaCode === input.homeAreaCode
          ? `${matched.areaName} (${matched.areaCode}) matches PBX home area.`
          : `${matched.areaName} (${matched.areaCode}) is domestic long-distance (NDD) from home area ${input.homeAreaCode}.`,
    };
  }

  // Local subscriber number dialed without area code
  if (!home) {
    return {
      destinationType: 'UNKNOWN',
      normalizedDigits: digits,
      matchedAreaCode: null,
      matchedAreaName: null,
      reason: `Home area code ${input.homeAreaCode} not found in directory.`,
    };
  }

  if (digits.length === home.subscriberLength) {
    return {
      destinationType: 'LOCAL',
      normalizedDigits: digits,
      matchedAreaCode: home.areaCode,
      matchedAreaName: home.areaName,
      reason: `Matches ${home.areaName} (${home.areaCode}) ${home.subscriberLength}-digit local subscriber length.`,
    };
  }

  return {
    destinationType: 'INVALID',
    normalizedDigits: digits,
    matchedAreaCode: home.areaCode,
    matchedAreaName: home.areaName,
    reason: `Incorrect local subscriber length (${digits.length}); ${home.areaName} requires ${home.subscriberLength} digits.`,
  };
}

export function classifyCallLeg(params: {
  callingParty: string;
  calledParty: string;
  dialedDigits: string | null;
  ani: string | null;
  completionStatus: string;
  durationSec: number;
  homeAreaCode: string;
  trunkAccessCode: string;
  digitInputMode: 'user' | 'smdr';
  areaCodes: AreaCodeRule[];
  isPrivateTieTrunk?: boolean;
}): FullCallClassification {
  const isTrunk = (p: string) => /^[TXC]/i.test(p.trim());
  const callingIsTrunk = isTrunk(params.callingParty);
  const calledIsTrunk = isTrunk(params.calledParty);

  // Outcome from SMDR completion flag + duration
  let outcome: CallOutcome = 'ANSWERED';
  const comp = (params.completionStatus || '').toUpperCase();
  if (comp === 'B') outcome = 'BUSY';
  else if (comp === 'D') outcome = 'DND';
  else if (comp === 'E' || comp === 'F') outcome = 'FAILED';
  else if (comp === 'O') outcome = 'TOLL_DENIED';
  else if (comp === 'U' || (params.durationSec === 0 && comp !== 'A')) outcome = 'UNANSWERED';
  else if (params.durationSec === 0) outcome = 'UNANSWERED';

  // Step 1: Classify direction from SMDR call fields & trunk mappings BEFORE numbering classification
  let direction: CallDirection = 'UNKNOWN';
  if (callingIsTrunk && calledIsTrunk) {
    direction = 'TRANSIT';
  } else if (!callingIsTrunk && calledIsTrunk) {
    direction = params.isPrivateTieTrunk ? 'INTERNAL' : 'OUTBOUND';
  } else if (callingIsTrunk && !calledIsTrunk) {
    direction = params.isPrivateTieTrunk ? 'INTERNAL' : 'INBOUND';
  } else if (/^\d{3,7}$/.test(params.callingParty) && /^\d{3,7}$/.test(params.calledParty)) {
    direction = 'INTERNAL';
  }

  if (direction === 'INTERNAL') {
    return {
      direction: 'INTERNAL',
      destinationType: 'PRIVATE_NETWORK',
      outcome,
      normalizedDigits: params.calledParty,
      matchedAreaCode: null,
      reason: params.isPrivateTieTrunk
        ? 'Routed over private inter-PBX tie trunk.'
        : 'Internal station-to-station call.',
    };
  }

  if (direction === 'TRANSIT') {
    return {
      direction: 'TRANSIT',
      destinationType: 'PRIVATE_NETWORK',
      outcome,
      normalizedDigits: params.dialedDigits ?? params.calledParty,
      matchedAreaCode: null,
      reason: 'Tandem trunk-to-trunk transit call.',
    };
  }

  if (direction === 'INBOUND') {
    const callerNum = params.ani || params.dialedDigits || '';
    if (!callerNum) {
      return {
        direction: 'INBOUND',
        destinationType: 'UNKNOWN',
        outcome,
        normalizedDigits: '',
        matchedAreaCode: null,
        reason: 'Inbound trunk call with withheld or unavailable ANI.',
      };
    }
    const originCheck = classifyPhilippineNumber({
      homeAreaCode: params.homeAreaCode,
      trunkAccessCode: params.trunkAccessCode,
      digitInputMode: 'smdr',
      dialedNumber: callerNum,
      areaCodes: params.areaCodes,
    });
    return {
      direction: 'INBOUND',
      destinationType: originCheck.destinationType === 'INVALID' ? 'UNKNOWN' : originCheck.destinationType,
      outcome,
      normalizedDigits: originCheck.normalizedDigits,
      matchedAreaCode: originCheck.matchedAreaCode,
      reason: `Inbound call; origin classified as ${originCheck.destinationType} (${originCheck.reason})`,
    };
  }

  if (direction === 'OUTBOUND') {
    const numberToClassify = params.dialedDigits || '';
    if (!numberToClassify) {
      return {
        direction: 'OUTBOUND',
        destinationType: 'UNKNOWN',
        outcome,
        normalizedDigits: '',
        matchedAreaCode: null,
        reason: 'Outbound trunk seizure with no dialed digits recorded.',
      };
    }
    const numResult = classifyPhilippineNumber({
      homeAreaCode: params.homeAreaCode,
      trunkAccessCode: params.trunkAccessCode,
      digitInputMode: params.digitInputMode,
      dialedNumber: numberToClassify,
      areaCodes: params.areaCodes,
    });
    return {
      direction: 'OUTBOUND',
      destinationType: numResult.destinationType,
      outcome,
      normalizedDigits: numResult.normalizedDigits,
      matchedAreaCode: numResult.matchedAreaCode,
      reason: numResult.reason,
    };
  }

  return {
    direction: 'UNKNOWN',
    destinationType: 'UNKNOWN',
    outcome,
    normalizedDigits: params.dialedDigits ?? '',
    matchedAreaCode: null,
    reason: 'Unable to determine call direction from SMDR party fields.',
  };
}
