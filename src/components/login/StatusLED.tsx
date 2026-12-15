import { useEffect, useState } from 'react';
import type { TelephoneLedState } from '../../hooks/useTelephoneState.ts';

interface StatusLEDProps {
  state: TelephoneLedState;
  reducedMotion: boolean;
}

const LED_META: Record<
  TelephoneLedState,
  { label: string; description: string; dotClass: string; badgeTextClass: string }
> = {
  initializing: {
    label: 'Initializing',
    description: 'Terminal display waking up',
    dotClass: 'voip-led-white',
    badgeTextClass: 'text-slate-200',
  },
  ready: {
    label: 'Ready',
    description: 'Sign-in interface ready',
    dotClass: 'voip-led-green-breathe',
    badgeTextClass: 'text-emerald-300',
  },
  interacting: {
    label: 'Active',
    description: 'Handset or keypad active',
    dotClass: 'voip-led-teal',
    badgeTextClass: 'text-teal-300',
  },
  authenticating: {
    label: 'Connecting',
    description: 'Verifying credentials with server',
    dotClass: 'voip-led-amber-pulse',
    badgeTextClass: 'text-amber-300',
  },
  success: {
    label: 'Connected',
    description: 'Session authenticated',
    dotClass: 'voip-led-green-double',
    badgeTextClass: 'text-emerald-300',
  },
  error: {
    label: 'Attention',
    description: 'Authentication did not succeed',
    dotClass: 'voip-led-red-triple',
    badgeTextClass: 'text-red-300',
  },
  sleeping: {
    label: 'Standby',
    description: 'Display dimmed to save power',
    dotClass: 'voip-led-off',
    badgeTextClass: 'text-slate-400',
  },
};

export function StatusLED({ state, reducedMotion }: StatusLEDProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const meta = LED_META[state];

  useEffect(() => {
    if (!popoverOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopoverOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [popoverOpen]);

  return (
    <div className="relative pointer-events-auto">
      <button
        type="button"
        onClick={() => setPopoverOpen((prev) => !prev)}
        aria-expanded={popoverOpen}
        aria-label={`Terminal indicator: ${meta.label} — ${meta.description}`}
        title={`Status indicator: ${meta.label}`}
        className="w-8 h-8 rounded-full flex items-center justify-center hover:bg-white/10 transition-colors cursor-pointer"
      >
        <span className="voip-led-housing w-[18px] h-[18px] rounded-full flex items-center justify-center">
          <span
            className={`block w-2.5 h-2.5 rounded-full transition-colors duration-200 ${meta.dotClass} ${
              reducedMotion ? 'voip-led-static' : ''
            }`}
          />
        </span>
      </button>

      {popoverOpen && (
        <div
          role="dialog"
          aria-label="Terminal indicator legend"
          className="absolute right-0 mt-2 w-64 rounded-2xl bg-[#181B20]/96 border border-white/14 shadow-2xl p-3.5 text-left text-xs text-slate-200 z-30 backdrop-blur-md"
        >
          <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-white/10">
            <span className="font-semibold text-white">Terminal Status LED</span>
            <button
              type="button"
              onClick={() => setPopoverOpen(false)}
              className="text-[11px] text-slate-400 hover:text-white cursor-pointer px-1.5 py-0.5 rounded hover:bg-white/10"
            >
              Close
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 py-1">
            <span className="text-slate-400">Current State</span>
            <span className={`font-semibold ${meta.badgeTextClass}`}>{meta.label}</span>
          </div>
          <p className="mt-1 text-[11px] text-slate-400 leading-relaxed">{meta.description}.</p>
        </div>
      )}
    </div>
  );
}
