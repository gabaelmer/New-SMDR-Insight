import { motion } from 'motion/react';
import { useEffect, useId, useState } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';

interface AnimatedLogoProps {
  offHook: boolean;
  authPhase: AuthSequencePhase;
  darkScreen?: boolean;
  compact?: boolean;
  reducedMotion: boolean;
}

const BARS = [
  { x: 2, h: 10, y: 15, delay: 0.0 },
  { x: 9, h: 20, y: 10, delay: 0.05 },
  { x: 16, h: 14, y: 13, delay: 0.1 },
  { x: 23, h: 32, y: 4, delay: 0.14 },
  { x: 30, h: 22, y: 9, delay: 0.18 },
  { x: 37, h: 36, y: 2, delay: 0.22 },
  { x: 44, h: 18, y: 11, delay: 0.26 },
  { x: 51, h: 24, y: 8, delay: 0.3 },
  { x: 58, h: 10, y: 15, delay: 0.34 },
];

export function AnimatedLogo({
  offHook,
  authPhase,
  darkScreen = false,
  compact = false,
  reducedMotion,
}: AnimatedLogoProps) {
  const gradId = useId();
  const [mountBurst, setMountBurst] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => setMountBurst(false), 750);
    return () => clearTimeout(t);
  }, []);

  const isAuthenticating = authPhase === 'authenticating';
  const isSuccess = authPhase === 'success';

  return (
    <div className="inline-flex items-center justify-center gap-3 select-none">
      <svg
        viewBox="0 0 64 40"
        className={compact ? 'w-10 h-6 shrink-0' : 'w-12 h-8 shrink-0'}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#14B8A6" />
            <stop offset="55%" stopColor="#008F8C" />
            <stop offset="100%" stopColor="#0E7490" />
          </linearGradient>
        </defs>
        {BARS.map((b, idx) => {
          let animateProps: { scaleY: number | number[] } = { scaleY: 1 };
          let transitionProps: Record<string, unknown> = { duration: 0.3 };

          if (!reducedMotion) {
            if (isAuthenticating) {
              animateProps = { scaleY: [0.65, 1.18, 0.72, 1.08, 0.65] };
              transitionProps = {
                duration: 0.9,
                repeat: Infinity,
                ease: 'easeInOut',
                delay: idx * 0.06,
              };
            } else if (isSuccess) {
              animateProps = { scaleY: [1, 1.25, 1] };
              transitionProps = { duration: 0.42, delay: idx * 0.025, ease: [0.16, 1, 0.3, 1] };
            } else if (mountBurst || offHook) {
              animateProps = { scaleY: [0.55, 1.12, 1] };
              transitionProps = {
                duration: 0.48,
                delay: b.delay * 0.55,
                ease: [0.16, 1, 0.3, 1],
              };
            }
          }

          return (
            <motion.rect
              key={idx}
              x={b.x}
              y={b.y}
              width="4.2"
              height={b.h}
              rx="2.1"
              fill={`url(#${gradId})`}
              style={{ transformOrigin: `${b.x + 2.1}px 20px` }}
              initial={reducedMotion ? false : { scaleY: 0.45 }}
              animate={animateProps}
              transition={transitionProps}
            />
          );
        })}
      </svg>
      <span
        className={`font-display font-bold tracking-tight whitespace-nowrap transition-colors duration-200 ${
          darkScreen ? 'text-slate-100' : 'text-[#102033]'
        } ${compact ? 'text-[20px]' : 'text-[24px]'}`}
      >
        SMDR Insight
      </span>
    </div>
  );
}
