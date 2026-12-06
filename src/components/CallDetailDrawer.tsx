import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiFetch, formatDuration, formatPhp, formatTimestamp } from '../lib/api.ts';
import type { CallRecordRow } from '../types/smdr.ts';

interface CallDetailDrawerProps {
  callId: number | null;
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
  call_identifier: string | null;
  call_sequence_id: string | null;
  associated_call_id: string | null;
  raw_text: string;
  record_length: number;
  source_type: string;
  parsed_fields_json: string;
  diagnostics_json: string;
}

interface ChargeItem {
  id: number;
  tariff_plan_name: string | null;
  rate_version_name: string | null;
  base_cost_centavos: number;
  subscriber_charge_centavos: number;
  tax_centavos: number;
  trace_json: string;
  rated_at: string;
}

export function CallDetailDrawer({ callId, onClose }: CallDetailDrawerProps) {
  const [tab, setTab] = useState<'overview' | 'timeline' | 'accounting' | 'raw' | 'fields' | 'diagnostics'>('overview');
  const [data, setData] = useState<{ call: CallRecordRow; legs: CallLegItem[]; charges: ChargeItem[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!callId) {
      setData(null);
      setErrorMsg('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorMsg('');
    setTab('overview');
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
  }, [callId]);

  useEffect(() => {
    if (!callId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [callId, onClose]);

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
    ? safeJsonParse<Array<{
        name: string;
        label: string;
        start: number;
        end: number;
        rawSlice: string;
        value: string;
      }>>(firstLeg.parsed_fields_json, [])
    : [];
  const diagnostics = firstLeg ? safeJsonParse<string[]>(firstLeg.diagnostics_json, []) : [];
  const latestCharge = data?.charges[0];
  const trace = latestCharge
    ? safeJsonParse<{
        matchedRateName?: string;
        initialChargeCentavos?: number;
        subsequentUnits?: number;
        subsequentChargeCentavos?: number;
        taxPercent?: number;
        reason?: string;
      } | null>(latestCharge.trace_json, null)
    : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/35 backdrop-blur-sm flex justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl glass-drawer h-full flex flex-col">
        <div className="px-6 py-4 border-b border-slate-200/60 dark:border-white/10 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Call Record #{callId}
            </h2>
            {data && (
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 tabular-nums">
                {data.call.direction} · {data.call.destination_type} · {formatTimestamp(data.call.started_at)} · {data.call.pbx_name}
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            className="glass-btn-secondary p-2 rounded-xl"
            aria-label="Close detail"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 py-2.5 border-b border-slate-200/60 dark:border-white/10 flex items-center gap-1.5 overflow-x-auto">
          {(
            [
              ['overview', 'Overview'],
              ['timeline', `Call Timeline (${data?.legs.length ?? 0})`],
              ['accounting', 'Accounting'],
              ['raw', 'Raw SMDR'],
              ['fields', 'Parsed Fields'],
              ['diagnostics', 'Diagnostics'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 transition-colors ${
                tab === id
                  ? 'glass-btn-primary'
                  : 'text-slate-700 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-white/10'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {errorMsg ? (
            <div className="glass-subsurface border border-rose-300/60 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 rounded-xl px-4 py-3 text-sm">
              {errorMsg}
            </div>
          ) : loading || !data ? (
            <div className="text-sm text-slate-600 dark:text-slate-400">Loading correlated call record...</div>
          ) : (
            <>
              {tab === 'overview' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-4 glass-subsurface border rounded-xl p-4">
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Calling Party</div>
                      <div className="text-sm font-mono font-medium mt-0.5">{data.call.calling_party}</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">{data.call.employee_name || 'External / Unassigned'}</div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Called / Trunk</div>
                      <div className="text-sm font-mono font-medium mt-0.5">{data.call.called_party}</div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">{data.call.department_name || data.call.site_name}</div>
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
                      <div className="text-xs text-slate-500 dark:text-slate-400">Base Tariff Cost</div>
                      <div className="text-sm font-mono font-medium tabular-nums mt-0.5">
                        {formatPhp(data.call.base_cost_centavos)}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-slate-500 dark:text-slate-400">Subscriber Charge</div>
                      <div className="text-sm font-mono font-semibold tabular-nums text-teal-700 dark:text-teal-300 mt-0.5">
                        {formatPhp(data.call.subscriber_charge_centavos)}
                      </div>
                    </div>
                  </div>

                  <div className="glass-subsurface border rounded-xl p-4 space-y-2 text-sm">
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
                    <div key={leg.id} className="glass-subsurface border rounded-xl p-4">
                      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
                        <span>Leg {i + 1} · Seq {leg.call_sequence_id || '1'} · {leg.parser_profile}</span>
                        <span className="font-mono tabular-nums">{formatTimestamp(leg.started_at)}</span>
                      </div>
                      <div className="flex items-center justify-between text-sm">
                        <div className="font-mono">
                          {leg.calling_party} → {leg.called_party}
                          {leg.third_party ? ` (3rd: ${leg.third_party})` : ''}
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
                    <div className="glass-subsurface border rounded-xl p-4 space-y-3 text-sm">
                      <div className="flex justify-between">
                        <span className="text-slate-500 dark:text-slate-400">Tariff Plan</span>
                        <span className="font-medium">{latestCharge.tariff_plan_name || 'Default'}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-500 dark:text-slate-400">Rate Version</span>
                        <span className="font-medium">{latestCharge.rate_version_name || '—'}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-500 dark:text-slate-400">Matched Tariff Rule</span>
                        <span className="font-medium">{trace?.matchedRateName || 'None (Unrated / Zero)'}</span>
                      </div>
                      <div className="border-t border-slate-200/60 dark:border-white/10 pt-3 space-y-2 text-xs">
                        <div className="flex justify-between tabular-nums">
                          <span>Initial Interval Charge</span>
                          <span className="font-mono">{formatPhp(trace?.initialChargeCentavos ?? 0)}</span>
                        </div>
                        <div className="flex justify-between tabular-nums">
                          <span>Subsequent Units ({trace?.subsequentUnits ?? 0})</span>
                          <span className="font-mono">{formatPhp(trace?.subsequentChargeCentavos ?? 0)}</span>
                        </div>
                        <div className="flex justify-between tabular-nums font-medium">
                          <span>Base Cost Subtotal</span>
                          <span className="font-mono">{formatPhp(latestCharge.base_cost_centavos)}</span>
                        </div>
                        <div className="flex justify-between tabular-nums font-medium">
                          <span>Subscriber Charge (Internal Allocation)</span>
                          <span className="font-mono">{formatPhp(latestCharge.subscriber_charge_centavos)}</span>
                        </div>
                        <div className="flex justify-between tabular-nums">
                          <span>VAT ({trace?.taxPercent ?? 0}%)</span>
                          <span className="font-mono">{formatPhp(latestCharge.tax_centavos)}</span>
                        </div>
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-200/60 dark:border-white/10">
                        {trace?.reason}
                      </div>
                    </div>
                  ) : (
                    <div className="text-sm text-slate-500">No charge trace recorded.</div>
                  )}
                </div>
              )}

              {tab === 'raw' && (
                <div className="space-y-4">
                  {data.legs.map((leg, i) => (
                    <div key={leg.id} className="space-y-1.5">
                      <div className="text-xs text-slate-500 dark:text-slate-400">
                        Leg {i + 1} · Raw Record #{leg.raw_record_id} · Length: {leg.record_length} chars
                      </div>
                      <pre className="p-3 rounded-xl bg-slate-950/90 text-teal-300 text-xs font-mono overflow-x-auto whitespace-pre border border-white/10">
                        {leg.raw_text}
                      </pre>
                    </div>
                  ))}
                </div>
              )}

              {tab === 'fields' && (
                <div className="glass-subsurface border rounded-xl overflow-hidden">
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
                        <tr key={f.name}>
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
                  <div className="glass-subsurface border rounded-xl p-4 space-y-2">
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}
