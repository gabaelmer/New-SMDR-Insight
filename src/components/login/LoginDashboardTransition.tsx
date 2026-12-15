import { motion } from 'motion/react';
import { useEffect, useState } from 'react';

export interface ScreenRectSnapshot {
  top: number;
  left: number;
  width: number;
  height: number;
}

export type AuthTransitionDirection = 'entering-dashboard' | 'leaving-dashboard';

interface LoginDashboardTransitionProps {
  direction: AuthTransitionDirection;
  originRect: ScreenRectSnapshot | null;
  darkMode: boolean;
  reducedMotion: boolean;
  onComplete: () => void;
}

export function getCenteredFallbackRect(vw: number, vh: number): ScreenRectSnapshot {
  const width = Math.min(620, Math.max(300, vw - 48));
  const height = Math.min(480, Math.max(340, vh - 96));
  return {
    top: Math.max(24, (vh - height) / 2),
    left: Math.max(24, (vw - width) / 2),
    width,
    height,
  };
}

export function computeClipInset(rect: ScreenRectSnapshot, vw: number, vh: number, radiusPx: number): string {
  const top = Math.max(0, Math.round(rect.top));
  const left = Math.max(0, Math.round(rect.left));
  const right = Math.max(0, Math.round(vw - (rect.left + rect.width)));
  const bottom = Math.max(0, Math.round(vh - (rect.top + rect.height)));
  return `inset(${top}px ${right}px ${bottom}px ${left}px round ${radiusPx}px)`;
}

export function LoginDashboardTransition({
  direction,
  originRect,
  darkMode,
  reducedMotion,
  onComplete,
}: LoginDashboardTransitionProps) {
  const [viewport, setViewport] = useState(() => ({
    vw: typeof window !== 'undefined' ? window.innerWidth : 1280,
    vh: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  useEffect(() => {
    const onResize = () => {
      setViewport({ vw: window.innerWidth, vh: window.innerHeight });
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Watchdog failsafe ensures animation errors or tab throttling never block dashboard or login access
  useEffect(() => {
    const maxWaitMs = reducedMotion ? 280 : direction === 'entering-dashboard' ? 1050 : 820;
    const timer = setTimeout(() => {
      onComplete();
    }, maxWaitMs);
    return () => clearTimeout(timer);
  }, [direction, reducedMotion, onComplete]);

  const effectiveRect =
    originRect && originRect.width > 80 && originRect.height > 80
      ? originRect
      : getCenteredFallbackRect(viewport.vw, viewport.vh);

  const clippedShape = computeClipInset(effectiveRect, viewport.vw, viewport.vh, 24);
  const fullViewportShape = 'inset(0px 0px 0px 0px round 0px)';

  if (reducedMotion) {
    return (
      <motion.div
        aria-hidden="true"
        initial={{ opacity: direction === 'entering-dashboard' ? 0.92 : 1 }}
        animate={{ opacity: 0 }}
        transition={{ duration: 0.22, ease: 'easeOut' }}
        className={`fixed inset-0 z-50 pointer-events-none ${
          darkMode ? 'bg-[#0B1120]' : 'bg-[#EDF3F7]'
        }`}
      />
    );
  }

  if (direction === 'entering-dashboard') {
    return (
      <div aria-hidden="true" className="fixed inset-0 z-40 pointer-events-none overflow-hidden">
        {/* Expanding Touchscreen Surface Morphing from Screen Rect to Full Viewport */}
        <motion.div
          initial={{
            clipPath: clippedShape,
            opacity: 0,
          }}
          animate={{
            clipPath: [
              clippedShape,
              clippedShape,
              clippedShape,
              fullViewportShape,
              fullViewportShape,
            ],
            opacity: [0, 0, 1, 1, 0],
          }}
          transition={{
            duration: 1.0,
            times: [0, 0.16, 0.24, 0.76, 1],
            ease: [0.22, 1, 0.36, 1],
          }}
          className={`absolute inset-0 ${
            darkMode
              ? 'bg-gradient-to-b from-[#0F172A] via-[#0B1120] to-[#080E1C]'
              : 'bg-gradient-to-b from-[#FFFFFF] via-[#F4F8FB] to-[#EEF4F8]'
          }`}
        >
          {/* Subtle Teal Illumination Pulse Across Expanding Surface */}
          <motion.div
            initial={{ opacity: 0.6 }}
            animate={{ opacity: 0 }}
            transition={{ duration: 0.68, delay: 0.2, ease: 'easeOut' }}
            className="absolute inset-0 bg-[radial-gradient(circle_at_50%_40%,rgba(20,184,166,0.22),transparent_68%)]"
          />
        </motion.div>
      </div>
    );
  }

  // Complementary reverse transition upon intentional logout (sensitive dashboard content already cleared)
  return (
    <div aria-hidden="true" className="fixed inset-0 z-40 pointer-events-none overflow-hidden">
      <motion.div
        initial={{
          clipPath: fullViewportShape,
          opacity: 1,
        }}
        animate={{
          clipPath: [fullViewportShape, clippedShape, clippedShape],
          opacity: [1, 0.94, 0],
        }}
        transition={{
          duration: 0.76,
          times: [0, 0.68, 1],
          ease: [0.22, 1, 0.36, 1],
        }}
        className={`absolute inset-0 ${
          darkMode
            ? 'bg-gradient-to-b from-[#0B1120] via-[#0F172A] to-[#0B1120]'
            : 'bg-gradient-to-b from-[#EDF3F7] via-[#F8FAFC] to-[#EDF3F7]'
        }`}
      />
    </div>
  );
}
