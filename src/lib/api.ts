let memoryToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

function handleUnauthorizedIfNeeded(status: number, url: string): void {
  if (status === 401 && !url.includes('/api/v1/auth/')) {
    memoryToken = null;
    unauthorizedHandler?.();
  }
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'SMDR-Insight');
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { credentials: 'same-origin', ...options, headers });
  if (!res.ok) {
    handleUnauthorizedIfNeeded(res.status, url);
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error || `Request failed (${res.status})`);
  }
  if (res.status === 204 || res.status === 205 || res.headers.get('content-length') === '0') {
    return undefined as T;
  }
  return res.json() as Promise<T>;
}

export async function apiDownload(url: string, fallbackName: string): Promise<void> {
  const headers = new Headers();
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }
  headers.set('X-Requested-With', 'SMDR-Insight');
  const res = await fetch(url, { credentials: 'same-origin', headers });
  if (!res.ok) {
    handleUnauthorizedIfNeeded(res.status, url);
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error || `Download failed (${res.status})`);
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
}

export function getLocalIsoDate(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getLocalYearMonth(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function formatPhp(centavos: number): string {
  const safe = Number.isFinite(centavos) ? centavos : 0;
  const rounded = Math.round(safe);
  const sign = rounded < 0 ? '-' : '';
  return `${sign}₱${(Math.abs(rounded) / 100).toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatDuration(sec: number): string {
  const total = Number.isFinite(sec) ? Math.max(0, Math.round(sec)) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

let defaultTimeZone = 'Asia/Manila';

export function setDefaultTimeZone(tz?: string | null): void {
  if (!tz || typeof tz !== 'string' || !tz.trim()) return;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    defaultTimeZone = tz.trim();
  } catch {
    // Ignore invalid timezone values
  }
}

export function getDefaultTimeZone(): string {
  return defaultTimeZone;
}

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTimestampFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = tzFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (tzFormatterCache.size >= 32) {
      const oldest = tzFormatterCache.keys().next().value;
      if (oldest) tzFormatterCache.delete(oldest);
    }
    tzFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function formatTimestamp(value: string | null | undefined, timeZone?: string | null): string {
  if (!value) return '—';
  const trimmed = value.trim();
  if (!trimmed) return '—';
  // Leave date-only values (YYYY-MM-DD) untouched so they never shift across days.
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  // SQLite datetime('now') yields "YYYY-MM-DD HH:MM:SS" in UTC with no suffix.
  const withT = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const iso = /(Z|[+-]\d{2}:?\d{2})$/i.test(withT)
    ? withT
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(withT)
      ? `${withT}Z`
      : withT;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return value;
  const tz = timeZone && timeZone.trim() ? timeZone.trim() : defaultTimeZone;
  try {
    return getTimestampFormatter(tz).format(date);
  } catch {
    return getTimestampFormatter(defaultTimeZone).format(date);
  }
}
