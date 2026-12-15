import { ArrowLeft, CornerDownLeft, Delete } from 'lucide-react';
import { motion } from 'motion/react';
import { useCallback, useEffect, useState } from 'react';

interface TelephoneKeypadProps {
  darkScreen: boolean;
  reducedMotion: boolean;
  onDigitPress: (digit: string) => void;
  onApplyToUsername?: (digits: string) => void;
  onClose: () => void;
}

const KEYPAD_KEYS: Array<{ digit: string; letters: string }> = [
  { digit: '1', letters: '' },
  { digit: '2', letters: 'ABC' },
  { digit: '3', letters: 'DEF' },
  { digit: '4', letters: 'GHI' },
  { digit: '5', letters: 'JKL' },
  { digit: '6', letters: 'MNO' },
  { digit: '7', letters: 'PQRS' },
  { digit: '8', letters: 'TUV' },
  { digit: '9', letters: 'WXYZ' },
  { digit: '*', letters: '' },
  { digit: '0', letters: '+' },
  { digit: '#', letters: '' },
];

export function TelephoneKeypad({
  darkScreen,
  reducedMotion,
  onDigitPress,
  onApplyToUsername,
  onClose,
}: TelephoneKeypadProps) {
  const [digits, setDigits] = useState('');
  const [activeKey, setActiveKey] = useState<string | null>(null);

  const triggerKey = useCallback(
    (digit: string) => {
      onDigitPress(digit);
      setDigits((prev) => (prev.length >= 18 ? prev : `${prev}${digit}`));
      setActiveKey(digit);
      setTimeout(() => {
        setActiveKey((cur) => (cur === digit ? null : cur));
      }, 130);
    },
    [onDigitPress]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if (/^[0-9*#]$/.test(e.key)) {
        e.preventDefault();
        triggerKey(e.key);
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        setDigits((prev) => prev.slice(0, -1));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, triggerKey]);

  return (
    <motion.div
      initial={reducedMotion ? false : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className="space-y-3.5"
      role="region"
      aria-label="Interactive telephone keypad"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h1
            className={`font-display text-lg font-bold tracking-tight ${
              darkScreen ? 'text-slate-100' : 'text-[#102033]'
            }`}
          >
            Telephone Keypad
          </h1>
          <p className={`text-xs ${darkScreen ? 'text-slate-400' : 'text-slate-500'}`}>
            Numeric entry &amp; optional DTMF tone preview
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-[#008F8C] ${
            darkScreen
              ? 'bg-slate-800 text-slate-200 hover:bg-slate-700 border border-slate-700'
              : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
          }`}
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Sign in</span>
        </button>
      </div>

      {/* Tactile LCD Readout */}
      <div
        className={`flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border ${
          darkScreen
            ? 'bg-[#090D16] border-slate-700/80 text-teal-300'
            : 'bg-slate-900 border-slate-800 text-teal-300'
        }`}
      >
        <span className="font-mono tabular-nums text-lg tracking-wider truncate min-h-[26px]">
          {digits || 'Enter digits...'}
        </span>
        <button
          type="button"
          onClick={() => setDigits((prev) => prev.slice(0, -1))}
          disabled={!digits}
          aria-label="Backspace digit"
          className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 disabled:opacity-35 transition-colors cursor-pointer shrink-0"
        >
          <Delete className="w-4 h-4" />
        </button>
      </div>

      {/* 3x4 Tactile Dial Grid */}
      <div className="grid grid-cols-3 gap-2">
        {KEYPAD_KEYS.map((key) => {
          const isLit = activeKey === key.digit;
          return (
            <motion.button
              key={key.digit}
              type="button"
              whileTap={reducedMotion ? undefined : { scale: 0.96, y: 1.5 }}
              transition={{ duration: 0.09 }}
              onClick={() => triggerKey(key.digit)}
              aria-label={`Dial ${key.digit}${key.letters ? ` ${key.letters}` : ''}`}
              className={`h-11 rounded-xl border flex items-center justify-center gap-1.5 transition-all cursor-pointer select-none focus-visible:outline-2 focus-visible:outline-[#008F8C] ${
                isLit
                  ? darkScreen
                    ? 'bg-teal-500/20 border-teal-400 text-teal-200 shadow-[0_0_12px_rgba(20,184,166,0.3)]'
                    : 'bg-teal-50 border-[#008F8C] text-[#008F8C] shadow-[0_0_10px_rgba(0,143,140,0.22)]'
                  : darkScreen
                    ? 'bg-slate-800/85 hover:bg-slate-800 border-slate-700 hover:border-teal-400/60 text-slate-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                    : 'bg-slate-50 hover:bg-teal-50/70 border-slate-200 hover:border-[#008F8C]/60 text-[#102033] shadow-[0_1px_2px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.9)]'
              }`}
            >
              <span className="font-display font-bold text-base tabular-nums">{key.digit}</span>
              {key.letters && (
                <span
                  className={`text-[9px] font-semibold tracking-wider ${
                    darkScreen ? 'text-slate-400' : 'text-slate-400'
                  }`}
                >
                  {key.letters}
                </span>
              )}
            </motion.button>
          );
        })}
      </div>

      <div className="flex items-center gap-2 pt-0.5">
        <button
          type="button"
          onClick={() => setDigits('')}
          disabled={!digits}
          className={`py-2.5 px-3.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer disabled:opacity-45 whitespace-nowrap ${
            darkScreen
              ? 'bg-slate-800 text-slate-200 hover:bg-slate-700'
              : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
          }`}
        >
          Clear
        </button>
        {onApplyToUsername && (
          <button
            type="button"
            disabled={!digits}
            onClick={() => {
              onApplyToUsername(digits);
              onClose();
            }}
            className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 px-3.5 rounded-xl text-xs font-semibold text-white bg-[#008F8C] hover:bg-[#007674] disabled:opacity-45 transition-colors cursor-pointer whitespace-nowrap"
          >
            <CornerDownLeft className="w-3.5 h-3.5" />
            <span>Enter in Username</span>
          </button>
        )}
      </div>
    </motion.div>
  );
}
