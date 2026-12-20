import { motion } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AuthSequencePhase, TelephoneLedState } from '../../hooks/useTelephoneState.ts';
import { AnimatedWaveform } from './AnimatedWaveform.tsx';
import { StatusLED } from './StatusLED.tsx';
import { TelephoneCradle } from './TelephoneCradle.tsx';
import { TelephoneHandset } from './TelephoneHandset.tsx';
import { TelephoneKeypad, type PhysicalKeypadState } from './TelephoneKeypad.tsx';

interface TelephoneShellProps {
  mode: 'login' | 'bootstrap';
  offHook: boolean;
  hovered: boolean;
  authPhase: AuthSequencePhase;
  ledState: TelephoneLedState;
  connectionFailed?: boolean;
  shakeTick: number;
  reducedMotion: boolean;
  transitioningToDashboard?: boolean;
  enteringFromLogout?: boolean;
  keypad: PhysicalKeypadState;
  onHoverChange: (hovered: boolean) => void;
  onToggleOffHook: () => void;
  children: ReactNode;
}

export function TelephoneShell({
  mode,
  offHook,
  hovered,
  authPhase,
  ledState,
  connectionFailed = false,
  shakeTick,
  reducedMotion,
  transitioningToDashboard = false,
  enteringFromLogout = false,
  keypad,
  onHoverChange,
  onToggleOffHook,
  children,
}: TelephoneShellProps) {
  const [spot, setSpot] = useState({ x: 50, y: 20 });
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(1);

  useLayoutEffect(() => {
    function updateZoom() {
      const el = shellRef.current;
      if (!el || mode !== 'login' || window.innerWidth < 768) {
        setZoom(1);
        return;
      }
      setZoom(Math.max(0.62, Math.min(0.95, (window.innerHeight - 120) / (el.offsetHeight + 110))));
    }
    updateZoom();
    window.addEventListener('resize', updateZoom);
    return () => window.removeEventListener('resize', updateZoom);
  }, [mode]);

  useEffect(() => {
    if (reducedMotion || transitioningToDashboard) {
      setSpot({ x: 50, y: 20 });
    }
  }, [reducedMotion, transitioningToDashboard]);

  const hardwareOpacity = transitioningToDashboard ? 0 : 1;
  const hardwareTransition = transitioningToDashboard
    ? reducedMotion
      ? { duration: 0.16, ease: 'easeOut' as const }
      : { duration: 0.35, delay: 0.15, ease: [0.22, 1, 0.36, 1] as const }
    : enteringFromLogout
      ? reducedMotion
        ? { duration: 0.16, ease: 'easeOut' as const }
        : { duration: 0.36, delay: 0.46, ease: [0.16, 1, 0.3, 1] as const }
      : { duration: 0.25, ease: 'easeOut' as const };

  const stageAnimate = transitioningToDashboard
    ? reducedMotion
      ? { opacity: 0 }
      : { opacity: [1, 1, 0] }
    : { opacity: 1 };

  const stageTransition = transitioningToDashboard
    ? reducedMotion
      ? { duration: 0.16, ease: 'easeOut' as const }
      : { duration: 0.92, times: [0, 0.7, 1], ease: 'easeOut' as const }
    : enteringFromLogout
      ? { duration: 0.16, ease: 'easeOut' as const }
      : { duration: 0.2 };

  function handleMouseMove(e: React.MouseEvent<HTMLDivElement>) {
    if (reducedMotion || transitioningToDashboard) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / Math.max(rect.width, 1)) * 100);
    const y = Math.round(((e.clientY - rect.top) / Math.max(rect.height, 1)) * 100);
    setSpot({ x, y });
  }

  return (
    <motion.div
      aria-hidden={transitioningToDashboard ? true : undefined}
      className={`${
        transitioningToDashboard || enteringFromLogout
          ? 'fixed inset-0 z-40 pointer-events-none'
          : 'relative min-h-screen w-full'
      } overflow-x-hidden flex items-center justify-center px-3 py-4 sm:px-6 sm:py-3`}
      animate={stageAnimate}
      transition={stageTransition}
    >
      <AnimatedWaveform
        offHook={offHook}
        authPhase={authPhase}
        reducedMotion={reducedMotion}
        transitioningToDashboard={transitioningToDashboard}
        enteringFromLogout={enteringFromLogout}
      />

      <main
        aria-label="SMDR Insight IP Phone Login"
        className="relative z-10 w-full flex flex-col items-center justify-center"
      >
        <motion.div
          onMouseMove={handleMouseMove}
          ref={shellRef}
          style={{ zoom }}
          className="relative w-full mx-auto max-w-[900px] md:mt-[76px]"
          initial={
            reducedMotion || enteringFromLogout ? false : { opacity: 0, y: 18, scale: 0.985 }
          }
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.48, ease: [0.16, 1, 0.3, 1] }}
        >
          <div className="relative rounded-[22px] p-3 sm:p-4 md:p-5 overflow-visible">
            {/* Dark Graphite Desk Phone Chassis */}
            <motion.div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-[22px] overflow-hidden"
              initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
              animate={{ opacity: hardwareOpacity }}
              transition={hardwareTransition}
              style={{
                background:
                  'linear-gradient(172deg, #30353D 0%, #1D2127 16%, #16191E 70%, #0E1014 100%)',
                boxShadow:
                  '0 32px 64px -18px rgba(15, 23, 42, 0.45), 0 12px 26px -10px rgba(15, 23, 42, 0.30), inset 0 1px 1px rgba(255, 255, 255, 0.14), inset 0 -2px 4px rgba(0, 0, 0, 0.65)',
              }}
            >
              <div
                className="pointer-events-none absolute inset-0 transition-opacity duration-300"
                style={{
                  background: `radial-gradient(520px circle at ${spot.x}% ${spot.y}%, rgba(255,255,255,0.06), transparent 60%)`,
                }}
              />
              <div className="pointer-events-none absolute inset-[2px] rounded-[20px] border border-white/[0.06]" />
            </motion.div>

            {/* Top Bar: Mobile Compact Handset + Desktop Top-Right Status LED */}
            <motion.div
              className="relative z-20 flex items-center justify-between mb-3 md:mb-0 md:block md:h-4"
              initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
              animate={{ opacity: hardwareOpacity }}
              transition={hardwareTransition}
            >
              <div className="w-full mr-3 md:hidden">
                <TelephoneHandset
                  authPhase={authPhase}
                  hovered={hovered}
                  offHook={offHook}
                  shakeTick={shakeTick}
                  reducedMotion={reducedMotion}
                  compact={true}
                  onHoverChange={onHoverChange}
                  onToggleOffHook={onToggleOffHook}
                />
              </div>
              <div className="md:absolute md:top-1.5 md:right-7">
                <StatusLED
                  state={ledState}
                  connectionFailed={connectionFailed}
                  reducedMotion={reducedMotion}
                />
              </div>
            </motion.div>

            {/* Main Hardware Layout: Left Handset/Cradle + Right Touchscreen & Keypad */}
            <div className="relative z-10 flex flex-col md:flex-row items-stretch gap-3 md:pt-1">
              <motion.div
                className="hidden md:block relative w-[164px] lg:w-[176px] shrink-0 -mt-[76px] z-20"
                initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
                animate={{ opacity: hardwareOpacity }}
                transition={hardwareTransition}
              >
                <TelephoneCradle
                  hovered={hovered}
                  offHook={offHook}
                  reducedMotion={reducedMotion}
                >
                  <TelephoneHandset
                    authPhase={authPhase}
                    hovered={hovered}
                    offHook={offHook}
                    shakeTick={shakeTick}
                    reducedMotion={reducedMotion}
                    onHoverChange={onHoverChange}
                    onToggleOffHook={onToggleOffHook}
                  />
                </TelephoneCradle>
              </motion.div>

              <div className="flex-1 min-w-0 flex flex-col gap-3">
                <div className="flex">{children}</div>
                {mode === 'login' && (
                  <motion.div
                    className="hidden md:block"
                    initial={enteringFromLogout && !reducedMotion ? { opacity: 0 } : false}
                    animate={{ opacity: hardwareOpacity }}
                    transition={hardwareTransition}
                  >
                    <TelephoneKeypad
                      muted={keypad.muted}
                      held={keypad.held}
                      speaker={offHook}
                      onDigit={keypad.pressDigit}
                      onKey={keypad.pressKey}
                    />
                  </motion.div>
                )}
              </div>
            </div>
          </div>
        </motion.div>

        <motion.div
          initial={enteringFromLogout ? { opacity: 0 } : false}
          animate={{ opacity: hardwareOpacity }}
          transition={hardwareTransition}
          className="mt-4 flex justify-center select-none"
        >
          <a
            href="https://elmertech.work"
            target="_blank"
            rel="noopener noreferrer"
            className="brand-footer-capsule px-3.5 py-1.5 text-[11px] font-medium tracking-[0.01em] whitespace-nowrap"
          >
            Developed by <span className="font-semibold">elmertech.work</span>
          </a>
        </motion.div>
      </main>
    </motion.div>
  );
}
