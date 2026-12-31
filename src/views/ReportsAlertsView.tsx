import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Download, ExternalLink, FileSpreadsheet, FileText, Info, Play, Plus, RefreshCw, ShieldAlert, X } from 'lucide-react';
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { InteractiveRingDonut, type DonutSliceItem } from '../components/AnalyticsCharts.tsx';
import { CallDetailDrawer } from '../components/CallDetailDrawer.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { DeliverySettingsPanel } from '../components/DeliverySettingsPanel.tsx';
import { buildBarChartLayout, EChartPanel, escapeHtml, getChartTokens } from '../components/EChartPanel.tsx';
import { Notice } from '../components/Notice.tsx';
import { useDialogFocus } from '../hooks/useDialogFocus.ts';
import { useUrlState } from '../hooks/useUrlState.ts';
import { apiDownload, apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import { escapeCsvCell } from '../lib/csv.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
import type { CallFilterPreset, CallRecordRow, UiThemeSettings, UserRole } from '../types/smdr.ts';

interface ReportItem {
  id: string;
  name: string;
  priority: 'P0' | 'P1' | 'P2';
  tierLabel?: 'Core' | 'Standard' | 'Advanced';
  category: string;
  defaultGroup?: string;
  description: string;
}

interface ReportGroupOption {
  id: string;
  label: string;
}

interface ReportSiteOption {
  id: number;
  name: string;
  site_code: string;
}

interface ReportDepartmentOption {
  id: number;
  name: string;
  division: string;
}

type ReportViewMode = 'standard' | 'usage' | 'cost';

interface ReportDrillFilter {
  reportType: string;
  startDate?: string;
  endDate?: string;
  siteId?: number;
  departmentId?: number;
  departmentUnassigned?: boolean;
  direction?: string;
  destinationType?: string;
  trunkKey?: string;
  trunkGroupId?: number;
  trunkIdentifier?: string;
  search?: string;
}

interface ReconciliationTotals {
  calls: number;
  answeredCalls: number;
  durationSec: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
  totalWithTaxCentavos: number;
}

interface ReconciliationBreakdownRow {
  dimension: 'site' | 'trunk' | 'destination' | 'combined';
  label: string;
  subLabel?: string;
  siteId?: number | null;
  siteName?: string | null;
  trunkKey?: string | null;
  trunkLabel?: string | null;
  destinationType?: string | null;
  destinationLabel?: string | null;
  calls: number;
  answeredCalls: number;
  durationSec: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
  totalWithTaxCentavos: number;
  drillFilter: ReportDrillFilter;
}

interface ReportReconciliationData {
  totals: ReconciliationTotals;
  bySite: ReconciliationBreakdownRow[];
  byTrunk: ReconciliationBreakdownRow[];
  byDestination: ReconciliationBreakdownRow[];
  combined: ReconciliationBreakdownRow[];
}

interface ReportPreviewData {
  reportType?: string;
  viewMode?: ReportViewMode;
  title: string;
  priority?: 'P0' | 'P1' | 'P2';
  tierLabel?: 'Core' | 'Standard' | 'Advanced';
  groupBy: string;
  totalCalls: number;
  totalRows?: number;
  previewLimit?: number | null;
  previewOffset?: number;
  truncated?: boolean;
  columns: string[];
  rows: Array<Array<string | number>>;
  footer: Array<string | number> | null;
  reconciliation?: ReportReconciliationData;
}

interface ReportJob {
  id: number;
  report_type: string;
  format: string;
  file_name: string;
  row_count: number;
  generated_by: string;
  created_at: string;
}

interface ReportSchedule {
  id: number;
  name: string;
  report_type: string;
  frequency: string;
  format: string;
  recipients: string;
  timezone?: string | null;
  filters_json?: string | null;
  filters_verified?: number;
  needsFilterReview?: boolean;
  enabled: number;
  next_run_at?: string | null;
  last_run_at?: string | null;
  last_run_status?: string | null;
  delivery_channel?: 'email' | 'webhook' | 'both' | 'archive_only' | null;
  delivery_status?: string | null;
  last_error?: string | null;
}

interface SchedulerStatusInfo {
  workerEnabled: boolean;
  transportName: string;
  deliveryConfigured: boolean;
  mode: 'configured' | 'saved_only';
  reason: string;
}

interface ReportScheduleRun {
  id: number;
  schedule_id: number;
  idempotency_key: string;
  scheduled_for_utc: string;
  started_at: string | null;
  completed_at: string | null;
  status: string;
  attempt_count: number;
  delivery_status: string;
  delivery_message: string | null;
  error_message: string | null;
  file_name: string | null;
  row_count: number | null;
}

interface AlertRule {
  id: number;
  name: string;
  rule_type: string;
  threshold_value: number;
  severity: string;
  enabled: number;
  description: string;
  matchingCount?: number;
  sampleTarget?: string | null;
}

interface AlertEvent {
  id: number;
  pbx_name: string | null;
  severity: string;
  title: string;
  details: string;
  acknowledged: number;
  acknowledged_by: string | null;
  created_at: string;
}

interface DepartmentSpend {
  departmentId: number;
  departmentName: string;
  division: string;
  callCount: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
}

export interface ReportsAlertsViewProps {
  mode: 'reports' | 'alerts';
  siteFilter: string;
  darkMode?: boolean;
  accentHue?: UiThemeSettings['accentHue'];
  userRole?: UserRole;
  onAlertsChanged?: () => void;
  onNavigateCalls?: (preset: CallFilterPreset) => void;
}

function ruleUnitLabel(ruleType: string): 'PHP' | 'Minutes' | 'Calls' | null {
  if (ruleType === 'high_cost_centavos' || ruleType === 'dept_spend_limit') return 'PHP';
  if (ruleType === 'long_duration_sec') return 'Minutes';
  if (ruleType === 'repeated_destination') return 'Calls';
  return null;
}

function ruleToDisplayThreshold(rule: AlertRule): string {
  if (rule.rule_type === 'high_cost_centavos' || rule.rule_type === 'dept_spend_limit') {
    const php = rule.threshold_value / 100;
    return Number.isInteger(php) ? String(php) : php.toFixed(2);
  }
  if (rule.rule_type === 'long_duration_sec') {
    return String(Math.max(1, Math.round(rule.threshold_value / 60)));
  }
  if (rule.rule_type === 'repeated_destination') {
    return String(Math.max(2, rule.threshold_value));
  }
  return String(rule.threshold_value);
}

function displayToRawThreshold(rule: AlertRule, rawInput: string): number | null {
  const num = Number(rawInput);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (rule.rule_type === 'high_cost_centavos' || rule.rule_type === 'dept_spend_limit') {
    return Math.max(100, Math.round(num * 100));
  }
  if (rule.rule_type === 'long_duration_sec') {
    return Math.max(60, Math.round(num * 60));
  }
  if (rule.rule_type === 'repeated_destination') {
    return Math.max(2, Math.round(num));
  }
  return Math.round(num);
}

function getCallPresetForAlertRule(rule: AlertRule): CallFilterPreset {
  if (rule.rule_type === 'high_cost_centavos') {
    return { direction: 'OUTBOUND', minCost: rule.threshold_value };
  }
  if (rule.rule_type === 'long_duration_sec') {
    return { minDur: rule.threshold_value };
  }
  if (rule.rule_type === 'idd_call') {
    return { destinationType: 'IDD' };
  }
  if (rule.rule_type === 'after_hours') {
    return { direction: 'OUTBOUND', afterHours: true };
  }
  if (rule.rule_type === 'repeated_destination') {
    return rule.sampleTarget
      ? { direction: 'OUTBOUND', search: rule.sampleTarget, searchField: 'party' }
      : { direction: 'OUTBOUND' };
  }
  if (rule.rule_type === 'unrated_call') {
    return { billingStatus: 'UNRATED' };
  }
  return {};
}

function getCallPresetForEvent(ev: AlertEvent): CallFilterPreset {
  const lower = `${ev.title} ${ev.details}`.toLowerCase();
  if (lower.includes('idd') || lower.includes('international')) return { destinationType: 'IDD' };
  if (lower.includes('unrated')) return { billingStatus: 'UNRATED' };
  if (lower.includes('after-hours') || lower.includes('after hours') || lower.includes('outside business hours')) {
    return { direction: 'OUTBOUND', afterHours: true };
  }
  if (lower.includes('duration') || lower.includes('long')) return { direction: 'OUTBOUND' };
  return { direction: 'OUTBOUND' };
}

function summarizeScheduleFilters(
  rawJson: string | null | undefined,
  sites: ReportSiteOption[],
  departments: ReportDepartmentOption[],
  groupOptions: ReportGroupOption[]
): string[] {
  if (!rawJson) return [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const parts: string[] = [];
  if (typeof parsed.siteId === 'number') {
    const site = sites.find((s) => s.id === parsed.siteId);
    parts.push(`Site: ${site ? site.name : `#${parsed.siteId}`}`);
  }
  if (parsed.departmentUnassigned === true || parsed.departmentId === 'unassigned') {
    parts.push('Dept: Unassigned');
  } else if (typeof parsed.departmentId === 'number') {
    const dept = departments.find((d) => d.id === parsed.departmentId);
    parts.push(`Dept: ${dept ? dept.name : `#${parsed.departmentId}`}`);
  }
  if (typeof parsed.direction === 'string' && parsed.direction) {
    parts.push(`Dir: ${parsed.direction}`);
  }
  if (typeof parsed.destinationType === 'string' && parsed.destinationType) {
    parts.push(`Dest: ${parsed.destinationType}`);
  }
  if (typeof parsed.trunkKey === 'string' && parsed.trunkKey) {
    parts.push(`Trunk: ${parsed.trunkKey}`);
  }
  if (typeof parsed.search === 'string' && parsed.search) {
    parts.push(`Search: "${parsed.search}"`);
  }
  if (typeof parsed.groupBy === 'string' && parsed.groupBy) {
    const grp = groupOptions.find((g) => g.id === parsed.groupBy);
    parts.push(`Group: ${grp ? grp.label : parsed.groupBy}`);
  }
  if (typeof parsed.viewMode === 'string' && parsed.viewMode !== 'standard') {
    parts.push(`View: ${parsed.viewMode}`);
  }
  return parts;
}

export function ReportsAlertsView({
  mode,
  siteFilter,
  darkMode = false,
  accentHue = 'teal',
  userRole,
  onAlertsChanged,
  onNavigateCalls,
}: ReportsAlertsViewProps) {
  const canAckAlerts =
    !userRole ||
    ['Super Administrator', 'System Administrator', 'Billing Administrator', 'Department Manager', 'Supervisor'].includes(
      userRole
    );
  const canManageSchedules =
    !userRole || ['Super Administrator', 'System Administrator', 'Billing Administrator'].includes(userRole);

  // Reports state
  const [catalog, setCatalog] = useState<ReportItem[]>([]);
  const [groupOptions, setGroupOptions] = useState<ReportGroupOption[]>([]);
  const [reportSites, setReportSites] = useState<ReportSiteOption[]>([]);
  const [departments, setDepartments] = useState<ReportDepartmentOption[]>([]);
  const [jobs, setJobs] = useState<ReportJob[]>([]);
  const [schedules, setSchedules] = useState<ReportSchedule[]>([]);
  const [schedulerStatus, setSchedulerStatus] = useState<SchedulerStatusInfo | null>(null);
  const [selectedScheduleRuns, setSelectedScheduleRuns] = useState<{
    scheduleId: number;
    scheduleName: string;
    runs: ReportScheduleRun[];
  } | null>(null);
  const [runningDueSchedules, setRunningDueSchedules] = useState(false);
  const [tierFilter, setTierFilter] = useState<'ALL' | 'P0' | 'P1' | 'P2'>('ALL');
  const [selectedReport, setSelectedReport] = useState('department_summary');
  const [groupBy, setGroupBy] = useState('dept');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('');
  const [directionFilter, setDirectionFilter] = useState('');
  const [destinationFilter, setDestinationFilter] = useState('');
  const [searchFilter, setSearchFilter] = useState('');
  const [viewMode, setViewMode] = useState<ReportViewMode>('standard');
  const [preview, setPreview] = useState<ReportPreviewData | null>(null);
  const [previewOffset, setPreviewOffset] = useState(0);
  const previewLimit = 100;
  const [runningReport, setRunningReport] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [copiedCsv, setCopiedCsv] = useState(false);
  const [drillFilter, setDrillFilter] = useState<ReportDrillFilter | null>(null);
  const [drillTitle, setDrillTitle] = useState('');
  const [drillTrunkLabel, setDrillTrunkLabel] = useState('');
  const [drillLoading, setDrillLoading] = useState(false);
  const [drillError, setDrillError] = useState('');
  const [drillData, setDrillData] = useState<{
    items: CallRecordRow[];
    total: number;
    page: number;
    limit: number;
    totals: ReconciliationTotals;
  } | null>(null);
  const [selectedDrillCallId, setSelectedDrillCallId] = useState<number | null>(null);
  const [showAddSchedule, setShowAddSchedule] = useState(false);
  const [schedName, setSchedName] = useState('');
  const [schedFrequency, setSchedFrequency] = useState('1st of month, 06:00');
  const [schedTimezone, setSchedTimezone] = useState('Asia/Manila');
  const [schedFormat, setSchedFormat] = useState<'pdf' | 'xlsx' | 'csv'>('pdf');
  const [schedChannel, setSchedChannel] = useState<'email' | 'webhook' | 'both' | 'archive_only'>('email');
  const [schedRecipients, setSchedRecipients] = useState('');
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [runningScheduleId, setRunningScheduleId] = useState<number | null>(null);
  const [updatingScheduleId, setUpdatingScheduleId] = useState<number | null>(null);

  // Alerts state
  const [alertTab, setAlertTab] = useUrlState<'feed' | 'rules' | 'delivery'>('tab', 'feed', ['feed', 'rules', 'delivery']);
  const [alertFilter, setAlertFilter] = useState<'all' | 'open' | 'ack'>('all');
  const [selectedAlertIds, setSelectedAlertIds] = useState<number[]>([]);
  const [expandedAlertGroups, setExpandedAlertGroups] = useState<Record<string, boolean>>({});
  const [ackingSelected, setAckingSelected] = useState(false);
  const [ackingAlertId, setAckingAlertId] = useState<number | null>(null);
  const [ruleDrafts, setRuleDrafts] = useState<Record<number, string>>({});
  const [savingRuleId, setSavingRuleId] = useState<number | null>(null);
  const [ackingAll, setAckingAll] = useState(false);
  const [confirmAckAll, setConfirmAckAll] = useState(false);
  const [alerts, setAlerts] = useState<{
    rules: AlertRule[];
    events: AlertEvent[];
    departmentSpend?: DepartmentSpend[];
  }>({
    rules: [],
    events: [],
    departmentSpend: [],
  });

  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const catalogSectionRef = useRef<HTMLElement | null>(null);
  const drillDialogRef = useRef<HTMLDivElement | null>(null);

  useDialogFocus({
    open: Boolean(drillFilter),
    containerRef: drillDialogRef,
    onClose: () => {
      if (selectedDrillCallId === null) setDrillFilter(null);
    },
    disableEscape: selectedDrillCallId !== null,
  });
  const copiedCsvTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewSeqRef = useRef(0);
  const reportsSeqRef = useRef(0);
  const drillSeqRef = useRef(0);
  const alertsSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const [catalogHeight, setCatalogHeight] = useState<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedCsvTimerRef.current) clearTimeout(copiedCsvTimerRef.current);
    };
  }, []);

  const numericSiteId = siteFilter !== 'all' ? Number(siteFilter) : undefined;

  useLayoutEffect(() => {
    if (mode !== 'reports') {
      setCatalogHeight(null);
      return;
    }

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const el = catalogSectionRef.current;
      if (!el || window.innerWidth < 1024) {
        setCatalogHeight((prev) => (prev === null ? prev : null));
        return;
      }
      const sidebarEl = document.querySelector<HTMLElement>('[data-app-sidebar="desktop"]');
      const targetBottom = sidebarEl
        ? sidebarEl.getBoundingClientRect().bottom
        : window.innerHeight - 12;
      const gridEl = el.parentElement ?? el;
      const mainEl = document.getElementById('main-content');
      const scrollOffset = mainEl && mainEl.scrollHeight > mainEl.clientHeight ? mainEl.scrollTop : window.scrollY;
      const naturalTop = gridEl.getBoundingClientRect().top + scrollOffset;
      const nextHeight = Math.max(320, Math.floor(targetBottom - naturalTop));
      setCatalogHeight((prev) => (prev !== null && Math.abs(prev - nextHeight) < 1 ? prev : nextHeight));
    };

    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(measure);
    };

    measure();

    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(document.documentElement);
    const sidebarEl = document.querySelector<HTMLElement>('[data-app-sidebar="desktop"]');
    if (sidebarEl) ro.observe(sidebarEl);
    if (catalogSectionRef.current?.parentElement?.parentElement) {
      ro.observe(catalogSectionRef.current.parentElement.parentElement);
    }

    window.addEventListener('resize', scheduleMeasure);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [mode, notice, errorMsg]);

  async function loadReports() {
    const seq = ++reportsSeqRef.current;
    try {
      const res = await apiFetch<{
        catalog: ReportItem[];
        groupOptions?: ReportGroupOption[];
        sites?: ReportSiteOption[];
        departments?: ReportDepartmentOption[];
        jobs: ReportJob[];
        schedules?: ReportSchedule[];
        schedulerStatus?: SchedulerStatusInfo;
      }>('/api/v1/reports/catalog');
      if (!mountedRef.current || seq !== reportsSeqRef.current) return;
      setCatalog(res.catalog);
      setGroupOptions(res.groupOptions ?? []);
      setReportSites(res.sites ?? []);
      setDepartments(res.departments ?? []);
      setJobs(res.jobs);
      setSchedules(res.schedules ?? []);
      if (res.schedulerStatus) {
        setSchedulerStatus(res.schedulerStatus);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== reportsSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load report catalog');
    }
  }

  async function loadPreview(
    reportType: string,
    overrides?: {
      start?: string;
      end?: string;
      group?: string;
      departmentId?: string;
      direction?: string;
      destinationType?: string;
      search?: string;
      viewMode?: ReportViewMode;
      offset?: number;
    }
  ) {
    const seq = ++previewSeqRef.current;
    setErrorMsg('');
    setRunningReport(true);
    const sDate = overrides && overrides.start !== undefined ? overrides.start : startDate;
    const eDate = overrides && overrides.end !== undefined ? overrides.end : endDate;
    if (sDate && eDate && sDate > eDate) {
      setErrorMsg('Start date cannot be after end date.');
      setRunningReport(false);
      return;
    }
    const gBy = overrides && overrides.group !== undefined ? overrides.group : groupBy;
    const dId = overrides && overrides.departmentId !== undefined ? overrides.departmentId : departmentFilter;
    const dir = overrides && overrides.direction !== undefined ? overrides.direction : directionFilter;
    const dest = overrides && overrides.destinationType !== undefined ? overrides.destinationType : destinationFilter;
    const q = overrides && overrides.search !== undefined ? overrides.search : searchFilter;
    const vMode = overrides && overrides.viewMode !== undefined ? overrides.viewMode : viewMode;
    const nextOffset = overrides && overrides.offset !== undefined ? overrides.offset : 0;
    if (nextOffset !== previewOffset) {
      setPreviewOffset(nextOffset);
    }

    try {
      const res = await apiFetch<ReportPreviewData>('/api/v1/reports/preview', {
        method: 'POST',
        body: JSON.stringify({
          reportType,
          groupBy: gBy || undefined,
          viewMode: vMode,
          siteId: numericSiteId,
          departmentId: dId === 'unassigned' ? 'unassigned' : dId ? Number(dId) : undefined,
          startDate: sDate || undefined,
          endDate: eDate || undefined,
          direction: dir || undefined,
          destinationType: dest || undefined,
          search: q.trim() || undefined,
          limit: previewLimit,
          offset: nextOffset,
        }),
      });
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPreview(res);
    } catch (err) {
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to run report preview');
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setRunningReport(false);
      }
    }
  }

  async function openReconciliationDrilldown(filter: ReportDrillFilter, title: string, trunkLabel = '', page = 1) {
    const seq = ++drillSeqRef.current;
    setDrillFilter(filter);
    setDrillTitle(title);
    setDrillTrunkLabel(trunkLabel);
    setDrillLoading(true);
    setDrillError('');
    try {
      const res = await apiFetch<{
        items: CallRecordRow[];
        total: number;
        page: number;
        limit: number;
        totals: ReconciliationTotals;
      }>('/api/v1/reports/drilldown', {
        method: 'POST',
        body: JSON.stringify({
          ...filter,
          departmentId: filter.departmentUnassigned ? 'unassigned' : filter.departmentId,
          page,
          limit: 25,
        }),
      });
      if (!mountedRef.current || seq !== drillSeqRef.current) return;
      setDrillData(res);
    } catch (err) {
      if (!mountedRef.current || seq !== drillSeqRef.current) return;
      setDrillError(err instanceof Error ? err.message : 'Failed to load reconciliation calls');
    } finally {
      if (mountedRef.current && seq === drillSeqRef.current) {
        setDrillLoading(false);
      }
    }
  }

  function buildCallPresetFromDrillFilter(filter: ReportDrillFilter, title: string): CallFilterPreset {
    let direction = filter.direction;
    let outcome: string | undefined;
    let billingStatus: string | undefined;
    let destinationType = filter.destinationType;
    let minDur: number | undefined;
    let minCost: number | undefined;
    if (!direction) {
      if (filter.reportType === 'outbound_detail' || filter.reportType === 'top_called_numbers') {
        direction = 'OUTBOUND';
      } else if (filter.reportType === 'inbound_detail') {
        direction = 'INBOUND';
      } else if (filter.reportType === 'internal_detail') {
        direction = 'INTERNAL';
      }
    }
    if (filter.reportType === 'unrated_calls') billingStatus = 'UNRATED';
    if (filter.reportType === 'long_duration_calls') minDur = 900;
    if (filter.reportType === 'high_cost_calls') minCost = 5000;
    if (filter.reportType === 'unanswered_failed') outcome = 'NOT_ANSWERED';

    return {
      view: 'calls',
      startDate: filter.startDate,
      endDate: filter.endDate,
      siteId: filter.siteId,
      departmentId: filter.departmentUnassigned ? 'unassigned' : filter.departmentId,
      direction,
      destinationType,
      outcome,
      billingStatus,
      minDur,
      minCost,
      trunkKey: filter.trunkKey,
      trunkLabel: drillTrunkLabel || filter.trunkKey,
      search: filter.search,
      defaultDrawerTab: 'accounting',
      scopeLabel: title,
    };
  }

  async function loadAlerts() {
    const seq = ++alertsSeqRef.current;
    setErrorMsg('');
    try {
      const qs = numericSiteId ? `?siteId=${numericSiteId}` : '';
      const res = await apiFetch<typeof alerts>(`/api/v1/alerts${qs}`);
      if (!mountedRef.current || seq !== alertsSeqRef.current) return;
      setAlerts(res);
      const nextDrafts: Record<number, string> = {};
      for (const r of res.rules) {
        nextDrafts[r.id] = ruleToDisplayThreshold(r);
      }
      setRuleDrafts(nextDrafts);
    } catch (err) {
      if (!mountedRef.current || seq !== alertsSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load alerts');
    }
  }

  useEffect(() => {
    setNotice('');
    setErrorMsg('');
    if (mode === 'reports') {
      loadReports();
      loadPreview(selectedReport);
    } else {
      loadAlerts();
    }
  }, [mode, siteFilter]);

  const invalidDateRange = Boolean(startDate && endDate && startDate > endDate);

  async function handleExport(format: 'csv' | 'xlsx' | 'pdf') {
    if (exporting || invalidDateRange) {
      if (invalidDateRange) setErrorMsg('Start date cannot be after end date.');
      return;
    }
    setExporting(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ jobId: number; fileName: string }>('/api/v1/reports/generate', {
        method: 'POST',
        body: JSON.stringify({
          reportType: selectedReport,
          format,
          groupBy: groupBy || undefined,
          viewMode,
          siteId: numericSiteId,
          departmentId:
            departmentFilter === 'unassigned'
              ? 'unassigned'
              : departmentFilter
                ? Number(departmentFilter)
                : undefined,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
          direction: directionFilter || undefined,
          destinationType: destinationFilter || undefined,
          search: searchFilter.trim() || undefined,
        }),
      });
      await apiDownload(`/api/v1/reports/${res.jobId}/download`, res.fileName);
      if (!mountedRef.current) return;
      setNotice(`Generated and downloaded ${res.fileName}.`);
      loadReports();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Report export failed');
    } finally {
      if (mountedRef.current) setExporting(false);
    }
  }

  function handleCopyCsv() {
    if (!preview) return;
    const allRows = preview.footer ? [...preview.rows, preview.footer] : preview.rows;
    const csvText = [
      preview.columns.map(escapeCsvCell).join(','),
      ...allRows.map((row) => row.map(escapeCsvCell).join(',')),
    ].join('\n');
    if (!navigator.clipboard?.writeText) {
      setErrorMsg('Clipboard access is unavailable. Use CSV download instead.');
      return;
    }
    navigator.clipboard
      .writeText(csvText)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedCsv(true);
        if (copiedCsvTimerRef.current) clearTimeout(copiedCsvTimerRef.current);
        copiedCsvTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setCopiedCsv(false);
        }, 1800);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setErrorMsg('Clipboard access is unavailable. Use CSV download instead.');
      });
  }

  function buildScheduleFilterPayload() {
    return {
      siteId: numericSiteId,
      departmentId: departmentFilter && departmentFilter !== 'unassigned' ? Number(departmentFilter) : undefined,
      departmentUnassigned: departmentFilter === 'unassigned' ? true : undefined,
      direction: directionFilter || undefined,
      destinationType: destinationFilter || undefined,
      search: searchFilter.trim() || undefined,
      groupBy: groupBy || undefined,
      viewMode,
    };
  }

  async function handleToggleSchedule(s: ReportSchedule) {
    if (updatingScheduleId !== null || runningScheduleId !== null || runningDueSchedules) return;
    setUpdatingScheduleId(s.id);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ ok: boolean; enabled: boolean }>(`/api/v1/reports/schedules/${s.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: !s.enabled }),
      });
      if (!mountedRef.current) return;
      setNotice(`Scheduled report "${s.name}" ${res.enabled ? 'activated' : 'paused'}.`);
      await loadReports();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update scheduled report');
    } finally {
      if (mountedRef.current) setUpdatingScheduleId(null);
    }
  }

  async function handleVerifyScheduleFilters(s: ReportSchedule, applyCurrentFilters: boolean) {
    if (updatingScheduleId !== null || runningScheduleId !== null || runningDueSchedules) return;
    setUpdatingScheduleId(s.id);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/reports/schedules/${s.id}`, {
        method: 'PUT',
        body: JSON.stringify(
          applyCurrentFilters ? { filters: buildScheduleFilterPayload() } : { verifyFilters: true }
        ),
      });
      if (!mountedRef.current) return;
      setNotice(
        applyCurrentFilters
          ? `Applied active report filters to schedule "${s.name}".`
          : `Confirmed saved filter criteria for schedule "${s.name}".`
      );
      await loadReports();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update schedule filters');
    } finally {
      if (mountedRef.current) setUpdatingScheduleId(null);
    }
  }

  async function handleCreateSchedule(e: FormEvent) {
    e.preventDefault();
    if (savingSchedule) return;
    setErrorMsg('');
    setNotice('');
    const createdName = schedName.trim();
    setSavingSchedule(true);
    try {
      const created = await apiFetch<{
        id: number;
        next_run_at: string;
        delivery_status: string;
        schedulerStatus?: SchedulerStatusInfo;
      }>('/api/v1/reports/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name: createdName,
          reportType: selectedReport,
          frequency: schedFrequency,
          format: schedFormat,
          deliveryChannel: schedChannel,
          recipients: schedRecipients,
          timezone: schedTimezone.trim() || undefined,
          filters: buildScheduleFilterPayload(),
          enabled: true,
        }),
      });
      if (!mountedRef.current) return;
      setSchedName('');
      setSchedRecipients('');
      setSchedChannel('email');
      setShowAddSchedule(false);
      const deliveryNote =
        schedChannel === 'archive_only'
          ? 'outputs saved to Export Archive only'
          : created.schedulerStatus?.deliveryConfigured || created.delivery_status === 'pending'
            ? `configured ${schedChannel} delivery enabled`
            : 'outputs saved to archive only (configure SMTP or webhook under Alerts → Delivery)';
      setNotice(`Scheduled report "${createdName}" saved — next run ${formatTimestamp(created.next_run_at)} (${deliveryNote}).`);
      await loadReports();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add scheduled report');
    } finally {
      if (mountedRef.current) setSavingSchedule(false);
    }
  }

  async function handleRunScheduleNow(s: ReportSchedule) {
    if (runningScheduleId !== null || runningDueSchedules || updatingScheduleId !== null) return;
    setRunningScheduleId(s.id);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{
        status: 'completed' | 'failed';
        deliveryStatus: string;
        fileName?: string;
        message: string;
      }>(`/api/v1/reports/schedules/${s.id}/run`, { method: 'POST' });
      if (!mountedRef.current) return;
      if (res.status === 'failed') {
        setErrorMsg(res.message);
      } else {
        setNotice(`${s.name}: ${res.message}`);
      }
      await loadReports();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to run scheduled report');
    } finally {
      if (mountedRef.current) setRunningScheduleId(null);
    }
  }

  async function handleLoadScheduleRuns(s: ReportSchedule) {
    setErrorMsg('');
    try {
      const res = await apiFetch<{
        scheduleId: number;
        scheduleName: string;
        runs: ReportScheduleRun[];
      }>(`/api/v1/reports/schedules/${s.id}/runs`);
      if (!mountedRef.current) return;
      setSelectedScheduleRuns(res);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load schedule run history');
    }
  }

  async function handleRunDueSchedules() {
    if (runningDueSchedules || runningScheduleId !== null || updatingScheduleId !== null) return;
    setRunningDueSchedules(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{
        processed: number;
        succeeded: number;
        retried: number;
        failed: number;
        skipped: number;
      }>('/api/v1/reports/schedules/run-due', { method: 'POST' });
      if (!mountedRef.current) return;
      setNotice(
        `Scheduler check complete: ${res.succeeded} succeeded, ${res.retried} queued for retry, ${res.failed} failed, ${res.skipped} skipped.`
      );
      await loadReports();
      if (selectedScheduleRuns) {
        const refreshed = await apiFetch<{
          scheduleId: number;
          scheduleName: string;
          runs: ReportScheduleRun[];
        }>(`/api/v1/reports/schedules/${selectedScheduleRuns.scheduleId}/runs`);
        if (mountedRef.current) setSelectedScheduleRuns(refreshed);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to run due schedules');
    } finally {
      if (mountedRef.current) setRunningDueSchedules(false);
    }
  }

  async function handleAckAlert(id: number) {
    if (ackingAlertId !== null || ackingSelected) return;
    setAckingAlertId(id);
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/alerts/${id}/acknowledge`, { method: 'POST' });
      if (!mountedRef.current) return;
      setSelectedAlertIds((prev) => prev.filter((x) => x !== id));
      await loadAlerts();
      onAlertsChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to acknowledge alert');
    } finally {
      if (mountedRef.current) setAckingAlertId(null);
    }
  }

  async function handleAckSelectedAlerts(ids: number[]) {
    if (ids.length === 0 || ackingSelected) return;
    setAckingSelected(true);
    setErrorMsg('');
    setNotice('');
    try {
      const results = await Promise.allSettled(
        ids.map((id) => apiFetch(`/api/v1/alerts/${id}/acknowledge`, { method: 'POST' }))
      );
      if (!mountedRef.current) return;
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      const failCount = results.length - okCount;
      setSelectedAlertIds([]);
      if (okCount > 0) {
        setNotice(`Acknowledged ${okCount} selected alert${okCount === 1 ? '' : 's'}.`);
      }
      if (failCount > 0) {
        setErrorMsg(`Failed to acknowledge ${failCount} selected alert${failCount === 1 ? '' : 's'}.`);
      }
      await loadAlerts();
      onAlertsChanged?.();
    } finally {
      if (mountedRef.current) setAckingSelected(false);
    }
  }

  async function handleAckAllAlerts() {
    if (ackingAll) return;
    setAckingAll(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ ok: boolean; updated: number }>('/api/v1/alerts/acknowledge-all', {
        method: 'POST',
        body: JSON.stringify({ siteId: numericSiteId }),
      });
      if (!mountedRef.current) return;
      setSelectedAlertIds([]);
      setNotice(
        res.updated > 0
          ? `Acknowledged ${res.updated} open alert${res.updated === 1 ? '' : 's'}.`
          : 'No open alerts remaining.'
      );
      await loadAlerts();
      onAlertsChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to acknowledge open alerts');
    } finally {
      if (mountedRef.current) setAckingAll(false);
    }
  }

  function formatRelativeTime(value: string): string {
    const trimmed = value.trim();
    const iso = /(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)
      ? trimmed
      : trimmed.includes(' ')
        ? `${trimmed.replace(' ', 'T')}Z`
        : trimmed;
    const parsed = new Date(iso);
    const ms = parsed.getTime();
    if (Number.isNaN(ms)) return formatTimestamp(value);
    const diffSec = Math.floor((Date.now() - ms) / 1000);
    if (diffSec < 60) return diffSec < 5 ? 'just now' : `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return `${diffDay}d ago`;
    return formatTimestamp(value);
  }

  function renderSeverityBadge(severity: string) {
    const norm = severity.toLowerCase();
    if (norm === 'critical') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-red-700 dark:text-red-400">
          <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Critical</span>
        </span>
      );
    }
    if (norm === 'high' || norm === 'warning') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{norm === 'high' ? 'High' : 'Warning'}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
        <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Info</span>
      </span>
    );
  }

  async function handleToggleRule(rule: AlertRule) {
    if (savingRuleId !== null) return;
    setSavingRuleId(rule.id);
    setErrorMsg('');
    setNotice('');
    try {
      await apiFetch(`/api/v1/alerts/rules/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: !rule.enabled }),
      });
      if (!mountedRef.current) return;
      setNotice(`${rule.name} ${rule.enabled ? 'disabled' : 'enabled'}.`);
      await loadAlerts();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update alert rule');
    } finally {
      if (mountedRef.current) setSavingRuleId(null);
    }
  }

  async function handleSaveRuleThreshold(rule: AlertRule) {
    if (savingRuleId !== null) return;
    setErrorMsg('');
    setNotice('');
    const draft = ruleDrafts[rule.id] ?? ruleToDisplayThreshold(rule);
    const rawThreshold = displayToRawThreshold(rule, draft);
    if (rawThreshold === null) {
      const unit = ruleUnitLabel(rule.rule_type) ?? 'value';
      setErrorMsg(`Enter a positive ${unit} threshold for ${rule.name}.`);
      return;
    }
    setSavingRuleId(rule.id);
    try {
      await apiFetch(`/api/v1/alerts/rules/${rule.id}`, {
        method: 'PUT',
        body: JSON.stringify({ thresholdValue: rawThreshold }),
      });
      if (!mountedRef.current) return;
      setNotice(`Updated threshold for ${rule.name}.`);
      await loadAlerts();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update threshold');
    } finally {
      if (mountedRef.current) setSavingRuleId(null);
    }
  }

  if (mode === 'alerts') {
    const openCount = alerts.events.filter((ev) => !ev.acknowledged).length;
    const filteredEvents = alerts.events.filter((ev) => {
      if (alertFilter === 'open') return !ev.acknowledged;
      if (alertFilter === 'ack') return Boolean(ev.acknowledged);
      return true;
    });
    const gridRules = alerts.rules.filter((r) => r.rule_type !== 'dept_spend_limit');
    const deptRule = alerts.rules.find((r) => r.rule_type === 'dept_spend_limit') ?? null;
    const deptSpendList = alerts.departmentSpend ?? [];
    const maxDeptSpend = Math.max(...deptSpendList.map((d) => d.subscriberChargeCentavos), 1);
    const deptLimitCentavos =
      deptRule && deptRule.threshold_value > 0 ? deptRule.threshold_value : maxDeptSpend;
    const deptDraft = deptRule ? ruleDrafts[deptRule.id] ?? ruleToDisplayThreshold(deptRule) : '25000';
    const deptSavedDisplay = deptRule ? ruleToDisplayThreshold(deptRule) : '25000';
    const deptDirty = Boolean(deptRule && deptDraft !== deptSavedDisplay);

    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Alerts</h1>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              {openCount} open {openCount === 1 ? 'alert needs' : 'alerts need'} attention · Call accounting rules
              evaluate completed SMDR records
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
            <button
              type="button"
              onClick={() => void loadAlerts()}
              className="glass-btn-secondary p-2 rounded-[11px] shrink-0"
              title="Refresh alerts"
              aria-label="Refresh alerts"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            {openCount > 0 && canAckAlerts && (
              <button
                type="button"
                disabled={ackingAll}
                onClick={() => setConfirmAckAll(true)}
                className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-medium whitespace-nowrap"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{ackingAll ? 'Acknowledging...' : 'Acknowledge all open'}</span>
              </button>
            )}
            <div
              className="glass-seg max-w-full overflow-x-auto flex-nowrap"
              role="tablist"
              aria-label="Alerts workspace view"
              onKeyDown={(e) => handleTabListKeyDown(e, ['feed', 'rules', 'delivery'] as const, alertTab, setAlertTab)}
            >
              <button
                type="button"
                role="tab"
                aria-selected={alertTab === 'feed'}
                tabIndex={alertTab === 'feed' ? 0 : -1}
                onClick={() => setAlertTab('feed')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
              >
                Alert Feed
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={alertTab === 'rules'}
                tabIndex={alertTab === 'rules' ? 0 : -1}
                onClick={() => setAlertTab('rules')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
              >
                Call Accounting Rules
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={alertTab === 'delivery'}
                tabIndex={alertTab === 'delivery' ? 0 : -1}
                onClick={() => setAlertTab('delivery')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
              >
                Delivery Log &amp; Retries
              </button>
            </div>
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

        {alertTab === 'delivery' ? (
          <DeliverySettingsPanel userRole={userRole} section="history" />
        ) : alertTab === 'feed' ? (
          <div key="feed" className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start ui-view-enter">
            <div className="xl:col-span-7 min-w-0 space-y-4">
            {(() => {
              const openFilteredIds = filteredEvents.filter((ev) => !ev.acknowledged).map((ev) => ev.id);
              const selectedOpenIds = selectedAlertIds.filter((id) => openFilteredIds.includes(id));

              const groupMap = new Map<string, { key: string; title: string; pbxName: string; severity: string; events: AlertEvent[] }>();
              for (const ev of filteredEvents) {
                const pbxName = ev.pbx_name || 'System';
                const key = `${ev.title}|${pbxName}|${ev.severity}`;
                const existing = groupMap.get(key);
                if (existing) {
                  existing.events.push(ev);
                } else {
                  groupMap.set(key, { key, title: ev.title, pbxName, severity: ev.severity, events: [ev] });
                }
              }
              const groupedAlerts = Array.from(groupMap.values());

              const toggleId = (id: number) => {
                setSelectedAlertIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
              };
              const toggleGroupSelection = (groupOpenIds: number[], allChecked: boolean) => {
                if (allChecked) {
                  const removeSet = new Set(groupOpenIds);
                  setSelectedAlertIds((prev) => prev.filter((id) => !removeSet.has(id)));
                } else {
                  setSelectedAlertIds((prev) => Array.from(new Set([...prev, ...groupOpenIds])));
                }
              };

              return (
                <div className="glass-panel rounded-[18px] overflow-hidden">
                  <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-3">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Alert Events</h2>
                      <span className="text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                        {filteredEvents.length} {filteredEvents.length === 1 ? 'event' : 'events'}
                        {groupedAlerts.length < filteredEvents.length ? ` · ${groupedAlerts.length} groups` : ''}
                      </span>
                      {canAckAlerts && selectedOpenIds.length > 0 && (
                        <button
                          type="button"
                          disabled={ackingSelected}
                          onClick={() => void handleAckSelectedAlerts(selectedOpenIds)}
                          className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-semibold whitespace-nowrap disabled:opacity-50"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>{ackingSelected ? 'Acknowledging...' : `Acknowledge selected (${selectedOpenIds.length})`}</span>
                        </button>
                      )}
                    </div>

                    <div className="glass-seg" role="group" aria-label="Filter events">
                      {(
                        [
                          ['all', 'All Events'],
                          ['open', 'Open'],
                          ['ack', 'Acknowledged'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={alertFilter === id}
                          onClick={() => setAlertFilter(id)}
                          className="glass-seg-btn text-slate-700 dark:text-slate-300"
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="divide-y divide-[var(--glass-line)] text-xs">
                    {groupedAlerts.length === 0 ? (
                      <div className="p-6 text-center text-slate-500 dark:text-slate-400">
                        No matching alert events recorded.
                      </div>
                    ) : (
                      groupedAlerts.map((group) => {
                        const groupOpenIds = group.events.filter((e) => !e.acknowledged).map((e) => e.id);
                        const allGroupSelected = groupOpenIds.length > 0 && groupOpenIds.every((id) => selectedAlertIds.includes(id));
                        const someGroupSelected = groupOpenIds.some((id) => selectedAlertIds.includes(id));
                        const isMulti = group.events.length > 1;
                        const isExpanded = Boolean(expandedAlertGroups[group.key]);
                        const latest = group.events[0];

                        if (!isMulti) {
                          const ev = latest;
                          return (
                            <div key={ev.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                              <div className="flex items-start gap-3 min-w-0 flex-1">
                                {canAckAlerts && !ev.acknowledged && (
                                  <input
                                    type="checkbox"
                                    checked={selectedAlertIds.includes(ev.id)}
                                    onChange={() => toggleId(ev.id)}
                                    aria-label={`Select alert ${ev.title} on ${group.pbxName}`}
                                    className="mt-0.5 rounded border-slate-400 dark:border-slate-600 accent-[var(--accent-primary)] w-4 h-4 shrink-0"
                                  />
                                )}
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-semibold text-slate-900 dark:text-slate-100">
                                    {renderSeverityBadge(ev.severity)}
                                    <span className="truncate">{ev.title} · {group.pbxName}</span>
                                  </div>
                                  <div className="text-slate-600 dark:text-slate-400 mt-0.5">{ev.details}</div>
                                  <div
                                    className="text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums"
                                    title={formatTimestamp(ev.created_at)}
                                  >
                                    {formatRelativeTime(ev.created_at)}
                                  </div>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-2 shrink-0 w-full sm:w-auto justify-end sm:justify-start">
                                {onNavigateCalls && (
                                  <button
                                    type="button"
                                    onClick={() => onNavigateCalls(getCallPresetForEvent(ev))}
                                    className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[11px] font-medium whitespace-nowrap"
                                  >
                                    <ExternalLink className="w-3 h-3" />
                                    <span>View calls</span>
                                  </button>
                                )}
                                {ev.acknowledged ? (
                                  <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                                    Ack by {ev.acknowledged_by}
                                  </span>
                                ) : canAckAlerts ? (
                                  <button
                                    type="button"
                                    disabled={ackingAlertId !== null || ackingSelected}
                                    onClick={() => void handleAckAlert(ev.id)}
                                    className="glass-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    <span>{ackingAlertId === ev.id ? 'Saving...' : 'Acknowledge'}</span>
                                  </button>
                                ) : (
                                  <span className="text-amber-700 dark:text-amber-300 font-medium">Open</span>
                                )}
                              </div>
                            </div>
                          );
                        }

                        return (
                          <div key={group.key}>
                            <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                              <div className="flex items-start gap-3 min-w-0 flex-1">
                                {canAckAlerts && groupOpenIds.length > 0 && (
                                  <input
                                    type="checkbox"
                                    checked={allGroupSelected}
                                    ref={(el) => {
                                      if (el) el.indeterminate = someGroupSelected && !allGroupSelected;
                                    }}
                                    onChange={() => toggleGroupSelection(groupOpenIds, allGroupSelected)}
                                    aria-label={`Select all open alerts in ${group.title} on ${group.pbxName}`}
                                    className="mt-0.5 rounded border-slate-400 dark:border-slate-600 accent-[var(--accent-primary)] w-4 h-4 shrink-0"
                                  />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-semibold text-slate-900 dark:text-slate-100">
                                    {renderSeverityBadge(group.severity)}
                                    <span>
                                      {group.title}: {group.events.length} calls · {group.pbxName}
                                    </span>
                                  </div>
                                  <div className="text-slate-600 dark:text-slate-400 mt-0.5 truncate">
                                    Latest: {latest.details}
                                  </div>
                                  <div
                                    className="text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums"
                                    title={formatTimestamp(latest.created_at)}
                                  >
                                    Latest {formatRelativeTime(latest.created_at)}
                                    {groupOpenIds.length > 0 ? ` · ${groupOpenIds.length} open` : ' · All acknowledged'}
                                  </div>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <button
                                  type="button"
                                  aria-expanded={isExpanded}
                                  onClick={() =>
                                    setExpandedAlertGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                                  }
                                  className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[11px] font-medium whitespace-nowrap"
                                >
                                  {isExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                                  <span>{isExpanded ? 'Hide' : `Expand (${group.events.length})`}</span>
                                </button>
                                {canAckAlerts && groupOpenIds.length > 0 && (
                                  <button
                                    type="button"
                                    disabled={ackingSelected}
                                    onClick={() => void handleAckSelectedAlerts(groupOpenIds)}
                                    className="glass-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Ack group ({groupOpenIds.length})</span>
                                  </button>
                                )}
                              </div>
                            </div>

                            {isExpanded && (
                              <div className="border-t border-[var(--glass-line)] divide-y divide-[var(--glass-line)] bg-slate-500/[0.03] pl-6">
                                {group.events.map((ev) => (
                                  <div key={ev.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
                                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                      {canAckAlerts && !ev.acknowledged && (
                                        <input
                                          type="checkbox"
                                          checked={selectedAlertIds.includes(ev.id)}
                                          onChange={() => toggleId(ev.id)}
                                          aria-label={`Select alert event ${ev.id}`}
                                          className="mt-0.5 rounded border-slate-400 dark:border-slate-600 accent-[var(--accent-primary)] w-4 h-4 shrink-0"
                                        />
                                      )}
                                      <div className="min-w-0">
                                        <div className="text-slate-700 dark:text-slate-300">{ev.details}</div>
                                        <div
                                          className="text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums"
                                          title={formatTimestamp(ev.created_at)}
                                        >
                                          {formatRelativeTime(ev.created_at)}
                                        </div>
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0">
                                      {onNavigateCalls && (
                                        <button
                                          type="button"
                                          onClick={() => onNavigateCalls(getCallPresetForEvent(ev))}
                                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[11px] font-medium whitespace-nowrap"
                                        >
                                          <ExternalLink className="w-3 h-3" />
                                          <span>View calls</span>
                                        </button>
                                      )}
                                      {ev.acknowledged ? (
                                        <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                                          Ack by {ev.acknowledged_by}
                                        </span>
                                      ) : canAckAlerts ? (
                                        <button
                                          type="button"
                                          disabled={ackingAlertId !== null || ackingSelected}
                                          onClick={() => void handleAckAlert(ev.id)}
                                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                                        >
                                          <Check className="w-3.5 h-3.5" />
                                          <span>{ackingAlertId === ev.id ? 'Saving...' : 'Acknowledge'}</span>
                                        </button>
                                      ) : (
                                        <span className="text-amber-700 dark:text-amber-300 font-medium">Open</span>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })()}

            <div className="glass-panel rounded-[14px] px-4 py-3 text-xs text-slate-600 dark:text-slate-400">
              These are post-call alerts based on completed SMDR records. They flag activity after it ends and cannot
              block a call in progress.
            </div>
            </div>

            <div className="xl:col-span-5 min-w-0 space-y-3 xl:sticky xl:top-1">
              <div className="flex items-center justify-between px-1">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  SMTP &amp; Webhooks
                </h2>
                <button
                  type="button"
                  onClick={() => setAlertTab('delivery')}
                  className="text-xs font-medium text-[var(--dashboard-accent)] hover:underline"
                >
                  View delivery log &amp; retries &rarr;
                </button>
              </div>
              <DeliverySettingsPanel userRole={userRole} section="config" compact={true} />
            </div>
          </div>
        ) : (
          <div key="rules" className="space-y-5 ui-view-enter">
            {/* Call Accounting Rules Grid */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {gridRules.map((r) => {
                const unit = ruleUnitLabel(r.rule_type);
                const draftVal = ruleDrafts[r.id] ?? ruleToDisplayThreshold(r);
                const savedDisplay = ruleToDisplayThreshold(r);
                const isDirty = draftVal !== savedDisplay;
                const matches = r.matchingCount ?? 0;
                const matchLabel =
                  r.rule_type === 'repeated_destination'
                    ? `${matches} flagged ${matches === 1 ? 'number' : 'numbers'}`
                    : `${matches} matching ${matches === 1 ? 'call' : 'calls'}`;

                return (
                  <div key={r.id} className="glass-panel rounded-[18px] p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{r.name}</div>
                          <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">{r.description}</div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(r.enabled)}
                          aria-label={`Enable ${r.name}`}
                          disabled={!canManageSchedules || savingRuleId !== null}
                          onClick={() => void handleToggleRule(r)}
                          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 mt-0.5 ${
                            r.enabled ? 'bg-[var(--accent-primary)]' : 'bg-slate-300 dark:bg-slate-700'
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform mt-0.5 ${
                              r.enabled ? 'translate-x-4.5' : 'translate-x-0.5'
                            }`}
                          />
                        </button>
                      </div>

                      {unit && (
                        <div className="flex flex-wrap items-end gap-2 text-xs">
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">{unit}</span>
                            <input
                              type="number"
                              min={r.rule_type === 'repeated_destination' ? 2 : 1}
                              step={unit === 'PHP' ? '1' : '1'}
                              disabled={!canManageSchedules || savingRuleId !== null}
                              value={draftVal}
                              onChange={(e) =>
                                setRuleDrafts((prev) => ({
                                  ...prev,
                                  [r.id]: e.target.value,
                                }))
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && canManageSchedules && isDirty) {
                                  e.preventDefault();
                                  void handleSaveRuleThreshold(r);
                                }
                              }}
                              className="glass-input w-28 px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
                              aria-label={`${r.name} (${unit})`}
                            />
                          </label>
                          {canManageSchedules && isDirty && (
                            <button
                              type="button"
                              disabled={savingRuleId !== null}
                              onClick={() => void handleSaveRuleThreshold(r)}
                              className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                            >
                              {savingRuleId === r.id ? 'Saving...' : 'Save'}
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-[var(--glass-line)] text-xs">
                      <span
                        className={`font-medium tabular-nums ${
                          matches > 0
                            ? 'text-amber-700 dark:text-amber-300'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {matchLabel}
                      </span>
                      {onNavigateCalls && matches > 0 && (
                        <button
                          type="button"
                          onClick={() => onNavigateCalls(getCallPresetForAlertRule(r))}
                          className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[11px] font-medium whitespace-nowrap"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>View calls</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Department Spending Limit */}
            <div className="glass-panel rounded-[18px] p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {deptRule ? deptRule.name : 'Department spending limit'}
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    {deptRule
                      ? deptRule.description
                      : 'Cumulative billable call spend compared against departmental spending threshold'}
                  </p>
                </div>
                {deptRule && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(deptRule.enabled)}
                    aria-label={`Enable ${deptRule.name}`}
                    disabled={!canManageSchedules || savingRuleId !== null}
                    onClick={() => void handleToggleRule(deptRule)}
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors disabled:opacity-50 mt-0.5 ${
                      deptRule.enabled ? 'bg-[var(--accent-primary)]' : 'bg-slate-300 dark:bg-slate-700'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform mt-0.5 ${
                        deptRule.enabled ? 'translate-x-4.5' : 'translate-x-0.5'
                      }`}
                    />
                  </button>
                )}
              </div>

              {deptRule && (
                <div className="flex flex-wrap items-end gap-2 text-xs">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-slate-600 dark:text-slate-400">Limit (PHP)</span>
                    <input
                      type="number"
                      min={1}
                      step="100"
                      disabled={!canManageSchedules || savingRuleId !== null}
                      value={deptDraft}
                      onChange={(e) =>
                        setRuleDrafts((prev) => ({
                          ...prev,
                          [deptRule.id]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && canManageSchedules && deptDirty) {
                          e.preventDefault();
                          void handleSaveRuleThreshold(deptRule);
                        }
                      }}
                      className="glass-input w-36 px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
                      aria-label="Department spending limit (PHP)"
                    />
                  </label>
                  {canManageSchedules && deptDirty && (
                    <button
                      type="button"
                      disabled={savingRuleId !== null}
                      onClick={() => void handleSaveRuleThreshold(deptRule)}
                      className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold disabled:opacity-60"
                    >
                      {savingRuleId === deptRule.id ? 'Saving...' : 'Save'}
                    </button>
                  )}
                </div>
              )}

              {deptSpendList.length === 0 ? (
                <div className="text-xs text-slate-500 dark:text-slate-400">No departmental spend recorded yet.</div>
              ) : (
                (() => {
                  const tokens = getChartTokens(darkMode, accentHue);
                  const limitPhp = Number((deptLimitCentavos / 100).toFixed(2));
                  const orderedDepts = [...deptSpendList].slice(0, 10).reverse();
                  const deptLimitOption = {
                    tooltip: {
                      trigger: 'axis' as const,
                      axisPointer: { type: 'shadow' as const },
                      ...tokens.tooltip,
                      formatter: (params: Array<{ dataIndex: number }>) => {
                        const d = orderedDepts[params[0]?.dataIndex ?? 0];
                        if (!d) return '';
                        const pct = Math.round((d.subscriberChargeCentavos / Math.max(1, deptLimitCentavos)) * 100);
                        return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(d.departmentName)} (${escapeHtml(d.division)})</div>
                          <div style="font-family:'JetBrains Mono',monospace;font-size:11px">
                            Billed: <strong>${formatPhp(d.subscriberChargeCentavos)}</strong> (${pct}% of limit)<br/>
                            Base: ${formatPhp(d.baseCostCentavos)} · ${d.callCount.toLocaleString()} calls
                          </div>`;
                      },
                    },
                    grid: { top: 22, right: 86, bottom: 18, left: 136 },
                    xAxis: {
                      type: 'value' as const,
                      max: (val: { max: number }) => Math.max(val.max, limitPhp * 1.08),
                      splitLine: { lineStyle: { color: tokens.gridLine } },
                      axisLabel: {
                        color: tokens.textSecondary,
                        fontSize: 10,
                        fontFamily: 'JetBrains Mono',
                        formatter: (v: number) => (v >= 1000 ? `₱${(v / 1000).toFixed(0)}k` : `₱${v}`),
                      },
                    },
                    yAxis: {
                      type: 'category' as const,
                      data: orderedDepts.map((d) =>
                        d.departmentName.length > 18 ? `${d.departmentName.slice(0, 17)}…` : d.departmentName
                      ),
                      axisLine: { show: false },
                      axisTick: { show: false },
                      axisLabel: { color: tokens.textPrimary, fontSize: 11 },
                    },
                    series: [
                      {
                        name: 'Billed Spend',
                        type: 'bar',
                        barMaxWidth: 13,
                        itemStyle: {
                          borderRadius: [0, 5, 5, 0],
                          color: (p: { dataIndex: number }) => {
                            const d = orderedDepts[p.dataIndex];
                            if (!d) return tokens.palette[0];
                            const rawPct = Math.round((d.subscriberChargeCentavos / Math.max(1, deptLimitCentavos)) * 100);
                            if (d.subscriberChargeCentavos > deptLimitCentavos) return '#f43f5e';
                            if (rawPct >= 80) return '#f59e0b';
                            return tokens.palette[0];
                          },
                        },
                        label: {
                          show: true,
                          position: 'right' as const,
                          color: tokens.textSecondary,
                          fontSize: 10,
                          fontFamily: 'JetBrains Mono',
                          formatter: (p: { dataIndex: number }) => {
                            const d = orderedDepts[p.dataIndex];
                            return d ? formatPhp(d.subscriberChargeCentavos) : '';
                          },
                        },
                        markLine: {
                          symbol: ['none', 'none'],
                          label: {
                            formatter: `Limit ${formatPhp(deptLimitCentavos)}`,
                            position: 'insideEndTop' as const,
                            color: '#f59e0b',
                            fontSize: 10,
                            fontFamily: 'JetBrains Mono',
                          },
                          lineStyle: { color: '#f59e0b', type: 'dashed' as const, width: 1.5 },
                          data: [{ xAxis: limitPhp }],
                        },
                        data: orderedDepts.map((d) => Number((d.subscriberChargeCentavos / 100).toFixed(2))),
                      },
                    ],
                  };

                  return (
                    <div className="space-y-3 pt-1">
                      <EChartPanel
                        option={deptLimitOption}
                        height={Math.max(170, orderedDepts.length * 34 + 44)}
                        dark={darkMode}
                        ariaLabel="Department spend against configured alert limit"
                        summaryText={`${orderedDepts.length} departments compared against a ${formatPhp(deptLimitCentavos)} limit`}
                        onItemClick={(payload) => {
                          const dept = orderedDepts[payload.dataIndex];
                          if (dept && onNavigateCalls) {
                            onNavigateCalls({
                              departmentId: dept.departmentId,
                              departmentName: dept.departmentName,
                            });
                          }
                        }}
                      />
                    </div>
                  );
                })()
              )}
            </div>
          </div>
        )}

        <ConfirmDialog
          open={confirmAckAll}
          title={`Acknowledge all ${openCount} open alert${openCount === 1 ? '' : 's'}?`}
          description="Every currently open alert in this scope will be marked as acknowledged under your operator account."
          confirmLabel="Acknowledge all"
          variant="primary"
          busy={ackingAll}
          onCancel={() => setConfirmAckAll(false)}
          onConfirm={() => {
            setConfirmAckAll(false);
            void handleAckAllAlerts();
          }}
        />
      </div>
    );
  }

  const filteredCatalog =
    tierFilter === 'ALL' ? catalog : catalog.filter((item) => item.priority === tierFilter);
  const currentDef = catalog.find((item) => item.id === selectedReport);
  const tierDisplay: Record<string, string> = { P0: 'Core', P1: 'Standard', P2: 'Advanced' };
  const currentSiteLabel =
    siteFilter === 'all'
      ? 'all sites'
      : reportSites.find((s) => String(s.id) === siteFilter)?.name ?? `Site #${siteFilter}`;
  const dateRangeLabel =
    startDate && endDate
      ? `${startDate} to ${endDate}`
      : startDate
        ? `from ${startDate}`
        : endDate
          ? `through ${endDate}`
          : 'all recorded dates';
  const hasExtraFilters = Boolean(
    startDate || endDate || departmentFilter || directionFilter || destinationFilter || searchFilter.trim()
  );

  const isRightAlignedCol = (colName: string, idx: number, isCallMode: boolean) => {
    if (isCallMode) {
      return idx >= 5 || colName === 'Duration' || colName === 'Cost' || colName === 'Billed price';
    }
    return idx > 0;
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Reports</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Run any report against the selected date range, site, and filters. Scheduling, CSV, Excel, and PDF export run against live records.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              loadReports();
              loadPreview(selectedReport);
            }}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
            title="Refresh reports catalog and preview"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            disabled={exporting || invalidDateRange}
            onClick={() => void handleExport('csv')}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </button>
          <button
            type="button"
            disabled={exporting || invalidDateRange}
            onClick={() => void handleExport('xlsx')}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel (.xlsx)</span>
          </button>
          <button
            type="button"
            disabled={exporting || invalidDateRange}
            onClick={() => void handleExport('pdf')}
            className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-[11px] whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{exporting ? 'Exporting...' : 'Download PDF'}</span>
          </button>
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

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)] gap-5 items-start">
        {/* Left Sidebar: Report Catalog */}
        <section
          ref={catalogSectionRef}
          style={catalogHeight !== null ? { height: `${catalogHeight}px` } : undefined}
          className="glass-panel rounded-[18px] overflow-hidden flex flex-col lg:sticky lg:top-[84px]"
        >
          <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2 shrink-0">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Report catalog</h2>
            <div className="glass-seg" role="group" aria-label="Filter report tiers">
              {(
                [
                  ['ALL', 'All'],
                  ['P0', 'Core'],
                  ['P1', 'Standard'],
                  ['P2', 'Advanced'],
                ] as const
              ).map(([tier, label]) => (
                <button
                  key={tier}
                  type="button"
                  aria-pressed={tierFilter === tier}
                  onClick={() => setTierFilter(tier)}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-2 flex-1 min-h-0 max-h-[420px] lg:max-h-none overflow-y-auto space-y-0.5">
            {filteredCatalog.map((item) => {
              const selected = selectedReport === item.id;
              const tier = item.tierLabel || tierDisplay[item.priority] || item.priority;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    const nextGroup = item.defaultGroup || groupBy;
                    setSelectedReport(item.id);
                    setGroupBy(nextGroup);
                    loadPreview(item.id, { group: nextGroup });
                  }}
                  style={
                    selected
                      ? {
                          backgroundColor: 'var(--accent-soft)',
                          borderColor: 'var(--accent-soft-border)',
                        }
                      : undefined
                  }
                  className={`w-full flex items-center gap-2.5 text-left px-3 py-2.5 rounded-[12px] border transition-colors ${
                    selected
                      ? 'text-slate-950 dark:text-white'
                      : 'border-transparent hover:bg-[var(--glass-hover)] text-slate-800 dark:text-slate-200'
                  }`}
                >
                  <span
                    className="px-2 py-0.5 rounded-[6px] text-[11px] font-medium shrink-0"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent-primary)',
                    }}
                  >
                    {tier}
                  </span>
                  <span className="text-xs font-medium leading-snug truncate" title={item.description}>
                    {item.name}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Right Stack: Active Report Runner + Scheduled Reports + Export Archive */}
        <div className="space-y-5 min-w-0">
          {/* Active Report Runner */}
          <section className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {currentDef?.name || preview?.title || 'Report'}
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  {(currentDef?.tierLabel || tierDisplay[currentDef?.priority || 'P0'] || 'Core')} report
                  {currentDef?.description ? ` · ${currentDef.description}` : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div
                  className="glass-seg"
                  role="tablist"
                  aria-label="Report reconciliation view"
                  onKeyDown={(e) =>
                    handleTabListKeyDown(e, ['standard', 'usage', 'cost'] as const, viewMode, (next) => {
                      setViewMode(next);
                      loadPreview(selectedReport, { viewMode: next });
                    })
                  }
                >
                  {(
                    [
                      ['standard', 'Summary'],
                      ['usage', 'Usage View'],
                      ['cost', 'Cost View'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={viewMode === id}
                      tabIndex={viewMode === id ? 0 : -1}
                      onClick={() => {
                        setViewMode(id);
                        loadPreview(selectedReport, { viewMode: id });
                      }}
                      className="glass-seg-btn text-slate-700 dark:text-slate-300"
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={runningReport || invalidDateRange}
                  onClick={() => void loadPreview(selectedReport)}
                  className="glass-btn-primary px-3.5 py-2 text-xs font-semibold rounded-[11px] whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  {runningReport ? 'Running...' : 'Run report'}
                </button>
              </div>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {/* Filter & Grouping Toolbar */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3 items-end">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">Group by</span>
                  <select
                    value={groupBy}
                    onChange={(e) => {
                      const nextGroup = e.target.value;
                      setGroupBy(nextGroup);
                      loadPreview(selectedReport, { group: nextGroup });
                    }}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    {(groupOptions.length > 0
                      ? groupOptions
                      : [
                          { id: 'ext', label: 'Extension' },
                          { id: 'emp', label: 'Employee' },
                          { id: 'dept', label: 'Department' },
                          { id: 'site', label: 'Site' },
                          { id: 'dest', label: 'Destination type' },
                          { id: 'day', label: 'Day' },
                          { id: 'hour', label: 'Hour' },
                          { id: 'tg', label: 'Trunk group' },
                          { id: 'acct', label: 'Account code' },
                          { id: 'div', label: 'Division' },
                          { id: 'num', label: 'Called number' },
                          { id: 'call', label: 'Call' },
                        ]
                    ).map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">Start date</span>
                  <input
                    type="date"
                    aria-label="Report start date"
                    value={startDate}
                    onChange={(e) => {
                      const v = e.target.value;
                      setStartDate(v);
                      loadPreview(selectedReport, { start: v });
                    }}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">End date</span>
                  <input
                    type="date"
                    aria-label="Report end date"
                    value={endDate}
                    onChange={(e) => {
                      const v = e.target.value;
                      setEndDate(v);
                      loadPreview(selectedReport, { end: v });
                    }}
                    className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">Department</span>
                  <select
                    value={departmentFilter}
                    onChange={(e) => {
                      const v = e.target.value;
                      setDepartmentFilter(v);
                      loadPreview(selectedReport, { departmentId: v });
                    }}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    <option value="">All departments</option>
                    {(!userRole || !['Department Manager', 'Employee'].includes(userRole)) && (
                      <option value="unassigned">Unassigned</option>
                    )}
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-slate-600 dark:text-slate-400">Direction / Dest</span>
                  <select
                    value={directionFilter || (destinationFilter ? `DEST:${destinationFilter}` : '')}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v.startsWith('DEST:')) {
                        const destVal = v.slice(5);
                        setDirectionFilter('');
                        setDestinationFilter(destVal);
                        loadPreview(selectedReport, { direction: '', destinationType: destVal });
                      } else {
                        setDirectionFilter(v);
                        setDestinationFilter('');
                        loadPreview(selectedReport, { direction: v, destinationType: '' });
                      }
                    }}
                    className="glass-input px-2.5 py-1.5 rounded-[11px]"
                  >
                    <option value="">All traffic</option>
                    <option value="OUTBOUND">Outbound</option>
                    <option value="INBOUND">Inbound</option>
                    <option value="INTERNAL">Internal</option>
                    <option value="DEST:LOCAL">Dest: Local</option>
                    <option value="DEST:NDD">Dest: NDD</option>
                    <option value="DEST:MOBILE">Dest: Mobile</option>
                    <option value="DEST:IDD">Dest: IDD</option>
                    <option value="DEST:TOLL_FREE">Dest: Toll-Free</option>
                    <option value="DEST:PRIVATE_NETWORK">Dest: Private / Tie</option>
                  </select>
                </label>

                <div className="flex items-end gap-1.5">
                  <label className="flex flex-col gap-1 flex-1 min-w-0">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Filter party / acct</span>
                    <input
                      type="text"
                      placeholder="Ext, number, code..."
                      value={searchFilter}
                      onChange={(e) => setSearchFilter(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          loadPreview(selectedReport);
                        }
                      }}
                      className="glass-input px-2.5 py-1.5 rounded-[11px] w-full"
                    />
                  </label>
                  {hasExtraFilters && (
                    <button
                      type="button"
                      onClick={() => {
                        setStartDate('');
                        setEndDate('');
                        setDepartmentFilter('');
                        setDirectionFilter('');
                        setDestinationFilter('');
                        setSearchFilter('');
                        loadPreview(selectedReport, {
                          start: '',
                          end: '',
                          departmentId: '',
                          direction: '',
                          destinationType: '',
                          search: '',
                        });
                      }}
                      className="glass-btn-secondary px-2.5 py-1.5 rounded-[11px] whitespace-nowrap shrink-0"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {/* Scope summary line */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-slate-600 dark:text-slate-400">
                <span>
                  {currentDef?.name || preview?.title}, {dateRangeLabel}, {currentSiteLabel}.{' '}
                  <strong className="font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {(preview?.totalCalls ?? 0).toLocaleString()}
                  </strong>{' '}
                  calls in scope
                  {preview && (preview.totalRows ?? preview.rows.length) > 0
                    ? ` · Preview showing ${( (preview.previewOffset ?? 0) + 1 ).toLocaleString()}–${((preview.previewOffset ?? 0) + preview.rows.length).toLocaleString()} of ${(preview.totalRows ?? preview.rows.length).toLocaleString()} rows (CSV/Excel/PDF exports include all rows).`
                    : '.'}
                </span>
                {preview?.reconciliation && preview.reconciliation.totals.calls > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      openReconciliationDrilldown(
                        {
                          reportType: selectedReport,
                          startDate: startDate || undefined,
                          endDate: endDate || undefined,
                          siteId: numericSiteId,
                          departmentId:
                            departmentFilter && departmentFilter !== 'unassigned'
                              ? Number(departmentFilter)
                              : undefined,
                          departmentUnassigned: departmentFilter === 'unassigned' ? true : undefined,
                          direction: directionFilter || undefined,
                          destinationType: destinationFilter || undefined,
                          search: searchFilter.trim() || undefined,
                        },
                        `${currentDef?.name || 'Report'} · All Matching Calls`
                      )
                    }
                    className="text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Inspect matching calls ({preview.reconciliation.totals.calls.toLocaleString()})</span>
                  </button>
                )}
              </div>

              {/* Visual Analytics Breakdown (Unified Usage vs Cost Bar Comparison + Interactive Destination Donut) */}
              {preview?.reconciliation && preview.reconciliation.totals.calls > 0 && (() => {
                const rec = preview.reconciliation;
                const tokens = getChartTokens(darkMode, accentHue);
                const barSource = rec.byTrunk.length > 1 ? rec.byTrunk.slice(0, 7) : rec.bySite.slice(0, 7);
                const isCostMode = viewMode === 'cost';
                const totalCostWeight = rec.byDestination.reduce((s, d) => s + d.totalWithTaxCentavos, 0);
                const useCostWeight = isCostMode && totalCostWeight > 0;
                const totalWeight = Math.max(
                  1,
                  rec.byDestination.reduce((s, d) => s + (isCostMode ? d.totalWithTaxCentavos : d.calls), 0)
                );

                const destDonutItems: DonutSliceItem[] = rec.byDestination.slice(0, 6).map((d, idx) => {
                  const val = isCostMode ? d.totalWithTaxCentavos : d.calls;
                  return {
                    key: d.destinationType || d.label,
                    label: d.destinationLabel || d.label,
                    value: val,
                    displayValue: isCostMode ? formatPhp(d.totalWithTaxCentavos) : `${d.calls.toLocaleString()} calls`,
                    secondaryValue: isCostMode
                      ? `${d.calls.toLocaleString()} calls · Base ${formatPhp(d.baseCostCentavos)}`
                      : `Talk ${formatDuration(d.durationSec)}`,
                    pct: isCostMode ? (useCostWeight ? (val / totalWeight) * 100 : 0) : (val / totalWeight) * 100,
                    color: tokens.palette[idx % tokens.palette.length],
                  };
                });

                const barOption = {
                  tooltip: {
                    trigger: 'axis' as const,
                    axisPointer: { type: 'shadow' as const },
                    ...tokens.tooltip,
                    formatter: (
                      params: Array<{
                        axisValue?: string;
                        dataIndex: number;
                        seriesName: string;
                        value: number;
                        color: string;
                      }>
                    ) => {
                      if (!Array.isArray(params) || params.length === 0) return '';
                      const row = barSource[params[0].dataIndex];
                      const heading = escapeHtml(row?.label ?? params[0].axisValue ?? '');
                      const lines = params
                        .map((p) => {
                          const formatted = isCostMode
                            ? `₱${Number(p.value ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                            : `${Number(p.value ?? 0).toLocaleString()} calls`;
                          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;font-size:11px;margin-top:2px">
                            <span><span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${escapeHtml(p.color)};margin-right:6px"></span>${escapeHtml(p.seriesName)}</span>
                            <strong style="font-family:'JetBrains Mono',monospace">${formatted}</strong>
                          </div>`;
                        })
                        .join('');
                      const extra = row
                        ? `<div style="margin-top:4px;opacity:0.75;font-size:11px;font-family:'JetBrains Mono',monospace">${row.calls.toLocaleString()} calls · Talk ${formatDuration(row.durationSec)}</div>`
                        : '';
                      return `<div style="font-weight:600;margin-bottom:4px">${heading}</div>${lines}${extra}`;
                    },
                  },
                  ...(() => {
                    const layout = buildBarChartLayout(tokens, { top: 34, bottom: 16, left: 10, right: 12, maxLabelWidth: 88 });
                    return {
                      legend: layout.legend,
                      grid: layout.grid,
                      xAxis: {
                        type: 'category' as const,
                        data: barSource.map((r) => r.label),
                        axisLine: { lineStyle: { color: tokens.axisLine } },
                        axisTick: { show: false },
                        axisLabel: layout.xAxisLabel,
                      },
                    };
                  })(),
                  yAxis: {
                    type: 'value' as const,
                    splitNumber: 3,
                    splitLine: { lineStyle: { color: tokens.gridLine } },
                    axisLabel: {
                      color: tokens.textSecondary,
                      fontSize: 10,
                      fontFamily: 'JetBrains Mono',
                      formatter: (v: number) => (isCostMode ? (v >= 1000 ? `₱${(v / 1000).toFixed(0)}k` : `₱${v}`) : `${v}`),
                    },
                  },
                  series: isCostMode
                    ? [
                        {
                          name: 'Carrier Cost',
                          type: 'bar',
                          barMaxWidth: 14,
                          itemStyle: { color: tokens.palette[2], borderRadius: [4, 4, 0, 0] },
                          data: barSource.map((r) => Number((r.baseCostCentavos / 100).toFixed(2))),
                        },
                        {
                          name: 'Internal Charge',
                          type: 'bar',
                          barMaxWidth: 14,
                          itemStyle: { color: tokens.palette[1], borderRadius: [4, 4, 0, 0] },
                          data: barSource.map((r) => Number((r.subscriberChargeCentavos / 100).toFixed(2))),
                        },
                        {
                          name: 'Total incl. VAT',
                          type: 'bar',
                          barMaxWidth: 14,
                          itemStyle: { color: tokens.palette[0], borderRadius: [4, 4, 0, 0] },
                          data: barSource.map((r) => Number((r.totalWithTaxCentavos / 100).toFixed(2))),
                        },
                      ]
                    : [
                        {
                          name: 'Total Calls',
                          type: 'bar',
                          barMaxWidth: 16,
                          itemStyle: { color: tokens.palette[0], borderRadius: [4, 4, 0, 0] },
                          data: barSource.map((r) => r.calls),
                        },
                        {
                          name: 'Answered',
                          type: 'bar',
                          barMaxWidth: 16,
                          itemStyle: { color: tokens.palette[1], borderRadius: [4, 4, 0, 0] },
                          data: barSource.map((r) => r.answeredCalls),
                        },
                      ],
                };

                return (
                  <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
                    <div className="xl:col-span-7 glass-subsurface border border-[var(--glass-line)] rounded-[14px] p-4">
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {isCostMode
                            ? `Cost Reconciliation by ${rec.byTrunk.length > 1 ? 'Trunk / Route' : 'Site'}`
                            : `Call Volume & Answer Rate by ${rec.byTrunk.length > 1 ? 'Trunk / Route' : 'Site'}`}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">Click bar to reconcile</span>
                      </div>
                      <EChartPanel
                        option={barOption}
                        height={216}
                        dark={darkMode}
                        ariaLabel={
                          isCostMode
                            ? `Cost reconciliation bar chart by ${rec.byTrunk.length > 1 ? 'trunk' : 'site'}`
                            : `Call volume and answer rate bar chart by ${rec.byTrunk.length > 1 ? 'trunk' : 'site'}`
                        }
                        summaryText={`${barSource.length} entries, ${rec.totals.calls.toLocaleString()} total calls`}
                        onItemClick={(payload) => {
                          const row = barSource[payload.dataIndex];
                          if (row) {
                            openReconciliationDrilldown(
                              row.drillFilter,
                              `${row.label}`,
                              row.trunkLabel || ''
                            );
                          }
                        }}
                      />
                    </div>

                    <div className="xl:col-span-5 glass-subsurface border border-[var(--glass-line)] rounded-[14px] p-4 flex flex-col justify-between min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {isCostMode ? 'Billed Share by Destination' : 'Traffic Share by Destination'}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">Click slice to drill</span>
                      </div>
                      <InteractiveRingDonut
                        items={destDonutItems}
                        defaultCenterPrimary={
                          isCostMode
                            ? formatPhp(rec.totals.totalWithTaxCentavos)
                            : rec.totals.calls.toLocaleString()
                        }
                        defaultCenterSecondary={isCostMode ? 'Incl. VAT' : 'Total calls'}
                        dark={darkMode}
                        accentHue={accentHue}
                        height={164}
                        ariaLabel={isCostMode ? 'Billed share by destination donut chart' : 'Traffic share by destination donut chart'}
                        emptyText={isCostMode ? 'No billed charges in scope' : 'No traffic in scope'}
                        onSelect={(item) => {
                          const match = rec.byDestination.find(
                            (d) => (d.destinationType || d.label) === item.key
                          );
                          if (match) {
                            openReconciliationDrilldown(
                              match.drillFilter,
                              `Destination: ${match.label}`,
                              ''
                            );
                          }
                        }}
                      />
                    </div>
                  </div>
                );
              })()}

              {/* Usage View vs Cost View Reconciliation Panels */}
              {(viewMode === 'usage' || viewMode === 'cost') && preview?.reconciliation ? (
                <div className="space-y-4">
                  {/* Shared Reconciliation Totals Bar */}
                  <div className="glass-subsurface border border-[var(--glass-line)] rounded-[14px] p-4 grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-7 gap-3">
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Calls</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                        {preview.reconciliation.totals.calls.toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Answered</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                        {preview.reconciliation.totals.answeredCalls.toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Talk Time</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                        {formatDuration(preview.reconciliation.totals.durationSec)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Carrier Cost</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                        {formatPhp(preview.reconciliation.totals.baseCostCentavos)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Internal Charge</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                        {formatPhp(preview.reconciliation.totals.subscriberChargeCentavos)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">VAT</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                        {formatPhp(preview.reconciliation.totals.taxCentavos)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">Total incl. VAT</div>
                      <div className="text-sm font-bold font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5">
                        {formatPhp(preview.reconciliation.totals.totalWithTaxCentavos)}
                      </div>
                    </div>
                  </div>

                  {/* 3 Dimension Tables: By Site, By Trunk / Route, By Destination */}
                  <div className="grid grid-cols-1 xl:grid-cols-3 gap-3">
                    {(
                      [
                        ['By Site', preview.reconciliation.bySite],
                        ['By Trunk / Route', preview.reconciliation.byTrunk],
                        ['By Destination', preview.reconciliation.byDestination],
                      ] as const
                    ).map(([dimTitle, dimRows]) => (
                      <div
                        key={dimTitle}
                        className="border border-[var(--glass-line)] rounded-[12px] overflow-hidden flex flex-col"
                      >
                        <div className="px-3 py-2 glass-subsurface border-b border-[var(--glass-line)] flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900 dark:text-slate-100">{dimTitle}</span>
                          <span className="text-[11px] text-slate-500 dark:text-slate-400">Click row to reconcile calls</span>
                        </div>
                        <div
                          tabIndex={0}
                          role="region"
                          aria-label={`${dimTitle} breakdown table`}
                          className="overflow-x-auto max-h-[240px] focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                        >
                          <table className="w-full text-xs">
                            <thead className="border-b border-[var(--glass-line)] text-slate-500 dark:text-slate-400">
                              <tr>
                                <th className="text-left px-3 py-1.5 font-medium">{dimTitle.replace('By ', '')}</th>
                                {viewMode === 'usage' ? (
                                  <>
                                    <th className="text-right px-2 py-1.5 font-medium">Calls</th>
                                    <th className="text-right px-2 py-1.5 font-medium">Ans</th>
                                    <th className="text-right px-3 py-1.5 font-medium">Talk</th>
                                  </>
                                ) : (
                                  <>
                                    <th className="text-right px-2 py-1.5 font-medium">Carrier</th>
                                    <th className="text-right px-2 py-1.5 font-medium">Charge</th>
                                    <th className="text-right px-3 py-1.5 font-medium">incl. VAT</th>
                                  </>
                                )}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--glass-line)]">
                              {dimRows.length === 0 ? (
                                <tr>
                                  <td colSpan={4} className="px-3 py-4 text-center text-slate-500 dark:text-slate-400">
                                    No records
                                  </td>
                                </tr>
                              ) : (
                                dimRows.map((row, idx) => (
                                  <tr
                                    key={`${dimTitle}-${idx}-${row.label}`}
                                    tabIndex={0}
                                    onClick={() =>
                                      openReconciliationDrilldown(
                                        row.drillFilter,
                                        `${dimTitle}: ${row.label}`,
                                        row.trunkLabel || ''
                                      )
                                    }
                                    onKeyDown={(e) => {
                                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                        e.preventDefault();
                                        openReconciliationDrilldown(
                                          row.drillFilter,
                                          `${dimTitle}: ${row.label}`,
                                          row.trunkLabel || ''
                                        );
                                      }
                                    }}
                                    className="hover:bg-[var(--glass-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                                    title="Click to inspect exact underlying call records"
                                  >
                                    <td className="px-3 py-1.5 font-medium text-slate-900 dark:text-slate-100 max-w-[150px] truncate">
                                      {row.label}
                                    </td>
                                    {viewMode === 'usage' ? (
                                      <>
                                        <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                                          {row.calls.toLocaleString()}
                                        </td>
                                        <td className="px-2 py-1.5 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                                          {row.answeredCalls.toLocaleString()}
                                        </td>
                                        <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                                          {formatDuration(row.durationSec)}
                                        </td>
                                      </>
                                    ) : (
                                      <>
                                        <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                                          {formatPhp(row.baseCostCentavos)}
                                        </td>
                                        <td className="px-2 py-1.5 text-right font-mono tabular-nums">
                                          {formatPhp(row.subscriberChargeCentavos)}
                                        </td>
                                        <td className="px-3 py-1.5 text-right font-mono tabular-nums font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                                          {formatPhp(row.totalWithTaxCentavos)}
                                        </td>
                                      </>
                                    )}
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Combined Site x Trunk x Destination Reconciliation Table */}
                  <div className="border border-[var(--glass-line)] rounded-[12px] overflow-hidden">
                    <div className="px-3.5 py-2 glass-subsurface border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        Site · Trunk · Destination Breakdown ({viewMode === 'usage' ? 'Usage View' : 'Cost View'})
                      </span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400">
                        Both views reconcile to the exact same call records
                      </span>
                    </div>
                    <div
                      tabIndex={0}
                      role="region"
                      aria-label="Site, trunk, and destination breakdown table"
                      className="overflow-x-auto max-h-[340px] focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                    >
                      <table className="w-full text-xs">
                        <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b border-[var(--glass-line)] sticky top-0 z-10">
                          <tr>
                            <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Site</th>
                            <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Trunk / Route</th>
                            <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Destination</th>
                            {viewMode === 'usage' ? (
                              <>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Calls</th>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Answered</th>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Talk time</th>
                              </>
                            ) : (
                              <>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Calls</th>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Carrier cost</th>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Internal charge</th>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">VAT</th>
                                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Total incl. VAT</th>
                              </>
                            )}
                            <th className="text-right px-3 py-2 font-medium whitespace-nowrap"></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-line)]">
                          {preview.reconciliation.combined.length === 0 ? (
                            <tr>
                              <td
                                colSpan={viewMode === 'usage' ? 7 : 9}
                                className="px-4 py-8 text-center text-slate-500 dark:text-slate-400"
                              >
                                No calls in scope for this report and filter combination.
                              </td>
                            </tr>
                          ) : (
                            preview.reconciliation.combined.slice(0, 120).map((row, idx) => (
                              <tr
                                key={`combined-${idx}-${row.label}`}
                                tabIndex={0}
                                onClick={() =>
                                  openReconciliationDrilldown(
                                    row.drillFilter,
                                    row.label,
                                    row.trunkLabel || ''
                                  )
                                }
                                onKeyDown={(e) => {
                                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                    e.preventDefault();
                                    openReconciliationDrilldown(
                                      row.drillFilter,
                                      row.label,
                                      row.trunkLabel || ''
                                    );
                                  }
                                }}
                                className="hover:bg-[var(--glass-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                              >
                                <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                  {row.siteName || 'Unknown Site'}
                                </td>
                                <td className="px-3 py-2 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                  {row.trunkLabel || 'Internal / No Trunk'}
                                </td>
                                <td className="px-3 py-2 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                                  {row.destinationLabel || row.destinationType || '-'}
                                </td>
                                {viewMode === 'usage' ? (
                                  <>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {row.calls.toLocaleString()}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {row.answeredCalls.toLocaleString()}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {formatDuration(row.durationSec)}
                                    </td>
                                  </>
                                ) : (
                                  <>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {row.calls.toLocaleString()}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {formatPhp(row.baseCostCentavos)}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {formatPhp(row.subscriberChargeCentavos)}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                      {formatPhp(row.taxCentavos)}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] whitespace-nowrap">
                                      {formatPhp(row.totalWithTaxCentavos)}
                                    </td>
                                  </>
                                )}
                                <td className="px-3 py-2 text-right whitespace-nowrap">
                                  <span className="text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline">
                                    Calls
                                  </span>
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                        {preview.reconciliation.combined.length > 0 && (
                          <tfoot className="glass-subsurface border-t border-[var(--glass-line-2)] font-semibold text-slate-900 dark:text-slate-100">
                            <tr>
                              <td className="px-3 py-2 whitespace-nowrap">Total</td>
                              <td className="px-3 py-2 whitespace-nowrap text-slate-500 dark:text-slate-400">All Trunks</td>
                              <td className="px-3 py-2 whitespace-nowrap text-slate-500 dark:text-slate-400">All Destinations</td>
                              {viewMode === 'usage' ? (
                                <>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {preview.reconciliation.totals.calls.toLocaleString()}
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {preview.reconciliation.totals.answeredCalls.toLocaleString()}
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {formatDuration(preview.reconciliation.totals.durationSec)}
                                  </td>
                                </>
                              ) : (
                                <>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {preview.reconciliation.totals.calls.toLocaleString()}
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {formatPhp(preview.reconciliation.totals.baseCostCentavos)}
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {formatPhp(preview.reconciliation.totals.subscriberChargeCentavos)}
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                                    {formatPhp(preview.reconciliation.totals.taxCentavos)}
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] whitespace-nowrap">
                                    {formatPhp(preview.reconciliation.totals.totalWithTaxCentavos)}
                                  </td>
                                </>
                              )}
                              <td className="px-3 py-2" />
                            </tr>
                          </tfoot>
                        )}
                      </table>
                    </div>
                  </div>
                </div>
              ) : (
                /* Standard Summary Output Table */
                <div className="border border-[var(--glass-line)] rounded-[12px] overflow-hidden">
                  <div
                    className="overflow-x-auto max-h-[380px] focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                    tabIndex={0}
                    role="region"
                    aria-label="Report preview table"
                  >
                    {preview ? (
                      <table className="w-full text-xs">
                        <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b border-[var(--glass-line)] sticky top-0 z-10">
                          <tr>
                            {preview.columns.map((col, idx) => (
                              <th
                                key={col}
                                className={`px-3 py-2 font-medium whitespace-nowrap ${
                                  isRightAlignedCol(col, idx, preview.groupBy === 'call') ? 'text-right' : 'text-left'
                                }`}
                              >
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-line)]">
                          {preview.rows.length === 0 ? (
                            <tr>
                              <td
                                colSpan={preview.columns.length}
                                className="px-4 py-8 text-center text-slate-500 dark:text-slate-400"
                              >
                                No calls in scope for this report and filter combination.
                              </td>
                            </tr>
                          ) : (
                            preview.rows.map((row, rIdx) => (
                              <tr key={rIdx} className="hover:bg-[var(--glass-hover)]">
                                {row.map((cell, cIdx) => {
                                  const right = isRightAlignedCol(
                                    preview.columns[cIdx] || '',
                                    cIdx,
                                    preview.groupBy === 'call'
                                  );
                                  return (
                                    <td
                                      key={cIdx}
                                      className={`px-3 py-2 whitespace-nowrap ${
                                        right ? 'text-right font-mono tabular-nums' : 'text-left'
                                      } ${cIdx === 0 ? 'font-medium text-slate-900 dark:text-slate-100' : ''}`}
                                    >
                                      {String(cell)}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))
                          )}
                        </tbody>
                        {preview.footer && preview.rows.length > 0 && (
                          <tfoot className="glass-subsurface border-t border-[var(--glass-line-2)] font-semibold text-slate-900 dark:text-slate-100">
                            <tr>
                              {preview.footer.map((cell, cIdx) => (
                                <td
                                  key={cIdx}
                                  className={`px-3 py-2 whitespace-nowrap ${
                                    cIdx > 0 ? 'text-right font-mono tabular-nums' : 'text-left'
                                  }`}
                                >
                                  {String(cell)}
                                </td>
                              ))}
                            </tr>
                          </tfoot>
                        )}
                      </table>
                    ) : (
                      <div className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                        Press Run report to see results for the selected filters.
                      </div>
                    )}
                  </div>
                  {preview && ((preview.previewOffset ?? 0) > 0 || preview.truncated) && (
                    <div className="px-3.5 py-2 glass-subsurface border-t border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-slate-600 dark:text-slate-400 tabular-nums">
                        Showing {((preview.previewOffset ?? 0) + 1).toLocaleString()}–
                        {((preview.previewOffset ?? 0) + preview.rows.length).toLocaleString()} of{' '}
                        {(preview.totalRows ?? preview.rows.length).toLocaleString()} preview rows · Downloads export all{' '}
                        {(preview.totalRows ?? preview.rows.length).toLocaleString()} rows
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={runningReport || (preview.previewOffset ?? 0) <= 0}
                          onClick={() =>
                            loadPreview(selectedReport, {
                              offset: Math.max(0, (preview.previewOffset ?? 0) - previewLimit),
                            })
                          }
                          className="glass-btn-secondary px-2.5 py-1 rounded-[9px] font-medium disabled:opacity-50"
                        >
                          Previous
                        </button>
                        <button
                          type="button"
                          disabled={runningReport || !preview.truncated}
                          onClick={() =>
                            loadPreview(selectedReport, {
                              offset: (preview.previewOffset ?? 0) + previewLimit,
                            })
                          }
                          className="glass-btn-secondary px-2.5 py-1 rounded-[9px] font-medium disabled:opacity-50"
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Action row below table */}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!preview || preview.rows.length === 0 || invalidDateRange}
                  onClick={() => void handleCopyCsv()}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  {copiedCsv ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedCsv ? 'Copied CSV' : 'Copy CSV'}</span>
                </button>
                <button
                  type="button"
                  disabled={exporting || invalidDateRange}
                  onClick={() => void handleExport('csv')}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export CSV</span>
                </button>
                <button
                  type="button"
                  disabled={exporting || invalidDateRange}
                  onClick={() => void handleExport('xlsx')}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Export Excel</span>
                </button>
                <button
                  type="button"
                  disabled={exporting || invalidDateRange}
                  onClick={() => void handleExport('pdf')}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Export PDF</span>
                </button>
              </div>
            </div>
          </section>

          {/* Scheduled Reports Card */}
          <section className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-5 py-4 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Scheduled reports</h2>
                  {schedulerStatus && (
                    <span
                      className={`text-[11px] font-medium px-2 py-0.5 rounded-[8px] border ${
                        schedulerStatus.deliveryConfigured
                          ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25'
                          : 'bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/25'
                      }`}
                    >
                      {schedulerStatus.deliveryConfigured
                        ? `Mail delivery: ${schedulerStatus.transportName}`
                        : 'Saved to archive only (no mail transport configured)'}
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  {schedulerStatus?.reason || 'Automated report schedule definitions, persisted execution history & delivery status'}
                </p>
              </div>
              {canManageSchedules && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={runningDueSchedules || runningScheduleId !== null || updatingScheduleId !== null}
                    onClick={() => void handleRunDueSchedules()}
                    className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${runningDueSchedules ? 'animate-spin' : ''}`} />
                    <span>{runningDueSchedules ? 'Running…' : 'Run due now'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddSchedule((v) => !v)}
                    className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{showAddSchedule ? 'Close' : 'Add schedule'}</span>
                  </button>
                </div>
              )}
            </div>

            {showAddSchedule && canManageSchedules && (() => {
              const activeFilterSummary = summarizeScheduleFilters(
                JSON.stringify(buildScheduleFilterPayload()),
                reportSites,
                departments,
                groupOptions
              );
              const selectedReportDef = catalog.find((c) => c.id === selectedReport);
              return (
                <form
                  onSubmit={handleCreateSchedule}
                  className="p-4 border-b border-[var(--glass-line)] glass-subsurface space-y-2.5 text-xs ui-notice-enter"
                >
                  <fieldset disabled={savingSchedule} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end min-w-0 border-0 p-0 m-0 disabled:opacity-75">
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Schedule name</span>
                      <input
                        type="text"
                        required
                        placeholder="Monthly Department Rollup"
                        value={schedName}
                        onChange={(e) => setSchedName(e.target.value)}
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Cadence</span>
                      <input
                        type="text"
                        required
                        placeholder="daily 06:00 / weekly mon 06:00 / 1st of month, 06:00"
                        title='Accepted: "daily [HH:MM]", "weekly [Mon..Sun] [HH:MM]", "monthly [1..31] [HH:MM]", "1st of month, HH:MM"'
                        value={schedFrequency}
                        onChange={(e) => setSchedFrequency(e.target.value)}
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Timezone</span>
                      <input
                        type="text"
                        required
                        placeholder="Asia/Manila"
                        value={schedTimezone}
                        onChange={(e) => setSchedTimezone(e.target.value)}
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Format</span>
                      <select
                        value={schedFormat}
                        onChange={(e) => setSchedFormat(e.target.value as 'pdf' | 'xlsx' | 'csv')}
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      >
                        <option value="pdf">PDF</option>
                        <option value="xlsx">Excel (.xlsx)</option>
                        <option value="csv">CSV</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Delivery channel</span>
                      <select
                        value={schedChannel}
                        onChange={(e) =>
                          setSchedChannel(e.target.value as 'email' | 'webhook' | 'both' | 'archive_only')
                        }
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      >
                        <option value="email">SMTP Email</option>
                        <option value="webhook">Webhook</option>
                        <option value="both">Email + Webhook</option>
                        <option value="archive_only">Archive only</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 sm:col-span-2">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">
                        Recipients {schedChannel === 'webhook' || schedChannel === 'archive_only' ? '(optional)' : ''}
                      </span>
                      <input
                        type="text"
                        required={schedChannel === 'email' || schedChannel === 'both'}
                        placeholder="finance@example.com"
                        value={schedRecipients}
                        onChange={(e) => setSchedRecipients(e.target.value)}
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      />
                    </label>
                    <button
                      type="submit"
                      disabled={savingSchedule}
                      className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-60"
                    >
                      {savingSchedule ? 'Saving...' : 'Save schedule'}
                    </button>
                  </fieldset>
                  <div className="text-[11px] text-slate-600 dark:text-slate-400 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Captures template <strong className="text-slate-800 dark:text-slate-200">{selectedReportDef?.name || selectedReport}</strong>
                      {activeFilterSummary.length > 0 ? ` · ${activeFilterSummary.join(' · ')}` : ' · All calls (no scope filters)'}
                      {' '}(window dates computed automatically per run)
                    </span>
                    <span className="text-slate-500 dark:text-slate-400">
                      Cadence syntax: daily [HH:MM], weekly [Mon..Sun] [HH:MM], monthly [1..31] [HH:MM]
                    </span>
                  </div>
                </form>
              );
            })()}

            <div
              tabIndex={0}
              role="region"
              aria-label="Scheduled reports table"
              className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              <table className="w-full text-xs">
                <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b border-[var(--glass-line)]">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">Report</th>
                    <th className="text-left px-4 py-2 font-medium">Schedule</th>
                    <th className="text-left px-4 py-2 font-medium">Format</th>
                    <th className="text-left px-4 py-2 font-medium">Recipients</th>
                    <th className="text-left px-4 py-2 font-medium">Execution &amp; Delivery</th>
                    <th className="text-right px-4 py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--glass-line)]">
                  {schedules.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                        No scheduled reports configured.
                      </td>
                    </tr>
                  ) : (
                    schedules.map((s) => {
                      const deliveryLabel =
                        s.delivery_status === 'delivered'
                          ? 'Delivered'
                          : s.delivery_status === 'failed'
                            ? 'Delivery failed'
                            : 'Saved only';
                      const savedCriteria = summarizeScheduleFilters(s.filters_json, reportSites, departments, groupOptions);
                      const templateTitle = catalog.find((c) => c.id === s.report_type)?.name || s.report_type;
                      const needsReview = Boolean(s.needsFilterReview || s.filters_verified === 0);
                      return (
                        <tr key={s.id} className="hover:bg-[var(--glass-hover)]">
                          <td className="px-4 py-2.5 font-medium text-slate-900 dark:text-slate-100">
                            <div>{s.name}</div>
                            <div className="text-[11px] font-normal text-slate-500 dark:text-slate-400 mt-0.5">
                              {templateTitle}
                              {savedCriteria.length > 0 ? ` · ${savedCriteria.join(' · ')}` : ' · All calls'}
                            </div>
                            {needsReview && (
                              <div className="text-[11px] font-normal text-amber-700 dark:text-amber-300 mt-1 flex flex-wrap items-center gap-2">
                                <span>Needs filter review (created prior to full filter persistence)</span>
                                {canManageSchedules && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={updatingScheduleId !== null || runningScheduleId !== null || runningDueSchedules}
                                      onClick={() => void handleVerifyScheduleFilters(s, false)}
                                      className="font-medium underline hover:opacity-80 disabled:opacity-50"
                                    >
                                      Confirm current
                                    </button>
                                    <button
                                      type="button"
                                      disabled={updatingScheduleId !== null || runningScheduleId !== null || runningDueSchedules}
                                      onClick={() => void handleVerifyScheduleFilters(s, true)}
                                      className="font-medium underline hover:opacity-80 disabled:opacity-50"
                                    >
                                      Apply active filters
                                    </button>
                                  </>
                                )}
                              </div>
                            )}
                            {s.last_error && (
                              <div className="text-[11px] font-normal text-rose-600 dark:text-rose-400 mt-0.5">
                                Error: {s.last_error}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-slate-600 dark:text-slate-300">
                            <div>{s.frequency}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {s.timezone || 'Enterprise TZ'}
                              {s.next_run_at ? ` · Next: ${formatTimestamp(s.next_run_at)}` : ''}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 font-mono uppercase text-slate-600 dark:text-slate-300">
                            {s.format}
                          </td>
                          <td className="px-4 py-2.5 text-slate-600 dark:text-slate-300">
                            <div>{s.recipients || '—'}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 capitalize">
                              {s.delivery_channel === 'both'
                                ? 'Email + Webhook'
                                : s.delivery_channel === 'archive_only'
                                  ? 'Archive only'
                                  : s.delivery_channel || 'email'}
                            </div>
                          </td>
                          <td className="px-4 py-2.5 text-slate-600 dark:text-slate-300">
                            <div className="flex items-center gap-2">
                              <span
                                className={`font-medium ${
                                  s.last_run_status === 'failed' || s.delivery_status === 'failed'
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : s.last_run_status === 'retry_pending'
                                      ? 'text-amber-700 dark:text-amber-300'
                                      : s.delivery_status === 'delivered'
                                        ? 'text-emerald-700 dark:text-emerald-400'
                                        : 'text-slate-700 dark:text-slate-300'
                                }`}
                              >
                                {s.last_run_status ? `${s.last_run_status} · ${deliveryLabel}` : deliveryLabel}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleLoadScheduleRuns(s)}
                                className="text-[11px] font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline"
                              >
                                History
                              </button>
                            </div>
                            {s.last_run_at && (
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                Last: {formatTimestamp(s.last_run_at)}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-2">
                              {canManageSchedules && (
                                <button
                                  type="button"
                                  disabled={runningScheduleId !== null || runningDueSchedules || updatingScheduleId !== null}
                                  onClick={() => void handleRunScheduleNow(s)}
                                  title="Generate and deliver this report now"
                                  aria-label={`Run schedule ${s.name} now`}
                                  className="glass-btn-secondary inline-flex items-center gap-1 px-2 py-1 rounded-[8px] text-[11px] font-medium disabled:opacity-60"
                                >
                                  <Play className="w-3 h-3" />
                                  <span>{runningScheduleId === s.id ? 'Running...' : 'Run'}</span>
                                </button>
                              )}
                              {canManageSchedules ? (
                                <button
                                  type="button"
                                  disabled={updatingScheduleId !== null || runningScheduleId !== null || runningDueSchedules}
                                  onClick={() => void handleToggleSchedule(s)}
                                  className={`font-semibold hover:underline disabled:opacity-50 ${
                                    s.enabled
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'text-slate-500 dark:text-slate-400'
                                  }`}
                                  title="Click to toggle schedule Active / Paused"
                                >
                                  {s.enabled ? 'Active' : 'Paused'}
                                </button>
                              ) : (
                                <span
                                  className={`font-semibold ${
                                    s.enabled
                                      ? 'text-emerald-700 dark:text-emerald-400'
                                      : 'text-slate-500 dark:text-slate-400'
                                  }`}
                                >
                                  {s.enabled ? 'Active' : 'Paused'}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {selectedScheduleRuns && (
              <div className="p-4 border-t border-[var(--glass-line)] glass-subsurface text-xs">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    Run history — {selectedScheduleRuns.scheduleName}
                  </span>
                  <button
                    type="button"
                    aria-label="Close run history"
                    onClick={() => setSelectedScheduleRuns(null)}
                    className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                {selectedScheduleRuns.runs.length === 0 ? (
                  <p className="text-slate-500 dark:text-slate-400">No schedule executions recorded yet.</p>
                ) : (
                  <div className="divide-y divide-[var(--glass-line)] max-h-48 overflow-y-auto">
                    {selectedScheduleRuns.runs.map((run) => (
                      <div key={run.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                            {run.idempotency_key}
                          </span>{' '}
                          <span className="text-slate-500 dark:text-slate-400">
                            · {run.status} ({run.delivery_status}) · attempt {run.attempt_count}
                          </span>
                          {run.error_message && (
                            <div className="text-rose-600 dark:text-rose-400 mt-0.5">{run.error_message}</div>
                          )}
                          {run.delivery_message && !run.error_message && (
                            <div className="text-slate-500 dark:text-slate-400 mt-0.5">{run.delivery_message}</div>
                          )}
                        </div>
                        <div className="text-slate-500 dark:text-slate-400 tabular-nums">
                          {run.file_name ? `${run.file_name} (${run.row_count ?? 0} rows)` : formatTimestamp(run.scheduled_for_utc)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Export Archive Card (Retained for re-downloading past CSV / XLSX / PDF artifacts) */}
          <section className="glass-panel rounded-[18px] overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[var(--glass-line)] flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Export archive</h2>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                {jobs.length} files
              </span>
            </div>
            <div className="divide-y divide-[var(--glass-line)] text-xs max-h-60 overflow-y-auto">
              {jobs.length === 0 ? (
                <div className="p-4 text-slate-500 dark:text-slate-400">
                  No exported report files yet. Use CSV, Excel, or PDF export above to generate one.
                </div>
              ) : (
                jobs.slice(0, 10).map((j) => (
                  <div key={j.id} className="px-5 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-mono font-medium truncate text-slate-900 dark:text-slate-100">
                        {j.file_name}
                      </div>
                      <div className="text-slate-600 dark:text-slate-400 tabular-nums">
                        {j.row_count} rows · {j.format.toUpperCase()} · {j.generated_by} · {formatTimestamp(j.created_at)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        apiDownload(`/api/v1/reports/${j.id}/download`, j.file_name).catch((err) =>
                          setErrorMsg(err instanceof Error ? err.message : 'Download failed')
                        )
                      }
                      className="text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-semibold hover:underline shrink-0"
                    >
                      Download
                    </button>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Reconciliation Calls Drill-Down Modal */}
      {drillFilter && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/55 backdrop-blur-sm flex items-center justify-center p-4"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && selectedDrillCallId === null) {
              setDrillFilter(null);
            }
          }}
        >
          <div
            ref={drillDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="report-drill-title"
            tabIndex={-1}
            className="glass-panel rounded-[20px] w-full max-w-6xl max-h-[88vh] flex flex-col overflow-hidden shadow-2xl outline-none"
          >
            <div className="px-5 py-4 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 id="report-drill-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {drillTitle}
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  Underlying call records shared by Usage View and Cost View for telecom and finance reconciliation.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {onNavigateCalls && (
                  <button
                    type="button"
                    onClick={() => {
                      const preset = buildCallPresetFromDrillFilter(drillFilter, drillTitle);
                      setDrillFilter(null);
                      onNavigateCalls(preset);
                    }}
                    className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-semibold whitespace-nowrap shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open in Call Records</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDrillFilter(null)}
                  className="glass-btn-secondary p-1.5 rounded-[11px] shrink-0"
                  aria-label="Close drill-down"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {drillData && (
              <div className="px-5 py-3 glass-subsurface border-b border-[var(--glass-line)] grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3 text-xs">
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Calls</div>
                  <div className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {drillData.totals.calls.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Answered</div>
                  <div className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {drillData.totals.answeredCalls.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Talk Time</div>
                  <div className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {formatDuration(drillData.totals.durationSec)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Carrier Cost</div>
                  <div className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {formatPhp(drillData.totals.baseCostCentavos)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Internal Charge</div>
                  <div className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {formatPhp(drillData.totals.subscriberChargeCentavos)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">VAT</div>
                  <div className="font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100">
                    {formatPhp(drillData.totals.taxCentavos)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Total incl. VAT</div>
                  <div className="font-mono font-bold tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                    {formatPhp(drillData.totals.totalWithTaxCentavos)}
                  </div>
                </div>
              </div>
            )}

            <div
              tabIndex={0}
              role="region"
              aria-label="Drill-down call records table"
              className="flex-1 overflow-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
            >
              {drillError ? (
                <div className="p-6 text-xs text-red-700 dark:text-red-300">{drillError}</div>
              ) : drillLoading && !drillData ? (
                <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                  Loading underlying call records...
                </div>
              ) : !drillData || drillData.items.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500 dark:text-slate-400">
                  No call records matched this slice.
                </div>
              ) : (
                <table className="w-full text-xs">
                  <thead className="glass-subsurface border-b border-[var(--glass-line)] text-slate-600 dark:text-slate-400 sticky top-0 z-10">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Time</th>
                      <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Extension / Employee</th>
                      <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Site / Trunk</th>
                      <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Other Party</th>
                      <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Dir / Dest</th>
                      <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Talk</th>
                      <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Carrier Cost</th>
                      <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Internal</th>
                      <th className="text-right px-3 py-2 font-medium whitespace-nowrap">VAT</th>
                      <th className="text-right px-3 py-2 font-medium whitespace-nowrap">Total incl. VAT</th>
                      <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Rule</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--glass-line)]">
                    {drillData.items.map((c) => {
                      const extLabel = c.extension_display || c.calling_party_display || c.extension_number || c.calling_party;
                      const showSeparateEmployee =
                        Boolean(c.employee_name) && !extLabel.includes(`${c.employee_name} (`);
                      const otherParty =
                        c.direction === 'INTERNAL'
                          ? c.called_party_display || c.called_party || '-'
                          : c.normalized_number || c.dialed_digits || c.called_party_display || c.called_party || '-';
                      const trunkDisplay = c.trunk_group_name
                        ? `${c.trunk_group_name}${c.trunk_identifier ? ` (${c.trunk_identifier})` : ''}`
                        : c.trunk_identifier || 'No Trunk';
                      return (
                        <tr
                          key={c.id}
                          tabIndex={0}
                          onClick={() => setSelectedDrillCallId(c.id)}
                          onKeyDown={(e) => {
                            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              setSelectedDrillCallId(c.id);
                            }
                          }}
                          className="hover:bg-[var(--glass-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                          title="Click to inspect tariff version, matched rule, and calculation trace"
                        >
                          <td className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">
                            {formatTimestamp(c.started_at)}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <span className="font-mono font-medium text-slate-900 dark:text-slate-100">{extLabel}</span>
                            {showSeparateEmployee && (
                              <span className="text-slate-500 dark:text-slate-400"> · {c.employee_name}</span>
                            )}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap text-slate-600 dark:text-slate-300">
                            {c.site_name} · {trunkDisplay}
                          </td>
                          <td className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">{otherParty}</td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {c.direction} / {c.destination_type}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatDuration(c.total_duration_sec)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatPhp(c.base_cost_centavos)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatPhp(c.subscriber_charge_centavos)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatPhp(c.tax_centavos)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] whitespace-nowrap">
                            {formatPhp(c.subscriber_charge_centavos + c.tax_centavos)}
                          </td>
                          <td className="px-3 py-2 text-slate-600 dark:text-slate-300 whitespace-nowrap max-w-[160px] truncate">
                            {c.matched_rule_name || c.rate_version_name || '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {drillData && drillData.total > 0 && (
              <div className="px-5 py-3 border-t border-[var(--glass-line)] flex items-center justify-between gap-3 text-xs">
                <span className="text-slate-600 dark:text-slate-400 tabular-nums">
                  Showing {((drillData.page - 1) * drillData.limit + 1).toLocaleString()}–
                  {Math.min(drillData.page * drillData.limit, drillData.total).toLocaleString()} of{' '}
                  {drillData.total.toLocaleString()} matching calls
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={drillLoading || drillData.page <= 1}
                    onClick={() => void openReconciliationDrilldown(drillFilter, drillTitle, drillTrunkLabel, drillData.page - 1)}
                    className="glass-btn-secondary px-2.5 py-1 rounded-[9px] font-medium disabled:opacity-50"
                  >
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={drillLoading || drillData.page * drillData.limit >= drillData.total}
                    onClick={() => void openReconciliationDrilldown(drillFilter, drillTitle, drillTrunkLabel, drillData.page + 1)}
                    className="glass-btn-secondary px-2.5 py-1 rounded-[9px] font-medium disabled:opacity-50"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <CallDetailDrawer
        callId={selectedDrillCallId}
        initialTab="accounting"
        onClose={() => setSelectedDrillCallId(null)}
      />
    </div>
  );
}
