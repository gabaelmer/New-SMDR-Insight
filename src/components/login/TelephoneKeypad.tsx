import {
  Clock,
  Headphones,
  MicOff,
  Pause,
  PhoneOff,
  RotateCcw,
  Settings,
  User,
  Voicemail,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

const DTMF_FREQS: Record<string, [number, number]> = {
  '1': [697, 1209],
  '2': [697, 1336],
  '3': [697, 1477],
  '4': [770, 1209],
  '5': [770, 1336],
  '6': [770, 1477],
  '7': [852, 1209],
  '8': [852, 1336],
  '9': [852, 1477],
  '*': [941, 1209],
  '0': [941, 1336],
  '#': [941, 1477],
};

const DIAL_PAD_KEYS: Array<[string, string]> = [
  ['1', ''],
  ['2', 'ABC'],
  ['3', 'DEF'],
  ['4', 'GHI'],
  ['5', 'JKL'],
  ['6', 'MNO'],
  ['7', 'PQRS'],
  ['8', 'TUV'],
  ['9', 'WXYZ'],
  ['*', ''],
  ['0', ''],
  ['#', ''],
];

const KEY_BASE_CLASS =
  'flex items-center justify-center gap-1 rounded-[5px] border-t border-white/15 bg-gradient-to-b from-[#3A4048] to-[#22262C] shadow-[0_3px_0_#0A0C0F] text-slate-200 cursor-pointer select-none touch-manipulation hover:from-[#474E58] active:translate-y-[3px] active:shadow-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-gradient-end,#0d9488)]';

export type PhysicalKeyId =
  | 'contacts'
  | 'history'
  | 'voicemail'
  | 'settings'
  | 'volume-down'
  | 'volume-up'
  | 'goodbye'
  | 'redial'
  | 'hold'
  | 'mute'
  | 'speaker';

export interface PhysicalKeypadState {
  status: string;
  muted: boolean;
  held: boolean;
  pressDigit: (digit: string) => void;
  pressKey: (key: PhysicalKeyId) => void;
}

export function usePhysicalKeypad(options: {
  offHook: boolean;
  soundEnabled: boolean;
  onToggleOffHook: () => void;
  onInteraction?: (energy?: number) => void;
}): PhysicalKeypadState {
  const { offHook, soundEnabled, onToggleOffHook, onInteraction } = options;
  const [dialed, setDialed] = useState('');
  const [muted, setMuted] = useState(false);
  const [held, setHeld] = useState(false);
  const [volume, setVolume] = useState(3);
  const [flashMsg, setFlashMsg] = useState('');
  const lastDialedRef = useRef('');
  const audioCtxRef = useRef<AudioContext | null>(null);

  useEffect(() => {
    if (!flashMsg) return;
    const timer = window.setTimeout(() => setFlashMsg(''), 2500);
    return () => window.clearTimeout(timer);
  }, [flashMsg]);

  useEffect(() => {
    return () => {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      void ctx?.close().catch(() => undefined);
    };
  }, []);

  const playKeypadTone = useCallback(
    (freqs: number[], vol = volume) => {
      if (muted || !soundEnabled || vol === 0 || typeof window === 'undefined') return;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      try {
        if (audioCtxRef.current && audioCtxRef.current.state === 'closed') {
          audioCtxRef.current = null;
        }
        const ctx = (audioCtxRef.current ??= new AudioCtx());
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => undefined);
        }
        for (const freq of freqs) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.frequency.value = freq;
          gain.gain.setValueAtTime(vol * 0.012, ctx.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.16);
          osc.connect(gain).connect(ctx.destination);
          osc.start();
          osc.stop(ctx.currentTime + 0.17);
        }
      } catch {
        // Ignore browser AudioContext errors gracefully
      }
    },
    [muted, soundEnabled, volume]
  );

  const pressDigit = useCallback(
    (digit: string) => {
      const freqs = DTMF_FREQS[digit];
      if (freqs) playKeypadTone(freqs);
      setFlashMsg('');
      onInteraction?.(0.55);
      setDialed((prev) => {
        const next = (prev + digit).slice(-16);
        lastDialedRef.current = next;
        return next;
      });
    },
    [playKeypadTone, onInteraction]
  );

  const pressKey = useCallback(
    (key: PhysicalKeyId) => {
      if (key !== 'mute') {
        playKeypadTone([620]);
      }
      onInteraction?.(0.35);
      switch (key) {
        case 'contacts':
          document.getElementById('smdr-login-username')?.focus();
          setFlashMsg('Enter your username');
          break;
        case 'history':
          setFlashMsg('Sign in to view call history');
          break;
        case 'voicemail':
          setFlashMsg('No new voicemail');
          break;
        case 'settings':
          setFlashMsg('Sign in to open settings');
          break;
        case 'volume-down':
        case 'volume-up': {
          const nextVol = Math.max(0, Math.min(5, volume + (key === 'volume-up' ? 1 : -1)));
          setVolume(nextVol);
          setFlashMsg(`Volume ${'▮'.repeat(nextVol)}${'▯'.repeat(5 - nextVol)}`);
          break;
        }
        case 'goodbye':
          setDialed('');
          setHeld(false);
          setFlashMsg('Call ended');
          if (offHook) onToggleOffHook();
          break;
        case 'redial':
          setDialed(lastDialedRef.current);
          setFlashMsg(lastDialedRef.current ? '' : 'No number to redial');
          break;
        case 'hold':
          setHeld((prev) => !prev);
          setFlashMsg('');
          break;
        case 'mute':
          setMuted((prev) => !prev);
          setFlashMsg('');
          break;
        case 'speaker':
          onToggleOffHook();
          break;
      }
    },
    [playKeypadTone, volume, offHook, onToggleOffHook, onInteraction]
  );

  const status =
    flashMsg ||
    [held ? 'On hold' : '', dialed ? `Dialing ${dialed}` : '', muted ? 'Muted' : '']
      .filter(Boolean)
      .join(' · ');

  return {
    status,
    muted,
    held,
    pressDigit,
    pressKey,
  };
}

interface TelephoneKeypadProps {
  muted: boolean;
  held: boolean;
  speaker: boolean;
  onDigit: (digit: string) => void;
  onKey: (key: PhysicalKeyId) => void;
}

export function TelephoneKeypad({
  muted,
  held,
  speaker,
  onDigit,
  onKey,
}: TelephoneKeypadProps) {
  const iconCls = 'w-4 h-4';

  const renderUtilKey = (
    id: PhysicalKeyId,
    label: string,
    icon: React.ReactNode,
    pressed?: boolean,
    extraClass = ''
  ) => (
    <button
      key={id}
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={() => onKey(id)}
      className={`${KEY_BASE_CLASS} h-8 ${
        pressed ? '!text-rose-400 ring-1 ring-rose-400/70' : ''
      } ${extraClass}`}
    >
      {icon}
    </button>
  );

  return (
    <div role="group" aria-label="Phone keys" className="flex justify-between gap-4 px-2 pb-1">
      {/* Left Function Keys & Rocker */}
      <div className="w-16 flex flex-col justify-between gap-2">
        {renderUtilKey('contacts', 'Contacts', <User className={iconCls} aria-hidden="true" />)}
        {renderUtilKey('history', 'Call history', <Clock className={iconCls} aria-hidden="true" />)}
        {renderUtilKey('voicemail', 'Voicemail', <Voicemail className={iconCls} aria-hidden="true" />)}
        {renderUtilKey('settings', 'Settings', <Settings className={iconCls} aria-hidden="true" />)}
        <div className="flex gap-px">
          {renderUtilKey(
            'volume-down',
            'Volume down',
            <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />,
            undefined,
            'flex-1'
          )}
          {renderUtilKey(
            'volume-up',
            'Volume up',
            <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />,
            undefined,
            'flex-1'
          )}
        </div>
      </div>

      {/* Center 3x4 Physical DTMF Dial Pad */}
      <div className="grid grid-cols-3 gap-x-3 gap-y-2 flex-1 max-w-[300px] self-center">
        {DIAL_PAD_KEYS.map(([digit, letters]) => (
          <button
            key={digit}
            type="button"
            aria-label={`Dial ${digit}`}
            onClick={() => onDigit(digit)}
            className={`${KEY_BASE_CLASS} h-10`}
          >
            <span className="text-base font-semibold leading-none">{digit}</span>
            {letters && (
              <span className="text-[8px] font-semibold tracking-wider text-slate-400">
                {letters}
              </span>
            )}
          </button>
        ))}
      </div>

      {/* Right Call Control Keys */}
      <div className="w-16 flex flex-col justify-between gap-2">
        {renderUtilKey(
          'goodbye',
          'Goodbye',
          <PhoneOff className={`${iconCls} text-rose-400`} aria-hidden="true" />
        )}
        {renderUtilKey('redial', 'Redial', <RotateCcw className={iconCls} aria-hidden="true" />)}
        {renderUtilKey('hold', 'Hold', <Pause className={iconCls} aria-hidden="true" />, held)}
        {renderUtilKey('mute', 'Mute', <MicOff className={iconCls} aria-hidden="true" />, muted)}
        {renderUtilKey(
          'speaker',
          'Speaker',
          <>
            <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>/</span>
            <Headphones className="w-3.5 h-3.5" aria-hidden="true" />
          </>,
          speaker
        )}
      </div>
    </div>
  );
}
