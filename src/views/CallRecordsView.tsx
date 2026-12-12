import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  PhoneIncoming,
  PhoneOutgoing,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CallDetailDrawer } from '../components/CallDetailDrawer.tsx';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import type { CallDirectionBucket, CallDirectionSummary, CallFilterPreset, CallRecordRow } from '../types/smdr.ts';

interface CallRecordsViewProps {
  siteFilter: string;
  initialFilters?: CallFilterPreset | null;
  onClearInitialFilters?: () => void;
}

type SortKey = 'started_at' | 'duration' | 'base_cost' | 'charge';

const EMPTY_BUCKET: CallDirectionBucket = {
  count: 0,
  answeredCount: 0,
  durationSec: 0,
  baseCostCentavos: 0,
  subscriberChargeCentavos: 0,
  taxCentavos: 0,
};

const EMPTY_DIRECTION_SUMMARY: CallDirectionSummary = {
  ALL: { ...EMPTY_BUCKET },
  OUTBOUND: { ...EMPTY_BUCKET },
  INBOUND: { ...EMPTY_BUCKET },
  INTERNAL: { ...EMPTY_BUCKET },
};

export function CallRecordsView({ siteFilter, initialFilters, onClearInitialFilters }: CallRecordsViewProps) {
  const [calls, setCalls] = useState<CallRecordRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [directionCounts, setDirectionCounts] = useState<{ ALL: number; OUTBOUND: number; INBOUND: number; INTERNAL: number }>({
    ALL: 0,
    OUTBOUND: 0,
    INBOUND: 0,
    INTERNAL: 0,
  });
  const [directionSummary, setDirectionSummary] = useState<CallDirectionSummary>(EMPTY_DIRECTION_SUMMARY);
  const [summaryLoaded, setSummaryLoaded] = useState(false);

  const [direction, setDirection] = useState(initialFilters?.direction || 'ALL');
  const [destType, setDestType] = useState(initialFilters?.destinationType || 'ALL');
  const [billingStatus, setBillingStatus] = useState(initialFilters?.billingStatus || 'ALL');
  const [outcome, setOutcome] = useState(initialFilters?.outcome || 'ALL');
  const [searchField, setSearchField] = useState<NonNullable<CallFilterPreset['searchField']>>(initialFilters?.searchField || 'any');
  const [searchOp, setSearchOp] = useState<NonNullable<CallFilterPreset['searchOp']>>(initialFilters?.searchOp || 'contains');
  const [search, setSearch] = useState(initialFilters?.search || '');
  const [debouncedSearch, setDebouncedSearch] = useState(initialFilters?.search || '');
  const [startDate, setStartDate] = useState(initialFilters?.startDate || '');
  const [endDate, setEndDate] = useState(initialFilters?.endDate || '');
  const [minDur, setMinDur] = useState(initialFilters?.minDur !== undefined ? String(initialFilters.minDur) : '');
  const [minCostPhp, setMinCostPhp] = useState(
    initialFilters?.minCost !== undefined ? String(Math.round(initialFilters.minCost / 100)) : ''
  );
  const [afterHoursOnly, setAfterHoursOnly] = useState(Boolean(initialFilters?.afterHours));
  const [sortBy, setSortBy] = useState<SortKey>('started_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  const [exportOpen, setExportOpen] = useState(false);
  const [copyNotice, setCopyNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [selectedCallId, setSelectedCallId] = useState<number | null>(null);

  useEffect(() => {
    if (!initialFilters) return;
    setDirection(initialFilters.direction || 'ALL');
    setDestType(initialFilters.destinationType || 'ALL');
    setBillingStatus(initialFilters.billingStatus || 'ALL');
    setOutcome(initialFilters.outcome || 'ALL');
    setSearchField(initialFilters.searchField || 'any');
    setSearchOp(initialFilters.searchOp || 'contains');
    setSearch(initialFilters.search || '');
    setDebouncedSearch(initialFilters.search || '');
    setStartDate(initialFilters.startDate || '');
    setEndDate(initialFilters.endDate || '');
    setMinDur(initialFilters.minDur !== undefined ? String(initialFilters.minDur) : '');
    setMinCostPhp(initialFilters.minCost !== undefined ? String(Math.round(initialFilters.minCost / 100)) : '');
    setAfterHoursOnly(Boolean(initialFilters.afterHours));
  }, [initialFilters]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const loadSeqRef = useRef(0);

  async function loadCalls(targetPage = page) {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setErrorMsg('');
    try {
      const qs = new URLSearchParams({
        page: String(targetPage),
        limit: '25',
        direction,
        destinationType: destType,
        billingStatus,
        outcome,
        sortBy,
        sortDir,
      });
      if (siteFilter !== 'all') qs.set('siteId', siteFilter);
      if (debouncedSearch.trim()) {
        qs.set('search', debouncedSearch.trim());
        qs.set('searchField', searchField);
        qs.set('searchOp', searchOp);
      }
      if (startDate) qs.set('startDate', startDate);
      if (endDate) qs.set('endDate', endDate);
      if (minDur.trim() !== '' && /^\d+$/.test(minDur.trim())) qs.set('minDur', minDur.trim());
      if (minCostPhp.trim() !== '' && /^\d+(\.\d{1,2})?$/.test(minCostPhp.trim())) {
        qs.set('minCost', String(Math.round(Number(minCostPhp.trim()) * 100)));
      }
      if (afterHoursOnly) qs.set('afterHours', '1');

      const res = await apiFetch<{
        items: CallRecordRow[];
        total: number;
        page: number;
        directionCounts?: { ALL: number; OUTBOUND: number; INBOUND: number; INTERNAL: number };
        directionSummary?: CallDirectionSummary;
      }>(`/api/v1/calls?${qs}`);
      if (seq !== loadSeqRef.current) return;
      setCalls(res.items);
      setTotal(res.total);
      setPage(res.page);
      if (res.directionCounts) {
        setDirectionCounts(res.directionCounts);
      }
      if (res.directionSummary) {
        setDirectionSummary(res.directionSummary);
      } else if (res.directionCounts) {
        setDirectionSummary({
          ALL: { ...EMPTY_BUCKET, count: res.directionCounts.ALL },
          OUTBOUND: { ...EMPTY_BUCKET, count: res.directionCounts.OUTBOUND },
          INBOUND: { ...EMPTY_BUCKET, count: res.directionCounts.INBOUND },
          INTERNAL: { ...EMPTY_BUCKET, count: res.directionCounts.INTERNAL },
        });
      }
      setSummaryLoaded(true);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load call records');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    loadCalls(1);
  }, [
    direction,
    destType,
    billingStatus,
    outcome,
    siteFilter,
    debouncedSearch,
    searchField,
    searchOp,
    startDate,
    endDate,
    minDur,
    minCostPhp,
    afterHoursOnly,
    sortBy,
    sortDir,
  ]);

  function handleResetFilters() {
    setDirection('ALL');
    setDestType('ALL');
    setBillingStatus('ALL');
    setOutcome('ALL');
    setSearchField('any');
    setSearchOp('contains');
    setSearch('');
    setDebouncedSearch('');
    setStartDate('');
    setEndDate('');
    setMinDur('');
    setMinCostPhp('');
    setAfterHoursOnly(false);
    onClearInitialFilters?.();
  }

  function handleSort(column: SortKey) {
    if (sortBy === column) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(column);
      setSortDir('desc');
    }
  }

  function escapeCsvCell(val: string | number): string {
    let s = String(val);
    if (/^[=+\-@\t\r]/.test(s)) {
      s = `'${s}`;
    }
    return `"${s.replace(/"/g, '""')}"`;
  }

  function buildExportRows() {
    const header = [
      'Timestamp',
      'Controller',
      'Employee',
      'Calling',
      'Called',
      'Destination',
      'Direction',
      'Category',
      'Outcome',
      'Billing',
      'Duration',
      'Base Cost PHP',
      'Subscriber Charge PHP',
    ];
    const rows = calls.map((c) => [
      formatTimestamp(c.started_at),
      c.pbx_name,
      c.employee_name || c.site_name,
      c.calling_party,
      c.called_party,
      c.normalized_number || c.dialed_digits || '',
      c.direction,
      c.destination_type,
      c.outcome,
      c.billing_status,
      formatDuration(c.total_duration_sec),
      (c.base_cost_centavos / 100).toFixed(2),
      (c.subscriber_charge_centavos / 100).toFixed(2),
    ]);
    return { header, rows };
  }

  function handleDownloadCsv() {
    const { header, rows } = buildExportRows();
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

  async function handleCopyFormat(fmt: 'csv' | 'tsv' | 'json') {
    if (calls.length === 0) return;
    let payload = '';
    if (fmt === 'json') {
      payload = JSON.stringify(calls, null, 2);
    } else {
      const { header, rows } = buildExportRows();
      const sep = fmt === 'tsv' ? '\t' : ',';
      payload = [header, ...rows]
        .map((r) => r.map((cell) => (fmt === 'csv' ? escapeCsvCell(cell) : String(cell).replace(/\t/g, ' '))).join(sep))
        .join('\n');
    }
    try {
      await navigator.clipboard.writeText(payload);
      setCopyNotice(`Copied ${calls.length} rows as ${fmt.toUpperCase()} to clipboard.`);
      setTimeout(() => setCopyNotice(''), 2500);
    } catch {
      setCopyNotice('Clipboard write unavailable in this context.');
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / 25));
  const hasFilters =
    direction !== 'ALL' ||
    destType !== 'ALL' ||
    billingStatus !== 'ALL' ||
    outcome !== 'ALL' ||
    search.trim() !== '' ||
    startDate !== '' ||
    endDate !== '' ||
    minDur !== '' ||
    minCostPhp !== '' ||
    afterHoursOnly;

  function renderSortHeader(label: string, col: SortKey, alignRight = false) {
    const active = sortBy === col;
    return (
      <button
        type="button"
        onClick={() => handleSort(col)}
        className={`inline-flex items-center gap-1 font-medium hover:text-slate-900 dark:hover:text-slate-100 ${
          alignRight ? 'ml-auto' : ''
        }`}
      >
        <span>{label}</span>
        {active && (sortDir === 'desc' ? <ArrowDown className="w-3 h-3" /> : <ArrowUp className="w-3 h-3" />)}
      </button>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">Call Records</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Correlated outbound, inbound, and internal telephone records. Click any row for raw SMDR, fixed-width byte inspection, and rating trace.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => loadCalls(page)}
            disabled={loading}
            className="glass-btn-secondary p-2 shrink-0 disabled:opacity-60"
            title="Refresh call records"
            aria-label="Refresh call records"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setExportOpen((o) => !o)}
            disabled={calls.length === 0}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export</span>
          </button>
        </div>
      </div>

      {exportOpen && (
        <div className="glass-panel p-3.5 flex flex-wrap items-center justify-between gap-3 ui-notice-enter">
          <div className="text-xs text-slate-700 dark:text-slate-300">
            Export {calls.length} visible row(s) on page {page}:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => handleCopyFormat('csv')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy CSV</span>
            </button>
            <button
              type="button"
              onClick={() => handleCopyFormat('tsv')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy Excel TSV</span>
            </button>
            <button
              type="button"
              onClick={() => handleCopyFormat('json')}
              className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium whitespace-nowrap"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>Copy JSON</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadCsv}
              className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download CSV</span>
            </button>
          </div>
        </div>
      )}

      {copyNotice && (
        <div className="glass-notice px-4 py-2 text-xs rounded-[14px] text-slate-900 dark:text-slate-100">
          {copyNotice}
        </div>
      )}

      {/* Inbound / Outbound / Internal Call Summary Cards */}
      {loading && !summaryLoaded ? (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {[1, 2, 3].map((n) => (
            <div key={n} className="glass-panel p-4 h-36 animate-pulse" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {(
            [
              {
                key: 'INBOUND',
                label: 'Inbound Calls',
                icon: PhoneIncoming,
                iconColor: 'text-sky-700 dark:text-sky-300',
              },
              {
                key: 'OUTBOUND',
                label: 'Outbound Calls',
                icon: PhoneOutgoing,
                iconColor: 'text-teal-700 dark:text-teal-300',
              },
              {
                key: 'INTERNAL',
                label: 'Internal Calls',
                icon: ArrowLeftRight,
                iconColor: 'text-indigo-700 dark:text-indigo-300',
              },
            ] as const
          ).map(({ key, label, icon: Icon, iconColor }) => {
            const bucket = directionSummary[key];
            const totalAll = directionSummary.ALL.count;
            const sharePct = totalAll > 0 ? ((bucket.count / totalAll) * 100).toFixed(1) : '0.0';
            const answerRate = bucket.count > 0 ? Math.round((bucket.answeredCount / bucket.count) * 100) : 0;
            const avgSec = bucket.count > 0 ? Math.round(bucket.durationSec / bucket.count) : 0;
            const missedCount = Math.max(0, bucket.count - bucket.answeredCount);
            const active = direction === key;

            return (
              <button
                key={key}
                type="button"
                aria-pressed={active}
                onClick={() => setDirection((prev) => (prev === key ? 'ALL' : key))}
                className={`glass-panel p-4 text-left transition-all cursor-pointer ${
                  active
                    ? 'ring-2 ring-teal-500/75 dark:ring-teal-400/75 bg-white/80 dark:bg-slate-900/70'
                    : 'hover:bg-white/75 dark:hover:bg-white/[0.06]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-7 h-7 rounded-lg bg-slate-900/5 dark:bg-white/10 flex items-center justify-center shrink-0">
                      <Icon className={`w-3.5 h-3.5 ${iconColor}`} />
                    </span>
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 truncate">{label}</span>
                  </div>
                  <span className="text-[11px] font-medium tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                    {active ? `Filtered · ${sharePct}%` : `${sharePct}% of total`}
                  </span>
                </div>

                <div className="mt-2.5 flex items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-2xl font-bold font-display tabular-nums text-slate-900 dark:text-slate-100">
                      {bucket.count.toLocaleString()}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-slate-400">calls</span>
                  </div>
                  <span className="text-xs font-medium tabular-nums text-slate-600 dark:text-slate-300">
                    {bucket.answeredCount.toLocaleString()} answered ({answerRate}%)
                  </span>
                </div>

                <div className="mt-3 pt-2.5 border-t border-slate-200/60 dark:border-white/10 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">Talk Time</div>
                    <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                      {formatDuration(bucket.durationSec)}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                      Avg {formatDuration(avgSec)}
                    </div>
                  </div>
                  <div className="text-right">
                    {key === 'OUTBOUND' || bucket.subscriberChargeCentavos > 0 ? (
                      <>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Billed Charge</div>
                        <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                          {formatPhp(bucket.subscriberChargeCentavos)}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          Base {formatPhp(bucket.baseCostCentavos)}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">Unanswered / Other</div>
                        <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100 mt-0.5">
                          {missedCount.toLocaleString()}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          No PSTN toll charge
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Filter Bar */}
      <div className="glass-panel p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={searchField}
            onChange={(e) => setSearchField(e.target.value as NonNullable<CallFilterPreset['searchField']>)}
            aria-label="Search field"
            className="glass-input px-2.5 py-1.5 text-xs"
          >
            <option value="any">Field: Any</option>
            <option value="ext">Extension</option>
            <option value="party">Dialed / Party</option>
            <option value="emp">Employee</option>
            <option value="acct">Account Code</option>
            <option value="cid">Call ID</option>
          </select>

          <select
            value={searchOp}
            onChange={(e) => setSearchOp(e.target.value as NonNullable<CallFilterPreset['searchOp']>)}
            aria-label="Search match operator"
            className="glass-input px-2.5 py-1.5 text-xs"
          >
            <option value="contains">Contains</option>
            <option value="starts">Starts with</option>
            <option value="ends">Ends with</option>
            <option value="exact">Exact</option>
          </select>

          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (debouncedSearch !== search) {
                    setDebouncedSearch(search);
                  } else {
                    loadCalls(1);
                  }
                }
              }}
              placeholder="Filter calls by extension, party, employee, or Call ID..."
              className="glass-input w-full pl-9 pr-8 py-1.5 text-xs"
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

          <div className="glass-seg">
            {(
              [
                ['ALL', 'All', directionCounts.ALL],
                ['OUTBOUND', 'Outbound', directionCounts.OUTBOUND],
                ['INBOUND', 'Inbound', directionCounts.INBOUND],
                ['INTERNAL', 'Internal', directionCounts.INTERNAL],
              ] as const
            ).map(([d, label, count]) => (
              <button
                key={d}
                type="button"
                aria-pressed={direction === d}
                onClick={() => setDirection(d)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label} <span className="opacity-65 ml-1 tabular-nums">{count}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={destType}
            onChange={(e) => setDestType(e.target.value)}
            aria-label="Destination category"
            className="glass-input px-2.5 py-1.5 text-xs"
          >
            <option value="ALL">All Categories</option>
            <option value="LOCAL">Local</option>
            <option value="NDD">NDD</option>
            <option value="MOBILE">Mobile</option>
            <option value="IDD">IDD</option>
            <option value="TOLL_FREE">Toll-Free</option>
            <option value="PRIVATE_NETWORK">Internal / Tie</option>
            <option value="INVALID">Invalid</option>
          </select>

          <select
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
            aria-label="Call outcome"
            className="glass-input px-2.5 py-1.5 text-xs"
          >
            <option value="ALL">All Outcomes</option>
            <option value="ANSWERED">Answered</option>
            <option value="UNANSWERED">Unanswered</option>
            <option value="BUSY">Busy</option>
            <option value="FAILED">Failed</option>
            <option value="TOLL_DENIED">Toll Denied</option>
            <option value="DND">DND</option>
          </select>

          <select
            value={billingStatus}
            onChange={(e) => setBillingStatus(e.target.value)}
            aria-label="Billing state"
            className="glass-input px-2.5 py-1.5 text-xs"
          >
            <option value="ALL">All Billing States</option>
            <option value="RATED">Rated</option>
            <option value="FREE">Free</option>
            <option value="UNRATED">Unrated</option>
          </select>

          <div className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
            <span>From</span>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="glass-input px-2 py-1 text-xs font-mono"
            />
            <span>To</span>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="glass-input px-2 py-1 text-xs font-mono"
            />
          </div>

          <input
            type="number"
            min={0}
            value={minDur}
            onChange={(e) => setMinDur(e.target.value)}
            placeholder="Min sec"
            aria-label="Minimum duration seconds"
            className="glass-input w-24 px-2.5 py-1.5 text-xs font-mono tabular-nums"
          />

          <input
            type="number"
            min={0}
            step="1"
            value={minCostPhp}
            onChange={(e) => setMinCostPhp(e.target.value)}
            placeholder="Min PHP"
            aria-label="Minimum charge PHP"
            className="glass-input w-24 px-2.5 py-1.5 text-xs font-mono tabular-nums"
          />

          {afterHoursOnly && (
            <button
              type="button"
              onClick={() => setAfterHoursOnly(false)}
              className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-[11px] whitespace-nowrap"
              title="Clear outside-business-hours filter"
            >
              <span>After hours</span>
              <X className="w-3 h-3" />
            </button>
          )}

          {hasFilters && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="glass-btn-secondary px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 ml-auto"
            >
              Reset All
            </button>
          )}
        </div>
      </div>

      {errorMsg && (
        <div className="px-4 py-2.5 text-xs rounded-[14px] border border-red-400/40 bg-red-500/15 backdrop-blur-sm text-red-900 dark:text-red-200">
          {errorMsg}
        </div>
      )}

      {/* High-Density Data Table */}
      <div className="glass-panel overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="glass-subsurface border-b text-slate-600 dark:text-slate-400">
              <tr>
                <th className="text-left px-4 py-2.5">{renderSortHeader('Started', 'started_at')}</th>
                <th className="text-left px-4 py-2.5 font-medium">Controller / Owner</th>
                <th className="text-left px-4 py-2.5 font-medium">Calling → Called</th>
                <th className="text-left px-4 py-2.5 font-medium">Destination</th>
                <th className="text-left px-4 py-2.5 font-medium">Classification</th>
                <th className="text-right px-4 py-2.5">{renderSortHeader('Duration', 'duration', true)}</th>
                <th className="text-right px-4 py-2.5">{renderSortHeader('Base Cost', 'base_cost', true)}</th>
                <th className="text-right px-4 py-2.5">{renderSortHeader('Charge', 'charge', true)}</th>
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
              className="glass-btn-secondary p-1.5 disabled:opacity-40"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              disabled={page >= totalPages}
              onClick={() => loadCalls(page + 1)}
              className="glass-btn-secondary p-1.5 disabled:opacity-40"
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
