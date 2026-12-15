import { useCallback, useEffect, useRef, useState } from 'react';

export type TelephoneLedState =
  | 'initializing'
  | 'ready'
  | 'interacting'
  | 'authenticating'
  | 'success'
  | 'error'
  | 'sleeping';

export type AuthSequencePhase = 'idle' | 'authenticating' | 'success' | 'error';

export function resolveLedState(params: {
  authPhase: AuthSequencePhase;
  isSleeping: boolean;
  initializing: boolean;
  offHook: boolean;
  interactingPulse: boolean;
}): TelephoneLedState {
  const { authPhase, isSleeping, initializing, offHook, interactingPulse } = params;
  // Auth states always take strict priority over decorative or idle interactions
  if (authPhase === 'authenticating') return 'authenticating';
  if (authPhase === 'success') return 'success';
  if (authPhase === 'error') return 'error';
  if (isSleeping) return 'sleeping';
  if (initializing) return 'initializing';
  if (offHook || interactingPulse) return 'interacting';
  return 'ready';
}

export function useTelephoneState(options: {
  offHook: boolean;
  isSleeping: boolean;
  authPhase: AuthSequencePhase;
}) {
  const { offHook, isSleeping, authPhase } = options;
  const [initializing, setInitializing] = useState(true);
  const [interactingPulse, setInteractingPulse] = useState(false);
  const interactTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waveEnergyRef = useRef(0.08);

  useEffect(() => {
    const t = setTimeout(() => setInitializing(false), 620);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    return () => {
      if (interactTimerRef.current) clearTimeout(interactTimerRef.current);
    };
  }, []);

  const pulseInteraction = useCallback((energy = 0.45) => {
    waveEnergyRef.current = Math.min(1, waveEnergyRef.current + energy);
    setInteractingPulse(true);
    if (interactTimerRef.current) clearTimeout(interactTimerRef.current);
    interactTimerRef.current = setTimeout(() => {
      setInteractingPulse(false);
    }, 1400);
  }, []);

  const ledState = resolveLedState({
    authPhase,
    isSleeping,
    initializing,
    offHook,
    interactingPulse,
  });

  return {
    ledState,
    waveEnergyRef,
    pulseInteraction,
  };
}
