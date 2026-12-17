import { CheckCircle2, Moon, PhoneCall, Sun, Volume2, VolumeX, WifiOff } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import smdrAppLogo from '../../assets/images/smdr_app_logo_1796549504432.jpg';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';
import { AudioEqualizer } from './AudioEqualizer.tsx';
import { DigitalClock } from './DigitalClock.tsx';

interface TouchscreenDisplayProps {
  mode: 'login' | 'bootstrap';
  authPhase: AuthSequencePhase;
  connectionFailed?: boolean;
  offHook: boolean;
  isInputFocused: boolean;
  activityTick: number;
  shakeTick: number;
  submitting: boolean;
  showPassword: boolean;
  soundEnabled: boolean;
  darkMode?: boolean;
  keyStatus: string;
  reducedMotion: boolean;
  touchscreenRef?: RefObject<HTMLDivElement | null>;
  transitioningToDashboard?: boolean;
  enteringFromLogout?: boolean;
  onToggleSound: () => void;
  onToggleColorMode?: () => void;
  onSoftkeySubmit: () => void;
  onSoftkeyTogglePassword: () => void;
  onSoftkeyClear: () => void;
  onSoftkeyHelp: () => void;
  children: ReactNode;
}

export function TouchscreenDisplay({
  mode,
  authPhase,
  connectionFailed = false,
  offHook,
  isInputFocused,
  activityTick,
  shakeTick,
  submitting,
  showPassword,
  soundEnabled,
  darkMode = false,
  keyStatus,
  reducedMotion,
  touchscreenRef,
  transitioningToDashboard = false,
  enteringFromLogout = false,
  onToggleSound,
  onToggleColorMode,
  onSoftkeySubmit,
  onSoftkeyTogglePassword,
  onSoftkeyClear,
  onSoftkeyHelp,
  children,
}: TouchscreenDisplayProps) {
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden
  );

  useEffect(() => {
    const onVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const isAuthError = authPhase === 'error' && !connectionFailed;
  const isAuthSuccess = authPhase === 'success';
  const isAuthenticating = authPhase === 'authenticating';

  const softkeys: Array<{ label: string; run: () => void; disabled: boolean; pressed?: boolean }> = [
    ...(mode === 'login'
      ? [{ label: 'Sign in', run: onSoftkeySubmit, disabled: submitting || isAuthSuccess }]
      : []),
    {
      label: showPassword ? 'Hide' : 'Show',
      run: onSoftkeyTogglePassword,
      disabled: false,
    },
    ...(mode === 'login'
      ? [
          { label: 'Clear', run: onSoftkeyClear, disabled: submitting || isAuthSuccess },
          { label: 'Help', run: onSoftkeyHelp, disabled: false },
        ]
      : []),
    { label: 'Sound', run: onToggleSound, disabled: false, pressed: soundEnabled },
  ];

  return (
    <motion.div
      className="relative flex-1 min-w-0 flex flex-col"
      initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
      animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
      transition={
        transitioningToDashboard
          ? { duration: 0.24, delay: 0.26, ease: 'easeOut' }
          : enteringFromLogout
            ? { duration: 0.28, delay: 0.5, ease: 'easeOut' }
            : { duration: 0.16 }
      }
    >
      <div className="flex-1 flex flex-col rounded-[10px] bg-[#030405] px-3 pb-4 pt-1 shadow-[inset_0_2px_8px_rgba(0,0,0,0.85),0_1px_0_rgba(255,255,255,0.10)]">
        <div
          aria-hidden="true"
          className="flex justify-end items-center h-6 pr-1 text-[11px] font-semibold tracking-wide text-slate-300 select-none"
        >
          SMDR Insight
        </div>

        <motion.div
          ref={touchscreenRef}
          className={`relative flex-1 rounded-[3px] bg-white/95 dark:bg-[#160c13]/95 text-slate-900 dark:text-slate-100 flex flex-col overflow-hidden ${
            mode === 'bootstrap' ? 'max-h-[78vh] overflow-y-auto' : 'md:min-h-[396px]'
          }`}
          style={{
            boxShadow: isAuthSuccess
              ? '0 0 0 1.5px rgba(20, 184, 166, 0.55), 0 0 34px rgba(20, 184, 166, 0.32), inset 0 0 22px rgba(20, 184, 166, 0.10)'
              : 'inset 0 1px 0 rgba(255,255,255,0.85), inset 0 -10px 24px rgba(24,10,20,0.04), 0 0 28px rgba(136, 19, 55, 0.10)',
            transition: 'box-shadow 220ms cubic-bezier(0.16, 1, 0.3, 1)',
          }}
          initial={!reducedMotion ? { opacity: enteringFromLogout ? 0 : 0.2 } : false}
          animate={
            isAuthError && shakeTick > 0 && !reducedMotion
              ? { opacity: 1, x: [0, -7, 7, -5, 5, -2, 0] }
              : { opacity: 1, x: 0 }
          }
          transition={
            isAuthError && shakeTick > 0
              ? { duration: 0.38, ease: 'easeInOut' }
              : enteringFromLogout
                ? { duration: 0.26, delay: 0.54, ease: 'easeOut' }
                : { duration: 0.55, ease: 'easeOut' }
          }
        >
          {/* Subtle Screen Corner Glare */}
          <motion.div
            aria-hidden="true"
            className="pointer-events-none absolute -top-12 -left-12 w-64 h-44 rotate-[-16deg] bg-gradient-to-b from-white/55 via-white/10 to-transparent dark:from-white/[0.06] dark:via-white/[0.01]"
            animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
            transition={{ duration: 0.22, delay: transitioningToDashboard ? 0.18 : 0 }}
          />

          <motion.div
            className="relative z-10 flex flex-col flex-1"
            initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
            animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
            transition={
              transitioningToDashboard
                ? { duration: 0.22, delay: 0.28, ease: 'easeOut' }
                : enteringFromLogout
                  ? { duration: 0.28, delay: 0.62, ease: 'easeOut' }
                  : { duration: 0.15 }
            }
          >
            {/* Top Blue VoIP Status Bar */}
            <div className="flex items-center justify-between text-[11px] text-white bg-[#1E3F7A] px-3 py-1.5 select-none">
              <div className="flex items-center gap-2 min-w-0" role="status">
                {keyStatus ? (
                  <span className="font-medium truncate tabular-nums">{keyStatus}</span>
                ) : connectionFailed ? (
                  <span className="inline-flex items-center gap-1 font-medium text-amber-300">
                    <WifiOff className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Offline</span>
                  </span>
                ) : isAuthenticating ? (
                  <span className="inline-flex items-center gap-1 font-medium text-amber-300">
                    <PhoneCall className="w-3.5 h-3.5 animate-pulse" aria-hidden="true" />
                    <span>Connecting...</span>
                  </span>
                ) : isAuthSuccess ? (
                  <span className="inline-flex items-center gap-1 font-medium text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Connected</span>
                  </span>
                ) : offHook ? (
                  <span className="inline-flex items-center gap-1 font-medium text-sky-200">
                    <PhoneCall className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Off Hook</span>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-white">
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span className="font-medium">VoIP Ready</span>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {onToggleColorMode && (
                  <button
                    type="button"
                    onClick={onToggleColorMode}
                    aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
                    title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
                    className="p-1 rounded-md text-white/80 hover:text-white hover:bg-white/15 transition-colors cursor-pointer"
                  >
                    {darkMode ? (
                      <Sun className="w-3.5 h-3.5" aria-hidden="true" />
                    ) : (
                      <Moon className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onToggleSound}
                  aria-pressed={soundEnabled}
                  aria-label={soundEnabled ? 'Mute phone audio cues' : 'Enable phone audio cues'}
                  title={soundEnabled ? 'Mute phone audio cues' : 'Enable phone audio cues'}
                  className="p-1 rounded-md text-white/80 hover:text-white hover:bg-white/15 transition-colors cursor-pointer"
                >
                  {soundEnabled ? (
                    <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {/* Two-column Content Grid */}
            <div
              className={
                mode === 'login'
                  ? 'flex-1 grid md:grid-cols-[minmax(0,4fr)_minmax(0,5fr)]'
                  : 'flex-1'
              }
            >
              {/* Left Column: SMDR Insight Brand, Equalizer, Clock */}
              <div
                className={`flex flex-col gap-4 px-5 pt-4 md:py-5 ${
                  mode === 'login' ? 'md:justify-between md:border-r md:border-[var(--glass-line)]' : ''
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-11 h-11 rounded-full shrink-0 grid place-items-center border border-[var(--accent-soft-border)] bg-[var(--accent-soft)]">
                    <img
                      src={smdrAppLogo}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="w-7 h-7 rounded-md object-cover"
                    />
                  </div>
                  <div className="min-w-0">
                    <h1 className="text-[20px] font-bold tracking-tight font-display leading-tight">
                      SMDR Insight
                    </h1>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-1 leading-snug">
                      Mitel MiVoice Business Call Accounting
                    </p>
                  </div>
                </div>

                <div className="hidden md:flex justify-center">
                  <AudioEqualizer
                    authPhase={authPhase}
                    offHook={offHook}
                    isInputFocused={isInputFocused}
                    activityTick={activityTick}
                    reducedMotion={reducedMotion}
                    pageVisible={pageVisible}
                  />
                </div>

                <DigitalClock reducedMotion={reducedMotion} />
              </div>

              {/* Right Column (or Bootstrap Content) */}
              {children}
            </div>

            {/* Bottom Touchscreen Softkeys Strip */}
            <div className="border-t border-[var(--glass-line)] bg-slate-500/5 px-2 pt-1 pb-2">
              <div aria-hidden="true" className="flex justify-center gap-1.5 pb-1">
                <span className="w-1.5 h-1.5 rounded-full bg-sky-500" />
                <span className="w-1.5 h-1.5 rounded-full border border-slate-400" />
                <span className="w-1.5 h-1.5 rounded-full border border-slate-400" />
              </div>
              <div className="flex gap-1.5" role="group" aria-label="Phone softkeys">
                {softkeys.map((key) => (
                  <button
                    key={key.label === 'Hide' ? 'Show' : key.label}
                    type="button"
                    onClick={key.run}
                    disabled={key.disabled}
                    aria-pressed={key.label === 'Sound' ? soundEnabled : undefined}
                    className="flex-1 min-w-0 h-9 rounded-[4px] border border-slate-400/40 bg-slate-100 dark:bg-white/10 text-[11px] font-bold text-[#1B3566] dark:text-slate-100 cursor-pointer active:translate-y-px active:bg-slate-300 dark:active:bg-white/25 hover:bg-slate-200 dark:hover:bg-white/15 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)] whitespace-nowrap"
                  >
                    {key.label}
                  </button>
                ))}
              </div>
            </div>
          </motion.div>
        </motion.div>
      </div>
    </motion.div>
  );
}
