import { ArrowUpRight, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EChartPanel, escapeHtml, getChartTokens, hexToRgba } from './EChartPanel.tsx';
import { apiFetch, formatDuration, formatPhp } from '../lib/api.ts';
import type { CallFilterPreset, UiThemeSettings, UserRole } from '../types/smdr.ts';

interface DepartmentOption {
  id: number;
  name: string;
}

interface TopSeriesItem {
  key: string;
  extension: string;
  label: string | null;
  totalCalls: number;
}

interface HourlyPoint {
  hour: number;
  label: string;
  totalCalls: number;
  billableCalls: number;
  nonBillableCalls: number;
  answeredCalls: number;
  unansweredCalls: number;
  totalDurationSec: number;
  durationMinutes: number;
  billableDurationSec: number;
  nonBillableDurationSec: number;
  billableDurationMinutes: number;
  nonBillableDurationMinutes: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  subscriberChargePhp: number;
  billableChargeCentavos: number;
  nonBillableChargeCentavos: number;
  billableChargePhp: number;
  nonBillableChargePhp: number;
  [key: string]: number | string;
}

interface ExtensionPoint {
  extension: string;
  label: string | null;
  departmentName: string;
  totalCalls: number;
  billableCalls: number;
  answeredCalls: number;
  unansweredCalls: number;
  totalDurationSec: number;
  billableDurationSec: number;
  nonBillableDurationSec: number;
  durationMinutes: number;
  baseCostCentavos: number;
  subscriberChargeCentavos: number;
  subscriberChargePhp: number;
  peakHour: number | null;
}

interface VolumeTrendsResponse {
  period: {
    id: number;
    period_code: string;
    start_date: string;
    end_date: string;
    status: string;
  } | null;
  filters: {
    departmentId: number | 'unassigned' | null;
    extension: string | null;
    metric: TrendMetric;
  };
  summary: {
    totalCalls: number;
    billableCalls: number;
    answeredCalls: number;
    unansweredCalls: number;
    totalDurationSec: number;
    billableDurationSec: number;
    nonBillableDurationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    billableChargeCentavos: number;
    nonBillableChargeCentavos: number;
    activeExtensions: number;
    peakHour: number | null;
    peakHourCalls: number;
    peakHourValue: number;
    busiestExtension: string | null;
    busiestExtensionCalls: number;
    busiestExtensionValue: number;
  };
  topSeries: TopSeriesItem[];
  hourly: HourlyPoint[];
  extensions: ExtensionPoint[];
}

type TrendMetric = 'calls' | 'minutes' | 'charge';
type TrendStackMode = 'extension' | 'billing';

export interface CallVolumeTrendsPanelProps {
  periodId: number;
  periodLabel: string;
  refreshVersion: number;
  departments: DepartmentOption[];
  darkMode?: boolean;
  accentHue?: UiThemeSettings['accentHue'];
  userRole?: UserRole;
  userDepartmentId?: number | null;
  onNavigateCalls?: (preset: CallFilterPreset) => void;
}

function isDeptScopedRole(role?: UserRole, departmentId?: number | null): boolean {
  return (
    role === 'Department Manager' ||
    role === 'Supervisor' ||
    role === 'Employee' ||
    (role === 'Billing Administrator' && departmentId != null)
  );
}

function formatHourRange(hour: number | null): string {
  if (hour === null || hour < 0 || hour > 23) return '—';
  const start = `${String(hour).padStart(2, '0')}:00`;
  const end = `${String((hour + 1) % 24).padStart(2, '0')}:00`;
  return `${start}–${end}`;
}

function formatMetricValue(metric: TrendMetric, value: number): string {
  if (metric === 'minutes') return formatDuration(Math.round(value));
  if (metric === 'charge') return formatPhp(Math.round(value));
  return `${value.toLocaleString()} call${value === 1 ? '' : 's'}`;
}

export function CallVolumeTrendsPanel({
  periodId,
  periodLabel,
  refreshVersion,
  departments,
  darkMode = false,
  accentHue = 'teal',
  userRole,
  userDepartmentId = null,
  onNavigateCalls,
}: CallVolumeTrendsPanelProps) {
  const deptScoped = isDeptScopedRole(userRole, userDepartmentId);
  const [departmentFilter, setDepartmentFilter] = useState<string>('');
  const [extSelection, setExtSelection] = useState<{
    periodId: number;
    departmentFilter: string;
    extension: string;
  }>({ periodId, departmentFilter: '', extension: '' });
  const [showAllPeriodKey, setShowAllPeriodKey] = useState<string | null>(null);
  const [metric, setMetric] = useState<TrendMetric>('calls');
  const [stackMode, setStackMode] = useState<TrendStackMode>('extension');
  const [retryTick, setRetryTick] = useState(0);
  const [data, setData] = useState<VolumeTrendsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');

  const selectedExtension =
    extSelection.periodId === periodId && extSelection.departmentFilter === departmentFilter
      ? extSelection.extension
      : '';
  const periodDeptKey = `${periodId}:${departmentFilter}`;
  const showAllExtensions = showAllPeriodKey === periodDeptKey;

  function setSelectedExtension(nextExt: string) {
    setExtSelection({ periodId, departmentFilter, extension: nextExt });
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setErrorMsg('');

    const qs = new URLSearchParams();
    qs.set('periodId', String(periodId));
    qs.set('metric', metric);
    if (!deptScoped && departmentFilter !== '') {
      qs.set('departmentId', departmentFilter);
    }
    if (selectedExtension !== '') {
      qs.set('extension', selectedExtension);
    }

    apiFetch<VolumeTrendsResponse>(`/api/v1/accounting/volume-trends?${qs.toString()}`, {
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setData(null);
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load call volume trends.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [periodId, refreshVersion, metric, departmentFilter, selectedExtension, deptScoped, retryTick]);

  const tokens = useMemo(() => getChartTokens(darkMode, accentHue), [darkMode, accentHue]);

  const accentBarColor = darkMode ? tokens.accentBright : tokens.accentPrimary;

  const seriesPalette = useMemo(
    () => [...tokens.palette, darkMode ? '#94a3b8' : '#64748b'],
    [tokens.palette, darkMode]
  );

  const hourlyOption = useMemo(() => {
    const hourly = data?.hourly ?? [];
    const topSeries = data?.topSeries ?? [];
    const labels = hourly.map((h) => h.label);
    const suffix = metric === 'minutes' ? '_min' : metric === 'charge' ? '_php' : '';

    const series =
      stackMode === 'billing'
        ? [
            {
              name: 'Billable',
              type: 'bar',
              stack: 'total',
              barMaxWidth: 26,
              itemStyle: { color: accentBarColor, borderRadius: [0, 0, 0, 0] },
              data: hourly.map((h) =>
                metric === 'minutes'
                  ? Number(h.billableDurationMinutes.toFixed(2))
                  : metric === 'charge'
                    ? Number(h.billableChargePhp.toFixed(2))
                    : h.billableCalls
              ),
            },
            {
              name: 'Non-billable',
              type: 'bar',
              stack: 'total',
              barMaxWidth: 26,
              itemStyle: { color: darkMode ? '#475569' : '#cbd5e1', borderRadius: [4, 4, 0, 0] },
              data: hourly.map((h) =>
                metric === 'minutes'
                  ? Number(h.nonBillableDurationMinutes.toFixed(2))
                  : metric === 'charge'
                    ? Number(h.nonBillableChargePhp.toFixed(2))
                    : h.nonBillableCalls
              ),
            },
          ]
        : topSeries.map((s, idx) => ({
            name: s.label ? `${s.extension} (${s.label})` : s.extension,
            type: 'bar',
            stack: 'total',
            barMaxWidth: 26,
            itemStyle: {
              color: seriesPalette[idx % seriesPalette.length],
              borderRadius: idx === topSeries.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0],
            },
            data: hourly.map((h) => {
              const raw = Number(h[`${s.key}${suffix}`] ?? 0);
              return metric === 'calls' ? raw : Number(raw.toFixed(2));
            }),
          }));

    return {
      animationDuration: 320,
      grid: { left: 50, right: 16, top: 34, bottom: 28 },
      legend: {
        top: 0,
        right: 0,
        itemWidth: 10,
        itemHeight: 10,
        icon: 'roundRect',
        textStyle: { color: tokens.textSecondary, fontSize: 11 },
      },
      tooltip: {
        ...tokens.tooltip,
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: hexToRgba(accentBarColor, 0.08) } },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [];
          if (items.length === 0) return '';
          const idx = (items[0] as { dataIndex?: number }).dataIndex ?? 0;
          const bucket = hourly[idx];
          if (!bucket) return '';
          const lines = items
            .filter((it) => Number((it as { value?: number }).value ?? 0) > 0)
            .map((it) => {
              const row = it as { seriesName?: string; color?: string; value?: number };
              const val =
                metric === 'minutes'
                  ? `${Number(row.value ?? 0).toFixed(1)} min`
                  : metric === 'charge'
                    ? `₱${Number(row.value ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    : `${Number(row.value ?? 0).toLocaleString()} calls`;
              return `<div style="display:flex;justify-content:space-between;gap:14px;margin-top:2px;">
                <span><span style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:${escapeHtml(row.color)};"></span>${escapeHtml(row.seriesName)}</span>
                <strong style="font-variant-numeric:tabular-nums;">${escapeHtml(val)}</strong>
              </div>`;
            })
            .join('');
          return `<div>
            <div style="font-weight:700;margin-bottom:4px;">${escapeHtml(formatHourRange(bucket.hour))}</div>
            <div style="font-size:11px;opacity:0.78;margin-bottom:4px;">
              ${bucket.totalCalls.toLocaleString()} calls · ${escapeHtml(formatDuration(bucket.totalDurationSec))} · ${escapeHtml(formatPhp(bucket.subscriberChargeCentavos))}
            </div>
            ${lines}
          </div>`;
        },
      },
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: tokens.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: tokens.textSecondary, fontSize: 10, interval: 1 },
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: tokens.gridLine } },
        axisLabel: {
          color: tokens.textSecondary,
          fontSize: 10,
          formatter: (val: number) =>
            metric === 'charge' ? `₱${val}` : metric === 'minutes' ? `${val}m` : String(val),
        },
      },
      series,
    };
  }, [data, metric, stackMode, tokens, seriesPalette, darkMode, accentBarColor]);

  const summary = data?.summary;
  const extensions = data?.extensions ?? [];
  const hasFilters = departmentFilter !== '' || selectedExtension !== '';

  const visibleExtensions = showAllExtensions ? extensions : extensions.slice(0, 50);

  function drillIntoCalls(extension?: string) {
    if (!onNavigateCalls) return;
    const isUnassignedDept = departmentFilter === 'unassigned';
    const deptObj =
      departmentFilter && !isUnassignedDept
        ? departments.find((d) => String(d.id) === departmentFilter)
        : undefined;
    const hasSpecificExt = Boolean(extension && extension !== 'Unassigned');
    onNavigateCalls({
      view: 'calls',
      billingPeriodId: periodId,
      periodLabel,
      departmentId: isUnassignedDept ? 'unassigned' : deptObj?.id,
      departmentName: isUnassignedDept ? 'Unassigned department' : deptObj?.name,
      search: hasSpecificExt ? extension : undefined,
      searchField: hasSpecificExt ? 'ext' : undefined,
      searchOp: hasSpecificExt ? 'exact' : undefined,
    });
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="glass-panel p-4 rounded-[18px] flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="glass-seg" role="group" aria-label="Trend metric">
            {(
              [
                ['calls', 'Calls'],
                ['minutes', 'Duration'],
                ['charge', 'Charge'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={metric === id}
                onClick={() => setMetric(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>

          <div className="glass-seg" role="group" aria-label="Bar breakdown">
            {(
              [
                ['extension', 'By Extension'],
                ['billing', 'Billable Split'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={stackMode === id}
                onClick={() => setStackMode(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!deptScoped && (
            <select
              aria-label="Filter trends by department"
              value={departmentFilter}
              onChange={(e) => {
                setDepartmentFilter(e.target.value);
                setSelectedExtension('');
              }}
              className="glass-input px-3 py-1.5 text-xs rounded-[11px] font-medium"
            >
              <option value="">All departments</option>
              <option value="unassigned">Unassigned department</option>
              {departments.map((d) => (
                <option key={d.id} value={String(d.id)}>
                  {d.name}
                </option>
              ))}
            </select>
          )}

          {selectedExtension && (
            <button
              type="button"
              onClick={() => setSelectedExtension('')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px]"
            >
              <span>Ext {selectedExtension}</span>
              <span aria-hidden="true">×</span>
            </button>
          )}

          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setDepartmentFilter('');
                setSelectedExtension('');
              }}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px]"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="glass-panel rounded-[14px] px-4 py-3 text-xs text-rose-700 dark:text-rose-300 border-rose-400/40 flex flex-wrap items-center justify-between gap-2"
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setRetryTick((n) => n + 1)}
            className="glass-btn-secondary px-2.5 py-1 text-[11px] font-medium rounded-[9px] shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <div className="glass-panel rounded-[16px] p-3.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Total Calls</div>
          <div className="text-lg font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {summary ? summary.totalCalls.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
            {summary ? `${summary.billableCalls.toLocaleString()} billable` : 'Loading...'}
          </div>
        </div>

        <div className="glass-panel rounded-[16px] p-3.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Talk Duration</div>
          <div className="text-lg font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {summary ? formatDuration(summary.totalDurationSec) : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
            {summary ? `${formatDuration(summary.billableDurationSec)} billed` : 'Loading...'}
          </div>
        </div>

        <div className="glass-panel rounded-[16px] p-3.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Internal Charge</div>
          <div className="text-lg font-bold font-display tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-1">
            {summary ? formatPhp(summary.subscriberChargeCentavos) : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
            {summary ? `Cost ${formatPhp(summary.baseCostCentavos)}` : 'Loading...'}
          </div>
        </div>

        <div className="glass-panel rounded-[16px] p-3.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Active Extensions</div>
          <div className="text-lg font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {summary ? summary.activeExtensions.toLocaleString() : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
            {summary ? `${summary.answeredCalls.toLocaleString()} answered` : 'Loading...'}
          </div>
        </div>

        <div className="glass-panel rounded-[16px] p-3.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Peak Hour</div>
          <div className="text-lg font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {summary ? formatHourRange(summary.peakHour) : '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5 truncate">
            {summary && summary.peakHour !== null ? formatMetricValue(metric, summary.peakHourValue) : 'No traffic'}
          </div>
        </div>

        <div className="glass-panel rounded-[16px] p-3.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">Busiest Extension</div>
          <div className="text-lg font-bold font-display tabular-nums text-slate-900 dark:text-slate-100 mt-1 truncate">
            {summary?.busiestExtension ?? '—'}
          </div>
          <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums mt-0.5 truncate">
            {summary?.busiestExtension ? formatMetricValue(metric, summary.busiestExtensionValue) : 'No traffic'}
          </div>
        </div>
      </div>

      {/* Hourly Chart */}
      <section className="glass-panel rounded-[18px] p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Hourly Volume Distribution ({periodLabel})
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              {selectedExtension
                ? `Filtered to extension ${selectedExtension}. Click Reset or another row below to compare.`
                : 'Showing local controller hours. Select an extension below to isolate its hourly pattern.'}
            </p>
          </div>
          {onNavigateCalls && (summary?.totalCalls ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => drillIntoCalls(selectedExtension || undefined)}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
            >
              <span>Inspect calls</span>
              <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        {loading && !data ? (
          <div className="h-[280px] rounded-[14px] glass-subsurface animate-pulse" aria-busy="true" />
        ) : (summary?.totalCalls ?? 0) === 0 ? (
          <div className="h-[220px] rounded-[14px] glass-subsurface border border-dashed border-[var(--glass-line-2)] flex flex-col items-center justify-center text-center p-6">
            <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              No calls recorded for this selection
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-md">
              Try switching billing periods or clearing the department/extension filter.
            </p>
          </div>
        ) : (
          <div
            className={`h-[280px] w-full transition-opacity ${loading ? 'opacity-60' : 'opacity-100'}`}
            aria-busy={loading}
          >
            <EChartPanel
              option={hourlyOption}
              height={280}
              dark={darkMode}
              ariaLabel={`Hourly call volume chart by ${metric} for ${periodLabel}`}
            />
          </div>
        )}
      </section>

      {/* Extension Breakdown Table */}
      <section className="glass-panel rounded-[18px] overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Extension Activity Ranking</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Click any extension row to isolate its hourly trend above.
            </p>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {extensions.length.toLocaleString()} extension{extensions.length === 1 ? '' : 's'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <caption className="sr-only">Extension activity ranking for {periodLabel}</caption>
            <thead className="glass-subsurface border-b border-[var(--glass-line)] text-slate-600 dark:text-slate-400">
              <tr>
                <th scope="col" className="text-left px-4 py-2.5 font-medium">Extension / Owner</th>
                <th scope="col" className="text-left px-3 py-2.5 font-medium">Department</th>
                <th scope="col" className="text-right px-3 py-2.5 font-medium">Calls</th>
                <th scope="col" className="text-right px-3 py-2.5 font-medium">Billable</th>
                <th scope="col" className="text-right px-3 py-2.5 font-medium">Talk Time</th>
                <th scope="col" className="text-right px-3 py-2.5 font-medium">Peak Hour</th>
                <th scope="col" className="text-right px-3 py-2.5 font-medium">Charge</th>
                {onNavigateCalls && (
                  <th scope="col" className="text-right px-4 py-2.5 font-medium">Drill-down</th>
                )}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--glass-line)]">
              {extensions.length === 0 ? (
                <tr>
                  <td
                    colSpan={onNavigateCalls ? 8 : 7}
                    className="px-4 py-6 text-center text-slate-500 dark:text-slate-400"
                  >
                    {loading ? 'Loading extension rankings…' : 'No extension activity in this billing period.'}
                  </td>
                </tr>
              ) : (
                visibleExtensions.map((ext) => {
                  const isSelected = selectedExtension === ext.extension;
                  return (
                    <tr
                      key={ext.extension}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-[var(--accent-soft)]'
                          : 'hover:bg-white/40 dark:hover:bg-white/5'
                      }`}
                      onClick={() => setSelectedExtension(isSelected ? '' : ext.extension)}
                    >
                      <td className="px-4 py-2.5">
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedExtension(isSelected ? '' : ext.extension);
                          }}
                          className="text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-primary)] rounded-md px-0.5 -mx-0.5"
                        >
                          <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                            {ext.extension}
                          </div>
                          {ext.label && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[200px]">
                              {ext.label}
                            </div>
                          )}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 text-slate-700 dark:text-slate-300">{ext.departmentName}</td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900 dark:text-slate-100">
                        {ext.totalCalls.toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {ext.billableCalls.toLocaleString()}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {formatDuration(ext.totalDurationSec)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                        {formatHourRange(ext.peakHour)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]">
                        {formatPhp(ext.subscriberChargeCentavos)}
                      </td>
                      {onNavigateCalls && (
                        <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => drillIntoCalls(ext.extension)}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap"
                          >
                            <span>View</span>
                            <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {extensions.length > 50 && (
          <div className="px-5 py-2.5 border-t border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
            <span className="tabular-nums">
              Showing {visibleExtensions.length.toLocaleString()} of {extensions.length.toLocaleString()} extensions
            </span>
            <button
              type="button"
              onClick={() => setShowAllPeriodKey(showAllExtensions ? null : periodDeptKey)}
              className="font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline"
            >
              {showAllExtensions ? 'Show top 50' : `Show all ${extensions.length.toLocaleString()}`}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
