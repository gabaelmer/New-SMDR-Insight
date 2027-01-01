import { db } from './db.ts';

export type UiDesignStyle = 'glass';
export type UiColorMode = 'light' | 'dark';
export type UiAccentHue = 'teal' | 'sky' | 'purple' | 'emerald' | 'wood' | 'burgundy';

export interface UiThemeSettings {
  designStyle: UiDesignStyle;
  colorMode: UiColorMode;
  colorModeConfigured?: boolean;
  glassBlurPx: number;
  glassTintPct: number;
  accentHue: UiAccentHue;
  updatedAt: string | null;
}

export const DEFAULT_UI_THEME: UiThemeSettings = {
  designStyle: 'glass',
  colorMode: 'light',
  glassBlurPx: 18,
  glassTintPct: 72,
  accentHue: 'teal',
  updatedAt: null,
};

export const ACCENT_HEX_MAP: Record<UiAccentHue, { primary: string; hover: string; softLight: string; softDark: string }> = {
  teal: { primary: '#0f766e', hover: '#115e59', softLight: '#ccfbf1', softDark: '#134e4a' },
  sky: { primary: '#0369a1', hover: '#075985', softLight: '#e0f2fe', softDark: '#0c4a6e' },
  purple: { primary: '#7e22ce', hover: '#6b21a8', softLight: '#f3e8ff', softDark: '#581c87' },
  emerald: { primary: '#047857', hover: '#065f46', softLight: '#d1fae5', softDark: '#064e3b' },
  wood: { primary: '#8a5328', hover: '#633818', softLight: '#f5e8da', softDark: '#3b2414' },
  burgundy: { primary: '#881337', hover: '#6b0f2c', softLight: '#ffe4e6', softDark: '#4c0519' },
};

export function getUiThemeSettings(): UiThemeSettings {
  const rows = db
    .prepare("SELECT key, value, updated_at FROM system_settings WHERE key LIKE 'ui_%'")
    .all() as Array<{ key: string; value: string; updated_at: string }>;

  const map = new Map<string, { value: string; updatedAt: string }>();
  let latestUpdated: string | null = null;
  for (const r of rows) {
    map.set(r.key, { value: r.value, updatedAt: r.updated_at });
    if (!latestUpdated || r.updated_at > latestUpdated) {
      latestUpdated = r.updated_at;
    }
  }

  const designStyle: UiDesignStyle = 'glass';
  const colorMode = map.get('ui_color_mode')?.value === 'dark' ? 'dark' : 'light';
  const parseClampedSetting = (raw: string | undefined, min: number, max: number, fallback: number): number => {
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const glassBlurPx = parseClampedSetting(map.get('ui_glass_blur')?.value, 8, 32, DEFAULT_UI_THEME.glassBlurPx);
  const glassTintPct = parseClampedSetting(map.get('ui_glass_tint')?.value, 45, 92, DEFAULT_UI_THEME.glassTintPct);
  const hueVal = map.get('ui_accent_hue')?.value;
  const accentHue: UiAccentHue =
    hueVal === 'indigo'
      ? 'purple'
      : hueVal === 'sky' || hueVal === 'purple' || hueVal === 'emerald' || hueVal === 'wood' || hueVal === 'burgundy'
        ? hueVal
        : 'teal';

  return {
    designStyle,
    colorMode,
    colorModeConfigured: map.has('ui_color_mode'),
    glassBlurPx,
    glassTintPct,
    accentHue,
    updatedAt: latestUpdated,
  };
}

export function saveUiThemeSettings(partial: Partial<Omit<UiThemeSettings, 'updatedAt'>>): UiThemeSettings {
  const current = getUiThemeSettings();
  const validColorMode: UiColorMode =
    partial.colorMode === 'light' || partial.colorMode === 'dark' ? partial.colorMode : current.colorMode;
  const validAccentHue: UiAccentHue =
    partial.accentHue && Object.prototype.hasOwnProperty.call(ACCENT_HEX_MAP, partial.accentHue)
      ? partial.accentHue
      : current.accentHue;

  const next: Omit<UiThemeSettings, 'updatedAt'> = {
    designStyle: 'glass',
    colorMode: validColorMode,
    glassBlurPx:
      typeof partial.glassBlurPx === 'number' && Number.isFinite(partial.glassBlurPx)
        ? Math.min(32, Math.max(8, Math.round(partial.glassBlurPx)))
        : current.glassBlurPx,
    glassTintPct:
      typeof partial.glassTintPct === 'number' && Number.isFinite(partial.glassTintPct)
        ? Math.min(92, Math.max(45, Math.round(partial.glassTintPct)))
        : current.glassTintPct,
    accentHue: validAccentHue,
  };

  const upsert = db.prepare(
    "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))"
  );
  db.transaction(() => {
    upsert.run('ui_design_style', 'glass');
    upsert.run('ui_color_mode', next.colorMode);
    upsert.run('ui_glass_blur', String(next.glassBlurPx));
    upsert.run('ui_glass_tint', String(next.glassTintPct));
    upsert.run('ui_accent_hue', next.accentHue);
  })();

  return getUiThemeSettings();
}
