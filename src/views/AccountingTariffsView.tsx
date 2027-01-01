import {
  Check,
  ExternalLink,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { InteractiveRingDonut, type DonutSliceItem } from '../components/AnalyticsCharts.tsx';
import { CallVolumeTrendsPanel } from '../components/CallVolumeTrendsPanel.tsx';
import { CarrierReconciliationPanel } from '../components/CarrierReconciliationPanel.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { buildBarChartLayout, EChartPanel, escapeHtml, getChartTokens, hexToRgba } from '../components/EChartPanel.tsx';
import { Notice } from '../components/Notice.tsx';
import { useDialogFocus } from '../hooks/useDialogFocus.ts';
import { useUrlState } from '../hooks/useUrlState.ts';
import { apiFetch, formatPhp, getLocalIsoDate, getLocalYearMonth } from '../lib/api.ts';
import { IDD_COUNTRY_PRESETS } from '../lib/iddCountries.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
import type { CallFilterPreset, UiThemeSettings, UserRole } from '../types/smdr.ts';

interface TariffPlan {
  id: number;
  name: string;
  description: string;
  currency: string;
  is_default: number;
  local_calls_free: number;
  tax_percent: number;
}

interface RateVersion {
  id: number;
  tariff_plan_id: number;
  version_name: string;
  effective_from: string;
  is_active: number;
  in_force?: boolean;
  effective_status?: 'in_force' | 'scheduled' | 'historical' | 'superseded';
  note?: string;
  created_by?: string;
  created_at?: string;
}

interface TariffPattern {
  id: number;
  rate_version_id: number;
  rate_name: string;
  call_type: 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD' | 'TOLL_FREE';
  pattern: string;
  priority: number;
  initial_charge_centavos: number;
  initial_interval_sec: number;
  subsequent_charge_centavos: number;
  subsequent_interval_sec: number;
  connection_fee_centavos: number;
  minimum_charge_centavos?: number;
  min_duration_sec: number;
  subscriber_markup_pct: number;
  fixed_fee_centavos?: number;
  rounding_mode: 'ceil' | 'proportional';
  tax_percent: number;
  enabled: number;
}

interface DraftTariffRule {
  draftKey: string;
  rate_name: string;
  call_type: 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD' | 'TOLL_FREE';
  pattern: string;
  priority: number;
  initial_charge_centavos: number;
  initial_interval_sec: number;
  subsequent_charge_centavos: number;
  subsequent_interval_sec: number;
  connection_fee_centavos: number;
  minimum_charge_centavos: number;
  min_duration_sec: number;
  subscriber_markup_pct: number;
  fixed_fee_centavos: number;
  rounding_mode: 'ceil' | 'proportional';
  tax_percent: number;
  enabled: boolean;
}

interface AreaCodeEntry {
  id?: number;
  country?: string;
  country_code: string;
  area_code: string;
  area_name: string;
  region: string;
  subscriber_length: number;
  verified?: number;
  source_reference?: string;
  status: string;
}

interface BillingPeriod {
  id: number;
  period_code: string;
  start_date: string;
  end_date: string;
  status: string;
  locked_at: string | null;
  locked_by: string | null;
}

interface BillingAdjustment {
  id: number;
  billing_period_id?: number;
  period_code: string;
  department_id?: number | null;
  department_name: string | null;
  amount_centavos: number;
  reason: string;
  created_by: string;
  created_at?: string;
}

interface TariffData {
  plans: TariffPlan[];
  versions: RateVersion[];
  patterns: TariffPattern[];
  periods: BillingPeriod[];
  adjustments: BillingAdjustment[];
  areaCodes?: AreaCodeEntry[];
  pbxDefaults?: {
    home_area_code: string;
    trunk_access_code: string;
    digit_input_mode: 'user' | 'smdr';
  };
  ratedCallCounts?: Record<string, number>;
}

interface ChargebackCategoryRow {
  callType: string;
  calls: number;
  durationSec: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
}

interface ChargebackRow {
  departmentId: number;
  departmentName: string;
  division: string;
  costCenterCode: string | null;
  totalCalls: number;
  billableCalls: number;
  durationSec: number;
  totalDurationSec?: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  taxCentavos: number;
  localCentavos: number;
  nddCentavos: number;
  mobileCentavos: number;
  iddCentavos: number;
  adjustmentCentavos: number;
  totalDueCentavos: number;
  categories?: ChargebackCategoryRow[];
}

interface ChargebackResponse {
  period: BillingPeriod | null;
  rows: ChargebackRow[];
  adjustments?: BillingAdjustment[];
  unallocatedAdjustmentCentavos: number;
  totals: {
    totalCalls: number;
    billableCalls: number;
    durationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    adjustmentCentavos: number;
    totalDueCentavos: number;
  } | null;
}

interface MarkupPreviewResponse {
  periodId: number;
  periodCode: string;
  periodStatus: string;
  callType: 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD';
  callCount: number;
  currentMarkupPct: number;
  newMarkupPct: number;
  currentSubtotalCentavos: number;
  currentTaxCentavos: number;
  currentTotalCentavos: number;
  projectedSubtotalCentavos: number;
  projectedTaxCentavos: number;
  projectedTotalCentavos: number;
  deltaSubtotalCentavos: number;
  deltaTotalCentavos: number;
}

interface DepartmentOption {
  id: number;
  name: string;
  division: string;
  cost_center_code?: string | null;
}

type TariffSubTab = 'rates' | 'cls' | 'sim';
type TariffClassType = 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD' | 'TOLL_FREE';

const TARIFF_CLASS_ORDER: TariffClassType[] = ['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE'];

const DEFAULT_DRAFT_TEMPLATES: DraftTariffRule[] = [
  {
    draftKey: 'default-LOCAL',
    rate_name: 'Local Landline (Optional)',
    call_type: 'LOCAL',
    pattern: '*',
    priority: 10,
    initial_charge_centavos: 200,
    initial_interval_sec: 180,
    subsequent_charge_centavos: 100,
    subsequent_interval_sec: 60,
    connection_fee_centavos: 0,
    minimum_charge_centavos: 0,
    min_duration_sec: 0,
    subscriber_markup_pct: 15,
    fixed_fee_centavos: 0,
    rounding_mode: 'ceil',
    tax_percent: 12,
    enabled: true,
  },
  {
    draftKey: 'default-NDD',
    rate_name: 'Domestic Long Distance (NDD)',
    call_type: 'NDD',
    pattern: '^0[2-8]',
    priority: 20,
    initial_charge_centavos: 500,
    initial_interval_sec: 60,
    subsequent_charge_centavos: 500,
    subsequent_interval_sec: 60,
    connection_fee_centavos: 0,
    minimum_charge_centavos: 0,
    min_duration_sec: 0,
    subscriber_markup_pct: 15,
    fixed_fee_centavos: 0,
    rounding_mode: 'ceil',
    tax_percent: 12,
    enabled: true,
  },
  {
    draftKey: 'default-MOBILE',
    rate_name: 'Philippine Mobile Outbound',
    call_type: 'MOBILE',
    pattern: '^09',
    priority: 30,
    initial_charge_centavos: 650,
    initial_interval_sec: 60,
    subsequent_charge_centavos: 650,
    subsequent_interval_sec: 60,
    connection_fee_centavos: 0,
    minimum_charge_centavos: 0,
    min_duration_sec: 0,
    subscriber_markup_pct: 20,
    fixed_fee_centavos: 0,
    rounding_mode: 'ceil',
    tax_percent: 12,
    enabled: true,
  },
  {
    draftKey: 'default-IDD',
    rate_name: 'International IDD Standard',
    call_type: 'IDD',
    pattern: '^00',
    priority: 35,
    initial_charge_centavos: 2000,
    initial_interval_sec: 60,
    subsequent_charge_centavos: 2000,
    subsequent_interval_sec: 60,
    connection_fee_centavos: 0,
    minimum_charge_centavos: 0,
    min_duration_sec: 0,
    subscriber_markup_pct: 20,
    fixed_fee_centavos: 0,
    rounding_mode: 'ceil',
    tax_percent: 12,
    enabled: true,
  },
  {
    draftKey: 'default-TOLL_FREE',
    rate_name: 'Toll-free 1800 Outbound',
    call_type: 'TOLL_FREE',
    pattern: '^1800',
    priority: 15,
    initial_charge_centavos: 0,
    initial_interval_sec: 60,
    subsequent_charge_centavos: 0,
    subsequent_interval_sec: 60,
    connection_fee_centavos: 0,
    minimum_charge_centavos: 0,
    min_duration_sec: 0,
    subscriber_markup_pct: 0,
    fixed_fee_centavos: 0,
    rounding_mode: 'ceil',
    tax_percent: 0,
    enabled: true,
  },
];

const MATRIX_DURATIONS: Array<{ label: string; sec: number }> = [
  { label: '00:30', sec: 30 },
  { label: '01:00', sec: 60 },
  { label: '03:00', sec: 180 },
  { label: '10:00', sec: 600 },
  { label: '30:00', sec: 1800 },
];

function patternToDraft(p: TariffPattern): DraftTariffRule {
  return {
    draftKey: `pat-${p.id}`,
    rate_name: p.rate_name,
    call_type: p.call_type,
    pattern: p.pattern,
    priority: p.priority,
    initial_charge_centavos: p.initial_charge_centavos,
    initial_interval_sec: p.initial_interval_sec,
    subsequent_charge_centavos: p.subsequent_charge_centavos,
    subsequent_interval_sec: p.subsequent_interval_sec,
    connection_fee_centavos: p.connection_fee_centavos ?? 0,
    minimum_charge_centavos: p.minimum_charge_centavos ?? 0,
    min_duration_sec: p.min_duration_sec ?? 0,
    subscriber_markup_pct: p.subscriber_markup_pct ?? 0,
    fixed_fee_centavos: p.fixed_fee_centavos ?? 0,
    rounding_mode: p.rounding_mode,
    tax_percent: p.tax_percent ?? 12,
    enabled: Boolean(p.enabled),
  };
}

function serializeDraftForCompare(rules: DraftTariffRule[]): string {
  return JSON.stringify(
    rules.map((r) => ({
      rate_name: r.rate_name,
      call_type: r.call_type,
      pattern: r.pattern,
      priority: r.priority,
      initial_charge_centavos: r.initial_charge_centavos,
      initial_interval_sec: r.initial_interval_sec,
      subsequent_charge_centavos: r.subsequent_charge_centavos,
      subsequent_interval_sec: r.subsequent_interval_sec,
      connection_fee_centavos: r.connection_fee_centavos,
      minimum_charge_centavos: r.minimum_charge_centavos,
      min_duration_sec: r.min_duration_sec,
      subscriber_markup_pct: r.subscriber_markup_pct,
      fixed_fee_centavos: r.fixed_fee_centavos,
      rounding_mode: r.rounding_mode,
      tax_percent: r.tax_percent,
      enabled: r.enabled,
    }))
  );
}

function roundPercentHalfUpClient(amountCentavos: number, percent: number): number {
  if (!Number.isFinite(amountCentavos) || !Number.isFinite(percent) || amountCentavos === 0 || percent === 0) {
    return 0;
  }
  const scaledPct = Math.round(percent * 1_000_000);
  const absScaled = Math.abs(Math.round(amountCentavos)) * Math.abs(scaledPct);
  const den = 100 * 1_000_000;
  const rounded = Math.floor((2 * absScaled + den) / (2 * den));
  const sign = (amountCentavos < 0 ? -1 : 1) * (percent < 0 ? -1 : 1);
  return sign * rounded;
}

function computeDraftRuleSample(rule: DraftTariffRule, durationSec: number, localFree: boolean) {
  if ((localFree && rule.call_type === 'LOCAL') || rule.call_type === 'TOLL_FREE') {
    return {
      baseCostCentavos: 0,
      markupTotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxCentavos: 0,
      totalCentavos: 0,
    };
  }
  if (durationSec <= 0 || (rule.min_duration_sec > 0 && durationSec < rule.min_duration_sec)) {
    return {
      baseCostCentavos: 0,
      markupTotalCentavos: 0,
      subscriberChargeCentavos: 0,
      taxCentavos: 0,
      totalCentavos: 0,
    };
  }
  const initInt = Math.max(1, rule.initial_interval_sec || 60);
  const nextInt = Math.max(1, rule.subsequent_interval_sec || 60);
  const rem = Math.max(0, durationSec - initInt);
  let subCost = 0;
  if (rem > 0) {
    if (rule.rounding_mode === 'ceil') {
      subCost = Math.ceil(rem / nextInt) * rule.subsequent_charge_centavos;
    } else {
      subCost = Math.round((rem * rule.subsequent_charge_centavos) / nextInt);
    }
  }
  let baseCost = rule.connection_fee_centavos + rule.initial_charge_centavos + subCost;
  if (rule.minimum_charge_centavos > 0 && baseCost < rule.minimum_charge_centavos) {
    baseCost = rule.minimum_charge_centavos;
  }
  const markupPctCentavos = roundPercentHalfUpClient(baseCost, rule.subscriber_markup_pct);
  const markupOnly = markupPctCentavos + rule.fixed_fee_centavos;
  const subscriberCharge = baseCost + markupOnly;
  const taxCentavos = roundPercentHalfUpClient(subscriberCharge, rule.tax_percent);
  return {
    baseCostCentavos: baseCost,
    markupTotalCentavos: markupOnly,
    subscriberChargeCentavos: subscriberCharge,
    taxCentavos,
    totalCentavos: subscriberCharge + taxCentavos,
  };
}

function computePerMinuteCostCentavos(rule: DraftTariffRule, localFree: boolean): number {
  if ((localFree && rule.call_type === 'LOCAL') || rule.call_type === 'TOLL_FREE') return 0;
  const intSec = Math.max(1, rule.subsequent_interval_sec || 60);
  if (rule.subsequent_charge_centavos > 0) {
    return Math.round((rule.subsequent_charge_centavos * 60) / intSec);
  }
  const initSec = Math.max(1, rule.initial_interval_sec || 60);
  return Math.round((rule.initial_charge_centavos * 60) / initSec);
}

function formatDurationCompact(sec: number) {
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
  return `${mins}m ${String(s).padStart(2, '0')}s`;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatPeriodLabel(periodCode: string): string {
  const [y, m] = periodCode.split('-');
  const idx = Number(m) - 1;
  if (Number.isFinite(idx) && idx >= 0 && idx < 12 && y) {
    return `${MONTH_NAMES[idx]} ${y}`;
  }
  return periodCode;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return '—';
  const trimmed = iso.trim();
  if (!trimmed) return '—';
  let normalized: string;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    normalized = `${trimmed}T00:00:00Z`;
  } else if (/(Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    normalized = trimmed.includes(' ') ? trimmed.replace(' ', 'T') : trimmed;
  } else {
    normalized = `${trimmed.replace(' ', 'T')}Z`;
  }
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return trimmed.slice(0, 10);
  return `${d.getUTCDate()} ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function formatSignedPhp(centavos: number): string {
  if (centavos < 0) return `-${formatPhp(Math.abs(centavos))}`;
  return formatPhp(centavos);
}

const CALL_TYPE_LABELS: Record<string, string> = {
  LOCAL: 'Local',
  NDD: 'NDD',
  MOBILE: 'Mobile',
  IDD: 'IDD',
  TOLL_FREE: 'Toll-free',
};

function CentavosInput({
  centavos,
  disabled,
  onChangeCentavos,
  className,
}: {
  centavos: number;
  disabled?: boolean;
  onChangeCentavos: (next: number) => void;
  className?: string;
}) {
  const [text, setText] = useState(() => (centavos / 100).toFixed(2));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText((centavos / 100).toFixed(2));
    }
  }, [centavos, focused]);

  return (
    <input
      type="number"
      min={0}
      step="0.01"
      disabled={disabled}
      value={text}
      onFocus={() => setFocused(true)}
      onBlur={() => {
        setFocused(false);
        const parsed = parseFloat(text);
        const clamped = Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 100) : 0;
        onChangeCentavos(clamped);
        setText((clamped / 100).toFixed(2));
      }}
      onChange={(e) => {
        const nextText = e.target.value;
        setText(nextText);
        if (nextText === '' || nextText === '.') return;
        const parsed = parseFloat(nextText);
        if (Number.isFinite(parsed) && parsed >= 0) {
          onChangeCentavos(Math.round(parsed * 100));
        }
      }}
      className={className}
    />
  );
}

export interface AccountingTariffsViewProps {
  mode: 'accounting' | 'tariffs';
  darkMode?: boolean;
  accentHue?: UiThemeSettings['accentHue'];
  userRole?: UserRole;
  userDepartmentId?: number | null;
  simulatorPreset?: {
    dialedNumber?: string;
    durationSec?: number;
    tariffPlanId?: number;
    direction?: string;
  } | null;
  onClearSimulatorPreset?: () => void;
  onOpenSimulator?: (preset: {
    dialedNumber?: string;
    durationSec?: number;
    tariffPlanId?: number;
    direction?: string;
  }) => void;
  onNavigateCalls?: (preset: CallFilterPreset) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

export function AccountingTariffsView({
  mode,
  darkMode = false,
  accentHue = 'teal',
  userRole,
  userDepartmentId = null,
  simulatorPreset,
  onClearSimulatorPreset,
  onOpenSimulator: _onOpenSimulator,
  onNavigateCalls,
  onDirtyChange,
}: AccountingTariffsViewProps) {
  const canManageTariffs = !userRole || userRole === 'Super Administrator' || userRole === 'Billing Administrator';
  const canManageAreas = canManageTariffs || userRole === 'System Administrator';
  const canRerate = canManageTariffs || userRole === 'System Administrator';
  const [data, setData] = useState<TariffData | null>(null);
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Tariffs page sub-tabs ("Rates and markup" | "Dialing classifier" | "Costing simulator")
  const [tariffTab, setTariffTab] = useUrlState<TariffSubTab>('tab', 'rates', ['rates', 'cls', 'sim']);
  const [baseVersionId, setBaseVersionId] = useState<number | null>(null);
  const [draftPatterns, setDraftPatterns] = useState<DraftTariffRule[]>([]);
  const [selectedDraftKey, setSelectedDraftKey] = useState<string>('');
  const [versionEffectiveFrom, setVersionEffectiveFrom] = useState(() => getLocalIsoDate());
  const [versionNote, setVersionNote] = useState('');
  const [savingVersion, setSavingVersion] = useState(false);
  const [showSaveTariffModal, setShowSaveTariffModal] = useState(false);
  const [confirmDeletePlan, setConfirmDeletePlan] = useState<TariffPlan | null>(null);
  const [confirmRerateOpen, setConfirmRerateOpen] = useState(false);
  const [rerating, setRerating] = useState(false);
  const [deletingPlan, setDeletingPlan] = useState(false);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<(() => void) | null>(null);
  const saveTariffDialogRef = useRef<HTMLFormElement | null>(null);

  useDialogFocus({
    open: showSaveTariffModal,
    containerRef: saveTariffDialogRef,
    onClose: () => setShowSaveTariffModal(false),
    disableEscape: savingVersion,
  });
  const [tarImpact, setTarImpact] = useState<{
    closedPeriod: boolean;
    lockedUntil: string | null;
    changedCalls: number;
    deltaSubtotalCentavos: number;
    deltaTotalCentavos: number;
  } | null>(null);
  const [tarImpactLoading, setTarImpactLoading] = useState(false);

  // Dialing classifier tab state
  const [clsHomeArea, setClsHomeArea] = useState('');
  const [clsInputMode, setClsInputMode] = useState<'user' | 'smdr'>('user');
  const [clsDialedNumber, setClsDialedNumber] = useState('90321234567');
  const [clsResult, setClsResult] = useState<{
    destinationType: string;
    normalizedDigits: string;
    matchedAreaCode: string | null;
    matchedAreaName: string | null;
    reason: string;
  } | null>(null);
  const [areaSearch, setAreaSearch] = useState('');
  const [newAreaCode, setNewAreaCode] = useState('');
  const [addingAreaCode, setAddingAreaCode] = useState(false);
  const [newAreaName, setNewAreaName] = useState('');
  const [newAreaDigits, setNewAreaDigits] = useState('7');

  // Accounting period, chargeback, statement, adjustments & markup preview state
  const [accountingTab, setAccountingTab] = useUrlState<'periods' | 'trends' | 'reconciliation'>('view', 'periods', ['periods', 'trends', 'reconciliation']);
  const [selectedPeriodId, setSelectedPeriodId] = useState<number | null>(null);
  const [confirmLockId, setConfirmLockId] = useState<number | null>(null);
  const [showOpenMonthForm, setShowOpenMonthForm] = useState(false);
  const [chargeback, setChargeback] = useState<ChargebackResponse | null>(null);
  const [statementDeptId, setStatementDeptId] = useState<number | null>(null);

  // Markup change preview state (for Call Accounting page)
  const [markupCallType, setMarkupCallType] = useState<'LOCAL' | 'NDD' | 'MOBILE' | 'IDD'>('MOBILE');
  const [markupPct, setMarkupPct] = useState('20');
  const [markupPreview, setMarkupPreview] = useState<MarkupPreviewResponse | null>(null);
  const [applyingMarkup, setApplyingMarkup] = useState(false);

  // Costing simulator sub-tab state
  const [simRuleKey, setSimRuleKey] = useState('');
  const [simDuration, setSimDuration] = useState(135);
  const [simConnFee, setSimConnFee] = useState('0.00');
  const [simMinCharge, setSimMinCharge] = useState('0.00');
  const [simInitCharge, setSimInitCharge] = useState('6.50');
  const [simInitInt, setSimInitInt] = useState('60');
  const [simNextCharge, setSimNextCharge] = useState('6.50');
  const [simNextInt, setSimNextInt] = useState('60');
  const [simMarkup, setSimMarkup] = useState('20');
  const [simFixedFee, setSimFixedFee] = useState('0.00');
  const [simRounding, setSimRounding] = useState<'ceil' | 'proportional'>('ceil');
  const [simVat, setSimVat] = useState(true);
  const [simResult, setSimResult] = useState<{
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    subsequentUnitsDisplay: string;
    subsequentCostCentavos: number;
    traceSteps?: Array<[string, string]>;
  } | null>(null);

  // New Tariff Plan form state
  const [showNewPlanForm, setShowNewPlanForm] = useState(false);
  const [planName, setPlanName] = useState('');
  const [planDesc, setPlanDesc] = useState('');
  const [planTax, setPlanTax] = useState('12');
  const [planLocalFree, setPlanLocalFree] = useState(true);
  const [planDefault, setPlanDefault] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);
  const [updatingPlanId, setUpdatingPlanId] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const loadDataSeqRef = useRef(0);
  const chargebackSeqRef = useRef(0);

  // Billing adjustments & periods form state
  const [newPeriodCode, setNewPeriodCode] = useState(() => getLocalYearMonth());
  const [creatingPeriod, setCreatingPeriod] = useState(false);
  const [lockingPeriod, setLockingPeriod] = useState(false);
  const [savingAdjustment, setSavingAdjustment] = useState(false);
  const [adjDeptId, setAdjDeptId] = useState('');
  const [adjAmountPhp, setAdjAmountPhp] = useState('');
  const [adjReason, setAdjReason] = useState('');

  // Add IDD country profile state
  const [showAddIddForm, setShowAddIddForm] = useState(false);
  const [iddPresetIdx, setIddPresetIdx] = useState('0');
  const [newIddName, setNewIddName] = useState(IDD_COUNTRY_PRESETS[0].rateName);
  const [newIddPattern, setNewIddPattern] = useState(IDD_COUNTRY_PRESETS[0].pattern);
  const [newIddPriority, setNewIddPriority] = useState(String(IDD_COUNTRY_PRESETS[0].priority));
  const [newIddChargeCentavos, setNewIddChargeCentavos] = useState(IDD_COUNTRY_PRESETS[0].chargeCentavos);
  const [newIddMarkupPct, setNewIddMarkupPct] = useState('20');

  function handleSelectIddPreset(idxStr: string) {
    setIddPresetIdx(idxStr);
    const preset = IDD_COUNTRY_PRESETS[Number(idxStr)];
    if (!preset) return;
    setNewIddName(preset.rateName);
    setNewIddPattern(preset.pattern);
    setNewIddPriority(String(preset.priority));
    setNewIddChargeCentavos(preset.chargeCentavos);
  }

  function handleAddIddProfile(e: FormEvent) {
    e.preventDefault();
    setErrorMsg('');
    const cleanName = newIddName.trim();
    const cleanPattern = newIddPattern.trim();
    if (!cleanName) {
      setErrorMsg('Enter a profile name (for example: IDD Japan).');
      return;
    }
    if (!cleanPattern) {
      setErrorMsg('Enter a dialing prefix or regex pattern (for example: ^0081).');
      return;
    }
    if (cleanPattern.length > 60) {
      setErrorMsg('Digit pattern must be 1 to 60 characters.');
      return;
    }
    if (
      cleanPattern !== '*' &&
      (/(\+|\*|\{\d+,?\d*\})\s*\)*\s*(\+|\*|\?|\{\d+,?\d*\})/.test(cleanPattern) ||
        /\([^)]*(\+|\*)[^)]*\)\s*(\+|\*|\{)/.test(cleanPattern))
    ) {
      setErrorMsg('Digit pattern contains unsafe nested quantifiers.');
      return;
    }
    try {
      new RegExp(cleanPattern);
    } catch {
      setErrorMsg(`Invalid regex pattern "${cleanPattern}".`);
      return;
    }
    if (draftPatterns.length >= 100) {
      setErrorMsg('A tariff version supports at most 100 dialing rules. Remove an unused rule before adding another.');
      return;
    }
    if (draftPatterns.some((p) => p.call_type === 'IDD' && p.pattern.trim() === cleanPattern)) {
      setErrorMsg(`An IDD profile with pattern "${cleanPattern}" already exists in this draft.`);
      return;
    }
    const baseTax = data?.plans.find((p) => p.id === selectedPlanId)?.tax_percent ?? 12;
    const priorityNum = Math.max(1, Math.min(999, Math.round(Number(newIddPriority) || 42)));
    const markupNum = Math.max(0, Math.min(300, parseFloat(newIddMarkupPct) || 0));
    const newKey = `custom-idd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const nextRule: DraftTariffRule = {
      draftKey: newKey,
      rate_name: cleanName,
      call_type: 'IDD',
      pattern: cleanPattern,
      priority: priorityNum,
      initial_charge_centavos: Math.max(0, newIddChargeCentavos),
      initial_interval_sec: 60,
      subsequent_charge_centavos: Math.max(0, newIddChargeCentavos),
      subsequent_interval_sec: 60,
      connection_fee_centavos: 0,
      minimum_charge_centavos: 0,
      min_duration_sec: 0,
      subscriber_markup_pct: markupNum,
      fixed_fee_centavos: 0,
      rounding_mode: 'ceil',
      tax_percent: baseTax,
      enabled: true,
    };
    setDraftPatterns((prev) => [...prev, nextRule]);
    setSelectedDraftKey(newKey);
    setShowAddIddForm(false);
    setNotice(`Added "${cleanName}" (${cleanPattern}) to the draft. Save as a new version to apply.`);
  }

  function handleRemoveIddProfile(draftKey: string) {
    const iddRules = draftPatterns.filter((p) => p.call_type === 'IDD');
    if (iddRules.length <= 1) {
      setErrorMsg('Keep at least one IDD template profile in the tariff plan.');
      return;
    }
    const next = draftPatterns.filter((p) => p.draftKey !== draftKey);
    setDraftPatterns(next);
    if (selectedDraftKey === draftKey) {
      setSelectedDraftKey(next.find((p) => p.call_type === 'IDD')?.draftKey ?? next[0]?.draftKey ?? '');
    }
    setNotice('Removed IDD profile from draft. Save as a new version to persist.');
  }

  function applyDraftRuleToSimulator(rule: DraftTariffRule) {
    setSimRuleKey(rule.draftKey);
    setSimConnFee((rule.connection_fee_centavos / 100).toFixed(2));
    setSimMinCharge((rule.minimum_charge_centavos / 100).toFixed(2));
    setSimInitCharge((rule.initial_charge_centavos / 100).toFixed(2));
    setSimInitInt(String(rule.initial_interval_sec));
    setSimNextCharge((rule.subsequent_charge_centavos / 100).toFixed(2));
    setSimNextInt(String(rule.subsequent_interval_sec));
    setSimMarkup(String(rule.subscriber_markup_pct));
    setSimFixedFee((rule.fixed_fee_centavos / 100).toFixed(2));
    setSimRounding(rule.rounding_mode);
    setSimVat(rule.tax_percent > 0);
  }

  function hydrateDraftFromVersion(res: TariffData, planId: number | null, versionId?: number) {
    const targetPlan = res.plans.find((p) => p.id === planId) ?? res.plans[0];
    if (!targetPlan) return;
    const planVersions = res.versions.filter((v) => v.tariff_plan_id === targetPlan.id);
    const chosenVer =
      (versionId ? planVersions.find((v) => v.id === versionId) : undefined) ??
      planVersions.find((v) => v.in_force) ??
      planVersions.find((v) => v.is_active) ??
      planVersions[0];
    if (!chosenVer) {
      setBaseVersionId(null);
      setDraftPatterns([]);
      setSelectedDraftKey('');
      return;
    }
    const pats = res.patterns.filter((p) => p.rate_version_id === chosenVer.id).map(patternToDraft);
    setBaseVersionId(chosenVer.id);
    setDraftPatterns(pats);
    setSelectedDraftKey((prev) => (pats.some((p) => p.draftKey === prev) ? prev : pats[0]?.draftKey ?? ''));
  }

  function findActiveMarkupForCallType(res: TariffData, callType: 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD'): number {
    const defaultPlan = res.plans.find((p) => p.is_default) ?? res.plans[0];
    const rv = defaultPlan
      ? res.versions.find((v) => v.tariff_plan_id === defaultPlan.id && v.in_force) ??
        res.versions.find((v) => v.tariff_plan_id === defaultPlan.id && v.is_active) ??
        res.versions.find((v) => v.tariff_plan_id === defaultPlan.id)
      : res.versions.find((v) => v.in_force) ?? res.versions.find((v) => v.is_active);
    const candidates = res.patterns.filter(
      (p) => p.call_type === callType && p.enabled && (!rv || p.rate_version_id === rv.id)
    );
    const match = candidates[0] ?? res.patterns.find((p) => p.call_type === callType);
    return match ? match.subscriber_markup_pct : 15;
  }

  async function loadChargeback(periodId: number | null, signal?: { cancelled: boolean }) {
    const seq = ++chargebackSeqRef.current;
    try {
      const q = periodId ? `?periodId=${periodId}` : '';
      const res = await apiFetch<ChargebackResponse>(`/api/v1/accounting/chargeback${q}`);
      if (!mountedRef.current || signal?.cancelled || seq !== chargebackSeqRef.current) return;
      setChargeback(res);
    } catch {
      // Leave chargeback silent if transient
    }
  }

  async function loadData(preferredPlanId?: number | null) {
    const seq = ++loadDataSeqRef.current;
    try {
      const [res, orgRes] = await Promise.all([
        apiFetch<TariffData>('/api/v1/tariffs'),
        apiFetch<{ departments: DepartmentOption[] }>('/api/v1/organization').catch(() => ({ departments: [] })),
      ]);
      if (!mountedRef.current || seq !== loadDataSeqRef.current) return;
      setData(res);
      setErrorMsg('');
      setDepartments(orgRes.departments ?? []);
      const resolvedPlanId =
        (preferredPlanId && res.plans.some((p) => p.id === preferredPlanId) ? preferredPlanId : null) ??
        (selectedPlanId && res.plans.some((p) => p.id === selectedPlanId) ? selectedPlanId : null) ??
        res.plans.find((p) => p.is_default)?.id ??
        res.plans[0]?.id ??
        null;
      setSelectedPlanId(resolvedPlanId);
      hydrateDraftFromVersion(res, resolvedPlanId);

      setClsHomeArea((prev) => prev || res.pbxDefaults?.home_area_code || '02');

      const defaultPeriod = res.periods.find((p) => p.status === 'open') ?? res.periods[0] ?? null;
      setSelectedPeriodId((prev) => {
        if (prev && res.periods.some((p) => p.id === prev)) return prev;
        return defaultPeriod?.id ?? null;
      });
    } catch (err) {
      if (!mountedRef.current || seq !== loadDataSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load tariff and billing configuration');
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    void loadData();
    return () => {
      mountedRef.current = false;
      loadDataSeqRef.current += 1;
      chargebackSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (mode !== 'accounting' || !data) return;
    const signal = { cancelled: false };
    loadChargeback(selectedPeriodId, signal);
    return () => {
      signal.cancelled = true;
    };
  }, [mode, selectedPeriodId, data]);

  // Sync default markup percentage when data loads or call type changes
  useEffect(() => {
    if (!data) return;
    setMarkupPct(String(findActiveMarkupForCallType(data, markupCallType)));
  }, [data, markupCallType]);

  // Live backend preview for Markup Change Preview (Call Accounting)
  useEffect(() => {
    if (mode !== 'accounting' || !data) return;
    const pctNum = Number(markupPct);
    if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 300) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      apiFetch<MarkupPreviewResponse>('/api/v1/accounting/markup-preview', {
        method: 'POST',
        body: JSON.stringify({
          periodId: selectedPeriodId ?? undefined,
          callType: markupCallType,
          newMarkupPct: pctNum,
        }),
      })
        .then((res) => {
          if (!cancelled) setMarkupPreview(res);
        })
        .catch(() => {
          if (!cancelled) setMarkupPreview(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, data, selectedPeriodId, markupCallType, markupPct]);

  // Live tariff version impact preview (skip for read-only roles to avoid 403)
  useEffect(() => {
    if (!canManageTariffs || mode !== 'tariffs' || tariffTab !== 'rates' || !selectedPlanId || draftPatterns.length === 0) {
      setTarImpact(null);
      setTarImpactLoading(false);
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(versionEffectiveFrom.trim())) {
      setTarImpact(null);
      setTarImpactLoading(false);
      return;
    }
    let cancelled = false;
    setTarImpact(null);
    setTarImpactLoading(true);
    const timer = setTimeout(() => {
      apiFetch<{
        closedPeriod: boolean;
        lockedUntil: string | null;
        changedCalls: number;
        deltaSubtotalCentavos: number;
        deltaTotalCentavos: number;
      }>('/api/v1/tariffs/impact-preview', {
        method: 'POST',
        body: JSON.stringify({
          tariffPlanId: selectedPlanId,
          effectiveFrom: versionEffectiveFrom.trim(),
          patterns: draftPatterns.map((p) => ({
            rateName: p.rate_name,
            callType: p.call_type,
            pattern: p.pattern,
            priority: p.priority,
            initialChargeCentavos: p.initial_charge_centavos,
            initialIntervalSec: p.initial_interval_sec,
            subsequentChargeCentavos: p.subsequent_charge_centavos,
            subsequentIntervalSec: p.subsequent_interval_sec,
            connectionFeeCentavos: p.connection_fee_centavos,
            minimumChargeCentavos: p.minimum_charge_centavos,
            minDurationSec: p.min_duration_sec,
            subscriberMarkupPct: p.subscriber_markup_pct,
            fixedFeeCentavos: p.fixed_fee_centavos,
            roundingMode: p.rounding_mode,
            taxPercent: p.tax_percent,
            enabled: p.enabled,
          })),
        }),
      })
        .then((res) => {
          if (!cancelled) setTarImpact(res);
        })
        .catch(() => {
          if (!cancelled) setTarImpact(null);
        })
        .finally(() => {
          if (!cancelled) setTarImpactLoading(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canManageTariffs, mode, tariffTab, selectedPlanId, versionEffectiveFrom, draftPatterns]);

  // Live dialing classifier evaluation & batch test suite on Dialing Classifier tab
  useEffect(() => {
    if (mode !== 'tariffs' || tariffTab !== 'cls') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      apiFetch<{
        destinationType: string;
        normalizedDigits: string;
        matchedAreaCode: string | null;
        matchedAreaName: string | null;
        reason: string;
      }>('/api/v1/classification/test', {
        method: 'POST',
        body: JSON.stringify({
          homeAreaCode: clsHomeArea || '02',
          trunkAccessCode: data?.pbxDefaults?.trunk_access_code || '9',
          digitInputMode: clsInputMode,
          dialedNumber: clsDialedNumber,
        }),
      })
        .then((res) => {
          if (!cancelled) setClsResult(res);
        })
        .catch(() => {
          if (!cancelled) setClsResult(null);
        });
    }, 100);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, tariffTab, clsHomeArea, clsInputMode, clsDialedNumber, data?.pbxDefaults?.trunk_access_code]);

  // Hydrate costing simulator if preset is provided
  useEffect(() => {
    if (!simulatorPreset || !data) return;
    if (typeof simulatorPreset.durationSec === 'number') {
      setSimDuration(simulatorPreset.durationSec);
    }
    if (simulatorPreset.tariffPlanId) {
      setSelectedPlanId(simulatorPreset.tariffPlanId);
      const rv =
        data.versions.find((v) => v.tariff_plan_id === simulatorPreset.tariffPlanId && v.in_force) ??
        data.versions.find((v) => v.tariff_plan_id === simulatorPreset.tariffPlanId && v.is_active);
      const candidates = rv ? data.patterns.filter((p) => p.rate_version_id === rv.id && p.enabled) : [];
      const chosen = candidates[0];
      if (chosen) {
        applyDraftRuleToSimulator(patternToDraft(chosen));
      }
    }
    setTariffTab('sim');
    onClearSimulatorPreset?.();
  }, [simulatorPreset, data]);

  const activePlanTaxPercent =
    data?.plans.find((p) => p.id === selectedPlanId)?.tax_percent ?? data?.plans[0]?.tax_percent ?? 12;

  // Live costing simulator preview on Costing Simulator tab
  useEffect(() => {
    if (mode !== 'tariffs' || tariffTab !== 'sim') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      apiFetch<{
        baseCostCentavos: number;
        subscriberChargeCentavos: number;
        taxCentavos: number;
        subsequentUnitsDisplay: string;
        subsequentCostCentavos: number;
        traceSteps?: Array<[string, string]>;
      }>('/api/v1/rating/preview', {
        method: 'POST',
        body: JSON.stringify({
          durationSec: simDuration,
          connectionFeePhp: Number(simConnFee) || 0,
          minimumChargePhp: Number(simMinCharge) || 0,
          initialChargePhp: Number(simInitCharge) || 0,
          initialIntervalSec: Math.max(1, Number(simInitInt) || 60),
          subsequentChargePhp: Number(simNextCharge) || 0,
          subsequentIntervalSec: Math.max(1, Number(simNextInt) || 60),
          subscriberMarkupPct: Number(simMarkup) || 0,
          fixedFeePhp: Number(simFixedFee) || 0,
          roundingMode: simRounding,
          taxPercent: simVat ? activePlanTaxPercent : 0,
        }),
      })
        .then((res) => {
          if (!cancelled) setSimResult(res);
        })
        .catch(() => {
          if (!cancelled) setSimResult(null);
        });
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    mode,
    tariffTab,
    simDuration,
    simConnFee,
    simMinCharge,
    simInitCharge,
    simInitInt,
    simNextCharge,
    simNextInt,
    simMarkup,
    simFixedFee,
    simRounding,
    simVat,
    activePlanTaxPercent,
  ]);

  async function handleRerate(onlyUnrated: boolean) {
    if (rerating || savingVersion) return;
    setNotice('');
    setErrorMsg('');
    setRerating(true);
    try {
      const res = await apiFetch<{ rerated: number }>('/api/v1/rating/rerate', {
        method: 'POST',
        body: JSON.stringify({ scope: onlyUnrated ? 'unrated' : 'all_open' }),
      });
      if (!mountedRef.current) return;
      setNotice(`Controlled re-rating completed: ${res.rerated} open-period call(s) evaluated under active Tariff Plans.`);
      setConfirmRerateOpen(false);
      await loadData();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Re-rating failed');
    } finally {
      if (mountedRef.current) setRerating(false);
    }
  }

  async function handleCreatePeriod(e: FormEvent) {
    e.preventDefault();
    if (creatingPeriod) return;
    setNotice('');
    setErrorMsg('');
    setCreatingPeriod(true);
    try {
      const res = await apiFetch<{ id: number; periodCode: string }>('/api/v1/accounting/periods', {
        method: 'POST',
        body: JSON.stringify({ periodCode: newPeriodCode.trim() }),
      });
      if (!mountedRef.current) return;
      setSelectedPeriodId(res.id);
      setShowOpenMonthForm(false);
      setNotice(`Opened new monthly billing period ${formatPeriodLabel(res.periodCode)}.`);
      await loadData();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to open billing period');
    } finally {
      if (mountedRef.current) setCreatingPeriod(false);
    }
  }

  async function handleLockPeriod(periodId: number) {
    if (lockingPeriod || savingAdjustment || applyingMarkup) return;
    setNotice('');
    setErrorMsg('');
    setLockingPeriod(true);
    try {
      await apiFetch(`/api/v1/accounting/periods/${periodId}/lock`, { method: 'POST' });
      if (!mountedRef.current) return;
      setConfirmLockId(null);
      setNotice('Billing period locked. Historical rates and finalized charges are now read-only.');
      await loadData();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to lock billing period');
    } finally {
      if (mountedRef.current) setLockingPeriod(false);
    }
  }

  async function handleCreateAdjustment(e: FormEvent) {
    e.preventDefault();
    if (!currentPeriod || currentPeriod.status === 'locked' || savingAdjustment || lockingPeriod) return;
    setNotice('');
    setErrorMsg('');
    const amtNum = Number(adjAmountPhp);
    if (!Number.isFinite(amtNum) || amtNum === 0) {
      setErrorMsg('Enter a valid non-zero adjustment amount in PHP.');
      return;
    }
    setSavingAdjustment(true);
    try {
      await apiFetch('/api/v1/accounting/adjustments', {
        method: 'POST',
        body: JSON.stringify({
          billingPeriodId: currentPeriod.id,
          departmentId: adjDeptId ? Number(adjDeptId) : null,
          amountPhp: amtNum,
          reason: adjReason,
        }),
      });
      if (!mountedRef.current) return;
      setAdjAmountPhp('');
      setAdjReason('');
      setNotice('Billing adjustment added to period.');
      await loadData();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add adjustment');
    } finally {
      if (mountedRef.current) setSavingAdjustment(false);
    }
  }

  async function handleApplyMarkup() {
    if (!currentPeriod || currentPeriod.status === 'locked' || applyingMarkup || lockingPeriod) return;
    if (markupPct.trim() === '') {
      setErrorMsg('Markup percentage must be between 0 and 300.');
      return;
    }
    const pctNum = Number(markupPct);
    if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 300) {
      setErrorMsg('Markup percentage must be between 0 and 300.');
      return;
    }
    setNotice('');
    setErrorMsg('');
    setApplyingMarkup(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        callType: string;
        newMarkupPct: number;
        patternsUpdated: number;
        rerated: number;
      }>('/api/v1/accounting/apply-markup', {
        method: 'POST',
        body: JSON.stringify({
          periodId: currentPeriod.id,
          callType: markupCallType,
          newMarkupPct: pctNum,
        }),
      });
      if (!mountedRef.current) return;
      setNotice(
        `Applied ${res.newMarkupPct}% markup to ${CALL_TYPE_LABELS[res.callType] || res.callType}: updated ${res.patternsUpdated} tariff rule(s) and re-rated ${res.rerated} open-period call(s).`
      );
      await loadData();
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to apply markup');
    } finally {
      if (mountedRef.current) setApplyingMarkup(false);
    }
  }

  async function handleCreatePlan(e: FormEvent) {
    e.preventDefault();
    if (savingPlan) return;
    setNotice('');
    setErrorMsg('');
    setSavingPlan(true);
    try {
      const res = await apiFetch<{ id: number }>('/api/v1/tariffs/plans', {
        method: 'POST',
        body: JSON.stringify({
          name: planName,
          description: planDesc,
          taxPercent: planTax.trim() === '' || !Number.isFinite(Number(planTax)) ? 12 : Number(planTax),
          localCallsFree: planLocalFree,
          isDefault: planDefault,
          seedDefaultRules: true,
        }),
      });
      if (!mountedRef.current) return;
      setPlanName('');
      setPlanDesc('');
      setPlanTax('12');
      setPlanLocalFree(true);
      setPlanDefault(false);
      setShowNewPlanForm(false);
      setNotice('New carrier-neutral Tariff Plan created with starter NDD, Mobile, IDD, and Local rules.');
      await loadData(res.id);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create tariff plan');
    } finally {
      if (mountedRef.current) setSavingPlan(false);
    }
  }

  async function handleTogglePlanLocalFree(plan: TariffPlan, nextFree: boolean) {
    if (updatingPlanId !== null || deletingPlan) return;
    setNotice('');
    setErrorMsg('');
    setUpdatingPlanId(plan.id);
    try {
      await apiFetch(`/api/v1/tariffs/plans/${plan.id}`, {
        method: 'PUT',
        body: JSON.stringify({ localCallsFree: nextFree }),
      });
      if (!mountedRef.current) return;
      setNotice(
        nextFree
          ? `"${plan.name}" now includes Local calls free (₱0.00).`
          : `"${plan.name}" now bills Local calls using active Local tariff rules.`
      );
      await loadData(plan.id);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update local billing policy');
    } finally {
      if (mountedRef.current) setUpdatingPlanId(null);
    }
  }

  async function handleSetDefaultPlan(planId: number) {
    if (updatingPlanId !== null || deletingPlan) return;
    setNotice('');
    setErrorMsg('');
    setUpdatingPlanId(planId);
    try {
      await apiFetch(`/api/v1/tariffs/plans/${planId}`, {
        method: 'PUT',
        body: JSON.stringify({ isDefault: true }),
      });
      if (!mountedRef.current) return;
      setNotice('Default enterprise Tariff Plan updated.');
      await loadData(planId);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update default tariff plan');
    } finally {
      if (mountedRef.current) setUpdatingPlanId(null);
    }
  }

  async function handleDeletePlan(plan: TariffPlan) {
    if (deletingPlan || updatingPlanId !== null) return;
    setNotice('');
    setErrorMsg('');
    setDeletingPlan(true);
    try {
      await apiFetch(`/api/v1/tariffs/plans/${plan.id}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setNotice(`Deleted Tariff Plan "${plan.name}".`);
      setConfirmDeletePlan(null);
      await loadData(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to delete plan');
    } finally {
      if (mountedRef.current) setDeletingPlan(false);
    }
  }

  async function handleSaveNewVersion(): Promise<boolean> {
    if (savingVersion || rerating || !selectedPlan || draftPatterns.length === 0) return false;
    setNotice('');
    setErrorMsg('');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(versionEffectiveFrom.trim())) {
      setErrorMsg('Enter the effective date as YYYY-MM-DD.');
      return false;
    }
    setSavingVersion(true);
    try {
      const res = await apiFetch<{ ok: boolean; versionId: number; versionName: string; replaced: boolean; rerated: number }>(
        '/api/v1/tariffs/versions',
        {
          method: 'POST',
          body: JSON.stringify({
            tariffPlanId: selectedPlan.id,
            effectiveFrom: versionEffectiveFrom.trim(),
            note: versionNote.trim(),
            patterns: draftPatterns.map((p) => ({
              rateName: p.rate_name,
              callType: p.call_type,
              pattern: p.pattern,
              priority: p.priority,
              initialChargeCentavos: p.initial_charge_centavos,
              initialIntervalSec: p.initial_interval_sec,
              subsequentChargeCentavos: p.subsequent_charge_centavos,
              subsequentIntervalSec: p.subsequent_interval_sec,
              connectionFeeCentavos: p.connection_fee_centavos,
              minimumChargeCentavos: p.minimum_charge_centavos,
              minDurationSec: p.min_duration_sec,
              subscriberMarkupPct: p.subscriber_markup_pct,
              fixedFeeCentavos: p.fixed_fee_centavos,
              roundingMode: p.rounding_mode,
              taxPercent: p.tax_percent,
              enabled: p.enabled,
            })),
          }),
        }
      );
      if (!mountedRef.current) return false;
      setVersionNote('');
      setNotice(
        `${res.versionName} ${res.replaced ? 'updated' : 'saved'}, effective ${versionEffectiveFrom.trim()}. ${res.rerated} open-period call(s) re-rated.`
      );
      setShowSaveTariffModal(false);
      await loadData(selectedPlan.id);
      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save tariff version');
      return false;
    } finally {
      if (mountedRef.current) setSavingVersion(false);
    }
  }

  async function handleAddAreaCode(e: FormEvent) {
    e.preventDefault();
    if (addingAreaCode) return;
    setNotice('');
    setErrorMsg('');
    const code = newAreaCode.trim();
    const name = newAreaName.trim();
    const dg = Number(newAreaDigits);
    if (!/^0\d{1,3}$/.test(code) || name.length < 2 || !(dg >= 6 && dg <= 8)) {
      setErrorMsg('Enter a code starting with 0, an area name, and 6 to 8 subscriber digits.');
      return;
    }
    setAddingAreaCode(true);
    try {
      await apiFetch('/api/v1/organization/area-codes', {
        method: 'POST',
        body: JSON.stringify({
          areaCode: code,
          areaName: name,
          region: name,
          subscriberLength: dg,
        }),
      });
      if (!mountedRef.current) return;
      setNewAreaCode('');
      setNewAreaName('');
      setAreaSearch('');
      setNotice(`Added Philippine area code ${code} (${name}) to database.`);
      await loadData(selectedPlanId);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save area code');
    } finally {
      if (mountedRef.current) setAddingAreaCode(false);
    }
  }

  function updateDraftRule(draftKey: string, patch: Partial<DraftTariffRule>) {
    setDraftPatterns((prev) => prev.map((r) => (r.draftKey === draftKey ? { ...r, ...patch } : r)));
  }

  // Report dirty draft state upstream & guard browser unload while editing tariffs
  useEffect(() => {
    if (mode !== 'tariffs' || !data || !canManageTariffs) {
      onDirtyChange?.(false);
      return;
    }
    const plan = data.plans.find((p) => p.id === selectedPlanId) ?? data.plans[0] ?? null;
    const versions = plan ? data.versions.filter((v) => v.tariff_plan_id === plan.id) : [];
    const active = plan
      ? versions.find((v) => v.in_force) ?? versions.find((v) => v.is_active) ?? versions[0] ?? null
      : null;
    const base = (baseVersionId ? versions.find((v) => v.id === baseVersionId) : null) ?? active;
    const baseRules = base
      ? data.patterns.filter((p) => p.rate_version_id === base.id).map(patternToDraft)
      : [];
    const dirty = serializeDraftForCompare(draftPatterns) !== serializeDraftForCompare(baseRules);
    onDirtyChange?.(dirty);
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [mode, data, canManageTariffs, selectedPlanId, baseVersionId, draftPatterns, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  if (!data && errorMsg) {
    return (
      <div className="glass-panel rounded-[18px] p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={() => void loadData()}
          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data) return <div className="text-xs text-slate-600 dark:text-slate-400">Loading billing and tariff configuration...</div>;

  const selectedPlan = data.plans.find((p) => p.id === selectedPlanId) ?? data.plans[0] ?? null;
  const planVersions = selectedPlan ? data.versions.filter((v) => v.tariff_plan_id === selectedPlan.id) : [];
  const activeVersion = selectedPlan
    ? planVersions.find((v) => v.in_force) ?? planVersions.find((v) => v.is_active) ?? planVersions[0] ?? null
    : null;
  const baseVersion = (baseVersionId ? planVersions.find((v) => v.id === baseVersionId) : null) ?? activeVersion;
  const baseDraftRules = baseVersion
    ? data.patterns.filter((p) => p.rate_version_id === baseVersion.id).map(patternToDraft)
    : [];
  const tarDirty = serializeDraftForCompare(draftPatterns) !== serializeDraftForCompare(baseDraftRules);
  const isEditingHistoricalVersion = Boolean(baseVersion && activeVersion && baseVersion.id !== activeVersion.id);

  const selectedDraftRule =
    draftPatterns.find((r) => r.draftKey === selectedDraftKey) ?? draftPatterns[0] ?? null;

  const currentPeriod = data.periods.find((p) => p.id === selectedPeriodId) ?? data.periods[0] ?? null;
  const openPeriod = data.periods.find((p) => p.status === 'open') ?? currentPeriod;
  const todayIso = getLocalIsoDate();

  const filteredAreas = (data.areaCodes ?? []).filter((a) => {
    const q = areaSearch.trim().toLowerCase();
    if (!q) return true;
    return `${a.area_code} ${a.area_name} ${a.region}`.toLowerCase().includes(q);
  });

  const periodLocked = currentPeriod?.status === 'locked';
  const periodAdjustments = chargeback?.adjustments ?? data.adjustments.filter((a) => !currentPeriod || a.period_code === currentPeriod.period_code);
  const statementRow =
    statementDeptId !== null && chargeback
      ? chargeback.rows.find((r) => r.departmentId === statementDeptId) ?? null
      : null;
  const statementAdjustments = statementRow
    ? periodAdjustments.filter((a) => a.department_id === statementRow.departmentId)
    : [];
  const hasLockedPeriodActivity = Boolean(
    chargeback &&
      (chargeback.rows.some((r) => r.totalCalls > 0 || r.adjustmentCentavos !== 0) ||
        chargeback.unallocatedAdjustmentCentavos !== 0 ||
        periodAdjustments.length > 0)
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            {mode === 'accounting' ? 'Call Accounting' : 'Tariffs'}
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            {mode === 'accounting'
              ? 'Rating, chargebacks, billing periods and adjustments. Cost and billed price are kept separately.'
              : 'Set the provider cost and the company markup for each call classification. Save a change as a new version when prices change.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'accounting' ? (
            <>
              <div
                className="glass-seg max-w-full overflow-x-auto"
                role="tablist"
                aria-label="Call accounting sections"
                onKeyDown={(e) =>
                  handleTabListKeyDown(e, ['periods', 'trends', 'reconciliation'] as const, accountingTab, setAccountingTab)
                }
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={accountingTab === 'periods'}
                  tabIndex={accountingTab === 'periods' ? 0 : -1}
                  onClick={() => setAccountingTab('periods')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
                >
                  Chargebacks & Periods
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={accountingTab === 'trends'}
                  tabIndex={accountingTab === 'trends' ? 0 : -1}
                  onClick={() => setAccountingTab('trends')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
                >
                  Volume Trends
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={accountingTab === 'reconciliation'}
                  tabIndex={accountingTab === 'reconciliation' ? 0 : -1}
                  onClick={() => setAccountingTab('reconciliation')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300 whitespace-nowrap"
                >
                  Carrier Reconciliation
                </button>
              </div>
              {(accountingTab === 'periods' || accountingTab === 'trends') && (
                <>
                  <div
                    className="glass-seg"
                    role="tablist"
                    aria-label="Billing periods"
                    onKeyDown={(e) =>
                      handleTabListKeyDown(
                        e,
                        data.periods.map((p) => p.id),
                        currentPeriod?.id,
                        (nextId) => {
                          setSelectedPeriodId(nextId);
                          setConfirmLockId(null);
                          setStatementDeptId(null);
                        }
                      )
                    }
                  >
                    {data.periods.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        role="tab"
                        aria-selected={currentPeriod?.id === p.id}
                        tabIndex={currentPeriod?.id === p.id ? 0 : -1}
                        onClick={() => {
                          setSelectedPeriodId(p.id);
                          setConfirmLockId(null);
                          setStatementDeptId(null);
                        }}
                        className="glass-seg-btn text-slate-700 dark:text-slate-300"
                      >
                        {formatPeriodLabel(p.period_code)} ({p.status === 'locked' ? 'locked' : 'open'})
                      </button>
                    ))}
                  </div>
                  {canManageTariffs && (
                    <button
                      type="button"
                      onClick={() => setShowOpenMonthForm((s) => !s)}
                      className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Open Month</span>
                    </button>
                  )}
                  {canRerate && !periodLocked && (
                    <button
                      type="button"
                      onClick={() => setConfirmRerateOpen(true)}
                      className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Re-rate Open Period</span>
                    </button>
                  )}
                </>
              )}
            </>
          ) : (
            <>
              {data.plans.length > 0 && (
                <select
                  aria-label="Tariff plan"
                  value={selectedPlan?.id ? String(selectedPlan.id) : ''}
                  onChange={(e) => {
                    const pid = Number(e.target.value);
                    if (tarDirty && canManageTariffs) {
                      setPendingDiscardAction(() => () => {
                        setSelectedPlanId(pid);
                        hydrateDraftFromVersion(data, pid);
                      });
                      return;
                    }
                    setSelectedPlanId(pid);
                    hydrateDraftFromVersion(data, pid);
                  }}
                  className="glass-input px-3 py-1.5 text-xs rounded-[11px] font-medium"
                >
                  {data.plans.map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {p.name} {p.is_default ? '(Default)' : ''}
                    </option>
                  ))}
                </select>
              )}
              {canManageTariffs && (
                <button
                  type="button"
                  onClick={() => setShowNewPlanForm((s) => !s)}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>New Plan</span>
                </button>
              )}
              {canRerate && (
                <button
                  type="button"
                  onClick={() => setConfirmRerateOpen(true)}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Re-rate Open Period</span>
                </button>
              )}
            </>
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

      {mode === 'accounting' ? (
        accountingTab === 'reconciliation' ? (
          <CarrierReconciliationPanel
            periods={data.periods}
            userRole={userRole}
            defaultPeriodId={currentPeriod?.id ?? null}
          />
        ) : accountingTab === 'trends' ? (
          currentPeriod ? (
            <CallVolumeTrendsPanel
              periodId={currentPeriod.id}
              periodLabel={formatPeriodLabel(currentPeriod.period_code)}
              refreshVersion={data.periods.length + (chargeback?.totals?.totalCalls ?? 0)}
              departments={departments}
              darkMode={darkMode}
              accentHue={accentHue}
              userRole={userRole}
              userDepartmentId={userDepartmentId}
              onNavigateCalls={onNavigateCalls}
            />
          ) : (
            <div className="glass-panel rounded-[18px] p-8 text-center text-xs text-slate-600 dark:text-slate-400">
              No billing periods exist yet. Open a monthly period to explore call volume trends.
            </div>
          )
        ) : (
        <div className="space-y-5">
          {/* Optional Open New Billing Period Form */}
          {showOpenMonthForm && canManageTariffs && (
            <form
              onSubmit={handleCreatePeriod}
              className="glass-panel rounded-[18px] p-4 flex flex-wrap items-end justify-between gap-3 text-xs"
            >
              <div>
                <div className="font-semibold text-slate-900 dark:text-slate-100">Open Monthly Billing Period</div>
                <div className="text-slate-600 dark:text-slate-400">
                  Create a new open accounting period in YYYY-MM format for SMDR call rating and chargebacks.
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Billing period (YYYY-MM)"
                  required
                  disabled={creatingPeriod}
                  pattern="\d{4}-(0[1-9]|1[0-2])"
                  title="Format: YYYY-MM (e.g. 2027-01)"
                  placeholder="YYYY-MM"
                  value={newPeriodCode}
                  onChange={(e) => setNewPeriodCode(e.target.value)}
                  className="glass-input w-28 px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={creatingPeriod}
                  className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-60"
                >
                  {creatingPeriod ? 'Creating...' : 'Create Period'}
                </button>
                <button
                  type="button"
                  disabled={creatingPeriod}
                  onClick={() => setShowOpenMonthForm(false)}
                  className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-60"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {/* Locked Period Banner (mirrors uploaded HTML locked view) */}
          {currentPeriod && periodLocked && (
            <div className="glass-notice px-4 py-3 text-xs rounded-[14px] border-emerald-500/30 bg-emerald-500/12 text-emerald-900 dark:text-emerald-200">
              {formatPeriodLabel(currentPeriod.period_code)} was locked on{' '}
              <span className="font-medium">{formatShortDate(currentPeriod.locked_at)}</span>
              {currentPeriod.locked_by ? ` by ${currentPeriod.locked_by}` : ''} and its statements were issued.
              Finalized periods never change when a tariff does.
            </div>
          )}

          {/* Show charts + tables when period is open OR when a locked period contains historical call/adjustment records */}
          {currentPeriod && (!periodLocked || hasLockedPeriodActivity) && (
            <>
              {/* Visual Chargeback Summary Row */}
              {chargeback && chargeback.rows.length > 0 && chargeback.totals && chargeback.totals.totalCalls > 0 && (() => {
                const tokens = getChartTokens(darkMode, accentHue);
                const chartDepts = chargeback.rows.filter(
                  (r) => r.baseCostCentavos > 0 || r.subscriberChargeCentavos > 0 || r.totalCalls > 0
                ).slice(0, 8);
                const totalsByCat = [
                  {
                    key: 'MOBILE',
                    label: 'Mobile',
                    value: chargeback.rows.reduce((s, r) => s + r.mobileCentavos, 0),
                  },
                  {
                    key: 'NDD',
                    label: 'NDD',
                    value: chargeback.rows.reduce((s, r) => s + r.nddCentavos, 0),
                  },
                  {
                    key: 'IDD',
                    label: 'IDD',
                    value: chargeback.rows.reduce((s, r) => s + r.iddCentavos, 0),
                  },
                  {
                    key: 'LOCAL',
                    label: 'Local',
                    value: chargeback.rows.reduce((s, r) => s + r.localCentavos, 0),
                  },
                ];
                const catSum = Math.max(
                  1,
                  totalsByCat.reduce((s, c) => s + c.value, 0)
                );
                const catDonutItems: DonutSliceItem[] = totalsByCat.map((c, idx) => ({
                  key: c.key,
                  label: c.label,
                  value: c.value,
                  displayValue: formatPhp(c.value),
                  pct: (c.value / catSum) * 100,
                  color: tokens.palette[idx % tokens.palette.length],
                }));

                const deptCompareOption = {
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
                      const dept = chartDepts[params[0].dataIndex];
                      const heading = escapeHtml(dept?.departmentName ?? params[0].axisValue ?? '');
                      const lines = params
                        .map(
                          (p) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;font-size:11px;margin-top:2px">
                            <span><span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${escapeHtml(p.color)};margin-right:6px"></span>${escapeHtml(p.seriesName)}</span>
                            <strong style="font-family:'JetBrains Mono',monospace">₱${Number(p.value ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                          </div>`
                        )
                        .join('');
                      return `<div style="font-weight:600;margin-bottom:4px">${heading}</div>${lines}`;
                    },
                  },
                  ...(() => {
                    const layout = buildBarChartLayout(tokens, { top: 34, bottom: 16, left: 10, right: 12, maxLabelWidth: 84 });
                    return {
                      legend: layout.legend,
                      grid: layout.grid,
                      xAxis: {
                        type: 'category' as const,
                        data: chartDepts.map((r) => r.departmentName),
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
                      formatter: (v: number) => (v >= 1000 ? `₱${(v / 1000).toFixed(0)}k` : `₱${v}`),
                    },
                  },
                  series: [
                    {
                      name: 'Carrier Cost',
                      type: 'bar',
                      barMaxWidth: 14,
                      itemStyle: { color: tokens.palette[2], borderRadius: [4, 4, 0, 0] },
                      data: chartDepts.map((r) => Number((r.baseCostCentavos / 100).toFixed(2))),
                    },
                    {
                      name: 'Billed Price',
                      type: 'bar',
                      barMaxWidth: 14,
                      itemStyle: { color: tokens.palette[0], borderRadius: [4, 4, 0, 0] },
                      data: chartDepts.map((r) => Number((r.subscriberChargeCentavos / 100).toFixed(2))),
                    },
                    {
                      name: 'Total Due',
                      type: 'bar',
                      barMaxWidth: 14,
                      itemStyle: { color: tokens.palette[1], borderRadius: [4, 4, 0, 0] },
                      data: chartDepts.map((r) => Number((r.totalDueCentavos / 100).toFixed(2))),
                    },
                  ],
                };

                return (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                    <section className="lg:col-span-7 glass-panel p-4 flex flex-col justify-between min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <div>
                          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Cost vs Billed Price by Department
                          </h2>
                          <p className="text-xs text-slate-600 dark:text-slate-400">
                            Click any department bar to open its statement
                          </p>
                        </div>
                        <span className="text-xs font-mono font-semibold tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                          {formatPhp(chargeback.totals.totalDueCentavos)} due
                        </span>
                      </div>
                      <EChartPanel
                        option={deptCompareOption}
                        height={216}
                        dark={darkMode}
                        ariaLabel="Cost versus billed price by department bar chart"
                        summaryText={`${chartDepts.length} departments, total due ${formatPhp(chargeback.totals.totalDueCentavos)}`}
                        onItemClick={(payload) => {
                          const dept = chartDepts[payload.dataIndex];
                          if (dept) {
                            setStatementDeptId((prev) => (prev === dept.departmentId ? null : dept.departmentId));
                          }
                        }}
                      />
                    </section>

                    <section className="lg:col-span-5 glass-panel p-4 flex flex-col justify-between min-w-0">
                      <div className="mb-2">
                        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Charge Allocation by Category
                        </h2>
                        <p className="text-xs text-slate-600 dark:text-slate-400">
                          Subscriber charges before tax &amp; adjustments
                        </p>
                      </div>
                      <InteractiveRingDonut
                        items={catDonutItems}
                        defaultCenterPrimary={formatPhp(chargeback.totals.subscriberChargeCentavos)}
                        defaultCenterSecondary="Subtotal"
                        dark={darkMode}
                        accentHue={accentHue}
                        height={166}
                        ariaLabel="Charge allocation by category donut chart"
                        emptyText="No rated category charges"
                        onSelect={(item) => {
                          if (onNavigateCalls) {
                            onNavigateCalls({
                              view: 'calls',
                              billingPeriodId: currentPeriod.id,
                              periodLabel: formatPeriodLabel(currentPeriod.period_code),
                              destinationType: item.key,
                              defaultDrawerTab: 'accounting',
                              scopeLabel: `${item.label} · ${formatPeriodLabel(currentPeriod.period_code)}`,
                            });
                          }
                        }}
                      />
                    </section>
                  </div>
                );
              })()}

              {/* Chargeback by Department */}
              <section className="glass-panel rounded-[18px] overflow-hidden">
                <div className="px-4 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Chargeback by department
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      {formatPeriodLabel(currentPeriod.period_code)}, {currentPeriod.start_date} to {currentPeriod.end_date}. Cost against billed price, plus approved adjustments.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    {periodLocked ? (
                      <span className="inline-flex items-center gap-1.5 font-medium text-slate-600 dark:text-slate-300">
                        <Lock className="w-3.5 h-3.5" />
                        <span>Locked</span>
                      </span>
                    ) : (
                      canManageTariffs &&
                      (confirmLockId === currentPeriod.id ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-amber-700 dark:text-amber-300 font-medium">
                            Lock {formatPeriodLabel(currentPeriod.period_code)}? Rates and adjustments become read-only.
                          </span>
                          <button
                            type="button"
                            disabled={lockingPeriod}
                            onClick={() => void handleLockPeriod(currentPeriod.id)}
                            className="glass-btn-primary px-3 py-1.5 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-60"
                          >
                            {lockingPeriod ? 'Locking...' : 'Lock period'}
                          </button>
                          <button
                            type="button"
                            disabled={lockingPeriod}
                            onClick={() => setConfirmLockId(null)}
                            className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-60"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmLockId(currentPeriod.id)}
                          className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap"
                        >
                          <Lock className="w-3.5 h-3.5" />
                          <span>Lock period</span>
                        </button>
                      ))
                    )}
                  </div>
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Department and cost center charges table"
                  className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                >
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-4 py-2.5 font-medium">Department</th>
                        <th className="text-left px-3 py-2.5 font-medium">Cost center</th>
                        <th className="text-right px-3 py-2.5 font-medium">Billable calls</th>
                        <th className="text-right px-3 py-2.5 font-medium">Duration</th>
                        <th className="text-right px-3 py-2.5 font-medium">Cost</th>
                        <th className="text-right px-3 py-2.5 font-medium">Billed price</th>
                        <th className="text-right px-3 py-2.5 font-medium">VAT</th>
                        <th className="text-right px-3 py-2.5 font-medium">Adjustments</th>
                        <th className="text-right px-3 py-2.5 font-medium">Total due</th>
                        <th className="relative text-right px-4 py-2.5 font-medium"><span className="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {!chargeback || chargeback.rows.length === 0 ? (
                        <tr>
                          <td colSpan={10} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                            No department chargeback activity recorded for this billing period.
                          </td>
                        </tr>
                      ) : (
                        chargeback.rows.map((row) => {
                          const isStmtOpen = statementDeptId === row.departmentId;
                          return (
                            <tr
                              key={row.departmentId}
                              className={isStmtOpen ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--glass-hover)]'}
                            >
                              <td className="px-4 py-2.5">
                                <div className="font-medium text-slate-900 dark:text-slate-100">{row.departmentName}</div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">{row.division}</div>
                              </td>
                              <td className="px-3 py-2.5 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                {row.costCenterCode || '—'}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                {onNavigateCalls && row.billableCalls > 0 ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onNavigateCalls({
                                        view: 'calls',
                                        departmentId: row.departmentId,
                                        departmentName: row.departmentName,
                                        billingPeriodId: currentPeriod.id,
                                        periodLabel: formatPeriodLabel(currentPeriod.period_code),
                                        billingStatus: 'RATED',
                                        defaultDrawerTab: 'accounting',
                                        scopeLabel: `${row.departmentName} · ${formatPeriodLabel(currentPeriod.period_code)} · Billable`,
                                      })
                                    }
                                    title="Open exact billable calls and rating calculations"
                                    className="font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline cursor-pointer inline-flex items-center justify-center min-w-[28px] min-h-[28px] sm:min-w-0 sm:min-h-0 px-1.5 sm:px-0"
                                  >
                                    {row.billableCalls.toLocaleString()}
                                  </button>
                                ) : (
                                  row.billableCalls.toLocaleString()
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                {formatDurationCompact(row.durationSec)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                {formatPhp(row.baseCostCentavos)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                {formatPhp(row.subscriberChargeCentavos)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                {formatPhp(row.taxCentavos)}
                              </td>
                              <td
                                className={`px-3 py-2.5 text-right font-mono tabular-nums ${
                                  row.adjustmentCentavos < 0 ? 'text-emerald-700 dark:text-emerald-400' : ''
                                }`}
                              >
                                {formatSignedPhp(row.adjustmentCentavos)}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                                {onNavigateCalls && row.totalCalls > 0 ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onNavigateCalls({
                                        view: 'calls',
                                        departmentId: row.departmentId,
                                        departmentName: row.departmentName,
                                        billingPeriodId: currentPeriod.id,
                                        periodLabel: formatPeriodLabel(currentPeriod.period_code),
                                        defaultDrawerTab: 'accounting',
                                        scopeLabel: `${row.departmentName} · ${formatPeriodLabel(currentPeriod.period_code)}`,
                                      })
                                    }
                                    title="Open matching calls for this department total"
                                    className="font-mono tabular-nums font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline cursor-pointer"
                                  >
                                    {formatPhp(row.totalDueCentavos)}
                                  </button>
                                ) : (
                                  formatPhp(row.totalDueCentavos)
                                )}
                              </td>
                              <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  {onNavigateCalls && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        onNavigateCalls({
                                          view: 'calls',
                                          departmentId: row.departmentId,
                                          departmentName: row.departmentName,
                                          billingPeriodId: currentPeriod.id,
                                          periodLabel: formatPeriodLabel(currentPeriod.period_code),
                                          defaultDrawerTab: 'accounting',
                                          scopeLabel: `${row.departmentName} · ${formatPeriodLabel(currentPeriod.period_code)}`,
                                        })
                                      }
                                      title="Open exact matching calls with tariff version, matched rule, and calculation trace"
                                      className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-[9px] text-xs font-medium whitespace-nowrap shrink-0"
                                    >
                                      <ExternalLink className="w-3 h-3" />
                                      <span>Calls</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => setStatementDeptId(isStmtOpen ? null : row.departmentId)}
                                    className="glass-btn-secondary px-2.5 py-1 rounded-[9px] text-xs font-medium whitespace-nowrap shrink-0"
                                  >
                                    {isStmtOpen ? 'Hide' : 'Statement'}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                      {chargeback && chargeback.unallocatedAdjustmentCentavos !== 0 && (
                        <tr className="bg-[var(--glass-sunken)]">
                          <td colSpan={7} className="px-4 py-2 text-slate-700 dark:text-slate-300 font-medium">
                            Unallocated Enterprise-Wide Adjustments
                          </td>
                          <td
                            className={`px-3 py-2 text-right font-mono tabular-nums font-medium ${
                              chargeback.unallocatedAdjustmentCentavos < 0 ? 'text-emerald-700 dark:text-emerald-400' : ''
                            }`}
                          >
                            {formatSignedPhp(chargeback.unallocatedAdjustmentCentavos)}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                            {formatSignedPhp(chargeback.unallocatedAdjustmentCentavos)}
                          </td>
                          <td className="px-4 py-2" />
                        </tr>
                      )}
                    </tbody>
                    {chargeback?.totals && chargeback.rows.length > 0 && (
                      <tfoot className="glass-subsurface border-t border-[var(--glass-line-2)] font-semibold text-slate-900 dark:text-slate-100">
                        <tr>
                          <td className="px-4 py-2.5">Total</td>
                          <td className="px-3 py-2.5" />
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {chargeback.totals.billableCalls.toLocaleString()}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatDurationCompact(chargeback.totals.durationSec)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatPhp(chargeback.totals.baseCostCentavos)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatPhp(chargeback.totals.subscriberChargeCentavos)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                            {formatPhp(chargeback.totals.taxCentavos)}
                          </td>
                          <td
                            className={`px-3 py-2.5 text-right font-mono tabular-nums ${
                              chargeback.totals.adjustmentCentavos + chargeback.unallocatedAdjustmentCentavos < 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : ''
                            }`}
                          >
                            {formatSignedPhp(
                              chargeback.totals.adjustmentCentavos + chargeback.unallocatedAdjustmentCentavos
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                            {formatPhp(chargeback.totals.totalDueCentavos)}
                          </td>
                          <td className="px-4 py-2.5" />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              </section>

              {/* Internal Chargeback Statement (shown when user clicks Statement on a department) */}
              {statementRow && (
                <section className="glass-panel rounded-[18px] overflow-hidden">
                  <div className="px-4 py-3.5 border-b border-[var(--glass-line)] flex items-start justify-between gap-4">
                    <div>
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Internal chargeback statement
                      </h2>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        {formatPeriodLabel(currentPeriod.period_code)}, {currentPeriod.start_date} to {currentPeriod.end_date} ({currentPeriod.status}). Not a tax invoice.
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {onNavigateCalls && (
                        <button
                          type="button"
                          onClick={() =>
                            onNavigateCalls({
                              view: 'calls',
                              departmentId: statementRow.departmentId,
                              departmentName: statementRow.departmentName,
                              billingPeriodId: currentPeriod.id,
                              periodLabel: formatPeriodLabel(currentPeriod.period_code),
                              defaultDrawerTab: 'accounting',
                              scopeLabel: `${statementRow.departmentName} · ${formatPeriodLabel(currentPeriod.period_code)}`,
                            })
                          }
                          className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1 rounded-[9px] text-xs font-semibold whitespace-nowrap shrink-0"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>View Exact Calls</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setStatementDeptId(null)}
                        className="glass-btn-secondary px-3 py-1 rounded-[9px] text-xs font-medium whitespace-nowrap shrink-0"
                      >
                        Close
                      </button>
                    </div>
                  </div>

                  <div className="p-4 space-y-4">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
                      <div>
                        <div className="text-slate-500 dark:text-slate-400">Department</div>
                        <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                          {statementRow.departmentName}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500 dark:text-slate-400">Division</div>
                        <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                          {statementRow.division}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500 dark:text-slate-400">Cost center</div>
                        <div className="font-mono text-slate-900 dark:text-slate-100 mt-0.5">
                          {statementRow.costCenterCode || '—'}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500 dark:text-slate-400">Billable calls</div>
                        <div className="font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                          {statementRow.billableCalls.toLocaleString()} ({statementRow.totalCalls.toLocaleString()} total)
                        </div>
                      </div>
                    </div>

                    <div
                      tabIndex={0}
                      role="region"
                      aria-label="Billing breakdown by call category table"
                      className="glass-subsurface border rounded-[12px] overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                    >
                      <table className="w-full text-xs">
                        <thead className="border-b border-[var(--glass-line)] text-slate-600 dark:text-slate-400">
                          <tr>
                            <th className="text-left px-4 py-2 font-medium">Category</th>
                            <th className="text-right px-3 py-2 font-medium">Calls</th>
                            <th className="text-right px-3 py-2 font-medium">Billable duration</th>
                            <th className="text-right px-3 py-2 font-medium">Cost</th>
                            <th className="text-right px-4 py-2 font-medium">Charge</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-line)]">
                          {(!statementRow.categories || statementRow.categories.length === 0) &&
                          statementAdjustments.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="px-4 py-4 text-center text-slate-500 dark:text-slate-400">
                                No billable calls or adjustments recorded for this department in {formatPeriodLabel(currentPeriod.period_code)}.
                              </td>
                            </tr>
                          ) : (
                            <>
                              {(statementRow.categories ?? []).map((cat) => {
                                const canDrillCategory = Boolean(onNavigateCalls && cat.calls > 0);
                                const drillCategory = () =>
                                  onNavigateCalls?.({
                                    view: 'calls',
                                    departmentId: statementRow.departmentId,
                                    departmentName: statementRow.departmentName,
                                    billingPeriodId: currentPeriod.id,
                                    periodLabel: formatPeriodLabel(currentPeriod.period_code),
                                    destinationType: cat.callType,
                                    billingStatus: 'RATED',
                                    defaultDrawerTab: 'accounting',
                                    scopeLabel: `${statementRow.departmentName} · ${CALL_TYPE_LABELS[cat.callType] || cat.callType} · ${formatPeriodLabel(currentPeriod.period_code)}`,
                                  });
                                return (
                                  <tr
                                    key={cat.callType}
                                    tabIndex={canDrillCategory ? 0 : undefined}
                                    onClick={canDrillCategory ? drillCategory : undefined}
                                    onKeyDown={
                                      canDrillCategory
                                        ? (e) => {
                                            if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                              e.preventDefault();
                                              drillCategory();
                                            }
                                          }
                                        : undefined
                                    }
                                    className={
                                      canDrillCategory
                                        ? 'hover:bg-[var(--glass-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]'
                                        : undefined
                                    }
                                  >
                                    <td className="px-4 py-2 font-medium text-slate-900 dark:text-slate-100">
                                      <span className="inline-flex items-center gap-1.5">
                                        <span>{CALL_TYPE_LABELS[cat.callType] || cat.callType}</span>
                                        {canDrillCategory && (
                                          <ExternalLink className="w-3 h-3 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] opacity-75" />
                                        )}
                                      </span>
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                                      {canDrillCategory ? (
                                        <span className="text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] underline-offset-2 hover:underline">
                                          {cat.calls.toLocaleString()}
                                        </span>
                                      ) : (
                                        cat.calls.toLocaleString()
                                      )}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                                      {formatDurationCompact(cat.durationSec)}
                                    </td>
                                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                                      {formatPhp(cat.baseCostCentavos)}
                                    </td>
                                    <td className="px-4 py-2 text-right font-mono tabular-nums">
                                      {formatPhp(cat.subscriberChargeCentavos)}
                                    </td>
                                  </tr>
                                );
                              })}
                              {statementRow.taxCentavos > 0 && (
                                <tr>
                                  <td className="px-4 py-2 text-slate-700 dark:text-slate-300">VAT</td>
                                  <td className="px-3 py-2" />
                                  <td className="px-3 py-2" />
                                  <td className="px-3 py-2" />
                                  <td className="px-4 py-2 text-right font-mono tabular-nums">
                                    {formatPhp(statementRow.taxCentavos)}
                                  </td>
                                </tr>
                              )}
                              {statementAdjustments.map((adj) => (
                                <tr key={adj.id}>
                                  <td className="px-4 py-2 text-slate-800 dark:text-slate-200">
                                    Adjustment: {adj.reason}
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                      {formatShortDate(adj.created_at)} · {adj.created_by}
                                    </div>
                                  </td>
                                  <td className="px-3 py-2" />
                                  <td className="px-3 py-2" />
                                  <td className="px-3 py-2" />
                                  <td
                                    className={`px-4 py-2 text-right font-mono tabular-nums ${
                                      adj.amount_centavos < 0 ? 'text-emerald-700 dark:text-emerald-400' : ''
                                    }`}
                                  >
                                    {formatSignedPhp(adj.amount_centavos)}
                                  </td>
                                </tr>
                              ))}
                            </>
                          )}
                        </tbody>
                        <tfoot className="border-t border-[var(--glass-line-2)] font-semibold text-slate-900 dark:text-slate-100">
                          <tr>
                            <td className="px-4 py-2.5">Total due</td>
                            <td className="px-3 py-2.5" />
                            <td className="px-3 py-2.5" />
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                              {formatPhp(statementRow.baseCostCentavos)}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                              {formatPhp(statementRow.totalDueCentavos)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                </section>
              )}

              {/* Bottom 2-Column Row: Adjustments & Markup Change Preview (mirrors uploaded HTML) */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* Adjustments */}
                <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Adjustments</h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">Approved financial corrections</p>
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Billing adjustments table"
                    className="overflow-x-auto flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Date</th>
                          <th className="text-left px-3 py-2 font-medium">Department</th>
                          <th className="text-left px-3 py-2 font-medium">Reason</th>
                          <th className="text-right px-4 py-2 font-medium">Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {periodAdjustments.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                              No adjustments posted for {formatPeriodLabel(currentPeriod.period_code)}.
                            </td>
                          </tr>
                        ) : (
                          periodAdjustments.map((adj) => (
                            <tr key={adj.id}>
                              <td className="px-4 py-2.5 font-mono tabular-nums whitespace-nowrap text-slate-600 dark:text-slate-400">
                                {formatShortDate(adj.created_at)}
                              </td>
                              <td className="px-3 py-2.5 whitespace-nowrap font-medium text-slate-900 dark:text-slate-100">
                                {adj.department_name || 'Enterprise-wide'}
                              </td>
                              <td className="px-3 py-2.5">
                                <div className="text-slate-900 dark:text-slate-100">{adj.reason}</div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">{adj.created_by}</div>
                              </td>
                              <td
                                className={`px-4 py-2.5 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
                                  adj.amount_centavos < 0 ? 'text-emerald-700 dark:text-emerald-400' : ''
                                }`}
                              >
                                {formatSignedPhp(adj.amount_centavos)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  {canManageTariffs && (
                    <form
                      onSubmit={handleCreateAdjustment}
                      className="p-4 border-t border-[var(--glass-line)] glass-subsurface flex flex-wrap items-end gap-2.5 text-xs"
                    >
                      <label className="flex flex-col gap-1 min-w-[130px]">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Department</span>
                        <select
                          value={adjDeptId}
                          disabled={periodLocked || savingAdjustment}
                          onChange={(e) => setAdjDeptId(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                        >
                          <option value="">Enterprise-wide</option>
                          {departments.map((d) => (
                            <option key={d.id} value={String(d.id)}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 w-40">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">
                          Amount (PHP, negative for credit)
                        </span>
                        <input
                          type="number"
                          step="0.01"
                          required
                          disabled={periodLocked || savingAdjustment}
                          placeholder="-50.00"
                          value={adjAmountPhp}
                          onChange={(e) => setAdjAmountPhp(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
                        />
                      </label>
                      <label className="flex flex-col gap-1 flex-1 min-w-[160px]">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Reason</span>
                        <input
                          type="text"
                          required
                          minLength={3}
                          disabled={periodLocked || savingAdjustment}
                          placeholder="Reason for the change"
                          value={adjReason}
                          onChange={(e) => setAdjReason(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                        />
                      </label>
                      <button
                        type="submit"
                        disabled={periodLocked || savingAdjustment}
                        className="glass-btn-secondary px-3.5 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                      >
                        {savingAdjustment ? 'Adding...' : 'Add'}
                      </button>
                    </form>
                  )}
                </section>

                {/* Markup Change Preview */}
                <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Markup change preview
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      See the effect of a new markup on billed price before applying it
                    </p>
                  </div>

                  <div className="p-4 space-y-4 flex-1 flex flex-col justify-between text-xs">
                    <div className="space-y-4">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">Call type</span>
                          <select
                            value={markupCallType}
                            disabled={applyingMarkup || lockingPeriod}
                            onChange={(e) =>
                              setMarkupCallType(e.target.value as 'LOCAL' | 'NDD' | 'MOBILE' | 'IDD')
                            }
                            className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
                          >
                            <option value="LOCAL">Local</option>
                            <option value="NDD">NDD</option>
                            <option value="MOBILE">Mobile</option>
                            <option value="IDD">IDD</option>
                          </select>
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">New markup (%)</span>
                          <input
                            type="number"
                            step="0.5"
                            min={0}
                            max={300}
                            disabled={applyingMarkup || lockingPeriod}
                            value={markupPct}
                            onChange={(e) => setMarkupPct(e.target.value)}
                            className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums disabled:opacity-60"
                          />
                        </label>
                      </div>

                      <div className="glass-subsurface border rounded-[14px] p-4 flex flex-wrap items-center gap-6">
                        <div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">Billed now</div>
                          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                            {markupPreview ? formatPhp(markupPreview.currentTotalCentavos) : '₱0.00'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">With new markup</div>
                          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                            {markupPreview ? formatPhp(markupPreview.projectedTotalCentavos) : '₱0.00'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">Change</div>
                          <div
                            className={`text-sm font-semibold font-mono tabular-nums mt-1 ${
                              (markupPreview?.deltaTotalCentavos ?? 0) > 0
                                ? 'text-amber-700 dark:text-amber-300'
                                : (markupPreview?.deltaTotalCentavos ?? 0) < 0
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            {markupPreview
                              ? `${markupPreview.deltaTotalCentavos > 0 ? '+' : markupPreview.deltaTotalCentavos < 0 ? '-' : ''}${formatPhp(Math.abs(markupPreview.deltaTotalCentavos))}`
                              : '₱0.00'}
                          </div>
                        </div>
                      </div>

                      <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                        {markupPreview ? markupPreview.callCount : 0} billed {CALL_TYPE_LABELS[markupCallType]} call(s) in{' '}
                        {formatPeriodLabel(currentPeriod.period_code)}. Applying updates the active{' '}
                        {CALL_TYPE_LABELS[markupCallType]} tariff rule markup, re-rates open calls, and writes an audit
                        entry. Locked periods are untouched.
                      </p>
                    </div>

                    {canManageTariffs && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => void handleApplyMarkup()}
                          disabled={
                            periodLocked ||
                            applyingMarkup ||
                            lockingPeriod ||
                            !markupPreview ||
                            markupPct.trim() === '' ||
                            !Number.isFinite(Number(markupPct)) ||
                            Number(markupPct) < 0 ||
                            Number(markupPct) > 300 ||
                            Number(markupPct) === markupPreview.currentMarkupPct
                          }
                          className="glass-btn-secondary px-3.5 py-2 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                        >
                          {applyingMarkup
                            ? 'Applying markup...'
                            : `Apply ${markupPct.trim() !== '' && Number.isFinite(Number(markupPct)) ? Number(markupPct) : 0}% to ${CALL_TYPE_LABELS[markupCallType]}`}
                        </button>
                      </div>
                    )}
                  </div>
                </section>
              </div>
            </>
          )}
        </div>
        )
      ) : (
        <div className="space-y-5">
          {/* Sub-tab bar + Plan settings toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div
              className="glass-seg max-w-full overflow-x-auto"
              role="tablist"
              aria-label="Tariffs sections"
              onKeyDown={(e) => handleTabListKeyDown(e, ['rates', 'cls', 'sim'] as const, tariffTab, setTariffTab)}
            >
              {(
                [
                  ['rates', 'Rates and markup'],
                  ['cls', 'Dialing classifier'],
                  ['sim', 'Costing simulator'],
                ] as Array<[TariffSubTab, string]>
              ).map(([tabId, label]) => (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  aria-selected={tariffTab === tabId}
                  tabIndex={tariffTab === tabId ? 0 : -1}
                  onClick={() => setTariffTab(tabId)}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  {label}
                </button>
              ))}
            </div>

            {selectedPlan && tariffTab === 'rates' && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {canManageTariffs ? (
                  <div className="glass-seg" role="group" aria-label="Local billing policy">
                    <button
                      type="button"
                      disabled={updatingPlanId !== null || deletingPlan}
                      aria-pressed={Boolean(selectedPlan.local_calls_free)}
                      onClick={() => void handleTogglePlanLocalFree(selectedPlan, true)}
                      className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-50"
                    >
                      Local: Free in Plan
                    </button>
                    <button
                      type="button"
                      disabled={updatingPlanId !== null || deletingPlan}
                      aria-pressed={!selectedPlan.local_calls_free}
                      onClick={() => void handleTogglePlanLocalFree(selectedPlan, false)}
                      className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-50"
                    >
                      Local: Bill by Rules
                    </button>
                  </div>
                ) : (
                  <span className="text-slate-600 dark:text-slate-400">
                    Read-only · {selectedPlan.local_calls_free ? 'Local: Free in Plan' : 'Local: Billed by Rules'}
                  </span>
                )}
                {canManageTariffs && !selectedPlan.is_default && (
                  <>
                    <button
                      type="button"
                      disabled={updatingPlanId !== null || deletingPlan}
                      onClick={() => void handleSetDefaultPlan(selectedPlan.id)}
                      className="glass-btn-secondary px-2.5 py-1.5 min-h-[40px] md:min-h-0 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                    >
                      Set Default
                    </button>
                    <button
                      type="button"
                      disabled={updatingPlanId !== null || deletingPlan}
                      onClick={() => setConfirmDeletePlan(selectedPlan)}
                      className="glass-btn-secondary min-w-[40px] min-h-[40px] md:min-w-[28px] md:min-h-[28px] inline-flex items-center justify-center p-1.5 text-slate-500 hover:text-red-600 rounded-[11px] disabled:opacity-50"
                      aria-label={`Delete tariff plan ${selectedPlan.name}`}
                      title="Delete tariff plan"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Optional Create New Tariff Plan Form */}
          {showNewPlanForm && canManageTariffs && (
            <form onSubmit={handleCreatePlan} className="glass-panel rounded-[18px] p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Create Carrier-Neutral Tariff Plan
                </h2>
                <button
                  type="button"
                  onClick={() => setShowNewPlanForm(false)}
                  className="p-1 min-w-[30px] min-h-[30px] inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  aria-label="Close form"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <fieldset disabled={savingPlan} className="space-y-4 min-w-0 border-0 p-0 m-0 disabled:opacity-75">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                  <div>
                    <label htmlFor="new-tariff-plan-name" className="block text-slate-600 dark:text-slate-400 mb-1">Tariff Plan Name</label>
                    <input
                      id="new-tariff-plan-name"
                      type="text"
                      required
                      placeholder="e.g. Executive SIP Outbound Plan"
                      value={planName}
                      onChange={(e) => setPlanName(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="new-tariff-plan-desc" className="block text-slate-600 dark:text-slate-400 mb-1">Description</label>
                    <input
                      id="new-tariff-plan-desc"
                      type="text"
                      placeholder="Outbound NDD, Mobile, IDD rate schedule"
                      value={planDesc}
                      onChange={(e) => setPlanDesc(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px]"
                    />
                  </div>
                  <div>
                    <label htmlFor="new-tariff-plan-vat" className="block text-slate-600 dark:text-slate-400 mb-1">Default VAT (%)</label>
                    <input
                      id="new-tariff-plan-vat"
                      type="number"
                      min={0}
                      max={50}
                      value={planTax}
                      onChange={(e) => setPlanTax(e.target.value)}
                      className="glass-input w-full px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-4 text-xs">
                  <div className="flex flex-wrap items-center gap-5">
                    <label className="inline-flex items-center gap-2">
                      <input type="checkbox" checked={planLocalFree} onChange={(e) => setPlanLocalFree(e.target.checked)} />
                      <span>Include Local Calls Free (₱0.00)</span>
                    </label>
                    <label className="inline-flex items-center gap-2">
                      <input type="checkbox" checked={planDefault} onChange={(e) => setPlanDefault(e.target.checked)} />
                      <span>Set as Enterprise Default Plan</span>
                    </label>
                  </div>
                  <button
                    type="submit"
                    disabled={savingPlan}
                    className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[11px] font-semibold disabled:opacity-60"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{savingPlan ? 'Saving...' : 'Save Tariff Plan'}</span>
                  </button>
                </div>
              </fieldset>
            </form>
          )}

          {/* Sub-Tab 1: Rates and markup */}
          {tariffTab === 'rates' && (
            <div className="space-y-5">
              {/* Overview Table: Tariff by call classification */}
              <section className="glass-panel rounded-[18px] overflow-hidden">
                <div className="px-4 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Tariff by call classification
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      The dialing classifier gives each outbound call one classification. Select a row to edit it, or add country-specific IDD profiles.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    {selectedPlan && (
                      <span className="text-xs text-slate-600 dark:text-slate-400">
                        {selectedPlan.name} · VAT {selectedPlan.tax_percent}%
                      </span>
                    )}
                    {canManageTariffs && (
                      <button
                        type="button"
                        onClick={() => setShowAddIddForm((v) => !v)}
                        className="glass-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[11px] text-xs font-medium whitespace-nowrap"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add country / IDD profile</span>
                      </button>
                    )}
                  </div>
                </div>

                {showAddIddForm && canManageTariffs && (
                  <form
                    onSubmit={handleAddIddProfile}
                    className="px-4 py-3.5 border-b border-[var(--glass-line)] glass-subsurface space-y-3 text-xs"
                  >
                    <div className="flex items-center justify-between">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        New IDD Country Profile Template
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowAddIddForm(false)}
                        aria-label="Close IDD profile form"
                        className="p-1 min-w-[30px] min-h-[30px] inline-flex items-center justify-center rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-slate-100"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 items-end">
                      <label className="flex flex-col gap-1 lg:col-span-2">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Country template</span>
                        <select
                          value={iddPresetIdx}
                          onChange={(e) => handleSelectIddPreset(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[10px]"
                        >
                          {IDD_COUNTRY_PRESETS.map((preset, idx) => (
                            <option key={preset.key} value={String(idx)}>
                              {preset.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Profile name</span>
                        <input
                          type="text"
                          required
                          placeholder="IDD Japan"
                          value={newIddName}
                          onChange={(e) => setNewIddName(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[10px]"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Prefix / Regex</span>
                        <input
                          type="text"
                          required
                          placeholder="^0081"
                          value={newIddPattern}
                          onChange={(e) => setNewIddPattern(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[10px] font-mono"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Cost / min (PHP)</span>
                        <CentavosInput
                          centavos={newIddChargeCentavos}
                          onChangeCentavos={setNewIddChargeCentavos}
                          className="glass-input px-2.5 py-1.5 rounded-[10px] font-mono tabular-nums"
                        />
                      </label>
                      <div className="flex items-end gap-2">
                        <label className="flex flex-col gap-1 w-20">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">Markup %</span>
                          <input
                            type="number"
                            min={0}
                            max={300}
                            step="0.5"
                            value={newIddMarkupPct}
                            onChange={(e) => setNewIddMarkupPct(e.target.value)}
                            className="glass-input px-2 py-1.5 rounded-[10px] font-mono tabular-nums"
                          />
                        </label>
                        <button
                          type="submit"
                          className="glass-btn-primary px-3 py-1.5 rounded-[10px] font-semibold whitespace-nowrap"
                        >
                          Add
                        </button>
                      </div>
                    </div>
                  </form>
                )}

                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Tariff rate rules table"
                  className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                >
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-4 py-2.5 font-medium">Call classification</th>
                        <th className="text-left px-3 py-2.5 font-medium">Matches</th>
                        <th className="text-right px-3 py-2.5 font-medium">Provider cost per minute</th>
                        <th className="text-right px-3 py-2.5 font-medium">Markup</th>
                        <th className="text-right px-3 py-2.5 font-medium">Billed per minute</th>
                        <th className="text-right px-4 py-2.5 font-medium">Billed calls in range</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {draftPatterns.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                            No outbound tariff rules loaded for this plan yet.
                          </td>
                        </tr>
                      ) : (
                        draftPatterns.map((r) => {
                          const isSelected = selectedDraftRule?.draftKey === r.draftKey;
                          const localFree = r.call_type === 'LOCAL' && selectedPlan?.local_calls_free === 1;
                          const pm = computePerMinuteCostCentavos(r, Boolean(localFree));
                          const bm =
                            localFree || r.call_type === 'TOLL_FREE'
                              ? 0
                              : pm + roundPercentHalfUpClient(pm, r.subscriber_markup_pct) + r.fixed_fee_centavos;
                          const callCount = data.ratedCallCounts?.[r.call_type] ?? 0;
                          return (
                            <tr
                              key={r.draftKey}
                              tabIndex={0}
                              onClick={() => setSelectedDraftKey(r.draftKey)}
                              onKeyDown={(e) => e.key === 'Enter' && setSelectedDraftKey(r.draftKey)}
                              className={`cursor-pointer ${
                                isSelected ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--glass-hover)]'
                              }`}
                            >
                              <td className="px-4 py-2.5 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                                {CALL_TYPE_LABELS[r.call_type] || r.call_type}
                                {localFree && (
                                  <span className="text-[11px] font-normal text-slate-500 dark:text-slate-400 ml-1.5">
                                    · Free in plan
                                  </span>
                                )}
                              </td>
                              <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">
                                <span>{r.rate_name}</span>
                                <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 ml-2">
                                  ({r.pattern})
                                </span>
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">{formatPhp(pm)}</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                {r.subscriber_markup_pct}%
                                {r.fixed_fee_centavos > 0 ? ` + ${formatPhp(r.fixed_fee_centavos)}` : ''}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                                {formatPhp(bm)}
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                                <span className="inline-flex items-center justify-end gap-2">
                                  <span>{callCount.toLocaleString()}</span>
                                  {canManageTariffs &&
                                    r.call_type === 'IDD' &&
                                    draftPatterns.filter((p) => p.call_type === 'IDD').length > 1 && (
                                      <button
                                        type="button"
                                        title={`Remove ${r.rate_name}`}
                                        aria-label={`Remove ${r.rate_name}`}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleRemoveIddProfile(r.draftKey);
                                        }}
                                        className="p-1 min-w-[30px] min-h-[30px] inline-flex items-center justify-center rounded-md text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
                                      </button>
                                    )}
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {/* 2-Column Grid: Edit <CallType> tariff + Price preview, <CallType> */}
              {selectedDraftRule && (
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
                  {/* Left: Edit Tariff Draft */}
                  <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                    <div className="px-4 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                          Edit {CALL_TYPE_LABELS[selectedDraftRule.call_type] || selectedDraftRule.call_type} tariff
                        </h2>
                        <p className="text-xs text-slate-600 dark:text-slate-400">
                          Edits stay in a draft until you save them
                          {selectedPlan && (
                            <>
                              {' · '}
                              <span
                                className={`font-medium ${
                                  tarDirty
                                    ? 'text-amber-700 dark:text-amber-300'
                                    : 'text-emerald-700 dark:text-emerald-400'
                                }`}
                              >
                                {tarDirty ? 'Unsaved changes' : 'All changes saved'}
                              </span>
                            </>
                          )}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            applyDraftRuleToSimulator(selectedDraftRule);
                            setTariffTab('sim');
                          }}
                          className="glass-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[11px] text-xs font-medium whitespace-nowrap"
                        >
                          <Play className="w-3 h-3" />
                          <span>Try in simulator</span>
                        </button>
                        {selectedPlan && canManageTariffs && (
                          <button
                            type="button"
                            onClick={() => {
                              setErrorMsg('');
                              setShowSaveTariffModal(true);
                            }}
                            className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] text-xs font-semibold whitespace-nowrap"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>{savingVersion ? 'Saving...' : 'Save tariff changes'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="p-4 space-y-4 text-xs flex-1">
                      <div className="glass-seg" role="group" aria-label="Call classification">
                        {TARIFF_CLASS_ORDER.filter((cls) => draftPatterns.some((p) => p.call_type === cls)).map((cls) => {
                          const matching = draftPatterns.filter((p) => p.call_type === cls);
                          const isPressed = selectedDraftRule.call_type === cls;
                          return (
                            <button
                              key={cls}
                              type="button"
                              aria-pressed={isPressed}
                              onClick={() => setSelectedDraftKey(matching[0].draftKey)}
                              className="glass-seg-btn text-slate-700 dark:text-slate-300"
                            >
                              {CALL_TYPE_LABELS[cls] || cls}
                            </button>
                          );
                        })}
                      </div>

                      {draftPatterns.filter((p) => p.call_type === selectedDraftRule.call_type).length > 1 && (
                        <label className="flex flex-col gap-1">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">Rule in classification</span>
                          <select
                            value={selectedDraftRule.draftKey}
                            onChange={(e) => setSelectedDraftKey(e.target.value)}
                            className="glass-input px-2.5 py-1.5 rounded-[11px]"
                          >
                            {draftPatterns
                              .filter((p) => p.call_type === selectedDraftRule.call_type)
                              .map((p) => (
                                <option key={p.draftKey} value={p.draftKey}>
                                  {p.rate_name} ({p.pattern}, priority {p.priority})
                                </option>
                              ))}
                          </select>
                        </label>
                      )}

                      <div>
                        <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-2">
                          What the provider charges (your cost)
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Initial charge (PHP)</span>
                            <CentavosInput
                              centavos={selectedDraftRule.initial_charge_centavos}
                              disabled={!canManageTariffs}
                              onChangeCentavos={(next) =>
                                updateDraftRule(selectedDraftRule.draftKey, { initial_charge_centavos: next })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Initial interval (s)</span>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              disabled={!canManageTariffs}
                              value={selectedDraftRule.initial_interval_sec}
                              onChange={(e) =>
                                updateDraftRule(selectedDraftRule.draftKey, {
                                  initial_interval_sec: Math.max(1, Math.round(parseFloat(e.target.value) || 1)),
                                })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Then per interval (PHP)</span>
                            <CentavosInput
                              centavos={selectedDraftRule.subsequent_charge_centavos}
                              disabled={!canManageTariffs}
                              onChangeCentavos={(next) =>
                                updateDraftRule(selectedDraftRule.draftKey, { subsequent_charge_centavos: next })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Interval length (s)</span>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              disabled={!canManageTariffs}
                              value={selectedDraftRule.subsequent_interval_sec}
                              onChange={(e) =>
                                updateDraftRule(selectedDraftRule.draftKey, {
                                  subsequent_interval_sec: Math.max(1, Math.round(parseFloat(e.target.value) || 1)),
                                })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Connection fee (PHP)</span>
                            <CentavosInput
                              centavos={selectedDraftRule.connection_fee_centavos}
                              disabled={!canManageTariffs}
                              onChangeCentavos={(next) =>
                                updateDraftRule(selectedDraftRule.draftKey, { connection_fee_centavos: next })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Minimum charge (PHP)</span>
                            <CentavosInput
                              centavos={selectedDraftRule.minimum_charge_centavos}
                              disabled={!canManageTariffs}
                              onChangeCentavos={(next) =>
                                updateDraftRule(selectedDraftRule.draftKey, { minimum_charge_centavos: next })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Free below (s)</span>
                            <input
                              type="number"
                              min={0}
                              step={1}
                              disabled={!canManageTariffs}
                              value={selectedDraftRule.min_duration_sec}
                              onChange={(e) =>
                                updateDraftRule(selectedDraftRule.draftKey, {
                                  min_duration_sec: Math.max(0, Math.round(parseFloat(e.target.value) || 0)),
                                })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                              Calls shorter than this are not billed
                            </span>
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Rounding</span>
                            <select
                              disabled={!canManageTariffs}
                              value={selectedDraftRule.rounding_mode}
                              onChange={(e) =>
                                updateDraftRule(selectedDraftRule.draftKey, {
                                  rounding_mode: e.target.value as 'ceil' | 'proportional',
                                })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px]"
                            >
                              <option value="ceil">Round up</option>
                              <option value="proportional">Exact seconds</option>
                            </select>
                          </label>
                        </div>
                      </div>

                      <div>
                        <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-2">
                          Your markup
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Markup (%)</span>
                            <input
                              type="number"
                              min={0}
                              max={300}
                              step="0.5"
                              disabled={!canManageTariffs}
                              value={selectedDraftRule.subscriber_markup_pct}
                              onChange={(e) =>
                                updateDraftRule(selectedDraftRule.draftKey, {
                                  subscriber_markup_pct: Math.max(0, Math.min(300, parseFloat(e.target.value) || 0)),
                                })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                              Added to the cost of each call
                            </span>
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">Fixed fee per call (PHP)</span>
                            <CentavosInput
                              centavos={selectedDraftRule.fixed_fee_centavos}
                              disabled={!canManageTariffs}
                              onChangeCentavos={(next) =>
                                updateDraftRule(selectedDraftRule.draftKey, { fixed_fee_centavos: next })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                              Added after the percentage
                            </span>
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-[11px] text-slate-600 dark:text-slate-400">VAT (%)</span>
                            <input
                              type="number"
                              min={0}
                              max={50}
                              step={1}
                              disabled={!canManageTariffs}
                              value={selectedDraftRule.tax_percent}
                              onChange={(e) =>
                                updateDraftRule(selectedDraftRule.draftKey, {
                                  tax_percent: Math.max(0, Math.min(50, Math.round(parseFloat(e.target.value) || 0))),
                                })
                              }
                              className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                            />
                            <span className="text-[11px] text-slate-500 dark:text-slate-400">
                              Applied to subscriber charge
                            </span>
                          </label>
                        </div>
                      </div>

                      <div className="glass-notice px-3 py-2.5 rounded-[12px] text-xs text-slate-700 dark:text-slate-300">
                        Billed price = provider cost + markup percentage + fixed fee (plus {selectedDraftRule.tax_percent}% VAT), rounded once per call in whole centavos.
                      </div>
                    </div>
                  </section>

                  {/* Right: Price preview for selected classification */}
                  <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                    <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                      <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Price preview, {CALL_TYPE_LABELS[selectedDraftRule.call_type] || selectedDraftRule.call_type}
                      </h2>
                      <p className="text-xs text-slate-600 dark:text-slate-400">
                        What different call lengths cost and bill under this tariff
                      </p>
                    </div>

                    <div
                      tabIndex={0}
                      role="region"
                      aria-label="Tariff rate simulation preview table"
                      className="overflow-x-auto flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                    >
                      <table className="w-full text-xs">
                        <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                          <tr>
                            <th className="text-left px-4 py-2.5 font-medium">Call length</th>
                            <th className="text-right px-3 py-2.5 font-medium">Cost</th>
                            <th className="text-right px-3 py-2.5 font-medium">Markup</th>
                            <th className="text-right px-3 py-2.5 font-medium">VAT ({selectedDraftRule.tax_percent}%)</th>
                            <th className="text-right px-4 py-2.5 font-medium">Billed price</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-line)]">
                          {MATRIX_DURATIONS.map((d) => {
                            const localFree =
                              selectedDraftRule.call_type === 'LOCAL' && selectedPlan?.local_calls_free === 1;
                            const calc = computeDraftRuleSample(selectedDraftRule, d.sec, Boolean(localFree));
                            return (
                              <tr key={d.label}>
                                <td className="px-4 py-2.5 font-mono tabular-nums text-slate-900 dark:text-slate-100">
                                  {d.label}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                  {formatPhp(calc.baseCostCentavos)}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                                  {formatPhp(calc.markupTotalCentavos)}
                                </td>
                                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                                  {formatPhp(calc.taxCentavos)}
                                </td>
                                <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                                  {formatPhp(calc.totalCentavos)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    <div className="p-4 border-t border-[var(--glass-line)] space-y-3">
                      {(() => {
                        const tokens = getChartTokens(darkMode, accentHue);
                        const localFree =
                          selectedDraftRule.call_type === 'LOCAL' && selectedPlan?.local_calls_free === 1;
                        const samples = MATRIX_DURATIONS.map((d) => ({
                          label: d.label,
                          ...computeDraftRuleSample(selectedDraftRule, d.sec, Boolean(localFree)),
                        }));
                        const curveOption = {
                          tooltip: {
                            trigger: 'axis' as const,
                            ...tokens.tooltip,
                            formatter: (
                              params: Array<{
                                axisValue?: string;
                                seriesName: string;
                                value: number;
                                color: string;
                              }>
                            ) => {
                              if (!Array.isArray(params) || params.length === 0) return '';
                              const heading = escapeHtml(params[0].axisValue ?? '');
                              const lines = params
                                .map(
                                  (p) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;font-size:11px;margin-top:2px">
                                    <span><span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${escapeHtml(p.color)};margin-right:6px"></span>${escapeHtml(p.seriesName)}</span>
                                    <strong style="font-family:'JetBrains Mono',monospace">₱${Number(p.value ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                                  </div>`
                                )
                                .join('');
                              return `<div style="font-weight:600;margin-bottom:4px">Duration: ${heading}</div>${lines}`;
                            },
                          },
                          ...(() => {
                            const layout = buildBarChartLayout(tokens, { top: 30, bottom: 12, left: 8, right: 12, legendFontSize: 10, maxLabelWidth: 64 });
                            return {
                              legend: layout.legend,
                              grid: layout.grid,
                              xAxis: {
                                type: 'category' as const,
                                data: samples.map((s) => s.label),
                                axisLine: { lineStyle: { color: tokens.axisLine } },
                                axisTick: { show: false },
                                axisLabel: { ...layout.xAxisLabel, fontFamily: 'JetBrains Mono' },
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
                              formatter: (v: number) => `₱${v}`,
                            },
                          },
                          series: [
                            {
                              name: 'Provider Cost',
                              type: 'line',
                              smooth: false,
                              symbolSize: 6,
                              lineStyle: { width: 2, type: 'dashed' as const, color: tokens.palette[2] },
                              itemStyle: { color: tokens.palette[2] },
                              data: samples.map((s) => Number((s.baseCostCentavos / 100).toFixed(2))),
                            },
                            {
                              name: 'Billed (incl. VAT)',
                              type: 'line',
                              smooth: false,
                              symbolSize: 6,
                              lineStyle: { width: 2.5, color: tokens.palette[0] },
                              itemStyle: { color: tokens.palette[0] },
                              areaStyle: {
                                color: {
                                  type: 'linear',
                                  x: 0,
                                  y: 0,
                                  x2: 0,
                                  y2: 1,
                                  colorStops: [
                                    { offset: 0, color: hexToRgba(tokens.palette[0], darkMode ? 0.25 : 0.2) },
                                    { offset: 1, color: hexToRgba(tokens.palette[0], 0.01) },
                                  ],
                                },
                              },
                              data: samples.map((s) => Number((s.totalCentavos / 100).toFixed(2))),
                            },
                          ],
                        };
                        return (
                          <EChartPanel
                            option={curveOption}
                            height={176}
                            dark={darkMode}
                            ariaLabel="Tariff rule sample cost curve"
                            summaryText={`Provider cost and billed total incl. VAT across ${samples.length} durations`}
                          />
                        );
                      })()}
                      <div className="glass-notice px-3 py-2.5 rounded-[12px] text-xs text-slate-700 dark:text-slate-300">
                        Enter the prices on your own provider bill, then set the markup the company wants to apply. The app does not depend on which provider carries the call.
                      </div>
                    </div>
                  </section>
                </div>
              )}

              {/* Version history */}
              <section className="glass-panel rounded-[18px] overflow-hidden">
                <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Version history</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Every saved version stays on record. Load an old one into the editor to bring prices back.
                  </p>
                </div>

                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Tariff version history table"
                  className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                >
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                      <tr>
                        <th className="text-left px-4 py-2.5 font-medium">Version</th>
                        <th className="text-left px-3 py-2.5 font-medium">Effective from</th>
                        <th className="text-left px-3 py-2.5 font-medium">Status</th>
                        <th className="text-left px-3 py-2.5 font-medium">Note</th>
                        <th className="text-left px-3 py-2.5 font-medium">Saved by</th>
                        <th className="text-left px-3 py-2.5 font-medium">Markups</th>
                        <th className="relative text-right px-4 py-2.5 font-medium"><span className="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-line)]">
                      {planVersions.map((v) => {
                        const vPatterns = data.patterns.filter((p) => p.rate_version_id === v.id);
                        const isScheduled = v.effective_status ? v.effective_status === 'scheduled' : v.effective_from > todayIso;
                        const isInForce = v.in_force ?? (!isScheduled && Boolean(v.is_active));
                        const isHistorical = v.effective_status === 'historical' || (!isScheduled && !isInForce && Boolean(v.is_active));
                        const statusText = isScheduled
                          ? 'Scheduled'
                          : isInForce
                            ? 'In force'
                            : isHistorical
                              ? 'Historical'
                              : 'Superseded';
                        const statusColor = isScheduled
                          ? 'text-sky-700 dark:text-sky-300'
                          : isInForce
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : isHistorical
                              ? 'text-amber-700 dark:text-amber-300'
                              : 'text-slate-500 dark:text-slate-400';
                        const markupSummary = ['LOCAL', 'NDD', 'MOBILE', 'IDD']
                          .map((k) => {
                            const match = vPatterns.find((p) => p.call_type === k);
                            return match ? `${CALL_TYPE_LABELS[k]} ${match.subscriber_markup_pct}%` : null;
                          })
                          .filter(Boolean)
                          .join(', ');
                        return (
                          <tr key={v.id} className="hover:bg-[var(--glass-hover)]">
                            <td className="px-4 py-2.5 font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                              {v.version_name}
                            </td>
                            <td className="px-3 py-2.5 font-mono tabular-nums whitespace-nowrap">{v.effective_from}</td>
                            <td className={`px-3 py-2.5 font-medium whitespace-nowrap ${statusColor}`}>
                              {statusText}
                            </td>
                            <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">
                              {v.note || 'Initial effective tariff'}
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="text-slate-900 dark:text-slate-100">{v.created_by || 'system'}</div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {formatShortDate(v.created_at)}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">{markupSummary || '—'}</td>
                            <td className="px-4 py-2.5 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => {
                                  const applyVersion = () => {
                                    const loaded = vPatterns.map(patternToDraft);
                                    setBaseVersionId(v.id);
                                    setDraftPatterns(loaded);
                                    setSelectedDraftKey(loaded[0]?.draftKey ?? '');
                                    setNotice(`${v.version_name} loaded into the editor. Save as new version to make these prices current.`);
                                  };
                                  if (tarDirty && canManageTariffs) {
                                    setPendingDiscardAction(() => applyVersion);
                                    return;
                                  }
                                  applyVersion();
                                }}
                                className="glass-btn-secondary px-2.5 py-1 rounded-[9px] text-xs font-medium whitespace-nowrap"
                              >
                                Load into editor
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="p-4 border-t border-[var(--glass-line)]">
                  <div className="glass-notice px-3 py-2.5 rounded-[12px] text-xs text-slate-700 dark:text-slate-300">
                    Stored in the SQLite database with full audit log entries. You can also export a configuration backup under Administration.
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* Sub-Tab 2: Dialing classifier */}
          {tariffTab === 'cls' && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
                {/* Left: Try a number */}
                <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Try a number</h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Rules depend on the PBX home area and on whether the digits include the trunk access code
                    </p>
                  </div>

                  <div className="p-4 space-y-4 text-xs flex-1">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">PBX home area</span>
                        <select
                          value={clsHomeArea}
                          onChange={(e) => setClsHomeArea(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        >
                          {(data.areaCodes ?? []).map((a) => (
                            <option key={a.area_code} value={a.area_code}>
                              {a.area_name} ({a.area_code})
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Input source</span>
                        <select
                          value={clsInputMode}
                          onChange={(e) => setClsInputMode(e.target.value as 'user' | 'smdr')}
                          className="glass-input px-2.5 py-1.5 rounded-[11px]"
                        >
                          <option value="user">User-dialed (needs access code 9)</option>
                          <option value="smdr">SMDR trunk digits (access code removed)</option>
                        </select>
                      </label>
                    </div>

                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Dialed number</span>
                      <input
                        type="text"
                        inputMode="tel"
                        autoComplete="off"
                        value={clsDialedNumber}
                        onChange={(e) => setClsDialedNumber(e.target.value)}
                        className="glass-input px-3 py-2 rounded-[11px] font-mono text-base"
                      />
                    </label>

                    <div className="flex flex-wrap items-center gap-2">
                      {(
                        [
                          ['Manila local', '982446888', null],
                          ['Cebu NDD', '90321234567', null],
                          ['Mobile', '909989448018', null],
                          ['IDD', '90012121234567', null],
                          ['Invalid in Manila', '91234567', '02'],
                        ] as Array<[string, string, string | null]>
                      ).map(([label, digits, forceHome]) => (
                        <button
                          key={label}
                          type="button"
                          onClick={() => {
                            setClsDialedNumber(digits);
                            setClsInputMode('user');
                            if (forceHome) setClsHomeArea(forceHome);
                          }}
                          className="glass-btn-secondary px-2.5 py-1 rounded-[9px] text-xs font-medium whitespace-nowrap"
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {clsResult && (
                      <div className="glass-subsurface border rounded-[14px] p-4 space-y-2.5">
                        <div className="flex flex-wrap items-start justify-between gap-4">
                          <div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">Classification</div>
                            <div className="text-base font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                              {(CALL_TYPE_LABELS[clsResult.destinationType] || clsResult.destinationType).toUpperCase()}
                            </div>
                          </div>
                          <div className="min-w-0">
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">Normalized digits</div>
                            <div className="text-base font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5 break-all">
                              {clsResult.normalizedDigits || '—'}
                            </div>
                          </div>
                          <span
                            className={`font-semibold ${
                              clsResult.destinationType === 'INVALID'
                                ? 'text-red-700 dark:text-red-400'
                                : 'text-emerald-700 dark:text-emerald-400'
                            }`}
                          >
                            {clsResult.destinationType === 'INVALID' ? 'Invalid' : 'Valid'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-700 dark:text-slate-300">
                          {clsResult.reason}
                          {clsResult.destinationType === 'INVALID'
                            ? ' An invalid number is not necessarily a failed call.'
                            : ''}
                        </p>
                      </div>
                    )}
                  </div>
                </section>

                {/* Right: Philippine area codes */}
                <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                  <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Philippine area codes
                    </h2>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      {(data.areaCodes ?? []).length} codes. The classifier uses them to tell local, national and invalid numbers apart.
                    </p>
                  </div>

                  <div className="px-4 py-3 border-b border-[var(--glass-line)] glass-subsurface text-xs">
                    <label className="flex flex-col gap-1">
                      <span className="text-[11px] text-slate-600 dark:text-slate-400">Find an area</span>
                      <input
                        type="search"
                        value={areaSearch}
                        onChange={(e) => setAreaSearch(e.target.value)}
                        placeholder="Code, city or province"
                        className="glass-input px-2.5 py-1.5 rounded-[11px]"
                      />
                    </label>
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Area code directory table"
                    className="overflow-auto max-h-[340px] flex-1 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                        <tr>
                          <th className="text-left px-4 py-2 font-medium">Area code</th>
                          <th className="text-left px-3 py-2 font-medium">Area</th>
                          <th className="text-right px-3 py-2 font-medium">Subscriber digits</th>
                          <th className="text-left px-4 py-2 font-medium">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {filteredAreas.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="px-4 py-6 text-center text-slate-500 dark:text-slate-400">
                              No area matches.
                            </td>
                          </tr>
                        ) : (
                          filteredAreas.map((a) => (
                            <tr key={a.area_code} className="hover:bg-[var(--glass-hover)]">
                              <td className="px-4 py-2 font-mono tabular-nums text-slate-900 dark:text-slate-100">
                                {a.area_code}
                              </td>
                              <td className="px-3 py-2">
                                <div className="text-slate-900 dark:text-slate-100">{a.area_name}</div>
                                <div className="text-[11px] text-slate-500 dark:text-slate-400">{a.region}</div>
                              </td>
                              <td className="px-3 py-2 text-right font-mono tabular-nums">{a.subscriber_length}</td>
                              <td className="px-4 py-2 text-slate-600 dark:text-slate-400 whitespace-nowrap">
                                {a.source_reference === 'Added in Admin' ? 'Added in Admin' : 'Reference'}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  <div className="p-4 border-t border-[var(--glass-line)] space-y-3 text-xs">
                    <div className="glass-notice px-3 py-2 rounded-[12px] text-slate-700 dark:text-slate-300">
                      Compiled from the NTC Numbering Plan (NTC Memorandum Order 10-10-2017). Metro Manila (02) numbers have 8 digits and provincial areas have 7.
                    </div>
                    {canManageAreas && (
                      <form onSubmit={handleAddAreaCode} className="flex flex-wrap items-end gap-2">
                        <label className="flex flex-col gap-1 w-24">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">Area code</span>
                          <input
                            type="text"
                            required
                            placeholder="033"
                            value={newAreaCode}
                            onChange={(e) => setNewAreaCode(e.target.value)}
                            className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono"
                          />
                        </label>
                        <label className="flex flex-col gap-1 flex-1 min-w-[140px]">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">Area name</span>
                          <input
                            type="text"
                            required
                            placeholder="Iloilo"
                            value={newAreaName}
                            onChange={(e) => setNewAreaName(e.target.value)}
                            className="glass-input px-2.5 py-1.5 rounded-[11px]"
                          />
                        </label>
                        <label className="flex flex-col gap-1 w-20">
                          <span className="text-[11px] text-slate-600 dark:text-slate-400">Digits</span>
                          <input
                            type="number"
                            min={6}
                            max={8}
                            required
                            value={newAreaDigits}
                            onChange={(e) => setNewAreaDigits(e.target.value)}
                            className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                          />
                        </label>
                        <button
                          type="submit"
                          disabled={addingAreaCode}
                          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-60"
                        >
                          {addingAreaCode ? 'Adding...' : 'Add area'}
                        </button>
                      </form>
                    )}
                  </div>
                </section>
              </div>
            </div>
          )}

          {/* Sub-Tab 3: Costing simulator */}
          {tariffTab === 'sim' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
              <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Inputs</h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Carrier-neutral rating engine. Money is calculated in whole centavos.
                  </p>
                </div>

                <div className="p-4 space-y-4 text-xs flex-1">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-slate-600 dark:text-slate-400">Start from a tariff</span>
                    <select
                      value={simRuleKey}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSimRuleKey(val);
                        const match = draftPatterns.find((p) => p.draftKey === val);
                        if (match) applyDraftRuleToSimulator(match);
                      }}
                      className="glass-input px-2.5 py-1.5 rounded-[11px]"
                    >
                      <option value="">Custom</option>
                      {draftPatterns.map((p) => (
                        <option key={p.draftKey} value={p.draftKey}>
                          {CALL_TYPE_LABELS[p.call_type] || p.call_type}: {p.rate_name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div>
                    <div className="flex justify-between text-xs mb-1">
                      <span className="text-slate-600 dark:text-slate-400">Connected duration</span>
                      <span className="font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                        {formatDurationCompact(simDuration)} ({simDuration}s)
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1800}
                      step={1}
                      value={simDuration}
                      onChange={(e) => setSimDuration(Number(e.target.value))}
                      aria-label="Connected duration in seconds"
                      className="w-full accent-[var(--accent-primary)]"
                    />
                  </div>

                  <div>
                    <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-2">
                      Provider cost
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Initial charge (PHP)</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={simInitCharge}
                          onChange={(e) => setSimInitCharge(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Initial interval (s)</span>
                        <input
                          type="number"
                          min={1}
                          step={1}
                          value={simInitInt}
                          onChange={(e) => setSimInitInt(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Then per interval (PHP)</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={simNextCharge}
                          onChange={(e) => setSimNextCharge(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Interval length (s)</span>
                        <input
                          type="number"
                          min={1}
                          step={1}
                          value={simNextInt}
                          onChange={(e) => setSimNextInt(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Connection fee (PHP)</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={simConnFee}
                          onChange={(e) => setSimConnFee(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Minimum charge (PHP)</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={simMinCharge}
                          onChange={(e) => setSimMinCharge(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="glass-seg" role="radiogroup" aria-label="Rounding mode">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={simRounding === 'ceil'}
                        aria-pressed={simRounding === 'ceil'}
                        onClick={() => setSimRounding('ceil')}
                        className="glass-seg-btn text-slate-700 dark:text-slate-300"
                      >
                        Round up to interval
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={simRounding === 'proportional'}
                        aria-pressed={simRounding === 'proportional'}
                        onClick={() => setSimRounding('proportional')}
                        className="glass-seg-btn text-slate-700 dark:text-slate-300"
                      >
                        Proportional
                      </button>
                    </div>

                    <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300">
                      <input type="checkbox" checked={simVat} onChange={(e) => setSimVat(e.target.checked)} />
                      <span>Include {selectedPlan?.tax_percent ?? 12}% VAT</span>
                    </label>
                  </div>

                  <div>
                    <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-2">
                      Company markup
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Markup (%)</span>
                        <input
                          type="number"
                          min={0}
                          max={300}
                          step="0.5"
                          value={simMarkup}
                          onChange={(e) => setSimMarkup(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-slate-600 dark:text-slate-400">Fixed fee per call (PHP)</span>
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={simFixedFee}
                          onChange={(e) => setSimFixedFee(e.target.value)}
                          className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                        />
                      </label>
                    </div>
                  </div>
                </div>
              </section>

              <section className="glass-panel rounded-[18px] overflow-hidden flex flex-col">
                <div className="px-4 py-3.5 border-b border-[var(--glass-line)]">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Result</h2>
                </div>

                <div className="p-4 space-y-4 text-xs flex-1">
                  {simResult && (
                    <>
                      <div className="glass-subsurface border rounded-[14px] p-4 flex flex-wrap items-center gap-6">
                        <div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">Billed price</div>
                          <div className="text-2xl font-bold font-mono tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5">
                            {formatPhp(simResult.subscriberChargeCentavos + simResult.taxCentavos)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">Cost</div>
                          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                            {formatPhp(simResult.baseCostCentavos)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">Connected duration</div>
                          <div className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                            {formatDurationCompact(simDuration)}{' '}
                            <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
                              ({simDuration} s)
                            </span>
                          </div>
                        </div>
                      </div>

                      {(() => {
                        const tokens = getChartTokens(darkMode, accentHue);
                        const markupOnly = Math.max(0, simResult.subscriberChargeCentavos - simResult.baseCostCentavos);
                        const simTotal = Math.max(1, simResult.subscriberChargeCentavos + simResult.taxCentavos);
                        const simSlices: DonutSliceItem[] = [
                          {
                            key: 'base',
                            label: 'Provider Cost',
                            value: simResult.baseCostCentavos,
                            displayValue: formatPhp(simResult.baseCostCentavos),
                            pct: (simResult.baseCostCentavos / simTotal) * 100,
                            color: tokens.palette[2],
                          },
                          {
                            key: 'markup',
                            label: 'Company Markup',
                            value: markupOnly,
                            displayValue: formatPhp(markupOnly),
                            pct: (markupOnly / simTotal) * 100,
                            color: tokens.palette[0],
                          },
                          {
                            key: 'tax',
                            label: 'VAT',
                            value: simResult.taxCentavos,
                            displayValue: formatPhp(simResult.taxCentavos),
                            pct: (simResult.taxCentavos / simTotal) * 100,
                            color: tokens.palette[3],
                          },
                        ];
                        return (
                          <div className="glass-subsurface border rounded-[14px] p-4">
                            <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 mb-2">
                              Charge Composition
                            </div>
                            <InteractiveRingDonut
                              items={simSlices}
                              defaultCenterPrimary={formatPhp(simResult.subscriberChargeCentavos + simResult.taxCentavos)}
                              defaultCenterSecondary="Total billed"
                              dark={darkMode}
                              accentHue={accentHue}
                              height={146}
                              ariaLabel="Simulated call charge composition donut chart"
                              emptyText="₱0.00 call charge"
                            />
                          </div>
                        );
                      })()}

                      <div className="glass-subsurface border rounded-[14px] p-4 space-y-2">
                        <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                          Calculation trace
                        </div>
                        <div className="divide-y divide-[var(--glass-line)]">
                          {(simResult.traceSteps ?? []).map(([stepLabel, stepVal], idx) => (
                            <div key={`${stepLabel}-${idx}`} className="py-1.5 flex items-center justify-between gap-4">
                              <span className="text-slate-700 dark:text-slate-300">{stepLabel}</span>
                              <span className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 shrink-0">
                                {stepVal}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </section>
            </div>
          )}
        </div>
      )}

      {showSaveTariffModal && selectedPlan && canManageTariffs && (
        <div
          role="presentation"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 backdrop-blur-xs p-4 overflow-y-auto ui-backdrop-enter"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !savingVersion) setShowSaveTariffModal(false);
          }}
        >
          <form
            ref={saveTariffDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="save-tariff-modal-title"
            tabIndex={-1}
            onSubmit={(e) => {
              e.preventDefault();
              if ((!tarDirty && !isEditingHistoricalVersion) || savingVersion || tarImpactLoading || Boolean(tarImpact?.closedPeriod)) {
                return;
              }
              void handleSaveNewVersion();
            }}
            className="glass-panel w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-[20px] p-5 shadow-2xl border border-[var(--glass-line)] space-y-4 text-xs ui-card-enter outline-none"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id="save-tariff-modal-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Save tariff changes
                  </h2>
                  <span
                    className={`text-[11px] font-medium ${
                      tarDirty ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-400'
                    }`}
                  >
                    {tarDirty ? 'Unsaved changes' : 'All changes saved'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                  Saves a new effective-dated version. Earlier calls keep their billed rate.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close save tariff dialog"
                disabled={savingVersion}
                onClick={() => setShowSaveTariffModal(false)}
                className="min-w-[28px] min-h-[28px] inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {errorMsg && (
              <div
                role="alert"
                className="rounded-[11px] border border-red-500/35 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:text-red-300"
              >
                {errorMsg}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-slate-600 dark:text-slate-400">Effective from</span>
                <input
                  type="text"
                  autoFocus
                  value={versionEffectiveFrom}
                  onChange={(e) => setVersionEffectiveFrom(e.target.value)}
                  placeholder="YYYY-MM-DD"
                  className="glass-input px-2.5 py-1.5 rounded-[11px] font-mono tabular-nums"
                />
              </label>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setVersionEffectiveFrom(todayIso)}
                  className="glass-btn-secondary px-2.5 py-1.5 rounded-[10px] font-medium whitespace-nowrap"
                >
                  Today
                </button>
                {openPeriod && (
                  <button
                    type="button"
                    onClick={() => setVersionEffectiveFrom(openPeriod.start_date)}
                    className="glass-btn-secondary px-2.5 py-1.5 rounded-[10px] font-medium whitespace-nowrap"
                  >
                    Period start
                  </button>
                )}
              </div>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-slate-600 dark:text-slate-400">Note for the history</span>
              <input
                type="text"
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                placeholder="For example: provider price increase or new IDD country rate"
                className="glass-input px-2.5 py-1.5 rounded-[11px]"
              />
            </label>

            <div className="glass-subsurface border rounded-[12px] px-3 py-2.5 text-[11px] text-slate-600 dark:text-slate-400" aria-live="polite">
              {!/^\d{4}-\d{2}-\d{2}$/.test(versionEffectiveFrom.trim()) ? (
                <span>Enter a date as YYYY-MM-DD to preview impact.</span>
              ) : tarImpactLoading ? (
                <span>Checking impact for {versionEffectiveFrom.trim()}...</span>
              ) : tarImpact?.closedPeriod ? (
                <span className="text-red-700 dark:text-red-400 font-medium">
                  Closed period · Billing periods through {tarImpact.lockedUntil} are final.
                </span>
              ) : tarImpact && tarImpact.changedCalls > 0 ? (
                <span>
                  <span className="font-medium text-amber-700 dark:text-amber-300">
                    {tarImpact.changedCalls} call(s) change
                  </span>{' '}
                  · {tarImpact.deltaTotalCentavos >= 0 ? 'up' : 'down'} by{' '}
                  <span className="font-mono tabular-nums">
                    {formatPhp(Math.abs(tarImpact.deltaTotalCentavos))}
                  </span>{' '}
                  from {versionEffectiveFrom.trim()}
                </span>
              ) : (
                <span>
                  <span className="font-medium text-emerald-700 dark:text-emerald-400">No price changes</span> · Active from {versionEffectiveFrom.trim()}
                </span>
              )}
              {activeVersion && (
                <div className="mt-0.5 text-slate-500 dark:text-slate-400">
                  In force today: {activeVersion.version_name} ({activeVersion.effective_from})
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="submit"
                disabled={(!tarDirty && !isEditingHistoricalVersion) || savingVersion || tarImpactLoading || Boolean(tarImpact?.closedPeriod)}
                className="glass-btn-primary px-3.5 py-2 rounded-[11px] font-semibold whitespace-nowrap disabled:opacity-50"
              >
                {savingVersion ? 'Saving version...' : 'Save as new version'}
              </button>
              <button
                type="button"
                disabled={savingVersion}
                onClick={() => {
                  setDraftPatterns(baseDraftRules);
                  setSelectedDraftKey(baseDraftRules[0]?.draftKey ?? '');
                  setErrorMsg('');
                  setNotice('Changes discarded.');
                  setShowSaveTariffModal(false);
                }}
                className="glass-btn-secondary px-3 py-2 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
              >
                Discard
              </button>
              <button
                type="button"
                disabled={savingVersion}
                onClick={() => {
                  setDraftPatterns(DEFAULT_DRAFT_TEMPLATES.map((t) => ({ ...t })));
                  setSelectedDraftKey(DEFAULT_DRAFT_TEMPLATES[0].draftKey);
                  setErrorMsg('');
                  setNotice('Draft reset to the example defaults. Save as new version to keep it.');
                }}
                className="px-2.5 py-2 rounded-[11px] font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 whitespace-nowrap disabled:opacity-50"
              >
                Reset defaults
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={confirmDeletePlan !== null}
        title={confirmDeletePlan ? `Delete tariff plan "${confirmDeletePlan.name}"?` : 'Delete tariff plan?'}
        description="This permanently removes the tariff plan and all of its rate versions. Calls already locked in closed billing periods keep their billed totals."
        confirmLabel="Delete plan"
        variant="danger"
        busy={deletingPlan}
        onCancel={() => setConfirmDeletePlan(null)}
        onConfirm={() => {
          if (confirmDeletePlan) void handleDeletePlan(confirmDeletePlan);
        }}
      />

      <ConfirmDialog
        open={confirmRerateOpen}
        title="Re-rate all open-period calls?"
        description="This recalculates cost and billed price for every call in open billing periods using the active tariff plans. Locked billing periods are not changed."
        confirmLabel="Re-rate open calls"
        variant="danger"
        busy={rerating}
        onCancel={() => setConfirmRerateOpen(false)}
        onConfirm={() => void handleRerate(false)}
      />

      <ConfirmDialog
        open={pendingDiscardAction !== null}
        title="Discard unsaved tariff changes?"
        description="Switching plans or loading another version will discard your unsaved draft edits."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        variant="danger"
        onCancel={() => setPendingDiscardAction(null)}
        onConfirm={() => {
          const action = pendingDiscardAction;
          setPendingDiscardAction(null);
          action?.();
        }}
      />
    </div>
  );
}

