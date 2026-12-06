import { ShieldCheck } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { apiFetch, setAuthToken } from '../lib/api.ts';
import type { SessionUser } from '../types/smdr.ts';

interface AuthGateProps {
  needsBootstrap: boolean;
  envPasscodeActive: boolean;
  enterpriseName: string;
  defaultPbxLocation?: string;
  defaultPbxIpAddress?: string;
  defaultPbxSmdrPort?: number;
  onAuthenticated: (user: SessionUser, enterpriseName?: string) => void;
}

export function AuthGate({
  needsBootstrap,
  envPasscodeActive,
  enterpriseName,
  defaultPbxLocation,
  defaultPbxIpAddress,
  defaultPbxSmdrPort,
  onAuthenticated,
}: AuthGateProps) {
  const [mode, setMode] = useState<'bootstrap' | 'login'>(needsBootstrap ? 'bootstrap' : 'login');
  const [username, setUsername] = useState('admin');
  const [fullName, setFullName] = useState('System Administrator');
  const [email, setEmail] = useState('admin@nexusmetro.ph');
  const [entName, setEntName] = useState(enterpriseName || 'Nexus Metro Holdings Corp.');
  const [pbxLocation, setPbxLocation] = useState(defaultPbxLocation || 'Manila HQ');
  const [pbxIpAddress, setPbxIpAddress] = useState(defaultPbxIpAddress || '192.168.10.10');
  const [pbxSmdrPort, setPbxSmdrPort] = useState(String(defaultPbxSmdrPort || 11752));
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');

    if (mode === 'bootstrap' && password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (mode === 'bootstrap' && password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }

    setSubmitting(true);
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
              pbxIpAddress,
              pbxSmdrPort: Number(pbxSmdrPort) || 1752,
            }),
          }
        );
        setAuthToken(res.token);
        onAuthenticated(res.user, res.enterpriseName ?? entName);
      } else {
        const res = await apiFetch<{ token: string; user: SessionUser }>('/api/v1/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        setAuthToken(res.token);
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen glass-canvas flex items-center justify-center p-6">
      <div className={`w-full ${mode === 'bootstrap' ? 'max-w-lg' : 'max-w-md'} glass-panel rounded-2xl p-8`}>
        <div className="flex items-center gap-3.5 mb-6">
          <img
            src="/src/assets/images/smdr_app_logo_1796549504432.jpg"
            alt="SMDR Insight Logo"
            referrerPolicy="no-referrer"
            className="w-11 h-11 rounded-xl object-cover shrink-0 shadow-md border border-white/60 dark:border-white/15"
          />
          <div>
            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              SMDR Insight
            </h1>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Mitel MiVoice Business Call Accounting
            </p>
          </div>
        </div>

        {mode === 'bootstrap' ? (
          <div className="mb-5 p-3.5 rounded-xl glass-notice">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100 mb-1">
              <ShieldCheck className="w-4 h-4 text-teal-700 dark:text-teal-300" />
              <span>First-Time Administrator & MiVB Setup</span>
            </div>
            <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
              Configure your company profile, primary MiVoice Business IP &amp; location, and Super Administrator credentials to commission this server.
            </p>
          </div>
        ) : (
          <div className="mb-5">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Sign in to {enterpriseName}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
              {envPasscodeActive
                ? 'Server configured with ADMIN_PASSCODE environment credentials.'
                : 'Enter your operator username and password.'}
            </p>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'bootstrap' && (
            <>
              <div className="glass-subsurface border rounded-xl p-3.5 space-y-3">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Company &amp; MiVoice Business Endpoint
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Company Name
                    </label>
                    <input
                      type="text"
                      required
                      value={entName}
                      onChange={(e) => setEntName(e.target.value)}
                      placeholder="e.g. Acme Holdings Corp."
                      className="glass-input w-full px-3 py-2 text-sm rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      MiVoice Business Location
                    </label>
                    <input
                      type="text"
                      required
                      value={pbxLocation}
                      onChange={(e) => setPbxLocation(e.target.value)}
                      placeholder="e.g. Manila HQ"
                      className="glass-input w-full px-3 py-2 text-sm rounded-xl"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      MiVoice Business IP Address
                    </label>
                    <input
                      type="text"
                      required
                      value={pbxIpAddress}
                      onChange={(e) => setPbxIpAddress(e.target.value)}
                      placeholder="e.g. 192.168.10.10"
                      className="glass-input w-full px-3 py-2 text-sm font-mono rounded-xl"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      SMDR Port
                    </label>
                    <input
                      type="number"
                      required
                      min={1}
                      max={65535}
                      value={pbxSmdrPort}
                      onChange={(e) => setPbxSmdrPort(e.target.value)}
                      className="glass-input w-full px-3 py-2 text-sm font-mono tabular-nums rounded-xl"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Full Name
                  </label>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="glass-input w-full px-3 py-2 text-sm rounded-xl"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Email
                  </label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="glass-input w-full px-3 py-2 text-sm rounded-xl"
                  />
                </div>
              </div>
            </>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Username
            </label>
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="glass-input w-full px-3 py-2 text-sm rounded-xl"
            />
          </div>

          <div className={mode === 'bootstrap' ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : ''}>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Password
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'bootstrap' ? 'Minimum 8 characters' : 'Enter password'}
                className="glass-input w-full px-3 py-2 text-sm rounded-xl"
              />
            </div>

            {mode === 'bootstrap' && (
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Confirm Password
                </label>
                <input
                  type="password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="glass-input w-full px-3 py-2 text-sm rounded-xl"
                />
              </div>
            )}
          </div>

          {error && (
            <div className="text-xs text-red-700 dark:text-red-300 bg-red-500/15 backdrop-blur-sm border border-red-400/40 rounded-xl px-3 py-2">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="glass-btn-primary w-full py-2.5 px-4 text-sm font-semibold rounded-xl disabled:opacity-60 whitespace-nowrap"
          >
            {submitting
              ? 'Verifying...'
              : mode === 'bootstrap'
              ? 'Claim Super Administrator & Launch'
              : 'Sign In'}
          </button>

          {needsBootstrap && (
            <button
              type="button"
              onClick={() => setMode(mode === 'bootstrap' ? 'login' : 'bootstrap')}
              className="w-full text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 pt-1"
            >
              {mode === 'bootstrap' ? 'Already have an account? Sign in' : 'Back to first-time setup'}
            </button>
          )}
        </form>
      </div>
    </div>
  );
}
