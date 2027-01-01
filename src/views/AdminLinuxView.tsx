import {
  Activity,
  Archive,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Database,
  Download,
  Eye,
  EyeOff,
  FileText,
  KeyRound,
  Play,
  Search,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { Notice } from '../components/Notice.tsx';
import { useUrlState } from '../hooks/useUrlState.ts';
import { apiDownload, apiFetch, formatTimestamp, setAuthToken } from '../lib/api.ts';
import { MIVB_SMDR_GOLDEN_RULES } from '../lib/mivbGuidelines.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
import { normalizeUiTheme } from '../lib/theme.ts';
import type { UiThemeSettings, UserRole } from '../types/smdr.ts';

interface DataRetentionPolicy {
  enabled: boolean;
  rawRecordsDays: number;
  callRecordsDays: number;
  eventsAndAlertsDays: number;
  auditLogsDays: number;
  backupRetentionCount: number;
  archiveBeforePurge: boolean;
  lastRunAt: string | null;
  lastRunSummary: string | null;
}

interface DataRetentionPreview {
  checkedAt: string;
  policy: DataRetentionPolicy;
  counts: {
    rawRecords: number;
    callLegs: number;
    callRecords: number;
    skippedOpenPeriodCalls: number;
    parseErrors: number;
    pbxEvents: number;
    acknowledgedAlerts: number;
    auditLogs: number;
    backupsToPrune: number;
  };
  totalDatabaseRows: number;
}

interface ArchiveFileItem {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
}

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
    password_changed_at?: string | null;
  }>;
  departments?: Array<{
    id: number;
    name: string;
    division: string;
  }>;
  backups: Array<{
    fileName: string;
    sizeBytes: number;
    createdAt: string;
    contents?: string;
    status?: string;
  }>;
  archives?: ArchiveFileItem[];
  retentionPolicy?: DataRetentionPolicy;
  services?: Array<{
    unit: string;
    fn: string;
    state: string;
    detail: string;
  }>;
  spoolSizeBytes: number;
  uiTheme?: UiThemeSettings;
}

const DEFAULT_RETENTION_POLICY: DataRetentionPolicy = {
  enabled: false,
  rawRecordsDays: 90,
  callRecordsDays: 0,
  eventsAndAlertsDays: 180,
  auditLogsDays: 0,
  backupRetentionCount: 14,
  archiveBeforePurge: true,
  lastRunAt: null,
  lastRunSummary: null,
};

interface DoctorCheck {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

const RBAC_MATRIX: Array<{ role: string; calls: string; billing: string; pbx: string; admin: string }> = [
  { role: 'Super Administrator', calls: 'All Sites', billing: 'Full Write', pbx: 'Full Write', admin: 'Full + Users' },
  { role: 'System Administrator', calls: 'All Sites', billing: 'Re-rate & Rules', pbx: 'Full Write', admin: 'System & Backups' },
  { role: 'Billing Administrator', calls: 'All Sites', billing: 'Full Write', pbx: 'Assign Tariffs', admin: 'No' },
  { role: 'Department Manager', calls: 'Own Dept', billing: 'Dept Chargeback', pbx: 'Read', admin: 'No' },
  { role: 'Supervisor', calls: 'Own Dept', billing: 'Read + Ack Alerts', pbx: 'Read', admin: 'No' },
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
  { id: 'acc_systemd', label: 'Server service & firewall allowlist documented for on-prem cutover' },
];

interface AdminLinuxViewProps {
  uiTheme: UiThemeSettings;
  userRole?: UserRole;
  onThemeChange: (next: UiThemeSettings) => void;
  onDatabaseRestored?: () => void | Promise<void>;
}

export function AdminLinuxView({
  uiTheme,
  userRole,
  onThemeChange,
  onDatabaseRestored,
}: AdminLinuxViewProps) {
  const isAuditor = userRole === 'Auditor';
  const isSuperAdmin = !userRole || userRole === 'Super Administrator';
  const [subTab, setSubTab] = useUrlState<'users' | 'system' | 'backups' | 'commissioning'>(
    'tab',
    'users',
    ['users', 'system', 'backups', 'commissioning']
  );
  const [confirmToggleUser, setConfirmToggleUser] = useState<{ id: number; username: string; active: boolean } | null>(null);
  const [data, setData] = useState<AdminOverview | null>(null);
  const [doctor, setDoctor] = useState<{ checkedAt: string; checks: DoctorCheck[] } | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [commissioning, setCommissioning] = useState<{
    wizard: Record<string, boolean>;
    acceptance: Record<string, boolean>;
    updatedAt?: string;
  }>({ wizard: {}, acceptance: {} });
  const commissioningRef = useRef(commissioning);
  commissioningRef.current = commissioning;
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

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
  const [creatingUser, setCreatingUser] = useState(false);

  // Backup & Restore state
  const [selectedBackupFile, setSelectedBackupFile] = useState<File | null>(null);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [downloadingFreshBackup, setDownloadingFreshBackup] = useState(false);
  const [togglingUserId, setTogglingUserId] = useState<number | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const overviewSeqRef = useRef(0);
  const doctorSeqRef = useRef(0);
  const commissioningSeqRef = useRef(0);
  const uiThemeRef = useRef(uiTheme);
  uiThemeRef.current = uiTheme;

  // Admin password reset state
  const [resetTarget, setResetTarget] = useState<{ id: number; username: string } | null>(null);
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resetSaving, setResetSaving] = useState(false);
  const [resetError, setResetError] = useState('');

  // Retention & archival state
  const [retentionPolicy, setRetentionPolicy] = useState<DataRetentionPolicy>(DEFAULT_RETENTION_POLICY);
  const [retentionPreview, setRetentionPreview] = useState<DataRetentionPreview | null>(null);
  const [archives, setArchives] = useState<ArchiveFileItem[]>([]);
  const [retentionLoading, setRetentionLoading] = useState(false);
  const [retentionSaving, setRetentionSaving] = useState(false);
  const [retentionRunning, setRetentionRunning] = useState(false);
  const [confirmRetentionRun, setConfirmRetentionRun] = useState(false);

  // Commissioning SMDR Options reference filter
  const [guidelineFilter, setGuidelineFilter] = useState<'all' | 'required' | 'disable' | 'optional'>('all');
  const [guidelineSearch, setGuidelineSearch] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function loadOverview() {
    const seq = ++overviewSeqRef.current;
    try {
      const [res, comm, ret] = await Promise.all([
        apiFetch<AdminOverview>('/api/v1/admin/overview'),
        apiFetch<{ wizard: Record<string, boolean>; acceptance: Record<string, boolean>; updatedAt?: string }>(
          '/api/v1/admin/commissioning'
        ).catch(() => ({ wizard: {}, acceptance: {} })),
        apiFetch<{
          policy: DataRetentionPolicy;
          archives: ArchiveFileItem[];
          preview: DataRetentionPreview;
        }>('/api/v1/admin/retention').catch(() => null),
      ]);
      if (!mountedRef.current || seq !== overviewSeqRef.current) return;
      setErrorMsg('');
      setData(res);
      commissioningRef.current = comm;
      setCommissioning(comm);
      if (ret) {
        setRetentionPolicy(ret.policy);
        setArchives(ret.archives ?? []);
        setRetentionPreview(ret.preview);
      } else {
        if (res.retentionPolicy) setRetentionPolicy(res.retentionPolicy);
        if (res.archives) setArchives(res.archives);
      }
      if (res.departments && res.departments.length > 0) {
        setDepartmentId((prev) => prev || String(res.departments![0].id));
      }
      if (res.uiTheme) {
        const currentTheme = uiThemeRef.current;
        onThemeChange(
          normalizeUiTheme(
            { ...res.uiTheme, colorMode: currentTheme.colorMode },
            currentTheme
          )
        );
      }
    } catch (err) {
      if (!mountedRef.current || seq !== overviewSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load administration panel');
    }
  }

  async function runDoctor() {
    const seq = ++doctorSeqRef.current;
    setDoctorLoading(true);
    setErrorMsg('');
    try {
      const res = await apiFetch<{ checkedAt: string; checks: DoctorCheck[] }>('/api/v1/admin/doctor');
      if (!mountedRef.current || seq !== doctorSeqRef.current) return;
      setDoctor(res);
    } catch (err) {
      if (!mountedRef.current || seq !== doctorSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to run system diagnostics');
    } finally {
      if (mountedRef.current && seq === doctorSeqRef.current) {
        setDoctorLoading(false);
      }
    }
  }

  useEffect(() => {
    loadOverview();
  }, []);

  useEffect(() => {
    if (subTab === 'system' && !doctor) {
      runDoctor();
    }
  }, [subTab]);

  async function handleBackup() {
    if (creatingBackup) return;
    setCreatingBackup(true);
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ fileName: string }>('/api/v1/admin/backup', { method: 'POST' });
      if (!mountedRef.current) return;
      setNotice(`Database backup snapshot created: ${res.fileName}`);
      loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create database snapshot');
    } finally {
      if (mountedRef.current) setCreatingBackup(false);
    }
  }

  async function handleDownloadCurrentBackup() {
    if (downloadingFreshBackup) return;
    setDownloadingFreshBackup(true);
    setNotice('');
    setErrorMsg('');
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const suggestedName = `smdr-insight-backup-${stamp}.db`;
      await apiDownload('/api/v1/admin/backup/download', suggestedName);
      if (!mountedRef.current) return;
      setNotice('Created and downloaded database backup snapshot.');
      loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to download database backup');
    } finally {
      if (mountedRef.current) setDownloadingFreshBackup(false);
    }
  }

  async function handleRestoreBackupUpload() {
    if (!selectedBackupFile || restoring) return;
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
      if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Database backup restore failed');
    } finally {
      if (mountedRef.current) setRestoring(false);
    }
  }

  async function handleCreateUser(e: FormEvent) {
    e.preventDefault();
    if (creatingUser) return;
    setNotice('');
    setErrorMsg('');
    const requiresDepartment = role === 'Department Manager' || role === 'Supervisor' || role === 'Employee';
    setCreatingUser(true);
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
      if (!mountedRef.current) return;
      setUsername('');
      setFullName('');
      setEmail('');
      setPassword('');
      setNotice('Operator account created.');
      loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create operator account');
    } finally {
      if (mountedRef.current) setCreatingUser(false);
    }
  }

  async function handleToggleUser(id: number, targetUsername: string) {
    if (togglingUserId !== null) return;
    setTogglingUserId(id);
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ active: boolean }>(`/api/v1/admin/users/${id}/toggle`, { method: 'PATCH' });
      if (!mountedRef.current) return;
      setNotice(`Operator "${targetUsername}" is now ${res.active ? 'active' : 'inactive'}.`);
      loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update operator status');
    } finally {
      if (mountedRef.current) setTogglingUserId(null);
    }
  }

  async function handleResetUserPassword(e: FormEvent) {
    e.preventDefault();
    if (!resetTarget || resetSaving) return;
    setNotice('');
    setErrorMsg('');
    setResetError('');
    if (resetNewPassword.length < 8) {
      setResetError('New password must be at least 8 characters.');
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setResetError('Reset password and confirmation do not match.');
      return;
    }
    setResetSaving(true);
    try {
      const res = await apiFetch<{ ok: boolean; username: string; token?: string }>(
        `/api/v1/admin/users/${resetTarget.id}/reset-password`,
        {
          method: 'POST',
          body: JSON.stringify({ newPassword: resetNewPassword }),
        }
      );
      if (!mountedRef.current) return;
      if (res.token) {
        setAuthToken(res.token);
      }
      setNotice(`Password reset for "${res.username}". All prior sessions for this operator have been revoked.`);
      setResetTarget(null);
      setResetNewPassword('');
      setResetConfirmPassword('');
      setShowResetPassword(false);
      setResetError('');
      await loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setResetError(err instanceof Error ? err.message : 'Failed to reset operator password');
    } finally {
      if (mountedRef.current) setResetSaving(false);
    }
  }

  function retentionPayload(policy: DataRetentionPolicy) {
    return {
      enabled: policy.enabled,
      rawRecordsDays: policy.rawRecordsDays,
      callRecordsDays: policy.callRecordsDays,
      eventsAndAlertsDays: policy.eventsAndAlertsDays,
      auditLogsDays: policy.auditLogsDays,
      backupRetentionCount: policy.backupRetentionCount,
      archiveBeforePurge: policy.archiveBeforePurge,
    };
  }

  async function handlePreviewRetention(overridePolicy: DataRetentionPolicy = retentionPolicy): Promise<boolean> {
    if (retentionLoading || retentionSaving || retentionRunning) return false;
    setRetentionLoading(true);
    setErrorMsg('');
    try {
      const preview = await apiFetch<DataRetentionPreview>('/api/v1/admin/retention/preview', {
        method: 'POST',
        body: JSON.stringify(retentionPayload(overridePolicy)),
      });
      if (!mountedRef.current) return false;
      setRetentionPreview(preview);
      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to preview data retention impact');
      return false;
    } finally {
      if (mountedRef.current) setRetentionLoading(false);
    }
  }

  async function handleSaveRetentionPolicy(e: FormEvent) {
    e.preventDefault();
    if (retentionSaving || retentionRunning) return;
    setNotice('');
    setErrorMsg('');
    setRetentionSaving(true);
    try {
      const res = await apiFetch<{ policy: DataRetentionPolicy; preview: DataRetentionPreview }>(
        '/api/v1/admin/retention',
        {
          method: 'PUT',
          body: JSON.stringify(retentionPayload(retentionPolicy)),
        }
      );
      if (!mountedRef.current) return;
      setRetentionPolicy(res.policy);
      setRetentionPreview(res.preview);
      setConfirmRetentionRun(false);
      setNotice(
        res.policy.enabled
          ? 'Saved automatic daily data retention & archival policy.'
          : 'Saved data retention policy (scheduled daily cleanup disabled).'
      );
      await loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save retention policy');
    } finally {
      if (mountedRef.current) setRetentionSaving(false);
    }
  }

  async function handleRunRetentionNow() {
    if (retentionRunning || retentionSaving) return;
    setNotice('');
    setErrorMsg('');
    setRetentionRunning(true);
    try {
      const res = await apiFetch<{
        result: { summary: string; archiveFileName: string | null };
        policy: DataRetentionPolicy;
        archives: ArchiveFileItem[];
        preview: DataRetentionPreview;
      }>('/api/v1/admin/retention/run', {
        method: 'POST',
        body: JSON.stringify(retentionPayload(retentionPolicy)),
      });
      if (!mountedRef.current) return;
      setRetentionPolicy(res.policy);
      setArchives(res.archives ?? []);
      setRetentionPreview(res.preview);
      setConfirmRetentionRun(false);
      setNotice(res.result.summary);
      await loadOverview();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Data retention archival run failed');
    } finally {
      if (mountedRef.current) setRetentionRunning(false);
    }
  }

  async function toggleCommissioning(kind: 'wizard' | 'acceptance', key: string) {
    if (isAuditor) return;
    setErrorMsg('');
    const previousCommissioning = commissioningRef.current;
    const nextState = {
      wizard:
        kind === 'wizard'
          ? { ...previousCommissioning.wizard, [key]: !previousCommissioning.wizard[key] }
          : previousCommissioning.wizard,
      acceptance:
        kind === 'acceptance'
          ? { ...previousCommissioning.acceptance, [key]: !previousCommissioning.acceptance[key] }
          : previousCommissioning.acceptance,
    };
    const optimistic = { ...previousCommissioning, ...nextState };
    commissioningRef.current = optimistic;
    const seq = ++commissioningSeqRef.current;
    setCommissioning(optimistic);
    try {
      const saved = await apiFetch<typeof commissioning>('/api/v1/admin/commissioning', {
        method: 'PUT',
        body: JSON.stringify(nextState),
      });
      if (!mountedRef.current || seq !== commissioningSeqRef.current) return;
      commissioningRef.current = saved;
      setCommissioning(saved);
    } catch (err) {
      if (!mountedRef.current || seq !== commissioningSeqRef.current) return;
      commissioningRef.current = previousCommissioning;
      setCommissioning(previousCommissioning);
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save commissioning checklist');
    }
  }

  const estimatedGiB = ((dailyRecords * 30 * retentionMonths * kbPerRecord * 1024) / 1073741824).toFixed(1);

  if (!data && errorMsg) {
    return (
      <div
        role="alert"
        className="glass-panel rounded-[18px] p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4"
      >
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={() => void loadOverview()}
          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) {
    return (
      <div role="status" className="text-xs text-slate-600 dark:text-slate-400">
        Loading administration panel...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            Administration &amp; System Operations
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Users &amp; RBAC, system diagnostics, backups &amp; retention, and commissioning checklists
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
          <div
            className="glass-seg overflow-x-auto flex-nowrap max-w-full min-w-0"
            role="tablist"
            aria-label="Administration sections"
            onKeyDown={(e) =>
              handleTabListKeyDown(e, ['users', 'system', 'backups', 'commissioning'] as const, subTab, setSubTab)
            }
          >
            {(
              [
                ['users', 'Users & Access'],
                ['system', 'System'],
                ['backups', 'Backups'],
                ['commissioning', 'Commissioning'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                tabIndex={subTab === id ? 0 : -1}
                onClick={() => setSubTab(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
              >
                {label}
              </button>
            ))}
          </div>

          {!isAuditor && (
            <button
              type="button"
              disabled={creatingBackup}
              onClick={() => void handleBackup()}
              className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-60"
            >
              <Database className="w-3.5 h-3.5" />
              <span>{creatingBackup ? 'Snapshotting...' : 'Snapshot DB'}</span>
            </button>
          )}
        </div>
      </div>

      {notice && (
        <Notice variant="success" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      )}

      {errorMsg && (
        <Notice variant="error" onDismiss={() => setErrorMsg('')}>
          {errorMsg}
        </Notice>
      )}

      {subTab === 'users' && (
        <div className="space-y-5 ui-view-enter">
          <div className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--glass-line)] text-sm font-semibold">
              Operator Accounts &amp; Roles
            </div>
            <div
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              tabIndex={0}
              role="region"
              aria-label="Administration users table"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Username</th>
                    <th className="text-left px-4 py-2 font-medium">Name</th>
                    <th className="text-left px-4 py-2 font-medium">Role</th>
                    <th className="text-left px-4 py-2 font-medium">Last Login</th>
                    <th className="text-left px-4 py-2 font-medium">Password Updated</th>
                    <th className="text-right px-4 py-2 font-medium">Status</th>
                    {isSuperAdmin && <th className="text-right px-4 py-2 font-medium">Credentials</th>}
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
                      <td className="px-4 py-2 font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                        {formatTimestamp(u.password_changed_at)}
                      </td>
                      <td className="px-4 py-2 text-right">
                        {isSuperAdmin ? (
                          <button
                            type="button"
                            disabled={togglingUserId !== null}
                            onClick={() => setConfirmToggleUser({ id: u.id, username: u.username, active: Boolean(u.active) })}
                            className={`text-xs font-medium hover:underline disabled:opacity-50 ${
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
                      {isSuperAdmin && (
                        <td className="px-4 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              setResetTarget({ id: u.id, username: u.username });
                              setResetNewPassword('');
                              setResetConfirmPassword('');
                              setShowResetPassword(false);
                              setResetError('');
                              setErrorMsg('');
                              setNotice('');
                            }}
                            className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap"
                          >
                            <KeyRound className="w-3 h-3" />
                            <span>Reset Password</span>
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {isSuperAdmin && resetTarget && (
              <form
                onSubmit={handleResetUserPassword}
                className="p-4 border-t border-[var(--glass-line)] glass-notice space-y-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      Admin Password Reset for <span className="font-mono">{resetTarget.username}</span>
                    </div>
                    <div className="text-slate-600 dark:text-slate-300">
                      Saving sets a new password and immediately revokes all existing sessions for this operator.
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 items-center">
                  <div className="relative">
                    <input
                      type={showResetPassword ? 'text' : 'password'}
                      required
                      disabled={resetSaving}
                      minLength={8}
                      maxLength={128}
                      autoComplete="new-password"
                      placeholder="New Password (8+ chars)"
                      aria-label="New password"
                      value={resetNewPassword}
                      onChange={(e) => {
                        setResetNewPassword(e.target.value);
                        if (resetError) setResetError('');
                      }}
                      className="glass-input w-full pl-3 pr-9 py-1.5 rounded-[11px] disabled:opacity-60"
                    />
                    <button
                      type="button"
                      disabled={resetSaving}
                      onClick={() => setShowResetPassword((v) => !v)}
                      aria-label={showResetPassword ? 'Hide reset password' : 'Show reset password'}
                      className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[30px] min-h-[30px] inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 disabled:opacity-50"
                    >
                      {showResetPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                  <input
                    type={showResetPassword ? 'text' : 'password'}
                    required
                    disabled={resetSaving}
                    minLength={8}
                    maxLength={128}
                    autoComplete="new-password"
                    placeholder="Confirm New Password"
                    aria-label="Confirm new password"
                    value={resetConfirmPassword}
                    onChange={(e) => {
                      setResetConfirmPassword(e.target.value);
                      if (resetError) setResetError('');
                    }}
                    className="glass-input w-full px-3 py-1.5 rounded-[11px] disabled:opacity-60"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={resetSaving}
                      className="glass-btn-primary px-3.5 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-60"
                    >
                      {resetSaving ? 'Resetting...' : 'Apply Password Reset'}
                    </button>
                    <button
                      type="button"
                      disabled={resetSaving}
                      onClick={() => {
                        setResetTarget(null);
                        setResetNewPassword('');
                        setResetConfirmPassword('');
                        setResetError('');
                        setErrorMsg('');
                      }}
                      className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
                {resetError && (
                  <div role="alert" className="text-red-700 dark:text-red-300 font-medium">
                    {resetError}
                  </div>
                )}
              </form>
            )}

            {isSuperAdmin && (
              <form
                onSubmit={handleCreateUser}
                className="p-4 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-2 md:grid-cols-3 gap-2 text-xs"
              >
                <input
                  type="text"
                  required
                  disabled={creatingUser}
                  minLength={3}
                  maxLength={40}
                  placeholder="Username"
                  aria-label="New user username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
                <input
                  type="text"
                  required
                  disabled={creatingUser}
                  minLength={2}
                  maxLength={80}
                  placeholder="Full Name"
                  aria-label="New user full name"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
                <input
                  type="email"
                  required
                  disabled={creatingUser}
                  placeholder="Email"
                  aria-label="New user email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
                <select
                  aria-label="New user role"
                  disabled={creatingUser}
                  value={role}
                  onChange={(e) => setRole(e.target.value as UserRole)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                >
                  <option value="Super Administrator">Super Administrator</option>
                  <option value="System Administrator">System Administrator</option>
                  <option value="Billing Administrator">Billing Administrator</option>
                  <option value="Department Manager">Department Manager</option>
                  <option value="Supervisor">Supervisor</option>
                  <option value="Auditor">Auditor</option>
                  <option value="Report Viewer">Report Viewer</option>
                  <option value="Employee">Employee</option>
                </select>
                {(role === 'Department Manager' || role === 'Supervisor' || role === 'Employee') && (
                  <select
                    required
                    disabled={creatingUser}
                    value={departmentId}
                    onChange={(e) => setDepartmentId(e.target.value)}
                    aria-label="Assigned Department"
                    className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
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
                  disabled={creatingUser}
                  minLength={8}
                  maxLength={128}
                  autoComplete="new-password"
                  placeholder="Password (8+ chars)"
                  aria-label="New user password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={creatingUser}
                  className="glass-btn-primary inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>{creatingUser ? 'Creating...' : 'Create User'}</span>
                </button>
              </form>
            )}
          </div>

          <div className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-4 py-3 border-b border-[var(--glass-line)] text-sm font-semibold">
              Role Permissions Reference
            </div>
            <div
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              tabIndex={0}
              role="region"
              aria-label="Roles and permissions matrix"
            >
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

      {subTab === 'system' && (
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
            <div
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              tabIndex={0}
              role="region"
              aria-label="System services table"
            >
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

          {/* Live System Doctor */}
          <div className="glass-panel rounded-[18px] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Activity className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]" />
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

        </div>
      )}

      {subTab === 'backups' && (
        <div className="space-y-5 ui-view-enter">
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
                      disabled={creatingBackup}
                      onClick={() => void handleBackup()}
                      className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap disabled:opacity-60"
                    >
                      <Database className="w-3.5 h-3.5" />
                      <span>{creatingBackup ? 'Creating...' : 'Create Snapshot'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={downloadingFreshBackup}
                      onClick={() => void handleDownloadCurrentBackup()}
                      className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-60"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{downloadingFreshBackup ? 'Preparing...' : 'Download Backup'}</span>
                    </button>
                  </div>
                )}
              </div>

              <div
                className="overflow-x-auto max-h-96 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                tabIndex={0}
                role="region"
                aria-label="Database backups table"
              >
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
                                    (err) => {
                                      if (mountedRef.current) {
                                        setErrorMsg(err instanceof Error ? err.message : 'Backup download failed');
                                      }
                                    }
                                  )
                                }
                                className="inline-flex items-center gap-1 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline whitespace-nowrap"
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
                      <label
                        className={`glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap focus-within:ring-2 focus-within:ring-[var(--accent-primary)] ${
                          restoring ? 'opacity-60 pointer-events-none' : 'cursor-pointer'
                        }`}
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Choose Backup File</span>
                        <input
                          ref={restoreInputRef}
                          type="file"
                          disabled={restoring}
                          accept=".db,.sqlite,.sqlite3"
                          className="sr-only"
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
                            onClick={() => void handleRestoreBackupUpload()}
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
                    aria-label="SMDR records per day"
                    min={1000}
                    max={200000}
                    step={1000}
                    value={dailyRecords}
                    onChange={(e) => setDailyRecords(Number(e.target.value))}
                    className="w-full accent-[var(--accent-primary)]"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Retention</label>
                    <select
                      aria-label="Storage estimator retention period"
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
                      aria-label="Storage estimator footprint per record"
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
                  <span className="text-lg font-bold font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                    {estimatedGiB} GiB
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Automated Data Retention & Archival + Archives Table */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <form
              onSubmit={handleSaveRetentionPolicy}
              className="lg:col-span-7 glass-panel rounded-[18px] p-5 space-y-4 text-xs"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--glass-line)] pb-3">
                <div className="flex items-start gap-2">
                  <Archive className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] shrink-0 mt-0.5" />
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Automated Data Retention &amp; Archival
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                      Archive aging records to compressed <span className="font-mono">.json.gz</span> bundles before purge. Calls in open billing periods are always protected.
                    </p>
                  </div>
                </div>
                {retentionPolicy.lastRunAt && (
                  <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                    Last Run: {formatTimestamp(retentionPolicy.lastRunAt)}
                  </span>
                )}
              </div>

              <fieldset disabled={isAuditor || retentionSaving || retentionRunning} className="space-y-4 min-w-0 border-0 p-0 m-0 disabled:opacity-75">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="glass-subsurface border rounded-[12px] p-3 flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={retentionPolicy.enabled}
                    onChange={(e) =>
                      setRetentionPolicy((prev) => ({ ...prev, enabled: e.target.checked }))
                    }
                    className="mt-0.5"
                  />
                  <div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      Enable Daily Automatic Retention
                    </div>
                    <div className="text-slate-600 dark:text-slate-400">
                      Runs automatically once every 24 hours in the background.
                    </div>
                  </div>
                </label>

                <label className="glass-subsurface border rounded-[12px] p-3 flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={retentionPolicy.archiveBeforePurge}
                    onChange={(e) => {
                      setRetentionPolicy((prev) => ({ ...prev, archiveBeforePurge: e.target.checked }));
                      setConfirmRetentionRun(false);
                    }}
                    className="mt-0.5"
                  />
                  <div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      Archive to .json.gz Before Purge
                    </div>
                    <div className="text-slate-600 dark:text-slate-400">
                      Writes verified gzipped JSON bundles before deleting rows.
                    </div>
                  </div>
                </label>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                    Raw SMDR (Days)
                  </label>
                  <input
                    type="number"
                    aria-label="Raw SMDR retention days"
                    min={0}
                    max={3650}
                    step={1}
                    value={retentionPolicy.rawRecordsDays}
                    onChange={(e) => {
                      const next = Math.max(0, Math.min(3650, Math.round(Number(e.target.value) || 0)));
                      setRetentionPolicy((prev) => ({ ...prev, rawRecordsDays: next }));
                      setConfirmRetentionRun(false);
                    }}
                    className="glass-input w-full px-2.5 py-1.5 font-mono tabular-nums"
                  />
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">0 = Forever · min 7d</div>
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                    Call Records (Days)
                  </label>
                  <input
                    type="number"
                    aria-label="Call records retention days"
                    min={0}
                    max={3650}
                    step={1}
                    value={retentionPolicy.callRecordsDays}
                    onChange={(e) => {
                      const next = Math.max(0, Math.min(3650, Math.round(Number(e.target.value) || 0)));
                      setRetentionPolicy((prev) => ({ ...prev, callRecordsDays: next }));
                      setConfirmRetentionRun(false);
                    }}
                    className="glass-input w-full px-2.5 py-1.5 font-mono tabular-nums"
                  />
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">0 = Forever · min 30d</div>
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                    Alerts &amp; Events (Days)
                  </label>
                  <input
                    type="number"
                    aria-label="Alerts and events retention days"
                    min={0}
                    max={3650}
                    step={1}
                    value={retentionPolicy.eventsAndAlertsDays}
                    onChange={(e) => {
                      const next = Math.max(0, Math.min(3650, Math.round(Number(e.target.value) || 0)));
                      setRetentionPolicy((prev) => ({ ...prev, eventsAndAlertsDays: next }));
                      setConfirmRetentionRun(false);
                    }}
                    className="glass-input w-full px-2.5 py-1.5 font-mono tabular-nums"
                  />
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">0 = Forever · min 7d</div>
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                    Audit Logs (Days)
                  </label>
                  <input
                    type="number"
                    aria-label="Audit logs retention days"
                    min={0}
                    max={3650}
                    step={1}
                    value={retentionPolicy.auditLogsDays}
                    onChange={(e) => {
                      const next = Math.max(0, Math.min(3650, Math.round(Number(e.target.value) || 0)));
                      setRetentionPolicy((prev) => ({ ...prev, auditLogsDays: next }));
                      setConfirmRetentionRun(false);
                    }}
                    className="glass-input w-full px-2.5 py-1.5 font-mono tabular-nums"
                  />
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">0 = Forever · min 90d</div>
                </div>

                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">
                    Keep DB Backups
                  </label>
                  <input
                    type="number"
                    aria-label="Database backups to keep"
                    min={0}
                    max={365}
                    step={1}
                    value={retentionPolicy.backupRetentionCount}
                    onChange={(e) => {
                      const next = Math.max(0, Math.min(365, Math.round(Number(e.target.value) || 0)));
                      setRetentionPolicy((prev) => ({ ...prev, backupRetentionCount: next }));
                      setConfirmRetentionRun(false);
                    }}
                    className="glass-input w-full px-2.5 py-1.5 font-mono tabular-nums"
                  />
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">0 = Unlimited · min 3</div>
                </div>
              </div>
              </fieldset>

              {retentionPreview && (
                <div className="glass-subsurface border rounded-[14px] p-3.5 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Dry-Run Retention Impact Preview
                    </span>
                    <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {retentionPreview.totalDatabaseRows.toLocaleString()} DB rows +{' '}
                      {retentionPreview.counts.backupsToPrune} backup(s) eligible
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 font-mono tabular-nums text-[11px] text-slate-700 dark:text-slate-300">
                    <div>Raw SMDR: {retentionPreview.counts.rawRecords.toLocaleString()}</div>
                    <div>
                      Calls / Legs: {retentionPreview.counts.callRecords.toLocaleString()} /{' '}
                      {retentionPreview.counts.callLegs.toLocaleString()}
                    </div>
                    <div>
                      Events &amp; Alerts:{' '}
                      {(
                        retentionPreview.counts.parseErrors +
                        retentionPreview.counts.pbxEvents +
                        retentionPreview.counts.acknowledgedAlerts
                      ).toLocaleString()}
                    </div>
                    <div>Audit Rows: {retentionPreview.counts.auditLogs.toLocaleString()}</div>
                    <div>Prune Backups: {retentionPreview.counts.backupsToPrune.toLocaleString()}</div>
                    <div className="text-emerald-700 dark:text-emerald-400 font-semibold">
                      Open-Period Calls Protected: {retentionPreview.counts.skippedOpenPeriodCalls.toLocaleString()}
                    </div>
                  </div>
                </div>
              )}

              {retentionPolicy.lastRunSummary && (
                <div className="text-[11px] text-slate-600 dark:text-slate-400">
                  <span className="font-semibold text-slate-800 dark:text-slate-200">Last Run Summary: </span>
                  {retentionPolicy.lastRunSummary}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={retentionLoading || retentionSaving || retentionRunning}
                  onClick={() => void handlePreviewRetention()}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium disabled:opacity-60"
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>{retentionLoading ? 'Calculating...' : 'Preview Impact'}</span>
                </button>

                {!isAuditor && (
                  <>
                    <button
                      type="submit"
                      disabled={retentionSaving || retentionRunning}
                      className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>{retentionSaving ? 'Saving...' : 'Save Retention Policy'}</span>
                    </button>

                    {!confirmRetentionRun ? (
                      <button
                        type="button"
                        disabled={retentionRunning || retentionLoading || retentionSaving}
                        onClick={async () => {
                          const ok = await handlePreviewRetention();
                          if (ok && mountedRef.current) setConfirmRetentionRun(true);
                        }}
                        className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium disabled:opacity-60"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>Run Archival &amp; Purge Now</span>
                      </button>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 glass-notice px-3 py-1.5 rounded-[11px]">
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          Confirm archival &amp; purge of{' '}
                          {(retentionPreview?.totalDatabaseRows ?? 0).toLocaleString()} row(s)?
                        </span>
                        <button
                          type="button"
                          disabled={retentionRunning || retentionSaving}
                          onClick={() => void handleRunRetentionNow()}
                          className="glass-btn-primary px-2.5 py-1 rounded-[9px] font-semibold disabled:opacity-60"
                        >
                          {retentionRunning ? 'Running...' : 'Confirm Run'}
                        </button>
                        <button
                          type="button"
                          disabled={retentionRunning}
                          onClick={() => setConfirmRetentionRun(false)}
                          className="glass-btn-secondary px-2.5 py-1 rounded-[9px] font-medium"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </form>

            {/* Generated .json.gz Archives Table */}
            <div className="lg:col-span-5 glass-panel rounded-[18px] overflow-hidden flex flex-col">
              <div className="px-5 py-3.5 border-b border-[var(--glass-line)]">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Data Archives (.json.gz)
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  Compressed historical records written before purge
                </p>
              </div>
              <div
                className="overflow-x-auto max-h-96 flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                tabIndex={0}
                role="region"
                aria-label="Data archives table"
              >
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Archive File</th>
                      <th className="text-right px-4 py-2 font-medium">Size</th>
                      {!isAuditor && <th className="text-right px-4 py-2 font-medium">Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {archives.length === 0 ? (
                      <tr>
                        <td colSpan={isAuditor ? 2 : 3} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                          No archive bundles generated yet.
                        </td>
                      </tr>
                    ) : (
                      archives.map((a) => (
                        <tr key={a.fileName} className="hover:bg-[var(--glass-hover)]">
                          <td className="px-4 py-2.5">
                            <div className="font-mono text-[11px] font-medium text-slate-900 dark:text-slate-100 truncate max-w-[200px]">
                              {a.fileName}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {formatTimestamp(a.createdAt)}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                            {a.sizeBytes >= 1048576
                              ? `${(a.sizeBytes / 1048576).toFixed(2)} MiB`
                              : `${(a.sizeBytes / 1024).toFixed(1)} KiB`}
                          </td>
                          {!isAuditor && (
                            <td className="px-4 py-2.5 text-right">
                              <button
                                type="button"
                                onClick={() =>
                                  apiDownload(`/api/v1/admin/archives/${encodeURIComponent(a.fileName)}`, a.fileName).catch(
                                    (err) => {
                                      if (mountedRef.current) {
                                        setErrorMsg(err instanceof Error ? err.message : 'Archive download failed');
                                      }
                                    }
                                  )
                                }
                                className="inline-flex items-center gap-1 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline whitespace-nowrap"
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
                    <ClipboardCheck className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]" />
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
                  <FileText className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] shrink-0 mt-0.5" />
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
                  href="/assets/docs/SMDR_Options_MIVB.pdf"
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
                      className="glass-input w-full pl-8 pr-8 py-1.5 rounded-[11px] text-xs"
                    />
                    {guidelineSearch && (
                      <button
                        type="button"
                        onClick={() => setGuidelineSearch('')}
                        className="absolute right-1 top-1/2 -translate-y-1/2 min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                        aria-label="Clear MiVB option filter"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div
                className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                tabIndex={0}
                role="region"
                aria-label="SMDR parser field reference table"
              >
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

      <ConfirmDialog
        open={confirmToggleUser !== null}
        title={
          confirmToggleUser
            ? `${confirmToggleUser.active ? 'Disable' : 'Enable'} operator "${confirmToggleUser.username}"?`
            : 'Update operator status?'
        }
        description={
          confirmToggleUser?.active
            ? 'Disabling this account immediately prevents sign-in and revokes active access.'
            : 'Re-enabling this account restores sign-in access with the operator’s existing role.'
        }
        confirmLabel={confirmToggleUser?.active ? 'Disable account' : 'Enable account'}
        variant={confirmToggleUser?.active ? 'danger' : 'primary'}
        busy={togglingUserId !== null}
        onCancel={() => setConfirmToggleUser(null)}
        onConfirm={() => {
          const target = confirmToggleUser;
          setConfirmToggleUser(null);
          if (target) void handleToggleUser(target.id, target.username);
        }}
      />
    </div>
  );
}
