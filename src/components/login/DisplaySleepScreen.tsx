import { motion } from 'motion/react';
import { useEffect, useState } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';
import { formatEnterpriseClock, readPreferredClockFormat } from '../../lib/clock.ts';
import { AnimatedLogo } from './AnimatedLogo.tsx';

interface DisplaySleepScreenProps {
  darkScreen: boolean;
  offHook: boolean;
  authPhase: AuthSequencePhase;
  reducedMotion: boolean;
  onWake: () => void;
}

export function DisplaySleepScreen({
  darkScreen,
  offHook,
  authPhase,
  reducedMotion,
  onWake,
}: DisplaySleepScreenProps) {
  const [now, setNow] = useState(() => new Date());
  const hourFormat = readPreferredClockFormat();

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onWake();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onWake]);

  const { timeDigits, dayPeriod, dateLabel } = formatEnterpriseClock(now, hourFormat);

  return (
    <motion.button
      type="button"
      onClick={onWake}
      initial={reducedMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={reducedMotion ? undefined : { opacity: 0 }}
      transition={{ duration: 0.28 }}
      aria-label="Display standby mode active. Tap or press any key to wake."
      className={`w-full min-h-[340px] flex flex-col items-center justify-between py-6 px-4 rounded-[20px] text-center cursor-pointer focus-visible:outline-2 focus-visible:outline-teal-400 ${
        darkScreen
          ? 'bg-[#070B14]/95 text-slate-100'
          : 'bg-slate-900/95 text-slate-100'
      }`}
    >
      <div className="opacity-85 scale-90">
        <AnimatedLogo
          offHook={offHook}
          authPhase={authPhase}
          darkScreen={true}
          compact={true}
          reducedMotion={reducedMotion}
        />
      </div>

      <div className="my-auto py-4">
        <div className="inline-flex items-baseline justify-center gap-2 font-display text-5xl sm:text-6xl font-bold tracking-tight tabular-nums text-white">
          <span>{timeDigits}</span>
          {dayPeriod && <span className="text-lg font-semibold text-teal-300">{dayPeriod}</span>}
        </div>
        <div className="mt-2 text-xs font-medium tracking-wide text-slate-400">
          {dateLabel}
        </div>
      </div>

      <span className="text-xs font-medium text-teal-300/85 tracking-wide">
        Tap display to wake
      </span>
    </motion.button>
  );
}
