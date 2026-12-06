import { Check, Download, FileSpreadsheet, FileText } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiDownload, apiFetch, formatTimestamp } from '../lib/api.ts';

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

export function ReportsAlertsView({ mode }: { mode: 'reports' | 'alerts' }) {
  const [catalog, setCatalog] = useState<ReportItem[]>([]);
  const [jobs, setJobs] = useState<ReportJob[]>([]);
  const [selectedReport, setSelectedReport] = useState('department_summary');
  const [preview, setPreview] = useState<{ title: string; columns: string[]; rows: Array<Array<string | number>> } | null>(null);
  const [exporting, setExporting] = useState(false);

  const [alerts, setAlerts] = useState<{ rules: Array<{ id: number; name: string; description: string; severity: string }>; events: AlertEvent[] }>({
    rules: [],
    events: [],
  });

  async function loadReports() {
    const res = await apiFetch<{ catalog: ReportItem[]; jobs: ReportJob[] }>('/api/v1/reports/catalog');
    setCatalog(res.catalog);
    setJobs(res.jobs);
  }

  async function loadPreview(reportType: string) {
    const res = await apiFetch<{ title: string; columns: string[]; rows: Array<Array<string | number>> }>(
      '/api/v1/reports/preview',
      {
        method: 'POST',
        body: JSON.stringify({ reportType }),
      }
    );
    setPreview(res);
  }

  async function loadAlerts() {
    const res = await apiFetch<typeof alerts>('/api/v1/alerts');
    setAlerts(res);
  }

  useEffect(() => {
    if (mode === 'reports') {
      loadReports();
      loadPreview(selectedReport);
    } else {
      loadAlerts();
    }
  }, [mode]);

  async function handleExport(format: 'csv' | 'xlsx' | 'pdf') {
    setExporting(true);
    try {
      const res = await apiFetch<{ jobId: number; fileName: string }>('/api/v1/reports/generate', {
        method: 'POST',
        body: JSON.stringify({ reportType: selectedReport, format }),
      });
      await apiDownload(`/api/v1/reports/${res.jobId}/download`, res.fileName);
      loadReports();
    } finally {
      setExporting(false);
    }
  }

  async function handleAckAlert(id: number) {
    await apiFetch(`/api/v1/alerts/${id}/acknowledge`, { method: 'POST' });
    loadAlerts();
  }

  if (mode === 'alerts') {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Toll Fraud & Operational Alerts</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Automated thresholds for high-cost calls, international IDD bursts, long durations, and SMDR clock events
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {alerts.rules.map((r) => (
            <div key={r.id} className="glass-panel rounded-2xl p-4">
              <div className="text-sm font-semibold">{r.name}</div>
              <div className="text-xs text-slate-600 dark:text-slate-400 mt-1">{r.description}</div>
            </div>
          ))}
        </div>

        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
            <h2 className="text-sm font-semibold">Alert Events</h2>
          </div>
          <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
            {alerts.events.length === 0 ? (
              <div className="p-6 text-center text-slate-500 dark:text-slate-400">No alert events recorded.</div>
            ) : (
              alerts.events.map((ev) => (
                <div key={ev.id} className="px-4 py-3 flex items-center justify-between gap-4">
                  <div>
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      {ev.title} · {ev.pbx_name || 'System'}
                    </div>
                    <div className="text-slate-600 dark:text-slate-400 mt-0.5">{ev.details}</div>
                    <div className="text-slate-500 dark:text-slate-400 font-mono mt-0.5">{formatTimestamp(ev.created_at)}</div>
                  </div>
                  {ev.acknowledged ? (
                    <span className="text-emerald-700 dark:text-emerald-400 font-medium shrink-0">
                      Ack by {ev.acknowledged_by}
                    </span>
                  ) : (
                    <button
                      onClick={() => handleAckAlert(ev.id)}
                      className="glass-btn-secondary inline-flex items-center gap-1 px-3 py-1.5 rounded-xl font-medium shrink-0"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Acknowledge</span>
                    </button>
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
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Accounting Reports & Exports</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            On-demand call accounting summaries, detail logs, and CSV / Excel / PDF exports
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            disabled={exporting}
            onClick={() => handleExport('csv')}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>CSV</span>
          </button>
          <button
            disabled={exporting}
            onClick={() => handleExport('xlsx')}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel (.xlsx)</span>
          </button>
          <button
            disabled={exporting}
            onClick={() => handleExport('pdf')}
            className="glass-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-xl whitespace-nowrap shrink-0"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Download PDF</span>
          </button>
        </div>
      </div>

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
                      <div className="text-slate-600 dark:text-slate-400">
                        {j.row_count} rows · {j.format.toUpperCase()} · {formatTimestamp(j.created_at)}
                      </div>
                    </div>
                    <button
                      onClick={() => apiDownload(`/api/v1/reports/${j.id}/download`, j.file_name)}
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
