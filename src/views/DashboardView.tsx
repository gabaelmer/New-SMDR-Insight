import { AlertTriangle, CheckCircle2, Play, RefreshCw, Server, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EChartPanel } from '../components/EChartPanel.tsx';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import { getAccentHex } from '../lib/theme.ts';
import type { UiThemeSettings, UserRole } from '../types/smdr.ts';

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
  byDepartment: Array<{ name: string; calls: number; chargeCentavos: number }>;
  topExtensions: Array<{ pbxId: number; pbxName: string; extension: string; employeeName: string; calls: number; durationSec: number; chargeCentavos: number }>;
  controllers: Array<{
    id: number;
    name: string;
    siteName: string;
    ipAddress: string;
    smdrPort: number;
    status: string;
    parserProfile: string;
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
  onNavigate: (tab: string) => void;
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

export function DashboardView({ siteFilter, darkMode, accentHue = 'teal', userRole, onNavigate }: DashboardViewProps) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [dateWindow, setDateWindow] = useState<DateWindow>('all');
  const [loading, setLoading] = useState(true);
  const [simRunning, setSimRunning] = useState(false);
  const [simNotice, setSimNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  async function loadDashboard() {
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
      setData(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load dashboard summary');
    } finally {
      setLoading(false);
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
      setTimeout(() => loadDashboard(), 280);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Simulator burst failed');
    } finally {
      setSimRunning(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-24 rounded-2xl glass-panel animate-pulse" />
          ))}
        </div>
        <div className="h-80 rounded-2xl glass-panel animate-pulse" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="glass-panel rounded-2xl p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg || 'Dashboard metrics are unavailable.'}</span>
        <button
          type="button"
          onClick={loadDashboard}
          className="glass-btn-secondary px-3 py-1.5 rounded-xl font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  const accentHex = getAccentHex(accentHue);
  const avgDuration = data.kpis.totalCalls > 0 ? Math.round(data.kpis.totalDurationSec / data.kpis.totalCalls) : 0;
  const canRunSimulator =
    data.simulator.listening &&
    (!userRole || userRole === 'Super Administrator' || userRole === 'System Administrator');

  const hourlyChartOption = {
    tooltip: { trigger: 'axis' },
    legend: {
      bottom: 0,
      textStyle: { color: darkMode ? '#cbd5e1' : '#475569', fontSize: 11 },
    },
    grid: { top: 20, right: 16, bottom: 38, left: 40 },
    xAxis: {
      type: 'category',
      data: data.byHour.map((h) => `${h.hour}:00`),
      axisLabel: { color: darkMode ? '#94a3b8' : '#64748b', fontSize: 11 },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: darkMode ? 'rgba(255,255,255,0.08)' : 'rgba(148,163,184,0.22)' } },
      axisLabel: { color: darkMode ? '#94a3b8' : '#64748b', fontSize: 11 },
    },
    series: [
      { name: 'Outbound', type: 'bar', stack: 'calls', itemStyle: { color: accentHex }, data: data.byHour.map((h) => h.outbound) },
      { name: 'Inbound', type: 'bar', stack: 'calls', itemStyle: { color: '#3b82f6' }, data: data.byHour.map((h) => h.inbound) },
      { name: 'Internal', type: 'bar', stack: 'calls', itemStyle: { color: '#94a3b8' }, data: data.byHour.map((h) => h.internal) },
    ],
  };

  const destChartOption = {
    tooltip: {
      trigger: 'item',
      formatter: (params: { name?: string; value?: number }) => {
        const val = typeof params.value === 'number' ? params.value : 0;
        return `${params.name || 'Destination'}<br/>Subscriber Charge: <b>${formatPhp(val)}</b>`;
      },
    },
    grid: { top: 12, right: 20, bottom: 24, left: 90 },
    xAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: darkMode ? 'rgba(255,255,255,0.08)' : 'rgba(148,163,184,0.22)' } },
      axisLabel: {
        color: darkMode ? '#94a3b8' : '#64748b',
        fontSize: 11,
        formatter: (v: number) => `₱${(v / 100).toFixed(0)}`,
      },
    },
    yAxis: {
      type: 'category',
      data: data.byDestination.map((d) => d.name).reverse(),
      axisLabel: { color: darkMode ? '#cbd5e1' : '#334155', fontSize: 11 },
    },
    series: [
      {
        name: 'Subscriber Charge',
        type: 'bar',
        barWidth: 16,
        itemStyle: { color: accentHex, borderRadius: [0, 6, 6, 0] },
        data: data.byDestination.map((d) => d.subscriberChargeCentavos).reverse(),
      },
    ],
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            Call Accounting Overview
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Correlated SMDR activity across connected Mitel MiVoice Business controllers
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 glass-subsurface border rounded-xl">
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
                onClick={() => setDateWindow(id)}
                className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                  dateWindow === id
                    ? 'glass-btn-primary'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={loadDashboard}
            disabled={loading}
            className="glass-btn-secondary p-2 rounded-xl shrink-0 disabled:opacity-60"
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
                className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Stream Live SMDR Burst</span>
              </button>
              <button
                onClick={() => handleSimulatorBurst(true)}
                disabled={simRunning}
                className="glass-btn-secondary px-3.5 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
              >
                Test Fragmented TCP
              </button>
            </>
          )}
        </div>
      </div>

      {simNotice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-xl text-slate-900 dark:text-slate-100">
          {simNotice}
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-xl border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {/* Primary KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Correlated Logical Calls</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {data.kpis.totalCalls.toLocaleString()}
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            Out {data.kpis.outboundCalls} · In {data.kpis.inboundCalls} · Int {data.kpis.internalCalls}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Subscriber Chargeback Total</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-teal-700 dark:text-teal-300 mt-1">
            {formatPhp(data.kpis.subscriberChargeCentavos)}
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            Base Cost {formatPhp(data.kpis.baseCostCentavos)} · VAT {formatPhp(data.kpis.taxCentavos)}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Connected Talk Time</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {formatDuration(data.kpis.totalDurationSec)}
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            Avg {formatDuration(avgDuration)} · Unanswered {data.kpis.unansweredCalls}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4">
          <div className="text-xs text-slate-600 dark:text-slate-400">Exceptions &amp; Quarantine</div>
          <div className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 mt-1">
            {data.kpis.unratedCalls + data.openQuarantine}
          </div>
          <div className="text-xs text-slate-600 dark:text-slate-400 mt-1.5 tabular-nums">
            <button onClick={() => onNavigate('calls')} className="hover:underline">
              Unrated {data.kpis.unratedCalls}
            </button>
            {' · '}
            <button onClick={() => onNavigate('inspector')} className="hover:underline">
              Quarantine {data.openQuarantine}
            </button>
            {' · '}
            <button onClick={() => onNavigate('alerts')} className="hover:underline">
              Alerts {data.openAlerts}
            </button>
          </div>
        </div>
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-7 glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Hourly Call Distribution
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Completed call volume grouped by hour and direction
              </p>
            </div>
          </div>
          {data.byHour.length === 0 ? (
            <div className="h-[260px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No SMDR call records yet for this filter. Waiting for controller stream or import.
            </div>
          ) : (
            <EChartPanel option={hourlyChartOption} height={260} dark={darkMode} />
          )}
        </div>

        <div className="lg:col-span-5 glass-panel rounded-2xl p-5">
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Subscriber Charges by Destination
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Philippine destination categories (Local, NDD, Mobile, IDD)
            </p>
          </div>
          {data.byDestination.length === 0 ? (
            <div className="h-[260px] flex items-center justify-center text-xs text-slate-500 dark:text-slate-400">
              No rated destination charges recorded yet.
            </div>
          ) : (
            <EChartPanel option={destChartOption} height={260} dark={darkMode} />
          )}
        </div>
      </div>

      {/* Operational Tables */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-6 glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Top Extensions by Charge
            </h2>
            <button
              onClick={() => onNavigate('calls')}
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline whitespace-nowrap"
            >
              View Call Records
            </button>
          </div>
          <table className="w-full text-xs">
            <thead className="border-b border-slate-200/70 dark:border-white/10 text-slate-600 dark:text-slate-400">
              <tr>
                <th className="text-left py-2 font-medium">Extension / Owner</th>
                <th className="text-right py-2 font-medium">Calls</th>
                <th className="text-right py-2 font-medium">Duration</th>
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
                  <tr key={`${ext.pbxId}-${ext.extension}-${idx}`} className="hover:bg-white/45 dark:hover:bg-white/5 transition-colors">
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

        <div className="lg:col-span-6 glass-panel rounded-2xl p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              PBX SMDR Collector Status
            </h2>
            <button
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
                      {pbx.name}
                    </div>
                    <div className="text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                      {pbx.ipAddress}:{pbx.smdrPort} · {pbx.parserProfile} · {pbx.recordsReceived} rec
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
            Last event ingested: {formatTimestamp(data.controllers[0]?.lastRecordAt)}
          </div>
        </div>
      </div>
    </div>
  );
}
