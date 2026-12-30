import { motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';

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

export function computeClipInset(
  rect: ScreenRectSnapshot,
  vw: number,
  vh: number,
  radiusPx: number
): string {
  const top = Math.max(0, Math.round(rect.top));
  const left = Math.max(0, Math.round(rect.left));
  const right = Math.max(0, Math.round(vw - (rect.left + rect.width)));
  const bottom = Math.max(0, Math.round(vh - (rect.top + rect.height)));
  return `inset(${top}px ${right}px ${bottom}px ${left}px round ${radiusPx}px)`;
}

function computeMorphTransform(rect: ScreenRectSnapshot, vw: number, vh: number) {
  const safeW = Math.max(vw, 1);
  const safeH = Math.max(vh, 1);
  const sx = Math.min(1, Math.max(0.05, rect.width / safeW));
  const sy = Math.min(1, Math.max(0.05, rect.height / safeH));
  const minScale = Math.min(sx, sy);
  return {
    tx: rect.left,
    ty: rect.top,
    sx,
    sy,
    scaledRadius: Math.round(18 / minScale),
  };
}

export function LoginDashboardTransition({
  direction,
  originRect,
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

  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    const maxWaitMs = reducedMotion ? 240 : direction === 'entering-dashboard' ? 980 : 860;
    const timer = setTimeout(() => {
      onCompleteRef.current();
    }, maxWaitMs);
    return () => clearTimeout(timer);
  }, [direction, reducedMotion]);

  if (reducedMotion) {
    return (
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-50">
        {direction === 'entering-dashboard' ? (
          <motion.div
            className="fixed inset-0 glass-canvas"
            initial={{ opacity: 0 }}
            animate={{ opacity: [0, 0.88, 0] }}
            transition={{ duration: 0.18, times: [0, 0.4, 1], ease: 'easeOut' }}
          />
        ) : (
          <motion.div
            className="fixed inset-0 glass-canvas"
            initial={{ opacity: 1 }}
            animate={{ opacity: 0 }}
            transition={{ duration: 0.16, ease: 'easeOut' }}
          />
        )}
      </div>
    );
  }

  const effectiveRect =
    originRect && originRect.width > 80 && originRect.height > 80
      ? originRect
      : getCenteredFallbackRect(viewport.vw, viewport.vh);

  const morph = computeMorphTransform(effectiveRect, viewport.vw, viewport.vh);
  const smallTransform = `translate3d(${morph.tx}px, ${morph.ty}px, 0) scale(${morph.sx}, ${morph.sy})`;
  const fullTransform = 'translate3d(0px, 0px, 0) scale(1, 1)';

  if (direction === 'entering-dashboard') {
    if (!originRect) {
      return (
        <motion.div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-50 glass-canvas"
          initial={{ opacity: 0 }}
          animate={{ opacity: [0, 0.95, 0] }}
          transition={{ duration: 0.45, delay: 0.25, times: [0, 0.45, 1], ease: 'easeOut' }}
        />
      );
    }

    return (
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-50 overflow-hidden">
        <motion.div
          className="fixed top-0 left-0 w-screen h-[100dvh] origin-top-left glass-canvas border border-[var(--accent-soft-border)] will-change-transform"
          initial={{
            transform: smallTransform,
            borderRadius: morph.scaledRadius,
            opacity: 0,
            boxShadow: '0 0 42px color-mix(in srgb, var(--accent-bright, #40e5cf) 24%, transparent)',
          }}
          animate={{
            transform: [smallTransform, smallTransform, fullTransform, fullTransform],
            borderRadius: [morph.scaledRadius, morph.scaledRadius, 0, 0],
            opacity: [0, 1, 1, 0],
            boxShadow: [
              '0 0 42px color-mix(in srgb, var(--accent-bright, #40e5cf) 26%, transparent)',
              '0 0 36px color-mix(in srgb, var(--accent-bright, #40e5cf) 18%, transparent)',
              '0 0 0px color-mix(in srgb, var(--accent-bright, #40e5cf) 0%, transparent)',
              '0 0 0px color-mix(in srgb, var(--accent-bright, #40e5cf) 0%, transparent)',
            ],
          }}
          transition={{ duration: 0.96, times: [0, 0.3, 0.72, 1], ease: [0.22, 1, 0.36, 1] }}
        >
          <div className="absolute inset-0 bg-gradient-to-br from-white/55 via-white/15 to-transparent dark:from-[#1b0f17]/70 dark:via-[#12090f]/45 dark:to-transparent" />
        </motion.div>
      </div>
    );
  }

  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-50 overflow-hidden">
      <motion.div
        className="fixed top-0 left-0 w-screen h-[100dvh] origin-top-left glass-canvas border border-white/15 will-change-transform"
        initial={{ transform: fullTransform, borderRadius: 0, opacity: 0.92 }}
        animate={{
          transform: [fullTransform, fullTransform, smallTransform, smallTransform],
          borderRadius: [0, 0, morph.scaledRadius, morph.scaledRadius],
          opacity: [0.92, 0.98, 0.95, 0],
        }}
        transition={{ duration: 0.84, times: [0, 0.16, 0.72, 1], ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="absolute inset-0 bg-gradient-to-br from-white/50 via-white/15 to-transparent dark:from-[#1b0f17]/75 dark:via-[#12090f]/45 dark:to-transparent" />
      </motion.div>
    </div>
  );
}
