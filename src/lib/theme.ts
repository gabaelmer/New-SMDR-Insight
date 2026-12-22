import type { UiThemeSettings } from '../types/smdr.ts';

const ACCENT_PALETTE: Record<
  UiThemeSettings['accentHue'],
  {
    bright: string;
    primary: string;
    hover: string;
    gradientEnd: string;
    soft: string;
    softDark: string;
    border: string;
    canvasGlow1: string;
    canvasGlow2: string;
    canvasGlow3: string;
    canvasGlow1Dark: string;
    canvasGlow2Dark: string;
  }
> = {
  teal: {
    bright: '#40e5cf',
    primary: '#0f766e',
    hover: '#115e59',
    gradientEnd: '#0d9488',
    soft: 'rgba(15, 118, 110, 0.12)',
    softDark: 'rgba(45, 212, 191, 0.14)',
    border: 'rgba(15, 118, 110, 0.28)',
    canvasGlow1: 'rgba(20, 184, 166, 0.18)',
    canvasGlow2: 'rgba(56, 189, 248, 0.17)',
    canvasGlow3: 'rgba(14, 116, 144, 0.12)',
    canvasGlow1Dark: 'rgba(15, 118, 110, 0.28)',
    canvasGlow2Dark: 'rgba(3, 105, 161, 0.23)',
  },
  sky: {
    bright: '#63c9ff',
    primary: '#0369a1',
    hover: '#075985',
    gradientEnd: '#0284c7',
    soft: 'rgba(3, 105, 161, 0.12)',
    softDark: 'rgba(56, 189, 248, 0.15)',
    border: 'rgba(3, 105, 161, 0.28)',
    canvasGlow1: 'rgba(14, 165, 233, 0.18)',
    canvasGlow2: 'rgba(99, 102, 241, 0.15)',
    canvasGlow3: 'rgba(3, 105, 161, 0.12)',
    canvasGlow1Dark: 'rgba(3, 105, 161, 0.30)',
    canvasGlow2Dark: 'rgba(67, 56, 202, 0.22)',
  },
  purple: {
    bright: '#c084fc',
    primary: '#7e22ce',
    hover: '#6b21a8',
    gradientEnd: '#9333ea',
    soft: 'rgba(126, 34, 206, 0.12)',
    softDark: 'rgba(192, 132, 252, 0.16)',
    border: 'rgba(126, 34, 206, 0.28)',
    canvasGlow1: 'rgba(147, 51, 234, 0.18)',
    canvasGlow2: 'rgba(192, 132, 252, 0.14)',
    canvasGlow3: 'rgba(126, 34, 206, 0.11)',
    canvasGlow1Dark: 'rgba(126, 34, 206, 0.30)',
    canvasGlow2Dark: 'rgba(107, 33, 168, 0.22)',
  },
  emerald: {
    bright: '#66e8a6',
    primary: '#047857',
    hover: '#065f46',
    gradientEnd: '#10b981',
    soft: 'rgba(4, 120, 87, 0.12)',
    softDark: 'rgba(52, 211, 153, 0.14)',
    border: 'rgba(4, 120, 87, 0.28)',
    canvasGlow1: 'rgba(16, 185, 129, 0.17)',
    canvasGlow2: 'rgba(56, 189, 248, 0.14)',
    canvasGlow3: 'rgba(4, 120, 87, 0.11)',
    canvasGlow1Dark: 'rgba(4, 120, 87, 0.28)',
    canvasGlow2Dark: 'rgba(3, 105, 161, 0.20)',
  },
  wood: {
    bright: '#e0a56d',
    primary: '#8a5328',
    hover: '#633818',
    gradientEnd: '#b0723b',
    soft: 'rgba(138, 83, 40, 0.12)',
    softDark: 'rgba(224, 165, 109, 0.16)',
    border: 'rgba(138, 83, 40, 0.30)',
    canvasGlow1: 'rgba(180, 118, 66, 0.18)',
    canvasGlow2: 'rgba(138, 83, 40, 0.14)',
    canvasGlow3: 'rgba(217, 166, 115, 0.12)',
    canvasGlow1Dark: 'rgba(138, 83, 40, 0.30)',
    canvasGlow2Dark: 'rgba(98, 55, 25, 0.24)',
  },
  burgundy: {
    bright: '#f07190',
    primary: '#881337',
    hover: '#6b0f2c',
    gradientEnd: '#be123c',
    soft: 'rgba(136, 19, 55, 0.12)',
    softDark: 'rgba(240, 113, 144, 0.16)',
    border: 'rgba(136, 19, 55, 0.28)',
    canvasGlow1: 'rgba(190, 18, 60, 0.16)',
    canvasGlow2: 'rgba(136, 19, 55, 0.14)',
    canvasGlow3: 'rgba(225, 29, 72, 0.10)',
    canvasGlow1Dark: 'rgba(136, 19, 55, 0.32)',
    canvasGlow2Dark: 'rgba(159, 18, 57, 0.24)',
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
    designStyle: 'glass',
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
      (candidate.accentHue as string) === 'indigo'
        ? 'purple'
        : candidate.accentHue && candidate.accentHue in ACCENT_PALETTE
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
  root.classList.remove('ui-solid');

  const tintLight = Math.min(0.92, Math.max(0.45, theme.glassTintPct / 100));
  const tintDark = Math.min(0.88, Math.max(0.42, (theme.glassTintPct - 6) / 100));
  const palette = ACCENT_PALETTE[theme.accentHue] ?? ACCENT_PALETTE.teal;

  root.dataset.accent = theme.accentHue;
  root.style.setProperty('--glass-blur', `${theme.glassBlurPx}px`);
  root.style.setProperty('--glass-tint', tintLight.toFixed(2));
  root.style.setProperty('--glass-tint-dark', tintDark.toFixed(2));
  root.style.setProperty('--dashboard-accent', isDark ? palette.bright : palette.primary);
  root.style.setProperty('--accent-bright', palette.bright);
  root.style.setProperty('--accent-primary', palette.primary);
  root.style.setProperty('--accent-hover', palette.hover);
  root.style.setProperty('--accent-gradient-end', palette.gradientEnd);
  root.style.setProperty('--accent-soft', isDark ? palette.softDark : palette.soft);
  root.style.setProperty(
    '--accent-soft-border',
    isDark ? `color-mix(in srgb, ${palette.bright} 35%, transparent)` : palette.border
  );
  root.style.setProperty(
    '--capsule-text',
    isDark ? `color-mix(in srgb, ${palette.bright} 82%, #ffffff)` : palette.hover
  );
  root.style.setProperty(
    '--capsule-border',
    isDark
      ? `color-mix(in srgb, ${palette.bright} 46%, transparent)`
      : `color-mix(in srgb, ${palette.primary} 34%, transparent)`
  );
  root.style.setProperty(
    '--capsule-fill-top',
    isDark
      ? `color-mix(in srgb, ${palette.primary} 20%, rgba(15, 23, 42, 0.72))`
      : `color-mix(in srgb, ${palette.primary} 6%, rgba(255, 255, 255, 0.88))`
  );
  root.style.setProperty(
    '--capsule-fill-bottom',
    isDark
      ? `color-mix(in srgb, ${palette.bright} 18%, rgba(11, 18, 32, 0.86))`
      : `color-mix(in srgb, ${palette.primary} 14%, rgba(255, 255, 255, 0.94))`
  );
  root.style.setProperty(
    '--capsule-radial-glow',
    isDark
      ? `color-mix(in srgb, ${palette.bright} 36%, transparent)`
      : `color-mix(in srgb, ${palette.gradientEnd} 26%, transparent)`
  );
  root.style.setProperty('--capsule-bar', isDark ? palette.bright : palette.primary);
  root.style.setProperty(
    '--capsule-glow',
    isDark
      ? `color-mix(in srgb, ${palette.bright} 70%, transparent)`
      : `color-mix(in srgb, ${palette.primary} 48%, transparent)`
  );
  root.style.setProperty('--canvas-glow-1', isDark ? palette.canvasGlow1Dark : palette.canvasGlow1);
  root.style.setProperty('--canvas-glow-2', isDark ? palette.canvasGlow2Dark : palette.canvasGlow2);
  root.style.setProperty('--canvas-glow-3', isDark ? palette.canvasGlow1Dark : palette.canvasGlow3);
}
