import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  DEFAULT_CONTROLLER_TIMEZONE,
  getLocalHourFromIso,
  isAfterHoursIso,
  utcIsoToLocalDate,
} from './smdr/timezone.ts';

export const DATA_DIR = process.env.SMDR_DATA_DIR
  ? path.resolve(process.env.SMDR_DATA_DIR)
  : path.resolve(process.cwd(), 'data');

export const SPOOL_DIR = path.join(DATA_DIR, 'spool');
export const IMPORTS_DIR = path.join(DATA_DIR, 'imports');
export const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
export const REPORTS_DIR = path.join(DATA_DIR, 'reports');
export const ARCHIVES_DIR = path.join(DATA_DIR, 'archives');
export const DB_PATH = path.join(DATA_DIR, 'smdr-insight.db');

for (const dir of [DATA_DIR, SPOOL_DIR, IMPORTS_DIR, BACKUPS_DIR, REPORTS_DIR, ARCHIVES_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function quarantineCorruptedDatabaseFiles(dbPath: string, backupRootDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const uniqueSuffix = crypto.randomBytes(3).toString('hex');
  const quarantineDir = path.join(backupRootDir, `corrupted-${stamp}-${uniqueSuffix}`);
  fs.mkdirSync(quarantineDir, { recursive: true });

  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const src = `${dbPath}${suffix}`;
    if (fs.existsSync(src)) {
      const dest = path.join(quarantineDir, path.basename(src));
      try {
        fs.renameSync(src, dest);
      } catch {
        fs.copyFileSync(src, dest);
        fs.rmSync(src, { force: true });
      }
    }
  }
  return quarantineDir;
}

function configureVerifiedDatabase(targetPath: string): Database.Database {
  const instance = new Database(targetPath);
  try {
    const check = instance.pragma('quick_check', { simple: true });
    if (check !== 'ok') {
      throw new Error(`SQLite integrity check returned: ${String(check)}`);
    }
    instance.pragma('journal_mode = WAL');
    instance.pragma('synchronous = NORMAL');
    instance.pragma('wal_autocheckpoint = 100');
    instance.pragma('foreign_keys = ON');
    instance.function(
      'is_after_hours_tz',
      { deterministic: true },
      (startedAtIso: unknown, timeZone: unknown): number => {
        if (typeof startedAtIso !== 'string' || !startedAtIso) return 0;
        const tz =
          typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : DEFAULT_CONTROLLER_TIMEZONE;
        return isAfterHoursIso(startedAtIso, tz) ? 1 : 0;
      }
    );
    instance.function(
      'local_hour_tz',
      { deterministic: true },
      (startedAtIso: unknown, timeZone: unknown): string => {
        if (typeof startedAtIso !== 'string' || !startedAtIso) return '00';
        const tz =
          typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : DEFAULT_CONTROLLER_TIMEZONE;
        return getLocalHourFromIso(startedAtIso, tz);
      }
    );
    instance.function(
      'local_date_tz',
      { deterministic: true },
      (startedAtIso: unknown, timeZone: unknown): string => {
        if (typeof startedAtIso !== 'string' || !startedAtIso) return '';
        const tz =
          typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : DEFAULT_CONTROLLER_TIMEZONE;
        return utcIsoToLocalDate(startedAtIso, tz);
      }
    );
    return instance;
  } catch (err) {
    try {
      instance.close();
    } catch {
      // Ignore close error on malformed handle
    }
    throw err;
  }
}

export function openVerifiedDatabase(
  targetPath: string = DB_PATH,
  backupRootDir: string = BACKUPS_DIR
): Database.Database {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    return configureVerifiedDatabase(targetPath);
  } catch (err) {
    fs.mkdirSync(backupRootDir, { recursive: true });
    const quarantineDir = quarantineCorruptedDatabaseFiles(targetPath, backupRootDir);
    console.error(
      `[DB] Detected corrupted SQLite database (${err instanceof Error ? err.message : String(err)}). Quarantined files to ${quarantineDir} and recreating clean database.`
    );
    return configureVerifiedDatabase(targetPath);
  }
}

export let db = openVerifiedDatabase();

export function initSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enterprises (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      currency TEXT NOT NULL DEFAULT 'PHP',
      timezone TEXT NOT NULL DEFAULT 'Asia/Manila',
      commissioned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      enterprise_id INTEGER NOT NULL REFERENCES enterprises(id),
      name TEXT NOT NULL,
      site_code TEXT NOT NULL UNIQUE,
      home_area_code TEXT NOT NULL DEFAULT '02',
      timezone TEXT NOT NULL DEFAULT 'Asia/Manila',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pbx_systems (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER NOT NULL REFERENCES sites(id),
      name TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      smdr_port INTEGER NOT NULL DEFAULT 1752,
      system_id TEXT NOT NULL,
      software_version TEXT NOT NULL DEFAULT '10.6',
      parser_profile TEXT NOT NULL DEFAULT 'auto',
      connection_mode TEXT NOT NULL DEFAULT 'tcp_client',
      collection_enabled INTEGER NOT NULL DEFAULT 1,
      home_area_code TEXT NOT NULL DEFAULT '02',
      trunk_access_code TEXT NOT NULL DEFAULT '9',
      digit_input_mode TEXT NOT NULL DEFAULT 'smdr',
      default_tariff_plan_id INTEGER,
      initial_reconnect_sec INTEGER NOT NULL DEFAULT 5,
      max_reconnect_sec INTEGER NOT NULL DEFAULT 60,
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_record_at TEXT,
      last_connected_at TEXT,
      records_received INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      smdr_options_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pbx_connection_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      message TEXT NOT NULL,
      occurred_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS parser_profiles (
      code TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      record_length INTEGER NOT NULL,
      description TEXT NOT NULL,
      config_requirements TEXT NOT NULL,
      fields_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS raw_smdr_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      received_at TEXT NOT NULL DEFAULT (datetime('now')),
      source_type TEXT NOT NULL DEFAULT 'tcp',
      source_file TEXT,
      source_checksum TEXT,
      source_line INTEGER,
      raw_text TEXT NOT NULL,
      record_length INTEGER NOT NULL,
      detected_profile TEXT,
      parse_status TEXT NOT NULL DEFAULT 'pending',
      correlation_status TEXT NOT NULL DEFAULT 'correlated',
      correlation_attempts INTEGER NOT NULL DEFAULT 0,
      correlation_error TEXT,
      locked_period_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_raw_smdr_pbx_received ON raw_smdr_records(pbx_id, received_at);
    CREATE INDEX IF NOT EXISTS idx_raw_smdr_status ON raw_smdr_records(parse_status);

    CREATE TABLE IF NOT EXISTS smdr_import_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'in_progress',
      total_lines INTEGER NOT NULL DEFAULT 0,
      processed_lines INTEGER NOT NULL DEFAULT 0,
      imported_count INTEGER NOT NULL DEFAULT 0,
      quarantined_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(pbx_id, checksum)
    );

    CREATE TABLE IF NOT EXISTS smdr_parse_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      raw_record_id INTEGER NOT NULL REFERENCES raw_smdr_records(id) ON DELETE CASCADE,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      error_code TEXT NOT NULL,
      error_message TEXT NOT NULL,
      raw_text TEXT NOT NULL,
      record_length INTEGER NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0,
      resolved_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id INTEGER REFERENCES sites(id),
      name TEXT NOT NULL,
      division TEXT NOT NULL DEFAULT 'Operations',
      manager_name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS cost_centers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      department_id INTEGER REFERENCES departments(id)
    );

    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_code TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      email TEXT,
      department_id INTEGER REFERENCES departments(id),
      cost_center_id INTEGER REFERENCES cost_centers(id),
      site_id INTEGER REFERENCES sites(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS extensions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      extension_number TEXT NOT NULL,
      label TEXT,
      extension_type TEXT NOT NULL DEFAULT 'station',
      UNIQUE(pbx_id, extension_number)
    );

    CREATE TABLE IF NOT EXISTS extension_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      extension_id INTEGER NOT NULL REFERENCES extensions(id) ON DELETE CASCADE,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      effective_from TEXT NOT NULL,
      effective_to TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ext_assign_dates ON extension_assignments(extension_id, effective_from, effective_to);

    CREATE TABLE IF NOT EXISTS unknown_extensions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      extension_number TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      total_call_count INTEGER NOT NULL DEFAULT 0,
      assignment_status TEXT NOT NULL DEFAULT 'unassigned',
      resolved_extension_id INTEGER REFERENCES extensions(id) ON DELETE SET NULL,
      resolved_employee_id INTEGER REFERENCES employees(id) ON DELETE SET NULL,
      resolved_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(pbx_id, extension_number)
    );
    CREATE INDEX IF NOT EXISTS idx_unknown_ext_status ON unknown_extensions(assignment_status, last_seen_at);

    CREATE TABLE IF NOT EXISTS tariff_plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      currency TEXT NOT NULL DEFAULT 'PHP',
      is_default INTEGER NOT NULL DEFAULT 0,
      local_calls_free INTEGER NOT NULL DEFAULT 1,
      tax_percent INTEGER NOT NULL DEFAULT 12,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS trunk_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      group_code TEXT NOT NULL,
      name TEXT NOT NULL,
      trunk_type TEXT NOT NULL DEFAULT 'public',
      tariff_plan_id INTEGER REFERENCES tariff_plans(id),
      sip_host TEXT NOT NULL DEFAULT '',
      pilot_did TEXT NOT NULL DEFAULT '',
      channel_count INTEGER NOT NULL DEFAULT 30,
      transport TEXT NOT NULL DEFAULT 'UDP',
      notes TEXT NOT NULL DEFAULT '',
      UNIQUE(pbx_id, group_code)
    );

    CREATE TABLE IF NOT EXISTS trunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
      trunk_group_id INTEGER REFERENCES trunk_groups(id),
      trunk_identifier TEXT NOT NULL,
      description TEXT,
      UNIQUE(pbx_id, trunk_identifier)
    );

    CREATE TABLE IF NOT EXISTS account_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      cost_center_id INTEGER REFERENCES cost_centers(id),
      billable INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS area_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      country TEXT NOT NULL DEFAULT 'Philippines',
      country_code TEXT NOT NULL DEFAULT '63',
      area_code TEXT NOT NULL,
      area_name TEXT NOT NULL,
      region TEXT NOT NULL,
      subscriber_length INTEGER NOT NULL,
      verified INTEGER NOT NULL DEFAULT 1,
      source_reference TEXT NOT NULL DEFAULT 'NTC Numbering Plan',
      status TEXT NOT NULL DEFAULT 'active',
      UNIQUE(country_code, area_code)
    );

    CREATE TABLE IF NOT EXISTS rate_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tariff_plan_id INTEGER NOT NULL REFERENCES tariff_plans(id) ON DELETE CASCADE,
      version_name TEXT NOT NULL,
      effective_from TEXT NOT NULL,
      effective_to TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS digit_patterns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rate_version_id INTEGER NOT NULL REFERENCES rate_versions(id) ON DELETE CASCADE,
      rate_name TEXT NOT NULL,
      call_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 10,
      initial_charge_centavos INTEGER NOT NULL,
      initial_interval_sec INTEGER NOT NULL DEFAULT 60,
      subsequent_charge_centavos INTEGER NOT NULL,
      subsequent_interval_sec INTEGER NOT NULL DEFAULT 60,
      subscriber_markup_pct INTEGER NOT NULL DEFAULT 15,
      min_duration_sec INTEGER NOT NULL DEFAULT 0,
      connection_fee_centavos INTEGER NOT NULL DEFAULT 0,
      rounding_mode TEXT NOT NULL DEFAULT 'ceil',
      time_band TEXT NOT NULL DEFAULT 'all',
      tax_percent INTEGER NOT NULL DEFAULT 12,
      enabled INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS billing_periods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      period_code TEXT NOT NULL UNIQUE,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      locked_at TEXT,
      locked_by TEXT
    );

    CREATE TABLE IF NOT EXISTS logical_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      correlation_key TEXT NOT NULL UNIQUE,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id),
      site_id INTEGER NOT NULL REFERENCES sites(id),
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      total_duration_sec INTEGER NOT NULL DEFAULT 0,
      billable_duration_sec INTEGER NOT NULL DEFAULT 0,
      time_to_answer_sec INTEGER,
      direction TEXT NOT NULL,
      destination_type TEXT NOT NULL,
      outcome TEXT NOT NULL,
      billing_status TEXT NOT NULL,
      calling_party TEXT NOT NULL,
      called_party TEXT NOT NULL,
      dialed_digits TEXT,
      normalized_number TEXT,
      classification_reason TEXT,
      extension_number TEXT,
      employee_id INTEGER REFERENCES employees(id),
      department_id INTEGER REFERENCES departments(id),
      cost_center_id INTEGER REFERENCES cost_centers(id),
      trunk_identifier TEXT,
      trunk_group_id INTEGER REFERENCES trunk_groups(id),
      account_code TEXT,
      ani TEXT,
      dnis TEXT,
      call_identifier TEXT,
      associated_call_id TEXT,
      leg_count INTEGER NOT NULL DEFAULT 1,
      has_transfer INTEGER NOT NULL DEFAULT 0,
      has_conference INTEGER NOT NULL DEFAULT 0,
      base_cost_centavos INTEGER NOT NULL DEFAULT 0,
      subscriber_charge_centavos INTEGER NOT NULL DEFAULT 0,
      tax_centavos INTEGER NOT NULL DEFAULT 0,
      billing_period_id INTEGER REFERENCES billing_periods(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_logical_calls_started ON logical_calls(started_at);
    CREATE INDEX IF NOT EXISTS idx_logical_calls_ext ON logical_calls(extension_number);
    CREATE INDEX IF NOT EXISTS idx_logical_calls_dir ON logical_calls(direction, destination_type);
    CREATE INDEX IF NOT EXISTS idx_logical_calls_callid ON logical_calls(call_identifier);

    CREATE TABLE IF NOT EXISTS call_legs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      raw_record_id INTEGER NOT NULL UNIQUE REFERENCES raw_smdr_records(id) ON DELETE CASCADE,
      logical_call_id INTEGER REFERENCES logical_calls(id) ON DELETE SET NULL,
      pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id),
      parser_profile TEXT NOT NULL,
      record_type TEXT NOT NULL DEFAULT 'call',
      started_at TEXT NOT NULL,
      year_inferred INTEGER NOT NULL DEFAULT 1,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      time_to_answer_sec INTEGER,
      long_call_flag INTEGER NOT NULL DEFAULT 0,
      calling_party TEXT NOT NULL,
      called_party TEXT NOT NULL,
      dialed_digits TEXT,
      trunk_number TEXT,
      completion_status TEXT NOT NULL,
      transfer_flag TEXT,
      third_party TEXT,
      account_code TEXT,
      system_id TEXT,
      ani TEXT,
      dnis TEXT,
      call_identifier TEXT,
      call_sequence_id TEXT,
      associated_call_id TEXT,
      network_oli TEXT,
      calling_location TEXT,
      called_location TEXT,
      parsed_fields_json TEXT NOT NULL,
      diagnostics_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_call_legs_logical ON call_legs(logical_call_id);
    CREATE INDEX IF NOT EXISTS idx_call_legs_callid ON call_legs(call_identifier);

    CREATE TABLE IF NOT EXISTS call_charges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      logical_call_id INTEGER NOT NULL REFERENCES logical_calls(id) ON DELETE CASCADE,
      tariff_plan_id INTEGER REFERENCES tariff_plans(id),
      rate_version_id INTEGER REFERENCES rate_versions(id),
      digit_pattern_id INTEGER REFERENCES digit_patterns(id),
      base_cost_centavos INTEGER NOT NULL DEFAULT 0,
      subscriber_charge_centavos INTEGER NOT NULL DEFAULT 0,
      tax_centavos INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'PHP',
      trace_json TEXT NOT NULL,
      rated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS billing_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      billing_period_id INTEGER NOT NULL REFERENCES billing_periods(id),
      department_id INTEGER REFERENCES departments(id),
      employee_id INTEGER REFERENCES employees(id),
      amount_centavos INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS carrier_reconciliation_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      carrier_name TEXT NOT NULL DEFAULT '',
      billing_period_id INTEGER REFERENCES billing_periods(id) ON DELETE SET NULL,
      period_start TEXT,
      period_end TEXT,
      file_name TEXT NOT NULL,
      column_map_json TEXT NOT NULL,
      duration_tolerance_sec INTEGER NOT NULL DEFAULT 5,
      amount_tolerance_centavos INTEGER NOT NULL DEFAULT 50,
      date_tolerance_days INTEGER NOT NULL DEFAULT 0,
      total_invoice_lines INTEGER NOT NULL DEFAULT 0,
      matched_count INTEGER NOT NULL DEFAULT 0,
      variance_count INTEGER NOT NULL DEFAULT 0,
      unmatched_invoice_count INTEGER NOT NULL DEFAULT 0,
      unmatched_smdr_count INTEGER NOT NULL DEFAULT 0,
      invoice_total_centavos INTEGER NOT NULL DEFAULT 0,
      smdr_total_centavos INTEGER NOT NULL DEFAULT 0,
      variance_centavos INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS carrier_reconciliation_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES carrier_reconciliation_batches(id) ON DELETE CASCADE,
      row_number INTEGER,
      status TEXT NOT NULL,
      invoice_date TEXT,
      invoice_number TEXT,
      invoice_normalized_number TEXT,
      invoice_duration_sec INTEGER,
      invoice_amount_centavos INTEGER,
      logical_call_id INTEGER REFERENCES logical_calls(id) ON DELETE SET NULL,
      smdr_date TEXT,
      smdr_number TEXT,
      smdr_duration_sec INTEGER,
      smdr_base_cost_centavos INTEGER,
      smdr_subscriber_charge_centavos INTEGER,
      duration_diff_sec INTEGER,
      amount_diff_centavos INTEGER,
      match_note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recon_items_batch_status ON carrier_reconciliation_items(batch_id, status);

    CREATE TABLE IF NOT EXISTS report_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      report_type TEXT NOT NULL,
      frequency TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'pdf',
      recipients TEXT NOT NULL,
      timezone TEXT,
      filters_json TEXT NOT NULL DEFAULT '{}',
      filters_verified INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at TEXT,
      last_run_at TEXT,
      last_run_status TEXT,
      delivery_channel TEXT NOT NULL DEFAULT 'email',
      delivery_status TEXT,
      last_error TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS report_schedule_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schedule_id INTEGER NOT NULL REFERENCES report_schedules(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL,
      scheduled_for_utc TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      attempt_count INTEGER NOT NULL DEFAULT 1,
      next_retry_at TEXT,
      report_job_id INTEGER REFERENCES report_jobs(id) ON DELETE SET NULL,
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      delivery_message TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(schedule_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON report_schedule_runs(schedule_id, created_at);

    CREATE TABLE IF NOT EXISTS report_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      report_type TEXT NOT NULL,
      format TEXT NOT NULL,
      filters_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      file_name TEXT,
      row_count INTEGER NOT NULL DEFAULT 0,
      generated_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS alert_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      rule_type TEXT NOT NULL,
      threshold_value INTEGER NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warning',
      enabled INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_rule_id INTEGER REFERENCES alert_rules(id) ON DELETE SET NULL,
      pbx_id INTEGER REFERENCES pbx_systems(id) ON DELETE SET NULL,
      logical_call_id INTEGER REFERENCES logical_calls(id) ON DELETE SET NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      details TEXT NOT NULL,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      acknowledged_by TEXT,
      acknowledged_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notification_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      smtp_enabled INTEGER NOT NULL DEFAULT 0,
      smtp_host TEXT NOT NULL DEFAULT '',
      smtp_port INTEGER NOT NULL DEFAULT 587,
      smtp_secure TEXT NOT NULL DEFAULT 'starttls',
      smtp_username TEXT NOT NULL DEFAULT '',
      smtp_password_enc TEXT,
      smtp_from TEXT NOT NULL DEFAULT '',
      smtp_reject_unauthorized INTEGER NOT NULL DEFAULT 1,
      webhook_enabled INTEGER NOT NULL DEFAULT 0,
      webhook_format TEXT NOT NULL DEFAULT 'json',
      webhook_url TEXT NOT NULL DEFAULT '',
      webhook_secret_enc TEXT,
      webhook_allow_http INTEGER NOT NULL DEFAULT 0,
      alerts_email_enabled INTEGER NOT NULL DEFAULT 0,
      alerts_webhook_enabled INTEGER NOT NULL DEFAULT 0,
      alerts_min_severity TEXT NOT NULL DEFAULT 'warning',
      alerts_recipients TEXT NOT NULL DEFAULT '',
      alerts_cooldown_sec INTEGER NOT NULL DEFAULT 300,
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notification_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_kind TEXT NOT NULL,
      channel TEXT NOT NULL,
      target TEXT NOT NULL,
      subject TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attachment_path TEXT,
      attachment_name TEXT,
      alert_event_id INTEGER REFERENCES alert_events(id) ON DELETE SET NULL,
      schedule_id INTEGER REFERENCES report_schedules(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      last_error TEXT,
      response_code INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      sent_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_notification_deliveries_status ON notification_deliveries(status, next_retry_at);
    CREATE INDEX IF NOT EXISTS idx_notification_deliveries_created ON notification_deliveries(created_at DESC);

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      department_id INTEGER REFERENCES departments(id),
      password_hash TEXT NOT NULL,
      token_version INTEGER NOT NULL DEFAULT 1,
      password_changed_at TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      last_login_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_username ON audit_logs(username);

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  migrateToCarrierNeutralTariffs();
  migrateGlassThemeDefaults();
  migrateTariffVersioningFields();
  migrateSipTrunkFields();
  migrateAlertRuleDefaults();
  migrateUserSecurityFields();
  migratePipelineAndSchedulerFields();
  migrateUnknownExtensionsRegistry();
}

function migrateUnknownExtensionsRegistry(): void {
  if (!tableExists('unknown_extensions') || !tableExists('logical_calls')) return;
  const done = db
    .prepare("SELECT value FROM system_settings WHERE key = 'unknown_extensions_backfilled_v1'")
    .get() as { value: string } | undefined;
  if (done?.value === '1') return;

  db.transaction(() => {
    const extRows = db
      .prepare('SELECT id, pbx_id, TRIM(extension_number) as ext FROM extensions')
      .all() as Array<{ id: number; pbx_id: number; ext: string }>;
    const extIdByKey = new Map<string, number>();
    for (const r of extRows) {
      extIdByKey.set(`${r.pbx_id}:${r.ext}`, r.id);
    }

    const activeAssignRows = db
      .prepare(
        `SELECT ext.id as extension_id, ext.pbx_id, TRIM(ext.extension_number) as ext, ea.employee_id
         FROM extensions ext
         JOIN extension_assignments ea ON ea.extension_id = ext.id
         WHERE ea.effective_to IS NULL`
      )
      .all() as Array<{ extension_id: number; pbx_id: number; ext: string; employee_id: number }>;
    const activeByKey = new Map<string, { extension_id: number; employee_id: number }>();
    for (const a of activeAssignRows) {
      activeByKey.set(`${a.pbx_id}:${a.ext}`, { extension_id: a.extension_id, employee_id: a.employee_id });
    }

    // Collect distinct internal extension occurrences across existing logical_calls and call_legs
    const candidateRows = db
      .prepare(
        `SELECT src.pbx_id,
                src.ext,
                MIN(src.started_at) as first_seen,
                MAX(src.started_at) as last_seen,
                COUNT(DISTINCT src.call_id) as call_count
         FROM (
           SELECT lc.pbx_id, lc.id as call_id, lc.started_at, TRIM(lc.extension_number) as ext, lc.destination_type
           FROM logical_calls lc
           WHERE lc.extension_number IS NOT NULL AND TRIM(lc.extension_number) != ''
           UNION ALL
           SELECT lc.pbx_id, lc.id as call_id, lc.started_at, TRIM(lc.calling_party) as ext, lc.destination_type
           FROM logical_calls lc
           WHERE lc.calling_party IS NOT NULL AND TRIM(lc.calling_party) != ''
           UNION ALL
           SELECT lc.pbx_id, lc.id as call_id, lc.started_at, TRIM(lc.called_party) as ext, lc.destination_type
           FROM logical_calls lc
           WHERE lc.called_party IS NOT NULL AND TRIM(lc.called_party) != ''
           UNION ALL
           SELECT cl.pbx_id, COALESCE(cl.logical_call_id, -cl.raw_record_id) as call_id, cl.started_at, TRIM(cl.third_party) as ext, 'INTERNAL' as destination_type
           FROM call_legs cl
           WHERE cl.third_party IS NOT NULL AND TRIM(cl.third_party) != ''
         ) src
         WHERE src.ext != ''
           AND UPPER(src.ext) NOT IN ('SYSTEM', 'UNKNOWN', 'EVENT', 'NONE', '-', '—')
           AND src.ext NOT GLOB '[TtXxCc][0-9]*'
           AND (
             (length(src.ext) BETWEEN 2 AND 6 AND src.ext GLOB '[0-9]*' AND src.ext NOT GLOB '*[^0-9]*'
              AND NOT (src.destination_type = 'SPECIAL_SERVICE' AND src.ext IN ('911', '117', '143', '122', '166')))
             OR EXISTS (SELECT 1 FROM extensions e WHERE e.pbx_id = src.pbx_id AND TRIM(e.extension_number) = src.ext)
           )
         GROUP BY src.pbx_id, src.ext`
      )
      .all() as Array<{ pbx_id: number; ext: string; first_seen: string; last_seen: string; call_count: number }>;

    const upsertStmt = db.prepare(
      `INSERT OR IGNORE INTO unknown_extensions (
         pbx_id, extension_number, first_seen_at, last_seen_at, total_call_count,
         assignment_status, resolved_extension_id, resolved_employee_id, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const c of candidateRows) {
      const key = `${c.pbx_id}:${c.ext}`;
      const active = activeByKey.get(key);
      if (active) continue; // Currently assigned in directory
      const extId = extIdByKey.get(key) ?? null;
      upsertStmt.run(
        c.pbx_id,
        c.ext,
        c.first_seen,
        c.last_seen,
        c.call_count,
        'unassigned',
        extId,
        null,
        null
      );
    }

    db.prepare(
      "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES ('unknown_extensions_backfilled_v1', '1', datetime('now'))"
    ).run();
  })();
}

function migrateUserSecurityFields(): void {
  if (!hasColumn('users', 'token_version')) {
    db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1');
  }
  if (!hasColumn('users', 'password_changed_at')) {
    db.exec('ALTER TABLE users ADD COLUMN password_changed_at TEXT');
  }
}

function hasColumn(table: string, col: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === col);
}

function tableExists(table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  );
}

function migrateToCarrierNeutralTariffs(): void {
  const needsLegacyMigration =
    tableExists('carriers') ||
    tableExists('carrier_plans') ||
    hasColumn('pbx_systems', 'default_carrier_plan_id') ||
    hasColumn('logical_calls', 'carrier_cost_centavos');

  if (!needsLegacyMigration) return;

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      // 1. Copy carrier_plans into tariff_plans if tariff_plans is empty
      const existingPlanCount = (db.prepare('SELECT COUNT(*) as c FROM tariff_plans').get() as { c: number }).c;
      if (existingPlanCount === 0 && tableExists('carrier_plans')) {
        const legacyPlans = db
          .prepare('SELECT id, name, description, is_default, tax_percent FROM carrier_plans ORDER BY id ASC')
          .all() as Array<{ id: number; name: string; description: string | null; is_default: number; tax_percent: number }>;

        for (const lp of legacyPlans) {
          const neutralName = lp.name.includes('PLDT')
            ? 'Standard Corporate Outbound Plan'
            : lp.name.includes('Globe')
            ? 'Regional Branch Outbound Plan'
            : lp.name;
          const neutralDesc = lp.name.includes('PLDT')
            ? 'Carrier-neutral outbound rate plan for Long Distance (NDD), Mobile, International (IDD), and optional Local calls'
            : lp.name.includes('Globe')
            ? 'Secondary branch outbound tariff plan for NDD, Mobile, IDD, and optional Local calls'
            : lp.description || 'Carrier-neutral outbound tariff plan';
          db.prepare(
            'INSERT INTO tariff_plans (id, name, description, currency, is_default, local_calls_free, tax_percent) VALUES (?, ?, ?, ?, ?, 1, ?)'
          ).run(lp.id, neutralName, neutralDesc, 'PHP', lp.is_default, lp.tax_percent);
        }
      }

      // 2. Rename columns on pbx_systems & logical_calls
      if (hasColumn('pbx_systems', 'default_carrier_plan_id')) {
        db.exec('ALTER TABLE pbx_systems RENAME COLUMN default_carrier_plan_id TO default_tariff_plan_id');
      }
      if (hasColumn('logical_calls', 'carrier_cost_centavos')) {
        db.exec('ALTER TABLE logical_calls RENAME COLUMN carrier_cost_centavos TO base_cost_centavos');
      }

      // 3. Rebuild trunk_groups so FK points cleanly to tariff_plans
      if (hasColumn('trunk_groups', 'carrier_plan_id')) {
        db.exec(`
          CREATE TABLE trunk_groups_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            pbx_id INTEGER NOT NULL REFERENCES pbx_systems(id) ON DELETE CASCADE,
            group_code TEXT NOT NULL,
            name TEXT NOT NULL,
            trunk_type TEXT NOT NULL DEFAULT 'public',
            tariff_plan_id INTEGER REFERENCES tariff_plans(id),
            UNIQUE(pbx_id, group_code)
          );
          INSERT INTO trunk_groups_new (id, pbx_id, group_code, name, trunk_type, tariff_plan_id)
          SELECT id, pbx_id, group_code,
                 CASE
                   WHEN name = 'PLDT Enterprise SIP' THEN 'Primary Public SIP Trunk'
                   WHEN name = 'Globe Mobile Breakout' THEN 'Secondary Public Breakout'
                   WHEN name = 'Cebu Globe PRI' THEN 'Cebu Public PRI'
                   ELSE name
                 END,
                 trunk_type, carrier_plan_id
          FROM trunk_groups;
          DROP TABLE trunk_groups;
          ALTER TABLE trunk_groups_new RENAME TO trunk_groups;
        `);
      }

      // 4. Rebuild rate_versions so FK points cleanly to tariff_plans
      if (hasColumn('rate_versions', 'carrier_plan_id')) {
        db.exec(`
          CREATE TABLE rate_versions_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tariff_plan_id INTEGER NOT NULL REFERENCES tariff_plans(id) ON DELETE CASCADE,
            version_name TEXT NOT NULL,
            effective_from TEXT NOT NULL,
            effective_to TEXT,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO rate_versions_new (id, tariff_plan_id, version_name, effective_from, effective_to, is_active, created_at)
          SELECT id, carrier_plan_id,
                 CASE WHEN version_name LIKE '%Globe%' THEN '2026 Regional Branch Tariff v1' ELSE version_name END,
                 effective_from, effective_to, is_active, created_at
          FROM rate_versions;
          DROP TABLE rate_versions;
          ALTER TABLE rate_versions_new RENAME TO rate_versions;
        `);
      }

      // 5. Rebuild call_charges so FK and cost column are carrier-neutral
      if (hasColumn('call_charges', 'carrier_plan_id') || hasColumn('call_charges', 'carrier_cost_centavos')) {
        db.exec(`
          CREATE TABLE call_charges_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            logical_call_id INTEGER NOT NULL REFERENCES logical_calls(id) ON DELETE CASCADE,
            tariff_plan_id INTEGER REFERENCES tariff_plans(id),
            rate_version_id INTEGER REFERENCES rate_versions(id),
            digit_pattern_id INTEGER REFERENCES digit_patterns(id),
            base_cost_centavos INTEGER NOT NULL DEFAULT 0,
            subscriber_charge_centavos INTEGER NOT NULL DEFAULT 0,
            tax_centavos INTEGER NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'PHP',
            trace_json TEXT NOT NULL,
            rated_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO call_charges_new (
            id, logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
            base_cost_centavos, subscriber_charge_centavos, tax_centavos, currency, trace_json, rated_at
          )
          SELECT id, logical_call_id, carrier_plan_id, rate_version_id, digit_pattern_id,
                 carrier_cost_centavos, subscriber_charge_centavos, tax_centavos, currency, trace_json, rated_at
          FROM call_charges;
          DROP TABLE call_charges;
          ALTER TABLE call_charges_new RENAME TO call_charges;
        `);
      }

      // 6. Clean up carrier names in trunks & digit_patterns
      db.exec(`
        UPDATE trunks SET description = 'Public SIP Channel 1' WHERE description = 'PLDT SIP Channel 1';
        UPDATE trunks SET description = 'Public SIP Channel 2' WHERE description = 'PLDT SIP Channel 2';
        UPDATE trunks SET description = 'Secondary Public PRI' WHERE description = 'Globe Mobile PRI';
        UPDATE trunks SET description = 'Cebu Public PRI 1' WHERE description = 'Cebu Globe PRI 1';

        UPDATE digit_patterns SET rate_name = 'Local Landline (Optional)' WHERE rate_name = 'Metro Local Landline';
        UPDATE digit_patterns SET rate_name = 'Domestic Long Distance (NDD)', pattern = '^0[2-8]' WHERE rate_name = 'Domestic NDD Landline';
        UPDATE digit_patterns SET rate_name = 'Philippine Mobile Outbound' WHERE rate_name = 'Philippine Mobile (PLDT Outbound)';
        UPDATE digit_patterns SET rate_name = 'Branch Local Landline (Optional)' WHERE rate_name = 'Globe Local Landline';
        UPDATE digit_patterns SET rate_name = 'Regional NDD Landline' WHERE rate_name = 'Globe NDD';
        UPDATE digit_patterns SET rate_name = 'Regional Mobile Outbound' WHERE rate_name = 'Globe Preferred Mobile';
        UPDATE digit_patterns SET rate_name = 'Regional IDD Standard' WHERE rate_name = 'Globe IDD Standard';

        UPDATE logical_calls
        SET billing_status = 'FREE',
            base_cost_centavos = 0,
            subscriber_charge_centavos = 0,
            tax_centavos = 0
        WHERE direction = 'OUTBOUND'
          AND destination_type = 'LOCAL'
          AND outcome = 'ANSWERED';
      `);

      db.exec('DROP TABLE IF EXISTS carrier_plans; DROP TABLE IF EXISTS carriers;');
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function migratePipelineAndSchedulerFields(): void {
  if (tableExists('pbx_systems') && !hasColumn('pbx_systems', 'timezone')) {
    db.exec('ALTER TABLE pbx_systems ADD COLUMN timezone TEXT');
  }
  if (tableExists('raw_smdr_records')) {
    if (!hasColumn('raw_smdr_records', 'correlation_status')) {
      db.exec("ALTER TABLE raw_smdr_records ADD COLUMN correlation_status TEXT NOT NULL DEFAULT 'correlated'");
    }
    if (!hasColumn('raw_smdr_records', 'correlation_attempts')) {
      db.exec('ALTER TABLE raw_smdr_records ADD COLUMN correlation_attempts INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasColumn('raw_smdr_records', 'correlation_error')) {
      db.exec('ALTER TABLE raw_smdr_records ADD COLUMN correlation_error TEXT');
    }
    if (!hasColumn('raw_smdr_records', 'locked_period_id')) {
      db.exec('ALTER TABLE raw_smdr_records ADD COLUMN locked_period_id INTEGER');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_raw_smdr_corr_status ON raw_smdr_records(correlation_status)');
  }
  if (tableExists('logical_calls')) {
    if (!hasColumn('logical_calls', 'local_business_date')) {
      db.exec('ALTER TABLE logical_calls ADD COLUMN local_business_date TEXT');
    }
    if (!hasColumn('logical_calls', 'correlation_ambiguous')) {
      db.exec('ALTER TABLE logical_calls ADD COLUMN correlation_ambiguous INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_logical_calls_local_date ON logical_calls(local_business_date)');
  }
  if (tableExists('report_schedules')) {
    if (!hasColumn('report_schedules', 'timezone')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN timezone TEXT');
    }
    if (!hasColumn('report_schedules', 'filters_json')) {
      db.exec("ALTER TABLE report_schedules ADD COLUMN filters_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!hasColumn('report_schedules', 'filters_verified')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN filters_verified INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasColumn('report_schedules', 'next_run_at')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN next_run_at TEXT');
    }
    if (!hasColumn('report_schedules', 'last_run_status')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN last_run_status TEXT');
    }
    if (!hasColumn('report_schedules', 'delivery_status')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN delivery_status TEXT');
    }
    if (!hasColumn('report_schedules', 'last_error')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN last_error TEXT');
    }
    if (!hasColumn('report_schedules', 'created_by')) {
      db.exec('ALTER TABLE report_schedules ADD COLUMN created_by TEXT');
    }
    if (!hasColumn('report_schedules', 'delivery_channel')) {
      db.exec("ALTER TABLE report_schedules ADD COLUMN delivery_channel TEXT NOT NULL DEFAULT 'email'");
    }
  }
}

function migrateGlassThemeDefaults(): void {
  const existing = db.prepare("SELECT value FROM system_settings WHERE key = 'ui_design_style'").get();
  if (existing) return;

  const insertIfMissing = db.prepare(
    "INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))"
  );
  db.transaction(() => {
    insertIfMissing.run('ui_design_style', 'glass');
    insertIfMissing.run('ui_color_mode', 'light');
    insertIfMissing.run('ui_glass_blur', '18');
    insertIfMissing.run('ui_glass_tint', '72');
    insertIfMissing.run('ui_accent_hue', 'teal');
  })();
}

function migrateTariffVersioningFields(): void {
  if (tableExists('digit_patterns')) {
    if (!hasColumn('digit_patterns', 'minimum_charge_centavos')) {
      db.exec('ALTER TABLE digit_patterns ADD COLUMN minimum_charge_centavos INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasColumn('digit_patterns', 'fixed_fee_centavos')) {
      db.exec('ALTER TABLE digit_patterns ADD COLUMN fixed_fee_centavos INTEGER NOT NULL DEFAULT 0');
    }
  }
  if (tableExists('rate_versions')) {
    if (!hasColumn('rate_versions', 'note')) {
      db.exec("ALTER TABLE rate_versions ADD COLUMN note TEXT NOT NULL DEFAULT ''");
    }
    if (!hasColumn('rate_versions', 'created_by')) {
      db.exec("ALTER TABLE rate_versions ADD COLUMN created_by TEXT NOT NULL DEFAULT 'system'");
    }
  }
}

function migrateSipTrunkFields(): void {
  if (!tableExists('trunk_groups')) return;
  if (!hasColumn('trunk_groups', 'sip_host')) {
    db.exec("ALTER TABLE trunk_groups ADD COLUMN sip_host TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('trunk_groups', 'pilot_did')) {
    db.exec("ALTER TABLE trunk_groups ADD COLUMN pilot_did TEXT NOT NULL DEFAULT ''");
  }
  if (!hasColumn('trunk_groups', 'channel_count')) {
    db.exec('ALTER TABLE trunk_groups ADD COLUMN channel_count INTEGER NOT NULL DEFAULT 30');
  }
  if (!hasColumn('trunk_groups', 'transport')) {
    db.exec("ALTER TABLE trunk_groups ADD COLUMN transport TEXT NOT NULL DEFAULT 'UDP'");
  }
  if (!hasColumn('trunk_groups', 'notes')) {
    db.exec("ALTER TABLE trunk_groups ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
  }
}

function migrateAlertRuleDefaults(): void {
  if (!tableExists('alert_rules')) return;
  const defaults: Array<[string, string, number, string, number, string]> = [
    [
      'High-cost call',
      'high_cost_centavos',
      15000,
      'warning',
      1,
      'Outbound or billed calls costing at least this amount.',
    ],
    [
      'Excessive duration',
      'long_duration_sec',
      900,
      'warning',
      1,
      'Calls connected for at least this many minutes.',
    ],
    [
      'International IDD call',
      'idd_call',
      1,
      'info',
      1,
      'Outbound international direct-dialed calls.',
    ],
    [
      'Outside business hours',
      'after_hours',
      1,
      'warning',
      1,
      'Outbound calls before 07:00, after 20:00, or on weekends.',
    ],
    [
      'Repeated destination',
      'repeated_destination',
      3,
      'warning',
      1,
      'Same external number called at least this many times.',
    ],
    [
      'Department spending limit',
      'dept_spend_limit',
      20000,
      'warning',
      1,
      'Billed price per department against the configured spending limit.',
    ],
  ];

  const existsStmt = db.prepare('SELECT 1 FROM alert_rules WHERE rule_type = ? LIMIT 1');
  const insertStmt = db.prepare(
    'INSERT INTO alert_rules (name, rule_type, threshold_value, severity, enabled, description) VALUES (?, ?, ?, ?, ?, ?)'
  );
  db.transaction(() => {
    db.exec(`
      DELETE FROM alert_rules
      WHERE id NOT IN (SELECT MIN(id) FROM alert_rules GROUP BY rule_type);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_rules_rule_type ON alert_rules(rule_type);
    `);
    for (const [name, ruleType, threshold, severity, enabled, description] of defaults) {
      if (!existsStmt.get(ruleType)) {
        insertStmt.run(name, ruleType, threshold, severity, enabled, description);
      }
    }
  })();
}

const REQUIRED_BACKUP_TABLES = ['enterprises', 'sites', 'pbx_systems', 'users', 'logical_calls', 'alert_rules'];

export function validateBackupDatabaseFile(candidatePath: string): void {
  const st = fs.lstatSync(candidatePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Backup file must be a regular non-symlink file.');
  }
  const headerBuf = Buffer.alloc(16);
  const fd = fs.openSync(candidatePath, 'r');
  try {
    const bytesRead = fs.readSync(fd, headerBuf, 0, 16, 0);
    if (bytesRead < 16 || headerBuf.toString('utf8') !== 'SQLite format 3\0') {
      throw new Error('Uploaded file is not a valid SQLite 3 database backup.');
    }
  } finally {
    fs.closeSync(fd);
  }

  const candidate = new Database(candidatePath, { readonly: true, fileMustExist: true });
  try {
    const integrity = candidate.pragma('quick_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`Backup integrity verification failed (${String(integrity)}).`);
    }
    const tables = candidate
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));
    const missing = REQUIRED_BACKUP_TABLES.filter((reqName) => !tableSet.has(reqName));
    if (missing.length > 0) {
      throw new Error(`Uploaded database is missing required SMDR Insight tables (${missing.join(', ')}).`);
    }
  } finally {
    candidate.close();
  }
}

export class BackupRestoreInProgressError extends Error {
  constructor(message = 'A database restore is already in progress. Please wait and try again.') {
    super(message);
    this.name = 'BackupRestoreInProgressError';
  }
}

let backupRestoreInProgress = false;

export function isDatabaseRestoreInProgress(): boolean {
  return backupRestoreInProgress;
}

export async function restoreDatabaseFromBackupFile(candidatePath: string): Promise<{
  preRestoreFileName: string;
  counts: { calls: number; pbxSystems: number; users: number };
}> {
  if (backupRestoreInProgress) {
    throw new BackupRestoreInProgressError();
  }
  backupRestoreInProgress = true;
  try {
    validateBackupDatabaseFile(candidatePath);

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const suffix = crypto.randomBytes(3).toString('hex');
    const preRestoreFileName = `smdr-insight-pre-restore-${stamp}-${suffix}.db`;
    const preRestorePath = path.resolve(BACKUPS_DIR, preRestoreFileName);
    if (!preRestorePath.startsWith(BACKUPS_DIR + path.sep)) {
      throw new Error('Invalid pre-restore backup path.');
    }

    try {
      await db.backup(preRestorePath);
    } catch (err) {
      try {
        fs.rmSync(preRestorePath, { force: true });
      } catch {
        // Ignore partial snapshot cleanup failure
      }
      throw err;
    }

    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL flush prior to closing handle
    }
    try {
      db.close();
    } catch {
      // Ignore close errors
    }

    try {
      for (const sidecarSuffix of ['-wal', '-shm', '-journal']) {
        const sidecar = `${DB_PATH}${sidecarSuffix}`;
        if (fs.existsSync(sidecar)) {
          fs.rmSync(sidecar, { force: true });
        }
      }
      fs.copyFileSync(candidatePath, DB_PATH);
      db = configureVerifiedDatabase(DB_PATH);
      initSchema();
    } catch (err) {
      // Close any partially reopened handle before cleaning sidecars and rolling back
      try {
        db.close();
      } catch {
        // Best-effort close before restoring pre-restore snapshot
      }
      // Roll back to pre-restore snapshot if replacement fails
      for (const sidecarSuffix of ['-wal', '-shm', '-journal']) {
        try {
          fs.rmSync(`${DB_PATH}${sidecarSuffix}`, { force: true });
        } catch {
          // Best-effort cleanup before restoring pre-restore snapshot
        }
      }
      fs.copyFileSync(preRestorePath, DB_PATH);
      db = configureVerifiedDatabase(DB_PATH);
      initSchema();
      throw err;
    }

    const calls = (db.prepare('SELECT COUNT(*) as c FROM logical_calls').get() as { c: number }).c;
    const pbxSystems = (db.prepare('SELECT COUNT(*) as c FROM pbx_systems').get() as { c: number }).c;
    const users = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    return { preRestoreFileName, counts: { calls, pbxSystems, users } };
  } finally {
    backupRestoreInProgress = false;
  }
}





