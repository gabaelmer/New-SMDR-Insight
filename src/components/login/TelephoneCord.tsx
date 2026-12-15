import { useEffect, useId, useRef } from 'react';

export interface HandsetMotionOffset {
  x: number;
  y: number;
  rotate: number;
}

interface TelephoneCordProps {
  offsetRef: React.MutableRefObject<HandsetMotionOffset>;
  offHook: boolean;
  reducedMotion: boolean;
}

const COIL_COUNT = 16;

function cubicPoint(
  t: number,
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  p3: [number, number]
): [number, number] {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return [
    uuu * p0[0] + 3 * uu * t * p1[0] + 3 * u * tt * p2[0] + ttt * p3[0],
    uuu * p0[1] + 3 * uu * t * p1[1] + 3 * u * tt * p2[1] + ttt * p3[1],
  ];
}

function cubicTangent(
  t: number,
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  p3: [number, number]
): [number, number] {
  const u = 1 - t;
  const dx =
    3 * u * u * (p1[0] - p0[0]) +
    6 * u * t * (p2[0] - p1[0]) +
    3 * t * t * (p3[0] - p2[0]);
  const dy =
    3 * u * u * (p1[1] - p0[1]) +
    6 * u * t * (p2[1] - p1[1]) +
    3 * t * t * (p3[1] - p2[1]);
  return [dx, dy];
}

export function TelephoneCord({ offsetRef, offHook, reducedMotion }: TelephoneCordProps) {
  const gradId = useId();
  const shadowGradId = useId();
  const corePathRef = useRef<SVGPathElement | null>(null);
  const coilRefs = useRef<Array<SVGGElement | null>>([]);
  const offHookRef = useRef(offHook);

  useEffect(() => {
    offHookRef.current = offHook;
  }, [offHook]);

  useEffect(() => {
    let sagX = 0;
    let sagY = 0;
    let velX = 0;
    let velY = 0;
    let lastTime = performance.now();
    let rafId = 0;

    const renderGeometry = (sx: number, sy: number) => {
      const off = offsetRef.current;
      const rad = (off.rotate * Math.PI) / 180;
      // Handset boot tip relative to handset center (82, 198) -> boot at (82, 384)
      const startX = 82 + off.x - 186 * Math.sin(rad);
      const startY = 384 + off.y + 186 * (Math.cos(rad) - 1);

      // Fixed chassis jack entry under lower bezel
      const endX = 186;
      const endY = 426;

      // Natural J-curve control points with spring-lagged sag
      const p0: [number, number] = [startX, startY];
      const p1: [number, number] = [startX - 4 + sx * 0.65, startY + 66 + sy * 0.75];
      const p2: [number, number] = [104 + sx * 0.45, 456 + sy * 0.45];
      const p3: [number, number] = [endX, endY];

      if (corePathRef.current) {
        corePathRef.current.setAttribute(
          'd',
          `M ${p0[0].toFixed(1)} ${p0[1].toFixed(1)} C ${p1[0].toFixed(1)} ${p1[1].toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}, ${p3[0].toFixed(1)} ${p3[1].toFixed(1)}`
        );
      }

      for (let i = 0; i < COIL_COUNT; i++) {
        const g = coilRefs.current[i];
        if (!g) continue;
        const t = 0.05 + (i / (COIL_COUNT - 1)) * 0.88;
        const [cx, cy] = cubicPoint(t, p0, p1, p2, p3);
        const [tx, ty] = cubicTangent(t, p0, p1, p2, p3);
        const angle = (Math.atan2(ty, tx) * 180) / Math.PI;
        g.setAttribute('transform', `translate(${cx.toFixed(1)}, ${cy.toFixed(1)}) rotate(${angle.toFixed(1)})`);
      }
    };

    // Draw initial crisp frame immediately
    renderGeometry(0, 0);
    if (reducedMotion) return;

    const tick = (now: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }

      const dt = Math.min((now - lastTime) / 1000, 0.04);
      lastTime = now;
      const off = offsetRef.current;

      const targetSagX = off.x * 0.55 + (offHookRef.current ? -6 : 0);
      const targetSagY = off.y * 0.45 + (offHookRef.current ? 4 : 0);

      const stiffness = 135;
      const damping = 13.5;

      const ax = (targetSagX - sagX) * stiffness - velX * damping;
      const ay = (targetSagY - sagY) * stiffness - velY * damping;

      velX += ax * dt;
      velY += ay * dt;
      sagX += velX * dt;
      sagY += velY * dt;

      renderGeometry(sagX, sagY);
      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (!rafId && !document.hidden) {
        lastTime = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        startLoop();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    startLoop();

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [offsetRef, reducedMotion]);

  return (
    <svg
      viewBox="0 0 210 475"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 w-[210px] h-[475px] overflow-visible drop-shadow-[0_14px_16px_rgba(15,23,42,0.34)]"
    >
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#4F5560" />
          <stop offset="48%" stopColor="#1D2026" />
          <stop offset="100%" stopColor="#0C0E12" />
        </linearGradient>
        <linearGradient id={shadowGradId} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#171A1F" />
          <stop offset="100%" stopColor="#090B0E" />
        </linearGradient>
      </defs>

      {/* Fixed Chassis Cord Entry Grommet */}
      <g transform="translate(182, 420)">
        <rect
          x="-6"
          y="-4"
          width="16"
          height="14"
          rx="4"
          fill="#111317"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="1"
        />
        <circle cx="2" cy="3" r="3" fill="#07080A" />
      </g>

      {/* Continuous Inner Cord Spine */}
      <path
        ref={corePathRef}
        fill="none"
        stroke={`url(#${shadowGradId})`}
        strokeWidth="6.5"
        strokeLinecap="round"
        opacity="0.92"
      />

      {/* 3D Helical Coiled Segments */}
      {Array.from({ length: COIL_COUNT }).map((_, idx) => (
        <g
          key={idx}
          ref={(node) => {
            coilRefs.current[idx] = node;
          }}
        >
          {/* Back arc shadow */}
          <ellipse
            cx="0"
            cy="1.5"
            rx="5.6"
            ry="13.2"
            fill="none"
            stroke="#07080B"
            strokeWidth="5.4"
            opacity="0.72"
          />
          {/* Main matte-rubber coil loop */}
          <ellipse
            cx="0"
            cy="0"
            rx="5.4"
            ry="13"
            fill="none"
            stroke={`url(#${gradId})`}
            strokeWidth="5.2"
          />
          {/* Specular crest highlight */}
          <path
            d="M -2.2 -10.5 A 4.8 11.2 0 0 1 -2.2 10.5"
            fill="none"
            stroke="rgba(255,255,255,0.28)"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </g>
      ))}
    </svg>
  );
}
