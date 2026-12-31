import {
  AlertCircle,
  Check,
  Eye,
  EyeOff,
  HelpCircle,
  Loader2,
  Lock,
  PhoneCall,
  RefreshCw,
  ShieldCheck,
  User,
  WifiOff,
} from 'lucide-react';
import { motion } from 'motion/react';
import type { FormEvent, RefObject } from 'react';
import type { AuthSequencePhase } from '../../hooks/useTelephoneState.ts';

export interface AreaCodeOption {
  area_code: string;
  area_name: string;
  region?: string;
  subscriber_length: number;
}

interface LoginFormProps {
  mode: 'login' | 'bootstrap';
  needsBootstrap: boolean;
  envPasscodeActive?: boolean;
  enterpriseName?: string;
  sessionNotice?: string;
  availableAreaCodes: AreaCodeOption[];
  username: string;
  password: string;
  confirmPassword: string;
  rememberMe: boolean;
  showPassword: boolean;
  showConfirmPassword: boolean;
  forgotOpen: boolean;
  capsLockOn: boolean;
  fullName: string;
  email: string;
  entName: string;
  pbxLocation: string;
  pbxHomeAreaCode: string;
  pbxIpAddress: string;
  pbxSmdrPort: string;
  clearSampleCalls: boolean;
  authPhase: AuthSequencePhase;
  submitting: boolean;
  error: string;
  connectionFailed: boolean;
  reducedMotion: boolean;
  formRef: RefObject<HTMLFormElement | null>;
  usernameInputRef: RefObject<HTMLInputElement | null>;
  passwordInputRef: RefObject<HTMLInputElement | null>;
  onModeChange: (mode: 'login' | 'bootstrap') => void;
  onUsernameChange: (val: string) => void;
  onPasswordChange: (val: string) => void;
  onConfirmPasswordChange: (val: string) => void;
  onRememberMeChange: (checked: boolean) => void;
  onToggleShowPassword: () => void;
  onToggleShowConfirmPassword: () => void;
  onToggleForgot: () => void;
  onCapsLockChange: (active: boolean) => void;
  onFullNameChange: (val: string) => void;
  onEmailChange: (val: string) => void;
  onEntNameChange: (val: string) => void;
  onPbxLocationChange: (val: string) => void;
  onPbxHomeAreaCodeChange: (val: string) => void;
  onPbxIpAddressChange: (val: string) => void;
  onPbxSmdrPortChange: (val: string) => void;
  onClearSampleCallsChange: (checked: boolean) => void;
  onInputFocusChange: (focused: boolean) => void;
  onActivity: () => void;
  onRetry: () => void;
  onSubmit: (e: FormEvent) => void;
}

export function LoginForm({
  mode,
  needsBootstrap,
  envPasscodeActive = false,
  enterpriseName = '',
  sessionNotice,
  availableAreaCodes,
  username,
  password,
  confirmPassword,
  rememberMe,
  showPassword,
  showConfirmPassword,
  forgotOpen,
  capsLockOn,
  fullName,
  email,
  entName,
  pbxLocation,
  pbxHomeAreaCode,
  pbxIpAddress,
  pbxSmdrPort,
  clearSampleCalls,
  authPhase,
  submitting,
  error,
  connectionFailed,
  reducedMotion,
  formRef,
  usernameInputRef,
  passwordInputRef,
  onModeChange,
  onUsernameChange,
  onPasswordChange,
  onConfirmPasswordChange,
  onRememberMeChange,
  onToggleShowPassword,
  onToggleShowConfirmPassword,
  onToggleForgot,
  onCapsLockChange,
  onFullNameChange,
  onEmailChange,
  onEntNameChange,
  onPbxLocationChange,
  onPbxHomeAreaCodeChange,
  onPbxIpAddressChange,
  onPbxSmdrPortChange,
  onClearSampleCallsChange,
  onInputFocusChange,
  onActivity,
  onRetry,
  onSubmit,
}: LoginFormProps) {
  const isSuccess = authPhase === 'success';
  const isAuthenticating = authPhase === 'authenticating';
  const isBusy = submitting || isSuccess;

  return (
    <div className="px-5 py-4 md:py-5 flex flex-col justify-center min-w-0">
      {mode === 'bootstrap' ? (
        <div className="mb-4 p-3 rounded-xl glass-notice">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100 mb-1">
            <ShieldCheck
              className="w-4 h-4 text-[var(--dashboard-accent)] shrink-0"
              aria-hidden="true"
            />
            <span>First-Time Administrator &amp; MiVB Setup</span>
          </div>
          <p className="text-[11px] text-slate-700 dark:text-slate-300 leading-relaxed">
            Configure your company profile, primary MiVoice Business IP &amp; location, and Super
            Administrator credentials to commission this server.
          </p>
        </div>
      ) : (
        <div className="mb-4">
          <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100 font-display">
            Sign in{enterpriseName ? ` to ${enterpriseName}` : ''}
          </h2>
          {envPasscodeActive && (
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
              Server configured with environment administrator credentials.
            </p>
          )}
        </div>
      )}

      {mode === 'login' && sessionNotice && !error && (
        <div
          role="status"
          className="mb-3.5 text-xs text-amber-800 dark:text-amber-200 bg-amber-500/15 border border-amber-400/40 rounded-xl px-3 py-2"
        >
          {sessionNotice}
        </div>
      )}

      <form ref={formRef} onSubmit={onSubmit} className="space-y-3.5">
        {mode === 'bootstrap' && (
          <>
            <div className="glass-subsurface border rounded-xl p-3 space-y-2.5">
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                Company &amp; MiVoice Business Endpoint
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="smdr-bootstrap-company"
                    className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Company Name
                  </label>
                  <input
                    id="smdr-bootstrap-company"
                    type="text"
                    required
                    disabled={isBusy}
                    value={entName}
                    onFocus={() => onInputFocusChange(true)}
                    onBlur={() => onInputFocusChange(false)}
                    onChange={(e) => {
                      onActivity();
                      onEntNameChange(e.target.value);
                    }}
                    placeholder="e.g. Acme Holdings Corp."
                    className="glass-input w-full px-3 py-2 text-xs rounded-xl disabled:opacity-60"
                  />
                </div>
                <div>
                  <label
                    htmlFor="smdr-bootstrap-location"
                    className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    MiVoice Business Location
                  </label>
                  <input
                    id="smdr-bootstrap-location"
                    type="text"
                    required
                    disabled={isBusy}
                    value={pbxLocation}
                    onFocus={() => onInputFocusChange(true)}
                    onBlur={() => onInputFocusChange(false)}
                    onChange={(e) => {
                      onActivity();
                      onPbxLocationChange(e.target.value);
                    }}
                    placeholder="e.g. Manila HQ or Cebu Branch"
                    className="glass-input w-full px-3 py-2 text-xs rounded-xl disabled:opacity-60"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="smdr-bootstrap-area-code"
                  className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Location PH Area Code (Local vs. NDD Classification)
                </label>
                <select
                  id="smdr-bootstrap-area-code"
                  disabled={isBusy}
                  value={pbxHomeAreaCode}
                  onFocus={() => onInputFocusChange(true)}
                  onBlur={() => onInputFocusChange(false)}
                  onChange={(e) => onPbxHomeAreaCodeChange(e.target.value)}
                  className="glass-input w-full px-3 py-2 text-xs rounded-xl disabled:opacity-60"
                >
                  {availableAreaCodes.map((a) => (
                    <option key={a.area_code} value={a.area_code}>
                      {a.area_code} — {a.area_name} ({a.subscriber_length}-digit local)
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div className="col-span-2">
                  <label
                    htmlFor="smdr-bootstrap-pbx-ip"
                    className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    MiVoice Business IP Address
                  </label>
                  <input
                    id="smdr-bootstrap-pbx-ip"
                    type="text"
                    required
                    disabled={isBusy}
                    autoCapitalize="none"
                    spellCheck={false}
                    value={pbxIpAddress}
                    onFocus={() => onInputFocusChange(true)}
                    onBlur={() => onInputFocusChange(false)}
                    onChange={(e) => {
                      onActivity();
                      onPbxIpAddressChange(e.target.value);
                    }}
                    placeholder="e.g. 192.168.10.10"
                    className="glass-input w-full px-3 py-2 text-xs font-mono rounded-xl disabled:opacity-60"
                  />
                </div>
                <div>
                  <label
                    htmlFor="smdr-bootstrap-smdr-port"
                    className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    SMDR Port
                  </label>
                  <input
                    id="smdr-bootstrap-smdr-port"
                    type="number"
                    inputMode="numeric"
                    required
                    disabled={isBusy}
                    min={1}
                    max={65535}
                    value={pbxSmdrPort}
                    onFocus={() => onInputFocusChange(true)}
                    onBlur={() => onInputFocusChange(false)}
                    onChange={(e) => {
                      onActivity();
                      onPbxSmdrPortChange(e.target.value);
                    }}
                    className="glass-input w-full px-3 py-2 text-xs font-mono tabular-nums rounded-xl disabled:opacity-60"
                  />
                </div>
              </div>

              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                MiVoice Business controllers typically stream SMDR on TCP port 1752.
              </p>

              <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer select-none pt-0.5">
                <input
                  type="checkbox"
                  disabled={isBusy}
                  checked={clearSampleCalls}
                  onChange={(e) => onClearSampleCallsChange(e.target.checked)}
                  className="mt-0.5 rounded accent-[var(--accent-primary)] disabled:opacity-60"
                />
                <span>
                  Start clean for production (clear sample calls, demo departments, employees,
                  extensions, and trunks while keeping tariff plans &amp; area codes)
                </span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="smdr-bootstrap-full-name"
                  className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Full Name
                </label>
                <input
                  id="smdr-bootstrap-full-name"
                  type="text"
                  required
                  disabled={isBusy}
                  autoComplete="name"
                  value={fullName}
                  onFocus={() => onInputFocusChange(true)}
                  onBlur={() => onInputFocusChange(false)}
                  onChange={(e) => {
                    onActivity();
                    onFullNameChange(e.target.value);
                  }}
                  placeholder="e.g. Juan Dela Cruz"
                  className="glass-input w-full px-3 py-2 text-xs rounded-xl disabled:opacity-60"
                />
              </div>
              <div>
                <label
                  htmlFor="smdr-bootstrap-email"
                  className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Email
                </label>
                <input
                  id="smdr-bootstrap-email"
                  type="email"
                  required
                  disabled={isBusy}
                  autoComplete="email"
                  value={email}
                  onFocus={() => onInputFocusChange(true)}
                  onBlur={() => onInputFocusChange(false)}
                  onChange={(e) => {
                    onActivity();
                    onEmailChange(e.target.value);
                  }}
                  placeholder="e.g. admin@company.com"
                  className="glass-input w-full px-3 py-2 text-xs rounded-xl disabled:opacity-60"
                />
              </div>
            </div>
          </>
        )}

        <div>
          <label
            htmlFor="smdr-login-username"
            className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
          >
            Username
          </label>
          <div className="relative">
            <User
              className="pointer-events-none absolute z-10 left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500"
              aria-hidden="true"
            />
            <input
              id="smdr-login-username"
              ref={usernameInputRef}
              type="text"
              required
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              disabled={isBusy}
              onFocus={() => onInputFocusChange(true)}
              onBlur={() => onInputFocusChange(false)}
              onChange={(e) => {
                onActivity();
                onUsernameChange(e.target.value);
              }}
              placeholder="Enter username"
              className="glass-input w-full pl-9 pr-3.5 py-2.5 text-sm rounded-xl placeholder:text-slate-400 dark:placeholder:text-slate-500 disabled:opacity-60"
            />
          </div>
        </div>

        <div className={mode === 'bootstrap' ? 'grid grid-cols-1 sm:grid-cols-2 gap-2.5' : ''}>
          <div>
            <label
              htmlFor="smdr-login-password"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Password
            </label>
            <div className="relative">
              <Lock
                className="pointer-events-none absolute z-10 left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500"
                aria-hidden="true"
              />
              <input
                id="smdr-login-password"
                ref={passwordInputRef}
                onKeyDown={(e) => onCapsLockChange(e.getModifierState('CapsLock'))}
                onKeyUp={(e) => onCapsLockChange(e.getModifierState('CapsLock'))}
                type={showPassword ? 'text' : 'password'}
                required
                autoComplete={mode === 'bootstrap' ? 'new-password' : 'current-password'}
                value={password}
                disabled={isBusy}
                onFocus={() => onInputFocusChange(true)}
                onBlur={() => {
                  onInputFocusChange(false);
                  onCapsLockChange(false);
                }}
                onChange={(e) => {
                  onActivity();
                  onPasswordChange(e.target.value);
                }}
                placeholder={mode === 'bootstrap' ? 'Minimum 8 characters' : 'Enter password'}
                className="glass-input w-full pl-9 pr-10 py-2.5 text-sm rounded-xl placeholder:text-slate-400 dark:placeholder:text-slate-500 disabled:opacity-60"
              />
              <button
                type="button"
                disabled={isBusy}
                onClick={onToggleShowPassword}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                className="absolute z-10 right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-[var(--dashboard-accent)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <Eye className="w-4 h-4" aria-hidden="true" />
                )}
              </button>
            </div>
            {capsLockOn && (
              <p
                role="status"
                className="mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-300"
              >
                Caps Lock is on
              </p>
            )}
          </div>

          {mode === 'bootstrap' && (
            <div>
              <label
                htmlFor="smdr-login-confirm-password"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Confirm Password
              </label>
              <div className="relative">
                <Lock
                  className="pointer-events-none absolute z-10 left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 dark:text-slate-500"
                  aria-hidden="true"
                />
                <input
                  id="smdr-login-confirm-password"
                  type={showConfirmPassword ? 'text' : 'password'}
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  disabled={isBusy}
                  onFocus={() => onInputFocusChange(true)}
                  onBlur={() => onInputFocusChange(false)}
                  onChange={(e) => {
                    onActivity();
                    onConfirmPasswordChange(e.target.value);
                  }}
                  placeholder="Repeat password"
                  className="glass-input w-full pl-9 pr-10 py-2.5 text-sm rounded-xl placeholder:text-slate-400 dark:placeholder:text-slate-500 disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={onToggleShowConfirmPassword}
                  aria-label={
                    showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                  }
                  className="absolute z-10 right-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md text-slate-400 hover:text-[var(--dashboard-accent)] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {showConfirmPassword ? (
                    <EyeOff className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Eye className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
          )}
        </div>

        {mode === 'login' && (
          <div className="flex items-center justify-between gap-2 pt-0.5 text-xs">
            <label className="inline-flex items-center gap-2 text-slate-600 dark:text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                disabled={isBusy}
                checked={rememberMe}
                onChange={(e) => onRememberMeChange(e.target.checked)}
                className="w-4 h-4 rounded border-slate-300 accent-[var(--accent-primary)] cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <span>Remember username</span>
            </label>
            <button
              type="button"
              onClick={onToggleForgot}
              aria-expanded={forgotOpen}
              className="text-xs font-medium text-[var(--dashboard-accent)] hover:underline cursor-pointer whitespace-nowrap"
            >
              Forgot password?
            </button>
          </div>
        )}

        {mode === 'login' && forgotOpen && (
          <div
            role="note"
            className="flex items-start gap-2 rounded-xl glass-notice px-3 py-2 text-[11px] text-slate-700 dark:text-slate-300"
          >
            <HelpCircle
              className="w-3.5 h-3.5 text-[var(--dashboard-accent)] shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span>
              Contact your SMDR Insight Super Administrator to reset your credentials under{' '}
              <strong className="font-semibold text-slate-900 dark:text-slate-100">
                Administration → Users &amp; Access
              </strong>
              .
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className={`rounded-xl px-3 py-2 text-xs border space-y-1 ${
              connectionFailed
                ? 'bg-amber-500/15 border-amber-400/40 text-amber-800 dark:text-amber-200'
                : 'bg-red-500/15 border-red-400/40 text-red-700 dark:text-red-300'
            }`}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                {connectionFailed ? (
                  <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                    <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>Server unreachable</span>
                  </span>
                ) : (
                  <>
                    <AlertCircle
                      className="w-4 h-4 shrink-0 text-red-500 dark:text-red-400"
                      aria-hidden="true"
                    />
                    <span>{error}</span>
                  </>
                )}
              </div>
              {connectionFailed && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={onRetry}
                  className="inline-flex items-center gap-1 shrink-0 font-semibold text-amber-900 dark:text-amber-200 hover:underline cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <RefreshCw className="w-3 h-3" aria-hidden="true" />
                  <span>Retry</span>
                </button>
              )}
            </div>
            {connectionFailed && (
              <p className="text-[11px] text-amber-900/85 dark:text-amber-200/85 leading-relaxed">
                {error} Verify the SMDR Insight service is running and try again.
              </p>
            )}
          </div>
        )}

        <button
          type="submit"
          disabled={isBusy}
          className={`w-full py-2.5 px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap transition-all duration-200 ${
            isSuccess
              ? 'bg-emerald-600 text-white border border-emerald-500 shadow-[0_0_24px_rgba(16,185,129,0.38)]'
              : 'glass-btn-primary disabled:opacity-65 disabled:cursor-not-allowed'
          }`}
        >
          {isSuccess ? (
            <motion.span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-2"
              initial={!reducedMotion ? { scale: 0.78, opacity: 0 } : false}
              animate={{ scale: 1, opacity: 1 }}
              transition={{ duration: reducedMotion ? 0.01 : 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              <Check className="w-4 h-4 stroke-[2.6]" aria-hidden="true" />
              <span>Connected</span>
            </motion.span>
          ) : isAuthenticating ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <PhoneCall className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Connecting...</span>
            </>
          ) : mode === 'bootstrap' ? (
            <span>Claim Super Administrator &amp; Launch</span>
          ) : (
            <span>Sign in</span>
          )}
        </button>

        {needsBootstrap && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => onModeChange(mode === 'bootstrap' ? 'login' : 'bootstrap')}
            className="w-full text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 pt-1 cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {mode === 'bootstrap' ? 'Already have an account? Sign in' : 'Back to first-time setup'}
          </button>
        )}
      </form>
    </div>
  );
}
