import { AnimatePresence, motion } from 'motion/react';
import { memo, useEffect, useMemo, useState } from 'react';
import {
  formatEnterpriseClock,
  readPreferredClockFormat,
  savePreferredClockFormat,
  type ClockHourFormat,
} from '../../lib/clock.ts';

interface DigitalClockProps {
  reducedMotion: boolean;
}

function msUntilNextMinute(now: Date): number {
  const ms = (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 30;
  return Math.max(250, Math.min(60500, ms));
}

export const DigitalClock = memo(function DigitalClock({ reducedMotion }: DigitalClockProps) {
  const [now, setNow] = useState(() => new Date());
  const [hourFormat, setHourFormat] = useState<ClockHourFormat>(() => readPreferredClockFormat());

  useEffect(() => {
    let timerId: number | null = null;
    let mounted = true;

    const schedule = () => {
      if (!mounted) return;
      if (timerId !== null) window.clearTimeout(timerId);
      const cur = new Date();
      timerId = window.setTimeout(() => {
        if (mounted) {
          setNow(new Date());
          schedule();
        }
      }, msUntilNextMinute(cur));
    };

    const resync = () => {
      if (!mounted || (typeof document !== 'undefined' && document.hidden)) return;
      setNow(new Date());
      schedule();
    };

    schedule();
    document.addEventListener('visibilitychange', resync);
    window.addEventListener('focus', resync);
    window.addEventListener('pageshow', resync);

    return () => {
      mounted = false;
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', resync);
      window.removeEventListener('focus', resync);
      window.removeEventListener('pageshow', resync);
    };
  }, []);

  const formatted = useMemo(() => formatEnterpriseClock(now, hourFormat), [now, hourFormat]);

  function handleToggleFormat() {
    const next: ClockHourFormat = hourFormat === '12h' ? '24h' : '12h';
    setHourFormat(next);
    savePreferredClockFormat(next);
  }

  return (
    <div
      className="flex flex-col items-center gap-1 shrink-0 select-none"
      aria-live="off"
      aria-atomic="false"
    >
      <span className="order-last text-[12px] font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
        {formatted.dateLabel}
      </span>

      <div className="flex items-baseline justify-end gap-1.5">
        <time
          dateTime={now.toISOString()}
          className="inline-flex items-baseline gap-1 font-display tabular-nums tracking-tight text-slate-900 dark:text-slate-100"
        >
          {reducedMotion ? (
            <span className="text-[30px] md:text-[40px] font-semibold leading-none">
              {formatted.timeDigits}
            </span>
          ) : (
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={formatted.timeDigits}
                initial={{ opacity: 0.45, y: 2 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -2 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                className="text-[30px] md:text-[40px] font-semibold leading-none"
              >
                {formatted.timeDigits}
              </motion.span>
            </AnimatePresence>
          )}
          {formatted.dayPeriod && (
            <span className="text-[11px] font-semibold tracking-wide text-slate-600 dark:text-slate-300 leading-none">
              {formatted.dayPeriod}
            </span>
          )}
        </time>

        <button
          type="button"
          onClick={handleToggleFormat}
          aria-label={`Switch to ${hourFormat === '12h' ? '24-hour' : '12-hour'} clock format`}
          title={`Clock format: ${hourFormat === '12h' ? '12-hour' : '24-hour'} (click to switch)`}
          className="text-[10px] font-mono font-semibold text-slate-500 dark:text-slate-400 hover:text-[var(--dashboard-accent)] transition-colors cursor-pointer whitespace-nowrap shrink-0 px-1 py-0.5 rounded focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
        >
          {hourFormat === '12h' ? '12H' : '24H'}
        </button>
      </div>
    </div>
  );
});
