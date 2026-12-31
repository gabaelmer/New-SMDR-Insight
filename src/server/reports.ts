import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import writeXlsxFile, { type Row as XlsxRow } from 'write-excel-file/node';
import { escapeCsvCell } from '../lib/csv.ts';
import { db, escapeLikePattern, REPORTS_DIR } from './db.ts';
import { batchResolveCallParties, type ResolvableCallInput } from './extensionResolver.ts';
import { getControllerTimeZone, getZonedParts, utcIsoToLocalDateHour, zonedWallClockToUtcDate } from './smdr/timezone.ts';
import { ACCENT_HEX_MAP, getUiThemeSettings } from './theme.ts';

export { escapeCsvCell };

const LOCAL_BUSINESS_DATE_EXPR =
  "COALESCE(NULLIF(TRIM(lc.local_business_date), ''), local_date_tz(lc.started_at, COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila')))";

export const REPORT_GROUP_OPTIONS = [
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
] as const;

export type ReportGroupBy = (typeof REPORT_GROUP_OPTIONS)[number]['id'];

export const REPORT_GROUP_SET = new Set<string>(REPORT_GROUP_OPTIONS.map((g) => g.id));

export interface ReportDefinition {
  id: string;
  name: string;
  priority: 'P0' | 'P1' | 'P2';
  tierLabel: 'Core' | 'Standard' | 'Advanced';
  category: string;
  defaultGroup: ReportGroupBy;
  description: string;
}

export const REPORT_CATALOG: ReportDefinition[] = [
  { id: 'detailed_calls', name: 'Detailed Call Records', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'Complete correlated call log with direction, destination, duration, and charges.' },
  { id: 'outbound_detail', name: 'Outbound Call Detail', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'All outbound PSTN/SIP trunk calls with normalized digits and base tariff costs.' },
  { id: 'inbound_detail', name: 'Inbound Call Detail', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'Incoming trunk calls with ANI, DNIS, and answering extension.' },
  { id: 'internal_detail', name: 'Internal Call Detail', priority: 'P0', tierLabel: 'Core', category: 'Call Detail', defaultGroup: 'call', description: 'Station-to-station and private tie-trunk internal traffic.' },
  { id: 'unanswered_failed', name: 'Unanswered and Failed Calls', priority: 'P0', tierLabel: 'Core', category: 'Exceptions', defaultGroup: 'ext', description: 'Unanswered, busy, DND, toll-denied, and failed call attempts.' },
  { id: 'extension_summary', name: 'Extension Call Summary', priority: 'P0', tierLabel: 'Core', category: 'Summary', defaultGroup: 'ext', description: 'Call volume, talk time, base cost, and subscriber charge per extension.' },
  { id: 'employee_summary', name: 'Employee Call Summary', priority: 'P0', tierLabel: 'Core', category: 'Summary', defaultGroup: 'emp', description: 'Usage and internal chargeback totals attributed by effective-dated employee.' },
  { id: 'department_summary', name: 'Department Accounting Summary', priority: 'P0', tierLabel: 'Core', category: 'Financial', defaultGroup: 'dept', description: 'Department and cost-center expenditure summary for monthly chargebacks.' },
  { id: 'cost_by_destination', name: 'Call Cost by Destination Type', priority: 'P0', tierLabel: 'Core', category: 'Financial', defaultGroup: 'dest', description: 'Breakdown across Local, NDD, Mobile, IDD, and Toll-Free categories.' },
  { id: 'daily_usage', name: 'Daily Call Usage', priority: 'P0', tierLabel: 'Core', category: 'Trend', defaultGroup: 'day', description: 'Daily call counts, duration totals, and spend over the selected period.' },
  { id: 'monthly_accounting', name: 'Monthly Call Accounting', priority: 'P0', tierLabel: 'Core', category: 'Financial', defaultGroup: 'dept', description: 'Departmental billing statement rolled up across the selected accounting window.' },

  { id: 'site_summary', name: 'Site Accounting Summary', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'site', description: 'Site-by-site volume, answered ratio, base carrier cost, and billed chargebacks.' },
  { id: 'base_vs_subscriber', name: 'Margin by Destination Type', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'dest', description: 'Reconciliation between tariff plan base cost, subscriber price, and margin.' },
  { id: 'trunk_group_usage', name: 'Trunk and Trunk Group Usage', priority: 'P1', tierLabel: 'Standard', category: 'Infrastructure', defaultGroup: 'tg', description: 'Call counts, talk time, and cost per external trunk group.' },
  { id: 'account_code_accounting', name: 'Account Code Accounting', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'acct', description: 'Project, client, and matter billing grouped by dialed MiVoice account code.' },
  { id: 'division_accounting', name: 'Employee Division Accounting', priority: 'P1', tierLabel: 'Standard', category: 'Financial', defaultGroup: 'div', description: 'Cross-site telephony charges rolled up by corporate division.' },
  { id: 'hourly_distribution', name: 'Hourly Call Distribution', priority: 'P1', tierLabel: 'Standard', category: 'Trend', defaultGroup: 'hour', description: '24-hour distribution of call volume, talk duration, and carrier spend.' },
  { id: 'top_called_numbers', name: 'Top Called Numbers', priority: 'P1', tierLabel: 'Standard', category: 'Traffic', defaultGroup: 'num', description: 'Highest-spend and highest-frequency outbound external numbers dialed.' },
  { id: 'long_duration_calls', name: 'Long Duration Calls', priority: 'P1', tierLabel: 'Standard', category: 'Exceptions', defaultGroup: 'call', description: 'Calls lasting 15 minutes or longer across external and internal trunks.' },
  { id: 'high_cost_calls', name: 'High Cost Calls', priority: 'P1', tierLabel: 'Standard', category: 'Exceptions', defaultGroup: 'call', description: 'Calls carrying billed charges of PHP 50.00 or higher.' },
  { id: 'unrated_calls', name: 'Unrated Call Report', priority: 'P1', tierLabel: 'Standard', category: 'Exceptions', defaultGroup: 'call', description: 'Answered calls pending tariff rule matching or numbering plan review.' },

  { id: 'toll_fraud_exceptions', name: 'Toll Fraud Exception Report', priority: 'P2', tierLabel: 'Advanced', category: 'Security', defaultGroup: 'call', description: 'High-cost, long-duration, and international IDD calls flagged for audit.' },
  { id: 'trunk_concurrency', name: 'Trunk Concurrency Analysis', priority: 'P2', tierLabel: 'Advanced', category: 'Capacity', defaultGroup: 'hour', description: 'Peak hourly trunk load and talk-time density across external routes.' },
  { id: 'correlated_lifecycle', name: 'Correlated Call Lifecycle', priority: 'P2', tierLabel: 'Advanced', category: 'Correlation', defaultGroup: 'call', description: 'Multi-leg transferred and conferenced calls stitched by SMDR call ID.' },
  { id: 'custom_builder', name: 'Custom Report Builder', priority: 'P2', tierLabel: 'Advanced', category: 'Custom', defaultGroup: 'ext', description: 'Flexible template allowing ad-hoc grouping across any dimension and scope.' },
];

export type ReportViewMode = 'standard' | 'usage' | 'cost';

export interface ReportFilterInput {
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
  groupBy?: ReportGroupBy;
  viewMode?: ReportViewMode;
}

export interface ReportDrillFilter {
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

export interface ReconciliationTotals {
  calls: number;
  answeredCalls: number;
  durationSec: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
  totalWithTaxCentavos: number;
}

export interface ReconciliationBreakdownRow {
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

export interface ReportReconciliationData {
  totals: ReconciliationTotals;
  bySite: ReconciliationBreakdownRow[];
  byTrunk: ReconciliationBreakdownRow[];
  byDestination: ReconciliationBreakdownRow[];
  combined: ReconciliationBreakdownRow[];
}

export interface ReportBuildOptions {
  maxRows?: number | null;
  offset?: number;
}

export interface ReportDatasetResult {
  reportType: string;
  viewMode: ReportViewMode;
  title: string;
  priority: 'P0' | 'P1' | 'P2';
  tierLabel: 'Core' | 'Standard' | 'Advanced';
  groupBy: ReportGroupBy;
  totalCalls: number;
  totalRows: number;
  previewLimit: number | null;
  previewOffset: number;
  truncated: boolean;
  columns: string[];
  rows: Array<Array<string | number>>;
  footer: Array<string | number> | null;
  reconciliation: ReportReconciliationData;
}

function formatPhp(centavos: number): string {
  const safe = Number.isFinite(centavos) ? centavos : 0;
  const rounded = Math.round(safe);
  const sign = rounded < 0 ? '-' : '';
  return `${sign}₱${(Math.abs(rounded) / 100).toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDuration(sec: number): string {
  const safeSec = Math.max(0, Math.round(sec));
  const h = Math.floor(safeSec / 3600);
  const m = Math.floor((safeSec % 3600) / 60);
  const s = safeSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function getGroupMetadata(groupBy: ReportGroupBy): { label: string; sqlExpr: string; ascSort: boolean } {
  switch (groupBy) {
    case 'ext':
      return {
        label: 'Extension',
        sqlExpr:
          "COALESCE(NULLIF(TRIM(lc.extension_number), ''), lc.calling_party, 'Trunk/System') || CASE WHEN COUNT(DISTINCT emp.full_name) = 1 AND MAX(emp.full_name) IS NOT NULL THEN ' (' || MAX(emp.full_name) || ')' ELSE '' END",
        ascSort: false,
      };
    case 'emp':
      return {
        label: 'Employee',
        sqlExpr: "COALESCE(emp.full_name, 'Unassigned')",
        ascSort: false,
      };
    case 'dept':
      return {
        label: 'Department',
        sqlExpr: "COALESCE(d.name, 'Unassigned Department')",
        ascSort: false,
      };
    case 'site':
      return {
        label: 'Site',
        sqlExpr: "COALESCE(s.name, 'Unknown Site')",
        ascSort: false,
      };
    case 'dest':
      return {
        label: 'Destination type',
        sqlExpr:
          "CASE lc.destination_type WHEN 'LOCAL' THEN 'Local' WHEN 'NDD' THEN 'National (NDD)' WHEN 'MOBILE' THEN 'Mobile' WHEN 'IDD' THEN 'International (IDD)' WHEN 'TOLL_FREE' THEN 'Toll-Free' WHEN 'SPECIAL_SERVICE' THEN 'Special Service' WHEN 'INVALID' THEN 'Invalid' ELSE 'Internal / Private' END",
        ascSort: false,
      };
    case 'day':
      return {
        label: 'Day',
        sqlExpr: LOCAL_BUSINESS_DATE_EXPR,
        ascSort: true,
      };
    case 'hour':
      return {
        label: 'Hour',
        sqlExpr:
          "local_hour_tz(lc.started_at, COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila')) || ':00'",
        ascSort: true,
      };
    case 'tg':
      return {
        label: 'Trunk group',
        sqlExpr: "COALESCE(tg.name, NULLIF(TRIM(lc.trunk_identifier), ''), 'Internal / None')",
        ascSort: false,
      };
    case 'acct':
      return {
        label: 'Account code',
        sqlExpr:
          "CASE WHEN NULLIF(TRIM(lc.account_code), '') IS NULL THEN 'None' WHEN ac.description IS NOT NULL AND TRIM(ac.description) != '' THEN TRIM(lc.account_code) || ' — ' || ac.description ELSE TRIM(lc.account_code) END",
        ascSort: false,
      };
    case 'div':
      return {
        label: 'Division',
        sqlExpr: "COALESCE(d.division, 'Unassigned')",
        ascSort: false,
      };
    case 'num':
      return {
        label: 'Called number',
        sqlExpr: "COALESCE(NULLIF(TRIM(lc.normalized_number), ''), NULLIF(TRIM(lc.dialed_digits), ''), lc.called_party, '-')",
        ascSort: false,
      };
    case 'call':
    default:
      return {
        label: 'Call',
        sqlExpr: 'lc.correlation_key',
        ascSort: false,
      };
  }
}

const TRUNK_KEY_SQL =
  "CASE WHEN lc.trunk_group_id IS NOT NULL THEN 'TG:' || lc.trunk_group_id WHEN NULLIF(TRIM(lc.trunk_identifier), '') IS NOT NULL THEN 'ID:' || UPPER(TRIM(lc.trunk_identifier)) ELSE 'NONE' END";

const TRUNK_LABEL_SQL =
  "CASE WHEN lc.trunk_group_id IS NOT NULL THEN COALESCE(tg.name, 'Trunk Group #' || lc.trunk_group_id) || CASE WHEN tg.group_code IS NOT NULL THEN ' (' || tg.group_code || ')' ELSE '' END WHEN NULLIF(TRIM(lc.trunk_identifier), '') IS NOT NULL THEN 'Unmapped Trunk ' || UPPER(TRIM(lc.trunk_identifier)) ELSE 'Internal / No Trunk' END";

const DEST_LABEL_SQL =
  "CASE lc.destination_type WHEN 'LOCAL' THEN 'Local' WHEN 'NDD' THEN 'National (NDD)' WHEN 'MOBILE' THEN 'Mobile' WHEN 'IDD' THEN 'International (IDD)' WHEN 'TOLL_FREE' THEN 'Toll-Free' WHEN 'SPECIAL_SERVICE' THEN 'Special Service' WHEN 'INVALID' THEN 'Invalid' WHEN 'UNKNOWN' THEN 'Unknown' ELSE 'Internal / Private' END";

export const ALLOWED_REPORT_DIRECTIONS = new Set(['OUTBOUND', 'INBOUND', 'INTERNAL']);
export const ALLOWED_REPORT_DESTINATION_TYPES = new Set([
  'LOCAL',
  'NDD',
  'MOBILE',
  'IDD',
  'TOLL_FREE',
  'PRIVATE_NETWORK',
  'SPECIAL_SERVICE',
  'INVALID',
  'UNKNOWN',
]);

export function normalizeReportFilters(
  raw: Record<string, unknown> | undefined | null,
  options?: {
    includeDates?: boolean;
    forcedDepartmentId?: number | null;
    departmentScoped?: boolean;
    rejectScopedUnassigned?: boolean;
  }
): ReportFilterInput {
  const src = raw && typeof raw === 'object' ? raw : {};
  const includeDates = options?.includeDates ?? true;

  let siteId: number | undefined;
  if (src.siteId !== undefined && src.siteId !== null && src.siteId !== '' && src.siteId !== 'all') {
    const siteIdNum = Number(src.siteId);
    if (!Number.isInteger(siteIdNum) || siteIdNum <= 0) {
      throw new Error('Invalid siteId filter.');
    }
    siteId = siteIdNum;
  }

  let departmentUnassigned = src.departmentUnassigned === true || src.departmentId === 'unassigned';
  let departmentId: number | undefined;
  if (src.departmentId !== undefined && src.departmentId !== null && src.departmentId !== '' && src.departmentId !== 'unassigned') {
    const parsedDept = Number(src.departmentId);
    if (!Number.isInteger(parsedDept) || parsedDept <= 0) {
      throw new Error('Invalid departmentId filter.');
    }
    departmentId = parsedDept;
  }

  if (departmentUnassigned && departmentId !== undefined) {
    throw new Error('Conflicting report filters: cannot select both a specific department and unassigned calls.');
  }

  if (options?.departmentScoped) {
    if (departmentUnassigned && options.rejectScopedUnassigned) {
      throw new Error('Department-scoped users cannot request unassigned-department scheduled reports.');
    }
    departmentUnassigned = false;
    departmentId = options.forcedDepartmentId ?? -1;
  }

  let direction: string | undefined;
  if (typeof src.direction === 'string' && src.direction.trim()) {
    const upper = src.direction.trim().toUpperCase();
    if (!ALLOWED_REPORT_DIRECTIONS.has(upper)) {
      throw new Error(`Unsupported direction filter "${src.direction}".`);
    }
    direction = upper;
  }

  let destinationType: string | undefined;
  if (typeof src.destinationType === 'string' && src.destinationType.trim()) {
    const rawDest = src.destinationType.trim().toUpperCase();
    const mapped = rawDest === 'INTERNAL' ? 'PRIVATE_NETWORK' : rawDest;
    if (!ALLOWED_REPORT_DESTINATION_TYPES.has(mapped)) {
      throw new Error(`Unsupported destinationType filter "${src.destinationType}".`);
    }
    destinationType = mapped;
  }

  let trunkKey: string | undefined;
  if (typeof src.trunkKey === 'string' && src.trunkKey.trim()) {
    const tk = src.trunkKey.trim();
    if (tk !== 'NONE' && !/^TG:\d+$/.test(tk) && !tk.startsWith('ID:')) {
      throw new Error(`Invalid trunkKey filter "${tk}".`);
    }
    trunkKey = tk;
  }

  let groupBy: ReportGroupBy | undefined;
  if (typeof src.groupBy === 'string' && src.groupBy.trim()) {
    if (!REPORT_GROUP_SET.has(src.groupBy.trim())) {
      throw new Error(`Unsupported groupBy dimension "${src.groupBy}".`);
    }
    groupBy = src.groupBy.trim() as ReportGroupBy;
  }

  let viewMode: ReportViewMode | undefined;
  if (typeof src.viewMode === 'string' && src.viewMode.trim()) {
    const vm = src.viewMode.trim();
    if (vm !== 'standard' && vm !== 'usage' && vm !== 'cost') {
      throw new Error(`Unsupported viewMode "${vm}".`);
    }
    viewMode = vm;
  }

  const search = typeof src.search === 'string' && src.search.trim() ? src.search.trim().slice(0, 80) : undefined;

  const normalized: ReportFilterInput = {};
  if (includeDates) {
    if (typeof src.startDate === 'string' && src.startDate.trim()) normalized.startDate = src.startDate.trim();
    if (typeof src.endDate === 'string' && src.endDate.trim()) normalized.endDate = src.endDate.trim();
    if (
      normalized.startDate &&
      normalized.endDate &&
      /^\d{4}-\d{2}-\d{2}$/.test(normalized.startDate) &&
      /^\d{4}-\d{2}-\d{2}$/.test(normalized.endDate) &&
      normalized.startDate > normalized.endDate
    ) {
      throw new Error('startDate cannot be after endDate.');
    }
  }
  if (siteId !== undefined) normalized.siteId = siteId;
  if (departmentId !== undefined) normalized.departmentId = departmentId;
  if (departmentUnassigned) normalized.departmentUnassigned = true;
  if (direction !== undefined) normalized.direction = direction;
  if (destinationType !== undefined) normalized.destinationType = destinationType;
  if (trunkKey !== undefined) normalized.trunkKey = trunkKey;
  if (search !== undefined) normalized.search = search;
  if (groupBy !== undefined) normalized.groupBy = groupBy;
  if (viewMode !== undefined) normalized.viewMode = viewMode;
  return normalized;
}

export function buildReportWhereClause(
  reportType: string,
  filters: ReportFilterInput
): { whereSql: string; params: unknown[] } {
  const where: string[] = ['1=1'];
  const params: unknown[] = [];

  if (filters.startDate) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(filters.startDate)) {
      where.push(`${LOCAL_BUSINESS_DATE_EXPR} >= ?`);
      params.push(filters.startDate);
    } else {
      where.push('lc.started_at >= ?');
      params.push(filters.startDate);
    }
  }
  if (filters.endDate) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(filters.endDate)) {
      where.push(`${LOCAL_BUSINESS_DATE_EXPR} <= ?`);
      params.push(filters.endDate);
    } else {
      where.push('lc.started_at <= ?');
      params.push(filters.endDate);
    }
  }
  if (filters.siteId) {
    where.push('lc.site_id = ?');
    params.push(filters.siteId);
  }
  if (filters.departmentUnassigned) {
    where.push('lc.department_id IS NULL');
  } else if (filters.departmentId !== undefined) {
    where.push('lc.department_id = ?');
    params.push(filters.departmentId);
  }
  if (filters.direction) {
    const normalizedDir = filters.direction.toUpperCase();
    if (['OUTBOUND', 'INBOUND', 'INTERNAL'].includes(normalizedDir)) {
      where.push('lc.direction = ?');
      params.push(normalizedDir);
    }
  }
  if (filters.destinationType) {
    const rawDest = filters.destinationType.toUpperCase();
    const normalizedDest = rawDest === 'INTERNAL' ? 'PRIVATE_NETWORK' : rawDest;
    if (
      ['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE', 'PRIVATE_NETWORK', 'SPECIAL_SERVICE', 'INVALID', 'UNKNOWN'].includes(
        normalizedDest
      )
    ) {
      where.push('lc.destination_type = ?');
      params.push(normalizedDest);
    }
  }
  if (filters.trunkKey) {
    if (filters.trunkKey === 'NONE') {
      where.push("lc.trunk_group_id IS NULL AND (lc.trunk_identifier IS NULL OR TRIM(lc.trunk_identifier) = '')");
    } else if (filters.trunkKey.startsWith('TG:')) {
      const tgId = Number(filters.trunkKey.slice(3));
      if (Number.isInteger(tgId) && tgId > 0) {
        where.push('lc.trunk_group_id = ?');
        params.push(tgId);
      } else {
        where.push('1 = 0');
      }
    } else if (filters.trunkKey.startsWith('ID:')) {
      const tCode = filters.trunkKey.slice(3).trim().toUpperCase();
      where.push("lc.trunk_group_id IS NULL AND UPPER(TRIM(COALESCE(lc.trunk_identifier, ''))) = ?");
      params.push(tCode);
    }
  } else {
    if (filters.trunkGroupId) {
      where.push('lc.trunk_group_id = ?');
      params.push(filters.trunkGroupId);
    }
    if (filters.trunkIdentifier && filters.trunkIdentifier.trim()) {
      where.push("UPPER(TRIM(COALESCE(lc.trunk_identifier, ''))) = ?");
      params.push(filters.trunkIdentifier.trim().toUpperCase());
    }
  }
  if (filters.search && filters.search.trim()) {
    const q = `%${escapeLikePattern(filters.search.trim())}%`;
    where.push(
      `(lc.calling_party LIKE ? ESCAPE '\\' OR lc.called_party LIKE ? ESCAPE '\\' OR COALESCE(lc.extension_number, '') LIKE ? ESCAPE '\\' OR COALESCE(lc.dialed_digits, '') LIKE ? ESCAPE '\\' OR COALESCE(lc.normalized_number, '') LIKE ? ESCAPE '\\' OR COALESCE(lc.account_code, '') LIKE ? ESCAPE '\\' OR COALESCE(emp.full_name, '') LIKE ? ESCAPE '\\' OR (COALESCE(emp.full_name, '') || ' (' || COALESCE(lc.extension_number, '') || ')') LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM extensions ext_r JOIN extension_assignments ea_r ON ea_r.extension_id = ext_r.id JOIN employees emp_r ON emp_r.id = ea_r.employee_id WHERE ext_r.pbx_id = lc.pbx_id AND ea_r.effective_from <= ${LOCAL_BUSINESS_DATE_EXPR} AND (ea_r.effective_to IS NULL OR ea_r.effective_to >= ${LOCAL_BUSINESS_DATE_EXPR}) AND (ea_r.effective_to IS NULL OR ea_r.effective_to >= ea_r.effective_from) AND (TRIM(ext_r.extension_number) = TRIM(lc.calling_party) OR TRIM(ext_r.extension_number) = TRIM(lc.called_party)) AND (emp_r.full_name LIKE ? ESCAPE '\\' OR (emp_r.full_name || ' (' || TRIM(ext_r.extension_number) || ')') LIKE ? ESCAPE '\\')))`
    );
    params.push(q, q, q, q, q, q, q, q, q, q);
  }

  switch (reportType) {
    case 'outbound_detail':
    case 'cost_by_destination':
    case 'base_vs_subscriber':
    case 'top_called_numbers':
      where.push("lc.direction = 'OUTBOUND'");
      break;
    case 'inbound_detail':
      where.push("lc.direction = 'INBOUND'");
      break;
    case 'internal_detail':
      where.push("lc.direction = 'INTERNAL'");
      break;
    case 'unanswered_failed':
      where.push("lc.outcome != 'ANSWERED'");
      break;
    case 'trunk_group_usage':
      where.push("lc.direction != 'INTERNAL'");
      break;
    case 'account_code_accounting':
      where.push("lc.account_code IS NOT NULL AND TRIM(lc.account_code) != ''");
      break;
    case 'long_duration_calls':
      where.push('lc.total_duration_sec >= 900');
      break;
    case 'high_cost_calls':
      where.push('lc.subscriber_charge_centavos >= 5000');
      break;
    case 'unrated_calls':
      where.push("lc.billing_status = 'UNRATED'");
      break;
    case 'toll_fraud_exceptions':
      where.push(
        "(lc.destination_type = 'IDD' OR lc.subscriber_charge_centavos >= 10000 OR lc.total_duration_sec >= 900)"
      );
      break;
    case 'correlated_lifecycle':
      where.push('lc.leg_count > 1');
      break;
    default:
      break;
  }

  return { whereSql: where.join(' AND '), params };
}

function buildReconciliationData(
  reportType: string,
  filters: ReportFilterInput,
  whereSql: string,
  params: unknown[]
): ReportReconciliationData {
  const baseDrill: ReportDrillFilter = {
    reportType,
    startDate: filters.startDate,
    endDate: filters.endDate,
    siteId: filters.siteId,
    departmentId: filters.departmentId,
    departmentUnassigned: filters.departmentUnassigned,
    direction: filters.direction,
    destinationType: filters.destinationType,
    trunkKey: filters.trunkKey,
    trunkGroupId: filters.trunkGroupId,
    trunkIdentifier: filters.trunkIdentifier,
    search: filters.search,
  };

  const totalsRow = db
    .prepare(
      `SELECT COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as duration_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       WHERE ${whereSql}`
    )
    .get(...params) as {
    calls: number;
    answered_calls: number;
    duration_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  };

  const totals: ReconciliationTotals = {
    calls: Number(totalsRow?.calls ?? 0),
    answeredCalls: Number(totalsRow?.answered_calls ?? 0),
    durationSec: Number(totalsRow?.duration_sec ?? 0),
    baseCostCentavos: Number(totalsRow?.base_c ?? 0),
    subscriberChargeCentavos: Number(totalsRow?.sub_c ?? 0),
    taxCentavos: Number(totalsRow?.tax_c ?? 0),
    totalWithTaxCentavos: Number(totalsRow?.sub_c ?? 0) + Number(totalsRow?.tax_c ?? 0),
  };

  const siteRows = db
    .prepare(
      `SELECT lc.site_id as site_id,
              COALESCE(s.name, 'Unknown Site') as site_name,
              COALESCE(s.site_code, '') as site_code,
              COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as duration_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       WHERE ${whereSql}
       GROUP BY lc.site_id, site_name, site_code
       ORDER BY calls DESC, base_c DESC, site_name ASC`
    )
    .all(...params) as Array<{
    site_id: number | null;
    site_name: string;
    site_code: string;
    calls: number;
    answered_calls: number;
    duration_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  }>;

  const bySite: ReconciliationBreakdownRow[] = siteRows.map((r) => ({
    dimension: 'site',
    label: r.site_name,
    subLabel: r.site_code || undefined,
    siteId: r.site_id,
    siteName: r.site_name,
    calls: Number(r.calls ?? 0),
    answeredCalls: Number(r.answered_calls ?? 0),
    durationSec: Number(r.duration_sec ?? 0),
    baseCostCentavos: Number(r.base_c ?? 0),
    subscriberChargeCentavos: Number(r.sub_c ?? 0),
    taxCentavos: Number(r.tax_c ?? 0),
    totalWithTaxCentavos: Number(r.sub_c ?? 0) + Number(r.tax_c ?? 0),
    drillFilter: { ...baseDrill, siteId: r.site_id ?? undefined },
  }));

  const trunkRows = db
    .prepare(
      `SELECT ${TRUNK_KEY_SQL} as trunk_key,
              ${TRUNK_LABEL_SQL} as trunk_label,
              COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as duration_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       WHERE ${whereSql}
       GROUP BY trunk_key, trunk_label
       ORDER BY calls DESC, base_c DESC, trunk_label ASC`
    )
    .all(...params) as Array<{
    trunk_key: string;
    trunk_label: string;
    calls: number;
    answered_calls: number;
    duration_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  }>;

  const byTrunk: ReconciliationBreakdownRow[] = trunkRows.map((r) => ({
    dimension: 'trunk',
    label: r.trunk_label,
    trunkKey: r.trunk_key,
    trunkLabel: r.trunk_label,
    calls: Number(r.calls ?? 0),
    answeredCalls: Number(r.answered_calls ?? 0),
    durationSec: Number(r.duration_sec ?? 0),
    baseCostCentavos: Number(r.base_c ?? 0),
    subscriberChargeCentavos: Number(r.sub_c ?? 0),
    taxCentavos: Number(r.tax_c ?? 0),
    totalWithTaxCentavos: Number(r.sub_c ?? 0) + Number(r.tax_c ?? 0),
    drillFilter: { ...baseDrill, trunkKey: r.trunk_key },
  }));

  const destRows = db
    .prepare(
      `SELECT lc.destination_type as dest_type,
              ${DEST_LABEL_SQL} as dest_label,
              COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as duration_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       WHERE ${whereSql}
       GROUP BY lc.destination_type, dest_label
       ORDER BY calls DESC, base_c DESC, dest_label ASC`
    )
    .all(...params) as Array<{
    dest_type: string;
    dest_label: string;
    calls: number;
    answered_calls: number;
    duration_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  }>;

  const byDestination: ReconciliationBreakdownRow[] = destRows.map((r) => ({
    dimension: 'destination',
    label: r.dest_label,
    subLabel: r.dest_type,
    destinationType: r.dest_type,
    destinationLabel: r.dest_label,
    calls: Number(r.calls ?? 0),
    answeredCalls: Number(r.answered_calls ?? 0),
    durationSec: Number(r.duration_sec ?? 0),
    baseCostCentavos: Number(r.base_c ?? 0),
    subscriberChargeCentavos: Number(r.sub_c ?? 0),
    taxCentavos: Number(r.tax_c ?? 0),
    totalWithTaxCentavos: Number(r.sub_c ?? 0) + Number(r.tax_c ?? 0),
    drillFilter: { ...baseDrill, destinationType: r.dest_type },
  }));

  const combinedRows = db
    .prepare(
      `SELECT lc.site_id as site_id,
              COALESCE(s.name, 'Unknown Site') as site_name,
              ${TRUNK_KEY_SQL} as trunk_key,
              ${TRUNK_LABEL_SQL} as trunk_label,
              lc.destination_type as dest_type,
              ${DEST_LABEL_SQL} as dest_label,
              COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as duration_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       WHERE ${whereSql}
       GROUP BY lc.site_id, site_name, trunk_key, trunk_label, lc.destination_type, dest_label
       ORDER BY calls DESC, base_c DESC, site_name ASC, trunk_label ASC, dest_label ASC`
    )
    .all(...params) as Array<{
    site_id: number | null;
    site_name: string;
    trunk_key: string;
    trunk_label: string;
    dest_type: string;
    dest_label: string;
    calls: number;
    answered_calls: number;
    duration_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  }>;

  const combined: ReconciliationBreakdownRow[] = combinedRows.map((r) => ({
    dimension: 'combined',
    label: `${r.site_name} · ${r.trunk_label} · ${r.dest_label}`,
    siteId: r.site_id,
    siteName: r.site_name,
    trunkKey: r.trunk_key,
    trunkLabel: r.trunk_label,
    destinationType: r.dest_type,
    destinationLabel: r.dest_label,
    calls: Number(r.calls ?? 0),
    answeredCalls: Number(r.answered_calls ?? 0),
    durationSec: Number(r.duration_sec ?? 0),
    baseCostCentavos: Number(r.base_c ?? 0),
    subscriberChargeCentavos: Number(r.sub_c ?? 0),
    taxCentavos: Number(r.tax_c ?? 0),
    totalWithTaxCentavos: Number(r.sub_c ?? 0) + Number(r.tax_c ?? 0),
    drillFilter: {
      ...baseDrill,
      siteId: r.site_id ?? undefined,
      trunkKey: r.trunk_key,
      destinationType: r.dest_type,
    },
  }));

  return {
    totals,
    bySite,
    byTrunk,
    byDestination,
    combined,
  };
}

export function queryReportDrilldownCalls(params: {
  reportType: string;
  filters: ReportFilterInput;
  page?: number;
  limit?: number;
}): {
  items: unknown[];
  total: number;
  page: number;
  limit: number;
  totals: ReconciliationTotals;
} {
  const page = Math.max(1, params.page ?? 1);
  const limit = Math.min(200, Math.max(10, params.limit ?? 50));
  const offset = (page - 1) * limit;

  const { whereSql, params: sqlParams } = buildReportWhereClause(params.reportType, params.filters);

  const summary = db
    .prepare(
      `SELECT COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as duration_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       WHERE ${whereSql}`
    )
    .get(...sqlParams) as {
    calls: number;
    answered_calls: number;
    duration_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  };

  const total = Number(summary?.calls ?? 0);
  const rawItems = db
    .prepare(
      `SELECT lc.*, p.name as pbx_name, s.name as site_name,
              emp.full_name as employee_name, d.name as department_name,
              tg.name as trunk_group_name, tg.group_code as trunk_group_code,
              ac.description as account_code_description, ac.billable as account_code_billable,
              (SELECT tp.name FROM call_charges ch LEFT JOIN tariff_plans tp ON tp.id = ch.tariff_plan_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as tariff_plan_name,
              (SELECT rv.version_name FROM call_charges ch LEFT JOIN rate_versions rv ON rv.id = ch.rate_version_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as rate_version_name,
              (SELECT COALESCE(dp.rate_name, json_extract(ch.trace_json, '$.matchedRateName')) FROM call_charges ch LEFT JOIN digit_patterns dp ON dp.id = ch.digit_pattern_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as matched_rule_name
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       LEFT JOIN account_codes ac ON LOWER(TRIM(ac.code)) = LOWER(TRIM(lc.account_code))
       WHERE ${whereSql}
       ORDER BY lc.started_at DESC, lc.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...sqlParams, limit, offset) as ResolvableCallInput[];

  const items = batchResolveCallParties(rawItems);

  return {
    items,
    total,
    page,
    limit,
    totals: {
      calls: total,
      answeredCalls: Number(summary?.answered_calls ?? 0),
      durationSec: Number(summary?.duration_sec ?? 0),
      baseCostCentavos: Number(summary?.base_c ?? 0),
      subscriberChargeCentavos: Number(summary?.sub_c ?? 0),
      taxCentavos: Number(summary?.tax_c ?? 0),
      totalWithTaxCentavos: Number(summary?.sub_c ?? 0) + Number(summary?.tax_c ?? 0),
    },
  };
}

function shiftIsoDateDays(isoDate: string, deltaDays: number): string {
  const dt = new Date(`${isoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDate.slice(0, 10);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function buildTrunkConcurrencyDataset(
  filters: ReportFilterInput,
  def: ReportDefinition | undefined,
  effectiveGroupBy: ReportGroupBy,
  reconciliation: ReportReconciliationData,
  options?: ReportBuildOptions
): ReportDatasetResult {
  const legFilters: ReportFilterInput = {
    ...filters,
    startDate: undefined,
    endDate: undefined,
  };
  const { whereSql: nonDateWhereSql, params: nonDateParams } = buildReportWhereClause(
    'trunk_concurrency',
    legFilters
  );

  const legWhereParts: string[] = [
    nonDateWhereSql,
    "lc.direction != 'INTERNAL'",
    "lc.destination_type != 'PRIVATE_NETWORK'",
    "COALESCE(LOWER(tg.trunk_type), 'public') NOT IN ('tie', 'private', 'private_tie')",
    "COALESCE(cl.record_type, 'call') = 'call'",
  ];
  const legParams: unknown[] = [...nonDateParams];

  if (filters.startDate && /^\d{4}-\d{2}-\d{2}$/.test(filters.startDate)) {
    const startMinus2 = shiftIsoDateDays(filters.startDate, -2);
    legWhereParts.push('(COALESCE(lc.ended_at, lc.started_at) >= ? OR cl.started_at >= ?)');
    legParams.push(`${startMinus2}T00:00:00Z`, `${startMinus2}T00:00:00Z`);
  }
  if (filters.endDate && /^\d{4}-\d{2}-\d{2}$/.test(filters.endDate)) {
    const endPlus2 = shiftIsoDateDays(filters.endDate, 2);
    legWhereParts.push('cl.started_at <= ?');
    legParams.push(`${endPlus2}T23:59:59Z`);
  }

  const legs = db
    .prepare(
      `SELECT cl.id as leg_id,
              cl.logical_call_id,
              cl.pbx_id,
              p.name as pbx_name,
              cl.started_at,
              cl.duration_sec,
              cl.completion_status,
              COALESCE(t.trunk_group_id, lc.trunk_group_id) as effective_trunk_group_id,
              COALESCE(NULLIF(TRIM(cl.trunk_number), ''), NULLIF(TRIM(lc.trunk_identifier), '')) as effective_trunk_number,
              tg.name as trunk_group_name,
              tg.group_code as trunk_group_code
       FROM call_legs cl
       JOIN logical_calls lc ON lc.id = cl.logical_call_id
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN trunks t ON t.pbx_id = cl.pbx_id AND UPPER(TRIM(t.trunk_identifier)) = UPPER(TRIM(COALESCE(cl.trunk_number, '')))
       LEFT JOIN trunk_groups tg ON tg.id = COALESCE(t.trunk_group_id, lc.trunk_group_id)
       WHERE ${legWhereParts.join(' AND ')}
       ORDER BY cl.started_at ASC, cl.id ASC`
    )
    .all(...legParams) as Array<{
    leg_id: number;
    logical_call_id: number;
    pbx_id: number;
    pbx_name: string;
    started_at: string;
    duration_sec: number;
    completion_status: string | null;
    effective_trunk_group_id: number | null;
    effective_trunk_number: string | null;
    trunk_group_name: string | null;
    trunk_group_code: string | null;
  }>;

  // Also detect external logical calls in scope that have zero call_legs rows (missing leg evidence)
  const { whereSql: callWhereSql, params: callParams } = buildReportWhereClause('trunk_concurrency', filters);
  const missingLegCalls = db
    .prepare(
      `SELECT lc.id, lc.pbx_id, p.name as pbx_name, lc.started_at,
              lc.trunk_group_id, lc.trunk_identifier,
              tg.name as trunk_group_name, tg.group_code as trunk_group_code
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       WHERE ${callWhereSql}
         AND lc.direction != 'INTERNAL'
         AND lc.destination_type != 'PRIVATE_NETWORK'
         AND COALESCE(LOWER(tg.trunk_type), 'public') NOT IN ('tie', 'private', 'private_tie')
         AND NOT EXISTS (
           SELECT 1 FROM call_legs cl
           WHERE cl.logical_call_id = lc.id AND COALESCE(cl.record_type, 'call') = 'call'
         )`
    )
    .all(...callParams) as Array<{
    id: number;
    pbx_id: number;
    pbx_name: string;
    started_at: string;
    trunk_group_id: number | null;
    trunk_identifier: string | null;
    trunk_group_name: string | null;
    trunk_group_code: string | null;
  }>;

  interface HourBucket {
    dateHourKey: string;
    pbxId: number;
    pbxName: string;
    trunkKey: string;
    trunkLabel: string;
    events: Array<{ time: number; delta: 1 | -1 }>;
    offeredCalls: number;
    connectedCalls: number;
    talkSec: number;
    missingTrunkCalls: number;
  }

  const buckets = new Map<string, HourBucket>();
  const tzCache = new Map<number, string>();
  const rangeCache = new Map<number, { startMs: number; endMs: number }>();

  const getPbxBounds = (pbxId: number): { tz: string; startMs: number; endMs: number } => {
    let tz = tzCache.get(pbxId);
    if (!tz) {
      tz = getControllerTimeZone(pbxId);
      tzCache.set(pbxId, tz);
    }
    let bounds = rangeCache.get(pbxId);
    if (!bounds) {
      let startMs = Number.NEGATIVE_INFINITY;
      let endMs = Number.POSITIVE_INFINITY;
      if (filters.startDate && /^\d{4}-\d{2}-\d{2}$/.test(filters.startDate)) {
        const [y, m, d] = filters.startDate.split('-').map(Number);
        const dt = zonedWallClockToUtcDate(y, m, d, 0, 0, 0, tz);
        if (dt) startMs = dt.getTime();
      }
      if (filters.endDate && /^\d{4}-\d{2}-\d{2}$/.test(filters.endDate)) {
        const nextDay = shiftIsoDateDays(filters.endDate, 1);
        const [y, m, d] = nextDay.split('-').map(Number);
        const dt = zonedWallClockToUtcDate(y, m, d, 0, 0, 0, tz);
        if (dt) endMs = dt.getTime();
      }
      bounds = { startMs, endMs };
      rangeCache.set(pbxId, bounds);
    }
    return { tz, ...bounds };
  };

  const getBucket = (
    dateHourKey: string,
    pbxId: number,
    pbxName: string,
    trunkKey: string,
    trunkLabel: string
  ): HourBucket => {
    const key = `${pbxId}::${trunkKey}::${dateHourKey}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        dateHourKey,
        pbxId,
        pbxName,
        trunkKey,
        trunkLabel,
        events: [],
        offeredCalls: 0,
        connectedCalls: 0,
        talkSec: 0,
        missingTrunkCalls: 0,
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (const leg of legs) {
    const startMs = new Date(leg.started_at).getTime();
    if (!Number.isFinite(startMs)) continue;
    const { tz, startMs: rangeStartMs, endMs: rangeEndMs } = getPbxBounds(leg.pbx_id);

    const cleanTrunkNum = (leg.effective_trunk_number ?? '').trim();
    const hasTrunkEvidence = leg.effective_trunk_group_id != null || cleanTrunkNum.length > 0;

    if (!hasTrunkEvidence) {
      if (startMs >= rangeStartMs && startMs < rangeEndMs) {
        const { dateHourKey } = utcIsoToLocalDateHour(new Date(startMs), tz);
        const bucket = getBucket(dateHourKey, leg.pbx_id, leg.pbx_name, 'MISSING', 'Missing Trunk Evidence');
        bucket.missingTrunkCalls++;
      }
      continue;
    }

    const trunkKey =
      leg.effective_trunk_group_id != null
        ? `TG:${leg.effective_trunk_group_id}`
        : `ID:${cleanTrunkNum.toUpperCase()}`;
    const trunkLabel =
      leg.effective_trunk_group_id != null
        ? `${leg.trunk_group_name || `Trunk Group #${leg.effective_trunk_group_id}`}${
            leg.trunk_group_code ? ` (${leg.trunk_group_code})` : ''
          }`
        : `Trunk ${cleanTrunkNum.toUpperCase()}`;

    const durSec = Math.max(0, Number(leg.duration_sec || 0));
    const endMs = startMs + durSec * 1000;
    const upperStatus = String(leg.completion_status || '').trim().toUpperCase();
    const isConnected = durSec > 0 && !['N', 'B', 'U', 'D', 'E', 'F', 'O'].includes(upperStatus);

    if (startMs >= rangeStartMs && startMs < rangeEndMs) {
      const { dateHourKey } = utcIsoToLocalDateHour(new Date(startMs), tz);
      const startBucket = getBucket(dateHourKey, leg.pbx_id, leg.pbx_name, trunkKey, trunkLabel);
      startBucket.offeredCalls++;
      if (isConnected) {
        startBucket.connectedCalls++;
      }
    }

    if (!isConnected) continue;

    const clipStart = Math.max(startMs, rangeStartMs);
    const clipEnd = Math.min(endMs, rangeEndMs);
    if (clipEnd <= clipStart) continue;

    let cursor = clipStart;
    while (cursor < clipEnd) {
      const cursorDate = new Date(cursor);
      const zp = getZonedParts(cursorDate, tz);
      const localDate = `${String(zp.year).padStart(4, '0')}-${String(zp.month).padStart(2, '0')}-${String(zp.day).padStart(2, '0')}`;
      const dateHourKey = `${localDate} ${String(zp.hour).padStart(2, '0')}:00`;
      const hourFloorMs = cursor - zp.minute * 60_000 - zp.second * 1000 - (cursor % 1000);
      const nextHourMs = hourFloorMs + 3_600_000;
      const segEnd = Math.min(clipEnd, nextHourMs);

      const bucket = getBucket(dateHourKey, leg.pbx_id, leg.pbx_name, trunkKey, trunkLabel);
      bucket.events.push({ time: cursor, delta: 1 });
      bucket.events.push({ time: segEnd, delta: -1 });
      bucket.talkSec += Math.round((segEnd - cursor) / 1000);
      cursor = segEnd;
    }
  }

  for (const ml of missingLegCalls) {
    const startMs = new Date(ml.started_at).getTime();
    if (!Number.isFinite(startMs)) continue;
    const { tz, startMs: rangeStartMs, endMs: rangeEndMs } = getPbxBounds(ml.pbx_id);
    if (startMs < rangeStartMs || startMs >= rangeEndMs) continue;
    const { dateHourKey } = utcIsoToLocalDateHour(new Date(startMs), tz);
    const cleanNum = (ml.trunk_identifier ?? '').trim();
    const trunkKey =
      ml.trunk_group_id != null
        ? `TG:${ml.trunk_group_id}`
        : cleanNum
          ? `ID:${cleanNum.toUpperCase()}`
          : 'MISSING';
    const trunkLabel =
      ml.trunk_group_id != null
        ? `${ml.trunk_group_name || `Trunk Group #${ml.trunk_group_id}`}${
            ml.trunk_group_code ? ` (${ml.trunk_group_code})` : ''
          }`
        : cleanNum
          ? `Trunk ${cleanNum.toUpperCase()}`
          : 'Missing Leg Evidence';
    const bucket = getBucket(dateHourKey, ml.pbx_id, ml.pbx_name, trunkKey, trunkLabel);
    bucket.missingTrunkCalls++;
  }

  const sortedBuckets = Array.from(buckets.values()).sort(
    (a, b) =>
      a.dateHourKey.localeCompare(b.dateHourKey) ||
      a.pbxName.localeCompare(b.pbxName) ||
      a.trunkLabel.localeCompare(b.trunkLabel)
  );

  let overallPeak = 0;
  let totalOffered = 0;
  let totalConnected = 0;
  let totalTalkSec = 0;
  let totalMissing = 0;

  const allRows: Array<Array<string | number>> = sortedBuckets.map((b) => {
    b.events.sort((a, c) => a.time - c.time || a.delta - c.delta);
    let active = 0;
    let peak = 0;
    for (const ev of b.events) {
      active += ev.delta;
      if (active > peak) peak = active;
    }
    if (peak > overallPeak) overallPeak = peak;
    totalOffered += b.offeredCalls;
    totalConnected += b.connectedCalls;
    totalTalkSec += b.talkSec;
    totalMissing += b.missingTrunkCalls;

    return [
      b.dateHourKey,
      b.pbxName,
      b.trunkLabel,
      peak,
      b.offeredCalls,
      b.connectedCalls,
      formatDuration(b.talkSec),
      b.missingTrunkCalls,
    ];
  });

  const maxRows = options?.maxRows != null && options.maxRows > 0 ? Math.floor(options.maxRows) : null;
  const offset = options?.offset != null && options.offset >= 0 ? Math.floor(options.offset) : 0;
  const slicedRows = maxRows != null ? allRows.slice(offset, offset + maxRows) : allRows;

  return {
    reportType: 'trunk_concurrency',
    viewMode: 'standard',
    title: def?.name ?? 'Trunk Concurrency Analysis',
    priority: def?.priority ?? 'P2',
    tierLabel: def?.tierLabel ?? 'Advanced',
    groupBy: effectiveGroupBy,
    totalCalls: reconciliation.totals.calls,
    totalRows: allRows.length,
    previewLimit: maxRows,
    previewOffset: offset,
    truncated: maxRows != null && offset + slicedRows.length < allRows.length,
    columns: [
      'Date / Hour (Local)',
      'Controller',
      'Trunk / Route',
      'Peak Concurrent Channels',
      'Offered Calls',
      'Connected Calls',
      'Talk Time',
      'Missing Trunk Calls',
    ],
    rows: slicedRows,
    footer:
      allRows.length > 0
        ? [
            'Total (Peak Across Buckets)',
            'All Controllers',
            'All Trunks',
            overallPeak,
            totalOffered,
            totalConnected,
            formatDuration(totalTalkSec),
            totalMissing,
          ]
        : null,
    reconciliation,
  };
}

export function buildReportDataset(
  reportType: string,
  filters: ReportFilterInput,
  options?: ReportBuildOptions
): ReportDatasetResult {
  const { whereSql, params } = buildReportWhereClause(reportType, filters);
  const viewMode: ReportViewMode =
    filters.viewMode === 'usage' || filters.viewMode === 'cost' ? filters.viewMode : 'standard';

  const def = REPORT_CATALOG.find((r) => r.id === reportType);
  const title = def?.name ?? 'Call Accounting Report';
  const priority = def?.priority ?? 'P0';
  const tierLabel = def?.tierLabel ?? 'Core';
  const effectiveGroupBy: ReportGroupBy =
    filters.groupBy && REPORT_GROUP_SET.has(filters.groupBy)
      ? filters.groupBy
      : def?.defaultGroup ?? 'dept';

  const reconciliation = buildReconciliationData(reportType, filters, whereSql, params);
  const maxRows = options?.maxRows != null && options.maxRows > 0 ? Math.floor(options.maxRows) : null;
  const offset = options?.offset != null && options.offset >= 0 ? Math.floor(options.offset) : 0;

  if (viewMode === 'usage') {
    const t = reconciliation.totals;
    const allUsageRows = reconciliation.combined.map((r) => [
      r.siteName || 'Unknown Site',
      r.trunkLabel || 'Internal / No Trunk',
      r.destinationLabel || r.destinationType || '-',
      r.calls,
      r.answeredCalls,
      formatDuration(r.durationSec),
    ]);
    const slicedUsageRows = maxRows != null ? allUsageRows.slice(offset, offset + maxRows) : allUsageRows;
    return {
      reportType,
      viewMode,
      title: `${title} — Usage View`,
      priority,
      tierLabel,
      groupBy: effectiveGroupBy,
      totalCalls: t.calls,
      totalRows: allUsageRows.length,
      previewLimit: maxRows,
      previewOffset: offset,
      truncated: maxRows != null && offset + slicedUsageRows.length < allUsageRows.length,
      columns: ['Site', 'Trunk / Route', 'Destination', 'Calls', 'Answered', 'Talk time'],
      rows: slicedUsageRows,
      footer:
        reconciliation.combined.length > 0
          ? ['Total', 'All Trunks', 'All Destinations', t.calls, t.answeredCalls, formatDuration(t.durationSec)]
          : null,
      reconciliation,
    };
  }

  if (viewMode === 'cost') {
    const t = reconciliation.totals;
    const allCostRows = reconciliation.combined.map((r) => [
      r.siteName || 'Unknown Site',
      r.trunkLabel || 'Internal / No Trunk',
      r.destinationLabel || r.destinationType || '-',
      r.calls,
      formatPhp(r.baseCostCentavos),
      formatPhp(r.subscriberChargeCentavos),
      formatPhp(r.taxCentavos),
      formatPhp(r.totalWithTaxCentavos),
    ]);
    const slicedCostRows = maxRows != null ? allCostRows.slice(offset, offset + maxRows) : allCostRows;
    return {
      reportType,
      viewMode,
      title: `${title} — Cost View`,
      priority,
      tierLabel,
      groupBy: effectiveGroupBy,
      totalCalls: t.calls,
      totalRows: allCostRows.length,
      previewLimit: maxRows,
      previewOffset: offset,
      truncated: maxRows != null && offset + slicedCostRows.length < allCostRows.length,
      columns: [
        'Site',
        'Trunk / Route',
        'Destination',
        'Calls',
        'Carrier cost',
        'Internal charge',
        'VAT',
        'Total incl. VAT',
      ],
      rows: slicedCostRows,
      footer:
        reconciliation.combined.length > 0
          ? [
              'Total',
              'All Trunks',
              'All Destinations',
              t.calls,
              formatPhp(t.baseCostCentavos),
              formatPhp(t.subscriberChargeCentavos),
              formatPhp(t.taxCentavos),
              formatPhp(t.totalWithTaxCentavos),
            ]
          : null,
      reconciliation,
    };
  }

  if (reportType === 'trunk_concurrency' && viewMode === 'standard') {
    return buildTrunkConcurrencyDataset(filters, def, effectiveGroupBy, reconciliation, options);
  }

  if (effectiveGroupBy === 'call') {
    const countRow = db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN sites s ON s.id = lc.site_id
         LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
         LEFT JOIN employees emp ON emp.id = lc.employee_id
         WHERE ${whereSql}`
      )
      .get(...params) as { cnt: number };

    const limitSql = maxRows != null ? 'LIMIT ? OFFSET ?' : '';
    const queryParams = maxRows != null ? [...params, maxRows, offset] : params;

    const rawRows = db
      .prepare(
        `SELECT lc.id, lc.pbx_id, lc.started_at, p.name as pbx_name,
                COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila') as pbx_timezone,
                lc.calling_party, lc.called_party, lc.dialed_digits, lc.normalized_number,
                lc.extension_number, lc.employee_id,
                COALESCE(emp.full_name, '') as employee_name,
                lc.direction, lc.destination_type, lc.outcome, lc.has_transfer,
                lc.total_duration_sec, lc.base_cost_centavos, lc.subscriber_charge_centavos, lc.tax_centavos
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN sites s ON s.id = lc.site_id
         LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
         LEFT JOIN employees emp ON emp.id = lc.employee_id
         WHERE ${whereSql}
         ORDER BY lc.started_at DESC, lc.id DESC
         ${limitSql}`
      )
      .all(...queryParams) as Array<
      ResolvableCallInput & {
        pbx_name: string;
        pbx_timezone: string;
        dialed_digits: string | null;
        normalized_number: string | null;
        direction: string;
        destination_type: string;
        outcome: string;
        total_duration_sec: number;
        base_cost_centavos: number;
        subscriber_charge_centavos: number;
        tax_centavos: number;
      }
    >;

    const rows = batchResolveCallParties(rawRows);
    const totalCount = Number(countRow?.cnt ?? rows.length);

    return {
      reportType,
      viewMode,
      title,
      priority,
      tierLabel,
      groupBy: effectiveGroupBy,
      totalCalls: totalCount,
      totalRows: totalCount,
      previewLimit: maxRows,
      previewOffset: offset,
      truncated: maxRows != null && offset + rows.length < totalCount,
      columns: [
        'Time',
        'Controller',
        'Calling / Extension',
        'Called / Other party',
        'Category',
        'Duration',
        'Outcome',
        'Carrier cost',
        'Internal charge',
        'VAT',
        'Total incl. VAT',
      ],
      rows: rows.map((r) => {
        const dt = new Date(r.started_at);
        const tz = r.pbx_timezone || getControllerTimeZone(r.pbx_id);
        const formattedTime = Number.isNaN(dt.getTime())
          ? r.started_at.replace('T', ' ').slice(0, 19)
          : (() => {
              const zp = getZonedParts(dt, tz);
              return `${String(zp.year).padStart(4, '0')}-${String(zp.month).padStart(2, '0')}-${String(zp.day).padStart(2, '0')} ${String(zp.hour).padStart(2, '0')}:${String(zp.minute).padStart(2, '0')}:${String(zp.second).padStart(2, '0')}`;
            })();
        return [
        formattedTime,
        r.pbx_name,
        r.calling_party_display || r.extension_display || r.calling_party,
        r.direction === 'INTERNAL'
          ? r.called_party_display
          : r.normalized_number || r.dialed_digits || r.called_party_display || '-',
        `${r.direction} / ${r.destination_type}`,
        formatDuration(r.total_duration_sec),
        r.outcome,
        formatPhp(r.base_cost_centavos),
        formatPhp(r.subscriber_charge_centavos),
        formatPhp(r.tax_centavos),
        formatPhp(r.subscriber_charge_centavos + r.tax_centavos),
      ];
      }),
      footer: null,
      reconciliation,
    };
  }

  const groupMeta = getGroupMetadata(effectiveGroupBy);
  const orderClause = groupMeta.ascSort
    ? 'group_key ASC'
    : 'base_c DESC, total_calls DESC, group_key ASC';

  const extTokenExpr = "COALESCE(NULLIF(TRIM(lc.extension_number), ''), lc.calling_party, 'Trunk/System')";
  let groupKeyExpr = groupMeta.sqlExpr;
  let extraSelectExpr = "'' as meta_a, '' as meta_b, '' as meta_c, NULL as entity_id, 0 as emp_cnt";

  if (effectiveGroupBy === 'emp') {
    groupKeyExpr = "COALESCE('emp:' || lc.employee_id, 'emp:unassigned')";
    extraSelectExpr = "MAX(emp.full_name) as meta_a, MAX(emp.employee_code) as meta_b, '' as meta_c, lc.employee_id as entity_id, COUNT(DISTINCT emp.id) as emp_cnt";
  } else if (effectiveGroupBy === 'ext') {
    groupKeyExpr = `(lc.pbx_id || ':' || ${extTokenExpr})`;
    extraSelectExpr = `${extTokenExpr} as meta_a, MAX(p.name) as meta_b, MAX(emp.full_name) as meta_c, lc.pbx_id as entity_id, COUNT(DISTINCT emp.id) as emp_cnt`;
  } else if (effectiveGroupBy === 'dept') {
    groupKeyExpr = "COALESCE('dept:' || lc.department_id, 'dept:unassigned')";
    extraSelectExpr = "MAX(d.name) as meta_a, MAX(COALESCE(NULLIF(TRIM(s.site_code), ''), s.name)) as meta_b, '' as meta_c, lc.department_id as entity_id, 0 as emp_cnt";
  } else if (effectiveGroupBy === 'site') {
    groupKeyExpr = "COALESCE('site:' || lc.site_id, 'site:unknown')";
    extraSelectExpr = "MAX(s.name) as meta_a, MAX(s.site_code) as meta_b, '' as meta_c, lc.site_id as entity_id, 0 as emp_cnt";
  } else if (effectiveGroupBy === 'day') {
    groupKeyExpr = LOCAL_BUSINESS_DATE_EXPR;
  }

  const groupedRows = db
    .prepare(
      `SELECT ${groupKeyExpr} as group_key,
              ${extraSelectExpr},
              COUNT(*) as total_calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered_calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as total_sec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as base_c,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as sub_c,
              COALESCE(SUM(lc.tax_centavos), 0) as tax_c
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       LEFT JOIN account_codes ac ON LOWER(TRIM(ac.code)) = LOWER(TRIM(lc.account_code))
       WHERE ${whereSql}
       GROUP BY group_key
       ORDER BY ${orderClause}`
    )
    .all(...params) as Array<{
    group_key: string;
    meta_a: string | null;
    meta_b: string | null;
    meta_c: string | null;
    entity_id: number | null;
    emp_cnt: number;
    total_calls: number;
    answered_calls: number;
    total_sec: number;
    base_c: number;
    sub_c: number;
    tax_c: number;
  }>;

  // Detect colliding display names across distinct entity IDs or PBXs
  const nameCounts = new Map<string, number>();
  if (effectiveGroupBy === 'emp' || effectiveGroupBy === 'dept' || effectiveGroupBy === 'site' || effectiveGroupBy === 'ext') {
    for (const r of groupedRows) {
      const key = (r.meta_a ?? '').trim();
      if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
  }

  const formatGroupedLabel = (r: (typeof groupedRows)[number]): string => {
    if (effectiveGroupBy === 'emp') {
      const fullName = (r.meta_a ?? '').trim();
      if (!fullName) return 'Unassigned';
      if ((nameCounts.get(fullName) ?? 0) > 1) {
        const code = (r.meta_b ?? '').trim();
        return code ? `${fullName} (${code})` : `${fullName} (#${r.entity_id})`;
      }
      return fullName;
    }
    if (effectiveGroupBy === 'ext') {
      const extTok = (r.meta_a ?? '').trim() || 'Trunk/System';
      const pbxName = (r.meta_b ?? '').trim();
      const empName = (r.meta_c ?? '').trim();
      const baseLabel =
        r.emp_cnt === 1 && empName
          ? `${empName} (${extTok})`
          : r.emp_cnt > 1 && empName
            ? `${extTok} (${empName} +${r.emp_cnt - 1})`
            : extTok;
      if ((nameCounts.get(extTok) ?? 0) > 1 && pbxName) {
        return `${baseLabel} · ${pbxName}`;
      }
      return baseLabel;
    }
    if (effectiveGroupBy === 'dept') {
      const deptName = (r.meta_a ?? '').trim();
      if (!deptName) return 'Unassigned Department';
      if ((nameCounts.get(deptName) ?? 0) > 1) {
        const siteLabel = (r.meta_b ?? '').trim();
        return siteLabel ? `${deptName} · ${siteLabel}` : `${deptName} (#${r.entity_id})`;
      }
      return deptName;
    }
    if (effectiveGroupBy === 'site') {
      const siteName = (r.meta_a ?? '').trim() || 'Unknown Site';
      if ((nameCounts.get(siteName) ?? 0) > 1 && r.meta_b) {
        return `${siteName} (${r.meta_b})`;
      }
      return siteName;
    }
    return r.group_key;
  };

  const totals = groupedRows.reduce(
    (acc, r) => ({
      calls: acc.calls + Number(r.total_calls || 0),
      answered: acc.answered + Number(r.answered_calls || 0),
      sec: acc.sec + Number(r.total_sec || 0),
      base: acc.base + Number(r.base_c || 0),
      sub: acc.sub + Number(r.sub_c || 0),
      tax: acc.tax + Number(r.tax_c || 0),
    }),
    { calls: 0, answered: 0, sec: 0, base: 0, sub: 0, tax: 0 }
  );

  const allGroupedRows = groupedRows.map((r) => [
    formatGroupedLabel(r),
    Number(r.total_calls || 0),
    Number(r.answered_calls || 0),
    formatDuration(Number(r.total_sec || 0)),
    formatPhp(Number(r.base_c || 0)),
    formatPhp(Number(r.sub_c || 0)),
    formatPhp(Number(r.tax_c || 0)),
    formatPhp(Number(r.sub_c || 0) + Number(r.tax_c || 0)),
    formatPhp(Number(r.sub_c || 0) - Number(r.base_c || 0)),
  ]);
  const slicedGroupedRows = maxRows != null ? allGroupedRows.slice(offset, offset + maxRows) : allGroupedRows;

  return {
    reportType,
    viewMode,
    title,
    priority,
    tierLabel,
    groupBy: effectiveGroupBy,
    totalCalls: totals.calls,
    totalRows: allGroupedRows.length,
    previewLimit: maxRows,
    previewOffset: offset,
    truncated: maxRows != null && offset + slicedGroupedRows.length < allGroupedRows.length,
    columns: [
      groupMeta.label,
      'Calls',
      'Answered',
      'Talk time',
      'Carrier cost',
      'Internal charge',
      'VAT',
      'Total incl. VAT',
      'Margin',
    ],
    rows: slicedGroupedRows,
    footer:
      groupedRows.length > 0
        ? [
            'Total',
            totals.calls,
            totals.answered,
            formatDuration(totals.sec),
            formatPhp(totals.base),
            formatPhp(totals.sub),
            formatPhp(totals.tax),
            formatPhp(totals.sub + totals.tax),
            formatPhp(totals.sub - totals.base),
          ]
        : null,
    reconciliation,
  };
}

export async function writeReportExportFile(params: {
  reportType: string;
  format: 'csv' | 'xlsx' | 'pdf';
  filters: ReportFilterInput;
  generatedBy: string;
}): Promise<{ jobId: number; fileName: string; rowCount: number }> {
  // Always read the full uncapped dataset inside a single SQLite read-consistent transaction snapshot
  const dataset = db.transaction(() => buildReportDataset(params.reportType, params.filters, { maxRows: null }))();
  if (
    dataset.viewMode === 'standard' &&
    dataset.groupBy === 'call' &&
    dataset.reportType !== 'trunk_concurrency' &&
    dataset.rows.length !== dataset.totalCalls
  ) {
    throw new Error(
      `Incomplete report export snapshot (${dataset.rows.length} of ${dataset.totalCalls} matching calls materialized).`
    );
  }
  const enterprise = db.prepare('SELECT name FROM enterprises ORDER BY id LIMIT 1').get() as
    | { name: string }
    | undefined;
  const companyName = enterprise?.name?.trim() || 'SMDR Insight';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeBase = params.reportType.replace(/[^a-z0-9_-]/gi, '_');
  const uniqueSuffix = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const fileName = `${safeBase}_${stamp}_${uniqueSuffix}.${params.format}`;
  const fullPath = path.resolve(REPORTS_DIR, fileName);
  if (!fullPath.startsWith(REPORTS_DIR + path.sep)) {
    throw new Error('Invalid report path');
  }
  const tmpPath = path.resolve(REPORTS_DIR, `.tmp-${uniqueSuffix}-${fileName}`);
  if (!tmpPath.startsWith(REPORTS_DIR + path.sep)) {
    throw new Error('Invalid temporary report path');
  }

  const allExportRows = dataset.footer ? [...dataset.rows, dataset.footer] : dataset.rows;

  try {
    if (params.format === 'csv') {
      const lines = [
        dataset.columns.map(escapeCsvCell).join(','),
        ...allExportRows.map((r) => r.map(escapeCsvCell).join(',')),
      ];
      fs.writeFileSync(tmpPath, '\uFEFF' + lines.join('\n'), { encoding: 'utf8', flag: 'wx' });
    } else if (params.format === 'xlsx') {
      const toXlsxCell = (val: string | number, bold = false) => {
        if (typeof val === 'number' && Number.isFinite(val)) {
          return bold ? { value: val, type: Number, fontWeight: 'bold' as const } : { value: val, type: Number };
        }
        const s = String(val ?? '');
        return bold ? { value: s, type: String, fontWeight: 'bold' as const } : { value: s, type: String };
      };
      const sheetData: XlsxRow[] = [
        [{ value: `${companyName} — ${dataset.title}`, type: String }],
        [{ value: `Generated: ${new Date().toISOString()} by ${params.generatedBy} (Grouped by: ${dataset.groupBy})`, type: String }],
        [],
        dataset.columns.map((col) => toXlsxCell(col, true)),
        ...dataset.rows.map((row) => row.map((cell) => toXlsxCell(cell, false))),
      ];
      if (dataset.footer) {
        sheetData.push(dataset.footer.map((cell) => toXlsxCell(cell, true)));
      }
      const safeSheetName = dataset.title.replace(/[\\/*?:[\]]/g, ' ').trim().slice(0, 31) || 'Report';
      const buffer = await writeXlsxFile(sheetData, {
        sheet: safeSheetName,
        columns: dataset.columns.map(() => ({ width: 20 })),
      }).toBuffer();
      fs.writeFileSync(tmpPath, buffer, { flag: 'wx' });
    } else {
      await new Promise<void>((resolve, reject) => {
        const doc = new PDFDocument({ margin: 32, size: 'A4', layout: 'landscape', bufferPages: true });
        const stream = fs.createWriteStream(tmpPath, { flags: 'wx' });
        const theme = getUiThemeSettings();
        const accentHex = ACCENT_HEX_MAP[theme.accentHue]?.primary ?? '#0f766e';
        doc.pipe(stream);

        const pdfSafeText = (val: unknown): string => String(val ?? '').replace(/₱/g, 'PHP ');

        const margin = 32;
        const usableWidth = doc.page.width - margin * 2;
        const colCount = Math.max(1, dataset.columns.length);

        const weights = dataset.columns.map((col, idx) => {
          let maxLen = col.length;
          for (let r = 0; r < Math.min(allExportRows.length, 40); r++) {
            const valLen = pdfSafeText(allExportRows[r]?.[idx] ?? '').length;
            if (valLen > maxLen) maxLen = valLen;
          }
          return Math.min(28, Math.max(7, maxLen));
        });
        const weightSum = weights.reduce((a, b) => a + b, 0) || colCount;
        const colWidths = weights.map((w) => (w / weightSum) * usableWidth);
        const colOffsets: number[] = [];
        let cursorX = margin;
        for (const w of colWidths) {
          colOffsets.push(cursorX);
          cursorX += w;
        }

        doc
          .font('Helvetica-Bold')
          .fontSize(14)
          .fillColor(accentHex)
          .text(pdfSafeText(`${companyName} — ${dataset.title}`), margin, margin);
        doc
          .font('Helvetica')
          .fontSize(8.5)
          .fillColor('#475569')
          .text(
            pdfSafeText(
              `Generated: ${new Date().toISOString()} · By: ${params.generatedBy} · Grouped by: ${dataset.groupBy} · Calls: ${dataset.totalCalls}`
            )
          );
        doc.moveDown(0.75);

        const headerHeight = 18;
        const rowHeight = 14;
        const fontSize = colCount > 9 ? 6.8 : 7.5;
        const bottomLimit = doc.page.height - 42;

        const drawHeaderRow = (yPos: number): number => {
          doc.save();
          doc.rect(margin, yPos, usableWidth, headerHeight).fill('#f1f5f9');
          doc.restore();
          doc.font('Helvetica-Bold').fontSize(fontSize).fillColor('#0f172a');
          dataset.columns.forEach((col, i) => {
            doc.text(pdfSafeText(col), colOffsets[i] + 3, yPos + 5, {
              width: Math.max(20, colWidths[i] - 6),
              height: headerHeight - 4,
              ellipsis: true,
              lineBreak: false,
            });
          });
          doc
            .moveTo(margin, yPos + headerHeight)
            .lineTo(margin + usableWidth, yPos + headerHeight)
            .strokeColor('#cbd5e1')
            .lineWidth(0.6)
            .stroke();
          return yPos + headerHeight + 3;
        };

        let y = drawHeaderRow(doc.y);
        if (dataset.rows.length === 0) {
          doc.font('Helvetica').fontSize(9).fillColor('#64748b').text('No matching call records for the selected filters.', margin, y + 6);
        } else {
          dataset.rows.forEach((row, rowIdx) => {
            if (y + rowHeight > bottomLimit) {
              doc.addPage();
              y = drawHeaderRow(margin);
            }
            if (rowIdx % 2 === 1) {
              doc.save();
              doc.rect(margin, y - 1, usableWidth, rowHeight).fill('#f8fafc');
              doc.restore();
            }
            doc.font('Helvetica').fontSize(fontSize).fillColor('#334155');
            row.slice(0, colCount).forEach((cell, i) => {
              doc.text(pdfSafeText(cell), colOffsets[i] + 3, y + 2, {
                width: Math.max(20, colWidths[i] - 6),
                height: rowHeight - 2,
                ellipsis: true,
                lineBreak: false,
              });
            });
            y += rowHeight;
          });

          if (dataset.footer) {
            if (y + rowHeight + 2 > bottomLimit) {
              doc.addPage();
              y = drawHeaderRow(margin);
            }
            doc
              .moveTo(margin, y)
              .lineTo(margin + usableWidth, y)
              .strokeColor('#94a3b8')
              .lineWidth(0.7)
              .stroke();
            y += 3;
            doc.font('Helvetica-Bold').fontSize(fontSize).fillColor('#0f172a');
            dataset.footer.slice(0, colCount).forEach((cell, i) => {
              doc.text(pdfSafeText(cell), colOffsets[i] + 3, y + 2, {
                width: Math.max(20, colWidths[i] - 6),
                height: rowHeight - 2,
                ellipsis: true,
                lineBreak: false,
              });
            });
          }
        }

        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
          doc.switchToPage(i);
          doc
            .font('Helvetica')
            .fontSize(7.5)
            .fillColor('#64748b')
            .text(
              pdfSafeText(`${companyName} · ${dataset.title} · Page ${i - range.start + 1} of ${range.count}`),
              margin,
              doc.page.height - 26,
              { width: usableWidth, align: 'right', lineBreak: false }
            );
        }

        stream.on('finish', () => resolve());
        stream.on('error', reject);
        doc.on('error', reject);
        doc.end();
      });
    }

    // Atomic non-overwriting publish: linkSync throws EEXIST if fullPath somehow exists
    fs.linkSync(tmpPath, fullPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
  }

  let jobRes: { lastInsertRowid: number | bigint };
  try {
    jobRes = db
      .prepare(
        `INSERT INTO report_jobs (report_type, format, filters_json, status, file_name, row_count, generated_by)
         VALUES (?, ?, ?, 'completed', ?, ?, ?)`
      )
      .run(
        params.reportType,
        params.format,
        JSON.stringify(params.filters),
        fileName,
        dataset.rows.length,
        params.generatedBy
      );
  } catch (err) {
    try {
      fs.rmSync(fullPath, { force: true });
    } catch {
      // Ignore cleanup failure when preserving original DB error
    }
    throw err;
  }

  return {
    jobId: Number(jobRes.lastInsertRowid),
    fileName,
    rowCount: dataset.rows.length,
  };
}
