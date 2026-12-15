import { useEffect, useId, useRef } from 'react';

interface ReactiveWaveBackdropProps {
  energyRef: React.MutableRefObject<number>;
  offHook: boolean;
  darkMode?: boolean;
  reducedMotion: boolean;
}

const WAVE_COUNT = 14;
const SAMPLE_POINTS = 72;

function buildHarmonicPath(
  phase: number,
  lineIdx: number,
  energy: number,
  offHook: boolean,
  pointerX: number
): string {
  const width = 1440;
  const centerY = 180;
  const normLine = lineIdx / (WAVE_COUNT - 1) - 0.5;
  const baseAmp = (offHook ? 54 : 38) + energy * 34;
  const freq = 0.011 + normLine * 0.0014;
  const phaseOffset = lineIdx * 0.24;

  let d = '';
  for (let i = 0; i <= SAMPLE_POINTS; i++) {
    const t = i / SAMPLE_POINTS;
    const x = t * width;

    // Two organic swells framing left & right of the VoIP phone chassis
    const leftEnvelope = Math.exp(-Math.pow((t - 0.14) / 0.13, 2));
    const rightEnvelope = Math.exp(-Math.pow((t - 0.86) / 0.13, 2));
    const bridgeEnvelope = 0.22 + (leftEnvelope + rightEnvelope) * 1.15;

    const primary = Math.sin(x * freq + phase + phaseOffset + pointerX * 0.7);
    const harmonic = Math.cos(x * freq * 1.85 - phase * 0.7 + lineIdx * 0.16) * 0.36;
    const spreadY = normLine * (20 + (leftEnvelope + rightEnvelope) * 28);
    const y = centerY + spreadY + (primary + harmonic) * baseAmp * bridgeEnvelope * (1 - Math.abs(normLine) * 0.45);

    d += i === 0 ? `M ${x.toFixed(1)} ${y.toFixed(1)}` : ` L ${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return d;
}

export function ReactiveWaveBackdrop({
  energyRef,
  offHook,
  darkMode = false,
  reducedMotion,
}: ReactiveWaveBackdropProps) {
  const gradientId = useId();
  const pathRefs = useRef<Array<SVGPathElement | null>>([]);
  const offHookRef = useRef(offHook);
  const pointerXRef = useRef(0);

  useEffect(() => {
    offHookRef.current = offHook;
  }, [offHook]);

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      pointerXRef.current = (e.clientX / Math.max(window.innerWidth, 1) - 0.5) * 2;
    };
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    return () => window.removeEventListener('pointermove', handlePointerMove);
  }, []);

  useEffect(() => {
    // Draw crisp initial static frame immediately
    for (let idx = 0; idx < WAVE_COUNT; idx++) {
      const el = pathRefs.current[idx];
      if (el) {
        el.setAttribute('d', buildHarmonicPath(0.6, idx, 0.1, offHookRef.current, 0));
      }
    }

    if (reducedMotion) return;

    let rafId = 0;
    let phase = 0.6;
    let smoothedEnergy = 0.08;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      // Decay burst energy smoothly without triggering React re-renders
      energyRef.current = Math.max(0, energyRef.current - dt * 1.45);
      const targetEnergy = Math.min(1, energyRef.current + (offHookRef.current ? 0.28 : 0.04));
      smoothedEnergy += (targetEnergy - smoothedEnergy) * Math.min(1, dt * 8);

      phase += dt * (offHookRef.current ? 1.55 : 0.72 + smoothedEnergy * 1.2);

      for (let idx = 0; idx < WAVE_COUNT; idx++) {
        const el = pathRefs.current[idx];
        if (el) {
          el.setAttribute(
            'd',
            buildHarmonicPath(phase, idx, smoothedEnergy, offHookRef.current, pointerXRef.current)
          );
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [energyRef, reducedMotion]);

  return (
    <div
      className="pointer-events-none fixed inset-0 flex items-center justify-center overflow-hidden"
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 1440 360"
        preserveAspectRatio="none"
        className="w-full min-w-[1100px] h-[340px] sm:h-[420px] opacity-90"
      >
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={darkMode ? '#2dd4bf' : '#14b8a6'} stopOpacity="0.18" />
            <stop offset="18%" stopColor={darkMode ? '#2dd4bf' : '#0d9488'} stopOpacity="0.72" />
            <stop offset="50%" stopColor={darkMode ? '#14b8a6' : '#2dd4bf'} stopOpacity="0.25" />
            <stop offset="82%" stopColor={darkMode ? '#2dd4bf' : '#0d9488'} stopOpacity="0.72" />
            <stop offset="100%" stopColor={darkMode ? '#2dd4bf' : '#14b8a6'} stopOpacity="0.18" />
          </linearGradient>
        </defs>
        {Array.from({ length: WAVE_COUNT }).map((_, idx) => {
          const distFromCenter = Math.abs(idx / (WAVE_COUNT - 1) - 0.5) * 2;
          const opacity = (darkMode ? 0.52 : 0.48) * (1 - distFromCenter * 0.62);
          return (
            <path
              key={idx}
              ref={(node) => {
                pathRefs.current[idx] = node;
              }}
              fill="none"
              stroke={`url(#${gradientId})`}
              strokeWidth={idx % 3 === 0 ? 1.45 : 1.0}
              strokeOpacity={opacity.toFixed(2)}
              strokeLinecap="round"
            />
          );
        })}
      </svg>
    </div>
  );
}

export function SmdrWaveformLogo({ compact = false }: { compact?: boolean }) {
  const gradId = useId();
  // Symmetric 9-bar harmonic waveform emblem matching reference identity
  const bars = [
    { x: 2, h: 10, y: 15 },
    { x: 9, h: 20, y: 10 },
    { x: 16, h: 14, y: 13 },
    { x: 23, h: 32, y: 4 },
    { x: 30, h: 22, y: 9 },
    { x: 37, h: 36, y: 2 },
    { x: 44, h: 18, y: 11 },
    { x: 51, h: 24, y: 8 },
    { x: 58, h: 10, y: 15 },
  ];

  return (
    <div className="inline-flex items-center justify-center gap-3 select-none">
      <svg
        viewBox="0 0 64 40"
        className={compact ? 'w-10 h-6 shrink-0' : 'w-12 h-8 shrink-0'}
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#14b8a6" />
            <stop offset="55%" stopColor="#0d9488" />
            <stop offset="100%" stopColor="#0891b2" />
          </linearGradient>
        </defs>
        {bars.map((b, idx) => (
          <rect
            key={idx}
            x={b.x}
            y={b.y}
            width="4.2"
            height={b.h}
            rx="2.1"
            fill={`url(#${gradId})`}
          />
        ))}
      </svg>
      <span
        className={`font-display font-bold tracking-tight text-[#0b1f33] whitespace-nowrap ${
          compact ? 'text-lg' : 'text-[22px]'
        }`}
      >
        SMDR Insight
      </span>
    </div>
  );
}

interface VoipHandsetAndCordProps {
  offHook: boolean;
  onToggleHook: () => void;
  reducedMotion: boolean;
}

export function VoipHandsetAndCord({
  offHook,
  onToggleHook,
  reducedMotion,
}: VoipHandsetAndCordProps) {
  const handsetBodyGrad = useId();
  const handsetSideGrad = useId();
  const cupShadeGrad = useId();
  const cordRingGrad = useId();

  // Coiled cord loops following a natural J-curve out of the handset base
  const coilLoops = Array.from({ length: 14 }).map((_, i) => {
    const t = i / 13;
    let cx: number;
    let cy: number;
    let angle: number;

    if (t < 0.45) {
      // Descending from handset strain relief
      const u = t / 0.45;
      cx = 56 + Math.sin(u * Math.PI * 0.5) * 6;
      cy = 10 + u * 52;
      angle = -8 + u * 24;
    } else {
      // Sweeping rightwards under the chassis edge
      const u = (t - 0.45) / 0.55;
      cx = 62 + u * 114;
      cy = 62 + Math.sin(u * Math.PI) * 18;
      angle = 20 + u * 68;
    }
    return { cx, cy, angle };
  });

  return (
    <div className="relative flex flex-col items-center select-none">
      {/* Recessed Cradle Wells & Hookswitch Plunger */}
      <div className="relative w-[156px] h-[402px] flex flex-col justify-between py-6 items-center">
        {/* Top Cradle Pocket */}
        <div className="voip-cradle-pocket relative w-[124px] h-[72px] rounded-[20px] flex items-center justify-center">
          {/* Physical Hookswitch Plunger */}
          <div
            className={`w-8 rounded-full border border-white/10 transition-transform duration-200 ${
              offHook
                ? 'h-4 -translate-y-1.5 bg-gradient-to-b from-teal-400/80 to-teal-700 shadow-[0_0_12px_rgba(45,212,191,0.5)]'
                : 'h-2.5 translate-y-0 bg-gradient-to-b from-[#2f333a] to-[#15171b]'
            }`}
          />
        </div>

        {/* Center Recessed Channel */}
        <div className="w-[74px] flex-1 my-2 rounded-[22px] bg-[#131519]/90 shadow-[inset_0_3px_10px_rgba(0,0,0,0.85)] border border-white/[0.04]" />

        {/* Bottom Cradle Pocket */}
        <div className="voip-cradle-pocket w-[124px] h-[72px] rounded-[20px]" />

        {/* Interactive Sculpted Matte-Black Handset */}
        <button
          type="button"
          onClick={onToggleHook}
          aria-pressed={offHook}
          aria-label={offHook ? 'Place handset back on cradle' : 'Lift handset to activate dial tone'}
          title={offHook ? 'Place handset on cradle' : 'Lift handset (activates live dial tone)'}
          className={`group absolute inset-x-0 top-1 flex flex-col items-center cursor-pointer rounded-[32px] focus-visible:outline-2 focus-visible:outline-teal-400 focus-visible:outline-offset-4 ${
            reducedMotion ? '' : 'transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]'
          } ${
            offHook
              ? '-translate-y-4 -translate-x-2 -rotate-[4.5deg] scale-[1.03]'
              : 'hover:-translate-y-1'
          }`}
        >
          <svg
            viewBox="0 0 156 392"
            className={`w-[148px] h-[386px] ${
              offHook
                ? 'drop-shadow-[12px_26px_24px_rgba(0,0,0,0.78)]'
                : 'drop-shadow-[4px_12px_14px_rgba(0,0,0,0.72)]'
            }`}
          >
            <defs>
              <linearGradient id={handsetBodyGrad} x1="12%" y1="6%" x2="88%" y2="94%">
                <stop offset="0%" stopColor="#3e434c" />
                <stop offset="28%" stopColor="#26292f" />
                <stop offset="68%" stopColor="#181a1f" />
                <stop offset="100%" stopColor="#0f1115" />
              </linearGradient>
              <linearGradient id={handsetSideGrad} x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#525864" stopOpacity="0.65" />
                <stop offset="35%" stopColor="#2c3037" stopOpacity="0.15" />
                <stop offset="100%" stopColor="#0a0b0e" stopOpacity="0.85" />
              </linearGradient>
              <radialGradient id={cupShadeGrad} cx="45%" cy="35%" r="65%">
                <stop offset="0%" stopColor="#434852" stopOpacity="0.55" />
                <stop offset="70%" stopColor="#1c1f24" stopOpacity="0.1" />
                <stop offset="100%" stopColor="#0b0d10" stopOpacity="0.6" />
              </radialGradient>
            </defs>

            {/* Sculptural Handset Silhouette (Earpiece Cup -> Tapered Grip -> Mouthpiece Cup) */}
            <path
              d="
                M 78 14
                C 108 14, 126 34, 126 68
                C 126 98, 114 114, 108 136
                C 102 162, 102 228, 108 254
                C 114 276, 126 292, 126 322
                C 126 356, 108 374, 78 374
                C 48 374, 30 356, 30 322
                C 30 292, 42 276, 48 254
                C 54 228, 54 162, 48 136
                C 42 114, 30 98, 30 68
                C 30 34, 48 14, 78 14
                Z
              "
              fill={`url(#${handsetBodyGrad})`}
              stroke="rgba(255,255,255,0.16)"
              strokeWidth="1.2"
            />

            {/* Soft Matte Ridge Specular Highlight */}
            <path
              d="
                M 78 20
                C 102 20, 117 38, 117 68
                C 117 95, 106 112, 101 135
                C 95 162, 95 228, 101 255
                C 106 278, 117 295, 117 322
                C 117 350, 102 368, 78 368
                C 54 368, 39 350, 39 322
                C 39 295, 50 278, 55 255
                C 61 228, 61 162, 55 135
                C 50 112, 39 95, 39 68
                C 39 38, 54 20, 78 20
                Z
              "
              fill={`url(#${handsetSideGrad})`}
            />

            {/* Earpiece & Mouthpiece Dome Shading */}
            <ellipse cx="78" cy="68" rx="38" ry="44" fill={`url(#${cupShadeGrad})`} />
            <ellipse cx="78" cy="322" rx="38" ry="44" fill={`url(#${cupShadeGrad})`} />

            {/* Subtle Left Specular Edge Glint */}
            <path
              d="M 46 42 C 37 64, 39 92, 50 124 C 58 156, 58 232, 50 264 C 39 296, 37 324, 46 346"
              fill="none"
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1.6"
              strokeLinecap="round"
            />

            {/* Subtle Micro Acoustic Dots on Back Crest (Tactile Hardware Detail) */}
            <g fill="rgba(255,255,255,0.10)">
              <circle cx="72" cy="54" r="1.1" />
              <circle cx="78" cy="54" r="1.1" />
              <circle cx="84" cy="54" r="1.1" />
              <circle cx="75" cy="60" r="1.1" />
              <circle cx="81" cy="60" r="1.1" />
            </g>

            {/* Molded Strain-Relief Cord Boot */}
            <rect
              x="67"
              y="371"
              width="22"
              height="19"
              rx="5"
              fill="#14161a"
              stroke="rgba(255,255,255,0.14)"
              strokeWidth="1"
            />
            <line x1="71" y1="378" x2="85" y2="378" stroke="rgba(255,255,255,0.18)" strokeWidth="1.4" strokeLinecap="round" />
            <line x1="71" y1="383" x2="85" y2="383" stroke="rgba(255,255,255,0.15)" strokeWidth="1.4" strokeLinecap="round" />
          </svg>

          {/* Subtle Hover Pill Hint */}
          <span
            className={`pointer-events-none absolute bottom-12 px-2.5 py-1 rounded-md text-[10px] font-medium tracking-wide bg-black/75 text-slate-100 border border-white/15 backdrop-blur-xs transition-opacity duration-150 ${
              offHook ? 'opacity-95 text-teal-300 border-teal-400/35' : 'opacity-0 group-hover:opacity-95'
            }`}
          >
            {offHook ? 'Off-hook · Place down' : 'Lift handset'}
          </span>
        </button>
      </div>

      {/* 3D Coiled Handset Cord Extending Beneath Lower-Left Edge */}
      <svg
        viewBox="0 0 210 98"
        aria-hidden="true"
        className={`pointer-events-none -mt-5 ml-10 w-[210px] h-[98px] overflow-visible drop-shadow-[0_12px_14px_rgba(15,23,42,0.34)] ${
          reducedMotion ? '' : 'transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]'
        } ${offHook ? '-translate-y-3 -rotate-[3deg]' : ''}`}
      >
        <defs>
          <linearGradient id={cordRingGrad} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#525864" />
            <stop offset="45%" stopColor="#1e2228" />
            <stop offset="100%" stopColor="#0a0c0f" />
          </linearGradient>
        </defs>
        {coilLoops.map((loop, idx) => (
          <g key={idx} transform={`translate(${loop.cx}, ${loop.cy}) rotate(${loop.angle})`}>
            <ellipse
              cx="0"
              cy="0"
              rx="14.5"
              ry="6.6"
              fill="none"
              stroke={`url(#${cordRingGrad})`}
              strokeWidth="6.2"
            />
            <path
              d="M -11 -2.5 A 13 5.4 0 0 1 11 -2.5"
              fill="none"
              stroke="rgba(255,255,255,0.28)"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </g>
        ))}
      </svg>
    </div>
  );
}
