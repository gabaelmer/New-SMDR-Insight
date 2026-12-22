import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveLedState } from '../src/hooks/useTelephoneState.ts';
import {
  computeClipInset,
  getCenteredFallbackRect,
} from '../src/components/login/LoginDashboardTransition.tsx';
import {
  detectLocaleHourFormat,
  formatEnterpriseClock,
  readPreferredClockFormat,
} from '../src/lib/clock.ts';
import { phoneAudio } from '../src/lib/phoneAudio.ts';
import { getAccentHex, getPreferredInitialColorMode, normalizeUiTheme, readStoredColorMode } from '../src/lib/theme.ts';
import { ACCENT_HEX_MAP } from '../src/server/theme.ts';
import { getChartTokens } from '../src/components/EChartPanel.tsx';

describe('Interactive IP Telephone Login Module', () => {
  it('enforces strict LED state priority across all 7 states', () => {
    // Auth states override sleeping, initializing, off-hook, and interaction
    expect(
      resolveLedState({
        authPhase: 'authenticating',
        isSleeping: true,
        initializing: true,
        offHook: true,
        interactingPulse: true,
      })
    ).toBe('authenticating');

    expect(
      resolveLedState({
        authPhase: 'success',
        isSleeping: true,
        initializing: true,
        offHook: true,
        interactingPulse: true,
      })
    ).toBe('success');

    expect(
      resolveLedState({
        authPhase: 'error',
        isSleeping: true,
        initializing: false,
        offHook: true,
        interactingPulse: true,
      })
    ).toBe('error');

    // Sleeping overrides initializing / offHook / ready when idle authPhase
    expect(
      resolveLedState({
        authPhase: 'idle',
        isSleeping: true,
        initializing: true,
        offHook: true,
        interactingPulse: true,
      })
    ).toBe('sleeping');

    // Initializing overrides interacting/ready
    expect(
      resolveLedState({
        authPhase: 'idle',
        isSleeping: false,
        initializing: true,
        offHook: true,
        interactingPulse: false,
      })
    ).toBe('initializing');

    // Off-hook or interaction triggers interacting
    expect(
      resolveLedState({
        authPhase: 'idle',
        isSleeping: false,
        initializing: false,
        offHook: true,
        interactingPulse: false,
      })
    ).toBe('interacting');

    expect(
      resolveLedState({
        authPhase: 'idle',
        isSleeping: false,
        initializing: false,
        offHook: false,
        interactingPulse: true,
      })
    ).toBe('interacting');

    // Calm steady state
    expect(
      resolveLedState({
        authPhase: 'idle',
        isSleeping: false,
        initializing: false,
        offHook: false,
        interactingPulse: false,
      })
    ).toBe('ready');
  });

  it('keeps telephone sound disabled by default and operates safely without AudioContext', () => {
    expect(phoneAudio.isEnabled()).toBe(false);
    expect(() => phoneAudio.playHookClick(true)).not.toThrow();
    expect(() => phoneAudio.playDtmfDigit('5')).not.toThrow();
    expect(() => phoneAudio.playTouchClick()).not.toThrow();
    expect(() => phoneAudio.playAuthSuccessChime()).not.toThrow();
    expect(() => phoneAudio.playAuthErrorTone()).not.toThrow();

    phoneAudio.setEnabled(true);
    expect(phoneAudio.isEnabled()).toBe(true);
    expect(() => phoneAudio.playDtmfDigit('9')).not.toThrow();
    phoneAudio.setEnabled(false);
    expect(phoneAudio.isEnabled()).toBe(false);
  });

  it('safely resolves theme preference helpers in non-browser contexts', () => {
    expect(readStoredColorMode()).toBeNull();
    expect(['light', 'dark']).toContain(getPreferredInitialColorMode());
  });

  it('formats enterprise digital clock in 12h and 24h formats and computes morph insets accurately', () => {
    const sampleDate = new Date(2026, 11, 16, 14, 5, 0); // Dec 16, 2026 2:05 PM local time
    const fmt12 = formatEnterpriseClock(sampleDate, '12h');
    expect(fmt12.timeDigits).toMatch(/2:05/);
    expect(fmt12.dayPeriod).toMatch(/PM/i);
    expect(fmt12.dateLabel).toContain('2026');

    const fmt24 = formatEnterpriseClock(sampleDate, '24h');
    expect(fmt24.timeDigits).toBe('14:05');
    expect(fmt24.dayPeriod).toBe('');
    expect(['12h', '24h']).toContain(detectLocaleHourFormat());
    expect(['12h', '24h']).toContain(readPreferredClockFormat());

    const fallback = getCenteredFallbackRect(1440, 900);
    expect(fallback.width).toBe(620);
    expect(fallback.height).toBe(480);
    expect(computeClipInset(fallback, 1440, 900, 24)).toBe('inset(210px 410px 210px 410px round 24px)');
  });

  it('does not leak internal PBX metadata or hardcoded admin defaults on unauthenticated login UI', () => {
    const authGateSrc = fs.readFileSync(path.resolve('src/components/AuthGate.tsx'), 'utf8');
    const statusLedSrc = fs.readFileSync(path.resolve('src/components/login/StatusLED.tsx'), 'utf8');
    const loginFormSrc = fs.readFileSync(path.resolve('src/components/login/LoginForm.tsx'), 'utf8');
    const shellSrc = fs.readFileSync(path.resolve('src/components/login/TelephoneShell.tsx'), 'utf8');

    // No hardcoded 'admin' prepopulation or recovery shortcut
    expect(authGateSrc).not.toContain("username: 'admin'");
    expect(authGateSrc).not.toContain('Use admin username');
    expect(authGateSrc).not.toContain('ADMIN_PASSCODE');
    expect(authGateSrc).not.toContain('Target PBX');

    // No PBX IP/port exposure in LED popover or hardware shell
    expect(statusLedSrc).not.toContain('pbxIpAddress');
    expect(statusLedSrc).not.toContain('pbxSmdrPort');
    expect(shellSrc).not.toContain('pbxIpAddress');
    expect(shellSrc).not.toContain('pbxSmdrPort');

    // Caps Lock detection & friendly network failure message present
    expect(loginFormSrc).toContain("getModifierState('CapsLock')");
    expect(authGateSrc).toContain('Unable to connect to the server. Please try again.');
  });

  it('supports purple, burgundy, legacy indigo migration, and wooden accent themes consistently across client, server, and charts, and wires capsules + handset lift', () => {
    const woodTheme = normalizeUiTheme({ accentHue: 'wood', colorMode: 'dark' });
    expect(woodTheme.accentHue).toBe('wood');
    expect(getAccentHex('wood')).toBe(ACCENT_HEX_MAP.wood.primary);
    expect(getChartTokens(true, 'wood').accentPrimary).toBe(ACCENT_HEX_MAP.wood.primary);
    expect(getChartTokens(false, 'wood').accentPrimary).toBe(ACCENT_HEX_MAP.wood.primary);

    const purpleTheme = normalizeUiTheme({ accentHue: 'purple', colorMode: 'dark' });
    expect(purpleTheme.accentHue).toBe('purple');
    expect(getAccentHex('purple')).toBe(ACCENT_HEX_MAP.purple.primary);
    expect(getChartTokens(true, 'purple').accentPrimary).toBe(ACCENT_HEX_MAP.purple.primary);
    expect(getChartTokens(false, 'purple').accentPrimary).toBe(ACCENT_HEX_MAP.purple.primary);

    const burgundyTheme = normalizeUiTheme({ accentHue: 'burgundy', colorMode: 'light' });
    expect(burgundyTheme.accentHue).toBe('burgundy');
    expect(getAccentHex('burgundy')).toBe(ACCENT_HEX_MAP.burgundy.primary);
    expect(getChartTokens(true, 'burgundy').accentPrimary).toBe(ACCENT_HEX_MAP.burgundy.primary);
    expect(getChartTokens(false, 'burgundy').accentPrimary).toBe(ACCENT_HEX_MAP.burgundy.primary);

    // Legacy indigo preference seamlessly maps to purple
    expect(normalizeUiTheme({ accentHue: 'indigo' as never }).accentHue).toBe('purple');

    const sidebarSrc = fs.readFileSync(path.resolve('src/components/AppSidebar.tsx'), 'utf8');
    const shellSrc = fs.readFileSync(path.resolve('src/components/login/TelephoneShell.tsx'), 'utf8');
    const handsetSrc = fs.readFileSync(path.resolve('src/components/login/TelephoneHandset.tsx'), 'utf8');
    const cssSrc = fs.readFileSync(path.resolve('src/index.css'), 'utf8');

    expect(sidebarSrc).toContain('nav-category-capsule');
    expect(sidebarSrc).toContain('brand-footer-capsule');
    expect(shellSrc).toContain('brand-footer-capsule');
    expect(cssSrc).toContain('[data-accent="wood"]');
    expect(handsetSrc).toContain("transformOrigin: '45% 75%'");
    expect(handsetSrc).toContain('y: offHook ? -15 : 0');
  });
});
