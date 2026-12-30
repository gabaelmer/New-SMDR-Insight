import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useReducedMotion } from '../hooks/useReducedMotion.ts';
import { useTelephoneAudio } from '../hooks/useTelephoneAudio.ts';
import { useTelephoneState, type AuthSequencePhase } from '../hooks/useTelephoneState.ts';
import { apiFetch, setAuthToken } from '../lib/api.ts';
import type { SessionUser } from '../types/smdr.ts';
import { LoginForm, type AreaCodeOption } from './login/LoginForm.tsx';
import type { ScreenRectSnapshot } from './login/LoginDashboardTransition.tsx';
import { usePhysicalKeypad } from './login/TelephoneKeypad.tsx';
import { TelephoneShell } from './login/TelephoneShell.tsx';
import { TouchscreenDisplay } from './login/TouchscreenDisplay.tsx';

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
    if (typeof window === 'undefined' || !window.localStorage) {
      return { username: '', remembered: false };
    }
    const saved = window.localStorage.getItem(REMEMBERED_USERNAME_KEY);
    if (saved && saved.trim().length > 0) {
      return { username: saved.trim(), remembered: true };
    }
  } catch {
    // Ignore storage access errors
  }
  return { username: '', remembered: false };
}

function saveRememberedUsername(username: string, remembered: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (remembered && username.trim()) {
      window.localStorage.setItem(REMEMBERED_USERNAME_KEY, username.trim());
    } else {
      window.localStorage.removeItem(REMEMBERED_USERNAME_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TypeError') return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('unable to connect') ||
    msg.includes('request failed (502)') ||
    msg.includes('request failed (503)') ||
    msg.includes('request failed (504)')
  );
}

function measureScreenRect(el: HTMLDivElement | null): ScreenRectSnapshot | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  try {
    const rect = el.getBoundingClientRect();
    if (
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.left) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return null;
    }
    return { top: rect.top, left: rect.left, width: rect.width, height: rect.height };
  } catch {
    return null;
  }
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

export function AuthGate({
  needsBootstrap,
  envPasscodeActive = false,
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
  const availableAreaCodes =
    areaCodes && areaCodes.length > 0 ? areaCodes : FALLBACK_PH_AREA_CODES;
  const initialRemembered = readRememberedUsername();

  const [mode, setMode] = useState<'login' | 'bootstrap'>(needsBootstrap ? 'bootstrap' : 'login');
  const [username, setUsername] = useState(initialRemembered.username);
  const [rememberMe, setRememberMe] = useState(initialRemembered.remembered);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);

  // Commissioning wizard fields
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [entName, setEntName] = useState(needsBootstrap ? '' : enterpriseName);
  const [pbxLocation, setPbxLocation] = useState(needsBootstrap ? '' : defaultPbxLocation || '');
  const [pbxHomeAreaCode, setPbxHomeAreaCode] = useState(defaultPbxHomeAreaCode || '02');
  const [areaCodeTouched, setAreaCodeTouched] = useState(false);
  const [pbxIpAddress, setPbxIpAddress] = useState(defaultPbxIpAddress || '192.168.10.10');
  const [pbxSmdrPort, setPbxSmdrPort] = useState(String(defaultPbxSmdrPort || 1752));
  const [clearSampleCalls, setClearSampleCalls] = useState(true);

  // Hardware & Auth feedback state
  const [error, setError] = useState('');
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [shakeKey, setShakeKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [authPhase, setAuthPhase] = useState<AuthSequencePhase>('idle');
  const [offHook, setOffHook] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [isInputFocused, setIsInputFocused] = useState(false);
  const [activityTick, setActivityTick] = useState(0);

  const touchscreenRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const errorResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reducedMotion = useReducedMotion();
  const audio = useTelephoneAudio();

  const { ledState, pulseInteraction } = useTelephoneState({
    offHook,
    isSleeping: false,
    authPhase,
  });

  useEffect(() => {
    if (
      mode === 'login' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(pointer: fine)').matches
    ) {
      (initialRemembered.remembered ? passwordInputRef : usernameInputRef).current?.focus({
        preventScroll: true,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setForgotOpen(false);
    setCapsLockOn(false);
  }, [mode]);

  useEffect(() => {
    if (offHook) {
      usernameInputRef.current?.focus();
    }
  }, [offHook]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (errorResetTimerRef.current) clearTimeout(errorResetTimerRef.current);
    };
  }, []);

  const clearErrorState = useCallback(() => {
    setError('');
    setConnectionFailed(false);
    setAuthPhase((cur) => (cur === 'error' ? 'idle' : cur));
  }, []);

  const triggerError = useCallback(
    (message: string, isConnFailure = false) => {
      setError(message);
      setConnectionFailed(isConnFailure);
      setAuthPhase('error');
      setShakeKey((k) => k + 1);
      audio.playAuthError();
      if (errorResetTimerRef.current) clearTimeout(errorResetTimerRef.current);
      if (!isConnFailure) {
        errorResetTimerRef.current = setTimeout(() => {
          setAuthPhase((cur) => (cur === 'error' ? 'idle' : cur));
        }, 1800);
      }
    },
    [audio]
  );

  const handleToggleOffHook = useCallback(() => {
    setOffHook((prev) => {
      const next = !prev;
      if (next) {
        audio.playPickup();
      } else {
        audio.playReturn();
      }
      return next;
    });
    pulseInteraction(0.65);
  }, [audio, pulseInteraction]);

  const keypad = usePhysicalKeypad({
    offHook,
    soundEnabled: audio.soundEnabled,
    onToggleOffHook: handleToggleOffHook,
    onInteraction: pulseInteraction,
  });

  const handleActivity = useCallback(() => {
    setActivityTick((t) => t + 1);
    pulseInteraction(0.18);
  }, [pulseInteraction]);

  const executeAuthSubmit = useCallback(async () => {
    if (submittingRef.current || authPhase === 'success') return;
    clearErrorState();
    if (errorResetTimerRef.current) clearTimeout(errorResetTimerRef.current);

    if (mode === 'bootstrap') {
      if (password !== confirmPassword) {
        triggerError('Passwords do not match.');
        return;
      }
      if (password.length < 8) {
        triggerError('Password must be at least 8 characters.');
        return;
      }
      const trimmedPort = pbxSmdrPort.trim();
      const parsedPort = Number(trimmedPort);
      if (!trimmedPort || !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        triggerError('SMDR TCP port must be a whole number between 1 and 65535.');
        return;
      }
    }

    submittingRef.current = true;
    setSubmitting(true);
    setAuthPhase('authenticating');

    try {
      if (mode === 'bootstrap') {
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
              pbxSmdrPort: Number(pbxSmdrPort.trim()),
              clearSampleCalls,
            }),
          }
        );
        if (!mountedRef.current) return;
        const screenRect = measureScreenRect(touchscreenRef.current);
        setAuthToken(res.token);
        setAuthPhase('success');
        audio.playAuthSuccess();
        onAuthenticated(res.user, res.enterpriseName ?? entName, screenRect);
      } else {
        const res = await apiFetch<{ token: string; user: SessionUser }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password, rememberMe }),
        });
        if (!mountedRef.current) return;
        saveRememberedUsername(username, rememberMe);
        const screenRect = measureScreenRect(touchscreenRef.current);
        setAuthToken(res.token);
        setAuthPhase('success');
        audio.playAuthSuccess();
        onAuthenticated(res.user, undefined, screenRect);
      }
    } catch (err) {
      submittingRef.current = false;
      if (!mountedRef.current) return;
      if (isNetworkFailure(err)) {
        triggerError('Unable to connect to the server. Please try again.', true);
      } else {
        const fallback = mode === 'bootstrap' ? 'Setup failed.' : 'Invalid credentials.';
        const msg = err instanceof Error && err.message.trim() ? err.message.trim() : fallback;
        triggerError(msg, false);
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }, [
    authPhase,
    clearErrorState,
    mode,
    password,
    confirmPassword,
    triggerError,
    username,
    fullName,
    email,
    entName,
    pbxLocation,
    pbxHomeAreaCode,
    pbxIpAddress,
    pbxSmdrPort,
    clearSampleCalls,
    rememberMe,
    audio,
    onAuthenticated,
  ]);

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void executeAuthSubmit();
  }

  function handleSoftkeyClear() {
    if (submittingRef.current || authPhase === 'success') return;
    setUsername('');
    setPassword('');
    setConfirmPassword('');
    setCapsLockOn(false);
    clearErrorState();
    audio.playTouchClick();
    usernameInputRef.current?.focus();
  }

  function handleSoftkeyHelp() {
    audio.playTouchClick();
    setForgotOpen((prev) => !prev);
  }

  function handleSoftkeyTogglePassword() {
    audio.playTouchClick();
    setShowPassword((prev) => !prev);
  }

  return (
    <TelephoneShell
      mode={mode}
      offHook={offHook}
      hovered={hovered}
      authPhase={transitioningToDashboard ? 'success' : authPhase}
      ledState={transitioningToDashboard ? 'success' : ledState}
      connectionFailed={connectionFailed}
      shakeTick={shakeKey}
      reducedMotion={reducedMotion}
      transitioningToDashboard={transitioningToDashboard}
      enteringFromLogout={enteringFromLogout}
      keypad={keypad}
      onHoverChange={setHovered}
      onToggleOffHook={handleToggleOffHook}
    >
      <TouchscreenDisplay
        mode={mode}
        authPhase={transitioningToDashboard ? 'success' : authPhase}
        connectionFailed={connectionFailed}
        offHook={offHook}
        isInputFocused={isInputFocused}
        activityTick={activityTick}
        shakeTick={shakeKey}
        submitting={submitting}
        showPassword={showPassword}
        soundEnabled={audio.soundEnabled}
        darkMode={darkMode}
        keyStatus={keypad.status}
        reducedMotion={reducedMotion}
        touchscreenRef={touchscreenRef}
        transitioningToDashboard={transitioningToDashboard}
        enteringFromLogout={enteringFromLogout}
        onToggleSound={audio.toggleSound}
        onToggleColorMode={
          onToggleColorMode
            ? () => {
                audio.playTouchClick();
                onToggleColorMode();
              }
            : undefined
        }
        onSoftkeySubmit={() => formRef.current?.requestSubmit()}
        onSoftkeyTogglePassword={handleSoftkeyTogglePassword}
        onSoftkeyClear={handleSoftkeyClear}
        onSoftkeyHelp={handleSoftkeyHelp}
      >
        <LoginForm
          mode={mode}
          needsBootstrap={needsBootstrap}
          envPasscodeActive={envPasscodeActive}
          enterpriseName={enterpriseName}
          sessionNotice={sessionNotice}
          availableAreaCodes={availableAreaCodes}
          username={username}
          password={password}
          confirmPassword={confirmPassword}
          rememberMe={rememberMe}
          showPassword={showPassword}
          showConfirmPassword={showConfirmPassword}
          forgotOpen={forgotOpen}
          capsLockOn={capsLockOn}
          fullName={fullName}
          email={email}
          entName={entName}
          pbxLocation={pbxLocation}
          pbxHomeAreaCode={pbxHomeAreaCode}
          pbxIpAddress={pbxIpAddress}
          pbxSmdrPort={pbxSmdrPort}
          clearSampleCalls={clearSampleCalls}
          authPhase={transitioningToDashboard ? 'success' : authPhase}
          submitting={submitting}
          error={error}
          connectionFailed={connectionFailed}
          reducedMotion={reducedMotion}
          formRef={formRef}
          usernameInputRef={usernameInputRef}
          passwordInputRef={passwordInputRef}
          onModeChange={(nextMode) => {
            if (submittingRef.current || authPhase === 'success') return;
            clearErrorState();
            setMode(nextMode);
          }}
          onUsernameChange={(val) => {
            clearErrorState();
            setUsername(val);
          }}
          onPasswordChange={(val) => {
            clearErrorState();
            setPassword(val);
          }}
          onConfirmPasswordChange={(val) => {
            clearErrorState();
            setConfirmPassword(val);
          }}
          onRememberMeChange={(checked) => {
            audio.playTouchClick();
            setRememberMe(checked);
            saveRememberedUsername(username, checked);
          }}
          onToggleShowPassword={() => setShowPassword((prev) => !prev)}
          onToggleShowConfirmPassword={() => setShowConfirmPassword((prev) => !prev)}
          onToggleForgot={() => setForgotOpen((prev) => !prev)}
          onCapsLockChange={setCapsLockOn}
          onFullNameChange={setFullName}
          onEmailChange={setEmail}
          onEntNameChange={setEntName}
          onPbxLocationChange={(val) => {
            setPbxLocation(val);
            if (!areaCodeTouched) {
              const inferred = inferAreaCodeFromLocation(val);
              if (inferred) setPbxHomeAreaCode(inferred);
            }
          }}
          onPbxHomeAreaCodeChange={(val) => {
            setAreaCodeTouched(true);
            setPbxHomeAreaCode(val);
          }}
          onPbxIpAddressChange={setPbxIpAddress}
          onPbxSmdrPortChange={setPbxSmdrPort}
          onClearSampleCallsChange={setClearSampleCalls}
          onInputFocusChange={setIsInputFocused}
          onActivity={handleActivity}
          onRetry={() => void executeAuthSubmit()}
          onSubmit={handleFormSubmit}
        />
      </TouchscreenDisplay>
    </TelephoneShell>
  );
}
