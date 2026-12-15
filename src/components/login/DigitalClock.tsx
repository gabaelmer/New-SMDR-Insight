import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import {
  formatEnterpriseClock,
  readPreferredClockFormat,
  savePreferredClockFormat,
  type ClockHourFormat,
} from '../../lib/clock.ts';

interface DigitalClockProps {
  darkScreen: boolean;
  reducedMotion: boolean;
}

export function DigitalClock({ darkScreen, reducedMotion }: DigitalClockProps) {
  const [now, setNow] = useState(() => new Date());
  const [hourFormat, setHourFormat] = useState<ClockHourFormat>(() => readPreferredClockFormat());

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;

    // Align updates to the exact second boundary so minute ticks happen right on time
    const msUntilNextSecond = 1000 - (Date.now() % 1000);
    const alignTimer = setTimeout(() => {
      setNow(new Date());
      intervalId = setInterval(() => {
        setNow(new Date());
      }, 1000);
    }, msUntilNextSecond);

    return () => {
      clearTimeout(alignTimer);
      if (intervalId) clearInterval(intervalId);
    };
  }, []);

  function toggleHourFormat() {
    setHourFormat((prev) => {
      const next: ClockHourFormat = prev === '12h' ? '24h' : '12h';
      savePreferredClockFormat(next);
      return next;
    });
  }

  const { timeDigits, dayPeriod, dateLabel } = formatEnterpriseClock(now, hourFormat);
  const chars = Array.from(timeDigits);

  return (
    <div className="flex flex-col items-end text-right select-none shrink-0">
      <div className="inline-flex items-baseline justify-end gap-1.5">
        <button
          type="button"
          onClick={toggleHourFormat}
          aria-label={`Local time ${timeDigits}${dayPeriod ? ` ${dayPeriod}` : ''}. Click to switch to ${
            hourFormat === '12h' ? '24-hour' : '12-hour'
          } format`}
          title={`Switch to ${hourFormat === '12h' ? '24-hour' : '12-hour'} clock`}
          className={`group inline-flex items-baseline gap-1 rounded-lg px-1.5 py-0.5 -mr-1.5 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[#008F8C] ${
            darkScreen
              ? 'hover:bg-slate-800/75 text-slate-100'
              : 'hover:bg-slate-100/80 text-[#102033]'
          }`}
        >
          <span
            className="font-display text-lg sm:text-[22px] font-bold tracking-tight tabular-nums leading-none inline-flex items-baseline"
            aria-live="off"
          >
            {chars.map((char, idx) => {
              const isColon = char === ':';
              if (reducedMotion || isColon) {
                return (
                  <span
                    key={`${idx}-${isColon ? 'colon' : 'static'}`}
                    className={isColon ? 'px-[0.5px] opacity-80' : 'inline-block min-w-[0.56em] text-center'}
                  >
                    {char}
                  </span>
                );
              }
              return (
                <span
                  key={idx}
                  className="relative inline-flex justify-center min-w-[0.56em] overflow-hidden"
                >
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.span
                      key={char}
                      initial={{ y: 5, opacity: 0 }}
                      animate={{ y: 0, opacity: 1 }}
                      exit={{ y: -5, opacity: 0 }}
                      transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                      className="inline-block"
                    >
                      {char}
                    </motion.span>
                  </AnimatePresence>
                </span>
              );
            })}
          </span>

          {dayPeriod && (
            <span
              className={`text-[11px] font-semibold tracking-wide uppercase ${
                darkScreen ? 'text-teal-300/90' : 'text-[#008F8C]'
              }`}
            >
              {dayPeriod}
            </span>
          )}
        </button>
      </div>

      <p
        className={`mt-0.5 text-[11px] font-medium tracking-tight leading-tight ${
          darkScreen ? 'text-slate-400' : 'text-slate-500'
        }`}
      >
        {dateLabel}
      </p>
    </div>
  );
}
