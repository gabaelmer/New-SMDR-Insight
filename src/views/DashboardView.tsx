import { AlertTriangle, CheckCircle2, Play, Server, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { EChartPanel } from '../components/EChartPanel.tsx';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';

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
  onNavigate: (tab: string) => void;
}

export function DashboardView({ siteFilter, darkMode, onNavigate }: DashboardViewProps) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [simRunning, setSimRunning] = useState(false);
  const [simNotice, setSimNotice] = useState('');

  async function loadDashboard() {
    setLoading(true);
    try {
      const qs = siteFilter !== 'all' ? `?siteId=${encodeURIComponent(siteFilter)}` : '';
      const res = await apiFetch<DashboardData>(`/api/v1/dashboard/summary${qs}`);
      setData(res);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadDashboard();
  }, [siteFilter]);

  async function handleSimulatorBurst(fragmented: boolean) {
    setSimRunning(true);
    setSimNotice('');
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
      setSimNotice(err instanceof Error ? err.message : 'Simulator burst failed');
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

  if (!data) return null;

  const avgDuration = data.kpis.totalCalls > 0 ? Math.round(data.kpis.totalDurationSec / data.kpis.totalCalls) : 0;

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
      { name: 'Outbound', type: 'bar', stack: 'calls', itemStyle: { color: '#0f766e' }, data: data.byHour.map((h) => h.outbound) },
      { name: 'Inbound', type: 'bar', stack: 'calls', itemStyle: { color: '#3b82f6' }, data: data.byHour.map((h) => h.inbound) },
      { name: 'Internal', type: 'bar', stack: 'calls', itemStyle: { color: '#94a3b8' }, data: data.byHour.map((h) => h.internal) },
    ],
  };

  const destChartOption = {
    tooltip: { trigger: 'item' },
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
        itemStyle: { color: '#0f766e', borderRadius: [0, 6, 6, 0] },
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

        <div className="flex items-center gap-2">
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
        </div>
      </div>

      {simNotice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-xl text-slate-900 dark:text-slate-100">
          {simNotice}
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
          <div className="text-xs text-slate-600 dark:text-slate-400">Exceptions & Quarantine</div>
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
          <EChartPanel option={hourlyChartOption} height={260} dark={darkMode} />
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
          <EChartPanel option={destChartOption} height={260} dark={darkMode} />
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
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline"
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
              {data.topExtensions.map((ext, idx) => (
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
              ))}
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
              className="text-xs font-medium text-teal-700 dark:text-teal-300 hover:underline"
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
          <div className="mt-3 pt-2 border-t border-slate-200/60 dark:border-white/10 text-xs text-slate-600 dark:text-slate-400">
            Last event ingested: {formatTimestamp(data.controllers[0]?.lastRecordAt)}
          </div>
        </div>
      </div>
    </div>
  );
}
