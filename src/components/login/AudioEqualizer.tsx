import { motion } from 'motion/react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';

const BAR_HEIGHTS = [10, 18, 28, 20, 34, 22, 29, 17, 10] as const;

interface AudioEqualizerProps {
  authPhase: AuthSequencePhase;
  offHook: boolean;
  isInputFocused: boolean;
  activityTick: number;
  reducedMotion: boolean;
  pageVisible: boolean;
}

export function AudioEqualizer({
  authPhase,
  offHook,
  isInputFocused,
  activityTick,
  reducedMotion,
  pageVisible,
}: AudioEqualizerProps) {
  const isError = authPhase === 'error';
  const isSuccess = authPhase === 'success';
  const isAuthenticating = authPhase === 'authenticating';
  const active = !reducedMotion && pageVisible;

  const targetScale = isAuthenticating ? 1.24 : offHook ? 1.18 : isInputFocused ? 1.12 : 1.06;
  const duration = isAuthenticating ? 0.65 : offHook ? 1.1 : 2.6;

  return (
    <div
      aria-hidden="true"
      data-activity-tick={activityTick}
      className="inline-flex items-center gap-[3.5px] h-9 px-0.5 select-none"
    >
      {BAR_HEIGHTS.map((height, idx) => {
        const barColor = isError
          ? '#EF4444'
          : isSuccess
            ? '#22C55E'
            : idx % 2 === 0
              ? 'var(--dashboard-accent, #0f766e)'
              : 'var(--accent-gradient-end, #0d9488)';

        return (
          <motion.span
            key={`${idx}-${Math.floor(activityTick / 2)}`}
            className="w-[3.5px] rounded-full origin-center"
            style={{ height: `${height}px`, backgroundColor: barColor }}
            animate={
              active
                ? {
                    scaleY:
                      isInputFocused && activityTick > 0
                        ? [0.9, idx % 2 === 0 ? 1.22 : 0.78, 1]
                        : [0.82, targetScale, 0.88, 1],
                    opacity: isError ? [0.7, 1, 0.7] : [0.85, 1, 0.88],
                  }
                : { scaleY: 1, opacity: 1 }
            }
            transition={{
              duration,
              delay: idx * 0.06,
              repeat: Infinity,
              repeatType: 'mirror',
              ease: 'easeInOut',
            }}
          />
        );
      })}
    </div>
  );
}
