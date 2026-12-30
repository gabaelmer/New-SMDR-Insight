import { Cable, Hash, UserPlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.ts';
import { apiFetch } from '../lib/api.ts';
import type {
  UnknownAccountCodeItem,
  UnknownExtensionRegistryItem,
  UnknownTrunkItem,
} from '../types/smdr.ts';
import { Notice } from './Notice.tsx';

export interface OrgRefData {
  sites: Array<{ id: number; name: string }>;
  departments: Array<{ id: number; name: string; site_id: number | null }>;
  costCenters: Array<{ id: number; code: string; name: string; department_id: number | null }>;
  employees: Array<{ id: number; full_name: string; employee_code: string }>;
  trunkGroups: Array<{ id: number; pbx_id: number; group_code: string; name: string; trunk_type: string }>;
}

interface AssignExtensionModalProps {
  item: UnknownExtensionRegistryItem | null;
  org: OrgRefData;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function AssignUnknownExtensionModal({ item, org, onClose, onSuccess }: AssignExtensionModalProps) {
  const [empMode, setEmpMode] = useState<'existing' | 'new'>('new');
  const [employeeId, setEmployeeId] = useState('');
  const [fullName, setFullName] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [email, setEmail] = useState('');
  const [deptMode, setDeptMode] = useState<'existing' | 'new' | 'none'>('none');
  const [departmentId, setDepartmentId] = useState('');
  const [newDepartmentName, setNewDepartmentName] = useState('');
  const [newDepartmentDivision, setNewDepartmentDivision] = useState('Operations');
  const [label, setLabel] = useState('');
  const [extensionType, setExtensionType] = useState<'station' | 'hunt' | 'fax' | 'conference' | 'hotdesk'>('station');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lastItemKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!item) {
      lastItemKeyRef.current = null;
      return;
    }
    const key = `${item.pbxId}:${item.extensionNumber}`;
    if (lastItemKeyRef.current === key) return;
    lastItemKeyRef.current = key;
    setEmpMode(org.employees.length > 0 ? 'existing' : 'new');
    setEmployeeId(org.employees[0] ? String(org.employees[0].id) : '');
    setFullName('');
    setEmployeeCode('');
    setEmail('');
    setDeptMode(org.departments.length > 0 ? 'existing' : 'new');
    setDepartmentId(org.departments[0] ? String(org.departments[0].id) : '');
    setNewDepartmentName('');
    setNewDepartmentDivision('Operations');
    setLabel(item.directoryLabel ?? '');
    setExtensionType('station');
    setError('');
  }, [item, org.employees, org.departments]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({
    open: Boolean(item),
    containerRef: dialogRef,
    onClose,
    disableEscape: saving,
  });

  if (!item) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!item || saving) return;
    setError('');
    if (empMode === 'existing' && !employeeId) {
      setError('Select an employee or switch to Create New Employee.');
      return;
    }
    if (empMode === 'new' && fullName.trim().length < 2) {
      setError('Enter the employee full name (at least 2 characters).');
      return;
    }
    if (empMode === 'new' && deptMode === 'new' && newDepartmentName.trim().length < 2) {
      setError('Enter a department name (at least 2 characters) or choose None / Existing.');
      return;
    }

    setSaving(true);
    try {
      const payload =
        empMode === 'existing'
          ? {
              pbxId: item.pbxId,
              extensionNumber: item.extensionNumber,
              employeeId: Number(employeeId),
              label: label.trim() || undefined,
              extensionType,
            }
          : {
              pbxId: item.pbxId,
              extensionNumber: item.extensionNumber,
              newEmployee: {
                fullName: fullName.trim(),
                employeeCode: employeeCode.trim() || undefined,
                email: email.trim() || undefined,
                siteId: item.siteId,
                departmentId: deptMode === 'existing' && departmentId ? Number(departmentId) : null,
                newDepartmentName: deptMode === 'new' ? newDepartmentName.trim() : undefined,
                newDepartmentDivision: deptMode === 'new' ? newDepartmentDivision.trim() || 'Operations' : undefined,
              },
              label: label.trim() || undefined,
              extensionType,
            };

      const res = await apiFetch<{
        assigned: boolean;
        extensionNumber: string;
        employeeName: string;
        createdEmployee?: boolean;
        resolvedCallCount: number;
      }>('/api/v1/organization/unknown-extensions/assign', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!mountedRef.current) return;
      onSuccess(
        `Added extension ${res.extensionNumber} (${item.pbxName}) to ${res.employeeName}${res.createdEmployee ? ' (new employee created)' : ''} and resolved ${res.resolvedCallCount} call(s).`
      );
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to add/assign extension.');
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 backdrop-blur-xs p-4 overflow-y-auto ui-backdrop-enter"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="assign-ext-modal-title"
        tabIndex={-1}
        className="glass-panel w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-[20px] p-5 shadow-2xl border border-[var(--glass-line)] ui-card-enter"
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-[10px] bg-sky-500/15 text-sky-700 dark:text-sky-300">
              <UserPlus className="w-4 h-4" />
            </div>
            <div>
              <h2 id="assign-ext-modal-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Add Extension <span className="font-mono">{item.extensionNumber}</span> to Organization
              </h2>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                {item.pbxName} · {item.siteName} · {item.totalCallCount.toLocaleString()} call(s)
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
          {error && (
            <Notice variant="error" className="rounded-[10px]">
              {error}
            </Notice>
          )}

          <fieldset disabled={saving} className="space-y-3.5 min-w-0 border-0 p-0 m-0 disabled:opacity-75">
          <div className="glass-seg w-full grid grid-cols-2">
            <button
              type="button"
              aria-pressed={empMode === 'existing'}
              onClick={() => setEmpMode('existing')}
              disabled={org.employees.length === 0}
              className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-45"
            >
              Existing Employee ({org.employees.length})
            </button>
            <button
              type="button"
              aria-pressed={empMode === 'new'}
              onClick={() => setEmpMode('new')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              Create New Employee
            </button>
          </div>

          {empMode === 'existing' ? (
            <div>
              <label htmlFor="assign-ext-employee" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Employee</label>
              <select
                id="assign-ext-employee"
                value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value)}
                className="glass-input w-full px-3 py-2"
                required
              >
                <option value="">Select employee...</option>
                {org.employees.map((emp) => (
                  <option key={emp.id} value={String(emp.id)}>
                    {emp.full_name} ({emp.employee_code})
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="space-y-3 rounded-[12px] border border-[var(--glass-line)] bg-white/35 dark:bg-white/5 p-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="sm:col-span-2">
                  <label htmlFor="assign-ext-fullname" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Full Name *</label>
                  <input
                    id="assign-ext-fullname"
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="e.g. Maria Santos"
                    className="glass-input w-full px-3 py-2"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="assign-ext-empcode" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Employee Code (optional)</label>
                  <input
                    id="assign-ext-empcode"
                    type="text"
                    value={employeeCode}
                    onChange={(e) => setEmployeeCode(e.target.value)}
                    placeholder={`Auto (EMP-${item.extensionNumber})`}
                    className="glass-input w-full px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label htmlFor="assign-ext-email" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Email (optional)</label>
                  <input
                    id="assign-ext-email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="user@company.com"
                    className="glass-input w-full px-3 py-2"
                  />
                </div>
              </div>

              <div className="pt-1 border-t border-[var(--glass-line)] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-slate-700 dark:text-slate-300">Department</span>
                  <div className="glass-seg" role="group" aria-label="Employee department mode">
                    {(['existing', 'new', 'none'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={m === 'existing' && org.departments.length === 0}
                        aria-pressed={deptMode === m}
                        onClick={() => setDeptMode(m)}
                        className="glass-seg-btn px-2.5 py-1 text-[11px] disabled:opacity-45"
                      >
                        {m === 'existing' ? 'Existing' : m === 'new' ? 'Create New' : 'None'}
                      </button>
                    ))}
                  </div>
                </div>
                {deptMode === 'existing' && (
                  <select
                    aria-label="Existing department"
                    value={departmentId}
                    onChange={(e) => setDepartmentId(e.target.value)}
                    className="glass-input w-full px-3 py-2"
                  >
                    <option value="">Select department...</option>
                    {org.departments.map((d) => (
                      <option key={d.id} value={String(d.id)}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                )}
                {deptMode === 'new' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <input
                        type="text"
                        aria-label="New department name"
                        value={newDepartmentName}
                        onChange={(e) => setNewDepartmentName(e.target.value)}
                        placeholder="Department name *"
                        className="glass-input w-full px-3 py-2"
                        required
                      />
                    </div>
                    <div>
                      <input
                        type="text"
                        aria-label="New department division"
                        value={newDepartmentDivision}
                        onChange={(e) => setNewDepartmentDivision(e.target.value)}
                        placeholder="Division (e.g. Operations)"
                        className="glass-input w-full px-3 py-2"
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="assign-ext-label" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Extension Label</label>
              <input
                id="assign-ext-label"
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Optional display label"
                className="glass-input w-full px-3 py-2"
              />
            </div>
            <div>
              <label htmlFor="assign-ext-type" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Extension Type</label>
              <select
                id="assign-ext-type"
                value={extensionType}
                onChange={(e) => setExtensionType(e.target.value as typeof extensionType)}
                className="glass-input w-full px-3 py-2"
              >
                <option value="station">Station</option>
                <option value="hunt">Hunt Group</option>
                <option value="fax">Fax</option>
                <option value="conference">Conference</option>
                <option value="hotdesk">Hotdesk</option>
              </select>
            </div>
          </div>
          </fieldset>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button type="button" disabled={saving} onClick={onClose} className="glass-btn-secondary px-3.5 py-2 font-medium disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={saving} className="glass-btn-primary px-4 py-2 font-medium disabled:opacity-60">
              {saving ? 'Saving...' : 'Save & Resolve Calls'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface TagTrunkModalProps {
  item: UnknownTrunkItem | null;
  org: OrgRefData;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function TagUnknownTrunkModal({ item, org, onClose, onSuccess }: TagTrunkModalProps) {
  const matchingGroups = item ? org.trunkGroups.filter((g) => g.pbx_id === item.pbxId) : [];
  const [groupMode, setGroupMode] = useState<'existing' | 'new' | 'none'>('new');
  const [trunkGroupId, setTrunkGroupId] = useState('');
  const [newGroupCode, setNewGroupCode] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupType, setNewGroupType] = useState<'public' | 'private'>('public');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lastItemKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!item) {
      lastItemKeyRef.current = null;
      return;
    }
    const key = `${item.pbxId}:${item.trunkIdentifier}`;
    if (lastItemKeyRef.current === key) return;
    lastItemKeyRef.current = key;
    const groups = org.trunkGroups.filter((g) => g.pbx_id === item.pbxId);
    setGroupMode(groups.length > 0 ? 'existing' : 'new');
    setTrunkGroupId(groups[0] ? String(groups[0].id) : '');
    setNewGroupCode('');
    setNewGroupName('');
    setNewGroupType('public');
    setDescription('');
    setError('');
  }, [item, org.trunkGroups]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({
    open: Boolean(item),
    containerRef: dialogRef,
    onClose,
    disableEscape: saving,
  });

  if (!item) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!item || saving) return;
    setError('');
    if (groupMode === 'new' && (newGroupCode.trim().length < 2 || newGroupName.trim().length < 2)) {
      setError('Enter both a trunk group code and name (at least 2 characters).');
      return;
    }

    setSaving(true);
    try {
      const payload =
        groupMode === 'new'
          ? {
              pbxId: item.pbxId,
              trunkIdentifier: item.trunkIdentifier,
              description: description.trim(),
              newTrunkGroup: {
                groupCode: newGroupCode.trim().toUpperCase(),
                name: newGroupName.trim(),
                trunkType: newGroupType,
              },
            }
          : {
              pbxId: item.pbxId,
              trunkIdentifier: item.trunkIdentifier,
              description: description.trim(),
              trunkGroupId: groupMode === 'existing' && trunkGroupId ? Number(trunkGroupId) : null,
            };

      const res = await apiFetch<{
        assigned: boolean;
        createdTrunkGroup?: boolean;
        syncedCalls: number;
      }>('/api/v1/organization/unknown-trunks/assign', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!mountedRef.current) return;
      onSuccess(
        `Tagged trunk ${item.trunkIdentifier} (${item.pbxName}) to organization${res.createdTrunkGroup ? ' (new trunk group created)' : ''} and synced ${res.syncedCalls} open call(s).`
      );
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to tag trunk.');
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 backdrop-blur-xs p-4 overflow-y-auto ui-backdrop-enter"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tag-trunk-modal-title"
        tabIndex={-1}
        className="glass-panel w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-[20px] p-5 shadow-2xl border border-[var(--glass-line)] ui-card-enter"
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-[10px] bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
              <Cable className="w-4 h-4" />
            </div>
            <div>
              <h2 id="tag-trunk-modal-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Add Trunk <span className="font-mono">{item.trunkIdentifier}</span> to Organization
              </h2>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                {item.pbxName} · {item.siteName} · {item.totalCallCount.toLocaleString()} call(s)
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
          {error && (
            <Notice variant="error" className="rounded-[10px]">
              {error}
            </Notice>
          )}

          <fieldset disabled={saving} className="space-y-3.5 min-w-0 border-0 p-0 m-0 disabled:opacity-75">
          <div>
            <label htmlFor="tag-trunk-desc" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Description</label>
            <input
              id="tag-trunk-desc"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. Primary SIP Carrier Trunk 1"
              className="glass-input w-full px-3 py-2"
            />
          </div>

          <div className="glass-seg w-full grid grid-cols-3">
            <button
              type="button"
              disabled={matchingGroups.length === 0}
              aria-pressed={groupMode === 'existing'}
              onClick={() => setGroupMode('existing')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-45"
            >
              Existing Group ({matchingGroups.length})
            </button>
            <button
              type="button"
              aria-pressed={groupMode === 'new'}
              onClick={() => setGroupMode('new')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              New Group
            </button>
            <button
              type="button"
              aria-pressed={groupMode === 'none'}
              onClick={() => setGroupMode('none')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              Unassigned
            </button>
          </div>

          {groupMode === 'existing' && (
            <div>
              <label htmlFor="tag-trunk-group" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Trunk Group</label>
              <select
                id="tag-trunk-group"
                value={trunkGroupId}
                onChange={(e) => setTrunkGroupId(e.target.value)}
                className="glass-input w-full px-3 py-2"
                required
              >
                <option value="">Select trunk group...</option>
                {matchingGroups.map((g) => (
                  <option key={g.id} value={String(g.id)}>
                    {g.group_code} — {g.name} ({g.trunk_type})
                  </option>
                ))}
              </select>
            </div>
          )}

          {groupMode === 'new' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 rounded-[12px] border border-[var(--glass-line)] bg-white/35 dark:bg-white/5 p-3">
              <div>
                <label htmlFor="tag-trunk-group-code" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Group Code *</label>
                <input
                  id="tag-trunk-group-code"
                  type="text"
                  value={newGroupCode}
                  onChange={(e) => setNewGroupCode(e.target.value)}
                  placeholder="e.g. TG-SIP-01"
                  className="glass-input w-full px-3 py-2 font-mono uppercase"
                  required
                />
              </div>
              <div>
                <label htmlFor="tag-trunk-group-type" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Trunk Type</label>
                <select
                  id="tag-trunk-group-type"
                  value={newGroupType}
                  onChange={(e) => setNewGroupType(e.target.value as 'public' | 'private')}
                  className="glass-input w-full px-3 py-2"
                >
                  <option value="public">Public (Carrier / Billable)</option>
                  <option value="private">Private (Tie / Inter-site)</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="tag-trunk-group-name" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Group Name *</label>
                <input
                  id="tag-trunk-group-name"
                  type="text"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="e.g. Main SIP Carrier Trunk"
                  className="glass-input w-full px-3 py-2"
                  required
                />
              </div>
            </div>
          )}
          </fieldset>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button type="button" disabled={saving} onClick={onClose} className="glass-btn-secondary px-3.5 py-2 font-medium disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={saving} className="glass-btn-primary px-4 py-2 font-medium disabled:opacity-60">
              {saving ? 'Saving...' : 'Tag Trunk & Sync Calls'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

interface TagAccountCodeModalProps {
  item: UnknownAccountCodeItem | null;
  org: OrgRefData;
  onClose: () => void;
  onSuccess: (message: string) => void;
}

export function TagUnknownAccountCodeModal({ item, org, onClose, onSuccess }: TagAccountCodeModalProps) {
  const [description, setDescription] = useState('');
  const [billable, setBillable] = useState(true);
  const [ccMode, setCcMode] = useState<'existing' | 'new' | 'none'>('new');
  const [costCenterId, setCostCenterId] = useState('');
  const [newCcCode, setNewCcCode] = useState('');
  const [newCcName, setNewCcName] = useState('');
  const [deptMode, setDeptMode] = useState<'existing' | 'new' | 'none'>('none');
  const [departmentId, setDepartmentId] = useState('');
  const [newDepartmentName, setNewDepartmentName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const lastItemKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!item) {
      lastItemKeyRef.current = null;
      return;
    }
    const key = item.accountCode;
    if (lastItemKeyRef.current === key) return;
    lastItemKeyRef.current = key;
    setDescription(`Account code ${item.accountCode}`);
    setBillable(true);
    setCcMode(org.costCenters.length > 0 ? 'existing' : 'new');
    setCostCenterId(org.costCenters[0] ? String(org.costCenters[0].id) : '');
    setNewCcCode('');
    setNewCcName('');
    setDeptMode(org.departments.length > 0 ? 'existing' : 'none');
    setDepartmentId(org.departments[0] ? String(org.departments[0].id) : '');
    setNewDepartmentName('');
    setError('');
  }, [item, org.costCenters, org.departments]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus({
    open: Boolean(item),
    containerRef: dialogRef,
    onClose,
    disableEscape: saving,
  });

  if (!item) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!item || saving) return;
    setError('');
    if (description.trim().length < 2) {
      setError('Enter a description (at least 2 characters).');
      return;
    }
    if (ccMode === 'new' && (newCcCode.trim().length < 2 || newCcName.trim().length < 2)) {
      setError('Enter both a cost center code and name.');
      return;
    }
    if (ccMode === 'new' && deptMode === 'new' && newDepartmentName.trim().length < 2) {
      setError('Enter a department name (at least 2 characters) or select Existing / None.');
      return;
    }

    setSaving(true);
    try {
      const payload =
        ccMode === 'new'
          ? {
              code: item.accountCode,
              description: description.trim(),
              billable,
              newCostCenter: {
                code: newCcCode.trim().toUpperCase(),
                name: newCcName.trim(),
                departmentId: deptMode === 'existing' && departmentId ? Number(departmentId) : null,
                newDepartmentName: deptMode === 'new' ? newDepartmentName.trim() : undefined,
              },
            }
          : {
              code: item.accountCode,
              description: description.trim(),
              billable,
              costCenterId: ccMode === 'existing' && costCenterId ? Number(costCenterId) : null,
            };

      const res = await apiFetch<{
        assigned: boolean;
        createdCostCenter?: boolean;
        syncedCalls: number;
      }>('/api/v1/organization/unknown-account-codes/assign', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!mountedRef.current) return;
      onSuccess(
        `Tagged account code ${item.accountCode}${res.createdCostCenter ? ' (new cost center created)' : ''} and synced ${res.syncedCalls} open call(s).`
      );
      onClose();
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Unable to tag account code.');
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 backdrop-blur-xs p-4 overflow-y-auto ui-backdrop-enter"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tag-account-code-modal-title"
        tabIndex={-1}
        className="glass-panel w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-[20px] p-5 shadow-2xl border border-[var(--glass-line)] ui-card-enter"
      >
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-[10px] bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
              <Hash className="w-4 h-4" />
            </div>
            <div>
              <h2 id="tag-account-code-modal-title" className="text-sm font-bold text-slate-900 dark:text-slate-100">
                Add Account Code <span className="font-mono">{item.accountCode}</span> to Organization
              </h2>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                {item.siteNames || 'Multiple sites'} · {item.totalCallCount.toLocaleString()} call(s)
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
            aria-label="Close dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
          {error && (
            <Notice variant="error" className="rounded-[10px]">
              {error}
            </Notice>
          )}

          <fieldset disabled={saving} className="space-y-3.5 min-w-0 border-0 p-0 m-0 disabled:opacity-75">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
            <div className="sm:col-span-2">
              <label htmlFor="tag-ac-desc" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Description *</label>
              <input
                id="tag-ac-desc"
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="e.g. Project Alpha Client Billing"
                className="glass-input w-full px-3 py-2"
                required
              />
            </div>
            <label className="flex items-center gap-2 h-[34px] px-2.5 rounded-[10px] border border-[var(--glass-line)] bg-white/35 dark:bg-white/5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={billable}
                onChange={(e) => setBillable(e.target.checked)}
                className="rounded accent-[var(--accent-primary)]"
              />
              <span className="font-medium text-slate-800 dark:text-slate-200">Billable</span>
            </label>
          </div>

          <div className="glass-seg w-full grid grid-cols-3">
            <button
              type="button"
              disabled={org.costCenters.length === 0}
              aria-pressed={ccMode === 'existing'}
              onClick={() => setCcMode('existing')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-45"
            >
              Cost Center ({org.costCenters.length})
            </button>
            <button
              type="button"
              aria-pressed={ccMode === 'new'}
              onClick={() => setCcMode('new')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              New Cost Center
            </button>
            <button
              type="button"
              aria-pressed={ccMode === 'none'}
              onClick={() => setCcMode('none')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              None
            </button>
          </div>

          {ccMode === 'existing' && (
            <div>
              <label htmlFor="tag-ac-cc" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Cost Center</label>
              <select
                id="tag-ac-cc"
                value={costCenterId}
                onChange={(e) => setCostCenterId(e.target.value)}
                className="glass-input w-full px-3 py-2"
                required
              >
                <option value="">Select cost center...</option>
                {org.costCenters.map((cc) => (
                  <option key={cc.id} value={String(cc.id)}>
                    {cc.code} — {cc.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {ccMode === 'new' && (
            <div className="space-y-2.5 rounded-[12px] border border-[var(--glass-line)] bg-white/35 dark:bg-white/5 p-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="tag-ac-cc-code" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Cost Center Code *</label>
                  <input
                    id="tag-ac-cc-code"
                    type="text"
                    value={newCcCode}
                    onChange={(e) => setNewCcCode(e.target.value)}
                    placeholder="e.g. CC-OPS-01"
                    className="glass-input w-full px-3 py-2 font-mono uppercase"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="tag-ac-cc-name" className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Cost Center Name *</label>
                  <input
                    id="tag-ac-cc-name"
                    type="text"
                    value={newCcName}
                    onChange={(e) => setNewCcName(e.target.value)}
                    placeholder="e.g. Operations Billing"
                    className="glass-input w-full px-3 py-2"
                    required
                  />
                </div>
              </div>
              <div className="pt-1 border-t border-[var(--glass-line)] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-slate-700 dark:text-slate-300">Link Department</span>
                  <div className="glass-seg" role="group" aria-label="Account code department link mode">
                    {(['existing', 'new', 'none'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        disabled={m === 'existing' && org.departments.length === 0}
                        aria-pressed={deptMode === m}
                        onClick={() => setDeptMode(m)}
                        className="glass-seg-btn px-2.5 py-1 text-[11px] disabled:opacity-45"
                      >
                        {m === 'existing' ? 'Existing' : m === 'new' ? 'Create New' : 'None'}
                      </button>
                    ))}
                  </div>
                </div>
                {deptMode === 'existing' && (
                  <select
                    aria-label="Existing department"
                    value={departmentId}
                    onChange={(e) => setDepartmentId(e.target.value)}
                    className="glass-input w-full px-3 py-2"
                  >
                    <option value="">Select department...</option>
                    {org.departments.map((d) => (
                      <option key={d.id} value={String(d.id)}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                )}
                {deptMode === 'new' && (
                  <input
                    type="text"
                    aria-label="New department name"
                    value={newDepartmentName}
                    onChange={(e) => setNewDepartmentName(e.target.value)}
                    placeholder="New department name *"
                    className="glass-input w-full px-3 py-2"
                    required
                  />
                )}
              </div>
            </div>
          )}
          </fieldset>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button type="button" disabled={saving} onClick={onClose} className="glass-btn-secondary px-3.5 py-2 font-medium disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={saving} className="glass-btn-primary px-4 py-2 font-medium disabled:opacity-60">
              {saving ? 'Saving...' : 'Tag Code & Sync Calls'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
