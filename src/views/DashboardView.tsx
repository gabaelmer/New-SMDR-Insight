import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Pause,
  Play,
  RefreshCw,
  Server,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { InteractiveRingDonut, SparklineMetricTile, type DonutSliceItem } from '../components/AnalyticsCharts.tsx';
import { EChartPanel, escapeHtml, getChartTokens, hexToRgba } from '../components/EChartPanel.tsx';
import { Notice } from '../components/Notice.tsx';
import { apiFetch, formatDuration, formatPhp, formatTimestamp, getLocalIsoDate } from '../lib/api.ts';
import type { CallFilterPreset, UiThemeSettings, UserRole } from '../types/smdr.ts';

interface DashboardData {
  kpis: {
    totalCalls: number;
    outboundCalls: number;
    inboundCalls: number;
    internalCalls: number;
    answeredCalls?: number;
    unansweredCalls: number;
    unratedCalls: number;
    totalDurationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    asrPct?: number;
    avgCallCostCentavos?: number;
    avgDurationSec?: number;
  };
  byDestination: Array<{
    name: string;
    count: number;
    durationSec?: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos?: number;
  }>;
  byHour: Array<{
    hour: string;
    totalCalls?: number;
    outbound: number;
    inbound: number;
    internal: number;
    answered?: number;
    activeExtensions?: number;
    baseCostCentavos?: number;
    costCentavos: number;
    baselineCostCentavos?: number;
    baselineCalls?: number;
  }>;
  byDay?: Array<{
    date: string;
    totalCalls?: number;
    outbound: number;
    inbound: number;
    internal: number;
    answered?: number;
    activeExtensions?: number;
    baseCostCentavos?: number;
    chargeCentavos: number;
    baselineCentavos?: number;
    baselineCalls?: number;
  }>;
  byDepartment: Array<{
    departmentId?: number | null;
    name: string;
    calls: number;
    answeredCalls?: number;
    baseCostCentavos?: number;
    chargeCentavos: number;
    taxCentavos?: number;
  }>;
  deptSpendLimitCentavos?: number | null;
  trunkGroups?: Array<{
    id: number;
    groupCode: string;
    name: string;
    trunkType: string;
    calls: number;
    durationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
  }>;
  topExtensions: Array<{
    pbxId: number;
    pbxName: string;
    extension: string;
    extensionDisplay?: string;
    employeeName: string;
    calls: number;
    durationSec: number;
    chargeCentavos: number;
  }>;
  controllers: Array<{
    id: number;
    name: string;
    siteName: string;
    ipAddress: string;
    smdrPort: number;
    status: string;
    enabled?: number;
    parserProfile: string;
    lastDetectedProfile?: string | null;
    recordsReceived: number;
    errorCount: number;
    lastRecordAt: string | null;
  }>;
  openQuarantine: number;
  openAlerts: number;
  keyMetrics?: {
    answeredCalls: number;
    asrPct: number;
    avgCallCostCentavos: number;
    callsDeltaPct: number | null;
    answeredDeltaPct: number | null;
    asrDeltaPct: number | null;
    avgCostDeltaPct: number | null;
    chargeDeltaPct: number | null;
    sparklines: {
      labels: string[];
      calls: number[];
      answered: number[];
      asr: number[];
      avgCostCentavos: number[];
      chargeCentavos: number[];
    };
  };
  health?: {
    scorePct: number;
    statusLabel: 'Normal' | 'Attention' | 'Degraded';
    enabledCount: number;
    connectedCount: number;
    totalControllers: number;
    totalRaw: number;
    parsedRaw: number;
    parsedPct: number;
    ratedPct: number;
    unresolvedQuarantine: number;
    unratedCalls: number;
    unansweredCalls: number;
    lastRecordAt: string | null;
  };
  monthlyTrend?: Array<{
    month: string;
    label: string;
    activeExtensions: number;
    calls: number;
    answeredCalls: number;
    chargeCentavos: number;
    momPct: number | null;
  }>;
  recentFeed?: Array<{
    id: number;
    startedAt: string;
    direction: string;
    destinationType: string;
    callingParty: string;
    calledParty: string;
    callingPartyDisplay?: string;
    calledPartyDisplay?: string;
    thirdPartyDisplay?: string | null;
    normalizedNumber: string | null;
    extensionNumber: string | null;
    extensionDisplay?: string | null;
    employeeName: string;
    departmentName: string;
    trunkLabel: string;
    durationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    outcome: string;
    billingStatus: string;
  }>;
  simulator: { listening: boolean; port: number; connectedClients: number };
}

interface DashboardViewProps {
  siteFilter: string;
  darkMode: boolean;
  accentHue?: UiThemeSettings['accentHue'];
  userRole?: UserRole;
  onNavigate: (tab: string, preset?: CallFilterPreset) => void;
  onAlertsChanged?: () => void;
}

type DateWindow = 'all' | 'today' | '7d' | '30d';

function getDateWindowRange(windowId: DateWindow): { startDate?: string; endDate?: string } {
  if (windowId === 'all') return {};
  const now = new Date();
  const endDate = getLocalIsoDate(now);
  const start = new Date(now);
  if (windowId === '7d') start.setDate(start.getDate() - 6);
  if (windowId === '30d') start.setDate(start.getDate() - 29);
  return { startDate: getLocalIsoDate(start), endDate };
}

function formatCompactCount(val: number): string {
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 10_000) return `${(val / 1_000).toFixed(1)}K`;
  return val.toLocaleString();
}

function formatCompactPhp(centavos: number): string {
  const php = centavos / 100;
  if (php >= 1_000_000) return `₱${(php / 1_000_000).toFixed(2)}M`;
  if (php >= 10_000) return `₱${(php / 1_000).toFixed(1)}K`;
  return formatPhp(centavos);
}

function formatSignedDelta(delta: number | null | undefined, suffix = '%'): string | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return null;
  const rounded = Math.round(delta * 10) / 10;
  if (rounded === 0) return `0.0${suffix}`;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1)}${suffix}`;
}

function getDeltaDirection(formatted: string | null): 'up' | 'down' | 'flat' | undefined {
  if (!formatted) return undefined;
  if (formatted.startsWith('+')) return 'up';
  if (formatted.startsWith('-')) return 'down';
  return 'flat';
}

export function DashboardView({
  siteFilter,
  darkMode,
  accentHue = 'teal',
  userRole,
  onNavigate,
  onAlertsChanged,
}: DashboardViewProps) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [dateWindow, setDateWindow] = useState<DateWindow>('all');
  const [volumeMode, setVolumeMode] = useState<'day' | 'hour'>('day');
  const [heroMetric, setHeroMetric] = useState<'charge' | 'calls'>('charge');
  const [monthlyMetric, setMonthlyMetric] = useState<'extensions' | 'charge'>('extensions');
  const [livePolling, setLivePolling] = useState(false);
  const [feedExpanded, setFeedExpanded] = useState(false);
  const [simMenuOpen, setSimMenuOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [simRunning, setSimRunning] = useState(false);
  const [simNotice, setSimNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string>('');
  const loadSeqRef = useRef(0);
  const dashboardMountedRef = useRef(true);
  const burstRefreshTimerRef = useRef<number | null>(null);
  const simMenuRef = useRef<HTMLDivElement | null>(null);
  const simTriggerRef = useRef<HTMLButtonElement | null>(null);

  const loadDashboard = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (!silent) {
        setLoading(true);
        setErrorMsg('');
      }
      try {
        const qs = new URLSearchParams();
        if (siteFilter !== 'all') qs.set('siteId', siteFilter);
        const { startDate, endDate } = getDateWindowRange(dateWindow);
        if (startDate) qs.set('startDate', startDate);
        if (endDate) qs.set('endDate', endDate);
        const query = qs.toString() ? `?${qs.toString()}` : '';
        const res = await apiFetch<DashboardData>(`/api/v1/dashboard/summary${query}`);
        if (!dashboardMountedRef.current || seq !== loadSeqRef.current) return;
        setData(res);
        setErrorMsg('');
        const now = new Date();
        setLastUpdatedAt(
          `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
        );
      } catch (err) {
        if (!dashboardMountedRef.current || seq !== loadSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load dashboard summary');
      } finally {
        if (dashboardMountedRef.current && seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [siteFilter, dateWindow]
  );

  useEffect(() => {
    loadDashboard(false);
  }, [loadDashboard]);

  useEffect(() => {
    if (!livePolling) return;
    let cancelled = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (cancelled || document.hidden) return;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      timerId = window.setTimeout(async () => {
        timerId = null;
        if (cancelled || document.hidden) return;
        await loadDashboard(true);
        scheduleNext();
      }, 5000);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
      } else {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
        void loadDashboard(true).finally(() => scheduleNext());
      }
    };

    scheduleNext();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [livePolling, loadDashboard]);

  useEffect(() => {
    if (!simMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (simMenuRef.current && !simMenuRef.current.contains(e.target as Node)) {
        setSimMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSimMenuOpen(false);
        simTriggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    const firstItem = simMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    firstItem?.focus();
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [simMenuOpen]);

  useEffect(() => {
    dashboardMountedRef.current = true;
    return () => {
      dashboardMountedRef.current = false;
      if (burstRefreshTimerRef.current !== null) {
        window.clearTimeout(burstRefreshTimerRef.current);
      }
    };
  }, []);

  async function handleSimulatorBurst(fragmented: boolean) {
    if (simRunning) return;
    setSimRunning(true);
    setSimNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ sentCount: number; activeSockets: number }>('/api/v1/simulator/burst', {
        method: 'POST',
        body: JSON.stringify({ fragmented }),
      });
      if (!dashboardMountedRef.current) return;
      setSimNotice(
        `Streamed ${res.sentCount} fixed-width SMDR records over TCP port ${data?.simulator.port ?? 11752} (${fragmented ? 'fragmented packet test' : 'standard framing'}).`
      );
      if (burstRefreshTimerRef.current !== null) {
        window.clearTimeout(burstRefreshTimerRef.current);
      }
      burstRefreshTimerRef.current = window.setTimeout(() => {
        if (!dashboardMountedRef.current) return;
        loadDashboard(false);
        onAlertsChanged?.();
      }, 280);
    } catch (err) {
      if (!dashboardMountedRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Simulator burst failed');
    } finally {
      if (dashboardMountedRef.current) setSimRunning(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-6 h-72 rounded-[18px] glass-panel animate-pulse" />
          <div className="xl:col-span-3 h-72 rounded-[18px] glass-panel animate-pulse" />
          <div className="xl:col-span-3 h-72 rounded-[18px] glass-panel animate-pulse" />
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-4 h-60 rounded-[18px] glass-panel animate-pulse" />
          <div className="lg:col-span-4 h-60 rounded-[18px] glass-panel animate-pulse" />
          <div className="lg:col-span-4 h-60 rounded-[18px] glass-panel animate-pulse" />
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div
        role="alert"
        className="glass-panel p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4"
      >
        <span>{errorMsg || 'Dashboard metrics are unavailable.'}</span>
        <button
          type="button"
          onClick={() => void loadDashboard(false)}
          className="glass-btn-secondary px-3 py-1.5 font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  const tokens = getChartTokens(darkMode, accentHue);
  const activeDateRange = getDateWindowRange(dateWindow);
  const canRunSimulator =
    data.simulator.listening &&
    (!userRole || userRole === 'Super Administrator' || userRole === 'System Administrator');

  const daySeries = data.byDay ?? [];
  const activeVolumeSeries = volumeMode === 'day' && daySeries.length > 0 ? 'day' : 'hour';
  const totalCalls = data.kpis.totalCalls;
  const totalChargeCentavos = data.kpis.subscriberChargeCentavos;
  const answeredCalls = data.keyMetrics?.answeredCalls ?? data.kpis.answeredCalls ?? Math.max(0, totalCalls - data.kpis.unansweredCalls);
  const asrPct = data.keyMetrics?.asrPct ?? data.kpis.asrPct ?? (totalCalls > 0 ? Math.round((answeredCalls / totalCalls) * 1000) / 10 : 0);
  const avgCallCostCentavos =
    data.keyMetrics?.avgCallCostCentavos ??
    data.kpis.avgCallCostCentavos ??
    (totalCalls > 0 ? Math.round(totalChargeCentavos / totalCalls) : 0);

  // 1. Hero Chart (Bars + Dashed Baseline Trend)
  const heroLabels =
    activeVolumeSeries === 'day'
      ? daySeries.map((d) => d.date)
      : data.byHour.map((h) => `${h.hour}:00`);
  const heroActualValues =
    heroMetric === 'charge'
      ? activeVolumeSeries === 'day'
        ? daySeries.map((d) => Number((d.chargeCentavos / 100).toFixed(2)))
        : data.byHour.map((h) => Number((h.costCentavos / 100).toFixed(2)))
      : activeVolumeSeries === 'day'
        ? daySeries.map((d) => d.totalCalls ?? d.outbound + d.inbound + d.internal)
        : data.byHour.map((h) => h.totalCalls ?? h.outbound + h.inbound + h.internal);

  const heroBaselineValues =
    heroMetric === 'charge'
      ? activeVolumeSeries === 'day'
        ? daySeries.map((d) => Number(((d.baselineCentavos ?? d.chargeCentavos) / 100).toFixed(2)))
        : data.byHour.map((h) => Number(((h.baselineCostCentavos ?? h.costCentavos) / 100).toFixed(2)))
      : activeVolumeSeries === 'day'
        ? daySeries.map((d) => d.baselineCalls ?? d.totalCalls ?? d.outbound + d.inbound + d.internal)
        : data.byHour.map((h) => h.baselineCalls ?? h.totalCalls ?? h.outbound + h.inbound + h.internal);

  const heroOption = {
    tooltip: {
      trigger: 'axis' as const,
      ...tokens.tooltip,
      axisPointer: {
        type: 'line' as const,
        lineStyle: { color: tokens.palette[1], type: 'dashed' as const, width: 1 },
      },
      formatter: (params: Array<{ axisValue: string; seriesName: string; value: number; color: string }>) => {
        if (!Array.isArray(params) || params.length === 0) return '';
        const head = `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(params[0].axisValue)}</div>`;
        const lines = params
          .map((p) => {
            const formatted =
              heroMetric === 'charge'
                ? `₱${Number(p.value ?? 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : `${Number(p.value ?? 0).toLocaleString()} calls`;
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;font-size:11px;margin-top:2px">
              <span><span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${escapeHtml(p.color)};margin-right:6px"></span>${escapeHtml(p.seriesName)}</span>
              <strong style="font-family:'JetBrains Mono',monospace">${formatted}</strong>
            </div>`;
          })
          .join('');
        return head + lines;
      },
    },
    grid: { top: 14, right: 10, bottom: 24, left: 48 },
    xAxis: {
      type: 'category' as const,
      data: heroLabels,
      axisLine: { lineStyle: { color: tokens.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: tokens.textSecondary, fontSize: 10, fontFamily: 'JetBrains Mono' },
    },
    yAxis: {
      type: 'value' as const,
      splitNumber: 4,
      splitLine: { lineStyle: { color: tokens.gridLine } },
      axisLabel: {
        color: tokens.textSecondary,
        fontSize: 10,
        fontFamily: 'JetBrains Mono',
        formatter: (v: number) => (heroMetric === 'charge' ? (v >= 1000 ? `₱${(v / 1000).toFixed(1)}k` : `₱${v}`) : `${v}`),
      },
    },
    series: [
      {
        name: heroMetric === 'charge' ? 'Billed Charge' : 'Actual Calls',
        type: 'bar',
        barMaxWidth: 18,
        itemStyle: {
          borderRadius: [4, 4, 0, 0],
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: tokens.palette[0] },
              { offset: 1, color: hexToRgba(tokens.palette[0], darkMode ? 0.28 : 0.35) },
            ],
          },
        },
        data: heroActualValues,
      },
      {
        name: 'Moving Baseline',
        type: 'line',
        smooth: 0.35,
        showSymbol: false,
        symbolSize: 6,
        lineStyle: {
          width: 2,
          type: 'dashed' as const,
          color: tokens.palette[1],
        },
        itemStyle: { color: tokens.palette[1] },
        data: heroBaselineValues,
      },
    ],
  };

  // 2. Twin Donut A: Direction Mix
  const totalCallsSafe = Math.max(1, totalCalls);
  const directionDonutItems: DonutSliceItem[] = [
    {
      key: 'OUTBOUND',
      label: 'Outbound',
      value: data.kpis.outboundCalls,
      displayValue: data.kpis.outboundCalls.toLocaleString(),
      secondaryValue: formatPhp(data.kpis.subscriberChargeCentavos),
      pct: (data.kpis.outboundCalls / totalCallsSafe) * 100,
      color: tokens.palette[0],
    },
    {
      key: 'INBOUND',
      label: 'Inbound',
      value: data.kpis.inboundCalls,
      displayValue: data.kpis.inboundCalls.toLocaleString(),
      pct: (data.kpis.inboundCalls / totalCallsSafe) * 100,
      color: tokens.palette[1],
    },
    {
      key: 'INTERNAL',
      label: 'Internal',
      value: data.kpis.internalCalls,
      displayValue: data.kpis.internalCalls.toLocaleString(),
      pct: (data.kpis.internalCalls / totalCallsSafe) * 100,
      color: tokens.palette[2],
    },
  ];

  // 3. Twin Donut B: Destination Mix (by charge if >0 else count)
  const useChargeForDest = totalChargeCentavos > 0;
  const destTotalWeight = Math.max(
    1,
    data.byDestination.reduce((sum, d) => sum + (useChargeForDest ? d.subscriberChargeCentavos : d.count), 0)
  );
  const DEST_LABELS: Record<string, string> = {
    LOCAL: 'Local',
    NDD: 'NDD',
    MOBILE: 'Mobile',
    IDD: 'IDD',
    TOLL_FREE: 'Toll-Free',
    PRIVATE_NETWORK: 'Private Network',
    INTERNAL: 'Internal',
    EMERGENCY: 'Emergency',
    UNKNOWN: 'Unknown',
  };
  const destDonutItems: DonutSliceItem[] = data.byDestination.slice(0, 5).map((d, idx) => {
    const val = useChargeForDest ? d.subscriberChargeCentavos : d.count;
    const prettyLabel =
      DEST_LABELS[d.name] ??
      d.name
        .toLowerCase()
        .replace(/_/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
    return {
      key: d.name,
      label: prettyLabel,
      value: val,
      displayValue: useChargeForDest ? formatCompactPhp(d.subscriberChargeCentavos) : d.count.toLocaleString(),
      secondaryValue: `${d.count.toLocaleString()} calls · Base ${formatPhp(d.baseCostCentavos)}`,
      pct: (val / destTotalWeight) * 100,
      color: tokens.palette[idx % tokens.palette.length],
    };
  });

  // 4. Department Spend vs Target/Avg Horizontal Bar Chart
  const topDepts = [...data.byDepartment].slice(0, 6);
  const deptMetricUsesCharge = topDepts.some((d) => d.chargeCentavos > 0);
  const deptTargetPhp =
    deptMetricUsesCharge && data.deptSpendLimitCentavos && data.deptSpendLimitCentavos > 0
      ? Number((data.deptSpendLimitCentavos / 100).toFixed(2))
      : topDepts.length > 0
        ? Number(
            (
              topDepts.reduce((s, d) => s + (deptMetricUsesCharge ? d.chargeCentavos / 100 : d.calls), 0) /
              topDepts.length
            ).toFixed(2)
          )
        : 0;
  const deptTargetLabel =
    deptMetricUsesCharge && data.deptSpendLimitCentavos
      ? `Limit ${formatCompactPhp(data.deptSpendLimitCentavos)}`
      : deptMetricUsesCharge
        ? `Avg ${formatCompactPhp(Math.round(deptTargetPhp * 100))}`
        : `Avg ${Math.round(deptTargetPhp)} calls`;

  const deptOrdered = [...topDepts].reverse();
  const deptBarOption = {
    tooltip: {
      trigger: 'axis' as const,
      axisPointer: { type: 'shadow' as const },
      ...tokens.tooltip,
      formatter: (params: Array<{ dataIndex: number }>) => {
        const d = deptOrdered[params[0]?.dataIndex ?? 0];
        if (!d) return '';
        return `<div style="font-weight:600;margin-bottom:2px">${escapeHtml(d.name)}</div>
          <div style="font-family:'JetBrains Mono',monospace;font-size:11px">
            Billed: ${formatPhp(d.chargeCentavos)} · ${d.calls.toLocaleString()} calls
          </div>`;
      },
    },
    grid: { top: 10, right: 64, bottom: 12, left: 8, containLabel: true },
    xAxis: {
      type: 'value' as const,
      splitLine: { lineStyle: { color: tokens.gridLine } },
      axisLabel: { show: false },
    },
    yAxis: {
      type: 'category' as const,
      data: deptOrdered.map((d) => d.name),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: tokens.textPrimary,
        fontSize: 11,
        width: 112,
        overflow: 'truncate' as const,
      },
    },
    series: [
      {
        name: 'Spend',
        type: 'bar',
        barMaxWidth: 11,
        itemStyle: {
          borderRadius: [0, 5, 5, 0],
          color: (p: { dataIndex: number }) => {
            const d = deptOrdered[p.dataIndex];
            const val = deptMetricUsesCharge ? (d?.chargeCentavos ?? 0) / 100 : d?.calls ?? 0;
            if (deptMetricUsesCharge && data.deptSpendLimitCentavos && val > deptTargetPhp) {
              return '#f43f5e';
            }
            return p.dataIndex === deptOrdered.length - 1 ? tokens.palette[0] : tokens.palette[1];
          },
        },
        label: {
          show: true,
          position: 'right' as const,
          color: tokens.textSecondary,
          fontSize: 10,
          fontFamily: 'JetBrains Mono',
          formatter: (p: { dataIndex: number }) => {
            const d = deptOrdered[p.dataIndex];
            if (!d) return '';
            return deptMetricUsesCharge ? formatCompactPhp(d.chargeCentavos) : `${d.calls}`;
          },
        },
        markLine:
          deptTargetPhp > 0
            ? {
                symbol: ['none', 'none'],
                label: { show: false },
                lineStyle: { color: tokens.textMuted, type: 'dashed' as const, width: 1.4 },
                data: [{ xAxis: deptTargetPhp, name: deptTargetLabel }],
              }
            : undefined,
        data: deptOrdered.map((d) => (deptMetricUsesCharge ? Number((d.chargeCentavos / 100).toFixed(2)) : d.calls)),
      },
    ],
  };

  // 5. Key Metrics & Sparklines
  const spark = data.keyMetrics?.sparklines ?? {
    labels: heroLabels,
    calls: [],
    answered: [],
    asr: [],
    avgCostCentavos: [],
    chargeCentavos: [],
  };
  const hasEnoughTrendSample = totalCalls >= 20;
  const lowSampleHint = `Not enough data to compare halves (${totalCalls} ${totalCalls === 1 ? 'call' : 'calls'} in window; minimum 20 recommended).`;
  const answeredDelta = hasEnoughTrendSample ? formatSignedDelta(data.keyMetrics?.answeredDeltaPct) : null;
  const asrDelta = hasEnoughTrendSample ? formatSignedDelta(data.keyMetrics?.asrDeltaPct, ' pts') : null;
  const avgCostDelta = hasEnoughTrendSample ? formatSignedDelta(data.keyMetrics?.avgCostDeltaPct) : null;
  const heroDelta = hasEnoughTrendSample
    ? formatSignedDelta(heroMetric === 'charge' ? data.keyMetrics?.chargeDeltaPct : data.keyMetrics?.callsDeltaPct)
    : null;

  // 6. Collector & Rating Health Speedometer Gauge
  const health = data.health ?? {
    scorePct: data.controllers.some((c) => c.status === 'connected') ? 92 : 64,
    statusLabel: 'Normal' as const,
    enabledCount: data.controllers.length,
    connectedCount: data.controllers.filter((c) => c.status === 'connected').length,
    totalControllers: data.controllers.length,
    totalRaw: data.controllers.reduce((s, c) => s + c.recordsReceived, 0),
    parsedRaw: data.controllers.reduce((s, c) => s + Math.max(0, c.recordsReceived - c.errorCount), 0),
    parsedPct: 100,
    ratedPct: 100,
    unresolvedQuarantine: data.openQuarantine,
    unratedCalls: data.kpis.unratedCalls,
    unansweredCalls: data.kpis.unansweredCalls,
    lastRecordAt: null,
  };
  const gaugeColor =
    health.scorePct >= 85 ? tokens.palette[0] : health.scorePct >= 60 ? '#f59e0b' : '#f43f5e';

  const healthGaugeOption = {
    series: [
      {
        type: 'gauge',
        startAngle: 215,
        endAngle: -35,
        min: 0,
        max: 100,
        radius: '92%',
        center: ['50%', '56%'],
        progress: {
          show: true,
          roundCap: true,
          width: 10,
          itemStyle: { color: gaugeColor },
        },
        pointer: { show: false },
        axisLine: {
          roundCap: true,
          lineStyle: {
            width: 10,
            color: [[1, tokens.trackBg]],
          },
        },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { show: false },
        title: {
          show: true,
          offsetCenter: [0, '28%'],
          color: tokens.textSecondary,
          fontSize: 10,
          fontFamily: 'DM Sans',
        },
        detail: {
          valueAnimation: true,
          offsetCenter: [0, '-4%'],
          fontSize: 22,
          fontWeight: 700,
          fontFamily: 'JetBrains Mono',
          color: tokens.textPrimary,
          formatter: '{value}%',
        },
        data: [{ value: health.scorePct, name: 'Health' }],
      },
    ],
  };

  // 7. Grouped Dual-Bar Comparison: Outbound vs Inbound Call Flow
  const flowLabels =
    activeVolumeSeries === 'day'
      ? daySeries.slice(-10).map((d) => d.date.slice(5))
      : data.byHour.map((h) => `${h.hour}:00`);
  const flowOutbound =
    activeVolumeSeries === 'day' ? daySeries.slice(-10).map((d) => d.outbound) : data.byHour.map((h) => h.outbound);
  const flowInbound =
    activeVolumeSeries === 'day' ? daySeries.slice(-10).map((d) => d.inbound) : data.byHour.map((h) => h.inbound);

  const flowOption = {
    tooltip: {
      trigger: 'axis' as const,
      axisPointer: { type: 'shadow' as const },
      ...tokens.tooltip,
      formatter: (params: Array<{ axisValue?: string; dataIndex: number; seriesName: string; value: number; color: string }>) => {
        if (!Array.isArray(params) || params.length === 0) return '';
        const clickedDay = activeVolumeSeries === 'day' ? daySeries.slice(-10)[params[0].dataIndex] : undefined;
        const heading = escapeHtml(clickedDay?.date ?? params[0].axisValue ?? '');
        const lines = params
          .map(
            (p) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;font-size:11px;margin-top:2px">
              <span><span style="display:inline-block;width:7px;height:7px;border-radius:99px;background:${escapeHtml(p.color)};margin-right:6px"></span>${escapeHtml(p.seriesName)}</span>
              <strong style="font-family:'JetBrains Mono',monospace">${Number(p.value ?? 0).toLocaleString()} calls</strong>
            </div>`
          )
          .join('');
        return `<div style="font-weight:600;margin-bottom:4px">${heading}</div>${lines}`;
      },
    },
    grid: { top: 14, right: 10, bottom: 24, left: 36 },
    xAxis: {
      type: 'category' as const,
      data: flowLabels,
      axisLine: { lineStyle: { color: tokens.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: tokens.textSecondary, fontSize: 10, fontFamily: 'JetBrains Mono' },
    },
    yAxis: {
      type: 'value' as const,
      splitNumber: 3,
      splitLine: { lineStyle: { color: tokens.gridLine } },
      axisLabel: { color: tokens.textSecondary, fontSize: 10, fontFamily: 'JetBrains Mono' },
    },
    series: [
      {
        name: 'Outbound',
        type: 'bar',
        barMaxWidth: 10,
        barGap: '28%',
        itemStyle: { color: tokens.palette[0], borderRadius: [4, 4, 0, 0] },
        data: flowOutbound,
      },
      {
        name: 'Inbound',
        type: 'bar',
        barMaxWidth: 10,
        itemStyle: { color: tokens.palette[2], borderRadius: [4, 4, 0, 0] },
        data: flowInbound,
      },
    ],
  };

  // 8. Monthly Active Extensions / Spend Column Highlight Chart
  const months = data.monthlyTrend ?? [];
  const latestMonth = months[months.length - 1] ?? null;
  const monthlyValues = months.map((m) =>
    monthlyMetric === 'extensions' ? m.activeExtensions : Number((m.chargeCentavos / 100).toFixed(2))
  );
  const monthlyAvg =
    monthlyValues.length > 0
      ? Math.round((monthlyValues.reduce((a, b) => a + b, 0) / monthlyValues.length) * 10) / 10
      : 0;

  const monthlyOption = {
    tooltip: {
      trigger: 'axis' as const,
      axisPointer: { type: 'shadow' as const },
      ...tokens.tooltip,
      formatter: (params: Array<{ dataIndex: number }>) => {
        const m = months[params[0]?.dataIndex ?? 0];
        if (!m) return '';
        return `<div style="font-weight:600;margin-bottom:3px">${escapeHtml(m.month)}</div>
          <div style="font-family:'JetBrains Mono',monospace;font-size:11px">
            Active Extensions: <strong>${m.activeExtensions}</strong><br/>
            Calls: <strong>${m.calls.toLocaleString()}</strong><br/>
            Billed: <strong>${formatPhp(m.chargeCentavos)}</strong>
          </div>`;
      },
    },
    grid: { top: 18, right: 12, bottom: 24, left: 42 },
    xAxis: {
      type: 'category' as const,
      data: months.map((m) => m.label),
      axisLine: { lineStyle: { color: tokens.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: tokens.textSecondary, fontSize: 10, fontFamily: 'JetBrains Mono' },
    },
    yAxis: {
      type: 'value' as const,
      splitNumber: 3,
      splitLine: { lineStyle: { color: tokens.gridLine } },
      axisLabel: {
        color: tokens.textSecondary,
        fontSize: 10,
        fontFamily: 'JetBrains Mono',
        formatter: (v: number) => (monthlyMetric === 'charge' ? (v >= 1000 ? `₱${(v / 1000).toFixed(0)}k` : `₱${v}`) : `${v}`),
      },
    },
    series: [
      {
        name: monthlyMetric === 'extensions' ? 'Active Extensions' : 'Monthly Spend',
        type: 'bar',
        barMaxWidth: 26,
        itemStyle: {
          borderRadius: [6, 6, 0, 0],
          color: (p: { dataIndex: number }) =>
            p.dataIndex === months.length - 1
              ? tokens.palette[0]
              : darkMode
                ? 'rgba(129, 140, 248, 0.36)'
                : 'rgba(79, 70, 229, 0.28)',
        },
        markLine:
          monthlyAvg > 0
            ? {
                symbol: ['none', 'none'],
                label: {
                  formatter: monthlyMetric === 'extensions' ? `Avg ${monthlyAvg}` : `Avg ₱${monthlyAvg.toFixed(0)}`,
                  position: 'insideEndTop' as const,
                  color: tokens.textSecondary,
                  fontSize: 10,
                  fontFamily: 'JetBrains Mono',
                },
                lineStyle: { color: tokens.textMuted, type: 'dashed' as const, width: 1.2 },
                data: [{ yAxis: monthlyAvg }],
              }
            : undefined,
        data: monthlyValues,
      },
    ],
  };

  const recentFeed = data.recentFeed ?? [];
  const latestCall = recentFeed[0] ?? null;

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Call Accounting Overview</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Correlated SMDR activity, subscriber chargeback, and controller collection across Mitel MiVoice Business
            {lastUpdatedAt ? ` · Last updated ${lastUpdatedAt}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto min-w-0">
          <div className="glass-seg max-w-full overflow-x-auto flex-nowrap min-w-0" role="group" aria-label="Dashboard date window">
            {(
              [
                ['all', 'All Time'],
                ['today', 'Today'],
                ['7d', '7 Days'],
                ['30d', '30 Days'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={dateWindow === id}
                onClick={() => setDateWindow(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setLivePolling((v) => !v)}
            aria-pressed={livePolling}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0 transition-colors ${
              livePolling
                ? 'glass-btn-primary'
                : 'glass-btn-secondary text-slate-700 dark:text-slate-200'
            }`}
            title="Toggle automatic 5-second dashboard refresh"
          >
            {livePolling ? <Pause className="w-3.5 h-3.5" /> : <Activity className="w-3.5 h-3.5" />}
            <span>{livePolling ? 'Live 5s' : 'Auto-Refresh'}</span>
          </button>

          <button
            type="button"
            onClick={() => void loadDashboard(false)}
            disabled={loading}
            className="glass-btn-secondary p-2 shrink-0 disabled:opacity-60"
            title="Refresh dashboard"
            aria-label="Refresh dashboard"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {canRunSimulator && (
            <div className="relative" ref={simMenuRef}>
              <button
                ref={simTriggerRef}
                type="button"
                aria-expanded={simMenuOpen}
                aria-haspopup="menu"
                onClick={() => setSimMenuOpen((v) => !v)}
                disabled={simRunning}
                className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                <span>Advanced</span>
                <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              {simMenuOpen && (
                <div
                  role="menu"
                  aria-label="Simulator tools"
                  onKeyDown={(e) => {
                    const items = Array.from(
                      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
                    );
                    if (items.length === 0) return;
                    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      items[(idx + 1) % items.length].focus();
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      items[(idx - 1 + items.length) % items.length].focus();
                    } else if (e.key === 'Home') {
                      e.preventDefault();
                      items[0].focus();
                    } else if (e.key === 'End') {
                      e.preventDefault();
                      items[items.length - 1].focus();
                    }
                  }}
                  className="absolute right-0 mt-1.5 w-56 glass-panel p-1.5 z-30 shadow-lg space-y-1"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={simRunning}
                    onClick={() => {
                      setSimMenuOpen(false);
                      void handleSimulatorBurst(false);
                    }}
                    className="w-full text-left flex items-center gap-2 px-3 py-2 rounded-[9px] text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-[var(--glass-hover)] disabled:opacity-60"
                  >
                    <Play className="w-3.5 h-3.5 shrink-0 text-[var(--accent-primary)]" aria-hidden="true" />
                    <span>Stream Live SMDR Burst</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={simRunning}
                    onClick={() => {
                      setSimMenuOpen(false);
                      void handleSimulatorBurst(true);
                    }}
                    className="w-full text-left flex items-center gap-2 px-3 py-2 rounded-[9px] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-[var(--glass-hover)] disabled:opacity-60"
                  >
                    <Server className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>Test Fragmented TCP</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {simNotice && (
        <Notice variant="success" onDismiss={() => setSimNotice('')}>
          {simNotice}
        </Notice>
      )}

      {errorMsg && (
        <Notice variant="error" onDismiss={() => setErrorMsg('')}>
          {errorMsg}
        </Notice>
      )}

      {/* ROW 1: Hero Trend Chart + Twin Interactive Donuts */}
      <div className="grid grid-cols-1 md:grid-cols-6 xl:grid-cols-12 gap-4">
        {/* Hero Trend: Revenue / Call Volume + Moving Baseline */}
        <section className="min-w-0 md:col-span-6 xl:col-span-6 glass-panel p-5 flex flex-col justify-between">
          <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600 dark:text-slate-400">
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {heroMetric === 'charge' ? 'Subscriber Charge' : 'Correlated Call Volume'}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: tokens.palette[0] }} />
                  <span>Actual</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 border-t-2 border-dashed" style={{ borderColor: tokens.palette[1] }} />
                  <span>Baseline</span>
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap items-baseline gap-2.5">
                <span className="text-3xl font-bold font-mono tabular-nums tracking-tight text-slate-900 dark:text-slate-100">
                  {heroMetric === 'charge' ? formatPhp(totalChargeCentavos) : totalCalls.toLocaleString()}
                </span>
                {heroDelta ? (
                  <span
                    title={`Comparing window halves across ${totalCalls.toLocaleString()} calls`}
                    className={`text-xs font-mono font-semibold tabular-nums inline-flex items-center gap-0.5 ${
                      heroMetric === 'charge'
                        ? 'text-slate-600 dark:text-slate-300'
                        : heroDelta.startsWith('+')
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : heroDelta.startsWith('-')
                            ? 'text-rose-600 dark:text-rose-400'
                            : 'text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {heroDelta.startsWith('+') ? (
                      <ArrowUpRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : heroDelta.startsWith('-') ? (
                      <ArrowDownRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    )}
                    {heroDelta} vs prior half
                  </span>
                ) : (
                  <span
                    title={lowSampleHint}
                    className="text-xs font-medium text-slate-500 dark:text-slate-400"
                  >
                    Not enough data to compare
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                Base {formatPhp(data.kpis.baseCostCentavos)} · VAT {formatPhp(data.kpis.taxCentavos)} · Total Talk{' '}
                {formatDuration(data.kpis.totalDurationSec)}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="glass-seg" role="group" aria-label="Volume chart metric">
                <button
                  type="button"
                  aria-pressed={heroMetric === 'charge'}
                  onClick={() => setHeroMetric('charge')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  Charge
                </button>
                <button
                  type="button"
                  aria-pressed={heroMetric === 'calls'}
                  onClick={() => setHeroMetric('calls')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  Calls
                </button>
              </div>
              <div className="glass-seg" role="group" aria-label="Volume chart granularity">
                <button
                  type="button"
                  aria-pressed={activeVolumeSeries === 'day'}
                  disabled={daySeries.length === 0}
                  onClick={() => setVolumeMode('day')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-40"
                >
                  Day
                </button>
                <button
                  type="button"
                  aria-pressed={activeVolumeSeries === 'hour'}
                  onClick={() => setVolumeMode('hour')}
                  className="glass-seg-btn text-slate-700 dark:text-slate-300"
                >
                  Hour
                </button>
              </div>
            </div>
          </div>

          {heroLabels.length === 0 ? (
            <div className="h-[196px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No SMDR call records yet for this filter. Waiting for controller stream or import.
            </div>
          ) : (
            <EChartPanel
              option={heroOption}
              height={196}
              dark={darkMode}
              ariaLabel={heroMetric === 'charge' ? 'Subscriber charge trend chart' : 'Correlated call volume trend chart'}
              summaryText={
                heroMetric === 'charge'
                  ? `Total ${formatPhp(totalChargeCentavos)} across ${totalCalls.toLocaleString()} calls`
                  : `Total ${totalCalls.toLocaleString()} calls`
              }
              onItemClick={(payload) => {
                if (activeVolumeSeries === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(payload.name)) {
                  onNavigate('calls', { startDate: payload.name, endDate: payload.name });
                } else {
                  onNavigate('calls', activeDateRange);
                }
              }}
            />
          )}
        </section>

        {/* Twin Donut 1: Traffic / Direction Mix */}
        <section className="min-w-0 md:col-span-3 xl:col-span-3 glass-panel p-4 flex flex-col gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Traffic Mix</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">Calls by direction · click to drill</p>
          </div>
          <div className="flex-1 flex flex-col pt-1">
            <InteractiveRingDonut
              items={directionDonutItems}
              defaultCenterPrimary={formatCompactCount(totalCalls)}
              defaultCenterSecondary="Total calls"
              ariaLabel="Traffic mix by call direction"
              dark={darkMode}
              accentHue={accentHue}
              height={164}
              emptyText="No calls in scope"
              onSelect={(item) => onNavigate('calls', { direction: item.key, ...activeDateRange })}
            />
          </div>
        </section>

        {/* Twin Donut 2: Charge by Destination */}
        <section className="min-w-0 md:col-span-3 xl:col-span-3 glass-panel p-4 flex flex-col gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Charge by Destination</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              {useChargeForDest ? 'Share of subscriber charge' : 'Share of call count'}
            </p>
          </div>
          <div className="flex-1 flex flex-col pt-1">
            <InteractiveRingDonut
              items={destDonutItems}
              defaultCenterPrimary={
                useChargeForDest ? formatCompactPhp(totalChargeCentavos) : formatCompactCount(totalCalls)
              }
              defaultCenterSecondary={useChargeForDest ? 'Billed' : 'Calls'}
              ariaLabel="Charge share by destination"
              dark={darkMode}
              accentHue={accentHue}
              height={164}
              emptyText="No destination charges"
              onSelect={(item) => onNavigate('calls', { destinationType: item.key, ...activeDateRange })}
            />
          </div>
        </section>
      </div>

      {/* ROW 2: Department Spend vs Target + Key Metrics Sparklines + Collector Health Dial */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Card 1: Department Spend Target Bar Chart */}
        <section className="min-w-0 lg:col-span-4 glass-panel p-5 flex flex-col justify-between">
          <div className="flex items-start justify-between gap-2 mb-1">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Spend by Department</h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 flex flex-wrap items-center gap-2 mt-0.5">
                <span>Allocation against {data.deptSpendLimitCentavos ? 'spending limit' : 'average'}</span>
                {deptTargetPhp > 0 && (
                  <span className="inline-flex items-center gap-1 font-mono tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="w-3 border-t border-dashed border-slate-500 dark:border-slate-400" aria-hidden="true" />
                    {deptTargetLabel}
                  </span>
                )}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('accounting')}
              className="text-xs font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap shrink-0"
            >
              Chargeback
            </button>
          </div>

          {topDepts.length === 0 ? (
            <div className="h-[205px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No department call charges recorded yet.
            </div>
          ) : (
            <EChartPanel
              option={deptBarOption}
              height={205}
              dark={darkMode}
              ariaLabel="Spend by department horizontal bar chart"
              summaryText={topDepts.map((d) => `${d.name} ${deptMetricUsesCharge ? formatCompactPhp(d.chargeCentavos) : `${d.calls} calls`}`).join(', ')}
              onItemClick={(payload) => {
                const match = deptOrdered[payload.dataIndex];
                if (match) {
                  onNavigate('calls', {
                    departmentId: match.departmentId ?? 'unassigned',
                    departmentName: match.name,
                    ...activeDateRange,
                  });
                } else {
                  onNavigate('accounting');
                }
              }}
            />
          )}
        </section>

        {/* Card 2: Unified Key Metrics + Gradient Sparklines */}
        <section className="min-w-0 lg:col-span-4 glass-panel p-5 flex flex-col justify-between">
          <div className="flex items-start justify-between gap-2 mb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Key Metrics</h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Hover sparklines to inspect trend buckets
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('calls')}
              className="text-xs font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap"
            >
              All Calls
            </button>
          </div>

          <div className="grid grid-cols-3 gap-3 divide-x divide-[var(--glass-line)] flex-1 items-stretch min-w-0">
            <div className="pr-1 min-w-0">
              <SparklineMetricTile
                label="Answered"
                value={answeredCalls.toLocaleString()}
                deltaLabel={answeredDelta ? `${answeredDelta} half/half` : hasEnoughTrendSample ? `${totalCalls.toLocaleString()} total` : 'n/a'}
                deltaTone={answeredDelta?.startsWith('+') ? 'positive' : answeredDelta?.startsWith('-') ? 'negative' : 'neutral'}
                deltaDirection={getDeltaDirection(answeredDelta)}
                deltaTitle={hasEnoughTrendSample ? `${answeredCalls} answered of ${totalCalls} calls` : lowSampleHint}
                series={spark.answered}
                labels={spark.labels}
                color={tokens.palette[0]}
                formatPoint={(v) => `${Math.round(v).toLocaleString()} ans`}
              />
            </div>

            <div className="pl-3 pr-1 min-w-0">
              <SparklineMetricTile
                label="Answer Rate"
                value={`${asrPct.toFixed(1)}%`}
                deltaLabel={asrDelta ? `${asrDelta} vs prior` : hasEnoughTrendSample ? `${data.kpis.unansweredCalls} missed` : 'n/a'}
                deltaTone={asrDelta?.startsWith('+') ? 'positive' : asrDelta?.startsWith('-') ? 'negative' : 'neutral'}
                deltaDirection={getDeltaDirection(asrDelta)}
                deltaTitle={hasEnoughTrendSample ? `${data.kpis.unansweredCalls} unanswered of ${totalCalls} calls` : lowSampleHint}
                series={spark.asr}
                labels={spark.labels}
                color={tokens.palette[1]}
                formatPoint={(v) => `${v.toFixed(1)}% ASR`}
              />
            </div>

            <div className="pl-3 min-w-0">
              <SparklineMetricTile
                label="Avg Call Cost"
                value={formatPhp(avgCallCostCentavos)}
                deltaLabel={avgCostDelta ? `${avgCostDelta} vs prior` : hasEnoughTrendSample ? `Avg ${formatDuration(data.kpis.avgDurationSec ?? 0)}` : 'n/a'}
                deltaTone={avgCostDelta?.startsWith('-') ? 'positive' : avgCostDelta?.startsWith('+') ? 'negative' : 'neutral'}
                deltaDirection={getDeltaDirection(avgCostDelta)}
                deltaTitle={hasEnoughTrendSample ? `Lower average cost is highlighted green` : lowSampleHint}
                series={spark.avgCostCentavos}
                labels={spark.labels}
                color={tokens.palette[2]}
                formatPoint={(v) => formatPhp(Math.round(v))}
              />
            </div>
          </div>

          <div className="mt-3 pt-2.5 border-t border-[var(--glass-line)] flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
            <span className="truncate">Avg Talk: {formatDuration(data.kpis.totalCalls > 0 ? Math.round(data.kpis.totalDurationSec / data.kpis.totalCalls) : 0)}</span>
            <span className="truncate">Margin: {formatPhp(data.kpis.subscriberChargeCentavos - data.kpis.baseCostCentavos)}</span>
          </div>
        </section>

        {/* Card 3: Collector & Rating Health Dial */}
        <section className="min-w-0 lg:col-span-4 glass-panel p-5 flex flex-col justify-between">
          <div className="flex items-start justify-between gap-2 mb-1">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Collector &amp; Rating Health</h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                TCP ingestion, SMDR parse rate, and rating pipeline
              </p>
            </div>
            <span
              className={`text-xs font-semibold inline-flex items-center gap-1 shrink-0 ${
                health.scorePct >= 85
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : health.scorePct >= 60
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ backgroundColor: gaugeColor }}
              />
              {health.statusLabel}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-[155px_minmax(0,1fr)] items-center gap-3 min-w-0">
            <EChartPanel
              option={healthGaugeOption}
              height={152}
              dark={darkMode}
              ariaLabel="Collector and rating health score gauge"
              summaryText={`${health.scorePct}% (${health.statusLabel}), ${health.connectedCount} of ${health.enabledCount} controllers connected, ${health.parsedPct.toFixed(1)}% parsed`}
            />

            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Controllers Up</span>
                <button
                  type="button"
                  onClick={() => onNavigate('pbx')}
                  className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 hover:underline inline-flex items-center justify-center min-w-[28px] min-h-[28px] sm:min-w-0 sm:min-h-0 px-1 sm:px-0"
                >
                  {health.connectedCount}/{health.enabledCount}
                </button>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Parsed Rate</span>
                <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {health.parsedPct.toFixed(1)}%
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Open Quarantine</span>
                <button
                  type="button"
                  onClick={() => onNavigate('inspector')}
                  className={`font-mono font-semibold tabular-nums hover:underline inline-flex items-center justify-center min-w-[28px] min-h-[28px] sm:min-w-0 sm:min-h-0 px-1 sm:px-0 ${
                    health.unresolvedQuarantine > 0
                      ? 'text-amber-700 dark:text-amber-300'
                      : 'text-slate-900 dark:text-slate-100'
                  }`}
                >
                  {health.unresolvedQuarantine}
                </button>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-600 dark:text-slate-400">Unrated / Alerts</span>
                <span className="font-mono font-semibold tabular-nums inline-flex items-center">
                  <button
                    type="button"
                    onClick={() => onNavigate('calls', { billingStatus: 'UNRATED', ...activeDateRange })}
                    className="hover:underline text-slate-900 dark:text-slate-100 inline-flex items-center justify-center min-w-[28px] min-h-[28px] sm:min-w-0 sm:min-h-0 px-1 sm:px-0"
                  >
                    {health.unratedCalls}
                  </button>
                  <span className="text-slate-400 mx-0.5 sm:mx-1">/</span>
                  <button
                    type="button"
                    onClick={() => onNavigate('alerts')}
                    className="hover:underline text-slate-900 dark:text-slate-100 inline-flex items-center justify-center min-w-[28px] min-h-[28px] sm:min-w-0 sm:min-h-0 px-1 sm:px-0"
                  >
                    {data.openAlerts}
                  </button>
                </span>
              </div>
            </div>
          </div>

          <div className="mt-2 pt-2.5 border-t border-[var(--glass-line)] flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400 tabular-nums">
            <span className="truncate">Last ingest: {formatTimestamp(health.lastRecordAt)}</span>
            <button
              type="button"
              onClick={() => onNavigate('pbx')}
              className="text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] font-medium hover:underline whitespace-nowrap shrink-0"
            >
              Manage Controllers
            </button>
          </div>
        </section>
      </div>

      {/* ROW 3: Grouped Outbound vs Inbound Flow + Monthly Highlighted Trend Columns */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Outbound vs Inbound Comparison */}
        <section className="min-w-0 lg:col-span-6 glass-panel p-5 flex flex-col justify-between">
          <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Outbound vs Inbound Traffic
              </h2>
              <div className="mt-1 flex items-baseline gap-3">
                <span className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {asrPct.toFixed(1)}%
                </span>
                <span className="text-xs text-slate-600 dark:text-slate-400">
                  answer rate ·{' '}
                  <strong className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {(data.kpis.outboundCalls + data.kpis.inboundCalls).toLocaleString()}
                  </strong>{' '}
                  external trunk calls
                </span>
              </div>
            </div>
            <div className="flex items-center gap-3 text-xs text-slate-600 dark:text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-[3px]" style={{ backgroundColor: tokens.palette[0] }} />
                Outbound
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-[3px]" style={{ backgroundColor: tokens.palette[2] }} />
                Inbound
              </span>
            </div>
          </div>

          {flowLabels.length === 0 ? (
            <div className="h-[176px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No trunk flow records available for this window.
            </div>
          ) : (
            <EChartPanel
              option={flowOption}
              height={176}
              dark={darkMode}
              ariaLabel="Outbound versus inbound call traffic chart"
              summaryText={`${data.kpis.outboundCalls} outbound, ${data.kpis.inboundCalls} inbound, ${asrPct.toFixed(1)}% answer rate`}
              onItemClick={(payload) => {
                const clickedDay = activeVolumeSeries === 'day' ? daySeries.slice(-10)[payload.dataIndex] : undefined;
                onNavigate('calls', {
                  direction: payload.seriesName === 'Inbound' ? 'INBOUND' : 'OUTBOUND',
                  ...(clickedDay ? { startDate: clickedDay.date, endDate: clickedDay.date } : activeDateRange),
                });
              }}
            />
          )}
        </section>

        {/* Monthly Active Extensions & Spend Trend (Current Bar Highlighted) */}
        <section className="min-w-0 lg:col-span-6 glass-panel p-5 flex flex-col justify-between">
          <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {monthlyMetric === 'extensions' ? 'Active Extensions by Month' : 'Monthly Chargeback Trend'}
              </h2>
              <div className="mt-1 flex items-baseline gap-2.5">
                <span className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {latestMonth
                    ? monthlyMetric === 'extensions'
                      ? latestMonth.activeExtensions.toLocaleString()
                      : formatPhp(latestMonth.chargeCentavos)
                    : '0'}
                </span>
                {latestMonth?.momPct !== null && latestMonth?.momPct !== undefined && (
                  <span
                    className={`text-xs font-mono font-semibold tabular-nums ${
                      latestMonth.momPct >= 0
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-rose-600 dark:text-rose-400'
                    }`}
                  >
                    {latestMonth.momPct >= 0 ? '+' : ''}
                    {latestMonth.momPct}% MoM
                  </span>
                )}
                <span className="text-xs text-slate-600 dark:text-slate-400">
                  {months.length > 0 ? `last ${months.length} month(s)` : ''}
                </span>
              </div>
            </div>

            <div className="glass-seg" role="group" aria-label="Monthly history metric">
              <button
                type="button"
                aria-pressed={monthlyMetric === 'extensions'}
                onClick={() => setMonthlyMetric('extensions')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                Extensions
              </button>
              <button
                type="button"
                aria-pressed={monthlyMetric === 'charge'}
                onClick={() => setMonthlyMetric('charge')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                Charge ₱
              </button>
            </div>
          </div>

          {months.length === 0 ? (
            <div className="h-[150px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No monthly call history yet.
            </div>
          ) : (
            <>
              <EChartPanel
                option={monthlyOption}
                height={150}
                dark={darkMode}
                ariaLabel={monthlyMetric === 'extensions' ? 'Active extensions by month chart' : 'Monthly chargeback trend chart'}
                summaryText={`${months.length} months shown${latestMonth ? `, latest ${monthlyMetric === 'extensions' ? `${latestMonth.activeExtensions} extensions` : formatPhp(latestMonth.chargeCentavos)}` : ''}`}
              />
              <div
                className="grid gap-1 pt-1 text-center font-mono text-[10px] tabular-nums"
                style={{ gridTemplateColumns: `repeat(${months.length}, minmax(0, 1fr))` }}
              >
                {months.map((m) => (
                  <div key={m.month} className="truncate">
                    <span
                      className={
                        m.momPct === null
                          ? 'text-slate-500 dark:text-slate-400'
                          : m.momPct >= 0
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                      }
                    >
                      {m.momPct === null ? 'Base' : `${m.momPct >= 0 ? '+' : ''}${m.momPct}%`}
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      </div>

      {/* ROW 4: Real Recent Call & SMDR Stream Strip (Matching Video Bottom Feed Strip) */}
      <section className="glass-panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-xs font-semibold text-slate-900 dark:text-slate-100 shrink-0">Recent Activity</span>
            {latestCall ? (
              <div className="text-xs text-slate-600 dark:text-slate-300 truncate font-mono tabular-nums">
                Latest: <strong className="text-slate-900 dark:text-slate-100">{formatPhp(latestCall.subscriberChargeCentavos)}</strong>{' '}
                · {latestCall.direction} {latestCall.callingParty} → {latestCall.calledParty} ·{' '}
                {latestCall.departmentName} · {formatDuration(latestCall.durationSec)}
              </div>
            ) : (
              <div className="text-xs text-slate-500 dark:text-slate-400">No recent call records in filter</div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full text-xs">
            <button
              type="button"
              aria-pressed={livePolling}
              onClick={() => setLivePolling((v) => !v)}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] font-medium whitespace-nowrap"
            >
              {livePolling ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
              <span>{livePolling ? 'Pause' : 'Live'}</span>
            </button>
            <button
              type="button"
              disabled={loading}
              onClick={() => void loadDashboard(false)}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] font-medium whitespace-nowrap disabled:opacity-60"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              aria-expanded={feedExpanded}
              onClick={() => setFeedExpanded((v) => !v)}
              className="glass-btn-secondary px-2.5 py-1.5 rounded-[10px] font-medium whitespace-nowrap"
            >
              {feedExpanded ? 'Compact' : `Feed (${recentFeed.length})`}
            </button>
            <button
              type="button"
              onClick={() => onNavigate('inspector')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] font-medium whitespace-nowrap"
            >
              <ExternalLink className="w-3 h-3" />
              <span>SMDR Stream</span>
            </button>
          </div>
        </div>

        {feedExpanded && recentFeed.length > 0 && (
          <div
            tabIndex={0}
            role="region"
            aria-label="Recent SMDR activity feed"
            className="mt-3 pt-3 border-t border-[var(--glass-line)] overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
          >
            <table className="w-full text-xs">
              <thead className="text-slate-500 dark:text-slate-400 border-b border-[var(--glass-line)]">
                <tr>
                  <th className="text-left py-1.5 font-medium">Timestamp</th>
                  <th className="text-left py-1.5 font-medium">Direction</th>
                  <th className="text-left py-1.5 font-medium">Party Flow</th>
                  <th className="text-left py-1.5 font-medium">Department / Owner</th>
                  <th className="text-left py-1.5 font-medium">Trunk</th>
                  <th className="text-right py-1.5 font-medium">Duration</th>
                  <th className="text-right py-1.5 font-medium">Charge</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-line)]">
                {recentFeed.map((row) => (
                  <tr
                    key={row.id}
                    tabIndex={0}
                    onClick={() =>
                      onNavigate('calls', {
                        search: row.extensionNumber || row.callingParty,
                        searchField: row.extensionNumber ? 'ext' : 'any',
                        ...activeDateRange,
                      })
                    }
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        onNavigate('calls', {
                          search: row.extensionNumber || row.callingParty,
                          searchField: row.extensionNumber ? 'ext' : 'any',
                          ...activeDateRange,
                        });
                      }
                    }}
                    className="hover:bg-[var(--glass-hover)] cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]"
                  >
                    <td className="py-1.5 font-mono tabular-nums whitespace-nowrap text-slate-600 dark:text-slate-400">
                      {formatTimestamp(row.startedAt)}
                    </td>
                    <td className="py-1.5 font-medium whitespace-nowrap">{row.direction}</td>
                    <td className="py-1.5 font-mono tabular-nums whitespace-nowrap">
                      {row.callingPartyDisplay || row.callingParty} →{' '}
                      {row.direction === 'INTERNAL'
                        ? row.calledPartyDisplay || row.calledParty
                        : row.normalizedNumber || row.calledPartyDisplay || row.calledParty}
                    </td>
                    <td className="py-1.5 truncate max-w-[220px]">
                      {row.extensionDisplay || row.employeeName} ·{' '}
                      <span className="text-slate-500 dark:text-slate-400">{row.departmentName}</span>
                    </td>
                    <td className="py-1.5 text-slate-600 dark:text-slate-400 whitespace-nowrap">{row.trunkLabel}</td>
                    <td className="py-1.5 text-right font-mono tabular-nums">{formatDuration(row.durationSec)}</td>
                    <td className="py-1.5 text-right font-mono tabular-nums font-medium">
                      {formatPhp(row.subscriberChargeCentavos)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ROW 5: Controllers + Top Extensions + Trunk Groups Usage */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <section className="min-w-0 lg:col-span-4 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">PBX Collectors</h2>
            <button
              type="button"
              onClick={() => onNavigate('pbx')}
              className="text-xs font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap"
            >
              Configure
            </button>
          </div>
          <div className="divide-y divide-[var(--glass-line)]">
            {data.controllers.map((pbx) => (
              <div key={pbx.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Server className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {pbx.name} · {pbx.siteName}
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums truncate">
                      {pbx.ipAddress}:{pbx.smdrPort} · {pbx.recordsReceived} rec
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 text-xs font-medium shrink-0">
                  {pbx.status === 'connected' ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-emerald-700 dark:text-emerald-400">Connected</span>
                    </>
                  ) : pbx.status === 'disabled' ? (
                    <>
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                      <span className="text-amber-700 dark:text-amber-400">Standby</span>
                    </>
                  ) : (
                    <>
                      <XCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
                      <span className="text-red-700 dark:text-red-400">Disconnected</span>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="min-w-0 lg:col-span-4 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Top Extensions by Charge</h2>
            <button
              type="button"
              onClick={() => onNavigate('calls')}
              className="text-xs font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap"
            >
              View All
            </button>
          </div>
          <div
            tabIndex={0}
            role="region"
            aria-label="Top extensions by charge table"
            className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
          >
            <table className="w-full text-xs">
              <thead className="border-b border-[var(--glass-line)] text-slate-600 dark:text-slate-400">
                <tr>
                  <th className="text-left py-2 font-medium">Extension / Owner</th>
                  <th className="text-right py-2 font-medium">Calls</th>
                  <th className="text-right py-2 font-medium">Charge</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-line)]">
                {data.topExtensions.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="py-6 text-center text-slate-500 dark:text-slate-400">
                      No extension activity yet.
                    </td>
                  </tr>
                ) : (
                  data.topExtensions.map((ext, idx) => (
                    <tr
                      key={`${ext.pbxId}-${ext.extension}-${idx}`}
                      tabIndex={ext.extension !== 'System' ? 0 : undefined}
                      onClick={() =>
                        ext.extension !== 'System' &&
                        onNavigate('calls', {
                          search: ext.extension,
                          searchField: 'ext',
                          searchOp: 'exact',
                          ...activeDateRange,
                        })
                      }
                      onKeyDown={(e) => {
                        if (
                          ext.extension !== 'System' &&
                          e.target === e.currentTarget &&
                          (e.key === 'Enter' || e.key === ' ')
                        ) {
                          e.preventDefault();
                          onNavigate('calls', {
                            search: ext.extension,
                            searchField: 'ext',
                            searchOp: 'exact',
                            ...activeDateRange,
                          });
                        }
                      }}
                      className={`hover:bg-[var(--glass-hover)] transition-colors ${
                        ext.extension !== 'System'
                          ? 'cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)]'
                          : ''
                      }`}
                    >
                      <td className="py-2">
                        <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                          {ext.extensionDisplay || ext.extension}
                        </span>
                      </td>
                      <td className="py-2 text-right font-mono tabular-nums">{ext.calls}</td>
                      <td className="py-2 text-right font-mono tabular-nums font-medium">
                        {formatPhp(ext.chargeCentavos)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="min-w-0 lg:col-span-4 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Trunk Groups Usage</h2>
            <button
              type="button"
              onClick={() => onNavigate('organization')}
              className="text-xs font-medium text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] hover:underline whitespace-nowrap"
            >
              Mapping
            </button>
          </div>
          <div
            tabIndex={0}
            role="region"
            aria-label="Trunk groups usage table"
            className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
          >
            <table className="w-full text-xs">
              <thead className="border-b border-[var(--glass-line)] text-slate-600 dark:text-slate-400">
                <tr>
                  <th className="text-left py-2 font-medium">Trunk Group</th>
                  <th className="text-right py-2 font-medium">Calls</th>
                  <th className="text-right py-2 font-medium">Base Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-line)]">
                {(data.trunkGroups ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={3} className="py-6 text-center text-slate-500 dark:text-slate-400">
                      No trunk groups configured.
                    </td>
                  </tr>
                ) : (
                  (data.trunkGroups ?? []).map((tg) => (
                    <tr key={tg.id} className="hover:bg-[var(--glass-hover)] transition-colors">
                      <td className="py-2">
                        <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                          {tg.groupCode}
                        </span>
                        <span className="text-slate-600 dark:text-slate-300 ml-2">{tg.name}</span>
                      </td>
                      <td className="py-2 text-right font-mono tabular-nums">{tg.calls}</td>
                      <td className="py-2 text-right font-mono tabular-nums font-medium">
                        {formatPhp(tg.baseCostCentavos)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
