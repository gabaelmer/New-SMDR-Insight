import { SMDR_PROFILES, type SmdrProfileDefinition } from './profiles.ts';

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
  // Remove Telnet IAC sequences (\xff + command + option) and CR/LF without trimming fixed-width spaces!
  let cleaned = '';
  for (let i = 0; i < rawChunk.length; i++) {
    const code = rawChunk.charCodeAt(i);
    if (code === 0xff) {
      i += 2; // skip IAC + cmd + opt
      continue;
    }
    if (code === 0x0d || code === 0x0a) continue;
    cleaned += rawChunk[i];
  }
  return cleaned;
}

function parseDurationToSeconds(rawDuration: string): number | null {
  const trimmed = rawDuration.trim();
  if (!trimmed) return 0;
  // Format HHHH:MM:SS or HH:MM:SS or MM:SS
  const parts = trimmed.split(':').map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return null;
}

function parseDateAndTime(
  dateStr: string,
  timeStr: string,
  referenceDate: Date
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
  const tMatch12 = /^(\d{2}):(\d{2})([APap])$/.exec(tTrim);
  if (tMatch24) {
    hour = Number(tMatch24[1]);
    minute = Number(tMatch24[2]);
    second = tMatch24[3] ? Number(tMatch24[3]) : 0;
  } else if (tMatch12) {
    hour = Number(tMatch12[1]);
    minute = Number(tMatch12[2]);
    const meridiem = tMatch12[3].toUpperCase();
    if (meridiem === 'P' && hour < 12) hour += 12;
    if (meridiem === 'A' && hour === 12) hour = 0;
  } else {
    return null;
  }

  if (hour > 23 || minute > 59 || second > 59) return null;

  // Infer year with Dec/Jan rollover handling
  const refYear = referenceDate.getUTCFullYear();
  const refMonth = referenceDate.getUTCMonth() + 1;
  let inferredYear = refYear;
  const warnings: string[] = [];
  if (refMonth === 1 && month === 12) {
    inferredYear = refYear - 1;
    warnings.push('Year rollover applied (December SMDR record received in January).');
  } else if (refMonth === 12 && month === 1) {
    inferredYear = refYear + 1;
    warnings.push('Year rollover applied (January SMDR record received in December).');
  }

  const dt = new Date(Date.UTC(inferredYear, month - 1, day, hour, minute, second));
  return { iso: dt.toISOString(), yearInferred: true, warnings };
}

export function selectParserProfile(
  rawLine: string,
  configuredProfileCode?: string | null
): { profile: SmdrProfileDefinition | null; reason: string } {
  const len = rawLine.length;

  // Check configured profile first (configuration-dependent validation, not length alone)
  if (configuredProfileCode && SMDR_PROFILES[configuredProfileCode]) {
    const cfg = SMDR_PROFILES[configuredProfileCode];
    if (cfg.recordLength === len) {
      return { profile: cfg, reason: `Matched configured profile ${cfg.code} (${len} chars)` };
    }
  }

  // Fallback by documented MiVB record length
  const match = Object.values(SMDR_PROFILES).find((p) => p.recordLength === len);
  if (match) {
    return {
      profile: match,
      reason: configuredProfileCode
        ? `Auto-selected ${match.code} (${len} chars); differs from controller default (${configuredProfileCode})`
        : `Detected ${match.code} (${len} chars)`,
    };
  }

  return {
    profile: null,
    reason: `Unsupported fixed-width length ${len}; expected one of 90, 101, 112, 120, 131, 139, 169, 207`,
  };
}

export function parseSmdrRecord(
  rawLineInput: string,
  configuredProfileCode?: string | null,
  receivedAt: Date = new Date()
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
  if (rawLine.startsWith('*') && /TIME\s*CHANGE/i.test(rawLine)) {
    return {
      ok: true,
      recordType: 'time_change',
      profileCode: configuredProfileCode ?? 'special',
      startedAtIso: receivedAt.toISOString(),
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
      startedAtIso: receivedAt.toISOString(),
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

  const dtParsed = parseDateAndTime(fieldMap.date ?? '', fieldMap.start_time ?? '', receivedAt);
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

  // Determine trunk identifier from calling or called party (e.g. T001, X002, CO12)
  const isTrunkToken = (v: string) => /^[TXC]/i.test(v);
  let trunkNumber: string | null = null;
  if (isTrunkToken(fieldMap.called_party ?? '')) trunkNumber = fieldMap.called_party;
  else if (isTrunkToken(fieldMap.calling_party ?? '')) trunkNumber = fieldMap.calling_party;

  return {
    ok: true,
    recordType: 'call',
    profileCode: profile.code,
    startedAtIso: dtParsed.iso,
    yearInferred: dtParsed.yearInferred,
    durationSec,
    timeToAnswerSec,
    longCallFlag: fieldMap.long_call_flag === '%' || fieldMap.long_call_flag === '+',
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
