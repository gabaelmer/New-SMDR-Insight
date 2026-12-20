import type { ReactNode } from 'react';

interface TelephoneCradleProps {
  hovered: boolean;
  offHook: boolean;
  reducedMotion: boolean;
  children: ReactNode;
}

export function TelephoneCradle({
  hovered,
  offHook,
  reducedMotion,
  children,
}: TelephoneCradleProps) {
  return (
    <div className="relative md:absolute md:inset-0">
      <div
        aria-hidden="true"
        className={`absolute inset-x-0 top-12 bottom-0 rounded-[10px] bg-[#101317] border ${
          offHook ? 'border-rose-400/35' : 'border-white/[0.06]'
        } ${reducedMotion ? '' : 'transition-[box-shadow,border-color] duration-300'}`}
        style={{
          boxShadow: offHook
            ? 'inset 0 12px 28px rgba(0,0,0,0.92), 0 0 26px rgba(190,18,60,0.48)'
            : hovered
              ? 'inset 0 8px 20px rgba(0,0,0,0.85), 0 0 22px rgba(190,18,60,0.32)'
              : 'inset 0 8px 20px rgba(0,0,0,0.85)',
        }}
      />
      <div className="relative md:absolute inset-x-1.5 top-0 bottom-1.5">{children}</div>
    </div>
  );
}
