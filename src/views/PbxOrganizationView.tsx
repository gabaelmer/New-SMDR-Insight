import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  UserMinus,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { Notice } from '../components/Notice.tsx';
import { useUrlState } from '../hooks/useUrlState.ts';
import { apiFetch, formatTimestamp } from '../lib/api.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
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
  last_detected_profile?: string | null;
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
  const trimmed = iso.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const dt = new Date(`${trimmed}T00:00:00Z`);
    if (Number.isNaN(dt.getTime())) return '';
    return `${dt.getUTCDate()} ${SHORT_MONTHS[dt.getUTCMonth()]}`;
  }
  const normalized = /(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
    ? trimmed.includes(' ')
      ? trimmed.replace(' ', 'T')
      : trimmed
    : `${trimmed.replace(' ', 'T')}Z`;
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
    site_id: number;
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
    department_id: number | null;
    cost_center_id: number | null;
    cost_center_code?: string | null;
    site_id: number | null;
    department_name: string | null;
    site_name: string | null;
    assigned_extensions?: Array<{
      extensionId: number;
      pbxId: number;
      pbxName: string;
      extensionNumber: string;
      effectiveFrom: string | null;
    }>;
    primary_extension_id?: number | null;
    primary_pbx_id?: number | null;
    primary_extension_number?: string | null;
  }>;
  extensions: Array<{
    id: number;
    pbx_id: number;
    extension_number: string;
    label: string | null;
    extension_type?: string;
    pbx_name: string;
    site_name: string;
    assigned_employee: string | null;
    assigned_employee_id?: number | null;
    effective_from?: string | null;
    history_count?: number;
    previous_employee?: string | null;
    previous_effective_to?: string | null;
    assignment_history?: Array<{
      id: number;
      extension_id: number;
      employee_id: number;
      employee_name: string;
      employee_code: string;
      effective_from: string;
      effective_to: string | null;
    }>;
  }>;
  costCenters?: Array<{
    id: number;
    code: string;
    name: string;
    department_id?: number | null;
    department_name?: string | null;
  }>;
  trunkGroups: Array<{
    id: number;
    pbx_id: number;
    group_code: string;
    name: string;
    pbx_name: string;
    trunk_type: 'public' | 'private';
    tariff_plan_id: number | null;
    tariff_plan_name: string | null;
    sip_host?: string;
    pilot_did?: string;
    channel_count?: number;
    transport?: 'UDP' | 'TCP' | 'TLS' | 'PRI';
    notes?: string;
    trunk_count?: number;
  }>;
  trunks?: Array<{
    id: number;
    pbx_id: number;
    pbx_name: string;
    trunk_group_id: number | null;
    trunk_group_code?: string | null;
    trunk_group_name?: string | null;
    trunk_type?: string | null;
    trunk_identifier: string;
    description: string | null;
  }>;
  unmappedTrunks?: Array<{
    pbx_id: number;
    pbx_name: string;
    trunk_identifier: string;
    call_count: number;
    last_seen_at: string;
  }>;
  areaCodes: Array<{ id: number; area_code: string; area_name: string; region: string; subscriber_length: number; status: string }>;
  accountCodes?: Array<{
    id: number;
    code: string;
    description: string;
    cost_center_id: number | null;
    billable: number;
    cost_center_code?: string | null;
    cost_center_name?: string | null;
  }>;
  unmappedAccountCodes?: Array<{
    code: string;
    call_count: number;
    last_seen_at: string;
  }>;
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
  const canManageAccountCodes = canManageInfra || userRole === 'Billing Administrator';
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
  const [copiedProbeFailed, setCopiedProbeFailed] = useState(false);
  const copiedProbeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  // Organization sub-tab
  const [orgTab, setOrgTab] = useUrlState<'structure' | 'employees' | 'extensions' | 'numbering' | 'trunks'>(
    'tab',
    'structure',
    ['structure', 'employees', 'extensions', 'numbering', 'trunks']
  );
  const [confirmDeleteSite, setConfirmDeleteSite] = useState<{ id: number; name: string } | null>(null);
  const [confirmUnassignExt, setConfirmUnassignExt] = useState<{ id: number; extNumber: string } | null>(null);
  const [confirmRerateTrunks, setConfirmRerateTrunks] = useState(false);

  // Enterprise profile editor
  const [entName, setEntName] = useState('');
  const [entCurrency, setEntCurrency] = useState('PHP');
  const [entTimezone, setEntTimezone] = useState('Asia/Manila');

  // Add / edit department & cost center state
  const [deptSiteId, setDeptSiteId] = useState('');
  const [deptName, setDeptName] = useState('');
  const [deptDivision, setDeptDivision] = useState('Operations');
  const [deptManager, setDeptManager] = useState('');
  const [deptCostCenter, setDeptCostCenter] = useState('');
  const [editingDeptId, setEditingDeptId] = useState<number | null>(null);
  const [confirmDeleteDeptId, setConfirmDeleteDeptId] = useState<number | null>(null);

  const [editingCostCenterId, setEditingCostCenterId] = useState<number | null>(null);
  const [confirmDeleteCcId, setConfirmDeleteCcId] = useState<number | null>(null);
  const [savingCostCenter, setSavingCostCenter] = useState(false);
  const [savingSite, setSavingSite] = useState(false);
  const [savingEnterprise, setSavingEnterprise] = useState(false);
  const [savingDept, setSavingDept] = useState(false);
  const [importingBulk, setImportingBulk] = useState(false);
  const [ccForm, setCcForm] = useState({
    code: '',
    name: '',
    departmentId: '',
  });

  // Add & edit employee + extension form + bulk import
  const [empCode, setEmpCode] = useState('');
  const [empName, setEmpName] = useState('');
  const [empEmail, setEmpEmail] = useState('');
  const [empDeptId, setEmpDeptId] = useState('');
  const [empCostCenterId, setEmpCostCenterId] = useState('');
  const [empSiteId, setEmpSiteId] = useState('');
  const [empPbxId, setEmpPbxId] = useState('');
  const [empExtension, setEmpExtension] = useState('');
  const [bulkRowsText, setBulkRowsText] = useState('');
  const [showBulkImport, setShowBulkImport] = useState(false);

  const [editingEmployeeId, setEditingEmployeeId] = useState<number | null>(null);
  const [savingEmployee, setSavingEmployee] = useState(false);
  const [editEmpForm, setEditEmpForm] = useState({
    employeeCode: '',
    fullName: '',
    email: '',
    siteId: '',
    departmentId: '',
    costCenterId: '',
    pbxId: '',
    extensionNumber: '',
  });

  // Add & edit standalone extension & assignment state
  const [newExtPbxId, setNewExtPbxId] = useState('');
  const [newExtNumber, setNewExtNumber] = useState('');
  const [newExtLabel, setNewExtLabel] = useState('');
  const [newExtType, setNewExtType] = useState<'station' | 'hunt' | 'fax' | 'conference' | 'hotdesk'>('station');
  const [assignEmpSelection, setAssignEmpSelection] = useState<Record<number, string>>({});
  const [assigningExtId, setAssigningExtId] = useState<number | null>(null);

  const [editingExtensionId, setEditingExtensionId] = useState<number | null>(null);
  const [savingExtension, setSavingExtension] = useState(false);
  const [creatingEmployee, setCreatingEmployee] = useState(false);
  const [creatingExtension, setCreatingExtension] = useState(false);
  const [addingAreaCode, setAddingAreaCode] = useState(false);
  const [testingPbxId, setTestingPbxId] = useState<number | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [inlineUpdatingKey, setInlineUpdatingKey] = useState<string | null>(null);
  const [editExtForm, setEditExtForm] = useState({
    pbxId: '',
    extensionNumber: '',
    label: '',
    extensionType: 'station' as 'station' | 'hunt' | 'fax' | 'conference' | 'hotdesk',
    employeeId: '',
    effectiveFrom: '',
    applyToHistoricalUnassigned: true,
  });

  // Inline PBX configuration editor state (synced when selected controller changes)
  const [pbxForm, setPbxForm] = useState({
    name: '',
    siteName: '',
    ipAddress: '',
    smdrPort: '1752',
    systemId: '001',
    softwareVersion: '10.6',
    parserProfile: 'auto',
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
    parserProfile: 'auto',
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
  const [testHomeArea, setTestHomeArea] = useState('');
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

  // SIP Trunk Groups CRUD state
  const [showTrunkGroupForm, setShowTrunkGroupForm] = useState(false);
  const [editingTrunkGroupId, setEditingTrunkGroupId] = useState<number | null>(null);
  const [tgForm, setTgForm] = useState({
    pbxId: '',
    groupCode: '',
    name: '',
    trunkType: 'public' as 'public' | 'private',
    tariffPlanId: '',
    sipHost: '',
    pilotDid: '',
    channelCount: '30',
    transport: 'UDP' as 'UDP' | 'TCP' | 'TLS' | 'PRI',
    notes: '',
  });
  const [savingTrunkGroup, setSavingTrunkGroup] = useState(false);
  const [confirmDeleteTgId, setConfirmDeleteTgId] = useState<number | null>(null);

  // Individual Trunks / SMDR Channel Mapping CRUD state
  const [editingTrunkId, setEditingTrunkId] = useState<number | null>(null);
  const [trunkForm, setTrunkForm] = useState({
    pbxId: '',
    trunkGroupId: '',
    trunkIdentifier: '',
    description: '',
  });
  const [savingTrunk, setSavingTrunk] = useState(false);
  const [confirmDeleteTrunkId, setConfirmDeleteTrunkId] = useState<number | null>(null);
  const [reratingCalls, setReratingCalls] = useState(false);

  // Project & Account Codes CRUD state
  const [editingAccountCodeId, setEditingAccountCodeId] = useState<number | null>(null);
  const [acForm, setAcForm] = useState({
    code: '',
    description: '',
    costCenterId: '',
    billable: true,
  });
  const [savingAccountCode, setSavingAccountCode] = useState(false);
  const [confirmDeleteAcId, setConfirmDeleteAcId] = useState<number | null>(null);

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
    const seq = ++loadSeqRef.current;
    try {
      const [p, o, t] = await Promise.all([
        apiFetch<NonNullable<typeof pbxData>>('/api/v1/pbx'),
        apiFetch<OrgData>('/api/v1/organization'),
        apiFetch<{ plans: TariffPlanOption[] }>('/api/v1/tariffs'),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setPbxData(p);
      setOrgData(o);
      setTariffPlans(t.plans);
      setErrorMsg('');
      if (p.controllers.length > 0) {
        const resolvedId =
          (preferredPbxId && p.controllers.some((c) => c.id === preferredPbxId) ? preferredPbxId : null) ??
          (selectedPbxId && p.controllers.some((c) => c.id === selectedPbxId) ? selectedPbxId : null) ??
          p.controllers[0].id;
        setSelectedPbxId(resolvedId);
        const chosen = p.controllers.find((c) => c.id === resolvedId) ?? p.controllers[0];
        syncPbxFormFromController(chosen);
        setTestHomeArea((prev) => prev || chosen.home_area_code || '02');
        const maxSysNum = p.controllers.reduce((max, c) => {
          const n = Number.parseInt(c.system_id, 10);
          return Number.isFinite(n) && n > max ? n : max;
        }, 0);
        setNewSitePbxForm((prev) => ({
          ...prev,
          systemId: String(maxSysNum + 1).padStart(3, '0'),
          homeAreaCode: prev.homeAreaCode || o.sites[0]?.home_area_code || '02',
        }));
      }
      if (o.enterprise) {
        setEntName(o.enterprise.name);
        setEntCurrency(o.enterprise.currency);
        setEntTimezone(o.enterprise.timezone);
      }
      if (o.sites.length > 0 && (!empSiteId || !o.sites.some((s) => String(s.id) === empSiteId))) {
        setEmpSiteId(String(o.sites[0].id));
      }
      if (o.sites.length > 0 && (!deptSiteId || !o.sites.some((s) => String(s.id) === deptSiteId))) {
        setDeptSiteId(String(o.sites[0].id));
      }
      if (o.departments.length > 0 && (!empDeptId || !o.departments.some((d) => String(d.id) === empDeptId))) {
        setEmpDeptId(String(o.departments[0].id));
      } else if (o.departments.length === 0 && empDeptId) {
        setEmpDeptId('');
      }
      if (p.controllers.length > 0 && (!empPbxId || !p.controllers.some((c) => String(c.id) === empPbxId))) {
        setEmpPbxId(String(p.controllers[0].id));
      }
      if (p.controllers.length > 0 && (!newExtPbxId || !p.controllers.some((c) => String(c.id) === newExtPbxId))) {
        setNewExtPbxId(String(p.controllers[0].id));
      }
      if (p.controllers.length > 0 && (!tgForm.pbxId || !p.controllers.some((c) => String(c.id) === tgForm.pbxId))) {
        setTgForm((prev) => ({ ...prev, pbxId: String(p.controllers[0].id) }));
      }
      if (p.controllers.length > 0 && (!trunkForm.pbxId || !p.controllers.some((c) => String(c.id) === trunkForm.pbxId))) {
        const defaultPbxId = p.controllers[0].id;
        const firstTgForPbx = o.trunkGroups.find((tg) => tg.pbx_id === defaultPbxId);
        setTrunkForm((prev) => ({
          ...prev,
          pbxId: String(defaultPbxId),
          trunkGroupId:
            prev.trunkGroupId && o.trunkGroups.some((tg) => String(tg.id) === prev.trunkGroupId)
              ? prev.trunkGroupId
              : firstTgForPbx
                ? String(firstTgForPbx.id)
                : '',
        }));
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load topology and organization data');
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    loadAll();
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      if (copiedProbeTimerRef.current) clearTimeout(copiedProbeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (mode !== 'pbx') return;
    let cancelled = false;
    const activeController = pbxData?.controllers.find((c) => c.id === selectedPbxId) ?? pbxData?.controllers[0];
    const timer = setTimeout(() => {
      apiFetch<NonNullable<typeof testResult>>('/api/v1/classification/test', {
        method: 'POST',
        body: JSON.stringify({
          homeAreaCode: testHomeArea || activeController?.home_area_code || '02',
          trunkAccessCode: activeController?.trunk_access_code || '9',
          digitInputMode: testDigitMode,
          dialedNumber: testDialed,
        }),
      })
        .then((res) => {
          if (!cancelled) setTestResult(res);
        })
        .catch(() => {
          if (!cancelled) setTestResult(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, testHomeArea, testDigitMode, testDialed, pbxData, selectedPbxId]);

  async function handleSavePbxInline(pbx: PbxController) {
    if (savingPbx) return;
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
      if (!mountedRef.current) return;
      setNotice(`Saved settings for ${pbxForm.name.trim()} (${pbxForm.ipAddress.trim()}:${pbxForm.smdrPort}).`);
      onSitesChanged?.();
      await loadAll(pbx.id);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save PBX configuration.');
    } finally {
      if (mountedRef.current) setSavingPbx(false);
    }
  }

  async function handleCreateSiteWithPbx(e: FormEvent) {
    e.preventDefault();
    if (creatingSitePbx) return;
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
      if (!mountedRef.current) return;
      const createdSiteName = newSitePbxForm.siteName.trim();
      const createdPbxName = newSitePbxForm.pbxName.trim();
      setShowAddPbxSite(false);
      setNewSitePbxForm({
        siteName: '',
        siteCode: '',
        pbxName: '',
        ipAddress: '192.168.20.10',
        smdrPort: '1752',
        systemId: '002',
        softwareVersion: '10.6',
        parserProfile: 'auto',
        timezone: 'Asia/Manila',
        homeAreaCode: '02',
        trunkAccessCode: '9',
        digitInputMode: 'smdr',
      });
      setNotice(`Added site ${createdSiteName} and controller ${createdPbxName}.`);
      onSitesChanged?.();
      await loadAll(res.pbxId);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add site and PBX controller.');
    } finally {
      if (mountedRef.current) setCreatingSitePbx(false);
    }
  }

  async function handleDeletePbx(id: number, name: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`pbx:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/pbx/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmRemovePbxId(null);
      setNotice(`Removed PBX controller ${name}.`);
      setSelectedPbxId(null);
      await loadAll(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete PBX controller.');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  async function handleCreateSite(e: FormEvent) {
    e.preventDefault();
    if (savingSite) return;
    setErrorMsg('');
    setNotice('');
    setSavingSite(true);
    try {
      await apiFetch('/api/v1/organization/sites', {
        method: 'POST',
        body: JSON.stringify(siteForm),
      });
      if (!mountedRef.current) return;
      setShowAddSite(false);
      setNotice(`Added site ${siteForm.name} (${siteForm.siteCode.toUpperCase()} · Area ${siteForm.homeAreaCode}).`);
      setSiteForm({ name: '', siteCode: '', homeAreaCode: '02', timezone: 'Asia/Manila' });
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create site.');
    } finally {
      if (mountedRef.current) setSavingSite(false);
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
    if (editingSiteId === null || savingSite) return;
    setErrorMsg('');
    setNotice('');
    setSavingSite(true);
    try {
      const res = await apiFetch<{ ok: boolean; syncedControllers: number }>(
        `/api/v1/organization/sites/${editingSiteId}`,
        {
          method: 'PUT',
          body: JSON.stringify(editSiteForm),
        }
      );
      if (!mountedRef.current) return;
      setEditingSiteId(null);
      setNotice(
        `Updated site ${editSiteForm.name} (${editSiteForm.siteCode.toUpperCase()} · Area ${editSiteForm.homeAreaCode})${
          editSiteForm.syncControllers ? ` and synced ${res.syncedControllers} MiVB controller(s)` : ''
        }.`
      );
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update site.');
    } finally {
      if (mountedRef.current) setSavingSite(false);
    }
  }

  async function handleDeleteSite(id: number, name: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`site:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/sites/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      if (editingSiteId === id) setEditingSiteId(null);
      setNotice(`Removed site ${name}.`);
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete site.');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  async function handleSaveEnterprise(e: FormEvent) {
    e.preventDefault();
    if (savingEnterprise) return;
    setErrorMsg('');
    setNotice('');
    setSavingEnterprise(true);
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
      if (!mountedRef.current) return;
      onEnterpriseUpdated?.(res.enterprise.name);
      setNotice(`Saved enterprise profile for "${res.enterprise.name}".`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update enterprise profile.');
    } finally {
      if (mountedRef.current) setSavingEnterprise(false);
    }
  }

  function resetDepartmentForm() {
    setEditingDeptId(null);
    setDeptSiteId(orgData?.sites[0] ? String(orgData.sites[0].id) : '');
    setDeptName('');
    setDeptDivision('Operations');
    setDeptManager('');
    setDeptCostCenter('');
  }

  function startEditDepartment(d: OrgData['departments'][number]) {
    setEditingDeptId(d.id);
    setConfirmDeleteDeptId(null);
    setDeptSiteId(String(d.site_id || orgData?.sites[0]?.id || ''));
    setDeptName(d.name);
    setDeptDivision(d.division);
    setDeptManager(d.manager_name ?? '');
    setDeptCostCenter(d.cost_center_code ?? '');
  }

  async function handleSaveDepartment(e: FormEvent) {
    e.preventDefault();
    if (savingDept) return;
    setErrorMsg('');
    setNotice('');
    setSavingDept(true);
    try {
      const payload = {
        siteId: Number(deptSiteId),
        name: deptName.trim(),
        division: deptDivision.trim(),
        managerName: deptManager.trim(),
        costCenterCode: deptCostCenter.trim(),
      };
      if (editingDeptId) {
        await apiFetch(`/api/v1/organization/departments/${editingDeptId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(`Updated department "${payload.name}".`);
      } else {
        await apiFetch('/api/v1/organization/departments', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(`Added department "${payload.name}".`);
      }
      if (!mountedRef.current) return;
      resetDepartmentForm();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save department.');
    } finally {
      if (mountedRef.current) setSavingDept(false);
    }
  }

  async function handleDeleteDepartment(id: number, name: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`dept:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/departments/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmDeleteDeptId(null);
      if (editingDeptId === id) resetDepartmentForm();
      setNotice(`Removed department "${name}".`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete department.');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  function resetCostCenterForm() {
    setEditingCostCenterId(null);
    setCcForm({ code: '', name: '', departmentId: '' });
  }

  function startEditCostCenter(cc: NonNullable<OrgData['costCenters']>[number]) {
    setEditingCostCenterId(cc.id);
    setConfirmDeleteCcId(null);
    setCcForm({
      code: cc.code,
      name: cc.name,
      departmentId: cc.department_id ? String(cc.department_id) : '',
    });
  }

  async function handleSaveCostCenter(e: FormEvent) {
    e.preventDefault();
    if (savingCostCenter) return;
    setErrorMsg('');
    setNotice('');
    setSavingCostCenter(true);
    try {
      const payload = {
        code: ccForm.code.trim().toUpperCase(),
        name: ccForm.name.trim(),
        departmentId: ccForm.departmentId ? Number(ccForm.departmentId) : null,
      };
      if (editingCostCenterId) {
        await apiFetch(`/api/v1/organization/cost-centers/${editingCostCenterId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(`Updated cost center ${payload.code} (${payload.name}).`);
      } else {
        await apiFetch('/api/v1/organization/cost-centers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(`Added cost center ${payload.code} (${payload.name}).`);
      }
      if (!mountedRef.current) return;
      resetCostCenterForm();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save cost center.');
    } finally {
      if (mountedRef.current) setSavingCostCenter(false);
    }
  }

  async function handleDeleteCostCenter(id: number, code: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`cc:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/cost-centers/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmDeleteCcId(null);
      if (editingCostCenterId === id) resetCostCenterForm();
      setNotice(`Removed cost center ${code}.`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete cost center.');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  function startEditEmployee(e: OrgData['employees'][number]) {
    setErrorMsg('');
    setNotice('');
    setEditingEmployeeId(e.id);
    setEditEmpForm({
      employeeCode: e.employee_code,
      fullName: e.full_name,
      email: e.email ?? '',
      siteId: e.site_id ? String(e.site_id) : orgData?.sites[0] ? String(orgData.sites[0].id) : '',
      departmentId: e.department_id ? String(e.department_id) : '',
      costCenterId: e.cost_center_id ? String(e.cost_center_id) : '',
      pbxId:
        e.primary_pbx_id
          ? String(e.primary_pbx_id)
          : pbxData?.controllers[0]
            ? String(pbxData.controllers[0].id)
            : '',
      extensionNumber: e.primary_extension_number ?? '',
    });
  }

  function resetEditEmployee() {
    setEditingEmployeeId(null);
  }

  async function handleSaveEmployeeEdit(ev: FormEvent) {
    ev.preventDefault();
    if (editingEmployeeId === null || savingEmployee) return;
    setErrorMsg('');
    setNotice('');
    setSavingEmployee(true);
    try {
      const res = await apiFetch<{ ok: boolean; resolvedCallCount?: number }>(
        `/api/v1/organization/employees/${editingEmployeeId}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            employeeCode: editEmpForm.employeeCode.trim(),
            fullName: editEmpForm.fullName.trim(),
            email: editEmpForm.email.trim(),
            siteId: Number(editEmpForm.siteId),
            departmentId: editEmpForm.departmentId ? Number(editEmpForm.departmentId) : null,
            costCenterId: editEmpForm.costCenterId ? Number(editEmpForm.costCenterId) : null,
            pbxId: editEmpForm.pbxId ? Number(editEmpForm.pbxId) : null,
            extensionNumber: editEmpForm.extensionNumber.trim(),
          }),
        }
      );
      if (!mountedRef.current) return;
      setEditingEmployeeId(null);
      setNotice(
        `Updated employee ${editEmpForm.fullName.trim()} (${editEmpForm.employeeCode.trim()})${
          (res.resolvedCallCount ?? 0) > 0 ? ` · resolved ${res.resolvedCallCount} call(s)` : ''
        }.`
      );
      onSitesChanged?.();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update employee.');
    } finally {
      if (mountedRef.current) setSavingEmployee(false);
    }
  }

  async function handleCreateEmployee(e: FormEvent) {
    e.preventDefault();
    if (creatingEmployee) return;
    setErrorMsg('');
    setNotice('');
    setCreatingEmployee(true);
    try {
      await apiFetch('/api/v1/organization/employees', {
        method: 'POST',
        body: JSON.stringify({
          employeeCode: empCode,
          fullName: empName,
          email: empEmail,
          departmentId: empDeptId ? Number(empDeptId) : null,
          costCenterId: empCostCenterId ? Number(empCostCenterId) : null,
          siteId: Number(empSiteId),
          pbxId: empPbxId && empExtension.trim() ? Number(empPbxId) : undefined,
          extensionNumber: empExtension.trim() || undefined,
        }),
      });
      if (!mountedRef.current) return;
      setEmpCode('');
      setEmpName('');
      setEmpEmail('');
      setEmpCostCenterId('');
      setEmpExtension('');
      setNotice('Employee and extension assignment saved.');
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create employee.');
    } finally {
      if (mountedRef.current) setCreatingEmployee(false);
    }
  }

  async function handleBulkImport(e: FormEvent) {
    e.preventDefault();
    if (importingBulk) return;
    setErrorMsg('');
    setNotice('');
    setImportingBulk(true);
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
      if (!mountedRef.current) return;
      setNotice(
        `Bulk import finished: ${res.imported} imported, ${res.skipped} skipped.${
          res.errors.length > 0 ? ` First note: ${res.errors[0]}` : ''
        }`
      );
      if (res.imported > 0) setBulkRowsText('');
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Bulk employee import failed.');
    } finally {
      if (mountedRef.current) setImportingBulk(false);
    }
  }

  function startEditExtension(ext: OrgData['extensions'][number]) {
    setErrorMsg('');
    setNotice('');
    setEditingExtensionId(ext.id);
    setEditExtForm({
      pbxId: String(ext.pbx_id),
      extensionNumber: ext.extension_number,
      label: ext.label ?? ext.extension_number,
      extensionType: (ext.extension_type as typeof editExtForm.extensionType) || 'station',
      employeeId: ext.assigned_employee_id ? String(ext.assigned_employee_id) : '',
      effectiveFrom: '',
      applyToHistoricalUnassigned: true,
    });
  }

  function resetEditExtension() {
    setEditingExtensionId(null);
  }

  async function handleSaveExtensionEdit(ev: FormEvent) {
    ev.preventDefault();
    if (editingExtensionId === null || savingExtension) return;
    setErrorMsg('');
    setNotice('');
    setSavingExtension(true);
    try {
      const payload: Record<string, unknown> = {
        pbxId: Number(editExtForm.pbxId),
        extensionNumber: editExtForm.extensionNumber.trim(),
        label: editExtForm.label.trim(),
        extensionType: editExtForm.extensionType,
        employeeId: editExtForm.employeeId ? Number(editExtForm.employeeId) : null,
        applyToHistoricalUnassigned: editExtForm.applyToHistoricalUnassigned,
      };
      if (editExtForm.effectiveFrom.trim()) {
        payload.effectiveFrom = editExtForm.effectiveFrom.trim();
      }
      const res = await apiFetch<{ ok: boolean; resolvedCallCount?: number }>(
        `/api/v1/organization/extensions/${editingExtensionId}`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        }
      );
      if (!mountedRef.current) return;
      setEditingExtensionId(null);
      setNotice(
        `Updated extension ${editExtForm.extensionNumber.trim()}${
          (res.resolvedCallCount ?? 0) > 0 ? ` · resolved ${res.resolvedCallCount} historical call(s)` : ''
        }.`
      );
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update extension.');
    } finally {
      if (mountedRef.current) setSavingExtension(false);
    }
  }

  async function handleCreateExtension(e: FormEvent) {
    e.preventDefault();
    if (creatingExtension) return;
    setErrorMsg('');
    setNotice('');
    setCreatingExtension(true);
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
      if (!mountedRef.current) return;
      const createdExtNumber = newExtNumber;
      setNewExtNumber('');
      setNewExtLabel('');
      setNotice(`Added extension ${createdExtNumber}.`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create extension.');
    } finally {
      if (mountedRef.current) setCreatingExtension(false);
    }
  }

  async function handleAssignExtension(extId: number, extNumber: string, employeeIdValue: string) {
    if (!employeeIdValue || assigningExtId !== null) return;
    setErrorMsg('');
    setNotice('');
    setAssigningExtId(extId);
    try {
      const res = await apiFetch<{ resolvedCallCount?: number }>(`/api/v1/organization/extensions/${extId}/assign`, {
        method: 'POST',
        body: JSON.stringify({ employeeId: Number(employeeIdValue) }),
      });
      if (!mountedRef.current) return;
      setAssignEmpSelection((prev) => {
        const next = { ...prev };
        delete next[extId];
        return next;
      });
      setNotice(
        `Assigned extension ${extNumber} and preserved prior history.${
          (res.resolvedCallCount ?? 0) > 0 ? ` Resolved ${res.resolvedCallCount} unassigned call(s).` : ''
        }`
      );
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign extension.');
    } finally {
      if (mountedRef.current) setAssigningExtId(null);
    }
  }

  async function handleUnassignExtension(id: number, extNumber: string) {
    if (assigningExtId !== null) return;
    setErrorMsg('');
    setNotice('');
    setAssigningExtId(id);
    try {
      await apiFetch(`/api/v1/organization/extensions/${id}/unassign`, { method: 'POST' });
      if (!mountedRef.current) return;
      setNotice(`Unassigned active holder from extension ${extNumber} and archived assignment history.`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to unassign extension.');
    } finally {
      if (mountedRef.current) setAssigningExtId(null);
    }
  }

  async function handleTestConnectivity(id: number, name: string) {
    if (testingPbxId !== null) return;
    setTestingPbxId(id);
    setErrorMsg('');
    setNotice(`Testing TCP SMDR connection to ${name}...`);
    try {
      const res = await apiFetch<{ reachable: boolean; latencyMs: number; message: string }>(`/api/v1/pbx/${id}/test`, {
        method: 'POST',
      });
      if (!mountedRef.current) return;
      setLastTest({ pbxId: id, ...res, checkedAt: new Date().toISOString() });
      if (res.reachable) {
        setErrorMsg('');
        setNotice(`${name}: ${res.message} (${res.latencyMs}ms)`);
      } else {
        setNotice('');
        setErrorMsg(`${name}: ${res.message} (${res.latencyMs}ms)`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setNotice('');
      setErrorMsg(err instanceof Error ? err.message : `Connectivity test failed for ${name}`);
    } finally {
      if (mountedRef.current) setTestingPbxId(null);
    }
  }

  async function handleAssignControllerTariffPlan(pbxId: number, tariffPlanId: number | null) {
    if (inlineUpdatingKey !== null) return;
    setInlineUpdatingKey(`pbx-plan:${pbxId}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/pbx/${pbxId}/tariff-plan`, {
        method: 'PUT',
        body: JSON.stringify({ tariffPlanId }),
      });
      if (!mountedRef.current) return;
      setNotice('Updated default tariff plan for PBX controller.');
      await loadAll(pbxId);
    } catch (err) {
      if (!mountedRef.current) return;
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
    } finally {
      if (mountedRef.current) setInlineUpdatingKey(null);
    }
  }

  async function handleAssignTrunkPlan(trunkGroupId: number, tariffPlanId: number | null) {
    if (inlineUpdatingKey !== null) return;
    setInlineUpdatingKey(`tg-plan:${trunkGroupId}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/trunk-groups/${trunkGroupId}/tariff-plan`, {
        method: 'PUT',
        body: JSON.stringify({ tariffPlanId }),
      });
      if (!mountedRef.current) return;
      setNotice('Updated tariff plan assignment for trunk group.');
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign trunk group tariff plan');
    } finally {
      if (mountedRef.current) setInlineUpdatingKey(null);
    }
  }

  function resetTrunkGroupForm() {
    setEditingTrunkGroupId(null);
    setShowTrunkGroupForm(false);
    setTgForm({
      pbxId: pbxData?.controllers[0] ? String(pbxData.controllers[0].id) : '',
      groupCode: '',
      name: '',
      trunkType: 'public',
      tariffPlanId: '',
      sipHost: '',
      pilotDid: '',
      channelCount: '30',
      transport: 'UDP',
      notes: '',
    });
  }

  function startEditTrunkGroup(tg: OrgData['trunkGroups'][number]) {
    setEditingTrunkGroupId(tg.id);
    setShowTrunkGroupForm(true);
    setConfirmDeleteTgId(null);
    setTgForm({
      pbxId: String(tg.pbx_id),
      groupCode: tg.group_code,
      name: tg.name,
      trunkType: tg.trunk_type === 'private' ? 'private' : 'public',
      tariffPlanId: tg.tariff_plan_id ? String(tg.tariff_plan_id) : '',
      sipHost: tg.sip_host ?? '',
      pilotDid: tg.pilot_did ?? '',
      channelCount: String(tg.channel_count ?? 30),
      transport: (tg.transport as 'UDP' | 'TCP' | 'TLS' | 'PRI') || 'UDP',
      notes: tg.notes ?? '',
    });
  }

  async function handleSaveTrunkGroup(e: FormEvent) {
    e.preventDefault();
    if (savingTrunkGroup) return;
    setErrorMsg('');
    setNotice('');
    setSavingTrunkGroup(true);
    try {
      const payload = {
        pbxId: Number(tgForm.pbxId),
        groupCode: tgForm.groupCode.trim().toUpperCase(),
        name: tgForm.name.trim(),
        trunkType: tgForm.trunkType,
        tariffPlanId: tgForm.trunkType === 'private' || !tgForm.tariffPlanId ? null : Number(tgForm.tariffPlanId),
        sipHost: tgForm.sipHost.trim(),
        pilotDid: tgForm.pilotDid.trim(),
        channelCount: Math.max(0, Number(tgForm.channelCount) || 0),
        transport: tgForm.transport,
        notes: tgForm.notes.trim(),
      };
      if (editingTrunkGroupId) {
        await apiFetch(`/api/v1/organization/trunk-groups/${editingTrunkGroupId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(`Updated SIP trunk group ${payload.groupCode} (${payload.name}).`);
      } else {
        await apiFetch('/api/v1/organization/trunk-groups', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(`Added SIP trunk group ${payload.groupCode} (${payload.name}).`);
      }
      if (!mountedRef.current) return;
      resetTrunkGroupForm();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save trunk group configuration');
    } finally {
      if (mountedRef.current) setSavingTrunkGroup(false);
    }
  }

  async function handleDeleteTrunkGroup(id: number, label: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`tg:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/trunk-groups/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmDeleteTgId(null);
      if (editingTrunkGroupId === id) resetTrunkGroupForm();
      setNotice(`Removed trunk group ${label}. Mapped trunk channels and historical calls were unlinked safely.`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete trunk group');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  function resetTrunkForm() {
    const defaultPbxId = pbxData?.controllers[0] ? String(pbxData.controllers[0].id) : '';
    const firstTg = orgData?.trunkGroups.find((tg) => String(tg.pbx_id) === defaultPbxId);
    setEditingTrunkId(null);
    setTrunkForm({
      pbxId: defaultPbxId,
      trunkGroupId: firstTg ? String(firstTg.id) : '',
      trunkIdentifier: '',
      description: '',
    });
  }

  function startEditTrunk(t: NonNullable<OrgData['trunks']>[number]) {
    setEditingTrunkId(t.id);
    setConfirmDeleteTrunkId(null);
    setTrunkForm({
      pbxId: String(t.pbx_id),
      trunkGroupId: t.trunk_group_id ? String(t.trunk_group_id) : '',
      trunkIdentifier: t.trunk_identifier,
      description: t.description ?? '',
    });
  }

  function prefillUnmappedTrunk(u: NonNullable<OrgData['unmappedTrunks']>[number]) {
    const firstTg = orgData?.trunkGroups.find((tg) => tg.pbx_id === u.pbx_id);
    setEditingTrunkId(null);
    setTrunkForm({
      pbxId: String(u.pbx_id),
      trunkGroupId: firstTg ? String(firstTg.id) : '',
      trunkIdentifier: u.trunk_identifier,
      description: `SIP Trunk ${u.trunk_identifier}`,
    });
  }

  async function handleSaveTrunk(e: FormEvent) {
    e.preventDefault();
    if (savingTrunk) return;
    setErrorMsg('');
    setNotice('');
    setSavingTrunk(true);
    try {
      const payload = {
        pbxId: Number(trunkForm.pbxId),
        trunkGroupId: trunkForm.trunkGroupId ? Number(trunkForm.trunkGroupId) : null,
        trunkIdentifier: trunkForm.trunkIdentifier.trim().toUpperCase(),
        description: trunkForm.description.trim(),
      };
      if (editingTrunkId) {
        const res = await apiFetch<{ syncedCalls: number }>(`/api/v1/organization/trunks/${editingTrunkId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(
          `Updated SMDR trunk ${payload.trunkIdentifier}${res.syncedCalls > 0 ? ` (${res.syncedCalls} open call(s) synced)` : ''}.`
        );
      } else {
        const res = await apiFetch<{ syncedCalls: number }>('/api/v1/organization/trunks', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(
          `Mapped SMDR trunk ${payload.trunkIdentifier}${res.syncedCalls > 0 ? ` (${res.syncedCalls} open call(s) linked)` : ''}.`
        );
      }
      if (!mountedRef.current) return;
      resetTrunkForm();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save trunk channel mapping');
    } finally {
      if (mountedRef.current) setSavingTrunk(false);
    }
  }

  async function handleDeleteTrunk(id: number, identifier: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`trunk:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/trunks/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmDeleteTrunkId(null);
      if (editingTrunkId === id) resetTrunkForm();
      setNotice(`Removed SMDR trunk mapping ${identifier}.`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete trunk mapping');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  async function handleRerateOpenCallsForTrunks() {
    if (reratingCalls) return;
    setErrorMsg('');
    setNotice('');
    setReratingCalls(true);
    try {
      const res = await apiFetch<{ rerated: number }>('/api/v1/rating/rerate', {
        method: 'POST',
        body: JSON.stringify({ scope: 'all_open' }),
      });
      if (!mountedRef.current) return;
      setNotice(`Synced trunk group assignments and re-rated ${res.rerated} open-period call record(s).`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to re-rate open calls');
    } finally {
      if (mountedRef.current) setReratingCalls(false);
    }
  }

  async function handleQuickAssignTrunkGroup(
    t: NonNullable<OrgData['trunks']>[number],
    trunkGroupIdValue: string
  ) {
    if (inlineUpdatingKey !== null) return;
    setInlineUpdatingKey(`trunk-tg:${t.id}`);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ syncedCalls: number }>(`/api/v1/organization/trunks/${t.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          pbxId: t.pbx_id,
          trunkGroupId: trunkGroupIdValue ? Number(trunkGroupIdValue) : null,
          trunkIdentifier: t.trunk_identifier,
          description: t.description ?? '',
        }),
      });
      if (!mountedRef.current) return;
      setNotice(
        `Assigned SMDR trunk ${t.trunk_identifier}${res.syncedCalls > 0 ? ` (${res.syncedCalls} open call(s) synced)` : ''}.`
      );
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign trunk group');
    } finally {
      if (mountedRef.current) setInlineUpdatingKey(null);
    }
  }

  function resetAccountCodeForm() {
    setEditingAccountCodeId(null);
    setAcForm({
      code: '',
      description: '',
      costCenterId: '',
      billable: true,
    });
  }

  function startEditAccountCode(ac: NonNullable<OrgData['accountCodes']>[number]) {
    setEditingAccountCodeId(ac.id);
    setConfirmDeleteAcId(null);
    setAcForm({
      code: ac.code,
      description: ac.description,
      costCenterId: ac.cost_center_id ? String(ac.cost_center_id) : '',
      billable: Boolean(ac.billable),
    });
  }

  function prefillUnmappedAccountCode(u: NonNullable<OrgData['unmappedAccountCodes']>[number]) {
    const firstCc = orgData?.costCenters?.[0];
    setEditingAccountCodeId(null);
    setAcForm({
      code: u.code,
      description: `Account ${u.code}`,
      costCenterId: firstCc ? String(firstCc.id) : '',
      billable: true,
    });
  }

  async function handleQuickAssignAccountCodeCostCenter(
    ac: NonNullable<OrgData['accountCodes']>[number],
    costCenterIdValue: string
  ) {
    if (inlineUpdatingKey !== null) return;
    setInlineUpdatingKey(`ac-cc:${ac.id}`);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ syncedCalls?: number }>(`/api/v1/organization/account-codes/${ac.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          code: ac.code,
          description: ac.description,
          costCenterId: costCenterIdValue ? Number(costCenterIdValue) : null,
          billable: Boolean(ac.billable),
        }),
      });
      if (!mountedRef.current) return;
      setNotice(
        `Updated cost center for account code ${ac.code}${
          (res.syncedCalls ?? 0) > 0 ? ` (${res.syncedCalls} open call(s) synced)` : ''
        }.`
      );
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign cost center to account code');
    } finally {
      if (mountedRef.current) setInlineUpdatingKey(null);
    }
  }

  async function handleSaveAccountCode(e: FormEvent) {
    e.preventDefault();
    if (savingAccountCode) return;
    setErrorMsg('');
    setNotice('');
    setSavingAccountCode(true);
    try {
      const payload = {
        code: acForm.code.trim(),
        description: acForm.description.trim(),
        costCenterId: acForm.costCenterId ? Number(acForm.costCenterId) : null,
        billable: acForm.billable,
      };
      if (editingAccountCodeId) {
        const res = await apiFetch<{ syncedCalls?: number }>(`/api/v1/organization/account-codes/${editingAccountCodeId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        if (!mountedRef.current) return;
        setNotice(
          `Updated account code ${payload.code} (${payload.description})${
            (res.syncedCalls ?? 0) > 0 ? ` · synced ${res.syncedCalls} open call(s)` : ''
          }.`
        );
      } else {
        const res = await apiFetch<{ syncedCalls?: number }>('/api/v1/organization/account-codes', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (!mountedRef.current) return;
        setNotice(
          `Configured account code ${payload.code} (${payload.description})${
            (res.syncedCalls ?? 0) > 0 ? ` · synced ${res.syncedCalls} open call(s)` : ''
          }.`
        );
      }
      resetAccountCodeForm();
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save account code');
    } finally {
      if (mountedRef.current) setSavingAccountCode(false);
    }
  }

  async function handleDeleteAccountCode(id: number, code: string) {
    if (deletingKey !== null) return;
    setDeletingKey(`ac:${id}`);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/organization/account-codes/${id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmDeleteAcId(null);
      if (editingAccountCodeId === id) resetAccountCodeForm();
      setNotice(`Removed account code ${code}. Historical call records retain their dialed code text.`);
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete account code');
    } finally {
      if (mountedRef.current) setDeletingKey(null);
    }
  }

  async function handleAddAreaCode(e: FormEvent) {
    e.preventDefault();
    if (addingAreaCode) return;
    setErrorMsg('');
    setNotice('');
    setAddingAreaCode(true);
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
      if (!mountedRef.current) return;
      setNewAreaCode('');
      setNewAreaName('');
      setNotice('Area code added to Philippine numbering directory.');
      await loadAll();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add area code');
    } finally {
      if (mountedRef.current) setAddingAreaCode(false);
    }
  }

  if ((!pbxData || !orgData) && errorMsg) {
    return (
      <div
        role="alert"
        className="glass-panel rounded-[18px] p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4"
      >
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
    { code: 'auto', name: 'Auto-Detect (90–207 chars)', recordLength: 0 },
    { code: 'level2_207', name: 'Extended Reporting Level 2 (207 chars)', recordLength: 207 },
    { code: 'level1_169', name: 'Extended Reporting Level 1 (169 chars)', recordLength: 169 },
    { code: 'standard_90', name: 'Standard SMDR (90 chars)', recordLength: 90 },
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
            aria-label="New site name"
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
            aria-label="New site code"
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
            aria-label="New site home area code"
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
            aria-label="New site timezone"
            required
            value={siteForm.timezone}
            onChange={(e) => setSiteForm({ ...siteForm, timezone: e.target.value })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
          />
        </div>
      </div>
      <div className="flex justify-end">
        <button
          type="submit"
          disabled={savingSite}
          className="glass-btn-primary px-4 py-1.5 text-xs font-semibold rounded-[11px] disabled:opacity-60"
        >
          {savingSite ? 'Saving...' : 'Save Site'}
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
            aria-label="Edit site name"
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
            aria-label="Edit site code"
            required
            value={editSiteForm.siteCode}
            onChange={(e) => setEditSiteForm({ ...editSiteForm, siteCode: e.target.value.toUpperCase() })}
            className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
          />
        </div>
        <div>
          <label className="block text-slate-600 dark:text-slate-400 mb-1">Home Area Code (PH NTC)</label>
          <select
            aria-label="Edit site home area code"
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
            aria-label="Edit site timezone"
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
        <button
          type="submit"
          disabled={savingSite}
          className="glass-btn-primary px-4 py-1.5 text-xs font-semibold rounded-[11px] disabled:opacity-60"
        >
          {savingSite ? 'Saving...' : 'Save Site Location'}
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
        <Notice variant="success" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      )}

      {errorMsg && (
        <Notice variant="error" onDismiss={() => setErrorMsg('')}>
          {errorMsg}
        </Notice>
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
                        {selectedPbx.last_detected_profile && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">detected {selectedPbx.last_detected_profile}</span>
                          </>
                        )}
                      </div>
                    </div>

                    {canManageInfra && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={testingPbxId !== null}
                          onClick={() => void handleTestConnectivity(selectedPbx.id, selectedPbx.name)}
                          className="glass-btn-secondary px-3.5 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap disabled:opacity-50"
                        >
                          {testingPbxId === selectedPbx.id ? 'Testing...' : 'Test connection'}
                        </button>
                        <button
                          type="button"
                          disabled={savingPbx}
                          onClick={() => void handleSavePbxInline(selectedPbx)}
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
                            aria-label={`Enable SMDR collection for ${selectedPbx.name}`}
                            disabled={!canManageInfra}
                            onClick={() =>
                              setPbxForm((prev) => ({ ...prev, collectionEnabled: !prev.collectionEnabled }))
                            }
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 ${
                              pbxForm.collectionEnabled
                                ? 'bg-[var(--accent-primary)]'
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
                            aria-live="polite"
                            onClick={() => {
                              const probeCmd = `nc -vz ${selectedPbx.ip_address} ${selectedPbx.smdr_port}`;
                              const scheduleReset = () => {
                                if (copiedProbeTimerRef.current) clearTimeout(copiedProbeTimerRef.current);
                                copiedProbeTimerRef.current = setTimeout(() => {
                                  if (!mountedRef.current) return;
                                  setCopiedProbe(false);
                                  setCopiedProbeFailed(false);
                                }, 1800);
                              };
                              if (!navigator.clipboard?.writeText) {
                                setCopiedProbe(false);
                                setCopiedProbeFailed(true);
                                scheduleReset();
                                return;
                              }
                              navigator.clipboard
                                .writeText(probeCmd)
                                .then(() => {
                                  if (!mountedRef.current) return;
                                  setCopiedProbeFailed(false);
                                  setCopiedProbe(true);
                                  scheduleReset();
                                })
                                .catch(() => {
                                  if (!mountedRef.current) return;
                                  setCopiedProbe(false);
                                  setCopiedProbeFailed(true);
                                  scheduleReset();
                                });
                            }}
                            className="glass-btn-secondary px-2 py-1 rounded-[8px] inline-flex items-center gap-1"
                          >
                            {copiedProbe ? (
                              <Check className="w-3 h-3 text-emerald-600" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>{copiedProbe ? 'Copied' : copiedProbeFailed ? 'Copy failed' : 'Copy'}</span>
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
                                disabled={deletingKey !== null}
                                onClick={() => void handleDeletePbx(selectedPbx.id, selectedPbx.name)}
                                className="glass-btn-primary px-3 py-1 rounded-[9px] font-semibold disabled:opacity-50"
                              >
                                {deletingKey === `pbx:${selectedPbx.id}` ? 'Removing...' : 'Remove'}
                              </button>
                              <button
                                type="button"
                                disabled={deletingKey === `pbx:${selectedPbx.id}`}
                                onClick={() => setConfirmRemovePbxId(null)}
                                className="glass-btn-secondary px-3 py-1 rounded-[9px] disabled:opacity-50"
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

                    <div
                      className="p-5 overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                      tabIndex={0}
                      role="region"
                      aria-label="SMDR hourly coverage heatmap"
                    >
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
              <div
                className="max-h-80 overflow-y-auto divide-y divide-[var(--glass-line)] text-xs flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                tabIndex={0}
                role="region"
                aria-label="Recommended MiVoice Business SMDR options"
              >
                {pbxData.recommendedOptions.map((o) => (
                  <div key={o.option} className="px-4 py-2.5 flex items-start justify-between gap-4">
                    <div>
                      <div className="font-medium text-slate-900 dark:text-slate-100">{o.option}</div>
                      <div className="text-slate-600 dark:text-slate-400 mt-0.5">{o.rationale}</div>
                    </div>
                    <span className="font-mono font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] shrink-0">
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
              <div
                className="max-h-80 overflow-y-auto divide-y divide-[var(--glass-line)] text-xs flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                tabIndex={0}
                role="region"
                aria-label="Collector connection history"
              >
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
          <div
            className="glass-seg overflow-x-auto flex-nowrap max-w-full"
            role="tablist"
            aria-label="Organization workspace tabs"
            onKeyDown={(e) =>
              handleTabListKeyDown(
                e,
                ['structure', 'employees', 'extensions', 'numbering', 'trunks'] as const,
                orgTab,
                setOrgTab
              )
            }
          >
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
                tabIndex={orgTab === id ? 0 : -1}
                onClick={() => setOrgTab(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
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
                    <button
                      type="submit"
                      disabled={savingEnterprise}
                      className="glass-btn-primary px-3.5 py-1.5 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-60"
                    >
                      {savingEnterprise ? 'Saving...' : 'Save Company Profile'}
                    </button>
                  )}
                </div>
                <fieldset disabled={!canManageInfra || savingEnterprise} className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs min-w-0 border-0 p-0 m-0 disabled:opacity-75">
                  <div className="sm:col-span-2">
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Company Name</label>
                    <input
                      type="text"
                      aria-label="Company name"
                      required
                      value={entName}
                      onChange={(e) => setEntName(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] disabled:opacity-70"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Currency</label>
                    <input
                      type="text"
                      aria-label="Enterprise currency"
                      required
                      maxLength={6}
                      value={entCurrency}
                      onChange={(e) => setEntCurrency(e.target.value.toUpperCase())}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono uppercase disabled:opacity-70"
                    />
                  </div>
                  <div>
                    <label className="block text-slate-600 dark:text-slate-400 mb-1">Timezone</label>
                    <input
                      type="text"
                      aria-label="Enterprise timezone"
                      required
                      value={entTimezone}
                      onChange={(e) => setEntTimezone(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono disabled:opacity-70"
                    />
                  </div>
                </fieldset>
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
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Enterprise sites table"
                    className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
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
                                  className="text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 px-1.5 sm:px-0 mr-2 sm:mr-3"
                                >
                                  Edit
                                </button>
                                {orgData.sites.length > 1 && (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteSite({ id: site.id, name: site.name })}
                                    className="text-red-600 dark:text-red-400 hover:underline inline-flex items-center justify-center min-w-[32px] min-h-[32px] sm:min-w-0 sm:min-h-0 px-1.5 sm:px-0"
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
                    <h2 className="text-sm font-semibold">Departments ({orgData.departments.length})</h2>
                  </div>
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Departments table"
                    className="overflow-x-auto flex-1 max-h-64 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Department</th>
                          <th className="text-left px-4 py-2 font-medium">Division</th>
                          <th className="text-left px-4 py-2 font-medium">Cost Center</th>
                          <th className="text-left px-4 py-2 font-medium">Site</th>
                          {canManageInfra && <th className="text-right px-4 py-2 font-medium">Actions</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {orgData.departments.length === 0 ? (
                          <tr>
                            <td colSpan={canManageInfra ? 5 : 4} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                              No departments configured yet. Add a department below to begin chargeback grouping.
                            </td>
                          </tr>
                        ) : (
                          orgData.departments.map((d) => (
                            <tr key={d.id} className="hover:bg-[var(--glass-hover)]">
                              <td className="px-4 py-2 font-medium">{d.name}</td>
                              <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{d.division}</td>
                              <td className="px-4 py-2 font-mono">{d.cost_center_code || '—'}</td>
                              <td className="px-4 py-2">{d.site_name || '—'}</td>
                              {canManageInfra && (
                                <td className="px-4 py-2 text-right whitespace-nowrap">
                                  {confirmDeleteDeptId === d.id ? (
                                    <span className="inline-flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        disabled={deletingKey !== null}
                                        onClick={() => void handleDeleteDepartment(d.id, d.name)}
                                        className="px-2 py-0.5 rounded-[9px] bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                                      >
                                        {deletingKey === `dept:${d.id}` ? 'Removing...' : 'Confirm'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deletingKey === `dept:${d.id}`}
                                        onClick={() => setConfirmDeleteDeptId(null)}
                                        className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
                                      >
                                        Cancel
                                      </button>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        title="Edit Department"
                                        onClick={() => startEditDepartment(d)}
                                        className="glass-btn-secondary p-1 rounded-[8px] text-slate-700 dark:text-slate-200"
                                      >
                                        <Pencil className="w-3 h-3" />
                                      </button>
                                      <button
                                        type="button"
                                        title="Delete Department"
                                        onClick={() => setConfirmDeleteDeptId(d.id)}
                                        className="glass-btn-secondary p-1 rounded-[8px] text-red-600 dark:text-red-400"
                                      >
                                        <Trash2 className="w-3 h-3" />
                                      </button>
                                    </span>
                                  )}
                                </td>
                              )}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                  {canManageInfra && (
                    <form onSubmit={handleSaveDepartment} className="p-3 border-t border-[var(--glass-line)] glass-subsurface space-y-2 text-xs">
                      {editingDeptId && (
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            Editing Department: {deptName}
                          </span>
                          <button
                            type="button"
                            onClick={resetDepartmentForm}
                            className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                          >
                            Cancel Edit
                          </button>
                        </div>
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                        <select
                          aria-label="Department site"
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
                          aria-label="Department name"
                          required
                          placeholder="Dept Name"
                          value={deptName}
                          onChange={(e) => setDeptName(e.target.value)}
                          className="glass-input px-2 py-1.5 rounded-[11px]"
                        />
                        <input
                          type="text"
                          aria-label="Department division"
                          required
                          placeholder="Division"
                          value={deptDivision}
                          onChange={(e) => setDeptDivision(e.target.value)}
                          className="glass-input px-2 py-1.5 rounded-[11px]"
                        />
                        <input
                          type="text"
                          aria-label="Department cost center code"
                          placeholder="Cost Center (CC-10)"
                          value={deptCostCenter}
                          onChange={(e) => setDeptCostCenter(e.target.value.toUpperCase())}
                          className="glass-input px-2 py-1.5 rounded-[11px] font-mono uppercase"
                        />
                        <button
                          type="submit"
                          disabled={savingDept}
                          className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                        >
                          {savingDept ? 'Saving...' : editingDeptId ? 'Save Dept' : 'Add Dept'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>

              {/* Standalone Cost Centers Registry */}
              <div className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold">Cost Centers ({(orgData.costCenters ?? []).length})</h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Link billing cost centers to departments and SMDR project account codes
                    </p>
                  </div>
                </div>
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Cost centers table"
                  className="overflow-x-auto max-h-60 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                >
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-4 py-2 font-medium">Cost Center Code</th>
                        <th className="text-left px-4 py-2 font-medium">Name / Label</th>
                        <th className="text-left px-4 py-2 font-medium">Linked Department</th>
                        {canManageAccountCodes && <th className="text-right px-4 py-2 font-medium">Actions</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {(orgData.costCenters ?? []).length === 0 ? (
                        <tr>
                          <td
                            colSpan={canManageAccountCodes ? 4 : 3}
                            className="px-4 py-6 text-center text-slate-500 dark:text-slate-400"
                          >
                            No cost centers configured yet. Create one below or enter a cost center code when adding a department.
                          </td>
                        </tr>
                      ) : (
                        (orgData.costCenters ?? []).map((cc) => (
                          <tr key={cc.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-4 py-2 font-mono font-semibold whitespace-nowrap">{cc.code}</td>
                            <td className="px-4 py-2 font-medium">{cc.name}</td>
                            <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{cc.department_name || 'Unlinked'}</td>
                            {canManageAccountCodes && (
                              <td className="px-4 py-2 text-right whitespace-nowrap">
                                {confirmDeleteCcId === cc.id ? (
                                  <span className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      disabled={deletingKey !== null}
                                      onClick={() => void handleDeleteCostCenter(cc.id, cc.code)}
                                      className="px-2 py-0.5 rounded-[9px] bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                                    >
                                      {deletingKey === `cc:${cc.id}` ? 'Removing...' : 'Confirm'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingKey === `cc:${cc.id}`}
                                      onClick={() => setConfirmDeleteCcId(null)}
                                      className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
                                    >
                                      Cancel
                                    </button>
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      title="Edit Cost Center"
                                      onClick={() => startEditCostCenter(cc)}
                                      className="glass-btn-secondary p-1 rounded-[8px] text-slate-700 dark:text-slate-200"
                                    >
                                      <Pencil className="w-3 h-3" />
                                    </button>
                                    <button
                                      type="button"
                                      title="Delete Cost Center"
                                      onClick={() => setConfirmDeleteCcId(cc.id)}
                                      className="glass-btn-secondary p-1 rounded-[8px] text-red-600 dark:text-red-400"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                  </span>
                                )}
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                {canManageAccountCodes && (
                  <form onSubmit={handleSaveCostCenter} className="p-3 border-t border-[var(--glass-line)] glass-subsurface space-y-2 text-xs">
                    {editingCostCenterId && (
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Editing Cost Center: {ccForm.code}
                        </span>
                        <button
                          type="button"
                          onClick={resetCostCenterForm}
                          className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                        >
                          Cancel Edit
                        </button>
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                      <input
                        type="text"
                        aria-label="Cost center code"
                        required
                        placeholder="Code (e.g. CC-100)"
                        value={ccForm.code}
                        onChange={(e) => setCcForm({ ...ccForm, code: e.target.value.toUpperCase() })}
                        className="glass-input sm:col-span-3 px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
                      />
                      <input
                        type="text"
                        aria-label="Cost center name"
                        required
                        placeholder="Cost Center Name"
                        value={ccForm.name}
                        onChange={(e) => setCcForm({ ...ccForm, name: e.target.value })}
                        className="glass-input sm:col-span-4 px-2.5 py-1.5 rounded-[11px]"
                      />
                      <select
                        aria-label="Cost center linked department"
                        value={ccForm.departmentId}
                        onChange={(e) => setCcForm({ ...ccForm, departmentId: e.target.value })}
                        className="glass-input sm:col-span-3 px-2.5 py-1.5 rounded-[11px]"
                      >
                        <option value="">No Department Link</option>
                        {orgData.departments.map((d) => (
                          <option key={d.id} value={String(d.id)}>
                            {d.name} ({d.division})
                          </option>
                        ))}
                      </select>
                      <button
                        type="submit"
                        disabled={savingCostCenter}
                        className="glass-btn-primary sm:col-span-2 px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                      >
                        {savingCostCenter ? 'Saving...' : editingCostCenterId ? 'Save Center' : 'Add Center'}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          )}

          {orgTab === 'employees' && (
            <div className="glass-panel rounded-[18px] overflow-hidden">
              <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold">Employee Directory ({orgData.employees.length})</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Manage individual employees, extension assignments, or bulk import from CSV/TSV
                  </p>
                </div>
                {canManageInfra && (
                  <button
                    type="button"
                    onClick={() => setShowBulkImport((v) => !v)}
                    className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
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
                      aria-label="Bulk import target site"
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
                      aria-label="Bulk import target PBX controller"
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
                    aria-label="Bulk employee CSV rows"
                    rows={4}
                    required
                    value={bulkRowsText}
                    onChange={(e) => setBulkRowsText(e.target.value)}
                    placeholder={'employeeCode,fullName,email,department,extension\nEMP-101,Maria Santos,maria@company.ph,Finance,2045'}
                    className="glass-input w-full px-3 py-2 font-mono rounded-[11px]"
                  />
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={importingBulk}
                      className="glass-btn-primary px-4 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                    >
                      {importingBulk ? 'Importing...' : 'Import Employee Rows'}
                    </button>
                  </div>
                </form>
              )}

              {editingEmployeeId !== null && canManageInfra && (
                <form
                  onSubmit={handleSaveEmployeeEdit}
                  className="p-4 border-b border-[var(--glass-line)] glass-subsurface space-y-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        Edit Employee: {editEmpForm.fullName || editEmpForm.employeeCode}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        Updating employee names or extensions automatically reflects across Call Records, Dashboard, Reports, and Exports while preserving raw SMDR records and finalized charges.
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={resetEditEmployee}
                      className="glass-btn-secondary px-2.5 py-1 rounded-[9px] text-xs whitespace-nowrap"
                    >
                      Cancel Edit
                    </button>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Employee Code</label>
                      <input
                        type="text"
                        aria-label="Edit employee code"
                        required
                        value={editEmpForm.employeeCode}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, employeeCode: e.target.value })}
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Full Name</label>
                      <input
                        type="text"
                        aria-label="Edit employee full name"
                        required
                        value={editEmpForm.fullName}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, fullName: e.target.value })}
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Email</label>
                      <input
                        type="email"
                        aria-label="Edit employee email"
                        value={editEmpForm.email}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, email: e.target.value })}
                        placeholder="Optional"
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Site</label>
                      <select
                        aria-label="Edit employee site"
                        value={editEmpForm.siteId}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, siteId: e.target.value })}
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                      >
                        {orgData.sites.map((s) => (
                          <option key={s.id} value={String(s.id)}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Department</label>
                      <select
                        aria-label="Edit employee department"
                        value={editEmpForm.departmentId}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, departmentId: e.target.value })}
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                      >
                        <option value="">No Department</option>
                        {orgData.departments.map((d) => (
                          <option key={d.id} value={String(d.id)}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Cost Center</label>
                      <select
                        aria-label="Edit employee cost center"
                        value={editEmpForm.costCenterId}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, costCenterId: e.target.value })}
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                      >
                        <option value="">No Cost Center</option>
                        {(orgData.costCenters ?? []).map((cc) => (
                          <option key={cc.id} value={String(cc.id)}>
                            {cc.code} — {cc.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">PBX Controller</label>
                      <select
                        aria-label="Edit employee PBX controller"
                        value={editEmpForm.pbxId}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, pbxId: e.target.value })}
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                      >
                        {pbxData.controllers.map((c) => (
                          <option key={c.id} value={String(c.id)}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                        Primary Extension # (clear to unassign)
                      </label>
                      <input
                        type="text"
                        aria-label="Edit employee primary extension"
                        value={editEmpForm.extensionNumber}
                        onChange={(e) => setEditEmpForm({ ...editEmpForm, extensionNumber: e.target.value })}
                        placeholder="Unassigned"
                        className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={resetEditEmployee}
                      className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={savingEmployee}
                      className="glass-btn-primary px-4 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-60"
                    >
                      {savingEmployee ? 'Saving...' : 'Save Employee'}
                    </button>
                  </div>
                </form>
              )}

              <div
                tabIndex={0}
                role="region"
                aria-label="Employees directory table"
                className="overflow-x-auto max-h-96 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              >
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Code</th>
                      <th className="text-left px-4 py-2 font-medium">Full Name</th>
                      <th className="text-left px-4 py-2 font-medium">Email</th>
                      <th className="text-left px-4 py-2 font-medium">Department</th>
                      <th className="text-left px-4 py-2 font-medium">Cost Center</th>
                      <th className="text-left px-4 py-2 font-medium">Extension(s)</th>
                      <th className="text-left px-4 py-2 font-medium">Site</th>
                      {canManageInfra && <th className="text-right px-4 py-2 font-medium">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {orgData.employees.length === 0 ? (
                      <tr>
                        <td
                          colSpan={canManageInfra ? 8 : 7}
                          className="px-4 py-8 text-center text-slate-500 dark:text-slate-400"
                        >
                          No employees configured yet. Add an employee below or use Bulk CSV Import.
                        </td>
                      </tr>
                    ) : (
                      orgData.employees.map((e) => (
                        <tr
                          key={e.id}
                          className={`hover:bg-[var(--glass-hover)] ${
                            editingEmployeeId === e.id ? 'bg-[var(--accent-soft)]' : ''
                          }`}
                        >
                          <td className="px-4 py-2 font-mono font-semibold whitespace-nowrap">{e.employee_code}</td>
                          <td className="px-4 py-2 font-medium">{e.full_name}</td>
                          <td className="px-4 py-2 text-slate-600 dark:text-slate-400">{e.email || '—'}</td>
                          <td className="px-4 py-2">{e.department_name || '—'}</td>
                          <td className="px-4 py-2 font-mono">{e.cost_center_code || '—'}</td>
                          <td className="px-4 py-2 font-mono">
                            {e.assigned_extensions && e.assigned_extensions.length > 0 ? (
                              e.assigned_extensions.map((ax, idx) => (
                                <span key={ax.extensionId}>
                                  {idx > 0 ? ', ' : ''}
                                  <span className="font-semibold">{ax.extensionNumber}</span>
                                  <span className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                                    {' '}
                                    ({ax.pbxName})
                                  </span>
                                </span>
                              ))
                            ) : (
                              <span className="font-sans text-slate-500 dark:text-slate-400">Unassigned</span>
                            )}
                          </td>
                          <td className="px-4 py-2">{e.site_name || '—'}</td>
                          {canManageInfra && (
                            <td className="px-4 py-2 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => startEditEmployee(e)}
                                className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] text-[11px] font-medium whitespace-nowrap"
                              >
                                <Pencil className="w-3 h-3" />
                                <span>Edit</span>
                              </button>
                            </td>
                          )}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {canManageInfra && (
                <form
                  onSubmit={handleCreateEmployee}
                  className="p-4 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-8 gap-2 text-xs"
                >
                  <input
                    type="text"
                    aria-label="New employee code"
                    required
                    placeholder="Emp Code (EMP-01)"
                    value={empCode}
                    onChange={(e) => setEmpCode(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                  />
                  <input
                    type="text"
                    aria-label="New employee full name"
                    required
                    placeholder="Full Name"
                    value={empName}
                    onChange={(e) => setEmpName(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  />
                  <input
                    type="email"
                    aria-label="New employee email"
                    placeholder="Email (optional)"
                    value={empEmail}
                    onChange={(e) => setEmpEmail(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  />
                  <select
                    aria-label="New employee site"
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
                    aria-label="New employee department"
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
                    aria-label="New employee PBX controller"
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
                    aria-label="New employee extension number"
                    placeholder="Ext # (e.g. 2015)"
                    value={empExtension}
                    onChange={(e) => setEmpExtension(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                  />
                  <button
                    type="submit"
                    disabled={creatingEmployee}
                    className="glass-btn-primary inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-50"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{creatingEmployee ? 'Adding...' : 'Add Employee'}</span>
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

              {editingExtensionId !== null && canManageInfra && (() => {
                const editingExt = orgData.extensions.find((ex) => ex.id === editingExtensionId);
                return (
                  <form
                    onSubmit={handleSaveExtensionEdit}
                    className="p-4 border-b border-[var(--glass-line)] glass-subsurface space-y-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          Edit Extension: {editExtForm.extensionNumber}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          Reassigning an extension closes the prior holder&apos;s window so past call ownership stays intact while new calls attribute to the new employee.
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={resetEditExtension}
                        className="glass-btn-secondary px-2.5 py-1 rounded-[9px] text-xs whitespace-nowrap"
                      >
                        Cancel Edit
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">PBX Controller</label>
                        <select
                          aria-label="Edit extension PBX controller"
                          value={editExtForm.pbxId}
                          onChange={(e) => setEditExtForm({ ...editExtForm, pbxId: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        >
                          {pbxData.controllers.map((c) => (
                            <option key={c.id} value={String(c.id)}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Extension #</label>
                        <input
                          type="text"
                          aria-label="Edit extension number"
                          required
                          value={editExtForm.extensionNumber}
                          onChange={(e) => setEditExtForm({ ...editExtForm, extensionNumber: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Label</label>
                        <input
                          type="text"
                          aria-label="Edit extension label"
                          value={editExtForm.label}
                          onChange={(e) => setEditExtForm({ ...editExtForm, label: e.target.value })}
                          placeholder="Directory label"
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Type</label>
                        <select
                          aria-label="Edit extension type"
                          value={editExtForm.extensionType}
                          onChange={(e) =>
                            setEditExtForm({
                              ...editExtForm,
                              extensionType: e.target.value as typeof editExtForm.extensionType,
                            })
                          }
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="station">Station</option>
                          <option value="hunt">Hunt Group</option>
                          <option value="conference">Conference</option>
                          <option value="hotdesk">Hot Desk</option>
                          <option value="fax">Fax / Analog</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">Assigned Employee</label>
                        <select
                          aria-label="Edit extension assigned employee"
                          value={editExtForm.employeeId}
                          onChange={(e) => setEditExtForm({ ...editExtForm, employeeId: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="">Unassigned</option>
                          {orgData.employees.map((emp) => (
                            <option key={emp.id} value={String(emp.id)}>
                              {emp.full_name} ({emp.employee_code})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
                          Effective Date (optional)
                        </label>
                        <input
                          type="date"
                          aria-label="Edit extension effective date"
                          value={editExtForm.effectiveFrom}
                          onChange={(e) => setEditExtForm({ ...editExtForm, effectiveFrom: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
                        />
                      </div>
                    </div>

                    {editingExt?.assignment_history && editingExt.assignment_history.length > 0 && (
                      <div className="pt-2 border-t border-[var(--glass-line)]">
                        <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300 mb-1">
                          Assignment History ({editingExt.assignment_history.length})
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400 font-mono">
                          {editingExt.assignment_history.map((h) => (
                            <span key={h.id}>
                              {h.employee_name} ({h.employee_code}): {h.effective_from} → {h.effective_to || 'Present'}
                            </span>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={editExtForm.applyToHistoricalUnassigned}
                          onChange={(e) =>
                            setEditExtForm({ ...editExtForm, applyToHistoricalUnassigned: e.target.checked })
                          }
                        />
                        <span>Resolve applicable unassigned historical call records automatically</span>
                      </label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={resetEditExtension}
                          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={savingExtension}
                          className="glass-btn-primary px-4 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-60"
                        >
                          {savingExtension ? 'Saving...' : 'Save Extension'}
                        </button>
                      </div>
                    </div>
                  </form>
                );
              })()}

              <div
                tabIndex={0}
                role="region"
                aria-label="Extensions inventory table"
                className="overflow-x-auto max-h-[440px] focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              >
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Extension</th>
                      <th className="text-left px-4 py-2 font-medium">Label / Type</th>
                      <th className="text-left px-4 py-2 font-medium">PBX Controller</th>
                      <th className="text-left px-4 py-2 font-medium">Current Holder</th>
                      <th className="text-left px-4 py-2 font-medium">Past Holder History</th>
                      {canManageInfra && <th className="text-right px-4 py-2 font-medium">Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {orgData.extensions.length === 0 ? (
                      <tr>
                        <td
                          colSpan={canManageInfra ? 6 : 5}
                          className="px-4 py-8 text-center text-slate-500 dark:text-slate-400"
                        >
                          No extensions configured yet. Add an extension below or assign one during employee import.
                        </td>
                      </tr>
                    ) : (
                      orgData.extensions.map((ext) => (
                        <tr
                          key={ext.id}
                          className={`hover:bg-[var(--glass-hover)] ${
                            editingExtensionId === ext.id ? 'bg-[var(--accent-soft)]' : ''
                          }`}
                        >
                          <td className="px-4 py-2.5 font-mono font-semibold">{ext.extension_number}</td>
                          <td className="px-4 py-2.5">
                            <div>{ext.label || ext.extension_number}</div>
                            <div className="text-[11px] capitalize text-slate-500 dark:text-slate-400">
                              {ext.extension_type || 'station'}
                            </div>
                          </td>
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
                            <td className="px-4 py-2.5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-2 justify-end">
                                <button
                                  type="button"
                                  onClick={() => startEditExtension(ext)}
                                  className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[8px] text-[11px] font-medium whitespace-nowrap"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>Edit</span>
                                </button>
                                {orgData.employees.length > 0 && (
                                  <div className="inline-flex items-center gap-1">
                                    <select
                                      aria-label={`Assign employee to extension ${ext.extension_number}`}
                                      value={assignEmpSelection[ext.id] ?? ''}
                                      disabled={assigningExtId === ext.id}
                                      onChange={(e) => {
                                        const empVal = e.target.value;
                                        setAssignEmpSelection((prev) => ({ ...prev, [ext.id]: empVal }));
                                        if (empVal) {
                                          void handleAssignExtension(ext.id, ext.extension_number, empVal);
                                        }
                                      }}
                                      className="glass-input px-2 py-1 rounded-[9px] text-[11px] max-w-[140px]"
                                    >
                                      <option value="">{ext.assigned_employee ? 'Reassign...' : 'Assign...'}</option>
                                      {orgData.employees.map((emp) => (
                                        <option key={emp.id} value={String(emp.id)}>
                                          {emp.full_name}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                )}
                                {ext.assigned_employee && (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmUnassignExt({ id: ext.id, extNumber: ext.extension_number })}
                                    className="inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300 hover:underline whitespace-nowrap"
                                  >
                                    <UserMinus className="w-3 h-3" />
                                    <span>Unassign</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          )}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
              {canManageInfra && (
                <form
                  onSubmit={handleCreateExtension}
                  className="p-4 border-t border-[var(--glass-line)] glass-subsurface grid grid-cols-1 sm:grid-cols-5 gap-2 text-xs"
                >
                  <select
                    aria-label="New extension PBX controller"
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
                    aria-label="New extension number"
                    required
                    placeholder="Extension # (e.g. 2099)"
                    value={newExtNumber}
                    onChange={(e) => setNewExtNumber(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                  />
                  <input
                    type="text"
                    aria-label="New extension label"
                    placeholder="Label (e.g. Boardroom A)"
                    value={newExtLabel}
                    onChange={(e) => setNewExtLabel(e.target.value)}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  />
                  <select
                    aria-label="New extension type"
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
                  <button
                    type="submit"
                    disabled={creatingExtension}
                    className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-50"
                  >
                    {creatingExtension ? 'Adding...' : 'Add Extension'}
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
                      aria-label="Classifier PBX home area code"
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
                      aria-label="Classifier input digit source"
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
                    aria-label="Test dialed number"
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
                          : 'text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]'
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
                    aria-label="Filter area code directory"
                    value={areaFilter}
                    onChange={(e) => setAreaFilter(e.target.value)}
                    placeholder="Filter code, province, region..."
                    className="glass-input px-2.5 py-1 text-xs rounded-[11px] w-48 sm:w-56"
                  />
                </div>
                <div
                  className="max-h-80 overflow-y-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  tabIndex={0}
                  role="region"
                  aria-label="Area code directory table"
                >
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
                      aria-label="New area code"
                      required
                      placeholder="038"
                      value={newAreaCode}
                      onChange={(e) => setNewAreaCode(e.target.value)}
                      className="glass-input w-20 px-2.5 py-1.5 rounded-[11px] font-mono"
                    />
                    <input
                      type="text"
                      aria-label="New area name"
                      required
                      placeholder="Bohol"
                      value={newAreaName}
                      onChange={(e) => setNewAreaName(e.target.value)}
                      className="glass-input flex-1 min-w-[140px] px-2.5 py-1.5 rounded-[11px]"
                    />
                    <input
                      type="number"
                      aria-label="Subscriber digit length"
                      min={5}
                      max={9}
                      value={newAreaLen}
                      onChange={(e) => setNewAreaLen(e.target.value)}
                      className="glass-input w-16 px-2.5 py-1.5 rounded-[11px] font-mono"
                    />
                    <button
                      type="submit"
                      disabled={addingAreaCode}
                      className="glass-btn-primary inline-flex items-center gap-1 px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-50"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{addingAreaCode ? 'Adding...' : 'Add Area Code'}</span>
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}

          {orgTab === 'trunks' && (
            <div className="space-y-5">
              {/* 1. SIP Trunk Groups & Routing Configuration */}
              <div className="glass-panel rounded-[18px] overflow-hidden">
                <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-sm font-semibold">SIP Trunk Groups &amp; Routing Configuration</h2>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        {orgData.trunkGroups.length} group{orgData.trunkGroups.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Configure SIP SBC endpoints, pilot DIDs, channel capacity, public vs. private tie-trunk classification, and tariff plan bindings
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {canAssignTariffs && (
                      <button
                        type="button"
                        disabled={reratingCalls}
                        onClick={() => setConfirmRerateTrunks(true)}
                        className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-medium disabled:opacity-60"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${reratingCalls ? 'animate-spin' : ''}`} />
                        <span>{reratingCalls ? 'Syncing & Re-rating...' : 'Sync & Re-rate Open Calls'}</span>
                      </button>
                    )}
                    {canManageInfra && (
                      <button
                        type="button"
                        onClick={() => {
                          if (showTrunkGroupForm && !editingTrunkGroupId) {
                            resetTrunkGroupForm();
                          } else {
                            setEditingTrunkGroupId(null);
                            setTgForm({
                              pbxId: pbxData.controllers[0] ? String(pbxData.controllers[0].id) : '',
                              groupCode: '',
                              name: '',
                              trunkType: 'public',
                              tariffPlanId: '',
                              sipHost: '',
                              pilotDid: '',
                              channelCount: '30',
                              transport: 'UDP',
                              notes: '',
                            });
                            setShowTrunkGroupForm(true);
                          }
                        }}
                        className="glass-btn-primary inline-flex items-center gap-1 px-3 py-1.5 rounded-[11px] text-xs font-semibold"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>{showTrunkGroupForm && !editingTrunkGroupId ? 'Close Form' : 'Add Trunk Group'}</span>
                      </button>
                    )}
                  </div>
                </div>

                {canManageInfra && showTrunkGroupForm && (
                  <form
                    onSubmit={handleSaveTrunkGroup}
                    className="p-4 border-b border-[var(--glass-line)] glass-subsurface space-y-3 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        {editingTrunkGroupId ? 'Edit SIP Trunk Group' : 'New SIP Trunk Group'}
                      </span>
                      <button
                        type="button"
                        onClick={resetTrunkGroupForm}
                        className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                      >
                        Cancel
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">PBX Controller</label>
                        <select
                          aria-label="Trunk group PBX controller"
                          required
                          value={tgForm.pbxId}
                          onChange={(e) => setTgForm({ ...tgForm, pbxId: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        >
                          {pbxData.controllers.map((c) => (
                            <option key={c.id} value={String(c.id)}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Group Code</label>
                        <input
                          type="text"
                          aria-label="Trunk group code"
                          required
                          placeholder="e.g. TG1 or SIP1"
                          value={tgForm.groupCode}
                          onChange={(e) => setTgForm({ ...tgForm, groupCode: e.target.value.toUpperCase() })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
                        />
                      </div>
                      <div className="lg:col-span-2">
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Trunk Group Name</label>
                        <input
                          type="text"
                          aria-label="Trunk group name"
                          required
                          placeholder="e.g. Primary SIP Trunk (Carrier SBC)"
                          value={tgForm.name}
                          onChange={(e) => setTgForm({ ...tgForm, name: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Trunk Classification</label>
                        <select
                          aria-label="Trunk classification"
                          value={tgForm.trunkType}
                          onChange={(e) => {
                            const nextType = e.target.value as 'public' | 'private';
                            setTgForm({
                              ...tgForm,
                              trunkType: nextType,
                              tariffPlanId: nextType === 'private' ? '' : tgForm.tariffPlanId,
                            });
                          }}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="public">Public PSTN / SIP Carrier</option>
                          <option value="private">Private Inter-PBX Tie Trunk</option>
                        </select>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Signaling / Transport</label>
                        <select
                          aria-label="Trunk signaling transport"
                          value={tgForm.transport}
                          onChange={(e) =>
                            setTgForm({ ...tgForm, transport: e.target.value as 'UDP' | 'TCP' | 'TLS' | 'PRI' })
                          }
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="UDP">SIP / UDP</option>
                          <option value="TCP">SIP / TCP</option>
                          <option value="TLS">SIP / TLS (Encrypted)</option>
                          <option value="PRI">ISDN PRI / E1</option>
                        </select>
                      </div>
                      <div className="lg:col-span-2">
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">SIP Proxy / SBC Endpoint</label>
                        <input
                          type="text"
                          aria-label="SIP proxy or SBC endpoint"
                          placeholder="e.g. 10.20.1.10:5060 or sbc.carrier.ph"
                          value={tgForm.sipHost}
                          onChange={(e) => setTgForm({ ...tgForm, sipHost: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Pilot / Main DID</label>
                        <input
                          type="text"
                          aria-label="Pilot or main DID"
                          placeholder="e.g. 0288102000"
                          value={tgForm.pilotDid}
                          onChange={(e) => setTgForm({ ...tgForm, pilotDid: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">SIP Channels</label>
                        <input
                          type="number"
                          aria-label="SIP channel count"
                          min={0}
                          max={5000}
                          value={tgForm.channelCount}
                          onChange={(e) => setTgForm({ ...tgForm, channelCount: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Tariff Plan</label>
                        <select
                          aria-label="Trunk group tariff plan"
                          disabled={tgForm.trunkType === 'private'}
                          value={tgForm.trunkType === 'private' ? '' : tgForm.tariffPlanId}
                          onChange={(e) => setTgForm({ ...tgForm, tariffPlanId: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                        >
                          <option value="">
                            {tgForm.trunkType === 'private' ? 'Zero-Rated Tie Trunk' : 'Inherit Controller Plan'}
                          </option>
                          {tariffPlans.map((tp) => (
                            <option key={tp.id} value={String(tp.id)}>
                              {tp.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-end gap-3">
                      <div className="flex-1 min-w-[220px]">
                        <label className="block text-slate-600 dark:text-slate-400 mb-1">Route / ARS Notes (Optional)</label>
                        <input
                          type="text"
                          aria-label="Route or ARS notes"
                          placeholder="e.g. ARS Route 1 — Outbound NDD/IDD via Carrier SBC"
                          value={tgForm.notes}
                          onChange={(e) => setTgForm({ ...tgForm, notes: e.target.value })}
                          className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={savingTrunkGroup}
                        className="glass-btn-primary px-4 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                      >
                        {savingTrunkGroup
                          ? 'Saving...'
                          : editingTrunkGroupId
                          ? 'Update Trunk Group'
                          : 'Create Trunk Group'}
                      </button>
                    </div>
                  </form>
                )}

                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Trunk groups table"
                  className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                >
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-3.5 py-2 font-medium">Code</th>
                        <th className="text-left px-3.5 py-2 font-medium">Trunk Group</th>
                        <th className="text-left px-3.5 py-2 font-medium">Controller</th>
                        <th className="text-left px-3.5 py-2 font-medium">SIP Endpoint &amp; Capacity</th>
                        <th className="text-left px-3.5 py-2 font-medium">Type</th>
                        <th className="text-right px-3.5 py-2 font-medium">Mapped IDs</th>
                        <th className="text-left px-3.5 py-2 font-medium">Tariff Plan</th>
                        {canManageInfra && <th className="text-right px-3.5 py-2 font-medium">Actions</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {orgData.trunkGroups.length === 0 ? (
                        <tr>
                          <td colSpan={canManageInfra ? 8 : 7} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                            No SIP trunk groups configured yet.
                          </td>
                        </tr>
                      ) : (
                        orgData.trunkGroups.map((tg) => (
                          <tr key={tg.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-3.5 py-2.5 font-mono font-semibold whitespace-nowrap">{tg.group_code}</td>
                            <td className="px-3.5 py-2.5">
                              <div className="font-medium text-slate-900 dark:text-slate-100">{tg.name}</div>
                              {tg.notes && (
                                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[240px]">
                                  {tg.notes}
                                </div>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                              {tg.pbx_name}
                            </td>
                            <td className="px-3.5 py-2.5 font-mono text-[11px]">
                              <div className="text-slate-800 dark:text-slate-200">
                                {tg.transport || 'UDP'} · {tg.sip_host || 'No SBC host set'}
                              </div>
                              <div className="text-slate-500 dark:text-slate-400 tabular-nums">
                                {tg.channel_count ?? 30} ch{tg.pilot_did ? ` · DID ${tg.pilot_did}` : ''}
                              </div>
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap">
                              <span
                                className={
                                  tg.trunk_type === 'private'
                                    ? 'text-slate-600 dark:text-slate-300 font-medium'
                                    : 'text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium'
                                }
                              >
                                {tg.trunk_type === 'private' ? 'Private Tie' : 'Public SIP'}
                              </span>
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-mono tabular-nums">
                              {tg.trunk_count ?? 0}
                            </td>
                            <td className="px-3.5 py-2.5">
                              {tg.trunk_type === 'private' ? (
                                <span className="text-slate-500 dark:text-slate-400">Zero-Rated Tie Trunk</span>
                              ) : canAssignTariffs ? (
                                <select
                                  aria-label={`Assign tariff plan for trunk group ${tg.group_code}`}
                                  value={tg.tariff_plan_id ?? ''}
                                  onChange={(e) =>
                                    handleAssignTrunkPlan(tg.id, e.target.value ? Number(e.target.value) : null)
                                  }
                                  className="glass-input w-full max-w-[200px] px-2 py-1 rounded-[11px]"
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
                            {canManageInfra && (
                              <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                                {confirmDeleteTgId === tg.id ? (
                                  <span className="inline-flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      disabled={deletingKey !== null}
                                      onClick={() => void handleDeleteTrunkGroup(tg.id, tg.group_code)}
                                      className="px-2 py-0.5 rounded-[9px] bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                                    >
                                      {deletingKey === `tg:${tg.id}` ? 'Removing...' : 'Confirm'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={deletingKey === `tg:${tg.id}`}
                                      onClick={() => setConfirmDeleteTgId(null)}
                                      className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
                                    >
                                      Cancel
                                    </button>
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      title="Edit SIP Trunk Group"
                                      onClick={() => startEditTrunkGroup(tg)}
                                      className="glass-btn-secondary p-1.5 rounded-[9px] text-slate-700 dark:text-slate-200"
                                    >
                                      <Pencil className="w-3.5 h-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      title="Delete Trunk Group"
                                      onClick={() => setConfirmDeleteTgId(tg.id)}
                                      className="glass-btn-secondary p-1.5 rounded-[9px] text-red-600 dark:text-red-400"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                  </span>
                                )}
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* 2. Configured Trunks / SMDR Trunk Identifier Mapping */}
                <div className="lg:col-span-7 glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold">Configured Trunks &amp; SMDR Identifier Mapping</h2>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        Maps MiVoice Business SMDR trunk identifiers (e.g. <span className="font-mono">T001</span>,{' '}
                        <span className="font-mono">X010</span>) to their SIP trunk group
                      </p>
                    </div>
                    <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {(orgData.trunks ?? []).length} trunk{(orgData.trunks ?? []).length === 1 ? '' : 's'}
                    </span>
                  </div>

                  {(orgData.unmappedTrunks ?? []).length > 0 && (
                    <div className="px-4 py-2.5 border-b border-[var(--glass-line)] bg-amber-500/10 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          Unmapped SMDR trunk identifier{(orgData.unmappedTrunks ?? []).length === 1 ? '' : 's'} detected in calls:
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(orgData.unmappedTrunks ?? []).map((u) => (
                          <button
                            key={`${u.pbx_id}:${u.trunk_identifier}`}
                            type="button"
                            disabled={!canManageInfra}
                            onClick={() => prefillUnmappedTrunk(u)}
                            className="glass-btn-secondary px-2 py-0.5 rounded-[9px] font-mono text-[11px] text-amber-800 dark:text-amber-200 disabled:opacity-70"
                            title={`Map ${u.trunk_identifier} (${u.call_count} call(s) on ${u.pbx_name})`}
                          >
                            + Map {u.trunk_identifier} ({u.call_count})
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Trunk channels table"
                    className="overflow-x-auto flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                        <tr>
                          <th className="text-left px-3.5 py-2 font-medium">SMDR Trunk ID</th>
                          <th className="text-left px-3.5 py-2 font-medium">Controller</th>
                          <th className="text-left px-3.5 py-2 font-medium">Assigned Trunk Group</th>
                          <th className="text-left px-3.5 py-2 font-medium">Description</th>
                          {canManageInfra && <th className="text-right px-3.5 py-2 font-medium">Actions</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {(orgData.trunks ?? []).length === 0 ? (
                          <tr>
                            <td colSpan={canManageInfra ? 5 : 4} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                              No SMDR trunk identifiers mapped yet.
                            </td>
                          </tr>
                        ) : (
                          (orgData.trunks ?? []).map((t) => (
                            <tr key={t.id} className="hover:bg-[var(--glass-hover)]">
                              <td className="px-3.5 py-2.5 font-mono font-semibold whitespace-nowrap">
                                {t.trunk_identifier}
                              </td>
                              <td className="px-3.5 py-2.5 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                                {t.pbx_name}
                              </td>
                              <td className="px-3.5 py-2.5">
                                {canManageInfra ? (
                                  <select
                                    aria-label={`Assign trunk group for ${t.trunk_identifier}`}
                                    value={t.trunk_group_id ? String(t.trunk_group_id) : ''}
                                    onChange={(e) => handleQuickAssignTrunkGroup(t, e.target.value)}
                                    className="glass-input px-2 py-1 rounded-[9px] text-xs w-full max-w-[230px]"
                                  >
                                    <option value="">Unassigned (Controller Default)</option>
                                    {orgData.trunkGroups
                                      .filter((tg) => tg.pbx_id === t.pbx_id)
                                      .map((tg) => (
                                        <option key={tg.id} value={String(tg.id)}>
                                          {tg.group_code} — {tg.name}
                                        </option>
                                      ))}
                                  </select>
                                ) : t.trunk_group_code ? (
                                  <span>
                                    <span className="font-mono font-semibold">{t.trunk_group_code}</span>
                                    <span className="text-slate-600 dark:text-slate-300 ml-1.5">
                                      — {t.trunk_group_name}
                                    </span>
                                  </span>
                                ) : (
                                  <span className="text-amber-700 dark:text-amber-400">Unassigned (Controller Default)</span>
                                )}
                              </td>
                              <td className="px-3.5 py-2.5 text-slate-600 dark:text-slate-400">
                                {t.description || '—'}
                              </td>
                              {canManageInfra && (
                                <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                                  {confirmDeleteTrunkId === t.id ? (
                                    <span className="inline-flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        disabled={deletingKey !== null}
                                        onClick={() => void handleDeleteTrunk(t.id, t.trunk_identifier)}
                                        className="px-2 py-0.5 rounded-[9px] bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                                      >
                                        {deletingKey === `trunk:${t.id}` ? 'Removing...' : 'Confirm'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deletingKey === `trunk:${t.id}`}
                                        onClick={() => setConfirmDeleteTrunkId(null)}
                                        className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
                                      >
                                        Cancel
                                      </button>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        title="Edit Trunk Mapping"
                                        onClick={() => startEditTrunk(t)}
                                        className="glass-btn-secondary p-1.5 rounded-[9px] text-slate-700 dark:text-slate-200"
                                      >
                                        <Pencil className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        title="Delete Trunk Mapping"
                                        onClick={() => setConfirmDeleteTrunkId(t.id)}
                                        className="glass-btn-secondary p-1.5 rounded-[9px] text-red-600 dark:text-red-400"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    </span>
                                  )}
                                </td>
                              )}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  {canManageInfra && (
                    <form
                      onSubmit={handleSaveTrunk}
                      className="p-3.5 border-t border-[var(--glass-line)] glass-subsurface space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          {editingTrunkId ? `Edit Trunk ${trunkForm.trunkIdentifier}` : 'Map SMDR Trunk Identifier'}
                        </span>
                        {editingTrunkId && (
                          <button
                            type="button"
                            onClick={resetTrunkForm}
                            className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                          >
                            Cancel Edit
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                        <select
                          aria-label="Trunk ID PBX controller"
                          required
                          value={trunkForm.pbxId}
                          onChange={(e) => {
                            const nextPbxId = e.target.value;
                            const firstTg = orgData.trunkGroups.find((tg) => String(tg.pbx_id) === nextPbxId);
                            setTrunkForm({
                              ...trunkForm,
                              pbxId: nextPbxId,
                              trunkGroupId: firstTg ? String(firstTg.id) : '',
                            });
                          }}
                          className="glass-input sm:col-span-3 px-2.5 py-1.5 rounded-[11px]"
                        >
                          {pbxData.controllers.map((c) => (
                            <option key={c.id} value={String(c.id)}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        <input
                          type="text"
                          aria-label="Trunk identifier"
                          required
                          placeholder="Trunk ID (e.g. T004)"
                          value={trunkForm.trunkIdentifier}
                          onChange={(e) =>
                            setTrunkForm({ ...trunkForm, trunkIdentifier: e.target.value.toUpperCase() })
                          }
                          className="glass-input sm:col-span-2 px-2.5 py-1.5 rounded-[11px] font-mono uppercase"
                        />
                        <select
                          aria-label="Mapped trunk group"
                          value={trunkForm.trunkGroupId}
                          onChange={(e) => setTrunkForm({ ...trunkForm, trunkGroupId: e.target.value })}
                          className="glass-input sm:col-span-3 px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="">Unassigned</option>
                          {orgData.trunkGroups
                            .filter((tg) => !trunkForm.pbxId || String(tg.pbx_id) === trunkForm.pbxId)
                            .map((tg) => (
                              <option key={tg.id} value={String(tg.id)}>
                                {tg.group_code} — {tg.name}
                              </option>
                            ))}
                        </select>
                        <input
                          type="text"
                          aria-label="Trunk description"
                          placeholder="Description (e.g. Carrier SIP Ch 3)"
                          value={trunkForm.description}
                          onChange={(e) => setTrunkForm({ ...trunkForm, description: e.target.value })}
                          className="glass-input sm:col-span-2 px-2.5 py-1.5 rounded-[11px]"
                        />
                        <button
                          type="submit"
                          disabled={savingTrunk}
                          className="glass-btn-primary sm:col-span-2 px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                        >
                          {savingTrunk ? 'Saving...' : editingTrunkId ? 'Save Trunk' : 'Add Trunk'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                {/* 3. Project & Account Codes */}
                <div className="lg:col-span-5 glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-semibold">Project &amp; Account Codes</h2>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        Account codes dialed in MiVB SMDR for chargeback &amp; reporting
                      </p>
                    </div>
                    <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      {(orgData.accountCodes ?? []).length} code{(orgData.accountCodes ?? []).length === 1 ? '' : 's'}
                    </span>
                  </div>

                  {(orgData.unmappedAccountCodes ?? []).length > 0 && (
                    <div className="px-4 py-2.5 border-b border-[var(--glass-line)] bg-amber-500/10 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          Detected SMDR account code{(orgData.unmappedAccountCodes ?? []).length === 1 ? '' : 's'} in calls:
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {(orgData.unmappedAccountCodes ?? []).map((u) => (
                          <button
                            key={u.code}
                            type="button"
                            disabled={!canManageAccountCodes}
                            onClick={() => prefillUnmappedAccountCode(u)}
                            className="glass-btn-secondary px-2 py-0.5 rounded-[9px] font-mono text-[11px] text-amber-800 dark:text-amber-200 disabled:opacity-70"
                            title={`Configure account code ${u.code} (${u.call_count} call(s))`}
                          >
                            + Configure {u.code} ({u.call_count})
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Account codes table"
                    className="overflow-x-auto flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                        <tr>
                          <th className="text-left px-3.5 py-2 font-medium">Code</th>
                          <th className="text-left px-3.5 py-2 font-medium">Project / Label</th>
                          <th className="text-left px-3.5 py-2 font-medium">Cost Center</th>
                          <th className="text-left px-3.5 py-2 font-medium">Billing</th>
                          {canManageAccountCodes && <th className="text-right px-3.5 py-2 font-medium">Actions</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {(orgData.accountCodes ?? []).length === 0 ? (
                          <tr>
                            <td
                              colSpan={canManageAccountCodes ? 5 : 4}
                              className="px-4 py-6 text-center text-slate-500 dark:text-slate-400"
                            >
                              No project account codes configured.
                            </td>
                          </tr>
                        ) : (
                          (orgData.accountCodes ?? []).map((ac) => (
                            <tr key={ac.id} className="hover:bg-[var(--glass-hover)]">
                              <td className="px-3.5 py-2.5 font-mono font-semibold whitespace-nowrap">{ac.code}</td>
                              <td className="px-3.5 py-2.5">{ac.description}</td>
                              <td className="px-3.5 py-2.5 whitespace-nowrap">
                                {canManageAccountCodes ? (
                                  <select
                                    aria-label={`Assign cost center for account code ${ac.code}`}
                                    value={ac.cost_center_id ? String(ac.cost_center_id) : ''}
                                    onChange={(e) => handleQuickAssignAccountCodeCostCenter(ac, e.target.value)}
                                    className="glass-input px-2 py-1 rounded-[9px] text-xs font-mono max-w-[160px]"
                                  >
                                    <option value="">None</option>
                                    {(orgData.costCenters ?? []).map((cc) => (
                                      <option key={cc.id} value={String(cc.id)}>
                                        {cc.code} — {cc.name}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <span className="font-mono text-slate-600 dark:text-slate-400">
                                    {ac.cost_center_code || '—'}
                                  </span>
                                )}
                              </td>
                              <td className="px-3.5 py-2.5 whitespace-nowrap">
                                <span
                                  className={
                                    ac.billable
                                      ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                      : 'text-slate-500 dark:text-slate-400'
                                  }
                                >
                                  {ac.billable ? 'Billable' : 'Non-Billable'}
                                </span>
                              </td>
                              {canManageAccountCodes && (
                                <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                                  {confirmDeleteAcId === ac.id ? (
                                    <span className="inline-flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        disabled={deletingKey !== null}
                                        onClick={() => void handleDeleteAccountCode(ac.id, ac.code)}
                                        className="px-2 py-0.5 rounded-[9px] bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                                      >
                                        {deletingKey === `ac:${ac.id}` ? 'Removing...' : 'Confirm'}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={deletingKey === `ac:${ac.id}`}
                                        onClick={() => setConfirmDeleteAcId(null)}
                                        className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
                                      >
                                        Cancel
                                      </button>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        title="Edit Account Code"
                                        onClick={() => startEditAccountCode(ac)}
                                        className="glass-btn-secondary p-1.5 rounded-[9px] text-slate-700 dark:text-slate-200"
                                      >
                                        <Pencil className="w-3.5 h-3.5" />
                                      </button>
                                      <button
                                        type="button"
                                        title="Delete Account Code"
                                        onClick={() => setConfirmDeleteAcId(ac.id)}
                                        className="glass-btn-secondary p-1.5 rounded-[9px] text-red-600 dark:text-red-400"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    </span>
                                  )}
                                </td>
                              )}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  {canManageAccountCodes && (
                    <form
                      onSubmit={handleSaveAccountCode}
                      className="p-3.5 border-t border-[var(--glass-line)] glass-subsurface space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          {editingAccountCodeId ? `Edit Account Code ${acForm.code}` : 'Add Account Code'}
                        </span>
                        {editingAccountCodeId && (
                          <button
                            type="button"
                            onClick={resetAccountCodeForm}
                            className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
                          >
                            Cancel Edit
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                        <input
                          type="text"
                          aria-label="Account code"
                          required
                          placeholder="Code (e.g. 4001)"
                          value={acForm.code}
                          onChange={(e) => setAcForm({ ...acForm, code: e.target.value })}
                          className="glass-input sm:col-span-3 px-2.5 py-1.5 rounded-[11px] font-mono"
                        />
                        <input
                          type="text"
                          aria-label="Account code description"
                          required
                          placeholder="Project / Client Description"
                          value={acForm.description}
                          onChange={(e) => setAcForm({ ...acForm, description: e.target.value })}
                          className="glass-input sm:col-span-5 px-2.5 py-1.5 rounded-[11px]"
                        />
                        <select
                          aria-label="Account code cost center"
                          value={acForm.costCenterId}
                          onChange={(e) => setAcForm({ ...acForm, costCenterId: e.target.value })}
                          className="glass-input sm:col-span-4 px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="">No Cost Center</option>
                          {(orgData.costCenters ?? []).map((cc) => (
                            <option key={cc.id} value={String(cc.id)}>
                              {cc.code} — {cc.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={acForm.billable}
                            onChange={(e) => setAcForm({ ...acForm, billable: e.target.checked })}
                            className="rounded border-slate-400"
                          />
                          <span>Billable to Client / Cost Center</span>
                        </label>
                        <button
                          type="submit"
                          disabled={savingAccountCode}
                          className="glass-btn-primary px-3.5 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                        >
                          {savingAccountCode
                            ? 'Saving...'
                            : editingAccountCodeId
                            ? 'Save Code'
                            : 'Add Account Code'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            </div>
          )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteSite !== null}
        title={confirmDeleteSite ? `Remove site "${confirmDeleteSite.name}"?` : 'Remove site?'}
        description="This deletes the site record if no PBX controllers or active calls are blocking removal."
        confirmLabel="Remove site"
        variant="danger"
        onCancel={() => setConfirmDeleteSite(null)}
        onConfirm={() => {
          const target = confirmDeleteSite;
          setConfirmDeleteSite(null);
          if (target) void handleDeleteSite(target.id, target.name);
        }}
      />

      <ConfirmDialog
        open={confirmUnassignExt !== null}
        title={confirmUnassignExt ? `Unassign extension ${confirmUnassignExt.extNumber}?` : 'Unassign extension?'}
        description="The current holder will be removed and archived in the extension assignment history."
        confirmLabel="Unassign"
        variant="danger"
        onCancel={() => setConfirmUnassignExt(null)}
        onConfirm={() => {
          const target = confirmUnassignExt;
          setConfirmUnassignExt(null);
          if (target) void handleUnassignExtension(target.id, target.extNumber);
        }}
      />

      <ConfirmDialog
        open={confirmRerateTrunks}
        title="Sync trunk assignments & re-rate open calls?"
        description="This updates trunk-group bindings on open-period calls and recalculates their cost and billed price using active tariff plans."
        confirmLabel="Sync & re-rate"
        variant="danger"
        busy={reratingCalls}
        onCancel={() => setConfirmRerateTrunks(false)}
        onConfirm={() => {
          setConfirmRerateTrunks(false);
          void handleRerateOpenCallsForTrunks();
        }}
      />
    </div>
  );
}
