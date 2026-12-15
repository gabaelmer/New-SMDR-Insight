import { AlertTriangle, Check, Eye, EyeOff, Loader2, Lock, User } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';

interface LoginFormProps {
  username: string;
  password: string;
  rememberMe: boolean;
  darkScreen: boolean;
  reducedMotion: boolean;
  authPhase: AuthSequencePhase;
  submitting: boolean;
  error: string;
  shakeKey: number;
  sessionNotice?: string;
  needsBootstrap: boolean;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onRememberMeChange: (checked: boolean) => void;
  onInputFocusChange: (focused: boolean) => void;
  onOpenForgot: () => void;
  onOpenBootstrap?: () => void;
  onSubmit: (e: FormEvent) => void;
}

export function LoginForm({
  username,
  password,
  rememberMe,
  darkScreen,
  reducedMotion,
  authPhase,
  submitting,
  error,
  shakeKey,
  sessionNotice,
  needsBootstrap,
  onUsernameChange,
  onPasswordChange,
  onRememberMeChange,
  onInputFocusChange,
  onOpenForgot,
  onOpenBootstrap,
  onSubmit,
}: LoginFormProps) {
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);

  useEffect(() => {
    const handleWindowKey = (e: globalThis.KeyboardEvent) => {
      if (typeof e.getModifierState === 'function') {
        setCapsLockOn(e.getModifierState('CapsLock'));
      }
    };
    window.addEventListener('keydown', handleWindowKey);
    window.addEventListener('keyup', handleWindowKey);
    return () => {
      window.removeEventListener('keydown', handleWindowKey);
      window.removeEventListener('keyup', handleWindowKey);
    };
  }, []);

  function updateCapsLock(e: KeyboardEvent<HTMLInputElement>) {
    if (typeof e.getModifierState === 'function') {
      setCapsLockOn(e.getModifierState('CapsLock'));
    }
  }

  const isSuccess = authPhase === 'success';
  const isBusy = submitting || isSuccess;

  const inputBaseClass = darkScreen
    ? 'w-full py-2.5 text-sm text-slate-100 bg-slate-900/90 border border-slate-700 rounded-xl shadow-xs placeholder:text-slate-500 focus:outline-none focus:border-[#14B8A6] focus:ring-2 focus:ring-[#14B8A6]/25 transition-colors'
    : 'w-full py-2.5 text-sm text-[#102033] bg-white border border-slate-300 rounded-xl shadow-xs placeholder:text-slate-400 focus:outline-none focus:border-[#008F8C] focus:ring-2 focus:ring-[#008F8C]/20 transition-colors';

  return (
    <motion.div
      key={shakeKey}
      animate={
        shakeKey > 0 && !reducedMotion
          ? { x: [0, -7, 7, -5, 5, -2, 2, 0] }
          : { x: 0 }
      }
      transition={{ duration: 0.42, ease: 'easeInOut' }}
      className="ui-view-enter"
    >
      <div className="mb-5">
        <h1
          className={`font-display text-[28px] leading-tight font-bold tracking-tight ${
            darkScreen ? 'text-slate-100' : 'text-[#102033]'
          }`}
        >
          Sign in
        </h1>
      </div>

      {sessionNotice && !error && (
        <div
          className={`mb-4 text-xs rounded-xl px-3.5 py-2.5 border ${
            darkScreen
              ? 'text-amber-200 bg-amber-950/60 border-amber-700/60'
              : 'text-amber-900 bg-amber-50 border-amber-200'
          }`}
        >
          {sessionNotice}
        </div>
      )}

      <form onSubmit={onSubmit} className="space-y-4">
        {/* Username */}
        <div>
          <label
            htmlFor="smdr-login-username"
            className={`block text-sm font-medium mb-1.5 ${
              darkScreen ? 'text-slate-200' : 'text-slate-800'
            }`}
          >
            Username
          </label>
          <div className="relative">
            <User
              className={`w-[18px] h-[18px] pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 ${
                darkScreen ? 'text-slate-500' : 'text-slate-400'
              }`}
              aria-hidden="true"
            />
            <input
              id="smdr-login-username"
              type="text"
              required
              autoComplete="username"
              value={username}
              disabled={isBusy}
              onFocus={() => onInputFocusChange(true)}
              onBlur={() => onInputFocusChange(false)}
              onChange={(e) => onUsernameChange(e.target.value)}
              placeholder="Enter username"
              className={`${inputBaseClass} pl-11 pr-3.5`}
            />
          </div>
        </div>

        {/* Password */}
        <div>
          <label
            htmlFor="smdr-login-password"
            className={`block text-sm font-medium mb-1.5 ${
              darkScreen ? 'text-slate-200' : 'text-slate-800'
            }`}
          >
            Password
          </label>
          <div className="relative">
            <Lock
              className={`w-[18px] h-[18px] pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 ${
                darkScreen ? 'text-slate-500' : 'text-slate-400'
              }`}
              aria-hidden="true"
            />
            <input
              id="smdr-login-password"
              type={showPassword ? 'text' : 'password'}
              required
              autoComplete="current-password"
              value={password}
              disabled={isBusy}
              onFocus={() => onInputFocusChange(true)}
              onBlur={() => onInputFocusChange(false)}
              onKeyDown={updateCapsLock}
              onKeyUp={updateCapsLock}
              onChange={(e) => onPasswordChange(e.target.value)}
              placeholder="Enter password"
              className={`${inputBaseClass} pl-11 pr-11`}
            />
            <button
              type="button"
              onClick={() => setShowPassword((s) => !s)}
              disabled={isBusy}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className={`absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 rounded-lg transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-[#008F8C] ${
                darkScreen
                  ? 'text-slate-400 hover:text-slate-200 hover:bg-slate-800'
                  : 'text-slate-500 hover:text-slate-800 hover:bg-slate-100'
              }`}
            >
              {showPassword ? (
                <EyeOff className="w-[18px] h-[18px]" />
              ) : (
                <Eye className="w-[18px] h-[18px]" />
              )}
            </button>
          </div>

          {capsLockOn && (
            <div
              role="status"
              className={`mt-1.5 inline-flex items-center gap-1.5 text-xs font-medium ${
                darkScreen ? 'text-amber-300' : 'text-amber-700'
              }`}
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>Caps Lock is on</span>
            </div>
          )}
        </div>

        {/* Remember Me & Forgot Password */}
        <div className="flex items-center justify-between gap-3 pt-0.5">
          <label
            className={`inline-flex items-center gap-2 text-sm cursor-pointer select-none ${
              darkScreen ? 'text-slate-300' : 'text-slate-700'
            }`}
          >
            <span className="relative inline-flex items-center justify-center">
              <input
                type="checkbox"
                checked={rememberMe}
                disabled={isBusy}
                onChange={(e) => onRememberMeChange(e.target.checked)}
                className="peer sr-only"
              />
              <span
                className={`w-4 h-4 rounded border flex items-center justify-center transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-[#008F8C]/40 ${
                  rememberMe
                    ? 'bg-[#008F8C] border-[#008F8C]'
                    : darkScreen
                      ? 'border-slate-600 bg-slate-900'
                      : 'border-slate-300 bg-white'
                }`}
              >
                {rememberMe && (
                  <motion.span
                    initial={reducedMotion ? false : { scale: 0.5, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ duration: 0.14 }}
                  >
                    <Check className="w-3 h-3 text-white stroke-[3]" />
                  </motion.span>
                )}
              </span>
            </span>
            <span>Remember me</span>
          </label>

          <button
            type="button"
            disabled={isBusy}
            onClick={onOpenForgot}
            className={`relative text-sm font-medium transition-colors cursor-pointer whitespace-nowrap after:absolute after:left-0 after:right-0 after:-bottom-0.5 after:h-[1.5px] after:bg-current after:scale-x-0 hover:after:scale-x-100 after:origin-left after:transition-transform after:duration-200 ${
              darkScreen
                ? 'text-[#14B8A6] hover:text-teal-300'
                : 'text-[#008F8C] hover:text-[#006F6D]'
            }`}
          >
            Forgot password?
          </button>
        </div>

        {/* Accessible Inline Error Message */}
        {error && (
          <div
            role="alert"
            aria-live="assertive"
            className={`text-xs font-medium rounded-xl px-3.5 py-2.5 border ${
              darkScreen
                ? 'text-red-200 bg-red-950/70 border-red-700/70'
                : 'text-red-700 bg-red-50 border-red-200'
            }`}
          >
            {error}
          </div>
        )}

        {/* Coordinated Sign-In Button */}
        <button
          type="submit"
          disabled={isBusy}
          className={`w-full py-3 px-4 rounded-xl text-[15px] font-semibold text-white inline-flex items-center justify-center gap-2 transition-all cursor-pointer whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#14B8A6] ${
            isSuccess
              ? 'bg-emerald-600 shadow-[0_8px_20px_-6px_rgba(34,197,94,0.55)]'
              : 'bg-[#008F8C] hover:bg-[#007674] active:scale-[0.99] disabled:opacity-75 shadow-[0_8px_20px_-6px_rgba(0,143,140,0.55)]'
          }`}
        >
          {isSuccess ? (
            <>
              <Check className="w-4 h-4 stroke-[2.75]" />
              <span>Connected</span>
            </>
          ) : submitting ? (
            <>
              <Loader2 className={`w-4 h-4 ${reducedMotion ? '' : 'animate-spin'}`} />
              <span>Connecting…</span>
            </>
          ) : (
            <span>Sign in</span>
          )}
        </button>

        {needsBootstrap && onOpenBootstrap && (
          <button
            type="button"
            disabled={isBusy}
            onClick={onOpenBootstrap}
            className={`w-full text-xs font-medium pt-1 transition-colors cursor-pointer ${
              darkScreen
                ? 'text-slate-400 hover:text-slate-200'
                : 'text-slate-500 hover:text-slate-900'
            }`}
          >
            Back to first-time commissioning wizard
          </button>
        )}
      </form>
    </motion.div>
  );
}
