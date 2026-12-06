import { RefreshCw, Upload } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiFetch, formatTimestamp } from '../lib/api.ts';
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

export function SmdrInspectorView({ userRole }: { userRole?: UserRole }) {
  const canManageSmdr = !userRole || userRole === 'Super Administrator' || userRole === 'System Administrator';
  const [errors, setErrors] = useState<QuarantineError[]>([]);
  const [rawRecords, setRawRecords] = useState<RawRecord[]>([]);
  const [profiles, setProfiles] = useState<ProfileSpec[]>([]);
  const [controllers, setControllers] = useState<ControllerOption[]>([]);
  const [selectedProfile, setSelectedProfile] = useState('level2_207');
  const [pasteContent, setPasteContent] = useState('');
  const [importPbxId, setImportPbxId] = useState('1');
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  async function loadData() {
    setLoading(true);
    setErrorMsg('');
    try {
      const [errRes, profRes, pbxRes] = await Promise.all([
        apiFetch<{ errors: QuarantineError[]; rawRecords: RawRecord[] }>('/api/v1/smdr/errors'),
        apiFetch<{ profiles: ProfileSpec[] }>('/api/v1/smdr/profiles'),
        apiFetch<{ controllers: ControllerOption[] }>('/api/v1/pbx'),
      ]);
      setErrors(errRes.errors);
      setRawRecords(errRes.rawRecords);
      setProfiles(profRes.profiles);
      setControllers(pbxRes.controllers);
      if (pbxRes.controllers.length > 0 && !pbxRes.controllers.some((c) => String(c.id) === importPbxId)) {
        setImportPbxId(String(pbxRes.controllers[0].id));
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load SMDR inspector records');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadData();
  }, []);

  async function handleImportPaste(e: FormEvent) {
    e.preventDefault();
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ imported: number; quarantined: number; skippedDuplicateFile: boolean }>(
        '/api/v1/smdr/import',
        {
          method: 'POST',
          body: JSON.stringify({ pbxId: Number(importPbxId), content: pasteContent }),
        }
      );
      setNotice(
        res.skippedDuplicateFile
          ? 'Duplicate import skipped (checksum already processed).'
          : `Import complete: ${res.imported} parsed, ${res.quarantined} quarantined.`
      );
      setPasteContent('');
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'SMDR import failed');
    }
  }

  async function handleFileUpload(file: File) {
    setNotice('');
    setErrorMsg('');
    try {
      const fd = new FormData();
      fd.append('pbxId', importPbxId);
      fd.append('file', file);
      const res = await apiFetch<{ imported: number; quarantined: number; skippedDuplicateFile: boolean }>(
        '/api/v1/smdr/import',
        { method: 'POST', body: fd }
      );
      setNotice(
        res.skippedDuplicateFile
          ? `File ${file.name} already imported (checksum match).`
          : `Uploaded ${file.name}: ${res.imported} parsed, ${res.quarantined} quarantined.`
      );
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'File upload failed');
    }
  }

  async function handleReprocess(errId: number) {
    setNotice('');
    setErrorMsg('');
    try {
      const res = await apiFetch<{ resolved: number; stillFailing: number }>('/api/v1/smdr/reprocess', {
        method: 'POST',
        body: JSON.stringify({ errorIds: [errId], overrideProfileCode: selectedProfile }),
      });
      setNotice(`Reprocessed: ${res.resolved} resolved, ${res.stillFailing} still failing.`);
      loadData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Reprocessing failed');
    }
  }

  const activeSpec = profiles.find((p) => p.code === selectedProfile);

  if (loading && profiles.length === 0) {
    return <div className="text-xs text-slate-600 dark:text-slate-400">Loading SMDR inspector & parser diagnostics...</div>;
  }

  if (errorMsg && profiles.length === 0) {
    return (
      <div className="glass-panel rounded-2xl p-6 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-4">
        <span>{errorMsg}</span>
        <button
          type="button"
          onClick={loadData}
          className="glass-btn-secondary px-3 py-1.5 rounded-xl font-medium whitespace-nowrap text-slate-900 dark:text-slate-100"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">
            SMDR Inspector &amp; Parser Diagnostics
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Immutable raw fixed-width captures, quarantined record recovery, historical imports, and documented MiVB field layouts
          </p>
        </div>
        <button
          type="button"
          onClick={loadData}
          className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-xl whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>Refresh Stream</span>
        </button>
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

      {/* Historical SMDR File Import */}
      {canManageSmdr && (
      <div className="glass-panel rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">Import Historical SMDR Capture</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Upload `.smdr` / `.log` capture files or paste raw fixed-width lines without trimming spaces
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <select
              value={importPbxId}
              onChange={(e) => setImportPbxId(e.target.value)}
              className="glass-input px-2.5 py-1.5 rounded-xl"
            >
              {controllers.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name} (Area {c.home_area_code})
                </option>
              ))}
            </select>
            <label className="glass-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl cursor-pointer font-medium whitespace-nowrap">
              <Upload className="w-3.5 h-3.5" />
              <span>Upload File</span>
              <input
                type="file"
                accept=".txt,.log,.smdr"
                className="hidden"
                onChange={(e) => e.target.files?.[0] && handleFileUpload(e.target.files[0])}
              />
            </label>
          </div>
        </div>
        <form onSubmit={handleImportPaste} className="space-y-2">
          <textarea
            rows={2}
            value={pasteContent}
            onChange={(e) => setPasteContent(e.target.value)}
            placeholder="Paste fixed-width MiVoice Business SMDR records here..."
            className="glass-input w-full px-3 py-2 text-xs font-mono rounded-xl"
          />
          <button
            type="submit"
            disabled={!pasteContent.trim()}
            className="glass-btn-primary px-3.5 py-1.5 text-xs font-semibold rounded-xl disabled:opacity-50"
          >
            Parse & Import Lines
          </button>
        </form>
      </div>
      )}

      {/* Quarantined Records */}
      <div className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Quarantined SMDR Records</h2>
          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-600 dark:text-slate-400">
              {canManageSmdr ? 'Reprocess Profile:' : 'Profile Spec:'}
            </span>
            <select
              value={selectedProfile}
              onChange={(e) => setSelectedProfile(e.target.value)}
              className="glass-input px-2 py-1 rounded-lg"
            >
              {profiles.map((p) => (
                <option key={p.code} value={p.code}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
          {errors.length === 0 ? (
            <div className="p-6 text-center text-slate-500 dark:text-slate-400">No quarantined SMDR records.</div>
          ) : (
            errors.map((err) => (
              <div key={err.id} className="p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="font-semibold">
                    {err.pbx_name} · {err.error_code} · Length {err.record_length} chars
                  </div>
                  {err.resolved ? (
                    <span className="text-emerald-700 dark:text-emerald-400 font-medium">Resolved</span>
                  ) : canManageSmdr ? (
                    <button
                      onClick={() => handleReprocess(err.id)}
                      className="glass-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-lg font-medium"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Reprocess</span>
                    </button>
                  ) : (
                    <span className="text-amber-700 dark:text-amber-300 font-medium">Open</span>
                  )}
                </div>
                <div className="text-slate-600 dark:text-slate-400">{err.error_message}</div>
                <pre className="p-2.5 rounded-xl bg-slate-950/90 text-amber-300 font-mono text-xs overflow-x-auto whitespace-pre border border-white/10">
                  {err.raw_text}
                </pre>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Immutable Raw SMDR Stream */}
      <div className="glass-panel rounded-2xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
          <h2 className="text-sm font-semibold">Recent Immutable Raw SMDR Captures</h2>
        </div>
        <div className="max-h-72 overflow-y-auto divide-y divide-slate-200/50 dark:divide-white/10 text-xs">
          {rawRecords.length === 0 ? (
            <div className="p-6 text-center text-slate-500 dark:text-slate-400">
              No raw SMDR records captured yet. Live MiVB TCP packets and historical imports will appear here.
            </div>
          ) : (
            rawRecords.map((r) => (
              <div key={r.id} className="px-4 py-2.5 space-y-1">
                <div className="flex items-center justify-between text-slate-600 dark:text-slate-400 font-mono">
                  <span>
                    #{r.id} · {r.pbx_name} · {r.source_type} · {r.detected_profile || 'unmatched'} ({r.record_length} chars)
                  </span>
                  <span>{formatTimestamp(r.received_at)}</span>
                </div>
                <pre className="text-[11px] font-mono text-slate-800 dark:text-slate-200 overflow-x-auto whitespace-pre">
                  {r.raw_text}
                </pre>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Documented Fixed-Width Profile Field Map */}
      {activeSpec && (
        <div className="glass-panel rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200/60 dark:border-white/10">
            <h2 className="text-sm font-semibold">{activeSpec.name} — Byte Offset Map</h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">{activeSpec.configRequirements}</p>
          </div>
          <div className="overflow-x-auto">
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
              <tbody className="divide-y divide-slate-200/50 dark:divide-white/10">
                {activeSpec.fields.map((f) => (
                  <tr key={f.name} className="hover:bg-white/40 dark:hover:bg-white/5">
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
