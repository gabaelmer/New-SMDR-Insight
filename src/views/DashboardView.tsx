import { AlertTriangle, CheckCircle2, Play, RefreshCw, Server, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { EChartPanel } from '../components/EChartPanel.tsx';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import { getAccentHex } from '../lib/theme.ts';
import type { CallFilterPreset, UiThemeSettings, UserRole } from '../types/smdr.ts';

interface DashboardData {
  kpis: {
    totalCalls: number;
    outboundCalls: number;
    inboundCalls: number;
    internalCalls: number;
    unansweredCalls: number;
    unratedCalls: number;
    totalDurationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
  };
  byDestination: Array<{ name: string; count: number; baseCostCentavos: number; subscriberChargeCentavos: number }>;
  byHour: Array<{ hour: string; outbound: number; inbound: number; internal: number; costCentavos: number }>;
  byDay?: Array<{ date: string; outbound: number; inbound: number; internal: number; chargeCentavos: number }>;
  byDepartment: Array<{ name: string; calls: number; chargeCentavos: number }>;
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
    parserProfile: string;
    lastDetectedProfile?: string | null;
    recordsReceived: number;
    errorCount: number;
    lastRecordAt: string | null;
  }>;
  openQuarantine: number;
  openAlerts: number;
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
  const endDate = now.toISOString().slice(0, 10);
  const start = new Date(now);
  if (windowId === '7d') start.setUTCDate(start.getUTCDate() - 6);
  if (windowId === '30d') start.setUTCDate(start.getUTCDate() - 29);
  return { startDate: start.toISOString().slice(0, 10), endDate };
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
  const [loading, setLoading] = useState(true);
  const [simRunning, setSimRunning] = useState(false);
  const [simNotice, setSimNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const loadSeqRef = useRef(0);

  async function loadDashboard() {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams();
      if (siteFilter !== 'all') qs.set('siteId', siteFilter);
      const { startDate, endDate } = getDateWindowRange(dateWindow);
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      const query = qs.toString() ? `?${qs.toString()}` : '';
      const res = await apiFetch<DashboardData>(`/api/v1/dashboard/summary${query}`);
      if (seq !== loadSeqRef.current) return;
      setData(res);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load dashboard summary');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    loadDashboard();
  }, [siteFilter, dateWindow]);

  async function handleSimulatorBurst(fragmented: boolean) {
    setSimRunning(true);
    setSimNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ sentCount: number; activeSockets: number }>('/api/v1/simulator/burst', {
        method: 'POST',
        body: JSON.stringify({ fragmented }),
      });
      setSimNotice(
        `Streamed ${res.sentCount} fixed-width SMDR records over TCP port ${data?.simulator.port ?? 11752} (${fragmented ? 'fragmented packet test' : 'standard framing'}).`
      );
      setTimeout(() => {
        loadDashboard();
        onAlertsChanged?.();
      }, 280);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Simulator burst failed');
    } finally {
      setSimRunning(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3.5">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div key={n} className="h-24 rounded-[18px] glass-panel animate-pulse" />
          ))}
        </div>
        <div className="h-80 rounded-[18px] glass-panel animate-pulse" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="glass-panel p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg || 'Dashboard metrics are unavailable.'}</span>
        <button
          type="button"
          onClick={loadDashboard}
          className="glass-btn-secondary px-3 py-1.5 font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  const accentHex = getAccentHex(accentHue);
  const avgDuration = data.kpis.totalCalls > 0 ? Math.round(data.kpis.totalDurationSec / data.kpis.totalCalls) : 0;
  const marginCentavos = data.kpis.subscriberChargeCentavos - data.kpis.baseCostCentavos;
  const marginPct =
    data.kpis.baseCostCentavos > 0
      ? Math.round((marginCentavos / data.kpis.baseCostCentavos) * 100)
      : 0;
  const canRunSimulator =
    data.simulator.listening &&
    (!userRole || userRole === 'Super Administrator' || userRole === 'System Administrator');

  const daySeries = data.byDay ?? [];
  const activeVolumeSeries = volumeMode === 'day' && daySeries.length > 0 ? 'day' : 'hour';

  const volumeChartOption = {
    tooltip: { trigger: 'axis' },
    legend: {
      bottom: 0,
      textStyle: { color: darkMode ? '#cbd5e1' : '#475569', fontSize: 11 },
    },
    grid: { top: 18, right: 14, bottom: 36, left: 38 },
    xAxis: {
      type: 'category',
      data:
        activeVolumeSeries === 'day'
          ? daySeries.map((d) => d.date)
          : data.byHour.map((h) => `${h.hour}:00`),
      axisLabel: { color: darkMode ? '#94a3b8' : '#64748b', fontSize: 11 },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: darkMode ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.09)' } },
      axisLabel: { color: darkMode ? '#94a3b8' : '#64748b', fontSize: 11 },
    },
    series: [
      {
        name: 'Outbound',
        type: 'bar',
        stack: 'calls',
        itemStyle: { color: accentHex },
        data: activeVolumeSeries === 'day' ? daySeries.map((d) => d.outbound) : data.byHour.map((h) => h.outbound),
      },
      {
        name: 'Inbound',
        type: 'bar',
        stack: 'calls',
        itemStyle: { color: '#3b82f6' },
        data: activeVolumeSeries === 'day' ? daySeries.map((d) => d.inbound) : data.byHour.map((h) => h.inbound),
      },
      {
        name: 'Internal',
        type: 'bar',
        stack: 'calls',
        itemStyle: { color: '#94a3b8' },
        data: activeVolumeSeries === 'day' ? daySeries.map((d) => d.internal) : data.byHour.map((h) => h.internal),
      },
    ],
  };

  const totalCallsSafe = Math.max(1, data.kpis.totalCalls);
  const pctOut = Math.round((data.kpis.outboundCalls / totalCallsSafe) * 100);
  const pctIn = Math.round((data.kpis.inboundCalls / totalCallsSafe) * 100);
  const pctInt = Math.max(0, 100 - pctOut - pctIn);

  const maxDestCharge = Math.max(1, ...data.byDestination.map((d) => d.subscriberChargeCentavos || d.count));
  const maxDeptCharge = Math.max(1, ...data.byDepartment.map((d) => d.chargeCentavos || d.calls));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            Call Accounting Overview
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Correlated SMDR activity, subscriber chargeback, and controller collection across Mitel MiVoice Business
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="glass-seg">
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
            onClick={loadDashboard}
            disabled={loading}
            className="glass-btn-secondary p-2 shrink-0 disabled:opacity-60"
            title="Refresh dashboard"
            aria-label="Refresh dashboard"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          {canRunSimulator && (
            <>
              <button
                onClick={() => handleSimulatorBurst(false)}
                disabled={simRunning}
                className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Stream Live SMDR Burst</span>
              </button>
              <button
                onClick={() => handleSimulatorBurst(true)}
                disabled={simRunning}
                className="glass-btn-secondary px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                Test Fragmented TCP
              </button>
            </>
          )}
        </div>
      </div>

      {simNotice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-[14px] text-slate-900 dark:text-slate-100">
          {simNotice}
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-[14px] border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {/* 6-Card Interactive KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3.5">
        <button
          type="button"
          onClick={() => onNavigate('calls')}
          className="glass-panel p-4 text-left"
        >
          <div className="text-xs text-slate-600 dark:text-slate-400">Correlated Calls</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {data.kpis.totalCalls.toLocaleString()}
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums truncate">
            Out {data.kpis.outboundCalls} · In {data.kpis.inboundCalls} · Int {data.kpis.internalCalls}
          </div>
        </button>

        <div className="glass-panel p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Carrier Base Cost</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {formatPhp(data.kpis.baseCostCentavos)}
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            VAT {formatPhp(data.kpis.taxCentavos)}
          </div>
        </div>

        <div className="glass-panel p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Subscriber Charge</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-teal-700 dark:text-teal-300 mt-1">
            {formatPhp(data.kpis.subscriberChargeCentavos)}
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            Incl. {formatPhp(data.kpis.taxCentavos)} tax
          </div>
        </div>

        <div className="glass-panel p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Internal Margin</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {formatPhp(marginCentavos)}
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            +{marginPct}% over carrier cost
          </div>
        </div>

        <div className="glass-panel p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Exceptions &amp; Alerts</div>
          <div className={`text-2xl font-bold font-mono tabular-nums mt-1 ${
            data.kpis.unratedCalls + data.openQuarantine + data.openAlerts > 0
              ? 'text-amber-700 dark:text-amber-300'
              : 'text-slate-900 dark:text-slate-100'
          }`}>
            {data.kpis.unratedCalls + data.openQuarantine + data.openAlerts}
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => onNavigate('calls', { billingStatus: 'UNRATED' })}
              className="hover:underline text-slate-700 dark:text-slate-300"
            >
              Unrated {data.kpis.unratedCalls}
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => onNavigate('inspector')}
              className="hover:underline text-slate-700 dark:text-slate-300"
            >
              Quar {data.openQuarantine}
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => onNavigate('alerts')}
              className="hover:underline text-slate-700 dark:text-slate-300"
            >
              Alerts {data.openAlerts}
            </button>
          </div>
        </div>

        <div className="glass-panel p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Avg Duration</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {formatDuration(avgDuration)}
          </div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            Total {formatDuration(data.kpis.totalDurationSec)}
          </div>
        </div>
      </div>

      {/* Row 1: Volume Chart + Direction Mix & Destination Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 glass-panel p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {activeVolumeSeries === 'day' ? 'Call Volume by Day' : 'Hourly Call Distribution'}
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Stacked by call direction across correlated records
              </p>
            </div>
            <div className="glass-seg">
              <button
                type="button"
                aria-pressed={activeVolumeSeries === 'day'}
                disabled={daySeries.length === 0}
                onClick={() => setVolumeMode('day')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300 disabled:opacity-40"
              >
                By Day
              </button>
              <button
                type="button"
                aria-pressed={activeVolumeSeries === 'hour'}
                onClick={() => setVolumeMode('hour')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                By Hour
              </button>
            </div>
          </div>
          {data.byHour.length === 0 && daySeries.length === 0 ? (
            <div className="h-[250px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No SMDR call records yet for this filter. Waiting for controller stream or import.
            </div>
          ) : (
            <EChartPanel option={volumeChartOption} height={250} dark={darkMode} />
          )}
        </div>

        <div className="lg:col-span-5 glass-panel p-5 flex flex-col justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Direction Mix
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mb-3">
              Click any segment to filter Call Records
            </p>
            <div className="h-4 glass-track flex gap-0.5 p-0.5">
              {data.kpis.outboundCalls > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate('calls', { direction: 'OUTBOUND' })}
                  style={{ width: `${pctOut}%`, backgroundColor: accentHex }}
                  title={`Outbound: ${data.kpis.outboundCalls}`}
                  className="h-full rounded-l-full hover:opacity-85 transition-opacity"
                />
              )}
              {data.kpis.inboundCalls > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate('calls', { direction: 'INBOUND' })}
                  style={{ width: `${pctIn}%`, backgroundColor: '#3b82f6' }}
                  title={`Inbound: ${data.kpis.inboundCalls}`}
                  className="h-full hover:opacity-85 transition-opacity"
                />
              )}
              {data.kpis.internalCalls > 0 && (
                <button
                  type="button"
                  onClick={() => onNavigate('calls', { direction: 'INTERNAL' })}
                  style={{ width: `${pctInt}%`, backgroundColor: '#94a3b8' }}
                  title={`Internal: ${data.kpis.internalCalls}`}
                  className="h-full rounded-r-full hover:opacity-85 transition-opacity"
                />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600 dark:text-slate-400 mt-2.5 tabular-nums">
              <button
                type="button"
                onClick={() => onNavigate('calls', { direction: 'OUTBOUND' })}
                className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-slate-100"
              >
                <span className="w-2.5 h-2.5 rounded-xs" style={{ backgroundColor: accentHex }} />
                Outbound {pctOut}% ({data.kpis.outboundCalls})
              </button>
              <button
                type="button"
                onClick={() => onNavigate('calls', { direction: 'INBOUND' })}
                className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-slate-100"
              >
                <span className="w-2.5 h-2.5 rounded-xs bg-blue-500" />
                Inbound {pctIn}% ({data.kpis.inboundCalls})
              </button>
              <button
                type="button"
                onClick={() => onNavigate('calls', { direction: 'INTERNAL' })}
                className="inline-flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-slate-100"
              >
                <span className="w-2.5 h-2.5 rounded-xs bg-slate-400" />
                Internal {pctInt}% ({data.kpis.internalCalls})
              </button>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-200/60 dark:border-white/10">
            <div className="flex items-center justify-between mb-2.5">
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Subscriber Charge by Destination
              </h3>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">Click to drill in</span>
            </div>
            <div className="space-y-2.5">
              {data.byDestination.length === 0 ? (
                <div className="text-xs text-slate-500 dark:text-slate-400 py-4 text-center">
                  No destination charges recorded yet.
                </div>
              ) : (
                data.byDestination.map((d) => {
                  const val = d.subscriberChargeCentavos || d.count;
                  const pct = Math.max(4, Math.round((val / maxDestCharge) * 100));
                  return (
                    <button
                      key={d.name}
                      type="button"
                      onClick={() => onNavigate('calls', { destinationType: d.name })}
                      className="w-full grid grid-cols-[110px_1fr_92px] items-center gap-2.5 text-left group"
                    >
                      <span className="text-xs text-slate-700 dark:text-slate-300 truncate group-hover:underline">
                        {d.name} ({d.count})
                      </span>
                      <span className="h-2.5 glass-track block">
                        <span
                          className="block h-full rounded-full"
                          style={{ width: `${pct}%`, backgroundColor: accentHex }}
                        />
                      </span>
                      <span className="text-xs font-mono tabular-nums text-right text-slate-900 dark:text-slate-100">
                        {formatPhp(d.subscriberChargeCentavos)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Row 2: Department Spend + PBX Collector Status */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Spend by Department
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Subscriber allocation across assigned extensions
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('accounting')}
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline whitespace-nowrap"
            >
              Chargeback
            </button>
          </div>
          <div className="space-y-3">
            {data.byDepartment.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                No department call charges yet.
              </div>
            ) : (
              data.byDepartment.map((dept) => {
                const metric = dept.chargeCentavos || dept.calls;
                const pct = Math.max(4, Math.round((metric / maxDeptCharge) * 100));
                return (
                  <div key={dept.name} className="grid grid-cols-[130px_1fr_92px] items-center gap-2.5">
                    <span className="text-xs text-slate-700 dark:text-slate-300 truncate" title={dept.name}>
                      {dept.name} ({dept.calls})
                    </span>
                    <div className="h-2.5 glass-track">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${pct}%`, backgroundColor: accentHex }}
                      />
                    </div>
                    <span className="text-xs font-mono tabular-nums text-right font-medium text-slate-900 dark:text-slate-100">
                      {formatPhp(dept.chargeCentavos)}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="lg:col-span-7 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              PBX SMDR Collector Status
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('pbx')}
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline whitespace-nowrap"
            >
              Manage Controllers
            </button>
          </div>
          <div className="divide-y divide-slate-200/50 dark:divide-white/10">
            {data.controllers.map((pbx) => (
              <div key={pbx.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <Server className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {pbx.name} · {pbx.siteName}
                    </div>
                    <div className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                      {pbx.ipAddress}:{pbx.smdrPort} ·{' '}
                      {pbx.parserProfile === 'auto' && pbx.lastDetectedProfile
                        ? `auto (${pbx.lastDetectedProfile})`
                        : pbx.parserProfile}{' '}
                      · {pbx.recordsReceived} rec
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
          <div className="mt-3 pt-2 border-t border-slate-200/60 dark:border-white/10 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
            Last event ingested:{' '}
            {formatTimestamp(
              data.controllers.reduce<string | null>((latest, c) => {
                if (!c.lastRecordAt) return latest;
                if (!latest) return c.lastRecordAt;
                return c.lastRecordAt > latest ? c.lastRecordAt : latest;
              }, null)
            )}
          </div>
        </div>
      </div>

      {/* Row 3: Top Extensions + Trunk Groups Usage */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-6 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Top Extensions by Charge
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('calls')}
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline whitespace-nowrap"
            >
              View Call Records
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/70 dark:border-white/10 text-slate-600 dark:text-slate-400">
                <tr>
                  <th className="text-left py-2 font-medium">Extension / Owner</th>
                  <th className="text-right py-2 font-medium">Calls</th>
                  <th className="text-right py-2 font-medium">Talk</th>
                  <th className="text-right py-2 font-medium">Charge</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                {data.topExtensions.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-6 text-center text-slate-500 dark:text-slate-400">
                      No call activity recorded for the selected date range and site.
                    </td>
                  </tr>
                ) : (
                  data.topExtensions.map((ext, idx) => (
                    <tr
                      key={`${ext.pbxId}-${ext.extension}-${idx}`}
                      onClick={() =>
                        ext.extension !== 'System' &&
                        onNavigate('calls', { search: ext.extension, searchField: 'ext', searchOp: 'exact' })
                      }
                      className={`hover:bg-white/45 dark:hover:bg-white/5 transition-colors ${
                        ext.extension !== 'System' ? 'cursor-pointer' : ''
                      }`}
                    >
                      <td className="py-2.5">
                        <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                          {ext.extension}
                        </span>
                        <span className="text-slate-600 dark:text-slate-300 ml-2">{ext.employeeName}</span>
                        <span className="text-slate-500 dark:text-slate-400 ml-1.5">· {ext.pbxName}</span>
                      </td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{ext.calls}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{formatDuration(ext.durationSec)}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums font-medium">
                        {formatPhp(ext.chargeCentavos)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="lg:col-span-6 glass-panel p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Trunk Groups Usage
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('organization')}
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline whitespace-nowrap"
            >
              Trunk Mapping
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="border-b border-slate-200/70 dark:border-white/10 text-slate-600 dark:text-slate-400">
                <tr>
                  <th className="text-left py-2 font-medium">Trunk Group</th>
                  <th className="text-right py-2 font-medium">Calls</th>
                  <th className="text-right py-2 font-medium">Talk</th>
                  <th className="text-right py-2 font-medium">Base Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                {(data.trunkGroups ?? []).length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-6 text-center text-slate-500 dark:text-slate-400">
                      No trunk groups configured.
                    </td>
                  </tr>
                ) : (
                  (data.trunkGroups ?? []).map((tg) => (
                    <tr key={tg.id} className="hover:bg-white/45 dark:hover:bg-white/5 transition-colors">
                      <td className="py-2.5">
                        <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
                          {tg.groupCode}
                        </span>
                        <span className="text-slate-600 dark:text-slate-300 ml-2">{tg.name}</span>
                        <span className="text-slate-500 dark:text-slate-400 ml-1.5">· {tg.trunkType}</span>
                      </td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{tg.calls}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums">{formatDuration(tg.durationSec)}</td>
                      <td className="py-2.5 text-right font-mono tabular-nums font-medium">
                        {formatPhp(tg.baseCostCentavos)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
