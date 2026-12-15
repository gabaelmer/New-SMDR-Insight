import type { UiThemeSettings } from '../types/smdr.ts';

const ACCENT_PALETTE: Record<
  UiThemeSettings['accentHue'],
  { primary: string; hover: string; soft: string; softDark: string; border: string }
> = {
  teal: {
    primary: '#0f766e',
    hover: '#115e59',
    soft: 'rgba(15, 118, 110, 0.12)',
    softDark: 'rgba(45, 212, 191, 0.14)',
    border: 'rgba(15, 118, 110, 0.28)',
  },
  sky: {
    primary: '#0369a1',
    hover: '#075985',
    soft: 'rgba(3, 105, 161, 0.12)',
    softDark: 'rgba(56, 189, 248, 0.15)',
    border: 'rgba(3, 105, 161, 0.28)',
  },
  indigo: {
    primary: '#4338ca',
    hover: '#3730a3',
    soft: 'rgba(67, 56, 202, 0.12)',
    softDark: 'rgba(129, 140, 248, 0.16)',
    border: 'rgba(67, 56, 202, 0.28)',
  },
  emerald: {
    primary: '#047857',
    hover: '#065f46',
    soft: 'rgba(4, 120, 87, 0.12)',
    softDark: 'rgba(52, 211, 153, 0.14)',
    border: 'rgba(4, 120, 87, 0.28)',
  },
};

export function getAccentHex(accentHue?: UiThemeSettings['accentHue']): string {
  return (accentHue && ACCENT_PALETTE[accentHue]?.primary) || ACCENT_PALETTE.teal.primary;
}

export const COLOR_MODE_STORAGE_KEY = 'smdr_color_mode';

export function readStoredColorMode(): UiThemeSettings['colorMode'] | null {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(COLOR_MODE_STORAGE_KEY);
    if (val === 'dark' || val === 'light') return val;
  } catch {
    // Ignore storage access errors
  }
  return null;
}

export function saveStoredColorMode(mode: UiThemeSettings['colorMode']): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(COLOR_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage access errors
  }
}

export function getPreferredInitialColorMode(): UiThemeSettings['colorMode'] {
  const saved = readStoredColorMode();
  if (saved) return saved;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

export const DEFAULT_CLIENT_UI_THEME: UiThemeSettings = {
  designStyle: 'glass',
  colorMode: getPreferredInitialColorMode(),
  glassBlurPx: 18,
  glassTintPct: 72,
  accentHue: 'teal',
  updatedAt: null,
};

export function normalizeUiTheme(input: unknown, fallback: UiThemeSettings = DEFAULT_CLIENT_UI_THEME): UiThemeSettings {
  if (!input || typeof input !== 'object') return fallback;
  const candidate = ('uiTheme' in input && input.uiTheme && typeof input.uiTheme === 'object'
    ? input.uiTheme
    : input) as Partial<UiThemeSettings>;
  return {
    designStyle: candidate.designStyle === 'solid' ? 'solid' : candidate.designStyle === 'glass' ? 'glass' : fallback.designStyle,
    colorMode: candidate.colorMode === 'dark' ? 'dark' : candidate.colorMode === 'light' ? 'light' : fallback.colorMode,
    glassBlurPx:
      typeof candidate.glassBlurPx === 'number' && Number.isFinite(candidate.glassBlurPx)
        ? Math.min(32, Math.max(8, Math.round(candidate.glassBlurPx)))
        : fallback.glassBlurPx,
    glassTintPct:
      typeof candidate.glassTintPct === 'number' && Number.isFinite(candidate.glassTintPct)
        ? Math.min(92, Math.max(45, Math.round(candidate.glassTintPct)))
        : fallback.glassTintPct,
    accentHue:
      candidate.accentHue && candidate.accentHue in ACCENT_PALETTE
        ? candidate.accentHue
        : fallback.accentHue,
    updatedAt: typeof candidate.updatedAt === 'string' || candidate.updatedAt === null ? candidate.updatedAt : fallback.updatedAt,
  };
}

export function applyUiThemeToDocument(rawTheme?: UiThemeSettings | null): void {
  const theme = normalizeUiTheme(rawTheme);
  const root = document.documentElement;
  const isDark = theme.colorMode === 'dark';
  root.classList.toggle('dark', isDark);
  root.classList.toggle('ui-solid', theme.designStyle === 'solid');

  const tintLight = Math.min(0.92, Math.max(0.45, theme.glassTintPct / 100));
  const tintDark = Math.min(0.88, Math.max(0.42, (theme.glassTintPct - 6) / 100));
  const palette = ACCENT_PALETTE[theme.accentHue] ?? ACCENT_PALETTE.teal;

  root.style.setProperty('--glass-blur', `${theme.glassBlurPx}px`);
  root.style.setProperty('--glass-tint', tintLight.toFixed(2));
  root.style.setProperty('--glass-tint-dark', tintDark.toFixed(2));
  root.style.setProperty('--accent-primary', palette.primary);
  root.style.setProperty('--accent-hover', palette.hover);
  root.style.setProperty('--accent-soft', isDark ? palette.softDark : palette.soft);
  root.style.setProperty('--accent-soft-border', palette.border);
}
