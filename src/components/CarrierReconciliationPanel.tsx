import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { type ChangeEvent, type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { apiDownload, apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
import type { UserRole } from '../types/smdr.ts';
import { Notice } from './Notice.tsx';

type ReconciliationStatus = 'matched' | 'variance' | 'unmatched_invoice' | 'unmatched_smdr';

interface BillingPeriodOption {
  id: number;
  period_code: string;
  start_date: string;
  end_date: string;
  status: string;
}

interface ColumnMap {
  date: string;
  number: string;
  duration: string;
  amount: string;
}

interface CsvPreviewResponse {
  fileName: string;
  headers: string[];
  suggestedMap: ColumnMap;
  totalRows: number;
  previewRows: string[][];
}

interface ReconciliationBatch {
  id: number;
  name: string;
  carrier_name: string;
  billing_period_id: number | null;
  period_start: string | null;
  period_end: string | null;
  file_name: string;
  column_map_json: string;
  duration_tolerance_sec: number;
  amount_tolerance_centavos: number;
  date_tolerance_days: number;
  total_invoice_lines: number;
  matched_count: number;
  variance_count: number;
  unmatched_invoice_count: number;
  unmatched_smdr_count: number;
  invoice_total_centavos: number;
  smdr_total_centavos: number;
  variance_centavos: number;
  created_by: string;
  created_at: string;
}

interface ReconciliationItem {
  id: number;
  batch_id: number;
  row_number: number | null;
  status: ReconciliationStatus;
  invoice_date: string | null;
  invoice_number: string | null;
  invoice_normalized_number: string | null;
  invoice_duration_sec: number | null;
  invoice_amount_centavos: number | null;
  logical_call_id: number | null;
  smdr_date: string | null;
  smdr_number: string | null;
  smdr_duration_sec: number | null;
  smdr_base_cost_centavos: number | null;
  smdr_subscriber_charge_centavos: number | null;
  duration_diff_sec: number | null;
  amount_diff_centavos: number | null;
  match_note: string | null;
}

interface BatchDetailResponse {
  batch: ReconciliationBatch;
  items: ReconciliationItem[];
  totalItems: number;
}

interface CarrierReconciliationPanelProps {
  periods: BillingPeriodOption[];
  userRole?: UserRole;
  defaultPeriodId?: number | null;
}

const STATUS_META: Record<ReconciliationStatus, { label: string; textClass: string }> = {
  matched: {
    label: 'Matched',
    textClass: 'text-emerald-700 dark:text-emerald-300',
  },
  variance: {
    label: 'Variance',
    textClass: 'text-amber-800 dark:text-amber-300',
  },
  unmatched_invoice: {
    label: 'Invoice only',
    textClass: 'text-sky-700 dark:text-sky-300',
  },
  unmatched_smdr: {
    label: 'SMDR only',
    textClass: 'text-rose-700 dark:text-rose-300',
  },
};

const PAGE_SIZE = 100;

export function CarrierReconciliationPanel({
  periods,
  userRole,
  defaultPeriodId,
}: CarrierReconciliationPanelProps) {
  const canView =
    !userRole ||
    ['Super Administrator', 'System Administrator', 'Billing Administrator', 'Auditor'].includes(userRole);
  const canManage =
    !userRole || ['Super Administrator', 'System Administrator', 'Billing Administrator'].includes(userRole);

  const [batches, setBatches] = useState<ReconciliationBatch[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<number | null>(null);
  const [detail, setDetail] = useState<BatchDetailResponse | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | ReconciliationStatus>('all');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [offset, setOffset] = useState(0);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<CsvPreviewResponse | null>(null);
  const [columnMap, setColumnMap] = useState<ColumnMap>({
    date: '',
    number: '',
    duration: '',
    amount: '',
  });
  const [batchName, setBatchName] = useState('');
  const [carrierName, setCarrierName] = useState('');
  const [billingPeriodId, setBillingPeriodId] = useState<string>(defaultPeriodId ? String(defaultPeriodId) : '');
  const [durationTolSec, setDurationTolSec] = useState('5');
  const [amountTolPhp, setAmountTolPhp] = useState('0.50');
  const [dateTolDays, setDateTolDays] = useState('0');
  const [showImportForm, setShowImportForm] = useState(true);

  const [loadingBatches, setLoadingBatches] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const batchesSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      batchesSeqRef.current += 1;
      previewSeqRef.current += 1;
      detailSeqRef.current += 1;
    };
  }, []);

  const loadBatches = useCallback(async (preferId?: number | null) => {
    if (!canView) return;
    const seq = ++batchesSeqRef.current;
    setLoadingBatches(true);
    try {
      const res = await apiFetch<{ batches: ReconciliationBatch[] }>('/api/v1/accounting/reconciliation');
      if (!mountedRef.current || seq !== batchesSeqRef.current) return;
      setErrorMsg('');
      setBatches(res.batches);
      setSelectedBatchId((prev) => {
        if (preferId && res.batches.some((b) => b.id === preferId)) return preferId;
        if (prev && res.batches.some((b) => b.id === prev)) return prev;
        return res.batches[0]?.id ?? null;
      });
      if (res.batches.length === 0) {
        setShowImportForm(true);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== batchesSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load reconciliation batches.');
    } finally {
      if (mountedRef.current && seq === batchesSeqRef.current) {
        setLoadingBatches(false);
      }
    }
  }, [canView]);

  const loadBatchDetail = useCallback(
    async (batchId: number, status: string, search: string, pageOffset: number) => {
      if (!canView) return;
      const seq = ++detailSeqRef.current;
      setLoadingDetail(true);
      try {
        const params = new URLSearchParams();
        if (status !== 'all') params.set('status', status);
        if (search.trim()) params.set('search', search.trim());
        params.set('limit', String(PAGE_SIZE));
        params.set('offset', String(pageOffset));
        const res = await apiFetch<BatchDetailResponse>(
          `/api/v1/accounting/reconciliation/${batchId}?${params.toString()}`
        );
        if (!mountedRef.current || seq !== detailSeqRef.current) return;
        setErrorMsg('');
        setDetail(res);
      } catch (err) {
        if (!mountedRef.current || seq !== detailSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load reconciliation details.');
      } finally {
        if (mountedRef.current && seq === detailSeqRef.current) {
          setLoadingDetail(false);
        }
      }
    },
    [canView]
  );

  useEffect(() => {
    loadBatches();
  }, [loadBatches]);

  useEffect(() => {
    if (selectedBatchId !== null) {
      setDetail((prev) => (prev && prev.batch.id === selectedBatchId ? prev : null));
      loadBatchDetail(selectedBatchId, statusFilter, appliedSearch, offset);
    } else {
      setDetail(null);
    }
  }, [selectedBatchId, statusFilter, appliedSearch, offset, loadBatchDetail]);

  if (!canView) {
    return (
      <div className="glass-panel rounded-[18px] p-6 text-sm text-slate-700 dark:text-slate-300">
        Your role does not have permission to view carrier invoice reconciliation.
      </div>
    );
  }

  async function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    const seq = ++previewSeqRef.current;
    setErrorMsg('');
    setNotice('');
    setSelectedFile(file);
    setPreview(null);
    if (!file) {
      setPreviewing(false);
      return;
    }

    const baseName = file.name.replace(/\.csv$/i, '').replace(/[_-]+/g, ' ').trim();
    if (!batchName.trim() && baseName) {
      setBatchName(baseName.slice(0, 100));
    }

    setPreviewing(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const res = await apiFetch<CsvPreviewResponse>('/api/v1/accounting/reconciliation/preview-csv', {
        method: 'POST',
        body: formData,
      });
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setPreview(res);
      setColumnMap({
        date: res.suggestedMap.date || '',
        number: res.suggestedMap.number || '',
        duration: res.suggestedMap.duration || '',
        amount: res.suggestedMap.amount || '',
      });
    } catch (err) {
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to preview CSV file.');
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) {
        setPreviewing(false);
      }
    }
  }

  function clearImportSelection() {
    previewSeqRef.current += 1;
    setPreviewing(false);
    setSelectedFile(null);
    setPreview(null);
    setColumnMap({ date: '', number: '', duration: '', amount: '' });
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  async function handleRunReconciliation(e: FormEvent) {
    e.preventDefault();
    if (importing || previewing) return;
    setErrorMsg('');
    setNotice('');
    if (!selectedFile || !preview) {
      setErrorMsg('Please select a carrier invoice CSV file first.');
      return;
    }
    if (!batchName.trim()) {
      setErrorMsg('Please enter a name for this reconciliation batch.');
      return;
    }
    if (!columnMap.date || !columnMap.number || !columnMap.duration || !columnMap.amount) {
      setErrorMsg('Map all four required columns (Date, Dialed Number, Duration, and Amount) before running.');
      return;
    }

    const durTolRaw = durationTolSec.trim() === '' ? 0 : Number(durationTolSec);
    if (!Number.isFinite(durTolRaw) || durTolRaw < 0 || durTolRaw > 3600) {
      setErrorMsg('Duration tolerance must be a number between 0 and 3600 seconds.');
      return;
    }
    const amtTolPhpNum = amountTolPhp.trim() === '' ? 0 : Number(amountTolPhp);
    if (!Number.isFinite(amtTolPhpNum) || amtTolPhpNum < 0 || amtTolPhpNum > 10000) {
      setErrorMsg('Amount tolerance must be a number between 0 and 10,000.00.');
      return;
    }
    const dateTolRaw = dateTolDays.trim() === '' ? 0 : Number(dateTolDays);
    if (!Number.isFinite(dateTolRaw) || dateTolRaw < 0 || dateTolRaw > 7) {
      setErrorMsg('Date tolerance must be a number between 0 and 7 days.');
      return;
    }

    const durTol = Math.round(durTolRaw);
    const amtTolCentavos = Math.round(amtTolPhpNum * 100);
    const dTol = Math.round(dateTolRaw);

    setImporting(true);
    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('name', batchName.trim());
      formData.append('carrierName', carrierName.trim());
      if (billingPeriodId) formData.append('billingPeriodId', billingPeriodId);
      formData.append('durationToleranceSec', String(durTol));
      formData.append('amountToleranceCentavos', String(amtTolCentavos));
      formData.append('dateToleranceDays', String(dTol));
      formData.append('columnMap', JSON.stringify(columnMap));

      const res = await apiFetch<{ batch: ReconciliationBatch; skippedRows: number }>(
        '/api/v1/accounting/reconciliation/import',
        { method: 'POST', body: formData }
      );
      if (!mountedRef.current) return;
      setNotice(
        `Reconciled "${res.batch.name}" (${res.batch.total_invoice_lines} lines: ${res.batch.matched_count} matched, ${res.batch.variance_count} variance, ${res.batch.unmatched_invoice_count} invoice only, ${res.batch.unmatched_smdr_count} SMDR only${res.skippedRows > 0 ? `, ${res.skippedRows} skipped` : ''}).`
      );
      clearImportSelection();
      setBatchName('');
      setStatusFilter('all');
      setSearchInput('');
      setAppliedSearch('');
      setOffset(0);
      const isSameSelected = selectedBatchId === res.batch.id;
      const isDefaultQuery =
        statusFilter === 'all' && appliedSearch === '' && offset === 0;
      setShowImportForm(false);
      await loadBatches(res.batch.id);
      if (!mountedRef.current) return;
      setSelectedBatchId(res.batch.id);
      if (isSameSelected && isDefaultQuery) {
        await loadBatchDetail(res.batch.id, 'all', '', 0);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Carrier reconciliation failed.');
      }
    } finally {
      if (mountedRef.current) {
        setImporting(false);
      }
    }
  }

  async function handleExportCsv() {
    if (!detail || exporting) return;
    setErrorMsg('');
    setExporting(true);
    try {
      const q = statusFilter !== 'all' ? `?status=${encodeURIComponent(statusFilter)}` : '';
      const safeName = detail.batch.name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || `batch-${detail.batch.id}`;
      await apiDownload(
        `/api/v1/accounting/reconciliation/${detail.batch.id}/export${q}`,
        `reconciliation-${safeName}.csv`
      );
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to export reconciliation CSV.');
      }
    } finally {
      if (mountedRef.current) {
        setExporting(false);
      }
    }
  }

  async function handleDeleteBatch(batchId: number) {
    if (deleting) return;
    setErrorMsg('');
    setNotice('');
    setDeleting(true);
    try {
      await apiFetch(`/api/v1/accounting/reconciliation/${batchId}`, { method: 'DELETE' });
      if (!mountedRef.current) return;
      setConfirmDeleteId(null);
      if (selectedBatchId === batchId) {
        setDetail(null);
      }
      setNotice('Reconciliation batch deleted. Historical SMDR calls and billing periods were unchanged.');
      await loadBatches(null);
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to delete reconciliation batch.');
      }
    } finally {
      if (mountedRef.current) {
        setDeleting(false);
      }
    }
  }

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    setOffset(0);
    setAppliedSearch(searchInput.trim());
  }

  const activeBatch = detail?.batch ?? batches.find((b) => b.id === selectedBatchId) ?? null;
  const totalPages = detail ? Math.max(1, Math.ceil(detail.totalItems / PAGE_SIZE)) : 1;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const allColumnsMapped = Boolean(columnMap.date && columnMap.number && columnMap.duration && columnMap.amount);

  return (
    <div className="space-y-5 min-w-0">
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

      {/* Import Section */}
      {canManage && (
        <section className="glass-panel rounded-[18px] p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <FileSpreadsheet className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5 shrink-0" />
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Import Carrier Invoice CSV
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                  Matches invoice lines against outbound SMDR calls by dialed number, date, and duration tolerance without altering call records or locked periods.
                </p>
              </div>
            </div>
            {batches.length > 0 && (
              <button
                type="button"
                onClick={() => setShowImportForm((v) => !v)}
                className="glass-btn-secondary px-3 py-2 min-h-[40px] sm:min-h-0 text-xs font-medium rounded-[11px] whitespace-nowrap"
              >
                {showImportForm ? 'Hide Upload Form' : 'New Reconciliation'}
              </button>
            )}
          </div>

          {showImportForm && (
            <form onSubmit={handleRunReconciliation} className="space-y-4 pt-1">
              <fieldset disabled={importing} className="space-y-4 min-w-0 border-0 p-0 m-0 disabled:opacity-75">
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="md:col-span-2">
                  <label
                    htmlFor="recon-csv-file"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Carrier Invoice File (CSV)
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={fileInputRef}
                      id="recon-csv-file"
                      type="file"
                      accept=".csv,text/csv"
                      onChange={handleFileChange}
                      className="glass-input w-full sm:flex-1 min-w-0 min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px] file:mr-3 file:rounded-md file:border-0 file:bg-slate-200 dark:file:bg-slate-700 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-slate-800 dark:file:text-slate-100"
                    />
                    {selectedFile && (
                      <button
                        type="button"
                        onClick={clearImportSelection}
                        className="glass-btn-secondary px-2.5 py-2 min-h-[40px] sm:min-h-0 text-xs rounded-[11px] whitespace-nowrap"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  {previewing && (
                    <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">Reading CSV headers and sample rows...</p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="recon-batch-name"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Batch Name
                  </label>
                  <input
                    id="recon-batch-name"
                    type="text"
                    required
                    maxLength={120}
                    placeholder="e.g. Carrier Statement Dec 2026"
                    value={batchName}
                    onChange={(e) => setBatchName(e.target.value)}
                    className="glass-input w-full min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="recon-carrier-name"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                  >
                    Carrier Name (optional)
                  </label>
                  <input
                    id="recon-carrier-name"
                    type="text"
                    maxLength={100}
                    placeholder="e.g. Primary SIP Provider"
                    value={carrierName}
                    onChange={(e) => setCarrierName(e.target.value)}
                    className="glass-input w-full min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px]"
                  />
                </div>
              </div>

              {preview && (
                <div className="space-y-4 border-t border-slate-300/50 dark:border-white/10 pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Column Mapping ({preview.fileName} · {preview.totalRows.toLocaleString()} row{preview.totalRows === 1 ? '' : 's'})
                    </span>
                    <span className="text-slate-600 dark:text-slate-400">
                      Auto-detected headers can be adjusted before matching.
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {(
                      [
                        ['date', 'Call Date Column'],
                        ['number', 'Dialed Number Column'],
                        ['duration', 'Duration Column'],
                        ['amount', 'Billed Amount Column'],
                      ] as const
                    ).map(([key, label]) => (
                      <div key={key}>
                        <label
                          htmlFor={`recon-map-${key}`}
                          className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                        >
                          {label}
                        </label>
                        <select
                          id={`recon-map-${key}`}
                          value={columnMap[key]}
                          onChange={(e) => setColumnMap((prev) => ({ ...prev, [key]: e.target.value }))}
                          className="glass-input w-full min-h-[40px] sm:min-h-0 px-2.5 py-2 text-xs rounded-[11px]"
                        >
                          <option value="">Select column...</option>
                          {preview.headers.map((h, idx) => (
                            <option key={`${h}-${idx}`} value={h}>
                              {h}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    <div>
                      <label
                        htmlFor="recon-period"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Billing Period (optional)
                      </label>
                      <select
                        id="recon-period"
                        value={billingPeriodId}
                        onChange={(e) => setBillingPeriodId(e.target.value)}
                        className="glass-input w-full min-h-[40px] sm:min-h-0 px-2.5 py-2 text-xs rounded-[11px]"
                      >
                        <option value="">Auto-range from CSV dates</option>
                        {periods.map((p) => (
                          <option key={p.id} value={String(p.id)}>
                            {p.period_code} ({p.status === 'locked' ? 'locked' : 'open'})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label
                        htmlFor="recon-tol-dur"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Duration Tolerance (sec)
                      </label>
                      <input
                        id="recon-tol-dur"
                        type="number"
                        min={0}
                        max={3600}
                        step={1}
                        value={durationTolSec}
                        onChange={(e) => setDurationTolSec(e.target.value)}
                        className="glass-input w-full min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="recon-tol-amt"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Amount Tolerance (PHP)
                      </label>
                      <input
                        id="recon-tol-amt"
                        type="number"
                        min={0}
                        max={10000}
                        step="0.01"
                        value={amountTolPhp}
                        onChange={(e) => setAmountTolPhp(e.target.value)}
                        className="glass-input w-full min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px] tabular-nums"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="recon-tol-date"
                        className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                      >
                        Date Tolerance (days)
                      </label>
                      <input
                        id="recon-tol-date"
                        type="number"
                        min={0}
                        max={7}
                        step={1}
                        value={dateTolDays}
                        onChange={(e) => setDateTolDays(e.target.value)}
                        className="glass-input w-full min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px] tabular-nums"
                      />
                    </div>
                  </div>

                  {/* Preview Table */}
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="CSV preview rows"
                    className="overflow-x-auto rounded-[12px] border border-slate-300/50 dark:border-white/10"
                  >
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="bg-slate-200/60 dark:bg-white/5 text-slate-700 dark:text-slate-300">
                        <tr>
                          {preview.headers.map((h, idx) => (
                            <th key={`${h}-${idx}`} scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200/60 dark:divide-white/5 text-slate-800 dark:text-slate-200">
                        {preview.previewRows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {row.map((cell, cIdx) => (
                              <td key={cIdx} className="px-3 py-1.5 whitespace-nowrap tabular-nums">
                                {cell || '—'}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="submit"
                      disabled={importing || previewing || !allColumnsMapped || !batchName.trim()}
                      className="glass-btn-primary inline-flex items-center gap-1.5 px-4 py-2 min-h-[40px] sm:min-h-0 text-xs font-semibold rounded-[11px] whitespace-nowrap disabled:opacity-50"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>{importing ? 'Reconciling...' : 'Run Reconciliation'}</span>
                    </button>
                  </div>
                </div>
              )}
              </fieldset>
            </form>
          )}
        </section>
      )}

      {/* Batch List & Results */}
      <section className="glass-panel rounded-[18px] p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="recon-batch-select"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
            >
              Reconciliation Batch
            </label>
            {batches.length > 0 ? (
              <select
                id="recon-batch-select"
                value={selectedBatchId ?? ''}
                onChange={(e) => {
                  const raw = e.target.value;
                  const id = raw ? Number(raw) : NaN;
                  setSelectedBatchId(Number.isFinite(id) && id > 0 ? id : null);
                  setErrorMsg('');
                  setDetail(null);
                  setStatusFilter('all');
                  setSearchInput('');
                  setAppliedSearch('');
                  setOffset(0);
                  setConfirmDeleteId(null);
                }}
                className="glass-input w-full sm:max-w-md min-h-[40px] sm:min-h-0 px-3 py-2 text-xs rounded-[11px] font-medium"
              >
                {batches.map((b) => (
                  <option key={b.id} value={String(b.id)}>
                    {b.name} {b.carrier_name ? `— ${b.carrier_name}` : ''} ({b.period_start} to {b.period_end})
                  </option>
                ))}
              </select>
            ) : (
              <p className="text-xs text-slate-600 dark:text-slate-400">
                {loadingBatches
                  ? 'Loading reconciliation history...'
                  : 'No carrier invoices reconciled yet. Upload a CSV above to begin matching.'}
              </p>
            )}
          </div>

          {activeBatch && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleExportCsv()}
                disabled={exporting}
                className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] sm:min-h-0 text-xs font-medium rounded-[11px] whitespace-nowrap disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{exporting ? 'Exporting...' : 'Export CSV'}</span>
              </button>

              {canManage &&
                (confirmDeleteId === activeBatch.id ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleDeleteBatch(activeBatch.id)}
                      disabled={deleting}
                      className="px-3 py-2 min-h-[40px] sm:min-h-0 text-xs font-semibold rounded-[11px] bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 whitespace-nowrap"
                    >
                      {deleting ? 'Deleting...' : 'Confirm Delete'}
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setConfirmDeleteId(null)}
                      className="glass-btn-secondary px-2.5 py-2 min-h-[40px] sm:min-h-0 text-xs rounded-[11px] whitespace-nowrap disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(activeBatch.id)}
                    aria-label="Delete reconciliation batch"
                    className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 min-h-[40px] sm:min-h-0 text-xs font-medium rounded-[11px] text-rose-700 dark:text-rose-300 whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                ))}
            </div>
          )}
        </div>

        {activeBatch && (
          <>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Source: <span className="font-medium text-slate-800 dark:text-slate-200">{activeBatch.file_name}</span> · Window:{' '}
              <span className="tabular-nums">{activeBatch.period_start}</span> to{' '}
              <span className="tabular-nums">{activeBatch.period_end}</span> · Tolerance:{' '}
              <span className="tabular-nums">{activeBatch.duration_tolerance_sec}s</span>,{' '}
              <span className="tabular-nums">{formatPhp(activeBatch.amount_tolerance_centavos)}</span>,{' '}
              <span className="tabular-nums">{activeBatch.date_tolerance_days}d</span> · Run by {activeBatch.created_by} at{' '}
              <span className="tabular-nums">{formatTimestamp(activeBatch.created_at)}</span>
            </p>

            {/* Count Summary Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-[14px] border border-emerald-500/25 bg-emerald-500/10 p-3">
                <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Matched</span>
                </div>
                <div className="text-xl font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-1">
                  {activeBatch.matched_count.toLocaleString()}
                </div>
              </div>
              <div className="rounded-[14px] border border-amber-500/25 bg-amber-500/10 p-3">
                <div className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Variances</span>
                </div>
                <div className="text-xl font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-1">
                  {activeBatch.variance_count.toLocaleString()}
                </div>
              </div>
              <div className="rounded-[14px] border border-sky-500/25 bg-sky-500/10 p-3">
                <div className="text-xs font-medium text-sky-800 dark:text-sky-300">Invoice Only</div>
                <div className="text-xl font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-1">
                  {activeBatch.unmatched_invoice_count.toLocaleString()}
                </div>
              </div>
              <div className="rounded-[14px] border border-rose-500/25 bg-rose-500/10 p-3">
                <div className="text-xs font-medium text-rose-800 dark:text-rose-300">SMDR Only</div>
                <div className="text-xl font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-1">
                  {activeBatch.unmatched_smdr_count.toLocaleString()}
                </div>
              </div>
            </div>

            {/* Financial Totals */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="rounded-[14px] border border-slate-300/50 dark:border-white/10 bg-white/40 dark:bg-white/[0.03] p-3">
                <div className="text-xs text-slate-600 dark:text-slate-400">Invoice Total</div>
                <div className="text-lg font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                  {formatPhp(activeBatch.invoice_total_centavos)}
                </div>
              </div>
              <div className="rounded-[14px] border border-slate-300/50 dark:border-white/10 bg-white/40 dark:bg-white/[0.03] p-3">
                <div className="text-xs text-slate-600 dark:text-slate-400">SMDR Base Cost</div>
                <div className="text-lg font-bold text-slate-900 dark:text-slate-100 tabular-nums mt-0.5">
                  {formatPhp(activeBatch.smdr_total_centavos)}
                </div>
              </div>
              <div className="rounded-[14px] border border-slate-300/50 dark:border-white/10 bg-white/40 dark:bg-white/[0.03] p-3">
                <div className="text-xs text-slate-600 dark:text-slate-400">Net Variance (Invoice − SMDR)</div>
                <div
                  className={`text-lg font-bold tabular-nums mt-0.5 ${
                    activeBatch.variance_centavos === 0
                      ? 'text-emerald-700 dark:text-emerald-300'
                      : activeBatch.variance_centavos > 0
                        ? 'text-rose-700 dark:text-rose-300'
                        : 'text-sky-700 dark:text-sky-300'
                  }`}
                >
                  {activeBatch.variance_centavos > 0 ? '+' : ''}
                  {formatPhp(activeBatch.variance_centavos)}
                </div>
              </div>
            </div>

            {/* Filter & Search Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div
                className="glass-seg flex-wrap"
                role="tablist"
                aria-label="Reconciliation item status filter"
                onKeyDown={(e) =>
                  handleTabListKeyDown(
                    e,
                    ['all', 'variance', 'unmatched_invoice', 'unmatched_smdr', 'matched'] as const,
                    statusFilter,
                    (next) => {
                      setStatusFilter(next);
                      setOffset(0);
                    }
                  )
                }
              >
                {(
                  [
                    ['all', 'All'],
                    ['variance', 'Variance'],
                    ['unmatched_invoice', 'Invoice Only'],
                    ['unmatched_smdr', 'SMDR Only'],
                    ['matched', 'Matched'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === key}
                    tabIndex={statusFilter === key ? 0 : -1}
                    onClick={() => {
                      setStatusFilter(key);
                      setOffset(0);
                    }}
                    className="glass-seg-btn min-h-[36px] sm:min-h-0 text-slate-700 dark:text-slate-300 whitespace-nowrap"
                  >
                    {label}
                  </button>
                ))}
              </div>

              <form onSubmit={handleSearchSubmit} className="flex items-center gap-2 w-full sm:w-auto">
                <div className="relative flex-1 sm:w-60">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    aria-label="Search dialed number or note"
                    placeholder="Search number or note..."
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    className="glass-input w-full min-h-[40px] sm:min-h-0 pl-8 pr-3 py-1.5 text-xs rounded-[11px]"
                  />
                </div>
                <button
                  type="submit"
                  className="glass-btn-secondary px-3 py-1.5 min-h-[40px] sm:min-h-0 text-xs font-medium rounded-[11px] whitespace-nowrap"
                >
                  Filter
                </button>
              </form>
            </div>

            {/* Results Table */}
            <div
              tabIndex={0}
              role="region"
              aria-label="Carrier reconciliation results"
              className="overflow-x-auto rounded-[12px] border border-slate-300/50 dark:border-white/10"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-200/60 dark:bg-white/5 text-slate-700 dark:text-slate-300">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Status</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Inv Row</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Inv Date</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Inv Number</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Inv Dur</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Inv Amt</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">SMDR Date</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">SMDR Number</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">SMDR Dur</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">SMDR Cost</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Dur Δ</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap text-right">Amt Δ</th>
                    <th scope="col" className="px-3 py-2 font-semibold whitespace-nowrap">Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/60 dark:divide-white/5 text-slate-800 dark:text-slate-200">
                  {loadingDetail ? (
                    <tr>
                      <td colSpan={13} className="px-3 py-6 text-center text-slate-600 dark:text-slate-400">
                        Loading reconciliation lines...
                      </td>
                    </tr>
                  ) : !detail || detail.items.length === 0 ? (
                    <tr>
                      <td colSpan={13} className="px-3 py-6 text-center text-slate-600 dark:text-slate-400">
                        No lines match the current filter.
                      </td>
                    </tr>
                  ) : (
                    detail.items.map((item) => {
                      const meta = STATUS_META[item.status] ?? {
                        label: item.status,
                        textClass: 'text-slate-700 dark:text-slate-300',
                      };
                      return (
                        <tr key={item.id} className="hover:bg-slate-200/30 dark:hover:bg-white/[0.03]">
                          <td className={`px-3 py-2 font-semibold whitespace-nowrap ${meta.textClass}`}>
                            {meta.label}
                          </td>
                          <td className="px-3 py-2 tabular-nums whitespace-nowrap">{item.row_number ?? '—'}</td>
                          <td className="px-3 py-2 tabular-nums whitespace-nowrap">{item.invoice_date ?? '—'}</td>
                          <td className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">
                            {item.invoice_number ?? '—'}
                          </td>
                          <td className="px-3 py-2 tabular-nums text-right whitespace-nowrap">
                            {item.invoice_duration_sec !== null ? formatDuration(item.invoice_duration_sec) : '—'}
                          </td>
                          <td className="px-3 py-2 tabular-nums text-right whitespace-nowrap">
                            {item.invoice_amount_centavos !== null ? formatPhp(item.invoice_amount_centavos) : '—'}
                          </td>
                          <td className="px-3 py-2 tabular-nums whitespace-nowrap">{item.smdr_date ?? '—'}</td>
                          <td className="px-3 py-2 font-mono tabular-nums whitespace-nowrap">
                            {item.smdr_number ?? '—'}
                          </td>
                          <td className="px-3 py-2 tabular-nums text-right whitespace-nowrap">
                            {item.smdr_duration_sec !== null ? formatDuration(item.smdr_duration_sec) : '—'}
                          </td>
                          <td className="px-3 py-2 tabular-nums text-right whitespace-nowrap">
                            {item.smdr_base_cost_centavos !== null ? formatPhp(item.smdr_base_cost_centavos) : '—'}
                          </td>
                          <td className="px-3 py-2 tabular-nums text-right whitespace-nowrap">
                            {item.duration_diff_sec !== null
                              ? `${item.duration_diff_sec > 0 ? '+' : ''}${item.duration_diff_sec}s`
                              : '—'}
                          </td>
                          <td
                            className={`px-3 py-2 tabular-nums text-right font-medium whitespace-nowrap ${
                              item.amount_diff_centavos === null || item.amount_diff_centavos === 0
                                ? ''
                                : item.amount_diff_centavos > 0
                                  ? 'text-rose-700 dark:text-rose-300'
                                  : 'text-sky-700 dark:text-sky-300'
                            }`}
                          >
                            {item.amount_diff_centavos !== null
                              ? `${item.amount_diff_centavos > 0 ? '+' : ''}${formatPhp(item.amount_diff_centavos)}`
                              : '—'}
                          </td>
                          <td className="px-3 py-2 text-slate-700 dark:text-slate-300 min-w-[200px]">
                            {item.match_note ?? '—'}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {detail && detail.totalItems > PAGE_SIZE && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-700 dark:text-slate-300">
                <span className="tabular-nums">
                  Showing {offset + 1}–{Math.min(offset + PAGE_SIZE, detail.totalItems)} of {detail.totalItems} items
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={loadingDetail || offset === 0}
                    onClick={() => setOffset((p) => Math.max(0, p - PAGE_SIZE))}
                    className="glass-btn-secondary px-3 py-1.5 min-h-[40px] md:min-h-0 rounded-[10px] disabled:opacity-50"
                  >
                    Previous
                  </button>
                  <span className="tabular-nums">
                    Page {currentPage} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={loadingDetail || offset + PAGE_SIZE >= detail.totalItems}
                    onClick={() => setOffset((p) => p + PAGE_SIZE)}
                    className="glass-btn-secondary px-3 py-1.5 min-h-[40px] md:min-h-0 rounded-[10px] disabled:opacity-50"
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
