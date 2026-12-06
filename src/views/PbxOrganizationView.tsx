import {
  Building2,
  CheckCircle2,
  Pencil,
  Play,
  Plus,
  Power,
  Server,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiFetch, formatTimestamp } from '../lib/api.ts';

interface PbxController {
  id: number;
  site_id: number;
  site_name: string;
  name: string;
  ip_address: string;
  smdr_port: number;
  system_id: string;
  software_version: string;
  parser_profile: string;
  home_area_code: string;
  trunk_access_code: string;
  digit_input_mode: 'user' | 'smdr';
  default_tariff_plan_id: number | null;
  tariff_plan_name: string | null;
  collection_enabled: number;
  status: string;
  records_received: number;
  error_count: number;
  last_record_at: string | null;
}

interface ProfileOption {
  code: string;
  name: string;
  recordLength: number;
}

interface TariffPlanOption {
  id: number;
  name: string;
  is_default: number;
}

interface OrgData {
  enterprise: { name: string; currency: string; timezone: string };
  sites: Array<{ id: number; name: string; site_code: string; home_area_code: string; timezone: string }>;
  departments: Array<{ id: number; name: string; division: string; manager_name: string; site_name: string }>;
  employees: Array<{ id: number; employee_code: string; full_name: string; email: string; department_name: string; site_name: string }>;
  extensions: Array<{ id: number; extension_number: string; pbx_name: string; site_name: string; assigned_employee: string | null }>;
  trunkGroups: Array<{
    id: number;
    group_code: string;
    name: string;
    pbx_name: string;
    trunk_type: string;
    tariff_plan_id: number | null;
    tariff_plan_name: string | null;
  }>;
  areaCodes: Array<{ id: number; area_code: string; area_name: string; region: string; subscriber_length: number; status: string }>;
}

export function PbxOrganizationView({ mode }: { mode: 'pbx' | 'organization' }) {
  const [pbxData, setPbxData] = useState<{
    controllers: PbxController[];
    events: Array<{ id: number; pbx_name: string; event_type: string; message: string; occurred_at: string }>;
    profiles?: ProfileOption[];
    recommendedOptions: Array<{ option: string; recommended: string; rationale: string }>;
  } | null>(null);
  const [orgData, setOrgData] = useState<OrgData | null>(null);
  const [tariffPlans, setTariffPlans] = useState<TariffPlanOption[]>([]);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Inline Edit MiVB Controller state (configurable IP address, port, profile, dialing)
  const [editingPbxId, setEditingPbxId] = useState<number | null>(null);
  const [editForm, setEditForm] = useState({
    siteId: '',
    name: '',
    ipAddress: '',
    smdrPort: '1752',
    systemId: '001',
    softwareVersion: '10.6',
    parserProfile: 'level2_207',
    homeAreaCode: '02',
    trunkAccessCode: '9',
    digitInputMode: 'smdr' as 'user' | 'smdr',
  });

  // Add MiVB Controller form state
  const [showAddPbx, setShowAddPbx] = useState(false);
  const [newPbxForm, setNewPbxForm] = useState({
    siteId: '',
    name: '',
    ipAddress: '192.168.1.10',
    smdrPort: '1752',
    systemId: '002',
    softwareVersion: '10.6',
    parserProfile: 'level2_207',
    homeAreaCode: '02',
    trunkAccessCode: '9',
    digitInputMode: 'smdr' as 'user' | 'smdr',
    defaultTariffPlanId: '',
    collectionEnabled: true,
  });

  // Add Site form state
  const [showAddSite, setShowAddSite] = useState(false);
  const [siteForm, setSiteForm] = useState({
    name: '',
    siteCode: '',
    homeAreaCode: '02',
    timezone: 'Asia/Manila',
  });

  // Interactive Dialing Classifier Tester
  const [testHomeArea, setTestHomeArea] = useState('02');
  const [testDigitMode, setTestDigitMode] = useState<'user' | 'smdr'>('user');
  const [testDialed, setTestDialed] = useState('90321234567');
  const [testResult, setTestResult] = useState<{
    destinationType: string;
    normalizedDigits: string;
    matchedAreaCode: string | null;
    reason: string;
  } | null>(null);

  // Add area code form
  const [newAreaCode, setNewAreaCode] = useState('');
  const [newAreaName, setNewAreaName] = useState('');
  const [newAreaLen, setNewAreaLen] = useState('7');

  async function loadAll() {
    const [p, o, t] = await Promise.all([
      apiFetch<NonNullable<typeof pbxData>>('/api/v1/pbx'),
      apiFetch<OrgData>('/api/v1/organization'),
      apiFetch<{ plans: TariffPlanOption[] }>('/api/v1/tariffs'),
    ]);
    setPbxData(p);
    setOrgData(o);
    setTariffPlans(t.plans);
    if (!newPbxForm.siteId && o.sites.length > 0) {
      setNewPbxForm((prev) => ({
        ...prev,
        siteId: String(o.sites[0].id),
        homeAreaCode: o.sites[0].home_area_code,
      }));
    }
  }

  useEffect(() => {
    loadAll();
  }, []);

  useEffect(() => {
    apiFetch<NonNullable<typeof testResult>>('/api/v1/classification/test', {
      method: 'POST',
      body: JSON.stringify({
        homeAreaCode: testHomeArea,
        trunkAccessCode: '9',
        digitInputMode: testDigitMode,
        dialedNumber: testDialed,
      }),
    })
      .then(setTestResult)
      .catch(() => {});
  }, [testHomeArea, testDigitMode, testDialed]);

  function openEditPbx(pbx: PbxController) {
    setErrorMsg('');
    setNotice('');
    setEditingPbxId(pbx.id);
    setEditForm({
      siteId: String(pbx.site_id),
      name: pbx.name,
      ipAddress: pbx.ip_address,
      smdrPort: String(pbx.smdr_port),
      systemId: pbx.system_id,
      softwareVersion: pbx.software_version,
      parserProfile: pbx.parser_profile,
      homeAreaCode: pbx.home_area_code,
      trunkAccessCode: pbx.trunk_access_code,
      digitInputMode: pbx.digit_input_mode,
    });
  }

  async function handleSavePbxConfig(e: FormEvent, pbxId: number) {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/pbx/${pbxId}`, {
        method: 'PUT',
        body: JSON.stringify({
          siteId: Number(editForm.siteId),
          name: editForm.name,
          ipAddress: editForm.ipAddress,
          smdrPort: Number(editForm.smdrPort),
          systemId: editForm.systemId,
          softwareVersion: editForm.softwareVersion,
          parserProfile: editForm.parserProfile,
          homeAreaCode: editForm.homeAreaCode,
          trunkAccessCode: editForm.trunkAccessCode,
          digitInputMode: editForm.digitInputMode,
        }),
      });
      setEditingPbxId(null);
      setNotice(`Saved MiVB configuration for ${editForm.name} (${editForm.ipAddress}:${editForm.smdrPort}).`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save PBX configuration.');
    }
  }

  async function handleCreatePbx(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/v1/pbx', {
        method: 'POST',
        body: JSON.stringify({
          siteId: Number(newPbxForm.siteId),
          name: newPbxForm.name,
          ipAddress: newPbxForm.ipAddress,
          smdrPort: Number(newPbxForm.smdrPort),
          systemId: newPbxForm.systemId,
          softwareVersion: newPbxForm.softwareVersion,
          parserProfile: newPbxForm.parserProfile,
          homeAreaCode: newPbxForm.homeAreaCode,
          trunkAccessCode: newPbxForm.trunkAccessCode,
          digitInputMode: newPbxForm.digitInputMode,
          defaultTariffPlanId: newPbxForm.defaultTariffPlanId ? Number(newPbxForm.defaultTariffPlanId) : null,
          collectionEnabled: newPbxForm.collectionEnabled,
        }),
      });
      setShowAddPbx(false);
      setNewPbxForm((prev) => ({
        ...prev,
        name: '',
        ipAddress: '192.168.1.10',
        smdrPort: '1752',
      }));
      setNotice('Added new MiVoice Business PBX controller.');
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add PBX controller.');
    }
  }

  async function handleDeletePbx(id: number, name: string) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/pbx/${id}`, { method: 'DELETE' });
      setNotice(`Removed PBX controller ${name}.`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete PBX controller.');
    }
  }

  async function handleCreateSite(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    try {
      await apiFetch('/api/v1/organization/sites', {
        method: 'POST',
        body: JSON.stringify(siteForm),
      });
      setShowAddSite(false);
      setNotice(`Added site ${siteForm.name} (${siteForm.siteCode.toUpperCase()}).`);
      setSiteForm({ name: '', siteCode: '', homeAreaCode: '02', timezone: 'Asia/Manila' });
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create site.');
    }
  }

  async function handleDeleteSite(id: number, name: string) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/organization/sites/${id}`, { method: 'DELETE' });
      setNotice(`Removed site ${name}.`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete site.');
    }
  }

  async function handleTestConnectivity(id: number, name: string) {
    setErrorMsg('');
    setNotice(`Testing TCP SMDR connection to ${name}...`);
    const res = await apiFetch<{ reachable: boolean; latencyMs: number; message: string }>(`/api/v1/pbx/${id}/test`, {
      method: 'POST',
    });
    setNotice(`${name}: ${res.message} (${res.latencyMs}ms)`);
  }

  async function handleToggleCollector(id: number) {
    setErrorMsg('');
    await apiFetch(`/api/v1/pbx/${id}/toggle`, { method: 'POST' });
    loadAll();
  }

  async function handleAssignControllerPlan(pbxId: number, tariffPlanId: number | null) {
    setErrorMsg('');
    await apiFetch(`/api/v1/pbx/${pbxId}/tariff-plan`, {
      method: 'PUT',
      body: JSON.stringify({ tariffPlanId }),
    });
    setNotice('Updated default tariff plan for PBX controller.');
    loadAll();
  }

  async function handleAssignTrunkPlan(trunkGroupId: number, tariffPlanId: number | null) {
    setErrorMsg('');
    await apiFetch(`/api/v1/organization/trunk-groups/${trunkGroupId}/tariff-plan`, {
      method: 'PUT',
      body: JSON.stringify({ tariffPlanId }),
    });
    setNotice('Updated tariff plan assignment for trunk group.');
    loadAll();
  }

  async function handleAddAreaCode(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    await apiFetch('/api/v1/organization/area-codes', {
      method: 'POST',
      body: JSON.stringify({
        areaCode: newAreaCode,
        areaName: newAreaName,
        region: newAreaName,
        subscriberLength: Number(newAreaLen),
      }),
    });
    setNewAreaCode('');
    setNewAreaName('');
    setNotice('Area code added to Philippine numbering directory.');
    loadAll();
  }

  if (!pbxData || !orgData) return <div className="text-xs text-slate-600 dark:text-slate-400">Loading topology & directory...</div>;

  const profileOptions = pbxData.profiles ?? [
    { code: 'level2_207', name: 'MiVB Level 2 Extended (207-char)', recordLength: 207 },
    { code: 'level1_169', name: 'MiVB Level 1 Standard (169-char)', recordLength: 169 },
    { code: 'standard_90', name: 'MiVB Standard Legacy (90-char)', recordLength: 90 },
  ];

  const addSiteFormCard = showAddSite && (
    <form
      onSubmit={handleCreateSite}
      className="glass-panel rounded-2xl p-5 space-y-4"
    >
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Add Enterprise Site / Branch</h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">Create an additional location with its local home area code before assigning PBX controllers</p>
        </div>
        <button
          type="button"
          onClick={() => setShowAddSite(false)}
          className="text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
        >
          Cancel
        </button>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Site Name</label>
          <input
            type="text"
            required
            placeholder="e.g. Makati Satellite Office"
            value={siteForm.name}
            onChange={(e) => setSiteForm({ ...siteForm, name: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-lg"
          />
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Site Code</label>
          <input
            type="text"
            required
            placeholder="e.g. MKT-SAT"
            value={siteForm.siteCode}
            onChange={(e) => setSiteForm({ ...siteForm, siteCode: e.target.value.toUpperCase() })}
            className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono uppercase"
          />
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Home Area Code</label>
          <select
            value={siteForm.homeAreaCode}
            onChange={(e) => setSiteForm({ ...siteForm, homeAreaCode: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-lg"
          >
            {orgData.areaCodes.map((a) => (
              <option key={a.area_code} value={a.area_code}>
                {a.area_code} — {a.area_name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Timezone</label>
          <input
            type="text"
            required
            value={siteForm.timezone}
            onChange={(e) => setSiteForm({ ...siteForm, timezone: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
          />
        </div>
      </div>
      <div className="flex justify-end">
        <button
          type="submit"
          className="glass-btn-primary px-4 py-1.5 text-xs font-semibold rounded-xl"
        >
          Save Site
        </button>
      </div>
    </form>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            {mode === 'pbx' ? 'MiVoice Business PBX Controllers' : 'Enterprise Organization & Philippine Numbering'}
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            {mode === 'pbx'
              ? 'Configure MiVB IP addresses, TCP 1752 SMDR endpoints, parser profiles, and site assignments'
              : 'Sites, departments, effective-dated extensions, NTC Philippine area codes, and interactive dialing classifier'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setShowAddSite((v) => !v);
              setErrorMsg('');
            }}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-xl whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Site</span>
          </button>

          {mode === 'pbx' && (
            <button
              type="button"
              onClick={() => {
                setShowAddPbx((v) => !v);
                setErrorMsg('');
              }}
              className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-xl whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add MiVB Controller</span>
            </button>
          )}
        </div>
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

      {addSiteFormCard}

      {mode === 'pbx' ? (
        <div className="space-y-6">
          {/* Add MiVB Controller Form */}
          {showAddPbx && (
            <form
              onSubmit={handleCreatePbx}
              className="glass-panel rounded-2xl p-5 space-y-4"
            >
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-sm font-semibold">Add MiVoice Business PBX Controller</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">Connect an additional MiVB controller via IP address and TCP SMDR port</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddPbx(false)}
                  className="text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                >
                  Cancel
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Site</label>
                  <select
                    value={newPbxForm.siteId}
                    onChange={(e) => {
                      const s = orgData.sites.find((site) => String(site.id) === e.target.value);
                      setNewPbxForm({
                        ...newPbxForm,
                        siteId: e.target.value,
                        homeAreaCode: s?.home_area_code || newPbxForm.homeAreaCode,
                      });
                    }}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  >
                    {orgData.sites.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.site_code})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Controller Name</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. MiVB-HQ-Secondary"
                    value={newPbxForm.name}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, name: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">MiVB IP Address / Host</label>
                  <input
                    type="text"
                    required
                    placeholder="192.168.10.10"
                    value={newPbxForm.ipAddress}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, ipAddress: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">SMDR TCP Port</label>
                  <input
                    type="number"
                    required
                    min={1}
                    max={65535}
                    value={newPbxForm.smdrPort}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, smdrPort: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">System ID</label>
                  <input
                    type="text"
                    required
                    value={newPbxForm.systemId}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, systemId: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Parser Profile</label>
                  <select
                    value={newPbxForm.parserProfile}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, parserProfile: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  >
                    {profileOptions.map((pr) => (
                      <option key={pr.code} value={pr.code}>
                        {pr.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Home Area Code</label>
                  <input
                    type="text"
                    required
                    value={newPbxForm.homeAreaCode}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, homeAreaCode: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Default Tariff Plan</label>
                  <select
                    value={newPbxForm.defaultTariffPlanId}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, defaultTariffPlanId: e.target.value })}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  >
                    <option value="">System Default Plan</option>
                    {tariffPlans.map((tp) => (
                      <option key={tp.id} value={tp.id}>
                        {tp.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="flex items-center justify-between pt-2">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={newPbxForm.collectionEnabled}
                    onChange={(e) => setNewPbxForm({ ...newPbxForm, collectionEnabled: e.target.checked })}
                  />
                  <span>Enable live TCP SMDR collector immediately</span>
                </label>
                <button
                  type="submit"
                  className="glass-btn-primary px-4 py-1.5 text-xs font-semibold rounded-xl"
                >
                  Create Controller
                </button>
              </div>
            </form>
          )}

          {/* Configured Sites Summary Strip */}
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Building2 className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                <h2 className="text-sm font-semibold">Sites ({orgData.sites.length})</h2>
              </div>
              <button
                type="button"
                onClick={() => setShowAddSite(true)}
                className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg"
              >
                <Plus className="w-3 h-3" />
                <span>Add Site</span>
              </button>
            </div>
            <div className="divide-y divide-slate-200/50 dark:divide-white/10">
              {orgData.sites.map((site) => {
                const count = pbxData.controllers.filter((c) => c.site_id === site.id).length;
                return (
                  <div key={site.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div>
                      <span className="font-semibold text-slate-900 dark:text-slate-100">{site.name}</span>
                      <span className="text-slate-600 dark:text-slate-400 ml-2 font-mono">
                        {site.site_code} · Area {site.home_area_code} · {count} MiVB {count === 1 ? 'controller' : 'controllers'}
                      </span>
                    </div>
                    {orgData.sites.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleDeleteSite(site.id, site.name)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs text-red-600 dark:text-red-400 hover:bg-red-500/10 rounded-lg"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* MiVB Controllers Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {pbxData.controllers.map((pbx) => {
              const isEditing = editingPbxId === pbx.id;
              return (
                <div
                  key={pbx.id}
                  className={`glass-panel rounded-2xl p-4 space-y-3 ${
                    isEditing ? 'md:col-span-2 lg:col-span-2' : ''
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Server className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                      <div>
                        <div className="text-sm font-semibold">{pbx.name}</div>
                        <div className="text-xs text-slate-600 dark:text-slate-400">
                          {pbx.site_name} · Sys ID {pbx.system_id}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`text-xs font-medium ${
                        pbx.status === 'connected' ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {pbx.status}
                    </span>
                  </div>

                  {isEditing ? (
                    <form onSubmit={(e) => handleSavePbxConfig(e, pbx.id)} className="space-y-3 pt-2 border-t border-slate-200/60 dark:border-white/10 text-xs">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">MiVB IP Address / Host</label>
                          <input
                            type="text"
                            required
                            value={editForm.ipAddress}
                            onChange={(e) => setEditForm({ ...editForm, ipAddress: e.target.value })}
                            placeholder="e.g. 192.168.10.10"
                            className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1 font-medium">SMDR TCP Port</label>
                          <input
                            type="number"
                            required
                            min={1}
                            max={65535}
                            value={editForm.smdrPort}
                            onChange={(e) => setEditForm({ ...editForm, smdrPort: e.target.value })}
                            className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono tabular-nums"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1">Controller Name</label>
                          <input
                            type="text"
                            required
                            value={editForm.name}
                            onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                            className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                          />
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1">Site</label>
                          <select
                            value={editForm.siteId}
                            onChange={(e) => setEditForm({ ...editForm, siteId: e.target.value })}
                            className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                          >
                            {orgData.sites.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name} ({s.site_code})
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1">Parser Profile</label>
                          <select
                            value={editForm.parserProfile}
                            onChange={(e) => setEditForm({ ...editForm, parserProfile: e.target.value })}
                            className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                          >
                            {profileOptions.map((pr) => (
                              <option key={pr.code} value={pr.code}>
                                {pr.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">System ID</label>
                            <input
                              type="text"
                              required
                              value={editForm.systemId}
                              onChange={(e) => setEditForm({ ...editForm, systemId: e.target.value })}
                              className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">MiVB Ver.</label>
                            <input
                              type="text"
                              required
                              value={editForm.softwareVersion}
                              onChange={(e) => setEditForm({ ...editForm, softwareVersion: e.target.value })}
                              className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">Home Area Code</label>
                            <input
                              type="text"
                              required
                              value={editForm.homeAreaCode}
                              onChange={(e) => setEditForm({ ...editForm, homeAreaCode: e.target.value })}
                              className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                            />
                          </div>
                          <div>
                            <label className="block text-slate-600 dark:text-slate-400 mb-1">Trunk Access</label>
                            <input
                              type="text"
                              value={editForm.trunkAccessCode}
                              onChange={(e) => setEditForm({ ...editForm, trunkAccessCode: e.target.value })}
                              className="glass-input w-full px-2.5 py-1.5 rounded-lg font-mono"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="block text-slate-600 dark:text-slate-400 mb-1">Digit Input Mode</label>
                          <select
                            value={editForm.digitInputMode}
                            onChange={(e) => setEditForm({ ...editForm, digitInputMode: e.target.value as 'user' | 'smdr' })}
                            className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                          >
                            <option value="smdr">SMDR post-ARS digits</option>
                            <option value="user">User-dialed (strip trunk code)</option>
                          </select>
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2 pt-2">
                        <button
                          type="button"
                          onClick={() => setEditingPbxId(null)}
                          className="glass-btn-secondary px-3 py-1.5 rounded-lg"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="glass-btn-primary px-3.5 py-1.5 rounded-lg font-semibold"
                        >
                          Save MiVB IP & Settings
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="text-xs space-y-1 text-slate-600 dark:text-slate-300 font-mono">
                        <div>
                          MiVB IP / Port: <span className="font-semibold text-slate-900 dark:text-slate-100">{pbx.ip_address}:{pbx.smdr_port}</span>
                        </div>
                        <div>Profile: {pbx.parser_profile} (MiVB {pbx.software_version})</div>
                        <div>Dialing: Area {pbx.home_area_code} · Mode {pbx.digit_input_mode}</div>
                        <div className="tabular-nums">Records: {pbx.records_received} · Errors: {pbx.error_count}</div>
                      </div>

                      <div className="text-xs">
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Default Tariff Plan</label>
                        <select
                          value={pbx.default_tariff_plan_id ?? ''}
                          onChange={(e) =>
                            handleAssignControllerPlan(pbx.id, e.target.value ? Number(e.target.value) : null)
                          }
                          className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                        >
                          <option value="">System Default Plan</option>
                          {tariffPlans.map((tp) => (
                            <option key={tp.id} value={tp.id}>
                              {tp.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200/60 dark:border-white/10">
                        <button
                          type="button"
                          onClick={() => openEditPbx(pbx)}
                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg text-teal-800 dark:text-teal-300"
                        >
                          <Pencil className="w-3 h-3" />
                          <span>Configure IP</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTestConnectivity(pbx.id, pbx.name)}
                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg"
                        >
                          <Play className="w-3 h-3" />
                          <span>Test TCP</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleCollector(pbx.id)}
                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg"
                        >
                          <Power className="w-3 h-3" />
                          <span>{pbx.collection_enabled ? 'Pause' : 'Enable'}</span>
                        </button>
                        {pbxData.controllers.length > 1 && (
                          <button
                            type="button"
                            onClick={() => handleDeletePbx(pbx.id, pbx.name)}
                            className="inline-flex items-center gap-1 px-2 py-1.5 text-xs text-red-600 dark:text-red-400 hover:bg-red-500/10 rounded-lg ml-auto"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>

          {/* Carrier-Neutral Trunk Groups & Tariff Plan Assignments */}
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
              <h2 className="text-sm font-semibold">Trunk Groups & Tariff Plan Assignments</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Code</th>
                    <th className="text-left px-4 py-2 font-medium">Trunk Group</th>
                    <th className="text-left px-4 py-2 font-medium">PBX Controller</th>
                    <th className="text-left px-4 py-2 font-medium">Routing Type</th>
                    <th className="text-left px-4 py-2 font-medium">Assigned Tariff Plan</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {orgData.trunkGroups.map((tg) => (
                    <tr key={tg.id} className="hover:bg-white/40 dark:hover:bg-white/5">
                      <td className="px-4 py-2.5 font-mono font-semibold">{tg.group_code}</td>
                      <td className="px-4 py-2.5 font-medium">{tg.name}</td>
                      <td className="px-4 py-2.5">{tg.pbx_name}</td>
                      <td className="px-4 py-2.5 capitalize">{tg.trunk_type}</td>
                      <td className="px-4 py-2.5">
                        {tg.trunk_type === 'private' ? (
                          <span className="text-slate-500 dark:text-slate-400">Private Tie Trunk (Zero-Rated)</span>
                        ) : (
                          <select
                            value={tg.tariff_plan_id ?? ''}
                            onChange={(e) =>
                              handleAssignTrunkPlan(tg.id, e.target.value ? Number(e.target.value) : null)
                            }
                            className="glass-input px-2 py-1 rounded-lg"
                          >
                            <option value="">Inherit Controller Plan</option>
                            {tariffPlans.map((tp) => (
                              <option key={tp.id} value={tp.id}>
                                {tp.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Recommended MiVB SMDR Options Checklist */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-7 glass-panel rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
                <h2 className="text-sm font-semibold">Recommended MiVoice Business SMDR Options</h2>
              </div>
              <div className="max-h-96 overflow-y-auto divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
                {pbxData.recommendedOptions.map((o) => (
                  <div key={o.option} className="px-4 py-2.5 flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-900 dark:text-slate-100">{o.option}</div>
                      <div className="text-slate-600 dark:text-slate-400 mt-0.5">{o.rationale}</div>
                    </div>
                    <span className="font-mono font-semibold text-teal-700 dark:text-teal-300 shrink-0">
                      {o.recommended}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-5 glass-panel rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
                <h2 className="text-sm font-semibold">Collector Connection History</h2>
              </div>
              <div className="max-h-96 overflow-y-auto divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
                {pbxData.events.map((ev) => (
                  <div key={ev.id} className="px-4 py-2.5 flex items-start gap-2.5">
                    {ev.event_type === 'connected' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="font-medium">
                        {ev.pbx_name} · {formatTimestamp(ev.occurred_at)}
                      </div>
                      <div className="text-slate-600 dark:text-slate-400">{ev.message}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Sites Directory Table */}
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Enterprise Sites ({orgData.sites.length})</h2>
              <button
                type="button"
                onClick={() => setShowAddSite(true)}
                className="glass-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg"
              >
                <Plus className="w-3 h-3" />
                <span>Add Site</span>
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Code</th>
                    <th className="text-left px-4 py-2 font-medium">Site Name</th>
                    <th className="text-left px-4 py-2 font-medium">Home Area Code</th>
                    <th className="text-left px-4 py-2 font-medium">Timezone</th>
                    <th className="text-right px-4 py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {orgData.sites.map((site) => (
                    <tr key={site.id} className="hover:bg-white/40 dark:hover:bg-white/5">
                      <td className="px-4 py-2.5 font-mono font-semibold">{site.site_code}</td>
                      <td className="px-4 py-2.5 font-medium">{site.name}</td>
                      <td className="px-4 py-2.5 font-mono">{site.home_area_code}</td>
                      <td className="px-4 py-2.5 text-slate-600 dark:text-slate-400">{site.timezone}</td>
                      <td className="px-4 py-2.5 text-right">
                        {orgData.sites.length > 1 ? (
                          <button
                            type="button"
                            onClick={() => handleDeleteSite(site.id, site.name)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs text-red-600 dark:text-red-400 hover:bg-red-500/10 rounded-lg"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Remove</span>
                          </button>
                        ) : (
                          <span className="text-slate-500 dark:text-slate-400">Primary HQ</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Interactive Philippine Dialing Classifier */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-5 glass-panel rounded-2xl p-5 space-y-4">
              <div>
                <h2 className="text-sm font-semibold">Interactive Philippine Dialing Classifier</h2>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Verify site-specific home area context in user-dialed vs. post-ARS SMDR digit modes
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">PBX Home Area</label>
                  <select
                    value={testHomeArea}
                    onChange={(e) => setTestHomeArea(e.target.value)}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  >
                    {orgData.areaCodes.map((a) => (
                      <option key={a.area_code} value={a.area_code}>
                        {a.area_code} — {a.area_name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-600 dark:text-slate-400 mb-1">Input Digit Source</label>
                  <select
                    value={testDigitMode}
                    onChange={(e) => setTestDigitMode(e.target.value as 'user' | 'smdr')}
                    className="glass-input w-full px-2.5 py-1.5 rounded-lg"
                  >
                    <option value="user">User-dialed (requires 9)</option>
                    <option value="smdr">SMDR trunk digits</option>
                  </select>
                </div>
              </div>

              <div className="text-xs">
                <label className="block text-slate-600 dark:text-slate-400 mb-1">Dialed Number</label>
                <input
                  type="text"
                  value={testDialed}
                  onChange={(e) => setTestDialed(e.target.value)}
                  className="glass-input w-full px-3 py-2 rounded-lg font-mono"
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {[
                    ['Manila', '912345678'],
                    ['Cebu NDD', '90321234567'],
                    ['Mobile', '909989448018'],
                    ['IDD', '90012121234567'],
                  ].map(([label, num]) => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => setTestDialed(testDigitMode === 'user' ? num : num.slice(1))}
                      className="glass-btn-secondary px-2 py-1 text-xs rounded-lg"
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {testResult && (
                <div className="border-t border-slate-200/60 dark:border-white/10 pt-3">
                  <div className="text-xs text-slate-600 dark:text-slate-400">Classification Result</div>
                  <div
                    className={`text-xl font-bold font-mono mt-0.5 ${
                      testResult.destinationType === 'INVALID'
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-teal-700 dark:text-teal-300'
                    }`}
                  >
                    {testResult.destinationType}
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-300 mt-1">{testResult.reason}</div>
                  <div className="text-xs text-slate-600 dark:text-slate-400 font-mono mt-1">
                    Normalized: {testResult.normalizedDigits || '—'}
                  </div>
                </div>
              )}
            </div>

            {/* NTC Area Codes Directory */}
            <div className="lg:col-span-7 glass-panel rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
                <h2 className="text-sm font-semibold">Philippine NTC Area Code Directory</h2>
              </div>
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Code</th>
                      <th className="text-left px-4 py-2 font-medium">Area / Region</th>
                      <th className="text-right px-4 py-2 font-medium">Subscriber Digits</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                    {orgData.areaCodes.map((a) => (
                      <tr key={a.id} className="hover:bg-white/40 dark:hover:bg-white/5">
                        <td className="px-4 py-2 font-mono font-semibold">{a.area_code}</td>
                        <td className="px-4 py-2">{a.area_name}</td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">{a.subscriber_length}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <form onSubmit={handleAddAreaCode} className="p-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap gap-2 text-xs glass-subsurface">
                <input
                  type="text"
                  required
                  placeholder="038"
                  value={newAreaCode}
                  onChange={(e) => setNewAreaCode(e.target.value)}
                  className="glass-input w-20 px-2.5 py-1.5 rounded-lg font-mono"
                />
                <input
                  type="text"
                  required
                  placeholder="Bohol"
                  value={newAreaName}
                  onChange={(e) => setNewAreaName(e.target.value)}
                  className="glass-input flex-1 min-w-[140px] px-2.5 py-1.5 rounded-lg"
                />
                <input
                  type="number"
                  min={5}
                  max={9}
                  value={newAreaLen}
                  onChange={(e) => setNewAreaLen(e.target.value)}
                  className="glass-input w-16 px-2.5 py-1.5 rounded-lg font-mono"
                />
                <button
                  type="submit"
                  className="glass-btn-primary inline-flex items-center gap-1 px-3 py-1.5 rounded-lg font-semibold"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Area Code</span>
                </button>
              </form>
            </div>
          </div>

          {/* Employees & Effective-Dated Extensions */}
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
              <h2 className="text-sm font-semibold">Directory Extensions & Assigned Employees</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Extension</th>
                    <th className="text-left px-4 py-2 font-medium">PBX Controller</th>
                    <th className="text-left px-4 py-2 font-medium">Site</th>
                    <th className="text-left px-4 py-2 font-medium">Assigned Employee</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {orgData.extensions.map((ext) => (
                    <tr key={ext.id} className="hover:bg-white/40 dark:hover:bg-white/5">
                      <td className="px-4 py-2.5 font-mono font-semibold">{ext.extension_number}</td>
                      <td className="px-4 py-2.5">{ext.pbx_name}</td>
                      <td className="px-4 py-2.5">{ext.site_name}</td>
                      <td className="px-4 py-2.5">{ext.assigned_employee || 'Unassigned'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
