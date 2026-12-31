import { Check, Palette, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api.ts';
import { saveStoredColorMode } from '../lib/theme.ts';
import type { UiThemeSettings, UserRole } from '../types/smdr.ts';

interface WorkspaceAppearancePopoverProps {
  uiTheme: UiThemeSettings;
  userRole: UserRole;
  onThemeChange: (next: unknown) => void;
}

const ACCENT_OPTIONS: Array<{
  id: UiThemeSettings['accentHue'];
  label: string;
  swatch: string;
}> = [
  { id: 'teal', label: 'Teal', swatch: '#0f766e' },
  { id: 'sky', label: 'Sky Blue', swatch: '#0369a1' },
  { id: 'purple', label: 'Purple', swatch: '#7e22ce' },
  { id: 'emerald', label: 'Emerald', swatch: '#047857' },
  { id: 'wood', label: 'Wooden', swatch: '#8a5328' },
  { id: 'burgundy', label: 'Burgundy', swatch: '#881337' },
];

export function WorkspaceAppearancePopover({
  uiTheme,
  userRole,
  onThemeChange,
}: WorkspaceAppearancePopoverProps) {
  const canPersistServer =
    userRole === 'Super Administrator' || userRole === 'System Administrator';
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const lastSavedThemeRef = useRef<UiThemeSettings>(uiTheme);
  const latestThemeRef = useRef<UiThemeSettings>(uiTheme);
  latestThemeRef.current = uiTheme;
  const sliderDirtyRef = useRef(false);
  const mountedRef = useRef(true);
  const persistSeqRef = useRef(0);
  const persistThemeRef = useRef<(next: UiThemeSettings, announce?: boolean) => Promise<void>>(
    async () => {}
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!saving && !sliderDirtyRef.current) {
      lastSavedThemeRef.current = uiTheme;
    }
  }, [uiTheme, saving]);

  function flushPendingSliderSave() {
    if (!canPersistServer || !sliderDirtyRef.current) return;
    sliderDirtyRef.current = false;
    void persistThemeRef.current(latestThemeRef.current, false);
  }

  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus({ preventScroll: true });
    function handleOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        flushPendingSliderSave();
        setOpen(false);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        flushPendingSliderSave();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    }
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, canPersistServer]);

  async function persistTheme(next: UiThemeSettings, announce = false) {
    const seq = ++persistSeqRef.current;
    const previous = lastSavedThemeRef.current;
    const normalized: UiThemeSettings = { ...next, designStyle: 'glass' };
    saveStoredColorMode(normalized.colorMode);
    onThemeChange(normalized);
    if (!canPersistServer) {
      if (announce) {
        setErrorMsg('');
        setStatusMsg('Color mode saved to this browser.');
      }
      return;
    }
    setSaving(true);
    setErrorMsg('');
    if (announce) setStatusMsg('');
    try {
      const res = await apiFetch<{ uiTheme?: UiThemeSettings } | UiThemeSettings>(
        '/api/v1/system/theme',
        {
          method: 'PUT',
          body: JSON.stringify({
            designStyle: 'glass',
            colorMode: normalized.colorMode,
            glassBlurPx: normalized.glassBlurPx,
            glassTintPct: normalized.glassTintPct,
            accentHue: normalized.accentHue,
          }),
        }
      );
      if (!mountedRef.current || seq !== persistSeqRef.current) return;
      const savedTheme: UiThemeSettings =
        res && typeof res === 'object' && 'uiTheme' in res && res.uiTheme
          ? { ...normalized, ...res.uiTheme, designStyle: 'glass' }
          : res && typeof res === 'object' && 'colorMode' in res
            ? { ...normalized, ...res, designStyle: 'glass' }
            : normalized;
      lastSavedThemeRef.current = savedTheme;
      sliderDirtyRef.current = false;
      onThemeChange(savedTheme);
      if (announce) {
        setStatusMsg('Saved to workspace.');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== persistSeqRef.current) return;
      sliderDirtyRef.current = false;
      saveStoredColorMode(previous.colorMode);
      onThemeChange(previous);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save appearance settings.');
    } finally {
      if (mountedRef.current && seq === persistSeqRef.current) {
        setSaving(false);
      }
    }
  }

  persistThemeRef.current = persistTheme;

  return (
    <div ref={containerRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          setStatusMsg('');
          setErrorMsg('');
          if (open) flushPendingSliderSave();
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Workspace appearance"
        title="Workspace appearance"
        className="glass-btn-secondary min-w-[40px] min-h-[40px] sm:min-w-0 sm:min-h-0 inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-[11px] text-xs font-medium shrink-0"
      >
        <Palette className="w-4 h-4" />
        <span className="hidden lg:inline">Appearance</span>
      </button>

      {open && (
        <div
          ref={dialogRef}
          tabIndex={-1}
          role="dialog"
          aria-label="Workspace appearance settings"
          className="glass-panel absolute right-0 mt-2 w-[310px] sm:w-[340px] max-w-[calc(100vw-1.5rem)] max-h-[calc(100vh-5rem)] overflow-y-auto rounded-[18px] p-4 z-50 space-y-3.5 shadow-2xl outline-none"
        >
          <div className="flex items-start justify-between gap-2 border-b border-[var(--glass-line)] pb-2.5">
            <div>
              <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Workspace Appearance
              </h2>
              <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                {canPersistServer
                  ? 'Glass surface · saved globally & applied to PDF reports'
                  : 'Glass surface · color mode applies to your browser'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                flushPendingSliderSave();
                setOpen(false);
                triggerRef.current?.focus({ preventScroll: true });
              }}
              aria-label="Close appearance menu"
              className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Color Mode */}
          <div className="space-y-1.5 text-xs">
            <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">Color Mode</div>
            <div className="glass-seg w-full" role="group" aria-label="Color mode">
              {(
                [
                  ['light', 'Light Glass'],
                  ['dark', 'Dark Glass'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={uiTheme.colorMode === id}
                  disabled={saving}
                  onClick={() => void persistTheme({ ...uiTheme, colorMode: id }, true)}
                  className="glass-seg-btn flex-1 text-slate-700 dark:text-slate-300 disabled:opacity-60"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Accent Palette */}
          <div className="space-y-1.5 text-xs">
            <div className="text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Accent Palette
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {ACCENT_OPTIONS.map((opt) => {
                const selected = uiTheme.accentHue === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={selected}
                    disabled={!canPersistServer || saving}
                    onClick={() => void persistTheme({ ...uiTheme, accentHue: opt.id }, true)}
                    style={
                      selected
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            borderColor: 'var(--accent-soft-border)',
                          }
                        : undefined
                    }
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[11px] border text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-60 ${
                      selected
                        ? 'text-slate-950 dark:text-white font-semibold'
                        : 'glass-subsurface text-slate-700 dark:text-slate-300 hover:brightness-105'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <span
                        className="w-3 h-3 rounded-full shrink-0 border border-black/10"
                        style={{ backgroundColor: opt.swatch }}
                      />
                      <span className="truncate">{opt.label}</span>
                    </span>
                    {selected && <Check className="w-3 h-3 shrink-0" />}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Glass sliders */}
          <div className="space-y-2.5 text-xs pt-0.5">
            <div className="glass-subsurface border rounded-[12px] p-2.5">
              <div className="flex justify-between mb-1">
                <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">
                  Backdrop Blur
                </span>
                <span className="font-mono tabular-nums text-[11px] font-semibold">
                  {uiTheme.glassBlurPx} px
                </span>
              </div>
              <input
                type="range"
                aria-label="Backdrop blur radius in pixels"
                min={8}
                max={32}
                step={1}
                disabled={!canPersistServer}
                value={uiTheme.glassBlurPx}
                onChange={(e) => {
                  sliderDirtyRef.current = true;
                  const next: UiThemeSettings = {
                    ...uiTheme,
                    designStyle: 'glass',
                    glassBlurPx: Number(e.target.value),
                  };
                  latestThemeRef.current = next;
                  onThemeChange(next);
                }}
                onPointerUp={(e) => {
                  if (!canPersistServer || !sliderDirtyRef.current) return;
                  sliderDirtyRef.current = false;
                  void persistTheme({ ...latestThemeRef.current, glassBlurPx: Number(e.currentTarget.value) }, false);
                }}
                onKeyUp={(e) => {
                  if (!canPersistServer || !sliderDirtyRef.current) return;
                  sliderDirtyRef.current = false;
                  void persistTheme({ ...latestThemeRef.current, glassBlurPx: Number(e.currentTarget.value) }, false);
                }}
                onBlur={(e) => {
                  if (!canPersistServer || !sliderDirtyRef.current) return;
                  sliderDirtyRef.current = false;
                  void persistTheme({ ...latestThemeRef.current, glassBlurPx: Number(e.currentTarget.value) }, false);
                }}
                className="w-full accent-[var(--accent-primary)] disabled:opacity-60"
              />
            </div>

            <div className="glass-subsurface border rounded-[12px] p-2.5">
              <div className="flex justify-between mb-1">
                <span className="text-[11px] font-medium text-slate-700 dark:text-slate-300">
                  Surface Tint Opacity
                </span>
                <span className="font-mono tabular-nums text-[11px] font-semibold">
                  {uiTheme.glassTintPct}%
                </span>
              </div>
              <input
                type="range"
                aria-label="Glass surface tint opacity percentage"
                min={45}
                max={92}
                step={1}
                disabled={!canPersistServer}
                value={uiTheme.glassTintPct}
                onChange={(e) => {
                  sliderDirtyRef.current = true;
                  const next: UiThemeSettings = {
                    ...uiTheme,
                    designStyle: 'glass',
                    glassTintPct: Number(e.target.value),
                  };
                  latestThemeRef.current = next;
                  onThemeChange(next);
                }}
                onPointerUp={(e) => {
                  if (!canPersistServer || !sliderDirtyRef.current) return;
                  sliderDirtyRef.current = false;
                  void persistTheme({ ...latestThemeRef.current, glassTintPct: Number(e.currentTarget.value) }, false);
                }}
                onKeyUp={(e) => {
                  if (!canPersistServer || !sliderDirtyRef.current) return;
                  sliderDirtyRef.current = false;
                  void persistTheme({ ...latestThemeRef.current, glassTintPct: Number(e.currentTarget.value) }, false);
                }}
                onBlur={(e) => {
                  if (!canPersistServer || !sliderDirtyRef.current) return;
                  sliderDirtyRef.current = false;
                  void persistTheme({ ...latestThemeRef.current, glassTintPct: Number(e.currentTarget.value) }, false);
                }}
                className="w-full accent-[var(--accent-primary)] disabled:opacity-60"
              />
            </div>
          </div>

          <div aria-live="polite" className="empty:hidden space-y-1">
            {statusMsg && (
              <div role="status" className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                {statusMsg}
              </div>
            )}
            {errorMsg && (
              <div role="alert" className="text-[11px] text-red-700 dark:text-red-400 font-medium">
                {errorMsg}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
