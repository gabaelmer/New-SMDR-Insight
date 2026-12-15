import { useEffect, useId, useRef } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';

interface AnimatedWaveformProps {
  energyRef: React.MutableRefObject<number>;
  offHook: boolean;
  authPhase: AuthSequencePhase;
  isSleeping: boolean;
  darkMode: boolean;
  reducedMotion: boolean;
}

const WAVE_COUNT = 14;
const SAMPLE_POINTS = 76;

function buildHarmonicPath(
  phase: number,
  lineIdx: number,
  energy: number,
  offHook: boolean,
  authBoost: number,
  sleepFactor: number,
  pointerX: number
): string {
  const width = 1440;
  const centerY = 185;
  const normLine = lineIdx / (WAVE_COUNT - 1) - 0.5;
  const baseAmp = ((offHook ? 48 : 32) + energy * 30 + authBoost * 24) * sleepFactor;
  const freq = 0.0105 + normLine * 0.0014;
  const phaseOffset = lineIdx * 0.24;

  let d = '';
  for (let i = 0; i <= SAMPLE_POINTS; i++) {
    const t = i / SAMPLE_POINTS;
    const x = t * width;

    // Two flowing acoustic swells flanking left & right of the telephone enclosure
    const leftEnvelope = Math.exp(-Math.pow((t - 0.13) / 0.14, 2));
    const rightEnvelope = Math.exp(-Math.pow((t - 0.87) / 0.14, 2));
    const edgeFade = Math.sin(t * Math.PI);
    const bridgeEnvelope = (0.18 + (leftEnvelope + rightEnvelope) * 1.18) * (0.35 + 0.65 * edgeFade);

    const primary = Math.sin(x * freq + phase + phaseOffset + pointerX * 0.55);
    const harmonic = Math.cos(x * freq * 1.85 - phase * 0.65 + lineIdx * 0.16) * 0.34;
    const spreadY = normLine * (18 + (leftEnvelope + rightEnvelope) * 26) * sleepFactor;
    const y =
      centerY +
      spreadY +
      (primary + harmonic) * baseAmp * bridgeEnvelope * (1 - Math.abs(normLine) * 0.44);

    d += i === 0 ? `M ${x.toFixed(1)} ${y.toFixed(1)}` : ` L ${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return d;
}

export function AnimatedWaveform({
  energyRef,
  offHook,
  authPhase,
  isSleeping,
  darkMode,
  reducedMotion,
}: AnimatedWaveformProps) {
  const gradientId = useId();
  const errorGradId = useId();
  const pathRefs = useRef<Array<SVGPathElement | null>>([]);
  const stateRef = useRef({ offHook, authPhase, isSleeping });
  const pointerXRef = useRef(0);

  useEffect(() => {
    stateRef.current = { offHook, authPhase, isSleeping };
  }, [offHook, authPhase, isSleeping]);

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      pointerXRef.current = (e.clientX / Math.max(window.innerWidth, 1) - 0.5) * 2;
    };
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', handlePointerMove);
  }, []);

  useEffect(() => {
    // Draw crisp initial static frame
    for (let idx = 0; idx < WAVE_COUNT; idx++) {
      const el = pathRefs.current[idx];
      if (el) {
        el.setAttribute('d', buildHarmonicPath(0.6, idx, 0.08, offHook, 0, isSleeping ? 0.35 : 1, 0));
      }
    }

    if (reducedMotion) return;

    let rafId = 0;
    let phase = 0.6;
    let smoothedEnergy = 0.06;
    let smoothedAuth = 0;
    let smoothedSleep = 1;
    let lastTime = performance.now();

    const tick = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }

      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;
      const cur = stateRef.current;

      energyRef.current = Math.max(0, energyRef.current - dt * 1.4);
      const targetEnergy = Math.min(1, energyRef.current + (cur.offHook ? 0.28 : 0.04));
      const targetAuth =
        cur.authPhase === 'authenticating' ? 0.85 : cur.authPhase === 'success' ? 1.0 : 0;
      const targetSleep = cur.isSleeping ? 0.32 : 1;

      smoothedEnergy += (targetEnergy - smoothedEnergy) * Math.min(1, dt * 7);
      smoothedAuth += (targetAuth - smoothedAuth) * Math.min(1, dt * 6);
      smoothedSleep += (targetSleep - smoothedSleep) * Math.min(1, dt * 4);

      const speed =
        (cur.offHook ? 1.25 : 0.52) + smoothedEnergy * 0.95 + smoothedAuth * 1.35;
      phase += dt * speed * smoothedSleep;

      for (let idx = 0; idx < WAVE_COUNT; idx++) {
        const el = pathRefs.current[idx];
        if (el) {
          el.setAttribute(
            'd',
            buildHarmonicPath(
              phase,
              idx,
              smoothedEnergy,
              cur.offHook,
              smoothedAuth,
              smoothedSleep,
              pointerXRef.current
            )
          );
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (!rafId && !document.hidden) {
        lastTime = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        startLoop();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    startLoop();

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [energyRef, reducedMotion, offHook, isSleeping]);

  const isError = authPhase === 'error';

  return (
    <div
      className="pointer-events-none fixed inset-0 flex items-center justify-center overflow-hidden"
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 1440 370"
        preserveAspectRatio="none"
        className={`w-full min-w-[1080px] h-[340px] sm:h-[440px] transition-opacity duration-500 ${
          isSleeping ? 'opacity-40' : 'opacity-90'
        }`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={darkMode ? '#14B8A6' : '#008F8C'} stopOpacity="0" />
            <stop offset="16%" stopColor={darkMode ? '#14B8A6' : '#008F8C'} stopOpacity="0.68" />
            <stop offset="50%" stopColor={darkMode ? '#2DD4BF' : '#14B8A6'} stopOpacity="0.22" />
            <stop offset="84%" stopColor={darkMode ? '#14B8A6' : '#008F8C'} stopOpacity="0.68" />
            <stop offset="100%" stopColor={darkMode ? '#14B8A6' : '#008F8C'} stopOpacity="0" />
          </linearGradient>
          <linearGradient id={errorGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#EF4444" stopOpacity="0" />
            <stop offset="18%" stopColor="#EF4444" stopOpacity="0.52" />
            <stop offset="50%" stopColor="#F87171" stopOpacity="0.18" />
            <stop offset="82%" stopColor="#EF4444" stopOpacity="0.52" />
            <stop offset="100%" stopColor="#EF4444" stopOpacity="0" />
          </linearGradient>
        </defs>
        {Array.from({ length: WAVE_COUNT }).map((_, idx) => {
          const distFromCenter = Math.abs(idx / (WAVE_COUNT - 1) - 0.5) * 2;
          const opacity = (darkMode ? 0.5 : 0.45) * (1 - distFromCenter * 0.62);
          return (
            <path
              key={idx}
              ref={(node) => {
                pathRefs.current[idx] = node;
              }}
              fill="none"
              stroke={isError ? `url(#${errorGradId})` : `url(#${gradientId})`}
              strokeWidth={idx % 3 === 0 ? 1.45 : 1.0}
              strokeOpacity={opacity.toFixed(2)}
              strokeLinecap="round"
            />
          );
        })}
      </svg>
    </div>
  );
}
