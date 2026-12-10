import {
  Activity,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Database,
  Download,
  FileText,
  Search,
  Sparkles,
  Terminal,
  Upload,
  UserPlus,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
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
  backups: Array<{
    fileName: string;
    sizeBytes: number;
    createdAt: string;
    contents?: string;
    status?: string;
  }>;
  services?: Array<{
    unit: string;
    fn: string;
    state: string;
    detail: string;
  }>;
  spoolSizeBytes: number;
  uiTheme?: UiThemeSettings;
}

interface DoctorCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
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

const RBAC_MATRIX: Array<{ role: string; calls: string; billing: string; pbx: string; admin: string }> = [
  { role: 'Super Administrator', calls: 'All Sites', billing: 'Full Write', pbx: 'Full Write', admin: 'Full + Users' },
  { role: 'System Administrator', calls: 'All Sites', billing: 'Re-rate & Rules', pbx: 'Full Write', admin: 'System & Backups' },
  { role: 'Billing Administrator', calls: 'All Sites', billing: 'Full Write', pbx: 'Assign Tariffs', admin: 'No' },
  { role: 'Department Manager', calls: 'Own Dept', billing: 'Dept Chargeback', pbx: 'Read', admin: 'No' },
  { role: 'Supervisor', calls: 'All Sites', billing: 'Read + Ack Alerts', pbx: 'Read', admin: 'No' },
  { role: 'Auditor', calls: 'All Sites', billing: 'Read Only', pbx: 'Read Only', admin: 'Read Audit/Doctor' },
  { role: 'Report Viewer', calls: 'Read Only', billing: 'Reports Only', pbx: 'Read Only', admin: 'No' },
  { role: 'Employee', calls: 'Own Dept', billing: 'Read Only', pbx: 'Read Only', admin: 'No' },
];

const WIZARD_STEPS: Array<{ id: string; title: string; detail: string }> = [
  { id: 'site_area', title: 'Configure Enterprise Sites & PH Area Codes', detail: 'Tie every MiVB branch to its official NTC area code (02, 032, 082, etc.).' },
  { id: 'mivb_smdr', title: 'Enable MiVB SMDR TCP Output (Port 1752)', detail: 'Set Extended Level 2 reporting, External Callers, and Account Codes on MiVB.' },
  { id: 'tcp_probe', title: 'Verify Live TCP Connectivity', detail: 'Run Test TCP in PBX Systems and confirm records stream into SMDR Inspector.' },
  { id: 'tariff_assign', title: 'Assign Carrier-Neutral Tariff Plans', detail: 'Verify Local free/billed policy, NDD, Mobile, and IDD rules per controller or trunk.' },
  { id: 'dept_map', title: 'Map Extensions & Department Cost Centers', detail: 'Import employees and assign cost centers for clean monthly chargeback.' },
];

const ACCEPTANCE_ITEMS: Array<{ id: string; label: string }> = [
  { id: 'acc_parse', label: 'Sample SMDR capture parses with 0 unresolved quarantine records' },
  { id: 'acc_rate', label: 'Simulated 3m NDD/Mobile/IDD call matches carrier invoice to the centavo' },
  { id: 'acc_period', label: 'Open billing period reconciled and verified before month-end lock' },
  { id: 'acc_backup', label: 'Manual SQLite backup snapshot created and verified downloadable' },
  { id: 'acc_systemd', label: 'Linux systemd service & firewall allowlist documented for on-prem cutover' },
];

interface MivbSmdrOptionRule {
  field: string;
  defaultVal: string;
  requiredVal: string;
  notes: string;
}

const MIVB_SMDR_GOLDEN_RULES: MivbSmdrOptionRule[] = [
  {
    field: 'Account Code Reporting for Internal Calls',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting of Account Codes',
  },
  {
    field: 'ANI/DNIS/ISDN/CLASS Number Delivery Reporting',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required to populate and report on the ANI and DNIS SMDR fields',
  },
  {
    field: 'DASS II - Call Charge Information Provided',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'Extended Digit Length',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting of devices and durations',
  },
  {
    field: 'Extended Time To Answer',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurately reporting on Time To Answer',
  },
  {
    field: 'External Hot Desk User Reporting',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'Location Information Reporting',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'MCD - Report Transfers',
    defaultVal: 'No',
    requiredVal: 'All',
    notes: 'Required for accurate reporting of transfers',
  },
  {
    field: 'Network Format',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes:
      'This is required in a Network ACD environment. If your configuration includes Path Gateways and Agent Gateways, having this set to "No" will result in all Agent calls showing as Non-ACD',
  },
  {
    field: 'Number of destination address digits to mask',
    defaultVal: '0',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'OLI Node ID Format for Incoming Trunk Calls',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'Path Reporting for Internal ACD2 Calls',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting of calls made into a Path internally',
  },
  {
    field: 'Report Account Codes',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for the accurate reporting of Account Codes',
  },
  {
    field: 'Report Attendant Name',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting of Attendant Consoles',
  },
  {
    field: 'Report Incoming Calls',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for the accurate reporting of Incoming Calls',
  },
  {
    field: 'Report Internal Calls',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for the accurate reporting of Internal Calls',
  },
  {
    field: 'Report Internal Unanswered Calls',
    defaultVal: 'No',
    requiredVal: 'No/Yes',
    notes:
      'The majority of customers will not need this set to "Yes", but there are some business cases where depending on the reports being run, this will need to be set to "Yes"',
  },
  {
    field: 'Report Meter Pulses',
    defaultVal: 'No',
    requiredVal: 'No',
    notes:
      "This setting will append 5 '0's' to the digits dialed column of the SMDR record and can cause reporting inaccuracies",
  },
  {
    field: 'Report Outgoing Calls',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for the accurate reporting of Outbound Calls',
  },
  {
    field: 'SMDR Extended Reporting Level 1',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting',
  },
  {
    field: 'SMDR Extended Reporting Level 2',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting',
  },
  {
    field: 'SMDR File Transfer',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'SMDR Meter Unit Per Station',
    defaultVal: 'No',
    requiredVal: 'No',
    notes: "'No' is required as a 'Yes' setting changes the SMDR records and can cause inaccurate reports",
  },
  {
    field: 'SMDR Port Enabled',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: '',
  },
  {
    field: 'SMDR Real Time Reporting',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'SMDR Record Transfer',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for the accurate reporting of Outbound Call Transfers',
  },
  {
    field: 'Standardized Call ID Format',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes:
      'Required to populate the Call ID and Associated Call ID fields in SMDR. MCX uses these to link records across a clustered PBX environment',
  },
  {
    field: 'Standardized Network OLI',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate reporting',
  },
  {
    field: 'Suite Services Reporting',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'Suppress Initial SMDR Record with Account Code Entered Timer',
    defaultVal: '5',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'System Identification',
    defaultVal: '0',
    requiredVal: 'Any number from 0 to 999',
    notes: 'This is a required field based on Standardized Network OLI being enabled',
  },
  {
    field: 'Tag Call Identifier',
    defaultVal: '',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'Tag Call Reporting',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
  {
    field: 'Time Change Reporting',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required to identify time changes by the MiVB',
  },
  {
    field: 'Twenty-four Hour Time Reporting',
    defaultVal: 'No',
    requiredVal: 'Yes',
    notes: 'Required for accurate duration reporting',
  },
  {
    field: 'Two B-Channel Transfer Reporting',
    defaultVal: 'No',
    requiredVal: '',
    notes: '',
  },
];

interface AdminLinuxViewProps {
  uiTheme: UiThemeSettings;
  userRole?: UserRole;
  onThemeChange: (next: UiThemeSettings) => void;
  onDatabaseRestored?: () => void | Promise<void>;
}

export function AdminLinuxView({ uiTheme, userRole, onThemeChange, onDatabaseRestored }: AdminLinuxViewProps) {
  const isAuditor = userRole === 'Auditor';
  const isSuperAdmin = !userRole || userRole === 'Super Administrator';
  const [subTab, setSubTab] = useState<'users' | 'appearance' | 'backups' | 'linux' | 'commissioning'>('users');
  const [data, setData] = useState<AdminOverview | null>(null);
  const [doctor, setDoctor] = useState<{ checkedAt: string; checks: DoctorCheck[] } | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [commissioning, setCommissioning] = useState<{
    wizard: Record<string, boolean>;
    acceptance: Record<string, boolean>;
    updatedAt?: string;
  }>({ wizard: {}, acceptance: {} });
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

  // Backup & Restore state
  const [selectedBackupFile, setSelectedBackupFile] = useState<File | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [downloadingFreshBackup, setDownloadingFreshBackup] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  // GitHub one-command CLI installer generator
  const [repoSlug, setRepoSlug] = useState('gabaelmer/New-SMDR-Insight');
  const [repoBranch, setRepoBranch] = useState('main');
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Commissioning SMDR Options reference filter
  const [guidelineFilter, setGuidelineFilter] = useState<'all' | 'required' | 'disable' | 'optional'>('all');
  const [guidelineSearch, setGuidelineSearch] = useState('');

  async function loadOverview() {
    try {
      const [res, comm] = await Promise.all([
        apiFetch<AdminOverview>('/api/v1/admin/overview'),
        apiFetch<{ wizard: Record<string, boolean>; acceptance: Record<string, boolean>; updatedAt?: string }>(
          '/api/v1/admin/commissioning'
        ).catch(() => ({ wizard: {}, acceptance: {} })),
      ]);
      setData(res);
      setCommissioning(comm);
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

  async function runDoctor() {
    setDoctorLoading(true);
    setErrorMsg('');
    try {
      const res = await apiFetch<{ checkedAt: string; checks: DoctorCheck[] }>('/api/v1/admin/doctor');
      setDoctor(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to run system diagnostics');
    } finally {
      setDoctorLoading(false);
    }
  }

  useEffect(() => {
    loadOverview();
  }, []);

  useEffect(() => {
    if (subTab === 'linux' && !doctor) {
      runDoctor();
    }
  }, [subTab]);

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

  async function handleDownloadCurrentBackup() {
    setDownloadingFreshBackup(true);
    setNotice('');
    setErrorMsg('');
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const suggestedName = `smdr-insight-backup-${stamp}.db`;
      await apiDownload('/api/v1/admin/backup/download', suggestedName);
      setNotice('Created and downloaded database backup snapshot.');
      loadOverview();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to download database backup');
    } finally {
      setDownloadingFreshBackup(false);
    }
  }

  async function handleRestoreBackupUpload() {
    if (!selectedBackupFile) return;
    setRestoring(true);
    setNotice('');
    setErrorMsg('');
    try {
      const fd = new FormData();
      fd.append('backup', selectedBackupFile);
      const res = await apiFetch<{
        ok: boolean;
        restoredFrom: string;
        preRestoreFileName: string;
        counts: { calls: number; pbxSystems: number; users: number };
      }>('/api/v1/admin/backups/restore', {
        method: 'POST',
        body: fd,
      });
      setSelectedBackupFile(null);
      setConfirmRestore(false);
      if (restoreInputRef.current) {
        restoreInputRef.current.value = '';
      }
      setNotice(
        `Database restored from "${res.restoredFrom}" (${res.counts.calls.toLocaleString()} call records, ${res.counts.pbxSystems} PBX systems, ${res.counts.users} users). Pre-restore checkpoint saved as ${res.preRestoreFileName}.`
      );
      await loadOverview();
      await onDatabaseRestored?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Database backup restore failed');
    } finally {
      setRestoring(false);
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

  async function toggleCommissioning(kind: 'wizard' | 'acceptance', key: string) {
    if (isAuditor) return;
    setErrorMsg('');
    const previousCommissioning = commissioning;
    const nextState = {
      wizard: kind === 'wizard' ? { ...commissioning.wizard, [key]: !commissioning.wizard[key] } : commissioning.wizard,
      acceptance:
        kind === 'acceptance'
          ? { ...commissioning.acceptance, [key]: !commissioning.acceptance[key] }
          : commissioning.acceptance,
    };
    setCommissioning((prev) => ({ ...prev, ...nextState }));
    try {
      const saved = await apiFetch<typeof commissioning>('/api/v1/admin/commissioning', {
        method: 'PUT',
        body: JSON.stringify(nextState),
      });
      setCommissioning(saved);
    } catch (err) {
      setCommissioning(previousCommissioning);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save commissioning checklist');
    }
  }

  const estimatedGiB = ((dailyRecords * 30 * retentionMonths * kbPerRecord * 1024) / 1073741824).toFixed(1);

  const cleanSlug =
    repoSlug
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
      <div className="glass-panel rounded-[18px] p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={loadOverview}
          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return <div className="text-xs text-slate-600 dark:text-slate-400">Loading administration panel...</div>;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            Administration &amp; Linux Operations
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Users &amp; RBAC, glass interface theme, backups, system doctor diagnostics, and commissioning checklists
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="glass-seg" role="tablist" aria-label="Administration sections">
            {(
              [
                ['users', 'Users & Access'],
                ['appearance', 'Appearance'],
                ['backups', 'Backups & Storage'],
                ['linux', 'Linux & Diagnostics'],
                ['commissioning', 'Commissioning'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                onClick={() => setSubTab(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>

          {!isAuditor && (
            <button
              onClick={handleBackup}
              className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-[11px] whitespace-nowrap"
            >
              <Database className="w-3.5 h-3.5" />
              <span>Snapshot DB</span>
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-[14px] text-slate-900 dark:text-slate-100">
          {notice}
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-[14px] border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {subTab === 'users' && (
        <div className="space-y-5 ui-view-enter">
          <div className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--glass-line)] text-sm font-semibold">
              Operator Accounts &amp; Roles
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
                <tbody className="divide-y divide-[var(--glass-line)]">
                  {data.users.map((u) => (
                    <tr key={u.id} className="hover:bg-[var(--glass-hover)]">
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
              <form
                onSubmit={handleCreateUser}
                className="p-4 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-2 md:grid-cols-3 gap-2 text-xs"
              >
                <input
                  type="text"
                  required
                  placeholder="Username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px]"
                />
                <input
                  type="text"
                  required
                  placeholder="Full Name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px]"
                />
                <input
                  type="email"
                  required
                  placeholder="Email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px]"
                />
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px]"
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
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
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
                  className="glass-input px-2.5 py-1.5 rounded-[11px]"
                />
                <button
                  type="submit"
                  className="glass-btn-primary inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-[11px] font-semibold"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>Create User</span>
                </button>
              </form>
            )}
          </div>

          <div className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--glass-line)] text-sm font-semibold">
              Role Permissions Reference
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Role</th>
                    <th className="text-left px-4 py-2 font-medium">Call Records Scope</th>
                    <th className="text-left px-4 py-2 font-medium">Tariffs &amp; Accounting</th>
                    <th className="text-left px-4 py-2 font-medium">PBX &amp; Organization</th>
                    <th className="text-left px-4 py-2 font-medium">Administration</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--glass-line)]">
                  {RBAC_MATRIX.map((r) => (
                    <tr key={r.role} className="hover:bg-[var(--glass-hover)]">
                      <td className="px-4 py-2 font-semibold">{r.role}</td>
                      <td className="px-4 py-2 font-mono">{r.calls}</td>
                      <td className="px-4 py-2">{r.billing}</td>
                      <td className="px-4 py-2">{r.pbx}</td>
                      <td className="px-4 py-2">{r.admin}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {subTab === 'appearance' && (
        <div className="glass-panel rounded-[18px] p-5 space-y-5 ui-view-enter">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--glass-line)] pb-3">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-teal-700 dark:text-teal-300" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Glass Interface &amp; Theme Appearance
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Persisted in SQLite system settings, logged to the security audit trail, and applied to PDF exports
                </p>
              </div>
            </div>

            {!isAuditor && (
              <button
                type="button"
                disabled={themeSaving}
                onClick={() => persistTheme(uiTheme, true)}
                className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-60"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{themeSaving ? 'Saving...' : 'Save Theme to Server'}</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
            <div>
              <div className="text-slate-600 dark:text-slate-400 mb-1.5 font-medium">Surface Material</div>
              <div className="glass-seg w-full" role="group" aria-label="Surface Material">
                {(
                  [
                    ['glass', 'Frosted Glass'],
                    ['solid', 'Classic Solid'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={uiTheme.designStyle === id}
                    disabled={isAuditor || themeSaving}
                    onClick={() => persistTheme({ ...uiTheme, designStyle: id }, true)}
                    className="glass-seg-btn flex-1 text-slate-700 dark:text-slate-300 disabled:opacity-60"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-slate-600 dark:text-slate-400 mb-1.5 font-medium">Color Mode</div>
              <div className="glass-seg w-full" role="group" aria-label="Color Mode">
                {(
                  [
                    ['light', 'Light'],
                    ['dark', 'Dark'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={uiTheme.colorMode === id}
                    disabled={isAuditor || themeSaving}
                    onClick={() => persistTheme({ ...uiTheme, colorMode: id }, true)}
                    className="glass-seg-btn flex-1 text-slate-700 dark:text-slate-300 disabled:opacity-60"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="lg:col-span-2">
              <div className="text-slate-600 dark:text-slate-400 mb-1.5 font-medium">Accent Palette (UI &amp; Reports)</div>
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
                      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-[11px] border text-xs font-medium transition-colors whitespace-nowrap disabled:opacity-60 ${
                        selected
                          ? 'text-slate-950 dark:text-white font-semibold'
                          : 'glass-subsurface text-slate-700 dark:text-slate-300 hover:brightness-105'
                      }`}
                    >
                      <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: opt.swatch }} />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1 text-xs">
            <div className="glass-subsurface border rounded-[14px] p-3.5">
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
                onPointerUp={(e) =>
                  !isAuditor && persistTheme({ ...uiTheme, glassBlurPx: Number(e.currentTarget.value) }, false)
                }
                onKeyUp={(e) =>
                  !isAuditor && persistTheme({ ...uiTheme, glassBlurPx: Number(e.currentTarget.value) }, false)
                }
                className="w-full accent-teal-700 disabled:opacity-60"
              />
            </div>

            <div className="glass-subsurface border rounded-[14px] p-3.5">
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
                onPointerUp={(e) =>
                  !isAuditor && persistTheme({ ...uiTheme, glassTintPct: Number(e.currentTarget.value) }, false)
                }
                onKeyUp={(e) =>
                  !isAuditor && persistTheme({ ...uiTheme, glassTintPct: Number(e.currentTarget.value) }, false)
                }
                className="w-full accent-teal-700 disabled:opacity-60"
              />
            </div>
          </div>
        </div>
      )}

      {subTab === 'backups' && (
        <div className="space-y-5 ui-view-enter">
          {/* Services Overview (from runtime services) */}
          <div className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Services</h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  If the API stops, collection keeps running. If the database is down, the collector writes to its local
                  spool.
                </p>
              </div>
              <span className="text-xs font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                Disk Spool {(data.spoolSizeBytes / 1024).toFixed(1)} KiB
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Unit</th>
                    <th className="text-left px-4 py-2 font-medium">Function</th>
                    <th className="text-left px-4 py-2 font-medium">State</th>
                    <th className="text-left px-4 py-2 font-medium">Uptime &amp; Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--glass-line)]">
                  {(data.services ?? []).map((svc) => (
                    <tr key={svc.unit} className="hover:bg-[var(--glass-hover)]">
                      <td className="px-4 py-2 font-mono font-medium text-slate-900 dark:text-slate-100">{svc.unit}</td>
                      <td className="px-4 py-2 text-slate-700 dark:text-slate-300">{svc.fn}</td>
                      <td className="px-4 py-2">
                        <span
                          className={`font-medium ${
                            svc.state === 'active'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : svc.state === 'reconnecting'
                                ? 'text-amber-700 dark:text-amber-300'
                                : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {svc.state}
                        </span>
                      </td>
                      <td className="px-4 py-2 font-mono tabular-nums text-slate-600 dark:text-slate-400">
                        {svc.detail}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Backups Table + Download */}
            <div className="lg:col-span-7 glass-panel rounded-[18px] overflow-hidden flex flex-col">
              <div className="px-5 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Backups</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    Verified SQLite snapshots stored on disk · Pre-restore checkpoints preserved automatically
                  </p>
                </div>
                {!isAuditor && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleBackup}
                      className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
                    >
                      <Database className="w-3.5 h-3.5" />
                      <span>Create Snapshot</span>
                    </button>
                    <button
                      type="button"
                      disabled={downloadingFreshBackup}
                      onClick={handleDownloadCurrentBackup}
                      className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-60"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{downloadingFreshBackup ? 'Preparing...' : 'Download Backup'}</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="overflow-x-auto max-h-96">
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">When</th>
                      <th className="text-left px-4 py-2 font-medium">Contents</th>
                      <th className="text-right px-4 py-2 font-medium">Size</th>
                      <th className="text-left px-4 py-2 font-medium">Result</th>
                      {!isAuditor && <th className="text-right px-4 py-2 font-medium">Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {data.backups.length === 0 ? (
                      <tr>
                        <td colSpan={isAuditor ? 4 : 5} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                          No snapshots created yet.
                        </td>
                      </tr>
                    ) : (
                      data.backups.map((b) => (
                        <tr key={b.fileName} className="hover:bg-[var(--glass-hover)]">
                          <td className="px-4 py-2.5 font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                            {formatTimestamp(b.createdAt)}
                          </td>
                          <td className="px-4 py-2.5">
                            <div className="font-medium text-slate-900 dark:text-slate-100">
                              {b.contents || 'Database snapshot'}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[230px]">
                              {b.fileName}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                            {b.sizeBytes >= 1048576
                              ? `${(b.sizeBytes / 1048576).toFixed(2)} MiB`
                              : `${(b.sizeBytes / 1024).toFixed(1)} KiB`}
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`font-medium ${
                                b.status === 'WARN'
                                  ? 'text-amber-700 dark:text-amber-300'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }`}
                            >
                              {b.status || 'OK'}
                            </span>
                          </td>
                          {!isAuditor && (
                            <td className="px-4 py-2.5 text-right">
                              <button
                                type="button"
                                onClick={() =>
                                  apiDownload(`/api/v1/admin/backups/${encodeURIComponent(b.fileName)}`, b.fileName).catch(
                                    (err) => setErrorMsg(err instanceof Error ? err.message : 'Backup download failed')
                                  )
                                }
                                className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-300 font-medium hover:underline whitespace-nowrap"
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>Download</span>
                              </button>
                            </td>
                          )}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Restore by Upload + Storage Sizing Estimator */}
            <div className="lg:col-span-5 space-y-5">
              <div className="glass-panel rounded-[18px] p-5 space-y-3.5">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Restore Database from Backup
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    Upload a downloaded <span className="font-mono">.db</span> backup file to restore call records,
                    tariffs, PBX setup, and settings. A safety checkpoint is saved automatically before replacement.
                  </p>
                </div>

                {isAuditor ? (
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    System Administrator permissions are required to upload and restore database backups.
                  </div>
                ) : (
                  <div className="space-y-3 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] cursor-pointer font-medium whitespace-nowrap">
                        <Upload className="w-3.5 h-3.5" />
                        <span>Choose Backup File</span>
                        <input
                          ref={restoreInputRef}
                          type="file"
                          accept=".db,.sqlite,.sqlite3"
                          className="hidden"
                          onChange={(e) => {
                            const file = e.target.files?.[0] ?? null;
                            setSelectedBackupFile(file);
                            setConfirmRestore(false);
                          }}
                        />
                      </label>
                      {selectedBackupFile && (
                        <span className="font-mono text-slate-700 dark:text-slate-300 truncate max-w-[230px]">
                          {selectedBackupFile.name} ({(selectedBackupFile.size / 1024).toFixed(1)} KiB)
                        </span>
                      )}
                    </div>

                    {selectedBackupFile && !confirmRestore && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmRestore(true)}
                          className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[11px] font-semibold whitespace-nowrap"
                        >
                          <Upload className="w-3.5 h-3.5" />
                          <span>Upload &amp; Restore</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedBackupFile(null);
                            if (restoreInputRef.current) restoreInputRef.current.value = '';
                          }}
                          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium"
                        >
                          Clear
                        </button>
                      </div>
                    )}

                    {selectedBackupFile && confirmRestore && (
                      <div className="glass-subsurface border rounded-[12px] p-3 space-y-2.5">
                        <div className="text-amber-800 dark:text-amber-200 font-medium">
                          Replace the active database with <span className="font-mono">{selectedBackupFile.name}</span>?
                          Collectors pause briefly during validation and swap.
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={restoring}
                            onClick={handleRestoreBackupUpload}
                            className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                          >
                            {restoring ? 'Restoring...' : 'Confirm Restore'}
                          </button>
                          <button
                            type="button"
                            disabled={restoring}
                            onClick={() => setConfirmRestore(false)}
                            className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="glass-panel rounded-[18px] p-5 space-y-4">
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
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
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
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                    >
                      <option value={2}>2 KiB (Compact)</option>
                      <option value={3}>3 KiB (Standard)</option>
                      <option value={5}>5 KiB (Full Metadata)</option>
                    </select>
                  </div>
                </div>
                <div className="pt-3 border-t border-[var(--glass-line)] flex justify-between items-baseline">
                  <span className="text-xs text-slate-600 dark:text-slate-400">Estimated Database Volume</span>
                  <span className="text-lg font-bold font-mono tabular-nums text-teal-700 dark:text-teal-300">
                    {estimatedGiB} GiB
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {subTab === 'linux' && (
        <div className="space-y-5 ui-view-enter">
          {/* Live System Doctor */}
          <div className="glass-panel rounded-[18px] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Activity className="w-4 h-4 text-teal-700 dark:text-teal-300" />
                <div>
                  <h2 className="text-sm font-semibold">Live System Doctor &amp; Runtime Health</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    {doctor ? `Last verified ${formatTimestamp(doctor.checkedAt)}` : 'Real-time checks across SQLite WAL, directories, collectors, and billing'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={doctorLoading}
                onClick={runDoctor}
                className="glass-btn-primary px-3.5 py-1.5 text-xs font-semibold rounded-[11px] disabled:opacity-60"
              >
                {doctorLoading ? 'Running Checks...' : 'Run System Check'}
              </button>
            </div>

            {doctor && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                {doctor.checks.map((chk) => (
                  <div
                    key={chk.name}
                    className="glass-subsurface border rounded-[12px] px-3.5 py-2.5 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">{chk.name}</div>
                      <div className="font-mono text-[11px] text-slate-600 dark:text-slate-400 mt-0.5 break-all">
                        {chk.detail}
                      </div>
                    </div>
                    <span
                      className={`font-mono font-semibold uppercase shrink-0 ${
                        chk.status === 'pass'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : chk.status === 'warn'
                            ? 'text-amber-700 dark:text-amber-300'
                            : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {chk.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-6 glass-panel rounded-[18px] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <Terminal className="w-4 h-4 text-teal-700 dark:text-teal-300" />
                  <span>One-Command Ubuntu / Debian CLI Installer</span>
                </div>
                <button
                  type="button"
                  onClick={handleCopyCommand}
                  className="glass-btn-secondary px-2.5 py-1 rounded-[11px] text-xs font-medium inline-flex items-center gap-1.5"
                >
                  {copiedCmd ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedCmd ? 'Copied' : 'Copy Command'}</span>
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                <div className="sm:col-span-2">
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">GitHub Owner / Repo</label>
                  <input
                    type="text"
                    value={repoSlug}
                    onChange={(e) => setRepoSlug(e.target.value)}
                    className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">Branch</label>
                  <input
                    type="text"
                    value={repoBranch}
                    onChange={(e) => setRepoBranch(e.target.value)}
                    className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono text-xs"
                  />
                </div>
              </div>
              <pre className="p-3 rounded-[11px] bg-slate-950/90 text-teal-200 font-mono text-[11px] whitespace-pre-wrap break-all border border-white/10">
                {oneLineInstallCmd}
              </pre>
              <details className="text-xs">
                <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-300 select-none">
                  View generated systemd unit (packaging/systemd/smdr-insight.service)
                </summary>
                <pre className="mt-2 p-3 rounded-[11px] bg-slate-950/90 text-slate-200 font-mono text-[11px] overflow-x-auto border border-white/10">
                  {SYSTEMD_UNIT_SNIPPET}
                </pre>
              </details>
            </div>

            <div className="lg:col-span-6 glass-panel rounded-[18px] overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--glass-line)] text-sm font-semibold">
                Security &amp; Configuration Audit Log
              </div>
              <div className="max-h-80 overflow-y-auto divide-y divide-[var(--glass-line)] text-xs">
                {data.auditLogs.map((log) => (
                  <div key={log.id} className="px-4 py-2">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">{log.action}</span>
                      <span className="font-mono text-slate-500 dark:text-slate-400">
                        {formatTimestamp(log.created_at)}
                      </span>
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
      )}

      {subTab === 'commissioning' && (() => {
        const q = guidelineSearch.trim().toLowerCase();
        const filteredRules = MIVB_SMDR_GOLDEN_RULES.filter((row) => {
          if (guidelineFilter === 'required') {
            if (!row.requiredVal || row.requiredVal === 'No') return false;
          } else if (guidelineFilter === 'disable') {
            if (row.requiredVal !== 'No') return false;
          } else if (guidelineFilter === 'optional') {
            if (row.requiredVal !== '') return false;
          }
          if (!q) return true;
          return (
            row.field.toLowerCase().includes(q) ||
            row.requiredVal.toLowerCase().includes(q) ||
            row.notes.toLowerCase().includes(q)
          );
        });
        const requiredCount = MIVB_SMDR_GOLDEN_RULES.filter((r) => r.requiredVal && r.requiredVal !== 'No').length;
        const disableCount = MIVB_SMDR_GOLDEN_RULES.filter((r) => r.requiredVal === 'No').length;
        const optionalCount = MIVB_SMDR_GOLDEN_RULES.filter((r) => r.requiredVal === '').length;

        return (
          <div className="space-y-5 ui-view-enter">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className="lg:col-span-6 glass-panel rounded-[18px] p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ClipboardCheck className="w-4 h-4 text-teal-700 dark:text-teal-300" />
                    <h2 className="text-sm font-semibold">First-Time Site Commissioning Wizard</h2>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    {WIZARD_STEPS.filter((s) => commissioning.wizard[s.id]).length}/{WIZARD_STEPS.length} complete
                  </span>
                </div>
                <div className="space-y-2.5 text-xs">
                  {WIZARD_STEPS.map((step, idx) => {
                    const done = Boolean(commissioning.wizard[step.id]);
                    return (
                      <label
                        key={step.id}
                        className="glass-subsurface border rounded-[12px] p-3 flex items-start gap-3 cursor-pointer hover:bg-[var(--glass-hover)]"
                      >
                        <input
                          type="checkbox"
                          disabled={isAuditor}
                          checked={done}
                          onChange={() => toggleCommissioning('wizard', step.id)}
                          className="mt-0.5"
                        />
                        <div className="min-w-0">
                          <div className={`font-semibold ${done ? 'line-through text-slate-500' : 'text-slate-900 dark:text-slate-100'}`}>
                            {idx + 1}. {step.title}
                          </div>
                          <div className="text-slate-600 dark:text-slate-400 mt-0.5">{step.detail}</div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="lg:col-span-6 glass-panel rounded-[18px] p-5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    <h2 className="text-sm font-semibold">Production Cutover Acceptance Checklist</h2>
                  </div>
                  <span className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400">
                    {ACCEPTANCE_ITEMS.filter((i) => commissioning.acceptance[i.id]).length}/{ACCEPTANCE_ITEMS.length} signed off
                  </span>
                </div>
                <div className="space-y-2.5 text-xs">
                  {ACCEPTANCE_ITEMS.map((item) => {
                    const done = Boolean(commissioning.acceptance[item.id]);
                    return (
                      <label
                        key={item.id}
                        className="glass-subsurface border rounded-[12px] p-3 flex items-center gap-3 cursor-pointer hover:bg-[var(--glass-hover)]"
                      >
                        <input
                          type="checkbox"
                          disabled={isAuditor}
                          checked={done}
                          onChange={() => toggleCommissioning('acceptance', item.id)}
                        />
                        <span className={done ? 'line-through text-slate-500' : 'text-slate-900 dark:text-slate-100'}>
                          {item.label}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {commissioning.updatedAt && (
                  <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 pt-1">
                    Saved to SQLite system_settings at {formatTimestamp(commissioning.updatedAt)}
                  </div>
                )}
              </div>
            </div>

            <div className="glass-panel rounded-[18px] overflow-hidden">
              <div className="px-5 py-4 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <FileText className="w-4 h-4 text-teal-700 dark:text-teal-300 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      MiVoice Business SMDR Options Configuration Guidelines
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                      MiVB Platform Golden Rules Settings · Document Version 1.0 · Complete 36-field SMDR Options baseline
                    </p>
                  </div>
                </div>

                <a
                  href="/assets/aistudio/SMDR_Options_MIVB_bc501d60.pdf"
                  download="SMDR_Options_MIVB.pdf"
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download Reference PDF</span>
                </a>
              </div>

              <div className="px-5 py-3 border-b border-[var(--glass-line)] glass-subsurface space-y-3">
                <div className="glass-notice px-3.5 py-2.5 rounded-[12px] text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
                  <span className="font-semibold">Live TCP Collector Note:</span> When collecting real-time SMDR directly
                  over TCP port <span className="font-mono font-semibold">1752</span> with SMDR Insight, set{' '}
                  <span className="font-semibold">SMDR Real Time Reporting</span> to{' '}
                  <span className="font-semibold text-emerald-700 dark:text-emerald-300">Yes</span> alongside{' '}
                  <span className="font-semibold">SMDR Port Enabled = Yes</span> and{' '}
                  <span className="font-semibold">SMDR Extended Reporting Level 1 &amp; 2 = Yes</span>, and assign a
                  unique <span className="font-semibold">System Identification</span> (<span className="font-mono">0–999</span>).
                  Keep <span className="font-semibold">Report Meter Pulses</span> and{' '}
                  <span className="font-semibold">SMDR Meter Unit Per Station</span> disabled (<span className="font-semibold">No</span>)
                  to prevent trailing zeros or malformed fixed-width fields.
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs">
                  <div className="glass-seg" role="group" aria-label="Filter MiVB SMDR options">
                    {(
                      [
                        ['all', `All (${MIVB_SMDR_GOLDEN_RULES.length})`],
                        ['required', `Required / Conditional (${requiredCount})`],
                        ['disable', `Keep No (${disableCount})`],
                        ['optional', `Optional (${optionalCount})`],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={guidelineFilter === id}
                        onClick={() => setGuidelineFilter(id)}
                        className="glass-seg-btn text-slate-700 dark:text-slate-300"
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="relative w-full sm:w-72">
                    <Search className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={guidelineSearch}
                      onChange={(e) => setGuidelineSearch(e.target.value)}
                      placeholder="Filter field name or note..."
                      aria-label="Filter MiVB SMDR options"
                      className="glass-input w-full pl-8 pr-3 py-1.5 rounded-[11px] text-xs"
                    />
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                    <tr>
                      <th className="text-left px-4 py-2.5 font-medium w-10">#</th>
                      <th className="text-left px-4 py-2.5 font-medium min-w-[260px]">Field Name</th>
                      <th className="text-left px-4 py-2.5 font-medium whitespace-nowrap">Default Value</th>
                      <th className="text-left px-4 py-2.5 font-medium whitespace-nowrap">Required Value</th>
                      <th className="text-left px-4 py-2.5 font-medium min-w-[300px]">MCX Notes &amp; Guidance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {filteredRules.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                          No MiVB SMDR options match the current filter.
                        </td>
                      </tr>
                    ) : (
                      filteredRules.map((row) => {
                        const rowNum = MIVB_SMDR_GOLDEN_RULES.indexOf(row) + 1;
                        const reqClass =
                          row.requiredVal === 'No'
                            ? 'text-amber-700 dark:text-amber-300 font-semibold'
                            : row.requiredVal === 'No/Yes'
                              ? 'text-sky-700 dark:text-sky-300 font-semibold'
                              : row.requiredVal
                                ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                                : 'text-slate-400 dark:text-slate-500';
                        return (
                          <tr key={row.field} className="hover:bg-[var(--glass-hover)] align-top">
                            <td className="px-4 py-2.5 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                              {rowNum}
                            </td>
                            <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100">
                              {row.field}
                            </td>
                            <td className="px-4 py-2.5 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              {row.defaultVal || '—'}
                            </td>
                            <td className={`px-4 py-2.5 font-mono whitespace-nowrap ${reqClass}`}>
                              {row.requiredVal || '—'}
                            </td>
                            <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300 leading-relaxed">
                              {row.notes || <span className="text-slate-400 dark:text-slate-500">—</span>}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
