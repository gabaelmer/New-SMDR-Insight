import {
  Check,
  CheckCircle2,
  Copy,
  Plus,
  RefreshCw,
  Upload,
  UserMinus,
  XCircle,
} from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiFetch, formatTimestamp } from '../lib/api.ts';
import type { UserRole } from '../types/smdr.ts';

interface PbxController {
  id: number;
  site_id: number;
  site_name: string;
  site_code?: string;
  site_home_area_code?: string;
  site_timezone?: string;
  name: string;
  ip_address: string;
  smdr_port: number;
  system_id: string;
  software_version: string;
  parser_profile: string;
  home_area_code: string;
  home_area_name?: string | null;
  home_area_region?: string | null;
  trunk_access_code: string;
  digit_input_mode: 'user' | 'smdr';
  initial_reconnect_sec: number;
  max_reconnect_sec: number;
  default_tariff_plan_id: number | null;
  tariff_plan_name: string | null;
  collection_enabled: number;
  status: string;
  records_received: number;
  error_count: number;
  last_record_at: string | null;
  last_connected_at?: string | null;
}

interface CoverageDay {
  date: string;
  hours: Array<{ hour: number; state: 'ok' | 'gap' | 'none'; count: number }>;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatCoverageDayLabel(isoDate: string): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDate.slice(5);
  return `${WEEKDAY_NAMES[dt.getUTCDay()]} ${dt.getUTCDate()}`;
}

function formatSinceShort(iso?: string | null): string {
  if (!iso) return '';
  const normalized = iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z';
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) return '';
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${dt.getDate()} ${SHORT_MONTHS[dt.getMonth()]} ${hh}:${mm}`;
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
  departments: Array<{
    id: number;
    name: string;
    division: string;
    manager_name: string | null;
    site_name: string | null;
    cost_center_code?: string | null;
  }>;
  employees: Array<{
    id: number;
    employee_code: string;
    full_name: string;
    email: string | null;
    department_name: string | null;
    site_name: string | null;
  }>;
  extensions: Array<{
    id: number;
    extension_number: string;
    extension_type?: string;
    pbx_name: string;
    site_name: string;
    assigned_employee: string | null;
    effective_from?: string | null;
    history_count?: number;
    previous_employee?: string | null;
    previous_effective_to?: string | null;
  }>;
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
  accountCodes?: Array<{ id: number; code: string; name: string; billable: number; cost_center_code?: string | null }>;
}

interface PbxOrganizationViewProps {
  mode: 'pbx' | 'organization';
  userRole?: UserRole;
  onSitesChanged?: () => void;
  onEnterpriseUpdated?: (name: string) => void;
}

export function PbxOrganizationView({ mode, userRole, onSitesChanged, onEnterpriseUpdated }: PbxOrganizationViewProps) {
  const canManageInfra = !userRole || userRole === 'Super Administrator' || userRole === 'System Administrator';
  const canAssignTariffs = canManageInfra || userRole === 'Billing Administrator';
  const [pbxData, setPbxData] = useState<{
    controllers: PbxController[];
    events: Array<{ id: number; pbx_name: string; event_type: string; message: string; occurred_at: string }>;
    coverage?: Record<number, CoverageDay[]>;
    profiles?: ProfileOption[];
    recommendedOptions: Array<{ option: string; recommended: string; rationale: string }>;
  } | null>(null);
  const [orgData, setOrgData] = useState<OrgData | null>(null);
  const [tariffPlans, setTariffPlans] = useState<TariffPlanOption[]>([]);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // PBX master-detail selection & live connection test result
  const [selectedPbxId, setSelectedPbxId] = useState<number | null>(null);
  const [lastTest, setLastTest] = useState<{
    pbxId: number;
    reachable: boolean;
    latencyMs: number;
    message: string;
    checkedAt: string;
  } | null>(null);
  const [copiedProbe, setCopiedProbe] = useState(false);

  // Organization sub-tab
  const [orgTab, setOrgTab] = useState<'structure' | 'employees' | 'extensions' | 'numbering' | 'trunks'>('structure');

  // Enterprise profile editor
  const [entName, setEntName] = useState('');
  const [entCurrency, setEntCurrency] = useState('PHP');
  const [entTimezone, setEntTimezone] = useState('Asia/Manila');

  // Add department form
  const [deptSiteId, setDeptSiteId] = useState('');
  const [deptName, setDeptName] = useState('');
  const [deptDivision, setDeptDivision] = useState('Operations');
  const [deptManager, setDeptManager] = useState('');
  const [deptCostCenter, setDeptCostCenter] = useState('');

  // Add employee & extension form + bulk import
  const [empCode, setEmpCode] = useState('');
  const [empName, setEmpName] = useState('');
  const [empEmail, setEmpEmail] = useState('');
  const [empDeptId, setEmpDeptId] = useState('');
  const [empSiteId, setEmpSiteId] = useState('');
  const [empPbxId, setEmpPbxId] = useState('');
  const [empExtension, setEmpExtension] = useState('');
  const [bulkRowsText, setBulkRowsText] = useState('');
  const [showBulkImport, setShowBulkImport] = useState(false);

  // Add standalone extension form
  const [newExtPbxId, setNewExtPbxId] = useState('');
  const [newExtNumber, setNewExtNumber] = useState('');
  const [newExtLabel, setNewExtLabel] = useState('');
  const [newExtType, setNewExtType] = useState<'station' | 'hunt' | 'fax' | 'conference' | 'hotdesk'>('station');

  // Inline PBX configuration editor state (synced when selected controller changes)
  const [pbxForm, setPbxForm] = useState({
    name: '',
    siteName: '',
    ipAddress: '',
    smdrPort: '1752',
    systemId: '001',
    softwareVersion: '10.6',
    parserProfile: 'level2_207',
    timezone: 'Asia/Manila',
    homeAreaCode: '02',
    trunkAccessCode: '9',
    digitInputMode: 'smdr' as 'user' | 'smdr',
    initialReconnectSec: '5',
    maxReconnectSec: '60',
    defaultTariffPlanId: '',
    collectionEnabled: true,
  });
  const [savingPbx, setSavingPbx] = useState(false);
  const [confirmRemovePbxId, setConfirmRemovePbxId] = useState<number | null>(null);

  // "Add a site" multi-site deployment form inside PBX view
  const [showAddPbxSite, setShowAddPbxSite] = useState(false);
  const [newSitePbxForm, setNewSitePbxForm] = useState({
    siteName: '',
    siteCode: '',
    pbxName: '',
    ipAddress: '192.168.20.10',
    smdrPort: '1752',
    systemId: '002',
    softwareVersion: '10.6',
    parserProfile: 'level2_207',
    timezone: 'Asia/Manila',
    homeAreaCode: '02',
    trunkAccessCode: '9',
    digitInputMode: 'smdr' as 'user' | 'smdr',
  });
  const [creatingSitePbx, setCreatingSitePbx] = useState(false);

  // Add / Edit Site form state
  const [showAddSite, setShowAddSite] = useState(false);
  const [siteForm, setSiteForm] = useState({
    name: '',
    siteCode: '',
    homeAreaCode: '02',
    timezone: 'Asia/Manila',
  });
  const [editingSiteId, setEditingSiteId] = useState<number | null>(null);
  const [editSiteForm, setEditSiteForm] = useState({
    name: '',
    siteCode: '',
    homeAreaCode: '02',
    timezone: 'Asia/Manila',
    syncControllers: true,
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

  // Add area code form & search
  const [areaFilter, setAreaFilter] = useState('');
  const [newAreaCode, setNewAreaCode] = useState('');
  const [newAreaName, setNewAreaName] = useState('');
  const [newAreaLen, setNewAreaLen] = useState('7');

  function syncPbxFormFromController(pbx: PbxController) {
    setPbxForm({
      name: pbx.name,
      siteName: pbx.site_name,
      ipAddress: pbx.ip_address,
      smdrPort: String(pbx.smdr_port),
      systemId: pbx.system_id,
      softwareVersion: pbx.software_version,
      parserProfile: pbx.parser_profile,
      timezone: pbx.site_timezone || 'Asia/Manila',
      homeAreaCode: pbx.home_area_code,
      trunkAccessCode: pbx.trunk_access_code,
      digitInputMode: pbx.digit_input_mode,
      initialReconnectSec: String(pbx.initial_reconnect_sec ?? 5),
      maxReconnectSec: String(pbx.max_reconnect_sec ?? 60),
      defaultTariffPlanId: pbx.default_tariff_plan_id ? String(pbx.default_tariff_plan_id) : '',
      collectionEnabled: Boolean(pbx.collection_enabled),
    });
  }

  async function loadAll(preferredPbxId?: number | null) {
    try {
      const [p, o, t] = await Promise.all([
        apiFetch<NonNullable<typeof pbxData>>('/api/v1/pbx'),
        apiFetch<OrgData>('/api/v1/organization'),
        apiFetch<{ plans: TariffPlanOption[] }>('/api/v1/tariffs'),
      ]);
      setPbxData(p);
      setOrgData(o);
      setTariffPlans(t.plans);
      if (p.controllers.length > 0) {
        const resolvedId =
          (preferredPbxId && p.controllers.some((c) => c.id === preferredPbxId) ? preferredPbxId : null) ??
          (selectedPbxId && p.controllers.some((c) => c.id === selectedPbxId) ? selectedPbxId : null) ??
          p.controllers[0].id;
        setSelectedPbxId(resolvedId);
        const chosen = p.controllers.find((c) => c.id === resolvedId) ?? p.controllers[0];
        syncPbxFormFromController(chosen);
        setNewSitePbxForm((prev) => ({
          ...prev,
          systemId: String(p.controllers.length + 1).padStart(3, '0'),
          homeAreaCode: prev.homeAreaCode || o.sites[0]?.home_area_code || '02',
        }));
      }
      if (o.enterprise) {
        setEntName(o.enterprise.name);
        setEntCurrency(o.enterprise.currency);
        setEntTimezone(o.enterprise.timezone);
      }
      if (!empSiteId && o.sites.length > 0) setEmpSiteId(String(o.sites[0].id));
      if (!deptSiteId && o.sites.length > 0) setDeptSiteId(String(o.sites[0].id));
      if (!empDeptId && o.departments.length > 0) setEmpDeptId(String(o.departments[0].id));
      if (!empPbxId && p.controllers.length > 0) setEmpPbxId(String(p.controllers[0].id));
      if (!newExtPbxId && p.controllers.length > 0) setNewExtPbxId(String(p.controllers[0].id));
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load topology and organization data');
    }
  }

  useEffect(() => {
    loadAll();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      apiFetch<NonNullable<typeof testResult>>('/api/v1/classification/test', {
        method: 'POST',
        body: JSON.stringify({
          homeAreaCode: testHomeArea,
          trunkAccessCode: '9',
          digitInputMode: testDigitMode,
          dialedNumber: testDialed,
        }),
      })
        .then((res) => {
          if (!cancelled) setTestResult(res);
        })
        .catch(() => {});
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [testHomeArea, testDigitMode, testDialed]);

  async function handleSavePbxInline(pbx: PbxController) {
    setErrorMsg('');
    setNotice('');
    setSavingPbx(true);
    try {
      await apiFetch(`/api/v1/pbx/${pbx.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: pbxForm.name.trim(),
          siteName: pbxForm.siteName.trim(),
          ipAddress: pbxForm.ipAddress.trim(),
          smdrPort: Number(pbxForm.smdrPort) || 1752,
          systemId: pbxForm.systemId.trim(),
          softwareVersion: pbxForm.softwareVersion.trim(),
          parserProfile: pbxForm.parserProfile,
          timezone: pbxForm.timezone.trim(),
          homeAreaCode: pbxForm.homeAreaCode,
          trunkAccessCode: pbxForm.trunkAccessCode.trim(),
          digitInputMode: pbxForm.digitInputMode,
          initialReconnectSec: Math.max(1, Number(pbxForm.initialReconnectSec) || 5),
          maxReconnectSec: Math.max(5, Number(pbxForm.maxReconnectSec) || 60),
          defaultTariffPlanId: pbxForm.defaultTariffPlanId ? Number(pbxForm.defaultTariffPlanId) : null,
          collectionEnabled: pbxForm.collectionEnabled,
        }),
      });
      setNotice(`Saved settings for ${pbxForm.name.trim()} (${pbxForm.ipAddress.trim()}:${pbxForm.smdrPort}).`);
      onSitesChanged?.();
      await loadAll(pbx.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save PBX configuration.');
    } finally {
      setSavingPbx(false);
    }
  }

  async function handleCreateSiteWithPbx(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setNotice('');
    setCreatingSitePbx(true);
    try {
      const res = await apiFetch<{ siteId: number; pbxId: number }>('/api/v1/pbx/sites', {
        method: 'POST',
        body: JSON.stringify({
          siteName: newSitePbxForm.siteName.trim(),
          siteCode: newSitePbxForm.siteCode.trim().toUpperCase(),
          pbxName: newSitePbxForm.pbxName.trim(),
          ipAddress: newSitePbxForm.ipAddress.trim(),
          smdrPort: Number(newSitePbxForm.smdrPort) || 1752,
          systemId: newSitePbxForm.systemId.trim(),
          softwareVersion: newSitePbxForm.softwareVersion.trim(),
          parserProfile: newSitePbxForm.parserProfile,
          timezone: newSitePbxForm.timezone.trim(),
          homeAreaCode: newSitePbxForm.homeAreaCode,
          trunkAccessCode: newSitePbxForm.trunkAccessCode.trim(),
          digitInputMode: newSitePbxForm.digitInputMode,
        }),
      });
      setShowAddPbxSite(false);
      setNewSitePbxForm({
        siteName: '',
        siteCode: '',
        pbxName: '',
        ipAddress: '192.168.20.10',
        smdrPort: '1752',
        systemId: '002',
        softwareVersion: '10.6',
        parserProfile: 'level2_207',
        timezone: 'Asia/Manila',
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
      });
      setNotice(`Added site ${newSitePbxForm.siteName.trim()} and controller ${newSitePbxForm.pbxName.trim()}.`);
      onSitesChanged?.();
      await loadAll(res.pbxId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add site and PBX controller.');
    } finally {
      setCreatingSitePbx(false);
    }
  }

  async function handleDeletePbx(id: number, name: string) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/pbx/${id}`, { method: 'DELETE' });
      setConfirmRemovePbxId(null);
      setNotice(`Removed PBX controller ${name}.`);
      setSelectedPbxId(null);
      await loadAll(null);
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
      setNotice(`Added site ${siteForm.name} (${siteForm.siteCode.toUpperCase()} · Area ${siteForm.homeAreaCode}).`);
      setSiteForm({ name: '', siteCode: '', homeAreaCode: '02', timezone: 'Asia/Manila' });
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create site.');
    }
  }

  function openEditSite(site: OrgData['sites'][number]) {
    setErrorMsg('');
    setNotice('');
    setShowAddSite(false);
    setEditingSiteId(site.id);
    setEditSiteForm({
      name: site.name,
      siteCode: site.site_code,
      homeAreaCode: site.home_area_code,
      timezone: site.timezone,
      syncControllers: true,
    });
  }

  async function handleSaveSiteEdit(e: FormEvent) {
    e.preventDefault();
    if (editingSiteId === null) return;
    setErrorMsg('');
    try {
      const res = await apiFetch<{ ok: boolean; syncedControllers: number }>(
        `/api/v1/organization/sites/${editingSiteId}`,
        {
          method: 'PUT',
          body: JSON.stringify(editSiteForm),
        }
      );
      setEditingSiteId(null);
      setNotice(
        `Updated site ${editSiteForm.name} (${editSiteForm.siteCode.toUpperCase()} · Area ${editSiteForm.homeAreaCode})${
          editSiteForm.syncControllers ? ` and synced ${res.syncedControllers} MiVB controller(s)` : ''
        }.`
      );
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update site.');
    }
  }

  async function handleDeleteSite(id: number, name: string) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/organization/sites/${id}`, { method: 'DELETE' });
      setNotice(`Removed site ${name}.`);
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete site.');
    }
  }

  async function handleSaveEnterprise(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ enterprise: { name: string; currency: string; timezone: string } }>(
        '/api/v1/organization/enterprise',
        {
          method: 'PUT',
          body: JSON.stringify({
            name: entName,
            currency: entCurrency,
            timezone: entTimezone,
          }),
        }
      );
      onEnterpriseUpdated?.(res.enterprise.name);
      setNotice(`Saved enterprise profile for "${res.enterprise.name}".`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update enterprise profile.');
    }
  }

  async function handleCreateDepartment(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch('/api/v1/organization/departments', {
        method: 'POST',
        body: JSON.stringify({
          siteId: Number(deptSiteId),
          name: deptName,
          division: deptDivision,
          managerName: deptManager,
          costCenterCode: deptCostCenter,
        }),
      });
      setDeptName('');
      setDeptManager('');
      setDeptCostCenter('');
      setNotice(`Added department "${deptName}".`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create department.');
    }
  }

  async function handleCreateEmployee(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch('/api/v1/organization/employees', {
        method: 'POST',
        body: JSON.stringify({
          employeeCode: empCode,
          fullName: empName,
          email: empEmail,
          departmentId: empDeptId ? Number(empDeptId) : null,
          siteId: Number(empSiteId),
          pbxId: empPbxId && empExtension.trim() ? Number(empPbxId) : undefined,
          extensionNumber: empExtension.trim() || undefined,
        }),
      });
      setEmpCode('');
      setEmpName('');
      setEmpEmail('');
      setEmpExtension('');
      setNotice('Employee and extension assignment saved.');
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create employee.');
    }
  }

  async function handleBulkImport(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ imported: number; skipped: number; errors: string[] }>(
        '/api/v1/organization/employees/import',
        {
          method: 'POST',
          body: JSON.stringify({
            rowsText: bulkRowsText,
            siteId: Number(empSiteId),
            pbxId: empPbxId ? Number(empPbxId) : undefined,
          }),
        }
      );
      setNotice(
        `Bulk import finished: ${res.imported} imported, ${res.skipped} skipped.${
          res.errors.length > 0 ? ` First note: ${res.errors[0]}` : ''
        }`
      );
      if (res.imported > 0) setBulkRowsText('');
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Bulk employee import failed.');
    }
  }

  async function handleCreateExtension(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch('/api/v1/organization/extensions', {
        method: 'POST',
        body: JSON.stringify({
          pbxId: Number(newExtPbxId),
          extensionNumber: newExtNumber,
          label: newExtLabel,
          extensionType: newExtType,
        }),
      });
      setNewExtNumber('');
      setNewExtLabel('');
      setNotice(`Added extension ${newExtNumber}.`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create extension.');
    }
  }

  async function handleUnassignExtension(id: number, extNumber: string) {
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/extensions/${id}/unassign`, { method: 'POST' });
      setNotice(`Unassigned active holder from extension ${extNumber} and archived assignment history.`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to unassign extension.');
    }
  }

  async function handleTestConnectivity(id: number, name: string) {
    setErrorMsg('');
    setNotice(`Testing TCP SMDR connection to ${name}...`);
    try {
      const res = await apiFetch<{ reachable: boolean; latencyMs: number; message: string }>(`/api/v1/pbx/${id}/test`, {
        method: 'POST',
      });
      setLastTest({ pbxId: id, ...res, checkedAt: new Date().toISOString() });
      if (res.reachable) {
        setErrorMsg('');
        setNotice(`${name}: ${res.message} (${res.latencyMs}ms)`);
      } else {
        setNotice('');
        setErrorMsg(`${name}: ${res.message} (${res.latencyMs}ms)`);
      }
    } catch (err) {
      setNotice('');
      setErrorMsg(err instanceof Error ? err.message : `Connectivity test failed for ${name}`);
    }
  }

  async function handleAssignControllerTariffPlan(pbxId: number, tariffPlanId: number | null) {
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/pbx/${pbxId}/tariff-plan`, {
        method: 'PUT',
        body: JSON.stringify({ tariffPlanId }),
      });
      setNotice('Updated default tariff plan for PBX controller.');
      await loadAll(pbxId);
    } catch (err) {
      const savedController = pbxData?.controllers.find((c) => c.id === pbxId);
      if (savedController) {
        setPbxForm((prev) => ({
          ...prev,
          defaultTariffPlanId: savedController.default_tariff_plan_id
            ? String(savedController.default_tariff_plan_id)
            : '',
        }));
      }
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign controller tariff plan');
    }
  }

  async function handleAssignTrunkPlan(trunkGroupId: number, tariffPlanId: number | null) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/organization/trunk-groups/${trunkGroupId}/tariff-plan`, {
        method: 'PUT',
        body: JSON.stringify({ tariffPlanId }),
      });
      setNotice('Updated tariff plan assignment for trunk group.');
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign trunk group tariff plan');
    }
  }

  async function handleAddAreaCode(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    try {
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
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add area code');
    }
  }

  if ((!pbxData || !orgData) && errorMsg) {
    return (
      <div className="glass-panel rounded-[18px] p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!pbxData || !orgData) return <div className="text-xs text-slate-600 dark:text-slate-400">Loading topology &amp; directory...</div>;

  const profileOptions = pbxData.profiles ?? [
    { code: 'level2_207', name: 'MiVB Level 2 Extended (207-char)', recordLength: 207 },
    { code: 'level1_169', name: 'MiVB Level 1 Standard (169-char)', recordLength: 169 },
    { code: 'standard_90', name: 'MiVB Standard Legacy (90-char)', recordLength: 90 },
  ];

  const selectedPbx =
    pbxData.controllers.find((c) => c.id === selectedPbxId) ?? pbxData.controllers[0] ?? null;

  const addSiteFormCard = showAddSite && (
    <form onSubmit={handleCreateSite} className="glass-panel rounded-[18px] p-5 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Add Enterprise Site / Branch</h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Create an additional location with its local home area code before assigning PBX controllers
          </p>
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
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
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
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
          />
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Home Area Code</label>
          <select
            value={siteForm.homeAreaCode}
            onChange={(e) => setSiteForm({ ...siteForm, homeAreaCode: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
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
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
          />
        </div>
      </div>
      <div className="flex justify-end">
        <button type="submit" className="glass-btn-primary px-4 py-1.5 text-xs font-semibold rounded-[11px]">
          Save Site
        </button>
      </div>
    </form>
  );

  const editSiteFormCard = editingSiteId !== null && (
    <form onSubmit={handleSaveSiteEdit} className="glass-panel rounded-[18px] p-5 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold">Edit Site Location &amp; PH Area Code</h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Update the MiVoice Business site location and tie it to an official Philippine NTC area code
          </p>
        </div>
        <button
          type="button"
          onClick={() => setEditingSiteId(null)}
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
            value={editSiteForm.name}
            onChange={(e) => setEditSiteForm({ ...editSiteForm, name: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
          />
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Site Code</label>
          <input
            type="text"
            required
            value={editSiteForm.siteCode}
            onChange={(e) => setEditSiteForm({ ...editSiteForm, siteCode: e.target.value.toUpperCase() })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
          />
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Home Area Code (PH NTC)</label>
          <select
            value={editSiteForm.homeAreaCode}
            onChange={(e) => setEditSiteForm({ ...editSiteForm, homeAreaCode: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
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
            value={editSiteForm.timezone}
            onChange={(e) => setEditSiteForm({ ...editSiteForm, timezone: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={editSiteForm.syncControllers}
            onChange={(e) => setEditSiteForm({ ...editSiteForm, syncControllers: e.target.checked })}
          />
          <span>Sync assigned MiVoice Business controllers at this site to area {editSiteForm.homeAreaCode}</span>
        </label>
        <button type="submit" className="glass-btn-primary px-4 py-1.5 text-xs font-semibold rounded-[11px]">
          Save Site Location
        </button>
      </div>
    </form>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            {mode === 'pbx' ? 'PBX Systems' : 'Enterprise Organization & Philippine Numbering'}
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            {mode === 'pbx'
              ? pbxData.controllers.length > 1
                ? 'Each MiVoice Business controller has its own connection profile, dialing context and parser profile.'
                : 'Start with one site. Add more controllers when the deployment grows.'
              : 'Sites, departments, effective-dated extensions, NTC Philippine area codes, and trunk group tariffs'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => loadAll()}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
            title="Reload topology and collector status"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>

          {mode === 'organization' && canManageInfra && (
            <button
              type="button"
              onClick={() => {
                setShowAddSite((v) => !v);
                setEditingSiteId(null);
                setErrorMsg('');
              }}
              aria-expanded={showAddSite}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Site</span>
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

      {mode === 'organization' && canManageInfra && addSiteFormCard}
      {mode === 'organization' && canManageInfra && editSiteFormCard}

      {mode === 'pbx' ? (
        <div className="space-y-5">
          {/* Top Horizontal Site / Controller Selector Strip */}
          <section className="glass-panel rounded-[18px] p-2">
            <div className="flex flex-wrap items-stretch gap-2">
              {pbxData.controllers.map((pbx) => {
                const isSelected = selectedPbx?.id === pbx.id && !showAddPbxSite;
                const dotColor =
                  pbx.status === 'connected'
                    ? 'bg-emerald-500'
                    : pbx.status === 'disabled'
                      ? 'bg-slate-400'
                      : 'bg-amber-500';
                return (
                  <button
                    key={pbx.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      setShowAddPbxSite(false);
                      setConfirmRemovePbxId(null);
                      setSelectedPbxId(pbx.id);
                      syncPbxFormFromController(pbx);
                    }}
                    style={
                      isSelected
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            borderColor: 'var(--accent-soft-border)',
                          }
                        : undefined
                    }
                    className={`flex items-center gap-2.5 px-3 py-2 rounded-[12px] text-left border transition-colors min-w-[200px] flex-[0_1_240px] ${
                      isSelected ? 'border' : 'border-transparent hover:bg-[var(--glass-hover)]'
                    }`}
                  >
                    <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {pbx.name}
                      </span>
                      <span className="block text-[11px] text-slate-500 dark:text-slate-400 truncate">
                        {pbx.site_name}, {pbx.ip_address}
                      </span>
                    </span>
                  </button>
                );
              })}

              {canManageInfra && (
                <button
                  type="button"
                  aria-pressed={showAddPbxSite}
                  onClick={() => {
                    setShowAddPbxSite(true);
                    setErrorMsg('');
                  }}
                  style={
                    showAddPbxSite
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent-soft-border)',
                        }
                      : undefined
                  }
                  className={`flex items-center gap-2.5 px-3 py-2 rounded-[12px] text-left border transition-colors min-w-[200px] flex-[0_1_240px] ${
                    showAddPbxSite ? 'border' : 'border-transparent hover:bg-[var(--glass-hover)]'
                  }`}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0 border-[1.5px] border-dashed border-slate-400 dark:border-slate-500"
                    aria-hidden="true"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Add a site
                    </span>
                    <span className="block text-[11px] text-slate-500 dark:text-slate-400">
                      For a multi-site deployment
                    </span>
                  </span>
                </button>
              )}
            </div>
          </section>

          {/* Main Workspace: either "Add a site" form or Selected Controller Configuration + Coverage */}
          {showAddPbxSite && canManageInfra ? (
            <form onSubmit={handleCreateSiteWithPbx} className="glass-panel rounded-[18px] overflow-hidden ui-view-enter">
              <div className="px-5 py-4 border-b border-[var(--glass-line)]">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Add a site</h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  One site is one MiVoice Business controller or cluster. Give every controller its own system ID so call identifiers never collide.
                </p>
              </div>
              <div className="p-5 space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Site name</span>
                    <input
                      type="text"
                      required
                      placeholder="Cebu Branch"
                      value={newSitePbxForm.siteName}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, siteName: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Site code (2 to 5 letters)</span>
                    <input
                      type="text"
                      required
                      placeholder="CEB"
                      value={newSitePbxForm.siteCode}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, siteCode: e.target.value.toUpperCase() })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX name</span>
                    <input
                      type="text"
                      required
                      placeholder="MiVB-CEB"
                      value={newSitePbxForm.pbxName}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, pbxName: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">IP address or FQDN</span>
                    <input
                      type="text"
                      required
                      placeholder="192.168.20.10"
                      value={newSitePbxForm.ipAddress}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, ipAddress: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">SMDR port</span>
                    <input
                      type="number"
                      required
                      min={1}
                      max={65535}
                      value={newSitePbxForm.smdrPort}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, smdrPort: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX system identifier</span>
                    <input
                      type="text"
                      required
                      value={newSitePbxForm.systemId}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, systemId: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX software version</span>
                    <input
                      type="text"
                      required
                      value={newSitePbxForm.softwareVersion}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, softwareVersion: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Parser profile</span>
                    <select
                      value={newSitePbxForm.parserProfile}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, parserProfile: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    >
                      {profileOptions.map((pr) => (
                        <option key={pr.code} value={pr.code}>
                          {pr.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Time zone</span>
                    <input
                      type="text"
                      required
                      value={newSitePbxForm.timezone}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, timezone: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Home area code</span>
                    <select
                      value={newSitePbxForm.homeAreaCode}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, homeAreaCode: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    >
                      {orgData.areaCodes.map((a) => (
                        <option key={a.area_code} value={a.area_code}>
                          {a.area_name} ({a.area_code})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Trunk access code</span>
                    <input
                      type="text"
                      value={newSitePbxForm.trunkAccessCode}
                      onChange={(e) => setNewSitePbxForm({ ...newSitePbxForm, trunkAccessCode: e.target.value })}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">SMDR digit input mode</span>
                    <select
                      value={newSitePbxForm.digitInputMode}
                      onChange={(e) =>
                        setNewSitePbxForm({ ...newSitePbxForm, digitInputMode: e.target.value as 'user' | 'smdr' })
                      }
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    >
                      <option value="smdr">Post-ARS trunk digits</option>
                      <option value="user">User-dialed digits</option>
                    </select>
                  </label>
                </div>

                <div className="glass-notice px-3.5 py-2.5 rounded-[12px] text-slate-700 dark:text-slate-300">
                  The new site has no data until its controller connects. Test the connection after you add it. Each site keeps its own home area code, so local and national calls are classified correctly per site.
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="submit"
                    disabled={creatingSitePbx}
                    className="glass-btn-primary px-4 py-2 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-50"
                  >
                    {creatingSitePbx ? 'Adding site...' : 'Add site'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddPbxSite(false)}
                    className="glass-btn-secondary px-4 py-2 rounded-[11px] font-medium whitespace-nowrap"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </form>
          ) : (
            selectedPbx && (
              <div key={selectedPbx.id} className="space-y-5 ui-view-enter">
                {/* Main Controller Settings Card */}
                <section className="glass-panel rounded-[18px] overflow-hidden">
                  <div className="px-5 py-4 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{selectedPbx.name}</h2>
                      <div className="text-xs flex flex-wrap items-center gap-1.5 mt-0.5 text-slate-600 dark:text-slate-400">
                        <span
                          className={`inline-flex items-center gap-1.5 font-semibold ${
                            selectedPbx.status === 'connected'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : selectedPbx.status === 'disabled'
                                ? 'text-slate-500 dark:text-slate-400'
                                : 'text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full ${
                              selectedPbx.status === 'connected'
                                ? 'bg-emerald-500'
                                : selectedPbx.status === 'disabled'
                                  ? 'bg-slate-400'
                                  : 'bg-amber-500'
                            }`}
                            aria-hidden="true"
                          />
                          <span>
                            {selectedPbx.status === 'connected'
                              ? 'Connected'
                              : selectedPbx.status === 'disabled'
                                ? 'Disabled'
                                : 'Disconnected'}
                          </span>
                        </span>
                        {(selectedPbx.last_connected_at || selectedPbx.last_record_at) && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">
                              since {formatSinceShort(selectedPbx.last_connected_at || selectedPbx.last_record_at)}
                            </span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span>{selectedPbx.site_name}</span>
                      </div>
                    </div>

                    {canManageInfra && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleTestConnectivity(selectedPbx.id, selectedPbx.name)}
                          className="glass-btn-secondary px-3.5 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap"
                        >
                          Test connection
                        </button>
                        <button
                          type="button"
                          disabled={savingPbx}
                          onClick={() => handleSavePbxInline(selectedPbx)}
                          className="glass-btn-primary px-3.5 py-2 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-50"
                        >
                          {savingPbx ? 'Saving...' : 'Save changes'}
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="p-5 space-y-4 text-xs">
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-x-4 gap-y-4">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX name</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.name}
                          onChange={(e) => setPbxForm({ ...pbxForm, name: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Site name</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.siteName}
                          onChange={(e) => setPbxForm({ ...pbxForm, siteName: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">IP address or FQDN</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.ipAddress}
                          onChange={(e) => setPbxForm({ ...pbxForm, ipAddress: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">SMDR port</span>
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          disabled={!canManageInfra}
                          value={pbxForm.smdrPort}
                          onChange={(e) => setPbxForm({ ...pbxForm, smdrPort: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX system identifier</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.systemId}
                          onChange={(e) => setPbxForm({ ...pbxForm, systemId: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX software version</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.softwareVersion}
                          onChange={(e) => setPbxForm({ ...pbxForm, softwareVersion: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Parser profile</span>
                        <select
                          disabled={!canManageInfra}
                          value={pbxForm.parserProfile}
                          onChange={(e) => setPbxForm({ ...pbxForm, parserProfile: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        >
                          {profileOptions.map((pr) => (
                            <option key={pr.code} value={pr.code}>
                              {pr.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Time zone</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.timezone}
                          onChange={(e) => setPbxForm({ ...pbxForm, timezone: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Home area code</span>
                        <select
                          disabled={!canManageInfra}
                          value={pbxForm.homeAreaCode}
                          onChange={(e) => setPbxForm({ ...pbxForm, homeAreaCode: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        >
                          {orgData.areaCodes.map((a) => (
                            <option key={a.area_code} value={a.area_code}>
                              {a.area_name} ({a.area_code})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Trunk access code</span>
                        <input
                          type="text"
                          disabled={!canManageInfra}
                          value={pbxForm.trunkAccessCode}
                          onChange={(e) => setPbxForm({ ...pbxForm, trunkAccessCode: e.target.value })}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">SMDR digit input mode</span>
                        <select
                          disabled={!canManageInfra}
                          value={pbxForm.digitInputMode}
                          onChange={(e) =>
                            setPbxForm({ ...pbxForm, digitInputMode: e.target.value as 'user' | 'smdr' })
                          }
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="smdr">Post-ARS trunk digits</option>
                          <option value="user">User-dialed digits</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Initial reconnect interval</span>
                        <div className="relative">
                          <input
                            type="number"
                            min={1}
                            max={300}
                            disabled={!canManageInfra}
                            value={pbxForm.initialReconnectSec}
                            onChange={(e) => setPbxForm({ ...pbxForm, initialReconnectSec: e.target.value })}
                            className="glass-input w-full px-2.5 pr-7 py-1.5 rounded-[11px] font-mono tabular-nums"
                          />
                          <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400">
                            s
                          </span>
                        </div>
                      </label>

                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Maximum reconnect interval</span>
                        <div className="relative">
                          <input
                            type="number"
                            min={5}
                            max={3600}
                            disabled={!canManageInfra}
                            value={pbxForm.maxReconnectSec}
                            onChange={(e) => setPbxForm({ ...pbxForm, maxReconnectSec: e.target.value })}
                            className="glass-input w-full px-2.5 pr-7 py-1.5 rounded-[11px] font-mono tabular-nums"
                          />
                          <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400">
                            s
                          </span>
                        </div>
                      </label>
                      <div className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Collection</span>
                        <div className="h-[34px] flex items-center gap-2.5">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={pbxForm.collectionEnabled}
                            disabled={!canManageInfra}
                            onClick={() =>
                              setPbxForm((prev) => ({ ...prev, collectionEnabled: !prev.collectionEnabled }))
                            }
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 ${
                              pbxForm.collectionEnabled
                                ? 'bg-teal-700 dark:bg-teal-600'
                                : 'bg-slate-300 dark:bg-slate-700'
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform mt-0.5 ${
                                pbxForm.collectionEnabled ? 'translate-x-4.5' : 'translate-x-0.5'
                              }`}
                            />
                          </button>
                          <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                            {pbxForm.collectionEnabled ? 'Enabled' : 'Disabled'}
                          </span>
                        </div>
                      </div>
                      <label className="flex flex-col gap-1 sm:col-span-2">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">
                          Default tariff plan{!canManageInfra && canAssignTariffs ? ' (saves immediately)' : ''}
                        </span>
                        <select
                          disabled={!canAssignTariffs}
                          value={pbxForm.defaultTariffPlanId}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setPbxForm({ ...pbxForm, defaultTariffPlanId: nextVal });
                            if (!canManageInfra && canAssignTariffs) {
                              void handleAssignControllerTariffPlan(
                                selectedPbx.id,
                                nextVal ? Number(nextVal) : null
                              );
                            }
                          }}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="">System Default Plan</option>
                          {tariffPlans.map((tp) => (
                            <option key={tp.id} value={tp.id}>
                              {tp.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {/* Live TCP probe result */}
                    {lastTest?.pbxId === selectedPbx.id && (
                      <div className="glass-subsurface border rounded-[14px] p-3.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            TCP Connectivity Check ({selectedPbx.ip_address}:{selectedPbx.smdr_port})
                          </span>
                          <span
                            className={`font-semibold tabular-nums ${
                              lastTest.reachable
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {lastTest.reachable ? 'Connected' : 'Unreachable'} · {lastTest.latencyMs} ms
                          </span>
                        </div>
                        <div className="text-slate-600 dark:text-slate-300">{lastTest.message}</div>
                      </div>
                    )}

                    {/* Remove site confirmation if multi-controller */}
                    {canManageInfra && pbxData.controllers.length > 1 && (
                      <div className="pt-2 border-t border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                          <code className="font-mono">
                            nc -vz {selectedPbx.ip_address} {selectedPbx.smdr_port}
                          </code>
                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard
                                ?.writeText(`nc -vz ${selectedPbx.ip_address} ${selectedPbx.smdr_port}`)
                                .then(() => {
                                  setCopiedProbe(true);
                                  setTimeout(() => setCopiedProbe(false), 1500);
                                })
                                .catch(() => {});
                            }}
                            className="glass-btn-secondary px-2 py-1 rounded-[8px] inline-flex items-center gap-1"
                          >
                            {copiedProbe ? (
                              <Check className="w-3 h-3 text-emerald-600" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>{copiedProbe ? 'Copied' : 'Copy'}</span>
                          </button>
                        </div>

                        <div className="flex items-center gap-2">
                          {confirmRemovePbxId === selectedPbx.id ? (
                            <>
                              <span className="text-amber-700 dark:text-amber-300">
                                Remove {selectedPbx.name}? Its settings are deleted.
                              </span>
                              <button
                                type="button"
                                onClick={() => handleDeletePbx(selectedPbx.id, selectedPbx.name)}
                                className="glass-btn-primary px-3 py-1 rounded-[9px] font-semibold"
                              >
                                Remove
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRemovePbxId(null)}
                                className="glass-btn-secondary px-3 py-1 rounded-[9px]"
                              >
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmRemovePbxId(selectedPbx.id)}
                              className="glass-btn-secondary px-3 py-1 rounded-[9px] text-red-700 dark:text-red-300"
                            >
                              Remove this site
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </section>

                {/* Data coverage, last 7 days */}
                {pbxData.coverage?.[selectedPbx.id] && (
                  <section className="glass-panel rounded-[18px] overflow-hidden">
                    <div className="px-5 py-4 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Data coverage, last 7 days
                        </h2>
                        <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                          Real-time SMDR is not kept on the PBX after delivery, so gaps cannot be recovered by reconnecting.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-400">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-2.5 h-2.5 rounded-[2px] bg-emerald-600 dark:bg-emerald-500 inline-block" />
                          <span>Records flowing</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-2.5 h-2.5 rounded-[2px] bg-red-600 dark:bg-red-500 inline-block" />
                          <span>Gap</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-2.5 h-2.5 rounded-[2px] bg-slate-200/80 dark:bg-slate-800/80 border border-[var(--glass-line)] inline-block" />
                          <span>No data</span>
                        </span>
                      </div>
                    </div>

                    <div className="p-5 overflow-x-auto">
                      <div className="min-w-[540px] space-y-1.5">
                        {pbxData.coverage[selectedPbx.id]
                          .slice()
                          .reverse()
                          .map((day) => (
                            <div
                              key={day.date}
                              className="grid grid-cols-[56px_repeat(24,minmax(0,1fr))] gap-[3px] items-center"
                            >
                              <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                {formatCoverageDayLabel(day.date)}
                              </span>
                              {day.hours.map((h) => (
                                <div
                                  key={h.hour}
                                  title={`${formatCoverageDayLabel(day.date)} ${String(h.hour).padStart(2, '0')}:00 — ${h.count} calls (${h.state === 'ok' ? 'Records flowing' : h.state === 'gap' ? 'Gap' : 'No data'})`}
                                  className={`h-3.5 rounded-[2px] ${
                                    h.state === 'ok'
                                      ? 'bg-emerald-600/85 dark:bg-emerald-500/80'
                                      : h.state === 'gap'
                                        ? 'bg-red-600/85 dark:bg-red-500/80'
                                        : 'bg-slate-200/75 dark:bg-slate-800/70'
                                  }`}
                                />
                              ))}
                            </div>
                          ))}
                        <div className="grid grid-cols-[56px_repeat(24,minmax(0,1fr))] gap-[3px] items-center pt-1">
                          <span />
                          {Array.from({ length: 24 }, (_unused, hour) => (
                            <span
                              key={hour}
                              className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400"
                            >
                              {hour % 6 === 0 ? String(hour).padStart(2, '0') : ''}
                            </span>
                          ))}
                        </div>
                      </div>
                    </div>
                  </section>
                )}
              </div>
            )
          )}

          {/* Retained Cards: Recommended MiVoice Business SMDR Options & Collector Connection History */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
            <section className="lg:col-span-7 glass-panel rounded-[18px] overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Recommended MiVoice Business SMDR Options
                </h2>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  {pbxData.recommendedOptions.length} settings
                </span>
              </div>
              <div className="max-h-80 overflow-y-auto divide-y divide-[var(--glass-line)] text-xs flex-1">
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
            </section>

            <section className="lg:col-span-5 glass-panel rounded-[18px] overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Collector Connection History
                </h2>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                  {pbxData.events.length} events
                </span>
              </div>
              <div className="max-h-80 overflow-y-auto divide-y divide-[var(--glass-line)] text-xs flex-1">
                {pbxData.events.length === 0 ? (
                  <div className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                    No collector connection events recorded yet.
                  </div>
                ) : (
                  pbxData.events.map((ev) => (
                    <div key={ev.id} className="px-4 py-2.5 flex items-start gap-2.5">
                      {ev.event_type === 'connected' ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 mt-0.5 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="font-medium tabular-nums">
                          {ev.pbx_name} · {formatTimestamp(ev.occurred_at)}
                        </div>
                        <div className="text-slate-600 dark:text-slate-400 break-words">{ev.message}</div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        </div>
      ) : (
        <div className="space-y-5">
          <div className="glass-seg" role="tablist" aria-label="Organization workspace tabs">
            {(
              [
                ['structure', 'Structure & Sites'],
                ['employees', 'Employees & Import'],
                ['extensions', 'Extensions & History'],
                ['numbering', 'PH Numbering & Classifier'],
                ['trunks', 'Trunks & Account Codes'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={orgTab === id}
                onClick={() => setOrgTab(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>

          <div key={orgTab} className="ui-view-enter">
            {orgTab === 'structure' && (
            <div className="space-y-5">
              {/* Enterprise Profile Configuration */}
              <form onSubmit={handleSaveEnterprise} className="glass-panel rounded-[18px] p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold">Enterprise Company Profile</h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Displayed across the header bar, PDF accounting statements, and multi-site rollups
                    </p>
                  </div>
                  {canManageInfra && (
                    <button type="submit" className="glass-btn-primary px-3.5 py-1.5 text-xs font-semibold rounded-[11px] whitespace-nowrap">
                      Save Company Profile
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                  <div className="sm:col-span-2">
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Company Name</label>
                    <input
                      type="text"
                      required
                      disabled={!canManageInfra}
                      value={entName}
                      onChange={(e) => setEntName(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] disabled:opacity-70"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Currency</label>
                    <input
                      type="text"
                      required
                      maxLength={6}
                      disabled={!canManageInfra}
                      value={entCurrency}
                      onChange={(e) => setEntCurrency(e.target.value.toUpperCase())}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono uppercase disabled:opacity-70"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Timezone</label>
                    <input
                      type="text"
                      required
                      disabled={!canManageInfra}
                      value={entTimezone}
                      onChange={(e) => setEntTimezone(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono disabled:opacity-70"
                    />
                  </div>
                </div>
              </form>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* Enterprise Sites */}
                <div className="lg:col-span-6 glass-panel rounded-[18px] overflow-hidden">
                  <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between">
                    <h2 className="text-sm font-semibold">Enterprise Sites ({orgData.sites.length})</h2>
                    {canManageInfra && (
                      <button
                        type="button"
                        onClick={() => setShowAddSite(true)}
                        className="glass-btn-primary inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-[11px]"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Add Site</span>
                      </button>
                    )}
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Code</th>
                          <th className="text-left px-4 py-2 font-medium">Site Name</th>
                          <th className="text-left px-4 py-2 font-medium">Area</th>
                          {canManageInfra && <th className="text-right px-4 py-2 font-medium">Action</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {orgData.sites.map((site) => (
                          <tr key={site.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-4 py-2.5 font-mono font-semibold">{site.site_code}</td>
                            <td className="px-4 py-2.5 font-medium">{site.name}</td>
                            <td className="px-4 py-2.5 font-mono">{site.home_area_code}</td>
                            {canManageInfra && (
                              <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => openEditSite(site)}
                                  className="text-teal-700 dark:text-teal-300 hover:underline mr-3"
                                >
                                  Edit
                                </button>
                                {orgData.sites.length > 1 && (
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteSite(site.id, site.name)}
                                    className="text-red-600 dark:text-red-400 hover:underline"
                                  >
                                    Remove
                                  </button>
                                )}
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Departments & Cost Centers */}
                <div className="lg:col-span-6 glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between">
                    <h2 className="text-sm font-semibold">Departments &amp; Cost Centers ({orgData.departments.length})</h2>
                  </div>
                  <div className="overflow-x-auto flex-1 max-h-64">
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Department</th>
                          <th className="text-left px-4 py-2 font-medium">Division</th>
                          <th className="text-left px-4 py-2 font-medium">Cost Center</th>
                          <th className="text-left px-4 py-2 font-medium">Site</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {orgData.departments.map((d) => (
                          <tr key={d.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-4 py-2 font-medium">{d.name}</td>
                            <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{d.division}</td>
                            <td className="px-4 py-2 font-mono">{d.cost_center_code || '—'}</td>
                            <td className="px-4 py-2">{d.site_name || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {canManageInfra && (
                    <form onSubmit={handleCreateDepartment} className="p-3 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
                      <select
                        value={deptSiteId}
                        onChange={(e) => setDeptSiteId(e.target.value)}
                        className="glass-input px-2 py-1.5 rounded-[11px]"
                      >
                        {orgData.sites.map((s) => (
                          <option key={s.id} value={String(s.id)}>
                            {s.site_code}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        required
                        placeholder="Dept Name"
                        value={deptName}
                        onChange={(e) => setDeptName(e.target.value)}
                        className="glass-input px-2 py-1.5 rounded-[11px]"
                      />
                      <input
                        type="text"
                        required
                        placeholder="Division"
                        value={deptDivision}
                        onChange={(e) => setDeptDivision(e.target.value)}
                        className="glass-input px-2 py-1.5 rounded-[11px]"
                      />
                      <input
                        type="text"
                        placeholder="Cost Center (CC-10)"
                        value={deptCostCenter}
                        onChange={(e) => setDeptCostCenter(e.target.value.toUpperCase())}
                        className="glass-input px-2 py-1.5 rounded-[11px] font-mono uppercase"
                      />
                      <button type="submit" className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold">
                        Add Dept
                      </button>
                    </form>
                  )}
                </div>
              </div>
            </div>
          )}

          {orgTab === 'employees' && (
            <div className="glass-panel rounded-[18px] overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Employee Directory ({orgData.employees.length})</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Manage individual employees or bulk import from CSV/TSV (employeeCode, fullName, email, department, extension)
                  </p>
                </div>
                {canManageInfra && (
                  <button
                    type="button"
                    onClick={() => setShowBulkImport((v) => !v)}
                    className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px]"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>{showBulkImport ? 'Hide CSV Import' : 'Bulk CSV Import'}</span>
                  </button>
                )}
              </div>

              {showBulkImport && canManageInfra && (
                <form onSubmit={handleBulkImport} className="p-4 border-b border-[var(--glass-line)] glass-subsurface space-y-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={empSiteId}
                      onChange={(e) => setEmpSiteId(e.target.value)}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    >
                      {orgData.sites.map((s) => (
                        <option key={s.id} value={String(s.id)}>
                          Site: {s.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={empPbxId}
                      onChange={(e) => setEmpPbxId(e.target.value)}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    >
                      {pbxData.controllers.map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          PBX: {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <textarea
                    rows={4}
                    required
                    value={bulkRowsText}
                    onChange={(e) => setBulkRowsText(e.target.value)}
                    placeholder={'employeeCode,fullName,email,department,extension\nEMP-101,Maria Santos,maria@company.ph,Finance,2045'}
                    className="glass-input w-full px-3 py-2 font-mono rounded-[11px]"
                  />
                  <div className="flex justify-end">
                    <button type="submit" className="glass-btn-primary px-4 py-1.5 rounded-[11px] font-semibold">
                      Import Employee Rows
                    </button>
                  </div>
                </form>
              )}

              <div className="overflow-x-auto max-h-96">
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Code</th>
                      <th className="text-left px-4 py-2 font-medium">Full Name</th>
                      <th className="text-left px-4 py-2 font-medium">Email</th>
                      <th className="text-left px-4 py-2 font-medium">Department</th>
                      <th className="text-left px-4 py-2 font-medium">Site</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {orgData.employees.map((e) => (
                      <tr key={e.id} className="hover:bg-[var(--glass-hover)]">
                        <td className="px-4 py-2 font-mono font-semibold">{e.employee_code}</td>
                        <td className="px-4 py-2 font-medium">{e.full_name}</td>
                        <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{e.email || '—'}</td>
                        <td className="px-4 py-2">{e.department_name || '—'}</td>
                        <td className="px-4 py-2">{e.site_name || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {canManageInfra && (
                <form
                  onSubmit={handleCreateEmployee}
                  className="p-4 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-2 text-xs"
                >
                  <input
                    type="text"
                    required
                    placeholder="Emp Code (EMP-01)"
                    value={empCode}
                    onChange={(e) => setEmpCode(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                  />
                  <input
                    type="text"
                    required
                    placeholder="Full Name"
                    value={empName}
                    onChange={(e) => setEmpName(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  />
                  <input
                    type="email"
                    placeholder="Email (optional)"
                    value={empEmail}
                    onChange={(e) => setEmpEmail(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  />
                  <select
                    value={empDeptId}
                    onChange={(e) => setEmpDeptId(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    <option value="">No Department</option>
                    {orgData.departments.map((d) => (
                      <option key={d.id} value={String(d.id)}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={empPbxId}
                    onChange={(e) => setEmpPbxId(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    {pbxData.controllers.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    placeholder="Ext # (e.g. 2015)"
                    value={empExtension}
                    onChange={(e) => setEmpExtension(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                  />
                  <button
                    type="submit"
                    className="glass-btn-primary inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-[11px] font-semibold whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Employee</span>
                  </button>
                </form>
              )}
            </div>
          )}

          {orgTab === 'extensions' && (
            <div className="glass-panel rounded-[18px] overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">Directory Extensions &amp; Assignment History</h2>
                <span className="text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                  {orgData.extensions.length} extensions
                </span>
              </div>
              <div className="overflow-x-auto max-h-[440px]">
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Extension</th>
                      <th className="text-left px-4 py-2 font-medium">Type</th>
                      <th className="text-left px-4 py-2 font-medium">PBX Controller</th>
                      <th className="text-left px-4 py-2 font-medium">Current Holder</th>
                      <th className="text-left px-4 py-2 font-medium">Past Holder History</th>
                      {canManageInfra && <th className="text-right px-4 py-2 font-medium">Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {orgData.extensions.map((ext) => (
                      <tr key={ext.id} className="hover:bg-[var(--glass-hover)]">
                        <td className="px-4 py-2.5 font-mono font-semibold">{ext.extension_number}</td>
                        <td className="px-4 py-2.5 capitalize">{ext.extension_type || 'station'}</td>
                        <td className="px-4 py-2.5">
                          {ext.pbx_name} <span className="text-slate-500">({ext.site_name})</span>
                        </td>
                        <td className="px-4 py-2.5">
                          {ext.assigned_employee ? (
                            <span>
                              {ext.assigned_employee}
                              {ext.effective_from ? (
                                <span className="text-slate-500 dark:text-slate-400 font-mono ml-1.5">
                                  (since {ext.effective_from})
                                </span>
                              ) : null}
                            </span>
                          ) : (
                            <span className="text-slate-500 dark:text-slate-400">Unassigned</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-slate-600 dark:text-slate-400">
                          {ext.previous_employee
                            ? `${ext.previous_employee} (ended ${ext.previous_effective_to || '—'})${
                                (ext.history_count ?? 0) > 1 ? ` +${(ext.history_count ?? 1) - 1} more` : ''
                              }`
                            : 'No prior holder'}
                        </td>
                        {canManageInfra && (
                          <td className="px-4 py-2.5 text-right">
                            {ext.assigned_employee && (
                              <button
                                type="button"
                                onClick={() => handleUnassignExtension(ext.id, ext.extension_number)}
                                className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300 hover:underline"
                              >
                                <UserMinus className="w-3 h-3" />
                                <span>Unassign</span>
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {canManageInfra && (
                <form
                  onSubmit={handleCreateExtension}
                  className="p-4 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-1 sm:grid-cols-5 gap-2 text-xs"
                >
                  <select
                    value={newExtPbxId}
                    onChange={(e) => setNewExtPbxId(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    {pbxData.controllers.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    required
                    placeholder="Extension # (e.g. 2099)"
                    value={newExtNumber}
                    onChange={(e) => setNewExtNumber(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                  />
                  <input
                    type="text"
                    placeholder="Label (e.g. Boardroom A)"
                    value={newExtLabel}
                    onChange={(e) => setNewExtLabel(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  />
                  <select
                    value={newExtType}
                    onChange={(e) => setNewExtType(e.target.value as typeof newExtType)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    <option value="station">Station</option>
                    <option value="hunt">Hunt Group</option>
                    <option value="conference">Conference</option>
                    <option value="hotdesk">Hot Desk</option>
                    <option value="fax">Fax / Analog</option>
                  </select>
                  <button type="submit" className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold">
                    Add Extension
                  </button>
                </form>
              )}
            </div>
          )}

          {orgTab === 'numbering' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className="lg:col-span-5 glass-panel rounded-[18px] p-5 space-y-4">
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
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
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
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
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
                    className="glass-input w-full px-3 py-2 rounded-[11px] font-mono"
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
                        className="glass-btn-secondary px-2 py-1 text-xs rounded-[11px]"
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {testResult && (
                  <div className="border-t border-[var(--glass-line)] pt-3">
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

              <div className="lg:col-span-7 glass-panel rounded-[18px] overflow-hidden flex flex-col">
                <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold">Philippine NTC Area Code Directory</h2>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      {orgData.areaCodes.length} codes
                    </span>
                  </div>
                  <input
                    type="text"
                    value={areaFilter}
                    onChange={(e) => setAreaFilter(e.target.value)}
                    placeholder="Filter code, province, region..."
                    className="glass-input px-2.5 py-1 text-xs rounded-[11px] w-48 sm:w-56"
                  />
                </div>
                <div className="max-h-80 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0 z-10">
                      <tr>
                        <th className="text-left px-4 py-2 font-medium">Code</th>
                        <th className="text-left px-4 py-2 font-medium">Area / Coverage</th>
                        <th className="text-left px-4 py-2 font-medium">Region</th>
                        <th className="text-right px-4 py-2 font-medium">Digits</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {orgData.areaCodes
                        .filter((a) => {
                          const q = areaFilter.trim().toLowerCase();
                          if (!q) return true;
                          return (
                            a.area_code.toLowerCase().includes(q) ||
                            a.area_name.toLowerCase().includes(q) ||
                            (a.region || '').toLowerCase().includes(q)
                          );
                        })
                        .map((a) => (
                          <tr key={a.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-4 py-2 font-mono font-semibold whitespace-nowrap">{a.area_code}</td>
                            <td className="px-4 py-2">{a.area_name}</td>
                            <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{a.region}</td>
                            <td className="px-4 py-2 text-right font-mono tabular-nums">{a.subscriber_length}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
                {canManageInfra && (
                  <form
                    onSubmit={handleAddAreaCode}
                    className="p-3 border-t border-[var(--glass-line)] flex flex-wrap gap-2 text-xs glass-subsurface"
                  >
                    <input
                      type="text"
                      required
                      placeholder="038"
                      value={newAreaCode}
                      onChange={(e) => setNewAreaCode(e.target.value)}
                      className="glass-input w-20 px-2.5 py-1.5 rounded-[11px] font-mono"
                    />
                    <input
                      type="text"
                      required
                      placeholder="Bohol"
                      value={newAreaName}
                      onChange={(e) => setNewAreaName(e.target.value)}
                      className="glass-input flex-1 min-w-[140px] px-2.5 py-1.5 rounded-[11px]"
                    />
                    <input
                      type="number"
                      min={5}
                      max={9}
                      value={newAreaLen}
                      onChange={(e) => setNewAreaLen(e.target.value)}
                      className="glass-input w-16 px-2.5 py-1.5 rounded-[11px] font-mono"
                    />
                    <button
                      type="submit"
                      className="glass-btn-primary inline-flex items-center gap-1 px-3 py-1.5 rounded-[11px] font-semibold"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Area Code</span>
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}

          {orgTab === 'trunks' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <div className="lg:col-span-7 glass-panel rounded-[18px] overflow-hidden">
                <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Trunk Groups &amp; Tariff Assignments</h2>
                  <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {orgData.trunkGroups.length} groups
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-3.5 py-2 font-medium">Code</th>
                        <th className="text-left px-3.5 py-2 font-medium">Trunk Group</th>
                        <th className="text-left px-3.5 py-2 font-medium">Controller</th>
                        <th className="text-left px-3.5 py-2 font-medium">Type</th>
                        <th className="text-left px-3.5 py-2 font-medium">Tariff Plan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {orgData.trunkGroups.map((tg) => (
                        <tr key={tg.id} className="hover:bg-[var(--glass-hover)]">
                          <td className="px-3.5 py-2.5 font-mono font-semibold whitespace-nowrap">{tg.group_code}</td>
                          <td className="px-3.5 py-2.5 font-medium">{tg.name}</td>
                          <td className="px-3.5 py-2.5 text-slate-600 dark:text-slate-300">{tg.pbx_name}</td>
                          <td className="px-3.5 py-2.5 capitalize">{tg.trunk_type}</td>
                          <td className="px-3.5 py-2.5">
                            {tg.trunk_type === 'private' ? (
                              <span className="text-slate-500 dark:text-slate-400">Private Tie Trunk (Zero-Rated)</span>
                            ) : canAssignTariffs ? (
                              <select
                                value={tg.tariff_plan_id ?? ''}
                                onChange={(e) =>
                                  handleAssignTrunkPlan(tg.id, e.target.value ? Number(e.target.value) : null)
                                }
                                className="glass-input w-full max-w-[220px] px-2 py-1 rounded-[11px]"
                              >
                                <option value="">Inherit Controller Plan</option>
                                {tariffPlans.map((tp) => (
                                  <option key={tp.id} value={tp.id}>
                                    {tp.name}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span>{tg.tariff_plan_name || 'Inherit Controller Plan'}</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="lg:col-span-5 glass-panel rounded-[18px] overflow-hidden">
                <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Project &amp; Account Codes</h2>
                  <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    {(orgData.accountCodes ?? []).length} codes
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-4 py-2 font-medium">Account Code</th>
                        <th className="text-left px-4 py-2 font-medium">Project / Label</th>
                        <th className="text-left px-4 py-2 font-medium">Cost Center</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {(orgData.accountCodes ?? []).length === 0 ? (
                        <tr>
                          <td colSpan={3} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                            No project account codes configured.
                          </td>
                        </tr>
                      ) : (
                        (orgData.accountCodes ?? []).map((ac) => (
                          <tr key={ac.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-4 py-2 font-mono font-semibold">{ac.code}</td>
                            <td className="px-4 py-2">{ac.name}</td>
                            <td className="px-4 py-2 font-mono text-slate-600 dark:text-slate-400">
                              {ac.cost_center_code || '—'}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
          </div>
        </div>
      )}
    </div>
  );
}
