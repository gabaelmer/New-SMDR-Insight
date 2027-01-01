import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Cable,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Copy,
  Download,
  Hash,
  PhoneIncoming,
  PhoneOff,
  PhoneOutgoing,
  RefreshCw,
  Search,
  SlidersHorizontal,
  UserPlus,
  UserX,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CallDetailDrawer } from '../components/CallDetailDrawer.tsx';
import {
  AssignUnknownExtensionModal,
  TagUnknownAccountCodeModal,
  TagUnknownTrunkModal,
  type OrgRefData,
} from '../components/UnknownTaggingModals.tsx';
import { Notice } from '../components/Notice.tsx';
import { apiDownload, apiFetch, formatDuration, formatPhp, formatTimestamp, getDefaultTimeZone, getLocalIsoDate } from '../lib/api.ts';
import { escapeCsvCell, escapeTsvCell } from '../lib/csv.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
import { getAccentHex } from '../lib/theme.ts';
import type {
  CallDirectionBucket,
  CallDirectionSummary,
  CallFilterPreset,
  CallRecordRow,
  SiteCollectionGap,
  UiThemeSettings,
  UnknownAccountCodeItem,
  UnknownExtensionCallRow,
  UnknownExtensionRegistryItem,
  UnknownExtensionSummaryItem,
  UnknownTrunkItem,
  UserRole,
  ZeroUsageExtensionRow,
} from '../types/smdr.ts';

interface CallRecordsViewProps {
  siteFilter: string;
  initialFilters?: CallFilterPreset | null;
  onClearInitialFilters?: () => void;
  darkMode?: boolean;
  accentHue?: UiThemeSettings['accentHue'];
  userRole?: UserRole;
}

type RecordsViewMode =
  | 'calls'
  | 'unknown_extensions'
  | 'unknown_trunks'
  | 'unknown_account_codes'
  | 'zero_usage';
type SortKey = 'started_at' | 'duration' | 'base_cost' | 'charge' | 'total_with_tax';

const EMPTY_BUCKET: CallDirectionBucket = {
  count: 0,
  answeredCount: 0,
  durationSec: 0,
  baseCostCentavos: 0,
  subscriberChargeCentavos: 0,
  taxCentavos: 0,
};

const EMPTY_DIRECTION_SUMMARY: CallDirectionSummary = {
  ALL: { ...EMPTY_BUCKET },
  OUTBOUND: { ...EMPTY_BUCKET },
  INBOUND: { ...EMPTY_BUCKET },
  INTERNAL: { ...EMPTY_BUCKET },
};

function centavosToPhpInput(val?: number): string {
  if (val === undefined || !Number.isFinite(val)) return '';
  const php = val / 100;
  return Number.isInteger(php) ? String(php) : php.toFixed(2);
}

function phpInputToCentavos(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  return String(Math.round(Number(trimmed) * 100));
}

function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getDatePresetRange(preset: 'today' | 'yesterday' | 'this_month' | 'last_month'): { start: string; end: string } {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (preset === 'today') {
    const s = toIsoDate(today);
    return { start: s, end: s };
  }
  if (preset === 'yesterday') {
    const y = new Date(today);
    y.setDate(y.getDate() - 1);
    const s = toIsoDate(y);
    return { start: s, end: s };
  }
  if (preset === 'this_month') {
    return {
      start: toIsoDate(new Date(today.getFullYear(), today.getMonth(), 1)),
      end: toIsoDate(today),
    };
  }
  return {
    start: toIsoDate(new Date(today.getFullYear(), today.getMonth() - 1, 1)),
    end: toIsoDate(new Date(today.getFullYear(), today.getMonth(), 0)),
  };
}

function formatMoneyAmount(centavos: number): { text: string; isNegative: boolean } {
  const isNegative = centavos < 0;
  return {
    text: formatPhp(centavos),
    isNegative,
  };
}

type OptionalColumnKey = 'destination' | 'tariff' | 'carrier_cost' | 'subtotal';

const OPTIONAL_COLUMNS: Array<{ key: OptionalColumnKey; label: string }> = [
  { key: 'destination', label: 'Destination' },
  { key: 'tariff', label: 'Tariff / Rule' },
  { key: 'carrier_cost', label: 'Carrier Cost' },
  { key: 'subtotal', label: 'Subtotal' },
];

export function CallRecordsView({
  siteFilter,
  initialFilters,
  onClearInitialFilters,
  darkMode = false,
  accentHue = 'teal',
  userRole,
}: CallRecordsViewProps) {
  const accentHex = getAccentHex(accentHue);
  const canManageInfra = !userRole || userRole === 'Super Administrator' || userRole === 'System Administrator';
  const canManageBilling = canManageInfra || userRole === 'Billing Administrator';
  const [viewMode, setViewMode] = useState<RecordsViewMode>(initialFilters?.view || 'calls');

  // Main Call Records state
  const [calls, setCalls] = useState<CallRecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [directionCounts, setDirectionCounts] = useState<{ ALL: number; OUTBOUND: number; INBOUND: number; INTERNAL: number }>({
    ALL: 0,
    OUTBOUND: 0,
    INBOUND: 0,
    INTERNAL: 0,
  });
  const [directionSummary, setDirectionSummary] = useState<CallDirectionSummary>(EMPTY_DIRECTION_SUMMARY);
  const [summaryLoaded, setSummaryLoaded] = useState(false);

  const [direction, setDirection] = useState(initialFilters?.direction || 'ALL');
  const [destType, setDestType] = useState(initialFilters?.destinationType || 'ALL');
  const [billingStatus, setBillingStatus] = useState(initialFilters?.billingStatus || 'ALL');
  const [outcome, setOutcome] = useState(initialFilters?.outcome || 'ALL');
  const [searchField, setSearchField] = useState<NonNullable<CallFilterPreset['searchField']>>(initialFilters?.searchField || 'any');
  const [searchOp, setSearchOp] = useState<NonNullable<CallFilterPreset['searchOp']>>(initialFilters?.searchOp || 'contains');
  const [search, setSearch] = useState(initialFilters?.search || '');
  const [debouncedSearch, setDebouncedSearch] = useState(initialFilters?.search || '');
  const [startDate, setStartDate] = useState(initialFilters?.startDate || '');
  const [endDate, setEndDate] = useState(initialFilters?.endDate || '');
  const [minDur, setMinDur] = useState(initialFilters?.minDur !== undefined ? String(initialFilters.minDur) : '');

  // Independent finance charge filters (in PHP display units)
  const [minBaseCostPhp, setMinBaseCostPhp] = useState(centavosToPhpInput(initialFilters?.minBaseCost));
  const [maxBaseCostPhp, setMaxBaseCostPhp] = useState(centavosToPhpInput(initialFilters?.maxBaseCost));
  const [minSubtotalPhp, setMinSubtotalPhp] = useState(
    centavosToPhpInput(initialFilters?.minSubtotal ?? initialFilters?.minCost)
  );
  const [maxSubtotalPhp, setMaxSubtotalPhp] = useState(centavosToPhpInput(initialFilters?.maxSubtotal));
  const [minTotalWithTaxPhp, setMinTotalWithTaxPhp] = useState(centavosToPhpInput(initialFilters?.minTotalWithTax));
  const [maxTotalWithTaxPhp, setMaxTotalWithTaxPhp] = useState(centavosToPhpInput(initialFilters?.maxTotalWithTax));

  // Drill-through scope filters
  const [departmentId, setDepartmentId] = useState<number | 'unassigned' | null>(initialFilters?.departmentId ?? null);
  const [departmentName, setDepartmentName] = useState<string>(initialFilters?.departmentName || '');
  const [billingPeriodId, setBillingPeriodId] = useState<number | null>(initialFilters?.billingPeriodId ?? null);
  const [periodLabel, setPeriodLabel] = useState<string>(initialFilters?.periodLabel || '');
  const [overrideSiteId, setOverrideSiteId] = useState<number | null>(initialFilters?.siteId ?? null);
  const [trunkKey, setTrunkKey] = useState<string>(initialFilters?.trunkKey || '');
  const [trunkLabel, setTrunkLabel] = useState<string>(initialFilters?.trunkLabel || '');
  const [scopeLabel, setScopeLabel] = useState<string>(initialFilters?.scopeLabel || '');
  const [defaultDrawerTab, setDefaultDrawerTab] = useState<CallFilterPreset['defaultDrawerTab']>(initialFilters?.defaultDrawerTab);

  const [afterHoursOnly, setAfterHoursOnly] = useState(Boolean(initialFilters?.afterHours));
  const [sortBy, setSortBy] = useState<SortKey>('started_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Unknown Extensions view state
  const [unknownExceptionType, setUnknownExceptionType] = useState<'ALL' | 'missing_directory' | 'unassigned_on_date'>('ALL');
  const [unknownStatusFilter, setUnknownStatusFilter] = useState<'active' | 'resolved' | 'all'>('active');
  const [unknownCalls, setUnknownCalls] = useState<UnknownExtensionCallRow[]>([]);
  const [unknownSummary, setUnknownSummary] = useState({
    totalCalls: 0,
    missingDirectoryCalls: 0,
    unassignedOnDateCalls: 0,
    distinctExtensions: 0,
  });
  const [unknownRegistrySummary, setUnknownRegistrySummary] = useState({
    unassignedCount: 0,
    resolvedCount: 0,
    activeCallCount: 0,
  });
  const [unknownRegistry, setUnknownRegistry] = useState<UnknownExtensionRegistryItem[]>([]);
  const [unknownByExtension, setUnknownByExtension] = useState<UnknownExtensionSummaryItem[]>([]);
  const [unknownEmployees, setUnknownEmployees] = useState<Array<{ id: number; full_name: string; employee_code: string }>>([]);
  const [quickAssignSelection, setQuickAssignSelection] = useState<Record<string, string>>({});
  const [assigningUnknownKey, setAssigningUnknownKey] = useState<string | null>(null);
  const [unknownNotice, setUnknownNotice] = useState('');
  const [unknownTotal, setUnknownTotal] = useState(0);
  const [unknownPage, setUnknownPage] = useState(1);

  // Shared org reference data for inline tagging modals
  const [orgRef, setOrgRef] = useState<OrgRefData>({
    sites: [],
    departments: [],
    costCenters: [],
    employees: [],
    trunkGroups: [],
  });
  const [assignExtTarget, setAssignExtTarget] = useState<UnknownExtensionRegistryItem | null>(null);
  const [tagTrunkTarget, setTagTrunkTarget] = useState<UnknownTrunkItem | null>(null);
  const [tagAccountCodeTarget, setTagAccountCodeTarget] = useState<UnknownAccountCodeItem | null>(null);

  // Unknown Trunks state
  const [unknownTrunks, setUnknownTrunks] = useState<UnknownTrunkItem[]>([]);
  const [unknownTrunksSummary, setUnknownTrunksSummary] = useState({
    distinctTrunks: 0,
    totalCalls: 0,
    totalDurationSec: 0,
    totalChargeCentavos: 0,
  });
  const [unknownTrunksTotal, setUnknownTrunksTotal] = useState(0);
  const [unknownTrunksPage, setUnknownTrunksPage] = useState(1);

  // Unknown Account Codes state
  const [unknownAccountCodes, setUnknownAccountCodes] = useState<UnknownAccountCodeItem[]>([]);
  const [unknownAccountCodesSummary, setUnknownAccountCodesSummary] = useState({
    distinctCodes: 0,
    totalCalls: 0,
    totalDurationSec: 0,
    totalChargeCentavos: 0,
  });
  const [unknownAccountCodesTotal, setUnknownAccountCodesTotal] = useState(0);
  const [unknownAccountCodesPage, setUnknownAccountCodesPage] = useState(1);

  // Zero Usage view state
  const [zeroSilenceFilter, setZeroSilenceFilter] = useState<'ALL' | 'genuine' | 'gap'>('ALL');
  const [zeroRows, setZeroRows] = useState<ZeroUsageExtensionRow[]>([]);
  const [zeroSiteGaps, setZeroSiteGaps] = useState<SiteCollectionGap[]>([]);
  const [zeroPeriod, setZeroPeriod] = useState<{ start: string; end: string }>({ start: '', end: '' });
  const [zeroSummary, setZeroSummary] = useState({
    totalAssignedInventory: 0,
    zeroUsageCount: 0,
    genuineZeroUsageCount: 0,
    collectionGapCount: 0,
    sitesWithGapsCount: 0,
  });
  const [zeroTotal, setZeroTotal] = useState(0);
  const [zeroPage, setZeroPage] = useState(1);

  const [exportOpen, setExportOpen] = useState(false);
  const [exportingAll, setExportingAll] = useState(false);
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);
  const [mobileSummaryExpanded, setMobileSummaryExpanded] = useState(false);
  const [columnsMenuOpen, setColumnsMenuOpen] = useState(false);
  const [density, setDensity] = useState<'comfortable' | 'compact'>('comfortable');
  const [visibleColumns, setVisibleColumns] = useState<Record<OptionalColumnKey, boolean>>({
    destination: true,
    tariff: true,
    carrier_cost: true,
    subtotal: true,
  });
  const [copyNotice, setCopyNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [selectedCallId, setSelectedCallId] = useState<number | null>(null);

  useEffect(() => {
    if (!initialFilters) return;
    setViewMode(initialFilters.view || 'calls');
    setDirection(initialFilters.direction || 'ALL');
    setDestType(initialFilters.destinationType || 'ALL');
    setBillingStatus(initialFilters.billingStatus || 'ALL');
    setOutcome(initialFilters.outcome || 'ALL');
    setSearchField(initialFilters.searchField || 'any');
    setSearchOp(initialFilters.searchOp || 'contains');
    setSearch(initialFilters.search || '');
    setDebouncedSearch(initialFilters.search || '');
    setStartDate(initialFilters.startDate || '');
    setEndDate(initialFilters.endDate || '');
    setMinDur(initialFilters.minDur !== undefined ? String(initialFilters.minDur) : '');
    setMinBaseCostPhp(centavosToPhpInput(initialFilters.minBaseCost));
    setMaxBaseCostPhp(centavosToPhpInput(initialFilters.maxBaseCost));
    setMinSubtotalPhp(centavosToPhpInput(initialFilters.minSubtotal ?? initialFilters.minCost));
    setMaxSubtotalPhp(centavosToPhpInput(initialFilters.maxSubtotal));
    setMinTotalWithTaxPhp(centavosToPhpInput(initialFilters.minTotalWithTax));
    setMaxTotalWithTaxPhp(centavosToPhpInput(initialFilters.maxTotalWithTax));
    setDepartmentId(initialFilters.departmentId ?? null);
    setDepartmentName(initialFilters.departmentName || '');
    setBillingPeriodId(initialFilters.billingPeriodId ?? null);
    setPeriodLabel(initialFilters.periodLabel || '');
    setOverrideSiteId(initialFilters.siteId ?? null);
    setTrunkKey(initialFilters.trunkKey || '');
    setTrunkLabel(initialFilters.trunkLabel || '');
    setScopeLabel(initialFilters.scopeLabel || '');
    setDefaultDrawerTab(initialFilters.defaultDrawerTab);
    setAfterHoursOnly(Boolean(initialFilters.afterHours));
  }, [initialFilters]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const copyNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (calls.length === 0 && exportOpen) {
      setExportOpen(false);
    }
  }, [calls.length, exportOpen]);

  async function loadCalls(targetPage = page) {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        page: String(targetPage),
        limit: '25',
        direction,
        destinationType: destType,
        billingStatus,
        outcome,
        sortBy,
        sortDir,
      });
      if (overrideSiteId) {
        qs.set('siteId', String(overrideSiteId));
      } else if (siteFilter !== 'all') {
        qs.set('siteId', siteFilter);
      }
      if (departmentId !== null) qs.set('departmentId', String(departmentId));
      if (billingPeriodId !== null) qs.set('billingPeriodId', String(billingPeriodId));
      if (trunkKey) qs.set('trunkKey', trunkKey);
      if (debouncedSearch.trim()) {
        qs.set('search', debouncedSearch.trim());
        qs.set('searchField', searchField);
        qs.set('searchOp', searchOp);
      }
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (minDur.trim() !== '' && /^\d+$/.test(minDur.trim())) qs.set('minDur', minDur.trim());

      const minBaseC = phpInputToCentavos(minBaseCostPhp);
      const maxBaseC = phpInputToCentavos(maxBaseCostPhp);
      const minSubC = phpInputToCentavos(minSubtotalPhp);
      const maxSubC = phpInputToCentavos(maxSubtotalPhp);
      const minTotC = phpInputToCentavos(minTotalWithTaxPhp);
      const maxTotC = phpInputToCentavos(maxTotalWithTaxPhp);
      if (minBaseC !== null) qs.set('minBaseCost', minBaseC);
      if (maxBaseC !== null) qs.set('maxBaseCost', maxBaseC);
      if (minSubC !== null) qs.set('minSubtotal', minSubC);
      if (maxSubC !== null) qs.set('maxSubtotal', maxSubC);
      if (minTotC !== null) qs.set('minTotalWithTax', minTotC);
      if (maxTotC !== null) qs.set('maxTotalWithTax', maxTotC);
      if (afterHoursOnly) qs.set('afterHours', '1');

      const res = await apiFetch<{
        items: CallRecordRow[];
        total: number;
        page: number;
        directionCounts?: { ALL: number; OUTBOUND: number; INBOUND: number; INTERNAL: number };
        directionSummary?: CallDirectionSummary;
      }>(`/api/v1/calls?${qs}`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setCalls(res.items);
      setTotal(res.total);
      setPage(res.page);
      if (res.directionCounts) {
        setDirectionCounts(res.directionCounts);
      }
      if (res.directionSummary) {
        setDirectionSummary(res.directionSummary);
      } else if (res.directionCounts) {
        setDirectionSummary({
          ALL: { ...EMPTY_BUCKET, count: res.directionCounts.ALL },
          OUTBOUND: { ...EMPTY_BUCKET, count: res.directionCounts.OUTBOUND },
          INBOUND: { ...EMPTY_BUCKET, count: res.directionCounts.INBOUND },
          INTERNAL: { ...EMPTY_BUCKET, count: res.directionCounts.INTERNAL },
        });
      }
      setSummaryLoaded(true);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load call records');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }

  async function loadUnknownExtensions(targetPage = unknownPage) {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        view: 'unknown_extensions',
        page: String(targetPage),
        limit: '25',
        exceptionType: unknownExceptionType,
        statusFilter: unknownStatusFilter,
      });
      if (overrideSiteId) {
        qs.set('siteId', String(overrideSiteId));
      } else if (siteFilter !== 'all') {
        qs.set('siteId', siteFilter);
      }
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());

      const res = await apiFetch<{
        summary: {
          totalCalls: number;
          missingDirectoryCalls: number;
          unassignedOnDateCalls: number;
          distinctExtensions: number;
        };
        registrySummary?: {
          unassignedCount: number;
          resolvedCount: number;
          activeCallCount: number;
        };
        registry?: UnknownExtensionRegistryItem[];
        summaryByExtension: UnknownExtensionSummaryItem[];
        items: UnknownExtensionCallRow[];
        total: number;
        page: number;
      }>(`/api/v1/calls/exceptions?${qs}`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setUnknownSummary(res.summary);
      setUnknownRegistrySummary(
        res.registrySummary ?? {
          unassignedCount: 0,
          resolvedCount: 0,
          activeCallCount: 0,
        }
      );
      setUnknownRegistry(res.registry ?? []);
      setUnknownByExtension(res.summaryByExtension ?? []);
      setUnknownCalls(res.items);
      setUnknownTotal(res.total);
      setUnknownPage(res.page);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load unknown extension exceptions');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }

  async function loadOrgRef() {
    if (!canManageInfra && !canManageBilling) return;
    try {
      const res = await apiFetch<{
        sites?: Array<{ id: number; name: string }>;
        departments?: Array<{ id: number; name: string; site_id: number | null }>;
        costCenters?: Array<{ id: number; code: string; name: string; department_id: number | null }>;
        employees?: Array<{ id: number; full_name: string; employee_code: string }>;
        trunkGroups?: Array<{ id: number; pbx_id: number; group_code: string; name: string; trunk_type: string }>;
      }>('/api/v1/organization');
      if (!mountedRef.current) return;
      setUnknownEmployees(res.employees ?? []);
      setOrgRef({
        sites: res.sites ?? [],
        departments: res.departments ?? [],
        costCenters: res.costCenters ?? [],
        employees: res.employees ?? [],
        trunkGroups: res.trunkGroups ?? [],
      });
    } catch {
      // Keep existing cached org ref data
    }
  }

  async function loadUnknownTrunks(targetPage = unknownTrunksPage) {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        view: 'unknown_trunks',
        page: String(targetPage),
        limit: '25',
      });
      if (overrideSiteId) {
        qs.set('siteId', String(overrideSiteId));
      } else if (siteFilter !== 'all') {
        qs.set('siteId', siteFilter);
      }
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());

      const res = await apiFetch<{
        summary: {
          distinctTrunks: number;
          totalCalls: number;
          totalDurationSec: number;
          totalChargeCentavos: number;
        };
        items: UnknownTrunkItem[];
        total: number;
        page: number;
      }>(`/api/v1/calls/exceptions?${qs}`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setUnknownTrunksSummary(res.summary);
      setUnknownTrunks(res.items ?? []);
      setUnknownTrunksTotal(res.total ?? 0);
      setUnknownTrunksPage(res.page ?? 1);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load unknown trunks');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }

  async function loadUnknownAccountCodes(targetPage = unknownAccountCodesPage) {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        view: 'unknown_account_codes',
        page: String(targetPage),
        limit: '25',
      });
      if (overrideSiteId) {
        qs.set('siteId', String(overrideSiteId));
      } else if (siteFilter !== 'all') {
        qs.set('siteId', siteFilter);
      }
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());

      const res = await apiFetch<{
        summary: {
          distinctCodes: number;
          totalCalls: number;
          totalDurationSec: number;
          totalChargeCentavos: number;
        };
        items: UnknownAccountCodeItem[];
        total: number;
        page: number;
      }>(`/api/v1/calls/exceptions?${qs}`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setUnknownAccountCodesSummary(res.summary);
      setUnknownAccountCodes(res.items ?? []);
      setUnknownAccountCodesTotal(res.total ?? 0);
      setUnknownAccountCodesPage(res.page ?? 1);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load unknown account codes');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (
      (viewMode === 'unknown_extensions' || viewMode === 'unknown_trunks' || viewMode === 'unknown_account_codes') &&
      (canManageInfra || canManageBilling)
    ) {
      void loadOrgRef();
    }
  }, [viewMode, canManageInfra, canManageBilling]);

  async function handleAssignUnknownExtension(item: UnknownExtensionRegistryItem, employeeIdStr: string) {
    if (!employeeIdStr || assigningUnknownKey !== null) return;
    const rowKey = `${item.pbxId}:${item.extensionNumber}`;
    setAssigningUnknownKey(rowKey);
    setErrorMsg('');
    setUnknownNotice('');
    try {
      const res = await apiFetch<{ assigned: boolean; extensionNumber: string; resolvedCallCount: number }>(
        '/api/v1/organization/unknown-extensions/assign',
        {
          method: 'POST',
          body: JSON.stringify({
            pbxId: item.pbxId,
            extensionNumber: item.extensionNumber,
            employeeId: Number(employeeIdStr),
          }),
        }
      );
      if (!mountedRef.current) return;
      const empName =
        unknownEmployees.find((e) => String(e.id) === employeeIdStr)?.full_name || 'selected employee';
      setQuickAssignSelection((prev) => {
        const next = { ...prev };
        delete next[rowKey];
        return next;
      });
      setUnknownNotice(
        `Assigned extension ${res.extensionNumber} (${item.pbxName}) to ${empName} and resolved ${res.resolvedCallCount} historical call(s).`
      );
      await loadUnknownExtensions(unknownPage);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to assign unknown extension.');
    } finally {
      if (mountedRef.current) setAssigningUnknownKey(null);
    }
  }

  async function loadZeroUsage(targetPage = zeroPage) {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        view: 'zero_usage',
        page: String(targetPage),
        limit: '25',
        silenceFilter: zeroSilenceFilter,
      });
      if (overrideSiteId) {
        qs.set('siteId', String(overrideSiteId));
      } else if (siteFilter !== 'all') {
        qs.set('siteId', siteFilter);
      }
      if (departmentId !== null) {
        qs.set('departmentId', String(departmentId));
      }
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());

      const res = await apiFetch<{
        periodStart: string;
        periodEnd: string;
        summary: {
          totalAssignedInventory: number;
          zeroUsageCount: number;
          genuineZeroUsageCount: number;
          collectionGapCount: number;
          sitesWithGapsCount: number;
        };
        siteGaps: SiteCollectionGap[];
        items: ZeroUsageExtensionRow[];
        total: number;
        page: number;
      }>(`/api/v1/calls/exceptions?${qs}`);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setZeroPeriod({ start: res.periodStart, end: res.periodEnd });
      setZeroSummary(res.summary);
      setZeroSiteGaps(res.siteGaps ?? []);
      setZeroRows(res.items);
      setZeroTotal(res.total);
      setZeroPage(res.page);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load zero usage inventory');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }

  const invalidDateRange = Boolean(startDate && endDate && startDate > endDate);

  useEffect(() => {
    if (invalidDateRange) {
      loadSeqRef.current += 1;
      setLoading(false);
      setErrorMsg('Start date cannot be after end date.');
      return;
    }
    if (viewMode === 'calls') {
      loadCalls(1);
    } else if (viewMode === 'unknown_extensions') {
      loadUnknownExtensions(1);
    } else if (viewMode === 'unknown_trunks') {
      loadUnknownTrunks(1);
    } else if (viewMode === 'unknown_account_codes') {
      loadUnknownAccountCodes(1);
    } else {
      loadZeroUsage(1);
    }
  }, [
    viewMode,
    direction,
    destType,
    billingStatus,
    outcome,
    siteFilter,
    overrideSiteId,
    departmentId,
    billingPeriodId,
    trunkKey,
    debouncedSearch,
    searchField,
    searchOp,
    startDate,
    endDate,
    minDur,
    minBaseCostPhp,
    maxBaseCostPhp,
    minSubtotalPhp,
    maxSubtotalPhp,
    minTotalWithTaxPhp,
    maxTotalWithTaxPhp,
    afterHoursOnly,
    sortBy,
    sortDir,
    unknownExceptionType,
    unknownStatusFilter,
    zeroSilenceFilter,
  ]);

  function handleClearScopeOnly() {
    setDepartmentId(null);
    setDepartmentName('');
    setBillingPeriodId(null);
    setPeriodLabel('');
    setOverrideSiteId(null);
    setTrunkKey('');
    setTrunkLabel('');
    setScopeLabel('');
    setDefaultDrawerTab(undefined);
    onClearInitialFilters?.();
  }

  function handleResetFilters() {
    setDirection('ALL');
    setDestType('ALL');
    setBillingStatus('ALL');
    setOutcome('ALL');
    setSearchField('any');
    setSearchOp('contains');
    setSearch('');
    setDebouncedSearch('');
    setStartDate('');
    setEndDate('');
    setMinDur('');
    setMinBaseCostPhp('');
    setMaxBaseCostPhp('');
    setMinSubtotalPhp('');
    setMaxSubtotalPhp('');
    setMinTotalWithTaxPhp('');
    setMaxTotalWithTaxPhp('');
    setDepartmentId(null);
    setDepartmentName('');
    setBillingPeriodId(null);
    setPeriodLabel('');
    setOverrideSiteId(null);
    setTrunkKey('');
    setTrunkLabel('');
    setScopeLabel('');
    setDefaultDrawerTab(undefined);
    setAfterHoursOnly(false);
    setUnknownExceptionType('ALL');
    setZeroSilenceFilter('ALL');
    onClearInitialFilters?.();
  }

  function handleSort(column: SortKey) {
    if (sortBy === column) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(column);
      setSortDir('desc');
    }
  }

  function buildExportRows() {
    const header = [
      'Timestamp',
      'Controller',
      'Primary Extension / Owner',
      'Calling Party',
      'Called Party',
      'Transferred / 3rd Party',
      'Destination',
      'Direction',
      'Category',
      'Outcome',
      'Billing',
      'Tariff Version',
      'Matched Rule',
      'Duration',
      'Carrier Cost PHP',
      'Subscriber Subtotal PHP',
      'VAT PHP',
      'Total With Tax PHP',
    ];
    const rows = calls.map((c) => [
      formatTimestamp(c.started_at, c.pbx_timezone),
      c.pbx_name,
      c.extension_display || c.employee_name || c.site_name,
      c.calling_party_display || c.calling_party,
      c.called_party_display || c.called_party,
      c.transferred_party_display || c.third_party_display || '',
      c.normalized_number || c.dialed_digits || '',
      c.direction,
      c.destination_type,
      c.outcome,
      c.billing_status,
      c.rate_version_name || '',
      c.matched_rule_name || '',
      formatDuration(c.total_duration_sec),
      (c.base_cost_centavos / 100).toFixed(2),
      (c.subscriber_charge_centavos / 100).toFixed(2),
      (c.tax_centavos / 100).toFixed(2),
      ((c.subscriber_charge_centavos + c.tax_centavos) / 100).toFixed(2),
    ]);
    return { header, rows };
  }

  function buildActiveCallsFilterQuery() {
    const qs = new URLSearchParams({
      direction,
      destinationType: destType,
      billingStatus,
      outcome,
      sortBy,
      sortDir,
    });
    if (overrideSiteId) {
      qs.set('siteId', String(overrideSiteId));
    } else if (siteFilter !== 'all') {
      qs.set('siteId', siteFilter);
    }
    if (departmentId !== null) qs.set('departmentId', String(departmentId));
    if (billingPeriodId !== null) qs.set('billingPeriodId', String(billingPeriodId));
    if (trunkKey) qs.set('trunkKey', trunkKey);
    if (debouncedSearch.trim()) {
      qs.set('search', debouncedSearch.trim());
      qs.set('searchField', searchField);
      qs.set('searchOp', searchOp);
    }
    if (startDate) qs.set('startDate', startDate);
    if (endDate) qs.set('endDate', endDate);
    if (minDur.trim() !== '' && /^\d+$/.test(minDur.trim())) qs.set('minDur', minDur.trim());
    const minBaseC = phpInputToCentavos(minBaseCostPhp);
    const maxBaseC = phpInputToCentavos(maxBaseCostPhp);
    const minSubC = phpInputToCentavos(minSubtotalPhp);
    const maxSubC = phpInputToCentavos(maxSubtotalPhp);
    const minTotC = phpInputToCentavos(minTotalWithTaxPhp);
    const maxTotC = phpInputToCentavos(maxTotalWithTaxPhp);
    if (minBaseC !== null) qs.set('minBaseCost', minBaseC);
    if (maxBaseC !== null) qs.set('maxBaseCost', maxBaseC);
    if (minSubC !== null) qs.set('minSubtotal', minSubC);
    if (maxSubC !== null) qs.set('maxSubtotal', maxSubC);
    if (minTotC !== null) qs.set('minTotalWithTax', minTotC);
    if (maxTotC !== null) qs.set('maxTotalWithTax', maxTotC);
    if (afterHoursOnly) qs.set('afterHours', '1');
    return qs;
  }

  function handleDownloadCsv() {
    const { header, rows } = buildExportRows();
    const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(escapeCsvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smdr_calls_page_${page}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleDownloadAllFilteredCsv() {
    if (exportingAll || total === 0 || invalidDateRange) return;
    setExportingAll(true);
    setErrorMsg('');
    try {
      const qs = buildActiveCallsFilterQuery();
      await apiDownload(`/api/v1/calls/export?${qs}`, `smdr-calls-${getLocalIsoDate()}.csv`);
      if (!mountedRef.current) return;
      setCopyNotice(`Exported all ${total.toLocaleString()} filtered call record(s) to CSV.`);
      if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
      copyNoticeTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopyNotice('');
      }, 3000);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to export filtered calls');
    } finally {
      if (mountedRef.current) setExportingAll(false);
    }
  }

  async function handleCopyFormat(fmt: 'csv' | 'tsv' | 'json') {
    if (calls.length === 0) return;
    let payload = '';
    if (fmt === 'json') {
      payload = JSON.stringify(calls, null, 2);
    } else {
      const { header, rows } = buildExportRows();
      const sep = fmt === 'tsv' ? '\t' : ',';
      payload = [header, ...rows]
        .map((r) => r.map((cell) => (fmt === 'csv' ? escapeCsvCell(cell) : escapeTsvCell(cell))).join(sep))
        .join('\n');
    }
    try {
      await navigator.clipboard.writeText(payload);
      if (!mountedRef.current) return;
      setErrorMsg('');
      setCopyNotice(`Copied ${calls.length} rows as ${fmt.toUpperCase()} to clipboard.`);
      if (copyNoticeTimerRef.current) clearTimeout(copyNoticeTimerRef.current);
      copyNoticeTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopyNotice('');
      }, 2500);
    } catch {
      if (!mountedRef.current) return;
      setCopyNotice('');
      setErrorMsg('Clipboard write unavailable in this context.');
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / 25));
  const unknownTotalPages = Math.max(1, Math.ceil(unknownTotal / 25));
  const unknownTrunksTotalPages = Math.max(1, Math.ceil(unknownTrunksTotal / 25));
  const unknownAccountCodesTotalPages = Math.max(1, Math.ceil(unknownAccountCodesTotal / 25));
  const zeroTotalPages = Math.max(1, Math.ceil(zeroTotal / 25));

  const hasFinanceFilters =
    minBaseCostPhp !== '' ||
    maxBaseCostPhp !== '' ||
    minSubtotalPhp !== '' ||
    maxSubtotalPhp !== '' ||
    minTotalWithTaxPhp !== '' ||
    maxTotalWithTaxPhp !== '';

  const hasDrillScope =
    departmentId !== null || billingPeriodId !== null || overrideSiteId !== null || trunkKey !== '';

  const hasFilters =
    direction !== 'ALL' ||
    destType !== 'ALL' ||
    billingStatus !== 'ALL' ||
    outcome !== 'ALL' ||
    search.trim() !== '' ||
    startDate !== '' ||
    endDate !== '' ||
    minDur !== '' ||
    hasFinanceFilters ||
    hasDrillScope ||
    afterHoursOnly;

  function renderSortHeader(label: string, col: SortKey, alignRight = false) {
    const active = sortBy === col;
    return (
      <button
        type="button"
        onClick={() => handleSort(col)}
        className={`inline-flex items-center gap-1 font-medium hover:text-slate-900 dark:hover:text-slate-100 ${
          alignRight ? 'ml-auto' : ''
        }`}
      >
        <span>{label}</span>
        {active && (sortDir === 'desc' ? <ArrowDown className="w-3 h-3" /> : <ArrowUp className="w-3 h-3" />)}
      </button>
    );
  }

  const allTotalWithTaxCentavos =
    directionSummary.ALL.subscriberChargeCentavos + directionSummary.ALL.taxCentavos;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Call Records</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Correlated calls, extension directory exceptions, zero-usage inventory audit, and independent finance charge filtering.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
          <div
            className="glass-seg max-w-full overflow-x-auto flex-nowrap"
            role="tablist"
            aria-label="Call Records views"
            onKeyDown={(e) =>
              handleTabListKeyDown(
                e,
                ['calls', 'unknown_extensions', 'unknown_trunks', 'unknown_account_codes', 'zero_usage'] as const,
                viewMode,
                (next) => {
                  if (next !== viewMode) setUnknownNotice('');
                  setViewMode(next);
                }
              )
            }
          >
            {(
              [
                ['calls', 'All Calls'],
                ['unknown_extensions', 'Unknown Extensions'],
                ['unknown_trunks', 'Unknown Trunks'],
                ['unknown_account_codes', 'Unknown Codes'],
                ['zero_usage', 'Zero Usage'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={viewMode === id}
                tabIndex={viewMode === id ? 0 : -1}
                onClick={() => {
                  if (id !== viewMode) setUnknownNotice('');
                  setViewMode(id);
                }}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => {
              if (invalidDateRange) {
                setErrorMsg('Start date cannot be after end date.');
                return;
              }
              if (viewMode === 'calls') loadCalls(page);
              else if (viewMode === 'unknown_extensions') loadUnknownExtensions(unknownPage);
              else if (viewMode === 'unknown_trunks') loadUnknownTrunks(unknownTrunksPage);
              else if (viewMode === 'unknown_account_codes') loadUnknownAccountCodes(unknownAccountCodesPage);
              else loadZeroUsage(zeroPage);
            }}
            disabled={loading || invalidDateRange}
            className="glass-btn-secondary p-2 shrink-0 disabled:opacity-60"
            title="Refresh active view"
            aria-label="Refresh active view"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {viewMode === 'calls' && (
            <button
              type="button"
              onClick={() => setExportOpen((o) => !o)}
              disabled={calls.length === 0}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export</span>
            </button>
          )}
        </div>
      </div>

      {hasDrillScope && viewMode === 'calls' && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-[14px] flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-slate-800 dark:text-slate-200">
            <span className="font-semibold">Drill-through scope:</span>
            {scopeLabel && <span>{scopeLabel}</span>}
            {departmentId !== null && (
              <span>
                Department:{' '}
                <strong>{departmentId === 'unassigned' ? 'Unassigned' : departmentName || `#${departmentId}`}</strong>
              </span>
            )}
            {billingPeriodId !== null && (
              <span>
                Period: <strong>{periodLabel || `#${billingPeriodId}`}</strong>
              </span>
            )}
            {trunkKey && (
              <span>
                Trunk: <strong>{trunkLabel || trunkKey}</strong>
              </span>
            )}
            <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400">
              · {total.toLocaleString()} calls · Carrier {formatPhp(directionSummary.ALL.baseCostCentavos)} · Subtotal{' '}
              {formatPhp(directionSummary.ALL.subscriberChargeCentavos)} · VAT{' '}
              {formatPhp(directionSummary.ALL.taxCentavos)} · Incl. VAT {formatPhp(allTotalWithTaxCentavos)}
            </span>
          </div>
          <button
            type="button"
            onClick={handleClearScopeOnly}
            className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium whitespace-nowrap"
          >
            <X className="w-3 h-3" />
            <span>Clear scope</span>
          </button>
        </div>
      )}

      {viewMode === 'calls' && exportOpen && calls.length > 0 && (
        <div className="glass-panel p-3.5 flex flex-wrap items-center justify-between gap-3 ui-notice-enter">
          <div className="text-xs text-slate-700 dark:text-slate-300">
            Export {calls.length} visible row(s) on page {page}, or all {total.toLocaleString()} filtered calls:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleCopyFormat('csv')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy CSV</span>
            </button>
            <button
              type="button"
              onClick={() => handleCopyFormat('tsv')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy Excel TSV</span>
            </button>
            <button
              type="button"
              onClick={() => handleCopyFormat('json')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy JSON</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadCsv}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>This page CSV</span>
            </button>
            <button
              type="button"
              disabled={exportingAll || total === 0 || invalidDateRange}
              onClick={() => void handleDownloadAllFilteredCsv()}
              className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold whitespace-nowrap disabled:opacity-60"
            >
              <Download className="w-3.5 h-3.5" />
              <span>
                {exportingAll
                  ? 'Exporting...'
                  : `Download all ${total.toLocaleString()} filtered calls`}
              </span>
            </button>
          </div>
        </div>
      )}

      {copyNotice && (
        <Notice variant="success" onDismiss={() => setCopyNotice('')}>
          {copyNotice}
        </Notice>
      )}

      {errorMsg && (
        <Notice variant="error" onDismiss={() => setErrorMsg('')}>
          {errorMsg}
        </Notice>
      )}

      {viewMode === 'calls' && (() => {
        const activeAdvancedFilters: Array<{ key: string; label: string; clear: () => void }> = [];
        if (searchField !== 'any') activeAdvancedFilters.push({ key: 'searchField', label: `Field: ${searchField}`, clear: () => setSearchField('any') });
        if (searchOp !== 'contains') activeAdvancedFilters.push({ key: 'searchOp', label: `Match: ${searchOp}`, clear: () => setSearchOp('contains') });
        if (destType !== 'ALL') activeAdvancedFilters.push({ key: 'destType', label: `Category: ${destType}`, clear: () => setDestType('ALL') });
        if (outcome !== 'ALL') activeAdvancedFilters.push({ key: 'outcome', label: `Outcome: ${outcome}`, clear: () => setOutcome('ALL') });
        if (billingStatus !== 'ALL') activeAdvancedFilters.push({ key: 'billingStatus', label: `Billing: ${billingStatus}`, clear: () => setBillingStatus('ALL') });
        if (startDate || endDate) activeAdvancedFilters.push({ key: 'dates', label: `Dates: ${startDate || '…'} → ${endDate || '…'}`, clear: () => { setStartDate(''); setEndDate(''); } });
        if (minDur.trim() !== '') activeAdvancedFilters.push({ key: 'minDur', label: `Min ${minDur}s`, clear: () => setMinDur('') });
        if (afterHoursOnly) activeAdvancedFilters.push({ key: 'afterHours', label: 'After hours', clear: () => setAfterHoursOnly(false) });
        if (minBaseCostPhp !== '' || maxBaseCostPhp !== '') activeAdvancedFilters.push({ key: 'baseCost', label: `Carrier ₱${minBaseCostPhp || '0'}–${maxBaseCostPhp || '∞'}`, clear: () => { setMinBaseCostPhp(''); setMaxBaseCostPhp(''); } });
        if (minSubtotalPhp !== '' || maxSubtotalPhp !== '') activeAdvancedFilters.push({ key: 'subtotal', label: `Subtotal ₱${minSubtotalPhp || '0'}–${maxSubtotalPhp || '∞'}`, clear: () => { setMinSubtotalPhp(''); setMaxSubtotalPhp(''); } });
        if (minTotalWithTaxPhp !== '' || maxTotalWithTaxPhp !== '') activeAdvancedFilters.push({ key: 'total', label: `Total ₱${minTotalWithTaxPhp || '0'}–${maxTotalWithTaxPhp || '∞'}`, clear: () => { setMinTotalWithTaxPhp(''); setMaxTotalWithTaxPhp(''); } });

        const totalFilterCount = activeAdvancedFilters.length + (direction !== 'ALL' ? 1 : 0) + (search.trim() !== '' ? 1 : 0);
        const cellPad = density === 'compact' ? 'px-3 py-1.5' : 'px-4 py-2.5';
        const visibleColCount =
          5 +
          (visibleColumns.destination ? 1 : 0) +
          (visibleColumns.tariff ? 1 : 0) +
          (visibleColumns.carrier_cost ? 1 : 0) +
          (visibleColumns.subtotal ? 1 : 0);

        return (
          <div className="flex flex-col gap-4">
            {/* Inbound / Outbound / Internal Call Summary: compact collapsible strip on mobile, full grid on md+ */}
            <div className="order-2 md:order-1">
              {loading && !summaryLoaded ? (
                <div className="hidden md:grid md:grid-cols-3 gap-3.5">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="glass-panel p-4 h-36 animate-pulse" />
                  ))}
                </div>
              ) : (
                <>
                  {/* Mobile compact summary chip row */}
                  <div className="md:hidden glass-panel px-3 py-2.5 flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 min-w-0 overflow-x-auto tabular-nums">
                      <span className="font-medium text-sky-700 dark:text-sky-300 whitespace-nowrap">
                        In {directionSummary.INBOUND.count.toLocaleString()}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] whitespace-nowrap">
                        Out {directionSummary.OUTBOUND.count.toLocaleString()}
                      </span>
                      <span className="text-slate-400">·</span>
                      <span className="font-medium text-indigo-700 dark:text-indigo-300 whitespace-nowrap">
                        Int {directionSummary.INTERNAL.count.toLocaleString()}
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-expanded={mobileSummaryExpanded}
                      onClick={() => setMobileSummaryExpanded((v) => !v)}
                      className="glass-btn-secondary px-2.5 py-1.5 min-h-[40px] rounded-[10px] inline-flex items-center gap-1 shrink-0 whitespace-nowrap"
                    >
                      <span>Summary</span>
                      <ChevronDown className={`w-3.5 h-3.5 transition-transform ${mobileSummaryExpanded ? 'rotate-180' : ''}`} />
                    </button>
                  </div>

                  <div className={`${mobileSummaryExpanded ? 'grid mt-2.5' : 'hidden'} md:grid grid-cols-1 md:grid-cols-3 gap-3.5`}>
                    {(
                      [
                        {
                          key: 'INBOUND',
                          label: 'Inbound Calls',
                          icon: PhoneIncoming,
                          iconColor: 'text-sky-700 dark:text-sky-300',
                          barColor: darkMode ? '#38bdf8' : '#0284c7',
                        },
                        {
                          key: 'OUTBOUND',
                          label: 'Outbound Calls',
                          icon: PhoneOutgoing,
                          iconColor: 'text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]',
                          barColor: accentHex,
                        },
                        {
                          key: 'INTERNAL',
                          label: 'Internal Calls',
                          icon: ArrowLeftRight,
                          iconColor: 'text-indigo-700 dark:text-indigo-300',
                          barColor: darkMode ? '#a78bfa' : '#6366f1',
                        },
                      ] as const
                    ).map(({ key, label, icon: Icon, iconColor, barColor }) => {
                      const bucket = directionSummary[key];
                      const totalAll = directionSummary.ALL.count;
                      const shareNum = totalAll > 0 ? (bucket.count / totalAll) * 100 : 0;
                      const sharePct = shareNum.toFixed(1);
                      const answerRate = bucket.count > 0 ? Math.round((bucket.answeredCount / bucket.count) * 100) : 0;
                      const avgSec = bucket.count > 0 ? Math.round(bucket.durationSec / bucket.count) : 0;
                      const missedCount = Math.max(0, bucket.count - bucket.answeredCount);
                      const active = direction === key;

                      return (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setDirection((prev) => (prev === key ? 'ALL' : key))}
                          className={`glass-panel p-4 text-left transition-all cursor-pointer ${
                            active
                              ? 'ring-2 ring-[var(--accent-primary)]/70 bg-white/80 dark:bg-slate-900/70'
                              : 'hover:bg-white/75 dark:hover:bg-white/[0.06]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-7 h-7 rounded-lg bg-slate-900/5 dark:bg-white/10 flex items-center justify-center shrink-0">
                                <Icon className={`w-3.5 h-3.5 ${iconColor}`} />
                              </span>
                              <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">{label}</span>
                            </div>
                            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: barColor }} />
                              {active ? `Filtered · ${sharePct}%` : `${sharePct}% share`}
                            </span>
                          </div>

                          <div className="mt-2.5 flex items-baseline justify-between gap-2">
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100">
                                {bucket.count.toLocaleString()}
                              </span>
                              <span className="text-xs text-slate-500 dark:text-slate-400">calls</span>
                            </div>
                            <span className="text-xs font-medium font-mono tabular-nums text-slate-600 dark:text-slate-300">
                              {bucket.answeredCount.toLocaleString()} ans · {answerRate}% ASR
                            </span>
                          </div>

                          <div className="mt-2 h-1.5 w-full rounded-full overflow-hidden bg-slate-200/80 dark:bg-white/[0.08]">
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{
                                width: `${Math.min(100, Math.max(bucket.count > 0 ? 4 : 0, answerRate))}%`,
                                backgroundColor: barColor,
                              }}
                            />
                          </div>

                          <div className="mt-3 pt-2.5 border-t border-slate-200/60 dark:border-white/10 grid grid-cols-2 gap-3 text-xs">
                            <div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">Talk Time</div>
                              <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                                {formatDuration(bucket.durationSec)}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                Avg {formatDuration(avgSec)}
                              </div>
                            </div>
                            <div className="text-right">
                              {key === 'OUTBOUND' || bucket.subscriberChargeCentavos > 0 ? (
                                <>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Incl. VAT / Subtotal</div>
                                  <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                                    {formatPhp(bucket.subscriberChargeCentavos + bucket.taxCentavos)}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                    Base {formatPhp(bucket.baseCostCentavos)} · Sub {formatPhp(bucket.subscriberChargeCentavos)}
                                  </div>
                                </>
                              ) : (
                                <>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Unanswered / Other</div>
                                  <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                                    {missedCount.toLocaleString()}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400">No PSTN toll charge</div>
                                </>
                              )}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            {/* Tightened Filter Bar */}
            <div className="order-1 md:order-2 glass-panel p-3.5 md:p-4 space-y-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    aria-label="Search call records"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        if (debouncedSearch !== search) {
                          setDebouncedSearch(search);
                        } else if (!invalidDateRange) {
                          loadCalls(1);
                        } else {
                          setErrorMsg('Start date cannot be after end date.');
                        }
                      }
                    }}
                    placeholder="Search extension, party, employee, or Call ID..."
                    className="glass-input w-full pl-9 pr-8 py-1.5 text-xs"
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => setSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      aria-label="Clear search"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="glass-seg overflow-x-auto max-w-full" role="group" aria-label="Call direction filter">
                  {(
                    [
                      ['ALL', 'All', directionCounts.ALL],
                      ['OUTBOUND', 'Outbound', directionCounts.OUTBOUND],
                      ['INBOUND', 'Inbound', directionCounts.INBOUND],
                      ['INTERNAL', 'Internal', directionCounts.INTERNAL],
                    ] as const
                  ).map(([d, label, count]) => (
                    <button
                      key={d}
                      type="button"
                      aria-pressed={direction === d}
                      onClick={() => setDirection(d)}
                      className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
                    >
                      {label} <span className="opacity-65 ml-1 tabular-nums">{count}</span>
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  aria-expanded={advancedFiltersOpen}
                  onClick={() => setAdvancedFiltersOpen((o) => !o)}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>{totalFilterCount > 0 ? `Filters (${totalFilterCount})` : 'Filters'}</span>
                </button>

                {hasFilters && (
                  <button
                    type="button"
                    onClick={handleResetFilters}
                    className="glass-btn-secondary px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0"
                  >
                    Reset
                  </button>
                )}
              </div>

              {/* Removable active filter chips */}
              {activeAdvancedFilters.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeAdvancedFilters.map((chip) => (
                    <button
                      key={chip.key}
                      type="button"
                      onClick={chip.clear}
                      className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[9px] text-[11px] font-medium"
                      title={`Remove filter ${chip.label}`}
                    >
                      <span>{chip.label}</span>
                      <X className="w-3 h-3" />
                    </button>
                  ))}
                </div>
              )}

              {/* Collapsible Advanced Filters Panel */}
              {advancedFiltersOpen && (
                <div className="pt-3 border-t border-slate-200/60 dark:border-white/10 space-y-3">
                  {/* Date Presets + Date Range */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400 mr-1">Date presets:</span>
                    {(
                      [
                        ['today', 'Today'],
                        ['yesterday', 'Yesterday'],
                        ['this_month', 'This month'],
                        ['last_month', 'Last month'],
                      ] as const
                    ).map(([presetId, label]) => (
                      <button
                        key={presetId}
                        type="button"
                        onClick={() => {
                          const r = getDatePresetRange(presetId);
                          setStartDate(r.start);
                          setEndDate(r.end);
                        }}
                        className="glass-btn-secondary px-2.5 py-1 text-[11px] font-medium rounded-[9px] whitespace-nowrap"
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 text-xs">
                    <select
                      value={searchField}
                      onChange={(e) => setSearchField(e.target.value as NonNullable<CallFilterPreset['searchField']>)}
                      aria-label="Search field"
                      className="glass-input px-2.5 py-1.5 text-xs"
                    >
                      <option value="any">Field: Any</option>
                      <option value="ext">Extension</option>
                      <option value="party">Dialed / Party</option>
                      <option value="emp">Employee</option>
                      <option value="acct">Account Code</option>
                      <option value="cid">Call ID</option>
                    </select>

                    <select
                      value={searchOp}
                      onChange={(e) => setSearchOp(e.target.value as NonNullable<CallFilterPreset['searchOp']>)}
                      aria-label="Search match operator"
                      className="glass-input px-2.5 py-1.5 text-xs"
                    >
                      <option value="contains">Contains</option>
                      <option value="starts">Starts with</option>
                      <option value="ends">Ends with</option>
                      <option value="exact">Exact</option>
                    </select>

                    <select
                      value={destType}
                      onChange={(e) => setDestType(e.target.value)}
                      aria-label="Destination category"
                      className="glass-input px-2.5 py-1.5 text-xs"
                    >
                      <option value="ALL">All Categories</option>
                      <option value="LOCAL">Local</option>
                      <option value="NDD">NDD</option>
                      <option value="MOBILE">Mobile</option>
                      <option value="IDD">IDD</option>
                      <option value="TOLL_FREE">Toll-Free</option>
                      <option value="PRIVATE_NETWORK">Internal / Tie</option>
                      <option value="INVALID">Invalid</option>
                    </select>

                    <select
                      value={outcome}
                      onChange={(e) => setOutcome(e.target.value)}
                      aria-label="Call outcome"
                      className="glass-input px-2.5 py-1.5 text-xs"
                    >
                      <option value="ALL">All Outcomes</option>
                      <option value="ANSWERED">Answered</option>
                      <option value="NOT_ANSWERED">All Unanswered / Failed</option>
                      <option value="UNANSWERED">Unanswered</option>
                      <option value="BUSY">Busy</option>
                      <option value="FAILED">Failed</option>
                      <option value="TOLL_DENIED">Toll Denied</option>
                      <option value="DND">DND</option>
                    </select>

                    <select
                      value={billingStatus}
                      onChange={(e) => setBillingStatus(e.target.value)}
                      aria-label="Billing state"
                      className="glass-input px-2.5 py-1.5 text-xs"
                    >
                      <option value="ALL">All Billing States</option>
                      <option value="RATED">Rated</option>
                      <option value="FREE">Free</option>
                      <option value="UNRATED">Unrated</option>
                    </select>

                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                      <label htmlFor="calls-start-date">From</label>
                      <input
                        id="calls-start-date"
                        type="date"
                        aria-label="Start date (YYYY-MM-DD)"
                        title="Format: YYYY-MM-DD"
                        value={startDate}
                        onChange={(e) => setStartDate(e.target.value)}
                        className="glass-input px-2 py-1 text-xs font-mono"
                      />
                      <label htmlFor="calls-end-date">To</label>
                      <input
                        id="calls-end-date"
                        type="date"
                        aria-label="End date (YYYY-MM-DD)"
                        title="Format: YYYY-MM-DD"
                        value={endDate}
                        onChange={(e) => setEndDate(e.target.value)}
                        className="glass-input px-2 py-1 text-xs font-mono"
                      />
                      <span className="text-[10px] text-slate-500 dark:text-slate-400">YYYY-MM-DD</span>
                    </div>

                    <input
                      type="number"
                      min={0}
                      value={minDur}
                      onChange={(e) => setMinDur(e.target.value)}
                      placeholder="Min sec"
                      aria-label="Minimum duration seconds"
                      className="glass-input w-24 px-2.5 py-1.5 text-xs font-mono tabular-nums"
                    />
                  </div>

                  {/* Independent Finance Amount Filters */}
                  <div className="pt-2.5 border-t border-slate-200/60 dark:border-white/10 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap w-28 shrink-0">
                        Carrier Cost (₱)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={minBaseCostPhp}
                        onChange={(e) => setMinBaseCostPhp(e.target.value)}
                        placeholder="Min"
                        aria-label="Min carrier cost PHP"
                        className="glass-input w-full min-w-0 px-2 py-1 text-xs font-mono tabular-nums"
                      />
                      <span className="text-slate-400">–</span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={maxBaseCostPhp}
                        onChange={(e) => setMaxBaseCostPhp(e.target.value)}
                        placeholder="Max"
                        aria-label="Max carrier cost PHP"
                        className="glass-input w-full min-w-0 px-2 py-1 text-xs font-mono tabular-nums"
                      />
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap w-32 shrink-0">
                        Subscriber Sub. (₱)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={minSubtotalPhp}
                        onChange={(e) => setMinSubtotalPhp(e.target.value)}
                        placeholder="Min"
                        aria-label="Min subscriber subtotal PHP"
                        className="glass-input w-full min-w-0 px-2 py-1 text-xs font-mono tabular-nums"
                      />
                      <span className="text-slate-400">–</span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={maxSubtotalPhp}
                        onChange={(e) => setMaxSubtotalPhp(e.target.value)}
                        placeholder="Max"
                        aria-label="Max subscriber subtotal PHP"
                        className="glass-input w-full min-w-0 px-2 py-1 text-xs font-mono tabular-nums"
                      />
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap w-28 shrink-0">
                        Total incl. Tax (₱)
                      </span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={minTotalWithTaxPhp}
                        onChange={(e) => setMinTotalWithTaxPhp(e.target.value)}
                        placeholder="Min"
                        aria-label="Min total with tax PHP"
                        className="glass-input w-full min-w-0 px-2 py-1 text-xs font-mono tabular-nums"
                      />
                      <span className="text-slate-400">–</span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={maxTotalWithTaxPhp}
                        onChange={(e) => setMaxTotalWithTaxPhp(e.target.value)}
                        placeholder="Max"
                        aria-label="Max total with tax PHP"
                        className="glass-input w-full min-w-0 px-2 py-1 text-xs font-mono tabular-nums"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Call Records List (Mobile Cards + Desktop High-Density Table) */}
            <div className="order-3 glass-panel overflow-hidden">
              {/* Desktop table controls toolbar */}
              <div className="hidden md:flex items-center justify-between gap-2 px-4 py-2 border-b border-slate-200/60 dark:border-white/10 text-xs">
                <span className="text-slate-600 dark:text-slate-400 tabular-nums">
                  {total.toLocaleString()} logical {total === 1 ? 'call' : 'calls'}
                </span>
                <div className="flex items-center gap-2">
                  <div className="glass-seg" role="group" aria-label="Table row density">
                    <button
                      type="button"
                      aria-pressed={density === 'comfortable'}
                      onClick={() => setDensity('comfortable')}
                      className="glass-seg-btn text-[11px] text-slate-700 dark:text-slate-300"
                    >
                      Comfortable
                    </button>
                    <button
                      type="button"
                      aria-pressed={density === 'compact'}
                      onClick={() => setDensity('compact')}
                      className="glass-seg-btn text-[11px] text-slate-700 dark:text-slate-300"
                    >
                      Compact
                    </button>
                  </div>

                  <div className="relative">
                    <button
                      type="button"
                      aria-expanded={columnsMenuOpen}
                      onClick={() => setColumnsMenuOpen((o) => !o)}
                      className="glass-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium rounded-[10px]"
                    >
                      <Columns3 className="w-3.5 h-3.5" />
                      <span>Columns</span>
                    </button>
                    {columnsMenuOpen && (
                      <div className="absolute right-0 mt-1.5 w-44 glass-panel rounded-[12px] p-2.5 z-30 shadow-lg space-y-1.5">
                        {OPTIONAL_COLUMNS.map((col) => (
                          <label key={col.key} className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={visibleColumns[col.key]}
                              onChange={() =>
                                setVisibleColumns((prev) => ({ ...prev, [col.key]: !prev[col.key] }))
                              }
                              className="rounded accent-[var(--accent-primary)]"
                            />
                            <span>{col.label}</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Mobile Compact Call Cards */}
              <div className="md:hidden divide-y divide-slate-200/60 dark:divide-white/10">
                {loading && calls.length === 0 ? (
                  [1, 2, 3, 4].map((n) => (
                    <div key={n} className="p-3.5 space-y-2 animate-pulse">
                      <div className="h-4 w-3/4 rounded bg-slate-200/60 dark:bg-white/10" />
                      <div className="h-3 w-1/2 rounded bg-slate-200/60 dark:bg-white/10" />
                    </div>
                  ))
                ) : calls.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                    <div>No call records matched your active filters.</div>
                    {hasFilters && (
                      <button
                        type="button"
                        onClick={handleResetFilters}
                        className="mt-2 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline"
                      >
                        Clear active filters
                      </button>
                    )}
                  </div>
                ) : (
                  calls.map((c) => {
                    const totalMoney = formatMoneyAmount(c.subscriber_charge_centavos + c.tax_centavos);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedCallId(c.id)}
                        className="w-full text-left px-3.5 py-3 hover:bg-white/45 dark:hover:bg-white/5 transition-colors space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          <span>{formatTimestamp(c.started_at, c.pbx_timezone)}</span>
                          <span className="font-sans font-medium text-slate-700 dark:text-slate-300">
                            {c.direction} · {c.outcome}
                          </span>
                        </div>
                        <div className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {c.calling_party_display || c.calling_party} → {c.called_party_display || c.called_party}
                        </div>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-400 truncate">
                            {formatDuration(c.total_duration_sec)} · {c.pbx_name}
                          </span>
                          {c.billing_status === 'UNRATED' ? (
                            <span className="font-sans font-semibold text-amber-700 dark:text-amber-300 shrink-0">
                              Unrated
                            </span>
                          ) : (
                            <span
                              className={`font-mono font-semibold tabular-nums shrink-0 ${
                                totalMoney.isNegative
                                  ? 'text-rose-700 dark:text-rose-400'
                                  : 'text-slate-900 dark:text-slate-100'
                              }`}
                            >
                              {totalMoney.text}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>

              {/* Desktop Table */}
              <div
                tabIndex={0}
                role="region"
                aria-label="Call records table"
                className="hidden md:block overflow-x-auto max-h-[68vh] focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              >
                <table className="w-full text-xs">
                  <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400 sticky top-0 z-10 backdrop-blur-md">
                    <tr>
                      <th className={`text-left ${cellPad}`}>{renderSortHeader(`Started (${getDefaultTimeZone()})`, 'started_at')}</th>
                      <th className={`text-left ${cellPad} font-medium`}>Controller / Owner</th>
                      <th className={`text-left ${cellPad} font-medium`}>Calling → Called</th>
                      {visibleColumns.destination && (
                        <th className={`text-left ${cellPad} font-medium`}>Destination</th>
                      )}
                      {visibleColumns.tariff && (
                        <th className={`text-left ${cellPad} font-medium`}>Tariff / Rule</th>
                      )}
                      <th className={`text-right ${cellPad}`}>{renderSortHeader('Duration', 'duration', true)}</th>
                      {visibleColumns.carrier_cost && (
                        <th className={`text-right ${cellPad}`}>{renderSortHeader('Carrier Cost', 'base_cost', true)}</th>
                      )}
                      {visibleColumns.subtotal && (
                        <th className={`text-right ${cellPad}`}>{renderSortHeader('Subtotal', 'charge', true)}</th>
                      )}
                      <th className={`text-right ${cellPad}`}>{renderSortHeader('Total incl. VAT', 'total_with_tax', true)}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                    {loading && calls.length === 0 ? (
                      [1, 2, 3, 4, 5].map((n) => (
                        <tr key={n}>
                          <td colSpan={visibleColCount} className="px-4 py-3">
                            <div className="h-5 rounded-lg bg-slate-200/60 dark:bg-white/10 animate-pulse" />
                          </td>
                        </tr>
                      ))
                    ) : calls.length === 0 ? (
                      <tr>
                        <td colSpan={visibleColCount} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                          <div>No call records matched your active filters.</div>
                          {hasFilters && (
                            <button
                              type="button"
                              onClick={handleResetFilters}
                              className="mt-2 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline"
                            >
                              Clear active filters
                            </button>
                          )}
                        </td>
                      </tr>
                    ) : (
                      calls.map((c) => {
                        const baseMoney = formatMoneyAmount(c.base_cost_centavos);
                        const subMoney = formatMoneyAmount(c.subscriber_charge_centavos);
                        const totalMoney = formatMoneyAmount(c.subscriber_charge_centavos + c.tax_centavos);
                        return (
                          <tr
                            key={c.id}
                            tabIndex={0}
                            onClick={() => setSelectedCallId(c.id)}
                            onKeyDown={(e) => {
                              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                e.preventDefault();
                                setSelectedCallId(c.id);
                              }
                            }}
                            className="hover:bg-white/45 dark:hover:bg-white/5 cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                          >
                            <td className={`${cellPad} font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300`}>
                              {formatTimestamp(c.started_at, c.pbx_timezone)}
                            </td>
                            <td className={`${cellPad} max-w-[200px]`}>
                              <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                                {c.pbx_name}
                              </div>
                              <div className="text-slate-600 dark:text-slate-400 truncate">
                                {c.extension_display || c.employee_name || c.site_name}
                              </div>
                            </td>
                            <td className={`${cellPad} font-mono`}>
                              <div>
                                {c.calling_party_display || c.calling_party} → {c.called_party_display || c.called_party}
                              </div>
                              <div className="text-slate-600 dark:text-slate-400">
                                {c.transferred_party_display || c.third_party_display
                                  ? `Transfer / 3rd: ${c.transferred_party_display || c.third_party_display}`
                                  : c.leg_count > 1
                                    ? `${c.leg_count} legs · Transfer`
                                    : c.call_identifier || 'Single leg'}
                              </div>
                            </td>
                            {visibleColumns.destination && (
                              <td className={`${cellPad} font-mono`}>
                                <div>{c.normalized_number || c.dialed_digits || '—'}</div>
                                <div className="text-slate-600 dark:text-slate-400">
                                  {c.trunk_group_name || c.trunk_identifier || 'Internal'} · {c.direction} / {c.destination_type}
                                </div>
                              </td>
                            )}
                            {visibleColumns.tariff && (
                              <td className={cellPad}>
                                <div className="font-medium text-slate-800 dark:text-slate-200">
                                  {c.matched_rule_name || c.billing_status}
                                </div>
                                <div
                                  className={
                                    c.billing_status === 'UNRATED'
                                      ? 'text-amber-700 dark:text-amber-400'
                                      : c.outcome !== 'ANSWERED'
                                        ? 'text-slate-500 dark:text-slate-400'
                                        : 'text-slate-600 dark:text-slate-400'
                                  }
                                >
                                  {c.rate_version_name || '—'} · {c.outcome}
                                </div>
                              </td>
                            )}
                            <td className={`${cellPad} text-right font-mono tabular-nums`}>
                              {formatDuration(c.total_duration_sec)}
                            </td>
                            {visibleColumns.carrier_cost && (
                              <td
                                className={`${cellPad} text-right font-mono tabular-nums ${
                                  baseMoney.isNegative
                                    ? 'text-rose-700 dark:text-rose-400'
                                    : 'text-slate-600 dark:text-slate-400'
                                }`}
                              >
                                {baseMoney.text}
                              </td>
                            )}
                            {visibleColumns.subtotal && (
                              <td
                                className={`${cellPad} text-right font-mono tabular-nums ${
                                  subMoney.isNegative
                                    ? 'text-rose-700 dark:text-rose-400'
                                    : 'text-slate-800 dark:text-slate-200'
                                }`}
                              >
                                {subMoney.text}
                              </td>
                            )}
                            <td className={`${cellPad} text-right font-mono tabular-nums`}>
                              {c.billing_status === 'UNRATED' ? (
                                <div className="font-sans font-semibold text-amber-700 dark:text-amber-300">
                                  Unrated
                                </div>
                              ) : (
                                <>
                                  <div
                                    className={`font-semibold ${
                                      totalMoney.isNegative
                                        ? 'text-rose-700 dark:text-rose-400'
                                        : 'text-slate-900 dark:text-slate-100'
                                    }`}
                                  >
                                    {totalMoney.text}
                                  </div>
                                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                    VAT {formatPhp(c.tax_centavos)}
                                  </div>
                                </>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              <div className="px-4 py-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
                <span className="tabular-nums">
                  Showing {calls.length} of {total.toLocaleString()} logical calls · Page {page} of {totalPages}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={loading || invalidDateRange || page <= 1}
                    onClick={() => void loadCalls(page - 1)}
                    className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                    aria-label="Previous page"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={loading || invalidDateRange || page >= totalPages}
                    onClick={() => void loadCalls(page + 1)}
                    className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                    aria-label="Next page"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {viewMode === 'unknown_extensions' && (
        <div className="space-y-4">
          {unknownNotice && (
            <div className="glass-notice px-4 py-2.5 text-xs rounded-[14px] text-slate-900 dark:text-slate-100 flex items-center justify-between gap-2">
              <span>{unknownNotice}</span>
              <button
                type="button"
                onClick={() => setUnknownNotice('')}
                className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                aria-label="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Unknown Extensions Summary Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="glass-panel p-4">
              <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                <UserX className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                <span>Exception Calls</span>
              </div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {unknownSummary.totalCalls.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Missing from Directory</div>
              <div className="text-2xl font-bold font-display tabular-nums text-rose-700 dark:text-rose-300 mt-1.5">
                {unknownSummary.missingDirectoryCalls.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Unassigned on Call Date</div>
              <div className="text-2xl font-bold font-display tabular-nums text-amber-700 dark:text-amber-300 mt-1.5">
                {unknownSummary.unassignedOnDateCalls.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Active Unknown / Resolved</div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {unknownRegistrySummary.unassignedCount.toLocaleString()}
                <span className="text-sm font-normal text-slate-500 dark:text-slate-400 ml-1.5">
                  / {unknownRegistrySummary.resolvedCount.toLocaleString()} resolved
                </span>
              </div>
            </div>
          </div>

          {/* Filter Bar */}
          <div className="glass-panel p-4 flex flex-wrap items-center gap-2.5 text-xs">
            <div className="glass-seg" role="group" aria-label="Registry status filter">
              {(
                [
                  ['active', 'Active Unknown'],
                  ['resolved', 'Resolved'],
                  ['all', 'All'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={unknownStatusFilter === id}
                  onClick={() => setUnknownStatusFilter(id)}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="glass-seg" role="group" aria-label="Unknown extension filter">
              {(
                [
                  ['ALL', 'All Exceptions'],
                  ['missing_directory', 'Missing Directory'],
                  ['unassigned_on_date', 'Unassigned on Date'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={unknownExceptionType === id}
                  onClick={() => setUnknownExceptionType(id)}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                aria-label="Filter unknown extension calls"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by extension, dialed party, or PBX..."
                className="glass-input w-full pl-9 pr-8 py-1.5 text-xs"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400">
              <span>From</span>
              <input
                type="date"
                aria-label="Unknown extensions start date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
              <span>To</span>
              <input
                type="date"
                aria-label="Unknown extensions end date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
            </div>

            {hasFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="glass-btn-secondary px-3 py-1.5 text-xs font-medium whitespace-nowrap"
              >
                Reset
              </button>
            )}
          </div>

          {/* Persistent Unknown Extensions Registry */}
          <div className="glass-panel overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Detected Unknown Extensions Registry
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Automatically detected internal extensions deduplicated per PBX controller. Assigning an employee resolves existing call records immediately.
                </p>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {unknownRegistry.length} entry(ies)
              </span>
            </div>
            <div
              tabIndex={0}
              role="region"
              aria-label="Detected unknown extensions registry table"
              className="overflow-x-auto max-h-72 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400 sticky top-0">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Extension Number</th>
                    <th className="text-left px-4 py-2 font-medium">PBX / Controller</th>
                    <th className="text-left px-4 py-2 font-medium">First Seen</th>
                    <th className="text-left px-4 py-2 font-medium">Last Seen</th>
                    <th className="text-right px-4 py-2 font-medium">Total Call Count</th>
                    <th className="text-left px-4 py-2 font-medium">Assignment Status</th>
                    {canManageInfra && <th className="text-right px-4 py-2 font-medium">Quick Assign</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {unknownRegistry.length === 0 ? (
                    <tr>
                      <td
                        colSpan={canManageInfra ? 7 : 6}
                        className="px-4 py-6 text-center text-slate-500 dark:text-slate-400"
                      >
                        {unknownStatusFilter === 'active'
                          ? 'No unassigned internal extensions detected.'
                          : 'No unknown extension registry entries match the active filter.'}
                      </td>
                    </tr>
                  ) : (
                    unknownRegistry.map((item) => {
                      const rowKey = `${item.pbxId}:${item.extensionNumber}`;
                      const isResolved = item.assignmentStatus === 'resolved';
                      return (
                        <tr key={item.id} className="hover:bg-white/45 dark:hover:bg-white/5 transition-colors">
                          <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                            <button
                              type="button"
                              onClick={() => setSearch(item.extensionNumber)}
                              className="hover:underline text-left"
                              title="Filter calls by this extension"
                            >
                              {item.extensionNumber}
                            </button>
                            {item.directoryLabel && (
                              <span className="font-sans font-normal text-slate-500 dark:text-slate-400 ml-1.5">
                                ({item.directoryLabel})
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                            <div>{item.pbxName}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">{item.siteName}</div>
                          </td>
                          <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                            {formatTimestamp(item.firstSeenAt)}
                          </td>
                          <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                            {formatTimestamp(item.lastSeenAt)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                            {item.totalCallCount.toLocaleString()}
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`font-medium ${
                                isResolved
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : item.exceptionCode === 'missing_directory'
                                    ? 'text-rose-700 dark:text-rose-300'
                                    : 'text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {isResolved
                                ? item.resolvedEmployeeName
                                  ? `Resolved · ${item.resolvedEmployeeName}`
                                  : 'Resolved'
                                : `Unassigned (${item.exceptionReason})`}
                            </span>
                          </td>
                          {canManageInfra && (
                            <td className="px-4 py-2.5 text-right whitespace-nowrap">
                              {isResolved ? (
                                <span className="text-[11px] text-slate-500 dark:text-slate-400">Assigned</span>
                              ) : (
                                <div className="inline-flex items-center gap-1.5 justify-end">
                                  {unknownEmployees.length > 0 && (
                                    <select
                                      aria-label={`Assign employee to unknown extension ${item.extensionNumber}`}
                                      value={quickAssignSelection[rowKey] ?? ''}
                                      disabled={assigningUnknownKey !== null}
                                      onChange={(e) => {
                                        const empId = e.target.value;
                                        setQuickAssignSelection((prev) => ({ ...prev, [rowKey]: empId }));
                                        if (empId) {
                                          void handleAssignUnknownExtension(item, empId);
                                        }
                                      }}
                                      className="glass-input px-2 py-1 rounded-[9px] text-[11px] max-w-[155px] disabled:opacity-50"
                                    >
                                      <option value="">Quick assign...</option>
                                      {unknownEmployees.map((emp) => (
                                        <option key={emp.id} value={String(emp.id)}>
                                          {emp.full_name} ({emp.employee_code})
                                        </option>
                                      ))}
                                    </select>
                                  )}
                                  <button
                                    type="button"
                                    disabled={assigningUnknownKey !== null}
                                    onClick={() => setAssignExtTarget(item)}
                                    className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[9px] text-[11px] font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                                    title="Add extension, employee, or department to organization"
                                  >
                                    <UserPlus className="w-3 h-3" />
                                    <span>Add / Assign</span>
                                  </button>
                                </div>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Extension Rollup Table */}
          {unknownByExtension.length > 0 && (
            <div className="glass-panel overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Unattributed Extensions Summary
                </h2>
                <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  {unknownByExtension.length} extension groups · Click row to filter calls
                </span>
              </div>
              <div
                tabIndex={0}
                role="region"
                aria-label="Unattributed extensions summary table"
                className="overflow-x-auto max-h-60 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
              >
                <table className="w-full text-xs">
                  <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400 sticky top-0">
                    <tr>
                      <th className="text-left px-4 py-2 font-medium">Extension</th>
                      <th className="text-left px-4 py-2 font-medium">Site / PBX</th>
                      <th className="text-left px-4 py-2 font-medium">Exception Reason</th>
                      <th className="text-right px-4 py-2 font-medium">Calls</th>
                      <th className="text-right px-4 py-2 font-medium">Talk Time</th>
                      <th className="text-right px-4 py-2 font-medium">Charge</th>
                      <th className="text-right px-4 py-2 font-medium">Last Seen</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                    {unknownByExtension.map((grp) => (
                      <tr
                        key={`${grp.pbxId}-${grp.extensionNumber}-${grp.exceptionCode}`}
                        tabIndex={0}
                        onClick={() => setSearch(grp.extensionNumber)}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            setSearch(grp.extensionNumber);
                          }
                        }}
                        className="hover:bg-white/45 dark:hover:bg-white/5 cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                      >
                        <td className="px-4 py-2 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {grp.extensionNumber}
                          {grp.directoryLabel ? (
                            <span className="font-sans font-normal text-slate-500 dark:text-slate-400 ml-1.5">
                              ({grp.directoryLabel})
                            </span>
                          ) : null}
                        </td>
                        <td className="px-4 py-2 text-slate-700 dark:text-slate-300">
                          {grp.siteName} · {grp.pbxName}
                        </td>
                        <td
                          className={`px-4 py-2 font-medium ${
                            grp.exceptionCode === 'missing_directory'
                              ? 'text-rose-700 dark:text-rose-300'
                              : 'text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {grp.exceptionReason}
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">
                          {grp.callCount.toLocaleString()}
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">
                          {formatDuration(grp.totalDurationSec)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums">
                          {formatPhp(grp.subscriberChargeCentavos)}
                        </td>
                        <td className="px-4 py-2 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {formatTimestamp(grp.lastSeenAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Matching Calls Table */}
          <div className="glass-panel overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Calls from Unknown or Unassigned Extensions
              </h2>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                Click any call to inspect SMDR & rating trace
              </span>
            </div>
            <div
              tabIndex={0}
              role="region"
              aria-label="Calls from unknown or unassigned extensions table"
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Started</th>
                    <th className="text-left px-4 py-2.5 font-medium">Extension</th>
                    <th className="text-left px-4 py-2.5 font-medium">Exception Reason</th>
                    <th className="text-left px-4 py-2.5 font-medium">Site / PBX</th>
                    <th className="text-left px-4 py-2.5 font-medium">Calling → Called</th>
                    <th className="text-right px-4 py-2.5 font-medium">Duration</th>
                    <th className="text-right px-4 py-2.5 font-medium">Incl. VAT</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {loading && unknownCalls.length === 0 ? (
                    [1, 2, 3].map((n) => (
                      <tr key={n}>
                        <td colSpan={7} className="px-4 py-3">
                          <div className="h-5 rounded-lg bg-slate-200/60 dark:bg-white/10 animate-pulse" />
                        </td>
                      </tr>
                    ))
                  ) : unknownCalls.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                        All calls in the active scope belong to extensions present in the directory with an active assignment on the call date.
                      </td>
                    </tr>
                  ) : (
                    unknownCalls.map((c) => (
                      <tr
                        key={c.id}
                        tabIndex={0}
                        onClick={() => setSelectedCallId(c.id)}
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            setSelectedCallId(c.id);
                          }
                        }}
                        className="hover:bg-white/45 dark:hover:bg-white/5 cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                      >
                        <td className="px-4 py-2.5 font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                          {formatTimestamp(c.started_at)}
                        </td>
                        <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {c.resolved_extension}
                          {c.directory_label && (
                            <div className="font-sans font-normal text-[11px] text-slate-500 dark:text-slate-400">
                              Dir label: {c.directory_label}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <div
                            className={`font-medium ${
                              c.exception_code === 'missing_directory'
                                ? 'text-rose-700 dark:text-rose-300'
                                : 'text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {c.exception_reason}
                          </div>
                          {c.nearest_assignment && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              Other window: {c.nearest_assignment}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                          <div>{c.site_name}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{c.pbx_name}</div>
                        </td>
                        <td className="px-4 py-2.5 font-mono">
                          <div>
                            {c.calling_party_display || c.calling_party} → {c.called_party_display || c.called_party}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {c.transferred_party_display || c.third_party_display
                              ? `Transfer / 3rd: ${c.transferred_party_display || c.third_party_display}`
                              : `${c.direction} · ${c.destination_type}`}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatDuration(c.total_duration_sec)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                          {formatPhp(c.subscriber_charge_centavos + c.tax_centavos)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="tabular-nums">
                Showing {unknownCalls.length} of {unknownTotal.toLocaleString()} exception calls · Page {unknownPage} of {unknownTotalPages}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={loading || invalidDateRange || unknownPage <= 1}
                  onClick={() => void loadUnknownExtensions(unknownPage - 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Previous exception page"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={loading || invalidDateRange || unknownPage >= unknownTotalPages}
                  onClick={() => void loadUnknownExtensions(unknownPage + 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Next exception page"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {viewMode === 'zero_usage' && (
        <div className="space-y-4">
          {/* Zero Usage Summary Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Assigned Inventory</div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {zeroSummary.totalAssignedInventory.toLocaleString()}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                {zeroPeriod.start && zeroPeriod.end ? `${zeroPeriod.start} to ${zeroPeriod.end}` : 'Active period'}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                <PhoneOff className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                <span>Zero-Usage Total</span>
              </div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {zeroSummary.zeroUsageCount.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Genuine Zero Usage</div>
              <div className="text-2xl font-bold font-display tabular-nums text-emerald-700 dark:text-emerald-400 mt-1.5">
                {zeroSummary.genuineZeroUsageCount.toLocaleString()}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Site collector active</div>
            </div>
            <div className="glass-panel p-4">
              <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                <span>Collection Gap Silence</span>
              </div>
              <div className="text-2xl font-bold font-display tabular-nums text-amber-700 dark:text-amber-300 mt-1.5">
                {zeroSummary.collectionGapCount.toLocaleString()}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Verify site ingestion</div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Sites Flagged</div>
              <div
                className={`text-2xl font-bold font-display tabular-nums mt-1.5 ${
                  zeroSummary.sitesWithGapsCount > 0
                    ? 'text-rose-700 dark:text-rose-300'
                    : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {zeroSummary.sitesWithGapsCount.toLocaleString()}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                of {zeroSiteGaps.length} sites in scope
              </div>
            </div>
          </div>

          {/* Site Collection Gap Audit Strip */}
          {zeroSiteGaps.length > 0 && (
            <div className="glass-panel overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Site Collection Health & Gap Flags
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Distinguishes true zero extension activity from PBX collector outages, disabled collection, or zero site-wide ingestion.
                  </p>
                </div>
              </div>
              <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
                {zeroSiteGaps.map((sg) => (
                  <div key={sg.siteId} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        {sg.siteName}{' '}
                        <span className="font-mono font-normal text-slate-500 dark:text-slate-400">
                          ({sg.siteCode})
                        </span>
                      </div>
                      <div className="text-slate-600 dark:text-slate-400 tabular-nums mt-0.5">
                        {sg.callsInPeriod.toLocaleString()} calls captured in period · {sg.connectedPbxCount}/{sg.pbxCount} PBX connected
                        {sg.lastRecordAt ? ` · Last record ${formatTimestamp(sg.lastRecordAt)}` : ' · No records received'}
                      </div>
                    </div>
                    <div className="text-right">
                      {sg.hasCollectionGap ? (
                        <div className="text-amber-700 dark:text-amber-300 font-medium">
                          Collection Gap Flagged: {sg.gapReasons.join(' · ')}
                        </div>
                      ) : (
                        <div className="text-emerald-700 dark:text-emerald-400 font-medium">
                          Healthy collection · Silence reflects genuine zero usage
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Filter Bar */}
          <div className="glass-panel p-4 flex flex-wrap items-center gap-2.5 text-xs">
            <div className="glass-seg" role="group" aria-label="Silence classification filter">
              {(
                [
                  ['ALL', 'All Zero Usage'],
                  ['genuine', 'Genuine Zero Usage'],
                  ['gap', 'Collection Gap Only'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={zeroSilenceFilter === id}
                  onClick={() => setZeroSilenceFilter(id)}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                aria-label="Filter zero usage extensions"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by extension, employee, department, or site..."
                className="glass-input w-full pl-9 pr-8 py-1.5 text-xs"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400">
              <span>From</span>
              <input
                type="date"
                aria-label="Zero usage start date"
                value={startDate || zeroPeriod.start}
                onChange={(e) => setStartDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
              <span>To</span>
              <input
                type="date"
                aria-label="Zero usage end date"
                value={endDate || zeroPeriod.end}
                onChange={(e) => setEndDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
            </div>

            {(hasFilters || zeroSilenceFilter !== 'ALL') && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="glass-btn-secondary px-3 py-1.5 text-xs font-medium whitespace-nowrap"
              >
                Reset
              </button>
            )}
          </div>

          {/* Assigned Inventory Zero Usage Table */}
          <div className="glass-panel overflow-hidden">
            <div
              tabIndex={0}
              role="region"
              aria-label="Assigned inventory zero usage table"
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Extension</th>
                    <th className="text-left px-4 py-2.5 font-medium">Assigned Employee</th>
                    <th className="text-left px-4 py-2.5 font-medium">Department</th>
                    <th className="text-left px-4 py-2.5 font-medium">Site / PBX</th>
                    <th className="text-left px-4 py-2.5 font-medium">Assignment Window</th>
                    <th className="text-left px-4 py-2.5 font-medium">Last Call Ever</th>
                    <th className="text-left px-4 py-2.5 font-medium">Diagnosis</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {loading && zeroRows.length === 0 ? (
                    [1, 2, 3].map((n) => (
                      <tr key={n}>
                        <td colSpan={7} className="px-4 py-3">
                          <div className="h-5 rounded-lg bg-slate-200/60 dark:bg-white/10 animate-pulse" />
                        </td>
                      </tr>
                    ))
                  ) : zeroRows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                        Every extension in the active assigned inventory recorded at least one call during {zeroPeriod.start} to {zeroPeriod.end}.
                      </td>
                    </tr>
                  ) : (
                    zeroRows.map((row) => (
                      <tr key={row.extensionId} className="hover:bg-white/45 dark:hover:bg-white/5">
                        <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {row.extensionNumber}
                          {row.extensionLabel && (
                            <div className="font-sans font-normal text-[11px] text-slate-500 dark:text-slate-400">
                              {row.extensionLabel}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{row.employeeName}</div>
                          <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {row.employeeCode}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">{row.departmentName}</td>
                        <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                          <div>{row.siteName}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{row.pbxName}</div>
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400">
                          {row.effectiveFrom} → {row.effectiveTo || 'Present'}
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400">
                          {row.lastCallAt ? formatTimestamp(row.lastCallAt) : 'Never'}
                        </td>
                        <td className="px-4 py-2.5">
                          {row.hasCollectionGap ? (
                            <div>
                              <div className="font-semibold text-amber-700 dark:text-amber-300">
                                Collection Gap Flagged
                              </div>
                              <div className="text-[11px] text-slate-600 dark:text-slate-400">
                                {row.collectionGapReasons.join(' · ')}
                              </div>
                            </div>
                          ) : (
                            <div>
                              <div className="font-semibold text-emerald-700 dark:text-emerald-400">
                                Genuine Zero Usage
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                Site stream healthy
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="tabular-nums">
                Showing {zeroRows.length} of {zeroTotal.toLocaleString()} zero-usage extensions · Page {zeroPage} of {zeroTotalPages}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={loading || invalidDateRange || zeroPage <= 1}
                  onClick={() => void loadZeroUsage(zeroPage - 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Previous zero usage page"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={loading || invalidDateRange || zeroPage >= zeroTotalPages}
                  onClick={() => void loadZeroUsage(zeroPage + 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Next zero usage page"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {viewMode === 'unknown_trunks' && (
        <div className="space-y-4">
          {unknownNotice && (
            <div className="glass-notice px-4 py-2.5 text-xs rounded-[14px] text-slate-900 dark:text-slate-100 flex items-center justify-between gap-2">
              <span>{unknownNotice}</span>
              <button
                type="button"
                onClick={() => setUnknownNotice('')}
                className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                aria-label="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="glass-panel p-4">
              <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                <Cable className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                <span>Untagged Trunks</span>
              </div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {unknownTrunksSummary.distinctTrunks.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Affected Calls</div>
              <div className="text-2xl font-bold font-display tabular-nums text-amber-700 dark:text-amber-300 mt-1.5">
                {unknownTrunksSummary.totalCalls.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Talk Time</div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {formatDuration(unknownTrunksSummary.totalDurationSec)}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Total incl. VAT</div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {formatPhp(unknownTrunksSummary.totalChargeCentavos)}
              </div>
            </div>
          </div>

          <div className="glass-panel p-4 flex flex-wrap items-center gap-2.5 text-xs">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                aria-label="Filter unknown trunks"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by trunk identifier, PBX, or site..."
                className="glass-input w-full pl-9 pr-8 py-1.5 text-xs"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400">
              <span>From</span>
              <input
                type="date"
                aria-label="Unknown trunks start date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
              <span>To</span>
              <input
                type="date"
                aria-label="Unknown trunks end date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
            </div>
            {hasFilters && (
              <button type="button" onClick={handleResetFilters} className="glass-btn-secondary px-3 py-1.5 text-xs font-medium">
                Reset
              </button>
            )}
          </div>

          <div className="glass-panel overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Detected Unknown Trunks
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Trunk identifiers seen in SMDR calls that are not yet mapped in Organization &gt; Trunks. Tagging syncs open billing-period calls.
                </p>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {unknownTrunksTotal.toLocaleString()} trunk(s)
              </span>
            </div>
            <div
              tabIndex={0}
              role="region"
              aria-label="Detected unknown trunks table"
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Trunk ID</th>
                    <th className="text-left px-4 py-2.5 font-medium">PBX / Site</th>
                    <th className="text-left px-4 py-2.5 font-medium">First Seen</th>
                    <th className="text-left px-4 py-2.5 font-medium">Last Seen</th>
                    <th className="text-right px-4 py-2.5 font-medium">Calls</th>
                    <th className="text-right px-4 py-2.5 font-medium">Talk Time</th>
                    <th className="text-right px-4 py-2.5 font-medium">Incl. VAT</th>
                    {canManageInfra && <th className="text-right px-4 py-2.5 font-medium">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {loading && unknownTrunks.length === 0 ? (
                    [1, 2, 3].map((n) => (
                      <tr key={n}>
                        <td colSpan={canManageInfra ? 8 : 7} className="px-4 py-3">
                          <div className="h-5 rounded-lg bg-slate-200/60 dark:bg-white/10 animate-pulse" />
                        </td>
                      </tr>
                    ))
                  ) : unknownTrunks.length === 0 ? (
                    <tr>
                      <td colSpan={canManageInfra ? 8 : 7} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                        All trunks seen in the active scope are mapped in Organization.
                      </td>
                    </tr>
                  ) : (
                    unknownTrunks.map((item) => (
                      <tr key={`${item.pbxId}:${item.trunkIdentifier}`} className="hover:bg-white/45 dark:hover:bg-white/5 transition-colors">
                        <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {item.trunkIdentifier}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                          <div>{item.pbxName}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{item.siteName}</div>
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {formatTimestamp(item.firstSeenAt)}
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {formatTimestamp(item.lastSeenAt)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                          {item.totalCallCount.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatDuration(item.totalDurationSec)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                          {formatPhp(item.totalChargeCentavos)}
                        </td>
                        {canManageInfra && (
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setTagTrunkTarget(item)}
                              className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[9px] text-[11px] font-medium"
                            >
                              <Cable className="w-3 h-3" />
                              <span>Add to Organization</span>
                            </button>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="tabular-nums">
                Showing {unknownTrunks.length} of {unknownTrunksTotal.toLocaleString()} untagged trunks · Page {unknownTrunksPage} of {unknownTrunksTotalPages}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={loading || invalidDateRange || unknownTrunksPage <= 1}
                  onClick={() => void loadUnknownTrunks(unknownTrunksPage - 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Previous unknown trunks page"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={loading || invalidDateRange || unknownTrunksPage >= unknownTrunksTotalPages}
                  onClick={() => void loadUnknownTrunks(unknownTrunksPage + 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Next unknown trunks page"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {viewMode === 'unknown_account_codes' && (
        <div className="space-y-4">
          {unknownNotice && (
            <div className="glass-notice px-4 py-2.5 text-xs rounded-[14px] text-slate-900 dark:text-slate-100 flex items-center justify-between gap-2">
              <span>{unknownNotice}</span>
              <button
                type="button"
                onClick={() => setUnknownNotice('')}
                className="text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                aria-label="Dismiss notice"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="glass-panel p-4">
              <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                <Hash className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Untagged Account Codes</span>
              </div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {unknownAccountCodesSummary.distinctCodes.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Affected Calls</div>
              <div className="text-2xl font-bold font-display tabular-nums text-amber-700 dark:text-amber-300 mt-1.5">
                {unknownAccountCodesSummary.totalCalls.toLocaleString()}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Talk Time</div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {formatDuration(unknownAccountCodesSummary.totalDurationSec)}
              </div>
            </div>
            <div className="glass-panel p-4">
              <div className="text-xs text-slate-600 dark:text-slate-400">Total incl. VAT</div>
              <div className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1.5">
                {formatPhp(unknownAccountCodesSummary.totalChargeCentavos)}
              </div>
            </div>
          </div>

          <div className="glass-panel p-4 flex flex-wrap items-center gap-2.5 text-xs">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                aria-label="Filter unknown account codes"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by account code or site..."
                className="glass-input w-full pl-9 pr-8 py-1.5 text-xs"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400">
              <span>From</span>
              <input
                type="date"
                aria-label="Unknown account codes start date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
              <span>To</span>
              <input
                type="date"
                aria-label="Unknown account codes end date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                className="glass-input px-2 py-1 text-xs font-mono"
              />
            </div>
            {hasFilters && (
              <button type="button" onClick={handleResetFilters} className="glass-btn-secondary px-3 py-1.5 text-xs font-medium">
                Reset
              </button>
            )}
          </div>

          <div className="glass-panel overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Detected Unknown Account Codes
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Account codes captured in SMDR calls that are not yet registered in Organization &gt; Account Codes. Tagging syncs open billing-period calls.
                </p>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {unknownAccountCodesTotal.toLocaleString()} code(s)
              </span>
            </div>
            <div
              tabIndex={0}
              role="region"
              aria-label="Detected unknown account codes table"
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400">
                  <tr>
                    <th className="text-left px-4 py-2.5 font-medium">Account Code</th>
                    <th className="text-left px-4 py-2.5 font-medium">Sites</th>
                    <th className="text-left px-4 py-2.5 font-medium">First Seen</th>
                    <th className="text-left px-4 py-2.5 font-medium">Last Seen</th>
                    <th className="text-right px-4 py-2.5 font-medium">Calls</th>
                    <th className="text-right px-4 py-2.5 font-medium">Talk Time</th>
                    <th className="text-right px-4 py-2.5 font-medium">Incl. VAT</th>
                    {canManageBilling && <th className="text-right px-4 py-2.5 font-medium">Action</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                  {loading && unknownAccountCodes.length === 0 ? (
                    [1, 2, 3].map((n) => (
                      <tr key={n}>
                        <td colSpan={canManageBilling ? 8 : 7} className="px-4 py-3">
                          <div className="h-5 rounded-lg bg-slate-200/60 dark:bg-white/10 animate-pulse" />
                        </td>
                      </tr>
                    ))
                  ) : unknownAccountCodes.length === 0 ? (
                    <tr>
                      <td colSpan={canManageBilling ? 8 : 7} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                        All account codes seen in the active scope are registered in Organization.
                      </td>
                    </tr>
                  ) : (
                    unknownAccountCodes.map((item) => (
                      <tr key={item.accountCode} className="hover:bg-white/45 dark:hover:bg-white/5 transition-colors">
                        <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {item.accountCode}
                        </td>
                        <td className="px-4 py-2.5 text-slate-700 dark:text-slate-300">
                          {item.siteNames || '—'}
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {formatTimestamp(item.firstSeenAt)}
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {formatTimestamp(item.lastSeenAt)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                          {item.totalCallCount.toLocaleString()}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                          {formatDuration(item.totalDurationSec)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">
                          {formatPhp(item.totalChargeCentavos)}
                        </td>
                        {canManageBilling && (
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setTagAccountCodeTarget(item)}
                              className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[9px] text-[11px] font-medium"
                            >
                              <Hash className="w-3 h-3" />
                              <span>Add to Organization</span>
                            </button>
                          </td>
                        )}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
              <span className="tabular-nums">
                Showing {unknownAccountCodes.length} of {unknownAccountCodesTotal.toLocaleString()} untagged account codes · Page {unknownAccountCodesPage} of {unknownAccountCodesTotalPages}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={loading || invalidDateRange || unknownAccountCodesPage <= 1}
                  onClick={() => void loadUnknownAccountCodes(unknownAccountCodesPage - 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Previous unknown account codes page"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={loading || invalidDateRange || unknownAccountCodesPage >= unknownAccountCodesTotalPages}
                  onClick={() => void loadUnknownAccountCodes(unknownAccountCodesPage + 1)}
                  className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-0 md:min-h-0 inline-flex items-center justify-center p-1.5 disabled:opacity-40"
                  aria-label="Next unknown account codes page"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <CallDetailDrawer
        callId={selectedCallId}
        initialTab={defaultDrawerTab}
        onClose={() => setSelectedCallId(null)}
      />

      <AssignUnknownExtensionModal
        item={assignExtTarget}
        org={orgRef}
        onClose={() => setAssignExtTarget(null)}
        onSuccess={async (msg) => {
          setUnknownNotice(msg);
          await Promise.all([loadOrgRef(), loadUnknownExtensions(unknownPage)]);
        }}
      />

      <TagUnknownTrunkModal
        item={tagTrunkTarget}
        org={orgRef}
        onClose={() => setTagTrunkTarget(null)}
        onSuccess={async (msg) => {
          setUnknownNotice(msg);
          await Promise.all([loadOrgRef(), loadUnknownTrunks(unknownTrunksPage)]);
        }}
      />

      <TagUnknownAccountCodeModal
        item={tagAccountCodeTarget}
        org={orgRef}
        onClose={() => setTagAccountCodeTarget(null)}
        onSuccess={async (msg) => {
          setUnknownNotice(msg);
          await Promise.all([loadOrgRef(), loadUnknownAccountCodes(unknownAccountCodesPage)]);
        }}
      />
    </div>
  );
}
