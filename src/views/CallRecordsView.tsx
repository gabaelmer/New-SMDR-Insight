import { ChevronLeft, ChevronRight, Download, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { CallDetailDrawer } from '../components/CallDetailDrawer.tsx';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import type { CallRecordRow } from '../types/smdr.ts';

interface CallRecordsViewProps {
  siteFilter: string;
}

export function CallRecordsView({ siteFilter }: CallRecordsViewProps) {
  const [calls, setCalls] = useState<CallRecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [direction, setDirection] = useState('ALL');
  const [destType, setDestType] = useState('ALL');
  const [billingStatus, setBillingStatus] = useState('ALL');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [selectedCallId, setSelectedCallId] = useState<number | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  async function loadCalls(targetPage = page) {
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        page: String(targetPage),
        limit: '25',
        direction,
        destinationType: destType,
        billingStatus,
      });
      if (siteFilter !== 'all') qs.set('siteId', siteFilter);
      if (debouncedSearch.trim()) qs.set('search', debouncedSearch.trim());

      const res = await apiFetch<{ items: CallRecordRow[]; total: number; page: number }>(`/api/v1/calls?${qs}`);
      setCalls(res.items);
      setTotal(res.total);
      setPage(res.page);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load call records');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadCalls(1);
  }, [direction, destType, billingStatus, siteFilter, debouncedSearch]);

  function handleResetFilters() {
    setDirection('ALL');
    setDestType('ALL');
    setBillingStatus('ALL');
    setSearch('');
    setDebouncedSearch('');
  }

  function escapeCsvCell(val: string | number): string {
    let s = String(val);
    if (/^[=+\-@\t\r]/.test(s)) {
      s = `'${s}`;
    }
    return `"${s.replace(/"/g, '""')}"`;
  }

  function handleExportVisibleCsv() {
    const header = ['Timestamp', 'Controller', 'Calling', 'Called', 'Destination', 'Direction', 'Category', 'Outcome', 'Duration', 'Base Cost', 'Subscriber Charge'];
    const rows = calls.map((c) => [
      formatTimestamp(c.started_at),
      c.pbx_name,
      c.calling_party,
      c.called_party,
      c.normalized_number || c.dialed_digits || '',
      c.direction,
      c.destination_type,
      c.outcome,
      formatDuration(c.total_duration_sec),
      (c.base_cost_centavos / 100).toFixed(2),
      (c.subscriber_charge_centavos / 100).toFixed(2),
    ]);
    const csv = [header, ...rows].map((r) => r.map(escapeCsvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `smdr_calls_page_${page}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  const totalPages = Math.max(1, Math.ceil(total / 25));
  const hasFilters = direction !== 'ALL' || destType !== 'ALL' || billingStatus !== 'ALL' || search.trim() !== '';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Call Records</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Correlated outbound, inbound, and internal telephone records. Select any row for raw SMDR and rating trace.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => loadCalls(page)}
            disabled={loading}
            className="glass-btn-secondary p-2 rounded-xl shrink-0 disabled:opacity-60"
            title="Refresh call records"
            aria-label="Refresh call records"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={handleExportVisibleCsv}
            disabled={calls.length === 0}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export Page CSV</span>
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="glass-panel rounded-2xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && loadCalls(1)}
            placeholder="Search extension, employee, dialed number, or Call ID..."
            className="glass-input w-full pl-9 pr-8 py-1.5 text-xs rounded-xl"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              aria-label="Clear search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1 p-1 glass-subsurface border rounded-xl">
          {['ALL', 'OUTBOUND', 'INBOUND', 'INTERNAL'].map((d) => (
            <button
              key={d}
              onClick={() => setDirection(d)}
              className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                direction === d
                  ? 'glass-btn-primary'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {d === 'ALL' ? 'All' : d.charAt(0) + d.slice(1).toLowerCase()}
            </button>
          ))}
        </div>

        <select
          value={destType}
          onChange={(e) => setDestType(e.target.value)}
          className="glass-input px-2.5 py-1.5 text-xs rounded-xl"
        >
          <option value="ALL">All Categories</option>
          <option value="LOCAL">Local</option>
          <option value="NDD">NDD</option>
          <option value="MOBILE">Mobile</option>
          <option value="IDD">IDD</option>
          <option value="PRIVATE_NETWORK">Internal / Tie</option>
          <option value="INVALID">Invalid</option>
        </select>

        <select
          value={billingStatus}
          onChange={(e) => setBillingStatus(e.target.value)}
          className="glass-input px-2.5 py-1.5 text-xs rounded-xl"
        >
          <option value="ALL">All Billing States</option>
          <option value="RATED">Rated</option>
          <option value="FREE">Free</option>
          <option value="UNRATED">Unrated</option>
        </select>

        {hasFilters && (
          <button
            type="button"
            onClick={handleResetFilters}
            className="glass-btn-secondary px-3 py-1.5 text-xs font-medium rounded-xl whitespace-nowrap shrink-0"
          >
            Reset
          </button>
        )}
      </div>

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-xl border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {/* High-Density Data Table */}
      <div className="glass-panel rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Started</th>
                <th className="text-left px-4 py-2.5 font-medium">Controller / Site</th>
                <th className="text-left px-4 py-2.5 font-medium">Calling → Called</th>
                <th className="text-left px-4 py-2.5 font-medium">Destination</th>
                <th className="text-left px-4 py-2.5 font-medium">Classification</th>
                <th className="text-right px-4 py-2.5 font-medium">Duration</th>
                <th className="text-right px-4 py-2.5 font-medium">Base Cost</th>
                <th className="text-right px-4 py-2.5 font-medium">Charge</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
              {loading && calls.length === 0 ? (
                [1, 2, 3, 4, 5].map((n) => (
                  <tr key={n}>
                    <td colSpan={8} className="px-4 py-3">
                      <div className="h-5 rounded-lg bg-slate-200/60 dark:bg-white/10 animate-pulse" />
                    </td>
                  </tr>
                ))
              ) : calls.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-slate-500 dark:text-slate-400">
                    <div>No call records matched your active filters.</div>
                    {hasFilters && (
                      <button
                        type="button"
                        onClick={handleResetFilters}
                        className="mt-2 text-teal-700 dark:text-teal-300 font-medium hover:underline"
                      >
                        Clear active filters
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                calls.map((c) => (
                  <tr
                    key={c.id}
                    onClick={() => setSelectedCallId(c.id)}
                    className="hover:bg-white/45 dark:hover:bg-white/5 cursor-pointer transition-colors"
                  >
                    <td className="px-4 py-2.5 font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                      {formatTimestamp(c.started_at)}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-900 dark:text-slate-100">{c.pbx_name}</div>
                      <div className="text-slate-600 dark:text-slate-400">{c.employee_name || c.site_name}</div>
                    </td>
                    <td className="px-4 py-2.5 font-mono">
                      <div>{c.calling_party} → {c.called_party}</div>
                      <div className="text-slate-600 dark:text-slate-400">
                        {c.leg_count > 1 ? `${c.leg_count} legs · Transfer` : c.call_identifier || 'Single leg'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 font-mono">
                      <div>{c.normalized_number || c.dialed_digits || '—'}</div>
                      <div className="text-slate-600 dark:text-slate-400">{c.trunk_group_name || c.trunk_identifier || 'Internal'}</div>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-800 dark:text-slate-200">
                        {c.direction} · {c.destination_type}
                      </div>
                      <div
                        className={
                          c.billing_status === 'UNRATED'
                            ? 'text-amber-700 dark:text-amber-400'
                            : c.outcome !== 'ANSWERED'
                            ? 'text-slate-500 dark:text-slate-400'
                            : 'text-emerald-700 dark:text-emerald-400'
                        }
                      >
                        {c.outcome} · {c.billing_status}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums">
                      {formatDuration(c.total_duration_sec)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                      {formatPhp(c.base_cost_centavos)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatPhp(c.subscriber_charge_centavos)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="px-4 py-3 border-t border-slate-200/60 dark:border-white/10 flex items-center justify-between text-xs text-slate-600 dark:text-slate-400">
          <span className="tabular-nums">
            Showing {calls.length} of {total.toLocaleString()} logical calls · Page {page} of {totalPages}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              disabled={page <= 1}
              onClick={() => loadCalls(page - 1)}
              className="glass-btn-secondary p-1.5 rounded-lg disabled:opacity-40"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              disabled={page >= totalPages}
              onClick={() => loadCalls(page + 1)}
              className="glass-btn-secondary p-1.5 rounded-lg disabled:opacity-40"
              aria-label="Next page"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      <CallDetailDrawer callId={selectedCallId} onClose={() => setSelectedCallId(null)} />
    </div>
  );
}
