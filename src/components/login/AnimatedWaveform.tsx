import { motion } from 'motion/react';
import { useEffect, useState } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';

interface AnimatedWaveformProps {
  offHook: boolean;
  authPhase: AuthSequencePhase;
  reducedMotion: boolean;
  transitioningToDashboard?: boolean;
  enteringFromLogout?: boolean;
}

const WAVE_CURVES = [
  {
    d: 'M-80 280 C 120 190, 260 360, 480 270 S 840 190, 1080 280 S 1340 350, 1520 265',
    width: 1.6,
    opacity: 0.3,
    dur: 9,
  },
  {
    d: 'M-80 296 C 140 212, 280 374, 495 288 S 860 210, 1095 295 S 1350 362, 1520 282',
    width: 1.2,
    opacity: 0.22,
    dur: 11,
  },
  {
    d: 'M-80 314 C 110 236, 300 388, 510 306 S 870 230, 1110 310 S 1360 374, 1520 300',
    width: 1.0,
    opacity: 0.18,
    dur: 13,
  },
  {
    d: 'M-80 332 C 130 258, 310 396, 520 324 S 885 252, 1125 326 S 1370 384, 1520 318',
    width: 0.9,
    opacity: 0.14,
    dur: 14.5,
  },
  {
    d: 'M-80 262 C 100 172, 245 344, 465 252 S 825 170, 1065 262 S 1320 335, 1520 248',
    width: 1.1,
    opacity: 0.2,
    dur: 10.5,
  },
] as const;

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden
  );

  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  return visible;
}

export function AnimatedWaveform({
  offHook,
  authPhase,
  reducedMotion,
  transitioningToDashboard = false,
  enteringFromLogout = false,
}: AnimatedWaveformProps) {
  const pageVisible = usePageVisible();
  const isAnimating = !reducedMotion && pageVisible && !transitioningToDashboard;
  const boost = authPhase === 'authenticating' || offHook ? 1.25 : 1;

  const targetOpacity = transitioningToDashboard ? 0 : 1;
  const transition = transitioningToDashboard
    ? reducedMotion
      ? { duration: 0.16, ease: 'easeOut' as const }
      : { duration: 0.35, delay: 0.15, ease: [0.22, 1, 0.36, 1] as const }
    : enteringFromLogout
      ? reducedMotion
        ? { duration: 0.16, ease: 'easeOut' as const }
        : { duration: 0.36, delay: 0.46, ease: [0.16, 1, 0.3, 1] as const }
      : { duration: 0.25, ease: 'easeOut' as const };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 overflow-hidden select-none"
    >
      <div className="absolute inset-0 glass-canvas" />
      <motion.div
        className="absolute inset-0"
        initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
        animate={{ opacity: targetOpacity }}
        transition={transition}
      >
        <motion.div
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[920px] h-[520px] rounded-full blur-3xl"
          style={{
            background:
              authPhase === 'error'
                ? 'radial-gradient(circle, rgba(239, 68, 68, 0.14) 0%, transparent 65%)'
                : 'radial-gradient(circle, color-mix(in srgb, var(--accent-primary, #0f766e) 18%, transparent) 0%, transparent 66%)',
          }}
          animate={
            isAnimating
              ? { scale: [1, 1.03 * boost, 1], opacity: [0.65, 0.92, 0.65] }
              : { scale: 1, opacity: 0.72 }
          }
          transition={{ duration: 6, repeat: Infinity, ease: 'easeInOut' }}
        />

        <svg
          viewBox="0 0 1440 580"
          preserveAspectRatio="none"
          className="absolute inset-x-0 top-1/2 -translate-y-1/2 w-full h-[380px] sm:h-[460px]"
        >
          <defs>
            <linearGradient id="smdr-bg-wave" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--accent-primary, #0f766e)" stopOpacity="0.12" />
              <stop
                offset="18%"
                stopColor="var(--accent-gradient-end, #0d9488)"
                stopOpacity="0.82"
              />
              <stop
                offset="50%"
                stopColor="var(--dashboard-accent, #0f766e)"
                stopOpacity="0.22"
              />
              <stop
                offset="82%"
                stopColor="var(--accent-gradient-end, #0d9488)"
                stopOpacity="0.82"
              />
              <stop offset="100%" stopColor="var(--accent-primary, #0f766e)" stopOpacity="0.12" />
            </linearGradient>
          </defs>
          {WAVE_CURVES.map((curve, idx) => (
            <motion.path
              key={idx}
              d={curve.d}
              fill="none"
              stroke="url(#smdr-bg-wave)"
              strokeWidth={curve.width}
              strokeOpacity={curve.opacity}
              animate={
                isAnimating
                  ? {
                      y: idx % 2 === 0 ? [-6, 6, -6] : [5, -5, 5],
                      opacity: [curve.opacity * 0.8, curve.opacity * 1.15, curve.opacity * 0.8],
                    }
                  : { y: 0, opacity: curve.opacity }
              }
              transition={{ duration: curve.dur, repeat: Infinity, ease: 'easeInOut' }}
            />
          ))}
        </svg>
      </motion.div>
    </div>
  );
}
