import { Phone, PhoneOff } from 'lucide-react';
import { motion } from 'motion/react';
import { useRef, useState, type ReactNode, type RefObject } from 'react';
import type { AuthSequencePhase, TelephoneLedState } from '../../hooks/useTelephoneState.ts';
import { AnimatedWaveform } from './AnimatedWaveform.tsx';
import { StatusLED } from './StatusLED.tsx';
import { TelephoneCord, type HandsetMotionOffset } from './TelephoneCord.tsx';
import { TelephoneCradle } from './TelephoneCradle.tsx';
import { TelephoneHandset } from './TelephoneHandset.tsx';
import { TouchscreenDisplay } from './TouchscreenDisplay.tsx';
import { UtilityControls } from './UtilityControls.tsx';

interface TelephoneShellProps {
  darkMode: boolean;
  offHook: boolean;
  authPhase: AuthSequencePhase;
  ledState: TelephoneLedState;
  isSleeping: boolean;
  canSleep: boolean;
  soundEnabled: boolean;
  keypadOpen: boolean;
  isInputFocused: boolean;
  reducedMotion: boolean;
  waveEnergyRef: React.MutableRefObject<number>;
  keypadButtonRef: RefObject<HTMLButtonElement | null>;
  screenSurfaceRef?: RefObject<HTMLDivElement | null>;
  transitioningToDashboard?: boolean;
  enteringFromLogout?: boolean;
  onToggleHook: () => void;
  onToggleSound: () => void;
  onToggleColorMode?: () => void;
  onToggleKeypad: () => void;
  onToggleSleep: () => void;
  onWake: () => void;
  onHandsetDragMotion?: () => void;
  children: ReactNode;
}

export function TelephoneShell({
  darkMode,
  offHook,
  authPhase,
  ledState,
  isSleeping,
  canSleep,
  soundEnabled,
  keypadOpen,
  isInputFocused,
  reducedMotion,
  waveEnergyRef,
  keypadButtonRef,
  screenSurfaceRef,
  transitioningToDashboard = false,
  enteringFromLogout = false,
  onToggleHook,
  onToggleSound,
  onToggleColorMode,
  onToggleKeypad,
  onToggleSleep,
  onWake,
  onHandsetDragMotion,
  children,
}: TelephoneShellProps) {
  const [tilt, setTilt] = useState<{ rx: number; ry: number }>({ rx: 0, ry: 0 });
  const chassisRef = useRef<HTMLDivElement | null>(null);
  const handsetOffsetRef = useRef<HandsetMotionOffset>({ x: 0, y: 0, rotate: 0 });

  function handleStagePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (
      e.pointerType === 'touch' ||
      reducedMotion ||
      isInputFocused ||
      isSleeping ||
      transitioningToDashboard ||
      !chassisRef.current
    ) {
      return;
    }
    const rect = chassisRef.current.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / Math.max(rect.width / 2, 1)));
    const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / Math.max(rect.height / 2, 1)));
    setTilt({
      rx: Number((-dy * 2.0).toFixed(2)),
      ry: Number((dx * 3.0).toFixed(2)),
    });
  }

  function handleStagePointerLeave() {
    setTilt({ rx: 0, ry: 0 });
  }

  const hardwareExitStyle = transitioningToDashboard
    ? {
        opacity: 0,
        scale: reducedMotion ? 1 : 0.965,
      }
    : {
        opacity: 1,
        scale: 1,
      };

  const hardwareTransition = reducedMotion
    ? { duration: 0.18 }
    : transitioningToDashboard
      ? { duration: 0.36, delay: 0.14, ease: [0.22, 1, 0.36, 1] as const }
      : { duration: 0.48, ease: [0.22, 1, 0.36, 1] as const };

  return (
    <div
      onPointerMove={handleStagePointerMove}
      onPointerLeave={handleStagePointerLeave}
      className="voip-login-stage relative min-h-screen w-full flex flex-col items-center justify-center px-3.5 py-6 sm:px-6 sm:py-8 overflow-x-hidden select-none"
    >
      {/* Reactive Acoustic Backdrop Waveform */}
      <motion.div
        initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
        animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
        transition={
          reducedMotion
            ? { duration: 0.18 }
            : { duration: 0.38, delay: transitioningToDashboard ? 0.12 : 0.18 }
        }
        className="pointer-events-none fixed inset-0"
      >
        <AnimatedWaveform
          energyRef={waveEnergyRef}
          offHook={offHook}
          authPhase={authPhase}
          isSleeping={isSleeping}
          darkMode={darkMode}
          reducedMotion={reducedMotion}
        />
      </motion.div>

      {/* Sculptural Matte-Graphite Enterprise IP Desk Phone */}
      <div
        ref={chassisRef}
        style={
          reducedMotion || isInputFocused || isSleeping || transitioningToDashboard
            ? undefined
            : {
                transform: `perspective(1500px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg)`,
                transition: 'transform 240ms cubic-bezier(0.16, 1, 0.3, 1)',
              }
        }
        className="relative z-10 w-full max-w-[940px] ui-card-enter"
      >
        <div className="relative rounded-[28px] sm:rounded-[38px] p-3.5 sm:p-6 md:p-7">
          {/* Physical Matte-Graphite Phone Chassis Background Layer (fades out cleanly while touchscreen stays anchored) */}
          <motion.div
            aria-hidden="true"
            initial={enteringFromLogout && !reducedMotion ? { opacity: 0, scale: 0.965 } : false}
            animate={hardwareExitStyle}
            transition={hardwareTransition}
            className="voip-chassis pointer-events-none absolute inset-0 rounded-[28px] sm:rounded-[38px]"
          />

          {/* Top Hardware Bezel Controls & Status LED */}
          <motion.div
            initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
            animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
            transition={hardwareTransition}
            className="relative z-30 flex items-center justify-between gap-3 mb-3 md:mb-0 md:absolute md:top-4 md:left-6 md:right-6 pointer-events-none"
          >
            <UtilityControls
              ref={keypadButtonRef}
              soundEnabled={soundEnabled}
              onToggleSound={onToggleSound}
              darkMode={darkMode}
              onToggleColorMode={onToggleColorMode}
              keypadOpen={keypadOpen}
              onToggleKeypad={onToggleKeypad}
              isSleeping={isSleeping}
              onToggleSleep={onToggleSleep}
              canSleep={canSleep}
              reducedMotion={reducedMotion}
            />

            <StatusLED state={ledState} reducedMotion={reducedMotion} />
          </motion.div>

          {/* Mobile Compact Handset Action Strip (< md) */}
          <motion.div
            initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
            animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
            transition={hardwareTransition}
            className="relative z-10 flex md:hidden items-center justify-between gap-2 mb-3 px-3 py-2 rounded-2xl bg-black/35 border border-white/[0.08]"
          >
            <button
              type="button"
              onClick={onToggleHook}
              aria-pressed={offHook}
              className="flex items-center gap-2.5 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap"
            >
              <span
                className={`w-7 h-7 rounded-full flex items-center justify-center border transition-colors ${
                  offHook
                    ? 'bg-teal-500/20 border-teal-400/50 text-teal-300'
                    : 'bg-white/5 border-white/15 text-slate-300'
                }`}
              >
                {offHook ? <PhoneOff className="w-3.5 h-3.5" /> : <Phone className="w-3.5 h-3.5" />}
              </span>
              <span>{offHook ? 'Place handset down' : 'Lift handset'}</span>
            </button>
            <span className="text-[11px] font-medium text-slate-400 tracking-wide">
              {offHook ? 'Off-hook' : 'On cradle'}
            </span>
          </motion.div>

          {/* Desktop/Tablet Two-Zone Chassis: Cradle + Handset + Cord | Recessed Touchscreen */}
          <div className="relative z-10 grid grid-cols-1 md:grid-cols-[192px_minmax(0,1fr)] lg:grid-cols-[208px_minmax(0,1fr)] gap-5 md:gap-6 items-center">
            {/* Left Hardware Cradle Zone */}
            <motion.div
              initial={enteringFromLogout && !reducedMotion ? { opacity: 0, scale: 0.96 } : false}
              animate={hardwareExitStyle}
              transition={hardwareTransition}
              className="hidden md:flex flex-col items-center justify-center pt-7 pb-2"
            >
              <div className="relative w-[164px] h-[396px] flex items-center justify-center">
                <TelephoneCradle offHook={offHook} />
                <div className="absolute inset-0 pointer-events-none">
                  <TelephoneCord
                    offsetRef={handsetOffsetRef}
                    offHook={offHook}
                    reducedMotion={reducedMotion}
                  />
                </div>
                <div className="absolute inset-0 flex items-center justify-center">
                  <TelephoneHandset
                    offHook={offHook}
                    onToggleHook={onToggleHook}
                    onDragMotion={onHandsetDragMotion}
                    offsetRef={handsetOffsetRef}
                    reducedMotion={reducedMotion}
                  />
                </div>
              </div>
            </motion.div>

            {/* Right Recessed Capacitive Touchscreen */}
            <div className="md:mt-6">
              <TouchscreenDisplay
                darkScreen={darkMode}
                offHook={offHook}
                authPhase={authPhase}
                isSleeping={isSleeping}
                onWake={onWake}
                reducedMotion={reducedMotion}
                screenSurfaceRef={screenSurfaceRef}
                transitioningToDashboard={transitioningToDashboard}
              >
                {children}
              </TouchscreenDisplay>
            </div>
          </div>
        </div>
      </div>

      {/* Subtle Grounded Attribution Under Studio Hardware */}
      <motion.div
        initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
        animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
        transition={hardwareTransition}
        className="relative z-10 mt-8 md:mt-14 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400"
      >
        <span>Mitel MiVoice Business Call Accounting</span>
        <span aria-hidden="true" className="hidden md:inline">
          ·
        </span>
        <button
          type="button"
          onClick={onToggleHook}
          className="hidden md:inline hover:text-[#008F8C] dark:hover:text-[#14B8A6] transition-colors cursor-pointer"
        >
          {offHook ? 'Place handset on cradle' : 'Lift handset'}
        </button>
      </motion.div>
    </div>
  );
}
