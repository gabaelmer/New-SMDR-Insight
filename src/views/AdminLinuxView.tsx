import { Check, Copy, Database, Download, Sparkles, Terminal, UserPlus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiDownload, apiFetch, formatTimestamp } from '../lib/api.ts';
import { normalizeUiTheme } from '../lib/theme.ts';
import type { UiThemeSettings, UserRole } from '../types/smdr.ts';

interface AdminOverview {
  users: Array<{
    id: number;
    username: string;
    full_name: string;
    email: string;
    role: UserRole;
    department_id?: number | null;
    active: number;
    last_login_at: string | null;
  }>;
  departments?: Array<{
    id: number;
    name: string;
    division: string;
  }>;
  auditLogs: Array<{
    id: number;
    username: string;
    action: string;
    entity_type: string;
    details: string;
    created_at: string;
  }>;
  backups: Array<{ fileName: string; sizeBytes: number; createdAt: string }>;
  spoolSizeBytes: number;
  uiTheme?: UiThemeSettings;
}

const SYSTEMD_UNIT_SNIPPET = `[Unit]
Description=SMDR Insight Enterprise Call Accounting Service
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=smdr-insight
Group=smdr-insight
WorkingDirectory=/opt/smdr-insight/app
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=SMDR_DATA_DIR=/var/lib/smdr-insight
EnvironmentFile=-/etc/smdr-insight/secrets.env
ExecStart=/usr/bin/node /opt/smdr-insight/app/node_modules/.bin/tsx server.ts
Restart=always
RestartSec=5
TimeoutStopSec=30
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/smdr-insight /var/log/smdr-insight

[Install]
WantedBy=multi-user.target`;

const ACCENT_OPTIONS: Array<{ id: UiThemeSettings['accentHue']; label: string; swatch: string }> = [
  { id: 'teal', label: 'Teal', swatch: '#0f766e' },
  { id: 'sky', label: 'Sky Blue', swatch: '#0369a1' },
  { id: 'indigo', label: 'Indigo', swatch: '#4338ca' },
  { id: 'emerald', label: 'Emerald', swatch: '#047857' },
];

interface AdminLinuxViewProps {
  uiTheme: UiThemeSettings;
  userRole?: UserRole;
  onThemeChange: (next: UiThemeSettings) => void;
}

export function AdminLinuxView({ uiTheme, userRole, onThemeChange }: AdminLinuxViewProps) {
  const isAuditor = userRole === 'Auditor';
  const isSuperAdmin = !userRole || userRole === 'Super Administrator';
  const [data, setData] = useState<AdminOverview | null>(null);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [themeSaving, setThemeSaving] = useState(false);

  // Storage estimator
  const [dailyRecords, setDailyRecords] = useState(20000);
  const [retentionMonths, setRetentionMonths] = useState(12);
  const [kbPerRecord, setKbPerRecord] = useState(3);

  // Add user form
  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole>('Billing Administrator');
  const [departmentId, setDepartmentId] = useState('');
  const [password, setPassword] = useState('');

  // GitHub one-command CLI installer generator
  const [repoSlug, setRepoSlug] = useState('gabaelmer/New-SMDR-Insight');
  const [repoBranch, setRepoBranch] = useState('main');
  const [copiedCmd, setCopiedCmd] = useState(false);

  async function loadOverview() {
    try {
      const res = await apiFetch<AdminOverview>('/api/v1/admin/overview');
      setData(res);
      if (res.departments && res.departments.length > 0) {
        setDepartmentId((prev) => prev || String(res.departments![0].id));
      }
      if (res.uiTheme) {
        onThemeChange(normalizeUiTheme(res.uiTheme, uiTheme));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load administration panel');
    }
  }

  useEffect(() => {
    loadOverview();
  }, []);

  async function persistTheme(next: UiThemeSettings, notifyUser = true) {
    const previousTheme = uiTheme;
    setThemeSaving(true);
    setErrorMsg('');
    onThemeChange(next);
    try {
      const res = await apiFetch<{ uiTheme?: UiThemeSettings } | UiThemeSettings>('/api/v1/system/theme', {
        method: 'PUT',
        body: JSON.stringify({
          designStyle: next.designStyle,
          colorMode: next.colorMode,
          glassBlurPx: next.glassBlurPx,
          glassTintPct: next.glassTintPct,
          accentHue: next.accentHue,
        }),
      });
      const savedTheme = normalizeUiTheme(res, next);
      onThemeChange(savedTheme);
      if (notifyUser) {
        setNotice(
          `Saved backend UI appearance (${savedTheme.designStyle}, ${savedTheme.colorMode}, ${savedTheme.glassBlurPx}px blur, ${savedTheme.accentHue} accent).`
        );
      }
      await loadOverview();
    } catch (err) {
      onThemeChange(data?.uiTheme ? normalizeUiTheme(data.uiTheme, previousTheme) : previousTheme);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to persist theme settings');
    } finally {
      setThemeSaving(false);
    }
  }

  async function handleBackup() {
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ fileName: string }>('/api/v1/admin/backup', { method: 'POST' });
      setNotice(`Database backup snapshot created: ${res.fileName}`);
      loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create database snapshot');
    }
  }

  async function handleCreateUser(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    setErrorMsg('');
    const requiresDepartment = role === 'Department Manager' || role === 'Employee';
    try {
      await apiFetch('/api/v1/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          username,
          fullName,
          email,
          role,
          departmentId: requiresDepartment && departmentId ? Number(departmentId) : null,
          password,
        }),
      });
      setUsername('');
      setFullName('');
      setEmail('');
      setPassword('');
      setNotice('Operator account created.');
      loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create operator account');
    }
  }

  async function handleToggleUser(id: number, targetUsername: string) {
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ active: boolean }>(`/api/v1/admin/users/${id}/toggle`, { method: 'PATCH' });
      setNotice(`Operator "${targetUsername}" is now ${res.active ? 'active' : 'inactive'}.`);
      loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update operator status');
    }
  }

  const estimatedGiB = ((dailyRecords * 30 * retentionMonths * kbPerRecord * 1024) / 1073741824).toFixed(1);

  const cleanSlug = repoSlug
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '') || 'gabaelmer/New-SMDR-Insight';
  const cleanBranch = repoBranch.trim() || 'main';
  const oneLineInstallCmd =
    cleanSlug === 'gabaelmer/New-SMDR-Insight' && cleanBranch === 'main'
      ? 'curl -fsSL https://raw.githubusercontent.com/gabaelmer/New-SMDR-Insight/main/scripts/install.sh | sudo bash'
      : `curl -fsSL https://raw.githubusercontent.com/${cleanSlug}/${cleanBranch}/scripts/install.sh | sudo bash -s -- --repo https://github.com/${cleanSlug}.git --branch ${cleanBranch}`;

  async function handleCopyCommand() {
    try {
      await navigator.clipboard.writeText(oneLineInstallCmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      setNotice('Copy to clipboard failed — select the command text manually.');
    }
  }

  if (!data && errorMsg) {
    return (
      <div className="glass-panel rounded-2xl p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={loadOverview}
          className="glass-btn-secondary px-3 py-1.5 rounded-xl font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return <div className="text-xs text-slate-600 dark:text-slate-400">Loading administration panel...</div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            Administration & Native Linux Deployment
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Interface theme persistence, role-based access control, database backups, storage sizing, and Ubuntu/Debian systemd deployment
          </p>
        </div>

        {!isAuditor && (
          <button
            onClick={handleBackup}
            className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl whitespace-nowrap"
          >
            <Database className="w-3.5 h-3.5" />
            <span>Create Database Snapshot</span>
          </button>
        )}
      </div>

      {notice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-xl text-slate-900 dark:text-slate-100">
          {notice}
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-xl border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {/* Backend-Persisted Glass Interface & Theme Appearance */}
      <div className="glass-panel rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/60 dark:border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-teal-700 dark:text-teal-300" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Glass Interface & Theme Appearance
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Persisted in SQLite system settings, logged to the security audit trail, and applied to PDF report exports
              </p>
            </div>
          </div>

          {!isAuditor && (
            <button
              type="button"
              disabled={themeSaving}
              onClick={() => persistTheme(uiTheme, true)}
              className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-xl whitespace-nowrap disabled:opacity-60"
            >
              <Check className="w-3.5 h-3.5" />
              <span>{themeSaving ? 'Saving...' : 'Save Theme to Server'}</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <div className="text-slate-600 dark:text-slate-400 mb-1.5 font-medium">Surface Material</div>
            <div className="flex items-center gap-1 p-1 glass-subsurface border rounded-xl">
              {(
                [
                  ['glass', 'Frosted Glass'],
                  ['solid', 'Classic Solid'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  disabled={isAuditor || themeSaving}
                  onClick={() => persistTheme({ ...uiTheme, designStyle: id }, true)}
                  className={`flex-1 px-2.5 py-1.5 rounded-lg font-medium transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                    uiTheme.designStyle === id
                      ? 'glass-btn-primary'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-slate-600 dark:text-slate-400 mb-1.5 font-medium">Color Mode</div>
            <div className="flex items-center gap-1 p-1 glass-subsurface border rounded-xl">
              {(
                [
                  ['light', 'Light'],
                  ['dark', 'Dark'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  disabled={isAuditor || themeSaving}
                  onClick={() => persistTheme({ ...uiTheme, colorMode: id }, true)}
                  className={`flex-1 px-2.5 py-1.5 rounded-lg font-medium transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                    uiTheme.colorMode === id
                      ? 'glass-btn-primary'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="lg:col-span-2">
            <div className="text-slate-600 dark:text-slate-400 mb-1.5 font-medium">Accent Palette (UI & Reports)</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {ACCENT_OPTIONS.map((opt) => {
                const selected = uiTheme.accentHue === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={isAuditor || themeSaving}
                    onClick={() => persistTheme({ ...uiTheme, accentHue: opt.id }, true)}
                    style={
                      selected
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            borderColor: 'var(--accent-soft-border)',
                          }
                        : undefined
                    }
                    className={`flex items-center gap-2 px-2.5 py-1.5 rounded-xl border text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                      selected
                        ? 'text-slate-950 dark:text-white font-semibold'
                        : 'glass-subsurface text-slate-700 dark:text-slate-300 hover:brightness-105'
                    }`}
                  >
                    <span
                      className="w-3 h-3 rounded-full shrink-0"
                      style={{ backgroundColor: opt.swatch }}
                    />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1 text-xs">
          <div className="glass-subsurface border rounded-xl p-3">
            <div className="flex justify-between mb-1">
              <span className="text-slate-700 dark:text-slate-300 font-medium">Backdrop Blur Radius</span>
              <span className="font-mono tabular-nums font-semibold">{uiTheme.glassBlurPx} px</span>
            </div>
            <input
              type="range"
              min={8}
              max={32}
              step={1}
              disabled={isAuditor}
              value={uiTheme.glassBlurPx}
              onChange={(e) => onThemeChange({ ...uiTheme, glassBlurPx: Number(e.target.value) })}
              onPointerUp={() => !isAuditor && persistTheme(uiTheme, false)}
              onKeyUp={() => !isAuditor && persistTheme(uiTheme, false)}
              className="w-full accent-teal-700 disabled:opacity-60"
            />
          </div>

          <div className="glass-subsurface border rounded-xl p-3">
            <div className="flex justify-between mb-1">
              <span className="text-slate-700 dark:text-slate-300 font-medium">Glass Surface Tint Opacity</span>
              <span className="font-mono tabular-nums font-semibold">{uiTheme.glassTintPct}%</span>
            </div>
            <input
              type="range"
              min={45}
              max={92}
              step={1}
              disabled={isAuditor}
              value={uiTheme.glassTintPct}
              onChange={(e) => onThemeChange({ ...uiTheme, glassTintPct: Number(e.target.value) })}
              onPointerUp={() => !isAuditor && persistTheme(uiTheme, false)}
              onKeyUp={() => !isAuditor && persistTheme(uiTheme, false)}
              className="w-full accent-teal-700 disabled:opacity-60"
            />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Users & RBAC */}
        <div className="lg:col-span-7 glass-panel rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 text-sm font-semibold">
            Operator Accounts & Roles
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Username</th>
                  <th className="text-left px-4 py-2 font-medium">Name</th>
                  <th className="text-left px-4 py-2 font-medium">Role</th>
                  <th className="text-left px-4 py-2 font-medium">Last Login</th>
                  <th className="text-right px-4 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                {data.users.map((u) => (
                  <tr key={u.id} className="hover:bg-white/40 dark:hover:bg-white/5">
                    <td className="px-4 py-2 font-mono font-semibold">{u.username}</td>
                    <td className="px-4 py-2">{u.full_name}</td>
                    <td className="px-4 py-2">{u.role}</td>
                    <td className="px-4 py-2 font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                      {formatTimestamp(u.last_login_at)}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {isSuperAdmin ? (
                        <button
                          type="button"
                          onClick={() => handleToggleUser(u.id, u.username)}
                          className={`text-xs font-medium hover:underline ${
                            u.active ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {u.active ? 'Active' : 'Inactive'}
                        </button>
                      ) : (
                        <span
                          className={`text-xs font-medium ${
                            u.active ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {u.active ? 'Active' : 'Inactive'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {isSuperAdmin && (
            <form onSubmit={handleCreateUser} className="p-4 border-t border-slate-200/60 dark:border-white/10 glass-subsurface grid grid-cols-2 md:grid-cols-3 gap-2 text-xs">
              <input
                type="text"
                required
                placeholder="Username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="glass-input px-2.5 py-1.5 rounded-lg"
              />
              <input
                type="text"
                required
                placeholder="Full Name"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="glass-input px-2.5 py-1.5 rounded-lg"
              />
              <input
                type="email"
                required
                placeholder="Email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="glass-input px-2.5 py-1.5 rounded-lg"
              />
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className="glass-input px-2.5 py-1.5 rounded-lg"
              >
                <option value="System Administrator">System Administrator</option>
                <option value="Billing Administrator">Billing Administrator</option>
                <option value="Department Manager">Department Manager</option>
                <option value="Supervisor">Supervisor</option>
                <option value="Auditor">Auditor</option>
                <option value="Report Viewer">Report Viewer</option>
                <option value="Employee">Employee</option>
              </select>
              {(role === 'Department Manager' || role === 'Employee') && (
                <select
                  required
                  value={departmentId}
                  onChange={(e) => setDepartmentId(e.target.value)}
                  aria-label="Assigned Department"
                  className="glass-input px-2.5 py-1.5 rounded-lg"
                >
                  <option value="">Select department</option>
                  {(data.departments ?? []).map((dept) => (
                    <option key={dept.id} value={String(dept.id)}>
                      {dept.name}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="password"
                required
                minLength={8}
                placeholder="Password (8+ chars)"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="glass-input px-2.5 py-1.5 rounded-lg"
              />
              <button
                type="submit"
                className="glass-btn-primary inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg font-semibold"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>Create User</span>
              </button>
            </form>
          )}
        </div>

        {/* Backups & Storage Sizing Estimator */}
        <div className="lg:col-span-5 space-y-4">
          <div className="glass-panel rounded-2xl p-4 space-y-3">
            <h2 className="text-sm font-semibold">Storage Sizing Estimator</h2>
            <div>
              <div className="flex justify-between text-xs mb-1">
                <span>SMDR Records / Day</span>
                <span className="font-mono tabular-nums font-semibold">{dailyRecords.toLocaleString()}</span>
              </div>
              <input
                type="range"
                min={1000}
                max={200000}
                step={1000}
                value={dailyRecords}
                onChange={(e) => setDailyRecords(Number(e.target.value))}
                className="w-full accent-teal-700"
              />
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Retention</label>
                <select
                  value={retentionMonths}
                  onChange={(e) => setRetentionMonths(Number(e.target.value))}
                  className="glass-input w-full px-2 py-1.5 rounded-lg"
                >
                  <option value={6}>6 Months</option>
                  <option value={12}>1 Year</option>
                  <option value={36}>3 Years</option>
                  <option value={60}>5 Years</option>
                </select>
              </div>
              <div>
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Footprint / Record</label>
                <select
                  value={kbPerRecord}
                  onChange={(e) => setKbPerRecord(Number(e.target.value))}
                  className="glass-input w-full px-2 py-1.5 rounded-lg"
                >
                  <option value={2}>2 KiB (Compact)</option>
                  <option value={3}>3 KiB (Standard)</option>
                  <option value={5}>5 KiB (Full Metadata)</option>
                </select>
              </div>
            </div>
            <div className="pt-2 border-t border-slate-200/60 dark:border-white/10 flex justify-between items-baseline">
              <span className="text-xs text-slate-600 dark:text-slate-400">Estimated Database Volume</span>
              <span className="text-lg font-bold font-mono tabular-nums text-teal-700 dark:text-teal-300">
                {estimatedGiB} GiB
              </span>
            </div>
          </div>

          <div className="glass-panel rounded-2xl p-4">
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-sm font-semibold">Backups & Spool</h2>
              <span className="text-xs font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                Disk Spool: {(data.spoolSizeBytes / 1024).toFixed(1)} KiB
              </span>
            </div>
            <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
              {data.backups.length === 0 ? (
                <div className="py-3 text-slate-500 dark:text-slate-400">No snapshots created yet.</div>
              ) : (
                data.backups.map((b) => (
                  <div key={b.fileName} className="py-2 flex items-center justify-between">
                    <div>
                      <div className="font-mono font-medium">{b.fileName}</div>
                      <div className="text-slate-600 dark:text-slate-400 tabular-nums">{(b.sizeBytes / 1024).toFixed(1)} KiB</div>
                    </div>
                    {!isAuditor && (
                      <button
                        onClick={() =>
                          apiDownload(`/api/v1/admin/backups/${encodeURIComponent(b.fileName)}`, b.fileName).catch((err) =>
                            setErrorMsg(err instanceof Error ? err.message : 'Backup download failed')
                          )
                        }
                        className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-300 font-medium hover:underline"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download</span>
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Native Ubuntu / Debian One-Command Installer, systemd unit & Audit Log */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-6 glass-panel rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Terminal className="w-4 h-4 text-teal-700 dark:text-teal-300" />
              <span>One-Command Ubuntu / Debian CLI Installer</span>
            </div>
            <button
              type="button"
              onClick={handleCopyCommand}
              className="glass-subsurface border px-2.5 py-1 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 hover:brightness-105"
            >
              {copiedCmd ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedCmd ? 'Copied' : 'Copy Command'}</span>
            </button>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Downloads OS prerequisites (<code>git</code>, <code>build-essential</code>, <code>python3</code>, <code>sqlite3</code>, <code>nginx</code>, <code>Node.js 22 LTS</code>) before cloning, building, and enabling <code>systemd</code>.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
            <div className="sm:col-span-2">
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                GitHub Owner / Repo
              </label>
              <input
                type="text"
                value={repoSlug}
                onChange={(e) => setRepoSlug(e.target.value)}
                placeholder="owner/smdr-insight"
                className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                Branch
              </label>
              <input
                type="text"
                value={repoBranch}
                onChange={(e) => setRepoBranch(e.target.value)}
                placeholder="main"
                className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono text-xs"
              />
            </div>
          </div>
          <pre className="p-3 rounded-xl bg-slate-950/90 text-teal-200 font-mono text-[11px] whitespace-pre-wrap break-all border border-white/10">
            {oneLineInstallCmd}
          </pre>
          <details className="text-xs">
            <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-300 select-none">
              View generated systemd unit (packaging/systemd/smdr-insight.service)
            </summary>
            <pre className="mt-2 p-3 rounded-xl bg-slate-950/90 text-slate-200 font-mono text-[11px] overflow-x-auto border border-white/10">
              {SYSTEMD_UNIT_SNIPPET}
            </pre>
          </details>
        </div>

        <div className="lg:col-span-6 glass-panel rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 text-sm font-semibold">
            Security & Configuration Audit Log
          </div>
          <div className="max-h-72 overflow-y-auto divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
            {data.auditLogs.map((log) => (
              <div key={log.id} className="px-4 py-2">
                <div className="flex items-center justify-between">
                  <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {log.action}
                  </span>
                  <span className="font-mono text-slate-500 dark:text-slate-400">{formatTimestamp(log.created_at)}</span>
                </div>
                <div className="text-slate-600 dark:text-slate-400">
                  {log.username} · {log.details}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
