import type { ReactNode } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';
import { AnimatedLogo } from './AnimatedLogo.tsx';
import { DisplaySleepScreen } from './DisplaySleepScreen.tsx';

interface TouchscreenDisplayProps {
  darkScreen: boolean;
  offHook: boolean;
  authPhase: AuthSequencePhase;
  isSleeping: boolean;
  onWake: () => void;
  reducedMotion: boolean;
  hideLogo?: boolean;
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
  children,
}: TouchscreenDisplayProps) {
  return (
    <div className="voip-screen-bezel relative rounded-[26px] p-[2px]">
      <div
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

        <div className="relative z-10 px-5 py-6 sm:px-9 sm:py-8">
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
                <div className="flex flex-col items-center text-center mb-6">
                  <AnimatedLogo
                    offHook={offHook}
                    authPhase={authPhase}
                    darkScreen={darkScreen}
                    reducedMotion={reducedMotion}
                  />
                </div>
              )}
              {children}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
