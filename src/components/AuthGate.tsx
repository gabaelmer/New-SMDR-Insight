import {
  ArrowLeft,
  Check,
  Delete,
  Eye,
  EyeOff,
  Grid3x3,
  KeyRound,
  Moon,
  Phone,
  PhoneOff,
  ShieldCheck,
  Sun,
  User,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { apiFetch, setAuthToken } from '../lib/api.ts';
import { phoneAudio } from '../lib/phoneAudio.ts';
import type { SessionUser } from '../types/smdr.ts';
import { ReactiveWaveBackdrop, SmdrWaveformLogo, VoipHandsetAndCord } from './VoipPhoneVisuals.tsx';

interface AreaCodeOption {
  area_code: string;
  area_name: string;
  region?: string;
  subscriber_length: number;
}

const FALLBACK_PH_AREA_CODES: AreaCodeOption[] = [
  { area_code: '02', area_name: 'Metro Manila / NCR, Rizal, Bacoor, San Pedro', subscriber_length: 8 },
  { area_code: '032', area_name: 'Cebu (Cebu City, Mandaue, Lapu-Lapu)', subscriber_length: 7 },
  { area_code: '033', area_name: 'Iloilo & Guimaras', subscriber_length: 7 },
  { area_code: '034', area_name: 'Negros Occidental (Bacolod)', subscriber_length: 7 },
  { area_code: '035', area_name: 'Negros Oriental (Dumaguete) & Siquijor', subscriber_length: 7 },
  { area_code: '036', area_name: 'Aklan, Antique & Capiz', subscriber_length: 7 },
  { area_code: '038', area_name: 'Bohol (Tagbilaran)', subscriber_length: 7 },
  { area_code: '042', area_name: 'Aurora, Marinduque, Quezon & Romblon', subscriber_length: 7 },
  { area_code: '043', area_name: 'Batangas, Occidental Mindoro & Oriental Mindoro', subscriber_length: 7 },
  { area_code: '044', area_name: 'Bulacan & Nueva Ecija', subscriber_length: 7 },
  { area_code: '045', area_name: 'Pampanga (Angeles, Clark, San Fernando) & Tarlac', subscriber_length: 7 },
  { area_code: '046', area_name: 'Cavite (excl. Bacoor)', subscriber_length: 7 },
  { area_code: '047', area_name: 'Bataan & Zambales (Subic, Olongapo)', subscriber_length: 7 },
  { area_code: '048', area_name: 'Palawan (Puerto Princesa)', subscriber_length: 7 },
  { area_code: '049', area_name: 'Laguna (excl. San Pedro)', subscriber_length: 7 },
  { area_code: '052', area_name: 'Albay (Legazpi) & Catanduanes', subscriber_length: 7 },
  { area_code: '053', area_name: 'Leyte (Tacloban), Southern Leyte & Biliran', subscriber_length: 7 },
  { area_code: '054', area_name: 'Camarines Norte & Camarines Sur (Naga)', subscriber_length: 7 },
  { area_code: '055', area_name: 'Samar, Northern Samar & Eastern Samar', subscriber_length: 7 },
  { area_code: '056', area_name: 'Masbate & Sorsogon', subscriber_length: 7 },
  { area_code: '062', area_name: 'Zamboanga del Sur, Zamboanga Sibugay, Basilan & Zamboanga City', subscriber_length: 7 },
  { area_code: '063', area_name: 'Lanao del Norte (Iligan) & Lanao del Sur', subscriber_length: 7 },
  { area_code: '064', area_name: 'Cotabato, Maguindanao & Sultan Kudarat', subscriber_length: 7 },
  { area_code: '065', area_name: 'Zamboanga del Norte (Dipolog)', subscriber_length: 7 },
  { area_code: '068', area_name: 'Sulu & Tawi-Tawi', subscriber_length: 7 },
  { area_code: '072', area_name: 'La Union (San Fernando)', subscriber_length: 7 },
  { area_code: '074', area_name: 'Benguet (Baguio), Abra, Apayao, Ifugao, Kalinga & Mt. Province', subscriber_length: 7 },
  { area_code: '075', area_name: 'Pangasinan (Dagupan)', subscriber_length: 7 },
  { area_code: '077', area_name: 'Ilocos Norte (Laoag) & Ilocos Sur (Vigan)', subscriber_length: 7 },
  { area_code: '078', area_name: 'Cagayan, Isabela, Batanes, Nueva Vizcaya & Quirino', subscriber_length: 7 },
  { area_code: '082', area_name: 'Davao del Sur (Davao City) & Davao Occidental', subscriber_length: 7 },
  { area_code: '083', area_name: 'South Cotabato (General Santos) & Sarangani', subscriber_length: 7 },
  { area_code: '084', area_name: 'Davao del Norte (Tagum) & Davao de Oro', subscriber_length: 7 },
  { area_code: '085', area_name: 'Agusan del Norte (Butuan) & Agusan del Sur', subscriber_length: 7 },
  { area_code: '086', area_name: 'Surigao del Norte, Surigao del Sur & Dinagat Islands', subscriber_length: 7 },
  { area_code: '087', area_name: 'Davao Oriental (Mati)', subscriber_length: 7 },
  { area_code: '088', area_name: 'Misamis Oriental (Cagayan de Oro), Misamis Occ., Bukidnon & Camiguin', subscriber_length: 7 },
];

const LOCATION_AREA_HINTS: Array<[RegExp, string]> = [
  [/\b(manila|makati|bgc|taguig|ortigas|pasig|quezon city|qc|mandaluyong|pasay|alabang|muntinlupa|paranaque|marikina|caloocan|rizal|bacoor|san pedro|ncr)\b/i, '02'],
  [/\b(cebu|mandaue|lapu-lapu|lapulapu)\b/i, '032'],
  [/\b(iloilo|guimaras)\b/i, '033'],
  [/\b(bacolod|negros occidental)\b/i, '034'],
  [/\b(dumaguete|negros oriental|siquijor)\b/i, '035'],
  [/\b(aklan|kalibo|boracay|antique|capiz|roxas)\b/i, '036'],
  [/\b(bohol|tagbilaran)\b/i, '038'],
  [/\b(lucena|quezon|marinduque|romblon|aurora)\b/i, '042'],
  [/\b(batangas|lipa|mindoro)\b/i, '043'],
  [/\b(bulacan|malolos|nueva ecija|cabanatuan)\b/i, '044'],
  [/\b(pampanga|clark|angeles|tarlac)\b/i, '045'],
  [/\b(cavite|tagaytay|dasmari|imus)\b/i, '046'],
  [/\b(subic|olongapo|zambales|bataan|balanga)\b/i, '047'],
  [/\b(palawan|puerto princesa)\b/i, '048'],
  [/\b(laguna|santa rosa|sta\.?\s*rosa|calamba|bi[nñ]an)\b/i, '049'],
  [/\b(legazpi|albay|catanduanes)\b/i, '052'],
  [/\b(tacloban|leyte|ormoc|biliran)\b/i, '053'],
  [/\b(naga|camarines)\b/i, '054'],
  [/\b(samar|catbalogan|calbayog|borongan)\b/i, '055'],
  [/\b(sorsogon|masbate)\b/i, '056'],
  [/\b(zamboanga|basilan)\b/i, '062'],
  [/\b(iligan|lanao|marawi)\b/i, '063'],
  [/\b(cotabato|maguindanao|sultan kudarat)\b/i, '064'],
  [/\b(dipolog|dapitan)\b/i, '065'],
  [/\b(sulu|jolo|tawi)\b/i, '068'],
  [/\b(la union)\b/i, '072'],
  [/\b(baguio|benguet|abra|apayao|ifugao|kalinga)\b/i, '074'],
  [/\b(pangasinan|dagupan|urdaneta)\b/i, '075'],
  [/\b(laoag|vigan|ilocos)\b/i, '077'],
  [/\b(tuguegarao|cagayan valley|isabela|santiago|batanes|nueva vizcaya|quirino)\b/i, '078'],
  [/\b(davao city|davao del sur)\b/i, '082'],
  [/\b(general santos|gensan|koronadal|south cotabato|sarangani)\b/i, '083'],
  [/\b(tagum|davao del norte|davao de oro)\b/i, '084'],
  [/\b(butuan|agusan)\b/i, '085'],
  [/\b(surigao|dinagat)\b/i, '086'],
  [/\b(mati|davao oriental)\b/i, '087'],
  [/\b(cagayan de oro|cdo|misamis|bukidnon|camiguin)\b/i, '088'],
];

const REMEMBERED_USERNAME_KEY = 'smdr_remembered_username';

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

function inferAreaCodeFromLocation(location: string): string | null {
  for (const [pattern, code] of LOCATION_AREA_HINTS) {
    if (pattern.test(location)) return code;
  }
  return null;
}

function readRememberedUsername(): { username: string; remembered: boolean } {
  try {
    const saved = window.localStorage.getItem(REMEMBERED_USERNAME_KEY);
    if (saved && saved.trim().length > 0) {
      return { username: saved.trim(), remembered: true };
    }
  } catch {
    // Ignore storage access errors
  }
  return { username: 'admin', remembered: false };
}

interface AuthGateProps {
  needsBootstrap: boolean;
  envPasscodeActive: boolean;
  enterpriseName: string;
  defaultPbxLocation?: string;
  defaultPbxHomeAreaCode?: string;
  defaultPbxIpAddress?: string;
  defaultPbxSmdrPort?: number;
  areaCodes?: AreaCodeOption[];
  sessionNotice?: string;
  darkMode?: boolean;
  onToggleColorMode?: () => void;
  onAuthenticated: (user: SessionUser, enterpriseName?: string) => void;
}

type ScreenView = 'login' | 'bootstrap' | 'forgot' | 'dialer';

export function AuthGate({
  needsBootstrap,
  envPasscodeActive,
  enterpriseName,
  defaultPbxLocation,
  defaultPbxHomeAreaCode,
  defaultPbxIpAddress,
  defaultPbxSmdrPort,
  areaCodes,
  sessionNotice,
  darkMode = false,
  onToggleColorMode,
  onAuthenticated,
}: AuthGateProps) {
  const availableAreaCodes = areaCodes && areaCodes.length > 0 ? areaCodes : FALLBACK_PH_AREA_CODES;
  const initialRemembered = readRememberedUsername();

  const [screenView, setScreenView] = useState<ScreenView>(needsBootstrap ? 'bootstrap' : 'login');
  const [bootstrapStep, setBootstrapStep] = useState<1 | 2>(1);

  const [username, setUsername] = useState(needsBootstrap ? 'admin' : initialRemembered.username);
  const [rememberMe, setRememberMe] = useState(needsBootstrap ? false : initialRemembered.remembered);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Bootstrap setup state
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [entName, setEntName] = useState(needsBootstrap ? '' : enterpriseName || '');
  const [pbxLocation, setPbxLocation] = useState(needsBootstrap ? '' : defaultPbxLocation || '');
  const [pbxHomeAreaCode, setPbxHomeAreaCode] = useState(defaultPbxHomeAreaCode || '02');
  const [areaCodeTouched, setAreaCodeTouched] = useState(false);
  const [pbxIpAddress, setPbxIpAddress] = useState(defaultPbxIpAddress || '192.168.10.10');
  const [pbxSmdrPort, setPbxSmdrPort] = useState(String(defaultPbxSmdrPort || 1752));
  const [clearSampleCalls, setClearSampleCalls] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Hardware & interactive audio/wave state
  const [offHook, setOffHook] = useState(false);
  const [muted, setMuted] = useState(false);
  const [ledOpen, setLedOpen] = useState(false);
  const [dialedDigits, setDialedDigits] = useState('');
  const [dialTestMessage, setDialTestMessage] = useState('');
  const [tilt, setTilt] = useState<{ rx: number; ry: number }>({ rx: 0, ry: 0 });
  const [reducedMotion, setReducedMotion] = useState(false);
  const [isInputFocused, setIsInputFocused] = useState(false);

  const waveEnergyRef = useRef(0.08);
  const chassisRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const handler = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  useEffect(() => {
    return () => {
      phoneAudio.stopDialTone();
    };
  }, []);

  function pulseWave(amount = 0.45) {
    waveEnergyRef.current = Math.min(1, waveEnergyRef.current + amount);
  }

  function toggleHandset() {
    const next = !offHook;
    setOffHook(next);
    pulseWave(0.7);
    phoneAudio.playHookClick(next);
    if (next) {
      phoneAudio.startDialTone();
    } else {
      phoneAudio.stopDialTone();
      setDialTestMessage('');
    }
  }

  function toggleMute() {
    const next = !muted;
    setMuted(next);
    phoneAudio.setMuted(next);
  }

  function handleKeypadPress(digit: string) {
    if (!offHook) {
      setOffHook(true);
      phoneAudio.playHookClick(true);
    }
    phoneAudio.playDtmfDigit(digit);
    pulseWave(0.6);
    setDialTestMessage('');
    setDialedDigits((prev) => (prev.length >= 16 ? prev : `${prev}${digit}`));
  }

  function handleDialTest() {
    if (!offHook) {
      setOffHook(true);
      phoneAudio.playHookClick(true);
    }
    pulseWave(0.8);
    phoneAudio.playRingbackChime();
    const target = dialedDigits || 'MiVoice Controller';
    setDialTestMessage(
      `Tone test sent for ${target} · Target PBX ${pbxIpAddress}:${pbxSmdrPort}`
    );
  }

  function handleStagePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (reducedMotion || isInputFocused || !chassisRef.current) return;
    const rect = chassisRef.current.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / Math.max(rect.width / 2, 1)));
    const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / Math.max(rect.height / 2, 1)));
    setTilt({ rx: Number((-dy * 1.35).toFixed(2)), ry: Number((dx * 1.55).toFixed(2)) });
  }

  function handleStagePointerLeave() {
    setTilt({ rx: 0, ry: 0 });
  }

  function handleAdvanceBootstrapStep() {
    setError('');
    if (!entName.trim() || entName.trim().length < 2) {
      setError('Please enter your company or organization name.');
      return;
    }
    if (!pbxLocation.trim() || pbxLocation.trim().length < 2) {
      setError('Please enter the primary MiVoice Business site location.');
      return;
    }
    if (!pbxIpAddress.trim() || pbxIpAddress.trim().length < 3) {
      setError('Please enter a valid MiVoice Business IP address or hostname.');
      return;
    }
    const parsedPort = Number(pbxSmdrPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError('SMDR port must be between 1 and 65535.');
      return;
    }
    pulseWave(0.45);
    setBootstrapStep(2);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    pulseWave(0.65);

    if (screenView === 'bootstrap') {
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
      if (password.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
    }

    setSubmitting(true);
    try {
      if (screenView === 'bootstrap') {
        const res = await apiFetch<{ token: string; user: SessionUser; enterpriseName?: string }>(
          '/api/v1/auth/bootstrap',
          {
            method: 'POST',
            body: JSON.stringify({
              username,
              fullName,
              email,
              password,
              enterpriseName: entName,
              pbxLocation,
              pbxHomeAreaCode,
              pbxIpAddress,
              pbxSmdrPort: Number(pbxSmdrPort) || 1752,
              clearSampleCalls,
            }),
          }
        );
        setAuthToken(res.token);
        phoneAudio.playAuthSuccessChime();
        onAuthenticated(res.user, res.enterpriseName ?? entName);
      } else {
        const res = await apiFetch<{ token: string; user: SessionUser }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password, rememberMe }),
        });
        try {
          if (rememberMe) {
            window.localStorage.setItem(REMEMBERED_USERNAME_KEY, username.trim());
          } else {
            window.localStorage.removeItem(REMEMBERED_USERNAME_KEY);
          }
        } catch {
          // Ignore storage errors
        }
        setAuthToken(res.token);
        phoneAudio.playAuthSuccessChime();
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  }

  const showCustomEnterprise =
    Boolean(enterpriseName) && enterpriseName.trim().toLowerCase() !== 'smdr insight';

  return (
    <div
      onPointerMove={handleStagePointerMove}
      onPointerLeave={handleStagePointerLeave}
      className="voip-login-stage relative min-h-screen w-full flex flex-col items-center justify-center px-4 py-8 sm:px-6 overflow-x-hidden select-none"
    >
      {/* Interactive Reactive Harmonic Wave Mesh */}
      <ReactiveWaveBackdrop
        energyRef={waveEnergyRef}
        offHook={offHook}
        darkMode={darkMode}
        reducedMotion={reducedMotion}
      />

      {/* Sculptural Matte-Black Desktop VoIP Phone */}
      <div
        ref={chassisRef}
        style={
          reducedMotion || isInputFocused
            ? undefined
            : {
                transform: `perspective(1400px) rotateX(${tilt.rx}deg) rotateY(${tilt.ry}deg)`,
                transition: 'transform 220ms cubic-bezier(0.16, 1, 0.3, 1)',
              }
        }
        className="relative z-10 w-full max-w-[840px] ui-card-enter"
      >
        <div className="voip-chassis relative rounded-[32px] sm:rounded-[38px] p-4 sm:p-6 md:p-7">
          {/* Top Hardware Bezel Row: Quiet Controls + Interactive Status LED */}
          <div className="flex items-center justify-between mb-3 md:mb-0 md:absolute md:top-4 md:left-6 md:right-6 md:z-20 pointer-events-none">
            <div className="flex items-center gap-1.5 pointer-events-auto">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={muted ? 'Unmute handset audio' : 'Mute handset audio'}
                title={muted ? 'Unmute handset & DTMF tones' : 'Mute handset & DTMF tones'}
                className="w-7 h-7 rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
              >
                {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
              </button>
              {onToggleColorMode && (
                <button
                  type="button"
                  onClick={onToggleColorMode}
                  aria-label={darkMode ? 'Switch to Light Studio' : 'Switch to Dark Studio'}
                  title={darkMode ? 'Light Studio' : 'Dark Studio'}
                  className="w-7 h-7 rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                >
                  {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  pulseWave(0.45);
                  setError('');
                  setScreenView((prev) =>
                    prev === 'dialer' ? (needsBootstrap ? 'bootstrap' : 'login') : 'dialer'
                  );
                }}
                aria-pressed={screenView === 'dialer'}
                aria-label={screenView === 'dialer' ? 'Return to sign in screen' : 'Open interactive phone keypad'}
                title={screenView === 'dialer' ? 'Return to Sign in' : 'Interactive Keypad & Line Check'}
                className={`h-7 px-2 rounded-full inline-flex items-center gap-1.5 text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  screenView === 'dialer'
                    ? 'bg-teal-500/20 text-teal-300 border border-teal-400/35'
                    : 'text-slate-400 hover:text-white hover:bg-white/10'
                }`}
              >
                <Grid3x3 className="w-3 h-3" />
                <span className="hidden sm:inline">{screenView === 'dialer' ? 'Sign In' : 'Keypad'}</span>
              </button>
            </div>

            {/* Interactive Top-Right Hardware Status LED */}
            <div className="relative pointer-events-auto">
              <button
                type="button"
                onClick={() => {
                  pulseWave(0.35);
                  setLedOpen((o) => !o);
                }}
                aria-expanded={ledOpen}
                aria-label={
                  needsBootstrap
                    ? 'Controller status: First-time commissioning required'
                    : 'Controller status: System ready'
                }
                title="View PBX & collector readiness"
                className="p-1.5 rounded-full hover:bg-white/10 transition-colors cursor-pointer flex items-center gap-2"
              >
                <span
                  className={`block w-3 h-3 rounded-full ${
                    needsBootstrap ? 'voip-led-amber' : 'voip-led-emerald'
                  }`}
                />
              </button>

              {ledOpen && (
                <div className="absolute right-0 mt-2 w-72 rounded-2xl bg-[#16191e]/95 border border-white/15 shadow-2xl p-3.5 text-left text-xs text-slate-200 z-30 backdrop-blur-md">
                  <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-white/10">
                    <span className="font-semibold text-white">Hardware &amp; Collector Status</span>
                    <button
                      type="button"
                      onClick={() => setLedOpen(false)}
                      className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                  <dl className="space-y-1.5 text-[11px]">
                    <div className="flex justify-between gap-3">
                      <dt className="text-slate-400">Commissioning</dt>
                      <dd className={needsBootstrap ? 'text-amber-300 font-medium' : 'text-emerald-300 font-medium'}>
                        {needsBootstrap ? 'Setup Required' : 'Ready'}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-slate-400">Enterprise</dt>
                      <dd className="text-slate-100 truncate">{entName || enterpriseName || 'Not set'}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-slate-400">Primary Site</dt>
                      <dd className="text-slate-100 truncate">{pbxLocation || defaultPbxLocation || 'Manila HQ'}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-slate-400">MiVB Endpoint</dt>
                      <dd className="font-mono tabular-nums text-teal-300">
                        {pbxIpAddress}:{pbxSmdrPort}
                      </dd>
                    </div>
                    {envPasscodeActive && (
                      <div className="flex justify-between gap-3">
                        <dt className="text-slate-400">Passcode Mode</dt>
                        <dd className="text-teal-300">ADMIN_PASSCODE active</dd>
                      </div>
                    )}
                  </dl>
                </div>
              )}
            </div>
          </div>

          {/* Mobile Compact Handset Strip (visible on < md viewports) */}
          <div className="flex md:hidden items-center justify-between gap-3 mb-3 px-2 py-2 rounded-2xl bg-black/35 border border-white/10">
            <button
              type="button"
              onClick={toggleHandset}
              aria-pressed={offHook}
              className="flex items-center gap-2.5 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap"
            >
              <span
                className={`w-7 h-7 rounded-full flex items-center justify-center border ${
                  offHook
                    ? 'bg-teal-500/20 border-teal-400/50 text-teal-300'
                    : 'bg-white/5 border-white/15 text-slate-300'
                }`}
              >
                {offHook ? <PhoneOff className="w-3.5 h-3.5" /> : <Phone className="w-3.5 h-3.5" />}
              </span>
              <span>{offHook ? 'Handset Off-Hook (Place down)' : 'Lift Handset'}</span>
            </button>
            <span className="text-[11px] font-mono tabular-nums text-slate-400 truncate">
              {pbxIpAddress}:{pbxSmdrPort}
            </span>
          </div>

          {/* Two-Zone VoIP Hardware Body: Left Cradle + Handset | Right Recessed LCD Touchscreen */}
          <div className="grid grid-cols-1 md:grid-cols-[204px_minmax(0,1fr)] gap-5 md:gap-6 items-center">
            {/* Left Cradle & Sculpted Matte Handset (Desktop / Tablet) */}
            <div className="hidden md:flex flex-col items-center justify-center pt-5 -mb-14">
              <VoipHandsetAndCord
                offHook={offHook}
                onToggleHook={toggleHandset}
                reducedMotion={reducedMotion}
              />
            </div>

            {/* Right Recessed Crisp White Phone Display */}
            <div className="voip-screen-bezel rounded-[26px] p-[2px] md:mt-4">
              <div className="voip-screen-surface rounded-[24px] px-6 py-7 sm:px-9 sm:py-8 text-slate-900 select-text">
                {/* Centered SMDR Insight Brand Lockup */}
                <div className="flex flex-col items-center text-center mb-6">
                  <SmdrWaveformLogo />
                  {showCustomEnterprise && screenView !== 'bootstrap' && (
                    <p className="mt-1.5 text-xs text-slate-500 font-medium">
                      {enterpriseName}
                    </p>
                  )}
                </div>

                {/* Live Off-Hook Status Banner inside LCD */}
                {offHook && screenView !== 'dialer' && (
                  <div className="mb-4 flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-teal-50 border border-teal-200 text-xs text-teal-900">
                    <span className="font-medium truncate">
                      Handset off-hook · {muted ? 'Audio muted' : 'Dial tone active'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        pulseWave(0.4);
                        setScreenView('dialer');
                      }}
                      className="font-semibold text-[#008989] hover:text-[#006b6b] whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Open Keypad
                    </button>
                  </div>
                )}

                {/* VIEW 1: STANDARD SIGN IN */}
                {screenView === 'login' && (
                  <div className="ui-view-enter">
                    <div className="mb-5">
                      <h1 className="font-display text-[28px] leading-tight font-bold tracking-tight text-[#0b1f33]">
                        Sign in
                      </h1>
                      {envPasscodeActive && (
                        <p className="mt-1 text-xs text-slate-500">
                          Environment <span className="font-mono text-slate-700">ADMIN_PASSCODE</span> sign-in enabled.
                        </p>
                      )}
                    </div>

                    {sessionNotice && !error && (
                      <div className="mb-4 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-2.5">
                        {sessionNotice}
                      </div>
                    )}

                    <form onSubmit={handleSubmit} className="space-y-4">
                      <div>
                        <label
                          htmlFor="smdr-login-username"
                          className="block text-sm font-medium text-slate-800 mb-1.5"
                        >
                          Username
                        </label>
                        <div className="relative">
                          <User
                            className="w-[18px] h-[18px] text-slate-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2"
                            aria-hidden="true"
                          />
                          <input
                            id="smdr-login-username"
                            type="text"
                            required
                            autoComplete="username"
                            value={username}
                            onFocus={() => setIsInputFocused(true)}
                            onBlur={() => setIsInputFocused(false)}
                            onChange={(e) => {
                              setUsername(e.target.value);
                              pulseWave(0.18);
                            }}
                            placeholder="Enter username"
                            className="w-full pl-11 pr-3.5 py-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-xl shadow-xs placeholder:text-slate-400 focus:outline-none focus:border-[#008989] focus:ring-2 focus:ring-teal-500/20 transition-colors"
                          />
                        </div>
                      </div>

                      <div>
                        <label
                          htmlFor="smdr-login-password"
                          className="block text-sm font-medium text-slate-800 mb-1.5"
                        >
                          Password
                        </label>
                        <div className="relative">
                          <input
                            id="smdr-login-password"
                            type={showPassword ? 'text' : 'password'}
                            required
                            autoComplete="current-password"
                            value={password}
                            onFocus={() => setIsInputFocused(true)}
                            onBlur={() => setIsInputFocused(false)}
                            onChange={(e) => {
                              setPassword(e.target.value);
                              pulseWave(0.18);
                            }}
                            placeholder="Enter password"
                            className="w-full pl-3.5 pr-11 py-2.5 text-sm text-slate-900 bg-white border border-slate-300 rounded-xl shadow-xs placeholder:text-slate-400 focus:outline-none focus:border-[#008989] focus:ring-2 focus:ring-teal-500/20 transition-colors"
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword((s) => !s)}
                            aria-label={showPassword ? 'Hide password' : 'Show password'}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors cursor-pointer"
                          >
                            {showPassword ? (
                              <EyeOff className="w-[18px] h-[18px]" />
                            ) : (
                              <Eye className="w-[18px] h-[18px]" />
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3 pt-0.5">
                        <label className="inline-flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
                          <span className="relative inline-flex items-center justify-center">
                            <input
                              type="checkbox"
                              checked={rememberMe}
                              onChange={(e) => {
                                setRememberMe(e.target.checked);
                                pulseWave(0.2);
                              }}
                              className="peer sr-only"
                            />
                            <span className="w-4 h-4 rounded border border-slate-300 bg-white peer-checked:bg-[#008989] peer-checked:border-[#008989] peer-focus-visible:ring-2 peer-focus-visible:ring-teal-500/40 flex items-center justify-center transition-colors">
                              {rememberMe && <Check className="w-3 h-3 text-white stroke-[3]" />}
                            </span>
                          </span>
                          <span>Remember me</span>
                        </label>

                        <button
                          type="button"
                          onClick={() => {
                            setError('');
                            pulseWave(0.35);
                            setScreenView('forgot');
                          }}
                          className="text-sm font-medium text-[#008989] hover:text-[#006b6b] transition-colors cursor-pointer whitespace-nowrap"
                        >
                          Forgot password?
                        </button>
                      </div>

                      {error && (
                        <div
                          role="alert"
                          className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-xl px-3.5 py-2.5"
                        >
                          {error}
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={submitting}
                        className="w-full py-3 px-4 rounded-xl text-[15px] font-semibold text-white bg-[#008989] hover:bg-[#007474] active:scale-[0.99] disabled:opacity-60 shadow-[0_8px_20px_-6px_rgba(0,137,137,0.55)] transition-all cursor-pointer whitespace-nowrap"
                      >
                        {submitting ? 'Signing in...' : 'Sign in'}
                      </button>

                      {needsBootstrap && (
                        <button
                          type="button"
                          onClick={() => {
                            setError('');
                            setScreenView('bootstrap');
                          }}
                          className="w-full text-xs font-medium text-slate-500 hover:text-slate-900 pt-1 transition-colors cursor-pointer"
                        >
                          Back to first-time commissioning wizard
                        </button>
                      )}
                    </form>
                  </div>
                )}

                {/* VIEW 2: FORGOT PASSWORD / CREDENTIAL RECOVERY */}
                {screenView === 'forgot' && (
                  <div className="ui-view-enter space-y-4">
                    <div className="flex items-center gap-2">
                      <KeyRound className="w-5 h-5 text-[#008989]" />
                      <h1 className="font-display text-xl font-bold text-[#0b1f33]">
                        Credential Recovery
                      </h1>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      SMDR Insight stores credentials locally on your appliance server with scrypt hashing and does not send external password emails.
                    </p>

                    <div className="space-y-2.5 rounded-xl bg-slate-50 border border-slate-200 p-3.5 text-xs text-slate-700">
                      <div>
                        <span className="font-semibold text-slate-900">1. Operator or Manager Account:</span>{' '}
                        Contact a Super Administrator to issue a password reset under{' '}
                        <span className="font-medium text-slate-900">Administration · Users</span>.
                      </div>
                      <div className="pt-2 border-t border-slate-200">
                        <span className="font-semibold text-slate-900">2. Super Administrator Lockout:</span>{' '}
                        Set <span className="font-mono text-[11px] bg-white px-1.5 py-0.5 rounded border border-slate-200">ADMIN_PASSCODE</span> in the server environment, restart the service, and sign in as{' '}
                        <span className="font-mono font-semibold">admin</span>.
                      </div>
                    </div>

                    <div className="flex items-center gap-2.5 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setUsername('admin');
                          setScreenView('login');
                        }}
                        className="flex-1 py-2.5 px-4 rounded-xl text-sm font-semibold text-white bg-[#008989] hover:bg-[#007474] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Use admin username
                      </button>
                      <button
                        type="button"
                        onClick={() => setScreenView('login')}
                        className="inline-flex items-center justify-center gap-1.5 py-2.5 px-4 rounded-xl text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <ArrowLeft className="w-4 h-4" />
                        <span>Back</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* VIEW 3: INTERACTIVE VOIP KEYPAD & TONE TEST */}
                {screenView === 'dialer' && (
                  <div className="ui-view-enter space-y-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h1 className="font-display text-lg font-bold text-[#0b1f33]">
                          Extension Keypad
                        </h1>
                        <p className="text-[11px] text-slate-500">
                          Interactive DTMF handset &amp; line tone test
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setScreenView(needsBootstrap ? 'bootstrap' : 'login')}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <ArrowLeft className="w-3.5 h-3.5" />
                        <span>Sign in</span>
                      </button>
                    </div>

                    {/* LCD Dial Readout */}
                    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-slate-900 text-teal-300 border border-slate-800">
                      <span className="font-mono tabular-nums text-lg tracking-wider truncate min-h-[26px]">
                        {dialedDigits || 'Enter digits...'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setDialedDigits((d) => d.slice(0, -1))}
                        aria-label="Backspace digit"
                        className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
                      >
                        <Delete className="w-4 h-4" />
                      </button>
                    </div>

                    {/* 3x4 DTMF Keypad Grid */}
                    <div className="grid grid-cols-3 gap-2">
                      {KEYPAD_KEYS.map((key) => (
                        <button
                          key={key.digit}
                          type="button"
                          onClick={() => handleKeypadPress(key.digit)}
                          className="h-11 rounded-xl bg-slate-50 hover:bg-teal-50 active:scale-[0.97] border border-slate-200 hover:border-teal-300 flex items-center justify-center gap-1.5 text-slate-900 transition-all cursor-pointer"
                        >
                          <span className="font-display font-bold text-base tabular-nums">
                            {key.digit}
                          </span>
                          {key.letters && (
                            <span className="text-[9px] font-semibold tracking-wider text-slate-400">
                              {key.letters}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>

                    {dialTestMessage && (
                      <div className="text-[11px] text-teal-900 bg-teal-50 border border-teal-200 rounded-lg px-3 py-1.5">
                        {dialTestMessage}
                      </div>
                    )}

                    <div className="grid grid-cols-2 gap-2.5 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          setDialedDigits('');
                          setDialTestMessage('');
                        }}
                        className="py-2.5 px-3 rounded-xl text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        onClick={handleDialTest}
                        className="py-2.5 px-3 rounded-xl text-xs font-semibold text-white bg-[#008989] hover:bg-[#007474] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Play Ringback Test
                      </button>
                    </div>
                  </div>
                )}

                {/* VIEW 4: FIRST-TIME COMMISSIONING (2-STEP WIZARD INSIDE SCREEN) */}
                {screenView === 'bootstrap' && (
                  <div className="ui-view-enter">
                    <div className="flex items-start justify-between gap-2 mb-3">
                      <div>
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#008989]">
                          <ShieldCheck className="w-4 h-4" />
                          <span>First-Time Commissioning</span>
                        </div>
                        <h1 className="font-display text-xl font-bold text-[#0b1f33] mt-0.5">
                          {bootstrapStep === 1 ? 'Site & MiVoice Business' : 'Super Administrator'}
                        </h1>
                      </div>
                      <span className="text-xs font-medium text-slate-500 tabular-nums shrink-0 pt-0.5">
                        Step {bootstrapStep} of 2
                      </span>
                    </div>

                    <form onSubmit={handleSubmit} className="space-y-3">
                      {bootstrapStep === 1 ? (
                        <>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                Company Name
                              </label>
                              <input
                                type="text"
                                required
                                value={entName}
                                onFocus={() => setIsInputFocused(true)}
                                onBlur={() => setIsInputFocused(false)}
                                onChange={(e) => {
                                  setEntName(e.target.value);
                                  pulseWave(0.15);
                                }}
                                placeholder="Acme Holdings Corp."
                                className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                PBX Site Location
                              </label>
                              <input
                                type="text"
                                required
                                value={pbxLocation}
                                onFocus={() => setIsInputFocused(true)}
                                onBlur={() => setIsInputFocused(false)}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setPbxLocation(val);
                                  pulseWave(0.15);
                                  if (!areaCodeTouched) {
                                    const inferred = inferAreaCodeFromLocation(val);
                                    if (inferred) setPbxHomeAreaCode(inferred);
                                  }
                                }}
                                placeholder="Manila HQ"
                                className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                              />
                            </div>
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-slate-700 mb-1">
                              PH Home Area Code (Local vs. NDD)
                            </label>
                            <select
                              value={pbxHomeAreaCode}
                              onChange={(e) => {
                                setAreaCodeTouched(true);
                                setPbxHomeAreaCode(e.target.value);
                              }}
                              className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                            >
                              {availableAreaCodes.map((a) => (
                                <option key={a.area_code} value={a.area_code}>
                                  {a.area_code} — {a.area_name} ({a.subscriber_length}-digit)
                                </option>
                              ))}
                            </select>
                          </div>

                          <div className="grid grid-cols-3 gap-2.5">
                            <div className="col-span-2">
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                MiVoice Business IP
                              </label>
                              <input
                                type="text"
                                required
                                value={pbxIpAddress}
                                onFocus={() => setIsInputFocused(true)}
                                onBlur={() => setIsInputFocused(false)}
                                onChange={(e) => setPbxIpAddress(e.target.value)}
                                placeholder="192.168.10.10"
                                className="w-full px-3 py-2 text-xs font-mono text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                SMDR Port
                              </label>
                              <input
                                type="number"
                                required
                                min={1}
                                max={65535}
                                value={pbxSmdrPort}
                                onFocus={() => setIsInputFocused(true)}
                                onBlur={() => setIsInputFocused(false)}
                                onChange={(e) => setPbxSmdrPort(e.target.value)}
                                className="w-full px-3 py-2 text-xs font-mono tabular-nums text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                              />
                            </div>
                          </div>

                          <label className="flex items-start gap-2 text-[11px] text-slate-600 cursor-pointer select-none pt-0.5 leading-snug">
                            <input
                              type="checkbox"
                              checked={clearSampleCalls}
                              onChange={(e) => setClearSampleCalls(e.target.checked)}
                              className="mt-0.5 rounded accent-[#008989]"
                            />
                            <span>
                              Start clean for production (clear demo calls &amp; sample directory while keeping tariffs &amp; PH area codes)
                            </span>
                          </label>

                          {error && (
                            <div
                              role="alert"
                              className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2"
                            >
                              {error}
                            </div>
                          )}

                          <button
                            type="button"
                            onClick={handleAdvanceBootstrapStep}
                            className="w-full py-2.5 px-4 rounded-xl text-sm font-semibold text-white bg-[#008989] hover:bg-[#007474] transition-colors cursor-pointer whitespace-nowrap"
                          >
                            Continue to Admin Account
                          </button>
                        </>
                      ) : (
                        <>
                          <div className="grid grid-cols-2 gap-2.5">
                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                Full Name
                              </label>
                              <input
                                type="text"
                                required
                                value={fullName}
                                onFocus={() => setIsInputFocused(true)}
                                onBlur={() => setIsInputFocused(false)}
                                onChange={(e) => setFullName(e.target.value)}
                                placeholder="Juan Dela Cruz"
                                className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                              />
                            </div>
                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                Email
                              </label>
                              <input
                                type="email"
                                required
                                value={email}
                                onFocus={() => setIsInputFocused(true)}
                                onBlur={() => setIsInputFocused(false)}
                                onChange={(e) => setEmail(e.target.value)}
                                placeholder="admin@company.com"
                                className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                              />
                            </div>
                          </div>

                          <div>
                            <label className="block text-xs font-medium text-slate-700 mb-1">
                              Username
                            </label>
                            <input
                              type="text"
                              required
                              value={username}
                              onFocus={() => setIsInputFocused(true)}
                              onBlur={() => setIsInputFocused(false)}
                              onChange={(e) => setUsername(e.target.value)}
                              className="w-full px-3 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                            />
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                Password
                              </label>
                              <div className="relative">
                                <input
                                  type={showPassword ? 'text' : 'password'}
                                  required
                                  value={password}
                                  onFocus={() => setIsInputFocused(true)}
                                  onBlur={() => setIsInputFocused(false)}
                                  onChange={(e) => setPassword(e.target.value)}
                                  placeholder="Min. 8 chars"
                                  className="w-full pl-3 pr-9 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                                />
                                <button
                                  type="button"
                                  onClick={() => setShowPassword((s) => !s)}
                                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                                >
                                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                                </button>
                              </div>
                            </div>

                            <div>
                              <label className="block text-xs font-medium text-slate-700 mb-1">
                                Confirm Password
                              </label>
                              <div className="relative">
                                <input
                                  type={showConfirmPassword ? 'text' : 'password'}
                                  required
                                  value={confirmPassword}
                                  onFocus={() => setIsInputFocused(true)}
                                  onBlur={() => setIsInputFocused(false)}
                                  onChange={(e) => setConfirmPassword(e.target.value)}
                                  className="w-full pl-3 pr-9 py-2 text-xs text-slate-900 bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008989]"
                                />
                                <button
                                  type="button"
                                  onClick={() => setShowConfirmPassword((s) => !s)}
                                  aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                                >
                                  {showConfirmPassword ? (
                                    <EyeOff className="w-3.5 h-3.5" />
                                  ) : (
                                    <Eye className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              </div>
                            </div>
                          </div>

                          {error && (
                            <div
                              role="alert"
                              className="text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2"
                            >
                              {error}
                            </div>
                          )}

                          <div className="flex items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => {
                                setError('');
                                setBootstrapStep(1);
                              }}
                              className="py-2.5 px-3.5 rounded-xl text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              Back
                            </button>
                            <button
                              type="submit"
                              disabled={submitting}
                              className="flex-1 py-2.5 px-4 rounded-xl text-xs sm:text-sm font-semibold text-white bg-[#008989] hover:bg-[#007474] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
                            >
                              {submitting ? 'Commissioning...' : 'Claim Admin & Launch'}
                            </button>
                          </div>
                        </>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setError('');
                          setScreenView('login');
                        }}
                        className="w-full text-xs font-medium text-slate-500 hover:text-slate-900 pt-0.5 transition-colors cursor-pointer"
                      >
                        Already have an account? Sign in
                      </button>
                    </form>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Subtle Grounded Attribution Under Studio Hardware */}
      <div className="relative z-10 mt-10 md:mt-16 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
        <span>Mitel MiVoice Business Call Accounting</span>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          onClick={toggleHandset}
          className="hover:text-teal-700 dark:hover:text-teal-300 transition-colors cursor-pointer"
        >
          {offHook ? 'Place handset on cradle' : 'Click handset to lift'}
        </button>
      </div>
    </div>
  );
}
