import { describe, expect, it } from 'vitest';
import { MIVB_SMDR_GOLDEN_RULES } from '../src/lib/mivbGuidelines.ts';
import { classifyCallLeg, classifyPhilippineNumber, DEFAULT_PH_AREA_CODES } from '../src/server/smdr/classifier.ts';
import { cleanTelnetAndLineEndings, parseSmdrRecord } from '../src/server/smdr/parser.ts';
import { encodeFixedWidthRecord, SMDR_PROFILES } from '../src/server/smdr/profiles.ts';
import { calculateChargeFromRule, rateClassifiedCall } from '../src/server/smdr/rating.ts';
import { formatTimestamp, setDefaultTimeZone } from '../src/lib/api.ts';

describe('Fixed-Width SMDR Parser Engine (All 8 MiVB Formats)', () => {
  it('parses all 8 documented MiVB fixed-width lengths accurately without splitting whitespace', () => {
    const profileCodes = Object.keys(SMDR_PROFILES);
    expect(profileCodes).toHaveLength(8);

    for (const code of profileCodes) {
      const profile = SMDR_PROFILES[code];
      const hasSecondsInStart = code === 'level2_207';
      const raw = encodeFixedWidthRecord(code, {
        long_call_flag: ' ',
        date: '12/05',
        start_time: hasSecondsInStart ? '14:22:05' : '14:22',
        duration: '00:04:12',
        calling_party: '2001',
        time_to_answer: '003',
        called_party: 'T001',
        completion_status: 'A',
        dialed_digits: '09175550199',
        system_id: '001',
        call_identifier: 'A0001001',
      });
      expect(raw.length).toBe(profile.recordLength);

      const parsed = parseSmdrRecord(raw, code, new Date('2026-12-05T15:00:00Z'));
      expect(parsed.ok).toBe(true);
      expect(parsed.profileCode).toBe(code);
      expect(parsed.callingParty).toBe('2001');
      expect(parsed.calledParty).toBe('T001');
      expect(parsed.dialedDigits).toBe('09175550199');
      expect(parsed.durationSec).toBe(252);
    }
  });

  it('strips Telnet IAC bytes and handles Dec/Jan year rollover', () => {
    const raw = encodeFixedWidthRecord('level2_207', {
      date: '12/31',
      start_time: '23:55:10',
      duration: '00:02:00',
      calling_party: '2002',
      called_party: '2006',
      completion_status: 'A',
    });
    const withTelnet = '\xff\xfb\x01' + raw + '\r\n';
    expect(cleanTelnetAndLineEndings(withTelnet).length).toBe(207);

    // 2-byte commands (IAC NOP), subnegotiation (IAC SB ... IAC SE), and trailing lone IAC must not eat SMDR bytes
    const withMixedIac = '\xff\xf1\xff\xfa\x18\x00\xff\xf0\xff\xfd\x01' + raw + '\xff\r\n';
    expect(cleanTelnetAndLineEndings(withMixedIac)).toBe(raw);
    expect(parseSmdrRecord(withMixedIac, 'level2_207', new Date('2027-01-01T00:05:00Z')).ok).toBe(true);

    // Escaped literal IAC IAC (0xFF 0xFF) emits a single 0xFF without swallowing the following character
    expect(cleanTelnetAndLineEndings('A\xff\xffB')).toBe('A\xffB');

    const parsed = parseSmdrRecord(withTelnet, 'level2_207', new Date('2027-01-01T00:05:00Z'));
    expect(parsed.ok).toBe(true);
    expect(parsed.startedAtIso?.startsWith('2026-12-31')).toBe(true);
  });

  it('detects special Time Change & Clock Malfunction records and quarantines unknown formats', () => {
    const tc = parseSmdrRecord('*12/05 14:00 TIME CHANGE', 'level2_207');
    expect(tc.ok).toBe(true);
    expect(tc.recordType).toBe('time_change');

    const cm = parseSmdrRecord('?CLOCK MALFUNCTION', 'level2_207');
    expect(cm.ok).toBe(true);
    expect(cm.recordType).toBe('clock_malfunction');

    const bad = parseSmdrRecord('SHORT_UNKNOWN_LINE_42', 'level2_207');
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe('UNKNOWN_FORMAT_LENGTH');

    const truncated = parseSmdrRecord(
      ' 12/05 16:02:00 00:01:12 2001 0003 T001 A 09175550100   TRUNCATED_TEST_74',
      'auto'
    );
    expect(truncated.ok).toBe(false);
    expect(truncated.errorCode).toBe('UNKNOWN_FORMAT_LENGTH');
  });

  it('rejects impossible calendar dates instead of silently rolling forward into the next month', () => {
    const feb30 = encodeFixedWidthRecord('level2_207', {
      date: '02/30',
      start_time: '10:00:00',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
    });
    const apr31 = encodeFixedWidthRecord('standard_90', {
      date: '04/31',
      start_time: '10:00',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
    });
    const feb29 = encodeFixedWidthRecord('level2_207', {
      date: '02/29',
      start_time: '10:00:00',
      duration: '00:01:00',
      calling_party: '2001',
      called_party: '2002',
      completion_status: 'A',
    });

    const rFeb30 = parseSmdrRecord(feb30, 'level2_207', new Date('2026-03-01T12:00:00Z'));
    expect(rFeb30.ok).toBe(false);
    expect(rFeb30.errorCode).toBe('INVALID_TIMESTAMP');
    expect(parseSmdrRecord(feb30, 'auto', new Date('2026-03-01T12:00:00Z')).ok).toBe(false);

    const rApr31 = parseSmdrRecord(apr31, 'standard_90', new Date('2026-05-01T12:00:00Z'));
    expect(rApr31.ok).toBe(false);
    expect(rApr31.errorCode).toBe('INVALID_TIMESTAMP');
    expect(parseSmdrRecord(apr31, 'auto', new Date('2026-05-01T12:00:00Z')).ok).toBe(false);

    const rNonLeapFeb29 = parseSmdrRecord(feb29, 'level2_207', new Date('2026-03-01T12:00:00Z'));
    expect(rNonLeapFeb29.ok).toBe(false);
    expect(rNonLeapFeb29.errorCode).toBe('INVALID_TIMESTAMP');

    const rLeapFeb29 = parseSmdrRecord(feb29, 'auto', new Date('2024-03-01T12:00:00Z'));
    expect(rLeapFeb29.ok).toBe(true);
    expect(rLeapFeb29.startedAtIso?.startsWith('2024-02-29')).toBe(true);
  });

  it('automatically detects every MiVB SMDR format from standard_90 (90 chars) to level2_207 (207 chars) in auto mode', () => {
    const profileCodes = Object.keys(SMDR_PROFILES);
    for (const code of profileCodes) {
      const hasSecondsInStart = code === 'level2_207';
      const raw = encodeFixedWidthRecord(code, {
        long_call_flag: ' ',
        date: '12/05',
        start_time: hasSecondsInStart ? '14:22:05' : '14:22',
        duration: '00:04:12',
        calling_party: '2001',
        time_to_answer: '003',
        called_party: 'T001',
        completion_status: 'A',
        dialed_digits: '09175550199',
        account_code: '1001',
        system_id: '001',
        ani: '0288102001',
        dnis: '88102000',
        call_identifier: 'A0001001',
        call_sequence_id: '1',
        associated_call_id: 'A0001000',
        network_oli: '0001',
        calling_location: 'LOC-MNL',
        called_location: 'LOC-CEB',
      });

      const autoParsed = parseSmdrRecord(raw, 'auto', new Date('2026-12-05T15:00:00Z'));
      expect(autoParsed.ok).toBe(true);
      expect(autoParsed.profileCode).toBe(code);
      expect(autoParsed.callingParty).toBe('2001');
      expect(autoParsed.calledParty).toBe('T001');
      expect(autoParsed.dialedDigits).toBe('09175550199');
      expect(autoParsed.durationSec).toBe(252);

      // Even if a controller has a different legacy default (e.g. standard_90 vs level2_207), auto-detection adapts
      const mismatchedDefault = code === 'standard_90' ? 'level2_207' : 'standard_90';
      const adapted = parseSmdrRecord(raw, mismatchedDefault, new Date('2026-12-05T15:00:00Z'));
      expect(adapted.ok).toBe(true);
      expect(adapted.profileCode).toBe(code);

      // Trailing-space-trimmed records (as emitted by some terminal servers or log copies) also auto-detect cleanly
      const trimmed = raw.replace(/ +$/, '');
      if (trimmed.length >= 65) {
        const trimmedParsed = parseSmdrRecord(trimmed, 'auto', new Date('2026-12-05T15:00:00Z'));
        expect(trimmedParsed.ok).toBe(true);
        expect(trimmedParsed.callingParty).toBe('2001');
        expect(trimmedParsed.dialedDigits).toBe('09175550199');
      }
    }
  });

  it('parses and classifies live MiVoice Business SMDR captures across padded 207-char internal and trimmed external calls', () => {
    const refDate = new Date('2026-12-14T17:00:00Z');

    // 1. Live 207-char internal call capture (padded with trailing spaces)
    const liveInternal207 =
      ' 12/14 16:53:02  0000:02:47 1001    0004 3400                      I 3400                                  001'.padEnd(
        207,
        ' '
      );
    for (const mode of ['level2_207', 'auto'] as const) {
      const parsed = parseSmdrRecord(liveInternal207, mode, refDate);
      expect(parsed.ok).toBe(true);
      expect(parsed.profileCode).toBe('level2_207');
      expect(parsed.startedAtIso).toBe('2026-12-14T16:53:02.000Z');
      expect(parsed.durationSec).toBe(167);
      expect(parsed.callingParty).toBe('1001');
      expect(parsed.timeToAnswerSec).toBe(4);
      expect(parsed.dialedDigits).toBe('3400');
      expect(parsed.completionStatus).toBe('I');
      expect(parsed.calledParty).toBe('3400');
      expect(parsed.systemId).toBe('001');
      const cls = classifyCallLeg({
        callingParty: parsed.callingParty!,
        calledParty: parsed.calledParty!,
        dialedDigits: parsed.dialedDigits ?? null,
        ani: parsed.ani ?? null,
        dnis: parsed.dnis ?? null,
        completionStatus: parsed.completionStatus!,
        durationSec: parsed.durationSec!,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        areaCodes: DEFAULT_PH_AREA_CODES,
      });
      expect(cls.direction).toBe('INTERNAL');
      expect(cls.destinationType).toBe('PRIVATE_NETWORK');
      expect(cls.outcome).toBe('ANSWERED');
    }

    // 2. Live trimmed internal call (110 chars with '%' long-call flag)
    const sampleInternal110 =
      '%02/04 13:13:16  0000:16:38 7411    0003 7406                      I 7406                                  010';
    for (const mode of ['level2_207', 'auto'] as const) {
      const p = parseSmdrRecord(sampleInternal110, mode, new Date('2026-02-04T14:00:00Z'));
      expect(p.ok).toBe(true);
      expect(p.profileCode).toBe('level2_207');
      expect(p.longCallFlag).toBe(true);
      expect(p.durationSec).toBe(16 * 60 + 38);
      expect(p.callingParty).toBe('7411');
      expect(p.timeToAnswerSec).toBe(3);
      expect(p.calledParty).toBe('7406');
      expect(p.completionStatus).toBe('I');
      expect(p.systemId).toBe('010');
    }

    // 3. Live inbound call from mobile (163 chars, ANI + DNIS + Call ID + Sequence ID)
    const sampleInboundMobile =
      ' 02/04 13:26:52  0000:04:12 T1      0001 09151058860 4216            T3                                    010   09151058860          4216               K0100293 A';
    const pInMob = parseSmdrRecord(sampleInboundMobile, 'level2_207', new Date('2026-02-04T14:00:00Z'));
    expect(pInMob.ok).toBe(true);
    expect(pInMob.durationSec).toBe(252);
    expect(pInMob.callingParty).toBe('T1');
    expect(pInMob.calledParty).toBe('T3');
    expect(pInMob.ani).toBe('09151058860');
    expect(pInMob.dnis).toBe('4216');
    expect(pInMob.callIdentifier).toBe('K0100293');
    expect(pInMob.callSequenceId).toBe('A');
    const cInMob = classifyCallLeg({
      callingParty: pInMob.callingParty!,
      calledParty: pInMob.calledParty!,
      dialedDigits: pInMob.dialedDigits ?? null,
      ani: pInMob.ani ?? null,
      dnis: pInMob.dnis ?? null,
      completionStatus: pInMob.completionStatus!,
      durationSec: pInMob.durationSec!,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      areaCodes: DEFAULT_PH_AREA_CODES,
    });
    expect(cInMob.direction).toBe('INBOUND');
    expect(cInMob.destinationType).toBe('MOBILE');
    expect(cInMob.normalizedDigits).toBe('09151058860');

    // 4. Live inbound call from Metro Manila landline (163 chars)
    const sampleInboundLocal =
      ' 02/04 13:19:58  0000:03:33 T1           0287141420 4216           A T3                                    010   0287141420                              G0104351 B';
    const pInLoc = parseSmdrRecord(sampleInboundLocal, 'auto', new Date('2026-02-04T14:00:00Z'));
    expect(pInLoc.ok).toBe(true);
    expect(pInLoc.profileCode).toBe('level2_207');
    expect(pInLoc.ani).toBe('0287141420');
    expect(pInLoc.callIdentifier).toBe('G0104351');
    expect(pInLoc.callSequenceId).toBe('B');
    const cInLoc = classifyCallLeg({
      callingParty: pInLoc.callingParty!,
      calledParty: pInLoc.calledParty!,
      dialedDigits: pInLoc.dialedDigits ?? null,
      ani: pInLoc.ani ?? null,
      dnis: pInLoc.dnis ?? null,
      completionStatus: pInLoc.completionStatus!,
      durationSec: pInLoc.durationSec!,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      areaCodes: DEFAULT_PH_AREA_CODES,
    });
    expect(cInLoc.direction).toBe('INBOUND');
    expect(cInLoc.destinationType).toBe('LOCAL');
    expect(cInLoc.normalizedDigits).toBe('0287141420');

    // 5. Live outbound local calls (164 & 163 chars, Digits Dialed includes caller prefix '8602 89817000')
    const sampleOutboundLocal1 =
      ' 02/04 13:26:19  0000:03:12 8602         8602 89817000             A T1                                    010   108602                                  I0104333 A ';
    const sampleOutboundLocal2 =
      ' 02/04 13:23:55  0000:00:09 5520         5520 88027001             A T1                                    010   105520                                  I0104123 A';
    for (const [raw, ext, expectedDigits, callId] of [
      [sampleOutboundLocal1, '8602', '89817000', 'I0104333'],
      [sampleOutboundLocal2, '5520', '88027001', 'I0104123'],
    ] as const) {
      const p = parseSmdrRecord(raw, 'auto', new Date('2026-02-04T14:00:00Z'));
      expect(p.ok).toBe(true);
      expect(p.callingParty).toBe(ext);
      expect(p.calledParty).toBe('T1');
      expect(p.callIdentifier).toBe(callId);
      const c = classifyCallLeg({
        callingParty: p.callingParty!,
        calledParty: p.calledParty!,
        dialedDigits: p.dialedDigits ?? null,
        ani: p.ani ?? null,
        completionStatus: p.completionStatus!,
        durationSec: p.durationSec!,
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        areaCodes: DEFAULT_PH_AREA_CODES,
      });
      expect(c.direction).toBe('OUTBOUND');
      expect(c.destinationType).toBe('LOCAL');
      expect(c.normalizedDigits).toBe(expectedDigits);
    }

    // 6. Live outbound mobile call (163 chars)
    const sampleOutboundMobile =
      ' 02/04 13:26:26  0000:00:02 8012         8012 09551932863          A T3                                    010   108012                                  M0100278 A';
    const pOutMob = parseSmdrRecord(sampleOutboundMobile, 'level2_207', new Date('2026-02-04T14:00:00Z'));
    expect(pOutMob.ok).toBe(true);
    expect(pOutMob.durationSec).toBe(2);
    expect(pOutMob.callingParty).toBe('8012');
    expect(pOutMob.calledParty).toBe('T3');
    expect(pOutMob.callIdentifier).toBe('M0100278');
    const cOutMob = classifyCallLeg({
      callingParty: pOutMob.callingParty!,
      calledParty: pOutMob.calledParty!,
      dialedDigits: pOutMob.dialedDigits ?? null,
      ani: pOutMob.ani ?? null,
      completionStatus: pOutMob.completionStatus!,
      durationSec: pOutMob.durationSec!,
      homeAreaCode: '02',
      trunkAccessCode: '9',
      digitInputMode: 'smdr',
      areaCodes: DEFAULT_PH_AREA_CODES,
    });
    expect(cOutMob.direction).toBe('OUTBOUND');
    expect(cOutMob.destinationType).toBe('MOBILE');
    expect(cOutMob.normalizedDigits).toBe('09551932863');
  });
});

describe('Philippine Dialing Classification Engine (Section 10.4 Test Suite)', () => {
  const cases: Array<{ home: string; mode: 'user' | 'smdr'; num: string; expected: string }> = [
    { home: '02', mode: 'user', num: '912345678', expected: 'LOCAL' },
    { home: '02', mode: 'user', num: '982446888', expected: 'LOCAL' },
    { home: '02', mode: 'user', num: '90284226888', expected: 'LOCAL' },
    { home: '02', mode: 'user', num: '90321234567', expected: 'NDD' },
    { home: '02', mode: 'user', num: '90361234567', expected: 'NDD' },
    { home: '02', mode: 'user', num: '91234567', expected: 'INVALID' },
    { home: '032', mode: 'user', num: '91234567', expected: 'LOCAL' },
    { home: '032', mode: 'user', num: '90321234567', expected: 'LOCAL' },
    { home: '032', mode: 'user', num: '90284226888', expected: 'NDD' },
    { home: '032', mode: 'user', num: '90361234567', expected: 'NDD' },
    { home: '032', mode: 'user', num: '912345678', expected: 'INVALID' },
    { home: '02', mode: 'user', num: '909989448018', expected: 'MOBILE' },
    { home: '02', mode: 'user', num: '90012121234567', expected: 'IDD' },
    { home: '02', mode: 'user', num: '82446888', expected: 'INVALID' },
    { home: '02', mode: 'user', num: '90998944801', expected: 'INVALID' },
    { home: '02', mode: 'user', num: '90991234567', expected: 'INVALID' },
    // SMDR post-ARS trunk-digit mode without leading trunk access code 9:
    { home: '02', mode: 'smdr', num: '82446888', expected: 'LOCAL' },
    { home: '02', mode: 'smdr', num: '+639175550192', expected: 'MOBILE' },
    { home: '02', mode: 'smdr', num: '+14155551234', expected: 'IDD' },
    { home: '02', mode: 'smdr', num: '+81312345678', expected: 'IDD' },
  ];

  for (const tc of cases) {
    it(`classifies (${tc.home}, ${tc.mode}) '${tc.num}' -> ${tc.expected}`, () => {
      const res = classifyPhilippineNumber({
        homeAreaCode: tc.home,
        trunkAccessCode: '9',
        digitInputMode: tc.mode,
        dialedNumber: tc.num,
        areaCodes: DEFAULT_PH_AREA_CODES,
      });
      expect(res.destinationType).toBe(tc.expected);
    });
  }

  it('includes all 37 official Philippine NTC landline area codes and classifies provincial home locations', () => {
    const expectedCodes = [
      '02',
      '032', '033', '034', '035', '036', '038',
      '042', '043', '044', '045', '046', '047', '048', '049',
      '052', '053', '054', '055', '056',
      '062', '063', '064', '065', '068',
      '072', '074', '075', '077', '078',
      '082', '083', '084', '085', '086', '087', '088',
    ];
    const presentCodes = DEFAULT_PH_AREA_CODES.map((a) => a.areaCode);
    expect(presentCodes).toHaveLength(expectedCodes.length);
    for (const code of expectedCodes) {
      expect(presentCodes).toContain(code);
    }

    // Batangas MiVB (043): local 7-digit and 043-prefixed are LOCAL; Metro Manila (02) is NDD
    expect(
      classifyPhilippineNumber({
        homeAreaCode: '043',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        dialedNumber: '7231234',
        areaCodes: DEFAULT_PH_AREA_CODES,
      }).destinationType
    ).toBe('LOCAL');
    expect(
      classifyPhilippineNumber({
        homeAreaCode: '043',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
        dialedNumber: '0281234567',
        areaCodes: DEFAULT_PH_AREA_CODES,
      }).destinationType
    ).toBe('NDD');

    // GenSan MiVB (083) calling Naga (054) is NDD
    expect(
      classifyPhilippineNumber({
        homeAreaCode: '083',
        trunkAccessCode: '9',
        digitInputMode: 'user',
        dialedNumber: '90544721234',
        areaCodes: DEFAULT_PH_AREA_CODES,
      }).destinationType
    ).toBe('NDD');
  });
});

describe('Decimal Call Rating Engine', () => {
  const samplePatterns = [
    {
      id: 1,
      rateName: 'Local Landline Outbound (Optional)',
      callType: 'LOCAL',
      pattern: '*',
      priority: 50,
      initialChargeCentavos: 200,
      initialIntervalSec: 180,
      subsequentChargeCentavos: 100,
      subsequentIntervalSec: 60,
      subscriberMarkupPct: 15,
      minDurationSec: 0,
      connectionFeeCentavos: 0,
      roundingMode: 'ceil' as const,
      timeBand: 'all',
      taxPercent: 12,
      enabled: true,
    },
    {
      id: 2,
      rateName: 'Domestic NDD Landline',
      callType: 'NDD',
      pattern: '^0[2-8]',
      priority: 100,
      initialChargeCentavos: 510,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 510,
      subsequentIntervalSec: 60,
      subscriberMarkupPct: 15,
      minDurationSec: 0,
      connectionFeeCentavos: 0,
      roundingMode: 'ceil' as const,
      timeBand: 'all',
      taxPercent: 12,
      enabled: true,
    },
    {
      id: 3,
      rateName: 'Philippine Mobile Outbound',
      callType: 'MOBILE',
      pattern: '^09',
      priority: 110,
      initialChargeCentavos: 650,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 650,
      subsequentIntervalSec: 60,
      subscriberMarkupPct: 15,
      minDurationSec: 0,
      connectionFeeCentavos: 0,
      roundingMode: 'ceil' as const,
      timeBand: 'all',
      taxPercent: 12,
      enabled: true,
    },
    {
      id: 4,
      rateName: 'US / Canada IDD',
      callType: 'IDD',
      pattern: '^001',
      priority: 200,
      initialChargeCentavos: 2000,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 2000,
      subsequentIntervalSec: 60,
      subscriberMarkupPct: 15,
      minDurationSec: 0,
      connectionFeeCentavos: 0,
      roundingMode: 'ceil' as const,
      timeBand: 'all',
      taxPercent: 12,
      enabled: true,
    },
  ];

  it('computes initial + ceiling subsequent intervals, subscriber markup, and VAT in integer centavos', () => {
    const res = calculateChargeFromRule({
      durationSec: 135,
      initialChargeCentavos: 600,
      initialIntervalSec: 60,
      subsequentChargeCentavos: 100,
      subsequentIntervalSec: 10,
      connectionFeeCentavos: 0,
      subscriberMarkupPct: 15,
      roundingMode: 'ceil',
      taxPercent: 12,
    });
    // 135 - 60 = 75s -> ceil(75/10) = 8 units -> 600 + 800 = 1400 centavos (₱14.00)
    expect(res.baseCostCentavos).toBe(1400);
    // 1400 * 1.15 = 1610 centavos (₱16.10)
    expect(res.subscriberChargeCentavos).toBe(1610);
    // 1610 * 0.12 = 193 centavos (₱1.93)
    expect(res.taxCentavos).toBe(193);
  });

  it('marks unknown outbound destinations as UNRATED rather than silently applying local rate', () => {
    const trace = rateClassifiedCall({
      direction: 'OUTBOUND',
      destinationType: 'INVALID',
      outcome: 'ANSWERED',
      durationSec: 90,
      normalizedDigits: '09991234',
      patterns: [samplePatterns[0]],
    });
    expect(trace.status).toBe('UNRATED');
    expect(trace.baseSubtotalCentavos).toBe(0);
  });

  it('treats LOCAL outbound calls as FREE when localCallsFree is enabled on the tariff plan', () => {
    const trace = rateClassifiedCall({
      direction: 'OUTBOUND',
      destinationType: 'LOCAL',
      outcome: 'ANSWERED',
      durationSec: 240,
      normalizedDigits: '0282446888',
      patterns: samplePatterns,
      localCallsFree: true,
    });
    expect(trace.status).toBe('FREE');
    expect(trace.baseSubtotalCentavos).toBe(0);
    expect(trace.subscriberChargeCentavos).toBe(0);
    expect(trace.taxCentavos).toBe(0);
  });

  it('bills LOCAL outbound calls when localCallsFree is disabled on the tariff plan', () => {
    const trace = rateClassifiedCall({
      direction: 'OUTBOUND',
      destinationType: 'LOCAL',
      outcome: 'ANSWERED',
      durationSec: 240,
      normalizedDigits: '0282446888',
      patterns: samplePatterns,
      localCallsFree: false,
    });
    expect(trace.status).toBe('RATED');
    expect(trace.matchedRateName).toBe('Local Landline Outbound (Optional)');
    // 240s = 180s (200) + 60s (100) = 300 centavos
    expect(trace.baseSubtotalCentavos).toBe(300);
  });

  it('rates outbound NDD, MOBILE, and IDD calls against tariff plan rules', () => {
    const ndd = rateClassifiedCall({
      direction: 'OUTBOUND',
      destinationType: 'NDD',
      outcome: 'ANSWERED',
      durationSec: 120,
      normalizedDigits: '0321234567',
      patterns: samplePatterns,
      localCallsFree: true,
    });
    expect(ndd.status).toBe('RATED');
    expect(ndd.matchedRateName).toBe('Domestic NDD Landline');
    expect(ndd.baseSubtotalCentavos).toBe(1020);

    const mobile = rateClassifiedCall({
      direction: 'OUTBOUND',
      destinationType: 'MOBILE',
      outcome: 'ANSWERED',
      durationSec: 120,
      normalizedDigits: '09175550199',
      patterns: samplePatterns,
      localCallsFree: true,
    });
    expect(mobile.status).toBe('RATED');
    expect(mobile.matchedRateName).toBe('Philippine Mobile Outbound');
    expect(mobile.baseSubtotalCentavos).toBe(1300);

    const idd = rateClassifiedCall({
      direction: 'OUTBOUND',
      destinationType: 'IDD',
      outcome: 'ANSWERED',
      durationSec: 65,
      normalizedDigits: '0012125550100',
      patterns: samplePatterns,
      localCallsFree: true,
    });
    expect(idd.status).toBe('RATED');
    expect(idd.matchedRateName).toBe('US / Canada IDD');
    expect(idd.baseSubtotalCentavos).toBe(4000);
  });
});

describe('MiVoice Business SMDR Options Configuration Guidelines', () => {
  it('defines all 36 official MiVB SMDR option rules with unique field names', () => {
    expect(MIVB_SMDR_GOLDEN_RULES).toHaveLength(36);
    const names = new Set(MIVB_SMDR_GOLDEN_RULES.map((r) => r.field));
    expect(names.size).toBe(36);
    for (const rule of MIVB_SMDR_GOLDEN_RULES) {
      expect(rule.field.trim().length).toBeGreaterThan(0);
      expect(typeof rule.defaultVal).toBe('string');
      expect(typeof rule.requiredVal).toBe('string');
      expect(typeof rule.notes).toBe('string');
    }
  });

  it('falls back safely when parseSmdrRecord receives an invalid reference Date', () => {
    const raw = encodeFixedWidthRecord('level2_207', {
      long_call_flag: ' ',
      date: '12/05',
      start_time: '14:22:05',
      duration: '00:01:00',
      calling_party: '2001',
      time_to_answer: '0002',
      called_party: '2002',
      completion_status: 'I',
    });
    const parsed = parseSmdrRecord(raw, 'level2_207', new Date('invalid-date'), 'Asia/Manila');
    expect(parsed.ok).toBe(true);
    expect(parsed.startedAtIso).toMatch(/^\d{4}-12-05T/);
  });

  it('converts UTC timestamps across midnight accurately per IANA timezone', () => {
    setDefaultTimeZone('Asia/Manila');
    // 2026-12-04 23:05:14 UTC is 2026-12-05 07:05:14 in Asia/Manila and 2026-12-04 18:05:14 in America/New_York
    expect(formatTimestamp('2026-12-04T23:05:14.000Z')).toBe('2026-12-05 07:05:14');
    expect(formatTimestamp('2026-12-04T23:05:14.000Z', 'UTC')).toBe('2026-12-04 23:05:14');
    expect(formatTimestamp('2026-12-04T23:05:14.000Z', 'America/New_York')).toBe('2026-12-04 18:05:14');
    // SQLite datetime('now') string with no suffix is UTC
    expect(formatTimestamp('2026-12-04 23:05:14', 'Asia/Manila')).toBe('2026-12-05 07:05:14');
    // Date-only strings stay untouched
    expect(formatTimestamp('2026-12-05', 'America/New_York')).toBe('2026-12-05');
    // Demo call from report: 07:05:14 UTC == 15:05:14 Manila
    expect(formatTimestamp('2026-12-05T07:05:14.000Z', 'Asia/Manila')).toBe('2026-12-05 15:05:14');
  });
});

