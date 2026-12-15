export type ClockHourFormat = '12h' | '24h';

const CLOCK_FORMAT_STORAGE_KEY = 'smdr_clock_format';

export function detectLocaleHourFormat(): ClockHourFormat {
  try {
    const resolved = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions();
    if (resolved.hourCycle === 'h23' || resolved.hourCycle === 'h24') {
      return '24h';
    }
    if (resolved.hourCycle === 'h11' || resolved.hourCycle === 'h12') {
      return '12h';
    }
    if (resolved.hour12 === false) {
      return '24h';
    }
  } catch {
    // Fallback to 12h if Intl hourCycle detection is unavailable
  }
  return '12h';
}

export function readPreferredClockFormat(): ClockHourFormat {
  if (typeof window === 'undefined') return '12h';
  try {
    const saved = window.localStorage.getItem(CLOCK_FORMAT_STORAGE_KEY);
    if (saved === '12h' || saved === '24h') return saved;
  } catch {
    // Ignore storage access errors
  }
  return detectLocaleHourFormat();
}

export function savePreferredClockFormat(format: ClockHourFormat): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CLOCK_FORMAT_STORAGE_KEY, format);
  } catch {
    // Ignore storage access errors
  }
}

export interface FormattedClockParts {
  timeDigits: string;
  dayPeriod: string;
  dateLabel: string;
}

export function formatEnterpriseClock(date: Date, format: ClockHourFormat): FormattedClockParts {
  const hour12 = format === '12h';
  try {
    const parts = new Intl.DateTimeFormat(undefined, {
      hour: hour12 ? 'numeric' : '2-digit',
      minute: '2-digit',
      hour12,
    }).formatToParts(date);

    let timeDigits = '';
    let dayPeriod = '';
    for (const part of parts) {
      if (part.type === 'dayPeriod') {
        dayPeriod = part.value.trim().toUpperCase();
      } else if (part.type === 'hour' || part.type === 'minute' || part.type === 'literal') {
        if (part.type === 'literal' && part.value.trim() === '' && dayPeriod) continue;
        timeDigits += part.value;
      }
    }

    const cleanedDigits = timeDigits.trim();
    const dateLabel = new Intl.DateTimeFormat(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    }).format(date);

    return {
      timeDigits: cleanedDigits || formatFallbackDigits(date, hour12),
      dayPeriod,
      dateLabel,
    };
  } catch {
    return {
      timeDigits: formatFallbackDigits(date, hour12),
      dayPeriod: hour12 ? (date.getHours() >= 12 ? 'PM' : 'AM') : '',
      dateLabel: date.toDateString(),
    };
  }
}

function formatFallbackDigits(date: Date, hour12: boolean): string {
  const h24 = date.getHours();
  const h = hour12 ? h24 % 12 || 12 : h24;
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${hour12 ? String(h) : String(h).padStart(2, '0')}:${m}`;
}
