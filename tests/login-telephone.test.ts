import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveLedState } from '../src/hooks/useTelephoneState.ts';
import { phoneAudio } from '../src/lib/phoneAudio.ts';
import { getPreferredInitialColorMode, readStoredColorMode } from '../src/lib/theme.ts';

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
});
