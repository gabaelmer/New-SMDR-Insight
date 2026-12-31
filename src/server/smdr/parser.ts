import { AUTO_DETECT_PROFILE_CODE, SMDR_PROFILES, type SmdrProfileDefinition } from './profiles.ts';
import { getZonedParts, zonedWallClockToUtcDate } from './timezone.ts';

export interface ParsedFieldDetail {
  name: string;
  label: string;
  start: number;
  end: number;
  rawSlice: string;
  value: string;
  type: string;
}

export interface ParsedSmdrResult {
  ok: boolean;
  recordType: 'call' | 'time_change' | 'clock_malfunction' | 'unknown';
  profileCode: string | null;
  startedAtIso?: string;
  yearInferred?: boolean;
  durationSec?: number;
  timeToAnswerSec?: number | null;
  longCallFlag?: boolean;
  callingParty?: string;
  calledParty?: string;
  dialedDigits?: string | null;
  trunkNumber?: string | null;
  completionStatus?: string;
  transferFlag?: string | null;
  thirdParty?: string | null;
  accountCode?: string | null;
  systemId?: string | null;
  ani?: string | null;
  dnis?: string | null;
  callIdentifier?: string | null;
  callSequenceId?: string | null;
  associatedCallId?: string | null;
  networkOli?: string | null;
  callingLocation?: string | null;
  calledLocation?: string | null;
  fields?: ParsedFieldDetail[];
  diagnostics: string[];
  errorCode?: string;
  errorMessage?: string;
}

export function cleanTelnetAndLineEndings(rawChunk: string): string {
  // Remove Telnet IAC sequences, NUL bytes, and CR/LF without trimming fixed-width spaces!
  let cleaned = '';
  for (let i = 0; i < rawChunk.length; i++) {
    const code = rawChunk.charCodeAt(i);
    if (code === 0xff) {
      if (i + 1 >= rawChunk.length) break;
      const cmd = rawChunk.charCodeAt(i + 1);
      if (cmd === 0xff) {
        // Escaped literal 0xFF (IAC IAC)
        cleaned += rawChunk[i];
        i += 1;
      } else if (cmd >= 0xfb && cmd <= 0xfe) {
        // 3-byte negotiation: IAC WILL/WONT/DO/DONT <option>
        i += 2;
      } else if (cmd === 0xfa) {
        // Subnegotiation: IAC SB ... IAC SE (0xFF 0xF0)
        i += 2;
        while (i < rawChunk.length) {
          if (rawChunk.charCodeAt(i) === 0xff && i + 1 < rawChunk.length && rawChunk.charCodeAt(i + 1) === 0xf0) {
            i += 1;
            break;
          }
          i += 1;
        }
      } else {
        // 2-byte command (e.g., IAC NOP 0xF1 .. IAC GA 0xF9)
        i += 1;
      }
      continue;
    }
    if (code === 0x00 || code === 0x0d || code === 0x0a) continue;
    cleaned += rawChunk[i];
  }
  return cleaned;
}

function parseDurationToSeconds(rawDuration: string): number | null {
  const trimmed = rawDuration.trim();
  if (!trimmed) return 0;
  // Mitel SMDR duration is HH:MM:SS or HHHH:MM:SS (3 colon-separated numeric parts)
  const m = /^(\d{2,4}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  if (minutes > 59 || seconds > 59) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

function parseDateAndTime(
  dateStr: string,
  timeStr: string,
  referenceDate: Date,
  timeZone: string = 'UTC'
): { iso: string; yearInferred: boolean; warnings: string[] } | null {
  const dTrim = dateStr.trim();
  const tTrim = timeStr.trim();
  const dMatch = /^(\d{2})\/(\d{2})$/.exec(dTrim);
  if (!dMatch) return null;
  const month = Number(dMatch[1]);
  const day = Number(dMatch[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  let hour = 0;
  let minute = 0;
  let second = 0;
  const tMatch24 = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(tTrim);
  const tMatch12 = /^(\d{2}):(\d{2})(?::(\d{2}))?([APap])$/.exec(tTrim);
  if (tMatch24) {
    hour = Number(tMatch24[1]);
    minute = Number(tMatch24[2]);
    second = tMatch24[3] ? Number(tMatch24[3]) : 0;
  } else if (tMatch12) {
    hour = Number(tMatch12[1]);
    minute = Number(tMatch12[2]);
    second = tMatch12[3] ? Number(tMatch12[3]) : 0;
    const meridiem = tMatch12[4].toUpperCase();
    if (hour < 1 || hour > 12) return null;
    if (meridiem === 'P' && hour < 12) hour += 12;
    if (meridiem === 'A' && hour === 12) hour = 0;
  } else {
    return null;
  }

  if (hour > 23 || minute > 59 || second > 59) return null;

  // Infer year in the controller's local calendar timezone with Dec/Jan rollover handling
  const refParts = getZonedParts(referenceDate, timeZone);
  let inferredYear = refParts.year;
  const warnings: string[] = [];
  if (refParts.month === 1 && month === 12) {
    inferredYear = refParts.year - 1;
    warnings.push('Year rollover applied (December SMDR record received in January).');
  } else if (refParts.month === 12 && month === 1) {
    inferredYear = refParts.year + 1;
    warnings.push('Year rollover applied (January SMDR record received in December).');
  }

  const dt = zonedWallClockToUtcDate(inferredYear, month, day, hour, minute, second, timeZone);
  if (!dt) {
    return null;
  }
  return { iso: dt.toISOString(), yearInferred: true, warnings };
}

const MIN_TRIMMED_LENGTH: Record<string, number> = {
  standard_90: 61,
  extended_101: 67,
  standard_112: 61,
  extended_120: 67,
  standard_131: 61,
  extended_139: 67,
  level1_169: 67,
  level2_207: 70,
};

function isValidTimeSlice(timeStr: string, requireSeconds: boolean): boolean {
  const tTrim = timeStr.trim();
  if (requireSeconds) {
    const m24 = /^(\d{2}):(\d{2}):(\d{2})$/.exec(tTrim);
    if (m24) return Number(m24[1]) <= 23 && Number(m24[2]) <= 59 && Number(m24[3]) <= 59;
    const m12 = /^(\d{2}):(\d{2}):(\d{2})([APap])$/.exec(tTrim);
    if (m12) {
      const h = Number(m12[1]);
      return h >= 1 && h <= 12 && Number(m12[2]) <= 59 && Number(m12[3]) <= 59;
    }
    return false;
  }
  const m24 = /^(\d{2}):(\d{2})$/.exec(tTrim);
  if (m24) return Number(m24[1]) <= 23 && Number(m24[2]) <= 59;
  const m12 = /^(\d{2}):(\d{2})([APap])$/.exec(tTrim);
  if (m12) {
    const h = Number(m12[1]);
    return h >= 1 && h <= 12 && Number(m12[2]) <= 59;
  }
  return false;
}

function evaluateProfileFitness(
  rawLine: string,
  profile: SmdrProfileDefinition
): { valid: boolean; exactLength: boolean; trimmedMatch: boolean; score: number } {
  const rawLen = rawLine.length;
  const trimmedEndLen = rawLine.replace(/ +$/, '').length;
  const exactLength = rawLen === profile.recordLength;

  if (trimmedEndLen > profile.recordLength) {
    return { valid: false, exactLength, trimmedMatch: false, score: -1 };
  }

  const minLen = MIN_TRIMMED_LENGTH[profile.code] ?? profile.recordLength;
  const trimmedMatch = !exactLength && trimmedEndLen >= minLen;
  if (!exactLength && !trimmedMatch) {
    return { valid: false, exactLength: false, trimmedMatch: false, score: -1 };
  }

  const flag = rawLine[0] ?? ' ';
  if (![' ', '%', '+', '-', '*'].includes(flag)) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  // Verify single-space fixed-width separators between adjacent core fields (excluding optional flag slots)
  for (let i = 0; i < profile.fields.length - 1; i++) {
    const curr = profile.fields[i];
    const next = profile.fields[i + 1];
    if (
      next.start === curr.end + 1 &&
      curr.end < rawLen &&
      curr.end < 75 &&
      curr.name !== 'completion_status' &&
      curr.name !== 'attendant_flag'
    ) {
      if (rawLine[curr.end] !== ' ') {
        return { valid: false, exactLength, trimmedMatch, score: -1 };
      }
    }
  }

  const byName = new Map<string, string>();
  for (const spec of profile.fields) {
    byName.set(spec.name, rawLine.slice(spec.start, spec.end).trim());
  }

  const dMatch = /^(\d{2})\/(\d{2})$/.exec(byName.get('date') ?? '');
  if (!dMatch) return { valid: false, exactLength, trimmedMatch, score: -1 };
  const month = Number(dMatch[1]);
  const day = Number(dMatch[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }
  const dateProbe = new Date(Date.UTC(2024, month - 1, day));
  if (dateProbe.getUTCMonth() + 1 !== month || dateProbe.getUTCDate() !== day) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  const startTimeSpec = profile.fields.find((f) => f.name === 'start_time');
  const requireSeconds = (startTimeSpec ? startTimeSpec.end - startTimeSpec.start : 5) >= 8;
  if (!isValidTimeSlice(byName.get('start_time') ?? '', requireSeconds)) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  const rawDuration = byName.get('duration') ?? '';
  if (rawDuration && (!rawDuration.includes(':') || parseDurationToSeconds(rawDuration) === null)) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  const tta = byName.get('time_to_answer') ?? '';
  if (tta && !/^(\d+|\*+)$/.test(tta)) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  const calling = byName.get('calling_party') ?? '';
  const called = byName.get('called_party') ?? '';
  if (!calling && !called) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  const comp = byName.get('completion_status') ?? '';
  if (comp.length > 1) {
    return { valid: false, exactLength, trimmedMatch, score: -1 };
  }

  // Prefer exact length match, then tightest fitting profile for trimmed lines
  const score = (exactLength ? 1000 : 500) - (profile.recordLength - trimmedEndLen);
  return { valid: true, exactLength, trimmedMatch, score };
}

export function selectParserProfile(
  rawLine: string,
  configuredProfileCode?: string | null
): { profile: SmdrProfileDefinition | null; reason: string } {
  const len = rawLine.length;
  const isAuto = !configuredProfileCode || configuredProfileCode === AUTO_DETECT_PROFILE_CODE;
  const allProfiles = Object.values(SMDR_PROFILES);

  // 1. Check explicit configured profile first when not in Auto-Detect mode
  if (!isAuto && SMDR_PROFILES[configuredProfileCode]) {
    const cfg = SMDR_PROFILES[configuredProfileCode];
    const fit = evaluateProfileFitness(rawLine, cfg);
    if (cfg.recordLength === len && fit.valid) {
      return { profile: cfg, reason: `Matched configured profile ${cfg.code} (${len} chars)` };
    }
    if (fit.trimmedMatch && fit.valid) {
      return {
        profile: cfg,
        reason: `Matched configured profile ${cfg.code} (${len} chars; trimmed from ${cfg.recordLength})`,
      };
    }
  }

  // 2. Evaluate structural + length fitness across all 8 MiVB formats (90..207 chars)
  const candidates = allProfiles
    .map((profile) => ({ profile, fit: evaluateProfileFitness(rawLine, profile) }))
    .filter((item) => item.fit.valid)
    .sort((a, b) => b.fit.score - a.fit.score);

  if (candidates.length > 0) {
    const best = candidates[0];
    const modeLabel = best.fit.exactLength
      ? `${best.profile.code} (${len} chars)`
      : `${best.profile.code} (${len} chars; normalized to ${best.profile.recordLength}-char layout)`;
    return {
      profile: best.profile,
      reason: isAuto
        ? `Auto-detected ${modeLabel}`
        : `Auto-detected ${modeLabel}; differs from controller default (${configuredProfileCode})`,
    };
  }

  // 3. Preserve exact-length fallback so records with bad date/duration surface specific field errors
  const exactFallback = allProfiles.find((p) => p.recordLength === len);
  if (exactFallback) {
    return {
      profile: exactFallback,
      reason: isAuto
        ? `Detected ${exactFallback.code} by record length (${len} chars)`
        : exactFallback.code === configuredProfileCode
          ? `Matched configured profile ${exactFallback.code} (${len} chars)`
          : `Auto-selected ${exactFallback.code} (${len} chars); differs from controller default (${configuredProfileCode})`,
    };
  }

  return {
    profile: null,
    reason: `Unsupported fixed-width length ${len}; expected MiVB formats (90, 101, 112, 120, 131, 139, 169, or 207 chars)`,
  };
}

export function parseSmdrRecord(
  rawLineInput: string,
  configuredProfileCode?: string | null,
  receivedAt: Date = new Date(),
  timeZone: string = 'UTC'
): ParsedSmdrResult {
  const rawLine = cleanTelnetAndLineEndings(rawLineInput);
  const diagnostics: string[] = [];

  if (!rawLine || rawLine.length === 0) {
    return {
      ok: false,
      recordType: 'unknown',
      profileCode: null,
      diagnostics,
      errorCode: 'EMPTY_RECORD',
      errorMessage: 'Empty SMDR line received.',
    };
  }

  // Special records: Time Change & Clock Malfunction
  const safeReceivedAt = Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt;
  const safeReceivedIso = safeReceivedAt.toISOString();
  if (rawLine.startsWith('*') && /TIME\s*CHANGE/i.test(rawLine)) {
    return {
      ok: true,
      recordType: 'time_change',
      profileCode: configuredProfileCode ?? 'special',
      startedAtIso: safeReceivedIso,
      callingParty: 'SYSTEM',
      calledParty: 'TIME_CHANGE',
      completionStatus: 'S',
      diagnostics: ['MiVB controller time-change notification recorded.'],
    };
  }

  if (rawLine.startsWith('?') || /CLOCK\s*MALFUNCTION/i.test(rawLine)) {
    return {
      ok: true,
      recordType: 'clock_malfunction',
      profileCode: configuredProfileCode ?? 'special',
      startedAtIso: safeReceivedIso,
      callingParty: 'SYSTEM',
      calledParty: 'CLOCK_ERR',
      completionStatus: 'E',
      diagnostics: ['MiVB controller clock-malfunction special record flagged.'],
    };
  }

  const { profile, reason } = selectParserProfile(rawLine, configuredProfileCode);
  diagnostics.push(reason);

  if (!profile) {
    return {
      ok: false,
      recordType: 'unknown',
      profileCode: null,
      diagnostics,
      errorCode: 'UNKNOWN_FORMAT_LENGTH',
      errorMessage: reason,
    };
  }

  // Fixed-width slice extraction — NEVER split by whitespace!
  const fieldMap: Record<string, string> = {};
  const fields: ParsedFieldDetail[] = [];

  for (const spec of profile.fields) {
    const rawSlice = rawLine.slice(spec.start, spec.end);
    const trimmed = rawSlice.trim();
    fieldMap[spec.name] = trimmed;
    fields.push({
      name: spec.name,
      label: spec.label,
      start: spec.start,
      end: spec.end,
      rawSlice,
      value: trimmed,
      type: spec.type,
    });
  }

  const dtParsed = parseDateAndTime(fieldMap.date ?? '', fieldMap.start_time ?? '', safeReceivedAt, timeZone);
  if (!dtParsed) {
    return {
      ok: false,
      recordType: 'unknown',
      profileCode: profile.code,
      fields,
      diagnostics,
      errorCode: 'INVALID_TIMESTAMP',
      errorMessage: `Invalid SMDR date '${fieldMap.date}' or start time '${fieldMap.start_time}' at fixed offsets.`,
    };
  }
  diagnostics.push(...dtParsed.warnings);

  const durationSec = parseDurationToSeconds(fieldMap.duration ?? '');
  if (durationSec === null) {
    return {
      ok: false,
      recordType: 'unknown',
      profileCode: profile.code,
      fields,
      diagnostics,
      errorCode: 'INVALID_DURATION',
      errorMessage: `Invalid call duration '${fieldMap.duration}' at fixed offsets.`,
    };
  }

  if (!fieldMap.calling_party && !fieldMap.called_party) {
    return {
      ok: false,
      recordType: 'unknown',
      profileCode: profile.code,
      fields,
      diagnostics,
      errorCode: 'MISSING_PARTIES',
      errorMessage: 'Both calling party and called party fields are blank.',
    };
  }

  const ttaRaw = fieldMap.time_to_answer ?? '';
  let timeToAnswerSec: number | null = null;
  if (ttaRaw && /^\d+$/.test(ttaRaw)) {
    timeToAnswerSec = Number(ttaRaw);
  }

  // Determine trunk identifier from called, calling, or transfer third party (e.g. T001, X002, CO12)
  const isTrunkToken = (v: string) => /^(?:CO|[TXC])\d+$/i.test(v);
  let trunkNumber: string | null = null;
  if (isTrunkToken(fieldMap.called_party ?? '')) trunkNumber = fieldMap.called_party;
  else if (isTrunkToken(fieldMap.calling_party ?? '')) trunkNumber = fieldMap.calling_party;
  else if (isTrunkToken(fieldMap.third_party ?? '')) trunkNumber = fieldMap.third_party;

  return {
    ok: true,
    recordType: 'call',
    profileCode: profile.code,
    startedAtIso: dtParsed.iso,
    yearInferred: dtParsed.yearInferred,
    durationSec,
    timeToAnswerSec,
    longCallFlag: ['%', '+', '-'].includes(fieldMap.long_call_flag ?? ''),
    callingParty: fieldMap.calling_party || 'UNKNOWN',
    calledParty: fieldMap.called_party || 'UNKNOWN',
    dialedDigits: fieldMap.dialed_digits || null,
    trunkNumber,
    completionStatus: fieldMap.completion_status || 'A',
    transferFlag: fieldMap.transfer_flag || null,
    thirdParty: fieldMap.third_party || null,
    accountCode: fieldMap.account_code || null,
    systemId: fieldMap.system_id || null,
    ani: fieldMap.ani || null,
    dnis: fieldMap.dnis || null,
    callIdentifier: fieldMap.call_identifier || null,
    callSequenceId: fieldMap.call_sequence_id || null,
    associatedCallId: fieldMap.associated_call_id || null,
    networkOli: fieldMap.network_oli || null,
    callingLocation: fieldMap.calling_location || null,
    calledLocation: fieldMap.called_location || null,
    fields,
    diagnostics,
  };
}
