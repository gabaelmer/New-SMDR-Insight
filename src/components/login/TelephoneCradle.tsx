interface TelephoneCradleProps {
  offHook: boolean;
}

export function TelephoneCradle({ offHook }: TelephoneCradleProps) {
  return (
    <div
      aria-hidden="true"
      className="relative w-full h-full flex flex-col justify-between py-5 items-center pointer-events-none"
    >
      {/* Top Earpiece Cradle Pocket with Spring-Loaded Hookswitch Plunger */}
      <div className="voip-cradle-pocket relative w-[124px] h-[76px] rounded-[22px] flex items-center justify-center">
        {/* Precision Hookswitch Well */}
        <div className="w-12 h-6 rounded-full bg-[#090B0E] border border-white/[0.06] shadow-[inset_0_2px_6px_rgba(0,0,0,0.9)] flex items-center justify-center">
          <div
            className={`w-8 rounded-full border transition-all duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] ${
              offHook
                ? 'h-4 -translate-y-1.5 bg-gradient-to-b from-teal-300 to-teal-700 border-teal-300/60 shadow-[0_0_10px_rgba(20,184,166,0.55)]'
                : 'h-2.5 translate-y-0 bg-gradient-to-b from-[#333840] to-[#171A1F] border-white/10'
            }`}
          />
        </div>
      </div>

      {/* Center Recessed Spine Channel & Acoustic Louvers */}
      <div className="w-[74px] flex-1 my-2.5 rounded-[22px] bg-[#111317]/95 shadow-[inset_0_4px_12px_rgba(0,0,0,0.88)] border border-white/[0.045] flex flex-col items-center justify-center gap-2 py-4">
        <span className="w-7 h-[2px] rounded-full bg-white/[0.07]" />
        <span className="w-7 h-[2px] rounded-full bg-white/[0.07]" />
        <span className="w-7 h-[2px] rounded-full bg-white/[0.07]" />
      </div>

      {/* Bottom Mouthpiece Cradle Pocket */}
      <div className="voip-cradle-pocket w-[124px] h-[76px] rounded-[22px] flex items-center justify-center">
        <div className="w-9 h-2 rounded-full bg-[#090B0E] border border-white/[0.05] shadow-[inset_0_1px_4px_rgba(0,0,0,0.85)]" />
      </div>
    </div>
  );
}
