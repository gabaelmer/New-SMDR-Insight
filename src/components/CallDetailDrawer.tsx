import { Copy, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useDialogFocus } from '../hooks/useDialogFocus.ts';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import type { CallRecordRow } from '../types/smdr.ts';

interface CallDetailDrawerProps {
  callId: number | null;
  initialTab?: 'overview' | 'timeline' | 'accounting' | 'raw' | 'fields' | 'diagnostics' | 'lifecycle';
  onClose: () => void;
}

interface CallLegItem {
  id: number;
  raw_record_id: number;
  parser_profile: string;
  started_at: string;
  duration_sec: number;
  calling_party: string;
  called_party: string;
  dialed_digits: string | null;
  transfer_flag: string | null;
  third_party: string | null;
  calling_party_employee?: string | null;
  calling_party_display?: string;
  called_party_employee?: string | null;
  called_party_display?: string;
  third_party_employee?: string | null;
  third_party_display?: string | null;
  call_identifier: string | null;
  call_sequence_id: string | null;
  associated_call_id: string | null;
  raw_text: string;
  record_length: number;
  source_type: string;
  received_at?: string;
  parsed_fields_json: string;
  diagnostics_json: string;
}

interface ComputedChargeTrace {
  status?: string;
  matchedRateName?: string | null;
  matchedPattern?: string | null;
  matchedCallType?: string | null;
  initialIntervalSec?: number;
  subsequentIntervalSec?: number;
  roundingMode?: 'ceil' | 'proportional';
  subscriberMarkupPct?: number;
  minimumChargeCentavos?: number;
  fixedFeeCentavos?: number;
  markupAmountCentavos?: number;
  durationSec?: number;
  initialChargeCentavos?: number;
  subsequentUnits?: string | number;
  subsequentChargeCentavos?: number;
  connectionFeeCentavos?: number;
  baseSubtotalCentavos?: number;
  subscriberChargeCentavos?: number;
  taxPercent?: number;
  taxCentavos?: number;
  totalSubscriberWithTaxCentavos?: number;
  reason?: string;
  traceSteps?: Array<[string, string]>;
}

interface ChargeItem {
  id: number;
  tariff_plan_name: string | null;
  rate_version_name: string | null;
  rate_version_effective_from?: string | null;
  rate_version_notes?: string | null;
  rule_pattern?: string | null;
  rule_call_type?: string | null;
  rule_time_band?: string | null;
  rule_rounding_mode?: string | null;
  rule_initial_interval_sec?: number | null;
  rule_subsequent_interval_sec?: number | null;
  rule_subscriber_markup_pct?: number | null;
  base_cost_centavos: number;
  subscriber_charge_centavos: number;
  tax_centavos: number;
  trace_json: string;
  computed_trace?: ComputedChargeTrace;
  rated_at: string;
}

interface ParsedFieldItem {
  name: string;
  label: string;
  start: number;
  end: number;
  rawSlice: string;
  value: string;
}

function buildRuler(length: number): string {
  const len = Math.max(length, 80);
  let tens = '';
  let ones = '';
  for (let i = 0; i < len; i++) {
    if (i % 10 === 0) {
      tens += String(Math.floor(i / 10) % 10);
    } else if (i % 5 === 0) {
      tens += '+';
    } else {
      tens += ' ';
    }
    ones += String(i % 10);
  }
  return `${tens}\n${ones}`;
}

export function CallDetailDrawer({ callId, initialTab, onClose }: CallDetailDrawerProps) {
  const [tab, setTab] = useState<'overview' | 'timeline' | 'accounting' | 'raw' | 'fields' | 'diagnostics' | 'lifecycle'>(initialTab || 'overview');
  const [data, setData] = useState<{ call: CallRecordRow; legs: CallLegItem[]; charges: ChargeItem[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [highlightField, setHighlightField] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [copyFailedId, setCopyFailedId] = useState<number | null>(null);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedId(null);
    setCopyFailedId(null);
    if (!callId) {
      setData(null);
      setErrorMsg('');
      return;
    }
    let cancelled = false;
    setData((prev) => (prev && prev.call.id === callId ? prev : null));
    setLoading(true);
    setErrorMsg('');
    setHighlightField(null);
    setTab(initialTab || 'overview');
    apiFetch<{ call: CallRecordRow; legs: CallLegItem[]; charges: ChargeItem[] }>(`/api/v1/calls/${callId}`)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setData(null);
          setErrorMsg(err instanceof Error ? err.message : 'Failed to load call record details.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [callId, initialTab]);

  useDialogFocus({
    containerRef: drawerRef,
    open: Boolean(callId),
    onClose,
    initialFocusRef: closeBtnRef,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  if (!callId) return null;

  function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  const firstLeg = data?.legs[0];
  const parsedFields = firstLeg
    ? safeJsonParse<ParsedFieldItem[]>(firstLeg.parsed_fields_json, [])
    : [];
  const diagnostics = firstLeg ? safeJsonParse<string[]>(firstLeg.diagnostics_json, []) : [];
  const latestCharge = data?.charges[0];
  const trace: ComputedChargeTrace | null = latestCharge
    ? latestCharge.computed_trace ?? safeJsonParse<ComputedChargeTrace | null>(latestCharge.trace_json, null)
    : null;

  const activeHighlight = parsedFields.find((f) => f.name === highlightField) ?? null;

  async function handleCopyRaw(leg: CallLegItem) {
    try {
      await navigator.clipboard.writeText(leg.raw_text);
      if (!mountedRef.current) return;
      setCopyFailedId(null);
      setCopiedId(leg.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedId(null);
      }, 1800);
    } catch {
      if (!mountedRef.current) return;
      setCopiedId(null);
      setCopyFailedId(leg.id);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopyFailedId(null);
      }, 2200);
    }
  }

  function renderRawHighlighted(rawText: string, range: ParsedFieldItem | null) {
    if (!range || range.start < 0 || range.end <= range.start || range.start >= rawText.length) {
      return rawText;
    }
    const before = rawText.slice(0, range.start);
    const hit = rawText.slice(range.start, range.end);
    const after = rawText.slice(range.end);
    return (
      <>
        <span>{before}</span>
        <mark className="raw-smdr-mark">{hit}</mark>
        <span>{after}</span>
      </>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/35 backdrop-blur-[4px] flex justify-end ui-backdrop-enter"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`call-detail-title-${callId}`}
        tabIndex={-1}
        className="w-full max-w-3xl glass-drawer h-full flex flex-col ui-drawer-enter outline-none"
      >
        <div className="px-6 py-4 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
          <div>
            <h2 id={`call-detail-title-${callId}`} className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Call Record #{callId}
            </h2>
            {data && (
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 tabular-nums">
                {data.call.direction} · {data.call.destination_type} · {formatTimestamp(data.call.started_at, data.call.pbx_timezone)} · {data.call.pbx_name}
              </p>
            )}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            className="glass-btn-secondary p-2 min-w-[40px] min-h-[40px] flex items-center justify-center"
            aria-label="Close detail"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 py-2.5 border-b border-slate-200/60 dark:border-white/10 overflow-x-auto shrink-0">
          <div
            className="glass-seg"
            role="tablist"
            aria-label="Call record sections"
            onKeyDown={(e) => {
              const order = ['overview', 'timeline', 'accounting', 'raw', 'fields', 'diagnostics', 'lifecycle'] as const;
              const idx = order.indexOf(tab);
              let nextIdx = -1;
              if (e.key === 'ArrowRight') nextIdx = (idx + 1) % order.length;
              else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length;
              else if (e.key === 'Home') nextIdx = 0;
              else if (e.key === 'End') nextIdx = order.length - 1;
              if (nextIdx >= 0) {
                e.preventDefault();
                setTab(order[nextIdx]);
                const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                btns[nextIdx]?.focus();
              }
            }}
          >
            {(
              [
                ['overview', 'Overview'],
                ['timeline', `Timeline (${data?.legs.length ?? 0})`],
                ['accounting', 'Accounting'],
                ['raw', 'Raw SMDR'],
                ['fields', 'Parsed Fields'],
                ['diagnostics', 'Diagnostics'],
                ['lifecycle', 'Lifecycle'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                id={`call-detail-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={tab === id}
                aria-controls={`call-detail-panel-${id}`}
                tabIndex={tab === id ? 0 : -1}
                onClick={() => setTab(id)}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {errorMsg ? (
            <div
              role="alert"
              className="glass-subsurface border border-rose-300/60 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 rounded-[14px] px-4 py-3 text-sm"
            >
              {errorMsg}
            </div>
          ) : loading || !data ? (
            <div className="text-sm text-slate-600 dark:text-slate-400">Loading correlated call record...</div>
          ) : (
            <div
              key={tab}
              id={`call-detail-panel-${tab}`}
              role="tabpanel"
              aria-labelledby={`call-detail-tab-${tab}`}
              className="ui-view-enter"
            >
              {tab === 'overview' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-4 glass-subsurface border rounded-[14px] p-4">
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Calling Party</div>
                      <div className="text-sm font-mono font-medium mt-0.5">
                        {data.call.calling_party_display || data.call.calling_party}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {data.call.calling_party_employee || data.call.employee_name || 'External / Unassigned'}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Called / Trunk</div>
                      <div className="text-sm font-mono font-medium mt-0.5">
                        {data.call.called_party_display || data.call.called_party}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {data.call.called_party_employee || data.call.department_name || data.call.site_name}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {data.call.transferred_party_display || data.call.third_party_display
                          ? 'Transferred / 3rd Party'
                          : 'Primary Extension'}
                      </div>
                      <div className="text-sm font-mono font-medium mt-0.5">
                        {data.call.transferred_party_display ||
                          data.call.third_party_display ||
                          data.call.extension_display ||
                          data.call.extension_number ||
                          '—'}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        {data.call.transferred_party_employee ||
                          data.call.third_party_employee ||
                          data.call.department_name ||
                          data.call.site_name}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Dialed / Normalized</div>
                      <div className="text-sm font-mono font-medium mt-0.5">
                        {data.call.normalized_number || data.call.dialed_digits || '—'}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">{data.call.outcome}</div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Total Duration</div>
                      <div className="text-sm font-mono font-medium tabular-nums mt-0.5">
                        {formatDuration(data.call.total_duration_sec)}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Carrier / Subscriber / Incl. VAT</div>
                      <div className="text-sm font-mono font-semibold tabular-nums text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5">
                        {formatPhp(data.call.subscriber_charge_centavos + data.call.tax_centavos)}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        Base {formatPhp(data.call.base_cost_centavos)} · Sub {formatPhp(data.call.subscriber_charge_centavos)} · VAT {formatPhp(data.call.tax_centavos)}
                      </div>
                    </div>
                  </div>

                  <div className="glass-subsurface border rounded-[14px] p-4 space-y-2 text-sm">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">Classification & Correlation</div>
                    <p className="text-slate-600 dark:text-slate-300 text-xs">{data.call.classification_reason}</p>
                    <div className="grid grid-cols-2 gap-2 pt-2 text-xs text-slate-500 dark:text-slate-400">
                      <div>Call Identifier: <span className="font-mono text-slate-900 dark:text-slate-200">{data.call.call_identifier || '—'}</span></div>
                      <div>Associated Call ID: <span className="font-mono text-slate-900 dark:text-slate-200">{data.call.associated_call_id || '—'}</span></div>
                      <div>ANI: <span className="font-mono text-slate-900 dark:text-slate-200">{data.call.ani || '—'}</span></div>
                      <div>DNIS: <span className="font-mono text-slate-900 dark:text-slate-200">{data.call.dnis || '—'}</span></div>
                      <div>Account Code: <span className="font-mono text-slate-900 dark:text-slate-200">{data.call.account_code || '—'}</span></div>
                      <div>Legs / Transfer: <span className="font-mono text-slate-900 dark:text-slate-200">{data.call.leg_count} leg(s) · {data.call.has_transfer ? 'Transfer' : 'Direct'}</span></div>
                    </div>
                  </div>
                </div>
              )}

              {tab === 'timeline' && (
                <div className="space-y-3">
                  {data.legs.map((leg, i) => (
                    <div key={leg.id} className="glass-subsurface border rounded-[14px] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
                        <span>Leg {i + 1} · Seq {leg.call_sequence_id || '1'} · {leg.parser_profile}</span>
                        <span className="font-mono tabular-nums">{formatTimestamp(leg.started_at, data.call.pbx_timezone)}</span>
                      </div>
                      <div className="flex items-center justify-between text-sm">
                        <div className="font-mono">
                          {leg.calling_party_display || leg.calling_party} → {leg.called_party_display || leg.called_party}
                          {(leg.third_party_display || leg.third_party) ? ` (3rd: ${leg.third_party_display || leg.third_party})` : ''}
                        </div>
                        <div className="font-mono tabular-nums">{formatDuration(leg.duration_sec)}</div>
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                        Call ID: {leg.call_identifier || '—'} · Transfer Flag: {leg.transfer_flag || 'None'} · Source: {leg.source_type}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {tab === 'accounting' && (
                <div className="space-y-4">
                  {latestCharge ? (
                    <div className="glass-subsurface border rounded-[14px] p-4 space-y-3 text-sm">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pb-3 border-b border-slate-200/60 dark:border-white/10 text-xs">
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Tariff Plan</div>
                          <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                            {latestCharge.tariff_plan_name || 'Default'}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Tariff Version</div>
                          <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                            {latestCharge.rate_version_name || '—'}
                            {latestCharge.rate_version_effective_from
                              ? ` (eff. ${latestCharge.rate_version_effective_from})`
                              : ''}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Matched Rule</div>
                          <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                            {trace?.matchedRateName || 'None (Unrated / Zero)'}
                            {trace?.matchedCallType ? ` · ${trace.matchedCallType}` : ''}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Pattern & Rounding</div>
                          <div className="font-mono text-slate-900 dark:text-slate-100 mt-0.5">
                            {trace?.matchedPattern || latestCharge.rule_pattern || '—'}
                            {trace?.roundingMode || latestCharge.rule_rounding_mode
                              ? ` · ${trace?.roundingMode || latestCharge.rule_rounding_mode}`
                              : ''}
                            {latestCharge.rule_time_band ? ` · ${latestCharge.rule_time_band}` : ''}
                          </div>
                        </div>
                      </div>

                      <div className="space-y-2 text-xs">
                        <div className="font-semibold text-slate-800 dark:text-slate-200">Charge Calculation</div>
                        {trace?.traceSteps && trace.traceSteps.length > 0 ? (
                          trace.traceSteps.map(([stepLabel, stepAmt], idx) => {
                            const isTotalRow = idx === (trace.traceSteps?.length ?? 0) - 1;
                            const isSubtotalRow = stepLabel === 'Provider cost';
                            return (
                              <div
                                key={`${stepLabel}-${idx}`}
                                className={`flex justify-between gap-3 tabular-nums ${
                                  isTotalRow
                                    ? 'pt-2 border-t border-slate-200/60 dark:border-white/10 font-semibold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]'
                                    : isSubtotalRow
                                      ? 'pt-1.5 border-t border-slate-200/50 dark:border-white/10 font-medium text-slate-900 dark:text-slate-100'
                                      : 'text-slate-700 dark:text-slate-300'
                                }`}
                              >
                                <span>{stepLabel}</span>
                                <span className="font-mono shrink-0">{stepAmt}</span>
                              </div>
                            );
                          })
                        ) : (
                          <>
                            {(trace?.connectionFeeCentavos ?? 0) > 0 && (
                              <div className="flex justify-between tabular-nums">
                                <span>Connection Fee</span>
                                <span className="font-mono">{formatPhp(trace?.connectionFeeCentavos ?? 0)}</span>
                              </div>
                            )}
                            <div className="flex justify-between tabular-nums">
                              <span>
                                Initial Interval
                                {trace?.initialIntervalSec ? ` (${trace.initialIntervalSec}s)` : ''}
                              </span>
                              <span className="font-mono">{formatPhp(trace?.initialChargeCentavos ?? 0)}</span>
                            </div>
                            <div className="flex justify-between tabular-nums">
                              <span>
                                Subsequent Units ({trace?.subsequentUnits ?? 0}
                                {trace?.subsequentIntervalSec ? ` × ${trace.subsequentIntervalSec}s` : ''})
                              </span>
                              <span className="font-mono">{formatPhp(trace?.subsequentChargeCentavos ?? 0)}</span>
                            </div>
                          </>
                        )}
                      </div>

                      <div className="border-t border-slate-200/60 dark:border-white/10 pt-3 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Carrier Cost</div>
                          <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                            {formatPhp(latestCharge.base_cost_centavos)}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Subscriber Subtotal</div>
                          <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                            {formatPhp(latestCharge.subscriber_charge_centavos)}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">VAT ({trace?.taxPercent ?? 0}%)</div>
                          <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                            {formatPhp(latestCharge.tax_centavos)}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500 dark:text-slate-400">Total incl. VAT</div>
                          <div className="font-mono font-bold text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)] mt-0.5">
                            {formatPhp(latestCharge.subscriber_charge_centavos + latestCharge.tax_centavos)}
                          </div>
                        </div>
                      </div>

                      <div className="text-xs text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
                        <span>{trace?.reason}</span>
                        <span className="font-mono tabular-nums">Rated {formatTimestamp(latestCharge.rated_at)}</span>
                      </div>
                    </div>
                  ) : (
                    <div className="text-sm text-slate-500">No charge trace recorded.</div>
                  )}
                </div>
              )}

              {tab === 'raw' && (
                <div className="space-y-4">
                  {parsedFields.length > 0 && (
                    <div className="glass-subsurface border rounded-[14px] p-3 space-y-2">
                      <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                        Hover or click a field to highlight fixed-width byte offsets:
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {parsedFields.map((f) => {
                          const active = highlightField === f.name;
                          return (
                            <button
                              key={f.name}
                              type="button"
                              aria-pressed={active}
                              onMouseEnter={() => setHighlightField(f.name)}
                              onFocus={() => setHighlightField(f.name)}
                              onClick={() => setHighlightField(active ? null : f.name)}
                              className={`px-2 py-1 text-[11px] font-mono rounded-lg border transition-colors whitespace-nowrap ${
                                active
                                  ? 'glass-btn-primary border-transparent'
                                  : 'glass-subsurface text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10'
                              }`}
                            >
                              {f.label} ({f.start}:{f.end})
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {data.legs.map((leg, i) => (
                    <div key={leg.id} className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                        <span>
                          Leg {i + 1} · Raw Record #{leg.raw_record_id} · Length: {leg.record_length} chars
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyRaw(leg)}
                          aria-live="polite"
                          className={`glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 min-h-[40px] sm:min-h-0 text-[11px] font-medium ${
                            copyFailedId === leg.id ? 'text-red-700 dark:text-red-300' : ''
                          }`}
                        >
                          <Copy className="w-3 h-3" />
                          <span>
                            {copiedId === leg.id
                              ? 'Copied'
                              : copyFailedId === leg.id
                                ? 'Copy unavailable'
                                : 'Copy Record'}
                          </span>
                        </button>
                      </div>
                      <div tabIndex={0} role="region" aria-label="Raw SMDR record" className="raw-smdr-block text-slate-900 dark:text-slate-100 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]">
                        <span className="block text-slate-400 dark:text-slate-500 select-none pb-1 border-b border-slate-300/40 dark:border-white/10 mb-1.5">
                          {buildRuler(leg.record_length)}
                        </span>
                        <div>{i === 0 ? renderRawHighlighted(leg.raw_text, activeHighlight) : leg.raw_text}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {tab === 'fields' && (
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Parsed fields table"
                  className="glass-subsurface border rounded-[14px] overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                >
                  <table className="w-full text-xs">
                    <thead className="glass-subsurface border-b text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="text-left px-3 py-2 font-medium">Field</th>
                        <th className="text-left px-3 py-2 font-medium">Offsets</th>
                        <th className="text-left px-3 py-2 font-medium">Raw Fixed Slice</th>
                        <th className="text-left px-3 py-2 font-medium">Parsed Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/60 dark:divide-white/10">
                      {parsedFields.map((f) => (
                        <tr
                          key={f.name}
                          tabIndex={0}
                          onClick={() => {
                            setHighlightField(f.name);
                            setTab('raw');
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setHighlightField(f.name);
                              setTab('raw');
                            }
                          }}
                          className="cursor-pointer hover:bg-white/45 dark:hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)] transition-colors"
                        >
                          <td className="px-3 py-2 font-medium text-slate-900 dark:text-slate-100">{f.label}</td>
                          <td className="px-3 py-2 font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {f.start}:{f.end}
                          </td>
                          <td className="px-3 py-2 font-mono whitespace-pre bg-white/40 dark:bg-slate-950/50">
                            [{f.rawSlice}]
                          </td>
                          <td className="px-3 py-2 font-mono">{f.value || 'NULL'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {tab === 'diagnostics' && (
                <div className="space-y-3 text-xs">
                  <div className="glass-subsurface border rounded-[14px] p-4 space-y-2">
                    <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">Parser Diagnostics</div>
                    {diagnostics.length === 0 ? (
                      <p className="text-slate-500 dark:text-slate-400">No warnings reported during fixed-width parsing.</p>
                    ) : (
                      <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
                        {diagnostics.map((d, idx) => (
                          <li key={idx}>{d}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}

              {tab === 'lifecycle' && (
                <div className="glass-subsurface border rounded-[14px] p-5">
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 mb-4">
                    Processing & Rating Audit Trail
                  </div>
                  <ol className="smdr-tl text-xs">
                    <li>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">1. Received by Collector</div>
                      <div className="text-slate-600 dark:text-slate-400 mt-0.5 tabular-nums">
                        Source: {firstLeg?.source_type || 'tcp'} · {firstLeg?.received_at ? formatTimestamp(firstLeg.received_at) : formatTimestamp(data.call.started_at, data.call.pbx_timezone)} · Raw #{firstLeg?.raw_record_id ?? '—'}
                      </div>
                    </li>
                    <li>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">2. Fixed-Width Profile Parsed</div>
                      <div className="text-slate-600 dark:text-slate-400 mt-0.5">
                        Profile: <span className="font-mono">{firstLeg?.parser_profile || 'level2_207'}</span> · {parsedFields.length} fields extracted · {data.call.leg_count} leg(s) correlated
                      </div>
                    </li>
                    <li>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">3. Philippine Number Classified</div>
                      <div className="text-slate-600 dark:text-slate-400 mt-0.5">
                        {data.call.direction} · {data.call.destination_type} · {data.call.classification_reason}
                      </div>
                    </li>
                    <li>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">4. Tariff Rated & Priced</div>
                      <div className="text-slate-600 dark:text-slate-400 mt-0.5 tabular-nums">
                        Status: {data.call.billing_status} · Base {formatPhp(data.call.base_cost_centavos)} · Charge {formatPhp(data.call.subscriber_charge_centavos)} · Rated {latestCharge ? formatTimestamp(latestCharge.rated_at) : '—'}
                      </div>
                    </li>
                  </ol>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
