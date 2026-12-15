import { useCallback, useEffect, useState } from 'react';
import { phoneAudio } from '../lib/phoneAudio.ts';

const SOUND_PREF_KEY = 'smdr_phone_sound_enabled';

function readStoredSoundEnabled(): boolean {
  try {
    return window.localStorage.getItem(SOUND_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function useTelephoneAudio() {
  // Disabled by default per enterprise phone audio policy
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => readStoredSoundEnabled());

  useEffect(() => {
    phoneAudio.setEnabled(soundEnabled);
    try {
      window.localStorage.setItem(SOUND_PREF_KEY, soundEnabled ? '1' : '0');
    } catch {
      // Ignore storage access errors
    }
  }, [soundEnabled]);

  useEffect(() => {
    return () => {
      phoneAudio.stopAll();
    };
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      phoneAudio.setEnabled(next);
      if (next) {
        phoneAudio.playTouchClick();
      }
      return next;
    });
  }, []);

  const playPickup = useCallback(() => phoneAudio.playHookClick(true), []);
  const playReturn = useCallback(() => phoneAudio.playHookClick(false), []);
  const playDtmf = useCallback((digit: string) => phoneAudio.playDtmfDigit(digit), []);
  const playTouchClick = useCallback(() => phoneAudio.playTouchClick(), []);
  const playAuthSuccess = useCallback(() => phoneAudio.playAuthSuccessChime(), []);
  const playAuthError = useCallback(() => phoneAudio.playAuthErrorTone(), []);

  return {
    soundEnabled,
    toggleSound,
    playPickup,
    playReturn,
    playDtmf,
    playTouchClick,
    playAuthSuccess,
    playAuthError,
  };
}
