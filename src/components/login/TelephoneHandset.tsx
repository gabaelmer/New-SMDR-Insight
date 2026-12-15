import { motion } from 'motion/react';
import { useId, useRef, useState } from 'react';
import type { HandsetMotionOffset } from './TelephoneCord.tsx';

interface TelephoneHandsetProps {
  offHook: boolean;
  onToggleHook: () => void;
  onDragMotion?: (offset: HandsetMotionOffset) => void;
  onResetOffset?: () => void;
  offsetRef: React.MutableRefObject<HandsetMotionOffset>;
  reducedMotion: boolean;
}

export function TelephoneHandset({
  offHook,
  onToggleHook,
  onDragMotion,
  offsetRef,
  reducedMotion,
}: TelephoneHandsetProps) {
  const bodyGrad = useId();
  const bevelGrad = useId();
  const cupShadeGrad = useId();
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDistanceRef = useRef(0);

  const restPose = offHook
    ? { x: -10, y: -18, rotate: -4.8, scale: 1.03 }
    : hovered
      ? { x: 0, y: -4, rotate: -2.8, scale: 1.01 }
      : { x: 0, y: 0, rotate: 0, scale: 1 };

  const transition = reducedMotion
    ? { duration: 0.01 }
    : offHook
      ? { type: 'spring' as const, stiffness: 260, damping: 22, mass: 0.9 }
      : { type: 'spring' as const, stiffness: 220, damping: 24, mass: 1.0 };

  function handleButtonClick() {
    if (dragDistanceRef.current > 6) {
      dragDistanceRef.current = 0;
      return;
    }
    onToggleHook();
  }

  return (
    <motion.div
      drag={!reducedMotion}
      dragConstraints={{ left: -46, right: 14, top: -46, bottom: 26 }}
      dragElastic={0.14}
      dragMomentum={false}
      dragSnapToOrigin={false}
      animate={restPose}
      transition={transition}
      onDragStart={() => {
        setDragging(true);
        dragDistanceRef.current = 0;
      }}
      onDrag={(_e, info) => {
        dragDistanceRef.current = Math.hypot(info.offset.x, info.offset.y);
      }}
      onDragEnd={() => {
        setDragging(false);
      }}
      onUpdate={(latest) => {
        const next: HandsetMotionOffset = {
          x: typeof latest.x === 'number' ? latest.x : 0,
          y: typeof latest.y === 'number' ? latest.y : 0,
          rotate: typeof latest.rotate === 'number' ? latest.rotate : 0,
        };
        offsetRef.current = next;
        onDragMotion?.(next);
      }}
      onHoverStart={() => setHovered(true)}
      onHoverEnd={() => setHovered(false)}
      className="relative z-20 flex flex-col items-center touch-none"
    >
      <button
        type="button"
        onClick={handleButtonClick}
        aria-pressed={offHook}
        aria-label={offHook ? 'Place handset back on cradle' : 'Lift handset'}
        title={offHook ? 'Place handset on cradle' : 'Lift handset'}
        className={`group relative flex flex-col items-center rounded-[36px] cursor-grab active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-teal-400 focus-visible:outline-offset-4 ${
          dragging ? 'cursor-grabbing' : ''
        }`}
      >
        <svg
          viewBox="0 0 164 396"
          className={`w-[156px] h-[388px] transition-[filter] duration-300 ${
            offHook || dragging
              ? 'drop-shadow-[14px_28px_24px_rgba(0,0,0,0.82)]'
              : hovered
                ? 'drop-shadow-[8px_18px_18px_rgba(0,0,0,0.76)]'
                : 'drop-shadow-[4px_12px_14px_rgba(0,0,0,0.72)]'
          }`}
        >
          <defs>
            <linearGradient id={bodyGrad} x1="14%" y1="6%" x2="88%" y2="94%">
              <stop offset="0%" stopColor="#3B4048" />
              <stop offset="28%" stopColor="#262A30" />
              <stop offset="68%" stopColor="#181B20" />
              <stop offset="100%" stopColor="#0E1014" />
            </linearGradient>
            <linearGradient id={bevelGrad} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#585F6B" stopOpacity="0.6" />
              <stop offset="32%" stopColor="#292D33" stopOpacity="0.16" />
              <stop offset="100%" stopColor="#08090B" stopOpacity="0.88" />
            </linearGradient>
            <radialGradient id={cupShadeGrad} cx="44%" cy="34%" r="65%">
              <stop offset="0%" stopColor="#464C56" stopOpacity="0.52" />
              <stop offset="70%" stopColor="#1B1E23" stopOpacity="0.1" />
              <stop offset="100%" stopColor="#090B0E" stopOpacity="0.62" />
            </radialGradient>
          </defs>

          {/* Outer Sculpted Handset Silhouette */}
          <path
            d="
              M 82 14
              C 112 14, 130 34, 130 68
              C 130 98, 118 114, 112 136
              C 106 162, 106 228, 112 254
              C 118 276, 130 292, 130 322
              C 130 356, 112 374, 82 374
              C 52 374, 34 356, 34 322
              C 34 292, 46 276, 52 254
              C 58 228, 58 162, 52 136
              C 46 114, 34 98, 34 68
              C 34 34, 52 14, 82 14
              Z
            "
            fill={`url(#${bodyGrad})`}
            stroke="rgba(255,255,255,0.16)"
            strokeWidth="1.2"
          />

          {/* Matte Contoured Ridge Highlight */}
          <path
            d="
              M 82 20
              C 106 20, 121 38, 121 68
              C 121 95, 110 112, 105 135
              C 99 162, 99 228, 105 255
              C 110 278, 121 295, 121 322
              C 121 350, 106 368, 82 368
              C 58 368, 43 350, 43 322
              C 43 295, 54 278, 59 255
              C 65 228, 65 162, 59 135
              C 54 112, 43 95, 43 68
              C 43 38, 58 20, 82 20
              Z
            "
            fill={`url(#${bevelGrad})`}
          />

          {/* Earpiece & Mouthpiece Acoustic Cups */}
          <ellipse cx="82" cy="68" rx="38" ry="44" fill={`url(#${cupShadeGrad})`} />
          <ellipse cx="82" cy="322" rx="38" ry="44" fill={`url(#${cupShadeGrad})`} />

          {/* Precision Top-Left Specular Edge Glint */}
          <path
            d="M 50 42 C 41 64, 43 92, 54 124 C 62 156, 62 232, 54 264 C 43 296, 41 324, 50 346"
            fill="none"
            stroke="rgba(255,255,255,0.22)"
            strokeWidth="1.5"
            strokeLinecap="round"
          />

          {/* Tactile Earpiece Acoustic Micro-Perforations */}
          <g fill="rgba(255,255,255,0.11)">
            <circle cx="76" cy="54" r="1.1" />
            <circle cx="82" cy="54" r="1.1" />
            <circle cx="88" cy="54" r="1.1" />
            <circle cx="79" cy="60" r="1.1" />
            <circle cx="85" cy="60" r="1.1" />
          </g>

          {/* Molded Strain-Relief Cord Boot */}
          <rect
            x="71"
            y="371"
            width="22"
            height="19"
            rx="5"
            fill="#14161A"
            stroke="rgba(255,255,255,0.14)"
            strokeWidth="1"
          />
          <line x1="75" y1="378" x2="89" y2="378" stroke="rgba(255,255,255,0.2)" strokeWidth="1.4" strokeLinecap="round" />
          <line x1="75" y1="383" x2="89" y2="383" stroke="rgba(255,255,255,0.16)" strokeWidth="1.4" strokeLinecap="round" />
        </svg>

        {/* Subtle Hardware Hint Tooltip */}
        <span
          className={`pointer-events-none absolute bottom-11 px-2.5 py-1 rounded-md text-[11px] font-medium tracking-wide bg-[#111318]/90 border shadow-lg backdrop-blur-xs transition-opacity duration-150 whitespace-nowrap ${
            offHook
              ? 'opacity-95 text-teal-300 border-teal-400/35'
              : 'opacity-0 group-hover:opacity-95 group-focus-visible:opacity-95 text-slate-100 border-white/15'
          }`}
        >
          {offHook ? 'Place handset down' : 'Lift handset'}
        </span>
      </button>
    </motion.div>
  );
}
