import { Grid3x3, MonitorOff, Moon, Sun, Volume2, VolumeX } from 'lucide-react';
import { motion } from 'motion/react';
import { forwardRef } from 'react';

interface UtilityControlsProps {
  soundEnabled: boolean;
  onToggleSound: () => void;
  darkMode: boolean;
  onToggleColorMode?: () => void;
  keypadOpen: boolean;
  onToggleKeypad: () => void;
  isSleeping: boolean;
  onToggleSleep: () => void;
  canSleep: boolean;
  reducedMotion: boolean;
}

export const UtilityControls = forwardRef<HTMLButtonElement, UtilityControlsProps>(
  function UtilityControls(
    {
      soundEnabled,
      onToggleSound,
      darkMode,
      onToggleColorMode,
      keypadOpen,
      onToggleKeypad,
      isSleeping,
      onToggleSleep,
      canSleep,
      reducedMotion,
    },
    keypadButtonRef
  ) {
    return (
      <div className="flex items-center gap-1.5 pointer-events-auto">
        <button
          type="button"
          onClick={onToggleSound}
          aria-pressed={soundEnabled}
          aria-label={soundEnabled ? 'Disable telephone sound effects' : 'Enable telephone sound effects'}
          title={soundEnabled ? 'Sound effects: On' : 'Sound effects: Off'}
          className={`w-9 h-9 rounded-full flex items-center justify-center border transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-teal-400 focus-visible:outline-offset-2 ${
            soundEnabled
              ? 'bg-teal-500/18 text-teal-300 border-teal-400/35 hover:bg-teal-500/25'
              : 'bg-white/[0.04] text-slate-400 border-white/[0.08] hover:text-white hover:bg-white/10'
          }`}
        >
          {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
        </button>

        {onToggleColorMode && (
          <button
            type="button"
            onClick={onToggleColorMode}
            aria-label={darkMode ? 'Switch to light display theme' : 'Switch to dark display theme'}
            title={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            className="w-9 h-9 rounded-full flex items-center justify-center bg-white/[0.04] text-slate-400 border border-white/[0.08] hover:text-white hover:bg-white/10 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-teal-400 focus-visible:outline-offset-2"
          >
            <motion.span
              key={darkMode ? 'sun' : 'moon'}
              initial={reducedMotion ? false : { rotate: -35, scale: 0.8, opacity: 0 }}
              animate={{ rotate: 0, scale: 1, opacity: 1 }}
              transition={{ duration: 0.2 }}
              className="flex items-center justify-center"
            >
              {darkMode ? <Sun className="w-4 h-4 text-amber-300" /> : <Moon className="w-4 h-4" />}
            </motion.span>
          </button>
        )}

        <button
          ref={keypadButtonRef}
          type="button"
          onClick={onToggleKeypad}
          aria-expanded={keypadOpen}
          aria-pressed={keypadOpen}
          aria-label={keypadOpen ? 'Close telephone keypad' : 'Open telephone keypad'}
          title={keypadOpen ? 'Return to Sign in' : 'Telephone Keypad'}
          className={`h-9 px-3 rounded-full inline-flex items-center gap-1.5 text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-teal-400 focus-visible:outline-offset-2 ${
            keypadOpen
              ? 'bg-teal-500/20 text-teal-200 border-teal-400/45'
              : 'bg-white/[0.04] text-slate-300 border-white/[0.08] hover:text-white hover:bg-white/10'
          }`}
        >
          <Grid3x3 className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{keypadOpen ? 'Sign In' : 'Keypad'}</span>
        </button>

        <button
          type="button"
          onClick={onToggleSleep}
          disabled={!canSleep && !isSleeping}
          aria-pressed={isSleeping}
          aria-label={isSleeping ? 'Wake display from standby' : 'Put display in standby mode'}
          title={
            !canSleep && !isSleeping
              ? 'Standby disabled while credentials are entered'
              : isSleeping
                ? 'Wake display'
                : 'Display standby'
          }
          className={`w-9 h-9 rounded-full flex items-center justify-center border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-teal-400 focus-visible:outline-offset-2 ${
            isSleeping
              ? 'bg-teal-500/20 text-teal-300 border-teal-400/40'
              : 'bg-white/[0.04] text-slate-400 border-white/[0.08] hover:text-white hover:bg-white/10'
          }`}
        >
          <MonitorOff className="w-4 h-4" />
        </button>
      </div>
    );
  }
);
