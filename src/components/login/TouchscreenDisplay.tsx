import { motion } from 'motion/react';
import type { ReactNode, RefObject } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';
import { AnimatedLogo } from './AnimatedLogo.tsx';
import { DigitalClock } from './DigitalClock.tsx';
import { DisplaySleepScreen } from './DisplaySleepScreen.tsx';

interface TouchscreenDisplayProps {
  darkScreen: boolean;
  offHook: boolean;
  authPhase: AuthSequencePhase;
  isSleeping: boolean;
  onWake: () => void;
  reducedMotion: boolean;
  hideLogo?: boolean;
  screenSurfaceRef?: RefObject<HTMLDivElement | null>;
  transitioningToDashboard?: boolean;
  children: ReactNode;
}

export function TouchscreenDisplay({
  darkScreen,
  offHook,
  authPhase,
  isSleeping,
  onWake,
  reducedMotion,
  hideLogo = false,
  screenSurfaceRef,
  transitioningToDashboard = false,
  children,
}: TouchscreenDisplayProps) {
  const isAuthSuccess = authPhase === 'success';

  return (
    <motion.div
      animate={{ opacity: transitioningToDashboard ? 0 : 1 }}
      transition={
        reducedMotion
          ? { duration: 0.12 }
          : { duration: 0.16, delay: transitioningToDashboard ? 0.19 : 0, ease: 'easeOut' }
      }
      className={`voip-screen-bezel relative rounded-[26px] p-[2px] transition-shadow duration-300 ${
        isAuthSuccess
          ? 'ring-2 ring-teal-400/75 shadow-[0_0_36px_rgba(20,184,166,0.45)]'
          : ''
      }`}
    >
      <div
        ref={screenSurfaceRef}
        className={`relative rounded-[24px] overflow-hidden transition-colors duration-250 select-text ${
          darkScreen
            ? 'voip-screen-surface-dark text-slate-100'
            : 'voip-screen-surface text-[#102033]'
        }`}
      >
        {/* Subtle Glass Specular Sheen */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[linear-gradient(135deg,rgba(255,255,255,0.22)_0%,rgba(255,255,255,0)_36%,rgba(255,255,255,0.03)_100%)]"
        />

        {/* Subtle Teal Success Aura Inside Screen */}
        {isAuthSuccess && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_100%,rgba(20,184,166,0.16),transparent_65%)]"
          />
        )}

        <div className="relative z-10 px-5 py-5 sm:px-8 sm:py-7">
          {isSleeping ? (
            <DisplaySleepScreen
              darkScreen={darkScreen}
              offHook={offHook}
              authPhase={authPhase}
              reducedMotion={reducedMotion}
              onWake={onWake}
            />
          ) : (
            <>
              {!hideLogo && (
                <div
                  className={`flex flex-wrap items-start justify-between gap-x-4 gap-y-2 pb-4 mb-5 border-b ${
                    darkScreen ? 'border-slate-800/85' : 'border-slate-200/80'
                  }`}
                >
                  <div className="pt-0.5">
                    <AnimatedLogo
                      offHook={offHook}
                      authPhase={authPhase}
                      darkScreen={darkScreen}
                      compact={true}
                      reducedMotion={reducedMotion}
                    />
                  </div>
                  <DigitalClock darkScreen={darkScreen} reducedMotion={reducedMotion} />
                </div>
              )}
              {children}
            </>
          )}
        </div>
      </div>
    </motion.div>
  );
}
