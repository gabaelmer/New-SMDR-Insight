import { Check, Download, FileSpreadsheet, FileText, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiDownload, apiFetch, formatTimestamp } from '../lib/api.ts';
import type { UserRole } from '../types/smdr.ts';

interface ReportItem {
  id: string;
  name: string;
  priority: string;
  category: string;
  description: string;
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

export function ReportsAlertsView({
  mode,
  siteFilter,
  userRole,
}: {
  mode: 'reports' | 'alerts';
  siteFilter: string;
  userRole?: UserRole;
}) {
  const canAckAlerts =
    !userRole ||
    ['Super Administrator', 'System Administrator', 'Billing Administrator', 'Department Manager', 'Supervisor'].includes(
      userRole
    );
  const [catalog, setCatalog] = useState<ReportItem[]>([]);
  const [jobs, setJobs] = useState<ReportJob[]>([]);
  const [selectedReport, setSelectedReport] = useState('department_summary');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [preview, setPreview] = useState<{ title: string; columns: string[]; rows: Array<Array<string | number>> } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [alertFilter, setAlertFilter] = useState<'all' | 'open' | 'ack'>('all');

  const [alerts, setAlerts] = useState<{ rules: Array<{ id: number; name: string; description: string; severity: string }>; events: AlertEvent[] }>({
    rules: [],
    events: [],
  });

  const numericSiteId = siteFilter !== 'all' ? Number(siteFilter) : undefined;

  async function loadReports() {
    try {
      const res = await apiFetch<{ catalog: ReportItem[]; jobs: ReportJob[] }>('/api/v1/reports/catalog');
      setCatalog(res.catalog);
      setJobs(res.jobs);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load report catalog');
    }
  }

  async function loadPreview(reportType: string, range?: { start?: string; end?: string }) {
    setErrorMsg('');
    const sDate = range ? range.start : startDate;
    const eDate = range ? range.end : endDate;
    try {
      const res = await apiFetch<{ title: string; columns: string[]; rows: Array<Array<string | number>> }>(
        '/api/v1/reports/preview',
        {
          method: 'POST',
          body: JSON.stringify({
            reportType,
            siteId: numericSiteId,
            startDate: sDate || undefined,
            endDate: eDate || undefined,
          }),
        }
      );
      setPreview(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to preview report');
    }
  }

  async function loadAlerts() {
    setErrorMsg('');
    try {
      const res = await apiFetch<typeof alerts>('/api/v1/alerts');
      setAlerts(res);
    } catch (err) {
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

  async function handleExport(format: 'csv' | 'xlsx' | 'pdf') {
    setExporting(true);
    setErrorMsg('');
    setNotice('');
    try {
      const res = await apiFetch<{ jobId: number; fileName: string }>('/api/v1/reports/generate', {
        method: 'POST',
        body: JSON.stringify({
          reportType: selectedReport,
          format,
          siteId: numericSiteId,
          startDate: startDate || undefined,
          endDate: endDate || undefined,
        }),
      });
      await apiDownload(`/api/v1/reports/${res.jobId}/download`, res.fileName);
      setNotice(`Generated and downloaded ${res.fileName}.`);
      loadReports();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Report export failed');
    } finally {
      setExporting(false);
    }
  }

  async function handleAckAlert(id: number) {
    setErrorMsg('');
    try {
      await apiFetch(`/api/v1/alerts/${id}/acknowledge`, { method: 'POST' });
      loadAlerts();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to acknowledge alert');
    }
  }

  if (mode === 'alerts') {
    const filteredEvents = alerts.events.filter((ev) => {
      if (alertFilter === 'open') return !ev.acknowledged;
      if (alertFilter === 'ack') return Boolean(ev.acknowledged);
      return true;
    });

    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Toll Fraud &amp; Operational Alerts</h1>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Automated thresholds for high-cost calls, international IDD bursts, long durations, and SMDR clock events
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadAlerts}
              className="glass-btn-secondary p-2 rounded-xl shrink-0"
              title="Refresh alerts"
              aria-label="Refresh alerts"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <div className="flex items-center gap-1 p-1 glass-subsurface border rounded-xl text-xs">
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
                  onClick={() => setAlertFilter(id)}
                  className={`px-2.5 py-1 font-medium rounded-lg transition-colors whitespace-nowrap ${
                    alertFilter === id
                      ? 'glass-btn-primary'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {errorMsg && (
          <div className="px-4 py-2.5 text-xs rounded-xl border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
            {errorMsg}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {alerts.rules.map((r) => (
            <div key={r.id} className="glass-panel rounded-2xl p-4">
              <div className="text-sm font-semibold">{r.name}</div>
              <div className="text-xs text-slate-600 dark:text-slate-400 mt-1">{r.description}</div>
            </div>
          ))}
        </div>

        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Alert Events</h2>
            <span className="text-xs text-slate-600 dark:text-slate-400 tabular-nums">{filteredEvents.length} events</span>
          </div>
          <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
            {filteredEvents.length === 0 ? (
              <div className="p-6 text-center text-slate-500 dark:text-slate-400">No matching alert events recorded.</div>
            ) : (
              filteredEvents.map((ev) => (
                <div key={ev.id} className="px-4 py-3 flex items-center justify-between gap-4">
                  <div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      {ev.title} · {ev.pbx_name || 'System'}
                    </div>
                    <div className="text-slate-600 dark:text-slate-400 mt-0.5">{ev.details}</div>
                    <div className="text-slate-500 dark:text-slate-400 font-mono mt-0.5 tabular-nums">{formatTimestamp(ev.created_at)}</div>
                  </div>
                  {ev.acknowledged ? (
                    <span className="text-emerald-700 dark:text-emerald-400 font-medium shrink-0">
                      Ack by {ev.acknowledged_by}
                    </span>
                  ) : canAckAlerts ? (
                    <button
                      onClick={() => handleAckAlert(ev.id)}
                      className="glass-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 rounded-xl font-medium shrink-0 whitespace-nowrap"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Acknowledge</span>
                    </button>
                  ) : (
                    <span className="text-amber-700 dark:text-amber-300 font-medium shrink-0">Open</span>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Accounting Reports &amp; Exports</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            On-demand call accounting summaries, detail logs, and CSV / Excel / PDF exports
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs">
            <input
              type="date"
              aria-label="Report start date"
              value={startDate}
              onChange={(e) => {
                const v = e.target.value;
                setStartDate(v);
                loadPreview(selectedReport, { start: v, end: endDate });
              }}
              className="glass-input px-2.5 py-1.5 rounded-xl font-mono text-xs"
            />
            <span className="text-slate-500 dark:text-slate-400">to</span>
            <input
              type="date"
              aria-label="Report end date"
              value={endDate}
              onChange={(e) => {
                const v = e.target.value;
                setEndDate(v);
                loadPreview(selectedReport, { start: startDate, end: v });
              }}
              className="glass-input px-2.5 py-1.5 rounded-xl font-mono text-xs"
            />
            {(startDate || endDate) && (
              <button
                type="button"
                onClick={() => {
                  setStartDate('');
                  setEndDate('');
                  loadPreview(selectedReport, { start: '', end: '' });
                }}
                className="glass-btn-secondary px-2 py-1.5 rounded-xl text-xs"
              >
                Clear
              </button>
            )}
          </div>
          <button
            disabled={exporting}
            onClick={() => handleExport('csv')}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </button>
          <button
            disabled={exporting}
            onClick={() => handleExport('xlsx')}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel (.xlsx)</span>
          </button>
          <button
            disabled={exporting}
            onClick={() => handleExport('pdf')}
            className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{exporting ? 'Exporting...' : 'Download PDF'}</span>
          </button>
        </div>
      </div>

      {notice && (
        <div className="glass-notice px-4 py-2.5 text-xs rounded-xl text-slate-900 dark:text-slate-100">
          {notice}
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-xl border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-4 glass-panel rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 text-sm font-semibold">
            Report Catalog
          </div>
          <div className="max-h-[460px] overflow-y-auto divide-y divide-slate-200/50 dark:divide-white/10">
            {catalog.map((item) => {
              const selected = selectedReport === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => {
                    setSelectedReport(item.id);
                    loadPreview(item.id);
                  }}
                  style={selected ? { backgroundColor: 'var(--accent-soft)' } : undefined}
                  className={`w-full text-left px-4 py-3 transition-colors ${
                    selected
                      ? 'text-slate-950 dark:text-white'
                      : 'hover:bg-white/45 dark:hover:bg-white/5'
                  }`}
                >
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span>{item.name}</span>
                    <span className="font-mono text-slate-500 dark:text-slate-400">{item.priority}</span>
                  </div>
                  <div className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">{item.description}</div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="lg:col-span-8 space-y-4">
          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
              <h2 className="text-sm font-semibold">{preview?.title || 'Preview'}</h2>
              <span className="text-xs text-slate-600 dark:text-slate-400 tabular-nums">{preview?.rows.length ?? 0} rows</span>
            </div>
            <div className="overflow-x-auto max-h-80">
              {preview && (
                <table className="w-full text-xs">
                  <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                    <tr>
                      {preview.columns.map((c) => (
                        <th key={c} className="text-left px-3 py-2 font-medium whitespace-nowrap">
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                    {preview.rows.length === 0 ? (
                      <tr>
                        <td colSpan={preview.columns.length} className="px-3 py-6 text-center text-slate-500 dark:text-slate-400">
                          No matching records for this report.
                        </td>
                      </tr>
                    ) : (
                      preview.rows.slice(0, 50).map((row, rIdx) => (
                        <tr key={rIdx} className="hover:bg-white/40 dark:hover:bg-white/5">
                          {row.map((cell, cIdx) => (
                            <td key={cIdx} className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">
                              {String(cell)}
                            </td>
                          ))}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="glass-panel rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 text-sm font-semibold">
              Export Archive
            </div>
            <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
              {jobs.length === 0 ? (
                <div className="p-4 text-slate-500 dark:text-slate-400">No exported reports yet.</div>
              ) : (
                jobs.slice(0, 8).map((j) => (
                  <div key={j.id} className="px-4 py-2.5 flex items-center justify-between">
                    <div>
                      <div className="font-mono font-medium">{j.file_name}</div>
                      <div className="text-slate-600 dark:text-slate-400 tabular-nums">
                        {j.row_count} rows · {j.format.toUpperCase()} · {formatTimestamp(j.created_at)}
                      </div>
                    </div>
                    <button
                      onClick={() =>
                        apiDownload(`/api/v1/reports/${j.id}/download`, j.file_name).catch((err) =>
                          setErrorMsg(err instanceof Error ? err.message : 'Download failed')
                        )
                      }
                      className="text-teal-700 dark:text-teal-300 font-medium hover:underline"
                    >
                      Download
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
