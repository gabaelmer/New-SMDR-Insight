import { Check, Copy, Pause, Play, RefreshCw, Terminal, Upload, Zap } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Notice } from '../components/Notice.tsx';
import { useUrlState } from '../hooks/useUrlState.ts';
import { apiFetch, formatTimestamp } from '../lib/api.ts';
import { handleTabListKeyDown } from '../lib/tabNav.ts';
import type { UserRole } from '../types/smdr.ts';

interface QuarantineError {
  id: number;
  raw_record_id: number;
  pbx_id: number;
  pbx_name: string;
  configured_profile: string;
  error_code: string;
  error_message: string;
  raw_text: string;
  record_length: number;
  resolved: number;
  created_at: string;
}

interface RawRecord {
  id: number;
  pbx_name: string;
  received_at: string;
  source_type: string;
  raw_text: string;
  record_length: number;
  detected_profile: string | null;
  parse_status: string;
}

interface StreamRecord {
  id: number;
  pbx_id: number;
  pbx_name: string;
  received_at: string;
  source_type: string;
  parse_status: string;
  detected_profile: string | null;
  record_length: number;
  raw_text: string;
}

interface StreamPayload {
  lines: StreamRecord[];
  latestId: number;
  spoolSizeBytes: number;
  spoolFiles: number;
  collectorSummary: { total: number; enabled: number; connected: number };
  simulator: { listening: boolean; port: number; connectedClients: number };
}

interface ProfileSpec {
  code: string;
  name: string;
  recordLength: number;
  description: string;
  configRequirements: string;
  fields: Array<{ name: string; label: string; start: number; end: number; type: string }>;
}

interface ControllerOption {
  id: number;
  name: string;
  home_area_code: string;
  parser_profile: string;
}

function buildByteRuler(length: number) {
  let tens = '';
  let ones = '';
  const total = Math.max(length, 60);
  for (let i = 0; i < total; i++) {
    tens += i % 10 === 0 ? String(Math.floor(i / 10) % 10) : ' ';
    ones += String(i % 10);
  }
  return { tens, ones };
}

function formatStreamTime(iso: string): string {
  const formatted = formatTimestamp(iso);
  const m = formatted.match(/(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : formatted;
}

export function SmdrInspectorView({
  userRole,
  onAlertsChanged,
}: {
  userRole?: UserRole;
  onAlertsChanged?: () => void;
}) {
  const canManageSmdr = !userRole || userRole === 'Super Administrator' || userRole === 'System Administrator';
  const [subTab, setSubTab] = useUrlState<'raw' | 'quarantine' | 'stream' | 'import' | 'map'>(
    'tab',
    'raw',
    ['raw', 'quarantine', 'stream', 'import', 'map']
  );
  const [errors, setErrors] = useState<QuarantineError[]>([]);
  const [totalUnresolved, setTotalUnresolved] = useState(0);
  const [rawRecords, setRawRecords] = useState<RawRecord[]>([]);
  const [profiles, setProfiles] = useState<ProfileSpec[]>([]);
  const [controllers, setControllers] = useState<ControllerOption[]>([]);
  const [selectedProfile, setSelectedProfile] = useState('level2_207');
  const [reprocessProfile, setReprocessProfile] = useState('auto');
  const [selectedRawId, setSelectedRawId] = useState<number | null>(null);
  const [hoverField, setHoverField] = useState<string | null>(null);
  const [copiedRaw, setCopiedRaw] = useState(false);
  const [pasteContent, setPasteContent] = useState('');
  const [importPbxId, setImportPbxId] = useState('1');
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  // Collector stream state synced with /api/v1/smdr/stream
  const [streamLines, setStreamLines] = useState<StreamRecord[]>([]);
  const [streamMeta, setStreamMeta] = useState<Omit<StreamPayload, 'lines' | 'latestId'> | null>(null);
  const [streamRunning, setStreamRunning] = useState(true);
  const [streamPbxFilter, setStreamPbxFilter] = useState('all');
  const [burstSending, setBurstSending] = useState(false);
  const [importingPaste, setImportingPaste] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [reprocessingId, setReprocessingId] = useState<number | null>(null);
  const [reprocessingAll, setReprocessingAll] = useState(false);
  const latestStreamIdRef = useRef<number>(0);
  const loadDataSeqRef = useRef<number>(0);
  const streamBoxRef = useRef<HTMLDivElement | null>(null);
  const streamErrorRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    if (!canManageSmdr && subTab === 'import') {
      setSubTab('raw');
    }
  }, [canManageSmdr, subTab, setSubTab]);

  async function loadData() {
    const seq = ++loadDataSeqRef.current;
    setLoading(true);
    streamErrorRef.current = false;
    setErrorMsg('');
    try {
      const [errRes, profRes, pbxRes] = await Promise.all([
        apiFetch<{ errors: QuarantineError[]; totalUnresolved?: number; rawRecords: RawRecord[] }>('/api/v1/smdr/errors'),
        apiFetch<{ profiles: ProfileSpec[] }>('/api/v1/smdr/profiles'),
        apiFetch<{ controllers: ControllerOption[] }>('/api/v1/pbx'),
      ]);
      if (!mountedRef.current || seq !== loadDataSeqRef.current) return;
      setErrors(errRes.errors);
      setTotalUnresolved(
        typeof errRes.totalUnresolved === 'number'
          ? errRes.totalUnresolved
          : errRes.errors.filter((e) => !e.resolved).length
      );
      setRawRecords(errRes.rawRecords);
      setProfiles(profRes.profiles);
      setControllers(pbxRes.controllers);
      if (errRes.rawRecords.length > 0) {
        setSelectedRawId((prev) =>
          prev && errRes.rawRecords.some((r) => r.id === prev) ? prev : errRes.rawRecords[0].id
        );
      } else {
        setSelectedRawId(null);
      }
      if (pbxRes.controllers.length > 0 && !pbxRes.controllers.some((c) => String(c.id) === importPbxId)) {
        setImportPbxId(String(pbxRes.controllers[0].id));
      }
      if (streamPbxFilter !== 'all' && !pbxRes.controllers.some((c) => String(c.id) === streamPbxFilter)) {
        setStreamPbxFilter('all');
      }
    } catch (err) {
      if (!mountedRef.current || seq !== loadDataSeqRef.current) return;
      streamErrorRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load SMDR inspector records');
    } finally {
      if (mountedRef.current && seq === loadDataSeqRef.current) {
        setLoading(false);
      }
    }
  }

  const fullStreamSeqRef = useRef<number>(0);
  const streamGenRef = useRef<number>(0);
  const activeStreamFilterRef = useRef<string>(streamPbxFilter);
  activeStreamFilterRef.current = streamPbxFilter;
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyRawTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
      if (copyRawTimerRef.current) clearTimeout(copyRawTimerRef.current);
    };
  }, []);

  async function loadStream(incremental = false) {
    const genSnapshot = streamGenRef.current;
    const seq = incremental ? fullStreamSeqRef.current : ++fullStreamSeqRef.current;
    const pbxFilterSnapshot = activeStreamFilterRef.current;
    try {
      const params = new URLSearchParams({ limit: '80' });
      if (pbxFilterSnapshot !== 'all') params.set('pbxId', pbxFilterSnapshot);
      if (incremental && latestStreamIdRef.current > 0) {
        params.set('sinceId', String(latestStreamIdRef.current));
      }
      const res = await apiFetch<StreamPayload>(`/api/v1/smdr/stream?${params.toString()}`);
      if (!mountedRef.current) return;
      if (pbxFilterSnapshot !== activeStreamFilterRef.current) return;
      if (genSnapshot !== streamGenRef.current) return;
      if (!incremental && seq !== fullStreamSeqRef.current) return;
      if (streamErrorRef.current) {
        streamErrorRef.current = false;
        setErrorMsg('');
      }
      setStreamMeta({
        spoolSizeBytes: res.spoolSizeBytes,
        spoolFiles: res.spoolFiles,
        collectorSummary: res.collectorSummary,
        simulator: res.simulator,
      });
      if (res.latestId > latestStreamIdRef.current) {
        latestStreamIdRef.current = res.latestId;
      }
      if (incremental) {
        if (res.lines.length > 0) {
          const el = streamBoxRef.current;
          const shouldStickToBottom = el
            ? el.scrollHeight - el.scrollTop - el.clientHeight < 64
            : true;
          setStreamLines((prev) => {
            const seen = new Set(prev.map((l) => l.id));
            const merged = [...prev, ...res.lines.filter((l) => !seen.has(l.id))];
            return merged.slice(-120);
          });
          if (shouldStickToBottom) {
            requestAnimationFrame(() => {
              if (streamBoxRef.current) {
                streamBoxRef.current.scrollTop = streamBoxRef.current.scrollHeight;
              }
            });
          }
        }
      } else {
        latestStreamIdRef.current = res.latestId;
        setStreamLines(res.lines);
        requestAnimationFrame(() => {
          if (streamBoxRef.current) {
            streamBoxRef.current.scrollTop = streamBoxRef.current.scrollHeight;
          }
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      if (pbxFilterSnapshot !== activeStreamFilterRef.current) return;
      if (genSnapshot !== streamGenRef.current) return;
      if (!incremental && seq !== fullStreamSeqRef.current) return;
      streamErrorRef.current = true;
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load collector stream');
    }
  }

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    if (subTab !== 'stream') return;
    let cancelled = false;
    let timerId: number | null = null;
    streamGenRef.current += 1;
    latestStreamIdRef.current = 0;

    const clearScheduled = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled || !streamRunning || document.hidden) return;
      clearScheduled();
      timerId = window.setTimeout(() => {
        if (cancelled || !streamRunning || document.hidden) return;
        void loadStream(true).finally(() => {
          scheduleNext();
        });
      }, 2000);
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        clearScheduled();
      } else if (streamRunning) {
        void loadStream(true).finally(() => {
          scheduleNext();
        });
      }
    };

    void loadStream(false).finally(() => {
      scheduleNext();
    });
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelled = true;
      clearScheduled();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [subTab, streamRunning, streamPbxFilter]);

  async function handleEmitBurst() {
    if (burstSending) return;
    setBurstSending(true);
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ sentCount: number; activeSockets: number }>('/api/v1/simulator/burst', {
        method: 'POST',
        body: JSON.stringify({ fragmented: false }),
      });
      if (!mountedRef.current) return;
      setNotice(
        res.activeSockets > 0
          ? `Sent ${res.sentCount} sample SMDR records over live TCP stream.`
          : `No active TCP collector sockets connected to simulator port.`
      );
      if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
      burstTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        loadStream(true);
        loadData();
        onAlertsChanged?.();
      }, 250);
    } catch (err) {
      if (!mountedRef.current) return;
      streamErrorRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : 'Failed to emit sample SMDR burst');
    } finally {
      if (mountedRef.current) setBurstSending(false);
    }
  }

  async function handleImportPaste(e: FormEvent) {
    e.preventDefault();
    if (importingPaste || uploadingFile) return;
    setNotice('');
    setErrorMsg('');
    setImportingPaste(true);
    try {
      const res = await apiFetch<{ imported: number; quarantined: number; skippedDuplicateFile: boolean }>(
        '/api/v1/smdr/import',
        {
          method: 'POST',
          body: JSON.stringify({ pbxId: Number(importPbxId), content: pasteContent }),
        }
      );
      if (!mountedRef.current) return;
      setNotice(
        res.skippedDuplicateFile
          ? 'Duplicate import skipped (checksum already processed).'
          : `Import complete: ${res.imported} parsed, ${res.quarantined} quarantined.`
      );
      setPasteContent('');
      loadData();
      onAlertsChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      streamErrorRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : 'SMDR import failed');
    } finally {
      if (mountedRef.current) setImportingPaste(false);
    }
  }

  async function handleFileUpload(file: File) {
    if (uploadingFile || importingPaste) return;
    setNotice('');
    setErrorMsg('');
    setUploadingFile(true);
    try {
      const fd = new FormData();
      fd.append('pbxId', importPbxId);
      fd.append('file', file);
      const res = await apiFetch<{ imported: number; quarantined: number; skippedDuplicateFile: boolean }>(
        '/api/v1/smdr/import',
        { method: 'POST', body: fd }
      );
      if (!mountedRef.current) return;
      setNotice(
        res.skippedDuplicateFile
          ? `File ${file.name} already imported (checksum match).`
          : `Uploaded ${file.name}: ${res.imported} parsed, ${res.quarantined} quarantined.`
      );
      loadData();
      onAlertsChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      streamErrorRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : 'File upload failed');
    } finally {
      if (mountedRef.current) setUploadingFile(false);
    }
  }

  async function handleReprocess(errId: number) {
    if (reprocessingId !== null || reprocessingAll) return;
    setNotice('');
    setErrorMsg('');
    setReprocessingId(errId);
    try {
      const res = await apiFetch<{ resolved: number; held?: number; stillFailing: number }>('/api/v1/smdr/reprocess', {
        method: 'POST',
        body: JSON.stringify({ errorIds: [errId], overrideProfileCode: reprocessProfile }),
      });
      if (!mountedRef.current) return;
      const heldNote = res.held && res.held > 0 ? `, ${res.held} held for locked period` : '';
      setNotice(`Reprocessed: ${res.resolved} resolved${heldNote}, ${res.stillFailing} still failing.`);
      loadData();
      onAlertsChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      streamErrorRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : 'Reprocessing failed');
    } finally {
      if (mountedRef.current) setReprocessingId(null);
    }
  }

  async function handleReprocessAll() {
    if (unresolvedCount === 0 || reprocessingAll || reprocessingId !== null) return;
    setNotice('');
    setErrorMsg('');
    setReprocessingAll(true);
    try {
      const res = await apiFetch<{ resolved: number; held?: number; stillFailing: number }>('/api/v1/smdr/reprocess', {
        method: 'POST',
        body: JSON.stringify({ allUnresolved: true, overrideProfileCode: reprocessProfile }),
      });
      if (!mountedRef.current) return;
      const heldNote = res.held && res.held > 0 ? `, ${res.held} held for locked period` : '';
      const processed = res.resolved + (res.held ?? 0) + res.stillFailing;
      setNotice(`Batch reprocessed ${processed} quarantined records: ${res.resolved} resolved${heldNote}, ${res.stillFailing} still failing.`);
      loadData();
      onAlertsChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      streamErrorRef.current = false;
      setErrorMsg(err instanceof Error ? err.message : 'Batch reprocessing failed');
    } finally {
      if (mountedRef.current) setReprocessingAll(false);
    }
  }

  async function handleCopyRaw(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopiedRaw(true);
      if (copyRawTimerRef.current) clearTimeout(copyRawTimerRef.current);
      copyRawTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedRaw(false);
      }, 1800);
    } catch {
      if (!mountedRef.current) return;
      setNotice('');
      streamErrorRef.current = false;
      setErrorMsg('Copy to clipboard unavailable.');
    }
  }

  const activeSpec = profiles.find((p) => p.code === selectedProfile) ?? profiles[0] ?? null;
  const selectedRaw = rawRecords.find((r) => r.id === selectedRawId) ?? rawRecords[0] ?? null;
  const inspectSpec =
    profiles.find((p) => p.code === (selectedRaw?.detected_profile || selectedProfile)) ?? activeSpec;
  const hoveredSpec = inspectSpec?.fields.find((f) => f.name === hoverField) ?? null;

  if (loading && profiles.length === 0) {
    return <div className="text-xs text-slate-600 dark:text-slate-400">Loading SMDR inspector &amp; parser diagnostics...</div>;
  }

  if (errorMsg && profiles.length === 0) {
    return (
      <div role="alert" className="glass-panel rounded-[18px] p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={() => void loadData()}
          className="glass-btn-secondary px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  const unresolvedCount = Math.max(totalUnresolved, errors.filter((e) => !e.resolved).length);

  return (
    <div
      className={
        subTab === 'raw'
          ? 'space-y-5 lg:space-y-0 lg:flex lg:flex-col lg:gap-5 lg:h-full lg:min-h-0'
          : 'space-y-5 shrink-0 pb-2'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-4 shrink-0">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            SMDR Inspector &amp; Parser Diagnostics
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Immutable raw fixed-width captures, interactive byte-ruler slicing, quarantined recovery, and live collector stream
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="glass-seg"
            role="tablist"
            aria-label="SMDR Inspector sections"
            onKeyDown={(e) =>
              handleTabListKeyDown(
                e,
                canManageSmdr
                  ? (['raw', 'quarantine', 'stream', 'import', 'map'] as const)
                  : (['raw', 'quarantine', 'stream', 'map'] as const),
                subTab,
                setSubTab
              )
            }
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'raw'}
              tabIndex={subTab === 'raw' ? 0 : -1}
              onClick={() => setSubTab('raw')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              Raw vs Parsed
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'quarantine'}
              tabIndex={subTab === 'quarantine' ? 0 : -1}
              onClick={() => setSubTab('quarantine')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              Quarantine ({unresolvedCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'stream'}
              tabIndex={subTab === 'stream' ? 0 : -1}
              onClick={() => setSubTab('stream')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              Collector Stream
            </button>
            {canManageSmdr && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'import'}
                tabIndex={subTab === 'import' ? 0 : -1}
                onClick={() => setSubTab('import')}
                className="glass-seg-btn text-slate-700 dark:text-slate-300"
              >
                Import Capture
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'map'}
              tabIndex={subTab === 'map' ? 0 : -1}
              onClick={() => setSubTab('map')}
              className="glass-seg-btn text-slate-700 dark:text-slate-300"
            >
              Field Offset Map
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              loadData();
              if (subTab === 'stream') loadStream(false);
            }}
            className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-[11px] whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {notice && (
        <Notice variant="success" className="shrink-0" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      )}

      {errorMsg && (
        <Notice variant="error" className="shrink-0" onDismiss={() => setErrorMsg('')}>
          {errorMsg}
        </Notice>
      )}

      {subTab === 'raw' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 ui-view-enter lg:flex-1 lg:min-h-0 lg:items-stretch">
          <div className="lg:col-span-4 glass-panel rounded-[18px] overflow-hidden flex flex-col min-h-0">
            <div className="px-4 py-3 border-b border-[var(--glass-line)] flex items-center justify-between shrink-0">
              <h2 className="text-sm font-semibold">Recent Raw Captures</h2>
              <span className="text-xs text-slate-600 dark:text-slate-400 tabular-nums">{rawRecords.length} lines</span>
            </div>
            <div className="flex-1 min-h-0 max-h-[540px] lg:max-h-none overflow-y-auto divide-y divide-[var(--glass-line)] text-xs">
              {rawRecords.length === 0 ? (
                <div className="p-6 text-center text-slate-500 dark:text-slate-400">
                  No raw SMDR captures recorded yet.
                </div>
              ) : (
                rawRecords.map((r) => {
                  const selected = selectedRaw?.id === r.id;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => {
                        setSelectedRawId(r.id);
                        setHoverField(null);
                      }}
                      style={selected ? { backgroundColor: 'var(--accent-soft)' } : undefined}
                      className={`w-full text-left px-4 py-2.5 space-y-1 transition-colors ${
                        selected ? 'text-slate-950 dark:text-white' : 'hover:bg-[var(--glass-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          #{r.id} · {r.pbx_name}
                        </span>
                        <span>{r.record_length} chars</span>
                      </div>
                      <div className="text-[11px] font-mono truncate text-slate-700 dark:text-slate-300">
                        {r.raw_text}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="lg:col-span-8 glass-panel rounded-[18px] p-5 flex flex-col gap-4 min-h-0 overflow-hidden">
            {!selectedRaw ? (
              <div className="flex-1 flex items-center justify-center py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                Select a raw SMDR capture from the left to inspect its byte-level field breakdown.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Capture #{selectedRaw.id} · {selectedRaw.pbx_name} ({selectedRaw.record_length} chars)
                    </h2>
                    <div className="text-xs text-slate-600 dark:text-slate-400 font-mono mt-0.5">
                      Profile: {selectedRaw.detected_profile || 'unmatched'} · Status: {selectedRaw.parse_status} ·{' '}
                      {formatTimestamp(selectedRaw.received_at)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyRaw(selectedRaw.raw_text)}
                    className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[40px] sm:min-h-0 text-xs font-medium rounded-[11px]"
                  >
                    {copiedRaw ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedRaw ? 'Copied' : 'Copy Raw Line'}</span>
                  </button>
                </div>

                {(() => {
                  const raw = selectedRaw.raw_text;
                  const ruler = buildByteRuler(raw.length);
                  return (
                    <div tabIndex={0} role="region" aria-label="Raw SMDR record" className="raw-smdr-block shrink-0 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]">
                      <div className="text-slate-400 dark:text-slate-500 select-none text-[10px] leading-tight">
                        <div>{ruler.tens}</div>
                        <div>{ruler.ones}</div>
                      </div>
                      <div className="mt-1 text-slate-900 dark:text-slate-100">
                        {hoveredSpec && hoveredSpec.start < raw.length ? (
                          <>
                            <span>{raw.slice(0, hoveredSpec.start)}</span>
                            <span className="raw-smdr-mark">
                              {raw.slice(hoveredSpec.start, Math.min(raw.length, hoveredSpec.end))}
                            </span>
                            <span>{raw.slice(Math.min(raw.length, hoveredSpec.end))}</span>
                          </>
                        ) : (
                          raw
                        )}
                      </div>
                    </div>
                  );
                })()}

                {inspectSpec && (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Extracted SMDR fields table"
                    className="flex-1 min-h-0 overflow-auto max-h-72 lg:max-h-none focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
                  >
                    <table className="w-full text-xs">
                      <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b sticky top-0">
                        <tr>
                          <th className="text-left px-3 py-2 font-medium">Field</th>
                          <th className="text-right px-3 py-2 font-medium">Byte Range</th>
                          <th className="text-left px-3 py-2 font-medium">Extracted Slice</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--glass-line)]">
                        {inspectSpec.fields.map((f) => {
                          const sliceVal = selectedRaw.raw_text.slice(f.start, f.end);
                          const active = hoverField === f.name;
                          return (
                            <tr
                              key={f.name}
                              tabIndex={0}
                              onMouseEnter={() => setHoverField(f.name)}
                              onMouseLeave={() => setHoverField(null)}
                              onClick={() => setHoverField(active ? null : f.name)}
                              onKeyDown={(e) => {
                                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                                  e.preventDefault();
                                  setHoverField(active ? null : f.name);
                                }
                              }}
                              className={`cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--accent-primary)] ${active ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--glass-hover)]'}`}
                            >
                              <td className="px-3 py-1.5 font-medium">{f.label}</td>
                              <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-500 dark:text-slate-400">
                                {f.start}..{f.end}
                              </td>
                              <td className="px-3 py-1.5 font-mono text-slate-900 dark:text-slate-100">
                                {sliceVal.trim() || <span className="text-slate-400">(blank)</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {subTab === 'quarantine' && (
        <div className="glass-panel rounded-[18px] overflow-hidden ui-view-enter">
          <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Quarantined SMDR Records</h2>
            <div className="flex items-center gap-2 text-xs">
              <span className="text-slate-600 dark:text-slate-400">
                {canManageSmdr ? 'Reprocess Profile:' : 'Profile Spec:'}
              </span>
              <select
                value={reprocessProfile}
                disabled={reprocessingAll || reprocessingId !== null}
                onChange={(e) => setReprocessProfile(e.target.value)}
                aria-label={canManageSmdr ? 'Reprocess profile' : 'Profile specification'}
                className="glass-input px-2.5 py-1 rounded-[11px] disabled:opacity-60"
              >
                <option value="auto">Auto-Detect (90–207 chars)</option>
                {profiles.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.name}
                  </option>
                ))}
              </select>
              {canManageSmdr && unresolvedCount > 0 && (
                <button
                  type="button"
                  disabled={reprocessingAll || reprocessingId !== null}
                  onClick={() => void handleReprocessAll()}
                  className="glass-btn-primary inline-flex items-center gap-1.5 px-3 py-1 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${reprocessingAll ? 'animate-spin' : ''}`} />
                  <span>{reprocessingAll ? 'Reprocessing...' : `Reprocess All (${unresolvedCount})`}</span>
                </button>
              )}
            </div>
          </div>
          <div className="divide-y divide-[var(--glass-line)] text-xs">
            {errors.length === 0 ? (
              <div className="p-6 text-center text-slate-500 dark:text-slate-400">No quarantined SMDR records.</div>
            ) : (
              errors.map((err) => (
                <div key={err.id} className="p-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold">
                      {err.pbx_name} · {err.error_code} · Length {err.record_length} chars
                    </div>
                    {err.resolved ? (
                      <span className="text-emerald-700 dark:text-emerald-400 font-medium">Resolved</span>
                    ) : canManageSmdr ? (
                      <button
                        type="button"
                        disabled={reprocessingAll || reprocessingId !== null}
                        onClick={() => void handleReprocess(err.id)}
                        className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 min-h-[40px] sm:min-h-0 rounded-[11px] font-medium disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${reprocessingId === err.id ? 'animate-spin' : ''}`} />
                        <span>{reprocessingId === err.id ? 'Reprocessing...' : 'Reprocess'}</span>
                      </button>
                    ) : (
                      <span className="text-amber-700 dark:text-amber-300 font-medium">Open</span>
                    )}
                  </div>
                  <div className="text-slate-600 dark:text-slate-400">{err.error_message}</div>
                  <pre tabIndex={0} role="region" aria-label="Raw SMDR record" className="raw-smdr-block text-amber-700 dark:text-amber-300 focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]">{err.raw_text}</pre>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {subTab === 'stream' && (
        <div className="glass-panel rounded-[18px] overflow-hidden ui-view-enter">
          <div className="px-4 py-3.5 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-[var(--accent-primary)] dark:text-[var(--dashboard-accent)]" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Collector stream</h2>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                Live tail of ingested records synced from backend capture and spool
                {streamMeta && (
                  <>
                    {' '}
                    · {streamMeta.collectorSummary.connected ?? 0}/{streamMeta.collectorSummary.enabled ?? 0} connected ·
                    Spool {(streamMeta.spoolSizeBytes / 1024).toFixed(1)} KiB ({streamMeta.spoolFiles} files)
                  </>
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                value={streamPbxFilter}
                onChange={(e) => setStreamPbxFilter(e.target.value)}
                aria-label="Filter stream by PBX controller"
                className="glass-input px-2.5 py-1.5 rounded-[11px]"
              >
                <option value="all">All controllers</option>
                {controllers.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name}
                  </option>
                ))}
              </select>

              {canManageSmdr && (
                <button
                  type="button"
                  disabled={burstSending}
                  onClick={() => void handleEmitBurst()}
                  className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap disabled:opacity-60"
                >
                  <Zap className="w-3.5 h-3.5" />
                  <span>{burstSending ? 'Sending...' : 'Emit Sample Burst'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setStreamRunning((r) => !r)}
                className={`${
                  streamRunning ? 'glass-btn-secondary' : 'glass-btn-primary'
                } inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap`}
              >
                {streamRunning ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                <span>{streamRunning ? 'Pause' : 'Resume'}</span>
              </button>
            </div>
          </div>

          <div className="p-4">
            <div
              ref={streamBoxRef}
              role="log"
              aria-live="off"
              className="rounded-[12px] bg-slate-950/92 text-slate-100 border border-white/10 p-3.5 font-mono text-[11px] leading-relaxed h-[460px] overflow-auto whitespace-pre"
            >
              {streamLines.length === 0 ? (
                <div className="text-slate-400">
                  No SMDR stream records recorded yet. Wait for controller traffic or emit a sample burst.
                </div>
              ) : (
                streamLines.map((line) => (
                  <div key={line.id} className="hover:bg-white/5 px-1 rounded">
                    <span className="text-[var(--accent-bright)] tabular-nums">{formatStreamTime(line.received_at)}</span>
                    {'  '}
                    <span className="text-slate-300 font-semibold">{line.pbx_name.padEnd(12, ' ')}</span>
                    {'  '}
                    <span
                      className={
                        line.parse_status === 'quarantined' ? 'text-amber-300' : 'text-emerald-400'
                      }
                    >
                      [{line.source_type}:{line.parse_status}
                      {line.detected_profile ? `:${line.detected_profile}` : ''}]
                    </span>
                    {'  '}
                    <span className="text-slate-100">{line.raw_text}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === 'import' && canManageSmdr && (
        <div className="glass-panel rounded-[18px] p-5 space-y-4 ui-view-enter">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold">Import Historical SMDR Capture</h2>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Upload `.smdr` / `.log` capture files or paste raw fixed-width lines without trimming leading spaces
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
              <select
                value={importPbxId}
                disabled={importingPaste || uploadingFile}
                aria-label="Import controller selector"
                onChange={(e) => setImportPbxId(e.target.value)}
                className="glass-input px-2.5 py-1.5 rounded-[11px] disabled:opacity-60"
              >
                {controllers.map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name} (Area {c.home_area_code})
                  </option>
                ))}
              </select>
              <label
                className={`glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[11px] font-medium whitespace-nowrap focus-within:ring-2 focus-within:ring-[var(--accent-primary)] ${
                  uploadingFile || importingPaste ? 'opacity-50 pointer-events-none' : 'cursor-pointer'
                }`}
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{uploadingFile ? 'Uploading...' : 'Upload File'}</span>
                <input
                  type="file"
                  accept=".txt,.log,.smdr"
                  disabled={uploadingFile || importingPaste}
                  className="sr-only"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleFileUpload(f);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          </div>
          <form onSubmit={handleImportPaste} className="space-y-3">
            <textarea
              rows={5}
              disabled={importingPaste || uploadingFile}
              value={pasteContent}
              onChange={(e) => setPasteContent(e.target.value)}
              placeholder="Paste fixed-width MiVoice Business SMDR records here..."
              aria-label="Paste raw SMDR records"
              className="glass-input w-full px-3 py-2 text-xs font-mono rounded-[11px] disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={!pasteContent.trim() || importingPaste || uploadingFile}
              className="glass-btn-primary px-4 py-2 text-xs font-semibold rounded-[11px] disabled:opacity-50"
            >
              {importingPaste ? 'Importing...' : 'Parse & Import Lines'}
            </button>
          </form>
        </div>
      )}

      {subTab === 'map' && activeSpec && (
        <div className="glass-panel rounded-[18px] overflow-hidden ui-view-enter">
          <div className="px-4 py-3 border-b border-[var(--glass-line)] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">{activeSpec.name} — Byte Offset Map</h2>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">{activeSpec.configRequirements}</p>
            </div>
            <select
              value={selectedProfile}
              onChange={(e) => setSelectedProfile(e.target.value)}
              className="glass-input px-2.5 py-1.5 text-xs rounded-[11px]"
              aria-label="Parser profile map selector"
            >
              {profiles.map((p) => (
                <option key={p.code} value={p.code}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div
            tabIndex={0}
            role="region"
            aria-label="SMDR profile offset map"
            className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--accent-primary)]"
          >
            <table className="w-full text-xs">
              <thead className="glass-subsurface text-slate-600 dark:text-slate-400 border-b">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">Field</th>
                  <th className="text-left px-4 py-2 font-medium">Identifier</th>
                  <th className="text-right px-4 py-2 font-medium">Start</th>
                  <th className="text-right px-4 py-2 font-medium">End</th>
                  <th className="text-right px-4 py-2 font-medium">Width</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-line)]">
                {activeSpec.fields.map((f) => (
                  <tr key={f.name} className="hover:bg-[var(--glass-hover)]">
                    <td className="px-4 py-2 font-medium">{f.label}</td>
                    <td className="px-4 py-2 font-mono text-slate-600 dark:text-slate-400">{f.name}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{f.start}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{f.end}</td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums">{f.end - f.start}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

