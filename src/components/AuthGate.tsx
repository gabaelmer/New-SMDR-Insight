import { ArrowLeft, Eye, EyeOff, KeyRound, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useIdleDetection } from '../hooks/useIdleDetection.ts';
import { useReducedMotion } from '../hooks/useReducedMotion.ts';
import { useTelephoneAudio } from '../hooks/useTelephoneAudio.ts';
import { useTelephoneState, type AuthSequencePhase } from '../hooks/useTelephoneState.ts';
import { apiFetch, setAuthToken } from '../lib/api.ts';
import type { SessionUser } from '../types/smdr.ts';
import { LoginForm } from './login/LoginForm.tsx';
import type { ScreenRectSnapshot } from './login/LoginDashboardTransition.tsx';
import { TelephoneKeypad } from './login/TelephoneKeypad.tsx';
import { TelephoneShell } from './login/TelephoneShell.tsx';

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
  return { username: '', remembered: false };
}

function formatAuthError(err: unknown): string {
  if (err instanceof TypeError) {
    return 'Unable to connect to the server. Please try again.';
  }
  if (err instanceof Error) {
    const msg = err.message.trim();
    if (!msg || /failed to fetch|networkerror|load failed|network request failed/i.test(msg)) {
      return 'Unable to connect to the server. Please try again.';
    }
    return msg;
  }
  return 'Authentication failed.';
}

export interface AuthGateProps {
  needsBootstrap: boolean;
  envPasscodeActive?: boolean;
  enterpriseName?: string;
  defaultPbxLocation?: string;
  defaultPbxHomeAreaCode?: string;
  defaultPbxIpAddress?: string;
  defaultPbxSmdrPort?: number;
  areaCodes?: AreaCodeOption[];
  sessionNotice?: string;
  darkMode?: boolean;
  transitioningToDashboard?: boolean;
  enteringFromLogout?: boolean;
  onToggleColorMode?: () => void;
  onAuthenticated: (
    user: SessionUser,
    enterpriseName?: string,
    screenRect?: ScreenRectSnapshot | null
  ) => void;
}

type ScreenView = 'login' | 'bootstrap' | 'forgot' | 'dialer';

export function AuthGate({
  needsBootstrap,
  enterpriseName = '',
  defaultPbxLocation,
  defaultPbxHomeAreaCode,
  defaultPbxIpAddress,
  defaultPbxSmdrPort,
  areaCodes,
  sessionNotice,
  darkMode = false,
  transitioningToDashboard = false,
  enteringFromLogout = false,
  onToggleColorMode,
  onAuthenticated,
}: AuthGateProps) {
  const availableAreaCodes = areaCodes && areaCodes.length > 0 ? areaCodes : FALLBACK_PH_AREA_CODES;
  const initialRemembered = readRememberedUsername();

  const [screenView, setScreenView] = useState<ScreenView>(needsBootstrap ? 'bootstrap' : 'login');
  const [bootstrapStep, setBootstrapStep] = useState<1 | 2>(1);

  const [username, setUsername] = useState(initialRemembered.username);
  const [rememberMe, setRememberMe] = useState(initialRemembered.remembered);
  const [password, setPassword] = useState('');

  // First-time commissioning wizard state (only active when needsBootstrap === true)
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [entName, setEntName] = useState(needsBootstrap ? '' : enterpriseName);
  const [pbxLocation, setPbxLocation] = useState(needsBootstrap ? '' : defaultPbxLocation || '');
  const [pbxHomeAreaCode, setPbxHomeAreaCode] = useState(defaultPbxHomeAreaCode || '02');
  const [areaCodeTouched, setAreaCodeTouched] = useState(false);
  const [pbxIpAddress, setPbxIpAddress] = useState(defaultPbxIpAddress || '192.168.10.10');
  const [pbxSmdrPort, setPbxSmdrPort] = useState(String(defaultPbxSmdrPort || 1752));
  const [clearSampleCalls, setClearSampleCalls] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showBootstrapPassword, setShowBootstrapPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [error, setError] = useState('');
  const [shakeKey, setShakeKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [authPhase, setAuthPhase] = useState<AuthSequencePhase>('idle');

  const [offHook, setOffHook] = useState(false);
  const [isInputFocused, setIsInputFocused] = useState(false);

  const keypadButtonRef = useRef<HTMLButtonElement | null>(null);
  const screenSurfaceRef = useRef<HTMLDivElement | null>(null);
  const errorResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reducedMotion = useReducedMotion();
  const audio = useTelephoneAudio();

  const hasEnteredCredentials =
    username.trim().length > 0 || password.length > 0 || submitting || authPhase === 'authenticating';

  // Optional Display Sleep Mode (auto-idle disabled by default; manual standby available when fields are empty)
  const { isSleeping, wake, triggerSleep } = useIdleDetection({
    enabled: false,
    suppressed: hasEnteredCredentials || isInputFocused || screenView === 'bootstrap',
  });

  const { ledState, waveEnergyRef, pulseInteraction } = useTelephoneState({
    offHook,
    isSleeping,
    authPhase,
  });

  useEffect(() => {
    return () => {
      if (errorResetTimerRef.current) clearTimeout(errorResetTimerRef.current);
    };
  }, []);

  function triggerErrorFeedback(message: string) {
    setError(message);
    setAuthPhase('error');
    setShakeKey((k) => k + 1);
    audio.playAuthError();
    if (errorResetTimerRef.current) clearTimeout(errorResetTimerRef.current);
    errorResetTimerRef.current = setTimeout(() => {
      setAuthPhase((cur) => (cur === 'error' ? 'idle' : cur));
    }, 1500);
  }

  function handleToggleHook() {
    const next = !offHook;
    setOffHook(next);
    if (isSleeping) wake();
    pulseInteraction(0.65);
    if (next) {
      audio.playPickup();
    } else {
      audio.playReturn();
    }
  }

  function handleToggleKeypad() {
    if (isSleeping) wake();
    audio.playTouchClick();
    pulseInteraction(0.45);
    setError('');
    setScreenView((prev) => (prev === 'dialer' ? (needsBootstrap ? 'bootstrap' : 'login') : 'dialer'));
  }

  function handleCloseKeypad() {
    audio.playTouchClick();
    setScreenView(needsBootstrap ? 'bootstrap' : 'login');
    requestAnimationFrame(() => {
      keypadButtonRef.current?.focus();
    });
  }

  function handleToggleSleep() {
    audio.playTouchClick();
    if (isSleeping) {
      wake();
    } else if (!hasEnteredCredentials) {
      triggerSleep();
    }
  }

  function handleAdvanceBootstrapStep() {
    setError('');
    if (!entName.trim() || entName.trim().length < 2) {
      triggerErrorFeedback('Please enter your company or organization name.');
      return;
    }
    if (!pbxLocation.trim() || pbxLocation.trim().length < 2) {
      triggerErrorFeedback('Please enter the primary MiVoice Business site location.');
      return;
    }
    if (!pbxIpAddress.trim() || pbxIpAddress.trim().length < 3) {
      triggerErrorFeedback('Please enter a valid MiVoice Business IP address or hostname.');
      return;
    }
    const parsedPort = Number(pbxSmdrPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      triggerErrorFeedback('SMDR port must be between 1 and 65535.');
      return;
    }
    pulseInteraction(0.45);
    setBootstrapStep(2);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (submitting || authPhase === 'success') return;

    setError('');
    if (errorResetTimerRef.current) clearTimeout(errorResetTimerRef.current);
    pulseInteraction(0.6);

    if (screenView === 'bootstrap') {
      if (password !== confirmPassword) {
        triggerErrorFeedback('Passwords do not match.');
        return;
      }
      if (password.length < 8) {
        triggerErrorFeedback('Password must be at least 8 characters.');
        return;
      }
    }

    setSubmitting(true);
    setAuthPhase('authenticating');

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
        const rect = screenSurfaceRef.current?.getBoundingClientRect();
        const screenRect: ScreenRectSnapshot | null =
          rect && rect.width > 0 && rect.height > 0
            ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
            : null;
        setAuthToken(res.token);
        setAuthPhase('success');
        audio.playAuthSuccess();
        onAuthenticated(res.user, res.enterpriseName ?? entName, screenRect);
      } else {
        const res = await apiFetch<{ token: string; user: SessionUser }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password, rememberMe }),
        });
        try {
          if (rememberMe && username.trim()) {
            window.localStorage.setItem(REMEMBERED_USERNAME_KEY, username.trim());
          } else {
            window.localStorage.removeItem(REMEMBERED_USERNAME_KEY);
          }
        } catch {
          // Ignore storage errors
        }
        const rect = screenSurfaceRef.current?.getBoundingClientRect();
        const screenRect: ScreenRectSnapshot | null =
          rect && rect.width > 0 && rect.height > 0
            ? { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
            : null;
        setAuthToken(res.token);
        setAuthPhase('success');
        audio.playAuthSuccess();
        onAuthenticated(res.user, undefined, screenRect);
      }
    } catch (err) {
      triggerErrorFeedback(formatAuthError(err));
    } finally {
      setSubmitting(false);
    }
  }

  const bootstrapInputClass = darkMode
    ? 'w-full px-3 py-2 text-xs text-slate-100 bg-slate-900/90 border border-slate-700 rounded-xl focus:outline-none focus:border-[#14B8A6]'
    : 'w-full px-3 py-2 text-xs text-[#102033] bg-white border border-slate-300 rounded-xl focus:outline-none focus:border-[#008F8C]';

  const bootstrapLabelClass = darkMode
    ? 'block text-xs font-medium text-slate-300 mb-1'
    : 'block text-xs font-medium text-slate-700 mb-1';

  return (
    <TelephoneShell
      darkMode={darkMode}
      offHook={offHook}
      authPhase={transitioningToDashboard ? 'success' : authPhase}
      ledState={transitioningToDashboard ? 'success' : ledState}
      isSleeping={isSleeping}
      canSleep={!hasEnteredCredentials && screenView !== 'bootstrap'}
      soundEnabled={audio.soundEnabled}
      keypadOpen={screenView === 'dialer'}
      isInputFocused={isInputFocused}
      reducedMotion={reducedMotion}
      waveEnergyRef={waveEnergyRef}
      keypadButtonRef={keypadButtonRef}
      screenSurfaceRef={screenSurfaceRef}
      transitioningToDashboard={transitioningToDashboard}
      enteringFromLogout={enteringFromLogout}
      onToggleHook={handleToggleHook}
      onToggleSound={audio.toggleSound}
      onToggleColorMode={
        onToggleColorMode
          ? () => {
              audio.playTouchClick();
              onToggleColorMode();
            }
          : undefined
      }
      onToggleKeypad={handleToggleKeypad}
      onToggleSleep={handleToggleSleep}
      onWake={wake}
      onHandsetDragMotion={() => pulseInteraction(0.28)}
    >
      {/* VIEW 1: STANDARD SIGN IN */}
      {screenView === 'login' && (
        <LoginForm
          username={username}
          password={password}
          rememberMe={rememberMe}
          darkScreen={darkMode}
          reducedMotion={reducedMotion}
          authPhase={authPhase}
          submitting={submitting}
          error={error}
          shakeKey={shakeKey}
          sessionNotice={sessionNotice}
          needsBootstrap={needsBootstrap}
          onUsernameChange={(val) => {
            setUsername(val);
            if (error) setError('');
            pulseInteraction(0.16);
          }}
          onPasswordChange={(val) => {
            // Strictly silent on password input (no DTMF/audio cues)
            setPassword(val);
            if (error) setError('');
            pulseInteraction(0.16);
          }}
          onRememberMeChange={(checked) => {
            audio.playTouchClick();
            setRememberMe(checked);
            pulseInteraction(0.2);
          }}
          onInputFocusChange={setIsInputFocused}
          onOpenForgot={() => {
            audio.playTouchClick();
            setError('');
            pulseInteraction(0.35);
            setScreenView('forgot');
          }}
          onOpenBootstrap={
            needsBootstrap
              ? () => {
                  audio.playTouchClick();
                  setError('');
                  setScreenView('bootstrap');
                }
              : undefined
          }
          onSubmit={handleSubmit}
        />
      )}

      {/* VIEW 2: CREDENTIAL RECOVERY (NO SENSITIVE SERVER DETAILS) */}
      {screenView === 'forgot' && (
        <div className="ui-view-enter space-y-4">
          <div className="flex items-center gap-2">
            <KeyRound className={`w-5 h-5 ${darkMode ? 'text-[#14B8A6]' : 'text-[#008F8C]'}`} />
            <h1
              className={`font-display text-xl font-bold ${
                darkMode ? 'text-slate-100' : 'text-[#102033]'
              }`}
            >
              Password Assistance
            </h1>
          </div>

          <p
            className={`text-xs leading-relaxed ${
              darkMode ? 'text-slate-300' : 'text-slate-600'
            }`}
          >
            SMDR Insight manages user accounts locally on your organization&apos;s appliance and does not send password reset links over external networks.
          </p>

          <div
            className={`space-y-2 rounded-xl border p-3.5 text-xs ${
              darkMode
                ? 'bg-slate-900/75 border-slate-700/80 text-slate-300'
                : 'bg-slate-50 border-slate-200 text-slate-700'
            }`}
          >
            <p className={`font-semibold ${darkMode ? 'text-slate-100' : 'text-[#102033]'}`}>
              Need access restored?
            </p>
            <p className="leading-relaxed">
              Contact your designated System Administrator or IT helpdesk to reset your account credentials.
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              audio.playTouchClick();
              setScreenView('login');
            }}
            className={`w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl text-sm font-semibold transition-colors cursor-pointer whitespace-nowrap ${
              darkMode
                ? 'bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700'
                : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
            }`}
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to sign in</span>
          </button>
        </div>
      )}

      {/* VIEW 3: INTERACTIVE TELEPHONE KEYPAD */}
      {screenView === 'dialer' && (
        <TelephoneKeypad
          darkScreen={darkMode}
          reducedMotion={reducedMotion}
          onDigitPress={(digit) => {
            audio.playDtmf(digit);
            pulseInteraction(0.55);
          }}
          onApplyToUsername={(digits) => {
            setUsername(digits);
            setError('');
          }}
          onClose={handleCloseKeypad}
        />
      )}

      {/* VIEW 4: FIRST-TIME COMMISSIONING WIZARD (ONLY ON UNCOMMISSIONED INSTALL) */}
      {screenView === 'bootstrap' && (
        <div className="ui-view-enter">
          <div className="flex items-start justify-between gap-2 mb-3">
            <div>
              <div
                className={`flex items-center gap-1.5 text-xs font-semibold ${
                  darkMode ? 'text-[#14B8A6]' : 'text-[#008F8C]'
                }`}
              >
                <ShieldCheck className="w-4 h-4" />
                <span>First-Time Commissioning</span>
              </div>
              <h1
                className={`font-display text-xl font-bold mt-0.5 ${
                  darkMode ? 'text-slate-100' : 'text-[#102033]'
                }`}
              >
                {bootstrapStep === 1 ? 'Site & MiVoice Business' : 'Super Administrator'}
              </h1>
            </div>
            <span
              className={`text-xs font-medium tabular-nums shrink-0 pt-0.5 ${
                darkMode ? 'text-slate-400' : 'text-slate-500'
              }`}
            >
              Step {bootstrapStep} of 2
            </span>
          </div>

          <form onSubmit={handleSubmit} className="space-y-3">
            {bootstrapStep === 1 ? (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className={bootstrapLabelClass}>Company Name</label>
                    <input
                      type="text"
                      required
                      value={entName}
                      onFocus={() => setIsInputFocused(true)}
                      onBlur={() => setIsInputFocused(false)}
                      onChange={(e) => {
                        setEntName(e.target.value);
                        pulseInteraction(0.15);
                      }}
                      placeholder="Acme Holdings Corp."
                      className={bootstrapInputClass}
                    />
                  </div>
                  <div>
                    <label className={bootstrapLabelClass}>PBX Site Location</label>
                    <input
                      type="text"
                      required
                      value={pbxLocation}
                      onFocus={() => setIsInputFocused(true)}
                      onBlur={() => setIsInputFocused(false)}
                      onChange={(e) => {
                        const val = e.target.value;
                        setPbxLocation(val);
                        pulseInteraction(0.15);
                        if (!areaCodeTouched) {
                          const inferred = inferAreaCodeFromLocation(val);
                          if (inferred) setPbxHomeAreaCode(inferred);
                        }
                      }}
                      placeholder="Manila HQ"
                      className={bootstrapInputClass}
                    />
                  </div>
                </div>

                <div>
                  <label className={bootstrapLabelClass}>PH Home Area Code (Local vs. NDD)</label>
                  <select
                    value={pbxHomeAreaCode}
                    onChange={(e) => {
                      setAreaCodeTouched(true);
                      setPbxHomeAreaCode(e.target.value);
                    }}
                    className={bootstrapInputClass}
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
                    <label className={bootstrapLabelClass}>MiVoice Business IP</label>
                    <input
                      type="text"
                      required
                      value={pbxIpAddress}
                      onFocus={() => setIsInputFocused(true)}
                      onBlur={() => setIsInputFocused(false)}
                      onChange={(e) => setPbxIpAddress(e.target.value)}
                      placeholder="192.168.10.10"
                      className={`${bootstrapInputClass} font-mono`}
                    />
                  </div>
                  <div>
                    <label className={bootstrapLabelClass}>SMDR Port</label>
                    <input
                      type="number"
                      required
                      min={1}
                      max={65535}
                      value={pbxSmdrPort}
                      onFocus={() => setIsInputFocused(true)}
                      onBlur={() => setIsInputFocused(false)}
                      onChange={(e) => setPbxSmdrPort(e.target.value)}
                      className={`${bootstrapInputClass} font-mono tabular-nums`}
                    />
                  </div>
                </div>

                <label
                  className={`flex items-start gap-2 text-[11px] cursor-pointer select-none pt-0.5 leading-snug ${
                    darkMode ? 'text-slate-300' : 'text-slate-600'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={clearSampleCalls}
                    onChange={(e) => setClearSampleCalls(e.target.checked)}
                    className="mt-0.5 rounded accent-[#008F8C]"
                  />
                  <span>
                    Start clean for production (clear demo calls &amp; sample directory while keeping tariffs &amp; PH area codes)
                  </span>
                </label>

                {error && (
                  <div
                    role="alert"
                    className={`text-xs font-medium rounded-xl px-3 py-2 border ${
                      darkMode
                        ? 'text-red-200 bg-red-950/70 border-red-700/70'
                        : 'text-red-700 bg-red-50 border-red-200'
                    }`}
                  >
                    {error}
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleAdvanceBootstrapStep}
                  className="w-full py-2.5 px-4 rounded-xl text-sm font-semibold text-white bg-[#008F8C] hover:bg-[#007674] transition-colors cursor-pointer whitespace-nowrap"
                >
                  Continue to Admin Account
                </button>
              </>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className={bootstrapLabelClass}>Full Name</label>
                    <input
                      type="text"
                      required
                      value={fullName}
                      onFocus={() => setIsInputFocused(true)}
                      onBlur={() => setIsInputFocused(false)}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder="Juan Dela Cruz"
                      className={bootstrapInputClass}
                    />
                  </div>
                  <div>
                    <label className={bootstrapLabelClass}>Email</label>
                    <input
                      type="email"
                      required
                      value={email}
                      onFocus={() => setIsInputFocused(true)}
                      onBlur={() => setIsInputFocused(false)}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="admin@company.com"
                      className={bootstrapInputClass}
                    />
                  </div>
                </div>

                <div>
                  <label className={bootstrapLabelClass}>Username</label>
                  <input
                    type="text"
                    required
                    value={username}
                    onFocus={() => setIsInputFocused(true)}
                    onBlur={() => setIsInputFocused(false)}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Choose administrator username"
                    className={bootstrapInputClass}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className={bootstrapLabelClass}>Password</label>
                    <div className="relative">
                      <input
                        type={showBootstrapPassword ? 'text' : 'password'}
                        required
                        value={password}
                        onFocus={() => setIsInputFocused(true)}
                        onBlur={() => setIsInputFocused(false)}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Min. 8 chars"
                        className={`${bootstrapInputClass} pr-9`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowBootstrapPassword((s) => !s)}
                        aria-label={showBootstrapPassword ? 'Hide password' : 'Show password'}
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                      >
                        {showBootstrapPassword ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className={bootstrapLabelClass}>Confirm Password</label>
                    <div className="relative">
                      <input
                        type={showConfirmPassword ? 'text' : 'password'}
                        required
                        value={confirmPassword}
                        onFocus={() => setIsInputFocused(true)}
                        onBlur={() => setIsInputFocused(false)}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className={`${bootstrapInputClass} pr-9`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowConfirmPassword((s) => !s)}
                        aria-label={
                          showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                        }
                        className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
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
                    className={`text-xs font-medium rounded-xl px-3 py-2 border ${
                      darkMode
                        ? 'text-red-200 bg-red-950/70 border-red-700/70'
                        : 'text-red-700 bg-red-50 border-red-200'
                    }`}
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
                    className={`py-2.5 px-3.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      darkMode
                        ? 'bg-slate-800 text-slate-200 hover:bg-slate-700'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={submitting || authPhase === 'success'}
                    className="flex-1 py-2.5 px-4 rounded-xl text-xs sm:text-sm font-semibold text-white bg-[#008F8C] hover:bg-[#007674] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    {submitting ? 'Commissioning…' : 'Claim Admin & Launch'}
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
              className={`w-full text-xs font-medium pt-0.5 transition-colors cursor-pointer ${
                darkMode
                  ? 'text-slate-400 hover:text-slate-200'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              Already have an account? Sign in
            </button>
          </form>
        </div>
      )}
    </TelephoneShell>
  );
}
